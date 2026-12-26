import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  PaseoAgentCreateOptions,
  PaseoApi,
  PaseoProviderAvailabilityResult,
  PaseoProviderModelsResult,
  PaseoProviderModesResult,
  PaseoProviderSnapshotResult,
  PaseoWorkspaceAgentCreateOptions,
  PaseoWorkspaceCreateOptions,
} from "@getpaseo/client";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import {
  AbandonEmptyWorkspaceInputSchema,
  type AbandonEmptyWorkspaceOutput,
  ApproveAndCommitPlanInputSchema,
  type ApproveAndCommitPlanOutput,
  AssistantEventOutboxSchema,
  type AssistantProjectEvent,
  type BatchProgress,
  type BatchProgressStep,
  CancelBatchAttachInputSchema,
  type CancelBatchAttachOutput,
  type CreateParentForKickoffResult,
  type DevLeadSessionState,
  GetPlanningStateInputSchema,
  type GetPlanningStateOutput,
  type MultiRepoMeta,
  MultiRepoMetaSchema,
  type MultiRepoSettings,
  type PendingPlan,
  type PlanSource,
  PlanSourceSchema,
  type PlanningProgressEvent,
  type PlanningSeedReworkRepo,
  type PlanningSessionState,
  ReleaseOrderSchema,
  type RepoBinding,
  type RepoRole,
  RepoRoleSchema,
  type RepoServiceMeta,
  RepoServiceMetaSchema,
  RequirementContextSchema,
  RetryPlanningSessionInputSchema,
  type RetryPlanningSessionOutput,
  SafeAliasSchema,
  SafeBranchNameSchema,
  SafeSlugSchema,
  StartAiSessionPlanningInputSchema,
  type StartAiSessionPlanningOutput,
  SupplementPlanningRequirementInputSchema,
  type SupplementPlanningRequirementOutput,
  UnlockPlanningSessionInputSchema,
  type UnlockPlanningSessionOutput,
  WatchPlanningProgressInputSchema,
  type WorkspacePlan,
  type WorkspacePlanRepo,
  type WorkspacePlanningPhase,
  detectHasSubstantiveRequirementText,
  isSafePathSegment,
  resolveWorkspacePlanningPhase,
} from "../shared/schema";
import {
  buildBoundedRepoIndex,
  type VerifiedProviderModeTable,
} from "./ai-planner";
import {
  type AssistantEventHub,
  type AssistantHostApiLike,
  appendEventToOutbox,
  buildInitialAssistantProjectState,
  computeDerivedProjectStage,
  computeDevAuthorizationScopeDigest,
  defaultAssistantEventHub,
  deliverAssistantEventToOrigin,
  fetchHostAgentSnapshot,
  isV2ManagedAssistantWorkspace,
  resolveAssistantLedMode,
  syncProjectStateWithRepos,
  updateEventInOutbox,
} from "./assistant-events";
import {
  DEFAULT_P1_ESCALATE_AFTER_SECONDS,
  defaultAttentionClient,
  sanitizeAttentionText,
  type AttentionClient,
  type RuntimeNotificationsLike,
  type RuntimeServerWithNotificationsLike,
} from "./attention-client";
import { cloneRepoToBaseDir, type GitCloneDeps, validateGitUrl } from "./git-clone";
import { expandHomeDir, resolveSafeWorktreeDir, resolveSafeWorkspaceDir, runGit, runGitRaw } from "./git-exec";
import {
  ExternalKickoffError,
  defaultExternalKickoffClient,
  sanitizeKickoffErrorText,
  type ExternalKickoffClient,
} from "./external-kickoff-client";
import { MultiRepoIndex, defaultMultiRepoIndex, emitWorkspaceTopologyChanged } from "./multi-repo-index";
import { hydrateWorkspacePlan, type PlanHydratorDeps } from "./plan-hydrator";
import { type ProjectBrowserDeps, registerProject } from "./project-browser";
import {
  MULTI_REPO_META_FILENAME,
  type ProvisionerAgentListEntry, // 改动原因：引入会话快照类型对齐 ProvisionerPaseoApi["agents"]["ref"] 返回签名
  type ProvisionerPaseoApi,
  type ProvisionerProjectListEntry, // 改动原因：引入项目列表项类型用于窄化 projects.list 返回联合类型
  type ProvisionerWorkspaceHandle,
  RESERVED_ROOT_FILENAMES,
  type WorktreeAttempt,
  archiveWorkspaceWithConfirmation,
  assertValidGitRepo,
  cleanupArchivedMultiRepo,
  createSingleWorktree,
  persistWorkspaceMetaWithRollback,
  readWorkspaceMultiRepoMeta,
  rollbackWorktrees,
  withWorkspaceLock,
  writeManagedAgentsFile,
  writeMetaMirrorFile,
} from "./provisioner";
import { sanitizeRecord, sanitizeSecrets, sanitizeSeedContext } from "./secret-sanitizer";

/**
 * 规划提案工具提交的单个候选仓库结构（由 `multi_repo_submit_plan` 与测试入口传入）。
 */
export interface PlanningProposalRepoInput {
  key?: string;
  selected?: boolean;
  serviceName?: string;
  alias: string;
  sourceKind?: WorkspacePlanRepo["sourceKind"];
  projectId?: string | null;
  repoRoot?: string | null;
  gitUrl?: string | null;
  branchMode?: WorkspacePlanRepo["branchMode"];
  baseBranch?: string | null;
  branch?: string;
  reason?: string;
  role?: RepoRole;
  serviceMeta?: RepoServiceMeta;
}

/**
 * 规划提案提交通用载荷结构。
 */
export interface SubmitPlanningProposalInput {
  summary?: string;
  warnings?: string[];
  releaseOrder?: string[];
  mapSnapshotId?: string;
  planSource: PlanSource;
  queriedTools?: string[];
  fallbackReason?: string;
  repos: PlanningProposalRepoInput[];
}

/**
 * MRA-002 会话规划编排器依赖的最小宿主 Paseo API 接口。
 * 保持与真实 `@getpaseo/client` `PaseoApi` 及 `ProvisionerPaseoApi` 兼容，同时允许单测注入精简桩对象。
 */
export interface AiSessionPlanningPaseoApi extends Omit<ProvisionerPaseoApi, "agents"> {
  readonly config?: {
    get?(): Promise<{
      readonly config?: {
        readonly agentProfiles?: ReadonlyArray<{
          readonly id: string;
          readonly provider: string;
          readonly model?: string | null;
          readonly modeId?: string | null;
          readonly thinkingOptionId?: string | null;
          readonly options?: Record<string, unknown> | null;
        }>;
      } | null;
    }>;
  };
  readonly providers?: {
    listAvailable?(): Promise<PaseoProviderAvailabilityResult>;
    listModes?(provider: string): Promise<PaseoProviderModesResult>;
    listModels?(provider: string): Promise<PaseoProviderModelsResult>;
    snapshot?(): Promise<PaseoProviderSnapshotResult>;
  };
  readonly agents?: Omit<NonNullable<ProvisionerPaseoApi["agents"]>, "ref"> & {
    create?(options: PaseoAgentCreateOptions & { workspaceId?: string }): Promise<{
      readonly id: string;
      send?(
        message: string,
        opts?: { messageId?: string; activeTurnBehavior?: "interrupt" | "steer" | "queue" },
      ): Promise<unknown>;
    }>;
    ref?(agentId: string): {
      send?(
        message: string,
        opts?: { messageId?: string; activeTurnBehavior?: "interrupt" | "steer" | "queue" },
      ): Promise<unknown>;
      archive?(): Promise<unknown>;
      // 兼容 @getpaseo/client@0.18.1 PaseoAgentHandle.setMetadata（top-level null 删除键；该版本未提供 agent setLabel/update）
      setMetadata?(patch: Record<string, unknown>): Promise<unknown>;
      // 改动原因：保持与 ProvisionerPaseoApi["agents"]["ref"] 的 refresh 返回类型兼容，消除 TS2345 不可赋值报错
      refresh?(): Promise<
        | ProvisionerAgentListEntry
        | { readonly agent?: ProvisionerAgentListEntry | null }
        | null
      >;
      readonly timeline?: {
        append?(item: {
          readonly type: "plugin";
          readonly id: string;
          readonly kind: string;
          readonly version: number;
          readonly data: Record<string, unknown>;
        }): Promise<{ readonly seq?: number; readonly epoch?: string } | void>;
        refetch?(opts?: {
          readonly direction?: "tail" | "before" | "after";
          readonly limit?: number;
        }): Promise<{
          readonly entries?: ReadonlyArray<Record<string, unknown>>;
          readonly items?: ReadonlyArray<Record<string, unknown>>;
        }>;
      };
    };
  };
}

/**
 * 进程内活跃后台建仓任务状态。
 */
export interface ActiveBatchTask {
  readonly txnId: string;
  readonly workspaceId: string;
  readonly abortController: AbortController;
  readonly attempts: WorktreeAttempt[];
  promise: Promise<void>;
}

export type PlanningProgressListener = (event: PlanningProgressEvent) => void;

/**
 * MRA-002 务实瘦身版进程内注册表：
 * 仅使用内存 `activeBatchTasks` Map + `progressListeners` Map + 工作区锁，
 * 不维护任何本地事务日志文件（遵循 `SCOPE-MVP-SLIM.md`）。
 */
export const PROJECT_LEAD_CLEANUP_UNCONFIRMED_CODE = "[PROJECT_LEAD_CLEANUP_UNCONFIRMED]";

export interface UnconfirmedDevLeadRecord {
  readonly agentId: string;
  readonly replacedAgentId?: string;
  readonly createdAt?: string;
  readonly initialPromptMessageId?: string;
  readonly error: string;
}

export function isUnconfirmedCleanupDevLead(devLead: DevLeadSessionState | undefined): boolean {
  return Boolean(devLead?.agentId?.trim() && devLead.error?.includes(PROJECT_LEAD_CLEANUP_UNCONFIRMED_CODE));
}

/** R03：判断持久态中的无 ID creating 占位是否已在当前进程确认回收清理（仅因清占位落盘失败残留）。 */
export function isConfirmedClearedCreatingReservation(
  workspaceId: string,
  devLead: DevLeadSessionState | undefined,
  registry: AiSessionPlanningRegistry,
): boolean {
  return Boolean(
    devLead?.status === "creating" &&
      !devLead.agentId &&
      Boolean(devLead.createdAt) &&
      !registry.activeDevLeadCreates.has(workspaceId) &&
      registry.clearedCreatingLeadReservations.get(workspaceId) === devLead.createdAt,
  );
}

function createPlanningSilentDeferred<T>(): {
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
  promise.catch(() => {});
  return { promise, resolve, reject };
}

/**
 * 严格按 SDK 契约确认会话归档结果：仅当宿主 `archive()` 正常返回且含非空 `archivedAt` 且无 `error` 时才判为已确认回收。
 */
export async function archiveAgentWithConfirmation(
  paseo: {
    readonly agents?: {
      ref?(targetId: string): { archive?(): Promise<unknown> };
    };
  },
  agentId?: string | null,
): Promise<{ readonly confirmed: boolean; readonly error?: string }> {
  const id = typeof agentId === "string" ? agentId.trim() : "";
  if (!id) return { confirmed: false, error: "缺少待回收会话 ID" };
  const refFn = paseo.agents?.ref;
  if (typeof refFn !== "function") {
    return { confirmed: false, error: "宿主未暴露 agents.ref()，无法确认回收" };
  }
  const handle = refFn(id);
  if (typeof handle?.archive !== "function") {
    return { confirmed: false, error: "宿主未暴露 agents.ref().archive()，无法确认回收" };
  }
  try {
    const result = await handle.archive();
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      return { confirmed: false, error: "宿主 archive() 未返回有效回执" };
    }
    const rec = result as { archivedAt?: unknown; error?: unknown };
    if (typeof rec.error === "string" && rec.error.trim().length > 0) {
      return { confirmed: false, error: sanitizeErrorText(rec.error) };
    }
    if (typeof rec.archivedAt !== "string" || rec.archivedAt.trim().length === 0) {
      return { confirmed: false, error: "宿主 archive() 回执缺少 archivedAt 时间戳" };
    }
    return { confirmed: true };
  } catch (err) {
    return { confirmed: false, error: sanitizeErrorText(err) };
  }
}

export class AiSessionPlanningRegistry {
  readonly activeBatchTasks = new Map<string, ActiveBatchTask>();
  /** 进程内正在后台创建只读规划会话的工作区集合，防止启动中点击重试造成双建（CR P1-2）。 */
  readonly activePlanningCreates = new Set<string>();
  /** 进程内正在创建或对账补发 project_led 独立开发主控 Lead 的在途占位表，供 authorize_dev 与 retryPlanningSession 共享互斥去重（S5/R03）。 */
  readonly activeDevLeadCreates = new Map<string, { readonly scopeDigest?: string; readonly promise: Promise<MultiRepoMeta> }>();
  /** R03：落盘失败或漂移后宿主未确认回收的主控会话 ID 台账，核对回收前禁止再建第二主控。 */
  readonly unconfirmedDevLeadAgents = new Map<string, UnconfirmedDevLeadRecord>();
  /** R03：已确认归档但清理 creating 占位落盘失败的占位时间戳（workspaceId -> createdAt），防卡死并允许安全恢复。 */
  readonly clearedCreatingLeadReservations = new Map<string, string>();
  readonly progressListeners = new Map<string, Set<PlanningProgressListener>>();
  private disposed = false;

  get isDisposed(): boolean {
    return this.disposed;
  }

  subscribe(workspaceId: string, listener: PlanningProgressListener): () => void {
    let set = this.progressListeners.get(workspaceId);
    if (!set) {
      set = new Set();
      this.progressListeners.set(workspaceId, set);
    }
    set.add(listener);
    return () => {
      const existing = this.progressListeners.get(workspaceId);
      if (!existing) return;
      existing.delete(listener);
      if (existing.size === 0) {
        this.progressListeners.delete(workspaceId);
      }
    };
  }

  emit(event: PlanningProgressEvent): void {
    const listeners = this.progressListeners.get(event.workspaceId);
    if (!listeners || listeners.size === 0) return;
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // 单个订阅者异常不影响其余订阅推送与主流程状态流转
      }
    }
  }

  disposeAll(): void {
    this.disposed = true;
    for (const task of this.activeBatchTasks.values()) {
      task.abortController.abort();
    }
    this.activeBatchTasks.clear();
    this.activePlanningCreates.clear();
    this.activeDevLeadCreates.clear();
    this.unconfirmedDevLeadAgents.clear();
    this.clearedCreatingLeadReservations.clear();
    this.progressListeners.clear();
  }
}

export const defaultAiSessionPlanningRegistry = new AiSessionPlanningRegistry();

const PENDING_EXTERNAL_ISSUE_TTL_MS = 30 * 60 * 1000;
const MAX_PENDING_EXTERNAL_ISSUES = 200;

interface PendingCreatedExternalIssue {
  readonly workspaceId: string;
  readonly projectAlias: string;
  readonly result: CreateParentForKickoffResult;
  readonly createdAtMs: number;
}

/**
 * 进程内按幂等键索引的有界待提交父单暂存（CR P1-1）：
 * 若外部 createParentForKickoff 已成功但紧随其后的本地双写失败抛错，
 * 重试同 planVersion 时在工作区锁内直接复用该父单结果，避免重复建单；
 * 成功完成 persistWorkspaceMetaWithRollback 后立即删除，过期或超容量时自动淘汰。
 */
const pendingCreatedExternalIssues = new Map<string, PendingCreatedExternalIssue>();

function prunePendingCreatedExternalIssues(nowMs: number): void {
  for (const [key, entry] of pendingCreatedExternalIssues) {
    if (nowMs - entry.createdAtMs > PENDING_EXTERNAL_ISSUE_TTL_MS) {
      pendingCreatedExternalIssues.delete(key);
    }
  }
  while (pendingCreatedExternalIssues.size > MAX_PENDING_EXTERNAL_ISSUES) {
    const oldestKey = pendingCreatedExternalIssues.keys().next().value;
    if (oldestKey === undefined) break;
    pendingCreatedExternalIssues.delete(oldestKey);
  }
}

function buildKickoffIdempotencyKey(workspaceId: string, planVersion: number): string {
  const rawKey = `kickoff:${workspaceId}:v${planVersion}`;
  if (/^[A-Za-z0-9:._-]{4,128}$/.test(rawKey)) {
    return rawKey;
  }
  return `kickoff:${crypto.createHash("sha256").update(rawKey).digest("hex").slice(0, 32)}`;
}

/**
 * 编排模块可选依赖与测试 DI 接缝。
 */
export interface AiSessionPlanningDeps {
  registry?: AiSessionPlanningRegistry;
  index?: MultiRepoIndex;
  verifiedProviderModes?: VerifiedProviderModeTable;
  gitCloneDeps?: GitCloneDeps;
  projectBrowserDeps?: ProjectBrowserDeps;
  hydratorDeps?: Partial<PlanHydratorDeps>;
  externalKickoffClient?: ExternalKickoffClient;
  notifications?: RuntimeServerWithNotificationsLike | RuntimeNotificationsLike | null;
  attentionClient?: AttentionClient;
  attentionBridgeDir?: string;
  assistantEventHub?: AssistantEventHub;
  projectsMemoryRootDir?: string;
  /** 仅限经服务端 verifyAssistantOrigin 核验后的受信任内部通道传入，严禁由公开 RPC/旧桥接 rawInput 透传（S4）。 */
  verifiedAssistantOrigin?: NonNullable<MultiRepoMeta["assistantOrigin"]>;
  nowFn?: () => Date;
  /** 仅测试使用：每个子仓处理前的钩子，用于稳定复现后台任务运行中取消或并发竞态。 */
  onBeforeRepoAttachForTest?: (alias: string, index: number) => Promise<void>;
}

function buildProposalReadyDedupKey(workspaceId: string, planVersion: number): string {
  return `proposal_ready:${workspaceId}:v${planVersion}`;
}

class BatchCancelledError extends Error {
  constructor(message = "后台建仓任务已取消") {
    super(message);
    this.name = "BatchCancelledError";
  }
}

function sanitizeErrorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "未知错误");
  return sanitizeSecrets(raw).slice(0, 1000);
}

/**
 * 构造同步写入 `workspace.metadata` 与 `agent.metadata` 顶层的扁平 `external.*` 元数据键。
 * 保证经 `claim-bridge` 接单与经开工确认卡原子建单两条路径元数据完全一致。
 */
export function buildFlatExternalMetadata(
  meta: Pick<
    MultiRepoMeta,
    "externalIssueId" | "externalIssueIdentifier" | "externalProjectAlias" | "externalDevMode"
  >,
): Record<string, string> {
  const flat: Record<string, string> = {};
  if (meta.externalIssueId) flat["external.issueId"] = meta.externalIssueId;
  if (meta.externalIssueIdentifier) flat["external.issueIdentifier"] = meta.externalIssueIdentifier;
  if (meta.externalProjectAlias) flat["external.projectAlias"] = meta.externalProjectAlias;
  if (meta.externalDevMode) {
    flat["external.devMode"] = meta.externalDevMode;
  } else if (meta.externalIssueId) {
    flat["external.devMode"] = "human";
  }
  return flat;
}

/**
 * 构造同步写入 `workspace.metadata` 与规划/Lead `agent.metadata` 顶层的个人助理路由关联键：
 * - 标记 `paseo.taskTrack = "rd"`，避免多仓研发工作区被误认作助理默认聊天区；
 * - 写入只读 `paseo.assistantRoute.*` 关联 host/助理会话/任务键，绝不写 `paseo.assistantOwner` / `parentAgentId` 以防污染默认主会话或隐藏规划会话。
 */
export function buildFlatAssistantRouteMetadata(
  meta: Pick<MultiRepoMeta, "assistantOrigin">,
): Record<string, string> {
  const origin = meta.assistantOrigin;
  if (!origin) return {};
  const flat: Record<string, string> = {
    "paseo.taskTrack": "rd",
    "paseo.assistantRoute.sourceKind": origin.sourceKind,
    "paseo.assistantRoute.hostId": origin.hostId,
    "paseo.assistantRoute.sessionId": origin.assistantSessionId,
    "paseo.assistantRoute.taskKey": origin.taskKey,
  };
  if (origin.assistantWorkspaceId) {
    flat["paseo.assistantRoute.workspaceId"] = origin.assistantWorkspaceId;
  }
  if (origin.parentTurnId) {
    flat["paseo.assistantRoute.parentTurnId"] = origin.parentTurnId;
  }
  if (origin.createdVia) {
    flat["paseo.assistantRoute.createdVia"] = origin.createdVia;
  }
  if (origin.ledMode) {
    flat["paseo.assistantRoute.ledMode"] = origin.ledMode;
  }
  return flat;
}

/**
 * 锁外投递已持久化的 V2 助理事件，并按需把投递结果回写至 Outbox（全链路 fail-open，绝不发 DC）。
 */
export async function deliverAndPersistAssistantEvent(
  paseo: AiSessionPlanningPaseoApi,
  workspaceId: string,
  meta: MultiRepoMeta,
  event: AssistantProjectEvent,
  deps: Pick<AiSessionPlanningDeps, "assistantEventHub" | "index" | "nowFn"> = {},
): Promise<AssistantProjectEvent> {
  if (!meta.assistantOrigin) return event;
  const index = deps.index ?? defaultMultiRepoIndex;
  return await deliverAssistantEventToOrigin(
    paseo as unknown as AssistantHostApiLike,
    meta.assistantOrigin,
    event,
    {
      hub: deps.assistantEventHub ?? defaultAssistantEventHub,
      nowFn: deps.nowFn,
      // 取得单飞投递权后核对最新 outbox，防止延迟自动投递在 sync_events 完成后重复写入（R07）
      loadLatestEvent: async () => {
        const { meta: fresh } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, {
          strictRefresh: true,
        });
        if (!fresh.assistantEvents) return undefined;
        return (
          fresh.assistantEvents.events.find(
            (e) => e.seq === event.seq && e.eventId === event.eventId,
          ) ?? null
        );
      },
      // 将回执落盘纳入同一单飞窗口，消除请求返回后到状态持久化前并发 sync_events 二次 append
      persistReceipt: async (delivered) => {
        return await withWorkspaceLock(workspaceId, async () => {
          const { handle, meta: fresh } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, {
            strictRefresh: true,
          });
          if (!fresh.assistantEvents) return false;
          const nextOutbox = updateEventInOutbox(fresh.assistantEvents, delivered);
          if (nextOutbox === fresh.assistantEvents) return true;
          const updated: MultiRepoMeta = {
            ...fresh,
            assistantEvents: nextOutbox,
          };
          await persistWorkspaceMetaWithRollback(handle, fresh, updated, "assistantEvent:deliveryReceipt");
          index.set(workspaceId, updated);
          return true;
        });
      },
    },
  );
}

function buildRollbackFlatExternalPatch(
  prevMeta: Pick<
    MultiRepoMeta,
    "externalIssueId" | "externalIssueIdentifier" | "externalProjectAlias" | "externalDevMode"
  >,
  nextFlatPatch: Record<string, string>,
): Record<string, unknown> | undefined {
  const keys = Object.keys(nextFlatPatch);
  if (keys.length === 0) return undefined;
  const prevFlat = buildFlatExternalMetadata(prevMeta);
  const rollback: Record<string, unknown> = {};
  for (const key of keys) {
    rollback[key] = prevFlat[key] ?? null;
  }
  return rollback;
}

function deriveTitleFromRequirement(requirementText: string): string {
  const lines = requirementText
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .filter(Boolean);
  const first = lines[0] ?? "";
  const strippedUrl = first.replace(/https?:\/\/\S+/gi, "").trim();
  const candidate = strippedUrl || first;
  if (!candidate) return "AI 多仓规划工作区";
  return candidate.length > 60 ? `${candidate.slice(0, 57)}...` : candidate;
}

function deriveSlugFromTitle(title: string, now: Date): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "");
  const suffix = now.getTime().toString(36).slice(-5);
  const raw = ascii.length >= 3 ? `${ascii.slice(0, 48)}-${suffix}` : `ai-plan-${suffix}`;
  const parsed = SafeSlugSchema.safeParse(raw);
  return parsed.success ? parsed.data : `ai-plan-${suffix}`;
}

function buildIndexedSlugCandidate(baseSlug: string, attempt: number): string {
  if (attempt === 0) return baseSlug;
  const suffix = `-${attempt + 1}`;
  const head = baseSlug.slice(0, Math.max(1, 64 - suffix.length)).replace(/-+$/, "") || "ai-plan";
  return `${head}${suffix}`;
}

interface ResolvedSessionConfig {
  provider: string;
  modeId?: string;
  thinkingOptionId?: string;
  options?: Record<string, unknown>;
}

function pickSelectableModelId(
  models: ReadonlyArray<{ id: string; isDefault?: boolean; isSelectable?: boolean }> | undefined,
): string | null {
  if (!models || models.length === 0) return null;
  const preferredDefault = models.find((m) => m.isDefault === true && m.isSelectable !== false && m.id.trim().length > 0);
  if (preferredDefault) return preferredDefault.id.trim();
  const firstSelectable = models.find((m) => m.isSelectable !== false && m.id.trim().length > 0);
  if (firstSelectable) return firstSelectable.id.trim();
  const firstAny = models.find((m) => m.id.trim().length > 0);
  return firstAny ? firstAny.id.trim() : null;
}

async function resolveProviderModelSpec(
  paseo: AiSessionPlanningPaseoApi,
  providerId: string,
  explicitModel?: string | null,
): Promise<string> {
  const cleanProvider = providerId.trim();
  const cleanExplicit = explicitModel?.trim() ?? "";
  if (cleanExplicit) {
    return cleanExplicit.startsWith(`${cleanProvider}/`) ? cleanExplicit : `${cleanProvider}/${cleanExplicit}`;
  }
  if (cleanProvider.includes("/")) return cleanProvider;

  if (typeof paseo.providers?.listModels === "function") {
    const res = await paseo.providers.listModels(cleanProvider).catch(() => null);
    const picked = pickSelectableModelId(res?.models);
    if (picked) return picked.startsWith(`${cleanProvider}/`) ? picked : `${cleanProvider}/${picked}`;
  }

  if (typeof paseo.providers?.snapshot === "function") {
    const snap = await paseo.providers.snapshot().catch(() => null);
    const entry = snap?.entries?.find((e) => e.provider === cleanProvider);
    const picked = pickSelectableModelId(entry?.models);
    if (picked) return picked.startsWith(`${cleanProvider}/`) ? picked : `${cleanProvider}/${picked}`;
  }

  return cleanProvider;
}

