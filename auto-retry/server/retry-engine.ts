import { randomUUID } from "node:crypto";
import type { PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { AgentTimelineItem, JsonValue } from "@getpaseo/protocol/agent-types";
import { classifyTurn, computeRetryDelay } from "../shared/classifier";
import { sanitizeErrorText, truncateSummary } from "../shared/sanitize";
import type { AutoRetrySettings } from "../shared/settings";
import {
  AUTO_RETRY_CARD_KIND,
  AUTO_RETRY_CARD_VERSION,
  type AutoRetryCardData,
  type AutoRetryCardStatus,
} from "../shared/timeline";
import { defaultNetworkProbe, type ProbeFn } from "./network-probe";
import type { AutoRetryStateStore, PendingDispatch, RetryChain } from "./state-store";

const SESSION_ROLE_LABEL = "paseo.session-role";
const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";

export interface AgentSnapshotLike {
  id: string;
  provider: string;
  model?: string | null;
  cwd: string;
  workspaceId?: string | null;
  title?: string | null;
  archivedAt?: string | null;
  status?: string | null;
  activeTurn?: unknown;
  pendingPermissions?: unknown;
  background?: boolean;
  internal?: boolean;
  parentAgentId?: string | null;
  labels?: Readonly<Record<string, string>>;
  metadata?: Readonly<Record<string, JsonValue>>;
}

export interface TimelineEntryLike {
  turnId?: string;
  item: AgentTimelineItem;
}

export interface AgentRefLike {
  readonly archivedAt: string | null;
  readonly activeTurn: unknown;
  readonly pendingPermissions?: unknown;
  current(): AgentSnapshotLike | null;
  refresh(): Promise<{ agent: AgentSnapshotLike } | null>;
  timeline: {
    refetch(options?: {
      direction?: "tail" | "before" | "after";
      cursor?: { epoch: string; seq: number };
      limit?: number;
      projection?: "projected" | "canonical";
      wholeTurns?: boolean;
    }): Promise<{ epoch: string; entries: readonly TimelineEntryLike[] }>;
    append(item: {
      type: "plugin";
      id: string;
      kind: string;
      version: number;
      data: JsonValue;
    }): Promise<unknown>;
  };
  send(
    text: string,
    options?: {
      sourceAgentId?: string;
      messageId?: string;
      activeTurnBehavior?: "interrupt" | "steer" | "queue";
    },
  ): Promise<unknown>;
}

export interface PaseoServerLike {
  agents: {
    ref(id: string): AgentRefLike;
  };
}

export interface TurnAfterEvent {
  agent: PluginHookAgent & { internal?: boolean; labels?: Readonly<Record<string, string>> };
  turnId: string | null;
  outcome: PluginTurnOutcome;
}

export interface TurnBeforeEvent {
  agent: PluginHookAgent & { internal?: boolean; labels?: Readonly<Record<string, string>> };
  turnId: string | null;
}

export interface RetryEngineOptions {
  store: AutoRetryStateStore;
  getSettings: () => AutoRetrySettings | Promise<AutoRetrySettings>;
  probeFn?: ProbeFn;
  jitterFn?: (baseDelayMs: number) => number;
  now?: () => Date;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  logger?: Pick<Console, "info" | "warn" | "error">;
}

function isPermissionListNonEmpty(perms: unknown): boolean {
  if (Array.isArray(perms)) return perms.length > 0;
  return Boolean(perms);
}

function hasPendingPermissions(
  snapshot: AgentSnapshotLike | null | undefined,
  session: AgentRefLike,
): boolean {
  // 即使刷新快照保留空数组，也必须兜底读取 SDK 会话引用的实时 pendingPermissions getter。
  return (
    isPermissionListNonEmpty(session.pendingPermissions) ||
    isPermissionListNonEmpty(session.current()?.pendingPermissions) ||
    isPermissionListNonEmpty(snapshot?.pendingPermissions)
  );
}

/**
 * 解析权威父会话 ID（兼容 hookAgent.parentAgentId 与标签 paseo.parent-agent-id，过滤自引用）。
 */
export function resolveParentAgentId(
  hookAgent: Pick<TurnAfterEvent["agent"], "id" | "parentAgentId" | "labels">,
  snapshot?: Pick<AgentSnapshotLike, "parentAgentId" | "labels"> | null,
): string | null {
  const fromHook = typeof hookAgent.parentAgentId === "string" ? hookAgent.parentAgentId.trim() : "";
  const fromSnap = typeof snapshot?.parentAgentId === "string" ? snapshot.parentAgentId.trim() : "";
  const fromLabel =
    typeof snapshot?.labels?.[PARENT_AGENT_ID_LABEL] === "string"
      ? snapshot.labels[PARENT_AGENT_ID_LABEL].trim()
      : typeof hookAgent.labels?.[PARENT_AGENT_ID_LABEL] === "string"
        ? hookAgent.labels[PARENT_AGENT_ID_LABEL].trim()
        : "";
  const resolved = fromHook || fromSnap || fromLabel;
  if (!resolved || resolved === hookAgent.id) return null;
  return resolved;
}

/**
 * 解析权威会话角色（"main" | "subagent"）。
 * 优先尊重 paseo.session-role 标签，确保 [led] 交接主控会话即使携带 parentAgentId 也豁免父通知。
 */
export function resolveSessionRole(
  hookAgent: Pick<TurnAfterEvent["agent"], "labels">,
  snapshot?: Pick<AgentSnapshotLike, "labels"> | null,
  parentId?: string | null,
): "main" | "subagent" {
  const snapRole = snapshot?.labels?.[SESSION_ROLE_LABEL]?.trim().toLowerCase();
  const hookRole = hookAgent.labels?.[SESSION_ROLE_LABEL]?.trim().toLowerCase();
  const rawRole = snapRole || hookRole || "";
  if (rawRole === "main") return "main";
  if (rawRole === "subagent") return "subagent";
  return parentId ? "subagent" : "main";
}

function classifySendError(err: unknown): "session_gone" | "explicit_reject" | "unknown_receipt" {
  const msg = err instanceof Error ? err.message : String(err);
  if (/\b(?:AGENT_NOT_FOUND|not found|archived|session closed)\b/i.test(msg)) {
    return "session_gone";
  }
  if (/\b(?:timed?\s*out|timeout|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket|IPC|network|disconnected|connection closed)\b/i.test(msg)) {
    return "unknown_receipt";
  }
  if (/\b(?:400|403|404|422|rejected|invalid state|invalid|permission|denied|forbidden|bad request)\b/i.test(msg)) {
    return "explicit_reject";
  }
  return "unknown_receipt";
}

function isMatchingActiveTurn(activeTurn: unknown, messageId: string): boolean {
  if (!activeTurn || typeof activeTurn !== "object") return false;
  const turn = activeTurn as { messageId?: unknown; clientMessageId?: unknown };
  return turn.messageId === messageId || turn.clientMessageId === messageId;
}

function extractActiveTurnId(activeTurn: unknown): string | null {
  if (!activeTurn || typeof activeTurn !== "object") return null;
  const turn = activeTurn as { id?: unknown; turnId?: unknown };
  if (typeof turn.id === "string" && turn.id.trim()) return turn.id.trim();
  if (typeof turn.turnId === "string" && turn.turnId.trim()) return turn.turnId.trim();
  return null;
}

function findLastUserMessageIndex(
  entries: readonly TimelineEntryLike[],
  messageId: string,
): number {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (
      entry?.item.type === "user_message" &&
      (entry.item.messageId === messageId || entry.item.clientMessageId === messageId)
    ) {
      return i;
    }
  }
  return -1;
}

