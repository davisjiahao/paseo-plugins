import type { PluginOpenScreenInput, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import { useAgent, usePaseo } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
// 原因：引入 useEffect 供 SubagentResultCard 渲染时将落盘 Token 回填到共享缓存；业务背景：老会话同时间线即刻补全顶部派发卡 Token；影响范围：SubagentResultCard。
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View, type TextStyle, type ViewStyle } from "react-native";
import { isMobileOrCompact } from "../shared/layout"; // 改动原因：引入跨端紧凑分流判定以在移动/紧凑态走 SubagentOpenScreen 桥接并保持桌面零回归（MOB001-T07）；业务背景：DEC-MOB001-session-dock-03；影响范围：时间线卡片。
import type { SubagentStatusTone } from "../shared/subagents";
import { subagentResultDataSchema, subagentTaskDataSchema } from "../shared/timeline";
import {
  getTrackedAgentLastKnownUsage,
  recordTrackedAgentUsage,
  resolveSubagentResultCardMeta,
  resolveSubagentTaskCardMeta,
  trackedAgentStore,
  useTrackedSubagent,
  type PersistedUsageFetcher,
} from "./agent-store";
import { SUBAGENT_OPEN_SCREEN_ID, buildSubagentOpenParams } from "./SubagentOpenScreen"; // 改动原因：复用统一桥接屏 ID 与参数构造（MOB001-T07）；业务背景：三入口统一跳屏；影响范围：SubagentTaskCard 与 SubagentResultCard。
// 原因：复用纯函数计算 compact 换行/触控热区，并与 web.ts 共用跨平台导航能力判定；业务背景：移动端 P0/P1 修复；影响范围：时间线卡片。
import { resolveTimelineCardActionMetrics } from "./timeline-card-layout";
import { canNavigateToSubagent, navigateToSubagent } from "./web";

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

interface CardStyles {
  readonly card: ViewStyle;
  readonly headerRow: ViewStyle;
  readonly titleGroup: ViewStyle;
  readonly title: TextStyle;
  readonly badge: ViewStyle;
  readonly badgeText: TextStyle;
  readonly metaRow: ViewStyle;
  readonly metaLeft: ViewStyle;
  readonly modelText: TextStyle;
  readonly thinkingBadge: ViewStyle;
  readonly thinkingBadgeText: TextStyle;
  readonly elapsedText: TextStyle;
  readonly tokenText: TextStyle;
  readonly summary: TextStyle;
  readonly actionsRow: ViewStyle;
  readonly actionButton: ViewStyle;
  readonly actionText: TextStyle;
  readonly secondaryText: TextStyle;
}

// 原因：支持按 layout.compact 调整操作区换行与 >=44px 触控热区，同时保持非 compact 桌面样式不变；业务背景：移动端 P1 修复；影响范围：SubagentTaskCard 与 SubagentResultCard。
function createSharedCardStyles(
  colors: PluginTimelineItemProps["theme"]["colors"],
  compact: boolean,
): CardStyles {
  const actionMetrics = resolveTimelineCardActionMetrics(compact);
  return {
    card: {
      borderWidth: 1,
      borderColor: colors.border,
      borderLeftWidth: 3,
      borderRadius: 10,
      backgroundColor: colors.surface1,
      paddingHorizontal: 13,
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
      justifyContent: "space-between" as const,
      flexWrap: "wrap" as const,
      gap: 8,
    },
    metaLeft: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      flexWrap: "wrap" as const,
      gap: 6,
      flexShrink: 1,
      minWidth: 0,
    },
    modelText: {
      color: colors.foregroundMuted,
      fontSize: 12,
      flexShrink: 1,
    },
    thinkingBadge: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: 5,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface2,
    },
    thinkingBadgeText: {
      color: colors.foreground,
      fontSize: 11,
      fontWeight: "600" as const,
    },
    elapsedText: {
      color: colors.foregroundMuted,
      fontSize: 12,
      fontVariant: ["tabular-nums"] as ("tabular-nums")[],
    },
    tokenText: {
      color: colors.foregroundMuted,
      fontSize: 11.5,
      fontVariant: ["tabular-nums"] as ("tabular-nums")[],
      marginLeft: "auto" as const,
    },
    summary: {
      color: colors.foreground,
      fontSize: 12,
      lineHeight: 18,
    },
    actionsRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      flexWrap: actionMetrics.actionsRow.flexWrap,
      gap: 8,
      marginTop: 2,
    },
    actionButton: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 4,
      paddingHorizontal: actionMetrics.actionButton.paddingHorizontal,
      paddingVertical: actionMetrics.actionButton.paddingVertical,
      ...(actionMetrics.actionButton.minHeight !== undefined
        ? { minHeight: actionMetrics.actionButton.minHeight }
        : {}),
      ...(actionMetrics.actionButton.minWidth !== undefined
        ? { minWidth: actionMetrics.actionButton.minWidth }
        : {}),
      ...(actionMetrics.actionButton.justifyContent !== undefined
        ? { justifyContent: actionMetrics.actionButton.justifyContent }
        : {}),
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
  };
}