async function listProfilesSafe(paseo: AiSessionPlanningPaseoApi) {
  // 改动原因：Paseo 0.18.1 SDK 无 profiles.list，统一改由 config.get().config.agentProfiles 读取（CR P1-3）
  const res = await paseo.config?.get?.().catch(() => null);
  const profiles = res?.config?.agentProfiles;
  return Array.isArray(profiles) ? profiles : [];
}

/**
 * 为需求规划会话解析 Provider/Profile 与完整 `provider/model`，直接沿用所选 Profile 自身权限配置（不再强锁 `plan`/`read-only`）。
 * 优先顺序：`profileIdOverride` -> `settings.ai.plannerProfileId` -> `settings.ai.leadProfileId` -> 首个可用 Profile -> 首个可用 Provider。
 */
async function resolveReadonlyPlanningAgentConfig(
  paseo: AiSessionPlanningPaseoApi,
  settings: MultiRepoSettings,
  profileIdOverride?: string,
  _verifiedProviderModes?: VerifiedProviderModeTable,
): Promise<ResolvedSessionConfig> {
  const availRes = await paseo.providers?.listAvailable?.().catch(() => null);
  const hasExplicitAvailability = Array.isArray(availRes?.providers);
  const availableProviders = (availRes?.providers ?? []).filter((p) => p.available !== false);
  const availableSet = new Set(availableProviders.map((p) => p.provider.trim()));
  const isProviderAllowed = (provider: string) =>
    hasExplicitAvailability ? availableSet.has(provider.trim()) : true;

  const profiles = await listProfilesSafe(paseo);
  const preferredIds = [
    profileIdOverride?.trim(),
    settings.ai.plannerProfileId?.trim(),
    settings.ai.leadProfileId?.trim(),
  ].filter((id): id is string => Boolean(id));

  for (const preferredId of preferredIds) {
    const matched = profiles.find((p) => p.id === preferredId);
    if (matched && isProviderAllowed(matched.provider)) {
      const providerSpec = await resolveProviderModelSpec(paseo, matched.provider.trim(), matched.model);
      return {
        provider: providerSpec,
        ...(matched.modeId ? { modeId: matched.modeId } : {}),
        ...(matched.thinkingOptionId ? { thinkingOptionId: matched.thinkingOptionId } : {}),
        ...(matched.options ? { options: matched.options } : {}),
      };
    }
  }

  const fallbackProf = profiles.find((p) => isProviderAllowed(p.provider));
  if (fallbackProf) {
    const providerSpec = await resolveProviderModelSpec(paseo, fallbackProf.provider.trim(), fallbackProf.model);
    return {
      provider: providerSpec,
      ...(fallbackProf.modeId ? { modeId: fallbackProf.modeId } : {}),
      ...(fallbackProf.thinkingOptionId ? { thinkingOptionId: fallbackProf.thinkingOptionId } : {}),
      ...(fallbackProf.options ? { options: fallbackProf.options } : {}),
    };
  }

  if (availableProviders.length > 0) {
    const firstProv = availableProviders[0]!;
    const providerSpec = await resolveProviderModelSpec(paseo, firstProv.provider.trim(), null);
    return { provider: providerSpec };
  }

  throw new Error("当前宿主没有可用的 AI Provider，无法启动需求规划会话");
}

/**
 * 为建仓完成后的正常可写开发 Lead 会话解析 Provider/Profile 与完整 `provider/model`。
 */
async function resolveDevLeadAgentConfig(
  paseo: AiSessionPlanningPaseoApi,
  settings: MultiRepoSettings,
  profileIdOverride?: string,
): Promise<ResolvedSessionConfig> {
  const availRes = await paseo.providers?.listAvailable?.().catch(() => null);
  const hasExplicitAvailability = Array.isArray(availRes?.providers);
  const availableProviders = (availRes?.providers ?? []).filter((p) => p.available !== false);
  const availableSet = new Set(availableProviders.map((p) => p.provider.trim()));
  const isProviderAllowed = (provider: string) =>
    hasExplicitAvailability ? availableSet.has(provider.trim()) : true;

  const profiles = await listProfilesSafe(paseo);
  const preferredId = profileIdOverride?.trim() || settings.ai.leadProfileId?.trim() || null;

  if (preferredId) {
    const prof = profiles.find((p) => p.id === preferredId);
    if (prof && isProviderAllowed(prof.provider)) {
      const providerSpec = await resolveProviderModelSpec(paseo, prof.provider.trim(), prof.model);
      return {
        provider: providerSpec,
        ...(prof.modeId ? { modeId: prof.modeId } : {}),
        ...(prof.thinkingOptionId ? { thinkingOptionId: prof.thinkingOptionId } : {}),
        ...(prof.options ? { options: prof.options } : {}),
      };
    }
  }

  if (profiles.length > 0) {
    const fallbackProf = profiles.find((p) => isProviderAllowed(p.provider));
    if (fallbackProf) {
      const providerSpec = await resolveProviderModelSpec(paseo, fallbackProf.provider.trim(), fallbackProf.model);
      return {
        provider: providerSpec,
        ...(fallbackProf.modeId ? { modeId: fallbackProf.modeId } : {}),
        ...(fallbackProf.thinkingOptionId ? { thinkingOptionId: fallbackProf.thinkingOptionId } : {}),
        ...(fallbackProf.options ? { options: fallbackProf.options } : {}),
      };
    }
  }

  if (availableProviders.length > 0) {
    const firstProv = availableProviders[0]!;
    const providerSpec = await resolveProviderModelSpec(paseo, firstProv.provider.trim(), null);
    return { provider: providerSpec };
  }

  throw new Error("当前宿主没有可用的 AI Provider，无法创建开发 Lead 会话");
}

function isReworkRepoFailed(item: PlanningSeedReworkRepo): boolean {
  return item.isFailed === true || item.status?.trim().toLowerCase() === "failed";
}

function normalizeReworkRepoName(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const withoutTrail = trimmed.replace(/[\\/]+$/, "");
  const sepIdx = Math.max(
    withoutTrail.lastIndexOf("/"),
    withoutTrail.lastIndexOf("\\"),
    withoutTrail.lastIndexOf(":"),
  );
  const segment = (sepIdx >= 0 ? withoutTrail.slice(sepIdx + 1) : withoutTrail)
    .replace(/\.git$/i, "")
    .trim()
    .toLowerCase();
  return segment || null;
}

/**
 * 确定性返工原分支纠偏：
 * 将命中 `seedContext.reworkRepos` 且非 `reference` 角色的提案候选仓无条件收敛至 `branchMode: "checkout-branch"` + 原 `featureBranch`，
 * 并在 `baseBranch` 缺省时回填 `matched.baseBranch ?? null`，防止模型漏填、沿用 `"branch-off"` 或在 `"checkout-branch"` 中填错/幻觉分支名。
 * 仅在提案提交阶段（`submitPlanningProposal`）生效，用户在规划面板后续手工覆写提交（`approveAndCommitPlan`）时不受覆盖。
 */
export function applyReworkRepoBranchDefaults(
  repos: readonly WorkspacePlanRepo[],
  reworkRepos?: readonly PlanningSeedReworkRepo[],
  _opts?: { readonly defaultAutoBranch?: string },
): WorkspacePlanRepo[] {
  if (!reworkRepos || reworkRepos.length === 0) {
    return [...repos];
  }

  const reworkMap = new Map<string, PlanningSeedReworkRepo>();
  for (const item of reworkRepos) {
    const key = normalizeReworkRepoName(item.repo);
    if (!key) continue;
    const existing = reworkMap.get(key);
    if (!existing || (isReworkRepoFailed(item) && !isReworkRepoFailed(existing))) {
      reworkMap.set(key, item);
    }
  }
  if (reworkMap.size === 0) {
    return [...repos];
  }

  return repos.map((repo) => {
    if (repo.role === "reference") {
      return repo;
    }

    const candidates = [repo.alias, repo.serviceName, repo.repoRoot, repo.gitUrl];
    let matched: PlanningSeedReworkRepo | undefined;
    for (const candidate of candidates) {
      const key = normalizeReworkRepoName(candidate);
      if (key && reworkMap.has(key)) {
        matched = reworkMap.get(key);
        break;
      }
    }
    if (!matched) {
      return repo;
    }

    const resolvedBaseBranch =
      repo.baseBranch?.trim() || matched.baseBranch?.trim() || null;
    const proposedBranchMode = repo.branchMode;
    const proposedBranch = repo.branch?.trim() || null;
    const didCorrect =
      proposedBranchMode !== "checkout-branch" || proposedBranch !== matched.featureBranch;

    const { reworkAutoCorrected: _prevAutoCorrected, ...restRepo } = repo;
    void _prevAutoCorrected;

    return {
      ...restRepo,
      branchMode: "checkout-branch",
      branch: matched.featureBranch,
      baseBranch: resolvedBaseBranch,
      ...(didCorrect
        ? {
            reworkAutoCorrected: {
              proposedBranchMode,
              proposedBranch,
              correctedBranch: matched.featureBranch,
            },
          }
        : {}),
    };
  });
}

export async function buildPlanningInitialPrompt(
  paseo: AiSessionPlanningPaseoApi,
  settings: MultiRepoSettings,
  meta: MultiRepoMeta,
): Promise<string> {
  const projectsRes = (await paseo.projects?.list?.().catch(() => ({ projects: [] }))) ?? { projects: [] };
  // 改动原因：兼容 ProvisionerPaseoApi["projects"]["list"] 返回数组、{ projects } 或 { entries } 的联合形状并归一化为必填字段
  const rawProjects: readonly ProvisionerProjectListEntry[] = Array.isArray(projectsRes)
    ? projectsRes
    : ((projectsRes as { readonly projects?: readonly ProvisionerProjectListEntry[] }).projects ??
        (projectsRes as { readonly entries?: readonly ProvisionerProjectListEntry[] }).entries ??
        []);
  const projectList = rawProjects.flatMap((p) => {
    const projectId = p.projectId ?? p.id;
    const projectRootPath = p.projectRootPath ?? p.rootPath;
    if (!projectId || !projectRootPath) return [];
    const kind: "directory" | "git" | "non_git" | undefined =
      p.projectKind === "directory" || p.projectKind === "git" || p.projectKind === "non_git"
        ? p.projectKind
        : undefined;
    return [
      {
        projectId,
        projectDisplayName: p.projectDisplayName ?? p.displayName ?? undefined,
        projectRootPath,
        projectKind: kind,
      },
    ];
  });
  const repoIndex = buildBoundedRepoIndex({
    projects: projectList,
    repoSets: settings.repositorySets,
    localScanDirs: settings.ai.localScanDirs,
    serviceCatalog: settings.ai.serviceCatalog,
    plannerInstructions: settings.ai.plannerInstructions,
  });

  const requirementParts = [meta.originalRequirementText ?? ""];
  if (meta.supplementedRequirementText) {
    requirementParts.push(`## 用户补充需求说明\n${meta.supplementedRequirementText}`);
  }

  const seedLines: string[] = [];
  if (meta.externalIssueIdentifier || meta.externalIssueId || meta.externalProjectAlias) {
    const parts = [
      meta.externalIssueIdentifier ? `工单号=${meta.externalIssueIdentifier}` : "",
      meta.externalIssueId ? `工单ID=${meta.externalIssueId}` : "",
      meta.externalProjectAlias ? `项目=${meta.externalProjectAlias}` : "",
    ].filter(Boolean);
    seedLines.push(`- 关联外部工单：${parts.join("，")}`);
  }
  if (meta.seedContext?.domain) {
    seedLines.push(`- 业务域：${meta.seedContext.domain}`);
  }
  if (meta.seedContext?.projectResources && meta.seedContext.projectResources.length > 0) {
    seedLines.push(`- 项目底仓/资源清单：${meta.seedContext.projectResources.join("、")}`);
  }
  if (meta.seedContext?.prdSummary?.trim()) {
    seedLines.push(`- PRD 摘要：\n${meta.seedContext.prdSummary.trim()}`);
  }
  if (meta.mapSnapshotId) {
    seedLines.push(`- 预设服务地图快照 ID：${meta.mapSnapshotId}`);
  }
  if (meta.releaseOrder && meta.releaseOrder.length > 0) {
    seedLines.push(`- 预设发布顺序参考：${meta.releaseOrder.join(" -> ")}`);
  }

  const reworkSectionLines: string[] = [];
  // 提前对 seedContext 做结构化脱敏：既防止直接调用时漏出 URL 凭据/status 密钥，又避免整篇 sanitizeSecrets 误伤 sk-* 合法仓名与分支名
  const sanitizedSeedContext = meta.seedContext ? sanitizeSeedContext(meta.seedContext) : undefined;
  const rawReworkRepos = sanitizedSeedContext?.reworkRepos ?? [];
  if (rawReworkRepos.length > 0) {
    const sortedReworkRepos = [...rawReworkRepos].sort((a, b) => {
      const aFailed = isReworkRepoFailed(a) ? 0 : 1;
      const bFailed = isReworkRepoFailed(b) ? 0 : 1;
      return aFailed - bFailed;
    });
    reworkSectionLines.push(
      "## 返工原分支清单（seedContext.reworkRepos）",
      "当前任务为**返工续改场景**，以下仓库已有在途特性分支。提交 `multi_repo_submit_plan` 时：",
      "- 对需要续改的仓库（尤其是标 `[FAILED · 优先定点续改]` 的缺陷仓），**必须**提交 `branchMode: \"checkout-branch\"` 且 `branch: \"<featureBranch>\"`（等价 `--ref <featureBranch>` 检出已有特性分支），**严禁**使用 `\"branch-off\"` 从主干重切新分支；",
      "- 对标 `[已通过 · 保持不动或按需只读 reference]` 的仓库，如无需改动请勿作为写仓纳入，或仅以 `role: \"reference\"` 只读参考挂载。",
    );
    for (const item of sortedReworkRepos) {
      const failed = isReworkRepoFailed(item);
      const tag = failed ? "[FAILED · 优先定点续改]" : "[已通过 · 保持不动或按需只读 reference]";
      const details = [
        `--ref ${item.featureBranch}`,
        `branchMode="checkout-branch"`,
        item.baseBranch?.trim() ? `base=${item.baseBranch.trim()}` : "",
        item.commitSha?.trim() ? `sha=${item.commitSha.trim()}` : "",
        item.status?.trim() ? `status=${item.status.trim()}` : "",
      ].filter(Boolean);
      reworkSectionLines.push(`- ${tag} \`${item.repo}\`：${details.join("，")}`);
    }
  }

  const requireServiceMapSource = settings.ai.requireServiceMapSource === true;
  const sourceGuideLines = requireServiceMapSource
    ? [
        "## 服务地图与本体查询（硬性必查门禁已开启）",
        "当前主机已开启**强制必查门禁**：提交提案前**必须**先通过 `pcc` 的 `find_tools` / `call_tool` 调用服务地图或领域本体只读工具，禁止以 `planSource=\"local_index\"` 回退（会被服务端 `[SERVICE_MAP_SOURCE_REQUIRED]` 拒收）：",
        "1. **首选工具**：调用 `resolveWorkspaceBlueprint`（参数 `{ env?, domain?, keywords?, gitRepos?, serviceCodes?, symbols?, hops: 1..2 }`），一次性获取推荐仓库列表、角色分级、服务元数据、建议发布顺序与快照 ID。",
        "2. **组合查询**：若当前环境尚未部署 `resolveWorkspaceBlueprint`，请组合调用只读工具 `resolveOntologyEntity(includeBlastRadius=true)` + `getServiceCard` + `getBlastRadius` + `resolveSymbolOwner` + `listServiceAnomalies`；若需求含 PRD 链接，可按需只读查阅外部需求文档补全上下文。",
        "3. **env 参数注意事项**：通过 `pcc` 调用环境隔离实例的 `resolveWorkspaceBlueprint` / `getServiceCard` / `getBlastRadius` 等工具时，若实例仅支持特定环境（如仿真/预发环境），请按工具提示显式传入对应 `env` 参数。",
        "4. **编码≠目录名注意事项**：服务编码（如 `svc:order-gateway_api`）与仓库目录名（`order-gateway-api`）可能不一致；首次未命中时须改用 `gitRepo` 或响应中的 `suggestions` 二次检索，切勿单次未命中即判定不可用。",
      ]
    : [
        "## 服务地图与本体查询引导（推荐优先执行）",
        "请优先通过当前会话已挂载的 MCP 工具（如 `pcc` 的 `find_tools` / `call_tool`）查询服务地图与领域本体，识别跨服务影响面、写主权边界与发布拓扑：",
        "1. **首选工具**：调用 `resolveWorkspaceBlueprint`（参数 `{ env?, domain?, keywords?, gitRepos?, serviceCodes?, symbols?, hops: 1..2 }`），一次性获取推荐仓库列表、角色分级、服务元数据、建议发布顺序与快照 ID。",
        "2. **组合回退**：若当前环境尚未部署 `resolveWorkspaceBlueprint`，请组合调用只读工具 `resolveOntologyEntity(includeBlastRadius=true)` + `getServiceCard` + `getBlastRadius` + `resolveSymbolOwner` + `listServiceAnomalies`；若需求含 PRD 链接，可按需只读查阅外部需求文档补全上下文。",
        "3. **env 参数注意事项**：通过 `pcc` 调用环境隔离实例的 `resolveWorkspaceBlueprint` / `getServiceCard` / `getBlastRadius` 等工具时，若实例仅支持特定环境（如仿真/预发环境），请按工具提示显式传入对应 `env` 参数。",
        "4. **编码≠目录名注意事项**：服务编码（如 `svc:order-gateway_api`）与仓库目录名（`order-gateway-api`）可能不一致；首次未命中时须改用 `gitRepo` 或响应中的 `suggestions` 二次检索，切勿单次未命中即判定不可用。",
        "5. **兜底回退（须申报原因）**：若当前环境未挂载上述 MCP 工具或查询失败/超时，请回退使用下方「可用仓库与服务目录索引」完成规划，并在提交提案时设 `planSource: \"local_index\"` 且必填 `fallbackReason` 说明具体原因。",
      ];

  const lines = [
    "你当前处于空多仓工作区的**需求规划与排查阶段**（尚未确认挂载业务仓库）。",
    "**工作区边界说明**：未确认建仓前请勿直接修改目标业务仓源码、创建业务代码分支或推送业务代码；查日志、执行诊断命令、调用外部 MCP/浏览器、提交或跟进运维/外部项目管理工单等**非修改业务源码的操作**在用户授权下均可正常执行，无需等待建仓或切换会话。若分析后需要挂载仓库改动代码，请调用 `multi_repo_submit_plan` 提交结构化仓库提案。",
    "",
    ...sourceGuideLines,
    "",
    "## 前置需求拷问门禁（`grilling` / `grill-me`，先锁边界再出方案）",
    // 改动原因：防止携带完整 PRD 的大需求跳过 grilling 直接出大而全方案；业务背景：多仓/DDL/新消费组等高成本架构取舍须先经用户裁剪锁定 Non-Goals；影响范围：buildPlanningInitialPrompt
    "完成只读查证（服务地图/本体/PRD/代码）后，凡需求存在模糊点，或涉及**跨仓协作、建表/DDL、新 MQ Topic/消费组、新状态机/定时对账任务、预估 `>=300` 行改动**（**即使已附完整 PRD**，也不可默认跳过）：",
    "- 写正式契约或调用 `multi_repo_submit_plan` 前，必须先按 `grilling` 流程与用户做只读拷问（每轮 1–2 个高杠杆决策题，附默认推荐与取舍，优先砍清一期范围、`Out of Scope / Non-Goals`、状态事实源与兼容边界），收口 `<=10` 行 `Decision Brief` 并获用户确认后再推进；",
    "- 仅当用户明确指示跳过拷问、纯排查/小修（单仓且无上述结构性变更）、或需求正文已附用户确认的 `Decision Brief`（如返工续改）时，才可直接提交 `multi_repo_submit_plan`。",
    "",
    "## 提交提案要求（`multi_repo_submit_plan`）",
    "完成分析后，请务必调用工具 `multi_repo_submit_plan` 提交结构化仓库提案，供用户在右侧规划面板核对并一键后台建仓：",
    "- **保留边界契约**：在提案 `summary` 中保留用户确认的 `Decision Brief`（至少含 `In Scope` 与 `Out of Scope / Non-Goals`），供建仓后主控 Lead 直接继承、防止实施阶段范围蔓延；",
    "- **必填 `planSource`**：`\"service_map\"`（仅服务地图）/ `\"ontology\"`（仅领域本体）/ `\"hybrid\"`（服务地图+本体）/ `\"local_index\"`（回退本地仓库索引，开启硬门禁时将被拒收）；",
    "- **申报 `queriedTools`**：命中服务地图/本体时至少列出 1 个实际调用的只读工具名（如 `[\"resolveWorkspaceBlueprint\", \"getServiceCard\"]`）；",
    requireServiceMapSource
      ? "- **硬门禁提示**：禁止申报 `planSource=\"local_index\"`；若确实无需拉仓或无法查询地图，请引导用户前往「设置 → Multi-Repo」关闭硬门禁或点击「跳过拉仓 · 解锁当前对话」；"
      : "- **回退必填 `fallbackReason`**：当 `planSource=\"local_index\"` 时必须说明未命中或失败原因（如未挂载 `pcc`、调用超时或服务未收录）；",
    "- 为每个仓库显式标注 `role`：`write`（本次需改代码的写主权仓）、`reference`（仅参考上游契约/协议的只读参考仓，挂载为 detached HEAD 且不建特性分支，可省略 `branch` 或与 `baseBranch` 同名）、`downstream-verify`（下游回归验证仓）；",
    "- 尽可能填充各仓 `serviceMeta`（`serviceCode`、`serviceNamespace`、`owner`、`domain`、`ownedResources`、`upstream`、`downstream`、`openAnomalyCount`）；",
    "- 在提案顶层填写 `releaseOrder`（按上下游拓扑建议的发布顺序）与 `mapSnapshotId`（服务地图快照 ID）。",
    ...(reworkSectionLines.length > 0 ? ["", ...reworkSectionLines] : []),
    ...(seedLines.length > 0 ? ["", "## 外部工单与项目种子上下文（已脱敏）", sanitizeSecrets(seedLines.join("\n"))] : []),
    "",
    "## 需求正文（已脱敏）",
    sanitizeSecrets(requirementParts.filter(Boolean).join("\n\n")),
    "",
    "## 可用仓库与服务目录索引（受限大小）",
    sanitizeSecrets(repoIndex.text),
  ];
  return lines.join("\n");
}

export async function sendInitialWithQueueBehavior(
  sendFn: (
    message: string,
    opts?: { messageId?: string; activeTurnBehavior?: "interrupt" | "steer" | "queue" },
  ) => Promise<unknown>,
  initialPrompt: string,
  messageId?: string,
): Promise<void> {
  const primaryOpts = messageId
    ? { messageId, activeTurnBehavior: "queue" as const }
    : { activeTurnBehavior: "queue" as const };
  try {
    await sendFn(initialPrompt, primaryOpts);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/needs an agent sender|sourceAgentId|activeTurnBehavior/i.test(msg)) {
      throw err;
    }
    if (messageId) {
      await sendFn(initialPrompt, { messageId });
    } else {
      await sendFn(initialPrompt);
    }
  }
}

interface AgentInitialSendError extends Error {
  createdAgentId?: string;
  phase?: "on_created" | "initial_send";
  code?: string;
}

export function isLeadInitialSendUnknownError(errOrText: unknown): boolean {
  if (errOrText && typeof errOrText === "object") {
    const code = (errOrText as { code?: unknown }).code;
    if (typeof code === "string" && /DAEMON_REQUEST_TIMEOUT|TIMEOUT|ECONNRESET|EPIPE|ABORT/i.test(code)) {
      return true;
    }
  }
  const errText = errOrText instanceof Error ? errOrText.message : String(errOrText ?? "");
  return /timeout|ECONNRESET|socket|closed|disconnect|unknown|aborted/i.test(errText);
}

async function createAgentInWorkspace(
  paseo: AiSessionPlanningPaseoApi,
  handle: ProvisionerWorkspaceHandle,
  rootDir: string,
  payload: PaseoWorkspaceAgentCreateOptions,
  initialPrompt: string,
  options?: {
    readonly onCreated?: (agentId: string) => Promise<void>;
    readonly messageId?: string;
  },
): Promise<{ id: string }> {
  let created: {
    readonly id: string;
    send?(
      message: string,
      opts?: { messageId?: string; activeTurnBehavior?: "interrupt" | "steer" | "queue" },
    ): Promise<unknown>;
  };

  if (handle.agents?.create) {
    created = await handle.agents.create({ ...payload, cwd: rootDir });
  } else if (paseo.agents?.create) {
    created = await paseo.agents.create({
      ...(payload as PaseoAgentCreateOptions),
      workspaceId: handle.id,
      cwd: rootDir,
    });
  } else {
    throw new Error("宿主未暴露创建会话的 agents.create 接口");
  }
  if (!created?.id?.trim()) {
    throw new Error("宿主 agents.create 返回缺少有效会话 ID");
  }

  // R03：先持久化已创建主控 ID 再发首条引导消息，防止首发超时/中断丢失 ID 导致重试建出第二主控
  if (options?.onCreated) {
    try {
      await options.onCreated(created.id);
    } catch (persistErr) {
      const wrapped = (
        persistErr instanceof Error ? persistErr : new Error(String(persistErr ?? "onCreated failed"))
      ) as AgentInitialSendError;
      wrapped.createdAgentId = created.id;
      wrapped.phase = "on_created";
      throw wrapped;
    }
  }

  try {
    if (typeof created.send === "function") {
      await sendInitialWithQueueBehavior((msg, opts) => created.send!(msg, opts), initialPrompt, options?.messageId);
    } else if (paseo.agents?.ref) {
      const ref = paseo.agents.ref(created.id);
      if (typeof ref.send === "function") {
        await sendInitialWithQueueBehavior((msg, opts) => ref.send!(msg, opts), initialPrompt, options?.messageId);
      }
    }
  } catch (sendErr) {
    const wrapped = new Error(sendErr instanceof Error ? sendErr.message : String(sendErr ?? "send failed")) as AgentInitialSendError;
    wrapped.createdAgentId = created.id;
    wrapped.phase = "initial_send";
    if (sendErr && typeof sendErr === "object" && typeof (sendErr as { code?: unknown }).code === "string") {
      wrapped.code = (sendErr as { code: string }).code;
    }
    throw wrapped;
  }
  return { id: created.id };
}