/**
 * auto-retry 服务端核心状态机与调度引擎（DEC-B1 ~ DEC-B5）。
 */
export class RetryEngine {
  private readonly store: AutoRetryStateStore;
  private readonly getSettings: () => AutoRetrySettings | Promise<AutoRetrySettings>;
  private readonly probeFn: ProbeFn;
  private readonly jitterFn: (baseDelayMs: number) => number;
  private readonly now: () => Date;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (handle: unknown) => void;
  private readonly logger: Pick<Console, "info" | "warn" | "error">;

  private readonly timers = new Map<string, unknown>();
  private readonly generations = new Map<string, number>();
  private readonly permissionSeq = new Map<string, number>();
  private readonly inFlightSelfSend = new Set<string>();
  private readonly expectingOwnTurnBefore = new Set<string>();
  private readonly sentMessageIds = new Map<string, Set<string>>();
  private readonly recoveredPendingTurn = new Map<string, { messageId: string; turnId: string | null }>();
  private settingsVersion = 0;
  private latestSettings: AutoRetrySettings | null = null;
  private disposed = false;

  constructor(options: RetryEngineOptions) {
    this.store = options.store;
    this.getSettings = options.getSettings;
    this.probeFn = options.probeFn ?? defaultNetworkProbe;
    this.jitterFn = options.jitterFn ?? ((baseMs) => Math.floor(Math.random() * Math.min(1000, Math.floor(baseMs * 0.1))));
    this.now = options.now ?? (() => new Date());
    this.setTimeoutFn = options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.logger = options.logger ?? console;
  }

  private bumpGeneration(agentId: string): number {
    const existingTimer = this.timers.get(agentId);
    if (existingTimer !== undefined) {
      this.clearTimeoutFn(existingTimer);
      this.timers.delete(agentId);
    }
    const next = (this.generations.get(agentId) ?? 0) + 1;
    this.generations.set(agentId, next);
    return next;
  }

  private isGenerationValid(agentId: string, gen: number): boolean {
    return !this.disposed && (this.generations.get(agentId) ?? 0) === gen;
  }

  private async resolveLatestSettings(): Promise<AutoRetrySettings> {
    const versionAtStart = this.settingsVersion;
    const fetched = this.latestSettings ?? (await this.getSettings());
    if (this.settingsVersion !== versionAtStart && this.latestSettings) {
      return this.latestSettings;
    }
    return fetched;
  }

  private recordSentMessageId(agentId: string, messageId: string): void {
    let set = this.sentMessageIds.get(agentId);
    if (!set) {
      set = new Set<string>();
      this.sentMessageIds.set(agentId, set);
    }
    set.add(messageId);
  }

  private clearAgentTracking(agentId: string): void {
    this.expectingOwnTurnBefore.delete(agentId);
    this.recoveredPendingTurn.delete(agentId);
    this.sentMessageIds.delete(agentId);
  }

  private hasUserMessageAfter(
    entries: readonly TimelineEntryLike[],
    messageId: string,
    eventTurnId: string | null,
  ): boolean {
    const idx = findLastUserMessageIndex(entries, messageId);
    if (idx >= 0) {
      for (let i = idx + 1; i < entries.length; i += 1) {
        if (entries[i]?.item.type === "user_message") return true;
      }
      return false;
    }
    if (eventTurnId) {
      return entries.some(
        (entry) =>
          entry.item.type === "user_message" &&
          entry.turnId === eventTurnId &&
          entry.item.messageId !== messageId &&
          entry.item.clientMessageId !== messageId,
      );
    }
    return false;
  }

  private async inspectDispatchInTimeline(
    session: AgentRefLike,
    snapshot: AgentSnapshotLike | null | undefined,
    messageId: string,
  ): Promise<{
    enqueued: boolean;
    turnId: string | null;
    hasSubsequentUserMessage: boolean;
    hasAssistantReply: boolean;
  }> {
    // 仅当活跃回合明确携带目标 messageId，或在时间线中真实查到该 messageId 时才确认已入队，禁止将任意人工回合/running 当作目标消息已入队。
    const activeTurnId = isMatchingActiveTurn(snapshot?.activeTurn, messageId)
      ? extractActiveTurnId(snapshot?.activeTurn)
      : isMatchingActiveTurn(session.activeTurn, messageId)
        ? extractActiveTurnId(session.activeTurn)
        : null;
    const matchedActive =
      isMatchingActiveTurn(snapshot?.activeTurn, messageId) || isMatchingActiveTurn(session.activeTurn, messageId);

    const verifyPage = await session.timeline
      .refetch({ direction: "tail", limit: 20, wholeTurns: true })
      .catch(() => null);
    const entries = verifyPage?.entries ?? [];
    const idx = findLastUserMessageIndex(entries, messageId);

    if (idx < 0) {
      return {
        enqueued: matchedActive,
        turnId: activeTurnId,
        hasSubsequentUserMessage: false,
        hasAssistantReply: false,
      };
    }

    const entryTurnId = entries[idx]?.turnId?.trim() || null;
    const turnId = activeTurnId ?? entryTurnId;
    let hasSubsequentUserMessage = false;
    let hasAssistantReply = false;
    for (let i = idx + 1; i < entries.length; i += 1) {
      const next = entries[i];
      if (!next) continue;
      if (next.item.type === "user_message") {
        hasSubsequentUserMessage = true;
      } else if (next.item.type === "assistant_message" && (!turnId || next.turnId === turnId)) {
        hasAssistantReply = true;
      }
    }
    return {
      enqueued: true,
      turnId,
      hasSubsequentUserMessage,
      hasAssistantReply,
    };
  }

  private scheduleTimer(agentId: string, gen: number, delayMs: number, fn: () => void): void {
    if (!this.isGenerationValid(agentId, gen)) return;
    const prev = this.timers.get(agentId);
    if (prev !== undefined) {
      this.clearTimeoutFn(prev);
    }
    const handle = this.setTimeoutFn(() => {
      if (this.timers.get(agentId) === handle) {
        this.timers.delete(agentId);
      }
      if (!this.isGenerationValid(agentId, gen)) return;
      fn();
    }, delayMs);
    this.timers.set(agentId, handle);
  }

  private async appendStatusCard(
    session: AgentRefLike,
    chain: RetryChain,
    settings: AutoRetrySettings,
    status: AutoRetryCardStatus,
    matchedBy: string,
    sanitizedSummary: string,
    scheduledDelayMs?: number,
    reason?: string,
  ): Promise<void> {
    const data: AutoRetryCardData = {
      chainId: chain.chainId,
      agentId: chain.agentId,
      status,
      attempt: chain.sentCount,
      maxRetries: settings.maxRetries,
      autoDetectAttempt: chain.autoDetectSentCount,
      autoDetectMaxRetries: Math.min(settings.autoDetectMaxRetries, settings.maxRetries),
      matchedBy,
      sanitizedSummary,
      ...(scheduledDelayMs !== undefined ? { scheduledDelayMs } : {}),
      ...(reason ? { reason } : {}),
      updatedAt: this.now().toISOString(),
    };
    try {
      await session.timeline.append({
        type: "plugin",
        id: `auto-retry-${chain.chainId}-${status}-${chain.sentCount}-${Date.now()}`,
        kind: AUTO_RETRY_CARD_KIND,
        version: AUTO_RETRY_CARD_VERSION,
        data: data as unknown as JsonValue,
      });
    } catch {
      // 时间线卡片追加失败不阻断核心调度
    }
  }

