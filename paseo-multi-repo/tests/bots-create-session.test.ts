import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { DaemonRpcError } from "paseo-rpc-client";
import {
  BotsRpcClient,
  classifyHostFallbackError,
  classifyHostFallbackReason,
  createPaseoBotSession,
  mergeBotSessionOverride,
  resolveLocalDaemonTarget,
  type DaemonRpcClientLike,
} from "../server/bots-rpc-client";
import { readBotModelOverride } from "../server/bots-teams-store";
import { createBotSessionRpc, type BotEntry } from "../shared/bots-teams";

function makePaseoBotEntry(overrides: Partial<BotEntry> = {}): BotEntry {
  return {
    id: "bot-alpha",
    name: "Alpha Bot",
    subtitle: "测试",
    instructions: "",
    accentColor: "#4F8EF7",
    badgeText: "AL",
    pinned: false,
    isSystem: false,
    archived: false,
    source: "paseo-bots",
    paseoBotsId: "bot-alpha",
    provider: "antigravity",
    model: "gemini-4-neon",
    workspaceDir: "/tmp/bots/bot-alpha",
    createdAt: "",
    updatedAt: "",
    ...overrides,
  };
}

test("createBotSessionRpc: botOverrides 与 loadBotsAndTeamsSnapshot 键名一致且按优先级合并", async (t) => {
  const tempHome = await mkdtemp(join(tmpdir(), "paseo-bot-override-"));
  t.after(async () => {
    await rm(tempHome, { recursive: true, force: true });
  });

  const storeDir = join(tempHome, "plugin-data", "paseo-multi-repo");
  await mkdir(storeDir, { recursive: true });
  await writeFile(
    join(storeDir, "bots-teams.json"),
    JSON.stringify({
      version: 1,
      bots: [],
      botOverrides: {
        "bot-alpha": { provider: "codex", model: "gpt-6.3-astra" },
        "paseo-bot:beta": { provider: "opencode", model: "claude-sonnet-4" },
      },
    }),
    "utf8",
  );

  // 直接按 botId 查表
  assert.deepEqual(await readBotModelOverride("bot-alpha", undefined, { paseoHome: tempHome }), {
    provider: "codex",
    model: "gpt-6.3-astra",
  });
  // 显式传入与 paseoBotsId 不同的 entryId 时优先使用 entryId（与 loadBotsAndTeamsSnapshot 同键）
  assert.deepEqual(await readBotModelOverride("bot-beta", "paseo-bot:beta", { paseoHome: tempHome }), {
    provider: "opencode",
    model: "claude-sonnet-4",
  });
  // 两者皆空返回 undefined，避免误清 paseo-bots options
  assert.equal(await readBotModelOverride("bot-missing", undefined, { paseoHome: tempHome }), undefined);

  // 合并优先级校验：input.override > botOverrides > 省略
  assert.equal(mergeBotSessionOverride(undefined, undefined), undefined);
  assert.deepEqual(
    mergeBotSessionOverride({ provider: "codex", model: "gpt-6.3-astra" }, { provider: "antigravity" }),
    { provider: "antigravity" },
  );
  assert.deepEqual(
    mergeBotSessionOverride({ provider: "codex", model: "gpt-6.3-astra" }, { model: null }),
    { provider: "codex", model: null },
  );
  // P1-5 协同：provider/model 原样透传，严禁在此二次剥离前缀
  assert.deepEqual(
    mergeBotSessionOverride({ provider: "pi", model: "pi/custom-v1" }, undefined),
    { provider: "pi", model: "pi/custom-v1" },
  );
  assert.deepEqual(
    mergeBotSessionOverride({ provider: "pi", model: "pi/pi/custom-v1" }, undefined),
    { provider: "pi", model: "pi/pi/custom-v1" },
  );
  assert.deepEqual(
    mergeBotSessionOverride({ provider: "opencode", model: "anthropic/claude-sonnet" }, undefined),
    { provider: "opencode", model: "anthropic/claude-sonnet" },
  );

  const capturedPayloads: Array<Record<string, unknown>> = [];
  const fakeClient = {
    invokeCreateChat: async (payload: Record<string, unknown>) => {
      capturedPayloads.push(payload);
      return {
        ok: true,
        agentId: "ag-created-01",
        workspaceId: "ws-fast-01",
        botId: "bot-alpha",
        provider: "codex",
        model: "gpt-6.3-astra",
        setupFingerprint: "fp-1234",
      };
    },
  };

  // daily + weekly_report + workspaceId 快路径 + 读取本地 botOverrides
  const dailyInput = createBotSessionRpc.input.parse({
    botId: "bot-alpha",
    entryId: "bot-alpha",
    workspaceId: "ws-fast-01",
    dailyCategory: "weekly_report",
    taskTrack: "daily",
  });
  const dailyRes = await createPaseoBotSession(dailyInput, {
    client: fakeClient,
    storeOptions: { paseoHome: tempHome },
  });
  assert.deepEqual(dailyRes, {
    status: "created",
    agentId: "ag-created-01",
    workspaceId: "ws-fast-01",
    botId: "bot-alpha",
    provider: "codex",
    model: "gpt-6.3-astra",
    setupFingerprint: "fp-1234",
  });
  assert.deepEqual(capturedPayloads[0], {
    botId: "bot-alpha",
    workspaceId: "ws-fast-01",
    override: { provider: "codex", model: "gpt-6.3-astra" },
    metadata: {
      "paseo.taskTrack": "daily",
      "paseo.dailyCategory": "weekly_report",
    },
  });

  // rd 轨道不含 dailyCategory；无覆盖时不传 override 字段
  const rdInput = createBotSessionRpc.input.parse({
    botId: "bot-no-override",
    taskTrack: "rd",
  });
  await createPaseoBotSession(rdInput, {
    client: fakeClient,
    storeOptions: { paseoHome: tempHome },
  });
  assert.deepEqual(capturedPayloads[1], {
    botId: "bot-no-override",
    metadata: {
      "paseo.taskTrack": "rd",
    },
  });
  assert.equal("override" in capturedPayloads[1]!, false);

  // entryId 与 botId 不同时的 RPC 透传覆盖校验
  const entryOverrideInput = createBotSessionRpc.input.parse({
    botId: "bot-beta",
    entryId: "paseo-bot:beta",
    taskTrack: "daily",
  });
  await createPaseoBotSession(entryOverrideInput, {
    client: fakeClient,
    storeOptions: { paseoHome: tempHome },
  });
  assert.deepEqual(capturedPayloads[2]?.override, {
    provider: "opencode",
    model: "claude-sonnet-4",
  });
});

