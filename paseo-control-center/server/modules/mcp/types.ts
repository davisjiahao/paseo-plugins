import type { ModuleContext } from "../../core/module-context";
import { resolveMcpServerCredentials } from "./credentials";
import type { Tool } from "@modelcontextprotocol/sdk/types.js"; // 引入 MCP SDK 标准工具定义类型

// 改动原因：定义 M2 MCP Hub 内部持久化配置、运行态状态、缓存结构与可测试接缝类型；业务背景：统一 pool/cache/authorizer/http-handler/magpie-importer/rpc 之间的数据契约且不侵入 T0 shared/；影响范围：server/modules/mcp/

export type McpTransportKind = "stdio" | "http" | "sse"; // 支持的三类 MCP 上游传输协议
export type McpEndpointMode = "transparent" | "meta-tool"; // 端点工具暴露模式（透明聚合 / 元工具预算保护）
export type McpServerRuntimeStatus = "ready" | "connecting" | "degraded" | "offline" | "disabled"; // 上游连接实时运行态枚举

export const DEFAULT_REGISTERED_MCP_AGENTS = ["agy", "codex", "claude", "pi", "opencode", "hermes"] as const; // 默认注册的 6 个受管 CLI 端点名称
export const DEFAULT_MCP_INIT_TIMEOUT_MS = 15_000; // 上游初始化默认超时 15s（03 §4.5）
export const DEFAULT_MCP_CALL_TIMEOUT_MS = 60_000; // 单次工具调用默认超时 60s（03 §4.5）
export const DEFAULT_MCP_IDLE_TIMEOUT_MS = 10 * 60_000; // 上游连接空闲回收默认阈值 10m（03 §4.5）
export const DEFAULT_MCP_RECONNECT_DELAYS_MS: readonly number[] = [1_000, 3_000, 9_000]; // 上游（stdio/http/sse）断连有限重连退避序列（1s/3s/9s，共 3 次）
export const DEFAULT_MCP_HEALTH_CHECK_INTERVAL_MS = 30_000; // HTTP/SSE 已连接上游周期性轻量探活默认间隔 30s
export const DEFAULT_MCP_HEALTH_CHECK_TIMEOUT_MS = 5_000; // HTTP/SSE 单次轻量探活默认超时 5s

export interface McpStoredServer { // 存入 ConfigStore("mcp").servers 的单条非敏感 MCP 上游配置（绝不含明文凭据）
  serverId: string; // 上游唯一标识
  name: string; // 面向 UI 展示与搜索的名称
  transport: McpTransportKind; // 传输协议类型
  enabled: boolean; // 全局启停开关（指向 Magpie 3425 的导入项默认 false）
  needsCredentials?: boolean; // 持久化导入或管理保存时的待补凭据状态
  command?: string; // stdio 可执行命令
  args?: string[]; // stdio 命令行参数
  cwd?: string; // stdio 工作目录
  env?: Record<string, string>; // 仅存非敏感环境变量
  envSecretRefs?: Record<string, string>; // 敏感环境变量键到 SecretsVault SecretRef 的映射
  url?: string; // Streamable HTTP 或 SSE 上游 URL
  headers?: Record<string, string>; // 仅存非敏感自定义请求头
  headerSecretRefs?: Record<string, string>; // 敏感请求头键到 SecretsVault SecretRef 的映射
  configRevision: number; // 每次配置修改/覆盖/重启/删除单调递增版本号（用于旧连接与迟到缓存淘汰）
  dependsOnMagpie: boolean; // 是否指向本机 Magpie 3425（由 isMagpieUrl 判定）
  source?: "manual" | "magpie"; // 配置来源标注
}

export interface McpEndpointServerPolicy { // 单端点对单个上游服务的细粒度授权策略
  enabled: boolean; // 该上游是否在当前端点分配并启用
  disabledTools: string[]; // 该上游在当前端点被禁用的原始工具名清单
}

export interface McpStoredEndpoint { // 存入 ConfigStore("mcp").endpoints[agentId] 的按端点隔离配置
  agentId: string; // 受管 Agent 端点名（如 agy、codex）
  mode: McpEndpointMode; // 暴露模式（agy 默认 meta-tool，其余默认 transparent）
  servers: Record<string, McpEndpointServerPolicy>; // 按 serverId 索引的端点级授权策略
}