  private async sendParentNotice(
    paseo: PaseoServerLike,
    parentAgentId: string | null,
    subagentId: string,
    text: string,
    messageId: string,
  ): Promise<boolean> {
    if (!parentAgentId) return false;
    try {
      const parentSession = paseo.agents.ref(parentAgentId);
      const refreshed = await parentSession.refresh().catch(() => null);
      const parentSnap = refreshed?.agent ?? parentSession.current();
      if (!parentSnap || parentSnap.archivedAt || parentSession.archivedAt) {
        return false;
      }
      await parentSession.send(text, {
        sourceAgentId: subagentId,
        activeTurnBehavior: "queue",
        messageId,
      });
      return true;
    } catch {
      return false;
    }
  }

  private async transitionToExhausted(
    paseo: PaseoServerLike,
    chain: RetryChain,
    settings: AutoRetrySettings,
    reason: string,
    matchedBy: string,
    sanitizedSummary: string,
  ): Promise<RetryChain> {
    this.bumpGeneration(chain.agentId);
    this.clearAgentTracking(chain.agentId);
    const updated: RetryChain = {
      ...chain,
      pendingDispatch: null,
      status: "Exhausted",
      lastReason: reason,
      updatedAt: this.now().toISOString(),
    };

    if (
      updated.parentAgentId &&
      settings.notifyParentOnSubagentRetry &&
      !updated.parentNotifiedFinal
    ) {
      const sent = await this.sendParentNotice(
        paseo,
        updated.parentAgentId,
        updated.agentId,
        `[Auto-Retry 重试耗尽] 子 Agent (${updated.agentId}) 自动重试已停止：${reason}（已重试 ${updated.sentCount}/${settings.maxRetries} 次）。请人工检查决定后续处理。`,
        `auto-retry-exhausted:${updated.chainId}`,
      );
      if (sent) {
        updated.parentNotifiedFinal = true;
      }
    }

    await this.store.saveChain(updated);
    const session = paseo.agents.ref(updated.agentId);
    await this.appendStatusCard(session, updated, settings, "Exhausted", matchedBy, sanitizedSummary, undefined, reason);
    return updated;
  }

  /**
   * 处理 `agent.turn.before`：
   * 若属于非本插件发起的人工/外部回合，立即同步递增 generation 令牌作废挂起定时并清零错误链（AC-06 D / AC-08 E）。
   */
  async handleTurnBefore(event: TurnBeforeEvent, paseo?: PaseoServerLike): Promise<void> {
    const agentId = event.agent.id;
    // 正在同步调用 session.send 时忽略内部触发
    if (this.inFlightSelfSend.has(agentId)) return;

    // 同步抢先递增 generation 并清理定时器，确保即便发生在 refresh() 返回瞬间也能立即阻断投递（AC-06 D）
    const hasPendingTimer = this.timers.has(agentId);
    const recoveredTurn = this.recoveredPendingTurn.get(agentId);
    const eventTurnId = event.turnId?.trim() || null;

    if (hasPendingTimer) {
      this.bumpGeneration(agentId);
    } else if (this.expectingOwnTurnBefore.has(agentId)) {
      // 若 restore() 恢复了已入队续跑（P1-B4），需核对 turnId 与最新 user_message，防止把随后的人工接管误当成恢复续跑。
      const turnIdMismatch = Boolean(recoveredTurn?.turnId && eventTurnId && recoveredTurn.turnId !== eventTurnId);
      if (!turnIdMismatch) {
        let hasNewerUserMessage = false;
        if (recoveredTurn && paseo) {
          const session = paseo.agents.ref(agentId);
          const page = await session.timeline
            .refetch({ direction: "tail", limit: 20, wholeTurns: true })
            .catch(() => null);
          if (page && this.hasUserMessageAfter(page.entries, recoveredTurn.messageId, eventTurnId)) {
            hasNewerUserMessage = true;
          }
        }
        if (!hasNewerUserMessage) {
          // 刚成功投递完或恢复出的续跑消息紧接着的 turn.before 属于本插件续跑回合自身启动，保留当前链继续监测结果
          this.expectingOwnTurnBefore.delete(agentId);
          this.recoveredPendingTurn.delete(agentId);
          return;
        }
      }
    }

    this.expectingOwnTurnBefore.delete(agentId);
    this.recoveredPendingTurn.delete(agentId);
    this.bumpGeneration(agentId);
    await this.store.withAgentLock(agentId, async () => {
      const chain = await this.store.getChain(agentId);
      if (!chain) return;
      this.clearAgentTracking(agentId);
      await this.store.clearChain(agentId);
    });
  }

  /**
   * 处理 `agent.permission.before`：抢锁前同步递增 generation 并记录权限序号，随后在锁内对等待态链清零。
   */
  async handlePermissionBefore(agentId: string): Promise<void> {
    // P1-B1: 抢锁前同步作废 generation 并递增权限事件序号，阻断 saveChain/refresh 持锁期间的并发 send。
    this.bumpGeneration(agentId);
    this.permissionSeq.set(agentId, (this.permissionSeq.get(agentId) ?? 0) + 1);
    await this.store.withAgentLock(agentId, async () => {
      const chain = await this.store.getChain(agentId);
      if (!chain) return;
      if (chain.status === "Probing" || chain.status === "BackingOff") {
        this.clearAgentTracking(agentId);
        await this.store.clearChain(agentId);
      }
    });
  }

  /**
   * 处理 `agent.archive.after`：立即撤销挂起定时并清理错误链。
   */
  async handleArchiveAfter(agentId: string): Promise<void> {
    this.clearAgentTracking(agentId);
    this.bumpGeneration(agentId);
    await this.store.withAgentLock(agentId, async () => {
      await this.store.clearChain(agentId);
    });
  }

