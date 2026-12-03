import type { PluginRpcContract } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { ZodType, output as ZodOutput } from "zod";
import {
  buildActiveTurnEvaluationEntries,
  evaluateSessionHud,
  toEpochMs,
  type HudTimelineEntry,
  type SessionHudEvaluation,
} from "../shared/hud-rules";
import {
  getHudStateRpc,
  getSteerRequestStatusRpc, // 改动原因：引入只读账本回查 RPC 核销未知 Steer 状态（MOB001-T07）；业务背景：DEC-MOB001-session-dock-04；影响范围：SessionTimelineMonitor。
  LEDGER_EPOCH_RE, // 改动原因：校验服务端账本代次正则；业务背景：生成结构化 requestId；影响范围：triggerSteer。
  refreshSummaryRpc,
  triggerSteerRpc,
  type AutoSteerInfo,
  type SessionHudRemoteState,
  type SubagentSummaryState,
} from "../shared/rpc";
import {
  applySteerStatusQueryResult, // 改动原因：接入 Steer 4 态模块锁与跨重挂/切会话核对（MOB001-T07）；业务背景：TC-MOB001-SD-09；影响范围：SessionTimelineMonitor。
  applyTriggerSteerResult,
  beginSteerLock,
  buildStructuredSteerRequestId,
  getSteerLock,
  isSteerTargetLocked,
  markSteerUnknown,
  reconcileSteerLocksFromHud,
  type SteerLockContext,
  type SteerLockEntry,
} from "./steer-lock-store";
import type { SubagentSnapshotLike } from "../shared/subagents";

// 原因：锁定客户端时间线最大窗口与定时刷新频率；业务背景：控制评估复杂度 <= 5ms 且在阈值到达后 <= 6s 呈现在 UI；影响范围：SessionTimelineMonitor。
export const MAX_MONITOR_ENTRIES = 200;
export const MAX_ENDED_TURN_IDS = 32;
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

// 原因：扩展子 Agent 元信息可选字段以支持直接从列表快照获取停滞时间与活跃回合；业务背景：阶段 B 子 Agent 监工需独立评估 stuck 与活跃回合；影响范围：MonitoredAgentMeta 与 subMonitors。
export interface MonitoredSubagentMeta
  extends Pick<SubagentSnapshotLike, "id" | "status" | "archivedAt" | "background"> {
  readonly updatedAt?: string | number | null;
  readonly lastActivityAt?: string | number | null;
  readonly activeTurn?: { readonly turnId: string; readonly startedAt?: string | null } | null;
  readonly attentionReason?: "finished" | "error" | "permission" | null;
  readonly pendingPermissions?: readonly unknown[] | null;
}

export interface MonitoredAgentMeta {
  readonly status?: "initializing" | "idle" | "running" | "error" | "closed";
  readonly updatedAt?: string | number | null;
  readonly lastActivityAt?: string | number | null;
  readonly activeTurn?: { readonly turnId: string; readonly startedAt?: string | null } | null;
  readonly activeSubagents?: readonly MonitoredSubagentMeta[];
  readonly attentionReason?: "finished" | "error" | "permission" | null;
  readonly pendingPermissions?: readonly unknown[] | null;
}

// 原因：定义单个直属子 Agent 的时间线监控快照结构，供展示层读取告警与行内 Steer 状态；业务背景：主会话统一聚合展示子任务异常；影响范围：SessionMonitorSnapshot、web.ts 与 index.client.tsx。
export interface SubagentMonitorSnapshot {
  readonly agentId: string;
  readonly activeTurnId: string | null;
  readonly evaluation: SessionHudEvaluation | null;
  readonly evaluationError: string | null;
  readonly steerPending: boolean;
  readonly steerError: string | null;
  readonly summaryRefreshPending: boolean;
  readonly summaryRefreshError: string | null;
  readonly lastTimelineCount: number;
  readonly epoch: string | null;
  readonly resyncing: boolean;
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
  // 原因：按子 Agent agentId 暴露独立规则评估与手动 Steer 状态快照；业务背景：主会话卡片展示各子任务告警与操作按钮；影响范围：SessionTimelineMonitor、web.ts 与 index.client.tsx。
  readonly subagentEvaluations: Readonly<Record<string, SubagentMonitorSnapshot>>;
}

export interface SessionTimelineMonitorOptions {
  readonly client: MonitorClientLike;
  readonly hostId?: string; // 改动原因：支持绑定真实 Host ID 用于多 Host Steer 模块锁隔离与 RPC 绑定（MOB001-T07）；业务背景：DEC-MOB001-session-dock-04；影响范围：SessionTimelineMonitor。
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

// 原因：抽取主会话与子 Agent 共用的单条时间线监控槽状态；业务背景：消除双份流处理/补拉/规则评估逻辑并隔离代次；影响范围：SessionTimelineMonitor。
interface TimelineSlotState {
  readonly agentId: string;
  readonly isMain: boolean;
  meta: MonitoredAgentMeta;
  authoritativeTurnId: string | null;
  turnVersion: number;
  streamTurnActive: boolean;
  streamTurnObservedAtMs: number | null;
  readonly endedTurnIds: Set<string>;
  // 原因：拆分订阅实例代次（subEpochGen）、补拉代次（refetchGen）与手动 Steer 请求代次（steerRequestGen）；业务背景：replacement/restored 仅递增 refetchGen 而不断开当前流，释放/重建递增 subEpochGen，triggerSteer 递增 steerRequestGen 拦截停/重启后迟到回包；影响范围：三代次守卫。
  subEpochGen: number;
  refetchGen: number;
  steerRequestGen: number;
  currentEpoch: string | null;
  resyncing: boolean;
  entries: StoredTimelineEntry[];
  readonly firstSeenAt: Map<string, number>;
  bufferedEvents: BufferedTimelineEvent[];
  evaluation: SessionHudEvaluation | null;
  evaluationError: string | null;
  steerPending: boolean;
  steerError: string | null;
  summaryRefreshPending: boolean;
  summaryRefreshError: string | null;
  activeSubscription: MonitorTimelineSubscription | null;
  subscribed: boolean;
}

// 原因：使用有界 FIFO Set 登记已结束/已切换回合 ID，上限 32 条防内存无限增长同时拦截陈旧快照；业务背景：CR P1-1 残留收口；影响范围：endedTurnIds。
function recordEndedTurnId(endedTurnIds: Set<string>, turnId: string | null | undefined): void {
  const normalized = typeof turnId === "string" ? turnId.trim() : "";
  if (!normalized) return;
  if (endedTurnIds.has(normalized)) {
    endedTurnIds.delete(normalized);
  }
  endedTurnIds.add(normalized);
  while (endedTurnIds.size > MAX_ENDED_TURN_IDS) {
    const oldest = endedTurnIds.values().next().value;
    if (oldest === undefined) break;
    endedTurnIds.delete(oldest);
  }
}

// 原因：统一判定子 Agent 是否需要建立/保持实时流监控；业务背景：仅 running/initializing 且非后台未归档直属子 Agent 订阅；影响范围：syncSubagentMonitors。
function isEligibleSubagentForMonitor(
  sub: Pick<MonitoredSubagentMeta, "status" | "archivedAt" | "background">,
): boolean {
  return !sub.archivedAt && !sub.background && (sub.status === "running" || sub.status === "initializing");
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
  private hostId: string; // 改动原因：保存当前监控器关联的 Host ID（MOB001-T07）；业务背景：多 Host 锁隔离与结构化 requestId 绑定；影响范围：SessionTimelineMonitor。
  private hostConnected = true; // 改动原因：跟踪当前 Host 连通态，失联期间禁用写操作（MOB001-T07）；业务背景：TC-MOB001-SD-07/SD-09；影响范围：triggerSteer 与写操作门禁。
  private activeAgentId: string | null = null;
  private sessionGeneration = 0;

  // 原因：将主会话与各直属子 Agent 分别收拢为统一 TimelineSlotState；业务背景：消除重复的流/补拉/评估代码并支持多子槽隔离；影响范围：SessionTimelineMonitor。
  private mainSlot: TimelineSlotState | null = null;
  private readonly subMonitors = new Map<string, TimelineSlotState>();
  private remoteState: SessionHudRemoteState | null = null;
  // 原因：独立维护当前主会话所在 Host 的账本能力与代次，避免 refreshSummary 摘要响应覆写 remoteState 导致误降级 legacy（CR P1-1）；业务背景：保证写前必知能力与结构化 requestId；影响范围：fetchRemoteState、refreshSummary、triggerSteer。
  private ledgerCapability: "unknown" | "legacy" | "supported" = "unknown";
  private ledgerEpoch: string | null = null;

  private ruleTimer: ReturnType<typeof setInterval> | null = null;
  private remoteTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: SessionTimelineMonitorOptions) {
    this.client = options.client;
    this.hostId = options.hostId?.trim() || "local"; // 改动原因：初始化 hostId 缺省回退 "local"（MOB001-T07）；业务背景：兼容未显式传入 hostId 的旧调用；影响范围：SessionTimelineMonitor。
    this.now = options.now ?? (() => Date.now());
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_RULE_POLL_INTERVAL_MS;
    this.remotePollIntervalMs = options.remotePollIntervalMs ?? DEFAULT_REMOTE_POLL_INTERVAL_MS;
    this.logger = options.logger ?? console;
  }

