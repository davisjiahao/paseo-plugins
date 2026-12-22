import { execFile, spawn, type ChildProcess } from "node:child_process";
import type { EventEmitter } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import type { z } from "zod";
import {
  SummaryModelOutputSchema,
  type RefreshSummaryOutputSchema,
  type SessionSummaryDto,
} from "../shared/rpc";
// 原因：复用前后端统一的假阻塞清洗函数，拦截模型输出的“未观察到明确阻塞/无阻塞”等否定句；业务背景：防止假红字进入摘要 DTO 与缓存；影响范围：parseAndSanitizeSummaryOutput。
import { normalizeBlockedText } from "../shared/hud-rules";
import {
  resolveEffectiveSummaryModel,
  sessionDockSettingsSchema,
  type SessionDockSettings,
} from "../shared/settings";
// 原因：改用 assertEligibleSummaryOrManualSteerAgent 准入校验；业务背景：允许合格子 Agent 参与小模型进度摘要；影响范围：server/summarizer.ts。
import {
  assertEligibleSummaryOrManualSteerAgent,
  type AutoSteerController,
  type AutoSteerPaseoLike,
  type AutoSteerTimelineEntryLike,
} from "./auto-steer";
import { redactSecrets, sanitizeSummaryInput, stripUnverifiedCommitSha } from "./redact";

// 原因：锁定生产级小模型摘要超时（45s）、强杀宽限（500ms）、回合结束防抖（10s）、手动刷新节流（30s）与输入字节上限（8KB）；业务背景：闭合 RISK-SD001-04 僵尸进程与并发风暴；影响范围：summarizer.ts。
export const SUMMARY_TIMEOUT_MS = 45_000;
export const SUMMARY_KILL_GRACE_MS = 500;
export const SUMMARY_TURN_DEBOUNCE_MS = 10_000;
export const SUMMARY_MANUAL_THROTTLE_MS = 30_000;
export const SUMMARY_MAX_INPUT_BYTES = 8192;
// 原因：定义小型宿主级默认全局最大并发摘要数（2）、单槽已结束回合去重上限（64）及触发原因优先级映射；业务背景：限制并发同时以有界 FIFO 集合拦截跨回合乱序重投；影响范围：SessionSummarizer。
export const SUMMARY_MAX_CONCURRENT_RUNS = 2;
export const SUMMARY_MAX_ENDED_TURN_IDS = 64;
// 原因：定义失败/超时指数退避基数（60s）、上限（600s）、强杀后 close 挂死兜底附加宽限（500ms）及 pi --list-models 探测短缓存窗口（5min）；业务背景：防止摘要超时/失效模型空转；影响范围：SessionSummarizer。
const SUMMARY_FAILURE_BACKOFF_BASE_MS = 60_000;
const SUMMARY_FAILURE_BACKOFF_MAX_MS = 600_000;
const SUMMARY_FORCE_FINISH_GRACE_MS = 500;
export const PI_MODEL_PROBE_CACHE_TTL_MS = 300_000;
const PI_MODEL_PROBE_EMPTY_TTL_MS = 30_000;
const PI_MODEL_PROBE_TIMEOUT_MS = 8_000;
const PI_DEFAULT_MODEL_DTO_LABEL = "pi-default";
const PI_LIST_MODELS_ARGS = [
  "--offline",
  "--no-extensions",
  "--no-mcp",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
  "--list-models",
] as const;
const PI_PREFERRED_LIGHTWEIGHT_MODELS = [
  "pcc/GLM-5-Turbo",
  "pcc/group/simple",
  "pcc/GLM-5.3-Flash",
  "pcc/group/normal",
] as const;

// 原因：解析 pi --list-models 标准表格输出为 provider/model 标识列表，跳过表头与分隔行；业务背景：迁移至 pcc 后动态探测可用轻量模型；影响范围：SessionSummarizer。
export function parsePiListModelsOutput(stdout: string): string[] {
  const models: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("provider ") || line.startsWith("---")) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 2) continue;
    const provider = cols[0];
    const model = cols[1];
    if (!provider || !model || provider === "provider") continue;
    models.push(`${provider}/${model}`);
  }
  return models;
}

// 原因：从 pi 可用模型列表中按实测低延迟轻量模型优先策略挑选摘要模型（实测 GLM-5-Turbo ~2-5s 远快于 group/simple 17-22s 及易超时候选，且排除 --no-extensions 下不可用的 auto/jev），未命中具体候选时返回 null 交由 pi 全局默认配置处理；业务背景：根治 45000ms 超时；影响范围：SessionSummarizer。
export function pickPreferredPiSummaryModel(availableModels: readonly string[]): string | null {
  if (availableModels.length === 0) return null;
  const availableSet = new Set(availableModels);
  for (const candidate of PI_PREFERRED_LIGHTWEIGHT_MODELS) {
    if (availableSet.has(candidate)) {
      return candidate;
    }
  }
  const fastFuzzy = availableModels.find((m) =>
    /(?:^|\/)(?:.*turbo.*|.*mini.*|.*lite.*|.*haiku.*|group\/simple)$/i.test(m),
  );
  if (fastFuzzy) return fastFuzzy;
  const secondaryFuzzy = availableModels.find((m) => /(?:^|\/)(?:.*flash.*|group\/normal)$/i.test(m));
  return secondaryFuzzy ?? null;
}

// 原因：统一构建 pi 非交互摘要 CLI 参数，关闭思考（--thinking off）并启用离线模式（--offline）避免首包思考与启动联网拖垮耗时；业务背景：消除 45000ms 超时并消除重试参数重复；影响范围：executeRunner。
function buildPiSummaryArgs(model: string | null, sanitizedPrompt: string): string[] {
  return [
    "-p",
    ...(model ? ["--model", model] : []),
    "--thinking",
    "off",
    "--offline",
    "--no-session",
    "--no-tools",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    "--system-prompt",
    SUMMARY_SYSTEM_PROMPT,
    sanitizedPrompt,
  ];
}

function isModelNotFoundError(stderrText: string): boolean {
  return /Model\s+["']?[^"'\n]+["']?\s+not found|MODEL_NOT_ROUTABLE|未找到模型或路由组/i.test(stderrText);
}

export type RefreshSummaryOutput = z.output<typeof RefreshSummaryOutputSchema>;
export type SummaryTriggerKind = "manual" | "periodic" | "turn_after";

// 原因：固定排队合并优先级（manual > turn_after > periodic）；业务背景：同 Agent 排队期间多次触发不降级；影响范围：scheduleSummary、enqueueOrMergeTask。
const TRIGGER_PRIORITY: Record<SummaryTriggerKind, number> = {
  periodic: 1,
  turn_after: 2,
  manual: 3,
};

// 原因：定义兼容 Node ChildProcess 与测试 Mock 桩的最小子进程接口；业务背景：允许单测精准验证信号序列、close 时序与真实子进程回收；影响范围：SessionSummarizer。
export interface SummaryChildProcessLike extends EventEmitter {
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly pid?: number;
  readonly killed: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type SummarySpawnRunner = (
  command: string,
  args: string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; prompt?: string },
) => SummaryChildProcessLike;

export interface SummarySlotSnapshot {
  readonly running: boolean;
  readonly queued: boolean;
  readonly runGeneration: number;
  readonly latestActivitySeq: number;
  readonly sampledActivitySeq: number;
  readonly lastSummarizedSeq: number;
  readonly pendingRerun: boolean;
  readonly nextAllowedAt: number;
  // 原因：向只读快照暴露连续失败次数以便状态机测试核验退避清零与递增；业务背景：支撑指数退避 TDD 验证；影响范围：SummarySlotSnapshot。
  readonly consecutiveFailures: number;
  readonly lastTurnEndSummaryTurnId: string | null;
  readonly summary: SessionSummaryDto | null;
}

interface AgentSummarySlot {
  running: boolean;
  runGeneration: number;
  latestActivitySeq: number;
  sampledActivitySeq: number;
  lastSummarizedSeq: number;
  pendingRerun: boolean;
  pendingManualRerun: boolean;
  // 原因：记录运行中合并重跑的最高优先级触发原因与回合号；业务背景：保证 running 期间新到的 turn_after/manual 重跑语义完整；影响范围：scheduleSummary、maybeSchedulePendingRerun。
  pendingRerunTrigger: SummaryTriggerKind | null;
  pendingRerunTurnId: string | undefined;
  nextAllowedAt: number;
  // 原因：记录单槽连续超时/失败次数并在成功提交摘要时清零；业务背景：用于计算 1m->2m->4m->8m->10m 指数退避窗口；影响范围：AgentSummarySlot、SessionSummarizer。
  consecutiveFailures: number;
  lastManualAt: number;
  lastPeriodicAt: number;
  archived: boolean;
  summary: SessionSummaryDto | null;
  activeChild: SummaryChildProcessLike | null;
  debounceTimer: unknown | null;
  rerunTimer: unknown | null;
  // 原因：记录最近一次已观测的时间线尾部签名与周期核查互斥标志；业务背景：长回合无 turn.after 时靠尾部签名推进活动水位；影响范围：maybeRunPeriodic。
  lastTimelineSignature: string | null;
  periodicChecking: boolean;
  // 原因：以有界 FIFO 集合记录已完成结束摘要的 turnId 并兼容保留最近一条引用，同时支持无 turnId 退化节流防抖；业务背景：闭合 CR P1-4 跨回合乱序重投旧 turnId；影响范围：handleTurnEnded 与 cancelAgentSummary。
  completedTurnEndIds: Set<string>;
  lastTurnEndSummaryTurnId: string | null;
  scheduledTurnEndId: string | null;
  lastNoTurnIdEndAt: number;
}

