// 规划会话内轻量确认卡、设置页 AI 草稿与放弃空多仓守卫纯模型（零 React/RN/Node 依赖）
import {
  AiWorkspaceSettingsSchema,
  DEFAULT_CLONE_BASE_DIR,
  SafeAliasSchema,
  SafeBranchNameSchema,
  resolveWorkspacePlanningPhase,
  validateGitUrlBase,
  type AiWorkspaceSettings,
  type ApproveAndCommitPlanInput,
  type BatchProgress,
  type GetPlanningStateOutput,
  type MultiRepoMeta,
  type PendingPlan,
  type PlanningProgressEvent,
  type ServiceCatalogEntry,
  type WorkspacePlanRepo,
  type WorkspacePlanningPhase,
} from "../../shared/schema";

export const MAX_REQUIREMENT_TEXT_LENGTH = 20_000;

/** 插件设置页 AI 配置表单草稿结构。 */
export interface AiSettingsFormDraft {
  readonly cloneBaseDir: string;
  readonly localScanDirsText: string;
  readonly plannerProfileId: string;
  readonly leadProfileId: string;
  readonly readonlyMcpServersText: string;
  readonly plannerInstructions: string;
  readonly requireServiceMapSource: boolean;
  readonly serviceCatalog: readonly {
    readonly alias: string;
    readonly name: string;
    readonly description: string;
    readonly gitUrl: string;
    readonly defaultBaseBranch: string;
    readonly localPath: string;
  }[];
}

/** 将持久化 `AiWorkspaceSettings` 转为设置页受控草稿。 */
export function aiSettingsToFormDraft(ai: AiWorkspaceSettings): AiSettingsFormDraft {
  return {
    cloneBaseDir: ai.cloneBaseDir || DEFAULT_CLONE_BASE_DIR,
    localScanDirsText: ai.localScanDirs.join("\n"),
    plannerProfileId: ai.plannerProfileId ?? "",
    leadProfileId: ai.leadProfileId ?? "",
    readonlyMcpServersText: ai.readonlyMcpServers.join(", "),
    plannerInstructions: ai.plannerInstructions ?? "",
    requireServiceMapSource: ai.requireServiceMapSource === true,
    serviceCatalog: ai.serviceCatalog.map((item) => ({
      alias: item.alias,
      name: item.name,
      description: item.description ?? "",
      gitUrl: item.gitUrl ?? "",
      defaultBaseBranch: item.defaultBaseBranch ?? "",
      localPath: item.localPath ?? "",
    })),
  };
}