test("createPaseoBotSession: 真实 DaemonRpcError 结构化归因与四类宿主降级边界", async () => {
  const fallbackCases: Array<{
    msg: string;
    reason: "plugin_unavailable" | "rpc_unsupported" | "plugin_service_unavailable";
  }> = [
    { msg: "Plugin is not available: paseo-bots", reason: "plugin_unavailable" },
    { msg: "Plugin paseo-bots does not contribute RPC bots.create-chat", reason: "rpc_unsupported" },
    { msg: "Unknown RPC method: bots.create-chat", reason: "rpc_unsupported" },
    { msg: "Plugin service is unavailable", reason: "plugin_service_unavailable" },
  ];

  const baseInput = createBotSessionRpc.input.parse({ botId: "bot-alpha" });
  const noopRead = async () => undefined;

  // 正例：4 类宿主原文 ×（带 1 次 "Request failed: " 前缀 & 不带前缀）的真实 SDK DaemonRpcError
  for (const tc of fallbackCases) {
    assert.equal(classifyHostFallbackReason(tc.msg), tc.reason);
    for (const wrappedMsg of [tc.msg, `Request failed: ${tc.msg}`]) {
      const sdkErr = new DaemonRpcError({
        requestId: "req-fb-1",
        requestType: "plugin.rpc.invoke.request",
        code: "handler_error",
        error: wrappedMsg,
      });
      assert.deepEqual(classifyHostFallbackError(sdkErr), {
        reason: tc.reason,
        detail: tc.msg,
      });
      const res = await createPaseoBotSession(baseInput, {
        readOverride: noopRead,
        client: {
          invokeCreateChat: async () => {
            throw sdkErr;
          },
        },
      });
      assert.equal(res.status, "fallback");
      if (res.status === "fallback") {
        assert.equal(res.reason, tc.reason);
        assert.equal(res.detail, tc.msg);
      }
    }
  }

  // 负例：双前缀、错误 code、错误 requestType、裸 Error、非精确包裹文本、业务错误 DaemonRpcError 全部严禁降级
  const nonFallbackErrors: unknown[] = [
    new DaemonRpcError({
      requestId: "req-double-prefix",
      requestType: "plugin.rpc.invoke.request",
      code: "handler_error",
      error: "Request failed: Request failed: Plugin is not available: paseo-bots",
    }),
    new DaemonRpcError({
      requestId: "req-timeout",
      requestType: "plugin.rpc.invoke.request",
      code: "timeout",
      error: "Request failed: Plugin is not available: paseo-bots",
    }),
    new DaemonRpcError({
      requestId: "req-internal",
      requestType: "plugin.rpc.invoke.request",
      code: "internal_error",
      error: "Request failed: Plugin is not available: paseo-bots",
    }),
    new DaemonRpcError({
      requestId: "req-wrong-type",
      requestType: "agent.create.request",
      code: "handler_error",
      error: "Request failed: Plugin is not available: paseo-bots",
    }),
    new DaemonRpcError({
      requestId: "req-business",
      requestType: "plugin.rpc.invoke.request",
      code: "handler_error",
      error: "Request failed: Model unavailable for bot-alpha",
    }),
    new Error("Plugin is not available: paseo-bots"),
    new Error("Wrapper: Plugin is not available: paseo-bots (retry)"),
  ];

  for (const err of nonFallbackErrors) {
    assert.equal(classifyHostFallbackError(err), null);
    const res = await createPaseoBotSession(baseInput, {
      readOverride: noopRead,
      client: {
        invokeCreateChat: async () => {
          throw err;
        },
      },
    });
    assert.equal(res.status, "error");
  }

  // readOverride 抛出的异常即使伪装为 DaemonRpcError 也绝不触发降级
  const readOverrideErrRes = await createPaseoBotSession(baseInput, {
    readOverride: async () => {
      throw new DaemonRpcError({
        requestId: "req-read-override",
        requestType: "plugin.rpc.invoke.request",
        code: "handler_error",
        error: "Request failed: Plugin is not available: paseo-bots",
      });
    },
    client: {
      invokeCreateChat: async () => {
        throw new Error("should not invoke");
      },
    },
  });
  assert.equal(readOverrideErrRes.status, "error");

  // ok: false 业务错误（MODEL_UNAVAILABLE / BOT_NOT_FOUND / REMOTE_HOST_BOT）绝不降级且脱敏
  for (const code of ["MODEL_UNAVAILABLE", "BOT_NOT_FOUND", "REMOTE_HOST_BOT"] as const) {
    const res = await createPaseoBotSession(baseInput, {
      readOverride: noopRead,
      client: {
        invokeCreateChat: async () => ({
          ok: false,
          errorCode: code,
          error: `failed Authorization: Bearer supersecret999 key=sk-abcdefgh123456`,
        }),
      },
    });
    assert.equal(res.status, "error");
    if (res.status === "error") {
      assert.equal(res.errorCode, code);
      assert.equal(res.error.includes("supersecret999"), false, "严禁回显 Bearer 明文");
      assert.equal(res.error.includes("sk-abcdefgh123456"), false, "严禁回显 sk- 明文");
      assert.match(res.error, /\[REDACTED\]/);
    }
  }

  // P2-1 失契约回包负例（含异 botId 与未知 errorCode）：绝不降级
  const malformedOutputs: unknown[] = [
    null,
    {},
    { ok: true, agentId: "" },
    {
      ok: true,
      agentId: "ag-mismatch",
      workspaceId: "ws-1",
      botId: "bot-other",
      provider: "antigravity",
      model: "gemini-4-neon",
      setupFingerprint: "fp-1",
    },
    { ok: false, error: "missing code" },
    { ok: false, errorCode: "UNKNOWN_CODE", error: "unknown error code" },
  ];
  for (const malformed of malformedOutputs) {
    const res = await createPaseoBotSession(baseInput, {
      readOverride: noopRead,
      client: {
        invokeCreateChat: async () => malformed,
      },
    });
    assert.equal(res.status, "error");
    if (res.status === "error") {
      assert.equal(res.errorCode, "INVALID_RESPONSE");
    }
  }

  // P1-5 协同：createPaseoBotSession 保持 pi/custom-v1 与 opencode + anthropic/claude-sonnet 原样透传
  const capturedOverrides: unknown[] = [];
  for (const ov of [
    { provider: "pi", model: "pi/custom-v1" },
    { provider: "opencode", model: "anthropic/claude-sonnet" },
  ]) {
    const res = await createPaseoBotSession(
      createBotSessionRpc.input.parse({ botId: "bot-alpha", override: ov }),
      {
        readOverride: noopRead,
        client: {
          invokeCreateChat: async (payload) => {
            capturedOverrides.push(payload.override);
            return {
              ok: true,
              agentId: "ag-ov-1",
              workspaceId: "ws-1",
              botId: "bot-alpha",
              provider: ov.provider,
              model: ov.model,
              setupFingerprint: "fp-ov",
            };
          },
        },
      },
    );
    assert.equal(res.status, "created");
  }
  assert.deepEqual(capturedOverrides, [
    { provider: "pi", model: "pi/custom-v1" },
    { provider: "opencode", model: "anthropic/claude-sonnet" },
  ]);

  // 超时 / 连接失败 / 普通异常（含敏感凭据）一律返回 error 并脱敏
  const errorCases: Array<{ err: string; expectedCode: string }> = [
    { err: "Request timed out with Bearer tokensecret123", expectedCode: "RPC_TIMEOUT" },
    { err: "connect ECONNREFUSED 127.0.0.1:6767 sk-proj-999988887777", expectedCode: "DAEMON_CONNECT_FAILED" },
    { err: "Unexpected crash Bearer secretvalue456", expectedCode: "RPC_ERROR" },
  ];
  for (const tc of errorCases) {
    const res = await createPaseoBotSession(baseInput, {
      readOverride: noopRead,
      client: {
        invokeCreateChat: async () => {
          throw new Error(tc.err);
        },
      },
    });
    assert.equal(res.status, "error");
    if (res.status === "error") {
      assert.equal(res.errorCode, tc.expectedCode);
      assert.equal(res.error.includes("tokensecret123"), false);
      assert.equal(res.error.includes("sk-proj-999988887777"), false);
      assert.equal(res.error.includes("secretvalue456"), false);
    }
  }
});

