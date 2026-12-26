import { useState, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { BotEntry } from "../../shared/bots-teams";
import { withHexAlpha, type AtriumPalette } from "./atrium-primitives";
import type { BotOwnedSessionsBucket, BotSessionItem } from "./bots-teams-model";
import type { AgentLike, WorkspaceLike } from "./sidebar-model";

const MOBILE_DEFAULT_VISIBLE_BOT_SESSIONS = 3;

/**
 * 将 ISO 时间戳格式化为侧栏行尾紧凑相对时间（无效或缺失返回 null）。
 */
function formatCompactRelativeTime(iso?: string | null): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay}d`;
  return null;
}

/**
 * 生成 Bot 纵向双行次行摘要：优先最新一条会话标题（未命名兜底「新会话」），无会话时展示描述或「暂无会话」。
 */
function resolveBotRowSummary<W extends WorkspaceLike, A extends AgentLike>(
  bot: BotEntry,
  bucket?: BotOwnedSessionsBucket<W, A>,
): string {
  const latestSession = bucket?.sessions[0];
  if (latestSession) {
    return latestSession.node.agent.title?.trim() || "新会话";
  }
  return bot.subtitle?.trim() || "暂无会话";
}

export interface BotsUnifiedSectionProps<
  W extends WorkspaceLike = WorkspaceLike,
  A extends AgentLike = AgentLike,
> {
  readonly bots: readonly BotEntry[];
  readonly activeBotId: string | null;
  readonly sessionsByBotId: ReadonlyMap<string, BotOwnedSessionsBucket<W, A>>;
  readonly openingChat: boolean;
  readonly creatingBotId?: string | null;
  readonly mobileOrCompact?: boolean;
  readonly hasSearchQuery?: boolean;
  readonly palette: AtriumPalette;
  readonly onSelectBot: (botId: string) => void;
  readonly onOpenBotDrawer: (bot: BotEntry) => void;
  readonly onNewBotSession: (bot: BotEntry) => void;
  readonly onOpenCreateBot: () => void;
  readonly renderBotSessionRow: (
    item: BotSessionItem<W, A>,
    index: number,
    total: number,
    bot: BotEntry,
    meta?: { readonly hasAnyExpandable: boolean },
  ) => ReactNode;
}

/**
 * 纯 Orca 无框纵向双行「Bots」区块（与项目工作区同列自上而下滚动）：
 * - 区域头严格遵循「先 Bot 图标再折叠箭头」+ 数量 + 右侧无框 `+` 新建 Bot 按钮；
 * - 每个 Bot 为无框纵向紧凑双行（26×26 徽标 + 7×7 状态点 + 名称/元信息 + 最新会话摘要 + 行内 `⋯`/`+`）；
 * - 选中 Bot 的 1 级平铺最近会话紧贴该行正下方，仅以 1px 轻盈左导轨缩进，零外框套娃。
 */
export function BotsUnifiedSection<
  W extends WorkspaceLike = WorkspaceLike,
  A extends AgentLike = AgentLike,
>({
  bots,
  activeBotId,
  sessionsByBotId,
  openingChat,
  creatingBotId = null,
  mobileOrCompact = false,
  hasSearchQuery = false,
  palette,
  onSelectBot,
  onOpenBotDrawer,
  onNewBotSession,
  onOpenCreateBot,
  renderBotSessionRow,
}: BotsUnifiedSectionProps<W, A>) {
  const [sectionCollapsed, setSectionCollapsed] = useState(false);
  const [sessionsPanelOpen, setSessionsPanelOpen] = useState(true);
  const [sessionsExpandedOnMobile, setSessionsExpandedOnMobile] = useState(false);
  const [hoveredBotId, setHoveredBotId] = useState<string | null>(null);

  const selectedBot = bots.find((b) => b.id === activeBotId) ?? bots[0] ?? null;
  const guideColor = withHexAlpha(palette.guide, palette.dark ? 0.35 : 0.65);

  const handlePressBotRow = (bot: BotEntry) => {
    if (selectedBot?.id === bot.id) {
      setSessionsPanelOpen((prev) => !prev);
      return;
    }
    onSelectBot(bot.id);
    setSessionsPanelOpen(true);
    setSessionsExpandedOnMobile(false);
  };

  return (
    <View testID="sidebar-bots-section" style={styles.sectionBlock}>
      {/* 区域头：严格遵循先 Bot 图标再箭头 */}
      <View style={styles.sectionHeaderRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={sectionCollapsed ? "展开 Bots 区域" : "折叠 Bots 区域"}
          accessibilityState={{ expanded: !sectionCollapsed }}
          {...(Platform.OS === "web" ? ({ "aria-expanded": !sectionCollapsed } as Record<string, unknown>) : undefined)}
          onPress={() => setSectionCollapsed((prev) => !prev)}
          style={styles.sectionTitleGroup}
        >
          <View style={styles.leadingIconCluster}>
            <Icon name="Bot" size={13} color={palette.accent} />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={sectionCollapsed ? "展开 Bots" : "折叠 Bots"}
              accessibilityState={{ expanded: !sectionCollapsed }}
              hitSlop={{ top: 10, bottom: 10, left: 4, right: 6 }}
              onPress={(e) => {
                e.stopPropagation();
                setSectionCollapsed((prev) => !prev);
              }}
              style={styles.leadingChevronBtn}
            >
              <Icon
                name={sectionCollapsed ? "ChevronRight" : "ChevronDown"}
                size={13}
                color={palette.muted}
              />
            </Pressable>
          </View>
          <Text style={[styles.sectionTitle, { color: palette.muted }]}>Bots</Text>
          <Text style={[styles.sectionCount, { color: palette.muted }]}>{bots.length}</Text>
        </Pressable>

        <Pressable
          testID="sidebar-create-bot-btn"
          accessibilityRole="button"
          accessibilityLabel="新建 Bot"
          hitSlop={mobileOrCompact ? 6 : 4}
          onPress={onOpenCreateBot}
          style={({ pressed }) => [
            styles.headerPlusBtn,
            mobileOrCompact ? styles.mobileTouchBtn : undefined,
            {
              backgroundColor: pressed ? palette.pressed : "transparent",
            },
          ]}
        >
          <Icon name="Plus" size={14} color={palette.muted} />
        </Pressable>
      </View>

      {!sectionCollapsed ? (
        <View style={styles.sectionBody}>
          {/* 保留 sidebar-bots-card-grid 选择器兼容性，改为纯 Orca 无框纵向单列 */}
          <View testID="sidebar-bots-card-grid" style={styles.verticalList}>
            {bots.map((bot) => {
              const bucket = sessionsByBotId.get(bot.id);
              const sessions = bucket?.sessions ?? [];
              const count = sessions.length;
              const isSelected = selectedBot?.id === bot.id;
              const isExpanded = isSelected && sessionsPanelOpen;
              const isHovered = hoveredBotId === bot.id;
              const isCreatingThisBot = creatingBotId === bot.id;
              // 选中行、悬停行或当前正在创建会话的 Bot 行始终显示行内操作条，避免建会话期间 loading 状态消失
              const showRowActions = isSelected || isHovered || isCreatingThisBot;
              const statusDotColor =
                (bucket?.runningCount ?? 0) > 0
                  ? palette.running
                  : (bucket?.attentionCount ?? 0) > 0
                    ? palette.warning
                    : bot.isSystem || count > 0
                      ? palette.success
                      : palette.idle;

              const latestAgent = sessions[0]?.node.agent as
                | (AgentLike & { readonly updatedAt?: string | null })
                | undefined;
              const relTime = formatCompactRelativeTime(
                latestAgent?.lastActivityAt ?? latestAgent?.updatedAt ?? latestAgent?.createdAt,
              );
              const metaText = relTime ?? (count > 0 ? `${count} 会话` : null);
              const summaryText = resolveBotRowSummary(bot, bucket);

              // 移动端且非搜索态默认最多展示 3 条最近会话，防止挤走下方项目区
              const shouldCapSessions =
                mobileOrCompact && !hasSearchQuery && sessions.length > MOBILE_DEFAULT_VISIBLE_BOT_SESSIONS;
              const visibleSessions =
                shouldCapSessions && !sessionsExpandedOnMobile
                  ? sessions.slice(0, MOBILE_DEFAULT_VISIBLE_BOT_SESSIONS)
                  : sessions;
              const remainingSessionsCount = sessions.length - MOBILE_DEFAULT_VISIBLE_BOT_SESSIONS;

              return (
                <View key={bot.id} style={styles.rowGroup}>
                  <Pressable
                    testID={`sidebar-bot-card-${bot.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={`Bot ${bot.name}`}
                    accessibilityState={{ selected: isSelected, expanded: isExpanded }}
                    {...(Platform.OS === "web"
                      ? ({ "aria-selected": isSelected, "aria-expanded": isExpanded } as Record<string, unknown>)
                      : undefined)}
                    onPress={() => handlePressBotRow(bot)}
                    onPointerEnter={() => setHoveredBotId(bot.id)}
                    onPointerLeave={() => setHoveredBotId((prev) => (prev === bot.id ? null : prev))}
                    style={({ pressed }) => [
                      styles.entityRow,
                      mobileOrCompact ? styles.entityRowMobile : undefined,
                      {
                        borderWidth: 0,
                        backgroundColor: pressed
                          ? palette.pressed
                          : isSelected
                            ? withHexAlpha(palette.accent, palette.dark ? 0.14 : 0.08)
                            : isHovered
                              ? palette.hover
                              : "transparent",
                      },
                    ]}
                  >
                    <View style={styles.badgeWrap}>
                      <View
                        style={[
                          styles.badgeBox,
                          {
                            backgroundColor: withHexAlpha(bot.accentColor, palette.dark ? 0.22 : 0.14),
                          },
                        ]}
                      >
                        <Text
                          style={[styles.badgeText, { color: bot.accentColor }]}
                          numberOfLines={1}
                        >
                          {bot.badgeText || bot.name.slice(0, 2)}
                        </Text>
                      </View>
                      <View
                        style={[
                          styles.statusDot,
                          {
                            backgroundColor: statusDotColor,
                            borderColor: palette.background,
                            opacity: statusDotColor === palette.idle ? 0.6 : 1,
                          },
                        ]}
                      />
                    </View>

                    <View style={styles.rowMain}>
                      <View style={styles.rowTopLine}>
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.rowTitle,
                            {
                              color: palette.foreground,
                              fontWeight: isSelected ? "600" : "500",
                              opacity: isSelected ? 1 : 0.92,
                            },
                          ]}
                        >
                          {bot.name}
                        </Text>
                        {metaText && !(mobileOrCompact && showRowActions) ? (
                          <Text
                            numberOfLines={1}
                            style={[styles.rowMeta, { color: palette.muted }]}
                          >
                            {metaText}
                          </Text>
                        ) : null}
                      </View>
                      <Text
                        numberOfLines={1}
                        style={[styles.rowSubtitle, { color: palette.muted }]}
                      >
                        {summaryText}
                      </Text>
                    </View>

                    {showRowActions ? (() => {
                      const newSessionBtnProps = {
                        accessibilityRole: "button" as const,
                        accessibilityLabel: isCreatingThisBot
                          ? `正在为 ${bot.name} 新建会话...`
                          : `为 ${bot.name} 新建会话`,
                        disabled: openingChat,
                        hitSlop: mobileOrCompact ? 2 : 4,
                        onPress: (e: { stopPropagation?: () => void }) => {
                          e?.stopPropagation?.();
                          onNewBotSession(bot);
                        },
                        style: ({ pressed }: { pressed: boolean }) => [
                          styles.rowIconBtn,
                          mobileOrCompact ? styles.mobileTouchBtn : undefined,
                          {
                            borderWidth: 0,
                            backgroundColor: pressed ? palette.pressed : "transparent",
                            opacity: openingChat && !isCreatingThisBot ? 0.5 : 1,
                          },
                        ],
                      };
                      const newSessionIcon = isCreatingThisBot ? (
                        <Icon name="RefreshCw" size={14} color={palette.accent} />
                      ) : (
                        <Icon name="Plus" size={14} color={palette.foreground} />
                      );
                      return (
                        <View style={styles.rowActions}>
                          <Pressable
                            testID={`sidebar-bot-more-${bot.id}`}
                            accessibilityRole="button"
                            accessibilityLabel={`Bot ${bot.name} 详情`}
                            hitSlop={mobileOrCompact ? 2 : 4}
                            onPress={(e) => {
                              e?.stopPropagation?.();
                              onOpenBotDrawer(bot);
                            }}
                            style={({ pressed }) => [
                              styles.rowIconBtn,
                              mobileOrCompact ? styles.mobileTouchBtn : undefined,
                              {
                                borderWidth: 0,
                                backgroundColor: pressed ? palette.pressed : "transparent",
                              },
                            ]}
                          >
                            <Icon name="Ellipsis" size={14} color={palette.muted} />
                          </Pressable>
                          {isSelected ? (
                            <Pressable testID="sidebar-bot-new-session-btn" {...newSessionBtnProps}>
                              {newSessionIcon}
                            </Pressable>
                          ) : (
                            <Pressable
                              testID={`sidebar-bot-new-session-${bot.id}`}
                              {...newSessionBtnProps}
                            >
                              {newSessionIcon}
                            </Pressable>
                          )}
                        </View>
                      );
                    })() : null}
                  </Pressable>

                  {/* 选中 Bot 内联最近会话：紧贴该 Bot 行正下方，零外框套娃，仅保留轻盈左导轨 */}
                  {isExpanded ? (
                    <View
                      testID={`sidebar-bot-sessions-${bot.id}`}
                      style={[
                        styles.inlineSessionsIndent,
                        { borderLeftColor: guideColor },
                      ]}
                    >
                      {sessions.length > 0 ? (
                        <>
                          {visibleSessions.map((item, idx) =>
                            renderBotSessionRow(item, idx, visibleSessions.length, bot, {
                              hasAnyExpandable: false,
                            }),
                          )}
                          {shouldCapSessions ? (
                            <Pressable
                              testID="sidebar-bot-sessions-expand-toggle"
                              accessibilityRole="button"
                              accessibilityLabel={
                                sessionsExpandedOnMobile
                                  ? "收起会话"
                                  : `展开其余 ${remainingSessionsCount} 条会话`
                              }
                              accessibilityState={{ expanded: sessionsExpandedOnMobile }}
                              {...(Platform.OS === "web"
                                ? ({ "aria-expanded": sessionsExpandedOnMobile } as Record<string, unknown>)
                                : undefined)}
                              hitSlop={{ top: 2, bottom: 2, left: 0, right: 0 }}
                              onPress={() => setSessionsExpandedOnMobile((prev) => !prev)}
                              style={({ pressed }) => [
                                styles.sessionsExpandToggleBtn,
                                {
                                  backgroundColor: pressed ? palette.pressed : "transparent",
                                },
                              ]}
                            >
                              <Icon
                                name={sessionsExpandedOnMobile ? "ChevronsDownUp" : "ChevronsUpDown"}
                                size={12}
                                color={palette.muted}
                              />
                              <Text
                                numberOfLines={1}
                                style={[styles.sessionsExpandToggleText, { color: palette.muted }]}
                              >
                                {sessionsExpandedOnMobile
                                  ? "收起会话"
                                  : `展开其余 ${remainingSessionsCount} 条会话`}
                              </Text>
                            </Pressable>
                          ) : null}
                        </>
                      ) : (
                        <View style={styles.emptyBotSessionsRow}>
                          <Text style={[styles.emptyHintText, { color: palette.muted }]}>
                            暂无会话
                          </Text>
                          <Pressable
                            testID="sidebar-bot-empty-new-session-btn"
                            accessibilityRole="button"
                            accessibilityLabel={`为 ${bot.name} 新建会话`}
                            disabled={openingChat}
                            onPress={() => onNewBotSession(bot)}
                            style={({ pressed }) => [
                              styles.emptyActionBtn,
                              mobileOrCompact ? { minHeight: 36, paddingHorizontal: 10 } : undefined,
                              {
                                backgroundColor: pressed
                                  ? palette.pressed
                                  : withHexAlpha(palette.accent, palette.dark ? 0.14 : 0.08),
                                opacity: openingChat ? 0.55 : 1,
                              },
                            ]}
                          >
                            <Icon
                              name={isCreatingThisBot ? "RefreshCw" : "Plus"}
                              size={11}
                              color={palette.accent}
                            />
                            <Text style={[styles.emptyActionBtnText, { color: palette.accent }]}>
                              {isCreatingThisBot ? "创建中..." : "新建会话"}
                            </Text>
                          </Pressable>
                        </View>
                      )}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  sectionBlock: {
    paddingHorizontal: 8,
    paddingTop: 6,
    paddingBottom: 4,
    gap: 4,
  },
  sectionHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: 24,
    paddingHorizontal: 4,
  },
  sectionTitleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flex: 1,
    minWidth: 0,
  },
  leadingIconCluster: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  leadingChevronBtn: {
    width: 16,
    height: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  sectionCount: {
    fontSize: 11,
    fontWeight: "500",
    opacity: 0.75,
  },
  headerPlusBtn: {
    width: 24,
    height: 24,
    borderRadius: 6,
    borderWidth: 0,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  mobileTouchBtn: {
    minWidth: 36,
    minHeight: 36,
  },
  sectionBody: {
    gap: 2,
  },
  verticalList: {
    flexDirection: "column",
    gap: 2,
  },
  rowGroup: {
    flexDirection: "column",
    gap: 2,
  },
  entityRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 44,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 0,
  },
  entityRowMobile: {
    minHeight: 48,
    paddingRight: 4,
  },
  badgeWrap: {
    position: "relative",
    width: 26,
    height: 26,
    flexShrink: 0,
  },
  badgeBox: {
    width: 26,
    height: 26,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: {
    fontSize: 10,
    fontWeight: "700",
  },
  statusDot: {
    position: "absolute",
    right: -1,
    bottom: -1,
    width: 7,
    height: 7,
    borderRadius: 3.5,
    borderWidth: 1.5,
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  rowTopLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  rowTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: 13,
    lineHeight: 18,
  },
  rowMeta: {
    fontSize: 11,
    fontWeight: "500",
    opacity: 0.78,
    flexShrink: 0,
  },
  rowSubtitle: {
    fontSize: 11.5,
    lineHeight: 16,
  },
  rowActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    flexShrink: 0,
  },
  rowIconBtn: {
    width: 24,
    height: 24,
    borderRadius: 6,
    borderWidth: 0,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  inlineSessionsIndent: {
    marginLeft: 13,
    paddingLeft: 9,
    borderLeftWidth: 1,
    paddingTop: 2,
    paddingBottom: 2,
    gap: 1,
  },
  sessionsExpandToggleBtn: {
    minHeight: 34,
    marginTop: 1,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-start",
    gap: 5,
  },
  sessionsExpandToggleText: {
    fontSize: 11.5,
    fontWeight: "500",
  },
  emptyBotSessionsRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: 30,
    paddingHorizontal: 8,
    paddingVertical: 4,
    gap: 8,
  },
  emptyHintText: {
    fontSize: 11.5,
  },
  emptyActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    borderRadius: 6,
    borderWidth: 0,
    paddingHorizontal: 8,
    paddingVertical: 4,
    flexShrink: 0,
  },
  emptyActionBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
});
