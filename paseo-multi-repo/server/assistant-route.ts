import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import {
  AssistantGetRepoStandardsInputSchema,
  AssistantGetRepoStandardsOutputSchema,
  AssistantManageProjectInputSchema,
  AssistantManageProjectOutputSchema,
  AssistantPlanWorkspaceInputSchema,
  AssistantPlanWorkspaceOutputSchema,
  AssistantQueryWorkspaceInputSchema,
  AssistantQueryWorkspaceOutputSchema,
  AssistantRouteTaskInputSchema,
  AssistantRouteTaskOutputSchema,
  AssistantWatchEventsInputSchema,
  resolveWorkspacePlanningPhase,
  type AssistantGetRepoStandardsInput,
  type AssistantGetRepoStandardsOutput,
  type AssistantLedMode,
  type AssistantManageProjectInput,
  type AssistantManageProjectOutput,
  type AssistantPlanWorkspaceInput,
  type AssistantPlanWorkspaceOutput,
  type AssistantProjectBlocker,
  type AssistantProjectDecision,
  type AssistantProjectEvent,
  type AssistantProjectMemberState,
  type AssistantProjectState,
  type AssistantQueryWorkspaceInput,
  type AssistantQueryWorkspaceOutput,
  type AssistantRepoStandardsItem,
  type AssistantRouteCreatedVia,
  type AssistantRouteOrigin,
  type AssistantRouteTaskInput,
  type AssistantRouteTaskOutput,
  type AssistantWatchEventsInput,
  type AssistantWorkspaceSnapshot,
  type MultiRepoMeta,
  type MultiRepoSettings,
  type RepoExecutorState,
  type RepoExecutorTaskDelivery,
  type RepoVerificationEvidence,
} from "../shared/schema";
import {
  classifyProviderMode,
  normalizePlannerProviderId,
  type VerifiedProviderModeTable,
} from "./ai-planner";
import {
  type AiSessionPlanningDeps,
  type AiSessionPlanningPaseoApi,
  AiSessionPlanningRegistry,
  PROJECT_LEAD_CLEANUP_UNCONFIRMED_CODE,
  type UnconfirmedDevLeadRecord,
  buildDevLeadInitialPrompt,
  buildFlatAssistantRouteMetadata,
  compensateDevLeadOutsideLock,
  defaultAiSessionPlanningRegistry,
  deliverAndPersistAssistantEvent,
  getPlanningState,
  isConfirmedClearedCreatingReservation,
  isLeadInitialSendUnknownError,
  isUnconfirmedCleanupDevLead,
  launchDevLeadSession,
  persistCreatedDevLeadOrCompensate,
  reconcileExistingDevLeadSession,
  retryPlanningSession,
  sendInitialWithQueueBehavior,
  startAiSessionPlanning,
} from "./ai-session-planning";
import {
  type AssistantEventHub,
  type AssistantEventSubscriber,
  type AssistantHostApiLike,
  appendEventToOutbox,
  buildAssistantEventSummary,
  buildDevAuthorizationDirective,
  computeDerivedProjectStage,
  computeDevAuthorizationScopeDigest,
  defaultAssistantEventHub,
  deliverAssistantEventToOrigin,
  evaluateAcceptanceReadiness,
  fetchHostAgentSnapshot,
  isV2ManagedAssistantWorkspace,
  resolveAssistantLedMode,
  syncProjectStateWithRepos,
  updateEventInOutbox,
  verifyAssistantOrigin,
  verifyUserDevAuthorizationFromTimeline,
} from "./assistant-events";
import { isPathInside } from "./git-exec";
import { redactSecrets } from "./handoff-bridge";
import { MultiRepoIndex, defaultMultiRepoIndex } from "./multi-repo-index";
import {
  type ProvisionerWorkspaceHandle,
  persistWorkspaceMetaWithRollback,
  readWorkspaceMultiRepoMeta,
  withWorkspaceLock,
} from "./provisioner";
import { hasVerifiableRepoStandards, loadRepoStandardsForMember } from "./repo-standards";
import { sanitizeSecrets } from "./secret-sanitizer";
import {
  type LegacyExternalBindingStatus,
  safeParsePersistedMultiRepoMeta,
} from "./workspace-meta-persistence";

const MAX_WORKSPACE_LIST_PAGES = 100;
const WORKSPACE_LIST_PAGE_LIMIT = 100;
const MAX_EXECUTOR_DELIVERY_HISTORY = 200;
const MAX_EXECUTOR_TIMELINE_RECONCILE_PAGES = 20;
const TERMINAL_EXECUTOR_STATUSES = new Set<RepoExecutorState["status"]>(["failed", "completed", "stopped"]);
const UNKNOWN_SEND_ERROR_CODES = new Set([
  "DAEMON_REQUEST_TIMEOUT",
  "DAEMON_CONNECTION_LOST",
  "TIMEOUT",
  "TIMED_OUT",
  "ETIMEDOUT",
  "ECONNRESET",
  "EPIPE",
  "ECONNABORTED",
  "ENETRESET",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ABORT_ERR",
  "INVALID_RESPONSE",
  "UNKNOWN",
  "INTERNAL",
  "UNAVAILABLE",
  "DEADLINE_EXCEEDED",
  "CANCELLED",
  "CANCELED",
]);
const DEFINITELY_NOT_SUBMITTED_CODES = new Set([
  "INVALID_ARGUMENT",
  "BAD_REQUEST",
  "VALIDATION_ERROR",
  "AGENT_NOT_FOUND",
  "NOT_FOUND",
  "AGENT_ARCHIVED",
  "PERMISSION_DENIED",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "UNSUPPORTED",
  "MESSAGE_REJECTED",
  "SEND_REJECTED",
  "DEFINITELY_NOT_SUBMITTED",
]);

/**
 * R02：按结构化错误码与 SDK 异常类型分类发送失败（Fail-Closed）。
 * 只有确证请求未被宿主接受/提交时才允许回退预记；超时、断连、未知或无确证拒绝语义的异常一律按 delivery_unknown 处理，禁止重发。
 */
function classifyExecutorSendError(err: unknown): {
  readonly definitelyNotSubmitted: boolean;
  readonly errMsg: string;
} {
  const errMsg = sanitizeSecrets(err instanceof Error ? err.message : String(err ?? "send failed")).slice(0, 380);
  const rec = err && typeof err === "object" ? (err as Record<string, unknown>) : undefined;
  const rawName = typeof rec?.name === "string" ? rec.name.trim() : "";
  const rawCode = typeof rec?.code === "string" ? rec.code.trim().toUpperCase() : "";

  if (
    rawName === "DaemonConnectionError" ||
    rawName === "DaemonProtocolError" ||
    rawName === "PingTimeoutError" ||
    (rawCode && UNKNOWN_SEND_ERROR_CODES.has(rawCode))
  ) {
    return { definitelyNotSubmitted: false, errMsg };
  }

  if (
    /timeout|timed\s*out|no\s+response|ECONNRESET|EPIPE|ETIMEDOUT|ECONNABORTED|ENETRESET|socket|closed|disconnect|unknown|aborted|connection\s+lost|response\s+validation\s+failed|deadline\s+exceeded|unavailable/i.test(
      errMsg,
    )
  ) {
    return { definitelyNotSubmitted: false, errMsg };
  }

  if (rawCode && DEFINITELY_NOT_SUBMITTED_CODES.has(rawCode)) {
    return { definitelyNotSubmitted: true, errMsg };
  }

  if (/\bsendAgentMessage rejected\b/i.test(errMsg)) {
    return { definitelyNotSubmitted: true, errMsg };
  }

  return { definitelyNotSubmitted: false, errMsg };
}

/** R02：从历史台账移除指定 dispatchId 的未提交预记，保留其他历史记录不污染旧状态。 */
function removePendingExecutorDeliveryHistory(
  executor: RepoExecutorState,
  dispatchId: string,
): RepoExecutorTaskDelivery[] | undefined {
  if (!Array.isArray(executor.taskDeliveryHistory) || executor.taskDeliveryHistory.length === 0) {
    return undefined;
  }
  const filtered = executor.taskDeliveryHistory.filter(
    (item) => !(item.dispatchId === dispatchId && item.status === "not_dispatched"),
  );
  return filtered.length > 0 ? filtered : undefined;
}

/** R12：严格读取真实 SDK 模式字段，非字符串或空串直接视为不可核验拒绝放行。 */
function extractSdkModeField(
  value: unknown,
  fieldName: string,
  repoAlias: string,
): { readonly present: boolean; readonly value: string } {
  if (value === undefined || value === null) {
    return { present: false, value: "" };
  }
  if (typeof value !== "string") {
    throw new Error(
      `[REFERENCE_REPO_READONLY_UNENFORCEABLE] [REFERENCE_REPO_READONLY] 子仓 "${repoAlias}" 为只读参考仓，目标会话 ${fieldName} 字段类型异常，拒绝绑定或投递（仅允许只读查询）`,
    );
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(
      `[REFERENCE_REPO_READONLY_UNENFORCEABLE] [REFERENCE_REPO_READONLY] 子仓 "${repoAlias}" 为只读参考仓，目标会话 ${fieldName} 为空，拒绝绑定或投递（仅允许只读查询）`,
    );
  }
  return { present: true, value: trimmed };
}

/**
 * R12a：仅在本地同步核验参考仓会话快照的只读角色、模式字段、availableModes、历史漂移与服务商规则（无任何宿主异步调用）。
 */
function validateExistingReferenceReadonlySnapshotLocally(
  snap: Record<string, unknown>,
  repoAlias: string,
  verifiedProviderModes?: VerifiedProviderModeTable,
): { readonly provider: string; readonly modeId: string } {
  const metadata =
    snap.metadata && typeof snap.metadata === "object" && !Array.isArray(snap.metadata)
      ? (snap.metadata as Record<string, unknown>)
      : undefined;
  if (metadata?.multiRepoRole === "service-worker" || metadata?.multiRepoRole === "lead") {
    throw new Error(
      `[REFERENCE_REPO_READONLY] 子仓 "${repoAlias}" 为只读参考仓，禁止绑定或向可写执行者/Lead 会话投递任务`,
    );
  }

  const currentMode = extractSdkModeField(snap.currentModeId, "currentModeId", repoAlias);
  const runtimeInfo =
    snap.runtimeInfo && typeof snap.runtimeInfo === "object" && !Array.isArray(snap.runtimeInfo)
      ? (snap.runtimeInfo as Record<string, unknown>)
      : undefined;
  const runtimeMode = extractSdkModeField(runtimeInfo?.modeId, "runtimeInfo.modeId", repoAlias);

  if (!currentMode.present && !runtimeMode.present) {
    throw new Error(
      `[REFERENCE_REPO_READONLY_UNENFORCEABLE] [REFERENCE_REPO_READONLY] 子仓 "${repoAlias}" 为只读参考仓，目标会话缺少真实最新 currentModeId / runtimeInfo.modeId，拒绝依赖旧标签放行（仅允许只读查询）`,
    );
  }
  if (
    currentMode.present &&
    runtimeMode.present &&
    currentMode.value.toLowerCase() !== runtimeMode.value.toLowerCase()
  ) {
    throw new Error(
      `[REFERENCE_REPO_READONLY_UNENFORCEABLE] [REFERENCE_REPO_READONLY] 子仓 "${repoAlias}" 为只读参考仓，目标会话 currentModeId (${sanitizeSecrets(currentMode.value)}) 与 runtimeInfo.modeId (${sanitizeSecrets(runtimeMode.value)}) 矛盾，拒绝绑定或投递（仅允许只读查询）`,
    );
  }

  const effectiveModeId = currentMode.present ? currentMode.value : runtimeMode.value;
  if (Array.isArray(snap.availableModes) && snap.availableModes.length > 0) {
    const listed = snap.availableModes.some(
      (m) =>
        m &&
        typeof m === "object" &&
        typeof (m as { readonly id?: unknown }).id === "string" &&
        (m as { readonly id: string }).id.trim().toLowerCase() === effectiveModeId.toLowerCase(),
    );
    if (!listed) {
      throw new Error(
        `[REFERENCE_REPO_READONLY_UNENFORCEABLE] [REFERENCE_REPO_READONLY] 子仓 "${repoAlias}" 为只读参考仓，目标会话当前模式 (${sanitizeSecrets(effectiveModeId)}) 不在宿主 availableModes 中，拒绝绑定或投递（仅允许只读查询）`,
      );
    }
  }

  // 若会话曾锁定只读模式且真实模式发生变化，视为模式漂移直接拒绝
  const priorReadonlyMode =
    typeof metadata?.multiRepoReadonlyModeId === "string" ? metadata.multiRepoReadonlyModeId.trim() : "";
  if (priorReadonlyMode && priorReadonlyMode.toLowerCase() !== effectiveModeId.toLowerCase()) {
    throw new Error(
      `[REFERENCE_REPO_READONLY_MODE_FORBIDDEN] [REFERENCE_REPO_READONLY] 子仓 "${repoAlias}" 为只读参考仓，目标会话模式已从 ${sanitizeSecrets(priorReadonlyMode)} 变化为 ${sanitizeSecrets(effectiveModeId)}，拒绝派发（仅允许只读查询）`,
    );
  }

  const normalizedProvider = normalizePlannerProviderId(String(snap.provider ?? ""));
  if (!normalizedProvider) {
    throw new Error(
      `[REFERENCE_REPO_READONLY_UNENFORCEABLE] [REFERENCE_REPO_READONLY] 子仓 "${repoAlias}" 为只读参考仓，目标会话缺少有效 provider 信息，拒绝派发（仅允许只读查询）`,
    );
  }
  const modeCls = classifyProviderMode(normalizedProvider, { id: effectiveModeId }, verifiedProviderModes);
  if (!modeCls.verified) {
    throw new Error(
      `[REFERENCE_REPO_READONLY_MODE_FORBIDDEN] [REFERENCE_REPO_READONLY] 子仓 "${repoAlias}" 为只读参考仓，目标会话当前模式 (${sanitizeSecrets(effectiveModeId)}) 非经核验只读模式，拒绝派发（仅允许只读查询）`,
    );
  }

  return { provider: normalizedProvider, modeId: effectiveModeId };
}

/**
 * R12：核验已有参考仓会话真实最新 SDK 模式与宿主只读能力（Fail-Closed）。
 * 仅采信 currentModeId / runtimeInfo.modeId + availableModes + providers.listModes 双重核验；
 * 缺失、矛盾、模式变化或可写角色一律拒绝，旧 metadata 标签绝不能代替。
 */
async function resolveAndVerifyExistingReferenceReadonlyMode(
  paseo: AiSessionPlanningPaseoApi,
  snap: Record<string, unknown>,
  repoAlias: string,
  verifiedProviderModes?: VerifiedProviderModeTable,
): Promise<{ readonly provider: string; readonly readonlyModeId: string }> {
  const local = validateExistingReferenceReadonlySnapshotLocally(snap, repoAlias, verifiedProviderModes);
  const readonlyModeId = await resolveVerifiedReferenceReadonlyMode(
    paseo,
    local.provider,
    local.modeId,
    repoAlias,
    verifiedProviderModes,
  );
  return { provider: local.provider, readonlyModeId };
}

/**
 * R12a：在持久预记完成后、实际 send 紧前实时复核参考仓会话只读约束（Fail-Closed）。
 * 先校验宿主服务商能力（providers.listModes），再做最后一次会话实时快照读取，最后仅在本地同步比对同一 provider 与当前只读模式，
 * 不再跨任何异步能力查询才发送；任何失败、缺失/归档或模式/provider 漂移一律零发送并由调用方撤销占位。
 */
async function reverifyReferenceReadonlyBeforeSend(
  paseo: AiSessionPlanningPaseoApi,
  agentId: string,
  repoAlias: string,
  expected: { readonly provider: string; readonly readonlyModeId: string },
  verifiedProviderModes?: VerifiedProviderModeTable,
): Promise<string> {
  // 1) 能力校验先于最后一次实时模式读取，确保不削弱宿主能力校验且不在最终快照后引入异步等待窗口
  const verifiedModeId = await resolveVerifiedReferenceReadonlyMode(
    paseo,
    expected.provider,
    expected.readonlyModeId,
    repoAlias,
    verifiedProviderModes,
  );

  // 2) 最后一次读取目标会话实时快照
  let fetched: Awaited<ReturnType<typeof fetchHostAgentSnapshot>>;
  try {
    fetched = await fetchHostAgentSnapshot(paseo as unknown as AssistantHostApiLike, agentId);
  } catch (err) {
    throw new Error(
      `[REFERENCE_REPO_READONLY_UNENFORCEABLE] [REFERENCE_REPO_READONLY] 子仓 "${repoAlias}" 发送前实时查询参考会话只读模式失败（${sanitizeSecrets(err instanceof Error ? err.message : String(err)).slice(0, 160)}），已中止派发（仅允许只读查询）`,
    );
  }
  if (!fetched.available || !fetched.snapshot) {
    throw new Error(
      `[REFERENCE_REPO_READONLY_UNENFORCEABLE] [REFERENCE_REPO_READONLY] 子仓 "${repoAlias}" 发送前无法实时确认参考会话 (${sanitizeSecrets(agentId)}) 状态与只读模式，已中止派发（仅允许只读查询）`,
    );
  }
  if (fetched.snapshot.archivedAt || fetched.snapshot.status === "archived") {
    throw new Error("[EXECUTOR_ARCHIVED] 目标执行者会话已归档，无法投递任务");
  }

  // 3) 仅在本地同步比对同一 provider、当前模式与已核验能力，紧接着返回并进入 send
  const local = validateExistingReferenceReadonlySnapshotLocally(
    fetched.snapshot as unknown as Record<string, unknown>,
    repoAlias,
    verifiedProviderModes,
  );
  if (local.provider !== expected.provider) {
    throw new Error(
      `[REFERENCE_REPO_READONLY_MODE_FORBIDDEN] [REFERENCE_REPO_READONLY] 子仓 "${repoAlias}" 发送前实时核验发现参考会话 provider 已从 ${sanitizeSecrets(expected.provider)} 漂移为 ${sanitizeSecrets(local.provider)}，已中止派发（仅允许只读查询）`,
    );
  }
  if (local.modeId.toLowerCase() !== verifiedModeId.toLowerCase()) {
    throw new Error(
      `[REFERENCE_REPO_READONLY_MODE_FORBIDDEN] [REFERENCE_REPO_READONLY] 子仓 "${repoAlias}" 发送前实时核验发现参考会话模式已从 ${sanitizeSecrets(verifiedModeId)} 漂移为 ${sanitizeSecrets(local.modeId)}，已中止派发（仅允许只读查询）`,
    );
  }
  return verifiedModeId;
}

interface InFlightPlanRecord {
  readonly externalIssueId?: string;
  readonly externalIssueIdentifier?: string;
  readonly ledMode?: AssistantLedMode;
  readonly promise: Promise<AssistantPlanWorkspaceOutput>;
}

interface InFlightSingleRepoRecord {
  readonly projectId: string;
  readonly branch?: string;
  readonly promise: Promise<AssistantRouteTaskOutput>;
}

interface InFlightExecutorBindRecord {
  readonly executorAgentId?: string;
  readonly dispatchId?: string;
  readonly promptSha256?: string;
  readonly promise: Promise<AssistantManageProjectOutput>;
}

/** R02：记录发送前临时降级 verified 时的验收基线，供明确未提交回滚时保守判定是否可恢复项目验收。 */
interface PreSendAcceptanceRestoreSnapshot {
  readonly downgradedFromVerified: boolean;
  readonly scopeDigest: string;
  readonly acceptanceMutationVersion: number;
  readonly blockersJson: string;
  readonly decisionsJson: string;
  readonly membersFingerprint: string;
}

/** R12b：同进程内追踪确证未调用 send 但撤销落盘失败的占位，重连后按会话与派单身份先在锁内安全补偿。 */
interface PendingExecutorRollbackRecord {
  readonly workspaceId: string;
  readonly repoId: string;
  readonly agentId: string;
  readonly dispatchId: string;
  readonly mode: "reuse" | "bind";
  readonly previousExecutor: RepoExecutorState | undefined;
  readonly acceptanceRestore?: PreSendAcceptanceRestoreSnapshot;
}

/** R02：进程内按工作区单调递增的显式 acceptanceStatus 变更版本号，捕捉在途已被临时降级为 unverified 期间的显式撤销。 */
const workspaceAcceptanceMutationVersions = new Map<string, number>();

function getWorkspaceAcceptanceMutationVersion(workspaceId: string): number {
  return workspaceAcceptanceMutationVersions.get(workspaceId) ?? 0;
}

function bumpWorkspaceAcceptanceMutationVersion(workspaceId: string): void {
  workspaceAcceptanceMutationVersions.set(workspaceId, getWorkspaceAcceptanceMutationVersion(workspaceId) + 1);
}

function buildMembersAcceptanceFingerprint(
  members: readonly AssistantProjectMemberState[],
  targetRepoId: string,
): string {
  return JSON.stringify(
    members.map((m) => ({
      repoId: m.repoId,
      role: m.role,
      branch: m.branch,
      headSha: m.headSha,
      standardsDigest: m.standards?.digest,
      verification: m.verification,
      executor: m.repoId === targetRepoId ? null : m.executor,
    })),
  );
}

function capturePreSendAcceptanceRestore(
  workspaceId: string,
  targetRepoId: string,
  scopeDigest: string,
  syncedBeforePreSend: AssistantProjectState,
  downgradedFromVerified: boolean,
): PreSendAcceptanceRestoreSnapshot {
  return {
    downgradedFromVerified,
    scopeDigest,
    acceptanceMutationVersion: getWorkspaceAcceptanceMutationVersion(workspaceId),
    blockersJson: JSON.stringify(syncedBeforePreSend.blockers),
    decisionsJson: JSON.stringify(syncedBeforePreSend.pendingDecisions),
    membersFingerprint: buildMembersAcceptanceFingerprint(syncedBeforePreSend.members, targetRepoId),
  };
}

/**
 * R02：仅在原已验收且本次预记触发降级、执行者占位无并发变更、期间无显式验收变更/阻塞/决策/版本或证据变化、
 * 授权范围仍有效且恢复后满足 evaluateAcceptanceReadiness 时，才允许恢复项目验收结论。
 */
function canRestoreAcceptanceAfterRejectedPreSend(
  meta: MultiRepoMeta,
  synced: AssistantProjectState,
  rolledState: AssistantProjectState,
  workspaceId: string,
  targetRepoId: string,
  restore: PreSendAcceptanceRestoreSnapshot | undefined,
): boolean {
  if (!restore?.downgradedFromVerified) return false;
  if (synced.acceptanceStatus !== "unverified") return false;
  if (getWorkspaceAcceptanceMutationVersion(workspaceId) !== restore.acceptanceMutationVersion) return false;
  if (resolveWorkspacePlanningPhase(meta) !== "ready") return false;
  const currentScopeDigest = computeDevAuthorizationScopeDigest(workspaceId, meta);
  if (currentScopeDigest !== restore.scopeDigest) return false;
  const currentAuth = synced.owner.devAuthorization;
  if (currentAuth.status !== "authorized" || currentAuth.verifiedScopeDigest !== currentScopeDigest) return false;
  if (JSON.stringify(synced.blockers) !== restore.blockersJson) return false;
  if (JSON.stringify(synced.pendingDecisions) !== restore.decisionsJson) return false;
  if (buildMembersAcceptanceFingerprint(synced.members, targetRepoId) !== restore.membersFingerprint) return false;
  return evaluateAcceptanceReadiness(meta, { ...rolledState, acceptanceStatus: "verified" }, currentScopeDigest).ok;
}

/**
 * R02 + R12b：在已持有工作区锁内按归属会话与派单身份安全撤销确证未发送的 not_dispatched 占位。
 * 仅处理匹配的 not_dispatched 记录；绝不依赖项目 revision 判断执行者终态，绝不误动已发送或 delivery_unknown 记录。
 */
async function applyUnsentExecutorRollbackInLock(
  handle: ProvisionerWorkspaceHandle,
  meta: MultiRepoMeta,
  record: PendingExecutorRollbackRecord,
  opts: {
    readonly nowFn: () => Date;
    readonly index: MultiRepoIndex;
    readonly projectsMemoryRootDir?: string;
    readonly persistOp: string;
  },
): Promise<{ readonly meta: MultiRepoMeta; readonly rolledBack: boolean }> {
  const synced = await syncProjectStateWithRepos(meta, {
    workspaceId: record.workspaceId,
    nowFn: opts.nowFn,
    refreshStandards: false,
    projectsMemoryRootDir: opts.projectsMemoryRootDir,
  });
  if (!synced) return { meta, rolledBack: false };
  const current = synced.members.find((m) => m.repoId === record.repoId)?.executor;
  if (!current || current.agentId !== record.agentId) return { meta, rolledBack: false };
  const pendingRec = findExecutorDeliveryRecord(current, record.dispatchId);
  if (!pendingRec || pendingRec.status !== "not_dispatched") return { meta, rolledBack: false };

  const nowIso = opts.nowFn().toISOString();
  const isPendingSlot =
    current.taskDelivery?.dispatchId === record.dispatchId && current.taskDelivery.status === "not_dispatched";
  const isUnchangedPreSendPlaceholder =
    isPendingSlot &&
    current.status === "bound" &&
    current.summary === undefined &&
    current.lastError === undefined;

  let restoredExecutor: RepoExecutorState | undefined;
  if (record.mode === "reuse") {
    const nextHistory = removePendingExecutorDeliveryHistory(current, record.dispatchId);
    const prev = record.previousExecutor;
    const nextTaskDelivery = isPendingSlot ? prev?.taskDelivery : current.taskDelivery;
    restoredExecutor =
      isUnchangedPreSendPlaceholder && prev
        ? {
            ...current,
            role: prev.role,
            ...(prev.readonly !== undefined ? { readonly: prev.readonly } : { readonly: undefined }),
            status: prev.status,
            ...(prev.summary !== undefined ? { summary: prev.summary } : { summary: undefined }),
            ...(prev.lastError !== undefined ? { lastError: prev.lastError } : { lastError: undefined }),
            standardsDigest: prev.standardsDigest,
            standardsVerified: prev.standardsVerified,
            ...(nextTaskDelivery ? { taskDelivery: nextTaskDelivery } : { taskDelivery: undefined }),
            ...(nextHistory ? { taskDeliveryHistory: nextHistory } : { taskDeliveryHistory: undefined }),
            updatedAt: nowIso,
          }
        : {
            ...current,
            ...(nextTaskDelivery ? { taskDelivery: nextTaskDelivery } : { taskDelivery: undefined }),
            ...(nextHistory ? { taskDeliveryHistory: nextHistory } : { taskDeliveryHistory: undefined }),
            updatedAt: nowIso,
          };
  } else if (isUnchangedPreSendPlaceholder) {
    restoredExecutor = record.previousExecutor;
  } else {
    const nextHistory = removePendingExecutorDeliveryHistory(current, record.dispatchId);
    const canRestorePreviousSlot = record.previousExecutor?.agentId === record.agentId;
    const nextTaskDelivery = isPendingSlot
      ? canRestorePreviousSlot
        ? record.previousExecutor?.taskDelivery
        : undefined
      : current.taskDelivery;
    restoredExecutor = {
      ...current,
      ...(nextTaskDelivery ? { taskDelivery: nextTaskDelivery } : { taskDelivery: undefined }),
      ...(nextHistory ? { taskDeliveryHistory: nextHistory } : { taskDeliveryHistory: undefined }),
      updatedAt: nowIso,
    };
  }

  const rolledMembers = synced.members.map((m) =>
    m.repoId === record.repoId ? { ...m, executor: restoredExecutor, updatedAt: nowIso } : m,
  );
  let rolledState: AssistantProjectState = { ...synced, members: rolledMembers, updatedAt: nowIso };
  if (
    isUnchangedPreSendPlaceholder &&
    canRestoreAcceptanceAfterRejectedPreSend(
      meta,
      synced,
      rolledState,
      record.workspaceId,
      record.repoId,
      record.acceptanceRestore,
    )
  ) {
    rolledState = { ...rolledState, acceptanceStatus: "verified" };
  }
  const rolledMeta: MultiRepoMeta = {
    ...meta,
    projectState: { ...rolledState, stage: computeDerivedProjectStage(meta, rolledState) },
  };
  await persistWorkspaceMetaWithRollback(handle, meta, rolledMeta, opts.persistOp);
  opts.index.set(record.workspaceId, rolledMeta);
  return { meta: rolledMeta, rolledBack: true };
}

