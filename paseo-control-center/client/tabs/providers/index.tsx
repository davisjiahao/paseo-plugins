import type { ClientTabDefinition } from "../../../shared/types"; // 引入 T0 冻结的前端 Tab 描述符契约
import { ProvidersTab } from "./ProvidersTab"; // 引入 M1 真实 Providers 管理面板组件

// 改动原因：原地替换 M1 Providers 前端 Tab 空壳导出；业务背景：将真实 ProvidersTab 挂载至 ControlCenterScreen 四 Tab 槽位且保持零跨文件修改（03 §2.4/§4.2.1）；影响范围：client/tabs/providers/

export const tabDefinition: ClientTabDefinition = { // 导出符合 ClientTabDefinition 契约的 Tab 描述符
  id: "providers", // 固定 Tab 标识
  title: "Providers", // 展示标题
  icon: "KeyRound", // PascalCase Lucide 图标名（Paseo 0.18.1 强制约束）
  Component: ProvidersTab, // 挂载 M1 真实 Providers 管理面板
};
