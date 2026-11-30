// MR-01：引入 useEffect/useRef/useState 支撑窄栏内联 Diff 有界分页状态与切页回顶（不影响宽屏 FlatList）
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
// MR-01：引入 ScrollView 类型注解用于 inlineScrollRef.scrollTo 回顶调用
import {
  Platform,
  Pressable,
  type ScrollView as NativeScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { FlatList, Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import type { FileDiff } from "../../shared/schema";
import {
  // MR-01：引入窄栏分页每页上限常量与纯分页函数
  INLINE_DIFF_PAGE_SIZE,
  countRenderedDiffLines,
  flattenSplitHunks,
  flattenUnifiedHunks,
  paginateDiffRows,
  resolveMonospaceFontFamily,
  shouldUseHorizontalDiffScroll,
  type SplitRenderRow,
  type UnifiedRenderRow,
} from "./diff-model";

// iOS 原生不识别 "monospace" 字体族，统一经 helper 按平台解析（影响 DiffViewer 等宽代码/行号显示）
const MONOSPACE_FONT_FAMILY = resolveMonospaceFontFamily(Platform.OS);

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
  /** 是否嵌入外层垂直 ScrollView 内（为 true 时改用 nestedScrollEnabled ScrollView 渲染，避免 RN 嵌套虚拟列表警告）。 */
  readonly nestedInScrollView?: boolean;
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
  nestedInScrollView = false,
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

  // MR-01：窄栏内联分页当前页码状态（1-based）；须声明在全部条件 return 之前遵守 Rules of Hooks
  const [inlinePage, setInlinePage] = useState(1);
  // MR-01：窄栏内联纵向 ScrollView 引用，切页后立即回顶防止停留在旧偏移
  const inlineScrollRef = useRef<NativeScrollView | null>(null);

  // MR-01：切换文件、仓库、diff 范围或 Unified/Split 视图模式时重置回第 1 页（不影响同文件加载完整 Diff）
  useEffect(() => {
    setInlinePage(1);
    // 切换文件或视图时同步复位内联滚动位置到顶部
    inlineScrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [diff?.repoId, diff?.path, diff?.scope, diff?.commitSha, viewMode]);

  // MR-01：仅在窄栏 nestedInScrollView 且 Unified 模式下做有界切片（单页最多挂载 200 行）
  const unifiedInlinePage = useMemo(
    () =>
      nestedInScrollView && viewMode === "unified"
        ? paginateDiffRows(unifiedRows, inlinePage, INLINE_DIFF_PAGE_SIZE)
        : null,
    [nestedInScrollView, viewMode, unifiedRows, inlinePage],
  );
  // MR-01：仅在窄栏 nestedInScrollView 且 Split 模式下做有界切片（单页最多挂载 200 行）
  const splitInlinePage = useMemo(
    () =>
      nestedInScrollView && viewMode === "split"
        ? paginateDiffRows(splitRows, inlinePage, INLINE_DIFF_PAGE_SIZE)
        : null,
    [nestedInScrollView, viewMode, splitRows, inlinePage],
  );
  // MR-01：汇总当前生效的窄栏分页切片结果，供分页条展示与翻页边界判定使用
  const activeInlinePage = viewMode === "unified" ? unifiedInlinePage : splitInlinePage;

  // MR-01：当 Diff 行数缩减导致历史页码越界时同步钳制 inlinePage，避免状态与实际页码漂移
  useEffect(() => {
    if (activeInlinePage && inlinePage !== activeInlinePage.page) {
      setInlinePage(activeInlinePage.page);
    }
  }, [activeInlinePage, inlinePage]);

  // MR-01：统一处理窄栏翻页动作并在切换后复位滚动条至该页顶部
  const handleSelectInlinePage = useCallback((targetPage: number) => {
    setInlinePage(targetPage);
    inlineScrollRef.current?.scrollTo({ y: 0, animated: false });
  }, []);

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
          // MR-01：窄栏内联模式下略微收紧截断栏内边距，减少 280px 视口纵向占用
          nestedInScrollView ? styles.truncatedFooterCompact : null,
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
  }, [diff, isFetching, maxLines, nestedInScrollView, onLoadFullDiff, renderedLines, theme]);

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

  const listContentStyle = compact ? styles.compactContent : styles.fullContent;
  const listStyle = [styles.flatList, { backgroundColor: theme.colors.surface0 }];

  // MR-01：窄屏内联预览嵌套在外层垂直 ScrollView 内，仅挂载当前有界分页切片（<= 200 行）并配合 nestedScrollEnabled 避免全量挂载与嵌套虚拟列表告警
  const listNode = nestedInScrollView ? (
    <ScrollView
      ref={inlineScrollRef}
      nestedScrollEnabled
      style={listStyle}
      contentContainerStyle={listContentStyle}
    >
      {viewMode === "unified"
        ? (unifiedInlinePage?.items ?? []).map((item) => (
            // MR-01：为内联挂载行标记 testID，便于移动端 QA 实测核验单页 DOM 行数 <= 200
            <View key={item.key} testID="inline-diff-row">
              {renderUnifiedItem({ item })}
            </View>
          ))
        : (splitInlinePage?.items ?? []).map((item) => (
            // MR-01：Split 内联分页同样仅挂载当前页切片，切换模式不触发全量节点重建
            <View key={item.key} testID="inline-diff-row">
              {renderSplitItem({ item })}
            </View>
          ))}
    </ScrollView>
  ) : viewMode === "unified" ? (
    <FlatList<UnifiedRenderRow>
      data={unifiedRows}
      keyExtractor={(item) => item.key}
      renderItem={renderUnifiedItem}
      ListFooterComponent={renderFooter}
      windowSize={7}
      initialNumToRender={40}
      maxToRenderPerBatch={40}
      removeClippedSubviews={Platform.OS !== "web"}
      style={listStyle}
      contentContainerStyle={listContentStyle}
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
      style={listStyle}
      contentContainerStyle={listContentStyle}
    />
  );

  // MR-01：窄栏分页控制条固定在 viewerFrame 底部、horizontalScroll 外层，避免 Split 横向滚动带出视口；仅超过 1 页时展示
  const inlinePaginationBar =
    nestedInScrollView && activeInlinePage && activeInlinePage.totalPages > 1 ? (
      <View
        testID="inline-diff-pagination"
        style={[
          styles.paginationBar,
          {
            borderTopColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      >
        {/* 展示当前页码与 1-based 行区间，便于确认可访问至末行 */}
        <Text style={[styles.paginationInfo, { color: theme.colors.foregroundMuted }]}>
          {`第 ${activeInlinePage.page}/${activeInlinePage.totalPages} 页 · ${activeInlinePage.startRow}-${activeInlinePage.endRow} / ${activeInlinePage.totalItems} 行`}
        </Text>
        {/* 首页/上一页/下一页/末页按钮组：支持换行防 390px 宽度溢出，统一提供 32px 最小高度与 hitSlop 触控热区 */}
        <View style={styles.paginationActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="首页"
            hitSlop={6}
            disabled={!activeInlinePage.hasPrev}
            onPress={() => handleSelectInlinePage(1)}
            style={({ pressed }) => [
              styles.paginationBtn,
              {
                borderColor: theme.colors.border,
                backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                opacity: activeInlinePage.hasPrev ? 1 : 0.45,
              },
            ]}
          >
            <Text style={[styles.paginationBtnText, { color: theme.colors.foreground }]}>首页</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="上一页"
            hitSlop={6}
            disabled={!activeInlinePage.hasPrev}
            onPress={() => handleSelectInlinePage(activeInlinePage.page - 1)}
            style={({ pressed }) => [
              styles.paginationBtn,
              {
                borderColor: theme.colors.border,
                backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                opacity: activeInlinePage.hasPrev ? 1 : 0.45,
              },
            ]}
          >
            <Text style={[styles.paginationBtnText, { color: theme.colors.foreground }]}>
              上一页
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="下一页"
            hitSlop={6}
            disabled={!activeInlinePage.hasNext}
            onPress={() => handleSelectInlinePage(activeInlinePage.page + 1)}
            style={({ pressed }) => [
              styles.paginationBtn,
              {
                borderColor: theme.colors.border,
                backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                opacity: activeInlinePage.hasNext ? 1 : 0.45,
              },
            ]}
          >
            <Text style={[styles.paginationBtnText, { color: theme.colors.foreground }]}>
              下一页
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="末页"
            hitSlop={6}
            disabled={!activeInlinePage.hasNext}
            onPress={() => handleSelectInlinePage(activeInlinePage.totalPages)}
            style={({ pressed }) => [
              styles.paginationBtn,
              {
                borderColor: theme.colors.border,
                backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                opacity: activeInlinePage.hasNext ? 1 : 0.45,
              },
            ]}
          >
            <Text style={[styles.paginationBtnText, { color: theme.colors.foreground }]}>末页</Text>
          </Pressable>
        </View>
      </View>
    ) : null;

  // 关闭自动折行，或 compact 窄屏处于 Split 模式（2*260px=520px）时，启用外层横向滚动防止窄屏溢出
  const viewportNode = shouldUseHorizontalDiffScroll({ wrapLines, viewMode, compact }) ? (
    <ScrollView
      horizontal
      style={styles.horizontalScroll}
      contentContainerStyle={styles.horizontalScrollContent}
    >
      {listNode}
    </ScrollView>
  ) : (
    listNode
  );

  // MR-01：窄栏内联模式将分页栏与「加载完整 Diff」截断提示置于横滚外层，任意页均可单一入口触发且不随 Split 横滚漂移
  return (
    <View style={[styles.viewerFrame, { backgroundColor: theme.colors.surface0 }]}>
      {viewportNode}
      {inlinePaginationBar}
      {nestedInScrollView ? renderFooter() : null}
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
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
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
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 11,
    lineHeight: 16,
    textAlign: "right",
    fontVariant: ["tabular-nums"],
  },
  signCell: {
    width: 16,
    flexShrink: 0,
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 12,
    lineHeight: 16,
    textAlign: "center",
    paddingVertical: 2,
  },
  codeText: {
    flex: 1,
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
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
  // MR-01：窄栏内联模式截断提示采用更紧凑间距，兼顾按钮可点性与代码视口高度
  truncatedFooterCompact: {
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  // MR-01：窄栏内联分页条容器（支持 390px 窄屏自动换行，固定在代码视口下方）
  paginationBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderTopWidth: 1,
  },
  // MR-01：分页页码与行范围文案（等宽数字防翻页时布局抖动）
  paginationInfo: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
    flexShrink: 1,
  },
  // MR-01：分页操作按钮组（窄屏下允许换行不溢出）
  paginationActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  // MR-01：分页按钮移动端触控热区（minHeight 32 + hitSlop 6，便于手指稳定点按）
  paginationBtn: {
    minHeight: 32,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderWidth: 1,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  // MR-01：分页按钮文案样式
  paginationBtnText: {
    fontSize: 11,
    fontWeight: "600",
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
