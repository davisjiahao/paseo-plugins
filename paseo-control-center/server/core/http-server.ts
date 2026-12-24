import crypto from "node:crypto"; // 引入 timingSafeEqual 常量时间 Bearer 令牌比对
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http"; // 引入 Node 原生回环 HTTP Server
import type { AddressInfo } from "node:net"; // 引入监听地址解析类型
import { LOCALHOST_BIND_HOST } from "../../shared/constants"; // 引入强制回环主机常量
import { assertLoopbackBindHost } from "../../shared/settings"; // 引入非回环绑定硬拦截守卫
import type { DisposableRegistry } from "./lifecycle"; // 引入资源生命周期追踪器
import type { Redactor } from "./redactor"; // 引入脱敏器确保错误响应零泄漏
import type { SecretsVault } from "./secrets-vault"; // 引入凭据库校验本地 Bearer Token

// 改动原因：实现仅绑定 127.0.0.1:<port> 的单端口本地数据面 HTTP Server 与前缀路由器，并提供有界请求体读取器（413 防护）；业务背景：保障 <2s 端口冲突 fail-fast、每请求 Bearer 鉴权、请求体大小门禁、零管理路由与 PluginCleanup 彻底释放（03 §4.2.1/TC-008/TC-009）；影响范围：index.server.ts、M1 Gateway、M2 MCP Hub

export class PayloadTooLargeError extends Error { // 请求体超过最大字节门禁时抛出的类型化 413 异常
  readonly statusCode = 413 as const;
  readonly code = "PAYLOAD_TOO_LARGE" as const;
  readonly maxBytes: number;
  readonly receivedBytes: number;

  constructor(maxBytes: number, receivedBytes: number) {
    super(`请求体大小超过限制（上限 ${maxBytes} 字节，已接收 ${receivedBytes} 字节）`);
    this.name = "PayloadTooLargeError";
    this.maxBytes = maxBytes;
    this.receivedBytes = receivedBytes;
  }
}

/**
 * 有界读取 HTTP 请求体 Buffer：先校验合法 Content-Length，再在流式读入时按真实字节数累加，超限立即停止缓冲并抛出 PayloadTooLargeError。
 */
export async function readLimitedRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const rawContentLength = req.headers["content-length"];
  const lengthStr = Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength;
  if (typeof lengthStr === "string" && /^\d+$/.test(lengthStr.trim())) {
    const declared = Number(lengthStr.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.on("error", () => undefined); // 与流式路径对称：防止排空期间底层 socket 异常冒泡为未捕获异常
      req.resume(); // 丢弃未消费字节但不入内存，确保客户端能完整读到 413 响应而不触发 EPIPE
      throw new PayloadTooLargeError(maxBytes, declared);
    }
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let exceeded = false;
    let settled = false;

    const cleanup = () => {
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
    };

    const onData = (chunk: Buffer | string) => {
      if (exceeded || settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        exceeded = true;
        settled = true;
        chunks.length = 0; // 立即释放已缓冲分片防止内存膨胀
        cleanup();
        req.on("error", () => undefined); // 防止排空期间底层 socket 异常冒泡为未捕获异常
        req.resume(); // 静默排空剩余流，保障客户端可靠收到 413 响应体
        reject(new PayloadTooLargeError(maxBytes, totalBytes));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, totalBytes));
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

export type LocalHttpHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  meta: { pathname: string },
) => Promise<void>; // 数据面模块路由处理器签名

export interface LocalHttpRouter { // 冻结给 M1 / M2 注册数据面路由前缀的最小接口（03 §4.2.1）
  registerPrefix(prefix: string, handler: LocalHttpHandler): void; // 注册路径前缀处理器（按最长前缀优先匹配）
}

