import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、引用与记忆化钩子
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native"; // 引入 React Native 核心布局与视口尺寸钩子
import { useRpc } from "@getpaseo/plugin/client"; // 引入 Paseo 强类型 RPC 钩子
import { Icon } from "@getpaseo/plugin/client/ui"; // 引入宿主 Lucide 图标组件
import {
  cliDetectBinariesRpc,
  cliScanRpc,
  cliSnapshotsRpc,
  mcpListRpc,
  providersListRpc,
  type CliBinaryStatus,
} from "../../../shared/rpc"; // 引入只读扫描、本机二进制探测、快照查询、上游模型与 MCP 列表 RPC
import type {
  ClientTabProps,
  ManagedTargetId,
  SnapshotSummary,
  TakeoverDimension,
  TargetInspection,
} from "../../../shared/types"; // 引入共享领域类型
import { applyPendingDraft, clearSubmittedDraft, type PendingDraft, type SubmittedDraft } from "../../shell/takeover-preview-state";
import { ConfirmModal } from "../../shell/ConfirmModal"; // 引入全站统一安全二次确认弹窗（内嵌历史快照选择器）
import {
  CopyableBadge,
  EmptyState,
  IconActionButton,
  LoadingSkeleton,
  ProgressBar,
  SegmentedControl,
  StatusPill,
} from "../../shell/primitives"; // 引入 T01 公共无重描边 UI 原语与一键复制徽标
import {
  formatShortTxId,
  isRestoreBlockedByTxReconcile,
  type TxReconcileState,
} from "../../shell/takeover-tx-reconcile"; // 引入 P3-B2 还原事务对账状态辅助
import { derivePccTheme, getToneTint } from "../../shell/theme-derive"; // 引入 T01 亮/暗派生色引擎
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  isCompactViewport,
} from "../../shell/tokens"; // 引入全局设计 Token 与响应式断点
import { GenericAgentModal } from "./GenericAgentModal"; // 引入 B2b 通用 Agent 脱敏接入配置生成器弹窗
import { TakeoverDetailPanel } from "./TakeoverDetailPanel"; // 引入右侧主从详情编辑面板
import { TakeoverModelPickerModal } from "./TakeoverModelPickerModal"; // 引入真实目录模型搜索与选择弹窗
import {
  TAKEOVER_FILTER_OPTIONS,
  classifyTakeoverBinaryState,
  filterTakeoverTargets,
  formatSnapshotKindLabel,
  formatTakeoverDisplayPath,
  listRestorableSnapshotsForTarget,
  pickDefaultRestoreSnapshot,
  selectTakeoverProfile,
  summarizeTakeoverHealth,
  type TakeoverFilterKey,
  type TakeoverSuccessNotice,
} from "./takeover-helpers"; // 引入工具接管纯函数进度统计、本机探测分类、历史快照选择与筛选助手
import {
  buildTakeoverModelCatalog,
  buildTakeoverSettingsPatch,
  computeTakeoverDraftChanges,
  extractCommittedDraft,
  filterAuthorizedMcpIds,
  getDraftScopeKey,
  getTakeoverToolSpec,
  listHermesProfileNames,
  reconcileEffortOnModelPick,
  resolveDefaultPreviewDimensions,
  resolveHermesEligibleMcpServers,
  resolveRealTakeoverStatusBadge,
  sortTakeoverTargets,
  type ExtendedTargetInspection,
  type McpEndpointView,
  type McpServerView,
  type RoutingGroupView,
  type TakeoverDraft,
  type TakeoverModelOption,
  type TakeoverSettings,
  type UpstreamAccountView,
} from "./takeover-settings"; // 引入主从配置、草稿隔离、Hermes MCP 显式授权与增量提交助手

// 改动原因：按已确认高保真主从双栏重构工具接管页（接入真实 providers.list 与 mcp.list、支持 6+1 工具模型/角色/档位交集/协议/AGY 独立启动/Hermes Profile 与 MCP 独立应用，完整保留 Paseo、通用接入、维度预览、快照恢复、390px 响应式与零静态 hex）；影响范围：client/tabs/takeover/

export interface TakeoverPreviewRequestOptions { // 触发接管预览时可选携带维度与显式增量 settings
  readonly dimensions?: TakeoverDimension[];
  readonly settings?: TakeoverSettings;
  readonly draftScopeKey?: string;
  readonly reviewedDraft?: PendingDraft;
}

export interface TakeoverTabProps extends ClientTabProps { // 支持由壳层注入共享扫描状态，亦支持独立挂载时自拉取
  readonly targets?: readonly TargetInspection[]; // 壳层共享的受管目标探测列表
  readonly snapshots?: readonly SnapshotSummary[]; // 壳层共享的快照清单
  readonly binaryStatuses?: Readonly<Partial<Record<ManagedTargetId, CliBinaryStatus>>>; // 壳层共享的本机 CLI 二进制只读探测结果
  readonly takeoverSuccessBanner?: TakeoverSuccessNotice | null; // 最近一次接管成功后的第 3 步生效验证指引
  readonly onDismissTakeoverSuccess?: () => void; // 关闭第 3 步生效验证指引横幅
  readonly restoreBanner?: string | null; // 最近一次还原结果提示横幅
  readonly restoreTxReconcile?: TxReconcileState | null; // P3-B2：还原超时/未知态对账状态
  readonly onReconcileRestoreTx?: (txId: string) => void; // P3-B2：手动查询还原交易终态回调
  readonly onDismissRestoreBanner?: () => void; // P3-B2：关闭还原提示横幅并清除旧对账状态
  readonly committedDraftSignal?: SubmittedDraft | null; // 接管提交成功后清除对应作用域草稿的信号
  readonly loading?: boolean; // 可选外部加载态
  readonly onPreviewTakeover?: (target: TargetInspection, options?: TakeoverPreviewRequestOptions) => void; // 打开接管预览弹窗回调
  readonly onRestoreTarget?: (target: TargetInspection, snapshot: SnapshotSummary, draft?: PendingDraft) => Promise<boolean>; // 执行确认后的历史快照还原回调
}

