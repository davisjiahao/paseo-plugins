import assert from "node:assert/strict";
import test from "node:test";
import { AssistantSummaryClient } from "../server/assistant-summary-client";
import { BotsRpcClient, createPaseoBotSession } from "../server/bots-rpc-client";
import {
  LocalDaemonSdkUnavailableError,
  createLocalDaemonRpcClient,
  isStructuredDaemonRpcError,
} from "../server/local-daemon-transport";
import { LocalPluginRpcClient } from "../server/local-plugin-rpc-client";
import { createBotSessionRpc } from "../shared/bots-teams";

test("官方 SDK 延迟加载优先级: 优先 @getpaseo/client/node/lean、跳过缺 DaemonRpcError 的 0.18、校验 invokePluginRpc 能力", async () => {
  // 1. 宿主 runtimeRequire 提供 @getpaseo/client/node/lean 时优先使用并完整走通连接/调用/关闭
  const attempted: string[] = [];
  let closedInner = false;
  const leanClient = createLocalDaemonRpcClient("unix:///tmp/mock-paseo.sock", {
    clientId: "sdk-priority-lean",
    password: "dev-password",
    connectTimeoutMs: 2_000,
    sdkLoaders: {
      trySyncRequire: (spec) => {
        attempted.push(spec);
        if (spec === "@getpaseo/client/node/lean") {
          return {
            createLeanHostClient: (target: string, config: Record<string, unknown>) => {
              assert.equal(target, "unix:///tmp/mock-paseo.sock");
              assert.equal(config.password, "dev-password");
              assert.deepEqual(config.reconnect, { enabled: false });
              return {
                isConnected: true,
                async connect() {},
                async invokePluginRpc(pluginId: string, method: string, input: unknown) {
                  return { via: "lean-sdk", pluginId, method, input };
                },
                async close() {
                  closedInner = true;
                },
              };
            },
          };
        }
        return undefined;
      },
      tryDynamicImport: async () => undefined,
    },
  });

  await leanClient.connect();
  assert.equal(leanClient.isConnected, true);
  assert.deepEqual(
    await leanClient.invokePluginRpc("paseo-yuguang", "yuguang.get-readonly-summary", { userScope: "default" }),
    { via: "lean-sdk", pluginId: "paseo-yuguang", method: "yuguang.get-readonly-summary", input: { userScope: "default" } },
  );
  assert.equal(attempted[0], "@getpaseo/client/node/lean");
  await leanClient.close();
  assert.equal(closedInner, true);
  assert.equal(leanClient.isConnected, false);

  // 2. 跳过缺少 DaemonRpcError 的旧版 0.18 @getpaseo/client/node，命中更新的 paseo-rpc-client/node/lean
  let legacyCalled = false;
  const upgradeClient = createLocalDaemonRpcClient("127.0.0.1:6767", {
    clientId: "sdk-skip-018",
    sdkLoaders: {
      trySyncRequire: (spec) => {
        if (spec === "@getpaseo/client/node") {
          return {
            createHostClient: () => {
              legacyCalled = true;
              throw new Error("should not select 0.18");
            },
          };
        }
        if (spec === "@getpaseo/client") return {};
        if (spec === "paseo-rpc-client/node/lean") {
          return {
            createLeanHostClient: () => ({
              isConnected: true,
              async connect() {},
              async invokePluginRpc() {
                return { via: "alias-lean" };
              },
              async close() {},
            }),
          };
        }
        return undefined;
      },
      tryDynamicImport: async () => undefined,
    },
  });

  await upgradeClient.connect();
  assert.equal(legacyCalled, false);
  assert.deepEqual(await upgradeClient.invokePluginRpc("paseo-bots", "bots.create-chat", {}), { via: "alias-lean" });
  await upgradeClient.close();

  // 3. SDK 返回的客户端缺少 invokePluginRpc 时显性报 LocalDaemonSdkUnavailableError
  const incompleteClient = createLocalDaemonRpcClient("127.0.0.1:6767", {
    clientId: "sdk-missing-rpc",
    sdkLoaders: {
      trySyncRequire: (spec) =>
        spec === "@getpaseo/client/node/lean"
          ? { createLeanHostClient: () => ({ connect: async () => {}, close: async () => {} }) }
          : undefined,
      tryDynamicImport: async () => undefined,
    },
  });
  await assert.rejects(
    () => incompleteClient.connect(),
    (err: unknown) => err instanceof LocalDaemonSdkUnavailableError && /invokePluginRpc/.test(err.message),
  );
});