  /**
   * 处理 `agent.turn.after` 主流程（DEC-B1 -> DEC-B2 -> DEC-B3 -> DEC-B4 / DEC-B5）。
   */
  async handleTurnAfter(event: TurnAfterEvent, paseo: PaseoServerLike): Promise<void> {
    if (this.disposed) return;
    const turnId = event.turnId?.trim();
    if (!turnId) return;

    const agentId = event.agent.id;
    this.expectingOwnTurnBefore.delete(agentId);
    this.recoveredPendingTurn.delete(agentId);

    // DEC-B1 快速守卫
    if (event.agent.background || event.agent.internal || event.outcome.kind === "canceled") {
      this.bumpGeneration(agentId);
      this.clearAgentTracking(agentId);
      await this.store.withAgentLock(agentId, () => this.store.clearChain(agentId));
      return;
    }

    await this.store.withAgentLock(agentId, async () => {
      if (this.disposed) return;
      const permSeqAtStart = this.permissionSeq.get(agentId) ?? 0;
      const settings = await this.resolveLatestSettings();
      const existingChain = await this.store.getChain(agentId);

      // AC-06 H 同一 (agentId, turnId) 幂等去重
      if (existingChain?.lastHandledTurnId === turnId) {
        return;
      }

      const session = paseo.agents.ref(agentId);
      const refreshed = await session.refresh().catch(() => null);
      const snapshot = refreshed?.agent ?? session.current();
      if (!snapshot) {
        this.bumpGeneration(agentId);
        await this.store.clearChain(agentId);
        return;
      }

      const parentId = resolveParentAgentId(event.agent, snapshot);
      const role = resolveSessionRole(event.agent, snapshot, parentId);
      const roleEnabled = role === "subagent" ? settings.enableSubagent : settings.enableMainSession;

      // DEC-B1 完整守卫（已归档、后台/内部、开关关闭、待批权限、已有活跃新回合）
      if (
        !settings.enabled ||
        !roleEnabled ||
        snapshot.archivedAt ||
        session.archivedAt ||
        snapshot.background ||
        snapshot.internal ||
        event.agent.background ||
        event.agent.internal
      ) {
        this.bumpGeneration(agentId);
        if (existingChain) {
          await this.store.clearChain(agentId);
        }
        return;
      }

      if (snapshot.activeTurn || session.activeTurn || hasPendingPermissions(snapshot, session)) {
        return;
      }

      // 拉取本回合时间线以提取 assistant_message 与 tool_call 状态
      const page = await session.timeline
        .refetch({ direction: "tail", limit: 1, wholeTurns: true })
        .catch(() => null);
      const entries = (page?.entries ?? []).filter((entry) => !entry.turnId || entry.turnId === turnId);
      const assistantMessages: string[] = [];
      let hasToolCall = false;
      for (const entry of entries) {
        if (entry.item.type === "assistant_message" && typeof entry.item.text === "string") {
          assistantMessages.push(entry.item.text);
        } else if (entry.item.type === "tool_call") {
          hasToolCall = true;
        }
      }

      // DEC-B2 + DEC-B3 四态分类
      const classification = classifyTurn(
        { outcome: event.outcome, assistantMessages },
        settings,
        this.now().getTime(),
      );

      // 分支 1：真实正常完成 -> DEC-B5（已 Exhausted 的链不得再发恢复通知或 Recovered 卡片）
      if (classification.kind === "normal_completion") {
        this.bumpGeneration(agentId);
        if (existingChain && existingChain.sentCount > 0 && existingChain.status !== "Exhausted") {
          if (
            role === "subagent" &&
            settings.notifyParentOnSubagentRetry &&
            parentId &&
            !existingChain.parentNotifiedFinal
          ) {
            await this.sendParentNotice(
              paseo,
              parentId,
              agentId,
              `[Auto-Retry 完成通知] 子 Agent (${agentId}) 在自动重试 ${existingChain.sentCount} 次后已恢复并正常完成本轮任务。`,
              `auto-retry-complete:${existingChain.chainId}`,
            );
          }
          await this.appendStatusCard(
            session,
            existingChain,
            settings,
            "Recovered",
            existingChain.lastAttemptIsAutoDetect ? "auto-detect" : "known",
            "",
          );
        }
        if (existingChain) {
          this.clearAgentTracking(agentId);
          await this.store.clearChain(agentId);
        }
        return;
      }

      // 分支 2：疑似断网但策略禁试 或 不可重试失败
      if (
        classification.kind === "suspected_interrupt_not_retried" ||
        classification.kind === "non_retryable_failed"
      ) {
        this.bumpGeneration(agentId);
        if (
          existingChain &&
          existingChain.status !== "Idle" &&
          existingChain.status !== "Exhausted" &&
          (classification.kind === "suspected_interrupt_not_retried" ||
            (classification.matchedBy !== "hard-blacklist" && classification.matchedBy !== "exclude-pattern"))
        ) {
          const reason =
            classification.kind === "suspected_interrupt_not_retried"
              ? "检测到疑似断网告警但自动识别已关闭（策略禁试，待人工确认）"
              : `遇到不可重试错误（${classification.sanitizedSummary || "non-retryable"}）`;
          await this.transitionToExhausted(
            paseo,
            { ...existingChain, lastHandledTurnId: turnId },
            settings,
            reason,
            classification.matchedBy,
            classification.sanitizedSummary,
          );
          return;
        }
        // DEC-B2 命中硬黑名单 / 排除规则且非策略禁试分支 -> 清零错误链
        if (existingChain) {
          await this.store.clearChain(agentId);
        }
        return;
      }

      // 分支 3：retryable -> 仅对 Layer 3 自动识别样本记录脱敏历史（避免内置已知错误污染一键加黑候选列表）-> DEC-B4 裁决
      if (classification.matchedBy === "auto-detect") {
        await this.store.recordHistory({
          agentId,
          matchedBy: classification.matchedBy,
          outcomeKind: event.outcome.kind === "completed" ? "completed" : "failed",
          rawOrSanitizedSummary: classification.sanitizedSummary,
          fingerprint: classification.fingerprint,
          now: this.now(),
        });
      }

      if (existingChain?.status === "Exhausted") {
        // 处于已耗尽状态的链需人工发言解除保护，不自动重启
        return;
      }

      let chain: RetryChain =
        existingChain && existingChain.status !== "Idle"
          ? {
              ...existingChain,
              lastHandledTurnId: turnId,
              // 新回合命中重试时清除旧的重载中断通知标记，允许本轮后续若再遇重载仍可通知一次，同时保留 parentNotifiedStart 与 parentNotifiedFinal
              parentNotifiedReloadInterrupt: false,
              parentAgentId: role === "subagent" ? parentId : null,
              updatedAt: this.now().toISOString(),
            }
          : {
              agentId,
              chainId: randomUUID(),
              sentCount: 0,
              autoDetectSentCount: 0,
              lastHandledTurnId: turnId,
              pendingDispatch: null,
              parentAgentId: role === "subagent" ? parentId : null,
              parentNotifiedStart: false,
              parentNotifiedReloadInterrupt: false,
              parentNotifiedFinal: false,
              status: "Idle",
              updatedAt: this.now().toISOString(),
            };

      const isAutoDetect = classification.matchedBy === "auto-detect";
      chain.lastAttemptIsAutoDetect = isAutoDetect;

      // DEC-B4-1: 长期封禁判定 (> 3600s)
      if (classification.parsedRetryAfterSec > 3600) {
        await this.transitionToExhausted(
          paseo,
          chain,
          settings,
          `上游 Retry-After (${classification.parsedRetryAfterSec}s) 超过 3600s 长期封禁上限`,
          classification.matchedBy,
          classification.sanitizedSummary,
        );
        return;
      }

      // DEC-B4-2: 双预算校验
      const autoMax = Math.min(settings.autoDetectMaxRetries, settings.maxRetries);
      if (chain.sentCount >= settings.maxRetries) {
        await this.transitionToExhausted(
          paseo,
          chain,
          settings,
          `已达单链最大重试次数上限 (${settings.maxRetries})`,
          classification.matchedBy,
          classification.sanitizedSummary,
        );
        return;
      }
      if (isAutoDetect && chain.autoDetectSentCount >= autoMax) {
        await this.transitionToExhausted(
          paseo,
          chain,
          settings,
          `已达自动识别单链上限 (${autoMax})`,
          classification.matchedBy,
          classification.sanitizedSummary,
        );
        return;
      }

      // 子 Agent 同链首次进入重试时发送 [Auto-Retry 通知]
      if (
        role === "subagent" &&
        settings.notifyParentOnSubagentRetry &&
        parentId &&
        !chain.parentNotifiedStart
      ) {
        const sent = await this.sendParentNotice(
          paseo,
          parentId,
          agentId,
          `[Auto-Retry 通知] 子 Agent (${agentId}) 遇到瞬态故障（${classification.matchedBy}），插件正在自动重试恢复中，请勿立即归档该子 Agent。`,
          `auto-retry-start:${chain.chainId}`,
        );
        if (sent) {
          chain.parentNotifiedStart = true;
        }
      }

      // P1-B1: 若在读取上下文或发送父通知期间收到待审权限事件，立即中止并清理链。
      if ((this.permissionSeq.get(agentId) ?? 0) !== permSeqAtStart || hasPendingPermissions(null, session)) {
        this.bumpGeneration(agentId);
        this.clearAgentTracking(agentId);
        await this.store.clearChain(agentId);
        return;
      }

      const gen = this.bumpGeneration(agentId);
      const attempt = chain.sentCount + 1;

      // 计算 RULE-06 退避延时
      const delayInfo = computeRetryDelay({
        attempt,
        backoffMs: settings.backoffMs,
        parsedRetryAfterSec: classification.parsedRetryAfterSec,
        maxRetryAfterSec: settings.maxRetryAfterSec,
        jitterFn: this.jitterFn,
      });

      if (settings.maxOfflineWaitSec === 0) {
        chain = {
          ...chain,
          status: "BackingOff",
          updatedAt: this.now().toISOString(),
        };
        await this.store.saveChain(chain);
        await this.appendStatusCard(
          session,
          chain,
          settings,
          "BackingOff",
          classification.matchedBy,
          classification.sanitizedSummary,
          delayInfo.delayMs,
        );
        this.scheduleBackoffDispatch(
          paseo,
          agentId,
          gen,
          turnId,
          hasToolCall,
          isAutoDetect,
          delayInfo.delayMs,
          classification.matchedBy,
          classification.sanitizedSummary,
        );
        return;
      }

      // 进入离线探活等待窗：于 t=0 立即执行首次探活
      chain = {
        ...chain,
        status: "Probing",
        updatedAt: this.now().toISOString(),
      };
      await this.store.saveChain(chain);
      await this.appendStatusCard(
        session,
        chain,
        settings,
        "Probing",
        classification.matchedBy,
        classification.sanitizedSummary,
      );

      const probeStartedMs = this.now().getTime();
      const deadlineMs = probeStartedMs + settings.maxOfflineWaitSec * 1000;
      const onlineNow = await this.probeFn().catch(() => false);
      if (!this.isGenerationValid(agentId, gen)) return;

      const latestProbeSettings = await this.resolveLatestSettings();
      if (!this.isGenerationValid(agentId, gen)) return;
      const effectiveDeadlineMs = Math.min(
        deadlineMs,
        probeStartedMs + latestProbeSettings.maxOfflineWaitSec * 1000,
      );

      // P1-B6: 首次探活回调返回后必须先校验截止时间，跨窗后即使返回 online 也进入 Exhausted 且零 send。
      if (this.now().getTime() >= effectiveDeadlineMs) {
        await this.transitionToExhausted(
          paseo,
          chain,
          latestProbeSettings,
          `离线探活超时（已等待 ${latestProbeSettings.maxOfflineWaitSec}s 网络仍未恢复）`,
          classification.matchedBy,
          classification.sanitizedSummary,
        );
        return;
      }

      if (onlineNow) {
        if (!latestProbeSettings.enabled || !(role === "subagent" ? latestProbeSettings.enableSubagent : latestProbeSettings.enableMainSession)) {
          this.bumpGeneration(agentId);
          await this.store.saveChain({
            ...chain,
            pendingDispatch: null,
            status: "Idle",
            updatedAt: this.now().toISOString(),
          });
          return;
        }
        if (isAutoDetect && !latestProbeSettings.autoDetectUnknownTransient) {
          if (chain.sentCount > 0) {
            await this.transitionToExhausted(
              paseo,
              chain,
              latestProbeSettings,
              "配置热更新已关闭自动识别未知瞬态错误",
              classification.matchedBy,
              classification.sanitizedSummary,
            );
          } else {
            this.bumpGeneration(agentId);
            await this.store.saveChain({
              ...chain,
              pendingDispatch: null,
              status: "Idle",
              updatedAt: this.now().toISOString(),
            });
          }
          return;
        }
        const effectiveDelayInfo = computeRetryDelay({
          attempt,
          backoffMs: latestProbeSettings.backoffMs,
          parsedRetryAfterSec: classification.parsedRetryAfterSec,
          maxRetryAfterSec: latestProbeSettings.maxRetryAfterSec,
          jitterFn: this.jitterFn,
        });
        chain = {
          ...chain,
          status: "BackingOff",
          updatedAt: this.now().toISOString(),
        };
        await this.store.saveChain(chain);
        await this.appendStatusCard(
          session,
          chain,
          latestProbeSettings,
          "BackingOff",
          classification.matchedBy,
          classification.sanitizedSummary,
          effectiveDelayInfo.delayMs,
        );
        this.scheduleBackoffDispatch(
          paseo,
          agentId,
          gen,
          turnId,
          hasToolCall,
          isAutoDetect,
          effectiveDelayInfo.delayMs,
          classification.matchedBy,
          classification.sanitizedSummary,
        );
        return;
      }

      // 首次探活离线 -> 周期性重试探活，离线期不消耗重试预算
      this.scheduleNextProbe(
        paseo,
        agentId,
        gen,
        turnId,
        hasToolCall,
        isAutoDetect,
        probeStartedMs,
        effectiveDeadlineMs,
        classification.parsedRetryAfterSec,
        latestProbeSettings.probeIntervalSec * 1000,
        classification.matchedBy,
        classification.sanitizedSummary,
      );
    });
  }

