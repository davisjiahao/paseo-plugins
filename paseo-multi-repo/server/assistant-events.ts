import crypto from "node:crypto";
import {
  AssistantEventOutboxSchema,
  AssistantProjectEventSchema,
  AssistantProjectStateSchema,
  resolveWorkspacePlanningPhase,
  type AssistantEventKind,
  type AssistantEventOutbox,
  type AssistantEventSummary,
  type AssistantLedMode,
  type AssistantProjectEvent,
  type AssistantProjectMemberState,
  type AssistantProjectStage,
  type AssistantProjectState,
  type AssistantRouteOrigin,
  type MultiRepoMeta,
} from "../shared/schema";
import { runGitRaw } from "./git-exec";
import { redactSecrets } from "./handoff-bridge";
import { hasVerifiableRepoStandards, loadRepoStandardsForMember } from "./repo-standards";
import { sanitizeSecrets } from "./secret-sanitizer";

const MAX_OUTBOX_EVENTS = 100;
const HERMES_PROVIDER_BASES = new Set(["hermes", "hermes-acp", "hermes_acp"]);
const ASSISTANT_EVENT_PLUGIN_ID = "paseo-multi-repo";
const ASSISTANT_EVENT_TIMELINE_KIND = "assistant-project-event";
// 旧版回执仅用于对账，避免升级后误判未送达并重复投递。
const LEGACY_ASSISTANT_EVENT_TIMELINE_KIND = "assistant_project_event";
const ASSISTANT_EVENT_TIMELINE_VERSION = 1;

export type EffectiveAssistantLedMode = AssistantLedMode | "legacy" | null;

/**
 * 判定多仓工作区的 Hermes 协调模式（严格保持历史/旧在途与非 Hermes 链路零迁移）：
 * - 非 Hermes 工作区 -> `null`（走原链路）
 * - 历史/旧在途 Hermes 工作区（`assistantOrigin.ledMode === undefined`）-> `"legacy"`（不迁移，走原链路）
 * - V2 新建可信 Hermes 工作区 -> `"assistant_led"`（默认唯一 LED）或 `"project_led"`（显式独立项目 LED）
 */
export function resolveAssistantLedMode(
  meta?: Pick<MultiRepoMeta, "assistantOrigin"> | null,
): EffectiveAssistantLedMode {
  const origin = meta?.assistantOrigin;
  if (!origin || origin.sourceKind !== "hermes-assistant") {
    return null;
  }
  if (origin.ledMode === "assistant_led" || origin.ledMode === "project_led") {
    return origin.ledMode;
  }
  return "legacy";
}

export function isV2ManagedAssistantWorkspace(
  meta?: Pick<MultiRepoMeta, "assistantOrigin"> | null,
): boolean {
  const mode = resolveAssistantLedMode(meta);
  return mode === "assistant_led" || mode === "project_led";
}

export function isHermesProviderString(provider: unknown): boolean {
  if (typeof provider !== "string") return false;
  const trimmed = provider.trim().toLowerCase();
  if (!trimmed) return false;
  const slashIdx = trimmed.indexOf("/");
  const base = slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx);
  return HERMES_PROVIDER_BASES.has(base);
}

export interface HostAgentSnapshotLike {
  readonly id?: string | null;
  readonly workspaceId?: string | null;
  readonly parentAgentId?: string | null;
  readonly provider?: string | null;
  readonly cwd?: string | null;
  readonly status?: string | null;
  readonly archivedAt?: string | null;
  readonly address?: { readonly serverId?: string | null; readonly agentId?: string | null } | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly labels?: Readonly<Record<string, string>> | null;
}

export interface AssistantHostApiLike {
  readonly agents?: {
    ref?(id: string): {
      readonly id?: string;
      readonly address?: { readonly serverId?: string | null; readonly agentId?: string | null } | null;
      refresh?(): Promise<{ readonly agent?: HostAgentSnapshotLike | null } | HostAgentSnapshotLike | null>;
      setMetadata?(patch: Record<string, unknown>): Promise<void>;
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
          readonly cursor?: { readonly epoch: string; readonly seq: number };
          readonly limit?: number;
        }): Promise<{
          readonly entries?: ReadonlyArray<Record<string, unknown>>;
          readonly items?: ReadonlyArray<Record<string, unknown>>;
          readonly startCursor?: { readonly epoch: string; readonly seq: number } | null;
          readonly endCursor?: { readonly epoch: string; readonly seq: number } | null;
          readonly hasOlder?: boolean;
          readonly gap?: boolean;
          readonly staleCursor?: boolean;
          readonly error?: string | null;
        }>;
      };
    };
    list?(opts?: {
      readonly page?: { readonly cursor?: string; readonly limit?: number };
    }): Promise<unknown>;
  };
}

export interface VerifiedAssistantOriginResult {
  readonly agentId: string;
  readonly hostId: string;
  readonly workspaceId?: string;
  readonly provider: string;
  readonly status?: string;
  readonly snapshot: HostAgentSnapshotLike;
}

function normalizeAgentAddress(
  raw: unknown,
): { readonly serverId?: string | null; readonly agentId?: string | null } | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const serverId = typeof rec.serverId === "string" && rec.serverId.trim() ? rec.serverId.trim() : undefined;
  const agentId = typeof rec.agentId === "string" && rec.agentId.trim() ? rec.agentId.trim() : undefined;
  if (!serverId && !agentId) return null;
  return { ...(serverId ? { serverId } : {}), ...(agentId ? { agentId } : {}) };
}

function normalizeAgentSnapshot(raw: unknown): HostAgentSnapshotLike | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (rec.agent && typeof rec.agent === "object") {
    const agentSnap = rec.agent as HostAgentSnapshotLike;
    const wrapperAddr = normalizeAgentAddress(rec.address);
    const snapAddr = normalizeAgentAddress(agentSnap.address);
    if (wrapperAddr && !snapAddr) {
      return { ...agentSnap, address: wrapperAddr };
    }
    return agentSnap;
  }
  if (typeof rec.id === "string" || typeof rec.provider === "string") {
    return rec as HostAgentSnapshotLike;
  }
  return null;
}

export async function fetchHostAgentSnapshot(
  paseo: AssistantHostApiLike,
  agentId: string,
): Promise<{ readonly available: boolean; readonly snapshot: HostAgentSnapshotLike | null }> {
  const refFn = paseo.agents?.ref;
  if (typeof refFn === "function") {
    const handle = refFn(agentId);
    // 遵循 @getpaseo/client@0.18.1 真实 SDK 契约：AgentAddress ({ serverId, agentId }) 挂在 PaseoAgentHandle 上而非 AgentSnapshotPayload
    const handleAddress = normalizeAgentAddress(handle?.address);
    if (typeof handle?.refresh === "function") {
      try {
        const res = await handle.refresh();
        const snap = normalizeAgentSnapshot(res);
        if (!snap) return { available: true, snapshot: null };
        const mergedAddress = handleAddress ?? normalizeAgentAddress(snap.address);
        return {
          available: true,
          snapshot: mergedAddress ? { ...snap, address: mergedAddress } : snap,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err ?? "");
        if (/not found|unknown agent|404/i.test(msg)) {
          return { available: true, snapshot: null };
        }
        throw err;
      }
    }
  }

  // 回退完整分页查找 agents.list（兼容仅暴露 list 的宿主夹具）
  const listFn = paseo.agents?.list;
  if (typeof listFn !== "function") {
    return { available: false, snapshot: null };
  }

  let cursor: string | undefined;
  const seen = new Set<string>();
  for (let i = 0; i < 50; i += 1) {
    const rawPage = await listFn({ page: { limit: 100, ...(cursor ? { cursor } : {}) } });
    const page = rawPage && typeof rawPage === "object" ? (rawPage as Record<string, unknown>) : null;
    const entries = Array.isArray(page?.entries)
      ? (page.entries as unknown[])
      : Array.isArray(rawPage)
        ? (rawPage as unknown[])
        : [];
    for (const item of entries) {
      const snap = normalizeAgentSnapshot(item);
      if (snap?.id === agentId) {
        return { available: true, snapshot: snap };
      }
    }
    const pageInfo = page?.pageInfo as { hasMore?: boolean; nextCursor?: string | null } | undefined;
    if (pageInfo?.hasMore !== true) {
      return { available: true, snapshot: null };
    }
    const next = typeof pageInfo.nextCursor === "string" ? pageInfo.nextCursor : "";
    if (!next || seen.has(next)) {
      break;
    }
    seen.add(next);
    cursor = next;
  }
  return { available: true, snapshot: null };
}

/**
 * 严格校验调用来源与目标真实归属（Fail-Closed，绝不只信输入 `sourceKind`/`ID`）：
 * 1. 核验 `assistantSessionId` 在宿主真实存在且未归档；
 * 2. 禁止冒用子 Agent、多仓内部角色（planning-readonly/lead/service-worker/ai-planner）、研发任务流会话或旧 Bot；
 * 3. 正向校验 Hermes ACP 身份（provider 必须属 Hermes ACP）；
 * 4. 校验 hostId / assistantWorkspaceId 与宿主快照不冲突，且目标研发 workspaceId 绝不是助理聊天工作区本身。
 */
export async function verifyAssistantOrigin(
  paseo: AssistantHostApiLike,
  origin: Pick<AssistantRouteOrigin, "sourceKind" | "hostId" | "assistantSessionId" | "assistantWorkspaceId">,
  targetWorkspaceId?: string,
): Promise<VerifiedAssistantOriginResult> {
  if (origin.sourceKind !== "hermes-assistant") {
    throw new Error("[ASSISTANT_ORIGIN_INVALID_SOURCE] 仅允许真实来源 hermes-assistant，禁止冒用其他来源身份");
  }

  const fetched = await fetchHostAgentSnapshot(paseo, origin.assistantSessionId);
  if (!fetched.available) {
    throw new Error(
      "[ASSISTANT_ORIGIN_VERIFICATION_UNAVAILABLE] 宿主未提供 agents.ref().refresh() 或 agents.list()，无法核验来源助理真实归属，已停止操作",
    );
  }
  const snap = fetched.snapshot;
  if (!snap || (snap.id && snap.id !== origin.assistantSessionId)) {
    throw new Error(
      `[ASSISTANT_ORIGIN_UNVERIFIED] 未在宿主找到来源助理会话 (${sanitizeSecrets(origin.assistantSessionId)})，拒绝仅凭输入放行`,
    );
  }

  if (snap.archivedAt || snap.metadata?.archived === true || snap.status === "archived") {
    throw new Error(
      `[ASSISTANT_ORIGIN_ARCHIVED] 来源助理会话 (${sanitizeSecrets(origin.assistantSessionId)}) 已归档，禁止继续绑定或改投其他会话`,
    );
  }

  const meta = snap.metadata ?? {};
  const labels = snap.labels ?? {};

  if (snap.parentAgentId || labels["paseo.parent-agent-id"]?.trim()) {
    throw new Error("[ASSISTANT_ORIGIN_ROLE_CONFLICT] 来源会话属于子 Agent，禁止冒用主个人助理身份");
  }

  const multiRepoRole =
    (typeof meta.multiRepoRole === "string" && meta.multiRepoRole.trim()) ||
    labels["paseo.multi-repo.role"]?.trim() ||
    "";
  if (multiRepoRole) {
    throw new Error(
      `[ASSISTANT_ORIGIN_ROLE_CONFLICT] 来源会话携带多仓研发角色 (${sanitizeSecrets(multiRepoRole)})，禁止冒用个人助理身份`,
    );
  }

  if (meta["paseo.taskTrack"] === "rd") {
    throw new Error("[ASSISTANT_ORIGIN_ROLE_CONFLICT] 来源会话属于研发任务流（taskTrack=rd），禁止冒用个人助理身份");
  }

  if (
    meta["paseo.botId"] ||
    meta.botId ||
    meta["paseo.botName"] ||
    labels["paseo.bot-id"]?.trim() ||
    meta["paseo.botOwner"]
  ) {
    throw new Error("[ASSISTANT_ORIGIN_BOT_IMPERSONATION] 来源会话属于旧 Bot，禁止冒用 Hermes 个人助理身份");
  }

  if (!isHermesProviderString(snap.provider)) {
    throw new Error(
      `[ASSISTANT_ORIGIN_IDENTITY_MISMATCH] 来源会话真实 Provider (${sanitizeSecrets(String(snap.provider ?? "unknown"))}) 非 Hermes ACP，禁止冒用身份`,
    );
  }

  const handleAgentId = snap.address?.agentId?.trim();
  if (handleAgentId && handleAgentId !== origin.assistantSessionId) {
    throw new Error(
      `[ASSISTANT_ORIGIN_UNVERIFIED] 句柄真实 agentId (${sanitizeSecrets(handleAgentId)}) 与来源声明 (${sanitizeSecrets(origin.assistantSessionId)}) 不一致`,
    );
  }

  const hostServerId = snap.address?.serverId?.trim();
  if (hostServerId && hostServerId !== origin.hostId) {
    throw new Error(
      `[ASSISTANT_ORIGIN_HOST_MISMATCH] 传入 hostId (${sanitizeSecrets(origin.hostId)}) 与宿主真实 serverId (${sanitizeSecrets(hostServerId)}) 冲突`,
    );
  }

  const actualWsId = typeof snap.workspaceId === "string" && snap.workspaceId.trim() ? snap.workspaceId.trim() : undefined;
  if (origin.assistantWorkspaceId && actualWsId && origin.assistantWorkspaceId !== actualWsId) {
    throw new Error(
      `[ASSISTANT_ORIGIN_WORKSPACE_MISMATCH] 传入 assistantWorkspaceId (${sanitizeSecrets(origin.assistantWorkspaceId)}) 与来源会话真实工作区 (${sanitizeSecrets(actualWsId)}) 冲突`,
    );
  }

  const resolvedAssistantWsId = actualWsId ?? origin.assistantWorkspaceId;
  if (targetWorkspaceId && resolvedAssistantWsId && targetWorkspaceId === resolvedAssistantWsId) {
    throw new Error(
      "[ASSISTANT_ORIGIN_WORKSPACE_CONFLICT] 目标研发工作区与个人助理聊天工作区相同，禁止把研发任务落回助理区或挪动助理 cwd",
    );
  }

  return {
    agentId: origin.assistantSessionId,
    hostId: origin.hostId,
    ...(resolvedAssistantWsId ? { workspaceId: resolvedAssistantWsId } : {}),
    provider: String(snap.provider),
    ...(typeof snap.status === "string" ? { status: snap.status } : {}),
    snapshot: snap,
  };
}

