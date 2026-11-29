/** Paseo 用于在 agent labels 中记录父 Agent ID 的标准键名。 */
export const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";

/** 兼容 AgentSnapshotPayload 与 PluginAgentSnapshot 的上下文用量结构。 */
export interface SubagentUsageLike {
  readonly inputTokens?: number | null;
  readonly cachedInputTokens?: number | null;
  readonly cacheWriteInputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly totalCostUsd?: number | null;
  readonly contextWindowMaxTokens?: number | null;
  readonly contextWindowUsedTokens?: number | null;
}

/** 供子 Agent 列表筛选、排序与展示使用的最小快照结构。 */
export interface SubagentSnapshotLike {
  readonly id: string;
  readonly workspaceId?: string;
  readonly title?: string | null;
  readonly provider: string;
  readonly model?: string | null;
  // 思考强度按有效值 -> 配置值 -> runtimeInfo 依次回退读取。
  readonly effectiveThinkingOptionId?: string | null;
  readonly thinkingOptionId?: string | null;
  readonly runtimeInfo?: { readonly thinkingOptionId?: string | null } | null;
  readonly status: "initializing" | "idle" | "running" | "error" | "closed";
  readonly requiresAttention?: boolean;
  readonly attentionReason?: "finished" | "error" | "permission" | null;
  readonly createdAt?: string;
  readonly updatedAt: string;
  readonly archivedAt?: string | null;
  readonly background?: boolean;
  readonly internal?: boolean;
  readonly parentAgentId?: string | null;
  readonly labels?: Readonly<Record<string, string>>;
  readonly lastUsage?: SubagentUsageLike | null;
}

export type SubagentStatusTone = "running" | "attention" | "error" | "idle";

export interface SubagentStatusMeta {
  readonly tone: SubagentStatusTone;
  readonly label: string;
  readonly pulse: boolean;
}

/** 解析子 Agent 归属的父 Agent ID（优先直接字段，其次标签字段）。 */
export function resolveParentAgentId(agent: Pick<SubagentSnapshotLike, "parentAgentId" | "labels">): string | null {
  const direct = agent.parentAgentId?.trim();
  if (direct) return direct;
  const fromLabel = agent.labels?.[PARENT_AGENT_ID_LABEL]?.trim();
  return fromLabel || null;
}

/** 判断 Agent 是否可作为挂载 Composer Pill 的宿主父会话（非归档、非后台、非内部且有工作区）。 */
export function isEligibleDockParent(
  agent: Pick<SubagentSnapshotLike, "archivedAt" | "background" | "internal" | "workspaceId">,
): boolean {
  return (
    !agent.archivedAt &&
    !agent.background &&
    !agent.internal &&
    Boolean(agent.workspaceId?.trim())
  );
}

/** 筛选归属指定父 Agent 的未归档、非 background 子 Agent。 */
export function filterSubagents<T extends SubagentSnapshotLike>(
  agents: readonly T[],
  parentAgentId: string,
): T[] {
  const targetParentId = parentAgentId.trim();
  if (!targetParentId) return [];

  return agents.filter((agent) => {
    if (agent.id === targetParentId) return false;
    if (agent.archivedAt) return false;
    if (agent.background) return false;
    return resolveParentAgentId(agent) === targetParentId;
  });
}

/** 计算状态排序权重：运行中/启动中/需关注(0) -> 异常(1) -> 空闲/已结束(2)。 */
export function getSubagentSortRank(
  agent: Pick<SubagentSnapshotLike, "status" | "requiresAttention">,
): number {
  if (agent.status === "running" || agent.status === "initializing" || Boolean(agent.requiresAttention)) {
    return 0;
  }
  if (agent.status === "error") {
    return 1;
  }
  return 2;
}

