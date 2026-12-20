import { useEffect, useMemo, useRef, useState } from "react"; // 引入状态、引用与记忆化钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 RN 布局与文本原语（严禁裸导 TextInput）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题类型
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui"; // 引入宿主 Modal、ScrollView、TextInput 与 Lucide 图标
import { EmptyState, IconActionButton, LoadingSkeleton, StatusPill } from "../../shell/primitives"; // 引入 T01 公共无重描边 UI 原语
import { derivePccTheme } from "../../shell/theme-derive"; // 引入 T01 亮/暗派生色引擎（零静态 hex）
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  resolveThemeToneColor,
  type SemanticTone,
} from "../../shell/tokens"; // 引入全局设计 Token 与语义色调映射
import {
  computeMagpieSelectionSummary,
  createDefaultSelectedMagpieServerIds,
  filterMagpiePreviewItems,
  selectAllVisibleMagpieItems,
  toggleMagpieItemSelection,
} from "./mcp-tab-helpers"; // 引入 Magpie 关键词搜索与逐条勾选纯函数

// 改动原因：P2b 升级 MagpieImportModal：新增关键词搜索框（pcc-magpie-search-input）、全选可见项/清空已选工具栏与已选 X/N 计数、逐条复选框（pcc-magpie-item-check-<serverId>）并在预览加载完成时默认全选全部有效条目（兼容既有 E2E 零改动通过），提交时将 selectedServerIds 透传给后端 pcc.mcp.import_magpie_apply；影响范围：client/tabs/mcp/

export interface MagpiePreviewItemView { // 预览接口返回的单条 Magpie MCP 分类视图
  readonly serverId: string; // 上游唯一标识
  readonly name: string; // 上游名称
  readonly transport?: "stdio" | "http" | "sse"; // 解析得到的传输协议
  readonly valid: boolean; // 是否为合法可导入条目
  readonly conflict: boolean; // 是否与已有上游存在同名或同 ID 冲突
  readonly dependsOnMagpie: boolean; // 是否指向本机 Magpie 3425 端口
  readonly warning?: string; // 面向用户的中文警示说明
}

export interface MagpiePreviewStateView { // 完整 Magpie 只读预览状态
  readonly totalCount: number; // 源文件 MCP 总条数
  readonly items: readonly MagpiePreviewItemView[]; // 逐项分类列表
  readonly unmanagedClients: readonly string[]; // 未纳管外部客户端清单
}

export interface MagpieImportModalProps { // Magpie 导入弹窗属性契约
  readonly open: boolean; // 弹窗显隐状态
  readonly theme: PluginTheme; // 宿主主题色板
  readonly loading: boolean; // 预览加载或应用导入中状态
  readonly preview: MagpiePreviewStateView | null; // 只读预览结果
  readonly conflictStrategy: "skip" | "overwrite"; // 当前选中的冲突处置策略
  readonly errorMessage: string | null; // 预览或应用阶段错误消息
  readonly onChangeStrategy: (strategy: "skip" | "overwrite") => void; // 切换冲突策略回调
  readonly onConfirm: (selectedServerIds: string[]) => void; // 显式确认调用 import_magpie_apply(selectedServerIds) 回调
  readonly onClose: () => void; // 取消并关闭弹窗（保证零写入）
}

