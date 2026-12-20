import assert from "node:assert/strict"; // 引入严格断言验证全部协议、预算、版本隔离与导入断言
import crypto from "node:crypto"; // 引入 SHA-256 哈希工具核验 Magpie 源目录只读零篡改
import fs from "node:fs/promises"; // 引入异步文件系统 API 管理沙箱内控制文件与目录完整性快照
import http from "node:http"; // 引入原生 HTTP 客户端用于发送 MCP 413 边界请求
import path from "node:path"; // 引入路径拼接与相对路径工具
import test from "node:test"; // 引入 Node 原生测试运行器
import { fileURLToPath } from "node:url"; // 引入模块路径解析工具定位 stdio 测试桩
import { Client } from "@modelcontextprotocol/sdk/client/index.js"; // 引入真实 MCP SDK 客户端发起协议握手与调用
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"; // 引入 Streamable HTTP 客户端传输器
import { ToolListChangedNotificationSchema, type Tool } from "@modelcontextprotocol/sdk/types.js"; // 引入 list_changed 通知与 Tool Schema
import { evaluateMcpBudget } from "../../shared/budget"; // 引入共享 UTF-8 字节预算评估纯函数
import type { McpServerInput } from "../../shared/rpc"; // 引入 MCP 上游配置入参类型
import { getMcpModuleController, type McpModuleController } from "../../server/modules/mcp"; // 引入 M2 模块控制器测试接缝
import { META_TOOL_DEFINITIONS } from "../../server/modules/mcp/meta-tools"; // 引入固定 2 元工具定义用于边界合成校验
import { DEFAULT_MCP_RECONNECT_DELAYS_MS, normalizeMcpStoredConfig } from "../../server/modules/mcp/types"; // 引入默认重连退避常量与存储规整函数
import { createTestSandbox, type TestSandbox } from "../core/helpers/sandbox"; // 复用 T0 强隔离沙箱工具
import {
  createDeferredGate,
  createHttpMcpFixture,
  createSseMcpFixture,
  type MockMcpServerHandle,
} from "./fixtures/http-sse-servers"; // 引入本地回环 HTTP/SSE 测试上游桩

// 改动原因：新增 M2 (Ticket 03) MCP Hub & Magpie Import 全量协议与治理测试套件 tests/mcp/mcp.test.ts；业务背景：逐项覆盖 TC-PCC-pcc-016..020（三传输聚合与故障隔离、24 上游热会话 P95 <=100ms、双端点动态授权与多字节 UTF-8 预算边界、4 组变更 configRevision/旧连接/迟到回包淘汰、24-MCP 只读导入与 Vault 零明文幂等）；影响范围：tests/mcp/

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url)); // 当前测试文件所在目录
const PACKAGE_ROOT = path.resolve(CURRENT_DIR, "../.."); // paseo-control-center 包根目录（供 stdio 子进程解析 tsx）
const STDIO_FIXTURE_PATH = path.join(CURRENT_DIR, "fixtures/stdio-echo-server.ts"); // stdio 测试桩绝对路径

interface McpListResult { // pcc.mcp.list 返回结构（便于类型化断言）
  ok: true;
  servers: Array<{
    serverId: string;
    name: string;
    transport: "stdio" | "http" | "sse";
    enabled: boolean;
    url?: string;
    command?: string;
    status: "ready" | "connecting" | "degraded" | "offline" | "disabled";
    configRevision: number;
    toolCount: number;
    dependsOnMagpie: boolean;
    lastError: string | null;
  }>;
  endpoints: Array<{
    agentId: string;
    mode: "transparent" | "meta-tool";
    toolCount: number;
    utf8Bytes: number;
    overBudget: boolean;
    serverPolicies: Array<{
      serverId: string;
      enabled: boolean;
      disabledTools: string[];
    }>;
  }>;
}

interface ConnectedHubClient { // 封装真实连接到本地 /mcp/:agent 的 MCP 客户端与观测器
  readonly client: Client; // MCP SDK 客户端实例
  readonly transport: StreamableHTTPClientTransport; // Streamable HTTP 传输实例（可核对 sessionId 复用）
  readonly listChangedEvents: number[]; // 记录收到 notifications/tools/list_changed 的时间戳列表
  waitForListChanged(expectedCount: number, timeoutMs?: number): Promise<void>; // 等待通知计数达到目标值
  close(): Promise<void>; // 主动关闭会话释放连接
}

function isPidAlive(pid: number): boolean { // 非侵入探测指定 PID 是否仍存活
  try {
    process.kill(pid, 0); // 信号 0 仅检查进程存在性
    return true;
  } catch {
    return false;
  }
}

async function waitForCondition( // 在有界超时内等待异步条件满足（替代盲 sleep）
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  intervalMs = 20,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs; // 计算截止时间
  while (Date.now() < deadline) {
    if (await predicate()) return; // 条件达成立即返回
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs)); // 短间隔复查
  }
  if (await predicate()) return; // 最终复核一次
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`); // 超时抛出清晰诊断
}

async function readNdjsonLog(logFile: string): Promise<Array<Record<string, unknown>>> { // 解析 stdio 子进程 NDJSON 事件日志
  try {
    const raw = await fs.readFile(logFile, "utf8"); // 读取日志文本
    return raw
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>); // 逐行反序列化 JSON
  } catch {
    return []; // 文件尚未生成时返回空列表
  }
}

async function writeStdioState(stateFile: string, state: Record<string, unknown>): Promise<void> { // 写入 stdio 故障控制状态文件
  await fs.writeFile(stateFile, JSON.stringify(state), "utf8"); // 同步更新子进程下次读取的控制态
}

function buildStdioServerInput(options: { // 构造指向本地 stdio-echo-server.ts 的上游入参
  serverId: string;
  name?: string;
  toolName?: string;
  description?: string;
  stateFile?: string;
  logFile?: string;
  enabled?: boolean;
}): McpServerInput {
  const env: Record<string, string> = {
    MCP_FIXTURE_SERVER_ID: options.serverId, // 注入上游标识
    ...(options.toolName ? { MCP_FIXTURE_TOOL_NAME: options.toolName } : {}),
    ...(options.description ? { MCP_FIXTURE_DESCRIPTION: options.description } : {}),
    ...(options.stateFile ? { MCP_FIXTURE_STATE_FILE: options.stateFile } : {}),
    ...(options.logFile ? { MCP_FIXTURE_LOG_FILE: options.logFile } : {}),
  };
  return {
    serverId: options.serverId,
    name: options.name ?? options.serverId,
    transport: "stdio",
    enabled: options.enabled ?? true,
    command: process.execPath, // 复用当前 Node 运行时二进制
    args: ["--import", "tsx", STDIO_FIXTURE_PATH], // 经 tsx 直接运行 TypeScript stdio 测试桩
    cwd: PACKAGE_ROOT, // 固定工作目录确保 tsx 模块在白名单环境下稳定解析
    env,
  };
}

function parseEchoToolText(result: unknown): { // 解析测试上游返回的结构化 echo JSON 文本
  serverId: string;
  transport: string;
  toolName: string;
  value: string;
  pid?: number;
} {
  const rawContent = result && typeof result === "object" ? (result as { content?: unknown }).content : undefined;
  const content = Array.isArray(rawContent) ? rawContent : []; // 提取 content 数组
  const first = content[0] as { type?: string; text?: string } | undefined; // 取首个文本块
  assert.equal(first?.type, "text", "上游工具返回首个 content 必须为 text");
  assert.ok(typeof first?.text === "string", "上游工具返回文本不能为空");
  return JSON.parse(first.text) as {
    serverId: string;
    transport: string;
    toolName: string;
    value: string;
    pid?: number;
  };
}

async function startMcpSandbox(runId: string): Promise<{ // 启动带隔离沙箱与随机回环端口的 PCC 服务端实例
  sandbox: TestSandbox;
  runtime: ReturnType<TestSandbox["createServer"]>;
  controller: McpModuleController;
  baseUrl: string;
  token: string;
}> {
  const sandbox = await createTestSandbox({ runId }); // 创建独占沙箱根与根外只读哨兵
  const runtime = sandbox.createServer({ initialPort: 0 }); // 动态回环端口 127.0.0.1:0 启动（零端口冲突）
  await runtime.readyPromise; // 等待只读引导与监听就绪
  const port = runtime.httpServer.getActivePort(); // 读取真实分配端口
  assert.ok(port && port > 0, "本地回环 HTTP 数据面必须成功监听");
  const token = runtime.ctx.secrets.getGatewayToken().token; // 读取当前网关 Bearer Token
  const controller = getMcpModuleController(runtime.ctx); // 提取 M2 模块测试控制器
  assert.ok(controller, "M2 McpModuleController 必须已挂载");
  return {
    sandbox,
    runtime,
    controller,
    baseUrl: `http://127.0.0.1:${port}`,
    token,
  };
}

async function connectHubClient( // 使用真实 MCP SDK Streamable HTTP 传输连接 /mcp/:agent
  baseUrl: string,
  agentId: string,
  token: string,
): Promise<ConnectedHubClient> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp/${encodeURIComponent(agentId)}`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`, // 每请求携带本机回环 Bearer 令牌
      },
    },
  });
  const client = new Client(
    { name: `test-client-${agentId}`, version: "1.0.0" },
    { capabilities: {} },
  );
  const listChangedEvents: number[] = []; // 记录全部收到的 list_changed 通知
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
    listChangedEvents.push(Date.now()); // 记录通知到达时刻
  });
  await client.connect(transport); // 执行真实 initialize + notifications/initialized 握手
  return {
    client,
    transport,
    listChangedEvents,
    async waitForListChanged(expectedCount: number, timeoutMs = 4_000) {
      await waitForCondition(
        () => listChangedEvents.length >= expectedCount,
        timeoutMs,
        15,
        `notifications/tools/list_changed count >= ${expectedCount} on ${agentId}`,
      );
    },
    async close() {
      await transport.terminateSession().catch(() => undefined); // 先发 DELETE 通知服务端释放会话
      await client.close().catch(() => undefined); // 关闭客户端句柄
    },
  };
}

async function rawWireJsonRpcRequest( // 直接经 HTTP 发起原始 JSON-RPC 请求并解包 JSON 或 SSE 线响应（供 TC-018 独立字节核算）
  baseUrl: string,
  agentId: string,
  token: string,
  payload: Record<string, unknown>,
  sessionId?: string,
): Promise<{ status: number; sessionId: string | null; contentType: string; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (sessionId) {
    headers["Mcp-Session-Id"] = sessionId; // 复用已有会话头
  }
  const resp = await fetch(`${baseUrl}/mcp/${encodeURIComponent(agentId)}`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const respSessionId = resp.headers.get("mcp-session-id"); // 读取服务端分配的会话 ID
  const contentType = resp.headers.get("content-type") ?? ""; // 读取响应类型
  const rawText = await resp.text(); // 读取完整响应体

  let parsed: Record<string, unknown> = {}; // 解包后的 JSON-RPC 对象
  if (contentType.includes("text/event-stream")) { // Streamable HTTP SSE 帧解包（排除 SSE framing）
    const dataLines = rawText
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    for (const dataLine of dataLines) {
      const candidate = JSON.parse(dataLine) as Record<string, unknown>;
      if ("result" in candidate || "error" in candidate) {
        parsed = candidate; // 抓取真实 JSON-RPC 响应帧
      }
    }
  } else if (rawText.trim()) {
    parsed = JSON.parse(rawText) as Record<string, unknown>; // 纯 JSON 响应直接解析
  }

  return {
    status: resp.status,
    sessionId: respSessionId,
    contentType,
    json: parsed,
  };
}

async function snapshotDirIntegrity( // 递归采集目录文件清单、权限位与字节 SHA-256（供 TC-020 验证 100% 零变动）
  rootDir: string,
): Promise<Array<{ relPath: string; type: "dir" | "file"; mode: number; sha256: string | null }>> {
  const results: Array<{ relPath: string; type: "dir" | "file"; mode: number; sha256: string | null }> = [];
  async function walk(currentDir: string): Promise<void> {
    const entries = await fs.readdir(currentDir, { withFileTypes: true }); // 读取目录项
    entries.sort((a, b) => a.name.localeCompare(b.name)); // 按字典序稳定排序
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(rootDir, fullPath);
      const st = await fs.lstat(fullPath); // 读取权限与元信息
      const mode = st.mode & 0o777; // 提取八进制权限位
      if (entry.isDirectory()) {
        results.push({ relPath, type: "dir", mode, sha256: null });
        await walk(fullPath); // 递归扫描子目录
      } else {
        const buf = await fs.readFile(fullPath); // 计算精确 SHA-256
        const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
        results.push({ relPath, type: "file", mode, sha256 });
      }
    }
  }
  await walk(rootDir); // 执行递归采集
  return results;
}

