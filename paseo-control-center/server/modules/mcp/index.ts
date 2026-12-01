import type { ModuleContext, ServerModuleRegistrar } from "../../core/module-context"; // 引入 T0 模块上下文与注册器签名
import { EndpointAuthorizer } from "./authorizer"; // 引入统一按端点授权器
import { McpMetadataCache } from "./cache"; // 引入持久化工具元数据缓存
import { McpHttpHub } from "./http-handler"; // 引入本地 HTTP/SSE MCP Hub
import { MagpieImporter } from "./magpie-importer"; // 引入 Magpie 24 MCP 只读导入器
import { UpstreamPool } from "./pool"; // 引入共享三传输上游连接池
import { registerMcpRpcHandlers } from "./rpc"; // 引入 8 条 pcc.mcp.* RPC 注册器
import type { McpHubTestHooks } from "./types"; // 引入可选测试接缝类型

// 改动原因：装配 M2 MCP Hub 服务端模块 registerMcpModule，替换 T0 占位空壳并在首个 await 前同步注册全部 8 条 pcc.mcp.* RPC 与 /mcp/ 数据面路由；业务背景：Paseo 0.18.x 宿主在同步 contribute(server) 返回时冻结插件 RPC 贡献表，若先 await cache.load() 再调 ctx.server.handle 会导致宿主报 "does not contribute RPC pcc.mcp.list"（03 §2.4/§4.2.1 / TC-016 / TC-025）；影响范围：server/modules/mcp/index.ts

export interface McpModuleController { // 暴露给测试层的内部协作控制器（生产运行时无副作用）
  readonly cache: McpMetadataCache; // 元数据缓存实例
  readonly authorizer: EndpointAuthorizer; // 端点授权器实例
  readonly pool: UpstreamPool; // 上游连接池实例
  readonly hub: McpHttpHub; // HTTP/SSE MCP Hub 实例
  readonly importer: MagpieImporter; // Magpie 导入器实例
  setTestHooks(hooks: McpHubTestHooks): void; // 注入测试超时/重连/迟到回包接缝
}

const controllerRegistry = new WeakMap<ModuleContext, McpModuleController>(); // 以 ModuleContext 为弱键关联控制器避免全局泄漏

export function getMcpModuleController(ctx: ModuleContext): McpModuleController | undefined { // 测试中按 runtime.ctx 获取对应 M2 控制器实例
  return controllerRegistry.get(ctx);
}

/**
 * M2 MCP Hub 标准模块挂载入口：先同步注册 /mcp/ 数据面路由与 8 条 pcc.mcp.* 管理面 RPC，再异步只读加载既有 mcp-cache.json（0 写盘）。
 */
export const registerMcpModule: ServerModuleRegistrar = async (ctx: ModuleContext): Promise<void> => {
  const cache = new McpMetadataCache({ // 初始化持久化工具元数据缓存（构造阶段零写盘）
    paths: ctx.paths,
    clock: ctx.clock,
    redactor: ctx.redactor,
    fsOptions: ctx.fsOptions,
  });

  const authorizer = new EndpointAuthorizer(ctx.config, cache); // 初始化按端点统一授权与预算评估器

  let hubRef: McpHttpHub | null = null; // 延后绑定用于工具列表刷新回调
  const pool = new UpstreamPool({ // 初始化三传输共享上游连接池
    config: ctx.config,
    secrets: ctx.secrets,
    paths: ctx.paths,
    clock: ctx.clock,
    lifecycle: ctx.lifecycle,
    redactor: ctx.redactor,
    cache,
    onToolsChanged: () => { // 上游主动变更或同步完工具列表时通知活跃会话
      void hubRef?.notifyToolsListChanged();
    },
    onStateChanged: (serverId) => { // 上游连接状态变化时推送管理面脱敏事件
      ctx.emitEvent("mcp_changed", `upstream_state:${serverId}`);
    },
  });

  const hub = new McpHttpHub({ // 初始化本地多端点 HTTP/SSE MCP Hub
    authorizer,
    pool,
    lifecycle: ctx.lifecycle,
    redactor: ctx.redactor,
  });
  hubRef = hub; // 完成循环回调绑定

  const importer = new MagpieImporter({ // 初始化 Magpie 24 MCP 只读导入器
    config: ctx.config,
    secrets: ctx.secrets,
    paths: ctx.paths,
    redactor: ctx.redactor,
  });

  // 必须在首个 await 之前同步挂载数据面路由与全部 8 条管理面 RPC，确保 Paseo contribute(server) 同步返回前完成注册
  ctx.httpRouter.registerPrefix("/mcp/", async (req, res, meta) => { // 挂载本地数据面 /mcp/ 前缀（由 LocalHttpServer 统一先做回环与 Bearer 校验）
    await hub.handleHttpRequest(req, res, meta); // 转发至多端点 MCP Hub 处理
  });

  registerMcpRpcHandlers({ ctx, cache, authorizer, pool, hub, importer }); // 同步注册全部 8 条 pcc.mcp.* 管理面 RPC

  controllerRegistry.set(ctx, { // 同步登记按 ctx 隔离的控制器引用（供测试接缝使用，随 ctx GC 自动释放）
    cache,
    authorizer,
    pool,
    hub,
    importer,
    setTestHooks: (hooks) => pool.setTestHooks(hooks),
  });

  await cache.load(); // 在同步注册完成后执行启动只读加载 mcp-cache.json（由 index.server.ts readyPromise 统一等待收敛，文件不存在 0 写入）
};
