import { useEffect, useMemo, useState } from "react"; // 引入状态、记忆化与重置副作用钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入 React Native 基础布局组件（消除嵌套 ScrollView 双滚）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题色板类型
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui"; // 引入宿主统一 Modal、ScrollView 与 Lucide 图标
import type { RuntimeStatusView, SnapshotSummary, TargetInspection } from "../../shared/types"; // 引入运行态、快照与探测类型
import {
  DIAGNOSTICS_SNAPSHOT_DEFAULT_LIMIT,
  extractSnapshotTargetOptions,
  filterAndPaginateSnapshots,
} from "./diagnostics-helpers"; // 引入诊断快照按目标筛选与突破 12 条上限分页纯函数
import { CopyableBadge, EmptyState, LoadingSkeleton, StatusPill } from "./primitives"; // 引入 T01 公共无重描边原语
import { shellStyles } from "./styles"; // 引入公共壳层样式
import { derivePccTheme } from "./theme-derive"; // 引入亮/暗柔和派生色引擎
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING, getTargetStatusMeta } from "./tokens"; // 引入共享设计 Token 与中文状态映射

// 改动原因：T04 升级 DiagnosticsDrawerModal：改为 Modal.Content scrollable={false} + Flex 单滚动区 + 固定底栏（彻底移除固定像素高度与嵌套双滚），接入 derivePccTheme / StatusPill / CopyableBadge / EmptyState / LoadingSkeleton，支持快照按目标筛选与突破 12 条展开/收起，以及网关地址与快照 ID 一键复制（严禁复制或回显明文 Token）；影响范围：client/shell/DiagnosticsDrawerModal.tsx

export interface DiagnosticsDrawerModalProps { // 安全与诊断抽屉弹窗入参
  readonly open: boolean; // 弹窗显隐状态
  readonly theme: PluginTheme; // 宿主主题色板
  readonly runtimeStatus: RuntimeStatusView; // 当前运行态视图
  readonly targets: readonly TargetInspection[]; // 当前 6 受管目标探测摘要
  readonly snapshots: readonly SnapshotSummary[]; // 历史不可变快照列表
  readonly busyAction: "restart" | "rotate" | string | null; // 正在执行的诊断动作或快照 ID
  readonly onRestartRuntime: () => void | Promise<void>; // 重启本地网关动作
  readonly onRotateToken: () => void | Promise<void>; // 轮换本地网关 Token 动作
  readonly onRestoreSnapshot: (snapshot: SnapshotSummary) => void | Promise<void>; // 一键还原指定快照
  readonly onClose: () => void; // 关闭诊断抽屉
}

const drawerStyles = StyleSheet.create({ // 诊断抽屉三段式 Flex 单滚样式
  modalContent: {
    flex: 1,
    minHeight: 0,
  },
  flexRoot: {
    flex: 1,
    minHeight: 0,
    flexDirection: "column",
  },
  scrollArea: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    gap: PCC_SPACING.md,
    paddingBottom: PCC_SPACING.md,
  },
  card: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  cardTitle: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  filterRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  filterChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 24,
    paddingHorizontal: 9,
    borderRadius: PCC_RADIUS.badge,
  },
  filterChipText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  snapshotList: {
    gap: PCC_SPACING.sm,
  },
  snapshotRow: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  snapshotMeta: {
    flexShrink: 1,
    flexGrow: 1,
    gap: 5,
    minWidth: 0,
  },
  snapshotIdRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  expandBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    height: 30,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  errorBanner: {
    borderRadius: PCC_RADIUS.control,
    borderLeftWidth: 3,
    padding: 10,
  },
  softBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    height: 30,
    paddingHorizontal: 11,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  accentBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    height: 30,
    paddingHorizontal: 11,
    borderRadius: PCC_RADIUS.control,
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
  secondaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    height: 32,
    paddingHorizontal: 14,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  btnLabel: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});

