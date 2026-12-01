import type { ClientTabDefinition } from "../../../shared/types"; // 引入 T0 冻结的前端 Tab 描述符契约
import { SkillsTab } from "./SkillsTab"; // 引入 M3 Skills 治理主面板组件

// 改动原因：替换 M3 Skills 前端 Tab 空壳槽为正式纯 RN 面板；业务背景：遵循 DEC-PCC-pcc-001 保持 tabDefinition 与图标名 "Sparkles" 冻结签名，零修改壳层；影响范围：client/tabs/skills/index.tsx

export const tabDefinition: ClientTabDefinition = { // 导出符合 ClientTabDefinition 契约的 Tab 描述符
  id: "skills", // 固定 Tab ID
  title: "Skills", // Tab 展示标题
  icon: "Sparkles", // 严格 PascalCase Lucide 图标名（Paseo 0.18.1 强约束）
  Component: SkillsTab, // M3 Skills 5-CLI 软链矩阵与编辑器主视图
};

export { SkillsTab } from "./SkillsTab"; // 重导出主面板组件
export { SkillDocEditorModal } from "./SkillDocEditorModal"; // 重导出 SKILL.md 编辑器弹窗
