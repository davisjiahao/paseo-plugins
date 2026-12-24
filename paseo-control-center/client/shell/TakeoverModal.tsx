import { useEffect, useMemo, useRef, useState } from "react"; // 引入记忆化、开窗跃迁与步骤展开状态钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入 React Native 基础交互与布局组件
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题类型
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui"; // 引入宿主 Modal、ScrollView 与 Lucide Icon
import type { CliBinaryStatus } from "../../shared/rpc"; // 引入本机 CLI 二进制只读探测结果类型
import type { PreviewTakeoverResult, TakeoverDimension, TakeoverSettings, TargetInspection } from "../../shared/types"; // 引入预览、维度与显式配置补丁共享类型
import {
  TAKEOVER_DIMENSION_IMPACT,
  TAKEOVER_WIZARD_STEPS,
  classifyTakeoverBinaryState,
} from "../tabs/takeover/takeover-helpers"; // 引入三步向导元数据、维度影响说明与本机探测分类器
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

// 改动原因：融合 P3 三步向导（本机探测徽标、维度影响说明、prevOpenRef 守卫）与 P3-B2 pcc.tx.get 事务对账状态卡片及未知/进行中态防盲目重复提交守卫，完整保留 scrollable={false}、单滚、loading 关窗拦截与全部既有 E2E testID；影响范围：client/shell/TakeoverModal.tsx

