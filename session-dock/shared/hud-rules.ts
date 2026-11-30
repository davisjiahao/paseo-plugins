import type { AgentTaskItem, AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { SubagentSnapshotLike } from "./subagents";

// 原因：定义纯函数规则引擎输入条目形状，兼容裸 AgentTimelineItem 与外层 TimelineEntry（含 turnId/timestamp）；业务背景：前后端共用零 Token 规则计算；影响范围：shared/hud-rules.ts。
export interface HudTimelineEntry {
  readonly item: AgentTimelineItem;
  readonly turnId?: string | null;
  readonly timestamp?: string | number | null;
}

export type HudTimelineInputItem = AgentTimelineItem | HudTimelineEntry;

export type LoopPattern = "same" | "pingpong" | "rotation" | "contract";
export type LiveIssueKind = "looping" | "stuck" | "repeat_fail" | "slow_tool" | "todo_drift";
export type LiveIssueSeverity = "high" | "warning" | "info";

// 原因：定义结构化 LiveIssue 告警对象（含稳定 key 供 dismiss 与自动 Steer 去重）；业务背景：支撑客户端折叠状态机与服务端自动 Steer；影响范围：client 与 server。
export interface LiveIssue {
  readonly kind: LiveIssueKind;
  readonly severity: LiveIssueSeverity;
  readonly key: string;
  readonly text: string;
  readonly pattern?: LoopPattern;
  readonly tool?: string | null;
  readonly count?: number;
  readonly toolRunning?: boolean;
  readonly evidence?: readonly string[];
}

export interface ToolStep {
  readonly callId: string;
  readonly turnId: string | null;
  readonly name: string;
  readonly input: string;
  readonly output: string;
  readonly status: "running" | "completed" | "failed" | "canceled";
  readonly errorText: string;
  readonly label: string;
  readonly at: number;
  readonly durationMs: number | null;
}

export interface LoopFinding {
  readonly pattern: LoopPattern;
  readonly count: number;
  readonly tool: string;
  readonly evidence: readonly string[];
  readonly key: string;
}

export interface SlowToolSignal {
  readonly callId: string;
  readonly name: string;
  readonly elapsedMs: number;
  readonly text: string;
}

export interface RepeatedFailSignal {
  readonly name: string;
  readonly shortLabel: string;
  readonly count: number;
  readonly key: string;
  readonly text: string;
}

export interface TestStatusSignal {
  readonly command: string;
  readonly status: "running" | "completed" | "failed";
  readonly text: string;
}

export interface EvaluateSessionHudInput {
  readonly items: readonly HudTimelineInputItem[];
  readonly firstSeenAt?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  readonly activeSubagents?: readonly Pick<SubagentSnapshotLike, "id" | "status" | "archivedAt" | "background">[];
  readonly agentStatus?: "initializing" | "idle" | "running" | "error" | "closed";
  readonly updatedAt?: string | number | null;
  readonly lastActivityAt?: string | number | null;
  readonly activeTurnId?: string | null;
  readonly nowMs?: number;
}

export interface SessionHudEvaluation {
  readonly liveIssues: readonly LiveIssue[];
  readonly activeHighIssues: readonly LiveIssue[];
  readonly slowTools: readonly SlowToolSignal[];
  readonly repeatedFails: readonly RepeatedFailSignal[];
  readonly stallMs: number | null;
  readonly stuckText: string | null;
  readonly testStatus: TestStatusSignal | null;
  readonly todos: readonly AgentTaskItem[];
  readonly hasIncompleteTodo: boolean;
  readonly todoDrift: boolean;
  readonly hasActiveAlert: boolean;
  readonly efficiencyBits: readonly string[];
}

// 原因：导出规则阈值常量，融合自 session-hud.ts 与 live-issue.ts；业务背景：03 §3.3 与 04 TC-SD001-01/02 精确锁定阈值；影响范围：规则评估。
export const LOOP_SAME = 4;
export const LOOP_WINDOW = 12;
export const LOOP_WINDOW_DISTINCT = 2;
export const LOOP_ROTATION_WINDOW = 16;
export const LOOP_ROTATION_DISTINCT = 4;
export const LOOP_CONTRACT = 3;
export const PACED_MS = 30_000;
export const LOOP_FINAL_SAME = 30;
export const LOOP_FINAL_MS = 60 * 60_000;
export const STUCK_MS = 10 * 60_000;
export const STUCK_TOOL_MS = 45 * 60_000;
export const SLOW_TOOL_MS = 20_000;
export const REPEAT_FAIL_THRESHOLD = 2;
export const REPEAT_FAIL_WINDOW = 20;
export const DRIFT_WINDOW = 12;
export const TEST_COMMAND_RE =
  /\b(test|pytest|jest|vitest|gradle\w*|mvn|npm\s+(?:run\s+)?test|compileJava|go\s+test|cargo\s+test)\b/;

const EVIDENCE_LIMIT = 6;
const FIELD_MAX = 2_000;
const HIGH_SEVERITY_KINDS = new Set<LiveIssueKind>(["looping", "stuck", "repeat_fail"]);

const POLLING_TOOLS = new Set([
  "TaskOutput",
  "BashOutput",
  "write_stdin",
  "wait",
  "sleep",
  "collab:wait",
  "KillShell",
]);

// 原因：在轮询豁免命令中同步覆盖 sleep、tail 与 paseo wait；业务背景：满足 TC-SD001-02 豁免规范，避免等待子任务时误报打转；影响范围：isPolling。
const POLLING_COMMAND_RE =
  /^\s*(?:sleep\s+\d+(?:\.\d+)?[smh]?|(?:\/usr\/bin\/|\/bin\/)?tail\s+(?:(?:-\d+|-n\s*\d+|-f)\s+)*[\w./@%+=,:-]+\.(?:log|out|txt)|paseo\s+wait(?:\s+.*)?)\s*$/;

// 原因：统一匹配工具契约与参数校验失败文本（覆盖 Edit/Write/Read 及 shell/other 缺失参数错误）；业务背景：满足 TC-SD001-02 contract×3 规则；影响范围：contractCategory。
const CONTRACT_PATTERNS: readonly { category: string; pattern: RegExp }[] = [
  {
    category: "missing",
    pattern: /required parameter[\s\S]{0,80}\bmissing\b|missing required parameter|参数缺失|缺少必要参数/i,
  },
  {
    category: "stale",
    pattern: /string to replace not found|old_string[\s\S]{0,60}not found/i,
  },
  {
    category: "ambiguous",
    pattern: /found \d+ matches of the string/i,
  },
  {
    category: "same",
    pattern: /old_string and new_string are exactly the same|no changes to make/i,
  },
  {
    category: "invalid_args",
    pattern: /invalid[_\s]+(?:argument|arguments|parameter|params)|unknown option|unrecognized option/i,
  },
];

// 原因：在纯函数层内置轻量脱敏正则以保持 shared/hud-rules.ts 无 server/ 依赖，补齐 pwd 键并支持含转义引号的成对单/双引号凭据；业务背景：防止重复失败告警与命令证据漏出明文凭据；影响范围：HUD 脱敏全链路。
const HUD_QUOTED_SECRET_KV_RE =
  /(\b(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|password|passwd|pwd|secret)\b\s*[:=]\s*)(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)')/gi;
const HUD_INLINE_REDACT_RE =
  /(\b(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|password|passwd|pwd|secret)\b\s*[:=]\s*)([^\s"',;}\r\n]{4,})/gi;
const HUD_BEARER_RE = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi;
const HUD_SK_RE = /\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{16,}\b/g;

// 原因：导出轻量单行脱敏函数供 shared 与 client/web.ts 复用；业务背景：统一前端错误与命令首行脱敏；影响范围：hud-rules 与 client/web.ts。
export function sanitizeHudLine(raw: string): string {
  return raw
    .replace(HUD_BEARER_RE, "$1[REDACTED]")
    .replace(HUD_SK_RE, "[REDACTED]")
    .replace(HUD_QUOTED_SECRET_KV_RE, (match, prefix: string, dqVal?: string, sqVal?: string) => {
      const quote = dqVal !== undefined ? '"' : "'";
      const val = dqVal ?? sqVal ?? "";
      if (!val || val === "[REDACTED]" || val === "undefined" || val === "null") return match;
      return `${prefix}${quote}[REDACTED]${quote}`;
    })
    .replace(HUD_INLINE_REDACT_RE, (match, prefix: string, val: string) => {
      if (val === "[REDACTED]" || val === "undefined" || val === "null") return match;
      return `${prefix}[REDACTED]`;
    })
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// 原因：将多种时间戳入参统一规范化为有效毫秒数（非法/空/NaN 一律转 null）；业务背景：闭合 P1-01/04 时钟 NaN 导致停滞失效风险；影响范围：全规则时间计算。
export function toEpochMs(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function clip(value: string, max = FIELD_MAX): string {
  return value.length > max ? value.slice(0, max) : value;
}

function oneLine(value: string, max = 90): string {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

// 原因：兼容裸 AgentTimelineItem 与外层 TimelineEntry 结构；业务背景：同时支持单测与 timeline-monitor 入口；影响范围：evaluateSessionHud。
function unwrapTimelineEntry(entry: HudTimelineInputItem): {
  item: AgentTimelineItem | null;
  turnId: string | null;
  tsMs: number | null;
} {
  if (!entry || typeof entry !== "object") {
    return { item: null, turnId: null, tsMs: null };
  }
  if ("item" in entry && entry.item && typeof entry.item === "object") {
    return {
      item: entry.item as AgentTimelineItem,
      turnId: typeof entry.turnId === "string" ? entry.turnId : null,
      tsMs: toEpochMs(entry.timestamp),
    };
  }
  return {
    item: entry as AgentTimelineItem,
    turnId: null,
    tsMs: null,
  };
}

// 原因：将 tool_call 归一化为 ToolStep，兼容 ACP name==="other"（读取 metadata.kind/title 与 detail.label）；业务背景：复用 live-issue.ts 语义；影响范围：循环与失败规则。
export function toolStepOf(item: AgentTimelineItem | unknown, at: number, turnId: string | null = null): ToolStep | null {
  const raw = asObject(item);
  if (raw.type !== "tool_call") return null;

  const detail = asObject(raw.detail);
  const metadata = asObject(raw.metadata);
  const statusRaw = asString(raw.status);
  const rawName = asString(raw.name);
  const name =
    rawName === "other" || !rawName
      ? asString(metadata.kind) || asString(detail.label) || "tool"
      : rawName;
  const type = asString(detail.type);

  let input = "";
  let output = "";
  let label = "";
  switch (type) {
    case "shell":
      input = asString(detail.command);
      output = `${asText(detail.exitCode)}:${clip(asString(detail.output))}`;
      label = asString(detail.command);
      break;
    case "read":
      input = `${asString(detail.filePath)}:${asText(detail.offset)}:${asText(detail.limit)}`;
      output = clip(asString(detail.content));
      label = asString(detail.filePath);
      break;
    case "edit":
      input = `${asString(detail.filePath)}:${clip(asString(detail.oldString))}:${clip(asString(detail.newString))}`;
      output = clip(asString(detail.unifiedDiff));
      label = asString(detail.filePath);
      break;
    case "write":
      input = `${asString(detail.filePath)}:${clip(asString(detail.content))}`;
      label = asString(detail.filePath);
      break;
    case "search":
      input = `${asString(detail.toolName)}:${asString(detail.query)}`;
      output = `${asText(detail.numMatches)}:${asText(detail.numFiles)}:${clip(asString(detail.content))}`;
      label = asString(detail.query);
      break;
    case "fetch":
      input = asString(detail.url);
      output = `${asText(detail.code)}:${clip(asString(detail.result))}`;
      label = asString(detail.url);
      break;
    case "sub_agent":
      input = `${asString(detail.subAgentType)}:${asString(detail.description)}`;
      label = asString(detail.description);
      break;
    case "plain_text":
      input = `${asString(detail.label)}:${asString(detail.text)}`;
      label = asString(detail.label) || asString(detail.text) || asString(metadata.title);
      break;
    case "plan":
      input = clip(asString(detail.text));
      label = "plan";
      break;
    default:
      input = clip(asText(detail.input));
      output = clip(asText(detail.output));
      label = asString(metadata.title) || rawName;
  }

  const error = raw.error === null || raw.error === undefined ? "" : asText(raw.error);
  const title = rawName === "other" || !rawName ? asString(metadata.title) : "";
  const durationMs =
    typeof detail.durationMs === "number" && Number.isFinite(detail.durationMs)
      ? detail.durationMs
      : typeof detail.durationSeconds === "number" && Number.isFinite(detail.durationSeconds)
        ? detail.durationSeconds * 1000
        : null;

  return {
    callId: asString(raw.callId),
    turnId,
    name,
    input: `${name}|${type}|${title}|${input}`,
    output: `${statusRaw}|${clip(error)}|${output}`,
    status:
      statusRaw === "running" || statusRaw === "failed" || statusRaw === "canceled"
        ? statusRaw
        : "completed",
    errorText: clip(`${error} ${type === "shell" ? asString(detail.output) : asText(detail.output)}`.trim(), 600),
    label: oneLine(label || name),
    at,
    durationMs,
  };
}

// 原因：识别已知轮询工具与轮询 shell 命令（sleep / tail / paseo wait）；业务背景：防止等待场景误报打转；影响范围：detectLoop。
export function isPolling(step: Pick<ToolStep, "name" | "label" | "input">): boolean {
  if (POLLING_TOOLS.has(step.name)) return true;
  if (/\|shell\|/.test(step.input) && POLLING_COMMAND_RE.test(step.label)) return true;
  return false;
}

function contractCategory(step: ToolStep): string | null {
  if (step.status !== "failed" && !/error/i.test(step.errorText)) return null;
  if (!step.errorText || step.errorText.length > 600) return null;
  for (const matcher of CONTRACT_PATTERNS) {
    if (matcher.pattern.test(step.errorText)) return matcher.category;
  }
  return null;
}

// 原因：使用 FNV-1a 生成确定性短哈希以构造稳定 issue.key；业务背景：供 dismiss 与自动 Steer 同 key 去重；影响范围：LiveIssue.key。
export function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

function loopIn(steps: readonly ToolStep[]): { finding: LoopFinding; inputs: Set<string> } | null {
  if (steps.length < LOOP_CONTRACT) return null;
  const full = (step: ToolStep) => `${step.input}\u0000${step.output}`;
  // 原因：对打转证据先执行单行脱敏再暴露到 LiveIssue.evidence；业务背景：防止证据文本携带命令行凭据；影响范围：looping evidence。
  const evidence = (from: readonly ToolStep[]) =>
    from.slice(-EVIDENCE_LIMIT).map((step) => sanitizeHudLine(`${step.name} ${step.label}`));
  const makeFinding = (
    pattern: LoopPattern,
    count: number,
    run: readonly ToolStep[],
    signature: string,
  ) => ({
    finding: {
      pattern,
      count,
      tool: run[run.length - 1]!.name,
      evidence: evidence(run),
      key: `looping:${pattern}:${shortHash(signature)}`,
    },
    inputs: new Set(run.map((step) => step.input)),
  });

  // 原因：先检查超越慢间隔阈值的兜底上限（连续 30 次或持续 >=60m）；业务背景：防止长期慢速空转漏检；影响范围：detectLoop。
  let same = 1;
  while (same < steps.length && full(steps[steps.length - 1 - same]!) === full(steps[steps.length - 1]!)) {
    same++;
  }
  const run = steps.slice(-same);
  if (same >= LOOP_FINAL_SAME || (same >= 3 && run[run.length - 1]!.at - run[0]!.at >= LOOP_FINAL_MS)) {
    return makeFinding("same", same, run, full(run[0]!));
  }

  // 原因：仅截取连续步间间隔 < 30s 的快速连击尾段进入常规 4 模式检测；业务背景：落实 PACED_MS=30s 慢调用豁免；影响范围：detectLoop。
  let start = steps.length - 1;
  while (start > 0 && steps[start]!.at - steps[start - 1]!.at < PACED_MS) {
    start--;
  }
  const fast = steps.slice(start);
  let fastSame = 1;
  while (
    fastSame < fast.length &&
    full(fast[fast.length - 1 - fastSame]!) === full(fast[fast.length - 1]!)
  ) {
    fastSame++;
  }
  if (fastSame >= LOOP_SAME) {
    return makeFinding("same", fastSame, fast.slice(-fastSame), full(fast[fast.length - 1]!));
  }

  const tail = fast.slice(-LOOP_CONTRACT);
  const categories = tail.map(contractCategory);
  if (
    tail.length === LOOP_CONTRACT &&
    categories[0] &&
    categories.every((category) => category === categories[0]) &&
    tail.every((step) => step.name === tail[0]!.name)
  ) {
    return makeFinding("contract", LOOP_CONTRACT, tail, `${tail[0]!.name}:${categories[0]}`);
  }

  const windowed = (size: number, limit: number, pattern: LoopPattern) => {
    if (fast.length < size) return null;
    const window = fast.slice(-size);
    const distinct = [...new Set(window.map((step) => step.input))].sort();
    return distinct.length <= limit
      ? makeFinding(pattern, size, window, distinct.join("\u0001"))
      : null;
  };
  return (
    windowed(LOOP_WINDOW, LOOP_WINDOW_DISTINCT, "pingpong") ??
    windowed(LOOP_ROTATION_WINDOW, LOOP_ROTATION_DISTINCT, "rotation")
  );
}

// 原因：检测工具步骤序列末尾是否陷入 4 模式原地打转，并在存在新的非打转运行中工具时解除告警；业务背景：避免 Agent 切到新任务后仍误报；影响范围：HUD 与自动 Steer。
export function detectLoop(all: readonly ToolStep[]): LoopFinding | null {
  const steps = all.filter((step) => step.status !== "running" && !isPolling(step));
  const found = loopIn(steps);
  if (!found) return null;
  const lastFinished = steps[steps.length - 1]!;
  const newer = all.slice(all.lastIndexOf(lastFinished) + 1);
  const inLoop = (step: ToolStep) =>
    found.inputs.has(step.input) || (found.finding.pattern === "contract" && step.name === found.finding.tool);
  return newer.some((step) => step.status === "running" && !isPolling(step) && !inLoop(step))
    ? null
    : found.finding;
}

// 原因：导出别名 detectLoopIssue 对齐测试方案术语；业务背景：兼容调用习惯；影响范围：hud-rules。
export const detectLoopIssue = detectLoop;

// 原因：判定是否存在未完成 Todo（同时兼容传 AgentTaskItem[] 或时间线条目数组，覆盖 pending 与 in_progress）；业务背景：满足 AC-SD001-03；影响范围：卡片自动展开。
export function hasIncompleteTodo(items: readonly (HudTimelineInputItem | AgentTaskItem)[]): boolean {
  if (!Array.isArray(items) || items.length === 0) return false;
  const first = items[0];
  if (first && typeof first === "object" && !("type" in first) && !("item" in first)) {
    return (items as readonly AgentTaskItem[]).some(
      (task) => Boolean(task) && !task.completed && task.status !== "completed",
    );
  }
  for (let idx = items.length - 1; idx >= 0; idx--) {
    const { item } = unwrapTimelineEntry(items[idx] as HudTimelineInputItem);
    if (item?.type === "todo" && Array.isArray(item.items)) {
      return item.items.some((task) => Boolean(task) && !task.completed && task.status !== "completed");
    }
  }
  return false;
}

// 原因：判断 LiveIssue 是否属于触发强制破窗展开的高等级告警（looping / stuck / repeat_fail）；业务背景：与慢工具/Todo 漂移提示级严格分层；影响范围：cardExpanded 状态机。
export function isHighSeverityIssue(issue: Pick<LiveIssue, "kind">): boolean {
  return HIGH_SEVERITY_KINDS.has(issue.kind);
}

const KEYWORD_RE = /[\w\u4e00-\u9fff]{2,}/g;

function extractKeywords(text: string): Set<string> {
  const out = new Set<string>();
  KEYWORD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = KEYWORD_RE.exec(text)) !== null) {
    out.add(match[0].toLowerCase());
  }
  return out;
}

function lookupFirstSeenAt(
  map: EvaluateSessionHudInput["firstSeenAt"],
  turnId: string | null,
  callId: string,
): number | null {
  if (!map || !callId) return null;
  const compositeKey = `${turnId ?? "__unknown__"}:${callId}`;
  const rawVal =
    map instanceof Map
      ? (map.get(compositeKey) ?? map.get(callId))
      : ((map as Readonly<Record<string, number>>)[compositeKey] ??
        (map as Readonly<Record<string, number>>)[callId]);
  return typeof rawVal === "number" && Number.isFinite(rawVal) ? rawVal : null;
}

// 原因：保留未截短基础目标名用于构造独立 rawKey；业务背景：避免不同敏感参数在脱敏截短后误归并；影响范围：repeat_fail。
function rawTargetBase(step: ToolStep): string {
  return step.label.includes("/") && !/\s/.test(step.label)
    ? step.label.split("/").pop() || step.label
    : step.label;
}

// 原因：先执行 sanitizeHudLine 脱敏后再截短 24 字符作为展示标签；业务背景：禁止截断半个凭据外泄到 UI；影响范围：shortTargetLabel。
function shortTargetLabel(step: ToolStep): string {
  const sanitized = sanitizeHudLine(rawTargetBase(step));
  return sanitized.slice(0, 24) || step.name;
}

// 原因：抽取前后端共用的活跃回合取证窗口构造方法（严格隔离旧回合工具/失败，仅在当前回合无 todo 时保留最近一条跨回合 todo）；业务背景：闭合 CR P1-2 客户端与服务端 triggerManualSteer 取证范围失配；影响范围：shared/hud-rules.ts、client/timeline-monitor.ts、client/web.ts、server/auto-steer.ts。
export function buildActiveTurnEvaluationEntries<T extends HudTimelineInputItem>(
  entries: readonly T[],
  targetTurnId: string | null | undefined,
): T[] {
  const normalizedTurnId = typeof targetTurnId === "string" ? targetTurnId.trim() : "";
  if (!normalizedTurnId) {
    return [...entries];
  }

  const currentTurnEntries: T[] = [];
  const callIndex = new Map<string, number>();

  for (const entry of entries) {
    const isWrapped = Boolean(
      entry && typeof entry === "object" && "item" in entry && entry.item && typeof entry.item === "object",
    );
    const { item, turnId } = unwrapTimelineEntry(entry);
    if (!item) continue;
    if (isWrapped && turnId !== normalizedTurnId) continue;

    if (item.type === "tool_call" && typeof item.callId === "string" && item.callId) {
      const callId = item.callId;
      const existingIdx = callIndex.get(callId);
      if (existingIdx !== undefined) {
        const existingItem = unwrapTimelineEntry(currentTurnEntries[existingIdx]!).item;
        const existingTerminal =
          existingItem?.type === "tool_call" && existingItem.status !== "running";
        const nextRunning = item.status === "running";
        // 原因：终态不可倒退回 running；业务背景：保证状态机单调性；影响范围：buildActiveTurnEvaluationEntries。
        if (existingTerminal && nextRunning) {
          continue;
        }
        currentTurnEntries[existingIdx] = entry;
        continue;
      }
      callIndex.set(callId, currentTurnEntries.length);
    }
    currentTurnEntries.push(entry);
  }

  if (currentTurnEntries.some((entry) => unwrapTimelineEntry(entry).item?.type === "todo")) {
    return currentTurnEntries;
  }
  let latestTodoEntry: T | null = null;
  for (const entry of entries) {
    const { item } = unwrapTimelineEntry(entry);
    if (item?.type === "todo" && Array.isArray(item.items)) {
      latestTodoEntry = entry;
    }
  }
  return latestTodoEntry ? [latestTodoEntry, ...currentTurnEntries] : currentTurnEntries;
}

// 原因：零 Token 主会话 HUD 纯函数规则引擎，统一推导停滞/慢工具/重复失败/测试三态/Todo 漂移与 4 模式打转；业务背景：前端 5s 刷新与服务端自动 Steer 共用；影响范围：Session Dock 全规则层。
export function evaluateSessionHud(input: EvaluateSessionHudInput): SessionHudEvaluation {
  const nowMs = typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const liveIssues: LiveIssue[] = [];
  const slowTools: SlowToolSignal[] = [];
  const steps: ToolStep[] = [];
  const runningSteps: ToolStep[] = [];
  let latestTodos: AgentTaskItem[] = [];
  let maxTimelineTs = 0;
  let latestTest: { step: ToolStep; command: string } | null = null;

  for (const rawEntry of input.items) {
    const { item, turnId, tsMs } = unwrapTimelineEntry(rawEntry);
    if (!item) continue;
    if (tsMs !== null && tsMs > maxTimelineTs) {
      maxTimelineTs = tsMs;
    }
    if (item.type === "todo" && Array.isArray(item.items)) {
      latestTodos = item.items;
      continue;
    }
    if (item.type !== "tool_call") continue;

    const step = toolStepOf(item, tsMs ?? 0, turnId);
    if (!step) continue;
    steps.push(step);

    if (step.status === "running") {
      runningSteps.push(step);
      // 原因：仅基于实时观测到的 firstSeenAt 或原生 detail.durationMs 计时，不反推历史耗时；业务背景：避免历史重连条目误报 ⏱；影响范围：slowTools。
      const seenAt = lookupFirstSeenAt(input.firstSeenAt, turnId, step.callId);
      const elapsedMs = seenAt !== null ? Math.max(0, nowMs - seenAt) : step.durationMs;
      if (elapsedMs !== null && elapsedMs >= SLOW_TOOL_MS) {
        const sec = Math.round(elapsedMs / 1000);
        const text = `⏱ ${step.name} ${sec}s`;
        slowTools.push({ callId: step.callId, name: step.name, elapsedMs, text });
      }
    }

    if (item.detail && typeof item.detail === "object" && (item.detail as { type?: unknown }).type === "shell") {
      const cmdRaw = asString((item.detail as { command?: unknown }).command);
      if (cmdRaw && TEST_COMMAND_RE.test(cmdRaw)) {
        latestTest = { step, command: sanitizeHudLine(cmdRaw).slice(0, 80) };
      }
    }
  }

  for (const s of slowTools.slice(-2)) {
    liveIssues.push({
      kind: "slow_tool",
      severity: "warning",
      key: `slow_tool:${s.callId || s.name}`,
      text: s.text,
      tool: s.name,
    });
  }

  // 原因：取最近 20 条终态工具按独立 rawKey 统计重复失败（遇成功清零），展示用 shortLabel 已先脱敏再截短；业务背景：防止敏感参数截断泄漏或误碰撞；影响范围：repeat_fail。
  const terminalSteps = steps.filter((s) => s.status !== "running").slice(-REPEAT_FAIL_WINDOW);
  const failMap = new Map<string, { name: string; shortLabel: string; count: number }>();
  for (const step of terminalSteps) {
    const shortLabel = shortTargetLabel(step);
    const rawKey = `${step.name}\u0000${rawTargetBase(step)}`;
    if (step.status === "completed") {
      failMap.delete(rawKey);
      continue;
    }
    if (step.status === "failed") {
      const prev = failMap.get(rawKey) ?? { name: step.name, shortLabel, count: 0 };
      prev.count += 1;
      failMap.set(rawKey, prev);
    }
  }

  const repeatedFails: RepeatedFailSignal[] = [];
  for (const [rawKey, info] of failMap.entries()) {
    if (info.count >= REPEAT_FAIL_THRESHOLD) {
      const issueKey = `repeat_fail:${shortHash(rawKey)}`;
      const text = `✗ ${info.name}×${info.count} ${info.shortLabel}`;
      repeatedFails.push({
        name: info.name,
        shortLabel: info.shortLabel,
        count: info.count,
        key: issueKey,
        text,
      });
    }
  }
  const cappedRepeated = repeatedFails.slice(-2);
  for (const rf of cappedRepeated) {
    liveIssues.push({
      kind: "repeat_fail",
      severity: "high",
      key: rf.key,
      text: rf.text,
      tool: rf.name,
      count: rf.count,
    });
  }

  // 原因：检查是否存在活跃运行中子 Agent；业务背景：父会话等待子 Agent 时必须抑制 ⏸ 停滞误报；影响范围：stuck 判定。
  const hasActiveSubagent = Boolean(
    input.activeSubagents?.some(
      (sub) =>
        !sub.archivedAt &&
        !sub.background &&
        (sub.status === "running" || sub.status === "initializing"),
    ),
  );
  const isMainRunning = input.agentStatus === "running" || input.agentStatus === "initializing";
  const lastActivityMs = Math.max(
    maxTimelineTs,
    toEpochMs(input.updatedAt) ?? 0,
    toEpochMs(input.lastActivityAt) ?? 0,
  );
  const hasRunningTool = runningSteps.length > 0;
  const stuckThreshold = hasRunningTool ? STUCK_TOOL_MS : STUCK_MS;

  let stallMs: number | null = null;
  let stuckText: string | null = null;
  if (isMainRunning && !hasActiveSubagent && lastActivityMs > 0) {
    const diff = nowMs - lastActivityMs;
    if (diff >= stuckThreshold) {
      stallMs = diff;
      const mins = Math.round(diff / 60_000);
      stuckText = `⏸ 无进展 ${mins}m`;
      liveIssues.push({
        kind: "stuck",
        severity: "high",
        key: `stuck:${hasRunningTool ? "tool" : "idle"}`,
        text: stuckText,
        count: mins,
        toolRunning: hasRunningTool,
      });
    }
  }

  // 原因：若指定 activeTurnId 则仅针对该回合工具步骤执行 4 模式打转检测；业务背景：避免历史回合打转触发当前回合误纠偏；影响范围：looping。
  const loopCandidates = input.activeTurnId
    ? steps.filter((s) => s.turnId === null || s.turnId === input.activeTurnId)
    : steps;
  const loopFinding = detectLoop(loopCandidates);
  if (loopFinding) {
    liveIssues.push({
      kind: "looping",
      severity: "high",
      key: loopFinding.key,
      text: `↻ 原地打转 (${loopFinding.pattern}: ${loopFinding.tool}×${loopFinding.count})`,
      pattern: loopFinding.pattern,
      tool: loopFinding.tool,
      count: loopFinding.count,
      evidence: loopFinding.evidence,
    });
  }

  // 原因：计算测试/构建命令最新三态展示；业务背景：对应 session-hud ◐ / ✓✓ / ✓✗ 规则并已脱敏单行；影响范围：testStatus。
  let testStatus: TestStatusSignal | null = null;
  if (latestTest) {
    const { step, command } = latestTest;
    if (step.status === "running") {
      testStatus = { command, status: "running", text: `◐ ${command} 运行中` };
    } else if (step.status === "failed") {
      const errLine = sanitizeHudLine(step.errorText).slice(0, 60);
      testStatus = {
        command,
        status: "failed",
        text: errLine ? `✓✗ ${command} 失败 ${errLine}` : `✓✗ ${command} 失败`,
      };
    } else {
      testStatus = { command, status: "completed", text: `✓✓ ${command} 通过` };
    }
  }

  // 原因：检测 in_progress Todo 是否与最近 12 条工具调用关键词重合（无工具记录时不误报）；业务背景：对应 ⚠ Todo 漂移规则；影响范围：todoDrift。
  const incompleteTodo = latestTodos.some((t) => Boolean(t) && !t.completed && t.status !== "completed");
  let todoDrift = false;
  if (steps.length > 0 && latestTodos.length > 0) {
    const inProgress = latestTodos.filter(
      (t) => Boolean(t) && (t.status === "in_progress" || (!t.completed && Boolean(t.activeForm))),
    );
    if (inProgress.length > 0) {
      const recentToolKeywords = new Set<string>();
      for (const s of steps.slice(-DRIFT_WINDOW)) {
        recentToolKeywords.add(s.name.toLowerCase());
        for (const k of extractKeywords(s.label)) {
          recentToolKeywords.add(k);
        }
      }
      for (const t of inProgress) {
        const kw = extractKeywords(`${t.activeForm ?? ""} ${t.text ?? ""}`);
        if (kw.size === 0) continue;
        let matched = false;
        for (const k of kw) {
          if (recentToolKeywords.has(k)) {
            matched = true;
            break;
          }
        }
        if (!matched) {
          todoDrift = true;
          break;
        }
      }
    }
  }
  if (todoDrift) {
    liveIssues.push({
      kind: "todo_drift",
      severity: "warning",
      key: "todo_drift",
      text: "⚠ Todo 漂移",
    });
  }

  const activeHighIssues = liveIssues.filter(isHighSeverityIssue);
  const efficiencyBits: string[] = [
    ...cappedRepeated.map((rf) => rf.text),
    ...slowTools.slice(-2).map((s) => s.text),
    ...(stuckText ? [stuckText] : []),
  ];

  return {
    liveIssues,
    activeHighIssues,
    slowTools,
    repeatedFails: cappedRepeated,
    stallMs,
    stuckText,
    testStatus,
    todos: latestTodos,
    hasIncompleteTodo: incompleteTodo,
    todoDrift,
    hasActiveAlert: liveIssues.length > 0 || testStatus?.status === "failed",
    efficiencyBits,
  };
}