async function launchReadonlyPlanningSession(
  paseo: AiSessionPlanningPaseoApi,
  settings: MultiRepoSettings,
  handle: ProvisionerWorkspaceHandle,
  meta: MultiRepoMeta,
  opts: {
    profileIdOverride?: string;
    verifiedProviderModes?: VerifiedProviderModeTable;
    nowFn: () => Date;
  },
): Promise<PlanningSessionState> {
  const nowIso = opts.nowFn().toISOString();
  try {
    const config = await resolveReadonlyPlanningAgentConfig(
      paseo,
      settings,
      opts.profileIdOverride,
      opts.verifiedProviderModes,
    );
    const prompt = await buildPlanningInitialPrompt(paseo, settings, meta);
    const created = await createAgentInWorkspace(
      paseo,
      handle,
      meta.rootDir,
      {
        config: {
          provider: config.provider,
          ...(config.modeId ? { modeId: config.modeId } : {}),
          ...(config.thinkingOptionId ? { thinkingOptionId: config.thinkingOptionId } : {}),
          ...(config.options ? { options: config.options } : {}),
        },
        title: "需求规划会话",
        metadata: {
          multiRepoRole: "planning-readonly",
          multiRepoWorkspaceId: handle.id,
          ...buildFlatExternalMetadata(meta),
          ...buildFlatAssistantRouteMetadata(meta),
        },
        labels: {
          "multiRepo.role": "planning-readonly",
          "paseo.multi-repo.role": "planning-readonly",
          "paseo.multi-repo.workspace-id": handle.id,
        },
      },
      prompt,
    );
    return {
      agentId: created.id,
      status: "active",
      createdAt: nowIso,
    };
  } catch (err) {
    return {
      status: "failed",
      error: sanitizeErrorText(err),
    };
  }
}

async function archivePlanningReadonlySessions(
  paseo: AiSessionPlanningPaseoApi,
  workspaceId: string,
  fallbackAgentId?: string,
): Promise<void> {
  const archivedIds = new Set<string>();
  const listFn = paseo.agents?.list;
  if (typeof listFn === "function") {
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const res = await listFn({
        filter: { includeArchived: false, includeBackground: true },
        page: { limit: 100, ...(cursor ? { cursor } : {}) },
      }).catch(() => null);
      if (!res) break;
      for (const item of res.entries ?? []) {
        const snapshot = "agent" in item ? item.agent : item;
        if (!snapshot || snapshot.workspaceId !== workspaceId || snapshot.archivedAt) continue;
        const labelRole =
          snapshot.labels?.["multiRepo.role"] ?? snapshot.labels?.["paseo.multi-repo.role"];
        const metaRole = snapshot.metadata?.multiRepoRole;
        if (
          labelRole === "planning-readonly" ||
          metaRole === "planning-readonly" ||
          (fallbackAgentId && snapshot.id === fallbackAgentId)
        ) {
          archivedIds.add(snapshot.id);
        }
      }
      if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) break;
      cursor = res.pageInfo.nextCursor;
    }
  }
  if (fallbackAgentId) {
    archivedIds.add(fallbackAgentId);
  }
  if (!paseo.agents?.ref) return;
  for (const agentId of archivedIds) {
    await paseo.agents.ref(agentId).archive?.().catch(() => {});
  }
}

export function buildDevLeadInitialPrompt(meta: MultiRepoMeta): string {
  const reqSummary = meta.pendingPlan?.summary?.trim() || deriveTitleFromRequirement(meta.originalRequirementText ?? "");
  const combinedReq = [meta.originalRequirementText ?? "", meta.supplementedRequirementText ?? ""]
    .filter(Boolean)
    .join("\n\n");
  const repoLines = meta.repos.map((repo) => {
    const roleTag = repo.role ? `，角色 \`${repo.role}\`` : "";
    const refHint = repo.role === "reference" ? "（只读参考仓 detached HEAD，严禁修改或提交代码）" : "";
    return `- \`${repo.alias}\`：路径 \`${repo.worktreePath}\`，分支 \`${repo.branch}\`（基线 \`${repo.baseBranch}\`）${roleTag}${refHint}`;
  });
  const topologyLines: string[] = [];
  if (meta.externalIssueIdentifier || meta.externalIssueId) {
    const projectSuffix = meta.externalProjectAlias
      ? `（项目 \`${meta.externalProjectAlias}\`，dev_mode=\`${meta.externalDevMode ?? "human"}\`）`
      : "";
    topologyLines.push(`- 关联外部工单：\`${meta.externalIssueIdentifier || meta.externalIssueId}\`${projectSuffix}`);
  }
  if (meta.deliveryStrategy) {
    const strategyLabel =
      meta.deliveryStrategy === "local_only"
        ? "仅本机闭环不上云（`local_only`）"
        : "本机开发 + 独立 CR → 交棒云端 QA（`local_cr_then_cloud_qa`）";
    topologyLines.push(`- 交付策略：${strategyLabel}`);
  }
  if (meta.mapSnapshotId) {
    topologyLines.push(`- 服务地图快照 ID：\`${meta.mapSnapshotId}\``);
  }
  if (meta.releaseOrder && meta.releaseOrder.length > 0) {
    topologyLines.push(`- 建议发布顺序：${meta.releaseOrder.join(" -> ")}`);
  }
  return sanitizeSecrets(
    [
      `多仓工作区（${meta.slug}，根目录 \`${meta.rootDir}\`）已完成全部子仓克隆与 worktree 创建，请作为主控 Lead 基于已确认的规划摘要开始研发实施：`,
      // 改动原因：Lead 接棒兜底检查 Decision Brief / Non-Goals，防止未经 grilling 裁剪的大方案直接全量铺开编码；影响范围：buildDevLeadInitialPrompt
      "开工前核对：若下方规划摘要未明确锁定 `Decision Brief` 与 `Out of Scope / Non-Goals`，且本次改动涉及跨仓协作、建表/DDL、新 MQ Topic/消费组、新状态机/对账任务或预估 `>=300` 行，动码或派发实现前须先与用户走一轮简短 `grilling` 锁定边界（用户明示跳过除外）。",
      ...(topologyLines.length > 0 ? ["", "## 拓扑与关联信息", ...topologyLines] : []),
      "",
      "## 规划摘要",
      reqSummary,
      "",
      "## 需求原文（已脱敏）",
      combinedReq || "（无）",
      "",
      "## 已就绪子仓列表",
      ...(repoLines.length > 0 ? repoLines : ["- （无）"]),
    ].join("\n"),
  );
}

export interface LaunchDevLeadSessionOptions {
  readonly onCreated?: (info: { readonly agentId: string; readonly initialPromptMessageId: string }) => Promise<void>;
  readonly initialPromptMessageId?: string;
  readonly createdAt?: string;
}

export async function launchDevLeadSession(
  paseo: AiSessionPlanningPaseoApi,
  settings: MultiRepoSettings,
  handle: ProvisionerWorkspaceHandle,
  meta: MultiRepoMeta,
  leadProfileIdOverride?: string,
  options?: LaunchDevLeadSessionOptions,
): Promise<DevLeadSessionState> {
  const initialPromptMessageId =
    options?.initialPromptMessageId?.trim() ||
    `lead_init_${crypto
      .createHash("sha256")
      .update(`${handle.id}:${meta.slug}:${options?.createdAt ?? ""}`)
      .digest("hex")
      .slice(0, 20)}`;
  const createdAt = options?.createdAt;
  try {
    const config = await resolveDevLeadAgentConfig(paseo, settings, leadProfileIdOverride);
    const prompt = buildDevLeadInitialPrompt(meta);
    const created = await createAgentInWorkspace(
      paseo,
      handle,
      meta.rootDir,
      {
        config: {
          provider: config.provider,
          ...(config.modeId ? { modeId: config.modeId } : {}),
          ...(config.thinkingOptionId ? { thinkingOptionId: config.thinkingOptionId } : {}),
          ...(config.options ? { options: config.options } : {}),
        },
        title: `主控 Lead（${meta.slug}）`,
        metadata: {
          multiRepoRole: "lead",
          multiRepoWorkspaceId: handle.id,
          ...buildFlatExternalMetadata(meta),
          ...buildFlatAssistantRouteMetadata(meta),
        },
        labels: {
          "paseo.multi-repo.role": "lead",
          "paseo.multi-repo.workspace-id": handle.id,
        },
      },
      prompt,
      {
        messageId: initialPromptMessageId,
        ...(options?.onCreated
          ? {
              onCreated: (agentId) => options.onCreated!({ agentId, initialPromptMessageId }),
            }
          : {}),
      },
    );
    return {
      agentId: created.id,
      status: "active",
      ...(createdAt ? { createdAt } : {}),
      initialPromptMessageId,
      initialPromptStatus: "sent",
    };
  } catch (err) {
    const typed = err as AgentInitialSendError | null;
    // 若持久化前置回调（例如范围漂移校验/归档补偿）抛错，直接向上抛出交由调用方处理，不伪装成普通失败
    if (typed?.phase === "on_created") {
      throw err;
    }
    const errText = sanitizeErrorText(err);
    if (typed?.phase === "initial_send" && typed.createdAgentId) {
      return {
        agentId: typed.createdAgentId,
        status: "failed",
        error: errText,
        ...(createdAt ? { createdAt } : {}),
        initialPromptMessageId,
        initialPromptStatus: isLeadInitialSendUnknownError(typed) ? "delivery_unknown" : "failed",
      };
    }
    return {
      status: "failed",
      error: errText,
      ...(createdAt ? { createdAt } : {}),
    };
  }
}

export interface ReconcileDevLeadResult {
  readonly devLeadSession: DevLeadSessionState;
  /** 仅当原主控无 ID 或宿主明确证实原主控不存在/已归档时允许重建；原主控存活或状态未知一律禁止重建第二主控。 */
  readonly canRecreate: boolean;
  /** 当 `skipSend=true` 且已证实原主控存活但首消息未落盘时置为 true，交由调用方锁内复核后再发送。 */
  readonly needsInitialPromptSend?: boolean;
}

function readSdkTimelineCursor(raw: unknown): { readonly epoch: string; readonly seq: number } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.epoch !== "string" || rec.epoch.trim().length === 0) return null;
  if (typeof rec.seq !== "number" || !Number.isInteger(rec.seq) || rec.seq < 0) return null;
  return { epoch: rec.epoch, seq: rec.seq };
}

async function checkLeadInitialPromptInTimeline(
  paseo: AiSessionPlanningPaseoApi,
  agentId: string,
  expectedMessageId: string | undefined,
  expectedPrompt: string,
): Promise<"delivered" | "not_delivered" | "unknown"> {
  const timeline = paseo.agents?.ref?.(agentId)?.timeline as
    | {
        refetch?(opts?: {
          readonly direction?: "tail" | "before" | "after";
          readonly limit?: number;
          readonly cursor?: { readonly epoch: string; readonly seq: number };
        }): Promise<unknown>;
      }
    | undefined;
  if (typeof timeline?.refetch !== "function") {
    return "unknown";
  }

  const trimmedExpected = expectedPrompt.trim();
  const seenCursors = new Set<string>();
  let cursor: { readonly epoch: string; readonly seq: number } | undefined;
  for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
    let rawPage: unknown;
    try {
      rawPage = await timeline.refetch(
        pageIndex === 0
          ? { direction: "tail", limit: 100 }
          : { direction: "before", limit: 100, cursor },
      );
    } catch {
      return "unknown";
    }
    if (!rawPage || typeof rawPage !== "object" || Array.isArray(rawPage)) {
      return "unknown";
    }
    const page = rawPage as Record<string, unknown>;
    if (page.error !== undefined && page.error !== null && String(page.error).trim().length > 0) {
      return "unknown";
    }
    // R03：缺口、过期游标或回溯页被 reset 一律视为不完整未知态，绝不当作未送达触发补发
    if (page.gap === true || page.staleCursor === true || (pageIndex > 0 && page.reset === true)) {
      return "unknown";
    }
    const rawEntries = Array.isArray(page.entries)
      ? page.entries
      : Array.isArray(page.items)
        ? page.items
        : null;
    if (!rawEntries) {
      return "unknown";
    }
    for (const rawEntry of rawEntries) {
      if (!rawEntry || typeof rawEntry !== "object") continue;
      const entry = rawEntry as Record<string, unknown>;
      const item =
        entry.item && typeof entry.item === "object"
          ? (entry.item as Record<string, unknown>)
          : entry;
      if (item.type !== "user_message") continue;
      if (expectedMessageId) {
        if (
          item.clientMessageId === expectedMessageId ||
          item.messageId === expectedMessageId ||
          entry.id === expectedMessageId
        ) {
          return "delivered";
        }
      }
      if (typeof item.text === "string" && trimmedExpected && item.text.trim() === trimmedExpected) {
        return "delivered";
      }
    }
    if (page.hasOlder === false) {
      return "not_delivered";
    }
    if (page.hasOlder !== true) {
      return "unknown";
    }
    if (pageIndex > 0 && rawEntries.length === 0) {
      return "unknown";
    }
    if (pageIndex + 1 >= 20) {
      return "unknown";
    }
    // 严格按 SDK AgentTimelineCursorSchema 使用 startCursor: { epoch, seq }，不读取不存在的 oldestCursor 或裸整数 seqStart
    const nextCursor = readSdkTimelineCursor(page.startCursor);
    if (!nextCursor) {
      return "unknown";
    }
    const cursorKey = `${nextCursor.epoch}:${nextCursor.seq}`;
    if (seenCursors.has(cursorKey)) {
      return "unknown";
    }
    seenCursors.add(cursorKey);
    cursor = nextCursor;
  }
  return "unknown";
}

/**
 * R03：对已持久化 `agentId` 的开发主控先核对宿主会话与首条引导消息投递状态，再决定恢复或补发首消息；
 * 只要原主控仍存活或宿主状态不可确认，绝不允许重建第二个主控。
 * 传入 `skipSend: true` 时仅执行只读对账，把实际补发留给调用方在工作区锁内复核授权与范围后再执行。
 */
export async function reconcileExistingDevLeadSession(
  paseo: AiSessionPlanningPaseoApi,
  meta: MultiRepoMeta,
  existing: DevLeadSessionState | undefined,
  options?: { readonly skipSend?: boolean },
): Promise<ReconcileDevLeadResult> {
  const existingAgentId = existing?.agentId?.trim();
  if (!existing || !existingAgentId) {
    return {
      devLeadSession: existing ?? { status: "failed" },
      canRecreate: true,
    };
  }

  let fetched: Awaited<ReturnType<typeof fetchHostAgentSnapshot>>;
  try {
    fetched = await fetchHostAgentSnapshot(paseo as unknown as AssistantHostApiLike, existingAgentId);
  } catch (err) {
    const errText = sanitizeErrorText(err);
    return {
      devLeadSession: {
        ...existing,
        agentId: existingAgentId,
        status: "failed",
        error: `核对已有主控会话状态失败（已保留原主控拒绝重建）：${errText}`.slice(0, 1000),
        initialPromptStatus: existing.initialPromptStatus ?? "delivery_unknown",
      },
      canRecreate: false,
    };
  }

  if (!fetched.available) {
    return {
      devLeadSession: {
        ...existing,
        agentId: existingAgentId,
        status: "failed",
        error: existing.error ?? "宿主无法核对已有主控会话状态，对账前禁止重建第二主控",
        initialPromptStatus: existing.initialPromptStatus ?? "delivery_unknown",
      },
      canRecreate: false,
    };
  }

  // 仅当宿主明确证实原主控不存在或已归档时，才允许重建
  if (!fetched.snapshot || fetched.snapshot.archivedAt || fetched.snapshot.status === "archived") {
    return {
      devLeadSession: {
        ...existing,
        agentId: existingAgentId,
        status: "failed",
      },
      canRecreate: true,
    };
  }

  // 若该编号处于「回收未确认待核对」状态且宿主仍显示存活，禁止向其补发消息或重建第二主控
  if (isUnconfirmedCleanupDevLead(existing)) {
    return {
      devLeadSession: {
        ...existing,
        agentId: existingAgentId,
        status: "failed",
        initialPromptStatus: existing.initialPromptStatus ?? "delivery_unknown",
      },
      canRecreate: false,
    };
  }

  const prompt = buildDevLeadInitialPrompt(meta);
  const messageId = existing.initialPromptMessageId;
  const deliveryCheck = await checkLeadInitialPromptInTimeline(paseo, existingAgentId, messageId, prompt);

  if (deliveryCheck === "delivered") {
    return {
      devLeadSession: {
        agentId: existingAgentId,
        status: "active",
        ...(existing.createdAt ? { createdAt: existing.createdAt } : {}),
        ...(messageId ? { initialPromptMessageId: messageId } : {}),
        initialPromptStatus: "sent",
      },
      canRecreate: false,
    };
  }

  if (deliveryCheck === "unknown") {
    return {
      devLeadSession: {
        agentId: existingAgentId,
        status: "failed",
        error: existing.error ?? "首条引导消息投递状态未知且时间线暂不可完整核对，已保留原主控禁止重建或盲重发",
        ...(existing.createdAt ? { createdAt: existing.createdAt } : {}),
        ...(messageId ? { initialPromptMessageId: messageId } : {}),
        initialPromptStatus: "delivery_unknown",
      },
      canRecreate: false,
    };
  }

  if (options?.skipSend) {
    return {
      devLeadSession: {
        agentId: existingAgentId,
        status: "failed",
        ...(existing.error ? { error: existing.error } : {}),
        ...(existing.createdAt ? { createdAt: existing.createdAt } : {}),
        ...(messageId ? { initialPromptMessageId: messageId } : {}),
        initialPromptStatus: existing.initialPromptStatus ?? "delivery_unknown",
      },
      canRecreate: false,
      needsInitialPromptSend: true,
    };
  }

  // 宿主时间线完整核对证实首条引导消息未落盘：仅向原主控补发首条消息，绝不新建第二主控
  const ref = paseo.agents?.ref?.(existingAgentId);
  if (typeof ref?.send !== "function") {
    return {
      devLeadSession: {
        agentId: existingAgentId,
        status: "failed",
        error: "宿主未暴露 agents.ref().send()，无法向已有主控补发首条消息（已保留原主控拒绝重建）",
        ...(existing.createdAt ? { createdAt: existing.createdAt } : {}),
        ...(messageId ? { initialPromptMessageId: messageId } : {}),
        initialPromptStatus: "failed",
      },
      canRecreate: false,
    };
  }

  try {
    await sendInitialWithQueueBehavior((msg, opts) => ref.send!(msg, opts), prompt, messageId);
    return {
      devLeadSession: {
        agentId: existingAgentId,
        status: "active",
        ...(existing.createdAt ? { createdAt: existing.createdAt } : {}),
        ...(messageId ? { initialPromptMessageId: messageId } : {}),
        initialPromptStatus: "sent",
      },
      canRecreate: false,
    };
  } catch (sendErr) {
    const errText = sanitizeErrorText(sendErr);
    return {
      devLeadSession: {
        agentId: existingAgentId,
        status: "failed",
        error: errText,
        ...(existing.createdAt ? { createdAt: existing.createdAt } : {}),
        ...(messageId ? { initialPromptMessageId: messageId } : {}),
        initialPromptStatus: isLeadInitialSendUnknownError(sendErr) ? "delivery_unknown" : "failed",
      },
      canRecreate: false,
    };
  }
}

function buildProgressEventFromMeta(
  workspaceId: string,
  type: PlanningProgressEvent["type"],
  meta: MultiRepoMeta,
  nowIso: string,
  message?: string,
): PlanningProgressEvent {
  return {
    workspaceId,
    type,
    planningPhase: resolveWorkspacePlanningPhase(meta),
    // 改动原因：事件快照同步附带权威 repos，避免客户端收到 completed 时仍停留 0 仓（CR P1-6）
    repos: meta.repos,
    ...(meta.planningSession ? { planningSession: meta.planningSession } : {}),
    ...(meta.pendingPlan ? { pendingPlan: meta.pendingPlan } : {}),
    ...(meta.batchProgress ? { batchProgress: meta.batchProgress } : {}),
    ...(meta.devLeadSession ? { devLeadSession: meta.devLeadSession } : {}),
    ...(message ? { message: sanitizeSecrets(message).slice(0, 1000) } : {}),
    updatedAt: nowIso,
  };
}

/**
 * 1. 秒建空多仓工作区（`repos: []`, `planningOrigin: "ai-session"`, `planningPhase: "planning"`）并启动只读规划会话。
 * 即使规划会话启动失败，也保留空工作区并返回 `planningSession: { status: "failed", error }` 供面板重试。
 */
export async function startAiSessionPlanning(
  paseo: AiSessionPlanningPaseoApi,
  settings: MultiRepoSettings,
  rawInput: unknown,
  deps: AiSessionPlanningDeps = {},
): Promise<StartAiSessionPlanningOutput> {
  // S4：普通规划公开入参严禁携带 assistantOrigin，必须在任何目录/工作区副作用前立即拒绝
  if (
    rawInput &&
    typeof rawInput === "object" &&
    "assistantOrigin" in rawInput &&
    (rawInput as Record<string, unknown>).assistantOrigin !== undefined
  ) {
    throw new Error(
      "[ASSISTANT_ORIGIN_FORBIDDEN] 普通多仓规划入口禁止传入 assistantOrigin，请改用经来源核验的专用入口 assistant_plan_workspace",
    );
  }
  const input = StartAiSessionPlanningInputSchema.parse(rawInput);
  const nowFn = deps.nowFn ?? (() => new Date());
  const registry = deps.registry ?? defaultAiSessionPlanningRegistry;
  const index = deps.index ?? defaultMultiRepoIndex;

  const originalRequirementText = sanitizeSecrets(input.requirementText).slice(0, 20_000);
  const title = input.title?.trim() || deriveTitleFromRequirement(originalRequirementText);
  const baseSlug = input.slug?.trim() || deriveSlugFromTitle(title, nowFn());
  const baseDir = expandHomeDir(settings.workspaceBaseDir);

  await fs.mkdir(baseDir, { recursive: true });

  // 非递归独占创建聚合根目录，自动派生 slug 撞名时最多自动换后缀重试 3 次
  const maxAttempts = input.slug ? 1 : 4;
  let finalSlug = baseSlug;
  let rootDir = "";
  let claimedRootDir = false;
  for (let i = 0; i < maxAttempts; i += 1) {
    const candidateSlug = buildIndexedSlugCandidate(baseSlug, i);
    const candidateDir = resolveSafeWorkspaceDir(settings.workspaceBaseDir, candidateSlug);
    try {
      await fs.mkdir(candidateDir);
      finalSlug = candidateSlug;
      rootDir = candidateDir;
      claimedRootDir = true;
      break;
    } catch (err) {
      if ((err as { code?: string }).code === "EEXIST") {
        if (i === maxAttempts - 1) {
          throw new Error(`[SLUG_CONFLICT] 工作区目录已存在，拒绝覆盖: ${candidateDir}`);
        }
        continue;
      }
      throw err;
    }
  }

  const nowIso = nowFn().toISOString();
  const sanitizedSeedContext = input.seedContext ? sanitizeSeedContext(input.seedContext) : undefined;
  const sanitizedReleaseOrder = input.releaseOrder ? input.releaseOrder.map((s) => sanitizeSecrets(s)) : undefined;
  const trustedAssistantOrigin = deps.verifiedAssistantOrigin
    ? MultiRepoMetaSchema.shape.assistantOrigin.parse(deps.verifiedAssistantOrigin)
    : undefined;
  const sanitizedAssistantOrigin = trustedAssistantOrigin
    ? {
        sourceKind: trustedAssistantOrigin.sourceKind,
        hostId: sanitizeSecrets(trustedAssistantOrigin.hostId).trim(),
        assistantSessionId: sanitizeSecrets(trustedAssistantOrigin.assistantSessionId).trim(),
        ...(trustedAssistantOrigin.assistantWorkspaceId
          ? { assistantWorkspaceId: sanitizeSecrets(trustedAssistantOrigin.assistantWorkspaceId).trim() }
          : {}),
        taskKey: trustedAssistantOrigin.taskKey.trim(),
        ...(trustedAssistantOrigin.parentTurnId
          ? { parentTurnId: sanitizeSecrets(trustedAssistantOrigin.parentTurnId).trim() }
          : {}),
        ...(trustedAssistantOrigin.createdVia ? { createdVia: trustedAssistantOrigin.createdVia } : {}),
        ...(trustedAssistantOrigin.ledMode ? { ledMode: trustedAssistantOrigin.ledMode } : {}),
      }
    : undefined;
  const v2LedMode =
    sanitizedAssistantOrigin?.ledMode === "assistant_led" ||
    sanitizedAssistantOrigin?.ledMode === "project_led"
      ? sanitizedAssistantOrigin.ledMode
      : null;
  const initialProjectState =
    sanitizedAssistantOrigin && v2LedMode
      ? buildInitialAssistantProjectState({
          origin: sanitizedAssistantOrigin,
          ledMode: v2LedMode,
          releaseOrder: sanitizedReleaseOrder,
          nowIso,
        })
      : undefined;
  const initialMeta: MultiRepoMeta = MultiRepoMetaSchema.parse({
    version: 1,
    kind: "multi-repo",
    slug: finalSlug,
    rootDir,
    repos: [],
    reviewedHashes: {},
    planningOrigin: "ai-session",
    planningPhase: "planning",
    planningSession: {
      status: "creating",
      createdAt: nowIso,
    },
    originalRequirementText,
    ...(input.externalIssueId ? { externalIssueId: sanitizeSecrets(input.externalIssueId) } : {}),
    ...(input.externalIssueIdentifier
      ? { externalIssueIdentifier: sanitizeSecrets(input.externalIssueIdentifier) }
      : {}),
    ...(input.externalProjectAlias
      ? { externalProjectAlias: sanitizeSecrets(input.externalProjectAlias) }
      : {}),
    ...(sanitizedReleaseOrder ? { releaseOrder: sanitizedReleaseOrder } : {}),
    ...(input.mapSnapshotId ? { mapSnapshotId: sanitizeSecrets(input.mapSnapshotId) } : {}),
    ...(sanitizedSeedContext ? { seedContext: sanitizedSeedContext } : {}),
    ...(sanitizedAssistantOrigin ? { assistantOrigin: sanitizedAssistantOrigin } : {}),
    ...(initialProjectState ? { projectState: initialProjectState } : {}),
    ...(v2LedMode ? { assistantEvents: AssistantEventOutboxSchema.parse({}) } : {}),
  });

  let createdHandle: ProvisionerWorkspaceHandle | null = null;
  try {
    await writeMetaMirrorFile(rootDir, initialMeta);
    await writeManagedAgentsFile(rootDir);

    const flatExternalMeta = buildFlatExternalMetadata(initialMeta);
    const flatAssistantMeta = buildFlatAssistantRouteMetadata(initialMeta);
    const flatTopLevelMeta = { ...flatExternalMeta, ...flatAssistantMeta };
    const createPayload: PaseoWorkspaceCreateOptions = {
      title,
      source: {
        kind: "directory",
        path: rootDir,
      },
      metadata: {
        multiRepo: initialMeta,
        ...flatTopLevelMeta,
      },
    };
    const handle = await paseo.workspaces.create(createPayload);
    createdHandle = handle;

    const missingFlatTopLevel =
      Object.keys(flatTopLevelMeta).length > 0 &&
      Object.entries(flatTopLevelMeta).some(([key, value]) => handle.metadata?.[key] !== value);
    if (!handle.metadata?.multiRepo || missingFlatTopLevel) {
      await handle.setMetadata({ multiRepo: initialMeta, ...flatTopLevelMeta });
    }
  } catch (err) {
    // 建工作区或落盘 metadata 失败时补偿归档宿主工作区并删除独占创建的空目录
    if (createdHandle) {
      await archiveWorkspaceWithConfirmation(paseo.workspaces, createdHandle).catch(() => {});
    }
    if (claimedRootDir && rootDir) {
      await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
    }
    throw new Error(sanitizeErrorText(err));
  }

  const workspaceId = createdHandle.id;
  index.set(workspaceId, initialMeta);
  emitWorkspaceTopologyChanged({
    workspaceId,
    action: "created",
    repoCount: 0,
    updatedAt: nowIso,
  });

  // 2. 秒建空区后立即返回 creating 态，后台异步启动只读规划会话并在锁内仅合并 planningSession（CR P1-2 + P1-4）
  // 同步登记在途创建标记，防止启动尚未落盘期间点击重试导致双建规划会话（CR P1-2）
  registry.activePlanningCreates.add(workspaceId);
  void (async () => {
    let finalMeta: MultiRepoMeta | null = null;
    try {
      const sessionState = await launchReadonlyPlanningSession(paseo, settings, createdHandle!, initialMeta, {
        profileIdOverride: input.plannerProfileIdOverride,
        verifiedProviderModes: deps.verifiedProviderModes,
        nowFn,
      });

      finalMeta = await withWorkspaceLock(workspaceId, async () => {
        const { handle, meta: latestMeta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, {
          strictRefresh: true,
        });
        // 若启动期间工作区已被解锁为 ready/unlocked，禁止用迟到创建的 active 态覆写解锁状态
        if (resolveWorkspacePlanningPhase(latestMeta) === "ready" && latestMeta.planningSession?.status === "unlocked") {
          if (sessionState.agentId) {
            await clearPlanningReadonlyMetadata(paseo, workspaceId, sessionState.agentId).catch(() => {});
          }
          // 纵深兜底：若旧数据解锁时规划会话尚未落盘 agentId，回填刚创建的 agentId；assistant_led 禁止提升为第二 devLeadSession
          if (!latestMeta.planningSession.agentId && sessionState.agentId) {
            const latestLedMode = resolveAssistantLedMode(latestMeta);
            const allowBackfillDevLead =
              !latestMeta.devLeadSession &&
              latestLedMode !== "assistant_led" &&
              (latestLedMode !== "project_led" ||
                latestMeta.projectState?.owner.devAuthorization.status === "authorized");
            const updated: MultiRepoMeta = {
              ...latestMeta,
              planningSession: {
                ...latestMeta.planningSession,
                agentId: sessionState.agentId,
              },
              ...(allowBackfillDevLead
                ? {
                    devLeadSession: {
                      agentId: sessionState.agentId,
                      status: "active",
                      createdAt: nowFn().toISOString(),
                    },
                  }
                : {}),
            };
            await persistWorkspaceMetaWithRollback(
              handle,
              latestMeta,
              updated,
              "startAiSessionPlanning:backfill_unlocked",
            );
            index.set(workspaceId, updated);
            return updated;
          }
          return latestMeta;
        }
        const draftUpdated: MultiRepoMeta = {
          ...latestMeta,
          planningSession: sessionState,
        };
        const syncedProjectState = isV2ManagedAssistantWorkspace(draftUpdated)
          ? await syncProjectStateWithRepos(draftUpdated, {
              workspaceId,
              nowFn,
              refreshStandards: false,
              projectsMemoryRootDir: deps.projectsMemoryRootDir,
            })
          : draftUpdated.projectState;
        const updated: MultiRepoMeta = {
          ...draftUpdated,
          ...(syncedProjectState ? { projectState: syncedProjectState } : {}),
        };
        await persistWorkspaceMetaWithRollback(handle, latestMeta, updated, "startAiSessionPlanning:session");
        index.set(workspaceId, updated);
        return updated;
      }).catch(async () => {
        // 若等待会话创建期间工作区已被放弃或归档，尽力清理游离会话
        if (sessionState.agentId) {
          await archivePlanningReadonlySessions(paseo, workspaceId, sessionState.agentId).catch(() => {});
        }
        return null;
      });
    } finally {
      // 改动原因：先释放在途创建标记再发 session_updated，避免订阅者收到 failed 事件立即重试时撞上 activePlanningCreates 假阻塞
      registry.activePlanningCreates.delete(workspaceId);
    }

    if (finalMeta) {
      const settledIso = nowFn().toISOString();
      registry.emit(buildProgressEventFromMeta(workspaceId, "session_updated", finalMeta, settledIso));
      emitWorkspaceTopologyChanged({
        workspaceId,
        action: "created",
        repoCount: finalMeta.repos.length,
        updatedAt: settledIso,
      });
    }
  })();

  return {
    workspaceId,
    meta: initialMeta,
    planningSession: initialMeta.planningSession!,
  };
}

