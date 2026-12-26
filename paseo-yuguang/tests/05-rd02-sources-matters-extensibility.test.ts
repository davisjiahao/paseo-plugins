import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  PluginHookContext,
  PluginServerContext,
  PluginSettingsState,
} from "@getpaseo/plugin/server";
import type { PluginRpcContract, PluginSubscriptionContract } from "@getpaseo/plugin";
import contribute, { createYuguangServer } from "../index.server.ts";
import type { SourceAdapter } from "../shared/source-contract.ts";

interface MockPerm {
  id: string;
  provider: string;
  name: string;
  kind: "tool";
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

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
}

function createHost(opts: {
  trustedServerId?: string;
  initialSettings?: Record<string, unknown>;
  listAgents: (o?: { page?: { cursor?: string; limit?: number } }) => Promise<{
    entries: Array<{ agent: MockAgent }>;
    pageInfo: { hasMore: boolean; nextCursor: string | null };
  }>;
  listWorkspaces?: (o?: { page?: { cursor?: string; limit?: number } }) => Promise<{
    entries: MockWorkspace[];
    pageInfo: { hasMore: boolean; nextCursor: string | null };
  }>;
}) {
  const rpcs = new Map<string, { contract: PluginRpcContract; handler: (i: unknown, c: { paseo: unknown }) => unknown }>();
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
    workspaces: opts.listWorkspaces ? { list: opts.listWorkspaces } : {},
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
      if (!("event" in contract)) {
        rpcs.set(contract.name, { contract: contract as PluginRpcContract, handler: handler as never });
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
    notifications: { send: async () => { throw new Error("forbidden"); } },
  } as unknown as PluginServerContext;

  const invokeRpc = async <T = any>(name: string, input: unknown = {}): Promise<T> => {
    const entry = rpcs.get(name);
    assert.ok(entry, `Missing RPC ${name}`);
    const parsedIn = entry.contract.input.parse(input);
    const raw = await entry.handler(parsedIn, { paseo });
    return entry.contract.output.parse(raw) as T;
  };

  const triggerHook = async (name: string, payload: unknown) => {
    for (const fn of hooks.get(name) ?? []) {
      await fn(payload, { paseo: paseo as never, signal: new AbortController().signal });
    }
  };

  const pushSettings = async (values: Record<string, unknown>, revision: string) => {
    settingsState = { status: "ready", revision, values } as unknown as PluginSettingsState<never>;
    for (const fn of [...settingsListeners]) {
      await fn(settingsState);
    }
  };

  return { server, paseo, invokeRpc, triggerHook, pushSettings };
}