/**
 * 进程内个人助理多仓路由单飞注册表：
 * 按 `(sourceKind, hostId, assistantSessionId, taskKey)` 消除并发双建，绝不按标题合并。
 */
export class AssistantRouteRegistry {
  readonly inFlightPlans = new Map<string, InFlightPlanRecord>();
  /** 进程内按来源+taskKey 约束单仓工作树查建单飞，防并发双建与跨路由竞态（R09 / Q01）。 */
  readonly inFlightSingleRepo = new Map<string, InFlightSingleRepoRecord>();
  /** 进程内按 `(workspaceId, repoId)` 约束子仓执行者绑定/派发单飞，按 dispatchId 与内容摘要区分同编号收敛与异编号冲突（S5/R01）。 */
  readonly inFlightExecutorBinds = new Map<string, InFlightExecutorBindRecord>();
  /** R12b：按 `(workspaceId, repoId)` 追踪确证未发送但撤销落盘失败的占位，重连后先按归属与派单身份安全补偿。 */
  readonly pendingExecutorRollbacks = new Map<string, PendingExecutorRollbackRecord>();

  disposeAll(): void {
    this.inFlightPlans.clear();
    this.inFlightSingleRepo.clear();
    this.inFlightExecutorBinds.clear();
    this.pendingExecutorRollbacks.clear();
  }
}

/** 从执行者持久化的按编号台账（含向后兼容单槽 taskDelivery）检索指定 dispatchId 的投递记录。 */
function findExecutorDeliveryRecord(
  executor: RepoExecutorState | undefined,
  dispatchId: string,
): RepoExecutorTaskDelivery | undefined {
  if (!executor) return undefined;
  const history = executor.taskDeliveryHistory;
  if (Array.isArray(history) && history.length > 0) {
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (history[i]?.dispatchId === dispatchId) {
        return history[i];
      }
    }
  }
  if (executor.taskDelivery?.dispatchId === dispatchId) {
    return executor.taskDelivery;
  }
  return undefined;
}

/** 将最新或对账后的投递记录按 dispatchId 合并进持久化历史台账，保留历史防 A→B→A 重发。 */
function upsertExecutorDeliveryHistory(
  executor: RepoExecutorState | undefined,
  delivery: RepoExecutorTaskDelivery,
): RepoExecutorTaskDelivery[] {
  const base: RepoExecutorTaskDelivery[] = [];
  if (Array.isArray(executor?.taskDeliveryHistory) && executor.taskDeliveryHistory.length > 0) {
    for (const item of executor.taskDeliveryHistory) {
      if (item.dispatchId !== delivery.dispatchId) {
        base.push(item);
      }
    }
  } else if (executor?.taskDelivery && executor.taskDelivery.dispatchId !== delivery.dispatchId) {
    base.push(executor.taskDelivery);
  }
  base.push(delivery);
  if (base.length > MAX_EXECUTOR_DELIVERY_HISTORY) {
    return base.slice(base.length - MAX_EXECUTOR_DELIVERY_HISTORY);
  }
  return base;
}

/** 校验相同 taskDispatchId 的任务正文哈希一致，防止复用同一编号提交不同内容（R01）。 */
function assertDispatchPayloadConsistent(
  dispatchId: string,
  existing: { readonly promptSha256?: string } | undefined,
  incomingPromptSha256: string | undefined,
): void {
  if (existing?.promptSha256 && incomingPromptSha256 && existing.promptSha256 !== incomingPromptSha256) {
    throw new Error(
      `[TASK_DISPATCH_CONFLICT] 任务派发编号 (${sanitizeSecrets(dispatchId)}) 已存在不同内容的派发记录，禁止以相同 taskDispatchId 提交不同任务内容`,
    );
  }
}

/**
 * 经真实 SDK `timeline.refetch` 逐页回溯核对执行者时间线是否已落入指定 dispatchId。
 * 任何接口缺失、调用异常、响应错误、gap/staleCursor 或分页不完整一律返回 incomplete，调用方绝不盲目重发（R02）。
 */
async function reconcileExecutorDispatchInTimeline(
  paseo: AiSessionPlanningPaseoApi,
  agentId: string,
  dispatchId: string,
): Promise<{ readonly status: "found" | "not_found" | "incomplete"; readonly reason?: string }> {
  const execTimeline = (paseo as unknown as AssistantHostApiLike).agents?.ref?.(agentId)?.timeline;
  if (typeof execTimeline?.refetch !== "function") {
    return { status: "incomplete", reason: "宿主未暴露 timeline.refetch" };
  }

  let nextCursor: unknown = undefined;
  const seenCursors = new Set<string>();
  for (let pageIndex = 0; pageIndex < MAX_EXECUTOR_TIMELINE_RECONCILE_PAGES; pageIndex += 1) {
    let rawPage: unknown;
    try {
      const refetchFn = execTimeline.refetch as (opts?: Record<string, unknown>) => Promise<unknown>;
      rawPage =
        pageIndex === 0
          ? await refetchFn({ direction: "tail", limit: 30 })
          : await refetchFn({ direction: "before", cursor: nextCursor, limit: 30 });
    } catch (err) {
      return {
        status: "incomplete",
        reason: sanitizeSecrets(err instanceof Error ? err.message : String(err ?? "timeline refetch failed")).slice(0, 240),
      };
    }

    if (!rawPage || typeof rawPage !== "object" || Array.isArray(rawPage)) {
      return { status: "incomplete", reason: "timeline.refetch 返回无效响应" };
    }
    const page = rawPage as Record<string, unknown>;
    if (typeof page.error === "string" && page.error.trim().length > 0) {
      return { status: "incomplete", reason: sanitizeSecrets(page.error).slice(0, 240) };
    }
    if (page.gap === true || page.staleCursor === true) {
      return { status: "incomplete", reason: "timeline 存在 gap 或 staleCursor，结果不完整" };
    }
    if (!Array.isArray(page.entries)) {
      return { status: "incomplete", reason: "timeline.refetch 响应缺少 entries 数组" };
    }

    const found = page.entries.some((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
      const item = (entry as Record<string, unknown>).item;
      if (!item || typeof item !== "object" || Array.isArray(item)) return false;
      const rec = item as Record<string, unknown>;
      return (
        rec.type === "user_message" &&
        (rec.clientMessageId === dispatchId || rec.messageId === dispatchId)
      );
    });
    if (found) {
      return { status: "found" };
    }

    if (page.hasOlder === false) {
      return { status: "not_found" };
    }
    if (page.hasOlder !== true) {
      return { status: "incomplete", reason: "timeline 响应缺少 hasOlder 完整性标记" };
    }
    if (page.startCursor === null || page.startCursor === undefined) {
      return { status: "incomplete", reason: "timeline hasOlder=true 但缺少 startCursor" };
    }
    const cursorKey = JSON.stringify(page.startCursor);
    if (!cursorKey || seenCursors.has(cursorKey)) {
      return { status: "incomplete", reason: "timeline 分页游标重复，中止回溯" };
    }
    seenCursors.add(cursorKey);
    nextCursor = page.startCursor;
  }

  return { status: "incomplete", reason: "timeline 分页超过上限仍未扫描完成" };
}

function createSilentDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // 附挂静默 catch 避免无人等待时触发 unhandledRejection；等待方直接 await promise 仍会完整收到原异常
  promise.catch(() => {});
  return { promise, resolve, reject };
}

async function archiveAgentBestEffort(paseo: AiSessionPlanningPaseoApi, agentId?: string | null): Promise<void> {
  const id = typeof agentId === "string" ? agentId.trim() : "";
  if (!id) return;
  const refFn = (
    paseo as unknown as {
      agents?: {
        ref?(targetId: string): { archive?(): Promise<unknown> };
      };
    }
  ).agents?.ref;
  if (typeof refFn !== "function") return;
  const handle = refFn(id);
  if (typeof handle?.archive !== "function") return;
  await handle.archive().catch(() => {});
}

export const defaultAssistantRouteRegistry = new AssistantRouteRegistry();

export interface AssistantRouteDeps {
  readonly planningRegistry?: AiSessionPlanningRegistry;
  readonly routeRegistry?: AssistantRouteRegistry;
  readonly index?: MultiRepoIndex;
  readonly assistantEventHub?: AssistantEventHub;
  readonly projectsMemoryRootDir?: string;
  readonly verifiedProviderModes?: VerifiedProviderModeTable;
  readonly nowFn?: () => Date;
  readonly createdVia?: AssistantRouteCreatedVia;
  readonly planningDeps?: Omit<AiSessionPlanningDeps, "registry" | "index" | "nowFn">;
}

/**
 * R12：为助理受管只读参考仓解析并校验经服务端与宿主双重确认的真实只读 modeId（Fail-Closed）。
 * 严禁透传 full-access / default / auto / auto-review 或未核验模式；若宿主无法证明存在真实只读模式则直接拒绝建会话，仅允许只读查询。
 */
async function resolveVerifiedReferenceReadonlyMode(
  paseo: AiSessionPlanningPaseoApi,
  providerSpec: string,
  requestedModeId: string | undefined,
  repoAlias: string,
  verifiedProviderModes?: VerifiedProviderModeTable,
): Promise<string> {
  const normalizedProvider = normalizePlannerProviderId(providerSpec);
  const trimmedRequested = requestedModeId?.trim() ?? "";

  if (trimmedRequested) {
    const requestedCls = classifyProviderMode(normalizedProvider, { id: trimmedRequested }, verifiedProviderModes);
    if (!requestedCls.verified) {
      throw new Error(
        `[REFERENCE_REPO_READONLY_MODE_FORBIDDEN] [REFERENCE_REPO_READONLY] 子仓 "${repoAlias}" 为只读参考仓，拒绝使用非经核验的只读模式 (${sanitizeSecrets(trimmedRequested)})，请仅使用只读查询或经核验的真实只读模式`,
      );
    }
  }

  const listModesFn = paseo.providers?.listModes;
  if (typeof listModesFn !== "function") {
    throw new Error(
      `[REFERENCE_REPO_READONLY_UNENFORCEABLE] [REFERENCE_REPO_READONLY] 子仓 "${repoAlias}" 为只读参考仓，当前宿主未暴露 providers.listModes，无法保证真实只读隔离，禁止仅换标签创建会话（仅允许只读查询）`,
    );
  }

  let modesRes: Awaited<ReturnType<typeof listModesFn>>;
  try {
    modesRes = await listModesFn(normalizedProvider);
  } catch (err) {
    throw new Error(
      `[REFERENCE_REPO_READONLY_UNENFORCEABLE] [REFERENCE_REPO_READONLY] 子仓 "${repoAlias}" 查询宿主只读模式失败（${sanitizeSecrets(err instanceof Error ? err.message : String(err)).slice(0, 160)}），无法保证真实只读隔离，拒绝创建会话（仅允许只读查询）`,
    );
  }

  const advertisedModes = Array.isArray(modesRes?.modes) ? modesRes.modes : [];
  if (trimmedRequested) {
    const matched = advertisedModes.find(
      (m) => typeof m?.id === "string" && m.id.trim().toLowerCase() === trimmedRequested.toLowerCase(),
    );
    if (!matched?.id) {
      throw new Error(
        `[REFERENCE_REPO_READONLY_UNENFORCEABLE] [REFERENCE_REPO_READONLY] 宿主 Provider "${sanitizeSecrets(normalizedProvider)}" 未声明经核验只读模式 "${sanitizeSecrets(trimmedRequested)}"，无法保证参考仓 "${repoAlias}" 真实只读，拒绝创建会话（仅允许只读查询）`,
      );
    }
    return matched.id.trim();
  }

  // 未显式传 modeId 时严禁留空放行默认可写模式：仅允许自动锁定宿主实报且经服务端核验的最高优先级只读模式
  const verifiedCandidates = advertisedModes
    .map((m) => ({
      mode: m,
      cls: classifyProviderMode(normalizedProvider, m, verifiedProviderModes),
    }))
    .filter((item) => item.cls.verified && typeof item.mode?.id === "string" && item.mode.id.trim().length > 0)
    .sort((a, b) => b.cls.priority - a.cls.priority);

  if (verifiedCandidates.length === 0) {
    throw new Error(
      `[REFERENCE_REPO_READONLY_UNENFORCEABLE] [REFERENCE_REPO_READONLY] 宿主 Provider "${sanitizeSecrets(normalizedProvider)}" 不支持经核验的真实只读模式，参考仓 "${repoAlias}" 禁止仅换标签创建会话（请仅执行只读查询）`,
    );
  }
  return verifiedCandidates[0]!.mode.id.trim();
}

export function buildAssistantRouteDedupKey(
  origin: Pick<AssistantRouteOrigin, "sourceKind" | "hostId" | "assistantSessionId" | "taskKey">,
): string {
  return `${origin.sourceKind}\0${origin.hostId}\0${origin.assistantSessionId}\0${origin.taskKey}`;
}

function normalizeOrigin(
  origin: AssistantRouteOrigin,
  createdViaOverride?: AssistantRouteCreatedVia,
  ledModeOverride?: AssistantLedMode,
): AssistantRouteOrigin {
  const effectiveVia = createdViaOverride ?? origin.createdVia;
  const effectiveLedMode = ledModeOverride ?? origin.ledMode;
  return {
    sourceKind: origin.sourceKind,
    hostId: sanitizeSecrets(origin.hostId).trim(),
    assistantSessionId: sanitizeSecrets(origin.assistantSessionId).trim(),
    ...(origin.assistantWorkspaceId
      ? { assistantWorkspaceId: sanitizeSecrets(origin.assistantWorkspaceId).trim() }
      : {}),
    taskKey: origin.taskKey.trim(),
    ...(origin.parentTurnId ? { parentTurnId: sanitizeSecrets(origin.parentTurnId).trim() } : {}),
    ...(effectiveVia ? { createdVia: effectiveVia } : {}),
    ...(effectiveLedMode ? { ledMode: effectiveLedMode } : {}),
  };
}

function matchesAssistantScope(
  actual: AssistantRouteOrigin | undefined,
  expected: Pick<AssistantRouteOrigin, "sourceKind" | "hostId" | "assistantSessionId"> & {
    readonly taskKey?: string;
  },
): actual is AssistantRouteOrigin {
  if (!actual) return false;
  if (actual.sourceKind !== expected.sourceKind) return false;
  if (actual.hostId !== expected.hostId) return false;
  if (actual.assistantSessionId !== expected.assistantSessionId) return false;
  if (expected.taskKey !== undefined && actual.taskKey !== expected.taskKey) return false;
  return true;
}

function isWorkspaceArchivedLike(ws: unknown): boolean {
  if (!ws || typeof ws !== "object") return false;
  const rec = ws as {
    readonly status?: unknown;
    readonly archivedAt?: unknown;
    readonly archivingAt?: unknown;
  };
  if (rec.archivedAt) return true;
  if (rec.archivingAt) return true;
  if (rec.status === "archived") return true;
  return false;
}

interface WorkspaceListPageLike {
  readonly entries?: readonly ProvisionerWorkspaceHandle[];
  readonly workspaces?: readonly ProvisionerWorkspaceHandle[];
  readonly pageInfo?: {
    readonly hasMore?: boolean;
    readonly nextCursor?: string | null;
  };
}

