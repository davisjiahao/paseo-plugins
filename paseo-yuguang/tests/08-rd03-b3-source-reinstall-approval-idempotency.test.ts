import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  AgentToolDefinition,
  PluginHookContext,
  PluginServerContext,
  PluginSettingsState,
  PluginSubscriptionContext,
} from "@getpaseo/plugin/server";
import type { PluginRpcContract, PluginSubscriptionContract } from "@getpaseo/plugin";
import contribute, { createYuguangServer } from "../index.server.ts";
import type { SourceAdapter, SourceMatterObservation } from "../shared/source-contract.ts";

interface MockPerm {
  id: string;
  provider: string;
  name: string;
  kind: "tool" | "plan" | "mode";
  title?: string;
}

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
  pendingPermissions?: MockPerm[];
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
    updatedAt: new Date().toISOString(),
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

async function flush(ticks = 10) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
}

function makeObs(
  authDomain: {
    hostId: string;
    userScope: string;
    assistantId: string;
    engineId: string;
    authGeneration: number;
  },
  observedAt: string,
  overrides: Partial<SourceMatterObservation> = {},
): SourceMatterObservation {
  return {
    sourceId: "opt-x",
    matterId: "m-same",
    actionKey: "approve",
    roundKey: "r-1",
    sourceSeq: 1,
    observedAt,
    kind: "actionable",
    state: "waiting_decision",
    countsAsTodo: true,
    title: "合成待办",
    summary: "B3 回归夹具",
    statusLabel: "待确认",
    priority: "normal",
    evidenceRefs: [],
    stale: false,
    authDomain,
    ...overrides,
  };
}

