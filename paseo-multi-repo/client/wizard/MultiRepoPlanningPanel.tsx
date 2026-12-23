// 改动原因：MRA-002 T3 独立工作区规划与建仓进度面板（含 Screen 3 & Screen 4 高保真双栏改版、防偏自动纠偏高亮、按需 fetch 证明、去黑话与 done===total 终态闭环）；影响范围：index.client.tsx、MultiRepoChangesPanel.tsx、MultiRepoSidebar.tsx
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from "react-native";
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
  recommendMelosProjectRpc,
  retryPlanningSessionRpc,
  supplementPlanningRequirementRpc,
  watchPlanningProgressSubscription,
} from "../../shared/rpc";
import type {
  BatchProgressStepStatus,
  KickoffDeliveryStrategy,
  PlanSource,
  PlanningProgressEvent,
  PlanningSessionStatus,
  RecommendMelosProjectOutput,
  RepoBranchMode,
  RepoRole,
  RepoSourceKind,
  UnlockPlanningSessionOutput,
  WorkspacePlanRepo,
  WorkspacePlanningPhase,
} from "../../shared/schema";
import { MULTI_REPO_WORKSPACES_QUERY_KEY } from "../changes/diff-model";
import { isMobileOrCompact } from "../../shared/layout";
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
  resolveEffectivePlanningPhase,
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

const WIDE_LAYOUT_BREAKPOINT = 960;

const PHASE_LABELS: Readonly<Record<WorkspacePlanningPhase, string>> = {
  planning: "规划中",
  proposal_ready: "提案已就绪",
  provisioning: "准备仓库中",
  failed: "执行失败",
  ready: "✓ 工作区已就绪",
};

const PLANNING_SESSION_STATUS_LABELS: Readonly<Record<PlanningSessionStatus, string>> = {
  creating: "正在启动规划会话",
  active: "规划会话运行中",
  archived: "规划会话已归档",
  failed: "规划会话启动失败",
  unlocked: "对话已解锁",
};