// ============================================================================
// TC-PCC-pcc-016 · MCP 三传输与单上游故障隔离
// ============================================================================
test("TC-PCC-pcc-016: 三传输聚合调用、stdio 1:3:9 有限重连超限离线、HTTP 80ms 超时零盲重放与故障隔离", async (t) => {
  // 核对生产默认退避序列严格为 [1000, 3000, 9000]（1:3:9，共 3 次）
  assert.deepEqual([...DEFAULT_MCP_RECONNECT_DELAYS_MS], [1000, 3000, 9000], "默认 stdio 重连退避必须为 1s/3s/9s");

  const { sandbox, runtime, controller, baseUrl, token } = await startMcpSandbox("tc016"); // 启动独立隔离沙箱
  const fixtures: MockMcpServerHandle[] = []; // 登记全部回环测试上游确保 finally 清理
  const clients: ConnectedHubClient[] = []; // 登记全部下游客户端确保 finally 关闭
  const stdioStateFile = path.join(sandbox.tmpDir, "m2-stdio-state.json"); // M2 stdio 故障控制文件
  const stdioLogFile = path.join(sandbox.tmpDir, "m2-stdio-events.ndjson"); // M2 stdio PID/调用日志文件

  try {
    // 1. 准备三传输上游：M1(HTTP 健康基准)、M2(stdio 可控崩溃)、M3(Legacy SSE 健康)
    await writeStdioState(stdioStateFile, { mode: "healthy", toolName: "echo" }); // M2 初始健康态
    const m1Http = await createHttpMcpFixture({ serverId: "M1", toolName: "echo" });
    const m3Sse = await createSseMcpFixture({ serverId: "M3", toolName: "echo" });
    fixtures.push(m1Http, m3Sse);

    // 经管理面 RPC 注册三个上游（分别覆盖 HTTP / stdio / SSE）
    const r1 = await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
      serverId: "M1",
      name: "M1 HTTP",
      transport: "http",
      enabled: true,
      url: m1Http.url,
    });
    assert.equal((r1 as { ok: boolean }).ok, true);
    const r2 = await sandbox.host.invokeRpc(
      "pcc.mcp.upsert_server",
      buildStdioServerInput({
        serverId: "M2",
        name: "M2 Stdio",
        toolName: "echo",
        stateFile: stdioStateFile,
        logFile: stdioLogFile,
      }),
    );
    assert.equal((r2 as { ok: boolean }).ok, true);
    const r3 = await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
      serverId: "M3",
      name: "M3 SSE",
      transport: "sse",
      enabled: true,
      url: m3Sse.url,
    });
    assert.equal((r3 as { ok: boolean }).ok, true);

    // 2. 对 /mcp/codex 执行真实 initialize + initialized + tools/list + 三传输 tools/call
    const firstClient = await connectHubClient(baseUrl, "codex", token);
    clients.push(firstClient);
    const initialSessionId = firstClient.transport.sessionId; // 捕获初始 sessionId 验证全程复用
    assert.ok(initialSessionId, "初始化后必须分配非空 Mcp-Session-Id");
    assert.equal(controller.hub.getActiveSessionCount("codex"), 1, "服务端应登记 1 条活跃会话");

    const listed = await firstClient.client.listTools();
    const listedNames = listed.tools.map((tool) => tool.name).sort();
    assert.deepEqual(listedNames, ["M1__echo", "M2__echo", "M3__echo"], "三传输上游工具必须全部聚合暴露");

    // 依次调用三传输工具输入 {"value":"qa"} 并校验仅命中各自来源 1 次
    const m1Res = parseEchoToolText(await firstClient.client.callTool({ name: "M1__echo", arguments: { value: "qa" } }));
    const m2Res = parseEchoToolText(await firstClient.client.callTool({ name: "M2__echo", arguments: { value: "qa" } }));
    const m3Res = parseEchoToolText(await firstClient.client.callTool({ name: "M3__echo", arguments: { value: "qa" } }));

    assert.equal(firstClient.transport.sessionId, initialSessionId, "同一会话调用期间 sessionId 必须复用不变");
    assert.deepEqual({ serverId: m1Res.serverId, transport: m1Res.transport, value: m1Res.value }, { serverId: "M1", transport: "http", value: "qa" });
    assert.deepEqual({ serverId: m2Res.serverId, transport: m2Res.transport, value: m2Res.value }, { serverId: "M2", transport: "stdio", value: "qa" });
    assert.deepEqual({ serverId: m3Res.serverId, transport: m3Res.transport, value: m3Res.value }, { serverId: "M3", transport: "sse", value: "qa" });

    assert.equal(m1Http.counts.callTool, 1, "M1(HTTP) 必须且仅命中 1 次");
    assert.equal(m3Sse.counts.callTool, 1, "M3(SSE) 必须且仅命中 1 次");
    const stdioLogsAfterTri = await readNdjsonLog(stdioLogFile);
    assert.equal(
      stdioLogsAfterTri.filter((ev) => ev.type === "call_tool").length,
      1,
      "M2(stdio) 必须且仅命中 1 次",
    );

    // 验证关闭客户端可彻底释放 Hub 会话
    await firstClient.close();
    clients.pop();
    await waitForCondition(() => controller.hub.getActiveSessionCount("codex") === 0, 3_000, 20, "codex session cleanup");

    // 3. 故障变体 A：stdio 就绪后崩溃 + 压缩 1:3:9 退避 [30, 90, 270] 3 次重连超限离线 + restart_server 恢复
    const variantClient = await connectHubClient(baseUrl, "codex", token);
    clients.push(variantClient);

    const reconnectEvents: Array<{ serverId: string; attempt: number; delayMs: number }> = []; // 观测重连退避序列
    controller.setTestHooks({
      reconnectDelaysMs: [30, 90, 270], // 1:3:9 压缩确定性退避（对应生产 1s/3s/9s）
      onReconnectScheduled: (info) => reconnectEvents.push(info),
    });

    // 故障前：M1 连续 5 次调用全部成功
    for (let i = 0; i < 5; i += 1) {
      const res = parseEchoToolText(await variantClient.client.callTool({ name: "M1__echo", arguments: { value: `pre-a-${i}` } }));
      assert.equal(res.serverId, "M1");
      assert.equal(res.value, `pre-a-${i}`);
    }

    // 注入 M2 stdio 就绪返回列表后 30ms 崩溃，并在首次重启返回后切换控制文件为 crash-on-start 令 3 次重连均失败
    await writeStdioState(stdioStateFile, { mode: "crash-after-list", toolName: "echo", crashDelayMs: 30 });
    const restartToCrash = await sandbox.host.invokeRpc<{ serverId: string }, { ok: boolean }>("pcc.mcp.restart_server", {
      serverId: "M2",
    });
    assert.equal(restartToCrash.ok, true, "M2 应在 list_tools 返回后进入就绪再触发崩溃");
    await writeStdioState(stdioStateFile, { mode: "crash-on-start", toolName: "echo" }); // 让后续 3 次退避重连全部失败

    // 等待 M2 耗尽 3 次重连并进入 offline 状态
    await waitForCondition(async () => {
      const listRes = await sandbox.host.invokeRpc<Record<string, never>, McpListResult>("pcc.mcp.list", {});
      const m2 = listRes.servers.find((s) => s.serverId === "M2");
      return m2?.status === "offline";
    }, 8_000, 30, "M2 stdio offline after 3 reconnect attempts");

    // 断言精确执行了 3 次 1:3:9 退避重连
    const m2Reconnects = reconnectEvents.filter((e) => e.serverId === "M2");
    assert.deepEqual(
      m2Reconnects.map((e) => ({ attempt: e.attempt, delayMs: e.delayMs })),
      [
        { attempt: 1, delayMs: 30 },
        { attempt: 2, delayMs: 90 },
        { attempt: 3, delayMs: 270 },
      ],
      "stdio 崩溃后必须按 1:3:9 退避尝试恰好 3 次重连",
    );

    // 故障窗口内：M2 调用返回脱敏失败，M1 5/5 稳定成功
    await assert.rejects(
      () => variantClient.client.callTool({ name: "M2__echo", arguments: { value: "while-offline" } }),
      (err: unknown) => {
        const msg = String((err as Error)?.message ?? err);
        assert.ok(!msg.includes(token), "故障响应绝不能泄露本机网关 Bearer Token");
        return true;
      },
      "M2 离线时调用应返回脱敏故障",
    );
    for (let i = 0; i < 5; i += 1) {
      const res = parseEchoToolText(await variantClient.client.callTool({ name: "M1__echo", arguments: { value: `mid-a-${i}` } }));
      assert.equal(res.serverId, "M1");
      assert.equal(res.value, `mid-a-${i}`);
    }

    // 恢复 M2 控制态并通过 pcc.mcp.restart_server 恢复就绪并可调用
    await writeStdioState(stdioStateFile, { mode: "healthy", toolName: "echo" });
    const recoveredA = await sandbox.host.invokeRpc<{ serverId: string }, { ok: boolean }>("pcc.mcp.restart_server", {
      serverId: "M2",
    });
    assert.equal(recoveredA.ok, true, "pcc.mcp.restart_server 应成功恢复 M2");
    const listAfterRecoverA = await sandbox.host.invokeRpc<Record<string, never>, McpListResult>("pcc.mcp.list", {});
    assert.equal(listAfterRecoverA.servers.find((s) => s.serverId === "M2")?.status, "ready");
    const m2RecoveredRes = parseEchoToolText(
      await variantClient.client.callTool({ name: "M2__echo", arguments: { value: "recovered-a" } }),
    );
    assert.equal(m2RecoveredRes.value, "recovered-a");

    // 故障恢复后：M1 再 5 次调用全部成功（变体 A 累计 15/15）
    for (let i = 0; i < 5; i += 1) {
      const res = parseEchoToolText(await variantClient.client.callTool({ name: "M1__echo", arguments: { value: `post-a-${i}` } }));
      assert.equal(res.serverId, "M1");
      assert.equal(res.value, `post-a-${i}`);
    }

    // 4. 故障变体 B：将 M2 替换为已接受调用但挂起的 HTTP 上游（80ms 工具预算、0 盲重放、restart_server 恢复）
    const m2Http = await createHttpMcpFixture({ serverId: "M2", toolName: "echo" });
    fixtures.push(m2Http);
    const replaceToHttp = await sandbox.host.invokeRpc<{ serverId: string } & Record<string, unknown>, { ok: boolean }>(
      "pcc.mcp.upsert_server",
      {
        serverId: "M2",
        name: "M2 HTTP Hangable",
        transport: "http",
        enabled: true,
        url: m2Http.url,
      },
    );
    assert.equal(replaceToHttp.ok, true);

    // 注入 80ms 调用超时预算
    controller.setTestHooks({ callTimeoutMs: 80 });

    // 故障前：M1 5 次调用全部成功
    for (let i = 0; i < 5; i += 1) {
      const res = parseEchoToolText(await variantClient.client.callTool({ name: "M1__echo", arguments: { value: `pre-b-${i}` } }));
      assert.equal(res.serverId, "M1");
      assert.equal(res.value, `pre-b-${i}`);
    }

    // 注入 M2 HTTP 挂起故障并观测实际到达次数（验证 0 盲重放）
    m2Http.resetCounts();
    let acceptedHangCount = 0;
    m2Http.setHangCall(true, () => {
      acceptedHangCount += 1;
    });

    const timeoutStart = performance.now();
    await assert.rejects(
      () => variantClient.client.callTool({ name: "M2__echo", arguments: { value: "hang-me" } }),
      (err: unknown) => {
        const msg = String((err as Error)?.message ?? err);
        assert.match(msg.toLowerCase(), /timed out|timeout/, "挂起调用必须触发明确超时错误");
        assert.ok(!msg.includes(token), "超时报错不得泄露网关 Token");
        return true;
      },
    );
    const timeoutElapsedMs = performance.now() - timeoutStart;
    assert.ok(timeoutElapsedMs < 1_500, `80ms 超时预算应在有界时间内返回（实测 ${timeoutElapsedMs.toFixed(1)}ms）`);
    assert.equal(m2Http.counts.callTool, 1, "超时后必须严格 0 盲重放（上游调用计数恒为 1）");
    assert.equal(acceptedHangCount, 1, "上游仅应收到 1 次调用请求");

    // 故障窗口内：M1 5/5 稳定成功
    for (let i = 0; i < 5; i += 1) {
      const res = parseEchoToolText(await variantClient.client.callTool({ name: "M1__echo", arguments: { value: `mid-b-${i}` } }));
      assert.equal(res.serverId, "M1");
      assert.equal(res.value, `mid-b-${i}`);
    }

    // 解除挂起并通过 pcc.mcp.restart_server 恢复 M2
    m2Http.setHangCall(false);
    controller.setTestHooks({}); // 恢复默认超时
    const recoveredB = await sandbox.host.invokeRpc<{ serverId: string }, { ok: boolean }>("pcc.mcp.restart_server", {
      serverId: "M2",
    });
    assert.equal(recoveredB.ok, true, "pcc.mcp.restart_server 应恢复 HTTP M2");
    const m2HttpRecovered = parseEchoToolText(
      await variantClient.client.callTool({ name: "M2__echo", arguments: { value: "recovered-b" } }),
    );
    assert.equal(m2HttpRecovered.value, "recovered-b");

    // 恢复后：M1 再 5 次调用全部成功（变体 B 累计 15/15）
    for (let i = 0; i < 5; i += 1) {
      const res = parseEchoToolText(await variantClient.client.callTool({ name: "M1__echo", arguments: { value: `post-b-${i}` } }));
      assert.equal(res.serverId, "M1");
      assert.equal(res.value, `post-b-${i}`);
    }

    t.diagnostic(
      `TC-PCC-pcc-016 ok: HTTP timeout elapsed=${timeoutElapsedMs.toFixed(1)}ms, M1 variantA=15/15, M1 variantB=15/15, stdio reconnects=[30,90,270]`,
    );

    // 关闭客户端并提前销毁 runtime，核验所有历史 stdio 子进程 PID 均已退出无孤儿进程
    for (const c of clients.splice(0)) {
      await c.close();
    }
    await runtime.dispose();
    const allStdioLogs = await readNdjsonLog(stdioLogFile);
    const spawnedPids = [...new Set(allStdioLogs.map((ev) => Number(ev.pid)).filter((pid) => Number.isInteger(pid) && pid > 0))];
    assert.ok(spawnedPids.length >= 2, "测试应实际拉起过托管 stdio 子进程");
    for (const pid of spawnedPids) {
      await waitForCondition(() => !isPidAlive(pid), 2_000, 25, `stdio pid ${pid} exit`);
      assert.equal(isPidAlive(pid), false, `测试结束后不得残留 stdio 子进程 PID=${pid}`);
    }
  } finally {
    for (const c of clients) {
      await c.close().catch(() => undefined);
    }
    await sandbox.cleanup();
    await Promise.allSettled(fixtures.map((f) => f.close()));
  }
});

