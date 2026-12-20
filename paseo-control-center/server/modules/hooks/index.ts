import type { ModuleContext, ServerModuleRegistrar } from "../../core/module-context"; // 引入 T0 冻结模块上下文与注册器签名
import { CliHooksManager } from "./cli-hooks"; // 引入 5 CLI 本地 Hooks 管理器
import { PaseoHooksManager } from "./paseo-hooks"; // 引入 Paseo 生命周期 Hooks 管理器
import { MagpieRetirementScanner } from "./retirement"; // 引入 Magpie 退场清单与自检服务
import { registerHooksRpcHandlers } from "./rpc"; // 引入 M4 RPC 注册函数

// 改动原因：原地替换 M4 server/modules/hooks/index.ts 空壳槽为完整服务端装配实现；业务背景：在零修改 index.server.ts 的前提下挂载双层 Hooks（herdr 硬锁 + Paseo addHook）与 Magpie 退场自检（03 §2.4/§4.2.1）；影响范围：server/modules/hooks/

export const registerHooksModule: ServerModuleRegistrar = (ctx: ModuleContext): void => { // 符合 T0 ServerModuleRegistrar 冻结签名的模块入口
  const cliHooks = new CliHooksManager(ctx); // 初始化 5 CLI 本地 Hooks 管理器（构造期严格 0 磁盘写入）
  const paseoHooks = new PaseoHooksManager(ctx); // 初始化 Paseo 生命周期规则管理器并挂入 ctx.lifecycle 释放表
  const retirement = new MagpieRetirementScanner(ctx); // 初始化 Magpie 退场扫描与自检服务

  registerHooksRpcHandlers({ // 向 Paseo 宿主注册全部 pcc.hooks.* 与 pcc.retirement.* RPC
    ctx,
    cliHooks,
    paseoHooks,
    retirement,
  });
};

export { HookOwnershipClassifier } from "./classifier"; // 导出归属分类器供单元测试与后续集成复用
export { CliHooksManager } from "./cli-hooks"; // 导出 CLI Hooks 管理器
export { PaseoHooksManager } from "./paseo-hooks"; // 导出 Paseo 生命周期管理器
export { MagpieRetirementScanner } from "./retirement"; // 导出退场扫描器
export {
  MAX_HOOK_MATCHER_LENGTH,
  SUPPORTED_CLI_HOOK_EVENTS,
  parseFirstCommandExecutable,
  validateHookEntry,
  validateHookMatcherRegex,
} from "./validator"; // B1b：导出纯只读 Hook 规则校验器
export * from "./types"; // 导出 M4 共享契约类型
