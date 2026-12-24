import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { BotEntry } from "../../shared/bots-teams";
import {
  extractDchatUrgentDisplayRef,
  filterDchatTwinUrgentItems,
  filterTaskFlowModel,
  formatDchatRelativeTime,
  isPerSessionTaskFlowCard,
  isTaskFlowCardSelected,
  stripLeadingIssueIdentifier,
  type DchatTwinSidebarSummary,
  type DchatTwinSummaryUrgentItem,
  type TaskFlowCard,
  type TaskFlowDailyItem,
  type TaskFlowGroup,
  type TaskFlowModel,
  type TaskFlowSessionRow,
  type TaskFlowStatusTone,
} from "../../shared/sidebar-task-flow";
import { MAX_REQUIREMENT_TEXT_LENGTH } from "../wizard/ai-workspace-model";
import type { AtriumPalette } from "./atrium-primitives";

export interface TaskFlowSidebarProps {
  readonly model: TaskFlowModel;
  readonly activeWorkspaceKey: string | null;
  readonly activeAgentKey?: string | null;
  readonly bots?: readonly BotEntry[];
  readonly openingChat?: boolean;
  readonly palette: AtriumPalette;
  /** 提交极简需求描述，由外层直调 startAiSessionPlanningRpc 创建空多仓并进入新规划会话；返回是否成功。 */
  readonly onSubmitNewRequirement: (requirementText: string) => Promise<boolean>;
  readonly onStartNewChat?: () => void;
  readonly onStartWeeklyReport?: () => void;
  readonly onNewBotSession?: (bot: BotEntry) => void;
  readonly onOpenBotDrawer?: (bot: BotEntry) => void;
  readonly onOpenDailyItem?: (item: TaskFlowDailyItem) => void;
  readonly onOpenCard: (card: TaskFlowCard) => void;
  readonly onOpenSession?: (card: TaskFlowCard, session: TaskFlowSessionRow) => void;
  readonly onSwitchToRepos: () => void;
  /** 可选：Work Hub D-Chat 数字分身跨插件只读摘要（缺失或 null 时 UI 100% 保持原样）。 */
  readonly dchatTwinSummary?: DchatTwinSidebarSummary | null;
  /** 可选：点击 D-Chat 待拍板卡片或值守入口时跳转 Work Hub D-Chat 轨道。 */
  readonly onOpenDchatTwin?: (dchatItemId?: string) => void;
}

export const DEFAULT_DAILY_VISIBLE_COUNT = 3;
export const DEFAULT_DCHAT_PREVIEW_COUNT = 3;

function resolveDchatTwinSubtitle(summary: DchatTwinSidebarSummary): string {
  const parts: string[] = [];
  if (summary.botBoundLabel) parts.push(summary.botBoundLabel);
  if (summary.windowDays) parts.push(`近${summary.windowDays}天窗`);
  if (summary.aiAutoDraftEnabled) parts.push("AI自动预起草");
  if (parts.length > 0) return parts.join(" · ");
  return summary.dmEnabled ? "私聊值守 · 只读摘要" : "跨插件值守 · 只读摘要";
}

const GROUP_ICON_BY_KEY: Readonly<Record<TaskFlowGroup["key"], string>> = {
  needs_me: "AlertCircle",
  ai_working: "Sparkles",
  delivered: "CheckCircle2",
  discussing: "MessageSquareText",
};

const DAILY_CATEGORY_LABEL: Readonly<Record<TaskFlowDailyItem["dailyCategory"], string>> = {
  weekly_report: "周报",
  quick_ask: "随手问",
  writing: "写作",
  bot: "Bot",
  general: "日常",
};

function formatExternalSourceLabel(source: string): string {
  if (source === "melos-hub") return "Melos";
  return source;
}

function resolveToneColor(tone: TaskFlowStatusTone, palette: AtriumPalette): string {
  switch (tone) {
    case "danger":
      return palette.danger;
    case "warning":
      return palette.warning;
    case "info":
      return palette.accent;
    case "success":
      return palette.success;
    case "muted":
    default:
      return palette.muted;
  }
}

function makeScopedKey(hostId: string, id: string): string {
  return `${encodeURIComponent(hostId)}:${id}`;
}

/**
 * V2 双轨任务流侧栏（严格适配 295px 侧栏实宽与 390×844 移动抽屉，零 HTML DOM，仅使用宿主白名单图标）。
 */
