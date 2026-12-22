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
  // 原因：补充主会话最近用户消息时间与活跃回合字段，供本轮耗时追踪与页面重载空闲回退计算；业务背景：Dock 顶栏展示主会话本轮/总耗时；影响范围：shared/subagents、client/agent-store、client/web。
  readonly lastUserMessageAt?: string | null;
  readonly activeTurn?: {
    readonly turnId?: string | null;
    readonly startedAt?: string | null;
  } | null;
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

/** 筛选归属指定父 Agent 的活跃子 Agent，正常完成态自动从 Dock 列表移除。 */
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
    // 原因：完成态子会话不再占用当前会话 Dock，失败/待审批等需要关注的 idle 保留；业务背景：恢复「完成后自动隐藏」约定，避免历史子任务长期堆积。
    const completed =
      agent.status === "closed" ||
      (agent.status === "idle" && (!agent.requiresAttention || agent.attentionReason === "finished"));
    if (completed) return false;
    return resolveParentAgentId(agent) === targetParentId;
  });
}

// 原因：定义子 Agent 排序附加选项，允许调用方透传活跃高危告警/阻塞子 Agent ID 集合；业务背景：实现「待审批/高危告警 -> 运行中 -> 失败 -> 已结束」四档排序；影响范围：getSubagentSortRank、sortSubagents、getSubagentDockList。
export interface SubagentSortOptions {
  readonly alertAgentIds?: ReadonlySet<string>;
}

/** 计算状态排序权重：待审批/高危告警(0) -> 运行中/启动中(1) -> 失败(2) -> 已结束(3)。 */
export function getSubagentSortRank(
  // 原因：在排序入参类型中补齐 attentionReason 字段，使状态分档可直接区分 permission 与 finished/error；业务背景：防止带未读完成提醒的已完成子 Agent 误进 Rank 0；影响范围：getSubagentSortRank。
  agent: Pick<SubagentSnapshotLike, "status" | "requiresAttention" | "attentionReason"> & {
    readonly id?: string;
  },
  options?: SubagentSortOptions,
): number {
  // 原因：仅将待审批/未标明为 finished 或 error 的需关注及命中高危告警集合的子 Agent 放入 Rank 0；业务背景：确保待审批与高危阻塞优先于运行中，且不把已完成未读提醒或失败误顶到最前；影响范围：子 Agent 列表排序。
  const needsNonTerminalAttention =
    Boolean(agent.requiresAttention) &&
    agent.attentionReason !== "finished" &&
    agent.attentionReason !== "error";
  // 原因：命中活跃高危告警/阻塞集合的子 Agent 同样归入 Rank 0 置顶处理；业务背景：与待审批同档并按更新时间倒序排列；影响范围：getSubagentSortRank。
  const hasActiveAlert = Boolean(agent.id && options?.alertAgentIds?.has(agent.id));
  if (needsNonTerminalAttention || hasActiveAlert) {
    return 0;
  }
  // 原因：将进行中与启动中子 Agent 归入 Rank 1，排在待审批/高危告警之后、失败与已结束之前；业务背景：保证活跃任务紧随告警之后展示；影响范围：子 Agent 列表排序。
  if (agent.status === "running" || agent.status === "initializing") {
    return 1;
  }
  // 原因：将明确失败的子 Agent（status 或 attentionReason 为 error）归入 Rank 2，排在运行中之后、已结束之前；业务背景：按用户确认的「待审批/高危告警 -> 运行中 -> 失败 -> 已结束」排序；影响范围：子 Agent 列表排序。
  if (agent.status === "error" || agent.attentionReason === "error") {
    return 2;
  }
  // 原因：其余终态（含 idle/closed 及带 finished 未读提醒的已完成任务）统一归入 Rank 3 垫底；业务背景：避免已完成任务压过运行中或失败任务；影响范围：子 Agent 列表排序。
  return 3;
}

