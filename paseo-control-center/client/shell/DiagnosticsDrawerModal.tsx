import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入状态、引用、记忆化与重置副作用钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入 React Native 基础布局组件（消除嵌套 ScrollView 双滚）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题色板类型
import { useRpc } from "@getpaseo/plugin/client"; // 引入 Paseo 强类型 RPC 钩子加载轻量网关流水
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui"; // 引入宿主统一 Modal、ScrollView 与 Lucide 图标
import { type GatewayEventView, providersGatewayEventsRpc } from "../../shared/rpc"; // 引入轻量内存态网关流水 RPC 与条目类型
import type { RuntimeStatusView, SnapshotSummary, TargetInspection } from "../../shared/types"; // 引入运行态、快照与探测类型
import {
  DIAGNOSTICS_GATEWAY_EVENTS_DEFAULT_LIMIT,
  DIAGNOSTICS_GATEWAY_EVENTS_FETCH_LIMIT,
  DIAGNOSTICS_SNAPSHOT_DEFAULT_LIMIT,
  classifyGatewayEventsError,
  extractSnapshotTargetOptions,
  filterAndPaginateSnapshots,
  formatGatewayErrorCodeLabel,
  formatGatewayEventTime,
  formatGatewayLatencySummary,
  formatGatewayProtocolPair,
  formatGatewayRedactionBadge,
  formatGatewayStrategyLabel,
  getGatewayHttpStatusMeta,
  paginateGatewayEvents,
  type GatewayEventsLoadErrorInfo,
} from "./diagnostics-helpers"; // 引入诊断快照分页与轻量网关流水中文格式化/降级纯函数
import { CopyableBadge, EmptyState, LoadingSkeleton, StatusPill } from "./primitives"; // 引入 T01 公共无重描边原语
import { shellStyles } from "./styles"; // 引入公共壳层样式
import { derivePccTheme } from "./theme-derive"; // 引入亮/暗柔和派生色引擎
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING, getTargetStatusMeta } from "./tokens"; // 引入共享设计 Token 与中文状态映射