  private scheduleNextProbe(
    paseo: PaseoServerLike,
    agentId: string,
    gen: number,
    turnId: string,
    hasToolCall: boolean,
    isAutoDetect: boolean,
    probeStartedMs: number,
    deadlineMs: number,
    parsedRetryAfterSec: number,
    intervalMs: number,
    matchedBy: string,
    sanitizedSummary: string,
  ): void {
    const waitMs = Math.max(0, Math.min(intervalMs, deadlineMs - this.now().getTime()));
    this.scheduleTimer(agentId, gen, waitMs, () => {
      void this.store.withAgentLock(agentId, async () => {
        if (!this.isGenerationValid(agentId, gen)) return;
        const settings = await this.resolveLatestSettings();
        if (!this.isGenerationValid(agentId, gen)) return;
        const chain = await this.store.getChain(agentId);
        if (!chain || chain.status !== "Probing") return;

        // 严格先于采纳 online 检查截止时间，避免 probeIntervalSec > maxOfflineWaitSec 时越窗恢复
        const effectiveDeadlineMs = Math.min(deadlineMs, probeStartedMs + settings.maxOfflineWaitSec * 1000);
        if (this.now().getTime() >= effectiveDeadlineMs) {
          await this.transitionToExhausted(
            paseo,
            chain,
            settings,
            `离线探活超时（已等待 ${settings.maxOfflineWaitSec}s 网络仍未恢复）`,
            matchedBy,
            sanitizedSummary,
          );
          return;
        }

        const online = await this.probeFn().catch(() => false);
        if (!this.isGenerationValid(agentId, gen)) return;
        const latestSettings = await this.resolveLatestSettings();
        if (!this.isGenerationValid(agentId, gen)) return;

        const latestDeadlineMs = Math.min(effectiveDeadlineMs, probeStartedMs + latestSettings.maxOfflineWaitSec * 1000);
        if (this.now().getTime() >= latestDeadlineMs) {
          await this.transitionToExhausted(
            paseo,
            chain,
            latestSettings,
            `离线探活超时（已等待 ${latestSettings.maxOfflineWaitSec}s 网络仍未恢复）`,
            matchedBy,
            sanitizedSummary,
          );
          return;
        }

        if (online) {
          if (isAutoDetect && !latestSettings.autoDetectUnknownTransient) {
            if (chain.sentCount > 0) {
              await this.transitionToExhausted(
                paseo,
                chain,
                latestSettings,
                "配置热更新已关闭自动识别未知瞬态错误",
                matchedBy,
                sanitizedSummary,
              );
            } else {
              this.bumpGeneration(agentId);
              await this.store.saveChain({
                ...chain,
                pendingDispatch: null,
                status: "Idle",
                updatedAt: this.now().toISOString(),
              });
            }
            return;
          }

          const delayInfo = computeRetryDelay({
            attempt: chain.sentCount + 1,
            backoffMs: latestSettings.backoffMs,
            parsedRetryAfterSec,
            maxRetryAfterSec: latestSettings.maxRetryAfterSec,
            jitterFn: this.jitterFn,
          });
          if (delayInfo.longBan) {
            await this.transitionToExhausted(
              paseo,
              chain,
              latestSettings,
              `上游 Retry-After (${parsedRetryAfterSec}s) 超过 3600s 长期封禁上限`,
              matchedBy,
              sanitizedSummary,
            );
            return;
          }

          const nextChain: RetryChain = {
            ...chain,
            status: "BackingOff",
            updatedAt: this.now().toISOString(),
          };
          await this.store.saveChain(nextChain);
          const session = paseo.agents.ref(agentId);
          await this.appendStatusCard(
            session,
            nextChain,
            latestSettings,
            "BackingOff",
            matchedBy,
            sanitizedSummary,
            delayInfo.delayMs,
          );
          this.scheduleBackoffDispatch(
            paseo,
            agentId,
            gen,
            turnId,
            hasToolCall,
            isAutoDetect,
            delayInfo.delayMs,
            matchedBy,
            sanitizedSummary,
          );
          return;
        }

        this.scheduleNextProbe(
          paseo,
          agentId,
          gen,
          turnId,
          hasToolCall,
          isAutoDetect,
          probeStartedMs,
          latestDeadlineMs,
          parsedRetryAfterSec,
          latestSettings.probeIntervalSec * 1000,
          matchedBy,
          sanitizedSummary,
        );
      });
    });
  }

