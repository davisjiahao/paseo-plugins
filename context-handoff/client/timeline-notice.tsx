import {
  type PluginClientContext,
  type PluginScreenProps,
  type PluginTimelineItemProps,
  usePaseo,
  useSettings,
} from "@getpaseo/plugin/client";
// 引入 Paseo ScrollView 以支持窄屏/矮屏纵向滚动并兼容宿主手势；引入移动端触控参数计算函数；影响范围：HandoffNoticeRow、HandoffPreviousReplyRow 与 HandoffOpenScreen
import { copyText, Icon, Markdown, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  dismissSilentInPlaceHandoffRpc,
  executeSilentInPlaceHandoffRpc,
  resumeSilentNewSessionRpc,
} from "../shared/rpc";
import { contextHandoffSettings, DEFAULT_SETTINGS } from "../shared/settings";
import {
  handoffNoticeDataSchema,
  handoffPreviousReplyDataSchema,
  inPlaceHandoffNoticeDataSchema,
  messageHandoffActionDataSchema,
  usageLimitNoticeDataSchema,
} from "../shared/timeline";
import {
  buildPreviousReplyPreview,
  COMPACT_INLINE_HIT_SLOP,
  formatCompactTokenCount,
  getTimelineNoticeMetrics,
  MESSAGE_HANDOFF_ACTION_MOBILE_HIT_SLOP,
  shouldCollapsePreviousReplyByDefault,
} from "./layout-metrics";
import {
  MANUAL_HANDOFF_SCREEN_ID,
  observeMessageHandoffActionRow,
  type TimelineTailEntryLike,
} from "./message-handoff-action";

export const HANDOFF_OPEN_SCREEN_ID = "context-handoff-open";

export {
  buildPreviousReplyPreview,
  COMPACT_INLINE_HIT_SLOP,
  formatCompactTokenCount,
  MESSAGE_HANDOFF_ACTION_MOBILE_HIT_SLOP,
  shouldCollapsePreviousReplyByDefault,
};

export interface SilentHandoffNoticeBridge {
  hasPendingNewSession: (agentId: string) => boolean;
  hasPendingInPlace?: (agentId: string) => boolean;
  getPendingInPlace?: (agentId: string) => {
    usedTokens: number;
    targetProviderModel: string;
    hookInterceptSupported?: boolean;
  } | null;
  isInPlaceBusy?: (agentId: string) => boolean;
  triggerPendingInPlace?: (
    agentId: string,
  ) => Promise<
    | { status: "dispatched" | "busy" }
    | { status: "disabled" | "not_found" | "blocked_attachments" | "error"; message: string; notified?: boolean }
    | void
  >;
  dismissPendingInPlace?: (agentId: string) => Promise<boolean>;
  hasSynced: () => boolean;
  subscribeState: (listener: () => void) => () => void;
}

/**
 * 渲染在旧主 Agent 时间线中的 Handoff 提示行，支持点击直接打开新会话或复制新 Agent ID / 交接文件路径。
 */