export function buildInitialAssistantProjectState(params: {
  readonly origin: AssistantRouteOrigin;
  readonly ledMode: AssistantLedMode;
  readonly releaseOrder?: readonly string[];
  readonly nowIso: string;
}): AssistantProjectState {
  const { origin, ledMode, releaseOrder, nowIso } = params;
  return AssistantProjectStateSchema.parse({
    version: 1,
    revision: 1,
    owner: {
      mode: ledMode,
      ownerKind: ledMode === "assistant_led" ? "hermes-assistant" : "project-lead",
      ...(ledMode === "assistant_led" ? { ownerAgentId: origin.assistantSessionId } : {}),
      assistantCanDispatch: ledMode === "assistant_led",
      devAuthorization: { status: "pending" },
    },
    stage: "planning",
    acceptanceStatus: "unverified",
    dependencies: releaseOrder ? [...releaseOrder] : [],
    members: [],
    blockers: [],
    pendingDecisions: [],
    updatedAt: nowIso,
  });
}

function deriveMemberDependsOn(alias: string, dependencies: readonly string[]): string[] {
  const idx = dependencies.indexOf(alias);
  if (idx <= 0) return [];
  return dependencies.slice(0, idx);
}

async function readHeadShaSafe(worktreePath: string): Promise<string | undefined> {
  try {
    const res = await runGitRaw(worktreePath, ["rev-parse", "--short=12", "HEAD"]);
    // R11：被终止、超时或带错误标记时一律视为 HEAD 无法核验，禁止冒充有效版本
    if (!res.killed && !res.timedOut && !res.errorMessage && res.code === 0) {
      const sha = res.stdout.trim();
      if (sha) return sha;
    }
  } catch {
    // 非 Git 或尚未检出时留空，禁止沿用旧 HEAD 冒充已核验
  }
  return undefined;
}

export interface AcceptanceReadinessResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly missingRepos: string[];
  readonly staleRepos: string[];
}

function isEvidenceValidForMemberScope(
  ev: AssistantProjectMemberState["verification"][number],
  member: AssistantProjectMemberState,
  currentScopeDigest?: string,
): boolean {
  if (currentScopeDigest && ev.scopeDigest && ev.scopeDigest !== currentScopeDigest) {
    return false;
  }
  if (ev.branch && ev.branch !== member.branch) {
    return false;
  }
  if (ev.headSha && member.headSha && ev.headSha !== member.headSha) {
    return false;
  }
  if (ev.standardsDigest && member.standards?.digest && ev.standardsDigest !== member.standards.digest) {
    return false;
  }
  return true;
}

/**
 * 严格按逐个需写仓核验同范围、未过期、真实通过的验收证据（F1）：
 * - 任一未决阻塞/待决策、未授权或授权范围变更、执行者运行中或失败一律不准 verified；
 * - 全部需写仓（`role !== "reference"`）必须逐仓具备至少一条与当前范围/分支/HEAD/规范一致的 `passed` 证据，且无当前范围 `failed`/`blocked` 证据；
 * - 严禁把单仓通过冒充全部通过，也严禁把执行完成直接当成验收通过。
 */
export function evaluateAcceptanceReadiness(
  meta: Pick<MultiRepoMeta, "planningPhase" | "planningSession" | "repos" | "devLeadSession" | "assistantOrigin">,
  state: AssistantProjectState,
  currentScopeDigest?: string,
): AcceptanceReadinessResult {
  const effectiveScopeDigest = currentScopeDigest ?? state.owner.devAuthorization.scopeDigest;
  if (resolveWorkspacePlanningPhase(meta) !== "ready") {
    return { ok: false, reason: "工作区尚未进入 ready 阶段，不能标记验收通过", missingRepos: [], staleRepos: [] };
  }
  if (state.pendingDecisions.some((d) => d.status === "open")) {
    return { ok: false, reason: "存在未决待决策事项，不能标记验收通过", missingRepos: [], staleRepos: [] };
  }
  if (state.blockers.some((b) => b.status === "open")) {
    return { ok: false, reason: "存在未解除阻塞项，不能标记验收通过", missingRepos: [], staleRepos: [] };
  }
  if (
    state.owner.devAuthorization.status !== "authorized" ||
    (effectiveScopeDigest &&
      state.owner.devAuthorization.verifiedScopeDigest &&
      state.owner.devAuthorization.verifiedScopeDigest !== effectiveScopeDigest)
  ) {
    return { ok: false, reason: "当前仓与分支范围缺少有效开发授权，须重新授权并逐仓验收", missingRepos: [], staleRepos: [] };
  }

  // 检查所有元数据中的需写仓都已同步到 state.members 且无漏仓
  const memberByRepoId = new Map(state.members.map((m) => [m.repoId, m]));
  const writableRepos = meta.repos.filter((r) => r.role !== "reference");
  if (writableRepos.length === 0) {
    return { ok: false, reason: "当前工作区无已确认需写仓，无法标记验收通过", missingRepos: [], staleRepos: [] };
  }

  const missingRepos: string[] = [];
  const staleRepos: string[] = [];
  const failedRepos: string[] = [];
  const unfinishedRepos: string[] = [];

  for (const repo of meta.repos) {
    const member = memberByRepoId.get(repo.id);
    if (!member) {
      if (repo.role !== "reference") missingRepos.push(repo.alias);
      continue;
    }
    const validEvidence = member.verification.filter((ev) =>
      isEvidenceValidForMemberScope(ev, member, effectiveScopeDigest),
    );
    if (validEvidence.some((ev) => ev.status === "failed" || ev.status === "blocked")) {
      failedRepos.push(member.alias);
    }
    if (repo.role === "reference") continue;

    if (
      member.executor &&
      (member.executor.status === "failed" ||
        member.executor.status === "running" ||
        member.executor.status === "bound")
    ) {
      unfinishedRepos.push(member.alias);
    }

    const hasValidPassed = validEvidence.some(
      (ev) =>
        ev.status === "passed" &&
        // R11：需写仓的通过证据必须绑定当前可核验 HEAD，HEAD 缺失/无法核验或证据缺 SHA 一律视为过期
        Boolean(member.headSha && ev.headSha && ev.headSha === member.headSha),
    );
    if (!hasValidPassed) {
      const hadPassedButStale = member.verification.some((ev) => ev.status === "passed");
      if (hadPassedButStale) staleRepos.push(member.alias);
      else missingRepos.push(member.alias);
    }
  }

  if (failedRepos.length > 0) {
    return {
      ok: false,
      reason: `以下子仓存在失败或阻塞验证证据，不能标记验收通过：${failedRepos.join(", ")}`,
      missingRepos,
      staleRepos,
    };
  }
  if (unfinishedRepos.length > 0) {
    return {
      ok: false,
      reason: `以下需写仓执行者尚未完成或处于失败状态，不能标记验收通过：${unfinishedRepos.join(", ")}`,
      missingRepos,
      staleRepos,
    };
  }
  if (missingRepos.length > 0 || staleRepos.length > 0) {
    const parts: string[] = [];
    if (missingRepos.length > 0) parts.push(`缺少通过验收证据的需写仓：${missingRepos.join(", ")}`);
    if (staleRepos.length > 0) parts.push(`验收证据已过期或 HEAD 无法核验的需写仓：${staleRepos.join(", ")}`);
    return {
      ok: false,
      reason: `所有需写仓必须逐仓提交真实同范围通过证据后才准 verified（${parts.join("；")}）`,
      missingRepos,
      staleRepos,
    };
  }

  return { ok: true, missingRepos: [], staleRepos: [] };
}

export function computeDerivedProjectStage(
  meta: Pick<MultiRepoMeta, "planningPhase" | "planningSession" | "repos" | "devLeadSession" | "assistantOrigin">,
  state: AssistantProjectState,
): AssistantProjectStage {
  const planningPhase = resolveWorkspacePlanningPhase(meta);
  if (planningPhase === "planning") {
    if (meta.planningSession?.status === "failed") {
      return "failed";
    }
    return "planning";
  }
  if (planningPhase === "proposal_ready") return "awaiting_repo_confirmation";
  if (planningPhase === "provisioning") return "provisioning";
  if (planningPhase === "failed") return "failed";

  // 已进入 ready 阶段：先检待决策、阻塞、授权与执行者失败/进行中，绝不让过期 verified 掩盖阻塞或扩仓
  if (state.pendingDecisions.some((d) => d.status === "open")) {
    return "awaiting_decision";
  }
  if (state.blockers.some((b) => b.status === "open")) {
    return "blocked";
  }
  if (state.owner.devAuthorization.status !== "authorized") {
    return "repos_ready_awaiting_dev_auth";
  }

  const executors = state.members.map((m) => m.executor).filter(Boolean);
  if (executors.some((e) => e!.status === "failed")) {
    return "blocked";
  }
  if (executors.some((e) => e!.status === "running" || e!.status === "bound")) {
    return "in_progress";
  }
  if (state.acceptanceStatus === "verified" && evaluateAcceptanceReadiness(meta, state).ok) {
    return "verified";
  }
  if (executors.length > 0 && executors.every((e) => e!.status === "completed")) {
    // 明确不把执行结束判成验收通过！
    return "execution_finished_unverified";
  }
  if (state.owner.mode === "project_led" && meta.devLeadSession?.status === "active") {
    return "in_progress";
  }
  return "in_progress";
}

