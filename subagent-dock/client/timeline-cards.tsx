import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useAgent, usePaseo } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  elapsedText,
  formatContextTokens,
  formatModelWithThinking,
  getSubagentDisplayTitle,
  getSubagentElapsedText,
  getSubagentStatusMeta,
  getSubagentThinkingOption,
  getSubagentTokenDetails,
  type SubagentStatusTone,
  type SubagentThinkingSource,
  type SubagentUsageLike,
} from "../shared/subagents";
import { subagentResultDataSchema, subagentTaskDataSchema } from "../shared/timeline";
import { navigateToSubagent } from "./web";

function resolveToneColor(
  tone: SubagentStatusTone,
  colors: PluginTimelineItemProps["theme"]["colors"],
): string {
  switch (tone) {
    case "running":
      return colors.accent;
    case "attention":
      return colors.statusWarning;
    case "error":
      return colors.statusDanger;
    default:
      return colors.statusSuccess;
  }
}

/**
 * 渲染写入父会话时间线的子 Agent 派发卡片：
 * 通过 useAgent 实时订阅子 Agent 状态与用量，已归档时回退显示「已结束/已归档」，整卡点击直跳子会话。
 */
export function SubagentTaskCard(props: PluginTimelineItemProps) {
  const paseo = usePaseo();
  const parsed = subagentTaskDataSchema.safeParse(props.item.data);
  const childAgentId = parsed.success ? parsed.data.childAgentId : "";
  const liveAgent = useAgent(childAgentId);
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!childAgentId) return;
    try {
      const handle = paseo.agents.ref(childAgentId);
      const unsub = handle.subscribe(() => {
        setTick((value) => value + 1);
      });
      return unsub;
    } catch {
      return undefined;
    }
  }, [paseo, childAgentId]);

  const colors = props.theme.colors;
  const styles = useMemo(
    () => ({
      card: {
        borderWidth: 1,
        borderColor: colors.border,
        borderLeftWidth: 3,
        borderRadius: 10,
        backgroundColor: colors.surface1,
        paddingHorizontal: 13,
        paddingVertical: 10,
        marginVertical: 5,
        gap: 6,
        shadowColor: "#000000",
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.05,
        shadowRadius: 3,
        elevation: 1,
      },
      headerRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      titleGroup: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        flex: 1,
        minWidth: 0,
      },
      title: {
        color: colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
        flexShrink: 1,
      },
      badge: {
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
      },
      badgeText: {
        fontSize: 11,
        fontWeight: "600" as const,
      },
      metaRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        flexWrap: "wrap" as const,
        gap: 8,
      },
      metaText: {
        color: colors.foregroundMuted,
        fontSize: 12,
      },
    }),
    [colors],
  );

  if (!parsed.success) return null;
  const data = parsed.data;

  let refSnapshot: { lastUsage?: SubagentUsageLike | null } | null = null;
  try {
    refSnapshot = paseo.agents.ref(data.childAgentId).current();
  } catch {
    refSnapshot = null;
  }

  const isArchivedOrMissing = !liveAgent;
  const statusMeta = liveAgent
    ? getSubagentStatusMeta(liveAgent)
    : { tone: "idle" as const, label: "已结束/已归档", pulse: false };
  const accentColor = isArchivedOrMissing
    ? colors.foregroundMuted
    : resolveToneColor(statusMeta.tone, colors);

  const displayTitle = getSubagentDisplayTitle({
    id: data.childAgentId,
    title: liveAgent?.title ?? data.title,
  });
  const liveThinkingSource = liveAgent as (SubagentThinkingSource & { lastUsage?: SubagentUsageLike | null }) | null;
  const thinkingOption =
    getSubagentThinkingOption(liveThinkingSource) || getSubagentThinkingOption({ thinkingOption: data.thinkingOption });
  const provider = liveAgent?.provider || data.provider;
  const modelText = formatModelWithThinking({
    provider,
    model: liveAgent?.model ?? data.model,
    thinkingOption,
  });
  const usage = liveThinkingSource?.lastUsage ?? refSnapshot?.lastUsage;
  const tokenDetails = getSubagentTokenDetails(usage, provider);
  const fallbackTokenText = !tokenDetails.fullText ? formatContextTokens(usage) : "";
  const elapsed = liveAgent
    ? getSubagentElapsedText({
        status: liveAgent.status,
        createdAt: liveAgent.createdAt || data.createdAt,
        updatedAt: liveAgent.updatedAt,
      })
    : "";

  const metaParts = [modelText];
  if (elapsed) metaParts.push(elapsed);
  if (tokenDetails.fullText) metaParts.push(tokenDetails.fullText);
  else if (fallbackTokenText) metaParts.push(`ctx ${fallbackTokenText}`);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`打开子 Agent ${displayTitle}`}
      style={[styles.card, { borderLeftColor: accentColor }]}
      onPress={() => {
        navigateToSubagent(props.layout.platform, paseo, {
          serverId: props.host.id,
          agentId: data.childAgentId,
          workspaceId: liveAgent?.workspaceId,
        });
      }}
    >
      <View style={styles.headerRow}>
        <View style={styles.titleGroup}>
          <Icon name="GitBranch" size={14} color={accentColor} />
          <Text style={styles.title} numberOfLines={1}>
            {displayTitle}
          </Text>
        </View>
        <View style={styles.badge}>
          <Text style={[styles.badgeText, { color: accentColor }]}>{statusMeta.label}</Text>
        </View>
      </View>
      <View style={styles.metaRow}>
        <Text style={styles.metaText}>{metaParts.join(" · ")}</Text>
      </View>
    </Pressable>
  );
}