export function HandoffNoticeRow(
  props: PluginTimelineItemProps<unknown> & {
    client: PluginClientContext;
    silentHandoff?: SilentHandoffNoticeBridge;
  },
) {
  const toast = useToast();
  const parsed = handoffNoticeDataSchema.safeParse(props.item.data);
  const [resuming, setResuming] = useState(false);
  const [resumeDismissed, setResumeDismissed] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [, setSyncTick] = useState(0);

  useEffect(() => {
    if (!props.silentHandoff) return;
    return props.silentHandoff.subscribeState(() => {
      setSyncTick((tick) => tick + 1);
    });
  }, [props.silentHandoff]);

  const colors = props.theme.colors;
  // 按宿主 layout.compact 计算时间线按钮触控尺寸；业务背景：原 paddingVertical=4 仅约 24px 高；影响范围：HandoffNoticeRow 操作按钮
  const metrics = useMemo(() => getTimelineNoticeMetrics(props.layout.compact), [props.layout.compact]);
  const linkHitSlop = metrics.linkButtonHitSlop > 0 ? metrics.linkButtonHitSlop : undefined;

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
        // 窄屏下允许标题换行收缩，避免横向撑破时间线卡片；影响范围：HandoffNoticeRow 标题
        flexShrink: 1,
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
        // compact 下保障 >=44px 触控高度并居中对齐文字；影响范围：时间线“打开新会话/复制”按钮
        ...(metrics.linkButtonMinHeight === undefined ? {} : { minHeight: metrics.linkButtonMinHeight }),
        justifyContent: "center" as const,
        alignItems: "center" as const,
        paddingVertical: metrics.linkButtonPaddingVertical,
        paddingHorizontal: metrics.linkButtonPaddingHorizontal,
        borderRadius: 6,
        backgroundColor: colors.surface1,
      },
      linkText: {
        color: colors.accent,
        fontSize: 12,
        fontWeight: "600" as const,
      },
    }),
    [colors, metrics],
  );

  if (!parsed.success) return null;
  const data = parsed.data;
  // 区分旧会话上的正向跳转（指向新会话）与接力会话上的反向跳转（指向旧会话），复用同一组件渲染；业务背景：支持双向跳转且兼容无 direction 的旧记录；影响范围：HandoffNoticeRow 展示与跳转目标。
  const isIncoming =
    data.direction === "incoming" || (props.agentId === data.targetAgentId && data.sourceAgentId !== data.targetAgentId);
  const isSilentReadyIncoming = isIncoming && data.silentReady === true;
  const silentStillPending = props.silentHandoff
    ? !props.silentHandoff.hasSynced() || props.silentHandoff.hasPendingNewSession(props.agentId)
    : true;
  const showResumeButton = isSilentReadyIncoming && !resumeDismissed && silentStillPending;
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

  function handleResumeSilent(): void {
    if (resuming || typeof props.client.rpc !== "function") return;
    setResuming(true);
    void props.client
      .rpc(resumeSilentNewSessionRpc, { agentId: props.agentId })
      .then((res) => {
        if (res.ok) {
          setResumeDismissed(true);
          toast.show("已触发立即自动继续", { variant: "success" });
          return;
        }
        if (res.code === "already_started" || res.code === "not_found" || res.code === "archived") {
          setResumeDismissed(true);
          toast.show(res.error, { variant: "info" });
          return;
        }
        toast.error(res.error);
      })
      .catch((err) => {
        toast.error(`触发自动继续失败：${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        setResuming(false);
      });
  }

  const compact = props.layout.compact;
  const compactTokens = formatCompactTokenCount(data.usedTokens);
  const summaryLine = isIncoming
    ? `${data.sourceTitle ? `来自「${data.sourceTitle}」· ` : ""}${compactTokens} → 新会话 · ${data.targetProviderModel}`
    : `${compactTokens} · 已交接至新会话 · ${data.targetProviderModel}`;

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Icon name="ArrowRightLeft" size={14} color={colors.accent} />
        <Text style={styles.title} numberOfLines={1} ellipsizeMode="tail">
          {isIncoming ? "接力自上一会话 (Context Handoff)" : "上下文已自动交接 (Context Handoff)"}
        </Text>
      </View>
      <Text style={styles.meta} numberOfLines={compact ? 2 : 1} ellipsizeMode="tail">
        {summaryLine}
      </Text>
      {isSilentReadyIncoming ? (
        <Text style={styles.meta}>
          已静默就绪，上下文已挂入输入框，请直接输入下一条消息；若原任务尚未结束可点击「立即自动继续」
        </Text>
      ) : null}
      <View style={styles.actions}>
        {showResumeButton ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="立即自动继续"
            hitSlop={linkHitSlop}
            disabled={resuming}
            style={{
              ...styles.linkButton,
              backgroundColor: colors.accent,
              opacity: resuming ? 0.6 : 1,
            }}
            onPress={handleResumeSilent}
          >
            <Text style={{ ...styles.linkText, color: colors.accentForeground }}>
              {resuming ? "正在继续…" : "立即自动继续"}
            </Text>
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${openLabel} ${linkedAgentId}`}
          hitSlop={linkHitSlop}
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
          accessibilityLabel={detailsOpen ? "收起交接详情" : "展开交接详情"}
          hitSlop={compact ? COMPACT_INLINE_HIT_SLOP : linkHitSlop}
          style={{
            justifyContent: "center",
            alignItems: "center",
            paddingVertical: compact ? 6 : 4,
            paddingHorizontal: 8,
            borderRadius: 6,
          }}
          onPress={() => setDetailsOpen((prev) => !prev)}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
            {detailsOpen ? "收起 ▴" : "详情 ▾"}
          </Text>
        </Pressable>
      </View>
      {detailsOpen ? (
        <View style={{ gap: 6, paddingTop: 4, borderTopWidth: 1, borderTopColor: colors.border }}>
          <Text style={styles.meta}>
            {isIncoming
              ? `原会话 ${data.sourceAgentId}${data.sourceTitle ? ` (${data.sourceTitle})` : ""} · 用量 ${data.usedTokens.toLocaleString("en-US")} tokens · 模型 ${data.targetProviderModel}`
              : `用量 ${data.usedTokens.toLocaleString("en-US")} tokens · 新会话 ${data.targetAgentId} · 模型 ${data.targetProviderModel}`}
          </Text>
          {archiveHint ? <Text style={styles.meta}>{archiveHint}</Text> : null}
          <Text selectable style={styles.meta} numberOfLines={3}>
            交接记录: {data.handoffFilePath}
          </Text>
          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={copyIdLabel}
              hitSlop={linkHitSlop}
              style={styles.linkButton}
              onPress={() => handleCopy(linkedAgentId, copyIdToast)}
            >
              <Text style={styles.linkText}>{copyIdLabel}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="复制交接文件路径"
              hitSlop={linkHitSlop}
              style={styles.linkButton}
              onPress={() => handleCopy(data.handoffFilePath, "交接文件路径")}
            >
              <Text style={styles.linkText}>复制交接路径</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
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
  // 按 compact 状态计算辅助页内边距与主操作按钮触控尺寸（兼顾正向/反向 HandoffOpenScreen）；影响范围：HandoffOpenScreen
  const metrics = useMemo(() => getTimelineNoticeMetrics(layout.compact), [layout.compact]);
  const actionHitSlop = metrics.openScreenActionHitSlop > 0 ? metrics.openScreenActionHitSlop : undefined;

  useEffect(() => {
    if (agentId && navigation?.openAgent) {
      navigation.openAgent({ agentId });
    }
  }, [agentId, navigation]);

  return (
    // 使用 Paseo ScrollView 替代固定 View，防止窄屏/矮屏长路径与操作按钮被截断；影响范围：HandoffOpenScreen 全平台视图
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: metrics.openScreenPadding,
        gap: 12,
      }}
    >
      <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "600" }}>
        {isIncoming ? "Context Handoff 原会话" : "Context Handoff 目标会话"}
      </Text>
      {/* 移动端支持长按选词复制会话 ID，同时保留 main 正/反向会话标签文案；影响范围：HandoffOpenScreen 会话 ID 展示 */}
      <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
        {isIncoming ? "原会话 ID" : "新会话 ID"}: {agentId || "未知"}
      </Text>
      {isIncoming && sourceTitle ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>原会话标题: {sourceTitle}</Text>
      ) : null}
      {model ? (
        <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
          目标模型: {model}
        </Text>
      ) : null}
      {filePath ? (
        <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
          交接记录路径: {filePath}
        </Text>
      ) : null}
      {agentId ? (
        <Pressable
          accessibilityRole="button"
          hitSlop={actionHitSlop}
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
            // compact 下保障主按钮 >=44px 触控高度并居中对齐；影响范围：HandoffOpenScreen 底部主按钮
            ...(metrics.openScreenActionMinHeight === undefined
              ? {}
              : { minHeight: metrics.openScreenActionMinHeight }),
            justifyContent: "center",
            alignItems: "center",
            paddingVertical: metrics.openScreenActionPaddingVertical,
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
    </ScrollView>
  );
}

/**
 * 消息级「从此节点 Fork」动作行：
 * 结合 useSettings + usePaseo 仅对最近 N（默认 5）条已完成助手回复匹配 seq 并渲染跳转按钮。
 */
export function MessageHandoffActionRow(
  props: PluginTimelineItemProps<unknown> & { client: PluginClientContext },
) {
  const settings = useSettings(contextHandoffSettings);
  const paseo = usePaseo();
  const parsed = messageHandoffActionDataSchema.safeParse(props.item.data);

  const show =
    settings.status === "ready"
      ? settings.values.showMessageHandoffAction
      : DEFAULT_SETTINGS.showMessageHandoffAction;
  const count =
    settings.status === "ready"
      ? settings.values.messageHandoffActionCount
      : DEFAULT_SETTINGS.messageHandoffActionCount;

  const [matchedSeq, setMatchedSeq] = useState<number | null>(null);
  const actionSourceAgentId = parsed.success ? parsed.data.sourceAgentId : "";
  const actionTurnId = parsed.success ? parsed.data.turnId : "";
  const actionUpToSeq = parsed.success ? parsed.data.upToSeq : -1;

  useEffect(() => {
    if (!show || !parsed.success || !props.agentId || actionSourceAgentId !== props.agentId) {
      setMatchedSeq(null);
      return;
    }
    const timelineApi = paseo?.agents?.ref?.(props.agentId)?.timeline;
    if (!timelineApi || typeof timelineApi.refetch !== "function") {
      setMatchedSeq(null);
      return;
    }
    return observeMessageHandoffActionRow({
      agentId: props.agentId,
      count,
      targetSourceAgentId: actionSourceAgentId,
      targetTurnId: actionTurnId,
      targetUpToSeq: actionUpToSeq,
      refetch: (opts) =>
        timelineApi.refetch(opts) as Promise<{
          entries: readonly TimelineTailEntryLike[];
        }>,
      onMatchedSeqChange: setMatchedSeq,
    });
  }, [show, parsed.success, props.agentId, paseo, count, actionSourceAgentId, actionTurnId, actionUpToSeq]);

  const colors = props.theme.colors;
  const compact = props.layout.compact;

  if (!show || !parsed.success || matchedSeq === null) {
    return null;
  }

  return (
    <View style={{ flexDirection: "row", alignItems: "center", paddingTop: 1, paddingBottom: 2 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`从此节点 Fork (seq ${matchedSeq})`}
        // 移动端以轻视觉标签（~26px）配合外扩 hitSlop（上下各 9px）保留完整 >=44px 触控热区；桌面端保持 ~22px 淡色无框微标签。
        hitSlop={compact ? MESSAGE_HANDOFF_ACTION_MOBILE_HIT_SLOP : undefined}
        onPress={() => {
          props.client.openScreen({
            screenId: MANUAL_HANDOFF_SCREEN_ID,
            params: {
              sourceAgentId: actionSourceAgentId,
              upToSeq: String(matchedSeq),
            },
          });
        }}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingVertical: compact ? 4 : 2,
          paddingHorizontal: 6,
          borderRadius: 4,
          backgroundColor: "transparent",
        }}
      >
        <Icon name="GitFork" size={compact ? 12 : 11} color={colors.foregroundMuted} />
        <Text style={{ color: colors.foregroundMuted, fontSize: compact ? 12 : 11, fontWeight: "500" }}>
          从此节点 Fork
        </Text>
      </Pressable>
    </View>
  );
}

