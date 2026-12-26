import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginHostProps, PluginOpenScreenInput } from "@getpaseo/plugin/client";
import { useAgent, useRpc, useSubscription, useWorkspace } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import {
  approveAndCommitPlanRpc, cancelBatchAttachRpc, getPlanningStateRpc, listMultiRepoWorkspacesRpc,
  recommendExternalProjectRpc, retryPlanningSessionRpc, unlockPlanningSessionRpc, watchPlanningProgressSubscription,
} from "../../shared/rpc";
import {
  resolveWorkspacePlanningPhase,
  type MultiRepoMeta, type PlanningProgressEvent, type RecommendExternalProjectOutput, type WorkspacePlanRepo,
} from "../../shared/schema";
import { MULTI_REPO_WORKSPACES_QUERY_KEY } from "../changes/diff-model";
import { AbandonEmptyWorkspaceModal } from "./AbandonEmptyWorkspaceModal";
import {
  beginPlanningMutation, beginPlanningRefresh, buildPlanningConfirmSubmitDecision, canCancelBatchProvision,
  createPlanningPanelSyncState, reconcilePlanningMutationResult, reconcilePlanningProgressEvent,
  reconcilePlanningRefreshResult, resetPlanningPanelSyncState, resolveEffectivePlanningPhase,
  resolveFailedBarAction, resolvePlanningChatBarViewMode, sanitizePlanningError,
  shouldAcceptPlanningRefreshError, syncDraftReposWithPlanVersion, togglePlanRepoSelected,
  type PlanningPanelSyncState, type WorkspacePlanningViewState,
} from "./ai-workspace-model";

export interface PlanningChatFooterItemProps extends PluginHostProps { readonly agentId: string; readonly openScreen?: (input: PluginOpenScreenInput) => void; }
export { PlanningComposerStatusPill, type PlanningComposerPillItemProps } from "./PlanningComposerStatusPill";
const ROLE_SHORT_LABELS: Readonly<Record<string, string>> = { write: "主改", "downstream-verify": "联调", reference: "只读" };

function PlanningProgressSubscriber({ workspaceId, onEvent }: { readonly workspaceId: string; readonly onEvent: (event: PlanningProgressEvent) => void }) {
  const input = useMemo(() => ({ workspaceId }), [workspaceId]);
  useSubscription(watchPlanningProgressSubscription, input, onEvent);
  return null;
}

function useWorkspaceMultiRepoMeta(workspaceId: string): MultiRepoMeta | null {
  const listMultiRepo = useRpc(listMultiRepoWorkspacesRpc);
  const query = useQuery({
    queryKey: [...MULTI_REPO_WORKSPACES_QUERY_KEY, "chat-bar", workspaceId],
    enabled: Boolean(workspaceId),
    staleTime: 10_000,
    queryFn: async () => (await listMultiRepo({ workspaceIds: [workspaceId] })).workspaces.find((item) => item.workspaceId === workspaceId)?.meta ?? null,
  });
  return query.data ?? null;
}

/** 图 2 方案 A：会话内轻量确认卡 + 36px 单行拉仓进度/失败条（挂载于 `addChatFooterItem`）。 */
export function PlanningChatBar({ agentId, theme }: PlanningChatFooterItemProps) {
  const workspaceId = useAgent(agentId, (agent) => agent.workspaceId) ?? "";
  const initialMeta = useWorkspaceMultiRepoMeta(workspaceId);
  const initialPhase = initialMeta
    ? resolveEffectivePlanningPhase(resolveWorkspacePlanningPhase(initialMeta), initialMeta.batchProgress)
    : "ready";
  if (!workspaceId || !initialMeta || initialPhase === "ready") return null;
  return <PlanningChatBarActive workspaceId={workspaceId} initialMeta={initialMeta} theme={theme} />;
}

