import { useMemo, useState } from "react"; // 引入 React 状态与记忆化钩子
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native"; // 引入 React Native 基础布局与有界滚动组件
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题色板类型
import { Icon } from "@getpaseo/plugin/client/ui"; // 引入宿主 Lucide 图标组件
import type { PreviewFileDiff, PreviewSummaryItem } from "../../shared/types"; // 引入单文件脱敏 Diff 与摘要共享类型
import { analyzeDiffPreviewFiles } from "./takeover-preview-state"; // 引入 Diff 降级与统计分析纯函数
import { shellStyles } from "./styles"; // 引入公共壳层样式
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "./tokens"; // 引入共享设计 Token（零硬编码 hex）

// 改动原因：新建可复用结构化 Diff 预览组件 DiffPreviewContent；业务背景：同时服务 T03 TakeoverModal 与 T05 HooksTab 保存前结构化 Diff 预览，支持三视图切换、可折叠手风琴、双栏行号红绿着色、有界滚动与旧服务端自动降级（03 §6.3, §7.1）；影响范围：client/shell/、client/tabs/hooks/

export type DiffPreviewViewMode = "structured_and_diff" | "diff_only" | "before_after"; // 三模式切换枚举

export interface DiffPreviewContentProps { // 通用 Diff 预览组件入参
  readonly theme: PluginTheme; // 宿主主题色板
  readonly files: readonly PreviewFileDiff[]; // 脱敏后的变更文件列表
  readonly warnings?: readonly string[]; // 预览告警列表（如缺失映射保留旧引用）
  readonly testIDPrefix?: string; // 测试标识前缀，默认 pcc-diff
  readonly defaultViewMode?: DiffPreviewViewMode; // 默认预览模式
}

const diffStyles = StyleSheet.create({ // Diff 预览局部样式（全部使用共享 Token 与 theme.colors.*）
  container: {
    gap: PCC_SPACING.md,
  },
  summaryHeader: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  modeGroup: {
    flexDirection: "row",
    flexWrap: "wrap",
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: 2,
    gap: 2,
  },
  modeButton: {
    paddingHorizontal: PCC_SPACING.sm,
    paddingVertical: 5,
    borderRadius: 6,
  },
  modeText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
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
    paddingVertical: 10,
  },
  accordionTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    flexShrink: 1,
  },
  accordionBody: {
    borderTopWidth: 1,
    padding: 10,
    gap: PCC_SPACING.sm,
  },
  summaryItemsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  summaryChip: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.sm,
    paddingVertical: 4,
  },
  diffScroll: {
    maxHeight: 280,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  hunkHeader: {
    paddingHorizontal: PCC_SPACING.sm,
    paddingVertical: 4,
    borderBottomWidth: 1,
  },
  hunkHeaderText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontFamily: "monospace",
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  diffLineRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderLeftWidth: 2,
    gap: 6,
  },
  lineNoCol: {
    width: 32,
    textAlign: "right",
    fontSize: PCC_FONT_SIZE.micro,
    fontFamily: "monospace",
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
    lineHeight: 16,
  },
  beforeAfterPane: {
    gap: 6,
    padding: PCC_SPACING.sm,
  },
  beforeAfterBlock: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: PCC_SPACING.sm,
    gap: 4,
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