export function computeDevAuthorizationScopeDigest(
  workspaceId: string,
  meta: Pick<MultiRepoMeta, "assistantOrigin" | "repos">,
): string {
  const origin = meta.assistantOrigin;
  if (!origin) {
    throw new Error("[ASSISTANT_ORIGIN_MISSING] 缺少个人助理来源元数据，无法计算授权范围指纹");
  }
  const ledMode = resolveAssistantLedMode(meta);
  const canonicalRepos = [...meta.repos]
    .map((repo) => ({
      id: repo.id,
      alias: repo.alias,
      projectId: repo.projectId,
      baseBranch: repo.baseBranch,
      branch: repo.branch,
      role: repo.role ?? "primary",
    }))
    .sort((a, b) => (a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : a.id.localeCompare(b.id)));
  const canonical = JSON.stringify({
    version: 1,
    workspaceId,
    sourceKind: origin.sourceKind,
    hostId: origin.hostId,
    assistantSessionId: origin.assistantSessionId,
    taskKey: origin.taskKey,
    ledMode,
    repos: canonicalRepos,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

export function buildDevAuthorizationDirective(params: {
  readonly taskKey: string;
  readonly workspaceId: string;
  readonly scopeDigest: string;
}): string {
  return `APPROVE DEV ${params.taskKey} ${params.workspaceId} ${params.scopeDigest.slice(0, 12)}`;
}

function normalizeDirectiveReply(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

export interface SyncProjectStateOptions {
  readonly workspaceId?: string;
  readonly nowFn?: () => Date;
  readonly refreshStandards?: boolean;
  readonly projectsMemoryRootDir?: string;
}

/**
 * 将 `meta.repos` 与最新 Git HEAD / 逐仓规范同步进权威 `projectState`（保留既有执行者、依赖、阻塞、待决策、分仓验证与开发授权）。
 * 新增或移除子仓时自动刷新成员与规范索引；绝不把 `ready` 或执行结束判成验收通过。
 */
export async function syncProjectStateWithRepos(
  meta: MultiRepoMeta,
  options: SyncProjectStateOptions = {},
): Promise<AssistantProjectState | undefined> {
  const ledMode = resolveAssistantLedMode(meta);
  if (ledMode !== "assistant_led" && ledMode !== "project_led") {
    return meta.projectState;
  }
  const origin = meta.assistantOrigin!;
  const nowFn = options.nowFn ?? (() => new Date());
  const nowIso = nowFn().toISOString();
  const baseState =
    meta.projectState ??
    buildInitialAssistantProjectState({
      origin,
      ledMode,
      releaseOrder: meta.releaseOrder,
      nowIso,
    });

  const dependencies =
    baseState.dependencies.length > 0
      ? baseState.dependencies
      : meta.releaseOrder
        ? [...meta.releaseOrder]
        : [];

  const prevByRepoId = new Map(baseState.members.map((m) => [m.repoId, m]));
  const prevByAlias = new Map(baseState.members.map((m) => [m.alias, m]));
  const refreshStandards = options.refreshStandards !== false;

  const members: AssistantProjectMemberState[] = [];
  for (const repo of meta.repos) {
    const prev = prevByRepoId.get(repo.id) ?? prevByAlias.get(repo.alias);
    const headSha = await readHeadShaSafe(repo.worktreePath);
    let standards = prev?.standards;
    if (refreshStandards || !standards) {
      const loaded = await loadRepoStandardsForMember(repo, {
        previous: prev?.standards,
        includeExcerpts: false,
        nowFn,
        projectsMemoryRootDir: options.projectsMemoryRootDir,
      });
      standards = loaded.snapshot;
    }

    // 若规范不可核验或已发生变更，同步将原执行者 standardsVerified 降为 false，强制重新核对
    const executor = prev?.executor
      ? {
          ...prev.executor,
          standardsVerified:
            hasVerifiableRepoStandards(standards) &&
            prev.executor.standardsDigest === standards!.digest &&
            prev.executor.standardsVerified,
        }
      : undefined;

    members.push({
      repoId: repo.id,
      alias: repo.alias,
      projectId: repo.projectId,
      repoRoot: repo.repoRoot,
      worktreePath: repo.worktreePath,
      baseBranch: repo.baseBranch,
      branch: repo.branch,
      // R11：实时读取 HEAD 失败时必须清掉旧 headSha，避免用旧快照继续通过验收核验
      ...(headSha ? { headSha } : {}),
      ...(repo.role ? { role: repo.role } : {}),
      dependsOn: prev?.dependsOn?.length ? prev.dependsOn : deriveMemberDependsOn(repo.alias, dependencies),
      ...(executor ? { executor } : {}),
      verification: prev?.verification ?? [],
      ...(standards ? { standards } : {}),
      updatedAt: nowIso,
    });
  }

  const ownerAgentId =
    ledMode === "assistant_led"
      ? origin.assistantSessionId
      : meta.devLeadSession?.agentId ?? baseState.owner.ownerAgentId;

  // 若已知 workspaceId 且进入 ready 态，维护唯一绑定本需求/工作区/仓与分支范围版本的任务专属确认指令；
  // 确认后如仓库或分支范围发生变化，自动失效旧授权回到 pending，严防确认后扩大范围。
  const effectiveWorkspaceId =
    options.workspaceId ??
    meta.assistantEvents?.events[meta.assistantEvents.events.length - 1]?.workspaceId;
  let nextDevAuth = baseState.owner.devAuthorization;
  if (effectiveWorkspaceId && resolveWorkspacePlanningPhase(meta) === "ready") {
    const scopeDigest = computeDevAuthorizationScopeDigest(effectiveWorkspaceId, meta);
    const requiredDirective = buildDevAuthorizationDirective({
      taskKey: origin.taskKey,
      workspaceId: effectiveWorkspaceId,
      scopeDigest,
    });
    if (nextDevAuth.status === "authorized") {
      if (nextDevAuth.verifiedScopeDigest !== scopeDigest) {
        nextDevAuth = {
          status: "pending",
          scopeDigest,
          requiredDirective,
          challengeIssuedAt: nowIso,
          invalidatedReason: "仓库或分支范围已变更，原开发授权已失效，须按最新范围重新确认",
        };
      } else {
        nextDevAuth = {
          ...nextDevAuth,
          scopeDigest,
          requiredDirective,
        };
      }
    } else if (nextDevAuth.scopeDigest !== scopeDigest || nextDevAuth.requiredDirective !== requiredDirective) {
      nextDevAuth = {
        status: "pending",
        scopeDigest,
        requiredDirective,
        challengeIssuedAt: nowIso,
        ...(nextDevAuth.invalidatedReason ? { invalidatedReason: nextDevAuth.invalidatedReason } : {}),
      };
    }
  }

  let draft: AssistantProjectState = {
    ...baseState,
    revision: baseState.revision + 1,
    owner: {
      ...baseState.owner,
      mode: ledMode,
      ownerKind: ledMode === "assistant_led" ? "hermes-assistant" : "project-lead",
      ...(ownerAgentId ? { ownerAgentId } : {}),
      assistantCanDispatch: ledMode === "assistant_led",
      devAuthorization: nextDevAuth,
    },
    dependencies,
    members,
    updatedAt: nowIso,
  };

  // F1：扩仓、HEAD/分支/规范变化、授权失效或出现新阻塞后，已存在的 verified 验收状态必须自动失效
  if (draft.acceptanceStatus === "verified") {
    const readiness = evaluateAcceptanceReadiness(meta, draft, nextDevAuth.scopeDigest);
    if (!readiness.ok) {
      draft = {
        ...draft,
        acceptanceStatus: "unverified",
      };
    }
  }

  return AssistantProjectStateSchema.parse({
    ...draft,
    stage: computeDerivedProjectStage(meta, draft),
  });
}

export interface VerifiedUserAuthorizationResult {
  readonly messageId: string;
  readonly verificationSource: "host_timeline_user_message";
  readonly verifiedDirective: string;
  readonly verifiedScopeDigest: string;
  readonly messageTimestamp: string;
}

export interface VerifyUserDevAuthorizationParams {
  readonly assistantSessionId: string;
  readonly userMessageId: string;
  readonly expectedDirective: string;
  readonly expectedScopeDigest: string;
  readonly notBeforeIso: string;
}

function extractTimelineEntries(page: unknown): ReadonlyArray<Record<string, unknown>> {
  if (!page || typeof page !== "object") return [];
  const rec = page as Record<string, unknown>;
  const raw = Array.isArray(rec.entries) ? rec.entries : [];
  return raw.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)));
}

/**
 * 提取锁定版本 Paseo SDK `AgentTimelineEntryPayload` 内层 `item`（外层为 `{ provider, timestamp, seqStart, seqEnd, item }`）。
 * 严禁将缺失 `item` 嵌套结构的扁平假对象当作真实宿主时间线条目放行。
 */
function extractSdkTimelineItem(entry: Record<string, unknown>): Record<string, unknown> | undefined {
  const item = entry.item;
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return undefined;
  }
  return item as Record<string, unknown>;
}

function matchesTimelineMessageId(entry: Record<string, unknown>, targetId: string): boolean {
  const item = extractSdkTimelineItem(entry);
  if (!item) return false;
  const type = typeof item.type === "string" ? item.type.trim().toLowerCase() : "";
  if (type === "user_message") {
    return item.messageId === targetId || item.clientMessageId === targetId;
  }
  if (type === "assistant_message") {
    return item.messageId === targetId;
  }
  if (type === "plugin") {
    return item.id === targetId;
  }
  if (type === "tool_call") {
    return item.callId === targetId || item.id === targetId;
  }
  return false;
}

function isRealTimelineUserMessage(entry: Record<string, unknown>): boolean {
  const item = extractSdkTimelineItem(entry);
  if (!item) return false;
  const type = typeof item.type === "string" ? item.type.trim().toLowerCase() : "";
  return type === "user_message";
}

function extractTimelineEntryTimestamp(entry: Record<string, unknown>): string | undefined {
  // 真实 SDK `AgentTimelineEntryPayload` 的时间戳位于外层 envelope `entry.timestamp`
  const val = entry.timestamp;
  if (typeof val === "string" && val.trim().length > 0 && Number.isFinite(Date.parse(val))) {
    return val.trim();
  }
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return new Date(val).toISOString();
  }
  return undefined;
}

function extractTimelineEntryText(entry: Record<string, unknown>): string | undefined {
  const item = extractSdkTimelineItem(entry);
  if (!item) return undefined;
  if (typeof item.text === "string") return item.text;
  return undefined;
}

/**
 * 严格核验真实 SDK 时间线 envelope 中的本插件事件回执身份，防止扁平假结构或其他插件同 ID 误认。
 */
function isMatchingAssistantEventTimelineEntry(
  entry: Record<string, unknown>,
  event: AssistantProjectEvent,
): boolean {
  const item = extractSdkTimelineItem(entry);
  if (!item) return false;
  if (item.type !== "plugin") return false;
  if (item.id !== event.eventId) return false;
  if (item.pluginId !== ASSISTANT_EVENT_PLUGIN_ID) return false;
  if (item.kind !== ASSISTANT_EVENT_TIMELINE_KIND && item.kind !== LEGACY_ASSISTANT_EVENT_TIMELINE_KIND) return false;
  if (item.version !== ASSISTANT_EVENT_TIMELINE_VERSION) return false;
  const data = item.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const dataRec = data as Record<string, unknown>;
  return (
    dataRec.eventId === event.eventId &&
    dataRec.workspaceId === event.workspaceId &&
    dataRec.seq === event.seq &&
    dataRec.kind === event.kind
  );
}

const TIMELINE_RECONCILE_PAGE_LIMIT = 30;
const MAX_TIMELINE_RECONCILE_PAGES = 20;
const MAX_UNPERSISTED_DELIVERY_CACHE = 500;

type TimelineEventSearchResult =
  | { readonly state: "found" }
  | { readonly state: "not_found" }
  | { readonly state: "indeterminate"; readonly failureCode: string; readonly failureReason: string };

function readValidTimelineCursor(raw: unknown): { readonly epoch: string; readonly seq: number } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.epoch !== "string" || rec.epoch.trim().length === 0) return null;
  if (typeof rec.seq !== "number" || !Number.isInteger(rec.seq) || rec.seq < 0) return null;
  return { epoch: rec.epoch, seq: rec.seq };
}

/**
 * 逐页向历史翻页核验事件是否已落入来源助理时间线（R05）：
 * 仅当明确走到 `hasOlder !== true` 且无缺口/过期游标/报错时才判定 `not_found`；
 * 缺游标、游标不推进、超页上限、gap、staleCursor 或拉取异常一律返回 `indeterminate`，禁止盲重发。
 */