/**
 * 额度/配额触顶（usage_limit）时间线引导卡片：
 * 展示触顶原因与控制中心探活提示，并提供一键「避开当前 Provider Fork」快捷入口。
 */
export function UsageLimitNoticeRow(
  props: PluginTimelineItemProps<unknown> & { client: PluginClientContext },
) {
  const parsed = usageLimitNoticeDataSchema.safeParse(props.item.data);
  const colors = props.theme.colors;
  const metrics = useMemo(() => getTimelineNoticeMetrics(props.layout.compact), [props.layout.compact]);
  const hitSlop = metrics.linkButtonHitSlop > 0 ? metrics.linkButtonHitSlop : undefined;

  const styles = useMemo(
    () => ({
      container: {
        borderLeftWidth: 2,
        borderLeftColor: colors.statusWarning,
        paddingLeft: 12,
        paddingVertical: 6,
        marginVertical: 4,
        gap: 6,
      },
      header: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
      title: { color: colors.foreground, fontSize: 13, fontWeight: "600" as const, flexShrink: 1 },
      meta: { color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 },
      actionBtn: {
        alignSelf: "flex-start" as const,
        ...(metrics.linkButtonMinHeight === undefined ? {} : { minHeight: metrics.linkButtonMinHeight }),
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingVertical: metrics.linkButtonPaddingVertical,
        paddingHorizontal: metrics.linkButtonPaddingHorizontal,
        borderRadius: 6,
        backgroundColor: colors.accent,
      },
      actionText: { color: colors.accentForeground, fontSize: 12, fontWeight: "600" as const },
    }),
    [colors, metrics],
  );

  if (!parsed.success) return null;
  const data = parsed.data;
  const modelLabel = data.model ? `${data.provider}/${data.model}` : data.provider;

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Icon name="AlertTriangle" size={14} color={colors.statusWarning} />
        <Text style={styles.title}>模型额度或配额已触顶 (Usage Limit)</Text>
      </View>
      <Text style={styles.meta}>
        {`当前模型 ${modelLabel} · 用量 ${data.usedTokens.toLocaleString("en-US")} tokens（已跳过自动 Handoff 与 /compact）`}
      </Text>
      <Text style={styles.meta} numberOfLines={3}>
        {`原因: ${data.reason}`}
      </Text>
      <Text style={styles.meta}>
        {data.controlCenterAvailable
          ? "检测到本地控制中心在线 (127.0.0.1:3460)，可切号后重试，或点击下方按钮避开当前 Provider Fork。"
          : "建议切换至其他可用 Provider Fork 继续当前任务。"}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="避开当前 Provider Fork"
        hitSlop={hitSlop}
        style={styles.actionBtn}
        onPress={() => {
          props.client.openScreen({
            screenId: MANUAL_HANDOFF_SCREEN_ID,
            params: {
              sourceAgentId: data.agentId,
              avoidSourceAgent: "true",
            },
          });
        }}
      >
        <Icon name="GitFork" size={12} color={colors.accentForeground} />
        <Text style={styles.actionText}>避开当前 Provider Fork</Text>
      </Pressable>
    </View>
  );
}

