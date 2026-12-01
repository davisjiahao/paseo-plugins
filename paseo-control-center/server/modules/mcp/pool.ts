import { Client } from "@modelcontextprotocol/sdk/client/index.js"; // 引入 MCP SDK 客户端核心
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js"; // 引入遗留 SSE 上游传输器
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"; // 引入 stdio 子进程上游传输器
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"; // 引入 Streamable HTTP 上游传输器
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js"; // 引入通用 MCP 传输接口
import { type CallToolResult, type Tool, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js"; // 引入工具调用结果与列表变更通知 Schema
import type { Clock } from "../../core/clock"; // 引入可注入时钟
import type { ConfigStore } from "../../core/config-store"; // 引入热缓存配置存储
import type { DisposableRegistry } from "../../core/lifecycle"; // 引入统一生命周期回收表
import type { PathResolver } from "../../core/paths"; // 引入可注入路径解析器（读取白名单环境）
import type { Redactor } from "../../core/redactor"; // 引入统一脱敏器
import type { SecretsVault } from "../../core/secrets-vault"; // 引入凭据库按需解密敏感 env/headers
import type { McpMetadataCache } from "./cache"; // 引入持久化工具元数据缓存
import {
  DEFAULT_MCP_CALL_TIMEOUT_MS,
  DEFAULT_MCP_IDLE_TIMEOUT_MS,
  DEFAULT_MCP_INIT_TIMEOUT_MS,
  DEFAULT_MCP_RECONNECT_DELAYS_MS,
  normalizeMcpStoredConfig,
  type McpHubTestHooks,
  type McpServerRuntimeSnapshot,
  type McpStoredServer,
} from "./types"; // 引入内部配置与超时常量

// 改动原因：实现共享 MCP 上游连接池 UpstreamPool（stdio / Streamable HTTP / SSE）；业务背景：单实例复用、10m 空闲回收、单上游崩溃/超时 100% 故障隔离、stdio 有限重连 3 次（1s/3s/9s）超限离线、configRevision 淘汰旧连接与迟到工具列表（03 §4.3/§4.5 / TC-016..019）；影响范围：server/modules/mcp/

export interface UpstreamPoolOptions { // UpstreamPool 构造依赖集合
  config: ConfigStore; // 配置存储（实时读取当前 configRevision）
  secrets: SecretsVault; // 凭据库（连接时解密 envSecretRefs / headerSecretRefs）
  paths: PathResolver; // 路径解析器（提供隔离环境变量）
  clock: Clock; // 可注入时钟（记录活跃时间与超时）
  lifecycle: DisposableRegistry; // 生命周期注册表（卸载时 100% 清理连接与子进程）
  redactor: Redactor; // 统一脱敏器（清洗 stderr 与错误摘要）
  cache: McpMetadataCache; // 持久化工具元数据缓存
  onToolsChanged?: (serverId: string) => void; // 上游工具列表刷新后通知活跃 MCP 会话的回调
  onStateChanged?: (serverId: string) => void; // 上游状态切换后广播管理面事件的回调
  testHooks?: McpHubTestHooks; // 可选测试接缝（生产未设置）
}

interface ActiveUpstreamConnection { // 单个活跃上游连接句柄
  readonly serverId: string; // 上游唯一 ID
  readonly configRevision: number; // 建连时绑定的配置修订号
  readonly transportKind: McpStoredServer["transport"]; // 传输协议类型
  readonly client: Client; // MCP SDK Client 实例
  readonly transport: Transport; // 底层传输实例
  readonly pid: number | null; // stdio 子进程 PID（HTTP/SSE 为 null）
  closedByHub: boolean; // 是否由 Hub 主动关闭（区分意外崩溃与主动淘汰）
}

function isProcessAlive(pid: number): boolean { // 非侵入探测指定 PID 是否仍存活
  try {
    process.kill(pid, 0); // 信号 0 仅检查存活不发实际终止信号
    return true;
  } catch {
    return false;
  }
}

async function terminatePidForcefully(pid: number): Promise<void> { // 确保残留 stdio 子进程被彻底终止（先 SIGTERM，超时 SIGKILL）
  if (!isProcessAlive(pid)) return; // 已退出直接返回
  try {
    process.kill(pid, "SIGTERM"); // 先发送优雅终止信号
  } catch {
    return; // 进程已消失
  }
  const deadline = Date.now() + 800; // 最多等待 800ms 优雅退出
  while (Date.now() < deadline) { // 轮询进程退出状态
    if (!isProcessAlive(pid)) return; // 确认已退出
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 25); // 短间隔复查退出
      t.unref?.();
    });
  }
  if (isProcessAlive(pid)) { // 超时仍存活则升级 SIGKILL 防孤儿进程
    try {
      process.kill(pid, "SIGKILL"); // 强制终止
    } catch {
      // 忽略竞态退出
    }
  }
}

