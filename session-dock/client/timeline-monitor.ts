import type { PluginRpcContract } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { ZodType, output as ZodOutput } from "zod";
import {
  evaluateSessionHud,
  toEpochMs,
  type HudTimelineEntry,
  type SessionHudEvaluation,
} from "../shared/hud-rules";
import {
  getHudStateRpc,
  refreshSummaryRpc,
  triggerSteerRpc,
  type AutoSteerInfo,
  type SessionHudRemoteState,
} from "../shared/rpc";
import type { SubagentSnapshotLike } from "../shared/subagents";

// 原因：锁定客户端时间线最大窗口与定时刷新频率；业务背景：控制评估复杂度 <= 5ms 且在阈值到达后 <= 6s 呈现在 UI；影响范围：SessionTimelineMonitor。
export const MAX_MONITOR_ENTRIES = 200;
export const DEFAULT_RULE_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_REMOTE_POLL_INTERVAL_MS = 10_000;

export interface MonitorTimelineEntryLike {
  readonly item: AgentTimelineItem;
  readonly turnId?: string | null;
  readonly timestamp?: string | number | null;
}

export interface MonitorTimelineRefetchResult {
  readonly entries: readonly MonitorTimelineEntryLike[];
  readonly epoch?: string;
  readonly agent?: {
    readonly status?: "initializing" | "idle" | "running" | "error" | "closed";
    readonly updatedAt?: string;
    readonly lastActivityAt?: string;
    readonly activeTurn?: { readonly turnId: string; readonly startedAt?: string | null } | null;
  } | null;
}

export type MonitorTimelineEventLike =
  | {
      readonly agentId: string;
      readonly timestamp: string | number;
      readonly epoch?: string;
      readonly event:
        | {
            readonly type: "timeline";
            readonly provider?: string;
            readonly item: AgentTimelineItem;
            readonly turnId?: string;
          }
        | {
            readonly type: "turn_started" | "turn_completed" | "turn_failed" | "turn_canceled";
            readonly provider?: string;
            readonly turnId?: string;
          }
        | {
            readonly type: string;
          };
    }
  | {
      readonly agentId: string;
      readonly event: {
        readonly type: "replacement";
        readonly epoch: string;
      };
    }
  | {
      readonly agentId: string;
      readonly subscriptionId?: string;
      readonly event: {
        readonly type: "subscription_restored";
      };
    }
  | {
      readonly agentId: string;
      readonly event: {
        readonly type: "error";
        readonly error: string;
      };
    };

export type MonitorTimelineSubscription =
  | (() => void)
  | {
      release(): unknown;
    };

export interface MonitorClientLike {
  readonly paseo: {
    readonly agents: {
      ref(agentId: string): {
        readonly timeline: {
          refetch(options?: {
            direction?: "tail" | "before" | "after";
            limit?: number;
            wholeTurns?: boolean;
          }): Promise<MonitorTimelineRefetchResult>;
          subscribe(handler: (event: MonitorTimelineEventLike) => void): MonitorTimelineSubscription;
        };
      };
    };
  };
  readonly rpc: PluginClientContext["rpc"];
}

export interface MonitoredAgentMeta {
  readonly status?: "initializing" | "idle" | "running" | "error" | "closed";
  readonly updatedAt?: string | number | null;
  readonly lastActivityAt?: string | number | null;
  readonly activeTurn?: { readonly turnId: string; readonly startedAt?: string | null } | null;
  readonly activeSubagents?: readonly Pick<SubagentSnapshotLike, "id" | "status" | "archivedAt" | "background">[];
}

export interface SessionMonitorSnapshot {
  readonly agentId: string | null;
  readonly activeTurnId: string | null;
  readonly evaluation: SessionHudEvaluation | null;
  readonly evaluationError: string | null;
  readonly remoteState: SessionHudRemoteState | null;
  readonly activeTurnAutoSteer: AutoSteerInfo | null;
  readonly steerPending: boolean;
  readonly steerError: string | null;
  readonly summaryRefreshPending: boolean;
  readonly summaryRefreshError: string | null;
  readonly lastTimelineCount: number;
  readonly epoch: string | null;
  readonly resyncing: boolean;
}

