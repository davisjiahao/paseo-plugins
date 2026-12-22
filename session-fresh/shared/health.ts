import type { SessionFreshSettings } from "./settings.ts";

export type FreshStatus = "ok" | "warm" | "stale" | "heavy";

export interface SessionHealthInput {
  contextTokens: number;
  idleMinutes: number;
  settings: SessionFreshSettings;
  provider?: string | null;
  model?: string | null;
  muted?: boolean;
}

export interface SessionHealthResult {
  status: FreshStatus;
  estimatedRecalcUsd: number;
  reason: string;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/g,
  /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|cookie)\s*[:=]\s*["']?)[^\s"',;]{8,}/gi,
];

/** 脱敏常见密钥/凭据字面，避免带入新会话交接摘要。 */
export function redactSecrets(text: string): string {
  let out = text;
  out = out.replace(SECRET_PATTERNS[0]!, "$1[REDACTED]");
  out = out.replace(SECRET_PATTERNS[1]!, "[REDACTED]");
  out = out.replace(SECRET_PATTERNS[2]!, "$1[REDACTED]");
  return out;
}

/** 根据模型粗估单次整段缓存失效（cr=0）的未缓存输入费用（USD）。 */
export function estimateUncachedCostUsd(
  contextTokens: number,
  provider?: string | null,
  model?: string | null,
): number {
  if (!Number.isFinite(contextTokens) || contextTokens <= 0) return 0;
  const tag = `${provider ?? ""} ${model ?? ""}`.toLowerCase();
  let pricePerMillion = 1.5;
  if (tag.includes("neon") || tag.includes("opus")) {
    pricePerMillion = 3.0;
  } else if (tag.includes("sol") || tag.includes("codex") || tag.includes("gpt")) {
    pricePerMillion = 2.0;
  }
  return Math.round(((contextTokens * pricePerMillion) / 1_000_000) * 100) / 100;
}

export function formatTokensK(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0K";
  return `${Math.round(tokens / 1000)}K`;
}

/** 判断是否为顶层交互主会话（排除子 Agent、后台任务与定时任务）。 */
export function isEligibleMainSession(agent: {
  parentAgentId?: string | null;
  background?: boolean;
  labels?: Readonly<Record<string, string>> | null;
}): boolean {
  if (agent.background) return false;
  if (agent.parentAgentId) return false;
  const labels = agent.labels ?? {};
  if (labels["paseo.parent-agent-id"]) return false;
  if (labels["paseo.schedule-id"]) return false;
  return true;
}

/** 基于上下文水位与 Prompt Cache 空闲时长评估当前会话健康度。 */
export function evaluateSessionHealth(input: SessionHealthInput): SessionHealthResult {
  const { contextTokens, idleMinutes, settings, provider, model, muted } = input;
  const estimatedRecalcUsd = estimateUncachedCostUsd(contextTokens, provider, model);
  if (!settings.enabled || muted || contextTokens < settings.warnContextTokens) {
    return { status: "ok", estimatedRecalcUsd, reason: "" };
  }

  const tokLabel = formatTokensK(contextTokens);
  const costLabel = estimatedRecalcUsd > 0 ? `（续聊将整段重算约 $${estimatedRecalcUsd.toFixed(2)}）` : "";

  if (contextTokens >= settings.staleContextTokens && idleMinutes >= settings.staleIdleMinutes) {
    return {
      status: "stale",
      estimatedRecalcUsd,
      reason: `上下文 ${tokLabel} 且已空闲 ${Math.floor(idleMinutes)} 分钟，缓存已过期${costLabel}，建议开新会话继续。`,
    };
  }

  const heavyTokens = Math.max(settings.staleContextTokens + 30_000, Math.round(settings.staleContextTokens * 1.3));
  if (contextTokens >= heavyTokens) {
    return {
      status: "heavy",
      estimatedRecalcUsd,
      reason: `上下文已达 ${tokLabel}，若当前阶段已完成或准备切子问题，建议开新会话保持低成本。`,
    };
  }

  return {
    status: "warm",
    estimatedRecalcUsd,
    reason: `上下文已达 ${tokLabel}，换子问题时可一键转新会话。`,
  };
}

/** 格式化输入框上方胶囊文案。 */
export function formatPillLabel(
  contextTokens: number,
  status: FreshStatus,
  estimatedRecalcUsd: number,
): string {
  const k = formatTokensK(contextTokens);
  if (status === "stale") {
    const cost = estimatedRecalcUsd >= 0.01 ? ` ~$${estimatedRecalcUsd.toFixed(2)}` : "";
    return `${k} · 缓存已过期${cost}`;
  }
  if (status === "heavy") {
    return `${k} · 建议新开`;
  }
  return `${k} · 可新开`;
}

/** 构造精简安全的新会话首条 Prompt（摘要控制在 <=1200 字符，避免新会话背负冗余上下文）。 */
export function buildFreshSessionPrompt(input: {
  sourceTitle: string | null;
  sourceAgentId: string;
  lastAssistantSnippet: string | null;
  draftPrompt: string;
  includeSummary: boolean;
}): string {
  const draft = input.draftPrompt.trim();
  const snippet = input.includeSummary && input.lastAssistantSnippet
    ? redactSecrets(input.lastAssistantSnippet.trim()).slice(0, 1200)
    : "";

  const parts: string[] = [];
  if (snippet) {
    const srcLabel = input.sourceTitle ? `${input.sourceTitle} (${input.sourceAgentId.slice(0, 8)})` : input.sourceAgentId.slice(0, 8);
    parts.push(`[承接自会话: ${srcLabel}]\n上一阶段核心结论：\n${snippet}`);
  }
  if (draft) {
    parts.push(snippet ? `---\n新问题 / 下一步任务：\n${draft}` : draft);
  } else if (snippet) {
    parts.push("---\n请确认已了解上述背景，等待我输入下一步指令。");
  }
  return parts.join("\n\n");
}

/** 生成简洁的新会话标题。 */
export function buildFreshSessionTitle(draftPrompt: string, sourceTitle: string | null, customTitle?: string): string {
  const explicit = (customTitle ?? "").trim();
  if (explicit) return explicit.slice(0, 60);
  const firstLine = draftPrompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine) {
    return firstLine.length > 48 ? `${firstLine.slice(0, 48)}…` : firstLine;
  }
  const base = (sourceTitle ?? "新会话").replace(/^续[：:]\s*/, "").trim();
  return `续：${base}`.slice(0, 56);
}
