import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、引用与副作用钩子
import { Platform, Pressable, Text, useWindowDimensions, View } from "react-native"; // 引入 React Native 核心组件与窗口尺寸响应式钩子
import { useRpc, useSubscription, type PluginScreenProps } from "@getpaseo/plugin/client"; // 引入 Paseo 客户端 RPC、订阅与 Screen 属性类型
import { Icon, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui"; // 引入宿主 UI 控件与剪贴板能力
import { DEFAULT_GATEWAY_PORT, LOCALHOST_BIND_HOST } from "../../shared/constants"; // 引入默认端口与回环地址常量
import {
  cliDetectBinariesRpc,
  cliPreviewTakeoverRpc,
  cliRestoreRpc,
  cliScanRpc,
  cliSnapshotsRpc,
  cliTakeoverRpc,
  eventsStreamSubscription,
  runtimeRestartRpc,
  runtimeRotateTokenRpc,
  runtimeStatusRpc,
  txGetRpc,
  type CliBinaryStatus,
} from "../../shared/rpc"; // 引入核心管理面 RPC 与事件流契约
import type {
  ClientTabDefinition,
  ManagedTargetId,
  PreviewTakeoverResult,
  RuntimeStatusView,
  SnapshotSummary,
  TabId,
  TakeoverDimension,
  TakeoverSettings,
  TargetInspection,
} from "../../shared/types"; // 引入共享领域类型（含 TakeoverSettings）
import { tabDefinition as hooksTab } from "../tabs/hooks"; // 引入第 5 Tab Hooks
import { tabDefinition as mcpTab } from "../tabs/mcp"; // 引入第 3 Tab MCP 服务
import { tabDefinition as providersTab } from "../tabs/providers"; // 引入第 1 Tab 模型与路由
import { tabDefinition as skillsTab } from "../tabs/skills"; // 引入第 4 Tab Skills
import { TakeoverTab, tabDefinition as takeoverTab } from "../tabs/takeover"; // 引入第 2 Tab 工具接管专页
import type { TakeoverPreviewRequestOptions } from "../tabs/takeover/TakeoverTab"; // 引入主从详情页显式预览入参类型
import {
  clearTakeoverSuccessNoticeForTarget,
  type TakeoverSuccessNotice,
} from "../tabs/takeover/takeover-helpers"; // 引入接管成功第 3 步验证指引类型与还原清横幅助手
import { DiagnosticsDrawerModal } from "./DiagnosticsDrawerModal"; // 引入顶栏安全与诊断抽屉弹窗
import { IconActionButton, StatusPill } from "./primitives"; // 引入 T01 公共无重描边 UI 原语
import { QuickImportModal } from "./QuickImportModal"; // 引入跨工具快速导入弹窗
import { createShellRefreshController, type TabRefreshHandler } from "./shell-refresh-controller"; // 引入统一刷新与竞态控制器
import { shellStyles } from "./styles"; // 引入基于 tokens.ts 的共享壳层样式
import {
  buildTakeoverSubmitPayload,
  createInitialTakeoverModalState,
  takeoverModalReducer,
  restoredDraftSignal,
  type PendingDraft,
  type SubmittedDraft,
} from "./takeover-preview-state"; // 引入接管预览纯状态机与防并发守卫
import {
  classifyTxReconcileOutcome,
  createInitialTxReconcileState,
  extractUnknownTxId,
  formatRestoreBlockedNotice,
  isRestoreBlockedByTxReconcile,
  isSubmitBlockedByTxReconcile,
  txReconcileReducer,
} from "./takeover-tx-reconcile"; // 引入 P3-B2 超时/未知态 pcc.tx.get 对账状态机与分类器
import { TakeoverModal } from "./TakeoverModal"; // 引入升级版接管预览与确认弹窗
import { derivePccTheme, withAlpha } from "./theme-derive"; // 引入亮/暗动态派生色引擎
import { getWebDomGlobals, isCompactViewport, normalizeTabId, resolveControlCenterTab } from "./tokens"; // 引入视口断点、深链归一化与 Web 查询参数兜底解析工具
import { usePccWebStyles } from "./web-styles"; // 引入受严格三门禁保护的 Web CSS 渐进增强钩子

// 改动原因：融合 P3-B2 事务对账（pcc.tx.get、超时/未知态恢复、还原防重锁）与 P3 本机二进制非阻塞探测、接管成功第 3 步指引横幅，并在目标还原成功时自动清除该目标过期接管指引横幅；影响范围：client/shell/

interface ShellTabMeta { // 方案 A 一级 Tab 展示元数据
  readonly def: ClientTabDefinition;
  readonly displayTitle: string;
}

const ORDERED_TABS: readonly ShellTabMeta[] = [ // 方案 A 固定 5-Tab 一级导航顺序
  { def: providersTab, displayTitle: "模型与路由" },
  { def: takeoverTab, displayTitle: "工具接管" },
  { def: mcpTab, displayTitle: "MCP 服务" },
  { def: skillsTab, displayTitle: "Skills" },
  { def: hooksTab, displayTitle: "Hooks" },
];

const INITIAL_RUNTIME_STATUS: RuntimeStatusView = { // 首屏加载前的保守占位运行态
  ready: false,
  bindHost: LOCALHOST_BIND_HOST,
  configuredPort: DEFAULT_GATEWAY_PORT,
  activePort: null,
  portConflict: false,
  errorCode: null,
  errorMessage: null,
  gatewayTokenEpoch: 0,
  gatewayTokenMasked: "****",
  configVersion: 0,
};

function createClientOpId(prefix: string): string { // 为每次接管或还原生成唯一客户端操作 ID
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

interface ShellSnapshotPayload { // 壳层统一只读拉取汇总载荷
  readonly runtimeStatus: RuntimeStatusView;
  readonly targets: TargetInspection[];
  readonly snapshots: SnapshotSummary[];
}

export function ControlCenterScreen({ theme, layout, params }: PluginScreenProps) { // Paseo 主控全屏组件（吸顶壳层 + 一体化 5-Tab 下划线导航）
  const { width: windowWidth } = useWindowDimensions(); // 监听宿主视口宽度
  const isCompact = isCompactViewport(layout, windowWidth); // 使用 tokens.ts 统一响应式判断
  const toast = useToast(); // 宿主提示吐司
  const derived = useMemo(() => derivePccTheme(theme), [theme]); // 动态推导亮/暗半透明色板与弱边线

  usePccWebStyles(theme, layout); // 仅在 Web 宿主安全注入过渡、hover 与 focus-visible 增强样式

  const fetchRuntimeStatus = useRpc(runtimeStatusRpc); // 拉取运行态 RPC
  const restartRuntime = useRpc(runtimeRestartRpc); // 重试启动数据面 RPC
  const rotateGatewayToken = useRpc(runtimeRotateTokenRpc); // 轮换本地网关 Token RPC
  const scanCliTargets = useRpc(cliScanRpc); // 只读扫描 6 目标 RPC
  const detectCliBinaries = useRpc(cliDetectBinariesRpc); // 非阻塞只读探测本机 CLI 二进制 RPC
  const previewTakeover = useRpc(cliPreviewTakeoverRpc); // 预览接管差异 RPC
  const confirmTakeover = useRpc(cliTakeoverRpc); // 执行确认接管 RPC
  const restoreTarget = useRpc(cliRestoreRpc); // 执行一键还原 RPC
  const fetchSnapshots = useRpc(cliSnapshotsRpc); // 拉取历史快照列表 RPC
  const getTxStatus = useRpc(txGetRpc); // P3-B2：查询事务终态 pcc.tx.get 对账 RPC

  const [activeTab, setActiveTab] = useState<TabId>(() => resolveControlCenterTab(params?.tab, layout)); // 初始化优先读取 params.tab，Web 环境回退 ?tab= 深链
  const activeTabRef = useRef<TabId>(activeTab); // 实时持有当前激活 Tab 供异步/事件回调读取
  activeTabRef.current = activeTab;

  useEffect(() => { // 当宿主通过路由参数深链切换 Tab 时同步跳转
    if (params?.tab !== undefined) {
      setActiveTab(normalizeTabId(params.tab));
    }
  }, [params?.tab]);

  useEffect(() => { // Web 浏览器历史前进/后退时同步读取 ?tab= 查询参数
    if (params?.tab !== undefined) return;
    const webGlobals = getWebDomGlobals(layout);
    if (!webGlobals?.addEventListener || !webGlobals.removeEventListener) return;
    const handlePopState = () => {
      setActiveTab(resolveControlCenterTab(undefined, layout));
    };
    webGlobals.addEventListener("popstate", handlePopState);
    return () => webGlobals.removeEventListener?.("popstate", handlePopState);
  }, [params?.tab, layout?.platform]);

  const [runtimeStatus, setRuntimeStatus] = useState<RuntimeStatusView>(INITIAL_RUNTIME_STATUS); // 最新运行态快照
  const [shellInitializing, setShellInitializing] = useState(true); // 首屏连接态，避免 RPC 返回前闪红「网关未就绪」
  const [gatewayCopied, setGatewayCopied] = useState(false); // 网关地址复制成功瞬态提示
  const mountedRef = useRef(true); // 卸载守卫，避免剪贴板异步回调在卸载后启动瞬态定时器或更新状态
  const gatewayCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [targets, setTargets] = useState<TargetInspection[]>([]); // 6 目标探测列表
  const [snapshots, setSnapshots] = useState<SnapshotSummary[]>([]); // 历史快照列表
  const [binaryStatuses, setBinaryStatuses] = useState<Partial<Record<ManagedTargetId, CliBinaryStatus>>>({}); // 本机 CLI 二进制探测缓存（非阻塞拉取）
  const binaryDetectSeqRef = useRef(0);
  const [refreshing, setRefreshing] = useState(false); // 顶栏统一刷新加载态
  const [takeoverSuccessBanner, setTakeoverSuccessBanner] = useState<TakeoverSuccessNotice | null>(null); // 接管提交成功后的第 3 步验证指引横幅
  const [committedDraftSignal, setCommittedDraftSignal] = useState<SubmittedDraft | null>(null);
  const restoreDraftTxRef = useRef<{ txId: string; snapshot: SnapshotSummary; draft?: PendingDraft } | null>(null);
  const [restoreBanner, setRestoreBanner] = useState<string | null>(null); // 最近一次还原结果提示横幅
  const [quickImportOpen, setQuickImportOpen] = useState(false); // 快速导入弹窗开关
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false); // 诊断抽屉弹窗开关
  const [diagBusyAction, setDiagBusyAction] = useState<"restart" | "rotate" | string | null>(null); // 诊断抽屉动作锁

  useEffect(() => { // 卸载时标记已卸载并清理网关复制瞬态定时器
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (gatewayCopyTimerRef.current !== null) {
        clearTimeout(gatewayCopyTimerRef.current);
        gatewayCopyTimerRef.current = null;
      }
    };
  }, []);

  // 使用纯状态机管理接管预览弹窗，确保单调 previewOpId、PREVIEW_STALE 重预览锁定与单调 reconcileOpId 对账闭环
  const [modalState, setModalState] = useState(() => createInitialTakeoverModalState());
  const modalStateRef = useRef(modalState);
  modalStateRef.current = modalState;
  const [modalTarget, setModalTarget] = useState<TargetInspection | null>(null); // 当前弹窗目标对象元数据

  // 使用同一单调 reconcileOpId 状态机管理还原超时/未知态对账
  const [restoreTxReconcile, setRestoreTxReconcile] = useState(() => createInitialTxReconcileState("restore"));
  const restoreTxReconcileRef = useRef(restoreTxReconcile);
  restoreTxReconcileRef.current = restoreTxReconcile;
  const restoreTxTargetNameRef = useRef<string>("目标配置");

  // 使用 refs 持有最新 RPC 句柄与吐司引用，使壳层刷新控制器跨渲染保持稳定身份
  const rpcRefs = useRef({
    fetchRuntimeStatus,
    scanCliTargets,
    fetchSnapshots,
    toast,
  });
  rpcRefs.current = { fetchRuntimeStatus, scanCliTargets, fetchSnapshots, toast };

  const refreshController = useMemo(
    () =>
      createShellRefreshController<ShellSnapshotPayload>({
        fetchShell: async () => { // 并行只读拉取运行态、6 目标与快照清单
          const [statusRes, scanRes, snapRes] = await Promise.all([
            rpcRefs.current.fetchRuntimeStatus({}),
            rpcRefs.current.scanCliTargets({}),
            rpcRefs.current.fetchSnapshots({}),
          ]);
          return {
            runtimeStatus: statusRes,
            targets: scanRes.targets,
            snapshots: snapRes.snapshots,
          };
        },
        onShellSuccess: (payload) => { // 仅最新 refreshOpId 写回只读视图（绝不触碰未保存弹窗草稿）
          setRuntimeStatus(payload.runtimeStatus);
          setTargets(payload.targets);
          setSnapshots(payload.snapshots);
          setShellInitializing(false);
        },
        onShellError: (err) => {
          setShellInitializing(false);
          rpcRefs.current.toast.error(err instanceof Error ? err.message : "刷新 Control Center 状态失败");
        },
        onRefreshingChange: setRefreshing,
      }),
    [],
  );

  const refreshBinaryStatuses = useCallback(() => { // 非阻塞拉取本机 CLI 二进制探测结果，供 TakeoverTab 与 TakeoverModal 共用
    const reqSeq = ++binaryDetectSeqRef.current;
    void detectCliBinaries({})
      .then((res) => {
        if (!mountedRef.current || binaryDetectSeqRef.current !== reqSeq) return;
        setBinaryStatuses(res.binaries as Partial<Record<ManagedTargetId, CliBinaryStatus>>);
      })
      .catch(() => {
        // 探测失败静默降级，不阻塞壳层刷新
      });
  }, [detectCliBinaries]);

  const refreshAll = useCallback(async () => { // 顶栏唯一刷新按钮入口：刷新壳层并分发当前激活 Tab 加载器
    refreshBinaryStatuses();
    await refreshController.refresh(activeTabRef.current);
  }, [refreshBinaryStatuses, refreshController]);

  const clearRestoreReconcileForTarget = useCallback((targetId: string) => { // 目标重新接管成功后清除该目标残留的旧还原对账状态
    const before = restoreTxReconcileRef.current;
    const cleared = txReconcileReducer(before, { type: "CLEAR_TARGET", targetId });
    if (cleared !== before) {
      restoreTxReconcileRef.current = cleared;
      setRestoreTxReconcile(cleared);
      setRestoreBanner(null);
    }
  }, []);

  const handleDismissRestoreBanner = useCallback(() => { // 用户手动关闭还原提示横幅时清除对应还原对账状态
    const reset = txReconcileReducer(restoreTxReconcileRef.current, { type: "RESET" });
    restoreTxReconcileRef.current = reset;
    setRestoreTxReconcile(reset);
    setRestoreBanner(null);
  }, []);

  const handleManualRefresh = useCallback(async () => { // 用户主动点击刷新时清理非进行中的旧还原对账提示并刷新全量视图
    if (!restoreTxReconcileRef.current.reconciling) {
      const reset = txReconcileReducer(restoreTxReconcileRef.current, { type: "RESET" });
      restoreTxReconcileRef.current = reset;
      setRestoreTxReconcile(reset);
      setRestoreBanner(null);
    }
    await refreshAll();
  }, [refreshAll]);

  useEffect(() => { // 挂载时触发首屏壳层只读扫描与非阻塞二进制探测，卸载时作废未完成请求
    refreshBinaryStatuses();
    void refreshController.refresh(activeTabRef.current, { includeTab: false });
    return () => {
      binaryDetectSeqRef.current += 1;
      refreshController.invalidate();
    };
  }, [refreshBinaryStatuses, refreshController]);

  useSubscription(eventsStreamSubscription, {}, (event) => { // 监听服务端变更事件自动只读刷新壳层状态（含 tx_updated/hooks_changed）
    if (
      event.kind === "runtime_changed" ||
      event.kind === "target_changed" ||
      event.kind === "tx_updated" ||
      event.kind === "providers_changed" ||
      event.kind === "mcp_changed" ||
      event.kind === "hooks_changed"
    ) {
      void refreshController.refresh(activeTabRef.current, { includeTab: false }); // 避免重复触发子 Tab 自身订阅请求
    }
  });

  const registerActiveTabRefresh = useCallback( // 提供给当前激活 Tab 的统一刷新注册回调（精确绑定所属 tabId）
    (fn: TabRefreshHandler) => refreshController.registerTabRefresh(activeTab, fn),
    [activeTab, refreshController],
  );

  const executePreviewRequest = useCallback( // 带单调 previewOpId 守卫的预览 RPC 请求执行器（按维度透传显式 settings 补丁）
    async (
      targetId: TargetInspection["targetId"],
      dims: TakeoverDimension[],
      settings?: TakeoverSettings,
    ) => {
      if (dims.length === 0) return; // 未勾选任何维度时不发请求
      const nextState = takeoverModalReducer(modalStateRef.current, { type: "BEGIN_PREVIEW" });
      modalStateRef.current = nextState;
      setModalState(nextState);
      const opId = nextState.previewOpId;

      try {
        const res: PreviewTakeoverResult = await previewTakeover({
          targetId,
          dimensions: dims,
          ...(settings ? { settings } : undefined),
        });
        const applied = takeoverModalReducer(modalStateRef.current, {
          type: "PREVIEW_SUCCEEDED",
          opId,
          preview: res,
        });
        modalStateRef.current = applied;
        setModalState(applied);
      } catch (err) {
        const failed = takeoverModalReducer(modalStateRef.current, {
          type: "PREVIEW_FAILED",
          opId,
          message: err instanceof Error ? err.message : "拉取接管预览失败",
        });
        modalStateRef.current = failed;
        setModalState(failed);
      }
    },
    [previewTakeover],
  );

  const openTakeoverModal = useCallback( // 打开单目标接管预览弹窗并触发首轮脱敏预览（支持携带维度与显式增量 settings）
    (target: TargetInspection, options?: TakeoverPreviewRequestOptions) => {
      const dims =
        options?.dimensions && options.dimensions.length > 0
          ? [...options.dimensions]
          : [...target.applicableDimensions]; // 缺省勾选全部适用维度
      const opened = takeoverModalReducer(modalStateRef.current, {
        type: "OPEN",
        targetId: target.targetId,
        dimensions: dims,
        settings: options?.settings,
        draftScopeKey: options?.draftScopeKey,
        reviewedDraft: options?.reviewedDraft,
      });
      modalStateRef.current = opened;
      setModalState(opened);
      setModalTarget(target);
      void executePreviewRequest(target.targetId, dims, opened.settings);
    },
    [executePreviewRequest],
  );

  const handleToggleDimension = useCallback( // 切换接管维度并按新维度裁剪 settings 后实时重算预览（保留防乱序守卫）
    (dim: TakeoverDimension) => {
      if (!modalTarget) return;
      const currentDims = modalStateRef.current.selectedDimensions;
      const nextDims = currentDims.includes(dim)
        ? currentDims.filter((item) => item !== dim)
        : [...currentDims, dim];
      const updated = takeoverModalReducer(modalStateRef.current, {
        type: "SET_DIMENSIONS",
        dimensions: nextDims,
      });
      modalStateRef.current = updated;
      setModalState(updated);
      if (nextDims.length > 0) {
        void executePreviewRequest(modalTarget.targetId, nextDims, updated.settings);
      }
    },
    [executePreviewRequest, modalTarget],
  );

  const handleRetryPreview = useCallback(() => { // PREVIEW_STALE 时原地点击「重新预览」，保留勾选维度与显式 settings 并递增 previewOpId
    if (!modalTarget) return;
    const dims = [...modalStateRef.current.selectedDimensions];
    if (dims.length === 0) return;
    void executePreviewRequest(modalTarget.targetId, dims, modalStateRef.current.settings);
  }, [executePreviewRequest, modalTarget]);

  const notifyDraftCommitted = useCallback(({ draftScopeKey, reviewedDraft, selectedDimensions }: SubmittedDraft) => {
    if (draftScopeKey && reviewedDraft) setCommittedDraftSignal({ draftScopeKey, reviewedDraft, selectedDimensions });
  }, []);

  const reconcileTakeoverTx = useCallback( // P3-B2：通过 pcc.tx.get 核对接管超时/未知事务终态（单调 reconcileOpId 防晚回包覆盖）
    async (txId: string, triggerReason?: string | null) => {
      const nextState = takeoverModalReducer(modalStateRef.current, {
        type: "BEGIN_TX_RECONCILE",
        txId,
        triggerReason,
      });
      modalStateRef.current = nextState;
      setModalState(nextState);
      const reconcileOpId = nextState.txReconcile.reconcileOpId;

      let outcome;
      try {
        const res = await getTxStatus({ opId: txId });
        outcome = classifyTxReconcileOutcome(res, { kind: "takeover", txId });
      } catch (err) {
        outcome = classifyTxReconcileOutcome(err, { kind: "takeover", txId });
      }

      if (!mountedRef.current) return;
      const beforeApply = modalStateRef.current;
      const applied = takeoverModalReducer(beforeApply, {
        type: "TX_RECONCILE_RESOLVED",
        reconcileOpId,
        outcome,
      });
      if (applied === beforeApply) return; // 晚回包已被单调 reconcileOpId 丢弃，严禁触发副作用
      modalStateRef.current = applied;
      setModalState(applied);

      if (outcome.category === "committed") {
        notifyDraftCommitted(beforeApply);
        if (beforeApply.targetId) {
          clearRestoreReconcileForTarget(beforeApply.targetId); // 对账确认新接管生效后清除同目标旧还原对账状态
        }
        toast.show(`对账确认：${outcome.title}`, { variant: "success" });
        void refreshAll();
      } else if (outcome.shouldRefreshTargets) {
        void refreshAll();
      } else if (outcome.category === "unsupported" || outcome.category === "not_found") {
        toast.show(outcome.title, { variant: "info" });
      }
    },
    [clearRestoreReconcileForTarget, getTxStatus, notifyDraftCommitted, refreshAll, toast],
  );

  const reconcileRestoreTx = useCallback( // P3-B2：通过 pcc.tx.get 核对还原超时/未知事务终态（单调 reconcileOpId 防晚回包覆盖）
    async (txId: string, targetId: string | null, targetDisplayName: string, triggerReason?: string | null) => {
      restoreTxTargetNameRef.current = targetDisplayName;
      const nextState = txReconcileReducer(restoreTxReconcileRef.current, {
        type: "BEGIN_RECONCILE",
        txId,
        kind: "restore",
        targetId,
        triggerReason,
      });
      restoreTxReconcileRef.current = nextState;
      setRestoreTxReconcile(nextState);
      const reconcileOpId = nextState.reconcileOpId;

      setRestoreBanner(`${targetDisplayName} 还原请求状态未明，正在通过 pcc.tx.get 查询交易终态...`);

      let outcome;
      try {
        const res = await getTxStatus({ opId: txId });
        outcome = classifyTxReconcileOutcome(res, { kind: "restore", txId });
      } catch (err) {
        outcome = classifyTxReconcileOutcome(err, { kind: "restore", txId });
      }

      if (!mountedRef.current) return false;
      const beforeApply = restoreTxReconcileRef.current;
      const applied = txReconcileReducer(beforeApply, {
        type: "RECONCILE_RESOLVED",
        reconcileOpId,
        outcome,
      });
      if (applied === beforeApply) return false; // 晚回包已被单调 reconcileOpId 丢弃
      restoreTxReconcileRef.current = applied;
      setRestoreTxReconcile(applied);

      const bannerMsg = `${targetDisplayName}（${outcome.badgeLabel}${outcome.shortTxId ? ` · ${outcome.shortTxId}` : ""}）：${outcome.message} ${outcome.suggestion}`;
      setRestoreBanner(bannerMsg);

      if (outcome.category === "committed") {
        setTakeoverSuccessBanner((prev) => clearTakeoverSuccessNoticeForTarget(prev, targetId)); // 对账确认该目标还原落盘后同步清除过期接管完成指引横幅
        const pending = restoreDraftTxRef.current;
        if (pending?.txId === txId) {
          const signal = restoredDraftSignal(outcome.category, pending.snapshot, pending.draft);
          if (signal) notifyDraftCommitted(signal);
          restoreDraftTxRef.current = null;
        }
        toast.show(`${targetDisplayName} 对账确认：还原事务已落盘生效`, { variant: "success" });
        void refreshAll();
      } else if (outcome.shouldRefreshTargets) {
        toast.error(outcome.title);
        void refreshAll();
      } else {
        toast.show(outcome.title, { variant: "info" });
      }
      return outcome.category === "committed";
    },
    [getTxStatus, notifyDraftCommitted, refreshAll, toast],
  );

  const handleConfirmTakeover = useCallback(async () => { // 显式确认执行接管事务（按新旧服务端自适应透传 planFingerprint，超时/未知态自动 pcc.tx.get 对账）
    const current = modalStateRef.current;
    if (!modalTarget) return;
    if (isSubmitBlockedByTxReconcile(current.txReconcile)) return; // 未知/进行中待对账态阻止盲目重复提交
    const opId = createClientOpId(`takeover-${modalTarget.targetId}`);
    const payload = buildTakeoverSubmitPayload(current, opId);
    if (!payload) return;

    const submittingState = takeoverModalReducer(current, { type: "BEGIN_SUBMIT" });
    modalStateRef.current = submittingState;
    setModalState(submittingState);

    try {
      const result = await confirmTakeover(payload);
      if (result.status === "committed") {
        clearRestoreReconcileForTarget(modalTarget.targetId); // 目标重新接管成功后清除旧还原对账态
        notifyDraftCommitted(current);
        toast.show(`已接管 ${modalTarget.displayName}（快照 ${result.snapshotId}）`, { variant: "success" });
        setTakeoverSuccessBanner({
          targetId: modalTarget.targetId,
          displayName: modalTarget.displayName,
          snapshotId: result.snapshotId,
          profile: current.settings?.profile,
          dimensions: [...current.selectedDimensions],
        });
        const closed = takeoverModalReducer(modalStateRef.current, { type: "CLOSE" });
        modalStateRef.current = closed;
        setModalState(closed);
        setModalTarget(null);
        await refreshAll();
      } else if (result.status === "rejected") {
        const rejected = takeoverModalReducer(modalStateRef.current, {
          type: "SUBMIT_REJECTED",
          code: result.code,
          message: result.message,
        });
        modalStateRef.current = rejected;
        setModalState(rejected);
      } else if (result.status === "rolled_back") {
        const failed = takeoverModalReducer(modalStateRef.current, {
          type: "SUBMIT_FAILED",
          message: `接管失败并已自动回滚至原快照（${result.snapshotId}）：${result.error}`,
        });
        modalStateRef.current = failed;
        setModalState(failed);
      } else if (result.status === "rollback_failed") {
        const failed = takeoverModalReducer(modalStateRef.current, {
          type: "SUBMIT_FAILED",
          message: `需人工恢复（快照路径：${result.snapshotPath}）：${result.error}`,
        });
        modalStateRef.current = failed;
        setModalState(failed);
      } else {
        // unknown_journal_persist_failed 等未知/非终态结果：保留 txId 并自动触发一次 pcc.tx.get 对账
        const unknownTxId = extractUnknownTxId(result, opId);
        if (unknownTxId) {
          await reconcileTakeoverTx(
            unknownTxId,
            `终态日志写盘未确认（快照路径：${result.snapshotPath}）：${result.error}`,
          );
        } else {
          const failed = takeoverModalReducer(modalStateRef.current, {
            type: "SUBMIT_FAILED",
            message: `需核对或人工恢复（快照路径：${result.snapshotPath}）：${result.error}`,
          });
          modalStateRef.current = failed;
          setModalState(failed);
        }
      }
    } catch (err) {
      const unknownTxId = extractUnknownTxId(err, opId);
      if (unknownTxId) {
        await reconcileTakeoverTx(
          unknownTxId,
          err instanceof Error ? `接管请求返回超时或未知态：${err.message}` : "接管请求超时或连接中断，正在自动查询交易终态",
        );
        return;
      }
      const failed = takeoverModalReducer(modalStateRef.current, {
        type: "SUBMIT_FAILED",
        message: err instanceof Error ? err.message : "执行接管事务失败",
      });
      modalStateRef.current = failed;
      setModalState(failed);
    }
  }, [clearRestoreReconcileForTarget, confirmTakeover, modalTarget, notifyDraftCommitted, reconcileTakeoverTx, refreshAll, toast]);

  const handleRestoreBySnapshot = useCallback( // 执行双前像一键还原（超时/未知态自动保留 txId 并触发 pcc.tx.get 对账，还原成功自动清理同目标过期接管指引）
    async (displayName: string, snapshot: SnapshotSummary, draft?: PendingDraft) => {
      const targetDisplayName = snapshot.targetId === "hermes" ? displayName + " · " + (snapshot.profile ?? "default") : displayName;
      if (isRestoreBlockedByTxReconcile(restoreTxReconcileRef.current, snapshot.targetId)) {
        toast.show(formatRestoreBlockedNotice(targetDisplayName, restoreTxReconcileRef.current), {
          variant: "info",
        });
        return false;
      }

      setDiagBusyAction(snapshot.snapshotId);
      const opId = createClientOpId(`restore-${snapshot.targetId}`);
      try {
        const result = await restoreTarget({ opId, snapshotId: snapshot.snapshotId });
        const signal = restoredDraftSignal(result.status, snapshot, draft);
        if (signal) notifyDraftCommitted(signal);
        if (result.status === "restored") {
          const reset = txReconcileReducer(restoreTxReconcileRef.current, { type: "RESET" });
          restoreTxReconcileRef.current = reset;
          setRestoreTxReconcile(reset);
          setTakeoverSuccessBanner((prev) => clearTakeoverSuccessNoticeForTarget(prev, snapshot.targetId)); // 还原成功后自动清除该目标旧的「③ 接管完成与生效验证指引」横幅
          const msg = `${targetDisplayName} 已按源快照 ${result.sourceSnapshotId} 还原（前像 ${result.preRestoreImageId}）`;
          setRestoreBanner(msg);
          toast.show(msg, { variant: "success" });
          await refreshAll();
          return true;
        } else if (result.status === "idempotent") {
          const reset = txReconcileReducer(restoreTxReconcileRef.current, { type: "RESET" });
          restoreTxReconcileRef.current = reset;
          setRestoreTxReconcile(reset);
          const msg = `${targetDisplayName} 当前配置已与源快照 ${result.sourceSnapshotId} 完全一致（幂等跳过）`;
          setRestoreBanner(msg);
          toast.show(msg, { variant: "info" });
          return true; // 幂等跳过没有落盘，保留待编辑草稿
        } else if (result.status === "rejected") {
          const reset = txReconcileReducer(restoreTxReconcileRef.current, { type: "RESET" });
          restoreTxReconcileRef.current = reset;
          setRestoreTxReconcile(reset);
          const msg = `还原被拒绝 [${result.code}]：${result.message}`;
          setRestoreBanner(msg);
          toast.error(msg);
        } else if (result.status === "rolled_back_to_pre_restore") {
          const reset = txReconcileReducer(restoreTxReconcileRef.current, { type: "RESET" });
          restoreTxReconcileRef.current = reset;
          setRestoreTxReconcile(reset);
          const msg = `还原失败并已自动回滚至还原前像 ${result.preRestoreImageId}：${result.error}`;
          setRestoreBanner(msg);
          toast.error(msg);
        } else if (result.status === "rollback_failed") {
          const reset = txReconcileReducer(restoreTxReconcileRef.current, { type: "RESET" });
          restoreTxReconcileRef.current = reset;
          setRestoreTxReconcile(reset);
          const msg = `需人工恢复：源快照 ${result.sourceSnapshotPath} ｜ 还原前像 ${result.preRestoreImagePath}（${result.error}）`;
          setRestoreBanner(msg);
          toast.error(msg);
        } else {
          // unknown_journal_persist_failed 等未知/非终态结果：自动触发一次 pcc.tx.get 对账
          const unknownTxId = extractUnknownTxId(result, opId);
          if (unknownTxId) {
            restoreDraftTxRef.current = { txId: unknownTxId, snapshot, draft };
            return await reconcileRestoreTx(
              unknownTxId,
              snapshot.targetId,
              targetDisplayName,
              `还原终态日志写盘未确认（源快照：${result.sourceSnapshotPath}）：${result.error}`,
            );
          } else {
            const msg = `需人工恢复：源快照 ${result.sourceSnapshotPath} ｜ 还原前像 ${result.preRestoreImagePath}（${result.error}）`;
            setRestoreBanner(msg);
            toast.error(msg);
          }
        }
      } catch (err) {
        const unknownTxId = extractUnknownTxId(err, opId);
        if (unknownTxId) {
          restoreDraftTxRef.current = { txId: unknownTxId, snapshot, draft };
          return await reconcileRestoreTx(
            unknownTxId,
            snapshot.targetId,
            targetDisplayName,
            err instanceof Error ? `还原请求返回超时或未知态：${err.message}` : "还原请求超时或连接中断",
          );
        }
        const msg = err instanceof Error ? err.message : "执行还原失败";
        setRestoreBanner(msg);
        toast.error(msg);
      } finally {
        setDiagBusyAction(null);
      }
      return false;
    },
    [notifyDraftCommitted, reconcileRestoreTx, refreshAll, restoreTarget, toast],
  );

  const handleRetryStart = useCallback(async () => { // 重试绑定或重启本地网关
    setDiagBusyAction("restart");
    try {
      const next = await restartRuntime({});
      setRuntimeStatus(next);
      if (next.ready) {
        toast.show(`本地数据面已监听 ${next.bindHost}:${next.activePort}`, { variant: "success" });
      } else {
        toast.error(next.errorMessage ?? "端口仍被占用，请在 Settings 中修改端口");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重启本地数据面失败");
    } finally {
      setDiagBusyAction(null);
    }
  }, [restartRuntime, toast]);

  const handleRotateToken = useCallback(async () => { // 轮换本地数据面 Bearer Token 并刷新运行态
    setDiagBusyAction("rotate");
    try {
      const res = await rotateGatewayToken({});
      toast.show(`已轮换本地网关 Token（纪元 #${res.epoch}）`, { variant: "success" });
      await refreshAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "轮换网关 Token 失败");
    } finally {
      setDiagBusyAction(null);
    }
  }, [refreshAll, rotateGatewayToken, toast]);

  const takenOverCount = useMemo(() => targets.filter((t) => t.status === "TakenOver").length, [targets]); // 统计已接管数量供第 2 Tab 徽标展示
  const activeTabMeta = ORDERED_TABS.find((item) => item.def.id === activeTab) ?? ORDERED_TABS[0]; // 解析当前激活 Tab
  const ActiveTabComponent = activeTabMeta.def.Component;

  const portDisplay = runtimeStatus.ready
    ? `${runtimeStatus.bindHost}:${runtimeStatus.activePort}`
    : `${runtimeStatus.bindHost}:${runtimeStatus.configuredPort}`;

  const handleCopyGatewayAddress = useCallback(() => { // 网关就绪时一键复制回环监听地址
    void copyText(portDisplay)
      .then(() => {
        if (!mountedRef.current) return;
        setGatewayCopied(true);
        toast.show(`已复制网关地址 ${portDisplay}`, { variant: "success" });
        if (gatewayCopyTimerRef.current !== null) {
          clearTimeout(gatewayCopyTimerRef.current);
        }
        gatewayCopyTimerRef.current = setTimeout(() => {
          if (!mountedRef.current) return;
          setGatewayCopied(false);
          gatewayCopyTimerRef.current = null;
        }, 1500);
      })
      .catch(() => {
        if (!mountedRef.current) return;
        toast.error("复制网关地址失败，请手动复制");
      });
  }, [portDisplay, toast]);

  const gatewayStatusTone = shellInitializing ? "muted" : runtimeStatus.ready ? "success" : "danger";
  const gatewayStatusLabel = shellInitializing
    ? isCompact
      ? "连接中…"
      : "正在连接网关…"
    : runtimeStatus.ready
      ? isCompact
        ? `运行中 :${runtimeStatus.activePort}`
        : `网关运行中 · ${portDisplay}`
      : isCompact
        ? `未就绪 :${runtimeStatus.configuredPort}`
        : `网关未就绪 · ${portDisplay}`;

  const renderTabItems = () =>
    ORDERED_TABS.map(({ def, displayTitle }) => {
      const selected = activeTab === def.id;
      const takeoverBadgeText = `${takenOverCount}/${targets.length || 7}`;
      return (
        <Pressable
          key={def.id}
          testID={`pcc-tab-${def.id}`}
          accessibilityRole="tab"
          accessibilityState={{ selected }}
          onPress={() => setActiveTab(def.id)}
          style={({ pressed }) => [
            shellStyles.tabNavItem,
            {
              borderBottomColor: selected ? theme.colors.accent : "transparent",
              opacity: pressed ? 0.78 : 1,
            },
          ]}
        >
          <Icon
            name={def.icon}
            size={14}
            color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
          />
          <Text
            numberOfLines={1}
            style={[
              shellStyles.tabNavLabel,
              selected && shellStyles.tabNavLabelActive,
              { color: selected ? theme.colors.accent : theme.colors.foregroundMuted },
            ]}
          >
            {displayTitle}
          </Text>
          {def.id === "takeover" ? (
            <View
              style={[
                shellStyles.tabNavBadge,
                { backgroundColor: selected ? derived.tintAccent : theme.colors.surface2 },
              ]}
            >
              <Text
                style={[
                  shellStyles.tabNavBadgeText,
                  { color: selected ? theme.colors.accent : theme.colors.foregroundMuted },
                ]}
              >
                {takeoverBadgeText}
              </Text>
            </View>
          ) : null}
        </Pressable>
      );
    });

  return (
    <View
      testID="pcc-control-center-screen"
      style={[shellStyles.root, { backgroundColor: theme.colors.surface0 }]}
    >
      {/* 1. 吸顶顶栏 + 一体化 5-Tab 下划线导航条（单条弱分隔线，去除外层套娃边框） */}
      <View
        style={[
          shellStyles.stickyShell,
          { backgroundColor: theme.colors.surface0, borderBottomColor: derived.borderSubtle },
        ]}
      >
        <View style={isCompact ? shellStyles.topbarCompact : shellStyles.topbar}>
          <View style={shellStyles.titleGroup}>
            <View style={[shellStyles.brandIconWrap, { backgroundColor: derived.tintAccent }]}>
              <Icon name="SlidersHorizontal" size={14} color={theme.colors.accent} />
            </View>
            <Text numberOfLines={1} style={[shellStyles.shellTitleText, { color: theme.colors.foreground }]}>
              Paseo Control Center
            </Text>
            <StatusPill
              testID="pcc-runtime-status-pill"
              theme={theme}
              tone={gatewayStatusTone}
              label={gatewayStatusLabel}
              trailing={
                !shellInitializing && runtimeStatus.ready ? (
                  <Pressable
                    testID="pcc-copy-gateway-btn"
                    accessibilityRole="button"
                    accessibilityLabel={`复制网关地址 ${portDisplay}`}
                    onPress={handleCopyGatewayAddress}
                    {...(Platform.OS === "web" ? ({ title: `复制 ${portDisplay}` } as Record<string, unknown>) : undefined)}
                    style={({ pressed }) => [
                      shellStyles.copyInlineBtn,
                      { opacity: pressed ? 0.65 : 0.85 },
                    ]}
                  >
                    <Icon
                      name={gatewayCopied ? "Check" : "Copy"}
                      size={11}
                      color={theme.colors.statusSuccess}
                    />
                  </Pressable>
                ) : undefined
              }
            />
          </View>

          <View style={shellStyles.actionRow}>
            <IconActionButton
              testID="pcc-diagnostics-btn"
              theme={theme}
              icon="Activity"
              label={!isCompact ? "安全与诊断" : undefined}
              accessibilityLabel="安全与诊断"
              onPress={() => setDiagnosticsOpen(true)}
            />

            <IconActionButton
              testID="pcc-refresh-btn"
              theme={theme}
              icon="RefreshCw"
              label={!isCompact ? (refreshing ? "刷新中..." : "刷新") : undefined}
              accessibilityLabel="刷新"
              onPress={() => {
                void handleManualRefresh(); // 顶栏唯一统一刷新入口（同步清理旧还原对账提示）
              }}
            />

            {!isCompact && (
              <Pressable
                testID="pcc-quick-import-btn"
                accessibilityRole="button"
                onPress={() => setQuickImportOpen(true)}
                style={({ pressed }) => [
                  shellStyles.secondaryCtaButton,
                  {
                    borderColor: derived.borderStrong,
                    backgroundColor: theme.colors.surface1,
                    opacity: pressed ? 0.8 : 1,
                  },
                ]}
              >
                <Icon name="Download" size={14} color={theme.colors.foreground} />
                <Text style={[shellStyles.buttonText, { color: theme.colors.foreground }]}>导入配置</Text>
              </Pressable>
            )}
          </View>
        </View>

        {isCompact && (
          <View style={shellStyles.topbarCompactCtaWrap}>
            <Pressable
              testID="pcc-quick-import-btn"
              accessibilityRole="button"
              onPress={() => setQuickImportOpen(true)}
              style={({ pressed }) => [
                shellStyles.secondaryCtaButton,
                shellStyles.secondaryCtaButtonCompact,
                {
                  borderColor: derived.borderStrong,
                  backgroundColor: theme.colors.surface1,
                  opacity: pressed ? 0.8 : 1,
                },
              ]}
            >
              <Icon name="Download" size={15} color={theme.colors.foreground} />
              <Text style={[shellStyles.buttonText, { color: theme.colors.foreground, fontSize: 13 }]}>
                从本地工具导入配置
              </Text>
            </Pressable>
          </View>
        )}

        {/* 2. 一体化 5-Tab 下划线导航栏（紧凑端单行横向滚动，不折行） */}
        {isCompact ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            accessibilityRole="tablist"
            contentContainerStyle={shellStyles.tabNavScrollContent}
          >
            {renderTabItems()}
          </ScrollView>
        ) : (
          <View accessibilityRole="tablist" style={shellStyles.tabNavBar}>
            {renderTabItems()}
          </View>
        )}
      </View>

      {/* 3. 下方独立滚动内容区 */}
      <ScrollView
        style={shellStyles.contentScroll}
        contentContainerStyle={isCompact ? shellStyles.contentScrollInnerCompact : shellStyles.contentScrollInner}
      >
        {/* 端口冲突或 Vault 故障软底色横幅（保留稳定 testID: pcc-port-conflict-banner） */}
        {!shellInitializing && (runtimeStatus.portConflict || runtimeStatus.errorCode !== null) && (
          <View
            testID="pcc-port-conflict-banner"
            accessibilityRole="alert"
            style={[
              shellStyles.softBanner,
              {
                borderColor: withAlpha(
                  theme.colors.statusDanger,
                  derived.isDark ? 0.36 : 0.28,
                  theme.colors.statusDanger,
                ),
                backgroundColor: derived.tintDanger,
              },
            ]}
          >
            <View style={shellStyles.bannerRow}>
              <View style={shellStyles.titleGroup}>
                <Icon name="AlertTriangle" size={16} color={theme.colors.statusDanger} />
                <Text style={[shellStyles.sectionTitle, { color: theme.colors.statusDanger }]}>
                  运行异常 [{runtimeStatus.errorCode ?? "UNKNOWN"}]
                </Text>
              </View>
              <Pressable
                testID="pcc-retry-start-btn"
                accessibilityRole="button"
                onPress={() => {
                  void handleRetryStart();
                }}
                style={({ pressed }) => [
                  shellStyles.button,
                  {
                    borderColor: withAlpha(
                      theme.colors.statusDanger,
                      derived.isDark ? 0.45 : 0.35,
                      theme.colors.statusDanger,
                    ),
                    backgroundColor: theme.colors.surface1,
                    opacity: pressed ? 0.8 : 1,
                  },
                ]}
              >
                <Text style={[shellStyles.buttonText, { color: theme.colors.statusDanger }]}>重试绑定</Text>
              </Pressable>
            </View>
            <Text style={[shellStyles.subtitleText, { color: theme.colors.foreground }]}>
              {runtimeStatus.errorMessage ?? "端口被占用或凭据库受阻，请打开 Paseo Settings → Control Center 修改端口或排查权限。"}
            </Text>
          </View>
        )}

        {/* 4. 当前激活 Tab 面板主体（向全部 5 个子 Tab 透传真实 layout） */}
        {activeTab === "takeover" ? (
          <TakeoverTab
            theme={theme}
            layout={layout}
            runtimeStatus={runtimeStatus}
            onRefreshRuntime={() => {
              void handleManualRefresh();
            }}
            registerRefresh={registerActiveTabRefresh}
            targets={targets}
            snapshots={snapshots}
            binaryStatuses={binaryStatuses}
            takeoverSuccessBanner={takeoverSuccessBanner}
            onDismissTakeoverSuccess={() => setTakeoverSuccessBanner(null)}
            restoreBanner={restoreBanner}
            restoreTxReconcile={restoreTxReconcile}
            onReconcileRestoreTx={(txId) => {
              void reconcileRestoreTx(
                txId,
                restoreTxReconcileRef.current.targetId,
                restoreTxTargetNameRef.current,
              );
            }}
            onDismissRestoreBanner={handleDismissRestoreBanner}
            committedDraftSignal={committedDraftSignal}
            onPreviewTakeover={openTakeoverModal}
            onRestoreTarget={(target, snap, draft) => handleRestoreBySnapshot(target.displayName, snap, draft)}
          />
        ) : (
          <ActiveTabComponent
            theme={theme}
            layout={layout}
            runtimeStatus={runtimeStatus}
            onRefreshRuntime={() => {
              void refreshAll();
            }}
            registerRefresh={registerActiveTabRefresh}
            onOpenQuickImport={() => setQuickImportOpen(true)} // 向子 Tab 传递单一快速导入弹窗开启回调
          />
        )}
      </ScrollView>

      {/* 5. 按需打开的「安全与运行诊断」抽屉弹窗 */}
      <DiagnosticsDrawerModal
        open={diagnosticsOpen}
        theme={theme}
        runtimeStatus={runtimeStatus}
        targets={targets}
        snapshots={snapshots}
        busyAction={diagBusyAction}
        onRestartRuntime={handleRetryStart}
        onRotateToken={handleRotateToken}
        onRestoreSnapshot={(snap) => {
          const matchedTarget = targets.find((item) => item.targetId === snap.targetId);
          void handleRestoreBySnapshot(matchedTarget?.displayName ?? snap.targetId, snap);
        }}
        onClose={() => setDiagnosticsOpen(false)}
      />

      {/* 6. 跨工具快速导入弹窗 */}
      <QuickImportModal
        open={quickImportOpen}
        theme={theme}
        compact={isCompact}
        layout={layout}
        onImported={() => {
          void refreshAll();
        }}
        onClose={() => setQuickImportOpen(false)}
      />

      {/* 7. 升级版三步向导接管预览与二次确认弹窗（含 P3-B2 事务对账状态与手动重查回调） */}
      <TakeoverModal
        open={modalTarget !== null}
        theme={theme}
        target={modalTarget}
        binaryStatus={modalTarget ? (binaryStatuses[modalTarget.targetId] ?? null) : null}
        selectedDimensions={modalState.selectedDimensions}
        settings={modalState.settings}
        preview={modalState.preview}
        loading={modalState.previewLoading || modalState.submitting}
        staleDetected={modalState.staleDetected}
        errorMessage={modalState.errorMessage}
        txReconcile={modalState.txReconcile}
        onToggleDimension={handleToggleDimension}
        onRetryPreview={handleRetryPreview}
        onReconcileTx={(txId) => {
          void reconcileTakeoverTx(txId);
        }}
        onRefreshTargets={() => {
          void refreshAll();
        }}
        onConfirm={() => {
          void handleConfirmTakeover();
        }}
        onClose={() => {
          const closed = takeoverModalReducer(modalStateRef.current, { type: "CLOSE" });
          modalStateRef.current = closed;
          setModalState(closed);
          setModalTarget(null);
        }}
      />
    </View>
  );
}
