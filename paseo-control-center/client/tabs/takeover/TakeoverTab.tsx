import { useCallback, useEffect, useMemo, useState } from "react"; // 引入 React 状态与记忆化钩子
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native"; // 引入 React Native 核心布局与视口尺寸钩子
import { useRpc } from "@getpaseo/plugin/client"; // 引入 Paseo 强类型 RPC 钩子
import { Icon } from "@getpaseo/plugin/client/ui"; // 引入宿主 Lucide 图标组件
import { cliScanRpc, cliSnapshotsRpc } from "../../../shared/rpc"; // 引入只读扫描与快照查询 RPC
import type { ClientTabProps, ManagedTargetId, SnapshotSummary, TargetInspection } from "../../../shared/types"; // 引入共享领域类型
import {
  EmptyState,
  IconActionButton,
  LoadingSkeleton,
  ProgressBar,
  SegmentedControl,
  StatusPill,
} from "../../shell/primitives"; // 引入 T01 公共无重描边 UI 原语
import { derivePccTheme, getToneTint } from "../../shell/theme-derive"; // 引入 T01 亮/暗派生色引擎
import {
  formatShortTxId,
  isRestoreBlockedByTxReconcile,
  type TxReconcileState,
} from "../../shell/takeover-tx-reconcile"; // 引入 P3-B2 还原事务对账状态辅助
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  getTargetStatusMeta,
  isCompactViewport,
  resolveThemeToneColor,
} from "../../shell/tokens"; // 引入全局设计 Token 与全中文状态映射
import { GenericAgentModal } from "./GenericAgentModal"; // 引入 B2b 通用 Agent 脱敏接入配置生成器弹窗
import {
  TAKEOVER_FILTER_OPTIONS,
  buildTakeoverDimensionChips,
  filterTakeoverTargets,
  formatTakeoverDisplayPath,
  formatTakeoverStatusNote,
  getTakeoverCardAccentTone,
  summarizeTakeoverHealth,
  type TakeoverFilterKey,
} from "./takeover-helpers"; // 引入工具接管纯函数进度统计与筛选助手

// 改动原因：T03a 升级工具接管 Tab：接入真实 layout 断点、新增顶部接管健康进度条与状态筛选胶囊、补齐加载骨架与空态、收束 6 大 CLI 卡主次按钮层次并彻底去嵌套重描边；影响范围：client/tabs/takeover/

export interface TakeoverTabProps extends ClientTabProps { // 支持由壳层注入共享扫描状态，亦支持独立挂载时自拉取
  readonly targets?: readonly TargetInspection[]; // 壳层共享的 6 目标探测列表
  readonly snapshots?: readonly SnapshotSummary[]; // 壳层共享的快照清单
  readonly restoreBanner?: string | null; // 最近一次还原结果提示横幅
  readonly restoreTxReconcile?: TxReconcileState | null; // P3-B2：还原超时/未知态对账状态
  readonly onReconcileRestoreTx?: (txId: string) => void; // P3-B2：手动查询还原交易终态回调
  readonly onDismissRestoreBanner?: () => void; // P3-B2：关闭还原提示横幅并清除旧对账状态
  readonly loading?: boolean; // 可选外部加载态
  readonly onPreviewTakeover?: (target: TargetInspection) => void; // 打开接管预览弹窗回调
  readonly onRestoreTarget?: (target: TargetInspection, snapshot: SnapshotSummary) => void | Promise<void>; // 执行一键还原回调
}