export interface LocalHttpServerOptions { // LocalHttpServer 构造选项
  secrets: SecretsVault; // 凭据库（实时读取内存热缓存中的本地网关 Token）
  lifecycle: DisposableRegistry; // 生命周期注册表
  redactor: Redactor; // 脱敏器
  bindHost?: string; // 仅允许默认 127.0.0.1（传其他地址由 assertLoopbackBindHost 直接拒绝）
}

export interface LocalHttpStartResult { // 启动监听返回结果（绝不静默换端口）
  ok: boolean; // 是否监听成功
  activePort: number | null; // 实际绑定端口（支持 0 动态分配）
  code?: "PORT_IN_USE" | "SERVER_START_FAILED"; // 失败结构化错误码
  message?: string; // 脱敏后的中文错误说明
}

function isLoopbackRemoteAddress(addr?: string): boolean { // 校验请求来源 Socket 是否严格为本机回环地址
  if (!addr) return false; // 缺失远端地址拒绝
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1"; // 仅放行 IPv4/IPv6 loopback
}

function timingSafeTokenEquals(expected: string, actual: string): boolean { // 常量时间字符串比对防止时序侧信道
  const expectedBuf = Buffer.from(expected, "utf8"); // 转 UTF-8 字节
  const actualBuf = Buffer.from(actual, "utf8"); // 转 UTF-8 字节
  if (expectedBuf.length !== actualBuf.length) return false; // 长度不同直接返回 false
  return crypto.timingSafeEqual(expectedBuf, actualBuf); // 执行常量时间比较
}

function extractBearerToken(req: IncomingMessage): string | null { // 从 Authorization 请求头提取 Bearer 令牌
  const rawHeader = req.headers.authorization; // 读取授权头
  if (typeof rawHeader !== "string") return null; // 无头或非字符串拒绝
  const match = /^Bearer\s+(.+)$/i.exec(rawHeader.trim()); // 匹配标准 Bearer 方案
  if (!match || !match[1]) return null; // 格式不符拒绝
  return match[1].trim(); // 返回令牌文本
}

function sendJson(res: ServerResponse, statusCode: number, body: Record<string, unknown>): void { // 发送无泄漏 JSON 响应
  if (res.headersSent || res.writableEnded) return; // 已发送响应头时避免重复写
  const payload = JSON.stringify(body); // 序列化 JSON
  res.statusCode = statusCode; // 设置状态码
  res.setHeader("Content-Type", "application/json; charset=utf-8"); // 设置内容类型
  res.setHeader("Content-Length", Buffer.byteLength(payload, "utf8")); // 设置精确字节长
  res.end(payload); // 结束响应
}

function isForbiddenAdminPath(pathname: string): boolean { // 物理拦截管理面路径防止数据面越权
  return pathname.startsWith("/pcc.") || pathname === "/admin" || pathname.startsWith("/admin/"); // 管理面仅走 Paseo RPC
}

export class LocalHttpServer implements LocalHttpRouter { // 单端口回环数据面 HTTP Server 实现
  private readonly secrets: SecretsVault; // 凭据库实例
  private readonly lifecycle: DisposableRegistry; // 资源回收表
  private readonly redactor: Redactor; // 脱敏器
  private readonly bindHost: "127.0.0.1"; // 强校验后的回环主机常量
  private readonly routes: Array<{ prefix: string; handler: LocalHttpHandler }> = []; // 注册前缀路由表

  private server: Server | null = null; // 当前活跃 HTTP Server 实例
  private unregisterServerDisposer: (() => void) | null = null; // 当前 Server 的释放句柄
  private activePort: number | null = null; // 当前实际监听端口

  constructor(options: LocalHttpServerOptions) { // 初始化时即强制校验 bindHost 必须为 127.0.0.1
    this.bindHost = assertLoopbackBindHost(options.bindHost ?? LOCALHOST_BIND_HOST); // 非回环立即抛 NON_LOOPBACK_FORBIDDEN
    this.secrets = options.secrets; // 保存凭据库
    this.lifecycle = options.lifecycle; // 保存生命周期表
    this.redactor = options.redactor; // 保存脱敏器
  }

