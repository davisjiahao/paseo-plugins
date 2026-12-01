import { isMagpieUrl } from "../../../shared/magpie-detect"; // 引入 Magpie 3425 URL 检测纯函数
import {
  mcpDeleteServerRpc,
  mcpImportMagpieApplyRpc,
  mcpImportMagpiePreviewRpc,
  mcpListRpc,
  mcpRestartServerRpc,
  mcpSetEndpointModeRpc,
  mcpSetServerEnabledRpc,
  mcpSetToolPolicyRpc,
  mcpUpsertServerRpc,
} from "../../../shared/rpc"; // 引入全部 MCP 管理面 RPC 契约（含仅切换启停的 set_server_enabled，修复 S01）
import type { ModuleContext } from "../../core/module-context"; // 引入 T0 冻结模块上下文
import type { EndpointAuthorizer } from "./authorizer"; // 引入端点授权与预算评估器
import type { McpMetadataCache } from "./cache"; // 引入元数据缓存
import type { McpHttpHub } from "./http-handler"; // 引入本地 MCP HTTP Hub
import { buildMcpSecretRef, isSensitiveKeyValue, type MagpieImporter } from "./magpie-importer"; // 引入 Magpie 只读导入器与敏感项拆分函数
import type { UpstreamPool } from "./pool"; // 引入共享上游连接池
import {
  allocateNextServerRevision,
  DEFAULT_REGISTERED_MCP_AGENTS,
  normalizeMcpStoredConfig,
  type McpStoredServer,
} from "./types"; // 引入内部配置规整、单调代数分配与常量

// 改动原因：注册并实现 8 条 pcc.mcp.* 管理面 RPC；业务背景：串联配置写盘、Vault 凭据隔离、configRevision 淘汰、活跃会话通知与 Magpie 只读导入（CONTRACT-002/004/007 / TC-016..020）；影响范围：server/modules/mcp/

export interface McpRpcDeps { // MCP RPC 处理器所需内部协作组件
  ctx: ModuleContext; // T0 冻结模块上下文
  cache: McpMetadataCache; // 工具元数据缓存
  authorizer: EndpointAuthorizer; // 统一按端点授权器
  pool: UpstreamPool; // 共享上游连接池
  hub: McpHttpHub; // HTTP/SSE MCP Hub
  importer: MagpieImporter; // Magpie 24 MCP 只读导入器
}

