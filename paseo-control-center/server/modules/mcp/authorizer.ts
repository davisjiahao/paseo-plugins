import type { Tool } from "@modelcontextprotocol/sdk/types.js"; // 引入 MCP SDK 标准 Tool 定义
import { evaluateMcpBudget, type McpBudgetSummary } from "../../../shared/budget"; // 引入 T0 冻结的 UTF-8 字节预算计算纯函数
import type { ModuleContext } from "../../core/module-context";
import type { McpMetadataCache } from "./cache"; // 引入工具元数据热缓存
import { META_TOOL_DEFINITIONS } from "./meta-tools"; // 引入 Meta-Tool Mode 固定 2 个元工具定义
import {
  buildQualifiedToolName,
  hermesMcpServers,
  normalizeMcpStoredConfig,
  parseQualifiedToolName,
  type McpStoredConfig,
  type McpStoredEndpoint,
  type McpStoredServer,
  type ResolvedAllowedTool,
} from "./types"; // 引入内部存储与授权类型

// 改动原因：实现统一按端点授权器 EndpointAuthorizer；业务背景：无论 Transparent 直接 tools/call 还是 Meta-Tool find_tools/call_tool/tools/list，均经过同一实时授权边界，未注册端点 404，已禁工具直接返回 TOOL_NOT_AUTHORIZED 且上游调用严格为 0（03 §4.3 / TC-018）；影响范围：server/modules/mcp/

export class McpAuthorizationError extends Error { // 统一授权拒绝异常（携带结构化错误码与关联元数据）
  readonly code: "TOOL_NOT_AUTHORIZED" | "ENDPOINT_NOT_FOUND"; // 结构化错误码
  readonly agentId: string; // 目标端点 ID
  readonly qualifiedName?: string; // 被拒的聚合工具名

  constructor(code: "TOOL_NOT_AUTHORIZED" | "ENDPOINT_NOT_FOUND", message: string, agentId: string, qualifiedName?: string) {
    super(message); // 传递可读错误消息
    this.name = "McpAuthorizationError"; // 标记错误名
    this.code = code; // 保存结构化错误码
    this.agentId = agentId; // 记录端点 ID
    this.qualifiedName = qualifiedName; // 记录工具名
  }
}

export class EndpointAuthorizer { // 按端点实时授权与预算评估器（全程 0 磁盘 I/O）
  constructor(
    private readonly ctx: Pick<ModuleContext, "config" | "secrets" | "paths">,
    private readonly cache: McpMetadataCache,
  ) {}

  readConfig(): McpStoredConfig { // 从内存热缓存读取并规整当前 MCP 配置（0 磁盘 I/O）
    return normalizeMcpStoredConfig(this.ctx.config.read<unknown>("mcp")); // 返回强类型配置快照
  }

  isRegisteredAgent(agentId: string): boolean { // 校验 :agent 是否为已注册端点（未注册一律返回 HTTP 404）
    if (!agentId || agentId.includes("/")) return false; // 拒绝空串或含路径分隔符的非法标识
    const cfg = this.readConfig(); // 读内存配置
    return Object.prototype.hasOwnProperty.call(cfg.endpoints, agentId); // 严格查表（禁隐式放行未知端点）
  }

  getEndpoint(agentId: string, cfg = this.readConfig()): McpStoredEndpoint | null {
    // 服务作用域与会话绑定。列表、发现和调用始终只拿到这一条实时策略。
    if (agentId.startsWith("hermes/")) {
      const id = agentId.slice("hermes/".length);
      if (!hermesMcpServers(cfg, this.ctx, id).length) return null;
      const endpoint = cfg.endpoints.hermes;
      return { ...endpoint, agentId, servers: { [id]: endpoint.servers[id] } };
    }
    return Object.prototype.hasOwnProperty.call(cfg.endpoints, agentId) ? cfg.endpoints[agentId] : null; // 不存在返回 null
  }

  getServer(serverId: string): McpStoredServer | null { // 按 serverId 查找上游配置
    const cfg = this.readConfig(); // 读内存配置
    return cfg.servers.find((s) => s.serverId === serverId) ?? null; // 未找到返回 null
  }

  /**
   * 实时解析指定端点当前允许访问的全部聚合工具（严格过滤已禁用上游、未分配上游与细粒度 disabledTools）。
   */
  resolveAllowed(agentId: string): ResolvedAllowedTool[] { // 供 tools/list、find_tools、call_tool 共用
    const cfg = this.readConfig(); // 读内存最新配置
    const endpoint = this.getEndpoint(agentId, cfg); // 查端点
    if (!endpoint) return []; // 未注册端点零工具

    const allowed: ResolvedAllowedTool[] = []; // 收集全部授权通过的工具
    for (const server of cfg.servers) { // 按配置顺序遍历全部上游
      if (!server.enabled) continue; // 全局停用的上游绝不暴露（含默认禁用的 Magpie 3425 项）
      const policy = endpoint.servers[server.serverId]; // 查询该端点对该上游的分配策略
      if (!policy || !policy.enabled) continue; // 未分配或在该端点停用的上游绝不暴露

      const disabledSet = new Set(policy.disabledTools); // 构造细粒度禁用工具集合
      const cachedTools = this.cache.getTools(server.serverId, server.configRevision); // 仅读取匹配当前 configRevision 的有效缓存工具
      for (const tool of cachedTools) { // 逐工具执行细粒度过滤
        if (disabledSet.has(tool.name)) continue; // 已禁用工具立即跳过
        allowed.push({
          serverId: server.serverId,
          serverName: server.name,
          toolName: tool.name,
          qualifiedName: buildQualifiedToolName(server.serverId, tool.name),
          tool,
        }); // 加入授权列表
      }
    }
    return allowed; // 返回完整已授权工具列表
  }

