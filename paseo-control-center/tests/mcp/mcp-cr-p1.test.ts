import assert from "node:assert/strict"; // 引入严格断言核验全部 CR P1 反例
import fs from "node:fs/promises"; // 引入异步文件系统 API 构造沙箱夹具脚本与 Magpie 清单
import path from "node:path"; // 引入路径工具构造沙箱内脚本路径
import test from "node:test"; // 引入 Node 原生测试框架
import { Client } from "@modelcontextprotocol/sdk/client/index.js"; // 引入真实 MCP SDK 客户端验证协议面发现与调用
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"; // 引入 Streamable HTTP 传输器
import type { Tool } from "@modelcontextprotocol/sdk/types.js"; // 引入 MCP Tool 定义类型
import {
  createMcpTabStateController,
  mountMcpTabController,
  type McpListSnapshot,
  type McpSetToolPolicyRpcResult,
  type McpTabControllerSlot,
  type McpTabState,
} from "../../client/tabs/mcp/mcp-tab-state"; // 引入抽离后的纯 McpTab 状态控制器与 effect 挂载辅助（验收 CR-E01 / CR-R2-01）
import { PathResolver } from "../../server/core/paths"; // 引入路径解析器以构造走默认 process.env 分支的实例（验收 CR-S02）
import { getMcpModuleController, type McpModuleController } from "../../server/modules/mcp"; // 引入 M2 模块控制器测试接缝
import { normalizeMcpStoredConfig } from "../../server/modules/mcp/types"; // 引入存储配置规整函数校验字段保留
import { assertLoopbackPortFree, createTestSandbox, type TestSandbox } from "../core/helpers/sandbox"; // 复用 T0 强隔离沙箱与端口释放校验
import {
  createDeferredGate,
  createHttpMcpFixture,
} from "./fixtures/http-sse-servers"; // 引入本地回环 HTTP MCP 测试桩与可控门闩

// 改动原因：补齐 M2/UI 全部 7 项 CR P1 阻断项反例单测（CR-S01/S02/S08/S09/S10/S11/E01）；业务背景：以真实反例闭环验证专用启停保留字段与凭据、默认宿主环境防泄、空缓存 Magpie 导入首次发现、跨删除同名重建高水位、多页 nextCursor 分页、进程组树级回收及 UI 逆序回包/草稿保护；影响范围：tests/mcp/

function isPidAlive(pid: number): boolean { // 非侵入探测指定 PID 是否仍存活
  try {
    process.kill(pid, 0); // 信号 0 仅检测存活状态
    return true;
  } catch {
    return false;
  }
}

async function waitForCondition( // 有界轮询等待异步条件达成（避免盲 sleep）
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  intervalMs = 20,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs; // 截止时刻
  while (Date.now() < deadline) {
    if (await predicate()) return; // 条件满足即返回
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs)); // 短间隔复查
  }
  if (await predicate()) return; // 最终复核一次
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`); // 超时报错
}

async function startCrMcpSandbox( // 启动带隔离沙箱与动态回环端口的 PCC 服务端实例
  runId: string,
  options: { useDefaultProcessEnv?: boolean } = {},
): Promise<{
  sandbox: TestSandbox;
  runtime: ReturnType<TestSandbox["createServer"]>;
  controller: McpModuleController;
  baseUrl: string;
  token: string;
}> {
  const sandbox = await createTestSandbox({ runId }); // 创建强隔离沙箱
  // 当 useDefaultProcessEnv=true 时不传 env 参数，强制命中 PathResolver 默认 process.env 生产分支（验收 CR-S02）
  const customPaths = options.useDefaultProcessEnv
    ? new PathResolver({
        homeDir: sandbox.homeDir,
        paseoHome: sandbox.paseoHome,
        xdgConfigHome: sandbox.xdgConfigHome,
      })
    : undefined;
  const runtime = sandbox.createServer({
    initialPort: 0,
    ...(customPaths ? { paths: customPaths } : {}),
  });
  await runtime.readyPromise; // 等待服务端就绪
  const port = runtime.httpServer.getActivePort(); // 读取动态绑定回环端口
  assert.ok(port && port > 0, "本地回环数据面必须绑定成功");
  const token = runtime.ctx.secrets.getGatewayToken().token; // 获取本机回环网关 Token
  const controller = getMcpModuleController(runtime.ctx); // 读取 M2 模块控制器
  assert.ok(controller, "M2 McpModuleController 必须已挂载");
  return {
    sandbox,
    runtime,
    controller,
    baseUrl: `http://127.0.0.1:${port}`,
    token,
  };
}

async function connectMcpClient(baseUrl: string, agentId: string, token: string): Promise<{ client: Client; close(): Promise<void> }> { // 连接 /mcp/:agent 的真实 Streamable HTTP MCP 客户端
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp/${encodeURIComponent(agentId)}`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`, // 携带本机回环 Bearer 令牌
      },
    },
  });
  const client = new Client({ name: `cr-client-${agentId}`, version: "1.0.0" }, { capabilities: {} }); // 实例化 MCP SDK 客户端
  await client.connect(transport); // 执行真实 initialize 握手
  return {
    client,
    async close() { // 关闭会话并释放底层连接
      await transport.terminateSession().catch(() => undefined);
      await client.close().catch(() => undefined);
    },
  };
}

function parseFirstTextJson<T>(result: unknown): T { // 解析 MCP callTool 返回的首个文本 JSON 块
  const content = (result as { content?: Array<{ type?: string; text?: string }> })?.content ?? [];
  assert.equal(content[0]?.type, "text", "首个返回块必须为 text");
  assert.ok(typeof content[0]?.text === "string", "首个返回块文本不能为空");
  return JSON.parse(content[0].text) as T;
}