// 原因：定义全局并发队列按 agentId 合并占位项结构；业务背景：支持并发上限满时单 Agent 合并去重与 Promise  waiters 唤醒；影响范围：SessionSummarizer 队列调度。
interface QueuedSummaryTask {
  agentId: string;
  paseo: AutoSteerPaseoLike;
  trigger: SummaryTriggerKind;
  endedTurnId?: string;
  enqueuedAtGen: number;
  waiters: Array<(summary: SessionSummaryDto | null) => void>;
}

export interface SessionSummarizerOptions {
  getSettings?: () => SessionDockSettings;
  now?: () => number;
  logger?: Pick<Console, "info" | "warn" | "error">;
  timeoutMs?: number;
  killGraceMs?: number;
  turnDebounceMs?: number;
  manualThrottleMs?: number;
  // 原因：允许构造选项覆盖宿主级全局最大并发摘要数，便于单测验证上限与排队；业务背景：P1-4 并发上限控制；影响范围：SessionSummarizer。
  maxConcurrentRuns?: number;
  grokHomeDir?: string;
  piCommand?: string;
  grokCommand?: string;
  spawnRunner?: SummarySpawnRunner;
  // 原因：允许单测注入 pi 可用模型探测函数（返回 provider/model 列表），生产默认异步执行 pi --list-models 并缓存 5 分钟；业务背景：解耦静态硬编码模型与支持离线测试；影响范围：SessionSummarizer。
  probePiModels?: () => Promise<readonly string[]>;
  piModelProbeTtlMs?: number;
  cleanupGrokSession?: (info: { tmpDir: string; grokHomeDir: string }) => Promise<void> | void;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

// 原因：明确提示词仅输出无 Markdown 围栏严格 JSON 并锁定 allowlist 字段，要求无真实阻塞时 blocked 必须返回 null 且禁止写“未观察到明确阻塞”类解释；业务背景：消除假阻塞红字并提升 JSON 遵循率；影响范围：SUMMARY_SYSTEM_PROMPT。
const SUMMARY_SYSTEM_PROMPT =
  '你是严格客观的会话进度总结助手。仅依据脱敏后的近期会话轨迹，只输出单个无 Markdown 围栏的严格 JSON 对象（禁止输出 ``` 或任何额外前后缀说明），仅允许包含以下字段：{"goal": string, "progress_done": string, "progress_current": string, "blocked": string | null, "review_findings": [{"issue": string, "severity": "high"|"medium"|"low", "fixed": boolean}]}。各文本字段保持精炼：goal/blocked 不超 200 字，progress_done/progress_current 不超 300 字，review_findings 最多 8 条且每条 issue 不超 200 字。无真实阻塞时 blocked 必须返回 null，严禁填写“未观察到明确阻塞”“暂无阻塞”“无”等否定或过程性解释。严禁输出 code_version 字段，也不要编造未在输入中出现的 commit SHA、测试通过或文件修改事实。';

// 原因：固定 Grok --json-schema 参数结构并允许 blocked 为 string 或 null；业务背景：保证结构化输出贴合 SummaryModelOutputSchema；影响范围：grok runner。
const SUMMARY_JSON_SCHEMA_STR = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    goal: { type: "string", maxLength: 300 },
    progress_done: { type: "string", maxLength: 400 },
    progress_current: { type: "string", maxLength: 400 },
    blocked: {
      anyOf: [{ type: "string", maxLength: 300 }, { type: "null" }],
    },
    review_findings: {
      type: "array",
      maxItems: 8,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["issue", "severity", "fixed"],
        properties: {
          issue: { type: "string", maxLength: 240 },
          severity: { type: "string", enum: ["high", "medium", "low"] },
          fixed: { type: "boolean" },
        },
      },
    },
  },
});

function defaultSpawnRunner(
  command: string,
  args: string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv },
): ChildProcess {
  return spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    // 原因：非 Windows 平台启用 detached 创建独立进程组以便按 -pid 强杀整棵子进程树；业务背景：防止 pi/grok 孙子进程变孤儿持续占 CPU；影响范围：defaultSpawnRunner。
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 原因：将时间线条目收敛为紧凑轨迹文本供摘要输入脱敏；业务背景：过滤噪声并控制送入小模型的上下文质量；影响范围：summarizer.ts。
function formatTimelineEntriesForPrompt(entries: readonly AutoSteerTimelineEntryLike[]): string {
  const lines: string[] = [];
  for (const entry of entries) {
    const turnTag = entry.turnId ? `[${entry.turnId}] ` : "";
    const item = entry.item;
    if (item.type === "user_message" && typeof item.text === "string" && item.text.trim()) {
      lines.push(`${turnTag}USER: ${item.text.trim()}`);
    } else if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
      lines.push(`${turnTag}ASSISTANT: ${item.text.trim()}`);
    } else if (item.type === "error" && typeof item.message === "string" && item.message.trim()) {
      lines.push(`${turnTag}ERROR: ${item.message.trim()}`);
    } else if (item.type === "tool_call") {
      const detail = (item.detail ?? {}) as Record<string, unknown>;
      const target =
        typeof detail.command === "string"
          ? detail.command
          : typeof detail.filePath === "string"
            ? detail.filePath
            : typeof detail.query === "string"
              ? detail.query
              : "";
      const errSuffix = item.error ? ` err=${String(item.error)}` : "";
      lines.push(`${turnTag}TOOL(${item.name}:${item.status}): ${target}${errSuffix}`.trim());
    } else if (item.type === "todo" && Array.isArray(item.items)) {
      const todoSummary = item.items
        .map((t) => `${t.completed || t.status === "completed" ? "[x]" : "[ ]"} ${t.text}`)
        .join("; ");
      if (todoSummary) {
        lines.push(`${turnTag}TODO: ${todoSummary}`);
      }
    }
  }
  return lines.join("\n");
}

// 原因：为时间线尾部构造轻量确定性签名；业务背景：长回合运行期间巡检拉取尾部签名变化即可推进 noteActivity；影响范围：maybeRunPeriodic 与 scheduleSummary。
function computeTimelineTailSignature(entries: readonly AutoSteerTimelineEntryLike[]): string {
  if (entries.length === 0) return "";
  const tailParts = entries.slice(-20).map((entry) => {
    const item = entry.item;
    if (item.type === "tool_call") {
      return `${entry.turnId ?? ""}:tool:${item.callId ?? ""}:${item.name}:${item.status}:${item.error ? 1 : 0}`;
    }
    if (item.type === "user_message" || item.type === "assistant_message") {
      const len = typeof item.text === "string" ? item.text.length : 0;
      return `${entry.turnId ?? ""}:${item.type}:${len}`;
    }
    if (item.type === "error") {
      const len = typeof item.message === "string" ? item.message.length : 0;
      return `${entry.turnId ?? ""}:err:${len}`;
    }
    if (item.type === "todo" && Array.isArray(item.items)) {
      return `${entry.turnId ?? ""}:todo:${item.items.map((t) => `${t.completed || t.status === "completed" ? 1 : 0}:${t.text}`).join(",")}`;
    }
    return `${entry.turnId ?? ""}:${item.type}`;
  });
  return `${entries.length}|${tailParts.join("|")}`;
}

function tryParseJsonCandidate(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
    let fenceMatch: RegExpExecArray | null;
    while ((fenceMatch = fenceRegex.exec(trimmed)) !== null) {
      const inner = fenceMatch[1]?.trim();
      if (!inner) continue;
      try {
        return JSON.parse(inner);
      } catch {
        // 继续尝试后续代码块或外层花括号切片
      }
    }
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        // 若末尾存在多余说明花括号，按括号平衡提取首个完整 JSON 对象
        let depth = 0;
        let inString = false;
        let escaped = false;
        let objStart = -1;
        for (let i = firstBrace; i < trimmed.length; i += 1) {
          const ch = trimmed[i]!;
          if (inString) {
            if (escaped) {
              escaped = false;
            } else if (ch === "\\") {
              escaped = true;
            } else if (ch === '"') {
              inString = false;
            }
            continue;
          }
          if (ch === '"') {
            inString = true;
            continue;
          }
          if (ch === "{") {
            if (depth === 0) objStart = i;
            depth += 1;
          } else if (ch === "}" && depth > 0) {
            depth -= 1;
            if (depth === 0 && objStart >= 0) {
              try {
                return JSON.parse(trimmed.slice(objStart, i + 1));
              } catch {
                objStart = -1;
              }
            }
          }
        }
        return null;
      }
    }
    return null;
  }
}

function isMeaningfulPlainTextSummary(cleaned: string): boolean {
  if (!cleaned) return false;
  if (/[\u4e00-\u9fff]/.test(cleaned)) {
    return cleaned.length >= 4;
  }
  return /\s/.test(cleaned) && cleaned.length >= 8;
}