export function registerMcpRpcHandlers(deps: McpRpcDeps): void { // 向 Paseo Plugin Server 注册全部 8 条 pcc.mcp.* RPC
  const { ctx, cache, authorizer, pool, hub, importer } = deps;

  // 1. pcc.mcp.list：只读返回全部脱敏上游视图与各端点预算策略（0 写盘）
  ctx.server.handle(mcpListRpc, async () => {
    const cfg = normalizeMcpStoredConfig(ctx.config.read<unknown>("mcp")); // 纯内存热读取
    const servers = cfg.servers.map((server) => {
      const runtime = pool.getRuntimeState(server.serverId, server.enabled); // 读取连接池实时状态
      const tools = cache.getTools(server.serverId, server.configRevision); // 读取当前修订号工具数
      return {
        serverId: server.serverId,
        name: server.name,
        transport: server.transport,
        enabled: server.enabled,
        ...(server.url !== undefined ? { url: server.url } : {}),
        ...(server.command !== undefined ? { command: server.command } : {}),
        status: runtime.status,
        configRevision: server.configRevision,
        toolCount: tools.length,
        dependsOnMagpie: server.dependsOnMagpie || isMagpieUrl(server.url),
        lastError: runtime.lastError ? ctx.redactor.redactString(runtime.lastError) : null,
      };
    });

    const endpoints = Object.values(cfg.endpoints).map((ep) => {
      const budget = authorizer.evaluateEndpointBudget(ep.agentId); // 计算精确 UTF-8 字节预算（与协议层同源）
      const serverPolicies = cfg.servers.map((server) => {
        const pol = ep.servers[server.serverId]; // 列出该端点对每个上游的显式分配策略
        return {
          serverId: server.serverId,
          enabled: pol?.enabled === true,
          disabledTools: pol ? [...pol.disabledTools] : [],
        };
      });
      return {
        agentId: ep.agentId,
        mode: ep.mode,
        toolCount: budget.toolCount,
        utf8Bytes: budget.utf8Bytes,
        overBudget: budget.overBudget,
        serverPolicies,
      };
    });

    return { ok: true as const, servers, endpoints };
  });

  // 2. pcc.mcp.upsert_server：新增或替换上游（递增 configRevision、隔离敏感 env/header 入 Vault、淘汰旧连接与缓存并推送 list_changed）
  ctx.server.handle(mcpUpsertServerRpc, async (input) => {
    // 校验传输必填参数
    if (input.transport === "stdio" && (!input.command || !input.command.trim())) {
      return { ok: false as const, code: "INVALID_SERVER_CONFIG", message: "stdio 上游必须提供 command" };
    }
    if ((input.transport === "http" || input.transport === "sse") && (!input.url || !input.url.trim())) {
      return { ok: false as const, code: "INVALID_SERVER_CONFIG", message: `${input.transport} 上游必须提供有效 url` };
    }
    if (input.url) {
      try {
        const parsed = new URL(input.url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return { ok: false as const, code: "INVALID_SERVER_CONFIG", message: "URL 协议必须为 http 或 https" };
        }
      } catch {
        return { ok: false as const, code: "INVALID_SERVER_CONFIG", message: "URL 格式不合法" };
      }
    }

    // 拆分敏感 env 与 headers 存入 0600 SecretsVault，绝不将明文写入 config.json
    let plainEnv: Record<string, string> | undefined;
    let envSecretRefs: Record<string, string> | undefined;
    if (input.env) {
      for (const [k, v] of Object.entries(input.env)) {
        if (isSensitiveKeyValue(k, v)) {
          const ref = buildMcpSecretRef(input.serverId, "env", k);
          await ctx.secrets.set(ref, "mcp_secret", v);
          envSecretRefs = envSecretRefs ?? {};
          envSecretRefs[k] = ref;
        } else {
          plainEnv = plainEnv ?? {};
          plainEnv[k] = v;
        }
      }
    }

    let plainHeaders: Record<string, string> | undefined;
    let headerSecretRefs: Record<string, string> | undefined;
    if (input.headers) {
      for (const [k, v] of Object.entries(input.headers)) {
        if (isSensitiveKeyValue(k, v)) {
          const ref = buildMcpSecretRef(input.serverId, "header", k);
          await ctx.secrets.set(ref, "mcp_secret", v);
          headerSecretRefs = headerSecretRefs ?? {};
          headerSecretRefs[k] = ref;
        } else {
          plainHeaders = plainHeaders ?? {};
          plainHeaders[k] = v;
        }
      }
    }

    let nextRevision = 1; // 记录更新后的新修订号
    let savedServer: McpStoredServer | null = null;
    await ctx.config.update<unknown>("mcp", (prevRaw) => {
      const next = normalizeMcpStoredConfig(prevRaw);
      const existingIdx = next.servers.findIndex((s) => s.serverId === input.serverId);
      const isNew = existingIdx < 0;
      const prevServer = existingIdx >= 0 ? next.servers[existingIdx] : undefined;
      nextRevision = allocateNextServerRevision(next, input.serverId); // 跨删除单调递增 configRevision，防同名重建撞旧 fetchRevision（修复 S09）

      savedServer = {
        serverId: input.serverId,
        name: input.name,
        transport: input.transport,
        enabled: input.enabled,
        ...(input.command !== undefined ? { command: input.command } : {}),
        ...(input.args !== undefined ? { args: [...input.args] } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(plainEnv ? { env: plainEnv } : {}),
        ...(envSecretRefs ? { envSecretRefs } : {}),
        ...(input.url !== undefined ? { url: input.url } : {}),
        ...(plainHeaders ? { headers: plainHeaders } : {}),
        ...(headerSecretRefs ? { headerSecretRefs } : {}),
        configRevision: nextRevision,
        dependsOnMagpie: isMagpieUrl(input.url),
        source: prevServer?.source ?? "manual",
      };

      if (existingIdx >= 0) {
        next.servers[existingIdx] = savedServer; // 原地替换
      } else {
        next.servers.push(savedServer); // 新增上游
      }

      // 全新手动上游默认分配给 5 个已注册端点；更新既有上游时保留原有各端点策略不破坏权限隔离
      if (isNew) {
        for (const agentId of DEFAULT_REGISTERED_MCP_AGENTS) {
          const ep = next.endpoints[agentId];
          if (ep && !ep.servers[input.serverId]) {
            ep.servers[input.serverId] = { enabled: true, disabledTools: [] };
          }
        }
      }
      return next;
    });

    // 严格按 03 §4.3 立刻淘汰旧连接与旧缓存并通知活跃会话
    await pool.invalidateServer(input.serverId, { clearCache: true, resetReconnectCount: true });
    if (savedServer && (savedServer as McpStoredServer).enabled) { // 若启用则异步/即时尝试刷新工具列表（单上游失败不阻断管理面保存）
      await pool.ensureConnectedAndSynced(savedServer as McpStoredServer, { forceRefreshTools: true }).catch(() => undefined);
    }
    await hub.notifyToolsListChanged(); // 向活跃客户端下发 notifications/tools/list_changed
    ctx.emitEvent("mcp_changed", `upsert_server:${input.serverId}:rev=${nextRevision}`);

    return { ok: true as const, serverId: input.serverId, configRevision: nextRevision };
  });

  // 2b. pcc.mcp.set_server_enabled：仅修改单个上游全局 enabled 状态，完整保留 args/cwd/env/headers/Vault 引用并单调递增 configRevision（修复 S01/S09）
  ctx.server.handle(mcpSetServerEnabledRpc, async (input) => {
    let nextRevision = 0; // 更新后的单调修订号
    let updatedServer: McpStoredServer | null = null; // 保留原字段后的最新配置对象
    await ctx.config.update<unknown>("mcp", (prevRaw) => {
      const next = normalizeMcpStoredConfig(prevRaw);
      const idx = next.servers.findIndex((s) => s.serverId === input.serverId);
      if (idx < 0) return next; // 未找到时不修改配置
      nextRevision = allocateNextServerRevision(next, input.serverId); // 严格单调递增代数
      updatedServer = {
        ...next.servers[idx]!, // 100% 保留原有 args/cwd/env/envSecretRefs/headers/headerSecretRefs/source 等全部字段
        enabled: input.enabled,
        configRevision: nextRevision,
      };
      next.servers[idx] = updatedServer;
      return next;
    });

    if (!updatedServer) { // 未找到目标上游返回结构化错误
      return { ok: false as const, code: "SERVER_NOT_FOUND", message: `未找到 MCP 上游 '${input.serverId}'` };
    }

    await pool.invalidateServer(input.serverId, { clearCache: true, resetReconnectCount: true }); // 停用或重新启用均先淘汰旧连接、旧进程树与旧缓存
    if ((updatedServer as McpStoredServer).enabled) { // 重新启用后立即有界拉取新版本工具列表
      await pool.ensureConnectedAndSynced(updatedServer as McpStoredServer, { forceRefreshTools: true }).catch(() => undefined);
    }
    await hub.notifyToolsListChanged(); // 通知活跃下游客户端同步最新工具列表
    ctx.emitEvent("mcp_changed", `set_server_enabled:${input.serverId}:${input.enabled ? "on" : "off"}:rev=${nextRevision}`);

    return {
      ok: true as const,
      serverId: input.serverId,
      enabled: input.enabled,
      configRevision: nextRevision,
    };
  });

  // 3. pcc.mcp.delete_server：删除上游（跨删除持久化递增代数、立刻关闭旧连接、清缓存、清理对应 Vault 凭据并推送 list_changed，修复 S09）
  ctx.server.handle(mcpDeleteServerRpc, async (input) => {
    const current = normalizeMcpStoredConfig(ctx.config.read<unknown>("mcp"));
    const target = current.servers.find((s) => s.serverId === input.serverId);
    if (!target) {
      return { ok: false as const, code: "SERVER_NOT_FOUND", message: `未找到 MCP 上游 '${input.serverId}'` };
    }
    let deletedRevision = target.configRevision + 1; // 递增修订号并持久化跨删除高水位

    await ctx.config.update<unknown>("mcp", (prevRaw) => {
      const next = normalizeMcpStoredConfig(prevRaw);
      deletedRevision = allocateNextServerRevision(next, input.serverId); // 持久化跨删除代数高水位，确保后续同名重建 revision 严格更高（修复 S09）
      next.servers = next.servers.filter((s) => s.serverId !== input.serverId);
      for (const ep of Object.values(next.endpoints)) {
        delete ep.servers[input.serverId]; // 同步移除各端点下残留策略
      }
      return next;
    });

    // 清理该上游绑定的全部 Vault 凭据键
    const secretRefs = [
      ...Object.values(target.envSecretRefs ?? {}),
      ...Object.values(target.headerSecretRefs ?? {}),
    ];
    for (const ref of secretRefs) {
      await ctx.secrets.delete(ref).catch(() => undefined);
    }

    await pool.invalidateServer(input.serverId, { clearCache: true, resetReconnectCount: true }); // 立刻关闭旧连接/终止子进程并清缓存
    await hub.notifyToolsListChanged(); // 通知活跃会话工具已移除
    ctx.emitEvent("mcp_changed", `delete_server:${input.serverId}:rev=${deletedRevision}`);

    return { ok: true as const, serverId: input.serverId, configRevision: deletedRevision };
  });

  // 4. pcc.mcp.restart_server：递增 configRevision、立刻关闭旧连接与缓存、重新建连并推送 list_changed
  ctx.server.handle(mcpRestartServerRpc, async (input) => {
    const current = normalizeMcpStoredConfig(ctx.config.read<unknown>("mcp"));
    const existing = current.servers.find((s) => s.serverId === input.serverId);
    if (!existing) {
      return { ok: false as const, code: "SERVER_NOT_FOUND", message: `未找到 MCP 上游 '${input.serverId}'` };
    }

    let nextRevision = existing.configRevision + 1;
    let updatedServer: McpStoredServer | null = null;
    await ctx.config.update<unknown>("mcp", (prevRaw) => {
      const next = normalizeMcpStoredConfig(prevRaw);
      const idx = next.servers.findIndex((s) => s.serverId === input.serverId);
      if (idx >= 0) {
        nextRevision = allocateNextServerRevision(next, input.serverId); // 同步推进跨删除单调高水位（修复 S09）
        next.servers[idx] = { ...next.servers[idx], configRevision: nextRevision };
        updatedServer = next.servers[idx];
      }
      return next;
    });

    if (!updatedServer) {
      return { ok: false as const, code: "SERVER_NOT_FOUND", message: `未找到 MCP 上游 '${input.serverId}'` };
    }

    try {
      await pool.restartServer(updatedServer); // 淘汰旧连接/缓存并按新修订重建连接
    } catch (err) {
      await hub.notifyToolsListChanged();
      ctx.emitEvent("mcp_changed", `restart_server_failed:${input.serverId}:rev=${nextRevision}`);
      return {
        ok: false as const,
        code: "RESTART_FAILED",
        message: ctx.redactor.redactString((err as Error)?.message ?? "重启上游失败"),
      };
    }

    await hub.notifyToolsListChanged(); // 通知活跃会话刷新工具集
    ctx.emitEvent("mcp_changed", `restart_server:${input.serverId}:rev=${nextRevision}`);
    return { ok: true as const, serverId: input.serverId, configRevision: nextRevision };
  });

  // 5. pcc.mcp.set_endpoint_mode：切换单端点 transparent <-> meta-tool，立刻重算预算并推送 list_changed
  ctx.server.handle(mcpSetEndpointModeRpc, async (input) => {
    if (!authorizer.isRegisteredAgent(input.agentId)) {
      return { ok: false as const, code: "ENDPOINT_NOT_FOUND", message: `未注册的 MCP 端点 '${input.agentId}'` };
    }

    await ctx.config.update<unknown>("mcp", (prevRaw) => {
      const next = normalizeMcpStoredConfig(prevRaw);
      const ep = next.endpoints[input.agentId];
      if (ep) ep.mode = input.mode;
      return next;
    });

    const budget = authorizer.evaluateEndpointBudget(input.agentId); // 实时按新模式计算 UTF-8 字节预算
    await hub.notifyToolsListChanged([input.agentId]); // 向该端点活跃会话下发 list_changed
    ctx.emitEvent("mcp_changed", `endpoint_mode:${input.agentId}:${input.mode}`);

    return {
      ok: true as const,
      agentId: input.agentId,
      toolCount: budget.toolCount,
      utf8Bytes: budget.utf8Bytes,
      overBudget: budget.overBudget,
    };
  });

  // 6. pcc.mcp.set_tool_policy：更新单端点对某上游的启停与细粒度 disabledTools，并向该端点活跃会话推送 list_changed
  ctx.server.handle(mcpSetToolPolicyRpc, async (input) => {
    if (!authorizer.isRegisteredAgent(input.agentId)) {
      return { ok: false as const, code: "ENDPOINT_NOT_FOUND", message: `未注册的 MCP 端点 '${input.agentId}'` };
    }
    const cfg = normalizeMcpStoredConfig(ctx.config.read<unknown>("mcp"));
    if (!cfg.servers.some((s) => s.serverId === input.serverId)) {
      return { ok: false as const, code: "SERVER_NOT_FOUND", message: `未找到 MCP 上游 '${input.serverId}'` };
    }

    await ctx.config.update<unknown>("mcp", (prevRaw) => {
      const next = normalizeMcpStoredConfig(prevRaw);
      const ep = next.endpoints[input.agentId];
      if (ep) {
        ep.servers[input.serverId] = {
          enabled: input.enabled,
          disabledTools: [...new Set(input.disabledTools)], // 去重保存细粒度禁用工具名
        };
      }
      return next;
    });

    const budget = authorizer.evaluateEndpointBudget(input.agentId); // 重算端点预算
    await hub.notifyToolsListChanged([input.agentId]); // 同一已初始化会话即时感知变化
    ctx.emitEvent("mcp_changed", `tool_policy:${input.agentId}:${input.serverId}`);

    return {
      ok: true as const,
      agentId: input.agentId,
      toolCount: budget.toolCount,
      utf8Bytes: budget.utf8Bytes,
      overBudget: budget.overBudget,
    };
  });

  // 7. pcc.mcp.import_magpie_preview：严格只读预览 ~/.config/magpie/library.json（0 磁盘写入）
  ctx.server.handle(mcpImportMagpiePreviewRpc, async (input) => {
    try {
      const preview = await importer.preview(input.sourceDir);
      return {
        ok: true as const,
        totalCount: preview.totalCount,
        items: preview.items.map((item) => ({
          serverId: item.serverId,
          name: item.name,
          ...(item.transport ? { transport: item.transport } : {}),
          valid: item.valid,
          conflict: item.conflict,
          dependsOnMagpie: item.dependsOnMagpie,
          ...(item.warning ? { warning: item.warning } : {}),
        })),
        unmanagedClients: preview.unmanagedClients,
      };
    } catch (err) {
      return {
        ok: false as const,
        code: "MAGPIE_PREVIEW_FAILED",
        message: ctx.redactor.redactString((err as Error)?.message ?? "Magpie 预览失败"),
      };
    }
  });

  // 8. pcc.mcp.import_magpie_apply：应用导入、隔离敏感项入 Vault、淘汰被覆盖服务的旧连接与缓存并通知活跃会话
  ctx.server.handle(mcpImportMagpieApplyRpc, async (input) => {
    try {
      const result = await importer.apply({
        sourceDir: input.sourceDir,
        conflictStrategy: input.conflictStrategy,
        selectedServerIds: input.selectedServerIds,
      });

      // 对显式覆盖复用原 ID 的服务立刻淘汰旧连接与缓存（TC-019/TC-020）
      for (const overwrittenId of result.overwrittenServerIds) {
        await pool.invalidateServer(overwrittenId, { clearCache: true, resetReconnectCount: true });
      }
      if (result.imported.length > 0) { // 导入或覆盖落盘后保持旧缓存清零，由首次 tools/list 或 find_tools 按当前 revision 有界按需加载（兼顾 TC-019 与 S08）
        await hub.notifyToolsListChanged(); // 通知活跃客户端发起发现，触发按需有界同步（修复 S08）
        ctx.emitEvent("mcp_changed", `import_magpie:imported=${result.imported.length}:skipped=${result.skipped.length}`); // 广播管理面配置变更事件
      }

      return {
        ok: true as const,
        imported: result.imported,
        skipped: result.skipped,
        invalid: result.invalid,
      };
    } catch (err) {
      return {
        ok: false as const,
        code: "MAGPIE_IMPORT_FAILED",
        message: ctx.redactor.redactString((err as Error)?.message ?? "Magpie 导入失败"),
      };
    }
  });
}
