import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Text, View } from "react-native";
import { autoRetryCardDataSchema } from "../shared/timeline";
import { formatDelayMs, getRetryCardStatusMeta } from "./timeline-card-model";

export { formatDelayMs, getRetryCardStatusMeta };

/**
 * 渲染会话时间线中的 Auto Retry 状态卡片（kind: "auto-retry-status"）。
 * 支持 Probing / BackingOff / Retrying / ReloadInterrupted / Exhausted / Recovered 6 种状态。
 */
export function RetryStatusCard(props: PluginTimelineItemProps<unknown>) {
  const parsed = autoRetryCardDataSchema.safeParse(props.item.data);
  const colors = props.theme.colors;
  const compact = props.layout.compact;

  const styles = useMemo(
    () => ({
      container: {
        borderLeftWidth: 3,
        paddingLeft: compact ? 10 : 12,
        paddingRight: compact ? 8 : 10,
        paddingVertical: compact ? 8 : 6,
        marginVertical: 4,
        borderRadius: 6,
        backgroundColor: colors.surface1,
        gap: 4,
      },
      header: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 6,
      },
      titleGroup: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        flexShrink: 1,
      },
      title: {
        color: colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
        flexShrink: 1,
      },
      badge: {
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 4,
        backgroundColor: colors.surface2,
      },
      badgeText: {
        fontSize: 11,
        fontWeight: "600" as const,
      },
      metaRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
      },
      meta: {
        color: colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 17,
        flexShrink: 1,
      },
      summary: {
        color: colors.foreground,
        fontSize: 12,
        lineHeight: 17,
        flexShrink: 1,
      },
    }),
    [colors, compact],
  );

  if (!parsed.success) return null;
  const data = parsed.data;
  const statusMeta = getRetryCardStatusMeta(data.status, colors);

  return (
    <View
      testID={`auto-retry-card-${data.status}`}
      accessibilityLabel={`Auto Retry 状态: ${statusMeta.label}`}
      style={[styles.container, { borderLeftColor: statusMeta.color }]}
    >
      <View style={styles.header}>
        <View style={styles.titleGroup}>
          <Icon name={statusMeta.icon} size={14} color={statusMeta.color} />
          <Text style={styles.title}>{`Auto Retry · ${statusMeta.label}`}</Text>
        </View>
        <View style={styles.badge}>
          <Text style={[styles.badgeText, { color: statusMeta.color }]}>{data.status}</Text>
        </View>
      </View>

      <View style={styles.metaRow}>
        <Text style={styles.meta}>{`尝试 ${data.attempt}/${data.maxRetries}`}</Text>
        <Text style={styles.meta}>
          {`自动识别 ${data.autoDetectAttempt}/${data.autoDetectMaxRetries}`}
        </Text>
        <Text style={styles.meta}>{`来源 ${data.matchedBy}`}</Text>
        {data.scheduledDelayMs !== undefined ? (
          <Text style={styles.meta}>{`退避 ${formatDelayMs(data.scheduledDelayMs)}`}</Text>
        ) : null}
      </View>

      {data.sanitizedSummary ? (
        <Text style={styles.summary} numberOfLines={compact ? 4 : 3}>
          {data.sanitizedSummary}
        </Text>
      ) : null}

      {data.reason ? <Text style={styles.meta}>{`说明: ${data.reason}`}</Text> : null}
    </View>
  );
}
