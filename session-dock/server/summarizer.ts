import { spawn, type ChildProcess } from "node:child_process";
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
import {
  resolveEffectiveSummaryModel,
  sessionDockSettingsSchema,
  type SessionDockSettings,
} from "../shared/settings";
import {
  assertEligibleMainAgent,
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

export type RefreshSummaryOutput = z.output<typeof RefreshSummaryOutputSchema>;
export type SummaryTriggerKind = "manual" | "periodic" | "turn_after";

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
  readonly runGeneration: number;
  readonly latestActivitySeq: number;
  readonly sampledActivitySeq: number;
  readonly lastSummarizedSeq: number;
  readonly pendingRerun: boolean;
  readonly nextAllowedAt: number;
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
  nextAllowedAt: number;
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
}

export interface SessionSummarizerOptions {
  getSettings?: () => SessionDockSettings;
  now?: () => number;
  logger?: Pick<Console, "info" | "warn" | "error">;
  timeoutMs?: number;
  killGraceMs?: number;
  turnDebounceMs?: number;
  manualThrottleMs?: number;
  grokHomeDir?: string;
  piCommand?: string;
  grokCommand?: string;
  spawnRunner?: SummarySpawnRunner;
  cleanupGrokSession?: (info: { tmpDir: string; grokHomeDir: string }) => Promise<void> | void;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

// 原因：明确提示词仅输出无 Markdown 围栏严格 JSON 并锁定 allowlist 字段且禁止 code_version/SHA；业务背景：提升真实 pi/grok CLI 非空 JSON 遵循率；影响范围：SUMMARY_SYSTEM_PROMPT。
const SUMMARY_SYSTEM_PROMPT =
  '你是严格客观的会话进度总结助手。仅依据脱敏后的近期会话轨迹，只输出单个无 Markdown 围栏的严格 JSON 对象（禁止输出 ``` 或任何额外前后缀说明），仅允许包含以下字段：{"goal": string, "progress_done": string, "progress_current": string, "blocked": string, "review_findings": [{"issue": string, "severity": "high"|"medium"|"low", "fixed": boolean}]}。严禁输出 code_version 字段，也不要编造未在输入中出现的 commit SHA、测试通过或文件修改事实。';

// 原因：固定 Grok --json-schema 参数结构；业务背景：保证结构化输出贴合 SummaryModelOutputSchema；影响范围：grok runner。
const SUMMARY_JSON_SCHEMA_STR = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    goal: { type: "string", maxLength: 300 },
    progress_done: { type: "string", maxLength: 400 },
    progress_current: { type: "string", maxLength: 400 },
    blocked: { type: "string", maxLength: 300 },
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
    const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenceMatch?.[1]) {
      try {
        return JSON.parse(fenceMatch[1].trim());
      } catch {
        // 继续尝试外层花括号切片
      }
    }
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