test("resolveLocalDaemonTarget: ownerEndpoint 优先 + config.json 回环回退 + 拒绝非法地址", async (t) => {
  const tempHome = await mkdtemp(join(tmpdir(), "paseo-daemon-target-"));
  t.after(async () => {
    await rm(tempHome, { recursive: true, force: true });
  });

  // 无文件时默认回环 127.0.0.1:6767
  assert.equal(await resolveLocalDaemonTarget(tempHome), "127.0.0.1:6767");

  // config.json 回环回退
  await writeFile(
    join(tempHome, "config.json"),
    JSON.stringify({ daemon: { listen: "localhost:7878" } }),
    "utf8",
  );
  assert.equal(await resolveLocalDaemonTarget(tempHome), "127.0.0.1:7878");

  // 拒绝远程监听地址
  await writeFile(
    join(tempHome, "config.json"),
    JSON.stringify({ daemon: { listen: "192.168.1.9:6767" } }),
    "utf8",
  );
  await assert.rejects(() => resolveLocalDaemonTarget(tempHome), /非回环/);

  // paseo.pid ownerEndpoint 优先
  await writeFile(
    join(tempHome, "paseo.pid"),
    JSON.stringify({ pid: 1234, ownerEndpoint: "/tmp/paseo-owner.sock" }),
    "utf8",
  );
  assert.equal(await resolveLocalDaemonTarget(tempHome), "unix:///tmp/paseo-owner.sock");

  // 拒绝包含路径穿越的 ownerEndpoint
  await writeFile(
    join(tempHome, "paseo.pid"),
    JSON.stringify({ pid: 1234, ownerEndpoint: "/tmp/../evil.sock" }),
    "utf8",
  );
  await assert.rejects(() => resolveLocalDaemonTarget(tempHome), /路径穿越/);

  // P2-3：worker-owner-endpoint.json 存活与启动标记校验
  const nowIso = new Date().toISOString();
  const laterIso = new Date(Date.now() + 1_000).toISOString();
  await writeFile(
    join(tempHome, "config.json"),
    JSON.stringify({ daemon: { listen: "127.0.0.1:7890" } }),
    "utf8",
  );
  await writeFile(
    join(tempHome, "paseo.pid"),
    JSON.stringify({
      pid: 1234,
      serverId: "srv-1",
      listen: "127.0.0.1:7890",
      startedAt: nowIso,
      bootId: "boot-current",
    }),
    "utf8",
  );

  // 已退出 worker PID -> 忽略陈旧端点，回退 config.json 回环地址
  await writeFile(
    join(tempHome, "worker-owner-endpoint.json"),
    JSON.stringify({
      pid: 99999,
      supervisorPid: 1234,
      serverId: "srv-1",
      ownerEndpoint: "/tmp/stale-worker.sock",
      startedAt: laterIso,
      bootId: "boot-current",
    }),
    "utf8",
  );
  assert.equal(
    await resolveLocalDaemonTarget(tempHome, undefined, { isProcessAlive: () => false }),
    "127.0.0.1:7890",
  );

  // 启动标记（bootId）不匹配 -> 忽略陈旧端点，回退回环地址
  await writeFile(
    join(tempHome, "worker-owner-endpoint.json"),
    JSON.stringify({
      pid: 2345,
      supervisorPid: 1234,
      serverId: "srv-1",
      ownerEndpoint: "/tmp/old-boot-worker.sock",
      startedAt: laterIso,
      bootId: "boot-stale",
    }),
    "utf8",
  );
  assert.equal(
    await resolveLocalDaemonTarget(tempHome, undefined, { isProcessAlive: () => true }),
    "127.0.0.1:7890",
  );

  // 启动时间早于 supervisor startedAt -> 忽略陈旧端点，回退回环地址
  await writeFile(
    join(tempHome, "worker-owner-endpoint.json"),
    JSON.stringify({
      pid: 2345,
      supervisorPid: 1234,
      serverId: "srv-1",
      ownerEndpoint: "/tmp/early-worker.sock",
      startedAt: new Date(Date.now() - 10_000).toISOString(),
      bootId: "boot-current",
    }),
    "utf8",
  );
  assert.equal(
    await resolveLocalDaemonTarget(tempHome, undefined, { isProcessAlive: () => true }),
    "127.0.0.1:7890",
  );

  // worker 存活且启动标记一致 -> 正常选用 worker ownerEndpoint
  await writeFile(
    join(tempHome, "worker-owner-endpoint.json"),
    JSON.stringify({
      pid: 2345,
      supervisorPid: 1234,
      serverId: "srv-1",
      ownerEndpoint: "/tmp/live-worker.sock",
      startedAt: laterIso,
      bootId: "boot-current",
    }),
    "utf8",
  );
  assert.equal(
    await resolveLocalDaemonTarget(tempHome, undefined, { isProcessAlive: (pid) => pid === 2345 }),
    "unix:///tmp/live-worker.sock",
  );
});