/**
 * 原会话原地自动交接状态通知卡片（完成 / 就绪 / 未确认 / 失败）：
 * - completed：双端默认折叠成单行紧凑条，点「详情 ▾」再展开完整模型、说明与归档路径；
 * - ready：默认展开并内嵌同源「立即切换并续接」主操作按钮（不再 pending 时自动隐藏），次要归档收进「详情 ▾」；
 * - unconfirmed / failed：默认展开告警色高亮展示，确保异常不遗漏。
 */
export function InPlaceHandoffNoticeRow(
  props: PluginTimelineItemProps<unknown> & {
    client?: PluginClientContext;
    silentHandoff?: SilentHandoffNoticeBridge;
  },
) {
  const toast = useToast();
  const parsed = inPlaceHandoffNoticeDataSchema.safeParse(props.item.data);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [localBusy, setLocalBusy] = useState(false);
  const [localDone, setLocalDone] = useState(false);
  const [, setSyncTick] = useState(0);

  useEffect(() => {
    if (!props.silentHandoff) return;
    return props.silentHandoff.subscribeState(() => {
      setSyncTick((tick) => tick + 1);
    });
  }, [props.silentHandoff]);

  const colors = props.theme.colors;
  const compact = props.layout.compact;
  const metrics = useMemo(() => getTimelineNoticeMetrics(compact), [compact]);
  const hitSlop = metrics.linkButtonHitSlop > 0 ? metrics.linkButtonHitSlop : undefined;
  const inlineHitSlop = compact ? COMPACT_INLINE_HIT_SLOP : undefined;

  if (!parsed.success) return null;
  const data = parsed.data;
  const borderColor =
    data.status === "completed" || data.status === "ready"
      ? colors.accent
      : data.status === "unconfirmed"
        ? colors.statusWarning
        : colors.statusDanger;
  const tokenLine =
    data.postCompactTokens !== undefined
      ? `压缩前 ${data.usedTokens.toLocaleString("en-US")} -> 压缩后 ${data.postCompactTokens.toLocaleString("en-US")} tokens · 目标 ${data.targetProviderModel}`
      : `用量 ${data.usedTokens.toLocaleString("en-US")} tokens · 目标 ${data.targetProviderModel}`;

  function handleCopyPath(): void {
    void copyText(data.handoffFilePath)
      .then(() => toast.show("已复制交接文件路径", { variant: "success" }))
      .catch(() => toast.error("复制交接文件路径失败"));
  }

  // 完成态：双端默认折叠成单行紧凑条，点「详情 ▾」原地展开模型、说明与归档复制。
  if (data.status === "completed") {
    const usedCompact = formatCompactTokenCount(data.usedTokens);
    const postCompactLabel =
      data.postCompactTokens !== undefined
        ? formatCompactTokenCount(data.postCompactTokens)
        : "新上下文";
    const summaryText = compact
      ? `已原地续接 · ${usedCompact} → ${postCompactLabel}`
      : `已原地续接 · ${usedCompact} → ${postCompactLabel} · ${data.targetProviderModel}`;

    return (
      <View
        style={{
          borderLeftWidth: 2,
          borderLeftColor: borderColor,
          paddingLeft: 10,
          paddingVertical: compact ? 5 : 6,
          marginVertical: 3,
          gap: 6,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
            <Icon name="ArrowRightLeft" size={13} color={borderColor} />
            <Text
              style={{ color: colors.foreground, fontSize: 12, fontWeight: "500", flex: 1 }}
              numberOfLines={1}
              ellipsizeMode="tail"
            >
              {summaryText}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={detailsOpen ? "收起原地续接详情" : "展开原地续接详情"}
            hitSlop={inlineHitSlop}
            style={{ paddingVertical: 2, paddingHorizontal: 6, borderRadius: 4 }}
            onPress={() => setDetailsOpen((prev) => !prev)}
          >
            <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>
              {detailsOpen ? "收起 ▴" : "详情 ▾"}
            </Text>
          </Pressable>
        </View>
        {detailsOpen ? (
          <View style={{ gap: 6, paddingTop: 4, borderTopWidth: 1, borderTopColor: colors.border }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{tokenLine}</Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }} numberOfLines={3}>
              {`说明: ${data.reason}`}
            </Text>
            {data.handoffFilePath ? (
              <View style={{ gap: 4 }}>
                <Text selectable style={{ color: colors.foregroundMuted, fontSize: 12 }} numberOfLines={2}>
                  {`交接记录: ${data.handoffFilePath}`}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="复制交接文件路径"
                  hitSlop={hitSlop}
                  onPress={handleCopyPath}
                  style={{
                    alignSelf: "flex-start",
                    ...(metrics.linkButtonMinHeight === undefined ? {} : { minHeight: metrics.linkButtonMinHeight }),
                    justifyContent: "center",
                    alignItems: "center",
                    paddingVertical: metrics.linkButtonPaddingVertical,
                    paddingHorizontal: metrics.linkButtonPaddingHorizontal,
                    borderRadius: 6,
                    backgroundColor: colors.surface1,
                  }}
                >
                  <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>复制交接路径</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  }

  // 静默就绪态：
  // - 已切换或已忽略时收敛为安静单行历史摘要；
  // - 仍待切时一律以极简安静单行呈现（不再渲染大块绿色按钮墙）：
  //   * AGY（hookInterceptSupported === true）：提示下一条消息直接回车自动切换 + 右侧 [忽略] [详情 ▾]（展开详情可点立即切换或复制路径）；
  //   * 非 AGY（hookInterceptSupported !== true）：提示可在输入框底栏点「切换并发送」 + [立即切换] [忽略] [详情 ▾]。
  if (data.status === "ready") {
    const hasBridgePendingCheck = typeof props.silentHandoff?.hasPendingInPlace === "function";
    const hasSynced = Boolean(props.silentHandoff?.hasSynced());
    const hasPendingFromBridge = hasBridgePendingCheck
      ? props.silentHandoff!.hasPendingInPlace!(props.agentId)
      : false;
    const stillPending = hasBridgePendingCheck
      ? !hasSynced || hasPendingFromBridge
      : !localDone;

    const pendingEntry = props.silentHandoff?.getPendingInPlace?.(props.agentId) ?? null;
    const usedCompact = formatCompactTokenCount(pendingEntry?.usedTokens ?? data.usedTokens);
    if (!stillPending) {
      return (
        <View
          style={{
            borderLeftWidth: 2,
            borderLeftColor: colors.border,
            paddingLeft: 10,
            paddingVertical: compact ? 5 : 6,
            marginVertical: 3,
            gap: 6,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
              <Icon name="ArrowRightLeft" size={13} color={colors.foregroundMuted} />
              <Text
                style={{ color: colors.foregroundMuted, fontSize: 12, fontWeight: "500", flex: 1 }}
                numberOfLines={1}
                ellipsizeMode="tail"
              >
                {`原会话交接摘要已归档 · ${usedCompact}`}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={detailsOpen ? "收起交接详情" : "展开交接详情"}
              hitSlop={inlineHitSlop}
              style={{ paddingVertical: 2, paddingHorizontal: 6, borderRadius: 4 }}
              onPress={() => setDetailsOpen((prev) => !prev)}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
                {detailsOpen ? "收起 ▴" : "详情 ▾"}
              </Text>
            </Pressable>
          </View>
          {detailsOpen ? (
            <View style={{ gap: 6, paddingTop: 4, borderTopWidth: 1, borderTopColor: colors.border }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{tokenLine}</Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }} numberOfLines={3}>
                {`说明: ${data.reason}`}
              </Text>
              {data.handoffFilePath ? (
                <View style={{ gap: 4 }}>
                  <Text selectable style={{ color: colors.foregroundMuted, fontSize: 12 }} numberOfLines={2}>
                    {`交接记录: ${data.handoffFilePath}`}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="复制交接文件路径"
                    hitSlop={hitSlop}
                    onPress={handleCopyPath}
                    style={{
                      alignSelf: "flex-start",
                      ...(metrics.linkButtonMinHeight === undefined ? {} : { minHeight: metrics.linkButtonMinHeight }),
                      justifyContent: "center",
                      alignItems: "center",
                      paddingVertical: metrics.linkButtonPaddingVertical,
                      paddingHorizontal: metrics.linkButtonPaddingHorizontal,
                      borderRadius: 6,
                      backgroundColor: colors.surface1,
                    }}
                  >
                    <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>复制交接路径</Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      );
    }

    const hookInterceptSupported = pendingEntry?.hookInterceptSupported === true;
    const busy =
      localBusy ||
      (typeof props.silentHandoff?.isInPlaceBusy === "function" &&
        props.silentHandoff.isInPlaceBusy(props.agentId));
    const canTrigger =
      typeof props.silentHandoff?.triggerPendingInPlace === "function" ||
      typeof props.client?.rpc === "function";
    const canDismiss =
      typeof props.silentHandoff?.dismissPendingInPlace === "function" ||
      typeof props.client?.rpc === "function";
    let hasDraft = false;
    try {
      const comp =
        typeof props.client?.composers === "function"
          ? (props.client.composers({ agentId: props.agentId })[0] ?? null)
          : null;
      hasDraft = typeof comp?.prompt === "string" && comp.prompt.trim().length > 0;
    } catch {
      hasDraft = false;
    }
    const primaryLabel = busy ? "切换中…" : hasDraft ? "切换并发送" : "立即切换";
    const primaryA11yLabel = hasDraft ? "切换并发送" : "立即切换";
    const quietHint = hookInterceptSupported
      ? `${usedCompact} 摘要已备 · 下一条消息直接回车自动切换`
      : `${usedCompact} 摘要已备 · 可在输入框底栏点「切换并发送」`;

    async function handleTriggerSwitch(): Promise<void> {
      if (busy) return;
      if (typeof props.silentHandoff?.triggerPendingInPlace === "function") {
        setLocalBusy(true);
        try {
          const result = await props.silentHandoff.triggerPendingInPlace(props.agentId);
          // 桥接关闭/已失效且桥接侧未弹出 toast 时，由卡片侧补发清晰提示，避免点击静默无反应。
          if (
            result &&
            (result.status === "disabled" ||
              result.status === "not_found" ||
              result.status === "blocked_attachments" ||
              result.status === "error") &&
            !result.notified
          ) {
            if (result.status === "error") {
              toast.error(result.message);
            } else {
              toast.show(result.message, { variant: "warning" });
            }
          }
        } finally {
          setLocalBusy(false);
        }
        return;
      }
      if (typeof props.client?.rpc !== "function") return;
      setLocalBusy(true);
      try {
        const res = await props.client.rpc(executeSilentInPlaceHandoffRpc, { agentId: props.agentId });
        if (res.ok) {
          setLocalDone(true);
          toast.show("已发起原地交接并继续任务", { variant: "success" });
          return;
        }
        if (res.code === "not_found" || res.code === "archived" || res.code === "provider_changed") {
          setLocalDone(true);
        }
        toast.error(res.error);
      } catch (err) {
        toast.error(`原地交接失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setLocalBusy(false);
      }
    }

    async function handleDismissSwitch(): Promise<void> {
      if (busy) return;
      if (typeof props.silentHandoff?.dismissPendingInPlace === "function") {
        setLocalBusy(true);
        try {
          await props.silentHandoff.dismissPendingInPlace(props.agentId);
        } finally {
          setLocalBusy(false);
        }
        return;
      }
      if (typeof props.client?.rpc !== "function") return;
      setLocalBusy(true);
      try {
        await props.client.rpc(dismissSilentInPlaceHandoffRpc, { agentId: props.agentId });
        setLocalDone(true);
        toast.show("已忽略本次待切交接", { variant: "info" });
      } catch (err) {
        toast.error(`忽略原地交接失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setLocalBusy(false);
      }
    }

    return (
      <View
        style={{
          borderLeftWidth: 2,
          borderLeftColor: borderColor,
          paddingLeft: 10,
          paddingVertical: compact ? 5 : 6,
          marginVertical: 3,
          gap: 6,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
            <Icon name="ArrowRightLeft" size={13} color={borderColor} />
            <Text
              style={{ color: colors.foreground, fontSize: 12, fontWeight: "500", flex: 1 }}
              numberOfLines={1}
              ellipsizeMode="tail"
            >
              {quietHint}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? 4 : 6, flexShrink: 0 }}>
            {!hookInterceptSupported && canTrigger ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={primaryA11yLabel}
                hitSlop={inlineHitSlop}
                disabled={busy}
                onPress={() => void handleTriggerSwitch()}
                style={{
                  paddingVertical: 2,
                  paddingHorizontal: 6,
                  borderRadius: 4,
                  backgroundColor: colors.surface1,
                  opacity: busy ? 0.6 : 1,
                }}
              >
                <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>
                  {primaryLabel}
                </Text>
              </Pressable>
            ) : null}
            {canDismiss ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="忽略本次待切交接"
                hitSlop={inlineHitSlop}
                disabled={busy}
                onPress={() => void handleDismissSwitch()}
                style={{
                  paddingVertical: 2,
                  paddingHorizontal: 6,
                  borderRadius: 4,
                  opacity: busy ? 0.6 : 1,
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontWeight: "500" }}>
                  忽略
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={detailsOpen ? "收起交接详情" : "展开交接详情"}
              hitSlop={inlineHitSlop}
              style={{ paddingVertical: 2, paddingHorizontal: 6, borderRadius: 4 }}
              onPress={() => setDetailsOpen((prev) => !prev)}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
                {detailsOpen ? "收起 ▴" : "详情 ▾"}
              </Text>
            </Pressable>
          </View>
        </View>
        {detailsOpen ? (
          <View style={{ gap: 6, paddingTop: 4, borderTopWidth: 1, borderTopColor: colors.border }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{tokenLine}</Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }} numberOfLines={3}>
              {`说明: ${data.reason}`}
            </Text>
            {data.handoffFilePath ? (
              <Text selectable style={{ color: colors.foregroundMuted, fontSize: 12 }} numberOfLines={2}>
                {`交接记录: ${data.handoffFilePath}`}
              </Text>
            ) : null}
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              {hookInterceptSupported && canTrigger ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={primaryA11yLabel}
                  hitSlop={hitSlop}
                  disabled={busy}
                  onPress={() => void handleTriggerSwitch()}
                  style={{
                    ...(metrics.linkButtonMinHeight === undefined ? {} : { minHeight: metrics.linkButtonMinHeight }),
                    justifyContent: "center",
                    alignItems: "center",
                    paddingVertical: metrics.linkButtonPaddingVertical,
                    paddingHorizontal: metrics.linkButtonPaddingHorizontal,
                    borderRadius: 6,
                    backgroundColor: colors.surface1,
                    opacity: busy ? 0.6 : 1,
                  }}
                >
                  <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>
                    {primaryLabel}
                  </Text>
                </Pressable>
              ) : null}
              {data.handoffFilePath ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="复制交接文件路径"
                  hitSlop={hitSlop}
                  onPress={handleCopyPath}
                  style={{
                    ...(metrics.linkButtonMinHeight === undefined ? {} : { minHeight: metrics.linkButtonMinHeight }),
                    justifyContent: "center",
                    alignItems: "center",
                    paddingVertical: metrics.linkButtonPaddingVertical,
                    paddingHorizontal: metrics.linkButtonPaddingHorizontal,
                    borderRadius: 6,
                    backgroundColor: colors.surface1,
                  }}
                >
                  <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>复制交接路径</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}
      </View>
    );
  }

  // 未确认 / 失败态：默认展开告警高亮，确保异常一目了然不遗漏。
  const title =
    data.status === "unconfirmed"
      ? "原会话自动交接未确认（未新建会话）"
      : "原会话自动交接失败（未新建会话）";

  return (
    <View
      style={{
        borderLeftWidth: 2,
        borderLeftColor: borderColor,
        paddingLeft: 12,
        paddingVertical: 6,
        marginVertical: 4,
        gap: 6,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="AlertTriangle" size={14} color={borderColor} />
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", flexShrink: 1 }}>{title}</Text>
      </View>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{tokenLine}</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }} numberOfLines={3}>
        {`说明: ${data.reason}`}
      </Text>
      {data.handoffFilePath ? (
        <View style={{ gap: 4 }}>
          <Text selectable style={{ color: colors.foregroundMuted, fontSize: 12 }} numberOfLines={2}>
            {`交接记录: ${data.handoffFilePath}`}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="复制交接文件路径"
            hitSlop={hitSlop}
            onPress={handleCopyPath}
            style={{
              alignSelf: "flex-start",
              ...(metrics.linkButtonMinHeight === undefined ? {} : { minHeight: metrics.linkButtonMinHeight }),
              justifyContent: "center",
              alignItems: "center",
              paddingVertical: metrics.linkButtonPaddingVertical,
              paddingHorizontal: metrics.linkButtonPaddingHorizontal,
              borderRadius: 6,
              backgroundColor: colors.surface1,
            }}
          >
            <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>复制交接路径</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

/**
 * 路径 A1：新会话时间线「上一轮回复（承接自原会话）」Markdown 卡片。
 * - 长回复（移动端 >220 字或 >5 行；桌面端 >600 字或 >10 行）默认进入柔和预览折叠态，底部以纯 RN 3 层递进透明 View 呈现柔隐效果；
 * - 短回复直接完整展开；展开态底部同样提供「复制原文」与「收起回复 ▴」操作栏，长文阅毕无需回滚顶部。
 */
export function HandoffPreviousReplyRow(props: PluginTimelineItemProps<unknown>) {
  const toast = useToast();
  const parsed = handoffPreviousReplyDataSchema.safeParse(props.item.data);
  const compact = props.layout.compact;
  const initialExpanded = parsed.success
    ? !shouldCollapsePreviousReplyByDefault(parsed.data.replyText, compact)
    : true;
  const itemIdentityKey = parsed.success
    ? `${parsed.data.sourceAgentId}:${parsed.data.replyTimestamp ?? ""}:${parsed.data.replyText}`
    : "";
  const [expanded, setExpanded] = useState(initialExpanded);

  // 虚拟列表复用实例承载新条目或切换视口紧凑度时重置展开态，防止跨条目串态。
  useEffect(() => {
    setExpanded(initialExpanded);
  }, [itemIdentityKey, initialExpanded]);
  const colors = props.theme.colors;
  const metrics = useMemo(() => getTimelineNoticeMetrics(compact), [compact]);
  const hitSlop = metrics.linkButtonHitSlop > 0 ? metrics.linkButtonHitSlop : undefined;

  if (!parsed.success) return null;
  const data = parsed.data;
  const preview = buildPreviousReplyPreview(data.replyText, compact);
  const sourceMeta = [
    data.sourceTitle ? `来自「${data.sourceTitle}」` : `来自原会话 ${data.sourceAgentId}`,
    data.replyTimestamp ? data.replyTimestamp : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const buttonStyle = {
    ...(metrics.linkButtonMinHeight === undefined ? {} : { minHeight: metrics.linkButtonMinHeight }),
    justifyContent: "center" as const,
    alignItems: "center" as const,
    paddingVertical: metrics.linkButtonPaddingVertical,
    paddingHorizontal: metrics.linkButtonPaddingHorizontal,
    borderRadius: 6,
    backgroundColor: colors.surface1,
  };

  function handleCopyReply(): void {
    void copyText(data.replyText)
      .then(() => toast.show("已复制上一轮回复原文", { variant: "success" }))
      .catch(() => toast.error("复制上一轮回复原文失败"));
  }

  return (
    <View
      style={{
        borderLeftWidth: 2,
        borderLeftColor: colors.accent,
        paddingLeft: 12,
        paddingVertical: 8,
        marginVertical: 4,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
          <Icon name="FileText" size={14} color={colors.accent} />
          <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", flexShrink: 1 }}>
            上一轮回复（承接自原会话）
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="复制原文"
            hitSlop={hitSlop}
            style={buttonStyle}
            onPress={handleCopyReply}
          >
            <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>复制原文</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={expanded ? "收起上一轮回复" : "展开上一轮回复"}
            hitSlop={hitSlop}
            style={buttonStyle}
            onPress={() => setExpanded((prev) => !prev)}
          >
            <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>
              {expanded ? "收起 ▴" : "展开 ▾"}
            </Text>
          </Pressable>
        </View>
      </View>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{sourceMeta}</Text>
      {expanded ? (
        <View style={{ gap: 8 }}>
          <Markdown>{data.replyText}</Markdown>
          {data.truncated ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
              {data.fullTranscriptPath
                ? `内容超出 44KB 安全上限已截断，完整内容请查看详档: ${data.fullTranscriptPath}`
                : "内容超出 44KB 安全上限已截断，请打开原会话查看完整回复。"}
            </Text>
          ) : null}
          {/* 展开态底部同步提供复制与收起操作栏，避免长文阅读到底部后还需滚回顶部。 */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "flex-end",
              gap: 8,
              paddingTop: 6,
              borderTopWidth: 1,
              borderTopColor: colors.border,
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="底部复制原文"
              hitSlop={hitSlop}
              style={buttonStyle}
              onPress={handleCopyReply}
            >
              <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>复制原文</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="收起回复"
              hitSlop={hitSlop}
              style={buttonStyle}
              onPress={() => setExpanded(false)}
            >
              <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>收起回复 ▴</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <View style={{ gap: 6 }}>
          <View style={{ position: "relative", overflow: "hidden" }}>
            <Markdown>{preview.previewText}</Markdown>
            {/* 纯 RN 3 层递进透明度 View 叠层，实现跨平台底部柔隐效果（零 Web 专属渐变）。 */}
            <View
              pointerEvents="none"
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: 0,
              }}
            >
              <View style={{ height: 10, backgroundColor: colors.surface0, opacity: 0.28 }} />
              <View style={{ height: 12, backgroundColor: colors.surface0, opacity: 0.62 }} />
              <View style={{ height: 14, backgroundColor: colors.surface0, opacity: 0.92 }} />
            </View>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`展开完整回复（约 ${preview.charCount.toLocaleString("en-US")} 字）`}
            hitSlop={hitSlop}
            style={{
              ...buttonStyle,
              alignSelf: "flex-start",
            }}
            onPress={() => setExpanded(true)}
          >
            <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>
              {`展开完整回复（约 ${preview.charCount.toLocaleString("en-US")} 字）▾`}
            </Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}