function buildPlainTextFallbackPayload(rawText: string): Record<string, unknown> | null {
  const stripped = rawText
    .replace(/```(?:json)?/gi, "")
    .replace(/```/g, "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!isMeaningfulPlainTextSummary(stripped)) return null;
  return {
    progress_current: stripped,
    review_findings: [],
  };
}

function hasAnySummaryField(candidate: Record<string, unknown>): boolean {
  return (
    typeof candidate.goal === "string" ||
    typeof candidate.progress_done === "string" ||
    typeof candidate.progress_current === "string" ||
    typeof candidate.blocked === "string" ||
    Array.isArray(candidate.review_findings)
  );
}

// 原因：对模型输出的字符串先脱敏再按 Schema 上限截断，避免长文本触发 Zod too_big 丢弃整份摘要，同时不改变非字符串/非数组原类型以保留 Zod 类型校验。
function redactAndTruncateText(value: string, maxLength: number): string {
  const redacted = redactSecrets(value);
  if (redacted.length <= maxLength) return redacted;
  if (maxLength <= 1) return redacted.slice(0, maxLength);
  return `${redacted.slice(0, maxLength - 1)}…`;
}

// 原因：在 SummaryModelOutputSchema.parse 前对对象载荷做安全脱敏与长度收敛，同时原样透传未知键以维持 Schema 的 .strip() 剥离语义。
function clampSummaryModelPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return payload;
  }
  const src = payload as Record<string, unknown>;
  const next: Record<string, unknown> = { ...src };

  const textLimits: ReadonlyArray<readonly [string, number]> = [
    ["goal", 300],
    ["progress_done", 400],
    ["progress_current", 400],
    ["blocked", 300],
  ];
  for (const [key, maxLength] of textLimits) {
    if (typeof src[key] === "string") {
      next[key] = redactAndTruncateText(src[key], maxLength);
    }
  }

  if (Array.isArray(src.review_findings)) {
    next.review_findings = src.review_findings.slice(0, 8).map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return item;
      }
      const finding = item as Record<string, unknown>;
      if (typeof finding.issue !== "string") {
        return finding;
      }
      return {
        ...finding,
        issue: redactAndTruncateText(finding.issue, 240),
      };
    });
  }

  return next;
}

// 原因：从 pi/grok 异构输出信封中提取真实摘要载荷并按 Allowlist Schema 清洗映射为 DTO；业务背景：强制剥离 code_version/commit_sha 及未核验 SHA，并在模型返回带说明文本/纯文本摘要时安全降级；影响范围：SessionSummaryDto。
export function parseAndSanitizeSummaryOutput(
  stdout: string,
  runner: "pi" | "grok",
  model: string,
  nowMs: number,
): SessionSummaryDto {
  const trimmedStdout = stdout.trim();
  if (!trimmedStdout) {
    throw new Error("摘要输出为空");
  }
  const rawParsed = tryParseJsonCandidate(trimmedStdout);
  let payload: unknown;

  if (rawParsed && typeof rawParsed === "object" && !Array.isArray(rawParsed)) {
    const envelope = rawParsed as Record<string, unknown>;
    payload = envelope;
    // 原因：兼容 pi/grok CLI 各类 JSON 信封字段（structuredOutput / structured_output / text / result）；业务背景：闭合真实 CLI 解析兼容缺口；影响范围：parseAndSanitizeSummaryOutput。
    if (envelope.structuredOutput && typeof envelope.structuredOutput === "object" && !Array.isArray(envelope.structuredOutput)) {
      payload = envelope.structuredOutput;
    } else if (envelope.structured_output && typeof envelope.structured_output === "object" && !Array.isArray(envelope.structured_output)) {
      payload = envelope.structured_output;
    } else if (typeof envelope.text === "string") {
      const inner = tryParseJsonCandidate(envelope.text);
      if (inner && typeof inner === "object" && !Array.isArray(inner)) {
        payload = inner;
      } else if (!hasAnySummaryField(envelope)) {
        payload = buildPlainTextFallbackPayload(envelope.text) ?? envelope;
      }
    } else if (typeof envelope.result === "string") {
      const inner = tryParseJsonCandidate(envelope.result);
      if (inner && typeof inner === "object" && !Array.isArray(inner)) {
        payload = inner;
      } else if (!hasAnySummaryField(envelope)) {
        payload = buildPlainTextFallbackPayload(envelope.result) ?? envelope;
      }
    } else if (envelope.result && typeof envelope.result === "object" && !Array.isArray(envelope.result)) {
      payload = envelope.result;
    }
  } else {
    payload = buildPlainTextFallbackPayload(trimmedStdout);
    if (!payload) {
      throw new Error("摘要输出非有效 JSON 对象");
    }
  }

  const parsed = SummaryModelOutputSchema.parse(clampSummaryModelPayload(payload));
  const sanitizeField = (val: string | undefined): string | undefined => {
    if (typeof val !== "string") return undefined;
    const cleaned = stripUnverifiedCommitSha(redactSecrets(val)).trim();
    return cleaned || undefined;
  };

  const dto: SessionSummaryDto = {
    reviewFindings: (parsed.review_findings ?? []).map((f) => ({
      issue: stripUnverifiedCommitSha(redactSecrets(f.issue)).trim(),
      severity: f.severity,
      fixed: f.fixed,
    })),
    runner,
    model,
    updatedAt: new Date(nowMs).toISOString(),
  };

  const goal = sanitizeField(parsed.goal);
  const progressDone = sanitizeField(parsed.progress_done);
  const progressCurrent = sanitizeField(parsed.progress_current);
  // 原因：对脱敏后的 blocked 叠加 normalizeBlockedText 清洗，过滤无阻塞否定句且兼容模型输出 null；业务背景：服务端源头杜绝假红字阻塞；影响范围：parseAndSanitizeSummaryOutput。
  const blocked = normalizeBlockedText(sanitizeField(parsed.blocked ?? undefined));
  if (goal) dto.goal = goal;
  if (progressDone) dto.progressDone = progressDone;
  if (progressCurrent) dto.progressCurrent = progressCurrent;
  if (blocked) dto.blocked = blocked;
  return dto;
}

/**
 * 服务端小模型（`pi`/`grok`）进度摘要调度器：
 * 维护按 `agentId` 的单槽互斥锁、活动水位采样与合并重跑、`turn.after` 回合隔离、
 * 凭据与伪造 SHA 清洗、以及 `45s SIGTERM -> 500ms SIGKILL` 与 Grok 隔离目录定向清理。
 */
export class SessionSummarizer {
  private readonly getSettings: () => SessionDockSettings;
  private readonly now: () => number;
  private readonly logger: Pick<Console, "info" | "warn" | "error">;
  private readonly timeoutMs: number;
  private readonly killGraceMs: number;
  private readonly turnDebounceMs: number;
  private readonly manualThrottleMs: number;
  // 原因：维护宿主级全局并发上限、当前活动运行数与按 agentId 合并的 FIFO 队列；业务背景：闭合 P1-4 全局并发风暴；影响范围：SessionSummarizer。
  private readonly maxConcurrentRuns: number;
  private readonly grokHomeDir: string;
  private readonly piCommand: string;
  private readonly grokCommand: string;
  private readonly spawnRunner: SummarySpawnRunner;
  private readonly probePiModelsOverride?: () => Promise<readonly string[]>;
  private readonly piModelProbeTtlMs: number;
  private readonly cleanupGrokSessionOverride?: SessionSummarizerOptions["cleanupGrokSession"];
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (handle: unknown) => void;
  private readonly slots = new Map<string, AgentSummarySlot>();
  private readonly queuedTasks = new Map<string, QueuedSummaryTask>();
  private activeRunCount = 0;
  private disposed = false;
  private cachedPiModels: readonly string[] | null = null;
  private cachedPiModelsExpiresAt = 0;
  private inflightPiModelProbe: Promise<readonly string[]> | null = null;
  private warnedPiFallbackMessages = new Set<string>();

  constructor(options: SessionSummarizerOptions = {}) {
    this.getSettings = options.getSettings ?? (() => sessionDockSettingsSchema.parse({}));
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger ?? console;
    this.timeoutMs = options.timeoutMs ?? SUMMARY_TIMEOUT_MS;
    this.killGraceMs = options.killGraceMs ?? SUMMARY_KILL_GRACE_MS;
    this.turnDebounceMs = options.turnDebounceMs ?? SUMMARY_TURN_DEBOUNCE_MS;
    this.manualThrottleMs = options.manualThrottleMs ?? SUMMARY_MANUAL_THROTTLE_MS;
    this.maxConcurrentRuns = Math.max(1, Math.floor(options.maxConcurrentRuns ?? SUMMARY_MAX_CONCURRENT_RUNS));
    this.grokHomeDir = options.grokHomeDir ?? (process.env.GROK_HOME?.trim() || path.join(os.homedir(), ".grok"));
    this.piCommand = options.piCommand ?? "pi";
    this.grokCommand = options.grokCommand ?? "grok";
    this.spawnRunner = options.spawnRunner ?? defaultSpawnRunner;
    this.probePiModelsOverride = options.probePiModels;
    this.piModelProbeTtlMs = Math.max(0, options.piModelProbeTtlMs ?? PI_MODEL_PROBE_CACHE_TTL_MS);
    this.cleanupGrokSessionOverride = options.cleanupGrokSession;
    this.setTimeoutFn = options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  }