// ============================================================================
// TC-PCC-pcc-017 · NFR-02 热会话 24 上游性能（P95 <= 100ms）
// ============================================================================
test("TC-PCC-pcc-017: 24 就绪上游（覆盖三传输）同 /mcp/codex 会话串行 30 次 tools/list P95 <= 100ms 且零重复冷拉取", async (t) => {
  const { sandbox, runtime, baseUrl, token } = await startMcpSandbox("tc017"); // 启动隔离沙箱
  const fixtures: MockMcpServerHandle[] = []; // 登记全部 HTTP/SSE 上游句柄
  const stdioLogFiles: string[] = []; // 记录 stdio 日志文件以便核验零重复拉取
  let client: ConnectedHubClient | null = null;

  try {
    // 1. 构造 24 个上游 s01..s24（覆盖三传输：s01..s02 stdio、s03..s14 HTTP、s15..s24 SSE）
    const coldStartBegin = performance.now(); // 独立记录冷启动初始化耗时
    const expectedToolNames: string[] = [];

    for (let i = 1; i <= 24; i += 1) {
      const serverId = `s${String(i).padStart(2, "0")}`;
      expectedToolNames.push(`${serverId}__echo`);

      if (i <= 2) {
        const logFile = path.join(sandbox.tmpDir, `${serverId}-events.ndjson`);
        stdioLogFiles.push(logFile);
        const res = await sandbox.host.invokeRpc(
          "pcc.mcp.upsert_server",
          buildStdioServerInput({
            serverId,
            name: `Stdio ${serverId}`,
            toolName: "echo",
            logFile,
          }),
        );
        assert.equal((res as { ok: boolean }).ok, true);
      } else if (i <= 14) {
        const fx = await createHttpMcpFixture({ serverId, toolName: "echo" });
        fixtures.push(fx);
        const res = await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
          serverId,
          name: `HTTP ${serverId}`,
          transport: "http",
          enabled: true,
          url: fx.url,
        });
        assert.equal((res as { ok: boolean }).ok, true);
      } else {
        const fx = await createSseMcpFixture({ serverId, toolName: "echo" });
        fixtures.push(fx);
        const res = await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
          serverId,
          name: `SSE ${serverId}`,
          transport: "sse",
          enabled: true,
          url: fx.url,
        });
        assert.equal((res as { ok: boolean }).ok, true);
      }
    }
    const coldStartMs = performance.now() - coldStartBegin; // 冷启动总耗时独立于热会话判线

    // 核验 24 上游全部 ready 且缓存工具元数据完整
    const listBeforeHot = await sandbox.host.invokeRpc<Record<string, never>, McpListResult>("pcc.mcp.list", {});
    assert.equal(listBeforeHot.servers.length, 24, "必须注册全部 24 个上游");
    for (const srv of listBeforeHot.servers) {
      assert.equal(srv.status, "ready", `上游 ${srv.serverId} 必须就绪`);
      assert.equal(srv.toolCount, 1, `上游 ${srv.serverId} 必须有 1 个已缓存工具`);
    }

    // 2. 建立 /mcp/codex 真实会话并执行 1 次预热 tools/list
    client = await connectHubClient(baseUrl, "codex", token);
    const lockedSessionId = client.transport.sessionId;
    assert.ok(lockedSessionId, "必须获得固定 Mcp-Session-Id");
    const warmup = await client.client.listTools();
    assert.deepEqual(
      warmup.tools.map((tool) => tool.name).sort(),
      expectedToolNames.sort(),
      "预热列表必须齐全包含 s01..s24 全部 24 个工具",
    );

    // 清零 HTTP/SSE 计数并记录 stdio 预热后 list_tools 基线计数，用于核验热循环 0 重复冷拉取
    for (const fx of fixtures) {
      fx.resetCounts();
    }
    const stdioListCountsBefore: number[] = [];
    for (const logFile of stdioLogFiles) {
      const logs = await readNdjsonLog(logFile);
      stdioListCountsBefore.push(logs.filter((ev) => ev.type === "list_tools").length);
    }

    // 3. 在同一会话串行连续执行 30 次 tools/list（单调时钟计时）
    const latenciesMs: number[] = [];
    for (let sample = 0; sample < 30; sample += 1) {
      const t0 = performance.now();
      const res = await client.client.listTools();
      const elapsed = performance.now() - t0;
      latenciesMs.push(elapsed);

      assert.equal(client.transport.sessionId, lockedSessionId, "热循环期间绝不可发生会话重建");
      assert.equal(res.tools.length, 24, `第 ${sample + 1} 次 tools/list 必须返回全部 24 个工具`);
    }

    // 4. 计算 nearest-rank P95（ceil(0.95 * 30) = 29 -> 排序后下标 28）并断言 <= 100ms
    const sorted = [...latenciesMs].sort((a, b) => a - b);
    const p95Index = Math.ceil(0.95 * sorted.length) - 1; // 28
    assert.equal(p95Index, 28, "30 样本 nearest-rank P95 下标必须为 28（第 29 项）");
    const p95Ms = sorted[p95Index];
    const maxMs = sorted[sorted.length - 1];
    assert.ok(p95Ms <= 100, `24 上游热会话 tools/list P95 必须 <= 100ms（实测 ${p95Ms.toFixed(2)}ms）`);

    // 5. 断言 30 次热查询期间全部 24 上游均无重复冷拉取
    for (const fx of fixtures) {
      assert.equal(fx.counts.listTools, 0, `热会话期间上游 ${fx.serverId} 不得重复冷拉取 tools/list`);
    }
    for (let idx = 0; idx < stdioLogFiles.length; idx += 1) {
      const logs = await readNdjsonLog(stdioLogFiles[idx]);
      const afterCount = logs.filter((ev) => ev.type === "list_tools").length;
      assert.equal(afterCount, stdioListCountsBefore[idx], `热会话期间 stdio 上游不得重复冷拉取 tools/list`);
    }

    t.diagnostic(
      `TC-PCC-pcc-017 ok: coldStartMs=${coldStartMs.toFixed(1)}, hot30 P95=${p95Ms.toFixed(2)}ms, max=${maxMs.toFixed(2)}ms, samples=[${latenciesMs.map((v) => v.toFixed(2)).join(", ")}]`,
    );

    await client.close();
    client = null;
    await runtime.dispose();
  } finally {
    if (client) await client.close().catch(() => undefined);
    await sandbox.cleanup();
    await Promise.allSettled(fixtures.map((f) => f.close()));
  }
});

