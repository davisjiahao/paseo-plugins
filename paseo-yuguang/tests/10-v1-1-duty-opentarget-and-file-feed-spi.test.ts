import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { resolveControlledSourceFeedPaths } from "../server/optional-source-feed.ts";
import type {
  PluginHookContext,
  PluginServerContext,
  PluginSettingsState,
} from "@getpaseo/plugin/server";
import type { PluginRpcContract, PluginSubscriptionContract } from "@getpaseo/plugin";
import { createYuguangServer } from "../index.server.ts";
import {
  PROJECTION_CONTRACT_MINOR,
  PROJECTION_CONTRACT_VERSION,
  yuguangReadOnlySummarySchema,
} from "../shared/projection.ts";
import {
  isSafeOpenTargetUrl,
  openTargetSchema,
  type OpenTarget,
} from "../shared/source-contract.ts";
import { yuguangSettingsSchema } from "../shared/contracts.ts";
import { resolveAssistantIdentity } from "../server/identity-resolver.ts";
import { EngineRegistry } from "../server/engine-registry.ts";

interface MockAgent {
  id: string;
  workspaceId: string | null;
  provider: string;
  status: "initializing" | "idle" | "running" | "error" | "closed";
  title: string | null;
  cwd: string;
  background?: boolean;
  archivedAt?: string | null;
  requiresAttention?: boolean;
  attentionReason?: "finished" | "error" | "permission" | null;
  pendingPermissions?: unknown[];
  updatedAt?: string;
  labels?: Record<string, string>;
  metadata?: Record<string, unknown>;
}

interface MockWorkspace {
  id: string;
  projectId: string;
  projectRootPath: string;
  workspaceDirectory?: string;
  name: string;
  metadata?: Record<string, unknown>;
}

function makeAgent(overrides: Partial<MockAgent> & { id: string }): MockAgent {
  return {
    workspaceId: "ws-main",
    provider: "hermes/default",
    status: "idle",
    title: overrides.id,
    cwd: "/isolated/personal",
    background: false,
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    pendingPermissions: [],
    updatedAt: "2026-12-26T10:00:00.000Z",
    labels: {},
    metadata: {},
    ...overrides,
  };
}

function makeWorkspace(overrides: Partial<MockWorkspace> & { id: string }): MockWorkspace {
  return {
    projectId: "proj-personal",
    projectRootPath: "/isolated/personal",
    workspaceDirectory: "/isolated/personal",
    name: "Personal",
    metadata: {},
    ...overrides,
  };
}

async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
}

