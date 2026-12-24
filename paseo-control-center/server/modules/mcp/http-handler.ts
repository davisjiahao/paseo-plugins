import crypto from "node:crypto"; // 引入 UUID 生成有状态 MCP 会话 ID
import type { IncomingMessage, ServerResponse } from "node:http"; // 引入 Node 原生 HTTP 请求与响应类型
import { Server } from "@modelcontextprotocol/sdk/server/index.js"; // 引入 MCP SDK 低级 Server 以支持按会话实时动态工具表
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js"; // 引入 Legacy SSE 服务端传输器
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"; // 引入 Streamable HTTP 服务端传输器
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js"; // 引入标准 JSON-RPC 请求 Schema 与结构化错误类
import { DEFAULT_MAX_MCP_BODY_BYTES } from "../../../shared/constants"; // 引入默认 MCP 请求体 4MB 上限常量
import { PayloadTooLargeError, readLimitedRequestBody } from "../../core/http-server"; // 引入统一有界请求体读取器与 413 异常
import type { DisposableRegistry } from "../../core/lifecycle"; // 引入生命周期资源回收表
import type { Redactor } from "../../core/redactor"; // 引入统一脱敏器
import { EndpointAuthorizer, McpAuthorizationError } from "./authorizer"; // 引入按端点实时授权器
import { META_CALL_TOOL_NAME, META_FIND_TOOLS_NAME, searchAuthorizedTools } from "./meta-tools"; // 引入元工具处理逻辑
import type { UpstreamPool } from "./pool"; // 引入共享上游连接池

// 改动原因：实现本地 HTTP MCP Hub 路由处理器 McpHttpHub（/mcp/:agent，支持 Streamable HTTP 与 SSE）；业务背景：承载 5 CLI MCP 聚合入口、严格拦截未注册 :agent 为 HTTP 404、在两模式下统一实施 EndpointAuthorizer 鉴权并向活跃会话推送 notifications/tools/list_changed（03 §4.3 / TC-016..019）；影响范围：server/modules/mcp/

export interface McpHttpHubOptions { // McpHttpHub 构造依赖
  authorizer: EndpointAuthorizer; // 统一按端点授权与预算评估器
  pool: UpstreamPool; // 共享上游连接池
  lifecycle: DisposableRegistry; // 生命周期回收表
  redactor: Redactor; // 统一脱敏器
  maxBodyBytes?: number; // 可选覆盖 MCP 单次 POST 请求体字节上限（默认 4MB）
}

interface ActiveMcpSession { // 单个活跃下游客户端会话上下文（绑定唯一 agentId 防止跨端点借用）
  readonly sessionId: string; // 会话 ID
  readonly agentId: string; // 所属已注册端点名
  readonly protocol: "streamable-http" | "sse"; // 会话使用的传输类型
  readonly server: Server; // 该会话绑定的 MCP Server 实例
  readonly transport: StreamableHTTPServerTransport | SSEServerTransport; // 底层传输句柄
}

function sendJson(res: ServerResponse, statusCode: number, body: Record<string, unknown>): void { // 发送统一 JSON 错误或状态响应
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(payload, "utf8"));
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> { // 按字节上限有界读取并解析 HTTP POST 请求体 JSON
  const rawBuf = await readLimitedRequestBody(req, maxBytes);
  const raw = rawBuf.toString("utf8").trim();
  if (!raw) return undefined;
  return JSON.parse(raw) as unknown;
}

function isInitializePayload(body: unknown): boolean { // 判断 JSON-RPC 载荷是否为 initialize 握手请求
  if (!body || typeof body !== "object") return false;
  if (Array.isArray(body)) {
    return body.some((item) => item && typeof item === "object" && (item as Record<string, unknown>).method === "initialize");
  }
  return (body as Record<string, unknown>).method === "initialize";
}

