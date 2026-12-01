import { Text, View } from "react-native"; // 引入 React Native 基础布局与文本组件
import { Icon } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 统一 Lucide 图标组件
import type { ClientTabDefinition, ClientTabProps } from "../../../shared/types"; // 引入 T0 冻结的前端 Tab 契约类型

// 改动原因：创建 M1 Providers 前端 Tab 强类型空壳占位组件；业务背景：冻结壳层装配边界供 M1 worktree 原地替换（03 §2.4/§4.2.1）；影响范围：client/tabs/providers/

function ProvidersTabPlaceholder({ theme, runtimeStatus }: ClientTabProps) { // M1 接管前展示运行态摘要与占位提示
  return (
    <View // 外层卡片容器
      testID="pcc-tab-panel-providers" // 稳定面板测试标识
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
        <Icon name="KeyRound" size={18} color={theme.colors.accent} />
        <Text style={{ fontSize: 15, fontWeight: "600", color: theme.colors.foreground }}>
          Providers &amp; LLM Gateway
        </Text>
      </View>
      <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>
        M1 模块占位槽已就绪（当前数据面：{runtimeStatus.bindHost}:
        {runtimeStatus.activePort ?? runtimeStatus.configuredPort} · Token 纪元 #{runtimeStatus.gatewayTokenEpoch}）。
      </Text>
    </View>
  );
}

export const tabDefinition: ClientTabDefinition = { // 导出符合 ClientTabDefinition 契约的 Tab 描述符
  id: "providers", // 固定 Tab 标识
  title: "Providers", // 展示标题
  icon: "KeyRound", // PascalCase Lucide 图标名（Paseo 0.18.1 强制约束）
  Component: ProvidersTabPlaceholder, // 占位组件（M1 原地替换）
};
