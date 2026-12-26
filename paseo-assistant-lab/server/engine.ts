import crypto from "node:crypto";
import path from "node:path";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import {
  ASSISTANT_LAB_CARD_KIND,
  ASSISTANT_LAB_CARD_VERSION,
  buildAuthorizedFollowUpPrompt,
  buildDeliveryDedupKey,
  buildHandlerKey,
  buildHandlerMatterScopeKey,
  resolveBindingHandlerKey,
  type AssistantLabCardData,
  type AuditEntry,
  type ContinuableMatter,
  type LabPublicState,
  type MatterAuthorization,
  type MatterRecord,
  type NormalizedSignal,
  type PendingDeliveryIntent,
  type SessionBinding,
  type SyntheticEventType,
  type UnconfirmedDelivery,
  type YuguangSidebarSummary,
} from "../shared/types";
import {
  createDefaultActionToolRegistry,
  type ActionToolRegistry,
} from "./action-tools";
import {
  DeterministicEvidenceAnalyzer,
  type MatterAnalyzer,
} from "./analyzer";
import type { IncrementalSourceAdapter } from "./sources";
import { AssistantLabStore, type PersistedLabState } from "./store";
import {
  buildSyntheticCard,
  defaultEvidenceVersionForEvent,
  defaultMatterIdForEvent,
} from "./synthetic-events";
import {
  V1ActionCoordinator,
  type DueCheckResult,
  type ExecuteMatterActionInput,
  type ExecuteMatterActionResult,
  type PollIncrementalSourceResult,
  type UpsertStandingRuleInput,
  type UpsertStandingRuleResult,
} from "./v1-coordinator";

export interface LabAgentTimelineCursorLike {
  readonly epoch: string;
  readonly seq: number;
}

export interface LabAgentTimelineRefetchResultLike {
  readonly gap?: boolean;
  readonly staleCursor?: boolean;
  readonly hasOlder?: boolean;
  readonly startCursor?: LabAgentTimelineCursorLike | null;
  readonly entries?: ReadonlyArray<{
    readonly seqStart: number;
    readonly seqEnd?: number;
    readonly item: {
      readonly type: string;
      readonly id?: string;
      readonly kind?: string;
      readonly version?: number;
      readonly data?: unknown;
    };
  }>;
  readonly error?: string | null;
}

export interface LabAgentTimelineLike {
  append(item: {
    type: "plugin";
    id: string;
    kind: string;
    version: number;
    data: Record<string, unknown>;
  }): Promise<{ seq: number; epoch: string }>;
  refetch?(options?: {
    direction?: "tail" | "before" | "after";
    cursor?: LabAgentTimelineCursorLike;
    limit?: number;
  }): Promise<LabAgentTimelineRefetchResultLike>;
}

export interface LabHostAgentSnapshotLike {
  readonly id: string;
  readonly provider: string;
  readonly workspaceId?: string | null;
  readonly title?: string | null;
  readonly persistence?: {
    readonly provider: string;
    readonly sessionId: string;
  } | null;
  readonly runtimeInfo?: {
    readonly provider: string;
    readonly sessionId: string | null;
  } | null;
}

export interface LabAgentHandleLike {
  readonly timeline: LabAgentTimelineLike;
  send(
    text: string,
    options?: { activeTurnBehavior?: "queue" | "interrupt" | "steer" },
  ): Promise<void>;
  refresh?(requestId?: string): Promise<{
    agent: LabHostAgentSnapshotLike;
  } | null>;
}

interface VerifiedHostAgentInfo {
  readonly id: string;
  readonly provider: string;
  readonly workspaceId?: string;
  readonly title?: string;
  readonly handlerKey: string;
  readonly handlerSessionId?: string;
  readonly identitySource: "host_verified" | "hook_observed";
}

interface EffectiveMatterContext {
  readonly matterId: string;
  readonly issueRef: string;
  readonly evidenceVersion: number;
  readonly authorizedSummary: string;
  readonly hasVerifiableEvidence: boolean;
}

function resolveAuthHandlerKey(auth: Pick<MatterAuthorization, "provider" | "handlerKey">): string {
  return auth.handlerKey?.trim() || buildHandlerKey({ provider: auth.provider });
}

function resolveMatterHandlerKey(
  record: Pick<MatterRecord, "handlerKey" | "latestCard">,
): string {
  return (
    record.handlerKey?.trim() ||
    record.latestCard.handlerKey?.trim() ||
    (record.latestCard.provider?.trim()
      ? buildHandlerKey({ provider: record.latestCard.provider })
      : "")
  );
}

function shouldReplaceContinuableMatter(
  existing: ContinuableMatter | undefined,
  candidate: ContinuableMatter,
): boolean {
  if (candidate.authorizedSummary.trim().length === 0) return false;
  if (!existing || existing.authorizedSummary.trim().length === 0) return true;
  if (candidate.evidenceVersion > existing.evidenceVersion) return true;
  if (candidate.evidenceVersion < existing.evidenceVersion) return false;
  if (candidate.hasVerifiableEvidence && !existing.hasVerifiableEvidence) return true;
  if (!candidate.hasVerifiableEvidence && existing.hasVerifiableEvidence) return false;
  return candidate.updatedAt.localeCompare(existing.updatedAt) >= 0;
}

function selectLatestEffectiveMatterContext(
  ownRecord: MatterRecord | null,
  continuable: ContinuableMatter | null,
): EffectiveMatterContext | null {
  if (
    continuable &&
    continuable.authorizedSummary.trim().length > 0 &&
    (!ownRecord ||
      (ownRecord.status !== "dismissed" &&
        continuable.evidenceVersion > ownRecord.latestEvidenceVersion))
  ) {
    return {
      matterId: continuable.matterId,
      issueRef: continuable.issueRef,
      evidenceVersion: continuable.evidenceVersion,
      authorizedSummary: continuable.authorizedSummary,
      hasVerifiableEvidence:
        continuable.hasVerifiableEvidence &&
        continuable.authorizedSummary.trim().length > 0,
    };
  }
  if (!ownRecord) return null;
  return {
    matterId: ownRecord.latestCard.matterId,
    issueRef: ownRecord.latestCard.issueRef,
    evidenceVersion: ownRecord.latestCard.evidenceVersion,
    authorizedSummary: ownRecord.latestCard.authorizedSummary,
    hasVerifiableEvidence:
      ownRecord.latestCard.evidenceItems.length > 0 &&
      ownRecord.latestCard.authorizedSummary.trim().length > 0,
  };
}

export interface LabPaseoLike {
  readonly agents: {
    ref(agentId: string): LabAgentHandleLike;
  };
}

export interface AssistantLabEngineOptions {
  readonly store: AssistantLabStore;
  readonly hostId?: string;
  readonly isolatedDataDir?: string;
  readonly notifications?: Pick<PluginNotifications, "send"> | null;
  readonly getPaseo: () => LabPaseoLike | null;
  readonly now?: () => Date;
  readonly logger?: Pick<Console, "info" | "warn" | "error">;
  readonly analyzer?: MatterAnalyzer;
  readonly actionTools?: ActionToolRegistry;
}

export interface IngestSyntheticEventInput {
  readonly eventType: SyntheticEventType;
  readonly matterId?: string;
  readonly evidenceVersion?: number;
  readonly targetAgentId?: string;
}

export interface IngestSyntheticEventResult {
  readonly status:
    | "delivered"
    | "deduplicated"
    | "suppressed_dismissed"
    | "suppressed_not_watching"
    | "suppressed_stale_version"
    | "persisted_unconfirmed"
    | "append_rejected"
    | "blocked_disabled"
    | "blocked_unbound"
    | "blocked_target_mismatch";
  readonly dedupKey: string | null;
  readonly cardId: string | null;
  readonly timelineSeq: number | null;
  readonly notificationStatus:
    | "sent"
    | "suppressed"
    | "deduplicated"
    | "rate_limited"
    | "skipped"
    | "failed";
  readonly reason: string;
  readonly state: LabPublicState;
}

interface PendingUnconfirmedPayload {
  readonly record: UnconfirmedDelivery;
  readonly scopeKey: string;
  readonly handlerKey: string;
  readonly card: AssistantLabCardData;
  readonly nextStatus: "new" | "followed_up";
  readonly nowIso: string;
  readonly preBindingGen: number;
}

/** 识别可明确判定为未写入时间线的协议/参数/权限拒绝错误；网络超时、断连与未知错误一律按回执不明处理 */
function isExplicitAppendRejection(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    name?: string;
    code?: string | number;
    message?: string;
    rejected?: boolean;
  };
  if (e.rejected === true) return true;
  const msg = (e.message ?? String(err)).toLowerCase();
  if (
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("econnreset") ||
    msg.includes("epipe") ||
    msg.includes("socket") ||
    msg.includes("network") ||
    msg.includes("aborted") ||
    msg.includes("disconnect") ||
    msg.includes("closed")
  ) {
    return false;
  }
  return (
    e.name === "ZodError" ||
    msg.includes("invalid plugin timeline kind") ||
    msg.includes("validation") ||
    msg.includes("schema") ||
    msg.includes("permission denied") ||
    msg.includes("forbidden") ||
    msg.includes("unauthorized") ||
    msg.includes("unsupported") ||
    msg.includes("agent not found") ||
    msg.includes("invalid_") ||
    e.code === "ERR_INVALID_ARG_VALUE" ||
    e.code === 400 ||
    e.code === 403 ||
    e.code === 404 ||
    e.code === 422
  );
}

/** 识别旧宿主/旧 SDK（如 @getpaseo/client 0.18.1）拒绝无代理来源 queue 排队的明确错误 */
export function isNonAgentQueueUnsupportedError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return (
    message.includes("sourceAgentId") ||
    message.includes("nonAgentMessageQueue") ||
    message.includes('activeTurnBehavior "queue" needs') ||
    message.includes("queue a message behind a running turn without an agent sender")
  );
}

export class AssistantLabEngine {
  private readonly store: AssistantLabStore;
  private hostId: string;
  private readonly hasExplicitHostId: boolean;
  private readonly notifications: Pick<PluginNotifications, "send"> | null;
  private readonly getPaseo: () => LabPaseoLike | null;
  private readonly now: () => Date;
  private readonly logger: Pick<Console, "info" | "warn" | "error">;
  private readonly listeners = new Set<(state: LabPublicState) => void>();
  private readonly inFlightDedupKeys = new Set<string>();
  private readonly matterQueues = new Map<string, Promise<void>>();
  private readonly unconfirmedDeliveries = new Map<string, PendingUnconfirmedPayload>();
  private readonly observedHostAgents = new Map<string, VerifiedHostAgentInfo>();
  private readonly v1: V1ActionCoordinator;

  constructor(options: AssistantLabEngineOptions) {
    this.store = options.store;
    const explicitHostId = options.hostId?.trim();
    if (explicitHostId) {
      this.hostId = explicitHostId;
      this.hasExplicitHostId = true;
    } else {
      const snap = this.store.snapshot();
      // 无显式/环境 hostId 时同步恢复持久化权威宿主标识，避免重启后先读默认标签导致分裂
      this.hostId = snap.hostId?.trim() || snap.binding?.hostId?.trim() || "isolated-lab";
      this.hasExplicitHostId = false;
    }
    this.notifications = options.notifications ?? null;
    this.getPaseo = options.getPaseo;
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? console;
    const isolatedDir =
      options.isolatedDataDir?.trim() || path.dirname(this.store.getFilePath());
    const actionTools =
      options.actionTools ??
      createDefaultActionToolRegistry({ isolatedDataDir: isolatedDir });
    const analyzer = options.analyzer ?? new DeterministicEvidenceAnalyzer();
    this.v1 = new V1ActionCoordinator({
      store: this.store,
      notifications: this.notifications,
      analyzer,
      actionTools,
      isolatedDataDir: isolatedDir,
      logger: this.logger,
      host: {
        getHostId: () => this.hostId,
        now: () => this.now(),
        enqueueMatter: (matterId, fn) => this.enqueueV1Matter(matterId, fn),
        getPaseo: () => this.getPaseo(),
        verifyCurrentBindingLive: (agentId) =>
          this.verifyCurrentBindingLive(agentId),
        getPublicState: (filterAgentId) => this.getPublicState(filterAgentId),
        emitChange: () => this.emitChange(),
        pushAudit: (log, entry) => this.pushAudit(log, entry),
      },
    });
  }

