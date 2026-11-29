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
  // 区分旧会话上的正向跳转（指向新会话）与接力会话上的反向跳转（指向旧会话），复用同一组件渲染；业务背景：支持双向跳转且兼容无 direction 的旧记录；影响范围：HandoffNoticeRow 展示与跳转目标。
  const isIncoming =
    data.direction === "incoming" || (props.agentId === data.targetAgentId && data.sourceAgentId !== data.targetAgentId);
  const linkedAgentId = isIncoming ? data.sourceAgentId : data.targetAgentId;
  const openLabel = isIncoming ? "打开原会话" : "打开新会话";
  const copyIdLabel = isIncoming ? "复制原 Agent ID" : "复制 Agent ID";
  const copyIdToast = isIncoming ? "原 Agent ID" : "新 Agent ID";
  const archiveHint =
    data.archiveDelayMinutes === undefined
      ? null
      : data.archiveDelayMinutes === 0
        // 反向通知在立即归档后写入，archivedOld=false 时如实提示立即归档未完成；影响范围：接力会话反向通知文案。
        ? isIncoming && !data.archivedOld
          ? "旧会话尝试立即归档失败，当前仍保留（可点击打开）"
          : "旧会话已设置立即归档（归档后仍可点击打开）"
        : data.archiveDelayMinutes > 0
          ? `旧会话将于接力首轮完成后 ${data.archiveDelayMinutes} 分钟归档（归档后仍可点击打开）`
          : "旧会话不自动归档";

  function handleCopy(value: string, label: string): void {
    void copyText(value)
      .then(() => toast.show(`已复制${label}`, { variant: "success" }))
      .catch(() => toast.error(`复制${label}失败`));
  }

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Icon name="ArrowRightLeft" size={14} color={colors.accent} />
        <Text style={styles.title}>
          {isIncoming ? "接力自上一会话 (Context Handoff)" : "上下文已自动交接 (Context Handoff)"}
        </Text>
      </View>
      <Text style={styles.meta}>
        {isIncoming
          ? `原会话 ${data.sourceAgentId}${data.sourceTitle ? ` (${data.sourceTitle})` : ""} · 用量 ${data.usedTokens.toLocaleString("en-US")} tokens · 模型 ${data.targetProviderModel}`
          : `用量 ${data.usedTokens.toLocaleString("en-US")} tokens · 新会话 ${data.targetAgentId} · 模型 ${data.targetProviderModel}`}
      </Text>
      {archiveHint ? <Text style={styles.meta}>{archiveHint}</Text> : null}
      <Text style={styles.meta} numberOfLines={2}>
        交接记录: {data.handoffFilePath}
      </Text>
      <View style={styles.actions}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${openLabel} ${linkedAgentId}`}
          style={styles.linkButton}
          onPress={() => {
            props.client.openScreen({
              screenId: HANDOFF_OPEN_SCREEN_ID,
              params: {
                agentId: linkedAgentId,
                direction: isIncoming ? "incoming" : "outgoing",
                handoffFilePath: data.handoffFilePath,
                targetProviderModel: data.targetProviderModel,
                ...(data.sourceTitle ? { sourceTitle: data.sourceTitle } : {}),
              },
            });
          }}
        >
          <Text style={styles.linkText}>{openLabel}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={copyIdLabel}
          style={styles.linkButton}
          onPress={() => handleCopy(linkedAgentId, copyIdToast)}
        >
          <Text style={styles.linkText}>{copyIdLabel}</Text>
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
 * 时间线点击跳转辅助页：支持 navigation.openAgent 时自动导航至目标/原会话（含已归档会话），否则展示详细信息供复制。
 */
export function HandoffOpenScreen({ theme, layout, params, navigation }: PluginScreenProps) {
  const toast = useToast();
  const agentId = params.agentId ?? "";
  const filePath = params.handoffFilePath ?? "";
  const model = params.targetProviderModel ?? "";
  const isIncoming = params.direction === "incoming";
  const sourceTitle = params.sourceTitle ?? "";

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
        {isIncoming ? "Context Handoff 原会话" : "Context Handoff 目标会话"}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
        {isIncoming ? "原会话 ID" : "新会话 ID"}: {agentId || "未知"}
      </Text>
      {isIncoming && sourceTitle ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>原会话标题: {sourceTitle}</Text>
      ) : null}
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
              void copyText(agentId).then(() =>
                toast.show(isIncoming ? "已复制原 Agent ID" : "已复制新 Agent ID", { variant: "success" }),
              );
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
            {navigation?.openAgent
              ? isIncoming
                ? "前往原会话"
                : "前往新会话"
              : isIncoming
                ? "复制原 Agent ID"
                : "复制新 Agent ID"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
