import { randomUUID } from "node:crypto";
import type { PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { AgentTimelineItem, JsonValue } from "@getpaseo/protocol/agent-types";
import {
  extractValidTokenUsage,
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

// 原因：定义 agent.archive.after 钩子事件入参结构；业务背景：子 Agent 归档时兜底抢救内存中残留的最后一次 lastUsage；影响范围：handleAgentArchiveAfter。
export interface ArchiveAfterEvent {
  agent: HookAgentLike;
  archivedAt: string;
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
// 原因：定义顶层主控角色 label 键名；业务背景：与 context-handoff 共用权威主/子角色标签；影响范围：isMainHandoffOrLeadAgent 与 handleAgentCreateAfter。
const MAIN_SESSION_ROLE_LABEL = "paseo.session-role";
// 原因：仅匹配手动 [led] 主控交接标题起始前缀（忽略大小写），不再凭无标签 [Handoff] 跳过；业务背景：防止无前缀子 Agent 自动接力被误判为主控；影响范围：isMainHandoffOrLeadAgent。
const MAIN_LEAD_TITLE_PREFIX_RE = /^\[led\]/i;
// 原因：匹配受派子 Agent 角色前缀（忽略大小写）；业务背景：拦截 [led] [rd] 等伪装前缀确保正常追踪；影响范围：isMainHandoffOrLeadAgent。
const SUBROLE_TITLE_PREFIX_RE = /^\[(?:rd|fe|qa|cr|easy|committee|advisor)\]/i;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 判断 Agent 是否为跨 Agent 创建的顶层主控交接或主控 Handoff 会话（不写入 dispatchedChildren，也不向父会话追加派发卡）。
 */
export function isMainHandoffOrLeadAgent(
  hookAgent: HookAgentLike,
  snapshot?: ServerAgentSnapshotLike | null,
): boolean {
  // 原因：优先读取刷新后 snapshot 的 paseo.session-role 标签；业务背景：确保刷新后的权威角色覆盖创建瞬时标签；影响范围：isMainHandoffOrLeadAgent。
  const snapRole = snapshot?.labels?.[MAIN_SESSION_ROLE_LABEL]?.trim().toLowerCase();
  // 原因：提取 hookAgent 的 paseo.session-role 标签作为回退；业务背景：兼容创建事件已携带权威标签的场景；影响范围：isMainHandoffOrLeadAgent。
  const hookRole = hookAgent.labels?.[MAIN_SESSION_ROLE_LABEL]?.trim().toLowerCase();
  // 原因：按 snapshot 优先顺序合并角色标签；业务背景：统一后续 main/subagent 分支判断；影响范围：isMainHandoffOrLeadAgent。
  const sessionRole = snapRole || hookRole || "";
  // 原因：显式标注为 subagent 时直接返回 false；业务背景：绝不过滤无前缀子 Agent 自动接力，必须写入 dispatchedChildren；影响范围：isMainHandoffOrLeadAgent。
  if (sessionRole === "subagent") return false;
  // 原因：显式标注为 main 时直接返回 true；业务背景：主控 Handoff/交接跳过 dispatchedChildren 与派发卡；影响范围：isMainHandoffOrLeadAgent。
  if (sessionRole === "main") return true;

  // 原因：无角色标签时优先读取刷新后 snapshot 标题并回退 hookAgent 标题；业务背景：以刷新后真实标题为唯一标题依据；影响范围：isMainHandoffOrLeadAgent。
  const rawTitle = snapshot?.title?.trim() || hookAgent.title?.trim() || "";
  // 原因：无 paseo.session-role 时仅当标题以 [led] 开头才进入主控判断，不再凭 [Handoff] 或 context-handoff.from-agent 跳过；业务背景：保护无标签无前缀子 Agent 接力；影响范围：isMainHandoffOrLeadAgent。
  if (!MAIN_LEAD_TITLE_PREFIX_RE.test(rawTitle)) return false;
  // 原因：剥离 [led] 前缀及前导空白以检查后续是否紧跟子角色前缀；业务背景：识别 [led] [rd] 伪装前缀；影响范围：isMainHandoffOrLeadAgent。
  const strippedAfterLead = rawTitle.replace(MAIN_LEAD_TITLE_PREFIX_RE, "").trimStart();
  // 原因：判定剥离 [led] 后是否以 [rd]/[fe]/[qa]/[cr]/[easy]/[committee]/[advisor] 开头；业务背景：防止子角色前缀逃逸追踪；影响范围：isMainHandoffOrLeadAgent。
  const hasSubrolePrefix = SUBROLE_TITLE_PREFIX_RE.test(strippedAfterLead);

  // 原因：仅当不含子角色前缀时才返回 true 跳过追踪，否则返回 false 写入 dispatchedChildren；业务背景：收紧主控过滤条件；影响范围：isMainHandoffOrLeadAgent。
  return !hasSubrolePrefix;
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

  // 原因：入口仅快判 helper 与显式 paseo.session-role=main 标签；业务背景：将基于 title 的判定延后到 refresh() 获取最新 snapshot 后，防止旧标题过早误滤；影响范围：handleAgentCreateAfter。
  const hookSessionRole = agent.labels?.[MAIN_SESSION_ROLE_LABEL]?.trim().toLowerCase();
  // 原因：内部 helper 或显式标注 main 的主控会话直接跳过，无需加锁与刷新；影响范围：handleAgentCreateAfter 入口。
  if (isIgnoredHelperAgent(agent) || hookSessionRole === "main") return;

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

    // 原因：在获取最新 childSnapshot 后统一复核已归档、helper 与主控/接力判定（refresh 失败时也以 agent 回退判断）；业务背景：保证以刷新后 title/labels 为准；影响范围：handleAgentCreateAfter。
    if (
      childSnapshot?.archivedAt ||
      isIgnoredHelperAgent(agent, childSnapshot) ||
      isMainHandoffOrLeadAgent(agent, childSnapshot)
    ) {
      // 原因：满足过滤条件时立即返回，不写入 dispatchedChildren 与派发卡；业务背景：阻断主控或已归档会话误登记；影响范围：handleAgentCreateAfter。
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

    // 原因：在回合结算拿到有效 Token 用量时同步持久化到 dispatchedChildren[childAgentId].lastUsage；业务背景：支撑归档与页面刷新后顶部派发卡通过只读 RPC 恢复用量；影响范围：handleAgentTurnAfter。
    const persistedUsage = extractValidTokenUsage({
      contextWindowUsedTokens: usedTokens,
      inputTokens,
      cachedInputTokens,
      cacheWriteInputTokens,
      outputTokens,
    });
    if (persistedUsage) {
      // 原因：严格只更新已由 create.after 登记的子会话用量，移除 fallbackMeta 建项逻辑；业务背景：防止带 parentAgentId 的主控交接会话首轮完成后被误写入 dispatchedChildren；影响范围：handleAgentTurnAfter。
      await deps.store.recordDispatchedChildUsage(agent.id, persistedUsage);
    }
  });
}

/**
 * 处理 `agent.archive.after` 事件：
 * 宿主无 `agent.archive.before` 钩子，因此在归档后瞬间尝试从内存快照抢救可能尚未落盘的有效 `lastUsage` 并持久化兜底。
 */
export async function handleAgentArchiveAfter(
  deps: SubagentHooksDeps,
  event: ArchiveAfterEvent,
  paseo: PaseoServerLike,
): Promise<void> {
  // 原因：忽略后台/内部 helper 会话，避免对辅助会话做多余读取与写盘；业务背景：与 create/turn 钩子保持一致边界；影响范围：handleAgentArchiveAfter。
  if (isIgnoredHelperAgent(event.agent)) return;

  await deps.store.withChildLock(event.agent.id, async () => {
    // 原因：直接读取当前内存会话快照与 lastUsage，不触发磁盘 refresh（Paseo 磁盘本不存 lastUsage）；业务背景：零额外磁盘 I/O 抢救归档前内存用量；影响范围：handleAgentArchiveAfter。
    const session = paseo.agents.ref(event.agent.id);
    const snapshot = session.current();
    const persistedUsage = extractValidTokenUsage(snapshot?.lastUsage ?? session.lastUsage);
    if (!persistedUsage) return;

    // 原因：过滤 helper 与顶层主控交接会话，仅持久化受派子 Agent 用量；业务背景：严守 dispatchedChildren 身份边界；影响范围：handleAgentArchiveAfter。
    if (
      isIgnoredHelperAgent(event.agent, snapshot) ||
      isMainHandoffOrLeadAgent(event.agent, snapshot)
    ) {
      return;
    }

    // 原因：严格只更新已登记在 dispatchedChildren 中的子会话用量，移除 fallbackMeta 补建逻辑；业务背景：防止未登记子会话在归档时被误写入 dispatchedChildren；影响范围：handleAgentArchiveAfter。
    await deps.store.recordDispatchedChildUsage(event.agent.id, persistedUsage);
  });
}