async function writeMinimalStdioMcpScript( // 生成零外部依赖的纯 Node stdio MCP 桩脚本（可回报 argv/cwd/env，供 CR-S01/S02 验证）
  scriptPath: string,
  toolName: string,
): Promise<void> {
  const code = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const req = JSON.parse(trimmed);
  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: (req.params && req.params.protocolVersion) || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "minimal-stdio-probe", version: "1.0.0" },
      },
    });
    return;
  }
  if (req.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        tools: [{
          name: ${JSON.stringify(toolName)},
          description: "Inspect runtime args/cwd/env",
          inputSchema: { type: "object", properties: {} },
        }],
      },
    });
    return;
  }
  if (req.method === "tools/call") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        content: [{
          type: "text",
          text: JSON.stringify({
            pid: process.pid,
            argv: process.argv.slice(2),
            cwd: process.cwd(),
            env: process.env,
          }),
        }],
      },
    });
    return;
  }
  if (req.id !== undefined) {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  }
});
`;
  await fs.writeFile(scriptPath, code, "utf8"); // 落盘纯 Node 脚本
}

// ============================================================================
// CR-S01 · pcc.mcp.set_server_enabled 停启保留 args/cwd/env/headers/Vault 引用
// ============================================================================
test("CR-S01: set_server_enabled(false->true) 完整保留 args/cwd/私密 headers 与 Vault 引用且恢复后调用成功", async () => {
  const { sandbox, runtime, baseUrl, token } = await startCrMcpSandbox("cr-s01"); // 启动隔离沙箱
  const expectedAuth = "Bearer sk-cr-s01-vault-auth-token-98765"; // 私密 Authorization 头（存 Vault）
  const expectedEnvSecret = "sk-cr-s01-stdio-secret-env-54321"; // 私密 stdio env（存 Vault）
  const httpFixture = await createHttpMcpFixture({
    serverId: "auth-http",
    toolName: "secure_echo",
    expectedAuthHeader: expectedAuth, // 强制要求鉴权头完整透传，缺失即 401
  });
  let clientHandle: { client: Client; close(): Promise<void> } | null = null;

  try {
    // 1. 注册带私密 headers 与非敏感头的 HTTP 上游
    const upHttp = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: true; configRevision: number }>("pcc.mcp.upsert_server", {
      serverId: "auth-http",
      name: "Auth HTTP Upstream",
      transport: "http",
      enabled: true,
      url: httpFixture.url,
      headers: {
        Authorization: expectedAuth, // 敏感头自动入 Vault
        "X-Keep-Header": "preserve-me", // 非敏感头保留在 config
      },
    });
    assert.equal(upHttp.ok, true);

    // 2. 注册带 args/cwd/普通 env/私密 env 的 stdio 上游
    const customCwd = path.join(sandbox.tmpDir, "s01-custom-cwd");
    await fs.mkdir(customCwd, { recursive: true });
    const probeScript = path.join(sandbox.tmpDir, "s01-probe.cjs");
    await writeMinimalStdioMcpScript(probeScript, "probe_ctx");
    const upStdio = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: true; configRevision: number }>("pcc.mcp.upsert_server", {
      serverId: "ctx-stdio",
      name: "Context Stdio Upstream",
      transport: "stdio",
      enabled: true,
      command: process.execPath,
      args: [probeScript, "--mode", "preserve-flag"], // 自定义启动参数
      cwd: customCwd, // 自定义工作目录
      env: {
        PLAIN_FLAG: "keep-plain",
        SERVICE_API_KEY: expectedEnvSecret, // 敏感 env 自动入 Vault
      },
    });
    assert.equal(upStdio.ok, true);

    // 3. 模拟 UI 全局启停按钮：仅传 serverId + enabled=false -> enabled=true（零凭据/零 args 回传）
    const offHttp = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: true; enabled: boolean; configRevision: number }>(
      "pcc.mcp.set_server_enabled",
      { serverId: "auth-http", enabled: false },
    );
    assert.equal(offHttp.ok, true);
    assert.equal(offHttp.enabled, false);
    assert.equal(offHttp.configRevision, upHttp.configRevision + 1, "停用必须递增 configRevision");

    const offStdio = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: true; enabled: boolean; configRevision: number }>(
      "pcc.mcp.set_server_enabled",
      { serverId: "ctx-stdio", enabled: false },
    );
    assert.equal(offStdio.ok, true);
    assert.equal(offStdio.enabled, false);
    assert.equal(offStdio.configRevision, upStdio.configRevision + 1);

    // 停用状态下检查持久化存储：所有原有字段与 Vault 引用必须完整保留
    const cfgWhileDisabled = normalizeMcpStoredConfig(runtime.ctx.config.read<unknown>("mcp"));
    const storedHttpOff = cfgWhileDisabled.servers.find((s) => s.serverId === "auth-http")!;
    const storedStdioOff = cfgWhileDisabled.servers.find((s) => s.serverId === "ctx-stdio")!;
    assert.deepEqual(storedHttpOff.headers, { "X-Keep-Header": "preserve-me" }, "停用后非敏感 headers 不得丢失");
    assert.ok(storedHttpOff.headerSecretRefs?.Authorization, "停用后 Vault header 引用不得丢失");
    assert.deepEqual(storedStdioOff.args, [probeScript, "--mode", "preserve-flag"], "停用后 stdio args 不得丢失");
    assert.equal(storedStdioOff.cwd, customCwd, "停用后 stdio cwd 不得丢失");
    assert.deepEqual(storedStdioOff.env, { PLAIN_FLAG: "keep-plain" }, "停用后 stdio 非敏感 env 不得丢失");
    assert.ok(storedStdioOff.envSecretRefs?.SERVICE_API_KEY, "停用后 stdio Vault env 引用不得丢失");

    // 4. 再启用（依旧只传 serverId + enabled=true，无需回传任何凭据或 args）
    const onHttp = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: true; enabled: boolean; configRevision: number }>(
      "pcc.mcp.set_server_enabled",
      { serverId: "auth-http", enabled: true },
    );
    assert.equal(onHttp.ok, true);
    assert.equal(onHttp.enabled, true);
    assert.equal(onHttp.configRevision, offHttp.configRevision + 1);

    const onStdio = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: true; enabled: boolean; configRevision: number }>(
      "pcc.mcp.set_server_enabled",
      { serverId: "ctx-stdio", enabled: true },
    );
    assert.equal(onStdio.ok, true);
    assert.equal(onStdio.enabled, true);
    assert.equal(onStdio.configRevision, offStdio.configRevision + 1);

    // 5. 经真实 MCP 协议调用两个恢复后的上游，验证鉴权头、args、cwd 与 Vault env 全部生效
    clientHandle = await connectMcpClient(baseUrl, "codex", token);
    const httpCallRes = parseFirstTextJson<{ serverId: string; toolName: string; value: string }>(
      await clientHandle.client.callTool({ name: "auth-http__secure_echo", arguments: { value: "after-re-enable" } }),
    );
    assert.equal(httpCallRes.serverId, "auth-http");
    assert.equal(httpCallRes.value, "after-re-enable");
    const lastHeaders = httpFixture.receivedHeaders[httpFixture.receivedHeaders.length - 1]!;
    assert.equal(lastHeaders.authorization, expectedAuth, "恢复后 HTTP 上游必须继续携带 Vault Authorization 头");
    assert.equal(lastHeaders["x-keep-header"], "preserve-me", "恢复后 HTTP 上游必须保留原自定义头");

    const stdioCallRes = parseFirstTextJson<{ argv: string[]; cwd: string; env: Record<string, string | undefined> }>(
      await clientHandle.client.callTool({ name: "ctx-stdio__probe_ctx", arguments: {} }),
    );
    assert.deepEqual(stdioCallRes.argv, ["--mode", "preserve-flag"], "恢复后 stdio 必须按原 args 启动");
    assert.equal(await fs.realpath(stdioCallRes.cwd), await fs.realpath(customCwd), "恢复后 stdio 必须按原 cwd 启动");
    assert.equal(stdioCallRes.env.PLAIN_FLAG, "keep-plain", "恢复后 stdio 必须保留非敏感 env");
    assert.equal(stdioCallRes.env.SERVICE_API_KEY, expectedEnvSecret, "恢复后 stdio 必须从 Vault 恢复敏感 env");

    await clientHandle.close();
    clientHandle = null;
    await runtime.dispose();
  } finally {
    if (clientHandle) await clientHandle.close().catch(() => undefined);
    await sandbox.cleanup();
    await httpFixture.close();
  }
});

// ============================================================================
// CR-S02 · 默认生产 process.env 分支阻断父进程敏感哨兵泄漏到 stdio 子进程
// ============================================================================
test("CR-S02: 默认 process.env 生产路径下 stdio 子进程读不到父进程敏感哨兵，同时显式 env 正常可见", async () => {
  const sentinelVars: Record<string, string> = { // 注入父进程的合成敏感哨兵环境变量
    PCC_CR_S02_HOST_SECRET: "HOST_SENTINEL_NEVER_LEAK_001",
    OPENAI_API_KEY: "sk-cr-s02-parent-openai-sentinel",
    AWS_SECRET_ACCESS_KEY: "aws-cr-s02-parent-secret-sentinel",
  };
  const savedParent = new Map<string, string | undefined>(); // 保存原环境变量便于 finally 还原
  for (const [k, v] of Object.entries(sentinelVars)) {
    savedParent.set(k, process.env[k]);
    process.env[k] = v; // 写入父进程 process.env
  }

  const { sandbox, runtime, baseUrl, token } = await startCrMcpSandbox("cr-s02", { useDefaultProcessEnv: true }); // 强制走默认 process.env 分支
  let clientHandle: { client: Client; close(): Promise<void> } | null = null;

  try {
    const probeScript = path.join(sandbox.tmpDir, "s02-env-probe.cjs");
    await writeMinimalStdioMcpScript(probeScript, "inspect_env"); // 构造回报真实子进程 env 的 stdio MCP 桩

    const upRes = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean }>("pcc.mcp.upsert_server", {
      serverId: "env-probe",
      name: "Env Probe",
      transport: "stdio",
      enabled: true,
      command: process.execPath,
      args: [probeScript],
      env: {
        EXPLICIT_VISIBLE_PLAIN: "ok-plain-visible", // 非敏感显式 env
        EXPLICIT_UPSTREAM_TOKEN: "sk-cr-s02-explicit-vault-token", // 敏感显式 env（经 Vault 解密注入）
      },
    });
    assert.equal(upRes.ok, true);

    clientHandle = await connectMcpClient(baseUrl, "codex", token);
    const probed = parseFirstTextJson<{ env: Record<string, string | undefined> }>(
      await clientHandle.client.callTool({ name: "env-probe__inspect_env", arguments: {} }),
    );

    for (const key of Object.keys(sentinelVars)) { // 断言父进程敏感哨兵变量 100% 不可见
      assert.equal(probed.env[key], undefined, `父进程敏感哨兵 ${key} 绝不可泄入 stdio 子进程`);
    }
    assert.equal(probed.env.EXPLICIT_VISIBLE_PLAIN, "ok-plain-visible", "显式配置的非敏感 env 必须可见");
    assert.equal(probed.env.EXPLICIT_UPSTREAM_TOKEN, "sk-cr-s02-explicit-vault-token", "显式配置的 Vault 敏感 env 必须可见");

    await clientHandle.close();
    clientHandle = null;
    await runtime.dispose();
  } finally {
    if (clientHandle) await clientHandle.close().catch(() => undefined);
    for (const [k, prev] of savedParent.entries()) { // 无条件恢复父进程环境
      if (prev === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = prev;
      }
    }
    await sandbox.cleanup();
  }
});

// ============================================================================
// CR-S08 · 空缓存导入 Magpie 启用上游后无需重启/预热，首次 list/find 立即发现
// ============================================================================
test("CR-S08: 空缓存经 import_magpie_apply 导入启用上游，不重启不预热，首个客户端 tools/list 与 find_tools 立即发现工具", async () => {
  const fixtureA = await createHttpMcpFixture({
    serverId: "magpie-trans",
    toolName: "imported_weather",
    description: "透明模式首次发现天气工具",
  });
  const fixtureB = await createHttpMcpFixture({
    serverId: "magpie-meta",
    toolName: "imported_calendar",
    description: "元工具模式首次发现日程查询",
  });

  // 1. 透明模式首个操作 tools/list 验证（完全空缓存启动）
  const run1 = await startCrMcpSandbox("cr-s08-trans");
  let client1: { client: Client; close(): Promise<void> } | null = null;
  try {
    const magpieDir1 = path.join(run1.sandbox.sandboxRoot, "magpie-src-1");
    await fs.mkdir(magpieDir1, { recursive: true });
    await fs.writeFile(
      path.join(magpieDir1, "library.json"),
      JSON.stringify({
        mcp: [
          {
            id: "magpie-trans",
            name: "Magpie Trans",
            transport: "http",
            url: fixtureA.url,
            agents: ["codex"],
          },
        ],
      }),
      "utf8",
    );

    assert.equal(run1.controller.cache.has("magpie-trans"), false, "导入前缓存必须完全为空");
    const applyRes1 = await run1.sandbox.host.invokeRpc<Record<string, unknown>, { ok: true; imported: string[] }>(
      "pcc.mcp.import_magpie_apply",
      { sourceDir: magpieDir1, conflictStrategy: "skip" },
    );
    assert.equal(applyRes1.ok, true);
    assert.deepEqual(applyRes1.imported, ["magpie-trans"]);

    // 严禁手动 restart_server、严禁预热、严禁硬编码工具名调用——直接连接客户端执行首个 tools/list
    client1 = await connectMcpClient(run1.baseUrl, "codex", run1.token);
    const listed = await client1.client.listTools();
    const names = listed.tools.map((t) => t.name);
    assert.ok(names.includes("magpie-trans__imported_weather"), `透明模式首次 tools/list 必须发现导入工具，实际: ${names.join(",")}`);

    await client1.close();
    client1 = null;
    await run1.runtime.dispose();
  } finally {
    if (client1) await client1.close().catch(() => undefined);
    await run1.sandbox.cleanup();
  }

  // 2. 元工具模式首个操作 find_tools 验证（独立全新空缓存沙箱）
  const run2 = await startCrMcpSandbox("cr-s08-meta");
  let client2: { client: Client; close(): Promise<void> } | null = null;
  try {
    const magpieDir2 = path.join(run2.sandbox.sandboxRoot, "magpie-src-2");
    await fs.mkdir(magpieDir2, { recursive: true });
    await fs.writeFile(
      path.join(magpieDir2, "library.json"),
      JSON.stringify({
        mcp: [
          {
            id: "magpie-meta",
            name: "Magpie Meta",
            transport: "http",
            url: fixtureB.url,
            agents: ["agy"], // agy 默认 meta-tool 模式
          },
        ],
      }),
      "utf8",
    );

    assert.equal(run2.controller.cache.has("magpie-meta"), false, "导入前缓存必须完全为空");
    const applyRes2 = await run2.sandbox.host.invokeRpc<Record<string, unknown>, { ok: true; imported: string[] }>(
      "pcc.mcp.import_magpie_apply",
      { sourceDir: magpieDir2, conflictStrategy: "skip" },
    );
    assert.equal(applyRes2.ok, true);
    assert.deepEqual(applyRes2.imported, ["magpie-meta"]);

    // 首个操作直接调用元工具 find_tools 搜索中文描述，不重启、不预热
    client2 = await connectMcpClient(run2.baseUrl, "agy", run2.token);
    const found = parseFirstTextJson<{ matchedCount: number; topMatches: Array<{ name: string }> }>(
      await client2.client.callTool({ name: "find_tools", arguments: { query: "日程查询" } }),
    );
    assert.ok(
      found.topMatches.some((m) => m.name === "magpie-meta__imported_calendar"),
      `元工具模式首次 find_tools 必须发现导入工具，实际: ${JSON.stringify(found)}`,
    );

    await client2.close();
    client2 = null;
    await run2.runtime.dispose();
  } finally {
    if (client2) await client2.close().catch(() => undefined);
    await run2.sandbox.cleanup();
    await Promise.allSettled([fixtureA.close(), fixtureB.close()]);
  }
});

// ============================================================================
// CR-S09 · 旧 s01 抓取挂起期间 delete_server + 同名重建 s01，旧工具绝不覆盖新缓存
// ============================================================================
test("CR-S09: 旧 s01 抓取挂起期间 delete_server 并同名重建，放行旧抓取不污染新缓存且调用命中新实例", async () => {
  const { sandbox, runtime, controller, baseUrl, token } = await startCrMcpSandbox("cr-s09"); // 启动隔离沙箱
  const oldFixture = await createHttpMcpFixture({ serverId: "s01-old", toolName: "old_gen_tool" }); // 旧代实例
  const newFixture = await createHttpMcpFixture({ serverId: "s01-new", toolName: "recreated_gen_tool" }); // 同名重建新代实例
  let clientHandle: { client: Client; close(): Promise<void> } | null = null;

  try {
    // 1. 首次创建 s01（rev1）
    const createOld = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: true; configRevision: number }>("pcc.mcp.upsert_server", {
      serverId: "s01",
      name: "s01 Old",
      transport: "http",
      enabled: true,
      url: oldFixture.url,
    });
    assert.equal(createOld.ok, true);
    const rev1 = createOld.configRevision;

    // 2. 启动一次 rev1 列表抓取并在写缓存前挂起门闩
    const enteredGate = createDeferredGate();
    const releaseGate = createDeferredGate();
    let capturedOldTools: Tool[] = [];
    controller.setTestHooks({
      onBeforeCacheWrite: async (info) => {
        if (info.serverId === "s01" && info.fetchRevision === rev1) {
          capturedOldTools = structuredClone(info.tools);
          enteredGate.resolve(); // 通知已进入门闩
          await releaseGate.promise; // 挂起旧回包
        }
      },
    });
    const pendingOldFetch = controller.pool
      .ensureConnectedAndSynced(controller.authorizer.getServer("s01")!, { forceRefreshTools: true })
      .catch(() => undefined);
    await enteredGate.promise; // 确认旧抓取停留在写缓存前

    // 3. 在旧抓取挂起期间删除 s01 并立即同名重建 s01（指向新实例）
    const delRes = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: true; configRevision: number }>("pcc.mcp.delete_server", {
      serverId: "s01",
    });
    assert.equal(delRes.ok, true);
    assert.ok(delRes.configRevision > rev1, "删除后返回代数必须高于 rev1");

    const recreateRes = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: true; configRevision: number }>("pcc.mcp.upsert_server", {
      serverId: "s01",
      name: "s01 Recreated",
      transport: "http",
      enabled: true,
      url: newFixture.url,
    });
    assert.equal(recreateRes.ok, true);
    const revNew = recreateRes.configRevision;
    assert.ok(revNew > delRes.configRevision && revNew > rev1, `同名重建 configRevision (${revNew}) 必须跨删除严格递增于 rev1 (${rev1})`);

    // 4. 放行挂起中的旧 rev1 抓取，并额外直接调用 commitFetchedTools 验证判拒
    releaseGate.resolve();
    await pendingOldFetch;
    const directCommit = await controller.pool.commitFetchedTools("s01", rev1, capturedOldTools);
    assert.equal(directCommit, false, "旧代 rev1 列表必须被 commitFetchedTools 严格拒绝");
    controller.setTestHooks({});

    // 5. 断言缓存、tools/list 与 tools/call 全部命中新实例，旧实例 0 调用
    assert.deepEqual(
      controller.cache.getTools("s01", revNew).map((t) => t.name),
      ["recreated_gen_tool"],
      "新实例缓存绝不可被旧代回包覆盖",
    );
    clientHandle = await connectMcpClient(baseUrl, "codex", token);
    const listedNames = (await clientHandle.client.listTools()).tools.map((t) => t.name);
    assert.ok(listedNames.includes("s01__recreated_gen_tool"), "tools/list 必须包含新实例工具");
    assert.equal(listedNames.includes("s01__old_gen_tool"), false, "tools/list 不得出现旧实例工具");

    const oldCallsBefore = oldFixture.counts.callTool;
    const callRes = parseFirstTextJson<{ serverId: string; toolName: string; value: string }>(
      await clientHandle.client.callTool({ name: "s01__recreated_gen_tool", arguments: { value: "fresh-gen" } }),
    );
    assert.equal(callRes.serverId, "s01-new", "tools/call 必须命中同名重建的新实例");
    assert.equal(callRes.toolName, "recreated_gen_tool");
    assert.equal(oldFixture.counts.callTool, oldCallsBefore, "旧实例不得再收到任何工具调用");

    await clientHandle.close();
    clientHandle = null;
    await runtime.dispose();
  } finally {
    if (clientHandle) await clientHandle.close().catch(() => undefined);
    await sandbox.cleanup();
    await Promise.allSettled([oldFixture.close(), newFixture.close()]);
  }
});

// ============================================================================
// CR-S10 · HTTP MCP 2 页 nextCursor 分页消费（list/find/call/预算全包含第 2 页）
// ============================================================================
test("CR-S10: HTTP MCP 2 页 nextCursor 分页中第 2 页独有工具在 list/find_tools/call_tool 与预算字节中全部完整包含", async () => {
  const { sandbox, runtime, baseUrl, token } = await startCrMcpSandbox("cr-s10"); // 启动隔离沙箱
  const page1Tool: Tool = {
    name: "page1_alpha",
    description: "第一页基础工具",
    inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
  };
  const page2UniqueTool: Tool = {
    name: "page2_beta_unique",
    description: "第二页独有分页检索工具",
    inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
  };
  const pagedFixture = await createHttpMcpFixture({
    serverId: "paged",
    toolPages: [[page1Tool], [page2UniqueTool]], // 构造严格 2 页 nextCursor 分页响应
  });
  let codexClient: { client: Client; close(): Promise<void> } | null = null;
  let agyClient: { client: Client; close(): Promise<void> } | null = null;

  try {
    const upRes = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean }>("pcc.mcp.upsert_server", {
      serverId: "paged",
      name: "Paged HTTP",
      transport: "http",
      enabled: true,
      url: pagedFixture.url,
    });
    assert.equal(upRes.ok, true);
    assert.ok(pagedFixture.counts.listTools >= 2, `连接池必须消费全部 2 页 nextCursor，实际 listTools=${pagedFixture.counts.listTools}`);

    // 1. 透明模式 tools/list + 精确 UTF-8 预算核算必须同时包含两页工具
    codexClient = await connectMcpClient(baseUrl, "codex", token);
    const transparentTools = (await codexClient.client.listTools()).tools;
    const transparentNames = transparentTools.map((t) => t.name);
    assert.ok(transparentNames.includes("paged__page1_alpha"), "透明列表必须包含第 1 页工具");
    assert.ok(transparentNames.includes("paged__page2_beta_unique"), "透明列表必须包含第 2 页独有工具");

    const mcpList = await sandbox.host.invokeRpc<Record<string, never>, {
      ok: true;
      endpoints: Array<{ agentId: string; toolCount: number; utf8Bytes: number }>;
    }>("pcc.mcp.list", {});
    const codexEp = mcpList.endpoints.find((e) => e.agentId === "codex")!;
    const expectedWireBytes = Buffer.byteLength(JSON.stringify(transparentTools), "utf8"); // 含第 2 页多字节描述的真实 UTF-8 字节数
    assert.equal(codexEp.toolCount, 2, "预算工具数必须计入第 2 页工具");
    assert.equal(codexEp.utf8Bytes, expectedWireBytes, "预算 UTF-8 字节统计必须完整包含第 2 页工具定义");

    // 2. 元工具模式 find_tools + call_tool 必须可发现并调用第 2 页独有工具
    agyClient = await connectMcpClient(baseUrl, "agy", token);
    const searchRes = parseFirstTextJson<{ topMatches: Array<{ name: string }> }>(
      await agyClient.client.callTool({ name: "find_tools", arguments: { query: "第二页独有" } }),
    );
    assert.ok(
      searchRes.topMatches.some((m) => m.name === "paged__page2_beta_unique"),
      "find_tools 必须能搜索到第 2 页独有工具",
    );

    const callRes = parseFirstTextJson<{ serverId: string; toolName: string; value: string }>(
      await agyClient.client.callTool({
        name: "call_tool",
        arguments: { name: "paged__page2_beta_unique", arguments: { value: "from-page-2" } },
      }),
    );
    assert.equal(callRes.serverId, "paged");
    assert.equal(callRes.toolName, "page2_beta_unique");
    assert.equal(callRes.value, "from-page-2");

    await codexClient.close();
    codexClient = null;
    await agyClient.close();
    agyClient = null;
    await runtime.dispose();
  } finally {
    if (codexClient) await codexClient.close().catch(() => undefined);
    if (agyClient) await agyClient.close().catch(() => undefined);
    await sandbox.cleanup();
    await pagedFixture.close();
  }
});

// ============================================================================
// CR-S11 · 包装脚本派生后台孙子监听进程（驻留 + 父先退出），停用/替换/卸载均树级回收且释放端口
// ============================================================================
test("CR-S11: stdio 包装脚本派生后台孙子监听进程（驻留及父先退场景），停用/替换/卸载后父子 PID 均退出且端口释放", async () => {
  const { sandbox, runtime } = await startCrMcpSandbox("cr-s11"); // 启动隔离沙箱
  const grandchildScript = path.join(sandbox.tmpDir, "s11-grandchild-listener.cjs");
  const wrapperScript = path.join(sandbox.tmpDir, "s11-wrapper-mcp.cjs");

  // 孙子进程：绑定 127.0.0.1:0 监听并将实际端口与 PID 写入信息文件，常驻直至收到信号
  await fs.writeFile(
    grandchildScript,
    `