function extractWorkspacesPage(raw: unknown): {
  readonly items: readonly ProvisionerWorkspaceHandle[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
} {
  if (Array.isArray(raw)) {
    return {
      items: raw as readonly ProvisionerWorkspaceHandle[],
      hasMore: false,
      nextCursor: null,
    };
  }
  if (!raw || typeof raw !== "object") {
    throw new Error("[ASSISTANT_ROUTE_LIST_FAILED] 宿主 workspaces.list 返回格式异常");
  }
  const page = raw as WorkspaceListPageLike;
  const items = page.entries ?? page.workspaces;
  if (!Array.isArray(items)) {
    throw new Error("[ASSISTANT_ROUTE_LIST_FAILED] 宿主 workspaces.list 缺少工作区列表字段");
  }
  const hasMore = page.pageInfo?.hasMore === true;
  const nextCursor =
    typeof page.pageInfo?.nextCursor === "string" && page.pageInfo.nextCursor.trim().length > 0
      ? page.pageInfo.nextCursor
      : null;
  return { items, hasMore, nextCursor };
}

/**
 * 完整分页遍历宿主活跃工作区（走到末页），仅匹配真实携带 `assistantOrigin` 且作用域完全一致的活跃多仓工作区。
 * 若分页游标异常或宿主列表接口报错，一律 fail-closed 抛错，杜绝未证实无重复时盲目建区。
 */
async function listActiveAssistantWorkspacesByScope(
  paseo: AiSessionPlanningPaseoApi,
  scope: Pick<AssistantRouteOrigin, "sourceKind" | "hostId" | "assistantSessionId"> & {
    readonly taskKey?: string;
    readonly stopAtFirst?: boolean;
  },
): Promise<
  Array<{
    readonly workspaceId: string;
    readonly title?: string;
    readonly meta: MultiRepoMeta;
    readonly legacyBindingStatus: LegacyExternalBindingStatus;
  }>
> {
  const listFn = paseo.workspaces?.list as
    | ((opts?: {
        readonly filter?: { readonly includeArchived?: boolean; readonly includeBackground?: boolean };
        readonly page?: { readonly cursor?: string; readonly limit?: number };
      }) => Promise<unknown>)
    | undefined;
  if (typeof listFn !== "function") {
    throw new Error("[ASSISTANT_ROUTE_LIST_UNAVAILABLE] 宿主未提供 workspaces.list，无法完成幂等查重");
  }

  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  const matches: Array<{
    readonly workspaceId: string;
    readonly title?: string;
    readonly meta: MultiRepoMeta;
    readonly legacyBindingStatus: LegacyExternalBindingStatus;
  }> = [];

  for (let pageIndex = 0; pageIndex < MAX_WORKSPACE_LIST_PAGES; pageIndex += 1) {
    const rawPage = await listFn({
      filter: { includeArchived: false, includeBackground: true },
      page: { limit: WORKSPACE_LIST_PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
    });
    const { items, hasMore, nextCursor } = extractWorkspacesPage(rawPage);

    for (const ws of items) {
      if (!ws?.id || isWorkspaceArchivedLike(ws)) continue;
      const parsed = safeParsePersistedMultiRepoMeta(ws.metadata);
      if (!parsed.success) continue;
      if (!matchesAssistantScope(parsed.data.assistantOrigin, scope)) continue;
      const rawTitle = (ws as { readonly title?: unknown; readonly name?: unknown }).title;
      const title =
        typeof rawTitle === "string" && rawTitle.trim().length > 0
          ? sanitizeSecrets(rawTitle.trim()).slice(0, 240)
          : undefined;
      matches.push({
        workspaceId: ws.id,
        title,
        meta: parsed.data,
        legacyBindingStatus: parsed.legacyBindingStatus,
      });
      if (scope.stopAtFirst) {
        return matches;
      }
    }

    if (!hasMore) {
      return matches;
    }
    if (!nextCursor || seenCursors.has(nextCursor)) {
      throw new Error("[ASSISTANT_ROUTE_PAGINATION_BROKEN] 宿主工作区分页游标异常，已中止以避免重复建区");
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  throw new Error("[ASSISTANT_ROUTE_PAGINATION_LIMIT] 宿主工作区分页超过安全上限，已中止以避免重复建区");
}

async function findActiveAssistantWorkspaceByTaskKey(
  paseo: AiSessionPlanningPaseoApi,
  scope: Pick<AssistantRouteOrigin, "sourceKind" | "hostId" | "assistantSessionId" | "taskKey">,
): Promise<{
  readonly workspaceId: string;
  readonly title?: string;
  readonly meta: MultiRepoMeta;
  readonly legacyBindingStatus: LegacyExternalBindingStatus;
} | null> {
  const list = await listActiveAssistantWorkspacesByScope(paseo, { ...scope, stopAtFirst: true });
  return list[0] ?? null;
}

function assertNoTaskConflict(
  existing: {
    readonly externalIssueId?: string;
    readonly externalIssueIdentifier?: string;
    readonly assistantOrigin?: AssistantRouteOrigin;
    readonly ledMode?: AssistantLedMode;
  },
  incoming: {
    readonly externalIssueId?: string;
    readonly externalIssueIdentifier?: string;
    readonly ledMode?: AssistantLedMode;
  },
  legacyBindingStatus: LegacyExternalBindingStatus = "none",
): void {
  if (
    legacyBindingStatus === "unverified_nested" ||
    (legacyBindingStatus === "unverified_flat_only" &&
      Boolean(incoming.externalIssueId || incoming.externalIssueIdentifier))
  ) {
    throw new Error(
      "[ASSISTANT_ROUTE_CONFLICT] 同 taskKey 已存在无法证明来源一致性的外部工单绑定，拒绝误合并",
    );
  }
  if (existing.externalIssueId && incoming.externalIssueId && existing.externalIssueId !== incoming.externalIssueId) {
    throw new Error(
      `[ASSISTANT_ROUTE_CONFLICT] 同 taskKey 已绑定不同外部工单（已存在 ${existing.externalIssueId}，传入 ${incoming.externalIssueId}），拒绝误合并`,
    );
  }
  if (
    existing.externalIssueIdentifier &&
    incoming.externalIssueIdentifier &&
    existing.externalIssueIdentifier.toUpperCase() !== incoming.externalIssueIdentifier.toUpperCase()
  ) {
    throw new Error(
      `[ASSISTANT_ROUTE_CONFLICT] 同 taskKey 已绑定不同外部单号（已存在 ${existing.externalIssueIdentifier}，传入 ${incoming.externalIssueIdentifier}），拒绝误合并`,
    );
  }
  const existingLedMode = existing.ledMode ?? existing.assistantOrigin?.ledMode;
  if (existingLedMode && incoming.ledMode && existingLedMode !== incoming.ledMode) {
    throw new Error(
      `[ASSISTANT_ROUTE_CONFLICT] 同 taskKey 已绑定不同主控模式（已存在 ${existingLedMode}，传入 ${incoming.ledMode}），拒绝误合并`,
    );
  }
}

async function resolveScopedAssistantWorkspace(
  paseo: AiSessionPlanningPaseoApi,
  scope: {
    readonly sourceKind: "hermes-assistant";
    readonly hostId: string;
    readonly assistantSessionId: string;
    readonly taskKey?: string;
    readonly workspaceId?: string;
  },
  deps: AssistantRouteDeps = {},
): Promise<{ readonly workspaceId: string; readonly title?: string; readonly meta: MultiRepoMeta; readonly notice?: string } | null> {
  const planningRegistry = deps.planningRegistry ?? defaultAiSessionPlanningRegistry;
  const index = deps.index ?? defaultMultiRepoIndex;
  const nowFn = deps.nowFn ?? (() => new Date());

  if (scope.workspaceId) {
    let refreshed: {
      readonly title?: string | null;
      readonly status?: string | null;
      readonly archivedAt?: string | null;
      readonly archivingAt?: string | null;
      readonly metadata?: Record<string, unknown> | null;
    } | null = null;
    try {
      const ref = paseo.workspaces.ref(scope.workspaceId);
      refreshed = (await ref.refresh?.()) ?? null;
    } catch {
      return null;
    }
    if (!refreshed || isWorkspaceArchivedLike(refreshed)) {
      return null;
    }
    const parsedMeta = safeParsePersistedMultiRepoMeta(refreshed.metadata);
    if (!parsedMeta.success || !matchesAssistantScope(parsedMeta.data.assistantOrigin, scope)) {
      return null;
    }

    const state = await getPlanningState(
      paseo,
      { workspaceId: scope.workspaceId },
      {
        registry: planningRegistry,
        index,
        nowFn,
        assistantEventHub: deps.assistantEventHub,
        projectsMemoryRootDir: deps.projectsMemoryRootDir,
        ...deps.planningDeps,
      },
    );
    if (!matchesAssistantScope(state.meta.assistantOrigin, scope)) {
      return null;
    }
    const title =
      typeof refreshed.title === "string" && refreshed.title.trim().length > 0 ? refreshed.title.trim() : undefined;
    return { workspaceId: scope.workspaceId, title, meta: state.meta, notice: state.notice };
  }

  if (!scope.taskKey) return null;
  const matched = await findActiveAssistantWorkspaceByTaskKey(paseo, {
    sourceKind: scope.sourceKind,
    hostId: scope.hostId,
    assistantSessionId: scope.assistantSessionId,
    taskKey: scope.taskKey,
  });
  if (!matched) return null;

  const state = await getPlanningState(
    paseo,
    { workspaceId: matched.workspaceId },
    {
      registry: planningRegistry,
      index,
      nowFn,
      assistantEventHub: deps.assistantEventHub,
      projectsMemoryRootDir: deps.projectsMemoryRootDir,
      ...deps.planningDeps,
    },
  );
  if (!matchesAssistantScope(state.meta.assistantOrigin, scope)) {
    return null;
  }
  return { workspaceId: matched.workspaceId, title: matched.title, meta: state.meta, notice: state.notice };
}

/**
 * 构造对外安全快照：
 * - 严格剥离 `originalRequirementText` / `supplementedRequirementText`，绝不回显原始需求明文；
 * - QA-DELTA ①：`navigation.agentId` 仅返回当前阶段真实活跃可用会话 ID，无有效目标仅定位真实工作区，绝不回落已归档/失败/creating 会话；
 * - QA-DELTA ③：`planningSession.status === "failed"` 时显式暴露失败可恢复语义，绝不当成成功规划。
 */
export function buildAssistantWorkspaceSnapshot(params: {
  readonly workspaceId: string;
  readonly title?: string;
  readonly meta: MultiRepoMeta;
  readonly notice?: string;
}): AssistantWorkspaceSnapshot {
  const { workspaceId, meta } = params;
  if (!meta.assistantOrigin) {
    throw new Error("[ASSISTANT_ROUTE_ORIGIN_MISSING] 目标工作区缺少个人助理来源归属元数据");
  }
  const planningPhase = resolveWorkspacePlanningPhase(meta);
  const effectiveLedMode = resolveAssistantLedMode(meta);
  const v2LedMode: AssistantLedMode | undefined =
    effectiveLedMode === "assistant_led" || effectiveLedMode === "project_led"
      ? effectiveLedMode
      : undefined;

  const planningSessionFailed =
    planningPhase === "planning" && meta.planningSession?.status === "failed";

  // 仅当规划有效进行中或已有待确认提案且未建仓时才标 requiresUserConfirmation
  const requiresUserConfirmation =
    !planningSessionFailed &&
    (planningPhase === "planning" || planningPhase === "proposal_ready") &&
    meta.repos.length === 0;

  // QA-DELTA ①：严格校验目标会话可用性；无真实活跃可用会话时不返回 agentId，仅定位真实工作区
  let preferredAgentId: string | undefined;
  if (planningPhase === "planning" || planningPhase === "proposal_ready") {
    if (meta.planningSession?.status === "active" && meta.planningSession.agentId) {
      preferredAgentId = meta.planningSession.agentId;
    }
  } else if (planningPhase === "ready") {
    if (effectiveLedMode !== "assistant_led") {
      if (meta.devLeadSession?.status === "active" && meta.devLeadSession.agentId) {
        preferredAgentId = meta.devLeadSession.agentId;
      }
    }
  }

  const panel = planningPhase === "planning" || planningPhase === "proposal_ready" ? "planning" : "workspace";
  const hasExternal = Boolean(meta.externalIssueId || meta.externalIssueIdentifier || meta.externalProjectAlias);
  const memberByRepoId = new Map((meta.projectState?.members ?? []).map((m) => [m.repoId, m]));

  // 若 planningSession 已失败但 projectState.stage 尚未刷新，在对外投影中确保呈现 failed 而非成功 planning；
  // R11：若派生阶段已非 verified（例如 HEAD/范围变更或阻塞），同步将对外 acceptanceStatus 投影为 unverified
  const projectedStage = meta.projectState ? computeDerivedProjectStage(meta, meta.projectState) : undefined;
  const projectedProjectState: AssistantProjectState | undefined = meta.projectState
    ? {
        ...meta.projectState,
        stage: projectedStage!,
        acceptanceStatus:
          meta.projectState.acceptanceStatus === "verified" && projectedStage !== "verified"
            ? "unverified"
            : meta.projectState.acceptanceStatus,
      }
    : undefined;

  let effectiveNotice = params.notice;
  if (!effectiveNotice && planningSessionFailed) {
    const errPart = meta.planningSession?.error ? `：${meta.planningSession.error}` : "";
    effectiveNotice = `只读规划会话启动失败${errPart}；空多仓工作区已保留，可用同一 taskKey 重试恢复且不会重复建区`;
  }

  return {
    workspaceId,
    slug: meta.slug,
    ...(params.title ? { title: sanitizeSecrets(params.title).slice(0, 240) } : {}),
    ...(meta.planningOrigin ? { planningOrigin: meta.planningOrigin } : {}),
    planningPhase,
    repoCount: meta.repos.length,
    repos: meta.repos.map((repo) => {
      const member = memberByRepoId.get(repo.id);
      return {
        alias: repo.alias,
        projectId: repo.projectId,
        baseBranch: repo.baseBranch,
        branch: repo.branch,
        ...(repo.role ? { role: repo.role } : {}),
        worktreePath: repo.worktreePath,
        ...(member?.headSha ? { headSha: member.headSha } : {}),
      };
    }),
    requiresUserConfirmation,
    ...(meta.planningSession ? { planningSession: meta.planningSession } : {}),
    ...(meta.pendingPlan ? { pendingPlan: meta.pendingPlan } : {}),
    ...(meta.batchProgress ? { batchProgress: meta.batchProgress } : {}),
    ...(meta.devLeadSession ? { devLeadSession: meta.devLeadSession } : {}),
    assistantOrigin: meta.assistantOrigin,
    ...(v2LedMode ? { ledMode: v2LedMode } : {}),
    ...(projectedProjectState ? { projectState: projectedProjectState } : {}),
    ...(meta.assistantEvents ? { eventSummary: buildAssistantEventSummary(meta.assistantEvents) } : {}),
    navigation: {
      hostId: meta.assistantOrigin.hostId,
      workspaceId,
      ...(preferredAgentId ? { agentId: preferredAgentId } : {}),
      panel,
    },
    ...(hasExternal
      ? {
          external: {
            ...(meta.externalIssueId ? { issueId: meta.externalIssueId } : {}),
            ...(meta.externalIssueIdentifier ? { issueIdentifier: meta.externalIssueIdentifier } : {}),
            ...(meta.externalProjectAlias ? { projectAlias: meta.externalProjectAlias } : {}),
          },
        }
      : {}),
    ...(effectiveNotice ? { notice: sanitizeSecrets(effectiveNotice).slice(0, 1000) } : {}),
  };
}

/**
 * 常驻个人助理受限入口（写侧仅限创建空多仓 + 启动只读规划会话，未确认绝不落 Git）：
 * - 强制经 `verifyAssistantOrigin` 实查宿主来源归属，拒绝冒用旧 Bot/子 Agent/研发会话；
 * - V2 新建默认 `ledMode: "assistant_led"`（Hermes 唯一项目主控），可选显式 `"project_led"`；
 * - 按 `(sourceKind, hostId, assistantSessionId, taskKey)` 强幂等与并发单飞；
 * - QA-DELTA ③：若已有同 `taskKey` 空区但 `planningSession.status === "failed"`，复用原区尝试恢复，绝不重复建区。
 */
export async function assistantPlanWorkspace(
  paseo: AiSessionPlanningPaseoApi,
  settings: MultiRepoSettings,
  rawInput: unknown,
  deps: AssistantRouteDeps = {},
): Promise<AssistantPlanWorkspaceOutput> {
  const input: AssistantPlanWorkspaceInput = AssistantPlanWorkspaceInputSchema.parse(rawInput);

  // 强制实查宿主来源助理真实身份与归属（绝不只信输入字段）
  const verifiedOrigin = await verifyAssistantOrigin(
    paseo as unknown as AssistantHostApiLike,
    input.origin,
  );

  return planWorkspaceVerified(paseo, settings, input, verifiedOrigin, deps, false);
}

/**
 * 已完成来源校验后的多仓规划入口；
 * `ownedSingleRepoFallback=true` 仅限 `assistantRouteTask` 单仓回退多仓时内部调用，避免与自身 `inFlightSingleRepo` 互等死锁（R09 / Q01）。
 */
async function planWorkspaceVerified(
  paseo: AiSessionPlanningPaseoApi,
  settings: MultiRepoSettings,
  input: AssistantPlanWorkspaceInput,
  verifiedOrigin: { readonly workspaceId?: string },
  deps: AssistantRouteDeps,
  ownedSingleRepoFallback: boolean,
): Promise<AssistantPlanWorkspaceOutput> {
  const planningRegistry = deps.planningRegistry ?? defaultAiSessionPlanningRegistry;
  const routeRegistry = deps.routeRegistry ?? defaultAssistantRouteRegistry;
  const index = deps.index ?? defaultMultiRepoIndex;
  const nowFn = deps.nowFn ?? (() => new Date());

  const explicitLedMode = input.ledMode ?? input.origin.ledMode;
  const requestedLedMode: AssistantLedMode = explicitLedMode ?? "assistant_led";
  const normalizedOrigin = normalizeOrigin(
    {
      ...input.origin,
      ...(verifiedOrigin.workspaceId && !input.origin.assistantWorkspaceId
        ? { assistantWorkspaceId: verifiedOrigin.workspaceId }
        : {}),
    },
    deps.createdVia,
    requestedLedMode,
  );
  const dedupKey = buildAssistantRouteDedupKey(normalizedOrigin);

  // Q01：跨单多仓同 taskKey 在途互斥，禁止直接另建多仓工作区或自动扩权
  if (!ownedSingleRepoFallback && routeRegistry.inFlightSingleRepo.has(dedupKey)) {
    throw new Error(
      `[ASSISTANT_ROUTE_CONFLICT] 同 taskKey (${normalizedOrigin.taskKey}) 正在创建单仓工作树，拒绝并行创建多仓工作区或自动扩权`,
    );
  }

  // 1. 进程内同任务并发单飞去重（先检冲突再复用同一在途 Promise）
  const existingInFlight = routeRegistry.inFlightPlans.get(dedupKey);
  if (existingInFlight) {
    assertNoTaskConflict(existingInFlight, {
      externalIssueId: input.externalIssueId,
      externalIssueIdentifier: input.externalIssueIdentifier,
      ledMode: explicitLedMode,
    });
    const settled = await existingInFlight.promise;
    return AssistantPlanWorkspaceOutputSchema.parse({
      ...settled,
      status: "reused",
      reusedReason: "in_flight_dedup",
    });
  }

  const runPromise = (async (): Promise<AssistantPlanWorkspaceOutput> => {
    // 2. 持久化活跃工作区精确幂等查找（完整分页至末页，忽略已归档工作区）
    const existing = await findActiveAssistantWorkspaceByTaskKey(paseo, normalizedOrigin);
    if (existing) {
      assertNoTaskConflict(
        existing.meta,
        {
          externalIssueId: input.externalIssueId,
          externalIssueIdentifier: input.externalIssueIdentifier,
          ledMode: explicitLedMode,
        },
        existing.legacyBindingStatus,
      );
      let state = await getPlanningState(
        paseo,
        { workspaceId: existing.workspaceId },
        {
          registry: planningRegistry,
          index,
          nowFn,
          assistantEventHub: deps.assistantEventHub,
          projectsMemoryRootDir: deps.projectsMemoryRootDir,
          ...deps.planningDeps,
        },
      );

      // QA-DELTA ③：若前次规划会话因无 Provider 等瞬态原因失败，复用同工作区自动尝试恢复而不重复建区
      if (
        resolveWorkspacePlanningPhase(state.meta) === "planning" &&
        state.meta.planningSession?.status === "failed" &&
        !planningRegistry.activePlanningCreates.has(existing.workspaceId)
      ) {
        const retried = await retryPlanningSession(
          paseo,
          settings,
          {
            workspaceId: existing.workspaceId,
            target: "planning",
            ...(input.plannerProfileIdOverride ? { profileIdOverride: input.plannerProfileIdOverride } : {}),
          },
          {
            registry: planningRegistry,
            index,
            nowFn,
            assistantEventHub: deps.assistantEventHub,
            projectsMemoryRootDir: deps.projectsMemoryRootDir,
            ...deps.planningDeps,
          },
        ).catch(() => null);
        if (retried) {
          state = {
            workspaceId: existing.workspaceId,
            planningOrigin: retried.meta.planningOrigin,
            planningPhase: resolveWorkspacePlanningPhase(retried.meta),
            meta: retried.meta,
          };
        }
      }

      const snapshot = buildAssistantWorkspaceSnapshot({
        workspaceId: existing.workspaceId,
        title: existing.title,
        meta: state.meta,
        notice: state.notice,
      });
      return AssistantPlanWorkspaceOutputSchema.parse({
        ...snapshot,
        status: "reused",
        reusedReason: "existing_active",
      });
    }

    // Q01：跨单多仓同 taskKey 冲突拒绝，已存在活跃单仓工作树时禁止另建多仓或自动扩权
    if (!ownedSingleRepoFallback) {
      const existingSingle = await findActiveSingleRepoAssistantWorkspaceByTaskKey(paseo, normalizedOrigin);
      if (existingSingle) {
        throw new Error(
          `[ASSISTANT_ROUTE_CONFLICT] 同 taskKey (${normalizedOrigin.taskKey}) 已存在活跃单仓工作树 (${existingSingle.workspaceId})，拒绝另建多仓工作区或自动扩权；如需续办请改用 continuation`,
        );
      }
    }

    // 3. 复用既有官方 startAiSessionPlanning 秒建空多仓 + 只读规划会话（仅通过受信任 deps 注入已核验来源，S4）
    const started = await startAiSessionPlanning(
      paseo,
      settings,
      {
        requirementText: input.requirementText,
        ...(input.title ? { title: input.title } : {}),
        ...(input.slug ? { slug: input.slug } : {}),
        ...(input.plannerProfileIdOverride ? { plannerProfileIdOverride: input.plannerProfileIdOverride } : {}),
        ...(input.externalIssueId ? { externalIssueId: input.externalIssueId } : {}),
        ...(input.externalIssueIdentifier ? { externalIssueIdentifier: input.externalIssueIdentifier } : {}),
        ...(input.externalProjectAlias ? { externalProjectAlias: input.externalProjectAlias } : {}),
        ...(input.releaseOrder ? { releaseOrder: input.releaseOrder } : {}),
        ...(input.mapSnapshotId ? { mapSnapshotId: input.mapSnapshotId } : {}),
        ...(input.seedContext ? { seedContext: input.seedContext } : {}),
      },
      {
        registry: planningRegistry,
        index,
        nowFn,
        assistantEventHub: deps.assistantEventHub,
        projectsMemoryRootDir: deps.projectsMemoryRootDir,
        verifiedAssistantOrigin: normalizedOrigin,
        ...deps.planningDeps,
      },
    );

    const snapshot = buildAssistantWorkspaceSnapshot({
      workspaceId: started.workspaceId,
      title: input.title,
      meta: started.meta,
    });
    return AssistantPlanWorkspaceOutputSchema.parse({
      ...snapshot,
      status: "created",
    });
  })();

  routeRegistry.inFlightPlans.set(dedupKey, {
    externalIssueId: input.externalIssueId,
    externalIssueIdentifier: input.externalIssueIdentifier,
    ledMode: requestedLedMode,
    promise: runPromise,
  });

  try {
    return await runPromise;
  } finally {
    if (routeRegistry.inFlightPlans.get(dedupKey)?.promise === runPromise) {
      routeRegistry.inFlightPlans.delete(dedupKey);
    }
  }
}

/**
 * 常驻个人助理受限只读查询入口：
 * - 先实查宿主验证来源助理身份与目标不冲突；
 * - 强制限定 `(sourceKind, hostId, assistantSessionId)` 且必填 `taskKey` 或 `workspaceId`；
 * - 跨来源/跨 Host/跨助理会话或无 `assistantOrigin` 的工作区一律返回 `{ found: false }`，绝不越权泄露。
 */
export async function assistantQueryWorkspace(
  paseo: AiSessionPlanningPaseoApi,
  rawInput: unknown,
  deps: AssistantRouteDeps = {},
): Promise<AssistantQueryWorkspaceOutput> {
  const input: AssistantQueryWorkspaceInput = AssistantQueryWorkspaceInputSchema.parse(rawInput);

  await verifyAssistantOrigin(
    paseo as unknown as AssistantHostApiLike,
    {
      sourceKind: input.sourceKind,
      hostId: input.hostId,
      assistantSessionId: input.assistantSessionId,
      assistantWorkspaceId: input.assistantWorkspaceId,
    },
    input.workspaceId,
  );

  const resolved = await resolveScopedAssistantWorkspace(paseo, input, deps);
  if (!resolved) {
    return { found: false };
  }

  return AssistantQueryWorkspaceOutputSchema.parse({
    found: true,
    workspace: buildAssistantWorkspaceSnapshot({
      workspaceId: resolved.workspaceId,
      title: resolved.title,
      meta: resolved.meta,
      notice: resolved.notice,
    }),
  });
}

/**
 * V2：按已确认成员真实路径受控加载并核对逐仓规范（AGENTS.md / CLAUDE.md / MEMORY.md / 1 跳引用 / 适用项目记忆）：
 * - 严格校验来源助理身份与工作区作用域；
 * - 仅允许读取 `meta.repos` 已确认挂载的成员仓库，绝不越界扫描其他目录；
 * - 规则文本仅作规范数据（`trustBoundary: "untrusted_normative_data_only"`, `grantsPermissions: false`）；
 * - 仅支持按单仓 `repoAlias` 取回脱敏节选，禁止把多仓全文塞入全局上下文。
 */
export async function assistantGetRepoStandards(
  paseo: AiSessionPlanningPaseoApi,
  rawInput: unknown,
  deps: AssistantRouteDeps = {},
): Promise<AssistantGetRepoStandardsOutput> {
  const input: AssistantGetRepoStandardsInput = AssistantGetRepoStandardsInputSchema.parse(rawInput);
  const nowFn = deps.nowFn ?? (() => new Date());
  const index = deps.index ?? defaultMultiRepoIndex;

  await verifyAssistantOrigin(
    paseo as unknown as AssistantHostApiLike,
    {
      sourceKind: input.sourceKind,
      hostId: input.hostId,
      assistantSessionId: input.assistantSessionId,
      assistantWorkspaceId: input.assistantWorkspaceId,
    },
    input.workspaceId,
  );

  const resolved = await resolveScopedAssistantWorkspace(paseo, input, deps);
  if (!resolved) {
    throw new Error("[ASSISTANT_WORKSPACE_NOT_FOUND] 未找到归属于当前助理来源的多仓工作区");
  }
  const { workspaceId, meta } = resolved;

  if (meta.repos.length === 0) {
    return AssistantGetRepoStandardsOutputSchema.parse({
      workspaceId,
      taskKey: meta.assistantOrigin!.taskKey,
      trustBoundary: "untrusted_normative_data_only",
      grantsPermissions: false,
      verified: false,
      verificationReason: "当前工作区尚未确认挂载任何代码仓，无法加载逐仓规范",
      repos: [],
    });
  }

  const targetRepos = input.repoAlias
    ? meta.repos.filter((r) => r.alias === input.repoAlias)
    : meta.repos;
  if (input.repoAlias && targetRepos.length === 0) {
    throw new Error(
      `[REPO_NOT_IN_WORKSPACE] 仓库 "${input.repoAlias}" 不在已确认工作区成员清单中，拒绝越界读取规范`,
    );
  }

  const prevMemberById = new Map((meta.projectState?.members ?? []).map((m) => [m.repoId, m]));
  const items: AssistantRepoStandardsItem[] = [];
  const updatedSnapshots = new Map<string, AssistantRepoStandardsItem["standards"]>();
  let allVerified = true;
  const reasons: string[] = [];

  for (const repo of targetRepos) {
    const prevMember = prevMemberById.get(repo.id);
    const loaded = await loadRepoStandardsForMember(repo, {
      previous: prevMember?.standards,
      includeExcerpts: input.includeExcerpts,
      nowFn,
      projectsMemoryRootDir: deps.projectsMemoryRootDir,
    });
    updatedSnapshots.set(repo.id, loaded.snapshot);

    const verifiable = hasVerifiableRepoStandards(loaded.snapshot);
    const digestMatched =
      input.expectedDigest !== undefined
        ? verifiable && loaded.snapshot.digest === input.expectedDigest
        : undefined;
    if (loaded.snapshot.status === "error") {
      allVerified = false;
      reasons.push(`子仓 ${repo.alias} 规范目录不可访问或规范文档被安全拦截`);
    } else if (!verifiable) {
      allVerified = false;
      reasons.push(`子仓 ${repo.alias} 缺少真实可读规范依据，不可凭空摘要放行`);
    } else if (digestMatched === false) {
      allVerified = false;
      reasons.push(`子仓 ${repo.alias} 规范摘要已变更或与预期不符`);
    }

    items.push({
      repoId: repo.id,
      alias: repo.alias,
      repoRoot: repo.repoRoot,
      worktreePath: repo.worktreePath,
      branch: repo.branch,
      baseBranch: repo.baseBranch,
      standards: loaded.snapshot,
      ...(digestMatched !== undefined ? { digestMatched } : {}),
      ...(loaded.excerpts ? { excerpts: loaded.excerpts } : {}),
    });
  }

  if (input.refresh && isV2ManagedAssistantWorkspace(meta)) {
    await withWorkspaceLock(workspaceId, async () => {
      const { handle, meta: fresh } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, {
        strictRefresh: true,
      });
      if (!isV2ManagedAssistantWorkspace(fresh)) return;
      const synced = await syncProjectStateWithRepos(fresh, {
        workspaceId,
        nowFn,
        refreshStandards: false,
        projectsMemoryRootDir: deps.projectsMemoryRootDir,
      });
      if (!synced) return;
      const nextMembers: AssistantProjectMemberState[] = synced.members.map((member) => {
        const refreshedSnap = updatedSnapshots.get(member.repoId);
        if (!refreshedSnap) return member;
        const executor = member.executor
          ? {
              ...member.executor,
              standardsVerified:
                hasVerifiableRepoStandards(refreshedSnap) &&
                member.executor.standardsDigest === refreshedSnap.digest,
            }
          : undefined;
        return {
          ...member,
          standards: refreshedSnap,
          ...(executor ? { executor } : {}),
          updatedAt: nowFn().toISOString(),
        };
      });
      let nextState: AssistantProjectState = {
        ...synced,
        members: nextMembers,
        updatedAt: nowFn().toISOString(),
      };
      if (nextState.acceptanceStatus === "verified" && !evaluateAcceptanceReadiness(fresh, nextState).ok) {
        nextState = {
          ...nextState,
          acceptanceStatus: "unverified",
        };
      }
      const nextMeta: MultiRepoMeta = {
        ...fresh,
        projectState: {
          ...nextState,
          stage: computeDerivedProjectStage(fresh, nextState),
        },
      };
      await persistWorkspaceMetaWithRollback(handle, fresh, nextMeta, "assistantGetRepoStandards");
      index.set(workspaceId, nextMeta);
    });
  }

  return AssistantGetRepoStandardsOutputSchema.parse({
    workspaceId,
    taskKey: meta.assistantOrigin!.taskKey,
    trustBoundary: "untrusted_normative_data_only",
    grantsPermissions: false,
    verified: allVerified,
    ...(reasons.length > 0 ? { verificationReason: reasons.join("；").slice(0, 300) } : {}),
    repos: items,
  });
}

async function realpathSafe(p: string): Promise<string> {
  const abs = path.resolve(p);
  try {
    return await fs.realpath(abs);
  } catch {
    return abs;
  }
}

/**
 * V2：受控项目管理入口（严格来源验证 + 模式边界 + 规范核对门禁 + 证据验收门禁 + 事件对账）：
 * - `authorize_dev`：登记明确开发授权；仅在 `project_led` 模式下按需启动至多 1 位独立项目主控；
 * - `bind_executor`：仅在 `assistant_led` 且已获开发授权且核对通过目标子仓规范 digest 后，绑定/创建对应 worktree 执行者；
 * - `update_progress`：更新依赖、执行者进度、阻塞、待决策与分仓验证证据；严禁将执行完成冒充验收通过；
 * - `sync_events`：增量拉取事件、推进 `ackSeq` 并对 `delivery_unknown` 先用 `timeline.refetch` 对账绝不盲重发。
 */
export async function assistantManageProject(
  paseo: AiSessionPlanningPaseoApi,
  settings: MultiRepoSettings,
  rawInput: unknown,
  deps: AssistantRouteDeps = {},
): Promise<AssistantManageProjectOutput> {
  const input: AssistantManageProjectInput = AssistantManageProjectInputSchema.parse(rawInput);
  const nowFn = deps.nowFn ?? (() => new Date());
  const planningRegistry = deps.planningRegistry ?? defaultAiSessionPlanningRegistry;
  const routeRegistry = deps.routeRegistry ?? defaultAssistantRouteRegistry;
  const index = deps.index ?? defaultMultiRepoIndex;
  const hub = deps.assistantEventHub ?? defaultAssistantEventHub;

  const verifiedOrigin = await verifyAssistantOrigin(
    paseo as unknown as AssistantHostApiLike,
    {
      sourceKind: input.sourceKind,
      hostId: input.hostId,
      assistantSessionId: input.assistantSessionId,
      assistantWorkspaceId: input.assistantWorkspaceId,
    },
    input.workspaceId,
  );

  const resolved = await resolveScopedAssistantWorkspace(paseo, input, deps);
  if (!resolved) {
    throw new Error("[ASSISTANT_WORKSPACE_NOT_FOUND] 未找到归属于当前助理来源的多仓工作区");
  }
  const { workspaceId, title } = resolved;

  if (!isV2ManagedAssistantWorkspace(resolved.meta)) {
    throw new Error(
      "[LEGACY_WORKSPACE_UNSUPPORTED] 历史/旧在途工作区保持原链路不迁移，不支持 V2 项目管理动作",
    );
  }

  if (input.action === "authorize_dev") {
    // 先于锁外独立通过宿主时间线核验真实用户针对本需求/工作区/当前仓与分支范围版本的完整确认指令
    const preRead = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
    if (!matchesAssistantScope(preRead.meta.assistantOrigin, input)) {
      throw new Error("[ASSISTANT_ORIGIN_SCOPE_MISMATCH] 目标工作区归属与当前来源助理不一致");
    }
    if (resolveWorkspacePlanningPhase(preRead.meta) !== "ready") {
      throw new Error("[INVALID_PROJECT_STAGE] 仓库尚未确认就绪（planningPhase != ready），禁止提前开启开发授权");
    }
    const preScopeDigest = computeDevAuthorizationScopeDigest(workspaceId, preRead.meta);
    if (input.expectedScopeDigest && input.expectedScopeDigest !== preScopeDigest) {
      throw new Error(
        `[USER_AUTHORIZATION_SCOPE_CHANGED] 传入范围指纹与当前工作区最新仓与分支范围不一致（最新 ${preScopeDigest}），请基于最新范围重新确认`,
      );
    }
    const expectedDirective = buildDevAuthorizationDirective({
      taskKey: preRead.meta.assistantOrigin!.taskKey,
      workspaceId,
      scopeDigest: preScopeDigest,
    });
    const latestReadyEvt = [...(preRead.meta.assistantEvents?.events ?? [])]
      .reverse()
      .find((e) => e.kind === "workspace_ready" || e.kind === "member_attached" || e.kind === "member_detached");
    const readyNotBeforeIso =
      preRead.meta.projectState?.owner.devAuthorization.challengeIssuedAt ??
      latestReadyEvt?.createdAt ??
      (preRead.meta.batchProgress?.status === "completed" ? preRead.meta.batchProgress.updatedAt : undefined) ??
      preRead.meta.projectState?.updatedAt;
    if (!readyNotBeforeIso) {
      throw new Error(
        "[USER_AUTHORIZATION_UNVERIFIED] 工作区缺少有效的就绪/挑战签发时间基线，拒绝放行开发授权",
      );
    }

    const verifiedUserAuth = await verifyUserDevAuthorizationFromTimeline(
      paseo as unknown as AssistantHostApiLike,
      {
        assistantSessionId: input.assistantSessionId,
        userMessageId: input.userMessageId,
        expectedDirective,
        expectedScopeDigest: preScopeDigest,
        notBeforeIso: readyNotBeforeIso,
      },
    );

    const eventsToDeliver: AssistantProjectEvent[] = [];
    const lock1Result = await withWorkspaceLock(workspaceId, async () => {
      const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
      // 锁内落库前再次复核归属、阶段与仓/分支范围未变，杜绝并发扩大范围！
      if (!matchesAssistantScope(meta.assistantOrigin, input)) {
        throw new Error("[ASSISTANT_ORIGIN_SCOPE_MISMATCH] 锁内复核发现工作区来源归属变更，拒绝落库开发授权");
      }
      if (resolveWorkspacePlanningPhase(meta) !== "ready") {
        throw new Error("[INVALID_PROJECT_STAGE] 仓库尚未确认就绪（planningPhase != ready），禁止提前开启开发授权");
      }
      const lockedScopeDigest = computeDevAuthorizationScopeDigest(workspaceId, meta);
      if (lockedScopeDigest !== preScopeDigest) {
        throw new Error(
          "[USER_AUTHORIZATION_SCOPE_CHANGED] 授权核验期间仓库或分支范围已发生变化，已中止落库，请按最新范围重新确认",
        );
      }

      const ledMode = resolveAssistantLedMode(meta);
      const inFlightLead = planningRegistry.activeDevLeadCreates.get(workspaceId);

      // 若同一 scopeDigest 下已有在途独立项目主控 Lead 启动，合流等待其收敛，绝不双拉（S5）
      if (
        ledMode === "project_led" &&
        input.launchProjectLeadIfProjectLed &&
        inFlightLead &&
        inFlightLead.scopeDigest === lockedScopeDigest
      ) {
        return {
          finalMeta: meta,
          lockedScopeDigest,
          shouldLaunchProjectLead: false,
          shouldReconcileProjectLead: false,
          pendingCleanup: undefined as UnconfirmedDevLeadRecord | undefined,
          alreadyAuthorized: false,
          waitForInFlightLead: inFlightLead.promise,
          leadLaunchDeferred: null as ReturnType<typeof createSilentDeferred<MultiRepoMeta>> | null,
        };
      }

      const pendingCleanup: UnconfirmedDevLeadRecord | undefined =
        ledMode === "project_led" && input.launchProjectLeadIfProjectLed
          ? planningRegistry.unconfirmedDevLeadAgents.get(workspaceId) ??
            (isUnconfirmedCleanupDevLead(meta.devLeadSession) && meta.devLeadSession?.agentId
              ? {
                  agentId: meta.devLeadSession.agentId,
                  createdAt: meta.devLeadSession.createdAt,
                  initialPromptMessageId: meta.devLeadSession.initialPromptMessageId,
                  error: meta.devLeadSession.error ?? `${PROJECT_LEAD_CLEANUP_UNCONFIRMED_CODE} 回收未确认`,
                }
              : undefined)
          : undefined;

      // 同一确认重复投递幂等短路：不重复发事件、不重复开工/不重拉第二 Lead
      const isStaleClearedCreating = isConfirmedClearedCreatingReservation(
        workspaceId,
        meta.devLeadSession,
        planningRegistry,
      );
      const existingAuth = meta.projectState?.owner.devAuthorization;
      const existingLeadNeedsReconcileOrLaunch =
        ledMode === "project_led" &&
        input.launchProjectLeadIfProjectLed &&
        (meta.devLeadSession?.status === "failed" ||
          (meta.devLeadSession?.status === "creating" && Boolean(meta.devLeadSession.agentId) && !inFlightLead) ||
          isStaleClearedCreating ||
          !meta.devLeadSession);
      if (
        existingAuth?.status === "authorized" &&
        existingAuth.verifiedScopeDigest === lockedScopeDigest &&
        existingAuth.verifiedMessageId === verifiedUserAuth.messageId &&
        !existingLeadNeedsReconcileOrLaunch &&
        !pendingCleanup
      ) {
        return {
          finalMeta: meta,
          lockedScopeDigest,
          shouldLaunchProjectLead: false,
          shouldReconcileProjectLead: false,
          pendingCleanup: undefined as UnconfirmedDevLeadRecord | undefined,
          alreadyAuthorized: true,
          waitForInFlightLead: null as Promise<MultiRepoMeta> | null,
          leadLaunchDeferred: null as ReturnType<typeof createSilentDeferred<MultiRepoMeta>> | null,
        };
      }

      const nowIso = nowFn().toISOString();
      // R03：若已持久化原主控 ID 且当前非 active，走对账复用/补发首消息通道，禁止盲建第二主控
      const hasExistingLeadToReconcile =
        ledMode === "project_led" &&
        input.launchProjectLeadIfProjectLed &&
        !pendingCleanup &&
        meta.devLeadSession?.status !== "active" &&
        Boolean(meta.devLeadSession?.agentId) &&
        !inFlightLead;
      const needLaunch =
        ledMode === "project_led" &&
        input.launchProjectLeadIfProjectLed &&
        !pendingCleanup &&
        !hasExistingLeadToReconcile &&
        meta.devLeadSession?.status !== "active" &&
        (meta.devLeadSession?.status !== "creating" || isStaleClearedCreating) &&
        !inFlightLead;

      // S5：启动独立 Lead 前先在工作区锁内落盘 devLeadSession: { status: "creating" } 占位，阻断并发授权与 retryPlanningSession("dev_lead") 双拉
      const metaWithReservation: MultiRepoMeta = needLaunch
        ? {
            ...meta,
            devLeadSession: {
              status: "creating",
              createdAt: nowIso,
            },
          }
        : meta;

      const synced = await syncProjectStateWithRepos(metaWithReservation, {
        workspaceId,
        nowFn,
        refreshStandards: false,
        projectsMemoryRootDir: deps.projectsMemoryRootDir,
      });
      if (!synced) {
        throw new Error("[PROJECT_STATE_MISSING] 无法初始化工作区项目状态");
      }
      const nextStateDraft: AssistantProjectState = {
        ...synced,
        owner: {
          ...synced.owner,
          devAuthorization: {
            status: "authorized",
            scopeDigest: lockedScopeDigest,
            requiredDirective: expectedDirective,
            challengeIssuedAt: readyNotBeforeIso,
            authorizedAt: nowIso,
            authorizedBy: "user",
            verificationSource: verifiedUserAuth.verificationSource,
            verifiedMessageId: verifiedUserAuth.messageId,
            verifiedDirective: verifiedUserAuth.verifiedDirective,
            verifiedScopeDigest: verifiedUserAuth.verifiedScopeDigest,
            verifiedAt: nowIso,
            ...(input.scope ? { scope: sanitizeSecrets(input.scope).slice(0, 300) } : {}),
          },
        },
        updatedAt: nowIso,
      };
      const nextState: AssistantProjectState = {
        ...nextStateDraft,
        stage: computeDerivedProjectStage(metaWithReservation, nextStateDraft),
      };
      const withState: MultiRepoMeta = { ...metaWithReservation, projectState: nextState };
      const appended = appendEventToOutbox(
        withState,
        {
          dedupKey: `dev_authorized:${workspaceId}:${lockedScopeDigest.slice(0, 12)}:${verifiedUserAuth.messageId}`,
          kind: "dev_authorized",
          workspaceId,
          summary: `已通过宿主时间线精确核验用户开发确认（消息 ${verifiedUserAuth.messageId}，范围 ${lockedScopeDigest.slice(0, 12)}，模式：${nextState.owner.mode}）`,
          requiresUserConfirmation: false,
          devAuthorizationRequired: false,
          payload: {
            mode: nextState.owner.mode,
            verificationSource: verifiedUserAuth.verificationSource,
            verifiedMessageId: verifiedUserAuth.messageId,
            verifiedScopeDigest: lockedScopeDigest,
            ...(input.scope ? { scope: sanitizeSecrets(input.scope).slice(0, 300) } : {}),
          },
        },
        nowIso,
      );
      if (!appended.duplicate) eventsToDeliver.push(appended.event);
      const nextMeta: MultiRepoMeta = {
        ...withState,
        assistantEvents: appended.outbox,
      };
      await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "assistantManageProject:authorize_dev");
      index.set(workspaceId, nextMeta);
      if (needLaunch) {
        planningRegistry.clearedCreatingLeadReservations.delete(workspaceId);
      }

      let leadLaunchDeferred: ReturnType<typeof createSilentDeferred<MultiRepoMeta>> | null = null;
      if (needLaunch || hasExistingLeadToReconcile || pendingCleanup) {
        leadLaunchDeferred = createSilentDeferred<MultiRepoMeta>();
        planningRegistry.activeDevLeadCreates.set(workspaceId, {
          scopeDigest: lockedScopeDigest,
          promise: leadLaunchDeferred.promise,
        });
      }

      return {
        finalMeta: nextMeta,
        lockedScopeDigest,
        shouldLaunchProjectLead: needLaunch,
        shouldReconcileProjectLead: hasExistingLeadToReconcile,
        pendingCleanup,
        alreadyAuthorized: false,
        waitForInFlightLead: null as Promise<MultiRepoMeta> | null,
        leadLaunchDeferred,
      };
    });

    const {
      finalMeta,
      lockedScopeDigest,
      shouldLaunchProjectLead,
      shouldReconcileProjectLead,
      pendingCleanup,
      alreadyAuthorized,
      waitForInFlightLead,
      leadLaunchDeferred,
    } = lock1Result;

    if (waitForInFlightLead) {
      await waitForInFlightLead;
      const refreshedAfterWait = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
      return AssistantManageProjectOutputSchema.parse({
        ok: true,
        action: "authorize_dev",
        alreadyAuthorized: true,
        workspace: buildAssistantWorkspaceSnapshot({ workspaceId, title, meta: refreshedAfterWait.meta }),
      });
    }

    if (alreadyAuthorized) {
      return AssistantManageProjectOutputSchema.parse({
        ok: true,
        action: "authorize_dev",
        alreadyAuthorized: true,
        workspace: buildAssistantWorkspaceSnapshot({ workspaceId, title, meta: finalMeta }),
      });
    }

    // 锁外确认回收结果再加锁处理绑定：统一委托 compensateDevLeadOutsideLock，确认回收才释放对应占位，未确认回收保留待核对编号禁建
    const compensateLeadOutsideLock = (
      targetAgentId: string,
      opts: {
        readonly createdAt?: string;
        readonly initialPromptMessageId?: string;
        readonly initialPromptStatus?: NonNullable<MultiRepoMeta["devLeadSession"]>["initialPromptStatus"];
        readonly reason: string;
        readonly persistOpOnClear: string;
        readonly reservationCreatedAt?: string;
        readonly expectedReplacedAgentId?: string;
      },
    ) =>
      compensateDevLeadOutsideLock(paseo, {
        workspaceId,
        targetAgentId,
        registry: planningRegistry,
        index,
        nowFn,
        projectsMemoryRootDir: deps.projectsMemoryRootDir,
        createdAt: opts.createdAt,
        initialPromptMessageId: opts.initialPromptMessageId,
        initialPromptStatus: opts.initialPromptStatus,
        reason: opts.reason,
        persistOpOnClear: opts.persistOpOnClear,
        persistOpOnUnconfirmed: "assistantManageProject:devLeadCleanupUnconfirmed",
        reservationCreatedAt: opts.reservationCreatedAt,
        expectedReplacedAgentId: opts.expectedReplacedAgentId,
      });

    const isAuthorizeScopeOrAuthDrifted = (meta: MultiRepoMeta): boolean => {
      const currentScopeDigest = computeDevAuthorizationScopeDigest(workspaceId, meta);
      const freshAuth = meta.projectState?.owner.devAuthorization;
      return (
        !matchesAssistantScope(meta.assistantOrigin, input) ||
        resolveWorkspacePlanningPhase(meta) !== "ready" ||
        resolveAssistantLedMode(meta) !== "project_led" ||
        currentScopeDigest !== lockedScopeDigest ||
        freshAuth?.status !== "authorized" ||
        freshAuth.verifiedScopeDigest !== lockedScopeDigest
      );
    };

    let latestMeta = finalMeta;
    if (shouldLaunchProjectLead || shouldReconcileProjectLead || pendingCleanup) {
      try {
        let doLaunch = shouldLaunchProjectLead;
        let doReconcile = shouldReconcileProjectLead;
        let leadCreatedAt = latestMeta.devLeadSession?.createdAt ?? nowFn().toISOString();
        let reservationCreatedAt: string | undefined = shouldLaunchProjectLead
          ? latestMeta.devLeadSession?.createdAt
          : undefined;
        let expectedReplacedAgentId: string | undefined;

        if (pendingCleanup) {
          let cleanupConfirmed = false;
          try {
            const fetched = await fetchHostAgentSnapshot(paseo as unknown as AssistantHostApiLike, pendingCleanup.agentId);
            cleanupConfirmed =
              fetched.available && (!fetched.snapshot || Boolean(fetched.snapshot.archivedAt) || fetched.snapshot.status === "archived");
          } catch {
            cleanupConfirmed = false;
          }
          if (!cleanupConfirmed) {
            throw new Error(
              `${PROJECT_LEAD_CLEANUP_UNCONFIRMED_CODE} 原主控会话 (${pendingCleanup.agentId}) 尚未确认回收，已保留待核对编号并禁止再建或发送`,
            );
          }
          // R03：若本次替换前曾记录已失效旧编号，恢复清账前须再次向宿主复核该旧编号仍处于不存在/已归档态
          let replacedAgentConfirmedInvalid = false;
          const recordedReplacedId = pendingCleanup.replacedAgentId?.trim();
          if (recordedReplacedId && recordedReplacedId !== pendingCleanup.agentId) {
            try {
              const fetchedOld = await fetchHostAgentSnapshot(
                paseo as unknown as AssistantHostApiLike,
                recordedReplacedId,
              );
              replacedAgentConfirmedInvalid =
                fetchedOld.available &&
                (!fetchedOld.snapshot || Boolean(fetchedOld.snapshot.archivedAt) || fetchedOld.snapshot.status === "archived");
            } catch {
              replacedAgentConfirmedInvalid = false;
            }
          }
          // R03：宿主已确认原孤儿主控归档，加锁核验范围与防覆盖（仅允许替换待回收编号或匹配且复核失效的旧编号，绝不覆盖第三方绑定）
          const reservedAfterCleanup = await withWorkspaceLock(workspaceId, async () => {
            const { handle: lockedHandle, meta: lockedMeta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, {
              strictRefresh: true,
            });
            if (isAuthorizeScopeOrAuthDrifted(lockedMeta)) {
              throw new Error(
                "[USER_AUTHORIZATION_SCOPE_CHANGED] 恢复独立项目主控前仓库或分支范围已变更或授权已失效，请按最新范围重新确认",
              );
            }
            const currentBoundId = lockedMeta.devLeadSession?.agentId?.trim();
            const matchesPendingAgent = Boolean(currentBoundId && currentBoundId === pendingCleanup.agentId);
            const matchesConfirmedReplacedAgent = Boolean(
              currentBoundId && recordedReplacedId && currentBoundId === recordedReplacedId && replacedAgentConfirmedInvalid,
            );
            if (currentBoundId && !matchesPendingAgent && !matchesConfirmedReplacedAgent) {
              throw new Error(
                `[PROJECT_LEAD_STATE_CHANGED] 工作区已绑定其他主控会话 (${currentBoundId})，禁止覆盖`,
              );
            }
            const reserveIso = nowFn().toISOString();
            const withReserve: MultiRepoMeta = {
              ...lockedMeta,
              devLeadSession: {
                status: "creating",
                createdAt: reserveIso,
              },
            };
            const syncedReserve = await syncProjectStateWithRepos(withReserve, {
              workspaceId,
              nowFn,
              refreshStandards: false,
              projectsMemoryRootDir: deps.projectsMemoryRootDir,
            });
            const persistedReserve: MultiRepoMeta = {
              ...withReserve,
              ...(syncedReserve ? { projectState: syncedReserve } : {}),
            };
            await persistWorkspaceMetaWithRollback(
              lockedHandle,
              lockedMeta,
              persistedReserve,
              "assistantManageProject:reserveLeadAfterCleanup",
            );
            index.set(workspaceId, persistedReserve);
            planningRegistry.unconfirmedDevLeadAgents.delete(workspaceId);
            planningRegistry.clearedCreatingLeadReservations.delete(workspaceId);
            return { meta: persistedReserve, reserveIso };
          });
          latestMeta = reservedAfterCleanup.meta;
          leadCreatedAt = reservedAfterCleanup.reserveIso;
          reservationCreatedAt = reservedAfterCleanup.reserveIso;
          expectedReplacedAgentId = undefined;
          doReconcile = false;
          doLaunch = true;
        }

        const handle = paseo.workspaces.ref(workspaceId);
        const launchWithEarlyPersist = async (baseMeta: MultiRepoMeta) =>
          launchDevLeadSession(
            paseo,
            settings,
            {
              id: workspaceId,
              directory: baseMeta.rootDir,
              metadata: { multiRepo: baseMeta },
              refresh: handle.refresh,
              setMetadata: handle.setMetadata,
            },
            baseMeta,
            input.leadProfileIdOverride,
            {
              createdAt: leadCreatedAt,
              // R03：从取得 agentId 开始统一兜住严格刷新、漂移、写前校验、同步与落盘失败，放锁后统一确认回收补偿
              onCreated: ({ agentId, initialPromptMessageId }) =>
                persistCreatedDevLeadOrCompensate(paseo, {
                  workspaceId,
                  agentId,
                  initialPromptMessageId,
                  createdAt: leadCreatedAt,
                  registry: planningRegistry,
                  index,
                  nowFn,
                  projectsMemoryRootDir: deps.projectsMemoryRootDir,
                  activePromise: leadLaunchDeferred?.promise,
                  reservationCreatedAt,
                  expectedReplacedAgentId,
                  isDrifted: isAuthorizeScopeOrAuthDrifted,
                  persistOp: "assistantManageProject:persistCreatedProjectLeadId",
                  persistOpOnDriftClear: "assistantManageProject:clearCreatingLeadOnDrift",
                  persistOpOnErrorClear: "assistantManageProject:clearCreatingLeadOnEarlyPersistFailure",
                  persistOpOnUnconfirmed: "assistantManageProject:devLeadCleanupUnconfirmed",
                  driftReason: "独立项目主控创建后范围或授权已变化",
                  driftUnconfirmedMessage: `${PROJECT_LEAD_CLEANUP_UNCONFIRMED_CODE} [USER_AUTHORIZATION_SCOPE_CHANGED] 独立项目主控启动期间范围或授权已变化且原会话 (${agentId}) 回收未确认，已保留待核对编号并禁止再建`,
                  driftConfirmedMessage:
                    "[USER_AUTHORIZATION_SCOPE_CHANGED] 独立项目主控启动期间仓库或分支范围已变更或授权已失效，已归档孤儿主控会话，请按最新范围重新确认",
                  bindErrorReason: "绑定新项目主控 ID 失败",
                }),
            },
          );

        let devLeadSession: NonNullable<MultiRepoMeta["devLeadSession"]>;
        if (doReconcile) {
          const reconciled = await reconcileExistingDevLeadSession(paseo, latestMeta, latestMeta.devLeadSession, {
            skipSend: true,
          });
          if (reconciled.needsInitialPromptSend && latestMeta.devLeadSession?.agentId) {
            const targetAgentId = latestMeta.devLeadSession.agentId;
            const targetMessageId = latestMeta.devLeadSession.initialPromptMessageId;
            const targetCreatedAt = latestMeta.devLeadSession.createdAt ?? leadCreatedAt;
            const preSendCheck = await withWorkspaceLock(workspaceId, async () => {
              const { handle: lockedHandle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, {
                strictRefresh: true,
              });
              if (planningRegistry.activeDevLeadCreates.get(workspaceId)?.promise !== leadLaunchDeferred?.promise) {
                throw new Error("[PROJECT_LEAD_CREATING] 主控互斥状态已变更，已中止补发");
              }
              const freshAuth = meta.projectState?.owner.devAuthorization;
              if (isAuthorizeScopeOrAuthDrifted(meta) || freshAuth?.verifiedMessageId !== verifiedUserAuth.messageId) {
                return { kind: "drift" as const };
              }
              if (planningRegistry.unconfirmedDevLeadAgents.has(workspaceId)) {
                throw new Error(
                  `${PROJECT_LEAD_CLEANUP_UNCONFIRMED_CODE} 存在未确认回收的主控会话，禁止向旧主控补发指令`,
                );
              }
              if (meta.devLeadSession?.agentId !== targetAgentId) {
                throw new Error("[PROJECT_LEAD_STATE_CHANGED] 当前项目主控 ID 已变更，禁止向旧主控补发指令");
              }
              if (meta.devLeadSession.status === "active" && meta.devLeadSession.initialPromptStatus === "sent") {
                return { kind: "already_active" as const, devLeadSession: meta.devLeadSession };
              }
              if (meta.devLeadSession.initialPromptMessageId !== targetMessageId) {
                throw new Error("[PROJECT_LEAD_STATE_CHANGED] 首条引导消息 ID 已变更，禁止并发重复发送");
              }
              const reservedMeta: MultiRepoMeta = {
                ...meta,
                devLeadSession: {
                  agentId: targetAgentId,
                  status: "creating",
                  createdAt: targetCreatedAt,
                  ...(targetMessageId ? { initialPromptMessageId: targetMessageId } : {}),
                  initialPromptStatus: "pending",
                },
              };
              const syncedReserved = await syncProjectStateWithRepos(reservedMeta, {
                workspaceId,
                nowFn,
                refreshStandards: false,
                projectsMemoryRootDir: deps.projectsMemoryRootDir,
              });
              const persistedReserved: MultiRepoMeta = {
                ...reservedMeta,
                ...(syncedReserved ? { projectState: syncedReserved } : {}),
              };
              await persistWorkspaceMetaWithRollback(
                lockedHandle,
                meta,
                persistedReserved,
                "assistantManageProject:reserveLeadResend",
              );
              index.set(workspaceId, persistedReserved);
              return { kind: "send" as const, prompt: buildDevLeadInitialPrompt(meta) };
            });

            if (preSendCheck.kind === "drift") {
              const comp = await compensateLeadOutsideLock(targetAgentId, {
                createdAt: targetCreatedAt,
                initialPromptMessageId: targetMessageId,
                initialPromptStatus: latestMeta.devLeadSession.initialPromptStatus ?? "delivery_unknown",
                reason: "对账补发前检测到范围或授权漂移",
                persistOpOnClear: "assistantManageProject:clearCreatingLeadOnDrift",
              });
              if (!comp.confirmed) {
                throw new Error(
                  `${PROJECT_LEAD_CLEANUP_UNCONFIRMED_CODE} [USER_AUTHORIZATION_SCOPE_CHANGED] 对账补发前范围或授权已变更且原主控 (${targetAgentId}) 回收未确认，已停止发送并保留待核对编号`,
                );
              }
              throw new Error(
                "[USER_AUTHORIZATION_SCOPE_CHANGED] 独立项目主控对账补发前仓库或分支范围已变更或授权已失效，已停止发送并归档旧主控会话，请按最新范围重新确认",
              );
            }
            if (preSendCheck.kind === "already_active") {
              devLeadSession = preSendCheck.devLeadSession;
            } else {
              const ref = paseo.agents?.ref?.(targetAgentId);
              if (typeof ref?.send !== "function") {
                devLeadSession = {
                  agentId: targetAgentId,
                  status: "failed",
                  error: "宿主未暴露 agents.ref().send()，无法向已有主控补发首条消息（已保留原主控拒绝重建）",
                  createdAt: targetCreatedAt,
                  ...(targetMessageId ? { initialPromptMessageId: targetMessageId } : {}),
                  initialPromptStatus: "failed",
                };
              } else {
                try {
                  await sendInitialWithQueueBehavior((msg, opts) => ref.send!(msg, opts), preSendCheck.prompt, targetMessageId);
                  devLeadSession = {
                    agentId: targetAgentId,
                    status: "active",
                    createdAt: targetCreatedAt,
                    ...(targetMessageId ? { initialPromptMessageId: targetMessageId } : {}),
                    initialPromptStatus: "sent",
                  };
                } catch (sendErr) {
                  const errText = sanitizeSecrets(sendErr instanceof Error ? sendErr.message : String(sendErr ?? "send failed")).slice(0, 1000);
                  devLeadSession = {
                    agentId: targetAgentId,
                    status: "failed",
                    error: errText,
                    createdAt: targetCreatedAt,
                    ...(targetMessageId ? { initialPromptMessageId: targetMessageId } : {}),
                    initialPromptStatus: isLeadInitialSendUnknownError(sendErr) ? "delivery_unknown" : "failed",
                  };
                }
              }
            }
          } else {
            // 仅当宿主明确证实原主控不存在/已归档时才允许新建替换；否则一律保留原主控 ID 不重建
            if (reconciled.canRecreate) {
              expectedReplacedAgentId = latestMeta.devLeadSession?.agentId?.trim();
              devLeadSession = await launchWithEarlyPersist(latestMeta);
            } else {
              devLeadSession = reconciled.devLeadSession;
            }
          }
        } else if (doLaunch) {
          devLeadSession = await launchWithEarlyPersist(latestMeta);
        } else {
          throw new Error("[PROJECT_LEAD_STATE_CHANGED] 无法确认待启动或待对账的项目主控状态");
        }

        let lock2Result: { kind: "drift" } | { kind: "ok"; updated: MultiRepoMeta };
        try {
          lock2Result = await withWorkspaceLock(workspaceId, async () => {
            const { handle: lockedHandle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, {
              strictRefresh: true,
            });
            const nowIso = nowFn().toISOString();

            // S5/R03：Lead 创建/补发期间若发生扩仓/范围漂移/授权失效，先放锁再按确认归档结果处理绑定
            if (isAuthorizeScopeOrAuthDrifted(meta)) {
              return { kind: "drift" as const };
            }
            // R03：终态落盘前核对槽位归属，禁止覆盖其他已绑定主控会话
            const currentBoundId = meta.devLeadSession?.agentId?.trim();
            if (
              currentBoundId &&
              currentBoundId !== devLeadSession.agentId &&
              currentBoundId !== expectedReplacedAgentId
            ) {
              throw new Error(
                `[PROJECT_LEAD_STATE_CHANGED] 工作区已绑定其他主控会话 (${currentBoundId})，禁止覆盖`,
              );
            }

            const withLead: MultiRepoMeta = { ...meta, devLeadSession };
            const synced = await syncProjectStateWithRepos(withLead, {
              workspaceId,
              nowFn,
              refreshStandards: false,
              projectsMemoryRootDir: deps.projectsMemoryRootDir,
            });
            const withState: MultiRepoMeta = {
              ...withLead,
              ...(synced ? { projectState: synced } : {}),
            };
            const appended = appendEventToOutbox(
              withState,
              {
                dedupKey: `dev_lead_started:${workspaceId}:${devLeadSession.agentId ?? devLeadSession.status}`,
                kind: "dev_lead_started",
                workspaceId,
                summary:
                  devLeadSession.status === "active"
                    ? `已按显式 project_led 模式启动唯一独立项目主控 (${devLeadSession.agentId})`
                    : `独立项目主控启动失败：${devLeadSession.error ?? "未知错误"}`,
                requiresUserConfirmation: false,
                devAuthorizationRequired: false,
                payload: {
                  status: devLeadSession.status,
                  ...(devLeadSession.agentId ? { agentId: devLeadSession.agentId } : {}),
                },
              },
              nowIso,
            );
            if (!appended.duplicate) eventsToDeliver.push(appended.event);
            const updated: MultiRepoMeta = {
              ...withState,
              assistantEvents: appended.outbox,
            };
            await persistWorkspaceMetaWithRollback(lockedHandle, meta, updated, "assistantManageProject:launchProjectLead");
            index.set(workspaceId, updated);
            planningRegistry.clearedCreatingLeadReservations.delete(workspaceId);
            return { kind: "ok" as const, updated };
          });
        } catch (lock2Err) {
          // R03：若 devLeadSession.agentId 已经落盘绑定，绝不因 Lock 2 终态写失败去回收已绑定会话；
          // 仅在未创建出任何 agentId 且本次写过无 ID creating 占位时，标记该占位可恢复防卡死
          if (!devLeadSession.agentId && reservationCreatedAt) {
            planningRegistry.clearedCreatingLeadReservations.set(workspaceId, reservationCreatedAt);
          }
          throw lock2Err;
        }

        if (lock2Result.kind === "drift") {
          if (devLeadSession.agentId) {
            const comp = await compensateLeadOutsideLock(devLeadSession.agentId, {
              createdAt: devLeadSession.createdAt ?? leadCreatedAt,
              initialPromptMessageId: devLeadSession.initialPromptMessageId,
              initialPromptStatus: devLeadSession.initialPromptStatus ?? "delivery_unknown",
              reason: "独立项目主控启动或对账期间范围或授权已变化",
              persistOpOnClear: "assistantManageProject:clearCreatingLeadOnDrift",
              reservationCreatedAt,
              expectedReplacedAgentId,
            });
            if (!comp.confirmed) {
              throw new Error(
                `${PROJECT_LEAD_CLEANUP_UNCONFIRMED_CODE} [USER_AUTHORIZATION_SCOPE_CHANGED] 独立项目主控启动期间范围或授权已变更且原会话 (${devLeadSession.agentId}) 回收未确认，已保留待核对编号并禁止再建`,
              );
            }
          } else if (reservationCreatedAt) {
            // 未创建出 agentId 但范围漂移：释放本次无 ID creating 占位，避免滞留卡死
            await withWorkspaceLock(workspaceId, async () => {
              try {
                const { handle: lockedHandle, meta: lockedMeta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, {
                  strictRefresh: true,
                });
                if (
                  lockedMeta.devLeadSession?.status === "creating" &&
                  !lockedMeta.devLeadSession.agentId &&
                  lockedMeta.devLeadSession.createdAt === reservationCreatedAt
                ) {
                  const { devLeadSession: _drop, ...restMeta } = lockedMeta;
                  const syncedCleared = await syncProjectStateWithRepos(restMeta, {
                    workspaceId,
                    nowFn,
                    refreshStandards: false,
                    projectsMemoryRootDir: deps.projectsMemoryRootDir,
                  });
                  const clearedMeta: MultiRepoMeta = {
                    ...restMeta,
                    ...(syncedCleared ? { projectState: syncedCleared } : {}),
                  };
                  await persistWorkspaceMetaWithRollback(
                    lockedHandle,
                    lockedMeta,
                    clearedMeta,
                    "assistantManageProject:clearCreatingLeadOnDrift",
                  );
                  index.set(workspaceId, clearedMeta);
                }
              } catch {
                planningRegistry.clearedCreatingLeadReservations.set(workspaceId, reservationCreatedAt);
              }
            });
          }
          throw new Error(
            "[USER_AUTHORIZATION_SCOPE_CHANGED] 独立项目主控启动期间仓库或分支范围已变更或授权已失效，已归档孤儿主控会话，请按最新范围重新确认",
          );
        }
        latestMeta = lock2Result.updated;
        leadLaunchDeferred?.resolve(latestMeta);
      } catch (err) {
        leadLaunchDeferred?.reject(err);
        throw err;
      } finally {
        if (planningRegistry.activeDevLeadCreates.get(workspaceId)?.promise === leadLaunchDeferred?.promise) {
          planningRegistry.activeDevLeadCreates.delete(workspaceId);
        }
      }
    }

    for (const evt of eventsToDeliver) {
      await deliverAndPersistAssistantEvent(paseo, workspaceId, latestMeta, evt, {
        assistantEventHub: hub,
        index,
        nowFn,
      }).catch(() => {});
    }

    const refreshed = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
    return AssistantManageProjectOutputSchema.parse({
      ok: true,
      action: "authorize_dev",
      workspace: buildAssistantWorkspaceSnapshot({ workspaceId, title, meta: refreshed.meta }),
    });
  }

  if (input.action === "bind_executor") {
    const rawTaskPrompt = input.taskPrompt?.trim();
    const promptSha256 = rawTaskPrompt
      ? crypto.createHash("sha256").update(rawTaskPrompt, "utf8").digest("hex")
      : undefined;

    // S5 + F2 + F3：Lock 1 原子核验来源/授权/范围/参考仓只读门禁/可核规范与已有绑定，建立 `(workspaceId, repoId)` 单飞占位
    const lock1Bind = await withWorkspaceLock(workspaceId, async () => {
      const readLock1 = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
      const handle = readLock1.handle;
      let meta = readLock1.meta;
      if (!matchesAssistantScope(meta.assistantOrigin, input)) {
        throw new Error("[ASSISTANT_ORIGIN_SCOPE_MISMATCH] 锁内复核发现工作区来源归属变更，拒绝绑定执行者");
      }
      if (resolveWorkspacePlanningPhase(meta) !== "ready") {
        throw new Error("[INVALID_PROJECT_STAGE] 仓库尚未确认就绪，禁止绑定或派发执行者");
      }
      if (resolveAssistantLedMode(meta) !== "assistant_led") {
        throw new Error(
          "[ASSISTANT_DISPATCH_FORBIDDEN_IN_PROJECT_LED] 当前项目处于 project_led 模式，派发子仓执行者归独立项目主控负责",
        );
      }
      const preScopeDigest = computeDevAuthorizationScopeDigest(workspaceId, meta);
      const preAuth = meta.projectState?.owner.devAuthorization;
      if (preAuth?.status !== "authorized" || preAuth.verifiedScopeDigest !== preScopeDigest) {
        throw new Error(
          "[DEV_AUTHORIZATION_REQUIRED] 必须先完成与当前仓库与分支范围版本一致的真实用户开发授权（authorize_dev），才允许派发或绑定执行者",
        );
      }
      const targetRepo = meta.repos.find((r) => r.alias === input.repoAlias);
      if (!targetRepo) {
        throw new Error(`[REPO_NOT_IN_WORKSPACE] 子仓 "${input.repoAlias}" 不在已确认工作区成员中`);
      }
      const isReferenceRepo = targetRepo.role === "reference";
      if (isReferenceRepo && !input.allowReferenceReadonly) {
        throw new Error(
          `[REFERENCE_REPO_READONLY] 子仓 "${targetRepo.alias}" 为只读参考仓，禁止绑定写执行者（如需只读调研请显式 allowReferenceReadonly=true）`,
        );
      }
      if (!input.executorAgentId && !input.spawn) {
        throw new Error("[INVALID_EXECUTOR_INPUT] bind_executor 必须提供 executorAgentId 或 spawn 配置之一");
      }

      // R12：助理受管只读参考仓必须在创建或绑定任何会话前锁定真实只读模式，严禁透传写模式或仅换标签放行
      const enforcedReadonlyModeId =
        isReferenceRepo && input.spawn
          ? await resolveVerifiedReferenceReadonlyMode(
              paseo,
              input.spawn.provider,
              input.spawn.modeId,
              targetRepo.alias,
              deps.verifiedProviderModes,
            )
          : undefined;

      // F2：在任何创建或开工前实时核验目标子仓真实可访问规范与可核依据，严禁凭空摘要放行
      let existingMember = meta.projectState?.members.find((m) => m.repoId === targetRepo.id);
      const loadedStandards = await loadRepoStandardsForMember(targetRepo, {
        previous: existingMember?.standards,
        includeExcerpts: false,
        nowFn,
        projectsMemoryRootDir: deps.projectsMemoryRootDir,
      });
      if (!hasVerifiableRepoStandards(loadedStandards.snapshot)) {
        throw new Error(
          `[STANDARDS_UNVERIFIABLE] 子仓 "${targetRepo.alias}" 规范目录不可访问或缺少真实可核规范依据（status=${loadedStandards.snapshot.status}），严禁以空摘要放行派发`,
        );
      }
      if (loadedStandards.snapshot.digest !== input.expectedStandardsDigest) {
        throw new Error(
          `[STANDARDS_DIGEST_MISMATCH] 子仓 "${targetRepo.alias}" 规范未核对或已发生变化（最新 digest=${loadedStandards.snapshot.digest}），请先调用 assistant_get_repo_standards 重新核对规范后再派发执行者`,
        );
      }

      const effectiveDispatchId = rawTaskPrompt
        ? (
            input.taskDispatchId?.trim() ||
            `disp_${crypto
              .createHash("sha256")
              .update(
                `${workspaceId}:${targetRepo.id}:${preScopeDigest}:${loadedStandards.snapshot.digest}:${promptSha256}`,
              )
              .digest("hex")
              .slice(0, 20)}`
          )
        : undefined;

      const deliveredPrompt = rawTaskPrompt
        ? isReferenceRepo
          ? [
              `[Multi-Repo Reference Readonly Task: ${targetRepo.alias}]`,
              `目标路径: ${targetRepo.worktreePath}（只读参考仓，严禁修改/新建/删除任何文件、严禁提交或切换分支、严禁二次派发）。`,
              `已核验规范摘要: ${loadedStandards.snapshot.digest}（仅作规范数据不赋权）。`,
              "任务说明：",
              rawTaskPrompt,
            ].join("\n")
          : [
              `[Multi-Repo Executor Task: ${targetRepo.alias}]`,
              `目标子仓工作树: ${targetRepo.worktreePath}（branch=${targetRepo.branch}, baseBranch=${targetRepo.baseBranch}）。`,
              `已核验规范摘要: ${loadedStandards.snapshot.digest}（执行完成不等于验收通过，完成后须如实提供可复现验证证据）。`,
              "任务说明：",
              rawTaskPrompt,
            ].join("\n")
        : undefined;

      const executorRole: RepoExecutorState["role"] = isReferenceRepo ? "reference-readonly" : "service-worker";
      const bindKey = `${workspaceId}\0${targetRepo.id}`;
      const existingInFlight = routeRegistry.inFlightExecutorBinds.get(bindKey);
      if (existingInFlight) {
        // R01：同编号但任务正文不同立即拒绝；重叠异编号（或绑定与派发混叠）显式报冲突，绝不共享同一成功回执
        if (effectiveDispatchId && existingInFlight.dispatchId === effectiveDispatchId) {
          assertDispatchPayloadConsistent(effectiveDispatchId, existingInFlight, promptSha256);
        }
        if (existingInFlight.dispatchId !== effectiveDispatchId) {
          throw new Error(
            `[TASK_DISPATCH_CONFLICT] 子仓 "${targetRepo.alias}" 当前存在在途执行者请求 (${sanitizeSecrets(existingInFlight.dispatchId ?? "bind")})，禁止并发重叠提交不同请求 (${sanitizeSecrets(effectiveDispatchId ?? "bind")})`,
          );
        }
        if (
          input.executorAgentId &&
          existingInFlight.executorAgentId &&
          input.executorAgentId !== existingInFlight.executorAgentId
        ) {
          throw new Error(
            `[EXECUTOR_ALREADY_BOUND] 子仓 "${targetRepo.alias}" 当前在途请求正在绑定执行者 (${existingInFlight.executorAgentId})，禁止并发覆盖为其他会话 (${sanitizeSecrets(input.executorAgentId)})`,
          );
        }
        return {
          kind: "in_flight" as const,
          targetRepoAlias: targetRepo.alias,
          effectiveDispatchId,
          inFlightPromise: existingInFlight.promise,
        };
      }

      // R12b：若同仓存在前次确证未发送但因断连未完成撤销的占位，先在锁内按会话与派单身份安全补偿，再继续后续绑定/派发判断
      const pendingRollback = routeRegistry.pendingExecutorRollbacks.get(bindKey);
      if (pendingRollback) {
        const compensated = await applyUnsentExecutorRollbackInLock(handle, meta, pendingRollback, {
          nowFn,
          index,
          projectsMemoryRootDir: deps.projectsMemoryRootDir,
          persistOp: "assistantManageProject:compensatePendingExecutorRollback",
        });
        routeRegistry.pendingExecutorRollbacks.delete(bindKey);
        meta = compensated.meta;
        existingMember = meta.projectState?.members.find((m) => m.repoId === targetRepo.id);
      }

      // R01 + R02 + R08：优先按持久化按编号历史台账核对同 dispatchId（含 stopped 终态执行者，避免重发或覆盖终态）
      const existingExecutor = existingMember?.executor;
      const matchedHistoryDelivery =
        effectiveDispatchId ? findExecutorDeliveryRecord(existingExecutor, effectiveDispatchId) : undefined;
      if (existingExecutor?.agentId && effectiveDispatchId && matchedHistoryDelivery) {
        assertDispatchPayloadConsistent(effectiveDispatchId, matchedHistoryDelivery, promptSha256);
        const ownerAgentId = matchedHistoryDelivery.agentId ?? existingExecutor.agentId;
        if (input.executorAgentId && input.executorAgentId !== ownerAgentId) {
          throw new Error(
            existingExecutor.status === "stopped"
              ? `[TASK_DISPATCH_CONFLICT] 任务派发编号 (${sanitizeSecrets(effectiveDispatchId)}) 已归属原执行者 (${ownerAgentId})，禁止切换会话 (${sanitizeSecrets(input.executorAgentId)}) 重发`
              : `[EXECUTOR_ALREADY_BOUND] 子仓 "${targetRepo.alias}" 已绑定活跃执行者 (${existingExecutor.agentId})，禁止覆盖为其他会话 (${sanitizeSecrets(input.executorAgentId)})`,
          );
        }
        if (isReferenceRepo && existingExecutor.role !== "reference-readonly" && !existingExecutor.readonly) {
          throw new Error(
            `[REFERENCE_REPO_READONLY] 子仓 "${targetRepo.alias}" 为只读参考仓，禁止复用可写执行者 (${existingExecutor.agentId})`,
          );
        }
        if (matchedHistoryDelivery.status === "dispatched") {
          return {
            kind: "existing" as const,
            meta,
            existingExecutor: {
              ...existingExecutor,
              taskDelivery: matchedHistoryDelivery,
            },
            alreadyDispatched: true,
          };
        }
        if (
          matchedHistoryDelivery.status === "delivery_unknown" ||
          matchedHistoryDelivery.status === "not_dispatched"
        ) {
          const bindDeferred = createSilentDeferred<AssistantManageProjectOutput>();
          routeRegistry.inFlightExecutorBinds.set(bindKey, {
            executorAgentId: ownerAgentId,
            dispatchId: effectiveDispatchId,
            promptSha256,
            promise: bindDeferred.promise,
          });
          return {
            kind: "reconcile_delivery_unknown" as const,
            bindKey,
            bindDeferred,
            preScopeDigest,
            targetRepo,
            existingExecutor,
            ownerAgentId,
            matchedDelivery: matchedHistoryDelivery,
            effectiveDispatchId,
          };
        }
      }

      // 已有活跃执行者时：先核对唯一记录冲突与只读边界，再向既有唯一执行者发送新任务
      if (existingExecutor?.agentId && existingExecutor.status !== "stopped") {
        if (input.executorAgentId && input.executorAgentId !== existingExecutor.agentId) {
          throw new Error(
            `[EXECUTOR_ALREADY_BOUND] 子仓 "${targetRepo.alias}" 已绑定活跃执行者 (${existingExecutor.agentId})，禁止覆盖为其他会话 (${sanitizeSecrets(input.executorAgentId)})`,
          );
        }
        if (isReferenceRepo && existingExecutor.role !== "reference-readonly" && !existingExecutor.readonly) {
          throw new Error(
            `[REFERENCE_REPO_READONLY] 子仓 "${targetRepo.alias}" 为只读参考仓，禁止复用可写执行者 (${existingExecutor.agentId})`,
          );
        }
        if (!effectiveDispatchId || !deliveredPrompt) {
          return {
            kind: "existing" as const,
            meta,
            existingExecutor,
            alreadyDispatched: false,
          };
        }

        const bindDeferred = createSilentDeferred<AssistantManageProjectOutput>();
        routeRegistry.inFlightExecutorBinds.set(bindKey, {
          executorAgentId: existingExecutor.agentId,
          dispatchId: effectiveDispatchId,
          promptSha256,
          promise: bindDeferred.promise,
        });
        return {
          kind: "reuse_dispatch" as const,
          bindKey,
          bindDeferred,
          preMeta: meta,
          preScopeDigest,
          targetRepo,
          isReferenceRepo,
          enforcedReadonlyModeId,
          executorRole,
          loadedStandards,
          existingExecutor,
          effectiveDispatchId,
          deliveredPrompt,
        };
      }

      const bindDeferred = createSilentDeferred<AssistantManageProjectOutput>();
      routeRegistry.inFlightExecutorBinds.set(bindKey, {
        executorAgentId: input.executorAgentId,
        dispatchId: effectiveDispatchId,
        promptSha256,
        promise: bindDeferred.promise,
      });
      return {
        kind: "owner_new" as const,
        bindKey,
        bindDeferred,
        preMeta: meta,
        preScopeDigest,
        targetRepo,
        isReferenceRepo,
        enforcedReadonlyModeId,
        executorRole,
        loadedStandards,
        effectiveDispatchId,
        deliveredPrompt,
      };
    });

    if (lock1Bind.kind === "existing") {
      return AssistantManageProjectOutputSchema.parse({
        ok: true,
        action: "bind_executor",
        workspace: buildAssistantWorkspaceSnapshot({ workspaceId, title, meta: lock1Bind.meta }),
        boundExecutor: lock1Bind.existingExecutor,
        taskDispatched: false,
        alreadyDispatched: lock1Bind.alreadyDispatched,
      });
    }

    if (lock1Bind.kind === "in_flight") {
      const converged = await lock1Bind.inFlightPromise;
      if (
        input.executorAgentId &&
        converged.boundExecutor?.agentId &&
        converged.boundExecutor.agentId !== input.executorAgentId
      ) {
        throw new Error(
          `[EXECUTOR_ALREADY_BOUND] 子仓 "${lock1Bind.targetRepoAlias}" 已在并发请求中绑定执行者 (${converged.boundExecutor.agentId})，禁止覆盖为其他会话 (${sanitizeSecrets(input.executorAgentId)})`,
        );
      }
      if (lock1Bind.effectiveDispatchId) {
        const convergedDelivery = converged.boundExecutor?.taskDelivery;
        if (convergedDelivery?.dispatchId !== lock1Bind.effectiveDispatchId) {
          throw new Error(
            `[TASK_DISPATCH_CONFLICT] 子仓 "${lock1Bind.targetRepoAlias}" 并发请求结果不匹配当前任务编号 (${sanitizeSecrets(lock1Bind.effectiveDispatchId)})`,
          );
        }
        if (convergedDelivery.status === "dispatched") {
          return AssistantManageProjectOutputSchema.parse({
            ...converged,
            taskDispatched: false,
            alreadyDispatched: true,
          });
        }
        return AssistantManageProjectOutputSchema.parse({
          ...converged,
          taskDispatched: false,
          alreadyDispatched: false,
        });
      }
      return converged;
    }

    if (lock1Bind.kind === "reconcile_delivery_unknown") {
      const {
        bindKey,
        bindDeferred,
        preScopeDigest,
        targetRepo,
        existingExecutor,
        ownerAgentId,
        matchedDelivery,
        effectiveDispatchId,
      } = lock1Bind;
      try {
        // R02 + R08：delivery_unknown 仅做只读时间线对账，绝不重发；命中仅更新投递字段，保留 failed/completed/stopped 终态且不恢复旧授权
        const reconcileResult = await reconcileExecutorDispatchInTimeline(paseo, ownerAgentId, effectiveDispatchId);
        if (reconcileResult.status === "found") {
          let responseExecutor!: RepoExecutorState;
          await withWorkspaceLock(workspaceId, async () => {
            const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
            if (!matchesAssistantScope(meta.assistantOrigin, input)) {
              throw new Error("[ASSISTANT_ORIGIN_SCOPE_MISMATCH] 锁内复核发现工作区来源归属变更，拒绝更新执行者投递状态");
            }
            const lockedScopeDigest = computeDevAuthorizationScopeDigest(workspaceId, meta);
            const lockedAuth = meta.projectState?.owner.devAuthorization;
            if (
              resolveWorkspacePlanningPhase(meta) !== "ready" ||
              resolveAssistantLedMode(meta) !== "assistant_led" ||
              lockedScopeDigest !== preScopeDigest ||
              lockedAuth?.status !== "authorized" ||
              lockedAuth.verifiedScopeDigest !== lockedScopeDigest
            ) {
              throw new Error(
                "[DEV_AUTHORIZATION_REQUIRED] 锁内复核发现开发授权已失效或仓库范围已变更，拒绝恢复旧派发记录",
              );
            }
            const nowIso = nowFn().toISOString();
            const synced = await syncProjectStateWithRepos(meta, {
              workspaceId,
              nowFn,
              refreshStandards: false,
              projectsMemoryRootDir: deps.projectsMemoryRootDir,
            });
            if (!synced) throw new Error("[PROJECT_STATE_MISSING] 缺少项目状态");
            const currentMember = synced.members.find((m) => m.repoId === targetRepo.id);
            if (!currentMember?.executor || currentMember.executor.agentId !== existingExecutor.agentId) {
              throw new Error(`[EXECUTOR_ALREADY_BOUND] 子仓 "${targetRepo.alias}" 执行者绑定已变化，中止对账`);
            }
            const currentMatched = findExecutorDeliveryRecord(currentMember.executor, effectiveDispatchId) ?? matchedDelivery;
            assertDispatchPayloadConsistent(effectiveDispatchId, currentMatched, promptSha256);

            const reconciledDelivery: RepoExecutorTaskDelivery = {
              ...currentMatched,
              dispatchId: effectiveDispatchId,
              agentId: currentMatched.agentId ?? ownerAgentId,
              deliveryChannel: currentMatched.deliveryChannel ?? "agent_send",
              clientMessageId: currentMatched.clientMessageId ?? effectiveDispatchId,
              ...(currentMatched.promptSha256 ?? promptSha256
                ? { promptSha256: currentMatched.promptSha256 ?? promptSha256 }
                : {}),
              status: "dispatched",
              dispatchedAt: currentMatched.dispatchedAt ?? nowIso,
              error: undefined,
            };

            const nextMembers = synced.members.map((m) => {
              if (m.repoId !== targetRepo.id || !m.executor) return m;
              // R08：严禁覆盖 failed / completed / stopped 终态；仅在当前仍为 bound 且对账的是最新投递时推进为 running
              const nextStatus: RepoExecutorState["status"] = TERMINAL_EXECUTOR_STATUSES.has(m.executor.status)
                ? m.executor.status
                : m.executor.status === "bound" &&
                    (!m.executor.taskDelivery || m.executor.taskDelivery.dispatchId === effectiveDispatchId)
                  ? "running"
                  : m.executor.status;
              const nextTaskDelivery =
                !m.executor.taskDelivery || m.executor.taskDelivery.dispatchId === effectiveDispatchId
                  ? reconciledDelivery
                  : m.executor.taskDelivery;
              const persistedExecutor: RepoExecutorState = {
                ...m.executor,
                status: nextStatus,
                updatedAt: nowIso,
                taskDelivery: nextTaskDelivery,
                taskDeliveryHistory: upsertExecutorDeliveryHistory(m.executor, reconciledDelivery),
              };
              responseExecutor = {
                ...persistedExecutor,
                taskDelivery: reconciledDelivery,
              };
              return { ...m, executor: persistedExecutor, updatedAt: nowIso };
            });
            let nextDraft: AssistantProjectState = { ...synced, members: nextMembers, updatedAt: nowIso };
            if (
              nextDraft.acceptanceStatus === "verified" &&
              !evaluateAcceptanceReadiness(meta, nextDraft, lockedScopeDigest).ok
            ) {
              nextDraft = { ...nextDraft, acceptanceStatus: "unverified" };
            }
            const nextMeta: MultiRepoMeta = {
              ...meta,
              projectState: { ...nextDraft, stage: computeDerivedProjectStage(meta, nextDraft) },
            };
            await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "assistantManageProject:reconcileDispatch");
            index.set(workspaceId, nextMeta);
          });
          const latestRead = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
          const output = AssistantManageProjectOutputSchema.parse({
            ok: true,
            action: "bind_executor",
            workspace: buildAssistantWorkspaceSnapshot({ workspaceId, title, meta: latestRead.meta }),
            boundExecutor: responseExecutor,
            taskDispatched: false,
            alreadyDispatched: true,
          });
          bindDeferred.resolve(output);
          return output;
        }

        // 未确认已送达（查询失败、不完整或尚未在时间线出现）：只查不发，保留原 delivery_unknown 与原终态，且不恢复旧授权
        const latestRead = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
        if (!matchesAssistantScope(latestRead.meta.assistantOrigin, input)) {
          throw new Error("[ASSISTANT_ORIGIN_SCOPE_MISMATCH] 对账后复核发现工作区来源归属变更");
        }
        const latestScopeDigest = computeDevAuthorizationScopeDigest(workspaceId, latestRead.meta);
        const latestAuth = latestRead.meta.projectState?.owner.devAuthorization;
        if (
          resolveWorkspacePlanningPhase(latestRead.meta) !== "ready" ||
          resolveAssistantLedMode(latestRead.meta) !== "assistant_led" ||
          latestScopeDigest !== preScopeDigest ||
          latestAuth?.status !== "authorized" ||
          latestAuth.verifiedScopeDigest !== latestScopeDigest
        ) {
          throw new Error(
            "[DEV_AUTHORIZATION_REQUIRED] 对账后复核发现开发授权已失效或仓库范围已变更，拒绝返回旧派发态",
          );
        }
        const latestExecutor =
          latestRead.meta.projectState?.members.find((m) => m.repoId === targetRepo.id)?.executor ?? existingExecutor;
        const latestMatched = findExecutorDeliveryRecord(latestExecutor, effectiveDispatchId) ?? matchedDelivery;
        const output = AssistantManageProjectOutputSchema.parse({
          ok: true,
          action: "bind_executor",
          workspace: buildAssistantWorkspaceSnapshot({ workspaceId, title, meta: latestRead.meta }),
          boundExecutor: {
            ...latestExecutor,
            taskDelivery: latestMatched,
          },
          taskDispatched: false,
          alreadyDispatched: false,
        });
        bindDeferred.resolve(output);
        return output;
      } catch (err) {
        bindDeferred.reject(err);
        throw err;
      } finally {
        if (routeRegistry.inFlightExecutorBinds.get(bindKey)?.promise === bindDeferred.promise) {
          routeRegistry.inFlightExecutorBinds.delete(bindKey);
        }
      }
    }

    if (lock1Bind.kind === "reuse_dispatch") {
      const {
        bindKey,
        bindDeferred,
        preScopeDigest,
        targetRepo,
        isReferenceRepo,
        executorRole,
        loadedStandards,
        existingExecutor,
        effectiveDispatchId,
        deliveredPrompt,
      } = lock1Bind;
      try {
        // 向既有唯一执行者发送新任务：发送前先验证会话存活并在锁内复验当前权限与唯一记录
        const refHandle = paseo.agents?.ref?.(existingExecutor.agentId);
        if (typeof refHandle?.send !== "function") {
          throw new Error(
            "[EXECUTOR_TASK_DELIVERY_UNAVAILABLE] 当前宿主未暴露 agents.ref().send()，无法向已绑定执行者投递任务并开工",
          );
        }
        const fetched = await fetchHostAgentSnapshot(
          paseo as unknown as AssistantHostApiLike,
          existingExecutor.agentId,
        );
        if (!fetched.available || !fetched.snapshot) {
          throw new Error(
            `[EXECUTOR_NOT_FOUND] 未在宿主找到执行者会话 (${sanitizeSecrets(existingExecutor.agentId)})`,
          );
        }
        if (fetched.snapshot.archivedAt || fetched.snapshot.status === "archived") {
          throw new Error("[EXECUTOR_ARCHIVED] 目标执行者会话已归档，无法投递任务");
        }
        let verifiedReferenceReadonly: { readonly provider: string; readonly readonlyModeId: string } | undefined;
        if (isReferenceRepo) {
          // R12：每次复用发送前按真实最新 SDK 模式与宿主只读能力双重核验，绝不采信旧角色/只读标签
          verifiedReferenceReadonly = await resolveAndVerifyExistingReferenceReadonlyMode(
            paseo,
            fetched.snapshot as unknown as Record<string, unknown>,
            targetRepo.alias,
            deps.verifiedProviderModes,
          );
        }

        // R02 + R08：发送前锁内复验权限，将本任务预记为非终态 bound 并按 dispatchId 持久化 not_dispatched；
        // 既阻断在途旧 completed 误通过验收，又让发送期间真实到达的新终态（含同名/同毫秒）可按派单身份准确识别。
        let preSendSnapshot!: {
          readonly previousExecutor: RepoExecutorState;
          readonly acceptanceRestore: PreSendAcceptanceRestoreSnapshot;
        };
        await withWorkspaceLock(workspaceId, async () => {
          const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
          if (!matchesAssistantScope(meta.assistantOrigin, input)) {
            throw new Error("[ASSISTANT_ORIGIN_SCOPE_MISMATCH] 锁内复核发现工作区来源归属变更，拒绝投递任务");
          }
          const lockedScopeDigest = computeDevAuthorizationScopeDigest(workspaceId, meta);
          const lockedAuth = meta.projectState?.owner.devAuthorization;
          if (
            resolveWorkspacePlanningPhase(meta) !== "ready" ||
            resolveAssistantLedMode(meta) !== "assistant_led" ||
            lockedScopeDigest !== preScopeDigest ||
            lockedAuth?.status !== "authorized" ||
            lockedAuth.verifiedScopeDigest !== lockedScopeDigest
          ) {
            throw new Error(
              "[DEV_AUTHORIZATION_REQUIRED] 锁内复核发现开发授权已失效或仓库范围已变更，禁止投递可执行任务",
            );
          }
          if (!meta.repos.some((r) => r.id === targetRepo.id)) {
            throw new Error(`[REPO_NOT_IN_WORKSPACE] 子仓 "${targetRepo.alias}" 已被移除，已中止投递任务`);
          }
          const lockedExisting = meta.projectState?.members.find((m) => m.repoId === targetRepo.id)?.executor;
          if (!lockedExisting || lockedExisting.agentId !== existingExecutor.agentId) {
            throw new Error(`[EXECUTOR_ALREADY_BOUND] 子仓 "${targetRepo.alias}" 唯一执行者记录已变化，禁止投递任务`);
          }
          const lockedHistory = findExecutorDeliveryRecord(lockedExisting, effectiveDispatchId);
          if (lockedHistory) {
            assertDispatchPayloadConsistent(effectiveDispatchId, lockedHistory, promptSha256);
            throw new Error(
              `[TASK_DISPATCH_CONFLICT] 任务派发编号 (${sanitizeSecrets(effectiveDispatchId)}) 已存在派发记录，禁止重复发送`,
            );
          }

          const nowIso = nowFn().toISOString();
          const synced = await syncProjectStateWithRepos(meta, {
            workspaceId,
            nowFn,
            refreshStandards: false,
            projectsMemoryRootDir: deps.projectsMemoryRootDir,
          });
          if (!synced) throw new Error("[PROJECT_STATE_MISSING] 缺少项目状态");

          const preSendDelivery: RepoExecutorTaskDelivery = {
            dispatchId: effectiveDispatchId,
            agentId: existingExecutor.agentId,
            status: "not_dispatched",
            deliveryChannel: "agent_send",
            clientMessageId: effectiveDispatchId,
            ...(promptSha256 ? { promptSha256 } : {}),
          };
          const preSendExecutor: RepoExecutorState = {
            ...lockedExisting,
            role: executorRole,
            ...(isReferenceRepo ? { readonly: true } : {}),
            status: "bound",
            summary: undefined,
            lastError: undefined,
            standardsDigest: loadedStandards.snapshot.digest,
            standardsVerified: true,
            taskDelivery: preSendDelivery,
            taskDeliveryHistory: upsertExecutorDeliveryHistory(lockedExisting, preSendDelivery),
            updatedAt: nowIso,
          };
          const nextMembers = synced.members.map((m) =>
            m.repoId === targetRepo.id
              ? { ...m, standards: loadedStandards.snapshot, executor: preSendExecutor, updatedAt: nowIso }
              : m,
          );
          let nextStateDraft: AssistantProjectState = { ...synced, members: nextMembers, updatedAt: nowIso };
          const wasVerifiedBeforePreSend = synced.acceptanceStatus === "verified";
          if (
            nextStateDraft.acceptanceStatus === "verified" &&
            !evaluateAcceptanceReadiness(meta, nextStateDraft, lockedScopeDigest).ok
          ) {
            nextStateDraft = { ...nextStateDraft, acceptanceStatus: "unverified" };
          }
          const withState: MultiRepoMeta = {
            ...meta,
            projectState: { ...nextStateDraft, stage: computeDerivedProjectStage(meta, nextStateDraft) },
          };
          await persistWorkspaceMetaWithRollback(
            handle,
            meta,
            withState,
            "assistantManageProject:reuseDispatchPreSend",
          );
          index.set(workspaceId, withState);
          preSendSnapshot = {
            previousExecutor: lockedExisting,
            acceptanceRestore: capturePreSendAcceptanceRestore(
              workspaceId,
              targetRepo.id,
              lockedScopeDigest,
              synced,
              wasVerifiedBeforePreSend && nextStateDraft.acceptanceStatus === "unverified",
            ),
          };
        });

        // R02 + R12b：仅在确证未发送（发送前只读复核失败或 SDK 明确拒绝）时先记待补偿台账再按归属与派单身份撤销占位；
        // 若同一次断连阻断撤销落盘，保留台账供重连后安全补偿，绝不放开真发送未知重发。
        const rollbackReusePreSend = async (): Promise<void> => {
          const rollbackRecord: PendingExecutorRollbackRecord = {
            workspaceId,
            repoId: targetRepo.id,
            agentId: existingExecutor.agentId,
            dispatchId: effectiveDispatchId,
            mode: "reuse",
            previousExecutor: preSendSnapshot.previousExecutor,
            acceptanceRestore: preSendSnapshot.acceptanceRestore,
          };
          routeRegistry.pendingExecutorRollbacks.set(bindKey, rollbackRecord);
          try {
            await withWorkspaceLock(workspaceId, async () => {
              const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
              await applyUnsentExecutorRollbackInLock(handle, meta, rollbackRecord, {
                nowFn,
                index,
                projectsMemoryRootDir: deps.projectsMemoryRootDir,
                persistOp: "assistantManageProject:rollbackReusePreSend",
              });
            });
            if (routeRegistry.pendingExecutorRollbacks.get(bindKey) === rollbackRecord) {
              routeRegistry.pendingExecutorRollbacks.delete(bindKey);
            }
          } catch {
            // 断连或落盘失败时保留 pendingExecutorRollbacks，等待重连后在锁内按归属与派单身份安全补偿
          }
        };

        if (isReferenceRepo) {
          // R12a：持久预记完成后、实际 send 紧前先验能力再读最后快照并在本地核对；漂移或查不到时零发送并撤销占位
          try {
            await reverifyReferenceReadonlyBeforeSend(
              paseo,
              existingExecutor.agentId,
              targetRepo.alias,
              verifiedReferenceReadonly!,
              deps.verifiedProviderModes,
            );
          } catch (err) {
            await rollbackReusePreSend();
            throw err;
          }
        }

        let taskDelivery: RepoExecutorTaskDelivery;
        let taskDispatched = false;
        try {
          await refHandle.send(deliveredPrompt, { messageId: effectiveDispatchId });
          taskDispatched = true;
          taskDelivery = {
            dispatchId: effectiveDispatchId,
            agentId: existingExecutor.agentId,
            status: "dispatched",
            deliveryChannel: "agent_send",
            dispatchedAt: nowFn().toISOString(),
            clientMessageId: effectiveDispatchId,
            promptSha256,
          };
        } catch (err) {
          const classified = classifyExecutorSendError(err);
          if (classified.definitelyNotSubmitted) {
            await rollbackReusePreSend();
            throw new Error(`[EXECUTOR_TASK_DELIVERY_FAILED] 向执行者投递任务失败：${classified.errMsg}`);
          }
          taskDispatched = false;
          taskDelivery = {
            dispatchId: effectiveDispatchId,
            agentId: existingExecutor.agentId,
            status: "delivery_unknown",
            deliveryChannel: "agent_send",
            clientMessageId: effectiveDispatchId,
            promptSha256,
            error: classified.errMsg,
          };
        }

        let updatedExecutor!: RepoExecutorState;
        let eventToDeliver: AssistantProjectEvent | undefined;
        const updatedMeta = await withWorkspaceLock(workspaceId, async () => {
          const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
          const nowIso = nowFn().toISOString();
          const synced = await syncProjectStateWithRepos(meta, {
            workspaceId,
            nowFn,
            refreshStandards: false,
            projectsMemoryRootDir: deps.projectsMemoryRootDir,
          });
          if (!synced) throw new Error("[PROJECT_STATE_MISSING] 缺少项目状态");
          const currentMember = synced.members.find((m) => m.repoId === targetRepo.id);
          if (!currentMember?.executor || currentMember.executor.agentId !== existingExecutor.agentId) {
            throw new Error(`[EXECUTOR_ALREADY_BOUND] 子仓 "${targetRepo.alias}" 执行者绑定已变化`);
          }
          // R08：PreSend 已将本次派单置为非终态 bound，仅按当前执行者与本次派单身份判断是否已到达新终态；
          // 杜绝无关项目 revision 干扰，同时覆盖同终态再次到达与同一毫秒到达场景。
          const matchesCurrentDispatch =
            !currentMember.executor.taskDelivery ||
            currentMember.executor.taskDelivery.dispatchId === effectiveDispatchId;
          const preserveTerminal =
            matchesCurrentDispatch && TERMINAL_EXECUTOR_STATUSES.has(currentMember.executor.status);
          const resolvedStatus: RepoExecutorState["status"] = !matchesCurrentDispatch
            ? currentMember.executor.status
            : preserveTerminal
              ? currentMember.executor.status
              : taskDispatched
                ? "running"
                : currentMember.executor.status;
          const nextTaskDelivery = matchesCurrentDispatch
            ? taskDelivery
            : currentMember.executor.taskDelivery;
          updatedExecutor = {
            ...currentMember.executor,
            role: executorRole,
            ...(isReferenceRepo ? { readonly: true } : {}),
            status: resolvedStatus,
            standardsDigest: loadedStandards.snapshot.digest,
            standardsVerified: true,
            taskDelivery: nextTaskDelivery,
            taskDeliveryHistory: upsertExecutorDeliveryHistory(currentMember.executor, taskDelivery),
            updatedAt: nowIso,
          };
          const nextMembers = synced.members.map((m) =>
            m.repoId === targetRepo.id
              ? { ...m, standards: loadedStandards.snapshot, executor: updatedExecutor, updatedAt: nowIso }
              : m,
          );
          let nextStateDraft: AssistantProjectState = { ...synced, members: nextMembers, updatedAt: nowIso };
          if (
            nextStateDraft.acceptanceStatus === "verified" &&
            !evaluateAcceptanceReadiness(meta, nextStateDraft).ok
          ) {
            nextStateDraft = { ...nextStateDraft, acceptanceStatus: "unverified" };
          }
          const nextState: AssistantProjectState = {
            ...nextStateDraft,
            stage: computeDerivedProjectStage(meta, nextStateDraft),
          };
          const withState: MultiRepoMeta = { ...meta, projectState: nextState };
          const appended = appendEventToOutbox(
            withState,
            {
              dedupKey: `executor_bound:${workspaceId}:${targetRepo.id}:${existingExecutor.agentId}:${effectiveDispatchId}`,
              kind: "executor_updated",
              workspaceId,
              summary: taskDispatched
                ? preserveTerminal
                  ? `已确认向子仓 ${targetRepo.alias} ${isReferenceRepo ? "只读参考会话" : "执行者"} (${existingExecutor.agentId}) 派发任务，保留终态 ${resolvedStatus}`
                  : `已向子仓 ${targetRepo.alias} ${isReferenceRepo ? "只读参考会话" : "执行者"} (${existingExecutor.agentId}) 派发任务，规范摘要已核验`
                : `向子仓 ${targetRepo.alias} ${isReferenceRepo ? "只读参考会话" : "执行者"} (${existingExecutor.agentId}) 投递任务回执未知，待对账`,
              requiresUserConfirmation: false,
              devAuthorizationRequired: false,
              payload: {
                repoAlias: targetRepo.alias,
                agentId: existingExecutor.agentId,
                role: executorRole,
                readonly: isReferenceRepo,
                status: resolvedStatus,
                taskDispatched,
                dispatchId: effectiveDispatchId,
                deliveryStatus: taskDelivery.status,
                standardsDigest: loadedStandards.snapshot.digest,
              },
            },
            nowIso,
          );
          if (!appended.duplicate) eventToDeliver = appended.event;
          const nextMeta: MultiRepoMeta = { ...withState, assistantEvents: appended.outbox };
          await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "assistantManageProject:reuseDispatch");
          index.set(workspaceId, nextMeta);
          return nextMeta;
        });

        if (eventToDeliver) {
          await deliverAndPersistAssistantEvent(paseo, workspaceId, updatedMeta, eventToDeliver, {
            assistantEventHub: hub,
            index,
            nowFn,
          }).catch(() => {});
        }

        const finalRead = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
        const output = AssistantManageProjectOutputSchema.parse({
          ok: true,
          action: "bind_executor",
          workspace: buildAssistantWorkspaceSnapshot({ workspaceId, title, meta: finalRead.meta }),
          boundExecutor: updatedExecutor,
          taskDispatched,
          alreadyDispatched: false,
        });
        bindDeferred.resolve(output);
        return output;
      } catch (err) {
        bindDeferred.reject(err);
        throw err;
      } finally {
        if (routeRegistry.inFlightExecutorBinds.get(bindKey)?.promise === bindDeferred.promise) {
          routeRegistry.inFlightExecutorBinds.delete(bindKey);
        }
      }
    }

    const {
      bindKey,
      bindDeferred,
      preMeta,
      preScopeDigest,
      targetRepo,
      isReferenceRepo,
      enforcedReadonlyModeId,
      executorRole,
      loadedStandards,
      effectiveDispatchId,
      deliveredPrompt,
    } = lock1Bind;
    let newlySpawnedAgentId: string | null = null;
    try {
      let boundAgentId: string;
      let initialExecutorStatus: RepoExecutorState["status"] = "bound";
      let taskDelivery: RepoExecutorTaskDelivery | undefined;
      let taskDispatched = false;

      if (input.executorAgentId) {
        if (input.executorAgentId === input.assistantSessionId) {
          throw new Error("[EXECUTOR_IDENTITY_CONFLICT] 禁止把常驻个人助理主会话本身绑定为子仓执行者");
        }
        const fetched = await fetchHostAgentSnapshot(
          paseo as unknown as AssistantHostApiLike,
          input.executorAgentId,
        );
        if (!fetched.available || !fetched.snapshot) {
          throw new Error(
            `[EXECUTOR_NOT_FOUND] 未在宿主找到执行者会话 (${sanitizeSecrets(input.executorAgentId)})`,
          );
        }
        const snap = fetched.snapshot;
        if (snap.archivedAt || snap.status === "archived") {
          throw new Error("[EXECUTOR_ARCHIVED] 目标执行者会话已归档，无法绑定");
        }
        let verifiedReferenceReadonly: { readonly provider: string; readonly readonlyModeId: string } | undefined;
        if (isReferenceRepo) {
          // R12：绑定已有会话到只读参考仓必须经真实最新 SDK 模式与宿主只读能力双重核验，旧标签绝不放行
          verifiedReferenceReadonly = await resolveAndVerifyExistingReferenceReadonlyMode(
            paseo,
            snap as unknown as Record<string, unknown>,
            targetRepo.alias,
            deps.verifiedProviderModes,
          );
        }
        if (verifiedOrigin.workspaceId && snap.workspaceId === verifiedOrigin.workspaceId) {
          throw new Error("[EXECUTOR_WORKSPACE_CONFLICT] 禁止绑定位于个人助理聊天工作区的会话作为代码执行者");
        }
        if (snap.cwd) {
          const [normSnapCwd, normWorktree, normRoot] = await Promise.all([
            realpathSafe(snap.cwd),
            realpathSafe(targetRepo.worktreePath),
            realpathSafe(preMeta.rootDir),
          ]);
          const validCwd =
            normSnapCwd === normWorktree ||
            isPathInside(normWorktree, normSnapCwd) ||
            normSnapCwd === normRoot;
          if (!validCwd) {
            throw new Error(
              `[EXECUTOR_CWD_OUT_OF_BOUNDS] 执行者目录 (${sanitizeSecrets(snap.cwd)}) 不在目标子仓 worktree 内`,
            );
          }
        }
        boundAgentId = input.executorAgentId;

        // 若需投递任务：先检查宿主 send 能力，再在锁内核准唯一执行者记录与当前权限后才允许发送可执行任务
        const refHandle = deliveredPrompt && effectiveDispatchId ? paseo.agents?.ref?.(boundAgentId) : undefined;
        if (deliveredPrompt && effectiveDispatchId && typeof refHandle?.send !== "function") {
          throw new Error(
            "[EXECUTOR_TASK_DELIVERY_UNAVAILABLE] 当前宿主未暴露 agents.ref().send()，无法向已绑定执行者投递任务并开工",
          );
        }

        let boundExecutor!: RepoExecutorState;
        let preBindSnapshot: {
          readonly executor: RepoExecutorState | undefined;
          readonly acceptanceRestore?: PreSendAcceptanceRestoreSnapshot;
        } = { executor: undefined };
        let eventToDeliver: AssistantProjectEvent | undefined;
        let updatedMeta = await withWorkspaceLock(workspaceId, async () => {
          const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
          if (!matchesAssistantScope(meta.assistantOrigin, input)) {
            throw new Error("[ASSISTANT_ORIGIN_SCOPE_MISMATCH] 锁内复核发现工作区来源归属变更，拒绝绑定执行者");
          }
          if (resolveWorkspacePlanningPhase(meta) !== "ready" || resolveAssistantLedMode(meta) !== "assistant_led") {
            throw new Error("[DEV_AUTHORIZATION_REQUIRED] 锁内复核发现工作区阶段或协调模式已变化，禁止绑定执行者");
          }
          const lockedScopeDigest = computeDevAuthorizationScopeDigest(workspaceId, meta);
          const lockedAuth = meta.projectState?.owner.devAuthorization;
          if (
            lockedScopeDigest !== preScopeDigest ||
            lockedAuth?.status !== "authorized" ||
            lockedAuth.verifiedScopeDigest !== lockedScopeDigest
          ) {
            throw new Error(
              "[DEV_AUTHORIZATION_REQUIRED] 锁内复核发现开发授权已失效或仓库范围已变更，禁止绑定执行者",
            );
          }
          if (!meta.repos.some((r) => r.id === targetRepo.id)) {
            throw new Error(`[REPO_NOT_IN_WORKSPACE] 子仓 "${targetRepo.alias}" 在绑定期间已被移除，已中止绑定`);
          }
          const lockedExisting = meta.projectState?.members.find((m) => m.repoId === targetRepo.id)?.executor;
          if (lockedExisting?.agentId && lockedExisting.status !== "stopped" && lockedExisting.agentId !== boundAgentId) {
            throw new Error(
              `[EXECUTOR_ALREADY_BOUND] 子仓 "${targetRepo.alias}" 已有活跃执行者 (${lockedExisting.agentId})，禁止覆盖`,
            );
          }
          if (effectiveDispatchId) {
            const lockedHistory = findExecutorDeliveryRecord(lockedExisting, effectiveDispatchId);
            if (lockedHistory) {
              assertDispatchPayloadConsistent(effectiveDispatchId, lockedHistory, promptSha256);
              throw new Error(
                `[TASK_DISPATCH_CONFLICT] 任务派发编号 (${sanitizeSecrets(effectiveDispatchId)}) 已存在派发记录，禁止重复发送`,
              );
            }
          }

          const nowIso = nowFn().toISOString();
          const synced = await syncProjectStateWithRepos(meta, {
            workspaceId,
            nowFn,
            refreshStandards: false,
            projectsMemoryRootDir: deps.projectsMemoryRootDir,
          });
          if (!synced) throw new Error("[PROJECT_STATE_MISSING] 缺少项目状态");
          preBindSnapshot = { executor: lockedExisting };

          const preSendDelivery: RepoExecutorTaskDelivery | undefined =
            deliveredPrompt && effectiveDispatchId
              ? {
                  dispatchId: effectiveDispatchId,
                  agentId: boundAgentId,
                  status: "not_dispatched" as const,
                  deliveryChannel: "agent_send" as const,
                  clientMessageId: effectiveDispatchId,
                  ...(promptSha256 ? { promptSha256 } : {}),
                }
              : undefined;
          const carriedHistory = preSendDelivery
            ? upsertExecutorDeliveryHistory(lockedExisting, preSendDelivery)
            : lockedExisting?.taskDeliveryHistory;

          boundExecutor = {
            agentId: boundAgentId,
            role: executorRole,
            ...(isReferenceRepo ? { readonly: true } : {}),
            status: "bound",
            cwd: targetRepo.worktreePath,
            boundAt: nowIso,
            updatedAt: nowIso,
            standardsDigest: loadedStandards.snapshot.digest,
            standardsVerified: true,
            ...(preSendDelivery ? { taskDelivery: preSendDelivery } : {}),
            ...(carriedHistory && carriedHistory.length > 0 ? { taskDeliveryHistory: carriedHistory } : {}),
          };

          const nextMembers = synced.members.map((m) =>
            m.repoId === targetRepo.id
              ? {
                  ...m,
                  standards: loadedStandards.snapshot,
                  executor: boundExecutor,
                  updatedAt: nowIso,
                }
              : m,
          );
          let nextStateDraft: AssistantProjectState = {
            ...synced,
            members: nextMembers,
            updatedAt: nowIso,
          };
          const wasVerifiedBeforePreSend = synced.acceptanceStatus === "verified";
          if (
            nextStateDraft.acceptanceStatus === "verified" &&
            !evaluateAcceptanceReadiness(meta, nextStateDraft, lockedScopeDigest).ok
          ) {
            nextStateDraft = { ...nextStateDraft, acceptanceStatus: "unverified" };
          }
          preBindSnapshot = {
            executor: lockedExisting,
            acceptanceRestore: capturePreSendAcceptanceRestore(
              workspaceId,
              targetRepo.id,
              lockedScopeDigest,
              synced,
              wasVerifiedBeforePreSend && nextStateDraft.acceptanceStatus === "unverified",
            ),
          };
          const nextState: AssistantProjectState = {
            ...nextStateDraft,
            stage: computeDerivedProjectStage(meta, nextStateDraft),
          };
          const withState: MultiRepoMeta = { ...meta, projectState: nextState };
          if (!deliveredPrompt || !effectiveDispatchId) {
            const appended = appendEventToOutbox(
              withState,
              {
                dedupKey: `executor_bound:${workspaceId}:${targetRepo.id}:${boundAgentId}:bind`,
                kind: "executor_updated",
                workspaceId,
                summary: `已为子仓 ${targetRepo.alias} 绑定${isReferenceRepo ? "只读参考会话" : "执行者"} (${boundAgentId})，规范摘要已核验`,
                requiresUserConfirmation: false,
                devAuthorizationRequired: false,
                payload: {
                  repoAlias: targetRepo.alias,
                  agentId: boundAgentId,
                  role: executorRole,
                  readonly: isReferenceRepo,
                  status: "bound",
                  taskDispatched: false,
                  standardsDigest: loadedStandards.snapshot.digest,
                },
              },
              nowIso,
            );
            if (!appended.duplicate) eventToDeliver = appended.event;
            const nextMeta: MultiRepoMeta = { ...withState, assistantEvents: appended.outbox };
            await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "assistantManageProject:bind_executor");
            index.set(workspaceId, nextMeta);
            return nextMeta;
          }
          await persistWorkspaceMetaWithRollback(handle, meta, withState, "assistantManageProject:bind_executor_pre_send");
          index.set(workspaceId, withState);
          return withState;
        });

        // 唯一记录与权限已在锁内核准落盘，现在按 R12a 复核后安全投递任务并记录回执
        if (deliveredPrompt && effectiveDispatchId && refHandle?.send) {
          // R02 + R12b：仅在确证未发送（发送前只读复核失败或 SDK 明确拒绝）时先记待补偿台账再撤销占位；
          // 若同一次断连阻断撤销落盘，保留台账供重连后安全补偿（支持同号重试及首次换人），绝不放开真发送未知重发。
          const rollbackPreSendBind = async (): Promise<void> => {
            const rollbackRecord: PendingExecutorRollbackRecord = {
              workspaceId,
              repoId: targetRepo.id,
              agentId: boundAgentId,
              dispatchId: effectiveDispatchId,
              mode: "bind",
              previousExecutor: preBindSnapshot.executor,
              acceptanceRestore: preBindSnapshot.acceptanceRestore,
            };
            routeRegistry.pendingExecutorRollbacks.set(bindKey, rollbackRecord);
            try {
              await withWorkspaceLock(workspaceId, async () => {
                const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
                await applyUnsentExecutorRollbackInLock(handle, meta, rollbackRecord, {
                  nowFn,
                  index,
                  projectsMemoryRootDir: deps.projectsMemoryRootDir,
                  persistOp: "assistantManageProject:rollbackPreSendBind",
                });
              });
              if (routeRegistry.pendingExecutorRollbacks.get(bindKey) === rollbackRecord) {
                routeRegistry.pendingExecutorRollbacks.delete(bindKey);
              }
            } catch {
              // 断连或落盘失败时保留 pendingExecutorRollbacks，等待重连后在锁内按归属与派单身份安全补偿
            }
          };

          if (isReferenceRepo) {
            // R12a：持久预记完成后、实际 send 紧前先验能力再读最后快照并在本地核对；漂移或查不到时零发送并撤销占位
            try {
              await reverifyReferenceReadonlyBeforeSend(
                paseo,
                boundAgentId,
                targetRepo.alias,
                verifiedReferenceReadonly!,
                deps.verifiedProviderModes,
              );
            } catch (err) {
              await rollbackPreSendBind();
              throw err;
            }
          }

          try {
            await refHandle.send(deliveredPrompt, { messageId: effectiveDispatchId });
            initialExecutorStatus = "running";
            taskDispatched = true;
            taskDelivery = {
              dispatchId: effectiveDispatchId,
              agentId: boundAgentId,
              status: "dispatched",
              deliveryChannel: "agent_send",
              dispatchedAt: nowFn().toISOString(),
              clientMessageId: effectiveDispatchId,
              promptSha256,
            };
          } catch (err) {
            const classified = classifyExecutorSendError(err);
            if (classified.definitelyNotSubmitted) {
              await rollbackPreSendBind();
              throw new Error(`[EXECUTOR_TASK_DELIVERY_FAILED] 向执行者投递任务失败：${classified.errMsg}`);
            }
            initialExecutorStatus = "bound";
            taskDispatched = false;
            taskDelivery = {
              dispatchId: effectiveDispatchId,
              agentId: boundAgentId,
              status: "delivery_unknown",
              deliveryChannel: "agent_send",
              clientMessageId: effectiveDispatchId,
              promptSha256,
              error: classified.errMsg,
            };
          }

          let mergedStatus: RepoExecutorState["status"] = initialExecutorStatus;
          updatedMeta = await withWorkspaceLock(workspaceId, async () => {
            const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
            const nowIso = nowFn().toISOString();
            const synced = await syncProjectStateWithRepos(meta, {
              workspaceId,
              nowFn,
              refreshStandards: false,
              projectsMemoryRootDir: deps.projectsMemoryRootDir,
            });
            if (!synced) throw new Error("[PROJECT_STATE_MISSING] 缺少项目状态");
            const currentExec = synced.members.find((m) => m.repoId === targetRepo.id)?.executor;
            const baseExec = currentExec?.agentId === boundAgentId ? currentExec : boundExecutor;
            // R08：按执行者与本次派单身份判断是否在发送期间落入新终态，保留终态且事件载荷同步使用保留态
            const matchesCurrentDispatch =
              !baseExec.taskDelivery || baseExec.taskDelivery.dispatchId === effectiveDispatchId;
            mergedStatus = !matchesCurrentDispatch
              ? baseExec.status
              : TERMINAL_EXECUTOR_STATUSES.has(baseExec.status)
                ? baseExec.status
                : taskDispatched
                  ? "running"
                  : baseExec.status;
            const nextTaskDelivery = matchesCurrentDispatch ? taskDelivery : baseExec.taskDelivery;
            boundExecutor = {
              ...baseExec,
              status: mergedStatus,
              taskDelivery: nextTaskDelivery,
              ...(taskDelivery ? { taskDeliveryHistory: upsertExecutorDeliveryHistory(baseExec, taskDelivery) } : {}),
              updatedAt: nowIso,
            };
            const nextMembers = synced.members.map((m) =>
              m.repoId === targetRepo.id && m.executor?.agentId === boundAgentId
                ? { ...m, executor: boundExecutor, updatedAt: nowIso }
                : m,
            );
            let nextStateDraft: AssistantProjectState = { ...synced, members: nextMembers, updatedAt: nowIso };
            if (
              nextStateDraft.acceptanceStatus === "verified" &&
              !evaluateAcceptanceReadiness(meta, nextStateDraft).ok
            ) {
              nextStateDraft = { ...nextStateDraft, acceptanceStatus: "unverified" };
            }
            const nextState: AssistantProjectState = {
              ...nextStateDraft,
              stage: computeDerivedProjectStage(meta, nextStateDraft),
            };
            const withState: MultiRepoMeta = { ...meta, projectState: nextState };
            const appended = appendEventToOutbox(
              withState,
              {
                dedupKey: `executor_bound:${workspaceId}:${targetRepo.id}:${boundAgentId}:${effectiveDispatchId}`,
                kind: "executor_updated",
                workspaceId,
                summary: taskDispatched
                  ? TERMINAL_EXECUTOR_STATUSES.has(mergedStatus)
                    ? `已确认向子仓 ${targetRepo.alias} ${isReferenceRepo ? "只读参考会话" : "执行者"} (${boundAgentId}) 派发任务，保留终态 ${mergedStatus}`
                    : `已为子仓 ${targetRepo.alias} 绑定并派发任务至${isReferenceRepo ? "只读参考会话" : "执行者"} (${boundAgentId})，规范摘要已核验`
                  : `已为子仓 ${targetRepo.alias} 绑定${isReferenceRepo ? "只读参考会话" : "执行者"} (${boundAgentId})，任务投递回执未知待对账`,
                requiresUserConfirmation: false,
                devAuthorizationRequired: false,
                payload: {
                  repoAlias: targetRepo.alias,
                  agentId: boundAgentId,
                  role: executorRole,
                  readonly: isReferenceRepo,
                  status: mergedStatus,
                  taskDispatched,
                  dispatchId: effectiveDispatchId,
                  deliveryStatus: taskDelivery?.status,
                  standardsDigest: loadedStandards.snapshot.digest,
                },
              },
              nowIso,
            );
            if (!appended.duplicate) eventToDeliver = appended.event;
            const nextMeta: MultiRepoMeta = { ...withState, assistantEvents: appended.outbox };
            await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "assistantManageProject:bind_executor_post_send");
            index.set(workspaceId, nextMeta);
            return nextMeta;
          });
        }

        if (eventToDeliver) {
          await deliverAndPersistAssistantEvent(paseo, workspaceId, updatedMeta, eventToDeliver, {
            assistantEventHub: hub,
            index,
            nowFn,
          }).catch(() => {});
        }

        const finalRead = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
        const output = AssistantManageProjectOutputSchema.parse({
          ok: true,
          action: "bind_executor",
          workspace: buildAssistantWorkspaceSnapshot({ workspaceId, title, meta: finalRead.meta }),
          boundExecutor,
          taskDispatched,
          alreadyDispatched: false,
        });
        bindDeferred.resolve(output);
        return output;
      }

      // spawn 分支：Lock 1 已完成全部来源/授权/只读/可核规范与单飞占位门禁
      const createFn = paseo.agents?.create;
      if (typeof createFn !== "function") {
        throw new Error("[AGENTS_CREATE_UNAVAILABLE] 当前宿主未暴露 agents.create，无法创建子仓执行者");
      }
      const effectiveSpawnModeId = isReferenceRepo ? enforcedReadonlyModeId : input.spawn!.modeId;
      const created = await createFn({
        workspaceId,
        cwd: targetRepo.worktreePath,
        config: {
          provider: input.spawn!.provider,
          ...(effectiveSpawnModeId ? { modeId: effectiveSpawnModeId } : {}),
          ...(input.spawn!.thinkingOptionId ? { thinkingOptionId: input.spawn!.thinkingOptionId } : {}),
        },
        title: input.spawn!.title ?? (isReferenceRepo ? `只读参考：${targetRepo.alias}` : `执行者：${targetRepo.alias}`),
        ...(deliveredPrompt && effectiveDispatchId
          ? {
              prompt: deliveredPrompt,
              clientMessageId: effectiveDispatchId,
              idempotencyKey: effectiveDispatchId,
            }
          : {}),
        metadata: {
          multiRepoRole: executorRole,
          ...(isReferenceRepo ? { multiRepoReadonly: true } : {}),
          ...(isReferenceRepo && effectiveSpawnModeId ? { multiRepoReadonlyModeId: effectiveSpawnModeId } : {}),
          multiRepoWorkspaceId: workspaceId,
          multiRepoRepoId: targetRepo.id,
          multiRepoRepoAlias: targetRepo.alias,
          multiRepoWorktreePath: targetRepo.worktreePath,
          multiRepoStandardsDigest: loadedStandards.snapshot.digest,
          ...buildFlatAssistantRouteMetadata(preMeta),
        },
        labels: {
          "paseo.multi-repo.role": executorRole,
          ...(isReferenceRepo ? { "paseo.multi-repo.readonly": "true" } : {}),
          "paseo.multi-repo.workspace-id": workspaceId,
          "paseo.multi-repo.repo-id": targetRepo.id,
          "paseo.multi-repo.repo-alias": targetRepo.alias,
        },
      });
      boundAgentId = created.id;
      newlySpawnedAgentId = created.id;
      if (deliveredPrompt && effectiveDispatchId) {
        initialExecutorStatus = "running";
        taskDispatched = true;
        taskDelivery = {
          dispatchId: effectiveDispatchId,
          agentId: boundAgentId,
          status: "dispatched",
          deliveryChannel: "create_prompt",
          dispatchedAt: nowFn().toISOString(),
          clientMessageId: effectiveDispatchId,
          promptSha256,
        };
      }

      let boundExecutor!: RepoExecutorState;
      let eventToDeliver: AssistantProjectEvent | undefined;
      const updatedMeta = await withWorkspaceLock(workspaceId, async () => {
        const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
        if (!matchesAssistantScope(meta.assistantOrigin, input)) {
          throw new Error("[ASSISTANT_ORIGIN_SCOPE_MISMATCH] 锁内复核发现工作区来源归属变更，拒绝绑定执行者");
        }
        if (resolveWorkspacePlanningPhase(meta) !== "ready" || resolveAssistantLedMode(meta) !== "assistant_led") {
          throw new Error("[DEV_AUTHORIZATION_REQUIRED] 锁内复核发现工作区阶段或协调模式已变化，禁止绑定执行者");
        }
        const lockedScopeDigest = computeDevAuthorizationScopeDigest(workspaceId, meta);
        const lockedAuth = meta.projectState?.owner.devAuthorization;
        if (
          lockedScopeDigest !== preScopeDigest ||
          lockedAuth?.status !== "authorized" ||
          lockedAuth.verifiedScopeDigest !== lockedScopeDigest
        ) {
          throw new Error(
            "[DEV_AUTHORIZATION_REQUIRED] 锁内复核发现开发授权已失效或仓库范围已变更，禁止绑定执行者",
          );
        }
        if (!meta.repos.some((r) => r.id === targetRepo.id)) {
          throw new Error(`[REPO_NOT_IN_WORKSPACE] 子仓 "${targetRepo.alias}" 在绑定期间已被移除，已中止绑定`);
        }
        const lockedExisting = meta.projectState?.members.find((m) => m.repoId === targetRepo.id)?.executor;
        if (lockedExisting?.agentId && lockedExisting.status !== "stopped" && lockedExisting.agentId !== boundAgentId) {
          throw new Error(
            `[EXECUTOR_ALREADY_BOUND] 子仓 "${targetRepo.alias}" 已有活跃执行者 (${lockedExisting.agentId})，禁止覆盖`,
          );
        }

        const nowIso = nowFn().toISOString();
        const synced = await syncProjectStateWithRepos(meta, {
          workspaceId,
          nowFn,
          refreshStandards: false,
          projectsMemoryRootDir: deps.projectsMemoryRootDir,
        });
        if (!synced) throw new Error("[PROJECT_STATE_MISSING] 缺少项目状态");

        const nextHistory = taskDelivery
          ? upsertExecutorDeliveryHistory(lockedExisting, taskDelivery)
          : lockedExisting?.taskDeliveryHistory;

        boundExecutor = {
          agentId: boundAgentId,
          role: executorRole,
          ...(isReferenceRepo ? { readonly: true } : {}),
          status: initialExecutorStatus,
          cwd: targetRepo.worktreePath,
          boundAt: nowIso,
          updatedAt: nowIso,
          standardsDigest: loadedStandards.snapshot.digest,
          standardsVerified: true,
          ...(taskDelivery ? { taskDelivery } : {}),
          ...(nextHistory && nextHistory.length > 0 ? { taskDeliveryHistory: nextHistory } : {}),
        };

        const nextMembers = synced.members.map((m) =>
          m.repoId === targetRepo.id
            ? {
                ...m,
                standards: loadedStandards.snapshot,
                executor: boundExecutor,
                updatedAt: nowIso,
              }
            : m,
        );
        let nextStateDraft: AssistantProjectState = {
          ...synced,
          members: nextMembers,
          updatedAt: nowIso,
        };
        if (
          nextStateDraft.acceptanceStatus === "verified" &&
          !evaluateAcceptanceReadiness(meta, nextStateDraft, lockedScopeDigest).ok
        ) {
          nextStateDraft = { ...nextStateDraft, acceptanceStatus: "unverified" };
        }
        const nextState: AssistantProjectState = {
          ...nextStateDraft,
          stage: computeDerivedProjectStage(meta, nextStateDraft),
        };
        const withState: MultiRepoMeta = { ...meta, projectState: nextState };
        const appended = appendEventToOutbox(
          withState,
          {
            dedupKey: `executor_bound:${workspaceId}:${targetRepo.id}:${boundAgentId}:${effectiveDispatchId ?? "bind"}`,
            kind: "executor_updated",
            workspaceId,
            summary: taskDispatched
              ? `已为子仓 ${targetRepo.alias} 绑定并派发任务至${isReferenceRepo ? "只读参考会话" : "执行者"} (${boundAgentId})，规范摘要已核验`
              : `已为子仓 ${targetRepo.alias} 绑定${isReferenceRepo ? "只读参考会话" : "执行者"} (${boundAgentId})，规范摘要已核验`,
            requiresUserConfirmation: false,
            devAuthorizationRequired: false,
            payload: {
              repoAlias: targetRepo.alias,
              agentId: boundAgentId,
              role: executorRole,
              readonly: isReferenceRepo,
              status: initialExecutorStatus,
              taskDispatched,
              ...(effectiveDispatchId ? { dispatchId: effectiveDispatchId } : {}),
              ...(taskDelivery ? { deliveryStatus: taskDelivery.status } : {}),
              standardsDigest: loadedStandards.snapshot.digest,
            },
          },
          nowIso,
        );
        if (!appended.duplicate) eventToDeliver = appended.event;
        const nextMeta: MultiRepoMeta = { ...withState, assistantEvents: appended.outbox };
        await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "assistantManageProject:bind_executor");
        index.set(workspaceId, nextMeta);
        return nextMeta;
      });

      if (eventToDeliver) {
        await deliverAndPersistAssistantEvent(paseo, workspaceId, updatedMeta, eventToDeliver, {
          assistantEventHub: hub,
          index,
          nowFn,
        }).catch(() => {});
      }

      const finalRead = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
      const output = AssistantManageProjectOutputSchema.parse({
        ok: true,
        action: "bind_executor",
        workspace: buildAssistantWorkspaceSnapshot({ workspaceId, title, meta: finalRead.meta }),
        boundExecutor,
        taskDispatched,
        alreadyDispatched: false,
      });
      bindDeferred.resolve(output);
      return output;
    } catch (err) {
      // S5：锁内复核失败（扩仓/授权失效/冲突）或双写失败时，立即补偿归档本次新创建的孤儿执行者
      if (newlySpawnedAgentId) {
        await archiveAgentBestEffort(paseo, newlySpawnedAgentId);
      }
      bindDeferred.reject(err);
      throw err;
    } finally {
      if (routeRegistry.inFlightExecutorBinds.get(bindKey)?.promise === bindDeferred.promise) {
        routeRegistry.inFlightExecutorBinds.delete(bindKey);
      }
    }
  }

  if (input.action === "update_progress") {
    const eventsToDeliver: AssistantProjectEvent[] = [];
    const updatedMeta = await withWorkspaceLock(workspaceId, async () => {
      const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
      const nowIso = nowFn().toISOString();
      const synced = await syncProjectStateWithRepos(meta, {
        workspaceId,
        nowFn,
        refreshStandards: false,
        projectsMemoryRootDir: deps.projectsMemoryRootDir,
      });
      if (!synced) throw new Error("[PROJECT_STATE_MISSING] 缺少项目状态");

      let dependencies = input.dependencies ? [...input.dependencies] : [...synced.dependencies];
      let members: AssistantProjectMemberState[] = synced.members.map((m) => ({
        ...m,
        dependsOn: input.memberDependsOn?.[m.alias] ? [...input.memberDependsOn[m.alias]!] : [...m.dependsOn],
        verification: [...m.verification],
      }));
      let blockers: AssistantProjectBlocker[] = [...synced.blockers];
      let pendingDecisions: AssistantProjectDecision[] = [...synced.pendingDecisions];
      let acceptanceStatus = synced.acceptanceStatus;

      const pendingNewEvents: Array<{
        dedupKey: string;
        kind: AssistantProjectEvent["kind"];
        summary: string;
        requiresUserConfirmation?: boolean;
        payload?: Record<string, unknown>;
      }> = [];

      if (input.repoAlias && (input.executorStatus || input.executorSummary || input.executorError)) {
        const idx = members.findIndex((m) => m.alias === input.repoAlias);
        if (idx === -1) {
          throw new Error(`[REPO_NOT_IN_WORKSPACE] 子仓 "${input.repoAlias}" 不在已确认工作区中`);
        }
        const member = members[idx]!;
        if (!member.executor) {
          throw new Error(`[EXECUTOR_NOT_BOUND] 子仓 "${input.repoAlias}" 尚未绑定执行者`);
        }
        const nextStatus = input.executorStatus ?? member.executor.status;
        members[idx] = {
          ...member,
          executor: {
            ...member.executor,
            status: nextStatus,
            ...(input.executorSummary !== undefined
              ? { summary: redactSecrets(sanitizeSecrets(input.executorSummary)).slice(0, 500) }
              : {}),
            ...(input.executorError !== undefined
              ? { lastError: redactSecrets(sanitizeSecrets(input.executorError)).slice(0, 500) }
              : {}),
            updatedAt: nowIso,
          },
          updatedAt: nowIso,
        };
        pendingNewEvents.push({
          dedupKey: `executor_status:${workspaceId}:${member.repoId}:${member.executor.agentId}:${nextStatus}:${synced.revision + 1}`,
          kind: "executor_updated",
          summary: `子仓 ${member.alias} 执行者状态更新为 ${nextStatus}${input.executorSummary ? `：${input.executorSummary}` : ""}`,
          payload: { repoAlias: member.alias, agentId: member.executor.agentId, status: nextStatus },
        });
      }

      if (input.addBlocker) {
        const blockerId = input.addBlocker.id ?? `blk_${crypto.randomBytes(6).toString("hex")}`;
        const existingIdx = blockers.findIndex((b) => b.id === blockerId);
        const blocker: AssistantProjectBlocker = {
          id: blockerId,
          ...(input.addBlocker.repoAlias ? { repoAlias: input.addBlocker.repoAlias } : {}),
          summary: redactSecrets(sanitizeSecrets(input.addBlocker.summary)).slice(0, 500),
          severity: input.addBlocker.severity,
          status: "open",
          createdAt: nowIso,
        };
        if (existingIdx >= 0) blockers[existingIdx] = blocker;
        else blockers.push(blocker);
        pendingNewEvents.push({
          dedupKey: `blocker:${workspaceId}:${blockerId}`,
          kind: "blocker_reported",
          summary: `项目出现阻塞（${blocker.severity}）：${blocker.summary}`,
          payload: { blockerId, repoAlias: blocker.repoAlias, severity: blocker.severity },
        });
      }

      if (input.resolveBlockerId) {
        blockers = blockers.map((b) =>
          b.id === input.resolveBlockerId ? { ...b, status: "resolved", resolvedAt: nowIso } : b,
        );
      }

      if (input.addDecision) {
        const decisionId = input.addDecision.id ?? `dec_${crypto.randomBytes(6).toString("hex")}`;
        const existingIdx = pendingDecisions.findIndex((d) => d.id === decisionId);
        const decision: AssistantProjectDecision = {
          id: decisionId,
          ...(input.addDecision.repoAlias ? { repoAlias: input.addDecision.repoAlias } : {}),
          question: redactSecrets(sanitizeSecrets(input.addDecision.question)).slice(0, 500),
          ...(input.addDecision.options ? { options: input.addDecision.options } : {}),
          status: "open",
          createdAt: nowIso,
        };
        if (existingIdx >= 0) pendingDecisions[existingIdx] = decision;
        else pendingDecisions.push(decision);
        pendingNewEvents.push({
          dedupKey: `decision:${workspaceId}:${decisionId}`,
          kind: "decision_required",
          summary: `需要决策：${decision.question}`,
          requiresUserConfirmation: true,
          payload: { decisionId, repoAlias: decision.repoAlias, options: decision.options },
        });
      }

      if (input.resolveDecision) {
        pendingDecisions = pendingDecisions.map((d) =>
          d.id === input.resolveDecision!.id
            ? {
                ...d,
                status: "resolved",
                resolution: redactSecrets(sanitizeSecrets(input.resolveDecision!.resolution)).slice(0, 500),
                resolvedAt: nowIso,
              }
            : d,
        );
      }

      const currentScopeDigest =
        resolveWorkspacePlanningPhase(meta) === "ready"
          ? computeDevAuthorizationScopeDigest(workspaceId, meta)
          : synced.owner.devAuthorization.scopeDigest;

      if (input.recordVerification) {
        const rec = input.recordVerification;
        const idx = members.findIndex((m) => m.alias === rec.repoAlias);
        if (idx === -1) {
          throw new Error(`[REPO_NOT_IN_WORKSPACE] 子仓 "${rec.repoAlias}" 不在已确认工作区中`);
        }
        const targetMember = members[idx]!;
        const evidenceId = rec.evidenceId ?? `ver_${crypto.randomBytes(6).toString("hex")}`;
        const evidence: RepoVerificationEvidence = {
          evidenceId,
          kind: rec.kind,
          status: rec.status,
          ...(rec.command ? { command: redactSecrets(sanitizeSecrets(rec.command)).slice(0, 300) } : {}),
          summary: redactSecrets(sanitizeSecrets(rec.summary)).slice(0, 600),
          ...(rec.artifactPaths ? { artifactPaths: rec.artifactPaths.map((p) => sanitizeSecrets(p).slice(0, 512)) } : {}),
          ...(currentScopeDigest ? { scopeDigest: currentScopeDigest } : {}),
          branch: targetMember.branch,
          ...(targetMember.headSha ? { headSha: targetMember.headSha } : {}),
          ...(targetMember.standards?.digest ? { standardsDigest: targetMember.standards.digest } : {}),
          recordedAt: nowIso,
        };
        const prevVer = targetMember.verification.filter((v) => v.evidenceId !== evidenceId);
        members[idx] = {
          ...targetMember,
          verification: [...prevVer, evidence].slice(-30),
          updatedAt: nowIso,
        };
        pendingNewEvents.push({
          dedupKey: `verification:${workspaceId}:${rec.repoAlias}:${evidenceId}`,
          kind: "verification_reported",
          summary: `子仓 ${rec.repoAlias} 验证记录（${rec.kind}/${rec.status}）：${evidence.summary}`,
          payload: { repoAlias: rec.repoAlias, evidenceId, kind: rec.kind, status: rec.status },
        });
      }

      // F1：未显式请求 verified 时，新增阻塞/待决策/失败验证/执行者重启必须立即失效旧 verified
      const candidateDraftForAcceptance: AssistantProjectState = {
        ...synced,
        revision: synced.revision + 1,
        acceptanceStatus,
        dependencies,
        members,
        blockers,
        pendingDecisions,
        updatedAt: nowIso,
      };
      if (input.acceptanceStatus !== undefined) {
        if (input.acceptanceStatus === "verified") {
          const readiness = evaluateAcceptanceReadiness(meta, candidateDraftForAcceptance, currentScopeDigest);
          if (!readiness.ok) {
            // R11：重验被拒时若落盘状态仍为 verified，先基于最新 sync 基线降级落盘，防止后续读取沿用过期 verified
            if (meta.projectState?.acceptanceStatus === "verified") {
              const downgradedState: AssistantProjectState = {
                ...synced,
                acceptanceStatus: "unverified",
                stage: computeDerivedProjectStage(meta, {
                  ...synced,
                  acceptanceStatus: "unverified",
                }),
              };
              const downgradedMeta: MultiRepoMeta = {
                ...meta,
                projectState: downgradedState,
              };
              await persistWorkspaceMetaWithRollback(
                handle,
                meta,
                downgradedMeta,
                "assistantManageProject:downgradeRejectedVerify",
              );
              index.set(workspaceId, downgradedMeta);
              // R02：仅在锁内实际降级持久化成功后才记录显式验收变更；校验/写入失败未落盘绝不递增
              bumpWorkspaceAcceptanceMutationVersion(workspaceId);
            }
            throw new Error(
              `[ACCEPTANCE_EVIDENCE_REQUIRED] ${readiness.reason ?? "必须逐仓具备同范围通过验证证据且无失败/阻塞/未决事项"}`,
            );
          }
        }
        acceptanceStatus = input.acceptanceStatus;
      } else if (acceptanceStatus === "verified") {
        const readiness = evaluateAcceptanceReadiness(meta, candidateDraftForAcceptance, currentScopeDigest);
        if (!readiness.ok) {
          acceptanceStatus = "unverified";
        }
      }

      const nextStateDraft: AssistantProjectState = {
        ...synced,
        revision: synced.revision + 1,
        acceptanceStatus,
        dependencies,
        members,
        blockers,
        pendingDecisions,
        updatedAt: nowIso,
      };
      const nextState: AssistantProjectState = {
        ...nextStateDraft,
        stage: computeDerivedProjectStage(meta, nextStateDraft),
      };

      let workingMeta: MultiRepoMeta = { ...meta, projectState: nextState };
      for (const pe of pendingNewEvents) {
        const appended = appendEventToOutbox(
          workingMeta,
          {
            dedupKey: pe.dedupKey,
            kind: pe.kind,
            workspaceId,
            summary: pe.summary,
            requiresUserConfirmation: pe.requiresUserConfirmation,
            payload: pe.payload,
          },
          nowIso,
        );
        if (!appended.duplicate) eventsToDeliver.push(appended.event);
        workingMeta = { ...workingMeta, assistantEvents: appended.outbox };
      }

      await persistWorkspaceMetaWithRollback(handle, meta, workingMeta, "assistantManageProject:update_progress");
      index.set(workspaceId, workingMeta);
      // R02：仅在锁内实际持久化成功后才记录显式验收变更（同值显式撤销 unverified 也必计入，防止误恢复旧 verified）
      if (input.acceptanceStatus !== undefined) {
        bumpWorkspaceAcceptanceMutationVersion(workspaceId);
      }
      return workingMeta;
    });

    for (const evt of eventsToDeliver) {
      await deliverAndPersistAssistantEvent(paseo, workspaceId, updatedMeta, evt, {
        assistantEventHub: hub,
        index,
        nowFn,
      }).catch(() => {});
    }

    const finalRead = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
    return AssistantManageProjectOutputSchema.parse({
      ok: true,
      action: "update_progress",
      workspace: buildAssistantWorkspaceSnapshot({ workspaceId, title, meta: finalRead.meta }),
    });
  }

  // action === "sync_events"：增量拉取、ack（显式标记 assistantConsumed）、并对 delivery_unknown/recorded/未验证可见事件做安全对账（先查 timeline.refetch 再补投，绝不盲重发）
  let reconciledCount = 0;
  if (input.reconcileDelivery) {
    const preRead = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
    const pendingTargets = (preRead.meta.assistantEvents?.events ?? [])
      .filter(
        (e) =>
          e.delivery.status === "delivery_unknown" ||
          e.delivery.receiptUnknown === true ||
          e.delivery.status === "recorded" ||
          (e.delivery.status === "timeline_appended" && !e.delivery.timelineVisibleVerified),
      )
      .map((e) => ({ seq: e.seq, eventId: e.eventId }));

    for (const target of pendingTargets) {
      // 逐条投递前重新读取最新 outbox，严防前序事件等待期间已由自动回传完成的事件被旧快照重复写入（R07）
      const freshRead = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
      const latestOrigin = freshRead.meta.assistantOrigin;
      const latestEvt = freshRead.meta.assistantEvents?.events.find(
        (e) => e.seq === target.seq && e.eventId === target.eventId,
      );
      if (!latestOrigin || !latestEvt) continue;
      if (
        latestEvt.delivery.status !== "delivery_unknown" &&
        latestEvt.delivery.receiptUnknown !== true &&
        latestEvt.delivery.status !== "recorded" &&
        !(latestEvt.delivery.status === "timeline_appended" && !latestEvt.delivery.timelineVisibleVerified)
      ) {
        continue;
      }

      const updated = await deliverAssistantEventToOrigin(
        paseo as unknown as AssistantHostApiLike,
        latestOrigin,
        latestEvt,
        {
          hub,
          nowFn,
          // 取得单飞投递权后再次核对最新 outbox，消除 pre-check 与抢锁之间的竞态
          loadLatestEvent: async () => {
            const latestRead = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
            if (!latestRead.meta.assistantEvents) return undefined;
            return (
              latestRead.meta.assistantEvents.events.find(
                (e) => e.seq === target.seq && e.eventId === target.eventId,
              ) ?? null
            );
          },
          // 回执落盘纳入同一单飞窗口，消除请求返回后至落盘前并发重投窗口
          persistReceipt: async (delivered) => {
            return await withWorkspaceLock(workspaceId, async () => {
              const { handle, meta: fresh } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, {
                strictRefresh: true,
              });
              if (!fresh.assistantEvents) return false;
              const nextOutbox = updateEventInOutbox(fresh.assistantEvents, delivered);
              if (nextOutbox === fresh.assistantEvents) return true;
              const nextMeta: MultiRepoMeta = { ...fresh, assistantEvents: nextOutbox };
              await persistWorkspaceMetaWithRollback(handle, fresh, nextMeta, "assistantManageProject:reconcileEvents");
              index.set(workspaceId, nextMeta);
              return true;
            });
          },
        },
      );
      if (
        updated.delivery.status !== latestEvt.delivery.status ||
        updated.delivery.attempts !== latestEvt.delivery.attempts ||
        updated.delivery.reconciledAt !== latestEvt.delivery.reconciledAt ||
        updated.delivery.timelineVisibleVerified !== latestEvt.delivery.timelineVisibleVerified ||
        updated.delivery.receiptUnknown !== latestEvt.delivery.receiptUnknown
      ) {
        reconciledCount += 1;
      }
    }
  }

  if (typeof input.ackSeq === "number") {
    await withWorkspaceLock(workspaceId, async () => {
      const { handle, meta: fresh } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, {
        strictRefresh: true,
      });
      if (!fresh.assistantEvents) return;
      const nowIso = nowFn().toISOString();
      const clampedAck = Math.min(fresh.assistantEvents.lastSeq, Math.max(fresh.assistantEvents.ackSeq, input.ackSeq!));
      const hasUnmarkedConsumed = fresh.assistantEvents.events.some(
        (evt) => evt.seq <= clampedAck && !evt.delivery.assistantConsumed,
      );
      if (clampedAck === fresh.assistantEvents.ackSeq && !hasUnmarkedConsumed) return;
      const nextEvents = fresh.assistantEvents.events.map((evt) =>
        evt.seq <= clampedAck && !evt.delivery.assistantConsumed
          ? {
              ...evt,
              delivery: {
                ...evt.delivery,
                assistantConsumed: true,
                assistantConsumedAt: nowIso,
              },
            }
          : evt,
      );
      const nextMeta: MultiRepoMeta = {
        ...fresh,
        assistantEvents: {
          ...fresh.assistantEvents,
          ackSeq: clampedAck,
          events: nextEvents,
        },
      };
      await persistWorkspaceMetaWithRollback(handle, fresh, nextMeta, "assistantManageProject:ackEvents");
      index.set(workspaceId, nextMeta);
    });
  }

  // R11：与 assistantQueryWorkspace 复用同一 getPlanningState 版本投影，避免读回持久化旧 verified 覆盖当前 HEAD 结论（不写回宿主 metadata/授权）
  const finalState = await getPlanningState(
    paseo,
    { workspaceId },
    {
      registry: planningRegistry,
      index,
      nowFn,
      assistantEventHub: hub,
      projectsMemoryRootDir: deps.projectsMemoryRootDir,
      ...deps.planningDeps,
    },
  );
  const events = (finalState.meta.assistantEvents?.events ?? []).filter((e) => e.seq > input.sinceSeq);
  return AssistantManageProjectOutputSchema.parse({
    ok: true,
    action: "sync_events",
    workspace: buildAssistantWorkspaceSnapshot({
      workspaceId,
      title,
      meta: finalState.meta,
      notice: finalState.notice,
    }),
    events,
    reconciledCount,
  });
}