  private getOrCreateSlot(agentId: string): AgentSummarySlot {
    let slot = this.slots.get(agentId);
    if (!slot) {
      slot = {
        running: false,
        runGeneration: 0,
        latestActivitySeq: 0,
        sampledActivitySeq: 0,
        lastSummarizedSeq: 0,
        pendingRerun: false,
        pendingManualRerun: false,
        pendingRerunTrigger: null,
        pendingRerunTurnId: undefined,
        nextAllowedAt: 0,
        // 原因：新建槽位初始化连续失败计数为 0；业务背景：未发生故障时不进入失败退避；影响范围：getOrCreateSlot。
        consecutiveFailures: 0,
        lastManualAt: 0,
        lastPeriodicAt: 0,
        archived: false,
        summary: null,
        activeChild: null,
        debounceTimer: null,
        rerunTimer: null,
        lastTimelineSignature: null,
        periodicChecking: false,
        completedTurnEndIds: new Set<string>(),
        lastTurnEndSummaryTurnId: null,
        scheduledTurnEndId: null,
        lastNoTurnIdEndAt: 0,
      };
      this.slots.set(agentId, slot);
    }
    return slot;
  }

  /** 递增指定主会话的活动水位序号。 */
  noteActivity(agentId: string): void {
    if (!agentId || this.disposed) return;
    const slot = this.getOrCreateSlot(agentId);
    slot.latestActivitySeq += 1;
  }

  /** 读取当前内存缓存的最新脱敏摘要。 */
  getSummary(agentId: string): SessionSummaryDto | null {
    return this.slots.get(agentId)?.summary ?? null;
  }

  /** 查询当前是否存在运行中或队列等待中的摘要任务。 */
  // 原因：同时将运行中与全局队列等待中视为摘要在途状态；业务背景：保证 refresh-summary/get-hud-state 的 summaryRunning 在并发排队期间保持准确；影响范围：isRunning、server/rpc.ts。
  isRunning(agentId: string): boolean {
    return Boolean(this.slots.get(agentId)?.running || this.queuedTasks.has(agentId));
  }

  /**
   * 原因：暴露未归档摘要槽的 agentId 列表；
   * 业务背景：在宿主未提供 agents.list() 时供 get-hud-state 汇总已跟踪子 Agent 摘要状态；
   * 影响范围：server/rpc.ts。
   */
  getTrackedAgentIds(): string[] {
    const ids: string[] = [];
    for (const [agentId, slot] of this.slots.entries()) {
      if (!slot.archived) {
        ids.push(agentId);
      }
    }
    return ids;
  }

  /** 设定指定主会话下一次允许延后重跑的最早时间戳（主要用于节流/测试注入）。 */
  setNextAllowedAt(agentId: string, timestampMs: number): void {
    const slot = this.getOrCreateSlot(agentId);
    slot.nextAllowedAt = timestampMs;
  }

  /** 返回单槽状态只读快照（用于单测验证水位与并发状态机）。 */
  getSlotSnapshot(agentId: string): SummarySlotSnapshot {
    const slot = this.getOrCreateSlot(agentId);
    return {
      running: slot.running,
      queued: this.queuedTasks.has(agentId),
      runGeneration: slot.runGeneration,
      latestActivitySeq: slot.latestActivitySeq,
      sampledActivitySeq: slot.sampledActivitySeq,
      lastSummarizedSeq: slot.lastSummarizedSeq,
      pendingRerun: slot.pendingRerun,
      nextAllowedAt: slot.nextAllowedAt,
      // 原因：快照透出当前连续失败计数；业务背景：供单测验证指数退避与成功清零；影响范围：getSlotSnapshot。
      consecutiveFailures: slot.consecutiveFailures,
      lastTurnEndSummaryTurnId: slot.lastTurnEndSummaryTurnId,
      summary: slot.summary,
    };
  }

  /** 立即执行单次摘要（用于 `TC-SD001-06` 或手动/显式单次驱动）。 */
  async runOnce(
    paseo: AutoSteerPaseoLike,
    agentId: string,
    options?: { trigger?: SummaryTriggerKind; endedTurnId?: string },
  ): Promise<SessionSummaryDto | null> {
    return this.scheduleSummary(paseo, agentId, options?.trigger ?? "manual", options?.endedTurnId);
  }

  // 原因：将已处理结束摘要的 turnId 登记到每槽有界 FIFO 集合（上限 64 条，超限淘汰最早条目）；业务背景：CR P1-4 拦截不同回合间乱序重投旧 turnId；影响范围：handleTurnEnded。
  private recordCompletedTurnEndId(slot: AgentSummarySlot, turnId: string): void {
    if (slot.completedTurnEndIds.has(turnId)) {
      slot.completedTurnEndIds.delete(turnId);
    }
    slot.completedTurnEndIds.add(turnId);
    while (slot.completedTurnEndIds.size > SUMMARY_MAX_ENDED_TURN_IDS) {
      const oldest = slot.completedTurnEndIds.values().next().value;
      if (oldest === undefined) break;
      slot.completedTurnEndIds.delete(oldest);
    }
    slot.lastTurnEndSummaryTurnId = turnId;
  }

  /** 在回合结束后注册 10s 防抖摘要触发，按 `(agentId, turnId)` 去重并在无 `turnId` 时退化节流防抖。 */
  // 原因：按 (agentId, turnId) 去重同一回合及跨回合乱序重投 turn.after 触发，无 turnId 时退化使用节流窗口防抖；业务背景：闭合 CR P1-4 乱序重投旧 turnId 拉起外部 CLI 问题；影响范围：handleTurnEnded。
  handleTurnEnded(paseo: AutoSteerPaseoLike, agentId: string, endedTurnId?: string | null): void {
    if (this.disposed) return;
    const settings = this.getSettings();
    if (!settings.summaryEnabled) return;

    const slot = this.getOrCreateSlot(agentId);
    if (slot.archived) return;

    const normalizedTurnId = typeof endedTurnId === "string" ? endedTurnId.trim() : "";
    if (normalizedTurnId) {
      // 原因：同一回合已在防抖待触发或属于该槽已处理过的结束回合集合时直接跳过；业务背景：避免乱序重投或重复 turn.after 覆盖新回合摘要；影响范围：handleTurnEnded。
      if (
        slot.scheduledTurnEndId === normalizedTurnId ||
        slot.completedTurnEndIds.has(normalizedTurnId)
      ) {
        return;
      }
      if (slot.debounceTimer !== null) {
        this.clearTimeoutFn(slot.debounceTimer);
        slot.debounceTimer = null;
      }
      slot.scheduledTurnEndId = normalizedTurnId;
      const scheduledGen = slot.runGeneration;
      slot.debounceTimer = this.setTimeoutFn(() => {
        slot.debounceTimer = null;
        if (slot.scheduledTurnEndId === normalizedTurnId) {
          slot.scheduledTurnEndId = null;
        }
        if (this.disposed || slot.archived || slot.runGeneration !== scheduledGen) return;
        if (slot.completedTurnEndIds.has(normalizedTurnId)) return;
        this.recordCompletedTurnEndId(slot, normalizedTurnId);
        void this.scheduleSummary(paseo, agentId, "turn_after", normalizedTurnId);
      }, this.turnDebounceMs);
      return;
    }

    // 原因：缺少 turnId 时退化采用 manualThrottleMs 节流窗口 + turnDebounceMs 防抖；业务背景：兼容不传 turnId 的结束事件并防止高频重复拉起；影响范围：handleTurnEnded。
    const nowMs = this.now();
    if (slot.lastNoTurnIdEndAt > 0 && nowMs - slot.lastNoTurnIdEndAt < this.manualThrottleMs) {
      return;
    }
    if (slot.debounceTimer !== null) {
      this.clearTimeoutFn(slot.debounceTimer);
      slot.debounceTimer = null;
    }
    slot.scheduledTurnEndId = null;
    const scheduledGen = slot.runGeneration;
    slot.debounceTimer = this.setTimeoutFn(() => {
      slot.debounceTimer = null;
      if (this.disposed || slot.archived || slot.runGeneration !== scheduledGen) return;
      const fireNow = this.now();
      if (slot.lastNoTurnIdEndAt > 0 && fireNow - slot.lastNoTurnIdEndAt < this.manualThrottleMs) {
        return;
      }
      slot.lastNoTurnIdEndAt = fireNow;
      void this.scheduleSummary(paseo, agentId, "turn_after");
    }, this.turnDebounceMs);
  }