function parseTimestampMs(iso: string | undefined | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

// 原因：优先使用 updatedAt 参与同状态倒序排序，缺失或非法时安全回退到 createdAt；业务背景：确保无 updatedAt 快照也能稳定按时间倒序排列；影响范围：sortSubagents。
function getSubagentSortTimestampMs(
  agent: Pick<SubagentSnapshotLike, "updatedAt" | "createdAt">,
): number {
  const updatedMs = parseTimestampMs(agent.updatedAt);
  if (updatedMs > 0) return updatedMs;
  return parseTimestampMs(agent.createdAt);
}

/** 按状态优先级升序（待审批/高危告警 -> 运行中 -> 失败 -> 已结束）、最近更新时间倒序排列子 Agent。 */
export function sortSubagents<T extends SubagentSnapshotLike>(
  agents: readonly T[],
  options?: SubagentSortOptions,
): T[] {
  return [...agents].sort((left, right) => {
    const rankDiff = getSubagentSortRank(left, options) - getSubagentSortRank(right, options);
    if (rankDiff !== 0) return rankDiff;

    const timeDiff = getSubagentSortTimestampMs(right) - getSubagentSortTimestampMs(left);
    if (timeDiff !== 0) return timeDiff;

    return left.id.localeCompare(right.id);
  });
}

/** 组合筛选与排序，生成当前会话 Dock 展示列表。 */
export function getSubagentDockList<T extends SubagentSnapshotLike>(
  agents: readonly T[],
  parentAgentId: string,
  options?: SubagentSortOptions,
): T[] {
  return sortSubagents(filterSubagents(agents, parentAgentId), options);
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

// 原因：匹配常见内置/宿主 provider 首段前缀，供紧凑模型展示剥离冗余 provider/ 段；业务背景：用户明确微调 2——子行 .sd-model 省略 provider 前缀并在 title 保留完整 provider/model；影响范围：formatCompactModelName、client/web.ts。
const KNOWN_MODEL_PROVIDER_PREFIX_RE =
  /^(?:antigravity|agy|codex|claude|anthropic|pi|omp|openai|google|gemini-cli)\//i;

/** 返回省略首段 provider/ 前缀的紧凑模型名，用于子行视觉降噪（完整值仍通过 formatProviderModel 保留在 title）。 */
export function formatCompactModelName(agent: Pick<SubagentSnapshotLike, "provider" | "model">): string {
  const provider = agent.provider.trim();
  const model = agent.model?.trim() ?? "";
  if (!model) {
    return provider || "unknown";
  }
  if (provider && model.toLowerCase().startsWith(`${provider.toLowerCase()}/`)) {
    const stripped = model.slice(provider.length + 1).trim();
    if (stripped) return stripped;
  }
  if (KNOWN_MODEL_PROVIDER_PREFIX_RE.test(model)) {
    const stripped = model.replace(KNOWN_MODEL_PROVIDER_PREFIX_RE, "").trim();
    if (stripped) return stripped;
  }
  return model;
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

// 原因：定义按 agentId 追踪的活跃/末轮回合计时快照，记录最新观测快照时间、已结算旧回合标识与待纠偏消息时间；业务背景：修复 CR P1-1 乱序回放改写冻结耗时与 CR P1-2 旧 activeTurn 残留压过新回合；影响范围：shared/subagents、client/agent-store、client/web。
export interface AgentTurnTimingRecord {
  readonly turnId: string | null;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
  readonly lastUserMessageAtMs: number | null;
  readonly active: boolean;
  // 原因：记录状态机已接收的最新快照 updatedAt 毫秒值用于拦截乱序旧帧；业务背景：CR P1-1 单调新鲜度保护；影响范围：updateAgentTurnTiming。
  readonly lastSnapshotUpdatedAtMs?: number | null;
  // 原因：记录最近一次已结算回合的 turnId，用于重入 running 时识别滞留旧 activeTurn；业务背景：CR P1-2 旧 activeTurn 识别；影响范围：updateAgentTurnTiming。
  readonly settledTurnId?: string | null;
  // 原因：记录最近一次已结算回合的起点毫秒值，用于无 turnId 或同起点滞留 activeTurn 识别；业务背景：CR P1-2 旧 activeTurn 识别；影响范围：updateAgentTurnTiming。
  readonly settledStartedAtMs?: number | null;
  // 原因：记录当前活跃回合内已被判定为滞留旧回合的 turnId，待权威新 activeTurn 到达再接管；业务背景：CR P1-2 持续滞留旧 activeTurn 期间保持新回合起点；影响范围：updateAgentTurnTiming。
  readonly ignoredStaleTurnId?: string | null;
  // 原因：记录当前活跃回合内已被判定为滞留旧回合的起点毫秒值；业务背景：CR P1-2 持续滞留旧 activeTurn 期间保持新回合起点；影响范围：updateAgentTurnTiming。
  readonly ignoredStaleTurnStartedAtMs?: number | null;
  // 原因：记录持续 running 期间在旧 activeTurn 尚未清空时观测到的更新用户消息时间，供后续 activeTurn 变为 null 时纠正起点而不误伤同回合 steer；业务背景：CR P1-2 持续 running 同帧旧 activeTurn 与新消息边界；影响范围：updateAgentTurnTiming。
  readonly pendingUserMessageAtMs?: number | null;
}

// 原因：判断 Agent 状态是否属于运行中活跃态；业务背景：统一状态机与快照新鲜度判定的活跃态口径；影响范围：shared/subagents。
function isActiveAgentStatus(status: string | null | undefined): boolean {
  // 原因：仅将 running 与 initializing 视为活跃执行态；业务背景：与既有计时逻辑保持一致；影响范围：isStaleAgentSnapshot、updateAgentTurnTiming、getMainSessionTurnElapsedText。
  return status === "running" || status === "initializing";
}

// 原因：规范化提取快照中的 activeTurn.turnId，去除空白并返回 string 或 null；业务背景：避免空串干扰回合标识比对；影响范围：isStaleAgentSnapshot、updateAgentTurnTiming。
function normalizeActiveTurnId(
  activeTurn: SubagentSnapshotLike["activeTurn"],
): string | null {
  // 原因：仅当 turnId 为非空字符串时返回去空白结果；业务背景：防御异常快照字段；影响范围：shared/subagents。
  return typeof activeTurn?.turnId === "string" && activeTurn.turnId.trim()
    ? activeTurn.turnId.trim()
    : null;
}

// 原因：计算两个可选毫秒时间戳的高水位值，确保比较基准单调不回退；业务背景：消除回拨结算后前快照 updatedAt 低于状态机 lastSnapshotUpdatedAtMs 导致的重放漏放；影响范围：isSameTurnTerminalTransition、isStaleAgentSnapshot。
function maxOptionalTimestampMs(
  a: number | null | undefined,
  b: number | null | undefined,
): number | null {
  const hasA = typeof a === "number" && Number.isFinite(a);
  const hasB = typeof b === "number" && Number.isFinite(b);
  if (hasA && hasB) return Math.max(a, b);
  if (hasA) return a;
  if (hasB) return b;
  return null;
}

// 原因：判断新快照是否属于当前活跃回合的明确终态结算跃迁（活跃 -> 非活跃、未命中已忽略滞留旧回合、已有消息时间时未倒退且未缺省、明确匹配当前有效回合身份）；业务背景：统一入口层 isStaleAgentSnapshot 与计时层 updateAgentTurnTiming 对回拨终态的裁决口径，修复组合边界场景 2 并杜绝展示快照/用量与计时状态机脑裂；影响范围：isStaleAgentSnapshot、updateAgentTurnTiming。
export function isSameTurnTerminalTransition(
  prev:
    | Pick<SubagentSnapshotLike, "status" | "updatedAt" | "lastUserMessageAt" | "activeTurn">
    | null
    | undefined,
  next: Pick<SubagentSnapshotLike, "status" | "updatedAt" | "lastUserMessageAt" | "activeTurn">,
  prevTurnTiming?: AgentTurnTimingRecord | null,
): boolean {
  // 原因：存在计时状态机记录时优先以状态机活跃态为准，无计时记录时回退前快照 status；业务背景：统一入口与计时层活跃态口径；影响范围：isSameTurnTerminalTransition。
  const prevIsActive = prevTurnTiming ? prevTurnTiming.active : isActiveAgentStatus(prev?.status);
  // 原因：判定新到达快照是否属于活跃态；业务背景：终态结算跃迁要求目标态为非活跃态；影响范围：isSameTurnTerminalTransition。
  const nextIsActive = isActiveAgentStatus(next.status);
  // 原因：仅允许由活跃态（running/initializing）跃迁到非活跃终态（idle/error/closed）；业务背景：避免放行非活跃态回退或活跃态乱序；影响范围：isSameTurnTerminalTransition。
  if (!prevIsActive || nextIsActive) {
    return false;
  }

  // 原因：提取新快照的回合标识、起点与用户消息时间；业务背景：用于比对滞留旧回合忽略表、消息新鲜度与当前有效回合身份；影响范围：isSameTurnTerminalTransition。
  const nextTurnId = normalizeActiveTurnId(next.activeTurn);
  const nextTurnStartedAtMs = parseOptionalTimestampMs(next.activeTurn?.startedAt);
  const nextLastUserMessageAtMs = parseOptionalTimestampMs(next.lastUserMessageAt);

  // 原因：若状态机已标记当前活跃回合须忽略某滞留旧回合（如暂定重入期间残留的旧 A），凡命中该被忽略旧回合的终态帧一律拒收；业务背景：修复组合边界场景 2，防止旧 A 的 idle 被误认为当前暂定新回合的终态；影响范围：isSameTurnTerminalTransition。
  const ignoredTurnId = prevTurnTiming?.ignoredStaleTurnId ?? null;
  const ignoredTurnStartedAtMs = prevTurnTiming?.ignoredStaleTurnStartedAtMs ?? null;
  const matchesIgnoredStaleTurn =
    (nextTurnId !== null && ignoredTurnId !== null && nextTurnId === ignoredTurnId) ||
    (nextTurnStartedAtMs !== null &&
      ignoredTurnStartedAtMs !== null &&
      nextTurnStartedAtMs === ignoredTurnStartedAtMs);
  if (matchesIgnoredStaleTurn) {
    return false;
  }

  // 原因：汇总前快照与状态机已观测到的最新用户消息时间高水位；业务背景：在回拨终态路径下严防消息时间倒退或缺失的旧终态混入；影响范围：isSameTurnTerminalTransition。
  const prevLastUserMessageAtMs = maxOptionalTimestampMs(
    parseOptionalTimestampMs(prev?.lastUserMessageAt),
    prevTurnTiming?.lastUserMessageAtMs,
  );
  // 原因：当当前状态已持有用户消息时间时，回拨终态若缺省 lastUserMessageAt 或携带更早消息时间，均无法排除其属于更早旧回合，必须拒绝；业务背景：修复组合边界场景 2 无消息时间旧终态误收并继续拦截旧回合 idle A；影响范围：isSameTurnTerminalTransition。
  if (prevLastUserMessageAtMs !== null) {
    if (nextLastUserMessageAtMs === null || nextLastUserMessageAtMs < prevLastUserMessageAtMs) {
      return false;
    }
  }

  // 原因：存在计时状态机记录时，当前有效回合身份严格以 prevTurnTiming.turnId / prevTurnTiming.startedAtMs 为准，绝不回读 prev.activeTurn 中可能滞留的旧回合；无计时记录时再回退原始快照 activeTurn；业务背景：防止暂定重入期间原始 prev.activeTurn 残留旧 A 触发误匹配；影响范围：isSameTurnTerminalTransition。
  const prevTurnId = prevTurnTiming
    ? prevTurnTiming.turnId
    : normalizeActiveTurnId(prev?.activeTurn);
  const prevTurnStartedAtMs = prevTurnTiming
    ? prevTurnTiming.startedAtMs
    : parseOptionalTimestampMs(prev?.activeTurn?.startedAt);

  // 原因：当双方都存在 turnId 时先核对回合标识是否一致或冲突；业务背景：精确区分同回合 B 与旧回合 A；影响范围：isSameTurnTerminalTransition。
  const hasBothTurnIds = prevTurnId !== null && nextTurnId !== null;
  const turnIdMatches = hasBothTurnIds && prevTurnId === nextTurnId;
  const turnIdConflicts = hasBothTurnIds && prevTurnId !== nextTurnId;
  // 原因：当双方都存在 startedAt 时核对回合起点是否一致或冲突，兼容无 turnId 仅带 startedAt 的回合；业务背景：避免不同回合误匹配；影响范围：isSameTurnTerminalTransition。
  const hasBothStartTimes = prevTurnStartedAtMs !== null && nextTurnStartedAtMs !== null;
  const startTimeMatches = hasBothStartTimes && prevTurnStartedAtMs === nextTurnStartedAtMs;
  const startTimeConflicts = hasBothStartTimes && prevTurnStartedAtMs !== nextTurnStartedAtMs;
  // 原因：仅在 turnId 与 startedAt 均无冲突且至少有一项明确匹配时，才确认属于同一活跃回合的终态帧；业务背景：确保不放过 activeTurn=null 或旧回合 A 的迟到 idle；影响范围：isSameTurnTerminalTransition。
  return !turnIdConflicts && !startTimeConflicts && (turnIdMatches || startTimeMatches);
}

// 原因：比较同一 Agent 已接收最新快照、当前回合计时记录与新到达快照的新鲜度，统一以高水位时间戳和有效回合身份拦截乱序旧帧与已结算重放，并共享放行当前活跃回合的明确终态结算帧；业务背景：修复定向复核组合边界 1/2，确保展示快照、Token 用量与回合计时服从同一权威裁决杜绝脑裂；影响范围：index.client.tsx、client/agent-store.ts、shared/subagents.ts。
export function isStaleAgentSnapshot(
  prev:
    | Pick<SubagentSnapshotLike, "status" | "updatedAt" | "lastUserMessageAt" | "activeTurn">
    | null
    | undefined,
  next: Pick<SubagentSnapshotLike, "status" | "updatedAt" | "lastUserMessageAt" | "activeTurn">,
  prevTurnTiming?: AgentTurnTimingRecord | null,
): boolean {
  // 原因：尚无历史快照且无历史计时记录时首个快照必为有效快照；业务背景：冷启动首次写入放行；影响范围：isStaleAgentSnapshot。
  if (!prev && !prevTurnTiming) return false;
  // 原因：将比较基准提升为前快照 updatedAt 与状态机 lastSnapshotUpdatedAtMs 的高水位，避免回拨结算后前快照 updatedAt 低于高水位而漏放旧 running 重放；业务背景：修复组合边界场景 1（124.999s 回拨结算后重放 125s running B）；影响范围：isStaleAgentSnapshot。
  const prevUpdatedMs = parseOptionalTimestampMs(prev?.updatedAt);
  const effectivePrevUpdatedAtMs = maxOptionalTimestampMs(
    prevUpdatedMs,
    prevTurnTiming?.lastSnapshotUpdatedAtMs,
  );
  // 原因：解析新到达快照 updatedAt 毫秒时间戳；业务背景：用于与高水位时间戳比对新旧；影响范围：isStaleAgentSnapshot。
  const nextUpdatedMs = parseOptionalTimestampMs(next.updatedAt);
  // 原因：汇总前快照与状态机的用户消息时间高水位；业务背景：用于识别旧回合消息倒退与新回合消息推进；影响范围：isStaleAgentSnapshot。
  const prevLastUserMs = maxOptionalTimestampMs(
    parseOptionalTimestampMs(prev?.lastUserMessageAt),
    prevTurnTiming?.lastUserMessageAtMs,
  );
  // 原因：解析新快照 lastUserMessageAt 毫秒时间戳；业务背景：辅助识别消息时间倒退或新回合进入；影响范围：isStaleAgentSnapshot。
  const nextLastUserMs = parseOptionalTimestampMs(next.lastUserMessageAt);
  // 原因：优先采用计时状态机权威活跃态与有效回合身份，缺失状态机记录时回退前快照字段；业务背景：保证展示层与计时层使用同一有效回合口径；影响范围：isStaleAgentSnapshot。
  const prevIsActive = prevTurnTiming ? prevTurnTiming.active : isActiveAgentStatus(prev?.status);
  const nextIsActive = isActiveAgentStatus(next.status);
  const nextTurnId = normalizeActiveTurnId(next.activeTurn);
  const prevTurnStartMs = prevTurnTiming
    ? prevTurnTiming.startedAtMs
    : parseOptionalTimestampMs(prev?.activeTurn?.startedAt);
  const nextTurnStartMs = parseOptionalTimestampMs(next.activeTurn?.startedAt);

  // 原因：当存在合法高水位 updatedAt 且新快照也具合法 updatedAt 时，按高水位执行单调新鲜度与已结算重放裁决；业务背景：修复场景 1/2 组合边界并保留同回合轻微回拨终态及下一回合进入路径；影响范围：isStaleAgentSnapshot。
  if (effectivePrevUpdatedAtMs !== null && nextUpdatedMs !== null) {
    if (nextUpdatedMs < effectivePrevUpdatedAtMs) {
      // 原因：同回合终态结算帧允许轻微时钟回拨，透传 prevTurnTiming 以阻断已忽略滞留旧回合与无消息时间旧终态；业务背景：CR P1-1 与场景 2 组合边界修复；影响范围：isStaleAgentSnapshot。
      if (isSameTurnTerminalTransition(prev, next, prevTurnTiming)) {
        return false;
      }
      return true;
    }
    // 原因：等于高水位时间戳时允许合法前向跃迁（如 running -> idle 结算或真正下一回合进入），但拦下消息倒退、活跃起点倒退及已结算同回合重放；业务背景：修复场景 1（回拨结算后 125s 重放命中高水位 125s）与同时间戳乱序保护；影响范围：isStaleAgentSnapshot。
    if (nextUpdatedMs === effectivePrevUpdatedAtMs) {
      // 原因：同高水位时间戳下若新快照携带严格更早的用户消息时间则必为旧快照；业务背景：防止旧回合消息覆盖新回合；影响范围：isStaleAgentSnapshot。
      if (prevLastUserMs !== null && nextLastUserMs !== null && nextLastUserMs < prevLastUserMs) {
        return true;
      }

      // 原因：同高水位时间戳下均处于活跃态但新快照活跃起点严格早于当前有效活跃回合时判定为旧快照；业务背景：防同毫秒乱序旧 running 覆盖新回合；影响范围：isStaleAgentSnapshot。
      if (
        prevIsActive &&
        nextIsActive &&
        prevTurnStartMs !== null &&
        nextTurnStartMs !== null &&
        nextTurnStartMs < prevTurnStartMs
      ) {
        return true;
      }

      // 原因：同高水位时间戳下由非活跃已结算态回到活跃态时，区分已结算同回合重放与真正下一回合（新 activeTurn 或更新/预登记用户消息）；业务背景：修复组合边界场景 1，保留 idle/3s/outputTokens=99 且不阻断真正下一回合；影响范围：isStaleAgentSnapshot。
      if (!prevIsActive && nextIsActive) {
        // 原因：提取已结算回合身份（优先 prevTurnTiming.settledTurnId/settledStartedAtMs，其次 prevTurnTiming.turnId/startedAtMs 或前快照 activeTurn）；业务背景：精准识别刚刚结算的旧回合；影响范围：isStaleAgentSnapshot。
        const settledTurnId =
          prevTurnTiming?.settledTurnId ??
          prevTurnTiming?.turnId ??
          normalizeActiveTurnId(prev?.activeTurn);
        const settledStartedAtMs =
          prevTurnTiming?.settledStartedAtMs ??
          prevTurnTiming?.startedAtMs ??
          parseOptionalTimestampMs(prev?.activeTurn?.startedAt);
        // 原因：判断新活跃帧携带的 activeTurn 是否与已结算回合相同；业务背景：识别回拨结算后的同回合 running 重放；影响范围：isStaleAgentSnapshot。
        const matchesSettledActiveTurn =
          (nextTurnId !== null && settledTurnId !== null && nextTurnId === settledTurnId) ||
          (nextTurnStartMs !== null &&
            settledStartedAtMs !== null &&
            nextTurnStartMs === settledStartedAtMs);
        // 原因：判断新活跃帧是否携带严格更新的用户消息时间；业务背景：放行新用户消息触发的下一回合进入；影响范围：isStaleAgentSnapshot。
        const hasNewerUserMsg =
          nextLastUserMs !== null &&
          (prevLastUserMs !== null
            ? nextLastUserMs > prevLastUserMs
            : settledStartedAtMs !== null
              ? nextLastUserMs > settledStartedAtMs
              : nextLastUserMs > effectivePrevUpdatedAtMs);
        // 原因：判断前序非活跃态是否已预登记晚于已结算起点的待消费新用户消息时间；业务背景：兼容新消息先在 idle 到达、滞留旧 A 的 running 紧随其后同毫秒到达的合法重入；影响范围：isStaleAgentSnapshot。
        const hasPendingNewUserMsg =
          prevTurnTiming?.pendingUserMessageAtMs != null &&
          (settledStartedAtMs === null ||
            prevTurnTiming.pendingUserMessageAtMs > settledStartedAtMs) &&
          (nextLastUserMs === null || nextLastUserMs >= prevTurnTiming.pendingUserMessageAtMs);
        // 原因：携已结算旧回合身份且既无更新消息也无晚于已结算点的预登记消息时，直接判定为过期重放拒收；业务背景：消除组合边界场景 1 脑裂；影响范围：isStaleAgentSnapshot。
        if (matchesSettledActiveTurn && !hasNewerUserMsg && !hasPendingNewUserMsg) {
          return true;
        }
        // 原因：确认是否属于明确区分于已结算回合的真正下一回合（新 turnId 或严格更晚的回合起点）；业务背景：确保同毫秒切入新 activeTurn C 时不被旧起点兜底误拦；影响范围：isStaleAgentSnapshot。
        const isDistinctNewTurn =
          (nextTurnId !== null && settledTurnId !== null && nextTurnId !== settledTurnId) ||
          (nextTurnStartMs !== null &&
            settledStartedAtMs !== null &&
            nextTurnStartMs > settledStartedAtMs);
        // 原因：对非明确新回合且起点不晚于高水位、同时无新消息信号的活跃帧维持同毫秒旧重放防护；业务背景：兼容未携带 prevTurnTiming 的既有同毫秒旧重放测试；影响范围：isStaleAgentSnapshot。
        if (
          !isDistinctNewTurn &&
          nextTurnStartMs !== null &&
          nextTurnStartMs <= effectivePrevUpdatedAtMs &&
          !hasNewerUserMsg &&
          !hasPendingNewUserMsg
        ) {
          return true;
        }
      }
    }
    return false;
  }

  // 原因：任一方缺失合法 updatedAt 时，若用户消息时间明显倒退仍判定为旧快照，其余情况放行以免破坏异常时间戳兜底结算；业务背景：兼容 invalid updatedAt 的兜底单测；影响范围：isStaleAgentSnapshot。
  if (prevLastUserMs !== null && nextLastUserMs !== null && nextLastUserMs < prevLastUserMs) {
    return true;
  }
  return false;
}

// 原因：定义主会话顶栏统一展示指标视图，聚合本轮/总耗时、Token 文案与悬停提示；业务背景：供 client/web.ts 渲染 .sd-main-metrics 及单测直接校验；影响范围：shared/subagents、client/web。
export interface MainSessionMetrics {
  readonly turnElapsedText: string;
  readonly totalElapsedText: string;
  readonly elapsedSummaryText: string;
  readonly tokenText: string;
  readonly tokenParts: readonly string[];
  readonly tooltipText: string;
  readonly isRunning: boolean;
}

// 原因：安全解析可选 ISO 时间戳为毫秒数，非法或空值返回 null；业务背景：避免 NaN 污染耗时计算；影响范围：updateAgentTurnTiming、getMainSessionTurnElapsedText。
function parseOptionalTimestampMs(iso: string | null | undefined): number | null {
  if (typeof iso !== "string") return null;
  const trimmed = iso.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

// 原因：根据最新主会话快照推进或冻结单轮回合计时记录，内置单调快照新鲜度防护、滞留旧 activeTurn 跳过与同回合 steer 保护；业务背景：修复 CR P1-1 乱序回放与 CR P1-2 新回合起点被旧 activeTurn 压过；影响范围：client/agent-store 与 shared/subagents。
export function updateAgentTurnTiming(
  prev: AgentTurnTimingRecord | null | undefined,
  agent: Pick<
    SubagentSnapshotLike,
    "status" | "createdAt" | "updatedAt" | "lastUserMessageAt" | "activeTurn"
  >,
  nowMs: number = Date.now(),
): AgentTurnTimingRecord | null {
  // 原因：解析当前快照活跃态与各候选时间字段；业务背景：统一驱动状态机判断与回退；影响范围：updateAgentTurnTiming。
  const isActive = isActiveAgentStatus(agent.status);
  // 原因：提取规范化后的当前 activeTurnId；业务背景：识别新回合、滞留旧回合与同回合更新；影响范围：updateAgentTurnTiming。
  const activeTurnId = normalizeActiveTurnId(agent.activeTurn);
  // 原因：解析当前快照 activeTurn.startedAt 毫秒值；业务背景：作为权威回合起点候选；影响范围：updateAgentTurnTiming。
  const activeTurnStartedAtMs = parseOptionalTimestampMs(agent.activeTurn?.startedAt);
  // 原因：解析当前快照 lastUserMessageAt 毫秒值；业务背景：用于识别新回合消息与滞留旧 activeTurn 回退；影响范围：updateAgentTurnTiming。
  const lastUserMessageAtMs = parseOptionalTimestampMs(agent.lastUserMessageAt);
  // 原因：解析会话创建时间毫秒值；业务背景：作为缺省回合起点最终回退；影响范围：updateAgentTurnTiming。
  const createdAtMs = parseOptionalTimestampMs(agent.createdAt);
  // 原因：解析当前快照更新时间毫秒值；业务背景：用于单调新鲜度校验与空闲结算终点；影响范围：updateAgentTurnTiming。
  const updatedAtMs = parseOptionalTimestampMs(agent.updatedAt);

  // 原因：纯函数层先拒绝严格早于已观测快照 updatedAt（但放行同回合终态轻微时钟回拨结算）或用户消息时间倒退的乱序旧快照；业务背景：修复 CR P1-1 旧 running 重开已冻结回合、旧 idle 误结算新 running 及同回合 -1ms 终态被误拦截；影响范围：updateAgentTurnTiming。
  if (prev) {
    const prevSnapshotUpdatedAtMs = prev.lastSnapshotUpdatedAtMs ?? null;
    // 原因：复用共享同回合终态跃迁条件并透传当前计时状态机记录 prev，确保计时层与入口层共享滞留旧回合忽略表与无消息时间回拨终态拦截口径；业务背景：修复 CR P1-1 残留与定向复核场景 2 组合边界；影响范围：updateAgentTurnTiming。
    const sameTurnTerminal = isSameTurnTerminalTransition(null, agent, prev);
    // 原因：当已有合法快照时间且新快照 updatedAt 严格更早、且不属于同回合终态结算时直接忽略并返回原记录；业务背景：阻止乱序旧帧倒退计时状态机，同时放行同回合轻微时钟回拨结算；影响范围：updateAgentTurnTiming。
    if (
      prevSnapshotUpdatedAtMs !== null &&
      updatedAtMs !== null &&
      updatedAtMs < prevSnapshotUpdatedAtMs &&
      !sameTurnTerminal
    ) {
      return prev;
    }
    // 原因：若新快照携带严格早于已记录消息时间的旧 lastUserMessageAt，则同样判定为过期旧快照；业务背景：兜底无 updatedAt 或同时间戳乱序帧；影响范围：updateAgentTurnTiming。
    if (
      prev.lastUserMessageAtMs !== null &&
      lastUserMessageAtMs !== null &&
      lastUserMessageAtMs < prev.lastUserMessageAtMs
    ) {
      return prev;
    }
  }

  // 原因：辅助计算最新观测快照时间戳，保证单调不回退；业务背景：持续维护 lastSnapshotUpdatedAtMs 供后续乱序校验；影响范围：updateAgentTurnTiming。
  const nextSnapshotUpdatedAtMs =
    updatedAtMs !== null && prev?.lastSnapshotUpdatedAtMs != null
      ? Math.max(prev.lastSnapshotUpdatedAtMs, updatedAtMs)
      : (updatedAtMs ?? prev?.lastSnapshotUpdatedAtMs ?? null);

  if (isActive) {
    // 原因：无前序记录时的冷启动活跃态初始化，按 activeTurn.startedAt -> lastUserMessageAt -> createdAt 回退；业务背景：首次同步即存在 running 主会话；影响范围：updateAgentTurnTiming。
    if (!prev) {
      const startedAtMs = activeTurnStartedAtMs ?? lastUserMessageAtMs ?? createdAtMs;
      // 原因：无任何合法时间字段时返回 null 让顶栏优雅隐藏耗时；业务背景：避免假 0 占位；影响范围：updateAgentTurnTiming。
      if (startedAtMs === null) return null;
      // 原因：若冷启动 running 同帧已携带 activeTurn.startedAt（无论是否有 turnId）且观测到晚于起点的用户消息时间，先暂存待后续 activeTurn 清空时按需纠偏而不改动当前起点；业务背景：修复 CR P1-2 残留（含仅提供 startedAt 无 turnId 的持续 running 边界）；影响范围：updateAgentTurnTiming。
      const initialPendingUserMsgMs =
        activeTurnStartedAtMs !== null &&
        lastUserMessageAtMs !== null &&
        lastUserMessageAtMs > activeTurnStartedAtMs
          ? lastUserMessageAtMs
          : null;
      return {
        // 原因：记录初始活跃回合标识（无 turnId 时为 null）；业务背景：供后续同回合比对与切换判断；影响范围：updateAgentTurnTiming。
        turnId: activeTurnId,
        // 原因：锁定冷启动活跃回合起点毫秒值；业务背景：作为本轮耗时计算基准；影响范围：updateAgentTurnTiming。
        startedAtMs,
        // 原因：活跃态尚未结束，终点保持为 null；业务背景：区分运行中与已冻结记录；影响范围：updateAgentTurnTiming。
        endedAtMs: null,
        // 原因：同步记录当前快照携带的用户消息时间；业务背景：供后续新回合与乱序判定；影响范围：updateAgentTurnTiming。
        lastUserMessageAtMs,
        // 原因：标记当前处于运行中活跃态；业务背景：驱动每秒重绘与状态机分支；影响范围：updateAgentTurnTiming。
        active: true,
        // 原因：持久化单调不回退的最新快照时间戳；业务背景：CR P1-1 乱序防护；影响范围：updateAgentTurnTiming。
        lastSnapshotUpdatedAtMs: nextSnapshotUpdatedAtMs,
        // 原因：冷启动尚无已结算旧回合标识；业务背景：初始化已结算元数据；影响范围：updateAgentTurnTiming。
        settledTurnId: null,
        // 原因：冷启动尚无已结算旧回合起点；业务背景：初始化已结算元数据；影响范围：updateAgentTurnTiming。
        settledStartedAtMs: null,
        // 原因：冷启动尚无需要忽略的滞留旧回合标识；业务背景：初始化滞留旧回合元数据；影响范围：updateAgentTurnTiming。
        ignoredStaleTurnId: null,
        // 原因：冷启动尚无需要忽略的滞留旧回合起点；业务背景：初始化滞留旧回合元数据；影响范围：updateAgentTurnTiming。
        ignoredStaleTurnStartedAtMs: null,
        // 原因：暂存冷启动已见到的更新用户消息时间，供后续 activeTurn 清空时纠偏；业务背景：CR P1-2 持续 running 纠偏；影响范围：updateAgentTurnTiming。
        pendingUserMessageAtMs: initialPendingUserMsgMs,
      };
    }

    // 原因：处理由已结算非活跃态（idle/error 等）重入活跃态的场景，区分真正新回合、滞留旧 activeTurn 重入与乱序旧 running 重放；业务背景：修复 CR P1-1 与 CR P1-2（含新消息先在 idle 帧到达、滞留旧 A 的 running 帧后到的两帧顺序）；影响范围：updateAgentTurnTiming。
    if (!prev.active) {
      // 原因：取上一轮已结算回合的权威 turnId 与起点毫秒值用于比对滞留 activeTurn；业务背景：CR P1-2 识别残留旧回合；影响范围：updateAgentTurnTiming。
      const settledTurnId = prev.settledTurnId ?? prev.turnId;
      // 原因：取上一轮已结算回合的权威起点毫秒值用于识别无 turnId 的残留旧 activeTurn；业务背景：CR P1-2 识别无 turnId 旧回合；影响范围：updateAgentTurnTiming。
      const settledStartedAtMs = prev.settledStartedAtMs ?? prev.startedAtMs;
      // 原因：判定新帧携带的 activeTurn 是否与刚刚结算的旧回合相同；业务背景：CR P1-2 识别滞留旧 activeTurn；影响范围：updateAgentTurnTiming。
      const matchesSettledActiveTurn =
        (activeTurnId !== null && settledTurnId !== null && activeTurnId === settledTurnId) ||
        (activeTurnStartedAtMs !== null && activeTurnStartedAtMs === settledStartedAtMs);
      // 原因：判定本帧是否直接携带严格晚于前帧的新用户消息时间；业务背景：覆盖新消息与 running 同帧到达场景；影响范围：updateAgentTurnTiming。
      const hasNewerUserMessage =
        lastUserMessageAtMs !== null &&
        (prev.lastUserMessageAtMs !== null
          ? lastUserMessageAtMs > prev.lastUserMessageAtMs
          : lastUserMessageAtMs > settledStartedAtMs);
      // 原因：判定前序非活跃 idle 帧是否已提前观测到晚于已结算旧回合的新用户消息时间，且当前 running 帧消息时间未回退；业务背景：修复 CR P1-2 残留（新消息先在 idle 帧推进、滞留旧 A 的 running 帧随后到达）；影响范围：updateAgentTurnTiming。
      const hasPendingNewUserMessage =
        prev.pendingUserMessageAtMs != null &&
        prev.pendingUserMessageAtMs > settledStartedAtMs &&
        (lastUserMessageAtMs === null || lastUserMessageAtMs >= prev.pendingUserMessageAtMs);
      // 原因：汇总当前重入所依托的新回合用户消息时间，优先采用本帧更晚消息，否则复用前序 idle 帧已登记的新消息时间；业务背景：统一两帧与同帧到达的新回合起点来源；影响范围：updateAgentTurnTiming。
      const effectiveNewUserMessageAtMs = hasNewerUserMessage
        ? lastUserMessageAtMs
        : hasPendingNewUserMessage
          ? (prev.pendingUserMessageAtMs ?? null)
          : null;

      if (matchesSettledActiveTurn) {
        // 原因：非活跃后收到同旧 activeTurn 且既无本帧新消息也无前序 idle 预登记新消息的 running 帧属于乱序/延迟重放，保持已冻结记录不动；业务背景：修复 CR P1-1 乱序旧 running 改写冻结耗时；影响范围：updateAgentTurnTiming。
        if (effectiveNewUserMessageAtMs === null) {
          return prev;
        }
        // 原因：存在新消息触发的新回合但快照仍滞留旧 activeTurn 时，跳过旧 activeTurn，改用晚于旧回合起点的新消息时间作为暂定起点（非预登记路径额外校验不早于上一轮结束点以防旧 steer 混入）；业务背景：修复 CR P1-2 idle/error 同帧与分两帧重入显示旧回合耗时；影响范围：updateAgentTurnTiming。
        const provisionalStartMs =
          effectiveNewUserMessageAtMs > settledStartedAtMs &&
          (hasPendingNewUserMessage ||
            prev.endedAtMs === null ||
            effectiveNewUserMessageAtMs >= prev.endedAtMs)
            ? effectiveNewUserMessageAtMs
            : nowMs;
        return {
          // 原因：暂不采信滞留旧 turnId，置空待权威新 activeTurn 到达接管；业务背景：CR P1-2 暂定新回合态；影响范围：updateAgentTurnTiming。
          turnId: null,
          // 原因：采用新消息暂定起点计算新回合实时耗时；业务背景：第 125s 显示 5s 而非 2m5s；影响范围：updateAgentTurnTiming。
          startedAtMs: provisionalStartMs,
          // 原因：重新进入活跃态清空已冻结终点；业务背景：恢复实时计时；影响范围：updateAgentTurnTiming。
          endedAtMs: null,
          // 原因：记录最新有效用户消息时间；业务背景：供后续新消息与乱序比对；影响范围：updateAgentTurnTiming。
          lastUserMessageAtMs: lastUserMessageAtMs ?? effectiveNewUserMessageAtMs,
          // 原因：标记恢复为活跃运行态；业务背景：驱动主会话顶栏运行指示与计时；影响范围：updateAgentTurnTiming。
          active: true,
          // 原因：推进单调快照时间戳；业务背景：CR P1-1 乱序防护；影响范围：updateAgentTurnTiming。
          lastSnapshotUpdatedAtMs: nextSnapshotUpdatedAtMs,
          // 原因：继续保留上一权威已结算回合标识；业务背景：便于后续再次识别旧回合残留；影响范围：updateAgentTurnTiming。
          settledTurnId,
          // 原因：继续保留上一权威已结算回合起点；业务背景：便于后续识别无 turnId 的旧回合残留；影响范围：updateAgentTurnTiming。
          settledStartedAtMs,
          // 原因：登记当前已忽略的滞留旧 activeTurnId，阻止后续仍带旧 A 的帧覆写暂定起点；业务背景：CR P1-2 滞留旧回合屏蔽；影响范围：updateAgentTurnTiming。
          ignoredStaleTurnId: activeTurnId,
          // 原因：登记当前已忽略的滞留旧 activeTurn 起点，兼容无 turnId 场景；业务背景：CR P1-2 滞留旧回合屏蔽；影响范围：updateAgentTurnTiming。
          ignoredStaleTurnStartedAtMs: activeTurnStartedAtMs,
          // 原因：消费并清空已使用的预登记新消息时间；业务背景：防止跨阶段残留；影响范围：updateAgentTurnTiming。
          pendingUserMessageAtMs: null,
        };
      }

      // 原因：已携带权威新 activeTurn 或无旧 activeTurn 干扰的正常重入，按 activeTurn.startedAt -> lastUserMessageAt -> createdAt 计算新回合起点；业务背景：多轮连续对话准确重置本轮计时；影响范围：updateAgentTurnTiming。
      const startedAtMs = activeTurnStartedAtMs ?? lastUserMessageAtMs ?? createdAtMs;
      if (startedAtMs === null) return null;
      return {
        turnId: activeTurnId,
        startedAtMs,
        endedAtMs: null,
        lastUserMessageAtMs,
        active: true,
        lastSnapshotUpdatedAtMs: nextSnapshotUpdatedAtMs,
        settledTurnId,
        settledStartedAtMs,
        ignoredStaleTurnId: null,
        ignoredStaleTurnStartedAtMs: null,
        pendingUserMessageAtMs: null,
      };
    }

    // 原因：以下处理持续处于活跃态（prev.active === true）的后续快照；业务背景：区分权威新回合切换、滞留旧 activeTurn 等待接管、同回合 steer 保护与旧 activeTurn 清空纠偏；影响范围：updateAgentTurnTiming。
    const hasIgnoredStaleTurn =
      prev.ignoredStaleTurnId != null || prev.ignoredStaleTurnStartedAtMs != null;
    // 原因：判断本帧是否仍携带着当前回合已标记忽略的旧 activeTurn；业务背景：CR P1-2 防止后续仍带旧 A 的帧覆盖暂定新起点；影响范围：updateAgentTurnTiming。
    const matchesIgnoredStaleTurn =
      hasIgnoredStaleTurn &&
      ((activeTurnId !== null &&
        prev.ignoredStaleTurnId != null &&
        activeTurnId === prev.ignoredStaleTurnId) ||
        (activeTurnStartedAtMs !== null &&
          prev.ignoredStaleTurnStartedAtMs != null &&
          activeTurnStartedAtMs === prev.ignoredStaleTurnStartedAtMs));

    if (matchesIgnoredStaleTurn) {
      // 原因：仍挂着已忽略的旧 activeTurn 时保持暂定起点不变，仅更新最新观测时间戳；业务背景：等待权威新 activeTurn 到达；影响范围：updateAgentTurnTiming。
      return {
        ...prev,
        lastUserMessageAtMs: lastUserMessageAtMs ?? prev.lastUserMessageAtMs,
        lastSnapshotUpdatedAtMs: nextSnapshotUpdatedAtMs,
      };
    }

    // 原因：若此前处于忽略旧 activeTurn 的暂定状态，而此刻权威新 activeTurn 到达，立即接管权威 turnId 与起点并清空忽略标记；业务背景：CR P1-2 新回合权威 activeTurn B 接管；影响范围：updateAgentTurnTiming。
    if (hasIgnoredStaleTurn && (activeTurnId !== null || activeTurnStartedAtMs !== null)) {
      const authoritativeStartMs = activeTurnStartedAtMs ?? prev.startedAtMs;
      return {
        turnId: activeTurnId,
        startedAtMs: authoritativeStartMs,
        endedAtMs: null,
        lastUserMessageAtMs: lastUserMessageAtMs ?? prev.lastUserMessageAtMs,
        active: true,
        lastSnapshotUpdatedAtMs: nextSnapshotUpdatedAtMs,
        settledTurnId: prev.settledTurnId ?? null,
        settledStartedAtMs: prev.settledStartedAtMs ?? null,
        ignoredStaleTurnId: null,
        ignoredStaleTurnStartedAtMs: null,
        pendingUserMessageAtMs: null,
      };
    }

    // 原因：判定持续活跃态下是否出现明确的新权威 activeTurn（turnId 切换或起点切换）；业务背景：直接切入新回合（如漏掉中间 idle 帧）；影响范围：updateAgentTurnTiming。
    const switchedToNewActiveTurn =
      (activeTurnId !== null && prev.turnId !== null && activeTurnId !== prev.turnId) ||
      (activeTurnStartedAtMs !== null && activeTurnStartedAtMs !== prev.startedAtMs);

    if (switchedToNewActiveTurn) {
      // 原因：若切回的是已结算的更早旧回合则拒收并保持当前回合；业务背景：CR P1-1 防持续 running 中旧 activeTurn 倒退；影响范围：updateAgentTurnTiming。
      if (
        activeTurnStartedAtMs !== null &&
        activeTurnStartedAtMs < prev.startedAtMs &&
        (prev.settledTurnId != null && activeTurnId === prev.settledTurnId)
      ) {
        return {
          ...prev,
          lastSnapshotUpdatedAtMs: nextSnapshotUpdatedAtMs,
        };
      }
      // 原因：权威新回合按新 activeTurn.startedAt -> lastUserMessageAt -> createdAt 重置起点并记下上一活跃回合信息；业务背景：多轮连续切换准确重置计时；影响范围：updateAgentTurnTiming。
      const startedAtMs = activeTurnStartedAtMs ?? lastUserMessageAtMs ?? createdAtMs;
      if (startedAtMs === null) return null;
      return {
        turnId: activeTurnId,
        startedAtMs,
        endedAtMs: null,
        lastUserMessageAtMs: lastUserMessageAtMs ?? prev.lastUserMessageAtMs,
        active: true,
        lastSnapshotUpdatedAtMs: nextSnapshotUpdatedAtMs,
        settledTurnId: prev.turnId ?? prev.settledTurnId ?? null,
        settledStartedAtMs: prev.startedAtMs,
        ignoredStaleTurnId: null,
        ignoredStaleTurnStartedAtMs: null,
        pendingUserMessageAtMs: null,
      };
    }

    // 原因：检测持续 running 且尚未见到权威新 activeTurn 时的新用户消息时间；业务背景：区分同回合 steer（旧 activeTurn 仍在）与无 activeTurn provider 的新回合；影响范围：updateAgentTurnTiming。
    const hasNewerUserMessageInActive =
      lastUserMessageAtMs !== null &&
      (prev.lastUserMessageAtMs !== null
        ? lastUserMessageAtMs > prev.lastUserMessageAtMs
        : lastUserMessageAtMs > prev.startedAtMs);

    // 原因：当前快照仍携带同一未结算 activeTurn 时，即使收到更新的 lastUserMessageAt（steer/追加消息）也绝不重置本轮起点，仅暂存 pendingUserMessageAtMs 备后续 activeTurn 清空时识别跨回合；业务背景：CR P1-2 保护同回合 steer 不被误重置同时兼容同帧旧 A + 新消息后 A 清空；影响范围：updateAgentTurnTiming。
    if (activeTurnId !== null || activeTurnStartedAtMs !== null) {
      const nextPendingUserMsgMs = hasNewerUserMessageInActive
        ? lastUserMessageAtMs
        : (prev.pendingUserMessageAtMs ?? null);
      return {
        turnId: activeTurnId ?? prev.turnId,
        startedAtMs: prev.startedAtMs,
        endedAtMs: null,
        lastUserMessageAtMs: lastUserMessageAtMs ?? prev.lastUserMessageAtMs,
        active: true,
        lastSnapshotUpdatedAtMs: nextSnapshotUpdatedAtMs,
        settledTurnId: prev.settledTurnId ?? null,
        settledStartedAtMs: prev.settledStartedAtMs ?? null,
        ignoredStaleTurnId: prev.ignoredStaleTurnId ?? null,
        ignoredStaleTurnStartedAtMs: prev.ignoredStaleTurnStartedAtMs ?? null,
        pendingUserMessageAtMs: nextPendingUserMsgMs,
      };
    }

    // 原因：此前存在权威旧 activeTurn（含带 turnId 或仅提供 activeTurn.startedAt 的回合），而当前持续 running 快照的 activeTurn 已清空为 null 且曾观测到更晚的用户消息，说明旧回合已清退、进入以该新消息为起点的下一轮；业务背景：修复 CR P1-2 残留（覆盖带 turnId 及仅提供 startedAt 的持续 running 清空纠偏，同时不误伤旧 activeTurn 仍在时的同回合 steer）；影响范围：updateAgentTurnTiming。
    const candidatePendingMsgMs = hasNewerUserMessageInActive
      ? lastUserMessageAtMs
      : (prev.pendingUserMessageAtMs ?? null);
    // 原因：当上一帧持有 turnId 或曾在带 activeTurn（含仅 startedAt）期间暂存过 pendingUserMessageAtMs 时，均视为权威旧回合清退待纠偏；业务背景：修复 CR P1-2 残留（仅提供 activeTurn.startedAt 的持续 running）；影响范围：updateAgentTurnTiming。
    const hasPendingFromAuthoritativeTurn =
      prev.turnId !== null || prev.pendingUserMessageAtMs != null;
    if (
      hasPendingFromAuthoritativeTurn &&
      candidatePendingMsgMs !== null &&
      candidatePendingMsgMs > prev.startedAtMs
    ) {
      return {
        // 原因：清退旧回合后暂不绑定 turnId，待权威新 activeTurn 到达再接管；业务背景：CR P1-2 清空纠偏；影响范围：updateAgentTurnTiming。
        turnId: null,
        // 原因：将本轮起点纠偏为已观测到的新用户消息时间；业务背景：第 125s 准确显示 5s 而非 2m5s；影响范围：updateAgentTurnTiming。
        startedAtMs: candidatePendingMsgMs,
        // 原因：保持活跃态无结束时间；业务背景：持续运行中实时递增；影响范围：updateAgentTurnTiming。
        endedAtMs: null,
        // 原因：保留最新用户消息时间；业务背景：供后续乱序与新回合比较；影响范围：updateAgentTurnTiming。
        lastUserMessageAtMs: lastUserMessageAtMs ?? candidatePendingMsgMs,
        // 原因：维持活跃运行态；业务背景：主会话持续运行；影响范围：updateAgentTurnTiming。
        active: true,
        // 原因：同步单调不回退的最新快照时间；业务背景：CR P1-1 乱序防护；影响范围：updateAgentTurnTiming。
        lastSnapshotUpdatedAtMs: nextSnapshotUpdatedAtMs,
        // 原因：记录刚刚清退的旧回合标识（无 turnId 时保留既有 settledTurnId）；业务背景：防后续旧回合重入；影响范围：updateAgentTurnTiming。
        settledTurnId: prev.turnId ?? prev.settledTurnId ?? null,
        // 原因：记录刚刚清退的旧回合起点，便于无 turnId 场景识别滞留旧 activeTurn；业务背景：CR P1-2 残留；影响范围：updateAgentTurnTiming。
        settledStartedAtMs: prev.startedAtMs,
        // 原因：登记刚刚清退的旧回合 turnId 为已忽略对象；业务背景：防迟到旧 activeTurn 覆写新起点；影响范围：updateAgentTurnTiming。
        ignoredStaleTurnId: prev.turnId,
        // 原因：登记刚刚清退的旧回合起点为已忽略对象，兼容仅提供 startedAt 的回合；业务背景：CR P1-2 残留；影响范围：updateAgentTurnTiming。
        ignoredStaleTurnStartedAtMs: prev.startedAtMs,
        // 原因：清空已消费的待纠偏消息时间；业务背景：避免重复触发纠偏；影响范围：updateAgentTurnTiming。
        pendingUserMessageAtMs: null,
      };
    }

    // 原因：无 activeTurn 的 provider 在持续 running 下收到严格更新的用户消息时间时，视为进入新回合重置起点；业务背景：兼容不暴露 activeTurn 的运行态多轮切换；影响范围：updateAgentTurnTiming。
    if (prev.turnId === null && !hasIgnoredStaleTurn && hasNewerUserMessageInActive && lastUserMessageAtMs !== null) {
      return {
        turnId: null,
        startedAtMs: lastUserMessageAtMs,
        endedAtMs: null,
        lastUserMessageAtMs,
        active: true,
        lastSnapshotUpdatedAtMs: nextSnapshotUpdatedAtMs,
        settledTurnId: prev.settledTurnId ?? null,
        settledStartedAtMs: prev.settledStartedAtMs ?? null,
        ignoredStaleTurnId: null,
        ignoredStaleTurnStartedAtMs: null,
        pendingUserMessageAtMs: null,
      };
    }

    // 原因：同一活跃回合内无新信号时保持起点不变，仅同步最新观测快照时间；业务背景：避免同回合刷新导致计时起点抖动；影响范围：updateAgentTurnTiming。
    return {
      ...prev,
      lastUserMessageAtMs: lastUserMessageAtMs ?? prev.lastUserMessageAtMs,
      lastSnapshotUpdatedAtMs: nextSnapshotUpdatedAtMs,
    };
  }

  // 原因：由活跃态转为非活跃态瞬间锁定 endedAtMs（优先快照 updatedAt，非法时回退 nowMs，并与起点取 max 兼容时钟偏移）并记录已结算回合标识；业务背景：冻结末轮耗时并为后续重入识别滞留旧 activeTurn 提供依据；影响范围：updateAgentTurnTiming。
  if (prev && prev.active) {
    const rawEndMs = updatedAtMs ?? nowMs;
    // 原因：时钟偏移导致结算时间早于起点时钳位到 startedAtMs，保证本轮耗时显示 0s 而非负值；业务背景：CR 探针时钟偏移保护；影响范围：updateAgentTurnTiming。
    const endedAtMs = Math.max(prev.startedAtMs, rawEndMs);
    return {
      turnId: prev.turnId,
      startedAtMs: prev.startedAtMs,
      endedAtMs,
      lastUserMessageAtMs: lastUserMessageAtMs ?? prev.lastUserMessageAtMs,
      active: false,
      lastSnapshotUpdatedAtMs: nextSnapshotUpdatedAtMs,
      settledTurnId: prev.turnId ?? prev.settledTurnId ?? null,
      settledStartedAtMs: prev.startedAtMs,
      ignoredStaleTurnId: null,
      ignoredStaleTurnStartedAtMs: null,
      pendingUserMessageAtMs: null,
    };
  }

  // 原因：已锁定非活跃记录时默认原样冻结（保持对象引用/值不变），仅在观测到严格更新的 lastUserMessageAt 时推进，但必须保留上一权威已结算回合的 settledTurnId 与 settledStartedAtMs 并登记 pendingUserMessageAtMs；业务背景：修复 CR P1-2 残留（新消息在 idle 帧先到、紧随其后携滞留旧 A 的 running 帧后到），同时兼容错过中间 running 帧的新已结算回合；影响范围：updateAgentTurnTiming。
  if (prev && !prev.active) {
    const hasNewerUserTurn =
      lastUserMessageAtMs !== null &&
      (prev.lastUserMessageAtMs !== null
        ? lastUserMessageAtMs > prev.lastUserMessageAtMs
        : lastUserMessageAtMs > prev.startedAtMs);
    if (hasNewerUserTurn && updatedAtMs !== null && updatedAtMs >= lastUserMessageAtMs) {
      return {
        // 原因：该中间非活跃帧无新权威 activeTurn，turnId 置空；业务背景：不伪造新回合 ID；影响范围：updateAgentTurnTiming。
        turnId: null,
        // 原因：以新观测到的用户消息时间作为该非活跃快照的基准起点；业务背景：兼容错过中间 running 的新结算回合；影响范围：updateAgentTurnTiming。
        startedAtMs: lastUserMessageAtMs,
        // 原因：记录当前非活跃帧更新时间；业务背景：保持非活跃态静态展示；影响范围：updateAgentTurnTiming。
        endedAtMs: updatedAtMs,
        // 原因：推进已观测的最新用户消息时间；业务背景：防旧消息乱序回退；影响范围：updateAgentTurnTiming。
        lastUserMessageAtMs,
        // 原因：仍处于非活跃态；业务背景：当前快照 status 为 idle/error 等；影响范围：updateAgentTurnTiming。
        active: false,
        // 原因：单调推进最新观测快照时间戳；业务背景：CR P1-1 乱序防护；影响范围：updateAgentTurnTiming。
        lastSnapshotUpdatedAtMs: nextSnapshotUpdatedAtMs,
        // 原因：保留上一权威已结算回合的 turnId，不因中间 idle 帧新消息推进而抹掉旧回合身份；业务背景：修复 CR P1-2 残留（使下一帧携旧 activeTurn A 的 running 仍能识别旧 A）；影响范围：updateAgentTurnTiming。
        settledTurnId: prev.settledTurnId ?? prev.turnId ?? null,
        // 原因：保留上一权威已结算回合的起点毫秒值，兼容无 turnId 的滞留旧回合识别；业务背景：修复 CR P1-2 残留；影响范围：updateAgentTurnTiming。
        settledStartedAtMs: prev.settledStartedAtMs ?? prev.startedAtMs,
        // 原因：非活跃态无需持有忽略标记；业务背景：待进入活跃态时按需建立；影响范围：updateAgentTurnTiming。
        ignoredStaleTurnId: null,
        // 原因：非活跃态无需持有忽略标记；业务背景：待进入活跃态时按需建立；影响范围：updateAgentTurnTiming。
        ignoredStaleTurnStartedAtMs: null,
        // 原因：预登记本帧提前到达的新用户消息时间，供紧随其后携滞留旧 A 的 running 帧识别新回合起点；业务背景：修复 CR P1-2 残留；影响范围：updateAgentTurnTiming。
        pendingUserMessageAtMs: lastUserMessageAtMs,
      };
    }
    return prev;
  }

  // 原因：冷启动或页面刷新时主会话已处于非活跃态，依次按 lastUserMessageAt -> updatedAt 或 createdAt -> updatedAt 建立初始冻结记录；业务背景：重载后仍可展示末轮耗时；影响范围：updateAgentTurnTiming。
  if (updatedAtMs !== null) {
    if (lastUserMessageAtMs !== null && updatedAtMs >= lastUserMessageAtMs) {
      return {
        turnId: null,
        startedAtMs: lastUserMessageAtMs,
        endedAtMs: updatedAtMs,
        lastUserMessageAtMs,
        active: false,
        lastSnapshotUpdatedAtMs: updatedAtMs,
        settledTurnId: null,
        settledStartedAtMs: lastUserMessageAtMs,
        ignoredStaleTurnId: null,
        ignoredStaleTurnStartedAtMs: null,
        pendingUserMessageAtMs: null,
      };
    }
    if (createdAtMs !== null && updatedAtMs >= createdAtMs) {
      return {
        turnId: null,
        startedAtMs: createdAtMs,
        endedAtMs: updatedAtMs,
        lastUserMessageAtMs,
        active: false,
        lastSnapshotUpdatedAtMs: updatedAtMs,
        settledTurnId: null,
        settledStartedAtMs: createdAtMs,
        ignoredStaleTurnId: null,
        ignoredStaleTurnStartedAtMs: null,
        pendingUserMessageAtMs: null,
      };
    }
  }

  return null;
}

// 原因：计算主会话当前或末轮耗时展示文本，运行态优先信任状态机裁定后的 turnTiming.startedAtMs；业务背景：修复 CR P1-2 渲染层绕过状态机重读滞留旧 activeTurn.startedAt 的问题；影响范围：getMainSessionMetrics、client/web。
export function getMainSessionTurnElapsedText(
  agent: Pick<
    SubagentSnapshotLike,
    "status" | "createdAt" | "updatedAt" | "lastUserMessageAt" | "activeTurn"
  >,
  turnTiming?: AgentTurnTimingRecord | null,
  nowMs: number = Date.now(),
): string {
  // 原因：统一使用 isActiveAgentStatus 判断运行态；业务背景：与状态机口径一致；影响范围：getMainSessionTurnElapsedText。
  const isActive = isActiveAgentStatus(agent.status);
  if (isActive) {
    // 原因：存在活跃态 turnTiming 时直接信任状态机选定的 startedAtMs，避免滞留旧 activeTurn 再次压过新回合起点；仅在无活跃记录（纯快照调用）时回退 activeTurn.startedAt -> lastUserMessageAt -> createdAt；业务背景：修复 CR P1-2 展示层与状态机口径分裂；影响范围：getMainSessionTurnElapsedText。
    const startMs =
      (turnTiming?.active ? turnTiming.startedAtMs : null) ??
      parseOptionalTimestampMs(agent.activeTurn?.startedAt) ??
      parseOptionalTimestampMs(agent.lastUserMessageAt) ??
      parseOptionalTimestampMs(agent.createdAt);
    if (startMs === null) return "";
    // 原因：对时钟偏移导致的负差值钳位为 0s；业务背景：防 nowMs 早于起点产生异常负耗时；影响范围：getMainSessionTurnElapsedText。
    return elapsedText(Math.max(0, nowMs - startMs));
  }

  // 原因：非活跃态优先采用已冻结的 endedAtMs - startedAtMs，避免后续无关刷新拉大末轮耗时；业务背景：空闲态保留末轮耗时；影响范围：getMainSessionTurnElapsedText。
  if (turnTiming && !turnTiming.active && turnTiming.endedAtMs !== null) {
    if (turnTiming.endedAtMs < turnTiming.startedAtMs) return "";
    return elapsedText(turnTiming.endedAtMs - turnTiming.startedAtMs);
  }

  // 原因：若调用方直接传入仍标记 active 的旧记录且快照已非活跃，按本次 updatedAt（非法回退 nowMs）即时结算；业务背景：纯函数容错；影响范围：getMainSessionTurnElapsedText。
  if (turnTiming && turnTiming.active) {
    const endMs = parseOptionalTimestampMs(agent.updatedAt) ?? nowMs;
    return elapsedText(Math.max(0, endMs - turnTiming.startedAtMs));
  }

  // 原因：无内存记录时按 updatedAt - lastUserMessageAt 优先、updatedAt - createdAt 回退计算；业务背景：页面刷新后冷启动空闲主会话展示；影响范围：getMainSessionTurnElapsedText。
  const updatedMs = parseOptionalTimestampMs(agent.updatedAt);
  if (updatedMs === null) return "";
  const lastUserMs = parseOptionalTimestampMs(agent.lastUserMessageAt);
  if (lastUserMs !== null && updatedMs >= lastUserMs) {
    return elapsedText(updatedMs - lastUserMs);
  }
  const createdMs = parseOptionalTimestampMs(agent.createdAt);
  if (createdMs !== null && updatedMs >= createdMs) {
    return elapsedText(updatedMs - createdMs);
  }
  return "";
}

// 原因：聚合主会话本轮耗时、总耗时、合并后 Token 明细与悬停提示文本；业务背景：为 Dock 顶栏 .sd-main-metrics 提供统一纯计算入口并防流式刷新丢失 I/O 明细；影响范围：client/web 与单测。
export function getMainSessionMetrics(input: {
  readonly agent: Pick<
    SubagentSnapshotLike,
    "status" | "provider" | "createdAt" | "updatedAt" | "lastUserMessageAt" | "activeTurn" | "lastUsage"
  >;
  readonly lastKnownUsage?: SubagentUsageLike | null;
  readonly turnTiming?: AgentTurnTimingRecord | null;
  readonly nowMs?: number;
}): MainSessionMetrics {
  const { agent, lastKnownUsage, turnTiming, nowMs = Date.now() } = input;
  const isRunning = agent.status === "running" || agent.status === "initializing";
  const turnElapsedText = getMainSessionTurnElapsedText(agent, turnTiming, nowMs);
  const totalElapsedText = getSubagentElapsedText(agent, nowMs);

  // 原因：仅当对应耗时有合法值时拼接本轮/总耗时文案，单边缺失时不渲染空占位；业务背景：满足顶栏紧凑可读与边界省略规范；影响范围：getMainSessionMetrics。
  const elapsedBits: string[] = [];
  if (turnElapsedText) elapsedBits.push(`本轮 ${turnElapsedText}`);
  if (totalElapsedText) elapsedBits.push(`总 ${totalElapsedText}`);
  const elapsedSummaryText = elapsedBits.join(" · ");

  // 原因：以合并后的 lastKnownUsage 为基底再叠加实时 agent.lastUsage，防流式仅上报 ctx 时抹掉上轮 I/O 明细；业务背景：Antigravity 等流式主会话实测兼容；影响范围：getMainSessionMetrics。
  const effectiveUsage =
    mergeTokenUsage(extractValidTokenUsage(lastKnownUsage), agent.lastUsage) ??
    lastKnownUsage ??
    agent.lastUsage;
  const tokenDetails = getSubagentTokenDetails(effectiveUsage, agent.provider);
  const tokenParts = [
    tokenDetails.contextText,
    tokenDetails.inputText,
    tokenDetails.outputText,
    tokenDetails.cacheText,
  ].filter(Boolean);
  if (tokenParts.length === 0) {
    // 原因：无完整分项明细时仅在存在大于 0 的有效上下文用量时回退展示 ctx <val>，全 0 或无用量时隐藏；业务背景：避免假 0 占位；影响范围：getMainSessionMetrics。
    const fallbackContext = getUsedContextTokens(effectiveUsage);
    if (fallbackContext !== null && fallbackContext > 0) {
      tokenParts.push(`ctx ${formatContextTokens(fallbackContext)}`);
    }
  }
  const tokenText = tokenParts.join(" · ");

  // 原因：组装完整 tooltip 文本供窄宽省略时悬停查看全部耗时与 Token 明细；业务背景：桌面窄屏空间保护；影响范围：.sd-main-metrics title。
  const tooltipBits = [elapsedSummaryText, tokenText].filter(Boolean);
  const tooltipText = tooltipBits.length > 0 ? `主会话：${tooltipBits.join(" · ")}` : "";

  return {
    turnElapsedText,
    totalElapsedText,
    elapsedSummaryText,
    tokenText,
    tokenParts,
    tooltipText,
    isRunning,
  };
}