function parseMcpRoutePath(pathname: string): { agentId: string; subRoute: "root" | "sse" | "messages" } | null { // 严格解析 /mcp/:agent、/mcp/:agent/sse、/mcp/:agent/messages
  const trimmed = pathname.endsWith("/") && pathname.length > 1 ? pathname.slice(0, -1) : pathname; // 去掉尾部冗余斜杠
  const segments = trimmed.split("/").filter(Boolean); // 按斜杠切分段
  if (segments.length < 2 || segments[0] !== "mcp") return null; // 必须以 /mcp/ 开头且含 agent 段
  let agentId: string;
  try {
    agentId = decodeURIComponent(segments[1]);
    if (agentId.includes("/")) return null;
    // Hermes 只暴露按服务隔离的 Streamable HTTP，不开放聚合入口。
    if (agentId === "hermes") {
      if (segments.length !== 3) return null;
      const id = decodeURIComponent(segments[2]);
      return id ? { agentId: `hermes/${id}`, subRoute: "root" } : null;
    }
  } catch {
    return null;
  }
  if (!agentId) return null;
  if (segments.length === 2) return { agentId, subRoute: "root" }; // /mcp/:agent (Streamable HTTP)
  if (segments.length === 3 && segments[2] === "sse") return { agentId, subRoute: "sse" }; // /mcp/:agent/sse (Legacy SSE)
  if (segments.length === 3 && segments[2] === "messages") return { agentId, subRoute: "messages" }; // /mcp/:agent/messages (Legacy SSE POST)
  return null; // 其余未知子路径一律 404
}

export class McpHttpHub { // 本地多端点 MCP Hub 服务端实现
  private readonly authorizer: EndpointAuthorizer; // 实时授权器
  private readonly pool: UpstreamPool; // 上游连接池
  private readonly redactor: Redactor; // 脱敏器
  private readonly maxBodyBytes: number; // 单次 POST 请求体字节上限
  private readonly sessions = new Map<string, ActiveMcpSession>(); // sessionId -> 活跃会话映射

  constructor(options: McpHttpHubOptions) { // 初始化 Hub 并登记 PluginCleanup 释放全部活跃会话
    this.authorizer = options.authorizer;
    this.pool = options.pool;
    this.redactor = options.redactor;
    this.maxBodyBytes =
      typeof options.maxBodyBytes === "number" && Number.isFinite(options.maxBodyBytes) && options.maxBodyBytes > 0
        ? Math.trunc(options.maxBodyBytes)
        : DEFAULT_MAX_MCP_BODY_BYTES;

    options.lifecycle.register("mcp-http-hub-sessions", async () => { // 卸载时关闭全部活跃客户端会话与 SSE 流
      await this.closeAllSessions();
    });
  }

  private async hydrateMissingEnabledCaches(agentId: string): Promise<void> { // 首次发现时为当前端点已分配且启用的空缓存上游按需有界拉取工具（已有缓存则 0 网络 I/O 跳过，修复 S08）
    const cfg = this.authorizer.readConfig(); // 纯内存热读当前配置
    const endpoint = this.authorizer.getEndpoint(agentId, cfg); // 读取端点策略
    if (!endpoint) return;
    const candidates = cfg.servers.filter((server) => { // 筛选已启用、已分配给本端点且尚无匹配 revision 缓存的上游
      if (!server.enabled) return false;
      const pol = endpoint.servers[server.serverId];
      return Boolean(pol?.enabled);
    });
    if (candidates.length === 0) return;
    // 仅在存在空缓存上游时触发有界并发按需加载（pool 内部按 serverId:configRevision 共享在途 Promise，且失败后清除在途态支持后续有界重试，修复 S08）
    const concurrency = 4;
    for (let i = 0; i < candidates.length; i += concurrency) {
      const batch = candidates.slice(i, i + concurrency);
      await Promise.allSettled(batch.map((srv) => this.pool.ensureDiscoveredForRevision(srv, 3_000)));
    }
  }