async function withTimeout<T>(task: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> { // 通用单次异步超时包装器（超时不自动重试）
  let timer: ReturnType<typeof setTimeout> | null = null; // 定时器句柄
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(timeoutMessage)); // 触发确定性超时错误
        }, timeoutMs);
        timer.unref?.(); // 避免挂住 Node 进程退出
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer); // 任务结束立即清理定时器
  }
}

export class UpstreamPool { // 共享 MCP 上游连接池（按 serverId 单实例复用 + 故障隔离）
  private readonly config: ConfigStore; // 配置存储
  private readonly secrets: SecretsVault; // 凭据库
  private readonly paths: PathResolver; // 路径解析器
  private readonly clock: Clock; // 时钟
  private readonly lifecycle: DisposableRegistry; // 生命周期注册表
  private readonly redactor: Redactor; // 脱敏器
  private readonly cache: McpMetadataCache; // 元数据缓存
  private readonly onToolsChanged?: (serverId: string) => void; // 工具变更回调
  private readonly onStateChanged?: (serverId: string) => void; // 状态变更回调
  private testHooks: McpHubTestHooks; // 可注入测试接缝

  private readonly connections = new Map<string, ActiveUpstreamConnection>(); // serverId -> 活跃连接
  private readonly connectInFlight = new Map<string, { revision: number; promise: Promise<ActiveUpstreamConnection> }>(); // 按修订号隔离单上游建连 singleflight 防跨版本误复用与并发重复拉起
  private readonly runtimeStates = new Map<string, McpServerRuntimeSnapshot>(); // serverId -> 实时运行态快照
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>(); // serverId -> stdio 重连退避定时器
  private disposed = false; // 池整体销毁标记

  constructor(options: UpstreamPoolOptions) { // 初始化连接池并挂载周期空闲回收与 PluginCleanup
    this.config = options.config;
    this.secrets = options.secrets;
    this.paths = options.paths;
    this.clock = options.clock;
    this.lifecycle = options.lifecycle;
    this.redactor = options.redactor;
    this.cache = options.cache;
    this.onToolsChanged = options.onToolsChanged;
    this.onStateChanged = options.onStateChanged;
    this.testHooks = options.testHooks ?? {};

    // 启动周期空闲连接回收检查（默认每 30s 扫描一次，释放超过 idleTimeoutMs 的闲置连接）
    const sweepTimer = setInterval(() => {
      void this.reapIdleConnections(); // 异步回收超时闲置连接
    }, 30_000);
    this.lifecycle.trackInterval("mcp-upstream-idle-reaper", sweepTimer); // 纳入生命周期回收
    this.lifecycle.register("mcp-upstream-pool", async () => { // 插件卸载/停止时强制关闭全部上游连接与子进程
      await this.dispose();
    });
  }

  setTestHooks(hooks: McpHubTestHooks): void { // 运行期按需注入/清空测试接缝（仅供测试使用）
    this.testHooks = hooks;
  }

  private getInitTimeoutMs(): number { // 获取当前生效的初始化超时阈值
    return this.testHooks.initTimeoutMs ?? DEFAULT_MCP_INIT_TIMEOUT_MS;
  }

  private getCallTimeoutMs(): number { // 获取当前生效的工具调用超时阈值
    return this.testHooks.callTimeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS;
  }

  private getIdleTimeoutMs(): number { // 获取当前生效的空闲回收阈值
    return this.testHooks.idleTimeoutMs ?? DEFAULT_MCP_IDLE_TIMEOUT_MS;
  }