export function TakeoverTab({ // 工具接管专页主组件（主从双栏 + 真实数据驱动）
  theme,
  layout,
  runtimeStatus,
  onRefreshRuntime,
  registerRefresh,
  targets: providedTargets,
  snapshots: providedSnapshots,
  binaryStatuses: providedBinaryStatuses,
  takeoverSuccessBanner = null,
  onDismissTakeoverSuccess,
  restoreBanner = null,
  restoreTxReconcile = null,
  onReconcileRestoreTx,
  onDismissRestoreBanner,
  committedDraftSignal = null,
  loading: providedLoading = false,
  onPreviewTakeover,
  onRestoreTarget,
}: TakeoverTabProps) {
  const { width: windowWidth } = useWindowDimensions(); // 监听当前窗口宽度
  const compact = isCompactViewport(layout, windowWidth) || windowWidth < 760; // 双栏阈值对齐原型 760px 与宿主 layout.compact
  const derived = useMemo(() => derivePccTheme(theme), [theme]); // 派生亮/暗柔和色板（零静态 hex）

  const scanCliTargets = useRpc(cliScanRpc); // 独立挂载兜底扫描 RPC
  const fetchSnapshots = useRpc(cliSnapshotsRpc); // 独立挂载兜底快照 RPC
  const detectCliBinaries = useRpc(cliDetectBinariesRpc); // 非阻塞只读本机 CLI 二进制探测 RPC
  const fetchProvidersList = useRpc(providersListRpc); // 真实读取已启用上游账号与路由组目录
  const fetchMcpList = useRpc(mcpListRpc); // 真实读取 MCP 上游服务供 Hermes 按服务选择

  const [localTargets, setLocalTargets] = useState<TargetInspection[]>([]); // 独立挂载本地探测缓存
  const [localSnapshots, setLocalSnapshots] = useState<SnapshotSummary[]>([]); // 独立挂载本地快照缓存
  const [localBinaryStatuses, setLocalBinaryStatuses] = useState<Partial<Record<ManagedTargetId, CliBinaryStatus>>>({}); // 本地二进制探测缓存
  const [localLoading, setLocalLoading] = useState(false); // 独立挂载首屏加载态
  const [accounts, setAccounts] = useState<UpstreamAccountView[]>([]); // 真实上游账号列表
  const [groups, setGroups] = useState<RoutingGroupView[]>([]); // 真实路由组列表
  const [mcpServers, setMcpServers] = useState<McpServerView[]>([]); // 真实 MCP 服务列表
  const [mcpEndpoints, setMcpEndpoints] = useState<McpEndpointView[]>([]); // 真实 MCP 端点授权策略（供 Hermes 过滤）

  const [filterKey, setFilterKey] = useState<TakeoverFilterKey>("all"); // 顶部状态筛选胶囊选中态
  const [selectedTargetId, setSelectedTargetId] = useState<string | null>(null); // 左侧主列表选中目标
  const [mobileView, setMobileView] = useState<"list" | "detail">("list"); // 390px 窄屏主从切换态
  const [activeHermesProfile, setActiveHermesProfile] = useState<string>("default"); // Hermes 当前激活 Profile
  const [draftsByScope, setDraftsByScope] = useState<Record<string, PendingDraft>>({}); // 按 toolId / hermes:<profile> 严格隔离草稿
  const [modelPickerState, setModelPickerState] = useState<{
    open: boolean;
    roleKey: string | null;
  }>({ open: false, roleKey: null });
  const [genericAgentOpen, setGenericAgentOpen] = useState(false); // B2b 接入其他 Agent 弹窗开关

  // P3 强制安全还原确认弹窗与历史快照选择器状态
  const [restoreTargetModal, setRestoreTargetModal] = useState<TargetInspection | null>(null);
  const [selectedRestoreSnapshotId, setSelectedRestoreSnapshotId] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [restoreConfirmError, setRestoreConfirmError] = useState<string | null>(null);
  const prevRestoreOpenRef = useRef(false);
  const detectSeqRef = useRef(0);
  const catalogSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      detectSeqRef.current += 1;
      catalogSeqRef.current += 1;
    };
  }, []);

  const isControlledByShell = providedTargets !== undefined; // 区分由 ControlCenterScreen 共享驱动还是独立挂载
  const rawTargets = isControlledByShell ? providedTargets : localTargets;
  const targets = useMemo(
    () => sortTakeoverTargets(rawTargets).map((target) => selectTakeoverProfile(target, activeHermesProfile)),
    [activeHermesProfile, rawTargets],
  );
  const snapshots = providedSnapshots ?? localSnapshots;
  const binaryStatuses = providedBinaryStatuses ?? localBinaryStatuses;
  const isLoading = providedLoading || (!isControlledByShell && localLoading);

  const loadCatalogAndMcpNonBlocking = useCallback(() => { // 并行只读加载真实模型目录与 MCP 列表（失败静默不阻断配置查看）
    const reqSeq = ++catalogSeqRef.current;
    void Promise.allSettled([fetchProvidersList({}), fetchMcpList({})]).then(([provRes, mcpRes]) => {
      if (!mountedRef.current || catalogSeqRef.current !== reqSeq) return;
      if (provRes.status === "fulfilled" && provRes.value.ok) {
        setAccounts(provRes.value.accounts);
        setGroups(provRes.value.groups);
      }
      if (mcpRes.status === "fulfilled" && mcpRes.value.ok) {
        setMcpServers(mcpRes.value.servers);
        setMcpEndpoints(mcpRes.value.endpoints);
      }
    });
  }, [fetchMcpList, fetchProvidersList]);

  const runBinaryDetectionNonBlocking = useCallback(() => { // 非阻塞拉取本机 CLI 二进制探测状态
    if (providedBinaryStatuses !== undefined) return;
    const reqSeq = ++detectSeqRef.current;
    void detectCliBinaries({})
      .then((res) => {
        if (!mountedRef.current || detectSeqRef.current !== reqSeq) return;
        setLocalBinaryStatuses(res.binaries as Partial<Record<ManagedTargetId, CliBinaryStatus>>);
      })
      .catch(() => {
        // 探测失败不阻塞配置扫描展示
      });
  }, [detectCliBinaries, providedBinaryStatuses]);

  const refreshStandalone = useCallback(async () => { // 独立挂载或点击「重新扫描」时刷新全部只读视图（保留未保存草稿）
    loadCatalogAndMcpNonBlocking();
    if (isControlledByShell) {
      onRefreshRuntime();
      runBinaryDetectionNonBlocking();
      return;
    }
    setLocalLoading(true);
    runBinaryDetectionNonBlocking();
    try {
      const [scanRes, snapRes] = await Promise.all([scanCliTargets({}), fetchSnapshots({})]);
      if (mountedRef.current) {
        setLocalTargets(scanRes.targets);
        setLocalSnapshots(snapRes.snapshots);
      }
    } finally {
      if (mountedRef.current) {
        setLocalLoading(false);
      }
    }
  }, [
    fetchSnapshots,
    isControlledByShell,
    loadCatalogAndMcpNonBlocking,
    onRefreshRuntime,
    runBinaryDetectionNonBlocking,
    scanCliTargets,
  ]);

  useEffect(() => { // 首屏加载真实模型目录与 MCP 列表；独立挂载时拉取扫描
    loadCatalogAndMcpNonBlocking();
    if (!isControlledByShell) {
      void refreshStandalone();
    } else if (providedBinaryStatuses === undefined) {
      runBinaryDetectionNonBlocking();
    }
  }, [isControlledByShell, loadCatalogAndMcpNonBlocking, providedBinaryStatuses, refreshStandalone, runBinaryDetectionNonBlocking]);

  useEffect(() => { // 注册到壳层统一刷新按钮（同时刷新模型目录与 MCP 列表）
    if (!registerRefresh) return;
    return registerRefresh(() => {
      loadCatalogAndMcpNonBlocking();
      if (!isControlledByShell) {
        return refreshStandalone();
      }
    });
  }, [isControlledByShell, loadCatalogAndMcpNonBlocking, refreshStandalone, registerRefresh]);

  useEffect(() => {
    if (!committedDraftSignal) return;
    const { draftScopeKey, reviewedDraft, selectedDimensions } = committedDraftSignal;
    if (!draftScopeKey) return;
    setDraftsByScope((prev) => clearSubmittedDraft(prev, draftScopeKey, reviewedDraft, selectedDimensions));
  }, [committedDraftSignal]);

  // 校正当前选中目标与 Hermes Profile 合法性
  const health = useMemo(() => summarizeTakeoverHealth(targets), [targets]);
  const visibleTargets = useMemo(() => filterTakeoverTargets(targets, filterKey), [filterKey, targets]);

  useEffect(() => {
    if (targets.length === 0) return;
    if (!selectedTargetId || !targets.some((t) => t.targetId === selectedTargetId)) {
      setSelectedTargetId(targets[0]!.targetId);
    }
  }, [selectedTargetId, targets]);

  const hermesTarget = useMemo(
    () => (targets as readonly ExtendedTargetInspection[]).find((t) => t.targetId === "hermes") ?? null,
    [targets],
  );
  useEffect(() => {
    if (!hermesTarget) return;
    const names = listHermesProfileNames(hermesTarget);
    if (!names.includes(activeHermesProfile)) {
      setActiveHermesProfile(names[0] ?? "default");
    }
  }, [activeHermesProfile, hermesTarget]);

  const modelCatalog = useMemo(() => buildTakeoverModelCatalog(accounts, groups), [accounts, groups]);
  const hermesMcpEligibility = useMemo(
    () => resolveHermesEligibleMcpServers(mcpServers, mcpEndpoints),
    [mcpEndpoints, mcpServers],
  );

  // 开窗时固定配置档和快照。刷新后快照消失或切档时禁止替换为另一个默认项。
  const restoreProfile = restoreTargetModal?.settings?.profile;
  useEffect(() => {
    if (restoreTargetModal && !prevRestoreOpenRef.current) {
      const initial = pickDefaultRestoreSnapshot(snapshots, restoreTargetModal.targetId, restoreProfile);
      setSelectedRestoreSnapshotId(initial?.snapshotId ?? null);
      setRestoreConfirmError(null);
    }
    prevRestoreOpenRef.current = restoreTargetModal !== null;
  }, [restoreProfile, restoreTargetModal, snapshots]);

  const restoreCandidates = useMemo(() => {
    if (!restoreTargetModal) return [];
    if (restoreTargetModal.targetId === "hermes" && restoreProfile !== activeHermesProfile) return [];
    return listRestorableSnapshotsForTarget(snapshots, restoreTargetModal.targetId, restoreProfile);
  }, [activeHermesProfile, restoreProfile, restoreTargetModal, snapshots]);
  const selectedRestoreSnapshot = restoreCandidates.find((snap) => snap.snapshotId === selectedRestoreSnapshotId);

  const restoreModalBlockedByReconcile = Boolean(
    restoreTargetModal && isRestoreBlockedByTxReconcile(restoreTxReconcile, restoreTargetModal.targetId),
  );

  const handleConfirmRestore = useCallback(async () => { // 二次确认后携带所选历史 snapshotId 触发还原
    if (!restoreTargetModal || !selectedRestoreSnapshot || restoring || restoreModalBlockedByReconcile) return;
    setRestoring(true);
    setRestoreConfirmError(null);
    try {
      const draftScopeKey = getDraftScopeKey(restoreTargetModal.targetId, restoreProfile);
      const completed = await onRestoreTarget?.(restoreTargetModal, selectedRestoreSnapshot, draftsByScope[draftScopeKey]);
      if (!mountedRef.current) return;
      if (completed) setRestoreTargetModal(null);
      else setRestoreConfirmError("还原未确认成功，草稿已保留。请查看还原提示或查询交易终态。");
    } catch (err) {
      if (mountedRef.current) {
        setRestoreConfirmError(err instanceof Error ? err.message : "执行历史快照还原失败");
      }
    } finally {
      if (mountedRef.current) {
        setRestoring(false);
      }
    }
  }, [draftsByScope, onRestoreTarget, restoreProfile, restoreModalBlockedByReconcile, restoreTargetModal, restoring, selectedRestoreSnapshot]);

  const selectedTarget = useMemo(() => {
    const matched = visibleTargets.find((t) => t.targetId === selectedTargetId);
    return (matched ?? visibleTargets[0] ?? targets[0] ?? null) as (TargetInspection & ExtendedTargetInspection) | null;
  }, [selectedTargetId, targets, visibleTargets]);

  const getCommittedAndDraftForTarget = useCallback(
    (target: ExtendedTargetInspection) => {
      const profile = target.targetId === "hermes" ? activeHermesProfile : undefined;
      const scopeKey = getDraftScopeKey(target.targetId, profile);
      const committed = extractCommittedDraft(target, profile);
      const draft = applyPendingDraft(committed, draftsByScope[scopeKey]);
      const changes = computeTakeoverDraftChanges(target.targetId, committed, draft);
      return { scopeKey, profile, committed, draft, changes };
    },
    [activeHermesProfile, draftsByScope],
  );

  const updateSelectedDraft = useCallback(
    (updater: (prev: TakeoverDraft, committed: TakeoverDraft) => TakeoverDraft, dimension: TakeoverDimension = "providers") => {
      if (!selectedTarget) return;
      const profile = selectedTarget.targetId === "hermes" ? activeHermesProfile : undefined;
      const scopeKey = getDraftScopeKey(selectedTarget.targetId, profile);
      const committed = extractCommittedDraft(selectedTarget, profile);
      setDraftsByScope((prev) => {
        const draft = updater(applyPendingDraft(committed, prev[scopeKey]), committed);
        const edits = { ...prev[scopeKey] };
        const changed = computeTakeoverDraftChanges(selectedTarget.targetId, committed, draft);
        if (changed.some((change) => change.dimension === dimension)) edits[dimension] = draft;
        else delete edits[dimension];
        return { ...prev, [scopeKey]: edits };
      });
    },
    [activeHermesProfile, selectedTarget],
  );

  const handleDiscardSelectedDraft = useCallback(() => {
    if (!selectedTarget) return;
    const profile = selectedTarget.targetId === "hermes" ? activeHermesProfile : undefined;
    const scopeKey = getDraftScopeKey(selectedTarget.targetId, profile);
    setDraftsByScope((prev) => {
      if (!(scopeKey in prev)) return prev;
      const next = { ...prev };
      delete next[scopeKey];
      return next;
    });
  }, [activeHermesProfile, selectedTarget]);

  const handleTriggerPreview = useCallback(
    (target: TargetInspection & ExtendedTargetInspection, overrideDimensions?: TakeoverDimension[]) => {
      const { scopeKey, profile, committed, draft, changes } = getCommittedAndDraftForTarget(target);
      const dimensions = resolveDefaultPreviewDimensions(target, changes, overrideDimensions);
      const settings = buildTakeoverSettingsPatch(
        target.targetId,
        committed,
        draft,
        target.applicableDimensions, // 保留完整改动，交给预览状态机按最终勾选裁剪
        profile,
        target.targetId === "hermes" ? hermesMcpEligibility.eligibleIdSet : undefined,
      );
      onPreviewTakeover?.(target, { dimensions, settings, draftScopeKey: scopeKey, reviewedDraft: draftsByScope[scopeKey] });
    },
    [draftsByScope, getCommittedAndDraftForTarget, hermesMcpEligibility.eligibleIdSet, onPreviewTakeover],
  );

  const handlePickModelOption = useCallback(
    (option: TakeoverModelOption) => {
      if (!selectedTarget) return;
      const roleKey = modelPickerState.roleKey;
      if (selectedTarget.targetId === "agy" && !roleKey && option.agyTarget?.routable === false) {
        return; // 原生 AGY 实际请求型号不可路由时禁止写入草稿
      }
      if (roleKey) {
        const roleSpec = getTakeoverToolSpec(selectedTarget.targetId).roles.find((r) => r.key === roleKey);
        if (!roleSpec?.nativeSupported) {
          setModelPickerState({ open: false, roleKey: null });
          return; // 无原生支持的角色槽位严禁写入草稿
        }
      }
      updateSelectedDraft((prev, committed) => {
        if (roleKey) {
          const roleSpec = getTakeoverToolSpec(selectedTarget.targetId).roles.find((r) => r.key === roleKey);
          const prevRole = prev.roles[roleKey];
          const committedRole = committed.roles[roleKey];
          const nextEffort = roleSpec?.supportsEffort
            ? reconcileEffortOnModelPick(
                selectedTarget.targetId,
                option,
                prevRole?.effort,
                committedRole?.effort,
                committedRole?.model,
              )
            : committedRole?.effort;
          return {
            ...prev,
            roles: {
              ...prev.roles,
              [roleKey]: {
                model: option.id,
                effort: nextEffort,
              },
            },
          };
        }
        const nextPrimaryEffort = reconcileEffortOnModelPick(
          selectedTarget.targetId,
          option,
          prev.primaryEffort,
          committed.primaryEffort,
          committed.primaryModel,
        );
        return {
          ...prev,
          primaryModel: option.id,
          primaryEffort: nextPrimaryEffort,
        };
      });
      setModelPickerState({ open: false, roleKey: null });
    },
    [modelPickerState.roleKey, selectedTarget, updateSelectedDraft],
  );

  const dirtyToolCount = useMemo(() => {
    let count = 0;
    for (const target of targets as readonly ExtendedTargetInspection[]) {
      const { changes } = getCommittedAndDraftForTarget(target);
      if (changes.length > 0) count += 1;
    }
    return count;
  }, [getCommittedAndDraftForTarget, targets]);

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

  // 渲染详情头操作按钮（完整保留 pcc-preview-btn-${target.targetId} 与 pcc-restore-btn-${target.targetId} 契约）
  const renderDetailHeaderActions = (target: TargetInspection & ExtendedTargetInspection) => {
    const { changes } = getCommittedAndDraftForTarget(target);
    const defaultSnapshot = pickDefaultRestoreSnapshot(snapshots, target.targetId, target.settings?.profile);
    const restoreBlocked = isRestoreBlockedByTxReconcile(restoreTxReconcile, target.targetId);
    const isTakenOver = target.status === "TakenOver";
    const isDirty = changes.length > 0;

    return (
      <View style={styles.detailHeaderActions}>
        {isDirty && (
          <Pressable
            testID={`pcc-discard-draft-btn-${target.targetId}`}
            accessibilityRole="button"
            onPress={handleDiscardSelectedDraft}
            style={({ pressed }) => [
              styles.secondaryActionBtn,
              {
                borderColor: derived.borderSubtle,
                backgroundColor: derived.tintDanger,
                opacity: pressed ? 0.78 : 1,
              },
            ]}
          >
            <Text style={[styles.actionBtnText, { color: theme.colors.statusDanger }]}>取消改动</Text>
          </Pressable>
        )}

        {defaultSnapshot ? (
          <IconActionButton
            theme={theme}
            icon="RotateCcw"
            label="恢复快照"
            size={13}
            disabled={restoreBlocked}
            title={`选择历史快照还原 ${target.displayName}`}
            accessibilityLabel={`还原 ${target.displayName}`}
            testID={`pcc-restore-btn-${target.targetId}`}
            onPress={() => {
              if (!restoreBlocked) {
                setRestoreTargetModal(target); // P3：强制经 ConfirmModal + 历史快照选择器触发还原，杜绝误点覆写
              }
            }}
          />
        ) : null}

        <Pressable
          testID={`pcc-preview-btn-${target.targetId}`}
          accessibilityRole="button"
          onPress={() => handleTriggerPreview(target)}
          style={({ pressed }) => [
            styles.primaryActionBtn,
            isTakenOver && !isDirty
              ? {
                  backgroundColor: theme.colors.surface2,
                  borderColor: derived.borderStrong,
                  borderWidth: 1,
                  opacity: pressed ? 0.78 : 1,
                }
              : {
                  backgroundColor: theme.colors.accent,
                  borderColor: theme.colors.accent,
                  borderWidth: 1,
                  opacity: pressed ? 0.84 : 1,
                },
          ]}
        >
          <Icon
            name="FileDiff"
            size={13}
            color={isTakenOver && !isDirty ? theme.colors.foreground : theme.colors.accentForeground}
          />
          <Text
            style={[
              styles.actionBtnText,
              {
                color: isTakenOver && !isDirty ? theme.colors.foreground : theme.colors.accentForeground,
              },
            ]}
          >
            {isDirty ? "预览并保存" : isTakenOver ? "查看差异" : "预览接管"}
          </Text>
        </Pressable>
      </View>
    );
  };

  const selectedState = selectedTarget ? getCommittedAndDraftForTarget(selectedTarget) : null;
  const pickerTitle = useMemo(() => {
    if (!selectedTarget) return "选择模型";
    const spec = getTakeoverToolSpec(selectedTarget.targetId);
    if (modelPickerState.roleKey) {
      const roleSpec = spec.roles.find((r) => r.key === modelPickerState.roleKey);
      return `选择 ${roleSpec?.label ?? modelPickerState.roleKey} · ${spec.shortName}`;
    }
    return `选择主模型 · ${spec.shortName}`;
  }, [modelPickerState.roleKey, selectedTarget]);

  const pickerCurrentModelId = useMemo(() => {
    if (!selectedState) return undefined;
    if (modelPickerState.roleKey) {
      return selectedState.draft.roles[modelPickerState.roleKey]?.model;
    }
    return selectedState.draft.primaryModel;
  }, [modelPickerState.roleKey, selectedState]);

  return (
    <View testID="pcc-takeover-tab" style={styles.root}>
      {/* 1. 顶部接管健康总览与工具栏 */}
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
            <Text style={[styles.healthTitle, { color: theme.colors.foreground }]}>工具接管与模型配置</Text>
            <StatusPill
              theme={theme}
              label={`已接管 ${health.takenOverCount}/${health.total || 7}`}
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
            {dirtyToolCount > 0 && (
              <StatusPill
                theme={theme}
                label={`${dirtyToolCount} 项未保存草稿`}
                tone="accent"
                testID="pcc-takeover-dirty-pill"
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
              testID="pcc-takeover-rescan-btn"
              accessibilityRole="button"
              onPress={() => {
                void refreshStandalone();
              }}
              style={({ pressed }) => [
                styles.toolbarBtn,
                {
                  borderColor: derived.borderStrong,
                  backgroundColor: theme.colors.surface2,
                  opacity: pressed ? 0.78 : 1,
                },
              ]}
            >
              <Icon name="RefreshCw" size={13} color={theme.colors.foreground} />
              <Text style={[styles.toolbarBtnText, { color: theme.colors.foreground }]}>重新扫描</Text>
            </Pressable>

            <Pressable
              testID="pcc-generic-agent-btn"
              accessibilityRole="button"
              onPress={() => setGenericAgentOpen(true)}
              style={({ pressed }) => [
                styles.toolbarBtn,
                {
                  borderColor: theme.colors.accent,
                  backgroundColor: theme.colors.surface2,
                  opacity: pressed ? 0.78 : 1,
                },
              ]}
            >
              <Icon name="Plug" size={13} color={theme.colors.accent} />
              <Text style={[styles.toolbarBtnText, { color: theme.colors.accent }]}>通用接入</Text>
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
          切换工具或 Profile 自动保留各自草稿 · 写前强制脱敏预览与快照备份 · 仅提交显式修改字段
        </Text>
      </View>

      {/* 2a. 第 3 步：接管完成与生效验证指引可关闭横幅 */}
      {takeoverSuccessBanner && (takeoverSuccessBanner.targetId !== "hermes" || (takeoverSuccessBanner.profile ?? "default") === activeHermesProfile) && (
        <View
          testID="pcc-takeover-success-banner"
          style={[
            styles.successGuideBanner,
            {
              backgroundColor: derived.tintSuccess,
              borderColor: theme.colors.statusSuccess,
            },
          ]}
        >
          <View style={styles.successGuideHeader}>
            <View style={styles.successGuideTitleRow}>
              <Icon name="CheckCircle2" size={16} color={theme.colors.statusSuccess} />
              <Text style={[styles.successGuideTitle, { color: theme.colors.foreground }]}>
                ③ 接管完成与生效验证指引 · {takeoverSuccessBanner.displayName}{takeoverSuccessBanner.profile ? " · " + takeoverSuccessBanner.profile : ""}
              </Text>
              <StatusPill theme={theme} label="已写入并备份" tone="success" showDot={false} />
            </View>
            <View style={styles.successGuideActions}>
              <Pressable
                testID="pcc-takeover-success-view-diff-btn"
                accessibilityRole="button"
                onPress={() => {
                  const matched = targets.find((t) => t.targetId === takeoverSuccessBanner.targetId);
                  if (matched) handleTriggerPreview(matched as TargetInspection & ExtendedTargetInspection);
                }}
                style={({ pressed }) => [
                  styles.guideChipBtn,
                  {
                    borderColor: derived.borderStrong,
                    backgroundColor: derived.surfaceCard,
                    opacity: pressed ? 0.78 : 1,
                  },
                ]}
              >
                <Text style={[styles.guideChipText, { color: theme.colors.foreground }]}>查看差异</Text>
              </Pressable>
              {onDismissTakeoverSuccess && (
                <Pressable
                  testID="pcc-takeover-success-dismiss-btn"
                  accessibilityRole="button"
                  onPress={onDismissTakeoverSuccess}
                  style={({ pressed }) => [
                    styles.guideChipBtn,
                    {
                      borderColor: derived.borderSubtle,
                      backgroundColor: derived.surfaceCard,
                      opacity: pressed ? 0.78 : 1,
                    },
                  ]}
                >
                  <Text style={[styles.guideChipText, { color: theme.colors.foregroundMuted }]}>关闭</Text>
                </Pressable>
              )}
            </View>
          </View>

          <View style={styles.successGuideMetaRow}>
            <CopyableBadge
              theme={theme}
              testID="pcc-takeover-success-snapshot-copy"
              prefix="备份快照："
              text={takeoverSuccessBanner.snapshotId}
              copyValue={takeoverSuccessBanner.snapshotId}
              tone="success"
            />
            <Text style={[styles.healthSubText, { color: theme.colors.foregroundMuted, flex: 1 }]}>
              建议重开或新建 {takeoverSuccessBanner.displayName} 会话使本地网关配置立即生效；如需回退可随时点击「恢复快照」回滚。
            </Text>
          </View>
        </View>
      )}

      {/* 2b. 最近一次安全还原结果提示横幅（支持 P3-B2 还原事务对账） */}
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
                <Text style={[styles.monoSub, { color: theme.colors.foregroundMuted }]}>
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

      {/* 3. 主从双栏内容区 */}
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
          description="点击下方重新扫描以探测本机受管 Agent 配置文件。"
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
          title={filterKey === "pending" ? "全部工具均已接管完成" : "当前筛选下暂无目标"}
          description="切换回「全部」查看所有受管工具。"
          actionLabel="查看全部"
          actionTestID="pcc-takeover-reset-filter-btn"
          onAction={() => setFilterKey("all")}
          testID="pcc-takeover-filter-empty"
        />
      ) : (
        <View
          testID="pcc-takeover-master-detail"
          style={[styles.masterDetail, compact && styles.masterDetailCompact]}
        >
          {/* 左栏：受管工具列表（390px 仅在 list 态显示） */}
          {(!compact || mobileView === "list") && (
            <View
              testID="pcc-takeover-tool-list"
              style={[
                styles.toolListPanel,
                compact ? styles.toolListPanelCompact : styles.toolListPanelWide,
                { backgroundColor: theme.colors.surface1, borderColor: derived.borderSubtle },
              ]}
            >
              <View style={[styles.toolListHeader, { borderBottomColor: derived.borderSubtle }]}>
                <Text style={[styles.healthSubText, { color: theme.colors.foregroundMuted }]}>
                  受管目标 · {visibleTargets.length}/{targets.length} 项
                </Text>
                <Text style={[styles.monoSub, { color: theme.colors.foregroundMuted }]}>
                  {dirtyToolCount > 0 ? `${dirtyToolCount} 项草稿` : "已同步"}
                </Text>
              </View>

              <View style={styles.toolListBody}>
                {visibleTargets.map((target) => {
                  const extTarget = target as TargetInspection & ExtendedTargetInspection;
                  const spec = getTakeoverToolSpec(extTarget.targetId);
                  const { draft, changes } = getCommittedAndDraftForTarget(extTarget);
                  const selected = selectedTarget?.targetId === extTarget.targetId;
                  const dirty = changes.length > 0;
                  const statusBadge = resolveRealTakeoverStatusBadge(extTarget);
                  const binaryStatus = binaryStatuses[target.targetId] ?? null;
                  const binaryView = binaryStatus ? classifyTakeoverBinaryState(target, binaryStatus) : null;
                  const subline =
                    extTarget.targetId === "hermes"
                      ? `profile: ${activeHermesProfile} · MCP ${draft.selectedMcpIds?.length ?? 0} 项`
                      : extTarget.targetId === "agy"
                        ? "独立启动配置 · 保留 Google 登录"
                        : extTarget.targetId === "paseo"
                          ? "Providers · 宿主托管 MCP"
                          : binaryView && binaryView.kind === "not_installed"
                            ? binaryView.badgeLabel
                            : spec.roles.length > 0
                              ? `${spec.roles.length} 个角色槽位`
                              : formatTakeoverDisplayPath(target);

                  return (
                    <Pressable
                      key={target.targetId}
                      testID={`pcc-target-row-${target.targetId}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => {
                        setSelectedTargetId(target.targetId);
                        if (compact) setMobileView("detail");
                      }}
                      style={({ pressed }) => [
                        styles.toolItem,
                        {
                          backgroundColor: selected ? derived.surfaceSelected : "transparent",
                          borderColor: selected ? theme.colors.accent : "transparent",
                          opacity: pressed ? 0.84 : 1,
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.toolIconBox,
                          {
                            backgroundColor: selected ? theme.colors.surface1 : theme.colors.surface2,
                            borderColor: selected ? theme.colors.accent : derived.borderSubtle,
                          },
                        ]}
                      >
                        <Icon name={spec.icon} size={15} color={theme.colors.accent} />
                      </View>

                      <View style={styles.toolItemBody}>
                        <View style={styles.toolItemTop}>
                          <View style={styles.toolNameWrap}>
                            <Text numberOfLines={1} style={[styles.toolName, { color: theme.colors.foreground }]}>
                              {spec.shortName}
                            </Text>
                            {dirty && (
                              <View
                                testID={`pcc-target-dirty-dot-${target.targetId}`}
                                style={[styles.dirtyDot, { backgroundColor: theme.colors.accent }]}
                              />
                            )}
                          </View>
                          <StatusPill
                            theme={theme}
                            label={statusBadge.label}
                            tone={statusBadge.tone}
                            testID={`pcc-target-status-${target.targetId}`}
                          />
                        </View>

                        <View style={styles.toolModelRow}>
                          <Text
                            numberOfLines={1}
                            testID={`pcc-target-model-${target.targetId}`}
                            style={[styles.toolModelText, { color: theme.colors.foreground }]}
                          >
                            {draft.primaryModel || "未指定模型"}
                          </Text>
                          {draft.primaryEffort ? (
                            <Text
                              testID={`pcc-target-effort-${target.targetId}`}
                              style={[
                                styles.effortMini,
                                {
                                  backgroundColor: theme.colors.surface2,
                                  color: theme.colors.foregroundMuted,
                                },
                              ]}
                            >
                              {draft.primaryEffort}
                            </Text>
                          ) : null}
                        </View>

                        <Text numberOfLines={1} style={[styles.toolSubText, { color: theme.colors.foregroundMuted }]}>
                          {subline}
                        </Text>
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          )}

          {/* 右栏：选中工具详情配置区（390px 仅在 detail 态显示） */}
          {(!compact || mobileView === "detail") && selectedTarget && selectedState && (
            <TakeoverDetailPanel
              theme={theme}
              compact={compact}
              runtimeStatus={runtimeStatus}
              target={selectedTarget}
              binaryStatus={binaryStatuses[selectedTarget.targetId] ?? null}
              committed={selectedState.committed}
              draft={selectedState.draft}
              changes={selectedState.changes}
              activeHermesProfile={activeHermesProfile}
              modelCatalog={modelCatalog}
              mcpServers={hermesMcpEligibility.eligible}
              unauthorizedMcpCount={hermesMcpEligibility.unauthorizedCount}
              headerActions={renderDetailHeaderActions(selectedTarget)}
              onMobileBack={compact ? () => setMobileView("list") : undefined}
              onOpenModelPicker={(roleKey) => setModelPickerState({ open: true, roleKey })}
              onSetPrimaryEffort={(effort) =>
                updateSelectedDraft((prev) => ({ ...prev, primaryEffort: effort }))
              }
              onSetRoleEffort={(roleKey, effort) =>
                updateSelectedDraft((prev) => {
                  const roleSpec = getTakeoverToolSpec(selectedTarget.targetId).roles.find((r) => r.key === roleKey);
                  if (!roleSpec?.nativeSupported || !roleSpec.supportsEffort) return prev; // 无原生独立 effort 支持时绝不修改草稿
                  const prevRole = prev.roles[roleKey];
                  if (!prevRole?.model) return prev;
                  return {
                    ...prev,
                    roles: {
                      ...prev.roles,
                      [roleKey]: { ...prevRole, effort },
                    },
                  };
                })
              }
              onSetProtocol={(protocol) => updateSelectedDraft((prev) => ({ ...prev, protocol }))}
              onToggleIsolatedLaunch={(next) =>
                updateSelectedDraft((prev) => ({ ...prev, isolatedLaunch: next }))
              }
              onSelectHermesProfile={(profileName) => setActiveHermesProfile(profileName)}
              onChangeHermesMcpIds={(ids) =>
                updateSelectedDraft((prev) => ({
                  ...prev,
                  selectedMcpIds: filterAuthorizedMcpIds(ids, hermesMcpEligibility.eligibleIdSet),
                }), "mcp")
              }
              onApplyHermesMcpOnly={() => {
                handleTriggerPreview(selectedTarget, ["mcp"]);
              }}
            />
          )}
        </View>
      )}

      {/* 4. 模型搜索与选择弹窗 */}
      {selectedTarget && (
        <TakeoverModelPickerModal
          open={modelPickerState.open}
          theme={theme}
          targetId={selectedTarget.targetId}
          title={pickerTitle}
          currentModelId={pickerCurrentModelId}
          catalog={modelCatalog}
          onSelect={handlePickModelOption}
          onClose={() => setModelPickerState({ open: false, roleKey: null })}
        />
      )}

      {/* 5. 通用接入脱敏配置生成器弹窗 */}
      <GenericAgentModal
        open={genericAgentOpen}
        theme={theme}
        activePort={runtimeStatus?.activePort}
        configuredPort={runtimeStatus?.configuredPort}
        onClose={() => setGenericAgentOpen(false)}
      />

      {/* 6. P3 安全还原二次确认弹窗 + 历史快照选择器 */}
      <ConfirmModal
        open={restoreTargetModal !== null}
        theme={theme}
        title={restoreTargetModal ? `确认还原 ${restoreTargetModal.displayName}${restoreProfile ? " · " + restoreProfile : ""}` : "确认还原配置"}
        description={
          restoreTargetModal
            ? `此操作将使用所选历史快照覆写 ${restoreTargetModal.displayName} 的本地配置文件。执行前系统仍会自动落盘一份还原前像（restore_pre_image），确保可再次回滚。`
            : ""
        }
        affectedLabel="将覆写的本地配置文件："
        affectedItems={
          restoreTargetModal
            ? restoreTargetModal.files.length > 0
              ? restoreTargetModal.files.map((f) => f.path)
              : [formatTakeoverDisplayPath(restoreTargetModal)]
            : undefined
        }
        confirmLabel="确认还原配置"
        cancelLabel="取消"
        destructive={true}
        loading={restoring}
        confirmDisabled={!selectedRestoreSnapshot || restoreModalBlockedByReconcile}
        errorMessage={restoreConfirmError}
        testIDPrefix="pcc-confirm-restore"
        onConfirm={handleConfirmRestore}
        onCancel={() => {
          if (!restoring) setRestoreTargetModal(null);
        }}
      >
        {restoreTargetModal && (
          <View
            testID="pcc-restore-snapshot-picker"
            style={[
              styles.snapshotPickerBox,
              {
                borderColor: derived.borderSubtle,
                backgroundColor: derived.surfaceCard,
              },
            ]}
          >
            <View style={styles.snapshotPickerHeader}>
              <Text style={[styles.snapshotPickerTitle, { color: theme.colors.foreground }]}>
                选择历史快照（共 {restoreCandidates.length} 份）
              </Text>
              <Text style={[styles.healthSubText, { color: theme.colors.foregroundMuted }]}>
                默认优先选中最新接管前像，支持切换至更早版本
              </Text>
            </View>

            <View style={styles.snapshotList}>
              {restoreCandidates.map((snap) => {
                const isSelected = selectedRestoreSnapshot?.snapshotId === snap.snapshotId;
                return (
                  <Pressable
                    key={snap.snapshotId}
                    testID={`pcc-restore-snapshot-opt-${snap.snapshotId}`}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: isSelected, disabled: restoring }}
                    disabled={restoring}
                    onPress={() => setSelectedRestoreSnapshotId(snap.snapshotId)}
                    style={({ pressed }) => [
                      styles.snapshotOption,
                      {
                        borderColor: isSelected ? theme.colors.accent : derived.borderSubtle,
                        backgroundColor: isSelected ? derived.tintAccent : theme.colors.surface1,
                        opacity: restoring ? 0.55 : pressed ? 0.82 : 1,
                      },
                    ]}
                  >
                    <Icon
                      name={isSelected ? "CheckCircle2" : "Circle"}
                      size={14}
                      color={isSelected ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                    <View style={styles.snapshotOptionBody}>
                      <View style={styles.snapshotOptionTop}>
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.snapshotIdText,
                            { color: isSelected ? theme.colors.accent : theme.colors.foreground },
                          ]}
                        >
                          {restoreProfile ? restoreProfile + " · " : ""}{snap.snapshotId}
                        </Text>
                        <StatusPill
                          theme={theme}
                          label={formatSnapshotKindLabel(snap.kind)}
                          tone={snap.kind === "takeover" ? "accent" : "muted"}
                          showDot={false}
                        />
                      </View>
                      <Text style={[styles.healthSubText, { color: theme.colors.foregroundMuted }]}>
                        {snap.createdAt} · {snap.fileCount} 个文件 · 端口 :{snap.port}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          </View>
        )}
      </ConfirmModal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: PCC_SPACING.md,
    minWidth: 0,
    maxWidth: "100%",
  },
  healthStrip: {
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  healthTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  healthTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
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
    maxWidth: "100%",
  },
  toolbarBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 30,
    paddingHorizontal: 10,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  toolbarBtnText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  healthSubText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
  },
  monoSub: {
    fontFamily: "monospace",
    fontSize: PCC_FONT_SIZE.caption,
  },
  masterDetail: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: PCC_SPACING.md,
    minWidth: 0,
    maxWidth: "100%",
  },
  masterDetailCompact: {
    flexDirection: "column",
    alignItems: "stretch",
  },
  toolListPanel: {
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    overflow: "hidden",
  },
  toolListPanelWide: {
    width: 288,
    flexShrink: 0,
  },
  toolListPanelCompact: {
    width: "100%",
  },
  toolListHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 9,
    borderBottomWidth: 1,
  },
  toolListBody: {
    padding: 6,
    gap: 5,
  },
  toolItem: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 9,
    paddingHorizontal: 9,
    paddingVertical: 9,
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
  },
  toolIconBox: {
    width: 30,
    height: 30,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    marginTop: 1,
  },
  toolItemBody: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  toolItemTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  toolNameWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flex: 1,
    minWidth: 0,
  },
  toolName: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.bold,
    flexShrink: 1,
  },
  dirtyDot: {
    width: 6,
    height: 6,
    borderRadius: PCC_RADIUS.badge,
    flexShrink: 0,
  },
  toolModelRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  toolModelText: {
    fontFamily: "monospace",
    fontSize: PCC_FONT_SIZE.caption,
    flex: 1,
    minWidth: 0,
  },
  effortMini: {
    fontFamily: "monospace",
    fontSize: PCC_FONT_SIZE.micro,
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4,
    overflow: "hidden",
    flexShrink: 0,
  },
  toolSubText: {
    fontSize: PCC_FONT_SIZE.micro,
  },
  detailHeaderActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  primaryActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 30,
    paddingHorizontal: 11,
    borderRadius: PCC_RADIUS.control,
  },
  secondaryActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 30,
    paddingHorizontal: 10,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  actionBtnText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  successGuideBanner: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  successGuideHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  successGuideTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.xs,
    flex: 1,
  },
  successGuideTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  successGuideActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.xs,
  },
  guideChipBtn: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  guideChipText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  successGuideMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  restoreBanner: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: PCC_SPACING.sm,
  },
  restoreBannerBody: {
    flex: 1,
    minWidth: 160,
    gap: 4,
  },
  restoreReconcileMeta: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.xs,
  },
  restoreBannerText: {
    fontSize: PCC_FONT_SIZE.body,
    lineHeight: 17,
  },
  restoreReconcileBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 28,
    paddingHorizontal: 9,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  restoreReconcileBtnText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  snapshotPickerBox: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.sm,
    gap: PCC_SPACING.sm,
  },
  snapshotPickerHeader: {
    gap: 2,
  },
  snapshotPickerTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  snapshotList: {
    gap: 6,
  },
  snapshotOption: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.sm,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  snapshotOptionBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  snapshotOptionTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.xs,
  },
  snapshotIdText: {
    fontFamily: "monospace",
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    flexShrink: 1,
  },
});
