import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { AgentTimelineItem, JsonValue } from "@getpaseo/protocol/agent-types";
import {
  buildFreshSessionPrompt,
  buildFreshSessionTitle,
  evaluateSessionHealth,
  isEligibleMainSession,
} from "../shared/health.ts";
import type { SessionFreshSettings } from "../shared/settings.ts";
import { FRESH_TIP_KIND, FRESH_TIP_VERSION } from "../shared/timeline.ts";

export interface SessionFreshTracker {
  lastTurnAtMs: Map<string, number>;
  mutedAgents: Set<string>;
  lastTippedTokens: Map<string, number>;
}

export function createTracker(): SessionFreshTracker {
  return {
    lastTurnAtMs: new Map(),
    mutedAgents: new Set(),
    lastTippedTokens: new Map(),
  };
}

/** 从时间线条目中提取最近一条非空助手文本结论（跳过插件项与纯空白）。 */
export function extractLastAssistantSnippet(
  entries: ReadonlyArray<{ item: AgentTimelineItem }>,
): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const item = entries[i]?.item;
    if (!item || item.type !== "assistant_message") continue;
    const text = typeof item.text === "string" ? item.text.trim() : "";
    if (text.length > 0) {
      return text;
    }
  }
  return null;
}

function parseTimestampMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** 回合结束后记录完成时间，并在高水位主会话按需插入紧凑时间线提醒卡片。 */
export async function handleTurnAfter(input: {
  paseo: PaseoApi;
  agent: PluginHookAgent;
  outcome: PluginTurnOutcome;
  settings: SessionFreshSettings;
  tracker: SessionFreshTracker;
  nowMs?: number;
}): Promise<void> {
  const { paseo, agent, outcome, settings, tracker } = input;
  const nowMs = input.nowMs ?? Date.now();
  tracker.lastTurnAtMs.set(agent.id, nowMs);

  if (!settings.enabled || !settings.showTimelineTip) return;
  if (outcome.kind !== "completed") return;
  if (tracker.mutedAgents.has(agent.id)) return;
  if (agent.background || agent.parentAgentId) return;

  const ref = paseo.agents.ref(agent.id);
  const refreshed = await ref.refresh().catch(() => null);
  const snap = refreshed?.agent ?? ref.current();
  if (!snap) return;
  if (!isEligibleMainSession(snap)) return;

  const contextTokens = snap.lastUsage?.contextWindowUsedTokens ?? 0;
  if (contextTokens < settings.staleContextTokens) return;

  // 节流：每增长至少 40K 才再次插入时间线卡片，避免刷屏。
  const prevTipped = tracker.lastTippedTokens.get(agent.id) ?? 0;
  if (prevTipped > 0 && contextTokens - prevTipped < 40_000) return;

  const evalResult = evaluateSessionHealth({
    contextTokens,
    idleMinutes: 0,
    settings,
    provider: snap.provider,
    model: snap.model,
    muted: false,
  });

  const reason =
    evalResult.reason ||
    `当前上下文已达 ${Math.round(contextTokens / 1000)}K，若本阶段已完成或准备切子问题，建议开新会话避免后续整段缓存重算。`;

  tracker.lastTippedTokens.set(agent.id, contextTokens);
  await ref.timeline.append({
    type: "plugin",
    id: `session-fresh-tip-${agent.id}-${nowMs}`,
    kind: FRESH_TIP_KIND,
    version: FRESH_TIP_VERSION,
    data: {
      sourceAgentId: agent.id,
      contextTokens,
      reason,
      estimatedRecalcUsd: evalResult.estimatedRecalcUsd,
    } as JsonValue,
  });
}

