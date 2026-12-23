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
  MelosKickoffError,
  defaultMelosKickoffClient,
  sanitizeKickoffErrorText,
  type MelosKickoffClient,
} from "./melos-kickoff-client";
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
export class AiSessionPlanningRegistry {
  readonly activeBatchTasks = new Map<string, ActiveBatchTask>();
  /** 进程内正在后台创建只读规划会话的工作区集合，防止启动中点击重试造成双建（CR P1-2）。 */
  readonly activePlanningCreates = new Set<string>();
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
    this.progressListeners.clear();
  }
}

export const defaultAiSessionPlanningRegistry = new AiSessionPlanningRegistry();

const PENDING_MELOS_ISSUE_TTL_MS = 30 * 60 * 1000;
const MAX_PENDING_MELOS_ISSUES = 200;

interface PendingCreatedMelosIssue {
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
const pendingCreatedMelosIssues = new Map<string, PendingCreatedMelosIssue>();

function prunePendingCreatedMelosIssues(nowMs: number): void {
  for (const [key, entry] of pendingCreatedMelosIssues) {
    if (nowMs - entry.createdAtMs > PENDING_MELOS_ISSUE_TTL_MS) {
      pendingCreatedMelosIssues.delete(key);
    }
  }
  while (pendingCreatedMelosIssues.size > MAX_PENDING_MELOS_ISSUES) {
    const oldestKey = pendingCreatedMelosIssues.keys().next().value;
    if (oldestKey === undefined) break;
    pendingCreatedMelosIssues.delete(oldestKey);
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
  melosKickoffClient?: MelosKickoffClient;
  notifications?: RuntimeServerWithNotificationsLike | RuntimeNotificationsLike | null;
  attentionClient?: AttentionClient;
  attentionBridgeDir?: string;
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
 * 构造同步写入 `workspace.metadata` 与 `agent.metadata` 顶层的扁平 `melos.*` 元数据键。
 * 保证经 `claim-bridge` 吃单与经开工确认卡原子建单两条路径元数据完全一致。
 */
export function buildFlatMelosMetadata(
  meta: Pick<MultiRepoMeta, "melosIssueId" | "melosIssueIdentifier" | "melosProjectAlias" | "melosDevMode">,
): Record<string, string> {
  const flat: Record<string, string> = {};
  if (meta.melosIssueId) flat["melos.issueId"] = meta.melosIssueId;
  if (meta.melosIssueIdentifier) flat["melos.issueIdentifier"] = meta.melosIssueIdentifier;
  if (meta.melosProjectAlias) flat["melos.projectAlias"] = meta.melosProjectAlias;
  if (meta.melosDevMode) {
    flat["melos.devMode"] = meta.melosDevMode;
  } else if (meta.melosIssueId) {
    flat["melos.devMode"] = "human";
  }
  return flat;
}

function buildRollbackFlatMelosPatch(
  prevMeta: Pick<MultiRepoMeta, "melosIssueId" | "melosIssueIdentifier" | "melosProjectAlias" | "melosDevMode">,
  nextFlatPatch: Record<string, string>,
): Record<string, unknown> | undefined {
  const keys = Object.keys(nextFlatPatch);
  if (keys.length === 0) return undefined;
  const prevFlat = buildFlatMelosMetadata(prevMeta);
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
  const availableProviders = (availRes?.providers ?? []).filter((p) => p.available !== false);
  const availableSet = new Set(availableProviders.map((p) => p.provider.trim()));

  const profiles = await listProfilesSafe(paseo);
  const preferredIds = [
    profileIdOverride?.trim(),
    settings.ai.plannerProfileId?.trim(),
    settings.ai.leadProfileId?.trim(),
  ].filter((id): id is string => Boolean(id));

  for (const preferredId of preferredIds) {
    const matched = profiles.find((p) => p.id === preferredId);
    if (matched && (availableSet.size === 0 || availableSet.has(matched.provider.trim()))) {
      const providerSpec = await resolveProviderModelSpec(paseo, matched.provider.trim(), matched.model);
      return {
        provider: providerSpec,
        ...(matched.modeId ? { modeId: matched.modeId } : {}),
        ...(matched.thinkingOptionId ? { thinkingOptionId: matched.thinkingOptionId } : {}),
        ...(matched.options ? { options: matched.options } : {}),
      };
    }
  }

  const fallbackProf = profiles.find((p) => availableSet.size === 0 || availableSet.has(p.provider.trim()));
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
  const availableProviders = (availRes?.providers ?? []).filter((p) => p.available !== false);
  const availableSet = new Set(availableProviders.map((p) => p.provider.trim()));

  const profiles = await listProfilesSafe(paseo);
  const preferredId = profileIdOverride?.trim() || settings.ai.leadProfileId?.trim() || null;

  if (preferredId) {
    const prof = profiles.find((p) => p.id === preferredId);
    if (prof && (availableSet.size === 0 || availableSet.has(prof.provider.trim()))) {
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
    const fallbackProf = profiles.find((p) => availableSet.size === 0 || availableSet.has(p.provider.trim())) ?? profiles[0]!;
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
  if (meta.melosIssueIdentifier || meta.melosIssueId || meta.melosProjectAlias) {
    const parts = [
      meta.melosIssueIdentifier ? `工单号=${meta.melosIssueIdentifier}` : "",
      meta.melosIssueId ? `工单ID=${meta.melosIssueId}` : "",
      meta.melosProjectAlias ? `项目=${meta.melosProjectAlias}` : "",
    ].filter(Boolean);
    seedLines.push(`- 关联 Melos：${parts.join("，")}`);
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
        "2. **组合查询**：若当前环境尚未部署 `resolveWorkspaceBlueprint`，请组合调用只读工具 `resolveOntologyEntity(includeBlastRadius=true)` + `getServiceCard` + `getBlastRadius` + `resolveSymbolOwner` + `listServiceAnomalies`；若需求含 PRD 链接，可按需只读查阅 `Cooper` 文档补全上下文。",
        "3. **env 参数防踩坑**：通过 `pcc` 调用 `mcp-osim` 实例的 `resolveWorkspaceBlueprint` / `getServiceCard` / `getBlastRadius` 等工具时，schema 默认 `env=\"prod\"` 会报 `INVALID_ARGUMENT: 当前实例仅支持查询 env=[osim]`，**必须显式传 `env: \"osim\"`**。",
        "4. **编码≠目录名防踩坑**：服务编码（如 `svc:strategic-manhattan-oppenheimer-wechat_gateway`）与仓库目录名（`manhattan-oppenheimer-wechat-gateway`）可能不一致；首次未命中时须改用 `gitRepo` 或响应中的 `suggestions` 二次检索，切勿单次未命中即判定不可用。",
      ]
    : [
        "## 服务地图与本体查询引导（推荐优先执行）",
        "请优先通过当前会话已挂载的 MCP 工具（如 `pcc` 的 `find_tools` / `call_tool`）查询服务地图与领域本体，识别跨服务影响面、写主权边界与发布拓扑：",
        "1. **首选工具**：调用 `resolveWorkspaceBlueprint`（参数 `{ env?, domain?, keywords?, gitRepos?, serviceCodes?, symbols?, hops: 1..2 }`），一次性获取推荐仓库列表、角色分级、服务元数据、建议发布顺序与快照 ID。",
        "2. **组合回退**：若当前环境尚未部署 `resolveWorkspaceBlueprint`，请组合调用只读工具 `resolveOntologyEntity(includeBlastRadius=true)` + `getServiceCard` + `getBlastRadius` + `resolveSymbolOwner` + `listServiceAnomalies`；若需求含 PRD 链接，可按需只读查阅 `Cooper` 文档补全上下文。",
        "3. **env 参数防踩坑**：通过 `pcc` 调用 `mcp-osim` 实例的 `resolveWorkspaceBlueprint` / `getServiceCard` / `getBlastRadius` 等工具时，schema 默认 `env=\"prod\"` 会报 `INVALID_ARGUMENT: 当前实例仅支持查询 env=[osim]`，**必须显式传 `env: \"osim\"`**。",
        "4. **编码≠目录名防踩坑**：服务编码（如 `svc:strategic-manhattan-oppenheimer-wechat_gateway`）与仓库目录名（`manhattan-oppenheimer-wechat-gateway`）可能不一致；首次未命中时须改用 `gitRepo` 或响应中的 `suggestions` 二次检索，切勿单次未命中即判定不可用。",
        "5. **兜底回退（须申报原因）**：若当前环境未挂载上述 MCP 工具或查询失败/超时，请回退使用下方「可用仓库与服务目录索引」完成规划，并在提交提案时设 `planSource: \"local_index\"` 且必填 `fallbackReason` 说明具体原因。",
      ];

  const lines = [
    "你当前处于空多仓工作区的**需求规划与排查阶段**（尚未确认挂载业务仓库）。",
    "**工作区边界说明**：未确认建仓前请勿直接修改目标业务仓源码、创建业务代码分支或推送业务代码；查日志、执行诊断命令、调用外部 MCP/浏览器、提交或跟进 RDS/运维/Melos 工单等**非修改业务源码的操作**在用户授权下均可正常执行，无需等待建仓或切换会话。若分析后需要挂载仓库改动代码，请调用 `multi_repo_submit_plan` 提交结构化仓库提案。",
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
    "- 尽可能填充各仓 `serviceMeta`（`serviceCode`、`odinNs`、`owner`、`domain`、`ownedResources`、`upstream`、`downstream`、`openAnomalyCount`）；",
    "- 在提案顶层填写 `releaseOrder`（按上下游拓扑建议的发布顺序）与 `mapSnapshotId`（服务地图快照 ID）。",
    ...(reworkSectionLines.length > 0 ? ["", ...reworkSectionLines] : []),
    ...(seedLines.length > 0 ? ["", "## Melos 工单与项目种子上下文（已脱敏）", sanitizeSecrets(seedLines.join("\n"))] : []),
    "",
    "## 需求正文（已脱敏）",
    sanitizeSecrets(requirementParts.filter(Boolean).join("\n\n")),
    "",
    "## 可用仓库与服务目录索引（受限大小）",
    sanitizeSecrets(repoIndex.text),
  ];
  return lines.join("\n");
}

async function sendInitialWithQueueBehavior(
  sendFn: (
    message: string,
    opts?: { messageId?: string; activeTurnBehavior?: "interrupt" | "steer" | "queue" },
  ) => Promise<unknown>,
  initialPrompt: string,
): Promise<void> {
  try {
    await sendFn(initialPrompt, { activeTurnBehavior: "queue" });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/needs an agent sender|sourceAgentId|activeTurnBehavior/i.test(msg)) {
      throw err;
    }
    await sendFn(initialPrompt);
  }
}

async function createAgentInWorkspace(
  paseo: AiSessionPlanningPaseoApi,
  handle: ProvisionerWorkspaceHandle,
  rootDir: string,
  payload: PaseoWorkspaceAgentCreateOptions,
  initialPrompt: string,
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

  if (typeof created.send === "function") {
    await sendInitialWithQueueBehavior((msg, opts) => created.send!(msg, opts), initialPrompt);
  } else if (paseo.agents?.ref) {
    const ref = paseo.agents.ref(created.id);
    if (typeof ref.send === "function") {
      await sendInitialWithQueueBehavior((msg, opts) => ref.send!(msg, opts), initialPrompt);
    }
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
          ...buildFlatMelosMetadata(meta),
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
  if (meta.melosIssueIdentifier || meta.melosIssueId) {
    const projectSuffix = meta.melosProjectAlias
      ? `（项目 \`${meta.melosProjectAlias}\`，dev_mode=\`${meta.melosDevMode ?? "human"}\`）`
      : "";
    topologyLines.push(`- 关联 Melos 工单：\`${meta.melosIssueIdentifier || meta.melosIssueId}\`${projectSuffix}`);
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

async function launchDevLeadSession(
  paseo: AiSessionPlanningPaseoApi,
  settings: MultiRepoSettings,
  handle: ProvisionerWorkspaceHandle,
  meta: MultiRepoMeta,
  leadProfileIdOverride?: string,
): Promise<DevLeadSessionState> {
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
          ...buildFlatMelosMetadata(meta),
        },
        labels: {
          "paseo.multi-repo.role": "lead",
          "paseo.multi-repo.workspace-id": handle.id,
        },
      },
      prompt,
    );
    return {
      agentId: created.id,
      status: "active",
    };
  } catch (err) {
    return {
      status: "failed",
      error: sanitizeErrorText(err),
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
    ...(input.melosIssueId ? { melosIssueId: sanitizeSecrets(input.melosIssueId) } : {}),
    ...(input.melosIssueIdentifier ? { melosIssueIdentifier: sanitizeSecrets(input.melosIssueIdentifier) } : {}),
    ...(input.melosProjectAlias ? { melosProjectAlias: sanitizeSecrets(input.melosProjectAlias) } : {}),
    ...(sanitizedReleaseOrder ? { releaseOrder: sanitizedReleaseOrder } : {}),
    ...(input.mapSnapshotId ? { mapSnapshotId: sanitizeSecrets(input.mapSnapshotId) } : {}),
    ...(sanitizedSeedContext ? { seedContext: sanitizedSeedContext } : {}),
  });

  let createdHandle: ProvisionerWorkspaceHandle | null = null;
  try {
    await writeMetaMirrorFile(rootDir, initialMeta);
    await writeManagedAgentsFile(rootDir);

    const flatMelosMeta = buildFlatMelosMetadata(initialMeta);
    const createPayload: PaseoWorkspaceCreateOptions = {
      title,
      source: {
        kind: "directory",
        path: rootDir,
      },
      metadata: {
        multiRepo: initialMeta,
        ...flatMelosMeta,
      },
    };
    const handle = await paseo.workspaces.create(createPayload);
    createdHandle = handle;

    const missingFlatMelos =
      Object.keys(flatMelosMeta).length > 0 &&
      Object.entries(flatMelosMeta).some(([key, value]) => handle.metadata?.[key] !== value);
    if (!handle.metadata?.multiRepo || missingFlatMelos) {
      await handle.setMetadata({ multiRepo: initialMeta, ...flatMelosMeta });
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
    try {
      const sessionState = await launchReadonlyPlanningSession(paseo, settings, createdHandle!, initialMeta, {
        profileIdOverride: input.plannerProfileIdOverride,
        verifiedProviderModes: deps.verifiedProviderModes,
        nowFn,
      });

      const finalMeta = await withWorkspaceLock(workspaceId, async () => {
        const { handle, meta: latestMeta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, {
          strictRefresh: true,
        });
        // 若启动期间工作区已被解锁为 ready/unlocked，禁止用迟到创建的 active 态覆写解锁状态
        if (resolveWorkspacePlanningPhase(latestMeta) === "ready" && latestMeta.planningSession?.status === "unlocked") {
          if (sessionState.agentId) {
            await clearPlanningReadonlyMetadata(paseo, workspaceId, sessionState.agentId).catch(() => {});
          }
          // 纵深兜底：若旧数据解锁时规划会话尚未落盘 agentId，回填刚创建的 agentId 与缺失的 devLeadSession 并广播
          if (!latestMeta.planningSession.agentId && sessionState.agentId) {
            const updated: MultiRepoMeta = {
              ...latestMeta,
              planningSession: {
                ...latestMeta.planningSession,
                agentId: sessionState.agentId,
              },
              ...(latestMeta.devLeadSession
                ? {}
                : {
                    devLeadSession: {
                      agentId: sessionState.agentId,
                      status: "active",
                      createdAt: nowFn().toISOString(),
                    },
                  }),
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
        const updated: MultiRepoMeta = {
          ...latestMeta,
          planningSession: sessionState,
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
    } finally {
      registry.activePlanningCreates.delete(workspaceId);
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
          "[SERVICE_MAP_SOURCE_REQUIRED] 当前主机已开启强制必查服务地图/本体硬门禁，禁止以 planSource=\"local_index\" 回退；请先通过 pcc 调用服务地图/本体工具（mcp-osim 实例必须显式传 env=\"osim\"），或前往「设置 → Multi-Repo」关闭硬门禁 / 点击「跳过拉仓 · 解锁当前对话」",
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
      ...(meta.melosIssueId ? { melosIssueId: meta.melosIssueId } : {}),
      ...(meta.melosIssueIdentifier ? { melosIssueIdentifier: meta.melosIssueIdentifier } : {}),
      ...(meta.melosProjectAlias ? { melosProjectAlias: meta.melosProjectAlias } : {}),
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

    const nextMeta: MultiRepoMeta = {
      ...meta,
      planningPhase: "proposal_ready",
      pendingPlan,
      ...(hydrated.plan.releaseOrder ? { releaseOrder: hydrated.plan.releaseOrder } : {}),
      ...(hydrated.plan.mapSnapshotId ? { mapSnapshotId: hydrated.plan.mapSnapshotId } : {}),
    };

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
    };
  });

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
        ...(result.meta.melosIssueId ? { issueId: result.meta.melosIssueId } : {}),
        ...(result.meta.melosIssueIdentifier
          ? { issueIdentifier: result.meta.melosIssueIdentifier }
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
        const nextMeta: MultiRepoMeta = {
          ...freshMeta,
          planningPhase: "failed",
          batchProgress: nextBatchProgress,
        };
        await persistWorkspaceMetaWithRollback(handle, freshMeta, nextMeta, "getPlanningState:recoverStaleProvisioning");
        index.set(input.workspaceId, nextMeta);
        registry.emit(buildProgressEventFromMeta(input.workspaceId, "failed", nextMeta, nowIso, notice));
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
          ...(meta.melosIssueId ? { melosIssueId: meta.melosIssueId } : {}),
          ...(meta.melosIssueIdentifier ? { melosIssueIdentifier: meta.melosIssueIdentifier } : {}),
          ...(meta.melosProjectAlias ? { melosProjectAlias: meta.melosProjectAlias } : {}),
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

      const nextMeta: MultiRepoMeta = {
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
        devLeadSession: {
          status: "creating",
        },
      };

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

      const nextMeta: MultiRepoMeta = {
        ...meta,
        planningPhase: isCancelled ? "proposal_ready" : "failed",
        batchProgress: nextProgress,
      };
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
            ...(revertedMeta?.melosIssueId ? { issueId: revertedMeta.melosIssueId } : {}),
            ...(revertedMeta?.melosIssueIdentifier
              ? { issueIdentifier: revertedMeta.melosIssueIdentifier }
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

  // 改动原因：独立 try/catch 处理规划只读会话归档与开发 Lead 启动，异常时仅标记 devLeadSession.status = "failed" 绝不回滚 ready 与 worktree（CR P1-1）
  let terminalMeta: MultiRepoMeta = committedReadyMeta;
  try {
    await archivePlanningReadonlySessions(paseo, workspaceId, committedReadyMeta.planningSession?.agentId).catch(() => {});
    const devLeadSession = await launchDevLeadSession(
      paseo,
      settings,
      committedReadyHandle,
      committedReadyMeta,
      opts.leadProfileIdOverride,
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
    const issueTag = terminalMeta.melosIssueIdentifier
      ? `（${terminalMeta.melosIssueIdentifier}）`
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
            ...(terminalMeta.melosIssueIdentifier
              ? { issueIdentifier: terminalMeta.melosIssueIdentifier }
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
          ...(terminalMeta.melosIssueId ? { issueId: terminalMeta.melosIssueId } : {}),
          ...(terminalMeta.melosIssueIdentifier
            ? { issueIdentifier: terminalMeta.melosIssueIdentifier }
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
            ...(terminalMeta.melosIssueIdentifier
              ? { issueIdentifier: terminalMeta.melosIssueIdentifier }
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
          ...(terminalMeta.melosIssueId ? { issueId: terminalMeta.melosIssueId } : {}),
          ...(terminalMeta.melosIssueIdentifier
            ? { issueIdentifier: terminalMeta.melosIssueIdentifier }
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

    // Task-First Wave 1（Contract-2）：进入 provisioning 前在工作区锁内原子创建单个 Melos 父单
    // 幂等防重复：已有 melosIssueId 时绝不重复建单；外部建单成功后先暂存待提交结果，若本地双写失败重试同 planVersion 直接复用
    let melosPatch: Partial<Pick<MultiRepoMeta, "melosIssueId" | "melosIssueIdentifier" | "melosProjectAlias" | "melosDevMode">> = {};
    let pendingMelosIssueKey: string | undefined;
    const effectiveDeliveryStrategy = input.deliveryStrategy ?? meta.deliveryStrategy;
    if (input.createMelosIssue === true && !meta.melosIssueId && selectedRepos.length > 0) {
      const requestedProjectAlias = input.melosProjectAlias?.trim();
      if (!requestedProjectAlias) {
        throw new Error("[MELOS_PROJECT_REQUIRED] 勾选同步创建 Melos 父单时必须选择目标项目");
      }
      const nowMs = nowFn().getTime();
      prunePendingCreatedMelosIssues(nowMs);
      const idempotencyKey = buildKickoffIdempotencyKey(input.workspaceId, meta.pendingPlan.planVersion ?? 0);
      pendingMelosIssueKey = idempotencyKey;
      const cached = pendingCreatedMelosIssues.get(idempotencyKey);
      let createdIssue: CreateParentForKickoffResult;
      if (cached) {
        if (cached.workspaceId !== input.workspaceId || cached.projectAlias !== requestedProjectAlias) {
          const conflictDetail =
            cached.workspaceId !== input.workspaceId
              ? "IDEMPOTENCY_CONFLICT: 该提案版本的幂等键已被其他工作区占用，不可静默复用旧父单"
              : `IDEMPOTENCY_CONFLICT: 该提案版本已为项目 "${cached.projectAlias}" 创建了 Melos 父单（${cached.result.issueIdentifier}），不可改选为 "${requestedProjectAlias}" 静默绑定错误项目`;
          throw new MelosKickoffError("MELOS_KICKOFF_CREATE_FAILED", conflictDetail, {
            upstreamCode: "IDEMPOTENCY_CONFLICT",
          });
        }
        createdIssue = cached.result;
      } else {
        const rawTitle =
          input.melosIssueTitle?.trim() ||
          meta.pendingPlan.summary?.trim() ||
          deriveTitleFromRequirement(meta.originalRequirementText ?? "");
        const issueTitle = sanitizeSecrets(rawTitle).trim().slice(0, 200) || meta.slug;
        const rawDescription =
          input.melosIssueDescription?.trim() ||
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
        const kickoffClient = deps.melosKickoffClient ?? defaultMelosKickoffClient;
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
          prunePendingCreatedMelosIssues(savedAtMs);
          while (pendingCreatedMelosIssues.size >= MAX_PENDING_MELOS_ISSUES) {
            const oldestKey = pendingCreatedMelosIssues.keys().next().value;
            if (oldestKey === undefined) break;
            pendingCreatedMelosIssues.delete(oldestKey);
          }
          pendingCreatedMelosIssues.set(idempotencyKey, {
            workspaceId: input.workspaceId,
            projectAlias: requestedProjectAlias,
            result: createdIssue,
            createdAtMs: savedAtMs,
          });
        } catch (err) {
          if (err instanceof MelosKickoffError) {
            throw err;
          }
          throw new MelosKickoffError("MELOS_KICKOFF_CREATE_FAILED", sanitizeKickoffErrorText(err));
        }
      }
      melosPatch = {
        melosIssueId: sanitizeSecrets(createdIssue.issueId),
        melosIssueIdentifier: sanitizeSecrets(createdIssue.issueIdentifier),
        melosProjectAlias: sanitizeSecrets(createdIssue.projectAlias),
        melosDevMode: createdIssue.devMode,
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
      ...melosPatch,
      ...(effectiveDeliveryStrategy ? { deliveryStrategy: effectiveDeliveryStrategy } : {}),
      planningPhase: "provisioning",
      pendingPlan: nextPendingPlan,
      batchProgress: initialProgress,
    };

    const flatMelosPatch = buildFlatMelosMetadata(nextMeta);
    const hasFlatMelosPatch = Object.keys(flatMelosPatch).length > 0;
    await persistWorkspaceMetaWithRollback(
      handle,
      meta,
      nextMeta,
      "approveAndCommitPlan",
      undefined,
      hasFlatMelosPatch ? flatMelosPatch : undefined,
      hasFlatMelosPatch ? buildRollbackFlatMelosPatch(meta, flatMelosPatch) : undefined,
    );
    if (pendingMelosIssueKey) {
      pendingCreatedMelosIssues.delete(pendingMelosIssueKey);
    }
    index.set(input.workspaceId, nextMeta);

    // 同步将顶层扁平 melos.* 键写入既有规划会话 metadata（尽力同步，不阻断后台建仓；新建 Lead 会话时也会写入同源键）
    if (hasFlatMelosPatch && meta.planningSession?.agentId && paseo.agents?.ref) {
      await paseo.agents.ref(meta.planningSession.agentId).setMetadata?.(flatMelosPatch)?.catch(() => {});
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
          ...(result.meta.melosIssueId ? { issueId: result.meta.melosIssueId } : {}),
          ...(result.meta.melosIssueIdentifier
            ? { issueIdentifier: result.meta.melosIssueIdentifier }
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
          ...(archivedMeta.melosIssueId ? { issueId: archivedMeta.melosIssueId } : {}),
          ...(archivedMeta.melosIssueIdentifier
            ? { issueIdentifier: archivedMeta.melosIssueIdentifier }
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
    const nextPlanningSession: PlanningSessionState | undefined = meta.planningSession
      ? {
          ...meta.planningSession,
          status: "unlocked",
        }
      : undefined;
    const nextDevLeadSession: DevLeadSessionState | undefined = unlockedAgentId
      ? {
          agentId: unlockedAgentId,
          status: "active",
          createdAt: nowIso,
        }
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
        ...(meta.melosIssueId ? { melosIssueId: meta.melosIssueId } : {}),
        ...(meta.melosIssueIdentifier ? { melosIssueIdentifier: meta.melosIssueIdentifier } : {}),
        ...(meta.melosProjectAlias ? { melosProjectAlias: meta.melosProjectAlias } : {}),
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

    const nextMeta: MultiRepoMeta = {
      ...meta,
      planningPhase: "ready",
      requirementContext: reqContext,
      ...(nextPlanningSession ? { planningSession: nextPlanningSession } : {}),
      ...(nextDevLeadSession ? { devLeadSession: nextDevLeadSession } : {}),
    };

    const flatMelosPatch = buildFlatMelosMetadata(nextMeta);
    const hasFlatMelosPatch = Object.keys(flatMelosPatch).length > 0;
    await persistWorkspaceMetaWithRollback(
      handle,
      meta,
      nextMeta,
      "unlockPlanningSession",
      undefined,
      hasFlatMelosPatch ? flatMelosPatch : undefined,
      hasFlatMelosPatch ? buildRollbackFlatMelosPatch(meta, flatMelosPatch) : undefined,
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
    };
  });

  // 焊点 3（Contract-3）：解锁规划会话后取消挂起的提案 P1 延迟升级（fail-open）
  if (typeof resolvedPlanVersion === "number" && resolvedPlanVersion >= 1) {
    try {
      const attentionClient = deps.attentionClient ?? defaultAttentionClient;
      await attentionClient.emitResolveAttention(
        buildProposalReadyDedupKey(input.workspaceId, resolvedPlanVersion),
        {
          workspaceId: input.workspaceId,
          ...(result.unlockedAgentId ? { agentId: result.unlockedAgentId } : {}),
          ...(result.meta.melosIssueId ? { issueId: result.meta.melosIssueId } : {}),
          ...(result.meta.melosIssueIdentifier
            ? { issueIdentifier: result.meta.melosIssueIdentifier }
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

  return withWorkspaceLock(input.workspaceId, async () => {
    const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, { strictRefresh: true });
    const phase = resolveWorkspacePlanningPhase(meta);
    const nowIso = nowFn().toISOString();

    if (input.target === "dev_lead") {
      if (phase !== "ready") {
        throw new Error(`[INVALID_PLANNING_PHASE] 仅当工作区处于 "ready" 阶段时才可重试开发 Lead 会话（当前: ${phase}）`);
      }
      const devLeadSession = await launchDevLeadSession(paseo, settings, handle, meta, input.profileIdOverride);
      const nextMeta: MultiRepoMeta = {
        ...meta,
        devLeadSession,
      };
      await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "retryPlanningSession:dev_lead");
      index.set(input.workspaceId, nextMeta);
      registry.emit(buildProgressEventFromMeta(input.workspaceId, "session_updated", nextMeta, nowIso));
      return {
        workspaceId: input.workspaceId,
        target: "dev_lead",
        meta: nextMeta,
      };
    }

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
    const nextMeta: MultiRepoMeta = {
      ...meta,
      planningSession: sessionState,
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
