import type { ModuleContext, ServerModuleRegistrar } from "../../core/module-context"; // 引入 T0 模块上下文与注册器签名

// 改动原因：创建 M3 Skills 服务端模块强类型空壳槽；业务背景：冻结入口装配边界，供 M3 worktree 原地替换零改 index.server.ts（03 §2.4/§4.2.1）；影响范围：server/modules/skills/
export const registerSkillsModule: ServerModuleRegistrar = (_ctx: ModuleContext): void => { // 导出符合 ServerModuleRegistrar 契约的空壳注册函数
  // T0 阶段占位空壳：M3 接管后在此注册 pcc.skills.* RPC 与排他软链管理服务
  void _ctx; // 显式消耗上下文引用避免严格模式未使用参数告警
};
