import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type {
  TaskFlowCard,
  TaskFlowGroup,
  TaskFlowModel,
  TaskFlowStatusTone,
} from "../../shared/sidebar-task-flow";
import type { AtriumPalette } from "./atrium-primitives";

export interface TaskFlowSidebarProps {
  readonly model: TaskFlowModel;
  readonly activeWorkspaceKey: string | null;
  readonly palette: AtriumPalette;
  readonly onStartNewRequirement: () => void;
  readonly onOpenCard: (card: TaskFlowCard) => void;
  readonly onSwitchToRepos: () => void;
}

const GROUP_ICON_BY_KEY: Readonly<Record<TaskFlowGroup["key"], string>> = {
  needs_me: "AlertCircle",
  ai_working: "Sparkles",
  delivered: "CheckCircle2",
  discussing: "MessageSquareText",
};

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

/**
 * 焊点 1B：纯任务流侧栏（适配 ~295px 侧栏净宽，零 HTML DOM，彻底隐藏目录与 worktree）。
 */
export function TaskFlowSidebar({
  model,
  activeWorkspaceKey,
  palette,
  onStartNewRequirement,
  onOpenCard,
  onSwitchToRepos,
}: TaskFlowSidebarProps) {
  return (
    <View testID="task-flow-sidebar" style={styles.container}>
      <View style={[styles.ctaWrap, { borderBottomColor: palette.guide }]}>
        <Pressable
          testID="task-flow-new-requirement-btn"
          accessibilityRole="button"
          accessibilityLabel="新需求（免选工作区）"
          onPress={onStartNewRequirement}
          style={({ pressed }) => [
            styles.primaryCta,
            {
              backgroundColor: pressed ? palette.pressed : palette.accent,
            },
          ]}
        >
          <Icon name="Plus" size={14} color={palette.accentForeground} />
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={[styles.primaryCtaText, { color: palette.accentForeground }]}
          >
            新需求（免选工作区）
          </Text>
        </Pressable>
      </View>

      <ScrollView
        style={styles.listScroll}
        contentContainerStyle={styles.listContent}
      >
        {model.totalTasks === 0 ? (
          <View
            testID="task-flow-empty-state"
            style={[
              styles.emptyCard,
              { borderColor: palette.guide, backgroundColor: palette.hover },
            ]}
          >
            <Icon name="Sparkles" size={16} color={palette.accent} />
            <Text style={[styles.emptyTitle, { color: palette.foreground }]}>
              暂无进行中的需求任务
            </Text>
            <Text style={[styles.emptyHint, { color: palette.muted }]}>
              点击上方「新需求」直接开聊，AI 自动选仓规划，无需手工挑目录。
            </Text>
          </View>
        ) : (
          model.groups.map((group) => {
            if (group.items.length === 0) return null;
            const toneColor = resolveToneColor(group.tone, palette);
            const iconName = GROUP_ICON_BY_KEY[group.key];
            return (
              <View
                key={group.key}
                testID={`task-flow-group-${group.key}`}
                style={styles.groupSection}
              >
                <View style={styles.groupHeader}>
                  <View style={styles.groupHeaderLeft}>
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
                        {group.items.length}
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
                </View>

                <View style={styles.cardsWrap}>
                  {group.items.map((card) => {
                    const isSelected = activeWorkspaceKey === card.key;
                    const cardToneColor = resolveToneColor(card.statusTone, palette);
                    return (
                      <Pressable
                        key={card.key}
                        testID={`task-flow-card-${card.workspaceId}`}
                        accessibilityRole="button"
                        accessibilityLabel={`${card.title}，${card.statusText}`}
                        onPress={() => onOpenCard(card)}
                        style={({ pressed }) => [
                          styles.card,
                          {
                            borderColor: isSelected ? palette.accent : palette.guide,
                            backgroundColor: pressed
                              ? palette.pressed
                              : isSelected
                                ? palette.selected
                                : palette.hover,
                          },
                        ]}
                      >
                        <View
                          style={[styles.cardAccentBar, { backgroundColor: cardToneColor }]}
                        />
                        <View style={styles.cardBody}>
                          <View style={styles.cardTopRow}>
                            <Text
                              numberOfLines={1}
                              ellipsizeMode="tail"
                              style={[styles.cardTitle, { color: palette.foreground }]}
                            >
                              {card.title}
                            </Text>
                            {card.rightTag ? (
                              <Text
                                numberOfLines={1}
                                style={[
                                  styles.cardRightTag,
                                  {
                                    color:
                                      card.progressPercent !== undefined
                                        ? palette.accent
                                        : palette.muted,
                                  },
                                ]}
                              >
                                {card.rightTag}
                              </Text>
                            ) : null}
                          </View>

                          <View style={styles.cardBottomRow}>
                            <Text
                              numberOfLines={1}
                              ellipsizeMode="tail"
                              style={[styles.cardStatusText, { color: cardToneColor }]}
                            >
                              {card.statusText}
                            </Text>
                          </View>

                          {card.progressPercent !== undefined ? (
                            <View
                              style={[
                                styles.progressTrack,
                                { backgroundColor: palette.guide },
                              ]}
                            >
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
                        </View>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            );
          })
        )}
      </ScrollView>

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
          已隐藏 {model.hiddenWorkspaceCount} 个工作区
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
          <Text style={[styles.switchReposText, { color: palette.accent }]}>
            仓库树
          </Text>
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
  },
  ctaWrap: {
    paddingHorizontal: 8,
    paddingTop: 6,
    paddingBottom: 8,
    borderBottomWidth: 1,
  },
  primaryCta: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    minHeight: 40,
    minWidth: 0,
    borderRadius: 8,
    paddingVertical: 8,
    paddingHorizontal: 10,
  },
  primaryCtaText: {
    fontSize: 12,
    fontWeight: "600",
    flexShrink: 1,
  },
  listScroll: {
    flex: 1,
    minHeight: 0,
  },
  listContent: {
    paddingHorizontal: 8,
    paddingTop: 8,
    paddingBottom: 14,
    gap: 10,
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
  },
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    minWidth: 0,
    paddingHorizontal: 2,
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
    maxWidth: "45%",
  },
  cardsWrap: {
    gap: 5,
  },
  card: {
    flexDirection: "row",
    alignItems: "stretch",
    minHeight: 44,
    borderWidth: 1,
    borderRadius: 8,
    overflow: "hidden",
    minWidth: 0,
  },
  cardAccentBar: {
    width: 3,
    flexShrink: 0,
  },
  cardBody: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 3,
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
    minWidth: 0,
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
  footer: {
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
});
