import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  PersistedWatchState,
  WatchBriefingSnapshot,
  WatchConflictRecord,
  WatchCoordinationPhase,
  WatchCoordinationRecord,
  WatchEvidenceItem,
  WatchMatterRecord,
  WatchMatterStage,
  WatchPublicState,
  WatchSessionObservation,
  WatchSessionObservationInput,
  WatchSideReceipt,
} from "../shared/watch-types";
import {
  createEmptyPersistedWatchState,
  persistedWatchStateSchema,
  watchSessionObservationSchema,
} from "../shared/watch-types";
import { isMainPaseoHomePath } from "./store";
import {
  analyzeParallelConflicts,
  buildSettledScopeFromConflict,
} from "./watch-conflict";
import {
  IsolatedWatchReceiverStore,
  type ReceiverSimulateMode,
  type WatchReceiverRecord,
} from "./watch-receiver-store";

export type { WatchReceiverRecord };

export interface WatchAuthorizationInput {
  readonly enabled: boolean;
  readonly hostId: string;
  readonly assistantAgentId: string;
  readonly assistantWorkspaceId?: string;
  readonly coordinationChannelMode?: "none" | "isolated_mock_only";
  readonly authorizedSessionIds?: readonly string[];
}

export interface WatchConfirmCoordinationInput {
  readonly hostId: string;
  readonly assistantAgentId: string;
  readonly conflictId: string;
  readonly scopeKey: string;
  readonly evidenceVersion: number;
  readonly expectedWatchGeneration: number;
  readonly requestId: string;
  readonly simulateReceiverBehavior?: Record<string, ReceiverSimulateMode>;
}

export interface WatchConfirmCoordinationResult {
  readonly status:
    | "delivered"
    | "deduplicated"
    | "partial_failed"
    | "receipt_unknown"
    | "blocked_disabled"
    | "blocked_revoked"
    | "blocked_generation_mismatch"
    | "blocked_host_mismatch"
    | "blocked_stale_evidence"
    | "blocked_scope_mismatch"
    | "blocked_no_channel"
    | "blocked_not_found";
  readonly message: string;
  readonly coordination: WatchCoordinationRecord | null;
  readonly state: WatchPublicState;
}

export interface WatchSdkHookInput {
  readonly eventName:
    | "agent.open.before"
    | "agent.create.after"
    | "agent.turn.before"
    | "agent.turn.after"
    | "agent.permission.before"
    | "agent.permission.after"
    | "agent.close.after"
    | "agent.archive.after";
  readonly hostId: string;
  readonly agentId: string;
  readonly workspaceId?: string | null;
  readonly parentAgentId?: string | null;
  readonly provider?: string;
  readonly cwd?: string;
  readonly title?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly turnId?: string | null;
  readonly turnOutcome?: "completed" | "failed" | "canceled";
}

export interface WatchSdkSnapshotAgentInput {
  readonly id: string;
  readonly hostId?: string;
  readonly workspaceId?: string | null;
  readonly parentAgentId?: string | null;
  readonly provider?: string;
  readonly status?: "initializing" | "idle" | "running" | "error" | "closed";
  readonly title?: string | null;
  readonly cwd?: string;
  readonly requiresAttention?: boolean;
  readonly attentionReason?: "finished" | "error" | "permission" | null;
  readonly lastActivityAt?: string;
  readonly updatedAt?: string;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly labels?: Readonly<Record<string, string>> | null;
}

export interface WatchSdkSnapshotWorkspaceInput {
  readonly id: string;
  readonly projectId?: string;
  readonly projectRootPath?: string;
  readonly directory?: string;
  readonly branch?: string | null;
}

export interface WatchServiceOptions {
  readonly stateFilePath: string;
  readonly isolatedDataDir: string;
  readonly hostId?: string;
  readonly staleThresholdMs?: number;
  readonly now?: () => Date;
  readonly onStateChange?: () => void;
}

const STAGE_LABELS: Record<WatchMatterStage, string> = {
  queued: "排队中",
  running: "执行中",
  awaiting_permission: "待授权",
  waiting_upstream: "等待上游",
  failed: "失败",
  dev_done_pending_qa: "开发完成待验收",
  verified: "已验收",
  merged: "已合入",
  released: "已发布",
  effect_verified: "效果已验证",
  unknown_stale: "信息过期/失联",
};

const READONLY_ROLES = new Set(["reviewer", "qa", "readonly"]);

function deriveShortTitle(rawTitle: string, manualTitle?: string | null): string {
  const manual = manualTitle?.trim();
  if (manual) return manual.slice(0, 36);
  const cleaned = rawTitle
    .replace(/^\[(rd|fe|qa|cr|led|easy|advisor|committee)\]\s*/i, "")
    .replace(/[（(][^（）()]{0,24}(进度|第\d+轮|修复中|运行中)[^（）()]*[）)]/g, "")
    .trim();
  if (!cleaned) return "未命名事项";
  return cleaned.length > 28 ? `${cleaned.slice(0, 28)}…` : cleaned;
}

function buildCoordinationKey(input: {
  readonly hostId: string;
  readonly assistantAgentId: string;
  readonly conflictId: string;
  readonly scopeKey: string;
  readonly evidenceVersion: number;
  readonly sideIds: readonly string[];
}): string {
  const orderedSides = input.sideIds.join("|");
  const digest = crypto
    .createHash("sha256")
    .update(
      [
        input.hostId,
        input.assistantAgentId,
        input.conflictId,
        input.scopeKey,
        `v${input.evidenceVersion}`,
        orderedSides,
      ].join("::"),
    )
    .digest("hex")
    .slice(0, 20);
  return `wcoord-${digest}`;
}

