import { memo, useCallback, useMemo } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { FlatList, Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import type { FileDiff } from "../../shared/schema";
import {
  countRenderedDiffLines,
  flattenSplitHunks,
  flattenUnifiedHunks,
  type SplitRenderRow,
  type UnifiedRenderRow,
} from "./diff-model";

export interface DiffViewerProps {
  readonly diff: FileDiff | null | undefined;
  readonly isLoading?: boolean;
  readonly isFetching?: boolean;
  readonly errorMessage?: string | null;
  readonly viewMode: "unified" | "split";
  readonly wrapLines: boolean;
  readonly maxLines: number;
  readonly onLoadFullDiff?: (nextMaxLines: number) => void;
  readonly theme: PluginTheme;
  /** 窄栏内嵌预览时略微收紧内边距。 */
  readonly compact?: boolean;
}

const MAX_ALLOWED_DIFF_LINES = 20_000;

function formatLineNumber(num: number | null | undefined): string {
  if (num === null || num === undefined) return "";
  return String(num);
}

interface UnifiedHunkRowProps {
  readonly row: Extract<UnifiedRenderRow, { kind: "hunk" }>;
  readonly theme: PluginTheme;
  readonly wrapLines: boolean;
}

const UnifiedHunkRow = memo(function UnifiedHunkRow({
  row,
  theme,
  wrapLines,
}: UnifiedHunkRowProps) {
  return (
    <View
      style={[
        styles.hunkRow,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <Text
        numberOfLines={wrapLines ? undefined : 1}
        style={[styles.hunkText, { color: theme.colors.accent }]}
      >
        {row.header}
      </Text>
    </View>
  );
});

interface UnifiedLineRowProps {
  readonly row: Extract<UnifiedRenderRow, { kind: "line" }>;
  readonly theme: PluginTheme;
  readonly wrapLines: boolean;
}

const UnifiedLineRow = memo(function UnifiedLineRow({
  row,
  theme,
  wrapLines,
}: UnifiedLineRowProps) {
  const { line } = row;
  const isAdd = line.kind === "add";
  const isRemove = line.kind === "remove";

  // 复用实证安全的 8 位 hex 透明叠加配色（+18），保证暗/亮主题对比度稳定
  const backgroundColor = isAdd
    ? `${theme.colors.statusSuccess}18`
    : isRemove
      ? `${theme.colors.statusDanger}18`
      : theme.colors.surface0;
  const signColor = isAdd
    ? theme.colors.statusSuccess
    : isRemove
      ? theme.colors.statusDanger
      : theme.colors.foregroundMuted;
  const sign = isAdd ? "+" : isRemove ? "-" : " ";

  return (
    <View style={[styles.lineRow, { backgroundColor }]}>
      <View
        style={[
          styles.unifiedGutter,
          { borderRightColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <Text style={[styles.lineNumText, { color: theme.colors.foregroundMuted }]}>
          {formatLineNumber(line.oldLineNumber)}
        </Text>
        <Text style={[styles.lineNumText, { color: theme.colors.foregroundMuted }]}>
          {formatLineNumber(line.newLineNumber)}
        </Text>
      </View>
      <Text style={[styles.signCell, { color: signColor }]}>{sign}</Text>
      <Text
        style={[
          styles.codeText,
          wrapLines ? styles.codeTextWrap : styles.codeTextNoWrap,
          { color: isAdd || isRemove ? theme.colors.foreground : theme.colors.foregroundMuted },
        ]}
      >
        {line.content.length > 0 ? line.content : " "}
      </Text>
    </View>
  );
});

interface SplitHunkRowProps {
  readonly row: Extract<SplitRenderRow, { kind: "hunk" }>;
  readonly theme: PluginTheme;
  readonly wrapLines: boolean;
}

const SplitHunkRow = memo(function SplitHunkRow({ row, theme, wrapLines }: SplitHunkRowProps) {
  return (
    <View
      style={[
        styles.hunkRow,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <Text
        numberOfLines={wrapLines ? undefined : 1}
        style={[styles.hunkText, { color: theme.colors.accent }]}
      >
        {row.header}
      </Text>
    </View>
  );
});

interface SplitPairRowProps {
  readonly row: Extract<SplitRenderRow, { kind: "pair" }>;
  readonly theme: PluginTheme;
  readonly wrapLines: boolean;
}

const SplitPairRow = memo(function SplitPairRow({ row, theme, wrapLines }: SplitPairRowProps) {
  const { old: oldCell, new: newCell } = row.pair;

  const oldBg = oldCell
    ? oldCell.kind === "remove"
      ? `${theme.colors.statusDanger}18`
      : theme.colors.surface0
    : theme.colors.surface1;
  const newBg = newCell
    ? newCell.kind === "add"
      ? `${theme.colors.statusSuccess}18`
      : theme.colors.surface0
    : theme.colors.surface1;

  const oldSign = oldCell ? (oldCell.kind === "remove" ? "-" : " ") : " ";
  const newSign = newCell ? (newCell.kind === "add" ? "+" : " ") : " ";

  return (
    <View style={styles.splitRow}>
      {/* 左栏：旧版本行 */}
      <View
        style={[
          styles.splitHalf,
          { backgroundColor: oldBg, borderRightColor: theme.colors.border },
        ]}
      >
        <View
          style={[
            styles.splitGutter,
            { borderRightColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <Text style={[styles.lineNumText, { color: theme.colors.foregroundMuted }]}>
            {formatLineNumber(oldCell?.lineNumber)}
          </Text>
        </View>
        <Text
          style={[
            styles.signCell,
            {
              color:
                oldCell?.kind === "remove"
                  ? theme.colors.statusDanger
                  : theme.colors.foregroundMuted,
            },
          ]}
        >
          {oldSign}
        </Text>
        <Text
          style={[
            styles.codeText,
            wrapLines ? styles.codeTextWrap : styles.codeTextNoWrap,
            {
              color:
                oldCell?.kind === "remove"
                  ? theme.colors.foreground
                  : theme.colors.foregroundMuted,
            },
          ]}
        >
          {oldCell ? (oldCell.content.length > 0 ? oldCell.content : " ") : " "}
        </Text>
      </View>

      {/* 右栏：新版本行 */}
      <View style={[styles.splitHalf, { backgroundColor: newBg }]}>
        <View
          style={[
            styles.splitGutter,
            { borderRightColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <Text style={[styles.lineNumText, { color: theme.colors.foregroundMuted }]}>
            {formatLineNumber(newCell?.lineNumber)}
          </Text>
        </View>
        <Text
          style={[
            styles.signCell,
            {
              color:
                newCell?.kind === "add"
                  ? theme.colors.statusSuccess
                  : theme.colors.foregroundMuted,
            },
          ]}
        >
          {newSign}
        </Text>
        <Text
          style={[
            styles.codeText,
            wrapLines ? styles.codeTextWrap : styles.codeTextNoWrap,
            {
              color:
                newCell?.kind === "add" ? theme.colors.foreground : theme.colors.foregroundMuted,
            },
          ]}
        >
          {newCell ? (newCell.content.length > 0 ? newCell.content : " ") : " "}
        </Text>
      </View>
    </View>
  );
});

/**
 * 基于单层 `FlatList` 虚拟化的只读 Unified / Split Diff 渲染器。
 * 替代 `git-tree` 嵌套 `ScrollView.map`，支持长文件截断提示与按需全量加载。
 */
export function DiffViewer({
  diff,
  isLoading = false,
  isFetching = false,
  errorMessage,
  viewMode,
  wrapLines,
  maxLines,
  onLoadFullDiff,
  theme,
  compact = false,
}: DiffViewerProps) {
  const unifiedRows = useMemo(
    () => (viewMode === "unified" && diff ? flattenUnifiedHunks(diff.hunks) : []),
    [diff, viewMode],
  );
  const splitRows = useMemo(
    () => (viewMode === "split" && diff ? flattenSplitHunks(diff.hunks) : []),
    [diff, viewMode],
  );

  const renderedLines = useMemo(
    () => (diff ? countRenderedDiffLines(diff.hunks) : 0),
    [diff],
  );

  const renderUnifiedItem = useCallback(
    ({ item }: { readonly item: UnifiedRenderRow }) =>
      item.kind === "hunk" ? (
        <UnifiedHunkRow row={item} theme={theme} wrapLines={wrapLines} />
      ) : (
        <UnifiedLineRow row={item} theme={theme} wrapLines={wrapLines} />
      ),
    [theme, wrapLines],
  );

  const renderSplitItem = useCallback(
    ({ item }: { readonly item: SplitRenderRow }) =>
      item.kind === "hunk" ? (
        <SplitHunkRow row={item} theme={theme} wrapLines={wrapLines} />
      ) : (
        <SplitPairRow row={item} theme={theme} wrapLines={wrapLines} />
      ),
    [theme, wrapLines],
  );

  const renderFooter = useCallback(() => {
    if (!diff?.truncated) return null;
    const canExpandMore = Boolean(onLoadFullDiff) && maxLines < MAX_ALLOWED_DIFF_LINES;
    const nextMaxLines = Math.min(
      MAX_ALLOWED_DIFF_LINES,
      Math.max(diff.totalLines + 100, maxLines * 4),
    );

    return (
      <View
        style={[
          styles.truncatedFooter,
          {
            borderTopColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      >
        <View style={styles.truncatedInfo}>
          <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
          <Text style={[styles.truncatedText, { color: theme.colors.foregroundMuted }]}>
            {diff.totalLines > 0
              ? `已截断：前 ${renderedLines} / 共 ${diff.totalLines} 行`
              : "Diff 内容超出单次预览阈值，已安全截断"}
          </Text>
        </View>
        {canExpandMore ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="加载完整 Diff"
            onPress={() => onLoadFullDiff?.(nextMaxLines)}
            disabled={isFetching}
            style={({ pressed }) => [
              styles.loadFullBtn,
              {
                borderColor: theme.colors.accent,
                backgroundColor: pressed ? theme.colors.surface2 : `${theme.colors.accent}18`,
                opacity: isFetching ? 0.6 : 1,
              },
            ]}
          >
            <Text style={[styles.loadFullBtnText, { color: theme.colors.accent }]}>
              {isFetching ? "加载中…" : "加载完整 Diff"}
            </Text>
          </Pressable>
        ) : (
          <Text style={[styles.truncatedLimitHint, { color: theme.colors.foregroundMuted }]}>
            已达单文件预览上限（{MAX_ALLOWED_DIFF_LINES.toLocaleString()} 行）
          </Text>
        )}
      </View>
    );
  }, [diff, isFetching, maxLines, onLoadFullDiff, renderedLines, theme]);

  if (isLoading && !diff) {
    return (
      <View style={[styles.stateCenter, { backgroundColor: theme.colors.surface0 }]}>
        <Loading />
      </View>
    );
  }

  const resolvedError = errorMessage || diff?.error;
  if (resolvedError) {
    return (
      <View
        style={[
          styles.stateCard,
          {
            borderColor: theme.colors.statusDanger,
            backgroundColor: `${theme.colors.statusDanger}14`,
          },
        ]}
      >
        <Icon name="AlertCircle" size={18} color={theme.colors.statusDanger} />
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          <Text style={[styles.stateTitle, { color: theme.colors.statusDanger }]}>
            无法读取文件 Diff
          </Text>
          <Text style={[styles.stateDetail, { color: theme.colors.foregroundMuted }]}>
            {resolvedError}
          </Text>
        </View>
      </View>
    );
  }

  if (!diff) {
    return (
      <View
        style={[
          styles.stateCard,
          {
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      >
        <Icon name="FileDiff" size={18} color={theme.colors.foregroundMuted} />
        <Text style={[styles.stateDetail, { color: theme.colors.foregroundMuted }]}>
          请选择左侧变更文件查看只读 Diff
        </Text>
      </View>
    );
  }

  if (diff.isBinary) {
    return (
      <View
        style={[
          styles.stateCard,
          {
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      >
        <Icon name="FileCode" size={18} color={theme.colors.foregroundMuted} />
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={[styles.stateTitle, { color: theme.colors.foreground }]}>
            二进制文件或超大非文本文件
          </Text>
          <Text style={[styles.stateDetail, { color: theme.colors.foregroundMuted }]}>
            {diff.path} 为二进制文件（或超过 512KB 未跟踪文件预览阈值），跳过文本 Diff 渲染。
          </Text>
        </View>
      </View>
    );
  }

  if (diff.hunks.length === 0) {
    return (
      <View
        style={[
          styles.stateCard,
          {
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      >
        <Icon name="CheckCircle2" size={18} color={theme.colors.foregroundMuted} />
        <Text style={[styles.stateDetail, { color: theme.colors.foregroundMuted }]}>
          {diff.path} 当前无文本行级差异（可能为空文件或仅文件模式变更）。
        </Text>
      </View>
    );
  }

  const listNode =
    viewMode === "unified" ? (
      <FlatList<UnifiedRenderRow>
        data={unifiedRows}
        keyExtractor={(item) => item.key}
        renderItem={renderUnifiedItem}
        ListFooterComponent={renderFooter}
        windowSize={7}
        initialNumToRender={40}
        maxToRenderPerBatch={40}
        removeClippedSubviews={Platform.OS !== "web"}
        style={[styles.flatList, { backgroundColor: theme.colors.surface0 }]}
        contentContainerStyle={compact ? styles.compactContent : styles.fullContent}
      />
    ) : (
      <FlatList<SplitRenderRow>
        data={splitRows}
        keyExtractor={(item) => item.key}
        renderItem={renderSplitItem}
        ListFooterComponent={renderFooter}
        windowSize={7}
        initialNumToRender={40}
        maxToRenderPerBatch={40}
        removeClippedSubviews={Platform.OS !== "web"}
        style={[styles.flatList, { backgroundColor: theme.colors.surface0 }]}
        contentContainerStyle={compact ? styles.compactContent : styles.fullContent}
      />
    );

  // 关闭自动折行时，由外层横向 ScrollView 驱动整份 Diff 同步横向滚动
  if (!wrapLines) {
    return (
      <View style={[styles.viewerFrame, { backgroundColor: theme.colors.surface0 }]}>
        <ScrollView
          horizontal
          style={styles.horizontalScroll}
          contentContainerStyle={styles.horizontalScrollContent}
        >
          {listNode}
        </ScrollView>
      </View>
    );
  }

  return (
    <View style={[styles.viewerFrame, { backgroundColor: theme.colors.surface0 }]}>
      {listNode}
    </View>
  );
}

const styles = StyleSheet.create({
  viewerFrame: {
    flex: 1,
    minHeight: 0,
  },
  flatList: {
    flex: 1,
    minWidth: "100%",
  },
  compactContent: {
    paddingBottom: 6,
  },
  fullContent: {
    paddingBottom: 16,
  },
  horizontalScroll: {
    flex: 1,
  },
  horizontalScrollContent: {
    flexGrow: 1,
    minWidth: "100%",
  },
  hunkRow: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderTopWidth: 1,
    borderBottomWidth: 1,
  },
  hunkText: {
    fontFamily: "monospace",
    fontSize: 11,
    lineHeight: 16,
  },
  lineRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    minHeight: 20,
  },
  unifiedGutter: {
    flexDirection: "row",
    width: 84,
    flexShrink: 0,
    borderRightWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 2,
    gap: 6,
  },
  splitRow: {
    flexDirection: "row",
    alignItems: "stretch",
    minHeight: 20,
  },
  splitHalf: {
    flex: 1,
    minWidth: 260,
    flexDirection: "row",
    alignItems: "flex-start",
    borderRightWidth: 1,
  },
  splitGutter: {
    width: 44,
    flexShrink: 0,
    borderRightWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  lineNumText: {
    flex: 1,
    fontFamily: "monospace",
    fontSize: 11,
    lineHeight: 16,
    textAlign: "right",
    fontVariant: ["tabular-nums"],
  },
  signCell: {
    width: 16,
    flexShrink: 0,
    fontFamily: "monospace",
    fontSize: 12,
    lineHeight: 16,
    textAlign: "center",
    paddingVertical: 2,
  },
  codeText: {
    flex: 1,
    fontFamily: "monospace",
    fontSize: 12,
    lineHeight: 16,
    paddingVertical: 2,
    paddingRight: 10,
  },
  codeTextWrap: {
    flexShrink: 1,
    minWidth: 0,
  },
  codeTextNoWrap: {
    flexShrink: 0,
  },
  truncatedFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderTopWidth: 1,
    flexWrap: "wrap",
  },
  truncatedInfo: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  truncatedText: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  truncatedLimitHint: {
    fontSize: 11,
  },
  loadFullBtn: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  loadFullBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  stateCenter: {
    flex: 1,
    minHeight: 140,
    alignItems: "center",
    justifyContent: "center",
  },
  stateCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 12,
    margin: 12,
  },
  stateTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  stateDetail: {
    fontSize: 12,
    lineHeight: 17,
  },
});
