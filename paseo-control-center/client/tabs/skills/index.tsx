import { Text, View } from "react-native"; // 引入 React Native 基础布局与文本组件
import { Icon } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 统一 Lucide 图标组件
import type { ClientTabDefinition, ClientTabProps } from "../../../shared/types"; // 引入 T0 冻结的前端 Tab 契约类型

// 改动原因：创建 M3 Skills 前端 Tab 强类型空壳占位组件；业务背景：冻结壳层装配边界供 M3 worktree 原地替换（03 §2.4/§4.2.1）；影响范围：client/tabs/skills/

function SkillsTabPlaceholder({ theme, runtimeStatus }: ClientTabProps) { // M3 接管前展示 Skills 矩阵占位提示
  return (
    <View // 外层卡片容器
      testID="pcc-tab-panel-skills" // 稳定面板测试标识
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
        <Icon name="Sparkles" size={18} color={theme.colors.accent} />
        <Text style={{ fontSize: 15, fontWeight: "600", color: theme.colors.foreground }}>
          Skills Symlink Matrix
        </Text>
      </View>
      <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>
        M3 模块占位槽已就绪（配置版本 v{runtimeStatus.configVersion}，支持 5 CLI 排他软链管理与 SKILL.md 编辑）。
      </Text>
    </View>
  );
}

export const tabDefinition: ClientTabDefinition = { // 导出符合 ClientTabDefinition 契约的 Tab 描述符
  id: "skills", // 固定 Tab 标识
  title: "Skills", // 展示标题
  icon: "Sparkles", // PascalCase Lucide 图标名（Paseo 0.18.1 强制约束）
  Component: SkillsTabPlaceholder, // 占位组件（M3 原地替换）
};
