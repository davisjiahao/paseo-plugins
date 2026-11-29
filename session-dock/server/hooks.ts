import { randomUUID } from "node:crypto";
import type { PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { AgentTimelineItem, JsonValue } from "@getpaseo/protocol/agent-types";
import {
  getSubagentThinkingOption,
  PARENT_AGENT_ID_LABEL,
  type SubagentUsageLike,
} from "../shared/subagents";
import {
  SUBAGENT_RESULT_KIND,
  SUBAGENT_RESULT_VERSION,
  SUBAGENT_TASK_KIND,
  SUBAGENT_TASK_VERSION,
} from "../shared/timeline";
import { redactSecrets } from "./redact";
import { SubagentDockStateStore } from "./state";

export interface ServerAgentSnapshotLike {
  id: string;
  provider: string;
  model?: string | null;
  effectiveThinkingOptionId?: string | null;
  thinkingOptionId?: string | null;
  runtimeInfo?: { readonly thinkingOptionId?: string | null } | null;
  title?: string | null;
  parentAgentId?: string | null;
  labels?: Readonly<Record<string, string>>;
  metadata?: Readonly<Record<string, JsonValue>>;
  lastUsage?: SubagentUsageLike | null;
  lastError?: string | null;
  createdAt?: string;
  updatedAt?: string;
  archivedAt?: string | null;
  activeTurn?: unknown;
  background?: boolean;
  internal?: boolean;
}

export interface TimelineEntryLike {
  item: AgentTimelineItem;
  turnId?: string;
  timestamp?: string;
}

export interface TimelinePageLike {
  entries: readonly TimelineEntryLike[];
}

export interface ServerAgentRefLike {
  readonly archivedAt: string | null;
  readonly activeTurn: unknown;
  readonly lastUsage: SubagentUsageLike | null;
  current(): ServerAgentSnapshotLike | null;
  refresh(): Promise<{ agent: ServerAgentSnapshotLike } | null>;
  timeline: {
    refetch(options?: {
      direction?: "tail" | "before" | "after";
      limit?: number;
      projection?: "projected" | "canonical";
      wholeTurns?: boolean;
    }): Promise<TimelinePageLike>;
    append(item: {
      type: "plugin";
      id: string;
      kind: string;
      version: number;
      data: JsonValue;
    }): Promise<unknown>;
  };
}

export interface PaseoServerLike {
  agents: {
    ref(id: string): ServerAgentRefLike;
  };
}

export type HookAgentLike = Pick<
  PluginHookAgent,
  "id" | "workspaceId" | "parentAgentId" | "provider" | "cwd" | "title" | "background" | "metadata"
> & {
  labels?: Readonly<Record<string, string>>;
  model?: string | null;
  effectiveThinkingOptionId?: string | null;
  thinkingOptionId?: string | null;
  runtimeInfo?: { readonly thinkingOptionId?: string | null } | null;
};

export interface CreateAfterEvent {
  agent: HookAgentLike;
}

export interface TurnBeforeEvent {
  agent: HookAgentLike;
  turnId: string | null;
}

export interface TurnAfterEvent {
  agent: HookAgentLike;
  turnId: string | null;
  outcome: PluginTurnOutcome;
}

export interface SubagentHooksDeps {
  store: SubagentDockStateStore;
  now?: () => Date;
  logger?: Pick<Console, "info" | "warn" | "error">;
  /** 仅在内存记录回合开始时间（ms），用于精确计算单轮耗时。 */
  turnStartTimes?: Map<string, number>;
}

const COMPACT_REENTRY_RE = /^\/compact(?:\s|$)/i;
const MAX_SUMMARY_CHARS = 450;
const MAX_TURN_START_CACHE = 500;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 判断 Agent 是否为后台任务或内部辅助会话（如 observatory insight、Handoff writer），此类会话不展示派发/汇报卡。
 */
export function isIgnoredHelperAgent(
  hookAgent: HookAgentLike,
  snapshot?: ServerAgentSnapshotLike | null,
): boolean {
  if (hookAgent.background || snapshot?.background || snapshot?.internal) return true;

  const title = (snapshot?.title ?? hookAgent.title ?? "").trim().toLowerCase();
  if (title.startsWith("[handoff writer]")) return true;

  if (hookAgent.metadata?.["observatory.role"] === "insight") return true;
  if (hookAgent.labels?.["observatory.role"] === "insight") return true;
  if (snapshot?.labels?.["observatory.role"] === "insight") return true;
  if (snapshot?.metadata?.["observatory.role"] === "insight") return true;

  return false;
}

/**
 * 解析子 Agent 归属的父 Agent ID（优先读取 parentAgentId，其次回退到 labels["paseo.parent-agent-id"]）。
 */
export function resolveHookParentAgentId(
  hookAgent: Pick<HookAgentLike, "id" | "parentAgentId" | "labels">,
  snapshot?: Pick<ServerAgentSnapshotLike, "parentAgentId" | "labels"> | null,
): string | null {
  const candidates = [
    hookAgent.parentAgentId,
    snapshot?.parentAgentId,
    hookAgent.labels?.[PARENT_AGENT_ID_LABEL],
    snapshot?.labels?.[PARENT_AGENT_ID_LABEL],
  ];
  for (const candidate of candidates) {
    const trimmed = typeof candidate === "string" ? candidate.trim() : "";
    if (trimmed && trimmed !== hookAgent.id) {
      return trimmed;
    }
  }
  return null;
}

/**
 * 与 context-handoff 保持一致的 /compact 回合判定，避免将压缩回合误汇报为子任务结果。
 */
export function isCompactionTurn(
  entries: ReadonlyArray<{ turnId?: string; item: AgentTimelineItem }>,
  turnId: string,
): boolean {
  return entries.some(
    ({ turnId: rowTurnId, item }) =>
      rowTurnId === turnId &&
      (item.type === "compaction" ||
        (item.type === "user_message" &&
          typeof item.text === "string" &&
          COMPACT_REENTRY_RE.test(item.text.trimStart()))),
  );
}

/**
 * 先对文本执行凭据脱敏，再归一化换行并截断至 <= 450 字符，防止在截断处破坏脱敏匹配。
 */
export function sanitizeAndTruncateSummary(rawText: string, maxChars: number = MAX_SUMMARY_CHARS): string {
  const redacted = redactSecrets(rawText)
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!redacted) return "";
  if (redacted.length <= maxChars) return redacted;
  if (maxChars <= 1) return redacted.slice(0, maxChars);

  return `${redacted.slice(0, maxChars - 1).trimEnd()}…`;
}