  /** 仅在无显式宿主 ID 且尚未固化权威 hostId/绑定时允许采用 settings hostLabel，防止运行中或重启后分裂 hostId */
  setHostId(hostId: string): void {
    const trimmed = hostId.trim();
    if (!trimmed || trimmed === this.hostId || this.hasExplicitHostId) return;
    const snap = this.store.snapshot();
    if (snap.hostId || snap.binding) {
      return;
    }
    this.hostId = trimmed;
    this.emitChange();
  }

  getHostId(): string {
    return this.hostId;
  }

  isPaseoReady(): boolean {
    return this.getPaseo() !== null;
  }

  /** 记录来自宿主生命周期 Hook 的权威处理者元数据（不信任显示名或前端申报 provider） */
  observeHostAgent(agent: LabHostAgentSnapshotLike): void {
    const id = agent.id?.trim();
    const provider = agent.provider?.trim();
    if (!id || !provider) return;
    const prev = this.observedHostAgents.get(id);
    const handlerKey = buildHandlerKey({
      provider,
      runtimeProvider: agent.runtimeInfo?.provider,
      persistenceProvider: agent.persistence?.provider,
    });
    const handlerSessionId = agent.persistence?.sessionId?.trim() || undefined;
    const nextInfo: VerifiedHostAgentInfo = {
      id,
      provider,
      workspaceId: agent.workspaceId?.trim() || prev?.workspaceId,
      title: typeof agent.title === "string" ? agent.title.trim() : prev?.title,
      handlerKey,
      handlerSessionId:
        handlerSessionId ?? (prev?.handlerKey === handlerKey ? prev.handlerSessionId : undefined),
      identitySource: prev?.identitySource === "host_verified" && prev.handlerKey === handlerKey
        ? "host_verified"
        : "hook_observed",
    };
    this.observedHostAgents.set(id, nextInfo);

    // 宿主生命周期钩子一旦确认当前绑定会话的处理者变更，立即原子撤权、失效旧绑定并推送订阅以清空旧输入，
    // 不等待下一次追问/重绑；防止在途旧回执落盘或恢复有效授权
    const snap = this.store.snapshot();
    if (
      snap.binding &&
      snap.binding.hostId === this.hostId &&
      snap.binding.agentId === id &&
      !this.doesVerifiedHostMatchBinding(snap.binding, nextInfo)
    ) {
      let revoked = false;
      this.store.update((draft) => {
        if (
          draft.binding &&
          draft.binding.hostId === this.hostId &&
          draft.binding.agentId === id &&
          !this.doesVerifiedHostMatchBinding(draft.binding, nextInfo)
        ) {
          revoked = true;
          this.extractContinuableAndRevokeBinding(draft, draft.binding, this.hostId);
          draft.binding = null;
          this.pushAudit(draft.auditLog, {
            at: this.now().toISOString(),
            kind: "session_bound",
            hostId: this.hostId,
            agentId: id,
            matterId: "",
            evidenceVersion: 0,
            detail: "宿主生命周期事件检测到当前绑定会话的处理者身份已变更，已立即撤销旧绑定与旧授权",
          });
        }
      });
      if (revoked) {
        this.emitChange();
      }
    }
  }

  private resolveHostAgentIdentitySync(
    agentId: string,
    paseoOverride?: LabPaseoLike | null,
  ):
    | { readonly status: "verified"; readonly agent: VerifiedHostAgentInfo }
    | { readonly status: "unavailable" }
    | { readonly status: "needs_refresh"; readonly refresh: NonNullable<LabAgentHandleLike["refresh"]> } {
    const paseo = paseoOverride ?? this.getPaseo();
    const ref = paseo?.agents.ref(agentId);
    if (typeof ref?.refresh === "function") {
      return { status: "needs_refresh", refresh: ref.refresh.bind(ref) };
    }
    const observed = this.observedHostAgents.get(agentId);
    if (observed) {
      return { status: "verified", agent: observed };
    }
    return { status: "unavailable" };
  }