export interface TakeoverModalProps { // 接管预览弹窗组件属性
  readonly open: boolean; // 弹窗显隐状态
  readonly theme: PluginTheme; // 宿主主题色板
  readonly target: TargetInspection | null; // 当前待接管目标
  readonly binaryStatus?: CliBinaryStatus | null; // 该目标的本机 CLI 二进制只读探测状态
  readonly selectedDimensions: readonly TakeoverDimension[]; // 当前勾选接管维度
  readonly settings?: TakeoverSettings; // 本次预览携带的显式变更配置补丁（仅展示非空字段）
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
  stepperRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  stepPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  stepPillText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  step1Box: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.sm,
    gap: 6,
  },
  step1MetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.xs,
  },
  impactRow: {
    gap: 2,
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

export function TakeoverModal({ // 升级版三步向导接管预览与二次确认弹窗（含 P3-B2 事务对账卡片）
  open,
  theme,
  target,
  binaryStatus = null,
  selectedDimensions,
  settings,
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
  const prevOpenRef = useRef(false); // 严格仅在 !wasOpen && open 开窗跃迁时重置本地辅助展开态
  const [showImpactDetails, setShowImpactDetails] = useState(true);

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!wasOpen && open) {
      setShowImpactDetails(true);
    }
  }, [open]);

  const txBlocked = isSubmitBlockedByTxReconcile(txReconcile); // in_progress/未知待对账/已提交态阻止盲目重复点击确认
  const canConfirm = Boolean(
    !loading && !staleDetected && !txBlocked && preview && preview.allowed && selectedDimensions.length > 0,
  ); // 仅当最新预览有效且未处于 stale 或对账锁定态时允许确认
  const targetStatusMeta = target ? getTargetStatusMeta(target.status) : null; // 映射中文状态标签
  const binaryView = useMemo(
    () => (target ? classifyTakeoverBinaryState(target, binaryStatus) : null),
    [binaryStatus, target],
  );
  const dimDisabled = loading || Boolean(txReconcile?.reconciling) || txReconcile?.outcome?.category === "in_progress";
  const reconcileOutcome = txReconcile?.outcome ?? null;
  const reconcileTone = reconcileOutcome?.tone ?? "accent";
  const reconcilePalette = getToneTint(derived, reconcileTone);
  const reconcileShortId = formatShortTxId(txReconcile?.txId);
  const currentWizardStep: 1 | 2 | 3 =
    reconcileOutcome?.category === "committed" ? 3 : selectedDimensions.length === 0 ? 1 : 2; // 开窗即默认加载所选维度预览进入第 2 步审阅态，对账确认已提交后自动亮起第 3 步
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
          {/* 固定顶部：3 步进度指示条 + 目标元信息与接管维度勾选 */}
          {target && (
            <View style={[takeoverModalStyles.headerSection, { borderBottomColor: derived.borderSubtle }]}>
              <View testID="pcc-takeover-stepper" style={takeoverModalStyles.stepperRow}>
                {TAKEOVER_WIZARD_STEPS.map((item) => {
                  const isActive = item.step === currentWizardStep;
                  const isCompleted = item.step < currentWizardStep;
                  return (
                    <View
                      key={item.step}
                      testID={`pcc-takeover-step-${item.step}`}
                      style={[
                        takeoverModalStyles.stepPill,
                        {
                          borderColor: isActive
                            ? theme.colors.accent
                            : isCompleted
                              ? theme.colors.statusSuccess
                              : derived.borderSubtle,
                          backgroundColor: isActive
                            ? derived.tintAccent
                            : isCompleted
                              ? derived.tintSuccess
                              : derived.surfaceCard,
                        },
                      ]}
                    >
                      {isCompleted && (
                        <Icon name="Check" size={11} color={theme.colors.statusSuccess} />
                      )}
                      <Text
                        style={[
                          takeoverModalStyles.stepPillText,
                          {
                            color: isActive
                              ? theme.colors.accent
                              : isCompleted
                                ? theme.colors.statusSuccess
                                : theme.colors.foregroundMuted,
                          },
                        ]}
                      >
                        {item.shortLabel}
                      </Text>
                    </View>
                  );
                })}
              </View>

              <View style={takeoverModalStyles.headerMetaRow}>
                <View style={shellStyles.titleGroup}>
                  <Text style={[shellStyles.subtitleText, { color: theme.colors.foregroundMuted }]}>
                    目标：{target.targetId}
                  </Text>
                  {targetStatusMeta && (
                    <StatusPill theme={theme} label={targetStatusMeta.label} tone={targetStatusMeta.tone} />
                  )}
                  {binaryView && (
                    <StatusPill
                      theme={theme}
                      testID="pcc-takeover-binary-pill"
                      label={binaryView.badgeLabel}
                      tone={binaryView.tone}
                      showDot={false}
                    />
                  )}
                </View>
                <Text style={[shellStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                  备份点：~/.paseo/control-center/snapshots/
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
            {/* 步骤 1 嵌入摘要：本机二进制探测详情与所选维度影响说明 */}
            {target && (
              <View
                testID="pcc-takeover-step1-summary"
                style={[
                  takeoverModalStyles.step1Box,
                  {
                    borderColor: derived.borderSubtle,
                    backgroundColor: derived.surfaceCard,
                  },
                ]}
              >
                <View style={takeoverModalStyles.step1MetaRow}>
                  <Text style={[takeoverModalStyles.stepPillText, { color: theme.colors.foreground }]}>
                    ① 本机探测与维度影响
                  </Text>
                  <Pressable
                    testID="pcc-takeover-impact-toggle"
                    accessibilityRole="button"
                    onPress={() => setShowImpactDetails((prev) => !prev)}
                  >
                    <Text style={[shellStyles.captionText, { color: theme.colors.accent }]}>
                      {showImpactDetails ? "收起说明" : "展开说明"}
                    </Text>
                  </Pressable>
                </View>

                {showImpactDetails && (
                  <View style={takeoverModalStyles.impactRow}>
                    {binaryView && (
                      <Text
                        testID="pcc-takeover-binary-detail"
                        style={[
                          shellStyles.captionText,
                          {
                            color:
                              binaryView.kind === "not_installed"
                                ? theme.colors.statusWarning
                                : theme.colors.foregroundMuted,
                          },
                        ]}
                      >
                        • 本机二进制：{binaryView.detail}
                        {binaryView.installHint ? `（安装指引：${binaryView.installHint}）` : ""}
                      </Text>
                    )}
                    {target.applicableDimensions.map((dim) => {
                      const active = selectedDimensions.includes(dim);
                      return (
                        <Text
                          key={`impact-${dim}`}
                          style={[
                            shellStyles.captionText,
                            {
                              color: theme.colors.foregroundMuted,
                              opacity: active ? 1 : 0.6,
                            },
                          ]}
                        >
                          • {dim === "providers" ? "Providers 路由" : "MCP 端点"}
                          {active ? "（已选）" : "（未选）"}：{TAKEOVER_DIMENSION_IMPACT[dim]}
                        </Text>
                      );
                    })}
                    {settings && (
                      <Text
                        testID="pcc-takeover-settings-summary"
                        style={[shellStyles.captionText, { color: theme.colors.accent }]}
                      >
                        • 本次附带显式配置：
                        {[
                          settings.profile ? `profile=${settings.profile}` : null,
                          settings.primaryModel ? `主模型=${settings.primaryModel}` : null,
                          settings.primaryEffort !== undefined
                            ? `档位=${settings.primaryEffort === "" ? "清除" : settings.primaryEffort}`
                            : null,
                          settings.protocol ? `协议=${settings.protocol}` : null,
                          settings.isolatedLaunch !== undefined
                            ? `独立启动=${settings.isolatedLaunch ? "开启" : "关闭"}`
                            : null,
                          settings.roles && Object.keys(settings.roles).length > 0
                            ? `角色=${Object.keys(settings.roles).join("/")}`
                            : null,
                          settings.selectedMcpIds !== undefined
                            ? `MCP=${settings.selectedMcpIds.length}项`
                            : null,
                        ]
                          .filter(Boolean)
                          .join(" · ") || "仅作用域"}
                      </Text>
                    )}
                  </View>
                )}
              </View>
            )}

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