export interface SessionTimelineMonitorOptions {
  readonly client: MonitorClientLike;
  readonly now?: () => number;
  readonly pollIntervalMs?: number;
  readonly remotePollIntervalMs?: number;
  readonly logger?: Pick<Console, "warn" | "error">;
}

interface StoredTimelineEntry {
  readonly item: AgentTimelineItem;
  readonly turnId: string | null;
  readonly timestamp: number | null;
  readonly callKey: string | null;
}

interface BufferedTimelineEvent {
  readonly entry: StoredTimelineEntry;
  readonly epoch: string | null;
}

function makeCallKey(turnId: string | null, item: AgentTimelineItem): string | null {
  if (item.type !== "tool_call" || typeof item.callId !== "string" || !item.callId) {
    return null;
  }
  return `${turnId ?? "__unknown__"}:${item.callId}`;
}

function isTerminalToolStatus(status: unknown): boolean {
  return status === "completed" || status === "failed" || status === "canceled";
}

function normalizeEntry(raw: MonitorTimelineEntryLike): StoredTimelineEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw.item;
  if (!item || typeof item !== "object") return null;
  const turnId = typeof raw.turnId === "string" && raw.turnId.trim() ? raw.turnId.trim() : null;
  const timestamp = toEpochMs(raw.timestamp);
  return {
    item,
    turnId,
    timestamp,
    callKey: makeCallKey(turnId, item),
  };
}

// 原因：按 (turnId, callId) 原地去重合并，并强制终态严格高于 running；业务背景：闭合 P1-01/P1-04 滞后流事件倒退与重复计步；影响范围：mergeTimelineEntry。
function mergeTimelineEntry(entries: StoredTimelineEntry[], next: StoredTimelineEntry): void {
  if (!next.callKey) {
    entries.push(next);
    return;
  }
  const existingIdx = entries.findIndex((item) => item.callKey === next.callKey);
  if (existingIdx === -1) {
    entries.push(next);
    return;
  }
  const existing = entries[existingIdx]!;
  const existingTerminal =
    existing.item.type === "tool_call" && isTerminalToolStatus(existing.item.status);
  const nextRunning = next.item.type === "tool_call" && next.item.status === "running";
  if (existingTerminal && nextRunning) {
    return;
  }
  entries[existingIdx] = {
    item: next.item,
    turnId: next.turnId ?? existing.turnId,
    timestamp: next.timestamp ?? existing.timestamp,
    callKey: next.callKey,
  };
}

function releaseTimelineSub(sub: MonitorTimelineSubscription | null): void {
  if (!sub) return;
  try {
    if (typeof sub === "function") {
      sub();
    } else if (typeof sub.release === "function") {
      void Promise.resolve(sub.release()).catch(() => {});
    }
  } catch {
    // 原因：退订失败不应阻塞会话切换；业务背景：保证快速切会话立即释放旧资源；影响范围：releaseTimelineSub。
  }
}

/**
 * 客户端单活主会话时间线与远端 HUD 状态监控器：
 * - 维护 `sessionGeneration` 与 `subscriptionGeneration` 双代次防错写，彻底丢弃旧会话/旧代次迟到回包；
 * - 严格区分 `replacement`（清旧代次/缓冲并仅叠加新 epoch）与 `subscription_restored`（先缓冲再覆盖基线叠加）；
 * - 统一以 `toEpochMs` 规范化时间戳，按 `(turnId, callId)` 原地合并且强制终态不可倒退回 `running`；
 * - 5s 规则定时器驱动 `evaluateSessionHud`，手动 Steer 唯一走 `session-dock.trigger-steer` RPC。
 */
export class SessionTimelineMonitor {
  private readonly client: MonitorClientLike;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly remotePollIntervalMs: number;
  private readonly logger: Pick<Console, "warn" | "error">;
  private readonly listeners = new Set<() => void>();

  private disposed = false;
  private activeAgentId: string | null = null;
  private agentMeta: MonitoredAgentMeta = {};
  // 原因：合并 agentMeta.activeTurn 与流事件回合状态为单一权威状态机；业务背景：防止初始 null 压流及迟到尾窗快照覆写新回合；影响范围：SessionTimelineMonitor 回合追踪。
  private authoritativeTurnId: string | null = null;
  private turnVersion = 0;
  private streamTurnActive = false;
  // 原因：记录流式 turn_started 的观测时间戳；业务背景：用于判定后续元数据快照是否携带明确更新的 startedAt；影响范围：setActiveAgent。
  private streamTurnObservedAtMs: number | null = null;
  private endedTurnIds = new Set<string>();