/**
 * 对齐底部 Dock 视觉的元数据行：
 * 左侧展示 `provider/model` + 圆角思考强度徽标 + 耗时，右侧右对齐展示 Token 明细。
 */
function SubagentMetaRow(props: {
  readonly modelText: string;
  readonly thinkingOption: string;
  readonly elapsedLabel: string;
  readonly tokenSummaryText: string;
  readonly styles: CardStyles;
}) {
  return (
    <View style={props.styles.metaRow}>
      <View style={props.styles.metaLeft}>
        <Text style={props.styles.modelText} numberOfLines={1}>
          {props.modelText}
        </Text>
        {props.thinkingOption ? (
          <View style={props.styles.thinkingBadge}>
            <Text style={props.styles.thinkingBadgeText}>{props.thinkingOption}</Text>
          </View>
        ) : null}
        {props.elapsedLabel ? (
          <Text style={props.styles.elapsedText}>{`· ${props.elapsedLabel}`}</Text>
        ) : null}
      </View>
      {props.tokenSummaryText ? (
        <Text style={props.styles.tokenText}>{props.tokenSummaryText}</Text>
      ) : null}
    </View>
  );
}

// 原因：扩展派发卡片可选 props 以接收服务端持久化 Token 只读 RPC 拉取器及跨端 openScreen 桥接回调（MOB001-T07）；业务背景：跨刷新/虚拟列表兜底回填与移动端三入口桥接；影响范围：SubagentTaskCard 与 index.client.tsx。
export type SubagentTaskCardProps = PluginTimelineItemProps & {
  readonly fetchPersistedUsage?: PersistedUsageFetcher;
  readonly openScreen?: (input: PluginOpenScreenInput) => void;
};

// 原因：扩展完成卡片可选 props 以接收跨端 openScreen 桥接回调（MOB001-T07）；业务背景：与 SubagentTaskCard 共用 SubagentOpenScreen 桥接逻辑；影响范围：SubagentResultCard 与 index.client.tsx。
export type SubagentResultCardProps = PluginTimelineItemProps & {
  readonly openScreen?: (input: PluginOpenScreenInput) => void;
};

export function selectSubagentLiveSnapshot(agent: PluginAgentSnapshot): PluginAgentSnapshot {
  const extra = agent as PluginAgentSnapshot & {
    readonly effectiveThinkingOptionId?: string | null;
    readonly runtimeInfo?: { readonly thinkingOptionId?: string | null } | null;
    readonly lastUsage?: unknown;
  };
  return {
    status: agent.status,
    title: agent.title,
    provider: agent.provider,
    model: agent.model,
    thinkingOptionId: agent.thinkingOptionId,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    workspaceId: agent.workspaceId,
    requiresAttention: agent.requiresAttention,
    attentionReason: agent.attentionReason,
    ...(extra.effectiveThinkingOptionId !== undefined
      ? { effectiveThinkingOptionId: extra.effectiveThinkingOptionId }
      : {}),
    ...(extra.runtimeInfo !== undefined ? { runtimeInfo: extra.runtimeInfo } : {}),
    ...(extra.lastUsage !== undefined ? { lastUsage: extra.lastUsage } : {}),
  } as PluginAgentSnapshot;
}

