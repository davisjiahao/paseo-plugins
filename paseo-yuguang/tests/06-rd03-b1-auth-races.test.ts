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

function createB1Host(opts: {
  trustedServerId?: string;
  initialSettings?: Record<string, unknown>;
  settingsReadImpl?: () => Promise<PluginSettingsState<never>>;
  hostsListImpl?: () => Promise<{ self: { serverId: string; label: string }; hosts: unknown[] }>;
  listAgents: () => Promise<{
    entries: Array<{ agent: MockAgent }>;
    pageInfo: { hasMore: boolean; nextCursor: string | null };
  }>;
  listWorkspaces?: () => Promise<{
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
    revision: "rev-1",
    values: {
      enabled: false,
      userScope: "user-a",
      defaultEngineId: "hermes-acp",
      staleTtlMs: 30 * 60 * 1000,
      ...(opts.initialSettings ?? {}),
    },
  } as unknown as PluginSettingsState<never>;

  const stats = {
    hostsCalls: 0,
    agentsCalls: 0,
    workspacesCalls: 0,
  };

  const resetStats = () => {
    stats.hostsCalls = 0;
    stats.agentsCalls = 0;
    stats.workspacesCalls = 0;
  };

  const paseo = {
    hosts: {
      list: async () => {
        stats.hostsCalls += 1;
        if (opts.hostsListImpl) {
          return await opts.hostsListImpl();
        }
        return {
          self: { serverId: opts.trustedServerId ?? "host-real-a", label: "Trusted Host A" },
          hosts: [],
        };
      },
    },
    agents: {
      list: async () => {
        stats.agentsCalls += 1;
        return await opts.listAgents();
      },
    },
    workspaces: {
      list: async () => {
        stats.workspacesCalls += 1;
        if (opts.listWorkspaces) return await opts.listWorkspaces();
        return { entries: [makeWorkspace({ id: "ws-main" })], pageInfo: { hasMore: false, nextCursor: null } };
      },
    },
  };

  const server = {
    registerSettings: () => ({
      read: async () => {
        if (opts.settingsReadImpl) {
          return await opts.settingsReadImpl();
        }
        return settingsState;
      },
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

  const pushSettings = async (values: Record<string, unknown>, revision: string, status: "ready" | "invalid" = "ready") => {
    settingsState = { status, revision, values } as unknown as PluginSettingsState<never>;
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
      void (ret as Promise<void>).then(close, close);
    }

    return {
      events,
      postCloseEvents,
      isClosed: () => closed,
      release: () => close(),
    };
  };

  return { server, paseo, stats, resetStats, invokeRpc, triggerHook, pushSettings, openSubscription };
}

describe("RD03-B1: Auth Gates, Races, Settings Init & Settings Engine Switch (R02/R03/R04/R11/R12)", () => {
  it("R02 (S04): sync-host-sessions blocked in first hosts.list() MUST NOT read or return newly bound user B projection/counts", async () => {
    let blockNextHostsList: ReturnType<typeof createDeferred<{ self: { serverId: string; label: string }; hosts: unknown[] }>> | null = null;
    const asstA = makeAgent({ id: "asst-a" });
    const asstB = makeAgent({
      id: "asst-b",
      requiresAttention: true,
      attentionReason: "permission",
      pendingPermissions: [{ id: "perm-b-secret", provider: "hermes", name: "exec", kind: "tool", title: "用户B机密审批" }],
    });

    const host = createB1Host({
      hostsListImpl: async () => {
        if (blockNextHostsList) {
          const gate = blockNextHostsList;
          blockNextHostsList = null;
          return await gate.promise;
        }
        return { self: { serverId: "host-real-a", label: "Host A" }, hosts: [] };
      },
      listAgents: async () => ({
        entries: [{ agent: asstA }, { agent: asstB }],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    });

    const dispose = contribute(host.server);
    try {
      await flush();
      const bindA = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-a",
      });
      assert.equal(bindA.state.identity.status, "bound");

      // Block user A's sync-host-sessions at the very first hosts.list() await
      const gateA = createDeferred<{ self: { serverId: string; label: string }; hosts: unknown[] }>();
      blockNextHostsList = gateA;
      const syncAPromise = host.invokeRpc("yuguang.sync-host-sessions", {});
      await flush();

      // Switch host settings to user-b and bind asst-b while A is still blocked on hosts.list()
      await host.pushSettings(
        { enabled: true, userScope: "user-b", defaultEngineId: "hermes-acp", staleTtlMs: 300_000 },
        "rev-b",
      );
      const bindB = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-b",
        assistantId: "asst-b",
      });
      assert.equal(bindB.state.identity.status, "bound");

      // Release A's blocked hosts.list()
      gateA.resolve({ self: { serverId: "host-real-a", label: "Host A" }, hosts: [] });
      const syncARes = await syncAPromise;

      assert.equal(
        JSON.stringify(syncARes).includes("用户B机密审批"),
        false,
        "R02: stale sync-host-sessions for A must never return user B matters",
      );
      assert.equal(syncARes.syncedAgentCount, 0, "R02: stale sync-host-sessions must not leak B's agent count");
      assert.equal(syncARes.syncedWorkspaceCount, 0, "R02: stale sync-host-sessions must not leak B's workspace count");
      assert.equal(syncARes.projection.counts.todoTotal, 0);
      assert.equal(syncARes.projection.trustworthyZero, false);
      assert.ok(
        syncARes.projection.availability === "unauthorized" || syncARes.projection.availability === "disabled",
        `R02: expected stale sync projection closed, got ${syncARes.projection.availability}`,
      );

      // Positive control: fresh sync for user B succeeds and reuses single hosts.list() call
      host.resetStats();
      const syncBRes = await host.invokeRpc("yuguang.sync-host-sessions", {});
      assert.equal(syncBRes.syncedAgentCount, 2);
      assert.equal(syncBRes.syncedWorkspaceCount, 1);
      assert.equal(syncBRes.projection.counts.waitingDecision, 1);
      assert.equal(host.stats.hostsCalls, 1, "R02: sync-host-sessions should reuse single trusted hosts.list() call");
    } finally {
      await dispose();
    }
  });

  it("R03 (S05): revoke-authorization MUST NOT be overwritten by an earlier configure-binding paused in hosts.list()", async () => {
    let blockNextHostsList: ReturnType<typeof createDeferred<{ self: { serverId: string; label: string }; hosts: unknown[] }>> | null = null;
    const asstA = makeAgent({ id: "asst-a" });
    const asstB = makeAgent({ id: "asst-b" });

    const host = createB1Host({
      hostsListImpl: async () => {
        if (blockNextHostsList) {
          const gate = blockNextHostsList;
          blockNextHostsList = null;
          return await gate.promise;
        }
        return { self: { serverId: "host-real-a", label: "Host A" }, hosts: [] };
      },
      listAgents: async () => ({
        entries: [{ agent: asstA }, { agent: asstB }],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    });

    const dispose = contribute(host.server);
    try {
      await flush();
      const bindA = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-a",
      });
      assert.equal(bindA.state.identity.status, "bound");

      // Start rebinding to B, paused in hosts.list()
      const gateB = createDeferred<{ self: { serverId: string; label: string }; hosts: unknown[] }>();
      blockNextHostsList = gateB;
      const rebindBPromise = host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-b",
      });
      await flush();

      // Revoke authorization while rebind B is paused in hosts.list()
      const revokeRes = await host.invokeRpc("yuguang.revoke-authorization", { reason: "revoke-during-hosts-list" });
      assert.equal(revokeRes.revoked, true);
      assert.equal(revokeRes.state.enabled, false);
      assert.equal(revokeRes.state.identity.status, "unbound");

      // Release B's hosts.list() and ensure revoke stays effective with zero post-revoke directory reads
      host.resetStats();
      gateB.resolve({ self: { serverId: "host-real-a", label: "Host A" }, hosts: [] });
      const rebindBRes = await rebindBPromise;

      assert.equal(rebindBRes.state.enabled, false, "R03: earlier binding must NOT resurrect enabled=true after revoke");
      assert.equal(rebindBRes.state.identity.status, "unbound", "R03: earlier binding must NOT overwrite revoke");
      assert.equal(rebindBRes.state.identity.scope, null);
      assert.equal(host.stats.agentsCalls, 0, "R03: aborted binding must not call agents.list after revoke");
      assert.equal(host.stats.workspacesCalls, 0, "R03: aborted binding must not call workspaces.list after revoke");

      const stateAfter = await host.invokeRpc("yuguang.get-state", {});
      assert.equal(stateAfter.enabled, false);
      assert.equal(stateAfter.identity.status, "unbound");

      // Positive control: a brand-new binding after revoke succeeds
      const freshBind = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-b",
      });
      assert.equal(freshBind.state.enabled, true);
      assert.equal(freshBind.state.identity.status, "bound");
      assert.equal(freshBind.state.identity.scope?.assistantId, "asst-b");
    } finally {
      await dispose();
    }
  });

  it("R04 (S06, F05): cold restart after revoke performs ZERO host reads (hosts/agents/workspaces=0) and editing staleTtlMs does NOT re-authorize", async () => {
    const soleValidPrimary = makeAgent({
      id: "sole-valid-primary",
      labels: { "paseo.assistant-role": "primary", "paseo.assistant-owner": "personal-assistant" },
    });

    const host = createB1Host({
      initialSettings: { enabled: true, userScope: "user-a", staleTtlMs: 300_000 },
      listAgents: async () => ({
        entries: [{ agent: soleValidPrimary }],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    });

    // Cycle 1: bind -> revoke (while persisted host settings STILL have enabled=true) -> shutdown
    const dispose1 = contribute(host.server);
    try {
      await flush();
      const bind1 = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "sole-valid-primary",
      });
      assert.equal(bind1.state.identity.status, "bound");
      await host.invokeRpc("yuguang.revoke-authorization", { reason: "pre-restart-revoke" });
    } finally {
      await dispose1();
    }

    // Cycle 2: cold restart with SAME persisted settings (enabled: true)
    host.resetStats();
    const dispose2 = contribute(host.server);
    try {
      await flush();

      const coldSync = await host.invokeRpc("yuguang.sync-host-sessions", {});
      const coldQuery = await host.invokeRpc("yuguang.query-matters", {});
      const coldSummary = await host.invokeRpc("yuguang.get-readonly-summary", {});
      const coldSources = await host.invokeRpc("yuguang.list-sources", {});

      assert.equal(host.stats.hostsCalls, 0, "R04: cold restart before re-auth must make 0 hosts.list calls");
      assert.equal(host.stats.agentsCalls, 0, "R04: cold restart before re-auth must make 0 agents.list calls");
      assert.equal(host.stats.workspacesCalls, 0, "R04: cold restart before re-auth must make 0 workspaces.list calls");
      assert.equal(coldSync.syncedAgentCount, 0);
      assert.equal(coldSync.syncedWorkspaceCount, 0);
      assert.equal(coldQuery.trustworthyZero, false);
      assert.equal(coldSummary.trustworthyZero, false);
      assert.ok(coldSources.sources.every((s: any) => s.status !== "ready" && s.status !== "empty"));

      // Ordinary parameter change (staleTtlMs only, enabled stays true) MUST NOT restore runtime read authorization!
      await host.pushSettings(
        { enabled: true, userScope: "user-a", defaultEngineId: "hermes-acp", staleTtlMs: 60_000 },
        "rev-ttl-only",
      );
      const afterTtlSync = await host.invokeRpc("yuguang.sync-host-sessions", {});
      const afterTtlQuery = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(host.stats.hostsCalls, 0, "R04: editing staleTtlMs with enabled=true must NOT trigger hosts.list");
      assert.equal(host.stats.agentsCalls, 0, "R04: editing staleTtlMs with enabled=true must NOT trigger agents.list");
      assert.equal(host.stats.workspacesCalls, 0, "R04: editing staleTtlMs with enabled=true must NOT trigger workspaces.list");
      assert.equal(afterTtlSync.syncedAgentCount, 0);
      assert.equal(afterTtlQuery.trustworthyZero, false);

      // Positive control: genuine enabled false -> true transition explicitly re-authorizes
      await host.pushSettings(
        { enabled: false, userScope: "user-a", defaultEngineId: "hermes-acp", staleTtlMs: 60_000 },
        "rev-disable",
      );
      const disabledState = await host.invokeRpc("yuguang.get-state", {});
      assert.equal(disabledState.enabled, false);
      await host.pushSettings(
        { enabled: true, userScope: "user-a", defaultEngineId: "hermes-acp", staleTtlMs: 60_000 },
        "rev-reenable",
      );
      const reenabledState = await host.invokeRpc("yuguang.get-state", {});
      assert.equal(reenabledState.enabled, true, "R04 positive control: explicit false->true re-enables runtime auth");
      const reenabledQuery = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(reenabledQuery.availability, "empty");
      assert.equal(reenabledQuery.trustworthyZero, true);
      assert.equal(host.stats.hostsCalls > 0, true);
    } finally {
      await dispose2();
    }
  });

  it("R11 (F02): binding and reads fail-closed without falling back to 'default' when initial settings.read() is pending, rejected, or invalid", async () => {
    const asst = makeAgent({ id: "asst-1" });

    // Case A: initial settings.read() is blocked (pending) -> must NOT deadlock, must NOT bind as "default", 0 host reads
    const settingsGate = createDeferred<PluginSettingsState<never>>();
    const hostPending = createB1Host({
      settingsReadImpl: () => settingsGate.promise,
      listAgents: async () => ({ entries: [{ agent: asst }], pageInfo: { hasMore: false, nextCursor: null } }),
    });
    const disposePending = contribute(hostPending.server);
    try {
      const bindWhilePending = await hostPending.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        assistantId: "asst-1",
      });
      assert.notEqual(
        bindWhilePending.state.identity.status,
        "bound",
        "R11: pending settings.read() must refuse binding (never fall back to default userScope)",
      );
      assert.equal(bindWhilePending.state.identity.scope, null);
      assert.equal(hostPending.stats.hostsCalls, 0, "R11: pending settings must perform 0 hosts.list calls");
      assert.equal(hostPending.stats.agentsCalls, 0, "R11: pending settings must perform 0 agents.list calls");
      assert.equal(hostPending.stats.workspacesCalls, 0, "R11: pending settings must perform 0 workspaces.list calls");

      const queryWhilePending = await hostPending.invokeRpc("yuguang.query-matters", {});
      const syncWhilePending = await hostPending.invokeRpc("yuguang.sync-host-sessions", {});
      assert.equal(queryWhilePending.trustworthyZero, false);
      assert.equal(syncWhilePending.syncedAgentCount, 0);
      assert.equal(hostPending.stats.hostsCalls, 0);
      assert.equal(hostPending.stats.agentsCalls, 0);
      assert.equal(hostPending.stats.workspacesCalls, 0);

      // Positive control: once settings.read() finally resolves with real userScope, binding succeeds with real userScope!
      settingsGate.resolve({
        status: "ready",
        revision: "rev-ready",
        values: {
          enabled: false,
          userScope: "user-trusted-real",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 300_000,
        },
      } as unknown as PluginSettingsState<never>);
      await flush();

      const bindAfterReady = await hostPending.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        assistantId: "asst-1",
      });
      assert.equal(bindAfterReady.state.identity.status, "bound");
      assert.equal(bindAfterReady.state.identity.scope?.userScope, "user-trusted-real");
    } finally {
      await disposePending();
    }

    // Case B: initial settings.read() throws/rejects -> must NOT ignore failure or fall back to "default"
    const hostReject = createB1Host({
      settingsReadImpl: async () => {
        throw new Error("corrupt host settings");
      },
      listAgents: async () => ({ entries: [{ agent: asst }], pageInfo: { hasMore: false, nextCursor: null } }),
    });
    const disposeReject = contribute(hostReject.server);
    try {
      await flush();
      const bindRejected = await hostReject.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        assistantId: "asst-1",
      });
      assert.notEqual(bindRejected.state.identity.status, "bound", "R11: rejected settings.read() must refuse binding");
      assert.equal(bindRejected.state.identity.scope, null);
      assert.equal(hostReject.stats.hostsCalls, 0);
      assert.equal(hostReject.stats.agentsCalls, 0);
      assert.equal(hostReject.stats.workspacesCalls, 0);
    } finally {
      await disposeReject();
    }

    // Case C: initial settings.read() resolves to non-ready ("invalid") status -> must refuse binding
    const hostInvalid = createB1Host({
      settingsReadImpl: async () =>
        ({
          status: "invalid",
          revision: "rev-bad",
          values: {},
        }) as unknown as PluginSettingsState<never>,
      listAgents: async () => ({ entries: [{ agent: asst }], pageInfo: { hasMore: false, nextCursor: null } }),
    });
    const disposeInvalid = contribute(hostInvalid.server);
    try {
      await flush();
      const bindInvalid = await hostInvalid.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        assistantId: "asst-1",
      });
      assert.notEqual(bindInvalid.state.identity.status, "bound", "R11: invalid settings state must refuse binding");
      assert.equal(bindInvalid.state.identity.scope, null);
      assert.equal(hostInvalid.stats.hostsCalls, 0);
      assert.equal(hostInvalid.stats.agentsCalls, 0);
      assert.equal(hostInvalid.stats.workspacesCalls, 0);
    } finally {
      await disposeInvalid();
    }
  });

  it("R12 (F04): switching default engine via host settings (A->B->A) bumps authGeneration and permanently invalidates old tools & subscriptions", async () => {
    const engineB = {
      engineId: "hermes-compat-b",
      displayName: "Hermes Compat Engine B",
      protocol: "acp" as const,
      providerPrefixes: ["hermes"],
      isDefaultSelfUse: false,
    };
    const asst = makeAgent({ id: "asst-1", provider: "hermes/default" });
    const host = createB1Host({
      initialSettings: {
        enabled: false,
        userScope: "user-a",
        defaultEngineId: "hermes-acp",
        staleTtlMs: 300_000,
        engines: [engineB],
      },
      listAgents: async () => ({ entries: [{ agent: asst }], pageInfo: { hasMore: false, nextCursor: null } }),
    });

    const dispose = contribute(host.server);
    try {
      await flush();
      const bindA = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-1",
        engineId: "hermes-acp",
        provider: "hermes/default",
      });
      assert.equal(bindA.state.identity.status, "bound");
      assert.equal(bindA.state.activeEngineId, "hermes-acp");
      const genA = bindA.state.authGeneration;

      // Mount tool & open subscription under Engine A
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
      const oldToolA = openA.tools[0]!;

      const oldSubA = host.openSubscription("yuguang.summary-stream", { assistantId: "asst-1" });
      await flush();
      assert.equal(oldSubA.isClosed(), false);
      assert.equal(oldSubA.events.length, 1);

      const execOldTool = () =>
        oldToolA.execute(
          {},
          {
            agent: {
              id: "asst-1",
              workspaceId: "ws-main",
              parentAgentId: null,
              provider: "hermes/default",
              cwd: "/isolated/personal",
              title: "asst-1",
              background: false,
              metadata: {},
            },
            paseo: host.paseo as never,
            signal: new AbortController().signal,
          },
        );

      // Positive control before switch: oldToolA works under Gen A
      const beforeSwitchToolRes = await execOldTool();
      assert.notEqual(beforeSwitchToolRes.isError, true);

      // Step 1: Switch default engine via host settings A -> B
      await host.pushSettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-compat-b",
          staleTtlMs: 300_000,
          engines: [engineB],
        },
        "rev-eng-b",
      );
      await flush();

      const stateB = await host.invokeRpc("yuguang.get-state", {});
      assert.equal(stateB.activeEngineId, "hermes-compat-b");
      assert.equal(stateB.authGeneration > genA, true, "R12: switching engine A->B via settings must bump authGeneration");
      assert.equal(oldSubA.isClosed(), true, "R12: old subscription from engine A must close on A->B switch");
      const subEventsAtClose = oldSubA.events.length;

      const toolOnB = await execOldTool();
      assert.equal(toolOnB.isError, true, "R12: old tool from engine A must fail on engine B");

      // Step 2: Switch default engine via host settings BACK B -> A
      await host.pushSettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 300_000,
          engines: [engineB],
        },
        "rev-eng-a-again",
      );
      await flush();

      const stateBackA = await host.invokeRpc("yuguang.get-state", {});
      assert.equal(stateBackA.activeEngineId, "hermes-acp");
      assert.equal(
        stateBackA.authGeneration > stateB.authGeneration,
        true,
        "R12: switching engine B->A via settings must bump authGeneration again",
      );
      assert.equal(oldSubA.isClosed(), true, "R12: old subscription must stay closed after B->A");
      assert.equal(oldSubA.events.length, subEventsAtClose, "R12: old subscription must not receive events after B->A");

      // CRITICAL: oldToolA MUST remain permanently invalidated even after returning to Engine A!
      const toolBackOnA = await execOldTool();
      const structuredBackA = toolBackOnA.structuredContent as { availability?: string; scope?: unknown } | undefined;
      assert.equal(toolBackOnA.isError, true, "R12: old tool from Gen A must NOT resurrect after A->B->A");
      assert.equal(structuredBackA?.availability, "unauthorized");
      assert.equal(structuredBackA?.scope ?? null, null);

      // Positive control: newly mounted tool & new subscription work under the new generation
      const openA2 = (await host.triggerHook("agent.open.before", {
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
      assert.ok(openA2?.tools?.length === 1);
      const freshToolRes = await openA2.tools[0]!.execute(
        {},
        {
          agent: {
            id: "asst-1",
            workspaceId: "ws-main",
            parentAgentId: null,
            provider: "hermes/default",
            cwd: "/isolated/personal",
            title: "asst-1",
            background: false,
            metadata: {},
          },
          paseo: host.paseo as never,
          signal: new AbortController().signal,
        },
      );
      assert.notEqual(freshToolRes.isError, true);

      const newSub = host.openSubscription("yuguang.summary-stream", { assistantId: "asst-1" });
      await flush();
      assert.equal(newSub.isClosed(), false);
      assert.equal(newSub.events.length >= 1, true);
      newSub.release();
    } finally {
      await dispose();
    }
  });
});