export interface McpStoredConfig { // ConfigStore "mcp" 分区完整持久化结构
  servers: McpStoredServer[]; // 上游服务清单（同时供 T0 ConfigStore.getEnabledMcpUpstreams 读取）
  endpoints: Record<string, McpStoredEndpoint>; // 已注册端点策略映射（未注册 agentId 一律 HTTP 404）
  serverRevisions?: Record<string, number>; // 按 serverId 跨删除持久化的单调最高代数表（防止删除后同名重建撞旧 fetchRevision，修复 S09）
}

export interface McpCachedServerEntry { // mcp-cache.json 单上游缓存记录（零秘钥）
  serverId: string; // 上游 ID
  configRevision: number; // 抓取该工具列表时对应的配置修订号
  updatedAt: string; // 最近刷新 ISO 时间戳
  tools: Tool[]; // 原始 MCP Tool 元数据数组
}

export interface McpCacheDocument { // mcp-cache.json 顶层持久化文档
  version: 1; // 缓存格式版本 1
  servers: Record<string, McpCachedServerEntry>; // 按 serverId 索引的工具元数据缓存
}

export interface McpServerRuntimeSnapshot { // 上游连接池内存运行态快照（供 RPC 与 UI 展示）
  status: McpServerRuntimeStatus; // 当前运行态（严格保持 McpServerViewSchema 5 态兼容）
  readonly lazyStandby?: boolean; // 冷启动尚未尝试建连且无缓存时的待连接标记（向后兼容）
  lastError: string | null; // 经 Redactor 脱敏后的最近错误摘要
  reconnectAttempts: number; // 当前连续失败重连次数
  reconnecting?: boolean; // 内部退避重连进行中标记（对外仍以 5 态 degraded/connecting 展示）
  lastUsedAt: number; // 最近一次业务活跃的单调时间戳（周期探活不得刷新此值）
  pid: number | null; // 若为 stdio 上游且进程存活则记录 PID
}

export interface ResolvedAllowedTool { // 经 EndpointAuthorizer 授权通过的聚合工具条目
  serverId: string; // 来源上游 ID
  serverName: string; // 来源上游名称
  toolName: string; // 上游原始工具名
  qualifiedName: string; // 聚合后的全局唯一名称 <serverId>__<toolName>
  tool: Tool; // 原始 MCP Tool 定义（保留 description 与 inputSchema）
}

export interface McpHubTestHooks { // 仅供测试注入的可控超时、探活与迟到回包观测接缝（生产默认全未设置）
  initTimeoutMs?: number; // 覆盖上游初始化超时
  callTimeoutMs?: number; // 覆盖单次工具调用超时（如 TC-016 注入 80ms）
  idleTimeoutMs?: number; // 覆盖空闲回收阈值
  reconnectDelaysMs?: readonly number[]; // 覆盖 stdio/http/sse 重连退避毫秒数组（供确定性测试验证 3 次重连与离线）
  healthCheckIntervalMs?: number; // 覆盖 HTTP/SSE 周期探活间隔毫秒数（<=0 时禁用）
  healthCheckTimeoutMs?: number; // 覆盖 HTTP/SSE 单次探活超时毫秒数
  onReconnectScheduled?: (info: { serverId: string; attempt: number; delayMs: number }) => void; // 观测重连调度退避序列
  onHealthCheckResult?: (info: { serverId: string; ok: boolean; error?: string }) => void; // 观测周期探活结果
  onBeforeCacheWrite?: (info: { serverId: string; fetchRevision: number; tools: Tool[] }) => Promise<void> | void; // 迟到工具列表门闩钩子（TC-019）
}

export function createDefaultEndpoints(): Record<string, McpStoredEndpoint> { // 构造 6 个受管 CLI 默认端点配置（agy 默认开启 meta-tool 预算保护）
  const endpoints: Record<string, McpStoredEndpoint> = {}; // 初始化端点映射
  for (const agentId of DEFAULT_REGISTERED_MCP_AGENTS) { // 按固定顺序初始化 6 个受管端点
    endpoints[agentId] = {
      agentId,
      mode: agentId === "agy" ? "meta-tool" : "transparent", // AGY 默认启用 Meta-Tool Mode 保护 ~20KB 预算
      servers: {}, // 初始无上游策略
    };
  }
  return endpoints; // 返回默认端点映射
}