export function TaskFlowSidebar({
  model,
  activeWorkspaceKey,
  activeAgentKey = null,
  bots = [],
  openingChat = false,
  palette,
  onSubmitNewRequirement,
  onStartNewChat,
  onStartWeeklyReport,
  onNewBotSession,
  onOpenBotDrawer,
  onOpenDailyItem,
  onOpenCard,
  onOpenSession,
  onSwitchToRepos,
  dchatTwinSummary = null,
  onOpenDchatTwin,
}: TaskFlowSidebarProps) {
  const [composerOpen, setComposerOpen] = useState(false);
  const [requirementText, setRequirementText] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleToggleComposer = useCallback(() => {
    if (inFlightRef.current) return;
    setValidationError(null);
    setComposerOpen((prev) => !prev);
  }, []);

  const handleCancelComposer = useCallback(() => {
    if (inFlightRef.current) return;
    setRequirementText("");
    setValidationError(null);
    setComposerOpen(false);
  }, []);

  const handleSubmitRequirement = useCallback(async () => {
    if (inFlightRef.current) return;
    const trimmed = requirementText.trim();
    if (!trimmed) {
      setValidationError("请输入需求描述");
      return;
    }
    if (trimmed.length > MAX_REQUIREMENT_TEXT_LENGTH) {
      setValidationError(`需求描述最多 ${MAX_REQUIREMENT_TEXT_LENGTH} 字符`);
      return;
    }
    inFlightRef.current = true;
    setSubmitting(true);
    setValidationError(null);
    try {
      const ok = await onSubmitNewRequirement(trimmed);
      if (!mountedRef.current) return;
      if (ok) {
        setRequirementText("");
        setValidationError(null);
        setComposerOpen(false);
      }
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  }, [onSubmitNewRequirement, requirementText]);

  const [searchQuery, setSearchQuery] = useState("");
  const [dailyCollapsed, setDailyCollapsed] = useState(false);
  const [dailyShowAll, setDailyShowAll] = useState(false);
  const [botsPickerOpen, setBotsPickerOpen] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Readonly<Record<string, true>>>({});
  const [cooledExpanded, setCooledExpanded] = useState(false);
  const [collapsedMultiSessions, setCollapsedMultiSessions] = useState<
    Readonly<Record<string, true>>
  >({});

  const hasSearchQuery = searchQuery.trim().length > 0;
  const visibleModel = useMemo(
    () => filterTaskFlowModel(model, searchQuery),
    [model, searchQuery],
  );
  const dchatSummary =
    dchatTwinSummary &&
    dchatTwinSummary.version === 1 &&
    Array.isArray(dchatTwinSummary.urgentItems)
      ? dchatTwinSummary
      : null;
  // 直接执行轻量过滤（条目上限 50），避免新增额外 hook 槽位影响既有单测渲染桩
  const visibleDchatUrgentItems = dchatSummary
    ? filterDchatTwinUrgentItems(dchatSummary.urgentItems, searchQuery)
    : [];
  const previewDchatUrgentItems = visibleDchatUrgentItems.slice(0, DEFAULT_DCHAT_PREVIEW_COUNT);
  const showDchatTwinCard = Boolean(
    dchatSummary &&
      (dchatSummary.listening ||
        dchatSummary.pendingCount > 0 ||
        visibleDchatUrgentItems.length > 0),
  );
  // 研发任务流与「等我处理」分组严格只统计研发任务，不再混入 D-Chat 分身条目
  const showEmptyRdState = visibleModel.totalTasks === 0;

  const isDailyExpanded = hasSearchQuery || !dailyCollapsed;
  const visibleDailyItems =
    hasSearchQuery || dailyShowAll
      ? visibleModel.dailyItems
      : visibleModel.dailyItems.slice(0, DEFAULT_DAILY_VISIBLE_COUNT);
  const hiddenDailyCount = Math.max(
    0,
    visibleModel.dailyItems.length - DEFAULT_DAILY_VISIBLE_COUNT,
  );

  const toggleGroupCollapsed = (groupKey: TaskFlowGroup["key"]) => {
    setCollapsedGroups((prev) => {
      if (prev[groupKey]) {
        const next = { ...prev };
        delete next[groupKey];
        return next;
      }
      return { ...prev, [groupKey]: true };
    });
  };

  const toggleCardSessions = (cardKey: string) => {
    setCollapsedMultiSessions((prev) => {
      if (prev[cardKey]) {
        const next = { ...prev };
        delete next[cardKey];
        return next;
      }
      return { ...prev, [cardKey]: true };
    });
  };

  const renderDchatUrgentCard = (item: DchatTwinSummaryUrgentItem) => {
    const isStale = Boolean(dchatSummary?.stale);
    const toneColor = isStale
      ? palette.muted
      : item.level === "L2"
        ? palette.danger
        : item.level === "L1"
          ? palette.warning
          : palette.accent;
    const riskLabel =
      item.level === "L2" ? "L2 红线" : item.level === "L1" ? "L1 复核" : "L0";
    const rawRef =
      item.displayRef ||
      extractDchatUrgentDisplayRef(item) ||
      item.linkedIssueIdentifier ||
      null;
    const refToken = rawRef ? rawRef.replace(/^#/, "") : "";
    const titleHasRef = Boolean(
      rawRef &&
        (item.title.includes(rawRef) || (refToken.length >= 3 && item.title.includes(refToken))),
    );
    const rightRefTag = rawRef && !titleHasRef ? rawRef : null;
    const senderPart = item.senderName.trim();
    const relativeTime = formatDchatRelativeTime(item.updatedAt);
    const metaLabel = [senderPart, relativeTime, isStale ? "待刷新" : ""]
      .filter(Boolean)
      .join(" · ");
    // 仅展示真实 AI 研判/起草状态；idle 或缺省时严禁伪造 AI 标识
    const aiStatusBadge =
      item.aiDraftStatus === "ready"
        ? { label: "✦ AI已研判", color: isStale ? palette.muted : palette.accent }
        : item.aiDraftStatus === "generating"
          ? { label: "⏳ AI起草中", color: isStale ? palette.muted : palette.warning }
          : item.aiDraftStatus === "failed"
            ? { label: "⚠ 待重试", color: isStale ? palette.muted : palette.danger }
            : null;
    const a11ySuffix = [rightRefTag, senderPart, aiStatusBadge?.label].filter(Boolean).join(" ");
    return (
      <View
        key={`dchat-${item.id}`}
        style={[
          styles.dchatPreviewCard,
          isStale ? styles.cardDimmed : null,
          {
            borderColor: palette.guide,
            backgroundColor: palette.background,
          },
        ]}
      >
        <View style={[styles.cardAccentBar, { backgroundColor: toneColor }]} />
        <Pressable
          testID={`task-flow-dchat-urgent-${item.id}`}
          accessibilityRole="button"
          accessibilityLabel={`DChat ${riskLabel} ${item.title}${a11ySuffix ? ` ${a11ySuffix}` : ""}`}
          onPress={() => onOpenDchatTwin?.(item.id)}
          style={({ pressed }) => [
            styles.dchatCardPress,
            pressed ? { backgroundColor: palette.pressed } : null,
          ]}
        >
          <View style={styles.cardTopRow}>
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              style={[styles.cardTitle, { color: palette.foreground }]}
            >
              {item.title}
            </Text>
            <View style={styles.dchatTopRight}>
              {rightRefTag ? (
                <Text
                  testID={`task-flow-dchat-urgent-ref-${item.id}`}
                  numberOfLines={1}
                  style={[
                    styles.dchatRefTag,
                    {
                      color:
                        item.linkedIssueIdentifier && !item.displayRef
                          ? palette.accent
                          : palette.muted,
                    },
                  ]}
                >
                  {rightRefTag}
                </Text>
              ) : null}
              <View
                style={[
                  styles.dchatRiskChip,
                  { borderColor: toneColor, backgroundColor: palette.hover },
                ]}
              >
                <Text numberOfLines={1} style={[styles.dchatRiskChipText, { color: toneColor }]}>
                  {riskLabel}
                </Text>
              </View>
            </View>
          </View>
          <View style={styles.dchatMetaRow}>
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              style={[styles.dchatMetaText, { color: palette.muted }]}
            >
              {metaLabel}
            </Text>
            {aiStatusBadge ? (
              <Text
                testID={`task-flow-dchat-urgent-ai-${item.id}`}
                numberOfLines={1}
                style={[styles.dchatAiStatusText, { color: aiStatusBadge.color }]}
              >
                {aiStatusBadge.label}
              </Text>
            ) : null}
          </View>
        </Pressable>
      </View>
    );
  };

  const renderRdCard = (card: TaskFlowCard, dimmed = false) => {
    const isPerSessionCard = isPerSessionTaskFlowCard(card);
    const isSelected = isTaskFlowCardSelected(card, activeWorkspaceKey, activeAgentKey);
    const cardToneColor = resolveToneColor(card.statusTone, palette);
    const hasMultiSessions = card.sessions.length >= 2;
    const sessionsExpanded = hasSearchQuery || !collapsedMultiSessions[card.key];
    const displayTitle =
      card.issueIdentifier && card.rightTag === card.issueIdentifier
        ? stripLeadingIssueIdentifier(card.title, card.issueIdentifier)
        : card.title;

    return (
      <View
        key={card.key}
        style={[
          styles.cardShell,
          dimmed ? styles.cardDimmed : null,
          {
            borderColor: isSelected ? palette.accent : palette.guide,
            backgroundColor: isSelected ? palette.selected : palette.hover,
          },
        ]}
      >
        <View style={[styles.cardAccentBar, { backgroundColor: cardToneColor }]} />
        <View style={styles.cardInner}>
          <Pressable
            testID={
              isPerSessionCard
                ? `task-flow-card-${card.workspaceId}-${card.targetAgentId}`
                : `task-flow-card-${card.workspaceId}`
            }
            accessibilityRole="button"
            accessibilityLabel={`${displayTitle}，${card.statusText}`}
            onPress={() => onOpenCard(card)}
            style={({ pressed }) => [
              styles.cardMainPress,
              pressed ? { backgroundColor: palette.pressed } : null,
            ]}
          >
            <View style={styles.cardTopRow}>
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={[styles.cardTitle, { color: palette.foreground }]}
              >
                {displayTitle}
              </Text>
              {card.rightTag ? (
                <Text
                  numberOfLines={1}
                  style={[
                    styles.cardRightTag,
                    {
                      color:
                        card.progressPercent !== undefined ? palette.accent : palette.muted,
                    },
                  ]}
                >
                  {card.rightTag}
                </Text>
              ) : null}
            </View>

            <View style={styles.cardBottomRow}>
              {card.externalSource ? (
                <View
                  testID={`task-flow-external-source-${card.workspaceId}`}
                  style={[
                    styles.externalSourceBadge,
                    {
                      borderColor: palette.guide,
                      backgroundColor: palette.background,
                    },
                  ]}
                >
                  <Icon name="ExternalLink" size={9} color={palette.accent} />
                  <Text
                    numberOfLines={1}
                    style={[styles.externalSourceBadgeText, { color: palette.accent }]}
                  >
                    {formatExternalSourceLabel(card.externalSource)}
                  </Text>
                </View>
              ) : null}
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={[styles.cardStatusText, { color: cardToneColor }]}
              >
                {card.externalSource && card.issueIdentifier && card.rightTag !== card.issueIdentifier
                  ? `${card.issueIdentifier} · ${card.statusText}`
                  : card.statusText}
              </Text>
            </View>

            {card.progressPercent !== undefined ? (
              <View style={[styles.progressTrack, { backgroundColor: palette.guide }]}>
                <View
                  style={[
                    styles.progressFill,
                    {
                      width: `${Math.max(4, Math.min(100, card.progressPercent))}%`,
                      backgroundColor: palette.accent,
                    },
                  ]}
                />
              </View>
            ) : null}
          </Pressable>

          {hasMultiSessions ? (
            <View style={[styles.subSessionWrap, { borderTopColor: palette.guide }]}>
              <Pressable
                testID={`task-flow-card-sessions-toggle-${card.workspaceId}`}
                accessibilityRole="button"
                accessibilityLabel={`${sessionsExpanded ? "收起" : "展开"} ${card.sessions.length} 个会话`}
                disabled={hasSearchQuery}
                onPress={() => toggleCardSessions(card.key)}
                style={({ pressed }) => [
                  styles.subSessionToggle,
                  pressed ? { backgroundColor: palette.pressed } : null,
                ]}
              >
                <Icon
                  name={sessionsExpanded ? "ChevronDown" : "ChevronRight"}
                  size={11}
                  color={palette.muted}
                />
                <Text numberOfLines={1} style={[styles.subSessionToggleText, { color: palette.muted }]}>
                  {card.sessions.length} 个会话
                </Text>
              </Pressable>

              {sessionsExpanded ? (
                <View style={styles.subSessionList}>
                  {card.sessions.map((session) => {
                    const sessionKey = makeScopedKey(session.hostId, session.agentId);
                    const isSessionActive = activeAgentKey === sessionKey;
                    const sessionToneColor = resolveToneColor(session.statusTone, palette);
                    return (
                      <Pressable
                        key={session.agentId}
                        testID={`task-flow-subsession-${session.agentId}`}
                        accessibilityRole="button"
                        accessibilityLabel={`${session.isPrimary ? "主会话 " : ""}${session.title}，${session.statusLabel}`}
                        onPress={() => onOpenSession?.(card, session)}
                        style={({ pressed }) => [
                          styles.subSessionRow,
                          isSessionActive
                            ? { backgroundColor: palette.selected }
                            : pressed
                              ? { backgroundColor: palette.pressed }
                              : null,
                        ]}
                      >
                        <View
                          style={[
                            styles.sessionDot,
                            { backgroundColor: sessionToneColor },
                          ]}
                        />
                        <Text
                          numberOfLines={1}
                          ellipsizeMode="tail"
                          style={[styles.subSessionTitle, { color: palette.foreground }]}
                        >
                          {session.title}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={[styles.subSessionStatus, { color: sessionToneColor }]}
                        >
                          {session.statusLabel}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      </View>
    );
  };

  return (
    <View testID="task-flow-sidebar" style={styles.container}>
      <View style={[styles.topControls, { borderBottomColor: palette.guide }]}>
        <View style={styles.ctaRow}>
          <Pressable
            testID="task-flow-new-requirement-btn"
            accessibilityRole="button"
            accessibilityLabel="新研发任务"
            accessibilityState={{ expanded: composerOpen, disabled: submitting }}
            disabled={submitting}
            onPress={handleToggleComposer}
            style={({ pressed }) => [
              styles.primaryCta,
              {
                backgroundColor: pressed ? palette.pressed : palette.accent,
                opacity: submitting ? 0.65 : 1,
              },
            ]}
          >
            <Icon name="Plus" size={13} color={palette.accentForeground} />
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              style={[styles.primaryCtaText, { color: palette.accentForeground }]}
            >
              新研发任务
            </Text>
          </Pressable>

          <Pressable
            testID="task-flow-new-chat-btn"
            accessibilityRole="button"
            accessibilityLabel="随手聊"
            disabled={openingChat}
            onPress={() => onStartNewChat?.()}
            style={({ pressed }) => [
              styles.secondaryCta,
              {
                borderColor: palette.guide,
                backgroundColor: pressed ? palette.pressed : palette.hover,
                opacity: openingChat ? 0.6 : 1,
              },
            ]}
          >
            <Icon name="MessageSquarePlus" size={13} color={palette.accent} />
            <Text
              numberOfLines={1}
              style={[styles.secondaryCtaText, { color: palette.foreground }]}
            >
              随手聊
            </Text>
          </Pressable>
        </View>

        {composerOpen ? (
          <View
            testID="task-flow-requirement-composer"
            style={[
              styles.composerCard,
              { borderColor: palette.guide, backgroundColor: palette.hover },
            ]}
          >
            <TextInput
              testID="task-flow-requirement-input"
              accessibilityLabel="描述新需求"
              value={requirementText}
              onChangeText={(text) => {
                setRequirementText(text);
                if (validationError) setValidationError(null);
              }}
              placeholder="一句话描述需求（AI 自动判单/多仓，0 秒只读对话）..."
              placeholderTextColor={palette.muted}
              multiline
              numberOfLines={3}
              editable={!submitting}
              style={[
                styles.composerInput,
                {
                  borderColor: validationError ? palette.danger : palette.guide,
                  backgroundColor: palette.background,
                  color: palette.foreground,
                },
              ]}
            />
            {validationError ? (
              <Text
                testID="task-flow-requirement-error"
                style={[styles.composerError, { color: palette.danger }]}
              >
                {validationError}
              </Text>
            ) : null}
            <View style={styles.composerActions}>
              <Pressable
                testID="task-flow-requirement-cancel-btn"
                accessibilityRole="button"
                accessibilityLabel="取消新建需求"
                disabled={submitting}
                onPress={handleCancelComposer}
                style={({ pressed }) => [
                  styles.composerCancelBtn,
                  {
                    borderColor: palette.guide,
                    backgroundColor: pressed ? palette.pressed : palette.background,
                    opacity: submitting ? 0.5 : 1,
                  },
                ]}
              >
                <Text style={[styles.composerCancelText, { color: palette.muted }]}>
                  取消
                </Text>
              </Pressable>
              <Pressable
                testID="task-flow-requirement-submit-btn"
                accessibilityRole="button"
                accessibilityLabel="直接开始规划"
                accessibilityState={{ disabled: submitting }}
                disabled={submitting}
                onPress={() => void handleSubmitRequirement()}
                style={({ pressed }) => [
                  styles.composerSubmitBtn,
                  {
                    backgroundColor: pressed ? palette.pressed : palette.accent,
                    opacity: submitting ? 0.65 : 1,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[styles.composerSubmitText, { color: palette.accentForeground }]}
                >
                  {submitting ? "正在创建..." : "直接开始规划"}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        <View
          style={[
            styles.searchBox,
            {
              borderColor: palette.guide,
              backgroundColor: palette.hover,
            },
          ]}
        >
          <Icon name="Search" size={12} color={palette.muted} />
          <TextInput
            testID="task-flow-search-input"
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder="搜索任务 / 单号 / 会话 / Bot"
            placeholderTextColor={palette.muted}
            style={[styles.searchInput, { color: palette.foreground }]}
          />
          {searchQuery ? (
            <Pressable
              testID="task-flow-search-clear-btn"
              accessibilityRole="button"
              accessibilityLabel="清空搜索"
              hitSlop={10}
              onPress={() => setSearchQuery("")}
            >
              <Icon name="X" size={12} color={palette.muted} />
            </Pressable>
          ) : null}
        </View>
      </View>

      <View testID="task-flow-scroll-region" style={styles.scrollRegion}>
        <ScrollView style={styles.listScroll} contentContainerStyle={styles.listContent}>
        {/* 可折叠「快捷对话 · Bots」区 */}
        <View
          testID="task-flow-daily-section"
          style={[
            styles.dailySection,
            { borderColor: palette.guide, backgroundColor: palette.background },
          ]}
        >
          <Pressable
            testID="task-flow-daily-toggle-btn"
            accessibilityRole="button"
            accessibilityLabel={`${isDailyExpanded ? "收起" : "展开"}快捷对话与 Bots`}
            disabled={hasSearchQuery}
            onPress={() => setDailyCollapsed((prev) => !prev)}
            style={({ pressed }) => [
              styles.sectionHeaderPress,
              pressed ? { backgroundColor: palette.pressed } : null,
            ]}
          >
            <View style={styles.groupHeaderLeft}>
              <Icon
                name={isDailyExpanded ? "ChevronDown" : "ChevronRight"}
                size={12}
                color={palette.muted}
              />
              <Icon name="Sparkles" size={12} color={palette.accent} />
              <Text
                numberOfLines={1}
                style={[styles.groupTitle, { color: palette.foreground }]}
              >
                快捷对话 · Bots
              </Text>
              <View
                style={[
                  styles.countBadge,
                  { backgroundColor: palette.hover, borderColor: palette.guide },
                ]}
              >
                <Text style={[styles.countBadgeText, { color: palette.muted }]}>
                  {visibleModel.dailyItems.length}
                </Text>
              </View>
            </View>
          </Pressable>

          {isDailyExpanded ? (
            <View style={styles.dailyBody}>
              <View style={styles.quickChipRow}>
                <Pressable
                  testID="task-flow-chip-weekly-report"
                  accessibilityRole="button"
                  accessibilityLabel="写周报"
                  disabled={openingChat}
                  onPress={() => (onStartWeeklyReport ? onStartWeeklyReport() : onStartNewChat?.())}
                  style={({ pressed }) => [
                    styles.quickChip,
                    {
                      borderColor: palette.guide,
                      backgroundColor: pressed ? palette.pressed : palette.hover,
                    },
                  ]}
                >
                  <Icon name="SquarePen" size={11} color={palette.accent} />
                  <Text numberOfLines={1} style={[styles.quickChipText, { color: palette.foreground }]}>
                    写周报
                  </Text>
                </Pressable>

                <Pressable
                  testID="task-flow-chip-quick-ask"
                  accessibilityRole="button"
                  accessibilityLabel="随手问"
                  disabled={openingChat}
                  onPress={() => onStartNewChat?.()}
                  style={({ pressed }) => [
                    styles.quickChip,
                    {
                      borderColor: palette.guide,
                      backgroundColor: pressed ? palette.pressed : palette.hover,
                    },
                  ]}
                >
                  <Icon name="MessageSquareText" size={11} color={palette.accent} />
                  <Text numberOfLines={1} style={[styles.quickChipText, { color: palette.foreground }]}>
                    随手问
                  </Text>
                </Pressable>

                <Pressable
                  testID="task-flow-chip-bots"
                  accessibilityRole="button"
                  accessibilityLabel="展开 Bots 列表"
                  onPress={() => setBotsPickerOpen((prev) => !prev)}
                  style={({ pressed }) => [
                    styles.quickChip,
                    {
                      borderColor: botsPickerOpen ? palette.accent : palette.guide,
                      backgroundColor: botsPickerOpen
                        ? palette.selected
                        : pressed
                          ? palette.pressed
                          : palette.hover,
                    },
                  ]}
                >
                  <Icon name="Bot" size={11} color={palette.accent} />
                  <Text numberOfLines={1} style={[styles.quickChipText, { color: palette.foreground }]}>
                    Bots
                  </Text>
                  <Icon
                    name={botsPickerOpen ? "ChevronDown" : "ChevronRight"}
                    size={10}
                    color={palette.muted}
                  />
                </Pressable>
              </View>

              {botsPickerOpen ? (
                <View
                  testID="task-flow-bots-list"
                  style={[
                    styles.botsDropdown,
                    { borderColor: palette.guide, backgroundColor: palette.hover },
                  ]}
                >
                  {bots.length === 0 ? (
                    <Text style={[styles.dailyEmptyText, { color: palette.muted }]}>
                      暂无可用 Bot
                    </Text>
                  ) : (
                    bots.map((bot) => (
                      <View key={bot.id} style={styles.botItemShell}>
                        <Pressable
                          testID={`task-flow-bot-item-${bot.id}`}
                          accessibilityRole="button"
                          accessibilityLabel={`与 ${bot.name} 开启新会话`}
                          disabled={openingChat}
                          onPress={() => {
                            setBotsPickerOpen(false);
                            onNewBotSession?.(bot);
                          }}
                          style={({ pressed }) => [
                            styles.botItemRow,
                            pressed ? { backgroundColor: palette.pressed } : null,
                          ]}
                        >
                          <Icon name="Bot" size={11} color={palette.accent} />
                          <Text
                            numberOfLines={1}
                            ellipsizeMode="tail"
                            style={[styles.botItemTitle, { color: palette.foreground }]}
                          >
                            {bot.name}
                          </Text>
                          {bot.defaultTrack === "rd" ? (
                            <Text numberOfLines={1} style={[styles.botItemBadge, { color: palette.accent }]}>
                              研发流
                            </Text>
                          ) : bot.badgeText ? (
                            <Text numberOfLines={1} style={[styles.botItemBadge, { color: palette.muted }]}>
                              {bot.badgeText}
                            </Text>
                          ) : null}
                        </Pressable>
                        {onOpenBotDrawer ? (
                          <Pressable
                            testID={`task-flow-bot-config-${bot.id}`}
                            accessibilityRole="button"
                            accessibilityLabel={`配置 ${bot.name} 归属轨道与详情`}
                            hitSlop={6}
                            onPress={() => {
                              setBotsPickerOpen(false);
                              onOpenBotDrawer(bot);
                            }}
                            style={({ pressed }) => [
                              styles.botItemConfigBtn,
                              pressed ? { backgroundColor: palette.pressed } : null,
                            ]}
                          >
                            <Icon name="MoreHorizontal" size={11} color={palette.muted} />
                          </Pressable>
                        ) : null}
                      </View>
                    ))
                  )}
                </View>
              ) : null}

              {visibleDailyItems.length === 0 ? (
                <Text style={[styles.dailyEmptyText, { color: palette.muted }]}>
                  {hasSearchQuery ? "无匹配的快捷对话" : "暂无快捷对话，点上方快捷入口开聊"}
                </Text>
              ) : (
                <View style={styles.dailyList}>
                  {visibleDailyItems.map((item) => {
                    const itemAgentKey = makeScopedKey(item.hostId, item.agentId);
                    const isItemSelected = activeAgentKey === itemAgentKey;
                    const itemToneColor = resolveToneColor(item.statusTone, palette);
                    const iconName =
                      item.dailyCategory === "bot"
                        ? "Bot"
                        : item.dailyCategory === "weekly_report"
                          ? "SquarePen"
                          : "MessageSquareText";
                    const metaTag =
                      item.status === "running" ||
                      item.status === "initializing" ||
                      item.status === "error" ||
                      item.statusTone === "danger" ||
                      item.statusTone === "warning"
                        ? item.statusLabel
                        : item.botName || DAILY_CATEGORY_LABEL[item.dailyCategory];
                    return (
                      <Pressable
                        key={item.key}
                        testID={`task-flow-daily-item-${item.agentId}`}
                        accessibilityRole="button"
                        accessibilityLabel={`${item.title}，${metaTag}`}
                        onPress={() => onOpenDailyItem?.(item)}
                        style={({ pressed }) => [
                          styles.dailyRow,
                          isItemSelected
                            ? { backgroundColor: palette.selected, borderColor: palette.accent }
                            : pressed
                              ? { backgroundColor: palette.pressed, borderColor: palette.guide }
                              : { backgroundColor: palette.hover, borderColor: "transparent" },
                        ]}
                      >
                        <Icon name={iconName} size={12} color={itemToneColor} />
                        <View style={styles.dailyRowContent}>
                          <Text
                            numberOfLines={1}
                            ellipsizeMode="tail"
                            style={[styles.dailyRowTitle, { color: palette.foreground }]}
                          >
                            {item.title}
                          </Text>
                          <Text
                            numberOfLines={1}
                            ellipsizeMode="tail"
                            style={[styles.dailyRowMeta, { color: itemToneColor }]}
                          >
                            {metaTag}
                          </Text>
                        </View>
                        {item.issueIdentifier || item.relativeTime ? (
                          <View style={styles.dailyRowRight}>
                            {item.issueIdentifier ? (
                              <Text
                                testID={`task-flow-daily-issue-${item.agentId}`}
                                numberOfLines={1}
                                ellipsizeMode="tail"
                                style={[styles.dailyRowTime, { color: palette.muted }]}
                              >
                                {item.issueIdentifier}
                              </Text>
                            ) : null}
                            {item.relativeTime ? (
                              <Text
                                testID={`task-flow-daily-time-${item.agentId}`}
                                numberOfLines={1}
                                style={[styles.dailyRowTime, { color: palette.muted }]}
                              >
                                {item.relativeTime}
                              </Text>
                            ) : null}
                          </View>
                        ) : null}
                      </Pressable>
                    );
                  })}
                </View>
              )}

              {!hasSearchQuery && hiddenDailyCount > 0 ? (
                <Pressable
                  testID="task-flow-daily-expand-all-btn"
                  accessibilityRole="button"
                  accessibilityLabel={dailyShowAll ? "收起部分快捷对话" : "展开全部快捷对话"}
                  onPress={() => setDailyShowAll((prev) => !prev)}
                  style={({ pressed }) => [
                    styles.inlineToggleBtn,
                    pressed ? { backgroundColor: palette.pressed } : null,
                  ]}
                >
                  <Icon
                    name={dailyShowAll ? "ChevronDown" : "ChevronRight"}
                    size={11}
                    color={palette.muted}
                  />
                  <Text style={[styles.inlineToggleText, { color: palette.muted }]}>
                    {dailyShowAll
                      ? "收起快捷对话"
                      : `展开全部（${visibleModel.dailyItems.length} 条）`}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

        </View>

        {/* 独立「个人数字分身」微卡片（从 Bots 卡片剥离，位于 Bots 与研发任务流之间） */}
        {showDchatTwinCard && dchatSummary ? (
          <View
            testID="task-flow-dchat-twin-card"
            style={[
              styles.dchatTwinCard,
              dchatSummary.stale ? styles.cardDimmed : null,
              {
                borderColor: palette.guide,
                backgroundColor: palette.hover,
              },
            ]}
          >
            <Pressable
              testID="task-flow-dchat-twin-entry"
              accessibilityRole="button"
              accessibilityLabel={`个人数字分身，${dchatSummary.stale ? "待刷新" : dchatSummary.listening ? "值守中" : "待拍板"}，未处理 ${dchatSummary.pendingCount} 项`}
              onPress={() => onOpenDchatTwin?.()}
              style={({ pressed }) => [
                styles.dchatTwinHeader,
                pressed ? { backgroundColor: palette.pressed } : null,
              ]}
            >
              <View
                style={[
                  styles.dchatPulseRing,
                  {
                    borderColor: dchatSummary.stale
                      ? palette.guide
                      : dchatSummary.listening
                        ? palette.success
                        : palette.warning,
                  },
                ]}
              >
                <View
                  style={[
                    styles.dchatPulseDot,
                    {
                      backgroundColor: dchatSummary.stale
                        ? palette.muted
                        : dchatSummary.listening
                          ? palette.success
                          : palette.warning,
                    },
                  ]}
                />
              </View>
              <View style={styles.dchatTwinHeaderText}>
                <Text
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  style={[
                    styles.dchatTwinTitle,
                    { color: dchatSummary.stale ? palette.muted : palette.foreground },
                  ]}
                >
                  {dchatSummary.stale
                    ? "✦ 个人数字分身 · 待刷新"
                    : dchatSummary.listening
                      ? "✦ 个人数字分身 · 值守中"
                      : "✦ 个人数字分身 · 待拍板"}
                </Text>
                <Text
                  testID="task-flow-dchat-twin-subtitle"
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  style={[styles.dchatTwinSubtitle, { color: palette.muted }]}
                >
                  {resolveDchatTwinSubtitle(dchatSummary)}
                </Text>
              </View>
              {dchatSummary.pendingCount > 0 ? (
                <View
                  testID="task-flow-dchat-twin-badge"
                  style={[
                    styles.dchatEntryBadge,
                    {
                      backgroundColor: dchatSummary.stale
                        ? palette.muted
                        : palette.danger,
                    },
                  ]}
                >
                  <Text
                    style={[styles.dchatEntryBadgeText, { color: palette.accentForeground }]}
                  >
                    {dchatSummary.pendingCount}
                  </Text>
                </View>
              ) : null}
              <Icon name="ChevronRight" size={12} color={palette.muted} />
            </Pressable>

            {previewDchatUrgentItems.length > 0 ? (
              <View testID="task-flow-dchat-twin-preview-list" style={styles.dchatPreviewList}>
                {previewDchatUrgentItems.map((item) => renderDchatUrgentCard(item))}
              </View>
            ) : null}

            <Pressable
              testID="task-flow-dchat-twin-footer"
              accessibilityRole="button"
              accessibilityLabel={`进入数字分身工作台，直达全部 ${dchatSummary.pendingCount} 项`}
              onPress={() => onOpenDchatTwin?.()}
              style={({ pressed }) => [
                styles.dchatTwinFooter,
                {
                  borderTopColor: palette.guide,
                  backgroundColor: pressed ? palette.pressed : palette.background,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={[styles.dchatTwinFooterLink, { color: palette.accent }]}
              >
                {dchatSummary.pendingCount > 0
                  ? `进入数字分身工作台（直达全部 ${dchatSummary.pendingCount} 项）›`
                  : "进入数字分身工作台 ›"}
              </Text>
              {typeof dchatSummary.archivedCount === "number" && dchatSummary.archivedCount > 0 ? (
                <Text
                  testID="task-flow-dchat-twin-archived"
                  numberOfLines={1}
                  style={[styles.dchatTwinArchived, { color: palette.muted }]}
                >
                  {`已归档 ${dchatSummary.archivedCount}`}
                </Text>
              ) : null}
            </Pressable>
          </View>
        ) : null}

        {/* 研发任务流 4 组（严格仅统计研发任务） */}
        <View style={styles.rdHeaderRow}>
          <Icon name="Layers" size={11} color={palette.muted} />
          <Text numberOfLines={1} style={[styles.rdHeaderTitle, { color: palette.muted }]}>
            研发任务流
          </Text>
          <View
            testID="task-flow-rd-count-badge"
            style={[
              styles.countBadge,
              { backgroundColor: palette.hover, borderColor: palette.guide },
            ]}
          >
            <Text style={[styles.countBadgeText, { color: palette.muted }]}>
              {visibleModel.totalTasks}
            </Text>
          </View>
        </View>

        {showEmptyRdState ? (
          <View
            testID="task-flow-empty-state"
            style={[
              styles.emptyCard,
              { borderColor: palette.guide, backgroundColor: palette.hover },
            ]}
          >
            <Icon name="Sparkles" size={16} color={palette.accent} />
            <Text style={[styles.emptyTitle, { color: palette.foreground }]}>
              {hasSearchQuery ? "没有匹配的研发任务" : "暂无进行中的研发任务"}
            </Text>
            <Text style={[styles.emptyHint, { color: palette.muted }]}>
              {hasSearchQuery
                ? "试试调整关键词或清空搜索条件。"
                : "点击上方「新研发任务」直接开聊，AI 自动选仓规划。"}
            </Text>
          </View>
        ) : (
          visibleModel.rdGroups.map((group) => {
            const totalInGroup = group.items.length + group.cooledCount;
            if (totalInGroup === 0) return null;
            const toneColor = resolveToneColor(group.tone, palette);
            const iconName = GROUP_ICON_BY_KEY[group.key];
            const isGroupExpanded = hasSearchQuery || !collapsedGroups[group.key];
            const showCooledItems = hasSearchQuery || cooledExpanded;

            return (
              <View
                key={group.key}
                testID={`task-flow-group-${group.key}`}
                style={styles.groupSection}
              >
                <Pressable
                  testID={`task-flow-group-toggle-${group.key}`}
                  accessibilityRole="button"
                  accessibilityLabel={`${isGroupExpanded ? "收起" : "展开"}${group.label}分组`}
                  disabled={hasSearchQuery}
                  onPress={() => toggleGroupCollapsed(group.key)}
                  style={({ pressed }) => [
                    styles.groupHeader,
                    pressed ? { backgroundColor: palette.pressed } : null,
                  ]}
                >
                  <View style={styles.groupHeaderLeft}>
                    <Icon
                      name={isGroupExpanded ? "ChevronDown" : "ChevronRight"}
                      size={11}
                      color={palette.muted}
                    />
                    <Icon name={iconName} size={12} color={toneColor} />
                    <Text
                      numberOfLines={1}
                      style={[styles.groupTitle, { color: palette.foreground }]}
                    >
                      {group.label}
                    </Text>
                    <View
                      style={[
                        styles.countBadge,
                        { backgroundColor: palette.hover, borderColor: palette.guide },
                      ]}
                    >
                      <Text style={[styles.countBadgeText, { color: toneColor }]}>
                        {totalInGroup}
                      </Text>
                    </View>
                  </View>
                  <Text
                    numberOfLines={1}
                    ellipsizeMode="tail"
                    style={[styles.groupHint, { color: palette.muted }]}
                  >
                    {group.hint}
                  </Text>
                </Pressable>

                {isGroupExpanded ? (
                  <View style={styles.cardsWrap}>
                    {group.items.map((card) => renderRdCard(card, false))}

                    {group.key === "delivered" && group.cooledCount > 0 ? (
                      <View style={styles.cooledWrap}>
                        <Pressable
                          testID="task-flow-cooled-toggle-btn"
                          accessibilityRole="button"
                          accessibilityLabel={`${showCooledItems ? "收起" : "展开"} 3 天前历史交付`}
                          disabled={hasSearchQuery}
                          onPress={() => setCooledExpanded((prev) => !prev)}
                          style={({ pressed }) => [
                            styles.cooledToggleBtn,
                            {
                              borderColor: palette.guide,
                              backgroundColor: pressed ? palette.pressed : palette.hover,
                            },
                          ]}
                        >
                          <Icon
                            name={showCooledItems ? "ChevronDown" : "ChevronRight"}
                            size={11}
                            color={palette.muted}
                          />
                          <Icon name="Clock" size={11} color={palette.muted} />
                          <Text
                            numberOfLines={1}
                            ellipsizeMode="tail"
                            style={[styles.cooledToggleText, { color: palette.muted }]}
                          >
                            3 天前历史交付（{group.cooledCount} 项已自动降温）
                          </Text>
                        </Pressable>

                        {showCooledItems ? (
                          <View style={styles.cardsWrap}>
                            {group.cooledItems.map((card) => renderRdCard(card, true))}
                          </View>
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })
        )}
        </ScrollView>
      </View>

      <View
        testID="task-flow-footer"
        style={[
          styles.footer,
          { borderTopColor: palette.guide, backgroundColor: palette.background },
        ]}
      >
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={[styles.footerSummary, { color: palette.muted }]}
        >
          未入流底层目录 {visibleModel.hiddenWorkspaceCount} 个
        </Text>
        <Pressable
          testID="task-flow-switch-repos-btn"
          accessibilityRole="button"
          accessibilityLabel="切回仓库树"
          onPress={onSwitchToRepos}
          style={({ pressed }) => [
            styles.switchReposBtn,
            {
              borderColor: palette.guide,
              backgroundColor: pressed ? palette.pressed : palette.hover,
            },
          ]}
        >
          <Icon name="FolderGit2" size={12} color={palette.accent} />
          <Text style={[styles.switchReposText, { color: palette.accent }]}>仓库树</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    overflow: "hidden",
  },
  topControls: {
    flexShrink: 0,
    paddingHorizontal: 8,
    paddingTop: 6,
    paddingBottom: 7,
    gap: 6,
    borderBottomWidth: 1,
  },
  ctaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  primaryCta: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    minHeight: 38,
    minWidth: 0,
    borderRadius: 8,
    paddingVertical: 7,
    paddingHorizontal: 8,
  },
  primaryCtaText: {
    fontSize: 12,
    fontWeight: "600",
    flexShrink: 1,
  },
  secondaryCta: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    minHeight: 38,
    flexShrink: 0,
    borderWidth: 1,
    borderRadius: 8,
    paddingVertical: 7,
    paddingHorizontal: 9,
  },
  secondaryCtaText: {
    fontSize: 12,
    fontWeight: "600",
  },
  composerCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
    gap: 6,
  },
  composerInput: {
    minHeight: 62,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    fontSize: 12,
    lineHeight: 17,
    textAlignVertical: "top",
  },
  composerError: {
    fontSize: 11,
    lineHeight: 15,
  },
  composerActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 6,
  },
  composerCancelBtn: {
    minHeight: 30,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  composerCancelText: {
    fontSize: 11,
    fontWeight: "600",
  },
  composerSubmitBtn: {
    minHeight: 30,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  composerSubmitText: {
    fontSize: 11,
    fontWeight: "600",
  },
  searchBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 32,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 4,
    minWidth: 0,
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    paddingVertical: 0,
  },
  scrollRegion: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    overflow: "hidden",
  },
  listScroll: {
    flex: 1,
    minHeight: 0,
  },
  listContent: {
    paddingHorizontal: 8,
    paddingTop: 8,
    paddingBottom: 14,
    gap: 9,
  },
  dailySection: {
    borderWidth: 1,
    borderRadius: 8,
    overflow: "hidden",
    minWidth: 0,
  },
  sectionHeaderPress: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 7,
    paddingVertical: 6,
    minWidth: 0,
  },
  dailyBody: {
    paddingHorizontal: 6,
    paddingBottom: 6,
    gap: 5,
    minWidth: 0,
  },
  quickChipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 5,
    minWidth: 0,
  },
  quickChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    minHeight: 28,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 4,
    flexShrink: 0,
  },
  quickChipText: {
    fontSize: 11,
    fontWeight: "600",
  },
  botsDropdown: {
    borderWidth: 1,
    borderRadius: 7,
    padding: 4,
    gap: 2,
    minWidth: 0,
  },
  botItemShell: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    minWidth: 0,
  },
  botItemRow: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 30,
    borderRadius: 5,
    paddingHorizontal: 6,
    paddingVertical: 4,
    minWidth: 0,
  },
  botItemConfigBtn: {
    width: 24,
    height: 24,
    borderRadius: 5,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  botItemTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: 11,
    fontWeight: "600",
  },
  botItemBadge: {
    fontSize: 10,
    flexShrink: 0,
  },
  dailyList: {
    gap: 4,
    minWidth: 0,
  },
  dailyRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 36,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 5,
    minWidth: 0,
  },
  dailyRowContent: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  dailyRowTitle: {
    fontSize: 11,
    fontWeight: "600",
  },
  dailyRowMeta: {
    fontSize: 10,
  },
  dailyRowRight: {
    alignItems: "flex-end",
    justifyContent: "center",
    gap: 1,
    flexShrink: 0,
    maxWidth: "42%",
  },
  dailyRowTime: {
    fontSize: 10,
    maxWidth: "100%",
    flexShrink: 1,
  },
  dailyEmptyText: {
    fontSize: 11,
    paddingHorizontal: 4,
    paddingVertical: 4,
  },
  inlineToggleBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 3,
    minHeight: 26,
    borderRadius: 5,
    paddingVertical: 3,
  },
  inlineToggleText: {
    fontSize: 10,
    fontWeight: "600",
  },
  rdHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 2,
    paddingTop: 2,
    minWidth: 0,
  },
  rdHeaderTitle: {
    fontSize: 11,
    fontWeight: "700",
  },
  emptyCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 12,
    alignItems: "center",
    gap: 6,
  },
  emptyTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  emptyHint: {
    fontSize: 11,
    lineHeight: 16,
    textAlign: "center",
  },
  groupSection: {
    gap: 5,
    minWidth: 0,
  },
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    minHeight: 26,
    minWidth: 0,
    borderRadius: 5,
    paddingHorizontal: 2,
    paddingVertical: 2,
  },
  groupHeaderLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minWidth: 0,
    flexShrink: 1,
  },
  groupTitle: {
    fontSize: 11,
    fontWeight: "700",
    flexShrink: 1,
  },
  countBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 5,
    paddingVertical: 0.5,
    flexShrink: 0,
  },
  countBadgeText: {
    fontSize: 10,
    fontWeight: "700",
  },
  groupHint: {
    fontSize: 10,
    flexShrink: 1,
    maxWidth: "42%",
  },
  cardsWrap: {
    gap: 5,
    minWidth: 0,
  },
  cardShell: {
    flexDirection: "row",
    alignItems: "stretch",
    borderWidth: 1,
    borderRadius: 8,
    overflow: "hidden",
    minWidth: 0,
  },
  cardDimmed: {
    opacity: 0.85,
  },
  cardAccentBar: {
    width: 3,
    flexShrink: 0,
  },
  cardInner: {
    flex: 1,
    minWidth: 0,
  },
  cardMainPress: {
    minHeight: 44,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 3,
    minWidth: 0,
  },
  cardTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    minWidth: 0,
  },
  cardTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    fontWeight: "600",
  },
  cardRightTag: {
    fontSize: 10,
    fontWeight: "600",
    flexShrink: 0,
  },
  cardBottomRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minWidth: 0,
  },
  externalSourceBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 4,
    paddingVertical: 1,
    flexShrink: 0,
  },
  externalSourceBadgeText: {
    fontSize: 9,
    fontWeight: "700",
  },
  cardStatusText: {
    flex: 1,
    minWidth: 0,
    fontSize: 11,
  },
  progressTrack: {
    height: 3,
    borderRadius: 999,
    overflow: "hidden",
    marginTop: 2,
  },
  progressFill: {
    height: 3,
    borderRadius: 999,
  },
  subSessionWrap: {
    borderTopWidth: 1,
    minWidth: 0,
  },
  subSessionToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minHeight: 24,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  subSessionToggleText: {
    fontSize: 10,
    fontWeight: "600",
  },
  subSessionList: {
    paddingHorizontal: 4,
    paddingBottom: 4,
    gap: 2,
    minWidth: 0,
  },
  subSessionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minHeight: 28,
    borderRadius: 5,
    paddingHorizontal: 5,
    paddingVertical: 3,
    minWidth: 0,
  },
  sessionDot: {
    width: 6,
    height: 6,
    borderRadius: 999,
    flexShrink: 0,
  },
  subSessionTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: 11,
  },
  subSessionStatus: {
    fontSize: 10,
    fontWeight: "600",
    flexShrink: 0,
  },
  cooledWrap: {
    gap: 5,
    minWidth: 0,
  },
  cooledToggleBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minHeight: 30,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 5,
    minWidth: 0,
  },
  cooledToggleText: {
    flex: 1,
    minWidth: 0,
    fontSize: 10,
    fontWeight: "600",
  },
  footer: {
    flexShrink: 0,
    borderTopWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 7,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  footerSummary: {
    flex: 1,
    minWidth: 0,
    fontSize: 11,
  },
  switchReposBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minHeight: 32,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    flexShrink: 0,
  },
  switchReposText: {
    fontSize: 11,
    fontWeight: "600",
  },
  dchatTwinCard: {
    borderWidth: 1,
    borderRadius: 8,
    overflow: "hidden",
    minWidth: 0,
  },
  dchatTwinHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 40,
    paddingHorizontal: 8,
    paddingVertical: 6,
    minWidth: 0,
  },
  dchatPulseRing: {
    width: 11,
    height: 11,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  dchatPulseDot: {
    width: 5,
    height: 5,
    borderRadius: 999,
  },
  dchatTwinHeaderText: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  dchatTwinTitle: {
    fontSize: 11.5,
    fontWeight: "700",
  },
  dchatTwinSubtitle: {
    fontSize: 9.5,
  },
  dchatEntryBadge: {
    minWidth: 18,
    height: 18,
    borderRadius: 999,
    paddingHorizontal: 5,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  dchatEntryBadgeText: {
    fontSize: 10,
    fontWeight: "700",
  },
  dchatPreviewList: {
    paddingHorizontal: 6,
    paddingBottom: 6,
    gap: 4,
    minWidth: 0,
  },
  dchatPreviewCard: {
    flexDirection: "row",
    alignItems: "stretch",
    borderWidth: 1,
    borderRadius: 7,
    overflow: "hidden",
    minWidth: 0,
  },
  dchatCardPress: {
    flex: 1,
    minHeight: 38,
    paddingHorizontal: 7,
    paddingVertical: 5,
    gap: 3,
    minWidth: 0,
  },
  dchatTopRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  dchatRefTag: {
    fontSize: 9.5,
    fontWeight: "600",
    flexShrink: 0,
  },
  dchatRiskChip: {
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 4,
    paddingVertical: 0.5,
    flexShrink: 0,
  },
  dchatRiskChipText: {
    fontSize: 9,
    fontWeight: "700",
  },
  dchatMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    minWidth: 0,
  },
  dchatMetaText: {
    flex: 1,
    minWidth: 0,
    fontSize: 10,
  },
  dchatAiStatusText: {
    fontSize: 9.5,
    fontWeight: "600",
    flexShrink: 0,
  },
  dchatTwinFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    minHeight: 28,
    borderTopWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 4,
    minWidth: 0,
  },
  dchatTwinFooterLink: {
    flex: 1,
    minWidth: 0,
    fontSize: 10,
    fontWeight: "600",
  },
  dchatTwinArchived: {
    fontSize: 9.5,
    flexShrink: 0,
  },
});