/** 校验并归一化插件设置页 AI 配置草稿：严格调用 `validateGitUrlBase` 拦截含凭据/非法 URL 且绝不回显明文凭据。 */
export function validateAiSettingsDraft(
  draft: AiSettingsFormDraft,
): { readonly ok: true; readonly value: AiWorkspaceSettings } | { readonly ok: false; readonly error: string } {
  const cloneBaseDir = draft.cloneBaseDir.trim() || DEFAULT_CLONE_BASE_DIR;
  const localScanDirs = Array.from(
    new Set(draft.localScanDirsText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)),
  );
  const readonlyMcpServers = Array.from(
    new Set(draft.readonlyMcpServersText.split(/[\r\n,，]+/).map((item) => item.trim()).filter(Boolean)),
  );

  const normalizedCatalog: ServiceCatalogEntry[] = [];
  const seenAliases = new Set<string>();
  for (let i = 0; i < draft.serviceCatalog.length; i += 1) {
    const row = draft.serviceCatalog[i]!;
    const rowLabel = `服务目录第 ${i + 1} 项`;
    const aliasCheck = SafeAliasSchema.safeParse(row.alias);
    if (!aliasCheck.success) return { ok: false, error: `${rowLabel} 别名不合法：${aliasCheck.error.issues[0]?.message ?? ""}` };
    const lowerAlias = aliasCheck.data.toLowerCase();
    if (seenAliases.has(lowerAlias)) return { ok: false, error: `${rowLabel} 别名 "${aliasCheck.data}" 重复` };
    seenAliases.add(lowerAlias);

    const name = row.name.trim();
    if (!name) return { ok: false, error: `${rowLabel} 服务名不能为空` };

    let gitUrl: string | undefined;
    if (row.gitUrl.trim()) {
      const urlCheck = validateGitUrlBase(row.gitUrl.trim());
      if (!urlCheck.ok) {
        return { ok: false, error: `${rowLabel} Git URL 不合法（${urlCheck.message}）` };
      }
      gitUrl = urlCheck.normalizedUrl;
    }

    let defaultBaseBranch: string | undefined;
    if (row.defaultBaseBranch.trim()) {
      const branchCheck = SafeBranchNameSchema.safeParse(row.defaultBaseBranch.trim());
      if (!branchCheck.success) {
        return { ok: false, error: `${rowLabel} 默认基准分支不合法：${branchCheck.error.issues[0]?.message ?? ""}` };
      }
      defaultBaseBranch = branchCheck.data;
    }

    normalizedCatalog.push({
      alias: aliasCheck.data,
      name,
      description: row.description.trim(),
      ...(gitUrl ? { gitUrl } : {}),
      ...(defaultBaseBranch ? { defaultBaseBranch } : {}),
      ...(row.localPath.trim() ? { localPath: row.localPath.trim() } : {}),
    });
  }

  const parsed = AiWorkspaceSettingsSchema.safeParse({
    cloneBaseDir,
    localScanDirs,
    plannerProfileId: draft.plannerProfileId.trim() || null,
    leadProfileId: draft.leadProfileId.trim() || null,
    readonlyMcpServers,
    serviceCatalog: normalizedCatalog,
    plannerInstructions: draft.plannerInstructions,
    requireServiceMapSource: draft.requireServiceMapSource === true,
  });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "AI 工作区规划配置校验失败" };
  }
  return { ok: true, value: parsed.data };
}

// ============================================================================
// 会话内规划确认卡 + 36px 进度/失败条纯状态与动作模型（零 React/RN/Node 依赖）
// ============================================================================