function extractTurnSummary(
  entries: readonly TimelineEntryLike[],
  turnId: string,
  outcome: Extract<PluginTurnOutcome, { kind: "completed" | "failed" }>,
  snapshot: ServerAgentSnapshotLike,
): string {
  const turnEntries = entries.filter((entry) => entry.turnId === turnId);

  if (outcome.kind === "failed") {
    const errorItem = [...turnEntries]
      .reverse()
      .find((entry) => entry.item.type === "error" && typeof entry.item.message === "string" && entry.item.message.trim());
    const assistantItem = [...turnEntries]
      .reverse()
      .find(
        (entry) =>
          entry.item.type === "assistant_message" && typeof entry.item.text === "string" && entry.item.text.trim(),
      );
    const raw =
      outcome.error.message?.trim() ||
      (errorItem?.item.type === "error" ? errorItem.item.message : "") ||
      snapshot.lastError?.trim() ||
      (assistantItem?.item.type === "assistant_message" ? assistantItem.item.text : "") ||
      "子 Agent 执行失败";
    return sanitizeAndTruncateSummary(raw) || "子 Agent 执行失败";
  }

  const lastTurnAssistant = [...turnEntries]
    .reverse()
    .find(
      (entry) =>
        entry.item.type === "assistant_message" && typeof entry.item.text === "string" && entry.item.text.trim(),
    );
  if (lastTurnAssistant?.item.type === "assistant_message") {
    return sanitizeAndTruncateSummary(lastTurnAssistant.item.text) || "已完成回合";
  }

  const lastAnyAssistant = [...entries]
    .reverse()
    .find(
      (entry) =>
        entry.item.type === "assistant_message" && typeof entry.item.text === "string" && entry.item.text.trim(),
    );
  if (lastAnyAssistant?.item.type === "assistant_message") {
    return sanitizeAndTruncateSummary(lastAnyAssistant.item.text) || "已完成回合";
  }

  return "已完成回合（无文本输出）";
}

function recordTurnStartTime(
  cache: Map<string, number> | undefined,
  agentId: string,
  turnId: string | null,
  startedAtMs: number,
): void {
  if (!cache) return;
  if (cache.size >= MAX_TURN_START_CACHE) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  if (turnId) {
    cache.set(`${agentId}:${turnId}`, startedAtMs);
  }
  cache.set(agentId, startedAtMs);
}

