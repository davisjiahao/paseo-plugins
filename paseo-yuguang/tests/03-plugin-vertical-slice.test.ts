import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { yuguangReadOnlySummarySchema } from "../shared/projection.ts";
import { sourceReadResultSchema } from "../shared/source-contract.ts";
import type {
  AgentToolDefinition,
  PluginHookContext,
  PluginServerContext,
  PluginSettingsState,
} from "@getpaseo/plugin/server";
import type { PluginRpcContract, PluginSubscriptionContract } from "@getpaseo/plugin";
import {
  configureBindingRpc,
  getReadOnlySummaryRpc,
  getStateRpc,
  listSourcesRpc,
  queryMattersRpc,
  revokeAuthorizationRpc,
  summaryStreamSubscription,
  switchEngineRpc,
  syncHostSessionsRpc,
} from "../shared/contracts.ts";
import {
  SOURCE_CONTRACT_VERSION,
  type SourceAdapter,
} from "../shared/source-contract.ts";
import { createAcpEngineAdapter } from "../server/engine-registry.ts";
import { createYuguangServer } from "../index.server.ts";

interface MockAgentEntry {
  agent: {
    id: string;
    workspaceId: string | null;
    parentAgentId?: string | null;
    provider: string;
    status: "initializing" | "idle" | "running" | "error" | "closed";
    title: string | null;
    cwd: string;
    background?: boolean;
    archivedAt?: string | null;
    requiresAttention?: boolean;
    attentionReason?: "finished" | "error" | "permission" | null;
    pendingPermissions?: Array<{ id: string }>;
    lastActivityAt?: string;
    updatedAt?: string;
    labels?: Record<string, string>;
    metadata?: Record<string, unknown>;
  };
}