  /**
   * 在调用任何上游前强制执行实时鉴权：只要端点不存在、上游未分配/已停用或工具在 disabledTools 中，立即抛 TOOL_NOT_AUTHORIZED（确保上游调用次数 = 0）。
   */
  assertToolAllowed(agentId: string, qualifiedName: string): { server: McpStoredServer; toolName: string; qualifiedName: string } {
    const cfg = this.readConfig(); // 读内存最新配置（确保同一已初始化会话内策略变更立即生效）
    const endpoint = this.getEndpoint(agentId, cfg); // 查端点
    if (!endpoint) { // 未注册端点硬拒
      throw new McpAuthorizationError("ENDPOINT_NOT_FOUND", `Endpoint '${agentId}' is not registered`, agentId, qualifiedName);
    }

    const parsed = parseQualifiedToolName(qualifiedName); // 解析 <serverId>__<toolName>
    if (!parsed) { // 格式不合法拒绝放行
      throw new McpAuthorizationError(
        "TOOL_NOT_AUTHORIZED",
        `TOOL_NOT_AUTHORIZED: invalid qualified tool name '${qualifiedName}' for endpoint '${agentId}'`,
        agentId,
        qualifiedName,
      );
    }

    const server = cfg.servers.find((s) => s.serverId === parsed.serverId); // 查找上游配置
    if (!server || !server.enabled) { // 上游不存在或全局已停用 -> 拒绝
      throw new McpAuthorizationError(
        "TOOL_NOT_AUTHORIZED",
        `TOOL_NOT_AUTHORIZED: server '${parsed.serverId}' is unavailable or disabled on endpoint '${agentId}'`,
        agentId,
        qualifiedName,
      );
    }

    const policy = endpoint.servers[server.serverId]; // 查找端点级策略
    if (!policy || !policy.enabled) { // 上游未分配给该端点或在该端点停用 -> 拒绝
      throw new McpAuthorizationError(
        "TOOL_NOT_AUTHORIZED",
        `TOOL_NOT_AUTHORIZED: server '${server.serverId}' is not assigned to endpoint '${agentId}'`,
        agentId,
        qualifiedName,
      );
    }

    if (policy.disabledTools.includes(parsed.toolName)) { // 细粒度禁用列表命中 -> 拒绝
      throw new McpAuthorizationError(
        "TOOL_NOT_AUTHORIZED",
        `TOOL_NOT_AUTHORIZED: tool '${qualifiedName}' is disabled on endpoint '${agentId}'`,
        agentId,
        qualifiedName,
      );
    }

    const cachedEntry = this.cache.get(server.serverId); // 若已有当前版本元数据缓存，核验工具是否确实存在（防止调用已下线旧工具）
    if (cachedEntry && cachedEntry.configRevision === server.configRevision) {
      const exists = cachedEntry.tools.some((t) => t.name === parsed.toolName); // 核验目标工具存在于当前版本列表
      if (!exists) { // 旧版本已淘汰或未知工具名 -> 拒绝
        throw new McpAuthorizationError(
          "TOOL_NOT_AUTHORIZED",
          `TOOL_NOT_AUTHORIZED: tool '${qualifiedName}' is not exposed by server '${server.serverId}'`,
          agentId,
          qualifiedName,
        );
      }
    }

    return { server, toolName: parsed.toolName, qualifiedName }; // 鉴权通过，返回目标上游配置与原始工具名
  }

  /**
   * 按端点当前模式生成实际对外暴露的 MCP `tools` 数组（与真实 JSON-RPC tools/list 线响应逐字段一致）。
   */
  buildExposedTools(agentId: string): Tool[] { // 供协议层 tools/list 与管理面预算评估共用，保证逐字节一致（TC-018）
    const endpoint = this.getEndpoint(agentId); // 读取端点配置
    if (!endpoint) return []; // 未注册端点空列表
    if (endpoint.mode === "meta-tool") { // Meta-Tool Mode 仅暴露固定 2 个精简元工具
      return META_TOOL_DEFINITIONS.map((tool) => structuredClone(tool)); // 返回深拷贝防调用方修改常量
    }
    // Transparent Proxy Mode：直接暴露该端点允许的全部底层工具（重命名为 <serverId>__<toolName>）
    return this.resolveAllowed(agentId).map((item) => ({
      ...item.tool,
      name: item.qualifiedName, // 使用全局唯一聚合名避免多上游重名冲突
    }));
  }

  /**
   * 计算指定端点当前暴露工具集的精确 UTF-8 字节预算摘要（与协议层 Buffer.byteLength(JSON.stringify(tools), 'utf8') 逐字节等价）。
   */
  evaluateEndpointBudget(agentId: string): McpBudgetSummary { // 供 pcc.mcp.list、set_endpoint_mode、set_tool_policy 统一返回
    const endpoint = this.getEndpoint(agentId); // 读取端点配置
    const mode = endpoint?.mode ?? "transparent"; // 兜底模式
    const exposedTools = this.buildExposedTools(agentId); // 构建完全一致的暴露工具数组
    return evaluateMcpBudget(exposedTools, mode); // 复用 T0 冻结预算公式
  }
}