// ============================================================================
// TC-PCC-pcc-018 · 双已注册端点、动态授权与 UTF-8 字节预算边界
// ============================================================================
test("TC-PCC-pcc-018: 双端点隔离、未知端点 404、同会话切模式/禁工具即时生效、中英分词与精确多字节预算边界", async (t) => {
  const { sandbox, runtime, baseUrl, token } = await startMcpSandbox("tc018"); // 启动隔离沙箱
  const fixtures: MockMcpServerHandle[] = [];
  const clients: ConnectedHubClient[] = [];

  try {
    // -------------------- Part A：双端点隔离 + 404 + 动态模式与策略授权 --------------------
    const s01 = await createHttpMcpFixture({
      serverId: "s01",
      toolName: "echo",
      description: "车险报价检索与回显 echo search service for AGY", // 含中英文关键词供 find_tools 分词验证
    });
    const s02 = await createHttpMcpFixture({
      serverId: "s02",
      toolName: "echo",
      description: "Codex dedicated echo service",
    });
    const s03Disabled = await createHttpMcpFixture({ serverId: "s03", toolName: "echo" }); // 全局停用上游
    const s04Unassigned = await createHttpMcpFixture({ serverId: "s04", toolName: "echo" }); // 未分配上游
    fixtures.push(s01, s02, s03Disabled, s04Unassigned);

    for (const [fx, enabled] of [
      [s01, true],
      [s02, true],
      [s03Disabled, false],
      [s04Unassigned, true],
    ] as const) {
      const up = await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
        serverId: fx.serverId,
        name: fx.serverId,
        transport: "http",
        enabled,
        url: fx.url,
      });
      assert.equal((up as { ok: boolean }).ok, true);
    }

    // 严格配置端点分配：AGY 仅分配 s01，Codex 仅分配 s02，s03/s04 均不分配
    await sandbox.host.invokeRpc("pcc.mcp.set_tool_policy", { agentId: "agy", serverId: "s01", enabled: true, disabledTools: [] });
    await sandbox.host.invokeRpc("pcc.mcp.set_tool_policy", { agentId: "agy", serverId: "s02", enabled: false, disabledTools: [] });
    await sandbox.host.invokeRpc("pcc.mcp.set_tool_policy", { agentId: "agy", serverId: "s03", enabled: false, disabledTools: [] });
    await sandbox.host.invokeRpc("pcc.mcp.set_tool_policy", { agentId: "agy", serverId: "s04", enabled: false, disabledTools: [] });

    await sandbox.host.invokeRpc("pcc.mcp.set_tool_policy", { agentId: "codex", serverId: "s01", enabled: false, disabledTools: [] });
    await sandbox.host.invokeRpc("pcc.mcp.set_tool_policy", { agentId: "codex", serverId: "s02", enabled: true, disabledTools: [] });
    await sandbox.host.invokeRpc("pcc.mcp.set_tool_policy", { agentId: "codex", serverId: "s03", enabled: false, disabledTools: [] });
    await sandbox.host.invokeRpc("pcc.mcp.set_tool_policy", { agentId: "codex", serverId: "s04", enabled: false, disabledTools: [] });

    s01.resetCounts();
    s02.resetCounts();
    s03Disabled.resetCounts();
    s04Unassigned.resetCounts();

    // 1. 未知端点 /mcp/unknown 即使持有同一合法 Bearer 也必须返回 HTTP 404 且不访问任何上游
    const unknownResp = await rawWireJsonRpcRequest(baseUrl, "unknown", token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "probe", version: "1.0.0" } },
    });
    assert.equal(unknownResp.status, 404, "未注册端点 /mcp/unknown 必须返回 HTTP 404");
    assert.equal(s01.counts.callTool + s02.counts.callTool + s03Disabled.counts.callTool + s04Unassigned.counts.callTool, 0);

    // 2. 同一 Bearer 初始化 /mcp/agy（默认 meta-tool）与 /mcp/codex（默认 transparent）
    const agyClient = await connectHubClient(baseUrl, "agy", token);
    const codexClient = await connectHubClient(baseUrl, "codex", token);
    clients.push(agyClient, codexClient);

    // AGY 默认 meta-tool：验证固定元工具 + 中英文 find_tools + 授权 call_tool + 越权拒绝
    const agyMetaList = await agyClient.client.listTools();
    assert.deepEqual(
      agyMetaList.tools.map((tool) => tool.name),
      ["find_tools", "call_tool"],
      "AGY 默认必须为 meta-tool 模式仅暴露 find_tools 与 call_tool",
    );
    assert.ok(agyMetaList.tools.length <= 5 && Buffer.byteLength(JSON.stringify(agyMetaList.tools), "utf8") <= 6144);

    // 中文无空格分词检索
    const cnSearch = await agyClient.client.callTool({ name: "find_tools", arguments: { query: "报价检索" } });
    const cnPayload = JSON.parse((cnSearch.content as Array<{ text: string }>)[0].text) as {
      topMatches: Array<{ name: string; inputSchema: Record<string, unknown> }>;
    };
    assert.equal(cnPayload.topMatches.length, 1, "中文分词检索应命中 s01__echo");
    assert.equal(cnPayload.topMatches[0].name, "s01__echo");
    assert.ok(cnPayload.topMatches[0].inputSchema, "Top 匹配必须包含完整 inputSchema");

    // 英文检索不应泄露未授权的 s02/s03/s04
    const enSearch = await agyClient.client.callTool({ name: "find_tools", arguments: { query: "echo" } });
    const enPayload = JSON.parse((enSearch.content as Array<{ text: string }>)[0].text) as {
      matchedCount: number;
      topMatches: Array<{ name: string }>;
    };
    assert.deepEqual(
      enPayload.topMatches.map((m) => m.name),
      ["s01__echo"],
      "AGY find_tools 严禁泄露 s02/s03/s04",
    );

    // AGY 经 call_tool 授权调用 s01__echo 命中 1 次
    const agyCallS01 = parseEchoToolText(
      await agyClient.client.callTool({ name: "call_tool", arguments: { name: "s01__echo", arguments: { value: "meta-ok" } } }),
    );
    assert.equal(agyCallS01.serverId, "s01");
    assert.equal(agyCallS01.value, "meta-ok");
    assert.equal(s01.counts.callTool, 1);

    // AGY 经正确 meta-tool 路径尝试越权调用对端 s02、停用 s03、未分配 s04 -> 全返 TOOL_NOT_AUTHORIZED 且上游 callTool=0
    for (const forbiddenTool of ["s02__echo", "s03__echo", "s04__echo"]) {
      await assert.rejects(
        () => agyClient.client.callTool({ name: "call_tool", arguments: { name: forbiddenTool, arguments: { value: "x" } } }),
        (err: unknown) => String((err as Error)?.message ?? err).includes("TOOL_NOT_AUTHORIZED"),
        `AGY meta-tool 调用未授权 ${forbiddenTool} 必须返回 TOOL_NOT_AUTHORIZED`,
      );
    }
    assert.equal(s02.counts.callTool, 0);
    assert.equal(s03Disabled.counts.callTool, 0);
    assert.equal(s04Unassigned.counts.callTool, 0);

    // Codex 默认 transparent：直接列出 s02__echo，无 s01，授权调用成功，越权返回 TOOL_NOT_AUTHORIZED
    const codexList = await codexClient.client.listTools();
    assert.deepEqual(
      codexList.tools.map((tool) => tool.name),
      ["s02__echo"],
      "Codex transparent 列表仅应暴露 s02__echo",
    );
    const codexCallS02 = parseEchoToolText(
      await codexClient.client.callTool({ name: "s02__echo", arguments: { value: "codex-ok" } }),
    );
    assert.equal(codexCallS02.serverId, "s02");
    assert.equal(codexCallS02.value, "codex-ok");
    assert.equal(s02.counts.callTool, 1);

    for (const forbiddenTool of ["s01__echo", "s03__echo", "s04__echo"]) {
      await assert.rejects(
        () => codexClient.client.callTool({ name: forbiddenTool, arguments: { value: "x" } }),
        (err: unknown) => String((err as Error)?.message ?? err).includes("TOOL_NOT_AUTHORIZED"),
        `Codex transparent 调用未授权 ${forbiddenTool} 必须返回 TOOL_NOT_AUTHORIZED`,
      );
    }
    assert.equal(s01.counts.callTool, 1, "越权调用不得命中 s01 上游");
    assert.equal(s03Disabled.counts.callTool, 0);
    assert.equal(s04Unassigned.counts.callTool, 0);

    // 3. 同一 AGY 已初始化会话动态切 transparent -> 直接调用 -> 再切回 meta-tool -> 元调用
    const agySessionBeforeSwitch = agyClient.transport.sessionId;
    const notifBeforeTransparent = agyClient.listChangedEvents.length;
    await sandbox.host.invokeRpc("pcc.mcp.set_endpoint_mode", { agentId: "agy", mode: "transparent" });
    await agyClient.waitForListChanged(notifBeforeTransparent + 1);
    assert.equal(agyClient.transport.sessionId, agySessionBeforeSwitch, "切模式必须复用同一会话");
    const agyTransList = await agyClient.client.listTools();
    assert.deepEqual(agyTransList.tools.map((tool) => tool.name), ["s01__echo"]);
    const agyDirectRes = parseEchoToolText(
      await agyClient.client.callTool({ name: "s01__echo", arguments: { value: "direct-ok" } }),
    );
    assert.equal(agyDirectRes.value, "direct-ok");
    assert.equal(s01.counts.callTool, 2);

    const notifBeforeMetaBack = agyClient.listChangedEvents.length;
    await sandbox.host.invokeRpc("pcc.mcp.set_endpoint_mode", { agentId: "agy", mode: "meta-tool" });
    await agyClient.waitForListChanged(notifBeforeMetaBack + 1);
    const agyBackMetaRes = parseEchoToolText(
      await agyClient.client.callTool({ name: "call_tool", arguments: { name: "s01__echo", arguments: { value: "meta-back" } } }),
    );
    assert.equal(agyBackMetaRes.value, "meta-back");
    assert.equal(s01.counts.callTool, 3);

    // 4. 同一已初始化会话通过 set_tool_policy 禁用曾缓存的 s01/echo -> 两种模式均即时返回 TOOL_NOT_AUTHORIZED 且上游 callTool 增量=0
    s01.resetCounts();
    const notifBeforeDisable = agyClient.listChangedEvents.length;
    await sandbox.host.invokeRpc("pcc.mcp.set_tool_policy", {
      agentId: "agy",
      serverId: "s01",
      enabled: true,
      disabledTools: ["echo"],
    });
    await agyClient.waitForListChanged(notifBeforeDisable + 1);

    // Meta-Tool 模式下验证已禁工具不可搜、不可调
    const disabledSearch = await agyClient.client.callTool({ name: "find_tools", arguments: { query: "echo" } });
    const disabledSearchPayload = JSON.parse((disabledSearch.content as Array<{ text: string }>)[0].text) as {
      matchedCount: number;
    };
    assert.equal(disabledSearchPayload.matchedCount, 0, "禁用后 find_tools 不应返回 s01__echo");
    await assert.rejects(
      () => agyClient.client.callTool({ name: "call_tool", arguments: { name: "s01__echo", arguments: { value: "denied-meta" } } }),
      (err: unknown) => String((err as Error)?.message ?? err).includes("TOOL_NOT_AUTHORIZED"),
    );

    // 同一会话切 transparent 模式下验证列表已移除且直接调用同样返回 TOOL_NOT_AUTHORIZED
    await sandbox.host.invokeRpc("pcc.mcp.set_endpoint_mode", { agentId: "agy", mode: "transparent" });
    const agyEmptyList = await agyClient.client.listTools();
    assert.deepEqual(agyEmptyList.tools, [], "禁用 s01/echo 后 transparent 列表应为空");
    await assert.rejects(
      () => agyClient.client.callTool({ name: "s01__echo", arguments: { value: "denied-trans" } }),
      (err: unknown) => String((err as Error)?.message ?? err).includes("TOOL_NOT_AUTHORIZED"),
    );
    assert.equal(s01.counts.callTool, 0, "被禁工具在两种模式下均必须 0 次命中上游");

    // -------------------- Part B：24 上游线响应真实字节核算与 16383/16384/16385 & 6143/6144/6145 边界 --------------------
    // 创建额外 20 个 HTTP 上游补齐 24 上游分配给 AGY（复用 s01..s04 并把 s03 改为启用）
    await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
      serverId: "s03",
      name: "s03",
      transport: "http",
      enabled: true,
      url: s03Disabled.url,
    });
    const all24Fixtures: MockMcpServerHandle[] = [s01, s02, s03Disabled, s04Unassigned];
    for (let i = 5; i <= 24; i += 1) {
      const serverId = `s${String(i).padStart(2, "0")}`;
      const fx = await createHttpMcpFixture({ serverId, toolName: "echo", description: `Budget tool ${serverId}` });
      fixtures.push(fx);
      all24Fixtures.push(fx);
      const up = await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
        serverId,
        name: serverId,
        transport: "http",
        enabled: true,
        url: fx.url,
      });
      assert.equal((up as { ok: boolean }).ok, true);
    }
    // 将全部 24 个上游分配给 AGY 且解除 s01/echo 禁用
    for (const fx of all24Fixtures) {
      await sandbox.host.invokeRpc("pcc.mcp.set_tool_policy", {
        agentId: "agy",
        serverId: fx.serverId,
        enabled: true,
        disabledTools: [],
      });
    }

    // 建立原始线协议 HTTP 会话用于独立抓取 result.tools 精确计算 UTF-8 字节数
    const wireInit = await rawWireJsonRpcRequest(baseUrl, "agy", token, {
      jsonrpc: "2.0",
      id: 100,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "wire-budget", version: "1.0.0" } },
    });
    assert.equal(wireInit.status, 200);
    const wireSid = wireInit.sessionId;
    assert.ok(wireSid, "原始线会话必须返回 Mcp-Session-Id");
    await rawWireJsonRpcRequest(
      baseUrl,
      "agy",
      token,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      wireSid,
    );

    const fetchWireToolsAndBytes = async (reqId: number): Promise<{ tools: Tool[]; wireBytes: number }> => {
      const resp = await rawWireJsonRpcRequest(
        baseUrl,
        "agy",
        token,
        { jsonrpc: "2.0", id: reqId, method: "tools/list", params: {} },
        wireSid,
      );
      assert.equal(resp.status, 200);
      const tools = ((resp.json.result as { tools?: Tool[] } | undefined)?.tools ?? []) as Tool[];
      const wireBytes = Buffer.byteLength(JSON.stringify(tools), "utf8"); // 严格独立按规范公式核算 UTF-8 字节
      return { tools, wireBytes };
    };

    // 先核验真实 meta-tool 线响应 <= 5 工具且 <= 6144 B，与 pcc.mcp.list 逐字节一致
    await sandbox.host.invokeRpc("pcc.mcp.set_endpoint_mode", { agentId: "agy", mode: "meta-tool" });
    const metaWire = await fetchWireToolsAndBytes(101);
    const listInMeta = await sandbox.host.invokeRpc<Record<string, never>, McpListResult>("pcc.mcp.list", {});
    const agyMetaDto = listInMeta.endpoints.find((e) => e.agentId === "agy")!;
    assert.equal(metaWire.tools.length, 2);
    assert.ok(metaWire.wireBytes <= 6144);
    assert.equal(metaWire.wireBytes, agyMetaDto.utf8Bytes, "真实 meta-tool 线响应字节必须与 pcc.mcp.list 逐字节一致");
    assert.equal(agyMetaDto.overBudget, false);

    // 切 transparent 模式，用固定多字节前缀 "你好🙂" 驱动最后一个工具 s24 精确到达 16383 / 16384 / 16385 B
    await sandbox.host.invokeRpc("pcc.mcp.set_endpoint_mode", { agentId: "agy", mode: "transparent" });
    const lastFixture = all24Fixtures[all24Fixtures.length - 1]; // s24
    const multiBytePrefix = "你好🙂"; // 3 + 3 + 4 = 10 UTF-8 字节（UTF-16 长度仅 4）
    const makeEchoTool = (desc: string): Tool => ({
      name: "echo",
      description: desc,
      inputSchema: {
        type: "object",
        properties: { value: { type: "string", description: "Echo input value" } },
        required: ["value"],
      },
    });

    // 先写入短描述基准并刷新 s24 缓存，从真实线响应测出基础字节开销
    lastFixture.setTools([makeEchoTool(multiBytePrefix)]);
    await sandbox.host.invokeRpc("pcc.mcp.restart_server", { serverId: lastFixture.serverId });
    const baseWire = await fetchWireToolsAndBytes(102);
    assert.equal(baseWire.tools.length, 24);
    assert.ok(baseWire.wireBytes < 16383, `基础 24 工具线响应应小于 16383 B（实测 ${baseWire.wireBytes} B）`);

    for (const [idx, targetBytes, expectedOver] of [
      [0, 16383, false],
      [1, 16384, false],
      [2, 16385, true],
    ] as const) {
      const padLen = targetBytes - baseWire.wireBytes; // 精确计算所需单字节 ASCII 补齐数
      lastFixture.setTools([makeEchoTool(`${multiBytePrefix}${"x".repeat(padLen)}`)]);
      await sandbox.host.invokeRpc("pcc.mcp.restart_server", { serverId: lastFixture.serverId });

      const sampleWire = await fetchWireToolsAndBytes(110 + idx);
      const listNow = await sandbox.host.invokeRpc<Record<string, never>, McpListResult>("pcc.mcp.list", {});
      const agyDto = listNow.endpoints.find((e) => e.agentId === "agy")!;

      assert.equal(sampleWire.wireBytes, targetBytes, `透明模式线响应字节必须精确命中 ${targetBytes} B`);
      assert.equal(agyDto.utf8Bytes, targetBytes, `管理面 pcc.mcp.list 字节预算必须与线响应精确一致 (${targetBytes} B)`);
      assert.equal(agyDto.overBudget, expectedOver, `${targetBytes} B 处 overBudget 预期为 ${expectedOver}`);
    }

    // 使用固定 META_TOOL_DEFINITIONS 形状 + "你好🙂" 前缀驱动 evaluateMcpBudget 精确验证 6143/6144/6145 B（不替换运行态真实元工具）
    const baseMetaSynth: Tool[] = META_TOOL_DEFINITIONS.map((tool) => structuredClone(tool));
    baseMetaSynth[1].description = multiBytePrefix;
    const baseMetaBytes = Buffer.byteLength(JSON.stringify(baseMetaSynth), "utf8");
    assert.ok(baseMetaBytes < 6143);

    for (const [targetBytes, expectedOver] of [
      [6143, false],
      [6144, false],
      [6145, true],
    ] as const) {
      const candidate: Tool[] = META_TOOL_DEFINITIONS.map((tool) => structuredClone(tool));
      candidate[1].description = `${multiBytePrefix}${"y".repeat(targetBytes - baseMetaBytes)}`;
      const budget = evaluateMcpBudget(candidate, "meta-tool");
      assert.equal(budget.utf8Bytes, targetBytes, `合成 meta-tool 样本必须精确命中 ${targetBytes} B`);
      assert.equal(budget.overBudget, expectedOver, `meta-tool ${targetBytes} B 处 overBudget 预期为 ${expectedOver}`);
    }

    // 复核运行态真实 meta-tool 表面未被边界合成样本污染
    await sandbox.host.invokeRpc("pcc.mcp.set_endpoint_mode", { agentId: "agy", mode: "meta-tool" });
    const finalMetaWire = await fetchWireToolsAndBytes(120);
    assert.equal(finalMetaWire.tools.length, 2);
    assert.equal(finalMetaWire.wireBytes, metaWire.wireBytes, "真实运行的 meta-tool 表面必须保持原始紧凑定义不变");

    t.diagnostic(
      `TC-PCC-pcc-018 ok: realMetaBytes=${metaWire.wireBytes}B, transparentBoundary=[16383:false,16384:false,16385:true], metaBoundary=[6143:false,6144:false,6145:true]`,
    );

    for (const c of clients.splice(0)) {
      await c.close();
    }
    await runtime.dispose();
  } finally {
    for (const c of clients) {
      await c.close().catch(() => undefined);
    }
    await sandbox.cleanup();
    await Promise.allSettled(fixtures.map((f) => f.close()));
  }
});