const STEP_STATUS_LABELS: Readonly<Record<BatchProgressStepStatus, string>> = {
  pending: "等待中",
  cloning: "克隆仓库中",
  attaching: "准备 Worktree 中",
  done: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

const BRANCH_MODE_LABELS: Readonly<Record<RepoBranchMode, string>> = {
  "checkout-branch": "检出原分支",
  "branch-off": "新建特性分支",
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

function formatProposedBranchText(autoCorrected: NonNullable<WorkspacePlanRepo["reworkAutoCorrected"]>): string {
  const parts: string[] = [];
  if (autoCorrected.proposedBranchMode) {
    parts.push(autoCorrected.proposedBranchMode);
  }
  if (autoCorrected.proposedBranch) {
    parts.push(autoCorrected.proposedBranch);
  }
  return parts.length > 0 ? parts.join(" · ") : "非原分支提案";
}

function normalizeRepoCompareKey(raw: string | null | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim().replace(/[\\/]+$/, "");
  const sepIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"), trimmed.lastIndexOf(":"));
  return (sepIdx >= 0 ? trimmed.slice(sepIdx + 1) : trimmed).replace(/\.git$/i, "").trim().toLowerCase();
}

const DELIVERY_STRATEGY_OPTIONS: ReadonlyArray<{
  readonly value: KickoffDeliveryStrategy;
  readonly label: string;
}> = [
  { value: "local_cr_then_cloud_qa", label: "本机开发 + 独立 CR → 交棒云端 QA" },
  { value: "local_only", label: "仅本机闭环不上云" },
];

function deriveDefaultMelosIssueTitle(
  summary?: string,
  originalRequirementText?: string,
  fallback?: string,
): string {
  const fromSummary = summary?.trim();
  if (fromSummary) {
    const firstLine = fromSummary.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? fromSummary;
    return firstLine.slice(0, 200);
  }
  const preview = extractRequirementPreview(originalRequirementText, 200).preview.trim();
  if (preview) {
    const firstLine = preview.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? preview;
    const firstSentence = firstLine.split(/[。！？!?](?=\s|$)/)[0]?.trim() || firstLine;
    return firstSentence.slice(0, 200);
  }
  return (fallback ?? "").trim().slice(0, 200);
}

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
 * - 挂载、切仓及宿主 workspace/metadata 变更时自动同步权威状态，无需手工猛点刷新；
 * - 宽屏（width >= 960）采用左主流程 + 右返工基线与实时进度/回执双栏布局，窄屏平滑降级单栏；
 * - 当后台建仓全部完成（done === total && total > 0）瞬间切入「✓ 工作区已就绪」终态并隐藏取消建仓按钮。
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

  const [panelWidth, setPanelWidth] = useState(layout.compact ? 380 : 1040);
  const handlePanelLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = event.nativeEvent.layout.width;
    if (nextWidth > 0) {
      setPanelWidth(nextWidth);
    }
  }, []);
  const isWideLayout = !layout.compact && panelWidth >= WIDE_LAYOUT_BREAKPOINT;

  // 绑定目标主机工作区引用，同时订阅标题与 metadata 关键版本键以实现无手工刷新自动同步
  const hostWorkspaceRefs = useWorkspaces({ hosts: [host.id] });
  const workspaceRef = useMemo(
    () => hostWorkspaceRefs.find((ref) => ref.id === workspaceId) ?? null,
    [hostWorkspaceRefs, workspaceId],
  );
  const workspaceDisplayName = useWorkspace(
    workspaceRef ?? workspaceId,
    (ws) => (ws.hostId === host.id ? ws.title?.trim() || ws.name || null : null),
  );
  const workspaceMetaVersion = useWorkspace(workspaceRef ?? workspaceId, (ws) => {
    if (ws.hostId !== host.id) return null;
    const rawMeta = (ws as { readonly metadata?: Readonly<Record<string, unknown>> }).metadata;
    const multi = rawMeta?.multiRepo as
      | {
          readonly planningPhase?: string;
          readonly pendingPlan?: { readonly planVersion?: number; readonly updatedAt?: string };
          readonly batchProgress?: {
            readonly status?: string;
            readonly completed?: number;
            readonly total?: number;
            readonly updatedAt?: string;
          };
          readonly repos?: readonly unknown[];
          readonly devLeadSession?: { readonly status?: string; readonly agentId?: string };
          readonly planningSession?: { readonly status?: string; readonly agentId?: string };
        }
      | undefined;
    if (!multi) return null;
    return [
      multi.planningPhase ?? "",
      multi.pendingPlan?.planVersion ?? "",
      multi.pendingPlan?.updatedAt ?? "",
      multi.batchProgress?.status ?? "",
      multi.batchProgress?.completed ?? "",
      multi.batchProgress?.total ?? "",
      multi.batchProgress?.updatedAt ?? "",
      Array.isArray(multi.repos) ? multi.repos.length : "",
      multi.devLeadSession?.status ?? "",
      multi.devLeadSession?.agentId ?? "",
      multi.planningSession?.status ?? "",
    ].join("|");
  });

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
  const recommendMelosProject = useRpc(recommendMelosProjectRpc);

  const [viewState, setViewState] = useState<WorkspacePlanningViewState | null>(null);
  const [draftPlan, setDraftPlan] = useState<{
    readonly planVersion: number;
    readonly repos: readonly WorkspacePlanRepo[];
  } | null>(null);
  const [supplementText, setSupplementText] = useState("");
  const [manualOverrideConfirmed, setManualOverrideConfirmed] = useState(false);
  const [createMelosIssue, setCreateMelosIssue] = useState(true);
  const [melosProjectAlias, setMelosProjectAlias] = useState("");
  const [melosProjectUserSelected, setMelosProjectUserSelected] = useState(false);
  const [melosIssueTitle, setMelosIssueTitle] = useState("");
  const [melosTitleDirty, setMelosTitleDirty] = useState(false);
  const [deliveryStrategy, setDeliveryStrategy] = useState<KickoffDeliveryStrategy>("local_cr_then_cloud_qa");
  const [melosRecommendLoading, setMelosRecommendLoading] = useState(false);
  const [melosRecommendResult, setMelosRecommendResult] = useState<RecommendMelosProjectOutput | null>(null);
  const [melosRecommendReloadTick, setMelosRecommendReloadTick] = useState(0);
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
  const [expandedBranchEditors, setExpandedBranchEditors] = useState<Readonly<Record<string, boolean>>>({});

  // 卸载守卫、切仓防串态与纯状态协调快照：分离初始化查询序号与已初始化态变更序号（QA + CR P1-4）
  const mountedRef = useRef(true);
  const activeWorkspaceIdRef = useRef(workspaceId);
  activeWorkspaceIdRef.current = workspaceId;
  const syncStateRef = useRef<PlanningPanelSyncState>(createPlanningPanelSyncState(workspaceId));
  const lastMetaVersionRef = useRef<string | null>(null);
  const melosRecommendSeqRef = useRef(0);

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
    lastMetaVersionRef.current = null;
    setViewState(null);
    setDraftPlan(null);
    setSupplementText("");
    setManualOverrideConfirmed(false);
    setCreateMelosIssue(true);
    setMelosProjectAlias("");
    setMelosProjectUserSelected(false);
    setMelosIssueTitle("");
    setMelosTitleDirty(false);
    setDeliveryStrategy("local_cr_then_cloud_qa");
    setMelosRecommendLoading(false);
    setMelosRecommendResult(null);
    melosRecommendSeqRef.current += 1;
    setLoadError(null);
    setBusyAction(null);
    setAbandoned(false);
    setAbandonModalOpen(false);
    setUnlockModalOpen(false);
    setOriginalReqExpanded(false);
    setSupplementExpanded(false);
    setExpandedReasons({});
    setExpandedBranchEditors({});
    if (isCurrentHost && workspaceId) {
      void refreshState();
    } else if (!hostDirectoryQuery.isLoading) {
      setLoading(false);
    }
  }, [hostDirectoryQuery.isLoading, isCurrentHost, refreshState, workspaceId]);

  // 监听宿主 workspace.metadata.multiRepo 变化自动同步最新提案与建仓进度（作为实时事件流双保险，免手工猛点刷新）
  useEffect(() => {
    if (!isCurrentHost || !workspaceId || !workspaceMetaVersion) return;
    if (lastMetaVersionRef.current === null) {
      lastMetaVersionRef.current = workspaceMetaVersion;
      return;
    }
    if (lastMetaVersionRef.current === workspaceMetaVersion) return;
    lastMetaVersionRef.current = workspaceMetaVersion;
    if (syncStateRef.current.hasInitialized) {
      void refreshState();
    }
  }, [isCurrentHost, refreshState, workspaceId, workspaceMetaVersion]);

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
  const hasBoundMelosIssue = Boolean(
    viewState?.meta.melosIssueIdentifier || viewState?.meta.melosIssueId,
  );
  const effectiveCreateMelosIssue =
    viewState?.planningPhase === "proposal_ready" &&
    !hasBoundMelosIssue &&
    createMelosIssue &&
    actions.selectedReposCount > 0;
  const selectedReposForMelos = useMemo(
    () => activeDraftRepos.filter((repo) => repo.selected),
    [activeDraftRepos],
  );
  const selectedRepoAliasesKey = useMemo(
    () =>
      selectedReposForMelos
        .map((repo) => `${repo.alias.trim()}|${repo.repoRoot?.trim() ?? ""}`)
        .sort()
        .join(","),
    [selectedReposForMelos],
  );
  const derivedDefaultMelosTitle = useMemo(
    () =>
      deriveDefaultMelosIssueTitle(
        viewState?.meta.pendingPlan?.summary,
        viewState?.meta.originalRequirementText,
        workspaceDisplayName || viewState?.meta.slug || "",
      ),
    [
      viewState?.meta.originalRequirementText,
      viewState?.meta.pendingPlan?.summary,
      viewState?.meta.slug,
      workspaceDisplayName,
    ],
  );

  // 未手动编辑标题前自动同步提案摘要/首句作为默认 Melos 父单标题
  useEffect(() => {
    if (!melosTitleDirty && derivedDefaultMelosTitle) {
      setMelosIssueTitle(derivedDefaultMelosTitle);
    }
  }, [derivedDefaultMelosTitle, melosTitleDirty]);

  // proposal_ready 且未绑定 Melos 单时，按当前选中代码仓自动推荐 Melos 目标项目（fail-open 不阻断开工）
  useEffect(() => {
    const reqWorkspaceId = workspaceId;
    if (
      !isCurrentHost ||
      !reqWorkspaceId ||
      viewState?.planningPhase !== "proposal_ready" ||
      hasBoundMelosIssue ||
      selectedReposForMelos.length === 0
    ) {
      setMelosRecommendLoading(false);
      return;
    }

    const seq = ++melosRecommendSeqRef.current;
    setMelosRecommendLoading(true);
    const repoAliases = selectedReposForMelos.map((repo) => repo.alias.trim()).filter(Boolean);
    const repoPaths = selectedReposForMelos
      .map((repo) => repo.repoRoot?.trim() ?? "")
      .filter(Boolean);
    const summaryHint = viewState.meta.pendingPlan?.summary?.trim();

    void recommendMelosProject({
      ...(repoAliases.length > 0 ? { repoAliases } : {}),
      ...(repoPaths.length > 0 ? { repoPaths } : {}),
      ...(derivedDefaultMelosTitle ? { title: derivedDefaultMelosTitle } : {}),
      ...(summaryHint ? { requirementSummary: summaryHint.slice(0, 2000) } : {}),
    })
      .then((res) => {
        if (
          !mountedRef.current ||
          activeWorkspaceIdRef.current !== reqWorkspaceId ||
          melosRecommendSeqRef.current !== seq
        ) {
          return;
        }
        setMelosRecommendResult(res);
        setMelosRecommendLoading(false);
        if (res.available) {
          setMelosProjectAlias((prev) => {
            const validExisting =
              melosProjectUserSelected &&
              prev &&
              res.availableProjects.some((proj) => proj.alias === prev);
            if (validExisting) return prev;
            if (res.recommendedProjectAlias) return res.recommendedProjectAlias;
            return res.availableProjects.some((proj) => proj.alias === prev) ? prev : "";
          });
        }
      })
      .catch((err) => {
        if (
          !mountedRef.current ||
          activeWorkspaceIdRef.current !== reqWorkspaceId ||
          melosRecommendSeqRef.current !== seq
        ) {
          return;
        }
        setMelosRecommendLoading(false);
        setMelosRecommendResult({
          available: false,
          recommendedProjectAlias: null,
          confidence: "none",
          matchedRepos: [],
          availableProjects: [],
          reason: err instanceof Error ? err.message : "连接 melos-hub 失败",
        });
      });
  }, [
    derivedDefaultMelosTitle,
    hasBoundMelosIssue,
    isCurrentHost,
    melosProjectUserSelected,
    melosRecommendReloadTick,
    recommendMelosProject,
    selectedRepoAliasesKey,
    selectedReposForMelos,
    viewState?.meta.pendingPlan?.summary,
    viewState?.planningPhase,
    workspaceId,
  ]);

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
        toast.show(target === "planning" ? "已重新启动只读规划会话" : "已重新启动开发会话", {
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
    if (effectiveCreateMelosIssue) {
      if (!melosProjectAlias.trim()) {
        toast.error("请先选择 Melos 目标项目，或关闭「开工时同步创建 Melos 父单」开关");
        return;
      }
      if (!melosIssueTitle.trim()) {
        toast.error("请输入 Melos 父单标题");
        return;
      }
    }
    // 发起前记录变更序号：若等待期间已有 completed/failed 等推送更新状态，绝不用迟到的 provisioning 回包覆盖终态（CR P1-4）
    const mutationReq = beginPlanningMutation(syncStateRef.current);
    setBusyAction("approve");
    try {
      const summaryDesc = viewState?.meta.pendingPlan?.summary?.trim();
      const res = await approveAndCommitPlan({
        workspaceId: reqWorkspaceId,
        expectedPlanVersion: viewState?.meta.pendingPlan?.planVersion,
        repos: [...activeDraftRepos],
        manualOverrideConfirmed,
        deliveryStrategy,
        ...(effectiveCreateMelosIssue
          ? {
              createMelosIssue: true,
              melosProjectAlias: melosProjectAlias.trim(),
              melosIssueTitle: melosIssueTitle.trim(),
              ...(summaryDesc ? { melosIssueDescription: summaryDesc } : {}),
            }
          : {
              createMelosIssue: false,
            }),
      });
      if (!mountedRef.current || activeWorkspaceIdRef.current !== reqWorkspaceId) return;
      const reconciled = reconcilePlanningMutationResult(syncStateRef.current, mutationReq, {
        planningPhase: res.planningPhase,
        meta: res.meta,
      });
      if (reconciled.applied) {
        syncStateRef.current = reconciled.nextState;
        setViewState(reconciled.nextState.viewState);
        toast.show(
          effectiveCreateMelosIssue && res.meta.melosIssueIdentifier
            ? `已创建 Melos 工单 ${res.meta.melosIssueIdentifier}，后台正在准备仓库与 Worktree...`
            : "已确认方案，后台正在准备仓库与 Worktree...",
          { variant: "info" },
        );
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
    deliveryStrategy,
    effectiveCreateMelosIssue,
    manualOverrideConfirmed,
    melosIssueTitle,
    melosProjectAlias,
    queryClient,
    toast,
    viewState?.meta.pendingPlan?.planVersion,
    viewState?.meta.pendingPlan?.summary,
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
      <View onLayout={handlePanelLayout} style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
        <Loading />
      </View>
    );
  }

  if (!isCurrentHost) {
    return (
      <View onLayout={handlePanelLayout} style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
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
      <View onLayout={handlePanelLayout} style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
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
      <View onLayout={handlePanelLayout} style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
        <Loading />
      </View>
    );
  }

  if (loadError && !viewState) {
    return (
      <View onLayout={handlePanelLayout} style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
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

  const isCompactLayout = isMobileOrCompact(layout);
  const { meta, planningPhase, notice, lastEventMessage } = viewState;
  const displayTitle = workspaceDisplayName || meta.slug || workspaceId;
  const pendingPlan = meta.pendingPlan;
  const batchProgress = meta.batchProgress;
  const planningSession = meta.planningSession;
  const devLeadSession = meta.devLeadSession;

  // 终态闭环门禁：done === total && total > 0 时立即切入 ready，彻底消除「1/1 已完成」与「准备中 + 取消建仓」并存矛盾
  const effectivePhase = resolveEffectivePlanningPhase(planningPhase, batchProgress);
  const isEffectivelyReady = effectivePhase === "ready";
  const isProvisioningActive = effectivePhase === "provisioning";
  const isUnlockedReadyZeroRepos =
    planningPhase === "ready" &&
    meta.repos.length === 0 &&
    !(batchProgress && batchProgress.total > 0);

  const badgeColor =
    effectivePhase === "failed"
      ? theme.colors.statusDanger
      : effectivePhase === "proposal_ready"
        ? theme.colors.accent
        : effectivePhase === "ready"
          ? theme.colors.statusSuccess
          : theme.colors.accent;

  const isEmptyReadonlyPhase =
    meta.repos.length === 0 &&
    (effectivePhase === "planning" || effectivePhase === "proposal_ready" || effectivePhase === "failed");

  const reqPreview = extractRequirementPreview(meta.originalRequirementText);
  const canToggleOriginalReq = reqPreview.isTruncated || reqPreview.hasProtocolHeader;
  const failedStepIdx =
    effectivePhase === "failed"
      ? batchProgress?.status === "failed" || (Boolean(pendingPlan) && planningSession?.status !== "failed")
        ? 2
        : 0
      : -1;
  const resolveStepperState = (idx: number): "done" | "current" | "failed" | "pending" => {
    if (effectivePhase === "ready") return "done";
    if (effectivePhase === "provisioning") return idx < 2 ? "done" : idx === 2 ? "current" : "pending";
    if (effectivePhase === "proposal_ready") return idx === 0 ? "done" : idx === 1 ? "current" : "pending";
    if (effectivePhase === "planning") return idx === 0 ? "current" : "pending";
    if (idx < failedStepIdx) return "done";
    if (idx === failedStepIdx) return "failed";
    return "pending";
  };

  const isSupplementOpen = Boolean(pendingPlan?.externalLinkBlocked) || supplementExpanded;
  const unlockedAgentId = devLeadSession?.agentId ?? planningSession?.agentId;
  const sessionStatusLabel = PLANNING_SESSION_STATUS_LABELS[planningSession?.status ?? "creating"];
  const refreshBtnLabel =
    effectivePhase === "planning" || effectivePhase === "proposal_ready" ? "刷新提案" : "刷新状态";

  const reworkRepos = meta.seedContext?.reworkRepos ?? [];
  const isFailedReworkItem = (item: (typeof reworkRepos)[number]) =>
    item.isFailed === true || item.status?.trim().toLowerCase() === "failed";
  const failedReworkCount = reworkRepos.filter(isFailedReworkItem).length;
  const orderedReworkRepos = [...reworkRepos].sort(
    (a, b) => (isFailedReworkItem(a) ? 0 : 1) - (isFailedReworkItem(b) ? 0 : 1),
  );

  const autoCorrectedDraftRepos = activeDraftRepos.filter((r) => Boolean(r.reworkAutoCorrected));
  const pendingFetchDraftRepos = activeDraftRepos.filter((r) => r.remoteBranchPendingFetch === true);

  // 汇总终态每仓展示条目（融合 meta.repos、batchProgress.steps、pendingPlan.repos 与 seedContext.reworkRepos）
  const stepByAlias = new Map((batchProgress?.steps ?? []).map((step) => [step.alias, step]));
  const planRepoByAlias = new Map((pendingPlan?.repos ?? []).map((repo) => [repo.alias, repo]));
  const reworkByNormName = new Map(reworkRepos.map((item) => [normalizeRepoCompareKey(item.repo), item]));

  const readyRepoItems = (() => {
    if (meta.repos.length > 0) {
      return meta.repos.map((binding) => {
        const planRepo = planRepoByAlias.get(binding.alias);
        const step = stepByAlias.get(binding.alias);
        const reworkMatch =
          reworkByNormName.get(normalizeRepoCompareKey(binding.alias)) ??
          reworkByNormName.get(normalizeRepoCompareKey(planRepo?.serviceName));
        const mode: RepoBranchMode = planRepo?.branchMode ?? (reworkMatch ? "checkout-branch" : "branch-off");
        return {
          key: binding.id,
          alias: binding.alias,
          displayName: reworkMatch?.repo || planRepo?.serviceName || binding.alias,
          branch: binding.branch,
          baseBranch: binding.baseBranch,
          role: binding.role,
          branchMode: mode,
          worktreePath: binding.worktreePath,
          checkedOutSha: step?.checkedOutSha ?? reworkMatch?.commitSha?.slice(0, 8),
          fetchedFromRemote: step?.fetchedFromRemote === true,
          autoCorrected: Boolean(planRepo?.reworkAutoCorrected),
        };
      });
    }
    // done === total 瞬间切入终态但 meta.repos 尚在毫秒级落盘窗口时，无缝用已完成步骤 + 提案填充列表
    const fallbackSteps = (batchProgress?.steps ?? []).filter((s) => s.status === "done");
    return fallbackSteps.map((step) => {
      const planRepo = planRepoByAlias.get(step.alias);
      const reworkMatch =
        reworkByNormName.get(normalizeRepoCompareKey(step.alias)) ??
        reworkByNormName.get(normalizeRepoCompareKey(planRepo?.serviceName));
      const mode: RepoBranchMode = planRepo?.branchMode ?? (reworkMatch ? "checkout-branch" : "branch-off");
      return {
        key: step.alias,
        alias: step.alias,
        displayName: reworkMatch?.repo || planRepo?.serviceName || step.alias,
        branch: planRepo?.branch || reworkMatch?.featureBranch || "",
        baseBranch: planRepo?.baseBranch || reworkMatch?.baseBranch || "",
        role: planRepo?.role,
        branchMode: mode,
        worktreePath: "",
        checkedOutSha: step.checkedOutSha ?? reworkMatch?.commitSha?.slice(0, 8),
        fetchedFromRemote: step.fetchedFromRemote === true,
        autoCorrected: Boolean(planRepo?.reworkAutoCorrected),
      };
    });
  })();

  const fetchedReposCount = readyRepoItems.filter((item) => item.fetchedFromRemote).length;
  const readyAutoCorrectedCount = readyRepoItems.filter((item) => item.autoCorrected).length;
  const primaryCheckedOutSha = readyRepoItems.find((item) => item.checkedOutSha)?.checkedOutSha;

  const canOpenDevSessionNow = isUnlockedReadyZeroRepos
    ? Boolean(unlockedAgentId)
    : Boolean(devLeadSession?.agentId);
  const isDevSessionStarting =
    isEffectivelyReady &&
    !isUnlockedReadyZeroRepos &&
    !devLeadSession?.agentId &&
    devLeadSession?.status !== "failed";

  // 可复用片段：只读保护提示条
  const renderReadonlyTip = () =>
    isEmptyReadonlyPhase ? (
      <View
        testID="planning-readonly-tip"
        style={[
          styles.readonlyTip,
          {
            borderColor: `${theme.colors.accent}44`,
            backgroundColor: `${theme.colors.accent}10`,
          },
        ]}
      >
        <Icon name="Info" size={14} color={theme.colors.accent} />
        <Text style={[styles.readonlyTipText, { color: theme.colors.foreground }]}>
          当前规划会话处于只读保护态：确认准备仓库后将自动启动开发会话；若本次仅咨询不改代码，可点击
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
    ) : null;

  // 右栏内容 1：返工原分支基线卡（无 reworkRepos 时不渲染；0 失败时不渲染失败计数文案）
  const renderReworkBaselineCard = () => {
    if (reworkRepos.length === 0) return null;
    const stripeColor = failedReworkCount > 0 ? theme.colors.statusWarning : theme.colors.statusSuccess;
    const statusPillText =
      failedReworkCount > 0
        ? `${reworkRepos.length} 仓 · ${failedReworkCount} 仓待修复`
        : `${reworkRepos.length} 仓已通过`;
    return (
      <View
        testID="planning-rework-repos-banner"
        style={[
          styles.sideCard,
          styles.reworkCard,
          {
            borderColor: theme.colors.border,
            borderLeftColor: stripeColor,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      >
        <View style={styles.rowBetween}>
          <View style={styles.titleRow}>
            <Icon name="Layers" size={14} color={stripeColor} />
            <Text style={[styles.sideCardTitle, { color: theme.colors.foreground }]}>
              返工原分支基线
            </Text>
          </View>
          <View
            style={[
              styles.capsuleBadge,
              {
                borderColor: `${stripeColor}66`,
                backgroundColor: `${stripeColor}16`,
              },
            ]}
          >
            <Text style={[styles.capsuleBadgeText, { color: stripeColor }]}>{statusPillText}</Text>
          </View>
        </View>

        <View style={styles.reworkRepoList}>
          {orderedReworkRepos.map((item, idx) => {
            const failed = isFailedReworkItem(item);
            const shortSha = item.commitSha ? item.commitSha.slice(0, 8) : null;
            const lineageParts = [
              item.baseBranch ? `${item.baseBranch} → ${item.featureBranch}` : item.featureBranch,
              shortSha,
            ].filter(Boolean);
            return (
              <View
                key={`${item.repo}-${item.featureBranch}-${idx}`}
                style={[
                  styles.baselineBox,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <View style={styles.rowBetween}>
                  <Text style={[styles.baselineRepoName, { color: theme.colors.foreground }]}>
                    {item.repo}
                  </Text>
                  <View
                    style={[
                      styles.capsuleBadge,
                      {
                        borderColor: failed ? `${theme.colors.statusDanger}66` : `${theme.colors.statusSuccess}66`,
                        backgroundColor: failed
                          ? `${theme.colors.statusDanger}14`
                          : `${theme.colors.statusSuccess}14`,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.capsuleBadgeText,
                        { color: failed ? theme.colors.statusDanger : theme.colors.statusSuccess },
                      ]}
                    >
                      {failed ? "待修复" : "✓ 已通过"}
                    </Text>
                  </View>
                </View>
                <Text style={[styles.baselineLineage, { color: theme.colors.foreground }]}>
                  {lineageParts.join(" · ")}
                </Text>
                <View style={styles.proofRow}>
                  <View
                    style={[
                      styles.miniTag,
                      {
                        borderColor: `${theme.colors.accent}55`,
                        backgroundColor: `${theme.colors.accent}12`,
                      },
                    ]}
                  >
                    <Text style={[styles.miniTagText, { color: theme.colors.accent }]}>检出原分支</Text>
                  </View>
                </View>
              </View>
            );
          })}
        </View>
      </View>
    );
  };

  // 右栏内容 2：原始需求摘要盒（带展开/收起切换）
  const renderRequirementSummaryBox = () => {
    if (!meta.originalRequirementText) return null;
    return (
      <View
        style={[
          styles.reqSummaryBox,
          { borderTopColor: theme.colors.border },
        ]}
      >
        <View style={styles.rowBetween}>
          <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted, flex: 1 }]}>
            原始需求摘要
            {reqPreview.hasProtocolHeader ? "（已收起内部协议）" : ""}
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
    );
  };

  // 右栏内容 3：就绪终态回执卡 vs 规划实时进度流卡
  const renderContextProgressCard = () => {
    if (isEffectivelyReady && !isUnlockedReadyZeroRepos) {
      return (
        <>
          <View
            testID="planning-ready-receipt-card"
            style={[
              styles.sideCard,
              styles.reworkCard,
              {
                borderColor: theme.colors.border,
                borderLeftColor: theme.colors.statusSuccess,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          >
            <View style={styles.rowBetween}>
              <Text style={[styles.sideCardTitle, { color: theme.colors.foreground }]}>建仓同步回执</Text>
              <View
                style={[
                  styles.capsuleBadge,
                  {
                    borderColor: `${theme.colors.statusSuccess}66`,
                    backgroundColor: `${theme.colors.statusSuccess}16`,
                  },
                ]}
              >
                <Text style={[styles.capsuleBadgeText, { color: theme.colors.statusSuccess }]}>校验通过</Text>
              </View>
            </View>
            <View style={styles.receiptList}>
              <View style={styles.receiptRow}>
                <Text style={[styles.receiptKey, { color: theme.colors.foregroundMuted }]}>工作区仓库</Text>
                <Text style={[styles.receiptVal, { color: theme.colors.statusSuccess }]}>
                  ✓ {readyRepoItems.length} 仓全部就位
                </Text>
              </View>
              <View style={styles.receiptRow}>
                <Text style={[styles.receiptKey, { color: theme.colors.foregroundMuted }]}>远端按需拉取</Text>
                <Text style={[styles.receiptVal, { color: theme.colors.foreground }]}>
                  {fetchedReposCount > 0 ? `✓ 已同步 ${fetchedReposCount} 仓` : "本地分支直接检出"}
                </Text>
              </View>
              <View style={styles.receiptRow}>
                <Text style={[styles.receiptKey, { color: theme.colors.foregroundMuted }]}>防偏保护记录</Text>
                <Text style={[styles.receiptVal, { color: theme.colors.foreground }]}>
                  {readyAutoCorrectedCount > 0
                    ? `已自动拉回 ${readyAutoCorrectedCount} 处分支偏离`
                    : "全部命中目标分支"}
                </Text>
              </View>
              {primaryCheckedOutSha ? (
                <View style={styles.receiptRow}>
                  <Text style={[styles.receiptKey, { color: theme.colors.foregroundMuted }]}>检出基线提交</Text>
                  <Text style={[styles.receiptVal, { color: theme.colors.foreground }]}>{primaryCheckedOutSha}</Text>
                </View>
              ) : null}
              {meta.seedContext?.domain ? (
                <View style={styles.receiptRow}>
                  <Text style={[styles.receiptKey, { color: theme.colors.foregroundMuted }]}>业务域上下文</Text>
                  <Text style={[styles.receiptVal, { color: theme.colors.foreground }]}>{meta.seedContext.domain}</Text>
                </View>
              ) : null}
            </View>
          </View>

          <View
            style={[
              styles.sideCard,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <Text style={[styles.sideCardTitle, { color: theme.colors.foreground }]}>
              进入开发会话后将自动就位
            </Text>
            <View style={styles.checklist}>
              <View style={styles.checklistItem}>
                <Icon name="CheckCircle2" size={13} color={theme.colors.statusSuccess} />
                <Text style={[styles.itemHint, { color: theme.colors.foreground, flex: 1 }]}>
                  自动注入需求上下文、选仓结论与返工基线信息
                </Text>
              </View>
              <View style={styles.checklistItem}>
                <Icon name="CheckCircle2" size={13} color={theme.colors.statusSuccess} />
                <Text style={[styles.itemHint, { color: theme.colors.foreground, flex: 1 }]}>
                  隔离 Worktree 写权限已就位，零污染主仓工作区
                </Text>
              </View>
              <View style={styles.checklistItem}>
                <Icon name="CheckCircle2" size={13} color={theme.colors.statusSuccess} />
                <Text style={[styles.itemHint, { color: theme.colors.foreground, flex: 1 }]}>
                  可直接在目标分支续改并提交，无需重复描述背景
                </Text>
              </View>
            </View>
            {renderRequirementSummaryBox()}
          </View>
        </>
      );
    }

    return (
      <View
        testID="planning-live-progress-card"
        style={[
          styles.sideCard,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <View style={styles.rowBetween}>
          <Text style={[styles.sideCardTitle, { color: theme.colors.foreground }]}>规划实时进度</Text>
          <View
            style={[
              styles.capsuleBadge,
              {
                borderColor:
                  planningSession?.status === "failed"
                    ? `${theme.colors.statusDanger}66`
                    : `${theme.colors.statusSuccess}66`,
                backgroundColor:
                  planningSession?.status === "failed"
                    ? `${theme.colors.statusDanger}14`
                    : `${theme.colors.statusSuccess}14`,
              },
            ]}
          >
            <Text
              style={[
                styles.capsuleBadgeText,
                {
                  color:
                    planningSession?.status === "failed"
                      ? theme.colors.statusDanger
                      : theme.colors.statusSuccess,
                },
              ]}
            >
              {sessionStatusLabel}
            </Text>
          </View>
        </View>

        <View style={styles.timelineList}>
          {reworkRepos.length > 0 ? (
            <View style={styles.timelineItem}>
              <Icon name="CheckCircle2" size={14} color={theme.colors.statusSuccess} />
              <View style={styles.timelineBody}>
                <Text style={[styles.timelineTitle, { color: theme.colors.foreground }]}>
                  已透传原交付基线与分支上下文
                </Text>
                <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                  锁定 {reworkRepos.length} 个返工仓库，优先对齐原交付分支
                </Text>
              </View>
            </View>
          ) : null}

          {autoCorrectedDraftRepos.length > 0 ? (
            <View style={styles.timelineItem}>
              <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
              <View style={styles.timelineBody}>
                <Text style={[styles.timelineTitle, { color: theme.colors.foreground }]}>
                  自动防偏保护拦截 {autoCorrectedDraftRepos.length} 处分支偏离
                </Text>
                <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                  已自动拉回原交付分支，防止新建偏离分支
                </Text>
              </View>
            </View>
          ) : null}

          {pendingFetchDraftRepos.length > 0 ? (
            <View style={styles.timelineItem}>
              <Icon name="CheckCircle2" size={14} color={theme.colors.accent} />
              <View style={styles.timelineBody}>
                <Text style={[styles.timelineTitle, { color: theme.colors.foreground }]}>
                  远端分支探测就绪（{pendingFetchDraftRepos.length} 仓）
                </Text>
                <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                  确认方案后将按需拉取单分支并挂载 Worktree
                </Text>
              </View>
            </View>
          ) : null}

          {pendingPlan ? (
            <View style={styles.timelineItem}>
              <Icon name="CheckCircle2" size={14} color={theme.colors.statusSuccess} />
              <View style={styles.timelineBody}>
                <Text style={[styles.timelineTitle, { color: theme.colors.foreground }]}>
                  建仓提案（v{pendingPlan.planVersion}）已自动同步
                </Text>
                <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                  {isProvisioningActive
                    ? `后台正在准备仓库（${batchProgress?.completed ?? 0} / ${batchProgress?.total ?? 0}）`
                    : "核对左侧分支清单后即可一键准备仓库"}
                </Text>
              </View>
            </View>
          ) : (
            <View style={styles.timelineItem}>
              <Icon name="Bot" size={14} color={theme.colors.accent} />
              <View style={styles.timelineBody}>
                <Text style={[styles.timelineTitle, { color: theme.colors.foreground }]}>
                  等待规划会话生成结构化提案
                </Text>
                <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                  提案生成后将自动推送至本面板，无需手动反复刷新
                </Text>
              </View>
            </View>
          )}
        </View>

        {renderRequirementSummaryBox()}
      </View>
    );
  };

  return (
    <>
      <ScrollView
        onLayout={handlePanelLayout}
        style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
        contentContainerStyle={[styles.container, isWideLayout && styles.containerWide]}
      >
        <View style={styles.shell}>
          {/* 顶部标题、当前阶段胶囊与连贯 4 步进度条 */}
          <View
            style={[
              styles.sectionCard,
              {
                borderColor: isEffectivelyReady ? `${theme.colors.statusSuccess}66` : theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          >
            <View style={styles.rowBetween}>
              <View style={styles.titleRow}>
                <View
                  style={[
                    styles.titleIconBox,
                    {
                      borderColor: isEffectivelyReady ? theme.colors.statusSuccess : `${theme.colors.accent}55`,
                      backgroundColor: isEffectivelyReady
                        ? theme.colors.statusSuccess
                        : `${theme.colors.accent}14`,
                    },
                  ]}
                >
                  <Icon
                    name={isEffectivelyReady ? "Check" : "Layers"}
                    size={15}
                    color={isEffectivelyReady ? theme.colors.accentForeground : theme.colors.accent}
                  />
                </View>
                <Text style={[styles.screenTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
                  {displayTitle}
                </Text>
                {meta.melosIssueIdentifier ? (
                  <View
                    testID="planning-melos-badge"
                    style={[
                      styles.phaseBadge,
                      { borderColor: `${theme.colors.accent}66`, backgroundColor: `${theme.colors.accent}12` },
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
                    isEffectivelyReady
                      ? {
                          borderColor: theme.colors.statusSuccess,
                          backgroundColor: theme.colors.statusSuccess,
                        }
                      : {
                          borderColor: `${badgeColor}77`,
                          backgroundColor: `${badgeColor}14`,
                        },
                  ]}
                >
                  <Text
                    style={[
                      styles.phaseBadgeText,
                      { color: isEffectivelyReady ? theme.colors.accentForeground : badgeColor },
                    ]}
                  >
                    {PHASE_LABELS[effectivePhase]}
                  </Text>
                </View>

                {!isEffectivelyReady ? (
                  <Pressable
                    testID="planning-refresh-btn"
                    accessibilityRole="button"
                    accessibilityLabel="刷新规划状态"
                    onPress={() => void refreshState()}
                    style={[
                      styles.refreshBtn,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                    ]}
                  >
                    <Icon name="RefreshCw" size={13} color={theme.colors.foreground} />
                    <Text style={[styles.refreshBtnText, { color: theme.colors.foreground }]}>
                      {refreshBtnLabel}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>

            {/* 连贯 4 步进度条（带实线连接器与高对比度完成态/当前态） */}
            <View
              testID="planning-stepper"
              style={[
                styles.stepper,
                {
                  borderColor: isEffectivelyReady ? `${theme.colors.statusSuccess}55` : theme.colors.border,
                  backgroundColor: isEffectivelyReady
                    ? `${theme.colors.statusSuccess}0D`
                    : theme.colors.surface0,
                },
              ]}
            >
              {PLANNING_STEPPER_ITEMS.map((step, idx) => {
                const st = resolveStepperState(idx);
                const prevDone = idx > 0 && resolveStepperState(idx - 1) === "done";
                const dotBg =
                  st === "done"
                    ? theme.colors.statusSuccess
                    : st === "current"
                      ? `${theme.colors.accent}1A`
                      : st === "failed"
                        ? `${theme.colors.statusDanger}1A`
                        : theme.colors.surface2;
                const dotBorder =
                  st === "done"
                    ? theme.colors.statusSuccess
                    : st === "current"
                      ? theme.colors.accent
                      : st === "failed"
                        ? theme.colors.statusDanger
                        : theme.colors.border;
                const labelColor =
                  st === "done"
                    ? theme.colors.statusSuccess
                    : st === "current"
                      ? theme.colors.foreground
                      : st === "failed"
                        ? theme.colors.statusDanger
                        : theme.colors.foregroundMuted;
                const stepSubTag =
                  st === "current"
                    ? effectivePhase === "proposal_ready"
                      ? "待确认"
                      : "进行中"
                    : idx === 3 && st === "done"
                      ? "已就绪"
                      : null;

                return (
                  <View key={step.num} style={[styles.stepSlot, idx > 0 && styles.stepSlotGrow]}>
                    {idx > 0 ? (
                      <View
                        style={[
                          styles.stepConnector,
                          {
                            backgroundColor: prevDone ? theme.colors.statusSuccess : theme.colors.border,
                          },
                        ]}
                      />
                    ) : null}
                    <View style={styles.stepItem}>
                      <View
                        style={[
                          styles.stepDot,
                          {
                            backgroundColor: dotBg,
                            borderColor: dotBorder,
                            borderWidth: st === "current" ? 2 : 1,
                          },
                        ]}
                      >
                        {st === "done" ? (
                          <Icon name="Check" size={11} color={theme.colors.accentForeground} />
                        ) : st === "failed" ? (
                          <Icon name="X" size={11} color={theme.colors.statusDanger} />
                        ) : (
                          <Text
                            style={[
                              styles.stepDotText,
                              { color: st === "current" ? theme.colors.accent : theme.colors.foregroundMuted },
                            ]}
                          >
                            {step.num}
                          </Text>
                        )}
                      </View>
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.stepLabel,
                          {
                            color: labelColor,
                            fontWeight: st === "current" || st === "failed" ? "700" : st === "done" ? "600" : "500",
                          },
                        ]}
                      >
                        {step.label}
                      </Text>
                      {stepSubTag && isWideLayout ? (
                        <View
                          style={[
                            styles.stepSubPill,
                            {
                              backgroundColor:
                                st === "done"
                                  ? `${theme.colors.statusSuccess}22`
                                  : `${theme.colors.accent}1A`,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.stepSubPillText,
                              { color: st === "done" ? theme.colors.statusSuccess : theme.colors.accent },
                            ]}
                          >
                            {stepSubTag}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  </View>
                );
              })}
            </View>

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

          {/* 主体双栏区（宽屏左右分栏消灭 45%–55% 死白，窄屏自然单栏堆叠） */}
          <View style={isWideLayout ? styles.twoColGrid : styles.singleColGrid}>
            {/* 左主流程列 */}
            <View style={isWideLayout ? styles.mainCol : styles.fullCol}>
              {/* 阶段 1：planning（只读规划会话进行中 / 失败重试 / 放弃） */}
              {effectivePhase === "planning" ? (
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
                    当前状态：{sessionStatusLabel}。你可以直接打开规划对话查看分析过程，或切到其他工作区稍后回来查看自动推送的提案。
                  </Text>
                  {renderReadonlyTip()}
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

              {/* 阶段 2：proposal_ready（建仓提案就绪卡 + 防偏自动纠偏高亮 + 按需 fetch 证明 + 轻量手动改分支） */}
              {effectivePhase === "proposal_ready" && pendingPlan ? (
                <View
                  testID="proposal-ready-card"
                  style={[
                    styles.sectionCard,
                    { borderColor: `${theme.colors.accent}55`, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  <View style={styles.rowBetween}>
                    <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                      <View style={styles.repoHeaderLine}>
                        <Icon name="Layers" size={16} color={theme.colors.accent} />
                        <Text style={[styles.sectionTitle, { color: theme.colors.foreground, flex: 0 }]}>
                          建仓提案已自动就绪（v{pendingPlan.planVersion}）
                        </Text>
                        <View
                          style={[
                            styles.capsuleBadge,
                            {
                              borderColor: `${theme.colors.statusSuccess}66`,
                              backgroundColor: `${theme.colors.statusSuccess}14`,
                            },
                          ]}
                        >
                          <Text style={[styles.capsuleBadgeText, { color: theme.colors.statusSuccess }]}>
                            ● 事件自动推送
                          </Text>
                        </View>
                      </View>
                      <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                        已选 {actions.selectedReposCount} / {activeDraftRepos.length} 仓 · 核对分支与同步方式后一键准备仓库
                      </Text>
                    </View>
                    {actions.canOpenPlanningSession ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => openAgentSession(planningSession?.agentId)}
                        style={[
                          styles.compactActionBtn,
                          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                        ]}
                      >
                        <Icon name="Bot" size={13} color={theme.colors.foreground} />
                        <Text style={[styles.compactActionBtnText, { color: theme.colors.foreground }]}>
                          打开规划对话
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>

                  {/* 自动防偏保护高亮块（凡触发 reworkAutoCorrected 均醒目呈现 AI 提议 → 已拉回原交付分支） */}
                  {autoCorrectedDraftRepos.map((repo) => {
                    const correction = repo.reworkAutoCorrected!;
                    const proposedText = formatProposedBranchText(correction);
                    return (
                      <View
                        key={`autocorrect-${repo.key}`}
                        testID={`planning-rework-autocorrected-${repo.key}`}
                        style={[
                          styles.guardrailBox,
                          {
                            borderColor: `${theme.colors.statusWarning}77`,
                            borderLeftColor: theme.colors.statusWarning,
                            backgroundColor: `${theme.colors.statusWarning}10`,
                          },
                        ]}
                      >
                        <View style={styles.rowBetween}>
                          <View style={styles.titleRow}>
                            <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
                            <Text style={[styles.guardrailTitle, { color: theme.colors.foreground }]}>
                              自动防偏保护已触发：AI 提议 {proposedText} → 已拉回原交付分支 {correction.correctedBranch}
                            </Text>
                          </View>
                          <View
                            style={[
                              styles.capsuleBadge,
                              {
                                borderColor: theme.colors.statusSuccess,
                                backgroundColor: theme.colors.statusSuccess,
                              },
                            ]}
                          >
                            <Text style={[styles.capsuleBadgeText, { color: theme.colors.accentForeground }]}>
                              已自动拉回
                            </Text>
                          </View>
                        </View>
                        <View
                          style={[
                            styles.diffFlowRow,
                            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                          ]}
                        >
                          <View
                            style={[
                              styles.diffChip,
                              {
                                borderColor: `${theme.colors.statusDanger}55`,
                                backgroundColor: `${theme.colors.statusDanger}12`,
                              },
                            ]}
                          >
                            <Text style={[styles.diffBadText, { color: theme.colors.statusDanger }]}>
                              AI 提议：{proposedText}
                            </Text>
                          </View>
                          <Icon name="ArrowRight" size={13} color={theme.colors.statusSuccess} />
                          <View
                            style={[
                              styles.diffChip,
                              {
                                borderColor: `${theme.colors.statusSuccess}66`,
                                backgroundColor: `${theme.colors.statusSuccess}14`,
                              },
                            ]}
                          >
                            <Text style={[styles.diffGoodText, { color: theme.colors.statusSuccess }]}>
                              已拉回原交付分支：{correction.correctedBranch}
                            </Text>
                          </View>
                        </View>
                        <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                          检测到工单已有返工交付分支，系统已自动修正为「检出原分支」，避免代码分叉或丢失前置提交。
                        </Text>
                      </View>
                    );
                  })}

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
                                  borderColor: planSource ? `${theme.colors.accent}55` : theme.colors.border,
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

                  {/* 提案仓库列表（完整仓名、分支动作胶囊、按需 fetch 证明、轻量手动改分支覆盖入口） */}
                  <View style={{ gap: 10 }}>
                    {activeDraftRepos.map((repo) => {
                      const currentRole: RepoRole = repo.role ?? "write";
                      const reasonText = repo.reason ?? "";
                      const isLongReason = reasonText.length > LONG_REASON_THRESHOLD;
                      const isReasonExpanded = Boolean(expandedReasons[repo.key]);
                      const hasBlockingIssues = Boolean(repo.blockingIssues && repo.blockingIssues.length > 0);
                      const isBranchEditorOpen = Boolean(expandedBranchEditors[repo.key]) || hasBlockingIssues;
                      const modeLabel =
                        currentRole === "reference"
                          ? "只读参考"
                          : BRANCH_MODE_LABELS[repo.branchMode ?? "branch-off"];
                      return (
                        <View
                          key={repo.key}
                          style={[
                            styles.repoCard,
                            {
                              borderColor: repo.selected ? `${theme.colors.accent}88` : theme.colors.border,
                              backgroundColor: theme.colors.surface0,
                              opacity: repo.selected ? 1 : 0.68,
                            },
                          ]}
                        >
                          {/* 顶行：左侧勾选与完整仓名 + 右侧独立「手动改分支」按钮（严格平级零嵌套 Pressable） */}
                          <View style={styles.repoTopBar}>
                            <Pressable
                              accessibilityRole="checkbox"
                              accessibilityState={{ checked: repo.selected }}
                              aria-checked={repo.selected}
                              onPress={() =>
                                setDraftPlan((prev) =>
                                  prev
                                    ? { ...prev, repos: togglePlanRepoSelected(prev.repos, repo.key) }
                                    : {
                                        planVersion: pendingPlan.planVersion,
                                        repos: togglePlanRepoSelected(activeDraftRepos, repo.key),
                                      },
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
                                  <Text style={[styles.repoTitle, { color: theme.colors.foreground }]}>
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

                            <Pressable
                              testID={`planning-repo-edit-branch-${repo.key}`}
                              accessibilityRole="button"
                              accessibilityLabel={isBranchEditorOpen ? "收起手动改分支" : "手动改分支"}
                              onPress={() =>
                                setExpandedBranchEditors((prev) => ({
                                  ...prev,
                                  [repo.key]: !prev[repo.key],
                                }))
                              }
                              style={[
                                styles.overrideBtn,
                                {
                                  borderColor: isBranchEditorOpen ? theme.colors.accent : theme.colors.border,
                                  backgroundColor: theme.colors.surface1,
                                },
                              ]}
                            >
                              <Icon
                                name="Pencil"
                                size={12}
                                color={isBranchEditorOpen ? theme.colors.accent : theme.colors.foregroundMuted}
                              />
                              <Text
                                style={[
                                  styles.overrideBtnText,
                                  { color: isBranchEditorOpen ? theme.colors.accent : theme.colors.foreground },
                                ]}
                              >
                                {isBranchEditorOpen ? "收起编辑" : "手动改分支"}
                              </Text>
                            </Pressable>
                          </View>

                          {/* 清晰分支语义摘要行 */}
                          <View style={styles.branchSummaryRow}>
                            <View
                              style={[
                                styles.branchModeTag,
                                {
                                  borderColor: `${theme.colors.statusSuccess}66`,
                                  backgroundColor: `${theme.colors.statusSuccess}16`,
                                },
                              ]}
                            >
                              <Text style={[styles.branchModeTagText, { color: theme.colors.statusSuccess }]}>
                                {modeLabel}
                              </Text>
                            </View>
                            <View
                              style={[
                                styles.branchCodePill,
                                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                              ]}
                            >
                              <Text style={[styles.branchCodeText, { color: theme.colors.foreground }]}>
                                {currentRole === "reference" ? repo.baseBranch || repo.branch : repo.branch}
                              </Text>
                            </View>
                            {repo.baseBranch && currentRole !== "reference" ? (
                              <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                                基线 {repo.baseBranch}
                              </Text>
                            ) : null}
                            {repo.reworkAutoCorrected ? (
                              <View
                                style={[
                                  styles.miniTag,
                                  {
                                    borderColor: `${theme.colors.statusWarning}77`,
                                    backgroundColor: `${theme.colors.statusWarning}16`,
                                  },
                                ]}
                              >
                                <Text style={[styles.miniTagText, { color: theme.colors.statusWarning }]}>
                                  已自动纠偏
                                </Text>
                              </View>
                            ) : null}
                          </View>

                          {/* 远端分支待按需 fetch 探测证明胶囊 */}
                          {repo.remoteBranchPendingFetch ? (
                            <View
                              testID={`planning-remote-pending-fetch-${repo.key}`}
                              style={[
                                styles.fetchProofBanner,
                                {
                                  borderColor: `${theme.colors.accent}55`,
                                  backgroundColor: `${theme.colors.accent}12`,
                                },
                              ]}
                            >
                              <Icon name="CheckCircle2" size={14} color={theme.colors.accent} />
                              <Text style={[styles.fetchProofText, { color: theme.colors.accent }]}>
                                远端分支探测就绪 · 建仓时将按需拉取同步
                              </Text>
                            </View>
                          ) : null}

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
                                  style={[styles.roleOpt, active && { backgroundColor: activeBg }]}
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

                          {hasBlockingIssues ? (
                            <Text style={[styles.itemHint, { color: theme.colors.statusDanger }]}>
                              门控提示：
                              {repo.blockingIssues
                                .map((issue) => (typeof issue === "string" ? issue : issue.message))
                                .filter(Boolean)
                                .join("；")}
                            </Text>
                          ) : null}

                          {/* 轻量手动改分支覆盖表单（点击「手动改分支」或含阻断项时展开） */}
                          {isBranchEditorOpen ? (
                            <View
                              style={[
                                styles.branchEditorPanel,
                                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                              ]}
                            >
                              {currentRole !== "reference" ? (
                                <View style={styles.rowCompact}>
                                  <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                                    分支策略：
                                  </Text>
                                  {(["checkout-branch", "branch-off"] as const).map((modeOpt) => {
                                    const active = (repo.branchMode ?? "branch-off") === modeOpt;
                                    return (
                                      <Pressable
                                        key={modeOpt}
                                        accessibilityRole="button"
                                        onPress={() =>
                                          setDraftPlan((prev) => ({
                                            planVersion: prev?.planVersion ?? pendingPlan.planVersion,
                                            repos: updatePlanRepoField(prev?.repos ?? activeDraftRepos, repo.key, {
                                              branchMode: modeOpt,
                                            }),
                                          }))
                                        }
                                        style={[
                                          styles.modeSwitchChip,
                                          {
                                            borderColor: active ? theme.colors.accent : theme.colors.border,
                                            backgroundColor: active
                                              ? `${theme.colors.accent}18`
                                              : theme.colors.surface0,
                                          },
                                        ]}
                                      >
                                        <Text
                                          style={[
                                            styles.modeSwitchChipText,
                                            {
                                              color: active ? theme.colors.accent : theme.colors.foregroundMuted,
                                              fontWeight: active ? "700" : "500",
                                            },
                                          ]}
                                        >
                                          {BRANCH_MODE_LABELS[modeOpt]}
                                        </Text>
                                      </Pressable>
                                    );
                                  })}
                                </View>
                              ) : null}

                              <View style={styles.inlineInputs}>
                                <View style={styles.inlineField}>
                                  <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                                    子仓别名
                                  </Text>
                                  <TextInput
                                    value={repo.alias}
                                    onChangeText={(text) =>
                                      setDraftPlan((prev) => ({
                                        planVersion: prev?.planVersion ?? pendingPlan.planVersion,
                                        repos: updatePlanRepoField(prev?.repos ?? activeDraftRepos, repo.key, {
                                          alias: text,
                                        }),
                                      }))
                                    }
                                    style={[
                                      styles.input,
                                      {
                                        borderColor: theme.colors.border,
                                        backgroundColor: theme.colors.surface0,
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
                                          backgroundColor: theme.colors.surface0,
                                          color: theme.colors.foreground,
                                        },
                                      ]}
                                    />
                                  </View>
                                ) : (
                                  <>
                                    <View style={styles.inlineField}>
                                      <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                                        目标分支
                                      </Text>
                                      <TextInput
                                        value={repo.branch}
                                        onChangeText={(text) =>
                                          setDraftPlan((prev) => ({
                                            planVersion: prev?.planVersion ?? pendingPlan.planVersion,
                                            repos: updatePlanRepoField(prev?.repos ?? activeDraftRepos, repo.key, {
                                              branch: text,
                                            }),
                                          }))
                                        }
                                        style={[
                                          styles.input,
                                          {
                                            borderColor: theme.colors.border,
                                            backgroundColor: theme.colors.surface0,
                                            color: theme.colors.foreground,
                                          },
                                        ]}
                                      />
                                    </View>
                                    <View style={styles.inlineField}>
                                      <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                                        基准分支
                                      </Text>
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
                                            backgroundColor: theme.colors.surface0,
                                            color: theme.colors.foreground,
                                          },
                                        ]}
                                      />
                                    </View>
                                  </>
                                )}
                              </View>
                            </View>
                          ) : null}
                        </View>
                      );
                    })}
                  </View>

                  {renderReadonlyTip()}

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

                  {/* 焊点 2：开工确认卡内嵌 Melos 联动块（已绑单只读展示，未绑单支持自动推荐 + 原子建父单） */}
                  {hasBoundMelosIssue ? (
                    <View
                      testID="planning-melos-bound-card"
                      style={[
                        styles.melosBox,
                        {
                          borderColor: `${theme.colors.accent}66`,
                          backgroundColor: `${theme.colors.accent}0e`,
                        },
                      ]}
                    >
                      <View style={styles.rowCompact}>
                        <Icon name="CheckCircle2" size={14} color={theme.colors.accent} />
                        <Text style={[styles.fieldLabel, { color: theme.colors.foreground, flex: 1 }]}>
                          已绑定 Melos 工单：{meta.melosIssueIdentifier || meta.melosIssueId}
                          {meta.melosProjectAlias ? ` · 项目 ${meta.melosProjectAlias}` : ""}
                        </Text>
                      </View>
                    </View>
                  ) : (
                    <View
                      testID="planning-melos-kickoff-card"
                      style={[
                        styles.melosBox,
                        {
                          borderColor: effectiveCreateMelosIssue
                            ? `${theme.colors.statusSuccess}66`
                            : theme.colors.border,
                          backgroundColor: theme.colors.surface0,
                        },
                      ]}
                    >
                      <Pressable
                        testID="planning-melos-create-toggle"
                        accessibilityRole="switch"
                        accessibilityState={{
                          checked: effectiveCreateMelosIssue,
                          disabled: actions.selectedReposCount === 0,
                        }}
                        disabled={actions.selectedReposCount === 0}
                        onPress={() => setCreateMelosIssue((prev) => !prev)}
                        style={styles.melosToggleRow}
                      >
                        <Icon
                          name={effectiveCreateMelosIssue ? "CheckSquare" : "Square"}
                          size={16}
                          color={
                            actions.selectedReposCount === 0
                              ? theme.colors.foregroundMuted
                              : effectiveCreateMelosIssue
                                ? theme.colors.statusSuccess
                                : theme.colors.foregroundMuted
                          }
                        />
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text
                            style={[
                              styles.fieldLabel,
                              {
                                color:
                                  actions.selectedReposCount === 0
                                    ? theme.colors.foregroundMuted
                                    : theme.colors.foreground,
                              },
                            ]}
                          >
                            开工时同步创建 Melos 父单
                          </Text>
                          <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                            {actions.selectedReposCount === 0
                              ? "0 仓纯咨询默认关闭且不创建 Melos 工单"
                              : "有选定代码仓默认开启 · 可随时关闭仅拉仓开工"}
                          </Text>
                        </View>
                        <View
                          style={[
                            styles.melosStatusPill,
                            {
                              borderColor: effectiveCreateMelosIssue
                                ? theme.colors.statusSuccess
                                : theme.colors.border,
                              backgroundColor: effectiveCreateMelosIssue
                                ? `${theme.colors.statusSuccess}18`
                                : theme.colors.surface1,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.melosStatusPillText,
                              {
                                color: effectiveCreateMelosIssue
                                  ? theme.colors.statusSuccess
                                  : theme.colors.foregroundMuted,
                              },
                            ]}
                          >
                            {effectiveCreateMelosIssue ? "ON" : "OFF"}
                          </Text>
                        </View>
                      </Pressable>

                      {effectiveCreateMelosIssue ? (
                        <View style={{ gap: 8 }}>
                          {melosRecommendLoading ? (
                            <View style={styles.rowCompact}>
                              <Loading />
                              <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                                正在根据选中仓库自动推荐 Melos 项目...
                              </Text>
                            </View>
                          ) : melosRecommendResult && !melosRecommendResult.available ? (
                            <View
                              testID="planning-melos-offline-banner"
                              style={[
                                styles.alertBanner,
                                {
                                  borderColor: theme.colors.statusWarning,
                                  backgroundColor: `${theme.colors.statusWarning}12`,
                                },
                              ]}
                            >
                              <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                              <View style={{ flex: 1, gap: 4 }}>
                                <Text style={[styles.itemHint, { color: theme.colors.statusWarning }]}>
                                  Melos 推荐服务暂不可用：{melosRecommendResult.reason || "melos-hub 未就绪"}
                                </Text>
                                <View style={styles.rowCompact}>
                                  <Pressable
                                    testID="planning-melos-retry-recommend-btn"
                                    accessibilityRole="button"
                                    onPress={() => setMelosRecommendReloadTick((v) => v + 1)}
                                    style={styles.inlineLinkBtn}
                                  >
                                    <Text style={[styles.inlineLinkText, { color: theme.colors.accent }]}>
                                      重试匹配
                                    </Text>
                                  </Pressable>
                                  <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                                    · 或关闭上方开关直接拉仓开工
                                  </Text>
                                </View>
                              </View>
                            </View>
                          ) : null}

                          {/* 目标 Melos 项目选择器 */}
                          <View testID="planning-melos-project-picker" style={{ gap: 4 }}>
                            <View style={styles.rowBetween}>
                              <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                                自动推断项目
                              </Text>
                              {melosRecommendResult?.available &&
                              melosRecommendResult.recommendedProjectAlias &&
                              melosRecommendResult.confidence !== "none" ? (
                                <Text style={[styles.itemHint, { color: theme.colors.statusSuccess }]}>
                                  自动匹配（{melosRecommendResult.matchedRepos.length} 仓命中）
                                </Text>
                              ) : null}
                            </View>
                            {(melosRecommendResult?.availableProjects ?? []).length > 0 ? (
                              <View style={styles.melosChipRow}>
                                {(melosRecommendResult?.availableProjects ?? []).map((proj) => {
                                  const selected = melosProjectAlias === proj.alias;
                                  return (
                                    <Pressable
                                      key={proj.alias}
                                      testID={`planning-melos-project-opt-${proj.alias}`}
                                      accessibilityRole="button"
                                      accessibilityState={{ selected }}
                                      onPress={() => {
                                        setMelosProjectUserSelected(true);
                                        setMelosProjectAlias(proj.alias);
                                      }}
                                      style={[
                                        styles.melosProjectChip,
                                        {
                                          borderColor: selected
                                            ? theme.colors.statusWarning
                                            : theme.colors.border,
                                          backgroundColor: selected
                                            ? `${theme.colors.statusWarning}1f`
                                            : theme.colors.surface1,
                                        },
                                      ]}
                                    >
                                      <Text
                                        style={[
                                          styles.melosProjectChipText,
                                          {
                                            color: selected
                                              ? theme.colors.statusWarning
                                              : theme.colors.foreground,
                                            fontWeight: selected ? "700" : "500",
                                          },
                                        ]}
                                      >
                                        {proj.name} ({proj.alias})
                                        {proj.matchedRepoCount > 0 ? ` · 命中 ${proj.matchedRepoCount}` : ""}
                                      </Text>
                                    </Pressable>
                                  );
                                })}
                              </View>
                            ) : !melosRecommendLoading ? (
                              <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                                暂无可选 Melos 项目，请重试匹配或关闭同步建单开关后继续开工
                              </Text>
                            ) : null}
                          </View>

                          {/* 自动生成工单标题输入 */}
                          <View style={{ gap: 4 }}>
                            <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                              工单标题（自动生成，可微调）
                            </Text>
                            <TextInput
                              testID="planning-melos-title-input"
                              value={melosIssueTitle}
                              maxLength={200}
                              placeholder="输入 Melos 父单标题..."
                              placeholderTextColor={theme.colors.foregroundMuted}
                              onChangeText={(text) => {
                                setMelosTitleDirty(true);
                                setMelosIssueTitle(text);
                              }}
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

                          {/* 交付策略单选 */}
                          <View testID="planning-melos-strategy-selector" style={{ gap: 4 }}>
                            <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                              交付策略
                            </Text>
                            <View style={{ gap: 4 }}>
                              {DELIVERY_STRATEGY_OPTIONS.map((opt) => {
                                const checked = deliveryStrategy === opt.value;
                                return (
                                  <Pressable
                                    key={opt.value}
                                    testID={`planning-melos-strategy-${opt.value}`}
                                    accessibilityRole="radio"
                                    accessibilityState={{ checked }}
                                    onPress={() => setDeliveryStrategy(opt.value)}
                                    style={[
                                      styles.melosRadioRow,
                                      {
                                        borderColor: checked ? theme.colors.accent : theme.colors.border,
                                        backgroundColor: checked
                                          ? `${theme.colors.accent}12`
                                          : theme.colors.surface1,
                                      },
                                    ]}
                                  >
                                    <Icon
                                      name={checked ? "CheckCircle2" : "Circle"}
                                      size={14}
                                      color={checked ? theme.colors.accent : theme.colors.foregroundMuted}
                                    />
                                    <Text
                                      style={[
                                        styles.itemHint,
                                        {
                                          color: checked ? theme.colors.foreground : theme.colors.foregroundMuted,
                                          fontWeight: checked ? "600" : "400",
                                          flex: 1,
                                        },
                                      ]}
                                    >
                                      {opt.label}
                                    </Text>
                                  </Pressable>
                                );
                              })}
                            </View>
                          </View>

                          <Text
                            testID="planning-melos-constraint-hint"
                            style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}
                          >
                            dev_mode=human · 单父单不拆子单
                          </Text>
                        </View>
                      ) : null}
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
                          ? effectiveCreateMelosIssue
                            ? "正在建单并准备仓库..."
                            : "正在准备仓库..."
                          : effectiveCreateMelosIssue
                            ? `确认建单并开干（${actions.selectedReposCount} 仓）`
                            : `确认方案并准备仓库（${actions.selectedReposCount} 仓）`}
                      </Text>
                      <Icon
                        name="ArrowRight"
                        size={15}
                        color={
                          actions.canApprovePlan && busyAction === null
                            ? theme.colors.accentForeground
                            : theme.colors.foregroundMuted
                        }
                      />
                    </Pressable>
                    <Text style={[styles.primaryCaption, { color: theme.colors.foregroundMuted }]}>
                      确认后将挂载所选仓库、归档只读规划对话，并自动启动开发会话
                    </Text>

                    <View style={styles.actionRow}>
                      {actions.canSkipProvisionAndUnlock ? (
                        <Pressable
                          testID="planning-skip-unlock-btn"
                          accessibilityRole="button"
                          disabled={busyAction !== null}
                          onPress={() => setUnlockModalOpen(true)}
                          style={[
                            styles.unlockBtn,
                            isCompactLayout
                              ? styles.compactFullWidthBtn
                              : { flex: 1 },
                            {
                              borderColor: theme.colors.accent,
                              backgroundColor: `${theme.colors.accent}14`,
                            },
                          ]}
                        >
                          <Icon name="CheckCircle2" size={14} color={theme.colors.accent} />
                          <Text
                            numberOfLines={1}
                            ellipsizeMode="tail"
                            style={[styles.unlockBtnText, { color: theme.colors.accent }]}
                          >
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

              {/* 阶段 3：provisioning（仅当仍有未完成仓时展示；done === total 瞬间已切入 ready 终态并隐藏取消建仓） */}
              {isProvisioningActive ? (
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
                        正在准备仓库与 Worktree（{batchProgress?.completed ?? 0} / {batchProgress?.total ?? 0}）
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

                  <View style={{ gap: 8 }}>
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
                          {step.checkedOutSha ? ` · ${step.checkedOutSha}` : ""}
                          {step.message ? ` · ${step.message}` : ""}
                        </Text>
                        {step.fetchedFromRemote ? (
                          <View
                            style={[
                              styles.miniTag,
                              {
                                borderColor: `${theme.colors.accent}55`,
                                backgroundColor: `${theme.colors.accent}12`,
                              },
                            ]}
                          >
                            <Text style={[styles.miniTagText, { color: theme.colors.accent }]}>
                              远端按需 fetch 已同步
                            </Text>
                          </View>
                        ) : null}
                      </View>
                    ))}
                  </View>
                </View>
              ) : null}

              {/* 阶段 4：failed（规划失败 / 建仓失败 / 重启滞留恢复提示 + 重试/放弃） */}
              {effectivePhase === "failed" ? (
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

              {/* 阶段 5：ready（建仓就绪终态闭环，包含每仓检出证明、自动纠偏/按需 fetch 胶囊与「进入开发会话 →」主 CTA） */}
              {isEffectivelyReady ? (
                <View
                  testID="ready-phase-card"
                  style={[
                    styles.readyHeroCard,
                    { borderColor: `${theme.colors.statusSuccess}88`, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  {/* 顶部绿色就绪横幅 */}
                  <View
                    style={[
                      styles.readyHeroBanner,
                      {
                        borderBottomColor: `${theme.colors.statusSuccess}33`,
                        backgroundColor: `${theme.colors.statusSuccess}10`,
                      },
                    ]}
                  >
                    <View style={styles.readyBannerLeft}>
                      <View
                        style={[
                          styles.readyCheckBurst,
                          { backgroundColor: theme.colors.statusSuccess },
                        ]}
                      >
                        <Icon name="Check" size={18} color={theme.colors.accentForeground} />
                      </View>
                      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                        <Text style={[styles.readyHeroTitle, { color: theme.colors.foreground }]}>
                          {isUnlockedReadyZeroRepos
                            ? "工作区已解锁为常规执行态（0 仓，可随时补挂仓库）"
                            : "工作区已就绪 · 可立即开始开发"}
                        </Text>
                        {!isUnlockedReadyZeroRepos ? (
                          <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                            已完成隔离 Worktree 挂载与分支同步，随时点击下方按钮进入开发会话。
                          </Text>
                        ) : null}
                      </View>
                    </View>
                    {!isUnlockedReadyZeroRepos && readyRepoItems.length > 0 ? (
                      <View
                        style={[
                          styles.capsuleBadge,
                          {
                            borderColor: `${theme.colors.statusSuccess}77`,
                            backgroundColor: theme.colors.surface1,
                          },
                        ]}
                      >
                        <Text style={[styles.capsuleBadgeText, { color: theme.colors.statusSuccess }]}>
                          {readyRepoItems.length} / {readyRepoItems.length} 仓库完成
                        </Text>
                      </View>
                    ) : null}
                  </View>

                  {/* 每仓终态完成清单 */}
                  <View style={styles.readyHeroBody}>
                    {readyRepoItems.map((item) => {
                      const modeText =
                        item.role === "reference"
                          ? "只读参考"
                          : BRANCH_MODE_LABELS[item.branchMode];
                      return (
                        <View
                          key={item.key}
                          testID={`planning-ready-repo-${item.alias}`}
                          style={[
                            styles.readyRepoCard,
                            {
                              borderColor: theme.colors.border,
                              borderLeftColor: theme.colors.statusSuccess,
                              backgroundColor: theme.colors.surface0,
                            },
                          ]}
                        >
                          <View style={styles.rowBetween}>
                            <View style={styles.titleRow}>
                              <Icon name="CheckCircle2" size={15} color={theme.colors.statusSuccess} />
                              <Text style={[styles.readyRepoName, { color: theme.colors.foreground }]}>
                                ✓ {item.displayName}
                              </Text>
                            </View>
                            <View
                              style={[
                                styles.capsuleBadge,
                                {
                                  borderColor: `${theme.colors.statusSuccess}66`,
                                  backgroundColor: `${theme.colors.statusSuccess}14`,
                                },
                              ]}
                            >
                              <Text style={[styles.capsuleBadgeText, { color: theme.colors.statusSuccess }]}>
                                已就绪 · Worktree
                              </Text>
                            </View>
                          </View>

                          <View style={styles.branchSummaryRow}>
                            <View
                              style={[
                                styles.branchModeTag,
                                {
                                  borderColor: `${theme.colors.statusSuccess}66`,
                                  backgroundColor: `${theme.colors.statusSuccess}16`,
                                },
                              ]}
                            >
                              <Text style={[styles.branchModeTagText, { color: theme.colors.statusSuccess }]}>
                                {modeText}
                              </Text>
                            </View>
                            {item.branch ? (
                              <View
                                style={[
                                  styles.branchCodePill,
                                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                                ]}
                              >
                                <Text style={[styles.branchCodeText, { color: theme.colors.foreground }]}>
                                  {item.branch}
                                </Text>
                              </View>
                            ) : null}
                            {item.checkedOutSha ? (
                              <View
                                style={[
                                  styles.shaTag,
                                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                                ]}
                              >
                                <Text style={[styles.shaTagText, { color: theme.colors.foregroundMuted }]}>
                                  {item.checkedOutSha}
                                </Text>
                              </View>
                            ) : null}
                          </View>

                          <View style={styles.proofRow}>
                            {item.autoCorrected ? (
                              <View
                                style={[
                                  styles.proofPill,
                                  {
                                    borderColor: `${theme.colors.statusWarning}77`,
                                    backgroundColor: `${theme.colors.statusWarning}16`,
                                  },
                                ]}
                              >
                                <Icon name="AlertTriangle" size={12} color={theme.colors.statusWarning} />
                                <Text style={[styles.proofPillText, { color: theme.colors.statusWarning }]}>
                                  已自动纠偏
                                </Text>
                              </View>
                            ) : null}
                            {item.fetchedFromRemote ? (
                              <View
                                style={[
                                  styles.proofPill,
                                  {
                                    borderColor: `${theme.colors.accent}66`,
                                    backgroundColor: `${theme.colors.accent}14`,
                                  },
                                ]}
                              >
                                <Icon name="CheckCircle2" size={12} color={theme.colors.accent} />
                                <Text style={[styles.proofPillText, { color: theme.colors.accent }]}>
                                  远端按需 fetch 已同步
                                </Text>
                              </View>
                            ) : null}
                            {item.baseBranch ? (
                              <View
                                style={[
                                  styles.proofPill,
                                  {
                                    borderColor: `${theme.colors.statusSuccess}55`,
                                    backgroundColor: `${theme.colors.statusSuccess}12`,
                                  },
                                ]}
                              >
                                <Icon name="Check" size={12} color={theme.colors.statusSuccess} />
                                <Text style={[styles.proofPillText, { color: theme.colors.statusSuccess }]}>
                                  基线 {item.baseBranch}
                                </Text>
                              </View>
                            ) : null}
                          </View>

                          {item.worktreePath ? (
                            <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
                              隔离目录：{item.worktreePath}
                            </Text>
                          ) : null}
                        </View>
                      );
                    })}

                    {devLeadSession?.error ? (
                      <View
                        style={[
                          styles.alertBanner,
                          { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 },
                        ]}
                      >
                        <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
                        <Text style={[styles.bodyText, { color: theme.colors.foreground, flex: 1 }]}>
                          开发会话启动异常：{devLeadSession.error}
                        </Text>
                      </View>
                    ) : null}
                  </View>

                  {/* 终态主 CTA 与次操作区 */}
                  <View
                    style={[
                      styles.readyHeroFooter,
                      { borderTopColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                    ]}
                  >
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
                      ) : canOpenDevSessionNow ? (
                        <Pressable
                          testID="planning-open-lead-btn"
                          accessibilityRole="button"
                          onPress={() => openAgentSession(devLeadSession?.agentId)}
                          style={[styles.primaryBtn, { backgroundColor: theme.colors.statusSuccess }]}
                        >
                          <Text style={[styles.primaryBtnText, { color: theme.colors.accentForeground }]}>
                            进入开发会话 →
                          </Text>
                        </Pressable>
                      ) : isDevSessionStarting ? (
                        <View
                          style={[
                            styles.primaryBtn,
                            { backgroundColor: theme.colors.surface2 },
                          ]}
                        >
                          <Icon name="RefreshCw" size={14} color={theme.colors.foregroundMuted} />
                          <Text style={[styles.primaryBtnText, { color: theme.colors.foregroundMuted }]}>
                            正在启动开发会话...
                          </Text>
                        </View>
                      ) : null}

                      {actions.canRetryDevLead ? (
                        <Pressable
                          testID="planning-retry-lead-btn"
                          accessibilityRole="button"
                          disabled={busyAction !== null}
                          onPress={() => void handleRetrySession("dev_lead")}
                          style={[
                            styles.secondaryBtn,
                            { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface1 },
                          ]}
                        >
                          <Icon name="RefreshCw" size={14} color={theme.colors.accent} />
                          <Text style={[styles.secondaryBtnText, { color: theme.colors.accent }]}>
                            {busyAction === "retry-dev_lead" ? "正在启动..." : "重试启动开发会话"}
                          </Text>
                        </Pressable>
                      ) : null}

                      {(actions.canOpenChanges || (!isUnlockedReadyZeroRepos && readyRepoItems.length > 0)) &&
                      onOpenChangesPanel &&
                      !shouldRoutePlanningToScreen(layout) ? (
                        <Pressable
                          testID="planning-open-changes-btn"
                          accessibilityRole="button"
                          onPress={() => onOpenChangesPanel(workspaceId)}
                          style={[
                            styles.secondaryBtn,
                            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                          ]}
                        >
                          <Icon name="GitCompare" size={14} color={theme.colors.foreground} />
                          <Text style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}>
                            查看变更
                          </Text>
                        </Pressable>
                      ) : null}

                      {actions.canOpenPlanningSession && !isUnlockedReadyZeroRepos ? (
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => openAgentSession(planningSession?.agentId)}
                          style={[
                            styles.secondaryBtn,
                            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                          ]}
                        >
                          <Icon name="Bot" size={14} color={theme.colors.foreground} />
                          <Text style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}>
                            查看规划对话
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  </View>
                </View>
              ) : null}
            </View>

            {/* 右侧返工基线与实时进度/回执上下文列 */}
            <View style={isWideLayout ? styles.sideCol : styles.fullCol}>
              {renderReworkBaselineCard()}
              {renderContextProgressCard()}
            </View>
          </View>
        </View>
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
    gap: 14,
  },
  containerWide: {
    paddingHorizontal: 24,
    paddingVertical: 18,
    alignItems: "center",
  },
  shell: {
    width: "100%",
    maxWidth: 1120,
    gap: 14,
  },
  twoColGrid: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 16,
  },
  singleColGrid: {
    flexDirection: "column",
    gap: 12,
  },
  mainCol: {
    flex: 1.85,
    minWidth: 0,
    gap: 12,
  },
  sideCol: {
    flex: 1,
    minWidth: 300,
    maxWidth: 390,
    gap: 12,
  },
  fullCol: {
    width: "100%",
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
    borderRadius: 12,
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
    borderRadius: 12,
    padding: 16,
    gap: 12,
  },
  sideCard: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 14,
    gap: 10,
  },
  reworkCard: {
    borderLeftWidth: 3.5,
  },
  sideCardTitle: {
    fontSize: 13,
    fontWeight: "700",
  },
  rowBetween: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  rowCompact: {
    flexDirection: "row",
    flexWrap: "wrap",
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
  titleIconBox: {
    width: 26,
    height: 26,
    borderRadius: 7,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  screenTitle: {
    fontSize: 15,
    fontWeight: "700",
    flex: 1,
    minWidth: 0,
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: "700",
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
    fontWeight: "700",
  },
  capsuleBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  capsuleBadgeText: {
    fontSize: 11,
    fontWeight: "700",
  },
  refreshBtn: {
    minHeight: 34,
    borderWidth: 1,
    borderRadius: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  refreshBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  compactActionBtn: {
    minHeight: 32,
    borderWidth: 1,
    borderRadius: 7,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  compactActionBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  stepper: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  stepSlot: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
  },
  stepSlotGrow: {
    flex: 1,
  },
  stepConnector: {
    flex: 1,
    height: 2,
    borderRadius: 2,
    marginHorizontal: 8,
    minWidth: 10,
  },
  stepItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  stepDot: {
    width: 22,
    height: 22,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  stepDotText: {
    fontSize: 11,
    fontWeight: "700",
  },
  stepLabel: {
    fontSize: 12,
  },
  stepSubPill: {
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  stepSubPillText: {
    fontSize: 10,
    fontWeight: "700",
  },
  guardrailBox: {
    borderWidth: 1,
    borderLeftWidth: 4,
    borderRadius: 10,
    padding: 12,
    gap: 8,
  },
  guardrailTitle: {
    fontSize: 13,
    fontWeight: "700",
    flex: 1,
    lineHeight: 18,
  },
  diffFlowRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  diffChip: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  diffBadText: {
    fontSize: 11,
    fontWeight: "600",
    textDecorationLine: "line-through",
  },
  diffGoodText: {
    fontSize: 11,
    fontWeight: "700",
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
    width: "100%",
    minWidth: 0,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    fontSize: 12,
    minHeight: 36,
  },
  repoCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 9,
  },
  repoTopBar: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 10,
  },
  repoToggleRow: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 36,
    minWidth: 0,
  },
  repoTitle: {
    fontSize: 13,
    fontWeight: "700",
  },
  overrideBtn: {
    minHeight: 30,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 9,
    paddingVertical: 5,
    flexShrink: 0,
  },
  overrideBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
  branchSummaryRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 7,
  },
  branchModeTag: {
    borderWidth: 1,
    borderRadius: 5,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  branchModeTagText: {
    fontSize: 11,
    fontWeight: "700",
  },
  branchCodePill: {
    borderWidth: 1,
    borderRadius: 5,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  branchCodeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  shaTag: {
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  shaTagText: {
    fontSize: 11,
    fontWeight: "600",
  },
  fetchProofBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  fetchProofText: {
    fontSize: 12,
    fontWeight: "600",
    flex: 1,
  },
  branchEditorPanel: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 8,
  },
  modeSwitchChip: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  modeSwitchChipText: {
    fontSize: 11,
  },
  inlineInputs: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  inlineField: {
    flex: 1,
    minWidth: 130,
    gap: 4,
  },
  stepRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 9,
  },
  actionRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  primaryBtn: {
    minHeight: 44,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    borderRadius: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  primaryBtnText: {
    fontSize: 13,
    fontWeight: "700",
    flexShrink: 1,
    textAlign: "center",
  },
  secondaryBtn: {
    minHeight: 44,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  secondaryBtnText: {
    fontSize: 12,
    fontWeight: "600",
    flexShrink: 1,
  },
  compactFullWidthBtn: {
    width: "100%",
    flexGrow: 0,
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
  reworkRepoList: {
    gap: 8,
  },
  baselineBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 5,
  },
  baselineRepoName: {
    fontSize: 12,
    fontWeight: "700",
    flex: 1,
  },
  baselineLineage: {
    fontSize: 11,
    lineHeight: 16,
  },
  miniTag: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 1,
  },
  miniTagText: {
    fontSize: 10,
    fontWeight: "700",
  },
  proofRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  proofPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  proofPillText: {
    fontSize: 11,
    fontWeight: "600",
  },
  timelineList: {
    gap: 9,
  },
  timelineItem: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
  },
  timelineBody: {
    flex: 1,
    gap: 2,
  },
  timelineTitle: {
    fontSize: 12,
    fontWeight: "600",
    lineHeight: 17,
  },
  reqSummaryBox: {
    borderTopWidth: 1,
    paddingTop: 10,
    gap: 5,
  },
  receiptList: {
    gap: 7,
  },
  receiptRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  receiptKey: {
    fontSize: 12,
  },
  receiptVal: {
    fontSize: 12,
    fontWeight: "600",
    textAlign: "right",
    flexShrink: 1,
  },
  checklist: {
    gap: 7,
  },
  checklistItem: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 7,
  },
  readyHeroCard: {
    borderWidth: 1.5,
    borderRadius: 12,
    overflow: "hidden",
  },
  readyHeroBanner: {
    padding: 16,
    borderBottomWidth: 1,
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 10,
  },
  readyBannerLeft: {
    flex: 1,
    minWidth: 220,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
  },
  readyCheckBurst: {
    width: 34,
    height: 34,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  readyHeroTitle: {
    fontSize: 15,
    fontWeight: "700",
  },
  readyHeroBody: {
    padding: 16,
    gap: 12,
  },
  readyRepoCard: {
    borderWidth: 1,
    borderLeftWidth: 3.5,
    borderRadius: 10,
    padding: 12,
    gap: 8,
  },
  readyRepoName: {
    fontSize: 14,
    fontWeight: "700",
    flex: 1,
  },
  readyHeroFooter: {
    padding: 14,
    borderTopWidth: 1,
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
    flexWrap: "wrap",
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
    minWidth: 0,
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
    flexShrink: 1,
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
  melosBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 8,
  },
  melosToggleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 44,
    minWidth: 0,
  },
  melosStatusPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
    flexShrink: 0,
  },
  melosStatusPillText: {
    fontSize: 10,
    fontWeight: "700",
  },
  melosChipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  melosProjectChip: {
    minHeight: 36,
    maxWidth: "100%",
    justifyContent: "center",
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  melosProjectChipText: {
    fontSize: 12,
    flexShrink: 1,
  },
  melosRadioRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 40,
    minWidth: 0,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 9,
    paddingVertical: 7,
  },
});
