import type { ModuleContext, ServerModuleRegistrar } from "../../core/module-context"; // 引入 T0 冻结模块上下文与注册器签名
import { registerSkillsRpcHandlers } from "./rpc"; // 引入 M3 Skills RPC 装配函数

// 改动原因：替换 M3 Skills 服务端空壳槽为完整实现；业务背景：按 DEC-PCC-pcc-001 保持导出签名 registerSkillsModule: ServerModuleRegistrar 不变实现零改 index.server.ts 接入；影响范围：server/modules/skills/index.ts

export const registerSkillsModule: ServerModuleRegistrar = (ctx: ModuleContext): void => { // 导出符合 T0 契约的服务端模块注册器
  registerSkillsRpcHandlers(ctx); // 挂载全部 pcc.skills.* 管理面 RPC 处理器
};

export { SkillDocEditor, parseSkillDocument } from "./doc-editor"; // 重导出文档编辑器与解析器供单测与扩展复用
export { SkillsScanner, inspectSingleSkillLink } from "./scanner"; // 重导出只读扫描器与单链分类器
export { ExclusiveSymlinkMgr } from "./symlink-mgr"; // 重导出排他软链治理器
export {
  CREATE_SKILL_SLUG_REGEX,
  SKILL_CLI_TARGETS,
  isValidCreateSkillSlug,
  isValidSkillSlug,
  resolveAgyReadonlyPaths,
  resolveCliSkillsDir,
  skillsAgyReadonlyRpc,
  skillsRepairLinkRpc,
} from "./types"; // 重导出领域常量与扩展 RPC 契约
export type {
  AgyReadonlyDirReport,
  AgyReadonlyEntry,
  AgyReadonlyInfo,
  AgySkillsJsonReport,
  SkillCliTargetId,
  SkillErrorResult,
  SkillLinkEntry,
  SkillLinkState,
  SkillMutationResult,
  SkillSummary,
  SkillsScanResult,
} from "./types"; // 重导出类型定义
