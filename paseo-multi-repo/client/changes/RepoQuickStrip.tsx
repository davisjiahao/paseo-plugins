import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { RepoQuickStripItem } from "./repo-quick-strip-model";

export interface RepoQuickStripProps {
  readonly items: readonly RepoQuickStripItem[];
  readonly focusedRepoId: string | null;
  readonly narrow: boolean;
  readonly theme: PluginTheme;
  readonly onSelectRepo: (repoId: string | null) => void;
}

/**
 * Phase 1：顶部 36px（窄屏 44px）横向可滚动切仓胶囊条。
 * 展示各子仓 alias、变更文件数角标与未审状态点，点击同步 ui-store focusedRepo。
 */
export function RepoQuickStrip({
  items,
  focusedRepoId,
  narrow,
  theme,
  onSelectRepo,
}: RepoQuickStripProps) {
  if (items.length <= 1) {
    return null;
  }

  return (
    <View
      accessibilityRole="tablist"
      accessibilityLabel="快速切仓导航条"
      style={[
        styles.container,
        {
          height: narrow ? 44 : 36,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
      ]}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={[
          styles.scrollContent,
          narrow ? styles.scrollContentNarrow : null,
        ]}
      >
        <Pressable
          accessibilityRole="tab"
          accessibilityLabel="显示全部子仓"
          accessibilityState={{ selected: focusedRepoId === null }}
          onPress={() => onSelectRepo(null)}
          style={({ pressed }) => [
            styles.pill,
            narrow ? styles.pillNarrow : null,
            {
              borderColor: focusedRepoId === null ? theme.colors.accent : theme.colors.border,
              backgroundColor:
                focusedRepoId === null
                  ? `${theme.colors.accent}18`
                  : pressed
                    ? theme.colors.surface2
                    : theme.colors.surface0,
            },
          ]}
        >
          <Icon
            name="Layers"
            size={12}
            color={focusedRepoId === null ? theme.colors.accent : theme.colors.foregroundMuted}
          />
          <Text
            style={[
              styles.pillLabel,
              {
                color: focusedRepoId === null ? theme.colors.accent : theme.colors.foreground,
                fontWeight: focusedRepoId === null ? "600" : "500",
              },
            ]}
          >
            全部 ({items.length})
          </Text>
        </Pressable>

        {items.map((item) => {
          const active = item.focused;
          const dotColor =
            item.staleCount > 0
              ? theme.colors.statusWarning
              : item.hasUnreviewed
                ? theme.colors.accent
                : null;
          return (
            <Pressable
              key={item.repoId}
              accessibilityRole="tab"
              accessibilityLabel={`切换至子仓 ${item.alias}，${item.changedFiles} 个变更文件`}
              accessibilityState={{ selected: active }}
              onPress={() => onSelectRepo(active ? null : item.repoId)}
              style={({ pressed }) => [
                styles.pill,
                narrow ? styles.pillNarrow : null,
                {
                  borderColor: active ? theme.colors.accent : theme.colors.border,
                  backgroundColor: active
                    ? `${theme.colors.accent}18`
                    : pressed
                      ? theme.colors.surface2
                      : theme.colors.surface0,
                },
              ]}
            >
              {dotColor ? (
                <View style={[styles.unreviewedDot, { backgroundColor: dotColor }]} />
              ) : null}
              <Text
                numberOfLines={1}
                style={[
                  styles.pillLabel,
                  {
                    color: active ? theme.colors.accent : theme.colors.foreground,
                    fontWeight: active ? "600" : "500",
                  },
                ]}
              >
                {item.alias}
              </Text>
              {item.changedFiles > 0 ? (
                <View
                  style={[
                    styles.countBadge,
                    {
                      backgroundColor: active
                        ? `${theme.colors.accent}24`
                        : theme.colors.surface2,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.countBadgeText,
                      {
                        color: active ? theme.colors.accent : theme.colors.foregroundMuted,
                      },
                    ]}
                  >
                    {item.changedFiles}
                  </Text>
                </View>
              ) : null}
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    borderBottomWidth: 1,
    justifyContent: "center",
  },
  scrollContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  scrollContentNarrow: {
    paddingVertical: 2,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 26,
    paddingHorizontal: 9,
    borderRadius: 999,
    borderWidth: 1,
  },
  pillNarrow: {
    minHeight: 38,
    height: 38,
    paddingHorizontal: 11,
  },
  pillLabel: {
    fontSize: 12,
    maxWidth: 130,
  },
  unreviewedDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  countBadge: {
    borderRadius: 999,
    paddingHorizontal: 5,
    paddingVertical: 1,
    minWidth: 18,
    alignItems: "center",
  },
  countBadgeText: {
    fontSize: 10,
    fontWeight: "600",
  },
});