function readMetadataString(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  key: string,
): string | undefined {
  const val = metadata?.[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function readMetadataBoolean(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  key: string,
): boolean {
  return metadata?.[key] === true;
}

function resolveBaseStageFromSession(s: WatchSessionObservation): WatchMatterStage {
  if (s.connectivity === "disconnected" || s.connectivity === "stale") {
    return "unknown_stale";
  }
  if (!s.evidenceSufficient && !s.lifecycleStage) {
    return "unknown_stale";
  }
  if (s.attentionReason === "permission" || s.lifecycleStage === "awaiting_permission") {
    return "awaiting_permission";
  }
  if (s.sessionStatus === "error" || s.attentionReason === "error" || s.lifecycleStage === "failed") {
    return "failed";
  }
  if (s.lifecycleStage) {
    return s.lifecycleStage;
  }
  if (s.sessionStatus === "queued") return "queued";
  if (s.sessionStatus === "running" || s.sessionStatus === "initializing") return "running";
  if (s.attentionReason === "upstream") return "waiting_upstream";
  return "dev_done_pending_qa";
}

/**
 * 并行会话看护核心服务（YG-WATCH-01）：
 * - 独立隔离持久化（默认关闭、独立授权代次、严禁串用旧 V1 动作授权）
 * - 支持真实 SDK Hook/快照摄入（标明 sdk_hook/sdk_snapshot）与隔离合成夹具（标明 isolated_fixture）
 * - 事项归并、稳定短标题与动态阶段分离、上次查看增量简报、四级风险+未知分析、单次确认隔离模拟协调与真实盘读回
 */
export class ParallelSessionWatchService {
  private readonly stateFilePath: string;
  private readonly receiverStore: IsolatedWatchReceiverStore;
  private readonly defaultHostId: string;
  private readonly staleThresholdMs: number;
  private readonly now: () => Date;
  private readonly onStateChange?: () => void;
  private state: PersistedWatchState;
  /** 按 coordinationKey 串行互斥锁，保证不同 requestId 并发点击只执行一次 */
  private readonly coordLocks = new Map<string, Promise<unknown>>();

  constructor(options: WatchServiceOptions) {
    if (!options.stateFilePath.trim() || isMainPaseoHomePath(options.stateFilePath)) {
      throw new Error(
        `拒绝在非隔离目录或主环境 ~/.paseo 存储并行会话看护状态：${options.stateFilePath}`,
      );
    }
    this.stateFilePath = path.resolve(options.stateFilePath);
    this.receiverStore = new IsolatedWatchReceiverStore(options.isolatedDataDir);
    this.defaultHostId = options.hostId?.trim() || "isolated-lab";
    this.staleThresholdMs = options.staleThresholdMs ?? 30 * 60 * 1000;
    this.now = options.now ?? (() => new Date());
    this.onStateChange = options.onStateChange;
    this.state = this.loadStateFromDisk();
  }

  getStateFilePath(): string {
    return this.stateFilePath;
  }

  /** 配置或更新独立看护授权（默认关闭；切换宿主/助手/启停都会递增 watchGeneration 使旧确认失效） */
  configureAuthorization(input: WatchAuthorizationInput): WatchPublicState {
    const nowIso = this.now().toISOString();
    this.mutate((draft) => {
      const changed =
        draft.auth.enabled !== input.enabled ||
        draft.auth.hostId !== input.hostId ||
        draft.auth.assistantAgentId !== input.assistantAgentId ||
        draft.auth.coordinationChannelMode !== (input.coordinationChannelMode ?? "none");
      draft.auth = {
        enabled: input.enabled,
        watchGeneration: changed ? draft.auth.watchGeneration + 1 : draft.auth.watchGeneration,
        hostId: input.hostId,
        assistantAgentId: input.assistantAgentId,
        assistantWorkspaceId: input.assistantWorkspaceId ?? draft.auth.assistantWorkspaceId,
        coordinationChannelMode: input.coordinationChannelMode ?? "none",
        authorizedSessionIds: [...(input.authorizedSessionIds ?? [])],
        authorizedAt: input.enabled ? nowIso : draft.auth.authorizedAt,
        revokedAt: input.enabled ? null : nowIso,
      };
    });
    return this.getPublicState();
  }

  /** 显式撤销并行会话看护授权：立即关闭监听并递增代次，使所有先前确认失效 */
  revokeAuthorization(): WatchPublicState {
    const nowIso = this.now().toISOString();
    this.mutate((draft) => {
      draft.auth = {
        ...draft.auth,
        enabled: false,
        watchGeneration: draft.auth.watchGeneration + 1,
        coordinationChannelMode: "none",
        revokedAt: nowIso,
      };
    });
    return this.getPublicState();
  }

  /** 原生宿主 Hook 摄入入口（仅在看护已显式授权开启且宿主匹配时记录，来源严格标记 sdk_hook） */
  observeSdkHook(input: WatchSdkHookInput): boolean {
    if (!this.state.auth.enabled) return false;
    if (this.state.auth.hostId && this.state.auth.hostId !== input.hostId) {
      return false;
    }
    if (
      this.state.auth.authorizedSessionIds.length > 0 &&
      !this.state.auth.authorizedSessionIds.includes(input.agentId)
    ) {
      return false;
    }
    const existing = this.state.sessions[this.sessionMapKey(input.hostId, input.agentId)];
    const nowIso = this.now().toISOString();
    const sessionStatus: WatchSessionObservation["sessionStatus"] =
      input.eventName === "agent.turn.before"
        ? "running"
        : input.eventName === "agent.close.after" || input.eventName === "agent.archive.after"
          ? "closed"
          : input.eventName === "agent.turn.after" && input.turnOutcome === "failed"
            ? "error"
            : "idle";
    const lifecycleStage: WatchMatterStage | undefined =
      input.eventName === "agent.permission.before"
        ? "awaiting_permission"
        : input.eventName === "agent.turn.before"
          ? "running"
          : input.eventName === "agent.turn.after"
            ? input.turnOutcome === "failed"
              ? "failed"
              : "dev_done_pending_qa"
            : existing?.lifecycleStage;
    const obs: WatchSessionObservation = watchSessionObservationSchema.parse({
      ...(existing ?? {}),
      eventId: `sdk-hook:${input.eventName}:${input.hostId}:${input.agentId}:${input.turnId ?? "none"}:${(existing?.sourceSeq ?? 0) + 1}`,
      ingestOrigin: "sdk_hook",
      hostId: input.hostId,
      sessionId: input.agentId,
      workspaceId: input.workspaceId ?? existing?.workspaceId,
      parentAgentId: input.parentAgentId ?? existing?.parentAgentId ?? null,
      matterKey: readMetadataString(input.metadata, "yuguang.matterKey") ?? existing?.matterKey,
      repoRoot: readMetadataString(input.metadata, "yuguang.repoRoot") ?? input.cwd ?? existing?.repoRoot,
      manualTitle: readMetadataString(input.metadata, "yuguang.manualTitle") ?? existing?.manualTitle,
      isOrdinaryChat: readMetadataBoolean(input.metadata, "yuguang.ordinaryChat") || (existing?.isOrdinaryChat ?? false),
      provider: input.provider ?? existing?.provider,
      title: input.title ?? existing?.title ?? "",
      sessionStatus,
      lifecycleStage,
      attentionReason:
        input.eventName === "agent.permission.before"
          ? "permission"
          : input.eventName === "agent.permission.after"
            ? "none"
            : input.turnOutcome === "failed"
              ? "error"
              : existing?.attentionReason ?? null,
      turnId: input.turnId ?? existing?.turnId ?? null,
      sourceSeq: (existing?.sourceSeq ?? 0) + 1,
      observedAt: nowIso,
      lastActivityAt: nowIso,
      connectivity: "online",
      evidenceSufficient: Boolean(
        readMetadataString(input.metadata, "yuguang.repoRoot") ?? input.cwd ?? existing?.repoRoot,
      ),
    });
    const res = this.ingestObservations([obs]);
    return res.ingestedCount > 0;
  }

  /** 原生宿主快照摄入入口（从 paseo.agents.list + paseo.workspaces.list 映射，来源严格标记 sdk_snapshot） */
  ingestSdkSnapshot(input: {
    readonly hostId: string;
    readonly agents: readonly WatchSdkSnapshotAgentInput[];
    readonly workspaces?: readonly WatchSdkSnapshotWorkspaceInput[];
    readonly snapshotId: string;
  }): { ingestedCount: number; ignoredCount: number; state: WatchPublicState } {
    if (!this.state.auth.enabled || this.state.auth.hostId !== input.hostId) {
      return {
        ingestedCount: 0,
        ignoredCount: input.agents.length,
        state: this.getPublicState(),
      };
    }
    const wsById = new Map((input.workspaces ?? []).map((w) => [w.id, w]));
    const nowIso = this.now().toISOString();
    const observations: WatchSessionObservation[] = input.agents.map((a) => {
      const ws = a.workspaceId ? wsById.get(a.workspaceId) : undefined;
      const existing = this.state.sessions[this.sessionMapKey(input.hostId, a.id)];
      const roleFromMeta = readMetadataString(a.metadata, "yuguang.role");
      const role =
        roleFromMeta === "reviewer" ||
        roleFromMeta === "qa" ||
        roleFromMeta === "readonly" ||
        roleFromMeta === "lead" ||
        roleFromMeta === "ordinary_chat"
          ? roleFromMeta
          : existing?.role ?? "writer";
      return watchSessionObservationSchema.parse({
        ...(existing ?? {}),
        eventId: `sdk-snap:${input.snapshotId}:${input.hostId}:${a.id}`,
        ingestOrigin: "sdk_snapshot",
        hostId: input.hostId,
        sessionId: a.id,
        workspaceId: a.workspaceId ?? existing?.workspaceId,
        parentAgentId: a.parentAgentId ?? existing?.parentAgentId ?? null,
        matterKey: readMetadataString(a.metadata, "yuguang.matterKey") ?? existing?.matterKey,
        repoRoot:
          ws?.projectRootPath ??
          readMetadataString(a.metadata, "yuguang.repoRoot") ??
          a.cwd ??
          existing?.repoRoot,
        projectId: ws?.projectId ?? existing?.projectId,
        worktreePath: ws?.directory ?? a.cwd ?? existing?.worktreePath,
        baseRef: ws?.branch ?? existing?.baseRef,
        provider: a.provider ?? existing?.provider,
        role,
        isOrdinaryChat:
          role === "ordinary_chat" ||
          readMetadataBoolean(a.metadata, "yuguang.ordinaryChat") ||
          (existing?.isOrdinaryChat ?? false),
        title: a.title ?? existing?.title ?? "",
        manualTitle:
          readMetadataString(a.metadata, "yuguang.manualTitle") ?? existing?.manualTitle,
        sessionStatus: a.status ?? existing?.sessionStatus ?? "idle",
        requiresAttention: a.requiresAttention ?? false,
        attentionReason: a.attentionReason ?? null,
        sourceSeq: (existing?.sourceSeq ?? 0) + 1,
        observedAt: a.updatedAt ?? nowIso,
        lastActivityAt: a.lastActivityAt ?? a.updatedAt ?? nowIso,
        connectivity: "online",
        evidenceSufficient: Boolean(
          ws?.projectRootPath ??
            readMetadataString(a.metadata, "yuguang.repoRoot") ??
            a.cwd ??
            existing?.repoRoot,
        ),
      });
    });
    const res = this.ingestObservations(observations);
    return {
      ingestedCount: res.ingestedCount,
      ignoredCount: res.ignoredCount,
      state: res.state,
    };
  }

  /** 批量摄入会话观测（支持原生来源与隔离合成夹具；强制授权校验、防重、乱序防回退与归并重算） */
  ingestObservations(rawObservations: readonly WatchSessionObservationInput[]): {
    ingestedCount: number;
    ignoredCount: number;
    deduplicatedCount: number;
    state: WatchPublicState;
  } {
    if (!this.state.auth.enabled) {
      return {
        ingestedCount: 0,
        ignoredCount: rawObservations.length,
        deduplicatedCount: 0,
        state: this.getPublicState(),
      };
    }

    let ingestedCount = 0;
    let ignoredCount = 0;
    let deduplicatedCount = 0;

    this.mutate((draft) => {
      const processedSet = new Set(draft.processedEventIds);
      const authHostId = draft.auth.hostId;
      const allowList = draft.auth.authorizedSessionIds;
      let anyApplied = false;

      for (const raw of rawObservations) {
        const obs = watchSessionObservationSchema.parse(raw);

        // 严格宿主隔离：异宿主观测绝不混入当前授权宿主
        if (authHostId && obs.hostId !== authHostId) {
          ignoredCount += 1;
          continue;
        }
        // 可选会话白名单隔离
        if (allowList.length > 0 && !allowList.includes(obs.sessionId)) {
          ignoredCount += 1;
          continue;
        }
        // 事件幂等去重（重启/重连/重复回执不重数）
        if (processedSet.has(obs.eventId)) {
          deduplicatedCount += 1;
          continue;
        }

        const key = this.sessionMapKey(obs.hostId, obs.sessionId);
        const prev = draft.sessions[key];

        // 乱序防回退：若 sourceSeq 严格小于已应用序号（或同序号但时间更早），忽略旧包
        if (
          prev &&
          (obs.sourceSeq < prev.sourceSeq ||
            (obs.sourceSeq === prev.sourceSeq &&
              obs.observedAt.localeCompare(prev.observedAt) < 0))
        ) {
          processedSet.add(obs.eventId);
          deduplicatedCount += 1;
          continue;
        }

        // 普通聊天不强行立项
        if (obs.isOrdinaryChat || obs.role === "ordinary_chat") {
          processedSet.add(obs.eventId);
          if (!draft.ignoredOrdinaryChatIds.includes(obs.sessionId)) {
            draft.ignoredOrdinaryChatIds.push(obs.sessionId);
          }
          ignoredCount += 1;
          continue;
        }

        draft.sessions[key] = this.mergeSessionObservation(prev, obs);
        processedSet.add(obs.eventId);
        ingestedCount += 1;
        anyApplied = true;
      }

      // 保持 processedEventIds 有界（最近 500 条），防止持久化无限增长
      draft.processedEventIds = [...processedSet].slice(-500);

      if (anyApplied) {
        draft.changeSeq += 1;
        this.recomputeMattersAndConflicts(draft);
      }
    });

    return {
      ingestedCount,
      ignoredCount,
      deduplicatedCount,
      state: this.getPublicState(),
    };
  }

  /** 显式记录用户本次查看简报的水位（绝不伪造离开时间） */
  markBriefingViewed(): WatchBriefingSnapshot {
    const nowIso = this.now().toISOString();
    this.mutate((draft) => {
      draft.lastViewedAt = nowIso;
      draft.lastViewedSeq = draft.changeSeq;
    });
    return this.getPublicState().briefing;
  }

  /** 稍后看：静默当前冲突，直到风险实质升级或再次冲突 */
  snoozeConflict(conflictId: string): WatchPublicState {
    const nowIso = this.now().toISOString();
    this.mutate((draft) => {
      const conflict = draft.conflicts[conflictId];
      if (!conflict) return;
      draft.conflicts[conflictId] = {
        ...conflict,
        snoozedAtVersion: conflict.evidenceVersion,
        snoozedRiskLevel: conflict.riskLevel,
        updatedAt: nowIso,
      };
    });
    return this.getPublicState();
  }

  /** 从「稍后看」重新打开分工卡 */
  reopenConflict(conflictId: string): WatchPublicState {
    const nowIso = this.now().toISOString();
    this.mutate((draft) => {
      const conflict = draft.conflicts[conflictId];
      if (!conflict) return;
      draft.conflicts[conflictId] = {
        ...conflict,
        snoozedAtVersion: null,
        snoozedRiskLevel: null,
        updatedAt: nowIso,
      };
    });
    return this.getPublicState();
  }

  /**
   * 单次确认后的隔离协调演练（W5）：
   * - 强绑定 hostId + assistantAgentId + watchGeneration + conflictId + scopeKey + evidenceVersion
   * - 变更/撤销/过期/无权限通道均止步零写
   * - 按 coordinationKey 串行互斥 + 写前持久化意图 + 接收端磁盘幂等，确保异 requestId 并发与重启都仅各写 1 次
   * - 逐方真实从独立接收端磁盘读回校验，未知回执绝不盲目重发
   */
  async confirmCoordination(
    input: WatchConfirmCoordinationInput,
  ): Promise<WatchConfirmCoordinationResult> {
    const precheck = this.validateCoordinationPreconditions(input);
    if (!precheck.ok) {
      return {
        status: precheck.status,
        message: precheck.message,
        coordination: null,
        state: this.getPublicState(),
      };
    }

    const { conflict } = precheck;
    const coordinationKey = buildCoordinationKey({
      hostId: input.hostId,
      assistantAgentId: input.assistantAgentId,
      conflictId: conflict.conflictId,
      scopeKey: conflict.scopeKey,
      evidenceVersion: conflict.evidenceVersion,
      sideIds: [conflict.sides[0].sessionId, conflict.sides[1].sessionId],
    });

    return this.withCoordLock(coordinationKey, async () => {
      // 二次锁内重检，防止并发排队期间状态已变更/撤销或已由另一请求号完成
      const recheck = this.validateCoordinationPreconditions(input);
      if (!recheck.ok) {
        return {
          status: recheck.status,
          message: recheck.message,
          coordination: null,
          state: this.getPublicState(),
        };
      }

      const existingCoord = this.state.coordinations[coordinationKey];
      if (existingCoord) {
        const allDelivered = Object.values(existingCoord.sides).every(
          (s) => s.status === "delivered" || s.status === "confirmed",
        );
        if (allDelivered) {
          this.mutate((draft) => {
            const rec = draft.coordinations[coordinationKey];
            if (rec && !rec.requestIds.includes(input.requestId)) {
              rec.requestIds.push(input.requestId);
            }
          });
          return {
            status: "deduplicated",
            message: `本次分工协调已执行并核验（coordinationKey=${coordinationKey}），不同请求号（${input.requestId}）不会重复写入。`,
            coordination: this.state.coordinations[coordinationKey] ?? null,
            state: this.getPublicState(),
          };
        }
        // 存在未明回执或单边失败时，不盲目重发，先执行只读核对恢复
        return this.reconcileCoordinationUnlocked(coordinationKey, input.requestId, false);
      }

      const nowIso = this.now().toISOString();
      const ownerSide = recheck.conflict.sides[0];
      const otherSide = recheck.conflict.sides[1];

      // 1) 写前意图落盘（requested 态），确保中途崩溃/重启后可按 coordinationKey 核对不双写
      this.mutate((draft) => {
        draft.coordinations[coordinationKey] = {
          coordinationKey,
          conflictId: recheck.conflict.conflictId,
          hostId: input.hostId,
          assistantAgentId: input.assistantAgentId,
          watchGeneration: draft.auth.watchGeneration,
          scopeKey: recheck.conflict.scopeKey,
          evidenceVersion: recheck.conflict.evidenceVersion,
          phase: "requested",
          ownerSessionId: ownerSide.sessionId,
          otherSessionId: otherSide.sessionId,
          sides: {
            [ownerSide.sessionId]: {
              sessionId: ownerSide.sessionId,
              shortTitle: ownerSide.shortTitle,
              status: "pending",
              writeCount: 0,
              readBackVerified: false,
              receiverFilePath: null,
              deliveredAt: null,
              confirmedAt: null,
              lastError: null,
            },
            [otherSide.sessionId]: {
              sessionId: otherSide.sessionId,
              shortTitle: otherSide.shortTitle,
              status: "pending",
              writeCount: 0,
              readBackVerified: false,
              receiverFilePath: null,
              deliveredAt: null,
              confirmedAt: null,
              lastError: null,
            },
          },
          overlapStoppedObservedAt: null,
          verifiedAt: null,
          channelGapReason: null,
          requestIds: [input.requestId],
          updatedAt: nowIso,
        };
        const c = draft.conflicts[recheck.conflict.conflictId];
        if (c) {
          c.coordinationPhase = "requested";
          c.activeCoordinationKey = coordinationKey;
          c.updatedAt = nowIso;
        }
      });

      // 2) 逐方投递至隔离模拟接收端并执行真实磁盘读回核验
      const targetSides: Array<{
        sessionId: string;
        shortTitle: string;
        roleAssignment: "owner" | "keep_other";
        summary: string;
      }> = [
        {
          sessionId: ownerSide.sessionId,
          shortTitle: ownerSide.shortTitle,
          roleAssignment: "owner",
          summary: recheck.conflict.suggestion.ownerDuty,
        },
        {
          sessionId: otherSide.sessionId,
          shortTitle: otherSide.shortTitle,
          roleAssignment: "keep_other",
          summary: recheck.conflict.suggestion.otherKeepDuty,
        },
      ];

      const updatedSides: Record<string, WatchSideReceipt> = {};
      for (const side of targetSides) {
        const mode = input.simulateReceiverBehavior?.[side.sessionId] ?? "ok";
        const deliverRes = this.receiverStore.deliverToMockReceiver(
          {
            coordinationKey,
            conflictId: recheck.conflict.conflictId,
            hostId: input.hostId,
            recipientSessionId: side.sessionId,
            scopeKey: recheck.conflict.scopeKey,
            evidenceVersion: recheck.conflict.evidenceVersion,
            roleAssignment: side.roleAssignment,
            instructionSummary: side.summary,
            deliveredAt: nowIso,
            confirmedAt: null,
            confirmedByReceiver: false,
          },
          mode,
          {
            assertAuthorized: () => {
              const liveCheck = this.validateCoordinationPreconditions(input);
              if (!liveCheck.ok) {
                throw new Error(liveCheck.message);
              }
            },
          },
        );

        if (deliverRes.outcome === "failed") {
          updatedSides[side.sessionId] = {
            sessionId: side.sessionId,
            shortTitle: side.shortTitle,
            status: "failed",
            writeCount: 0,
            readBackVerified: false,
            receiverFilePath: deliverRes.filePath,
            deliveredAt: null,
            confirmedAt: null,
            lastError: deliverRes.error ?? "写入失败",
          };
          continue;
        }

        if (deliverRes.outcome === "unknown_receipt") {
          // 回执不明：严禁把发送调用假设为成功或盲目重发，保持 receipt_unknown 待只读核对
          updatedSides[side.sessionId] = {
            sessionId: side.sessionId,
            shortTitle: side.shortTitle,
            status: "receipt_unknown",
            writeCount: 0,
            readBackVerified: false,
            receiverFilePath: deliverRes.filePath,
            deliveredAt: null,
            confirmedAt: null,
            lastError: deliverRes.error ?? "回执不明，等待只读核对",
          };
          continue;
        }

        // 正常回执：严禁信任内存返回值，必须从独立接收端磁盘真实读回核验
        const readBack = this.receiverStore.readRecordByKeyFromDisk(
          side.sessionId,
          coordinationKey,
          {
            hostId: input.hostId,
            scopeKey: recheck.conflict.scopeKey,
            evidenceVersion: recheck.conflict.evidenceVersion,
          },
        );
        const verified =
          Boolean(readBack) &&
          readBack!.coordinationKey === coordinationKey &&
          readBack!.scopeKey === recheck.conflict.scopeKey &&
          readBack!.evidenceVersion === recheck.conflict.evidenceVersion &&
          readBack!.recipientSessionId === side.sessionId;

        updatedSides[side.sessionId] = {
          sessionId: side.sessionId,
          shortTitle: side.shortTitle,
          status: verified ? "delivered" : "failed",
          writeCount: verified ? 1 : 0,
          readBackVerified: verified,
          receiverFilePath: deliverRes.filePath,
          deliveredAt: verified ? readBack!.deliveredAt : null,
          confirmedAt: verified ? readBack!.confirmedAt : null,
          lastError: verified ? null : "磁盘读回核验未命中匹配记录",
        };
      }

      const phase = this.computeCoordinationPhase(updatedSides, null, null);
      this.mutate((draft) => {
        const rec = draft.coordinations[coordinationKey];
        if (!rec) return;
        rec.sides = updatedSides;
        rec.phase = phase;
        rec.updatedAt = this.now().toISOString();
        const c = draft.conflicts[rec.conflictId];
        if (c) {
          c.coordinationPhase = phase;
          c.activeCoordinationKey = coordinationKey;
          c.updatedAt = rec.updatedAt;
        }
      });

      const finalCoord = this.state.coordinations[coordinationKey]!;
      return {
        status:
          phase === "delivered"
            ? "delivered"
            : phase === "receipt_unknown"
              ? "receipt_unknown"
              : "partial_failed",
        message:
          phase === "delivered"
            ? "已向双方隔离模拟接收端送达分工方案并完成独立磁盘读回核验（尚未等于双方确认或已停止重叠）。"
            : phase === "receipt_unknown"
              ? "存在单边回执不明：已暂停自动重发，请执行只读核对。"
              : "存在单边送达失败：已保留成功侧读回证据，未重复写入成功侧。",
        coordination: finalCoord,
        state: this.getPublicState(),
      };
    });
  }

  /**
   * 对未知回执或单边失败的协调执行严格只读核对：
   * - 锁内强制复核当前有效授权（撤销/关闭/代次/宿主/通道变更一律拒绝，零写入、零状态推进）
   * - 单边失败与未知回执仅从独立接收端磁盘只读核对，严禁自动或显式补发（即使旧调用传 retryFailedSidesOnly=true 也绝不投递）
   */
  async reconcileCoordination(
    coordinationKey: string,
    retryFailedSidesOnly = false,
  ): Promise<WatchConfirmCoordinationResult> {
    return this.withCoordLock(coordinationKey, async () =>
      this.reconcileCoordinationUnlocked(
        coordinationKey,
        undefined,
        retryFailedSidesOnly,
      ),
    );
  }

  private async reconcileCoordinationUnlocked(
    coordinationKey: string,
    requestId?: string,
    retryRequested = false,
  ): Promise<WatchConfirmCoordinationResult> {
    const existing = this.state.coordinations[coordinationKey];
    if (!existing) {
      return {
        status: "blocked_not_found",
        message: `未找到协调记录：${coordinationKey}`,
        coordination: null,
        state: this.getPublicState(),
      };
    }

    // 每次核对前强制复核当前授权与协调对象绑定；显式请求补发时同时复核当前冲突与证据版本
    const authCheck = this.validateExistingCoordinationAuth(
      existing,
      retryRequested,
    );
    if (!authCheck.ok) {
      return {
        status: authCheck.status,
        message: authCheck.message,
        coordination: existing,
        state: this.getPublicState(),
      };
    }

    const nowIso = this.now().toISOString();
    const nextSides: Record<string, WatchSideReceipt> = {};

    for (const [sessionId, side] of Object.entries(existing.sides)) {
      // 1) 始终仅从独立接收端磁盘只读核对真实状态，绝不触发任何补发写入
      const diskRecord = this.receiverStore.readRecordByKeyFromDisk(
        sessionId,
        coordinationKey,
        {
          hostId: existing.hostId,
          scopeKey: existing.scopeKey,
          evidenceVersion: existing.evidenceVersion,
        },
      );
      if (diskRecord) {
        nextSides[sessionId] = {
          ...side,
          status: diskRecord.confirmedByReceiver ? "confirmed" : "delivered",
          writeCount: Math.max(side.writeCount, 1),
          readBackVerified: true,
          deliveredAt: diskRecord.deliveredAt,
          confirmedAt: diskRecord.confirmedAt,
          lastError: null,
        };
        continue;
      }

      // 2) 磁盘确认未落盘：未知回执转为 failed，单边失败保持 failed，绝不自动或显式重发
      if (side.status === "receipt_unknown") {
        nextSides[sessionId] = {
          ...side,
          status: "failed",
          readBackVerified: false,
          lastError: retryRequested
            ? "只读核对确认模拟接收端未落盘；单边失败/未知回执禁止补发（已忽略 retryFailedSidesOnly=true）"
            : "只读核对确认模拟接收端未落盘（未自动重发）",
        };
        continue;
      }

      if (side.status === "failed" || side.status === "pending") {
        nextSides[sessionId] = {
          ...side,
          status: "failed",
          readBackVerified: false,
          lastError: retryRequested
            ? "单边失败仅执行只读核对，禁止经旧协调键补发（已拒绝 retryFailedSidesOnly=true 写入）"
            : side.lastError ?? "只读核对确认模拟接收端未落盘（未自动重发）",
        };
        continue;
      }

      nextSides[sessionId] = side;
    }

    const phase = this.computeCoordinationPhase(
      nextSides,
      existing.overlapStoppedObservedAt,
      existing.verifiedAt,
    );

    this.mutate((draft) => {
      const rec = draft.coordinations[coordinationKey];
      if (!rec) return;
      const prevPhase = rec.phase;
      const alreadySettledForThisCoord =
        draft.settledScopes[rec.conflictId]?.coordinationKey === coordinationKey;
      rec.sides = nextSides;
      rec.phase = phase;
      rec.updatedAt = nowIso;
      if (requestId && !rec.requestIds.includes(requestId)) {
        rec.requestIds.push(requestId);
      }
      const c = draft.conflicts[rec.conflictId];
      // 仅当当前冲突仍绑定此协调键且范围、证据版本与有序双方完全一致时才回写冲突阶段，防止旧回执污染新版本冲突
      const matchesCurrentConflict =
        Boolean(c) &&
        c!.activeCoordinationKey === coordinationKey &&
        c!.scopeKey === rec.scopeKey &&
        c!.evidenceVersion === rec.evidenceVersion &&
        c!.sides[0].sessionId === rec.ownerSessionId &&
        c!.sides[1].sessionId === rec.otherSessionId &&
        c!.suggestion.ownerSessionId === rec.ownerSessionId &&
        c!.suggestion.otherSessionId === rec.otherSessionId;
      // D1 & S4：仅首次完成该轮双确认时激活分工并在同一事务内清除再冲突标记，重复核对绝不重建分工
      const transitionedToBothConfirmed =
        prevPhase !== "both_confirmed" &&
        prevPhase !== "overlap_stopped" &&
        prevPhase !== "verified" &&
        phase === "both_confirmed";
      if (matchesCurrentConflict && c) {
        c.coordinationPhase = phase;
        c.updatedAt = nowIso;
        if (transitionedToBothConfirmed && !alreadySettledForThisCoord) {
          this.activateSettledScope(draft, c, rec, nowIso);
          c.reconflictAfterSettlement = false;
          c.riskLevel = "parallel_safe";
        }
      }
    });

    const finalCoord = this.state.coordinations[coordinationKey]!;
    return {
      status:
        phase === "delivered" || phase === "both_confirmed" || phase === "overlap_stopped" || phase === "verified"
          ? "delivered"
          : phase === "receipt_unknown"
            ? "receipt_unknown"
            : "partial_failed",
      message:
        retryRequested && phase === "partial_failed"
          ? "单边失败仅执行只读核对，严禁自动或显式补发（即使 retryFailedSidesOnly=true 也不投递）；已保留成功侧磁盘证据。"
          : "已完成隔离模拟接收端只读磁盘核对并同步状态。",
      coordination: finalCoord,
      state: this.getPublicState(),
    };
  }

  /**
   * 模拟接收端在独立磁盘上写入“已确认分工”，并由服务端从独立磁盘读回同步阶段：
   * - 落盘前必须复核当前有效授权、授权代次、宿主/助理、协调通道及当前冲突范围/证据版本，
   *   撤权或证据换版后的迟到确认严禁改写任一端模拟接收文件或推进状态。
   * - 只有双方均在独立磁盘确认后，才推进到 both_confirmed（仍不等于 overlap_stopped 或 verified）。
   */
  confirmReceiverOnDisk(sessionId: string, coordinationKey: string): WatchPublicState {
    const nowIso = this.now().toISOString();
    const coord = this.state.coordinations[coordinationKey];
    if (!coord || !coord.sides[sessionId]) {
      return this.getPublicState();
    }

    const authCheck = this.validateExistingCoordinationAuth(coord, true);
    if (!authCheck.ok) {
      return this.getPublicState();
    }

    const updated = this.receiverStore.markReceiverConfirmedOnDisk(
      sessionId,
      coordinationKey,
      nowIso,
      {
        hostId: coord.hostId,
        scopeKey: coord.scopeKey,
        evidenceVersion: coord.evidenceVersion,
        assertAuthorized: () => {
          const liveCheck = this.validateExistingCoordinationAuth(coord, true);
          if (!liveCheck.ok) {
            throw new Error(liveCheck.message);
          }
        },
      },
    );
    if (!updated) return this.getPublicState();

    // 必须真实从磁盘读回核验，不信任返回值
    const readBack = this.receiverStore.readRecordByKeyFromDisk(
      sessionId,
      coordinationKey,
      {
        hostId: coord.hostId,
        scopeKey: coord.scopeKey,
        evidenceVersion: coord.evidenceVersion,
      },
    );
    if (!readBack || !readBack.confirmedByReceiver) {
      return this.getPublicState();
    }

    this.mutate((draft) => {
      const rec = draft.coordinations[coordinationKey];
      if (!rec || !rec.sides[sessionId]) return;
      const prevPhase = rec.phase;
      const alreadySettledForThisCoord =
        draft.settledScopes[rec.conflictId]?.coordinationKey === coordinationKey;
      rec.sides[sessionId] = {
        ...rec.sides[sessionId]!,
        status: "confirmed",
        readBackVerified: true,
        confirmedAt: readBack.confirmedAt,
        lastError: null,
      };
      const phase = this.computeCoordinationPhase(
        rec.sides,
        rec.overlapStoppedObservedAt,
        rec.verifiedAt,
      );
      rec.phase = phase;
      rec.updatedAt = nowIso;

      const c = draft.conflicts[rec.conflictId];
      const matchesCurrentConflict =
        Boolean(c) &&
        c!.activeCoordinationKey === coordinationKey &&
        c!.scopeKey === rec.scopeKey &&
        c!.evidenceVersion === rec.evidenceVersion &&
        c!.sides[0].sessionId === rec.ownerSessionId &&
        c!.sides[1].sessionId === rec.otherSessionId &&
        c!.suggestion.ownerSessionId === rec.ownerSessionId &&
        c!.suggestion.otherSessionId === rec.otherSessionId;
      // D1 & S4：仅首次完成该轮双确认时激活分工并在同一事务内清除再冲突标记，重复确认回执绝不重建分工
      const transitionedToBothConfirmed =
        prevPhase !== "both_confirmed" &&
        prevPhase !== "overlap_stopped" &&
        prevPhase !== "verified" &&
        phase === "both_confirmed";
      if (matchesCurrentConflict && c) {
        c.coordinationPhase = phase;
        c.updatedAt = nowIso;
        if (transitionedToBothConfirmed && !alreadySettledForThisCoord) {
          this.activateSettledScope(draft, c, rec, nowIso);
          c.reconflictAfterSettlement = false;
          c.riskLevel = "parallel_safe";
        }
      }
    });

    return this.getPublicState();
  }

  /** 仅当当前授权与证据仍有效且后续真实观测确认双方已停止重叠写入后，才推进到 overlap_stopped */
  recordOverlapStopped(coordinationKey: string): WatchPublicState {
    const existing = this.state.coordinations[coordinationKey];
    if (!existing) return this.getPublicState();
    const authCheck = this.validateExistingCoordinationAuth(existing, true);
    if (!authCheck.ok) return this.getPublicState();

    const nowIso = this.now().toISOString();
    this.mutate((draft) => {
      const rec = draft.coordinations[coordinationKey];
      if (!rec) return;
      const bothConfirmed = Object.values(rec.sides).every(
        (s) => s.status === "confirmed" && s.readBackVerified,
      );
      if (!bothConfirmed) return;
      rec.overlapStoppedObservedAt = nowIso;
      rec.phase = rec.verifiedAt ? "verified" : "overlap_stopped";
      rec.updatedAt = nowIso;
      const c = draft.conflicts[rec.conflictId];
      if (
        c &&
        c.activeCoordinationKey === coordinationKey &&
        c.scopeKey === rec.scopeKey &&
        c.evidenceVersion === rec.evidenceVersion
      ) {
        c.coordinationPhase = rec.phase;
        c.updatedAt = nowIso;
      }
    });
    return this.getPublicState();
  }

  /** 仅当当前授权与证据仍有效且已停止重叠并完成验收核对后，才推进到 verified */
  recordCoordinationVerified(coordinationKey: string): WatchPublicState {
    const existing = this.state.coordinations[coordinationKey];
    if (!existing) return this.getPublicState();
    const authCheck = this.validateExistingCoordinationAuth(existing, true);
    if (!authCheck.ok) return this.getPublicState();

    const nowIso = this.now().toISOString();
    this.mutate((draft) => {
      const rec = draft.coordinations[coordinationKey];
      if (!rec || !rec.overlapStoppedObservedAt) return;
      rec.verifiedAt = nowIso;
      rec.phase = "verified";
      rec.updatedAt = nowIso;
      const c = draft.conflicts[rec.conflictId];
      if (
        c &&
        c.activeCoordinationKey === coordinationKey &&
        c.scopeKey === rec.scopeKey &&
        c.evidenceVersion === rec.evidenceVersion
      ) {
        c.coordinationPhase = "verified";
        c.updatedAt = nowIso;
      }
    });
    return this.getPublicState();
  }

  /** 直接从独立隔离模拟接收端磁盘读回记录（供单测与 QA 独立核数） */
  readReceiverRecordsFromDisk(sessionId: string): WatchReceiverRecord[] {
    return this.receiverStore.readRecordsFromDisk(sessionId);
  }

  getMatters(): WatchMatterRecord[] {
    return Object.values(this.state.matters).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  getConflicts(): WatchConflictRecord[] {
    return Object.values(this.state.conflicts).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  getPublicState(): WatchPublicState {
    const briefing = this.buildBriefingSnapshot(this.state);
    return {
      auth: structuredClone(this.state.auth),
      briefing,
      coordinations: Object.values(this.state.coordinations).sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt),
      ),
      sdkCapabilities: {
        nativeHooksSupported: true,
        nativeSnapshotsSupported: true,
        timelineNavigationSupported: false,
        topTabExtensionSupported: false,
        topTabGapReason:
          "@getpaseo/plugin@0.18.1 未提供原生顶部会话页签扩展点，改由侧栏会话行/全部会话只读契约承接",
      },
    };
  }

  /**
   * 复核既有协调记录在当前运行态下是否仍持有有效且匹配的授权；
   * 当 requireCurrentEvidence=true 时，额外要求当前冲突、范围、证据版本及活动协调键一致。
   */
  private validateExistingCoordinationAuth(
    existing: WatchCoordinationRecord,
    requireCurrentEvidence: boolean,
  ):
    | { ok: true }
    | {
        ok: false;
        status: WatchConfirmCoordinationResult["status"];
        message: string;
      } {
    const auth = this.state.auth;
    if (!auth.enabled) {
      return {
        ok: false,
        status: auth.revokedAt ? "blocked_revoked" : "blocked_disabled",
        message: auth.revokedAt
          ? "并行会话看护授权已撤销，拒绝使用旧协调键核对、补发或推进状态。"
          : "并行会话看护默认关闭，未显式授权前拒绝操作模拟接收端或协调状态。",
      };
    }
    if (
      auth.hostId !== existing.hostId ||
      auth.assistantAgentId !== existing.assistantAgentId
    ) {
      return {
        ok: false,
        status: "blocked_host_mismatch",
        message: "当前授权宿主或助理会话与原协调记录不一致，旧协调键已失效，零写入。",
      };
    }
    if (auth.coordinationChannelMode !== "isolated_mock_only") {
      return {
        ok: false,
        status: "blocked_no_channel",
        message: "当前未授予可用隔离模拟协调通道，拒绝使用旧协调键操作接收端。",
      };
    }
    if (auth.watchGeneration !== existing.watchGeneration) {
      return {
        ok: false,
        status: "blocked_generation_mismatch",
        message: "看护授权代次已变更（曾撤销或重绑），旧协调键已失效，零写入。",
      };
    }
    // S1：无论默认核对还是显式要求校验当前证据，已触发再冲突的旧协调键一律在读盘与改盘前直接拦截
    if (existing.phase === "reconflicted") {
      return {
        ok: false,
        status: "blocked_stale_evidence",
        message: "原已确认分工已触发再次冲突，旧协调键已失效，零写入。",
      };
    }
    if (requireCurrentEvidence) {
      const conflict = this.state.conflicts[existing.conflictId];
      if (!conflict) {
        return {
          ok: false,
          status: "blocked_not_found",
          message: `原冲突记录不存在或已失效：${existing.conflictId}`,
        };
      }
      if (conflict.scopeKey !== existing.scopeKey) {
        return {
          ok: false,
          status: "blocked_scope_mismatch",
          message: `协调范围已变更（原 ${existing.scopeKey}，现 ${conflict.scopeKey}），旧协调键已失效，零写入。`,
        };
      }
      if (conflict.evidenceVersion !== existing.evidenceVersion) {
        return {
          ok: false,
          status: "blocked_stale_evidence",
          message: `冲突依据已更新至 v${conflict.evidenceVersion}（旧协调键绑定 v${existing.evidenceVersion}），已止步零写入。`,
        };
      }
      if (conflict.activeCoordinationKey !== existing.coordinationKey) {
        return {
          ok: false,
          status: "blocked_stale_evidence",
          message:
            conflict.activeCoordinationKey === null
              ? "当前冲突的活动协调已解绑或失效，旧协调键已失效，零写入。"
              : "当前冲突已绑定新的活动协调记录，旧协调键已失效，零写入。",
        };
      }
      if (
        conflict.sides[0].sessionId !== existing.ownerSessionId ||
        conflict.sides[1].sessionId !== existing.otherSessionId ||
        conflict.suggestion.ownerSessionId !== existing.ownerSessionId ||
        conflict.suggestion.otherSessionId !== existing.otherSessionId
      ) {
        return {
          ok: false,
          status: "blocked_stale_evidence",
          message: `当前冲突建议双方已变更（原 ${existing.ownerSessionId}/${existing.otherSessionId}，现 ${conflict.sides[0].sessionId}/${conflict.sides[1].sessionId}），旧协调键已失效，零写入。`,
        };
      }
    }
    return { ok: true };
  }

  private validateCoordinationPreconditions(
    input: WatchConfirmCoordinationInput,
  ):
    | { ok: true; conflict: WatchConflictRecord }
    | {
        ok: false;
        status: WatchConfirmCoordinationResult["status"];
        message: string;
      } {
    const auth = this.state.auth;
    if (!auth.enabled) {
      return {
        ok: false,
        status: auth.revokedAt ? "blocked_revoked" : "blocked_disabled",
        message: auth.revokedAt
          ? "并行会话看护授权已撤销，严禁写入模拟接收端。"
          : "并行会话看护默认关闭，未显式开启前严禁执行协调。",
      };
    }
    if (auth.hostId !== input.hostId || auth.assistantAgentId !== input.assistantAgentId) {
      return {
        ok: false,
        status: "blocked_host_mismatch",
        message: "宿主或助理会话标识与当前授权不一致，已阻断写入。",
      };
    }
    if (auth.watchGeneration !== input.expectedWatchGeneration) {
      return {
        ok: false,
        status: "blocked_generation_mismatch",
        message: "看护授权代次已变更（可能经历撤销或重绑），旧确认已失效，零写入。",
      };
    }
    if (auth.coordinationChannelMode !== "isolated_mock_only") {
      return {
        ok: false,
        status: "blocked_no_channel",
        message: "当前未授予可用隔离模拟协调通道，仅展示分工建议，绝不自动写入或拦截会话。",
      };
    }
    const conflict = this.state.conflicts[input.conflictId];
    if (!conflict) {
      return {
        ok: false,
        status: "blocked_not_found",
        message: `冲突记录不存在或已失效：${input.conflictId}`,
      };
    }
    if (conflict.scopeKey !== input.scopeKey) {
      return {
        ok: false,
        status: "blocked_scope_mismatch",
        message: `协调范围已变更（预期 ${input.scopeKey}，当前 ${conflict.scopeKey}），请重新预览确认。`,
      };
    }
    if (conflict.evidenceVersion !== input.evidenceVersion) {
      return {
        ok: false,
        status: "blocked_stale_evidence",
        message: `双方依据已更新至 v${conflict.evidenceVersion}（确认版本 v${input.evidenceVersion} 已过期），已止步零写入。`,
      };
    }
    if (conflict.riskLevel === "parallel_safe" || conflict.riskLevel === "unknown") {
      return {
        ok: false,
        status: "blocked_stale_evidence",
        message: `当前冲突风险为 ${conflict.riskLevel}，不满足单次协调确认条件，零写入。`,
      };
    }
    return { ok: true, conflict };
  }

  private activateSettledScope(
    draft: PersistedWatchState,
    conflict: WatchConflictRecord,
    coord: WatchCoordinationRecord,
    nowIso: string,
  ): void {
    const ownerSide = conflict.sides[0];
    const otherSide = conflict.sides[1];
    if (
      ownerSide.sessionId !== coord.ownerSessionId ||
      otherSide.sessionId !== coord.otherSessionId
    ) {
      throw new Error(
        `协调双方与当前冲突有序双方不一致（coord=${coord.ownerSessionId}/${coord.otherSessionId}, conflict=${ownerSide.sessionId}/${otherSide.sessionId}）`,
      );
    }
    const collectMatterSessions = (
      matterId: string | undefined,
      fallbackSessionId: string,
    ): WatchSessionObservation[] => {
      const matter = matterId ? draft.matters[matterId] : undefined;
      if (matter && matter.sessionIds.length > 0) {
        const list = matter.sessionIds
          .map((sid) => draft.sessions[this.sessionMapKey(conflict.hostId, sid)])
          .filter((s): s is WatchSessionObservation => Boolean(s));
        if (list.length > 0) return list;
      }
      const fallback = draft.sessions[this.sessionMapKey(conflict.hostId, fallbackSessionId)];
      return fallback ? [fallback] : [];
    };

    const ownerSessions = collectMatterSessions(ownerSide?.matterId, coord.ownerSessionId);
    const otherSessions = collectMatterSessions(otherSide?.matterId, coord.otherSessionId);

    draft.settledScopes[conflict.conflictId] = buildSettledScopeFromConflict({
      conflict,
      coordinationKey: coord.coordinationKey,
      ownerSessionId: coord.ownerSessionId,
      otherSessionId: coord.otherSessionId,
      ownerMatterId: ownerSide?.matterId,
      otherMatterId: otherSide?.matterId,
      ownerSessions,
      otherSessions,
      nowIso,
    });
  }

  private computeCoordinationPhase(
    sides: Record<string, WatchSideReceipt>,
    overlapStoppedObservedAt: string | null,
    verifiedAt: string | null,
  ): WatchCoordinationPhase {
    const list = Object.values(sides);
    if (list.length === 0) return "requested";
    if (list.some((s) => s.status === "receipt_unknown")) return "receipt_unknown";
    if (list.some((s) => s.status === "failed")) return "partial_failed";
    if (list.every((s) => s.status === "confirmed" && s.readBackVerified)) {
      if (verifiedAt) return "verified";
      if (overlapStoppedObservedAt) return "overlap_stopped";
      return "both_confirmed";
    }
    if (
      list.every(
        (s) =>
          (s.status === "delivered" || s.status === "confirmed") &&
          s.readBackVerified,
      )
    ) {
      return "delivered";
    }
    return "requested";
  }

  private mergeSessionObservation(
    prev: WatchSessionObservation | undefined,
    next: WatchSessionObservation,
  ): WatchSessionObservation {
    if (!prev) return next;
    return {
      ...next,
      workspaceId: next.workspaceId ?? prev.workspaceId,
      parentAgentId: next.parentAgentId ?? prev.parentAgentId,
      handoffFromSessionId: next.handoffFromSessionId ?? prev.handoffFromSessionId,
      matterKey: next.matterKey ?? prev.matterKey,
      repoRoot: next.repoRoot ?? prev.repoRoot,
      projectId: next.projectId ?? prev.projectId,
      worktreePath: next.worktreePath ?? prev.worktreePath,
      baseRef: next.baseRef ?? prev.baseRef,
      baseSha: next.baseSha ?? prev.baseSha,
      manualTitle: next.manualTitle ?? prev.manualTitle,
      goal: next.goal ?? prev.goal,
      completedSummary: next.completedSummary ?? prev.completedSummary,
    };
  }

  private recomputeMattersAndConflicts(draft: PersistedWatchState): void {
    const hostId = draft.auth.hostId ?? this.defaultHostId;
    const nowMs = this.now().getTime();
    const nowIso = this.now().toISOString();
    const hostSessions = Object.values(draft.sessions).filter(
      (s) => s.hostId === hostId && !s.isOrdinaryChat && s.role !== "ordinary_chat",
    );
    const byId = new Map(hostSessions.map((s) => [s.sessionId, s]));

    // 解析每个会话归属的根会话（追踪 parentAgentId / handoffFromSessionId，防环）
    const resolveRootSession = (session: WatchSessionObservation): WatchSessionObservation => {
      let cur = session;
      const visited = new Set<string>([cur.sessionId]);
      while (true) {
        const parentId = cur.parentAgentId ?? cur.handoffFromSessionId ?? null;
        if (!parentId || visited.has(parentId)) break;
        const parent = byId.get(parentId);
        if (!parent) break;
        // 若子会话显式声明了不同于父会话的 matterKey，则独立成事（同根多事）
        if (cur.matterKey && parent.matterKey && cur.matterKey !== parent.matterKey) {
          break;
        }
        visited.add(parent.sessionId);
        cur = parent;
      }
      return cur;
    };

    // 按 (hostId, explicitMatterKey || rootSessionId) 归并：绝不按 title 或单独 repoRoot 合并
    const groups = new Map<string, WatchSessionObservation[]>();
    for (const session of hostSessions) {
      const root = resolveRootSession(session);
      const effectiveMatterKey =
        session.matterKey ?? root.matterKey ?? `session:${root.sessionId}`;
      const matterId = `matter::${hostId}::${effectiveMatterKey}`;
      const list = groups.get(matterId) ?? [];
      list.push(session);
      groups.set(matterId, list);
    }

    const nextMatters: Record<string, WatchMatterRecord> = {};
    for (const [matterId, members] of groups.entries()) {
      const sortedMembers = [...members].sort((a, b) =>
        a.observedAt.localeCompare(b.observedAt),
      );
      const rootCandidate =
        sortedMembers.find((m) => !m.parentAgentId && !m.handoffFromSessionId && !READONLY_ROLES.has(m.role)) ??
        sortedMembers.find((m) => !READONLY_ROLES.has(m.role)) ??
        sortedMembers[0]!;
      const existing = draft.matters[matterId];

      // 手动命名优先；否则保持首次稳定短标题，动态进展绝不污染短标题
      const manualTitle =
        sortedMembers.map((m) => m.manualTitle).filter(Boolean).at(-1) ??
        existing?.manualTitle ??
        null;
      const originalTitle = existing?.originalTitle || rootCandidate.title || "未命名会话";
      const titleHistory = [
        ...new Set([
          ...(existing?.titleHistory ?? []),
          ...sortedMembers.map((m) => m.title).filter(Boolean),
        ]),
      ];
      const shortTitle = manualTitle
        ? deriveShortTitle(manualTitle, manualTitle)
        : existing?.shortTitle ?? deriveShortTitle(originalTitle, null);

      const childSessions = sortedMembers.filter(
        (m) => m.sessionId !== rootCandidate.sessionId && Boolean(m.parentAgentId),
      );
      const activeSubagents = childSessions.filter(
        (c) =>
          c.sessionStatus === "running" ||
          c.sessionStatus === "initializing" ||
          c.sessionStatus === "queued" ||
          c.lifecycleStage === "running" ||
          c.lifecycleStage === "awaiting_permission",
      );
      const reviewerSessionIds = sortedMembers
        .filter((m) => READONLY_ROLES.has(m.role))
        .map((m) => m.sessionId);

      // 计算最新活跃时间与是否过期/失联
      const latestActivityIso = sortedMembers
        .map((m) => m.lastActivityAt ?? m.observedAt)
        .sort()
        .at(-1) ?? nowIso;
      const anyDisconnected = sortedMembers.some((m) => m.connectivity === "disconnected");
      const anyMarkedStale = sortedMembers.some((m) => m.connectivity === "stale");
      const ageMs = nowMs - Date.parse(latestActivityIso);
      const staleByAge = Number.isFinite(ageMs) && ageMs > this.staleThresholdMs;
      const stale = anyDisconnected || anyMarkedStale || staleByAge;
      const connectivity: WatchMatterRecord["connectivity"] = anyDisconnected
        ? "disconnected"
        : stale
          ? "stale"
          : "online";

      const parentBaseStage = resolveBaseStageFromSession(rootCandidate);
      const parentIsIdleOrDone =
        rootCandidate.sessionStatus === "idle" ||
        rootCandidate.sessionStatus === "closed" ||
        parentBaseStage === "dev_done_pending_qa" ||
        parentBaseStage === "verified";
      const parentIdleChildRunning = parentIsIdleOrDone && activeSubagents.length > 0;

      // 合成动态阶段：失联/过期绝不冒充完成；父空闲子运行绝不误报完成
      let stage: WatchMatterStage;
      let stageLabel: string;
      if (anyDisconnected || stale) {
        stage = "unknown_stale";
        stageLabel = anyDisconnected ? "宿主失联（状态待核对）" : "长时间无更新（状态已过期）";
      } else if (sortedMembers.some((m) => resolveBaseStageFromSession(m) === "awaiting_permission")) {
        stage = "awaiting_permission";
        stageLabel = STAGE_LABELS.awaiting_permission;
      } else if (sortedMembers.some((m) => resolveBaseStageFromSession(m) === "failed")) {
        stage = "failed";
        stageLabel = STAGE_LABELS.failed;
      } else if (parentIdleChildRunning) {
        stage = "running";
        stageLabel = `子任务执行中（${activeSubagents.length} 个活跃子会话，父会话等待中）`;
      } else if (sortedMembers.some((m) => resolveBaseStageFromSession(m) === "running")) {
        stage = "running";
        stageLabel = STAGE_LABELS.running;
      } else {
        stage = parentBaseStage;
        stageLabel = STAGE_LABELS[stage];
      }

      const latestMember = sortedMembers.at(-1)!;
      const blocker =
        sortedMembers.map((m) => m.blocker).filter(Boolean).at(-1) ??
        (stage === "awaiting_permission"
          ? "等待本人确认权限"
          : stage === "failed"
            ? "任务执行失败待排查"
            : null);
      const waitingOn =
        sortedMembers.map((m) => m.waitingOn).filter(Boolean).at(-1) ??
        (stage === "awaiting_permission"
          ? "本人决定"
          : parentIdleChildRunning
            ? `子会话 ${activeSubagents.map((s) => s.sessionId).join("、")}`
            : stage === "waiting_upstream"
              ? "上游依赖"
              : null);

      const evidenceItems: WatchEvidenceItem[] = [];
      for (const m of sortedMembers) {
        evidenceItems.push({
          id: `ev-${m.eventId}`,
          source:
            m.ingestOrigin === "sdk_hook"
              ? "sdk_hook"
              : m.ingestOrigin === "sdk_snapshot"
                ? "sdk_snapshot"
                : "isolated_fixture",
          sessionId: m.sessionId,
          label: `${m.ingestOrigin} · ${m.sessionId}`,
          detail: `状态=${m.sessionStatus}，阶段=${resolveBaseStageFromSession(m)}，仓库=${m.repoRoot ?? "未知"}`,
          observedAt: m.observedAt,
        });
        for (const extra of m.extraEvidence) {
          evidenceItems.push(extra);
        }
      }

      const effectiveMatterKey =
        rootCandidate.matterKey ?? `session:${rootCandidate.sessionId}`;
      const missingReasons = [
        ...new Set(sortedMembers.flatMap((m) => m.missingEvidenceReasons)),
      ];
      const evidenceSufficient =
        sortedMembers.every((m) => m.evidenceSufficient) && missingReasons.length === 0;

      const changed =
        !existing ||
        existing.stage !== stage ||
        existing.stageLabel !== stageLabel ||
        existing.blocker !== blocker ||
        existing.waitingOn !== waitingOn ||
        existing.sessionIds.join(",") !== sortedMembers.map((m) => m.sessionId).join(",") ||
        existing.updatedAt !== latestMember.observedAt;

      nextMatters[matterId] = {
        matterId,
        hostId,
        matterKey: effectiveMatterKey,
        primarySessionId: rootCandidate.sessionId,
        workspaceId: rootCandidate.workspaceId ?? null,
        repoRoot: rootCandidate.repoRoot ?? null,
        projectId: rootCandidate.projectId ?? null,
        baseSha: rootCandidate.baseSha ?? null,
        shortTitle,
        manualTitle,
        originalTitle,
        titleHistory,
        goal: rootCandidate.goal || latestMember.goal || originalTitle,
        completedSummary:
          sortedMembers.map((m) => m.completedSummary).filter(Boolean).at(-1) ??
          existing?.completedSummary ??
          "暂无已完成节点摘要",
        stage,
        stageLabel,
        parentIdleChildRunning,
        blocker,
        waitingOn,
        nextStep:
          sortedMembers.map((m) => m.nextStep).filter(Boolean).at(-1) ??
          (parentIdleChildRunning
            ? "等待活跃子会话回报结果"
            : stage === "awaiting_permission"
              ? "需要你确认授权后继续"
              : "持续观察进展"),
        connectivity,
        stale,
        evidenceVersion: existing
          ? changed
            ? existing.evidenceVersion + 1
            : existing.evidenceVersion
          : 1,
        evidenceSufficient,
        missingEvidenceReasons: missingReasons,
        sessionIds: sortedMembers.map((m) => m.sessionId),
        activeSubagentIds: activeSubagents.map((s) => s.sessionId),
        reviewerSessionIds,
        ingestOrigins: [...new Set(sortedMembers.map((m) => m.ingestOrigin))],
        evidenceItems: evidenceItems.slice(-20),
        firstSeenSeq: existing?.firstSeenSeq ?? draft.changeSeq,
        lastChangeSeq: changed ? draft.changeSeq : existing.lastChangeSeq,
        updatedAt: latestMember.observedAt,
      };
    }

    draft.matters = nextMatters;

    const usedConflictIds = new Set<string>([
      ...Object.keys(draft.settledScopes),
      ...Object.values(draft.coordinations).map((c) => c.conflictId),
    ]);

    const { conflicts, violatedSettledConflictIds } = analyzeParallelConflicts({
      hostId,
      matters: Object.values(nextMatters),
      sessionsById: Object.fromEntries(hostSessions.map((s) => [s.sessionId, s])),
      existingConflicts: draft.conflicts,
      settledScopes: draft.settledScopes,
      usedConflictIds,
      changeSeq: draft.changeSeq,
      nowIso,
    });

    for (const violatedId of violatedSettledConflictIds) {
      const settled = draft.settledScopes[violatedId];
      if (settled) {
        // S3：首次违约后旧协调键永久失效（active=false），但 protectionActive 保持 true 维持原槽与确认基线保护
        settled.active = false;
        settled.protectionActive = true;
      }
    }

    // R2-1/R2-2/R2-3：更新原槽版本高水位，并同步将已解绑且不归属现行有效分工的在途协调键置为 reconflicted
    for (const settled of Object.values(draft.settledScopes)) {
      const currentConflict = conflicts[settled.conflictId];
      if (currentConflict) {
        settled.lastConflictVersion = Math.max(
          settled.lastConflictVersion ?? settled.settledAtVersion,
          currentConflict.evidenceVersion,
        );
      }
      const activeKey = currentConflict?.activeCoordinationKey ?? null;
      const settledActiveKey = settled.active ? (settled.coordinationKey ?? null) : null;
      for (const coord of Object.values(draft.coordinations)) {
        if (coord.conflictId !== settled.conflictId) continue;
        if (coord.coordinationKey === activeKey) continue;
        if (settledActiveKey && coord.coordinationKey === settledActiveKey) continue;
        if (coord.phase !== "reconflicted") {
          coord.phase = "reconflicted";
          coord.updatedAt = nowIso;
        }
      }
    }

    draft.conflicts = conflicts;
  }

  private buildBriefingSnapshot(state: PersistedWatchState): WatchBriefingSnapshot {
    const hostId = state.auth.hostId ?? this.defaultHostId;
    const nowIso = this.now().toISOString();
    const watermarkKind =
      state.lastViewedAt === null ? "first_view_no_prior_watermark" : "since_last_view";
    const cutoffSeq = state.lastViewedAt === null ? 0 : state.lastViewedSeq;

    const allConflicts = Object.values(state.conflicts);
    const needsDecisionConflicts: WatchConflictRecord[] = [];
    const snoozedConflicts: WatchConflictRecord[] = [];
    const settledConflicts: WatchConflictRecord[] = [];

    for (const c of allConflicts) {
      const isSettled =
        c.coordinationPhase === "both_confirmed" ||
        c.coordinationPhase === "overlap_stopped" ||
        c.coordinationPhase === "verified";
      if (isSettled && !c.reconflictAfterSettlement) {
        settledConflicts.push(c);
        continue;
      }
      if (c.riskLevel === "parallel_safe") {
        continue;
      }
      if (
        c.snoozedAtVersion !== null &&
        c.snoozedAtVersion === c.evidenceVersion &&
        !c.reconflictAfterSettlement
      ) {
        snoozedConflicts.push(c);
        continue;
      }
      needsDecisionConflicts.push(c);
    }

    const allMatters = Object.values(state.matters).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
    const changedMatters = allMatters.filter(
      (m) => watermarkKind === "first_view_no_prior_watermark" || m.lastChangeSeq > cutoffSeq,
    );
    const newRiskOrBlockerMatters = changedMatters.filter(
      (m) =>
        m.stage === "awaiting_permission" ||
        m.stage === "failed" ||
        m.stage === "unknown_stale" ||
        Boolean(m.blocker),
    );
    const riskIds = new Set(newRiskOrBlockerMatters.map((m) => m.matterId));
    const normalChangedMatters = changedMatters.filter((m) => !riskIds.has(m.matterId));

    const channelAvailable =
      state.auth.enabled && state.auth.coordinationChannelMode === "isolated_mock_only";
    const channelGapReason = !state.auth.enabled
      ? "并行会话看护默认关闭，未授权监听与协调。"
      : state.auth.coordinationChannelMode !== "isolated_mock_only"
        ? "未授予隔离模拟协调通道，仅提供只读风险识别与分工建议，不会向任何会话发指令。"
        : null;

    return {
      briefingId: `brief-${hostId}-seq${state.changeSeq}`,
      hostId,
      assistantAgentId: state.auth.assistantAgentId,
      watermarkKind,
      lastViewedAt: state.lastViewedAt,
      lastViewedSeq: state.lastViewedSeq,
      currentSeq: state.changeSeq,
      generatedAt: nowIso,
      isolatedNotice: "仅在隔离环境演练，不操作真实会话；确认分工不等于已停止重叠或已验收。",
      channelAvailable,
      channelGapReason,
      needsDecisionConflicts,
      snoozedConflicts,
      settledConflicts,
      newRiskOrBlockerMatters,
      normalChangedMatters,
      allMatters,
      ignoredOrdinaryChatCount: state.ignoredOrdinaryChatIds.length,
    };
  }

  private sessionMapKey(hostId: string, sessionId: string): string {
    return `${hostId}::${sessionId}`;
  }

  private async withCoordLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.coordLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => gate);
    this.coordLocks.set(key, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.coordLocks.get(key) === chained) {
        this.coordLocks.delete(key);
      }
    }
  }

  private mutate(fn: (draft: PersistedWatchState) => void): void {
    const next = structuredClone(this.state);
    fn(next);
    this.saveStateAtomic(next);
    this.state = next;
    this.onStateChange?.();
  }

  private loadStateFromDisk(): PersistedWatchState {
    let raw: string;
    try {
      raw = fs.readFileSync(this.stateFilePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        return createEmptyPersistedWatchState();
      }
      throw err;
    }
    const parsed = persistedWatchStateSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      throw new Error(
        `并行会话看护持久化状态校验失败（${this.stateFilePath}）：${parsed.error.message}`,
      );
    }
    return parsed.data;
  }

  private saveStateAtomic(data: PersistedWatchState): void {
    const dir = path.dirname(this.stateFilePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.stateFilePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      fs.renameSync(tmpPath, this.stateFilePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // 忽略清理异常
      }
      throw err;
    }
  }
}