async function searchAssistantEventInTimeline(
  timeline: NonNullable<ReturnType<NonNullable<NonNullable<AssistantHostApiLike["agents"]>["ref"]>>>["timeline"],
  event: AssistantProjectEvent,
): Promise<TimelineEventSearchResult> {
  if (typeof timeline?.refetch !== "function") {
    return {
      state: "indeterminate",
      failureCode: "TIMELINE_REFETCH_UNAVAILABLE",
      failureReason: "回执未知且宿主未暴露 timeline.refetch，保守保持 delivery_unknown 不盲重发",
    };
  }
  const seenCursors = new Set<string>();
  let cursor: { readonly epoch: string; readonly seq: number } | undefined;
  for (let pageIdx = 0; pageIdx < MAX_TIMELINE_RECONCILE_PAGES; pageIdx += 1) {
    let rawPage: unknown;
    try {
      rawPage = await timeline.refetch(
        pageIdx === 0
          ? { direction: "tail", limit: TIMELINE_RECONCILE_PAGE_LIMIT }
          : { direction: "before", cursor, limit: TIMELINE_RECONCILE_PAGE_LIMIT },
      );
    } catch (err) {
      return {
        state: "indeterminate",
        failureCode: "RECONCILE_FAILED",
        failureReason: sanitizeSecrets(err instanceof Error ? err.message : String(err)).slice(0, 380),
      };
    }
    if (!rawPage || typeof rawPage !== "object" || Array.isArray(rawPage)) {
      return {
        state: "indeterminate",
        failureCode: "RECONCILE_INVALID_PAGE",
        failureReason: "时间线分页响应无效，保守保持 delivery_unknown 不盲重发",
      };
    }
    const page = rawPage as Record<string, unknown>;
    if (typeof page.error === "string" && page.error.trim().length > 0) {
      return {
        state: "indeterminate",
        failureCode: "RECONCILE_FAILED",
        failureReason: sanitizeSecrets(page.error).slice(0, 380),
      };
    }
    if (page.gap === true) {
      return {
        state: "indeterminate",
        failureCode: "TIMELINE_GAP",
        failureReason: "时间线分页返回 gap 缺口标记，无法确认事件未落盘，保守保持 delivery_unknown 不盲重发",
      };
    }
    if (page.staleCursor === true) {
      return {
        state: "indeterminate",
        failureCode: "TIMELINE_STALE_CURSOR",
        failureReason: "时间线游标已过期，无法确认事件未落盘，保守保持 delivery_unknown 不盲重发",
      };
    }
    const entries = extractTimelineEntries(page);
    if (entries.some((entry) => isMatchingAssistantEventTimelineEntry(entry, event))) {
      return { state: "found" };
    }
    if (page.hasOlder !== true) {
      return { state: "not_found" };
    }
    if (pageIdx > 0 && entries.length === 0) {
      return {
        state: "indeterminate",
        failureCode: "TIMELINE_PAGINATION_EMPTY",
        failureReason: "时间线仍声明 hasOlder=true 但当前页为空，保守保持 delivery_unknown 不盲重发",
      };
    }
    if (pageIdx + 1 >= MAX_TIMELINE_RECONCILE_PAGES) {
      return {
        state: "indeterminate",
        failureCode: "TIMELINE_PAGINATION_LIMIT",
        failureReason: `已逐页核查 ${pageIdx + 1} 页仍存在更早记录（hasOlder=true），保守保持 delivery_unknown 不盲重发`,
      };
    }
    const nextCursor = readValidTimelineCursor(page.startCursor);
    if (!nextCursor) {
      return {
        state: "indeterminate",
        failureCode: "TIMELINE_CURSOR_MISSING",
        failureReason: "时间线声明 hasOlder=true 但缺少有效 startCursor，无法继续翻页，保守保持 delivery_unknown 不盲重发",
      };
    }
    const cursorKey = `${nextCursor.epoch}:${nextCursor.seq}`;
    if (seenCursors.has(cursorKey)) {
      return {
        state: "indeterminate",
        failureCode: "TIMELINE_CURSOR_STALLED",
        failureReason: "时间线翻页游标未推进，无法确认事件未落盘，保守保持 delivery_unknown 不盲重发",
      };
    }
    seenCursors.add(cursorKey);
    cursor = nextCursor;
  }
  return {
    state: "indeterminate",
    failureCode: "TIMELINE_PAGINATION_LIMIT",
    failureReason: "时间线翻页超出上限，保守保持 delivery_unknown 不盲重发",
  };
}

/**
 * 服务端独立核验真实用户开发授权（Fail-Closed，绝不凭入参/会话存在或模糊关键词放行，缺时间/缺正文绝不跳过）：
 * 1. 宿主必须支持 `paseo.agents.ref(assistantSessionId).timeline.refetch()`，不支持则清晰报阻塞；
 * 2. 必须找到 `id === userMessageId` 且类型为真实用户消息（拒绝 `plugin`/`assistant_message`/`tool` 伪造）；
 * 3. 消息正文必填且非空（缺正文立即拒收）；
 * 4. 消息时间戳必填且可解析，且不得早于 `notBeforeIso`（挑战签发 / `workspace_ready` 时间；缺时间或过早立即拒收）；
 * 5. 用户完整答复（去首尾并折叠空白）必须精确等于唯一绑定本需求/工作区/仓与分支范围版本的任务专属确认指令
 *    `APPROVE DEV <taskKey> <workspaceId> <scopeShortCode>`：普通询问、明确拒绝、选仓确认、其他项目授权或旧范围指令一律拒收。
 */
export async function verifyUserDevAuthorizationFromTimeline(
  paseo: AssistantHostApiLike,
  params: VerifyUserDevAuthorizationParams,
): Promise<VerifiedUserAuthorizationResult> {
  const cleanMsgId = params.userMessageId.trim();
  if (!cleanMsgId) {
    throw new Error(
      "[USER_AUTHORIZATION_UNVERIFIED] 缺少真实用户授权消息 ID（userMessageId），严禁仅凭入参或会话存在授予开发权限",
    );
  }
  const notBeforeMs = Date.parse(params.notBeforeIso);
  if (!Number.isFinite(notBeforeMs)) {
    throw new Error(
      "[USER_AUTHORIZATION_UNVERIFIED] 缺少有效的就绪/挑战签发时间基线，无法安全核验用户授权时效",
    );
  }

  const timeline = paseo.agents?.ref?.(params.assistantSessionId)?.timeline;
  if (typeof timeline?.refetch !== "function") {
    throw new Error(
      "[USER_AUTHORIZATION_BLOCKED_HOST_UNSUPPORTED] 当前宿主不支持 agents.ref().timeline.refetch()，无法独立核验用户对本需求与当前仓库范围的明确开发确认，已阻断并保持 pending（禁止降级放行）",
    );
  }

  let page: unknown;
  try {
    page = await timeline.refetch({ direction: "tail", limit: 50 });
  } catch (err) {
    throw new Error(
      `[USER_AUTHORIZATION_UNVERIFIED] 读取来源助理时间线失败，无法核验用户开发授权：${sanitizeSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200)}`,
    );
  }

  const entries = extractTimelineEntries(page);
  const matched = entries.find((entry) => matchesTimelineMessageId(entry, cleanMsgId));
  if (!matched) {
    throw new Error(
      `[USER_AUTHORIZATION_UNVERIFIED] 未在来源助理时间线找到指定用户授权消息 (${sanitizeSecrets(cleanMsgId)})，拒绝仅凭入参放行`,
    );
  }

  if (!isRealTimelineUserMessage(matched)) {
    throw new Error(
      `[USER_AUTHORIZATION_FORGED] 指定时间线条目 (${sanitizeSecrets(cleanMsgId)}) 类型非真实用户消息，禁止由插件或助理消息伪造开发授权`,
    );
  }

  const rawText = extractTimelineEntryText(matched);
  if (rawText === undefined || rawText.trim().length === 0) {
    throw new Error(
      `[USER_AUTHORIZATION_MISSING_TEXT] 指定用户消息 (${sanitizeSecrets(cleanMsgId)}) 缺少有效正文，禁止跳过正文校验放行开发授权`,
    );
  }

  const msgTs = extractTimelineEntryTimestamp(matched);
  if (!msgTs) {
    throw new Error(
      `[USER_AUTHORIZATION_MISSING_TIMESTAMP] 指定用户消息 (${sanitizeSecrets(cleanMsgId)}) 缺少有效时间戳，禁止跳过时效校验放行开发授权`,
    );
  }
  const msgMs = Date.parse(msgTs);
  if (!Number.isFinite(msgMs) || msgMs < notBeforeMs) {
    throw new Error(
      `[USER_AUTHORIZATION_STALE] 用户消息 (${sanitizeSecrets(cleanMsgId)}) 早于当前范围确认挑战时间，不能拿旧规划请求或选仓消息冒充明确开发授权`,
    );
  }

  const normalizedReply = normalizeDirectiveReply(rawText);
  const normalizedExpected = normalizeDirectiveReply(params.expectedDirective);
  if (normalizedReply !== normalizedExpected) {
    throw new Error(
      `[USER_AUTHORIZATION_DIRECTIVE_MISMATCH] 用户消息 (${sanitizeSecrets(cleanMsgId)}) 与本需求当前仓与分支范围版本的专属确认指令不精确匹配（拒绝普通询问、拒绝、选仓确认或其他项目/旧范围授权）；请回复精确指令：${normalizedExpected}`,
    );
  }

  return {
    messageId: cleanMsgId,
    verificationSource: "host_timeline_user_message",
    verifiedDirective: normalizedExpected,
    verifiedScopeDigest: params.expectedScopeDigest,
    messageTimestamp: msgTs,
  };
}

export function buildAssistantEventSummary(outbox?: AssistantEventOutbox | null): AssistantEventSummary {
  const safe = outbox ?? { version: 1 as const, lastSeq: 0, ackSeq: 0, events: [], dedupIndex: {} };
  let unackedCount = 0;
  let timelineVisibleCount = 0;
  let assistantConsumedCount = 0;
  let unknownDeliveryCount = 0;
  let targetInvalidCount = 0;
  for (const evt of safe.events) {
    const consumed = evt.delivery.assistantConsumed === true || evt.seq <= safe.ackSeq;
    if (!consumed) unackedCount += 1;
    if (consumed) assistantConsumedCount += 1;
    if (evt.delivery.timelineVisibleVerified === true) timelineVisibleCount += 1;
    if (evt.delivery.status === "delivery_unknown" || evt.delivery.receiptUnknown === true) unknownDeliveryCount += 1;
    if (evt.delivery.status === "target_invalid") targetInvalidCount += 1;
  }
  return {
    lastSeq: safe.lastSeq,
    ackSeq: safe.ackSeq,
    unackedCount,
    timelineVisibleCount,
    assistantConsumedCount,
    unknownDeliveryCount,
    targetInvalidCount,
  };
}

/**
 * 进程内个人助理关键事件广播中心（按 `(sourceKind, hostId, assistantSessionId)` 严格隔离，支持多项目并发互不串流）。
 */
export interface PersistedMissingEventsResult {
  readonly events: readonly AssistantProjectEvent[];
  /** 若持久化 outbox 因保留窗口裁切掉更早序号，返回当前最早保留序号以防永久卡死。 */
  readonly trimmedBeforeSeq?: number;
}

export interface AssistantEventSubscriber {
  readonly sourceKind: "hermes-assistant";
  readonly hostId: string;
  readonly assistantSessionId: string;
  readonly taskKey?: string;
  readonly workspaceId?: string;
  /** 可选：用于按工作区初始化连续序号水位（缺省绑定单一或全部订阅工作区），发现首条跳号即缓冲等待补齐。 */
  readonly initialSinceSeq?: number;
  /**
   * 可选：当某工作区检测到连续序号缺口时，从已核验的持久化 outbox 只读补拉缺失事件（R06）。
   * 仅返回已核验归属的同工作区同来源事件，严禁在内部重入 publish/seedSubscriberSeq 或获取写锁。
   */
  readonly loadPersistedMissingEvents?: (params: {
    readonly workspaceId: string;
    readonly afterSeq: number;
    readonly upToSeq: number;
  }) => Promise<readonly AssistantProjectEvent[] | PersistedMissingEventsResult | null | undefined>;
  readonly push: (event: AssistantProjectEvent) => Promise<void> | void;
}

interface SubscriberWorkspaceSequenceState {
  lastSeq?: number;
  readonly pending: Map<number, AssistantProjectEvent>;
  chain: Promise<void>;
}