  /** 更新当前监控器关联的 Host ID。 */
  setHostId(hostId: string): void {
    const clean = hostId.trim() || "local";
    if (this.hostId !== clean) {
      this.hostId = clean;
      this.ledgerCapability = "unknown";
      this.ledgerEpoch = null;
      this.notify();
    }
  }

  /** 更新当前 Host 连通状态；失联时禁用全部写操作，仅保留只读展示与刷新重连。 */
  setHostConnected(connected: boolean): void {
    if (this.hostConnected !== connected) {
      this.hostConnected = connected;
      this.notify();
    }
  }

  /** 返回当前 Host 是否处于连通可写状态。 */
  isHostConnected(): boolean {
    return this.hostConnected;
  }

  /** 读取指定目标在当前 Host 下的 Steer 4 态模块锁记录。 */
  getSteerLockState(agentId: string): SteerLockEntry | null {
    return getSteerLock(this.hostId, agentId);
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

  // 原因：构造单条时间线监控槽初始态（主槽与子槽共用）；业务背景：统一回合状态、缓冲与规则结果初始化；影响范围：setActiveAgent 与 syncSubagentMonitors。
  private createSlot(agentId: string, isMain: boolean, meta: MonitoredAgentMeta): TimelineSlotState {
    return {
      agentId,
      isMain,
      meta,
      authoritativeTurnId: meta.activeTurn?.turnId?.trim() || null,
      turnVersion: 0,
      streamTurnActive: false,
      streamTurnObservedAtMs: null,
      endedTurnIds: new Set<string>(),
      subEpochGen: 0,
      refetchGen: 0,
      steerRequestGen: 0,
      currentEpoch: null,
      resyncing: false,
      entries: [],
      firstSeenAt: new Map<string, number>(),
      bufferedEvents: [],
      evaluation: null,
      evaluationError: null,
      steerPending: false,
      steerError: null,
      summaryRefreshPending: false,
      summaryRefreshError: null,
      activeSubscription: null,
      subscribed: false,
    };
  }

  // 原因：统一从权威回合字段解析 activeTurnId，非运行态显式收口为 null；业务背景：消除双字段优先级冲突；影响范围：getSnapshot 与 reevaluateSlot。
  private resolveSlotActiveTurnId(slot: TimelineSlotState): string | null {
    if (slot.meta.status && slot.meta.status !== "running" && slot.meta.status !== "initializing") {
      return null;
    }
    return slot.authoritativeTurnId;
  }

  /** 返回当前监测主会话的权威活跃回合 ID（非运行态返回 null）。 */
  getActiveTurnId(): string | null {
    return this.mainSlot ? this.resolveSlotActiveTurnId(this.mainSlot) : null;
  }

  /** 返回供只读调试与单测核对的规范化时间线条目快照。 */
  getEntries(): readonly HudTimelineEntry[] {
    if (!this.mainSlot) return [];
    return this.mainSlot.entries.map((entry) => ({
      item: entry.item,
      turnId: entry.turnId,
      timestamp: entry.timestamp,
    }));
  }

  /** 返回当前主会话融合后的 HUD 快照，含旧回合 `autoSteer` 徽标隔离及直属子 Agent 评估快照。 */
  getSnapshot(): SessionMonitorSnapshot {
    const main = this.mainSlot;
    const activeTurnId = main ? this.resolveSlotActiveTurnId(main) : null;
    const rawAutoSteer = this.remoteState?.autoSteer ?? null;
    // 原因：仅当远端 autoSteer.turnId 严格匹配当前活跃回合且 count > 0 时暴露给展示层；业务背景：防止旧回合 1/2 徽标串入新回合；影响范围：activeTurnAutoSteer。
    const activeTurnAutoSteer =
      rawAutoSteer &&
      activeTurnId &&
      rawAutoSteer.turnId === activeTurnId &&
      rawAutoSteer.count > 0
        ? rawAutoSteer
        : null;

    // 原因：从 subMonitors 构建不可变快照字典供 UI 层只读消费；业务背景：主卡片统一展示子 Agent 告警与行内 Steer 状态；影响范围：SessionMonitorSnapshot.subagentEvaluations。
    const subagentEvaluations: Record<string, SubagentMonitorSnapshot> = {};
    for (const [subId, slot] of this.subMonitors.entries()) {
      subagentEvaluations[subId] = {
        agentId: slot.agentId,
        activeTurnId: this.resolveSlotActiveTurnId(slot),
        evaluation: slot.evaluation,
        evaluationError: slot.evaluationError,
        steerPending: slot.steerPending,
        steerError: slot.steerError,
        summaryRefreshPending: slot.summaryRefreshPending,
        summaryRefreshError: slot.summaryRefreshError,
        lastTimelineCount: slot.entries.length,
        epoch: slot.currentEpoch,
        resyncing: slot.resyncing,
      };
    }

    return {
      agentId: this.activeAgentId,
      activeTurnId,
      evaluation: main?.evaluation ?? null,
      evaluationError: main?.evaluationError ?? null,
      remoteState: this.remoteState,
      activeTurnAutoSteer,
      steerPending: main?.steerPending ?? false,
      steerError: main?.steerError ?? null,
      summaryRefreshPending: main?.summaryRefreshPending ?? false,
      summaryRefreshError: main?.summaryRefreshError ?? null,
      lastTimelineCount: main?.entries.length ?? 0,
      epoch: main?.currentEpoch ?? null,
      resyncing: main?.resyncing ?? false,
      subagentEvaluations,
    };
  }

  // 原因：统一将最新元信息合并至指定监控槽，保护流式确立的权威回合不被迟到快照覆写；业务背景：主槽与子槽共用元信息同步；影响范围：setActiveAgent 与 syncSubagentMonitors。
  private applyMetaToSlot(slot: TimelineSlotState, meta: MonitoredAgentMeta): void {
    const prevActiveSubagents = slot.meta.activeSubagents;
    const nextTurnId = meta.activeTurn?.turnId?.trim() || null;
    const snapStartedAtMs = toEpochMs(meta.activeTurn?.startedAt);
    // 原因：流已确立活跃回合且仍在运行态时，仅当元数据快照携带明确晚于流观测时间的 startedAt 才允许切换；业务背景：闭合 P1-03 迟到未结束旧回合 A 快照覆盖流式回合 B；影响范围：applyMetaToSlot。
    const canOverrideStreamTurn =
      !slot.streamTurnActive ||
      (snapStartedAtMs !== null &&
        slot.streamTurnObservedAtMs !== null &&
        snapStartedAtMs > slot.streamTurnObservedAtMs);
    // 原因：若实时流已确立权威运行回合，禁止来自旧快照的 activeTurn/status 覆写；业务背景：避免子 Agent upsert、初始空快照或迟到旧回合快照压掉流式新回合；影响范围：applyMetaToSlot。
    const isStaleEndedTurn = Boolean(nextTurnId && slot.endedTurnIds.has(nextTurnId));
    if (
      nextTurnId &&
      !isStaleEndedTurn &&
      nextTurnId !== slot.authoritativeTurnId &&
      canOverrideStreamTurn
    ) {
      if (slot.authoritativeTurnId) {
        recordEndedTurnId(slot.endedTurnIds, slot.authoritativeTurnId);
      }
      slot.authoritativeTurnId = nextTurnId;
      slot.turnVersion += 1;
      slot.streamTurnActive = false;
      slot.streamTurnObservedAtMs = null;
      slot.meta = { ...slot.meta, ...meta };
    } else if (meta.activeTurn === null && !slot.streamTurnActive) {
      if (slot.authoritativeTurnId) {
        recordEndedTurnId(slot.endedTurnIds, slot.authoritativeTurnId);
        slot.authoritativeTurnId = null;
        slot.turnVersion += 1;
      }
      slot.meta = { ...slot.meta, ...meta };
    } else {
      const { activeTurn: _ignoredTurn, status: _ignoredStatus, ...restMeta } = meta;
      if (slot.streamTurnActive) {
        slot.meta = { ...slot.meta, ...restMeta };
      } else if (isStaleEndedTurn) {
        // 原因：当元信息快照携带已结束回合 ID 时，禁止将状态回写为 running/initializing 或恢复陈旧 activeTurn；业务背景：CR P1-1 残留收口；影响范围：applyMetaToSlot。
        const isRunningStatus = meta.status === "running" || meta.status === "initializing";
        slot.meta = {
          ...slot.meta,
          ...restMeta,
          ...(meta.status !== undefined && !isRunningStatus ? { status: meta.status } : {}),
        };
      } else {
        slot.meta = { ...slot.meta, ...meta };
      }
    }

    if (meta.activeSubagents === undefined && prevActiveSubagents !== undefined) {
      slot.meta = { ...slot.meta, activeSubagents: prevActiveSubagents };
    }
  }

  /** 切换或更新当前监测的主会话；切走时立即递增代次并清理主与全部子 Agent 订阅与定时器。 */
  setActiveAgent(agentId: string | null, meta: MonitoredAgentMeta = {}): void {
    if (this.disposed) return;
    const normalizedId = agentId?.trim() || null;

    if (normalizedId === this.activeAgentId) {
      if (this.activeAgentId && this.mainSlot) {
        this.applyMetaToSlot(this.mainSlot, meta);
        if (meta.activeSubagents !== undefined) {
          this.syncSubagentMonitors(this.sessionGeneration, meta.activeSubagents);
        }
        this.reevaluateSlot(this.mainSlot);
        this.notify();
      }
      return;
    }

    // 原因：切换主会话时递增 sessionGeneration 并立即释放主槽与全部子槽订阅、定时器；业务背景：禁止旧会话主/子迟到回包串写新会话；影响范围：双代次守卫。
    this.sessionGeneration += 1;
    this.stopTimers();
    if (this.mainSlot) {
      this.releaseSlotSubscription(this.mainSlot);
      this.mainSlot = null;
    }
    this.clearSubagentMonitors();

    this.activeAgentId = normalizedId;
    this.remoteState = null;
    this.ledgerCapability = "unknown";
    this.ledgerEpoch = null;

    if (!normalizedId) {
      this.notify();
      return;
    }

    const sGen = this.sessionGeneration;
    const mainSlot = this.createSlot(normalizedId, true, meta);
    this.mainSlot = mainSlot;
    this.startSlotSubscription(mainSlot, sGen);
    this.startTimers(normalizedId, sGen);
    void this.fetchRemoteState(normalizedId, sGen, mainSlot.refetchGen);
    if (meta.activeSubagents !== undefined) {
      this.syncSubagentMonitors(sGen, meta.activeSubagents);
    }
    this.reevaluateSlot(mainSlot);
    this.notify();
  }

  /** 仅同步当前主会话最新元信息而不切会话（如状态、子 Agent 列表、updatedAt 变化）。 */
  updateAgentMeta(agentId: string, meta: MonitoredAgentMeta): void {
    if (this.disposed || agentId !== this.activeAgentId) return;
    this.setActiveAgent(agentId, meta);
  }

  // 原因：清理并释放全部直属子 Agent 订阅槽；业务背景：切换主会话或 dispose 时确保零订阅泄漏与结果清空；影响范围：setActiveAgent 与 dispose。
  private clearSubagentMonitors(): void {
    for (const slot of this.subMonitors.values()) {
      this.releaseSlotSubscription(slot);
    }
    this.subMonitors.clear();
  }

  // 原因：按主会话最新直属子 Agent 列表增量对齐订阅槽：仅对 running/initializing 非后台未归档订阅，结束释放但保留评估结果，归档/移除则销毁；业务背景：控制订阅数并保留排障现场；影响范围：subMonitors。
  private syncSubagentMonitors(sGen: number, subagents: readonly MonitoredSubagentMeta[]): void {
    if (this.disposed || sGen !== this.sessionGeneration) return;

    const nextById = new Map<string, MonitoredSubagentMeta>();
    for (const sub of subagents) {
      const id = sub.id?.trim();
      if (!id || id === this.activeAgentId) continue;
      nextById.set(id, sub);
    }

    for (const [id, slot] of this.subMonitors.entries()) {
      const nextSub = nextById.get(id);
      if (!nextSub || nextSub.archivedAt || nextSub.background) {
        this.releaseSlotSubscription(slot);
        this.subMonitors.delete(id);
        continue;
      }
      if (!isEligibleSubagentForMonitor(nextSub)) {
        // 原因：子 Agent 转为 idle/error/closed 时立即释放订阅但保留最后一次 evaluation；业务背景：TC-SD001-20 (2/2)；影响范围：subMonitors。
        if (slot.subscribed) {
          this.releaseSlotSubscription(slot);
        }
        slot.streamTurnActive = false;
        slot.streamTurnObservedAtMs = null;
        this.applyMetaToSlot(slot, nextSub);
        continue;
      }

      const nextTurnId = nextSub.activeTurn?.turnId?.trim() || null;
      if (nextTurnId && slot.endedTurnIds.has(nextTurnId)) {
        // 原因：子槽已权威结束的回合若在列表快照中仍以陈旧 running 出现，直接跳过不重订阅且不覆写保留的末次评估；业务背景：CR P1-1 残留收口；影响范围：syncSubagentMonitors。
        continue;
      }

      this.applyMetaToSlot(slot, nextSub);
      if (!slot.subscribed) {
        this.startSlotSubscription(slot, sGen);
      }
      this.reevaluateSlot(slot);
    }

    for (const [id, nextSub] of nextById.entries()) {
      if (this.subMonitors.has(id) || !isEligibleSubagentForMonitor(nextSub)) {
        continue;
      }
      const slot = this.createSlot(id, false, nextSub);
      this.subMonitors.set(id, slot);
      this.startSlotSubscription(slot, sGen);
      this.reevaluateSlot(slot);
    }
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
        if (this.disposed || sGen !== this.sessionGeneration || agentId !== this.activeAgentId || !this.mainSlot) {
          return;
        }
        this.reevaluateSlot(this.mainSlot);
        // 原因：5s 规则定时器同步重算所有活跃订阅中子 Agent 的规则（含停滞时间推进）；业务背景：TC-SD001-20 (1/2)；影响范围：ruleTimer。
        for (const subSlot of this.subMonitors.values()) {
          if (subSlot.subscribed) {
            this.reevaluateSlot(subSlot);
          }
        }
        this.notify();
      }, this.pollIntervalMs);
    }
    if (this.remotePollIntervalMs > 0) {
      this.remoteTimer = setInterval(() => {
        if (this.disposed || sGen !== this.sessionGeneration || agentId !== this.activeAgentId || !this.mainSlot) {
          return;
        }
        void this.fetchRemoteState(agentId, sGen, this.mainSlot.refetchGen);
      }, this.remotePollIntervalMs);
    }
  }

  // 原因：校验监控槽在当前主会话与自身映射中仍有效；业务背景：主槽与子槽统一防串写守卫；影响范围：流事件与补拉回调。
  private isSlotBound(slot: TimelineSlotState, sGen: number): boolean {
    if (this.disposed || sGen !== this.sessionGeneration) return false;
    if (slot.isMain) {
      return slot.agentId === this.activeAgentId && this.mainSlot === slot;
    }
    return this.subMonitors.get(slot.agentId) === slot;
  }

  private releaseSlotSubscription(slot: TimelineSlotState): void {
    // 原因：释放订阅时同步递增 subEpochGen/refetchGen/steerRequestGen 并清空挂起态；业务背景：确保停止后的槽位不再被迟到补拉、流事件或 Steer 回包修改；影响范围：releaseSlotSubscription。
    slot.subEpochGen += 1;
    slot.refetchGen += 1;
    slot.steerRequestGen += 1;
    slot.subscribed = false;
    slot.resyncing = false;
    slot.steerPending = false;
    slot.summaryRefreshPending = false;
    releaseTimelineSub(slot.activeSubscription);
    slot.activeSubscription = null;
  }

  private startSlotSubscription(slot: TimelineSlotState, sGen: number): void {
    releaseTimelineSub(slot.activeSubscription);
    slot.activeSubscription = null;
    slot.subEpochGen += 1;
    slot.refetchGen += 1;
    slot.subscribed = true;
    slot.resyncing = true;
    slot.bufferedEvents = [];

    const boundSubEpochGen = slot.subEpochGen;
    const initialRefetchGen = slot.refetchGen;

    try {
      const handle = this.client.paseo.agents.ref(slot.agentId);
      slot.activeSubscription = handle.timeline.subscribe((msg) => {
        this.handleSlotStreamMessage(slot, sGen, boundSubEpochGen, msg);
      });
    } catch (error) {
      this.logger.warn("[session-dock] 订阅时间线失败:", error instanceof Error ? error.message : String(error));
    }

    void this.runSlotRefetch(slot, sGen, initialRefetchGen, { mode: "initial", expectedEpoch: null });
  }

  private recordFirstSeenIfRunning(slot: TimelineSlotState, entry: StoredTimelineEntry): void {
    if (
      entry.item.type === "tool_call" &&
      entry.item.status === "running" &&
      entry.callKey &&
      !slot.firstSeenAt.has(entry.callKey)
    ) {
      // 原因：仅对实时流中观测到的 running 工具写入数值毫秒 firstSeenAt；业务背景：避免历史 refetch 条目误报 ⏱ 慢工具；影响范围：firstSeenAt。
      slot.firstSeenAt.set(entry.callKey, entry.timestamp ?? this.now());
    }
  }

  private handleSlotStreamMessage(
    slot: TimelineSlotState,
    sGen: number,
    boundSubEpochGen: number,
    msg: MonitorTimelineEventLike,
  ): void {
    if (!this.isSlotBound(slot, sGen) || !slot.subscribed || boundSubEpochGen !== slot.subEpochGen) {
      return;
    }
    if (msg.agentId && msg.agentId !== slot.agentId) {
      return;
    }

    const evt = msg.event as { type?: string; epoch?: string; turnId?: string; item?: AgentTimelineItem };
    if (!evt || typeof evt.type !== "string") return;

    // 原因：replacement 分支——收到新 epoch 立即递增 refetchGen 并重置摘要刷新挂起/错误态；业务背景：03 §3.1.1 及重连防卡死；影响范围：replacement 重连。
    if (evt.type === "replacement") {
      const newEpoch = typeof evt.epoch === "string" ? evt.epoch : null;
      slot.refetchGen += 1;
      const refetchGen = slot.refetchGen;
      slot.currentEpoch = newEpoch;
      slot.resyncing = true;
      slot.summaryRefreshPending = false;
      slot.summaryRefreshError = null;
      slot.entries = [];
      slot.firstSeenAt.clear();
      slot.bufferedEvents = [];
      void this.runSlotRefetch(slot, sGen, refetchGen, {
        mode: "replacement",
        expectedEpoch: newEpoch,
      });
      this.reevaluateSlot(slot);
      this.notify();
      return;
    }

    // 原因：subscription_restored 分支——递增 refetchGen、重置挂起摘要态并在补拉期间缓冲实时事件；业务背景：03 §3.1.1；影响范围：断线重连恢复。
    if (evt.type === "subscription_restored") {
      slot.refetchGen += 1;
      const refetchGen = slot.refetchGen;
      slot.resyncing = true;
      slot.summaryRefreshPending = false;
      slot.summaryRefreshError = null;
      slot.bufferedEvents = [];
      void this.runSlotRefetch(slot, sGen, refetchGen, {
        mode: "subscription_restored",
        expectedEpoch: slot.currentEpoch,
      });
      this.notify();
      return;
    }

    if (evt.type === "turn_started") {
      const nextTurnId = typeof evt.turnId === "string" && evt.turnId.trim() ? evt.turnId.trim() : null;
      if (nextTurnId) {
        // 原因：turn_started 将新回合设为权威态并把旧回合写入 endedTurnIds；业务背景：防止迟到尾窗或旧结束事件误清当前回合；影响范围：authoritativeTurnId。
        if (slot.authoritativeTurnId && slot.authoritativeTurnId !== nextTurnId) {
          recordEndedTurnId(slot.endedTurnIds, slot.authoritativeTurnId);
        }
        slot.endedTurnIds.delete(nextTurnId);
        slot.authoritativeTurnId = nextTurnId;
        slot.streamTurnActive = true;
        slot.streamTurnObservedAtMs = toEpochMs((msg as { timestamp?: unknown }).timestamp) ?? this.now();
        slot.turnVersion += 1;
        slot.meta = {
          ...slot.meta,
          status: "running",
          activeTurn: {
            turnId: nextTurnId,
            startedAt:
              typeof (msg as { timestamp?: unknown }).timestamp === "string"
                ? (msg as { timestamp: string }).timestamp
                : null,
          },
        };
        this.reevaluateSlot(slot);
        this.notify();
      }
      return;
    }

    if (evt.type === "turn_completed" || evt.type === "turn_failed" || evt.type === "turn_canceled") {
      const evtTurnId = typeof evt.turnId === "string" && evt.turnId.trim() ? evt.turnId.trim() : null;
      if (evtTurnId) {
        recordEndedTurnId(slot.endedTurnIds, evtTurnId);
      }
      // 原因：仅当结束事件匹配当前权威回合时才清空回合与切为非运行态；业务背景：防止 A->B 切换后 A 的迟到结束事件清空 B；影响范围：authoritativeTurnId。
      const matchesCurrent =
        (evtTurnId !== null && evtTurnId === slot.authoritativeTurnId) ||
        (evtTurnId === null && slot.authoritativeTurnId !== null);
      if (matchesCurrent) {
        if (slot.authoritativeTurnId) {
          recordEndedTurnId(slot.endedTurnIds, slot.authoritativeTurnId);
        }
        slot.authoritativeTurnId = null;
        slot.streamTurnActive = false;
        slot.streamTurnObservedAtMs = null;
        slot.turnVersion += 1;
        slot.meta = {
          ...slot.meta,
          activeTurn: null,
          status: evt.type === "turn_failed" ? "error" : "idle",
        };
        if (slot.isMain) {
          this.reevaluateSlot(slot);
        } else {
          // 原因：子槽收到权威回合结束事件时先立即释放时间线订阅，并保留最后一次 evaluation 不重算清空；业务背景：CR P1-1 防止 turn_completed 把末次 stuck 结果重算成空且避免等到 idle upsert 才退订；影响范围：subMonitors 生命周期。
          this.releaseSlotSubscription(slot);
        }
        this.notify();
      }
      if (slot.isMain) {
        void this.fetchRemoteState(slot.agentId, sGen, slot.refetchGen);
      }
      return;
    }

    if (evt.type !== "timeline") return;
    if (!evt.item || typeof evt.item !== "object") return;

    const streamMsg = msg as Extract<MonitorTimelineEventLike, { timestamp: string | number }>;
    const msgEpoch = typeof streamMsg.epoch === "string" ? streamMsg.epoch : null;
    // 原因：若本地已切入明确的新 epoch，则坚决丢弃任何旧 epoch 残留流事件；业务背景：TC-SD001-14 3a；影响范围：epoch 隔离。
    if (slot.currentEpoch !== null && msgEpoch !== null && msgEpoch !== slot.currentEpoch) {
      return;
    }

    const normalized = normalizeEntry({
      item: evt.item,
      turnId: evt.turnId ?? null,
      timestamp: streamMsg.timestamp,
    });
    if (!normalized) return;

    this.recordFirstSeenIfRunning(slot, normalized);

    if (slot.resyncing) {
      slot.bufferedEvents.push({
        entry: normalized,
        epoch: msgEpoch ?? slot.currentEpoch,
      });
      return;
    }

    mergeTimelineEntry(slot.entries, normalized);
    if (slot.entries.length > MAX_MONITOR_ENTRIES) {
      slot.entries = slot.entries.slice(-MAX_MONITOR_ENTRIES);
    }
    this.reevaluateSlot(slot);
    this.notify();
  }

  private async runSlotRefetch(
    slot: TimelineSlotState,
    sGen: number,
    refetchGen: number,
    opts: { mode: "initial" | "replacement" | "subscription_restored"; expectedEpoch: string | null },
  ): Promise<void> {
    // 原因：发前捕获 turnVersion；业务背景：若 refetch 期间流式回合已推进，拒绝迟到快照的 activeTurn/status 覆写；影响范围：runSlotRefetch。
    const capturedTurnVersion = slot.turnVersion;
    try {
      const res = await this.client.paseo.agents.ref(slot.agentId).timeline.refetch({
        direction: "tail",
        limit: 120,
        wholeTurns: true,
      });
      // 原因：双代次与槽绑定校验，丢弃已切走、已结束释放或被更新代次取代的迟到快照；业务背景：防跨会话/跨子槽串写；影响范围：runSlotRefetch。
      if (!this.isSlotBound(slot, sGen) || refetchGen !== slot.refetchGen || !slot.subscribed) {
        return;
      }

      const respEpoch = typeof res.epoch === "string" ? res.epoch : null;
      if (opts.mode === "replacement" && opts.expectedEpoch && respEpoch && respEpoch !== opts.expectedEpoch) {
        return;
      }
      if (respEpoch) {
        slot.currentEpoch = respEpoch;
      }

      if (res.agent) {
        const snapTurnId = res.agent.activeTurn?.turnId?.trim() || null;
        // 原因：仅在 turnVersion 未变化且快照 turnId 不属于已结束集合时才采纳快照 activeTurn/status；业务背景：防迟到尾窗覆写新回合 B 及初始 null 压流；影响范围：authoritativeTurnId。
        const canAdoptTurnState =
          slot.turnVersion === capturedTurnVersion &&
          !(snapTurnId && slot.endedTurnIds.has(snapTurnId));
        slot.meta = {
          ...slot.meta,
          ...(res.agent.updatedAt !== undefined ? { updatedAt: res.agent.updatedAt } : {}),
          ...(res.agent.lastActivityAt !== undefined ? { lastActivityAt: res.agent.lastActivityAt } : {}),
          ...(canAdoptTurnState && res.agent.status !== undefined ? { status: res.agent.status } : {}),
          ...(canAdoptTurnState && res.agent.activeTurn !== undefined
            ? { activeTurn: res.agent.activeTurn }
            : {}),
        };
        if (canAdoptTurnState && res.agent.activeTurn !== undefined) {
          slot.authoritativeTurnId = snapTurnId;
          slot.streamTurnActive = false;
          slot.streamTurnObservedAtMs = null;
        }
      }

      // 原因：以 refetch 快照作为基线，再按终态单调性叠加缓冲期内实时事件，最后裁剪至最新 200 条；业务背景：03 §3.1.1；影响范围：快照+缓冲合并。
      const nextEntries: StoredTimelineEntry[] = [];
      for (const rawEntry of res.entries ?? []) {
        const normalized = normalizeEntry(rawEntry);
        if (!normalized) continue;
        mergeTimelineEntry(nextEntries, normalized);
      }

      for (const buffered of slot.bufferedEvents) {
        if (slot.currentEpoch !== null && buffered.epoch !== null && buffered.epoch !== slot.currentEpoch) {
          continue;
        }
        mergeTimelineEntry(nextEntries, buffered.entry);
      }

      slot.entries = nextEntries.slice(-MAX_MONITOR_ENTRIES);
      slot.bufferedEvents = [];
      slot.resyncing = false;
      this.reevaluateSlot(slot);
      this.notify();
    } catch (error) {
      if (!this.isSlotBound(slot, sGen)) {
        return;
      }
      if (refetchGen === slot.refetchGen) {
        slot.resyncing = false;
      }
      this.logger.warn("[session-dock] 拉取时间线快照失败:", error instanceof Error ? error.message : String(error));
    }
  }

  private async fetchRemoteState(agentId: string, sGen: number, refetchGen: number): Promise<void> {
    try {
      const res = await this.client.rpc(getHudStateRpc, { agentId });
      // 原因：校验 sGen、refetchGen、activeAgentId 及返回负载内的 agentId 一致性；业务背景：防止重连或切换后旧代次远端状态覆写当前视图；影响范围：fetchRemoteState。
      if (
        this.disposed ||
        sGen !== this.sessionGeneration ||
        !this.mainSlot ||
        refetchGen !== this.mainSlot.refetchGen ||
        agentId !== this.activeAgentId
      ) {
        return;
      }
      if (res.ok && res.state && res.state.agentId === agentId) {
        // 改动原因：合并 get-hud-state 顶层与 state 内的账本能力/代次元数据，同步更新独立 ledgerCapability/ledgerEpoch，并只读核销同 Host 未知 Steer 锁（MOB001-T07 / CR P1-1）；业务背景：DEC-MOB001-session-dock-04；影响范围：fetchRemoteState。
        const supportsRequestLedger = res.supportsRequestLedger ?? res.state.supportsRequestLedger;
        const ledgerEpoch = res.ledgerEpoch ?? res.state.ledgerEpoch;
        const isSupported =
          supportsRequestLedger === true &&
          typeof ledgerEpoch === "string" &&
          LEDGER_EPOCH_RE.test(ledgerEpoch);
        if (isSupported) {
          this.ledgerCapability = "supported";
          this.ledgerEpoch = ledgerEpoch;
        } else if (supportsRequestLedger === true) {
          // 原因：服务端声明支持请求账本但缺少合法 ledgerEpoch 时保持 unknown，严禁降级为 legacy 发出无 requestId 写请求（Plan A 项 3）；业务背景：CONTRACT-MOB001-session-dock-04；影响范围：fetchRemoteState。
          this.ledgerCapability = "unknown";
          this.ledgerEpoch = null;
        } else {
          // 原因：仅当 supportsRequestLedger !== true（false 或旧端省略 undefined）才兼容设为 legacy；业务背景：维持 TC-SD001-14 / TC-SD001-20 旧端兼容；影响范围：fetchRemoteState。
          this.ledgerCapability = "legacy";
          this.ledgerEpoch = null;
        }
        const nextState: SessionHudRemoteState = {
          ...res.state,
          ...(supportsRequestLedger !== undefined ? { supportsRequestLedger } : {}),
          ...(ledgerEpoch !== undefined ? { ledgerEpoch } : {}),
          ...(res.ledgerVersion !== undefined ? { ledgerVersion: res.ledgerVersion } : {}),
          ...(res.ledgerInitializedAtMs !== undefined ? { ledgerInitializedAtMs: res.ledgerInitializedAtMs } : {}),
          ...(res.oldestRetainedCreatedAtMs !== undefined
            ? { oldestRetainedCreatedAtMs: res.oldestRetainedCreatedAtMs }
            : {}),
          ...(res.lastCorruptPrunedAtMs !== undefined ? { lastCorruptPrunedAtMs: res.lastCorruptPrunedAtMs } : {}),
        };
        this.remoteState = nextState;
        reconcileSteerLocksFromHud({
          hostId: this.hostId,
          supportsRequestLedger,
          remoteState: nextState,
          nowMs: this.now(),
        });
        this.notify();
      }
    } catch {
      // 原因：后台状态轮询超时或暂不可用时静默保留上次状态；业务背景：03 §4.2；影响范围：fetchRemoteState。
    }
  }

  private reevaluateSlot(slot: TimelineSlotState): void {
    try {
      const activeTurnId = this.resolveSlotActiveTurnId(slot);
      const rawItems: HudTimelineEntry[] = slot.entries.map((entry) => ({
        item: entry.item,
        turnId: entry.turnId,
        timestamp: entry.timestamp,
      }));
      // 原因：当存在权威 activeTurnId 时与服务端复用同一活跃回合取证窗口（当前回合工具/失败 + 最近跨回合 todo），消除前端行内 Steer 与服务端 NO_ACTIVE_ISSUE 失配；业务背景：CR P1-2 残留收口；影响范围：reevaluateSlot。
      const items = buildActiveTurnEvaluationEntries(rawItems, activeTurnId);
      slot.evaluation = evaluateSessionHud({
        items,
        firstSeenAt: slot.firstSeenAt,
        // 原因：子 Agent 评估强制传空 activeSubagents；业务背景：子 Agent 不应受自身或兄弟子任务存在而抑制 stuck 规则；影响范围：reevaluateSlot。
        activeSubagents: slot.isMain ? slot.meta.activeSubagents : [],
        agentStatus: slot.meta.status,
        updatedAt: slot.meta.updatedAt ?? null,
        lastActivityAt: slot.meta.lastActivityAt ?? null,
        activeTurnId,
        nowMs: this.now(),
      });
      slot.evaluationError = null;
    } catch {
      // 原因：规则评估异常必须隔离降级，绝不对外泄漏堆栈或阻断列表渲染；业务背景：TC-SD001-15；影响范围：reevaluateSlot。
      slot.evaluation = null;
      slot.evaluationError = "状态监控暂不可用";
      this.logger.warn("[session-dock] HUD 规则评估降级");
    }
  }

  // 原因：根据 agentId 定位当前主槽或已注册子 Agent 槽；业务背景：triggerSteer 与 refreshSummary 统一放行主会话及直属子 Agent；影响范围：triggerSteer 与 refreshSummary。
  private resolveTargetSlot(agentId: string): TimelineSlotState | null {
    if (this.disposed) return null;
    if (agentId === this.activeAgentId && this.mainSlot) {
      return this.mainSlot;
    }
    return this.subMonitors.get(agentId) ?? null;
  }

  /** 只读回查 `session-dock.get-steer-request-status` 核对 `locked_unknown` 状态，仅 `rejected_pre_send` 解锁重发。 */
  async refreshSteerLockStatus(agentId: string): Promise<SteerLockEntry | null> {
    if (this.disposed) return null;
    const lock = getSteerLock(this.hostId, agentId);
    if (!lock || lock.status !== "locked_unknown" || !lock.requestId || !this.hostConnected) {
      return lock;
    }
    const targetRequestId = lock.requestId;
    try {
      const res = await this.client.rpc(getSteerRequestStatusRpc, {
        requestId: targetRequestId,
        agentId,
        ...(lock.parentAgentId ? { parentAgentId: lock.parentAgentId } : {}),
        hostId: this.hostId,
      });
      if (this.disposed) return getSteerLock(this.hostId, agentId);
      const { entry, settledRecord } = applySteerStatusQueryResult({
        hostId: this.hostId,
        agentId,
        requestId: targetRequestId,
        response: res,
        nowMs: this.now(),
      });
      // 原因：仅权威命中 sent 时同步更新主会话 autoSteer 徽标（MOB001-T07）；业务背景：04-test-plan TC-MOB001-SD-08 G；影响范围：refreshSteerLockStatus。
      if (settledRecord?.status === "sent" && settledRecord.autoSteer && this.remoteState && agentId === this.activeAgentId) {
        this.remoteState = {
          ...this.remoteState,
          autoSteer: settledRecord.autoSteer,
        };
      }
      const targetSlot = this.resolveTargetSlot(agentId);
      if (targetSlot && entry) {
        targetSlot.steerError = entry.status === "sent" ? null : entry.message;
      }
      this.notify();
      return entry;
    } catch {
      // 原因：回查超时或失联时保守保留 locked_unknown，绝不自动解锁（MOB001-T07）；业务背景：DEC-MOB001-session-dock-04；影响范围：refreshSteerLockStatus。
      return getSteerLock(this.hostId, agentId);
    }
  }

  // 原因：从当前监控槽元信息构造 Steer 锁放行校验上下文，透传虚拟时钟 nowMs 以精确评估冷却到期放行（CR P1-6 / Plan A 项 1）；业务背景：阻止未改善的同回合重复触发并支持冷却到期恢复；影响范围：triggerSteer。
  private buildSteerLockContext(slot: TimelineSlotState, issueKey?: string): SteerLockContext {
    const hasPendingPermissions = Array.isArray(slot.meta.pendingPermissions)
      ? slot.meta.pendingPermissions.length > 0
      : slot.meta.attentionReason === "permission";
    return {
      issueKey: issueKey ?? null,
      hasPendingPermissions,
      isRunning: slot.meta.status === "running",
      nowMs: this.now(),
    };
  }

  /** 手动 Steer 唯一入口（支持主会话及已监测直属子 Agent）：仅通过 `session-dock.trigger-steer` RPC 触发，严禁前端直调 `send`。 */
  async triggerSteer(
    agentId: string,
    expectedTurnId: string,
    issueKey?: string,
  ): Promise<ZodOutput<typeof triggerSteerRpc.output> | null> {
    const slot = this.resolveTargetSlot(agentId);
    if (!slot) return null;
    // 原因：Host 失联时禁用全部 Steer 写操作，仅保留只读与刷新（MOB001-T07）；业务背景：TC-MOB001-SD-07/09；影响范围：triggerSteer。
    if (!this.hostConnected) {
      slot.steerError = "Host 已失联，写操作已禁用";
      this.notify();
      return null;
    }
    const initialContext = this.buildSteerLockContext(slot, issueKey);
    // 原因：在途、未知待确认、同回合已发送或未改善 rejectedHold 时由模块级 4 态 Steer 锁拦截重复提交（MOB001-T07 / CR P1-6）；业务背景：DEC-MOB001-session-dock-04；影响范围：triggerSteer。
    if (isSteerTargetLocked(this.hostId, agentId, expectedTurnId, initialContext)) {
      const existingLock = getSteerLock(this.hostId, agentId);
      slot.steerError =
        existingLock?.status === "locked_unknown"
          ? existingLock.message ?? "操作结果待确认，请先刷新核对状态"
          : "当前回合已发送或正在处理纠偏指令";
      this.notify();
      return null;
    }

    const sGen = this.sessionGeneration;
    // 原因：捕获 subEpochGen 与递增 steerRequestGen 作为手动 Steer 请求代次守卫；业务背景：CR P2 防止子槽停止或重启后迟到 triggerSteer 回包覆盖当前槽位状态；影响范围：triggerSteer。
    const subEpochGen = slot.subEpochGen;
    const steerReqGen = (slot.steerRequestGen += 1);

    // 原因：若尚未获知服务端账本能力（unknown），先主动探测 get-hud-state 并复检代次/绑定/锁/连通态，绝不盲走无 requestId 的 legacy 路径（CR P1-1）；业务背景：防止摘要刷新或首轮竞态导致绕过账本；影响范围：triggerSteer。
    if (this.ledgerCapability === "unknown") {
      slot.steerPending = true;
      slot.steerError = null;
      this.notify();
      if (this.activeAgentId && this.mainSlot) {
        await this.fetchRemoteState(this.activeAgentId, sGen, this.mainSlot.refetchGen);
      }
      if (
        !this.isSlotBound(slot, sGen) ||
        subEpochGen !== slot.subEpochGen ||
        steerReqGen !== slot.steerRequestGen
      ) {
        return null;
      }
      if (!this.hostConnected) {
        slot.steerPending = false;
        slot.steerError = "Host 已失联，写操作已禁用";
        this.notify();
        return null;
      }
      const recheckContext = this.buildSteerLockContext(slot, issueKey);
      if (isSteerTargetLocked(this.hostId, agentId, expectedTurnId, recheckContext)) {
        const existingLock = getSteerLock(this.hostId, agentId);
        slot.steerPending = false;
        slot.steerError =
          existingLock?.status === "locked_unknown"
            ? existingLock.message ?? "操作结果待确认，请先刷新核对状态"
            : "当前回合已发送或正在处理纠偏指令";
        this.notify();
        return null;
      }
      if (this.ledgerCapability === "unknown") {
        slot.steerPending = false;
        slot.steerError = "尚未确认服务端请求账本能力，请稍后重试";
        this.notify();
        return null;
      }
    }

    // 原因：仅当确认 ledgerCapability === "supported" 且持有合法 ledgerEpoch 时构造结构化 requestId，仅确认 "legacy" 才省略 requestId（CR P1-1）；业务背景：CONTRACT-MOB001-session-dock-04；影响范围：triggerSteer。
    const requestId =
      this.ledgerCapability === "supported" &&
      this.ledgerEpoch &&
      LEDGER_EPOCH_RE.test(this.ledgerEpoch)
        ? buildStructuredSteerRequestId(this.ledgerEpoch, this.now())
        : null;
    beginSteerLock({
      hostId: this.hostId,
      agentId,
      parentAgentId: slot.isMain ? null : this.activeAgentId,
      expectedTurnId,
      issueKey: issueKey ?? null,
      requestId,
      hasPendingPermissions: initialContext.hasPendingPermissions,
      isRunning: initialContext.isRunning,
      nowMs: this.now(),
    });
    slot.steerPending = true;
    slot.steerError = null;
    this.notify();

    try {
      const res = await this.client.rpc(triggerSteerRpc, {
        agentId,
        expectedTurnId,
        ...(issueKey ? { issueKey } : {}),
        ...(requestId ? { requestId, hostId: this.hostId } : {}),
      });
      const lockAfter = applyTriggerSteerResult({
        hostId: this.hostId,
        agentId,
        expectedTurnId,
        requestId,
        response: res,
        nowMs: this.now(),
      });
      if (
        !this.isSlotBound(slot, sGen) ||
        subEpochGen !== slot.subEpochGen ||
        steerReqGen !== slot.steerRequestGen
      ) {
        return null;
      }
      slot.steerPending = false;
      // 原因：仅主会话手动 Steer 回写主会话 autoSteer 状态，避免子 Agent 纠偏计数污染主头部自动纠偏徽标；业务背景：TC-SD001-21；影响范围：triggerSteer。
      if (slot.isMain && res.autoSteer && this.remoteState) {
        this.remoteState = {
          ...this.remoteState,
          autoSteer: res.autoSteer,
        };
      }
      slot.steerError = res.ok ? null : (lockAfter?.message ?? res.message);
      this.notify();
      return res;
    } catch (error) {
      // 原因：RPC 超时或断连时立即将模块锁置为 locked_unknown，即使已切走主会话也持续锁存（MOB001-T07）；业务背景：DEC-MOB001-session-dock-04；影响范围：triggerSteer。
      const unknownLock = markSteerUnknown({
        hostId: this.hostId,
        agentId,
        expectedTurnId,
        requestId,
        nowMs: this.now(),
      });
      let finalMessage = unknownLock?.message ?? (error instanceof Error ? error.message : String(error));
      // 原因：超时/断连后若携带结构化 requestId 且 Host 仍可回查，自动触发只读 get-steer-request-status 核对（MOB001-T07）；业务背景：仅 rejected_pre_send 解锁；影响范围：triggerSteer。
      if (requestId && this.hostConnected) {
        const reconciled = await this.refreshSteerLockStatus(agentId);
        if (reconciled?.message) {
          finalMessage = reconciled.message;
        }
      }
      if (
        !this.isSlotBound(slot, sGen) ||
        subEpochGen !== slot.subEpochGen ||
        steerReqGen !== slot.steerRequestGen
      ) {
        return null;
      }
      slot.steerPending = false;
      slot.steerError = finalMessage;
      this.notify();
      return null;
    }
  }

  /** 手动刷新摘要入口（支持主会话及已监测直属子 Agent）：走 `session-dock.refresh-summary` RPC，并带双代次防迟到回包覆盖守卫。 */