export function areSubagentLiveSnapshotsEqual(
  left: PluginAgentSnapshot | null,
  right: PluginAgentSnapshot | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const leftExtra = left as PluginAgentSnapshot & {
    readonly effectiveThinkingOptionId?: string | null;
    readonly runtimeInfo?: { readonly thinkingOptionId?: string | null } | null;
    readonly lastUsage?: unknown;
  };
  const rightExtra = right as PluginAgentSnapshot & {
    readonly effectiveThinkingOptionId?: string | null;
    readonly runtimeInfo?: { readonly thinkingOptionId?: string | null } | null;
    readonly lastUsage?: unknown;
  };
  return (
    left.status === right.status &&
    left.title === right.title &&
    left.provider === right.provider &&
    left.model === right.model &&
    left.thinkingOptionId === right.thinkingOptionId &&
    left.createdAt === right.createdAt &&
    left.updatedAt === right.updatedAt &&
    left.workspaceId === right.workspaceId &&
    left.requiresAttention === right.requiresAttention &&
    left.attentionReason === right.attentionReason &&
    leftExtra.effectiveThinkingOptionId === rightExtra.effectiveThinkingOptionId &&
    leftExtra.runtimeInfo?.thinkingOptionId === rightExtra.runtimeInfo?.thinkingOptionId &&
    Object.is(leftExtra.lastUsage, rightExtra.lastUsage)
  );
}

/**
 * 渲染写入父会话时间线的子 Agent 派发卡片：
 * 合并 `useAgent` 与共享完整快照 `useTrackedSubagent` 实时展示思考强度和 Token 明细，整卡点击直跳子会话。
 */
export function SubagentTaskCard(props: SubagentTaskCardProps) {
  const paseo = usePaseo();
  const parsed = subagentTaskDataSchema.safeParse(props.item.data);
  const childAgentId = parsed.success ? parsed.data.childAgentId : "";
  const liveAgent = useAgent(
    childAgentId,
    selectSubagentLiveSnapshot,
    areSubagentLiveSnapshotsEqual,
  );
  // 原因：透传 fetchPersistedUsage 并在 store 订阅回调中同步感知 lastKnownUsage 变化；业务背景：归档保留、完成卡联动与 RPC 兜底三层生效；影响范围：SubagentTaskCard。
  const trackedAgent = useTrackedSubagent(
    childAgentId,
    paseo,
    trackedAgentStore,
    props.fetchPersistedUsage,
  );
  // 原因：读取内存最后已知 Token 缓存供归档或刷新后回退展示；业务背景：修复顶部派发卡归档后 Token 空白；影响范围：SubagentTaskCard。
  const lastKnownUsage = getTrackedAgentLastKnownUsage(childAgentId);

  const colors = props.theme.colors;
  const compact = props.layout.compact;
  const compactOrMobile = isMobileOrCompact(props.layout); // 改动原因：移动端或紧凑视口走 SubagentOpenScreen 统一桥接，web+!compact 保持既有直跳零回归（MOB001-T07）；业务背景：TC-MOB001-SD-07；影响范围：SubagentTaskCard。
  const canNavigate = compactOrMobile
    ? typeof props.openScreen === "function"
    : canNavigateToSubagent(props.layout.platform, paseo, props.layout);
  const styles = useMemo(() => createSharedCardStyles(colors, compact), [colors, compact]);

  if (!parsed.success) return null;
  const data = parsed.data;
  const meta = resolveSubagentTaskCardMeta({ data, liveAgent, trackedAgent, lastKnownUsage });
  const accentColor = meta.isArchivedOrMissing
    ? colors.foregroundMuted
    : resolveToneColor(meta.statusMeta.tone, colors);

  // 原因：复用同一卡片内容并在原生无导航能力时渲染不可点击 View，避免保留死按钮语义；业务背景：移动端 P0 修复；影响范围：SubagentTaskCard。
  const cardBody = (
    <>
      <View style={styles.headerRow}>
        <View style={styles.titleGroup}>
          <Icon name="GitBranch" size={14} color={accentColor} />
          <Text style={styles.title} numberOfLines={1}>
            {meta.displayTitle}
          </Text>
        </View>
        <View style={styles.badge}>
          <Text style={[styles.badgeText, { color: accentColor }]}>{meta.statusMeta.label}</Text>
        </View>
      </View>

      <SubagentMetaRow
        modelText={meta.modelText}
        thinkingOption={meta.thinkingOption}
        elapsedLabel={meta.elapsedLabel}
        tokenSummaryText={meta.tokenSummaryText}
        styles={styles}
      />
    </>
  );

  if (!canNavigate) {
    return (
      <View style={[styles.card, { paddingVertical: 10, borderLeftColor: accentColor }]}>
        {cardBody}
      </View>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`打开子 Agent ${meta.displayTitle}`}
      style={[styles.card, { paddingVertical: 10, borderLeftColor: accentColor }]}
      onPress={() => {
        if (compactOrMobile) {
          // 改动原因：移动端/紧凑态通过 client.openScreen 统一打开 SubagentOpenScreen 并透传 parentAgentId 与 Host ID（MOB001-T07）；业务背景：DEC-MOB001-session-dock-03；影响范围：SubagentTaskCard。
          props.openScreen?.({
            screenId: SUBAGENT_OPEN_SCREEN_ID,
            params: buildSubagentOpenParams({
              agentId: data.childAgentId,
              parentAgentId: props.agentId,
              serverId: props.host.id,
              parentServerId: props.host.id,
              workspaceId: meta.workspaceId,
            }),
          });
          return;
        }
        navigateToSubagent(props.layout.platform, paseo, {
          serverId: props.host.id,
          agentId: data.childAgentId,
          workspaceId: meta.workspaceId,
        });
      }}
    >
      {cardBody}
    </Pressable>
  );
}