function createB3Host(opts: {
  trustedServerId?: string;
  initialSettings?: Record<string, unknown>;
  listAgents: () => Promise<{
    entries: Array<{ agent: MockAgent }>;
    pageInfo: { hasMore: boolean; nextCursor: string | null };
  }>;
  listWorkspaces?: () => Promise<{
    entries: MockWorkspace[];
    pageInfo: { hasMore: boolean; nextCursor: string | null };
  }>;
}) {
  const rpcs = new Map<
    string,
    { contract: PluginRpcContract; handler: (i: unknown, c: { paseo: unknown }) => unknown }
  >();
  const subs = new Map<
    string,
    {
      contract: PluginSubscriptionContract;
      handler: (i: unknown, c: PluginSubscriptionContext) => unknown;
    }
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
      staleTtlMs: 60_000,
      ...(opts.initialSettings ?? {}),
    },
  } as unknown as PluginSettingsState<never>;

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: opts.trustedServerId ?? "host-real-a", label: "Host A" },
        hosts: [],
      }),
    },
    agents: { list: opts.listAgents },
    workspaces: {
      list:
        opts.listWorkspaces ??
        (async () => ({
          entries: [makeWorkspace({ id: "ws-main" })],
          pageInfo: { hasMore: false, nextCursor: null },
        })),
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
        hooks.set(name, cur.filter((x) => x !== fn));
      };
    },
    notifications: {
      send: async () => {
        throw new Error("forbidden");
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

  const triggerHook = async (name: string, payload: unknown) => {
    let lastResult: unknown;
    for (const fn of hooks.get(name) ?? []) {
      lastResult = await fn(payload, {
        paseo: paseo as never,
        signal: new AbortController().signal,
      });
    }
    return lastResult;
  };

  const pushSettings = async (values: Record<string, unknown>, revision: string) => {
    settingsState = { status: "ready", revision, values } as unknown as PluginSettingsState<never>;
    for (const fn of [...settingsListeners]) {
      await fn(settingsState);
    }
  };

  const openSubscription = <T = any>(name: string, input: unknown = {}) => {
    const entry = subs.get(name);
    assert.ok(entry, `Missing subscription ${name}`);
    const ac = new AbortController();
    const events: T[] = [];
    const postClosePushAttempts: T[] = [];
    let closed = false;
    const parsedIn = entry.contract.input.parse(input);
    const rawPromise = Promise.resolve(
      entry.handler(parsedIn, {
        paseo: paseo as never,
        signal: ac.signal,
        push: async (ev: unknown) => {
          const parsedEv = entry.contract.event.parse(ev) as T;
          if (closed) {
            postClosePushAttempts.push(parsedEv);
            return;
          }
          events.push(parsedEv);
        },
      }),
    ).finally(() => {
      closed = true;
    });

    return {
      events,
      postClosePushAttempts,
      get closed() {
        return closed;
      },
      release: () => ac.abort(),
      done: rawPromise,
    };
  };

  const openSessionAndGetTool = async (agentId = "asst-1"): Promise<AgentToolDefinition> => {
    const res = (await triggerHook("agent.open.before", {
      request: {
        agentId,
        workspaceId: "ws-main",
        provider: "hermes/default",
        cwd: "/isolated/personal",
        reason: "resume",
        purpose: "interactive",
        title: "余光主助理",
        background: false,
        labels: {},
        metadata: {},
        tools: [],
        env: {},
        mcpServers: {},
      },
    })) as { tools?: AgentToolDefinition[] } | undefined;
    assert.ok(res && Array.isArray(res.tools) && res.tools.length === 1, "Expected yuguang tool mounted");
    return res.tools[0]!;
  };

  return {
    server,
    paseo,
    invokeRpc,
    triggerHook,
    pushSettings,
    openSubscription,
    openSessionAndGetTool,
  };
}

describe("RD03-B3: R05 Source Same-ID Reinstall Seq Isolation, R07 Approval Action Identity, R08 Read Idempotency & R10 Option A", () => {
  it("R05 (S07): same-ID source uninstall/reinstall and replacement reset seq memory while preserving same-instance out-of-order protection", async () => {
    let nowMs = Date.now();
    const asst = makeAgent({ id: "asst-1" });
    const host = createB3Host({
      initialSettings: { enabled: true },
      listAgents: async () => ({
        entries: [{ agent: asst }],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    });
    const inst = createYuguangServer(host.server, { now: () => nowMs });
    try {
      await flush();
      await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-1",
      });

      // 1. Instance 1 reports seq=30 -> visible; same-instance seq=29 -> still dropped as out-of-order!
      let inst1Seq = 30;
      let inst1Round = "r-old-30";
      let inst1Title = "旧实例事项seq30";
      const makeSourceX = (getSeq: () => number, getRound: () => string, getTitle: () => string): SourceAdapter => ({
        sourceId: "opt-x",
        displayName: "Source X",
        contractVersion: 1,
        kind: "optional_provider",
        readSnapshot: ({ scope }) => ({
          sourceId: "opt-x",
          contractVersion: 1,
          status: "ready",
          observedAt: new Date(nowMs).toISOString(),
          observations: [
            makeObs(scope, new Date(nowMs).toISOString(), {
              sourceId: "opt-x",
              matterId: "m-same",
              actionKey: "approve",
              roundKey: getRound(),
              sourceSeq: getSeq(),
              title: getTitle(),
            }),
          ],
        }),
      });

      inst.service.registerOptionalSource(
        makeSourceX(
          () => inst1Seq,
          () => inst1Round,
          () => inst1Title,
        ),
      );
      const r1 = await host.invokeRpc<any>("yuguang.query-matters");
      assert.equal(r1.counts.waitingDecision, 1);
      assert.equal(r1.waitingDecision[0].latestSeq, 30);

      // Positive control: SAME instance sending lower seq=29 MUST still be dropped as out-of-order
      inst1Seq = 29;
      inst1Round = "r-old-29";
      inst1Title = "同实例乱序seq29";
      const rSameInstOoo = await host.invokeRpc<any>("yuguang.query-matters");
      assert.equal(rSameInstOoo.outOfOrderDroppedCount, 1, "Same-instance seq regression must still be dropped");
      assert.equal(rSameInstOoo.counts.waitingDecision, 0);

      // 2. Uninstall -> query confirms not_installed -> reinstall SAME sourceId starting at seq=1
      inst.service.unregisterOptionalSource("opt-x");
      const rUninst = await host.invokeRpc<any>("yuguang.query-matters");
      assert.equal(rUninst.availability, "not_installed");
      assert.equal(rUninst.trustworthyZero, false);

      inst.service.registerOptionalSource(
        makeSourceX(
          () => 1,
          () => "r-new-1",
          () => "重装新实例事项seq1",
        ),
      );
      const rReinstalled = await host.invokeRpc<any>("yuguang.query-matters");
      assert.equal(rReinstalled.availability, "ready", "R05: reinstalled source seq=1 must surface as ready");
      assert.equal(rReinstalled.trustworthyZero, false);
      assert.equal(rReinstalled.counts.waitingDecision, 1);
      assert.equal(rReinstalled.outOfOrderDroppedCount, 0);
      assert.equal(rReinstalled.waitingDecision[0].title, "重装新实例事项seq1");
      assert.equal(rReinstalled.waitingDecision[0].latestSeq, 1);

      // 3. Direct replacement (register same sourceId without prior unregister) resets seq memory too
      inst.service.registerOptionalSource(
        makeSourceX(
          () => 50,
          () => "r-mid-50",
          () => "替换前seq50",
        ),
      );
      const rMid = await host.invokeRpc<any>("yuguang.query-matters");
      assert.equal(rMid.waitingDecision[0].latestSeq, 50);

      inst.service.registerOptionalSource(
        makeSourceX(
          () => 1,
          () => "r-replaced-1",
          () => "直接替换后seq1",
        ),
      );
      const rReplaced = await host.invokeRpc<any>("yuguang.query-matters");
      assert.equal(rReplaced.counts.waitingDecision, 1);
      assert.equal(rReplaced.outOfOrderDroppedCount, 0);
      assert.equal(rReplaced.waitingDecision[0].title, "直接替换后seq1");
      assert.equal(rReplaced.waitingDecision[0].latestSeq, 1);

      // 4. Settings-declared optional source disable -> re-enable with reset seq=1 also works cleanly
      inst.service.unregisterOptionalSource("opt-x");
      const freshIso = new Date(nowMs).toISOString();
      await host.pushSettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 60_000,
          optionalSources: [
            {
              sourceId: "decl-x",
              displayName: "Declared X",
              contractVersion: 1,
              enabled: true,
              readonlyFeed: {
                contractVersion: 1,
                status: "ready",
                observedAt: freshIso,
                ttlMs: 300_000,
                observations: [
                  {
                    matterId: "m-decl",
                    actionKey: "review",
                    roundKey: "d-20",
                    sourceSeq: 20,
                    observedAt: freshIso,
                    kind: "actionable",
                    state: "waiting_decision",
                    countsAsTodo: true,
                    title: "声明源初装seq20",
                    summary: "",
                    statusLabel: "待确认",
                    priority: "normal",
                  },
                ],
              },
            },
          ],
        },
        "rev-decl-1",
      );
      const rDecl1 = await host.invokeRpc<any>("yuguang.query-matters");
      assert.equal(rDecl1.waitingDecision.some((m: any) => m.sourceId === "decl-x" && m.latestSeq === 20), true);

      // Disable then re-enable with reset seq=1
      await host.pushSettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 60_000,
          optionalSources: [
            {
              sourceId: "decl-x",
              displayName: "Declared X",
              contractVersion: 1,
              enabled: false,
            },
          ],
        },
        "rev-decl-off",
      );
      await host.pushSettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 60_000,
          optionalSources: [
            {
              sourceId: "decl-x",
              displayName: "Declared X",
              contractVersion: 1,
              enabled: true,
              readonlyFeed: {
                contractVersion: 1,
                status: "ready",
                observedAt: freshIso,
                ttlMs: 300_000,
                observations: [
                  {
                    matterId: "m-decl",
                    actionKey: "review",
                    roundKey: "d-1",
                    sourceSeq: 1,
                    observedAt: freshIso,
                    kind: "actionable",
                    state: "waiting_decision",
                    countsAsTodo: true,
                    title: "声明源重装seq1",
                    summary: "",
                    statusLabel: "待确认",
                    priority: "normal",
                  },
                ],
              },
            },
          ],
        },
        "rev-decl-reinstall",
      );
      const rDecl2 = await host.invokeRpc<any>("yuguang.query-matters");
      assert.equal(rDecl2.outOfOrderDroppedCount, 0);
      assert.equal(
        rDecl2.waitingDecision.some((m: any) => m.sourceId === "decl-x" && m.title === "声明源重装seq1" && m.latestSeq === 1),
        true,
        "R05: settings-declared optional source reinstall with seq=1 must surface cleanly",
      );
    } finally {
      await inst.dispose();
    }
  });

  it("R07 (S09): distinct approval kind/name get independent actionKeys (reopenCount=0) while same action reopens (reopenCount>=1) and dual concurrent approvals stay isolated", async () => {
    const asst = makeAgent({ id: "asst-1" });
    let snapPerms: MockPerm[] = [];
    const host = createB3Host({
      initialSettings: { enabled: true },
      listAgents: async () => ({
        entries: [
          { agent: asst },
          {
            agent: makeAgent({
              id: "child-r07",
              pendingPermissions: snapPerms,
              requiresAttention: snapPerms.length > 0,
              attentionReason: snapPerms.length > 0 ? "permission" : null,
              labels: { "paseo.parent-agent-id": "asst-1" },
            }),
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    });
    const dispose = contribute(host.server);
    try {
      await flush();
      await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-1",
      });

      // 1. Command approval: kind="tool", name="bash"
      snapPerms = [{ id: "perm-bash-1", provider: "hermes", name: "bash", kind: "tool", title: "执行命令" }];
      const q1 = await host.invokeRpc<any>("yuguang.query-matters");
      assert.equal(q1.waitingDecision.length, 1);
      const bashActionKey = q1.waitingDecision[0].actionKey;
      assert.equal(q1.waitingDecision[0].reopenCount, 0);

      // Complete bash approval
      snapPerms = [];
      const q2 = await host.invokeRpc<any>("yuguang.query-matters");
      assert.equal(q2.counts.waitingDecision, 0);
      assert.equal(q2.counts.doneCount, 1);

      // 2. Different kind: kind="mode", name="switch_mode" -> MUST have distinct actionKey & reopenCount=0
      snapPerms = [{ id: "perm-mode-1", provider: "hermes", name: "switch_mode", kind: "mode", title: "切换模式" }];
      const q3 = await host.invokeRpc<any>("yuguang.query-matters");
      assert.equal(q3.waitingDecision.length, 1);
      const modeItem = q3.waitingDecision[0];
      assert.notEqual(modeItem.actionKey, bashActionKey, "R07: mode/switch_mode must not reuse tool/bash actionKey");
      assert.equal(modeItem.reopenCount, 0, "R07: distinct approval type must have reopenCount=0");

      // Complete switch_mode
      snapPerms = [];
      const q4 = await host.invokeRpc<any>("yuguang.query-matters");
      assert.equal(q4.counts.waitingDecision, 0);

      // 3. Same kind="tool" but different tool name="write_file" -> MUST also be distinct & reopenCount=0
      snapPerms = [{ id: "perm-write-1", provider: "hermes", name: "write_file", kind: "tool", title: "写文件审批" }];
      const q5 = await host.invokeRpc<any>("yuguang.query-matters");
      const writeItem = q5.waitingDecision[0];
      assert.notEqual(writeItem.actionKey, bashActionKey, "R07: tool/write_file must not reuse tool/bash actionKey");
      assert.equal(writeItem.reopenCount, 0, "R07: distinct tool name must have reopenCount=0");

      // Complete write_file
      snapPerms = [];
      await host.invokeRpc<any>("yuguang.query-matters");

      // 4. Positive control: SAME action (kind="tool", name="bash") triggered again -> MUST reopen (reopenCount=1)
      snapPerms = [{ id: "perm-bash-2", provider: "hermes", name: "bash", kind: "tool", title: "再次执行命令" }];
      const q6 = await host.invokeRpc<any>("yuguang.query-matters");
      const bashReopen = q6.waitingDecision[0];
      assert.equal(bashReopen.actionKey, bashActionKey, "Same kind/name must map to the same canonical actionKey");
      assert.equal(bashReopen.reopenCount, 1, "Same approval action re-triggered after completion must have reopenCount=1");

      // Clear bash-2
      snapPerms = [];
      await host.invokeRpc<any>("yuguang.query-matters");

      // 5. Hook path carries kind/name AND concurrent same-type + different-type approvals resolve cleanly by requestId
      const hookAgent = {
        id: "child-r07",
        workspaceId: "ws-main",
        parentAgentId: "asst-1",
        provider: "hermes",
        cwd: "/isolated/personal",
        title: "child-r07",
        background: false,
        metadata: {},
      };
      await host.triggerHook("agent.permission.before", {
        agent: hookAgent,
        request: { id: "hook-plan-1", provider: "hermes", name: "plan_review", kind: "plan", title: "审阅计划" },
      });
      await host.triggerHook("agent.permission.before", {
        agent: hookAgent,
        request: { id: "hook-plan-2", provider: "hermes", name: "plan_review", kind: "plan", title: "审阅计划2" },
      });
      const qDualSame = await host.invokeRpc<any>("yuguang.query-matters");
      assert.equal(qDualSame.counts.waitingDecision, 2, "Two concurrent same-kind/name approvals must both be tracked");
      for (const item of qDualSame.waitingDecision) {
        assert.equal(item.reopenCount, 0, "First-ever plan/plan_review approvals must have reopenCount=0");
      }

      // Resolve first one -> second remains
      await host.triggerHook("agent.permission.after", {
        agent: hookAgent,
        requestId: "hook-plan-1",
        resolution: { behavior: "allow" },
      });
      const qAfterFirst = await host.invokeRpc<any>("yuguang.query-matters");
      assert.equal(qAfterFirst.counts.waitingDecision, 1);
      assert.equal(qAfterFirst.waitingDecision[0].latestRoundKey, "hook-plan-2");

      // Resolve second one -> zero pending
      await host.triggerHook("agent.permission.after", {
        agent: hookAgent,
        requestId: "hook-plan-2",
        resolution: { behavior: "allow" },
      });
      const qAfterSecond = await host.invokeRpc<any>("yuguang.query-matters");
      assert.equal(qAfterSecond.counts.waitingDecision, 0);
    } finally {
      await dispose();
    }
  });

  it("R08-A (S10): repeated reads across query/summary/tool on unchanged snapshot after approval completion preserve doneCount=1", async () => {
    const asst = makeAgent({ id: "asst-1" });
    let snapPerms: MockPerm[] = [{ id: "perm-done-1", provider: "hermes", name: "bash", kind: "tool", title: "待完成审批" }];
    const host = createB3Host({
      initialSettings: { enabled: true },
      listAgents: async () => ({
        entries: [
          { agent: asst },
          {
            agent: makeAgent({
              id: "child-perm",
              pendingPermissions: snapPerms,
              requiresAttention: snapPerms.length > 0,
              attentionReason: snapPerms.length > 0 ? "permission" : null,
              labels: { "paseo.parent-agent-id": "asst-1" },
            }),
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    });
    const dispose = contribute(host.server);
    try {
      await flush();
      await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-1",
      });
      const tool = await host.openSessionAndGetTool("asst-1");
      const toolCtx = {
        paseo: host.paseo as never,
        agent: { id: "asst-1" },
        signal: new AbortController().signal,
      };

      const pPending = await host.invokeRpc<any>("yuguang.query-matters");
      assert.equal(pPending.counts.waitingDecision, 1);

      snapPerms = [];
      const r1Query = await host.invokeRpc<any>("yuguang.query-matters");
      const r2Summary = await host.invokeRpc<any>("yuguang.get-readonly-summary");
      const r3Tool = (await tool.execute({}, toolCtx as never)) as any;
      const r4Query = await host.invokeRpc<any>("yuguang.query-matters");

      assert.deepEqual(
        [
          r1Query.counts.doneCount,
          r2Summary.counts.doneCount,
          r3Tool.structuredContent.counts.doneCount,
          r4Query.counts.doneCount,
        ],
        [1, 1, 1, 1],
        "R08-A: doneCount must not be consumed across consecutive reads of unchanged snapshot",
      );
      assert.equal(r4Query.availability, "empty");
      assert.equal(r4Query.trustworthyZero, true);
      assert.equal(r4Query.outOfOrderDroppedCount, 0);
    } finally {
      await dispose();
    }
  });

  it("R08-B (S10): unchanged host status=error keeps stable roundKey across repeated reads, advances only on real transition, and preserves G3 0->1->0 stream", async () => {
    const asst = makeAgent({ id: "asst-1" });
    let childErrStatus: "idle" | "error" = "idle";
    const host = createB3Host({
      initialSettings: { enabled: true },
      listAgents: async () => ({
        entries: [
          { agent: asst },
          {
            agent: makeAgent({
              id: "child-perm",
              labels: { "paseo.parent-agent-id": "asst-1" },
            }),
          },
          {
            agent: makeAgent({
              id: "child-err",
              status: childErrStatus,
              requiresAttention: childErrStatus === "error",
              attentionReason: childErrStatus === "error" ? "error" : null,
              labels: { "paseo.parent-agent-id": "asst-1" },
            }),
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    });
    const dispose = contribute(host.server);
    try {
      await flush();
      await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-1",
      });
      const tool = await host.openSessionAndGetTool("asst-1");
      const toolCtx = {
        paseo: host.paseo as never,
        agent: { id: "asst-1" },
        signal: new AbortController().signal,
      };

      // Hook error -> Hook recovery -> host status="error" -> repeated reads MUST keep stable roundKey & reopenCount
      const errHookAgent = {
        id: "child-err",
        workspaceId: "ws-main",
        parentAgentId: "asst-1",
        provider: "hermes",
        cwd: "/isolated/personal",
        title: "child-err",
        background: false,
        metadata: {},
      };
      await host.triggerHook("agent.turn.after", {
        agent: errHookAgent,
        turnId: "t-err-1",
        outcome: { kind: "failed", error: { message: "first err" } },
      });
      await host.triggerHook("agent.turn.after", {
        agent: errHookAgent,
        turnId: "t-ok-2",
        outcome: { kind: "completed" },
      });

      // Host transitions to error; snapshot stays unchanged across 4 consecutive reads
      childErrStatus = "error";
      const e1 = await host.invokeRpc<any>("yuguang.query-matters");
      const e2 = await host.invokeRpc<any>("yuguang.get-readonly-summary");
      const e3 = (await tool.execute({}, toolCtx as never)) as any;
      const e4 = await host.invokeRpc<any>("yuguang.query-matters");

      const rk1 = e1.waitingDecision[0]?.latestRoundKey;
      const rk2 = e2.waitingDecision[0]?.latestRoundKey;
      const rk3 = e3.structuredContent.waitingDecision[0]?.latestRoundKey;
      const rk4 = e4.waitingDecision[0]?.latestRoundKey;
      assert.ok(rk1, "Expected host error roundKey");
      assert.deepEqual(
        [rk1, rk2, rk3, rk4],
        [rk1, rk1, rk1, rk1],
        "R08-B: unchanged host status=error must keep identical roundKey across consecutive reads",
      );
      assert.equal(e1.waitingDecision[0].reopenCount, 1);
      assert.equal(e4.waitingDecision[0].reopenCount, 1);

      // Genuine transition: error -> idle -> error again MUST advance roundKey & reopenCount
      childErrStatus = "idle";
      const eIdle1 = await host.invokeRpc<any>("yuguang.query-matters");
      const eIdle2 = await host.invokeRpc<any>("yuguang.query-matters");
      assert.equal(eIdle1.counts.waitingDecision, 0);
      assert.equal(eIdle1.counts.doneCount, eIdle2.counts.doneCount, "Done count after host error recovery must stay idempotent");

      childErrStatus = "error";
      const eNext1 = await host.invokeRpc<any>("yuguang.query-matters");
      const eNext2 = await host.invokeRpc<any>("yuguang.query-matters");
      const rkNext1 = eNext1.waitingDecision[0]?.latestRoundKey;
      const rkNext2 = eNext2.waitingDecision[0]?.latestRoundKey;
      assert.notEqual(rkNext1, rk1, "Real idle->error transition must allocate a new error roundKey");
      assert.equal(rkNext1, rkNext2, "New error episode roundKey must remain stable on repeated reads");
      assert.equal(eNext1.waitingDecision[0].reopenCount, 2);
      assert.equal(eNext2.waitingDecision[0].reopenCount, 2);

      // Clear error before G3 stream regression check
      childErrStatus = "idle";
      await host.invokeRpc<any>("yuguang.query-matters");

      // Part C: G3-POS-CYCLE 0 -> 1 -> 0 subscription push still works cleanly
      const sub = host.openSubscription<any>("yuguang.summary-stream", {
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-1",
      });
      await flush(15);
      const permHookAgent = {
        id: "child-perm",
        workspaceId: "ws-main",
        parentAgentId: "asst-1",
        provider: "hermes",
        cwd: "/isolated/personal",
        title: "child-perm",
        background: false,
        metadata: {},
      };
      await host.triggerHook("agent.permission.before", {
        agent: permHookAgent,
        request: { id: "perm-stream-1", provider: "hermes", name: "grep", kind: "tool", title: "流测试" },
      });
      await flush(15);
      await host.triggerHook("agent.permission.after", {
        agent: permHookAgent,
        requestId: "perm-stream-1",
        resolution: { behavior: "allow" },
      });
      await flush(15);
      assert.deepEqual(
        sub.events.map((e) => e.counts.todoTotal),
        [0, 1, 0],
        "G3-POS-CYCLE: summary-stream must still emit 0->1->0",
      );
      assert.equal(sub.events[0].trustworthyZero, true);
      assert.equal(sub.events[1].availability, "ready");
      assert.equal(sub.events[2].trustworthyZero, true);
      assert.ok(sub.events[2].counts.doneCount >= 1);
      sub.release();
      await flush(10);
      assert.equal(sub.closed, true);
    } finally {
      await dispose();
    }
  });

  it("R10 (Option A boundary): open-before-bind keeps pending_reopen with immediate RPC/summary, single manual refresh attaches tool, and subsequent chat/todo updates need no refresh", async () => {
    const asst = makeAgent({ id: "asst-1" });
    let snapPerms: MockPerm[] = [];
    const host = createB3Host({
      initialSettings: { enabled: true },
      listAgents: async () => ({
        entries: [
          { agent: asst },
          {
            agent: makeAgent({
              id: "child-r10",
              pendingPermissions: snapPerms,
              requiresAttention: snapPerms.length > 0,
              attentionReason: snapPerms.length > 0 ? "permission" : null,
              labels: { "paseo.parent-agent-id": "asst-1" },
            }),
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    });
    const dispose = contribute(host.server);
    try {
      await flush();

      // 1. Open interactive session BEFORE binding -> no tool attached
      const beforeBindOpen = await host.triggerHook("agent.open.before", {
        request: {
          agentId: "asst-1",
          workspaceId: "ws-main",
          provider: "hermes/default",
          cwd: "/isolated/personal",
          reason: "create",
          purpose: "interactive",
          title: "余光主助理",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      });
      assert.equal(beforeBindOpen, undefined);

      // 2. Bind -> status stays pending_reopen, RPC & readonly summary immediately work
      const bindRes = await host.invokeRpc<any>("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-1",
      });
      assert.equal(bindRes.state.identity.status, "bound");
      assert.equal(bindRes.state.toolAttachmentStatus, "pending_reopen");
      const immediateQuery = await host.invokeRpc<any>("yuguang.query-matters");
      const immediateSummary = await host.invokeRpc<any>("yuguang.get-readonly-summary");
      assert.equal(immediateQuery.availability, "empty");
      assert.equal(immediateSummary.availability, "empty");

      // 3. Single manual refresh while idle triggers real agent.open.before -> tool attached
      const tool = await host.openSessionAndGetTool("asst-1");
      const afterRefreshState = await host.invokeRpc<any>("yuguang.get-state");
      assert.equal(afterRefreshState.toolAttachmentStatus, "attached");

      // 4. Subsequent todo additions/changes/queries work via attached tool WITHOUT any further refresh
      const toolCtx = {
        paseo: host.paseo as never,
        agent: { id: "asst-1" },
        signal: new AbortController().signal,
      };
      snapPerms = [{ id: "perm-r10-1", provider: "hermes", name: "bash", kind: "tool", title: "后续新增审批" }];
      const t1 = (await tool.execute({}, toolCtx as never)) as any;
      assert.equal(Boolean(t1.isError), false);
      assert.equal(t1.structuredContent.counts.waitingDecision, 1);

      snapPerms = [];
      const t2 = (await tool.execute({}, toolCtx as never)) as any;
      assert.equal(Boolean(t2.isError), false);
      assert.equal(t2.structuredContent.counts.waitingDecision, 0);
      assert.equal(t2.structuredContent.counts.doneCount, 1);
    } finally {
      await dispose();
    }
  });
});