export function normalizeMcpStoredConfig(raw: unknown): McpStoredConfig { // 将 ConfigStore 读出的 mcp 分区规整为强类型结构（兼容空默认态）
  const defaults = createDefaultEndpoints(); // 准备默认 6 端点兜底
  if (!raw || typeof raw !== "object") { // 非对象时返回空默认配置
    return { servers: [], endpoints: defaults };
  }
  const obj = raw as Record<string, unknown>; // 窄化为键值记录
  const rawServers = Array.isArray(obj.servers) ? obj.servers : []; // 提取上游数组
  const servers: McpStoredServer[] = []; // 收集规整后的上游列表
  for (const item of rawServers) { // 逐项规整上游配置
    if (!item || typeof item !== "object") continue; // 跳过非法项
    const rec = item as Record<string, unknown>; // 窄化单条配置
    const serverId = typeof rec.serverId === "string" ? rec.serverId.trim() : ""; // 读取唯一 ID
    const transport = rec.transport; // 读取传输协议
    if (!serverId || (transport !== "stdio" && transport !== "http" && transport !== "sse")) continue; // 过滤不合规项
    servers.push({
      serverId,
      name: typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : serverId, // 缺失名称回退 serverId
      transport,
      ...(rec.needsCredentials === true ? { needsCredentials: true } : {}), // 兼容旧记录并保留导入标记
      enabled: rec.enabled === true, // 严格布尔化启停态
      ...(typeof rec.command === "string" ? { command: rec.command } : {}),
      ...(Array.isArray(rec.args) ? { args: rec.args.filter((v): v is string => typeof v === "string") } : {}),
      ...(typeof rec.cwd === "string" ? { cwd: rec.cwd } : {}),
      ...(rec.env && typeof rec.env === "object" ? { env: { ...(rec.env as Record<string, string>) } } : {}),
      ...(rec.envSecretRefs && typeof rec.envSecretRefs === "object"
        ? { envSecretRefs: { ...(rec.envSecretRefs as Record<string, string>) } }
        : {}),
      ...(typeof rec.url === "string" ? { url: rec.url } : {}),
      ...(rec.headers && typeof rec.headers === "object" ? { headers: { ...(rec.headers as Record<string, string>) } } : {}),
      ...(rec.headerSecretRefs && typeof rec.headerSecretRefs === "object"
        ? { headerSecretRefs: { ...(rec.headerSecretRefs as Record<string, string>) } }
        : {}),
      configRevision:
        typeof rec.configRevision === "number" && Number.isInteger(rec.configRevision) && rec.configRevision >= 0
          ? rec.configRevision
          : 1, // 修订号默认 1
      dependsOnMagpie: rec.dependsOnMagpie === true, // 严格布尔化 Magpie 依赖标记
      ...(rec.source === "manual" || rec.source === "magpie" ? { source: rec.source } : {}),
    });
  }

  const endpoints: Record<string, McpStoredEndpoint> = { ...defaults }; // 以 6 个默认端点打底
  if (obj.endpoints && typeof obj.endpoints === "object" && !Array.isArray(obj.endpoints)) { // 合并已持久化的端点配置
    for (const [key, value] of Object.entries(obj.endpoints as Record<string, unknown>)) { // 遍历持久化端点
      if (!value || typeof value !== "object") continue; // 跳过非法端点
      const ep = value as Record<string, unknown>; // 窄化端点对象
      const agentId = typeof ep.agentId === "string" && ep.agentId.trim() ? ep.agentId.trim() : key; // 解析 agentId
      const mode: McpEndpointMode = ep.mode === "meta-tool" ? "meta-tool" : ep.mode === "transparent" ? "transparent" : agentId === "agy" ? "meta-tool" : "transparent"; // 解析暴露模式
      const rawPolicies = ep.servers && typeof ep.servers === "object" ? (ep.servers as Record<string, unknown>) : {}; // 提取策略映射
      const serverPolicies: Record<string, McpEndpointServerPolicy> = {}; // 规整策略表
      for (const [sid, pol] of Object.entries(rawPolicies)) { // 遍历单上游策略
        if (!pol || typeof pol !== "object") continue; // 跳过非法策略
        const p = pol as Record<string, unknown>; // 窄化策略对象
        serverPolicies[sid] = {
          enabled: p.enabled === true, // 严格布尔化
          disabledTools: Array.isArray(p.disabledTools)
            ? p.disabledTools.filter((t): t is string => typeof t === "string")
            : [], // 规整禁用工具名列表
        };
      }
      endpoints[agentId] = { agentId, mode, servers: serverPolicies }; // 覆盖或登记该端点
    }
  }

  const serverRevisions: Record<string, number> = {}; // 规整跨删除单调代数高水位映射（修复 S09）
  if (obj.serverRevisions && typeof obj.serverRevisions === "object" && !Array.isArray(obj.serverRevisions)) {
    for (const [sid, rev] of Object.entries(obj.serverRevisions as Record<string, unknown>)) {
      if (sid.trim() && typeof rev === "number" && Number.isInteger(rev) && rev >= 0) {
        serverRevisions[sid.trim()] = rev; // 保留历史最高代数
      }
    }
  }
  for (const s of servers) { // 确保高水位不低于现存上游记录的 configRevision
    const cur = serverRevisions[s.serverId] ?? 0;
    if (s.configRevision > cur) {
      serverRevisions[s.serverId] = s.configRevision;
    }
  }

  return { servers, endpoints, serverRevisions }; // 返回完整规整后的配置对象
}