/**
 * V2：宿主原生插件订阅处理器（`multi_repo.assistant_watch_events`）：
 * 1. 先实查宿主验证来源助理身份；
 * 2. 回放持久化 Outbox 中 `seq > sinceSeq` 的未消费事件；
 * 3. 挂载 `AssistantEventHub` 实时推送（按来源+可选 workspaceId/taskKey 严格隔离，多项目并发互不串流）。
 */
export async function watchAssistantEvents(
  paseo: AiSessionPlanningPaseoApi,
  rawInput: unknown,
  context: Pick<PluginSubscriptionContext<AssistantProjectEvent>, "push" | "signal">,
  deps: AssistantRouteDeps = {},
): Promise<void> {
  const input: AssistantWatchEventsInput = AssistantWatchEventsInputSchema.parse(rawInput);
  const hub = deps.assistantEventHub ?? defaultAssistantEventHub;

  await verifyAssistantOrigin(
    paseo as unknown as AssistantHostApiLike,
    {
      sourceKind: input.sourceKind,
      hostId: input.hostId,
      assistantSessionId: input.assistantSessionId,
      assistantWorkspaceId: input.assistantWorkspaceId,
    },
    input.workspaceId,
  );

  if (context.signal.aborted) return;

  // 统一回放与实时流的单工作区连续水位（R06）：缺口缓冲等待补齐，保留窗口滑出则从现存最早序号起续发
  const replayCursors = new Map<string, number>();
  const trimmedCursors = new Map<string, number>();
  const livePending = new Map<string, Map<number, AssistantProjectEvent>>();
  const sentEventKeys = new Set<string>();
  const liveQueue: AssistantProjectEvent[] = [];
  let replayDone = false;
  let drainChain: Promise<void> = Promise.resolve();

  const emitSequenced = async (event: AssistantProjectEvent): Promise<void> => {
    if (context.signal.aborted) return;
    const wsId = event.workspaceId;
    const cursor = Math.max(replayCursors.get(wsId) ?? input.sinceSeq, trimmedCursors.get(wsId) ?? input.sinceSeq);
    if (event.seq <= cursor) return;
    if (event.seq > cursor + 1) {
      let pending = livePending.get(wsId);
      if (!pending) {
        pending = new Map();
        livePending.set(wsId, pending);
      }
      if (!pending.has(event.seq) && pending.size < 100) {
        pending.set(event.seq, event);
      }
      return;
    }
    const key = `${wsId}\0${event.eventId}`;
    if (!sentEventKeys.has(key)) {
      await context.push(event);
      if (context.signal.aborted) return;
      sentEventKeys.add(key);
    }
    replayCursors.set(wsId, event.seq);
    const pending = livePending.get(wsId);
    if (!pending) return;
    let currentSeq = event.seq;
    while (!context.signal.aborted) {
      const nextEvt = pending.get(currentSeq + 1);
      if (!nextEvt) break;
      pending.delete(currentSeq + 1);
      const nextKey = `${wsId}\0${nextEvt.eventId}`;
      if (!sentEventKeys.has(nextKey)) {
        await context.push(nextEvt);
        if (context.signal.aborted) {
          pending.set(nextEvt.seq, nextEvt);
          return;
        }
        sentEventKeys.add(nextKey);
      }
      currentSeq = nextEvt.seq;
      replayCursors.set(wsId, currentSeq);
    }
  };

  // 只读补拉同来源同工作区已持久化但漏发的缺口事件（R06）：不持写锁、不重入 hub、严格复核归属防串流
  const loadPersistedMissingEvents: AssistantEventSubscriber["loadPersistedMissingEvents"] = async ({
    workspaceId: targetWsId,
    afterSeq,
    upToSeq,
  }) => {
    if (context.signal.aborted) return null;
    if (input.workspaceId && targetWsId !== input.workspaceId) return null;
    const ref = paseo.workspaces.ref(targetWsId);
    if (typeof ref?.refresh !== "function") return null;
    let refreshed: {
      readonly status?: string | null;
      readonly archivedAt?: string | null;
      readonly archivingAt?: string | null;
      readonly metadata?: Record<string, unknown> | null;
    } | null = null;
    try {
      refreshed = (await ref.refresh()) ?? null;
    } catch {
      return null;
    }
    if (!refreshed || isWorkspaceArchivedLike(refreshed)) return null;
    const parsedMeta = safeParsePersistedMultiRepoMeta(refreshed.metadata);
    if (!parsedMeta.success || !matchesAssistantScope(parsedMeta.data.assistantOrigin, input)) {
      return null;
    }
    const outbox = parsedMeta.data.assistantEvents;
    if (!outbox) return null;
    const sortedWsEvents = [...outbox.events].sort((a, b) => a.seq - b.seq);
    const earliestSeq = sortedWsEvents[0]?.seq;
    const trimmedBeforeSeq =
      typeof earliestSeq === "number" &&
      earliestSeq > afterSeq + 1 &&
      outbox.lastSeq > outbox.events.length &&
      earliestSeq > outbox.lastSeq - outbox.events.length
        ? earliestSeq
        : undefined;
    if (trimmedBeforeSeq !== undefined) {
      const prevTrimmed = trimmedCursors.get(targetWsId) ?? input.sinceSeq;
      if (trimmedBeforeSeq - 1 > prevTrimmed) {
        trimmedCursors.set(targetWsId, trimmedBeforeSeq - 1);
      }
    }
    const events = sortedWsEvents.filter(
      (evt) =>
        evt.workspaceId === targetWsId &&
        evt.hostId === input.hostId &&
        evt.assistantSessionId === input.assistantSessionId &&
        (!input.taskKey || evt.taskKey === input.taskKey) &&
        evt.seq > afterSeq &&
        evt.seq <= upToSeq,
    );
    return {
      events,
      ...(trimmedBeforeSeq !== undefined ? { trimmedBeforeSeq } : {}),
    };
  };

  // 先挂实时订阅并透传 initialSinceSeq 与只读缺口补齐回调，避免首条乱序跳号、发布前读取失败或回放并发丢事件
  const subscriber: AssistantEventSubscriber = {
    sourceKind: input.sourceKind,
    hostId: input.hostId,
    assistantSessionId: input.assistantSessionId,
    ...(input.taskKey ? { taskKey: input.taskKey } : {}),
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    initialSinceSeq: input.sinceSeq,
    loadPersistedMissingEvents,
    push: (evt) => {
      if (!replayDone) {
        liveQueue.push(evt);
        return;
      }
      const next = drainChain.then(() => emitSequenced(evt));
      drainChain = next.catch(() => {});
      return next;
    },
  };
  const unsubscribe = hub.subscribe(subscriber);

  if (context.signal.aborted) {
    unsubscribe();
    return;
  }
  context.signal.addEventListener("abort", unsubscribe, { once: true });

  // 回放持久化 Outbox（支持按单工作区、单 taskKey 或当前来源全部多项目并发订阅）
  try {
    const workspacesToReplay: Array<{ readonly workspaceId: string; readonly meta: MultiRepoMeta }> = [];
    if (input.workspaceId || input.taskKey) {
      const single = await resolveScopedAssistantWorkspace(paseo, input, deps);
      if (single) workspacesToReplay.push({ workspaceId: single.workspaceId, meta: single.meta });
    } else {
      const list = await listActiveAssistantWorkspacesByScope(paseo, {
        sourceKind: input.sourceKind,
        hostId: input.hostId,
        assistantSessionId: input.assistantSessionId,
      });
      for (const item of list) {
        workspacesToReplay.push({ workspaceId: item.workspaceId, meta: item.meta });
      }
    }

    const replayedWorkspaceIds = new Set<string>();
    const replayEvents: AssistantProjectEvent[] = [];
    for (const item of workspacesToReplay) {
      replayedWorkspaceIds.add(item.workspaceId);
      const outbox = item.meta.assistantEvents;
      if (!outbox) {
        replayCursors.set(item.workspaceId, input.sinceSeq);
        continue;
      }
      const sortedWsEvents = [...outbox.events].sort((a, b) => a.seq - b.seq);
      const wsEvents = sortedWsEvents.filter((e) => e.seq > input.sinceSeq);
      // 保留窗口裁切了 [sinceSeq+1 .. wsEvents[0].seq-1] 时前移该工作区起始水位，避免永久等待已丢弃序号
      if (wsEvents.length > 0 && wsEvents[0]!.seq > input.sinceSeq + 1) {
        replayCursors.set(item.workspaceId, wsEvents[0]!.seq - 1);
      } else if (wsEvents.length === 0 && sortedWsEvents.length === 0 && outbox.lastSeq > input.sinceSeq) {
        replayCursors.set(item.workspaceId, outbox.lastSeq);
      } else {
        replayCursors.set(item.workspaceId, input.sinceSeq);
      }
      replayEvents.push(...wsEvents);
    }

    replayEvents.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.seq - b.seq));
    for (const evt of replayEvents) {
      if (context.signal.aborted) break;
      await emitSequenced(evt);
    }

    // 在同一串行队列上冲刷回放期间暂存的实时事件并原子切换 replayDone，防实时事件插队
    const drainLive = drainChain.then(async () => {
      while (liveQueue.length > 0 && !context.signal.aborted) {
        const evt = liveQueue.shift()!;
        await emitSequenced(evt);
      }
      replayDone = true;
    });
    drainChain = drainLive.catch(() => {});
    await drainLive;

    if (context.signal.aborted) {
      unsubscribe();
      context.signal.removeEventListener("abort", unsubscribe);
      return;
    }

    for (const wsId of replayedWorkspaceIds) {
      const wsCursor = replayCursors.get(wsId) ?? input.sinceSeq;
      await hub.seedSubscriberSeq(subscriber, wsId, wsCursor);
    }
  } catch {
    unsubscribe();
    context.signal.removeEventListener("abort", unsubscribe);
    throw new Error("[ASSISTANT_WATCH_REPLAY_FAILED] 初始化助理事件订阅回放失败");
  }
}