  private scheduleBackoffDispatch(
    paseo: PaseoServerLike,
    agentId: string,
    gen: number,
    turnId: string,
    hasToolCall: boolean,
    isAutoDetect: boolean,
    delayMs: number,
    matchedBy: string,
    sanitizedSummary: string,
  ): void {
    this.scheduleTimer(agentId, gen, delayMs, () => {
      void this.store.withAgentLock(agentId, async () => {
        const permSeqAtStart = this.permissionSeq.get(agentId) ?? 0;
        const initialSettings = await this.resolveLatestSettings();
        let chain = await this.store.getChain(agentId);
        if (!chain || chain.status !== "BackingOff") return;

        if (!initialSettings.enabled) {
          await this.store.saveChain({
            ...chain,
            pendingDispatch: null,
            status: "Idle",
            updatedAt: this.now().toISOString(),
          });
          return;
        }
        if (!this.isGenerationValid(agentId, gen) || (this.permissionSeq.get(agentId) ?? 0) !== permSeqAtStart) {
          this.clearAgentTracking(agentId);
          await this.store.clearChain(agentId);
          return;
        }

        const session = paseo.agents.ref(agentId);
        const refreshed = await session.refresh().catch(() => null);
        const settings = this.latestSettings ?? initialSettings;
        const snapshot = refreshed?.agent ?? session.current();
        if (!snapshot || snapshot.archivedAt || session.archivedAt) {
          await this.store.clearChain(agentId);
          return;
        }

        const parentId = resolveParentAgentId({ id: agentId, parentAgentId: chain.parentAgentId, labels: snapshot.labels }, snapshot);
        const role = resolveSessionRole({ labels: snapshot.labels }, snapshot, parentId);
        const roleEnabled = role === "subagent" ? settings.enableSubagent : settings.enableMainSession;
        if (!settings.enabled || !roleEnabled) {
          await this.store.saveChain({
            ...chain,
            pendingDispatch: null,
            status: "Idle",
            updatedAt: this.now().toISOString(),
          });
          return;
        }

        // 双检 generation 令牌与实时权限序号：若 refresh() 期间人工发消息或权限拦截触发，立刻中止投递（AC-06 D / P1-B1）
        if (!this.isGenerationValid(agentId, gen) || (this.permissionSeq.get(agentId) ?? 0) !== permSeqAtStart) {
          this.clearAgentTracking(agentId);
          await this.store.clearChain(agentId);
          return;
        }
        // P1-B1: 读取 SDK 会话引用的实时 pendingPermissions getter，出现待审权限则零 send 并清理链。
        if (hasPendingPermissions(null, session) || session.archivedAt) {
          this.clearAgentTracking(agentId);
          await this.store.clearChain(agentId);
          return;
        }

        if (snapshot.activeTurn || session.activeTurn || hasPendingPermissions(snapshot, session)) {
          await this.store.clearChain(agentId);
          return;
        }

        if (isAutoDetect && !settings.autoDetectUnknownTransient) {
          if (chain.sentCount > 0) {
            await this.transitionToExhausted(
              paseo,
              chain,
              settings,
              "配置热更新已关闭自动识别未知瞬态错误",
              matchedBy,
              sanitizedSummary,
            );
          } else {
            this.bumpGeneration(agentId);
            await this.store.saveChain({
              ...chain,
              pendingDispatch: null,
              status: "Idle",
              updatedAt: this.now().toISOString(),
            });
          }
          return;
        }

        // 二次核对双预算
        const autoMax = Math.min(settings.autoDetectMaxRetries, settings.maxRetries);
        if (chain.sentCount >= settings.maxRetries || (isAutoDetect && chain.autoDetectSentCount >= autoMax)) {
          await this.transitionToExhausted(
            paseo,
            chain,
            settings,
            "已达重试预算上限",
            matchedBy,
            sanitizedSummary,
          );
          return;
        }

        // 写前持久化 pendingDispatch，防止发出瞬间崩溃/失联导致跨重启漏记越限（AC-06 I）
        const attempt = chain.sentCount + 1;
        const messageId = `auto-retry-send:${chain.chainId}:${attempt}`;
        const pendingDispatch: PendingDispatch = {
          messageId,
          attempt,
          isAutoDetect,
          turnId,
          dispatchedAt: this.now().toISOString(),
        };
        chain = await this.store.saveChain({
          ...chain,
          pendingDispatch,
          updatedAt: this.now().toISOString(),
        });

        // P1-B1: saveChain 落盘让出后、send 前再次校验取消令牌与最新配置/角色/双预算
        const latestSettings = this.latestSettings ?? settings;
        const latestRoleEnabled = role === "subagent" ? latestSettings.enableSubagent : latestSettings.enableMainSession;
        if (!latestSettings.enabled || !latestRoleEnabled) {
          await this.store.saveChain({
            ...chain,
            pendingDispatch: null,
            status: "Idle",
            updatedAt: this.now().toISOString(),
          });
          return;
        }
        if (!this.isGenerationValid(agentId, gen) || (this.permissionSeq.get(agentId) ?? 0) !== permSeqAtStart) {
          this.clearAgentTracking(agentId);
          await this.store.clearChain(agentId);
          return;
        }
        // P1-B1: 读取 SDK 会话引用的实时 pendingPermissions getter，落盘后出现待审权限则零 send 并清理链。
        if (hasPendingPermissions(null, session) || session.archivedAt) {
          this.clearAgentTracking(agentId);
          await this.store.clearChain(agentId);
          return;
        }
        if (isAutoDetect && !latestSettings.autoDetectUnknownTransient) {
          if (chain.sentCount > 0) {
            await this.transitionToExhausted(
              paseo,
              { ...chain, pendingDispatch: null },
              latestSettings,
              "配置热更新已关闭自动识别未知瞬态错误",
              matchedBy,
              sanitizedSummary,
            );
          } else {
            this.bumpGeneration(agentId);
            await this.store.saveChain({
              ...chain,
              pendingDispatch: null,
              status: "Idle",
              updatedAt: this.now().toISOString(),
            });
          }
          return;
        }
        const latestAutoMax = Math.min(latestSettings.autoDetectMaxRetries, latestSettings.maxRetries);
        if (chain.sentCount >= latestSettings.maxRetries || (isAutoDetect && chain.autoDetectSentCount >= latestAutoMax)) {
          await this.transitionToExhausted(
            paseo,
            { ...chain, pendingDispatch: null },
            latestSettings,
            "已达重试预算上限",
            matchedBy,
            sanitizedSummary,
          );
          return;
        }

        const prompt = hasToolCall ? latestSettings.toolAwareRetryPrompt : latestSettings.retryPrompt;

        this.inFlightSelfSend.add(agentId);
        try {
          await session.send(prompt, {
            sourceAgentId: agentId,
            activeTurnBehavior: "queue",
            messageId,
          });
        } catch (err) {
          this.inFlightSelfSend.delete(agentId);
          const kind = classifySendError(err);
          if (kind === "session_gone") {
            await this.store.clearChain(agentId);
            return;
          }
          if (kind === "explicit_reject") {
            const errMsg = truncateSummary(sanitizeErrorText(err instanceof Error ? err.message : String(err)), 120);
            await this.transitionToExhausted(
              paseo,
              chain,
              latestSettings,
              `宿主明确拒绝续跑（${errMsg}）`,
              matchedBy,
              sanitizedSummary,
            );
            return;
          }

          // IPC 回执丢失 / 超时：先 refresh 再核实是否已激活或时间线已入队该 messageId（AC-06 H / P1-B4）
          const verifyRefreshed = await session.refresh().catch(() => null);
          const verifySnap = verifyRefreshed?.agent ?? session.current();
          const dispatch = await this.inspectDispatchInTimeline(session, verifySnap, messageId);

          if (dispatch.enqueued) {
            this.expectingOwnTurnBefore.add(agentId);
            this.recordSentMessageId(agentId, messageId);
            const committed: RetryChain = {
              ...chain,
              sentCount: Math.max(chain.sentCount, attempt),
              autoDetectSentCount: chain.autoDetectSentCount + (isAutoDetect ? 1 : 0),
              lastDispatchedMessageId: messageId,
              pendingDispatch: null,
              status: "Retrying",
              updatedAt: this.now().toISOString(),
            };
            await this.store.saveChain(committed);
            await this.appendStatusCard(session, committed, latestSettings, "Retrying", matchedBy, sanitizedSummary);
            return;
          }

          // 无法证实已入队：保守归账并立刻进入 Exhausted，禁止换新 messageId 盲目重发
          const exhaustedChain: RetryChain = {
            ...chain,
            sentCount: Math.max(chain.sentCount, attempt),
            autoDetectSentCount: chain.autoDetectSentCount + (isAutoDetect ? 1 : 0),
          };
          await this.transitionToExhausted(
            paseo,
            exhaustedChain,
            latestSettings,
            "投递结果未知，已停止自动重发",
            matchedBy,
            sanitizedSummary,
          );
          return;
        }
        this.inFlightSelfSend.delete(agentId);

        // 发送明确成功 -> 归账并清理 pendingDispatch
        this.expectingOwnTurnBefore.add(agentId);
        this.recordSentMessageId(agentId, messageId);
        const committed: RetryChain = {
          ...chain,
          sentCount: Math.max(chain.sentCount, attempt),
          autoDetectSentCount: chain.autoDetectSentCount + (isAutoDetect ? 1 : 0),
          lastDispatchedMessageId: messageId,
          pendingDispatch: null,
          status: "Retrying",
          updatedAt: this.now().toISOString(),
        };
        await this.store.saveChain(committed);
        await this.appendStatusCard(session, committed, latestSettings, "Retrying", matchedBy, sanitizedSummary);
      });
    });
  }