function consumeTurnDurationMs(
  cache: Map<string, number> | undefined,
  agentId: string,
  turnId: string,
  turnEntries: readonly TimelineEntryLike[],
  snapshot: ServerAgentSnapshotLike,
  now: Date,
  hasExplicitNow: boolean,
): number | undefined {
  const nowMs = now.getTime();
  if (cache) {
    const byTurnKey = `${agentId}:${turnId}`;
    const startMs = cache.get(byTurnKey) ?? cache.get(agentId);
    cache.delete(byTurnKey);
    cache.delete(agentId);
    if (typeof startMs === "number" && Number.isFinite(startMs) && nowMs >= startMs) {
      return nowMs - startMs;
    }
  }

  const parsedEntryTimes = turnEntries
    .map((entry) => (entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN))
    .filter((ms) => Number.isFinite(ms));
  if (parsedEntryTimes.length >= 2) {
    const first = parsedEntryTimes[0]!;
    const last = parsedEntryTimes[parsedEntryTimes.length - 1]!;
    if (last > first) {
      return last - first;
    }
  }
  if (parsedEntryTimes.length >= 1) {
    const first = parsedEntryTimes[0]!;
    if (hasExplicitNow && nowMs >= first) {
      return nowMs - first;
    }
  }

  if (snapshot.createdAt) {
    const createdMs = Date.parse(snapshot.createdAt);
    const updatedMs = snapshot.updatedAt ? Date.parse(snapshot.updatedAt) : nowMs;
    const endMs = Number.isFinite(updatedMs) ? updatedMs : nowMs;
    if (Number.isFinite(createdMs) && endMs >= createdMs) {
      return endMs - createdMs;
    }
  }

  return undefined;
}

/**
 * 记录子 Agent 回合开始时间戳，辅助计算精确的单轮执行耗时。
 */
export function handleAgentTurnBefore(deps: SubagentHooksDeps, event: TurnBeforeEvent): void {
  if (isIgnoredHelperAgent(event.agent)) return;
  const nowMs = (deps.now ? deps.now() : new Date()).getTime();
  recordTurnStartTime(deps.turnStartTimes, event.agent.id, event.turnId, nowMs);
}

/**
 * 处理 `agent.create.after` 事件：
 * 识别新创建的非 background/非内部 helper 子 Agent，校验父会话未归档后，向父会话时间线追加派发卡片（按 childAgentId 幂等防重）。
 */
export async function handleAgentCreateAfter(
  deps: SubagentHooksDeps,
  event: CreateAfterEvent,
  paseo: PaseoServerLike,
): Promise<void> {
  const logger = deps.logger ?? console;
  const now = deps.now ? deps.now() : new Date();
  const { agent } = event;

  if (isIgnoredHelperAgent(agent)) return;

  await deps.store.withChildLock(agent.id, async () => {
    if (await deps.store.hasDispatchedTask(agent.id)) return;

    let childSnapshot: ServerAgentSnapshotLike | null = null;
    try {
      const childSession = paseo.agents.ref(agent.id);
      const refreshed = await childSession.refresh();
      childSnapshot = refreshed?.agent ?? childSession.current();
    } catch (error) {
      logger.warn(`[subagent-dock] 刷新新创建子 Agent ${agent.id} 失败:`, errorText(error));
    }

    if (childSnapshot && (childSnapshot.archivedAt || isIgnoredHelperAgent(agent, childSnapshot))) {
      return;
    }

    const parentId = resolveHookParentAgentId(agent, childSnapshot);
    if (!parentId) return;

    const parentSession = paseo.agents.ref(parentId);
    const parentRefreshed = await parentSession.refresh();
    const parentSnap = parentRefreshed?.agent ?? parentSession.current();
    if (!parentSnap || parentSnap.archivedAt || parentSession.archivedAt) return;

    const title = (childSnapshot?.title ?? agent.title ?? "").trim() || agent.id.slice(0, 8);
    const provider = (childSnapshot?.provider ?? agent.provider).trim() || "unknown";
    const model = childSnapshot?.model?.trim() || agent.model?.trim() || undefined;
    const thinkingOption =
      getSubagentThinkingOption(childSnapshot) || getSubagentThinkingOption(agent) || undefined;
    const createdAt = childSnapshot?.createdAt || now.toISOString();

    const data: Record<string, JsonValue> = {
      childAgentId: agent.id,
      title,
      provider,
      createdAt,
    };
    if (model) {
      data.model = model;
    }
    if (thinkingOption) {
      data.thinkingOption = thinkingOption;
    }

    await parentSession.timeline.append({
      type: "plugin",
      id: randomUUID(),
      kind: SUBAGENT_TASK_KIND,
      version: SUBAGENT_TASK_VERSION,
      data,
    });

    await deps.store.markDispatchedTask(agent.id, parentId, createdAt);
  });
}

