import { useMemo } from "react"; // 引入记忆化钩子派生亮/暗柔和主题
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入 React Native 基础交互与布局组件
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题类型
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui"; // 引入宿主 Modal、ScrollView 与 Lucide Icon
import type { PreviewTakeoverResult, TakeoverDimension, TargetInspection } from "../../shared/types"; // 引入预览与维度共享类型
import { DiffPreviewContent } from "./DiffPreviewContent"; // 引入共享结构化 Diff 预览组件
import { LoadingSkeleton, StatusPill } from "./primitives"; // 引入 T01 公共无重描边原语
import { shellStyles } from "./styles"; // 引入公共壳层样式
import {
  formatShortTxId,
  isSubmitBlockedByTxReconcile,
  type TxReconcileState,
} from "./takeover-tx-reconcile"; // 引入超时/未知事务对账状态与防盲目重提守卫
import { derivePccTheme, getToneTint } from "./theme-derive"; // 引入亮/暗派生色引擎
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING, getTargetStatusMeta } from "./tokens"; // 引入共享设计 Token 与中文状态映射

// 改动原因：T04 升级 TakeoverModal + P3-B2 接入 pcc.tx.get 事务对账状态卡片与未知/进行中态防盲目重复提交守卫；影响范围：client/shell/TakeoverModal.tsx

export interface TakeoverModalProps { // 接管预览弹窗组件属性
  readonly open: boolean; // 弹窗显隐状态
  readonly theme: PluginTheme; // 宿主主题色板
  readonly target: TargetInspection | null; // 当前待接管目标
  readonly selectedDimensions: readonly TakeoverDimension[]; // 当前勾选接管维度
  readonly preview: PreviewTakeoverResult | null; // 服务端返回的脱敏预览结果
  readonly loading: boolean; // 正在拉取预览或提交接管标记
  readonly staleDetected?: boolean; // 是否命中 PREVIEW_STALE（锁定确认直到最新重新预览返回）
  readonly errorMessage: string | null; // 接管拒绝或失败错误摘要
  readonly txReconcile?: TxReconcileState | null; // P3-B2：超时或未知态事务的 pcc.tx.get 对账状态
  readonly onToggleDimension: (dimension: TakeoverDimension) => void; // 切换接管维度并重新拉取预览
  readonly onRetryPreview?: () => void; // PREVIEW_STALE 或回滚后弹窗内点击「重新预览」
  readonly onReconcileTx?: (txId: string) => void; // P3-B2：手动触发 pcc.tx.get 查询交易终态
  readonly onRefreshTargets?: () => void; // P3-B2：降级或未查到记录时手动刷新目标状态
  readonly onConfirm: () => void; // 显式点击确认触发 pcc.cli.takeover
  readonly onClose: () => void; // 取消并关闭弹窗（零写入）
}

const takeoverModalStyles = StyleSheet.create({ // 接管弹窗三段式 Flex 单滚样式
  modalContent: {
    flex: 1,
    minHeight: 0,
  },
  flexRoot: {
    flex: 1,
    minHeight: 0,
    flexDirection: "column",
  },
  headerSection: {
    gap: PCC_SPACING.sm,
    paddingBottom: PCC_SPACING.md,
    borderBottomWidth: 1,
    flexShrink: 0,
  },
  headerMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  dimChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 30,
    paddingHorizontal: 10,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  scrollArea: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    paddingVertical: PCC_SPACING.md,
    gap: PCC_SPACING.md,
  },
  loadingWrap: {
    gap: PCC_SPACING.sm,
  },
  alertBanner: {
    borderRadius: PCC_RADIUS.item,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  repreviewBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 28,
    paddingHorizontal: 10,
    borderRadius: PCC_RADIUS.control,
  },
  reconcileCard: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  reconcileHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  reconcileTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
  },
  reconcileTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  reconcileTxId: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
  },
  reconcileActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    marginTop: 2,
  },
  reconcileActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 28,
    paddingHorizontal: 10,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  footerBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.md,
    borderTopWidth: 1,
    flexShrink: 0,
  },
  footerHint: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 1,
  },
  footerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.sm,
  },
  secondaryBtn: {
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
  btnLabel: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});