  registerPrefix(prefix: string, handler: LocalHttpHandler): void { // 注册模块数据面路由前缀（同名替换，按长度降序匹配）
    const normalized = prefix.startsWith("/") ? prefix : `/${prefix}`; // 规范化前导斜杠
    const existingIdx = this.routes.findIndex((item) => item.prefix === normalized); // 查找同名覆盖
    if (existingIdx >= 0) { // 已存在前缀则原地替换（便于模块挂载与重载）
      this.routes[existingIdx] = { prefix: normalized, handler };
    } else {
      this.routes.push({ prefix: normalized, handler }); // 新增路由条目
    }
    this.routes.sort((a, b) => b.prefix.length - a.prefix.length); // 保持最长前缀优先匹配
  }

  getActivePort(): number | null { // 查询当前实际监听端口
    return this.activePort; // 未监听或冲突时返回 null
  }

  isListening(): boolean { // 查询本地数据面是否处于监听就绪状态
    return this.server !== null && this.server.listening && this.activePort !== null; // 同时核验句柄与监听态
  }

  private matchRoute(pathname: string): LocalHttpHandler | null { // 按最长前缀匹配已注册的数据面处理器
    for (const entry of this.routes) { // 遍历已排序前缀表
      if (pathname === entry.prefix || pathname.startsWith(entry.prefix.endsWith("/") ? entry.prefix : `${entry.prefix}/`)) {
        return entry.handler; // 命中精确路径或子路径边界
      }
    }
    return null; // 未注册路径一律返回 null -> 404
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> { // 统一入口：回环校验 -> Bearer 鉴权 -> 禁管理路由 -> 模块分发
    if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) { // 防御非本机回环流量
      sendJson(res, 403, { error: { code: "LOOPBACK_ONLY", message: "Forbidden" } });
      return;
    }

    let expectedToken: string; // 从内存热缓存获取当前有效本地网关 Token
    try {
      expectedToken = this.secrets.getGatewayToken().token; // 0 磁盘 I/O 读取
    } catch {
      sendJson(res, 503, { error: { code: "GATEWAY_UNAVAILABLE", message: "Gateway secrets unavailable" } }); // Vault 故障时拒服务
      return;
    }

    const rawUrl = req.url ?? "/"; // 提取原始请求路径
    let pathname = "/"; // 解析后的规范路径
    try {
      pathname = new URL(rawUrl, `http://${this.bindHost}`).pathname; // 解析纯 pathname
    } catch {
      sendJson(res, 400, { error: { code: "BAD_REQUEST", message: "Invalid request URL" } });
      return;
    }

    // 原生 AGY 只发送 Gemini API Key。严格限定为已支持的 Gemini 方法和路径，
    // 已携带 Authorization 时只验证 Bearer，绝不以另一份凭据兜底。
    const gemini = (req.method === "GET" && pathname === "/v1beta/models") ||
      (req.method === "POST" && /^\/v1beta\/models\/[^/:]+:(?:generateContent|streamGenerateContent)$/.test(pathname));
    const key = req.headers["x-goog-api-key"];
    const providedToken = gemini && req.headers.authorization === undefined && typeof key === "string"
      ? key : extractBearerToken(req);
    if (!providedToken || !timingSafeTokenEquals(expectedToken, providedToken)) {
      sendJson(res, 401, { error: { code: "UNAUTHORIZED", message: "Invalid or missing Bearer token" } });
      return;
    }
    // 网关鉴权凭据不可传给下游协议转换器或上游。
    if (key !== undefined) {
      delete req.headers["x-goog-api-key"];
      for (let i = req.rawHeaders.length - 2; i >= 0; i -= 2) {
        if (req.rawHeaders[i]?.toLowerCase() === "x-goog-api-key") req.rawHeaders.splice(i, 2);
      }
    }

    if (isForbiddenAdminPath(pathname)) { // 物理屏蔽一切管理路径（零路由、零凭据暴露）
      sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not Found" } });
      return;
    }

    const handler = this.matchRoute(pathname); // 匹配已注册的数据面路由
    if (!handler) { // 未注册路径或未知端点固定返回 404
      sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not Found" } });
      return;
    }

    try {
      await handler(req, res, { pathname }); // 分发至具体数据面模块
    } catch (err) {
      const safeMessage = this.redactor.redactString((err as Error)?.message ?? "Internal Server Error"); // 强制脱敏未知异常
      sendJson(res, 500, { error: { code: "INTERNAL_ERROR", message: safeMessage } }); // 返回脱敏 500
    }
  }