// 原因：Host 失联时禁用 refreshSummary 写触发 RPC，仅保留只读展示与刷新核对（CR P1-5）；业务背景：TC-MOB001-SD-07/09；影响范围：refreshSummary。
  async refreshSummary(
    agentId: string,
  ): Promise<ZodOutput<typeof refreshSummaryRpc.output> | null> {
    const slot = this.resolveTargetSlot(agentId);
    if (!slot) return null;
    if (!this.hostConnected) {
      slot.summaryRefreshError = "Host 已失联，写操作已禁用";
      this.notify();
      return null;
    }
    const sGen = this.sessionGeneration;
    // 原因：同时捕获 refetchGen；业务背景：replacement/subscription_restored 或状态切换后必须丢弃旧代次 RPC 回包；影响范围：refreshSummary。
    const refetchGen = slot.refetchGen;
    slot.summaryRefreshPending = true;
    slot.summaryRefreshError = null;
    this.notify();

    try {
      const res = await this.client.rpc(refreshSummaryRpc, { agentId });
      if (!this.isSlotBound(slot, sGen) || refetchGen !== slot.refetchGen) {
        return null;
      }
      slot.summaryRefreshPending = false;
      if (res.state && res.state.agentId === agentId) {
        if (slot.isMain) {
          // 原因：refreshSummary 仅在响应显式声明 supportsRequestLedger === false 时才降级为 legacy；否则保留既有账本能力、ledgerEpoch 与 remoteState 账本元数据（CR P1-1）；业务背景：防止仅含摘要字段的刷新响应抹除账本能力；影响范围：refreshSummary。
          const prevRemote = this.remoteState;
          if (res.state.supportsRequestLedger === false) {
            this.ledgerCapability = "legacy";
            this.ledgerEpoch = null;
          } else if (
            res.state.supportsRequestLedger === true &&
            res.state.ledgerEpoch &&
            LEDGER_EPOCH_RE.test(res.state.ledgerEpoch)
          ) {
            this.ledgerCapability = "supported";
            this.ledgerEpoch = res.state.ledgerEpoch;
          }
          const nextSubagentSummaries =
            res.state.subagentSummaries ?? prevRemote?.subagentSummaries;
          const preservedLedgerFields =
            res.state.supportsRequestLedger === false
              ? {}
              : {
                  ...(res.state.supportsRequestLedger === undefined && prevRemote?.supportsRequestLedger !== undefined
                    ? { supportsRequestLedger: prevRemote.supportsRequestLedger }
                    : {}),
                  ...(res.state.ledgerVersion === undefined && prevRemote?.ledgerVersion !== undefined
                    ? { ledgerVersion: prevRemote.ledgerVersion }
                    : {}),
                  ...(res.state.ledgerEpoch === undefined && prevRemote?.ledgerEpoch !== undefined
                    ? { ledgerEpoch: prevRemote.ledgerEpoch }
                    : {}),
                  ...(res.state.ledgerInitializedAtMs === undefined && prevRemote?.ledgerInitializedAtMs !== undefined
                    ? { ledgerInitializedAtMs: prevRemote.ledgerInitializedAtMs }
                    : {}),
                  ...(res.state.oldestRetainedCreatedAtMs === undefined &&
                  prevRemote?.oldestRetainedCreatedAtMs !== undefined
                    ? { oldestRetainedCreatedAtMs: prevRemote.oldestRetainedCreatedAtMs }
                    : {}),
                  ...(res.state.lastCorruptPrunedAtMs === undefined && prevRemote?.lastCorruptPrunedAtMs !== undefined
                    ? { lastCorruptPrunedAtMs: prevRemote.lastCorruptPrunedAtMs }
                    : {}),
                  ...(res.state.recentSteerRequests === undefined && prevRemote?.recentSteerRequests !== undefined
                    ? { recentSteerRequests: prevRemote.recentSteerRequests }
                    : {}),
                };
          this.remoteState = {
            ...res.state,
            ...preservedLedgerFields,
            ...(nextSubagentSummaries !== undefined ? { subagentSummaries: nextSubagentSummaries } : {}),
          };
        } else if (this.activeAgentId) {
          // 原因：子 Agent 手动刷新摘要成功后增量合入 remoteState.subagentSummaries[agentId]；业务背景：无需等待下次主轮询即可见最新子摘要；影响范围：remoteState.subagentSummaries。
          const nextSubSummary: SubagentSummaryState = {
            agentId,
            summary: res.state.summary,
            summaryRunning: res.state.summaryRunning,
          };
          const prevRemote = this.remoteState;
          this.remoteState = prevRemote
            ? {
                ...prevRemote,
                subagentSummaries: {
                  ...prevRemote.subagentSummaries,
                  [agentId]: nextSubSummary,
                },
              }
            : {
                agentId: this.activeAgentId,
                summary: null,
                summaryRunning: false,
                autoSteer: { turnId: null, count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
                subagentSummaries: { [agentId]: nextSubSummary },
              };
        }
      }
      slot.summaryRefreshError = res.ok ? null : res.message;
      this.notify();
      return res;
    } catch (error) {
      if (!this.isSlotBound(slot, sGen) || refetchGen !== slot.refetchGen) {
        return null;
      }
      slot.summaryRefreshPending = false;
      slot.summaryRefreshError = error instanceof Error ? error.message : String(error);
      this.notify();
      return null;
    }
  }

  /** 彻底销毁监控器并清理主与全部子 Agent 订阅、定时器与监听回调。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sessionGeneration += 1;
    this.stopTimers();
    if (this.mainSlot) {
      this.releaseSlotSubscription(this.mainSlot);
      this.mainSlot = null;
    }
    this.clearSubagentMonitors();
    this.activeAgentId = null;
    this.remoteState = null;
    this.ledgerCapability = "unknown";
    this.ledgerEpoch = null;
    this.listeners.clear();
  }
}