  private async fetchHostAgentIdentity(
    agentId: string,
    refresh: NonNullable<LabAgentHandleLike["refresh"]>,
  ): Promise<
    | { readonly status: "verified"; readonly agent: VerifiedHostAgentInfo }
    | { readonly status: "failed"; readonly reason: string }
  > {
    try {
      const fetched = await refresh();
      const agent = fetched?.agent;
      if (!agent || agent.id !== agentId) {
        return {
          status: "failed",
          reason: `宿主未返回目标会话 ${agentId} 的有效快照，已拒绝盲信前端身份`,
        };
      }
      const provider = agent.provider?.trim();
      if (!provider) {
        return {
          status: "failed",
          reason: `宿主快照缺少处理者 provider，已拒绝绑定会话 ${agentId}`,
        };
      }
      const verified: VerifiedHostAgentInfo = {
        id: agent.id,
        provider,
        workspaceId: agent.workspaceId?.trim() || undefined,
        title: typeof agent.title === "string" ? agent.title.trim() : undefined,
        handlerKey: buildHandlerKey({
          provider,
          runtimeProvider: agent.runtimeInfo?.provider,
          persistenceProvider: agent.persistence?.provider,
        }),
        handlerSessionId: agent.persistence?.sessionId?.trim() || undefined,
        identitySource: "host_verified",
      };
      this.observedHostAgents.set(agentId, verified);
      return { status: "verified", agent: verified };
    } catch (err) {
      return {
        status: "failed",
        reason: `向宿主核实会话处理者身份失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async resolveHostAgentIdentity(
    agentId: string,
    paseoOverride?: LabPaseoLike | null,
  ): Promise<
    | { readonly status: "verified"; readonly agent: VerifiedHostAgentInfo }
    | { readonly status: "failed"; readonly reason: string }
    | { readonly status: "unavailable" }
  > {
    const syncCheck = this.resolveHostAgentIdentitySync(agentId, paseoOverride);
    if (syncCheck.status === "needs_refresh") {
      return this.fetchHostAgentIdentity(agentId, syncCheck.refresh);
    }
    return syncCheck;
  }

  private doesVerifiedHostMatchBinding(
    binding: SessionBinding,
    verified: VerifiedHostAgentInfo,
  ): boolean {
    if (binding.agentId !== verified.id) return false;
    const bindingHandlerKey = resolveBindingHandlerKey(binding);
    if (bindingHandlerKey !== verified.handlerKey) return false;
    if (
      binding.handlerSessionId &&
      verified.handlerSessionId &&
      binding.handlerSessionId !== verified.handlerSessionId
    ) {
      return false;
    }
    return true;
  }

  subscribe(listener: (state: LabPublicState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * 构造按当前会话严格隔离的公开状态视图：
   * - 绝不向新助手 B 暴露旧助手 A 的 MatterRecord（含原始邮件/人名）、授权记录、历史投递键或审计明细；
   * - 仅向新助手 B 暴露经脱敏的最小事项续办摘要（continuableMatters）与重新授权入口。
   */
  getPublicState(filterAgentId?: string): LabPublicState {
    const snap = this.store.snapshot();
    const activeBinding =
      snap.binding?.hostId === this.hostId ? snap.binding : null;
    const effectiveAgentId =
      filterAgentId?.trim() || activeBinding?.agentId || null;
    const isViewingBoundAgent = Boolean(
      effectiveAgentId && activeBinding?.agentId === effectiveAgentId,
    );
    const activeHandlerKey =
      isViewingBoundAgent && activeBinding
        ? resolveBindingHandlerKey(activeBinding)
        : null;
    const visibleHandlerKey =
      activeHandlerKey ??
      (effectiveAgentId
        ? (this.observedHostAgents.get(effectiveAgentId)?.handlerKey ?? null)
        : null);

    const allMatters = Object.values(snap.matters).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
    const matters = effectiveAgentId
      ? allMatters.filter((m) => {
          if (m.hostId !== this.hostId || m.agentId !== effectiveAgentId) return false;
          if (visibleHandlerKey === null) return true;
          return resolveMatterHandlerKey(m) === visibleHandlerKey;
        })
      : [];

    const authorizations = effectiveAgentId
      ? Object.values(snap.authorizations).filter((a) => {
          if (a.hostId !== this.hostId || a.agentId !== effectiveAgentId) return false;
          if (visibleHandlerKey === null) return true;
          return resolveAuthHandlerKey(a) === visibleHandlerKey;
        })
      : [];

    const scopePrefix = effectiveAgentId
      ? `${this.hostId}::${effectiveAgentId}::`
      : null;
    const deliveredKeys = scopePrefix
      ? snap.deliveredKeys.filter((k) => k.startsWith(scopePrefix))
      : [];

    const unconfirmedByKey = new Map<string, UnconfirmedDelivery>();
    for (const item of Object.values(snap.pendingDeliveries)) {
      if (
        effectiveAgentId &&
        item.hostId === this.hostId &&
        item.agentId === effectiveAgentId &&
        (visibleHandlerKey === null || item.handlerKey === visibleHandlerKey)
      ) {
        unconfirmedByKey.set(item.dedupKey, {
          dedupKey: item.dedupKey,
          hostId: item.hostId,
          agentId: item.agentId,
          matterId: item.matterId,
          evidenceVersion: item.evidenceVersion,
          cardId: item.cardId,
          timelineSeq: item.timelineSeq,
          appendedAt: item.recordedAt,
          persistError: item.persistError || "等待重启核对",
          status: item.status,
          ...(item.reconcileGap ? { reconcileGap: item.reconcileGap } : {}),
        });
      }
    }
    for (const item of this.unconfirmedDeliveries.values()) {
      if (
        effectiveAgentId &&
        item.record.hostId === this.hostId &&
        item.record.agentId === effectiveAgentId &&
        (visibleHandlerKey === null || item.handlerKey === visibleHandlerKey)
      ) {
        unconfirmedByKey.set(item.record.dedupKey, item.record);
      }
    }
    const unconfirmedDeliveries = [...unconfirmedByKey.values()];

    const ownedByMatterId = new Map(matters.map((m) => [m.matterId, m]));
    const continuableMatters: ContinuableMatter[] = isViewingBoundAgent
      ? Object.values(snap.continuableMatters)
          .filter((cm) => {
            if (cm.hostId && cm.hostId !== this.hostId) return false;
            const owned = ownedByMatterId.get(cm.matterId);
            if (!owned) return true;
            if (owned.status === "dismissed") return false;
            if (cm.evidenceVersion > owned.latestEvidenceVersion) return true;
            if (
              owned.latestCard.bindingGeneration !== undefined &&
              owned.latestCard.bindingGeneration !== snap.bindingGeneration
            ) {
              return true;
            }
            return false;
          })
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      : [];

    const rawFocusedTarget =
      snap.focusedTarget &&
      effectiveAgentId &&
      snap.focusedTarget.hostId === this.hostId &&
      snap.focusedTarget.agentId === effectiveAgentId
        ? snap.focusedTarget
        : null;
    const focusedTarget = rawFocusedTarget
      ? {
          ...rawFocusedTarget,
          consumed: Boolean(
            rawFocusedTarget.consumed ||
              snap.consumedFocusIds.includes(rawFocusedTarget.focusId),
          ),
        }
      : null;

    const recentAudit = snap.auditLog
      .filter((entry) => {
        if (entry.hostId && entry.hostId !== this.hostId) return false;
        if (entry.agentId === "") return true;
        if (effectiveAgentId === null || entry.agentId !== effectiveAgentId) {
          return false;
        }
        if (visibleHandlerKey !== null) {
          if (entry.handlerKey) return entry.handlerKey === visibleHandlerKey;
          return snap.bindingGeneration <= 1;
        }
        return true;
      })
      .slice(-30);

    const v1Slices = this.v1.getV1PublicSlices(
      snap,
      effectiveAgentId,
      visibleHandlerKey,
    );

    return {
      enabled: snap.enabled,
      notificationsEnabled: snap.notificationsEnabled,
      hostId: this.hostId,
      bindingGeneration: snap.bindingGeneration,
      binding: activeBinding,
      matters,
      continuableMatters,
      authorizations,
      deliveredKeys,
      unconfirmedDeliveries,
      focusedTarget,
      recentAudit,
      v1Matters: v1Slices.v1Matters,
      standingRules: v1Slices.standingRules,
      sidebarSummary: v1Slices.sidebarSummary,
    };
  }

  setEnabled(enabled: boolean, notificationsEnabled?: boolean): LabPublicState {
    const nowIso = this.now().toISOString();
    this.store.update((draft) => {
      draft.enabled = enabled;
      if (typeof notificationsEnabled === "boolean") {
        draft.notificationsEnabled = notificationsEnabled;
      }
      if (!enabled) {
        // 停用时递增授权代次并撤销所有活跃授权与长期委托规则，阻断任何在途回执复活旧授权
        draft.authRevision += 1;
        for (const authKey of Object.keys(draft.authorizations)) {
          const auth = draft.authorizations[authKey];
          if (auth && auth.authorized) {
            draft.authorizations[authKey] = {
              ...auth,
              authorized: false,
              grantedAt: null,
            };
          }
        }
        this.v1.revokeStandingRulesInDraft(draft);
      }
      this.pushAudit(draft.auditLog, {
        at: nowIso,
        kind: "enabled_changed",
        hostId: this.hostId,
        agentId: "",
        matterId: "",
        evidenceVersion: 0,
        detail: `enabled=${enabled}, notificationsEnabled=${draft.notificationsEnabled}`,
      });
    });
    return this.emitChange();
  }

  /** 绑定会话并向宿主核实处理者身份（若宿主支持 refresh 则拒绝盲信前端 provider 或显示名） */
  async bindSessionWithHostVerification(
    input: {
      readonly hostId?: string;
      readonly agentId: string;
      readonly workspaceId: string;
      readonly agentTitle?: string;
      readonly provider?: string;
    },
    paseoOverride?: LabPaseoLike | null,
  ): Promise<{
    readonly state: LabPublicState;
    readonly switchedFromAgentId: string | null;
    readonly clearedPreviousAuthorizations: boolean;
  }> {
    const verification = await this.resolveHostAgentIdentity(
      input.agentId,
      paseoOverride,
    );
    if (verification.status === "failed") {
      throw new Error(verification.reason);
    }
    if (verification.status === "verified") {
      return this.bindSession(
        {
          ...input,
          workspaceId: verification.agent.workspaceId || input.workspaceId,
          agentTitle: verification.agent.title ?? input.agentTitle,
          provider: verification.agent.provider,
        },
        verification.agent,
      );
    }
    return this.bindSession(input);
  }

  private extractContinuableAndRevokeBinding(
    draft: PersistedLabState,
    prevBinding: SessionBinding,
    targetHostId: string = prevBinding.hostId,
  ): boolean {
    const prevHostId = prevBinding.hostId;
    const prevAgentId = prevBinding.agentId;
    const prevHandlerKey = resolveBindingHandlerKey(prevBinding);
    const sameHost = prevHostId === targetHostId;
    let clearedPreviousAuthorizations = false;

    draft.bindingGeneration += 1;
    draft.authRevision += 1;
    this.v1.revokeStandingRulesInDraft(draft, {
      hostId: prevHostId,
      agentId: prevAgentId,
    });

    // 1) 撤销旧绑定下所有活跃授权，绝不向新会话/新处理者迁移授权、原文、人名、历史或草稿
    for (const authKey of Object.keys(draft.authorizations)) {
      const auth = draft.authorizations[authKey];
      if (
        auth &&
        auth.hostId === prevHostId &&
        auth.agentId === prevAgentId &&
        auth.authorized
      ) {
        draft.authorizations[authKey] = {
          ...auth,
          authorized: false,
          grantedAt: null,
        };
        clearedPreviousAuthorizations = true;
      }
    }

    // 2) 仅在同一权威宿主内为非忽略事项提炼最小脱敏续办摘要；不同真实宿主绝不串用
    if (sameHost) {
      for (const rec of Object.values(draft.matters)) {
        if (rec.hostId !== prevHostId || rec.agentId !== prevAgentId) continue;
        const recHandlerKey = resolveMatterHandlerKey(rec);
        if (recHandlerKey && recHandlerKey !== prevHandlerKey) continue;
        const existingContinuable = draft.continuableMatters[rec.matterId];
        if (rec.status === "dismissed") {
          if (
            !existingContinuable ||
            rec.latestEvidenceVersion >= existingContinuable.evidenceVersion
          ) {
            delete draft.continuableMatters[rec.matterId];
          }
          continue;
        }
        const candidate: ContinuableMatter = {
          hostId: prevHostId,
          matterId: rec.matterId,
          projectLabel: rec.latestCard.projectLabel,
          issueRef: rec.latestCard.issueRef,
          title: rec.latestCard.title,
          evidenceVersion: rec.latestEvidenceVersion,
          authorizedSummary: rec.latestCard.authorizedSummary,
          hasVerifiableEvidence:
            rec.latestCard.evidenceItems.length > 0 &&
            rec.latestCard.authorizedSummary.trim().length > 0,
          status: rec.status,
          requiresReauthorization: true,
          updatedAt: rec.updatedAt,
        };
        if (shouldReplaceContinuableMatter(existingContinuable, candidate)) {
          draft.continuableMatters[rec.matterId] = candidate;
        }
      }
    }

    if (
      draft.focusedTarget?.hostId === prevHostId &&
      draft.focusedTarget?.agentId === prevAgentId
    ) {
      draft.focusedTarget = null;
    }

    return clearedPreviousAuthorizations;
  }

  bindSession(
    input: {
      readonly hostId?: string;
      readonly agentId: string;
      readonly workspaceId: string;
      readonly agentTitle?: string;
      readonly provider?: string;
    },
    verifiedHost?: VerifiedHostAgentInfo,
  ): {
    readonly state: LabPublicState;
    readonly switchedFromAgentId: string | null;
    readonly clearedPreviousAuthorizations: boolean;
  } {
    const nowIso = this.now().toISOString();
    // 严格以服务端权威 hostId 为唯一事实源，避免斜杠命令与胶囊弹窗传入不同 hostId 导致去重键分裂
    const targetHostId = this.hostId;
    const effectiveVerified =
      verifiedHost ?? this.observedHostAgents.get(input.agentId) ?? null;
    const nextProvider =
      effectiveVerified?.provider || input.provider?.trim() || "unknown";
    const nextHandlerKey =
      effectiveVerified?.handlerKey || buildHandlerKey({ provider: nextProvider });
    const nextHandlerSessionId = effectiveVerified?.handlerSessionId;
    const nextIdentitySource = effectiveVerified?.identitySource ?? "unverified";
    const nextWorkspaceId =
      effectiveVerified?.workspaceId || input.workspaceId;
    const nextTitle =
      effectiveVerified?.title !== undefined
        ? effectiveVerified.title
        : (input.agentTitle?.trim() ?? "");

    let switchedFromAgentId: string | null = null;
    let clearedPreviousAuthorizations = false;

    this.store.update((draft) => {
      const prevBinding = draft.binding;
      const prevHandlerKey = prevBinding
        ? resolveBindingHandlerKey(prevBinding)
        : null;
      const isSameHandlerSession =
        !prevBinding?.handlerSessionId ||
        !nextHandlerSessionId ||
        prevBinding.handlerSessionId === nextHandlerSessionId;
      const isSameBinding =
        prevBinding !== null &&
        prevBinding.hostId === targetHostId &&
        prevBinding.agentId === input.agentId &&
        prevHandlerKey === nextHandlerKey &&
        isSameHandlerSession;

      if (prevBinding && !isSameBinding) {
        switchedFromAgentId = prevBinding.agentId;
        clearedPreviousAuthorizations = this.extractContinuableAndRevokeBinding(
          draft,
          prevBinding,
          targetHostId,
        );
      } else if (!prevBinding) {
        draft.bindingGeneration += 1;
        draft.authRevision += 1;
      }
      if (!this.hasExplicitHostId && !draft.hostId) {
        draft.hostId = targetHostId;
      }

      const preservedSessionId =
        isSameBinding
          ? (nextHandlerSessionId ?? prevBinding?.handlerSessionId)
          : nextHandlerSessionId;
      const preservedSource =
        isSameBinding && prevBinding?.identitySource === "host_verified"
          ? "host_verified"
          : nextIdentitySource;

      draft.binding = {
        hostId: targetHostId,
        agentId: input.agentId,
        workspaceId: nextWorkspaceId,
        agentTitle: nextTitle,
        provider: nextProvider,
        handlerKey: nextHandlerKey,
        ...(preservedSessionId ? { handlerSessionId: preservedSessionId } : {}),
        identitySource: preservedSource,
        boundAt: nowIso,
      };

      this.pushAudit(draft.auditLog, {
        at: nowIso,
        kind: "session_bound",
        hostId: targetHostId,
        agentId: input.agentId,
        handlerKey: nextHandlerKey,
        matterId: "",
        evidenceVersion: 0,
        detail: switchedFromAgentId
          ? `已切换绑定至当前隔离会话（provider=${draft.binding.provider}，旧绑定授权已撤销且未迁移原文、历史或草稿）`
          : `已显式绑定隔离测试会话（provider=${draft.binding.provider}）`,
      });
    });

    const state = this.emitChange();
    return { state, switchedFromAgentId, clearedPreviousAuthorizations };
  }

  async ingestSyntheticEvent(
    input: IngestSyntheticEventInput,
  ): Promise<IngestSyntheticEventResult> {
    const snap = this.store.snapshot();
    const matterId =
      input.matterId?.trim() || defaultMatterIdForEvent(input.eventType);
    const evidenceVersion =
      input.evidenceVersion ?? defaultEvidenceVersionForEvent(input.eventType);
    // 未启用、未在当前宿主绑定或目标会话不匹配时直接进入 unlocked 分支返回拦截原因，无需排队
    const activeBinding =
      snap.binding?.hostId === this.hostId ? snap.binding : null;
    if (
      !snap.enabled ||
      !activeBinding ||
      (input.targetAgentId && input.targetAgentId !== activeBinding.agentId)
    ) {
      return this.ingestSyntheticEventUnlocked(input);
    }

    const binding = activeBinding;
    const handlerKey = resolveBindingHandlerKey(binding);
    const dedupKey = buildDeliveryDedupKey({
      hostId: binding.hostId,
      agentId: binding.agentId,
      matterId,
      evidenceVersion,
    });
    // 同键并发在途快路径：直接去重，不等待前序相同 append 完成
    if (this.inFlightDedupKeys.has(dedupKey)) {
      return {
        status: "deduplicated",
        dedupKey,
        cardId: null,
        timelineSeq: null,
        notificationStatus: "skipped",
        reason: `相同事件正在投递中，已并发去重（${dedupKey}）`,
        state: this.getPublicState(),
      };
    }

    // 按 host + agent + handlerKey + matter 串行消费事件，防一次 watching 订阅并发触发多版本重复跟进，且不锁死无关事项
    const queueKey = buildHandlerMatterScopeKey({
      hostId: binding.hostId,
      agentId: binding.agentId,
      handlerKey,
      matterId,
    });
    const prev = this.matterQueues.get(queueKey);
    const execute = () => this.ingestSyntheticEventUnlocked(input);
    const runPromise = prev ? prev.then(execute, execute) : execute();
    const tailPromise = runPromise.then(
      () => undefined,
      () => undefined,
    );
    this.matterQueues.set(queueKey, tailPromise);
    try {
      return await runPromise;
    } finally {
      if (this.matterQueues.get(queueKey) === tailPromise) {
        this.matterQueues.delete(queueKey);
      }
    }
  }

  private async ingestSyntheticEventUnlocked(
    input: IngestSyntheticEventInput,
  ): Promise<IngestSyntheticEventResult> {
    const nowIso = this.now().toISOString();
    const snap = this.store.snapshot();
    const matterId =
      input.matterId?.trim() || defaultMatterIdForEvent(input.eventType);
    const evidenceVersion =
      input.evidenceVersion ?? defaultEvidenceVersionForEvent(input.eventType);

    if (!snap.enabled) {
      this.store.update((draft) => {
        this.pushAudit(draft.auditLog, {
          at: nowIso,
          kind: "event_blocked_disabled",
          hostId: this.hostId,
          agentId: draft.binding?.hostId === this.hostId ? draft.binding.agentId : "",
          matterId,
          evidenceVersion,
          detail: "实验插件处于默认停用状态，未投递任何卡片或通知",
        });
      });
      return {
        status: "blocked_disabled",
        dedupKey: null,
        cardId: null,
        timelineSeq: null,
        notificationStatus: "skipped",
        reason: "实验插件当前为停用状态，请先显式开启",
        state: this.emitChange(),
      };
    }

    if (!snap.binding || snap.binding.hostId !== this.hostId) {
      return {
        status: "blocked_unbound",
        dedupKey: null,
        cardId: null,
        timelineSeq: null,
        notificationStatus: "skipped",
        reason: snap.binding
          ? "当前持久化绑定属于其他宿主，尚未在当前宿主显式重新绑定，禁止投递或沿用旧宿主去重空间"
          : "尚未显式绑定隔离测试会话，禁止自动向未绑定会话投递",
        state: this.getPublicState(),
      };
    }

    if (input.targetAgentId && input.targetAgentId !== snap.binding.agentId) {
      return {
        status: "blocked_target_mismatch",
        dedupKey: null,
        cardId: null,
        timelineSeq: null,
        notificationStatus: "skipped",
        reason: `目标会话 ${input.targetAgentId} 与当前绑定会话 ${snap.binding.agentId} 不一致，已阻止错投`,
        state: this.getPublicState(),
      };
    }

    const binding = snap.binding;
    const handlerKey = resolveBindingHandlerKey(binding);
    const syncHostCheck = this.resolveHostAgentIdentitySync(binding.agentId);
    const hostCheck =
      syncHostCheck.status === "needs_refresh"
        ? await this.fetchHostAgentIdentity(binding.agentId, syncHostCheck.refresh)
        : syncHostCheck;
    if (hostCheck.status === "failed") {
      return {
        status: "blocked_unbound",
        dedupKey: null,
        cardId: null,
        timelineSeq: null,
        notificationStatus: "skipped",
        reason: hostCheck.reason,
        state: this.getPublicState(),
      };
    }
    if (
      hostCheck.status === "verified" &&
      !this.doesVerifiedHostMatchBinding(binding, hostCheck.agent)
    ) {
      this.store.update((draft) => {
        if (
          draft.binding &&
          draft.binding.hostId === this.hostId &&
          draft.binding.agentId === binding.agentId
        ) {
          this.extractContinuableAndRevokeBinding(draft, draft.binding, this.hostId);
          draft.binding = null;
        }
        this.pushAudit(draft.auditLog, {
          at: nowIso,
          kind: "session_bound",
          hostId: binding.hostId,
          agentId: binding.agentId,
          matterId,
          evidenceVersion,
          detail: "检测到宿主处理者身份已变更，已撤销旧授权并阻止投递，请重新绑定",
        });
      });
      return {
        status: "blocked_unbound",
        dedupKey: null,
        cardId: null,
        timelineSeq: null,
        notificationStatus: "skipped",
        reason: "检测到宿主处理者身份已变化，已撤销旧授权并清除绑定，请先重新绑定会话",
        state: this.emitChange(),
      };
    }

    const dedupKey = buildDeliveryDedupKey({
      hostId: binding.hostId,
      agentId: binding.agentId,
      matterId,
      evidenceVersion,
    });

    // 0) 已写盘待确认意图或同进程落盘失败记录：绝不盲重放 timeline.append
    const memPending = this.unconfirmedDeliveries.get(dedupKey);
    const diskPending = snap.pendingDeliveries[dedupKey];
    if (memPending || diskPending) {
      if (this.inFlightDedupKeys.has(dedupKey)) {
        return {
          status: "deduplicated",
          dedupKey,
          cardId: memPending?.record.cardId ?? diskPending?.cardId ?? null,
          timelineSeq: memPending?.record.timelineSeq ?? diskPending?.timelineSeq ?? null,
          notificationStatus: "skipped",
          reason: `待确认投递正在核对对账中，已并发拦截重复处理（${dedupKey}）`,
          state: this.getPublicState(),
        };
      }
      this.inFlightDedupKeys.add(dedupKey);
      try {
        if (
          memPending &&
          memPending.record.status === "appended_unconfirmed" &&
          memPending.record.timelineSeq !== null
        ) {
          try {
            this.commitDeliveredRecord(memPending, { isReconcile: true });
            this.unconfirmedDeliveries.delete(dedupKey);
            return {
              status: "deduplicated",
              dedupKey,
              cardId: memPending.record.cardId,
              timelineSeq: memPending.record.timelineSeq,
              notificationStatus: "skipped",
              reason: `此前未确认投递（seq=${memPending.record.timelineSeq}）已补写落盘并去重，未重复追加卡片`,
              state: this.emitChange(),
            };
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            this.unconfirmedDeliveries.set(dedupKey, {
              ...memPending,
              record: {
                ...memPending.record,
                persistError: errMsg,
              },
            });
            return {
              status: "persisted_unconfirmed",
              dedupKey,
              cardId: memPending.record.cardId,
              timelineSeq: memPending.record.timelineSeq,
              notificationStatus: "skipped",
              reason: `该事件已追加至时间线（seq=${memPending.record.timelineSeq}）但写盘仍失败（${errMsg}），已拦截盲重放`,
              state: this.emitChange(),
            };
          }
        }
        const pendingToReconcile: PendingDeliveryIntent =
          diskPending ?? {
            dedupKey,
            hostId: memPending!.record.hostId,
            agentId: memPending!.record.agentId,
            matterId: memPending!.record.matterId,
            evidenceVersion: memPending!.record.evidenceVersion,
            handlerKey: memPending!.handlerKey,
            scopeKey: memPending!.scopeKey,
            cardId: memPending!.record.cardId,
            card: memPending!.card,
            nextStatus: memPending!.nextStatus,
            preBindingGen: memPending!.preBindingGen,
            status: memPending!.record.status ?? "unknown_receipt",
            timelineSeq: memPending!.record.timelineSeq,
            recordedAt: memPending!.record.appendedAt,
            persistError: memPending!.record.persistError,
          };
        return await this.reconcilePendingDelivery(pendingToReconcile);
      } finally {
        this.inFlightDedupKeys.delete(dedupKey);
      }
    }

    // 1) 并发在途去重锁：防止首次 timeline.append 在途时重放二次追加
    if (this.inFlightDedupKeys.has(dedupKey)) {
      return {
        status: "deduplicated",
        dedupKey,
        cardId: null,
        timelineSeq: null,
        notificationStatus: "skipped",
        reason: `相同事件正在投递中，已并发去重（${dedupKey}）`,
        state: this.getPublicState(),
      };
    }

    // 2) 持久化去重：按 host + agent + matter + evidenceVersion
    if (snap.deliveredKeys.includes(dedupKey)) {
      this.store.update((draft) => {
        this.pushAudit(draft.auditLog, {
          at: nowIso,
          kind: "event_deduplicated",
          hostId: binding.hostId,
          agentId: binding.agentId,
          matterId,
          evidenceVersion,
          detail: `命中持久化去重键 ${dedupKey}，不重复投递卡片或通知`,
        });
      });
      return {
        status: "deduplicated",
        dedupKey,
        cardId: null,
        timelineSeq: null,
        notificationStatus: "skipped",
        reason: `重复事件已去重（${dedupKey}）`,
        state: this.emitChange(),
      };
    }

    const scopeKey = buildHandlerMatterScopeKey({
      hostId: binding.hostId,
      agentId: binding.agentId,
      handlerKey,
      matterId,
    });
    const existingMatter = snap.matters[scopeKey] ?? null;

    // 2.5) 同一事项若存在其他版本的待确认/未落盘意图，阻断新发布跟进防止一次 watching 重复消费
    if (input.eventType === "release_v1_9_includes_42") {
      const otherPending =
        Object.values(snap.pendingDeliveries).find(
          (p) =>
            p.scopeKey === scopeKey &&
            p.dedupKey !== dedupKey &&
            p.nextStatus === "followed_up",
        ) ?? null;
      const otherMem =
        [...this.unconfirmedDeliveries.values()].find(
          (p) =>
            p.scopeKey === scopeKey &&
            p.record.dedupKey !== dedupKey &&
            p.nextStatus === "followed_up",
        ) ?? null;
      if (otherPending || otherMem) {
        const pendingCardId = otherPending?.cardId ?? otherMem?.record.cardId ?? null;
        return {
          status: "persisted_unconfirmed",
          dedupKey,
          cardId: pendingCardId,
          timelineSeq: null,
          notificationStatus: "skipped",
          reason: `同事项已存在未确认跟进意图（card=${pendingCardId}），已拦截后续版本以防单次订阅重复跟进`,
          state: this.getPublicState(),
        };
      }
    }

    // 3) 忽略后不打扰：若该事项已被忽略，后续新版本合成事件静默记录，绝不投递卡片或通知
    if (existingMatter?.status === "dismissed") {
      this.store.update((draft) => {
        const rec = draft.matters[scopeKey];
        if (rec) {
          rec.suppressedFollowUps += 1;
          rec.updatedAt = nowIso;
        }
        this.pushAudit(draft.auditLog, {
          at: nowIso,
          kind: "event_suppressed_dismissed",
          hostId: binding.hostId,
          agentId: binding.agentId,
          matterId,
          evidenceVersion,
          detail: "用户已忽略该事项，新发布事件静默拦截，不打扰",
        });
      });
      return {
        status: "suppressed_dismissed",
        dedupKey,
        cardId: null,
        timelineSeq: null,
        notificationStatus: "skipped",
        reason: "该事项已被用户忽略，后续事件不再打扰",
        state: this.emitChange(),
      };
    }

    // 4) 实质跟进门禁：无前置事项记录或未订阅（非 watching）均拦截，不污染后续状态
    if (
      input.eventType === "release_v1_9_includes_42" &&
      (!existingMatter || existingMatter.status !== "watching")
    ) {
      this.store.update((draft) => {
        const rec = draft.matters[scopeKey];
        if (rec) {
          rec.suppressedFollowUps += 1;
          rec.updatedAt = nowIso;
        }
        this.pushAudit(draft.auditLog, {
          at: nowIso,
          kind: "event_suppressed_not_watching",
          hostId: binding.hostId,
          agentId: binding.agentId,
          matterId,
          evidenceVersion,
          detail: existingMatter
            ? `当前状态为 ${existingMatter.status}（未开启「发布时提醒我」），不主动打扰`
            : "当前会话尚无前置事项记录，已拦截直接到达的发布跟进事件",
        });
      });
      return {
        status: "suppressed_not_watching",
        dedupKey,
        cardId: null,
        timelineSeq: null,
        notificationStatus: "skipped",
        reason: existingMatter
          ? "当前未开启「发布时提醒我」，新发布事件未主动跟进"
          : "无前置事项记录，拦截直接到达的发布跟进事件",
        state: this.emitChange(),
      };
    }

    // 5) 严格版本单调递增：后到旧版本或同版本乱序事件不得倒退状态或污染后续跟进
    if (existingMatter && evidenceVersion <= existingMatter.latestEvidenceVersion) {
      this.store.update((draft) => {
        this.pushAudit(draft.auditLog, {
          at: nowIso,
          kind: "event_suppressed_stale_version",
          hostId: binding.hostId,
          agentId: binding.agentId,
          matterId,
          evidenceVersion,
          detail: `收到旧/非递增证据版本 v${evidenceVersion}（当前最新 v${existingMatter.latestEvidenceVersion}），已拦截防止状态倒退`,
        });
      });
      return {
        status: "suppressed_stale_version",
        dedupKey,
        cardId: null,
        timelineSeq: null,
        notificationStatus: "skipped",
        reason: `证据版本 v${evidenceVersion} 不大于当前最新版本 v${existingMatter.latestEvidenceVersion}，已拦截乱序事件`,
        state: this.emitChange(),
      };
    }

    const paseo = this.getPaseo();
    if (!paseo) {
      throw new Error(
        "Paseo 服务端句柄尚未就绪（paseoReady=false，请先通过客户端或 RPC 完成一次握手/绑定后再投递事件）",
      );
    }

    const card: AssistantLabCardData = {
      ...buildSyntheticCard({
        eventType: input.eventType,
        hostId: binding.hostId,
        agentId: binding.agentId,
        workspaceId: binding.workspaceId,
        matterId,
        evidenceVersion,
        nowIso,
      }),
      provider: binding.provider,
      handlerKey,
      bindingGeneration: snap.bindingGeneration,
    };

    const preBindingGen = snap.bindingGeneration;
    const nextStatus: "new" | "followed_up" =
      input.eventType === "release_v1_9_includes_42" ? "followed_up" : "new";

    const intent: PendingDeliveryIntent = {
      dedupKey,
      hostId: binding.hostId,
      agentId: binding.agentId,
      matterId,
      evidenceVersion,
      handlerKey,
      scopeKey,
      cardId: card.cardId,
      card,
      nextStatus,
      preBindingGen,
      status: "intent_recorded",
      timelineSeq: null,
      recordedAt: nowIso,
      persistError: "",
    };

    // 核心写前意图持久化：落盘失败立即终止，严禁零意图调用 timeline.append
    this.store.update((draft) => {
      draft.pendingDeliveries[dedupKey] = intent;
    });

    this.inFlightDedupKeys.add(dedupKey);
    let appended: { seq: number; epoch: string };
    try {
      // 核心原生后台投递：严格只调用 timeline.append，绝不调用 agent.send，不伪造用户消息或触发模型回合
      appended = await paseo.agents.ref(binding.agentId).timeline.append({
        type: "plugin",
        id: card.cardId,
        kind: ASSISTANT_LAB_CARD_KIND,
        version: ASSISTANT_LAB_CARD_VERSION,
        data: card as unknown as Record<string, unknown>,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (isExplicitAppendRejection(err)) {
        try {
          this.store.update((draft) => {
            delete draft.pendingDeliveries[dedupKey];
            this.pushAudit(draft.auditLog, {
              at: this.now().toISOString(),
              kind: "event_append_rejected",
              hostId: binding.hostId,
              agentId: binding.agentId,
              handlerKey,
              matterId,
              evidenceVersion,
              detail: `timeline.append 明确拒绝（已清除待确认意图，未写入卡片）：${errMsg}`,
            });
          });
        } catch (cleanupErr) {
          this.logger.warn("[paseo-assistant-lab] 清理明确拒绝意图写盘失败:", cleanupErr);
        }
        this.unconfirmedDeliveries.delete(dedupKey);
        return {
          status: "append_rejected",
          dedupKey,
          cardId: null,
          timelineSeq: null,
          notificationStatus: "skipped",
          reason: `timeline.append 明确拒绝，已清除待确认意图且未发送通知：${errMsg}`,
          state: this.emitChange(),
        };
      }
      // 非明确拒绝（超时/断连/未知异常）：视为回执不明，保留持久化意图并禁止盲重发
      const unknownRecord: UnconfirmedDelivery = {
        dedupKey,
        hostId: binding.hostId,
        agentId: binding.agentId,
        matterId,
        evidenceVersion,
        cardId: card.cardId,
        timelineSeq: null,
        appendedAt: nowIso,
        persistError: `回执不明：${errMsg}`,
        status: "unknown_receipt",
      };
      this.unconfirmedDeliveries.set(dedupKey, {
        record: unknownRecord,
        scopeKey,
        handlerKey,
        card,
        nextStatus,
        nowIso,
        preBindingGen,
      });
      try {
        this.store.update((draft) => {
          const cur = draft.pendingDeliveries[dedupKey];
          draft.pendingDeliveries[dedupKey] = {
            ...(cur ?? intent),
            status: "unknown_receipt",
            persistError: unknownRecord.persistError,
          };
          this.pushAudit(draft.auditLog, {
            at: this.now().toISOString(),
            kind: "event_append_unknown",
            hostId: binding.hostId,
            agentId: binding.agentId,
            handlerKey,
            matterId,
            evidenceVersion,
            detail: `timeline.append 回执不明（已保留待确认意图，禁止盲重发）：${errMsg}`,
          });
        });
      } catch (persistErr) {
        this.logger.warn("[paseo-assistant-lab] 回执不明状态更新落盘失败:", persistErr);
      }
      return {
        status: "persisted_unconfirmed",
        dedupKey,
        cardId: card.cardId,
        timelineSeq: null,
        notificationStatus: "skipped",
        reason: `timeline.append 回执不明（${errMsg}），已保留待确认意图并阻止盲重发`,
        state: this.emitChange(),
      };
    } finally {
      this.inFlightDedupKeys.delete(dedupKey);
    }

    let finalStatus: IngestSyntheticEventResult["status"] = "delivered";
    let shouldSendNotification = false;

    const pendingPayload: PendingUnconfirmedPayload = {
      record: {
        dedupKey,
        hostId: binding.hostId,
        agentId: binding.agentId,
        matterId,
        evidenceVersion,
        cardId: card.cardId,
        timelineSeq: appended.seq,
        appendedAt: nowIso,
        persistError: "",
        status: "appended_unconfirmed",
      },
      scopeKey,
      handlerKey,
      card,
      nextStatus,
      nowIso,
      preBindingGen,
    };

    try {
      const outcome = this.commitDeliveredRecord(pendingPayload);
      finalStatus = outcome.finalStatus;
      shouldSendNotification = outcome.shouldSendNotification;
    } catch (err) {
      // timeline.append 已成功但写盘失败：登记可核对未确认记录，禁止静默丢弃或后续盲重放
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        "[paseo-assistant-lab] timeline.append 已成功但状态持久化落盘失败:",
        errMsg,
      );
      this.unconfirmedDeliveries.set(dedupKey, {
        ...pendingPayload,
        record: {
          ...pendingPayload.record,
          persistError: errMsg,
          status: "appended_unconfirmed",
        },
      });
      return {
        status: "persisted_unconfirmed",
        dedupKey,
        cardId: card.cardId,
        timelineSeq: appended.seq,
        notificationStatus: "skipped",
        reason: `timeline.append 已成功（seq=${appended.seq}），但持久化落盘失败（${errMsg}），已登记未确认状态以防盲重放`,
        state: this.emitChange(),
      };
    }

    if (finalStatus !== "delivered") {
      return {
        status: finalStatus,
        dedupKey,
        cardId: card.cardId,
        timelineSeq: appended.seq,
        notificationStatus: "skipped",
        reason:
          finalStatus === "suppressed_dismissed"
            ? "投递在途期间用户已忽略该事项，以用户最新意愿为准，保留忽略状态且不发通知"
            : "投递在途期间已存在更新版本，保留最新状态且不发通知",
        state: this.emitChange(),
      };
    }

    // 6) 实验通知：按 host + agent + matter + evidenceVersion 作为去重键，携带 <=1024B 导航 data
    let notificationStatus: IngestSyntheticEventResult["notificationStatus"] =
      "skipped";
    if (shouldSendNotification && this.notifications) {
      try {
        const notifRes = await this.notifications.send({
          title: `余光实验 · ${card.eyebrow}`,
          body: `${card.title}（${card.projectLabel} ${card.issueRef}，本地演示）`,
          key: dedupKey,
          open: { type: "agent", agentId: binding.agentId },
          data: {
            hostId: binding.hostId,
            agentId: binding.agentId,
            workspaceId: binding.workspaceId,
            matterId,
            cardId: card.cardId,
            evidenceVersion,
          },
        });
        const rawStatus = (notifRes as { status?: string }).status ?? "sent";
        if (
          rawStatus === "sent" ||
          rawStatus === "suppressed" ||
          rawStatus === "deduplicated" ||
          rawStatus === "rate_limited"
        ) {
          notificationStatus = rawStatus;
        } else {
          notificationStatus = "sent";
        }
        try {
          this.store.update((draft) => {
            const auditKind =
              notificationStatus === "sent"
                ? "notification_sent"
                : notificationStatus === "suppressed"
                  ? "notification_suppressed"
                  : notificationStatus === "deduplicated"
                    ? "notification_deduplicated"
                    : "notification_rate_limited";
            this.pushAudit(draft.auditLog, {
              at: this.now().toISOString(),
              kind: auditKind,
              hostId: binding.hostId,
              agentId: binding.agentId,
              matterId,
              evidenceVersion,
              detail: `实验通知返回 status=${notificationStatus}`,
            });
          });
        } catch (auditErr) {
          this.logger.warn("[paseo-assistant-lab] 通知审计写盘失败:", auditErr);
        }
      } catch (err) {
        notificationStatus = "failed";
        this.logger.warn(
          "[paseo-assistant-lab] 实验通知发送失败（已降级，不影响卡片投递）:",
          err,
        );
        try {
          this.store.update((draft) => {
            this.pushAudit(draft.auditLog, {
              at: this.now().toISOString(),
              kind: "notification_failed",
              hostId: binding.hostId,
              agentId: binding.agentId,
              matterId,
              evidenceVersion,
              detail: err instanceof Error ? err.message : String(err),
            });
          });
        } catch {
          // 忽略次生审计写盘失败
        }
      }
    }

    return {
      status: "delivered",
      dedupKey,
      cardId: card.cardId,
      timelineSeq: appended.seq,
      notificationStatus,
      reason:
        nextStatus === "followed_up"
          ? "已主动跟进投递 v1.9 收录 #42 卡片"
          : "已后台投递初始提醒卡片",
      state: this.emitChange(),
    };
  }

  private async reconcilePendingDelivery(
    pending: PendingDeliveryIntent,
  ): Promise<IngestSyntheticEventResult> {
    const paseo = this.getPaseo();
    const timeline = paseo?.agents.ref(pending.agentId).timeline;
    const recordGap = (gapReason: string): IngestSyntheticEventResult => {
      const updatedRecord: UnconfirmedDelivery = {
        dedupKey: pending.dedupKey,
        hostId: pending.hostId,
        agentId: pending.agentId,
        matterId: pending.matterId,
        evidenceVersion: pending.evidenceVersion,
        cardId: pending.cardId,
        timelineSeq: pending.timelineSeq,
        appendedAt: pending.recordedAt,
        persistError: pending.persistError || gapReason,
        status: pending.status,
        reconcileGap: gapReason,
      };
      this.unconfirmedDeliveries.set(pending.dedupKey, {
        record: updatedRecord,
        scopeKey: pending.scopeKey,
        handlerKey: pending.handlerKey,
        card: pending.card,
        nextStatus: pending.nextStatus,
        nowIso: pending.recordedAt,
        preBindingGen: pending.preBindingGen,
      });
      try {
        this.store.update((draft) => {
          const cur = draft.pendingDeliveries[pending.dedupKey];
          if (cur) {
            cur.reconcileGap = gapReason;
          }
        });
      } catch {
        // 忽略磁盘仍只读时的缺口回写失败
      }
      return {
        status: "persisted_unconfirmed",
        dedupKey: pending.dedupKey,
        cardId: pending.cardId,
        timelineSeq: pending.timelineSeq,
        notificationStatus: "skipped",
        reason: gapReason,
        state: this.emitChange(),
      };
    };

    if (typeof timeline?.refetch !== "function") {
      return recordGap(
        `宿主未提供 timeline.refetch 核对能力（能力缺口），无法确认卡 ${pending.cardId} 是否已落入时间线，已阻止盲重发`,
      );
    }

    let cursor: LabAgentTimelineCursorLike | undefined;
    let foundSeq: number | null = null;
    let incompleteReason: string | null = null;
    const maxPages = 10;

    try {
      for (let page = 0; page < maxPages; page += 1) {
        const res = await timeline.refetch(
          cursor
            ? { direction: "before", cursor, limit: 100 }
            : { direction: "tail", limit: 100 },
        );
        if (res.error) {
          incompleteReason = `timeline.refetch 返回错误（${res.error}），无法核对卡 ${pending.cardId}，已阻止盲重发`;
          break;
        }
        const entries = res.entries ?? [];
        const matched = entries.find(
          (entry) =>
            entry.item.type === "plugin" &&
            entry.item.kind === ASSISTANT_LAB_CARD_KIND &&
            entry.item.id === pending.cardId,
        );
        if (matched) {
          foundSeq = matched.seqEnd ?? matched.seqStart;
          break;
        }
        if (res.gap || res.staleCursor) {
          incompleteReason = `时间线核对存在 ${res.gap ? "gap" : "staleCursor"} 缺口，无法排除卡 ${pending.cardId} 已写入，已阻止盲重发`;
          break;
        }
        if (!res.hasOlder || !res.startCursor) {
          break;
        }
        cursor = res.startCursor;
        if (page === maxPages - 1) {
          incompleteReason = `时间线核对达到 ${maxPages} 页上限仍未完成全量扫描，无法排除卡 ${pending.cardId} 已写入，已阻止盲重发`;
        }
      }
    } catch (err) {
      return recordGap(
        `调用 timeline.refetch 核对失败（${err instanceof Error ? err.message : String(err)}），无法确认卡 ${pending.cardId} 是否已写入，已阻止盲重发`,
      );
    }

    if (foundSeq !== null) {
      const payload: PendingUnconfirmedPayload = {
        record: {
          dedupKey: pending.dedupKey,
          hostId: pending.hostId,
          agentId: pending.agentId,
          matterId: pending.matterId,
          evidenceVersion: pending.evidenceVersion,
          cardId: pending.cardId,
          timelineSeq: foundSeq,
          appendedAt: pending.recordedAt,
          persistError: pending.persistError || "reconciled_after_restart",
          status: "appended_unconfirmed",
        },
        scopeKey: pending.scopeKey,
        handlerKey: pending.handlerKey,
        card: pending.card,
        nextStatus: pending.nextStatus,
        nowIso: pending.recordedAt,
        preBindingGen: pending.preBindingGen,
      };
      try {
        this.commitDeliveredRecord(payload, { isReconcile: true });
        this.unconfirmedDeliveries.delete(pending.dedupKey);
        return {
          status: "deduplicated",
          dedupKey: pending.dedupKey,
          cardId: pending.cardId,
          timelineSeq: foundSeq,
          notificationStatus: "skipped",
          reason: `重启经 timeline.refetch 核对确认原卡 ${pending.cardId}（seq=${foundSeq}）已在时间线，已恢复状态并去重，未重复追加`,
          state: this.emitChange(),
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        return recordGap(
          `重启已核对到原卡 ${pending.cardId}（seq=${foundSeq}），但恢复落盘仍失败（${errMsg}），已阻止盲重发`,
        );
      }
    }

    return recordGap(
      incompleteReason ??
        `重启经 timeline.refetch 未在已扫时间线找到卡 ${pending.cardId}，但宿主 append 无幂等键保证（原状态 ${pending.status}），无法排除前序请求在途或已清理，已阻止盲重发`,
    );
  }

  private commitDeliveredRecord(
    payload: PendingUnconfirmedPayload,
    options: { readonly isReconcile?: boolean } = {},
  ): {
    finalStatus: "delivered" | "suppressed_dismissed" | "suppressed_stale_version";
    shouldSendNotification: boolean;
  } {
    let finalStatus:
      | "delivered"
      | "suppressed_dismissed"
      | "suppressed_stale_version" = "delivered";
    let shouldSendNotification = false;

    const { record, scopeKey, handlerKey, card, nextStatus, nowIso, preBindingGen } = payload;
    this.store.update((draft) => {
      delete draft.pendingDeliveries[record.dedupKey];
      if (!draft.deliveredKeys.includes(record.dedupKey)) {
        draft.deliveredKeys.push(record.dedupKey);
      }
      const prev = draft.matters[scopeKey];

      // 异步返回后复核用户最新意愿：若在途期间用户已点忽略，绝不被 followed_up/new 覆盖，且不发通知
      if (prev?.status === "dismissed") {
        prev.suppressedFollowUps += 1;
        prev.updatedAt = nowIso;
        finalStatus = "suppressed_dismissed";
        shouldSendNotification = false;
        this.pushAudit(draft.auditLog, {
          at: nowIso,
          kind: "event_suppressed_dismissed",
          hostId: record.hostId,
          agentId: record.agentId,
          matterId: record.matterId,
          evidenceVersion: record.evidenceVersion,
          detail:
            "timeline.append 在途期间用户已忽略该事项，保留 dismissed 状态且不发送通知",
        });
        return;
      }

      if (prev && prev.latestEvidenceVersion > record.evidenceVersion) {
        finalStatus = "suppressed_stale_version";
        shouldSendNotification = false;
        this.pushAudit(draft.auditLog, {
          at: nowIso,
          kind: "event_suppressed_stale_version",
          hostId: record.hostId,
          agentId: record.agentId,
          matterId: record.matterId,
          evidenceVersion: record.evidenceVersion,
          detail: `在途返回时已有更新版本 v${prev.latestEvidenceVersion}，保留最新状态`,
        });
        return;
      }

      const nextRecord: MatterRecord = {
        hostId: record.hostId,
        agentId: record.agentId,
        workspaceId: card.workspaceId,
        matterId: record.matterId,
        handlerKey,
        status: nextStatus,
        latestEvidenceVersion: record.evidenceVersion,
        latestCardId: card.cardId,
        latestCard: card,
        deliveredCardIds: prev
          ? [...new Set([...prev.deliveredCardIds, card.cardId])]
          : [card.cardId],
        watchRequestedAt: prev?.watchRequestedAt ?? null,
        followedUpAt:
          nextStatus === "followed_up" ? nowIso : (prev?.followedUpAt ?? null),
        dismissedAt: null,
        suppressedFollowUps: prev?.suppressedFollowUps ?? 0,
        updatedAt: nowIso,
      };
      draft.matters[scopeKey] = nextRecord;

      // 仅当新卡片证据版本更新或同版本更可核验时才更新跨助手脱敏续办摘要，严禁旧 v1 覆盖新 v2
      const candidateContinuable: ContinuableMatter = {
        hostId: record.hostId,
        matterId: record.matterId,
        projectLabel: card.projectLabel,
        issueRef: card.issueRef,
        title: card.title,
        evidenceVersion: record.evidenceVersion,
        authorizedSummary: card.authorizedSummary,
        hasVerifiableEvidence:
          card.evidenceItems.length > 0 && card.authorizedSummary.trim().length > 0,
        status: nextStatus,
        requiresReauthorization: true,
        updatedAt: nowIso,
      };
      const existingContinuable = draft.continuableMatters[record.matterId];
      if (
        existingContinuable &&
        (!existingContinuable.hostId || existingContinuable.hostId === record.hostId) &&
        shouldReplaceContinuableMatter(existingContinuable, candidateContinuable)
      ) {
        draft.continuableMatters[record.matterId] = candidateContinuable;
      }

      // 新版本证据到达时，原版本追问授权自动失效，需用户针对新证据重新确认
      const prevAuth = draft.authorizations[scopeKey];
      if (prevAuth && prevAuth.evidenceVersion !== record.evidenceVersion) {
        draft.authorizations[scopeKey] = {
          ...prevAuth,
          authorized: false,
          grantedAt: null,
        };
        draft.authRevision += 1;
      }

      const activeHandlerKey = draft.binding
        ? resolveBindingHandlerKey(draft.binding)
        : null;
      const disabledOrSwitchedDuringFlight =
        !draft.enabled ||
        draft.bindingGeneration !== preBindingGen ||
        draft.binding?.hostId !== record.hostId ||
        draft.binding?.agentId !== record.agentId ||
        activeHandlerKey !== handlerKey;
      shouldSendNotification =
        !options.isReconcile &&
        !disabledOrSwitchedDuringFlight &&
        draft.notificationsEnabled;

      this.pushAudit(draft.auditLog, {
        at: nowIso,
        kind:
          options.isReconcile || record.persistError
            ? "event_unconfirmed_reconciled"
            : "event_delivered",
        hostId: record.hostId,
        agentId: record.agentId,
        handlerKey,
        matterId: record.matterId,
        evidenceVersion: record.evidenceVersion,
        detail:
          options.isReconcile || record.persistError
            ? `未确认投递 ${card.cardId}（seq=${record.timelineSeq}）已核对落盘对账`
            : `已通过 timeline.append 后台投递卡片 ${card.cardId}（seq=${record.timelineSeq}，未触发 agent.send）`,
      });
    });

    return { finalStatus, shouldSendNotification };
  }

  updateMatterAction(input: {
    readonly agentId: string;
    readonly matterId: string;
    readonly action: "watch_release" | "dismiss" | "reset_demo";
  }): { readonly ok: boolean; readonly message: string; readonly state: LabPublicState } {
    const nowIso = this.now().toISOString();
    const snap = this.store.snapshot();

    if (input.action === "reset_demo") {
      this.store.update((draft) => {
        const hostId = this.hostId;
        const scopePrefix = `${hostId}::${input.agentId}::`;
        for (const key of Object.keys(draft.matters)) {
          const rec = draft.matters[key];
          if (rec && rec.hostId === hostId && rec.agentId === input.agentId) {
            delete draft.matters[key];
          }
        }
        for (const key of Object.keys(draft.authorizations)) {
          const auth = draft.authorizations[key];
          if (auth && auth.hostId === hostId && auth.agentId === input.agentId) {
            delete draft.authorizations[key];
          }
        }
        draft.deliveredKeys = draft.deliveredKeys.filter(
          (k) => !k.startsWith(scopePrefix),
        );
        for (const key of Object.keys(draft.pendingDeliveries)) {
          const pending = draft.pendingDeliveries[key];
          if (pending && pending.hostId === hostId && pending.agentId === input.agentId) {
            delete draft.pendingDeliveries[key];
          }
        }
        if (
          draft.focusedTarget?.hostId === hostId &&
          draft.focusedTarget?.agentId === input.agentId
        ) {
          draft.focusedTarget = null;
        }
        draft.authRevision += 1;
        this.pushAudit(draft.auditLog, {
          at: nowIso,
          kind: "demo_reset",
          hostId,
          agentId: input.agentId,
          matterId: input.matterId,
          evidenceVersion: 0,
          detail: "已重置当前隔离会话的演示状态与去重键",
        });
      });
      for (const [key, item] of this.unconfirmedDeliveries.entries()) {
        if (item.record.agentId === input.agentId) {
          this.unconfirmedDeliveries.delete(key);
        }
      }
      return {
        ok: true,
        message: "已重置当前隔离会话的演示状态与去重记录",
        state: this.emitChange(),
      };
    }

    const hostId = this.hostId;
    const activeHandlerKey =
      snap.binding?.hostId === hostId && snap.binding?.agentId === input.agentId
        ? resolveBindingHandlerKey(snap.binding)
        : null;
    const scopeKey = activeHandlerKey
      ? buildHandlerMatterScopeKey({
          hostId,
          agentId: input.agentId,
          handlerKey: activeHandlerKey,
          matterId: input.matterId,
        })
      : null;
    const record = scopeKey ? snap.matters[scopeKey] : undefined;
    if (!record) {
      return {
        ok: false,
        message: "未找到当前会话对应的事项记录",
        state: this.getPublicState(),
      };
    }

    this.store.update((draft) => {
      const target = scopeKey ? draft.matters[scopeKey] : undefined;
      if (!target) return;
      if (input.action === "watch_release") {
        target.status = "watching";
        target.watchRequestedAt = nowIso;
        target.dismissedAt = null;
        target.updatedAt = nowIso;
        this.pushAudit(draft.auditLog, {
          at: nowIso,
          kind: "action_watch_release",
          hostId,
          agentId: input.agentId,
          ...(activeHandlerKey ? { handlerKey: activeHandlerKey } : {}),
          matterId: input.matterId,
          evidenceVersion: target.latestEvidenceVersion,
          detail: "用户选择「发布时提醒我」，等待包含 #42 的新正式版事件触发实质跟进",
        });
      } else {
        target.status = "dismissed";
        target.dismissedAt = nowIso;
        target.updatedAt = nowIso;
        delete draft.continuableMatters[input.matterId];
        this.pushAudit(draft.auditLog, {
          at: nowIso,
          kind: "action_dismiss",
          hostId,
          agentId: input.agentId,
          ...(activeHandlerKey ? { handlerKey: activeHandlerKey } : {}),
          matterId: input.matterId,
          evidenceVersion: target.latestEvidenceVersion,
          detail: "用户已忽略该事项，后续事件将静默拦截不再打扰",
        });
      }
    });

    return {
      ok: true,
      message:
        input.action === "watch_release"
          ? "已开启发布跟进：当新正式版清单收录 #42 时将主动提醒一次"
          : "已忽略该事项，后续不再打扰",
      state: this.emitChange(),
    };
  }

  async askFollowUp(input: {
    readonly agentId: string;
    readonly matterId: string;
    readonly evidenceVersion: number;
    readonly confirmed: boolean;
    readonly userQuestion?: string;
    readonly expectedBindingGeneration?: number;
    readonly cardId?: string;
  }): Promise<{
    readonly status:
      | "sent"
      | "declined"
      | "blocked_disabled"
      | "blocked_stale_state"
      | "degraded_missing_evidence"
      | "degraded_queue_unsupported"
      | "blocked_unbound"
      | "blocked_version_mismatch"
      | "send_failed";
    readonly sentPrompt: string | null;
    readonly message: string;
    readonly state: LabPublicState;
  }> {
    const nowIso = this.now().toISOString();
    const snap = this.store.snapshot();

    // 1) 停用态拦截：未启用时绝不允许任何追问授权或发送
    if (!snap.enabled) {
      this.store.update((draft) => {
        this.pushAudit(draft.auditLog, {
          at: nowIso,
          kind: "ask_blocked_disabled",
          hostId: this.hostId,
          agentId: input.agentId,
          matterId: input.matterId,
          evidenceVersion: input.evidenceVersion,
          detail: "实验插件处于停用状态，已拦截追问请求",
        });
      });
      return {
        status: "blocked_disabled",
        sentPrompt: null,
        message: "实验插件已停用，禁止发起追问或授予授权",
        state: this.emitChange(),
      };
    }

    // 2) 越权防护：仅允许当前宿主当前显式绑定的会话接受追问发送
    if (
      !snap.binding ||
      snap.binding.hostId !== this.hostId ||
      snap.binding.agentId !== input.agentId
    ) {
      const isCrossHostBinding = Boolean(
        snap.binding && snap.binding.hostId !== this.hostId,
      );
      this.store.update((draft) => {
        this.pushAudit(draft.auditLog, {
          at: nowIso,
          kind: "ask_blocked_unbound",
          hostId: this.hostId,
          agentId: input.agentId,
          matterId: input.matterId,
          evidenceVersion: input.evidenceVersion,
          detail: isCrossHostBinding
            ? "持久化绑定属于其他宿主，已拦截跨宿主追问请求"
            : "目标会话非当前绑定助手，已拦截追问请求",
        });
      });
      return {
        status: "blocked_unbound",
        sentPrompt: null,
        message: isCrossHostBinding
          ? "当前持久化绑定属于其他宿主，已阻止跨宿主发送；请在当前宿主重新绑定并确认授权"
          : "当前会话不是已绑定的实验助手，已阻止越权发送；请先重新绑定并确认授权",
        state: this.emitChange(),
      };
    }

    const binding = snap.binding;
    const hostId = this.hostId;
    const handlerKey = resolveBindingHandlerKey(binding);
    const entryBindingGen = snap.bindingGeneration;
    const entryAuthRev = snap.authRevision;
    const scopeKey = buildHandlerMatterScopeKey({
      hostId,
      agentId: input.agentId,
      handlerKey,
      matterId: input.matterId,
    });

    // 2.5) 绑定代次一致性校验：拒绝来自旧绑定/旧处理者界面的过期提交
    if (
      input.expectedBindingGeneration !== undefined &&
      input.expectedBindingGeneration !== snap.bindingGeneration
    ) {
      this.store.update((draft) => {
        this.pushAudit(draft.auditLog, {
          at: nowIso,
          kind: "ask_stale_after_send",
          hostId,
          agentId: input.agentId,
          handlerKey,
          matterId: input.matterId,
          evidenceVersion: input.evidenceVersion,
          detail: "请求携带的绑定代次已过期，已拒绝发送且未授予或恢复授权",
        });
      });
      return {
        status: "blocked_stale_state",
        sentPrompt: null,
        message: "当前绑定或处理者代次已变更，请刷新并在当前会话重新确认授权后再追问",
        state: this.emitChange(),
      };
    }

    // 3) 用户拒绝授权 -> 显式撤销当前会话授权且绝不恢复旧授权，绝不调用 agent.send
    if (!input.confirmed) {
      this.store.update((draft) => {
        draft.authRevision += 1;
        draft.authorizations[scopeKey] = {
          hostId,
          agentId: input.agentId,
          matterId: input.matterId,
          evidenceVersion: input.evidenceVersion,
          provider: binding.provider,
          handlerKey,
          bindingGeneration: draft.bindingGeneration,
          authRevision: draft.authRevision,
          authorized: false,
          grantedAt: null,
          askCount: draft.authorizations[scopeKey]?.askCount ?? 0,
        };
        this.pushAudit(draft.auditLog, {
          at: nowIso,
          kind: "ask_declined",
          hostId,
          agentId: input.agentId,
          handlerKey,
          matterId: input.matterId,
          evidenceVersion: input.evidenceVersion,
          detail: "用户拒绝授权传递摘要，安全降级，未向助手发送任何内容",
        });
      });
      return {
        status: "declined",
        sentPrompt: null,
        message: "已取消追问授权，未向助手传递任何事项摘要或消息",
        state: this.emitChange(),
      };
    }

    // 3.5) 发送前向宿主二次核实处理者身份：防范同 agentId 静默切换 Provider 后绕过重绑与重新确认
    const syncHostCheck = this.resolveHostAgentIdentitySync(input.agentId);
    const hostCheck =
      syncHostCheck.status === "needs_refresh"
        ? await this.fetchHostAgentIdentity(input.agentId, syncHostCheck.refresh)
        : syncHostCheck;
    if (hostCheck.status === "failed") {
      this.store.update((draft) => {
        this.pushAudit(draft.auditLog, {
          at: nowIso,
          kind: "ask_blocked_unbound",
          hostId,
          agentId: input.agentId,
          handlerKey,
          matterId: input.matterId,
          evidenceVersion: input.evidenceVersion,
          detail: hostCheck.reason,
        });
      });
      return {
        status: "blocked_unbound",
        sentPrompt: null,
        message: hostCheck.reason,
        state: this.emitChange(),
      };
    }
    if (
      hostCheck.status === "verified" &&
      !this.doesVerifiedHostMatchBinding(binding, hostCheck.agent)
    ) {
      this.store.update((draft) => {
        if (
          draft.binding &&
          draft.binding.hostId === this.hostId &&
          draft.binding.agentId === input.agentId
        ) {
          this.extractContinuableAndRevokeBinding(draft, draft.binding, this.hostId);
          draft.binding = null;
        }
        this.pushAudit(draft.auditLog, {
          at: nowIso,
          kind: "ask_blocked_unbound",
          hostId,
          agentId: input.agentId,
          matterId: input.matterId,
          evidenceVersion: input.evidenceVersion,
          detail: "宿主处理者身份已变更且未重新绑定，已撤销旧授权并拦截发送",
        });
      });
      return {
        status: "blocked_unbound",
        sentPrompt: null,
        message: "检测到宿主处理者身份已变更，已撤销旧授权；请重新绑定会话并显式重新确认授权",
        state: this.emitChange(),
      };
    }

    const latestBeforeSelect = this.store.snapshot();
    // 若身份核实 await 期间发生停用/撤权/切换（含 A→B→A），绝不得借用新代次继续发送或授权
    if (
      !latestBeforeSelect.enabled ||
      latestBeforeSelect.binding?.agentId !== input.agentId ||
      latestBeforeSelect.binding?.hostId !== hostId ||
      resolveBindingHandlerKey(latestBeforeSelect.binding) !== handlerKey ||
      latestBeforeSelect.bindingGeneration !== entryBindingGen ||
      latestBeforeSelect.authRevision !== entryAuthRev
    ) {
      this.store.update((draft) => {
        this.pushAudit(draft.auditLog, {
          at: this.now().toISOString(),
          kind: "ask_stale_after_send",
          hostId,
          agentId: input.agentId,
          handlerKey,
          matterId: input.matterId,
          evidenceVersion: input.evidenceVersion,
          detail: "追问核实身份期间绑定或授权代次已变更，已阻止向新代次发送或复活旧授权",
        });
      });
      return {
        status: "blocked_stale_state",
        sentPrompt: null,
        message: "核实期间实验状态或绑定代次已变更，已拦截发送并防止借用旧授权",
        state: this.emitChange(),
      };
    }
    const ownRecord = latestBeforeSelect.matters[scopeKey] ?? null;
    const rawContinuable =
      latestBeforeSelect.continuableMatters[input.matterId] ?? null;
    const continuable =
      rawContinuable && (!rawContinuable.hostId || rawContinuable.hostId === hostId)
        ? rawContinuable
        : null;
    const targetContext = selectLatestEffectiveMatterContext(
      ownRecord,
      continuable,
    );

    if (!targetContext) {
      return {
        status: "degraded_missing_evidence",
        sentPrompt: null,
        message: "当前会话缺少该事项上下文，已安全降级为本地只读，未发送任何消息",
        state: this.getPublicState(),
      };
    }

    // 4) 证据版本一致性校验：旧卡不可绕过最新证据版本约束
    if (targetContext.evidenceVersion !== input.evidenceVersion) {
      return {
        status: "blocked_version_mismatch",
        sentPrompt: null,
        message: `证据版本已更新至 v${targetContext.evidenceVersion}，请先核对最新卡片后再重新确认追问`,
        state: this.getPublicState(),
      };
    }

    // 5) 缺证据安全降级：无结构化依据或授权摘要为空时，禁止发送给助手
    if (!targetContext.hasVerifiableEvidence) {
      this.store.update((draft) => {
        this.pushAudit(draft.auditLog, {
          at: nowIso,
          kind: "ask_degraded_missing_evidence",
          hostId,
          agentId: input.agentId,
          matterId: input.matterId,
          evidenceVersion: input.evidenceVersion,
          detail: "事项缺少可核验依据，已安全降级为本地只读，未调用 agent.send",
        });
      });
      return {
        status: "degraded_missing_evidence",
        sentPrompt: null,
        message:
          "当前事项缺少可核验依据，已安全降级：未向助手发送消息，请先核对依据来源",
        state: this.emitChange(),
      };
    }

    const paseo = this.getPaseo();
    if (!paseo) {
      return {
        status: "send_failed",
        sentPrompt: null,
        message: "Paseo 服务端连接尚未就绪，未发送追问",
        state: this.getPublicState(),
      };
    }

    const prompt = buildAuthorizedFollowUpPrompt({
      matterId: targetContext.matterId,
      issueRef: targetContext.issueRef,
      evidenceVersion: targetContext.evidenceVersion,
      authorizedSummary: targetContext.authorizedSummary,
      userQuestion: input.userQuestion ?? "",
    });

    // 记录发送前代次与约束快照，用于异步返回后防在途复活旧授权（含 A→B→A 与同 ID 换 Provider）
    const preBindingGen = entryBindingGen;
    const preAuthRev = entryAuthRev;
    const preHandlerKey = handlerKey;
    const preEvidenceVersion = targetContext.evidenceVersion;

    try {
      // 官方非打断排队通路（Paseo >=0.18.2 features.nonAgentMessageQueue）：
      // 严禁伪造 sourceAgentId，严禁回退至 interrupt
      await paseo.agents.ref(input.agentId).send(prompt, {
        activeTurnBehavior: "queue",
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (isNonAgentQueueUnsupportedError(err)) {
        this.logger.warn(
          "[paseo-assistant-lab] 宿主不支持无代理来源非打断排队，已安全降级:",
          errMsg,
        );
        this.store.update((draft) => {
          this.pushAudit(draft.auditLog, {
            at: this.now().toISOString(),
            kind: "ask_degraded_queue_unsupported",
            hostId,
            agentId: input.agentId,
            matterId: input.matterId,
            evidenceVersion: preEvidenceVersion,
            detail:
              "当前宿主不支持无代理来源非打断 queue 排队（需 Paseo >=0.18.2），已安全降级未发送（未伪造来源、未打断回合）",
          });
        });
        return {
          status: "degraded_queue_unsupported",
          sentPrompt: null,
          message:
            "当前宿主版本不支持无代理来源的非打断排队（需要 Paseo >=0.18.2），已安全降级未发送；严禁伪造来源或打断当前回合",
          state: this.emitChange(),
        };
      }
      this.logger.warn("[paseo-assistant-lab] 显式追问发送失败:", errMsg);
      this.store.update((draft) => {
        this.pushAudit(draft.auditLog, {
          at: this.now().toISOString(),
          kind: "ask_send_failed",
          hostId,
          agentId: input.agentId,
          matterId: input.matterId,
          evidenceVersion: preEvidenceVersion,
          detail: `追问发送失败（未授予或恢复授权）：${errMsg}`,
        });
      });
      return {
        status: "send_failed",
        sentPrompt: null,
        message: `追问发送失败：${errMsg}`,
        state: this.emitChange(),
      };
    }

    // 6) 发送完成后二次复核：若在途期间停用、撤权、换助手/换 Provider（含 A→B→A）或新版本到达，严禁回写/复活授权
    const latest = this.store.snapshot();
    const latestRawContinuable = latest.continuableMatters[input.matterId] ?? null;
    const latestContinuable =
      latestRawContinuable &&
      (!latestRawContinuable.hostId || latestRawContinuable.hostId === hostId)
        ? latestRawContinuable
        : null;
    const latestTarget = selectLatestEffectiveMatterContext(
      latest.matters[scopeKey] ?? null,
      latestContinuable,
    );
    const latestVersion = latestTarget?.evidenceVersion ?? null;
    const latestHandlerKey = latest.binding
      ? resolveBindingHandlerKey(latest.binding)
      : null;
    const stillValid =
      latest.enabled &&
      latest.binding?.agentId === input.agentId &&
      latest.binding?.hostId === hostId &&
      latestHandlerKey === preHandlerKey &&
      latest.bindingGeneration === preBindingGen &&
      latest.authRevision === preAuthRev &&
      latestVersion === preEvidenceVersion;

    if (!stillValid) {
      this.store.update((draft) => {
        this.pushAudit(draft.auditLog, {
          at: this.now().toISOString(),
          kind: "ask_stale_after_send",
          hostId,
          agentId: input.agentId,
          handlerKey: preHandlerKey,
          matterId: input.matterId,
          evidenceVersion: preEvidenceVersion,
          detail:
            "追问发送在途期间发生停用/撤权/换助手/换处理者/证据更新，已阻止回写或复活旧授权",
        });
      });
      return {
        status: "blocked_stale_state",
        sentPrompt: null,
        message:
          "发送期间实验状态或绑定授权已变更，已拦截授权回写并防止复活旧授权",
        state: this.emitChange(),
      };
    }

    this.store.update((draft) => {
      const prev = draft.authorizations[scopeKey];
      const nextAuth: MatterAuthorization = {
        hostId,
        agentId: input.agentId,
        matterId: input.matterId,
        evidenceVersion: preEvidenceVersion,
        provider: draft.binding?.provider ?? "unknown",
        handlerKey: preHandlerKey,
        bindingGeneration: preBindingGen,
        authRevision: preAuthRev,
        authorized: true,
        grantedAt: this.now().toISOString(),
        askCount: (prev?.askCount ?? 0) + 1,
      };
      draft.authorizations[scopeKey] = nextAuth;
      this.pushAudit(draft.auditLog, {
        at: this.now().toISOString(),
        kind: "ask_sent",
        hostId,
        agentId: input.agentId,
        handlerKey: preHandlerKey,
        matterId: input.matterId,
        evidenceVersion: preEvidenceVersion,
        detail:
          "经用户显式确认，已以非打断排队模式仅向当前助手发送单事项授权摘要（不含原始邮件、人名与历史草稿）",
      });
    });

    return {
      status: "sent",
      sentPrompt: prompt,
      message:
        "已将当前事项经授权摘要发送给当前助手（官方非打断排队模式，不打断进行中回合）",
      state: this.emitChange(),
    };
  }

  recordFocusedTarget(input: {
    readonly focusId?: string;
    readonly hostId?: string;
    readonly agentId: string;
    readonly matterId: string;
    readonly cardId: string;
    readonly evidenceVersion: number;
    readonly clientSeq?: number;
    readonly openedAt?: number;
  }): LabPublicState {
    const nowIso = this.now().toISOString();
    const targetHostId = input.hostId?.trim() || this.hostId;
    const nextFocusId = input.focusId?.trim();
    this.store.update((draft) => {
      const existing = draft.focusedTarget;
      // 回执乱序守卫：拒绝较旧的定位回执覆盖较新的定位目标
      if (existing && nextFocusId && existing.focusId === nextFocusId) {
        return;
      }
      if (
        existing &&
        input.openedAt !== undefined &&
        existing.openedAt !== undefined
      ) {
        if (input.openedAt < existing.openedAt) {
          return;
        }
        if (
          input.openedAt === existing.openedAt &&
          input.clientSeq !== undefined &&
          existing.clientSeq !== undefined &&
          input.clientSeq < existing.clientSeq
        ) {
          return;
        }
      }
      const nextSeq = draft.focusSeq + 1;
      const resolvedFocusId =
        nextFocusId || `focus-${nextSeq}-${crypto.randomUUID().slice(0, 8)}`;
      const alreadyConsumed = draft.consumedFocusIds.includes(resolvedFocusId);
      draft.focusSeq = nextSeq;
      draft.focusedTarget = {
        focusId: resolvedFocusId,
        focusSeq: nextSeq,
        hostId: targetHostId,
        agentId: input.agentId,
        matterId: input.matterId,
        cardId: input.cardId,
        evidenceVersion: input.evidenceVersion,
        focusedAt: nowIso,
        ...(input.clientSeq !== undefined ? { clientSeq: input.clientSeq } : {}),
        ...(input.openedAt !== undefined ? { openedAt: input.openedAt } : {}),
        consumed: alreadyConsumed,
        consumedAt: alreadyConsumed ? nowIso : null,
      };
    });
    return this.emitChange();
  }

  /** 持久化记录某次通知定位已被消费，刷新/卸载重建后无新点击不再重滚 */
  consumeFocusedTarget(input: {
    readonly focusId: string;
    readonly hostId?: string;
    readonly agentId: string;
    readonly matterId: string;
    readonly cardId: string;
    readonly evidenceVersion: number;
  }): LabPublicState {
    const focusId = input.focusId.trim();
    if (!focusId) return this.getPublicState();
    const targetHostId = input.hostId?.trim() || this.hostId;
    const nowIso = this.now().toISOString();
    this.store.update((draft) => {
      if (!draft.consumedFocusIds.includes(focusId)) {
        draft.consumedFocusIds.push(focusId);
        if (draft.consumedFocusIds.length > 100) {
          draft.consumedFocusIds = draft.consumedFocusIds.slice(-100);
        }
      }
      if (
        draft.focusedTarget &&
        draft.focusedTarget.focusId === focusId &&
        draft.focusedTarget.hostId === targetHostId &&
        draft.focusedTarget.agentId === input.agentId &&
        draft.focusedTarget.cardId === input.cardId
      ) {
        draft.focusedTarget = {
          ...draft.focusedTarget,
          consumed: true,
          consumedAt: draft.focusedTarget.consumedAt ?? nowIso,
        };
      }
    });
    return this.emitChange();
  }

  private emitChange(): LabPublicState {
    const state = this.getPublicState();
    this.v1.publishSidebarSummarySnapshot();
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch (err) {
        this.logger.warn("[paseo-assistant-lab] 状态订阅推送失败:", err);
      }
    }
    return state;
  }

  private async enqueueV1Matter<T>(
    matterId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const queueKey = `v1::${encodeURIComponent(this.hostId)}::${encodeURIComponent(matterId)}`;
    const prev = this.matterQueues.get(queueKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextTail = prev.then(() => gate);
    this.matterQueues.set(queueKey, nextTail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.matterQueues.get(queueKey) === nextTail) {
        this.matterQueues.delete(queueKey);
      }
    }
  }

  private async verifyCurrentBindingLive(agentId: string): Promise<boolean> {
    const snap = this.store.snapshot();
    if (!snap.binding || snap.binding.hostId !== this.hostId || snap.binding.agentId !== agentId) {
      return false;
    }
    const check = await this.resolveHostAgentIdentity(agentId);
    if (check.status === "failed") {
      return false;
    }
    if (check.status === "verified" && !this.doesVerifiedHostMatchBinding(snap.binding, check.agent)) {
      this.observeHostAgent({
        id: check.agent.id,
        provider: check.agent.provider,
        workspaceId: check.agent.workspaceId,
        title: check.agent.title,
        persistence: check.agent.handlerSessionId
          ? { provider: check.agent.provider, sessionId: check.agent.handlerSessionId }
          : null,
      });
      return false;
    }
    return true;
  }

  pollIncrementalSource(
    source: IncrementalSourceAdapter,
  ): Promise<PollIncrementalSourceResult> {
    return this.v1.pollIncrementalSource(source);
  }

  ingestNormalizedSignals(
    signals: ReadonlyArray<NormalizedSignal>,
  ): Promise<Omit<PollIncrementalSourceResult, "skippedEntries">> {
    return this.v1.ingestNormalizedSignals(signals);
  }

  executeMatterAction(
    input: ExecuteMatterActionInput,
  ): Promise<ExecuteMatterActionResult> {
    return this.v1.executeMatterAction(input);
  }

  upsertStandingRule(input: UpsertStandingRuleInput): UpsertStandingRuleResult {
    return this.v1.upsertStandingRule(input);
  }

  runDueChecks(): Promise<DueCheckResult> {
    return this.v1.runDueChecks();
  }

  getSidebarSummary(input: {
    readonly hostId?: string;
    readonly agentId?: string;
  } = {}): YuguangSidebarSummary {
    return this.v1.getSidebarSummary(input);
  }

  getSidebarSummaryFilePath(): string | null {
    return this.v1.getSummaryFilePath();
  }

  private pushAudit(
    log: AuditEntry[],
    entry: Omit<AuditEntry, "id">,
  ): void {
    log.push({
      id: `aud-${crypto.randomUUID().slice(0, 8)}`,
      ...entry,
    });
  }
}