/** 对错误文案做脱敏与长度截断，严禁回显凭据或本地长路径。 */
export function sanitizePlanningError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const cleaned = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/((?:token|secret|password|api[-_]?key)\s*[:=]\s*)(["']?)[^\s"',;]+/gi, "$1$2[REDACTED]")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^Request failed:\s*/i, "")
    .replace(/\s*requestType=[\w.]+\s+code=[\w.-]+\s*$/i, "")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 180 ? `${cleaned.slice(0, 180)}…` : cleaned;
}

/** 规划态本地受控状态快照。 */
export interface WorkspacePlanningViewState {
  readonly workspaceId: string;
  readonly planningOrigin?: "ai-session" | "manual";
  readonly planningPhase: WorkspacePlanningPhase;
  readonly meta: MultiRepoMeta;
  readonly notice: string | null;
  readonly lastEventMessage: string | null;
}

/** 从 `getPlanningStateRpc` 响应初始化规划状态快照。 */
export function initPlanningViewState(output: GetPlanningStateOutput): WorkspacePlanningViewState {
  return {
    workspaceId: output.workspaceId,
    planningOrigin: output.planningOrigin ?? output.meta.planningOrigin,
    planningPhase: output.planningPhase ?? resolveWorkspacePlanningPhase(output.meta),
    meta: output.meta,
    notice: output.notice ?? null,
    lastEventMessage: null,
  };
}

/**
 * 规划状态纯协调快照：
 * 分离「初始化查询序号 `refreshEpoch`」与「已初始化态变更序号 `mutationEpoch`」，
 * 防止未初始化阶段到达的实时事件误杀首次查询，同时阻止迟到 RPC 回包覆盖更新后的终态。
 */
export interface PlanningPanelSyncState {
  readonly workspaceId: string;
  readonly viewState: WorkspacePlanningViewState | null;
  readonly hasInitialized: boolean;
  readonly refreshEpoch: number;
  readonly mutationEpoch: number;
}

export interface PlanningRefreshRequest {
  readonly workspaceId: string;
  readonly refreshEpoch: number;
  readonly mutationEpoch: number;
}

export interface PlanningMutationRequest {
  readonly workspaceId: string;
  readonly mutationEpoch: number;
}

export function createPlanningPanelSyncState(workspaceId: string): PlanningPanelSyncState {
  return {
    workspaceId,
    viewState: null,
    hasInitialized: false,
    refreshEpoch: 0,
    mutationEpoch: 0,
  };
}

export function resetPlanningPanelSyncState(
  prev: PlanningPanelSyncState | null,
  workspaceId: string,
): PlanningPanelSyncState {
  return {
    workspaceId,
    viewState: null,
    hasInitialized: false,
    refreshEpoch: (prev?.refreshEpoch ?? 0) + 1,
    mutationEpoch: (prev?.mutationEpoch ?? 0) + 1,
  };
}

export function beginPlanningRefresh(state: PlanningPanelSyncState): {
  readonly nextState: PlanningPanelSyncState;
  readonly request: PlanningRefreshRequest;
} {
  const nextRefreshEpoch = state.refreshEpoch + 1;
  return {
    nextState: {
      ...state,
      refreshEpoch: nextRefreshEpoch,
    },
    request: {
      workspaceId: state.workspaceId,
      refreshEpoch: nextRefreshEpoch,
      mutationEpoch: state.mutationEpoch,
    },
  };
}

export function reconcilePlanningRefreshResult(
  state: PlanningPanelSyncState,
  request: PlanningRefreshRequest,
  output: GetPlanningStateOutput,
): { readonly nextState: PlanningPanelSyncState; readonly applied: boolean } {
  if (
    state.workspaceId !== request.workspaceId ||
    state.refreshEpoch !== request.refreshEpoch ||
    state.mutationEpoch !== request.mutationEpoch
  ) {
    return { nextState: state, applied: false };
  }
  return {
    nextState: {
      ...state,
      viewState: initPlanningViewState(output),
      hasInitialized: true,
      mutationEpoch: state.mutationEpoch + 1,
    },
    applied: true,
  };
}

export function shouldAcceptPlanningRefreshError(
  state: PlanningPanelSyncState,
  request: PlanningRefreshRequest,
): boolean {
  return (
    state.workspaceId === request.workspaceId &&
    state.refreshEpoch === request.refreshEpoch &&
    state.mutationEpoch === request.mutationEpoch
  );
}

export function reconcilePlanningProgressEvent(
  state: PlanningPanelSyncState,
  event: PlanningProgressEvent,
): { readonly nextState: PlanningPanelSyncState; readonly applied: boolean } {
  if (!state.hasInitialized || event.workspaceId !== state.workspaceId) {
    return { nextState: state, applied: false };
  }
  const nextViewState = applyPlanningProgressEvent(state.viewState, event);
  if (!nextViewState) {
    return { nextState: state, applied: false };
  }
  return {
    nextState: {
      ...state,
      viewState: nextViewState,
      mutationEpoch: state.mutationEpoch + 1,
    },
    applied: true,
  };
}

export function beginPlanningMutation(state: PlanningPanelSyncState): PlanningMutationRequest {
  return {
    workspaceId: state.workspaceId,
    mutationEpoch: state.mutationEpoch,
  };
}

export function reconcilePlanningMutationResult(
  state: PlanningPanelSyncState,
  request: PlanningMutationRequest,
  patch: {
    readonly planningPhase: WorkspacePlanningPhase;
    readonly meta: MultiRepoMeta;
  },
): { readonly nextState: PlanningPanelSyncState; readonly applied: boolean } {
  if (
    state.workspaceId !== request.workspaceId ||
    state.mutationEpoch !== request.mutationEpoch ||
    !state.viewState
  ) {
    return { nextState: state, applied: false };
  }
  return {
    nextState: {
      ...state,
      viewState: {
        ...state.viewState,
        planningPhase: patch.planningPhase,
        meta: patch.meta,
      },
      hasInitialized: true,
      mutationEpoch: state.mutationEpoch + 1,
    },
    applied: true,
  };
}

/** 将实时 `PlanningProgressEvent` 增量合入当前规划状态，严格校验 workspaceId 隔离串态。 */
export function applyPlanningProgressEvent(
  current: WorkspacePlanningViewState | null,
  event: PlanningProgressEvent,
): WorkspacePlanningViewState | null {
  if (!current || event.workspaceId !== current.workspaceId) return current;
  const nextMeta: MultiRepoMeta = {
    ...current.meta,
    planningPhase: event.planningPhase,
    ...(event.repos !== undefined ? { repos: event.repos } : {}),
    ...(event.planningSession !== undefined ? { planningSession: event.planningSession } : {}),
    ...(event.pendingPlan !== undefined ? { pendingPlan: event.pendingPlan } : {}),
    ...(event.batchProgress !== undefined ? { batchProgress: event.batchProgress } : {}),
    ...(event.devLeadSession !== undefined ? { devLeadSession: event.devLeadSession } : {}),
  };
  return {
    ...current,
    planningPhase: event.planningPhase,
    meta: nextMeta,
    lastEventMessage: event.message ?? current.lastEventMessage,
  };
}

/** 判断后台建仓批次是否所有仓库均已真实完成（无失败/取消且 total > 0）。 */
export function isBatchProvisionAllDone(
  batchProgress?: Pick<BatchProgress, "status" | "total" | "completed" | "steps"> | null,
): boolean {
  if (!batchProgress) return false;
  if (batchProgress.status === "failed" || batchProgress.status === "cancelled") {
    return false;
  }
  const steps = batchProgress.steps ?? [];
  const total = batchProgress.total > 0 ? batchProgress.total : steps.length;
  if (total <= 0) return false;
  const hasFailedOrCancelledStep = steps.some((step) => step.status === "failed" || step.status === "cancelled");
  if (hasFailedOrCancelledStep) return false;
  const allStepsDone = steps.length > 0 && steps.length >= total && steps.every((step) => step.status === "done");
  const countDone = batchProgress.completed >= total && (steps.length === 0 || steps.every((step) => step.status === "done"));
  return batchProgress.status === "completed" || allStepsDone || countDone;
}

/** 当 `provisioning` 且 `done === total && total > 0` 时立即进入 `ready`，消除准备中与已完成并存矛盾。 */
export function resolveEffectivePlanningPhase(
  planningPhase: WorkspacePlanningPhase,
  batchProgress?: Pick<BatchProgress, "status" | "total" | "completed" | "steps"> | null,
): WorkspacePlanningPhase {
  if (planningPhase === "provisioning" && isBatchProvisionAllDone(batchProgress)) {
    return "ready";
  }
  return planningPhase;
}

/** 判定当前是否允许取消进行中的后台建仓。 */
export function canCancelBatchProvision(
  planningPhase: WorkspacePlanningPhase,
  batchProgress?: Pick<BatchProgress, "status" | "total" | "completed" | "steps"> | null,
): boolean {
  return (
    resolveEffectivePlanningPhase(planningPhase, batchProgress) === "provisioning" &&
    batchProgress?.status === "running" &&
    !isBatchProvisionAllDone(batchProgress)
  );
}

/** 切换提案中指定仓库行的勾选纳入状态（透传原 role/baseBranch/branchMode 不改动）。 */
export function togglePlanRepoSelected(
  repos: readonly WorkspacePlanRepo[],
  key: string,
): WorkspacePlanRepo[] {
  return repos.map((repo) => (repo.key === key ? { ...repo, selected: !repo.selected } : repo));
}

/** 按服务端 `planVersion` 同步本地勾选草稿：版本不变保留勾选，版本递增采纳最新提案。 */
export function syncDraftReposWithPlanVersion(
  currentDraft: { readonly planVersion: number; readonly repos: readonly WorkspacePlanRepo[] } | null,
  serverPlan: PendingPlan | undefined,
): { readonly planVersion: number; readonly repos: readonly WorkspacePlanRepo[] } | null {
  if (!serverPlan) return null;
  if (currentDraft && currentDraft.planVersion === serverPlan.planVersion) {
    return currentDraft;
  }
  return {
    planVersion: serverPlan.planVersion,
    repos: serverPlan.repos.map((r) => ({ ...r })),
  };
}

/** 提交批量建仓前校验勾选后的仓库合法性（别名唯一/分支合法/至少 1 仓）。 */
export function validateDraftPlanReposForCommit(
  repos: readonly WorkspacePlanRepo[],
): { readonly valid: boolean; readonly message: string | null } {
  const selected = repos.filter((r) => r.selected);
  if (selected.length === 0) {
    return { valid: false, message: "请至少勾选 1 个仓库后再确认建仓" };
  }
  const seenAliases = new Set<string>();
  for (const repo of selected) {
    const aliasCheck = SafeAliasSchema.safeParse(repo.alias.trim());
    if (!aliasCheck.success) {
      return {
        valid: false,
        message: `仓库 ${repo.serviceName || repo.key} 别名不合法：${aliasCheck.error.issues[0]?.message ?? ""}`,
      };
    }
    const lower = aliasCheck.data.toLowerCase();
    if (seenAliases.has(lower)) {
      return { valid: false, message: `存在重复子仓别名 "${aliasCheck.data}"，请修改后再提交` };
    }
    seenAliases.add(lower);

    const trimmedBranch = repo.branch.trim();
    if (!(repo.role === "reference" && trimmedBranch === "") && !SafeBranchNameSchema.safeParse(trimmedBranch).success) {
      return {
        valid: false,
        message: `仓库 ${aliasCheck.data} 目标分支 "${repo.branch}" 格式不合法`,
      };
    }
    if (repo.baseBranch && !SafeBranchNameSchema.safeParse(repo.baseBranch.trim()).success) {
      return {
        valid: false,
        message: `仓库 ${aliasCheck.data} 基准分支 "${repo.baseBranch}" 格式不合法`,
      };
    }
  }
  return { valid: true, message: null };
}

export type PlanningChatBarViewMode =
  | "hidden"
  | "proposal_ready"
  | "proposal_collapsed"
  | "provisioning"
  | "failed";

/** 解析对话内轻量确认卡 / 36px 进度与失败条的展示形态（ready 自动消失零残留）。 */
export function resolvePlanningChatBarViewMode(input: {
  readonly phase: WorkspacePlanningPhase;
  readonly meta: MultiRepoMeta;
  readonly collapsedProposal: boolean;
  readonly failedFallbackToProposal: boolean;
}): PlanningChatBarViewMode {
  const effectivePhase = resolveEffectivePlanningPhase(input.phase, input.meta.batchProgress);
  if (effectivePhase === "ready") return "hidden";
  if (effectivePhase === "provisioning") return "provisioning";
  if (effectivePhase === "failed") {
    if (input.failedFallbackToProposal && input.meta.pendingPlan) {
      return input.collapsedProposal ? "proposal_collapsed" : "proposal_ready";
    }
    return "failed";
  }
  if (effectivePhase === "proposal_ready" && input.meta.pendingPlan) {
    return input.collapsedProposal ? "proposal_collapsed" : "proposal_ready";
  }
  return "hidden";
}

/** 解析 36px 失败警示条的重试目标与脱敏报错摘要。 */
export function resolveFailedBarAction(meta: MultiRepoMeta): {
  readonly retryKind: "approve_plan" | "retry_planning_session";
  readonly canFallbackToProposal: boolean;
  readonly errorText: string;
} {
  const hasSelectedProposal = Boolean(meta.pendingPlan?.repos.some((r) => r.selected));
  const isBatchFailure = meta.batchProgress?.status === "failed" && hasSelectedProposal;
  const rawErr =
    meta.batchProgress?.error ||
    meta.planningSession?.error ||
    (isBatchFailure ? "仓库准备失败，请重试" : "规划会话执行失败，请重试");
  return {
    retryKind: isBatchFailure ? "approve_plan" : "retry_planning_session",
    canFallbackToProposal: Boolean(meta.pendingPlan),
    errorText: sanitizePlanningError(rawErr, "执行失败，请重试"),
  };
}

/** 解析 Composer 轻量状态胶囊文案（ready 返回 null，不占空间）。 */
export function resolvePlanningStatusPill(meta: MultiRepoMeta | null): {
  readonly label: string;
  readonly icon: string;
  readonly phase: Exclude<WorkspacePlanningPhase, "ready">;
} | null {
  if (!meta) return null;
  const effectivePhase = resolveEffectivePlanningPhase(
    resolveWorkspacePlanningPhase(meta),
    meta.batchProgress,
  );
  switch (effectivePhase) {
    case "planning":
      return { phase: "planning", label: "只读规划中", icon: "Bot" };
    case "proposal_ready":
      return { phase: "proposal_ready", label: "待确认方案", icon: "CheckCircle2" };
    case "provisioning": {
      const done = meta.batchProgress?.completed ?? 0;
      const total = meta.batchProgress?.total ?? 0;
      return {
        phase: "provisioning",
        label: total > 0 ? `准备仓库 ${done}/${total}` : "准备仓库中",
        icon: "RefreshCw",
      };
    }
    case "failed":
      return { phase: "failed", label: "规划/拉仓失败", icon: "AlertTriangle" };
    case "ready":
    default:
      return null;
  }
}

export type PlanningConfirmSubmitDecision =
  | { readonly mode: "unlock_zero_repo" }
  | { readonly mode: "approve_and_commit"; readonly payload: ApproveAndCommitPlanInput }
  | { readonly mode: "blocked"; readonly reason: string };

/**
 * 统一构造「确认并准备仓库」提交决策：
 * - 勾选 0 仓：自动走 `unlockPlanningSessionRpc`（0 仓跳过拉仓、不创建外部父单）；
 * - 勾选 >=1 仓：校验草稿与可选外部工单参数，透传原 `role`/`baseBranch`/`branchMode`，构造 `approveAndCommitPlanRpc` 入参。
 */
export function buildPlanningConfirmSubmitDecision(input: {
  readonly workspaceId: string;
  readonly meta: MultiRepoMeta;
  readonly draftRepos: readonly WorkspacePlanRepo[];
  readonly manualOverrideConfirmed: boolean;
  readonly createExternalIssue: boolean;
  readonly externalProjectAlias: string;
  readonly externalIssueTitle: string;
}): PlanningConfirmSubmitDecision {
  const selected = input.draftRepos.filter((r) => r.selected);
  if (selected.length === 0) {
    return { mode: "unlock_zero_repo" };
  }
  const externalLinkBlocked = Boolean(input.meta.pendingPlan?.externalLinkBlocked);
  if (externalLinkBlocked && !input.manualOverrideConfirmed) {
    return {
      mode: "blocked",
      reason: "当前需求仅含外链且读取失败，请先勾选确认或继续对话补充说明",
    };
  }
  const validation = validateDraftPlanReposForCommit(input.draftRepos);
  if (!validation.valid) {
    return { mode: "blocked", reason: validation.message ?? "当前仓库配置校验未通过" };
  }
  const hasBoundExternal = Boolean(input.meta.externalIssueIdentifier);
  const shouldCreateExternal = !hasBoundExternal && input.createExternalIssue;
  if (shouldCreateExternal && !input.externalProjectAlias.trim()) {
    return { mode: "blocked", reason: "请先选择外部项目，或关闭同步创建外部父单开关" };
  }
  const summaryDesc = input.meta.pendingPlan?.summary?.trim();
  const resolvedTitle =
    input.externalIssueTitle.trim() ||
    summaryDesc?.split(/\r?\n/)[0]?.trim().slice(0, 120) ||
    input.meta.slug;
  return {
    mode: "approve_and_commit",
    payload: {
      workspaceId: input.workspaceId,
      ...(input.meta.pendingPlan?.planVersion
        ? { expectedPlanVersion: input.meta.pendingPlan.planVersion }
        : {}),
      repos: [...input.draftRepos],
      manualOverrideConfirmed: input.manualOverrideConfirmed,
      ...(shouldCreateExternal
        ? {
            createExternalIssue: true,
            externalProjectAlias: input.externalProjectAlias.trim(),
            externalIssueTitle: resolvedTitle,
            ...(summaryDesc ? { externalIssueDescription: summaryDesc } : {}),
          }
        : {
            createExternalIssue: false,
          }),
    },
  };
}

/** 放弃空多仓二次确认弹窗守卫入参。 */
export interface AbandonEmptyGuardInput {
  readonly hasActivePlanningSession: boolean;
  readonly hasPendingPlan: boolean;
  readonly planningPhase: WorkspacePlanningPhase;
  readonly riskAcknowledged: boolean;
  readonly isSubmitting: boolean;
}

/** 放弃空多仓二次确认弹窗守卫输出。 */
export interface AbandonEmptyGuardResult {
  readonly requiresRiskAck: boolean;
  readonly canConfirm: boolean;
  readonly preferCancelFocus: true;
  readonly allowEnterConfirm: false;
}

/** 判定工作区是否存在创建中或活跃的规划会话 / 已解锁会话 / 开发 Lead 会话。 */
export function hasActiveWorkspaceSession(meta: MultiRepoMeta | null | undefined): boolean {
  const planningSession = meta?.planningSession;
  const devLeadSession = meta?.devLeadSession;
  return Boolean(
    planningSession?.status === "creating" ||
      ((planningSession?.status === "active" || planningSession?.status === "unlocked") &&
        Boolean(planningSession.agentId)) ||
      (devLeadSession?.status === "active" && Boolean(devLeadSession.agentId)),
  );
}

/** 判断多仓工作区是否处于「无规划会话 agentId 的失败态」（此时无法通过跳转旧会话恢复）。 */
export function isFailedPlanningWithoutAgent(meta: MultiRepoMeta | null | undefined): boolean {
  if (!meta) return false;
  const effectivePhase = resolveEffectivePlanningPhase(
    resolveWorkspacePlanningPhase(meta),
    meta.batchProgress,
  );
  const failed = effectivePhase === "failed" || meta.planningSession?.status === "failed";
  return failed && !meta.planningSession?.agentId?.trim();
}

export type RetryPlanningSessionResult =
  | { readonly status: "skipped" }
  | { readonly status: "ok"; readonly agentId: string; readonly meta: MultiRepoMeta }
  | { readonly status: "failed"; readonly error: string };

/**
 * 统一执行「重试启动只读规划会话」动作（零 React/RN/Node 依赖）：
 * - 同步防连点锁防重复发送 RPC；
 * - 兼容服务端「抛错」与「返回 status=failed 且无 agentId」两种失败路径并统一脱敏报错。
 */
export async function runRetryPlanningSession(input: {
  readonly workspaceId: string;
  readonly retryRpc: (params: {
    readonly workspaceId: string;
    readonly target: "planning";
  }) => Promise<{ readonly meta: MultiRepoMeta }>;
  readonly inFlightRef?: { current: boolean };
  readonly onInvalidate?: () => void;
  readonly onSuccess?: (agentId: string, meta: MultiRepoMeta) => void;
  readonly onError?: (sanitizedError: string) => void;
  readonly fallbackError?: string;
}): Promise<RetryPlanningSessionResult> {
  const lock = input.inFlightRef;
  if (lock?.current) return { status: "skipped" };
  if (lock) lock.current = true;
  const fallback = input.fallbackError ?? "重试启动规划会话失败";
  try {
    const res = await input.retryRpc({
      workspaceId: input.workspaceId,
      target: "planning",
    });
    input.onInvalidate?.();
    const nextAgentId = res.meta?.planningSession?.agentId?.trim();
    if (nextAgentId) {
      input.onSuccess?.(nextAgentId, res.meta);
      return { status: "ok", agentId: nextAgentId, meta: res.meta };
    }
    const errorText = sanitizePlanningError(res.meta?.planningSession?.error, fallback);
    input.onError?.(errorText);
    return { status: "failed", error: errorText };
  } catch (err) {
    const errorText = sanitizePlanningError(err, fallback);
    input.onError?.(errorText);
    return { status: "failed", error: errorText };
  } finally {
    if (lock) lock.current = false;
  }
}

/** 计算放弃空多仓高危确认弹窗的防误触守卫状态（默认聚焦取消、禁 Enter 提交、有活跃会话或提案时强勾风险确认）。 */
export function evaluateAbandonEmptyGuard(
  input: AbandonEmptyGuardInput,
): AbandonEmptyGuardResult {
  const requiresRiskAck = input.hasActivePlanningSession || input.hasPendingPlan;
  const canConfirm =
    !input.isSubmitting &&
    input.planningPhase !== "provisioning" &&
    (!requiresRiskAck || input.riskAcknowledged);
  return {
    requiresRiskAck,
    canConfirm,
    preferCancelFocus: true,
    allowEnterConfirm: false,
  };
}