  /**
   * 插件重载 / Daemon 重启恢复（AC-06 E / AC-06 I）：
   * 1) 核实跨重启遗留的 pendingDispatch（已入队则归账转 Retrying，无法证实则保守归账转 Exhausted）；
   * 2) 处于 Probing/BackingOff/ReloadInterrupted 的活跃链置为 ReloadInterrupted，不自动重放旧定时；
   * 3) 若为曾发首通知的子 Agent 且尚未发过重载中断与终态通知，补发 1 次去重 [Auto-Retry 重载中断]。
   */
  async restore(paseo: PaseoServerLike): Promise<void> {
    if (this.disposed) return;
    const chains = await this.store.listChains();
    for (const rawChain of chains) {
      await this.store.withAgentLock(rawChain.agentId, async () => {
        if (this.disposed) return;
        let chain = await this.store.getChain(rawChain.agentId);
        if (!chain) return;

        const settings = await this.resolveLatestSettings();
        const session = paseo.agents.ref(chain.agentId);
        const refreshed = await session.refresh().catch(() => null);
        const snapshot = refreshed?.agent ?? session.current();

        if (!snapshot || snapshot.archivedAt || session.archivedAt) {
          await this.store.clearChain(chain.agentId);
          return;
        }

        const parentId = resolveParentAgentId(
          { id: chain.agentId, parentAgentId: chain.parentAgentId, labels: snapshot.labels },
          snapshot,
        );
        const role = resolveSessionRole({ labels: snapshot.labels }, snapshot, parentId);
        const roleEnabled = role === "subagent" ? settings.enableSubagent : settings.enableMainSession;
        const isInternalOrBg = Boolean(snapshot.background || snapshot.internal);
        const isDisabled = !settings.enabled || !roleEnabled;

        // 1) 核实 pendingDispatch
        if (chain.pendingDispatch) {
          const pending = chain.pendingDispatch;
          const dispatch = await this.inspectDispatchInTimeline(session, snapshot, pending.messageId);

          if (dispatch.enqueued) {
            if (isInternalOrBg) {
              this.clearAgentTracking(chain.agentId);
              await this.store.clearChain(chain.agentId);
              return;
            }
            chain = await this.store.saveChain({
              ...chain,
              sentCount: Math.max(chain.sentCount, pending.attempt),
              autoDetectSentCount: chain.autoDetectSentCount + (pending.isAutoDetect ? 1 : 0),
              lastDispatchedMessageId: pending.messageId,
              pendingDispatch: null,
              parentAgentId: role === "subagent" ? parentId : null,
              status: isDisabled ? "Idle" : "Retrying",
              updatedAt: this.now().toISOString(),
            });
            if (!isDisabled) {
              // P1-B4: 回填已恢复续跑 messageId，若该续跑回合尚无后续人工消息或回复，保留其自身 turn.before 不被清链。
              this.recordSentMessageId(chain.agentId, pending.messageId);
              if (!dispatch.hasSubsequentUserMessage && !dispatch.hasAssistantReply) {
                this.expectingOwnTurnBefore.add(chain.agentId);
                this.recoveredPendingTurn.set(chain.agentId, {
                  messageId: pending.messageId,
                  turnId: dispatch.turnId,
                });
              }
            }
            return;
          }

          if (isInternalOrBg) {
            await this.store.clearChain(chain.agentId);
            return;
          }
          if (isDisabled) {
            await this.store.saveChain({
              ...chain,
              sentCount: Math.max(chain.sentCount, pending.attempt),
              autoDetectSentCount: chain.autoDetectSentCount + (pending.isAutoDetect ? 1 : 0),
              pendingDispatch: null,
              parentAgentId: role === "subagent" ? parentId : null,
              status: "Idle",
              updatedAt: this.now().toISOString(),
            });
            return;
          }

          await this.transitionToExhausted(
            paseo,
            {
              ...chain,
              parentAgentId: role === "subagent" ? parentId : null,
              sentCount: Math.max(chain.sentCount, pending.attempt),
              autoDetectSentCount: chain.autoDetectSentCount + (pending.isAutoDetect ? 1 : 0),
            },
            settings,
            "重载前投递结果未知，已停止自动重发",
            "restore",
            "",
          );
          return;
        }

        if (isInternalOrBg) {
          this.clearAgentTracking(chain.agentId);
          await this.store.clearChain(chain.agentId);
          return;
        }
        if (isDisabled) {
          if (chain.status !== "Idle" && chain.status !== "Exhausted") {
            await this.store.saveChain({
              ...chain,
              pendingDispatch: null,
              parentAgentId: role === "subagent" ? parentId : null,
              status: "Idle",
              updatedAt: this.now().toISOString(),
            });
          }
          return;
        }

        // 若此前已落盘恢复为 Retrying 且携带 lastDispatchedMessageId，二次重载时继续回填内存标记防止自身 turn.before 清链。
        if (chain.status === "Retrying" && chain.lastDispatchedMessageId) {
          const dispatch = await this.inspectDispatchInTimeline(session, snapshot, chain.lastDispatchedMessageId);
          this.recordSentMessageId(chain.agentId, chain.lastDispatchedMessageId);
          if (dispatch.enqueued && !dispatch.hasSubsequentUserMessage && !dispatch.hasAssistantReply) {
            this.expectingOwnTurnBefore.add(chain.agentId);
            this.recoveredPendingTurn.set(chain.agentId, {
              messageId: chain.lastDispatchedMessageId,
              turnId: dispatch.turnId,
            });
          }
          return;
        }

        // 2) 中断等待态进入 ReloadInterrupted，不重放旧定时器
        if (
          chain.status === "Probing" ||
          chain.status === "BackingOff" ||
          chain.status === "ReloadInterrupted"
        ) {
          const wasReloadInterrupted = chain.status === "ReloadInterrupted";
          const nextChain: RetryChain = {
            ...chain,
            parentAgentId: role === "subagent" ? parentId : null,
            status: "ReloadInterrupted",
            updatedAt: this.now().toISOString(),
          };

          if (
            role === "subagent" &&
            nextChain.parentAgentId &&
            settings.notifyParentOnSubagentRetry &&
            nextChain.parentNotifiedStart &&
            !nextChain.parentNotifiedReloadInterrupt &&
            !nextChain.parentNotifiedFinal
          ) {
            const sent = await this.sendParentNotice(
              paseo,
              nextChain.parentAgentId,
              nextChain.agentId,
              `[Auto-Retry 重载中断] 子 Agent (${nextChain.agentId}) 在等待重试期间发生插件重载/重启，当前挂起重试已中断等待（已重试 ${nextChain.sentCount}/${settings.maxRetries} 次）。若后续新回合仍失败将沿用同链继续保护。`,
              `auto-retry-reload:${nextChain.chainId}`,
            );
            if (sent) {
              nextChain.parentNotifiedReloadInterrupt = true;
            }
          }

          await this.store.saveChain(nextChain);
          if (!wasReloadInterrupted) {
            await this.appendStatusCard(
              session,
              nextChain,
              settings,
              "ReloadInterrupted",
              nextChain.lastAttemptIsAutoDetect ? "auto-detect" : "restore",
              "",
            );
          }
        }
      });
    }
  }