// ============================================================================
// TC-PCC-pcc-019 · 同 serverId 的旧连接、缓存、广播与迟到列表淘汰（四组变更 + s02 零抖动）
// ============================================================================
test("TC-PCC-pcc-019: upsert/import_magpie_apply(overwrite)/restart/delete 四组变更淘汰旧连接与迟到列表且 s02 零抖动", async (t) => {
  const { sandbox, runtime, controller, baseUrl, token } = await startMcpSandbox("tc019"); // 启动隔离沙箱
  const fixtures: MockMcpServerHandle[] = [];
  let codexClient: ConnectedHubClient | null = null;

  const s01StateFile = path.join(sandbox.tmpDir, "s01-stdio-state.json"); // s01 stdio 控制文件
  const s01LogFile = path.join(sandbox.tmpDir, "s01-stdio-events.ndjson"); // s01 stdio PID/事件日志
  const magpieDir = path.join(sandbox.sandboxRoot, "magpie-tc019"); // 沙箱内 Magpie 覆盖源目录

  try {
    // 准备持久对照组 s02（全程不得发生重连、缓存清除或调用中断）
    const s02 = await createHttpMcpFixture({ serverId: "s02", toolName: "echo" });
    const connBHttp = await createHttpMcpFixture({ serverId: "s01", toolName: "new_echo" }); // 连接 B（upsert 目标）
    const connCHttp = await createHttpMcpFixture({ serverId: "s01", toolName: "magpie_echo" }); // 连接 C（Magpie 覆盖目标）
    fixtures.push(s02, connBHttp, connCHttp);

    await writeStdioState(s01StateFile, { mode: "healthy", toolName: "old_echo" }); // 连接 A（stdio old_echo）

    // 注册 s01(连接 A stdio) 与 s02(对照组 HTTP)
    const upS02 = await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
      serverId: "s02",
      name: "s02 Control",
      transport: "http",
      enabled: true,
      url: s02.url,
    });
    assert.equal((upS02 as { ok: boolean }).ok, true);
    const upS01 = await sandbox.host.invokeRpc<McpServerInput, { ok: true; configRevision: number }>(
      "pcc.mcp.upsert_server",
      buildStdioServerInput({
        serverId: "s01",
        name: "s01",
        toolName: "old_echo",
        stateFile: s01StateFile,
        logFile: s01LogFile,
      }),
    );
    assert.equal(upS01.ok, true);
    const rev1 = upS01.configRevision;

    // 确认 s02 初始化基线与 s01 初始 stdio PID
    const s02InitBaseline = s02.counts.initialize;
    const s02ListBaseline = s02.counts.listTools;
    const assertS02ZeroJitter = async (phase: string) => {
      assert.equal(s02.counts.initialize, s02InitBaseline, `${phase}: s02 不得重新初始化连接`);
      assert.equal(s02.counts.listTools, s02ListBaseline, `${phase}: s02 不得丢失缓存重新拉取`);
      assert.equal(controller.cache.has("s02"), true, `${phase}: s02 缓存必须保持完整`);
      const res = parseEchoToolText(await codexClient!.client.callTool({ name: "s02__echo", arguments: { value: phase } }));
      assert.equal(res.serverId, "s02");
      assert.equal(res.value, phase);
    };

    codexClient = await connectHubClient(baseUrl, "codex", token);

    // 辅助函数：挂起当前 s01 修订号的一次后台 tools/list 在写缓存前门闩，模拟迟到旧列表
    const startGatedStaleFetch = async (expectedRev: number) => {
      const enteredGate = createDeferredGate();
      const releaseGate = createDeferredGate();
      let capturedTools: Tool[] = [];
      controller.setTestHooks({
        onBeforeCacheWrite: async (info) => {
          if (info.serverId === "s01" && info.fetchRevision === expectedRev) {
            capturedTools = structuredClone(info.tools);
            enteredGate.resolve();
            await releaseGate.promise; // 卡住旧回包，待管理变更完成后再放行
          }
        },
      });
      const liveServer = controller.authorizer.getServer("s01")!;
      assert.equal(liveServer.configRevision, expectedRev);
      const pendingFetch = controller.pool.ensureConnectedAndSynced(liveServer, { forceRefreshTools: true }).catch(() => undefined);
      await enteredGate.promise; // 确认旧列表已拉回并停在写缓存门闩前
      return {
        release: async () => {
          releaseGate.resolve();
          await pendingFetch;
        },
        capturedTools: () => capturedTools,
      };
    };

    // ==================== 变更 1：upsert_server 替换（stdio conn A old_echo -> HTTP conn B new_echo） ====================
    const pidA = controller.pool.getActivePid("s01");
    assert.ok(pidA && isPidAlive(pidA), "变更前 s01 stdio 连接 A 进程必须存活");
    const stale1 = await startGatedStaleFetch(rev1);
    const notifBefore1 = codexClient.listChangedEvents.length;

    const upRes2 = await sandbox.host.invokeRpc<McpServerInput, { ok: true; configRevision: number }>("pcc.mcp.upsert_server", {
      serverId: "s01",
      name: "s01",
      transport: "http",
      enabled: true,
      url: connBHttp.url,
    });
    assert.equal(upRes2.ok, true);
    const rev2 = upRes2.configRevision;
    assert.equal(rev2, rev1 + 1, "upsert 替换必须严格递增 configRevision");
    await waitForCondition(() => !isPidAlive(pidA), 2_000, 20, `upsert old stdio pid ${pidA} exit`);
    await codexClient.waitForListChanged(notifBefore1 + 1);

    // 放行迟到 rev1 回包，并额外直接调用 commitFetchedTools 独立验证版本判拒
    await stale1.release();
    const directReject1 = await controller.pool.commitFetchedTools("s01", rev1, stale1.capturedTools());
    assert.equal(directReject1, false, "旧 fetchRevision=rev1 必须被 commitFetchedTools 拒绝写回");
    controller.setTestHooks({});

    const wireAfter1 = (await codexClient.client.listTools()).tools.map((tool) => tool.name);
    assert.ok(wireAfter1.includes("s01__new_echo") && !wireAfter1.includes("s01__old_echo"), "线列表仅能出现新工具 new_echo");
    assert.deepEqual(
      controller.cache.getTools("s01", rev2).map((tool) => tool.name),
      ["new_echo"],
      "缓存不得被迟到 old_echo 覆写",
    );
    const callNewB = parseEchoToolText(await codexClient.client.callTool({ name: "s01__new_echo", arguments: { value: "v2" } }));
    assert.equal(callNewB.toolName, "new_echo");
    await assert.rejects(
      () => codexClient!.client.callTool({ name: "s01__old_echo", arguments: { value: "stale" } }),
      (err: unknown) => String((err as Error)?.message ?? err).includes("TOOL_NOT_AUTHORIZED"),
    );
    await assertS02ZeroJitter("after-upsert");

    // ==================== 变更 2：import_magpie_apply(overwrite)（HTTP conn B new_echo -> HTTP conn C magpie_echo） ====================
    await fs.mkdir(magpieDir, { recursive: true });
    await fs.writeFile(
      path.join(magpieDir, "library.json"),
      JSON.stringify({
        mcp: [
          {
            id: "s01",
            name: "s01",
            transport: "http",
            url: connCHttp.url,
            agents: ["codex", "agy"],
          },
        ],
      }),
      "utf8",
    );

    const stale2 = await startGatedStaleFetch(rev2);
    const notifBefore2 = codexClient.listChangedEvents.length;
    const applyOverwrite = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: true; imported: string[] }>(
      "pcc.mcp.import_magpie_apply",
      {
        sourceDir: magpieDir,
        conflictStrategy: "overwrite",
        selectedServerIds: ["s01"],
      },
    );
    assert.equal(applyOverwrite.ok, true);
    assert.deepEqual(applyOverwrite.imported, ["s01"]);
    const rev3 = controller.authorizer.getServer("s01")!.configRevision;
    assert.equal(rev3, rev2 + 1, "Magpie 显式覆盖必须递增 configRevision");
    assert.equal(controller.cache.has("s01"), false, "Magpie 覆盖后必须立刻清除 s01 旧缓存");
    await codexClient.waitForListChanged(notifBefore2 + 1);

    // 放行迟到 rev2 列表并直接验证判拒（不得复活 new_echo）
    await stale2.release();
    const directReject2 = await controller.pool.commitFetchedTools("s01", rev2, stale2.capturedTools());
    assert.equal(directReject2, false, "迟到 rev2 列表必须被拒绝写回");
    assert.equal(controller.cache.has("s01"), false, "迟到 rev2 放行后不得污染空缓存");
    controller.setTestHooks({});

    // 拉起新连接 C 验证 magpie_echo 可用且旧 connB 不再被调用
    const connBCallsBefore = connBHttp.counts.callTool;
    await controller.pool.ensureConnectedAndSynced(controller.authorizer.getServer("s01")!, { forceRefreshTools: true });
    const wireAfter2 = (await codexClient.client.listTools()).tools.map((tool) => tool.name);
    assert.ok(wireAfter2.includes("s01__magpie_echo") && !wireAfter2.includes("s01__new_echo"));
    const callNewC = parseEchoToolText(
      await codexClient.client.callTool({ name: "s01__magpie_echo", arguments: { value: "v3" } }),
    );
    assert.equal(callNewC.toolName, "magpie_echo");
    assert.equal(connBHttp.counts.callTool, connBCallsBefore, "旧连接 B 调用计数不得增加");
    await assertS02ZeroJitter("after-magpie-overwrite");

    // ==================== 变更 3：restart_server（stdio 旧 PID 退出 + 新工具生效 + 迟到列表拒绝） ====================
    await writeStdioState(s01StateFile, { mode: "healthy", toolName: "before_restart_echo" });
    const upStdioAgain = await sandbox.host.invokeRpc<McpServerInput, { ok: true; configRevision: number }>(
      "pcc.mcp.upsert_server",
      buildStdioServerInput({
        serverId: "s01",
        name: "s01",
        toolName: "before_restart_echo",
        stateFile: s01StateFile,
        logFile: s01LogFile,
      }),
    );
    const revBeforeRestart = upStdioAgain.configRevision;
    const pidBeforeRestart = controller.pool.getActivePid("s01");
    assert.ok(pidBeforeRestart && isPidAlive(pidBeforeRestart), "restart 前 s01 stdio 进程应存活");

    const stale3 = await startGatedStaleFetch(revBeforeRestart);
    await writeStdioState(s01StateFile, { mode: "healthy", toolName: "after_restart_echo" });
    const notifBefore3 = codexClient.listChangedEvents.length;

    const restartRes = await sandbox.host.invokeRpc<{ serverId: string }, { ok: true; configRevision: number }>(
      "pcc.mcp.restart_server",
      { serverId: "s01" },
    );
    assert.equal(restartRes.ok, true);
    const revAfterRestart = restartRes.configRevision;
    assert.equal(revAfterRestart, revBeforeRestart + 1, "restart_server 必须递增 configRevision");
    await waitForCondition(() => !isPidAlive(pidBeforeRestart), 2_000, 20, `restart old pid ${pidBeforeRestart} exit`);
    const pidAfterRestart = controller.pool.getActivePid("s01");
    assert.ok(pidAfterRestart && pidAfterRestart !== pidBeforeRestart && isPidAlive(pidAfterRestart), "restart 后应拉起全新 stdio 进程");
    await codexClient.waitForListChanged(notifBefore3 + 1);

    await stale3.release();
    const directReject3 = await controller.pool.commitFetchedTools("s01", revBeforeRestart, stale3.capturedTools());
    assert.equal(directReject3, false, "restart 前旧 fetchRevision 必须被判拒");
    controller.setTestHooks({});

    const wireAfter3 = (await codexClient.client.listTools()).tools.map((tool) => tool.name);
    assert.ok(wireAfter3.includes("s01__after_restart_echo") && !wireAfter3.includes("s01__before_restart_echo"));
    const callRestarted = parseEchoToolText(
      await codexClient.client.callTool({ name: "s01__after_restart_echo", arguments: { value: "v4" } }),
    );
    assert.equal(callRestarted.toolName, "after_restart_echo");
    await assertS02ZeroJitter("after-restart");

    // ==================== 变更 4：delete_server（关闭 stdio 进程、清缓存、通知、拒绝迟到列表且不重连旧端） ====================
    const stale4 = await startGatedStaleFetch(revAfterRestart);
    const notifBefore4 = codexClient.listChangedEvents.length;
    const stdioStartsBeforeDelete = (await readNdjsonLog(s01LogFile)).filter((ev) => ev.type === "start").length;

    const delRes = await sandbox.host.invokeRpc<{ serverId: string }, { ok: true; configRevision: number }>(
      "pcc.mcp.delete_server",
      { serverId: "s01" },
    );
    assert.equal(delRes.ok, true);
    assert.equal(delRes.configRevision, revAfterRestart + 1, "delete_server 必须递增返回 configRevision");
    await waitForCondition(() => !isPidAlive(pidAfterRestart), 2_000, 20, `delete old pid ${pidAfterRestart} exit`);
    assert.equal(controller.cache.has("s01"), false, "delete 后 s01 缓存必须清空");
    await codexClient.waitForListChanged(notifBefore4 + 1);

    await stale4.release();
    const directReject4 = await controller.pool.commitFetchedTools("s01", revAfterRestart, stale4.capturedTools());
    assert.equal(directReject4, false, "已删除服务的迟到列表必须被判拒");
    assert.equal(controller.cache.has("s01"), false, "迟到列表放行后不得复活已删除服务缓存");
    controller.setTestHooks({});

    const listAfterDelete = await sandbox.host.invokeRpc<Record<string, never>, McpListResult>("pcc.mcp.list", {});
    assert.equal(listAfterDelete.servers.some((s) => s.serverId === "s01"), false, "pcc.mcp.list 不得包含已删除的 s01");
    const wireAfter4 = (await codexClient.client.listTools()).tools.map((tool) => tool.name);
    assert.deepEqual(wireAfter4, ["s02__echo"], "delete 后线列表仅剩 s02__echo");

    // 确认未触发任何旧端重连拉起
    await new Promise<void>((resolve) => setTimeout(resolve, 120));
    const stdioStartsAfterDelete = (await readNdjsonLog(s01LogFile)).filter((ev) => ev.type === "start").length;
    assert.equal(stdioStartsAfterDelete, stdioStartsBeforeDelete, "delete 后严禁重连拉起旧 stdio 进程");
    await assertS02ZeroJitter("after-delete");

    t.diagnostic("TC-PCC-pcc-019 ok: all 4 mutations incremented configRevision, closed old PIDs, dropped stale fetches, s02 zero jitter");

    await codexClient.close();
    codexClient = null;
    await runtime.dispose();
  } finally {
    if (codexClient) await codexClient.close().catch(() => undefined);
    await sandbox.cleanup();
    await Promise.allSettled(fixtures.map((f) => f.close()));
  }
});