test("BotsRpcClient: 预热复用长连接、连接失效清缓存重连、宿主 fallback 保活与 dispose() 清理", async () => {
  let createdCount = 0;
  let closedCount = 0;
  let failNextConnect = true;
  let connectedFlag = true;
  let statusListener: ((state: { status: string }) => void) | null = null;
  let invokeBehavior: (pluginId: string, method: string, input: unknown) => Promise<unknown> = async () => ({
    ok: true,
    agentId: "ag-1",
    workspaceId: "ws-1",
    botId: "bot-alpha",
    provider: "antigravity",
    model: "gemini-4-neon",
    setupFingerprint: "fp-1",
  });

  const client = new BotsRpcClient({
    resolveTarget: async () => "unix:///tmp/mock-paseo.sock",
    createClient: (): DaemonRpcClientLike => {
      createdCount += 1;
      const shouldFail = failNextConnect;
      return {
        get isConnected() {
          return connectedFlag;
        },
        async connect() {
          if (shouldFail) {
            throw new Error("initial warmup refused");
          }
          connectedFlag = true;
        },
        async invokePluginRpc(pluginId, method, input) {
          return await invokeBehavior(pluginId, method, input);
        },
        async close() {
          closedCount += 1;
        },
        subscribeConnectionStatus(listener) {
          statusListener = listener;
          return () => {
            if (statusListener === listener) statusListener = null;
          };
        },
      };
    },
  });

  // 1. 预热失败仅静默清理，不抛异常
  client.warmup();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(createdCount, 1);

  // 2. 并发调用走 single-flight，仅建连 1 次并复用
  failNextConnect = false;
  const [r1, r2] = await Promise.all([
    client.invokeCreateChat({ botId: "bot-alpha" }),
    client.invokeCreateChat({ botId: "bot-alpha" }),
  ]);
  assert.equal((r1 as { ok: boolean }).ok, true);
  assert.equal((r2 as { ok: boolean }).ok, true);
  assert.equal(createdCount, 2);

  // 3. 宿主 fallback 结构化错误不应断开长连接
  invokeBehavior = async () => {
    throw new DaemonRpcError({
      requestId: "req-keepalive-1",
      requestType: "plugin.rpc.invoke.request",
      code: "handler_error",
      error: "Request failed: Plugin is not available: paseo-bots",
    });
  };
  await assert.rejects(() => client.invokeCreateChat({ botId: "bot-alpha" }), /Plugin is not available/);
  invokeBehavior = async () => ({ ok: true });
  await client.invokeCreateChat({ botId: "bot-alpha" });
  assert.equal(createdCount, 2, "fallback 报错不应销毁健康长连接");

  // 4. 模拟调用期间连接突然断开失败，应清缓存并在下次调用重连
  invokeBehavior = async () => {
    connectedFlag = false;
    throw new Error("socket hang up");
  };
  await assert.rejects(() => client.invokeCreateChat({ botId: "bot-alpha" }), /socket hang up/);
  invokeBehavior = async () => ({ ok: true });
  await client.invokeCreateChat({ botId: "bot-alpha" });
  assert.equal(createdCount, 3, "断开后应重新建连");

  // 5. 状态切为 disposed 时清理缓存并触发 close
  const closesBeforeDisposeEvent = closedCount;
  const emitStatus = statusListener as ((state: { status: string }) => void) | null;
  assert.ok(emitStatus, "应已订阅连接状态");
  emitStatus({ status: "disposed" });
  assert.equal(closedCount, closesBeforeDisposeEvent + 1);

  // 6. 再次建连后 dispose() 同步释放
  await client.invokeCreateChat({ botId: "bot-alpha" });
  assert.equal(createdCount, 4);
  const closesBeforeStop = closedCount;
  client.dispose();
  assert.equal(closedCount, closesBeforeStop + 1);

  // 7. dispose 后拒绝新建连接（严格返回 error 而非 fallback）
  const afterDisposeRes = await createPaseoBotSession(
    createBotSessionRpc.input.parse({ botId: "bot-alpha" }),
    { client, readOverride: async () => undefined },
  );
  assert.equal(afterDisposeRes.status, "error");
  if (afterDisposeRes.status === "error") {
    assert.equal(afterDisposeRes.errorCode, "DAEMON_CONNECT_FAILED");
  }
});

