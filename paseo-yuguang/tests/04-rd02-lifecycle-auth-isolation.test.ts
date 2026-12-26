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
import contribute from "../index.server.ts";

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

async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
}

/**
 * 贴合真实 Paseo 0.22.4 + 锁定 SDK 0.19.1 契约的离线宿主替身：
 * - 严格按 subscription-handlers.js 语义：handler 返回 Promise 且在 abort 前 settle 即关闭订阅并触发 abort
 * - 暴露真实 hosts.list() -> { self: { serverId, label }, hosts: [] }
 * - 暴露真实 workspaceDirectory 与 pendingPermissions[] 结构
 * - 追踪 listAgents / listWorkspaces / hosts.list 调用次数
 */
function createRealisticHost(opts: {
  trustedServerId?: string | null;
  omitHostsApi?: boolean;
  initialSettings?: Record<string, unknown>;
  initialRevision?: string;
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
  const subs = new Map<
    string,
    { contract: PluginSubscriptionContract; handler: (i: unknown, c: PluginSubscriptionContext) => void | Promise<void> }
  >();
  const hooks = new Map<string, Array<(p: unknown, c: PluginHookContext) => Promise<unknown>>>();
  const settingsListeners = new Set<(s: PluginSettingsState<never>) => void | Promise<void>>();
  let settingsState: PluginSettingsState<never> = {
    status: "ready",
    revision: opts.initialRevision ?? "rev-1",
    values: {
      enabled: false,
      userScope: "user-a",
      defaultEngineId: "hermes-acp",
      staleTtlMs: 30 * 60 * 1000,
      ...(opts.initialSettings ?? {}),
    },
  } as unknown as PluginSettingsState<never>;

  const stats = {
    agentsCalls: 0,
    workspacesCalls: 0,
    hostsCalls: 0,
  };

  const paseo: Record<string, unknown> = {
    ...(opts.omitHostsApi
      ? {}
      : {
          hosts: {
            list: async () => {
              stats.hostsCalls += 1;
              if (opts.trustedServerId === null) {
                throw new Error("hosts.list unavailable");
              }
              return {
                self: {
                  serverId: opts.trustedServerId ?? "host-real-a",
                  label: "Trusted Host A",
                },
                hosts: [],
              };
            },
          },
        }),
    agents: {
      list: async (o?: { page?: { cursor?: string; limit?: number } }) => {
        stats.agentsCalls += 1;
        return await opts.listAgents(o);
      },
    },
    workspaces: opts.listWorkspaces
      ? {
          list: async (o?: { page?: { cursor?: string; limit?: number } }) => {
            stats.workspacesCalls += 1;
            return await opts.listWorkspaces!(o);
          },
        }
      : {},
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
        subs.set(contract.name, { contract: contract as PluginSubscriptionContract, handler: handler as never });
      } else {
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

  const triggerHook = async (name: string, payload: unknown): Promise<unknown> => {
    let res: unknown;
    for (const fn of hooks.get(name) ?? []) {
      const out = await fn(payload, { paseo: paseo as never, signal: new AbortController().signal });
      if (out !== undefined) res = out;
    }
    return res;
  };

  const pushSettings = async (values: Record<string, unknown>, revision: string) => {
    settingsState = { status: "ready", revision, values } as unknown as PluginSettingsState<never>;
    for (const fn of [...settingsListeners]) {
      await fn(settingsState);
    }
  };

  const openSubscription = (name: string, input: unknown = {}) => {
    const entry = subs.get(name);
    assert.ok(entry, `Missing subscription ${name}`);
    const parsedIn = entry.contract.input.parse(input);
    const controller = new AbortController();
    const events: any[] = [];
    const postCloseEvents: any[] = [];
    let closed = false;
    let settledBeforeAbort = false;

    const close = () => {
      if (closed) return;
      closed = true;
      controller.abort();
    };

    const ret = entry.handler(parsedIn, {
      paseo: paseo as never,
      signal: controller.signal,
      push: async (ev: unknown) => {
        if (closed || controller.signal.aborted) {
          postCloseEvents.push(ev);
          return;
        }
        events.push(entry.contract.event.parse(ev));
      },
    });

    if (ret && typeof (ret as Promise<void>).then === "function") {
      void (ret as Promise<void>).then(
        () => {
          if (!controller.signal.aborted) settledBeforeAbort = true;
          close();
        },
        () => {
          if (!controller.signal.aborted) settledBeforeAbort = true;
          close();
        },
      );
    }

    return {
      events,
      postCloseEvents,
      isClosed: () => closed,
      settledBeforeAbort: () => settledBeforeAbort,
      release: () => close(),
    };
  };

  return { server, paseo, stats, invokeRpc, triggerHook, pushSettings, openSubscription };
}

describe("RD02 Slice 1: Subscription Lifecycle, Trusted Identity/Scope, Tool Guard & Revocation Isolation", () => {
  it("S01/QA-05/ACP-05: summary-stream stays open for 0->1->0 updates, stops after release, and does NOT cross auth domains", async () => {
    let agents = [makeAgent({ id: "asst-1" })];
    const host = createRealisticHost({
      trustedServerId: "host-real-a",
      listAgents: async () => ({ entries: agents.map((agent) => ({ agent })), pageInfo: { hasMore: false, nextCursor: null } }),
      listWorkspaces: async () => ({ entries: [makeWorkspace({ id: "ws-main" })], pageInfo: { hasMore: false, nextCursor: null } }),
    });
    const dispose = contribute(host.server);
    try {
      await flush();
      const bind = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-1",
      });
      assert.equal(bind.state.identity.status, "bound");

      // Open subscription in valid bound domain (0 todos)
      const sub = host.openSubscription("yuguang.summary-stream", { assistantId: "asst-1" });
      await flush();
      assert.equal(sub.isClosed(), false, "subscription must stay open after initial frame");
      assert.equal(sub.settledBeforeAbort(), false);
      assert.equal(sub.events.length, 1);
      assert.equal(sub.events[0].counts.waitingDecision, 0);

      // 0 -> 1 waiting_decision via real permission hook + snapshot
      agents = [
        makeAgent({
          id: "asst-1",
          requiresAttention: true,
          attentionReason: "permission",
          pendingPermissions: [{ id: "perm-1", provider: "hermes", name: "exec", kind: "tool", title: "审批 A" }],
        }),
      ];
      await host.triggerHook("agent.permission.before", {
        agent: { id: "asst-1", workspaceId: "ws-main", parentAgentId: null, provider: "hermes", cwd: "/isolated/personal", title: "asst-1", background: false, metadata: {} },
        request: { id: "perm-1", provider: "hermes", name: "exec", kind: "tool", title: "审批 A" },
      });
      await flush();
      assert.equal(sub.isClosed(), false);
      assert.equal(sub.events.length >= 2, true, "must receive update 0->1 without re-polling");
      assert.equal(sub.events[sub.events.length - 1].counts.waitingDecision, 1);

      // 1 -> 0 resolved via permission.after
      agents = [makeAgent({ id: "asst-1" })];
      await host.triggerHook("agent.permission.after", {
        agent: { id: "asst-1", workspaceId: "ws-main", parentAgentId: null, provider: "hermes", cwd: "/isolated/personal", title: "asst-1", background: false, metadata: {} },
        requestId: "perm-1",
        resolution: { behavior: "deny" },
      });
      await flush();
      assert.equal(sub.events[sub.events.length - 1].counts.waitingDecision, 0);

      // Cancel -> zero further pushes
      const countAtCancel = sub.events.length;
      sub.release();
      agents = [
        makeAgent({
          id: "asst-1",
          requiresAttention: true,
          attentionReason: "permission",
          pendingPermissions: [{ id: "perm-2", provider: "hermes", name: "exec", kind: "tool", title: "审批 B" }],
        }),
      ];
      await host.triggerHook("agent.permission.before", {
        agent: { id: "asst-1", workspaceId: "ws-main", parentAgentId: null, provider: "hermes", cwd: "/isolated/personal", title: "asst-1", background: false, metadata: {} },
        request: { id: "perm-2", provider: "hermes", name: "exec", kind: "tool", title: "审批 B" },
      });
      await flush();
      assert.equal(sub.events.length, countAtCancel);
      assert.equal(sub.postCloseEvents.length, 0);

      // Cross-auth-domain guard: open new sub in domain A, then revoke & rebind -> old sub MUST close and NEVER receive new domain data
      const subDomainA = host.openSubscription("yuguang.summary-stream", { assistantId: "asst-1" });
      await flush();
      assert.equal(subDomainA.isClosed(), false);
      await host.invokeRpc("yuguang.revoke-authorization", { reason: "switch" });
      await flush();
      assert.equal(subDomainA.isClosed(), true, "old subscription must terminate when authorization changes");
      const countAfterClose = subDomainA.events.length;

      // Re-bind and emit new event -> old subDomainA must NOT receive it
      await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-1",
      });
      await flush();
      assert.equal(subDomainA.events.length, countAfterClose);
    } finally {
      await dispose();
    }
  });

  it("S02/QA-08 + S03 + F04: rejects tool on invalid binding, invalidates on role drift, and blocks old tool instance across same-ID rebind", async () => {
    let asstLabels: Record<string, string> = {};
    let asstProvider = "hermes/default";
    const leadAgent = makeAgent({ id: "lead-1", labels: { "paseo.session-role": "main" } });
    const host = createRealisticHost({
      trustedServerId: "host-real-a",
      listAgents: async () => ({
        entries: [
          { agent: makeAgent({ id: "asst-1", labels: asstLabels, provider: asstProvider }) },
          { agent: leadAgent },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      listWorkspaces: async () => ({ entries: [makeWorkspace({ id: "ws-main" })], pageInfo: { hasMore: false, nextCursor: null } }),
    });
    const dispose = contribute(host.server);
    try {
      await flush();
      // S02/QA-08: explicit binding to project lead -> invalid_binding AND NO tool attached
      const badBind = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "lead-1",
      });
      assert.equal(badBind.state.identity.status, "invalid_binding");
      const leadOpen = (await host.triggerHook("agent.open.before", {
        request: {
          agentId: "lead-1",
          workspaceId: "ws-main",
          provider: "hermes/default",
          cwd: "/isolated/personal",
          reason: "resume",
          purpose: "interactive",
          title: "lead-1",
          background: false,
          labels: { "paseo.session-role": "main" },
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      })) as { tools?: AgentToolDefinition[] } | undefined;
      assert.equal(leadOpen, undefined, "S02: must NOT attach tool to invalid_binding session");

      // Valid bind to asst-1 -> mounts tool (positive control)
      const okBind = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-1",
      });
      assert.equal(okBind.state.identity.status, "bound");
      const openA = (await host.triggerHook("agent.open.before", {
        request: {
          agentId: "asst-1",
          workspaceId: "ws-main",
          provider: "hermes/default",
          cwd: "/isolated/personal",
          reason: "resume",
          purpose: "interactive",
          title: "asst-1",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      })) as { tools: AgentToolDefinition[] } | undefined;
      assert.ok(openA?.tools?.length === 1);
      const oldToolFromGenA = openA.tools[0]!;

      // S03: host mutates session role to main lead -> next query MUST fail-closed invalid_binding immediately!
      asstLabels = { "paseo.session-role": "main" };
      const afterRoleDrift = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(afterRoleDrift.availability, "invalid_binding", "S03: role drift must invalidate identity immediately");
      assert.equal(afterRoleDrift.trustworthyZero, false);

      // Restore role, revoke, switch trusted userScope to user-b, and rebind SAME assistantId "asst-1"
      asstLabels = {};
      await host.invokeRpc("yuguang.revoke-authorization", { reason: "switch-user" });
      await host.pushSettings({ enabled: true, userScope: "user-b", defaultEngineId: "hermes-acp", staleTtlMs: 60_000 }, "rev-2");
      const bindB = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-b",
        assistantId: "asst-1",
      });
      assert.equal(bindB.state.identity.status, "bound");

      // F04: old tool reference from Gen A / user-a MUST be rejected under Gen B / user-b!
      const oldToolRes = await oldToolFromGenA.execute(
        {},
        {
          agent: { id: "asst-1", workspaceId: "ws-main", parentAgentId: null, provider: "hermes/default", cwd: "/isolated/personal", title: "asst-1", background: false, metadata: {} },
          paseo: host.paseo as never,
          signal: new AbortController().signal,
        },
      );
      const structured = oldToolRes.structuredContent as { availability?: string; trustworthyZero?: boolean; scope?: unknown } | undefined;
      assert.equal(
        oldToolRes.isError === true || structured?.availability === "unauthorized",
        true,
        `F04: old tool from Gen A must be rejected after same-ID rebind to user-b, got: ${JSON.stringify(oldToolRes)}`,
      );
      assert.equal(structured?.scope ?? null, null);
    } finally {
      await dispose();
    }
  });

  it("S04 + S05 + S06: cold-start rebind race, rebind-during-revoke crash guard, and zero host reads after revoke/disable", async () => {
    let gate: ReturnType<typeof createDeferred<{ entries: Array<{ agent: MockAgent }>; pageInfo: { hasMore: boolean; nextCursor: null } }>> | null = null;
    const asstA = makeAgent({ id: "asst-a" });
    const asstB = makeAgent({
      id: "asst-b",
      requiresAttention: true,
      attentionReason: "permission",
      pendingPermissions: [{ id: "p-b", provider: "hermes", name: "exec", kind: "tool", title: "用户B机密审批" }],
    });
    const host = createRealisticHost({
      trustedServerId: "host-real-a",
      listAgents: async () => {
        if (gate) return await gate.promise;
        return { entries: [{ agent: asstA }, { agent: asstB }], pageInfo: { hasMore: false, nextCursor: null } };
      },
      listWorkspaces: async () => ({ entries: [makeWorkspace({ id: "ws-main" })], pageInfo: { hasMore: false, nextCursor: null } }),
    });
    const dispose = contribute(host.server);
    try {
      await flush();
      // S06: disabled sync-host-sessions must do ZERO host reads!
      const disabledSync = await host.invokeRpc("yuguang.sync-host-sessions", {});
      assert.equal(disabledSync.syncedAgentCount, 0);
      assert.equal(disabledSync.projection.availability, "disabled");
      assert.equal(host.stats.agentsCalls, 0, "S06: disabled sync must perform 0 host reads");

      // S04: Cold-start read for user-a interleaved with rebind to user-b
      gate = createDeferred();
      const bindAPromise = host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-a",
      });
      await flush();
      // Start query in user-a while cache is still empty (cold-start read!)
      const queryAPromise = host.invokeRpc("yuguang.query-matters", { userScope: "user-a" });
      await flush();
      // While cold-start read is in flight, switch trusted settings to user-b and rebind to asst-b
      const savedGate = gate;
      gate = null;
      await host.pushSettings({ enabled: true, userScope: "user-b", defaultEngineId: "hermes-acp", staleTtlMs: 60_000 }, "rev-b");
      await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-b",
        assistantId: "asst-b",
      });
      // Release old gate
      savedGate.resolve({ entries: [{ agent: asstA }, { agent: asstB }], pageInfo: { hasMore: false, nextCursor: null } });
      await bindAPromise;
      const queryARes = await queryAPromise;
      assert.equal(JSON.stringify(queryARes).includes("用户B机密审批"), false, "S04: old request for user-a must NOT receive user-b data");
      assert.equal(queryARes.counts.todoTotal, 0);
      assert.equal(queryARes.trustworthyZero, false);

      // S05: Rebind A->B interleaved with revoke -> must NOT throw TypeError or restore binding!
      gate = createDeferred();
      const rebindPromise = host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-b",
        assistantId: "asst-a",
      });
      await flush();
      const revRes = await host.invokeRpc("yuguang.revoke-authorization", { reason: "mid-rebind-revoke" });
      assert.equal(revRes.revoked, true);
      const rebindGate = gate;
      gate = null;
      rebindGate.resolve({ entries: [{ agent: asstA }, { agent: asstB }], pageInfo: { hasMore: false, nextCursor: null } });
      const rebindRes = await rebindPromise;
      assert.equal(rebindRes.state.enabled, false, "S05: revoked mid-rebind must stay disabled and never throw");

      // S06 after revoke: sync-host-sessions & get-state must do 0 host reads and stay unbound
      const callsBefore = host.stats.agentsCalls;
      const syncAfterRevoke = await host.invokeRpc("yuguang.sync-host-sessions", {});
      const stateAfterRevoke = await host.invokeRpc("yuguang.get-state", {});
      assert.equal(host.stats.agentsCalls, callsBefore, "S06: sync after revoke must perform 0 host reads");
      assert.equal(syncAfterRevoke.syncedAgentCount, 0);
      assert.equal(stateAfterRevoke.identity.status, "unbound");
    } finally {
      await dispose();
    }
  });

  it("F01 + F02 + F03 + F05 + QA-07: open-then-bind without fake hook, trusted host/user rejection, foreign primary rejection, bot workspaceDirectory, and restart after revoke", async () => {
    const foreignPrimary = makeAgent({
      id: "foreign-primary",
      labels: { "paseo.assistant-role": "primary", "paseo.assistant-owner": "other-plugin" },
    });
    const ownerlessPrimary = makeAgent({
      id: "ownerless-primary",
      metadata: { "paseo.persistentPrimary": true },
    });
    const soleValidPrimary = makeAgent({
      id: "sole-valid-primary",
      labels: { "paseo.assistant-role": "primary", "paseo.assistant-owner": "personal-assistant" },
    });
    const botAgent = makeAgent({ id: "bot-1", workspaceId: "ws-bot", cwd: "/isolated/shared" });

    let currentAgents = [foreignPrimary, ownerlessPrimary];
    const host = createRealisticHost({
      trustedServerId: "host-real-a",
      initialSettings: { enabled: true, userScope: "user-a" },
      listAgents: async () => ({
        entries: currentAgents.map((agent) => ({ agent })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      listWorkspaces: async () => ({
        entries: [
          makeWorkspace({ id: "ws-main" }),
          makeWorkspace({ id: "ws-bot", workspaceDirectory: "/isolated/paseo-bots/daily" }),
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    });
    const dispose1 = contribute(host.server);
    try {
      await flush();
      // F03: foreign owner primary & ownerless persistentPrimary must NOT be auto-claimed
      const qF03 = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(qF03.availability, "unbound", "F03: must reject foreign-owner and ownerless primary signals");

      // F02: binding with forged hostId="host-b" on trusted host "host-real-a" MUST be rejected!
      currentAgents = [soleValidPrimary, botAgent];
      const forgedHostBind = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-forged-b",
        userScope: "user-a",
        assistantId: "sole-valid-primary",
      });
      assert.equal(forgedHostBind.state.identity.status, "host_mismatch", "F02: forged hostId must be rejected");
      assert.equal(forgedHostBind.state.hostId, "host-real-a");

      // F02: binding with forged userScope="user-forged" MUST be rejected!
      const forgedUserBind = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-forged",
        assistantId: "sole-valid-primary",
      });
      assert.equal(forgedUserBind.state.identity.status, "invalid_binding", "F02: forged userScope must be rejected");

      // QA-07: Bot identified via locked SDK workspaceDirectory="/isolated/paseo-bots/daily" MUST be rejected
      const botBind = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "bot-1",
      });
      assert.equal(botBind.state.identity.status, "invalid_binding", "QA-07: workspaceDirectory /paseo-bots/ must be rejected");

      // F01: open session BEFORE binding -> then bind -> query immediately works WITHOUT fake open hook & reports pending_reopen honestly
      await host.triggerHook("agent.open.before", {
        request: {
          agentId: "sole-valid-primary",
          workspaceId: "ws-main",
          provider: "hermes/default",
          cwd: "/isolated/personal",
          reason: "create",
          purpose: "interactive",
          title: "sole-valid-primary",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      });
      const openThenBind = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "sole-valid-primary",
      });
      assert.equal(openThenBind.state.identity.status, "bound");
      assert.equal(
        openThenBind.state.toolAttachmentStatus,
        "pending_reopen",
        "F01: must honestly detect already-opened session needs natural reopen rather than faking hook or interrupting turn",
      );
      const qImmediate = await host.invokeRpc("yuguang.query-matters", { assistantId: "sole-valid-primary" });
      assert.equal(qImmediate.availability, "empty");
      assert.equal(qImmediate.trustworthyZero, true);

      // F05: revoke -> restart plugin with SAME host settings (enabled: true) -> must NOT auto-restore read authorization!
      await host.invokeRpc("yuguang.revoke-authorization", { reason: "user-revoke" });
    } finally {
      await dispose1();
    }

    // Simulate plugin restart with IDENTICAL host settings (enabled: true, rev-1) and soleValidPrimary present
    const dispose2 = contribute(host.server);
    try {
      await flush();
      const afterRestartQuery = await host.invokeRpc("yuguang.query-matters", {});
      assert.notEqual(
        afterRestartQuery.availability,
        "empty",
        "F05: restart with same host settings after revoke must NOT auto-restore active read authorization",
      );
      assert.notEqual(afterRestartQuery.availability, "ready");
      assert.equal(afterRestartQuery.trustworthyZero, false);
    } finally {
      await dispose2();
    }
  });

  it("F02 (missing trust): refuses binding fail-closed when hosts.list() is unavailable", async () => {
    const host = createRealisticHost({
      omitHostsApi: true,
      listAgents: async () => ({ entries: [{ agent: makeAgent({ id: "asst-1" }) }], pageInfo: { hasMore: false, nextCursor: null } }),
      listWorkspaces: async () => ({ entries: [makeWorkspace({ id: "ws-main" })], pageInfo: { hasMore: false, nextCursor: null } }),
    });
    const dispose = contribute(host.server);
    try {
      await flush();
      const res = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "self-claimed-host",
        userScope: "user-a",
        assistantId: "asst-1",
      });
      assert.notEqual(res.state.identity.status, "bound", "F02: missing trusted host identity must refuse binding");
    } finally {
      await dispose();
    }
  });
});