function createV11Host(opts: {
  trustedServerId?: string;
  initialSettings?: Record<string, unknown>;
  agents?: MockAgent[];
}) {
  const rpcs = new Map<
    string,
    { contract: PluginRpcContract; handler: (i: unknown, c: { paseo: unknown }) => unknown }
  >();
  const subs = new Map<
    string,
    { contract: PluginSubscriptionContract; handler: (i: unknown, c: any) => Promise<void> }
  >();
  const hooks = new Map<string, Array<(p: unknown, c: PluginHookContext) => Promise<unknown>>>();
  const settingsListeners = new Set<(s: PluginSettingsState<never>) => void | Promise<void>>();
  let settingsState: PluginSettingsState<never> = {
    status: "ready",
    revision: "rev-1",
    values: {
      enabled: false,
      userScope: "user-a",
      defaultEngineId: "hermes-acp",
      staleTtlMs: 300_000,
      ...(opts.initialSettings ?? {}),
    },
  } as unknown as PluginSettingsState<never>;

  const agents = opts.agents ?? [
    makeAgent({ id: "asst-1", provider: "hermes/default" }),
    makeAgent({ id: "asst-2", provider: "codex/gpt-5" }),
  ];

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: opts.trustedServerId ?? "host-v11", label: "Trusted Host V11" },
        hosts: [],
      }),
    },
    agents: {
      list: async () => ({
        entries: agents.map((agent) => ({ agent })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
    workspaces: {
      list: async () => ({
        entries: [makeWorkspace({ id: "ws-main" })],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
  };

  const server = {
    registerSettings: () => ({
      read: async () => settingsState,
      subscribe: (fn: (s: PluginSettingsState<never>) => void | Promise<void>) => {
        settingsListeners.add(fn);
        return () => settingsListeners.delete(fn);
      },
    }),
    handle: (contract: PluginRpcContract | PluginSubscriptionContract, handler: unknown) => {
      if ("event" in contract) {
        subs.set(contract.name, {
          contract: contract as PluginSubscriptionContract,
          handler: handler as never,
        });
      } else {
        rpcs.set(contract.name, {
          contract: contract as PluginRpcContract,
          handler: handler as never,
        });
      }
    },
    addHook: (name: string, fn: (p: unknown, c: PluginHookContext) => Promise<unknown>) => {
      const arr = hooks.get(name) ?? [];
      arr.push(fn);
      hooks.set(name, arr);
      return () => {
        const cur = hooks.get(name) ?? [];
        hooks.set(
          name,
          cur.filter((x) => x !== fn),
        );
      };
    },
    notifications: {
      send: async () => {
        throw new Error("forbidden notifications.send");
      },
    },
  } as unknown as PluginServerContext;

  const invokeRpc = async <T = any>(name: string, input: unknown = {}): Promise<T> => {
    const entry = rpcs.get(name);
    assert.ok(entry, `Missing RPC ${name}`);
    const parsedIn = entry.contract.input.parse(input);
    const raw = await entry.handler(parsedIn, { paseo });
    return entry.contract.output.parse(raw) as T;
  };

  const openStream = (name: string, input: unknown = {}) => {
    const entry = subs.get(name);
    assert.ok(entry, `Missing subscription ${name}`);
    const parsedIn = entry.contract.input.parse(input);
    const events: any[] = [];
    const ac = new AbortController();
    const done = entry.handler(parsedIn, {
      paseo,
      signal: ac.signal,
      push: async (evt: unknown) => {
        events.push(entry.contract.event.parse(evt));
      },
    });
    return { events, abort: () => ac.abort(), done };
  };

  const pushSettings = async (values: Record<string, unknown>, revision: string) => {
    settingsState = { status: "ready", revision, values } as unknown as PluginSettingsState<never>;
    for (const fn of [...settingsListeners]) {
      await fn(settingsState);
    }
  };

  return { server, invokeRpc, openStream, pushSettings };
}

describe("paseo-yuguang v1.1: duty status, openTarget security & optional source SPI (snapshot_file + rpc_push)", () => {
  it("resolves a literal home prefix under the user's home, keeping explicit test overrides", () => {
    const previous = process.env.PASEO_HOME;
    try {
      process.env.PASEO_HOME = "  ~/lab-root  ";
      assert.equal(resolveControlledSourceFeedPaths().feedDir,
        path.join(os.homedir(), "lab-root", "plugin-data", "paseo-yuguang", "source-feeds"));
      assert.equal(resolveControlledSourceFeedPaths({ dataDir: os.tmpdir() }).feedDir,
        path.join(os.tmpdir(), "source-feeds"));
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
    }
  });

  it("preserves v1 schema backward compatibility and generic external-issue metadata exclusion", () => {
    const legacyV1Summary = {
      contractVersion: 1,
      pluginId: "paseo-yuguang",
      readOnlyMode: true,
      availability: "empty",
      trustworthyZero: true,
      degradedReasons: [],
      scope: {
        hostId: "host-v11",
        userScope: "user-a",
        assistantId: "asst-1",
        engineId: "hermes-acp",
        authGeneration: 1,
      },
      engineId: "hermes-acp",
      updatedAt: "2026-12-26T10:00:00.000Z",
      counts: {
        waitingDecision: 0,
        inProgress: 0,
        todoTotal: 0,
        discoveryCount: 0,
        doneCount: 0,
      },
      waitingDecision: [],
      inProgress: [],
      discoveries: [],
      sources: [],
      replacesNativeTaskCounts: false,
      replacesApprovalCounts: false,
    };
    const parsed = yuguangReadOnlySummarySchema.safeParse(legacyV1Summary);
    assert.equal(parsed.success, true, "v1 summary without contractMinor/duty/openTarget must parse");

    const parsedSettings = yuguangSettingsSchema.parse({
      enabled: false,
      optionalSources: [
        {
          sourceId: "sample-source",
          displayName: "Sample",
          contractVersion: 1,
        },
      ],
    });
    assert.equal(parsedSettings.optionalSources[0]?.feedMode, "inline");

    // Generic external issue metadata keys exclude RD/tracker sessions without intranet hardcoding
    const resolved = resolveAssistantIdentity({
      currentHostId: "host-v11",
      authGeneration: 1,
      agents: [
        {
          id: "tracker-session",
          hostId: "host-v11",
          provider: "hermes/default",
          status: "idle",
          metadata: {
            "paseo.assistantOwner": "personal-assistant",
            "paseo.assistantRole": "primary",
            "customTracker.issueIdentifier": "PROJ-42",
          },
        },
      ],
      engineRegistry: new EngineRegistry(),
    });
    assert.equal(resolved.status, "unbound");
  });

  it("enforces strict openTarget URL/ID validation and blocks script/file/data/traversal/credential injections", () => {
    // Valid targets
    const validTargets: OpenTarget[] = [
      { kind: "plugin_screen", pluginId: "task-board", screenId: "inbox", itemId: "PROJ-101", label: "查看看板" },
      { kind: "agent_session", agentId: "agent_01:child-2", label: "打开会话" },
      { kind: "external_url", url: "https://example.org/items/42?tab=detail", label: "打开外部页" },
      { kind: "external_url", url: "paseo://screen/task-board/detail", label: "打开 Paseo 链接" },
    ];
    for (const t of validTargets) {
      assert.equal(openTargetSchema.safeParse(t).success, true, `Expected valid target: ${JSON.stringify(t)}`);
    }

    // Forbidden URLs
    const badUrls = [
      "javascript:alert(1)",
      "JAVASCRIPT:void(0)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "http://example.org/insecure",
      "https://user:secret@example.org/private",
      "https://example.org/a/../b",
      "https://example.org/%2e%2e/secret",
      "https://example.org/line1\nline2",
      "https://example.org/has space",
      "paseo://../escape",
      "paseo://screen/bad..seg",
    ];
    for (const url of badUrls) {
      assert.equal(isSafeOpenTargetUrl(url), false, `Expected URL rejected: ${url}`);
      assert.equal(
        openTargetSchema.safeParse({ kind: "external_url", url }).success,
        false,
        `openTargetSchema must reject: ${url}`,
      );
    }

    // Forbidden IDs & mismatched kind fields
    const badTargets = [
      { kind: "plugin_screen", pluginId: "../evil", screenId: "main" },
      { kind: "plugin_screen", pluginId: "ok-plugin" }, // missing screenId
      { kind: "plugin_screen", pluginId: "ok-plugin", screenId: "main", url: "https://example.org" },
      { kind: "agent_session", agentId: "bad/id" },
      { kind: "agent_session", agentId: "ok-id", url: "https://example.org" },
      { kind: "external_url", label: "missing url" },
      { kind: "agent_session", agentId: "ok-id", label: "bad\u0007bell" },
    ];
    for (const bad of badTargets) {
      assert.equal(openTargetSchema.safeParse(bad).success, false, `Expected rejected target: ${JSON.stringify(bad)}`);
    }

    // Invalid sourceId traversal rejected at settings schema layer
    for (const badSourceId of ["../etc", "a/b", "a\\b", "UpperCase", "has space", "paseo-session-watch"]) {
      const res = yuguangSettingsSchema.safeParse({
        enabled: true,
        optionalSources: [
          {
            sourceId: badSourceId,
            displayName: "Bad",
            contractVersion: 1,
            feedMode: "snapshot_file",
          },
        ],
      });
      assert.equal(res.success, false, `Settings must reject sourceId: ${badSourceId}`);
    }
  });

  it("derives duty status safely across disabled/unbound/listening/stale/idle states and propagates openTarget", async () => {
    let nowMs = Date.parse("2026-12-26T10:00:00.000Z");
    const host = createV11Host({
      initialSettings: {
        enabled: false,
        userScope: "user-a",
        staleTtlMs: 60_000,
        optionalSources: [
          {
            sourceId: "duty-feed",
            displayName: "通用值守源",
            contractVersion: 1,
            enabled: true,
            feedMode: "inline",
            readonlyFeed: {
              contractVersion: 1,
              status: "ready",
              observedAt: "2026-12-26T10:00:00.000Z",
              ttlMs: 60_000,
              duty: {
                state: "listening",
                listening: true,
                verified: true,
                lastReceiveAt: "2026-12-26T09:59:00.000Z",
                scopeLabel: "值守范围 /Users/alice/secret token=sk_live_1234567890abcdef",
              },
              defaultOpenTarget: {
                kind: "plugin_screen",
                pluginId: "duty-plugin",
                screenId: "watch-panel",
                label: "打开值守面板",
              },
              observations: [
                {
                  matterId: "m-duty-1",
                  actionKey: "reply",
                  roundKey: "r1",
                  sourceSeq: 1,
                  observedAt: "2026-12-26T09:59:30.000Z",
                  kind: "actionable",
                  state: "waiting_decision",
                  countsAsTodo: true,
                  title: "待确认事项",
                  summary: "需要决策",
                  statusLabel: "待确认",
                  priority: "high",
                  openTarget: {
                    kind: "plugin_screen",
                    pluginId: "duty-plugin",
                    screenId: "detail",
                    itemId: "ITEM-9",
                    label: "查看详情",
                  },
                },
              ],
            },
          },
        ],
      },
    });

    const inst = createYuguangServer(host.server, { now: () => nowMs, staleTtlMs: 60_000 });
    try {
      await flush();

      // 1. Disabled -> duty.state="unknown", listening=false
      const disabledQ = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(disabledQ.availability, "disabled");
      assert.equal(disabledQ.contractVersion, PROJECTION_CONTRACT_VERSION);
      assert.equal(disabledQ.contractMinor, PROJECTION_CONTRACT_MINOR);
      assert.equal(disabledQ.duty?.state, "unknown");
      assert.equal(disabledQ.duty?.listening, false);

      // 2. Bound + healthy listening source -> duty.state="listening", listening=true, scopeLabel redacted, openTarget propagated
      await host.invokeRpc("yuguang.configure-binding", { enabled: true, assistantId: "asst-1" });
      const liveQ = await host.invokeRpc("yuguang.query-matters", {});
      const liveS = await host.invokeRpc("yuguang.get-readonly-summary", {});
      assert.equal(liveQ.availability, "ready");
      assert.equal(liveQ.duty?.state, "listening");
      assert.equal(liveQ.duty?.listening, true);
      assert.equal(liveQ.duty?.verified, true);
      assert.equal(liveQ.duty?.scopeLabel?.includes("/Users/alice"), false);
      assert.equal(liveQ.duty?.scopeLabel?.includes("sk_live_"), false);
      assert.equal(liveQ.defaultOpenTarget?.pluginId, "duty-plugin");
      assert.equal(liveQ.waitingDecision[0]?.openTarget?.itemId, "ITEM-9");
      assert.deepEqual(liveS.duty, liveQ.duty);
      assert.deepEqual(liveS.defaultOpenTarget, liveQ.defaultOpenTarget);
      assert.deepEqual(liveS.waitingDecision[0]?.openTarget, liveQ.waitingDecision[0]?.openTarget);

      // 3. Past TTL -> source stale -> duty.state="stale", listening=false (NEVER fakes listening!)
      nowMs += 120_000;
      const staleQ = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(staleQ.availability, "stale");
      assert.equal(staleQ.trustworthyZero, false);
      assert.equal(staleQ.duty?.state, "stale");
      assert.equal(staleQ.duty?.listening, false);
      assert.equal(staleQ.duty?.verified, false);

      // 4. Optional source transitions to healthy idle -> duty.state="idle", listening=false
      const freshIdleIso = new Date(nowMs).toISOString();
      await host.pushSettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 60_000,
          optionalSources: [
            {
              sourceId: "duty-feed",
              displayName: "通用值守源",
              contractVersion: 1,
              enabled: true,
              feedMode: "inline",
              readonlyFeed: {
                contractVersion: 1,
                status: "empty",
                observedAt: freshIdleIso,
                ttlMs: 60_000,
                duty: {
                  state: "idle",
                  listening: false,
                  verified: true,
                  scopeLabel: "已暂停值守",
                },
                observations: [],
              },
            },
          ],
        },
        "rev-idle-opt",
      );
      const idleQ = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(idleQ.availability, "empty");
      assert.equal(idleQ.trustworthyZero, true);
      assert.equal(idleQ.duty?.state, "idle");
      assert.equal(idleQ.duty?.listening, false);

      // 5. Revoked -> duty.state="unknown", listening=false
      await host.invokeRpc("yuguang.revoke-authorization", { reason: "test_revoke" });
      const revQ = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(revQ.duty?.state, "unknown");
      assert.equal(revQ.duty?.listening, false);
    } finally {
      await inst.dispose();
    }
  });

  it("enforces snapshot_file SPI security: missing, undeclared, symlink, oversize, bad JSON, sourceId spoof, TTL, strict authDomain & revoke-rebind epoch barrier", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yg-file-spi-"));
    const feedDir = path.join(tmpDir, "source-feeds");
    await fs.mkdir(feedDir, { recursive: true, mode: 0o700 });

    let nowMs = Date.parse("2026-12-26T10:00:00.000Z");
    const host = createV11Host({
      initialSettings: {
        enabled: false,
        userScope: "user-a",
        staleTtlMs: 60_000,
        optionalSources: [
          {
            sourceId: "ext-file-src",
            displayName: "受控文件源",
            contractVersion: 1,
            enabled: true,
            feedMode: "snapshot_file",
          },
        ],
      },
    });
    const inst = createYuguangServer(host.server, {
      now: () => nowMs,
      staleTtlMs: 60_000,
      sourceFeedDir: feedDir,
    });

    const targetFile = path.join(feedDir, "ext-file-src.json");
    const writeFeed = async (obj: unknown) => {
      await fs.writeFile(targetFile, JSON.stringify(obj, null, 2), { encoding: "utf8", mode: 0o600 });
    };

    try {
      await flush();

      // Undeclared file in source-feeds MUST be ignored completely
      await fs.writeFile(
        path.join(feedDir, "undeclared-rogue.json"),
        JSON.stringify({
          sourceId: "undeclared-rogue",
          contractVersion: 1,
          status: "ready",
          observedAt: "2026-12-26T10:00:00.000Z",
          authDomain: {
            hostId: "host-v11",
            userScope: "user-a",
            assistantId: "asst-1",
            engineId: "hermes-acp",
          },
          observations: [
            {
              matterId: "rogue-1",
              actionKey: "act",
              roundKey: "r1",
              sourceSeq: 1,
              observedAt: "2026-12-26T10:00:00.000Z",
              kind: "actionable",
              state: "waiting_decision",
              countsAsTodo: true,
              title: "未声明文件不应读取",
              statusLabel: "待确认",
            },
          ],
        }),
        "utf8",
      );

      await host.invokeRpc("yuguang.configure-binding", { enabled: true, assistantId: "asst-1" });

      // 1. Missing declared file -> not_installed (never fakes trustworthyZero)
      const qMissing = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(qMissing.sources.some((s: any) => s.sourceId === "undeclared-rogue"), false);
      const missingDiag = qMissing.sources.find((s: any) => s.sourceId === "ext-file-src");
      assert.equal(missingDiag?.status, "not_installed");
      assert.equal(qMissing.trustworthyZero, false);

      // 2. Valid snapshot file (4-tuple authDomain without authGeneration, observedAt >= boundAt)
      await writeFeed({
        sourceId: "ext-file-src",
        contractVersion: 1,
        status: "ready",
        observedAt: new Date(nowMs).toISOString(),
        ttlMs: 60_000,
        duty: { state: "listening", listening: true, verified: true, scopeLabel: "文件值守" },
        defaultOpenTarget: { kind: "external_url", url: "https://example.org/board" },
        authDomain: {
          hostId: "host-v11",
          userScope: "user-a",
          assistantId: "asst-1",
          engineId: "hermes-acp",
        },
        observations: [
          {
            matterId: "file-m-1",
            actionKey: "approve",
            roundKey: "r1",
            sourceSeq: 1,
            observedAt: new Date(nowMs).toISOString(),
            kind: "actionable",
            state: "waiting_decision",
            countsAsTodo: true,
            title: "受控文件只读待办",
            summary: "来自合法快照文件",
            statusLabel: "待审批",
            priority: "high",
            openTarget: { kind: "external_url", url: "paseo://screen/ext-file-src/item-1" },
          },
        ],
      });
      const qValid = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(qValid.availability, "ready");
      assert.equal(qValid.waitingDecision.length, 1);
      assert.equal(qValid.waitingDecision[0]?.matterId, "file-m-1");
      assert.equal(qValid.waitingDecision[0]?.openTarget?.url, "paseo://screen/ext-file-src/item-1");
      assert.equal(qValid.duty?.state, "listening");
      assert.equal(qValid.duty?.listening, true);

      // 3. Revoke -> rebind SAME assistantId later -> pre-revocation file (observedAt < new boundAt) MUST be rejected as unauthorized!
      await host.invokeRpc("yuguang.revoke-authorization", { reason: "user_revoke" });
      nowMs += 5_000;
      await host.invokeRpc("yuguang.configure-binding", { enabled: true, assistantId: "asst-1" });
      const qOldPreRevoke = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(qOldPreRevoke.waitingDecision.length, 0, "Pre-revocation file must NOT be reused after rebinding same assistant");
      assert.equal(
        qOldPreRevoke.sources.find((s: any) => s.sourceId === "ext-file-src")?.status,
        "unauthorized",
      );
      assert.equal(qOldPreRevoke.trustworthyZero, false);

      // 4. Missing authDomain -> unauthorized
      await writeFeed({
        sourceId: "ext-file-src",
        contractVersion: 1,
        status: "empty",
        observedAt: new Date(nowMs).toISOString(),
        observations: [],
      });
      const qNoDomain = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(qNoDomain.sources.find((s: any) => s.sourceId === "ext-file-src")?.status, "unauthorized");
      assert.equal(qNoDomain.trustworthyZero, false);

      // 5. Cross-assistant authDomain -> unauthorized
      await writeFeed({
        sourceId: "ext-file-src",
        contractVersion: 1,
        status: "empty",
        observedAt: new Date(nowMs).toISOString(),
        authDomain: {
          hostId: "host-v11",
          userScope: "user-a",
          assistantId: "asst-OTHER",
          engineId: "hermes-acp",
        },
        observations: [],
      });
      const qCrossAsst = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(qCrossAsst.sources.find((s: any) => s.sourceId === "ext-file-src")?.status, "unauthorized");

      // 6. Wrong sourceId inside JSON -> unavailable
      await writeFeed({
        sourceId: "spoofed-other",
        contractVersion: 1,
        status: "empty",
        observedAt: new Date(nowMs).toISOString(),
        authDomain: {
          hostId: "host-v11",
          userScope: "user-a",
          assistantId: "asst-1",
          engineId: "hermes-acp",
        },
        observations: [],
      });
      const qSpoof = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(qSpoof.sources.find((s: any) => s.sourceId === "ext-file-src")?.status, "unavailable");

      // 7. Bad JSON -> unavailable
      await fs.writeFile(targetFile, "{ broken json", "utf8");
      const qBadJson = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(qBadJson.sources.find((s: any) => s.sourceId === "ext-file-src")?.status, "unavailable");
      assert.equal(qBadJson.trustworthyZero, false);

      // 8. Oversized file (> 512 KiB) -> unavailable
      await fs.writeFile(targetFile, "x".repeat(600_000), "utf8");
      const qOversize = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(qOversize.sources.find((s: any) => s.sourceId === "ext-file-src")?.status, "unavailable");

      // 9. Symlink target file -> fail-closed unavailable
      const outsideSecret = path.join(tmpDir, "outside.json");
      await fs.writeFile(outsideSecret, JSON.stringify({ secret: true }), "utf8");
      await fs.unlink(targetFile);
      await fs.symlink(outsideSecret, targetFile);
      const qSymlink = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(qSymlink.sources.find((s: any) => s.sourceId === "ext-file-src")?.status, "unavailable");
      assert.equal(qSymlink.trustworthyZero, false);
      await fs.unlink(targetFile);

      // 10. Expired TTL -> stale & duty.listening=false
      await writeFeed({
        sourceId: "ext-file-src",
        contractVersion: 1,
        status: "empty",
        observedAt: new Date(nowMs).toISOString(),
        ttlMs: 10_000,
        duty: { state: "listening", listening: true, verified: true },
        authDomain: {
          hostId: "host-v11",
          userScope: "user-a",
          assistantId: "asst-1",
          engineId: "hermes-acp",
        },
        observations: [],
      });
      nowMs += 30_000;
      const qExpired = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(qExpired.sources.find((s: any) => s.sourceId === "ext-file-src")?.status, "stale");
      assert.equal(qExpired.duty?.state, "stale");
      assert.equal(qExpired.duty?.listening, false);
    } finally {
      await inst.dispose();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces rpc_push whitelist, authDomain, live stream broadcast, and immediate clear on revoke/switch/removal (in-memory only)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yg-rpc-push-"));
    const feedDir = path.join(tmpDir, "source-feeds");
    await fs.mkdir(feedDir, { recursive: true, mode: 0o700 });

    const nowMs = Date.parse("2026-12-26T10:00:00.000Z");
    const nowIso = new Date(nowMs).toISOString();
    const host = createV11Host({
      initialSettings: {
        enabled: false,
        userScope: "user-a",
        staleTtlMs: 300_000,
        engines: [
          {
            engineId: "codex-acp",
            displayName: "Codex ACP",
            protocol: "acp",
            providerPrefixes: ["codex"],
            isDefaultSelfUse: false,
          },
        ],
        optionalSources: [
          {
            sourceId: "push-src",
            displayName: "内存推送源",
            contractVersion: 1,
            enabled: true,
            feedMode: "rpc_push",
          },
          {
            sourceId: "inline-only-src",
            displayName: "仅内联源",
            contractVersion: 1,
            enabled: true,
            feedMode: "inline",
          },
        ],
      },
    });
    const inst = createYuguangServer(host.server, {
      now: () => nowMs,
      staleTtlMs: 300_000,
      sourceFeedDir: feedDir,
    });

    try {
      await flush();

      // 1. Before authorization/binding -> rejected
      const preAuth = await host.invokeRpc("yuguang.publish-source-snapshot", {
        sourceId: "push-src",
        contractVersion: 1,
        status: "empty",
        observedAt: nowIso,
        authDomain: {
          hostId: "host-v11",
          userScope: "user-a",
          assistantId: "asst-1",
          engineId: "hermes-acp",
        },
        observations: [],
      });
      assert.equal(preAuth.accepted, false);

      // Bind asst-1
      const bound = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        assistantId: "asst-1",
      });
      const currentGen = bound.state.authGeneration;

      // 2. Unwhitelisted or inline-only source -> rejected
      const unwhitelisted = await host.invokeRpc("yuguang.publish-source-snapshot", {
        sourceId: "unknown-src",
        contractVersion: 1,
        status: "empty",
        observedAt: nowIso,
        authDomain: {
          hostId: "host-v11",
          userScope: "user-a",
          assistantId: "asst-1",
          engineId: "hermes-acp",
          authGeneration: currentGen,
        },
        observations: [],
      });
      assert.equal(unwhitelisted.accepted, false);

      const inlineOnly = await host.invokeRpc("yuguang.publish-source-snapshot", {
        sourceId: "inline-only-src",
        contractVersion: 1,
        status: "empty",
        observedAt: nowIso,
        authDomain: {
          hostId: "host-v11",
          userScope: "user-a",
          assistantId: "asst-1",
          engineId: "hermes-acp",
          authGeneration: currentGen,
        },
        observations: [],
      });
      assert.equal(inlineOnly.accepted, false);

      // 3. Cross-assistant push -> rejected
      const crossAsst = await host.invokeRpc("yuguang.publish-source-snapshot", {
        sourceId: "push-src",
        contractVersion: 1,
        status: "empty",
        observedAt: nowIso,
        authDomain: {
          hostId: "host-v11",
          userScope: "user-a",
          assistantId: "asst-2",
          engineId: "hermes-acp",
        },
        observations: [],
      });
      assert.equal(crossAsst.accepted, false);

      // 4. Open summary stream -> push valid snapshot -> stream broadcasts & zero files written to disk!
      const stream = host.openStream("yuguang.summary-stream", {});
      await flush();
      const countBeforePush = stream.events.length;

      const accepted = await host.invokeRpc("yuguang.publish-source-snapshot", {
        sourceId: "push-src",
        contractVersion: 1,
        status: "ready",
        observedAt: nowIso,
        duty: { state: "listening", listening: true, verified: true, scopeLabel: "实时推送" },
        observations: [
          {
            matterId: "push-m-1",
            actionKey: "review",
            roundKey: "r1",
            sourceSeq: 1,
            observedAt: nowIso,
            kind: "actionable",
            state: "waiting_decision",
            countsAsTodo: true,
            title: "实时推送事项",
            summary: "仅存内存不落盘",
            statusLabel: "待处理",
            priority: "high",
            openTarget: { kind: "agent_session", agentId: "asst-1", label: "打开助理" },
          },
        ],
        authDomain: {
          hostId: "host-v11",
          userScope: "user-a",
          assistantId: "asst-1",
          engineId: "hermes-acp",
          authGeneration: currentGen,
        },
      });
      assert.equal(accepted.accepted, true);
      await flush();

      assert.equal(stream.events.length > countBeforePush, true, "summary-stream must broadcast after rpc_push");
      const latestStream = stream.events[stream.events.length - 1];
      assert.equal(latestStream.waitingDecision.some((i: any) => i.matterId === "push-m-1"), true);
      assert.equal(latestStream.duty?.listening, true);

      // Confirm rpc_push wrote ZERO files to feedDir
      const filesOnDisk = await fs.readdir(feedDir);
      assert.deepEqual(filesOnDisk, []);

      stream.abort();
      await stream.done;

      // 5. Switch engine -> pushed cache cleared immediately, zero leakage into codex-acp
      await host.invokeRpc("yuguang.switch-engine", {
        engineId: "codex-acp",
        assistantId: "asst-2",
        provider: "codex/gpt-5",
      });
      const qAfterSwitch = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(qAfterSwitch.waitingDecision.length, 0);
      assert.equal(qAfterSwitch.sources.find((s: any) => s.sourceId === "push-src")?.status, "not_installed");

      // 6. Push under codex-acp, then revoke -> cache cleared immediately & rebind sees not_installed
      const push2 = await host.invokeRpc("yuguang.publish-source-snapshot", {
        sourceId: "push-src",
        contractVersion: 1,
        status: "ready",
        observedAt: nowIso,
        authDomain: {
          hostId: "host-v11",
          userScope: "user-a",
          assistantId: "asst-2",
          engineId: "codex-acp",
        },
        observations: [
          {
            matterId: "push-m-2",
            actionKey: "review",
            roundKey: "r1",
            sourceSeq: 1,
            observedAt: nowIso,
            kind: "actionable",
            state: "waiting_decision",
            countsAsTodo: true,
            title: "撤权后必须清空",
            statusLabel: "待处理",
          },
        ],
      });
      assert.equal(push2.accepted, true);
      await host.invokeRpc("yuguang.revoke-authorization", { reason: "clear_push_cache" });
      await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        assistantId: "asst-2",
        engineId: "codex-acp",
        provider: "codex/gpt-5",
      });
      const qAfterRevokeRebind = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(qAfterRevokeRebind.waitingDecision.length, 0);
      assert.equal(
        qAfterRevokeRebind.sources.find((s: any) => s.sourceId === "push-src")?.status,
        "not_installed",
      );
    } finally {
      await inst.dispose();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