// 改动原因：T04 + P2-B 升级 DiagnosticsDrawerModal：新增极轻量「网关近况（路由 / Failover / 脱敏流水）」分区（最近 100 条、仅排障不做账本统计、老服务端缺接口优雅降级），同时完整保留单滚布局与全部既有安全守卫；影响范围：client/shell/DiagnosticsDrawerModal.tsx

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
  eventList: {
    gap: PCC_SPACING.sm,
  },
  eventRow: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: 10,
    gap: 5,
  },
  eventHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 6,
  },
  eventHeaderLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  eventTimeText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  eventPrimaryText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  eventMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  noticeBanner: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: 10,
    gap: 4,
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
  const fetchGatewayEvents = useRpc(providersGatewayEventsRpc); // 只读拉取最近 100 条轻量网关排障流水
  const [snapshotTargetFilter, setSnapshotTargetFilter] = useState<string>("all"); // 快照目标筛选态
  const [snapshotsExpanded, setSnapshotsExpanded] = useState(false); // 是否展开 12 条以上的全部快照
  const [gatewayEvents, setGatewayEvents] = useState<GatewayEventView[]>([]); // 最近轻量网关事件列表
  const [gatewayEventsCapacity, setGatewayEventsCapacity] = useState<number>(DIAGNOSTICS_GATEWAY_EVENTS_FETCH_LIMIT);
  const [gatewayEventsLoading, setGatewayEventsLoading] = useState(false); // 网关事件加载态
  const [gatewayEventsError, setGatewayEventsError] = useState<GatewayEventsLoadErrorInfo | null>(null); // 加载错误或老服务端降级状态
  const [gatewayEventsExpanded, setGatewayEventsExpanded] = useState(false); // 网关流水展开/折叠态
  const eventsSeqRef = useRef(0); // 单调请求序号，避免关闭/重开抽屉后旧回包覆盖
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      eventsSeqRef.current += 1;
    };
  }, []);

  const loadGatewayEvents = useCallback(async () => { // 拉取最近 100 条轻量网关排障流水（老服务端缺接口优雅降级）
    const seq = ++eventsSeqRef.current;
    setGatewayEventsLoading(true);
    setGatewayEventsError(null);
    try {
      const res = await fetchGatewayEvents({ limit: DIAGNOSTICS_GATEWAY_EVENTS_FETCH_LIMIT });
      if (!mountedRef.current || seq !== eventsSeqRef.current) return;
      setGatewayEvents(res.events);
      setGatewayEventsCapacity(res.capacity);
    } catch (err) {
      if (!mountedRef.current || seq !== eventsSeqRef.current) return;
      setGatewayEvents([]);
      setGatewayEventsError(classifyGatewayEventsError(err));
    } finally {
      if (mountedRef.current && seq === eventsSeqRef.current) {
        setGatewayEventsLoading(false);
      }
    }
  }, [fetchGatewayEvents]);

  useEffect(() => { // 抽屉重新打开时重置筛选与折叠态并自动拉取一次轻量网关近况
    if (!open) {
      eventsSeqRef.current += 1; // 关闭时作废在途请求
      return;
    }
    setSnapshotTargetFilter("all");
    setSnapshotsExpanded(false);
    setGatewayEventsExpanded(false);
    void loadGatewayEvents();
  }, [open, loadGatewayEvents]);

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
  const gatewayEventsPage = useMemo(
    () =>
      paginateGatewayEvents(gatewayEvents, gatewayEventsExpanded, DIAGNOSTICS_GATEWAY_EVENTS_DEFAULT_LIMIT),
    [gatewayEvents, gatewayEventsExpanded],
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

            {/* 2. 网关近况（路由 / Failover / 脱敏轻量排障流水，不做账本统计） */}
            <View
              testID="pcc-diag-gateway-events-section"
              style={[
                drawerStyles.card,
                { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
              ]}
            >
              <View style={shellStyles.targetRowHeader}>
                <View style={drawerStyles.eventHeaderLeft}>
                  <Text style={[drawerStyles.cardTitle, { color: theme.colors.foreground }]}>
                    网关近况（路由 / Failover / 脱敏流水）
                  </Text>
                  <StatusPill
                    theme={theme}
                    label={`最近 ${gatewayEvents.length}/${gatewayEventsCapacity} 条`}
                    tone="muted"
                    showDot={false}
                  />
                </View>
                <Pressable
                  testID="pcc-diag-gateway-events-refresh-btn"
                  accessibilityRole="button"
                  disabled={gatewayEventsLoading}
                  onPress={() => {
                    void loadGatewayEvents();
                  }}
                  style={({ pressed }) => [
                    drawerStyles.softBtn,
                    {
                      borderColor: derived.borderStrong,
                      backgroundColor: theme.colors.surface2,
                      opacity: gatewayEventsLoading ? 0.5 : pressed ? 0.8 : 1,
                    },
                  ]}
                >
                  <Icon name="RefreshCw" size={13} color={theme.colors.foreground} />
                  <Text style={[drawerStyles.btnLabel, { color: theme.colors.foreground }]}>
                    {gatewayEventsLoading ? "刷新中..." : "刷新流水"}
                  </Text>
                </Pressable>
              </View>

              <Text style={[shellStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                仅展示内存态最近 {gatewayEventsCapacity} 条轻量路由排障摘要（不含正文、明文凭据或 Token/费用账本统计）。
              </Text>

              {gatewayEventsLoading && gatewayEvents.length === 0 ? (
                <LoadingSkeleton theme={theme} lines={3} />
              ) : gatewayEventsError ? (
                <View
                  testID="pcc-diag-gateway-events-error"
                  style={[
                    drawerStyles.noticeBanner,
                    {
                      borderColor: derived.borderSubtle,
                      backgroundColor: gatewayEventsError.unsupported ? derived.tintMuted : derived.tintWarning,
                    },
                  ]}
                >
                  <Text
                    style={[
                      shellStyles.captionText,
                      {
                        color: gatewayEventsError.unsupported
                          ? theme.colors.foregroundMuted
                          : theme.colors.statusWarning,
                      },
                    ]}
                  >
                    {gatewayEventsError.message}
                  </Text>
                </View>
              ) : gatewayEvents.length === 0 ? (
                <EmptyState
                  testID="pcc-diag-gateway-events-empty"
                  theme={theme}
                  icon="Activity"
                  title="暂无网关请求流水"
                  description="通过本地数据面转发模型请求后，将在此展示路由命中、Failover 尝试与出站脱敏排障摘要。"
                />
              ) : (
                <View style={drawerStyles.eventList}>
                  {gatewayEventsPage.visibleEvents.map((ev) => {
                    const httpMeta = getGatewayHttpStatusMeta(ev.statusCode);
                    const strategyLabel = formatGatewayStrategyLabel(ev.strategy);
                    const redactionMeta = formatGatewayRedactionBadge(ev.redactionAction, ev.redactionHits);
                    const errorLabel = formatGatewayErrorCodeLabel(ev.errorCode);
                    const protocolPair = formatGatewayProtocolPair(ev.inboundProtocol, ev.outboundProtocol);
                    const latencySummary = formatGatewayLatencySummary(ev.durationMs, ev.ttftMs);

                    return (
                      <View
                        key={ev.id}
                        testID={`pcc-diag-gateway-event-${ev.id}`}
                        style={[
                          drawerStyles.eventRow,
                          { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface0 },
                        ]}
                      >
                        <View style={drawerStyles.eventHeaderRow}>
                          <View style={drawerStyles.eventHeaderLeft}>
                            <Text style={[drawerStyles.eventTimeText, { color: theme.colors.foregroundMuted }]}>
                              {formatGatewayEventTime(ev.timestamp)}
                            </Text>
                            <Text style={[drawerStyles.eventPrimaryText, { color: theme.colors.foreground }]}>
                              {ev.model || "(未指定模型)"}
                            </Text>
                            <StatusPill theme={theme} label={protocolPair} tone="muted" showDot={false} />
                          </View>
                          <StatusPill theme={theme} label={httpMeta.label} tone={httpMeta.tone} />
                        </View>

                        <View style={drawerStyles.eventMetaRow}>
                          {ev.groupId ? (
                            <Text style={[shellStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                              路由组 {ev.groupId}
                            </Text>
                          ) : null}
                          {ev.accountId ? (
                            <Text style={[shellStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                              命中账号 {ev.accountId}
                            </Text>
                          ) : null}
                          {strategyLabel ? (
                            <StatusPill theme={theme} label={`策略：${strategyLabel}`} tone="accent" showDot={false} />
                          ) : null}
                          <Text style={[shellStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                            尝试 {ev.attempts} 次{ev.failoverCount > 0 ? ` · Failover ${ev.failoverCount} 次` : ""}
                          </Text>
                          <Text style={[shellStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                            {latencySummary}
                          </Text>
                          {redactionMeta ? (
                            <StatusPill theme={theme} label={redactionMeta.label} tone={redactionMeta.tone} />
                          ) : null}
                        </View>

                        {errorLabel ? (
                          <Text style={[shellStyles.captionText, { color: theme.colors.statusDanger }]}>
                            错误：{errorLabel}
                          </Text>
                        ) : null}
                      </View>
                    );
                  })}

                  {gatewayEventsPage.canToggleExpand && (
                    <Pressable
                      testID="pcc-diag-gateway-events-toggle-btn"
                      accessibilityRole="button"
                      onPress={() => setGatewayEventsExpanded((prev) => !prev)}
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
                        name={gatewayEventsExpanded ? "ChevronUp" : "ChevronDown"}
                        size={14}
                        color={theme.colors.accent}
                      />
                      <Text style={[drawerStyles.btnLabel, { color: theme.colors.accent }]}>
                        {gatewayEventsExpanded
                          ? `收起至最近 ${DIAGNOSTICS_GATEWAY_EVENTS_DEFAULT_LIMIT} 条`
                          : `展开全部 (${gatewayEventsPage.totalCount})`}
                      </Text>
                    </Pressable>
                  )}
                </View>
              )}
            </View>

            {/* 3. Magpie 退场与接管概览 */}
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
                          {snap.targetId}{snap.targetId === "hermes" ? " · " + (snap.profile ?? "default") : ""} ·{" "}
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
