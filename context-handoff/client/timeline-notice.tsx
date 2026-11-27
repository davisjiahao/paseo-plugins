import type {
  PluginClientContext,
  PluginScreenProps,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { handoffNoticeDataSchema } from "../shared/timeline";

export const HANDOFF_OPEN_SCREEN_ID = "context-handoff-open";

/**
 * 渲染在旧主 Agent 时间线中的 Handoff 提示行，支持点击直接打开新会话或复制新 Agent ID / 交接文件路径。
 */
export function HandoffNoticeRow(
  props: PluginTimelineItemProps<unknown> & { client: PluginClientContext },
) {
  const toast = useToast();
  const parsed = handoffNoticeDataSchema.safeParse(props.item.data);

  const colors = props.theme.colors;
  const styles = useMemo(
    () => ({
      container: {
        borderLeftWidth: 2,
        borderLeftColor: colors.accent,
        paddingLeft: 12,
        paddingVertical: 6,
        marginVertical: 4,
        gap: 6,
      },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      title: {
        color: colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      meta: {
        color: colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 17,
      },
      actions: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 10,
        marginTop: 2,
      },
      linkButton: {
        paddingVertical: 4,
        paddingHorizontal: 8,
        borderRadius: 6,
        backgroundColor: colors.surface1,
      },
      linkText: {
        color: colors.accent,
        fontSize: 12,
        fontWeight: "600" as const,
      },
    }),
    [colors],
  );

  if (!parsed.success) return null;
  const data = parsed.data;

  function handleCopy(value: string, label: string): void {
    void copyText(value)
      .then(() => toast.show(`已复制${label}`, { variant: "success" }))
      .catch(() => toast.error(`复制${label}失败`));
  }

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Icon name="ArrowRightLeft" size={14} color={colors.accent} />
        <Text style={styles.title}>上下文已自动交接 (Context Handoff)</Text>
      </View>
      <Text style={styles.meta}>
        用量 {data.usedTokens.toLocaleString("en-US")} tokens · 新会话 {data.targetAgentId} · 模型{" "}
        {data.targetProviderModel}
      </Text>
      <Text style={styles.meta} numberOfLines={2}>
        交接记录: {data.handoffFilePath}
      </Text>
      <View style={styles.actions}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`打开新会话 ${data.targetAgentId}`}
          style={styles.linkButton}
          onPress={() => {
            props.client.openScreen({
              screenId: HANDOFF_OPEN_SCREEN_ID,
              params: {
                agentId: data.targetAgentId,
                handoffFilePath: data.handoffFilePath,
                targetProviderModel: data.targetProviderModel,
              },
            });
          }}
        >
          <Text style={styles.linkText}>打开新会话</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="复制新 Agent ID"
          style={styles.linkButton}
          onPress={() => handleCopy(data.targetAgentId, "新 Agent ID")}
        >
          <Text style={styles.linkText}>复制 Agent ID</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="复制交接文件路径"
          style={styles.linkButton}
          onPress={() => handleCopy(data.handoffFilePath, "交接文件路径")}
        >
          <Text style={styles.linkText}>复制交接路径</Text>
        </Pressable>
      </View>
    </View>
  );
}

/**
 * 时间线点击跳转辅助页：支持 navigation.openAgent 时自动导航至新主会话，否则展示详细信息供复制。
 */
export function HandoffOpenScreen({ theme, layout, params, navigation }: PluginScreenProps) {
  const toast = useToast();
  const agentId = params.agentId ?? "";
  const filePath = params.handoffFilePath ?? "";
  const model = params.targetProviderModel ?? "";

  useEffect(() => {
    if (agentId && navigation?.openAgent) {
      navigation.openAgent({ agentId });
    }
  }, [agentId, navigation]);

  return (
    <View
      style={{
        flex: 1,
        padding: layout.compact ? 16 : 24,
        gap: 12,
        backgroundColor: theme.colors.surface0,
      }}
    >
      <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "600" }}>
        Context Handoff 目标会话
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
        新会话 ID: {agentId || "未知"}
      </Text>
      {model ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>目标模型: {model}</Text>
      ) : null}
      {filePath ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
          交接记录路径: {filePath}
        </Text>
      ) : null}
      {agentId ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            if (navigation?.openAgent) {
              navigation.openAgent({ agentId });
            } else {
              void copyText(agentId).then(() => toast.show("已复制新 Agent ID", { variant: "success" }));
            }
          }}
          style={{
            alignSelf: "flex-start",
            paddingVertical: 8,
            paddingHorizontal: 14,
            borderRadius: 8,
            backgroundColor: theme.colors.accent,
          }}
        >
          <Text style={{ color: theme.colors.accentForeground, fontSize: 13, fontWeight: "600" }}>
            {navigation?.openAgent ? "前往新会话" : "复制新 Agent ID"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
