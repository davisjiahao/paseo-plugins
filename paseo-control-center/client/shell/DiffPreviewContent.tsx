import { useMemo, useState } from "react"; // 引入 React 状态与记忆化钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入 React Native 基础布局组件（取消内嵌纵向双滚）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题色板类型
import { Icon } from "@getpaseo/plugin/client/ui"; // 引入宿主 Lucide 图标组件
import type { PreviewFileDiff, PreviewSummaryItem } from "../../shared/types"; // 引入单文件脱敏 Diff 与摘要共享类型
import { SegmentedControl, StatusPill } from "./primitives"; // 引入 T01 无重描边分段器与柔和状态胶囊
import { shellStyles } from "./styles"; // 引入公共壳层样式
import { analyzeDiffPreviewFiles } from "./takeover-preview-state"; // 引入 Diff 降级与统计分析纯函数
import { derivePccTheme, getToneTint, withAlpha } from "./theme-derive"; // 引入亮/暗派生色引擎（柔和红绿 Diff 底色）
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING, type SemanticTone } from "./tokens"; // 引入共享设计 Token（零硬编码 hex）

// 改动原因：T04 升级 DiffPreviewContent：接入 derivePccTheme 柔和红绿行底色/行号槽与左侧色条、SegmentedControl 三视图切换与 StatusPill 去套娃边框，并移除固定像素高度嵌套双滚，适配 TakeoverModal 与 HooksTab 单滚容器；影响范围：client/shell/、client/tabs/hooks/

export type DiffPreviewViewMode = "structured_and_diff" | "diff_only" | "before_after"; // 三模式切换枚举

export interface DiffPreviewContentProps { // 通用 Diff 预览组件入参
  readonly theme: PluginTheme; // 宿主主题色板
  readonly files: readonly PreviewFileDiff[]; // 脱敏后的变更文件列表
  readonly warnings?: readonly string[]; // 预览告警列表（如缺失映射保留旧引用）
  readonly testIDPrefix?: string; // 测试标识前缀，默认 pcc-diff
  readonly defaultViewMode?: DiffPreviewViewMode; // 默认预览模式
}

const diffStyles = StyleSheet.create({ // Diff 预览局部样式（去套娃边框、零硬编码高度）
  container: {
    gap: PCC_SPACING.md,
  },
  summaryHeader: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  summaryMetaGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  accordionCard: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    overflow: "hidden",
  },
  accordionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 9,
  },
  accordionTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    flexShrink: 1,
  },
  accordionStatsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  accordionBody: {
    borderTopWidth: 1,
    gap: PCC_SPACING.sm,
  },
  bodyInnerPadding: {
    padding: 10,
    gap: PCC_SPACING.sm,
  },
  summaryItemsWrap: {
    flexDirection: "column",
    gap: 6,
    paddingHorizontal: 10,
    paddingTop: 10,
    minWidth: 0,
  },
  summaryChip: {
    flexDirection: "row",
    alignItems: "flex-start",
    maxWidth: "100%",
    flexShrink: 1,
    minWidth: 0,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: PCC_SPACING.sm,
    paddingVertical: 5,
  },
  summaryChipText: {
    flex: 1,
    flexShrink: 1,
    minWidth: 0,
    lineHeight: 16,
  },
  codeSurface: {
    overflow: "hidden",
  },
  hunkHeader: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderBottomWidth: 1,
  },
  hunkHeaderText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontFamily: "monospace",
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  diffLineRow: {
    flexDirection: "row",
    alignItems: "stretch",
    borderLeftWidth: 3,
  },
  gutterPair: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 2,
    paddingHorizontal: 4,
    gap: 4,
  },
  lineNoCol: {
    width: 28,
    textAlign: "right",
    fontSize: PCC_FONT_SIZE.micro,
    fontFamily: "monospace",
  },
  lineCodeWrap: {
    flex: 1,
    flexDirection: "row",
    alignItems: "flex-start",
    paddingVertical: 2,
    paddingLeft: 4,
    paddingRight: 10,
    gap: 6,
  },
  prefixCol: {
    width: 12,
    textAlign: "center",
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  lineCodeText: {
    flex: 1,
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
    lineHeight: 17,
  },
  plainDiffPane: {
    padding: 10,
  },
  beforeAfterPane: {
    gap: PCC_SPACING.sm,
    padding: 10,
  },
  beforeAfterBlock: {
    borderRadius: PCC_RADIUS.control,
    borderLeftWidth: 3,
    padding: 10,
    gap: 6,
  },
  noticeBanner: {
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 4,
  },
  dimPill: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
  },
  dimPillText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});