// 原因：从 pi/grok 异构输出信封中提取真实摘要载荷并按 Allowlist Schema 清洗映射为 DTO；业务背景：强制剥离 code_version/commit_sha 及未核验 SHA；影响范围：SessionSummaryDto。
function parseAndSanitizeSummaryOutput(
  stdout: string,
  runner: "pi" | "grok",
  model: string,
  nowMs: number,
): SessionSummaryDto {
  const rawParsed = tryParseJsonCandidate(stdout);
  if (!rawParsed || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
    throw new Error("摘要输出非有效 JSON 对象");
  }
  const envelope = rawParsed as Record<string, unknown>;
  let payload: unknown = envelope;
  // 原因：兼容 pi/grok CLI 各类 JSON 信封字段（structuredOutput / structured_output / text / result）；业务背景：闭合真实 CLI 解析兼容缺口；影响范围：parseAndSanitizeSummaryOutput。
  if (envelope.structuredOutput && typeof envelope.structuredOutput === "object" && !Array.isArray(envelope.structuredOutput)) {
    payload = envelope.structuredOutput;
  } else if (envelope.structured_output && typeof envelope.structured_output === "object" && !Array.isArray(envelope.structured_output)) {
    payload = envelope.structured_output;
  } else if (typeof envelope.text === "string") {
    payload = tryParseJsonCandidate(envelope.text) ?? envelope;
  } else if (typeof envelope.result === "string") {
    payload = tryParseJsonCandidate(envelope.result) ?? envelope;
  } else if (envelope.result && typeof envelope.result === "object" && !Array.isArray(envelope.result)) {
    payload = envelope.result;
  }

  const parsed = SummaryModelOutputSchema.parse(payload);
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
  const blocked = sanitizeField(parsed.blocked);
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
  private readonly grokHomeDir: string;
  private readonly piCommand: string;
  private readonly grokCommand: string;
  private readonly spawnRunner: SummarySpawnRunner;
  private readonly cleanupGrokSessionOverride?: SessionSummarizerOptions["cleanupGrokSession"];
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (handle: unknown) => void;
  private readonly slots = new Map<string, AgentSummarySlot>();
  private disposed = false;

  constructor(options: SessionSummarizerOptions = {}) {
    this.getSettings = options.getSettings ?? (() => sessionDockSettingsSchema.parse({}));
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger ?? console;
    this.timeoutMs = options.timeoutMs ?? SUMMARY_TIMEOUT_MS;
    this.killGraceMs = options.killGraceMs ?? SUMMARY_KILL_GRACE_MS;
    this.turnDebounceMs = options.turnDebounceMs ?? SUMMARY_TURN_DEBOUNCE_MS;
    this.manualThrottleMs = options.manualThrottleMs ?? SUMMARY_MANUAL_THROTTLE_MS;
    this.grokHomeDir = options.grokHomeDir ?? (process.env.GROK_HOME?.trim() || path.join(os.homedir(), ".grok"));
    this.piCommand = options.piCommand ?? "pi";
    this.grokCommand = options.grokCommand ?? "grok";
    this.spawnRunner = options.spawnRunner ?? defaultSpawnRunner;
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
        nextAllowedAt: 0,
        lastManualAt: 0,
        lastPeriodicAt: 0,
        archived: false,
        summary: null,
        activeChild: null,
        debounceTimer: null,
        rerunTimer: null,
        lastTimelineSignature: null,
        periodicChecking: false,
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

  /** 查询当前是否存在运行中的摘要子进程。 */
  isRunning(agentId: string): boolean {
    return Boolean(this.slots.get(agentId)?.running);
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
      runGeneration: slot.runGeneration,
      latestActivitySeq: slot.latestActivitySeq,
      sampledActivitySeq: slot.sampledActivitySeq,
      lastSummarizedSeq: slot.lastSummarizedSeq,
      pendingRerun: slot.pendingRerun,
      nextAllowedAt: slot.nextAllowedAt,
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

  /** 在回合结束后注册 10s 防抖摘要触发，并绑定精确 `endedTurnId` 做回合隔离。 */
  handleTurnEnded(paseo: AutoSteerPaseoLike, agentId: string, endedTurnId: string): void {
    if (this.disposed || !endedTurnId) return;
    const settings = this.getSettings();
    if (!settings.summaryEnabled) return;

    const slot = this.getOrCreateSlot(agentId);
    if (slot.archived) return;
    if (slot.debounceTimer !== null) {
      this.clearTimeoutFn(slot.debounceTimer);
      slot.debounceTimer = null;
    }
    const scheduledGen = slot.runGeneration;
    slot.debounceTimer = this.setTimeoutFn(() => {
      slot.debounceTimer = null;
      if (this.disposed || slot.archived || slot.runGeneration !== scheduledGen) return;
      void this.scheduleSummary(paseo, agentId, "turn_after", endedTurnId);
    }, this.turnDebounceMs);
  }

  /** 按周期设置评估是否触发后台周期摘要；长回合无新 Hook 时按时间线尾部签名推进水位。 */
  async maybeRunPeriodic(paseo: AutoSteerPaseoLike, agentId: string): Promise<void> {
    if (this.disposed) return;
    const settings = this.getSettings();
    if (!settings.summaryEnabled) return;
    const slot = this.getOrCreateSlot(agentId);
    if (slot.archived || slot.running || slot.periodicChecking) return;
    const intervalMs = settings.summaryIntervalSec * 1000;
    if (slot.lastPeriodicAt > 0 && this.now() - slot.lastPeriodicAt < intervalMs) {
      return;
    }

    // 原因：长回合期间无 turn.after 触发时，巡检先拉取运行中主会话尾部签名；若签名变化则推进 noteActivity；业务背景：支撑长回合多周期刷新；影响范围：maybeRunPeriodic。
    if (slot.latestActivitySeq <= slot.lastSummarizedSeq) {
      slot.periodicChecking = true;
      try {
        const eligible = await assertEligibleMainAgent(paseo, agentId);
        if (!eligible.ok || this.disposed || slot.archived || slot.running) return;
        if (eligible.agent.status !== "running" && eligible.agent.status !== "initializing") {
          return;
        }
        const page = await eligible.handle.timeline.refetch({
          direction: "tail",
          limit: 120,
          wholeTurns: true,
        });
        if (this.disposed || slot.archived || slot.running) return;
        const nextSig = computeTimelineTailSignature(page.entries);
        if (!nextSig || nextSig === slot.lastTimelineSignature) {
          return;
        }
        slot.lastTimelineSignature = nextSig;
        this.noteActivity(agentId);
      } finally {
        slot.periodicChecking = false;
      }
    }

    if (slot.latestActivitySeq <= slot.lastSummarizedSeq) return;
    slot.lastPeriodicAt = this.now();
    await this.scheduleSummary(paseo, agentId, "periodic");
  }

  /**
   * 统一摘要调度入口：执行单槽互斥、水位采样、`turn_after` 严格按回合过滤、脱敏及子进程生命周期管理。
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
      return slot.summary;
    }

    if (trigger === "periodic" && slot.summary !== null && slot.latestActivitySeq <= slot.lastSummarizedSeq) {
      return slot.summary;
    }

    // 原因：在任何 await 前同步占位 running 与 sampledActivitySeq；业务背景：彻底消除异步 refetch 期间的双重并发 spawn；影响范围：单槽互斥。
    slot.running = true;
    slot.pendingRerun = false;
    slot.pendingManualRerun = false;
    const capturedGen = slot.runGeneration;
    const sampledSeq = slot.latestActivitySeq;
    slot.sampledActivitySeq = sampledSeq;

    try {
      const eligible = await assertEligibleMainAgent(paseo, agentId);
      if (!eligible.ok || this.disposed || slot.archived || slot.runGeneration !== capturedGen) {
        return slot.summary;
      }

      const page = await eligible.handle.timeline.refetch({
        direction: "tail",
        limit: 120,
        wholeTurns: true,
      });

      if (this.disposed || slot.archived || slot.runGeneration !== capturedGen || !this.getSettings().summaryEnabled) {
        return slot.summary;
      }

      // 原因：turn.after 触发必须严格过滤 entry.turnId === endedTurnId，过滤为空直接放弃；业务背景：闭合 A/B 回合混染漏洞；影响范围：turn_after 摘要。
      const selectedEntries =
        trigger === "turn_after"
          ? page.entries.filter((entry) => entry.turnId === endedTurnId)
          : page.entries;
      if (trigger === "turn_after" && selectedEntries.length === 0) {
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

      const runner = settings.summaryRunner;
      const model = resolveEffectiveSummaryModel(runner, settings.summaryModel);
      const nextSummary = await this.executeRunner(slot, capturedGen, runner, model, sanitizedPrompt);

      if (
        nextSummary &&
        !this.disposed &&
        !slot.archived &&
        slot.runGeneration === capturedGen &&
        this.getSettings().summaryEnabled
      ) {
        slot.summary = nextSummary;
        slot.lastSummarizedSeq = sampledSeq;
        // 原因：成功提交摘要时同步更新已消费的时间线尾部签名；业务背景：避免下个周期对未变化长回合重复触发；影响范围：maybeRunPeriodic 水位判定。
        if (fetchedSig) {
          slot.lastTimelineSignature = fetchedSig;
        }
      }
      return slot.summary;
    } catch (error) {
      const safeErr = redactSecrets(errorText(error));
      this.logger.warn(`[session-dock] 摘要执行异常 (${agentId}): ${safeErr}`);
      return slot.summary;
    } finally {
      slot.running = false;
      slot.activeChild = null;
      this.maybeSchedulePendingRerun(paseo, agentId, slot);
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
      return;
    }

    // 原因：保留 pendingManualRerun 触发来源语义并在放锁后按 "manual"（零增量亦执行 1 次）或 "periodic" 调度；业务背景：避免运行中手动刷新在零增量时被 periodic 分支静默跳过；影响范围：maybeSchedulePendingRerun。
    const rerunTrigger: SummaryTriggerKind = slot.pendingManualRerun ? "manual" : "periodic";
    slot.pendingRerun = false;
    slot.pendingManualRerun = false;
    const scheduledGen = slot.runGeneration;
    const delay = Math.max(0, slot.nextAllowedAt - this.now());
    slot.rerunTimer = this.setTimeoutFn(() => {
      slot.rerunTimer = null;
      if (this.disposed || slot.archived || slot.runGeneration !== scheduledGen) return;
      void this.scheduleSummary(paseo, agentId, rerunTrigger);
    }, delay);
  }

  private terminateChildWithGrace(child: SummaryChildProcessLike): void {
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
    const graceTimer = this.setTimeoutFn(() => {
      try {
        if (!child.killed) {
          child.kill("SIGKILL");
        } else {
          // 原因：Node ChildProcess.killed 在仅发送 SIGTERM 时即置为 true，即使子进程捕获忽略 SIGTERM 仍需补发 SIGKILL；业务背景：保证 500ms 宽限到期可靠强杀；影响范围：超时子进程回收。
          child.kill("SIGKILL");
        }
      } catch {
        // 进程已退出时忽略 ESRCH
      }
    }, this.killGraceMs);
    child.once("close", () => {
      this.clearTimeoutFn(graceTimer);
    });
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
        command = this.piCommand;
        args = [
          "-p",
          "--model",
          model,
          "--thinking",
          "low",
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

      if (this.disposed || slot.archived || slot.runGeneration !== capturedGen) {
        return null;
      }

      const child = this.spawnRunner(command, args, { cwd, env, prompt: sanitizedPrompt });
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
        const finish = (res: { code: number | null; error?: unknown }) => {
          if (settled) return;
          settled = true;
          this.clearTimeoutFn(timeoutHandle);
          resolve(res);
        };

        const timeoutHandle = this.setTimeoutFn(() => {
          timedOut = true;
          this.terminateChildWithGrace(child);
        }, this.timeoutMs);

        child.once("error", (err) => {
          // 原因：子进程启动失败（如 ENOENT）时可能不会触发 close；业务背景：保证不挂死互斥锁；影响范围：executeRunner。
          finish({ code: null, error: err });
        });
        child.once("close", (code) => {
          finish({ code });
        });
      });

      if (this.disposed || slot.archived || slot.runGeneration !== capturedGen) {
        return null;
      }
      if (timedOut || runResult.error || runResult.code !== 0) {
        const stderrText = redactSecrets(Buffer.concat(stderrChunks).toString("utf8").trim());
        const reason = timedOut
          ? `超时(${this.timeoutMs}ms)`
          : runResult.error
            ? redactSecrets(errorText(runResult.error))
            : `exit=${runResult.code ?? "null"} ${stderrText}`;
        this.logger.warn(`[session-dock] 摘要子进程未成功完成: ${reason}`);
        return null;
      }

      const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
      return parseAndSanitizeSummaryOutput(stdoutText, runner, model, this.now());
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
    const eligible = await assertEligibleMainAgent(paseo, agentId);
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
      summaryRunning: slot.running,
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

    if (slot.running) {
      slot.pendingRerun = true;
      slot.pendingManualRerun = true;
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
    if (options?.archived) {
      slot.archived = true;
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

  /** 插件卸载时彻底释放全部定时器与在途子进程。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const agentId of this.slots.keys()) {
      this.cancelAgentSummary(agentId);
    }
  }
}