const VIEW_MODE_OPTIONS: ReadonlyArray<{ readonly id: DiffPreviewViewMode; readonly label: string }> = [ // 三视图胶囊定义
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
  const analysis = useMemo(() => analyzeDiffPreviewFiles(files), [files]); // 统一计算统计与降级策略
  const [viewMode, setViewMode] = useState<DiffPreviewViewMode>(defaultViewMode); // 当前预览视图模式
  const [collapsedPaths, setCollapsedPaths] = useState<Record<string, boolean>>({}); // 按路径记录折叠态（默认展开）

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
            shellStyles.banner,
            { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 },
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

      {/* 2. 结构化变更摘要头 + 三模式切换胶囊 */}
      <View
        testID={`${testIDPrefix}-summary-header`}
        style={[
          diffStyles.summaryHeader,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 },
        ]}
      >
        <View style={shellStyles.metaRow}>
          <Text style={[shellStyles.diffPath, { color: theme.colors.foreground }]}>
            影响 {analysis.totalFiles} 个文件
          </Text>
          {!analysis.isLegacyFallback && (
            <>
              <Text style={[shellStyles.buttonText, { color: theme.colors.statusSuccess }]}>
                +{analysis.totalAdded}
              </Text>
              <Text style={[shellStyles.buttonText, { color: theme.colors.statusDanger }]}>
                / -{analysis.totalRemoved} 行
              </Text>
            </>
          )}
          <View
            style={[
              shellStyles.badge,
              { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <Icon name="ShieldCheck" size={11} color={theme.colors.statusWarning} />
            <Text style={[shellStyles.badgeText, { color: theme.colors.statusWarning }]}>
              已脱敏 {analysis.totalRedacted} 处
            </Text>
          </View>
        </View>

        {/* 旧服务端省略全部扩展字段时降级单视图展示 redactedDiff，不展示无效切换胶囊 */}
        {!analysis.isLegacyFallback && (
          <View
            testID={`${testIDPrefix}-mode-switch`}
            style={[
              diffStyles.modeGroup,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            {VIEW_MODE_OPTIONS.map((option) => {
              const active = viewMode === option.id; // 判断是否为当前选中模式
              return (
                <Pressable
                  key={option.id}
                  testID={`${testIDPrefix}-mode-${option.id}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => setViewMode(option.id)}
                  style={[
                    diffStyles.modeButton,
                    {
                      backgroundColor: active ? theme.colors.surface2 : "transparent",
                    },
                  ]}
                >
                  <Text
                    style={[
                      diffStyles.modeText,
                      { color: active ? theme.colors.accent : theme.colors.foregroundMuted },
                    ]}
                  >
                    {option.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        )}
      </View>

      {/* 3. 可折叠文件手风琴卡片列表 */}
      {analysis.entries.map((entry) => {
        const { file, renderKind, truncated } = entry;
        const expanded = !collapsedPaths[file.path]; // 默认展开以便直接审阅
        const actionBadgeLabel = renderKind === "empty" ? "无变化" : file.willCreate ? "新建" : "修改"; // 变更状态徽标文案
        const actionBadgeColor =
          renderKind === "empty"
            ? theme.colors.foregroundMuted
            : file.willCreate
              ? theme.colors.statusSuccess
              : theme.colors.accent;

        return (
          <View
            key={file.path}
            testID={`${testIDPrefix}-file-${file.path}`}
            style={[
              diffStyles.accordionCard,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            {/* 文件手风琴头部 */}
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              onPress={() => toggleFile(file.path)}
              style={diffStyles.accordionHeader}
            >
              <View style={diffStyles.accordionTitleRow}>
                <Icon
                  name={expanded ? "ChevronDown" : "ChevronRight"}
                  size={15}
                  color={theme.colors.foregroundMuted}
                />
                <Text style={[shellStyles.diffPath, { color: theme.colors.foreground }]} numberOfLines={1}>
                  {file.path}
                </Text>
                <View
                  style={[
                    shellStyles.badge,
                    { borderColor: actionBadgeColor, backgroundColor: theme.colors.surface2 },
                  ]}
                >
                  <Text style={[shellStyles.badgeText, { color: actionBadgeColor }]}>{actionBadgeLabel}</Text>
                </View>
                {file.dimension && (
                  <View
                    style={[
                      shellStyles.badge,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                    ]}
                  >
                    <Text style={[shellStyles.badgeText, { color: theme.colors.foregroundMuted }]}>
                      {file.dimension === "providers" ? "Providers" : "MCP"}
                    </Text>
                  </View>
                )}
                {(file.redactedCount ?? 0) > 0 && (
                  <View
                    style={[
                      shellStyles.badge,
                      { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 },
                    ]}
                  >
                    <Text style={[shellStyles.badgeText, { color: theme.colors.statusWarning }]}>
                      已脱敏 {file.redactedCount} 处
                    </Text>
                  </View>
                )}
              </View>

              {(file.addedLines !== undefined || file.removedLines !== undefined) && (
                <View style={shellStyles.actionRow}>
                  <Text style={[shellStyles.captionText, { color: theme.colors.statusSuccess }]}>
                    +{file.addedLines ?? 0}
                  </Text>
                  <Text style={[shellStyles.captionText, { color: theme.colors.statusDanger }]}>
                    -{file.removedLines ?? 0}
                  </Text>
                </View>
              )}
            </Pressable>

            {/* 展开后的文件内容正文 */}
            {expanded && (
              <View
                style={[
                  diffStyles.accordionBody,
                  { borderTopColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                ]}
              >
                {/* 分支 A：diffMode === "empty" 或 hasChanges === false */}
                {renderKind === "empty" && (
                  <View
                    testID={`${testIDPrefix}-empty-${file.path}`}
                    style={[
                      shellStyles.banner,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                    ]}
                  >
                    <Text style={[shellStyles.subtitleText, { color: theme.colors.foregroundMuted }]}>
                      无实质内容变更（跳过标准 Diff 解析）
                    </Text>
                  </View>
                )}

                {/* 分支 B：diffMode === "safe_summary" */}
                {renderKind === "safe_summary" && (
                  <View style={{ gap: PCC_SPACING.sm }}>
                    <View
                      testID={`${testIDPrefix}-safe-summary-${file.path}`}
                      style={[
                        shellStyles.banner,
                        { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 },
                      ]}
                    >
                      <Text style={[shellStyles.buttonText, { color: theme.colors.statusWarning }]}>
                        安全脱敏摘要模式（已隐藏复杂含密或超界配置明细）
                      </Text>
                    </View>
                    <ScrollView
                      nestedScrollEnabled
                      style={[
                        diffStyles.diffScroll,
                        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                      ]}
                    >
                      <View style={diffStyles.beforeAfterPane}>
                        <Text style={[shellStyles.diffCode, { color: theme.colors.foreground }]}>
                          {file.redactedDiff}
                        </Text>
                      </View>
                    </ScrollView>
                  </View>
                )}

                {/* 分支 C：旧服务端仅提供 redactedDiff 降级展示 */}
                {renderKind === "legacy_redacted_diff" && (
                  <ScrollView
                    nestedScrollEnabled
                    style={[
                      diffStyles.diffScroll,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                    ]}
                  >
                    <View style={diffStyles.beforeAfterPane}>
                      <Text style={[shellStyles.diffCode, { color: theme.colors.foregroundMuted }]}>
                        {file.redactedDiff}
                      </Text>
                    </View>
                  </ScrollView>
                )}

                {/* 分支 D：结构化 Unified Diff */}
                {renderKind === "unified" && (
                  <View style={{ gap: PCC_SPACING.sm }}>
                    {truncated && (
                      <View
                        testID={`${testIDPrefix}-truncated-${file.path}`}
                        style={[
                          shellStyles.banner,
                          { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 },
                        ]}
                      >
                        <Text style={[shellStyles.subtitleText, { color: theme.colors.statusWarning }]}>
                          差异规模超过有界 LCS 矩阵上限，已降级展示受控截断摘要。
                        </Text>
                      </View>
                    )}

                    {/* 结构化语义变更摘要胶囊 */}
                    {viewMode === "structured_and_diff" && file.summaryItems && file.summaryItems.length > 0 && (
                      <View style={diffStyles.summaryItemsWrap}>
                        {file.summaryItems.map((item, idx) => {
                          const chipColor =
                            item.kind === "add"
                              ? theme.colors.statusSuccess
                              : item.kind === "remove"
                                ? theme.colors.statusDanger
                                : theme.colors.accent;
                          return (
                            <View
                              key={`${idx}-${item.path ?? "item"}`}
                              style={[
                                diffStyles.summaryChip,
                                { borderColor: chipColor, backgroundColor: theme.colors.surface1 },
                              ]}
                            >
                              <Text style={[shellStyles.captionText, { color: chipColor }]}>
                                {formatSummaryItemText(item)}
                              </Text>
                            </View>
                          );
                        })}
                      </View>
                    )}

                    {/* 修改前后全文对比模式 */}
                    {viewMode === "before_after" ? (
                      <ScrollView
                        nestedScrollEnabled
                        style={[
                          diffStyles.diffScroll,
                          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                        ]}
                      >
                        <View style={diffStyles.beforeAfterPane}>
                          {entry.hasBeforeAfter ? (
                            <>
                              <View
                                style={[
                                  diffStyles.beforeAfterBlock,
                                  { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface0 },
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
                                  { borderColor: theme.colors.statusSuccess, backgroundColor: theme.colors.surface0 },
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
                      </ScrollView>
                    ) : (
                      /* 双栏行号 Unified Diff（支持无 hunks 时自动回落 redactedDiff） */
                      <ScrollView
                        nestedScrollEnabled
                        style={[
                          diffStyles.diffScroll,
                          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                        ]}
                      >
                        {file.hunks && file.hunks.length > 0 ? (
                          <View>
                            {file.hunks.map((hunk, hunkIdx) => (
                              <View key={`${hunkIdx}-${hunk.header}`}>
                                <View
                                  style={[
                                    diffStyles.hunkHeader,
                                    { borderBottomColor: theme.colors.border, backgroundColor: theme.colors.surface2 },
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
                                  const borderColor = isAdd || isRemove ? lineTone : "transparent"; // 仅增删行点亮左侧语义边线
                                  const rowBg = isAdd || isRemove ? theme.colors.surface2 : theme.colors.surface1; // 通过 surface2/surface1 区分浅态背景，零硬编码 hex
                                  const prefixChar = isAdd ? "+" : isRemove ? "-" : " "; // 标准单字符前缀

                                  return (
                                    <View
                                      key={`${hunkIdx}-${lineIdx}`}
                                      style={[
                                        diffStyles.diffLineRow,
                                        { borderLeftColor: borderColor, backgroundColor: rowBg },
                                      ]}
                                    >
                                      <Text style={[diffStyles.lineNoCol, { color: theme.colors.foregroundMuted }]}>
                                        {line.oldLine ?? ""}
                                      </Text>
                                      <Text style={[diffStyles.lineNoCol, { color: theme.colors.foregroundMuted }]}>
                                        {line.newLine ?? ""}
                                      </Text>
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
                                  );
                                })}
                              </View>
                            ))}
                          </View>
                        ) : (
                          <View style={diffStyles.beforeAfterPane}>
                            <Text style={[shellStyles.diffCode, { color: theme.colors.foregroundMuted }]}>
                              {file.redactedDiff}
                            </Text>
                          </View>
                        )}
                      </ScrollView>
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