export function TakeoverModal({ // 升级版接管预览与二次确认弹窗（含 P3-B2 事务对账卡片）
  open,
  theme,
  target,
  selectedDimensions,
  preview,
  loading,
  staleDetected = false,
  errorMessage,
  txReconcile = null,
  onToggleDimension,
  onRetryPreview,
  onReconcileTx,
  onRefreshTargets,
  onConfirm,
  onClose,
}: TakeoverModalProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]); // 派生亮/暗柔和色板
  const txBlocked = isSubmitBlockedByTxReconcile(txReconcile); // in_progress/未知待对账/已提交态阻止盲目重复点击确认
  const canConfirm = Boolean(
    !loading && !staleDetected && !txBlocked && preview && preview.allowed && selectedDimensions.length > 0,
  ); // 仅当最新预览有效且未处于 stale 或对账锁定态时允许确认
  const targetStatusMeta = target ? getTargetStatusMeta(target.status) : null; // 映射中文状态标签
  const dimDisabled = loading || Boolean(txReconcile?.reconciling) || txReconcile?.outcome?.category === "in_progress";
  const reconcileOutcome = txReconcile?.outcome ?? null;
  const reconcileTone = reconcileOutcome?.tone ?? "accent";
  const reconcilePalette = getToneTint(derived, reconcileTone);
  const reconcileShortId = formatShortTxId(txReconcile?.txId);
  const showManualReconcileBtn = Boolean(
    txReconcile?.txId &&
      onReconcileTx &&
      (txReconcile.reconciling || !reconcileOutcome || reconcileOutcome.canManualReconcile),
  );
  const showReconcileRefreshBtn = Boolean(
    onRefreshTargets &&
      reconcileOutcome &&
      (reconcileOutcome.category === "unsupported" ||
        reconcileOutcome.category === "not_found" ||
        reconcileOutcome.category === "query_error"),
  );
  const showReconcileRepreviewBtn = Boolean(
    onRetryPreview && reconcileOutcome && reconcileOutcome.category === "rolled_back",
  );
  const reconcileIconName =
    reconcileOutcome?.category === "committed"
      ? "CheckCircle2"
      : reconcileOutcome?.category === "failed"
        ? "AlertTriangle"
        : reconcileOutcome?.category === "rolled_back"
          ? "RotateCcw"
          : "Clock";

  return (
    <Modal
      title={target ? `接管预览 · ${target.displayName}` : "接管预览"}
      icon={<Icon name="ShieldAlert" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !loading) onClose(); // 提交或加载期拦截遮罩/ESC 误关，其余情况取消接管（零写入）
      }}
    >
      <Modal.Content
        scrollable={false}
        style={[takeoverModalStyles.modalContent, { backgroundColor: theme.colors.surface0 }]}
      >
        <View
          testID="pcc-takeover-preview-modal"
          style={[takeoverModalStyles.flexRoot, { backgroundColor: theme.colors.surface0 }]}
        >
          {/* 固定顶部：目标元信息与接管维度勾选 */}
          {target && (
            <View style={[takeoverModalStyles.headerSection, { borderBottomColor: derived.borderSubtle }]}>
              <View style={takeoverModalStyles.headerMetaRow}>
                <View style={shellStyles.titleGroup}>
                  <Text style={[shellStyles.subtitleText, { color: theme.colors.foregroundMuted }]}>
                    目标：{target.targetId}
                  </Text>
                  {targetStatusMeta && (
                    <StatusPill theme={theme} label={targetStatusMeta.label} tone={targetStatusMeta.tone} />
                  )}
                </View>
                <Text style={[shellStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                  自动备份至 ~/.paseo/control-center/snapshots/
                </Text>
              </View>

              <View style={shellStyles.actionRow}>
                {target.applicableDimensions.map((dim) => {
                  const selected = selectedDimensions.includes(dim);
                  return (
                    <Pressable
                      key={dim}
                      testID={`pcc-takeover-dim-${dim}`}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: selected, disabled: dimDisabled }}
                      disabled={dimDisabled}
                      onPress={() => onToggleDimension(dim)}
                      style={({ pressed }) => [
                        takeoverModalStyles.dimChip,
                        {
                          borderColor: selected ? theme.colors.accent : derived.borderSubtle,
                          backgroundColor: selected ? derived.tintAccent : derived.surfaceCard,
                          opacity: dimDisabled ? 0.5 : pressed ? 0.8 : 1,
                        },
                      ]}
                    >
                      <Icon
                        name={selected ? "CheckSquare" : "Square"}
                        size={14}
                        color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
                      />
                      <Text
                        style={[
                          takeoverModalStyles.btnLabel,
                          { color: selected ? theme.colors.accent : theme.colors.foreground },
                        ]}
                      >
                        {dim === "providers" ? "Providers 路由" : "MCP 端点"}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          )}

          {/* 单层 Flex 滚动主体 */}
          <ScrollView
            style={takeoverModalStyles.scrollArea}
            contentContainerStyle={takeoverModalStyles.scrollContent}
          >
            {loading && (
              <View style={takeoverModalStyles.loadingWrap}>
                <Text style={[shellStyles.subtitleText, { color: theme.colors.foregroundMuted }]}>
                  正在计算脱敏差异或执行接管事务...
                </Text>
                <LoadingSkeleton theme={theme} lines={4} />
              </View>
            )}

            {preview && !preview.allowed && (
              <View
                testID="pcc-takeover-preview-rejected"
                style={[takeoverModalStyles.alertBanner, { backgroundColor: derived.tintDanger }]}
              >
                <Text style={[shellStyles.errorText, { color: theme.colors.statusDanger }]}>
                  拒绝接管 [{preview.code}]：{preview.message}
                </Text>
              </View>
            )}

            {/* 集成通用结构化 Diff 预览组件（含红绿底色、SegmentedControl 三视图与手风琴，无内嵌双滚） */}
            {preview && preview.allowed && (
              <DiffPreviewContent
                theme={theme}
                files={preview.files}
                warnings={preview.warnings}
                testIDPrefix="pcc-takeover-diff"
              />
            )}

            {/* P3-B2：超时或未知态事务 pcc.tx.get 对账状态卡片 */}
            {txReconcile?.txId && (
              <View
                testID="pcc-takeover-tx-reconcile-card"
                accessibilityRole="alert"
                style={[
                  takeoverModalStyles.reconcileCard,
                  {
                    backgroundColor: reconcilePalette.bg,
                    borderColor: derived.borderSubtle,
                  },
                ]}
              >
                <View style={takeoverModalStyles.reconcileHeader}>
                  <View style={takeoverModalStyles.reconcileTitleRow}>
                    <Icon name={reconcileIconName} size={15} color={reconcilePalette.fg} />
                    <Text style={[takeoverModalStyles.reconcileTitle, { color: reconcilePalette.fg }]}>
                      {txReconcile.reconciling && !reconcileOutcome
                        ? "正在通过 pcc.tx.get 核对交易终态..."
                        : (reconcileOutcome?.title ?? "等待对账确认")}
                    </Text>
                  </View>
                  <StatusPill
                    testID="pcc-tx-reconcile-badge"
                    theme={theme}
                    tone={reconcileTone}
                    label={
                      txReconcile.reconciling && !reconcileOutcome
                        ? "对账中"
                        : (reconcileOutcome?.badgeLabel ?? "待对账")
                    }
                  />
                </View>

                {reconcileShortId && (
                  <Text
                    testID="pcc-tx-reconcile-id"
                    style={[takeoverModalStyles.reconcileTxId, { color: theme.colors.foregroundMuted }]}
                  >
                    事务短码：{reconcileShortId}
                  </Text>
                )}

                <Text style={[shellStyles.subtitleText, { color: theme.colors.foreground }]}>
                  {reconcileOutcome?.message ??
                    txReconcile.triggerReason ??
                    "请求超时或返回未知终态，已保留事务编号并自动发起对账。"}
                </Text>

                {reconcileOutcome?.suggestion && (
                  <Text style={[shellStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                    建议动作：{reconcileOutcome.suggestion}
                  </Text>
                )}

                {(showManualReconcileBtn || showReconcileRefreshBtn || showReconcileRepreviewBtn) && (
                  <View style={takeoverModalStyles.reconcileActions}>
                    {showManualReconcileBtn && txReconcile.txId && onReconcileTx && (
                      <Pressable
                        testID="pcc-tx-reconcile-btn"
                        accessibilityRole="button"
                        accessibilityState={{ disabled: txReconcile.reconciling || loading }}
                        disabled={txReconcile.reconciling || loading}
                        onPress={() => onReconcileTx(txReconcile.txId!)}
                        style={({ pressed }) => [
                          takeoverModalStyles.reconcileActionBtn,
                          {
                            borderColor: derived.borderStrong,
                            backgroundColor: derived.surfaceCard,
                            opacity: txReconcile.reconciling || loading ? 0.55 : pressed ? 0.78 : 1,
                          },
                        ]}
                      >
                        <Icon name="RefreshCw" size={13} color={theme.colors.accent} />
                        <Text style={[takeoverModalStyles.btnLabel, { color: theme.colors.accent }]}>
                          {txReconcile.reconciling ? "查询中..." : "查询交易终态"}
                        </Text>
                      </Pressable>
                    )}

                    {showReconcileRefreshBtn && onRefreshTargets && (
                      <Pressable
                        testID="pcc-tx-reconcile-refresh-btn"
                        accessibilityRole="button"
                        disabled={loading}
                        onPress={onRefreshTargets}
                        style={({ pressed }) => [
                          takeoverModalStyles.reconcileActionBtn,
                          {
                            borderColor: derived.borderStrong,
                            backgroundColor: derived.surfaceCard,
                            opacity: loading ? 0.55 : pressed ? 0.78 : 1,
                          },
                        ]}
                      >
                        <Icon name="RotateCw" size={13} color={theme.colors.foreground} />
                        <Text style={[takeoverModalStyles.btnLabel, { color: theme.colors.foreground }]}>
                          刷新目标状态
                        </Text>
                      </Pressable>
                    )}

                    {showReconcileRepreviewBtn && onRetryPreview && (
                      <Pressable
                        testID="pcc-tx-reconcile-repreview-btn"
                        accessibilityRole="button"
                        disabled={loading}
                        onPress={onRetryPreview}
                        style={({ pressed }) => [
                          takeoverModalStyles.reconcileActionBtn,
                          {
                            borderColor: derived.borderStrong,
                            backgroundColor: derived.surfaceCard,
                            opacity: loading ? 0.55 : pressed ? 0.78 : 1,
                          },
                        ]}
                      >
                        <Icon name="RefreshCw" size={13} color={theme.colors.accent} />
                        <Text style={[takeoverModalStyles.btnLabel, { color: theme.colors.accent }]}>
                          重新预览
                        </Text>
                      </Pressable>
                    )}
                  </View>
                )}
              </View>
            )}

            {/* 错误提示区 + PREVIEW_STALE 弹窗内联「重新预览」引导 */}
            {errorMessage && (
              <View
                testID="pcc-takeover-error"
                accessibilityRole="alert"
                style={[takeoverModalStyles.alertBanner, { backgroundColor: derived.tintDanger }]}
              >
                <View style={shellStyles.bannerRow}>
                  <Text style={[shellStyles.errorText, { color: theme.colors.statusDanger, flex: 1 }]}>
                    {errorMessage}
                  </Text>
                  {staleDetected && onRetryPreview && (
                    <Pressable
                      testID="pcc-repreview-btn"
                      accessibilityRole="button"
                      disabled={loading}
                      onPress={onRetryPreview}
                      style={({ pressed }) => [
                        takeoverModalStyles.repreviewBtn,
                        {
                          backgroundColor: derived.surfaceCard,
                          opacity: loading ? 0.5 : pressed ? 0.78 : 1,
                        },
                      ]}
                    >
                      <Icon name="RefreshCw" size={13} color={theme.colors.accent} />
                      <Text style={[takeoverModalStyles.btnLabel, { color: theme.colors.accent }]}>
                        {loading ? "重预览中..." : "重新预览"}
                      </Text>
                    </Pressable>
                  )}
                </View>
              </View>
            )}
          </ScrollView>

          {/* 固定底部操作栏：安全说明 + 次要取消 + 实心主确认 */}
          <View style={[takeoverModalStyles.footerBar, { borderTopColor: derived.borderSubtle }]}>
            <View style={takeoverModalStyles.footerHint}>
              <Icon name="ShieldCheck" size={13} color={theme.colors.foregroundMuted} />
              <Text style={[shellStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                应用前自动落盘不可变快照，随时可一键还原
              </Text>
            </View>
            <View style={takeoverModalStyles.footerActions}>
              <Pressable
                testID="pcc-cancel-btn"
                accessibilityRole="button"
                accessibilityState={{ disabled: loading }}
                disabled={loading}
                onPress={() => {
                  if (!loading) onClose();
                }}
                style={({ pressed }) => [
                  takeoverModalStyles.secondaryBtn,
                  {
                    borderColor: derived.borderStrong,
                    backgroundColor: derived.surfaceCard,
                    opacity: loading ? 0.5 : pressed ? 0.8 : 1,
                  },
                ]}
              >
                <Text style={[takeoverModalStyles.btnLabel, { color: theme.colors.foreground }]}>
                  {reconcileOutcome?.category === "committed" ? "安全关闭" : "取消"}
                </Text>
              </Pressable>
              <Pressable
                testID="pcc-confirm-btn"
                accessibilityRole="button"
                accessibilityState={{ disabled: !canConfirm }}
                disabled={!canConfirm}
                onPress={onConfirm}
                style={({ pressed }) => [
                  takeoverModalStyles.primaryBtn,
                  {
                    backgroundColor: canConfirm ? theme.colors.accent : theme.colors.surface2,
                    opacity: !canConfirm ? 0.5 : pressed ? 0.84 : 1,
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
                    takeoverModalStyles.btnLabel,
                    { color: canConfirm ? theme.colors.accentForeground : theme.colors.foregroundMuted },
                  ]}
                >
                  {reconcileOutcome?.category === "committed"
                    ? "已落盘生效"
                    : txBlocked
                      ? "请先对账确认"
                      : preview && preview.allowed
                        ? `确认应用 ${preview.files.length} 个文件变更`
                        : "确认接管并创建快照"}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
