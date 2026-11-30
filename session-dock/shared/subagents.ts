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

// 原因：定义可持久化的子 Agent 5 项核心 Token 用量结构；业务背景：供服务端 state.json 落盘、只读 RPC 与客户端缓存共用同一契约；影响范围：shared/subagents、server/state、server/hooks、client/agent-store。
export interface PersistedTokenUsage {
  contextWindowUsedTokens?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  outputTokens?: number;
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

// 原因：提取合法有限非负整数的 5 项 Token 字段并在至少有一项大于 0 时返回结果；业务背景：避免空对象或初始全 0 占位污染缓存与持久化记录；影响范围：服务端落盘与客户端缓存写入。
export function extractValidTokenUsage(
  usage: SubagentUsageLike | null | undefined,
): PersistedTokenUsage | null {
  // 原因：空用量对象直接返回 null 跳过写入；业务背景：防止空对象抹掉已有有效用量；影响范围：extractValidTokenUsage。
  if (!usage) return null;
  // 原因：分别清洗 5 项核心 Token 计数为有限非负整数；业务背景：统一前后端 Token 数值口径；影响范围：extractValidTokenUsage。
  const contextWindowUsedTokens = validNonNegTokenCount(usage.contextWindowUsedTokens);
  const inputTokens = validNonNegTokenCount(usage.inputTokens);
  const cachedInputTokens = validNonNegTokenCount(usage.cachedInputTokens);
  const cacheWriteInputTokens = validNonNegTokenCount(usage.cacheWriteInputTokens);
  const outputTokens = validNonNegTokenCount(usage.outputTokens);

  // 原因：确认至少存在 1 项大于 0 的有效用量，过滤初始全 0 占位；业务背景：不展示假 0 且不覆盖已有有效缓存；影响范围：extractValidTokenUsage。
  const hasPositive =
    (contextWindowUsedTokens !== null && contextWindowUsedTokens > 0) ||
    (inputTokens !== null && inputTokens > 0) ||
    (cachedInputTokens !== null && cachedInputTokens > 0) ||
    (cacheWriteInputTokens !== null && cacheWriteInputTokens > 0) ||
    (outputTokens !== null && outputTokens > 0);
  if (!hasPositive) return null;

  // 原因：仅序列化非空合法字段，保持 state.json 与内存对象紧凑；业务背景：避免写入 undefined 噪声键；影响范围：extractValidTokenUsage。
  const normalized: PersistedTokenUsage = {};
  if (contextWindowUsedTokens !== null) normalized.contextWindowUsedTokens = contextWindowUsedTokens;
  if (inputTokens !== null) normalized.inputTokens = inputTokens;
  if (cachedInputTokens !== null) normalized.cachedInputTokens = cachedInputTokens;
  if (cacheWriteInputTokens !== null) normalized.cacheWriteInputTokens = cacheWriteInputTokens;
  if (outputTokens !== null) normalized.outputTokens = outputTokens;
  return normalized;
}

// 原因：按多轮更新语义合并已有与最新有效 Token 用量；业务背景：流式仅更新 ctx 时保留上轮 I/O 明细，完整回合更新 I/O 时整体刷新避免新旧缓存混算；影响范围：服务端落盘与客户端缓存。
export function mergeTokenUsage(
  prev: PersistedTokenUsage | null | undefined,
  nextRaw: SubagentUsageLike | null | undefined,
): PersistedTokenUsage | null {
  // 原因：先抽取本次有效增量，若无效则原样保留旧缓存；业务背景：防止空快照或全 0 抹掉已有用量；影响范围：mergeTokenUsage。
  const next = extractValidTokenUsage(nextRaw);
  if (!next) return prev ?? null;
  if (!prev) return next;

  // 原因：判断本次更新是否携带 I/O 分项字段以区分流式 ctx 更新与完整回合结算；业务背景：保护缓存命中率计算口径一致；影响范围：mergeTokenUsage。
  const nextHasIo =
    next.inputTokens !== undefined ||
    next.cachedInputTokens !== undefined ||
    next.cacheWriteInputTokens !== undefined ||
    next.outputTokens !== undefined;

  if (nextHasIo) {
    // 原因：完整回合结算时采用新 I/O 组并允许缺失 ctx 回退旧值；业务背景：兼容部分仅含 I/O 字段的完成卡回填；影响范围：mergeTokenUsage。
    const merged: PersistedTokenUsage = { ...next };
    if (merged.contextWindowUsedTokens === undefined && prev.contextWindowUsedTokens !== undefined) {
      merged.contextWindowUsedTokens = prev.contextWindowUsedTokens;
    }
    return merged;
  }

  // 原因：仅收到流式 contextWindowUsedTokens 时更新 ctx 并保留已有 I/O 明细；业务背景：防止多轮执行中流式更新抹掉上轮明细；影响范围：mergeTokenUsage。
  return {
    ...prev,
    ...(next.contextWindowUsedTokens !== undefined
      ? { contextWindowUsedTokens: next.contextWindowUsedTokens }
      : {}),
  };
}

// 原因：比较两份持久化 Token 用量 5 字段是否完全相等；业务背景：用于客户端 recordUsage 去重避免无效通知与重复重渲染；影响范围：client/agent-store。
export function areTokenUsagesEqual(
  left: PersistedTokenUsage | null | undefined,
  right: PersistedTokenUsage | null | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.contextWindowUsedTokens === right.contextWindowUsedTokens &&
    left.inputTokens === right.inputTokens &&
    left.cachedInputTokens === right.cachedInputTokens &&
    left.cacheWriteInputTokens === right.cacheWriteInputTokens &&
    left.outputTokens === right.outputTokens
  );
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