// 配置预览、落盘和 HTTP 路由共用同一套显式授权。未分配的服务默认不可见。
export function hermesMcpServers(
  cfg: McpStoredConfig,
  { secrets, paths }: Pick<ModuleContext, "secrets" | "paths">,
  requestedId?: string,
) {
  const endpoint = cfg.endpoints.hermes;
  return cfg.servers.flatMap((server) => {
    const { serverId, enabled, configRevision } = server;
    if (requestedId !== undefined && requestedId !== serverId) return [];
    const policy = endpoint?.servers[serverId];
    if (!enabled || !policy?.enabled || serverId === "." || serverId === "..") return [];
    // 持久标记只反映上次保存，与 mcp.list 一样实时检查已授权服务，不将凭据值写入指纹。
    if (resolveMcpServerCredentials(server, secrets, paths.getEnv()).missing.length) return [];
    return [{ serverId, configRevision, mode: endpoint.mode, disabledTools: [...policy.disabledTools].sort() }];
  });
}

export function allocateNextServerRevision(cfg: McpStoredConfig, serverId: string): number { // 为指定 serverId 分配跨删除严格单调递增的新 configRevision（修复 S09）
  const liveRev = cfg.servers.find((s) => s.serverId === serverId)?.configRevision ?? 0; // 当前活跃记录代数
  const historyRev = cfg.serverRevisions?.[serverId] ?? 0; // 跨删除持久化的历史高水位代数
  const nextRev = Math.max(liveRev, historyRev) + 1; // 严格递增 1，杜绝同名重建撞旧 fetchRevision
  cfg.serverRevisions = {
    ...(cfg.serverRevisions ?? {}),
    [serverId]: nextRev,
  }; // 回写持久化高水位
  return nextRev; // 返回新分配的单调代数
}

export function buildQualifiedToolName(serverId: string, toolName: string): string { // 统一构造 <serverId>__<toolName> 聚合工具名
  return `${serverId}__${toolName}`; // 与 Magpie 及工单约定保持一致
}

export function parseQualifiedToolName(qualifiedName: string): { serverId: string; toolName: string } | null { // 拆分 <serverId>__<toolName>（首个双下划线作为分隔符）
  const sepIdx = qualifiedName.indexOf("__"); // 定位首个双下划线分隔点
  if (sepIdx <= 0 || sepIdx + 2 >= qualifiedName.length) return null; // 缺少 serverId 或 toolName 均无效
  return {
    serverId: qualifiedName.slice(0, sepIdx), // 提取上游 ID
    toolName: qualifiedName.slice(sepIdx + 2), // 提取上游原始工具名（保留工具名内部可能包含的下划线）
  };
}