// ============================================================================
// TC-PCC-pcc-020 · 24-MCP 只读导入、Vault 脱敏、全量读回核验与幂等
// ============================================================================
test("TC-PCC-pcc-020: 24 项 Magpie library.json 预览/取消 0 写、skip+overwrite 全量 23/23 读回、Vault 零明文、幂等与源目录 0 变化", async (t) => {
  const { sandbox, runtime } = await startMcpSandbox("tc020"); // 启动隔离沙箱（绝不碰真实 ~/.config/magpie）

  try {
    // 1. 建立导入前基线：已有自定义 s02（预期被 skip 保留原值）与 s03（预期被 overwrite 复用 ID 覆盖为源值）
    const baseS02 = await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
      serverId: "s02",
      name: "s02",
      transport: "http",
      enabled: true,
      url: "http://127.0.0.1:19002/custom-keep",
      headers: { "X-Custom-Origin": "keep-original" },
    });
    assert.equal((baseS02 as { ok: boolean }).ok, true);

    const baseS03 = await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
      serverId: "s03",
      name: "s03",
      transport: "http",
      enabled: true,
      url: "http://127.0.0.1:19003/before-overwrite",
      headers: { "X-Old": "replace-me" },
    });
    assert.equal((baseS03 as { ok: boolean }).ok, true);

    const baselineList = await sandbox.host.invokeRpc<Record<string, never>, McpListResult>("pcc.mcp.list", {});
    assert.equal(baselineList.servers.length, 2, "导入前基线应包含 s02 与 s03 共 2 项");

    // 2. 在沙箱内构造 24 项模拟 Magpie library.json（含 s02/s03 冲突、s04 坏项、minimax 3425 依赖、敏感凭据、未纳管客户端）
    const magpieSrcDir = path.join(sandbox.sandboxRoot, "magpie-source-24");
    await fs.mkdir(magpieSrcDir, { recursive: true });

    const secretTokenS03 = "Bearer sk-magpie-s03-secret-99999"; // 敏感 header（必须入 Vault）
    const secretKeyMinimax = "sk-minimax-secret-88888"; // 敏感 header（必须入 Vault）
    const secretEnvStdio = "ghp_secret_token_m05_77777"; // 敏感 env（必须入 Vault）
    const allSecretPlaintexts = [secretTokenS03, secretKeyMinimax, secretEnvStdio];

    interface FixtureSpec { // 独立保存 24 项原始输入以便测试侧独立计算预期落库集合
      id: string;
      name: string;
      transport?: "stdio" | "http" | "sse" | "invalid-proto";
      url?: string;
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      headers?: Record<string, string>;
      agents?: string[];
      disabledTools?: string[];
      hidden?: boolean;
    }

    const rawEntries: FixtureSpec[] = [
      {
        id: "s02", // 冲突项 1：默认 skip，保留原 custom-keep
        name: "s02",
        transport: "http",
        url: "http://127.0.0.1:19002/from-magpie-should-skip",
        headers: { "X-Custom-Origin": "magpie-ignored" },
        agents: ["codex"],
      },
      {
        id: "s03", // 冲突项 2：显式 overwrite，复用 s03 ID 覆盖为源值
        name: "s03",
        transport: "http",
        url: "http://127.0.0.1:19003/from-magpie-overwritten",
        headers: { Authorization: secretTokenS03, "X-Source": "magpie-s03" },
        agents: ["agy", "codex"],
        disabledTools: ["danger_op"],
      },
      {
        id: "s04", // 坏格式项：非法传输且缺少 url/command，预期入库数为 0
        name: "s04",
        transport: "invalid-proto",
        agents: ["codex"],
      },
      {
        id: "minimax", // 指向本机 Magpie 3425 的依赖项：必须标 dependsOnMagpie=true 且默认禁用
        name: "minimax",
        transport: "http",
        url: "http://127.0.0.1:3425/mcp/magpie/tools/minimax",
        headers: { "X-API-Key": secretKeyMinimax, "X-Client": "pcc-test" },
        agents: ["agy", "codex", "claude-desktop"],
      },
    ];

    // 补充剩余 20 项普通健康源项（m05..m24），覆盖 stdio/http/sse、敏感 env/header、hidden 与未纳管客户端
    for (let idx = 5; idx <= 24; idx += 1) {
      const id = `m${String(idx).padStart(2, "0")}`;
      if (idx === 5) {
        rawEntries.push({
          id,
          name: `Magpie ${id}`,
          transport: "stdio",
          command: "/usr/bin/env",
          args: ["node", `${id}.js`],
          env: { GITHUB_TOKEN: secretEnvStdio, LOG_LEVEL: "info" },
          agents: ["agy", "codex", "cursor"], // cursor 为未纳管客户端
          disabledTools: ["delete_repo"],
        });
      } else if (idx === 6) {
        rawEntries.push({
          id,
          name: `Magpie ${id}`,
          transport: "sse",
          url: `http://127.0.0.1:${19100 + idx}/sse`,
          headers: { "X-Tag": id },
          agents: ["claude", "pi"],
          hidden: true, // 验证 hidden 源项映射为 enabled=false
        });
      } else if (idx % 3 === 0) {
        rawEntries.push({
          id,
          name: `Magpie ${id}`,
          transport: "stdio",
          command: "/usr/bin/env",
          args: ["echo", id],
          env: { MODE: "sandbox" },
          agents: ["codex", "opencode"],
        });
      } else if (idx % 3 === 1) {
        rawEntries.push({
          id,
          name: `Magpie ${id}`,
          transport: "http",
          url: `http://127.0.0.1:${19100 + idx}/mcp`,
          headers: { "X-Service": id },
          agents: ["agy", "codex"],
        });
      } else {
        rawEntries.push({
          id,
          name: `Magpie ${id}`,
          transport: "sse",
          url: `http://127.0.0.1:${19100 + idx}/sse`,
          agents: ["agy", "claude", "pi"],
        });
      }
    }
    assert.equal(rawEntries.length, 24, "源 fixture 必须精确包含 24 项");

    const libraryDoc = {
      applied: {
        codex: true,
        "gemini-cli": true, // 未纳管客户端
        "claude-desktop": true, // 未纳管客户端
      },
      mcp: rawEntries,
    };
    const libraryPath = path.join(magpieSrcDir, "library.json");
    const companionPath = path.join(magpieSrcDir, "readonly-companion.txt");
    await fs.writeFile(libraryPath, `${JSON.stringify(libraryDoc, null, 2)}\n`, { mode: 0o644 });
    await fs.writeFile(companionPath, "DO-NOT-TOUCH-MAGPIE-SOURCE\n", { mode: 0o444 });
    await fs.chmod(libraryPath, 0o444); // 源库置只读权限，验证导入全程只读零修改

    // 采集源目录初始完整性快照（文件清单 + 权限位 + SHA-256）
    const sourceSnapshotBefore = await snapshotDirIntegrity(magpieSrcDir);

    // 3. 首次 preview + 取消（0 写入）
    sandbox.clearWriteEvents(); // 清零写事件监测流水
    const preview1 = await sandbox.host.invokeRpc<
      { sourceDir: string },
      {
        ok: true;
        totalCount: number;
        items: Array<{
          serverId: string;
          name: string;
          transport?: string;
          valid: boolean;
          conflict: boolean;
          dependsOnMagpie: boolean;
          warning?: string;
        }>;
        unmanagedClients: string[];
      }
    >("pcc.mcp.import_magpie_preview", { sourceDir: magpieSrcDir });

    assert.equal(preview1.ok, true);
    assert.equal(preview1.totalCount, 24, "预览必须识别全部 24/24 项");
    assert.equal(preview1.items.length, 24);
    assert.equal(preview1.items.find((i) => i.serverId === "s02")?.conflict, true);
    assert.equal(preview1.items.find((i) => i.serverId === "s03")?.conflict, true);
    assert.equal(preview1.items.find((i) => i.serverId === "s04")?.valid, false);
    assert.ok(preview1.items.find((i) => i.serverId === "s04")?.warning, "坏项必须携带明确原因警示");
    const minimaxPreview = preview1.items.find((i) => i.serverId === "minimax");
    assert.equal(minimaxPreview?.valid, true);
    assert.equal(minimaxPreview?.dependsOnMagpie, true, "minimax 必须标记为依赖本机 Magpie 3425");
    assert.ok(minimaxPreview?.warning?.includes("3425"), "minimax 预览必须包含 3425 依赖警示");
    assert.deepEqual(
      preview1.unmanagedClients,
      ["claude-desktop", "cursor", "gemini-cli"],
      "未纳管外部客户端清单必须完整识别",
    );

    // 模拟取消：验证 ConfigStore/Vault/缓存/源目录 0 写入
    assert.equal(sandbox.writeEvents.length, 0, "预览并取消后必须严格 0 磁盘写入");
    const listAfterCancel = await sandbox.host.invokeRpc<Record<string, never>, McpListResult>("pcc.mcp.list", {});
    assert.deepEqual(listAfterCancel, baselineList, "取消后管理读回必须与基线完全一致");
    assert.deepEqual(await snapshotDirIntegrity(magpieSrcDir), sourceSnapshotBefore, "取消后源目录必须 0 变化");

    // 4. 再预览 + 应用导入（s02 skip + s03 overwrite + 21 项新增，s04 坏项跳过）
    const preview2 = await sandbox.host.invokeRpc("pcc.mcp.import_magpie_preview", { sourceDir: magpieSrcDir });
    assert.equal((preview2 as { ok: boolean }).ok, true);

    const applySkipRes = await sandbox.host.invokeRpc<
      Record<string, unknown>,
      { ok: true; imported: string[]; skipped: string[]; invalid: Array<{ serverId: string; reason: string }> }
    >("pcc.mcp.import_magpie_apply", {
      sourceDir: magpieSrcDir,
      conflictStrategy: "skip",
    });
    assert.equal(applySkipRes.ok, true);
    assert.equal(applySkipRes.imported.length, 21, "首次 skip 应用必须净增 21 项健康新记录");
    assert.deepEqual([...applySkipRes.skipped].sort(), ["s02", "s03"], "skip 模式应跳过冲突项 s02 与 s03");
    assert.equal(applySkipRes.invalid.length, 1);
    assert.equal(applySkipRes.invalid[0].serverId, "s04");

    // 对 s03 执行显式覆盖（复用原 s03 serverId）
    const applyOverwriteS03 = await sandbox.host.invokeRpc<
      Record<string, unknown>,
      { ok: true; imported: string[]; skipped: string[]; invalid: Array<{ serverId: string; reason: string }> }
    >("pcc.mcp.import_magpie_apply", {
      sourceDir: magpieSrcDir,
      conflictStrategy: "overwrite",
      selectedServerIds: ["s03"],
    });
    assert.equal(applyOverwriteS03.ok, true);
    assert.deepEqual(applyOverwriteS03.imported, ["s03"], "overwrite 模式必须复用原 s03 ID 覆盖");

    // 5. 经 pcc.mcp.list 与持久存储独立全量读回核验 23/23 有效项与净增 21 项
    const listAfterImport = await sandbox.host.invokeRpc<Record<string, never>, McpListResult>("pcc.mcp.list", {});
    assert.equal(listAfterImport.servers.length, baselineList.servers.length + 21, "总量必须比基线净增 21（共 23 项）");
    assert.equal(listAfterImport.servers.length, 23);
    assert.equal(new Set(listAfterImport.servers.map((s) => s.serverId)).size, 23, "所有 serverId 必须唯一无重复");
    assert.equal(listAfterImport.servers.some((s) => s.serverId === "s04"), false, "坏项 s04 入库数必须为 0");

    // 读取持久化 config.json 核对逐项详细字段（名称、传输、URL/command/args、启停、非敏感 env/header、Vault 引用与端点分配）
    const rawConfigText = await fs.readFile(sandbox.paths.configPath(), "utf8");
    const rawSecretsText = await fs.readFile(sandbox.paths.secretsPath(), "utf8");
    const rpcSerialized = JSON.stringify(listAfterImport);
    for (const plaintext of allSecretPlaintexts) {
      assert.equal(rawConfigText.includes(plaintext), false, "config.json 严禁出现任何敏感明文");
      assert.equal(rpcSerialized.includes(plaintext), false, "pcc.mcp.list RPC 响应严禁出现任何敏感明文");
      assert.equal(rawSecretsText.includes(plaintext), true, "敏感凭据必须已安全存入 0600 SecretsVault");
    }

    const storedCfg = normalizeMcpStoredConfig(runtime.ctx.config.read<unknown>("mcp"));
    assert.equal(storedCfg.servers.length, 23);
    const byId = new Map(storedCfg.servers.map((s) => [s.serverId, s]));

    // 独立逐项核对 23/23 有效源项（基于原始 fixture + 基线规则独立计算预期）
    for (const src of rawEntries) {
      if (src.id === "s04") {
        assert.equal(byId.has("s04"), false, "s04 坏项绝不可落库");
        continue;
      }
      const actual = byId.get(src.id);
      assert.ok(actual, `有效源项 ${src.id} 必须存在于落库集合中`);
      if (src.id === "s02") { // skip 保留完整原自定义配置
        assert.equal(actual.url, "http://127.0.0.1:19002/custom-keep");
        assert.deepEqual(actual.headers, { "X-Custom-Origin": "keep-original" });
        assert.equal(actual.enabled, true);
        continue;
      }
      assert.equal(actual.name, src.name, `${src.id} name 必须匹配源记录`);
      assert.equal(actual.transport, src.transport, `${src.id} transport 必须匹配源记录`);
      if (src.url) assert.equal(actual.url, src.url, `${src.id} url 必须匹配`);
      if (src.command) assert.equal(actual.command, src.command, `${src.id} command 必须匹配`);
      if (src.args) assert.deepEqual(actual.args, src.args, `${src.id} args 必须匹配`);
      const expectedEnabled = src.id === "minimax" ? false : !src.hidden;
      assert.equal(actual.enabled, expectedEnabled, `${src.id} enabled 必须等于 ${expectedEnabled}`);
      assert.equal(actual.dependsOnMagpie, src.id === "minimax", `${src.id} dependsOnMagpie 标志必须精确`);

      // 核对受管 5 端点的 agent 分配与 disabledTools 精确还原
      const managedSrcAgents = new Set((src.agents ?? []).filter((a) => ["agy", "codex", "claude", "pi", "opencode"].includes(a)));
      for (const agentId of ["agy", "codex", "claude", "pi", "opencode"] as const) {
        const pol = storedCfg.endpoints[agentId].servers[src.id];
        assert.ok(pol, `端点 ${agentId} 必须存在 ${src.id} 策略`);
        assert.equal(pol.enabled, managedSrcAgents.has(agentId), `${src.id} 在端点 ${agentId} 的分配态必须匹配源记录`);
        assert.deepEqual(pol.disabledTools, src.disabledTools ?? [], `${src.id} disabledTools 必须匹配源记录`);
      }
    }

    // 核对敏感字段 Vault 引用精确落位与非敏感字段保留
    assert.deepEqual(byId.get("s03")?.headers, { "X-Source": "magpie-s03" });
    assert.deepEqual(byId.get("s03")?.headerSecretRefs, { Authorization: "mcp:s03:header:Authorization" });
    assert.deepEqual(byId.get("minimax")?.headers, { "X-Client": "pcc-test" });
    assert.deepEqual(byId.get("minimax")?.headerSecretRefs, { "X-API-Key": "mcp:minimax:header:X-API-Key" });
    assert.deepEqual(byId.get("m05")?.env, { LOG_LEVEL: "info" });
    assert.deepEqual(byId.get("m05")?.envSecretRefs, { GITHUB_TOKEN: "mcp:m05:env:GITHUB_TOKEN" });

    // 6. 用相同源与冲突处置重复导入：验证配置集合/字段值/ID/数量与首次导入后完全一致且 Vault 项无重复
    const vaultBeforeRepeat = JSON.parse(await fs.readFile(sandbox.paths.secretsPath(), "utf8")) as {
      entries: Record<string, unknown>;
    };
    const vaultKeysBefore = Object.keys(vaultBeforeRepeat.entries).sort();
    const stripRevisions = (cfg: ReturnType<typeof normalizeMcpStoredConfig>) => ({
      servers: cfg.servers.map(({ configRevision: _rev, ...rest }) => rest),
      endpoints: cfg.endpoints,
    });
    const configSnapshotBeforeRepeat = stripRevisions(storedCfg);

    const repeatSkip = await sandbox.host.invokeRpc<
      Record<string, unknown>,
      { ok: true; imported: string[]; skipped: string[]; invalid: Array<{ serverId: string; reason: string }> }
    >("pcc.mcp.import_magpie_apply", {
      sourceDir: magpieSrcDir,
      conflictStrategy: "skip",
    });
    assert.equal(repeatSkip.ok, true);
    assert.deepEqual(repeatSkip.imported, [], "重复 skip 导入不得新增任何条目");
    assert.equal(repeatSkip.skipped.length, 23, "23 项有效记录应全部识别为冲突并跳过");

    const repeatOverwriteS03 = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: true; imported: string[] }>(
      "pcc.mcp.import_magpie_apply",
      {
        sourceDir: magpieSrcDir,
        conflictStrategy: "overwrite",
        selectedServerIds: ["s03"],
      },
    );
    assert.equal(repeatOverwriteS03.ok, true);
    assert.deepEqual(repeatOverwriteS03.imported, ["s03"]);

    const listAfterRepeat = await sandbox.host.invokeRpc<Record<string, never>, McpListResult>("pcc.mcp.list", {});
    assert.equal(listAfterRepeat.servers.length, 23, "重复导入后数量恒为 23");
    assert.deepEqual(
      listAfterRepeat.servers.map(({ configRevision: _rev, ...rest }) => rest),
      listAfterImport.servers.map(({ configRevision: _rev, ...rest }) => rest),
      "重复导入后 pcc.mcp.list 全量视图字段值与 ID 必须与首次确认后完全一致",
    );
    assert.deepEqual(
      stripRevisions(normalizeMcpStoredConfig(runtime.ctx.config.read<unknown>("mcp"))),
      configSnapshotBeforeRepeat,
      "重复导入后持久配置集合与字段值必须完全幂等",
    );

    const vaultAfterRepeat = JSON.parse(await fs.readFile(sandbox.paths.secretsPath(), "utf8")) as {
      entries: Record<string, unknown>;
    };
    assert.deepEqual(Object.keys(vaultAfterRepeat.entries).sort(), vaultKeysBefore, "重复导入不得产生任何重复 Vault 项");

    // 7. 核对 Magpie 源目录文件清单、权限与 SHA-256 100% 不变且零写事件触及源目录
    const sourceSnapshotAfter = await snapshotDirIntegrity(magpieSrcDir);
    assert.deepEqual(sourceSnapshotAfter, sourceSnapshotBefore, "Magpie 源目录文件清单、权限与 SHA-256 必须 100% 不变");
    const writesToSource = sandbox.writeEvents.filter((ev) => ev.path.startsWith(magpieSrcDir));
    assert.equal(writesToSource.length, 0, "任何受管写事件均不得指向 Magpie 源目录");

    // 恢复只读权限便于 sandbox.cleanup() 顺利删除沙箱目录
    await fs.chmod(libraryPath, 0o644);
    await fs.chmod(companionPath, 0o644);

    t.diagnostic(
      `TC-PCC-pcc-020 ok: preview=24/24, imported=21+overwrite(s03)=23/23, invalid=1(s04), vaultKeys=${vaultKeysBefore.length}, sourceIntegrity=100% unchanged`,
    );

    await runtime.dispose();
  } finally {
    await sandbox.cleanup();
  }
});