export class AssistantEventHub {
  private readonly subscribers = new Set<AssistantEventSubscriber>();
  private readonly sequenceState = new Map<AssistantEventSubscriber, Map<string, SubscriberWorkspaceSequenceState>>();

  subscribe(sub: AssistantEventSubscriber): () => void {
    this.subscribers.add(sub);
    return () => {
      this.subscribers.delete(sub);
      this.sequenceState.delete(sub);
    };
  }

  private getWorkspaceState(sub: AssistantEventSubscriber, workspaceId: string): SubscriberWorkspaceSequenceState {
    let byWs = this.sequenceState.get(sub);
    if (!byWs) {
      byWs = new Map();
      this.sequenceState.set(sub, byWs);
    }
    let state = byWs.get(workspaceId);
    if (!state) {
      state = {
        ...(typeof sub.initialSinceSeq === "number" && (!sub.workspaceId || sub.workspaceId === workspaceId)
          ? { lastSeq: sub.initialSinceSeq }
          : {}),
        pending: new Map(),
        chain: Promise.resolve(),
      };
      byWs.set(workspaceId, state);
    }
    return state;
  }

  private async flushPendingLocked(
    sub: AssistantEventSubscriber,
    wsState: SubscriberWorkspaceSequenceState,
    startSeq: number,
  ): Promise<void> {
    let currentSeq = startSeq;
    while (this.subscribers.has(sub)) {
      const nextSeq: number = currentSeq + 1;
      const buffered = wsState.pending.get(nextSeq);
      if (!buffered) break;
      wsState.pending.delete(nextSeq);
      try {
        await sub.push(buffered);
        currentSeq = nextSeq;
        wsState.lastSeq = currentSeq;
      } catch {
        wsState.pending.set(nextSeq, buffered);
        break;
      }
    }
  }

  /**
   * 在当前工作区串行链内只读补齐已持久化但漏发的缺口事件，再按连续序号冲刷缓冲（R06）。
   * 不重入 publish/seedSubscriberSeq、不持写锁，并按订阅来源/工作区/taskKey 二次过滤防串流。
   */
  private async recoverGapAndFlushLocked(
    sub: AssistantEventSubscriber,
    workspaceId: string,
    wsState: SubscriberWorkspaceSequenceState,
  ): Promise<void> {
    if (
      !this.subscribers.has(sub) ||
      typeof sub.loadPersistedMissingEvents !== "function" ||
      wsState.lastSeq === undefined ||
      wsState.pending.size === 0
    ) {
      return;
    }
    let minPendingSeq = Number.POSITIVE_INFINITY;
    let maxPendingSeq = -1;
    for (const seq of wsState.pending.keys()) {
      if (seq < minPendingSeq) minPendingSeq = seq;
      if (seq > maxPendingSeq) maxPendingSeq = seq;
    }
    if (minPendingSeq <= wsState.lastSeq + 1) {
      await this.flushPendingLocked(sub, wsState, wsState.lastSeq);
      return;
    }
    const afterSeq = wsState.lastSeq;
    const upToSeq = maxPendingSeq - 1;
    let loaded: readonly AssistantProjectEvent[] | PersistedMissingEventsResult | null | undefined;
    try {
      loaded = await sub.loadPersistedMissingEvents({ workspaceId, afterSeq, upToSeq });
    } catch {
      // 补齐读取失败时保守保持原水位与缓冲，待后续事件再次触发自愈
      return;
    }
    if (!this.subscribers.has(sub) || !loaded) return;
    const events = "events" in loaded ? loaded.events : loaded;
    const trimmedBeforeSeq = "events" in loaded ? loaded.trimmedBeforeSeq : undefined;
    if (
      typeof trimmedBeforeSeq === "number" &&
      Number.isInteger(trimmedBeforeSeq) &&
      trimmedBeforeSeq > wsState.lastSeq + 1
    ) {
      wsState.lastSeq = trimmedBeforeSeq - 1;
      for (const pendingSeq of Array.from(wsState.pending.keys())) {
        if (pendingSeq <= wsState.lastSeq) wsState.pending.delete(pendingSeq);
      }
    }
    if (Array.isArray(events)) {
      for (const item of events) {
        if (
          item.workspaceId !== workspaceId ||
          item.hostId !== sub.hostId ||
          item.assistantSessionId !== sub.assistantSessionId
        ) {
          continue;
        }
        if (sub.workspaceId && item.workspaceId !== sub.workspaceId) continue;
        if (sub.taskKey && item.taskKey !== sub.taskKey) continue;
        if (item.seq <= wsState.lastSeq || item.seq > upToSeq) continue;
        if (!wsState.pending.has(item.seq)) {
          wsState.pending.set(item.seq, item);
        }
      }
    }
    await this.flushPendingLocked(sub, wsState, wsState.lastSeq);
  }

  /**
   * 回放完成后按工作区单调前推连续水位（只进不退），清理已覆盖缓冲并冲刷后续连续实时事件（R06）。
   */
  async seedSubscriberSeq(sub: AssistantEventSubscriber, workspaceId: string, seq: number): Promise<void> {
    if (!this.subscribers.has(sub)) return;
    const wsState = this.getWorkspaceState(sub, workspaceId);
    const run = wsState.chain
      .catch(() => {})
      .then(async () => {
        if (!this.subscribers.has(sub)) return;
        if (wsState.lastSeq === undefined || seq > wsState.lastSeq) {
          wsState.lastSeq = seq;
          for (const pendingSeq of Array.from(wsState.pending.keys())) {
            if (pendingSeq <= seq) wsState.pending.delete(pendingSeq);
          }
        }
        if (wsState.lastSeq !== undefined) {
          await this.flushPendingLocked(sub, wsState, wsState.lastSeq);
          if (wsState.pending.size > 0) {
            await this.recoverGapAndFlushLocked(sub, workspaceId, wsState);
          }
        }
      });
    wsState.chain = run;
    await run;
  }

  async publish(event: AssistantProjectEvent): Promise<number> {
    let pushed = 0;
    for (const sub of Array.from(this.subscribers)) {
      if (sub.hostId !== event.hostId || sub.assistantSessionId !== event.assistantSessionId) {
        continue;
      }
      if (sub.workspaceId && sub.workspaceId !== event.workspaceId) continue;
      if (sub.taskKey && sub.taskKey !== event.taskKey) continue;
      const wsState = this.getWorkspaceState(sub, event.workspaceId);
      let deliveredForSub = 0;
      const run = wsState.chain
        .catch(() => {})
        .then(async () => {
          if (!this.subscribers.has(sub)) return;
          // 按单工作区严格保序：已推过跳过，出现序号缺口先暂存并尝试从已核验持久记录只读补齐，绝不越过未收事件推进水位（R06）
          if (wsState.lastSeq !== undefined && event.seq <= wsState.lastSeq) {
            return;
          }
          if (wsState.lastSeq !== undefined && event.seq > wsState.lastSeq + 1) {
            if (!wsState.pending.has(event.seq) && wsState.pending.size < MAX_OUTBOX_EVENTS) {
              wsState.pending.set(event.seq, event);
            }
            await this.recoverGapAndFlushLocked(sub, event.workspaceId, wsState);
            if (wsState.lastSeq !== undefined && event.seq <= wsState.lastSeq) {
              deliveredForSub = 1;
            }
            return;
          }
          let currentSeq = event.seq;
          try {
            await sub.push(event);
            wsState.lastSeq = currentSeq;
            deliveredForSub = 1;
          } catch {
            // 单个订阅断开或抛错时不推进水位，也不影响其他订阅者与权威落盘
            return;
          }
          // 缺口补齐后按连续序号冲刷暂存队列；若仍有后续缺口继续尝试只读自愈
          await this.flushPendingLocked(sub, wsState, currentSeq);
          if (wsState.pending.size > 0) {
            await this.recoverGapAndFlushLocked(sub, event.workspaceId, wsState);
          }
        });
      wsState.chain = run;
      await run;
      pushed += deliveredForSub;
    }
    return pushed;
  }

  subscriberCount(): number {
    return this.subscribers.size;
  }

  disposeAll(): void {
    this.subscribers.clear();
    this.sequenceState.clear();
  }
}

export const defaultAssistantEventHub = new AssistantEventHub();

export interface RecordAssistantEventInput {
  readonly dedupKey: string;
  readonly kind: AssistantEventKind;
  readonly workspaceId: string;
  readonly summary: string;
  readonly requiresUserConfirmation?: boolean;
  readonly devAuthorizationRequired?: boolean;
  readonly payload?: Record<string, unknown>;
}

/**
 * 在内存里按确定性 `dedupKey` 幂等追加事件到 Outbox（调用方在工作区锁内持久化，确保重启不丢且不重复）。
 */
export function appendEventToOutbox(
  meta: MultiRepoMeta,
  input: RecordAssistantEventInput,
  nowIso: string,
): { readonly outbox: AssistantEventOutbox; readonly event: AssistantProjectEvent; readonly duplicate: boolean } {
  const origin = meta.assistantOrigin;
  if (!origin) {
    throw new Error("[ASSISTANT_EVENT_NO_ORIGIN] 非个人助理来源工作区无法记录助理回传事件");
  }
  const prev = meta.assistantEvents ?? AssistantEventOutboxSchema.parse({});
  const cleanDedupKey = sanitizeSecrets(input.dedupKey).trim().slice(0, 200);
  const existingSeq = prev.dedupIndex[cleanDedupKey];
  if (typeof existingSeq === "number") {
    const existingEvent = prev.events.find((e) => e.seq === existingSeq);
    if (existingEvent) {
      return { outbox: prev, event: existingEvent, duplicate: true };
    }
  }

  const nextSeq = prev.lastSeq + 1;
  const eventId = `ast_evt_${crypto.createHash("sha256").update(`${input.workspaceId}:${cleanDedupKey}`).digest("hex").slice(0, 20)}`;
  const stage: AssistantProjectStage =
    meta.projectState?.stage ??
    (resolveWorkspacePlanningPhase(meta) === "proposal_ready"
      ? "awaiting_repo_confirmation"
      : resolveWorkspacePlanningPhase(meta) === "ready"
        ? "repos_ready_awaiting_dev_auth"
        : resolveWorkspacePlanningPhase(meta) === "failed"
          ? "failed"
          : "planning");

  const sanitizedSummary = redactSecrets(sanitizeSecrets(input.summary)).trim().slice(0, 500) || input.kind;
  const event = AssistantProjectEventSchema.parse({
    seq: nextSeq,
    eventId,
    dedupKey: cleanDedupKey,
    kind: input.kind,
    workspaceId: input.workspaceId,
    taskKey: origin.taskKey,
    hostId: origin.hostId,
    assistantSessionId: origin.assistantSessionId,
    createdAt: nowIso,
    stage,
    summary: sanitizedSummary,
    requiresUserConfirmation: Boolean(input.requiresUserConfirmation),
    devAuthorizationRequired: Boolean(input.devAuthorizationRequired),
    autoTriggerForbidden: true,
    payload: input.payload ?? {},
    delivery: {
      status: "recorded",
      attempts: 0,
      timelineAppendAccepted: false,
      timelineVisibleVerified: false,
      subscriptionPushed: false,
      assistantConsumed: false,
      receiptUnknown: false,
    },
  });

  const nextEvents = [...prev.events, event].slice(-MAX_OUTBOX_EVENTS);
  const nextDedupIndex: Record<string, number> = { ...prev.dedupIndex, [cleanDedupKey]: nextSeq };
  // 清理已滑出窗口的旧 dedupIndex 保留最近 200 条
  const dedupKeys = Object.keys(nextDedupIndex);
  if (dedupKeys.length > 200) {
    const sorted = dedupKeys.sort((a, b) => (nextDedupIndex[a] ?? 0) - (nextDedupIndex[b] ?? 0));
    for (const oldKey of sorted.slice(0, dedupKeys.length - 200)) {
      delete nextDedupIndex[oldKey];
    }
  }

  return {
    outbox: AssistantEventOutboxSchema.parse({
      version: 1,
      lastSeq: nextSeq,
      ackSeq: prev.ackSeq,
      events: nextEvents,
      dedupIndex: nextDedupIndex,
    }),
    event,
    duplicate: false,
  };
}