function parseTimestampMs(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/** 按状态优先级升序、最近更新时间倒序排列子 Agent。 */
export function sortSubagents<T extends SubagentSnapshotLike>(agents: readonly T[]): T[] {
  return [...agents].sort((left, right) => {
    const rankDiff = getSubagentSortRank(left) - getSubagentSortRank(right);
    if (rankDiff !== 0) return rankDiff;

    const timeDiff = parseTimestampMs(right.updatedAt) - parseTimestampMs(left.updatedAt);
    if (timeDiff !== 0) return timeDiff;

    return left.id.localeCompare(right.id);
  });
}

/** 组合筛选与排序，生成当前会话 Dock 展示列表。 */
export function getSubagentDockList<T extends SubagentSnapshotLike>(
  agents: readonly T[],
  parentAgentId: string,
): T[] {
  return sortSubagents(filterSubagents(agents, parentAgentId));
}

/** 提取已用上下文 token 数（优先 contextWindowUsedTokens，缺省时回退到输入/缓存/输出之和）。 */
export function getUsedContextTokens(lastUsage: SubagentUsageLike | null | undefined): number | null {
  if (!lastUsage) return null;

  if (
    typeof lastUsage.contextWindowUsedTokens === "number" &&
    Number.isFinite(lastUsage.contextWindowUsedTokens) &&
    lastUsage.contextWindowUsedTokens >= 0
  ) {
    return Math.round(lastUsage.contextWindowUsedTokens);
  }

  const hasFallback =
    typeof lastUsage.inputTokens === "number" ||
    typeof lastUsage.cachedInputTokens === "number" ||
    typeof lastUsage.outputTokens === "number";
  if (!hasFallback) return null;

  const total =
    (typeof lastUsage.inputTokens === "number" && Number.isFinite(lastUsage.inputTokens) ? lastUsage.inputTokens : 0) +
    (typeof lastUsage.cachedInputTokens === "number" && Number.isFinite(lastUsage.cachedInputTokens)
      ? lastUsage.cachedInputTokens
      : 0) +
    (typeof lastUsage.outputTokens === "number" && Number.isFinite(lastUsage.outputTokens) ? lastUsage.outputTokens : 0);

  return total >= 0 ? Math.round(total) : null;
}

/** 将已用 context token 数格式化为紧凑文本（如 512、12.4k、128k、1.2M）。 */
export function formatContextTokens(usageOrTokens: SubagentUsageLike | number | null | undefined): string {
  const tokens =
    typeof usageOrTokens === "number"
      ? Number.isFinite(usageOrTokens) && usageOrTokens >= 0
        ? Math.round(usageOrTokens)
        : null
      : getUsedContextTokens(usageOrTokens);

  if (tokens === null) return "";
  if (tokens < 1000) return `${tokens}`;
  if (tokens < 1_000_000) {
    const k = tokens / 1000;
    return tokens >= 100_000 ? `${Math.round(k)}k` : `${k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  const m = tokens / 1_000_000;
  return `${m.toFixed(1).replace(/\.0$/, "")}M`;
}

/** 将毫秒级耗时格式化为紧凑中文/英文文本（如 0s、<1s、45s、2m15s、1h5m）。 */
export function elapsedText(durationMs: number | null | undefined): string {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
    return "";
  }
  if (durationMs === 0) return "0s";
  if (durationMs < 1000) return "<1s";

  const totalSeconds = Math.floor(durationMs / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return seconds > 0 ? `${minutes}m${seconds}s` : `${minutes}m`;
  }

  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
}

/** 根据子 Agent 状态与时间戳计算展示用耗时文本（运行中按当前时间实时推进，已结束按起止时间差计算）。 */
export function getSubagentElapsedText(
  agent: Pick<SubagentSnapshotLike, "status" | "createdAt" | "updatedAt">,
  nowMs: number = Date.now(),
): string {
  const createdMs = agent.createdAt ? Date.parse(agent.createdAt) : Number.NaN;
  if (!Number.isFinite(createdMs)) return "";

  if (agent.status === "running" || agent.status === "initializing") {
    return elapsedText(Math.max(0, nowMs - createdMs));
  }

  const updatedMs = Date.parse(agent.updatedAt);
  if (!Number.isFinite(updatedMs) || updatedMs < createdMs) return "";
  return elapsedText(updatedMs - createdMs);
}

/** 格式化 provider/model 标签，避免重复拼接前缀。 */
export function formatProviderModel(agent: Pick<SubagentSnapshotLike, "provider" | "model">): string {
  const provider = agent.provider.trim();
  const model = agent.model?.trim() ?? "";
  if (model && provider && !model.startsWith(`${provider}/`)) {
    return `${provider}/${model}`;
  }
  return model || provider || "unknown";
}

/** 返回子 Agent 的展示标题（空标题时截取短 ID）。 */
export function getSubagentDisplayTitle(agent: Pick<SubagentSnapshotLike, "id" | "title">): string {
  const title = agent.title?.trim();
  return title || agent.id.slice(0, 8);
}

/** 返回状态圆点色调与中文状态说明。 */
export function getSubagentStatusMeta(
  agent: Pick<SubagentSnapshotLike, "status" | "requiresAttention" | "attentionReason">,
): SubagentStatusMeta {
  if (agent.status === "error" || agent.attentionReason === "error") {
    return { tone: "error", label: "失败", pulse: false };
  }
  if (agent.requiresAttention) {
    const label =
      agent.attentionReason === "permission"
        ? "待审批"
        : agent.attentionReason === "finished"
          ? "已完成"
          : "需关注";
    return {
      tone: "attention",
      label,
      pulse: true,
    };
  }
  if (agent.status === "running" || agent.status === "initializing") {
    return {
      tone: "running",
      label: agent.status === "initializing" ? "启动中" : "进行中",
      pulse: true,
    };
  }
  return {
    tone: "idle",
    label: "已完成",
    pulse: false,
  };
}

/** 组合状态文本与耗时标签（如 `进行中 · 1m20s` / `待审批` / `失败` / `已完成`）。 */
export function formatSubagentStatusWithElapsed(
  agent: Pick<SubagentSnapshotLike, "status" | "requiresAttention" | "attentionReason" | "createdAt" | "updatedAt">,
  nowMs: number = Date.now(),
): string {
  const meta = getSubagentStatusMeta(agent);
  const elapsed = getSubagentElapsedText(agent, nowMs);
  return elapsed ? `${meta.label} · ${elapsed}` : meta.label;
}

/** 仅允许对未归档的 idle 或 error 子 Agent 执行快捷归档。 */
export function canArchiveSubagent(
  agent: Pick<SubagentSnapshotLike, "status" | "archivedAt">,
): boolean {
  return !agent.archivedAt && (agent.status === "idle" || agent.status === "error");
}

export interface SubagentThinkingSource {
  readonly effectiveThinkingOptionId?: string | null;
  readonly thinkingOptionId?: string | null;
  readonly runtimeInfo?: { readonly thinkingOptionId?: string | null } | null;
  readonly thinkingOption?: string | null;
}

/** 读取子 Agent 思考强度（优先 effectiveThinkingOptionId，其次 thinkingOptionId、runtimeInfo.thinkingOptionId）。 */
export function getSubagentThinkingOption(agent: SubagentThinkingSource | null | undefined): string {
  if (!agent) return "";
  for (const candidate of [
    agent.effectiveThinkingOptionId,
    agent.thinkingOptionId,
    agent.runtimeInfo?.thinkingOptionId,
    agent.thinkingOption,
  ]) {
    const trimmed = typeof candidate === "string" ? candidate.trim() : "";
    if (trimmed) return trimmed;
  }
  return "";
}

/** 格式化模型与思考强度（如 `antigravity/gemini-4-hydrogen · high`）。 */
export function formatModelWithThinking(
  agent: Pick<SubagentSnapshotLike, "provider" | "model"> & SubagentThinkingSource,
): string {
  const model = formatProviderModel(agent);
  const thinking = getSubagentThinkingOption(agent);
  return thinking ? `${model} · ${thinking}` : model;
}

export interface SubagentTokenDetails {
  readonly contextText: string;
  readonly inputText: string;
  readonly outputText: string;
  readonly cacheText: string;
  readonly ioSummaryText: string;
  readonly fullText: string;
}

const SEPARATE_CACHE_PROVIDER_RE = /^(?:claude|anthropic|omp|agy|antigravity)(?:$|[-/:])/i;
const INCLUSIVE_CACHE_PROVIDER_RE = /^codex(?:$|[-/:])/i;

function validNonNegTokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

/**
 * 格式化子 Agent Token 明细（上下文 ctx、输入/输出、缓存命中率）：
 * - 对齐 turn-speed / token-ledger 口径区分 separate 与 inclusive；
 * - 当 cachedInputTokens > inputTokens 或 provider 为 claude/anthropic/omp/agy/antigravity 时按 separate（prompt = input + cacheWrite + cached）；
 * - 其余如 codex 按 inclusive（prompt = input + cacheWrite），命中率钳位 <= 100%；
 * - 缺失或初始占位 0 字段优雅省略，不显示假 0。
 */
export function getSubagentTokenDetails(
  usage: SubagentUsageLike | null | undefined,
  provider?: string | null,
): SubagentTokenDetails {
  if (!usage) {
    return {
      contextText: "",
      inputText: "",
      outputText: "",
      cacheText: "",
      ioSummaryText: "",
      fullText: "",
    };
  }

  const ctxRaw = validNonNegTokenCount(usage.contextWindowUsedTokens);
  const inputRaw = validNonNegTokenCount(usage.inputTokens);
  const cachedRaw = validNonNegTokenCount(usage.cachedInputTokens);
  const cacheWriteRaw = validNonNegTokenCount(usage.cacheWriteInputTokens);
  const outputRaw = validNonNegTokenCount(usage.outputTokens);

  const normalizedProvider = typeof provider === "string" ? provider.trim() : "";
  const isSeparate =
    (cachedRaw !== null && inputRaw !== null && cachedRaw > inputRaw) ||
    SEPARATE_CACHE_PROVIDER_RE.test(normalizedProvider) ||
    (!INCLUSIVE_CACHE_PROVIDER_RE.test(normalizedProvider) && cachedRaw !== null && inputRaw !== null && cachedRaw > inputRaw);

  let promptTokens: number | null = null;
  if (inputRaw !== null) {
    const cacheWrite = cacheWriteRaw ?? 0;
    const cached = cachedRaw ?? 0;
    promptTokens = isSeparate ? inputRaw + cacheWrite + cached : inputRaw + cacheWrite;
  }

  const contextText = ctxRaw !== null && ctxRaw > 0 ? `ctx ${formatContextTokens(ctxRaw)}` : "";
  const inputText = promptTokens !== null && promptTokens > 0 ? `入 ${formatContextTokens(promptTokens)}` : "";
  const outputText = outputRaw !== null && outputRaw > 0 ? `出 ${formatContextTokens(outputRaw)}` : "";
  const cacheText =
    cachedRaw !== null && cachedRaw > 0 && promptTokens !== null && promptTokens > 0
      ? `缓存 ${Math.round(Math.min(1, cachedRaw / promptTokens) * 100)}%`
      : "";

  const ioParts = [inputText, outputText, cacheText].filter(Boolean);
  const fullParts = [contextText, ...ioParts].filter(Boolean);

  return {
    contextText,
    inputText,
    outputText,
    cacheText,
    ioSummaryText: ioParts.join(" · "),
    fullText: fullParts.join(" · "),
  };
}