  private createAgentMcpServer(agentId: string): Server { // 为单条客户端会话创建动态授权的 MCP Server 实例
    const server = new Server(
      { name: `paseo-control-center-mcp-${agentId}`, version: "0.1.0" },
      { capabilities: { tools: { listChanged: true } } }, // 声明支持动态 tools/list_changed 通知
    );

    // 1. tools/list：透明模式下对空缓存启用上游按需有界加载，已有缓存则 0 磁盘/0 网络 I/O 即时返回（保障 TC-017 <= 100ms 且关闭 S08）
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const endpoint = this.authorizer.getEndpoint(agentId); // 实时读取端点配置
      if (!endpoint) { // 防御性复核端点有效性
        throw new McpError(ErrorCode.InvalidRequest, `Endpoint '${agentId}' is not registered`);
      }
      if (endpoint.mode === "transparent") { // 透明代理模式按需补齐空缓存启用上游的工具列表
        await this.hydrateMissingEnabledCaches(agentId);
      }
      const tools = this.authorizer.buildExposedTools(agentId); // 与预算评估共享同一工具构造方法
      return { tools }; // 返回精准工具列表
    });

    // 2. tools/call：按当前端点模式分发，且在任一模式下调用上游前均严格经 EndpointAuthorizer 实时鉴权
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const endpoint = this.authorizer.getEndpoint(agentId); // 每次调用实时读取当前模式与策略（同会话切换立即生效）
      if (!endpoint) {
        throw new McpError(ErrorCode.InvalidRequest, `Endpoint '${agentId}' is not registered`);
      }

      const rawName = request.params.name; // 读取客户端请求的调用名
      const rawArgs = (request.params.arguments ?? {}) as Record<string, unknown>; // 读取参数对象

      // 分支 A：Meta-Tool Mode 下的 find_tools / call_tool 路径
      if (endpoint.mode === "meta-tool") {
        if (rawName === META_FIND_TOOLS_NAME) { // 元工具 1：仅在当前端点已授权集合内搜索，空缓存按需有界加载（修复 S08）
          const query = typeof rawArgs.query === "string" ? rawArgs.query : "";
          const serverFilter = typeof rawArgs.server === "string" ? rawArgs.server : undefined;
          await this.hydrateMissingEnabledCaches(agentId); // 首次检索前补齐空缓存启用上游
          const authorized = this.authorizer.resolveAllowed(agentId); // 实时拉取已授权工具集
          const payload = searchAuthorizedTools(authorized, query, serverFilter); // 执行含 CJK 分词检索
          return {
            content: [{ type: "text", text: JSON.stringify(payload) }],
          };
        }

        if (rawName === META_CALL_TOOL_NAME) { // 元工具 2：解析目标聚合名 -> 统一授权校验 -> 转发上游
          const targetQualified = typeof rawArgs.name === "string" ? rawArgs.name.trim() : "";
          const targetArgs =
            rawArgs.arguments && typeof rawArgs.arguments === "object" && !Array.isArray(rawArgs.arguments)
              ? (rawArgs.arguments as Record<string, unknown>)
              : {};
          if (!targetQualified) {
            throw new McpError(ErrorCode.InvalidParams, "TOOL_NOT_AUTHORIZED: call_tool requires non-empty 'name'", {
              code: "TOOL_NOT_AUTHORIZED",
              agentId,
            });
          }
          return this.invokeAuthorizedUpstreamTool(agentId, targetQualified, targetArgs);
        }

        // Meta-Tool Mode 下客户端绕过元工具直接调用任意底层工具名：同样走统一授权并拒绝
        throw new McpError(
          ErrorCode.InvalidParams,
          `TOOL_NOT_AUTHORIZED: direct tool '${rawName}' is not permitted in meta-tool mode on endpoint '${agentId}'`,
          { code: "TOOL_NOT_AUTHORIZED", agentId, toolName: rawName },
        );
      }

      // 分支 B：Transparent Proxy Mode 下的直接 tools/call 路径
      return this.invokeAuthorizedUpstreamTool(agentId, rawName, rawArgs);
    });

    return server;
  }

  private async invokeAuthorizedUpstreamTool( // 统一前置鉴权 + 上游单次调用（被拒时上游调用严格为 0）
    agentId: string,
    qualifiedName: string,
    args: Record<string, unknown>,
  ) {
    let target: ReturnType<EndpointAuthorizer["assertToolAllowed"]>;
    try {
      target = this.authorizer.assertToolAllowed(agentId, qualifiedName); // 实时校验服务器与工具授权
    } catch (err) {
      if (err instanceof McpAuthorizationError) { // 映射为明确带 TOOL_NOT_AUTHORIZED 的标准 MCP 错误
        throw new McpError(ErrorCode.InvalidParams, err.message, {
          code: err.code,
          agentId: err.agentId,
          toolName: err.qualifiedName,
        });
      }
      throw err;
    }

    try {
      const result = await this.pool.callTool(target.server, target.toolName, args); // 授权通过后仅调用对应上游 1 次
      return result;
    } catch (err) {
      const safeMsg = this.redactor.redactString((err as Error)?.message ?? "Upstream tool call failed"); // 脱敏上游错误
      throw new McpError(ErrorCode.InternalError, safeMsg, {
        code: "UPSTREAM_CALL_FAILED",
        serverId: target.server.serverId,
      });
    }
  }

  /**
   * 挂载到 LocalHttpRouter("/mcp/") 的统一 HTTP 处理入口（T0 LocalHttpServer 已先完成回环与每请求 Bearer 校验）。
   */
  async handleHttpRequest(req: IncomingMessage, res: ServerResponse, meta: { pathname: string }): Promise<void> {
    const route = parseMcpRoutePath(meta.pathname); // 解析端点名与子路由
    if (!route) {
      sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Unknown MCP path" } });
      return;
    }

    // 强制白名单校验：未注册 :agent 即使持有合法本机 Bearer 一律返回 HTTP 404（零泄露、零上游初始化）
    if (!this.authorizer.getEndpoint(route.agentId)) {
      sendJson(res, 404, { error: { code: "ENDPOINT_NOT_FOUND", message: `Unknown MCP endpoint '${route.agentId}'` } });
      return;
    }

    if (route.subRoute === "sse") { // Legacy SSE 建立连接入口
      await this.handleLegacySseConnect(route.agentId, req, res);
      return;
    }
    if (route.subRoute === "messages") { // Legacy SSE POST 消息入口
      await this.handleLegacySseMessage(route.agentId, req, res);
      return;
    }

    // Streamable HTTP 入口（POST / GET / DELETE /mcp/:agent）
    await this.handleStreamableHttp(route.agentId, req, res);
  }

  private async handleStreamableHttp(agentId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase(); // 提取 HTTP 方法
    const headerSessionId = req.headers["mcp-session-id"];
    const sessionId = typeof headerSessionId === "string" ? headerSessionId.trim() : undefined;

    if (method === "POST") {
      let parsedBody: unknown;
      try {
        parsedBody = await readJsonBody(req, this.maxBodyBytes); // 有界解析 JSON-RPC 请求体
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendJson(res, 413, {
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: err.message,
              data: { code: err.code, maxBytes: err.maxBytes },
            },
            id: null,
          });
          return;
        }
        sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error: invalid JSON body" }, id: null });
        return;
      }

      if (sessionId) { // 复用已初始化会话
        const existing = this.sessions.get(sessionId);
        if (!existing || existing.agentId !== agentId || existing.protocol !== "streamable-http") { // 防跨端点借用或失效会话
          sendJson(res, 404, { jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });
          return;
        }
        await (existing.transport as StreamableHTTPServerTransport).handleRequest(req, res, parsedBody);
        return;
      }

      if (!isInitializePayload(parsedBody)) { // 无 sessionId 且非 initialize 握手直接拒绝
        sendJson(res, 400, {
          jsonrpc: "2.0",
          error: { code: -32000, message: "Bad Request: Mcp-Session-Id header is required for non-initialize requests" },
          id: null,
        });
        return;
      }

      // 新建有状态 Streamable HTTP 会话
      const mcpServer = this.createAgentMcpServer(agentId);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (sid) => {
          this.sessions.set(sid, {
            sessionId: sid,
            agentId,
            protocol: "streamable-http",
            server: mcpServer,
            transport,
          });
        },
        onsessionclosed: (sid) => {
          this.sessions.delete(sid);
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) {
          this.sessions.delete(transport.sessionId);
        }
        void mcpServer.close().catch(() => undefined);
      };

      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
      return;
    }

    if (method === "GET" || method === "DELETE") { // GET 建立服务端推送 SSE 通道；DELETE 主动关闭会话
      if (!sessionId) {
        sendJson(res, 400, { error: { code: "BAD_REQUEST", message: "Missing Mcp-Session-Id header" } });
        return;
      }
      const existing = this.sessions.get(sessionId);
      if (!existing || existing.agentId !== agentId || existing.protocol !== "streamable-http") {
        sendJson(res, 404, { error: { code: "SESSION_NOT_FOUND", message: "Session not found" } });
        return;
      }
      await (existing.transport as StreamableHTTPServerTransport).handleRequest(req, res);
      if (method === "DELETE") { // DELETE 后确保会话表立即清理
        this.sessions.delete(sessionId);
        await existing.server.close().catch(() => undefined);
      }
      return;
    }

    sendJson(res, 405, { error: { code: "METHOD_NOT_ALLOWED", message: `Method ${method} not allowed` } });
  }

  private async handleLegacySseConnect(agentId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if ((req.method ?? "GET").toUpperCase() !== "GET") {
      sendJson(res, 405, { error: { code: "METHOD_NOT_ALLOWED", message: "Legacy SSE endpoint requires GET" } });
      return;
    }
    const mcpServer = this.createAgentMcpServer(agentId);
    const transport = new SSEServerTransport(`/mcp/${encodeURIComponent(agentId)}/messages`, res);
    const sid = transport.sessionId;
    this.sessions.set(sid, {
      sessionId: sid,
      agentId,
      protocol: "sse",
      server: mcpServer,
      transport,
    });
    transport.onclose = () => {
      this.sessions.delete(sid);
      void mcpServer.close().catch(() => undefined);
    };
    await mcpServer.connect(transport); // connect 会自动调用 transport.start() 输出 SSE endpoint 事件
  }

  private async handleLegacySseMessage(agentId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if ((req.method ?? "POST").toUpperCase() !== "POST") {
      sendJson(res, 405, { error: { code: "METHOD_NOT_ALLOWED", message: "Legacy SSE messages endpoint requires POST" } });
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const sid = url.searchParams.get("sessionId")?.trim() ?? "";
    const existing = sid ? this.sessions.get(sid) : undefined;
    if (!existing || existing.agentId !== agentId || existing.protocol !== "sse") {
      sendJson(res, 404, { error: { code: "SESSION_NOT_FOUND", message: "SSE session not found" } });
      return;
    }
    let parsedBody: unknown;
    try {
      parsedBody = await readJsonBody(req, this.maxBodyBytes);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, {
          error: { code: err.code, message: err.message, maxBytes: err.maxBytes },
        });
        return;
      }
      sendJson(res, 400, { error: { code: "PARSE_ERROR", message: "Invalid JSON body" } });
      return;
    }
    await (existing.transport as SSEServerTransport).handlePostMessage(req, res, parsedBody);
  }

  /**
   * 向指定端点（省略 agentIds 则广播给所有活跃会话）推送标准 MCP `notifications/tools/list_changed` 通知。
   */
  async notifyToolsListChanged(agentIds?: readonly string[]): Promise<number> {
    const targetSet = agentIds ? new Set(agentIds) : null;
    let sent = 0;
    for (const session of [...this.sessions.values()]) {
      if (targetSet && !targetSet.has(session.agentId.split("/")[0])) continue;
      try {
        await session.server.sendToolListChanged(); // 经活跃 SSE 通道推送列表变更通知
        sent += 1;
      } catch {
        // 客户端未开启独立 GET SSE 通道时安全忽略推送错误，不影响下一次 tools/list 即时生效
      }
    }
    return sent;
  }

  getActiveSessionCount(agentId?: string): number { // 查询活跃客户端会话数量（供运维观测与测试验证释放）
    if (!agentId) return this.sessions.size;
    let count = 0;
    for (const s of this.sessions.values()) {
      if (s.agentId === agentId || s.agentId.split("/")[0] === agentId) count += 1;
    }
    return count;
  }

  async closeAllSessions(): Promise<void> { // 关闭所有活跃下游会话并释放 SSE 连接
    const all = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(
      all.map(async (session) => {
        await session.transport.close().catch(() => undefined);
        await session.server.close().catch(() => undefined);
      }),
    );
  }
}