  async start(port: number): Promise<LocalHttpStartResult> { // 绑定 127.0.0.1:<port>；端口冲突 <2s fail-fast 返回 PORT_IN_USE
    await this.stop(); // 先安全停止既有监听（幂等）
    assertLoopbackBindHost(this.bindHost); // 每次启动再核验回环约束

    const server = http.createServer((req, res) => { // 创建原生 Node HTTP Server
      void this.handleRequest(req, res); // 交由统一异步分发入口
    });

    return new Promise<LocalHttpStartResult>((resolve) => { // 监听首事件（listening 或 error）实现确定性 fail-fast
      let settled = false; // 防止重复 resolve
      const finish = (result: LocalHttpStartResult) => { // 统一收敛结果
        if (settled) return; // 幂等守卫
        settled = true; // 标记已结束
        resolve(result); // 返回启动结果
      };

      const onError = (err: NodeJS.ErrnoException) => { // 处理端口占用或系统监听失败
        server.removeListener("listening", onListening); // 卸载成功监听器
        server.close(() => undefined); // 确保句柄关闭
        this.server = null; // 清空实例引用
        this.activePort = null; // 端口置空（绝不静默换端口）
        if (err.code === "EADDRINUSE") { // 端口被占用立即 fail-fast 返回 PORT_IN_USE
          finish({
            ok: false,
            activePort: null,
            code: "PORT_IN_USE",
            message: `端口 127.0.0.1:${port} 已被占用，请在设置中更换端口后重启（未静默切换端口）`,
          });
          return;
        }
        finish({
          ok: false,
          activePort: null,
          code: "SERVER_START_FAILED",
          message: this.redactor.redactString(`本地数据面启动失败: ${err.message}`),
        });
      };

      const onListening = () => { // 监听成功回调
        server.removeListener("error", onError); // 卸载启动阶段 error 监听器
        const addr = server.address() as AddressInfo | null; // 获取真实分配端口（支持 port=0）
        this.server = server; // 持有 server 引用
        this.activePort = addr ? addr.port : port; // 记录活跃端口
        this.unregisterServerDisposer = this.lifecycle.trackHttpServer(`local-http:${this.activePort}`, server); // 纳入 PluginCleanup 统一回收（含 label 与 server）
        finish({ ok: true, activePort: this.activePort }); // 返回就绪结果
      };

      server.once("error", onError); // 监听启动错误
      server.once("listening", onListening); // 监听绑定成功
      server.listen(port, this.bindHost); // 严格仅绑定 127.0.0.1
    });
  }

  async stop(): Promise<void> { // 停止监听并主动断开全部 keep-alive 连接释放端口
    const current = this.server; // 捕获当前 server
    this.server = null; // 清空引用
    this.activePort = null; // 清空活跃端口
    if (this.unregisterServerDisposer) { // 从生命周期表移除旧登记，避免重复关闭
      this.unregisterServerDisposer();
      this.unregisterServerDisposer = null;
    }
    if (!current) return; // 未运行直接返回
    await new Promise<void>((resolve) => { // 强制关闭连接并等待 close 完成
      current.closeAllConnections?.(); // 主动切断所有挂起的 keep-alive / SSE 连接
      current.close(() => resolve()); // 释放端口后返回
    });
  }
}