/**
 * 渲染写入父会话时间线的子 Agent 结束汇报卡片：
 * 展示完成/失败状态、模型、耗时与 token、可折叠的脱敏结果摘要及「打开子会话」按钮。
 */
export function SubagentResultCard(props: PluginTimelineItemProps) {
  const paseo = usePaseo();
  const parsed = subagentResultDataSchema.safeParse(props.item.data);
  const childAgentId = parsed.success ? parsed.data.childAgentId : "";
  const liveAgent = useAgent(childAgentId);
  const [expanded, setExpanded] = useState(false);

  const colors = props.theme.colors;
  const styles = useMemo(
    () => ({
      card: {
        borderWidth: 1,
        borderColor: colors.border,
        borderLeftWidth: 3,
        borderRadius: 10,
        backgroundColor: colors.surface1,
        paddingHorizontal: 13,
        paddingVertical: 11,
        marginVertical: 5,
        gap: 6,
        shadowColor: "#000000",
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.05,
        shadowRadius: 3,
        elevation: 1,
      },
      headerRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      titleGroup: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        flex: 1,
        minWidth: 0,
      },
      title: {
        color: colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
        flexShrink: 1,
      },
      badge: {
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
      },
      badgeText: {
        fontSize: 11,
        fontWeight: "600" as const,
      },
      metaText: {
        color: colors.foregroundMuted,
        fontSize: 12,
      },
      summary: {
        color: colors.foreground,
        fontSize: 12,
        lineHeight: 18,
      },
      actionsRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        marginTop: 2,
      },
      actionButton: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 9,
        paddingVertical: 4,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
      },
      actionText: {
        color: colors.accent,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      secondaryText: {
        color: colors.foregroundMuted,
        fontSize: 12,
        fontWeight: "500" as const,
      },
    }),
    [colors],
  );

  if (!parsed.success) return null;
  const data = parsed.data;

  const isFailed = data.status === "failed";
  const statusColor = isFailed ? colors.statusDanger : colors.statusSuccess;
  const statusLabel = isFailed ? "执行失败" : "已完成";
  const statusIcon = isFailed ? "AlertCircle" : "CheckCircle2";

  const displayTitle = getSubagentDisplayTitle({
    id: data.childAgentId,
    title: data.title,
  });
  const liveThinkingSource = liveAgent as SubagentThinkingSource | null;
  const thinkingOption =
    getSubagentThinkingOption({ thinkingOption: data.thinkingOption }) ||
    getSubagentThinkingOption(liveThinkingSource);
  const modelText = formatModelWithThinking({
    provider: data.provider,
    model: data.model,
    thinkingOption,
  });
  const durationLabel = elapsedText(data.durationMs);
  const tokenDetails = getSubagentTokenDetails(
    {
      contextWindowUsedTokens: data.usedTokens,
      inputTokens: data.inputTokens,
      cachedInputTokens: data.cachedInputTokens,
      cacheWriteInputTokens: data.cacheWriteInputTokens,
      outputTokens: data.outputTokens,
    },
    data.provider,
  );
  const fallbackTokenLabel = !tokenDetails.fullText ? formatContextTokens(data.usedTokens) : "";

  const metaParts = [modelText];
  if (durationLabel) metaParts.push(durationLabel);
  if (tokenDetails.fullText) metaParts.push(tokenDetails.fullText);
  else if (fallbackTokenLabel) metaParts.push(`ctx ${fallbackTokenLabel}`);

  const canToggleSummary = data.summary.length > 120 || data.summary.includes("\n");

  return (
    <View style={[styles.card, { borderLeftColor: statusColor }]}>
      <View style={styles.headerRow}>
        <View style={styles.titleGroup}>
          <Icon name={statusIcon} size={14} color={statusColor} />
          <Text style={styles.title} numberOfLines={1}>
            {displayTitle}
          </Text>
        </View>
        <View style={styles.badge}>
          <Text style={[styles.badgeText, { color: statusColor }]}>{statusLabel}</Text>
        </View>
      </View>

      <Text style={styles.metaText}>{metaParts.join(" · ")}</Text>

      {data.summary ? (
        <Text style={styles.summary} numberOfLines={expanded ? undefined : 3}>
          {data.summary}
        </Text>
      ) : null}

      <View style={styles.actionsRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`打开子会话 ${displayTitle}`}
          style={styles.actionButton}
          onPress={() => {
            navigateToSubagent(props.layout.platform, paseo, {
              serverId: props.host.id,
              agentId: data.childAgentId,
              workspaceId: liveAgent?.workspaceId,
            });
          }}
        >
          <Text style={styles.actionText}>打开子会话</Text>
          <Icon name="ExternalLink" size={12} color={colors.accent} />
        </Pressable>

        {canToggleSummary ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={expanded ? "收起摘要" : "展开全部"}
            style={styles.actionButton}
            onPress={() => setExpanded((prev) => !prev)}
          >
            <Text style={styles.secondaryText}>{expanded ? "收起摘要" : "展开全部"}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