  private getReconnectDelaysMs(): readonly number[] { // 获取当前生效的重连退避数组（默认 1s/3s/9s）
    return this.testHooks.reconnectDelaysMs ?? DEFAULT_MCP_RECONNECT_DELAYS_MS;
  }

  private getLiveServer(serverId: string): McpStoredServer | null { // 从热缓存 ConfigStore 读取指定上游最新配置
    const cfg = normalizeMcpStoredConfig(this.config.read<unknown>("mcp"));
    return cfg.servers.find((s) => s.serverId === serverId) ?? null;
  }

  getRuntimeState(serverId: string, enabled: boolean): McpServerRuntimeSnapshot { // 读取单上游当前运行态快照（供 RPC/UI 展示）
    if (!enabled) { // 全局已停用时固定返回 disabled
      return {
        status: "disabled",
        lastError: null,
        reconnectAttempts: 0,
        lastUsedAt: 0,
        pid: null,
      };
    }
    const existing = this.runtimeStates.get(serverId); // 读内存运行态
    if (existing) return { ...existing }; // 返回副本防外部篡改
    return {
      status: this.cache.has(serverId) ? "ready" : "offline", // 有缓存且未出错视为就绪，否则待连接
      lastError: null,
      reconnectAttempts: 0,
      lastUsedAt: 0,
      pid: null,
    };
  }

  private setRuntimeState(serverId: string, patch: Partial<McpServerRuntimeSnapshot>): void { // 更新单上游运行态并触发变更事件
    const prev = this.runtimeStates.get(serverId) ?? {
      status: "offline" as const,
      lastError: null,
      reconnectAttempts: 0,
      lastUsedAt: this.clock.monotonicNow(),
      pid: null,
    };
    const next: McpServerRuntimeSnapshot = {
      ...prev,
      ...patch,
      lastError: patch.lastError !== undefined ? (patch.lastError ? this.redactor.redactString(patch.lastError) : null) : prev.lastError,
    };
    this.runtimeStates.set(serverId, next); // 写入状态表
    this.onStateChanged?.(serverId); // 通知上层状态变化
  }

  private cancelReconnectTimer(serverId: string): void { // 取消并清除指定上游挂起的重连定时器
    const timer = this.reconnectTimers.get(serverId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(serverId);
    }
  }

  private resolveServerEnv(server: McpStoredServer): Record<string, string> { // 构造 stdio 子进程安全环境变量（继承沙箱白名单 + 明文 env + Vault 解密项）
    const env: Record<string, string> = {}; // 初始化目标环境对象
    const baseEnv = this.paths.getEnv(); // 从 PathResolver 获取当前环境（测试中为沙箱白名单）
    for (const [k, v] of Object.entries(baseEnv)) { // 拷贝非空字符串环境变量
      if (typeof v === "string") env[k] = v;
    }
    if (server.env) { // 叠加非敏感自定义环境变量
      for (const [k, v] of Object.entries(server.env)) {
        env[k] = v;
      }
    }
    if (server.envSecretRefs) { // 从 Vault 热缓存按需解密敏感环境变量（绝不落明文到 config）
      for (const [k, ref] of Object.entries(server.envSecretRefs)) {
        const secretVal = this.secrets.get(ref); // 0 磁盘 I/O 读取
        if (secretVal !== undefined) {
          env[k] = secretVal; // 注入子进程内存环境
        }
      }
    }
    return env; // 返回完整子进程环境
  }

  private resolveServerHeaders(server: McpStoredServer): Record<string, string> { // 构造 HTTP/SSE 上游请求头（非敏感头 + Vault 解密敏感头）
    const headers: Record<string, string> = {}; // 初始化请求头映射
    if (server.headers) { // 叠加非敏感请求头
      for (const [k, v] of Object.entries(server.headers)) {
        headers[k] = v;
      }
    }
    if (server.headerSecretRefs) { // 从 Vault 热缓存解密敏感请求头（如 Authorization）
      for (const [k, ref] of Object.entries(server.headerSecretRefs)) {
        const secretVal = this.secrets.get(ref);
        if (secretVal !== undefined) {
          headers[k] = secretVal; // 仅在内存中构造请求头
        }
      }
    }
    return headers; // 返回完整请求头
  }

