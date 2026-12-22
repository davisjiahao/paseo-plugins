// 改动原因：新增 MRA-002 T3 独立工作区规划与建仓进度面板组件；业务背景：承接 AI 建区秒建跳转与侧栏状态徽标点击，提供五阶段实时状态恢复、提案微调、纯外链解锁、后台建仓进度/取消、失败重试、放弃空多仓及完成后 Lead/Changes 联动；影响范围：index.client.tsx、MultiRepoChangesPanel.tsx、MultiRepoSidebar.tsx
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as pluginClient from "@getpaseo/plugin/client";
import {
  usePaseo,
  useRpc,
  useSubscription,
  useWorkspace,
  useWorkspaces,
  type PluginHostSummary,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  approveAndCommitPlanRpc,
  cancelBatchAttachRpc,
  getPlanningStateRpc,
  retryPlanningSessionRpc,
  supplementPlanningRequirementRpc,
  watchPlanningProgressSubscription,
} from "../../shared/rpc";
import type {
  BatchProgressStepStatus,
  PlanSource,
  PlanningProgressEvent,
  RepoRole,
  RepoSourceKind,
  UnlockPlanningSessionOutput,
  WorkspacePlanRepo,
  WorkspacePlanningPhase,
} from "../../shared/schema";
import { MULTI_REPO_WORKSPACES_QUERY_KEY } from "../changes/diff-model";
import { resolveCurrentHostId } from "../sidebar/sidebar-model";
import { AbandonEmptyWorkspaceModal } from "./AbandonEmptyWorkspaceModal";
import { SkipProvisionUnlockModal } from "./SkipProvisionUnlockModal";
import {
  beginPlanningMutation,
  beginPlanningRefresh,
  createPlanningPanelSyncState,
  derivePlanningPanelActions,
  extractRequirementPreview,
  reconcilePlanningMutationResult,
  reconcilePlanningProgressEvent,
  reconcilePlanningRefreshResult,
  resetPlanningPanelSyncState,
  shouldAcceptPlanningRefreshError,
  shouldRoutePlanningToScreen,
  syncDraftReposWithPlanVersion,
  togglePlanRepoSelected,
  updatePlanRepoField,
  validateDraftPlanReposForCommit,
  type PlanningPanelSyncState,
  type WorkspacePlanningViewState,
} from "./ai-workspace-model";

const EMPTY_HOSTS: readonly PluginHostSummary[] = [];
const useSafeHosts: () => readonly PluginHostSummary[] =
  typeof (pluginClient as { useHosts?: unknown }).useHosts === "function"
    ? (pluginClient as unknown as { useHosts: () => readonly PluginHostSummary[] }).useHosts
    : () => EMPTY_HOSTS;

const PHASE_LABELS: Readonly<Record<WorkspacePlanningPhase, string>> = {
  planning: "规划中",
  proposal_ready: "待确认",
  provisioning: "准备中",
  failed: "失败",
  ready: "已就绪",
};