/**
 * 渲染写入父会话时间线的子 Agent 结束汇报卡片：
 * 优先使用落盘元数据，旧卡片缺失思考强度或 Token 明细时自动回退读取 `useTrackedSubagent`。
 */
export function SubagentResultCard(props: SubagentResultCardProps) {
  const paseo = usePaseo();
  const parsed = subagentResultDataSchema.safeParse(props.item.data);
  const childAgentId = parsed.success ? parsed.data.childAgentId : "";
  const liveAgent = useAgent(
    childAgentId,
    selectSubagentLiveSnapshot,
    areSubagentLiveSnapshotsEqual,
  );
  const trackedAgent = useTrackedSubagent(childAgentId, paseo);
  // 原因：读取共享内存 Token 缓存供历史缺失分项字段的旧完成卡回退；业务背景：与 SubagentTaskCard 共用同一缓存视图；影响范围：SubagentResultCard。
  const lastKnownUsage = getTrackedAgentLastKnownUsage(childAgentId);
  const [expanded, setExpanded] = useState(false);

  // 原因：提前解构完成卡自身落盘的 5 项 Token 原始数值与 finishedAt 用于稳定依赖数组；业务背景：遵循 React Hooks 规则并按完成时间防止旧完成卡覆盖较新用量；影响范围：SubagentResultCard。
  const persistedUsedTokens = parsed.success ? parsed.data.usedTokens : undefined;
  const persistedInputTokens = parsed.success ? parsed.data.inputTokens : undefined;
  const persistedCachedInputTokens = parsed.success ? parsed.data.cachedInputTokens : undefined;
  const persistedCacheWriteInputTokens = parsed.success
    ? parsed.data.cacheWriteInputTokens
    : undefined;
  const persistedOutputTokens = parsed.success ? parsed.data.outputTokens : undefined;
  const persistedFinishedAt = parsed.success ? parsed.data.finishedAt : undefined;

  // 原因：当完成卡携带落盘 Token 字段时附带 result-card 来源与 finishedAt 回填到 trackedAgentStore；业务背景：老会话即时补全派发卡 Token，同时禁止旧完成卡覆盖实时或更新完成卡用量；影响范围：SubagentResultCard 与 SubagentTaskCard。
  useEffect(() => {
    if (!childAgentId) return;
    recordTrackedAgentUsage(
      childAgentId,
      {
        contextWindowUsedTokens: persistedUsedTokens,
        inputTokens: persistedInputTokens,
        cachedInputTokens: persistedCachedInputTokens,
        cacheWriteInputTokens: persistedCacheWriteInputTokens,
        outputTokens: persistedOutputTokens,
      },
      {
        source: "result-card",
        finishedAt: persistedFinishedAt,
      },
    );
  }, [
    childAgentId,
    persistedUsedTokens,
    persistedInputTokens,
    persistedCachedInputTokens,
    persistedCacheWriteInputTokens,
    persistedOutputTokens,
    persistedFinishedAt,
  ]);

  const colors = props.theme.colors;
  const compact = props.layout.compact;
  const compactOrMobile = isMobileOrCompact(props.layout); // 改动原因：移动端或紧凑视口走 SubagentOpenScreen 统一桥接，web+!compact 保持既有直跳零回归（MOB001-T07）；业务背景：TC-MOB001-SD-07；影响范围：SubagentResultCard。
  const canNavigate = compactOrMobile
    ? typeof props.openScreen === "function"
    : canNavigateToSubagent(props.layout.platform, paseo, props.layout);
  const styles = useMemo(() => createSharedCardStyles(colors, compact), [colors, compact]);

  if (!parsed.success) return null;
  const data = parsed.data;
  const meta = resolveSubagentResultCardMeta({ data, liveAgent, trackedAgent, lastKnownUsage });

  const isFailed = data.status === "failed";
  const statusColor = isFailed ? colors.statusDanger : colors.statusSuccess;
  const statusIcon = isFailed ? "AlertCircle" : "CheckCircle2";
  const canToggleSummary = data.summary.length > 120 || data.summary.includes("\n");
  // 原因：仅当至少存在一个可用操作按钮时渲染 actionsRow，避免原生端隐藏「打开子会话」后留下空行距；业务背景：移动端 P0 修复；影响范围：SubagentResultCard。
  const showActionsRow = canNavigate || canToggleSummary;

  return (
    <View style={[styles.card, { paddingVertical: 11, borderLeftColor: statusColor }]}>
      <View style={styles.headerRow}>
        <View style={styles.titleGroup}>
          <Icon name={statusIcon} size={14} color={statusColor} />
          <Text style={styles.title} numberOfLines={1}>
            {meta.displayTitle}
          </Text>
        </View>
        <View style={styles.badge}>
          <Text style={[styles.badgeText, { color: statusColor }]}>{meta.statusMeta.label}</Text>
        </View>
      </View>

      <SubagentMetaRow
        modelText={meta.modelText}
        thinkingOption={meta.thinkingOption}
        elapsedLabel={meta.elapsedLabel}
        tokenSummaryText={meta.tokenSummaryText}
        styles={styles}
      />

      {data.summary ? (
        <Text style={styles.summary} numberOfLines={expanded ? undefined : 3}>
          {data.summary}
        </Text>
      ) : null}

      {showActionsRow ? (
        <View style={styles.actionsRow}>
          {canNavigate ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`打开子会话 ${meta.displayTitle}`}
              style={styles.actionButton}
              onPress={() => {
                if (compactOrMobile) {
                  // 改动原因：移动端/紧凑态通过 client.openScreen 统一打开 SubagentOpenScreen 并透传 parentAgentId 与 Host ID（MOB001-T07）；业务背景：DEC-MOB001-session-dock-03；影响范围：SubagentResultCard。
                  props.openScreen?.({
                    screenId: SUBAGENT_OPEN_SCREEN_ID,
                    params: buildSubagentOpenParams({
                      agentId: data.childAgentId,
                      parentAgentId: props.agentId,
                      serverId: props.host.id,
                      parentServerId: props.host.id,
                      workspaceId: meta.workspaceId,
                    }),
                  });
                  return;
                }
                navigateToSubagent(props.layout.platform, paseo, {
                  serverId: props.host.id,
                  agentId: data.childAgentId,
                  workspaceId: meta.workspaceId,
                });
              }}
            >
              <Text style={styles.actionText}>打开子会话</Text>
              <Icon name="ExternalLink" size={12} color={colors.accent} />
            </Pressable>
          ) : null}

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
      ) : null}
    </View>
  );
}
