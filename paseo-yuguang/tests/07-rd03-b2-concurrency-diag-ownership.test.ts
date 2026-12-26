import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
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

function createB2Host(opts: {
  trustedServerId?: string;
  initialSettings?: Record<string, unknown>;
  hostsListImpl?: () => Promise<{ self: { serverId: string; label: string }; hosts: unknown[] }>;
  listAgents: () => Promise<{
    entries: Array<{ agent: MockAgent }>;
    pageInfo: { hasMore: boolean; nextCursor: string | null };
  }>;
  listWorkspaces?: () => Promise<{
    entries: MockWorkspace[];
    pageInfo: { hasMore: boolean; nextCursor: string | null };
  }>;
  omitWorkspacesList?: boolean;
}) {
  const rpcs = new Map<
    string,
    { contract: PluginRpcContract; handler: (i: unknown, c: { paseo: unknown }) => unknown }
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

  const paseo = {
    hosts: {
      list: async () => {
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
      list: async () => await opts.listAgents(),
    },
    workspaces: opts.omitWorkspacesList
      ? {}
      : {
          list: async () => {
            if (opts.listWorkspaces) return await opts.listWorkspaces();
            return {
              entries: [makeWorkspace({ id: "ws-main" })],
              pageInfo: { hasMore: false, nextCursor: null },
            };
          },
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
      if (!("event" in contract)) {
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

  const pushSettings = async (values: Record<string, unknown>, revision: string) => {
    settingsState = { status: "ready", revision, values } as unknown as PluginSettingsState<never>;
    for (const fn of [...settingsListeners]) {
      await fn(settingsState);
    }
  };

  return { server, paseo, invokeRpc, pushSettings };
}

describe("RD03-B2: Same-Gen Concurrency Guard, Offline Bind Diagnostics & Declared Source Ownership (R01/R06/R09)", () => {
  it("R01 (S03): same-generation slow query A returning old eligible snapshot AFTER fast query B confirmed invalid_binding MUST be dropped without overwriting state", async () => {
    let listCallCount = 0;
    const gateA = createDeferred<{
      entries: Array<{ agent: MockAgent }>;
      pageInfo: { hasMore: boolean; nextCursor: null };
    }>();
    const oldAsst = makeAgent({ id: "assistant-1" });
    const oldChild = makeAgent({
      id: "child-old",
      title: "旧快照待办",
      requiresAttention: true,
      attentionReason: "permission",
      pendingPermissions: [{ id: "p-old", provider: "hermes", name: "bash", kind: "tool", title: "旧快照审批" }],
      labels: { "paseo.parent-agent-id": "assistant-1" },
    });
    const driftedAsst = makeAgent({
      id: "assistant-1",
      labels: { "paseo.session-role": "main" },
    });
    let currentAgents: MockAgent[] = [oldAsst, oldChild];

    const host = createB2Host({
      listAgents: async () => {
        listCallCount += 1;
        // Call 1: configureBinding; Call 2: slow Query A; Call 3: fast Query B (drifted to RD lead)
        if (listCallCount === 2) {
          return await gateA.promise;
        }
        return {
          entries: currentAgents.map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
    });

    const dispose = contribute(host.server);
    try {
      await flush();
      const bind = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "assistant-1",
      });
      assert.equal(bind.state.identity.status, "bound");
      const genBefore = bind.state.authGeneration;
      const lateBefore = bind.state.lateDroppedCount;

      // Start slow Query A (captures initiation seq #A, blocks inside listAgents)
      const queryAPromise = host.invokeRpc("yuguang.query-matters", {});
      await flush();

      // Host drifts assistant-1 to RD main lead; Query B starts later (seq #B > #A) and completes first
      currentAgents = [driftedAsst];
      const resB = await host.invokeRpc("yuguang.query-matters", {});
      const stateAfterB = await host.invokeRpc("yuguang.get-state", {});
      assert.equal(resB.availability, "invalid_binding");
      assert.equal(stateAfterB.identity.status, "invalid_binding");
      assert.equal(stateAfterB.authGeneration, genBefore);

      // Now release slow Query A with OLD eligible snapshot (same authGeneration!)
      gateA.resolve({
        entries: [{ agent: oldAsst }, { agent: oldChild }],
        pageInfo: { hasMore: false, nextCursor: null },
      });
      const resA = await queryAPromise;
      const stateAfterA = await host.invokeRpc("yuguang.get-state", {});

      assert.notEqual(resA.availability, "ready", "R01: late same-gen query A must NOT output ready projection");
      assert.equal(resA.trustworthyZero, false, "R01: late dropped query A must NOT fake trustworthyZero");
      assert.equal(resA.counts.todoTotal, 0, "R01: late same-gen query A must NOT emit old todos");
      assert.equal(
        JSON.stringify(resA).includes("旧快照待办"),
        false,
        "R01: late same-gen query A must NOT leak old matter title",
      );
      assert.equal(
        stateAfterA.identity.status,
        "invalid_binding",
        "R01: late same-gen query A must NOT overwrite invalidated binding back to bound",
      );
      assert.equal(
        stateAfterA.lateDroppedCount > lateBefore,
        true,
        `R01: late same-gen query A must increment lateDroppedCount (before=${lateBefore}, after=${stateAfterA.lateDroppedCount})`,
      );

      // Positive control: once host restores eligible assistant-1, a newer Query C converges back to bound & ready
      currentAgents = [oldAsst, oldChild];
      const resC = await host.invokeRpc("yuguang.query-matters", {});
      const stateAfterC = await host.invokeRpc("yuguang.get-state", {});
      assert.equal(resC.availability, "ready");
      assert.equal(resC.counts.waitingDecision, 1);
      assert.equal(stateAfterC.identity.status, "bound");
    } finally {
      await dispose();
    }
  });

  it("R06 (S08): initial configure-binding distinguishes unavailable (workspaces.list error / missing method / hosts.list error / agents.list error) from invalid_binding and host_mismatch", async () => {
    const asst = makeAgent({ id: "assistant-1" });

    // Case 6A: workspaces.list throws on initial bind -> bind response MUST be unavailable (NOT invalid_binding), and recovers cleanly
    let wsOffline = true;
    const hostWsErr = createB2Host({
      listAgents: async () => ({
        entries: [{ agent: asst }],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      listWorkspaces: async () => {
        if (wsOffline) throw new Error("workspaces RPC offline");
        return {
          entries: [makeWorkspace({ id: "ws-main" })],
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
    });
    const d1 = contribute(hostWsErr.server);
    try {
      await flush();
      const bindRes = await hostWsErr.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "assistant-1",
      });
      assert.equal(
        bindRes.state.identity.status,
        "unavailable",
        `R06 (6A): workspaces.list offline during initial bind must return unavailable, got ${bindRes.state.identity.status}`,
      );
      assert.equal(bindRes.state.identity.scope, null);

      const offlineQuery = await hostWsErr.invokeRpc("yuguang.query-matters", {});
      assert.equal(offlineQuery.availability, "unavailable");
      assert.equal(offlineQuery.trustworthyZero, false);

      // Recovery positive control
      wsOffline = false;
      const recoveredQuery = await hostWsErr.invokeRpc("yuguang.query-matters", {});
      const recoveredState = await hostWsErr.invokeRpc("yuguang.get-state", {});
      assert.equal(recoveredQuery.availability, "empty");
      assert.equal(recoveredQuery.trustworthyZero, true);
      assert.equal(recoveredState.identity.status, "bound");
    } finally {
      await d1();
    }

    // Case 6B: missing workspaces.list method on initial bind -> bind response MUST be unavailable (NOT invalid_binding)
    const hostNoWs = createB2Host({
      listAgents: async () => ({
        entries: [{ agent: asst }],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      omitWorkspacesList: true,
    });
    const d2 = contribute(hostNoWs.server);
    try {
      await flush();
      const bindRes = await hostNoWs.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "assistant-1",
      });
      assert.equal(
        bindRes.state.identity.status,
        "unavailable",
        `R06 (6B): missing workspaces.list during initial bind must return unavailable, got ${bindRes.state.identity.status}`,
      );
      assert.equal(bindRes.state.identity.scope, null);
      const qNoWs = await hostNoWs.invokeRpc("yuguang.query-matters", {});
      assert.equal(qNoWs.availability, "unavailable");
      assert.equal(qNoWs.trustworthyZero, false);
    } finally {
      await d2();
    }

    // Case 6C: hosts.list() throws transport timeout on initial bind -> bind response MUST be unavailable (NOT host_mismatch),
    // and forged hostId after recovery STILL returns host_mismatch (HOST-07B compatibility)
    let hostsOffline = true;
    const hostListErr = createB2Host({
      hostsListImpl: async () => {
        if (hostsOffline) throw new Error("hosts.list transport timeout");
        return { self: { serverId: "host-real-a", label: "Trusted Host A" }, hosts: [] };
      },
      listAgents: async () => ({
        entries: [{ agent: asst }],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    });
    const d3 = contribute(hostListErr.server);
    try {
      await flush();
      const bindOffline = await hostListErr.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "assistant-1",
      });
      assert.equal(
        bindOffline.state.identity.status,
        "unavailable",
        `R06 (6C): hosts.list() transport timeout during initial bind must return unavailable, got ${bindOffline.state.identity.status}`,
      );
      assert.equal(bindOffline.state.identity.scope, null);

      // Recovery positive control + forged hostId negative control (HOST-07B)
      hostsOffline = false;
      const forgedBind = await hostListErr.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "forged-fake-host-id",
        userScope: "user-a",
        assistantId: "assistant-1",
      });
      assert.equal(forgedBind.state.trustedHostVerified, true);
      assert.equal(forgedBind.state.hostId, "host-real-a");
      assert.equal(
        forgedBind.state.identity.status,
        "host_mismatch",
        "R06 (HOST-07B compat): genuine forged hostId must still report host_mismatch",
      );

      const okBind = await hostListErr.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "assistant-1",
      });
      assert.equal(okBind.state.identity.status, "bound");

      // Rebind while hosts.list() goes offline again MUST NOT reuse old bound state
      hostsOffline = true;
      const offlineRebind = await hostListErr.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "assistant-1",
      });
      assert.equal(offlineRebind.state.identity.status, "unavailable");
      assert.equal(offlineRebind.state.identity.scope, null);
      const offlineQuery = await hostListErr.invokeRpc("yuguang.query-matters", {});
      assert.equal(offlineQuery.availability, "unavailable");
      assert.equal(offlineQuery.trustworthyZero, false);
    } finally {
      await d3();
    }

    // Case 6D: agents.list() throws on initial bind -> unavailable (NOT invalid_binding)
    const hostAgentsErr = createB2Host({
      listAgents: async () => {
        throw new Error("agents.list backend timeout");
      },
    });
    const d4 = contribute(hostAgentsErr.server);
    try {
      await flush();
      const bindAgentsErr = await hostAgentsErr.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "assistant-1",
      });
      assert.equal(bindAgentsErr.state.identity.status, "unavailable");
      assert.equal(bindAgentsErr.state.identity.scope, null);
    } finally {
      await d4();
    }
  });

  it("R09 (S12, F07): declared optional source pins original authDomain across assistant rebind, RPC switch-engine & settings engine switch, while supporting explicit authDomain and updated snapshots", async () => {
    const freshIso = new Date().toISOString();
    const asstA = makeAgent({ id: "asst-a", provider: "hermes/default" });
    const asstB = makeAgent({ id: "asst-b", provider: "hermes/default" });
    const asstAlt = makeAgent({ id: "asst-alt", provider: "alt-eng/v1" });

    const engines = [
      {
        engineId: "alt-acp",
        displayName: "Alt ACP",
        protocol: "acp" as const,
        providerPrefixes: ["alt-eng"],
        isDefaultSelfUse: false,
      },
      {
        engineId: "hermes-alt",
        displayName: "Hermes Alt ACP",
        protocol: "acp" as const,
        providerPrefixes: ["hermes"],
        isDefaultSelfUse: false,
      },
    ];

    const makeDeclaredSource = (
      sourceId: string,
      title: string,
      seq: number,
      authDomain?: Record<string, unknown>,
    ) => ({
      sourceId,
      displayName: `Declared ${sourceId}`,
      contractVersion: 1,
      enabled: true,
      readonlyFeed: {
        contractVersion: 1,
        status: "ready" as const,
        observedAt: freshIso,
        ttlMs: 3_600_000,
        ...(authDomain ? { authDomain } : {}),
        observations: [
          {
            matterId: `m-${sourceId}-${seq}`,
            actionKey: "review",
            roundKey: `r-${seq}`,
            sourceSeq: seq,
            observedAt: freshIso,
            kind: "actionable" as const,
            state: "waiting_decision" as const,
            countsAsTodo: true,
            title,
            summary: "R09 ownership isolation check",
            statusLabel: "待确认",
            priority: "high" as const,
            evidenceRefs: [],
            stale: false,
          },
        ],
      },
    });

    const initialDeclA = makeDeclaredSource("decl-a", "助理A专属声明事项", 1);

    const host = createB2Host({
      initialSettings: {
        enabled: true,
        userScope: "user-a",
        defaultEngineId: "hermes-acp",
        staleTtlMs: 300_000,
        engines,
        optionalSources: [initialDeclA],
      },
      listAgents: async () => ({
        entries: [{ agent: asstA }, { agent: asstB }, { agent: asstAlt }],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    });

    const dispose = contribute(host.server);
    try {
      await flush();

      // 1. Positive control: visible under assistant A / hermes-acp
      const bindA = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-a",
        engineId: "hermes-acp",
        provider: "hermes/default",
      });
      assert.equal(bindA.state.identity.status, "bound");
      const resA = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(resA.availability, "ready");
      assert.equal(resA.counts.waitingDecision, 1);
      assert.equal(resA.waitingDecision[0].title, "助理A专属声明事项");

      // 2. Rebind to assistant B (optionalSources unchanged) -> MUST NOT leak A's item, degraded unauthorized, trustworthyZero=false
      await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-b",
        engineId: "hermes-acp",
        provider: "hermes/default",
      });
      const resB = await host.invokeRpc("yuguang.query-matters", {});
      const diagB = resB.sources.find((s: any) => s.sourceId === "decl-a");
      assert.equal(resB.counts.waitingDecision, 0, "R09: assistant A declared matter must NOT leak to assistant B");
      assert.equal(JSON.stringify(resB).includes("助理A专属声明事项"), false);
      assert.equal(diagB?.status, "unauthorized", `R09: decl-a under assistant B must be unauthorized, got ${diagB?.status}`);
      assert.equal(resB.trustworthyZero, false, "R09: unauthorized declared source must NEVER fake trustworthyZero=true");

      // 3. Switch engine via RPC switch-engine to alt-acp / asst-alt (optionalSources unchanged) -> MUST NOT leak
      const swAlt = await host.invokeRpc("yuguang.switch-engine", {
        engineId: "alt-acp",
        assistantId: "asst-alt",
        provider: "alt-eng/v1",
      });
      assert.equal(swAlt.ok, true);
      const resAlt = await host.invokeRpc("yuguang.query-matters", {});
      const diagAlt = resAlt.sources.find((s: any) => s.sourceId === "decl-a");
      assert.equal(resAlt.counts.waitingDecision, 0, "R09: assistant A declared matter must NOT leak to alt-acp engine");
      assert.equal(JSON.stringify(resAlt).includes("助理A专属声明事项"), false);
      assert.equal(diagAlt?.status, "unauthorized");
      assert.equal(resAlt.trustworthyZero, false);

      // 4. Positive control: updating optionalSources with a NEW snapshot under current scope (asst-a / hermes-acp) resets ownership to current scope
      await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-a",
        engineId: "hermes-acp",
        provider: "hermes/default",
      });
      const updatedDeclA = makeDeclaredSource("decl-a", "更新后A域新快照事项", 2);
      await host.pushSettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 300_000,
          engines,
          optionalSources: [updatedDeclA],
        },
        "rev-updated-a",
      );
      const resUpdatedA = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(resUpdatedA.availability, "ready");
      assert.equal(resUpdatedA.waitingDecision[0]?.title, "更新后A域新快照事项");

      // 5. Switch engine via HOST SETTINGS (defaultEngineId: hermes-acp -> hermes-alt, optionalSources UNCHANGED) -> MUST NOT leak!
      await host.pushSettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-alt",
          staleTtlMs: 300_000,
          engines,
          optionalSources: [updatedDeclA],
        },
        "rev-switch-settings-engine",
      );
      const resSettingsAlt = await host.invokeRpc("yuguang.query-matters", {});
      const diagSettingsAlt = resSettingsAlt.sources.find((s: any) => s.sourceId === "decl-a");
      assert.equal(
        resSettingsAlt.counts.waitingDecision,
        0,
        "R09: switching engine via host settings with unchanged optionalSources must NOT leak old snapshot",
      );
      assert.equal(JSON.stringify(resSettingsAlt).includes("更新后A域新快照事项"), false);
      assert.equal(diagSettingsAlt?.status, "unauthorized");
      assert.equal(resSettingsAlt.trustworthyZero, false);

      // 6. Explicit authDomain support: declared for asst-b / hermes-acp -> blocked under asst-a, visible under asst-b
      const explicitForB = makeDeclaredSource("decl-a", "显式归属助理B事项", 3, {
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-b",
        engineId: "hermes-acp",
      });
      await host.pushSettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 300_000,
          engines,
          optionalSources: [explicitForB],
        },
        "rev-explicit-b",
      );
      // Currently still bound to asst-a -> MUST be rejected as unauthorized!
      const resExplicitUnderA = await host.invokeRpc("yuguang.query-matters", {});
      const diagExplicitA = resExplicitUnderA.sources.find((s: any) => s.sourceId === "decl-a");
      assert.equal(resExplicitUnderA.counts.waitingDecision, 0, "R09: explicit authDomain for asst-b must NOT leak to asst-a");
      assert.equal(diagExplicitA?.status, "unauthorized");
      assert.equal(resExplicitUnderA.trustworthyZero, false);

      // Now bind to rightful owner asst-b / hermes-acp -> visible!
      await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        hostId: "host-real-a",
        userScope: "user-a",
        assistantId: "asst-b",
        engineId: "hermes-acp",
        provider: "hermes/default",
      });
      const resExplicitUnderB = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(resExplicitUnderB.availability, "ready");
      assert.equal(resExplicitUnderB.waitingDecision[0]?.title, "显式归属助理B事项");
    } finally {
      await dispose();
    }
  });
});
