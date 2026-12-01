import crypto from "node:crypto"; // 引入随机 UUID 生成会话 ID
import http, { type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http"; // 引入 Node 原生回环 HTTP 服务器
import type { AddressInfo } from "node:net"; // 引入监听地址类型获取随机分配端口
import { Server } from "@modelcontextprotocol/sdk/server/index.js"; // 引入 MCP SDK 服务端核心
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js"; // 引入 Legacy SSE 服务端传输器
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"; // 引入 Streamable HTTP 服务端传输器
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js"; // 引入标准工具 Schema 与类型

// 改动原因：新增本地回环 Streamable HTTP 与 Legacy SSE 测试 MCP 上游桩；业务背景：提供精准调用计数、挂起超时门闩（TC-016）、迟到列表门闩（TC-019）与动态多字节描述注入（TC-018），且确保 finally 100% 释放端口与句柄；影响范围：tests/mcp/fixtures/

export interface DeferredGate { // 可控异步门闩（用于挂起超时与迟到列表测试）
  readonly promise: Promise<void>; // 等待门闩打开的 Promise
  resolve(): void; // 放行门闩
}

export function createDeferredGate(): DeferredGate { // 构造一次性的异步放行门闩
  let release!: () => void; // 保存 resolve 引用
  const promise = new Promise<void>((resolve) => { // 构造等待 Promise
    release = resolve; // 捕获放行函数
  });
  return { promise, resolve: release }; // 返回门闩句柄
}

export interface MockMcpServerOptions { // 本地 HTTP / SSE MCP 桩构造参数
  serverId: string; // 上游标识
  toolName?: string; // 默认暴露的 echo 工具名
  description?: string; // 默认工具描述
  tools?: Tool[]; // 可选自定义完整工具列表
  toolPages?: Tool[][]; // 可选多页 tools/list 分页数据（供 CR-S10 验证 nextCursor 消费）
  expectedAuthHeader?: string; // 可选校验服务端透传的 Authorization 头
}

export interface MockMcpServerHandle { // 本地测试上游控制与观测句柄
  readonly serverId: string; // 上游 ID
  readonly transport: "http" | "sse"; // 协议类型
  readonly port: number; // 实际绑定回环端口
  readonly url: string; // 完整接入 URL
  readonly counts: {
    initialize: number; // 初始化连接次数
    listTools: number; // tools/list 命中次数
    callTool: number; // tools/call 总命中次数
    callByTool: Record<string, number>; // 按工具名细分的命中计数
  };
  readonly receivedHeaders: Array<Record<string, string | string[] | undefined>>; // 记录收到的 HTTP 请求头用于核验 Vault 凭据透传
  setTools(tools: Tool[]): void; // 动态替换暴露工具集（如驱动精确字节边界或切换 old_echo/new_echo）
  setHangCall(enabled: boolean, onAccepted?: () => void): void; // 注入或解除 tools/call 挂起故障（TC-016 80ms 超时隔离）
  setListGate(gate: DeferredGate | null, onEntered?: () => void): void; // 注入或解除 tools/list 阻塞门闩（TC-019 迟到回包）
  setOffline?(offline: boolean): void; // 模拟上游短暂离线返回 HTTP 503 并支持恢复（供 CR-S08）
  setToolPages?(pages: Tool[][] | null, options?: { duplicateCursorOnPage?: number }): void; // 动态切换多页或重复游标分页数据（供 CR-S10）
  resetCounts(): void; // 清零统计计数器
  close(): Promise<void>; // 彻底关闭所有 socket、传输与 HTTP 监听端口
}

function buildDefaultEchoTool(serverId: string, toolName: string, description?: string): Tool { // 构造标准 echo 工具定义
  return {
    name: toolName, // 工具名
    description: description ?? `Echo tool from ${serverId}`, // 工具描述
    inputSchema: {
      type: "object", // JSON Schema 对象
      properties: {
        value: { type: "string", description: "Echo input value" }, // 回显参数
      },
      required: ["value"], // 必填字段
    },
  };
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> { // 读取 HTTP POST JSON 请求体
  const chunks: Buffer[] = []; // 缓冲分片
  for await (const chunk of req) { // 迭代读取请求流
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk); // 统一转为 Buffer
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim(); // 拼接为 UTF-8 文本
  return raw ? (JSON.parse(raw) as unknown) : undefined; // 解析 JSON
}

function createSharedRuntimeState(options: MockMcpServerOptions, transportKind: "http" | "sse") { // 构造 HTTP 与 SSE 桩共用的计数、门闩与请求处理逻辑
  let currentTools: Tool[] = options.tools
    ? structuredClone(options.tools)
    : [buildDefaultEchoTool(options.serverId, options.toolName ?? "echo", options.description)]; // 当前暴露工具表
  let currentToolPages: Tool[][] | null = options.toolPages ? structuredClone(options.toolPages) : null; // 动态多页分页数据（供 CR-S10）
  let duplicateCursorOnPage: number | undefined; // 可选在指定页返回重复游标触发循环错误（供 CR-S10）
  let offline = false; // 模拟上游短暂离线开关（供 CR-S08）
  let hangCall = false; // 是否挂起 tools/call
  let onCallAccepted: (() => void) | undefined; // 收到挂起调用时的通知回调
  let listGate: DeferredGate | null = null; // 可选 tools/list 延迟门闩
  let onListEntered: (() => void) | undefined; // 进入 tools/list 时的通知回调
  const pendingHangReleases: Array<() => void> = []; // 保存挂起中的请求以便 close 时快速退出不泄漏句柄

  const counts = { // 协议调用计数器
    initialize: 0,
    listTools: 0,
    callTool: 0,
    callByTool: {} as Record<string, number>,
  };
  const receivedHeaders: Array<Record<string, string | string[] | undefined>> = []; // 请求头采集数组

  const createMcpServer = (): Server => { // 为单个会话创建 MCP Server 实例
    const server = new Server(
      { name: `mock-${transportKind}-${options.serverId}`, version: "1.0.0" },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async (request) => { // 处理 tools/list（支持延迟门闩与多页 nextCursor 分页）
      counts.listTools += 1; // 累加列表查询计数
      if (listGate) { // 若配置了迟到列表门闩则等待放行
        onListEntered?.(); // 通知测试已进入列表抓取
        await listGate.promise; // 等待门闩打开
      }
      if (currentToolPages && currentToolPages.length > 0) { // 若配置多页夹具则按 cursor 逐页返回并附 nextCursor（供 CR-S10）
        const rawCursor = request.params?.cursor; // 提取客户端传入游标
        const pageIdx = typeof rawCursor === "string" && rawCursor.startsWith("page-") ? Number(rawCursor.slice(5)) : 0; // 解析页码索引
        const safeIdx = Number.isInteger(pageIdx) && pageIdx >= 0 && pageIdx < currentToolPages.length ? pageIdx : 0; // 越界保护
        const pageTools = structuredClone(currentToolPages[safeIdx]!); // 深拷贝当前页工具
        if (duplicateCursorOnPage !== undefined && safeIdx === duplicateCursorOnPage) { // 注入重复游标反例（CR-S10）
          return {
            tools: pageTools,
            nextCursor: "page-1", // 刻意重复返回已出现过的 page-1 游标
          };
        }
        const hasNext = safeIdx + 1 < currentToolPages.length; // 是否存在下一页
        return {
          tools: pageTools,
          ...(hasNext ? { nextCursor: `page-${safeIdx + 1}` } : {}), // 存在后续页时返回下一页游标
        };
      }
      return { tools: structuredClone(currentTools) }; // 返回深拷贝工具集
    });

    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => { // 处理 tools/call（支持挂起超时与精确计数）
      const toolName = request.params.name; // 提取工具名
      counts.callTool += 1; // 累加总调用计数
      counts.callByTool[toolName] = (counts.callByTool[toolName] ?? 0) + 1; // 累加单工具调用计数

      if (hangCall) { // 模拟已接受调用但无限挂起的故障上游（验证 80ms 超时与 0 盲重放）
        onCallAccepted?.(); // 通知测试调用已到达服务端
        await new Promise<void>((resolve) => {
          pendingHangReleases.push(resolve); // 登记释放回调防进程挂死
          extra.signal?.addEventListener("abort", () => resolve(), { once: true }); // 客户端中止时立即解除等待
        });
        return {
          isError: true, // 返回中止标记
          content: [{ type: "text", text: "aborted" }],
        };
      }

      const args = (request.params.arguments ?? {}) as Record<string, unknown>; // 读取参数对象
      const value = typeof args.value === "string" ? args.value : String(args.value ?? ""); // 读取回显值
      return {
        content: [
          {
            type: "text", // 返回结构化 JSON 文本便于精确核对来源与值
            text: JSON.stringify({
              serverId: options.serverId,
              transport: transportKind,
              toolName,
              value,
            }),
          },
        ],
      };
    });

    return server; // 返回配置好的 MCP Server
  };

  return {
    counts,
    receivedHeaders,
    createMcpServer,
    setTools(tools: Tool[]) {
      currentTools = structuredClone(tools); // 替换工具集合
    },
    setHangCall(enabled: boolean, cb?: () => void) {
      hangCall = enabled; // 切换挂起标志
      onCallAccepted = cb; // 绑定到达回调
      if (!enabled) { // 解除挂起时唤醒全部挂起 Promise
        while (pendingHangReleases.length > 0) {
          pendingHangReleases.pop()?.();
        }
      }
    },
    setListGate(gate: DeferredGate | null, cb?: () => void) {
      listGate = gate; // 设置门闩
      onListEntered = cb; // 绑定进入回调
    },
    isOffline() { // 查询当前是否模拟离线（CR-S08）
      return offline;
    },
    setOffline(next: boolean) { // 切换上游短暂离线/恢复状态（CR-S08）
      offline = next;
    },
    setToolPages(pages: Tool[][] | null, pageOpts?: { duplicateCursorOnPage?: number }) { // 动态切换分页与重复游标夹具（CR-S10）
      currentToolPages = pages ? structuredClone(pages) : null;
      duplicateCursorOnPage = pageOpts?.duplicateCursorOnPage;
    },
    resetCounts() {
      counts.initialize = 0; // 清零初始化计数
      counts.listTools = 0; // 清零列表计数
      counts.callTool = 0; // 清零调用计数
      counts.callByTool = {}; // 清零分工具计数
    },
    releaseAllHangs() {
      while (pendingHangReleases.length > 0) { // 关闭前唤醒所有挂起调用
        pendingHangReleases.pop()?.();
      }
    },
  };
}

/**
 * 启动本地回环 Streamable HTTP MCP 测试上游（监听 127.0.0.1:0）。
 */
export async function createHttpMcpFixture(options: MockMcpServerOptions): Promise<MockMcpServerHandle> { // 构造 Streamable HTTP 上游桩
  const shared = createSharedRuntimeState(options, "http"); // 初始化共享状态
  const sessions = new Map<string, { server: Server; transport: StreamableHTTPServerTransport }>(); // 追踪全部活跃会话
  const sockets = new Set<import("node:net").Socket>(); // 追踪底层 TCP 连接确保干净关闭

  const httpServer: HttpServer = http.createServer((req: IncomingMessage, res: ServerResponse) => { // 处理 Streamable HTTP 路由
    void (async () => {
      shared.receivedHeaders.push({ ...req.headers }); // 记录请求头
      if (shared.isOffline()) { // 模拟上游短暂离线返回 503（CR-S08）
        res.statusCode = 503;
        res.end(JSON.stringify({ error: "temporary_offline" }));
        return;
      }
      if (options.expectedAuthHeader && req.headers.authorization !== options.expectedAuthHeader) { // 可选校验认证头透传
        res.statusCode = 401;
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      const method = (req.method ?? "GET").toUpperCase(); // 获取 HTTP 方法
      const rawSid = req.headers["mcp-session-id"]; // 提取会话头
      const sid = typeof rawSid === "string" ? rawSid.trim() : "";

      if (method === "POST") { // 处理初始化与 JSON-RPC POST
        const body = await readJsonBody(req); // 读取 JSON 体
        if (sid && sessions.has(sid)) { // 复用已有会话
          await sessions.get(sid)!.transport.handleRequest(req, res, body);
          return;
        }
        shared.counts.initialize += 1; // 统计新会话初始化次数
        const mcpServer = shared.createMcpServer(); // 创建会话级 MCP Server
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(), // 生成唯一会话 ID
          onsessioninitialized: (newSid) => {
            sessions.set(newSid, { server: mcpServer, transport }); // 登记活跃会话
          },
          onsessionclosed: (closedSid) => {
            sessions.delete(closedSid); // 注销已关闭会话
          },
        });
        await mcpServer.connect(transport); // 绑定服务端
        await transport.handleRequest(req, res, body); // 执行握手响应
        return;
      }

      if ((method === "GET" || method === "DELETE") && sid && sessions.has(sid)) { // 支持 SSE 流与会话关闭
        const session = sessions.get(sid)!;
        await session.transport.handleRequest(req, res);
        if (method === "DELETE") { // DELETE 后立即清理会话
          sessions.delete(sid);
          await session.server.close().catch(() => undefined);
        }
        return;
      }

      res.statusCode = 404; // 未知会话返回 404
      res.end(JSON.stringify({ error: "session not found" }));
    })().catch((err) => { // 兜底错误响应
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: (err as Error)?.message ?? "internal error" }));
      }
    });
  });

  httpServer.on("connection", (sock) => { // 追踪每个入站 TCP 连接
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });

  await new Promise<void>((resolve, reject) => { // 仅绑定本机回环随机端口
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => {
      httpServer.removeListener("error", reject);
      resolve();
    });
  });
  const port = (httpServer.address() as AddressInfo).port; // 提取实际分配端口

  return {
    serverId: options.serverId,
    transport: "http",
    port,
    url: `http://127.0.0.1:${port}/mcp`, // Streamable HTTP 入口 URL
    counts: shared.counts,
    receivedHeaders: shared.receivedHeaders,
    setTools: shared.setTools,
    setHangCall: shared.setHangCall,
    setListGate: shared.setListGate,
    setOffline: shared.setOffline,
    setToolPages: shared.setToolPages,
    resetCounts: shared.resetCounts,
    async close() { // 彻底释放挂起调用、会话、socket 与监听端口
      shared.releaseAllHangs();
      const all = [...sessions.values()];
      sessions.clear();
      await Promise.allSettled(
        all.map(async (s) => {
          await s.transport.close().catch(() => undefined);
          await s.server.close().catch(() => undefined);
        }),
      );
      for (const sock of sockets) {
        sock.destroy();
      }
      sockets.clear();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

/**
 * 启动本地回环 Legacy SSE MCP 测试上游（监听 127.0.0.1:0）。
 */
export async function createSseMcpFixture(options: MockMcpServerOptions): Promise<MockMcpServerHandle> { // 构造 Legacy SSE 上游桩
  const shared = createSharedRuntimeState(options, "sse"); // 初始化共享状态
  const sessions = new Map<string, { server: Server; transport: SSEServerTransport }>(); // 活跃 SSE 会话映射
  const sockets = new Set<import("node:net").Socket>(); // 活跃 TCP 连接表

  const httpServer: HttpServer = http.createServer((req: IncomingMessage, res: ServerResponse) => { // 处理 /sse 与 /messages 路由
    void (async () => {
      shared.receivedHeaders.push({ ...req.headers }); // 记录请求头
      if (shared.isOffline()) { // 模拟上游短暂离线返回 503（CR-S08）
        res.statusCode = 503;
        res.end(JSON.stringify({ error: "temporary_offline" }));
        return;
      }
      if (options.expectedAuthHeader && req.headers.authorization !== options.expectedAuthHeader) { // 可选校验认证头
        res.statusCode = 401;
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      const urlObj = new URL(req.url ?? "/", "http://127.0.0.1"); // 解析路径与查询参数
      const method = (req.method ?? "GET").toUpperCase(); // 读取 HTTP 方法

      if (method === "GET" && urlObj.pathname === "/sse") { // 建立 SSE 下行通道
        shared.counts.initialize += 1; // 记录初始化次数
        const mcpServer = shared.createMcpServer(); // 创建会话级 MCP Server
        const transport = new SSEServerTransport("/messages", res); // 声明消息 POST 路径
        const sid = transport.sessionId; // 获取会话 ID
        sessions.set(sid, { server: mcpServer, transport }); // 登记会话
        transport.onclose = () => {
          sessions.delete(sid); // 断连自动清理
        };
        await mcpServer.connect(transport); // 推送 endpoint 事件
        return;
      }

      if (method === "POST" && urlObj.pathname === "/messages") { // 接收客户端 JSON-RPC POST
        const sid = urlObj.searchParams.get("sessionId") ?? ""; // 提取会话 ID
        const existing = sessions.get(sid); // 查找会话
        if (!existing) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: "sse session not found" }));
          return;
        }
        const body = await readJsonBody(req); // 解析请求体
        await existing.transport.handlePostMessage(req, res, body); // 交给 SDK 处理
        return;
      }

      res.statusCode = 404; // 其余路径 404
      res.end(JSON.stringify({ error: "not found" }));
    })().catch((err) => { // 兜底错误响应
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: (err as Error)?.message ?? "internal error" }));
      }
    });
  });

  httpServer.on("connection", (sock) => { // 追踪入站连接
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });

  await new Promise<void>((resolve, reject) => { // 绑定回环随机端口
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => {
      httpServer.removeListener("error", reject);
      resolve();
    });
  });
  const port = (httpServer.address() as AddressInfo).port; // 获取实际端口

  return {
    serverId: options.serverId,
    transport: "sse",
    port,
    url: `http://127.0.0.1:${port}/sse`, // Legacy SSE 入口 URL
    counts: shared.counts,
    receivedHeaders: shared.receivedHeaders,
    setTools: shared.setTools,
    setHangCall: shared.setHangCall,
    setListGate: shared.setListGate,
    setOffline: shared.setOffline,
    setToolPages: shared.setToolPages,
    resetCounts: shared.resetCounts,
    async close() { // 清理全部挂起、SSE 会话、socket 与监听端口
      shared.releaseAllHangs();
      const all = [...sessions.values()];
      sessions.clear();
      await Promise.allSettled(
        all.map(async (s) => {
          await s.transport.close().catch(() => undefined);
          await s.server.close().catch(() => undefined);
        }),
      );
      for (const sock of sockets) {
        sock.destroy();
      }
      sockets.clear();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