/**
 * 2. 接收只读规划会话通过 `multi_repo_submit_plan` 提交的仓库提案：
 * 在工作区锁内校验当前阶段可写，复用 `hydrateWorkspacePlan` 水合四态与分支探测，
 * 结合 `detectHasSubstantiveRequirementText` 判定 `externalLinkBlocked`，写入递增版本号的 `pendingPlan` 并推入 `proposal_ready`。
 */
export async function submitPlanningProposal(
  paseo: AiSessionPlanningPaseoApi,
  settings: MultiRepoSettings,
  workspaceId: string,
  rawInput: SubmitPlanningProposalInput,
  deps: AiSessionPlanningDeps = {},
): Promise<{ workspaceId: string; planningPhase: WorkspacePlanningPhase; pendingPlan: PendingPlan; meta: MultiRepoMeta }> {
  const nowFn = deps.nowFn ?? (() => new Date());
  const registry = deps.registry ?? defaultAiSessionPlanningRegistry;
  const index = deps.index ?? defaultMultiRepoIndex;

  const result = await withWorkspaceLock(workspaceId, async () => {
    const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
    const phase = resolveWorkspacePlanningPhase(meta);
    if (phase === "ready" || phase === "provisioning") {
      throw new Error(`[INVALID_PLANNING_PHASE] 当前工作区处于 "${phase}" 阶段，禁止覆盖规划提案`);
    }

    // 1. 单一事实源校验与归一化规划来源（脱敏、去重、有界截断）
    const planSourceCheck = PlanSourceSchema.safeParse(rawInput.planSource);
    if (!planSourceCheck.success) {
      throw new Error(
        "[PLAN_SOURCE_REQUIRED] 提交规划提案必须申报合法的 planSource（service_map / ontology / hybrid / local_index）",
      );
    }
    const planSource = planSourceCheck.data;

    const normalizedQueriedTools: string[] = [];
    const seenToolNames = new Set<string>();
    for (const rawTool of rawInput.queriedTools ?? []) {
      if (typeof rawTool !== "string") continue;
      const trimmed = rawTool.trim();
      if (!trimmed) continue;
      const sanitizedTool = sanitizeSecrets(trimmed).trim().slice(0, 128);
      if (!sanitizedTool || seenToolNames.has(sanitizedTool)) continue;
      seenToolNames.add(sanitizedTool);
      normalizedQueriedTools.push(sanitizedTool);
      if (normalizedQueriedTools.length >= 20) break;
    }

    const rawFallbackReason = typeof rawInput.fallbackReason === "string" ? rawInput.fallbackReason.trim() : "";
    const normalizedFallbackReason = rawFallbackReason
      ? sanitizeSecrets(rawFallbackReason).trim().slice(0, 500)
      : "";

    const sourceWarnings: string[] = [];
    if (planSource === "local_index") {
      if (settings.ai.requireServiceMapSource === true) {
        throw new Error(
          "[SERVICE_MAP_SOURCE_REQUIRED] 当前主机已开启强制必查服务地图/本体硬门禁，禁止以 planSource=\"local_index\" 回退；请先通过 pcc 调用服务地图/本体工具（环境隔离实例请按工具提示显式传入对应 env 参数），或前往「设置 → Multi-Repo」关闭硬门禁 / 点击「跳过拉仓 · 解锁当前对话」",
        );
      }
      if (!normalizedFallbackReason) {
        throw new Error(
          "[PLAN_SOURCE_FALLBACK_REASON_REQUIRED] 回退本地仓库索引（planSource=\"local_index\"）时必须填写 fallbackReason 说明未命中或失败原因",
        );
      }
      sourceWarnings.push(
        `本次选仓未命中服务地图/本体，已回退本地仓库索引（原因：${normalizedFallbackReason}），请重点核对仓库清单、角色与发布顺序`,
      );
    } else {
      if (normalizedQueriedTools.length === 0) {
        throw new Error(
          `[PLAN_SOURCE_TOOLS_REQUIRED] 申报 planSource="${planSource}" 时，queriedTools 至少需列出 1 个实际调用的服务地图/本体工具名`,
        );
      }
    }

    // service_map / ontology 不落无意义的 fallbackReason；hybrid 仅保留非空值
    const persistedFallbackReason =
      planSource === "local_index" || planSource === "hybrid"
        ? normalizedFallbackReason || undefined
        : undefined;

    const combinedText = [meta.originalRequirementText ?? "", meta.supplementedRequirementText ?? ""]
      .filter(Boolean)
      .join("\n\n");
    const hasSubstantive = detectHasSubstantiveRequirementText(combinedText);

    const mappedRepos: WorkspacePlanRepo[] = (rawInput.repos ?? []).map((repo, idx) => {
      const cleanAlias = repo.alias.trim() || `repo-${idx + 1}`;
      const parsedRole = repo.role !== undefined ? RepoRoleSchema.parse(repo.role) : undefined;
      const parsedServiceMeta =
        repo.serviceMeta !== undefined ? RepoServiceMetaSchema.parse(sanitizeRecord(repo.serviceMeta)) : undefined;
      const isReference = parsedRole === "reference";
      const cleanBranch = isReference
        ? (repo.branch?.trim() || repo.baseBranch?.trim() || "")
        : (repo.branch?.trim() || `feat/${meta.slug}`);
      return {
        key: repo.key?.trim() || `${cleanAlias}-${idx + 1}`,
        selected: repo.selected ?? true,
        serviceName: repo.serviceName?.trim() || cleanAlias,
        alias: cleanAlias,
        sourceKind: repo.sourceKind ?? (repo.projectId ? "registered" : repo.repoRoot ? "local_unregistered" : repo.gitUrl ? "remote_clone" : "unresolved"),
        projectId: repo.projectId ?? null,
        repoRoot: repo.repoRoot ?? null,
        gitUrl: repo.gitUrl ?? null,
        branchMode: repo.branchMode ?? "branch-off",
        baseBranch: repo.baseBranch ?? null,
        branch: cleanBranch,
        reason: sanitizeSecrets(repo.reason ?? "").slice(0, 600),
        ...(parsedRole ? { role: parsedRole } : {}),
        ...(parsedServiceMeta ? { serviceMeta: parsedServiceMeta } : {}),
        availableLocalBranches: [],
        availableRemoteBranches: [],
        occupiedByWorktrees: {},
        blockingIssues: [],
      };
    });

    const normalizedRepos = applyReworkRepoBranchDefaults(mappedRepos, meta.seedContext?.reworkRepos, {
      defaultAutoBranch: `feat/${meta.slug}`,
    });

    const parsedReleaseOrder =
      rawInput.releaseOrder !== undefined
        ? ReleaseOrderSchema.parse(rawInput.releaseOrder.map((item) => sanitizeSecrets(item)))
        : meta.releaseOrder;
    const parsedMapSnapshotId =
      rawInput.mapSnapshotId !== undefined && rawInput.mapSnapshotId.trim().length > 0
        ? sanitizeSecrets(rawInput.mapSnapshotId.trim()).slice(0, 128)
        : meta.mapSnapshotId;

    if (
      planSource !== "local_index" &&
      !parsedMapSnapshotId &&
      normalizedRepos.every((repo) => !repo.serviceMeta)
    ) {
      sourceWarnings.push(
        "已申报来源为服务地图/本体，但缺失 mapSnapshotId 与各仓 serviceMeta，建议补充快照 ID 或服务元数据以便审阅溯源",
      );
    }

    const dedupedWarnings = Array.from(
      new Set([...(rawInput.warnings ?? []).map((w) => sanitizeSecrets(w)), ...sourceWarnings]),
    );

    const draftPlan: WorkspacePlan = {
      requirementText: combinedText || "待补充需求",
      requirementSummary: sanitizeSecrets(rawInput.summary?.trim() || deriveTitleFromRequirement(combinedText)).slice(0, 4000),
      hasSubstantiveText: hasSubstantive,
      externalOnlyFailedResolvedByUser: false,
      externalRefs: [],
      title: deriveTitleFromRequirement(combinedText),
      slug: meta.slug,
      workspaceKind: "multi",
      workspaceKindLockedMulti: true,
      repos: normalizedRepos,
      globalBlockingIssues: [],
      warnings: dedupedWarnings,
      ...(meta.externalIssueId ? { externalIssueId: meta.externalIssueId } : {}),
      ...(meta.externalIssueIdentifier ? { externalIssueIdentifier: meta.externalIssueIdentifier } : {}),
      ...(meta.externalProjectAlias ? { externalProjectAlias: meta.externalProjectAlias } : {}),
      ...(parsedReleaseOrder ? { releaseOrder: parsedReleaseOrder } : {}),
      ...(parsedMapSnapshotId ? { mapSnapshotId: parsedMapSnapshotId } : {}),
      planSource,
      ...(normalizedQueriedTools.length > 0 ? { queriedTools: normalizedQueriedTools } : {}),
      ...(persistedFallbackReason ? { fallbackReason: persistedFallbackReason } : {}),
      ...(meta.seedContext ? { seedContext: meta.seedContext } : {}),
    };

    const hydrated = await hydrateWorkspacePlan(draftPlan, false, {
      paseo: paseo as PlanHydratorDeps["paseo"],
      settings,
      gitCloneDeps: deps.gitCloneDeps,
      ...deps.hydratorDeps,
    });

    const externalLinkBlocked = !detectHasSubstantiveRequirementText(combinedText, hydrated.plan.externalRefs);
    const nextVersion = (meta.pendingPlan?.planVersion ?? 0) + 1;
    const nowIso = nowFn().toISOString();

    const pendingPlan: PendingPlan = {
      planVersion: nextVersion,
      summary: hydrated.plan.requirementSummary,
      repos: hydrated.plan.repos,
      ...(hydrated.plan.releaseOrder ? { releaseOrder: hydrated.plan.releaseOrder } : {}),
      ...(hydrated.plan.mapSnapshotId ? { mapSnapshotId: hydrated.plan.mapSnapshotId } : {}),
      planSource,
      ...(normalizedQueriedTools.length > 0 ? { queriedTools: normalizedQueriedTools } : {}),
      ...(persistedFallbackReason ? { fallbackReason: persistedFallbackReason } : {}),
      warnings: hydrated.plan.warnings,
      externalLinkBlocked,
      updatedAt: nowIso,
    };

    const draftNextMeta: MultiRepoMeta = {
      ...meta,
      planningPhase: "proposal_ready",
      pendingPlan,
      ...(hydrated.plan.releaseOrder ? { releaseOrder: hydrated.plan.releaseOrder } : {}),
      ...(hydrated.plan.mapSnapshotId ? { mapSnapshotId: hydrated.plan.mapSnapshotId } : {}),
    };

    let v2ProposalEvent: AssistantProjectEvent | undefined;
    let nextMeta: MultiRepoMeta = draftNextMeta;
    if (isV2ManagedAssistantWorkspace(draftNextMeta)) {
      const syncedState = await syncProjectStateWithRepos(draftNextMeta, {
        workspaceId,
        nowFn,
        refreshStandards: false,
        projectsMemoryRootDir: deps.projectsMemoryRootDir,
      });
      const metaWithState: MultiRepoMeta = {
        ...draftNextMeta,
        ...(syncedState ? { projectState: syncedState } : {}),
      };
      const selectedAliases = pendingPlan.repos.filter((r) => r.selected).map((r) => r.alias);
      const appended = appendEventToOutbox(
        metaWithState,
        {
          dedupKey: buildProposalReadyDedupKey(workspaceId, nextVersion),
          kind: "proposal_ready",
          workspaceId,
          summary: `候选仓库提案 v${nextVersion} 已就绪（${selectedAliases.length} 仓：${selectedAliases.join(", ") || "待确认"}），等待用户确认建仓`,
          requiresUserConfirmation: true,
          devAuthorizationRequired: false,
          payload: {
            planVersion: nextVersion,
            selectedAliases,
            planSource,
            externalLinkBlocked,
          },
        },
        nowIso,
      );
      v2ProposalEvent = appended.event;
      nextMeta = {
        ...metaWithState,
        assistantEvents: appended.outbox,
      };
    }

    await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "submitPlanningProposal");
    index.set(workspaceId, nextMeta);
    emitWorkspaceTopologyChanged({
      workspaceId,
      action: "created",
      repoCount: nextMeta.repos.length,
      updatedAt: nowIso,
    });

    registry.emit(buildProgressEventFromMeta(workspaceId, "plan_updated", nextMeta, nowIso));

    return {
      workspaceId,
      planningPhase: "proposal_ready" as const,
      pendingPlan,
      meta: nextMeta,
      v2ProposalEvent,
    };
  });

  // V2 受管个人助理工作区：走宿主原生订阅 + timeline.append 回传事件，严禁发 DC / attention-bridge
  if (isV2ManagedAssistantWorkspace(result.meta)) {
    if (result.v2ProposalEvent) {
      await deliverAndPersistAssistantEvent(paseo, workspaceId, result.meta, result.v2ProposalEvent, deps).catch(
        () => {},
      );
    }
    return {
      workspaceId: result.workspaceId,
      planningPhase: result.planningPhase,
      pendingPlan: result.pendingPlan,
      meta: result.meta,
    };
  }

  // 焊点 3（Contract-3）：提案就绪后在工作区锁外发送桌面通知并写入 P1 attention-bridge 事件（全链路 fail-open）
  try {
    const attentionClient = deps.attentionClient ?? defaultAttentionClient;
    const dedupKey = buildProposalReadyDedupKey(workspaceId, result.pendingPlan.planVersion);
    const selectedRepoCount = result.pendingPlan.repos.filter((r) => r.selected).length;
    const planningAgentId = result.meta.planningSession?.agentId;
    const cleanSummary = sanitizeAttentionText(result.pendingPlan.summary, 240);
    const title = "选仓提案就绪 · 待确认开工";
    const body = cleanSummary
      ? `已定位 ${selectedRepoCount} 个代码仓：${cleanSummary}`
      : `已定位 ${selectedRepoCount} 个代码仓，等待确认开工`;

    const desktopStatus = await attentionClient.sendDesktopNotificationSafe(deps.notifications, {
      title,
      body,
      key: dedupKey,
      open: planningAgentId
        ? { type: "agent", agentId: planningAgentId }
        : { type: "workspace", workspaceId },
      data: {
        kind: "planning_proposal_ready",
        workspaceId,
        planVersion: result.pendingPlan.planVersion,
      },
    });

    await attentionClient.emitAttentionEvent(
      {
        priority: "P1",
        kind: "planning_proposal_ready",
        title,
        summary: body,
        workspaceId,
        ...(planningAgentId ? { agentId: planningAgentId } : {}),
        ...(result.meta.externalIssueId ? { issueId: result.meta.externalIssueId } : {}),
        ...(result.meta.externalIssueIdentifier
          ? { issueIdentifier: result.meta.externalIssueIdentifier }
          : {}),
        desktopStatus,
        escalateAfterSeconds: DEFAULT_P1_ESCALATE_AFTER_SECONDS,
        dedupKey,
        actions: [
          {
            id: "open_paseo",
            label: "前往 Paseo 确认",
            style: "primary",
            actionType: "open_paseo",
            payload: {
              workspaceId,
              ...(planningAgentId ? { agentId: planningAgentId } : {}),
              planVersion: result.pendingPlan.planVersion,
            },
          },
          {
            id: "dismiss",
            label: "稍后处理",
            style: "default",
            actionType: "dismiss",
            payload: { dedupKey },
          },
        ],
      },
      { bridgeDir: deps.attentionBridgeDir, nowFn },
    );
  } catch {
    // attention-bridge 与桌面通知严格 fail-open，绝不阻断提案提交主流程
  }

  return result;
}

/**
 * 3. 用户在规划面板补充需求说明：
 * 锁内校验乐观版本号 → 落盘 `supplementedRequirementText` → 合并原文重算 `externalLinkBlocked` →
 * 若已有 `pendingPlan` 则重算阻断、递增 `planVersion` 并清空旧 `manualOverrideConfirmed`。
 */
export async function supplementPlanningRequirement(
  paseo: AiSessionPlanningPaseoApi,
  rawInput: unknown,
  deps: AiSessionPlanningDeps = {},
): Promise<SupplementPlanningRequirementOutput> {
  const input = SupplementPlanningRequirementInputSchema.parse(rawInput);
  const nowFn = deps.nowFn ?? (() => new Date());
  const registry = deps.registry ?? defaultAiSessionPlanningRegistry;
  const index = deps.index ?? defaultMultiRepoIndex;

  return withWorkspaceLock(input.workspaceId, async () => {
    const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, { strictRefresh: true });
    const phase = resolveWorkspacePlanningPhase(meta);
    if (phase === "ready" || phase === "provisioning") {
      throw new Error(`[INVALID_PLANNING_PHASE] 当前工作区处于 "${phase}" 阶段，禁止修改补充需求`);
    }

    if (input.expectedPlanVersion !== undefined && meta.pendingPlan?.planVersion !== input.expectedPlanVersion) {
      throw new Error(
        `[PLAN_VERSION_CONFLICT] 提案版本号已变化（当前 v${meta.pendingPlan?.planVersion ?? 0}，期望 v${input.expectedPlanVersion}），请刷新后再补充`,
      );
    }

    const sanitizedAppend = sanitizeSecrets(input.supplementedRequirementText);
    const nextSupplemented = (
      meta.supplementedRequirementText
        ? `${meta.supplementedRequirementText}\n\n${sanitizedAppend}`
        : sanitizedAppend
    ).slice(0, 20_000);
    const combinedText = [meta.originalRequirementText ?? "", nextSupplemented].filter(Boolean).join("\n\n");
    const externalLinkBlocked = !detectHasSubstantiveRequirementText(combinedText);
    const nowIso = nowFn().toISOString();

    let nextPendingPlan: PendingPlan | undefined = meta.pendingPlan;
    if (meta.pendingPlan) {
      nextPendingPlan = {
        ...meta.pendingPlan,
        planVersion: meta.pendingPlan.planVersion + 1,
        externalLinkBlocked,
        manualOverrideConfirmed: undefined,
        updatedAt: nowIso,
      };
    }

    const nextMeta: MultiRepoMeta = {
      ...meta,
      supplementedRequirementText: nextSupplemented,
      ...(nextPendingPlan ? { pendingPlan: nextPendingPlan } : {}),
    };

    await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "supplementPlanningRequirement");
    index.set(input.workspaceId, nextMeta);
    registry.emit(buildProgressEventFromMeta(input.workspaceId, "plan_updated", nextMeta, nowIso));

    return {
      workspaceId: input.workspaceId,
      planningPhase: resolveWorkspacePlanningPhase(nextMeta),
      meta: nextMeta,
      externalLinkBlocked,
    };
  });
}

/**
 * 4. 查询最新规划态：
 * 对进程重启后滞留 `provisioning` 且内存中已无对应活跃任务的孤儿状态，自动在锁内转写为可重试 `failed` 态并给出明确中文恢复提示。
 */
