import type { ModuleContext, ServerModuleRegistrar } from "../../core/module-context"; // 引入 T0 模块上下文与注册器签名

// 改动原因：创建 M2 MCP Hub 服务端模块强类型空壳槽；业务背景：冻结入口装配边界，供 M2 worktree 原地替换零改 index.server.ts（03 §2.4/§4.2.1）；影响范围：server/modules/mcp/
export const registerMcpModule: ServerModuleRegistrar = (_ctx: ModuleContext): void => { // 导出符合 ServerModuleRegistrar 契约的空壳注册函数
  // T0 阶段占位空壳：M2 接管后在此注册 pcc.mcp.* RPC 与 /mcp/<agent> Streamable HTTP 数据面路由
  void _ctx; // 显式消耗上下文引用避免严格模式未使用参数告警
};