  /** 按周期设置评估是否触发后台周期摘要；即使存在待消费活动也必须核验 `status === "running"`。 */
  async maybeRunPeriodic(paseo: AutoSteerPaseoLike, agentId: string): Promise<void> {
    if (this.disposed) return;
    const settings = this.getSettings();
    if (!settings.summaryEnabled) return;
    const slot = this.getOrCreateSlot(agentId);
    if (slot.archived || slot.running || slot.periodicChecking || this.queuedTasks.has(agentId)) return;
    // 原因：处于失败退避期时直接跳过周期巡检；业务背景：避免 15s 巡检反复触发已超时/失败会话的 refresh 与 Runner 拉起；影响范围：maybeRunPeriodic。
    if (this.isInFailureBackoff(slot)) {
      return;
    }
    const intervalMs = settings.summaryIntervalSec * 1000;
    if (slot.lastPeriodicAt > 0 && this.now() - slot.lastPeriodicAt < intervalMs) {
      return;
    }

    // 原因：无论是否已有待消费活动，周期摘要巡检都必须先核验准入资格与严格 running 状态，再按需拉取尾部签名；业务背景：防止带 pendingActivity 的 idle 子 Agent 在巡检中被拉起；影响范围：maybeRunPeriodic。
    slot.periodicChecking = true;
    try {
      const eligible = await assertEligibleSummaryOrManualSteerAgent(paseo, agentId);
      if (!eligible.ok || this.disposed || slot.archived || slot.running || this.queuedTasks.has(agentId)) return;
      if (eligible.agent.status !== "running") {
        return;
      }
      if (slot.latestActivitySeq <= slot.lastSummarizedSeq) {
        const page = await eligible.handle.timeline.refetch({
          direction: "tail",
          limit: 120,
          wholeTurns: true,
        });
        if (this.disposed || slot.archived || slot.running || this.queuedTasks.has(agentId)) return;
        const nextSig = computeTimelineTailSignature(page.entries);
        if (!nextSig || nextSig === slot.lastTimelineSignature) {
          return;
        }
        slot.lastTimelineSignature = nextSig;
        this.noteActivity(agentId);
      }
    } finally {
      slot.periodicChecking = false;
    }

    if (slot.latestActivitySeq <= slot.lastSummarizedSeq) return;
    slot.lastPeriodicAt = this.now();
    await this.scheduleSummary(paseo, agentId, "periodic");
  }

  /**
   * 统一摘要调度入口：执行单槽互斥、全局并发排队合并、水位采样、`turn_after` 严格按回合过滤、脱敏及子进程生命周期管理。
   */
  async scheduleSummary(
    paseo: AutoSteerPaseoLike,
    agentId: string,
    trigger: SummaryTriggerKind,
    endedTurnId?: string,
  ): Promise<SessionSummaryDto | null> {
    if (this.disposed) return null;
    const settings = this.getSettings();
    const slot = this.getOrCreateSlot(agentId);
    if (!settings.summaryEnabled || slot.archived) {
      return slot.summary;
    }

    if (slot.running) {
      slot.pendingRerun = true;
      if (trigger === "manual") {
        slot.pendingManualRerun = true;
      }
      // 原因：记录运行中合并重跑的最高优先级触发原因与回合号；业务背景：防止运行期间新到的 turn_after/manual 重跑降级；影响范围：maybeSchedulePendingRerun。
      if (!slot.pendingRerunTrigger || TRIGGER_PRIORITY[trigger] >= TRIGGER_PRIORITY[slot.pendingRerunTrigger]) {
        slot.pendingRerunTrigger = trigger;
        slot.pendingRerunTurnId = trigger === "turn_after" ? endedTurnId : undefined;
      }
      return slot.summary;
    }

    if (trigger === "periodic" && slot.summary !== null && slot.latestActivitySeq <= slot.lastSummarizedSeq) {
      return slot.summary;
    }

    // 原因：非 manual 自动调度在失败退避期内直接跳过，保留 manual 手动刷新通道不受失败退避阻断；业务背景：彻底消除超时后自动重跑风暴；影响范围：scheduleSummary。
    if (trigger !== "manual" && this.isInFailureBackoff(slot)) {
      return slot.summary;
    }

    // 原因：全局并发已满或当前 agentId 已在队列中时，按 agentId 合并占位并保留最高优先级触发原因；业务背景：满足 P1-4 小型宿主全局并发上限与去重排队；影响范围：scheduleSummary、drainQueue。
    if (this.activeRunCount >= this.maxConcurrentRuns || this.queuedTasks.has(agentId)) {
      return this.enqueueOrMergeTask(paseo, agentId, slot, trigger, endedTurnId);
    }

    return this.startSlotExecution(paseo, agentId, trigger, endedTurnId);
  }

  // 原因：将并发满时的同 agentId 请求合并为单个队列占位并升级触发优先级；业务背景：避免多源触发重复排队；影响范围：enqueueOrMergeTask。
  private enqueueOrMergeTask(
    paseo: AutoSteerPaseoLike,
    agentId: string,
    slot: AgentSummarySlot,
    trigger: SummaryTriggerKind,
    endedTurnId?: string,
  ): Promise<SessionSummaryDto | null> {
    return new Promise<SessionSummaryDto | null>((resolve) => {
      const existing = this.queuedTasks.get(agentId);
      if (existing) {
        existing.paseo = paseo;
        existing.enqueuedAtGen = slot.runGeneration;
        if (TRIGGER_PRIORITY[trigger] > TRIGGER_PRIORITY[existing.trigger]) {
          existing.trigger = trigger;
          existing.endedTurnId = trigger === "turn_after" ? endedTurnId : undefined;
        } else if (trigger === "turn_after" && existing.trigger === "turn_after") {
          existing.endedTurnId = endedTurnId;
        }
        existing.waiters.push(resolve);
        return;
      }

      this.queuedTasks.set(agentId, {
        agentId,
        paseo,
        trigger,
        endedTurnId: trigger === "turn_after" ? endedTurnId : undefined,
        enqueuedAtGen: slot.runGeneration,
        waiters: [resolve],
      });
    });
  }

  // 原因：占用全局并发槽与单槽互斥后实际执行准入复核、时间线抓取与 Runner 调用，并在 finally 释放计数并出队下一项；业务背景：P1-4 并发控制核心状态机；影响范围：SessionSummarizer。
  private async startSlotExecution(
    paseo: AutoSteerPaseoLike,
    agentId: string,
    trigger: SummaryTriggerKind,
    endedTurnId?: string,
  ): Promise<SessionSummaryDto | null> {
    const slot = this.getOrCreateSlot(agentId);
    // 原因：在任何 await 前同步递增全局运行计数并占位 running 与 sampledActivitySeq；业务背景：消除并发上限穿透与异步 refetch 期间双重并发 spawn；影响范围：全局并发上限与单槽互斥。
    this.activeRunCount += 1;
    slot.running = true;
    slot.pendingRerun = false;
    slot.pendingManualRerun = false;
    slot.pendingRerunTrigger = null;
    slot.pendingRerunTurnId = undefined;
    const capturedGen = slot.runGeneration;
    const sampledSeq = slot.latestActivitySeq;
    slot.sampledActivitySeq = sampledSeq;

    try {
      // 原因：周期/回合结束/手动摘要统一改用主子统一准入校验；业务背景：放行合格子 Agent 并拒绝不合格目标；影响范围：startSlotExecution。
      const eligible = await assertEligibleSummaryOrManualSteerAgent(paseo, agentId);
      if (!eligible.ok || this.disposed || slot.archived || slot.runGeneration !== capturedGen) {
        return slot.summary;
      }
      // 原因：周期摘要在 refresh 后再次确认仍为 running，若已非 running 则跳过启动 Runner；业务背景：闭合 P1-4 排队或异步间隙状态过期漏洞；影响范围：periodic 摘要守卫。
      if (trigger === "periodic" && eligible.agent.status !== "running") {
        return slot.summary;
      }

      const page = await eligible.handle.timeline.refetch({
        direction: "tail",
        limit: 120,
        wholeTurns: true,
      });

      const latestSettings = this.getSettings();
      if (this.disposed || slot.archived || slot.runGeneration !== capturedGen || !latestSettings.summaryEnabled) {
        return slot.summary;
      }
      if (trigger === "periodic") {
        // 原因：时间线拉取完毕准备启动 Runner 前再读取当前快照确认仍为 running；业务背景：进一步收窄异步窗口；影响范围：periodic 摘要守卫。
        const currentSnap = eligible.handle.current();
        if (currentSnap && currentSnap.status !== "running") {
          return slot.summary;
        }
      }

      // 原因：turn.after 携带 endedTurnId 时严格过滤 entry.turnId === endedTurnId，过滤为空直接放弃；无 endedTurnId 时保留尾部窗口；业务背景：闭合 A/B 回合混染同时兼容无 turnId 防抖；影响范围：turn_after 摘要。
      const selectedEntries =
        trigger === "turn_after" && endedTurnId
          ? page.entries.filter((entry) => entry.turnId === endedTurnId)
          : page.entries;
      if (trigger === "turn_after" && endedTurnId && selectedEntries.length === 0) {
        return slot.summary;
      }

      const fetchedSig = computeTimelineTailSignature(page.entries);
      const rawPromptText = formatTimelineEntriesForPrompt(selectedEntries);
      if (!rawPromptText.trim()) {
        return slot.summary;
      }
      const sanitizedPrompt = sanitizeSummaryInput(rawPromptText, SUMMARY_MAX_INPUT_BYTES);
      if (!sanitizedPrompt.trim()) {
        return slot.summary;
      }

      const runner = latestSettings.summaryRunner;
      const configuredModel = resolveEffectiveSummaryModel(runner, latestSettings.summaryModel);
      const nextSummary = await this.executeRunner(slot, capturedGen, runner, configuredModel, sanitizedPrompt);

      if (
        nextSummary &&
        !this.disposed &&
        !slot.archived &&
        slot.runGeneration === capturedGen &&
        this.getSettings().summaryEnabled
      ) {
        slot.summary = nextSummary;
        slot.lastSummarizedSeq = sampledSeq;
        // 原因：成功提交有效摘要时清零连续失败计数；业务背景：恢复后续正常周期与回合结束自动调度；影响范围：startSlotExecution。
        slot.consecutiveFailures = 0;
        // 原因：成功提交摘要时同步更新已消费的时间线尾部签名；业务背景：避免下个周期对未变化长回合重复触发；影响范围：maybeRunPeriodic 水位判定。
        if (fetchedSig) {
          slot.lastTimelineSignature = fetchedSig;
        }
      } else if (
        !nextSummary &&
        !this.disposed &&
        !slot.archived &&
        slot.runGeneration === capturedGen &&
        this.getSettings().summaryEnabled
      ) {
        // 原因：executeRunner 返回 null（超时、非零退出或无效摘要）且非主动取消时记录失败并进入指数退避；业务背景：防止零退避空转；影响范围：startSlotExecution。
        this.recordExecutionFailure(slot);
      }
      return slot.summary;
    } catch (error) {
      // 原因：Runner 执行或输出解析抛出异常且非主动取消时同样计入连续失败并触发指数退避；业务背景：防止持续报错引发空转；影响范围：startSlotExecution。
      if (
        !this.disposed &&
        !slot.archived &&
        slot.runGeneration === capturedGen &&
        this.getSettings().summaryEnabled
      ) {
        this.recordExecutionFailure(slot);
      }
      const safeErr = redactSecrets(errorText(error));
      this.logger.warn(`[session-dock] 摘要执行异常 (${agentId}): ${safeErr}`);
      return slot.summary;
    } finally {
      slot.running = false;
      slot.activeChild = null;
      this.activeRunCount = Math.max(0, this.activeRunCount - 1);
      this.maybeSchedulePendingRerun(paseo, agentId, slot);
      this.drainQueue();
    }
  }