export interface DeliverAssistantEventOptions {
  readonly hub?: AssistantEventHub;
  readonly nowFn?: () => Date;
  readonly deliveryTimeoutMs?: number;
  /** 可选：取得单飞投递权后重新读取最新 outbox；返回 null 表示事件已移除/滑出窗口，跳过投递（R07）。 */
  readonly loadLatestEvent?: () => Promise<AssistantProjectEvent | null | undefined>;
  /** 可选：在释放同事件单飞锁前执行的原子回执持久化回调，覆盖“请求已返回但状态未落盘”的并发窗口（R07）。 */
  readonly persistReceipt?: (delivered: AssistantProjectEvent) => Promise<boolean | void>;
}

interface InFlightRawAppend {
  hasTimedOut: boolean;
  settled: boolean;
  outcome?: "accepted" | "rejected";
  acceptedDelivery?: AssistantProjectEvent["delivery"];
  rejectedDelivery?: AssistantProjectEvent["delivery"];
  persistReceipt?: (delivered: AssistantProjectEvent) => Promise<boolean | void>;
}

const inFlightEventDeliveries = new Map<string, Promise<AssistantProjectEvent>>();
const inFlightRawAppends = new Map<string, InFlightRawAppend>();
const unpersistedEventDeliveries = new Map<string, AssistantProjectEvent["delivery"]>();

function isUnknownTimelineAppendError(err: unknown, msg: string, timedOut: boolean): boolean {
  if (timedOut) return true;
  const code =
    err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
  if (/TIMEOUT|TIMEDOUT|ECONNRESET|ECONNABORTED|EPIPE|SOCKET|DISCONNECT|CLOSED|UNKNOWN/i.test(code)) {
    return true;
  }
  return /timeout|timed out|no response to|ECONNRESET|socket|closed|disconnect|unknown/i.test(msg);
}

function makeEventDeliveryKey(workspaceId: string, eventId: string): string {
  return JSON.stringify([workspaceId, eventId]);
}

function recordUnpersistedDelivery(
  key: string,
  delivery: AssistantProjectEvent["delivery"],
): AssistantProjectEvent["delivery"] {
  const prev = unpersistedEventDeliveries.get(key);
  const merged = prev ? mergeDeliveryLedgers(prev, delivery, 0) : delivery;
  // 维持有界 LRU：更新时移到末尾，超出上限移除最早条目
  if (prev) unpersistedEventDeliveries.delete(key);
  unpersistedEventDeliveries.set(key, merged);
  if (unpersistedEventDeliveries.size > MAX_UNPERSISTED_DELIVERY_CACHE) {
    const oldestKey = unpersistedEventDeliveries.keys().next().value;
    if (oldestKey !== undefined) unpersistedEventDeliveries.delete(oldestKey);
  }
  return merged;
}

/**
 * 投递单条事件到确切来源助理（R07 按 `(workspaceId, eventId)` 单飞合流，含请求返回至持久化之间的窗口）：
 * 1. 先实时推送给已通过来源核验的 `AssistantEventHub`（`defineSubscription` 订阅者）；
 * 2. 再核验目标来源助理 `assistantSessionId` 在宿主仍真实有效且未归档、无身份冲突；
 *    - 若来源失效（不存在/已归档/角色冲突），标记 `target_invalid`，**严禁改投默认主会话或其他任何会话**；
 * 3. 若当前状态（含未落盘回执缓存）是 `delivery_unknown`（上次投递超时回执未知），**逐页调用 `timeline.refetch` 按 `eventId` 对账**，
 *    仅在完整确认未落盘时才补投，存在或证据不足绝不盲重发！
 * 4. 投递采用宿主原生非侵入 `paseo.agents.ref(id).timeline.append({ type: "plugin", id: eventId, kind: ASSISTANT_EVENT_TIMELINE_KIND, version: 1, data })`：
 *    不发 DC 等外部消息、不伪造 `user_message`、不打断/不抢占正在运行的回合、不触发自动开发或递归。
 */