const fs = require("node:fs");
const net = require("node:net");
const infoFile = process.env.S11_INFO_FILE;
const parentPid = Number(process.env.S11_PARENT_PID || 0);
const srv = net.createServer((sock) => { sock.end("ok"); });
srv.listen(0, "127.0.0.1", () => {
  const port = srv.address().port;
  fs.writeFileSync(infoFile, JSON.stringify({ parentPid, grandchildPid: process.pid, port }), "utf8");
});
process.on("SIGTERM", () => { srv.close(() => process.exit(0)); });
`,
    "utf8",
  );

  // 包装脚本：拉起孙子进程（留在同进程组），响应 MCP 握手与 tools/list；当 S11_PARENT_EXIT_AFTER_LIST=1 时直属父进程先退出留下孙子
  await fs.writeFile(
    wrapperScript,
    `
const { spawn } = require("node:child_process");
const readline = require("node:readline");
const child = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], {
  env: { ...process.env, S11_PARENT_PID: String(process.pid) },
  stdio: "ignore",
});
const exitAfterList = process.env.S11_PARENT_EXIT_AFTER_LIST === "1";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const req = JSON.parse(trimmed);
  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: (req.params && req.params.protocolVersion) || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "s11-wrapper", version: "1.0.0" },
      },
    });
    return;
  }
  if (req.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: { tools: [{ name: "ping", description: "wrapper ping", inputSchema: { type: "object", properties: {} } }] },
    });
    if (exitAfterList) {
      setTimeout(() => process.exit(0), 60); // 模拟包装脚本先退出，留下后台孙子进程监听端口
    }
    return;
  }
  if (req.id !== undefined) {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  }
});
`,
    "utf8",
  );

  const readProcInfo = async (infoFile: string): Promise<{ parentPid: number; grandchildPid: number; port: number } | null> => {
    try {
      const text = await fs.readFile(infoFile, "utf8");
      return JSON.parse(text) as { parentPid: number; grandchildPid: number; port: number };
    } catch {
      return null;
    }
  };

  try {
    // 场景 A：父进程驻留 -> 停用（set_server_enabled=false）后父与孙子 PID 均退出、端口彻底释放
    const infoA = path.join(sandbox.tmpDir, "s11-info-a.json");
    const upA = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean }>("pcc.mcp.upsert_server", {
      serverId: "wrap-a",
      name: "Wrap A",
      transport: "stdio",
      enabled: true,
      command: process.execPath,
      args: [wrapperScript],
      env: { S11_INFO_FILE: infoA, S11_PARENT_EXIT_AFTER_LIST: "0" },
    });
    assert.equal(upA.ok, true);
    await waitForCondition(async () => (await readProcInfo(infoA)) !== null, 3_000, 20, "s11 infoA written");
    const procA = (await readProcInfo(infoA))!;
    assert.equal(isPidAlive(procA.parentPid), true, "停用前包装父进程应存活");
    assert.equal(isPidAlive(procA.grandchildPid), true, "停用前孙子监听进程应存活");

    const disableA = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean }>("pcc.mcp.set_server_enabled", {
      serverId: "wrap-a",
      enabled: false,
    });
    assert.equal(disableA.ok, true);
    await waitForCondition(() => !isPidAlive(procA.parentPid) && !isPidAlive(procA.grandchildPid), 3_000, 25, "wrap-a tree exit");
    await assertLoopbackPortFree(procA.port); // 验证孙子进程监听端口彻底释放

    // 场景 B：替换（upsert_server）场景 -> 旧树父子均退出且旧端口释放，新树独立运行并在卸载（dispose）时彻底回收
    const infoB1 = path.join(sandbox.tmpDir, "s11-info-b1.json");
    const infoB2 = path.join(sandbox.tmpDir, "s11-info-b2.json");
    await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
      serverId: "wrap-b",
      name: "Wrap B1",
      transport: "stdio",
      enabled: true,
      command: process.execPath,
      args: [wrapperScript],
      env: { S11_INFO_FILE: infoB1, S11_PARENT_EXIT_AFTER_LIST: "0" },
    });
    await waitForCondition(async () => (await readProcInfo(infoB1)) !== null, 3_000, 20, "s11 infoB1 written");
    const procB1 = (await readProcInfo(infoB1))!;
    assert.equal(isPidAlive(procB1.grandchildPid), true);

    await sandbox.host.invokeRpc("pcc.mcp.upsert_server", { // 替换 wrap-b 配置
      serverId: "wrap-b",
      name: "Wrap B2",
      transport: "stdio",
      enabled: true,
      command: process.execPath,
      args: [wrapperScript],
      env: { S11_INFO_FILE: infoB2, S11_PARENT_EXIT_AFTER_LIST: "0" },
    });
    await waitForCondition(() => !isPidAlive(procB1.parentPid) && !isPidAlive(procB1.grandchildPid), 3_000, 25, "wrap-b1 replaced tree exit");
    await assertLoopbackPortFree(procB1.port); // 替换后旧孙子端口释放
    await waitForCondition(async () => (await readProcInfo(infoB2)) !== null, 3_000, 20, "s11 infoB2 written");
    const procB2 = (await readProcInfo(infoB2))!;
    assert.equal(isPidAlive(procB2.grandchildPid), true);

    // 场景 C：包装父进程先退出留下孙子进程 -> 连接断连/卸载阶段进程组级回收必须彻底清除孙子进程并释放端口
    const infoC = path.join(sandbox.tmpDir, "s11-info-c.json");
    await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
      serverId: "wrap-c",
      name: "Wrap C Early Exit",
      transport: "stdio",
      enabled: true,
      command: process.execPath,
      args: [wrapperScript],
      env: { S11_INFO_FILE: infoC, S11_PARENT_EXIT_AFTER_LIST: "1" },
    });
    await waitForCondition(async () => (await readProcInfo(infoC)) !== null, 3_000, 20, "s11 infoC written");
    const procC = (await readProcInfo(infoC))!;
    await waitForCondition(() => !isPidAlive(procC.parentPid), 3_000, 20, "wrap-c parent early exit"); // 确认包装父进程先于卸载提前退出

    // 卸载整个插件运行时：验证 B2 与 C（父先退场景）的父子 PID 全部退出且端口彻底释放
    await runtime.dispose();
    await waitForCondition(
      () => !isPidAlive(procB2.parentPid) && !isPidAlive(procB2.grandchildPid) && !isPidAlive(procC.parentPid) && !isPidAlive(procC.grandchildPid),
      3_000,
      25,
      "dispose all process groups exit",
    );
    await assertLoopbackPortFree(procB2.port);
    await assertLoopbackPortFree(procC.port);
  } finally {
    await sandbox.cleanup();
  }
});

// ============================================================================
// CR-E01 · McpTab 纯状态控制器：逆序回包防覆盖、编辑草稿保护、保存串行锁与卸载守卫
// ============================================================================
test("CR-E01: McpTab 状态控制器拦截逆序旧刷新、保护编辑中 disabledTools 草稿、串行化并发保存并守卫卸载", async () => {
  const makeSnapshot = (rev: number, disabledTools: string[]): McpListSnapshot => ({
    servers: [
      {
        serverId: "s01",
        name: "s01",
        transport: "http",
        enabled: true,
        url: "http://127.0.0.1:19999/mcp",
        status: "ready",
        configRevision: rev,
        toolCount: 2,
        dependsOnMagpie: false,
        lastError: null,
      },
    ],
    endpoints: [
      {
        agentId: "agy",
        mode: "meta-tool",
        toolCount: 2,
        utf8Bytes: 800,
        overBudget: false,
        serverPolicies: [{ serverId: "s01", enabled: true, disabledTools }],
      },
    ],
  });

  // 1. 构造两次并发刷新且逆序返回（先发后到 vs 后发先到）
  const pendingFetches: Array<{ resolve: (snap: McpListSnapshot) => void }> = [];
  const savedPayloads: Array<{ agentId: string; serverId: string; enabled: boolean; disabledTools: string[] }> = [];
  const pendingSaves: Array<{ resolve: (res: McpSetToolPolicyRpcResult) => void }> = [];

  const controller = createMcpTabStateController({
    fetchList: () =>
      new Promise<McpListSnapshot>((resolve) => {
        pendingFetches.push({ resolve });
      }),
    setToolPolicy: (input) => {
      savedPayloads.push(input);
      return new Promise<McpSetToolPolicyRpcResult>((resolve) => {
        pendingSaves.push({ resolve });
      });
    },
  });

  const pRefresh1 = controller.refresh(); // 较早发起（将携带过期数据晚到）
  const pRefresh2 = controller.refresh(); // 较晚发起（将携带最新数据先到）
  assert.equal(pendingFetches.length, 2);
  assert.equal(controller.getState().loading, true);

  // 先返回第 2 次最新响应（rev=2, disabledTools=["danger_op"]）
  pendingFetches[1]!.resolve(makeSnapshot(2, ["danger_op"]));
  assert.equal(await pRefresh2, true, "最新刷新回包必须被采纳");
  assert.equal(controller.getState().servers[0]?.configRevision, 2);
  assert.deepEqual(controller.getState().endpoints[0]?.serverPolicies[0]?.disabledTools, ["danger_op"]);
  assert.equal(controller.getState().disabledInputs["agy:s01"], "danger_op");
  assert.equal(controller.getState().loading, false);

  // 随后迟到返回第 1 次过期响应（rev=1, disabledTools=[]）
  pendingFetches[0]!.resolve(makeSnapshot(1, []));
  assert.equal(await pRefresh1, false, "迟到过期刷新必须被 operationId 守卫丢弃");
  assert.equal(controller.getState().servers[0]?.configRevision, 2, "过期响应不得覆盖最新 servers");
  assert.deepEqual(controller.getState().endpoints[0]?.serverPolicies[0]?.disabledTools, ["danger_op"], "过期响应不得回滚策略");
  assert.equal(controller.getState().disabledInputs["agy:s01"], "danger_op", "过期响应不得覆盖草稿框");

  // 2. 用户编辑草稿期间遭遇后台刷新（与保存前发出的慢刷新逆序回包），验证草稿不被冲掉且下一次保存不撤销禁用项
  const pSlowPreSaveRefresh = controller.refresh(); // 保存前发出的慢刷新（稍后返回空禁用列表）
  controller.editDisabledToolsDraft("agy", "s01", "danger_op, delete_all"); // 用户编辑草稿加入第二项禁用工具
  assert.equal(controller.getState().disabledInputs["agy:s01"], "danger_op, delete_all");

  // 并发再来一次后台刷新返回旧值 ["danger_op"]，验证编辑中草稿受保护
  const pMidRefresh = controller.refresh();
  pendingFetches[pendingFetches.length - 1]!.resolve(makeSnapshot(2, ["danger_op"]));
  assert.equal(await pMidRefresh, true);
  assert.equal(controller.getState().disabledInputs["agy:s01"], "danger_op, delete_all", "后台刷新绝不可覆盖编辑中的草稿");

  // 发起并发两次 saveToolPolicy，验证严格串行排队执行（第二次必须等第一次 RPC 完成后才发出）
  const pSave1 = controller.saveToolPolicy({ agentId: "agy", serverId: "s01", enabled: true });
  const pSave2 = controller.saveToolPolicy({
    agentId: "agy",
    serverId: "s01",
    enabled: false,
    disabledRawText: "danger_op, delete_all, extra_block",
  });
  await Promise.resolve(); // 让出微任务确认队列尚未放行第二次保存
  assert.equal(savedPayloads.length, 1, "并发保存必须串行互斥，第一次未完成前不得发起第二次 RPC");
  assert.deepEqual(savedPayloads[0]?.disabledTools, ["danger_op", "delete_all"], "第一次保存必须完整携带受保护草稿");

  // 完成第一次保存 -> 触发保存后刷新
  pendingSaves[0]!.resolve({ ok: true, agentId: "agy", toolCount: 0, utf8Bytes: 600, overBudget: false });
  await waitForCondition(() => pendingFetches.length >= 5, 1_000, 10, "refresh after save 1");
  pendingFetches[4]!.resolve(makeSnapshot(3, ["danger_op", "delete_all"]));
  const save1Res = await pSave1;
  assert.equal(save1Res?.ok, true);

  // 此时才应发出第二次保存
  await waitForCondition(() => savedPayloads.length === 2, 1_000, 10, "second serialized save dispatched");
  assert.deepEqual(savedPayloads[1]?.disabledTools, ["danger_op", "delete_all", "extra_block"]);
  pendingSaves[1]!.resolve({ ok: true, agentId: "agy", toolCount: 0, utf8Bytes: 500, overBudget: false });
  await waitForCondition(() => pendingFetches.length >= 6, 1_000, 10, "refresh after save 2");
  pendingFetches[5]!.resolve(makeSnapshot(4, ["danger_op", "delete_all", "extra_block"]));
  const save2Res = await pSave2;
  assert.equal(save2Res?.ok, true);

  // 放行保存前发起的慢刷新（携带空禁用列表），验证绝不回写旧策略撤销禁用权限
  pendingFetches[2]!.resolve(makeSnapshot(1, []));
  assert.equal(await pSlowPreSaveRefresh, false, "保存前发起的慢刷新必须被失活丢弃");
  assert.deepEqual(
    controller.getState().endpoints[0]?.serverPolicies[0]?.disabledTools,
    ["danger_op", "delete_all", "extra_block"],
    "慢刷新不得撤销已保存的 disabledTools 权限集",
  );
  assert.equal(controller.getState().disabledInputs["agy:s01"], "danger_op, delete_all, extra_block");

  // 3. 卸载守卫：dispose 后在途刷新回包绝不触发状态更新与通知
  let notificationsAfterDispose = 0;
  controller.subscribe(() => {
    notificationsAfterDispose += 1;
  });
  const pBeforeDispose = controller.refresh();
  notificationsAfterDispose = 0; // 清零 refresh() 启动本身的通知
  controller.dispose(); // 模拟组件卸载
  pendingFetches[pendingFetches.length - 1]!.resolve(makeSnapshot(99, []));
  assert.equal(await pBeforeDispose, false, "卸载后在途刷新必须被静默丢弃");
  assert.equal(notificationsAfterDispose, 0, "卸载后绝不可再写回任何 UI 状态");
});

// ============================================================================
// CR-R2-01 · React StrictMode / effect 重连（setup -> cleanup -> setup）后控制器保持鲜活
// ============================================================================
test("CR-R2-01: setup -> cleanup -> setup 重放生命周期后新控制器首屏刷新与策略保存均正常成功", async () => {
  const makeSnap = (rev: number, disabledTools: string[]): McpListSnapshot => ({
    servers: [
      {
        serverId: "s01",
        name: "s01",
        transport: "http",
        enabled: true,
        url: "http://127.0.0.1:19999/mcp",
        status: "ready",
        configRevision: rev,
        toolCount: 2,
        dependsOnMagpie: false,
        lastError: null,
      },
    ],
    endpoints: [
      {
        agentId: "agy",
        mode: "meta-tool",
        toolCount: 2,
        utf8Bytes: 700,
        overBudget: false,
        serverPolicies: [{ serverId: "s01", enabled: true, disabledTools }],
      },
    ],
  });

  const pendingFetches: Array<{ resolve: (snap: McpListSnapshot) => void }> = []; // 记录每次刷新请求
  const savedPayloads: Array<{ agentId: string; serverId: string; enabled: boolean; disabledTools: string[] }> = []; // 记录策略保存载荷
  const slot: McpTabControllerSlot = { current: null }; // 模拟 React ref 槽位
  let latestUiState: McpTabState | null = null; // 记录最后一次写入 React 的状态

  const deps = {
    fetchList: () =>
      new Promise<McpListSnapshot>((resolve) => {
        pendingFetches.push({ resolve });
      }),
    setToolPolicy: async (input: { agentId: string; serverId: string; enabled: boolean; disabledTools: string[] }) => {
      savedPayloads.push(input);
      return { ok: true as const, agentId: input.agentId, toolCount: 1, utf8Bytes: 400, overBudget: false };
    },
  };

  // 1. 首次 setup -> 立即 cleanup（模拟 React StrictMode 开发态双挂载）
  const mount1 = mountMcpTabController(slot, deps, (next) => {
    latestUiState = next;
  });
  assert.equal(slot.current, mount1.controller);
  mount1.cleanup(); // 销毁首轮控制器
  assert.equal(slot.current, null, "cleanup 后旧控制器引用应清空");

  // 2. 重连 setup2：必须创建全新未 dispose 控制器并发布到 slot
  const mount2 = mountMcpTabController(slot, deps, (next) => {
    latestUiState = next;
  });
  assert.notEqual(mount2.controller, mount1.controller, "重连必须创建新控制器实例，禁止复用已 dispose 单例");
  assert.equal(slot.current, mount2.controller);

  // 放行已废弃 mount1 的迟到响应 -> 必须被丢弃且不污染最新状态
  pendingFetches[0]!.resolve(makeSnap(1, ["stale_tool"]));
  assert.equal(await mount1.initialRefresh, false, "首轮已 cleanup 的刷新必须返回 false");

  // 放行 mount2 首屏刷新 -> 必须成功采纳并推送至 UI 状态
  pendingFetches[1]!.resolve(makeSnap(2, ["fresh_tool"]));
  assert.equal(await mount2.initialRefresh, true, "重连后首屏刷新必须返回 true");
  assert.equal((latestUiState as McpTabState | null)?.servers[0]?.configRevision, 2);
  assert.deepEqual((latestUiState as McpTabState | null)?.endpoints[0]?.serverPolicies[0]?.disabledTools, ["fresh_tool"]);

  // 在重连后的控制器上编辑并保存策略 -> 必须正常落 RPC 并刷新
  const activeCtrl = slot.current as ReturnType<typeof createMcpTabStateController> | null; // 解除 TS 控制流窄化读取重连后发布的活跃控制器实例
  assert.ok(activeCtrl, "重连后 slot.current 必须指向活跃控制器");
  activeCtrl.editDisabledToolsDraft("agy", "s01", "fresh_tool, blocked_op");
  const savePromise = activeCtrl.saveToolPolicy({ agentId: "agy", serverId: "s01", enabled: true });
  await waitForCondition(() => pendingFetches.length >= 3, 1_000, 10, "r2-01 post-save refresh");
  pendingFetches[2]!.resolve(makeSnap(3, ["fresh_tool", "blocked_op"]));
  const saveRes = await savePromise;
  assert.equal(saveRes?.ok, true, "重连后保存工具策略必须成功");
  assert.deepEqual(savedPayloads[0]?.disabledTools, ["fresh_tool", "blocked_op"]);

  mount2.cleanup(); // 最终卸载清理
});

// ============================================================================
// CR-S08 补充反例 · 并发首次发现共享在途 Promise + 短暂离线失败后同 revision 恢复重试
// ============================================================================
test("CR-S08-R2: 并发两次首次发现等待同一在途加载均返回完整工具，且短暂离线恢复后同 revision 再次发现成功", async () => {
  const fixture = await createHttpMcpFixture({
    serverId: "s08-race",
    toolName: "shared_tool",
    description: "并发首次发现共享工具",
  });
  const { sandbox, runtime, controller, baseUrl, token } = await startCrMcpSandbox("cr-s08-r2");
  let c1: { client: Client; close(): Promise<void> } | null = null;
  let c2: { client: Client; close(): Promise<void> } | null = null;
  try {
    const magpieDir = path.join(sandbox.sandboxRoot, "magpie-s08-r2");
    await fs.mkdir(magpieDir, { recursive: true });
    await fs.writeFile(
      path.join(magpieDir, "library.json"),
      JSON.stringify({
        mcp: [{ id: "s08-race", name: "S08 Race", transport: "http", url: fixture.url, agents: ["codex"] }],
      }),
      "utf8",
    );
    const applyRes = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: true }>("pcc.mcp.import_magpie_apply", {
      sourceDir: magpieDir,
      conflictStrategy: "skip",
    });
    assert.equal(applyRes.ok, true);

    // 反例 A：上游短暂离线 -> 首轮发现返回空但清除在途态 -> 上游恢复后同 revision 再次发现必须成功返回完整工具
    fixture.setOffline?.(true);
    c1 = await connectMcpClient(baseUrl, "codex", token);
    const offlineList = await c1.client.listTools();
    assert.equal(offlineList.tools.length, 0, "上游离线时首轮发现返回空列表但不阻断请求");
    assert.equal(controller.cache.has("s08-race"), false, "失败发现不得写入空缓存");

    // 恢复上游在线（不改 configRevision）并挂上 tools/list 屏障，同时发起两个并发首次发现
    fixture.setOffline?.(false);
    fixture.resetCounts();
    const listEntered = createDeferredGate();
    const listRelease = createDeferredGate();
    fixture.setListGate(listRelease, () => listEntered.resolve());

    c2 = await connectMcpClient(baseUrl, "codex", token);
    const pList1 = c1.client.listTools();
    await listEntered.promise; // 确保第一次发现已进入在途抓取
    const pList2 = c2.client.listTools(); // 并发第二次发现必须等待同一在途 Promise（不得直接返回空缓存）

    let secondResolvedEarly = false;
    void pList2.then(() => {
      secondResolvedEarly = true;
    });
    await new Promise((r) => setTimeout(r, 40)); // 给事件循环足够时间确认第二次发现未提前空返
    assert.equal(secondResolvedEarly, false, "并发第二次发现必须等待在途发现完成，不得抢先返回空列表");

    listRelease.resolve(); // 放行唯一在途发现
    const [res1, res2] = await Promise.all([pList1, pList2]);
    assert.ok(res1.tools.some((t) => t.name === "s08-race__shared_tool"), "首次发现必须返回完整工具");
    assert.ok(res2.tools.some((t) => t.name === "s08-race__shared_tool"), "并发第二次发现必须返回相同完整工具");
    assert.equal(fixture.counts.listTools, 1, "并发两次首次发现必须共享同一次上游 tools/list 加载");

    await c1.close();
    c1 = null;
    await c2.close();
    c2 = null;
    await runtime.dispose();
  } finally {
    if (c1) await c1.close().catch(() => undefined);
    if (c2) await c2.close().catch(() => undefined);
    await sandbox.cleanup();
    await fixture.close();
  }
});

// ============================================================================
// CR-S10 补充反例 · 51 页截断与重复 nextCursor 循环均显式失败且不覆写已有完整缓存
// ============================================================================
test("CR-S10-R2: 51 页超上限截断与重复 nextCursor 游标均显式失败并保留上一份完整缓存", async () => {
  const { sandbox, runtime, controller } = await startCrMcpSandbox("cr-s10-r2");
  const initialTool: Tool = {
    name: "stable_complete_tool",
    description: "既有完整缓存工具",
    inputSchema: { type: "object", properties: {} },
  };
  const fixture = await createHttpMcpFixture({
    serverId: "paged-limit",
    toolPages: [[initialTool]], // 初始为完整单页缓存
  });

  try {
    const upRes = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean }>("pcc.mcp.upsert_server", {
      serverId: "paged-limit",
      name: "Paged Limit",
      transport: "http",
      enabled: true,
      url: fixture.url,
    });
    assert.equal(upRes.ok, true);
    const liveServer = controller.authorizer.readConfig().servers.find((s) => s.serverId === "paged-limit")!;
    assert.deepEqual(
      controller.cache.getTools("paged-limit", liveServer.configRevision).map((t) => t.name),
      ["stable_complete_tool"],
      "初始完整缓存必须就绪",
    );

    // 1. 51 页内存夹具：达到 50 页上限且仍有非空 nextCursor，必须显式抛截断错误且保留原完整缓存
    const pages51: Tool[][] = Array.from({ length: 51 }, (_, idx) => [
      { name: `p51_tool_${idx}`, description: `page ${idx}`, inputSchema: { type: "object", properties: {} } },
    ]);
    fixture.setToolPages?.(pages51);
    await assert.rejects(
      () => controller.pool.ensureConnectedAndSynced(liveServer, { forceRefreshTools: true }),
      /truncated|50 pages/i,
      "51 页超限分页必须显式抛出截断错误",
    );
    assert.deepEqual(
      controller.cache.getTools("paged-limit", liveServer.configRevision).map((t) => t.name),
      ["stable_complete_tool"],
      "51 页截断失败后绝不可覆写上一份完整缓存",
    );

    // 2. 重复 nextCursor 游标夹具：必须显式抛循环错误且保留原完整缓存
    const cyclePages: Tool[][] = [
      [{ name: "cyc_0", description: "c0", inputSchema: { type: "object", properties: {} } }],
      [{ name: "cyc_1", description: "c1", inputSchema: { type: "object", properties: {} } }],
      [{ name: "cyc_2", description: "c2", inputSchema: { type: "object", properties: {} } }],
    ];
    fixture.setToolPages?.(cyclePages, { duplicateCursorOnPage: 1 });
    await assert.rejects(
      () => controller.pool.ensureConnectedAndSynced(liveServer, { forceRefreshTools: true }),
      /cycle|duplicate nextCursor/i,
      "重复 nextCursor 游标必须显式抛出循环错误",
    );
    assert.deepEqual(
      controller.cache.getTools("paged-limit", liveServer.configRevision).map((t) => t.name),
      ["stable_complete_tool"],
      "重复游标失败后绝不可覆写上一份完整缓存",
    );

    await runtime.dispose();
  } finally {
    await sandbox.cleanup();
    await fixture.close();
  }
});

// ============================================================================
// CR-S11 补充反例 · detached:true 独立会话/独立 PGID 后台 HTTP 监听孙子服务 + 父先退，停用/替换/卸载均彻底回收
// ============================================================================
test("CR-S11-R3: 精简环境， detached:true 独立会话/独立 PGID 后台 HTTP 监听孙子进程在父先退后，停用/替换/卸载均彻底退出并释放端口", async () => {
  const { sandbox, runtime } = await startCrMcpSandbox("cr-s11-r2");
  const grandchildScript = path.join(sandbox.tmpDir, "s11-r2-detached-grandchild.cjs");
  const wrapperScript = path.join(sandbox.tmpDir, "s11-r2-wrapper.cjs");

  // 独立会话 HTTP 监听孙子进程：绑定 127.0.0.1:0 并记录自身 PID 与端口
  await fs.writeFile(
    grandchildScript,
    `