function PlanningChatBarActive({
  workspaceId,
  initialMeta,
  theme,
}: {
  readonly workspaceId: string;
  readonly initialMeta: MultiRepoMeta;
  readonly theme: PluginHostProps["theme"];
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const workspaceSnap = useWorkspace(workspaceId);
  const getPlanningState = useRpc(getPlanningStateRpc);
  const approveAndCommitPlan = useRpc(approveAndCommitPlanRpc);
  const unlockPlanningSession = useRpc(unlockPlanningSessionRpc);
  const cancelBatchAttach = useRpc(cancelBatchAttachRpc);
  const retryPlanningSession = useRpc(retryPlanningSessionRpc);
  const recommendExternalProject = useRpc(recommendExternalProjectRpc);

  const [viewState, setViewState] = useState<WorkspacePlanningViewState>(() => ({
    workspaceId,
    planningOrigin: initialMeta.planningOrigin,
    planningPhase: resolveWorkspacePlanningPhase(initialMeta),
    meta: initialMeta,
    notice: null,
    lastEventMessage: null,
  }));
  const [draftPlan, setDraftPlan] = useState<{ readonly planVersion: number; readonly repos: readonly WorkspacePlanRepo[] } | null>(() =>
    syncDraftReposWithPlanVersion(null, initialMeta.pendingPlan),
  );
  const [collapsedProposal, setCollapsedProposal] = useState(false);
  const [failedFallbackToProposal, setFailedFallbackToProposal] = useState(false);
  const [manualOverrideConfirmed, setManualOverrideConfirmed] = useState(Boolean(initialMeta.pendingPlan?.manualOverrideConfirmed));
  const [createExternalIssue, setCreateExternalIssue] = useState(true);
  const [externalProjectAlias, setExternalProjectAlias] = useState("");
  const [externalRecommend, setExternalRecommend] = useState<RecommendExternalProjectOutput | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [abandonModalOpen, setAbandonModalOpen] = useState(false);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const activeWorkspaceIdRef = useRef(workspaceId);
  const externalSeqRef = useRef(0);
  const syncStateRef = useRef<PlanningPanelSyncState>({ ...createPlanningPanelSyncState(workspaceId), viewState, hasInitialized: true });

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    activeWorkspaceIdRef.current = workspaceId;
    const { nextState, request } = beginPlanningRefresh(resetPlanningPanelSyncState(syncStateRef.current, workspaceId));
    syncStateRef.current = nextState;
    setCollapsedProposal(false);
    setFailedFallbackToProposal(false);
    setBusyAction(null);
    inFlightRef.current = false;

    void getPlanningState({ workspaceId })
      .then((output) => {
        if (!mountedRef.current || activeWorkspaceIdRef.current !== workspaceId) return;
        const reconciled = reconcilePlanningRefreshResult(syncStateRef.current, request, output);
        if (reconciled.applied && reconciled.nextState.viewState) {
          syncStateRef.current = reconciled.nextState;
          setViewState(reconciled.nextState.viewState);
          setDraftPlan((prev) => syncDraftReposWithPlanVersion(prev, output.meta.pendingPlan));
          setManualOverrideConfirmed(Boolean(output.meta.pendingPlan?.manualOverrideConfirmed));
        }
      })
      .catch((err) => {
        if (!mountedRef.current || !shouldAcceptPlanningRefreshError(syncStateRef.current, request)) return;
        toast.error(sanitizePlanningError(err, "获取规划状态失败"));
      });
  }, [getPlanningState, toast, workspaceId]);

  const effectivePhase = resolveEffectivePlanningPhase(viewState.planningPhase, viewState.meta.batchProgress);

  const handleProgressEvent = useCallback(
    (event: PlanningProgressEvent) => {
      const reconciled = reconcilePlanningProgressEvent(syncStateRef.current, event);
      if (!reconciled.applied || !reconciled.nextState.viewState) return;
      syncStateRef.current = reconciled.nextState;
      setViewState(reconciled.nextState.viewState);
      if (event.pendingPlan) {
        setDraftPlan((prev) => syncDraftReposWithPlanVersion(prev, event.pendingPlan));
        setManualOverrideConfirmed(Boolean(event.pendingPlan.manualOverrideConfirmed));
        setCollapsedProposal(false);
      }
      if (event.planningPhase !== "failed") setFailedFallbackToProposal(false);
      if (event.type === "completed" || event.type === "cancelled" || event.type === "failed" || event.type === "plan_updated") {
        void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
      }
    },
    [queryClient],
  );

  const activeDraftRepos = useMemo(() => draftPlan?.repos ?? viewState.meta.pendingPlan?.repos ?? [], [draftPlan, viewState.meta.pendingPlan?.repos]);
  const selectedRepos = useMemo(() => activeDraftRepos.filter((r) => r.selected), [activeDraftRepos]);
  const selectedAliasesKey = useMemo(() => selectedRepos.map((r) => r.alias).sort().join("|"), [selectedRepos]);
  const hasBoundExternal = Boolean(viewState.meta.externalIssueIdentifier);
  const workspaceTitle = workspaceSnap?.title?.trim() || viewState.meta.slug || workspaceId;

  useEffect(() => {
    if (effectivePhase !== "proposal_ready" || hasBoundExternal || selectedRepos.length === 0) return;
    const seq = ++externalSeqRef.current;
    const reqWorkspaceId = workspaceId;
    const repoAliases = selectedRepos.map((r) => r.alias.trim()).filter(Boolean);
    const repoPaths = selectedRepos.map((r) => r.repoRoot?.trim() ?? "").filter(Boolean);
    const summaryHint = viewState.meta.pendingPlan?.summary?.trim();

    void recommendExternalProject({
      ...(repoAliases.length > 0 ? { repoAliases } : {}),
      ...(repoPaths.length > 0 ? { repoPaths } : {}),
      ...(workspaceTitle ? { title: workspaceTitle } : {}),
      ...(summaryHint ? { requirementSummary: summaryHint.slice(0, 2000) } : {}),
    })
      .then((res) => {
        if (!mountedRef.current || activeWorkspaceIdRef.current !== reqWorkspaceId || externalSeqRef.current !== seq) return;
        setExternalRecommend(res);
        if (res.available) {
          setExternalProjectAlias((prev) =>
            prev && res.availableProjects.some((p) => p.alias === prev)
              ? prev
              : (res.recommendedProjectAlias ?? res.availableProjects[0]?.alias ?? ""),
          );
        } else {
          setCreateExternalIssue(false);
        }
      })
      .catch(() => {
        if (!mountedRef.current || activeWorkspaceIdRef.current !== reqWorkspaceId || externalSeqRef.current !== seq) return;
        setExternalRecommend({ available: false, recommendedProjectAlias: null, confidence: "none", matchedRepos: [], availableProjects: [] });
        setCreateExternalIssue(false);
      });
  }, [effectivePhase, hasBoundExternal, recommendExternalProject, selectedAliasesKey, selectedRepos, viewState.meta.pendingPlan?.summary, workspaceId, workspaceTitle]);

  const effectiveCreateExternal = !hasBoundExternal && selectedRepos.length > 0 && Boolean(externalRecommend?.available) && createExternalIssue;

  const runGuardedAction = useCallback(async (actionName: string, fn: () => Promise<void>) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setBusyAction(actionName);
    try {
      await fn();
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setBusyAction(null);
    }
  }, []);

  const handleConfirmPlan = useCallback(() => {
    const decision = buildPlanningConfirmSubmitDecision({
      workspaceId, meta: viewState.meta, draftRepos: activeDraftRepos,
      manualOverrideConfirmed, createExternalIssue: effectiveCreateExternal, externalProjectAlias, externalIssueTitle: workspaceTitle,
    });
    if (decision.mode === "blocked") { toast.error(decision.reason); return; }
    const reqWorkspaceId = workspaceId;
    const mutationReq = beginPlanningMutation(syncStateRef.current);
    void runGuardedAction("confirm", async () => {
      try {
        if (decision.mode === "unlock_zero_repo") {
          const res = await unlockPlanningSession({ workspaceId: reqWorkspaceId });
          if (!mountedRef.current || activeWorkspaceIdRef.current !== reqWorkspaceId) return;
          const reconciled = reconcilePlanningMutationResult(syncStateRef.current, mutationReq, { planningPhase: res.planningPhase, meta: res.meta });
          if (reconciled.applied && reconciled.nextState.viewState) { syncStateRef.current = reconciled.nextState; setViewState(reconciled.nextState.viewState); }
          void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
          toast.show("已跳过拉仓并解锁当前对话", { variant: "success" });
          return;
        }
        const res = await approveAndCommitPlan(decision.payload);
        if (!mountedRef.current || activeWorkspaceIdRef.current !== reqWorkspaceId) return;
        const reconciled = reconcilePlanningMutationResult(syncStateRef.current, mutationReq, { planningPhase: res.planningPhase, meta: res.meta });
        if (reconciled.applied && reconciled.nextState.viewState) {
          syncStateRef.current = reconciled.nextState;
          setViewState(reconciled.nextState.viewState);
          setFailedFallbackToProposal(false);
        }
        void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
        toast.show(
          res.meta.externalIssueIdentifier && decision.payload.createExternalIssue
            ? `已创建 ${res.meta.externalIssueIdentifier}，正在后台准备仓库...`
            : "已确认方案，正在后台准备仓库...",
          { variant: "info" },
        );
      } catch (err) {
        if (mountedRef.current) toast.error(sanitizePlanningError(err, "提交方案失败，请稍后重试"));
      }
    });
  }, [activeDraftRepos, approveAndCommitPlan, effectiveCreateExternal, externalProjectAlias, manualOverrideConfirmed, queryClient, runGuardedAction, toast, unlockPlanningSession, viewState.meta, workspaceId, workspaceTitle]);

  const handleCancelBatch = useCallback(() => {
    const reqWorkspaceId = workspaceId;
    const mutationReq = beginPlanningMutation(syncStateRef.current);
    void runGuardedAction("cancel", async () => {
      try {
        const res = await cancelBatchAttach({ workspaceId: reqWorkspaceId, txnId: viewState.meta.batchProgress?.txnId });
        if (!mountedRef.current || activeWorkspaceIdRef.current !== reqWorkspaceId) return;
        const reconciled = reconcilePlanningMutationResult(syncStateRef.current, mutationReq, { planningPhase: res.planningPhase, meta: res.meta });
        if (reconciled.applied && reconciled.nextState.viewState) {
          syncStateRef.current = reconciled.nextState;
          setViewState(reconciled.nextState.viewState);
        }
        void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
        toast.show("已取消准备仓库并回退至确认卡", { variant: "info" });
      } catch (err) {
        if (!mountedRef.current) return;
        toast.error(sanitizePlanningError(err, "取消准备仓库失败"));
      }
    });
  }, [cancelBatchAttach, queryClient, runGuardedAction, toast, viewState.meta.batchProgress?.txnId, workspaceId]);

  const handleRetryFailed = useCallback(() => {
    const failedInfo = resolveFailedBarAction(viewState.meta);
    if (failedInfo.retryKind === "approve_plan") {
      handleConfirmPlan();
      return;
    }
    const reqWorkspaceId = workspaceId;
    const mutationReq = beginPlanningMutation(syncStateRef.current);
    void runGuardedAction("retry", async () => {
      try {
        const res = await retryPlanningSession({ workspaceId: reqWorkspaceId, target: "planning" });
        if (!mountedRef.current || activeWorkspaceIdRef.current !== reqWorkspaceId) return;
        const reconciled = reconcilePlanningMutationResult(syncStateRef.current, mutationReq, {
          planningPhase: res.meta.planningPhase ?? "planning",
          meta: res.meta,
        });
        if (reconciled.applied && reconciled.nextState.viewState) {
          syncStateRef.current = reconciled.nextState;
          setViewState(reconciled.nextState.viewState);
        }
        void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
        toast.show("已重新启动规划会话", { variant: "success" });
      } catch (err) {
        if (!mountedRef.current) return;
        toast.error(sanitizePlanningError(err, "重试规划会话失败"));
      }
    });
  }, [handleConfirmPlan, queryClient, retryPlanningSession, runGuardedAction, toast, viewState.meta, workspaceId]);

  const viewMode = resolvePlanningChatBarViewMode({
    phase: viewState.planningPhase,
    meta: viewState.meta,
    collapsedProposal,
    failedFallbackToProposal,
  });
  const subscriberNode = effectivePhase !== "ready" ? <PlanningProgressSubscriber workspaceId={workspaceId} onEvent={handleProgressEvent} /> : null;
  if (viewMode === "hidden") return subscriberNode;

  if (viewMode === "provisioning") {
    const bp = viewState.meta.batchProgress;
    const done = bp?.completed ?? 0;
    const total = bp?.total ?? 0;
    const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0.15;
    const showCancel = canCancelBatchProvision(viewState.planningPhase, bp);
    return (
      <>
        {subscriberNode}
        <View testID="planning-provisioning-bar" style={[styles.singleLineBar, { borderColor: `${theme.colors.statusSuccess}66`, backgroundColor: `${theme.colors.statusSuccess}14` }]}>
          <Icon name="RefreshCw" size={14} color={theme.colors.statusSuccess} />
          <Text numberOfLines={1} style={[styles.singleLineText, { color: theme.colors.foreground }]}>
            准备仓库中 ({done}/{total}){bp?.currentRepo ? ` · ${bp.currentRepo}` : ""}
          </Text>
          <View style={[styles.miniTrack, { backgroundColor: theme.colors.surface2 }]}>
            <View style={[styles.miniFill, { width: `${Math.round(ratio * 100)}%`, backgroundColor: theme.colors.statusSuccess }]} />
          </View>
          {showCancel ? (
            <Pressable
              testID="planning-cancel-batch-btn"
              accessibilityRole="button"
              accessibilityLabel="取消准备仓库"
              disabled={busyAction !== null}
              onPress={handleCancelBatch}
              style={[styles.miniBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0, opacity: busyAction ? 0.5 : 1 }]}
            >
              <Text style={[styles.miniBtnText, { color: theme.colors.foregroundMuted }]}>{busyAction === "cancel" ? "取消中" : "取消"}</Text>
            </Pressable>
          ) : null}
        </View>
      </>
    );
  }

  if (viewMode === "failed") {
    const failedInfo = resolveFailedBarAction(viewState.meta);
    return (
      <>
        {subscriberNode}
        <View testID="planning-failed-bar" style={[styles.singleLineBar, { borderColor: `${theme.colors.statusDanger}66`, backgroundColor: `${theme.colors.statusDanger}14` }]}>
          <Icon name="AlertTriangle" size={14} color={theme.colors.statusDanger} />
          <Text numberOfLines={1} style={[styles.singleLineText, { color: theme.colors.statusDanger }]}>{failedInfo.errorText}</Text>
          <Pressable
            testID="planning-retry-btn"
            accessibilityRole="button"
            accessibilityLabel="重试"
            disabled={busyAction !== null}
            onPress={handleRetryFailed}
            style={[styles.miniBtn, { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.statusDanger, opacity: busyAction ? 0.5 : 1 }]}
          >
            <Text style={[styles.miniBtnText, { color: theme.colors.accentForeground }]}>{busyAction ? "处理中" : "重试"}</Text>
          </Pressable>
          <Pressable
            testID="planning-fallback-btn"
            accessibilityRole="button"
            accessibilityLabel={failedInfo.canFallbackToProposal ? "回退到确认卡" : "放弃空多仓"}
            disabled={busyAction !== null}
            onPress={() => {
              if (failedInfo.canFallbackToProposal) {
                setFailedFallbackToProposal(true);
                setCollapsedProposal(false);
              } else {
                setAbandonModalOpen(true);
              }
            }}
            style={[styles.miniBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0, opacity: busyAction ? 0.5 : 1 }]}
          >
            <Text style={[styles.miniBtnText, { color: theme.colors.foreground }]}>回退</Text>
          </Pressable>
        </View>
        <AbandonEmptyWorkspaceModal open={abandonModalOpen} onOpenChange={setAbandonModalOpen} workspaceId={workspaceId} workspaceTitle={workspaceTitle} meta={viewState.meta} theme={theme} />
      </>
    );
  }

  if (viewMode === "proposal_collapsed") {
    return (
      <>
        {subscriberNode}
        <View testID="planning-proposal-collapsed-bar" style={[styles.singleLineBar, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
          <Icon name="Layers" size={14} color={theme.colors.accent} />
          <Text numberOfLines={1} style={[styles.singleLineText, { color: theme.colors.foregroundMuted }]}>
            仓库方案待确认（已选 {selectedRepos.length}/{activeDraftRepos.length} 仓）
          </Text>
          <Pressable testID="planning-expand-proposal-btn" accessibilityRole="button" accessibilityLabel="展开确认仓库方案" onPress={() => setCollapsedProposal(false)} style={[styles.miniBtn, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface0 }]}>
            <Text style={[styles.miniBtnText, { color: theme.colors.accent }]}>展开确认</Text>
          </Pressable>
        </View>
      </>
    );
  }

  const externalLinkBlocked = Boolean(viewState.meta.pendingPlan?.externalLinkBlocked);
  const availableExternalProjects = externalRecommend?.availableProjects ?? [];
  const primaryLabel = busyAction === "confirm" ? "处理中..." : selectedRepos.length === 0 ? "确认跳过拉仓并解锁" : "确认并准备仓库";

  return (
    <>
      {subscriberNode}
      <View testID="planning-proposal-card" style={[styles.card, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}>
        <View style={styles.cardHeader}>
          <Text style={[styles.cardTitle, { color: theme.colors.foreground }]}>确认仓库方案并开工</Text>
          <Text style={[styles.cardSubtitle, { color: theme.colors.foregroundMuted }]}>对话内卡片 · 零跳页</Text>
        </View>

        <View style={styles.repoList}>
          {activeDraftRepos.map((repo) => {
            const roleLabel = repo.role ? ROLE_SHORT_LABELS[repo.role] : null;
            const branchDisplay = repo.branch.trim() || repo.baseBranch || "detached";
            return (
              <Pressable
                key={repo.key}
                testID={`planning-repo-row-${repo.key}`}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: repo.selected }}
                aria-checked={repo.selected}
                disabled={busyAction !== null}
                onPress={() => {
                  setDraftPlan((prev) => {
                    const base = prev ?? { planVersion: viewState.meta.pendingPlan?.planVersion ?? 1, repos: activeDraftRepos };
                    return { ...base, repos: togglePlanRepoSelected(base.repos, repo.key) };
                  });
                }}
                style={[styles.repoRow, { borderColor: theme.colors.border, backgroundColor: repo.selected ? theme.colors.surface1 : theme.colors.surface0, opacity: repo.selected ? 1 : 0.65 }]}
              >
                <Icon name={repo.selected ? "SquareCheck" : "Square"} size={15} color={repo.selected ? theme.colors.statusSuccess : theme.colors.foregroundMuted} />
                <Text numberOfLines={1} style={[styles.repoAlias, { color: theme.colors.foreground }]}>{repo.alias}</Text>
                {roleLabel ? <Text style={[styles.roleText, { color: theme.colors.foregroundMuted }]}>{roleLabel}</Text> : null}
                <View style={[styles.branchPill, { backgroundColor: `${theme.colors.statusSuccess}16` }]}>
                  <Text numberOfLines={1} style={[styles.branchText, { color: theme.colors.statusSuccess }]}>{branchDisplay}</Text>
                </View>
              </Pressable>
            );
          })}
        </View>

        {externalLinkBlocked && selectedRepos.length > 0 ? (
          <Pressable
            testID="planning-external-override-checkbox"
            accessibilityRole="checkbox"
            accessibilityState={{ checked: manualOverrideConfirmed }}
            disabled={busyAction !== null}
            onPress={() => setManualOverrideConfirmed((v) => !v)}
            style={[styles.warnRow, { borderColor: theme.colors.statusWarning, backgroundColor: `${theme.colors.statusWarning}14` }]}
          >
            <Icon name={manualOverrideConfirmed ? "SquareCheck" : "Square"} size={14} color={theme.colors.statusWarning} />
            <Text style={[styles.warnText, { color: theme.colors.foreground }]}>仅含外链且读取失败，我已核对以上仓库并确认开工</Text>
          </Pressable>
        ) : null}

        <View testID="planning-external-issue-row" style={[styles.externalRow, { borderColor: `${theme.colors.accent}44`, backgroundColor: `${theme.colors.accent}10` }]}>
          {hasBoundExternal ? (
            <Text numberOfLines={1} style={[styles.externalText, { color: theme.colors.accent }]}>已关联外部父单：{viewState.meta.externalIssueIdentifier}</Text>
          ) : selectedRepos.length === 0 ? (
            <Text numberOfLines={1} style={[styles.externalText, { color: theme.colors.foregroundMuted }]}>0 仓跳过拉仓（不自动创建外部父单）</Text>
          ) : externalRecommend?.available ? (
            <>
              <View style={styles.externalLeft}>
                <Text numberOfLines={1} style={[styles.externalText, { color: theme.colors.accent }]}>同步创建外部父单</Text>
                {availableExternalProjects.length > 1 ? (
                  <Pressable
                    testID="planning-external-project-cycle-btn"
                    accessibilityRole="button"
                    accessibilityLabel="切换外部项目"
                    disabled={busyAction !== null || !createExternalIssue}
                    onPress={() => {
                      const idx = availableExternalProjects.findIndex((p) => p.alias === externalProjectAlias);
                      const next = availableExternalProjects[(idx + 1) % availableExternalProjects.length];
                      if (next) setExternalProjectAlias(next.alias);
                    }}
                    style={[styles.projectChip, { borderColor: `${theme.colors.accent}55` }]}
                  >
                    <Text numberOfLines={1} style={[styles.projectChipText, { color: theme.colors.accent }]}>{externalProjectAlias || "选项目"} ▾</Text>
                  </Pressable>
                ) : externalProjectAlias ? (
                  <Text numberOfLines={1} style={[styles.externalProjectHint, { color: theme.colors.accent }]}>（项目: {externalProjectAlias}）</Text>
                ) : null}
              </View>
              <Pressable
                testID="planning-external-issue-toggle-btn"
                accessibilityRole="switch"
                accessibilityLabel="同步创建外部父单开关"
                accessibilityState={{ checked: effectiveCreateExternal }}
                disabled={busyAction !== null}
                onPress={() => setCreateExternalIssue((v) => !v)}
                style={[styles.switchTrack, { backgroundColor: effectiveCreateExternal ? theme.colors.statusSuccess : theme.colors.surface2, borderColor: effectiveCreateExternal ? theme.colors.statusSuccess : theme.colors.border }]}
              >
                <View style={[styles.switchThumb, { backgroundColor: theme.colors.surface0, alignSelf: effectiveCreateExternal ? "flex-end" : "flex-start" }]} />
              </Pressable>
            </>
          ) : (
            <Text numberOfLines={1} style={[styles.externalText, { color: theme.colors.foregroundMuted }]}>外部工单联动未就绪（可直接确认准备仓库）</Text>
          )}
        </View>

        <View style={styles.actionRow}>
          <Pressable
            testID="planning-approve-commit-btn"
            accessibilityRole="button"
            accessibilityLabel={primaryLabel}
            disabled={busyAction !== null}
            onPress={handleConfirmPlan}
            style={[styles.primaryBtn, { backgroundColor: theme.colors.statusSuccess, opacity: busyAction !== null ? 0.55 : 1 }]}
          >
            <Text style={[styles.primaryBtnText, { color: theme.colors.accentForeground }]}>{primaryLabel}</Text>
          </Pressable>
          <Pressable
            testID="planning-continue-chat-btn"
            accessibilityRole="button"
            accessibilityLabel="继续对话调整"
            disabled={busyAction !== null}
            onPress={() => setCollapsedProposal(true)}
            style={[styles.secondaryBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
          >
            <Text style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}>继续对话调整</Text>
          </Pressable>
          {viewState.meta.repos.length === 0 ? (
            <Pressable testID="planning-abandon-empty-btn" accessibilityRole="button" accessibilityLabel="放弃空多仓" disabled={busyAction !== null} onPress={() => setAbandonModalOpen(true)} style={styles.escapeBtn}>
              <Text style={[styles.escapeBtnText, { color: theme.colors.foregroundMuted }]}>放弃空多仓</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
      <AbandonEmptyWorkspaceModal open={abandonModalOpen} onOpenChange={setAbandonModalOpen} workspaceId={workspaceId} workspaceTitle={workspaceTitle} meta={viewState.meta} theme={theme} />
    </>
  );
}

const styles = StyleSheet.create({
  singleLineBar: { height: 36, minHeight: 36, marginTop: 6, paddingHorizontal: 10, borderWidth: 1, borderRadius: 8, flexDirection: "row", alignItems: "center", gap: 8 },
  singleLineText: { flex: 1, minWidth: 0, fontSize: 12, fontWeight: "500" },
  miniTrack: { width: 48, height: 4, borderRadius: 999, overflow: "hidden" },
  miniFill: { height: 4, borderRadius: 999 },
  miniBtn: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3 },
  miniBtnText: { fontSize: 11, fontWeight: "600" },
  card: { marginTop: 8, padding: 12, borderWidth: 1, borderRadius: 10, gap: 8 },
  cardHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  cardTitle: { fontSize: 13, fontWeight: "600" },
  cardSubtitle: { fontSize: 11 },
  repoList: { gap: 6 },
  repoRow: { flexDirection: "row", alignItems: "center", gap: 8, borderWidth: 1, borderRadius: 7, paddingHorizontal: 10, paddingVertical: 7 },
  repoAlias: { fontSize: 12, fontWeight: "600", flexShrink: 1 },
  roleText: { fontSize: 11, flexShrink: 0 },
  branchPill: { marginLeft: "auto", borderRadius: 5, paddingHorizontal: 7, paddingVertical: 2, maxWidth: "52%" },
  branchText: { fontSize: 11, fontWeight: "500" },
  warnRow: { flexDirection: "row", alignItems: "center", gap: 6, borderWidth: 1, borderRadius: 7, paddingHorizontal: 9, paddingVertical: 6 },
  warnText: { flex: 1, fontSize: 11 },
  externalRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, borderWidth: 1, borderRadius: 7, paddingHorizontal: 10, paddingVertical: 7 },
  externalLeft: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 },
  externalText: { fontSize: 12, fontWeight: "500" },
  externalProjectHint: { fontSize: 11, fontWeight: "600", flexShrink: 1 },
  projectChip: { borderWidth: 1, borderRadius: 5, paddingHorizontal: 6, paddingVertical: 2, flexShrink: 1 },
  projectChipText: { fontSize: 11, fontWeight: "600" },
  switchTrack: { width: 34, height: 18, borderRadius: 999, borderWidth: 1, padding: 2, justifyContent: "center", flexShrink: 0 },
  switchThumb: { width: 12, height: 12, borderRadius: 999 },
  actionRow: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  primaryBtn: { flex: 1, minWidth: 140, borderRadius: 7, paddingHorizontal: 12, paddingVertical: 8, alignItems: "center", justifyContent: "center" },
  primaryBtnText: { fontSize: 12, fontWeight: "600" },
  secondaryBtn: { borderWidth: 1, borderRadius: 7, paddingHorizontal: 12, paddingVertical: 8, alignItems: "center", justifyContent: "center" },
  secondaryBtnText: { fontSize: 12, fontWeight: "500" },
  escapeBtn: { paddingHorizontal: 4, paddingVertical: 6 },
  escapeBtnText: { fontSize: 11 },
});
