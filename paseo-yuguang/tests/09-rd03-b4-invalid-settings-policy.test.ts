import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  PluginHookContext,
  PluginServerContext,
  PluginSettingsState,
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

function createB4Host(opts: {
  trustedServerId?: string;
  initialSettings?: Record<string, unknown>;
  settingsReadImpl?: () => Promise<PluginSettingsState<never>>;
  listAgents?: () => Promise<{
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
    { contract: PluginSubscriptionContract; handler: unknown }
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

  const defaultAgents = [makeAgent({ id: "asst-1" })];

  const paseo = {
    hosts: {
      list: async () => {
        stats.hostsCalls += 1;
        return {
          self: { serverId: opts.trustedServerId ?? "host-real-a", label: "Trusted Host A" },
          hosts: [],
        };
      },
    },
    agents: {
      list: async () => {
        stats.agentsCalls += 1;
        if (opts.listAgents) return await opts.listAgents();
        return {
          entries: defaultAgents.map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
    },
    workspaces: {
      list: async () => {
        stats.workspacesCalls += 1;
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
        subs.set(contract.name, {
          contract: contract as PluginSubscriptionContract,
          handler,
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

  const pushRawSettings = async (rawState: Record<string, unknown>) => {
    settingsState = rawState as unknown as PluginSettingsState<never>;
    for (const fn of [...settingsListeners]) {
      await fn(settingsState);
    }
  };

  const pushSettings = async (
    values: Record<string, unknown>,
    revision: string,
    status: "ready" | "invalid" = "ready",
  ) => {
    await pushRawSettings({ status, revision, values });
  };

  return { server, invokeRpc, pushRawSettings, pushSettings, stats, resetStats };
}

function getRejectedErr(service: unknown): string | null | undefined {
  const fn = (service as { getLastRejectedSettingsError?: () => string | null })
    .getLastRejectedSettingsError;
  return typeof fn === "function" ? fn.call(service) : undefined;
}

describe("RD03-B4: invalid settings policy & E02B revocation rebound prevention", () => {
  it("T1 (E02B): revoked state + status=invalid push + valid enabled=true must NOT silently re-authorize or read host (incl. direct markSettingsInvalid defense)", async () => {
    const host = createB4Host({
      initialSettings: {
        enabled: true,
        userScope: "user-a",
        defaultEngineId: "hermes-acp",
        staleTtlMs: 300_000,
      },
    });
    const inst = createYuguangServer(host.server);
    try {
      await flush();
      const bound = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        assistantId: "asst-1",
      });
      assert.equal(bound.state.identity.status, "bound");
      assert.equal(bound.state.enabled, true);

      await host.invokeRpc("yuguang.revoke-authorization", { reason: "user_revoke" });
      host.resetStats();

      await host.pushRawSettings({
        status: "invalid",
        revision: "rev-bad",
        error: "corrupt",
      });
      await host.pushSettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 120_000,
        },
        "rev-fixed-ttl",
      );

      const state = await host.invokeRpc("yuguang.get-state", {});
      const query = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(state.enabled, false, "E02B: revoked state must NOT rebound to enabled=true after invalid push");
      assert.equal(query.trustworthyZero, false);
      assert.equal(host.stats.hostsCalls, 0, "E02B: 0 hosts.list calls allowed");
      assert.equal(host.stats.agentsCalls, 0, "E02B: 0 agents.list calls allowed");
      assert.equal(host.stats.workspacesCalls, 0, "E02B: 0 workspaces.list calls allowed");

      // 纵深防御：即使直接调用 markSettingsInvalid() 也不应覆写 settingsEnabled，后续应用 enabled=true 仍不误重授
      host.resetStats();
      inst.service.markSettingsInvalid("direct_invalid_check");
      const invalidQuery = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(invalidQuery.availability, "unavailable");
      assert.equal(invalidQuery.trustworthyZero, false);

      inst.service.applySettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 120_000,
        },
        { fromStartupRead: false },
      );
      const afterDirectRecoverState = await host.invokeRpc("yuguang.get-state", {});
      const afterDirectRecoverQuery = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(
        afterDirectRecoverState.enabled,
        false,
        "Defense-in-depth: direct markSettingsInvalid() must preserve settingsEnabled=true so enabled=true does not rebound",
      );
      assert.equal(afterDirectRecoverQuery.trustworthyZero, false);
      assert.equal(host.stats.hostsCalls, 0);
      assert.equal(host.stats.agentsCalls, 0);
      assert.equal(host.stats.workspacesCalls, 0);
    } finally {
      await inst.dispose();
    }
  });

  it("T2 (E02B): revoked state + schema-invalid optionalSources push + valid enabled=true must NOT rebound or read host", async () => {
    const host = createB4Host({
      initialSettings: {
        enabled: true,
        userScope: "user-a",
        defaultEngineId: "hermes-acp",
        staleTtlMs: 300_000,
      },
    });
    const inst = createYuguangServer(host.server);
    try {
      await flush();
      const bound = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        assistantId: "asst-1",
      });
      assert.equal(bound.state.identity.status, "bound");

      await host.invokeRpc("yuguang.revoke-authorization", { reason: "user_revoke" });
      host.resetStats();

      await host.pushSettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 300_000,
          optionalSources: [
            {
              sourceId: "paseo-session-watch",
              displayName: "错误覆盖内置源",
              contractVersion: 1,
              enabled: true,
            },
          ],
        },
        "rev-bad-schema",
      );
      await host.pushSettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 300_000,
        },
        "rev-fixed-schema",
      );

      const state = await host.invokeRpc("yuguang.get-state", {});
      const query = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(state.enabled, false, "E02B: revoked state must NOT rebound after schema-invalid optionalSources");
      assert.equal(query.trustworthyZero, false);
      assert.equal(host.stats.hostsCalls, 0);
      assert.equal(host.stats.agentsCalls, 0);
      assert.equal(host.stats.workspacesCalls, 0);
    } finally {
      await inst.dispose();
    }
  });

  it("T3 (QA-18): runtime bound state rejects status=invalid push, keeps binding/authGeneration, and clears rejection error on next valid push", async () => {
    const host = createB4Host({
      initialSettings: {
        enabled: true,
        userScope: "user-a",
        defaultEngineId: "hermes-acp",
        staleTtlMs: 300_000,
      },
    });
    const inst = createYuguangServer(host.server);
    try {
      await flush();
      const bound = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        assistantId: "asst-1",
      });
      assert.equal(bound.state.identity.status, "bound");
      const genBefore = bound.state.authGeneration;
      const scopeBefore = bound.state.identity.scope;

      host.resetStats();
      await host.pushRawSettings({
        status: "invalid",
        revision: "bad",
        error: "corrupt",
      });

      assert.equal(host.stats.hostsCalls, 0, "Rejecting invalid settings must not trigger hosts.list");
      assert.equal(host.stats.agentsCalls, 0, "Rejecting invalid settings must not trigger agents.list");
      assert.equal(host.stats.workspacesCalls, 0, "Rejecting invalid settings must not trigger workspaces.list");

      const stateAfterBad = await host.invokeRpc("yuguang.get-state", {});
      assert.equal(stateAfterBad.enabled, true, "QA-18: invalid push at runtime must keep enabled=true");
      assert.equal(stateAfterBad.identity.status, "bound", "QA-18: invalid push at runtime must keep bound identity");
      assert.deepEqual(stateAfterBad.identity.scope, scopeBefore);
      assert.equal(stateAfterBad.authGeneration, genBefore, "QA-18: authGeneration must remain unchanged");

      const rejectedReason = getRejectedErr(inst.service);
      assert.ok(
        typeof rejectedReason === "string" && rejectedReason.includes("corrupt"),
        `Expected sanitized rejection reason containing 'corrupt', got: ${String(rejectedReason)}`,
      );

      const queryAfterBad = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(queryAfterBad.availability, "empty");
      assert.equal(queryAfterBad.trustworthyZero, true);
      assert.equal(queryAfterBad.scope?.assistantId, "asst-1");

      // 下次合法推送应清空被拒收告警
      await host.pushSettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 120_000,
        },
        "rev-clean",
      );
      assert.equal(getRejectedErr(inst.service), null);
    } finally {
      await inst.dispose();
    }
  });

  it("T4 (G6(g)): runtime bound state rejects schema-invalid built-in source override and keeps original displayName/binding/authGeneration", async () => {
    const host = createB4Host({
      initialSettings: {
        enabled: true,
        userScope: "user-a",
        defaultEngineId: "hermes-acp",
        staleTtlMs: 300_000,
      },
    });
    const inst = createYuguangServer(host.server);
    try {
      await flush();
      const bound = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        assistantId: "asst-1",
      });
      assert.equal(bound.state.identity.status, "bound");
      const genBefore = bound.state.authGeneration;

      host.resetStats();
      await host.pushSettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 300_000,
          optionalSources: [
            {
              sourceId: "paseo-session-watch",
              displayName: "恶意覆盖内置源",
              contractVersion: 1,
              enabled: true,
            },
          ],
        },
        "rev-override-builtin",
      );

      assert.equal(host.stats.hostsCalls, 0);
      assert.equal(host.stats.agentsCalls, 0);
      assert.equal(host.stats.workspacesCalls, 0);

      const stateAfterBad = await host.invokeRpc("yuguang.get-state", {});
      assert.equal(stateAfterBad.enabled, true);
      assert.equal(stateAfterBad.identity.status, "bound");
      assert.equal(stateAfterBad.authGeneration, genBefore);

      const rejectedReason = getRejectedErr(inst.service);
      assert.ok(
        typeof rejectedReason === "string" && rejectedReason.includes("paseo-session-watch"),
        `Expected sanitized rejection reason mentioning 'paseo-session-watch', got: ${String(rejectedReason)}`,
      );

      const listed = await host.invokeRpc("yuguang.list-sources", {});
      const builtin = listed.sources.find((s: { sourceId: string }) => s.sourceId === "paseo-session-watch");
      assert.ok(builtin, "Built-in source paseo-session-watch must remain registered");
      assert.equal(builtin.displayName, "Paseo 会话只读看护");
    } finally {
      await inst.dispose();
    }
  });

  it("T5 (R11): startup failures (pending/rejected/invalid/schema-invalid) stay strictly fail-closed with 0 host reads", async () => {
    const cases: Array<{
      name: string;
      readImpl: () => Promise<PluginSettingsState<never>>;
      followUpInvalid?: Record<string, unknown>;
    }> = [
      {
        name: "pending",
        readImpl: () => createDeferred<PluginSettingsState<never>>().promise,
      },
      {
        name: "rejected",
        readImpl: async () => {
          throw new Error("read_boom");
        },
      },
      {
        name: "status=invalid",
        readImpl: async () =>
          ({
            status: "invalid",
            revision: "rev-0",
            error: "corrupt_startup",
          }) as unknown as PluginSettingsState<never>,
        followUpInvalid: {
          status: "invalid",
          revision: "rev-1",
          error: "still_corrupt",
        },
      },
      {
        name: "schema-invalid",
        readImpl: async () =>
          ({
            status: "ready",
            revision: "rev-0",
            values: {
              enabled: true,
              userScope: "user-a",
              defaultEngineId: "hermes-acp",
              staleTtlMs: 300_000,
              optionalSources: [
                {
                  sourceId: "paseo-session-watch",
                  displayName: "bad",
                  contractVersion: 1,
                  enabled: true,
                },
              ],
            },
          }) as unknown as PluginSettingsState<never>,
      },
    ];

    for (const tc of cases) {
      const host = createB4Host({ settingsReadImpl: tc.readImpl });
      const inst = createYuguangServer(host.server);
      try {
        await flush();
        if (tc.followUpInvalid) {
          await host.pushRawSettings(tc.followUpInvalid);
        }

        const bindRes = await host.invokeRpc("yuguang.configure-binding", {
          enabled: true,
          assistantId: "asst-1",
        });
        assert.equal(bindRes.state.identity.status, "invalid_binding", `T5(${tc.name}): bind must return invalid_binding`);
        assert.equal(bindRes.state.identity.scope, null, `T5(${tc.name}): scope must be null`);

        const syncRes = await host.invokeRpc("yuguang.sync-host-sessions", {});
        assert.equal(syncRes.syncedAgentCount, 0, `T5(${tc.name}): sync must sync 0 agents`);
        assert.equal(syncRes.projection.availability, "unavailable", `T5(${tc.name}): sync must return unavailable`);

        const queryRes = await host.invokeRpc("yuguang.query-matters", {});
        assert.equal(queryRes.availability, "unavailable", `T5(${tc.name}): query must return unavailable`);
        assert.equal(queryRes.trustworthyZero, false, `T5(${tc.name}): query trustworthyZero must be false`);

        assert.equal(host.stats.hostsCalls, 0, `T5(${tc.name}): 0 hosts.list`);
        assert.equal(host.stats.agentsCalls, 0, `T5(${tc.name}): 0 agents.list`);
        assert.equal(host.stats.workspacesCalls, 0, `T5(${tc.name}): 0 workspaces.list`);
      } finally {
        await inst.dispose();
      }
    }
  });

  it("T6: after startup invalid, first valid subscribe push with enabled=true acts as cold-start initial load (enabled=false, 0 reads) until explicit bind or false->true", async () => {
    // 正对照 A：显式 configureBinding 启用运行读授权
    const hostA = createB4Host({
      settingsReadImpl: async () =>
        ({
          status: "invalid",
          revision: "rev-init-bad",
          error: "init_corrupt",
        }) as unknown as PluginSettingsState<never>,
    });
    const instA = createYuguangServer(hostA.server);
    try {
      await flush();
      const before = await hostA.invokeRpc("yuguang.query-matters", {});
      assert.equal(before.availability, "unavailable");

      hostA.resetStats();
      await hostA.pushSettings(
        {
          enabled: true,
          userScope: "user-real",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 300_000,
        },
        "rev-first-valid",
      );

      const stateAfterFirstValid = await hostA.invokeRpc("yuguang.get-state", {});
      assert.equal(stateAfterFirstValid.userScope, "user-real");
      assert.equal(
        stateAfterFirstValid.enabled,
        false,
        "T6: first valid settings after startup failure must act like cold start (runtimeAuthorized=false)",
      );

      const queryAfterFirstValid = await hostA.invokeRpc("yuguang.query-matters", {});
      assert.equal(queryAfterFirstValid.availability, "unbound");
      assert.equal(queryAfterFirstValid.trustworthyZero, false);
      assert.equal(hostA.stats.hostsCalls, 0, "T6: 0 hosts.list on first valid subscribe load");
      assert.equal(hostA.stats.agentsCalls, 0, "T6: 0 agents.list on first valid subscribe load");
      assert.equal(hostA.stats.workspacesCalls, 0, "T6: 0 workspaces.list on first valid subscribe load");

      // 显式绑定后恢复真实域运行读授权
      const bound = await hostA.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        assistantId: "asst-1",
      });
      assert.equal(bound.state.identity.status, "bound");
      assert.equal(bound.state.identity.scope?.userScope, "user-real");
      assert.equal(bound.state.enabled, true);
    } finally {
      await instA.dispose();
    }

    // 正对照 B：经历真实的 enabled: false -> true 切换也可启用运行读授权（带唯一主助理标签验证可真实读取宿主）
    const labeledPrimary = makeAgent({
      id: "asst-primary-b",
      labels: {
        "paseo.assistant-role": "primary",
        "paseo.assistant-owner": "personal-assistant",
      },
    });
    const hostB = createB4Host({
      settingsReadImpl: async () =>
        ({
          status: "invalid",
          revision: "rev-init-bad",
          error: "init_corrupt",
        }) as unknown as PluginSettingsState<never>,
      listAgents: async () => ({
        entries: [{ agent: labeledPrimary }],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    });
    const instB = createYuguangServer(hostB.server);
    try {
      await flush();
      hostB.resetStats();
      await hostB.pushSettings(
        {
          enabled: true,
          userScope: "user-real",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 300_000,
        },
        "rev-first-valid",
      );
      assert.equal((await hostB.invokeRpc("yuguang.get-state", {})).enabled, false);
      assert.equal(hostB.stats.hostsCalls, 0);

      await hostB.pushSettings(
        {
          enabled: false,
          userScope: "user-real",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 300_000,
        },
        "rev-explicit-false",
      );
      await hostB.pushSettings(
        {
          enabled: true,
          userScope: "user-real",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 300_000,
        },
        "rev-explicit-true",
      );
      assert.equal((await hostB.invokeRpc("yuguang.get-state", {})).enabled, true);
      const queryAfterToggle = await hostB.invokeRpc("yuguang.query-matters", {});
      assert.equal(queryAfterToggle.availability, "empty");
      assert.equal(queryAfterToggle.trustworthyZero, true);
      assert.equal(hostB.stats.hostsCalls > 0, true);
    } finally {
      await instB.dispose();
    }
  });

  it("T7: revoke -> explicit false -> invalid push (rejected, keeps settingsEnabled=false) -> explicit true re-enables cleanly", async () => {
    const host = createB4Host({
      initialSettings: {
        enabled: true,
        userScope: "user-a",
        defaultEngineId: "hermes-acp",
        staleTtlMs: 300_000,
      },
    });
    const inst = createYuguangServer(host.server);
    try {
      await flush();
      const bound = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        assistantId: "asst-1",
      });
      assert.equal(bound.state.identity.status, "bound");

      await host.invokeRpc("yuguang.revoke-authorization", { reason: "user_revoke" });
      await host.pushSettings(
        {
          enabled: false,
          userScope: "user-a",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 300_000,
        },
        "rev-off",
      );
      await host.pushRawSettings({
        status: "invalid",
        revision: "rev-bad",
        error: "corrupt_while_off",
      });
      assert.equal((await host.invokeRpc("yuguang.get-state", {})).enabled, false);
      const rejectedReason = getRejectedErr(inst.service);
      assert.ok(
        typeof rejectedReason === "string" && rejectedReason.includes("corrupt_while_off"),
        `Expected rejected reason while off, got: ${String(rejectedReason)}`,
      );

      host.resetStats();
      await host.pushSettings(
        {
          enabled: true,
          userScope: "user-a",
          defaultEngineId: "hermes-acp",
          staleTtlMs: 300_000,
        },
        "rev-on",
      );
      const stateOn = await host.invokeRpc("yuguang.get-state", {});
      assert.equal(stateOn.enabled, true, "T7: explicit false -> invalid -> true must re-enable cleanly");
      assert.equal(getRejectedErr(inst.service), null);
      // 撤权已清除 explicitBinding，且默认无标签 agent 不会被猜测绑定，因此读授权恢复但身份保持 unbound
      const queryUnbound = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(queryUnbound.availability, "unbound");
      assert.equal(queryUnbound.trustworthyZero, false);
      assert.equal(host.stats.hostsCalls > 0, true, "T7: runtime read authorization is restored after explicit false -> true");
      // 重新绑定后可正常读取绑定域
      const rebound = await host.invokeRpc("yuguang.configure-binding", {
        enabled: true,
        assistantId: "asst-1",
      });
      assert.equal(rebound.state.identity.status, "bound");
      const queryOn = await host.invokeRpc("yuguang.query-matters", {});
      assert.equal(queryOn.availability, "empty");
      assert.equal(queryOn.trustworthyZero, true);
    } finally {
      await inst.dispose();
    }
  });
});