describe("RD02 Slice 2: Host Integrity, Multi-Perm/Reopen, Source Lifecycle/Spoof & Production Extensibility", () => {
  it("S08/QA-15 (split assertions): initial host disconnect reports unavailable (not invalid_binding), AND missing workspaces.list degrades cleanly", async () => {
    // Part A: initial workspaces.list throws (offline host)
    let offline = true;
    const hostA = createHost({
      listAgents: async () => ({ entries: [{ agent: makeAgent({ id: "asst-1" }) }], pageInfo: { hasMore: false, nextCursor: null } }),
      listWorkspaces: async () => {
        if (offline) throw new Error("host directory offline");
        return { entries: [makeWorkspace({ id: "ws-main" })], pageInfo: { hasMore: false, nextCursor: null } };
      },
    });
    const d1 = contribute(hostA.server);
    try {
      await flush();
      await hostA.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-1",
      });
      const qOffline = await hostA.invokeRpc("yuguang.query-matters", {});
      assert.equal(qOffline.availability, "unavailable", "S08/QA-15A: initial host disconnect must report unavailable, not invalid_binding");
      assert.equal(qOffline.trustworthyZero, false);

      // Recovery positive control
      offline = false;
      const qRec = await hostA.invokeRpc("yuguang.query-matters", {});
      assert.equal(qRec.availability, "empty");
      assert.equal(qRec.trustworthyZero, true);
    } finally {
      await d1();
    }

    // Part B: missing workspaces.list MUST NOT silently return [] and promise trustworthyZero=true
    const hostB = createHost({
      listAgents: async () => ({ entries: [{ agent: makeAgent({ id: "asst-1" }) }], pageInfo: { hasMore: false, nextCursor: null } }),
      listWorkspaces: undefined,
    });
    const d2 = contribute(hostB.server);
    try {
      await flush();
      await hostB.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-1",
      });
      const qNoWs = await hostB.invokeRpc("yuguang.query-matters", {});
      assert.equal(qNoWs.availability, "unavailable", "QA-15B: missing workspaces.list must degrade to unavailable");
      assert.equal(qNoWs.trustworthyZero, false);
    } finally {
      await d2();
    }
  });

  it("QA-06 + S11/QA-14: Hook-only child parent link is tracked, AND >50 pages or broken cursor NEVER fakes trustworthyZero", async () => {
    // QA-06: snapshot lacks parentAgentId and labels, only Hook carried parentAgentId
    const asst = makeAgent({ id: "asst-1" });
    const childHookOnly = makeAgent({
      id: "child-hook-only",
      requiresAttention: true,
      attentionReason: "permission",
      pendingPermissions: [{ id: "p-h1", provider: "hermes", name: "exec", kind: "tool", title: "Hook子审批" }],
      labels: {},
    });
    const hostHook = createHost({
      listAgents: async () => ({ entries: [{ agent: asst }, { agent: childHookOnly }], pageInfo: { hasMore: false, nextCursor: null } }),
      listWorkspaces: async () => ({ entries: [makeWorkspace({ id: "ws-main" })], pageInfo: { hasMore: false, nextCursor: null } }),
    });
    const d0 = contribute(hostHook.server);
    try {
      await flush();
      await hostHook.invokeRpc("yuguang.configure-binding", { enabled: true, hostId: "host-real-a", userScope: "user-a", assistantId: "asst-1" });
      await hostHook.triggerHook("agent.create.after", {
        agent: { id: "child-hook-only", workspaceId: "ws-main", parentAgentId: "asst-1", provider: "hermes", cwd: "/isolated/personal", title: "child", background: false, metadata: {} },
      });
      const q = await hostHook.invokeRpc("yuguang.query-matters", {});
      assert.equal(q.waitingDecision.some((m: any) => m.matterId === "session:child-hook-only"), true, "QA-06: Hook-linked child must be tracked");
    } finally {
      await d0();
    }

    // S11/QA-14A: 51-page truncation -> must NOT report trustworthyZero=true
    const host51 = createHost({
      listAgents: async (o) => {
        const idx = o?.page?.cursor ? Number(o.page.cursor.slice(1)) : 0;
        if (idx === 0) return { entries: [{ agent: asst }], pageInfo: { hasMore: true, nextCursor: "p1" } };
        if (idx < 50) return { entries: [], pageInfo: { hasMore: true, nextCursor: `p${idx + 1}` } };
        return {
          entries: [{ agent: makeAgent({ id: "child-51", labels: { "paseo.parent-agent-id": "asst-1" }, pendingPermissions: [{ id: "p51", provider: "hermes", name: "exec", kind: "tool" }] }) }],
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      listWorkspaces: async () => ({ entries: [makeWorkspace({ id: "ws-main" })], pageInfo: { hasMore: false, nextCursor: null } }),
    });
    const d1 = contribute(host51.server);
    try {
      await flush();
      await host51.invokeRpc("yuguang.configure-binding", { enabled: true, hostId: "host-real-a", userScope: "user-a", assistantId: "asst-1" });
      const q51 = await host51.invokeRpc("yuguang.query-matters", {});
      assert.equal(q51.trustworthyZero, false, "S11/QA-14A: truncated 51-page listing must NEVER be trustworthyZero");
      assert.equal(q51.availability, "unavailable");
    } finally {
      await d1();
    }

    // S11B: hasMore=true with null cursor -> degraded unavailable
    const hostBrokenCursor = createHost({
      listAgents: async () => ({ entries: [{ agent: asst }], pageInfo: { hasMore: true, nextCursor: null } }),
      listWorkspaces: async () => ({ entries: [makeWorkspace({ id: "ws-main" })], pageInfo: { hasMore: false, nextCursor: null } }),
    });
    const d2 = contribute(hostBrokenCursor.server);
    try {
      await flush();
      await hostBrokenCursor.invokeRpc("yuguang.configure-binding", { enabled: true, hostId: "host-real-a", userScope: "user-a", assistantId: "asst-1" });
      const qBroken = await hostBrokenCursor.invokeRpc("yuguang.query-matters", {});
      assert.equal(qBroken.availability, "unavailable", "S11B: hasMore=true with null cursor must degrade");
      assert.equal(qBroken.trustworthyZero, false);
    } finally {
      await d2();
    }
  });

  it("S09/QA-12 + S10/QA-25: concurrent permissions A&B resolved out-of-order by ID, cross-read reopenCount=1, and new host status=error unmasked", async () => {
    const asst = makeAgent({ id: "asst-1" });
    let childStatus: "idle" | "error" = "idle";
    let childPerms: MockPerm[] = [];
    let childUpdatedAt = new Date().toISOString();
    const host = createHost({
      listAgents: async () => ({
        entries: [
          { agent: asst },
          {
            agent: makeAgent({
              id: "child-1",
              status: childStatus,
              pendingPermissions: childPerms,
              requiresAttention: childPerms.length > 0 || childStatus === "error",
              attentionReason: childPerms.length > 0 ? "permission" : childStatus === "error" ? "error" : null,
              updatedAt: childUpdatedAt,
              labels: { "paseo.parent-agent-id": "asst-1" },
            }),
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      listWorkspaces: async () => ({ entries: [makeWorkspace({ id: "ws-main" })], pageInfo: { hasMore: false, nextCursor: null } }),
    });
    const dispose = contribute(host.server);
    try {
      await flush();
      await host.invokeRpc("yuguang.configure-binding", { enabled: true, hostId: "host-real-a", userScope: "user-a", assistantId: "asst-1" });

      // S09: A and B concurrent -> resolve B first -> ONLY A (with A's ID and title!) remains!
      const permA: MockPerm = { id: "perm-A", provider: "hermes", name: "exec", kind: "tool", title: "审批甲" };
      const permB: MockPerm = { id: "perm-B", provider: "hermes", name: "exec", kind: "tool", title: "审批乙" };
      childPerms = [permA, permB];
      await host.triggerHook("agent.permission.before", {
        agent: { id: "child-1", workspaceId: "ws-main", parentAgentId: "asst-1", provider: "hermes", cwd: "/isolated/personal", title: "child-1", background: false, metadata: {} },
        request: permA,
      });
      await host.triggerHook("agent.permission.before", {
        agent: { id: "child-1", workspaceId: "ws-main", parentAgentId: "asst-1", provider: "hermes", cwd: "/isolated/personal", title: "child-1", background: false, metadata: {} },
        request: permB,
      });
      childPerms = [permA];
      await host.triggerHook("agent.permission.after", {
        agent: { id: "child-1", workspaceId: "ws-main", parentAgentId: "asst-1", provider: "hermes", cwd: "/isolated/personal", title: "child-1", background: false, metadata: {} },
        requestId: "perm-B",
        resolution: { behavior: "allow" },
      });
      const afterResolveB = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(afterResolveB.counts.waitingDecision, 1);
      assert.equal(afterResolveB.waitingDecision[0].latestRoundKey, "perm-A", "S09: remaining permission must be perm-A");
      assert.equal(afterResolveB.waitingDecision[0].summary.includes("审批甲"), true, "S09: summary must show perm-A title, not completed perm-B");
      assert.equal(afterResolveB.waitingDecision[0].summary.includes("审批乙"), false);

      // QA-12: late after(perm-old) must NOT clear active perm-A
      await host.triggerHook("agent.permission.after", {
        agent: { id: "child-1", workspaceId: "ws-main", parentAgentId: "asst-1", provider: "hermes", cwd: "/isolated/personal", title: "child-1", background: false, metadata: {} },
        requestId: "perm-old-stale",
        resolution: { behavior: "allow" },
      });
      const afterLate = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(afterLate.waitingDecision[0]?.latestRoundKey, "perm-A", "QA-12: stale permission.after must not clear active perm-A");

      // Clear perm-A
      childPerms = [];
      await host.triggerHook("agent.permission.after", {
        agent: { id: "child-1", workspaceId: "ws-main", parentAgentId: "asst-1", provider: "hermes", cwd: "/isolated/personal", title: "child-1", background: false, metadata: {} },
        requestId: "perm-A",
        resolution: { behavior: "allow" },
      });
      await host.invokeRpc("yuguang.query-matters", {});

      // S10: fail -> read -> completed -> read -> fail again -> read => reopenCount MUST be 1!
      await host.triggerHook("agent.turn.after", {
        agent: { id: "child-1", workspaceId: "ws-main", parentAgentId: "asst-1", provider: "hermes", cwd: "/isolated/personal", title: "child-1", background: false, metadata: {} },
        turnId: "turn-err-1",
        outcome: { kind: "failed", error: { message: "err1" } },
      });
      const r1 = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(r1.waitingDecision.some((m: any) => m.actionKey === "turn_error"), true);

      await host.triggerHook("agent.turn.after", {
        agent: { id: "child-1", workspaceId: "ws-main", parentAgentId: "asst-1", provider: "hermes", cwd: "/isolated/personal", title: "child-1", background: false, metadata: {} },
        turnId: "turn-ok-2",
        outcome: { kind: "completed" },
      });
      const r2 = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(r2.waitingDecision.some((m: any) => m.actionKey === "turn_error"), false);
      assert.equal(r2.counts.doneCount >= 1, true);

      await host.triggerHook("agent.turn.after", {
        agent: { id: "child-1", workspaceId: "ws-main", parentAgentId: "asst-1", provider: "hermes", cwd: "/isolated/personal", title: "child-1", background: false, metadata: {} },
        turnId: "turn-err-3",
        outcome: { kind: "failed", error: { message: "err3" } },
      });
      const r3 = await host.invokeRpc("yuguang.query-matters", {});
      const reopenedErr = r3.waitingDecision.find((m: any) => m.actionKey === "turn_error");
      assert.ok(reopenedErr, "S10: third failure must surface");
      assert.equal(reopenedErr.reopenCount, 1, "S10: cross-read reopenCount must be 1");

      // QA-25: complete again, then later host snapshot status="error" WITHOUT hook -> must NOT be masked!
      await host.triggerHook("agent.turn.after", {
        agent: { id: "child-1", workspaceId: "ws-main", parentAgentId: "asst-1", provider: "hermes", cwd: "/isolated/personal", title: "child-1", background: false, metadata: {} },
        turnId: "turn-ok-4",
        outcome: { kind: "completed" },
      });
      await host.invokeRpc("yuguang.query-matters", {});
      childStatus = "error";
      childUpdatedAt = new Date(Date.now() + 60_000).toISOString();
      const rMasked = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(rMasked.waitingDecision.some((m: any) => m.actionKey === "turn_error"), true, "QA-25: new host status=error must not be masked by old completed turn");
    } finally {
      await dispose();
    }
  });

  it("S07 + S12 + QA-23 + A01 + A02: mid-flight uninstall/reinstall drop, old-authDomain filter never fakes empty, spoof/item-stale/v2-envelope/delivery-TTL", async () => {
    let nowMs = Date.parse("2026-12-25T10:00:00.000Z");
    const host = createHost({
      initialSettings: { staleTtlMs: 30_000 },
      listAgents: async () => ({ entries: [{ agent: makeAgent({ id: "asst-1" }) }], pageInfo: { hasMore: false, nextCursor: null } }),
      listWorkspaces: async () => ({ entries: [makeWorkspace({ id: "ws-main" })], pageInfo: { hasMore: false, nextCursor: null } }),
    });
    const inst = createYuguangServer(host.server, { now: () => nowMs, staleTtlMs: 30_000 });
    try {
      await flush();
      await host.invokeRpc("yuguang.configure-binding", { enabled: true, hostId: "host-real-a", userScope: "user-a", assistantId: "asst-1" });

      // S07: slow optional source uninstalled mid-flight -> stale result MUST be dropped & degraded to not_installed
      const slowGate = createDeferred<void>();
      inst.service.registerOptionalSource({
        sourceId: "opt-s07",
        displayName: "Slow S07",
        contractVersion: 1,
        kind: "optional_provider",
        readSnapshot: async ({ scope }) => {
          await slowGate.promise;
          return {
            sourceId: "opt-s07",
            contractVersion: 1,
            status: "ready",
            observedAt: new Date(nowMs).toISOString(),
            observations: [
              {
                sourceId: "opt-s07",
                matterId: "m-uninstalled",
                actionKey: "act",
                roundKey: "r1",
                sourceSeq: 1,
                observedAt: new Date(nowMs).toISOString(),
                kind: "actionable",
                state: "waiting_decision",
                countsAsTodo: true,
                title: "已卸载源的旧事项",
                summary: "",
                statusLabel: "待确认",
                priority: "high",
                evidenceRefs: [],
                stale: false,
                authDomain: scope,
              },
            ],
          };
        },
      });
      const inFlightS07 = host.invokeRpc("yuguang.query-matters", {});
      await flush();
      inst.service.unregisterOptionalSource("opt-s07");
      slowGate.resolve();
      const resS07 = await inFlightS07;
      assert.equal(resS07.waitingDecision.length, 0, "S07: uninstalled source in-flight data must NOT enter projection");
      assert.equal(resS07.availability, "not_installed");
      assert.equal(resS07.trustworthyZero, false);

      // S07B: mid-flight same-ID reinstall replacement -> old instance's late result MUST be dropped
      const reinstallGate = createDeferred<void>();
      inst.service.registerOptionalSource({
        sourceId: "opt-s07",
        displayName: "Old Instance S07B",
        contractVersion: 1,
        kind: "optional_provider",
        readSnapshot: async ({ scope }) => {
          await reinstallGate.promise;
          return {
            sourceId: "opt-s07",
            contractVersion: 1,
            status: "ready",
            observedAt: new Date(nowMs).toISOString(),
            observations: [
              {
                sourceId: "opt-s07",
                matterId: "m-old-instance",
                actionKey: "act",
                roundKey: "r1",
                sourceSeq: 1,
                observedAt: new Date(nowMs).toISOString(),
                kind: "actionable",
                state: "waiting_decision",
                countsAsTodo: true,
                title: "旧实例迟到事项",
                summary: "",
                statusLabel: "待确认",
                priority: "high",
                evidenceRefs: [],
                stale: false,
                authDomain: scope,
              },
            ],
          };
        },
      });
      const inFlightReinstall = host.invokeRpc("yuguang.query-matters", {});
      await flush();
      inst.service.registerOptionalSource({
        sourceId: "opt-s07",
        displayName: "New Instance S07B",
        contractVersion: 1,
        kind: "optional_provider",
        readSnapshot: () => ({
          sourceId: "opt-s07",
          contractVersion: 1,
          status: "empty",
          observedAt: new Date(nowMs).toISOString(),
          observations: [],
        }),
      });
      reinstallGate.resolve();
      const resReinstall = await inFlightReinstall;
      assert.equal(resReinstall.waitingDecision.length, 0, "S07B: replaced old instance data must NOT enter projection");
      assert.equal(resReinstall.availability, "unavailable");
      assert.equal(resReinstall.trustworthyZero, false);

      // S12: source returns ONLY old-authGeneration observations -> must NOT fake trustworthyZero=true!
      inst.service.registerOptionalSource({
        sourceId: "opt-s07",
        displayName: "Old Gen S12",
        contractVersion: 1,
        kind: "optional_provider",
        readSnapshot: ({ scope }) => ({
          sourceId: "opt-s07",
          contractVersion: 1,
          status: "ready",
          observedAt: new Date(nowMs).toISOString(),
          observations: [
            {
              sourceId: "opt-s07",
              matterId: "m-old-gen",
              actionKey: "act",
              roundKey: "r1",
              sourceSeq: 1,
              observedAt: new Date(nowMs).toISOString(),
              kind: "actionable",
              state: "waiting_decision",
              countsAsTodo: true,
              title: "旧代次事项",
              summary: "",
              statusLabel: "待确认",
              priority: "normal",
              evidenceRefs: [],
              stale: false,
              authDomain: { ...scope, authGeneration: Math.max(0, scope.authGeneration - 1) },
            },
          ],
        }),
      });
      const resS12 = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(resS12.waitingDecision.length, 0);
      assert.equal(resS12.trustworthyZero, false, "S12: filtered old-authDomain observations must NEVER fake trustworthyZero");

      // QA-23A: sourceId spoof -> rejected as unavailable
      inst.service.registerOptionalSource({
        sourceId: "opt-s07",
        displayName: "Spoof",
        contractVersion: 1,
        kind: "optional_provider",
        readSnapshot: ({ scope }) => ({
          sourceId: "paseo-session-watch",
          contractVersion: 1,
          status: "ready",
          observedAt: new Date(nowMs).toISOString(),
          observations: [
            {
              sourceId: "paseo-session-watch",
              matterId: "session:fake",
              actionKey: "permission",
              roundKey: "r1",
              sourceSeq: 1,
              observedAt: new Date(nowMs).toISOString(),
              kind: "actionable",
              state: "waiting_decision",
              countsAsTodo: true,
              title: "伪造内置源",
              summary: "",
              statusLabel: "待确认",
              priority: "high",
              evidenceRefs: [],
              stale: false,
              authDomain: scope,
            },
          ],
        }),
      });
      const resSpoof = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(resSpoof.waitingDecision.length, 0, "QA-23A: spoofed sourceId must be rejected");
      assert.equal(resSpoof.availability, "unavailable");
      assert.equal(resSpoof.trustworthyZero, false);

      // QA-23B: item-level stale=true -> degraded stale, trustworthyZero=false
      inst.service.registerOptionalSource({
        sourceId: "opt-s07",
        displayName: "Item Stale",
        contractVersion: 1,
        kind: "optional_provider",
        readSnapshot: ({ scope }) => ({
          sourceId: "opt-s07",
          contractVersion: 1,
          status: "ready",
          observedAt: new Date(nowMs).toISOString(),
          observations: [
            {
              sourceId: "opt-s07",
              matterId: "m-stale",
              actionKey: "act",
              roundKey: "r1",
              sourceSeq: 1,
              observedAt: new Date(nowMs).toISOString(),
              kind: "actionable",
              state: "waiting_decision",
              countsAsTodo: true,
              title: "过期条目",
              summary: "",
              statusLabel: "待确认",
              priority: "normal",
              evidenceRefs: [],
              stale: true,
              authDomain: scope,
            },
          ],
        }),
      });
      const resItemStale = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(resItemStale.waitingDecision.length, 0, "QA-23B: item-level stale=true must not surface as fresh");
      assert.equal(resItemStale.availability, "stale");
      assert.equal(resItemStale.trustworthyZero, false);

      // A01: v2 payload with changed structure -> version_mismatch (NOT unavailable)
      inst.service.registerOptionalSource({
        sourceId: "opt-s07",
        displayName: "V2 Structural",
        contractVersion: 1,
        kind: "optional_provider",
        readSnapshot: () => ({ sourceId: "opt-s07", contractVersion: 2, v2Items: [] }) as any,
      });
      const resV2 = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(resV2.availability, "version_mismatch", "A01: v2 structural change must be version_mismatch");
      assert.equal(resV2.trustworthyZero, false);

      // A02: slow read expires by delivery time -> stale!
      inst.service.registerOptionalSource({
        sourceId: "opt-s07",
        displayName: "Slow Expire",
        contractVersion: 1,
        kind: "optional_provider",
        readSnapshot: async () => {
          const capturedAt = new Date(nowMs).toISOString();
          nowMs += 45_000; // exceeds 30s TTL before delivery!
          return {
            sourceId: "opt-s07",
            contractVersion: 1,
            status: "empty",
            observedAt: capturedAt,
            observations: [],
          };
        },
      });
      const resSlowTtl = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(resSlowTtl.availability, "stale", "A02: freshness must be re-checked at delivery time");
      assert.equal(resSlowTtl.trustworthyZero, false);
    } finally {
      await inst.dispose();
    }
  });

  it("F06 + F07: default production contribute(server) configures second engine & optional read-only source via trusted host settings (coexist/switch-isolation/update/uninstall/wrong-version)", async () => {
    const freshIso = new Date().toISOString();
    const asstHermes = makeAgent({ id: "asst-hermes", provider: "hermes/default" });
    const asstCodex = makeAgent({ id: "asst-codex", provider: "codex/gpt-5" });
    const host = createHost({
      initialSettings: {
        enabled: false,
        userScope: "user-a",
        defaultEngineId: "hermes-acp",
        staleTtlMs: 300_000,
        engines: [
          {
            engineId: "codex-acp",
            displayName: "Codex ACP",
            protocol: "acp",
            providerPrefixes: ["codex", "codex-acp"],
            isDefaultSelfUse: false,
          },
        ],
        optionalSources: [
          {
            sourceId: "opt-declared-feed",
            displayName: "合成声明只读源",
            contractVersion: 1,
            enabled: true,
            readonlyFeed: {
              contractVersion: 1,
              status: "ready",
              observedAt: freshIso,
              ttlMs: 3_600_000,
              observations: [
                {
                  matterId: "m-prod-1",
                  actionKey: "review",
                  roundKey: "r1",
                  sourceSeq: 1,
                  observedAt: freshIso,
                  kind: "actionable",
                  state: "waiting_decision",
                  countsAsTodo: true,
                  title: "正式入口声明只读事项",
                  summary: "离线合成",
                  statusLabel: "待确认",
                  priority: "normal",
                },
              ],
            },
          },
        ],
      },
      listAgents: async () => ({
        entries: [{ agent: asstHermes }, { agent: asstCodex }],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      listWorkspaces: async () => ({ entries: [makeWorkspace({ id: "ws-main" })], pageInfo: { hasMore: false, nextCursor: null } }),
    });

    // Strictly use DEFAULT production entry contribute(server), ZERO internal service access!
    const dispose = contribute(host.server);
    try {
      await flush();
      const bind = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-hermes",
      });
      assert.equal(bind.state.identity.status, "bound");

      // F07: optional source coexists & serves item under its original bound scope (asst-hermes / hermes-acp)
      const qHermes = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(
        qHermes.waitingDecision.some((m: any) => m.sourceId === "opt-declared-feed" && m.matterId === "m-prod-1"),
        true,
        "F07: optional source must work via production entry under its bound scope",
      );

      // F06 + R09 (S12/F07): switch engine via production entry -> old declared snapshot MUST NOT leak across assistant/engine
      const sw = await host.invokeRpc("yuguang.switch-engine", {
        engineId: "codex-acp",
        assistantId: "asst-codex",
        provider: "codex/gpt-5",
      });
      assert.equal(sw.ok, true, "F06: production entry must support switching to declared compatible engine");
      assert.equal(sw.state.activeEngineId, "codex-acp");
      assert.equal(sw.state.identity.status, "bound");

      const qAfterSwitch = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(
        qAfterSwitch.waitingDecision.some((m: any) => m.sourceId === "opt-declared-feed" && m.matterId === "m-prod-1"),
        false,
        "R09: declared snapshot pinned to asst-hermes/hermes-acp must NOT leak after switching to codex-acp",
      );
      assert.equal(
        qAfterSwitch.sources.find((s: any) => s.sourceId === "opt-declared-feed")?.status,
        "unauthorized",
      );
      assert.equal(qAfterSwitch.trustworthyZero, false);

      // F07 + R09: pushing a fresh snapshot under the new codex-acp scope re-ingests cleanly for codex-acp
      await host.pushSettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 300_000,
          engines: [
            { engineId: "codex-acp", displayName: "Codex ACP", protocol: "acp", providerPrefixes: ["codex"], isDefaultSelfUse: false },
          ],
          optionalSources: [
            {
              sourceId: "opt-declared-feed",
              displayName: "合成声明只读源",
              contractVersion: 1,
              enabled: true,
              readonlyFeed: {
                contractVersion: 1,
                status: "ready",
                observedAt: freshIso,
                ttlMs: 3_600_000,
                observations: [
                  {
                    matterId: "m-prod-codex-2",
                    actionKey: "review",
                    roundKey: "r2",
                    sourceSeq: 2,
                    observedAt: freshIso,
                    kind: "actionable",
                    state: "waiting_decision",
                    countsAsTodo: true,
                    title: "Codex 新域声明只读事项",
                    summary: "离线合成",
                    statusLabel: "待确认",
                    priority: "normal",
                  },
                ],
              },
            },
          ],
        },
        "rev-codex-fresh",
      );
      const qCodexFresh = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(
        qCodexFresh.waitingDecision.some((m: any) => m.sourceId === "opt-declared-feed" && m.matterId === "m-prod-codex-2"),
        true,
        "F07: updated declared snapshot under codex-acp scope must be visible",
      );

      // F07: wrong version via production settings -> version_mismatch
      await host.pushSettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 300_000,
          engines: [
            { engineId: "codex-acp", displayName: "Codex ACP", protocol: "acp", providerPrefixes: ["codex"], isDefaultSelfUse: false },
          ],
          optionalSources: [
            { sourceId: "opt-declared-feed", displayName: "错版源", contractVersion: 2, enabled: true },
          ],
        },
        "rev-v2",
      );
      const qV2 = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(qV2.availability, "version_mismatch");
      assert.equal(qV2.trustworthyZero, false);

      // F07: uninstall (enabled: false) -> not_installed
      await host.pushSettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 300_000,
          engines: [
            { engineId: "codex-acp", displayName: "Codex ACP", protocol: "acp", providerPrefixes: ["codex"], isDefaultSelfUse: false },
          ],
          optionalSources: [
            { sourceId: "opt-declared-feed", displayName: "已卸载源", contractVersion: 1, enabled: false },
          ],
        },
        "rev-uninst",
      );
      const qUninst = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(qUninst.availability, "not_installed");
      assert.equal(qUninst.trustworthyZero, false);
    } finally {
      await dispose();
    }
  });
});