/**
 * 处理 `agent.turn.after` 事件：
 * 在子 Agent 回合完成或失败后，校验状态并过滤 /compact 回合，提取脱敏摘要后向父会话时间线追加结束汇报卡片。
 */
export async function handleAgentTurnAfter(
  deps: SubagentHooksDeps,
  event: TurnAfterEvent,
  paseo: PaseoServerLike,
): Promise<void> {
  const now = deps.now ? deps.now() : new Date();
  const { agent, turnId, outcome } = event;

  if (!turnId) return;
  if (outcome.kind !== "completed" && outcome.kind !== "failed") return;
  if (isIgnoredHelperAgent(agent)) return;

  await deps.store.withChildLock(agent.id, async () => {
    if (await deps.store.hasReportedTurn(agent.id, turnId)) return;

    const session = paseo.agents.ref(agent.id);
    const refreshed = await session.refresh();
    const snapshot = refreshed?.agent ?? session.current();
    if (!snapshot) return;
    if (isIgnoredHelperAgent(agent, snapshot)) return;

    const parentId = resolveHookParentAgentId(agent, snapshot);
    if (!parentId) return;

    // 确认子 Agent 当前未归档且没有进行中的新回合。
    if (snapshot.archivedAt || snapshot.activeTurn || session.archivedAt || session.activeTurn) {
      return;
    }

    const tailPage = await session.timeline.refetch({
      direction: "tail",
      limit: 1,
      wholeTurns: true,
    });
    if (tailPage.entries.at(-1)?.turnId !== turnId) return;
    if (session.archivedAt || session.activeTurn) return;

    // 跳过 /compact 自动压缩回合，避免污染父会话时间线。
    if (isCompactionTurn(tailPage.entries, turnId)) return;

    const parentSession = paseo.agents.ref(parentId);
    const parentRefreshed = await parentSession.refresh();
    const parentSnap = parentRefreshed?.agent ?? parentSession.current();
    if (!parentSnap || parentSnap.archivedAt || parentSession.archivedAt) return;

    const turnEntries = tailPage.entries.filter((entry) => entry.turnId === turnId);
    const summary = extractTurnSummary(tailPage.entries, turnId, outcome, snapshot);

    const usage = snapshot.lastUsage ?? session.lastUsage;
    const validCount = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isFinite(value) && value >= 0
        ? Math.round(value)
        : undefined;

    const usedTokens = validCount(usage?.contextWindowUsedTokens);
    const inputTokens = validCount(usage?.inputTokens);
    const cachedInputTokens = validCount(usage?.cachedInputTokens);
    const cacheWriteInputTokens = validCount(usage?.cacheWriteInputTokens);
    const outputTokens = validCount(usage?.outputTokens);

    const durationMs = consumeTurnDurationMs(
      deps.turnStartTimes,
      agent.id,
      turnId,
      turnEntries,
      snapshot,
      now,
      Boolean(deps.now),
    );

    const title = (snapshot.title ?? agent.title ?? "").trim() || agent.id.slice(0, 8);
    const provider = (snapshot.provider || agent.provider).trim() || "unknown";
    const model = snapshot.model?.trim() || agent.model?.trim() || undefined;
    const thinkingOption =
      getSubagentThinkingOption(snapshot) || getSubagentThinkingOption(agent) || undefined;
    const finishedAt = now.toISOString();
    const status: "completed" | "failed" = outcome.kind === "failed" ? "failed" : "completed";

    const data: Record<string, JsonValue> = {
      childAgentId: agent.id,
      title,
      provider,
      status,
      summary,
      finishedAt,
    };
    if (model) {
      data.model = model;
    }
    if (thinkingOption) {
      data.thinkingOption = thinkingOption;
    }
    if (usedTokens !== undefined) {
      data.usedTokens = usedTokens;
    }
    if (inputTokens !== undefined) {
      data.inputTokens = inputTokens;
    }
    if (cachedInputTokens !== undefined) {
      data.cachedInputTokens = cachedInputTokens;
    }
    if (cacheWriteInputTokens !== undefined) {
      data.cacheWriteInputTokens = cacheWriteInputTokens;
    }
    if (outputTokens !== undefined) {
      data.outputTokens = outputTokens;
    }
    if (durationMs !== undefined) {
      data.durationMs = Math.max(0, Math.round(durationMs));
    }

    await parentSession.timeline.append({
      type: "plugin",
      id: randomUUID(),
      kind: SUBAGENT_RESULT_KIND,
      version: SUBAGENT_RESULT_VERSION,
      data,
    });

    await deps.store.markReportedTurn(agent.id, turnId, {
      parentAgentId: parentId,
      status,
      finishedAt,
    });
  });
}