function createFakeHostRuntime(initialPages: MockAgentEntry[][]) {
  let pages = initialPages;
  const rpcHandlers = new Map<string, (input: unknown, ctx: { paseo: unknown }) => unknown>();
  const subHandlers = new Map<
    string,
    (input: unknown, ctx: { paseo: unknown; push: (ev: unknown) => Promise<void>; signal: AbortSignal }) => unknown
  >();
  const hookHandlers = new Map<string, Array<(payload: unknown, ctx: PluginHookContext) => Promise<unknown>>>();
  const forbiddenWriteCalls: string[] = [];

  const fakePaseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "host-iso", label: "Isolated Host" },
        peers: [],
      }),
    },
    agents: {
      list: async (opts?: { page?: { cursor?: string; limit?: number } }) => {
        const idx = opts?.page?.cursor ? Number(opts.page.cursor) : 0;
        const entries = pages[idx] ?? [];
        const hasMore = idx + 1 < pages.length;
        return {
          entries,
          pageInfo: {
            hasMore,
            nextCursor: hasMore ? String(idx + 1) : null,
          },
        };
      },
      create: async () => {
        forbiddenWriteCalls.push("agents.create");
        throw new Error("read-only plugin must never call agents.create");
      },
      ref: (id: string) => ({
        send: async () => {
          forbiddenWriteCalls.push(`agents.ref(${id}).send`);
          throw new Error("read-only plugin must never call send");
        },
        setMetadata: async () => {
          forbiddenWriteCalls.push(`agents.ref(${id}).setMetadata`);
          throw new Error("read-only plugin must never call setMetadata");
        },
        timeline: {
          append: async () => {
            forbiddenWriteCalls.push(`agents.ref(${id}).timeline.append`);
            throw new Error("read-only plugin must never call timeline.append");
          },
        },
      }),
    },
    workspaces: {
      list: async () => ({
        entries: [
          {
            id: "ws-chat",
            projectId: "proj-chat",
            workspaceDirectory: "/isolated/chat",
            directory: "/isolated/chat",
            projectRootPath: "/isolated/chat",
            name: "Personal Chat",
            metadata: {},
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
  };

  const server = {
    registerSettings: () => ({
      read: async (): Promise<PluginSettingsState<never>> =>
        ({
          status: "ready",
          revision: "rev-1",
          values: {
            enabled: false,
            hostId: "host-iso",
            userScope: "user-iso",
            defaultEngineId: "hermes-acp",
            staleTtlMs: 30 * 60 * 1000,
          },
        }) as unknown as PluginSettingsState<never>,
      subscribe: () => () => {},
    }),
    handle: (contract: PluginRpcContract | PluginSubscriptionContract, handler: unknown) => {
      if ("event" in contract) {
        subHandlers.set(contract.name, handler as never);
      } else {
        rpcHandlers.set(contract.name, handler as never);
      }
    },
    addHook: (name: string, handler: (payload: unknown, ctx: PluginHookContext) => Promise<unknown>) => {
      const list = hookHandlers.get(name) ?? [];
      list.push(handler);
      hookHandlers.set(name, list);
      return () => {
        const cur = hookHandlers.get(name) ?? [];
        hookHandlers.set(name, cur.filter((fn) => fn !== handler));
      };
    },
    notifications: {
      send: async () => {
        forbiddenWriteCalls.push("notifications.send");
        throw new Error("read-only plugin must never send real notifications");
      },
    },
  } as unknown as PluginServerContext;

  const invokeRpc = async <I, O>(contract: PluginRpcContract, rawInput: I): Promise<O> => {
    const fn = rpcHandlers.get(contract.name);
    assert.ok(fn, `RPC handler missing: ${contract.name}`);
    const parsedInput = contract.input.parse(rawInput);
    const out = await fn(parsedInput, { paseo: fakePaseo });
    return contract.output.parse(out) as O;
  };

  const triggerHook = async (name: string, payload: unknown) => {
    const list = hookHandlers.get(name) ?? [];
    let last: unknown;
    for (const fn of list) {
      last = await fn(payload, {
        paseo: fakePaseo as never,
        signal: new AbortController().signal,
      });
    }
    return last;
  };

  return {
    server,
    fakePaseo,
    invokeRpc,
    triggerHook,
    subHandlers,
    forbiddenWriteCalls,
    setPages: (next: MockAgentEntry[][]) => {
      pages = next;
    },
  };
}

describe("Slice 3: End-to-End Paseo Plugin Production Entry, Tool Consistency, Engine Switch & Revocation Isolation", () => {
  it("runs from real plugin server entry with paginated host snapshot, consistent query/summary/tool/stream outputs, and zero side effects", async () => {
    const host = createFakeHostRuntime([
      // Page 1
      [
        {
          agent: {
            id: "yuguang-main",
            workspaceId: "ws-chat",
            provider: "hermes/default",
            status: "idle",
            title: "余光个人助理",
            cwd: "/isolated/chat",
            pendingPermissions: [],
            updatedAt: "2026-12-25T10:00:00.000Z",
          },
        },
        {
          agent: {
            id: "other-project-lead",
            workspaceId: "ws-other",
            provider: "codex/gpt-5",
            status: "running",
            title: "其他项目主控",
            cwd: "/isolated/repo",
            labels: { "paseo.session-role": "main" },
            pendingPermissions: [{ id: "perm-unrelated" }],
            updatedAt: "2026-12-25T10:00:00.000Z",
          },
        },
      ],
      // Page 2 (tests real pagination!)
      [
        {
          agent: {
            id: "yuguang-sub-1",
            workspaceId: "ws-chat",
            parentAgentId: "yuguang-main",
            provider: "codex/gpt-5",
            status: "running",
            title: "检查发布前检查单",
            cwd: "/isolated/chat",
            requiresAttention: true,
            attentionReason: "permission",
            pendingPermissions: [{ id: "perm-sub-1" }],
            updatedAt: "2026-12-25T10:01:00.000Z",
          },
        },
        {
          agent: {
            id: "yuguang-sub-2",
            workspaceId: "ws-chat",
            parentAgentId: "yuguang-main",
            provider: "codex/gpt-5",
            status: "running",
            title: "整理会议纪要",
            cwd: "/isolated/chat",
            pendingPermissions: [],
            updatedAt: "2026-12-25T10:02:00.000Z",
          },
        },
      ],
    ]);

    const nowMs = Date.parse("2026-12-25T10:03:00.000Z");
    const instance = createYuguangServer(host.server, {
      hostId: "host-iso",
      userScope: "user-iso",
      now: () => nowMs,
    });

    try {
      // 1. Default disabled -> fail-closed, never trustworthy zero
      const disabledSummary = await host.invokeRpc<Record<string, never>, { availability: string; trustworthyZero: boolean }>(
        getReadOnlySummaryRpc,
        {},
      );
      assert.equal(disabledSummary.availability, "disabled");
      assert.equal(disabledSummary.trustworthyZero, false);

      // 2. Explicit binding + sync host sessions
      const bindRes = await host.invokeRpc<unknown, { state: { enabled: boolean; authGeneration: number; identity: { status: string } } }>(
        configureBindingRpc,
        {
          enabled: true,
          hostId: "host-iso",
          userScope: "user-iso",
          assistantId: "yuguang-main",
          workspaceId: "ws-chat",
          engineId: "hermes-acp",
          provider: "hermes/default",
        },
      );
      assert.equal(bindRes.state.enabled, true);
      assert.equal(bindRes.state.identity.status, "bound");

      const syncRes = await host.invokeRpc<unknown, { syncedAgentCount: number; projection: { counts: { waitingDecision: number; inProgress: number; todoTotal: number } } }>(
        syncHostSessionsRpc,
        {},
      );
      assert.equal(syncRes.syncedAgentCount, 4);
      assert.equal(syncRes.projection.counts.waitingDecision, 1);
      assert.equal(syncRes.projection.counts.inProgress, 1);
      assert.equal(syncRes.projection.counts.todoTotal, 2);

      // 3. Query RPC & Summary RPC MUST share the exact same decision result
      const queried = await host.invokeRpc<unknown, { availability: string; counts: Record<string, number>; waitingDecision: Array<{ matterId: string }> }>(
        queryMattersRpc,
        {},
      );
      const summary = await host.invokeRpc<unknown, { availability: string; counts: Record<string, number>; waitingDecision: Array<{ matterId: string }> }>(
        getReadOnlySummaryRpc,
        {},
      );
      assert.equal(queried.availability, "ready");
      assert.equal(summary.availability, queried.availability);
      assert.deepEqual(summary.counts, queried.counts);
      assert.equal(queried.waitingDecision[0]?.matterId, "session:yuguang-sub-1");
      assert.equal(summary.waitingDecision[0]?.matterId, "session:yuguang-sub-1");

      // 4. agent.open.before attaches read-only query tool ONLY to bound personal assistant, NEVER to other sessions!
      const otherOpenResult = await host.triggerHook("agent.open.before", {
        request: {
          agentId: "other-project-lead",
          workspaceId: "ws-other",
          provider: "codex/gpt-5",
          cwd: "/isolated/repo",
          reason: "resume",
          purpose: "interactive",
          title: "其他项目主控",
          background: false,
          labels: { "paseo.session-role": "main" },
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      });
      assert.equal(otherOpenResult, undefined);

      const boundOpenResult = (await host.triggerHook("agent.open.before", {
        request: {
          agentId: "yuguang-main",
          workspaceId: "ws-chat",
          provider: "hermes/default",
          cwd: "/isolated/chat",
          reason: "resume",
          purpose: "interactive",
          title: "余光个人助理",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      })) as { tools: AgentToolDefinition[] } | undefined;

      assert.ok(boundOpenResult);
      const queryTool = boundOpenResult.tools.find((t) => t.name === "yuguang_query_matters");
      assert.ok(queryTool, "bound personal assistant should receive yuguang_query_matters read-only tool");

      const toolResult = await queryTool.execute(
        {},
        {
          agent: {
            id: "yuguang-main",
            workspaceId: "ws-chat",
            parentAgentId: null,
            provider: "hermes/default",
            cwd: "/isolated/chat",
            title: "余光个人助理",
            background: false,
            metadata: {},
          },
          paseo: host.fakePaseo as never,
          signal: new AbortController().signal,
        },
      );
      const toolStructured = toolResult.structuredContent as { counts: Record<string, number>; availability: string };
      assert.equal(toolStructured.availability, summary.availability);
      assert.deepEqual(toolStructured.counts, summary.counts);

      // 5. Subscription stream emits the exact same summary and stays open until abort
      const streamEvents: unknown[] = [];
      const subHandler = host.subHandlers.get(summaryStreamSubscription.name);
      assert.ok(subHandler);
      const subAbort = new AbortController();
      let gotFirst!: () => void;
      const firstReady = new Promise<void>((resolve) => {
        gotFirst = resolve;
      });
      const subDone = subHandler(
        {},
        {
          paseo: host.fakePaseo,
          push: async (ev) => {
            streamEvents.push(summaryStreamSubscription.event.parse(ev));
            if (streamEvents.length === 1) gotFirst();
          },
          signal: subAbort.signal,
        },
      );
      await firstReady;
      subAbort.abort();
      await subDone;
      assert.equal(streamEvents.length >= 1, true);
      const firstStream = streamEvents[0] as { counts: Record<string, number> };
      assert.deepEqual(firstStream.counts, summary.counts);

      // 6. Zero forbidden write / proactive delivery calls
      assert.deepEqual(host.forbiddenWriteCalls, []);
    } finally {
      await instance.dispose();
    }
  });

  it("supports engine replacement, optional source uninstall/version-mismatch, and drops late async results after revocation or assistant switch", async () => {
    const host = createFakeHostRuntime([
      [
        {
          agent: {
            id: "yuguang-hermes",
            workspaceId: "ws-chat",
            provider: "hermes/default",
            status: "idle",
            title: "余光 Hermes",
            cwd: "/isolated/chat",
            pendingPermissions: [],
            updatedAt: "2026-12-25T10:00:00.000Z",
          },
        },
        {
          agent: {
            id: "yuguang-codex",
            workspaceId: "ws-chat",
            provider: "codex/gpt-5",
            status: "idle",
            title: "余光 Codex",
            cwd: "/isolated/chat",
            pendingPermissions: [],
            updatedAt: "2026-12-25T10:00:00.000Z",
          },
        },
      ],
    ]);

    const nowMs = Date.parse("2026-12-25T10:05:00.000Z");
    const instance = createYuguangServer(host.server, {
      hostId: "host-iso",
      userScope: "user-iso",
      now: () => nowMs,
    });

    try {
      // Register replaceable engine adapter
      instance.service.registerEngine(
        createAcpEngineAdapter({
          engineId: "codex-acp",
          displayName: "Codex ACP",
          protocol: "acp",
          providerPrefixes: ["codex", "codex-acp"],
          isDefaultSelfUse: false,
        }),
      );

      await host.invokeRpc(configureBindingRpc, {
        enabled: true,
        hostId: "host-iso",
        userScope: "user-iso",
        assistantId: "yuguang-hermes",
        workspaceId: "ws-chat",
        engineId: "hermes-acp",
        provider: "hermes/default",
      });

      // Slow optional source to test late-result drop after mid-flight revocation!
      let releaseSlowSource!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlowSource = resolve;
      });
      const slowSource: SourceAdapter = {
        sourceId: "optional-slow-feed",
        displayName: "慢速可选源",
        contractVersion: SOURCE_CONTRACT_VERSION,
        kind: "optional_provider",
        readSnapshot: async (ctx) => {
          await slowGate;
          return {
            sourceId: "optional-slow-feed",
            contractVersion: SOURCE_CONTRACT_VERSION,
            status: "ready",
            observedAt: new Date(ctx.nowMs).toISOString(),
            observations: [
              {
                sourceId: "optional-slow-feed",
                matterId: "secret-old-matter",
                actionKey: "review",
                roundKey: "r1",
                sourceSeq: 1,
                observedAt: new Date(ctx.nowMs).toISOString(),
                kind: "actionable",
                state: "waiting_decision",
                countsAsTodo: true,
                title: "旧助手机密事项",
                summary: "不应泄露给撤权或切换后的新助手",
                statusLabel: "待确认",
                priority: "high",
                evidenceRefs: [],
                stale: false,
                authDomain: ctx.scope,
              },
            ],
          };
        },
      };
      instance.service.registerOptionalSource(slowSource);

      // Start read while bound to yuguang-hermes, then REVOKE mid-flight before slowSource resolves!
      const inflightQuery = host.invokeRpc<unknown, { availability: string; waitingDecision: unknown[]; trustworthyZero: boolean }>(
        queryMattersRpc,
        {},
      );
      await new Promise((r) => setTimeout(r, 15));
      const revokeRes = await host.invokeRpc<unknown, { revoked: boolean; previousGeneration: number; currentGeneration: number }>(
        revokeAuthorizationRpc,
        { reason: "user_revoked" },
      );
      assert.equal(revokeRes.revoked, true);
      assert.equal(revokeRes.currentGeneration > revokeRes.previousGeneration, true);
      releaseSlowSource();

      const lateQueryResult = await inflightQuery;
      assert.equal(lateQueryResult.waitingDecision.length, 0);
      assert.equal(lateQueryResult.trustworthyZero, false);
      assert.ok(
        lateQueryResult.availability === "unauthorized" || lateQueryResult.availability === "disabled",
      );

      // Unregister optional source -> must explicitly report not_installed (never trustworthyZero!)
      instance.service.unregisterOptionalSource("optional-slow-feed");
      // Register a wrong-version optional source -> must report version_mismatch
      instance.service.registerOptionalSource({
        sourceId: "optional-v2-incompatible",
        displayName: "高版本不兼容源",
        contractVersion: 2,
        kind: "optional_provider",
        readSnapshot: () => ({
          sourceId: "optional-v2-incompatible",
          contractVersion: 2,
          status: "empty",
          observedAt: new Date(nowMs).toISOString(),
          observations: [],
        }),
      });

      // Re-bind and switch engine to codex-acp
      await host.invokeRpc(configureBindingRpc, {
        enabled: true,
        hostId: "host-iso",
        userScope: "user-iso",
        assistantId: "yuguang-hermes",
        workspaceId: "ws-chat",
        engineId: "hermes-acp",
        provider: "hermes/default",
      });
      const switchRes = await host.invokeRpc<unknown, { ok: boolean; state: { activeEngineId: string; identity: { status: string; scope: { assistantId: string; engineId: string } | null } } }>(
        switchEngineRpc,
        {
          engineId: "codex-acp",
          assistantId: "yuguang-codex",
          provider: "codex/gpt-5",
        },
      );
      assert.equal(switchRes.ok, true);
      assert.equal(switchRes.state.activeEngineId, "codex-acp");
      assert.equal(switchRes.state.identity.status, "bound");
      assert.equal(switchRes.state.identity.scope?.assistantId, "yuguang-codex");
      assert.equal(switchRes.state.identity.scope?.engineId, "codex-acp");

      const sourcesRes = await host.invokeRpc<unknown, { sources: Array<{ sourceId: string; status: string }> }>(
        listSourcesRpc,
        {},
      );
      const statusById = new Map(sourcesRes.sources.map((s) => [s.sourceId, s.status]));
      assert.equal(statusById.get("optional-slow-feed"), "not_installed");
      assert.equal(statusById.get("optional-v2-incompatible"), "version_mismatch");

      const postSwitchSummary = await host.invokeRpc<unknown, { availability: string; trustworthyZero: boolean; waitingDecision: Array<{ matterId: string }> }>(
        getReadOnlySummaryRpc,
        {},
      );
      assert.equal(postSwitchSummary.waitingDecision.length, 0);
      assert.equal(postSwitchSummary.trustworthyZero, false);
      assert.equal(postSwitchSummary.availability, "version_mismatch");

      const stateRes = await host.invokeRpc<unknown, { lateDroppedCount: number }>(getStateRpc, {});
      assert.equal(stateRes.lateDroppedCount >= 1, true);
      assert.deepEqual(host.forbiddenWriteCalls, []);
    } finally {
      await instance.dispose();
    }
  });

  it("validates offline contract JSON samples against versioned schemas", () => {
    const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const summaryRaw = JSON.parse(
      fs.readFileSync(path.join(pluginRoot, "docs/contracts/readonly-summary-v1.sample.json"), "utf8"),
    );
    const sourceRaw = JSON.parse(
      fs.readFileSync(path.join(pluginRoot, "docs/contracts/optional-source-v1.sample.json"), "utf8"),
    );
    const summaryParsed = yuguangReadOnlySummarySchema.parse(summaryRaw);
    const sourceParsed = sourceReadResultSchema.parse(sourceRaw);
    assert.equal(summaryParsed.contractVersion, 1);
    assert.equal(summaryParsed.replacesNativeTaskCounts, false);
    assert.equal(sourceParsed.contractVersion, 1);
    assert.equal(sourceParsed.observations.length, 1);
  });
});