export function TakeoverTab({ // 工具接管专页主组件
  theme,
  layout,
  runtimeStatus,
  onRefreshRuntime,
  registerRefresh,
  targets: providedTargets,
  snapshots: providedSnapshots,
  restoreBanner = null,
  restoreTxReconcile = null,
  onReconcileRestoreTx,
  onDismissRestoreBanner,
  loading: providedLoading = false,
  onPreviewTakeover,
  onRestoreTarget,
}: TakeoverTabProps) {
  const { width: windowWidth } = useWindowDimensions(); // 监听当前窗口宽度
  const compact = isCompactViewport(layout, windowWidth); // 接入真实宿主 layout 与窗口宽度双重断点
  const derived = useMemo(() => derivePccTheme(theme), [theme]); // 派生亮/暗柔和色板（零静态 hex）

  const scanCliTargets = useRpc(cliScanRpc); // 独立挂载兜底扫描 RPC
  const fetchSnapshots = useRpc(cliSnapshotsRpc); // 独立挂载兜底快照 RPC

  const [localTargets, setLocalTargets] = useState<TargetInspection[]>([]); // 独立挂载本地探测缓存
  const [localSnapshots, setLocalSnapshots] = useState<SnapshotSummary[]>([]); // 独立挂载本地快照缓存
  const [localLoading, setLocalLoading] = useState(false); // 独立挂载首屏加载态
  const [filterKey, setFilterKey] = useState<TakeoverFilterKey>("all"); // 顶部状态筛选胶囊选中态
  const [genericAgentOpen, setGenericAgentOpen] = useState(false); // B2b 接入其他 Agent 弹窗开关

  const isControlledByShell = providedTargets !== undefined; // 区分由 ControlCenterScreen 共享驱动还是独立挂载
  const targets = isControlledByShell ? providedTargets : localTargets;
  const snapshots = providedSnapshots ?? localSnapshots;
  const isLoading = providedLoading || (!isControlledByShell && localLoading);

  const refreshStandalone = useCallback(async () => { // 独立挂载时或统一刷新回调触发扫描
    if (isControlledByShell) {
      onRefreshRuntime(); // 由壳层统一 refreshAll 同步刷新，避免重复发 RPC
      return;
    }
    setLocalLoading(true);
    try {
      const [scanRes, snapRes] = await Promise.all([scanCliTargets({}), fetchSnapshots({})]); // 仅独立挂载时自行拉取
      setLocalTargets(scanRes.targets);
      setLocalSnapshots(snapRes.snapshots);
    } finally {
      setLocalLoading(false);
    }
  }, [fetchSnapshots, isControlledByShell, onRefreshRuntime, scanCliTargets]);

  useEffect(() => { // 独立挂载时首屏拉取数据；非独立时由壳层直接管理，避免双重扫描
    if (!isControlledByShell) {
      void refreshStandalone();
    }
  }, [isControlledByShell, refreshStandalone]);

  useEffect(() => { // 向壳层统一刷新按钮注册回调（仅在非壳层托管时启用）
    if (!registerRefresh || isControlledByShell) return;
    return registerRefresh(refreshStandalone);
  }, [isControlledByShell, refreshStandalone, registerRefresh]);

  const latestSnapshotByTarget = useMemo(() => { // 为每个受管目标索引最新一份可还原的 takeover 源快照
    const map = new Map<ManagedTargetId, SnapshotSummary>();
    for (const snap of snapshots) {
      if (snap.kind !== "takeover") continue; // 仅取接管前像作为默认一键还原入口
      if (!map.has(snap.targetId)) {
        map.set(snap.targetId, snap);
      }
    }
    return map;
  }, [snapshots]);

  const health = useMemo(() => summarizeTakeoverHealth(targets), [targets]); // 计算顶部健康度总览数据
  const visibleTargets = useMemo(() => filterTakeoverTargets(targets, filterKey), [filterKey, targets]); // 筛选可见目标

  const filterItems = useMemo(
    () =>
      TAKEOVER_FILTER_OPTIONS.map((opt) => ({
        value: opt.key,
        label: opt.label,
        count: opt.key === "all" ? health.total : opt.key === "takenOver" ? health.takenOverCount : health.pendingCount,
        testID: `pcc-takeover-filter-${opt.key}`,
      })),
    [health.pendingCount, health.takenOverCount, health.total],
  );

  return (
    <View testID="pcc-takeover-tab" style={styles.root}>
      {/* 1. 顶部接管健康总览条：进度条 + 柔和计数胶囊 + 状态筛选器 */}
      <View
        testID="pcc-takeover-health-strip"
        style={[
          styles.healthStrip,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: derived.borderSubtle,
          },
        ]}
      >
        <View style={styles.healthTop}>
          <View style={styles.healthTitleRow}>
            <Text style={[styles.healthTitle, { color: theme.colors.foreground }]}>CLI 配置接管进度</Text>
            <StatusPill
              theme={theme}
              label={`已接管 ${health.takenOverCount}/${health.total || 6}`}
              tone={health.takenOverCount === health.total && health.total > 0 ? "success" : "accent"}
              testID="pcc-takeover-taken-pill"
            />
            {health.pendingCount > 0 && (
              <StatusPill
                theme={theme}
                label={`${health.pendingCount} 项待处理`}
                tone={health.errorOrDriftCount > 0 ? "danger" : "warning"}
                testID="pcc-takeover-pending-pill"
              />
            )}
          </View>

          <View style={styles.healthActions}>
            <SegmentedControl
              theme={theme}
              items={filterItems}
              value={filterKey}
              onChange={setFilterKey}
              compact={compact}
              testID="pcc-takeover-filter-bar"
            />

            <Pressable
              testID="pcc-generic-agent-btn"
              accessibilityRole="button"
              onPress={() => setGenericAgentOpen(true)}
              style={({ pressed }) => [
                styles.genericAgentBtn,
                {
                  borderColor: theme.colors.accent,
                  backgroundColor: theme.colors.surface2,
                  opacity: pressed ? 0.78 : 1,
                },
              ]}
            >
              <Icon name="Plug" size={13} color={theme.colors.accent} />
              <Text style={[styles.genericAgentBtnText, { color: theme.colors.accent }]}>
                接入其他 Agent
              </Text>
            </Pressable>
          </View>
        </View>

        <ProgressBar
          theme={theme}
          ratio={health.progressRatio}
          tone={health.progressTone}
          height={6}
          testID="pcc-takeover-progress-bar"
        />

        <Text style={[styles.healthSubText, { color: theme.colors.foregroundMuted }]}>
          覆盖 Antigravity、Codex CLI、Claude Code、Pi Agent、OpenCode 与 Paseo Host；写前强制脱敏预览与快照备份
        </Text>
      </View>

      {/* 2. 最近一次一键还原结果柔和提示横幅（支持 P3-B2 还原事务对账状态与手动查询终态） */}
      {restoreBanner && (
        <View
          testID="pcc-restore-result"
          style={[
            styles.restoreBanner,
            {
              backgroundColor: restoreTxReconcile?.outcome
                ? getToneTint(derived, restoreTxReconcile.outcome.tone).bg
                : derived.tintAccent,
              borderColor: derived.borderSubtle,
            },
          ]}
        >
          <Icon
            name={restoreTxReconcile?.txId ? "Clock" : "CheckCircle2"}
            size={15}
            color={
              restoreTxReconcile?.outcome
                ? getToneTint(derived, restoreTxReconcile.outcome.tone).fg
                : theme.colors.accent
            }
          />
          <View style={styles.restoreBannerBody}>
            {restoreTxReconcile?.txId && (
              <View style={styles.restoreReconcileMeta}>
                <StatusPill
                  theme={theme}
                  tone={restoreTxReconcile.outcome?.tone ?? "accent"}
                  label={
                    restoreTxReconcile.reconciling && !restoreTxReconcile.outcome
                      ? "对账中"
                      : (restoreTxReconcile.outcome?.badgeLabel ?? "待对账")
                  }
                />
                <Text style={[styles.cliPath, { color: theme.colors.foregroundMuted }]}>
                  事务短码：{formatShortTxId(restoreTxReconcile.txId)}
                </Text>
              </View>
            )}
            <Text style={[styles.restoreBannerText, { color: theme.colors.foreground }]}>{restoreBanner}</Text>
          </View>
          {restoreTxReconcile?.txId &&
            onReconcileRestoreTx &&
            (restoreTxReconcile.reconciling ||
              !restoreTxReconcile.outcome ||
              restoreTxReconcile.outcome.canManualReconcile) && (
              <Pressable
                testID="pcc-restore-tx-reconcile-btn"
                accessibilityRole="button"
                accessibilityState={{ disabled: restoreTxReconcile.reconciling }}
                disabled={restoreTxReconcile.reconciling}
                onPress={() => onReconcileRestoreTx(restoreTxReconcile.txId!)}
                style={({ pressed }) => [
                  styles.restoreReconcileBtn,
                  {
                    borderColor: derived.borderStrong,
                    backgroundColor: theme.colors.surface1,
                    opacity: restoreTxReconcile.reconciling ? 0.55 : pressed ? 0.78 : 1,
                  },
                ]}
              >
                <Icon name="RefreshCw" size={12} color={theme.colors.accent} />
                <Text style={[styles.restoreReconcileBtnText, { color: theme.colors.accent }]}>
                  {restoreTxReconcile.reconciling ? "查询中..." : "查询交易终态"}
                </Text>
              </Pressable>
            )}
          {onDismissRestoreBanner && (
            <Pressable
              testID="pcc-restore-banner-dismiss-btn"
              accessibilityRole="button"
              accessibilityLabel="关闭还原提示"
              onPress={onDismissRestoreBanner}
              style={({ pressed }) => [
                styles.restoreReconcileBtn,
                {
                  borderColor: derived.borderSubtle,
                  backgroundColor: theme.colors.surface1,
                  opacity: pressed ? 0.72 : 1,
                },
              ]}
            >
              <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
              <Text style={[styles.restoreReconcileBtnText, { color: theme.colors.foregroundMuted }]}>关闭</Text>
            </Pressable>
          )}
        </View>
      )}

      {/* 3. 首屏加载骨架 / 空态 / 6 大 CLI 接管状态矩阵 */}
      {isLoading && targets.length === 0 ? (
        <LoadingSkeleton
          theme={theme}
          cardCount={6}
          compact={compact}
          testID="pcc-takeover-loading-skeleton"
        />
      ) : targets.length === 0 ? (
        <EmptyState
          theme={theme}
          icon="ShieldCheck"
          title="尚未检测到受管 CLI 配置"
          description="点击下方重新扫描以探测本机 Antigravity、Codex、Claude Code、Pi、OpenCode 与 Paseo Host 配置文件。"
          actionLabel="重新扫描"
          actionTestID="pcc-takeover-empty-rescan-btn"
          onAction={() => {
            void refreshStandalone();
          }}
          testID="pcc-takeover-empty"
        />
      ) : visibleTargets.length === 0 ? (
        <EmptyState
          theme={theme}
          icon="Filter"
          title={filterKey === "pending" ? "全部 CLI 均已接管完成" : "当前筛选下暂无目标"}
          description={
            filterKey === "pending"
              ? "所有已检测到的受管工具均已指向当前本地网关，无待迁移或漂移项。"
              : "切换回「全部」查看全部 6 个受管 CLI 工具。"
          }
          actionLabel="查看全部"
          actionTestID="pcc-takeover-reset-filter-btn"
          onAction={() => setFilterKey("all")}
          testID="pcc-takeover-filter-empty"
        />
      ) : (
        <View style={styles.targetGrid}>
          {visibleTargets.map((target) => {
            const meta = getTargetStatusMeta(target.status); // 解析统一全中文状态徽标
            const latestSnapshot = latestSnapshotByTarget.get(target.targetId); // 查找最新可还原源快照
            const isTakenOver = target.status === "TakenOver"; // 已接管降权为安静次要按钮
            const accentTone = getTakeoverCardAccentTone(target.status); // 待处理异常项显示左侧 3px 指示条
            const accentBarColor = accentTone ? resolveThemeToneColor(theme, accentTone) : null;
            const dimChips = buildTakeoverDimensionChips(target); // 托管维度微胶囊
            const displayPath = formatTakeoverDisplayPath(target); // 紧凑路径展示
            const statusNote = formatTakeoverStatusNote(target); // 单行状态说明
            const noteColor =
              statusNote.tone === "muted"
                ? theme.colors.foregroundMuted
                : resolveThemeToneColor(theme, statusNote.tone);

            return (
              <View
                key={target.targetId}
                testID={`pcc-target-row-${target.targetId}`}
                style={[
                  styles.cliCard,
                  compact ? styles.cliCardCompact : styles.cliCardWide,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: accentTone ? derived.borderStrong : derived.borderSubtle,
                  },
                ]}
              >
                {accentBarColor && (
                  <View style={[styles.cardAccentBar, { backgroundColor: accentBarColor }]} />
                )}

                <View style={[styles.cliCardBody, accentBarColor ? styles.cliCardBodyWithBar : null]}>
                  <View style={styles.cliHead}>
                    <Text
                      numberOfLines={1}
                      style={[styles.cliName, { color: theme.colors.foreground }]}
                    >
                      {target.displayName}
                    </Text>
                    <StatusPill
                      theme={theme}
                      label={meta.label}
                      tone={meta.tone}
                      testID={`pcc-target-status-${target.targetId}`}
                    />
                  </View>

                  <Text
                    numberOfLines={1}
                    style={[styles.cliPath, { color: theme.colors.foregroundMuted }]}
                  >
                    {displayPath}
                  </Text>

                  <View style={styles.dimRow}>
                    {dimChips.map((chip) => {
                      const chipPalette = chip.tone === "muted" ? null : getToneTint(derived, chip.tone);
                      return (
                        <View
                          key={chip.key}
                          style={[
                            styles.dimBadge,
                            {
                              backgroundColor: chipPalette ? chipPalette.bg : theme.colors.surface2,
                            },
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.dimBadgeText,
                              {
                                color: chipPalette ? chipPalette.fg : theme.colors.foregroundMuted,
                              },
                            ]}
                          >
                            {chip.label}
                          </Text>
                        </View>
                      );
                    })}
                  </View>

                  <Text numberOfLines={1} style={[styles.statusNote, { color: noteColor }]}>
                    {statusNote.text}
                  </Text>

                  <View style={[styles.cliFoot, { borderTopColor: derived.borderSubtle }]}>
                    <Pressable
                      testID={`pcc-preview-btn-${target.targetId}`}
                      accessibilityRole="button"
                      onPress={() => onPreviewTakeover?.(target)}
                      style={({ pressed }) => [
                        styles.actionBtn,
                        isTakenOver
                          ? {
                              backgroundColor: theme.colors.surface2,
                              opacity: pressed ? 0.78 : 1,
                            }
                          : {
                              backgroundColor: theme.colors.accent,
                              opacity: pressed ? 0.84 : 1,
                            },
                      ]}
                    >
                      <Text
                        style={[
                          styles.actionBtnText,
                          {
                            color: isTakenOver
                              ? theme.colors.foreground
                              : theme.colors.accentForeground,
                          },
                        ]}
                      >
                        {isTakenOver
                          ? compact
                            ? "差异"
                            : "查看差异"
                          : compact
                            ? "接管"
                            : "预览接管"}
                      </Text>
                    </Pressable>

                    {latestSnapshot ? (
                      <IconActionButton
                        theme={theme}
                        icon="RotateCcw"
                        label="还原"
                        size={13}
                        disabled={isRestoreBlockedByTxReconcile(restoreTxReconcile, target.targetId)}
                        title={`从快照还原 ${target.displayName}`}
                        accessibilityLabel={`还原 ${target.displayName}`}
                        testID={`pcc-restore-btn-${target.targetId}`}
                        onPress={() => {
                          void onRestoreTarget?.(target, latestSnapshot); // 触发双前像一键还原
                        }}
                      />
                    ) : (
                      <View />
                    )}
                  </View>
                </View>
              </View>
            );
          })}
        </View>
      )}

      <GenericAgentModal
        open={genericAgentOpen}
        theme={theme}
        activePort={runtimeStatus?.activePort}
        configuredPort={runtimeStatus?.configuredPort}
        onClose={() => setGenericAgentOpen(false)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: PCC_SPACING.md,
  },
  healthStrip: {
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  healthTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    maxWidth: "100%",
    minWidth: 0,
  },
  healthTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    flexShrink: 1,
    maxWidth: "100%",
    minWidth: 0,
  },
  healthTitle: {
    fontSize: PCC_FONT_SIZE.section,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  healthActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    flexShrink: 1,
    maxWidth: "100%",
    minWidth: 0,
  },
  genericAgentBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    height: 30,
    paddingHorizontal: 11,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  genericAgentBtnText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  healthSubText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
  },
  restoreBanner: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 10,
  },
  restoreBannerBody: {
    flex: 1,
    minWidth: 180,
    gap: 4,
  },
  restoreReconcileMeta: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  restoreBannerText: {
    fontSize: PCC_FONT_SIZE.body,
    lineHeight: 17,
  },
  restoreReconcileBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 28,
    paddingHorizontal: 10,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  restoreReconcileBtnText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  targetGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
  },
  cliCard: {
    position: "relative",
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    overflow: "hidden",
  },
  cliCardWide: {
    flexGrow: 1,
    flexBasis: "31%",
    minWidth: 230,
  },
  cliCardCompact: {
    flexGrow: 1,
    flexBasis: "100%",
    minWidth: 200,
  },
  cardAccentBar: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: 3,
  },
  cliCardBody: {
    flex: 1,
    padding: PCC_SPACING.md,
    gap: 6,
    justifyContent: "space-between",
  },
  cliCardBodyWithBar: {
    paddingLeft: 14,
  },
  cliHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
  },
  cliName: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.bold,
    flexShrink: 1,
  },
  cliPath: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
  },
  dimRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 5,
    marginTop: 2,
  },
  dimBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
  },
  dimBadgeText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  statusNote: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
    marginTop: 2,
  },
  cliFoot: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingTop: PCC_SPACING.sm,
    marginTop: PCC_SPACING.xs,
    borderTopWidth: 1,
    gap: PCC_SPACING.sm,
  },
  actionBtn: {
    height: 28,
    paddingHorizontal: 11,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  actionBtnText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});