export async function getPlanningState(
  paseo: AiSessionPlanningPaseoApi,
  rawInput: unknown,
  deps: AiSessionPlanningDeps = {},
): Promise<GetPlanningStateOutput> {
  const input = GetPlanningStateInputSchema.parse(rawInput);
  const nowFn = deps.nowFn ?? (() => new Date());
  const registry = deps.registry ?? defaultAiSessionPlanningRegistry;
  const index = deps.index ?? defaultMultiRepoIndex;

  // 改动原因：无活跃内存批任务时强制从宿主刷新 metadata 并回写索引，消除旧缓存掩盖 proposal_ready（QA TC-MRA002-03）
  const strictRefresh = !registry.activeBatchTasks.has(input.workspaceId);
  const { meta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, { strictRefresh });
  index.set(input.workspaceId, meta);
  const phase = resolveWorkspacePlanningPhase(meta);

  if (phase === "provisioning" && !registry.activeBatchTasks.has(input.workspaceId)) {
    return withWorkspaceLock(input.workspaceId, async () => {
      const { handle, meta: freshMeta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, {
        strictRefresh: true,
      });
      const freshPhase = resolveWorkspacePlanningPhase(freshMeta);
      if (freshPhase === "provisioning" && !registry.activeBatchTasks.has(input.workspaceId)) {
        const nowIso = nowFn().toISOString();
        const notice = "检测到服务曾重启或建仓任务已中断，滞留的建仓状态已自动恢复为失败态，请核对后重试";
        const nextBatchProgress: BatchProgress = freshMeta.batchProgress
          ? {
              ...freshMeta.batchProgress,
              status: "failed",
              currentRepo: undefined,
              error: notice,
              updatedAt: nowIso,
            }
          : {
              txnId: `recovered-${Date.now()}`,
              status: "failed",
              total: 0,
              completed: 0,
              steps: [],
              error: notice,
              updatedAt: nowIso,
            };
        const draftNextMeta: MultiRepoMeta = {
          ...freshMeta,
          planningPhase: "failed",
          batchProgress: nextBatchProgress,
        };
        let nextMeta: MultiRepoMeta = draftNextMeta;
        let recoveredEvent: AssistantProjectEvent | undefined;
        if (isV2ManagedAssistantWorkspace(draftNextMeta)) {
          const syncedState = await syncProjectStateWithRepos(draftNextMeta, {
            workspaceId: input.workspaceId,
            nowFn,
            refreshStandards: false,
            projectsMemoryRootDir: deps.projectsMemoryRootDir,
          });
          const withState: MultiRepoMeta = {
            ...draftNextMeta,
            ...(syncedState ? { projectState: syncedState } : {}),
          };
          const appended = appendEventToOutbox(
            withState,
            {
              dedupKey: `provision_failed:${input.workspaceId}:${nextBatchProgress.txnId}`,
              kind: "provision_failed",
              workspaceId: input.workspaceId,
              summary: notice,
              requiresUserConfirmation: false,
              devAuthorizationRequired: false,
              payload: { txnId: nextBatchProgress.txnId, recoveredFromStaleProvisioning: true },
            },
            nowIso,
          );
          recoveredEvent = appended.event;
          nextMeta = { ...withState, assistantEvents: appended.outbox };
        }
        await persistWorkspaceMetaWithRollback(handle, freshMeta, nextMeta, "getPlanningState:recoverStaleProvisioning");
        index.set(input.workspaceId, nextMeta);
        registry.emit(buildProgressEventFromMeta(input.workspaceId, "failed", nextMeta, nowIso, notice));
        if (recoveredEvent) {
          void deliverAndPersistAssistantEvent(paseo, input.workspaceId, nextMeta, recoveredEvent, deps).catch(
            () => {},
          );
        }
        return {
          workspaceId: input.workspaceId,
          planningOrigin: nextMeta.planningOrigin,
          planningPhase: "failed",
          meta: nextMeta,
          notice,
        };
      }
      return {
        workspaceId: input.workspaceId,
        planningOrigin: freshMeta.planningOrigin,
        planningPhase: freshPhase,
        meta: freshMeta,
      };
    });
  }

  // R11：读取处于 verified 态的 V2 工作区时重新核验各仓真实 HEAD 与验收就绪态；
  // 版本变化或无法核验时仅返回降级投影并刷新内存索引，未变化时保留原对象避免 revision 抖动
  if (
    isV2ManagedAssistantWorkspace(meta) &&
    phase === "ready" &&
    meta.projectState?.acceptanceStatus === "verified"
  ) {
    const prevState = meta.projectState;
    const prevStage = computeDerivedProjectStage(meta, prevState);
    const prevHeadByRepoId = new Map(prevState.members.map((m) => [m.repoId, m.headSha]));
    const syncedState = await syncProjectStateWithRepos(meta, {
      workspaceId: input.workspaceId,
      nowFn,
      refreshStandards: false,
      projectsMemoryRootDir: deps.projectsMemoryRootDir,
    });
    if (syncedState) {
      const headChanged = syncedState.members.some(
        (m) => (prevHeadByRepoId.get(m.repoId) ?? undefined) !== (m.headSha ?? undefined),
      );
      if (
        headChanged ||
        syncedState.acceptanceStatus !== prevState.acceptanceStatus ||
        syncedState.stage !== prevStage
      ) {
        const projectedMeta: MultiRepoMeta = {
          ...meta,
          projectState: syncedState,
        };
        index.set(input.workspaceId, projectedMeta);
        return {
          workspaceId: input.workspaceId,
          planningOrigin: projectedMeta.planningOrigin,
          planningPhase: phase,
          meta: projectedMeta,
        };
      }
    }
  }

  return {
    workspaceId: input.workspaceId,
    planningOrigin: meta.planningOrigin,
    planningPhase: phase,
    meta,
  };
}

async function updateBatchProgressInMeta(
  paseo: AiSessionPlanningPaseoApi,
  workspaceId: string,
  txnId: string,
  updater: (prev: BatchProgress) => BatchProgress,
  registry: AiSessionPlanningRegistry,
  index: MultiRepoIndex,
  nowFn: () => Date,
): Promise<void> {
  const nextMeta = await withWorkspaceLock(workspaceId, async () => {
    const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
    if (!meta.batchProgress || meta.batchProgress.txnId !== txnId) {
      return null;
    }
    const updatedProgress = updater(meta.batchProgress);
    const updatedMeta: MultiRepoMeta = {
      ...meta,
      batchProgress: updatedProgress,
    };
    await persistWorkspaceMetaWithRollback(handle, meta, updatedMeta, "updateBatchProgress");
    index.set(workspaceId, updatedMeta);
    return updatedMeta;
  });
  if (nextMeta) {
    registry.emit(buildProgressEventFromMeta(workspaceId, "batch_progress", nextMeta, nowFn().toISOString()));
  }
}

/**
 * 清理或复用重启/重试场景下同路径残留 worktree（CR P1-1 / P1-3 / P1-5）：
 * - 不存在目录时直接返回 `"clean"`（若源仓仍有孤立登记则精准摘除该条目）；
 * - 存在目录且属本仓工作树时，使用含 `--ignored=matching` 的 status 判据检查未提交与本地忽略文件（如 `.env.local`），非空则抛出 `[DIRTY_RESIDUAL_WORKTREE]` 保留现场；
 * - 若状态干净且当前正检出为 `targetBranch`（且 `HEAD` 可解析），返回 `"reuse"` 直接复用，避免 `branch-off` 重试撞上 `target_branch_exists_local`；
 * - 若状态干净但检出的是其他分支，安全移除后返回 `"clean"` 以便重建目标分支。
 */
async function ensureCleanWorktreeSlotForRetry(
  resolvedRepoRoot: string,
  worktreePath: string,
  alias: string,
  targetBranch: string,
  isReferenceDetached = false,
): Promise<"clean" | "reuse"> {
  const realRepoRoot = await fs.realpath(resolvedRepoRoot).catch(() => path.resolve(resolvedRepoRoot));
  const listOut = await runGit(resolvedRepoRoot, ["worktree", "list", "--porcelain"]);
  const registeredPaths = new Set<string>();
  for (const rawLine of listOut.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("worktree ")) {
      const wt = line.slice("worktree ".length).trim();
      if (wt) {
        registeredPaths.add(await fs.realpath(wt).catch(() => path.resolve(wt)));
      }
    }
  }

  let exists = true;
  try {
    await fs.lstat(worktreePath);
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") {
      exists = false;
    } else {
      throw err;
    }
  }

  const realWt = await fs.realpath(worktreePath).catch(() => path.resolve(worktreePath));
  if (!exists) {
    if (registeredPaths.has(realWt) && realWt !== realRepoRoot) {
      await runGit(resolvedRepoRoot, ["worktree", "remove", "--force", worktreePath]).catch(() => {});
    }
    return "clean";
  }

  const isRegisteredInRepo = registeredPaths.has(realWt) && realWt !== realRepoRoot;
  const [repoCommonRes, wtCommonRes] = await Promise.all([
    runGitRaw(resolvedRepoRoot, ["rev-parse", "--git-common-dir"]),
    runGitRaw(worktreePath, ["rev-parse", "--git-common-dir"]),
  ]);
  const repoCommonDir = repoCommonRes.code === 0 ? repoCommonRes.stdout.trim() : "";
  const wtCommonDir = wtCommonRes.code === 0 ? wtCommonRes.stdout.trim() : "";
  const realRepoCommon = repoCommonDir
    ? await fs.realpath(path.resolve(resolvedRepoRoot, repoCommonDir)).catch(() => path.resolve(resolvedRepoRoot, repoCommonDir))
    : "";
  const realWtCommon = wtCommonDir
    ? await fs.realpath(path.resolve(worktreePath, wtCommonDir)).catch(() => path.resolve(worktreePath, wtCommonDir))
    : "";

  if (!isRegisteredInRepo || !realRepoCommon || realRepoCommon !== realWtCommon) {
    throw new Error(
      `[EXTERNAL_RESIDUAL_DIR] 子仓 "${alias}" 目标目录 ${worktreePath} 已存在外部目录或非本仓工作树，请先手动移走或清理后再重试`,
    );
  }

  // 复用 provisioner.ts 的留存判据：覆盖 tracked、untracked 与本地 ignored 文件，严禁静默强删丢失 `.env.local` 等本地文件（CR P1-1）
  const dirtyStatus = await runGit(worktreePath, [
    "status",
    "--porcelain=v1",
    "-z",
    "-uall",
    "--ignored=matching",
    "--ignore-submodules=none",
  ]);
  if (dirtyStatus.length > 0) {
    throw new Error(
      `[DIRTY_RESIDUAL_WORKTREE] 子仓 "${alias}" 残留工作树 ${worktreePath} 包含未提交改动或本地忽略文件，请先提交或清理后再重试`,
    );
  }

  // 若干净残留 worktree 已正检出目标分支（或参考仓处于 detached HEAD 且 HEAD 可解析），直接复用，避免重试撞上已有分支阻断（CR P1-3 + W3）
  const [symRefRes, headShaRes] = await Promise.all([
    runGitRaw(worktreePath, ["symbolic-ref", "--short", "HEAD"]),
    runGitRaw(worktreePath, ["rev-parse", "--verify", "HEAD^{commit}"]),
  ]);
  const checkedOutBranch = symRefRes.code === 0 ? symRefRes.stdout.trim() : "";
  if (isReferenceDetached && checkedOutBranch === "" && headShaRes.code === 0 && headShaRes.stdout.trim().length > 0) {
    return "reuse";
  }
  if (!isReferenceDetached && checkedOutBranch === targetBranch && headShaRes.code === 0 && headShaRes.stdout.trim().length > 0) {
    return "reuse";
  }

  // 属本仓、干净且检出其他分支的残留 worktree：安全移除后由后续 createSingleWorktree 重新挂载目标分支
  await runGit(resolvedRepoRoot, ["worktree", "remove", "--force", worktreePath]);
  return "clean";
}

async function runBatchAttachInBackground(
  paseo: AiSessionPlanningPaseoApi,
  settings: MultiRepoSettings,
  workspaceId: string,
  rootDir: string,
  slug: string,
  selectedRepos: readonly WorkspacePlanRepo[],
  task: ActiveBatchTask,
  opts: {
    leadProfileIdOverride?: string;
    deps: AiSessionPlanningDeps;
    registry: AiSessionPlanningRegistry;
    index: MultiRepoIndex;
    nowFn: () => Date;
  },
): Promise<void> {
  const { deps, registry, index, nowFn } = opts;
  const newBindings: Array<MultiRepoMeta["repos"][number]> = [];
  const finalBindingsByAlias = new Map<string, MultiRepoMeta["repos"][number]>();
  const stepOutcomesByAlias = new Map<string, { readonly fetchedFromRemote?: boolean; readonly checkedOutSha?: string }>();
  let currentAlias = selectedRepos[0]?.alias ?? "";
  let committedReadyHandle: ProvisionerWorkspaceHandle | null = null;
  let committedReadyMeta: MultiRepoMeta | null = null;

  try {
    const { meta: initialBatchMeta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
    const existingByAlias = new Map(initialBatchMeta.repos.map((r) => [r.alias, r]));

    for (let i = 0; i < selectedRepos.length; i += 1) {
      const repo = selectedRepos[i]!;
      currentAlias = repo.alias;

      if (deps.onBeforeRepoAttachForTest) {
        await deps.onBeforeRepoAttachForTest(repo.alias, i);
      }
      if (task.abortController.signal.aborted) {
        throw new BatchCancelledError();
      }

      // 改动原因：若该子仓已在 meta.repos 登记且工作树目录有效，直接复用跳过重复建仓（CR P1-5）
      const existingBinding = existingByAlias.get(repo.alias);
      if (existingBinding) {
        const probeExisting = await runGitRaw(existingBinding.worktreePath, ["rev-parse", "--is-inside-work-tree"]).catch(
          () => ({ code: 1 }),
        );
        if (probeExisting.code === 0) {
          finalBindingsByAlias.set(repo.alias, existingBinding);
          const headRes = await runGitRaw(existingBinding.worktreePath, ["rev-parse", "--short=8", "HEAD"]).catch(
            () => ({ code: 1, stdout: "" }),
          );
          const reusedSha = headRes.code === 0 ? headRes.stdout.trim() || undefined : undefined;
          const outcome = reusedSha ? { checkedOutSha: reusedSha } : {};
          stepOutcomesByAlias.set(repo.alias, outcome);
          await updateBatchProgressInMeta(
            paseo,
            workspaceId,
            task.txnId,
            (prev) => ({
              ...prev,
              completed: i + 1,
              steps: prev.steps.map((step) =>
                step.alias === repo.alias ? { ...step, status: "done", ...outcome } : step,
              ),
              updatedAt: nowFn().toISOString(),
            }),
            registry,
            index,
            nowFn,
          );
          continue;
        }
      }

      const needsClone = !repo.repoRoot && Boolean(repo.gitUrl);
      await updateBatchProgressInMeta(
        paseo,
        workspaceId,
        task.txnId,
        (prev) => ({
          ...prev,
          currentRepo: repo.alias,
          steps: prev.steps.map((step) =>
            step.alias === repo.alias ? { ...step, status: needsClone ? "cloning" : "attaching" } : step,
          ),
          updatedAt: nowFn().toISOString(),
        }),
        registry,
        index,
        nowFn,
      );

      let resolvedRepoRoot = "";
      let resolvedProjectId = repo.projectId ?? "";

      if (repo.repoRoot) {
        resolvedRepoRoot = await assertValidGitRepo(repo.repoRoot);
        if (!resolvedProjectId) {
          const regRes = await registerProject({ path: resolvedRepoRoot, useGitRoot: true }, deps.projectBrowserDeps);
          resolvedProjectId = regRes.projectId;
        }
      } else if (repo.gitUrl) {
        const validation = validateGitUrl(repo.gitUrl, {
          allowLoopbackHttpForTest: deps.gitCloneDeps?.allowLoopbackHttpForTest ?? false,
        });
        if (!validation.ok) {
          throw new Error(`[${validation.code}] ${validation.message}`);
        }
        const cloneRes = await cloneRepoToBaseDir(
          {
            gitUrl: repo.gitUrl,
            cloneBaseDir: settings.ai.cloneBaseDir,
            signal: task.abortController.signal,
            register: true,
          },
          deps.gitCloneDeps,
        );
        resolvedRepoRoot = cloneRes.repoRoot;
        resolvedProjectId = cloneRes.projectId ?? "";
      } else {
        throw new Error(`[UNRESOLVED_REPO] 子仓 "${repo.alias}" 缺少可用本地路径或远端仓库地址`);
      }

      if (!resolvedProjectId) {
        throw new Error(`[REGISTER_FAILED] 子仓 "${repo.alias}" 未获得有效项目 ID`);
      }

      if (task.abortController.signal.aborted) {
        throw new BatchCancelledError();
      }

      await updateBatchProgressInMeta(
        paseo,
        workspaceId,
        task.txnId,
        (prev) => ({
          ...prev,
          currentRepo: repo.alias,
          steps: prev.steps.map((step) => (step.alias === repo.alias ? { ...step, status: "attaching" } : step)),
          updatedAt: nowFn().toISOString(),
        }),
        registry,
        index,
        nowFn,
      );

      const isReference = repo.role === "reference";
      const baseBranch = isReference
        ? (repo.baseBranch?.trim() || repo.branch?.trim() || "main")
        : (repo.baseBranch?.trim() || "main");
      const targetBranch = isReference
        ? baseBranch
        : (repo.branch?.trim() || `feat/${slug}`);
      const isReferenceDetached = isReference;
      const worktreePath = resolveSafeWorktreeDir(rootDir, repo.alias);

      // 改动原因：重启/重试时校验并复用同分支干净 worktree，或清理其它分支干净残留 worktree（CR P1-1 / P1-3 / P1-5 / W3）
      const slotStatus = await ensureCleanWorktreeSlotForRetry(
        resolvedRepoRoot,
        worktreePath,
        repo.alias,
        targetBranch,
        isReferenceDetached,
      );

      let fetchedFromRemote = false;
      let checkedOutSha: string | undefined;

      if (slotStatus !== "reuse") {
        const createdAttempt = await createSingleWorktree(
          resolvedRepoRoot,
          worktreePath,
          {
            projectId: resolvedProjectId,
            repoRoot: resolvedRepoRoot,
            alias: repo.alias,
            baseBranch,
            branch: isReferenceDetached ? "" : targetBranch,
            branchMode: repo.branchMode,
            ...(repo.role ? { role: repo.role } : {}),
            ...(repo.serviceMeta ? { serviceMeta: sanitizeRecord(repo.serviceMeta) } : {}),
          },
          (attempt) => {
            task.attempts.push(attempt);
          },
          {
            signal: task.abortController.signal,
          },
        );
        fetchedFromRemote = createdAttempt.fetchedFromRemote === true;
        if (createdAttempt.baseCommitSha) {
          checkedOutSha = createdAttempt.baseCommitSha.slice(0, 8);
        }
      }
      if (!checkedOutSha) {
        const headRes = await runGitRaw(worktreePath, ["rev-parse", "--short=8", "HEAD"]).catch(() => ({
          code: 1,
          stdout: "",
        }));
        if (headRes.code === 0 && headRes.stdout.trim()) {
          checkedOutSha = headRes.stdout.trim();
        }
      }
      const stepOutcome = {
        ...(fetchedFromRemote ? { fetchedFromRemote: true } : {}),
        ...(checkedOutSha ? { checkedOutSha } : {}),
      };
      stepOutcomesByAlias.set(repo.alias, stepOutcome);

      const createdBinding: RepoBinding = {
        id: crypto.randomUUID(),
        projectId: resolvedProjectId,
        alias: repo.alias,
        repoRoot: resolvedRepoRoot,
        worktreePath,
        baseBranch,
        branch: targetBranch,
        ...(repo.role ? { role: repo.role } : {}),
        ...(repo.serviceMeta ? { serviceMeta: sanitizeRecord(repo.serviceMeta) } : {}),
      };
      newBindings.push(createdBinding);
      finalBindingsByAlias.set(repo.alias, createdBinding);

      await updateBatchProgressInMeta(
        paseo,
        workspaceId,
        task.txnId,
        (prev) => ({
          ...prev,
          completed: i + 1,
          steps: prev.steps.map((step) =>
            step.alias === repo.alias ? { ...step, status: "done", ...stepOutcome } : step,
          ),
          updatedAt: nowFn().toISOString(),
        }),
        registry,
        index,
        nowFn,
      );
    }

    if (task.abortController.signal.aborted) {
      throw new BatchCancelledError();
    }

    // 全部仓库挂载完成：更新元数据至 ready 态并写 AGENTS.md（含结构化需求上下文），并归档规划只读会话
    let readyHandle: ProvisionerWorkspaceHandle | null = null;
    const readyMeta = await withWorkspaceLock(workspaceId, async () => {
      if (task.abortController.signal.aborted) {
        throw new BatchCancelledError();
      }
      const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
      readyHandle = handle;

      const nowIso = nowFn().toISOString();
      const combinedReq = [meta.originalRequirementText ?? "", meta.supplementedRequirementText ?? ""]
        .filter(Boolean)
        .join("\n\n");
      const effectiveReleaseOrder = meta.pendingPlan?.releaseOrder ?? meta.releaseOrder;
      const effectiveMapSnapshotId = meta.pendingPlan?.mapSnapshotId ?? meta.mapSnapshotId;
      const effectivePlanSource = meta.pendingPlan?.planSource;
      const effectiveQueriedTools = meta.pendingPlan?.queriedTools;
      const effectiveFallbackReason = meta.pendingPlan?.fallbackReason;
      const reqContext = sanitizeRecord(
        RequirementContextSchema.parse({
          version: 1,
          createdAt: nowIso,
          requirementText: combinedReq || "（空）",
          requirementSummary: meta.pendingPlan?.summary?.trim() || deriveTitleFromRequirement(combinedReq),
          externalRefs: [],
          ...(meta.externalIssueId ? { externalIssueId: meta.externalIssueId } : {}),
          ...(meta.externalIssueIdentifier ? { externalIssueIdentifier: meta.externalIssueIdentifier } : {}),
          ...(meta.externalProjectAlias ? { externalProjectAlias: meta.externalProjectAlias } : {}),
          ...(effectiveReleaseOrder ? { releaseOrder: effectiveReleaseOrder } : {}),
          ...(effectiveMapSnapshotId ? { mapSnapshotId: effectiveMapSnapshotId } : {}),
          ...(effectivePlanSource ? { planSource: effectivePlanSource } : {}),
          ...(effectiveQueriedTools && effectiveQueriedTools.length > 0
            ? { queriedTools: effectiveQueriedTools }
            : {}),
          ...(effectiveFallbackReason ? { fallbackReason: effectiveFallbackReason } : {}),
          repos: selectedRepos.map((repo) => {
            const binding = finalBindingsByAlias.get(repo.alias)!;
            return {
              alias: binding.alias,
              serviceName: repo.serviceName || binding.alias,
              branchMode: repo.branchMode,
              baseBranch: binding.baseBranch,
              branch: binding.branch,
              reason: repo.reason || "",
              ...(binding.role ? { role: binding.role } : {}),
              ...(binding.serviceMeta ? { serviceMeta: binding.serviceMeta } : {}),
            };
          }),
        }),
      );

      await writeManagedAgentsFile(meta.rootDir, reqContext);

      const finalSteps: BatchProgressStep[] = selectedRepos.map((r) => ({
        alias: r.alias,
        status: "done" as const,
        ...(stepOutcomesByAlias.get(r.alias) ?? {}),
      }));
      const nextBatchProgress: BatchProgress = {
        ...(meta.batchProgress ?? {
          txnId: task.txnId,
          status: "completed",
          total: selectedRepos.length,
          completed: selectedRepos.length,
          steps: finalSteps,
          updatedAt: nowIso,
        }),
        status: "completed",
        completed: selectedRepos.length,
        currentRepo: undefined,
        steps: finalSteps,
        updatedAt: nowIso,
      };

      const isV2 = isV2ManagedAssistantWorkspace(meta);
      const draftReadyMeta: MultiRepoMeta = {
        ...meta,
        repos: [...meta.repos, ...newBindings],
        requirementContext: reqContext,
        planningPhase: "ready",
        planningSession: meta.planningSession
          ? {
              ...meta.planningSession,
              status: "archived",
              archivedAt: nowIso,
            }
          : undefined,
        batchProgress: nextBatchProgress,
        // V2（assistant_led 默认唯一主控 / project_led 未获开发授权）建仓 ready 绝不自动创建第二开发主控 Lead
        ...(isV2
          ? {}
          : {
              devLeadSession: {
                status: "creating" as const,
              },
            }),
      };

      let nextMeta: MultiRepoMeta = draftReadyMeta;
      if (isV2) {
        const syncedState = await syncProjectStateWithRepos(draftReadyMeta, {
          workspaceId,
          nowFn,
          refreshStandards: true,
          projectsMemoryRootDir: opts.deps.projectsMemoryRootDir,
        });
        const withState: MultiRepoMeta = {
          ...draftReadyMeta,
          ...(syncedState ? { projectState: syncedState } : {}),
        };
        const devAuthChallenge = syncedState?.owner.devAuthorization;
        const directiveHint = devAuthChallenge?.requiredDirective
          ? `；如需开工请在本会话原样回复：${devAuthChallenge.requiredDirective}`
          : "";
        const appended = appendEventToOutbox(
          withState,
          {
            dedupKey: `workspace_ready:${workspaceId}:${task.txnId}`,
            kind: "workspace_ready",
            workspaceId,
            summary: `已完成 ${newBindings.length} 个代码仓装配（${newBindings.map((r) => r.alias).join(", ")}），已加载逐仓规范索引，等待明确开发授权${directiveHint}`,
            requiresUserConfirmation: false,
            devAuthorizationRequired: true,
            payload: {
              txnId: task.txnId,
              ...(devAuthChallenge?.requiredDirective
                ? { requiredDirective: devAuthChallenge.requiredDirective }
                : {}),
              ...(devAuthChallenge?.scopeDigest ? { scopeDigest: devAuthChallenge.scopeDigest } : {}),
              repos: newBindings.map((r) => ({
                alias: r.alias,
                worktreePath: r.worktreePath,
                branch: r.branch,
                baseBranch: r.baseBranch,
              })),
            },
          },
          nowIso,
        );
        nextMeta = {
          ...withState,
          assistantEvents: appended.outbox,
        };
      }

      await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "approveAndCommitPlan:ready");
      index.set(workspaceId, nextMeta);
      emitWorkspaceTopologyChanged({
        workspaceId,
        action: "attached",
        repoCount: nextMeta.repos.length,
        updatedAt: nowIso,
      });
      return nextMeta;
    });

    // 改动原因：approveAndCommitPlan:ready 落盘后即结束建仓 try/catch 回滚范围并释放 activeBatchTasks（CR P1-1）
    committedReadyHandle = readyHandle;
    committedReadyMeta = readyMeta;
    if (registry.activeBatchTasks.get(workspaceId) === task) {
      registry.activeBatchTasks.delete(workspaceId);
    }
  } catch (err) {
    const isCancelled = task.abortController.signal.aborted || err instanceof BatchCancelledError;
    await rollbackWorktrees(task.attempts, rootDir, false, []).catch(() => {});

    const errText = sanitizeErrorText(err);
    const nowIso = nowFn().toISOString();

    const revertedMeta = await withWorkspaceLock(workspaceId, async () => {
      const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
      const prevSteps: BatchProgressStep[] = meta.batchProgress?.steps ?? [];
      const nextSteps: BatchProgressStep[] = prevSteps.map((step) => {
        if (isCancelled) {
          return step.status === "done" || step.status === "attaching" || step.status === "cloning" || step.status === "pending"
            ? { ...step, status: "cancelled" }
            : step;
        }
        if (step.alias === currentAlias) {
          return { ...step, status: "failed", message: errText };
        }
        return step;
      });

      const nextProgress: BatchProgress = {
        txnId: task.txnId,
        status: isCancelled ? "cancelled" : "failed",
        total: meta.batchProgress?.total ?? selectedRepos.length,
        completed: 0,
        currentRepo: undefined,
        steps: nextSteps,
        ...(isCancelled ? {} : { error: errText }),
        updatedAt: nowIso,
      };

      const draftReverted: MultiRepoMeta = {
        ...meta,
        planningPhase: isCancelled ? "proposal_ready" : "failed",
        batchProgress: nextProgress,
      };
      let nextMeta: MultiRepoMeta = draftReverted;
      if (!isCancelled && isV2ManagedAssistantWorkspace(draftReverted)) {
        const syncedState = await syncProjectStateWithRepos(draftReverted, {
          workspaceId,
          nowFn,
          refreshStandards: false,
          projectsMemoryRootDir: opts.deps.projectsMemoryRootDir,
        });
        const withState: MultiRepoMeta = {
          ...draftReverted,
          ...(syncedState ? { projectState: syncedState } : {}),
        };
        const appended = appendEventToOutbox(
          withState,
          {
            dedupKey: `provision_failed:${workspaceId}:${task.txnId}`,
            kind: "provision_failed",
            workspaceId,
            summary: `后台建仓失败：${errText}`.slice(0, 500),
            requiresUserConfirmation: false,
            devAuthorizationRequired: false,
            payload: { txnId: task.txnId, failedRepo: currentAlias },
          },
          nowIso,
        );
        nextMeta = { ...withState, assistantEvents: appended.outbox };
      }
      await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "approveAndCommitPlan:recover");
      index.set(workspaceId, nextMeta);
      return nextMeta;
    }).catch(() => null);

    if (revertedMeta) {
      registry.emit(
        buildProgressEventFromMeta(
          workspaceId,
          isCancelled ? "cancelled" : "failed",
          revertedMeta,
          nowIso,
          isCancelled ? "后台建仓已取消并清理本次 worktree" : errText,
        ),
      );
    }

    // V2 受管助理工作区：建仓失败仅通过原生助理回传通道推送，严禁发 DC / attention-bridge
    if (!isCancelled && revertedMeta && isV2ManagedAssistantWorkspace(revertedMeta)) {
      const failEvt = revertedMeta.assistantEvents?.events.find(
        (e) => e.dedupKey === `provision_failed:${workspaceId}:${task.txnId}`,
      );
      if (failEvt) {
        await deliverAndPersistAssistantEvent(paseo, workspaceId, revertedMeta, failEvt, opts.deps).catch(
          () => {},
        );
      }
      return;
    }

    // 焊点 3（Contract-3）：后台建仓失败终态发送桌面通知 + P1 attention-bridge 事件（主动取消不触发）
    if (!isCancelled) {
      try {
        const attentionClient = opts.deps.attentionClient ?? defaultAttentionClient;
        const dedupKey = `provision_failed:${workspaceId}:${task.txnId}`;
        const cleanErr = sanitizeAttentionText(errText, 300) || "后台建仓失败";
        const title = "后台建仓失败 · 需要处理";
        const desktopStatus = await attentionClient.sendDesktopNotificationSafe(
          opts.deps.notifications,
          {
            title,
            body: cleanErr,
            key: dedupKey,
            open: { type: "workspace", workspaceId },
            data: {
              kind: "workspace_provision_failed",
              workspaceId,
              txnId: task.txnId,
            },
          },
        );
        await attentionClient.emitAttentionEvent(
          {
            priority: "P1",
            kind: "workspace_provision_failed",
            title,
            summary: cleanErr,
            workspaceId,
            ...(revertedMeta?.planningSession?.agentId
              ? { agentId: revertedMeta.planningSession.agentId }
              : {}),
            ...(revertedMeta?.externalIssueId ? { issueId: revertedMeta.externalIssueId } : {}),
            ...(revertedMeta?.externalIssueIdentifier
              ? { issueIdentifier: revertedMeta.externalIssueIdentifier }
              : {}),
            desktopStatus,
            escalateAfterSeconds: DEFAULT_P1_ESCALATE_AFTER_SECONDS,
            dedupKey,
            actions: [
              {
                id: "open_paseo",
                label: "前往 Paseo 查看",
                style: "primary",
                actionType: "open_paseo",
                payload: { workspaceId, txnId: task.txnId },
              },
              {
                id: "dismiss",
                label: "知道了",
                style: "default",
                actionType: "dismiss",
                payload: { dedupKey },
              },
            ],
          },
          { bridgeDir: opts.deps.attentionBridgeDir, nowFn },
        );
      } catch {
        // fail-open
      }
    }
  } finally {
    if (registry.activeBatchTasks.get(workspaceId) === task) {
      registry.activeBatchTasks.delete(workspaceId);
    }
  }

  if (!committedReadyMeta || !committedReadyHandle) {
    return;
  }

  // V2 受管助理工作区：仅归档规划会话并把 workspace_ready 关键事件回传确切来源助理，
  // 绝不在默认 assistant_led 下自动建/提升第二 Lead，也不在未获明确开发授权的 project_led 下自动拉起 Lead，不发开工提示、不发 DC。
  if (isV2ManagedAssistantWorkspace(committedReadyMeta)) {
    await archivePlanningReadonlySessions(
      paseo,
      workspaceId,
      committedReadyMeta.planningSession?.agentId,
    ).catch(() => {});
    const readyEvt = committedReadyMeta.assistantEvents?.events.find(
      (e) => e.dedupKey === `workspace_ready:${workspaceId}:${task.txnId}`,
    );
    if (readyEvt) {
      await deliverAndPersistAssistantEvent(paseo, workspaceId, committedReadyMeta, readyEvt, opts.deps).catch(
        () => {},
      );
    }
    const finalReadyMeta = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true })
      .then((r) => r.meta)
      .catch(() => committedReadyMeta!);
    registry.emit(
      buildProgressEventFromMeta(workspaceId, "completed", finalReadyMeta, nowFn().toISOString()),
    );
    return;
  }

  // 改动原因：独立 try/catch 处理规划只读会话归档与开发 Lead 启动，异常时仅标记 devLeadSession.status = "failed" 绝不回滚 ready 与 worktree（CR P1-1）
  let terminalMeta: MultiRepoMeta = committedReadyMeta;
  try {
    await archivePlanningReadonlySessions(paseo, workspaceId, committedReadyMeta.planningSession?.agentId).catch(() => {});
    const leadCreatedAt = nowFn().toISOString();
    const devLeadSession = await launchDevLeadSession(
      paseo,
      settings,
      committedReadyHandle,
      committedReadyMeta,
      opts.leadProfileIdOverride,
      {
        createdAt: leadCreatedAt,
        // R03：发首消息前先落盘已创建主控 ID，防止首发超时/崩溃丢失 ID
        onCreated: async ({ agentId, initialPromptMessageId }) => {
          await withWorkspaceLock(workspaceId, async () => {
            const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
            const reservedMeta: MultiRepoMeta = {
              ...meta,
              devLeadSession: {
                agentId,
                status: "creating",
                createdAt: leadCreatedAt,
                initialPromptMessageId,
                initialPromptStatus: "pending",
              },
            };
            await persistWorkspaceMetaWithRollback(handle, meta, reservedMeta, "approveAndCommitPlan:devLeadCreated");
            index.set(workspaceId, reservedMeta);
          });
        },
      },
    );
    const finalMeta = await withWorkspaceLock(workspaceId, async () => {
      const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
      const updatedMeta: MultiRepoMeta = {
        ...meta,
        devLeadSession,
      };
      await persistWorkspaceMetaWithRollback(handle, meta, updatedMeta, "approveAndCommitPlan:devLead");
      index.set(workspaceId, updatedMeta);
      return updatedMeta;
    });
    terminalMeta = finalMeta;
    registry.emit(buildProgressEventFromMeta(workspaceId, "completed", finalMeta, nowFn().toISOString()));
  } catch (leadErr) {
    const leadErrText = sanitizeErrorText(leadErr);
    const failedLeadMeta = await withWorkspaceLock(workspaceId, async () => {
      const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true });
      const updatedMeta: MultiRepoMeta = {
        ...meta,
        devLeadSession: {
          status: "failed",
          error: leadErrText,
        },
      };
      await persistWorkspaceMetaWithRollback(handle, meta, updatedMeta, "approveAndCommitPlan:devLeadFailed");
      index.set(workspaceId, updatedMeta);
      return updatedMeta;
    }).catch(() => ({
      ...committedReadyMeta!,
      devLeadSession: {
        status: "failed" as const,
        error: leadErrText,
      },
    }));
    terminalMeta = failedLeadMeta;
    registry.emit(
      buildProgressEventFromMeta(workspaceId, "completed", failedLeadMeta, nowFn().toISOString(), leadErrText),
    );
  }

  // 焊点 3（Contract-3）：后台建仓终态按 devLeadSession.status 分流——Lead 失败发 P1，成功才发 P2（fail-open）
  try {
    const attentionClient = opts.deps.attentionClient ?? defaultAttentionClient;
    const issueTag = terminalMeta.externalIssueIdentifier
      ? `（${terminalMeta.externalIssueIdentifier}）`
      : "";

    if (terminalMeta.devLeadSession?.status === "failed") {
      const dedupKey = `dev_lead_failed:${workspaceId}:${task.txnId}`;
      const cleanLeadErr = sanitizeAttentionText(
        terminalMeta.devLeadSession.error || "开发 Lead 会话启动失败",
        300,
      );
      const title = `开发 Lead 启动失败${issueTag}`;
      const body = `仓库已就绪，但开发 Lead 会话启动失败：${cleanLeadErr}`;
      const desktopStatus = await attentionClient.sendDesktopNotificationSafe(
        opts.deps.notifications,
        {
          title,
          body,
          key: dedupKey,
          open: { type: "workspace", workspaceId },
          data: {
            kind: "workspace_dev_lead_failed",
            workspaceId,
            txnId: task.txnId,
            ...(terminalMeta.externalIssueIdentifier
              ? { issueIdentifier: terminalMeta.externalIssueIdentifier }
              : {}),
          },
        },
      );
      await attentionClient.emitAttentionEvent(
        {
          priority: "P1",
          kind: "workspace_dev_lead_failed",
          title,
          summary: body,
          workspaceId,
          ...(terminalMeta.externalIssueId ? { issueId: terminalMeta.externalIssueId } : {}),
          ...(terminalMeta.externalIssueIdentifier
            ? { issueIdentifier: terminalMeta.externalIssueIdentifier }
            : {}),
          desktopStatus,
          escalateAfterSeconds: DEFAULT_P1_ESCALATE_AFTER_SECONDS,
          dedupKey,
          actions: [
            {
              id: "open_paseo",
              label: "打开工作区",
              style: "primary",
              actionType: "open_paseo",
              payload: { workspaceId },
            },
            {
              id: "dismiss",
              label: "知道了",
              style: "default",
              actionType: "dismiss",
              payload: { dedupKey },
            },
          ],
        },
        { bridgeDir: opts.deps.attentionBridgeDir, nowFn },
      );
    } else {
      const dedupKey = `provision_done:${workspaceId}:${task.txnId}`;
      const leadAgentId = terminalMeta.devLeadSession?.agentId;
      const repoCount = selectedRepos.length;
      const title = `多仓建仓完成${issueTag}`;
      const body = `已完成 ${repoCount} 个仓库装配，开发 Lead 会话已就绪`;
      const desktopStatus = await attentionClient.sendDesktopNotificationSafe(
        opts.deps.notifications,
        {
          title,
          body,
          key: dedupKey,
          open: leadAgentId
            ? { type: "agent", agentId: leadAgentId }
            : { type: "workspace", workspaceId },
          data: {
            kind: "workspace_provision_done",
            workspaceId,
            txnId: task.txnId,
            ...(terminalMeta.externalIssueIdentifier
              ? { issueIdentifier: terminalMeta.externalIssueIdentifier }
              : {}),
          },
        },
      );
      await attentionClient.emitAttentionEvent(
        {
          priority: "P2",
          kind: "workspace_provision_done",
          title,
          summary: body,
          workspaceId,
          ...(leadAgentId ? { agentId: leadAgentId } : {}),
          ...(terminalMeta.externalIssueId ? { issueId: terminalMeta.externalIssueId } : {}),
          ...(terminalMeta.externalIssueIdentifier
            ? { issueIdentifier: terminalMeta.externalIssueIdentifier }
            : {}),
          desktopStatus,
          dedupKey,
        },
        { bridgeDir: opts.deps.attentionBridgeDir, nowFn },
      );
    }
  } catch {
    // fail-open
  }
}