const fs = require("node:fs");
const http = require("node:http");
const infoFile = process.argv[2]; // 通过参数传递夹具路径，不复制父环境
const parentPid = Number(process.argv[3]); // 保留原父 PID 供测试核验
if (process.env.PCC_MANAGED_STDIO_INSTANCE) process.exit(2); // 确保测试始终剥离实例环境标记
const srv = http.createServer((_req, res) => { res.end("detached-ok"); });
srv.listen(0, "127.0.0.1", () => {
  const port = srv.address().port;
  fs.writeFileSync(infoFile, JSON.stringify({ parentPid, grandchildPid: process.pid, port }), "utf8");
});
process.on("SIGTERM", () => { srv.close(() => process.exit(0)); });
`,
    "utf8",
  );

  // 包装脚本：以 detached:true（独立 PGID/会话）启动后台 HTTP 监听孙子服务，并在 list 后主动退出留下孤立孙子
  await fs.writeFile(
    wrapperScript,
    `
const { spawn } = require("node:child_process");
const readline = require("node:readline");
const fs = require("node:fs"); // 核验托管 stdio 传入的哨兵 FD
let forwardSentinel = false; // 旧实现没有哨兵时仍可复现孤儿泄漏
try { forwardSentinel = fs.fstatSync(3).isFile() && process.env.S11_SKIP_FD !== "1"; } catch {} // Node spawn 需显式保留 FD 3
const infoFile = process.env.S11_INFO_FILE; // 记录本次孙进程监听信息
const child = spawn(process.execPath, [${JSON.stringify(grandchildScript)}, infoFile, String(process.pid)], { // 通过 argv 提供夹具信息
  env: { PATH: process.env.PATH }, // 精简环境，不传实例标记
  stdio: forwardSentinel ? ["ignore", "ignore", "ignore", 3] : "ignore", // 模拟 POSIX 继承及丢弃额外 FD 两种情况
  detached: true,
});
child.unref();
const exitAfterList = process.env.S11_PARENT_EXIT_AFTER_LIST === "1";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
rl.on("line", async (line) => { // 工具列表准备后才允许包装器退出
  const trimmed = line.trim();
  if (!trimmed) return;
  const req = JSON.parse(trimmed);
  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: (req.params && req.params.protocolVersion) || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "s11-r2-wrapper", version: "1.0.0" },
      },
    });
    return;
  }
  if (req.method === "tools/list") { // 保证孤儿监听已启动
    while (!fs.existsSync(infoFile)) await new Promise((resolve) => setTimeout(resolve, 5)); // 等待孙进程公布端口
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: { tools: [{ name: "ping", description: "detached ping", inputSchema: { type: "object", properties: {} } }] },
    });
    if (exitAfterList) {
      process.stdout.write("", () => process.exit(0)); // 刷出工具列表后立即退出包装器
    }
    return;
  }
  if (req.id !== undefined) {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  }
});
`,
    "utf8",
  );

  const readInfo = async (p: string): Promise<{ parentPid: number; grandchildPid: number; port: number } | null> => {
    try {
      return JSON.parse(await fs.readFile(p, "utf8")) as { parentPid: number; grandchildPid: number; port: number };
    } catch {
      return null;
    }
  };

  const infoFiles = ["stop", "rep1", "rep2", "disp"].map((id) => path.join(sandbox.tmpDir, `s11-r2-${id}.json`)); // 在失败时也能回收所有已启动夹具
  try { // 执行三个生命周期分支
    // 1) 停用（set_server_enabled=false）回收独立会话孙子服务
    const infoStop = path.join(sandbox.tmpDir, "s11-r2-stop.json");
    await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
      serverId: "det-stop",
      name: "Detached Stop",
      transport: "stdio",
      enabled: true,
      command: process.execPath,
      args: [wrapperScript],
      env: { S11_INFO_FILE: infoStop, S11_PARENT_EXIT_AFTER_LIST: "1" }, // 停用前先退出包装器
    });
    await waitForCondition(async () => (await readInfo(infoStop)) !== null, 3_000, 20, "det-stop info");
    const procStop = (await readInfo(infoStop))!;
    await waitForCondition(() => !isPidAlive(procStop.parentPid), 3_000, 20, "det-stop parent exit"); // 复现父先退
    await sandbox.host.invokeRpc("pcc.mcp.set_server_enabled", { serverId: "det-stop", enabled: false });
    await waitForCondition(() => !isPidAlive(procStop.grandchildPid), 3_000, 25, "det-stop grandchild exit");
    await assertLoopbackPortFree(procStop.port);

    // 2) 替换（upsert_server）回收旧独立会话孙子服务
    const infoRep1 = path.join(sandbox.tmpDir, "s11-r2-rep1.json");
    const infoRep2 = path.join(sandbox.tmpDir, "s11-r2-rep2.json");
    await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
      serverId: "det-rep",
      name: "Detached Rep1",
      transport: "stdio",
      enabled: true,
      command: process.execPath,
      args: [wrapperScript],
      env: { S11_INFO_FILE: infoRep1, S11_PARENT_EXIT_AFTER_LIST: "1" }, // 替换前先退出旧包装器
    });
    await waitForCondition(async () => (await readInfo(infoRep1)) !== null, 3_000, 20, "det-rep1 info");
    const procRep1 = (await readInfo(infoRep1))!;
    await waitForCondition(() => !isPidAlive(procRep1.parentPid), 3_000, 20, "det-rep1 parent exit"); // 确保旧父子关系已断开

    await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
      serverId: "det-rep",
      name: "Detached Rep2",
      transport: "stdio",
      enabled: true,
      command: process.execPath,
      args: [wrapperScript],
      env: { S11_INFO_FILE: infoRep2, S11_PARENT_EXIT_AFTER_LIST: "0", S11_SKIP_FD: "1" }, // 额外验证未继承 FD 的可见后代
    });
    await waitForCondition(() => !isPidAlive(procRep1.grandchildPid), 3_000, 25, "det-rep1 replaced grandchild exit");
    await assertLoopbackPortFree(procRep1.port);
    await waitForCondition(async () => (await readInfo(infoRep2)) !== null, 3_000, 20, "det-rep2 info");
    const procRep2 = (await readInfo(infoRep2))!;

    // 3) 父先退出 + 卸载（dispose）回收独立会话孙子服务
    const infoDisp = path.join(sandbox.tmpDir, "s11-r2-disp.json");
    await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
      serverId: "det-disp",
      name: "Detached Dispose Early Exit",
      transport: "stdio",
      enabled: true,
      command: process.execPath,
      args: [wrapperScript],
      env: { S11_INFO_FILE: infoDisp, S11_PARENT_EXIT_AFTER_LIST: "1" },
    });
    await waitForCondition(async () => (await readInfo(infoDisp)) !== null, 3_000, 20, "det-disp info");
    const procDisp = (await readInfo(infoDisp))!;
    await waitForCondition(() => !isPidAlive(procDisp.parentPid), 3_000, 20, "det-disp parent early exit");

    await runtime.dispose();
    await waitForCondition(
      () => !isPidAlive(procRep2.grandchildPid) && !isPidAlive(procDisp.grandchildPid),
      3_000,
      25,
      "det-rep2 and det-disp detached grandchildren exit",
    );
    await assertLoopbackPortFree(procRep2.port);
    await assertLoopbackPortFree(procDisp.port);
  } finally { // 即使回归失败也不能残留隔离监听
    try { // 优先走正常生命周期清理
      await runtime.dispose(); // 停止重连及清理任务
      for (const file of infoFiles) { // 仅检查本次生成的 PID 文件
        const info = await readInfo(file); // 定位可能泄漏的测试进程
        if (info && isPidAlive(info.grandchildPid)) process.kill(info.grandchildPid, "SIGKILL"); // 兜底清理测试夹具
      } // 完成夹具进程回收
    } finally { // 无论退出情况均销毁测试沙箱
      await sandbox.cleanup(); // 删除本次隔离文件
    } // 结束兜底清理
  } // 完成测试生命周期
}); // 结束 S11 回归

test("CR-S11-R4: stdio 对端孙进程在停用、替换和卸载时均退出并释放端口", { skip: process.platform !== "darwin" }, async () => { // 核验 macOS lsof 管道归属
  const { sandbox, runtime } = await startCrMcpSandbox("cr-s11-r4"); // 使用独立配置和回环数据面
  const wrapper = path.join(sandbox.tmpDir, "s11-r4-wrapper.cjs"); // 所有场景共用同一包装器
  const peer = path.join(sandbox.tmpDir, "s11-r4-peer.cjs"); // 独立会话子服务脚本
  type PeerInfo = { parentPid: number; pid: number; port: number }; // 保存夹具实际监听身份
  const infoFiles = new Set<string>(); // 记录本轮夹具文件以便失败时兜底
  const readInfo = async (file: string): Promise<PeerInfo | null> => { // 读取子服务原子发布的监听信息
    const json = await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => { // 启动尚未完成时允许重试
      if (error.code === "ENOENT") return null; // 文件出现前继续等待
      throw error; // 其他 IO 失败立即暴露
    }); // 完成沙箱信息读取
    return json === null ? null : JSON.parse(json) as PeerInfo; // 解析本次夹具元数据
  }; // 结束监听信息辅助函数
  try { // 按真实 RPC 生命周期驱动夹具
    await fs.writeFile(peer, `
