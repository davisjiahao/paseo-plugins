import { Text, View } from "react-native"; // 引入 React Native 基础布局与文本组件
import { Icon } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 统一 Lucide 图标组件
import type { ClientTabDefinition, ClientTabProps } from "../../../shared/types"; // 引入 T0 冻结的前端 Tab 契约类型

// 改动原因：创建 M2 MCP Hub 前端 Tab 强类型空壳占位组件；业务背景：冻结壳层装配边界供 M2 worktree 原地替换（03 §2.4/§4.2.1）；影响范围：client/tabs/mcp/

function McpTabPlaceholder({ theme, runtimeStatus }: ClientTabProps) { // M2 接管前展示 MCP Hub 运行态摘要与占位提示
  return (
    <View // 外层卡片容器
      testID="pcc-tab-panel-mcp" // 稳定面板测试标识
      style={{
        padding: 16,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name="Plug" size={18} color={theme.colors.accent} />
        <Text style={{ fontSize: 15, fontWeight: "600", color: theme.colors.foreground }}>
          MCP Hub &amp; Magpie Import
        </Text>
      </View>
      <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>
        M2 模块占位槽已就绪（数据面状态：{runtimeStatus.ready ? "运行中" : "未就绪"} · 配置版本 v
        {runtimeStatus.configVersion}）。
      </Text>
    </View>
  );
}

export const tabDefinition: ClientTabDefinition = { // 导出符合 ClientTabDefinition 契约的 Tab 描述符
  id: "mcp", // 固定 Tab 标识
  title: "MCP", // 展示标题
  icon: "Plug", // PascalCase Lucide 图标名（Paseo 0.18.1 强制约束）
  Component: McpTabPlaceholder, // 占位组件（M2 原地替换）
};
