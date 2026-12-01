import fs from "node:fs"; // 引入同步文件 API 以便子进程原子读取控制状态与追加计数日志
import { Server } from "@modelcontextprotocol/sdk/server/index.js"; // 引入 MCP SDK 服务端核心
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"; // 引入 MCP stdio 服务端传输器
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"; // 引入标准工具列表与调用请求 Schema

// 改动原因：新增本地 stdio MCP 测试桩 stdio-echo-server.ts；业务背景：供 TC-016..019 验证 stdio 协议聚合、就绪后模拟崩溃与有限重连离线、多字节工具描述与 PID 退出清理；影响范围：tests/mcp/fixtures/

interface StdioFixtureControlState { // 由测试通过控制文件动态切换子进程行为
  mode?: "healthy" | "crash-after-list" | "crash-on-start"; // 运行模式（健康/列表后崩溃/启动即崩溃）
  toolName?: string; // 暴露工具名（默认 echo）
  description?: string; // 工具描述（支持多字节中文与 Emoji）
  crashDelayMs?: number; // 就绪后触发退出的毫秒延迟
}

const serverId = process.env.MCP_FIXTURE_SERVER_ID ?? "stdio-fixture"; // 从环境变量读取所属 serverId
const defaultToolName = process.env.MCP_FIXTURE_TOOL_NAME ?? "echo"; // 默认工具名
const defaultDescription = process.env.MCP_FIXTURE_DESCRIPTION ?? `Echo tool from ${serverId}`; // 默认描述
const stateFile = process.env.MCP_FIXTURE_STATE_FILE ?? ""; // 可选控制状态 JSON 文件路径
const logFile = process.env.MCP_FIXTURE_LOG_FILE ?? ""; // 可选事件计数 NDJSON 日志文件路径

function readControlState(): StdioFixtureControlState { // 读取控制文件获取最新故障注入模式
  if (!stateFile) return {}; // 未指定状态文件时按默认健康运行
  try {
    const raw = fs.readFileSync(stateFile, "utf8"); // 读取 JSON 状态
    return JSON.parse(raw) as StdioFixtureControlState; // 解析状态对象
  } catch {
    return {}; // 文件不存在或暂不可读时回退健康模式
  }
}

function appendLog(event: Record<string, unknown>): void { // 向沙箱日志文件追加单行事件供测试断言调用次数与 PID
  if (!logFile) return; // 未配置日志路径直接跳过
  try {
    fs.appendFileSync(logFile, `${JSON.stringify({ ...event, serverId, pid: process.pid, ts: Date.now() })}\n`, "utf8"); // 原子追加单行 JSON
  } catch {
    // 忽略日志写入竞态避免干扰协议行为
  }
}

async function main(): Promise<void> { // 启动 stdio MCP 测试服务端主流程
  const initialState = readControlState(); // 启动时读取初始控制态
  appendLog({ type: "start", mode: initialState.mode ?? "healthy" }); // 记录子进程启动事件与 PID

  if (initialState.mode === "crash-on-start") { // 启动即崩溃模式：模拟重连阶段持续失败
    process.stderr.write(`simulated crash-on-start for ${serverId}\n`); // 输出脱敏诊断 stderr
    process.exit(1); // 非零退出触发上游重连退避计数
  }

  const server = new Server( // 创建标准 MCP Server 实例
    { name: `fixture-${serverId}`, version: "1.0.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => { // 响应 tools/list 并按需触发就绪后崩溃
    const state = readControlState(); // 实时读取控制态
    const toolName = state.toolName ?? defaultToolName; // 确定暴露工具名
    const description = state.description ?? defaultDescription; // 确定工具描述
    appendLog({ type: "list_tools", toolName }); // 记录列表查询事件

    if (state.mode === "crash-after-list") { // 就绪后崩溃模式：先返回列表让连接就绪再退出子进程
      const delay = typeof state.crashDelayMs === "number" ? state.crashDelayMs : 40; // 默认 40ms 后崩溃
      const timer = setTimeout(() => { // 异步退出以便 listTools 响应先刷出 stdout
        appendLog({ type: "crash_after_list" }); // 记录崩溃事件
        process.stderr.write(`simulated crash-after-list for ${serverId}\n`); // 输出 stderr 诊断
        process.exit(1); // 模拟进程异常崩溃
      }, delay);
      timer.unref?.(); // 避免阻止正常信号关闭
    }

    return {
      tools: [
        {
          name: toolName, // 工具名称
          description, // 支持自定义多字节描述
          inputSchema: {
            type: "object", // JSON Schema 对象类型
            properties: {
              value: { type: "string", description: "Echo input value" }, // 回显输入参数
            },
            required: ["value"], // 必填字段
          },
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => { // 响应 tools/call 返回 serverId 与原值
    const state = readControlState(); // 读取控制态
    const activeToolName = state.toolName ?? defaultToolName; // 当前工具名
    const args = (request.params.arguments ?? {}) as Record<string, unknown>; // 解析参数
    const value = typeof args.value === "string" ? args.value : String(args.value ?? ""); // 提取回显值
    appendLog({ type: "call_tool", toolName: request.params.name, value }); // 记录实际调用计数

    if (request.params.name !== activeToolName) { // 未知工具名返回错误标记
      return {
        isError: true, // MCP 工具错误标记
        content: [{ type: "text", text: `Unknown tool ${request.params.name}` }],
      };
    }

    return {
      content: [
        {
          type: "text", // 纯文本 JSON 载荷供测试精确断言来源与值
          text: JSON.stringify({
            serverId, // 来源上游 ID
            transport: "stdio", // 传输协议标识
            toolName: activeToolName, // 命中工具名
            value, // 原始输入值
            pid: process.pid, // 实际处理进程 PID
          }),
        },
      ],
    };
  });

  const transport = new StdioServerTransport(); // 绑定标准输入输出传输
  await server.connect(transport); // 启动协议监听
}

void main().catch((err) => { // 顶层异常兜底
  process.stderr.write(`stdio-echo-server fatal: ${(err as Error)?.message ?? String(err)}\n`); // 打印错误
  process.exit(1); // 非零退出
});