  // 原因：在任意任务结束释放并发槽后按 FIFO 顺序出队并同步占位启动下一个排队摘要；业务背景：保障排队任务自动消费且永不突破 maxConcurrentRuns；影响范围：drainQueue。
  private drainQueue(): void {
    if (this.disposed) return;
    while (this.activeRunCount < this.maxConcurrentRuns && this.queuedTasks.size > 0) {
      const nextEntry = this.queuedTasks.entries().next();
      if (nextEntry.done) break;
      const [nextAgentId, task] = nextEntry.value;
      this.queuedTasks.delete(nextAgentId);

      const slot = this.getOrCreateSlot(nextAgentId);
      if (
        slot.archived ||
        slot.running ||
        slot.runGeneration !== task.enqueuedAtGen ||
        !this.getSettings().summaryEnabled
      ) {
        for (const resolve of task.waiters) {
          resolve(slot.summary);
        }
        continue;
      }

      if (task.trigger === "periodic" && slot.summary !== null && slot.latestActivitySeq <= slot.lastSummarizedSeq) {
        for (const resolve of task.waiters) {
          resolve(slot.summary);
        }
        continue;
      }

      // 原因：出队时若非 manual 任务已处于失败退避期则直接跳过并唤醒等待者；业务背景：闭合排队期间进入退避后的绕过窗口；影响范围：drainQueue。
      if (task.trigger !== "manual" && this.isInFailureBackoff(slot)) {
        for (const resolve of task.waiters) {
          resolve(slot.summary);
        }
        continue;
      }

      const promise = this.startSlotExecution(task.paseo, nextAgentId, task.trigger, task.endedTurnId);
      void promise.then(
        (summary) => {
          for (const resolve of task.waiters) {
            resolve(summary);
          }
        },
        () => {
          for (const resolve of task.waiters) {
            resolve(slot.summary);
          }
        },
      );
    }
  }

  private maybeSchedulePendingRerun(
    paseo: AutoSteerPaseoLike,
    agentId: string,
    slot: AgentSummarySlot,
  ): void {
    if (this.disposed || slot.archived || !this.getSettings().summaryEnabled) return;
    if (!slot.pendingRerun || slot.rerunTimer !== null) return;
    const hasUnconsumed = slot.latestActivitySeq > slot.lastSummarizedSeq || slot.pendingManualRerun;
    if (!hasUnconsumed) {
      slot.pendingRerun = false;
      slot.pendingManualRerun = false;
      slot.pendingRerunTrigger = null;
      slot.pendingRerunTurnId = undefined;
      return;
    }

    // 原因：保留 pendingManualRerun/pendingRerunTrigger 触发来源语义并在放锁后按对应原因重跑；业务背景：避免运行中手动或回合结束刷新丢失语义；影响范围：maybeSchedulePendingRerun。
    const rerunTrigger: SummaryTriggerKind = slot.pendingManualRerun
      ? "manual"
      : (slot.pendingRerunTrigger ?? "periodic");
    const rerunTurnId = rerunTrigger === "turn_after" ? slot.pendingRerunTurnId : undefined;
    slot.pendingRerun = false;
    slot.pendingManualRerun = false;
    slot.pendingRerunTrigger = null;
    slot.pendingRerunTurnId = undefined;
    // 原因：非 manual 合并重跑若当前处于失败退避期则直接放弃，不挂定时也不 0ms 立即重跑；业务背景：消除超时期间新事件触发的 0ms 死循环重跑并避免长定时泄露；影响范围：maybeSchedulePendingRerun。
    if (rerunTrigger !== "manual" && this.isInFailureBackoff(slot)) {
      return;
    }
    const scheduledGen = slot.runGeneration;
    // 原因：manual 重跑仅遵循 manualThrottleMs 不被失败退避 nextAllowedAt 阻断，其余触发沿用 nextAllowedAt；业务背景：保留原有手动节流与延迟重跑语义；影响范围：maybeSchedulePendingRerun。
    const targetAllowedAt =
      rerunTrigger === "manual"
        ? slot.lastManualAt > 0
          ? slot.lastManualAt + this.manualThrottleMs
          : 0
        : slot.nextAllowedAt;
    const delay = Math.max(0, targetAllowedAt - this.now());
    slot.rerunTimer = this.setTimeoutFn(() => {
      slot.rerunTimer = null;
      if (this.disposed || slot.archived || slot.runGeneration !== scheduledGen) return;
      void this.scheduleSummary(paseo, agentId, rerunTrigger, rerunTurnId);
    }, delay);
  }

  // 原因：判定单槽当前是否处于连续失败导致的退避窗口内；业务背景：将失败退避与无失败时的手动/测试 nextAllowedAt 语义隔离；影响范围：maybeRunPeriodic/scheduleSummary/drainQueue/maybeSchedulePendingRerun。
  private isInFailureBackoff(slot: AgentSummarySlot): boolean {
    return slot.consecutiveFailures > 0 && this.now() < slot.nextAllowedAt;
  }

  // 原因：递增单槽连续失败计数并按 1m->2m->4m->8m->10m 封顶推进 nextAllowedAt；业务背景：抑制超时/故障下的高频重试风暴；影响范围：startSlotExecution。
  private recordExecutionFailure(slot: AgentSummarySlot): void {
    slot.consecutiveFailures += 1;
    const backoffMs = Math.min(
      SUMMARY_FAILURE_BACKOFF_MAX_MS,
      SUMMARY_FAILURE_BACKOFF_BASE_MS * 2 ** (slot.consecutiveFailures - 1),
    );
    slot.nextAllowedAt = Math.max(slot.nextAllowedAt, this.now() + backoffMs);
  }

