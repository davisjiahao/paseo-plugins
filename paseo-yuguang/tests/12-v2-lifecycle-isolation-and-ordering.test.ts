import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type {
  PluginHookContext,
  PluginServerContext,
  PluginSettingsState,
  PluginSubscriptionContext,
} from "@getpaseo/plugin/server";
import type { PluginRpcContract, PluginSubscriptionContract } from "@getpaseo/plugin";
import { createYuguangServer } from "../index.server.ts";

interface MockAgent {
  id: string;
  workspaceId: string | null;
  provider: string;
  status: "initializing" | "idle" | "running" | "error" | "closed";
  title: string | null;
  cwd: string;
  background?: boolean;
  archivedAt?: string | null;
  updatedAt?: string;
  labels?: Record<string, string>;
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
    updatedAt: "2026-12-26T05:00:00.000Z",
    labels: {},
    metadata: {},
    ...overrides,
  };
}

async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
}

function createIsolatedHost(opts: {
  trustedServerId?: string;
  initialSettings?: Record<string, unknown>;
  getAgents: () => MockAgent[];
}) {
  const rpcs = new Map<
    string,
    { contract: PluginRpcContract; handler: (i: unknown, c: { paseo: unknown }) => unknown }
  >();
  const subs = new Map<
    string,
    {
      contract: PluginSubscriptionContract;
      handler: (i: unknown, c: PluginSubscriptionContext) => Promise<void>;
    }
  >();
  const settingsListeners = new Set<(s: PluginSettingsState<never>) => void | Promise<void>>();
  let settingsState: PluginSettingsState<never> = {
    status: "ready",
    revision: "rev-1",
    values: {
      enabled: false,
      userScope: "demo",
      defaultEngineId: "hermes-acp",
      staleTtlMs: 60_000,
      ...(opts.initialSettings ?? {}),
    },
  } as unknown as PluginSettingsState<never>;

  const serverId = opts.trustedServerId ?? "host-v2";
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId, label: "Synthetic V2 Host" },
        hosts: [],
      }),
    },
    agents: {
      list: async () => ({
        entries: opts.getAgents().map((agent) => ({ agent })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
    workspaces: {
      list: async () => ({
        entries: [
          {
            id: "ws-main",
            projectId: "proj-personal",
            projectRootPath: "/isolated/personal",
            workspaceDirectory: "/isolated/personal",
            name: "Personal",
            metadata: {},
          },
        ],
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
    addHook: (_name: string, _fn: (p: unknown, c: PluginHookContext) => Promise<unknown>) => () => {},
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

  const openStream = <T = any>(name: string, input: unknown = {}) => {
    const entry = subs.get(name);
    assert.ok(entry, `Missing subscription ${name}`);
    const parsedIn = entry.contract.input.parse(input);
    const events: T[] = [];
    const ac = new AbortController();
    let closed = false;
    const done = Promise.resolve(
      entry.handler(parsedIn, {
        paseo: paseo as never,
        signal: ac.signal,
        push: async (evt: unknown) => {
          events.push(entry.contract.event.parse(evt) as T);
        },
      }),
    ).finally(() => {
      closed = true;
    });
    return {
      events,
      get closed() {
        return closed;
      },
      abort: () => ac.abort(),
      done,
    };
  };

  const pushSettings = async (values: Record<string, unknown>, revision: string) => {
    settingsState = { status: "ready", revision, values } as unknown as PluginSettingsState<never>;
    for (const fn of [...settingsListeners]) {
      await fn(settingsState);
    }
  };

  return { server, invokeRpc, openStream, pushSettings };
}

function makeTodoObservation(
  observedAt: string,
  overrides: Partial<{
    matterId: string;
    actionKey: string;
    roundKey: string;
    sourceSeq: number;
    kind: "actionable" | "discovery" | "ordinary_chat";
    state: "waiting_decision" | "in_progress" | "done" | "dismissed";
    countsAsTodo: boolean;
    title: string;
    statusLabel: string;
  }> = {},
) {
  return {
    matterId: "m-1",
    actionKey: "reply",
    roundKey: "r-1",
    sourceSeq: 1,
    observedAt,
    kind: "actionable" as const,
    state: "waiting_decision" as const,
    countsAsTodo: true,
    title: "合成待办",
    summary: "离线回归夹具",
    statusLabel: "待确认",
    priority: "high" as const,
    ...overrides,
  };
}

describe("paseo-yuguang v2 lifecycle isolation, push ordering & projection regressions (B1/B2/A1/A2/A4)", () => {
  it("B1: blocks pre-revocation disk snapshot with same authGeneration after plugin reload, rejects invalid observedAt, and accepts fresh post-reload publish", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yg-b1-reload-"));
    const feedDir = path.join(tmpDir, "source-feeds");
    await fs.mkdir(feedDir, { recursive: true, mode: 0o700 });

    let nowMs = Date.parse("2026-12-26T05:00:00.000Z");
    const iso = (offsetMs = 0) => new Date(nowMs + offsetMs).toISOString();
    const agents = [makeAgent({ id: "asst-a" })];
    const sourceId = "ext-src";
    const filePath = path.join(feedDir, `${sourceId}.json`);
    const baseDomain = {
      hostId: "host-v2",
      userScope: "demo",
      assistantId: "asst-a",
      engineId: "hermes-acp",
    };

    const writeDisk = async (payload: unknown) => {
      await fs.writeFile(filePath, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
    };

    const makeHost = () =>
      createIsolatedHost({
        initialSettings: {
          enabled: true,
          userScope: "demo",
          staleTtlMs: 60_000,
          optionalSources: [
            {
              sourceId,
              displayName: "受控文件源",
              contractVersion: 1,
              enabled: true,
              feedMode: "snapshot_file",
            },
          ],
        },
        getAgents: () => agents,
      });

    try {
      // Instance 1: bind asst-a (authGeneration=1), write file with explicit authGeneration=1
      const host1 = makeHost();
      const inst1 = createYuguangServer(host1.server, { now: () => nowMs, sourceFeedDir: feedDir });
      try {
        await flush();
        const bind1 = await host1.invokeRpc("yuguang.configure-binding", {
          enabled: true,
          assistantId: "asst-a",
        });
        assert.equal(bind1.state.authGeneration, 1);

        nowMs += 1_000;
        await writeDisk({
          sourceId,
          contractVersion: 1,
          status: "ready",
          observedAt: iso(),
          authDomain: { ...baseDomain, authGeneration: 1 },
          observations: [makeTodoObservation(iso(), { matterId: "pre-revoke-row" })],
        });
        const s1 = await host1.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
        assert.equal(s1.counts.todoTotal, 1);
        assert.equal(s1.waitingDecision[0]?.matterId, "pre-revoke-row");

        await host1.invokeRpc("yuguang.revoke-authorization", { reason: "test-revoke" });
      } finally {
        await inst1.dispose();
      }

      // Instance 2 (plugin reload 5s later): cold start must NOT auto-authorize; rebind same assistant -> authGeneration=1 again!
      nowMs += 5_000;
      const host2 = makeHost();
      const inst2 = createYuguangServer(host2.server, { now: () => nowMs, sourceFeedDir: feedDir });
      try {
        await flush();
        const coldSummary = await host2.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
        assert.equal(coldSummary.availability, "unbound");
        assert.equal(coldSummary.counts.todoTotal, 0);

        const bind2 = await host2.invokeRpc("yuguang.configure-binding", {
          enabled: true,
          assistantId: "asst-a",
        });
        assert.equal(bind2.state.authGeneration, 1, "Reloaded instance restarts authGeneration at 1");

        // Pre-revocation file with same authGeneration=1 MUST be rejected because observedAt < new binding epoch!
        const afterReload = await host2.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
        assert.equal(afterReload.counts.todoTotal, 0);
        assert.equal(afterReload.trustworthyZero, false);
        assert.equal(
          afterReload.sources.find((s: any) => s.sourceId === sourceId)?.status,
          "unauthorized",
        );

        // Invalid observedAt even with matching authGeneration=1 MUST be rejected (both disk & push)
        await writeDisk({
          sourceId,
          contractVersion: 1,
          status: "ready",
          observedAt: "not-a-valid-date",
          authDomain: { ...baseDomain, authGeneration: 1 },
          observations: [makeTodoObservation(iso(), { matterId: "bad-date-row" })],
        });
        const badDateSummary = await host2.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
        assert.equal(badDateSummary.counts.todoTotal, 0);
        assert.equal(
          badDateSummary.sources.find((s: any) => s.sourceId === sourceId)?.status,
          "unauthorized",
        );

        const badDatePush = await host2.invokeRpc("yuguang.publish-source-snapshot", {
          sourceId,
          contractVersion: 1,
          status: "ready",
          observedAt: "not-a-valid-date",
          authDomain: { ...baseDomain, authGeneration: 1 },
          observations: [],
        });
        assert.equal(badDatePush.accepted, false);

        // Positive control: fresh snapshot published AFTER reload rebind (observedAt >= new boundAt) MUST pass!
        nowMs += 1_000;
        await writeDisk({
          sourceId,
          contractVersion: 1,
          status: "ready",
          observedAt: iso(),
          authDomain: { ...baseDomain, authGeneration: 1 },
          observations: [makeTodoObservation(iso(), { matterId: "post-reload-fresh-row" })],
        });
        const freshSummary = await host2.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
        assert.equal(freshSummary.availability, "ready");
        assert.equal(freshSummary.counts.todoTotal, 1);
        assert.equal(freshSummary.waitingDecision[0]?.matterId, "post-reload-fresh-row");
      } finally {
        await inst2.dispose();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  for (const mode of ["rpc_push", "snapshot_file"] as const) {
    it(`B2 (${mode}): auto protocol_primary switch A -> B -> A bumps authGeneration, clears caches, closes old stream, and rejects prior snapshot`, async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), `yg-b2-${mode}-`));
      const feedDir = path.join(tmpDir, "source-feeds");
      await fs.mkdir(feedDir, { recursive: true, mode: 0o700 });

      let nowMs = Date.parse("2026-12-26T05:10:00.000Z");
      const iso = (offsetMs = 0) => new Date(nowMs + offsetMs).toISOString();
      const sourceId = "auto-src";
      const primaryMeta = {
        "paseo.assistantOwner": "personal-assistant",
        "paseo.assistantRole": "primary",
      };
      let activePrimaryId: "asst-a" | "asst-b" | null = "asst-a";

      const getAgents = (): MockAgent[] => [
        makeAgent({
          id: "asst-a",
          metadata: primaryMeta,
          archivedAt: activePrimaryId === "asst-a" ? null : iso(),
        }),
        makeAgent({
          id: "asst-b",
          metadata: primaryMeta,
          archivedAt: activePrimaryId === "asst-b" ? null : iso(),
        }),
      ];

      const optSources = [
        {
          sourceId,
          displayName: "自动切换测试源",
          contractVersion: 1,
          enabled: true,
          feedMode: mode,
        },
      ];

      const host = createIsolatedHost({
        initialSettings: {
          enabled: false,
          userScope: "demo",
          staleTtlMs: 60_000,
          optionalSources: optSources,
        },
        getAgents,
      });

      const inst = createYuguangServer(host.server, { now: () => nowMs, sourceFeedDir: feedDir });
      try {
        await flush();
        // Disabled initially
        const disabledSummary = await host.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
        assert.equal(disabledSummary.availability, "disabled");

        // Explicitly toggle enabled: false -> true (auto protocol_primary binds A at gen=1)
        await host.pushSettings(
          {
            enabled: true,
            userScope: "demo",
            defaultEngineId: "hermes-acp",
            staleTtlMs: 60_000,
            optionalSources: optSources,
          },
          "rev-enable",
        );

        const sInit = await host.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
        assert.equal(sInit.scope?.assistantId, "asst-a");
        assert.equal(sInit.scope?.authGeneration, 1);

        // Open stream under A (gen=1)
        const streamA = host.openStream("yuguang.summary-stream", { hostId: "host-v2" });
        await flush();
        assert.equal(streamA.events.length >= 1, true);
        assert.equal(streamA.closed, false);

        // Publish 1 todo for A
        nowMs += 1_000;
        const authA = {
          hostId: "host-v2",
          userScope: "demo",
          assistantId: "asst-a",
          engineId: "hermes-acp",
        };
        if (mode === "rpc_push") {
          const res = await host.invokeRpc("yuguang.publish-source-snapshot", {
            sourceId,
            contractVersion: 1,
            status: "ready",
            observedAt: iso(),
            authDomain: authA,
            observations: [makeTodoObservation(iso(), { matterId: "a-before-switch" })],
          });
          assert.equal(res.accepted, true);
        } else {
          await fs.writeFile(
            path.join(feedDir, `${sourceId}.json`),
            JSON.stringify({
              sourceId,
              contractVersion: 1,
              status: "ready",
              observedAt: iso(),
              authDomain: authA,
              observations: [makeTodoObservation(iso(), { matterId: "a-before-switch" })],
            }),
            { encoding: "utf8", mode: 0o600 },
          );
        }

        const summaryA = await host.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
        assert.equal(summaryA.scope?.assistantId, "asst-a");
        assert.equal(summaryA.scope?.authGeneration, 1);
        assert.equal(summaryA.counts.todoTotal, 1);

        // Switch sole primary A -> B
        nowMs += 2_000;
        activePrimaryId = "asst-b";
        const summaryB = await host.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
        assert.equal(summaryB.scope?.assistantId, "asst-b");
        assert.equal(summaryB.scope?.authGeneration, 2, "A->B must bump authGeneration");
        assert.equal(summaryB.counts.todoTotal, 0);

        // Old stream opened under A MUST close automatically and never receive B's scope
        await streamA.done;
        assert.equal(streamA.closed, true);
        assert.equal(
          streamA.events.some((e: any) => e.scope?.assistantId === "asst-b"),
          false,
          "Old subscription under A must never emit B's data",
        );

        // Switch sole primary back B -> A (without republishing)
        nowMs += 2_000;
        activePrimaryId = "asst-a";
        const summaryA2 = await host.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
        assert.equal(summaryA2.scope?.assistantId, "asst-a");
        assert.equal(summaryA2.scope?.authGeneration, 3, "B->A must bump authGeneration again");
        assert.equal(summaryA2.counts.todoTotal, 0, "Old A snapshot must NOT revive on return to A");
        assert.equal(summaryA2.trustworthyZero, false);

        // Positive control: fresh snapshot published AFTER returning to A MUST be visible
        nowMs += 1_000;
        if (mode === "rpc_push") {
          const res2 = await host.invokeRpc("yuguang.publish-source-snapshot", {
            sourceId,
            contractVersion: 1,
            status: "ready",
            observedAt: iso(),
            authDomain: { ...authA, authGeneration: 3 },
            observations: [makeTodoObservation(iso(), { matterId: "a-after-return" })],
          });
          assert.equal(res2.accepted, true);
        } else {
          await fs.writeFile(
            path.join(feedDir, `${sourceId}.json`),
            JSON.stringify({
              sourceId,
              contractVersion: 1,
              status: "ready",
              observedAt: iso(),
              authDomain: { ...authA, authGeneration: 3 },
              observations: [makeTodoObservation(iso(), { matterId: "a-after-return" })],
            }),
            { encoding: "utf8", mode: 0o600 },
          );
        }
        const summaryA3 = await host.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
        assert.equal(summaryA3.availability, "ready");
        assert.equal(summaryA3.counts.todoTotal, 1);
        assert.equal(summaryA3.waitingDecision[0]?.matterId, "a-after-return");
      } finally {
        await inst.dispose();
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });
  }

  it("A1: rejects late older pushed batch preserving newer todo, and marks same/later-timestamp seq regression untrustworthy instead of trustworthyZero", async () => {
    let nowMs = Date.parse("2026-12-26T05:20:00.000Z");
    const iso = (offsetMs = 0) => new Date(nowMs + offsetMs).toISOString();
    const sourceId = "push-order-src";
    const agents = [makeAgent({ id: "asst-a" })];
    const authA = {
      hostId: "host-v2",
      userScope: "demo",
      assistantId: "asst-a",
      engineId: "hermes-acp",
    };

    const host = createIsolatedHost({
      initialSettings: {
        enabled: true,
        userScope: "demo",
        staleTtlMs: 60_000,
        optionalSources: [
          {
            sourceId,
            displayName: "推送顺序源",
            contractVersion: 1,
            enabled: true,
            feedMode: "rpc_push",
          },
        ],
      },
      getAgents: () => agents,
    });
    const inst = createYuguangServer(host.server, { now: () => nowMs });
    try {
      await flush();
      await host.invokeRpc("yuguang.configure-binding", { enabled: true, assistantId: "asst-a" });

      // 1. Push newer batch seq=2 at T+3s
      nowMs += 3_000;
      const pNew = await host.invokeRpc("yuguang.publish-source-snapshot", {
        sourceId,
        contractVersion: 1,
        status: "ready",
        observedAt: iso(),
        authDomain: authA,
        observations: [makeTodoObservation(iso(), { sourceSeq: 2, title: "最新待办seq2" })],
      });
      assert.equal(pNew.accepted, true);

      const q1 = await host.invokeRpc("yuguang.query-matters", { hostId: "host-v2" });
      assert.equal(q1.availability, "ready");
      assert.equal(q1.counts.todoTotal, 1);

      // 2. Late older-timestamp batch (T+2s, seq=1) MUST be rejected & preserve cached seq=2 todo
      const pLate = await host.invokeRpc("yuguang.publish-source-snapshot", {
        sourceId,
        contractVersion: 1,
        status: "ready",
        observedAt: iso(-1_000),
        authDomain: authA,
        observations: [makeTodoObservation(iso(-1_000), { sourceSeq: 1, title: "迟到旧批次seq1" })],
      });
      assert.equal(pLate.accepted, false);

      const q2 = await host.invokeRpc("yuguang.query-matters", { hostId: "host-v2" });
      assert.equal(q2.availability, "ready");
      assert.equal(q2.counts.todoTotal, 1);
      assert.equal(q2.trustworthyZero, false);
      assert.equal(q2.waitingDecision[0]?.latestSeq, 2);

      // 3. Same-or-later timestamp batch (T+4s) with regressed seq=1 cannot restore seq=2 -> MUST NOT report trustworthyZero!
      nowMs += 1_000;
      const pRegress = await host.invokeRpc("yuguang.publish-source-snapshot", {
        sourceId,
        contractVersion: 1,
        status: "ready",
        observedAt: iso(),
        authDomain: authA,
        observations: [makeTodoObservation(iso(), { sourceSeq: 1, title: "序号回退seq1" })],
      });
      assert.equal(pRegress.accepted, true);

      const q3 = await host.invokeRpc("yuguang.query-matters", { hostId: "host-v2" });
      assert.equal(q3.outOfOrderDroppedCount, 1);
      assert.equal(q3.counts.todoTotal, 0);
      assert.equal(q3.trustworthyZero, false, "Regressed seq dropping last todo must NEVER claim trustworthyZero");
      assert.equal(q3.availability, "stale");
      assert.equal(q3.degradedReasons.length > 0, true);

      // 4. Positive control: newer seq=3 done recovers cleanly to trustworthyZero=true
      nowMs += 1_000;
      const pDone = await host.invokeRpc("yuguang.publish-source-snapshot", {
        sourceId,
        contractVersion: 1,
        status: "ready",
        observedAt: iso(),
        authDomain: authA,
        observations: [makeTodoObservation(iso(), { sourceSeq: 3, state: "done", statusLabel: "已办" })],
      });
      assert.equal(pDone.accepted, true);
      const q4 = await host.invokeRpc("yuguang.query-matters", { hostId: "host-v2" });
      assert.equal(q4.availability, "empty");
      assert.equal(q4.trustworthyZero, true);
      assert.equal(q4.counts.doneCount, 1);
    } finally {
      await inst.dispose();
    }
  });

  it("A2: excludes pre-rebind disk file when fresh authorized push exists, keeps old-file rejection when no valid push exists, and does not mask corrupted disk files", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yg-a2-push-over-old-file-"));
    const feedDir = path.join(tmpDir, "source-feeds");
    await fs.mkdir(feedDir, { recursive: true, mode: 0o700 });

    let nowMs = Date.parse("2026-12-26T05:30:00.000Z");
    const iso = (offsetMs = 0) => new Date(nowMs + offsetMs).toISOString();
    const sourceId = "dual-src";
    const filePath = path.join(feedDir, `${sourceId}.json`);
    const agents = [makeAgent({ id: "asst-a" })];
    const authA = {
      hostId: "host-v2",
      userScope: "demo",
      assistantId: "asst-a",
      engineId: "hermes-acp",
    };

    const host = createIsolatedHost({
      initialSettings: {
        enabled: true,
        userScope: "demo",
        staleTtlMs: 60_000,
        optionalSources: [
          {
            sourceId,
            displayName: "双通道文件源",
            contractVersion: 1,
            enabled: true,
            feedMode: "snapshot_file",
          },
        ],
      },
      getAgents: () => agents,
    });
    const inst = createYuguangServer(host.server, { now: () => nowMs, sourceFeedDir: feedDir });
    try {
      await flush();
      await host.invokeRpc("yuguang.configure-binding", { enabled: true, assistantId: "asst-a" });

      // 1. Write pre-revoke file on disk -> visible
      nowMs += 1_000;
      await fs.writeFile(
        filePath,
        JSON.stringify({
          sourceId,
          contractVersion: 1,
          status: "ready",
          observedAt: iso(),
          authDomain: authA,
          observations: [makeTodoObservation(iso(), { matterId: "old-disk-todo" })],
        }),
        { encoding: "utf8", mode: 0o600 },
      );
      const before = await host.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
      assert.equal(before.counts.todoTotal, 1);
      assert.equal(before.waitingDecision[0]?.matterId, "old-disk-todo");

      // 2. Revoke -> wait 3s -> rebind same assistant leaving old disk file intact
      await host.invokeRpc("yuguang.revoke-authorization", { reason: "test-a2" });
      nowMs += 3_000;
      await host.invokeRpc("yuguang.configure-binding", { enabled: true, assistantId: "asst-a" });

      // Without a new push, old disk file MUST still fail closed as unauthorized
      const withoutPush = await host.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
      assert.equal(withoutPush.availability, "unauthorized");
      assert.equal(withoutPush.counts.todoTotal, 0);
      assert.equal(withoutPush.trustworthyZero, false);

      // 3. Wait 1s -> publish valid new push under current scope -> MUST surface new item and hide old disk item
      nowMs += 1_000;
      const pushRes = await host.invokeRpc("yuguang.publish-source-snapshot", {
        sourceId,
        contractVersion: 1,
        status: "ready",
        observedAt: iso(),
        ttlMs: 30_000,
        authDomain: authA,
        observations: [makeTodoObservation(iso(), { matterId: "new-push-todo" })],
      });
      assert.equal(pushRes.accepted, true);

      const withPush = await host.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
      assert.equal(withPush.availability, "ready");
      assert.equal(withPush.counts.todoTotal, 1);
      assert.equal(withPush.waitingDecision[0]?.matterId, "new-push-todo");

      // 4. Negative control: once the push expires past TTL, old pre-rebind file still yields unauthorized (not stale/ready)
      nowMs += 35_000;
      const afterPushExpired = await host.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
      assert.equal(afterPushExpired.counts.todoTotal, 0);
      assert.equal(afterPushExpired.trustworthyZero, false);
      assert.equal(
        afterPushExpired.sources.find((s: any) => s.sourceId === sourceId)?.status,
        "unauthorized",
      );

      // 5. Negative control: corrupted disk JSON is NOT masked by a fresh push
      const pushRes2 = await host.invokeRpc("yuguang.publish-source-snapshot", {
        sourceId,
        contractVersion: 1,
        status: "ready",
        observedAt: iso(),
        authDomain: authA,
        observations: [makeTodoObservation(iso(), { matterId: "push-under-corrupt" })],
      });
      assert.equal(pushRes2.accepted, true);
      await fs.writeFile(filePath, "{ invalid json", "utf8");
      const corruptSummary = await host.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
      assert.equal(
        corruptSummary.sources.find((s: any) => s.sourceId === sourceId)?.status,
        "unavailable",
      );
      assert.equal(corruptSummary.trustworthyZero, false);
    } finally {
      await inst.dispose();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("A4: healthy discovery-only projection sets trustworthyZero=true while preserving discoveries, and removing source from settings leaves no stale diagnostic", async () => {
    let nowMs = Date.parse("2026-12-26T05:40:00.000Z");
    const iso = (offsetMs = 0) => new Date(nowMs + offsetMs).toISOString();
    const sourceId = "discovery-src";
    const agents = [makeAgent({ id: "asst-a" })];
    const authA = {
      hostId: "host-v2",
      userScope: "demo",
      assistantId: "asst-a",
      engineId: "hermes-acp",
    };

    const host = createIsolatedHost({
      initialSettings: {
        enabled: true,
        userScope: "demo",
        staleTtlMs: 60_000,
        optionalSources: [
          {
            sourceId,
            displayName: "发现源",
            contractVersion: 1,
            enabled: true,
            feedMode: "rpc_push",
          },
        ],
      },
      getAgents: () => agents,
    });
    const inst = createYuguangServer(host.server, { now: () => nowMs });
    try {
      await flush();
      await host.invokeRpc("yuguang.configure-binding", { enabled: true, assistantId: "asst-a" });

      // 1. Healthy discovery-only snapshot (0 todos, 1 discovery, 0 degraded) -> availability=ready, trustworthyZero=true, discovery preserved
      nowMs += 1_000;
      const pDisc = await host.invokeRpc("yuguang.publish-source-snapshot", {
        sourceId,
        contractVersion: 1,
        status: "ready",
        observedAt: iso(),
        authDomain: authA,
        observations: [
          makeTodoObservation(iso(), {
            matterId: "disc-1",
            kind: "discovery",
            countsAsTodo: false,
            title: "L0 低打扰发现",
            statusLabel: "已记录",
          }),
        ],
      });
      assert.equal(pDisc.accepted, true);

      const sDisc = await host.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
      assert.equal(sDisc.availability, "ready");
      assert.equal(sDisc.trustworthyZero, true);
      assert.equal(sDisc.counts.todoTotal, 0);
      assert.equal(sDisc.counts.discoveryCount, 1);
      assert.equal(sDisc.discoveries.length, 1);
      assert.equal(sDisc.discoveries[0]?.matterId, "disc-1");
      assert.deepEqual(sDisc.degradedReasons, []);

      // Negative control: adding another undeclared/unhealthy source degrades trustworthyZero back to false even with only discovery
      await host.pushSettings(
        {
          enabled: true,
          userScope: "demo",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 60_000,
          optionalSources: [
            {
              sourceId,
              displayName: "发现源",
              contractVersion: 1,
              enabled: true,
              feedMode: "rpc_push",
            },
            {
              sourceId: "missing-peer",
              displayName: "缺失源",
              contractVersion: 1,
              enabled: true,
              feedMode: "rpc_push",
            },
          ],
        },
        "rev-with-missing",
      );
      const sDegradedDisc = await host.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
      assert.equal(sDegradedDisc.counts.discoveryCount, 1);
      assert.equal(sDegradedDisc.trustworthyZero, false);

      // 2. Removing both optional sources from settings -> matches clean settings (no stale not_installed diagnostic, push rejected)
      await host.pushSettings(
        {
          enabled: true,
          userScope: "demo",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 60_000,
          optionalSources: [],
        },
        "rev-clean",
      );

      const pushAfterRemove = await host.invokeRpc("yuguang.publish-source-snapshot", {
        sourceId,
        contractVersion: 1,
        status: "ready",
        observedAt: iso(),
        authDomain: authA,
        observations: [makeTodoObservation(iso(), { matterId: "should-reject" })],
      });
      assert.equal(pushAfterRemove.accepted, false);

      const sClean = await host.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
      assert.equal(sClean.availability, "empty");
      assert.equal(sClean.trustworthyZero, true);
      assert.deepEqual(sClean.degradedReasons, []);
      assert.deepEqual(
        sClean.sources.map((s: any) => s.sourceId),
        ["paseo-session-watch"],
      );
    } finally {
      await inst.dispose();
    }
  });

  it("A3: keeps source-level not_installed when declared rpc_push has not published yet, while aggregating availability as unavailable (preserving uninstalled contractVersion=0 as not_installed)", async () => {
    const nowMs = Date.parse("2026-12-26T05:50:00.000Z");
    const agents = [makeAgent({ id: "asst-a" })];
    const host = createIsolatedHost({
      initialSettings: {
        enabled: true,
        userScope: "demo",
        staleTtlMs: 60_000,
        optionalSources: [
          {
            sourceId: "pending-rpc-src",
            displayName: "待首帧推送源",
            contractVersion: 1,
            enabled: true,
            feedMode: "rpc_push",
          },
        ],
      },
      getAgents: () => agents,
    });
    const inst = createYuguangServer(host.server, { now: () => nowMs });
    try {
      await flush();
      await host.invokeRpc("yuguang.configure-binding", { enabled: true, assistantId: "asst-a" });

      // 1. Registered rpc_push awaiting first frame -> source keeps not_installed, aggregate availability is unavailable (not not_installed)
      const pending = await host.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
      assert.equal(pending.availability, "unavailable");
      assert.equal(pending.trustworthyZero, false);
      assert.equal(
        pending.sources.find((s: any) => s.sourceId === "pending-rpc-src")?.status,
        "not_installed",
      );
      assert.equal(
        pending.degradedReasons.some((r: string) => r.startsWith("pending-rpc-src:not_installed")),
        true,
      );

      // 2. Disabled/uninstalled optional source (contractVersion=0) preserves existing aggregate not_installed contract
      await host.pushSettings(
        {
          enabled: true,
          userScope: "demo",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 60_000,
          optionalSources: [
            {
              sourceId: "pending-rpc-src",
              displayName: "已卸载源",
              contractVersion: 1,
              enabled: false,
              feedMode: "rpc_push",
            },
          ],
        },
        "rev-disabled-src",
      );
      const disabledSrc = await host.invokeRpc("yuguang.get-readonly-summary", { hostId: "host-v2" });
      assert.equal(disabledSrc.availability, "not_installed");
      assert.equal(disabledSrc.trustworthyZero, false);
    } finally {
      await inst.dispose();
    }
  });
});