test("无可用 SDK 时返回受控明确 unavailable/error，不自造 socket 兜底且保留超时与卸载", async () => {
  const emptyLoaders = {
    trySyncRequire: () => undefined,
    tryDynamicImport: async () => undefined,
  };

  // 1. AssistantSummaryClient -> installState: "unavailable", summary: null（严禁假 0）
  const rpcClient = new LocalPluginRpcClient({
    resolveTarget: async () => "127.0.0.1:6767",
    resolveHostId: async () => "host-bare-1",
    createClient: (target) =>
      createLocalDaemonRpcClient(target, { clientId: "bare-no-sdk", sdkLoaders: emptyLoaders }),
  });
  const summaryClient = new AssistantSummaryClient({ rpcClient });
  const summaryRes = await summaryClient.getSummary();
  assert.equal(summaryRes.installState, "unavailable");
  assert.equal(summaryRes.summary, null);
  assert.equal(summaryRes.hostId, "host-bare-1");
  assert.match(summaryRes.reason ?? "", /SDK 不可用/);
  rpcClient.dispose();

  // 2. BotsRpcClient -> status: "error", errorCode: "DAEMON_CONNECT_FAILED"（严禁静默 fallback）
  const botsClient = new BotsRpcClient({
    resolveTarget: async () => "127.0.0.1:6767",
    createClient: (target) =>
      createLocalDaemonRpcClient(target, { clientId: "bare-no-sdk-bots", sdkLoaders: emptyLoaders }),
  });
  const botRes = await createPaseoBotSession(
    createBotSessionRpc.input.parse({ botId: "bot-alpha" }),
    { client: botsClient, readOverride: async () => undefined },
  );
  assert.equal(botRes.status, "error");
  if (botRes.status === "error") {
    assert.equal(botRes.errorCode, "DAEMON_CONNECT_FAILED");
    assert.match(botRes.error, /SDK 不可用/);
  }
  botsClient.dispose();

  // 3. 延迟加载中途 close() 阻断后续建连并释放已创建的底层实例
  let resolveLoader!: (mod: unknown) => void;
  let innerClosed = false;
  const cancelingClient = createLocalDaemonRpcClient("127.0.0.1:6767", {
    clientId: "cancel-mid-load",
    sdkLoaders: {
      trySyncRequire: () => undefined,
      tryDynamicImport: (spec) =>
        spec === "@getpaseo/client/node/lean"
          ? new Promise((resolve) => {
              resolveLoader = resolve;
            })
          : Promise.resolve(undefined),
    },
  });
  const pendingConnect = cancelingClient.connect();
  await new Promise((r) => setTimeout(r, 10));
  await cancelingClient.close();
  resolveLoader({
    createLeanHostClient: () => ({
      async connect() {
        throw new Error("should not connect after close");
      },
      async invokePluginRpc() {
        return null;
      },
      async close() {
        innerClosed = true;
      },
    }),
  });
  await assert.rejects(() => pendingConnect, /closed/i);
  assert.equal(innerClosed, false, "卸载后不应再实例化 SDK 客户端");

  // 4. 结构化 DaemonRpcError 判别保持严格
  assert.equal(
    isStructuredDaemonRpcError({
      name: "DaemonRpcError",
      requestId: "r-1",
      requestType: "plugin.rpc.invoke.request",
      code: "handler_error",
      userMessage: "Request failed: Plugin is not available: paseo-yuguang",
    }),
    true,
  );
  assert.equal(isStructuredDaemonRpcError(new Error("Plugin is not available: paseo-yuguang")), false);
});