  // 原因：非 Windows 下优先按负 pid 向整棵进程组发送终止信号，捕获 ESRCH/EPERM 后回退直系 child.kill；业务背景：彻底终止 pi/grok 派生的孙子进程树；影响范围：terminateChildWithGrace。
  private killChildProcessTree(child: SummaryChildProcessLike, signal: NodeJS.Signals): void {
    const pid = child.pid;
    if (process.platform !== "win32" && typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(-pid, signal);
        return;
      } catch (error) {
        // 原因：仅在进程组不存在(ESRCH)或权限受限(EPERM)时回退直系 kill，兼容非 detached 子进程与测试 Mock 假 pid；业务背景：避免跨环境报错中断回收；影响范围：killChildProcessTree。
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code !== "ESRCH" && code !== "EPERM") {
          throw error;
        }
      }
    }
    child.kill(signal);
  }

  private terminateChildWithGrace(child: SummaryChildProcessLike): void {
    try {
      // 原因：优先按进程组发送 SIGTERM 通知子进程及孙子进程优雅退出；业务背景：回收整棵摘要进程树；影响范围：terminateChildWithGrace。
      this.killChildProcessTree(child, "SIGTERM");
    } catch {
      return;
    }
    const graceTimer = this.setTimeoutFn(() => {
      try {
        // 原因：无论 child.killed 标志如何，宽限期满均按进程组补发 SIGKILL 强制收口；业务背景：处理忽略 SIGTERM 的僵死子进程与孙子进程；影响范围：terminateChildWithGrace。
        this.killChildProcessTree(child, "SIGKILL");
      } catch {
        // 进程已退出时忽略 ESRCH
      }
    }, this.killGraceMs);
    const clearGraceTimer = () => {
      // 原因：子进程正常关闭或报错退出时立即清理 SIGKILL 宽限定时器；业务背景：防止无效 timer 残留；影响范围：terminateChildWithGrace。
      this.clearTimeoutFn(graceTimer);
    };
    child.once("close", clearGraceTimer);
    child.once("error", clearGraceTimer);
  }

  private async cleanupGrokResidue(tmpDir: string, realTmpDir: string | null): Promise<void> {
    if (this.cleanupGrokSessionOverride) {
      await this.cleanupGrokSessionOverride({ tmpDir, grokHomeDir: this.grokHomeDir });
      return;
    }
    const candidates = new Set<string>([tmpDir]);
    if (realTmpDir) candidates.add(realTmpDir);
    for (const dirPath of candidates) {
      const encoded = encodeURIComponent(dirPath);
      const grokSessionPath = path.join(this.grokHomeDir, "sessions", encoded);
      await rm(grokSessionPath, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // 原因：按短 TTL（默认 5 分钟）缓存 pi --list-models 探测结果并合并并发探测请求，避免每次摘要都启动额外子进程；业务背景：动态适配 pcc 等新模型；影响范围：resolvePiRuntimeModel。
  private async getAvailablePiModels(forceRefresh = false): Promise<readonly string[]> {
    const nowMs = this.now();
    if (!forceRefresh && this.cachedPiModels !== null && nowMs < this.cachedPiModelsExpiresAt) {
      return this.cachedPiModels;
    }
    if (this.inflightPiModelProbe) {
      return this.inflightPiModelProbe;
    }

    const probePromise = (async (): Promise<readonly string[]> => {
      try {
        const list = this.probePiModelsOverride
          ? await this.probePiModelsOverride()
          : await new Promise<readonly string[]>((resolve, reject) => {
              // 原因：探测可用模型时一并禁用扩展/MCP/技能并开启离线模式，避免加载全量插件导致冷启动超过 5s 超时而回退失效全局默认模型；业务背景：实测耗时由 2.4s+ 降至 ~0.3s；影响范围：getAvailablePiModels。
              execFile(
                this.piCommand,
                [...PI_LIST_MODELS_ARGS],
                { timeout: PI_MODEL_PROBE_TIMEOUT_MS, env: process.env },
                (err, stdout) => {
                  if (err || typeof stdout !== "string") {
                    reject(err ?? new Error("pi --list-models returned non-string stdout"));
                    return;
                  }
                  resolve(parsePiListModelsOutput(stdout));
                },
              );
            });
        this.cachedPiModels = list;
        // 原因：探测返回空列表时仅短缓存（<=30s）避免把偶发探测失败钉死 5 分钟反复命中失效默认模型；业务背景：消除 5 分钟连续 404 刷屏；影响范围：getAvailablePiModels。
        this.cachedPiModelsExpiresAt =
          this.now() + (list.length > 0 ? this.piModelProbeTtlMs : Math.min(this.piModelProbeTtlMs, PI_MODEL_PROBE_EMPTY_TTL_MS));
        return list;
      } catch {
        this.cachedPiModels = [];
        this.cachedPiModelsExpiresAt = this.now() + Math.min(this.piModelProbeTtlMs, PI_MODEL_PROBE_EMPTY_TTL_MS);
        return [];
      } finally {
        this.inflightPiModelProbe = null;
      }
    })();

    this.inflightPiModelProbe = probePromise;
    return probePromise;
  }

  private warnOncePiFallback(key: string, message: string): void {
    if (this.warnedPiFallbackMessages.has(key)) return;
    if (this.warnedPiFallbackMessages.size >= 32) {
      this.warnedPiFallbackMessages.clear();
    }
    this.warnedPiFallbackMessages.add(key);
    this.logger.warn(message);
  }

  // 原因：当 pi 模型配置为空（默认或旧值 magpie/group/normal 已被规范化为空）时，先尝试探测可用轻量模型；未探测到则不传 --model 直接使用用户 ~/.pi 全局默认模型；业务背景：根治 Model not found；影响范围：executeRunner。
  private async resolvePiRuntimeModel(configuredModel: string, forceRefresh = false): Promise<string | null> {
    if (configuredModel) {
      return configuredModel;
    }
    // 原因：单测注入 mock spawnRunner 但未注入 probePiModels 时跳过真实系统 pi 探测，保持单测完全离线确定性（直接不传 --model 走 pi 默认）；业务背景：保护离线测试稳定性；影响范围：resolvePiRuntimeModel。
    if (!this.probePiModelsOverride && this.spawnRunner !== defaultSpawnRunner) {
      return null;
    }
    const available = await this.getAvailablePiModels(forceRefresh);
    return pickPreferredPiSummaryModel(available);
  }

  private async executeRunner(
    slot: AgentSummarySlot,
    capturedGen: number,
    runner: "pi" | "grok",
    model: string,
    sanitizedPrompt: string,
  ): Promise<SessionSummaryDto | null> {
    let tmpDir: string | null = null;
    let realTmpDir: string | null = null;

    try {
      let command: string;
      let args: string[];
      let cwd: string | undefined;
      let env: NodeJS.ProcessEnv = { ...process.env };
      let effectiveModel = model;

      if (runner === "grok") {
        tmpDir = await mkdtemp(path.join(os.tmpdir(), "session-dock-sum-"));
        realTmpDir = await realpath(tmpDir).catch(() => null);
        const promptFilePath = path.join(tmpDir, "prompt.txt");
        await writeFile(promptFilePath, sanitizedPrompt, { encoding: "utf8", mode: 0o600 });
        command = this.grokCommand;
        cwd = tmpDir;
        // 原因：注入 GROK_MEMORY=0 与 GROK_SESSION_SEARCH=0 禁用跨会话记忆读写；业务背景：零污染运行 Grok CLI；影响范围：grok subprocess env。
        env = {
          ...env,
          GROK_MEMORY: "0",
          GROK_SESSION_SEARCH: "0",
        };
        args = [
          "--model",
          model,
          "--reasoning-effort",
          "low",
          "--deny",
          "*",
          "--no-subagents",
          "--disable-web-search",
          "--permission-mode",
          "dontAsk",
          "--max-turns",
          "3",
          "--output-format",
          "json",
          "--json-schema",
          SUMMARY_JSON_SCHEMA_STR,
          "--prompt-file",
          promptFilePath,
        ];
      } else {
        const resolvedPiModel = await this.resolvePiRuntimeModel(model);
        if (this.disposed || slot.archived || slot.runGeneration !== capturedGen) {
          return null;
        }
        effectiveModel = resolvedPiModel ?? PI_DEFAULT_MODEL_DTO_LABEL;
        command = this.piCommand;
        args = buildPiSummaryArgs(resolvedPiModel, sanitizedPrompt);
      }

      if (this.disposed || slot.archived || slot.runGeneration !== capturedGen) {
        return null;
      }

      const runChildOnce = async (
        runArgs: string[],
      ): Promise<{ timedOut: boolean; code: number | null; error?: unknown; stdout: string; stderr: string }> => {
        const child = this.spawnRunner(command, runArgs, { cwd, env, prompt: sanitizedPrompt });
        slot.activeChild = child;

        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        child.stdout?.on("data", (chunk: Buffer | string) => {
          stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        });
        child.stderr?.on("data", (chunk: Buffer | string) => {
          stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        });

        let timedOut = false;
        const runResult = await new Promise<{ code: number | null; error?: unknown }>((resolve) => {
          let settled = false;
          // 原因：跟踪超时强杀后的 close 挂死兜底定时器句柄；业务背景：正常 close/error 时必须及时清理避免泄露 timer；影响范围：executeRunner。
          let forceFinishHandle: unknown | null = null;
          const finish = (res: { code: number | null; error?: unknown }) => {
            if (settled) return;
            settled = true;
            this.clearTimeoutFn(timeoutHandle);
            // 原因：收口时一并清理强制兜底定时器防止悬空 timer；业务背景：避免正常关闭后延迟触发或拖慢进程退出；影响范围：executeRunner。
            if (forceFinishHandle !== null) {
              this.clearTimeoutFn(forceFinishHandle);
              forceFinishHandle = null;
            }
            resolve(res);
          };

          const timeoutHandle = this.setTimeoutFn(() => {
            timedOut = true;
            this.terminateChildWithGrace(child);
            // 原因：在 killGraceMs + 500ms 后强制结束 Promise，防止孙子进程继承管道导致 close 永不触发；业务背景：保障释放 slot.running、activeRunCount 与 finally 清理 grok 临时目录；影响范围：executeRunner。
            forceFinishHandle = this.setTimeoutFn(() => {
              forceFinishHandle = null;
              finish({ code: null, error: new Error("kill-grace-timeout") });
            }, this.killGraceMs + SUMMARY_FORCE_FINISH_GRACE_MS);
          }, this.timeoutMs);

          child.once("error", (err) => {
            // 原因：子进程启动失败（如 ENOENT）时可能不会触发 close；业务背景：保证不挂死互斥锁；影响范围：executeRunner。
            finish({ code: null, error: err });
          });
          child.once("close", (code) => {
            finish({ code });
          });
        });

        return {
          timedOut,
          code: runResult.code,
          error: runResult.error,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: redactSecrets(Buffer.concat(stderrChunks).toString("utf8").trim()),
        };
      };

      let attemptStartedAt = this.now();
      let outcome = await runChildOnce(args);
      if (this.disposed || slot.archived || slot.runGeneration !== capturedGen) {
        return null;
      }

      // 原因：当 pi 因指定模型或全局默认模型不可路由/不存在失败时（含 404 MODEL_NOT_ROUTABLE），强制刷新探测可用轻量模型重试一次并去重告警；业务背景：消除默认模型失效或探测超时后的连续 404；影响范围：pi runner。
      if (
        runner === "pi" &&
        !outcome.timedOut &&
        !outcome.error &&
        outcome.code !== 0 &&
        isModelNotFoundError(outcome.stderr)
      ) {
        const failedModel = effectiveModel;
        const hadExplicitModel = args.includes("--model");
        const fallbackModel = await this.resolvePiRuntimeModel("", true);
        if (this.disposed || slot.archived || slot.runGeneration !== capturedGen) {
          return null;
        }
        const retryModel = fallbackModel && fallbackModel !== failedModel ? fallbackModel : null;
        if (retryModel !== null || hadExplicitModel) {
          this.warnOncePiFallback(
            failedModel,
            `[session-dock] 摘要模型 "${failedModel}" 不可用，已自动回退至 ${retryModel ?? "pi 全局默认"}`,
          );
          effectiveModel = retryModel ?? PI_DEFAULT_MODEL_DTO_LABEL;
          const retryArgs = buildPiSummaryArgs(retryModel, sanitizedPrompt);
          attemptStartedAt = this.now();
          outcome = await runChildOnce(retryArgs);
          if (this.disposed || slot.archived || slot.runGeneration !== capturedGen) {
            return null;
          }
        }
      }

      if (outcome.timedOut || outcome.error || outcome.code !== 0) {
        const elapsedMs = Math.max(0, this.now() - attemptStartedAt);
        const reason = outcome.timedOut
          ? `超时(${this.timeoutMs}ms)`
          : outcome.error
            ? redactSecrets(errorText(outcome.error))
            : `exit=${outcome.code ?? "null"} ${outcome.stderr}`;
        this.logger.warn(
          `[session-dock] 摘要子进程未成功完成 (runner=${runner}, model=${effectiveModel}, elapsed=${elapsedMs}ms): ${reason}`,
        );
        return null;
      }

      return parseAndSanitizeSummaryOutput(outcome.stdout, runner, effectiveModel, this.now());
    } finally {
      // 原因：必须等待临时目录及本次 Grok 会话残留全部清理完毕再退出 executeRunner，确保清理完成前绝不释放单槽互斥锁；业务背景：闭合 TC-SD001-07 清理时序要求；影响范围：互斥锁释放顺序。
      if (tmpDir) {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        await this.cleanupGrokResidue(tmpDir, realTmpDir);
      }
    }
  }

  /**
   * 处理 `session-dock.refresh-summary` RPC 请求，严格按 5 分支顺序校验与节流并返回满足 Schema 的响应。
   */
  async handleRefreshSummaryRpc(
    paseo: AutoSteerPaseoLike,
    agentId: string,
    autoSteer: AutoSteerController,
  ): Promise<RefreshSummaryOutput> {
    // 原因：refresh-summary RPC 放行合格主会话与直属子 Agent；业务背景：支持前端触发子 Agent 进度摘要刷新；影响范围：handleRefreshSummaryRpc。
    const eligible = await assertEligibleSummaryOrManualSteerAgent(paseo, agentId);
    if (!eligible.ok) {
      return {
        ok: false,
        code: "INVALID_TARGET",
        message: eligible.message,
        state: null,
      };
    }

    const activeTurnId = eligible.agent.activeTurn?.turnId ?? null;
    const settings = this.getSettings();
    const slot = this.getOrCreateSlot(agentId);
    const buildState = async () => ({
      agentId,
      summary: slot.summary,
      // 原因：改用 isRunning(agentId) 统一反映在跑与排队态；业务背景：并发满排队时仍向前端准确返回 summaryRunning=true；影响范围：handleRefreshSummaryRpc。
      summaryRunning: this.isRunning(agentId),
      autoSteer: await autoSteer.getAutoSteerInfo(agentId, activeTurnId),
    });

    if (!settings.summaryEnabled) {
      return {
        ok: false,
        code: "SUMMARY_DISABLED",
        message: "小模型进度摘要功能已在设置中关闭",
        state: await buildState(),
      };
    }

    const nowMs = this.now();
    if (slot.lastManualAt > 0 && nowMs - slot.lastManualAt < this.manualThrottleMs) {
      const retryAfterMs = Math.max(0, slot.lastManualAt + this.manualThrottleMs - nowMs);
      return {
        ok: false,
        code: "THROTTLED",
        message: "刷新过于频繁，请稍后再试",
        retryAfterMs,
        state: await buildState(),
      };
    }

    if (slot.running || this.queuedTasks.has(agentId)) {
      if (slot.running) {
        slot.pendingRerun = true;
        slot.pendingManualRerun = true;
        slot.pendingRerunTrigger = "manual";
        slot.pendingRerunTurnId = undefined;
      } else {
        // 原因：仅在全局队列排队时原地将触发原因升级为 manual；业务背景：避免重复排队并保证出队后按手动刷新执行；影响范围：handleRefreshSummaryRpc。
        const queued = this.queuedTasks.get(agentId);
        if (queued) {
          queued.trigger = "manual";
          queued.endedTurnId = undefined;
        }
      }
      return {
        ok: false,
        code: "ALREADY_RUNNING",
        message: "摘要任务正在执行中，完成后将合并重跑",
        state: await buildState(),
      };
    }

    slot.lastManualAt = nowMs;
    slot.nextAllowedAt = Math.max(slot.nextAllowedAt, nowMs + this.manualThrottleMs);
    // 原因：同步启动后台执行以置 running=true 后立即返回 OK 响应，避免长子进程阻塞 RPC 超时；业务背景：配合前端轮询展示 summaryRunning；影响范围：refresh-summary。
    void this.scheduleSummary(paseo, agentId, "manual");

    return {
      ok: true,
      code: "OK",
      message: "已触发进度摘要刷新",
      state: await buildState(),
    };
  }

  /** 响应 Settings 变更：当关闭摘要、切换 runner 或切换模型时取消所有在途摘要任务并丢弃迟到结果。 */
  handleSettingsChanged(prev: SessionDockSettings, next: SessionDockSettings): void {
    const shouldCancelAll =
      !next.summaryEnabled ||
      prev.summaryRunner !== next.summaryRunner ||
      prev.summaryModel !== next.summaryModel;
    if (!shouldCancelAll) return;

    for (const agentId of this.slots.keys()) {
      this.cancelAgentSummary(agentId);
    }
  }

  /** 取消指定会话在途摘要、清定时器、递增 runGeneration 并向在途子进程发送终止信号。 */
  cancelAgentSummary(agentId: string, options?: { archived?: boolean }): void {
    const slot = this.slots.get(agentId);
    if (!slot) return;

    slot.runGeneration += 1;
    slot.pendingRerun = false;
    slot.pendingManualRerun = false;
    slot.pendingRerunTrigger = null;
    slot.pendingRerunTurnId = undefined;
    slot.scheduledTurnEndId = null;
    // 原因：取消或归档清理槽位时同步清空已处理 turnId 去重集合；业务背景：避免设置重置或归档后残留旧回合去重记录；影响范围：cancelAgentSummary。
    slot.completedTurnEndIds.clear();
    slot.lastTurnEndSummaryTurnId = null;
    if (options?.archived) {
      slot.archived = true;
    }
    const queued = this.queuedTasks.get(agentId);
    if (queued) {
      // 原因：取消或归档会话时立即移除全局队列占位并唤醒等待者；业务背景：防止已取消任务滞留队列或泄漏 Promise；影响范围：cancelAgentSummary。
      this.queuedTasks.delete(agentId);
      for (const resolve of queued.waiters) {
        resolve(slot.summary);
      }
    }
    if (slot.debounceTimer !== null) {
      this.clearTimeoutFn(slot.debounceTimer);
      slot.debounceTimer = null;
    }
    if (slot.rerunTimer !== null) {
      this.clearTimeoutFn(slot.rerunTimer);
      slot.rerunTimer = null;
    }
    if (slot.activeChild) {
      this.terminateChildWithGrace(slot.activeChild);
    }
  }

  /** 插件卸载时彻底释放全部定时器、队列占位与在途子进程。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const agentId of this.slots.keys()) {
      this.cancelAgentSummary(agentId);
    }
    // 原因：兜底清空残留全局队列占位并唤醒等待者；业务背景：确保插件卸载后无悬空 Promise；影响范围：dispose。
    for (const [agentId, queued] of this.queuedTasks.entries()) {
      this.queuedTasks.delete(agentId);
      const summary = this.slots.get(agentId)?.summary ?? null;
      for (const resolve of queued.waiters) {
        resolve(summary);
      }
    }
  }
}
