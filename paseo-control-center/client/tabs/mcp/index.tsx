import type { ClientTabDefinition } from "../../../shared/types"; // 引入 T0 冻结的前端 Tab 契约类型
import { McpTab } from "./McpTab"; // 引入 M2 完整 MCP Hub 纯 RN 面板组件

// 改动原因：将 M2 MCP Tab 占位组件替换为正式 McpTab 导出；业务背景：零修改 ControlCenterScreen 完成 MCP Hub 与 Magpie 导入 UI 挂载，并严格保留 PascalCase 图标名 Plug（03 §2.4/§8.2）；影响范围：client/tabs/mcp/

export const tabDefinition: ClientTabDefinition = { // 导出符合 ClientTabDefinition 契约的 Tab 描述符
  id: "mcp", // 固定 Tab 标识
  title: "MCP", // 展示标题
  icon: "Plug", // PascalCase Lucide 图标名（Paseo 0.18.1 强制约束）
  Component: McpTab, // M2 正式 MCP Hub 面板组件
};