async function executeDeliverAssistantEventToOrigin(
  paseo: AssistantHostApiLike,
  origin: AssistantRouteOrigin,
  event: AssistantProjectEvent,
  options: DeliverAssistantEventOptions,
  deliveryKey: string,
): Promise<{ readonly event: AssistantProjectEvent; readonly skipPersist: boolean }> {
  const hub = options.hub ?? defaultAssistantEventHub;
  const nowFn = options.nowFn ?? (() => new Date());
  const timeoutMs = options.deliveryTimeoutMs ?? 5_000;
  const nowIso = nowFn().toISOString();

  // 已终态确认且已证实时间线可见的不重复投递
  if (event.delivery.status === "timeline_appended" && event.delivery.timelineVisibleVerified) {
    return { event, skipPersist: true };
  }

  // 同步捕获入口处的在途原始 append 与未落盘回执，消除任意 await 期间迟到 ACK 落盘并清理缓存造成的空窗（R05）
  let observedRawAppend = inFlightRawAppends.get(deliveryKey);
  let observedUnpersisted = unpersistedEventDeliveries.get(deliveryKey);

  const mergeObservedDelivery = (
    base: AssistantProjectEvent,
    extraDelivery?: AssistantProjectEvent["delivery"],
  ): AssistantProjectEvent => {
    const liveRaw = inFlightRawAppends.get(deliveryKey);
    if (liveRaw) observedRawAppend = liveRaw;
    const liveUnpersisted = unpersistedEventDeliveries.get(deliveryKey);
    if (liveUnpersisted) observedUnpersisted = liveUnpersisted;

    let merged = extraDelivery ? mergeDeliveryLedgers(base.delivery, extraDelivery, 0) : base.delivery;
    if (observedUnpersisted) {
      merged = mergeDeliveryLedgers(observedUnpersisted, merged, 0);
    }
    if (observedRawAppend?.acceptedDelivery) {
      merged = mergeDeliveryLedgers(observedRawAppend.acceptedDelivery, merged, 0);
    }
    return merged === base.delivery ? base : { ...base, delivery: merged };
  };

  const refreshLatestDeliveryState = async (
    current: AssistantProjectEvent,
  ): Promise<{ readonly event: AssistantProjectEvent; readonly removed: boolean; readonly storeReadFailed: boolean }> => {
    let next = mergeObservedDelivery(current);
    if (next.delivery.status === "timeline_appended" || !options.loadLatestEvent) {
      return { event: next, removed: false, storeReadFailed: false };
    }
    try {
      const latest = await options.loadLatestEvent();
      if (latest === null) {
        return { event: next, removed: true, storeReadFailed: false };
      }
      if (latest) {
        next = mergeObservedDelivery({
          ...latest,
          delivery: mergeDeliveryLedgers(latest.delivery, next.delivery, 0),
        });
      }
      return { event: next, removed: false, storeReadFailed: false };
    } catch {
      return { event: mergeObservedDelivery(next), removed: false, storeReadFailed: true };
    }
  };

  // 取得单飞投递权后重新核对最新持久化 outbox，严防旧快照重复投递（R07）
  const latestFromStore = options.loadLatestEvent ? await options.loadLatestEvent() : undefined;
  if (latestFromStore === null) {
    return { event, skipPersist: true };
  }
  const storeAlreadyVerified = Boolean(
    latestFromStore &&
      latestFromStore.delivery.status === "timeline_appended" &&
      latestFromStore.delivery.timelineVisibleVerified,
  );
  const storeEvent: AssistantProjectEvent = latestFromStore
    ? { ...latestFromStore, delivery: mergeDeliveryLedgers(latestFromStore.delivery, event.delivery, 0) }
    : event;

  // 合并尚未落盘的同事件单调回执及原请求终态，防止 sync_events/自动投递在任意窗口二次 append
  let workingEvent: AssistantProjectEvent = mergeObservedDelivery(storeEvent);

  // 1. 实时推送至匹配的原生插件订阅者（已确认终态且可见时不重复推）
  const pushedCount =
    workingEvent.delivery.status === "timeline_appended" && workingEvent.delivery.timelineVisibleVerified
      ? 0
      : await hub.publish(workingEvent);
  let subscriptionPushed = workingEvent.delivery.subscriptionPushed || pushedCount > 0;

  // 2. 强制核验确切来源助理仍真实有效（绝不改投默认主会话；来源失效优先返回 target_invalid）
  try {
    await verifyAssistantOrigin(paseo, origin, workingEvent.workspaceId);
  } catch (err) {
    const msg = sanitizeSecrets(err instanceof Error ? err.message : String(err ?? "来源会话失效")).slice(0, 380);
    const codeMatch = msg.match(/^\[([A-Z0-9_]+)\]/);
    return {
      event: {
        ...workingEvent,
        delivery: {
          ...workingEvent.delivery,
          status: "target_invalid",
          attempts: workingEvent.delivery.attempts + 1,
          lastAttemptAt: nowIso,
          subscriptionPushed,
          receiptUnknown: false,
          failureCode: codeMatch?.[1] ?? "ASSISTANT_ORIGIN_INVALID",
          failureReason: msg,
        },
      },
      skipPersist: false,
    };
  }

  // 验源 await 期间原始 append 可能已收到迟到 ACK、落盘并清理缓存；进入后续决策前必须重新合并（R05）
  if (
    workingEvent.delivery.status === "delivery_unknown" ||
    workingEvent.delivery.receiptUnknown ||
    observedRawAppend !== undefined
  ) {
    const refreshedAfterAuth = await refreshLatestDeliveryState(workingEvent);
    if (refreshedAfterAuth.removed) {
      return { event: refreshedAfterAuth.event, skipPersist: true };
    }
    workingEvent = refreshedAfterAuth.event;
  } else {
    workingEvent = mergeObservedDelivery(workingEvent);
  }
  subscriptionPushed = workingEvent.delivery.subscriptionPushed || subscriptionPushed;

  // 最新账本、原请求终态或未落盘缓存已证实 timeline_appended 且可见时直接复用，绝不二次 append
  if (workingEvent.delivery.status === "timeline_appended" && workingEvent.delivery.timelineVisibleVerified) {
    return {
      event: {
        ...workingEvent,
        delivery: {
          ...workingEvent.delivery,
          subscriptionPushed,
        },
      },
      skipPersist: storeAlreadyVerified,
    };
  }

  const agentHandle = paseo.agents?.ref?.(origin.assistantSessionId);
  const timeline = agentHandle?.timeline;

  const verifyTimelineVisibility = async (): Promise<boolean> => {
    const result = await searchAssistantEventInTimeline(timeline, workingEvent);
    return result.state === "found";
  };

  // 若之前已 append（含验源期间刚到达的迟到 ACK）但尚未证实可见，仅做只读分页 refetch 核实，绝不重复 append
  if (workingEvent.delivery.status === "timeline_appended" && !workingEvent.delivery.timelineVisibleVerified) {
    const visible = await verifyTimelineVisibility();
    const result: AssistantProjectEvent = {
      ...workingEvent,
      delivery: {
        ...workingEvent.delivery,
        subscriptionPushed,
        timelineVisibleVerified: visible,
        ...(visible ? { timelineVisibleVerifiedAt: nowIso } : {}),
        reconciledAt: nowIso,
      },
    };
    recordUnpersistedDelivery(deliveryKey, result.delivery);
    return { event: result, skipPersist: false };
  }

  // 3. 若上次投递回执未知或原始 append 仍在途（R05），逐页只读对账，未结算前绝不补发第二次 append！
  const rawBeforeSearch = inFlightRawAppends.get(deliveryKey);
  if (rawBeforeSearch) observedRawAppend = rawBeforeSearch;
  const hadUnsettledRawBeforeSearch = Boolean(rawBeforeSearch && !rawBeforeSearch.settled);
  if (
    workingEvent.delivery.status === "delivery_unknown" ||
    workingEvent.delivery.receiptUnknown ||
    hadUnsettledRawBeforeSearch
  ) {
    const searchResult = await searchAssistantEventInTimeline(timeline, workingEvent);
    // 分页对账 await 期间同样可能收到迟到 ACK、落盘并清理缓存，决定补投前必须先合并最新状态（R05）
    const refreshedAfterSearch = await refreshLatestDeliveryState(workingEvent);
    if (refreshedAfterSearch.removed) {
      return { event: refreshedAfterSearch.event, skipPersist: true };
    }
    workingEvent = refreshedAfterSearch.event;
    subscriptionPushed = workingEvent.delivery.subscriptionPushed || subscriptionPushed;

    if (searchResult.state === "found") {
      const result: AssistantProjectEvent = {
        ...workingEvent,
        delivery: {
          ...workingEvent.delivery,
          status: "timeline_appended",
          deliveredVia: "timeline_append",
          timelineAppendAccepted: true,
          timelineVisibleVerified: true,
          timelineVisibleVerifiedAt: nowIso,
          subscriptionPushed,
          receiptUnknown: false,
          reconciledAt: nowIso,
          failureCode: undefined,
          failureReason: undefined,
        },
      };
      recordUnpersistedDelivery(deliveryKey, result.delivery);
      return { event: result, skipPersist: false };
    }
    if (workingEvent.delivery.status === "timeline_appended") {
      // 分页中途已收到迟到 ACK（即便投影仍为空或分页结果不确定），只读核验可见性、绝不二次 append
      const visible = workingEvent.delivery.timelineVisibleVerified || (await verifyTimelineVisibility());
      const result: AssistantProjectEvent = {
        ...workingEvent,
        delivery: {
          ...workingEvent.delivery,
          subscriptionPushed,
          timelineVisibleVerified: visible,
          ...(visible ? { timelineVisibleVerifiedAt: workingEvent.delivery.timelineVisibleVerifiedAt ?? nowIso } : {}),
          reconciledAt: nowIso,
        },
      };
      recordUnpersistedDelivery(deliveryKey, result.delivery);
      return { event: result, skipPersist: false };
    }
    if (searchResult.state === "indeterminate") {
      const result: AssistantProjectEvent = {
        ...workingEvent,
        delivery: {
          ...workingEvent.delivery,
          status: "delivery_unknown",
          subscriptionPushed,
          receiptUnknown: true,
          reconciledAt: nowIso,
          failureCode: searchResult.failureCode,
          failureReason: searchResult.failureReason,
        },
      };
      recordUnpersistedDelivery(deliveryKey, result.delivery);
      return { event: result, skipPersist: false };
    }
    if (refreshedAfterSearch.storeReadFailed) {
      const result: AssistantProjectEvent = {
        ...workingEvent,
        delivery: {
          ...workingEvent.delivery,
          status: "delivery_unknown",
          subscriptionPushed,
          receiptUnknown: true,
          reconciledAt: nowIso,
          failureCode: "RECONCILE_STORE_READ_FAILED",
          failureReason: "补投前读取最新持久化回执失败，保守保持 delivery_unknown 不盲重发",
        },
      };
      recordUnpersistedDelivery(deliveryKey, result.delivery);
      return { event: result, skipPersist: false };
    }
    const activeRawAfterSearch = inFlightRawAppends.get(deliveryKey);
    if (activeRawAfterSearch) observedRawAppend = activeRawAfterSearch;
    if (hadUnsettledRawBeforeSearch || (activeRawAfterSearch && !activeRawAfterSearch.settled)) {
      const result: AssistantProjectEvent = {
        ...workingEvent,
        delivery: {
          ...workingEvent.delivery,
          status: "delivery_unknown",
          subscriptionPushed,
          receiptUnknown: true,
          reconciledAt: nowIso,
          failureCode:
            observedRawAppend?.outcome === "rejected"
              ? (observedRawAppend.rejectedDelivery?.failureCode ?? "TIMELINE_APPEND_FAILED")
              : "TIMELINE_APPEND_IN_FLIGHT",
          failureReason:
            observedRawAppend?.outcome === "rejected"
              ? (observedRawAppend.rejectedDelivery?.failureReason ?? "原始 timeline.append 在对账期间失败，待下轮完整对账后重试")
              : "原始 timeline.append 请求尚未结束，仅查不重发，待真实结算后再对账",
        },
      };
      recordUnpersistedDelivery(deliveryKey, result.delivery);
      return { event: result, skipPersist: false };
    }
    // 对账完整证实确实未落入时间线且无在途原始 append，才允许进入下方补投
  }

  // 4. 优先通过真实 SDK `timeline.append` 非侵入写入来源助理时间线，并跟踪原始 Promise 至真实结算（R05）
  if (typeof timeline?.append === "function") {
    workingEvent = mergeObservedDelivery(workingEvent);
    if (workingEvent.delivery.status === "timeline_appended") {
      const visible = workingEvent.delivery.timelineVisibleVerified || (await verifyTimelineVisibility());
      const result: AssistantProjectEvent = {
        ...workingEvent,
        delivery: {
          ...workingEvent.delivery,
          subscriptionPushed,
          timelineVisibleVerified: visible,
          ...(visible ? { timelineVisibleVerifiedAt: workingEvent.delivery.timelineVisibleVerifiedAt ?? nowIso } : {}),
          reconciledAt: nowIso,
        },
      };
      recordUnpersistedDelivery(deliveryKey, result.delivery);
      return { event: result, skipPersist: false };
    }
    const currentRawInFlight = inFlightRawAppends.get(deliveryKey);
    if (currentRawInFlight) {
      if (currentRawInFlight.acceptedDelivery) {
        const mergedAccepted = mergeDeliveryLedgers(currentRawInFlight.acceptedDelivery, workingEvent.delivery, 0);
        const visible = mergedAccepted.timelineVisibleVerified || (await verifyTimelineVisibility());
        const result: AssistantProjectEvent = {
          ...workingEvent,
          delivery: {
            ...mergedAccepted,
            subscriptionPushed,
            timelineVisibleVerified: visible,
            ...(visible ? { timelineVisibleVerifiedAt: mergedAccepted.timelineVisibleVerifiedAt ?? nowIso } : {}),
            reconciledAt: nowIso,
          },
        };
        recordUnpersistedDelivery(deliveryKey, result.delivery);
        return { event: result, skipPersist: false };
      }
      const result: AssistantProjectEvent = {
        ...workingEvent,
        delivery: {
          ...workingEvent.delivery,
          status: "delivery_unknown",
          subscriptionPushed,
          receiptUnknown: true,
          reconciledAt: nowIso,
          failureCode: "TIMELINE_APPEND_IN_FLIGHT",
          failureReason: "原始 timeline.append 请求尚未结束，仅查不重发，待真实结算后再对账",
        },
      };
      recordUnpersistedDelivery(deliveryKey, result.delivery);
      return { event: result, skipPersist: false };
    }

    const baseDelivery = workingEvent.delivery;
    const tracker: InFlightRawAppend = {
      hasTimedOut: false,
      settled: false,
      persistReceipt: options.persistReceipt,
    };
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    try {
      const appendPromise = timeline.append({
        type: "plugin",
        id: workingEvent.eventId,
        kind: ASSISTANT_EVENT_TIMELINE_KIND,
        version: 1,
        data: {
          seq: workingEvent.seq,
          eventId: workingEvent.eventId,
          dedupKey: workingEvent.dedupKey,
          kind: workingEvent.kind,
          workspaceId: workingEvent.workspaceId,
          taskKey: workingEvent.taskKey,
          stage: workingEvent.stage,
          summary: workingEvent.summary,
          requiresUserConfirmation: workingEvent.requiresUserConfirmation,
          devAuthorizationRequired: workingEvent.devAuthorizationRequired,
          autoTriggerForbidden: true,
          createdAt: workingEvent.createdAt,
        },
      });
      inFlightRawAppends.set(deliveryKey, tracker);
      // 独立监听原始 append 真实结算：本地超时后绝不丢失迟到 ACK，并在回执落盘完成前保留终态引用（R05）
      Promise.resolve(appendPromise).then(
        async (receipt) => {
          tracker.settled = true;
          tracker.outcome = "accepted";
          const settledIso = nowFn().toISOString();
          const seq = receipt && typeof receipt === "object" && typeof receipt.seq === "number" ? receipt.seq : undefined;
          const epoch = receipt && typeof receipt === "object" && typeof receipt.epoch === "string" ? receipt.epoch : undefined;
          const lateBaseDelivery: AssistantProjectEvent["delivery"] = {
            ...baseDelivery,
            status: "timeline_appended",
            attempts: baseDelivery.attempts + 1,
            lastAttemptAt: settledIso,
            deliveredVia: "timeline_append",
            timelineAppendAccepted: true,
            timelineVisibleVerified: false,
            subscriptionPushed,
            receiptUnknown: false,
            failureCode: undefined,
            failureReason: undefined,
            ...(seq !== undefined ? { timelineSeq: seq } : {}),
            ...(epoch ? { timelineEpoch: epoch } : {}),
          };
          tracker.acceptedDelivery = lateBaseDelivery;
          if (tracker.hasTimedOut) {
            // 先单调写入 ACK 缓存并在整个迟到回执落盘期间保留 tracker 直到 finally 清理，消除并发“既无在途也无缓存”空窗
            recordUnpersistedDelivery(deliveryKey, lateBaseDelivery);
            try {
              const visibleLate = await verifyTimelineVisibility();
              const lateEvent: AssistantProjectEvent = {
                ...workingEvent,
                delivery: {
                  ...lateBaseDelivery,
                  timelineVisibleVerified: visibleLate,
                  ...(visibleLate ? { timelineVisibleVerifiedAt: settledIso } : {}),
                  reconciledAt: settledIso,
                },
              };
              tracker.acceptedDelivery = lateEvent.delivery;
              const cachedLate = recordUnpersistedDelivery(deliveryKey, lateEvent.delivery);
              if (tracker.persistReceipt) {
                try {
                  const persisted = (await tracker.persistReceipt(lateEvent)) !== false;
                  if (persisted && unpersistedEventDeliveries.get(deliveryKey) === cachedLate) {
                    unpersistedEventDeliveries.delete(deliveryKey);
                  }
                } catch {
                  // fail-open：保留未落盘缓存，待下次同步补落盘
                }
              }
            } finally {
              if (inFlightRawAppends.get(deliveryKey) === tracker) {
                inFlightRawAppends.delete(deliveryKey);
              }
            }
            return;
          }
          if (inFlightRawAppends.get(deliveryKey) === tracker) {
            inFlightRawAppends.delete(deliveryKey);
          }
        },
        (lateErr) => {
          tracker.settled = true;
          tracker.outcome = "rejected";
          if (tracker.hasTimedOut) {
            const settledIso = nowFn().toISOString();
            const lateMsg = sanitizeSecrets(
              lateErr instanceof Error ? lateErr.message : String(lateErr ?? "timeline.append 失败"),
            ).slice(0, 380);
            const lateUnknown = isUnknownTimelineAppendError(lateErr, lateMsg, false);
            const rejectedDelivery: AssistantProjectEvent["delivery"] = {
              ...baseDelivery,
              status: "delivery_unknown",
              attempts: baseDelivery.attempts + 1,
              lastAttemptAt: settledIso,
              reconciledAt: settledIso,
              subscriptionPushed,
              receiptUnknown: true,
              failureCode: lateUnknown ? "TIMELINE_DELIVERY_UNKNOWN" : "TIMELINE_APPEND_FAILED",
              failureReason: lateMsg,
            };
            tracker.rejectedDelivery = rejectedDelivery;
            // 超时后显式失败仅释放锁并更新原因，保持 delivery_unknown 由下次 refetch 确认未落盘后再恢复补投
            recordUnpersistedDelivery(deliveryKey, rejectedDelivery);
          }
          if (inFlightRawAppends.get(deliveryKey) === tracker) {
            inFlightRawAppends.delete(deliveryKey);
          }
        },
      );
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error("TIMELINE_APPEND_TIMEOUT"));
        }, timeoutMs);
        timer.unref?.();
      });
      const receipt = await Promise.race([appendPromise, timeoutPromise]);
      if (inFlightRawAppends.get(deliveryKey) === tracker) {
        inFlightRawAppends.delete(deliveryKey);
      }
      const seq = receipt && typeof receipt === "object" && typeof receipt.seq === "number" ? receipt.seq : undefined;
      const epoch = receipt && typeof receipt === "object" && typeof receipt.epoch === "string" ? receipt.epoch : undefined;
      const acceptedDelivery: AssistantProjectEvent["delivery"] = {
        ...workingEvent.delivery,
        status: "timeline_appended",
        attempts: workingEvent.delivery.attempts + 1,
        lastAttemptAt: nowIso,
        deliveredVia: "timeline_append",
        timelineAppendAccepted: true,
        timelineVisibleVerified: false,
        subscriptionPushed,
        receiptUnknown: false,
        failureCode: undefined,
        failureReason: undefined,
        ...(seq !== undefined ? { timelineSeq: seq } : {}),
        ...(epoch ? { timelineEpoch: epoch } : {}),
      };
      // 在可见性回读前先记录已接受状态，覆盖回读与落盘之间的并发重投窗口
      recordUnpersistedDelivery(deliveryKey, acceptedDelivery);
      const visibleAfterAppend = await verifyTimelineVisibility();
      const result: AssistantProjectEvent = {
        ...workingEvent,
        delivery: {
          ...acceptedDelivery,
          timelineVisibleVerified: visibleAfterAppend,
          ...(visibleAfterAppend ? { timelineVisibleVerifiedAt: nowIso } : {}),
        },
      };
      recordUnpersistedDelivery(deliveryKey, result.delivery);
      return { event: result, skipPersist: false };
    } catch (err) {
      if (timedOut && !tracker.settled) {
        tracker.hasTimedOut = true;
      } else {
        if (inFlightRawAppends.get(deliveryKey) === tracker) {
          inFlightRawAppends.delete(deliveryKey);
        }
        if (timedOut && tracker.settled) {
          const settledCached = tracker.acceptedDelivery ?? unpersistedEventDeliveries.get(deliveryKey);
          if (settledCached && settledCached.status === "timeline_appended") {
            recordUnpersistedDelivery(deliveryKey, settledCached);
            const visibleAfterRace = settledCached.timelineVisibleVerified || (await verifyTimelineVisibility());
            const recoveredDelivery: AssistantProjectEvent["delivery"] = {
              ...mergeDeliveryLedgers(settledCached, workingEvent.delivery, 0),
              subscriptionPushed,
              timelineVisibleVerified: visibleAfterRace,
              ...(visibleAfterRace ? { timelineVisibleVerifiedAt: settledCached.timelineVisibleVerifiedAt ?? nowIso } : {}),
            };
            recordUnpersistedDelivery(deliveryKey, recoveredDelivery);
            return {
              event: {
                ...workingEvent,
                delivery: recoveredDelivery,
              },
              skipPersist: false,
            };
          }
        }
      }
      const msg = sanitizeSecrets(err instanceof Error ? err.message : String(err ?? "timeline.append 失败")).slice(0, 380);
      const isUnknown = isUnknownTimelineAppendError(err, msg, timedOut);
      const result: AssistantProjectEvent = {
        ...workingEvent,
        delivery: {
          ...workingEvent.delivery,
          status: isUnknown ? "delivery_unknown" : subscriptionPushed ? "subscription_pushed" : "recorded",
          attempts: workingEvent.delivery.attempts + 1,
          lastAttemptAt: nowIso,
          ...(subscriptionPushed ? { deliveredVia: "subscription" as const } : {}),
          subscriptionPushed,
          receiptUnknown: isUnknown,
          failureCode: isUnknown ? "TIMELINE_DELIVERY_UNKNOWN" : "TIMELINE_APPEND_FAILED",
          failureReason: msg,
        },
      };
      if (isUnknown) {
        recordUnpersistedDelivery(deliveryKey, result.delivery);
      }
      return { event: result, skipPersist: false };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // 宿主未暴露 timeline.append 时，按订阅推送/权威记录状态如实落账（不冒充时间线可见或助理已消费）
  return {
    event: {
      ...workingEvent,
      delivery: {
        ...workingEvent.delivery,
        status: subscriptionPushed ? "subscription_pushed" : "recorded",
        attempts: workingEvent.delivery.attempts + 1,
        lastAttemptAt: nowIso,
        ...(subscriptionPushed ? { deliveredVia: "subscription" as const } : {}),
        subscriptionPushed,
        receiptUnknown: false,
        ...(subscriptionPushed
          ? {}
          : {
              failureCode: "NO_ACTIVE_DELIVERY_CHANNEL",
              failureReason: "事件已持久化记录；宿主未提供 timeline.append 且当前无在线订阅者，待助理订阅或拉取恢复",
            }),
      },
    },
    skipPersist: false,
  };
}