function extractWorkspaceListDirectory(ws: unknown): string {
  if (!ws || typeof ws !== "object") {
    throw new Error("[ASSISTANT_ROUTE_DIRECTORY_MISSING] 宿主工作区列表项格式异常，缺少 workspaceDirectory");
  }
  const rec = ws as { readonly workspaceDirectory?: unknown };
  const dir = typeof rec.workspaceDirectory === "string" ? rec.workspaceDirectory.trim() : "";
  if (!dir) {
    throw new Error(
      "[ASSISTANT_ROUTE_DIRECTORY_MISSING] 宿主工作区列表项缺少有效 workspaceDirectory，无法安全续办单仓工作树",
    );
  }
  return dir;
}

function extractCreatedWorkspaceDirectory(ws: unknown): string {
  if (!ws || typeof ws !== "object") {
    throw new Error("[ASSISTANT_ROUTE_DIRECTORY_MISSING] 宿主创建的工作区句柄格式异常，缺少 directory");
  }
  const rec = ws as { readonly directory?: unknown };
  const dir = typeof rec.directory === "string" ? rec.directory.trim() : "";
  if (!dir) {
    throw new Error("[ASSISTANT_ROUTE_DIRECTORY_MISSING] 宿主创建的工作区句柄缺少有效 directory");
  }
  return dir;
}