const STEP_STATUS_LABELS: Readonly<Record<BatchProgressStepStatus, string>> = {
  pending: "等待中",
  cloning: "克隆中",
  attaching: "建 Worktree 中",
  done: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

const REPO_ROLE_OPTIONS: ReadonlyArray<{ readonly value: RepoRole; readonly label: string }> = [
  { value: "write", label: "写主权" },
  { value: "reference", label: "只读参考" },
  { value: "downstream-verify", label: "下游回归" },
];

const SOURCE_KIND_LABELS: Readonly<Record<RepoSourceKind, string>> = {
  registered: "已注册本地仓",
  local_unregistered: "本地未注册仓",
  remote_clone: "远端待克隆",
  unresolved: "待补全来源",
};

const PLAN_SOURCE_LABELS: Readonly<Record<PlanSource, string>> = {
  service_map: "来源：服务地图",
  ontology: "来源：领域本体",
  hybrid: "来源：服务地图 + 本体",
  local_index: "来源：本地索引回退",
};

const PLANNING_STEPPER_ITEMS = [
  { num: 1, label: "只读规划" },
  { num: 2, label: "确认方案" },
  { num: 3, label: "准备仓库" },
  { num: 4, label: "开始开发" },
] as const;

const LONG_REASON_THRESHOLD = 90;

export interface MultiRepoPlanningPanelProps extends PluginSurfaceProps {
  /** 目标工作区 ID */
  readonly workspaceId: string;
  /** 可选打开多仓 Changes / Diff 面板回调（ready 阶段引导入口） */
  readonly onOpenChangesPanel?: (workspaceId: string) => void;
  /** 可选跳转新建工作区屏幕回调 */
  readonly onOpenCreateScreen?: () => void;
}

/**
 * MRA-002 独立工作区规划面板：
 * - 挂载与切回工作区时自动调用 `getPlanningStateRpc` + `watchPlanningProgressSubscription` 恢复权威状态；
 * - 严格持有 `mountedRef` 与 `activeWorkspaceIdRef` 防卸载后写状态及切仓事件串台；
 * - 完整覆盖 `planning` / `proposal_ready` / `provisioning` / `failed` / `ready` 五阶段交互。
 */
export function MultiRepoPlanningPanel({
  workspaceId,
  host,
  layout,
  theme,
  navigation,
  onOpenChangesPanel,
  onOpenCreateScreen,
}: MultiRepoPlanningPanelProps) {
  const paseo = usePaseo();
  const toast = useToast();
  const queryClient = useQueryClient();
  const configuredHosts = useSafeHosts();

  // 绑定目标主机工作区引用以便读取实时标题
  const hostWorkspaceRefs = useWorkspaces({ hosts: [host.id] });
  const workspaceRef = useMemo(
    () => hostWorkspaceRefs.find((ref) => ref.id === workspaceId) ?? null,
    [hostWorkspaceRefs, workspaceId],
  );
  const workspaceDisplayName = useWorkspace(
    workspaceRef ?? workspaceId,
    (ws) => (ws.hostId === host.id ? ws.title?.trim() || ws.name || null : null),
  );

  const hostDirectoryQuery = useQuery({
    queryKey: ["multiRepo", "hostDirectory"],
    queryFn: async () => {
      if (typeof paseo.hosts?.list !== "function") return null;
      return paseo.hosts.list();
    },
    staleTime: 60_000,
  });
  const currentHostId = useMemo(
    () =>
      resolveCurrentHostId({
        selfServerId: hostDirectoryQuery.data?.self?.serverId ?? null,
        hosts: hostDirectoryQuery.data?.hosts ?? configuredHosts,
      }),
    [configuredHosts, hostDirectoryQuery.data],
  );
  const isCurrentHost = Boolean(currentHostId) && host.id === currentHostId;

  const getPlanningState = useRpc(getPlanningStateRpc);
  const supplementRequirement = useRpc(supplementPlanningRequirementRpc);
  const approveAndCommitPlan = useRpc(approveAndCommitPlanRpc);
  const cancelBatchAttach = useRpc(cancelBatchAttachRpc);
  const retryPlanningSession = useRpc(retryPlanningSessionRpc);

  const [viewState, setViewState] = useState<WorkspacePlanningViewState | null>(null);
  const [draftPlan, setDraftPlan] = useState<{
    readonly planVersion: number;
    readonly repos: readonly WorkspacePlanRepo[];
  } | null>(null);
  const [supplementText, setSupplementText] = useState("");
  const [manualOverrideConfirmed, setManualOverrideConfirmed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [abandoned, setAbandoned] = useState(false);
  const [abandonModalOpen, setAbandonModalOpen] = useState(false);
  const [unlockModalOpen, setUnlockModalOpen] = useState(false);
  const [originalReqExpanded, setOriginalReqExpanded] = useState(false);
  const [supplementExpanded, setSupplementExpanded] = useState(false);
  const [expandedReasons, setExpandedReasons] = useState<Readonly<Record<string, boolean>>>({});
  const [expandedServiceMeta, setExpandedServiceMeta] = useState<Readonly<Record<string, boolean>>>({});

  // 卸载守卫、切仓防串态与纯状态协调快照：分离初始化查询序号与已初始化态变更序号（QA + CR P1-4）
  const mountedRef = useRef(true);
  const activeWorkspaceIdRef = useRef(workspaceId);
  activeWorkspaceIdRef.current = workspaceId;
  const syncStateRef = useRef<PlanningPanelSyncState>(createPlanningPanelSyncState(workspaceId));

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshState = useCallback(async () => {
    const reqWorkspaceId = workspaceId;
    if (!reqWorkspaceId || !isCurrentHost) return;
    const { nextState: pendingState, request } = beginPlanningRefresh(syncStateRef.current);
    syncStateRef.current = pendingState;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await getPlanningState({ workspaceId: reqWorkspaceId });
      if (!mountedRef.current || activeWorkspaceIdRef.current !== reqWorkspaceId) {
        return;
      }
      // 仅当自身为最新查询且未在等待期间被已初始化态推送/操作超越时才落盘
      const reconciled = reconcilePlanningRefreshResult(syncStateRef.current, request, res);
      if (!reconciled.applied) {
        return;
      }
      syncStateRef.current = reconciled.nextState;
      setViewState(reconciled.nextState.viewState);
      setLoadError(null);
      setDraftPlan((prev) => syncDraftReposWithPlanVersion(prev, res.meta.pendingPlan));
      setManualOverrideConfirmed(Boolean(res.meta.pendingPlan?.manualOverrideConfirmed));
      // 刷新成功时同步失效侧栏多仓列表缓存，避免 staleTime 内徽标滞后于最新权威阶段
      void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
    } catch (err) {
      if (
        !mountedRef.current ||
        activeWorkspaceIdRef.current !== reqWorkspaceId ||
        !shouldAcceptPlanningRefreshError(syncStateRef.current, request)
      ) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      setLoadError(message);
      if (syncStateRef.current.hasInitialized) {
        toast.error(`刷新规划状态失败：${message}`);
      }
    } finally {
      if (
        mountedRef.current &&
        activeWorkspaceIdRef.current === reqWorkspaceId &&
        syncStateRef.current.refreshEpoch === request.refreshEpoch
      ) {
        setLoading(false);
      }
    }
  }, [getPlanningState, isCurrentHost, queryClient, toast, workspaceId]);

  // 切换工作区或主机就绪时重置协调快照并重新拉取权威规划状态
  useEffect(() => {
    syncStateRef.current = resetPlanningPanelSyncState(syncStateRef.current, workspaceId);
    setViewState(null);
    setDraftPlan(null);
    setSupplementText("");
    setManualOverrideConfirmed(false);
    setLoadError(null);
    setBusyAction(null);
    setAbandoned(false);
    setAbandonModalOpen(false);
    setUnlockModalOpen(false);
    setOriginalReqExpanded(false);
    setSupplementExpanded(false);
    setExpandedReasons({});
    if (isCurrentHost && workspaceId) {
      void refreshState();
    } else if (!hostDirectoryQuery.isLoading) {
      setLoading(false);
    }
  }, [hostDirectoryQuery.isLoading, isCurrentHost, refreshState, workspaceId]);

  const subInput = useMemo(() => ({ workspaceId }), [workspaceId]);
  const handleProgressEvent = useCallback(
    (event: PlanningProgressEvent) => {
      if (!mountedRef.current || event.workspaceId !== activeWorkspaceIdRef.current) return;
      // 未初始化阶段绝不递增 mutationEpoch，避免首个 getPlanningState 回包被误丢弃造成面板永久空白
      const reconciled = reconcilePlanningProgressEvent(syncStateRef.current, event);
      if (reconciled.applied) {
        syncStateRef.current = reconciled.nextState;
        setViewState(reconciled.nextState.viewState);
        setLoadError(null);
        if (event.pendingPlan) {
          setDraftPlan((prev) => syncDraftReposWithPlanVersion(prev, event.pendingPlan));
          setManualOverrideConfirmed(Boolean(event.pendingPlan.manualOverrideConfirmed));
        }
      }
      if (
        event.type === "plan_updated" ||
        event.type === "completed" ||
        event.type === "cancelled" ||
        event.type === "failed"
      ) {
        void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
      }
    },
    [queryClient],
  );
  useSubscription(watchPlanningProgressSubscription, subInput, handleProgressEvent);

  const openAgentSession = useCallback(
    (agentId: string | undefined) => {
      if (!agentId) return;
      navigation?.openAgent({
        agentId,
        serverId: host.id,
      });
    },
    [host.id, navigation],
  );

  const activeDraftRepos = draftPlan?.repos ?? viewState?.meta.pendingPlan?.repos ?? [];
  const actions = useMemo(
    () => derivePlanningPanelActions(viewState, activeDraftRepos, manualOverrideConfirmed),
    [activeDraftRepos, manualOverrideConfirmed, viewState],
  );

  const handleRetrySession = useCallback(
    async (target: "planning" | "dev_lead") => {
      const reqWorkspaceId = workspaceId;
      if (busyAction) return;
      const mutationReq = beginPlanningMutation(syncStateRef.current);
      setBusyAction(`retry-${target}`);
      try {
        const res = await retryPlanningSession({ workspaceId: reqWorkspaceId, target });
        if (!mountedRef.current || activeWorkspaceIdRef.current !== reqWorkspaceId) return;
        const reconciled = reconcilePlanningMutationResult(syncStateRef.current, mutationReq, {
          planningPhase: res.meta.planningPhase ?? syncStateRef.current.viewState?.planningPhase ?? "planning",
          meta: res.meta,
        });
        if (reconciled.applied) {
          syncStateRef.current = reconciled.nextState;
          setViewState(reconciled.nextState.viewState);
        }
        void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
        toast.show(target === "planning" ? "已重新启动只读规划会话" : "已重新启动开发 Lead 会话", {
          variant: "success",
        });
      } catch (err) {
        if (!mountedRef.current) return;
        toast.error(err instanceof Error ? err.message : "重试会话失败");
      } finally {
        if (mountedRef.current) setBusyAction(null);
      }
    },
    [busyAction, queryClient, retryPlanningSession, toast, workspaceId],
  );

  const handleSupplementSubmit = useCallback(async () => {
    const reqWorkspaceId = workspaceId;
    const trimmed = supplementText.trim();
    if (!trimmed) {
      toast.error("请输入补充需求说明");
      return;
    }
    if (busyAction) return;
    const mutationReq = beginPlanningMutation(syncStateRef.current);
    setBusyAction("supplement");
    try {
      const res = await supplementRequirement({
        workspaceId: reqWorkspaceId,
        supplementedRequirementText: trimmed,
        expectedPlanVersion: viewState?.meta.pendingPlan?.planVersion,
      });
      if (!mountedRef.current || activeWorkspaceIdRef.current !== reqWorkspaceId) return;
      const reconciled = reconcilePlanningMutationResult(syncStateRef.current, mutationReq, {
        planningPhase: res.planningPhase,
        meta: res.meta,
      });
      if (reconciled.applied) {
        syncStateRef.current = reconciled.nextState;
        setViewState(reconciled.nextState.viewState);
        setDraftPlan((prev) => syncDraftReposWithPlanVersion(prev, res.meta.pendingPlan));
        setManualOverrideConfirmed(Boolean(res.meta.pendingPlan?.manualOverrideConfirmed));
      }
      setSupplementText("");
      void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
      toast.show(
        res.externalLinkBlocked
          ? "已保存补充需求，仍建议补充明确仓库信息或人工确认"
          : "已补充需求并解除外链阻断",
        { variant: "success" },
      );
    } catch (err) {
      if (!mountedRef.current) return;
      toast.error(err instanceof Error ? err.message : "补充需求失败");
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }, [
    busyAction,
    queryClient,
    supplementRequirement,
    supplementText,
    toast,
    viewState?.meta.pendingPlan?.planVersion,
    workspaceId,
  ]);

  const handleApproveAndCommit = useCallback(async () => {
    const reqWorkspaceId = workspaceId;
    if (busyAction) return;
    const validation = validateDraftPlanReposForCommit(activeDraftRepos);
    if (!validation.valid) {
      toast.error(validation.message ?? "请检查仓库配置");
      return;
    }
    // 发起前记录变更序号：若等待期间已有 completed/failed 等推送更新状态，绝不用迟到的 provisioning 回包覆盖终态（CR P1-4）
    const mutationReq = beginPlanningMutation(syncStateRef.current);
    setBusyAction("approve");
    try {
      const res = await approveAndCommitPlan({
        workspaceId: reqWorkspaceId,
        expectedPlanVersion: viewState?.meta.pendingPlan?.planVersion,
        repos: [...activeDraftRepos],
        manualOverrideConfirmed,
      });
      if (!mountedRef.current || activeWorkspaceIdRef.current !== reqWorkspaceId) return;
      const reconciled = reconcilePlanningMutationResult(syncStateRef.current, mutationReq, {
        planningPhase: res.planningPhase,
        meta: res.meta,
      });
      if (reconciled.applied) {
        syncStateRef.current = reconciled.nextState;
        setViewState(reconciled.nextState.viewState);
        toast.show("已确认方案，后台正在创建工作区仓库...", { variant: "info" });
      }
      void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
    } catch (err) {
      if (!mountedRef.current) return;
      toast.error(err instanceof Error ? err.message : "启动后台建仓失败");
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }, [
    activeDraftRepos,
    approveAndCommitPlan,
    busyAction,
    manualOverrideConfirmed,
    queryClient,
    toast,
    viewState?.meta.pendingPlan?.planVersion,
    workspaceId,
  ]);

  const handleCancelBatchAttach = useCallback(async () => {
    const reqWorkspaceId = workspaceId;
    if (busyAction) return;
    const mutationReq = beginPlanningMutation(syncStateRef.current);
    setBusyAction("cancel-batch");
    try {
      const res = await cancelBatchAttach({
        workspaceId: reqWorkspaceId,
        txnId: viewState?.meta.batchProgress?.txnId,
      });
      if (!mountedRef.current || activeWorkspaceIdRef.current !== reqWorkspaceId) return;
      const reconciled = reconcilePlanningMutationResult(syncStateRef.current, mutationReq, {
        planningPhase: res.planningPhase,
        meta: res.meta,
      });
      if (reconciled.applied) {
        syncStateRef.current = reconciled.nextState;
        setViewState(reconciled.nextState.viewState);
      }
      void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
      toast.show("已取消后台建仓并回退至待确认提案", { variant: "info" });
    } catch (err) {
      if (!mountedRef.current) return;
      toast.error(err instanceof Error ? err.message : "取消后台建仓失败");
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }, [
    busyAction,
    cancelBatchAttach,
    queryClient,
    toast,
    viewState?.meta.batchProgress?.txnId,
    workspaceId,
  ]);

  const handleUnlocked = useCallback(
    (res: UnlockPlanningSessionOutput) => {
      const mutationReq = beginPlanningMutation(syncStateRef.current);
      const reconciled = reconcilePlanningMutationResult(syncStateRef.current, mutationReq, {
        planningPhase: res.planningPhase,
        meta: res.meta,
      });
      if (reconciled.applied) {
        syncStateRef.current = reconciled.nextState;
        setViewState(reconciled.nextState.viewState);
      }
      void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
    },
    [queryClient],
  );

  if (hostDirectoryQuery.isLoading && !currentHostId) {
    return (
      <View style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
        <Loading />
      </View>
    );
  }

  if (!isCurrentHost) {
    return (
      <View style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
        <View
          style={[
            styles.emptyCard,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <Icon name="Bot" size={22} color={theme.colors.accent} />
          <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
            当前面板属于远端主机
          </Text>
          <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
            AI 规划与建仓面板仅对当前安装主机可用（面板 Host: {host.label || host.id}）。
          </Text>
        </View>
      </View>
    );
  }

  if (abandoned) {
    return (
      <View style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
        <View
          style={[
            styles.emptyCard,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <Icon name="CheckCircle2" size={22} color={theme.colors.statusSuccess} />
          <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
            空多仓工作区已放弃并清理
          </Text>
          <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
            你可以从侧边栏切换到其他工作区，或重新发起 AI 智能建区。
          </Text>
          {onOpenCreateScreen ? (
            <Pressable
              accessibilityRole="button"
              onPress={onOpenCreateScreen}
              style={[styles.primaryBtn, { backgroundColor: theme.colors.accent }]}
            >
              <Icon name="Plus" size={14} color={theme.colors.accentForeground} />
              <Text style={[styles.primaryBtnText, { color: theme.colors.accentForeground }]}>
                新建工作区
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    );
  }

  if (loading && !viewState) {
    return (
      <View style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
        <Loading />
      </View>
    );
  }

  if (loadError && !viewState) {
    return (
      <View style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
        <View
          style={[
            styles.emptyCard,
            { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <Icon name="AlertCircle" size={20} color={theme.colors.statusDanger} />
          <Text style={[styles.emptyTitle, { color: theme.colors.statusDanger }]}>
            读取工作区规划状态失败
          </Text>
          <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>{loadError}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => void refreshState()}
            style={[styles.secondaryBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
          >
            <Icon name="RefreshCw" size={14} color={theme.colors.foreground} />
            <Text style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}>重试加载</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  if (!viewState) return null;

  const { meta, planningPhase, notice, lastEventMessage } = viewState;
  const displayTitle = workspaceDisplayName || meta.slug || workspaceId;
  const pendingPlan = meta.pendingPlan;
  const batchProgress = meta.batchProgress;
  const planningSession = meta.planningSession;
  const devLeadSession = meta.devLeadSession;

  const badgeColor =
    planningPhase === "failed"
      ? theme.colors.statusDanger
      : planningPhase === "proposal_ready"
        ? theme.colors.statusWarning
        : planningPhase === "ready"
          ? theme.colors.statusSuccess
          : theme.colors.accent;

  const isEmptyReadonlyPhase =
    meta.repos.length === 0 &&
    (planningPhase === "planning" || planningPhase === "proposal_ready" || planningPhase === "failed");
  const isUnlockedReadyZeroRepos = planningPhase === "ready" && meta.repos.length === 0;
  const reqPreview = extractRequirementPreview(meta.originalRequirementText);
  const canToggleOriginalReq = reqPreview.isTruncated || reqPreview.hasProtocolHeader;
  const failedStepIdx =
    planningPhase === "failed"
      ? batchProgress?.status === "failed" || (Boolean(pendingPlan) && planningSession?.status !== "failed")
        ? 2
        : 0
      : -1;
  const resolveStepperState = (idx: number): "done" | "current" | "failed" | "pending" => {
    if (planningPhase === "ready") return "done";
    if (planningPhase === "provisioning") return idx < 2 ? "done" : idx === 2 ? "current" : "pending";
    if (planningPhase === "proposal_ready") return idx === 0 ? "done" : idx === 1 ? "current" : "pending";
    if (planningPhase === "planning") return idx === 0 ? "current" : "pending";
    if (idx < failedStepIdx) return "done";
    if (idx === failedStepIdx) return "failed";
    return "pending";
  };
  const isSupplementOpen = Boolean(pendingPlan?.externalLinkBlocked) || supplementExpanded;
  const unlockedAgentId = devLeadSession?.agentId ?? planningSession?.agentId;

  return (
    <>
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={styles.container}
    >
      {/* 顶部标题与当前阶段徽标 */}
      <View
        style={[
          styles.sectionCard,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <View style={styles.rowBetween}>
          <View style={styles.titleRow}>
            <Icon name="Layers" size={18} color={theme.colors.accent} />
            <Text style={[styles.screenTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
              {displayTitle}
            </Text>
            {meta.melosIssueIdentifier ? (
              <View
                testID="planning-melos-badge"
                style={[
                  styles.phaseBadge,
                  { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Text style={[styles.phaseBadgeText, { color: theme.colors.accent }]}>
                  {meta.melosIssueIdentifier}
                </Text>
              </View>
            ) : null}
          </View>
          <View style={styles.rowCompact}>
            <View
              testID="planning-phase-badge"
              style={[
                styles.phaseBadge,
                { borderColor: badgeColor, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={[styles.phaseBadgeText, { color: badgeColor }]}>
                {PHASE_LABELS[planningPhase]}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="刷新规划状态"
              onPress={() => void refreshState()}
              style={[
                styles.iconActionBtn,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Icon name="RefreshCw" size={14} color={theme.colors.foreground} />
            </Pressable>
          </View>
        </View>

        {/* 紧凑 4 步进度条 */}
        <View
          testID="planning-stepper"
          style={[
            styles.stepper,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
          ]}
        >
          {PLANNING_STEPPER_ITEMS.map((step, idx) => {
            const st = resolveStepperState(idx);
            const dotBg =
              st === "done"
                ? `${theme.colors.statusSuccess}22`
                : st === "current"
                  ? `${theme.colors.statusWarning}22`
                  : st === "failed"
                    ? `${theme.colors.statusDanger}22`
                    : theme.colors.surface2;
            const textColor =
              st === "done"
                ? theme.colors.statusSuccess
                : st === "current"
                  ? theme.colors.statusWarning
                  : st === "failed"
                    ? theme.colors.statusDanger
                    : theme.colors.foregroundMuted;
            return (
              <View key={step.num} style={styles.stepItem}>
                <View
                  style={[
                    styles.stepDot,
                    {
                      backgroundColor: dotBg,
                      borderColor:
                        st === "current"
                          ? theme.colors.statusWarning
                          : st === "failed"
                            ? theme.colors.statusDanger
                            : "transparent",
                    },
                  ]}
                >
                  {st === "done" ? (
                    <Icon name="Check" size={10} color={theme.colors.statusSuccess} />
                  ) : st === "failed" ? (
                    <Icon name="X" size={10} color={theme.colors.statusDanger} />
                  ) : (
                    <Text style={[styles.stepDotText, { color: textColor }]}>{step.num}</Text>
                  )}
                </View>
                <Text
                  numberOfLines={1}
                  style={[
                    styles.stepLabel,
                    {
                      color: textColor,
                      fontWeight: st === "current" || st === "failed" ? "700" : st === "done" ? "600" : "400",
                    },
                  ]}
                >
                  {step.label}
                </Text>
              </View>
            );
          })}
        </View>

        {/* 只读规划态紧凑提示条 */}
        {isEmptyReadonlyPhase ? (
          <View
            testID="planning-readonly-tip"
            style={[
              styles.readonlyTip,
              {
                borderColor: `${theme.colors.accent}55`,
                backgroundColor: `${theme.colors.accent}12`,
              },
            ]}
          >
            <Icon name="Info" size={14} color={theme.colors.accent} />
            <Text style={[styles.readonlyTipText, { color: theme.colors.foreground }]}>
              当前规划对话处于只读保护态：确认拉仓将新建开发 Lead；若本次不改代码，可点击
              {actions.canSkipProvisionAndUnlock ? (
                <Text
                  onPress={() => {
                    if (busyAction === null) setUnlockModalOpen(true);
                  }}
                  style={{ color: theme.colors.accent, fontWeight: "700" }}
                >
                  「跳过拉仓 · 解锁当前对话」
                </Text>
              ) : (
                "「跳过拉仓 · 解锁当前对话」"
              )}
              。
            </Text>
          </View>
        ) : null}

        {/* 返工原分支模式只读提示（无 reworkRepos 时完全不渲染，零噪音） */}
        {meta.seedContext?.reworkRepos && meta.seedContext.reworkRepos.length > 0 ? (() => {
          const reworkRepos = meta.seedContext.reworkRepos;
          const isFailedItem = (item: (typeof reworkRepos)[number]) =>
            item.isFailed === true || item.status?.trim().toLowerCase() === "failed";
          const failedCount = reworkRepos.filter(isFailedItem).length;
          const orderedReworkRepos = [...reworkRepos].sort(
            (a, b) => (isFailedItem(a) ? 0 : 1) - (isFailedItem(b) ? 0 : 1),
          );
          return (
            <View
              testID="planning-rework-repos-banner"
              style={[
                styles.reworkBanner,
                {
                  borderColor: failedCount > 0 ? `${theme.colors.statusWarning}88` : theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            >
              <View style={styles.reworkBannerHeader}>
                <Icon
                  name="Layers"
                  size={13}
                  color={failedCount > 0 ? theme.colors.statusWarning : theme.colors.accent}
                />
                <Text style={[styles.reworkBannerTitle, { color: theme.colors.foreground }]}>
                  返工原分支模式 · 自动 --ref 检出（{reworkRepos.length} 仓，含 {failedCount} 个失败仓）
                </Text>
              </View>
              <View style={styles.reworkRepoList}>
                {orderedReworkRepos.map((item, idx) => {
                  const failed = isFailedItem(item);
                  return (
                    <View key={`${item.repo}-${item.featureBranch}-${idx}`} style={styles.reworkRepoRow}>
                      <Text
                        style={[
                          styles.reworkRepoTag,
                          { color: failed ? theme.colors.statusDanger : theme.colors.foregroundMuted },
                        ]}
                      >
                        {failed ? "[FAILED]" : "[已通过]"}
                      </Text>
                      <Text
                        numberOfLines={1}
                        style={[styles.reworkRepoText, { color: theme.colors.foreground }]}
                      >
                        {item.repo} · --ref {item.featureBranch}
                      </Text>
                    </View>
                  );
                })}
              </View>
            </View>
          );
        })() : null}

        {meta.originalRequirementText ? (
          <View
            style={[
              styles.innerBox,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <View style={styles.rowBetween}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted, flex: 1 }]}>
                原始需求
                {reqPreview.hasProtocolHeader ? "（已收起 D-Chat 内部协议）" : ""}
              </Text>
              {canToggleOriginalReq ? (
                <Pressable
                  testID="planning-requirement-toggle"
                  accessibilityRole="button"
                  accessibilityLabel={originalReqExpanded ? "收起原始需求" : "展开原始需求全文"}
                  onPress={() => setOriginalReqExpanded((v) => !v)}
                  style={styles.inlineLinkBtn}
                >
                  <Text style={[styles.inlineLinkText, { color: theme.colors.accent }]}>
                    {originalReqExpanded ? "收起" : "展开全文"}
                  </Text>
                  <Icon
                    name={originalReqExpanded ? "ChevronDown" : "ChevronRight"}
                    size={13}
                    color={theme.colors.accent}
                  />
                </Pressable>
              ) : null}
            </View>
            <Text
              numberOfLines={originalReqExpanded ? undefined : 3}
              style={[styles.bodyText, { color: theme.colors.foreground }]}
            >
              {originalReqExpanded ? meta.originalRequirementText : reqPreview.preview}
            </Text>
            {meta.supplementedRequirementText ? (
              <>
                <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted, marginTop: 6 }]}>
                  补充需求
                </Text>
                <Text style={[styles.bodyText, { color: theme.colors.foreground }]}>
                  {meta.supplementedRequirementText}
                </Text>
              </>
            ) : null}
          </View>
        ) : null}

        {loadError ? (
          <View
            testID="planning-load-error-banner"
            style={[
              styles.alertBanner,
              { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Icon name="AlertCircle" size={15} color={theme.colors.statusDanger} />
            <Text style={[styles.bodyText, { color: theme.colors.statusDanger, flex: 1 }]}>
              刷新规划状态失败：{loadError}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重试刷新规划状态"
              onPress={() => void refreshState()}
              style={[
                styles.secondaryBtn,
                { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <Text style={[styles.secondaryBtnText, { color: theme.colors.statusDanger }]}>重试</Text>
            </Pressable>
          </View>
        ) : null}

        {notice ? (
          <View
            style={[
              styles.alertBanner,
              { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Icon name="Info" size={15} color={theme.colors.statusWarning} />
            <Text style={[styles.bodyText, { color: theme.colors.foreground, flex: 1 }]}>{notice}</Text>
          </View>
        ) : null}
      </View>

      {/* 阶段 1：planning（只读规划会话进行中 / 失败重试 / 放弃） */}
      {planningPhase === "planning" ? (
        <View
          testID="planning-phase-card"
          style={[
            styles.sectionCard,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <View style={styles.titleRow}>
            <Icon name="Bot" size={16} color={theme.colors.accent} />
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              只读规划会话正在分析仓库与分支...
            </Text>
          </View>
          <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
            规划会话状态：{planningSession?.status ?? "creating"}。你可以直接打开规划对话查看思考过程，或切到其他工作区稍后回来查看提案。
          </Text>
          {planningSession?.error ? (
            <View
              style={[
                styles.alertBanner,
                { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Icon name="AlertCircle" size={15} color={theme.colors.statusDanger} />
              <Text style={[styles.bodyText, { color: theme.colors.statusDanger, flex: 1 }]}>
                {planningSession.error}
              </Text>
            </View>
          ) : null}
          <View style={styles.actionRow}>
            {actions.canOpenPlanningSession ? (
              <Pressable
                testID="planning-open-session-btn"
                accessibilityRole="button"
                onPress={() => openAgentSession(planningSession?.agentId)}
                style={[styles.primaryBtn, { backgroundColor: theme.colors.accent }]}
              >
                <Icon name="Bot" size={15} color={theme.colors.accentForeground} />
                <Text style={[styles.primaryBtnText, { color: theme.colors.accentForeground }]}>
                  打开规划对话
                </Text>
              </Pressable>
            ) : null}
            {actions.canRetryPlanningSession ? (
              <Pressable
                testID="planning-retry-session-btn"
                accessibilityRole="button"
                disabled={busyAction !== null}
                onPress={() => void handleRetrySession("planning")}
                style={[
                  styles.secondaryBtn,
                  { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Icon name="RefreshCw" size={14} color={theme.colors.accent} />
                <Text style={[styles.secondaryBtnText, { color: theme.colors.accent }]}>
                  {busyAction === "retry-planning" ? "正在重试..." : "重试规划会话"}
                </Text>
              </Pressable>
            ) : null}
            {actions.canSkipProvisionAndUnlock ? (
              <Pressable
                testID="planning-skip-unlock-btn"
                accessibilityRole="button"
                disabled={busyAction !== null}
                onPress={() => setUnlockModalOpen(true)}
                style={[
                  styles.unlockBtn,
                  {
                    borderColor: theme.colors.accent,
                    backgroundColor: `${theme.colors.accent}14`,
                  },
                ]}
              >
                <Icon name="CheckCircle2" size={14} color={theme.colors.accent} />
                <Text style={[styles.unlockBtnText, { color: theme.colors.accent }]}>
                  跳过拉仓 · 解锁当前对话
                </Text>
              </Pressable>
            ) : null}
          </View>
          {actions.canAbandonEmptyWorkspace ? (
            <View style={[styles.dangerZone, { borderTopColor: theme.colors.border }]}>
              <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                不再需要此规划工作区？
              </Text>
              <Pressable
                testID="planning-abandon-btn"
                accessibilityRole="button"
                disabled={busyAction !== null}
                onPress={() => setAbandonModalOpen(true)}
                style={[
                  styles.dangerGhostBtn,
                  {
                    borderColor: `${theme.colors.statusDanger}88`,
                    backgroundColor: `${theme.colors.statusDanger}10`,
                  },
                ]}
              >
                <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
                <Text style={[styles.dangerGhostBtnText, { color: theme.colors.statusDanger }]}>
                  放弃并删除工作区…
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* 阶段 2：proposal_ready（待确认提案、行级编辑、纯外链补全/人工解锁与确认拉仓） */}
      {planningPhase === "proposal_ready" && pendingPlan ? (
        <View
          testID="proposal-ready-card"
          style={[
            styles.sectionCard,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <View style={styles.rowBetween}>
            <View style={styles.titleRow}>
              <Icon name="Layers" size={16} color={theme.colors.accent} />
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                待确认建仓提案（v{pendingPlan.planVersion}）
              </Text>
            </View>
            <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
              已选 {actions.selectedReposCount} / {activeDraftRepos.length} 仓
            </Text>
          </View>

          {/* 规划来源条：显著区分服务地图/本体命中、本地索引回退告警与历史未申报提案 */}
          {(() => {
            const planSource = pendingPlan.planSource;
            const effectiveMapSnapshotId = pendingPlan.mapSnapshotId ?? meta.mapSnapshotId;
            const queriedTools = pendingPlan.queriedTools ?? [];
            const isLocalFallback = planSource === "local_index";
            return (
              <View
                testID="planning-source-banner"
                style={
                  isLocalFallback
                    ? undefined
                    : [
                        styles.sourceBanner,
                        {
                          borderColor: planSource ? theme.colors.accent : theme.colors.border,
                          backgroundColor: theme.colors.surface0,
                        },
                      ]
                }
              >
                {isLocalFallback ? (
                  <View
                    testID="planning-source-fallback-warning"
                    style={[
                      styles.sourceFallbackBox,
                      {
                        borderColor: theme.colors.statusWarning,
                        backgroundColor: `${theme.colors.statusWarning}18`,
                      },
                    ]}
                  >
                    <View style={styles.repoHeaderLine}>
                      <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                      <View
                        style={[
                          styles.sourceBadge,
                          {
                            borderColor: theme.colors.statusWarning,
                            backgroundColor: theme.colors.surface1,
                          },
                        ]}
                      >
                        <Text style={[styles.sourceBadgeText, { color: theme.colors.statusWarning }]}>
                          {PLAN_SOURCE_LABELS.local_index}
                        </Text>
                      </View>
                      {effectiveMapSnapshotId ? (
                        <View
                          testID="planning-map-snapshot-id"
                          style={[
                            styles.sourceBadge,
                            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                          ]}
                        >
                          <Text style={[styles.sourceBadgeText, { color: theme.colors.foregroundMuted }]}>
                            快照：{effectiveMapSnapshotId}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    {pendingPlan.fallbackReason ? (
                      <Text style={[styles.itemHint, { color: theme.colors.foreground }]}>
                        回退原因：{pendingPlan.fallbackReason}
                      </Text>
                    ) : null}
                    {queriedTools.length > 0 ? (
                      <Text
                        testID="planning-queried-tools"
                        style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}
                      >
                        已尝试工具：{queriedTools.join("、")}
                      </Text>
                    ) : null}
                  </View>
                ) : (
                  <View style={{ gap: 4 }}>
                    <View style={styles.repoHeaderLine}>
                      <View
                        style={[
                          styles.sourceBadge,
                          {
                            borderColor: planSource ? theme.colors.accent : theme.colors.border,
                            backgroundColor: theme.colors.surface1,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.sourceBadgeText,
                            { color: planSource ? theme.colors.accent : theme.colors.foregroundMuted },
                          ]}
                        >
                          {planSource ? PLAN_SOURCE_LABELS[planSource] : "来源：未申报（历史提案）"}
                        </Text>
                      </View>
                      {effectiveMapSnapshotId ? (
                        <View
                          testID="planning-map-snapshot-id"
                          style={[
                            styles.sourceBadge,
                            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                          ]}
                        >
                          <Text style={[styles.sourceBadgeText, { color: theme.colors.foregroundMuted }]}>
                            快照：{effectiveMapSnapshotId}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    {queriedTools.length > 0 ? (
                      <Text
                        testID="planning-queried-tools"
                        style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}
                      >
                        已查工具：{queriedTools.join("、")}
                      </Text>
                    ) : null}
                    {pendingPlan.fallbackReason ? (
                      <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                        补充说明：{pendingPlan.fallbackReason}
                      </Text>
                    ) : null}
                  </View>
                )}
              </View>
            );
          })()}

          {pendingPlan.summary ? (
            <Text style={[styles.bodyText, { color: theme.colors.foreground }]}>{pendingPlan.summary}</Text>
          ) : null}

          {(pendingPlan.releaseOrder && pendingPlan.releaseOrder.length > 0) ||
          (meta.releaseOrder && meta.releaseOrder.length > 0) ? (
            <Text testID="planning-release-order" style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
              建议发布顺序：{(pendingPlan.releaseOrder ?? meta.releaseOrder ?? []).join(" → ")}
            </Text>
          ) : null}

          {pendingPlan.warnings && pendingPlan.warnings.length > 0 ? (
            <View style={{ gap: 6 }}>
              {pendingPlan.warnings.map((warn, idx) => (
                <View
                  key={`warn-${idx}`}
                  style={[
                    styles.alertBanner,
                    { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 },
                  ]}
                >
                  <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
                  <Text style={[styles.bodyText, { color: theme.colors.foreground, flex: 1 }]}>{warn}</Text>
                </View>
              ))}
            </View>
          ) : null}

          {/* 纯外链阻断提示与人工确认解锁开关 */}
          {pendingPlan.externalLinkBlocked ? (
            <View
              testID="external-link-blocked-box"
              style={[
                styles.innerBox,
                { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <View style={styles.titleRow}>
                <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
                <Text style={[styles.fieldLabel, { color: theme.colors.statusWarning }]}>
                  纯外链需求未通过自动验证，需补充说明或人工确认继续
                </Text>
              </View>
              <View style={styles.actionRow}>
                <Pressable
                  testID="planning-manual-override-toggle"
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: manualOverrideConfirmed }}
                  onPress={() => setManualOverrideConfirmed((v) => !v)}
                  style={[
                    styles.secondaryBtn,
                    {
                      borderColor: manualOverrideConfirmed ? theme.colors.accent : theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                >
                  <Icon
                    name={manualOverrideConfirmed ? "SquareCheck" : "Square"}
                    size={15}
                    color={manualOverrideConfirmed ? theme.colors.accent : theme.colors.foregroundMuted}
                  />
                  <Text style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}>
                    我已核实仓库清单，人工解锁继续建仓
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {/* 提案仓库列表（来源徽标、角色分段切换、长理由折叠与字段编辑） */}
          <View style={{ gap: 8 }}>
            {activeDraftRepos.map((repo) => {
              const currentRole: RepoRole = repo.role ?? "write";
              const reasonText = repo.reason ?? "";
              const isLongReason = reasonText.length > LONG_REASON_THRESHOLD;
              const isReasonExpanded = Boolean(expandedReasons[repo.key]);
              return (
                <View
                  key={repo.key}
                  style={[
                    styles.repoCard,
                    {
                      borderColor: repo.selected ? theme.colors.accent : theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                      opacity: repo.selected ? 1 : 0.68,
                    },
                  ]}
                >
                  <Pressable
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: repo.selected }}
                    aria-checked={repo.selected}
                    onPress={() =>
                      setDraftPlan((prev) =>
                        prev
                          ? { ...prev, repos: togglePlanRepoSelected(prev.repos, repo.key) }
                          : { planVersion: pendingPlan.planVersion, repos: togglePlanRepoSelected(activeDraftRepos, repo.key) },
                      )
                    }
                    style={styles.repoToggleRow}
                  >
                    <Icon
                      name={repo.selected ? "SquareCheck" : "Square"}
                      size={16}
                      color={repo.selected ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <View style={styles.repoHeaderLine}>
                        <Text style={[styles.repoTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
                          {repo.serviceName || repo.alias}
                        </Text>
                        <View
                          style={[
                            styles.sourceBadge,
                            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                          ]}
                        >
                          <Text style={[styles.sourceBadgeText, { color: theme.colors.foregroundMuted }]}>
                            {SOURCE_KIND_LABELS[repo.sourceKind]}
                          </Text>
                        </View>
                      </View>
                      <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
                        {repo.repoRoot || repo.gitUrl || SOURCE_KIND_LABELS[repo.sourceKind]}
                      </Text>
                    </View>
                  </Pressable>

                  {/* 紧凑角色切换分段按钮 */}
                  <View
                    style={[
                      styles.roleSeg,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                    ]}
                  >
                    {REPO_ROLE_OPTIONS.map((opt) => {
                      const active = currentRole === opt.value;
                      const activeBg =
                        opt.value === "write"
                          ? theme.colors.accent
                          : opt.value === "downstream-verify"
                            ? `${theme.colors.statusWarning}26`
                            : theme.colors.surface0;
                      const activeColor =
                        opt.value === "write"
                          ? theme.colors.accentForeground
                          : opt.value === "downstream-verify"
                            ? theme.colors.statusWarning
                            : theme.colors.foreground;
                      return (
                        <Pressable
                          key={opt.value}
                          testID={`planning-repo-role-${repo.key}-${opt.value}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          aria-selected={active}
                          accessibilityLabel={`设置 ${repo.alias} 角色为 ${opt.label}`}
                          onPress={() =>
                            setDraftPlan((prev) => ({
                              planVersion: prev?.planVersion ?? pendingPlan.planVersion,
                              repos: updatePlanRepoField(prev?.repos ?? activeDraftRepos, repo.key, {
                                role: opt.value,
                              }),
                            }))
                          }
                          style={[
                            styles.roleOpt,
                            active && { backgroundColor: activeBg },
                          ]}
                        >
                          <Text
                            style={[
                              styles.roleOptText,
                              {
                                color: active ? activeColor : theme.colors.foregroundMuted,
                                fontWeight: active ? "700" : "500",
                              },
                            ]}
                          >
                            {opt.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>

                  {reasonText ? (
                    <View style={{ gap: 2 }}>
                      <Text
                        numberOfLines={isLongReason && !isReasonExpanded ? 2 : undefined}
                        style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}
                      >
                        {reasonText}
                      </Text>
                      {isLongReason ? (
                        <Pressable
                          accessibilityRole="button"
                          onPress={() =>
                            setExpandedReasons((prev) => ({
                              ...prev,
                              [repo.key]: !prev[repo.key],
                            }))
                          }
                          style={{ alignSelf: "flex-start" }}
                        >
                          <Text style={[styles.inlineLinkText, { color: theme.colors.accent }]}>
                            {isReasonExpanded ? "收起" : "展开"}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ) : null}

                  {(() => {
                    const sm = repo.serviceMeta;
                    const ownedList = sm?.ownedResources ?? [];
                    const upstreamList = sm?.upstream ?? [];
                    const downstreamList = sm?.downstream ?? [];
                    const hasTopologyDetails =
                      ownedList.length > 0 || upstreamList.length > 0 || downstreamList.length > 0;
                    const hasServiceMeta = Boolean(
                      sm &&
                        (sm.serviceCode ||
                          sm.domain ||
                          sm.owner ||
                          sm.odinNs ||
                          hasTopologyDetails ||
                          typeof sm.openAnomalyCount === "number"),
                    );
                    if (!sm || !hasServiceMeta) return null;
                    const isMetaExpanded = Boolean(expandedServiceMeta[repo.key]);
                    const identityParts = [
                      sm.serviceCode ? `编码：${sm.serviceCode}` : "",
                      sm.domain ? `域：${sm.domain}` : "",
                      sm.owner ? `负责：${sm.owner}` : "",
                      sm.odinNs ? `Odin：${sm.odinNs}` : "",
                    ].filter(Boolean);
                    const depSummary =
                      upstreamList.length > 0 || downstreamList.length > 0
                        ? `上游 ${upstreamList.length} / 下游 ${downstreamList.length}`
                        : "";
                    return (
                      <View
                        testID={`planning-repo-service-meta-${repo.key}`}
                        style={[
                          styles.serviceMetaBox,
                          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                        ]}
                      >
                        <View style={styles.repoHeaderLine}>
                          {identityParts.length > 0 ? (
                            <Text style={[styles.serviceMetaText, { color: theme.colors.foregroundMuted, flex: 1 }]}>
                              {identityParts.join(" · ")}
                            </Text>
                          ) : null}
                          {depSummary ? (
                            <Text style={[styles.serviceMetaText, { color: theme.colors.foregroundMuted }]}>
                              {depSummary}
                            </Text>
                          ) : null}
                          {typeof sm.openAnomalyCount === "number" && sm.openAnomalyCount > 0 ? (
                            <View
                              style={[
                                styles.sourceBadge,
                                {
                                  borderColor: theme.colors.statusWarning,
                                  backgroundColor: `${theme.colors.statusWarning}18`,
                                },
                              ]}
                            >
                              <Text style={[styles.sourceBadgeText, { color: theme.colors.statusWarning }]}>
                                异常 {sm.openAnomalyCount}
                              </Text>
                            </View>
                          ) : null}
                        </View>
                        {hasTopologyDetails ? (
                          <View style={{ gap: 3 }}>
                            <Pressable
                              testID={`planning-repo-service-meta-toggle-${repo.key}`}
                              accessibilityRole="button"
                              onPress={() =>
                                setExpandedServiceMeta((prev) => ({
                                  ...prev,
                                  [repo.key]: !prev[repo.key],
                                }))
                              }
                              style={{ alignSelf: "flex-start" }}
                            >
                              <Text style={[styles.inlineLinkText, { color: theme.colors.accent }]}>
                                {isMetaExpanded ? "收起拓扑明细" : "展开拓扑明细"}
                              </Text>
                            </Pressable>
                            {isMetaExpanded ? (
                              <View style={{ gap: 2 }}>
                                {ownedList.length > 0 ? (
                                  <Text style={[styles.serviceMetaText, { color: theme.colors.foregroundMuted }]}>
                                    写主权资源：{ownedList.join("、")}
                                  </Text>
                                ) : null}
                                {upstreamList.length > 0 ? (
                                  <Text style={[styles.serviceMetaText, { color: theme.colors.foregroundMuted }]}>
                                    上游依赖：{upstreamList.join("、")}
                                  </Text>
                                ) : null}
                                {downstreamList.length > 0 ? (
                                  <Text style={[styles.serviceMetaText, { color: theme.colors.foregroundMuted }]}>
                                    下游依赖：{downstreamList.join("、")}
                                  </Text>
                                ) : null}
                              </View>
                            ) : null}
                          </View>
                        ) : null}
                      </View>
                    );
                  })()}

                  {repo.blockingIssues && repo.blockingIssues.length > 0 ? (
                    <Text style={[styles.itemHint, { color: theme.colors.statusDanger }]}>
                      门控提示：
                      {repo.blockingIssues
                        .map((issue) => (typeof issue === "string" ? issue : issue.message))
                        .filter(Boolean)
                        .join("；")}
                    </Text>
                  ) : null}

                  <View style={styles.inlineInputs}>
                    <View style={styles.inlineField}>
                      <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>子仓别名</Text>
                      <TextInput
                        value={repo.alias}
                        onChangeText={(text) =>
                          setDraftPlan((prev) => ({
                            planVersion: prev?.planVersion ?? pendingPlan.planVersion,
                            repos: updatePlanRepoField(prev?.repos ?? activeDraftRepos, repo.key, { alias: text }),
                          }))
                        }
                        style={[
                          styles.input,
                          {
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface1,
                            color: theme.colors.foreground,
                          },
                        ]}
                      />
                    </View>
                    {currentRole === "reference" ? (
                      <View style={styles.inlineField}>
                        <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                          参考基线（detached）
                        </Text>
                        <TextInput
                          value={repo.baseBranch ?? repo.branch}
                          placeholder="默认主分支"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          onChangeText={(text) =>
                            setDraftPlan((prev) => ({
                              planVersion: prev?.planVersion ?? pendingPlan.planVersion,
                              repos: updatePlanRepoField(prev?.repos ?? activeDraftRepos, repo.key, {
                                baseBranch: text.trim() ? text : null,
                                branch: text.trim(),
                              }),
                            }))
                          }
                          style={[
                            styles.input,
                            {
                              borderColor: theme.colors.border,
                              backgroundColor: theme.colors.surface1,
                              color: theme.colors.foreground,
                            },
                          ]}
                        />
                      </View>
                    ) : (
                      <>
                        <View style={styles.inlineField}>
                          <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>目标分支</Text>
                          <TextInput
                            value={repo.branch}
                            onChangeText={(text) =>
                              setDraftPlan((prev) => ({
                                planVersion: prev?.planVersion ?? pendingPlan.planVersion,
                                repos: updatePlanRepoField(prev?.repos ?? activeDraftRepos, repo.key, { branch: text }),
                              }))
                            }
                            style={[
                              styles.input,
                              {
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface1,
                                color: theme.colors.foreground,
                              },
                            ]}
                          />
                        </View>
                        <View style={styles.inlineField}>
                          <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>基准分支</Text>
                          <TextInput
                            value={repo.baseBranch ?? ""}
                            placeholder="默认主分支"
                            placeholderTextColor={theme.colors.foregroundMuted}
                            onChangeText={(text) =>
                              setDraftPlan((prev) => ({
                                planVersion: prev?.planVersion ?? pendingPlan.planVersion,
                                repos: updatePlanRepoField(prev?.repos ?? activeDraftRepos, repo.key, {
                                  baseBranch: text.trim() ? text : null,
                                }),
                              }))
                            }
                            style={[
                              styles.input,
                              {
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface1,
                                color: theme.colors.foreground,
                              },
                            ]}
                          />
                        </View>
                      </>
                    )}
                  </View>
                </View>
              );
            })}
          </View>

          {/* 常规态默认折叠补充需求说明（externalLinkBlocked 时自动展开） */}
          {!isSupplementOpen ? (
            <Pressable
              testID="planning-supplement-toggle"
              accessibilityRole="button"
              onPress={() => setSupplementExpanded(true)}
              style={[
                styles.collapseBar,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                ＋ 补充需求说明并重算提案（可选）
              </Text>
              <View style={styles.inlineLinkBtn}>
                <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>展开</Text>
                <Icon name="ChevronRight" size={13} color={theme.colors.foregroundMuted} />
              </View>
            </Pressable>
          ) : (
            <View
              testID="planning-supplement-box"
              style={[
                styles.innerBox,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <View style={styles.rowBetween}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                  补充需求说明（可选）
                </Text>
                {!pendingPlan.externalLinkBlocked ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setSupplementExpanded(false)}
                    style={styles.inlineLinkBtn}
                  >
                    <Text style={[styles.inlineLinkText, { color: theme.colors.foregroundMuted }]}>收起</Text>
                    <Icon name="ChevronDown" size={13} color={theme.colors.foregroundMuted} />
                  </Pressable>
                ) : null}
              </View>
              <TextInput
                testID="planning-supplement-input"
                value={supplementText}
                onChangeText={setSupplementText}
                multiline
                numberOfLines={3}
                placeholder="补充涉及的服务名、仓库路径或业务上下文..."
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.textarea,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    color: theme.colors.foreground,
                  },
                ]}
              />
              <View style={styles.actionRow}>
                <Pressable
                  testID="planning-supplement-btn"
                  accessibilityRole="button"
                  disabled={busyAction !== null || !supplementText.trim()}
                  onPress={() => void handleSupplementSubmit()}
                  style={[
                    styles.secondaryBtn,
                    {
                      borderColor: theme.colors.accent,
                      backgroundColor: theme.colors.surface1,
                      opacity: supplementText.trim() ? 1 : 0.5,
                    },
                  ]}
                >
                  <Icon name="Check" size={14} color={theme.colors.accent} />
                  <Text style={[styles.secondaryBtnText, { color: theme.colors.accent }]}>
                    {busyAction === "supplement" ? "正在重算..." : "补充需求并重算"}
                  </Text>
                </Pressable>
              </View>
            </View>
          )}

          {/* 3 层操作分层：前置阻断显性化 + 主按钮 + 次操作 + 危险区隔离 */}
          <View style={styles.actionStack}>
            {!actions.canApprovePlan && actions.approveDisabledReason ? (
              <View
                testID="planning-approve-disabled-reason"
                style={[
                  styles.alertBanner,
                  {
                    borderColor: theme.colors.statusWarning,
                    backgroundColor: `${theme.colors.statusWarning}14`,
                  },
                ]}
              >
                <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                <Text style={[styles.itemHint, { color: theme.colors.statusWarning, flex: 1 }]}>
                  {actions.approveDisabledReason}
                </Text>
              </View>
            ) : null}

            <Pressable
              testID="planning-approve-commit-btn"
              accessibilityRole="button"
              disabled={!actions.canApprovePlan || busyAction !== null}
              onPress={() => void handleApproveAndCommit()}
              style={[
                styles.primaryBtn,
                {
                  backgroundColor:
                    actions.canApprovePlan && busyAction === null
                      ? theme.colors.accent
                      : theme.colors.surface2,
                },
              ]}
            >
              <Icon
                name="Check"
                size={15}
                color={
                  actions.canApprovePlan && busyAction === null
                    ? theme.colors.accentForeground
                    : theme.colors.foregroundMuted
                }
              />
              <Text
                style={[
                  styles.primaryBtnText,
                  {
                    color:
                      actions.canApprovePlan && busyAction === null
                        ? theme.colors.accentForeground
                        : theme.colors.foregroundMuted,
                  },
                ]}
              >
                {busyAction === "approve"
                  ? "正在启动拉仓..."
                  : `确认并后台拉仓（${actions.selectedReposCount} 仓）`}
              </Text>
            </Pressable>
            <Text style={[styles.primaryCaption, { color: theme.colors.foregroundMuted }]}>
              确认后将挂载所选仓库、归档只读规划对话，并自动开启开发 Lead 会话
            </Text>

            <View style={styles.actionRow}>
              {actions.canOpenPlanningSession ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => openAgentSession(planningSession?.agentId)}
                  style={[
                    styles.secondaryBtn,
                    { flex: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                  ]}
                >
                  <Icon name="Bot" size={14} color={theme.colors.foreground} />
                  <Text style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}>
                    查看规划对话
                  </Text>
                </Pressable>
              ) : null}
              {actions.canSkipProvisionAndUnlock ? (
                <Pressable
                  testID="planning-skip-unlock-btn"
                  accessibilityRole="button"
                  disabled={busyAction !== null}
                  onPress={() => setUnlockModalOpen(true)}
                  style={[
                    styles.unlockBtn,
                    {
                      flex: 1.25,
                      borderColor: theme.colors.accent,
                      backgroundColor: `${theme.colors.accent}14`,
                    },
                  ]}
                >
                  <Icon name="CheckCircle2" size={14} color={theme.colors.accent} />
                  <Text style={[styles.unlockBtnText, { color: theme.colors.accent }]}>
                    跳过拉仓 · 解锁当前对话
                  </Text>
                </Pressable>
              ) : null}
            </View>

            {actions.canAbandonEmptyWorkspace ? (
              <View style={[styles.dangerZone, { borderTopColor: theme.colors.border }]}>
                <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                  不再需要此规划工作区？
                </Text>
                <Pressable
                  testID="planning-abandon-btn"
                  accessibilityRole="button"
                  disabled={busyAction !== null}
                  onPress={() => setAbandonModalOpen(true)}
                  style={[
                    styles.dangerGhostBtn,
                    {
                      borderColor: `${theme.colors.statusDanger}88`,
                      backgroundColor: `${theme.colors.statusDanger}10`,
                    },
                  ]}
                >
                  <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
                  <Text style={[styles.dangerGhostBtnText, { color: theme.colors.statusDanger }]}>
                    放弃并删除工作区…
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        </View>
      ) : null}

      {/* 阶段 3：provisioning（后台逐仓拉仓 / 建 worktree 实时进度与取消） */}
      {planningPhase === "provisioning" ? (
        <View
          testID="provisioning-phase-card"
          style={[
            styles.sectionCard,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <View style={styles.rowBetween}>
            <View style={styles.titleRow}>
              <Icon name="RefreshCw" size={16} color={theme.colors.accent} />
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                后台正在准备仓库与 Worktree（{batchProgress?.completed ?? 0} / {batchProgress?.total ?? 0}）
              </Text>
            </View>
            {actions.canCancelBatchAttach ? (
              <Pressable
                testID="planning-cancel-batch-btn"
                accessibilityRole="button"
                disabled={busyAction !== null}
                onPress={() => void handleCancelBatchAttach()}
                style={[
                  styles.secondaryBtn,
                  { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Icon name="X" size={14} color={theme.colors.statusDanger} />
                <Text style={[styles.secondaryBtnText, { color: theme.colors.statusDanger }]}>
                  {busyAction === "cancel-batch" ? "正在取消..." : "取消建仓"}
                </Text>
              </Pressable>
            ) : null}
          </View>

          <View style={{ gap: 6 }}>
            {(batchProgress?.steps ?? []).map((step) => (
              <View
                key={step.alias}
                style={[
                  styles.stepRow,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Icon
                  name={
                    step.status === "done"
                      ? "CheckCircle2"
                      : step.status === "failed"
                        ? "AlertCircle"
                        : "Circle"
                  }
                  size={14}
                  color={
                    step.status === "done"
                      ? theme.colors.statusSuccess
                      : step.status === "failed"
                        ? theme.colors.statusDanger
                        : theme.colors.accent
                  }
                />
                <Text style={[styles.repoTitle, { color: theme.colors.foreground }]}>{step.alias}</Text>
                <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted, flex: 1 }]}>
                  {STEP_STATUS_LABELS[step.status]}
                  {step.message ? ` · ${step.message}` : ""}
                </Text>
              </View>
            ))}
          </View>
        </View>
      ) : null}

      {/* 阶段 4：failed（规划失败 / 建仓失败 / 重启滞留恢复提示 + 重试/放弃） */}
      {planningPhase === "failed" ? (
        <View
          testID="failed-phase-card"
          style={[
            styles.sectionCard,
            { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <View style={styles.titleRow}>
            <Icon name="AlertCircle" size={16} color={theme.colors.statusDanger} />
            <Text style={[styles.sectionTitle, { color: theme.colors.statusDanger }]}>
              规划或建仓执行失败
            </Text>
          </View>
          <Text style={[styles.bodyText, { color: theme.colors.foreground }]}>
            {batchProgress?.error ||
              planningSession?.error ||
              lastEventMessage ||
              notice ||
              "执行过程中遇到异常，可重试或放弃空工作区。"}
          </Text>
          <View style={styles.actionRow}>
            {actions.canRetryBatchAttach ? (
              <Pressable
                testID="planning-retry-batch-btn"
                accessibilityRole="button"
                disabled={busyAction !== null}
                onPress={() => void handleApproveAndCommit()}
                style={[styles.primaryBtn, { backgroundColor: theme.colors.accent }]}
              >
                <Icon name="RefreshCw" size={14} color={theme.colors.accentForeground} />
                <Text style={[styles.primaryBtnText, { color: theme.colors.accentForeground }]}>
                  {busyAction === "approve" ? "正在重试建仓..." : "重试后台建仓"}
                </Text>
              </Pressable>
            ) : null}
            {actions.canRetryPlanningSession ? (
              <Pressable
                accessibilityRole="button"
                disabled={busyAction !== null}
                onPress={() => void handleRetrySession("planning")}
                style={[
                  styles.secondaryBtn,
                  { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Icon name="RefreshCw" size={14} color={theme.colors.accent} />
                <Text style={[styles.secondaryBtnText, { color: theme.colors.accent }]}>
                  {busyAction === "retry-planning" ? "正在重试..." : "重试规划会话"}
                </Text>
              </Pressable>
            ) : null}
            {actions.canSkipProvisionAndUnlock ? (
              <Pressable
                testID="planning-skip-unlock-btn"
                accessibilityRole="button"
                disabled={busyAction !== null}
                onPress={() => setUnlockModalOpen(true)}
                style={[
                  styles.unlockBtn,
                  {
                    borderColor: theme.colors.accent,
                    backgroundColor: `${theme.colors.accent}14`,
                  },
                ]}
              >
                <Icon name="CheckCircle2" size={14} color={theme.colors.accent} />
                <Text style={[styles.unlockBtnText, { color: theme.colors.accent }]}>
                  跳过拉仓 · 解锁当前对话
                </Text>
              </Pressable>
            ) : null}
          </View>
          {actions.canAbandonEmptyWorkspace ? (
            <View style={[styles.dangerZone, { borderTopColor: theme.colors.border }]}>
              <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                不再需要此规划工作区？
              </Text>
              <Pressable
                testID="planning-abandon-btn"
                accessibilityRole="button"
                disabled={busyAction !== null}
                onPress={() => setAbandonModalOpen(true)}
                style={[
                  styles.dangerGhostBtn,
                  {
                    borderColor: `${theme.colors.statusDanger}88`,
                    backgroundColor: `${theme.colors.statusDanger}10`,
                  },
                ]}
              >
                <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
                <Text style={[styles.dangerGhostBtnText, { color: theme.colors.statusDanger }]}>
                  放弃并删除工作区…
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* 阶段 5：ready（建仓完成或已跳过拉仓解锁，直达对话与 Changes Diff 面板） */}
      {planningPhase === "ready" ? (
        <View
          testID="ready-phase-card"
          style={[
            styles.sectionCard,
            { borderColor: theme.colors.statusSuccess, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <View style={styles.titleRow}>
            <Icon name="CheckCircle2" size={16} color={theme.colors.statusSuccess} />
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              {isUnlockedReadyZeroRepos
                ? "工作区已解锁为常规执行态（0 仓，可随时补挂仓库）"
                : `多仓工作区已就绪（${meta.repos.length} 个服务仓库）`}
            </Text>
          </View>
          {devLeadSession?.error ? (
            <View
              style={[
                styles.alertBanner,
                { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
              <Text style={[styles.bodyText, { color: theme.colors.foreground, flex: 1 }]}>
                开发 Lead 会话启动异常：{devLeadSession.error}
              </Text>
            </View>
          ) : null}
          <View style={styles.actionRow}>
            {isUnlockedReadyZeroRepos ? (
              unlockedAgentId ? (
                <Pressable
                  testID="planning-open-lead-btn"
                  accessibilityRole="button"
                  onPress={() => openAgentSession(unlockedAgentId)}
                  style={[styles.primaryBtn, { backgroundColor: theme.colors.accent }]}
                >
                  <Icon name="Bot" size={15} color={theme.colors.accentForeground} />
                  <Text style={[styles.primaryBtnText, { color: theme.colors.accentForeground }]}>
                    打开已解锁对话
                  </Text>
                </Pressable>
              ) : null
            ) : actions.canOpenDevLead ? (
              <Pressable
                testID="planning-open-lead-btn"
                accessibilityRole="button"
                onPress={() => openAgentSession(devLeadSession?.agentId)}
                style={[styles.primaryBtn, { backgroundColor: theme.colors.accent }]}
              >
                <Icon name="Bot" size={15} color={theme.colors.accentForeground} />
                <Text style={[styles.primaryBtnText, { color: theme.colors.accentForeground }]}>
                  打开开发 Lead 对话
                </Text>
              </Pressable>
            ) : null}
            {actions.canRetryDevLead ? (
              <Pressable
                testID="planning-retry-lead-btn"
                accessibilityRole="button"
                disabled={busyAction !== null}
                onPress={() => void handleRetrySession("dev_lead")}
                style={[
                  styles.secondaryBtn,
                  { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Icon name="RefreshCw" size={14} color={theme.colors.accent} />
                <Text style={[styles.secondaryBtnText, { color: theme.colors.accent }]}>
                  {busyAction === "retry-dev_lead" ? "正在启动..." : "重试启动开发 Lead"}
                </Text>
              </Pressable>
            ) : null}
            {actions.canOpenChanges && onOpenChangesPanel && !shouldRoutePlanningToScreen(layout) ? (
              <Pressable
                testID="planning-open-changes-btn"
                accessibilityRole="button"
                onPress={() => onOpenChangesPanel(workspaceId)}
                style={[
                  styles.secondaryBtn,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Icon name="GitCompare" size={14} color={theme.colors.foreground} />
                <Text style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}>
                  打开 Changes
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}
    </ScrollView>

    <AbandonEmptyWorkspaceModal
      open={abandonModalOpen}
      onOpenChange={setAbandonModalOpen}
      workspaceId={workspaceId}
      workspaceTitle={displayTitle}
      meta={meta}
      theme={theme}
      onAbandoned={() => setAbandoned(true)}
      onSwitchToUnlock={() => {
        setAbandonModalOpen(false);
        setUnlockModalOpen(true);
      }}
    />

    <SkipProvisionUnlockModal
      open={unlockModalOpen}
      onOpenChange={setUnlockModalOpen}
      workspaceId={workspaceId}
      workspaceTitle={displayTitle}
      meta={meta}
      theme={theme}
      onUnlocked={handleUnlocked}
    />
    </>
  );
}

const styles = StyleSheet.create({
  container: {
    padding: 16,
    gap: 12,
  },
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 20,
  },
  emptyCard: {
    maxWidth: 420,
    borderWidth: 1,
    borderRadius: 10,
    padding: 18,
    alignItems: "flex-start",
    gap: 10,
  },
  emptyTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  emptyHint: {
    fontSize: 13,
    lineHeight: 19,
  },
  sectionCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 14,
    gap: 10,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  rowCompact: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  screenTitle: {
    fontSize: 15,
    fontWeight: "700",
    flex: 1,
    minWidth: 0,
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: "600",
    flex: 1,
  },
  phaseBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  phaseBadgeText: {
    fontSize: 12,
    fontWeight: "600",
  },
  iconActionBtn: {
    minHeight: 44,
    minWidth: 44,
    borderWidth: 1,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 10,
  },
  innerBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 6,
  },
  fieldLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  bodyText: {
    fontSize: 13,
    lineHeight: 19,
  },
  itemHint: {
    fontSize: 12,
    lineHeight: 17,
  },
  alertBanner: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
  },
  textarea: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    fontSize: 13,
    minHeight: 72,
    textAlignVertical: "top",
  },
  input: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    fontSize: 12,
    minHeight: 36,
  },
  repoCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 8,
  },
  repoToggleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 44,
  },
  repoTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  inlineInputs: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  inlineField: {
    flex: 1,
    minWidth: 120,
    gap: 4,
  },
  stepRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  actionRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  primaryBtn: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  primaryBtnText: {
    fontSize: 13,
    fontWeight: "600",
  },
  secondaryBtn: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  secondaryBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  stepper: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 4,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 7,
  },
  stepItem: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minWidth: 0,
  },
  stepDot: {
    width: 16,
    height: 16,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  stepDotText: {
    fontSize: 10,
    fontWeight: "700",
  },
  stepLabel: {
    fontSize: 11,
    flexShrink: 1,
  },
  readonlyTip: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 7,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  readonlyTipText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
  reworkBanner: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 5,
  },
  reworkBannerHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  reworkBannerTitle: {
    flex: 1,
    fontSize: 12,
    fontWeight: "600",
    lineHeight: 17,
  },
  reworkRepoList: {
    gap: 3,
  },
  reworkRepoRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  reworkRepoTag: {
    fontSize: 11,
    fontWeight: "700",
  },
  reworkRepoText: {
    flex: 1,
    fontSize: 11,
    lineHeight: 16,
  },
  inlineLinkBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  inlineLinkText: {
    fontSize: 12,
    fontWeight: "600",
  },
  repoHeaderLine: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  sourceBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 1,
  },
  sourceBadgeText: {
    fontSize: 10,
    fontWeight: "600",
  },
  sourceBanner: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  sourceFallbackBox: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 5,
  },
  serviceMetaBox: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 4,
  },
  serviceMetaText: {
    fontSize: 11,
    lineHeight: 16,
  },
  roleSeg: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    borderWidth: 1,
    borderRadius: 6,
    padding: 2,
  },
  roleOpt: {
    borderRadius: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  roleOptText: {
    fontSize: 11,
  },
  collapseBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    borderWidth: 1,
    borderStyle: "dashed",
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 9,
  },
  actionStack: {
    gap: 8,
    paddingTop: 2,
  },
  primaryCaption: {
    fontSize: 11,
    lineHeight: 15,
    textAlign: "center",
    marginTop: -2,
  },
  unlockBtn: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    borderWidth: 1.5,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  unlockBtnText: {
    fontSize: 12,
    fontWeight: "700",
  },
  dangerZone: {
    marginTop: 2,
    paddingTop: 9,
    borderTopWidth: 1,
    borderStyle: "dashed",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  dangerGhostBtn: {
    minHeight: 36,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  dangerGhostBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
});