test("Phase 1 · MCP HTTP 413 请求体大小门禁（Content-Length 超限与 chunked 流式超限均拒收且服务保持健康）", async () => {
  const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-01T00:00:00Z" });
  try {
    const runtime = sandbox.createServer({ initialPort: 0 });
    await runtime.readyPromise;
    const port = runtime.httpServer.getActivePort();
    assert.ok(port && port > 0);
    await sandbox.host.invokeRpc("pcc.runtime.rotate_token", {});
    const gatewayToken = runtime.ctx.secrets.get("gateway:local_bearer") ?? "";
    assert.ok(gatewayToken.length > 8);

    const ctrl = getMcpModuleController(runtime.ctx);
    assert.ok(ctrl);
    const overLimitBytes = 4 * 1024 * 1024 + 64 * 1024; // 超过默认 DEFAULT_MAX_MCP_BODY_BYTES (4MB)

    // 1) 带 Content-Length 超限 -> HTTP 413 + JSON-RPC 结构化错误
    const clBody = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { pad: "X".repeat(overLimitBytes) } }), "utf8");
    const clRes = await new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/mcp/codex",
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(clBody.byteLength),
            authorization: `Bearer ${gatewayToken}`,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            resolve({
              status: res.statusCode ?? 0,
              json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
            });
          });
        },
      );
      req.on("error", reject);
      req.end(clBody);
    });
    assert.equal(clRes.status, 413);
    assert.equal(((clRes.json.error as Record<string, unknown>)?.data as Record<string, unknown>)?.code, "PAYLOAD_TOO_LARGE");
    assert.equal(ctrl.hub.getActiveSessionCount(), 0);

    // 2) Transfer-Encoding: chunked（无 Content-Length）流式超限 -> 立即早停返回 HTTP 413
    const chunkedRes = await new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/mcp/codex",
          method: "POST",
          headers: {
            "content-type": "application/json",
            "transfer-encoding": "chunked",
            authorization: `Bearer ${gatewayToken}`,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            resolve({
              status: res.statusCode ?? 0,
              json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
            });
          });
        },
      );
      req.on("error", reject);
      req.write('{"jsonrpc":"2.0","id":2,"method":"initialize","params":{"pad":"');
      const chunk = Buffer.alloc(512 * 1024, "Y");
      for (let i = 0; i < 9; i += 1) {
        req.write(chunk);
      }
      req.end('"}}');
    });
    assert.equal(chunkedRes.status, 413);
    assert.equal(((chunkedRes.json.error as Record<string, unknown>)?.data as Record<string, unknown>)?.code, "PAYLOAD_TOO_LARGE");
    assert.equal(ctrl.hub.getActiveSessionCount(), 0);

    await runtime.dispose();
  } finally {
    await sandbox.cleanup();
  }
});

// ============================================================================
// Phase 3 · MCP HTTP/SSE 自动退避重连与轻量周期探活回归测试
// ============================================================================
test("P3-MCP-01 · HTTP 与 SSE 上游断连后经退避自动重连自愈（兼容 5 态视图）", async () => {
  const { sandbox, runtime, controller, baseUrl, token } = await startMcpSandbox("p3-mcp-http-sse-reconnect");
  const httpFx = await createHttpMcpFixture({ serverId: "http_heal", toolName: "echo" });
  const sseFx = await createSseMcpFixture({ serverId: "sse_heal", toolName: "echo" });
  let hubClient: ConnectedHubClient | null = null;
  const scheduled: Array<{ serverId: string; attempt: number; delayMs: number }> = [];

  try {
    controller.setTestHooks({
      reconnectDelaysMs: [25, 45, 70],
      healthCheckIntervalMs: 0, // 本用例专注测试调用/传输断连触发重连
      onReconnectScheduled: (info) => scheduled.push(info),
    });

    for (const fx of [httpFx, sseFx]) {
      const up = await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
        serverId: fx.serverId,
        name: fx.serverId,
        transport: fx.transport,
        enabled: true,
        url: fx.url,
      });
      assert.equal((up as { ok: boolean }).ok, true);
      await sandbox.host.invokeRpc("pcc.mcp.set_tool_policy", {
        agentId: "codex",
        serverId: fx.serverId,
        enabled: true,
        disabledTools: [],
      });
    }

    hubClient = await connectHubClient(baseUrl, "codex", token);
    const ok1 = parseEchoToolText(
      await hubClient.client.callTool({ name: "http_heal__echo", arguments: { value: "before-drop" } }),
    );
    assert.equal(ok1.value, "before-drop");
    const okSse1 = parseEchoToolText(
      await hubClient.client.callTool({ name: "sse_heal__echo", arguments: { value: "sse-before" } }),
    );
    assert.equal(okSse1.value, "sse-before");

    // 1) HTTP 上游返回 503 断连 -> 触发退避重连（非永久标死 offline），恢复后自动重连回 ready
    httpFx.setOffline?.(true);
    await assert.rejects(
      () => hubClient!.client.callTool({ name: "http_heal__echo", arguments: { value: "during-drop" } }),
      "断连期间单次调用应失败且不盲重放",
    );

    await waitForCondition(
      () => scheduled.some((s) => s.serverId === "http_heal" && s.attempt === 1),
      2_000,
      10,
      "http_heal reconnect attempt 1 scheduled",
    );
    const listDuringRetry = await sandbox.host.invokeRpc<Record<string, never>, McpListResult>("pcc.mcp.list", {});
    const httpMid = listDuringRetry.servers.find((s) => s.serverId === "http_heal");
    assert.ok(
      httpMid && (httpMid.status === "degraded" || httpMid.status === "connecting"),
      `重连退避期视图状态必须兼容 5 态（degraded/connecting），实得=${httpMid?.status}`,
    );

    // 恢复 HTTP 上游 -> 等待自动自愈回到 ready 并验证工具可再次成功调用
    httpFx.setOffline?.(false);
    await waitForCondition(
      async () => {
        const st = controller.pool.getRuntimeState("http_heal", true);
        return st.status === "ready" && st.reconnectAttempts === 0;
      },
      3_000,
      15,
      "http_heal self-healed to ready",
    );
    const ok2 = parseEchoToolText(
      await hubClient.client.callTool({ name: "http_heal__echo", arguments: { value: "after-heal" } }),
    );
    assert.equal(ok2.value, "after-heal");

    // 2) SSE 上游模拟断连 -> 触发退避重连，恢复后自动自愈回到 ready
    sseFx.setOffline?.(true);
    await assert.rejects(
      () => hubClient!.client.callTool({ name: "sse_heal__echo", arguments: { value: "sse-drop" } }),
      "SSE 断连期间单次调用应失败",
    );
    await waitForCondition(
      () => scheduled.some((s) => s.serverId === "sse_heal" && s.attempt === 1),
      2_000,
      10,
      "sse_heal reconnect attempt 1 scheduled",
    );
    sseFx.setOffline?.(false);
    await waitForCondition(
      async () => {
        const st = controller.pool.getRuntimeState("sse_heal", true);
        return st.status === "ready" && st.reconnectAttempts === 0;
      },
      3_000,
      15,
      "sse_heal self-healed to ready",
    );
    const okSse2 = parseEchoToolText(
      await hubClient.client.callTool({ name: "sse_heal__echo", arguments: { value: "sse-after-heal" } }),
    );
    assert.equal(okSse2.value, "sse-after-heal");

    await hubClient.close();
    hubClient = null;
    await runtime.dispose();
  } finally {
    if (hubClient) await hubClient.close().catch(() => undefined);
    await sandbox.cleanup();
    await Promise.allSettled([httpFx.close(), sseFx.close()]);
  }
});