export async function deliverAssistantEventToOrigin(
  paseo: AssistantHostApiLike,
  origin: AssistantRouteOrigin,
  event: AssistantProjectEvent,
  options: DeliverAssistantEventOptions = {},
): Promise<AssistantProjectEvent> {
  const deliveryKey = makeEventDeliveryKey(event.workspaceId, event.eventId);
  const existing = inFlightEventDeliveries.get(deliveryKey);
  if (existing) {
    return await existing;
  }

  const run = async (): Promise<AssistantProjectEvent> => {
    const { event: delivered, skipPersist } = await executeDeliverAssistantEventToOrigin(
      paseo,
      origin,
      event,
      options,
      deliveryKey,
    );
    if (options.persistReceipt && !skipPersist) {
      const snapshotBeforePersist = unpersistedEventDeliveries.get(deliveryKey);
      let persisted = false;
      try {
        const res = await options.persistReceipt(delivered);
        persisted = res !== false;
      } catch {
        // fail-open：持久化失败保留 unpersistedEventDeliveries，阻止后续 sync_events 盲目二次 append
        persisted = false;
      }
      // 仅当未落盘缓存仍是本次落盘前同一快照时才清理，防旧状态落盘覆盖并发迟到 ACK
      if (
        persisted &&
        snapshotBeforePersist &&
        unpersistedEventDeliveries.get(deliveryKey) === snapshotBeforePersist
      ) {
        unpersistedEventDeliveries.delete(deliveryKey);
      }
    }
    return delivered;
  };

  let promise: Promise<AssistantProjectEvent>;
  try {
    promise = run();
  } catch (err) {
    promise = Promise.reject(err);
  }
  const tracked = promise.finally(() => {
    if (inFlightEventDeliveries.get(deliveryKey) === tracked) {
      inFlightEventDeliveries.delete(deliveryKey);
    }
  });
  inFlightEventDeliveries.set(deliveryKey, tracked);
  return await tracked;
}

/**
 * 投递回执严格单调合并：已成功 timeline_appended / 未知态 receiptUnknown / 已证实可见 / 已消费均不被迟到旧态回滚。
 */
function mergeDeliveryLedgers(
  prev: AssistantProjectEvent["delivery"],
  next: AssistantProjectEvent["delivery"],
  seqConsumedByAck: boolean | number,
): AssistantProjectEvent["delivery"] {
  const mergedTimelineAppended =
    prev.status === "timeline_appended" ||
    next.status === "timeline_appended" ||
    prev.timelineAppendAccepted ||
    next.timelineAppendAccepted;
  const mergedSubPushed = prev.subscriptionPushed || next.subscriptionPushed;
  const mergedVisibleVerified = prev.timelineVisibleVerified || next.timelineVisibleVerified;
  const mergedVisibleVerifiedAt = prev.timelineVisibleVerifiedAt ?? next.timelineVisibleVerifiedAt;
  const mergedTimelineSeq = prev.timelineSeq ?? next.timelineSeq;
  const mergedTimelineEpoch = prev.timelineEpoch ?? next.timelineEpoch;
  const mergedAttempts = Math.max(prev.attempts, next.attempts);
  const mergedLastAttemptAt =
    prev.lastAttemptAt && next.lastAttemptAt
      ? prev.lastAttemptAt >= next.lastAttemptAt
        ? prev.lastAttemptAt
        : next.lastAttemptAt
      : (next.lastAttemptAt ?? prev.lastAttemptAt);
  const mergedReconciledAt =
    prev.reconciledAt && next.reconciledAt
      ? prev.reconciledAt >= next.reconciledAt
        ? prev.reconciledAt
        : next.reconciledAt
      : (next.reconciledAt ?? prev.reconciledAt);
  const mergedConsumed =
    prev.assistantConsumed || next.assistantConsumed || (typeof seqConsumedByAck === "boolean" ? seqConsumedByAck : false);
  const mergedConsumedAt = prev.assistantConsumedAt ?? next.assistantConsumedAt;

  if (mergedTimelineAppended) {
    return {
      status: "timeline_appended",
      deliveredVia: "timeline_append",
      attempts: mergedAttempts,
      ...(mergedLastAttemptAt ? { lastAttemptAt: mergedLastAttemptAt } : {}),
      ...(mergedTimelineSeq !== undefined ? { timelineSeq: mergedTimelineSeq } : {}),
      ...(mergedTimelineEpoch ? { timelineEpoch: mergedTimelineEpoch } : {}),
      timelineAppendAccepted: true,
      timelineVisibleVerified: mergedVisibleVerified,
      ...(mergedVisibleVerifiedAt ? { timelineVisibleVerifiedAt: mergedVisibleVerifiedAt } : {}),
      subscriptionPushed: mergedSubPushed,
      receiptUnknown: false,
      ...(mergedReconciledAt ? { reconciledAt: mergedReconciledAt } : {}),
      assistantConsumed: mergedConsumed,
      ...(mergedConsumedAt ? { assistantConsumedAt: mergedConsumedAt } : {}),
    };
  }

  const prevUnknown = prev.status === "delivery_unknown" || prev.receiptUnknown;
  const resolvedStatus =
    prevUnknown && next.status !== "target_invalid"
      ? "delivery_unknown"
      : next.status === "recorded" && mergedSubPushed
        ? "subscription_pushed"
        : next.status;
  const resolvedReceiptUnknown =
    resolvedStatus === "delivery_unknown" ? true : next.receiptUnknown;
  const resolvedFailureCode =
    resolvedStatus === "delivery_unknown"
      ? (next.status === "delivery_unknown" ? (next.failureCode ?? prev.failureCode) : (prev.failureCode ?? next.failureCode))
      : next.failureCode;
  const resolvedFailureReason =
    resolvedStatus === "delivery_unknown"
      ? (next.status === "delivery_unknown" ? (next.failureReason ?? prev.failureReason) : (prev.failureReason ?? next.failureReason))
      : next.failureReason;
  return {
    ...next,
    status: resolvedStatus,
    ...(mergedSubPushed && !next.deliveredVia ? { deliveredVia: "subscription" as const } : {}),
    attempts: mergedAttempts,
    ...(mergedLastAttemptAt ? { lastAttemptAt: mergedLastAttemptAt } : {}),
    ...(mergedTimelineSeq !== undefined ? { timelineSeq: mergedTimelineSeq } : {}),
    ...(mergedTimelineEpoch ? { timelineEpoch: mergedTimelineEpoch } : {}),
    timelineAppendAccepted: prev.timelineAppendAccepted || next.timelineAppendAccepted,
    timelineVisibleVerified: mergedVisibleVerified,
    ...(mergedVisibleVerifiedAt ? { timelineVisibleVerifiedAt: mergedVisibleVerifiedAt } : {}),
    subscriptionPushed: mergedSubPushed,
    receiptUnknown: resolvedReceiptUnknown,
    ...(mergedReconciledAt ? { reconciledAt: mergedReconciledAt } : {}),
    ...(resolvedFailureCode !== undefined ? { failureCode: resolvedFailureCode } : {}),
    ...(resolvedFailureReason !== undefined ? { failureReason: resolvedFailureReason } : {}),
    assistantConsumed: mergedConsumed,
    ...(mergedConsumedAt ? { assistantConsumedAt: mergedConsumedAt } : {}),
  };
}

export function updateEventInOutbox(
  outbox: AssistantEventOutbox,
  updatedEvent: AssistantProjectEvent,
): AssistantEventOutbox {
  const idx = outbox.events.findIndex((e) => e.seq === updatedEvent.seq && e.eventId === updatedEvent.eventId);
  if (idx === -1) return outbox;
  const existing = outbox.events[idx]!;
  const prev = existing.delivery;
  const mergedDelivery = mergeDeliveryLedgers(prev, updatedEvent.delivery, updatedEvent.seq <= outbox.ackSeq);

  if (JSON.stringify(prev) === JSON.stringify(mergedDelivery)) {
    return outbox;
  }

  const mergedEvent: AssistantProjectEvent = {
    ...existing,
    delivery: mergedDelivery,
  };
  const nextEvents = [...outbox.events];
  nextEvents[idx] = mergedEvent;
  return {
    ...outbox,
    events: nextEvents,
  };
}
