import type { ClientTabDefinition } from "../../../shared/types"; // 引入共享 Tab 描述符契约
import { TakeoverTab } from "./TakeoverTab"; // 引入工具接管专页主组件

// 改动原因：导出第 2 一级 Tab「工具接管」描述符；业务背景：按方案 A 5-Tab 架构将 6 大 CLI 接管矩阵独立挂载至壳层（03 §6.2）；影响范围：client/tabs/takeover/

export const tabDefinition: ClientTabDefinition = { // 符合 ClientTabDefinition 契约的 Takeover Tab 描述符
  id: "takeover", // 对应 TabIdSchema 中的 takeover 标识
  title: "工具接管", // Tab 中文主标题
  icon: "ShieldCheck", // Paseo 0.18.1 强约束：PascalCase Lucide 图标名
  Component: TakeoverTab, // 挂载独立接管面板组件
};

export { TakeoverTab } from "./TakeoverTab"; // 重导出组件供壳层传入共享状态与弹窗回调