function formatSummaryItemText(item: PreviewSummaryItem): string { // 格式化单条语义变更摘要文案
  const actionLabel = item.kind === "add" ? "新增" : item.kind === "remove" ? "移除" : "更新"; // 映射中文动作标签
  const targetPath = item.path ?? "配置项"; // 兼容 safe_summary 省略路径场景
  if (item.beforePreview !== undefined && item.afterPreview !== undefined) {
    return `${actionLabel} ${targetPath}: ${item.beforePreview} -> ${item.afterPreview}`; // 展示前后值变化
  }
  if (item.afterPreview !== undefined) {
    return `${actionLabel} ${targetPath}: ${item.afterPreview}`; // 仅展示新值
  }
  return `${actionLabel} ${targetPath}`; // 仅展示动作与路径
}

const VIEW_MODE_OPTIONS: ReadonlyArray<{ readonly id: DiffPreviewViewMode; readonly label: string }> = [ // 三视图分段定义
  { id: "structured_and_diff", label: "结构化摘要 + Diff" },
  { id: "diff_only", label: "仅 Diff" },
  { id: "before_after", label: "修改前后对比" },
];

export function DiffPreviewContent({ // 可复用结构化 Diff 预览内容区
  theme,
  files,
  warnings,
  testIDPrefix = "pcc-diff",
  defaultViewMode = "structured_and_diff",
}: DiffPreviewContentProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]); // 派生亮/暗柔和色板
  const analysis = useMemo(() => analyzeDiffPreviewFiles(files), [files]); // 统一计算统计与降级策略
  const [viewMode, setViewMode] = useState<DiffPreviewViewMode>(defaultViewMode); // 当前预览视图模式
  const [collapsedPaths, setCollapsedPaths] = useState<Record<string, boolean>>({}); // 按路径记录折叠态（默认展开）

  // 增删行行号槽加深 tint，增强双栏行号可读性且保持亮/暗自适应
  const addGutterBg = useMemo(
    () => withAlpha(theme.colors.statusSuccess, derived.isDark ? 0.24 : 0.16, derived.diffAddBg),
    [derived.diffAddBg, derived.isDark, theme.colors.statusSuccess],
  );
  const removeGutterBg = useMemo(
    () => withAlpha(theme.colors.statusDanger, derived.isDark ? 0.24 : 0.15, derived.diffRemoveBg),
    [derived.diffRemoveBg, derived.isDark, theme.colors.statusDanger],
  );

  const toggleFile = (filePath: string) => { // 切换单个文件手风琴展开/收起状态
    setCollapsedPaths((prev) => ({
      ...prev,
      [filePath]: !prev[filePath],
    }));
  };

  return (
    <View testID={`${testIDPrefix}-container`} style={diffStyles.container}>
      {/* 1. 预览告警提示条（如缺失真实映射而原样保留旧引用） */}
      {warnings && warnings.length > 0 && (
        <View
          testID={`${testIDPrefix}-warnings`}
          style={[
            diffStyles.noticeBanner,
            { backgroundColor: derived.tintWarning },
          ]}
        >
          <View style={shellStyles.titleGroup}>
            <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
            <Text style={[shellStyles.buttonText, { color: theme.colors.statusWarning }]}>
              预览注意事项（{warnings.length}）
            </Text>
          </View>
          {warnings.map((warning, idx) => (
            <Text key={`${idx}-${warning}`} style={[shellStyles.subtitleText, { color: theme.colors.foreground }]}>
              • {warning}
            </Text>
          ))}
        </View>
      )}

      {/* 2. 结构化变更摘要头 + 三模式 SegmentedControl */}
      <View
        testID={`${testIDPrefix}-summary-header`}
        style={[
          diffStyles.summaryHeader,
          { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
        ]}
      >
        <View style={diffStyles.summaryMetaGroup}>
          <Text style={[shellStyles.diffPath, { color: theme.colors.foreground }]}>
            影响 {analysis.totalFiles} 个文件
          </Text>
          {!analysis.isLegacyFallback && (
            <>
              <StatusPill theme={theme} label={`+${analysis.totalAdded}`} tone="success" showDot={false} />
              <StatusPill theme={theme} label={`-${analysis.totalRemoved}`} tone="danger" showDot={false} />
            </>
          )}
          <StatusPill
            theme={theme}
            label={`已脱敏 ${analysis.totalRedacted} 处`}
            tone={analysis.totalRedacted > 0 ? "warning" : "muted"}
            showDot={false}
          />
        </View>

        {/* 旧服务端省略全部扩展字段时降级单视图展示 redactedDiff，不展示无效切换胶囊 */}
        {!analysis.isLegacyFallback && (
          <SegmentedControl
            theme={theme}
            compact
            testID={`${testIDPrefix}-mode-switch`}
            value={viewMode}
            onChange={setViewMode}
            items={VIEW_MODE_OPTIONS.map((option) => ({
              value: option.id,
              label: option.label,
              testID: `${testIDPrefix}-mode-${option.id}`,
            }))}
          />
        )}
      </View>

      {/* 3. 可折叠文件手风琴卡片列表（直接随外层弹窗单滚动容器展开，彻底消除双重滚动） */}
      {analysis.entries.map((entry) => {
        const { file, renderKind, truncated } = entry;
        const expanded = !collapsedPaths[file.path]; // 默认展开以便直接审阅
        const actionBadgeLabel = renderKind === "empty" ? "无变化" : file.willCreate ? "新建" : "修改";
        const actionBadgeTone: SemanticTone =
          renderKind === "empty" ? "muted" : file.willCreate ? "success" : "accent";

        return (
          <View
            key={file.path}
            testID={`${testIDPrefix}-file-${file.path}`}
            style={[
              diffStyles.accordionCard,
              { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
            ]}
          >
            {/* 文件手风琴头部 */}
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              onPress={() => toggleFile(file.path)}
              style={({ pressed }) => [
                diffStyles.accordionHeader,
                {
                  backgroundColor: pressed ? derived.surfaceHover : theme.colors.surface2,
                },
              ]}
            >
              <View style={diffStyles.accordionTitleRow}>
                <Icon
                  name={expanded ? "ChevronDown" : "ChevronRight"}
                  size={15}
                  color={theme.colors.foregroundMuted}
                />
                <Text
                  style={[shellStyles.diffPath, { color: theme.colors.foreground, fontFamily: "monospace" }]}
                  numberOfLines={1}
                >
                  {file.path}
                </Text>
                <StatusPill theme={theme} label={actionBadgeLabel} tone={actionBadgeTone} showDot={false} />
                {file.dimension && (
                  <View style={[diffStyles.dimPill, { backgroundColor: derived.surfaceCard }]}>
                    <Text style={[diffStyles.dimPillText, { color: theme.colors.foregroundMuted }]}>
                      {file.dimension === "providers" ? "Providers" : "MCP"}
                    </Text>
                  </View>
                )}
                {(file.redactedCount ?? 0) > 0 && (
                  <StatusPill
                    theme={theme}
                    label={`已脱敏 ${file.redactedCount} 处`}
                    tone="warning"
                    showDot={false}
                  />
                )}
              </View>

              {(file.addedLines !== undefined || file.removedLines !== undefined) && (
                <View style={diffStyles.accordionStatsRow}>
                  <StatusPill theme={theme} label={`+${file.addedLines ?? 0}`} tone="success" showDot={false} />
                  <StatusPill theme={theme} label={`-${file.removedLines ?? 0}`} tone="danger" showDot={false} />
                </View>
              )}
            </Pressable>

            {/* 展开后的文件内容正文 */}
            {expanded && (
              <View
                style={[
                  diffStyles.accordionBody,
                  { borderTopColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
                ]}
              >
                {/* 分支 A：diffMode === "empty" 或 hasChanges === false */}
                {renderKind === "empty" && (
                  <View style={diffStyles.bodyInnerPadding}>
                    <View
                      testID={`${testIDPrefix}-empty-${file.path}`}
                      style={[diffStyles.noticeBanner, { backgroundColor: derived.tintMuted }]}
                    >
                      <Text style={[shellStyles.subtitleText, { color: theme.colors.foregroundMuted }]}>
                        无实质内容变更（跳过标准 Diff 解析）
                      </Text>
                    </View>
                  </View>
                )}

                {/* 分支 B：diffMode === "safe_summary" */}
                {renderKind === "safe_summary" && (
                  <View style={diffStyles.bodyInnerPadding}>
                    <View
                      testID={`${testIDPrefix}-safe-summary-${file.path}`}
                      style={[diffStyles.noticeBanner, { backgroundColor: derived.tintWarning }]}
                    >
                      <Text style={[shellStyles.buttonText, { color: theme.colors.statusWarning }]}>
                        安全脱敏摘要模式（已隐藏复杂含密或超界配置明细）
                      </Text>
                    </View>
                    <View style={[diffStyles.plainDiffPane, { backgroundColor: theme.colors.surface0, borderRadius: PCC_RADIUS.control }]}>
                      <Text style={[shellStyles.diffCode, { color: theme.colors.foreground }]}>
                        {file.redactedDiff}
                      </Text>
                    </View>
                  </View>
                )}

                {/* 分支 C：旧服务端仅提供 redactedDiff 降级展示 */}
                {renderKind === "legacy_redacted_diff" && (
                  <View style={diffStyles.plainDiffPane}>
                    <Text style={[shellStyles.diffCode, { color: theme.colors.foregroundMuted }]}>
                      {file.redactedDiff}
                    </Text>
                  </View>
                )}

                {/* 分支 D：结构化 Unified Diff */}
                {renderKind === "unified" && (
                  <View style={diffStyles.codeSurface}>
                    {truncated && (
                      <View style={{ paddingHorizontal: 10, paddingTop: 10 }}>
                        <View
                          testID={`${testIDPrefix}-truncated-${file.path}`}
                          style={[diffStyles.noticeBanner, { backgroundColor: derived.tintWarning }]}
                        >
                          <Text style={[shellStyles.subtitleText, { color: theme.colors.statusWarning }]}>
                            差异规模超过有界 LCS 矩阵上限，已降级展示受控截断摘要。
                          </Text>
                        </View>
                      </View>
                    )}

                    {/* 结构化语义变更摘要胶囊（柔和 tint 无重边框） */}
                    {viewMode === "structured_and_diff" && file.summaryItems && file.summaryItems.length > 0 && (
                      <View style={diffStyles.summaryItemsWrap}>
                        {file.summaryItems.map((item, idx) => {
                          const chipTone: SemanticTone =
                            item.kind === "add" ? "success" : item.kind === "remove" ? "danger" : "accent";
                          const palette = getToneTint(derived, chipTone);
                          return (
                            <View
                              key={`${idx}-${item.path ?? "item"}`}
                              style={[diffStyles.summaryChip, { backgroundColor: palette.bg }]}
                            >
                              <Text
                                numberOfLines={3}
                                ellipsizeMode="tail"
                                style={[shellStyles.captionText, diffStyles.summaryChipText, { color: palette.fg }]}
                              >
                                {formatSummaryItemText(item)}
                              </Text>
                            </View>
                          );
                        })}
                      </View>
                    )}

                    {/* 修改前后全文对比模式 */}
                    {viewMode === "before_after" ? (
                      <View style={diffStyles.beforeAfterPane}>
                        {entry.hasBeforeAfter ? (
                          <>
                            <View
                              style={[
                                diffStyles.beforeAfterBlock,
                                {
                                  borderLeftColor: theme.colors.statusDanger,
                                  backgroundColor: derived.diffRemoveBg,
                                },
                              ]}
                            >
                              <Text style={[shellStyles.captionText, { color: theme.colors.statusDanger }]}>
                                修改前（已脱敏）
                              </Text>
                              <Text style={[shellStyles.diffCode, { color: theme.colors.foreground }]}>
                                {file.beforeRedacted ?? "（空文件）"}
                              </Text>
                            </View>
                            <View
                              style={[
                                diffStyles.beforeAfterBlock,
                                {
                                  borderLeftColor: theme.colors.statusSuccess,
                                  backgroundColor: derived.diffAddBg,
                                },
                              ]}
                            >
                              <Text style={[shellStyles.captionText, { color: theme.colors.statusSuccess }]}>
                                修改后（已脱敏）
                              </Text>
                              <Text style={[shellStyles.diffCode, { color: theme.colors.foreground }]}>
                                {file.afterRedacted ?? "（空文件）"}
                              </Text>
                            </View>
                          </>
                        ) : (
                          <Text style={[shellStyles.diffCode, { color: theme.colors.foregroundMuted }]}>
                            {file.redactedDiff}
                          </Text>
                        )}
                      </View>
                    ) : (
                      /* 双栏行号 Unified Diff（亮/暗自适应红绿底色 tint + 行号槽 + 左侧色条） */
                      <View style={{ paddingTop: viewMode === "structured_and_diff" && file.summaryItems?.length ? 8 : 0 }}>
                        {file.hunks && file.hunks.length > 0 ? (
                          <View>
                            {file.hunks.map((hunk, hunkIdx) => (
                              <View key={`${hunkIdx}-${hunk.header}`}>
                                <View
                                  style={[
                                    diffStyles.hunkHeader,
                                    {
                                      borderBottomColor: derived.borderSubtle,
                                      backgroundColor: derived.diffHunkBg,
                                    },
                                  ]}
                                >
                                  <Text style={[diffStyles.hunkHeaderText, { color: theme.colors.accent }]}>
                                    {hunk.header}
                                  </Text>
                                </View>
                                {hunk.lines.map((line, lineIdx) => {
                                  const isAdd = line.type === "add";
                                  const isRemove = line.type === "remove";
                                  const lineTone = isAdd
                                    ? theme.colors.statusSuccess
                                    : isRemove
                                      ? theme.colors.statusDanger
                                      : theme.colors.foregroundMuted;
                                  const leftBarColor = isAdd || isRemove ? lineTone : "transparent";
                                  const rowBg = isAdd
                                    ? derived.diffAddBg
                                    : isRemove
                                      ? derived.diffRemoveBg
                                      : derived.surfaceCard;
                                  const gutterBg = isAdd
                                    ? addGutterBg
                                    : isRemove
                                      ? removeGutterBg
                                      : "transparent";
                                  const prefixChar = isAdd ? "+" : isRemove ? "-" : " ";

                                  return (
                                    <View
                                      key={`${hunkIdx}-${lineIdx}`}
                                      style={[
                                        diffStyles.diffLineRow,
                                        { borderLeftColor: leftBarColor, backgroundColor: rowBg },
                                      ]}
                                    >
                                      <View style={[diffStyles.gutterPair, { backgroundColor: gutterBg }]}>
                                        <Text style={[diffStyles.lineNoCol, { color: isAdd || isRemove ? lineTone : theme.colors.foregroundMuted }]}>
                                          {line.oldLine ?? ""}
                                        </Text>
                                        <Text style={[diffStyles.lineNoCol, { color: isAdd || isRemove ? lineTone : theme.colors.foregroundMuted }]}>
                                          {line.newLine ?? ""}
                                        </Text>
                                      </View>
                                      <View style={diffStyles.lineCodeWrap}>
                                        <Text style={[diffStyles.prefixCol, { color: lineTone }]}>{prefixChar}</Text>
                                        <Text
                                          style={[
                                            diffStyles.lineCodeText,
                                            { color: isAdd || isRemove ? lineTone : theme.colors.foreground },
                                          ]}
                                        >
                                          {line.text}
                                        </Text>
                                      </View>
                                    </View>
                                  );
                                })}
                              </View>
                            ))}
                          </View>
                        ) : (
                          <View style={diffStyles.plainDiffPane}>
                            <Text style={[shellStyles.diffCode, { color: theme.colors.foregroundMuted }]}>
                              {file.redactedDiff}
                            </Text>
                          </View>
                        )}
                      </View>
                    )}
                  </View>
                )}
              </View>
            )}
          </View>
        );
      })}
    </View>
  );
}