/**
 * 5. 确认仓库提案并立即返回、后台异步执行克隆/注册/建 worktree。
 */
export async function approveAndCommitPlan(
  paseo: AiSessionPlanningPaseoApi,
  settings: MultiRepoSettings,
  rawInput: unknown,
  deps: AiSessionPlanningDeps = {},
): Promise<ApproveAndCommitPlanOutput> {
  const input = ApproveAndCommitPlanInputSchema.parse(rawInput);
  const nowFn = deps.nowFn ?? (() => new Date());
  const registry = deps.registry ?? defaultAiSessionPlanningRegistry;
  const index = deps.index ?? defaultMultiRepoIndex;

  let resolvedPlanVersion: number | undefined;
  const result = await withWorkspaceLock(input.workspaceId, async () => {
    if (registry.activeBatchTasks.has(input.workspaceId)) {
      throw new Error("[BATCH_IN_PROGRESS] 当前工作区已有进行中的后台建仓任务，请勿重复提交");
    }

    const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, { strictRefresh: true });
    const phase = resolveWorkspacePlanningPhase(meta);
    if (phase === "provisioning" || phase === "ready") {
      throw new Error(`[INVALID_PLANNING_PHASE] 当前工作区处于 "${phase}" 阶段，无法再次提交建仓`);
    }
    if (!meta.pendingPlan) {
      throw new Error("[PENDING_PLAN_MISSING] 当前工作区尚无待确认的规划提案");
    }
    if (input.expectedPlanVersion !== undefined && meta.pendingPlan.planVersion !== input.expectedPlanVersion) {
      throw new Error(
        `[PLAN_VERSION_CONFLICT] 提案版本已过期（当前 v${meta.pendingPlan.planVersion}，期望 v${input.expectedPlanVersion}），请刷新后重试`,
      );
    }

    const manualConfirmed = input.manualOverrideConfirmed ?? meta.pendingPlan.manualOverrideConfirmed ?? false;
    if (meta.pendingPlan.externalLinkBlocked && !manualConfirmed) {
      throw new Error("[EXTERNAL_LINK_BLOCKED] 当前需求仅含外部引用且缺乏实质正文，请补充需求说明或勾选人工确认后再建仓");
    }

    const candidateRepos = input.repos ?? meta.pendingPlan.repos;
    const selectedRepos = candidateRepos.filter((r) => r.selected);
    if (selectedRepos.length === 0) {
      throw new Error("[NO_REPOS_SELECTED] 请至少勾选 1 个仓库后再确认建仓");
    }

    const seenAliases = new Set<string>(meta.repos.map((r) => r.alias.trim().toLowerCase()));
    for (const repo of selectedRepos) {
      SafeAliasSchema.parse(repo.alias);
      const lowerAlias = repo.alias.trim().toLowerCase();
      if (RESERVED_ROOT_FILENAMES.has(lowerAlias)) {
        throw new Error(`[RESERVED_ALIAS] 子仓别名与保留文件名冲突: ${repo.alias}`);
      }
      if (seenAliases.has(lowerAlias)) {
        throw new Error(`[DUPLICATE_ALIAS] 子仓别名重复（忽略大小写）: ${repo.alias}`);
      }
      seenAliases.add(lowerAlias);
      if (repo.branch.trim()) {
        SafeBranchNameSchema.parse(repo.branch);
      }
      if (repo.baseBranch?.trim()) {
        SafeBranchNameSchema.parse(repo.baseBranch);
      }
    }

    const nowIso = nowFn().toISOString();

    // Task-First Wave 1（Contract-2）：进入 provisioning 前在工作区锁内原子创建单个外部父单
    // 幂等防重复：已有 externalIssueId 时绝不重复建单；外部建单成功后先暂存待提交结果，若本地双写失败重试同 planVersion 直接复用
    let externalIssuePatch: Partial<
      Pick<
        MultiRepoMeta,
        "externalIssueId" | "externalIssueIdentifier" | "externalProjectAlias" | "externalDevMode"
      >
    > = {};
    let pendingExternalIssueKey: string | undefined;
    const effectiveDeliveryStrategy = input.deliveryStrategy ?? meta.deliveryStrategy;
    if (input.createExternalIssue === true && !meta.externalIssueId && selectedRepos.length > 0) {
      const requestedProjectAlias = input.externalProjectAlias?.trim();
      if (!requestedProjectAlias) {
        throw new Error("[EXTERNAL_PROJECT_REQUIRED] 勾选同步创建外部父单时必须选择目标项目");
      }
      const nowMs = nowFn().getTime();
      prunePendingCreatedExternalIssues(nowMs);
      const idempotencyKey = buildKickoffIdempotencyKey(input.workspaceId, meta.pendingPlan.planVersion ?? 0);
      pendingExternalIssueKey = idempotencyKey;
      const cached = pendingCreatedExternalIssues.get(idempotencyKey);
      let createdIssue: CreateParentForKickoffResult;
      if (cached) {
        if (cached.workspaceId !== input.workspaceId || cached.projectAlias !== requestedProjectAlias) {
          const conflictDetail =
            cached.workspaceId !== input.workspaceId
              ? "IDEMPOTENCY_CONFLICT: 该提案版本的幂等键已被其他工作区占用，不可静默复用旧父单"
              : `IDEMPOTENCY_CONFLICT: 该提案版本已为项目 "${cached.projectAlias}" 创建了外部父单（${cached.result.issueIdentifier}），不可改选为 "${requestedProjectAlias}" 静默绑定错误项目`;
          throw new ExternalKickoffError("EXTERNAL_KICKOFF_CREATE_FAILED", conflictDetail, {
            upstreamCode: "IDEMPOTENCY_CONFLICT",
          });
        }
        createdIssue = cached.result;
      } else {
        const rawTitle =
          input.externalIssueTitle?.trim() ||
          meta.pendingPlan.summary?.trim() ||
          deriveTitleFromRequirement(meta.originalRequirementText ?? "");
        const issueTitle = sanitizeSecrets(rawTitle).trim().slice(0, 200) || meta.slug;
        const rawDescription =
          input.externalIssueDescription?.trim() ||
          [
            meta.pendingPlan.summary?.trim(),
            meta.originalRequirementText?.trim(),
            meta.supplementedRequirementText?.trim(),
          ]
            .filter(Boolean)
            .join("\n\n");
        const issueDescription = rawDescription ? sanitizeSecrets(rawDescription).slice(0, 4000) : undefined;
        const primaryBranch =
          selectedRepos.find((r) => r.role !== "reference")?.branch?.trim() ||
          selectedRepos[0]?.branch?.trim() ||
          undefined;
        const kickoffClient = deps.externalKickoffClient ?? defaultExternalKickoffClient;
        try {
          createdIssue = await kickoffClient.createParentForKickoff({
            projectAlias: requestedProjectAlias,
            title: issueTitle,
            ...(issueDescription ? { description: issueDescription } : {}),
            workspaceId: input.workspaceId,
            idempotencyKey,
            ...(meta.planningSession?.agentId ? { agentId: meta.planningSession.agentId } : {}),
            ...(primaryBranch ? { branch: primaryBranch } : {}),
            repos: selectedRepos.map((repo) => ({
              alias: repo.alias,
              ...(repo.baseBranch?.trim() ? { baseBranch: repo.baseBranch.trim() } : {}),
              ...(repo.branch.trim() ? { branch: repo.branch.trim() } : {}),
            })),
            deliveryStrategy: effectiveDeliveryStrategy ?? "local_cr_then_cloud_qa",
            devMode: "human",
          });
          // 先记录已建父单（保存规范化请求 projectAlias），待 persistWorkspaceMetaWithRollback 成功后再清理，确保写盘失败重试零重复建单且跨项目 fail-closed
          const savedAtMs = nowFn().getTime();
          prunePendingCreatedExternalIssues(savedAtMs);
          while (pendingCreatedExternalIssues.size >= MAX_PENDING_EXTERNAL_ISSUES) {
            const oldestKey = pendingCreatedExternalIssues.keys().next().value;
            if (oldestKey === undefined) break;
            pendingCreatedExternalIssues.delete(oldestKey);
          }
          pendingCreatedExternalIssues.set(idempotencyKey, {
            workspaceId: input.workspaceId,
            projectAlias: requestedProjectAlias,
            result: createdIssue,
            createdAtMs: savedAtMs,
          });
        } catch (err) {
          if (err instanceof ExternalKickoffError) {
            throw err;
          }
          throw new ExternalKickoffError("EXTERNAL_KICKOFF_CREATE_FAILED", sanitizeKickoffErrorText(err));
        }
      }
      externalIssuePatch = {
        externalIssueId: sanitizeSecrets(createdIssue.issueId),
        externalIssueIdentifier: sanitizeSecrets(createdIssue.issueIdentifier),
        externalProjectAlias: sanitizeSecrets(createdIssue.projectAlias),
        externalDevMode: createdIssue.devMode,
      };
    }

    const txnId = crypto.randomUUID();
    const initialProgress: BatchProgress = {
      txnId,
      status: "running",
      total: selectedRepos.length,
      completed: 0,
      currentRepo: selectedRepos[0]?.alias,
      steps: selectedRepos.map((r) => ({ alias: r.alias, status: "pending" })),
      updatedAt: nowIso,
    };

    const nextPendingPlan: PendingPlan = {
      ...meta.pendingPlan,
      repos: candidateRepos,
      ...(manualConfirmed ? { manualOverrideConfirmed: true } : {}),
      updatedAt: nowIso,
    };

    const nextMeta: MultiRepoMeta = {
      ...meta,
      ...externalIssuePatch,
      ...(effectiveDeliveryStrategy ? { deliveryStrategy: effectiveDeliveryStrategy } : {}),
      planningPhase: "provisioning",
      pendingPlan: nextPendingPlan,
      batchProgress: initialProgress,
    };

    const flatExternalPatch = buildFlatExternalMetadata(nextMeta);
    const hasFlatExternalPatch = Object.keys(flatExternalPatch).length > 0;
    await persistWorkspaceMetaWithRollback(
      handle,
      meta,
      nextMeta,
      "approveAndCommitPlan",
      undefined,
      hasFlatExternalPatch ? flatExternalPatch : undefined,
      hasFlatExternalPatch ? buildRollbackFlatExternalPatch(meta, flatExternalPatch) : undefined,
    );
    if (pendingExternalIssueKey) {
      pendingCreatedExternalIssues.delete(pendingExternalIssueKey);
    }
    index.set(input.workspaceId, nextMeta);

    // 同步将顶层扁平 external.* 键写入既有规划会话 metadata（尽力同步，不阻断后台建仓；新建 Lead 会话时也会写入同源键）
    if (hasFlatExternalPatch && meta.planningSession?.agentId && paseo.agents?.ref) {
      await paseo.agents.ref(meta.planningSession.agentId).setMetadata?.(flatExternalPatch)?.catch(() => {});
    }

    const task: ActiveBatchTask = {
      txnId,
      workspaceId: input.workspaceId,
      abortController: new AbortController(),
      attempts: [],
      promise: Promise.resolve(),
    };
    registry.activeBatchTasks.set(input.workspaceId, task);

    registry.emit(buildProgressEventFromMeta(input.workspaceId, "batch_progress", nextMeta, nowIso));

    task.promise = runBatchAttachInBackground(
      paseo,
      settings,
      input.workspaceId,
      meta.rootDir,
      meta.slug,
      selectedRepos,
      task,
      {
        leadProfileIdOverride: input.leadProfileIdOverride,
        deps,
        registry,
        index,
        nowFn,
      },
    );

    resolvedPlanVersion = meta.pendingPlan.planVersion;
    return {
      workspaceId: input.workspaceId,
      accepted: true,
      txnId,
      planningPhase: "provisioning" as const,
      batchProgress: initialProgress,
      meta: nextMeta,
    };
  });

  // 焊点 3（Contract-3）：确认开工成功后取消对应提案版本的挂起 P1 延迟升级（fail-open）
  if (typeof resolvedPlanVersion === "number" && resolvedPlanVersion >= 1) {
    try {
      const attentionClient = deps.attentionClient ?? defaultAttentionClient;
      await attentionClient.emitResolveAttention(
        buildProposalReadyDedupKey(input.workspaceId, resolvedPlanVersion),
        {
          workspaceId: input.workspaceId,
          ...(result.meta.planningSession?.agentId
            ? { agentId: result.meta.planningSession.agentId }
            : {}),
          ...(result.meta.externalIssueId ? { issueId: result.meta.externalIssueId } : {}),
          ...(result.meta.externalIssueIdentifier
            ? { issueIdentifier: result.meta.externalIssueIdentifier }
            : {}),
          summary: "用户已确认选仓提案并启动后台建仓",
        },
        { bridgeDir: deps.attentionBridgeDir, nowFn },
      );
    } catch {
      // fail-open
    }
  }

  return result;
}

/**
 * 6. 取消后台异步建仓：
 * 触发 `AbortController`，等待后台清理本次任务创建的 worktree/分支后回退为 `proposal_ready`。
 */
export async function cancelBatchAttach(
  paseo: AiSessionPlanningPaseoApi,
  rawInput: unknown,
  deps: AiSessionPlanningDeps = {},
): Promise<CancelBatchAttachOutput> {
  const input = CancelBatchAttachInputSchema.parse(rawInput);
  const nowFn = deps.nowFn ?? (() => new Date());
  const registry = deps.registry ?? defaultAiSessionPlanningRegistry;
  const index = deps.index ?? defaultMultiRepoIndex;

  const activeTask = registry.activeBatchTasks.get(input.workspaceId);
  if (activeTask && (!input.txnId || activeTask.txnId === input.txnId)) {
    activeTask.abortController.abort();
    await activeTask.promise.catch(() => {});
    const { meta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId);
    return {
      workspaceId: input.workspaceId,
      accepted: true,
      planningPhase: resolveWorkspacePlanningPhase(meta),
      meta,
    };
  }

  return withWorkspaceLock(input.workspaceId, async () => {
    const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, { strictRefresh: true });
    const phase = resolveWorkspacePlanningPhase(meta);
    if (phase === "provisioning" && !registry.activeBatchTasks.has(input.workspaceId)) {
      const nowIso = nowFn().toISOString();
      const nextMeta: MultiRepoMeta = {
        ...meta,
        planningPhase: "proposal_ready",
        ...(meta.batchProgress
          ? {
              batchProgress: {
                ...meta.batchProgress,
                status: "cancelled",
                currentRepo: undefined,
                updatedAt: nowIso,
              },
            }
          : {}),
      };
      await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "cancelBatchAttach:stale");
      index.set(input.workspaceId, nextMeta);
      registry.emit(buildProgressEventFromMeta(input.workspaceId, "cancelled", nextMeta, nowIso, "已取消滞留建仓任务"));
      return {
        workspaceId: input.workspaceId,
        accepted: true,
        planningPhase: "proposal_ready",
        meta: nextMeta,
      };
    }

    return {
      workspaceId: input.workspaceId,
      accepted: false,
      planningPhase: phase,
      meta,
    };
  });
}