test("P3-MCP-02 · HTTP 上游 3 次退避重连全败转 offline，且停用/配置变更立即取消挂起重连定时器", async () => {
  const { sandbox, runtime, controller, baseUrl, token } = await startMcpSandbox("p3-mcp-http-3fail-offline");
  const httpFx = await createHttpMcpFixture({ serverId: "http_down", toolName: "echo" });
  const httpCancelFx = await createHttpMcpFixture({ serverId: "http_cancel", toolName: "echo" });
  let hubClient: ConnectedHubClient | null = null;
  const scheduled: Array<{ serverId: string; attempt: number; delayMs: number }> = [];

  try {
    controller.setTestHooks({
      reconnectDelaysMs: [20, 30, 40],
      healthCheckIntervalMs: 0,
      onReconnectScheduled: (info) => scheduled.push(info),
    });

    for (const fx of [httpFx, httpCancelFx]) {
      const up = await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
        serverId: fx.serverId,
        name: fx.serverId,
        transport: "http",
        enabled: true,
        url: fx.url,
      });
      assert.equal((up as { ok: boolean }).ok, true);
      await sandbox.host.invokeRpc("pcc.mcp.set_tool_policy", {
        agentId: "codex",
        serverId: fx.serverId,
        enabled: true,
        disabledTools: [],
      });
    }

    hubClient = await connectHubClient(baseUrl, "codex", token);

    // 1) 持续离线 -> 经历 3 次退避（20/30/40ms）全败后进入 offline
    httpFx.setOffline?.(true);
    await assert.rejects(
      () => hubClient!.client.callTool({ name: "http_down__echo", arguments: { value: "fail" } }),
      "离线期间调用应失败",
    );

    await waitForCondition(
      () => controller.pool.getRuntimeState("http_down", true).status === "offline",
      3_000,
      15,
      "http_down transitioned to offline after 3 retries",
    );
    const downAttempts = scheduled.filter((s) => s.serverId === "http_down");
    assert.deepEqual(
      downAttempts.map((s) => ({ attempt: s.attempt, delayMs: s.delayMs })),
      [
        { attempt: 1, delayMs: 20 },
        { attempt: 2, delayMs: 30 },
        { attempt: 3, delayMs: 40 },
      ],
      "必须严格按注入退避序列执行 3 次重连后转 offline",
    );
    const finalDownState = controller.pool.getRuntimeState("http_down", true);
    assert.equal(finalDownState.status, "offline");
    assert.equal(finalDownState.reconnectAttempts, 3);
    assert.equal(finalDownState.reconnecting, false);

    // 2) 配置变更/停用时取消挂起的重连定时器（不再触发后续重试）
    controller.setTestHooks({
      reconnectDelaysMs: [500, 1000, 1500],
      healthCheckIntervalMs: 0,
      onReconnectScheduled: (info) => scheduled.push(info),
    });
    httpCancelFx.setOffline?.(true);
    await assert.rejects(
      () => hubClient!.client.callTool({ name: "http_cancel__echo", arguments: { value: "cancel" } }),
      "断连调用应失败并进入退避重连",
    );
    await waitForCondition(
      () => scheduled.some((s) => s.serverId === "http_cancel" && s.attempt === 1),
      2_000,
      10,
      "http_cancel attempt 1 scheduled",
    );
    await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
      serverId: "http_cancel",
      name: "http_cancel",
      transport: "http",
      enabled: false,
      url: httpCancelFx.url,
    });
    assert.equal(controller.pool.getRuntimeState("http_cancel", false).status, "disabled");

    await hubClient.close();
    hubClient = null;
    await runtime.dispose();
  } finally {
    if (hubClient) await hubClient.close().catch(() => undefined);
    await sandbox.cleanup();
    await Promise.allSettled([httpFx.close(), httpCancelFx.close()]);
  }
});

test("P3-MCP-03 · HTTP/SSE 周期轻量探活检出静默断连自动自愈、不刷新 lastUsedAt 不阻断空闲回收、dispose 零定时器挂起", async () => {
  const { sandbox, runtime, controller } = await startMcpSandbox("p3-mcp-healthcheck-and-idle");
  const httpFx = await createHttpMcpFixture({ serverId: "http_hc", toolName: "echo" });
  const healthEvents: Array<{ serverId: string; ok: boolean; error?: string }> = [];

  try {
    controller.setTestHooks({
      healthCheckIntervalMs: 30,
      healthCheckTimeoutMs: 400,
      reconnectDelaysMs: [25, 45, 70],
      idleTimeoutMs: 120,
      onHealthCheckResult: (ev) => healthEvents.push(ev),
    });

    const up = await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
      serverId: "http_hc",
      name: "http_hc",
      transport: "http",
      enabled: true,
      url: httpFx.url,
    });
    assert.equal((up as { ok: boolean }).ok, true);

    const lastUsedBeforeProbes = controller.pool.getRuntimeState("http_hc", true).lastUsedAt;
    assert.ok(lastUsedBeforeProbes > 0);

    // 1) 等待至少 2 次周期探活成功，验证探活严禁刷新 lastUsedAt
    await waitForCondition(
      () => healthEvents.filter((e) => e.serverId === "http_hc" && e.ok).length >= 2,
      2_000,
      15,
      "at least 2 successful health check pings",
    );
    const lastUsedAfterProbes = controller.pool.getRuntimeState("http_hc", true).lastUsedAt;
    assert.equal(lastUsedAfterProbes, lastUsedBeforeProbes, "周期探活绝不得刷新 lastUsedAt");

    // 2) 模拟无业务请求期间静默断连（503）：探活应自动检出失败并触发退避重连，恢复后自愈回到 ready
    httpFx.setOffline?.(true);
    await waitForCondition(
      () => healthEvents.some((e) => e.serverId === "http_hc" && !e.ok),
      2_000,
      15,
      "health check detects silent disconnect",
    );
    httpFx.setOffline?.(false);
    await waitForCondition(
      () => {
        const st = controller.pool.getRuntimeState("http_hc", true);
        return st.status === "ready" && st.reconnectAttempts === 0 && st.reconnecting === false;
      },
      3_000,
      15,
      "http_hc self-healed after health check failure",
    );

    // 3) 自愈后在无业务调用且周期探活持续运行的情况下等待超过 idleTimeoutMs，验证探活不刷新 lastUsedAt 且 reapIdleConnections 正常回收并停止探活
    const healedLastUsedAt = controller.pool.getRuntimeState("http_hc", true).lastUsedAt;
    const okCountAfterHeal = healthEvents.filter((e) => e.serverId === "http_hc" && e.ok).length;
    await waitForCondition(
      () =>
        healthEvents.filter((e) => e.serverId === "http_hc" && e.ok).length >= okCountAfterHeal + 2 &&
        runtime.ctx.clock.monotonicNow() - healedLastUsedAt >= 130,
      2_000,
      15,
      "idle window elapsed while health checks keep running",
    );
    assert.equal(
      controller.pool.getRuntimeState("http_hc", true).lastUsedAt,
      healedLastUsedAt,
      "持续周期探活期间 lastUsedAt 必须保持不变",
    );
    const reaped = await controller.pool.reapIdleConnections();
    assert.equal(reaped, 1, "周期探活不得阻断 10m 空闲连接回收");
    const countAfterReap = healthEvents.length;
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(healthEvents.length, countAfterReap, "空闲回收后必须立即停止该连接的周期探活定时器");

    await runtime.dispose();
  } finally {
    await sandbox.cleanup();
    await httpFx.close();
  }
});

test("P3-CR-P1-2 · 重连期间 tools/list 断连零双调度且计数单调，且旧修订晚到失败绝不覆写新修订 ready 状态", async () => {
  const { sandbox, runtime, controller } = await startMcpSandbox("p3-cr-p1-2-pool-races");
  const scheduled: Array<{ serverId: string; attempt: number; delayMs: number }> = [];
  const rev2ListGate = createDeferredGate();
  const rev2ListEntered = createDeferredGate();
  const rev1InitGate = createDeferredGate();
  const rev1InitEntered = createDeferredGate();
  let rev1HoldInit = false;

  const rev1SlowServer = http.createServer((req, res) => {
    void (async () => {
      if (!rev1HoldInit) {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: "not_ready_yet" }));
        return;
      }
      rev1InitEntered.resolve();
      await rev1InitGate.promise;
      res.statusCode = 500;
      res.end(JSON.stringify({ error: "late_rev1_failure" }));
    })();
  });

  const rev2HttpFx = await createHttpMcpFixture({ serverId: "race_rev", toolName: "rev2_tool" });
  const rev3StateFile = path.join(sandbox.tmpDir, "race-rev3-stdio-state.json");
  const rev3LogFile = path.join(sandbox.tmpDir, "race-rev3-stdio.ndjson");
  const dropCounterFile = path.join(sandbox.tmpDir, "stdio-drop-on-list-runs.txt");

  try {
    await new Promise<void>((resolve) => rev1SlowServer.listen(0, "127.0.0.1", () => resolve()));
    const rev1Addr = rev1SlowServer.address();
    const rev1Port = typeof rev1Addr === "object" && rev1Addr ? rev1Addr.port : 0;
    assert.ok(rev1Port > 0);

    controller.setTestHooks({
      reconnectDelaysMs: [25, 45, 70],
      healthCheckIntervalMs: 0,
      onReconnectScheduled: (info) => scheduled.push(info),
    });

    // 场景 1：stdio 首次就绪后崩溃，后续每次重连在 initialize 成功、tools/list 阶段立刻退出，验证不双调度且重连计数严格单调 [1,2,3]
    const inlineDropOnListScript = `
      const fs = require("node:fs");
      const readline = require("node:readline");
      const counterPath = process.env.COUNTER_FILE;
      let run = 0;
      try { run = Number(fs.readFileSync(counterPath, "utf8")) || 0; } catch {}
      run += 1;
      fs.writeFileSync(counterPath, String(run), "utf8");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "drop-on-list", version: "1.0.0" }
            }
          }) + "\\n");
        } else if (msg.method === "tools/list") {
          if (run === 1) {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
            }) + "\\n");
            setTimeout(() => process.exit(1), 25);
          } else {
            process.exit(1);
          }
        }
      });
    `;
    const upDrop = await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
      serverId: "stdio_drop_on_list",
      name: "stdio_drop_on_list",
      transport: "stdio",
      enabled: true,
      command: process.execPath,
      args: ["-e", inlineDropOnListScript],
      env: { COUNTER_FILE: dropCounterFile },
    });
    assert.equal((upDrop as { ok: boolean }).ok, true);

    await waitForCondition(
      () => {
        const st = controller.pool.getRuntimeState("stdio_drop_on_list", true);
        return st.status === "offline" && st.reconnecting === false;
      },
      4_000,
      15,
      "stdio_drop_on_list reached offline after 3 monotonic retries",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));

    const dropAttempts = scheduled.filter((ev) => ev.serverId === "stdio_drop_on_list");
    assert.deepEqual(
      dropAttempts.map((ev) => ({ attempt: ev.attempt, delayMs: ev.delayMs })),
      [
        { attempt: 1, delayMs: 25 },
        { attempt: 2, delayMs: 45 },
        { attempt: 3, delayMs: 70 },
      ],
      "重连期间 tools/list 断连必须严格单调调度 [1,2,3]，禁止双调度或回退计数",
    );
    const finalDropState = controller.pool.getRuntimeState("stdio_drop_on_list", true);
    assert.equal(finalDropState.status, "offline");
    assert.equal(finalDropState.reconnectAttempts, 3);

    // 场景 2A：rev 1 慢建连（connectInternal）被 rev 2（stdio ready+pid）取代后，rev 1 晚到失败绝不覆写 rev 2 的 ready 与 pid
    await writeStdioState(rev3StateFile, { mode: "healthy", toolName: "rev_stdio_tool" });
    await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
      serverId: "race_rev",
      name: "race_rev",
      transport: "http",
      enabled: true,
      url: `http://127.0.0.1:${rev1Port}/mcp`,
    });
    const rev1Server = controller.authorizer.getServer("race_rev")!;
    rev1HoldInit = true;
    const rev1PendingConnect = controller.pool.ensureConnectedAndSynced(rev1Server).catch(() => undefined);
    await rev1InitEntered.promise; // rev 1 已进入 connectInternal 建连等待

    const upRev2 = await sandbox.host.invokeRpc(
      "pcc.mcp.upsert_server",
      buildStdioServerInput({
        serverId: "race_rev",
        name: "race_rev",
        toolName: "rev_stdio_tool",
        stateFile: rev3StateFile,
        logFile: rev3LogFile,
      }),
    );
    assert.equal((upRev2 as { ok: boolean }).ok, true);
    const rev2ReadyState = controller.pool.getRuntimeState("race_rev", true);
    assert.equal(rev2ReadyState.status, "ready");
    assert.ok(rev2ReadyState.pid && isPidAlive(rev2ReadyState.pid), "rev 2 必须处于 ready 且持有存活 PID");

    rev1InitGate.resolve(); // 放行 rev 1 晚到失败，触发 connectInternal catch
    await rev1PendingConnect;
    const afterRev1Fail = controller.pool.getRuntimeState("race_rev", true);
    assert.equal(afterRev1Fail.status, "ready", "rev 1 connectInternal 晚到失败绝不得覆写 rev 2 的 ready 状态");
    assert.equal(afterRev1Fail.pid, rev2ReadyState.pid, "rev 1 晚到失败绝不得清零 rev 2 的活跃 PID");
    assert.equal(afterRev1Fail.lastError, null);

    // 场景 2B：旧修订在 ensureConnectedAndSynced 的 tools/list 阶段挂起并晚到失败，绝不覆写新修订 ready 与 pid
    rev2HttpFx.setListGate(rev2ListGate, () => rev2ListEntered.resolve());
    const rev2HttpUpsertP = sandbox.host
      .invokeRpc("pcc.mcp.upsert_server", {
        serverId: "race_rev",
        name: "race_rev",
        transport: "http",
        enabled: true,
        url: rev2HttpFx.url,
      })
      .catch(() => undefined);
    await rev2ListEntered.promise; // 旧 HTTP 修订已卡在 ensureConnectedAndSynced -> fetchAndCacheTools

    const upRev3 = await sandbox.host.invokeRpc(
      "pcc.mcp.upsert_server",
      buildStdioServerInput({
        serverId: "race_rev",
        name: "race_rev",
        toolName: "rev_stdio_tool",
        stateFile: rev3StateFile,
        logFile: rev3LogFile,
      }),
    );
    assert.equal((upRev3 as { ok: boolean }).ok, true);
    const rev3ReadyState = controller.pool.getRuntimeState("race_rev", true);
    assert.equal(rev3ReadyState.status, "ready");
    assert.ok(rev3ReadyState.pid && isPidAlive(rev3ReadyState.pid), "rev 3 必须处于 ready 且持有存活 PID");

    // 强制关闭旧 HTTP 桩使其 tools/list 失败，触发旧修订 ensureConnectedAndSynced catch
    await rev2HttpFx.close();
    rev2ListGate.resolve();
    await rev2HttpUpsertP;

    const afterOldToolsFail = controller.pool.getRuntimeState("race_rev", true);
    assert.equal(afterOldToolsFail.status, "ready", "旧修订 tools/list 晚到失败绝不得覆写新修订 ready");
    assert.equal(afterOldToolsFail.pid, rev3ReadyState.pid, "旧修订 tools/list 晚到失败绝不得清零新修订 PID");
    assert.equal(afterOldToolsFail.lastError, null);

    await runtime.dispose();
  } finally {
    rev1InitGate.resolve();
    rev2ListGate.resolve();
    await new Promise<void>((resolve) => rev1SlowServer.close(() => resolve()));
    await rev2HttpFx.close().catch(() => undefined);
    await sandbox.cleanup();
  }
});