export function DiagnosticsDrawerModal({ // 安全与运行诊断抽屉弹窗组件
  open,
  theme,
  runtimeStatus,
  targets,
  snapshots,
  busyAction,
  onRestartRuntime,
  onRotateToken,
  onRestoreSnapshot,
  onClose,
}: DiagnosticsDrawerModalProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]); // 派生亮/暗柔和色板
  const [snapshotTargetFilter, setSnapshotTargetFilter] = useState<string>("all"); // 快照目标筛选态
  const [snapshotsExpanded, setSnapshotsExpanded] = useState(false); // 是否展开 12 条以上的全部快照

  useEffect(() => { // 抽屉重新打开时重置筛选与折叠态
    if (!open) return;
    setSnapshotTargetFilter("all");
    setSnapshotsExpanded(false);
  }, [open]);

  const magpieRemainingTargets = useMemo(
    () => targets.filter((t) => t.magpieRefs.length > 0 || t.status === "Magpie-Managed"),
    [targets],
  );
  const takenOverCount = useMemo(
    () => targets.filter((t) => t.status === "TakenOver").length,
    [targets],
  );
  const targetOptions = useMemo(
    () => extractSnapshotTargetOptions(snapshots, targets),
    [snapshots, targets],
  );
  const effectiveFilter = useMemo(
    () =>
      targetOptions.some((opt) => opt.value === snapshotTargetFilter)
        ? snapshotTargetFilter
        : "all",
    [snapshotTargetFilter, targetOptions],
  );
  const snapshotPage = useMemo(
    () =>
      filterAndPaginateSnapshots(snapshots, {
        targetId: effectiveFilter,
        expanded: snapshotsExpanded,
        defaultLimit: DIAGNOSTICS_SNAPSHOT_DEFAULT_LIMIT,
      }),
    [effectiveFilter, snapshots, snapshotsExpanded],
  );

  const isBusy = busyAction !== null; // 任意诊断操作执行中均禁用并发触发
  const effectivePort = runtimeStatus.ready ? runtimeStatus.activePort : runtimeStatus.configuredPort;
  const gatewayAddress = `${runtimeStatus.bindHost}:${effectivePort}`;

  return (
    <Modal
      title="安全与运行诊断"
      icon={<Icon name="ShieldCheck" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose(); // 关闭抽屉零副作用
      }}
    >
      <Modal.Content
        scrollable={false}
        style={[drawerStyles.modalContent, { backgroundColor: theme.colors.surface0 }]}
      >
        <View
          testID="pcc-diagnostics-modal"
          style={[drawerStyles.flexRoot, { backgroundColor: theme.colors.surface0 }]}
        >
          {/* 单层 Flex 滚动主体（无嵌套固定高度双滚） */}
          <ScrollView
            style={drawerStyles.scrollArea}
            contentContainerStyle={drawerStyles.scrollContent}
          >
            {/* 1. 本地网关运行态与 Vault Token 管理 */}
            <View
              style={[
                drawerStyles.card,
                { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
              ]}
            >
              <View style={shellStyles.targetRowHeader}>
                <Text style={[drawerStyles.cardTitle, { color: theme.colors.foreground }]}>
                  本地数据面与凭据保险库
                </Text>
                <StatusPill
                  theme={theme}
                  label={runtimeStatus.ready ? "运行中" : "未就绪"}
                  tone={runtimeStatus.ready ? "success" : "danger"}
                />
              </View>

              <View style={shellStyles.metaRow}>
                {/* 一键复制本地回环网关地址（127.0.0.1:port） */}
                <CopyableBadge
                  theme={theme}
                  testID="pcc-diag-gateway-address-copy"
                  text={gatewayAddress}
                  copyValue={gatewayAddress}
                  toastMessage={`已复制网关地址 ${gatewayAddress}`}
                  tone={runtimeStatus.ready ? "success" : "muted"}
                />
                {/* 安全红线：仅展示脱敏掩码与 Epoch，绝不提供复制或明文回显 */}
                <StatusPill
                  theme={theme}
                  label={`Vault Token #${runtimeStatus.gatewayTokenEpoch} (${runtimeStatus.gatewayTokenMasked})`}
                  tone="muted"
                  showDot={false}
                />
                <StatusPill
                  theme={theme}
                  label={`配置版本 v${runtimeStatus.configVersion}`}
                  tone="muted"
                  showDot={false}
                />
              </View>

              {runtimeStatus.errorMessage && (
                <View
                  style={[
                    drawerStyles.errorBanner,
                    { borderLeftColor: theme.colors.statusDanger, backgroundColor: derived.tintDanger },
                  ]}
                >
                  <Text style={[shellStyles.errorText, { color: theme.colors.statusDanger }]}>
                    [{runtimeStatus.errorCode ?? "ERROR"}] {runtimeStatus.errorMessage}
                  </Text>
                </View>
              )}

              <View style={shellStyles.actionRow}>
                <Pressable
                  testID="pcc-diag-restart-btn"
                  accessibilityRole="button"
                  disabled={isBusy}
                  onPress={() => {
                    void onRestartRuntime(); // 触发重启本地网关
                  }}
                  style={({ pressed }) => [
                    drawerStyles.softBtn,
                    {
                      borderColor: derived.borderStrong,
                      backgroundColor: theme.colors.surface2,
                      opacity: isBusy ? 0.5 : pressed ? 0.8 : 1,
                    },
                  ]}
                >
                  <Icon name="RotateCw" size={14} color={theme.colors.foreground} />
                  <Text style={[drawerStyles.btnLabel, { color: theme.colors.foreground }]}>
                    {busyAction === "restart" ? "重启中..." : "重启网关"}
                  </Text>
                </Pressable>

                <Pressable
                  testID="pcc-diag-rotate-token-btn"
                  accessibilityRole="button"
                  disabled={isBusy}
                  onPress={() => {
                    void onRotateToken(); // 触发轮换本地网关 Token
                  }}
                  style={({ pressed }) => [
                    drawerStyles.accentBtn,
                    {
                      backgroundColor: derived.tintAccent,
                      opacity: isBusy ? 0.5 : pressed ? 0.8 : 1,
                    },
                  ]}
                >
                  <Icon name="KeyRound" size={14} color={theme.colors.accent} />
                  <Text style={[drawerStyles.btnLabel, { color: theme.colors.accent }]}>
                    {busyAction === "rotate" ? "轮换中..." : "轮换 Token"}
                  </Text>
                </Pressable>
              </View>
            </View>

            {/* 2. Magpie 退场与接管概览 */}
            <View
              style={[
                drawerStyles.card,
                { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
              ]}
            >
              <View style={shellStyles.targetRowHeader}>
                <Text style={[drawerStyles.cardTitle, { color: theme.colors.foreground }]}>
                  Magpie 退场与工具接管概览
                </Text>
                <StatusPill
                  theme={theme}
                  label={
                    magpieRemainingTargets.length === 0
                      ? `已就绪 · 已接管 ${takenOverCount}/${targets.length || 6}`
                      : `仍有 ${magpieRemainingTargets.length} 个工具含 Magpie 引用`
                  }
                  tone={magpieRemainingTargets.length === 0 ? "success" : "warning"}
                />
              </View>

              {targets.length === 0 ? (
                <LoadingSkeleton theme={theme} lines={2} />
              ) : (
                <View style={shellStyles.metaRow}>
                  {targets.map((target) => {
                    const meta = getTargetStatusMeta(target.status);
                    return (
                      <StatusPill
                        key={target.targetId}
                        theme={theme}
                        label={`${target.displayName}：${meta.label}`}
                        tone={meta.tone}
                      />
                    );
                  })}
                </View>
              )}
            </View>

            {/* 3. 历史快照恢复列表（支持按目标筛选 + 突破 12 条上限展开/收起 + 快照 ID 一键复制） */}
            <View
              style={[
                drawerStyles.card,
                { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
              ]}
            >
              <View style={shellStyles.targetRowHeader}>
                <Text style={[drawerStyles.cardTitle, { color: theme.colors.foreground }]}>
                  历史快照恢复列表（{snapshots.length}）
                </Text>
                <Text style={[shellStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                  所有写操作前均自动保留前像
                </Text>
              </View>

              {/* 按目标 CLI 筛选胶囊（有快照时展示） */}
              {targetOptions.length > 1 && (
                <View style={drawerStyles.filterRow}>
                  {targetOptions.map((opt) => {
                    const active = effectiveFilter === opt.value;
                    return (
                      <Pressable
                        key={opt.value}
                        testID={`pcc-diag-snapshot-filter-${opt.value}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => {
                          setSnapshotTargetFilter(opt.value);
                          setSnapshotsExpanded(false);
                        }}
                        style={({ pressed }) => [
                          drawerStyles.filterChip,
                          {
                            backgroundColor: active ? derived.tintAccent : theme.colors.surface2,
                            opacity: pressed ? 0.8 : 1,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            drawerStyles.filterChipText,
                            { color: active ? theme.colors.accent : theme.colors.foregroundMuted },
                          ]}
                        >
                          {opt.label} ({opt.count})
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              )}

              {snapshots.length === 0 ? (
                <EmptyState
                  theme={theme}
                  icon="History"
                  title="暂无可还原快照"
                  description="执行接管或 Hook 编辑后将在此自动保留不可变前像快照，随时可一键还原。"
                />
              ) : snapshotPage.totalMatched === 0 ? (
                <EmptyState
                  theme={theme}
                  icon="Filter"
                  title="该目标下暂无快照"
                  actionLabel="查看全部快照"
                  onAction={() => setSnapshotTargetFilter("all")}
                />
              ) : (
                <View style={drawerStyles.snapshotList}>
                  {snapshotPage.visibleSnapshots.map((snap) => (
                    <View
                      key={snap.snapshotId}
                      testID={`pcc-diag-snapshot-${snap.snapshotId}`}
                      style={[
                        drawerStyles.snapshotRow,
                        { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface0 },
                      ]}
                    >
                      <View style={drawerStyles.snapshotMeta}>
                        <Text style={[shellStyles.diffPath, { color: theme.colors.foreground }]}>
                          {snap.targetId} ·{" "}
                          {snap.kind === "takeover"
                            ? "接管前像"
                            : snap.kind === "restore_pre_image"
                              ? "还原前像"
                              : "Hook 编辑前像"}
                        </Text>
                        <View style={drawerStyles.snapshotIdRow}>
                          <CopyableBadge
                            theme={theme}
                            testID={`pcc-diag-snapshot-copy-${snap.snapshotId}`}
                            text={snap.snapshotId}
                            copyValue={snap.snapshotId}
                            toastMessage={`已复制快照 ID ${snap.snapshotId}`}
                          />
                          <Text style={[shellStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                            {snap.fileCount} 个文件 · :{snap.port} · {snap.createdAt}
                          </Text>
                        </View>
                      </View>
                      <Pressable
                        testID={`pcc-diag-restore-${snap.snapshotId}`}
                        accessibilityRole="button"
                        disabled={isBusy}
                        onPress={() => {
                          void onRestoreSnapshot(snap); // 执行一键还原
                        }}
                        style={({ pressed }) => [
                          drawerStyles.softBtn,
                          {
                            borderColor: derived.borderStrong,
                            backgroundColor: derived.surfaceCard,
                            opacity: isBusy ? 0.5 : pressed ? 0.8 : 1,
                          },
                        ]}
                      >
                        <Icon name="RotateCcw" size={13} color={theme.colors.foreground} />
                        <Text style={[drawerStyles.btnLabel, { color: theme.colors.foreground }]}>
                          {busyAction === snap.snapshotId ? "还原中..." : "还原"}
                        </Text>
                      </Pressable>
                    </View>
                  ))}

                  {snapshotPage.canToggleExpand && (
                    <Pressable
                      testID="pcc-diag-snapshots-toggle-btn"
                      accessibilityRole="button"
                      onPress={() => setSnapshotsExpanded((prev) => !prev)}
                      style={({ pressed }) => [
                        drawerStyles.expandBtn,
                        {
                          borderColor: derived.borderSubtle,
                          backgroundColor: theme.colors.surface2,
                          opacity: pressed ? 0.8 : 1,
                        },
                      ]}
                    >
                      <Icon
                        name={snapshotsExpanded ? "ChevronUp" : "ChevronDown"}
                        size={14}
                        color={theme.colors.accent}
                      />
                      <Text style={[drawerStyles.btnLabel, { color: theme.colors.accent }]}>
                        {snapshotsExpanded
                          ? `收起至最近 ${DIAGNOSTICS_SNAPSHOT_DEFAULT_LIMIT} 条`
                          : `展开全部 (${snapshotPage.totalMatched})`}
                      </Text>
                    </Pressable>
                  )}
                </View>
              )}
            </View>

            {/* 4. 安全边界说明 */}
            <Text style={[shellStyles.captionText, { color: theme.colors.foregroundMuted }]}>
              安全说明：所有外部导入来源均按只读方式扫描，绝不改写源工具配置；API Key 与敏感凭据隔离保存于 0600 权限 SecretsVault，新导入 MCP 上游默认保持禁用态。
            </Text>
          </ScrollView>

          {/* 固定底部操作栏 */}
          <View style={[drawerStyles.footerBar, { borderTopColor: derived.borderSubtle }]}>
            <Text style={[shellStyles.captionText, { color: theme.colors.foregroundMuted }]}>
              本地诊断视图 · 只读概览与显式操作
            </Text>
            <Pressable
              testID="pcc-diagnostics-close-btn"
              accessibilityRole="button"
              onPress={onClose}
              style={({ pressed }) => [
                drawerStyles.secondaryBtn,
                {
                  borderColor: derived.borderStrong,
                  backgroundColor: derived.surfaceCard,
                  opacity: pressed ? 0.8 : 1,
                },
              ]}
            >
              <Text style={[drawerStyles.btnLabel, { color: theme.colors.foreground }]}>关闭</Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