  private createTransport(server: McpStoredServer): { transport: Transport; stderrChunks: string[] } { // 按协议类型实例化对应 MCP Client Transport
    const stderrChunks: string[] = []; // 收集脱敏后的 stdio stderr 日志便于诊断
    if (server.transport === "stdio") { // 1. stdio 托管子进程传输
      if (!server.command || !server.command.trim()) { // 缺少 command 硬拒
        throw new Error(`stdio server '${server.serverId}' is missing command`);
      }
      const stdioTransport = new StdioClientTransport({
        command: server.command,
        args: server.args ?? [],
        cwd: server.cwd,
        env: this.resolveServerEnv(server),
        stderr: "pipe", // 管道捕获 stderr 以便脱敏记录且不污染主进程输出
      });
      if (stdioTransport.stderr) { // 订阅 stderr 输出并脱敏截断保存
        stdioTransport.stderr.on("data", (chunk: Buffer | string) => {
          const text = this.redactor.redactString(typeof chunk === "string" ? chunk : chunk.toString("utf8")).trim();
          if (!text) return;
          stderrChunks.push(text);
          if (stderrChunks.length > 20) stderrChunks.shift(); // 限制环形保留条数防内存膨胀
        });
      }
      return { transport: stdioTransport, stderrChunks };
    }

    if (!server.url || !server.url.trim()) { // HTTP / SSE 缺少 URL 硬拒
      throw new Error(`${server.transport} server '${server.serverId}' is missing url`);
    }
    const targetUrl = new URL(server.url); // 校验并构造目标 URL
    const headers = this.resolveServerHeaders(server); // 组装请求头

    if (server.transport === "http") { // 2. Streamable HTTP 上游传输
      const httpTransport = new StreamableHTTPClientTransport(targetUrl, {
        requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
      });
      return { transport: httpTransport, stderrChunks };
    }

    // 3. Legacy SSE 上游传输
    const sseTransport = new SSEClientTransport(targetUrl, {
      requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
      eventSourceInit:
        Object.keys(headers).length > 0
          ? {
              fetch: (input, init) => {
                const merged = new Headers(init?.headers); // 透传认证头到初始 SSE GET 握手
                for (const [k, v] of Object.entries(headers)) {
                  merged.set(k, v);
                }
                return fetch(input, { ...init, headers: merged });
              },
            }
          : undefined,
    });
    return { transport: sseTransport, stderrChunks };
  }

  private async closeConnectionHandle(conn: ActiveUpstreamConnection): Promise<void> { // 彻底关闭单个上游连接并清理 stdio 子进程
    conn.closedByHub = true; // 标记为主动关闭以抑制意外退出重连逻辑
    try {
      await conn.client.close(); // 优雅关闭 MCP Client 与底层 Transport
    } catch {
      try {
        await conn.transport.close(); // 兜底直接关闭传输层
      } catch {
        // 忽略已断连异常
      }
    }
    if (conn.transportKind === "stdio" && conn.pid !== null) { // 确认 stdio 子进程树彻底退出防残留
      await terminatePidForcefully(conn.pid);
    }
  }

  /**
   * 仅当 fetchRevision 精确匹配当前活跃配置的 configRevision（且服务未被删除）时才写入缓存，防止迟到旧列表污染缓存（TC-019）。
   */
  async commitFetchedTools(serverId: string, fetchRevision: number, tools: readonly Tool[]): Promise<boolean> {
    const live = this.getLiveServer(serverId); // 实时复核最新配置版本
    if (!live || live.configRevision !== fetchRevision) { // 服务已删除或修订号已递增 -> 丢弃迟到回包
      return false; // 明确返回未落盘
    }
    await this.cache.set(serverId, fetchRevision, tools); // 修订号匹配才原子落盘缓存
    this.onToolsChanged?.(serverId); // 通知相关活跃会话工具集刷新
    return true; // 返回已采纳
  }

