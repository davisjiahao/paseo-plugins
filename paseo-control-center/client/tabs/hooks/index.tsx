import type { ClientTabDefinition } from "../../../shared/types"; // 引入 T0 冻结的前端 Tab 契约类型
import { HooksTab } from "./HooksTab"; // 引入 M4 双层 Hooks 与 Magpie 退场主视图组件

// 改动原因：原地替换 M4 client/tabs/hooks/index.tsx 空壳槽；业务背景：在零修改 index.client.tsx 与 client/shell/ 的前提下装配完整 Hooks & Magpie Retirement Tab（03 §2.4/§4.2.1）；影响范围：client/tabs/hooks/

export const tabDefinition: ClientTabDefinition = { // 导出符合 ClientTabDefinition 契约的 Tab 描述符
  id: "hooks", // 固定 Tab 标识
  title: "Hooks", // 展示标题
  icon: "Webhook", // PascalCase Lucide 图标名（Paseo 0.18.1 强制约束）
  Component: HooksTab, // M4 正式 Hooks & Retirement 主视图组件
};

export { HooksTab } from "./HooksTab"; // 导出主视图供测试或组合复用
export { RetirementPanel } from "./RetirementPanel"; // 导出退场面板组件
