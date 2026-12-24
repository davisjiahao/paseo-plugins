import { useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { withHexAlpha, type AtriumPalette } from "./atrium-primitives";
import type {
  AssistantSessionSummary,
  PersonalAssistantResolvedState,
} from "./personal-assistant-model";
import { toHostScopedKey, type AgentLike } from "./sidebar-model";

interface WebKeyboardEventLike {
  readonly key?: string;
  readonly code?: string;
  readonly repeat?: boolean;
  readonly altKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly target?: unknown;
  readonly currentTarget?: unknown;
  readonly preventDefault?: () => void;
  readonly stopPropagation?: () => void;
}

interface PressEventLike {
  readonly currentTarget?: unknown;
  readonly stopPropagation?: () => void;
}

export interface PersonalAssistantSectionProps<A extends AgentLike = AgentLike> {
  readonly state: PersonalAssistantResolvedState<A>;
  readonly activeAgentKey: string | null;
  readonly openingAssistantSession: boolean;
  readonly canCreateAssistantSession: boolean;
  readonly actionError?: string | null;
  readonly onDismissActionError?: () => void;
  readonly mobileOrCompact?: boolean;
  readonly palette: AtriumPalette;
  readonly onOpenSession: (agent: A) => void;
  readonly onNewAssistantSession: () => void;
  readonly onBindPrimarySession: (agent: A) => void;
  readonly onClearInvalidBinding: () => void;
  readonly onOpenAgentActionMenu?: (agent: A, event?: PressEventLike) => void;
  readonly renderBotsSection: () => ReactNode;
}

/**
 * 格式化助理会话管理列表中每条会话的上下文关联摘要（仅展示安全名称与任务数，绝不暴露私有绝对路径）。
 */
function formatAssistantSessionContext<A extends AgentLike>(
  item: AssistantSessionSummary<A>,
): string | null {
  const parts: string[] = [];
  if (item.workspaceLabel) parts.push(item.workspaceLabel);
  if (item.trackedTaskCount > 0) parts.push(`${item.trackedTaskCount} 个关联任务`);
  if (item.isHistory) parts.push("点击恢复上下文");
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * 侧栏筛选栏上方的单层「个人助理」卡片 + 默认收起的独立会话管理抽屉：
 * - 单层卡片与已定稿视觉一致，不渲染中间 Hermes / 置顶行；
 * - 主区域点击直达已绑定常驻 Hermes ACP 会话（反复点击不新建），未绑定/失效/多候选则展开管理面板引导选择，绝不误跳转；
 * - 右侧箭头按钮独立展开/收起会话管理（支持键盘 Enter/Space/Escape、明确 hover/a11y 提示、stopPropagation 防冒泡），
 *   展开后同时承载个人助理多会话管理与原有 `BotsUnifiedSection` 完整能力。
 */
export function PersonalAssistantSection<A extends AgentLike = AgentLike>({
  state,
  activeAgentKey,
  openingAssistantSession,
  canCreateAssistantSession,
  actionError = null,
  onDismissActionError,
  mobileOrCompact = false,
  palette,
  onOpenSession,
  onNewAssistantSession,
  onBindPrimarySession,
  onClearInvalidBinding,
  onOpenAgentActionMenu,
  renderBotsSection,
}: PersonalAssistantSectionProps<A>) {
  // 默认收起会话管理面板，保证首屏呈现干净单层「个人助理」卡片
  const [managementExpanded, setManagementExpanded] = useState(false);
  const [manualCandidatesExpanded, setManualCandidatesExpanded] = useState(false);
  const [cardHovered, setCardHovered] = useState(false);
  const [toggleHovered, setToggleHovered] = useState(false);
  // QA T3 防重入守卫：在 Web 端 React Native Web Pressable 上，onKeyDown/onKeyUp 处理 Enter/Space 后
  // 宿主 Pressable 可能再派发一次 onPress 造成双击回弹；记录短窗口一次性抑制。
  // 同时 Paseo 0.22.4 宿主在 window 捕获阶段注册了全局 Space 快捷键（voice-mute-toggle）并执行
  // preventDefault + stopImmediatePropagation，导致按键仅在 keyup 到达焦点按钮；通过
  // spaceHandledOnKeyDownRef 区分「keydown 已处理」与「keydown 被宿主吞掉仅剩 keyup」，防双触发。
  const suppressNextTogglePressAtRef = useRef<number>(0);
  const suppressNextMainPressAtRef = useRef<number>(0);
  const toggleSpaceHandledOnKeyDownRef = useRef<number>(0);
  const mainSpaceHandledOnKeyDownRef = useRef<number>(0);

  const primaryAgent = state.primarySession;
  const primaryScopedKey = primaryAgent
    ? toHostScopedKey(primaryAgent.hostId, primaryAgent.id)
    : null;
  const isPrimaryActive = Boolean(primaryScopedKey && activeAgentKey === primaryScopedKey);

  const greenInk = palette.dark ? palette.success : "#1B7A43";
  const cardBgBase = withHexAlpha(palette.success, palette.dark ? 0.14 : 0.11);
  const cardBgHover = withHexAlpha(palette.success, palette.dark ? 0.2 : 0.15);
  const cardBgPressed = withHexAlpha(palette.success, palette.dark ? 0.24 : 0.19);
  const cardBorderColor = isPrimaryActive
    ? withHexAlpha(palette.success, palette.dark ? 0.55 : 0.45)
    : withHexAlpha(palette.success, palette.dark ? 0.22 : 0.14);
  const iconBoxBg = withHexAlpha(palette.success, palette.dark ? 0.24 : 0.2);

  const handlePressMainArea = () => {
    if (suppressNextMainPressAtRef.current > 0 && Date.now() - suppressNextMainPressAtRef.current < 350) {
      suppressNextMainPressAtRef.current = 0;
      return;
    }
    suppressNextMainPressAtRef.current = 0;
    if (state.status === "bound" && primaryAgent) {
      onOpenSession(primaryAgent);
      return;
    }
    // 未绑定 / 绑定失效 / 多候选歧义：绝不误跳转至任意会话，展开管理面板引导显式处理
    setManagementExpanded(true);
  };

  const handleToggleManagement = (event?: PressEventLike) => {
    event?.stopPropagation?.();
    if (suppressNextTogglePressAtRef.current > 0 && Date.now() - suppressNextTogglePressAtRef.current < 350) {
      suppressNextTogglePressAtRef.current = 0;
      return;
    }
    suppressNextTogglePressAtRef.current = 0;
    setManagementExpanded((prev) => !prev);
  };

  const isSpaceKey = (event: WebKeyboardEventLike): boolean =>
    event.key === " " || event.key === "Spacebar" || event.code === "Space";

  const hasModifierKey = (event: WebKeyboardEventLike): boolean =>
    Boolean(event.altKey || event.ctrlKey || event.metaKey);

  const isTargetWithinCurrent = (event: WebKeyboardEventLike): boolean => {
    if (!event.target || !event.currentTarget) return true;
    if (event.target === event.currentTarget) return true;
    const container = event.currentTarget as { contains?: (node: unknown) => boolean };
    return typeof container.contains === "function" ? container.contains(event.target) : true;
  };

  const handleMainKeyDown = (event: WebKeyboardEventLike) => {
    if (hasModifierKey(event) || event.repeat) return;
    if (event.key === "Enter" || isSpaceKey(event)) {
      event.preventDefault?.();
      event.stopPropagation?.();
      if (isSpaceKey(event)) {
        mainSpaceHandledOnKeyDownRef.current = Date.now();
      }
      suppressNextMainPressAtRef.current = 0;
      handlePressMainArea();
      suppressNextMainPressAtRef.current = Date.now();
    }
  };

  const handleMainKeyUp = (event: WebKeyboardEventLike) => {
    if (hasModifierKey(event) || !isSpaceKey(event)) return;
    if (
      mainSpaceHandledOnKeyDownRef.current > 0 &&
      Date.now() - mainSpaceHandledOnKeyDownRef.current < 1500
    ) {
      mainSpaceHandledOnKeyDownRef.current = 0;
      return;
    }
    mainSpaceHandledOnKeyDownRef.current = 0;
    if (!isTargetWithinCurrent(event)) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    suppressNextMainPressAtRef.current = 0;
    handlePressMainArea();
    suppressNextMainPressAtRef.current = Date.now();
  };

  const handleToggleKeyDown = (event: WebKeyboardEventLike) => {
    if (hasModifierKey(event) || event.repeat) return;
    if (event.key === "Enter" || isSpaceKey(event)) {
      event.preventDefault?.();
      event.stopPropagation?.();
      if (isSpaceKey(event)) {
        toggleSpaceHandledOnKeyDownRef.current = Date.now();
      }
      suppressNextTogglePressAtRef.current = Date.now();
      setManagementExpanded((prev) => !prev);
      return;
    }
    if (event.key === "Escape" && managementExpanded) {
      event.preventDefault?.();
      event.stopPropagation?.();
      setManagementExpanded(false);
    }
  };

  const handleToggleKeyUp = (event: WebKeyboardEventLike) => {
    if (hasModifierKey(event) || !isSpaceKey(event)) return;
    if (
      toggleSpaceHandledOnKeyDownRef.current > 0 &&
      Date.now() - toggleSpaceHandledOnKeyDownRef.current < 1500
    ) {
      toggleSpaceHandledOnKeyDownRef.current = 0;
      return;
    }
    toggleSpaceHandledOnKeyDownRef.current = 0;
    if (!isTargetWithinCurrent(event)) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    suppressNextTogglePressAtRef.current = Date.now();
    setManagementExpanded((prev) => !prev);
  };

  const toggleTooltip = managementExpanded
    ? "收起助理与 Bot 会话管理（Enter / Space）"
    : "展开助理与 Bot 会话管理（Enter / Space）";

  const renderStatusLine = (): ReactNode => {
    if (state.status === "bound") {
      if (state.runningCount > 0 && state.pendingConfirmCount > 0) {
        return (
          <Text numberOfLines={1} style={[styles.statusText, { color: palette.muted }]}>
            {`${state.runningCount} 个任务进行中`}
            {" · "}
            <Text style={{ color: palette.warning, fontWeight: "500" }}>
              {`${state.pendingConfirmCount} 个待确认`}
            </Text>
          </Text>
        );
      }
      if (state.runningCount > 0) {
        return (
          <Text numberOfLines={1} style={[styles.statusText, { color: palette.muted }]}>
            {`${state.runningCount} 个任务进行中`}
          </Text>
        );
      }
      if (state.pendingConfirmCount > 0) {
        return (
          <Text numberOfLines={1} style={[styles.statusText, { color: palette.warning, fontWeight: "500" }]}>
            {`${state.pendingConfirmCount} 个待确认`}
          </Text>
        );
      }
      if (state.errorCount > 0) {
        return (
          <Text numberOfLines={1} style={[styles.statusText, { color: palette.danger, fontWeight: "500" }]}>
            {`${state.errorCount} 个任务异常`}
          </Text>
        );
      }
      return (
        <Text numberOfLines={1} style={[styles.statusText, { color: palette.muted }]}>
          暂无进行中任务
        </Text>
      );
    }

    if (state.status === "invalid_binding") {
      return (
        <Text numberOfLines={1} style={[styles.statusText, { color: palette.warning, fontWeight: "500" }]}>
          已绑会话失效 · 请重新绑定
        </Text>
      );
    }

    if (state.status === "ambiguous") {
      return (
        <Text numberOfLines={1} style={[styles.statusText, { color: palette.warning, fontWeight: "500" }]}>
          {`发现 ${state.candidates.length} 个候选会话 · 请选择主会话`}
        </Text>
      );
    }

    return (
      <Text numberOfLines={1} style={[styles.statusText, { color: palette.muted }]}>
        未绑定常驻会话 · 展开管理
      </Text>
    );
  };

  const mainAccessibilityLabel =
    state.status === "bound"
      ? "个人助理，点击直达已绑定常驻主会话"
      : state.status === "invalid_binding"
        ? "个人助理，已绑定主会话已失效，点击展开重新绑定"
        : state.status === "ambiguous"
          ? `个人助理，发现 ${state.candidates.length} 个候选会话，点击展开选择主会话`
          : "个人助理，未绑定常驻会话，点击展开新建或管理会话";

  return (
    <View testID="sidebar-personal-assistant-section" style={styles.sectionBlock}>
      {/* 单层「个人助理」卡片：主体与右侧箭头兄弟并排，彻底避免嵌套 button 冒泡与键盘冲突 */}
      <View
        testID="sidebar-personal-assistant-card"
        style={[
          styles.cardShell,
          {
            backgroundColor: cardHovered ? cardBgHover : cardBgBase,
            borderColor: cardBorderColor,
          },
        ]}
      >
        <Pressable
          testID="sidebar-personal-assistant-main"
          accessibilityRole="button"
          accessibilityLabel={mainAccessibilityLabel}
          accessibilityState={{ selected: isPrimaryActive }}
          {...(Platform.OS === "web"
            ? ({
                "aria-selected": isPrimaryActive,
                title:
                  state.status === "bound"
                    ? "点击直达个人助理常驻主会话并恢复上下文"
                    : "点击展开会话管理以绑定或新建个人助理会话",
                onKeyDown: handleMainKeyDown,
                onKeyUp: handleMainKeyUp,
              } as Record<string, unknown>)
            : undefined)}
          onPress={handlePressMainArea}
          onPressIn={() => {
            suppressNextMainPressAtRef.current = 0;
          }}
          onPointerEnter={() => setCardHovered(true)}
          onPointerLeave={() => setCardHovered(false)}
          style={({ pressed }) => [
            styles.cardMainPress,
            pressed ? { backgroundColor: cardBgPressed } : undefined,
          ]}
        >
          <View style={[styles.iconBadge, { backgroundColor: iconBoxBg }]}>
            <Icon name="Bot" size={20} color={greenInk} />
          </View>

          <View style={styles.textCol}>
            <Text
              numberOfLines={1}
              style={[styles.cardTitle, { color: palette.foreground }]}
            >
              个人助理
            </Text>
            {renderStatusLine()}
          </View>
        </Pressable>

        {state.unreadCount > 0 && !managementExpanded ? (
          <View
            testID="sidebar-personal-assistant-unread-dot"
            accessibilityLabel={`个人助理有 ${state.unreadCount} 条未读回复`}
            style={[styles.unreadDot, { backgroundColor: palette.success }]}
          />
        ) : null}

        <Pressable
          testID="sidebar-personal-assistant-manage-toggle"
          accessibilityRole="button"
          accessibilityLabel={
            managementExpanded ? "收起助理与 Bot 会话管理" : "展开助理与 Bot 会话管理"
          }
          accessibilityHint="独立展开或收起会话管理面板，不跳转主会话"
          accessibilityState={{ expanded: managementExpanded }}
          hitSlop={mobileOrCompact ? 4 : 6}
          {...(Platform.OS === "web"
            ? ({
                "aria-expanded": managementExpanded,
                "aria-controls": "sidebar-personal-assistant-management-panel",
                title: toggleTooltip,
                onKeyDown: handleToggleKeyDown,
                onKeyUp: handleToggleKeyUp,
              } as Record<string, unknown>)
            : undefined)}
          onPress={handleToggleManagement}
          onPressIn={() => {
            suppressNextTogglePressAtRef.current = 0;
          }}
          onPointerEnter={() => setToggleHovered(true)}
          onPointerLeave={() => setToggleHovered(false)}
          style={({ pressed }) => [
            styles.chevronBtn,
            mobileOrCompact ? styles.mobileTouchBtn : undefined,
            {
              backgroundColor: pressed
                ? cardBgPressed
                : toggleHovered
                  ? withHexAlpha(palette.foreground, palette.dark ? 0.1 : 0.06)
                  : "transparent",
            },
          ]}
        >
          <Icon
            name={managementExpanded ? "ChevronDown" : "ChevronRight"}
            size={15}
            color={palette.muted}
          />
        </Pressable>
      </View>

      {/* 默认收起的会话管理区：同时承载个人助理多会话能力与原有 BotsUnifiedSection */}
      {managementExpanded ? (
        <View
          testID="sidebar-personal-assistant-management-panel"
          {...(Platform.OS === "web"
            ? ({ id: "sidebar-personal-assistant-management-panel" } as Record<string, unknown>)
            : undefined)}
          style={[
            styles.managementPanel,
            {
              borderColor: palette.guide,
              backgroundColor: palette.surface,
            },
          ]}
        >
          {/* 1. 个人助理（Hermes ACP）多会话管理区 */}
          <View testID="sidebar-assistant-sessions-manager" style={styles.assistantManagerBlock}>
            <View style={styles.managerHeaderRow}>
              <View style={styles.managerTitleGroup}>
                <Icon name="MessageSquareText" size={12} color={greenInk} />
                <Text style={[styles.managerTitle, { color: palette.foreground }]}>
                  助理会话
                </Text>
                <Text style={[styles.managerCount, { color: palette.muted }]}>
                  {state.allAssistantSessions.length}
                </Text>
              </View>

              <Pressable
                testID="sidebar-assistant-new-session-btn"
                accessibilityRole="button"
                accessibilityLabel={
                  openingAssistantSession ? "正在新建个人助理会话" : "新建个人助理会话"
                }
                disabled={!canCreateAssistantSession || openingAssistantSession}
                onPress={(e) => {
                  e?.stopPropagation?.();
                  onNewAssistantSession();
                }}
                style={({ pressed }) => [
                  styles.newSessionBtn,
                  mobileOrCompact ? styles.mobileActionPill : undefined,
                  {
                    backgroundColor: pressed
                      ? palette.pressed
                      : withHexAlpha(palette.success, palette.dark ? 0.2 : 0.14),
                    opacity: !canCreateAssistantSession || openingAssistantSession ? 0.55 : 1,
                  },
                ]}
              >
                <Icon
                  name={openingAssistantSession ? "RefreshCw" : "Plus"}
                  size={12}
                  color={greenInk}
                />
                <Text style={[styles.newSessionBtnText, { color: greenInk }]}>
                  {openingAssistantSession ? "创建中..." : "新建会话"}
                </Text>
              </Pressable>
            </View>

            {/* T5：新建/直达失败时提供持久化可见内联反馈（避免 Toast 2.2s 自动消失后用户看不到失败原因） */}
            {actionError ? (
              <View
                testID="sidebar-assistant-action-error"
                {...(Platform.OS === "web" ? ({ role: "alert" } as Record<string, unknown>) : undefined)}
                style={[
                  styles.noticeBox,
                  {
                    borderColor: withHexAlpha(palette.danger, 0.45),
                    backgroundColor: withHexAlpha(palette.danger, palette.dark ? 0.16 : 0.08),
                  },
                ]}
              >
                <View style={styles.noticeRow}>
                  <Icon name="AlertCircle" size={12} color={palette.danger} />
                  <Text style={[styles.noticeText, { color: palette.foreground }]}>
                    {actionError}
                  </Text>
                  {onDismissActionError ? (
                    <Pressable
                      testID="sidebar-assistant-action-error-dismiss"
                      accessibilityRole="button"
                      accessibilityLabel="关闭错误提示"
                      onPress={(e) => {
                        e?.stopPropagation?.();
                        onDismissActionError();
                      }}
                      style={styles.menuIconBtn}
                    >
                      <Icon name="X" size={11} color={palette.muted} />
                    </Pressable>
                  ) : null}
                </View>
              </View>
            ) : null}

            {/* 绑定状态明确引导（未绑定 / 失效 / 多候选） */}
            {state.status !== "bound" ? (
              <View
                testID={`sidebar-assistant-notice-${state.status}`}
                style={[
                  styles.noticeBox,
                  {
                    borderColor:
                      state.status === "unbound"
                        ? palette.guide
                        : withHexAlpha(palette.warning, 0.45),
                    backgroundColor:
                      state.status === "unbound"
                        ? palette.background
                        : withHexAlpha(palette.warning, palette.dark ? 0.14 : 0.08),
                  },
                ]}
              >
                <View style={styles.noticeRow}>
                  <Icon
                    name={state.status === "unbound" ? "Info" : "AlertTriangle"}
                    size={12}
                    color={state.status === "unbound" ? palette.muted : palette.warning}
                  />
                  <Text
                    style={[
                      styles.noticeText,
                      {
                        color: state.status === "unbound" ? palette.muted : palette.foreground,
                      },
                    ]}
                  >
                    {state.status === "invalid_binding"
                      ? "已绑定的常驻主会话已失效或关闭，请从下方重新绑定或新建会话。"
                      : state.status === "ambiguous"
                        ? `检测到 ${state.candidates.length} 个常驻候选会话，请点击「设为主会话」固定主入口。`
                        : "未检测到常驻助理会话，点击右上角「新建会话」即可创建并自动绑定。"}
                  </Text>
                </View>
                {state.status === "invalid_binding" ? (
                  <Pressable
                    testID="sidebar-assistant-clear-invalid-binding-btn"
                    accessibilityRole="button"
                    accessibilityLabel="清除失效的助理主会话绑定"
                    onPress={(e) => {
                      e?.stopPropagation?.();
                      onClearInvalidBinding();
                    }}
                    style={({ pressed }) => [
                      styles.clearBindingBtn,
                      {
                        borderColor: palette.guide,
                        backgroundColor: pressed ? palette.pressed : palette.background,
                      },
                    ]}
                  >
                    <Text style={[styles.clearBindingBtnText, { color: palette.muted }]}>
                      清除失效绑定
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}

            {/* 个人助理会话列表（含当前主会话、其他活跃分支与历史已关闭会话） */}
            {state.allAssistantSessions.length > 0 ? (
              <View style={styles.assistantSessionList}>
                {state.allAssistantSessions.map((item) => {
                  const isActive = activeAgentKey === item.key;
                  const title = item.agent.title?.trim() || "未命名助理会话";
                  const contextMeta = formatAssistantSessionContext(item);
                  const dotColor = item.isPendingConfirm
                    ? palette.warning
                    : item.isRunning
                      ? palette.running
                      : item.isUnread
                        ? palette.success
                        : palette.idle;

                  return (
                    <View
                      key={item.key}
                      style={[
                        styles.assistantSessionRow,
                        {
                          backgroundColor: isActive ? palette.selected : "transparent",
                        },
                      ]}
                    >
                      <Pressable
                        testID={`sidebar-assistant-session-${item.agent.id}`}
                        accessibilityRole="button"
                        accessibilityLabel={`${item.isPrimary ? "主会话 " : item.isHistory ? "历史会话 " : ""}${title}`}
                        onPress={() => onOpenSession(item.agent)}
                        style={({ pressed }) => [
                          styles.assistantSessionMain,
                          pressed ? { backgroundColor: palette.pressed } : undefined,
                        ]}
                      >
                        <View
                          style={[
                            styles.sessionStatusDot,
                            {
                              backgroundColor: dotColor,
                              opacity:
                                !item.isPendingConfirm && !item.isRunning && !item.isUnread
                                  ? 0.45
                                  : 1,
                            },
                          ]}
                        />
                        <View style={styles.sessionTextCol}>
                          <View style={styles.sessionTitleLine}>
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.sessionTitleText,
                                {
                                  color: palette.foreground,
                                  fontWeight: item.isPrimary || isActive ? "600" : "400",
                                  opacity: item.isHistory ? 0.72 : 1,
                                },
                              ]}
                            >
                              {title}
                            </Text>
                            {item.isPrimary ? (
                              <View
                                style={[
                                  styles.miniPill,
                                  {
                                    backgroundColor: withHexAlpha(
                                      palette.success,
                                      palette.dark ? 0.22 : 0.14,
                                    ),
                                  },
                                ]}
                              >
                                <Text style={[styles.miniPillText, { color: greenInk }]}>
                                  主会话
                                </Text>
                              </View>
                            ) : null}
                            {item.isHistory ? (
                              <View
                                style={[
                                  styles.miniPill,
                                  { backgroundColor: palette.hover },
                                ]}
                              >
                                <Text style={[styles.miniPillText, { color: palette.muted }]}>
                                  历史
                                </Text>
                              </View>
                            ) : null}
                            {item.isUnread ? (
                              <View
                                testID={`sidebar-assistant-unread-${item.agent.id}`}
                                style={[
                                  styles.miniPill,
                                  {
                                    backgroundColor: withHexAlpha(
                                      palette.success,
                                      palette.dark ? 0.24 : 0.16,
                                    ),
                                  },
                                ]}
                              >
                                <Text style={[styles.miniPillText, { color: greenInk }]}>
                                  未读
                                </Text>
                              </View>
                            ) : null}
                          </View>
                          {contextMeta ? (
                            <Text
                              numberOfLines={1}
                              style={[styles.sessionContextText, { color: palette.muted }]}
                            >
                              {contextMeta}
                            </Text>
                          ) : null}
                        </View>
                      </Pressable>

                      <View style={styles.sessionRowActions}>
                        {item.canBindAsPrimary ? (
                          <Pressable
                            testID={`sidebar-assistant-bind-${item.agent.id}`}
                            accessibilityRole="button"
                            accessibilityLabel={`将 ${title} 设为个人助理主会话`}
                            onPress={(e) => {
                              e?.stopPropagation?.();
                              onBindPrimarySession(item.agent);
                            }}
                            style={({ pressed }) => [
                              styles.bindBtn,
                              {
                                borderColor: palette.guide,
                                backgroundColor: pressed ? palette.pressed : palette.background,
                              },
                            ]}
                          >
                            <Icon name="Check" size={11} color={greenInk} />
                            <Text style={[styles.bindBtnText, { color: palette.foreground }]}>
                              设为主会话
                            </Text>
                          </Pressable>
                        ) : null}

                        {onOpenAgentActionMenu ? (
                          <Pressable
                            testID={`sidebar-assistant-menu-${item.agent.id}`}
                            accessibilityRole="button"
                            accessibilityLabel={`助理会话 ${title} 操作菜单`}
                            hitSlop={mobileOrCompact ? 2 : 4}
                            onPress={(e) => {
                              e?.stopPropagation?.();
                              onOpenAgentActionMenu(item.agent, e as PressEventLike);
                            }}
                            style={({ pressed }) => [
                              styles.menuIconBtn,
                              mobileOrCompact ? styles.mobileTouchBtn : undefined,
                              {
                                backgroundColor: pressed ? palette.pressed : "transparent",
                              },
                            ]}
                          >
                            <Icon name="MoreHorizontal" size={13} color={palette.muted} />
                          </Pressable>
                        ) : null}
                      </View>
                    </View>
                  );
                })}
              </View>
            ) : (
              <Text style={[styles.emptySessionsHint, { color: palette.muted }]}>
                暂无个人助理会话记录
              </Text>
            )}

            {/* R1/R2/QA：可供手动绑定的其他非 Bot / 非项目主控 Hermes 根会话（独立于助理会话列表，绝不自动选中） */}
            {state.manualCandidates.length > 0 ? (
              <View testID="sidebar-assistant-manual-candidates" style={styles.manualCandidatesBlock}>
                {state.status === "bound" ? (
                  <Pressable
                    testID="sidebar-assistant-manual-candidates-toggle"
                    accessibilityRole="button"
                    accessibilityLabel={`切换展开其他可绑定的 Hermes 会话（${state.manualCandidates.length}）`}
                    onPress={(e) => {
                      e?.stopPropagation?.();
                      setManualCandidatesExpanded((prev) => !prev);
                    }}
                    style={styles.manualCandidatesToggle}
                  >
                    <Icon
                      name={manualCandidatesExpanded ? "ChevronDown" : "ChevronRight"}
                      size={11}
                      color={palette.muted}
                    />
                    <Text style={[styles.manualCandidatesTitle, { color: palette.muted }]}>
                      {`其他可绑定 Hermes 会话 (${state.manualCandidates.length})`}
                    </Text>
                  </Pressable>
                ) : (
                  <Text style={[styles.manualCandidatesTitle, { color: palette.muted }]}>
                    {`可手动绑定的 Hermes 会话 (${state.manualCandidates.length})`}
                  </Text>
                )}

                {state.status !== "bound" || manualCandidatesExpanded ? (
                  <View style={styles.assistantSessionList}>
                    {state.manualCandidates.map((item) => {
                      const title = item.agent.title?.trim() || "未命名 Hermes 会话";
                      const contextMeta = formatAssistantSessionContext(item);
                      return (
                        <View key={item.key} style={styles.assistantSessionRow}>
                          <Pressable
                            testID={`sidebar-assistant-candidate-${item.agent.id}`}
                            accessibilityRole="button"
                            accessibilityLabel={`候选 Hermes 会话 ${title}`}
                            onPress={() => onOpenSession(item.agent)}
                            style={({ pressed }) => [
                              styles.assistantSessionMain,
                              pressed ? { backgroundColor: palette.pressed } : undefined,
                            ]}
                          >
                            <View style={styles.sessionTextCol}>
                              <Text
                                numberOfLines={1}
                                style={[styles.sessionTitleText, { color: palette.foreground }]}
                              >
                                {title}
                              </Text>
                              {contextMeta ? (
                                <Text
                                  numberOfLines={1}
                                  style={[styles.sessionContextText, { color: palette.muted }]}
                                >
                                  {contextMeta}
                                </Text>
                              ) : null}
                            </View>
                          </Pressable>
                          <Pressable
                            testID={`sidebar-assistant-bind-${item.agent.id}`}
                            accessibilityRole="button"
                            accessibilityLabel={`将 ${title} 设为个人助理主会话`}
                            onPress={(e) => {
                              e?.stopPropagation?.();
                              onBindPrimarySession(item.agent);
                            }}
                            style={({ pressed }) => [
                              styles.bindBtn,
                              {
                                borderColor: palette.guide,
                                backgroundColor: pressed ? palette.pressed : palette.background,
                              },
                            ]}
                          >
                            <Icon name="Check" size={11} color={greenInk} />
                            <Text style={[styles.bindBtnText, { color: palette.foreground }]}>
                              设为主会话
                            </Text>
                          </Pressable>
                        </View>
                      );
                    })}
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>

          {/* 2. 原有 Bots 与历史会话管理完整复用（绝非死代码，兼容旧 Bot 与原自由对话） */}
          <View
            testID="sidebar-legacy-bots-manager"
            style={[styles.legacyBotsWrap, { borderTopColor: palette.guide }]}
          >
            {renderBotsSection()}
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  sectionBlock: {
    paddingHorizontal: 8,
    paddingTop: 8,
    paddingBottom: 4,
    gap: 6,
  },
  cardShell: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 12,
    borderWidth: 1,
    paddingLeft: 10,
    paddingRight: 6,
    paddingVertical: 8,
    minHeight: 58,
    gap: 4,
  },
  cardMainPress: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 2,
    paddingRight: 4,
    borderRadius: 8,
  },
  iconBadge: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  textCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  cardTitle: {
    fontSize: 14,
    lineHeight: 19,
    fontWeight: "600",
  },
  statusText: {
    fontSize: 12,
    lineHeight: 16,
  },
  unreadDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    flexShrink: 0,
  },
  chevronBtn: {
    width: 28,
    height: 28,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  mobileTouchBtn: {
    minWidth: 36,
    minHeight: 36,
  },
  mobileActionPill: {
    minHeight: 32,
    paddingHorizontal: 10,
  },
  managementPanel: {
    borderRadius: 10,
    borderWidth: 1,
    paddingTop: 8,
    paddingBottom: 4,
    gap: 6,
  },
  assistantManagerBlock: {
    paddingHorizontal: 8,
    gap: 6,
  },
  managerHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 2,
  },
  managerTitleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minWidth: 0,
  },
  managerTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  managerCount: {
    fontSize: 11,
    fontWeight: "500",
    opacity: 0.78,
  },
  newSessionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    flexShrink: 0,
  },
  newSessionBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
  noticeBox: {
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 6,
  },
  noticeRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
  },
  noticeText: {
    flex: 1,
    fontSize: 11,
    lineHeight: 16,
  },
  clearBindingBtn: {
    alignSelf: "flex-start",
    borderRadius: 6,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  clearBindingBtnText: {
    fontSize: 11,
    fontWeight: "500",
  },
  assistantSessionList: {
    gap: 2,
  },
  assistantSessionRow: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 7,
    gap: 4,
    paddingRight: 2,
  },
  assistantSessionMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    paddingHorizontal: 6,
    paddingVertical: 6,
    borderRadius: 7,
  },
  sessionStatusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  sessionTextCol: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  sessionTitleLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minWidth: 0,
  },
  sessionTitleText: {
    flexShrink: 1,
    minWidth: 0,
    fontSize: 12.5,
    lineHeight: 17,
  },
  miniPill: {
    borderRadius: 4,
    paddingHorizontal: 4,
    paddingVertical: 1,
    flexShrink: 0,
  },
  miniPillText: {
    fontSize: 10,
    fontWeight: "600",
    lineHeight: 13,
  },
  sessionContextText: {
    fontSize: 11,
    lineHeight: 15,
  },
  sessionRowActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    flexShrink: 0,
  },
  bindBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    borderRadius: 6,
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 3,
    flexShrink: 0,
  },
  bindBtnText: {
    fontSize: 10.5,
    fontWeight: "500",
  },
  menuIconBtn: {
    width: 24,
    height: 24,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  emptySessionsHint: {
    fontSize: 11.5,
    paddingHorizontal: 4,
    paddingVertical: 4,
  },
  manualCandidatesBlock: {
    marginTop: 2,
    gap: 4,
  },
  manualCandidatesToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  manualCandidatesTitle: {
    fontSize: 11,
    fontWeight: "500",
    paddingHorizontal: 2,
  },
  legacyBotsWrap: {
    borderTopWidth: 1,
    paddingTop: 2,
  },
});