export function MagpieImportModal({ // 渲染 Magpie 只读预览与逐条复选导入弹窗
  open,
  theme,
  loading,
  preview,
  conflictStrategy,
  errorMessage,
  onChangeStrategy,
  onConfirm,
  onClose,
}: MagpieImportModalProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const prevOpenRef = useRef(false);
  const lastPreviewRef = useRef<MagpiePreviewStateView | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());

  // 严格仅在 !prevOpen && open 跃迁时重置搜索词与选中态，避免重渲染清草稿
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!wasOpen && open) {
      setSearchQuery("");
      lastPreviewRef.current = preview;
      setSelectedIds(preview ? createDefaultSelectedMagpieServerIds(preview.items) : new Set());
    } else if (wasOpen && !open) {
      lastPreviewRef.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 弹窗打开后预览数据异步返回时默认全选全部有效可导入条目（确保既有 E2E 零改动通过）
  useEffect(() => {
    if (!open) return;
    if (preview && preview !== lastPreviewRef.current) {
      lastPreviewRef.current = preview;
      setSelectedIds(createDefaultSelectedMagpieServerIds(preview.items));
    }
  }, [open, preview]);

  const visibleItems = useMemo(
    () => (preview ? filterMagpiePreviewItems(preview.items, searchQuery) : []),
    [preview, searchQuery],
  );

  const selectionSummary = useMemo(
    () =>
      preview
        ? computeMagpieSelectionSummary(preview.items, visibleItems, selectedIds)
        : {
            totalValidCount: 0,
            visibleValidCount: 0,
            selectedCount: 0,
            allVisibleValidSelected: false,
            selectedServerIds: [],
          },
    [preview, selectedIds, visibleItems],
  );

  const validNewCount = preview ? preview.items.filter((it) => it.valid && !it.conflict).length : 0;
  const conflictCount = preview ? preview.items.filter((it) => it.valid && it.conflict).length : 0;
  const invalidCount = preview ? preview.items.filter((it) => !it.valid).length : 0;
  const magpieDepCount = preview ? preview.items.filter((it) => it.dependsOnMagpie).length : 0;
  const canConfirm = Boolean(!loading && preview && selectionSummary.selectedCount > 0); // 0 条选中时禁用确认按钮

  return (
    <Modal
      title="从 Magpie 只读导入 MCP"
      icon={<Icon name="Download" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !loading) onClose(); // 关闭即取消，确保零写入
      }}
    >
      <Modal.Content
        scrollable={false}
        style={[modalStyles.modalContent, { backgroundColor: theme.colors.surface0 }]}
      >
        <View testID="pcc-mcp-magpie-modal" style={modalStyles.flexBody}>
          {/* 固定顶部概览、冲突策略与搜索/批量勾选栏 */}
          <View style={[modalStyles.headerSection, { borderBottomColor: derived.borderSubtle }]}>
            <Text style={[modalStyles.hintText, { color: theme.colors.foregroundMuted }]}>
              严格只读扫描 ~/.config/magpie/library.json（绝不修改源目录）；敏感 env/headers 将隔离存入 SecretsVault，指向 3425 的条目导入后默认禁用。
            </Text>

            {preview && (
              <>
                <View style={modalStyles.summaryRow}>
                  <StatusPill
                    theme={theme}
                    label={`总计 ${preview.totalCount} 项`}
                    tone="muted"
                    showDot={false}
                  />
                  <StatusPill
                    theme={theme}
                    label={`新增 ${validNewCount}`}
                    tone="success"
                    showDot={false}
                  />
                  <StatusPill
                    theme={theme}
                    label={`冲突 ${conflictCount}`}
                    tone="warning"
                    showDot={false}
                  />
                  <StatusPill
                    theme={theme}
                    label={`坏项跳过 ${invalidCount}`}
                    tone="danger"
                    showDot={false}
                  />
                  <StatusPill
                    theme={theme}
                    label={`3425 依赖(默认禁用) ${magpieDepCount}`}
                    tone="warning"
                    showDot={false}
                  />
                </View>

                {preview.unmanagedClients.length > 0 && (
                  <Text style={[modalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                    检测到未纳管客户端（仅展示，不改写）：{preview.unmanagedClients.join(", ")}
                  </Text>
                )}

                <View style={modalStyles.strategyRow}>
                  <Pressable
                    testID="pcc-mcp-magpie-strategy-skip"
                    accessibilityRole="radio"
                    accessibilityState={{ checked: conflictStrategy === "skip", disabled: loading }}
                    disabled={loading}
                    onPress={() => onChangeStrategy("skip")}
                    style={({ pressed }) => [
                      modalStyles.strategyChip,
                      {
                        borderColor:
                          conflictStrategy === "skip" ? theme.colors.accent : derived.borderSubtle,
                        backgroundColor:
                          conflictStrategy === "skip" ? derived.tintAccent : theme.colors.surface1,
                        opacity: loading ? 0.5 : pressed ? 0.8 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        modalStyles.strategyText,
                        {
                          color:
                            conflictStrategy === "skip"
                              ? theme.colors.accent
                              : theme.colors.foreground,
                        },
                      ]}
                    >
                      冲突策略：跳过保留原值（默认）
                    </Text>
                  </Pressable>

                  <Pressable
                    testID="pcc-mcp-magpie-strategy-overwrite"
                    accessibilityRole="radio"
                    accessibilityState={{
                      checked: conflictStrategy === "overwrite",
                      disabled: loading,
                    }}
                    disabled={loading}
                    onPress={() => onChangeStrategy("overwrite")}
                    style={({ pressed }) => [
                      modalStyles.strategyChip,
                      {
                        borderColor:
                          conflictStrategy === "overwrite"
                            ? theme.colors.statusWarning
                            : derived.borderSubtle,
                        backgroundColor:
                          conflictStrategy === "overwrite"
                            ? derived.tintWarning
                            : theme.colors.surface1,
                        opacity: loading ? 0.5 : pressed ? 0.8 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        modalStyles.strategyText,
                        {
                          color:
                            conflictStrategy === "overwrite"
                              ? theme.colors.statusWarning
                              : theme.colors.foreground,
                        },
                      ]}
                    >
                      冲突策略：覆盖并复用原 ID
                    </Text>
                  </Pressable>
                </View>

                {/* 关键词搜索与全选/清空已选工具栏 */}
                <View style={modalStyles.selectionToolbar}>
                  <View
                    style={[
                      modalStyles.searchWrap,
                      { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface1 },
                    ]}
                  >
                    <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
                    <TextInput
                      testID="pcc-magpie-search-input"
                      value={searchQuery}
                      onChangeText={setSearchQuery}
                      editable={!loading}
                      autoCapitalize="none"
                      autoCorrect={false}
                      placeholder="搜索名称、serverId、协议或提示…"
                      placeholderTextColor={theme.colors.foregroundMuted}
                      style={[modalStyles.searchInput, { color: theme.colors.foreground }]}
                    />
                    {searchQuery.length > 0 && (
                      <IconActionButton
                        theme={theme}
                        icon="X"
                        size={12}
                        accessibilityLabel="清空 Magpie 搜索"
                        onPress={() => setSearchQuery("")}
                        style={modalStyles.clearSearchBtn}
                      />
                    )}
                  </View>

                  <View style={modalStyles.selectionActions}>
                    <Text
                      testID="pcc-magpie-selected-count"
                      style={[modalStyles.selectionCountText, { color: theme.colors.foregroundMuted }]}
                    >
                      已选 {selectionSummary.selectedCount} / {selectionSummary.totalValidCount}
                    </Text>

                    <Pressable
                      testID="pcc-magpie-select-visible-btn"
                      accessibilityRole="button"
                      disabled={loading || selectionSummary.visibleValidCount === 0}
                      onPress={() => {
                        setSelectedIds((prev) => selectAllVisibleMagpieItems(prev, visibleItems));
                      }}
                      style={({ pressed }) => [
                        modalStyles.toolbarChip,
                        {
                          borderColor: derived.borderSubtle,
                          backgroundColor: theme.colors.surface1,
                          opacity:
                            loading || selectionSummary.visibleValidCount === 0
                              ? 0.45
                              : pressed
                                ? 0.8
                                : 1,
                        },
                      ]}
                    >
                      <Text style={[modalStyles.toolbarChipText, { color: theme.colors.foreground }]}>
                        全选可见项
                      </Text>
                    </Pressable>

                    <Pressable
                      testID="pcc-magpie-clear-selection-btn"
                      accessibilityRole="button"
                      disabled={loading || selectionSummary.selectedCount === 0}
                      onPress={() => {
                        setSelectedIds(new Set());
                      }}
                      style={({ pressed }) => [
                        modalStyles.toolbarChip,
                        {
                          borderColor: derived.borderSubtle,
                          backgroundColor: theme.colors.surface1,
                          opacity:
                            loading || selectionSummary.selectedCount === 0
                              ? 0.45
                              : pressed
                                ? 0.8
                                : 1,
                        },
                      ]}
                    >
                      <Text style={[modalStyles.toolbarChipText, { color: theme.colors.foregroundMuted }]}>
                        清空已选
                      </Text>
                    </Pressable>
                  </View>
                </View>
              </>
            )}
          </View>

          {/* 有界 Flex 单滚动预览区（安全承载 24+ 条目） */}
          <ScrollView style={modalStyles.scrollArea} contentContainerStyle={modalStyles.scrollContent}>
            {loading && !preview && (
              <View style={modalStyles.loadingWrap}>
                <Text style={[modalStyles.hintText, { color: theme.colors.foregroundMuted }]}>
                  正在只读解析 Magpie 配置清单...
                </Text>
                <LoadingSkeleton theme={theme} lines={4} testID="pcc-mcp-magpie-skeleton" />
              </View>
            )}

            {preview && preview.items.length === 0 && (
              <EmptyState
                theme={theme}
                icon="Inbox"
                title="未发现可导入的 Magpie MCP 条目"
                description="请确认 ~/.config/magpie/library.json 中包含 mcpServers 配置。"
              />
            )}

            {preview && preview.items.length > 0 && visibleItems.length === 0 && (
              <EmptyState
                theme={theme}
                icon="Search"
                title="未找到匹配的 Magpie 条目"
                description={`当前关键词「${searchQuery}」无命中结果。`}
                actionLabel="清空搜索"
                onAction={() => setSearchQuery("")}
              />
            )}

            {preview && visibleItems.length > 0 && (
              <View style={modalStyles.itemList}>
                {visibleItems.map((item) => {
                  const checked = item.valid && selectedIds.has(item.serverId);
                  const toneKey: SemanticTone = !item.valid
                    ? "danger"
                    : item.dependsOnMagpie || item.conflict
                      ? "warning"
                      : "success";
                  const toneColor = resolveThemeToneColor(theme, toneKey);
                  const statusLabel = !item.valid
                    ? "坏项跳过"
                    : item.conflict
                      ? conflictStrategy === "skip"
                        ? "冲突·跳过"
                        : "冲突·覆盖"
                      : item.dependsOnMagpie
                        ? "3425 依赖·默认禁用"
                        : "可导入";

                  return (
                    <View
                      key={`${item.serverId}-${item.name}`}
                      testID={`pcc-mcp-magpie-item-${item.serverId}`}
                      style={[
                        modalStyles.itemRow,
                        {
                          borderColor: checked ? theme.colors.accent : derived.borderSubtle,
                          backgroundColor: checked ? derived.tintAccent : theme.colors.surface1,
                          opacity: item.valid ? 1 : 0.72,
                        },
                      ]}
                    >
                      <View style={modalStyles.itemHeader}>
                        <Pressable
                          testID={`pcc-magpie-item-check-${item.serverId}`}
                          accessibilityRole="checkbox"
                          accessibilityLabel={`选择导入 ${item.name}`}
                          accessibilityState={{ checked, disabled: !item.valid || loading }}
                          disabled={!item.valid || loading}
                          onPress={() => {
                            setSelectedIds((prev) => toggleMagpieItemSelection(prev, item));
                          }}
                          style={modalStyles.checkboxTitleRow}
                        >
                          <Icon
                            name={checked ? "CheckSquare" : "Square"}
                            size={16}
                            color={
                              !item.valid
                                ? theme.colors.foregroundMuted
                                : checked
                                  ? theme.colors.accent
                                  : theme.colors.foregroundMuted
                            }
                          />
                          <Text
                            numberOfLines={1}
                            style={[modalStyles.itemTitle, { color: theme.colors.foreground }]}
                          >
                            {item.name} ({item.serverId})
                          </Text>
                          {item.transport && (
                            <View
                              style={[
                                modalStyles.transportPill,
                                { backgroundColor: theme.colors.surface2 },
                              ]}
                            >
                              <Text
                                style={[
                                  modalStyles.transportText,
                                  { color: theme.colors.foregroundMuted },
                                ]}
                              >
                                {item.transport}
                              </Text>
                            </View>
                          )}
                        </Pressable>

                        <StatusPill theme={theme} label={statusLabel} tone={toneKey} />
                      </View>
                      {item.warning && (
                        <Text style={[modalStyles.captionText, { color: toneColor }]}>
                          {item.warning}
                        </Text>
                      )}
                    </View>
                  );
                })}
              </View>
            )}

            {errorMessage && (
              <View
                testID="pcc-mcp-magpie-error"
                style={[
                  modalStyles.errorBox,
                  {
                    backgroundColor: derived.tintDanger,
                    borderColor: derived.borderSubtle,
                  },
                ]}
              >
                <Text style={[modalStyles.hintText, { color: theme.colors.statusDanger }]}>
                  {errorMessage}
                </Text>
              </View>
            )}
          </ScrollView>

          {/* 固定底部操作栏 */}
          <View style={[modalStyles.footerRow, { borderTopColor: derived.borderSubtle }]}>
            <Pressable
              testID="pcc-mcp-magpie-cancel-btn"
              accessibilityRole="button"
              disabled={loading}
              onPress={onClose}
              style={({ pressed }) => [
                modalStyles.cancelBtn,
                {
                  borderColor: derived.borderSubtle,
                  backgroundColor: theme.colors.surface1,
                  opacity: loading ? 0.5 : pressed ? 0.8 : 1,
                },
              ]}
            >
              <Text style={[modalStyles.buttonText, { color: theme.colors.foreground }]}>
                取消（0 写入）
              </Text>
            </Pressable>

            <Pressable
              testID="pcc-mcp-magpie-confirm-btn"
              accessibilityRole="button"
              disabled={!canConfirm}
              onPress={() => onConfirm(selectionSummary.selectedServerIds)}
              style={({ pressed }) => [
                modalStyles.primaryBtn,
                {
                  backgroundColor: canConfirm ? theme.colors.accent : theme.colors.surface2,
                  opacity: canConfirm ? (pressed ? 0.84 : 1) : 0.5,
                },
              ]}
            >
              <Icon
                name="CheckCircle2"
                size={14}
                color={canConfirm ? theme.colors.accentForeground : theme.colors.foregroundMuted}
              />
              <Text
                style={[
                  modalStyles.buttonText,
                  {
                    color: canConfirm
                      ? theme.colors.accentForeground
                      : theme.colors.foregroundMuted,
                  },
                ]}
              >
                {loading
                  ? "导入中..."
                  : selectionSummary.selectedCount > 0
                    ? `确认导入（${selectionSummary.selectedCount} 项）`
                    : "确认导入"}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

const modalStyles = StyleSheet.create({
  modalContent: {
    flex: 1,
    minHeight: 0,
  },
  flexBody: {
    flex: 1,
    minHeight: 0,
    flexDirection: "column",
  },
  headerSection: {
    gap: PCC_SPACING.sm,
    paddingBottom: PCC_SPACING.md,
    borderBottomWidth: 1,
  },
  summaryRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  strategyRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  strategyChip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  strategyText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  selectionToolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  searchWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 30,
    minWidth: 180,
    flexGrow: 1,
    paddingHorizontal: 8,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    fontSize: PCC_FONT_SIZE.body,
    paddingVertical: 0,
  },
  clearSearchBtn: {
    width: 20,
    height: 20,
  },
  selectionActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  selectionCountText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  toolbarChip: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  toolbarChipText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  scrollArea: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    paddingVertical: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  loadingWrap: {
    gap: PCC_SPACING.sm,
  },
  itemList: {
    gap: 6,
  },
  itemRow: {
    padding: 10,
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    gap: 4,
  },
  itemHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  checkboxTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    flexShrink: 1,
    flex: 1,
    minWidth: 160,
  },
  itemTitle: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    flexShrink: 1,
  },
  transportPill: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
  },
  transportText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    fontFamily: "monospace",
  },
  hintText: {
    fontSize: PCC_FONT_SIZE.body,
    lineHeight: 17,
  },
  captionText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
  },
  errorBox: {
    padding: 10,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.md,
    borderTopWidth: 1,
  },
  cancelBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    height: 32,
    paddingHorizontal: 12,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    height: 32,
    paddingHorizontal: 14,
    borderRadius: PCC_RADIUS.control,
  },
  buttonText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});