/** 计算单个会话的实时健康快照（零 LLM 开销）。 */
export async function getSessionHealth(input: {
  paseo: PaseoApi;
  agentId: string;
  settings: SessionFreshSettings;
  tracker: SessionFreshTracker;
  nowMs?: number;
}) {
  const { paseo, agentId, settings, tracker } = input;
  const nowMs = input.nowMs ?? Date.now();
  const ref = paseo.agents.ref(agentId);
  const refreshed = await ref.refresh().catch(() => null);
  const snap = refreshed?.agent ?? ref.current();

  if (!snap) {
    return {
      agentId,
      isMainSession: false,
      contextTokens: 0,
      maxTokens: null,
      lastTurnAtMs: null,
      idleMinutes: 0,
      status: "ok" as const,
      estimatedRecalcUsd: 0,
      muted: tracker.mutedAgents.has(agentId),
      reason: "",
    };
  }

  const isMainSession = isEligibleMainSession(snap);
  const contextTokens = snap.lastUsage?.contextWindowUsedTokens ?? 0;
  const maxTokens = snap.lastUsage?.contextWindowMaxTokens ?? null;
  const recordedMs = tracker.lastTurnAtMs.get(agentId) ?? null;
  const snapMs = parseTimestampMs(snap.updatedAt ?? snap.lastUserMessageAt);
  const lastTurnAtMs =
    recordedMs !== null && snapMs !== null
      ? Math.max(recordedMs, snapMs)
      : (recordedMs ?? snapMs);
  const idleMinutes = lastTurnAtMs !== null ? Math.max(0, (nowMs - lastTurnAtMs) / 60_000) : 0;
  const muted = tracker.mutedAgents.has(agentId);

  const health = isMainSession
    ? evaluateSessionHealth({
        contextTokens,
        idleMinutes,
        settings,
        provider: snap.provider,
        model: snap.model,
        muted,
      })
    : { status: "ok" as const, estimatedRecalcUsd: 0, reason: "" };

  return {
    agentId,
    isMainSession,
    contextTokens,
    maxTokens,
    lastTurnAtMs,
    idleMinutes: Math.round(idleMinutes * 10) / 10,
    status: health.status,
    estimatedRecalcUsd: health.estimatedRecalcUsd,
    muted,
    reason: health.reason,
  };
}

/** 在同工作区创建清爽新会话，可选携带上一轮精简结论与当前输入框草稿，并可选归档原会话。 */
export async function splitToFreshSession(input: {
  paseo: PaseoApi;
  sourceAgentId: string;
  draftPrompt?: string;
  includeSummary?: boolean;
  archiveSource?: boolean;
  customTitle?: string;
  settings: SessionFreshSettings;
}) {
  const { paseo, sourceAgentId, settings } = input;
  const sourceRef = paseo.agents.ref(sourceAgentId);
  const refreshed = await sourceRef.refresh().catch(() => null);
  const snap = refreshed?.agent ?? sourceRef.current();
  if (!snap) {
    throw new Error(`未找到源会话 ${sourceAgentId}`);
  }

  const includeSummary = input.includeSummary ?? settings.includeSummaryByDefault;
  const archiveSource = input.archiveSource ?? settings.archiveSourceByDefault;
  const draftPrompt = (input.draftPrompt ?? "").trim();

  let lastAssistantSnippet: string | null = null;
  if (includeSummary) {
    const page = await sourceRef.timeline
      .refetch({ direction: "tail", limit: 30, projection: "projected" })
      .catch(() => null);
    if (page?.entries) {
      lastAssistantSnippet = extractLastAssistantSnippet(page.entries);
    }
  }

  const prompt = buildFreshSessionPrompt({
    sourceTitle: snap.title ?? null,
    sourceAgentId,
    lastAssistantSnippet,
    draftPrompt,
    includeSummary,
  });

  const title = buildFreshSessionTitle(draftPrompt, snap.title ?? null, input.customTitle);
  const providerSpec = snap.model ? `${snap.provider}/${snap.model}` : snap.provider;
  const createConfig = {
    provider: providerSpec,
    ...(snap.currentModeId ? { modeId: snap.currentModeId } : {}),
    ...(snap.effectiveThinkingOptionId || snap.thinkingOptionId
      ? { thinkingOptionId: (snap.effectiveThinkingOptionId ?? snap.thinkingOptionId) as string }
      : {}),
  };

  const createOpts = {
    config: createConfig,
    title,
    labels: {
      "session-fresh.from-agent": sourceAgentId,
    },
    ...(prompt ? { prompt } : {}),
  };

  const created = snap.workspaceId
    ? await paseo.workspaces.ref(snap.workspaceId).agents.create(createOpts)
    : await paseo.agents.create({ ...createOpts, cwd: snap.cwd });

  let archivedSource = false;
  if (archiveSource) {
    try {
      await sourceRef.archive();
      archivedSource = true;
    } catch {
      archivedSource = false;
    }
  }

  return {
    newAgentId: created.id,
    workspaceId: snap.workspaceId ?? null,
    title,
    includedSummary: Boolean(includeSummary && lastAssistantSnippet),
    archivedSource,
  };
}