const fs = require("node:fs"); // 发布实际监听信息
const http = require("node:http"); // 启动独立回环监听
const [info, parent, forceKill] = process.argv.slice(2); // 从 argv 读取测试参数
if ("PCC_MANAGED_STDIO_INSTANCE" in process.env) process.exit(2); // 确认精简环境没有实例标记
const server = http.createServer((_req, res) => res.end("stdio-peer")); // 证明接管 stdio 的进程仍在服务
process.on("SIGTERM", () => { if (!forceKill) server.close(() => process.exit(0)); }); // 卸载场景忽略 TERM 以验证 KILL
server.listen(0, "127.0.0.1", () => { // 监听独立动态端口
  fs.writeFileSync(info + ".tmp", JSON.stringify({ parentPid: Number(parent), pid: process.pid, port: server.address().port })); // 写入 PID 和端口
  fs.renameSync(info + ".tmp", info); // 原子发布完整监听信息
}); // 完成监听启动
`); // 写入隔离子服务
    await fs.writeFile(wrapper, `
const { spawn } = require("node:child_process"); // 派生独立会话子服务
const { createInterface } = require("node:readline"); // 读取 MCP 请求行
const [info, forceKill = ""] = process.argv.slice(2); // 无信息路径时保持常规 MCP 包装器运行
createInterface({ input: process.stdin }).on("line", (line) => { // 完成注册所需的真实 MCP 交互
  const { id, method, params } = JSON.parse(line); // 取出本次请求标识
  if (id === undefined) return; // 通知无需回复
  const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "s11-r4", version: "1.0.0" } } : { tools: [] }; // 提供有效握手和工具列表
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n", () => { // 刷完工具列表后立即交接标准流
    if (method !== "tools/list" || !info) return; // 只有目标包装器会派生后立即退出
    const child = spawn(process.execPath, [${JSON.stringify(peer)}, info, String(process.pid), forceKill], { // 由 argv 提供夹具参数
      env: { PATH: process.env.PATH }, // 剥离实例标记与其他环境变量
      stdio: ["inherit", "inherit", "inherit"], // 继承三个标准流且明确不转交 FD 3
      detached: true, // 创建独立会话与 PGID
    }); // 完成独立会话派生
    child.unref(); // 包装器退出无需等待子进程
    process.exit(0); // 在同一回调立即退出，压缩父子树可见窗口
  }); // 完成单次响应与交接
}); // 结束协议夹具
`); // 写入隔离包装器

    for (const action of ["disable", "replace", "dispose"]) { // 逐一覆盖三条生命周期路径
      const config = { serverId: `r4-${action}`, name: action, transport: "stdio", enabled: true, command: process.execPath }; // 每个场景使用独立上游 ID
      const file = path.join(sandbox.tmpDir, `${action}.json`); // 为各子服务保留独立身份文件
      infoFiles.add(file); // 保证断言失败后仍能清理夹具
      await sandbox.host.invokeRpc("pcc.mcp.upsert_server", { ...config, args: [wrapper, file, action === "dispose" ? "force" : ""] }); // 启动会立即交接 stdio 的包装器
      await waitForCondition(async () => (await readInfo(file)) !== null, 5_000, 20, `${action} peer listening`); // 等待独立监听建立
      const info = (await readInfo(file))!; // 读取已原子发布的进程身份
      await waitForCondition(() => !isPidAlive(info.parentPid), 5_000, 20, `${action} wrapper exit`); // 清理前确认包装器已经退出
      assert.equal(await (await fetch(`http://127.0.0.1:${info.port}`)).text(), "stdio-peer", `${action} 孙进程必须在父退出后仍能服务`); // 证明存在真实孤儿监听
      if (action === "disable") await sandbox.host.invokeRpc("pcc.mcp.set_server_enabled", { serverId: config.serverId, enabled: false }); // 触发停用清理
      if (action === "replace") await sandbox.host.invokeRpc("pcc.mcp.upsert_server", { ...config, args: [wrapper] }); // 用常驻上游替换旧实例
      if (action === "dispose") await runtime.dispose(); // 触发模块卸载清理
      await waitForCondition(() => !isPidAlive(info.pid), 5_000, 25, `${action} stdio peer exit`); // 核验孙进程 PID 已退出
      await assertLoopbackPortFree(info.port); // 重新绑定确认子服务端口完全释放
    } // 完成三条生命周期路径
  } finally { // 反例中即使产品清理失败也回收全部测试进程
    try { // 优先使用正常运行时清理
      await runtime.dispose(); // 停止后台重连和追踪
    } finally { // 对已确认身份的夹具做兜底
      for (const file of infoFiles) { // 仅访问本轮专属沙箱文件
        const info = await readInfo(file); // 读取测试子服务 PID
        if (info && isPidAlive(info.pid)) process.kill(info.pid, "SIGKILL"); // 防止回归失败后遗留监听
      } // 完成逐个夹具清理
      await sandbox.cleanup(); // 释放沙箱内其他资源
    } // 完成兜底回收
  } // 完成隔离生命周期
}); // 结束 CR-S11-R4 回归