/**
 * 7. 放弃未建仓的空多仓工作区：
 * 锁内校验 `repos.length === 0` 且无活跃建仓任务，归档只读规划会话、归档宿主工作区并清理本地根目录。
 */
export async function abandonEmptyWorkspace(
  paseo: AiSessionPlanningPaseoApi,
  settings: MultiRepoSettings,
  rawInput: unknown,
  deps: AiSessionPlanningDeps = {},
): Promise<AbandonEmptyWorkspaceOutput> {
  const input = AbandonEmptyWorkspaceInputSchema.parse(rawInput);
  const nowFn = deps.nowFn ?? (() => new Date());
  const registry = deps.registry ?? defaultAiSessionPlanningRegistry;
  const index = deps.index ?? defaultMultiRepoIndex;

  // 改动原因：cleanupArchivedMultiRepo 内部会再次获取同 workspaceId 写锁，必须在释放本函数外层写锁后再调用，防止非重入互斥锁自死锁
  const archivedMeta = await withWorkspaceLock(input.workspaceId, async () => {
    if (registry.activeBatchTasks.has(input.workspaceId)) {
      throw new Error("[BATCH_IN_PROGRESS] 当前工作区正在执行后台建仓，请先取消后再放弃");
    }

    const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId);
    if (meta.repos.length > 0) {
      throw new Error(`[NON_EMPTY_WORKSPACE] 当前工作区已挂载 ${meta.repos.length} 个仓库，禁止放弃空工作区，请改用安全归档`);
    }

    await archivePlanningReadonlySessions(paseo, input.workspaceId, meta.planningSession?.agentId).catch(() => {});
    await archiveWorkspaceWithConfirmation(paseo.workspaces, handle);
    return meta;
  });

  await cleanupArchivedMultiRepo(
    {
      id: input.workspaceId,
      directory: archivedMeta.rootDir,
      metadata: { multiRepo: archivedMeta },
    },
    {
      baseDir: settings.workspaceBaseDir,
      index,
      paseo,
    },
  );

  // 与 cleanupArchivedMultiRepo 保持一致，记录归档标记以便取消归档后自愈内存索引
  index.markArchived(input.workspaceId);
  emitWorkspaceTopologyChanged({
    workspaceId: input.workspaceId,
    action: "archived",
    repoCount: 0,
    updatedAt: nowFn().toISOString(),
  });

  // 焊点 3（Contract-3）：放弃空工作区后取消挂起的提案 P1 延迟升级（fail-open）
  if (typeof archivedMeta.pendingPlan?.planVersion === "number" && archivedMeta.pendingPlan.planVersion >= 1) {
    try {
      const attentionClient = deps.attentionClient ?? defaultAttentionClient;
      await attentionClient.emitResolveAttention(
        buildProposalReadyDedupKey(input.workspaceId, archivedMeta.pendingPlan.planVersion),
        {
          workspaceId: input.workspaceId,
          ...(archivedMeta.planningSession?.agentId
            ? { agentId: archivedMeta.planningSession.agentId }
            : {}),
          ...(archivedMeta.externalIssueId ? { issueId: archivedMeta.externalIssueId } : {}),
          ...(archivedMeta.externalIssueIdentifier
            ? { issueIdentifier: archivedMeta.externalIssueIdentifier }
            : {}),
          summary: "用户已放弃未建仓空工作区",
        },
        { bridgeDir: deps.attentionBridgeDir, nowFn },
      );
    } catch {
      // fail-open
    }
  }

  return {
    workspaceId: input.workspaceId,
    abandoned: true,
  };
}

const HANDOFF_FROM_AGENT_LABEL = "context-handoff.from-agent";

/**
 * 尽力清理原规划会话及其 `context-handoff` 继承链子会话的只读角色元数据。
 * 注意：已安装的 `@getpaseo/client@0.18.1` `PaseoAgentHandle` 仅暴露 `setMetadata(patch)`，
 * 不含 `update` 或 `setLabel` 方法，因此仅清理 `metadata.multiRepoRole`（置 `null`）；
 * 遗留 `labels["multiRepo.role"]` / `labels["paseo.multi-repo.role"]` 由 `agent-bridge.ts` 做权威兜底。
 */
async function clearPlanningReadonlyMetadata(
  paseo: AiSessionPlanningPaseoApi,
  workspaceId: string,
  rootAgentId?: string,
): Promise<void> {
  if (!paseo.agents?.ref) return;
  const targetIds = new Set<string>();
  if (rootAgentId) targetIds.add(rootAgentId);

  const listFn = paseo.agents.list;
  if (typeof listFn === "function") {
    const workspaceSnapshots: Array<{
      id: string;
      fromAgentId?: string;
      hasReadonlyRole: boolean;
    }> = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 50; page += 1) {
      const res = await listFn({
        filter: { includeArchived: false, includeBackground: true },
        page: { limit: 100, ...(cursor ? { cursor } : {}) },
      }).catch(() => null);
      if (!res) break;
      for (const item of res.entries ?? []) {
        const snapshot = "agent" in item ? item.agent : item;
        if (!snapshot || snapshot.workspaceId !== workspaceId || snapshot.archivedAt) continue;
        const labelRole =
          snapshot.labels?.["multiRepo.role"] ?? snapshot.labels?.["paseo.multi-repo.role"];
        const metaRole = snapshot.metadata?.multiRepoRole;
        const fromAgentId =
          typeof snapshot.labels?.[HANDOFF_FROM_AGENT_LABEL] === "string"
            ? snapshot.labels[HANDOFF_FROM_AGENT_LABEL].trim()
            : undefined;
        workspaceSnapshots.push({
          id: snapshot.id,
          ...(fromAgentId ? { fromAgentId } : {}),
          hasReadonlyRole: labelRole === "planning-readonly" || metaRole === "planning-readonly",
        });
      }
      const nextCursor = res.pageInfo?.hasMore ? res.pageInfo.nextCursor : undefined;
      if (!nextCursor || seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    for (const snap of workspaceSnapshots) {
      if (snap.hasReadonlyRole) {
        targetIds.add(snap.id);
      }
    }
    // 传递闭包：覆盖 A -> B -> C 等多层 context-handoff 继承后继
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const snap of workspaceSnapshots) {
        if (snap.fromAgentId && targetIds.has(snap.fromAgentId) && !targetIds.has(snap.id)) {
          targetIds.add(snap.id);
          expanded = true;
        }
      }
    }
  }

  for (const agentId of targetIds) {
    const ref = paseo.agents.ref(agentId);
    if (typeof ref.setMetadata === "function") {
      await ref.setMetadata({ multiRepoRole: null }).catch(() => {});
    }
  }
}

/**
 * 7b. 跳过拉仓并原子解锁当前规划会话：
 * 锁内校验无活跃后台建仓且非非空/已就绪态（已为 ready+unlocked 时幂等返回），
 * 双写 `planningPhase: "ready"`、`planningSession.status: "unlocked"` 并保留 `devLeadSession` 入口，
 * 尽力更新脱敏 `AGENTS.md` 与清理原规划会话（含 handoff 后继）的只读元数据。
 */
export async function unlockPlanningSession(
  paseo: AiSessionPlanningPaseoApi,
  _settings: MultiRepoSettings,
  rawInput: unknown,
  deps: AiSessionPlanningDeps = {},
): Promise<UnlockPlanningSessionOutput> {
  const input = UnlockPlanningSessionInputSchema.parse(rawInput);
  const nowFn = deps.nowFn ?? (() => new Date());
  const registry = deps.registry ?? defaultAiSessionPlanningRegistry;
  const index = deps.index ?? defaultMultiRepoIndex;

  let resolvedPlanVersion: number | undefined;
  const result = await withWorkspaceLock(input.workspaceId, async () => {
    if (registry.activeBatchTasks.has(input.workspaceId)) {
      throw new Error("[BATCH_IN_PROGRESS] 当前工作区正在执行后台建仓，请先取消后再解锁规划会话");
    }
    if (registry.activePlanningCreates.has(input.workspaceId)) {
      throw new Error("[PLANNING_SESSION_CREATING] 规划会话仍在启动中，请稍候完成启动后再解锁");
    }

    const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, {
      strictRefresh: true,
    });
    if (meta.planningSession?.status === "creating" && !meta.planningSession.agentId) {
      throw new Error("[PLANNING_SESSION_CREATING] 规划会话仍在启动中，请稍候完成启动后再解锁");
    }
    const phase = resolveWorkspacePlanningPhase(meta);
    if (phase === "provisioning") {
      throw new Error("[INVALID_PLANNING_PHASE] 当前工作区正在执行后台建仓，禁止解锁规划会话");
    }
    if (phase === "ready" && meta.planningSession?.status === "unlocked") {
      return {
        workspaceId: input.workspaceId,
        unlocked: true,
        planningPhase: "ready" as const,
        ...(meta.planningSession.agentId ? { unlockedAgentId: meta.planningSession.agentId } : {}),
        meta,
      };
    }
    if (meta.repos.length > 0) {
      throw new Error(
        `[NON_EMPTY_WORKSPACE] 当前工作区已挂载 ${meta.repos.length} 个仓库，无需跳过拉仓解锁`,
      );
    }
    if (phase === "ready") {
      throw new Error("[ALREADY_READY] 当前工作区已处于就绪态，无需重复解锁规划会话");
    }

    const nowIso = nowFn().toISOString();
    const unlockedAgentId = meta.planningSession?.agentId;
    const ledMode = resolveAssistantLedMode(meta);
    const isV2 = ledMode === "assistant_led" || ledMode === "project_led";
    const nextPlanningSession: PlanningSessionState | undefined = meta.planningSession
      ? {
          ...meta.planningSession,
          status: "unlocked",
        }
      : undefined;
    const allowPromoteDevLead =
      !isV2 ||
      (ledMode === "project_led" && meta.projectState?.owner.devAuthorization.status === "authorized");
    const nextDevLeadSession: DevLeadSessionState | undefined = allowPromoteDevLead
      ? unlockedAgentId
        ? {
            agentId: unlockedAgentId,
            status: "active",
            createdAt: nowIso,
          }
        : meta.devLeadSession
      : meta.devLeadSession;

    const combinedReq = [meta.originalRequirementText ?? "", meta.supplementedRequirementText ?? ""]
      .filter(Boolean)
      .join("\n\n");
    // 与 runBatchAttachInBackground 对齐：优先取 pendingPlan 中的发布顺序、快照与规划来源溯源
    const effectiveReleaseOrder = meta.pendingPlan?.releaseOrder ?? meta.releaseOrder;
    const effectiveMapSnapshotId = meta.pendingPlan?.mapSnapshotId ?? meta.mapSnapshotId;
    const effectivePlanSource = meta.pendingPlan?.planSource;
    const effectiveQueriedTools = meta.pendingPlan?.queriedTools;
    const effectiveFallbackReason = meta.pendingPlan?.fallbackReason;
    const reqContext = sanitizeRecord(
      RequirementContextSchema.parse({
        version: 1,
        createdAt: nowIso,
        requirementText: combinedReq || "（空）",
        requirementSummary: meta.pendingPlan?.summary?.trim() || deriveTitleFromRequirement(combinedReq),
        externalRefs: [],
        ...(meta.externalIssueId ? { externalIssueId: meta.externalIssueId } : {}),
        ...(meta.externalIssueIdentifier ? { externalIssueIdentifier: meta.externalIssueIdentifier } : {}),
        ...(meta.externalProjectAlias ? { externalProjectAlias: meta.externalProjectAlias } : {}),
        ...(effectiveReleaseOrder ? { releaseOrder: effectiveReleaseOrder } : {}),
        ...(effectiveMapSnapshotId ? { mapSnapshotId: effectiveMapSnapshotId } : {}),
        ...(effectivePlanSource ? { planSource: effectivePlanSource } : {}),
        ...(effectiveQueriedTools && effectiveQueriedTools.length > 0
          ? { queriedTools: effectiveQueriedTools }
          : {}),
        ...(effectiveFallbackReason ? { fallbackReason: effectiveFallbackReason } : {}),
        repos: [],
      }),
    );

    const draftNextMeta: MultiRepoMeta = {
      ...meta,
      planningPhase: "ready",
      requirementContext: reqContext,
      ...(nextPlanningSession ? { planningSession: nextPlanningSession } : {}),
      ...(nextDevLeadSession ? { devLeadSession: nextDevLeadSession } : {}),
    };

    let nextMeta: MultiRepoMeta = draftNextMeta;
    let unlockedEvent: AssistantProjectEvent | undefined;
    if (isV2) {
      const syncedState = await syncProjectStateWithRepos(draftNextMeta, {
        workspaceId: input.workspaceId,
        nowFn,
        refreshStandards: false,
        projectsMemoryRootDir: deps.projectsMemoryRootDir,
      });
      const withState: MultiRepoMeta = {
        ...draftNextMeta,
        ...(syncedState ? { projectState: syncedState } : {}),
      };
      const devAuthChallenge = syncedState?.owner.devAuthorization;
      const directiveHint = devAuthChallenge?.requiredDirective
        ? `；如需开工请在本会话原样回复：${devAuthChallenge.requiredDirective}`
        : "";
      const appended = appendEventToOutbox(
        withState,
        {
          dedupKey: `workspace_ready:${input.workspaceId}:unlocked`,
          kind: "workspace_ready",
          workspaceId: input.workspaceId,
          summary: `已跳过拉仓并进入就绪态，等待明确开发授权${directiveHint}`,
          requiresUserConfirmation: false,
          devAuthorizationRequired: true,
          payload: {
            unlocked: true,
            ...(devAuthChallenge?.requiredDirective
              ? { requiredDirective: devAuthChallenge.requiredDirective }
              : {}),
            ...(devAuthChallenge?.scopeDigest ? { scopeDigest: devAuthChallenge.scopeDigest } : {}),
          },
        },
        nowIso,
      );
      unlockedEvent = appended.event;
      nextMeta = { ...withState, assistantEvents: appended.outbox };
    }

    const flatExternalPatch = buildFlatExternalMetadata(nextMeta);
    const hasFlatExternalPatch = Object.keys(flatExternalPatch).length > 0;
    await persistWorkspaceMetaWithRollback(
      handle,
      meta,
      nextMeta,
      "unlockPlanningSession",
      undefined,
      hasFlatExternalPatch ? flatExternalPatch : undefined,
      hasFlatExternalPatch ? buildRollbackFlatExternalPatch(meta, flatExternalPatch) : undefined,
    );
    index.set(input.workspaceId, nextMeta);

    // 尽力更新受管 AGENTS.md 与清理只读元数据，失败不回滚已提交的 ready 状态
    await writeManagedAgentsFile(meta.rootDir, reqContext).catch(() => {});
    await clearPlanningReadonlyMetadata(paseo, input.workspaceId, unlockedAgentId).catch(() => {});

    registry.emit(
      buildProgressEventFromMeta(
        input.workspaceId,
        "completed",
        nextMeta,
        nowIso,
        "已跳过拉仓并解锁当前规划对话",
      ),
    );
    emitWorkspaceTopologyChanged({
      workspaceId: input.workspaceId,
      action: "attached",
      repoCount: nextMeta.repos.length,
      updatedAt: nowIso,
    });

    resolvedPlanVersion = meta.pendingPlan?.planVersion;
    return {
      workspaceId: input.workspaceId,
      unlocked: true,
      planningPhase: "ready" as const,
      ...(unlockedAgentId ? { unlockedAgentId } : {}),
      meta: nextMeta,
      unlockedEvent,
    };
  });

  if (isV2ManagedAssistantWorkspace(result.meta)) {
    if ("unlockedEvent" in result && result.unlockedEvent) {
      await deliverAndPersistAssistantEvent(paseo, input.workspaceId, result.meta, result.unlockedEvent, deps).catch(
        () => {},
      );
    }
    return {
      workspaceId: result.workspaceId,
      unlocked: result.unlocked,
      planningPhase: result.planningPhase,
      ...(result.unlockedAgentId ? { unlockedAgentId: result.unlockedAgentId } : {}),
      meta: result.meta,
    };
  }

  // 焊点 3（Contract-3）：解锁规划会话后取消挂起的提案 P1 延迟升级（fail-open）
  if (typeof resolvedPlanVersion === "number" && resolvedPlanVersion >= 1) {
    try {
      const attentionClient = deps.attentionClient ?? defaultAttentionClient;
      await attentionClient.emitResolveAttention(
        buildProposalReadyDedupKey(input.workspaceId, resolvedPlanVersion),
        {
          workspaceId: input.workspaceId,
          ...(result.unlockedAgentId ? { agentId: result.unlockedAgentId } : {}),
          ...(result.meta.externalIssueId ? { issueId: result.meta.externalIssueId } : {}),
          ...(result.meta.externalIssueIdentifier
            ? { issueIdentifier: result.meta.externalIssueIdentifier }
            : {}),
          summary: "用户已跳过拉仓并解锁规划会话",
        },
        { bridgeDir: deps.attentionBridgeDir, nowFn },
      );
    } catch {
      // fail-open
    }
  }

  return result;
}

export interface CompensateDevLeadOptions {
  readonly workspaceId: string;
  readonly targetAgentId: string;
  readonly registry: AiSessionPlanningRegistry;
  readonly index: MultiRepoIndex;
  readonly nowFn: () => Date;
  readonly projectsMemoryRootDir?: string;
  readonly createdAt?: string;
  readonly initialPromptMessageId?: string;
  readonly initialPromptStatus?: DevLeadSessionState["initialPromptStatus"];
  readonly reason: string;
  readonly persistOpOnClear: string;
  readonly persistOpOnUnconfirmed: string;
  /** 本次调用自己写入的无 agentId creating 占位时间戳；仅当存在且与持久态匹配时才允许清理无 ID 占位。 */
  readonly reservationCreatedAt?: string;
  /** 本次替换前已证实归档/失效的旧主控编号；用于写未确认台账时避免覆盖其他已绑定会话。 */
  readonly expectedReplacedAgentId?: string;
}

/**
 * R03：放锁后统一执行主控会话确认式回收与元数据补偿：
 * - 先在工作区锁外调宿主 archive() 并严格校验 archivedAt；
 * - 回收确认后仅清理对应占位（自身 targetAgentId 或匹配本次 reservationCreatedAt 的无 ID creating），清占位落盘失败时记入已确认清理台账防卡死；
 * - 回收未确认时先记进程内存台账阻止重复创建，再尝试落盘待核对编号，绝不覆盖其他已绑定会话或无关并发修改。
 */
export async function compensateDevLeadOutsideLock(
  paseo: AiSessionPlanningPaseoApi,
  opts: CompensateDevLeadOptions,
): Promise<{ readonly confirmed: boolean; readonly error?: string }> {
  const { workspaceId, targetAgentId, registry, index, nowFn } = opts;
  const archiveRes = await archiveAgentWithConfirmation(paseo, targetAgentId);
  const unconfirmedErrMsg = archiveRes.confirmed
    ? undefined
    : `${PROJECT_LEAD_CLEANUP_UNCONFIRMED_CODE} ${opts.reason}；原主控会话 (${targetAgentId}) 回收未确认（${archiveRes.error ?? "未知错误"}），已保留待核对编号并禁止再建`.slice(
        0,
        1000,
      );

  // 未确认回收立即登记进程内存台账，确保后续读/同步/落盘失败都不放行二次创建；同步记住已确认失效的旧编号供恢复核对
  if (!archiveRes.confirmed && unconfirmedErrMsg) {
    registry.unconfirmedDevLeadAgents.set(workspaceId, {
      agentId: targetAgentId,
      ...(opts.expectedReplacedAgentId ? { replacedAgentId: opts.expectedReplacedAgentId } : {}),
      createdAt: opts.createdAt,
      initialPromptMessageId: opts.initialPromptMessageId,
      error: unconfirmedErrMsg,
    });
  }

  await withWorkspaceLock(workspaceId, async () => {
    try {
      const { handle: lockedHandle, meta: lockedMeta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, {
        strictRefresh: true,
      });
      if (archiveRes.confirmed) {
        if (registry.unconfirmedDevLeadAgents.get(workspaceId)?.agentId === targetAgentId) {
          registry.unconfirmedDevLeadAgents.delete(workspaceId);
        }
        const matchesOwnCreating = Boolean(
          opts.reservationCreatedAt &&
            lockedMeta.devLeadSession?.status === "creating" &&
            !lockedMeta.devLeadSession.agentId &&
            lockedMeta.devLeadSession.createdAt === opts.reservationCreatedAt,
        );
        const shouldClear = lockedMeta.devLeadSession?.agentId === targetAgentId || matchesOwnCreating;
        if (shouldClear) {
          const { devLeadSession: _drop, ...restMeta } = lockedMeta;
          const syncedCleared = isV2ManagedAssistantWorkspace(restMeta)
            ? await syncProjectStateWithRepos(restMeta, {
                workspaceId,
                nowFn,
                refreshStandards: false,
                projectsMemoryRootDir: opts.projectsMemoryRootDir,
              })
            : restMeta.projectState;
          const clearedMeta: MultiRepoMeta = {
            ...restMeta,
            ...(syncedCleared ? { projectState: syncedCleared } : {}),
          };
          await persistWorkspaceMetaWithRollback(lockedHandle, lockedMeta, clearedMeta, opts.persistOpOnClear);
          index.set(workspaceId, clearedMeta);
        }
        if (
          opts.reservationCreatedAt &&
          registry.clearedCreatingLeadReservations.get(workspaceId) === opts.reservationCreatedAt
        ) {
          registry.clearedCreatingLeadReservations.delete(workspaceId);
        }
        return;
      }

      // 回收未确认：仅当槽位为空、属于本次 targetAgentId 或属于已证实失效旧主控时才写入持久态，避免覆盖其他已绑定会话
      const existingBoundId = lockedMeta.devLeadSession?.agentId?.trim();
      const canPersistUnconfirmed =
        !existingBoundId ||
        existingBoundId === targetAgentId ||
        (Boolean(opts.expectedReplacedAgentId) && existingBoundId === opts.expectedReplacedAgentId);
      if (!canPersistUnconfirmed) {
        return;
      }
      const retainedMeta: MultiRepoMeta = {
        ...lockedMeta,
        devLeadSession: {
          agentId: targetAgentId,
          status: "failed",
          error: unconfirmedErrMsg,
          ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
          ...(opts.initialPromptMessageId ? { initialPromptMessageId: opts.initialPromptMessageId } : {}),
          initialPromptStatus: opts.initialPromptStatus ?? "delivery_unknown",
        },
      };
      const syncedRetained = isV2ManagedAssistantWorkspace(retainedMeta)
        ? await syncProjectStateWithRepos(retainedMeta, {
            workspaceId,
            nowFn,
            refreshStandards: false,
            projectsMemoryRootDir: opts.projectsMemoryRootDir,
          })
        : retainedMeta.projectState;
      const persistedRetained: MultiRepoMeta = {
        ...retainedMeta,
        ...(syncedRetained ? { projectState: syncedRetained } : {}),
      };
      await persistWorkspaceMetaWithRollback(lockedHandle, lockedMeta, persistedRetained, opts.persistOpOnUnconfirmed);
      index.set(workspaceId, persistedRetained);
    } catch {
      // 确认回收成功但清理本次 creating 占位落盘失败时，记录该占位已确认清理，避免后续恢复卡死
      if (archiveRes.confirmed && opts.reservationCreatedAt) {
        registry.clearedCreatingLeadReservations.set(workspaceId, opts.reservationCreatedAt);
      }
    }
  });
  return archiveRes;
}

export interface PersistCreatedDevLeadOptions {
  readonly workspaceId: string;
  readonly agentId: string;
  readonly initialPromptMessageId: string;
  readonly createdAt: string;
  readonly registry: AiSessionPlanningRegistry;
  readonly index: MultiRepoIndex;
  readonly nowFn: () => Date;
  readonly projectsMemoryRootDir?: string;
  readonly activePromise?: Promise<MultiRepoMeta>;
  readonly reservationCreatedAt?: string;
  readonly expectedReplacedAgentId?: string;
  readonly isDrifted: (lockedMeta: MultiRepoMeta) => boolean;
  readonly persistOp: string;
  readonly persistOpOnDriftClear: string;
  readonly persistOpOnErrorClear: string;
  readonly persistOpOnUnconfirmed: string;
  readonly driftReason: string;
  readonly driftUnconfirmedMessage: string;
  readonly driftConfirmedMessage: string;
  readonly bindErrorReason: string;
}

/**
 * R03：在宿主 createAgent 取得 agentId 后、发首消息前，在工作区锁内统一兜住严格刷新、漂移复核、写前互斥/防覆盖、状态同步与持久化。
 * 任一步骤失败先释放工作区锁，再调用 compensateDevLeadOutsideLock 确认回收或保留未确认编号禁建。
 */