test("BotsRpcClient P1-2: 建连中途 dispose 与首连超时均立即 close 且绝不误发 RPC", async () => {
  // 场景 A：建连中途 dispose()
  let resolveSlowDisposeConnect!: () => void;
  let disposeCloseCalls = 0;
  let disposeInvokeCalls = 0;
  const disposingClient = new BotsRpcClient({
    resolveTarget: async () => "unix:///tmp/mock-dispose.sock",
    createClient: (): DaemonRpcClientLike => ({
      async connect() {
        await new Promise<void>((resolve) => {
          resolveSlowDisposeConnect = resolve;
        });
      },
      async invokePluginRpc() {
        disposeInvokeCalls += 1;
        return { ok: true };
      },
      async close() {
        disposeCloseCalls += 1;
      },
    }),
  });

  const inFlightDispose = disposingClient.invokeCreateChat({ botId: "bot-alpha" });
  await new Promise((r) => setTimeout(r, 10));
  disposingClient.dispose();
  assert.ok(disposeCloseCalls >= 1, "建连中途 dispose() 必须立即调用 close()");
  await assert.rejects(() => inFlightDispose, /已卸载/);
  resolveSlowDisposeConnect();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(disposeInvokeCalls, 0, "原 connect() 延迟 resolve 后严禁调用 invokePluginRpc");

  // 场景 B：首连超时 + 延迟 resolve + 后续新调用恢复成功
  let attempt = 0;
  let resolveTimedOutConnect!: () => void;
  let timeoutCloseCalls = 0;
  let timedOutInvokeCalls = 0;
  let secondInvokeCalls = 0;
  const timeoutClient = new BotsRpcClient({
    connectTimeoutMs: 30,
    resolveTarget: async () => "unix:///tmp/mock-timeout.sock",
    createClient: (): DaemonRpcClientLike => {
      attempt += 1;
      const curAttempt = attempt;
      return {
        async connect() {
          if (curAttempt === 1) {
            await new Promise<void>((resolve) => {
              resolveTimedOutConnect = resolve;
            });
          }
        },
        async invokePluginRpc() {
          if (curAttempt === 1) {
            timedOutInvokeCalls += 1;
          } else {
            secondInvokeCalls += 1;
          }
          return {
            ok: true,
            agentId: "ag-retry-ok",
            workspaceId: "ws-retry",
            botId: "bot-alpha",
            provider: "antigravity",
            model: "gemini-4-neon",
            setupFingerprint: "fp-retry",
          };
        },
        async close() {
          if (curAttempt === 1) {
            timeoutCloseCalls += 1;
          }
        },
      };
    },
  });

  const timeoutRes = await createPaseoBotSession(
    createBotSessionRpc.input.parse({ botId: "bot-alpha" }),
    { client: timeoutClient, readOverride: async () => undefined },
  );
  assert.equal(timeoutRes.status, "error");
  if (timeoutRes.status === "error") {
    assert.equal(timeoutRes.errorCode, "DAEMON_CONNECT_FAILED");
  }
  assert.ok(timeoutCloseCalls >= 1, "首连超时必须立即调用 close()");

  resolveTimedOutConnect();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(timedOutInvokeCalls, 0, "超时后原慢 connect() 延迟 resolve 严禁调用 invokePluginRpc");

  const recoveredRes = await createPaseoBotSession(
    createBotSessionRpc.input.parse({ botId: "bot-alpha" }),
    { client: timeoutClient, readOverride: async () => undefined },
  );
  assert.equal(recoveredRes.status, "created");
  assert.equal(attempt, 2, "后续调用应重新创建新 client");
  assert.equal(secondInvokeCalls, 1);
  timeoutClient.dispose();
});