function assertSingleRepoTaskCompatible(
  existing: { readonly projectId?: string; readonly branch?: string },
  incoming: { readonly projectId?: string; readonly branch?: string },
): void {
  if (existing.projectId && incoming.projectId && existing.projectId !== incoming.projectId) {
    throw new Error(
      `[ASSISTANT_ROUTE_CONFLICT] 同 taskKey 已绑定不同单仓项目（已存在 ${existing.projectId}，传入 ${incoming.projectId}），拒绝误合并或扩权`,
    );
  }
  if (existing.branch && incoming.branch && existing.branch !== incoming.branch) {
    throw new Error(
      `[ASSISTANT_ROUTE_CONFLICT] 同 taskKey 已绑定不同单仓分支（已存在 ${existing.branch}，传入 ${incoming.branch}），拒绝误合并`,
    );
  }
}

async function findActiveSingleRepoAssistantWorkspaceByTaskKey(
  paseo: AiSessionPlanningPaseoApi,
  scope: Pick<AssistantRouteOrigin, "sourceKind" | "hostId" | "assistantSessionId" | "taskKey">,
  options: { readonly requireDirectory?: boolean } = {},
): Promise<{
  readonly workspaceId: string;
  readonly directory: string;
  readonly projectId: string;
  readonly branch?: string;
  readonly baseBranch?: string;
} | null> {
  const listFn = paseo.workspaces?.list as
    | ((opts?: {
        readonly filter?: { readonly includeArchived?: boolean; readonly includeBackground?: boolean };
        readonly page?: { readonly cursor?: string; readonly limit?: number };
      }) => Promise<unknown>)
    | undefined;
  if (typeof listFn !== "function") {
    throw new Error("[ASSISTANT_ROUTE_LIST_UNAVAILABLE] 宿主未提供 workspaces.list，无法完成单仓幂等查重");
  }

  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  for (let pageIndex = 0; pageIndex < MAX_WORKSPACE_LIST_PAGES; pageIndex += 1) {
    const rawPage = await listFn({
      filter: { includeArchived: false, includeBackground: true },
      page: { limit: WORKSPACE_LIST_PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
    });
    const { items, hasMore, nextCursor } = extractWorkspacesPage(rawPage);
    for (const ws of items) {
      if (!ws?.id || isWorkspaceArchivedLike(ws)) continue;
      const md = ws.metadata ?? {};
      if (md["paseo.assistantRoute.routeKind"] !== "single_repo") continue;
      if (
        md["paseo.assistantRoute.sourceKind"] === scope.sourceKind &&
        md["paseo.assistantRoute.hostId"] === scope.hostId &&
        md["paseo.assistantRoute.sessionId"] === scope.assistantSessionId &&
        md["paseo.assistantRoute.taskKey"] === scope.taskKey
      ) {
        const projectId =
          typeof md["paseo.assistantRoute.projectId"] === "string"
            ? (md["paseo.assistantRoute.projectId"] as string)
            : "";
        // R10：真实 SDK workspaces.list() 返回 WorkspaceDescriptorPayload.workspaceDirectory（无 directory）
        const directory = options.requireDirectory ? extractWorkspaceListDirectory(ws) : "";
        return {
          workspaceId: ws.id,
          directory,
          projectId,
          ...(typeof md["paseo.assistantRoute.branch"] === "string"
            ? { branch: md["paseo.assistantRoute.branch"] as string }
            : {}),
          ...(typeof md["paseo.assistantRoute.baseBranch"] === "string"
            ? { baseBranch: md["paseo.assistantRoute.baseBranch"] as string }
            : {}),
        };
      }
    }
    if (!hasMore) return null;
    if (!nextCursor || seenCursors.has(nextCursor)) {
      throw new Error("[ASSISTANT_ROUTE_PAGINATION_BROKEN] 宿主工作区分页游标异常，已中止以避免重复建区");
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  throw new Error("[ASSISTANT_ROUTE_PAGINATION_LIMIT] 宿主工作区分页超过安全上限，已中止以避免重复建区");
}

/**
 * F3：个人助理结构化四路路由统一入口（严禁凭关键词直接触发写仓或任意开工）：
 * 1. `consultation`：普通咨询不建区、不建工作树、不启执行者；
 * 2. `single_repo`：明确单仓且项目已在宿主注册时建独立单仓工作树（不挪动助理聊天区，不自动开工）；项目无法唯一核实时回落空多仓待确认；
 * 3. `multi_repo` / `uncertain`：建独立空多仓并启动只读选仓规划（默认 `assistant_led` 轻主控，`project_led` 仅显式要求），确认前不挂载；
 * 4. `continuation`：严格按 `(sourceKind, hostId, assistantSessionId, taskKey)` 复用既有单仓或多仓工作区，绝不按标题合并且不扩大授权边界。
 */
export async function assistantRouteTask(
  paseo: AiSessionPlanningPaseoApi,
  settings: MultiRepoSettings,
  rawInput: unknown,
  deps: AssistantRouteDeps = {},
): Promise<AssistantRouteTaskOutput> {
  const input: AssistantRouteTaskInput = AssistantRouteTaskInputSchema.parse(rawInput);

  // 所有路由均强制经宿主验证来源助理身份
  const verifiedOrigin = await verifyAssistantOrigin(
    paseo as unknown as AssistantHostApiLike,
    input.origin,
  );
  const normalizedOrigin = normalizeOrigin(
    {
      ...input.origin,
      ...(verifiedOrigin.workspaceId && !input.origin.assistantWorkspaceId
        ? { assistantWorkspaceId: verifiedOrigin.workspaceId }
        : {}),
    },
    deps.createdVia,
    input.ledMode ?? input.origin.ledMode,
  );

  // 路 1：普通咨询严格不建区、不落盘、不派工（无视正文中的任何关键词）
  if (input.routeIntent === "consultation") {
    return AssistantRouteTaskOutputSchema.parse({
      ok: true,
      routeKind: "consultation",
      status: "noop",
      workspaceCreated: false,
      requiresUserConfirmation: false,
      devAuthorizationRequired: false,
      notice: "普通咨询不创建工作区或执行者",
    });
  }

  // 路 4：续办严格按稳定来源 + taskKey 查重复用（单仓或多仓），绝不按标题合并，授权边界不扩大
  if (input.routeIntent === "continuation") {
    const existingMulti = await findActiveAssistantWorkspaceByTaskKey(paseo, normalizedOrigin);
    if (existingMulti) {
      assertNoTaskConflict(
        existingMulti.meta,
        {
          externalIssueId: input.externalIssueId,
          externalIssueIdentifier: input.externalIssueIdentifier,
          ledMode: input.ledMode ?? input.origin.ledMode,
        },
        existingMulti.legacyBindingStatus,
      );
      const queried = await assistantQueryWorkspace(
        paseo,
        {
          sourceKind: normalizedOrigin.sourceKind,
          hostId: normalizedOrigin.hostId,
          assistantSessionId: normalizedOrigin.assistantSessionId,
          assistantWorkspaceId: normalizedOrigin.assistantWorkspaceId,
          workspaceId: existingMulti.workspaceId,
        },
        deps,
      );
      const devAuth = queried.workspace?.projectState?.owner.devAuthorization;
      const devAuthValid =
        devAuth?.status === "authorized" &&
        (!devAuth.scopeDigest || devAuth.verifiedScopeDigest === devAuth.scopeDigest);
      return AssistantRouteTaskOutputSchema.parse({
        ok: true,
        routeKind: "multi_repo",
        status: "reused",
        workspaceCreated: false,
        workspaceId: existingMulti.workspaceId,
        requiresUserConfirmation: queried.workspace?.requiresUserConfirmation ?? false,
        devAuthorizationRequired: !devAuthValid,
        ...(queried.workspace ? { workspace: queried.workspace } : {}),
        notice: "已按稳定来源与 taskKey 复用既有活跃多仓工作区（未扩大授权范围）",
      });
    }
    const existingSingle = await findActiveSingleRepoAssistantWorkspaceByTaskKey(paseo, normalizedOrigin, {
      requireDirectory: true,
    });
    if (existingSingle) {
      return AssistantRouteTaskOutputSchema.parse({
        ok: true,
        routeKind: "single_repo",
        status: "reused",
        workspaceCreated: false,
        workspaceId: existingSingle.workspaceId,
        requiresUserConfirmation: false,
        devAuthorizationRequired: true,
        singleRepo: {
          projectId: existingSingle.projectId,
          directory: existingSingle.directory,
          ...(existingSingle.branch ? { branch: existingSingle.branch } : {}),
          ...(existingSingle.baseBranch ? { baseBranch: existingSingle.baseBranch } : {}),
        },
        notice: "已按稳定来源与 taskKey 复用既有独立单仓工作树（未扩大授权范围）",
      });
    }
    throw new Error(
      "[ASSISTANT_CONTINUATION_NOT_FOUND] 未找到与当前稳定来源和 taskKey 匹配的活跃任务工作区（禁止按标题猜测合并）",
    );
  }

  const routeRegistry = deps.routeRegistry ?? defaultAssistantRouteRegistry;
  const dedupKey = buildAssistantRouteDedupKey(normalizedOrigin);

  // 路 2：明确单仓 -> 进程内按来源 + taskKey 单飞（并拦截与在途/持久化多仓同键冲突），再核验已注册 Git 项目并创建独立单仓工作树
  if (input.routeIntent === "single_repo" && input.singleRepoProjectId) {
    // R09e：未注册单仓内部回落多仓时会同时登记 inFlightPlans，须先匹配 inFlightSingleRepo 并核验兼容性，避免误报外部跨路由冲突
    const existingInFlightSingle = routeRegistry.inFlightSingleRepo.get(dedupKey);
    if (existingInFlightSingle) {
      assertSingleRepoTaskCompatible(existingInFlightSingle, {
        projectId: input.singleRepoProjectId,
        branch: input.branch,
      });
      const existingInFlightPlan = routeRegistry.inFlightPlans.get(dedupKey);
      if (existingInFlightPlan) {
        assertNoTaskConflict(existingInFlightPlan, {
          externalIssueId: input.externalIssueId,
          externalIssueIdentifier: input.externalIssueIdentifier,
          ledMode: input.ledMode ?? input.origin.ledMode,
        });
      }
      const settled = await existingInFlightSingle.promise;
      return AssistantRouteTaskOutputSchema.parse({
        ...settled,
        status: "reused",
        workspaceCreated: false,
      });
    }

    if (routeRegistry.inFlightPlans.has(dedupKey)) {
      throw new Error(
        `[ASSISTANT_ROUTE_CONFLICT] 同 taskKey (${normalizedOrigin.taskKey}) 正在创建多仓工作区，拒绝并行创建单仓工作树或自动扩权`,
      );
    }

    const singleRepoProjectId = input.singleRepoProjectId;
    const runSingle = (async (): Promise<AssistantRouteTaskOutput> => {
      // Q01：跨单多仓同 taskKey 冲突拒绝，不得另建工作区或自动扩权
      const existingMulti = await findActiveAssistantWorkspaceByTaskKey(paseo, normalizedOrigin);
      if (existingMulti) {
        throw new Error(
          `[ASSISTANT_ROUTE_CONFLICT] 同 taskKey (${normalizedOrigin.taskKey}) 已存在活跃多仓工作区 (${existingMulti.workspaceId})，拒绝另建单仓工作树或自动扩权；如需续办请改用 continuation`,
        );
      }

      const existingSingle = await findActiveSingleRepoAssistantWorkspaceByTaskKey(paseo, normalizedOrigin, {
        requireDirectory: true,
      });
      if (existingSingle) {
        assertSingleRepoTaskCompatible(existingSingle, {
          projectId: singleRepoProjectId,
          branch: input.branch,
        });
        return AssistantRouteTaskOutputSchema.parse({
          ok: true,
          routeKind: "single_repo",
          status: "reused",
          workspaceCreated: false,
          workspaceId: existingSingle.workspaceId,
          requiresUserConfirmation: false,
          devAuthorizationRequired: true,
          singleRepo: {
            projectId: existingSingle.projectId,
            directory: existingSingle.directory,
            ...(existingSingle.branch ? { branch: existingSingle.branch } : {}),
            ...(existingSingle.baseBranch ? { baseBranch: existingSingle.baseBranch } : {}),
          },
          notice: "已按稳定来源与 taskKey 复用既有独立单仓工作树",
        });
      }

      const rawProjects = await paseo.projects?.list?.();
      const projectEntries = Array.isArray(rawProjects)
        ? rawProjects
        : rawProjects && typeof rawProjects === "object" && "projects" in rawProjects && Array.isArray(rawProjects.projects)
          ? rawProjects.projects
          : rawProjects && typeof rawProjects === "object" && "entries" in rawProjects && Array.isArray(rawProjects.entries)
            ? rawProjects.entries
            : [];
      const matchedProject = projectEntries.find(
        (entry: { projectKind?: string; projectId?: string; id?: string }) =>
          entry.projectKind === "git" && (entry.projectId === singleRepoProjectId || entry.id === singleRepoProjectId),
      );

      if (matchedProject && typeof paseo.workspaces?.create === "function") {
        const flatMeta = buildFlatAssistantRouteMetadata({ assistantOrigin: normalizedOrigin });
        const createdWs = await paseo.workspaces.create({
          source: {
            kind: "worktree",
            projectId: singleRepoProjectId,
            ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
            ...(input.branch ? { branchName: input.branch } : {}),
          },
          ...(input.title ? { name: input.title } : {}),
          metadata: {
            ...flatMeta,
            "paseo.assistantRoute.routeKind": "single_repo",
            "paseo.assistantRoute.projectId": singleRepoProjectId,
            ...(input.branch ? { "paseo.assistantRoute.branch": input.branch } : {}),
            ...(input.baseBranch ? { "paseo.assistantRoute.baseBranch": input.baseBranch } : {}),
          },
        });
        if (verifiedOrigin.workspaceId && createdWs.id === verifiedOrigin.workspaceId) {
          throw new Error("[ASSISTANT_ORIGIN_WORKSPACE_CONFLICT] 单仓工作树不得复用助理聊天工作区");
        }
        // R10：真实 SDK workspaces.create() 返回工作区句柄，目录字段为 directory（无 workspaceDirectory）
        const createdDirectory = extractCreatedWorkspaceDirectory(createdWs);
        return AssistantRouteTaskOutputSchema.parse({
          ok: true,
          routeKind: "single_repo",
          status: "created",
          workspaceCreated: true,
          workspaceId: createdWs.id,
          requiresUserConfirmation: false,
          devAuthorizationRequired: true,
          singleRepo: {
            projectId: singleRepoProjectId,
            directory: createdDirectory,
            ...(input.branch ? { branch: input.branch } : {}),
            ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
          },
          notice: "已创建独立单仓工作树，未自动派发写执行者",
        });
      }

      // 单仓项目未唯一命中或不支持创建工作树 -> 持有同一单飞槽位内部回落多仓规划（不触发自身互等）
      const plannedFallback = await planWorkspaceVerified(
        paseo,
        settings,
        AssistantPlanWorkspaceInputSchema.parse({
          requirementText: input.requirementText,
          ...(input.title ? { title: input.title } : {}),
          ...(input.slug ? { slug: input.slug } : {}),
          ...(input.plannerProfileIdOverride ? { plannerProfileIdOverride: input.plannerProfileIdOverride } : {}),
          ...(input.externalIssueId ? { externalIssueId: input.externalIssueId } : {}),
          ...(input.externalIssueIdentifier ? { externalIssueIdentifier: input.externalIssueIdentifier } : {}),
          ...(input.externalProjectAlias ? { externalProjectAlias: input.externalProjectAlias } : {}),
          ...(input.releaseOrder ? { releaseOrder: input.releaseOrder } : {}),
          ...(input.mapSnapshotId ? { mapSnapshotId: input.mapSnapshotId } : {}),
          ...(input.seedContext ? { seedContext: input.seedContext } : {}),
          ...(input.ledMode ? { ledMode: input.ledMode } : {}),
          origin: input.origin,
        }),
        verifiedOrigin,
        deps,
        true,
      );
      return AssistantRouteTaskOutputSchema.parse({
        ok: true,
        routeKind: "multi_repo",
        status: plannedFallback.status,
        workspaceCreated: plannedFallback.status === "created",
        workspaceId: plannedFallback.workspaceId,
        requiresUserConfirmation: plannedFallback.requiresUserConfirmation,
        devAuthorizationRequired: plannedFallback.projectState?.owner.devAuthorization.status !== "authorized",
        workspace: plannedFallback,
        ...(plannedFallback.notice ? { notice: plannedFallback.notice } : {}),
      });
    })();

    routeRegistry.inFlightSingleRepo.set(dedupKey, {
      projectId: singleRepoProjectId,
      branch: input.branch,
      promise: runSingle,
    });
    try {
      return await runSingle;
    } finally {
      if (routeRegistry.inFlightSingleRepo.get(dedupKey)?.promise === runSingle) {
        routeRegistry.inFlightSingleRepo.delete(dedupKey);
      }
    }
  }

  // 路 3：跨仓或不确定 -> 建独立空多仓、按需动态匹配，先出候选确认才挂载，默认原 Hermes 轻主控
  const planned = await planWorkspaceVerified(
    paseo,
    settings,
    AssistantPlanWorkspaceInputSchema.parse({
      requirementText: input.requirementText,
      ...(input.title ? { title: input.title } : {}),
      ...(input.slug ? { slug: input.slug } : {}),
      ...(input.plannerProfileIdOverride ? { plannerProfileIdOverride: input.plannerProfileIdOverride } : {}),
      ...(input.externalIssueId ? { externalIssueId: input.externalIssueId } : {}),
      ...(input.externalIssueIdentifier ? { externalIssueIdentifier: input.externalIssueIdentifier } : {}),
      ...(input.externalProjectAlias ? { externalProjectAlias: input.externalProjectAlias } : {}),
      ...(input.releaseOrder ? { releaseOrder: input.releaseOrder } : {}),
      ...(input.mapSnapshotId ? { mapSnapshotId: input.mapSnapshotId } : {}),
      ...(input.seedContext ? { seedContext: input.seedContext } : {}),
      ...(input.ledMode ? { ledMode: input.ledMode } : {}),
      origin: input.origin,
    }),
    verifiedOrigin,
    deps,
    false,
  );

  return AssistantRouteTaskOutputSchema.parse({
    ok: true,
    routeKind: "multi_repo",
    status: planned.status,
    workspaceCreated: planned.status === "created",
    workspaceId: planned.workspaceId,
    requiresUserConfirmation: planned.requiresUserConfirmation,
    devAuthorizationRequired: planned.projectState?.owner.devAuthorization.status !== "authorized",
    workspace: planned,
    ...(planned.notice ? { notice: planned.notice } : {}),
  });
}
