import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、引用与副作用钩子
import { Platform, Pressable, Text, useWindowDimensions, View } from "react-native"; // 引入 React Native 核心组件与窗口尺寸响应式钩子
import { useRpc, useSubscription, type PluginScreenProps } from "@getpaseo/plugin/client"; // 引入 Paseo 客户端 RPC、订阅与 Screen 属性类型
import { Icon, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui"; // 引入宿主 UI 控件与剪贴板能力
import { DEFAULT_GATEWAY_PORT, LOCALHOST_BIND_HOST } from "../../shared/constants"; // 引入默认端口与回环地址常量
import {
  cliPreviewTakeoverRpc,
  cliRestoreRpc,
  cliScanRpc,
  cliSnapshotsRpc,
  cliTakeoverRpc,
  eventsStreamSubscription,
  runtimeRestartRpc,
  runtimeRotateTokenRpc,
  runtimeStatusRpc,
} from "../../shared/rpc"; // 引入核心管理面 RPC 与事件流契约
import type {
  ClientTabDefinition,
  PreviewTakeoverResult,
  RuntimeStatusView,
  SnapshotSummary,
  TabId,
  TakeoverDimension,
  TargetInspection,
} from "../../shared/types"; // 引入共享领域类型
import { tabDefinition as hooksTab } from "../tabs/hooks"; // 引入第 5 Tab Hooks
import { tabDefinition as mcpTab } from "../tabs/mcp"; // 引入第 3 Tab MCP 服务
import { tabDefinition as providersTab } from "../tabs/providers"; // 引入第 1 Tab 模型与路由
import { tabDefinition as skillsTab } from "../tabs/skills"; // 引入第 4 Tab Skills
import { TakeoverTab, tabDefinition as takeoverTab } from "../tabs/takeover"; // 引入第 2 Tab 工具接管专页
import { DiagnosticsDrawerModal } from "./DiagnosticsDrawerModal"; // 引入顶栏安全与诊断抽屉弹窗
import { IconActionButton, StatusPill } from "./primitives"; // 引入 T01 公共无重描边 UI 原语
import { QuickImportModal } from "./QuickImportModal"; // 引入跨工具快速导入弹窗
import { createShellRefreshController, type TabRefreshHandler } from "./shell-refresh-controller"; // 引入统一刷新与竞态控制器
import { shellStyles } from "./styles"; // 引入基于 tokens.ts 的共享壳层样式
import {
  buildTakeoverSubmitPayload,
  createInitialTakeoverModalState,
  takeoverModalReducer,
} from "./takeover-preview-state"; // 引入接管预览纯状态机与防并发守卫
import { TakeoverModal } from "./TakeoverModal"; // 引入升级版接管预览与确认弹窗
import { derivePccTheme, withAlpha } from "./theme-derive"; // 引入亮/暗动态派生色引擎
import { getWebDomGlobals, isCompactViewport, normalizeTabId, resolveControlCenterTab } from "./tokens"; // 引入视口断点、深链归一化与 Web 查询参数兜底解析工具
import { usePccWebStyles } from "./web-styles"; // 引入受严格三门禁保护的 Web CSS 渐进增强钩子

// 改动原因：按方案 A 重构 ControlCenterScreen 为精简顶栏 + 5-Tab 导航 + 统一刷新分发 + 诊断抽屉 + 独立 TakeoverTab；业务背景：消除各 Tab 底部常驻 6 卡矩阵与折叠诊断栏负担并防止刷新/预览慢回包竞态（03 §6.2 / T03）；影响范围：client/shell/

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
  const previewTakeover = useRpc(cliPreviewTakeoverRpc); // 预览接管差异 RPC
  const confirmTakeover = useRpc(cliTakeoverRpc); // 执行确认接管 RPC
  const restoreTarget = useRpc(cliRestoreRpc); // 执行一键还原 RPC
  const fetchSnapshots = useRpc(cliSnapshotsRpc); // 拉取历史快照列表 RPC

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
  const [refreshing, setRefreshing] = useState(false); // 顶栏统一刷新加载态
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

  // 使用纯状态机管理接管预览弹窗，确保单调 previewOpId 与 PREVIEW_STALE 重预览锁定闭环
  const [modalState, setModalState] = useState(() => createInitialTakeoverModalState());
  const modalStateRef = useRef(modalState);
  modalStateRef.current = modalState;
  const [modalTarget, setModalTarget] = useState<TargetInspection | null>(null); // 当前弹窗目标对象元数据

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

  const refreshAll = useCallback(async () => { // 顶栏唯一刷新按钮入口：刷新壳层并分发当前激活 Tab 加载器
    await refreshController.refresh(activeTabRef.current);
  }, [refreshController]);

  useEffect(() => { // 挂载时触发首屏壳层只读扫描，卸载时作废未完成请求
    void refreshController.refresh(activeTabRef.current, { includeTab: false });
    return () => {
      refreshController.invalidate();
    };
  }, [refreshController]);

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

  const executePreviewRequest = useCallback( // 带单调 previewOpId 守卫的预览 RPC 请求执行器
    async (targetId: TargetInspection["targetId"], dims: TakeoverDimension[]) => {
      if (dims.length === 0) return; // 未勾选任何维度时不发请求
      const nextState = takeoverModalReducer(modalStateRef.current, { type: "BEGIN_PREVIEW" });
      modalStateRef.current = nextState;
      setModalState(nextState);
      const opId = nextState.previewOpId;

      try {
        const res: PreviewTakeoverResult = await previewTakeover({ targetId, dimensions: dims });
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

  const openTakeoverModal = useCallback( // 打开单目标接管预览弹窗并触发首轮脱敏预览
    (target: TargetInspection) => {
      const dims = [...target.applicableDimensions]; // 默认勾选全部适用维度
      const opened = takeoverModalReducer(modalStateRef.current, {
        type: "OPEN",
        targetId: target.targetId,
        dimensions: dims,
      });
      modalStateRef.current = opened;
      setModalState(opened);
      setModalTarget(target);
      void executePreviewRequest(target.targetId, dims);
    },
    [executePreviewRequest],
  );

  const handleToggleDimension = useCallback( // 切换接管维度并实时重算预览（保留防乱序守卫）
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
        void executePreviewRequest(modalTarget.targetId, nextDims);
      }
    },
    [executePreviewRequest, modalTarget],
  );

  const handleRetryPreview = useCallback(() => { // PREVIEW_STALE 时原地点击「重新预览」，保留勾选维度并递增 previewOpId
    if (!modalTarget) return;
    const dims = [...modalStateRef.current.selectedDimensions];
    if (dims.length === 0) return;
    void executePreviewRequest(modalTarget.targetId, dims);
  }, [executePreviewRequest, modalTarget]);

  const handleConfirmTakeover = useCallback(async () => { // 显式确认执行接管事务（按新旧服务端自适应透传 planFingerprint）
    const current = modalStateRef.current;
    if (!modalTarget) return;
    const opId = createClientOpId(`takeover-${modalTarget.targetId}`);
    const payload = buildTakeoverSubmitPayload(current, opId);
    if (!payload) return;

    const submittingState = takeoverModalReducer(current, { type: "BEGIN_SUBMIT" });
    modalStateRef.current = submittingState;
    setModalState(submittingState);

    try {
      const result = await confirmTakeover(payload);
      if (result.status === "committed") {
        toast.show(`已接管 ${modalTarget.displayName}（快照 ${result.snapshotId}）`, { variant: "success" });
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
      } else {
        const failed = takeoverModalReducer(modalStateRef.current, {
          type: "SUBMIT_FAILED",
          message: `需核对或人工恢复（快照路径：${result.snapshotPath}）：${result.error}`,
        });
        modalStateRef.current = failed;
        setModalState(failed);
      }
    } catch (err) {
      const failed = takeoverModalReducer(modalStateRef.current, {
        type: "SUBMIT_FAILED",
        message: err instanceof Error ? err.message : "执行接管事务失败",
      });
      modalStateRef.current = failed;
      setModalState(failed);
    }
  }, [confirmTakeover, modalTarget, refreshAll, toast]);

  const handleRestoreBySnapshot = useCallback( // 执行双前像一键还原（供 TakeoverTab 与诊断抽屉共用）
    async (targetDisplayName: string, snapshot: SnapshotSummary) => {
      setDiagBusyAction(snapshot.snapshotId);
      try {
        const opId = createClientOpId(`restore-${snapshot.targetId}`);
        const result = await restoreTarget({ opId, snapshotId: snapshot.snapshotId });
        if (result.status === "restored") {
          const msg = `${targetDisplayName} 已按源快照 ${result.sourceSnapshotId} 还原（前像 ${result.preRestoreImageId}）`;
          setRestoreBanner(msg);
          toast.show(msg, { variant: "success" });
          await refreshAll();
        } else if (result.status === "idempotent") {
          const msg = `${targetDisplayName} 当前配置已与源快照 ${result.sourceSnapshotId} 完全一致（幂等跳过）`;
          setRestoreBanner(msg);
          toast.show(msg, { variant: "info" });
        } else if (result.status === "rejected") {
          const msg = `还原被拒绝 [${result.code}]：${result.message}`;
          setRestoreBanner(msg);
          toast.error(msg);
        } else if (result.status === "rolled_back_to_pre_restore") {
          const msg = `还原失败并已自动回滚至还原前像 ${result.preRestoreImageId}：${result.error}`;
          setRestoreBanner(msg);
          toast.error(msg);
        } else {
          const msg = `需人工恢复：源快照 ${result.sourceSnapshotPath} ｜ 还原前像 ${result.preRestoreImagePath}（${result.error}）`;
          setRestoreBanner(msg);
          toast.error(msg);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "执行还原失败";
        setRestoreBanner(msg);
        toast.error(msg);
      } finally {
        setDiagBusyAction(null);
      }
    },
    [refreshAll, restoreTarget, toast],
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
      const takeoverBadgeText = `${takenOverCount}/${targets.length || 6}`;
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
                void refreshAll(); // 顶栏唯一统一刷新入口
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
              void refreshAll();
            }}
            registerRefresh={registerActiveTabRefresh}
            targets={targets}
            snapshots={snapshots}
            restoreBanner={restoreBanner}
            onPreviewTakeover={openTakeoverModal}
            onRestoreTarget={(target, snap) => handleRestoreBySnapshot(target.displayName, snap)}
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
          return handleRestoreBySnapshot(matchedTarget?.displayName ?? snap.targetId, snap);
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

      {/* 7. 升级版接管预览与二次确认弹窗 */}
      <TakeoverModal
        open={modalTarget !== null}
        theme={theme}
        target={modalTarget}
        selectedDimensions={modalState.selectedDimensions}
        preview={modalState.preview}
        loading={modalState.previewLoading || modalState.submitting}
        staleDetected={modalState.staleDetected}
        errorMessage={modalState.errorMessage}
        onToggleDimension={handleToggleDimension}
        onRetryPreview={handleRetryPreview}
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