test("tryUnifiedBotSession 与源码接线守卫: created/error/fallback/local/remote 完整分流", async (t) => {
  const stubDir = await mkdtemp(join(tmpdir(), "paseo-unified-bot-stubs-"));
  const writeStub = (name: string, code: string) => {
    const file = join(stubDir, name);
    return writeFile(file, code, "utf8").then(() => pathToFileURL(file).href);
  };
  const baseRnStubUrl = new URL("./helpers/react-native-stub.ts", import.meta.url).href;
  const [reactStub, jsxStub, rnStub, rqStub, clientStub, uiStub] = await Promise.all([
    writeStub(
      "react.ts",
      [
        "export const Fragment = Symbol.for('react.fragment');",
        "export const useCallback = <T,>(fn: T): T => fn;",
        "export const useEffect = () => {};",
        "export const useLayoutEffect = () => {};",
        "export const useMemo = <T,>(fn: () => T): T => fn();",
        "export const useRef = <T,>(v: T) => ({ current: v });",
        "export const useState = <T,>(v: T | (() => T)): [T, () => void] => [typeof v === 'function' ? (v as () => T)() : v, () => {}];",
        "export const useSyncExternalStore = <T,>(_sub: unknown, get: () => T): T => get();",
        "export default { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore };",
      ].join("\n"),
    ),
    writeStub(
      "jsx.ts",
      [
        "export const Fragment = Symbol.for('react.fragment');",
        "export function jsx(type: unknown, props: Record<string, unknown> | null, key?: string) { return { type, key: key ?? null, props: props ?? {} }; }",
        "export const jsxs = jsx;",
        "export const jsxDEV = jsx;",
      ].join("\n"),
    ),
    writeStub(
      "rn.ts",
      [
        `export * from ${JSON.stringify(baseRnStubUrl)};`,
        "export const Pressable = function Pressable(props: Record<string, unknown>) { return { type: 'Pressable', props }; };",
        "export const Text = function Text(props: Record<string, unknown>) { return { type: 'Text', props }; };",
        "export const View = function View(props: Record<string, unknown>) { return { type: 'View', props }; };",
        "export const ScrollView = function ScrollView(props: Record<string, unknown>) { return { type: 'ScrollView', props }; };",
        "export const TextInput = function TextInput(props: Record<string, unknown>) { return { type: 'TextInput', props }; };",
        "export const StyleSheet = { create: <T,>(s: T): T => s };",
        "export const Animated = { Value: class { constructor(public v: number) {} interpolate() { return 0; } }, View: 'AnimatedView', loop: () => ({ start() {}, stop() {} }), timing: () => ({}) };",
        "export const Easing = { linear: () => 0 };",
      ].join("\n"),
    ),
    writeStub(
      "rq.ts",
      "export const useQuery = () => ({ data: undefined }); export const useQueryClient = () => ({ invalidateQueries: async () => {} });",
    ),
    writeStub(
      "client.ts",
      [
        "export const getPaseoClient = () => ({});",
        "export const useAgents = () => [];",
        "export const useHosts = () => [];",
        "export const usePaseo = () => ({});",
        "export const useProjects = () => [];",
        "export const useRpc = () => async () => ({});",
        "export const useSubscription = () => {};",
        "export const useWorkspaces = () => [];",
      ].join("\n"),
    ),
    writeStub(
      "ui.ts",
      [
        "export const Icon = function Icon(props: Record<string, unknown>) { return { type: 'Icon', props }; };",
        "export const Modal = Object.assign(function Modal(props: Record<string, unknown>) { return { type: 'Modal', props }; }, { Content: function ModalContent(props: Record<string, unknown>) { return { type: 'ModalContent', props }; } });",
        "export const ScrollView = function ScrollView(props: Record<string, unknown>) { return { type: 'ScrollView', props }; };",
        "export const TextInput = function TextInput(props: Record<string, unknown>) { return { type: 'TextInput', props }; };",
        "export const useToast = () => ({ show: () => {} });",
      ].join("\n"),
    ),
  ]);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react") return { url: reactStub, shortCircuit: true };
      if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") return { url: jsxStub, shortCircuit: true };
      if (specifier === "react-native") return { url: rnStub, shortCircuit: true };
      if (specifier === "@tanstack/react-query") return { url: rqStub, shortCircuit: true };
      if (specifier === "@getpaseo/plugin/client") return { url: clientStub, shortCircuit: true };
      if (specifier === "@getpaseo/plugin/client/ui") return { url: uiStub, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  t.after(async () => {
    hooks.deregister();
    await rm(stubDir, { recursive: true, force: true });
  });

  const { tryUnifiedBotSession } = await import("../client/sidebar/MultiRepoSidebar");

  // 1. created：导航到真实返回的 agentId（支持真实本机 selfServerId !== "local"）
  const createdCalls: Array<{ agentId: string; hostId: string }> = [];
  const rpcInputs: unknown[] = [];
  const createdOutcome = await tryUnifiedBotSession({
    bot: makePaseoBotEntry({ id: "entry-alpha", paseoBotsId: "bot-alpha" }),
    matchedWs: { id: "ws-bot-1", hostId: "srv-local-1" },
    currentHostId: "srv-local-1",
    selfServerId: "srv-local-1",
    dailyCategory: "bot",
    taskTrack: "daily",
    createBotSession: async (input) => {
      rpcInputs.push(input);
      return {
        status: "created",
        agentId: "ag-real-99",
        workspaceId: "ws-bot-1",
        botId: "bot-alpha",
        provider: "antigravity",
        model: "gemini-4-neon",
        setupFingerprint: "fp-99",
      };
    },
    onCreated: (agentId, targetHostId) => createdCalls.push({ agentId, hostId: targetHostId }),
    onError: () => {
      throw new Error("should not call onError");
    },
  });
  assert.equal(createdOutcome, "handled");
  assert.deepEqual(createdCalls, [{ agentId: "ag-real-99", hostId: "srv-local-1" }]);
  assert.deepEqual(rpcInputs[0], {
    botId: "bot-alpha",
    entryId: "entry-alpha",
    workspaceId: "ws-bot-1",
    dailyCategory: "bot",
    taskTrack: "daily",
  });

  // 2. error：弹错并返回 handled，禁止降级
  const errorMessages: string[] = [];
  const errOutcome = await tryUnifiedBotSession({
    bot: makePaseoBotEntry(),
    currentHostId: "local",
    dailyCategory: "bot",
    taskTrack: "rd",
    createBotSession: async () => ({
      status: "error",
      errorCode: "MODEL_UNAVAILABLE",
      error: "模型不可用",
    }),
    onCreated: () => {
      throw new Error("should not navigate on error");
    },
    onError: (msg) => errorMessages.push(msg),
  });
  assert.equal(errOutcome, "handled");
  assert.deepEqual(errorMessages, ["模型不可用"]);

  // 3. 失契约回包：弹错并返回 handled，禁止降级
  const malformedErrors: string[] = [];
  const malformedOutcome = await tryUnifiedBotSession({
    bot: makePaseoBotEntry(),
    currentHostId: "local",
    dailyCategory: "bot",
    taskTrack: "daily",
    createBotSession: async () => ({} as never),
    onCreated: () => {
      throw new Error("should not navigate on malformed");
    },
    onError: (msg) => malformedErrors.push(msg),
  });
  assert.equal(malformedOutcome, "handled");
  assert.equal(malformedErrors.length, 1);

  // 4. fallback：输出告警并返回 fallback
  const warnings: string[] = [];
  const fbOutcome = await tryUnifiedBotSession({
    bot: makePaseoBotEntry(),
    currentHostId: null,
    dailyCategory: "weekly_report",
    taskTrack: "daily",
    createBotSession: async () => ({
      status: "fallback",
      reason: "plugin_unavailable",
      detail: "Plugin is not available: paseo-bots",
    }),
    onCreated: () => {
      throw new Error("should not navigate on fallback");
    },
    onError: () => {
      throw new Error("should not error on fallback");
    },
    warn: (msg) => warnings.push(msg),
  });
  assert.equal(fbOutcome, "fallback");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /plugin_unavailable/);

  // 5. source: "local" 跳过统一 RPC
  let rpcCalled = false;
  const localOutcome = await tryUnifiedBotSession({
    bot: makePaseoBotEntry({ source: "local", paseoBotsId: undefined }),
    currentHostId: "local",
    dailyCategory: "bot",
    taskTrack: "daily",
    createBotSession: async () => {
      rpcCalled = true;
      return { status: "error", errorCode: "UNEXPECTED", error: "unexpected" };
    },
    onCreated: () => {},
    onError: () => {},
  });
  assert.equal(localOutcome, "skip");
  assert.equal(rpcCalled, false);

  // 6. 远端 currentHostId 跳过统一 RPC
  const remoteOutcome = await tryUnifiedBotSession({
    bot: makePaseoBotEntry(),
    currentHostId: "host-remote-2",
    selfServerId: "srv-local-1",
    dailyCategory: "bot",
    taskTrack: "daily",
    createBotSession: async () => {
      rpcCalled = true;
      return { status: "error", errorCode: "UNEXPECTED", error: "unexpected" };
    },
    onCreated: () => {},
    onError: () => {},
  });
  assert.equal(remoteOutcome, "skip");
  assert.equal(rpcCalled, false);

  // 7. 源码守卫：index.server.ts 与 MultiRepoSidebar.tsx 接线完整且复位锁完好
  const pluginRoot = resolve(import.meta.dirname, "..");
  const [serverSrc, sidebarSrc] = await Promise.all([
    readFile(join(pluginRoot, "index.server.ts"), "utf8"),
    readFile(join(pluginRoot, "client", "sidebar", "MultiRepoSidebar.tsx"), "utf8"),
  ]);
  assert.match(serverSrc, /botsRpcClient\.warmup\(\)/);
  assert.match(serverSrc, /botsRpcClient\.dispose\(\)/);
  assert.match(serverSrc, /handleRpc\(createBotSessionRpc,[\s\S]*?return await createPaseoBotSession\(/);
  assert.match(sidebarSrc, /useRpc\(createBotSessionRpc\)/);
  const newBotStart = sidebarSrc.indexOf("const handleNewBotSession = useCallback(");
  const newBotEnd = sidebarSrc.indexOf("const handleCreateBotSubmit = useCallback(", newBotStart);
  assert.ok(newBotStart > 0 && newBotEnd > newBotStart);
  const newBotBody = sidebarSrc.slice(newBotStart, newBotEnd);
  assert.match(newBotBody, /tryUnifiedBotSession\(/);
  assert.match(newBotBody, /if \(unifiedOutcome === "handled"\)/);
  assert.match(newBotBody, /inFlightBotSessionRef\.current = false/);
  assert.match(newBotBody, /setCreatingBotId\(null\)/);
  assert.equal(newBotBody.includes("setWorkspaceMetadataSafely("), false);
});