  /**
   * 配置热更新联动（AC-09 / RULE-01 / RULE-02 / RULE-05）：
   * - 抢锁前同步更新 settingsVersion 与 latestSettings，总开关关闭时立即同步 bumpGeneration；
   * - 关闭总开关或对应角色开关 -> 取消挂起定时转 Idle（0 耗尽通知）；
   * - 仅对等待中的 Probing / BackingOff 链评估降限与 auto-detect 关闭，严禁对 Retrying 链提前报 Exhausted。
   */
  async onSettingsChanged(newSettings: AutoRetrySettings, paseo?: PaseoServerLike): Promise<void> {
    if (this.disposed) return;
    this.settingsVersion += 1;
    this.latestSettings = newSettings;
    if (!newSettings.enabled) {
      for (const agentId of new Set([...this.timers.keys(), ...this.generations.keys()])) {
        this.bumpGeneration(agentId);
      }
    }

    const chains = await this.store.listChains();
    for (const rawChain of chains) {
      await this.store.withAgentLock(rawChain.agentId, async () => {
        if (this.disposed) return;
        const chain = await this.store.getChain(rawChain.agentId);
        if (!chain || chain.status === "Idle" || chain.status === "Exhausted") return;

        const session = paseo?.agents.ref(chain.agentId);
        const snap = session?.current() ?? null;
        const parentId = resolveParentAgentId(
          { id: chain.agentId, parentAgentId: chain.parentAgentId, labels: snap?.labels },
          snap,
        );
        const role = resolveSessionRole({ labels: snap?.labels }, snap, parentId);
        const roleEnabled = role === "subagent" ? newSettings.enableSubagent : newSettings.enableMainSession;

        if (!newSettings.enabled || !roleEnabled) {
          this.bumpGeneration(chain.agentId);
          await this.store.saveChain({
            ...chain,
            status: "Idle",
            pendingDispatch: null,
            updatedAt: this.now().toISOString(),
          });
          return;
        }

        if (chain.status !== "Probing" && chain.status !== "BackingOff") {
          return;
        }

        if (chain.lastAttemptIsAutoDetect && !newSettings.autoDetectUnknownTransient) {
          if (chain.sentCount > 0) {
            if (paseo) {
              await this.transitionToExhausted(
                paseo,
                chain,
                newSettings,
                "配置热更新已关闭自动识别未知瞬态错误",
                "settings-hot-reload",
                "",
              );
            } else {
              this.bumpGeneration(chain.agentId);
              await this.store.saveChain({
                ...chain,
                status: "Exhausted",
                pendingDispatch: null,
                updatedAt: this.now().toISOString(),
              });
            }
          } else {
            this.bumpGeneration(chain.agentId);
            await this.store.saveChain({
              ...chain,
              status: "Idle",
              pendingDispatch: null,
              updatedAt: this.now().toISOString(),
            });
          }
          return;
        }

        const autoMax = Math.min(newSettings.autoDetectMaxRetries, newSettings.maxRetries);
        const overMax = chain.sentCount >= newSettings.maxRetries;
        const overAutoMax = Boolean(chain.lastAttemptIsAutoDetect && chain.autoDetectSentCount >= autoMax);

        if (overMax || overAutoMax) {
          if (paseo) {
            await this.transitionToExhausted(
              paseo,
              chain,
              newSettings,
              overAutoMax
                ? `配置热更新将自动识别上限调低至 ${autoMax}，当前已达上限`
                : `配置热更新将最大重试次数调低至 ${newSettings.maxRetries}，当前已达上限`,
              "settings-hot-reload",
              "",
            );
          } else {
            this.bumpGeneration(chain.agentId);
            await this.store.saveChain({
              ...chain,
              status: "Exhausted",
              pendingDispatch: null,
              updatedAt: this.now().toISOString(),
            });
          }
        }
      });
    }
  }

  /**
   * 卸载清理全部内存定时器并作废挂起异步回调。
   */
  dispose(): void {
    this.disposed = true;
    for (const [agentId, handle] of this.timers.entries()) {
      this.clearTimeoutFn(handle);
      this.generations.set(agentId, (this.generations.get(agentId) ?? 0) + 1);
    }
    this.timers.clear();
    this.expectingOwnTurnBefore.clear();
    this.recoveredPendingTurn.clear();
    this.sentMessageIds.clear();
  }
}