  private scheduleStdioReconnect(serverId: string, failedRevision: number): void { // stdio 意外退出后按 1s/3s/9s 最多重连 3 次，超限标 offline
    if (this.disposed) return; // 池已销毁不再重连
    const live = this.getLiveServer(serverId); // 确认服务仍存在、启用且为同修订版本
    if (!live || !live.enabled || live.transport !== "stdio" || live.configRevision !== failedRevision) {
      return; // 已删除、停用或版本已切换，禁止重连旧端（TC-019）
    }

    const delays = this.getReconnectDelaysMs(); // 读取退避序列（默认 [1000, 3000, 9000]）
    const currentState = this.runtimeStates.get(serverId); // 读取当前重连计数
    const nextAttempt = (currentState?.reconnectAttempts ?? 0) + 1; // 计算下一次重连序号

    if (nextAttempt > delays.length) { // 超过 3 次重连上限 -> 标 offline，等待手动 pcc.mcp.restart_server
      this.setRuntimeState(serverId, {
        status: "offline",
        reconnectAttempts: delays.length,
        pid: null,
        lastError: `stdio 上游 '${serverId}' 连续重连 ${delays.length} 次失败，已离线等待手动重启`,
      });
      return;
    }

    const delayMs = delays[nextAttempt - 1]; // 提取当前退避等待时间
    this.setRuntimeState(serverId, {
      status: "degraded",
      reconnectAttempts: nextAttempt,
      pid: null,
    });
    this.testHooks.onReconnectScheduled?.({ serverId, attempt: nextAttempt, delayMs }); // 通知测试观测退避序列

    this.cancelReconnectTimer(serverId); // 清理旧定时器避免重叠调度
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(serverId); // 移除已完成句柄
      void this.attemptReconnect(serverId, failedRevision, nextAttempt); // 发起本次重连尝试
    }, delayMs);
    timer.unref?.(); // 不阻塞进程退出
    this.reconnectTimers.set(serverId, timer); // 登记活跃重连定时器
  }

  private async attemptReconnect(serverId: string, expectedRevision: number, attempt: number): Promise<void> { // 执行单次定时重连尝试
    if (this.disposed) return;
    const live = this.getLiveServer(serverId);
    if (!live || !live.enabled || live.configRevision !== expectedRevision) return; // 已变更或删除停止重连
    try {
      await this.ensureConnectedAndSynced(live, { preserveReconnectCount: true }); // 重连并刷新工具列表
      // 若此时连接仍稳定存活，则清零重连计数并标记就绪
      const active = this.connections.get(serverId);
      if (active && active.configRevision === expectedRevision && !active.closedByHub) {
        this.setRuntimeState(serverId, {
          status: "ready",
          reconnectAttempts: 0,
          lastError: null,
        });
      }
    } catch (err) {
      const msg = this.redactor.redactString((err as Error)?.message ?? "reconnect failed");
      this.setRuntimeState(serverId, {
        status: "degraded",
        reconnectAttempts: attempt,
        lastError: msg,
        pid: null,
      });
      this.scheduleStdioReconnect(serverId, expectedRevision); // 失败则继续下一次退避或进入 offline
    }
  }

  private async connectInternal(server: McpStoredServer, preserveReconnectCount = false): Promise<ActiveUpstreamConnection> { // 建立并初始化单个上游连接
    const fetchRevision = server.configRevision; // 捕获本次建连对应的修订号
    const prevAttempts = preserveReconnectCount ? (this.runtimeStates.get(server.serverId)?.reconnectAttempts ?? 0) : 0;
    this.setRuntimeState(server.serverId, {
      status: "connecting",
      reconnectAttempts: prevAttempts,
    });

    const { transport, stderrChunks } = this.createTransport(server); // 创建对应协议传输器
    const client = new Client(
      { name: "paseo-control-center-hub", version: "0.1.0" },
      { capabilities: {} },
    );

    const conn: ActiveUpstreamConnection = {
      serverId: server.serverId,
      configRevision: fetchRevision,
      transportKind: server.transport,
      client,
      transport,
      pid: null,
      closedByHub: false,
    };

    try {
      await withTimeout(
        client.connect(transport),
        this.getInitTimeoutMs(),
        `MCP upstream '${server.serverId}' initialize timeout after ${this.getInitTimeoutMs()}ms`,
      ); // 带初始化超时执行 MCP handshake

      // 建连后二次核对是否已被新修订或删除淘汰，避免竞态泄漏连接
      const latestAfterConnect = this.getLiveServer(server.serverId);
      const stdioPid = transport instanceof StdioClientTransport ? transport.pid : null;
      (conn as { pid: number | null }).pid = stdioPid;

      if (this.disposed || !latestAfterConnect || !latestAfterConnect.enabled || latestAfterConnect.configRevision !== fetchRevision) {
        await this.closeConnectionHandle(conn); // 已被淘汰则立刻关闭新连并回收子进程
        throw new Error(`MCP upstream '${server.serverId}' superseded during connect (rev ${fetchRevision})`);
      }

      // 绑定下游意外断连监听并串联 SDK Protocol.connect 注册的默认 onclose（保障挂起请求即时 reject 与超时器清理）
      const prevOnClose = transport.onclose; // 保留 Protocol.connect 已挂载的默认断连处理函数
      transport.onclose = () => {
        prevOnClose?.(); // 先触发 SDK 内部 _onclose 清理挂起响应与定时器
        if (conn.closedByHub || this.disposed) return; // 主动淘汰或停服不触发重连
        if (this.connections.get(server.serverId) === conn) {
          this.connections.delete(server.serverId); // 摘除失效句柄
        }
        const stderrNote = stderrChunks.length > 0 ? ` (${stderrChunks[stderrChunks.length - 1]})` : "";
        this.setRuntimeState(server.serverId, {
          status: server.transport === "stdio" ? "degraded" : "offline",
          lastError: `MCP upstream '${server.serverId}' disconnected unexpectedly${stderrNote}`,
          pid: null,
        });
        if (server.transport === "stdio") { // stdio 崩溃触发 1s/3s/9s 有限重连
          this.scheduleStdioReconnect(server.serverId, fetchRevision);
        }
      };

      // 订阅上游主动推送的 notifications/tools/list_changed，及时按当前修订号刷新缓存
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        if (conn.closedByHub || this.disposed) return;
        try {
          await this.fetchAndCacheTools(conn); // 重新拉取并按 configRevision 核验写入
        } catch {
          // 单上游刷新失败隔离不波及其他上游
        }
      });

      this.connections.set(server.serverId, conn); // 存入单实例复用连接池
      this.setRuntimeState(server.serverId, {
        status: "ready",
        lastError: null,
        lastUsedAt: this.clock.monotonicNow(),
        pid: stdioPid,
      });
      return conn;
    } catch (err) {
      const stdioPid = transport instanceof StdioClientTransport ? transport.pid : null;
      (conn as { pid: number | null }).pid = stdioPid;
      await this.closeConnectionHandle(conn); // 建连失败立即清理句柄与子进程
      const stderrNote = stderrChunks.length > 0 ? ` | stderr: ${stderrChunks[stderrChunks.length - 1]}` : "";
      const safeErr = this.redactor.redactString(`${(err as Error)?.message ?? String(err)}${stderrNote}`);
      this.setRuntimeState(server.serverId, {
        status: "offline",
        lastError: safeErr,
        pid: null,
      });
      throw new Error(safeErr); // 向上抛脱敏异常
    }
  }

  private async fetchAndCacheTools(conn: ActiveUpstreamConnection): Promise<Tool[]> { // 从已连接上游拉取工具列表并在版本门禁下写入缓存
    const fetchRevision = conn.configRevision; // 记录抓取发起时的配置修订号
    const listed = await withTimeout(
      conn.client.listTools(),
      this.getInitTimeoutMs(),
      `MCP upstream '${conn.serverId}' tools/list timeout after ${this.getInitTimeoutMs()}ms`,
    );
    const tools = listed.tools ?? []; // 提取工具数组
    if (this.testHooks.onBeforeCacheWrite) { // 测试接缝：允许在写缓存前挂起模拟迟到回包（TC-019）
      await this.testHooks.onBeforeCacheWrite({
        serverId: conn.serverId,
        fetchRevision,
        tools,
      });
    }
    await this.commitFetchedTools(conn.serverId, fetchRevision, tools); // 严格核对 fetchRevision === live.configRevision 后落盘
    return tools;
  }

  async ensureConnectedAndSynced(
    server: McpStoredServer,
    options: { forceRefreshTools?: boolean; preserveReconnectCount?: boolean } = {},
  ): Promise<ActiveUpstreamConnection> { // 确保指定上游已按最新 configRevision 建连且同步工具元数据
    if (!server.enabled) {
      throw new Error(`MCP upstream '${server.serverId}' is disabled`);
    }
    const existing = this.connections.get(server.serverId); // 检查池中现有连接
    if (existing && existing.configRevision === server.configRevision && !existing.closedByHub) {
      this.setRuntimeState(server.serverId, { lastUsedAt: this.clock.monotonicNow() }); // 刷新活跃时间戳
      if (options.forceRefreshTools || !this.cache.getTools(server.serverId, server.configRevision).length) {
        const cached = this.cache.get(server.serverId);
        if (options.forceRefreshTools || !cached || cached.configRevision !== server.configRevision) {
          await this.fetchAndCacheTools(existing); // 补齐或强制刷新工具缓存
        }
      }
      return existing;
    }

    if (existing) { // 修订号已变化则先关闭旧连接
      this.connections.delete(server.serverId);
      await this.closeConnectionHandle(existing);
    }

    // 单上游按修订号建连 singleflight，防止同 serverId 同版本并发触发重复拉起且避免新版本误等旧版本
    const existingInFlight = this.connectInFlight.get(server.serverId);
    if (existingInFlight && existingInFlight.revision === server.configRevision) {
      return existingInFlight.promise;
    }
    const inflightPromise = (async () => {
      const conn = await this.connectInternal(server, options.preserveReconnectCount ?? false);
      try {
        await this.fetchAndCacheTools(conn); // 建连成功后立即拉取并缓存当前修订版工具元数据
      } catch (err) {
        await this.closeConnectionHandle(conn);
        if (this.connections.get(server.serverId) === conn) {
          this.connections.delete(server.serverId);
        }
        const safeMsg = this.redactor.redactString((err as Error)?.message ?? "tools/list failed");
        this.setRuntimeState(server.serverId, {
          status: "offline",
          lastError: safeMsg,
          pid: null,
        });
        throw new Error(safeMsg);
      }
      return conn;
    })();
    this.connectInFlight.set(server.serverId, { revision: server.configRevision, promise: inflightPromise });
    try {
      return await inflightPromise;
    } finally {
      if (this.connectInFlight.get(server.serverId)?.promise === inflightPromise) {
        this.connectInFlight.delete(server.serverId);
      }
    }
  }

  /**
   * 调用指定上游的单个工具：受单次 callTimeoutMs 保护，超时/崩溃严格故障隔离且零自动盲重放（03 §4.5 / TC-016）。
   */
  async callTool(server: McpStoredServer, toolName: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
    const conn = await this.ensureConnectedAndSynced(server); // 复用现有单实例或按需建连
    this.setRuntimeState(server.serverId, { lastUsedAt: this.clock.monotonicNow() }); // 刷新活跃时间防止空闲回收
    const timeoutMs = this.getCallTimeoutMs(); // 读取调用超时预算
    const controller = new AbortController(); // 用于超时后立即中止底层请求
    try {
      const result = await withTimeout(
        conn.client.callTool(
          { name: toolName, arguments: args },
          undefined,
          { signal: controller.signal, timeout: timeoutMs },
        ),
        timeoutMs,
        `MCP upstream '${server.serverId}' tool '${toolName}' timed out after ${timeoutMs}ms (no blind retry)`,
      );
      this.setRuntimeState(server.serverId, {
        status: "ready",
        lastError: null,
        lastUsedAt: this.clock.monotonicNow(),
      });
      return result as CallToolResult; // 返回上游原始结构化结果
    } catch (err) {
      controller.abort(); // 超时或异常立即中止挂起请求，绝不重放
      const safeMessage = this.redactor.redactString((err as Error)?.message ?? "MCP upstream call failed");
      const isTimeout = safeMessage.toLowerCase().includes("timed out") || safeMessage.toLowerCase().includes("timeout");
      this.setRuntimeState(server.serverId, {
        status: isTimeout ? "degraded" : "offline",
        lastError: safeMessage,
      });
      throw new Error(safeMessage); // 向上抛脱敏故障，其他上游 100% 隔离不受影响
    }
  }

  /**
   * 按 03 §4.3 立即淘汰指定 serverId 的旧连接、旧重连定时器与旧缓存（用于 upsert 替换、Magpie 覆盖、restart、delete）。
   */
  async invalidateServer(serverId: string, options: { clearCache?: boolean; resetReconnectCount?: boolean } = {}): Promise<void> {
    this.cancelReconnectTimer(serverId); // 立即停止挂起中的旧重连定时器
    this.connectInFlight.delete(serverId); // 解除旧修订版本在途建连占位防后续新版本误挂起
    const conn = this.connections.get(serverId); // 查找旧连接
    if (conn) {
      this.connections.delete(serverId); // 从连接池立即摘除
      await this.closeConnectionHandle(conn); // 立即关闭连接并终止旧 stdio 子进程
    }
    if (options.clearCache !== false) { // 默认清除该 serverId 的工具元数据缓存（不影响其他 serverId）
      await this.cache.delete(serverId);
    }
    if (options.resetReconnectCount) { // 重启或覆盖时重置故障计数
      this.runtimeStates.delete(serverId);
    } else {
      const prev = this.runtimeStates.get(serverId);
      if (prev) {
        this.runtimeStates.set(serverId, { ...prev, pid: null });
      }
    }
    this.onStateChanged?.(serverId); // 广播状态变化
  }

  /**
   * 手动重启指定上游：清理旧连接与旧缓存、清零离线计数并按最新配置重新建连同步工具列表。
   */
  async restartServer(server: McpStoredServer): Promise<void> {
    await this.invalidateServer(server.serverId, { clearCache: true, resetReconnectCount: true }); // 彻底清理旧状态
    if (!server.enabled) { // 若当前为禁用态则停在 disabled
      this.setRuntimeState(server.serverId, { status: "disabled", lastError: null, reconnectAttempts: 0, pid: null });
      return;
    }
    await this.ensureConnectedAndSynced(server, { forceRefreshTools: true, preserveReconnectCount: false }); // 建连并刷新工具列表
  }

  async syncAllEnabledServers(): Promise<void> { // 并行预热全部启用中的上游（单上游失败隔离不影响其余上游）
    const cfg = normalizeMcpStoredConfig(this.config.read<unknown>("mcp"));
    await Promise.allSettled(
      cfg.servers
        .filter((server) => server.enabled)
        .map((server) => this.ensureConnectedAndSynced(server)),
    );
  }

  async reapIdleConnections(): Promise<number> { // 回收超过 idleTimeoutMs（默认 10m）未使用的活跃连接（保留元数据缓存）
    const now = this.clock.monotonicNow();
    const idleLimit = this.getIdleTimeoutMs();
    let reaped = 0;
    for (const [serverId, conn] of [...this.connections.entries()]) {
      const state = this.runtimeStates.get(serverId);
      const lastUsed = state?.lastUsedAt ?? 0;
      if (now - lastUsed >= idleLimit) { // 达到空闲阈值关闭底层连接释放资源
        this.connections.delete(serverId);
        await this.closeConnectionHandle(conn);
        this.setRuntimeState(serverId, { pid: null });
        reaped += 1;
      }
    }
    return reaped;
  }

  getActivePid(serverId: string): number | null { // 读取指定上游当前活跃 stdio PID（供生命周期与 TC-019 断言）
    return this.connections.get(serverId)?.pid ?? null;
  }

  async dispose(): Promise<void> { // 销毁整个连接池：取消所有定时器、关闭所有连接与 stdio 子进程
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();
    const conns = [...this.connections.values()];
    this.connections.clear();
    await Promise.allSettled(conns.map((conn) => this.closeConnectionHandle(conn)));
  }
}
