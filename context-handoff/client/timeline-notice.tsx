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
import { resumeSilentNewSessionRpc } from "../shared/rpc";
import { contextHandoffSettings, DEFAULT_SETTINGS } from "../shared/settings";
import {
  handoffNoticeDataSchema,
  handoffPreviousReplyDataSchema,
  inPlaceHandoffNoticeDataSchema,
  messageHandoffActionDataSchema,
  usageLimitNoticeDataSchema,
} from "../shared/timeline";
import { getTimelineNoticeMetrics } from "./layout-metrics";
import {
  MANUAL_HANDOFF_SCREEN_ID,
  observeMessageHandoffActionRow,
  type TimelineTailEntryLike,
} from "./message-handoff-action";

export const HANDOFF_OPEN_SCREEN_ID = "context-handoff-open";

export interface SilentHandoffNoticeBridge {
  hasPendingNewSession: (agentId: string) => boolean;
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
      {isSilentReadyIncoming ? (
        <Text style={styles.meta}>
          已静默就绪，上下文已挂入输入框，请直接输入下一条消息；若原任务尚未结束可点击「立即自动继续」
        </Text>
      ) : null}
      {archiveHint ? <Text style={styles.meta}>{archiveHint}</Text> : null}
      <Text style={styles.meta} numberOfLines={2}>
        交接记录: {data.handoffFilePath}
      </Text>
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
          // 合并移动端适配：在 compact 模式下通过 hitSlop 扩充“打开原/新会话”按钮触控热区，保留 main 双向跳转文案；影响范围：HandoffNoticeRow 打开按钮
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
          accessibilityLabel={copyIdLabel}
          // 合并移动端适配：在 compact 模式下通过 hitSlop 扩充“复制 Agent ID”按钮触控热区，保留 main 双向复制文案；影响范围：HandoffNoticeRow 复制按钮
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
  const metrics = useMemo(() => getTimelineNoticeMetrics(props.layout.compact), [props.layout.compact]);
  const hitSlop = metrics.linkButtonHitSlop > 0 ? metrics.linkButtonHitSlop : undefined;

  if (!show || !parsed.success || matchedSeq === null) {
    return null;
  }

  return (
    <View style={{ flexDirection: "row", alignItems: "center", paddingTop: 2, paddingBottom: 4 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`从此节点 Fork (seq ${matchedSeq})`}
        hitSlop={hitSlop}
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
          gap: 5,
          ...(metrics.linkButtonMinHeight === undefined ? {} : { minHeight: metrics.linkButtonMinHeight }),
          paddingVertical: props.layout.compact ? metrics.linkButtonPaddingVertical : 3,
          paddingHorizontal: metrics.linkButtonPaddingHorizontal,
          borderRadius: 6,
          backgroundColor: colors.surface1,
          borderWidth: 1,
          borderColor: colors.border,
        }}
      >
        <Icon name="GitFork" size={12} color={colors.accent} />
        <Text style={{ color: colors.accent, fontSize: 11, fontWeight: "600" }}>从此节点 Fork</Text>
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
 * 原会话原地自动交接状态通知卡片（完成 / 未确认 / 失败）：
 * 保持同会话 ID、不归档原会话，支持一键复制交接归档路径。
 */
export function InPlaceHandoffNoticeRow(
  props: PluginTimelineItemProps<unknown>,
) {
  const toast = useToast();
  const parsed = inPlaceHandoffNoticeDataSchema.safeParse(props.item.data);
  const colors = props.theme.colors;
  const metrics = useMemo(() => getTimelineNoticeMetrics(props.layout.compact), [props.layout.compact]);
  const hitSlop = metrics.linkButtonHitSlop > 0 ? metrics.linkButtonHitSlop : undefined;

  if (!parsed.success) return null;
  const data = parsed.data;
  const borderColor =
    data.status === "completed" || data.status === "ready"
      ? colors.accent
      : data.status === "unconfirmed"
        ? colors.statusWarning
        : colors.statusDanger;
  const title =
    data.status === "ready"
      ? "原会话原地交接已就绪（静默待切换）"
      : data.status === "completed"
        ? data.mode === "native_switch"
          ? "原会话已原地交接：跨 Provider 原生切换"
          : "原会话已原地交接：/compact 压缩并续接"
        : data.status === "unconfirmed"
          ? "原会话自动交接未确认（未新建会话）"
          : "原会话自动交接失败（未新建会话）";
  const tokenLine =
    data.postCompactTokens !== undefined
      ? `压缩前 ${data.usedTokens.toLocaleString("en-US")} -> 压缩后 ${data.postCompactTokens.toLocaleString("en-US")} tokens · 目标 ${data.targetProviderModel}`
      : `用量 ${data.usedTokens.toLocaleString("en-US")} tokens · 目标 ${data.targetProviderModel}`;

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
        <Icon
          name={data.status === "completed" || data.status === "ready" ? "ArrowRightLeft" : "AlertTriangle"}
          size={14}
          color={borderColor}
        />
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", flexShrink: 1 }}>{title}</Text>
      </View>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{tokenLine}</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }} numberOfLines={3}>
        {`说明: ${data.reason}`}
      </Text>
      {data.handoffFilePath ? (
        <View style={{ gap: 4 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }} numberOfLines={2}>
            {`交接记录: ${data.handoffFilePath}`}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="复制交接文件路径"
            hitSlop={hitSlop}
            onPress={() => {
              void copyText(data.handoffFilePath)
                .then(() => toast.show("已复制交接文件路径", { variant: "success" }))
                .catch(() => toast.error("复制交接文件路径失败"));
            }}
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
 * 使用 @getpaseo/plugin/client/ui 原生 Markdown 渲染，提供「复制原文」与「收起 / 展开」（默认展开），截断时提示完整详档路径。
 */
export function HandoffPreviousReplyRow(props: PluginTimelineItemProps<unknown>) {
  const toast = useToast();
  const parsed = handoffPreviousReplyDataSchema.safeParse(props.item.data);
  const [expanded, setExpanded] = useState(true);
  const colors = props.theme.colors;
  const metrics = useMemo(() => getTimelineNoticeMetrics(props.layout.compact), [props.layout.compact]);
  const hitSlop = metrics.linkButtonHitSlop > 0 ? metrics.linkButtonHitSlop : undefined;

  if (!parsed.success) return null;
  const data = parsed.data;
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
            onPress={() => {
              void copyText(data.replyText)
                .then(() => toast.show("已复制上一轮回复原文", { variant: "success" }))
                .catch(() => toast.error("复制上一轮回复原文失败"));
            }}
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
              {expanded ? "收起" : "展开"}
            </Text>
          </Pressable>
        </View>
      </View>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{sourceMeta}</Text>
      {expanded ? (
        <View style={{ gap: 6 }}>
          <Markdown>{data.replyText}</Markdown>
          {data.truncated ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
              {data.fullTranscriptPath
                ? `内容超出 44KB 安全上限已截断，完整内容请查看详档: ${data.fullTranscriptPath}`
                : "内容超出 44KB 安全上限已截断，请打开原会话查看完整回复。"}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