export async function persistCreatedDevLeadOrCompensate(
  paseo: AiSessionPlanningPaseoApi,
  opts: PersistCreatedDevLeadOptions,
): Promise<void> {
  const { workspaceId, agentId, initialPromptMessageId, createdAt, registry, index, nowFn } = opts;
  const earlyResult = await withWorkspaceLock(workspaceId, async () => {
    try {
      const { handle: lockedHandle, meta: lockedMeta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, {
        strictRefresh: true,
      });
      if (opts.isDrifted(lockedMeta)) {
        return { kind: "drift" as const };
      }
      // 写前复核：确认当前仍在途持有互斥、无未确认待回收会话，且不得覆盖其他已绑定主控
      if (opts.activePromise && registry.activeDevLeadCreates.get(workspaceId)?.promise !== opts.activePromise) {
        return {
          kind: "bind_error" as const,
          err: new Error("[PROJECT_LEAD_CREATING] 主控互斥状态已变更，已中止绑定新主控会话"),
        };
      }
      if (registry.unconfirmedDevLeadAgents.has(workspaceId)) {
        return {
          kind: "bind_error" as const,
          err: new Error(`${PROJECT_LEAD_CLEANUP_UNCONFIRMED_CODE} 存在未确认回收的主控会话，禁止绑定新主控`),
        };
      }
      const existingBoundId = lockedMeta.devLeadSession?.agentId?.trim();
      if (existingBoundId && existingBoundId !== agentId && existingBoundId !== opts.expectedReplacedAgentId) {
        return {
          kind: "bind_error" as const,
          err: new Error(`[PROJECT_LEAD_STATE_CHANGED] 工作区已绑定其他主控会话 (${existingBoundId})，禁止覆盖`),
        };
      }
      const reservedMeta: MultiRepoMeta = {
        ...lockedMeta,
        devLeadSession: {
          agentId,
          status: "creating",
          createdAt,
          initialPromptMessageId,
          initialPromptStatus: "pending",
        },
      };
      const syncedReserved = isV2ManagedAssistantWorkspace(reservedMeta)
        ? await syncProjectStateWithRepos(reservedMeta, {
            workspaceId,
            nowFn,
            refreshStandards: false,
            projectsMemoryRootDir: opts.projectsMemoryRootDir,
          })
        : reservedMeta.projectState;
      const persistedReserved: MultiRepoMeta = {
        ...reservedMeta,
        ...(syncedReserved ? { projectState: syncedReserved } : {}),
      };
      await persistWorkspaceMetaWithRollback(lockedHandle, lockedMeta, persistedReserved, opts.persistOp);
      index.set(workspaceId, persistedReserved);
      registry.clearedCreatingLeadReservations.delete(workspaceId);
      return { kind: "ok" as const };
    } catch (bindErr) {
      return { kind: "bind_error" as const, err: bindErr };
    }
  });

  if (earlyResult.kind === "drift") {
    const comp = await compensateDevLeadOutsideLock(paseo, {
      workspaceId,
      targetAgentId: agentId,
      registry,
      index,
      nowFn,
      projectsMemoryRootDir: opts.projectsMemoryRootDir,
      createdAt,
      initialPromptMessageId,
      initialPromptStatus: "pending",
      reason: opts.driftReason,
      persistOpOnClear: opts.persistOpOnDriftClear,
      persistOpOnUnconfirmed: opts.persistOpOnUnconfirmed,
      reservationCreatedAt: opts.reservationCreatedAt,
      expectedReplacedAgentId: opts.expectedReplacedAgentId,
    });
    if (!comp.confirmed) {
      throw new Error(opts.driftUnconfirmedMessage);
    }
    throw new Error(opts.driftConfirmedMessage);
  }

  if (earlyResult.kind === "bind_error") {
    const comp = await compensateDevLeadOutsideLock(paseo, {
      workspaceId,
      targetAgentId: agentId,
      registry,
      index,
      nowFn,
      projectsMemoryRootDir: opts.projectsMemoryRootDir,
      createdAt,
      initialPromptMessageId,
      initialPromptStatus: "pending",
      reason: opts.bindErrorReason,
      persistOpOnClear: opts.persistOpOnErrorClear,
      persistOpOnUnconfirmed: opts.persistOpOnUnconfirmed,
      reservationCreatedAt: opts.reservationCreatedAt,
      expectedReplacedAgentId: opts.expectedReplacedAgentId,
    });
    if (!comp.confirmed) {
      throw new Error(
        `${PROJECT_LEAD_CLEANUP_UNCONFIRMED_CODE} ${opts.bindErrorReason}且原会话 (${agentId}) 回收未确认，已保留待核对编号并禁止再建：${comp.error ?? "未知错误"}`,
      );
    }
    throw earlyResult.err;
  }
}

/**
 * 8. 重试失败的只读规划会话或建仓完成后的开发 Lead 会话。
 */
export async function retryPlanningSession(
  paseo: AiSessionPlanningPaseoApi,
  settings: MultiRepoSettings,
  rawInput: unknown,
  deps: AiSessionPlanningDeps = {},
): Promise<RetryPlanningSessionOutput> {
  const input = RetryPlanningSessionInputSchema.parse(rawInput);
  const nowFn = deps.nowFn ?? (() => new Date());
  const registry = deps.registry ?? defaultAiSessionPlanningRegistry;
  const index = deps.index ?? defaultMultiRepoIndex;

  if (input.target === "dev_lead") {
    const sameOrigin = (a: MultiRepoMeta["assistantOrigin"], b: MultiRepoMeta["assistantOrigin"]): boolean => {
      if (!a && !b) return true;
      if (!a || !b) return false;
      return (
        a.sourceKind === b.sourceKind &&
        a.hostId === b.hostId &&
        a.assistantSessionId === b.assistantSessionId &&
        a.assistantWorkspaceId === b.assistantWorkspaceId &&
        a.taskKey === b.taskKey
      );
    };

    const isLeadScopeDrifted = (
      current: MultiRepoMeta,
      baselineOrigin: MultiRepoMeta["assistantOrigin"],
      baselineLedMode: ReturnType<typeof resolveAssistantLedMode>,
      lockedScopeDigest: string,
    ): boolean => {
      if (resolveWorkspacePlanningPhase(current) !== "ready") return true;
      if (resolveAssistantLedMode(current) !== baselineLedMode) return true;
      if (!sameOrigin(current.assistantOrigin, baselineOrigin)) return true;
      if (baselineLedMode === "project_led") {
        const digest = computeDevAuthorizationScopeDigest(input.workspaceId, current);
        const auth = current.projectState?.owner.devAuthorization;
        if (digest !== lockedScopeDigest || auth?.status !== "authorized" || auth.verifiedScopeDigest !== lockedScopeDigest) {
          return true;
        }
      }
      return false;
    };

    // 锁外回收并按真实回执处理绑定：统一委托 compensateDevLeadOutsideLock，确认回收才清理占位，未确认回收保留待核对编号禁建
    const compensateLeadSessionOutsideLock = (
      targetAgentId: string,
      opts: {
        readonly createdAt?: string;
        readonly initialPromptMessageId?: string;
        readonly initialPromptStatus?: DevLeadSessionState["initialPromptStatus"];
        readonly reason: string;
        readonly expectedReplacedAgentId?: string;
      },
    ) =>
      compensateDevLeadOutsideLock(paseo, {
        workspaceId: input.workspaceId,
        targetAgentId,
        registry,
        index,
        nowFn,
        projectsMemoryRootDir: deps.projectsMemoryRootDir,
        createdAt: opts.createdAt,
        initialPromptMessageId: opts.initialPromptMessageId,
        initialPromptStatus: opts.initialPromptStatus,
        reason: opts.reason,
        persistOpOnClear: "retryPlanningSession:dev_lead_clear_creating",
        persistOpOnUnconfirmed: "retryPlanningSession:dev_lead_cleanup_unconfirmed",
        expectedReplacedAgentId: opts.expectedReplacedAgentId,
      });

    const lock1 = await withWorkspaceLock(input.workspaceId, async () => {
      const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, { strictRefresh: true });
      const phase = resolveWorkspacePlanningPhase(meta);
      const nowIso = nowFn().toISOString();
      if (phase !== "ready") {
        throw new Error(`[INVALID_PLANNING_PHASE] 仅当工作区处于 "ready" 阶段时才可重试开发 Lead 会话（当前: ${phase}）`);
      }
      const ledMode = resolveAssistantLedMode(meta);
      if (ledMode === "assistant_led") {
        throw new Error(
          "[ASSISTANT_LED_FORBIDS_SECOND_LEAD] 当前工作区采用默认 assistant_led 模式（Hermes 唯一主控），禁止创建第二开发主控 Lead",
        );
      }
      const currentScopeDigest =
        ledMode === "project_led" || meta.assistantOrigin
          ? computeDevAuthorizationScopeDigest(input.workspaceId, meta)
          : "";
      if (ledMode === "project_led") {
        const devAuth = meta.projectState?.owner.devAuthorization;
        if (devAuth?.status !== "authorized" || devAuth.verifiedScopeDigest !== currentScopeDigest) {
          throw new Error(
            "[DEV_AUTHORIZATION_REQUIRED] project_led 模式必须先获得与当前范围一致的明确开发授权后才允许启动独立项目主控 Lead",
          );
        }
        if (registry.activeDevLeadCreates.has(input.workspaceId)) {
          throw new Error(
            "[PROJECT_LEAD_CREATING] 独立项目主控 Lead 正在启动中，禁止并发重复创建",
          );
        }
        if (meta.devLeadSession?.status === "active" && meta.devLeadSession.agentId) {
          throw new Error(
            "[PROJECT_LEAD_ALREADY_ACTIVE] project_led 模式至多仅允许 1 位独立项目主控，已有活跃 Lead 禁止重复创建",
          );
        }
      } else if (registry.activeDevLeadCreates.has(input.workspaceId)) {
        throw new Error("[PROJECT_LEAD_CREATING] 开发主控 Lead 正在启动或对账中，禁止并发重复操作");
      }

      // R03：先核对未确认回收台账与已确认清理占位，避免补偿落盘失败导致卡死在 creating 占位或绕过未确认阻断
      const pendingCleanup: UnconfirmedDevLeadRecord | undefined =
        registry.unconfirmedDevLeadAgents.get(input.workspaceId) ??
        (isUnconfirmedCleanupDevLead(meta.devLeadSession) && meta.devLeadSession?.agentId
          ? {
              agentId: meta.devLeadSession.agentId,
              createdAt: meta.devLeadSession.createdAt,
              initialPromptMessageId: meta.devLeadSession.initialPromptMessageId,
              error: meta.devLeadSession.error ?? `${PROJECT_LEAD_CLEANUP_UNCONFIRMED_CODE} 回收未确认`,
            }
          : undefined);

      if (
        ledMode === "project_led" &&
        !pendingCleanup &&
        !isConfirmedClearedCreatingReservation(input.workspaceId, meta.devLeadSession, registry) &&
        meta.devLeadSession?.status === "creating" &&
        !meta.devLeadSession.agentId
      ) {
        throw new Error(
          "[PROJECT_LEAD_CREATING] 独立项目主控 Lead 正在启动中，禁止并发重复创建",
        );
      }

      const leadLaunchDeferred = createPlanningSilentDeferred<MultiRepoMeta>();
      registry.activeDevLeadCreates.set(input.workspaceId, {
        scopeDigest: currentScopeDigest,
        promise: leadLaunchDeferred.promise,
      });

      return {
        handle,
        preMeta: meta,
        preLedMode: ledMode,
        lockedScopeDigest: currentScopeDigest,
        existingLead: meta.devLeadSession,
        pendingCleanup,
        nowIso,
        leadLaunchDeferred,
      };
    });

    const { handle, preMeta, preLedMode, lockedScopeDigest, existingLead, pendingCleanup, nowIso, leadLaunchDeferred } =
      lock1;

    try {
      let launchBaseMeta = preMeta;
      let existingLeadToProcess = existingLead;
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
        // R03：宿主已确认原孤儿主控归档，加锁核验漂移与防覆盖（仅允许清理待回收编号或匹配且复核失效的旧编号，绝不覆盖第三方绑定）
        const clearedAfterCleanup = await withWorkspaceLock(input.workspaceId, async () => {
          const { handle: lockedHandle, meta: lockedMeta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, {
            strictRefresh: true,
          });
          if (isLeadScopeDrifted(lockedMeta, preMeta.assistantOrigin, preLedMode, lockedScopeDigest)) {
            throw new Error("[USER_AUTHORIZATION_SCOPE_CHANGED] 恢复主控前仓库范围或开发授权已变更，请重新确认");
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
          const shouldDropStale =
            matchesPendingAgent ||
            matchesConfirmedReplacedAgent ||
            (lockedMeta.devLeadSession?.status === "creating" && !lockedMeta.devLeadSession.agentId);
          let nextLockedMeta = lockedMeta;
          if (shouldDropStale) {
            const { devLeadSession: _drop, ...restMeta } = lockedMeta;
            const syncedCleared = isV2ManagedAssistantWorkspace(restMeta)
              ? await syncProjectStateWithRepos(restMeta, {
                  workspaceId: input.workspaceId,
                  nowFn,
                  refreshStandards: false,
                  projectsMemoryRootDir: deps.projectsMemoryRootDir,
                })
              : restMeta.projectState;
            const clearedMeta: MultiRepoMeta = {
              ...restMeta,
              ...(syncedCleared ? { projectState: syncedCleared } : {}),
            };
            await persistWorkspaceMetaWithRollback(
              lockedHandle,
              lockedMeta,
              clearedMeta,
              "retryPlanningSession:dev_lead_clear_creating",
            );
            index.set(input.workspaceId, clearedMeta);
            nextLockedMeta = clearedMeta;
          }
          registry.unconfirmedDevLeadAgents.delete(input.workspaceId);
          registry.clearedCreatingLeadReservations.delete(input.workspaceId);
          return nextLockedMeta;
        });
        launchBaseMeta = clearedAfterCleanup;
        expectedReplacedAgentId = undefined;
        if (
          !existingLeadToProcess?.agentId ||
          existingLeadToProcess.agentId === pendingCleanup.agentId ||
          (recordedReplacedId && existingLeadToProcess.agentId === recordedReplacedId)
        ) {
          existingLeadToProcess = undefined;
        }
      }

      const launchWithEarlyPersist = async (baseMeta: MultiRepoMeta) =>
        launchDevLeadSession(paseo, settings, handle, baseMeta, input.profileIdOverride, {
          createdAt: nowIso,
          // R03：从取得 agentId 开始统一覆盖严格刷新、漂移复核、写前检查、同步与落盘失败，放锁后统一确认回收补偿
          onCreated: ({ agentId, initialPromptMessageId }) =>
            persistCreatedDevLeadOrCompensate(paseo, {
              workspaceId: input.workspaceId,
              agentId,
              initialPromptMessageId,
              createdAt: nowIso,
              registry,
              index,
              nowFn,
              projectsMemoryRootDir: deps.projectsMemoryRootDir,
              activePromise: leadLaunchDeferred.promise,
              expectedReplacedAgentId,
              isDrifted: (lockedMeta) =>
                isLeadScopeDrifted(lockedMeta, preMeta.assistantOrigin, preLedMode, lockedScopeDigest),
              persistOp: "retryPlanningSession:dev_lead_created",
              persistOpOnDriftClear: "retryPlanningSession:dev_lead_clear_creating",
              persistOpOnErrorClear: "retryPlanningSession:dev_lead_clear_creating",
              persistOpOnUnconfirmed: "retryPlanningSession:dev_lead_cleanup_unconfirmed",
              driftReason: "主控创建期间范围或授权已变化",
              driftUnconfirmedMessage: `${PROJECT_LEAD_CLEANUP_UNCONFIRMED_CODE} [USER_AUTHORIZATION_SCOPE_CHANGED] 主控创建期间范围或授权已变更且原会话 (${agentId}) 回收未确认，已保留待核对编号并禁止再建`,
              driftConfirmedMessage:
                "[USER_AUTHORIZATION_SCOPE_CHANGED] 主控创建期间仓库范围或开发授权已变更，已确认归档孤儿主控会话",
              bindErrorReason: "绑定新主控 ID 失败",
            }),
        });

      let devLeadSession: DevLeadSessionState;
      if (existingLeadToProcess?.agentId) {
        const reconciled = await reconcileExistingDevLeadSession(paseo, preMeta, existingLeadToProcess, {
          skipSend: true,
        });
        if (reconciled.needsInitialPromptSend) {
          const targetAgentId = existingLeadToProcess.agentId;
          const targetMessageId = existingLeadToProcess.initialPromptMessageId;
          const targetCreatedAt = existingLeadToProcess.createdAt ?? nowIso;
          const preSendCheck = await withWorkspaceLock(input.workspaceId, async () => {
            const { handle: lockedHandle, meta: lockedMeta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, {
              strictRefresh: true,
            });
            if (registry.activeDevLeadCreates.get(input.workspaceId)?.promise !== leadLaunchDeferred.promise) {
              throw new Error("[PROJECT_LEAD_CREATING] 主控互斥状态已变更，已中止补发");
            }
            if (isLeadScopeDrifted(lockedMeta, preMeta.assistantOrigin, preLedMode, lockedScopeDigest)) {
              return { kind: "drift" as const };
            }
            if (registry.unconfirmedDevLeadAgents.has(input.workspaceId)) {
              throw new Error(
                `${PROJECT_LEAD_CLEANUP_UNCONFIRMED_CODE} 存在未确认回收的主控会话，禁止继续发送首条指令`,
              );
            }
            if (lockedMeta.devLeadSession?.agentId !== targetAgentId) {
              throw new Error("[PROJECT_LEAD_STATE_CHANGED] 当前主控 ID 已变更，禁止向旧主控补发指令");
            }
            if (lockedMeta.devLeadSession.status === "active" && lockedMeta.devLeadSession.initialPromptStatus === "sent") {
              return { kind: "already_active" as const, devLeadSession: lockedMeta.devLeadSession };
            }
            if (lockedMeta.devLeadSession.initialPromptMessageId !== targetMessageId) {
              throw new Error("[PROJECT_LEAD_STATE_CHANGED] 首条引导消息 ID 已变更，禁止并发重复发送");
            }
            const reservedMeta: MultiRepoMeta = {
              ...lockedMeta,
              devLeadSession: {
                agentId: targetAgentId,
                status: "creating",
                createdAt: targetCreatedAt,
                ...(targetMessageId ? { initialPromptMessageId: targetMessageId } : {}),
                initialPromptStatus: "pending",
              },
            };
            const syncedReserved = isV2ManagedAssistantWorkspace(reservedMeta)
              ? await syncProjectStateWithRepos(reservedMeta, {
                  workspaceId: input.workspaceId,
                  nowFn,
                  refreshStandards: false,
                  projectsMemoryRootDir: deps.projectsMemoryRootDir,
                })
              : reservedMeta.projectState;
            const persistedReserved: MultiRepoMeta = {
              ...reservedMeta,
              ...(syncedReserved ? { projectState: syncedReserved } : {}),
            };
            await persistWorkspaceMetaWithRollback(
              lockedHandle,
              lockedMeta,
              persistedReserved,
              "retryPlanningSession:dev_lead_resend_reserved",
            );
            index.set(input.workspaceId, persistedReserved);
            return { kind: "send" as const, prompt: buildDevLeadInitialPrompt(lockedMeta) };
          });

          if (preSendCheck.kind === "drift") {
            const comp = await compensateLeadSessionOutsideLock(targetAgentId, {
              createdAt: targetCreatedAt,
              initialPromptMessageId: targetMessageId,
              initialPromptStatus: existingLeadToProcess.initialPromptStatus ?? "delivery_unknown",
              reason: "对账补发前检测到范围或授权漂移",
            });
            if (!comp.confirmed) {
              throw new Error(
                `${PROJECT_LEAD_CLEANUP_UNCONFIRMED_CODE} [USER_AUTHORIZATION_SCOPE_CHANGED] 对账补发前范围或授权已变化且原主控 (${targetAgentId}) 回收未确认，已停止发送并保留待核对编号`,
              );
            }
            throw new Error(
              "[USER_AUTHORIZATION_SCOPE_CHANGED] 对账补发前仓库范围或开发授权已变化，已停止发送并归档旧主控会话",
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
                const errText = sanitizeErrorText(sendErr);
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
        } else if (!reconciled.canRecreate) {
          devLeadSession = reconciled.devLeadSession;
        } else {
          expectedReplacedAgentId = existingLeadToProcess.agentId.trim();
          devLeadSession = await launchWithEarlyPersist(launchBaseMeta);
        }
      } else {
        devLeadSession = await launchWithEarlyPersist(launchBaseMeta);
      }

      const finalLock = await withWorkspaceLock(input.workspaceId, async () => {
        const { handle: lockedHandle, meta: lockedMeta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, {
          strictRefresh: true,
        });
        if (isLeadScopeDrifted(lockedMeta, preMeta.assistantOrigin, preLedMode, lockedScopeDigest)) {
          return { kind: "drift" as const };
        }
        // R03：终态落盘前核对槽位归属，禁止覆盖其他已绑定主控会话
        const currentBoundId = lockedMeta.devLeadSession?.agentId?.trim();
        if (
          currentBoundId &&
          currentBoundId !== devLeadSession.agentId &&
          currentBoundId !== expectedReplacedAgentId
        ) {
          throw new Error(
            `[PROJECT_LEAD_STATE_CHANGED] 工作区已绑定其他主控会话 (${currentBoundId})，禁止覆盖`,
          );
        }
        const draftNext: MultiRepoMeta = {
          ...lockedMeta,
          devLeadSession,
        };
        const syncedState = isV2ManagedAssistantWorkspace(draftNext)
          ? await syncProjectStateWithRepos(draftNext, {
              workspaceId: input.workspaceId,
              nowFn,
              refreshStandards: false,
              projectsMemoryRootDir: deps.projectsMemoryRootDir,
            })
          : draftNext.projectState;
        const nextMeta: MultiRepoMeta = {
          ...draftNext,
          ...(syncedState ? { projectState: syncedState } : {}),
        };
        await persistWorkspaceMetaWithRollback(lockedHandle, lockedMeta, nextMeta, "retryPlanningSession:dev_lead");
        index.set(input.workspaceId, nextMeta);
        registry.clearedCreatingLeadReservations.delete(input.workspaceId);
        return { kind: "ok" as const, nextMeta };
      });

      if (finalLock.kind === "drift") {
        if (devLeadSession.agentId) {
          const comp = await compensateLeadSessionOutsideLock(devLeadSession.agentId, {
            createdAt: devLeadSession.createdAt ?? nowIso,
            initialPromptMessageId: devLeadSession.initialPromptMessageId,
            initialPromptStatus: devLeadSession.initialPromptStatus ?? "delivery_unknown",
            reason: "主控完成阶段检测到范围或授权漂移",
            expectedReplacedAgentId,
          });
          if (!comp.confirmed) {
            throw new Error(
              `${PROJECT_LEAD_CLEANUP_UNCONFIRMED_CODE} [USER_AUTHORIZATION_SCOPE_CHANGED] 主控启动期间范围或授权已变化且会话 (${devLeadSession.agentId}) 回收未确认，已保留待核对编号并禁止再建`,
            );
          }
        }
        throw new Error(
          "[USER_AUTHORIZATION_SCOPE_CHANGED] 主控启动或对账期间仓库范围或开发授权已变更，已归档孤儿主控会话",
        );
      }

      leadLaunchDeferred.resolve(finalLock.nextMeta);
      registry.emit(buildProgressEventFromMeta(input.workspaceId, "session_updated", finalLock.nextMeta, nowIso));
      return {
        workspaceId: input.workspaceId,
        target: "dev_lead",
        meta: finalLock.nextMeta,
      };
    } catch (err) {
      leadLaunchDeferred.reject(err);
      throw err;
    } finally {
      if (registry.activeDevLeadCreates.get(input.workspaceId)?.promise === leadLaunchDeferred.promise) {
        registry.activeDevLeadCreates.delete(input.workspaceId);
      }
    }
  }

  return withWorkspaceLock(input.workspaceId, async () => {
    const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, { strictRefresh: true });
    const phase = resolveWorkspacePlanningPhase(meta);
    const nowIso = nowFn().toISOString();

    if (phase === "ready" || phase === "provisioning") {
      throw new Error(`[INVALID_PLANNING_PHASE] 当前工作区处于 "${phase}" 阶段，无法重建只读规划会话`);
    }
    // 进程内仍在异步启动规划会话时拒绝重试，仅放行服务重启后遗留的无在途标记滞留 creating 态（CR P1-2）
    if (registry.activePlanningCreates.has(input.workspaceId)) {
      throw new Error("[PLANNING_SESSION_CREATING] 只读规划会话仍在启动中，请稍候");
    }

    if (meta.planningSession?.agentId) {
      await archivePlanningReadonlySessions(paseo, input.workspaceId, meta.planningSession.agentId).catch(() => {});
    }

    const sessionState = await launchReadonlyPlanningSession(paseo, settings, handle, meta, {
      profileIdOverride: input.profileIdOverride,
      verifiedProviderModes: deps.verifiedProviderModes,
      nowFn,
    });
    const draftNext: MultiRepoMeta = {
      ...meta,
      planningSession: sessionState,
    };
    const syncedState = isV2ManagedAssistantWorkspace(draftNext)
      ? await syncProjectStateWithRepos(draftNext, {
          workspaceId: input.workspaceId,
          nowFn,
          refreshStandards: false,
          projectsMemoryRootDir: deps.projectsMemoryRootDir,
        })
      : draftNext.projectState;
    const nextMeta: MultiRepoMeta = {
      ...draftNext,
      ...(syncedState ? { projectState: syncedState } : {}),
    };
    await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "retryPlanningSession:planning");
    index.set(input.workspaceId, nextMeta);
    registry.emit(buildProgressEventFromMeta(input.workspaceId, "session_updated", nextMeta, nowIso));

    return {
      workspaceId: input.workspaceId,
      target: "planning",
      meta: nextMeta,
    };
  });
}

function resolveSnapshotEventType(phase: WorkspacePlanningPhase): PlanningProgressEvent["type"] {
  switch (phase) {
    case "ready":
      return "completed";
    case "failed":
      return "failed";
    case "provisioning":
      return "batch_progress";
    case "proposal_ready":
      return "plan_updated";
    default:
      return "session_updated";
  }
}

/**
 * 9. 实时订阅空多仓规划态与后台建仓进度：
 * 先注册内存监听器并推送当前权威状态快照，再保持订阅直到 `context.signal.abort`。
 */
export async function watchPlanningProgress(
  paseo: AiSessionPlanningPaseoApi,
  rawInput: unknown,
  context: Pick<PluginSubscriptionContext<PlanningProgressEvent>, "push" | "signal">,
  deps: AiSessionPlanningDeps = {},
): Promise<void> {
  const input = WatchPlanningProgressInputSchema.parse(rawInput);
  if (context.signal.aborted) return;

  const nowFn = deps.nowFn ?? (() => new Date());
  const registry = deps.registry ?? defaultAiSessionPlanningRegistry;

  const unsubscribe = registry.subscribe(input.workspaceId, (event) => {
    if (context.signal.aborted) return;
    void context.push(event).catch(() => {});
  });

  try {
    const state = await getPlanningState(paseo, { workspaceId: input.workspaceId }, deps);
    if (!context.signal.aborted) {
      const initialEvent = buildProgressEventFromMeta(
        input.workspaceId,
        resolveSnapshotEventType(state.planningPhase),
        state.meta,
        nowFn().toISOString(),
        state.notice,
      );
      await context.push(initialEvent).catch(() => {});
    }
  } catch (err) {
    unsubscribe();
    throw err;
  }

  if (context.signal.aborted) {
    unsubscribe();
    return;
  }

  await new Promise<void>((resolve) => {
    context.signal.addEventListener(
      "abort",
      () => {
        unsubscribe();
        resolve();
      },
      { once: true },
    );
  });
}

export { isSafePathSegment };