  private sessionGeneration = 0;
  private subscriptionGeneration = 0;
  private currentEpoch: string | null = null;
  private resyncing = false;

  private entries: StoredTimelineEntry[] = [];
  private firstSeenAt = new Map<string, number>();
  private bufferedEvents: BufferedTimelineEvent[] = [];

  private evaluation: SessionHudEvaluation | null = null;
  private evaluationError: string | null = null;
  private remoteState: SessionHudRemoteState | null = null;
  private steerPending = false;
  private steerError: string | null = null;
  private summaryRefreshPending = false;
  private summaryRefreshError: string | null = null;

  private activeSubscription: MonitorTimelineSubscription | null = null;
  private ruleTimer: ReturnType<typeof setInterval> | null = null;
  private remoteTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: SessionTimelineMonitorOptions) {
    this.client = options.client;
    this.now = options.now ?? (() => Date.now());
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_RULE_POLL_INTERVAL_MS;
    this.remotePollIntervalMs = options.remotePollIntervalMs ?? DEFAULT_REMOTE_POLL_INTERVAL_MS;
    this.logger = options.logger ?? console;
  }

  /** 订阅监控快照变更（供 React 组件或测试驱动重渲染）。 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  // 原因：统一从权威回合字段解析 activeTurnId，非运行态显式收口为 null；业务背景：消除双字段优先级冲突；影响范围：getSnapshot 与 reevaluate。
  private resolveActiveTurnId(): string | null {
    if (this.agentMeta.status && this.agentMeta.status !== "running" && this.agentMeta.status !== "initializing") {
      return null;
    }
    return this.authoritativeTurnId;
  }

  /** 返回当前监测主会话的权威活跃回合 ID（非运行态返回 null）。 */
  getActiveTurnId(): string | null {
    return this.resolveActiveTurnId();
  }

  /** 返回供只读调试与单测核对的规范化时间线条目快照。 */
  getEntries(): readonly HudTimelineEntry[] {
    return this.entries.map((entry) => ({
      item: entry.item,
      turnId: entry.turnId,
      timestamp: entry.timestamp,
    }));
  }

  /** 返回当前主会话融合后的 HUD 快照，含旧回合 `autoSteer` 徽标隔离。 */
  getSnapshot(): SessionMonitorSnapshot {
    const activeTurnId = this.resolveActiveTurnId();
    const rawAutoSteer = this.remoteState?.autoSteer ?? null;
    // 原因：仅当远端 autoSteer.turnId 严格匹配当前活跃回合且 count > 0 时暴露给展示层；业务背景：防止旧回合 1/2 徽标串入新回合；影响范围：activeTurnAutoSteer。
    const activeTurnAutoSteer =
      rawAutoSteer &&
      activeTurnId &&
      rawAutoSteer.turnId === activeTurnId &&
      rawAutoSteer.count > 0
        ? rawAutoSteer
        : null;

    return {
      agentId: this.activeAgentId,
      activeTurnId,
      evaluation: this.evaluation,
      evaluationError: this.evaluationError,
      remoteState: this.remoteState,
      activeTurnAutoSteer,
      steerPending: this.steerPending,
      steerError: this.steerError,
      summaryRefreshPending: this.summaryRefreshPending,
      summaryRefreshError: this.summaryRefreshError,
      lastTimelineCount: this.entries.length,
      epoch: this.currentEpoch,
      resyncing: this.resyncing,
    };
  }

  /** 切换或更新当前监测的主会话；切走时立即递增代次并清理旧会话订阅与定时器。 */
  setActiveAgent(agentId: string | null, meta: MonitoredAgentMeta = {}): void {
    if (this.disposed) return;
    const normalizedId = agentId?.trim() || null;

    if (normalizedId === this.activeAgentId) {
      const nextTurnId = meta.activeTurn?.turnId?.trim() || null;
      const snapStartedAtMs = toEpochMs(meta.activeTurn?.startedAt);
      // 原因：流已确立活跃回合且仍在运行态时，仅当元数据快照携带明确晚于流观测时间的 startedAt 才允许切换；业务背景：闭合 P1-03 迟到未结束旧回合 A 快照覆盖流式回合 B；影响范围：setActiveAgent。
      const canOverrideStreamTurn =
        !this.streamTurnActive ||
        (snapStartedAtMs !== null &&
          this.streamTurnObservedAtMs !== null &&
          snapStartedAtMs > this.streamTurnObservedAtMs);
      // 原因：若实时流已确立权威运行回合，禁止来自旧快照的 activeTurn/status 覆写；业务背景：避免子 Agent upsert、初始空快照或迟到旧回合快照压掉流式新回合；影响范围：updateAgentMeta。
      if (
        nextTurnId &&
        !this.endedTurnIds.has(nextTurnId) &&
        nextTurnId !== this.authoritativeTurnId &&
        canOverrideStreamTurn
      ) {
        if (this.authoritativeTurnId) {
          this.endedTurnIds.add(this.authoritativeTurnId);
        }
        this.authoritativeTurnId = nextTurnId;
        this.turnVersion += 1;
        this.streamTurnActive = false;
        this.streamTurnObservedAtMs = null;
        this.agentMeta = { ...this.agentMeta, ...meta };
      } else if (meta.activeTurn === null && !this.streamTurnActive) {
        if (this.authoritativeTurnId) {
          this.endedTurnIds.add(this.authoritativeTurnId);
          this.authoritativeTurnId = null;
          this.turnVersion += 1;
        }
        this.agentMeta = { ...this.agentMeta, ...meta };
      } else {
        const { activeTurn: _ignoredTurn, status: _ignoredStatus, ...restMeta } = meta;
        this.agentMeta = {
          ...this.agentMeta,
          ...(this.streamTurnActive ? restMeta : meta),
        };
      }
      if (this.activeAgentId) {
        this.reevaluate();
        this.notify();
      }
      return;
    }

    // 原因：切换会话时同步递增 sessionGeneration/subscriptionGeneration 并立即清理旧订阅与状态；业务背景：防止旧会话迟到回包串写新会话；影响范围：双代次守卫。
    this.sessionGeneration += 1;
    this.subscriptionGeneration += 1;
    this.stopTimers();
    releaseTimelineSub(this.activeSubscription);
    this.activeSubscription = null;

    this.activeAgentId = normalizedId;
    this.agentMeta = meta;
    this.authoritativeTurnId = meta.activeTurn?.turnId?.trim() || null;
    this.turnVersion = 0;
    this.streamTurnActive = false;
    this.streamTurnObservedAtMs = null;
    this.endedTurnIds.clear();
    this.currentEpoch = null;
    this.resyncing = false;
    this.entries = [];
    this.firstSeenAt.clear();
    this.bufferedEvents = [];
    this.evaluation = null;
    this.evaluationError = null;
    this.remoteState = null;
    this.steerPending = false;
    this.steerError = null;
    this.summaryRefreshPending = false;
    this.summaryRefreshError = null;

    if (!normalizedId) {
      this.notify();
      return;
    }

    const sGen = this.sessionGeneration;
    const subGen = this.subscriptionGeneration;
    this.resyncing = true;
    this.bufferedEvents = [];
    this.startSubscription(normalizedId, sGen);
    this.startTimers(normalizedId, sGen);
    void this.runRefetch(normalizedId, sGen, subGen, { mode: "initial", expectedEpoch: null });
    void this.fetchRemoteState(normalizedId, sGen, subGen);
    this.reevaluate();
    this.notify();
  }

  /** 仅同步当前主会话最新元信息而不切会话（如状态、子 Agent 列表、updatedAt 变化）。 */
  updateAgentMeta(agentId: string, meta: MonitoredAgentMeta): void {
    if (this.disposed || agentId !== this.activeAgentId) return;
    this.setActiveAgent(agentId, meta);
  }

  private stopTimers(): void {
    if (this.ruleTimer) {
      clearInterval(this.ruleTimer);
      this.ruleTimer = null;
    }
    if (this.remoteTimer) {
      clearInterval(this.remoteTimer);
      this.remoteTimer = null;
    }
  }

  private startTimers(agentId: string, sGen: number): void {
    if (this.pollIntervalMs > 0) {
      this.ruleTimer = setInterval(() => {
        if (this.disposed || sGen !== this.sessionGeneration || agentId !== this.activeAgentId) {
          return;
        }
        this.reevaluate();
        this.notify();
      }, this.pollIntervalMs);
    }
    if (this.remotePollIntervalMs > 0) {
      this.remoteTimer = setInterval(() => {
        if (this.disposed || sGen !== this.sessionGeneration || agentId !== this.activeAgentId) {
          return;
        }
        void this.fetchRemoteState(agentId, sGen, this.subscriptionGeneration);
      }, this.remotePollIntervalMs);
    }
  }

  private startSubscription(agentId: string, sGen: number): void {
    try {
      const handle = this.client.paseo.agents.ref(agentId);
      this.activeSubscription = handle.timeline.subscribe((msg) => {
        this.handleStreamMessage(agentId, sGen, msg);
      });
    } catch (error) {
      this.logger.warn("[session-dock] 订阅时间线失败:", error instanceof Error ? error.message : String(error));
    }
  }

  private recordFirstSeenIfRunning(entry: StoredTimelineEntry): void {
    if (
      entry.item.type === "tool_call" &&
      entry.item.status === "running" &&
      entry.callKey &&
      !this.firstSeenAt.has(entry.callKey)
    ) {
      // 原因：仅对实时流中观测到的 running 工具写入数值毫秒 firstSeenAt；业务背景：避免历史 refetch 条目误报 ⏱ 慢工具；影响范围：firstSeenAt。
      this.firstSeenAt.set(entry.callKey, entry.timestamp ?? this.now());
    }
  }

  private handleStreamMessage(
    boundAgentId: string,
    sGen: number,
    msg: MonitorTimelineEventLike,
  ): void {
    if (this.disposed || sGen !== this.sessionGeneration || boundAgentId !== this.activeAgentId) {
      return;
    }
    if (msg.agentId && msg.agentId !== boundAgentId) {
      return;
    }

    const evt = msg.event as { type?: string; epoch?: string; turnId?: string; item?: AgentTimelineItem };
    if (!evt || typeof evt.type !== "string") return;

    // 原因：replacement 分支——收到新 epoch 立即递增 subscriptionGeneration 并重置摘要刷新挂起/错误态；业务背景：03 §3.1.1 及重连防卡死；影响范围：replacement 重连。
    if (evt.type === "replacement") {
      const newEpoch = typeof evt.epoch === "string" ? evt.epoch : null;
      this.subscriptionGeneration += 1;
      const subGen = this.subscriptionGeneration;
      this.currentEpoch = newEpoch;
      this.resyncing = true;
      this.summaryRefreshPending = false;
      this.summaryRefreshError = null;
      this.entries = [];
      this.firstSeenAt.clear();
      this.bufferedEvents = [];
      void this.runRefetch(boundAgentId, sGen, subGen, {
        mode: "replacement",
        expectedEpoch: newEpoch,
      });
      this.reevaluate();
      this.notify();
      return;
    }

    // 原因：subscription_restored 分支——递增 subscriptionGeneration、重置挂起摘要态并在补拉期间缓冲实时事件；业务背景：03 §3.1.1；影响范围：断线重连恢复。
    if (evt.type === "subscription_restored") {
      this.subscriptionGeneration += 1;
      const subGen = this.subscriptionGeneration;
      this.resyncing = true;
      this.summaryRefreshPending = false;
      this.summaryRefreshError = null;
      this.bufferedEvents = [];
      void this.runRefetch(boundAgentId, sGen, subGen, {
        mode: "subscription_restored",
        expectedEpoch: this.currentEpoch,
      });
      this.notify();
      return;
    }

    if (evt.type === "turn_started") {
      const nextTurnId = typeof evt.turnId === "string" && evt.turnId.trim() ? evt.turnId.trim() : null;
      if (nextTurnId) {
        // 原因：turn_started 将新回合设为权威态并把旧回合写入 endedTurnIds；业务背景：防止迟到尾窗或旧结束事件误清当前回合；影响范围：authoritativeTurnId。
        if (this.authoritativeTurnId && this.authoritativeTurnId !== nextTurnId) {
          this.endedTurnIds.add(this.authoritativeTurnId);
        }
        this.endedTurnIds.delete(nextTurnId);
        this.authoritativeTurnId = nextTurnId;
        this.streamTurnActive = true;
        this.streamTurnObservedAtMs = toEpochMs((msg as { timestamp?: unknown }).timestamp) ?? this.now();
        this.turnVersion += 1;
        this.agentMeta = {
          ...this.agentMeta,
          status: "running",
          activeTurn: {
            turnId: nextTurnId,
            startedAt:
              typeof (msg as { timestamp?: unknown }).timestamp === "string"
                ? (msg as { timestamp: string }).timestamp
                : null,
          },
        };
        this.reevaluate();
        this.notify();
      }
      return;
    }

    if (evt.type === "turn_completed" || evt.type === "turn_failed" || evt.type === "turn_canceled") {
      const evtTurnId = typeof evt.turnId === "string" && evt.turnId.trim() ? evt.turnId.trim() : null;
      if (evtTurnId) {
        this.endedTurnIds.add(evtTurnId);
      }
      // 原因：仅当结束事件匹配当前权威回合时才清空回合与切为非运行态；业务背景：防止 A->B 切换后 A 的迟到结束事件清空 B；影响范围：authoritativeTurnId。
      const matchesCurrent =
        (evtTurnId !== null && evtTurnId === this.authoritativeTurnId) ||
        (evtTurnId === null && this.authoritativeTurnId !== null);
      if (matchesCurrent) {
        if (this.authoritativeTurnId) {
          this.endedTurnIds.add(this.authoritativeTurnId);
        }
        this.authoritativeTurnId = null;
        this.streamTurnActive = false;
        this.streamTurnObservedAtMs = null;
        this.turnVersion += 1;
        this.agentMeta = {
          ...this.agentMeta,
          activeTurn: null,
          status: evt.type === "turn_failed" ? "error" : "idle",
        };
        this.reevaluate();
        this.notify();
      }
      void this.fetchRemoteState(boundAgentId, sGen, this.subscriptionGeneration);
      return;
    }

    if (evt.type !== "timeline") return;
    if (!evt.item || typeof evt.item !== "object") return;

    const streamMsg = msg as Extract<MonitorTimelineEventLike, { timestamp: string | number }>;
    const msgEpoch = typeof streamMsg.epoch === "string" ? streamMsg.epoch : null;
    // 原因：若本地已切入明确的新 epoch，则坚决丢弃任何旧 epoch 残留流事件；业务背景：TC-SD001-14 3a；影响范围：epoch 隔离。
    if (this.currentEpoch !== null && msgEpoch !== null && msgEpoch !== this.currentEpoch) {
      return;
    }

    const normalized = normalizeEntry({
      item: evt.item,
      turnId: evt.turnId ?? null,
      timestamp: streamMsg.timestamp,
    });
    if (!normalized) return;

    this.recordFirstSeenIfRunning(normalized);

    if (this.resyncing) {
      this.bufferedEvents.push({
        entry: normalized,
        epoch: msgEpoch ?? this.currentEpoch,
      });
      return;
    }

    mergeTimelineEntry(this.entries, normalized);
    if (this.entries.length > MAX_MONITOR_ENTRIES) {
      this.entries = this.entries.slice(-MAX_MONITOR_ENTRIES);
    }
    this.reevaluate();
    this.notify();
  }

  private async runRefetch(
    agentId: string,
    sGen: number,
    subGen: number,
    opts: { mode: "initial" | "replacement" | "subscription_restored"; expectedEpoch: string | null },
  ): Promise<void> {
    // 原因：发前捕获 turnVersion；业务背景：若 refetch 期间流式回合已推进，拒绝迟到快照的 activeTurn/status 覆写；影响范围：runRefetch。
    const capturedTurnVersion = this.turnVersion;
    try {
      const res = await this.client.paseo.agents.ref(agentId).timeline.refetch({
        direction: "tail",
        limit: 120,
        wholeTurns: true,
      });
      // 原因：双代次与 agentId 校验，丢弃已切走或被更新代次取代的迟到快照；业务背景：防跨会话串写；影响范围：runRefetch。
      if (
        this.disposed ||
        sGen !== this.sessionGeneration ||
        subGen !== this.subscriptionGeneration ||
        agentId !== this.activeAgentId
      ) {
        return;
      }

      const respEpoch = typeof res.epoch === "string" ? res.epoch : null;
      if (opts.mode === "replacement" && opts.expectedEpoch && respEpoch && respEpoch !== opts.expectedEpoch) {
        return;
      }
      if (respEpoch) {
        this.currentEpoch = respEpoch;
      }

      if (res.agent) {
        const snapTurnId = res.agent.activeTurn?.turnId?.trim() || null;
        // 原因：仅在 turnVersion 未变化且快照 turnId 不属于已结束集合时才采纳快照 activeTurn/status；业务背景：防迟到尾窗覆写新回合 B 及初始 null 压流；影响范围：authoritativeTurnId。
        const canAdoptTurnState =
          this.turnVersion === capturedTurnVersion &&
          !(snapTurnId && this.endedTurnIds.has(snapTurnId));
        this.agentMeta = {
          ...this.agentMeta,
          ...(res.agent.updatedAt !== undefined ? { updatedAt: res.agent.updatedAt } : {}),
          ...(res.agent.lastActivityAt !== undefined ? { lastActivityAt: res.agent.lastActivityAt } : {}),
          ...(canAdoptTurnState && res.agent.status !== undefined ? { status: res.agent.status } : {}),
          ...(canAdoptTurnState && res.agent.activeTurn !== undefined
            ? { activeTurn: res.agent.activeTurn }
            : {}),
        };
        if (canAdoptTurnState && res.agent.activeTurn !== undefined) {
          this.authoritativeTurnId = snapTurnId;
          this.streamTurnActive = false;
          this.streamTurnObservedAtMs = null;
        }
      }

      // 原因：以 refetch 快照作为基线，再按终态单调性叠加缓冲期内实时事件，最后裁剪至最新 200 条；业务背景：03 §3.1.1；影响范围：快照+缓冲合并。
      const nextEntries: StoredTimelineEntry[] = [];
      for (const rawEntry of res.entries ?? []) {
        const normalized = normalizeEntry(rawEntry);
        if (!normalized) continue;
        mergeTimelineEntry(nextEntries, normalized);
      }

      for (const buffered of this.bufferedEvents) {
        if (this.currentEpoch !== null && buffered.epoch !== null && buffered.epoch !== this.currentEpoch) {
          continue;
        }
        mergeTimelineEntry(nextEntries, buffered.entry);
      }

      this.entries = nextEntries.slice(-MAX_MONITOR_ENTRIES);
      this.bufferedEvents = [];
      this.resyncing = false;
      this.reevaluate();
      this.notify();
    } catch (error) {
      if (this.disposed || sGen !== this.sessionGeneration || agentId !== this.activeAgentId) {
        return;
      }
      if (subGen === this.subscriptionGeneration) {
        this.resyncing = false;
      }
      this.logger.warn("[session-dock] 拉取时间线快照失败:", error instanceof Error ? error.message : String(error));
    }
  }

  private async fetchRemoteState(agentId: string, sGen: number, subGen: number): Promise<void> {
    try {
      const res = await this.client.rpc(getHudStateRpc, { agentId });
      // 原因：校验 sGen、subGen、activeAgentId 及返回负载内的 agentId 一致性；业务背景：防止重连或切换后旧代次远端状态覆写当前视图；影响范围：fetchRemoteState。
      if (
        this.disposed ||
        sGen !== this.sessionGeneration ||
        subGen !== this.subscriptionGeneration ||
        agentId !== this.activeAgentId
      ) {
        return;
      }
      if (res.ok && res.state && res.state.agentId === agentId) {
        this.remoteState = res.state;
        this.notify();
      }
    } catch {
      // 原因：后台状态轮询超时或暂不可用时静默保留上次状态；业务背景：03 §4.2；影响范围：fetchRemoteState。
    }
  }

  private reevaluate(): void {
    try {
      const items: HudTimelineEntry[] = this.entries.map((entry) => ({
        item: entry.item,
        turnId: entry.turnId,
        timestamp: entry.timestamp,
      }));
      this.evaluation = evaluateSessionHud({
        items,
        firstSeenAt: this.firstSeenAt,
        activeSubagents: this.agentMeta.activeSubagents,
        agentStatus: this.agentMeta.status,
        updatedAt: this.agentMeta.updatedAt ?? null,
        lastActivityAt: this.agentMeta.lastActivityAt ?? null,
        activeTurnId: this.resolveActiveTurnId(),
        nowMs: this.now(),
      });
      this.evaluationError = null;
    } catch {
      // 原因：规则评估异常必须隔离降级，绝不对外泄漏堆栈或阻断列表渲染；业务背景：TC-SD001-15；影响范围：reevaluate。
      this.evaluation = null;
      this.evaluationError = "状态监控暂不可用";
      this.logger.warn("[session-dock] HUD 规则评估降级");
    }
  }

  /** 手动 Steer 唯一入口：仅通过 `session-dock.trigger-steer` RPC 触发，严禁前端直调 `send`。 */
  async triggerSteer(
    agentId: string,
    expectedTurnId: string,
    issueKey?: string,
  ): Promise<ZodOutput<typeof triggerSteerRpc.output> | null> {
    if (this.disposed || agentId !== this.activeAgentId) return null;
    const sGen = this.sessionGeneration;
    this.steerPending = true;
    this.steerError = null;
    this.notify();

    try {
      const res = await this.client.rpc(triggerSteerRpc, {
        agentId,
        expectedTurnId,
        ...(issueKey ? { issueKey } : {}),
      });
      if (this.disposed || sGen !== this.sessionGeneration || agentId !== this.activeAgentId) {
        return null;
      }
      this.steerPending = false;
      if (res.autoSteer && this.remoteState) {
        this.remoteState = {
          ...this.remoteState,
          autoSteer: res.autoSteer,
        };
      }
      this.steerError = res.ok ? null : res.message;
      this.notify();
      return res;
    } catch (error) {
      if (this.disposed || sGen !== this.sessionGeneration || agentId !== this.activeAgentId) {
        return null;
      }
      this.steerPending = false;
      this.steerError = error instanceof Error ? error.message : String(error);
      this.notify();
      return null;
    }
  }

  /** 手动刷新摘要入口：走 `session-dock.refresh-summary` RPC，并带双代次防迟到回包覆盖守卫。 */
  async refreshSummary(
    agentId: string,
  ): Promise<ZodOutput<typeof refreshSummaryRpc.output> | null> {
    if (this.disposed || agentId !== this.activeAgentId) return null;
    const sGen = this.sessionGeneration;
    // 原因：同时捕获 subscriptionGeneration；业务背景：replacement/subscription_restored 后必须丢弃旧代次 RPC 回包；影响范围：refreshSummary。
    const subGen = this.subscriptionGeneration;
    this.summaryRefreshPending = true;
    this.summaryRefreshError = null;
    this.notify();

    try {
      const res = await this.client.rpc(refreshSummaryRpc, { agentId });
      if (
        this.disposed ||
        sGen !== this.sessionGeneration ||
        subGen !== this.subscriptionGeneration ||
        agentId !== this.activeAgentId
      ) {
        return null;
      }
      this.summaryRefreshPending = false;
      if (res.state && res.state.agentId === agentId) {
        this.remoteState = res.state;
      }
      this.summaryRefreshError = res.ok ? null : res.message;
      this.notify();
      return res;
    } catch (error) {
      if (
        this.disposed ||
        sGen !== this.sessionGeneration ||
        subGen !== this.subscriptionGeneration ||
        agentId !== this.activeAgentId
      ) {
        return null;
      }
      this.summaryRefreshPending = false;
      this.summaryRefreshError = error instanceof Error ? error.message : String(error);
      this.notify();
      return null;
    }
  }

  /** 彻底销毁监控器并清理当前订阅、定时器与监听回调。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sessionGeneration += 1;
    this.subscriptionGeneration += 1;
    this.stopTimers();
    releaseTimelineSub(this.activeSubscription);
    this.activeSubscription = null;
    this.activeAgentId = null;
    this.entries = [];
    this.firstSeenAt.clear();
    this.bufferedEvents = [];
    this.listeners.clear();
  }
}
