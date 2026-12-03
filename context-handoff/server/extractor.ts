import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { redactSecrets } from "./redact";

export interface TimelineEntryLike {
  item: AgentTimelineItem;
  turnId?: string;
  timestamp: string;
  seqStart: number;
  seqEnd?: number;
}

export interface TimelinePageLike {
  epoch: string;
  reset?: boolean;
  staleCursor?: boolean;
  hasOlder?: boolean;
  startCursor?: { epoch: string; seq: number } | null;
  /** 当前活跃 provider 段的起始 seq（Paseo 0.19+ 投影响应字段），用于 O(1) 判定是否晚于基准游标发生过原生切换；影响范围：detectNativeSwitchForPending。 */
  activeSegmentStartSeq?: number | null;
  entries: readonly TimelineEntryLike[];
}

export interface TimelineReaderLike {
  refetch(options?: {
    direction?: "tail" | "before" | "after";
    cursor?: { epoch: string; seq: number };
    limit?: number;
    projection?: "projected" | "canonical";
    wholeTurns?: boolean;
  }): Promise<TimelinePageLike>;
}

export interface ContextExtractionInput {
  agentId: string;
  role: "main" | "subagent";
  parentAgentId: string | null;
  provider: string;
  model: string | null;
  workspaceId: string | null;
  cwd: string;
  title: string | null;
  usedTokens: number;
  now?: Date;
}

export interface ExtractedContext {
  initialInstruction: string | null;
  recentMessages: Array<{ role: "user" | "assistant"; text: string; timestamp: string }>;
  latestTodoItems: Array<{ text: string; completed: boolean; status?: string }>;
  latestPlanText: string | null;
  touchedFiles: string[];
  recentCommands: Array<{ command: string; status: string; exitCode: number | null }>;
  errorSummaries: string[];
  rolePrefix: string | null;
  efficiencyGuardBlock: string | null;
  transcriptMarkdown: string;
}

// 仅匹配剥离前导 [Handoff] 后的行首角色前缀，防止正文中出现的 [cr] 抢占标签；业务背景：避免角色误标；影响范围：extractRolePrefix 与 buildHandoffTitle
const ROLE_PREFIX_RE = /^\s*(?:\[Handoff\]\s*)*\[(rd|fe|qa|cr|easy)\]/i;
// 匹配行首残留的历史角色标签（如 [cr]、[rd]），用于主控 Handoff 剥离旧标题误标；业务背景：防止主控旧标签透传至新主控；影响范围：buildHandoffTitle
const LEADING_ROLE_TAG_RE = /^(?:\[(?:rd|fe|qa|cr|easy)\]\s*)+/i;
// 归档快照总字节硬上限（4KB），对齐协作规范 <=4KB 约束并避免接力后上下文再次迅速触顶；业务背景：修复 38KB-75KB 快照膨胀；影响范围：transcriptMarkdown 归档生成
const MAX_TRANSCRIPT_BYTES = 4096;
// 匹配插件生成的接力 Prompt 首行（可选 [Handoff]/[role] 前缀 + 固定标题），用于多跳接力时剥离外层包装
const HANDOFF_PROMPT_HEADER_RE =
  /^\s*(?:\[(?:handoff|[a-z0-9_-]+)\]\s*)*接力任务（自动 Context Handoff）[ \t]*(?:\r?\n|$)/i;
const MAX_HANDOFF_UNWRAP_DEPTH = 16;
const MAX_TIMELINE_ROWS = 500;
const PAGE_SIZE = 100;

interface OpenFenceState {
  char: "`" | "~";
  length: number;
}

/**
 * 按 CommonMark 围栏代码块规则推进单行围栏状态：
 * 行首最多 3 空格后的 3+ 个反引号（info string 不含反引号）或波浪线开启围栏；
 * 同字符且长度 >= 开启围栏、仅以空白结尾的行闭合围栏。
 */
function advanceFenceState(line: string, current: OpenFenceState | null): OpenFenceState | null {
  if (!current) {
    const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!openMatch) return null;
    const fence = openMatch[1]!;
    const info = openMatch[2] ?? "";
    const char = fence[0] as "`" | "~";
    if (char === "`" && info.includes("`")) return null;
    return { char, length: fence.length };
  }
  const closeMatch = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
  if (closeMatch) {
    const fence = closeMatch[1]!;
    if (fence[0] === current.char && fence.length >= current.length) {
      return null;
    }
  }
  return current;
}

/**
 * 检测文本末尾是否仍停留在未闭合的 Markdown 代码围栏内；若未闭合则返回对应的闭合围栏标记（如 "```" 或 "~~~"）。
 */
export function findUnclosedCodeFence(text: string): string | null {
  let openFence: OpenFenceState | null = null;
  for (const line of text.split(/\r?\n/)) {
    openFence = advanceFenceState(line, openFence);
  }
  return openFence ? openFence.char.repeat(openFence.length) : null;
}

/**
 * 按字符预算安全截断文本：实际发生截断且正文停留在未闭合围栏内时，在截断后缀前自动补全闭合围栏，
 * 避免如 ```ui 吞掉后续 ## 接力指令 等标题段落。
 */
export function truncate(text: string, maxChars: number): string {
  const normalized = text.trim();
  if (normalized.length <= maxChars) return normalized;

  const suffix = "\n…(truncated)";
  let candidate = normalized.slice(0, Math.max(0, maxChars - 16));
  let closingFence = findUnclosedCodeFence(candidate);
  if (!closingFence) {
    return `${candidate}${suffix}`;
  }

  // 若补全闭合围栏会超出 maxChars，则收敛正文长度并在重新切分后重算围栏状态
  for (let i = 0; i < 4 && closingFence; i++) {
    const closure = `\n${closingFence}`;
    const neededBodyChars = maxChars - suffix.length - closure.length;
    if (neededBodyChars < 0) {
      // 极小预算下无法同时容纳闭合围栏与后缀，保持原有切片不越界
      return `${candidate}${suffix}`;
    }
    if (candidate.length <= neededBodyChars) {
      return `${candidate}${closure}${suffix}`;
    }
    candidate = normalized.slice(0, neededBodyChars).trimEnd();
    closingFence = findUnclosedCodeFence(candidate);
  }

  return closingFence ? `${candidate}\n${closingFence}${suffix}` : `${candidate}${suffix}`;
}

/** 按 UTF-8 字节上限截取完整 Unicode 码点前缀，避免截断多字节字符或代理对。 */
function sliceUtf8Prefix(text: string, maxPrefixBytes: number): string {
  if (maxPrefixBytes <= 0) return "";
  let used = 0;
  let result = "";
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > maxPrefixBytes) break;
    result += ch;
    used += chBytes;
  }
  return result;
}

/**
 * 按 UTF-8 字节预算安全截断文本（按 Unicode 码点累加，避免劈开多字节字符或代理对导致乱码）。
 * 若实际发生截断且正文停留在未闭合围栏内，则在后缀前自动补全闭合围栏并保证总字节数严格 <= maxBytes。
 * 业务背景：中文与 Emoji 占 3-4 字节，需保证归档快照严格 <=4096 字节且不因未闭合围栏吞掉后续 Markdown 分节。
 */
export function truncateUtf8Bytes(text: string, maxBytes: number, suffix = "\n…(truncated)"): string {
  const normalized = text.trim();
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(normalized, "utf8") <= maxBytes) return normalized;

  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const effectiveSuffix = suffixBytes < maxBytes ? suffix : "";
  const effectiveSuffixBytes = Buffer.byteLength(effectiveSuffix, "utf8");
  const bodyBudget = maxBytes - effectiveSuffixBytes;

  let candidate = sliceUtf8Prefix(normalized, bodyBudget).trimEnd();
  let closingFence = findUnclosedCodeFence(candidate);
  if (!closingFence) {
    return `${candidate}${effectiveSuffix}`;
  }

  // CommonMark 闭合围栏行末尾不能紧跟非空白字符（如 "…"），若后缀不以换行开头则在闭合围栏后换行分隔
  const fenceSuffix = effectiveSuffix && !effectiveSuffix.startsWith("\n") ? `\n${effectiveSuffix}` : effectiveSuffix;
  const fenceSuffixBytes = Buffer.byteLength(fenceSuffix, "utf8");

  // 收敛预算：重切后可能暴露外层更长围栏或退回围栏之外，最多迭代 4 次直至总字节严格 <= maxBytes
  for (let i = 0; i < 4 && closingFence; i++) {
    const closure = `\n${closingFence}`;
    const closureBytes = Buffer.byteLength(closure, "utf8");
    if (closureBytes + fenceSuffixBytes > maxBytes) {
      // 若加上带换行的后缀超出总预算，尝试省去后缀仅保住闭合围栏与严格字节上限
      if (closureBytes <= maxBytes) {
        const noSuffixBudget = maxBytes - closureBytes;
        const shrunk = sliceUtf8Prefix(normalized, noSuffixBudget).trimEnd();
        const recheck = findUnclosedCodeFence(shrunk);
        if (!recheck) return shrunk;
        if (Buffer.byteLength(`\n${recheck}`, "utf8") <= closureBytes) {
          return `${shrunk}\n${recheck}`;
        }
      }
      return `${candidate}${effectiveSuffix}`;
    }
    const neededBodyBytes = maxBytes - closureBytes - fenceSuffixBytes;
    if (Buffer.byteLength(candidate, "utf8") <= neededBodyBytes) {
      return `${candidate}${closure}${fenceSuffix}`;
    }
    candidate = sliceUtf8Prefix(normalized, neededBodyBytes).trimEnd();
    closingFence = findUnclosedCodeFence(candidate);
  }

  if (!closingFence) {
    // 重切后已退出围栏，此时 candidate <= neededBodyBytes <= bodyBudget，可直接安全拼接原后缀
    return `${candidate}${effectiveSuffix}`;
  }
  const fallbackClosure = `\n${closingFence}`;
  if (Buffer.byteLength(candidate, "utf8") + Buffer.byteLength(fallbackClosure, "utf8") + fenceSuffixBytes <= maxBytes) {
    return `${candidate}${fallbackClosure}${fenceSuffix}`;
  }
  return `${candidate}${effectiveSuffix}`;
}

/**
 * 检查当前接力块内（在遇到其他非围栏二级标题前）是否包含 `## 原始任务目标` 标题行。
 */
function hasImmediateOriginalGoalHeading(lines: readonly string[]): boolean {
  let openFence: OpenFenceState | null = null;
  for (const line of lines) {
    if (!openFence && /^## 原始任务目标[ \t]*$/.test(line)) {
      return true;
    }
    if (!openFence && /^## /.test(line)) {
      return false;
    }
    openFence = advanceFenceState(line, openFence);
  }
  return false;
}

/**
 * 多跳 Handoff 场景下递归剥离外层接力 Prompt 包装，提取最内层的 `## 原始任务目标` 正文（上限 16 层）。
 * 若输入不是本插件生成的接力 Prompt 或未包含 `## 原始任务目标` 节，则原样返回。
 */
export function unwrapInitialInstruction(raw: string): string {
  let current = raw;
  for (let depth = 0; depth < MAX_HANDOFF_UNWRAP_DEPTH; depth++) {
    if (!HANDOFF_PROMPT_HEADER_RE.test(current)) {
      break;
    }

    const lines = current.split(/\r?\n/);
    let openFence: OpenFenceState | null = null;
    let targetIdx = -1;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (!openFence && /^## 原始任务目标[ \t]*$/.test(line)) {
        targetIdx = i;
        break;
      }
      openFence = advanceFenceState(line, openFence);
    }

    if (targetIdx < 0) {
      break;
    }

    const afterTarget = lines.slice(targetIdx + 1);
    const firstContentIdx = afterTarget.findIndex((line) => line.trim() !== "");
    if (firstContentIdx < 0) {
      break;
    }

    // 若 `## 原始任务目标` 正文首行仍是嵌套接力 Prompt 且其自身紧接着包含 `## 原始任务目标`，直接剥离当前外层继续向内解包
    const innerLines = afterTarget.slice(firstContentIdx);
    const innerCandidate = innerLines.join("\n");
    if (HANDOFF_PROMPT_HEADER_RE.test(innerCandidate) && hasImmediateOriginalGoalHeading(innerLines)) {
      current = innerCandidate;
      continue;
    }

    // 否则已到达最内层目标正文：收集直到下一个非代码围栏内的 `## ` 标题为止
    let bodyFence: OpenFenceState | null = null;
    const collected: string[] = [];
    for (const line of afterTarget) {
      if (!bodyFence && /^## /.test(line)) {
        break;
      }
      bodyFence = advanceFenceState(line, bodyFence);
      collected.push(line);
    }

    const extracted = collected.join("\n").trim();
    if (!extracted || extracted === current) {
      break;
    }
    current = extracted;
    break;
  }
  return current;
}

/**
 * 从历史标题和首条指令中提取角色前缀（如 [rd]、[fe]、[qa]、[cr]、[easy]）。
 */
export function extractRolePrefix(title: string | null, firstInstruction: string | null): string | null {
  const titleMatch = title ? title.match(ROLE_PREFIX_RE) : null;
  if (titleMatch) return `[${titleMatch[1].toLowerCase()}]`;
  const instrMatch = firstInstruction ? firstInstruction.match(ROLE_PREFIX_RE) : null;
  if (instrMatch) return `[${instrMatch[1].toLowerCase()}]`;
  return null;
}

/**
 * 从首条用户指令或最近用户消息中提取 [PASEO-EFFICIENCY-GUARD] 约束块。
 * 若多跳接力文本中出现多个标记，优先取最后一次出现的约束块，避免将中间跳次的 Todo/接力指令正文一并吞入。
 */
export function extractEfficiencyGuard(texts: readonly string[]): string | null {
  for (const text of texts) {
    const matches = [...text.matchAll(/\[PASEO-EFFICIENCY-GUARD\]/g)];
    const lastMatch = matches.at(-1);
    if (lastMatch && lastMatch.index !== undefined) {
      return text.slice(lastMatch.index).trim();
    }
  }
  return null;
}

/**
 * 构造新会话标题：保留 [Handoff] 标记与原角色前缀，避免反复拼接多个 [Handoff]。
 * 业务背景：主控会话旧标题若历史残留 [cr] 等前缀，必须在 role === "main" 时剥离；影响范围：新创建接力会话标题。
 */
export function buildHandoffTitle(
  oldTitle: string | null,
  rolePrefix: string | null,
  fallbackId: string,
  role?: "main" | "subagent",
): string {
  // 去除旧标题首尾空白，作为剥离前导标记的基准文本；影响范围：标题前缀清洗
  const raw = (oldTitle ?? "").trim();
  // 剥离所有前导 [Handoff] 标记，防止多轮接力无限叠加前缀；影响范围：主控与子 Agent 标题
  const withoutHandoff = raw.replace(/^(?:\[Handoff\]\s*)+/i, "").trim();
  // 主控会话（role === "main"）额外剥离行首历史角色标签（如 [cr]）及夹杂的 [Handoff]，防止误标透传至新主控；影响范围：主控 Handoff 标题
  const stripped =
    role === "main"
      ? withoutHandoff.replace(LEADING_ROLE_TAG_RE, "").replace(/^(?:\[Handoff\]\s*)+/i, "").trim()
      : withoutHandoff;
  // 剥离后为空时回退至原 Agent ID 前 8 位，保证新标题有效非空；影响范围：无标题或纯标签会话
  const base = stripped || `Session ${fallbackId.slice(0, 8)}`;
  // 仅非主控会话在存在 rolePrefix 且基准标题尚无行首角色标签时拼接角色前缀；影响范围：子 Agent 标题角色保留
  if (role !== "main" && rolePrefix && !ROLE_PREFIX_RE.test(base)) {
    return `[Handoff] ${rolePrefix} ${base}`;
  }
  return `[Handoff] ${base}`;
}

/**
 * 分页读取目标 Agent 的时间线：先从尾部逆序拉取最近上下文，若未触及起点再读取头部以获取首条任务指令。
 */
export async function fetchTimelineWindow(
  timeline: TimelineReaderLike,
): Promise<{ entries: TimelineEntryLike[]; headEntries: TimelineEntryLike[]; epoch?: string }> {
  let collected: TimelineEntryLike[] = [];
  let cursor: { epoch: string; seq: number } | undefined;
  let epoch: string | null = null;
  let reachedStart = false;

  while (collected.length < MAX_TIMELINE_ROWS) {
    const limit = Math.min(PAGE_SIZE, MAX_TIMELINE_ROWS - collected.length);
    const page = await timeline.refetch(
      cursor
        ? { direction: "before", cursor, limit, projection: "projected" }
        : { direction: "tail", limit, projection: "projected" },
    );

    if (epoch !== null && (page.epoch !== epoch || page.reset || page.staleCursor)) {
      break;
    }
    epoch = page.epoch;

    const pageEntries = [...page.entries];
    if (pageEntries.length === 0) {
      if (!page.hasOlder) reachedStart = true;
      break;
    }

    const existingFirstSeq = collected.length > 0 ? collected[0]!.seqStart : Number.POSITIVE_INFINITY;
    const older = pageEntries.filter((entry) => entry.seqStart < existingFirstSeq);
    collected = [...older, ...collected];

    if (page.hasOlder !== true) {
      reachedStart = true;
      break;
    }
    if (!page.startCursor) break;
    cursor = page.startCursor;
  }

  let headEntries: TimelineEntryLike[] = [];
  if (!reachedStart && epoch) {
    try {
      const headPage = await timeline.refetch({
        direction: "after",
        cursor: { epoch, seq: 0 },
        limit: 15,
        projection: "projected",
      });
      if (headPage.epoch === epoch) {
        const minTailSeq = collected[0]?.seqStart ?? Number.POSITIVE_INFINITY;
        headEntries = headPage.entries.filter((entry) => entry.seqStart < minTailSeq);
      }
    } catch {
      // 头部拉取失败不影响基于尾部记录的 Handoff 降级。
    }
  }

  return { entries: collected, headEntries, ...(epoch ? { epoch } : {}) };
}

/**
 * 从时间线切片中抽取结构化上下文，并全部经过敏感信息脱敏。
 */
export function buildExtractedContext(
  input: ContextExtractionInput,
  tailEntries: readonly TimelineEntryLike[],
  headEntries: readonly TimelineEntryLike[] = [],
): ExtractedContext {
  const allEntries = [...headEntries, ...tailEntries];

  const userMessages = allEntries
    .filter((entry): entry is TimelineEntryLike & { item: { type: "user_message"; text: string } } =>
      entry.item.type === "user_message" && typeof entry.item.text === "string" && entry.item.text.trim() !== "",
    );

  const initialInstructionRaw = userMessages[0]?.item.text ?? null;
  // 多跳接力时先剥离外层接力模板，防止 `## 原始任务目标` 递归套娃；rolePrefix 与 efficiencyGuard 仍基于原始首条消息提取
  const unwrappedInitialInstruction = initialInstructionRaw
    ? unwrapInitialInstruction(initialInstructionRaw)
    : null;
  // 先对完整初始指令脱敏再截断，避免长 PEM 私钥尾部被截断丢失结束标记后绕过正则导致正文泄漏；影响范围：initialInstruction 与归档快照
  const initialInstruction = unwrappedInitialInstruction
    ? truncate(redactSecrets(unwrappedInitialInstruction), 2200)
    : null;

  const recentMessages: Array<{ role: "user" | "assistant"; text: string; timestamp: string }> = [];
  for (const entry of tailEntries) {
    if (entry.item.type === "user_message" && entry.item.text.trim()) {
      recentMessages.push({
        role: "user",
        text: redactSecrets(entry.item.text.trim()),
        timestamp: entry.timestamp,
      });
    } else if (entry.item.type === "assistant_message" && entry.item.text.trim()) {
      recentMessages.push({
        role: "assistant",
        text: redactSecrets(entry.item.text.trim()),
        timestamp: entry.timestamp,
      });
    }
  }

  let latestTodoItems: Array<{ text: string; completed: boolean; status?: string }> = [];
  let latestPlanText: string | null = null;
  const fileSet = new Set<string>();
  const recentCommands: Array<{ command: string; status: string; exitCode: number | null }> = [];
  const errorSummaries: string[] = [];

  for (const entry of tailEntries) {
    const item = entry.item;
    if (item.type === "todo" && Array.isArray(item.items)) {
      latestTodoItems = item.items.map((todo) => ({
        text: redactSecrets(todo.text),
        completed: Boolean(todo.completed),
        ...(todo.status ? { status: todo.status } : {}),
      }));
    } else if (item.type === "tool_call") {
      const detail = item.detail;
      if (detail.type === "read" || detail.type === "edit" || detail.type === "write") {
        // 对文件路径执行脱敏后再入集，防止含密钥特征的文件路径原文写入归档；影响范围：touchedFiles 与归档快照
        if (detail.filePath) fileSet.add(redactSecrets(detail.filePath));
      } else if (detail.type === "plan" && typeof detail.text === "string" && detail.text.trim()) {
        // 先对完整计划文本脱敏再截断，防止跨截断边界的私钥正文残留；影响范围：latestPlanText 与归档快照
        latestPlanText = truncate(redactSecrets(detail.text), 2000);
      } else if (detail.type === "shell" && detail.command) {
        recentCommands.push({
          // 先对完整命令行脱敏再截断，确保命令行中长私钥或凭据不会因截断逃逸脱敏；影响范围：recentCommands 与归档快照
          command: truncate(redactSecrets(detail.command), 260),
          status: item.status,
          exitCode: detail.exitCode ?? null,
        });
      }

      if (item.status === "failed") {
        const errMsg =
          typeof item.error === "string"
            ? item.error
            : item.error != null
              ? JSON.stringify(item.error)
              : "tool call failed";
        // 先对完整工具错误脱敏再截断，防止报错携带的私钥或凭据被截断后残留；影响范围：errorSummaries 与归档快照
        errorSummaries.push(truncate(redactSecrets(`${item.name}: ${errMsg}`), 320));
      }
    } else if (item.type === "error" && item.message) {
      // 先对完整异常消息脱敏再截断，避免长错误中的完整凭据截断逃逸；影响范围：errorSummaries 与归档快照
      errorSummaries.push(truncate(redactSecrets(item.message), 320));
    } else if (item.type === "notification" && item.level === "error" && item.message) {
      // 先对完整错误通知脱敏再截断，确保通知内敏感串在截断前完整脱敏；影响范围：errorSummaries 与归档快照
      errorSummaries.push(truncate(redactSecrets(item.message), 320));
    }
  }

  // 仅当来源为 subagent 时才提取并透传行首角色前缀，main 主控恒为 null 以杜绝正文提及 [cr] 导致新主控误标；影响新会话标题与 Prompt 前缀
  const rolePrefix = input.role === "subagent" ? extractRolePrefix(input.title, initialInstructionRaw) : null;
  const efficiencyGuardBlock = extractEfficiencyGuard(
    userMessages.map((entry) => redactSecrets(entry.item.text)),
  );

  const nowIso = (input.now ?? new Date()).toISOString();
  const touchedFiles = [...fileSet];
  // 按 <=4096 字节硬上限与信息优先级拼装归档快照，防止 24 条超长历史对话导致快照膨胀至数十 KB；影响 handoffs/*.md 落盘内容
  const transcriptMarkdown = buildBoundedTranscriptMarkdown({
    input,
    nowIso,
    initialInstruction,
    latestTodoItems,
    latestPlanText,
    touchedFiles,
    recentCommands,
    errorSummaries,
    recentMessages,
  });

  return {
    initialInstruction,
    recentMessages: recentMessages.slice(-8),
    latestTodoItems,
    latestPlanText,
    touchedFiles: touchedFiles.slice(-25),
    recentCommands: recentCommands.slice(-10),
    errorSummaries: errorSummaries.slice(-6),
    rolePrefix,
    efficiencyGuardBlock,
    transcriptMarkdown,
  };
}

/**
 * 在 <=4096 UTF-8 字节硬上限内按优先级组装脱敏归档快照：
 * 优先保留头部元信息、初始指令、Todo、Plan、改动文件、最近命令/错误，再以剩余预算容纳最后几条精简对话摘要。
 * 业务背景：解决原 24 条未截断消息导致快照膨胀到 38KB-75KB 进而引发连续触顶 250K 的问题；影响范围：transcriptMarkdown 生成。
 */
function buildBoundedTranscriptMarkdown(params: {
  input: ContextExtractionInput;
  nowIso: string;
  initialInstruction: string | null;
  latestTodoItems: ExtractedContext["latestTodoItems"];
  latestPlanText: string | null;
  touchedFiles: string[];
  recentCommands: ExtractedContext["recentCommands"];
  errorSummaries: string[];
  recentMessages: ExtractedContext["recentMessages"];
}): string {
  const {
    input,
    nowIso,
    initialInstruction,
    latestTodoItems,
    latestPlanText,
    touchedFiles,
    recentCommands,
    errorSummaries,
    recentMessages,
  } = params;

  // 头部元信息必须优先保留，并对超长 CWD 做单行字节上限保护；影响范围：快照首节元数据
  const headerSection = [
    `# Context Handoff Transcript`,
    ``,
    `- Source Agent ID: \`${input.agentId}\``,
    `- Role: \`${input.role}\``,
    ...(input.parentAgentId ? [`- Parent Agent ID: \`${input.parentAgentId}\``] : []),
    ...(input.workspaceId ? [`- Workspace ID: \`${input.workspaceId}\``] : []),
    // 先对工作目录路径脱敏再按字节截断，防止目录名携带敏感串直接写入头部元信息；影响范围：headerSection CWD 行
    `- CWD: \`${truncateUtf8Bytes(redactSecrets(input.cwd), 200, "…")}\``,
    `- Source Provider/Model: \`${input.provider}${input.model ? `/${input.model}` : ""}\``,
    `- Context Used Tokens: ${input.usedTokens}`,
    `- Created At: ${nowIso}`,
  ].join("\n");

  // 维护各节结果与剩余字节预算，所有分节按 "\n\n" 连接；影响范围：整体 4KB 预算分配
  const sections: string[] = [headerSection];
  // 扣减头部元信息字节占用，得到后续可选分节可分配的剩余预算；影响范围：后续分节准入判断
  let remainingBytes = MAX_TRANSCRIPT_BYTES - Buffer.byteLength(headerSection, "utf8");

  // 通用追加逻辑：确保每追加一节都不突破剩余字节预算（含 "\n\n" 分隔符 2 字节）；影响范围：结构化分节写入
  const appendSection = (sectionText: string): boolean => {
    // 计算本节连同 "\n\n" 分隔符所需的总 UTF-8 字节数；影响范围：分节准入校验
    const needed = 2 + Buffer.byteLength(sectionText, "utf8");
    // 剩余预算不足时跳过整节，避免破坏 4KB 硬上限；影响范围：降级裁剪策略
    if (needed > remainingBytes) return false;
    // 将合规分节写入输出列表；影响范围：最终快照组装
    sections.push(sectionText);
    // 同步扣减剩余可用字节预算，供后续低优先级分节复用；影响范围：remainingBytes 状态维护
    remainingBytes -= needed;
    // 返回追加成功标记；影响范围：调用方状态判断
    return true;
  };

  // 构建列表类分节的通用辅助：在条数上限、本节字节上限和总剩余预算内逐条追加，支持按时间逆序优先保留最新条目；影响范围：Todo/Files/Commands/Errors 分节
  const buildBoundedListSection = (
    title: string,
    lines: string[],
    sectionCapBytes: number,
    // 是否按时间逆序从最新条目开始选取并在返回前恢复正序；影响范围：Recent Errors 紧预算取舍
    preferLatest = false,
  ): string | null => {
    // 空列表无需渲染空分节，节省标题与分隔符字节；影响范围：列表分节渲染
    if (lines.length === 0) return null;
    // 为 "\n\n" 分隔符留出 2 字节后计算本节可用上限；影响范围：单节预算计算
    const available = Math.min(sectionCapBytes, remainingBytes - 2);
    // 构造固定二级标题前缀；影响范围：分节 Markdown 格式
    const heading = `${title}\n\n`;
    // 统计标题自身字节数作为本节保底占用；影响范围：列表条目预算起点
    const headingBytes = Buffer.byteLength(heading, "utf8");
    // 剩余空间不足以容纳标题和最起码内容时放弃本节；影响范围：极紧预算兜底
    if (available <= headingBytes + 16) return null;

    // 暂存预算内选中保留的条目；影响范围：列表正文输出
    const kept: string[] = [];
    // 初始化已用字节为标题占用；影响范围：逐行累加预算
    let used = headingBytes;
    if (preferLatest) {
      // 逆序遍历优先保住最新错误，避免预算耗尽时只保留旧错误而丢失最新阻塞原因；影响范围：Recent Errors 裁剪优先级
      for (let i = lines.length - 1; i >= 0; i--) {
        // 取出当前逆序候选行；影响范围：错误行字节计算
        const line = lines[i]!;
        // 每增加一行需多算 1 字节换行符（首条选中除外）；影响范围：行级字节精确累加
        const lineBytes = (kept.length > 0 ? 1 : 0) + Buffer.byteLength(line, "utf8");
        // 若追加当前条目将超出本节可用预算则立即停止，守住单节与总快照字节边界；影响范围：逆序列表预算判断
        if (used + lineBytes > available) break;
        // 预算充足时将当前最新候选行加入保留列表；影响范围：逆序列表入列
        kept.push(line);
        // 累加本行字节占用，扣减本节剩余可用预算；影响范围：逆序列表预算扣减
        used += lineBytes;
      }
      // 反转回从旧到新的展示顺序，保持排查时间线可读性；影响范围：Recent Errors 输出顺序
      kept.reverse();
    } else {
      // 正序遍历候选行，优先保留靠前条目；影响范围：Todo/Files/Commands 常规列表
      for (const line of lines) {
        // 每增加一行需多算 1 字节换行符（首行除外）；影响范围：行级字节精确累加
        const lineBytes = (kept.length > 0 ? 1 : 0) + Buffer.byteLength(line, "utf8");
        // 超出本节可用预算即截停，防止列表节溢出总预算；影响范围：正序列表预算判断
        if (used + lineBytes > available) break;
        // 预算充足时将该行加入保留列表；影响范围：正序列表入列
        kept.push(line);
        // 累加已占用字节数，同步压缩本节剩余预算；影响范围：正序列表预算扣减
        used += lineBytes;
      }
    }
    // 至少保留一条有效条目才返回完整分节，否则返回 null 跳过渲染；影响范围：列表分节输出
    return kept.length > 0 ? `${heading}${kept.join("\n")}` : null;
  };

  // 1) Initial Instruction：单节截断至 <=420 字节，保留核心任务目标；影响范围：初始指令摘要
  const instrHeading = "## Initial Instruction\n\n";
  // 计算 Initial Instruction 正文可分配字节预算（上限 420B 且不超剩余总预算）；影响范围：初始指令长度控制
  const instrBudget = Math.min(420, remainingBytes - 2 - Buffer.byteLength(instrHeading, "utf8"));
  if (instrBudget >= 32) {
    // 按字节预算安全截断初始指令文本，缺失时兜底提示；影响范围：初始指令正文
    const instrBody = truncateUtf8Bytes(initialInstruction ?? "(not available)", instrBudget, "…");
    // 追加初始指令分节并扣减总预算；影响范围：快照第 1 优先级内容
    appendSection(`${instrHeading}${instrBody}`);
  }

  // 2) Latest Todo List：最多取前 12 条，每条 <=120 字节；影响范围：进度摘要
  if (latestTodoItems.length > 0) {
    // 截取前 12 条 Todo 并按单条 120B 截断格式化为 Markdown 复选框；影响范围：Todo 列表条目
    const todoLines = latestTodoItems
      .slice(0, 12)
      .map((todo) => `- [${todo.completed ? "x" : " "}] ${truncateUtf8Bytes(todo.text, 120, "…")}`);
    // 在 560B 上限内构建 Todo 分节；影响范围：Todo 分节裁剪
    const todoSection = buildBoundedListSection("## Latest Todo List", todoLines, 560);
    // 非空时写入快照并更新剩余预算；影响范围：快照第 2 优先级内容
    if (todoSection) appendSection(todoSection);
  }

  // 3) Latest Plan：单节截断至 <=420 字节；影响范围：执行计划摘要
  if (latestPlanText) {
    // 固定 Plan 标题前缀；影响范围：Plan 分节格式
    const planHeading = "## Latest Plan\n\n";
    // 计算 Plan 正文可用字节预算（上限 420B）；影响范围：Plan 长度控制
    const planBudget = Math.min(420, remainingBytes - 2 - Buffer.byteLength(planHeading, "utf8"));
    if (planBudget >= 40) {
      // 预算达标时截断 Plan 正文并追加分节；影响范围：快照第 3 优先级内容
      appendSection(`${planHeading}${truncateUtf8Bytes(latestPlanText, planBudget, "…")}`);
    }
  }

  // 4) Touched Files：保留最近 15 个改动文件，每条路径 <=160 字节；影响范围：关键文件列表
  if (touchedFiles.length > 0) {
    // 取最近 15 个路径并格式化为 Markdown 列表行；影响范围：文件清单条目
    const fileLines = touchedFiles
      .slice(-15)
      // 归档输出前对路径再次确保脱敏后再截断，兜底拦截直接传入的敏感路径；影响范围：Touched Files 归档节
      .map((file) => `- \`${truncateUtf8Bytes(redactSecrets(file), 160, "…")}\``);
    // 在 520B 上限内构建改动文件分节；影响范围：Touched Files 裁剪
    const filesSection = buildBoundedListSection("## Touched Files", fileLines, 520);
    // 非空时追加分节并扣减预算；影响范围：快照第 4 优先级内容
    if (filesSection) appendSection(filesSection);
  }

  // 5) Recent Shell Commands：保留最近 8 条命令，每条 <=140 字节；影响范围：命令状态摘要
  if (recentCommands.length > 0) {
    // 格式化最近 8 条命令的状态、退出码与截断命令行；影响范围：命令清单条目
    const cmdLines = recentCommands.slice(-8).map((cmd) => {
      // 仅在存在退出码时附带 exit 标记；影响范围：命令行状态可读性
      const code = cmd.exitCode === null ? "" : ` (exit=${cmd.exitCode})`;
      // 组装单条命令记录并对命令字符串做 140B 上限截断；影响范围：单条命令字节控制
      return `- [${cmd.status}${code}] \`${truncateUtf8Bytes(cmd.command, 140, "…")}\``;
    });
    // 在 480B 上限内构建命令分节；影响范围：Recent Shell Commands 裁剪
    const cmdSection = buildBoundedListSection("## Recent Shell Commands", cmdLines, 480);
    // 非空时追加分节并扣减预算；影响范围：快照第 5 优先级内容
    if (cmdSection) appendSection(cmdSection);
  }

  // 6) Recent Errors：保留最近 5 条错误，每条 <=180 字节，紧预算时逆序保住最新错误；影响范围：失败与异常摘要
  if (errorSummaries.length > 0) {
    // 取最近 5 条错误摘要并按单条 180B 截断；影响范围：错误清单条目
    const errLines = errorSummaries
      .slice(-5)
      .map((err) => `- ${truncateUtf8Bytes(err, 180, "…")}`);
    // 传入 preferLatest=true，确保节满裁剪时丢弃较旧错误而非最新错误；影响范围：Recent Errors 分节
    const errSection = buildBoundedListSection("## Recent Errors", errLines, 440, true);
    // 非空时追加错误分节并扣减预算；影响范围：快照第 6 优先级内容
    if (errSection) appendSection(errSection);
  }

  // 7) Recent Conversation (Redacted)：利用全部剩余预算，从最新消息往回最多保留最后 8 条精简摘要；影响范围：对话接力上下文
  const convHeading = "## Recent Conversation (Redacted)\n\n";
  // 扣除分节分隔符与标题后计算对话正文的全部剩余可用预算；影响范围：对话分节预算上限
  const convAvailable = remainingBytes - 2 - Buffer.byteLength(convHeading, "utf8");
  // 兼容最多 24 条入参但最终最多选取末尾 8 条用于归档，控制快照信噪比；影响范围：对话候选范围
  const candidateMsgs = recentMessages.slice(-24).slice(-8);
  if (candidateMsgs.length > 0 && convAvailable >= 48) {
    // 按逆序累积选中的对话块；影响范围：对话筛选缓冲
    const selectedBlocks: string[] = [];
    // 记录已用对话正文总字节数；影响范围：对话预算控制
    let usedConvBytes = 0;

    // 逆序遍历以优先保住最新几条消息，放满剩余预算后停止；影响范围：最近对话取舍顺序
    for (let i = candidateMsgs.length - 1; i >= 0; i--) {
      // 取出当前逆序候选对话条目；影响范围：对话块拼装
      const msg = candidateMsgs[i]!;
      // 生成单条对话的角色与时间戳子标题；影响范围：对话格式
      const msgHeader = `### ${msg.role.toUpperCase()} (${msg.timestamp})\n\n`;
      // 单条对话正文限制 <=240 字节，避免单条超长消息独占全部预算；影响范围：单条消息可读性与覆盖条数
      const bodySnippet = truncateUtf8Bytes(msg.text, 240, "…");
      // 组合当前对话块；影响范围：对话块字节统计
      const block = `${msgHeader}${bodySnippet}`;
      // 计算加入当前块所需增量字节（非首条需加 "\n\n" 2 字节分隔符）；影响范围：对话预算判断
      const blockBytes = (selectedBlocks.length > 0 ? 2 : 0) + Buffer.byteLength(block, "utf8");

      if (usedConvBytes + blockBytes <= convAvailable) {
        // 预算充足时将当前对话块入列；影响范围：selectedBlocks 更新
        selectedBlocks.push(block);
        // 累加已占用的对话预算；影响范围：usedConvBytes 更新
        usedConvBytes += blockBytes;
      } else if (selectedBlocks.length === 0) {
        // 若连最新 1 条按 240B 都放不下，则按当前可用剩余空间对最新 1 条做硬适配截断；影响范围：极紧预算下保留最后一条消息
        const fallbackBodyBudget = convAvailable - Buffer.byteLength(msgHeader, "utf8");
        if (fallbackBodyBudget >= 16) {
          // 至少可容纳 16B 正文时写入硬截断后的最新消息块；影响范围：极紧预算兜底输出
          selectedBlocks.push(`${msgHeader}${truncateUtf8Bytes(msg.text, fallbackBodyBudget, "…")}`);
        }
        // 已尽力保住最后一条后结束循环；影响范围：终止对话遍历
        break;
      } else {
        // 已有较新对话且剩余预算不足以放下更旧消息时直接结束；影响范围：终止对话遍历
        break;
      }
    }

    if (selectedBlocks.length > 0) {
      // 反转回时间正序拼装对话分节；影响范围：对话阅读顺序
      appendSection(`${convHeading}${selectedBlocks.reverse().join("\n\n")}`);
    }
  }

  // 将所有已准入分节用空行拼接成最终 Markdown 文本；影响范围：归档快照组装
  const assembled = sections.join("\n\n");
  // 最终 UTF-8 字节硬上限兜底，保证任何极端输入下返回值绝对 <=4096 字节且无截断乱码；影响范围：落盘字节合规
  return Buffer.byteLength(assembled, "utf8") <= MAX_TRANSCRIPT_BYTES
    ? assembled
    : truncateUtf8Bytes(assembled, MAX_TRANSCRIPT_BYTES);
}

/**
 * 构造自包含、精炼的接力 Prompt，确保新会话立刻明确目标、进度、关键文件与落盘记录路径。
 */
export function buildHandoffPrompt(
  input: ContextExtractionInput,
  extracted: ExtractedContext,
  handoffFilePath: string,
): string {
  const sections: string[] = [];

  if (extracted.rolePrefix) {
    sections.push(`${extracted.rolePrefix} 接力任务（自动 Context Handoff）`);
  } else {
    sections.push(`接力任务（自动 Context Handoff）`);
  }

  // 对上一会话标题做脱敏与截断，确保接力会话首条 Prompt 明确保留原会话 ID、标题与归档路径三要素；影响范围：buildHandoffPrompt。
  const safeOldTitle = input.title?.trim() ? truncate(redactSecrets(input.title.trim()), 200) : "(无标题)";

  sections.push(
    [
      `原会话 \`${input.agentId}\`（${input.role === "subagent" ? "子 Agent" : "主 Agent"}）上下文用量已达 ${input.usedTokens.toLocaleString("en-US")} tokens，已自动切换至本新会话继续推进。`,
      `- 原会话标题: \`${safeOldTitle}\``,
      `- 工作目录: \`${input.cwd}\``,
      ...(input.parentAgentId ? [`- 父 Agent ID: \`${input.parentAgentId}\``] : []),
      `- 完整脱敏上下文归档: \`${handoffFilePath}\`（如需回溯历史细节请按需分段读取该文件，无需从头重复探索）`,
    ].join("\n"),
  );

  if (extracted.initialInstruction) {
    sections.push(`## 原始任务目标\n${truncate(extracted.initialInstruction, 1400)}`);
  }

  if (extracted.latestTodoItems.length > 0) {
    const todoLines = extracted.latestTodoItems
      .slice(0, 15)
      .map((item) => `- [${item.completed ? "x" : " "}] ${truncate(item.text, 200)}`);
    sections.push(`## 当前进度（Todo）\n${todoLines.join("\n")}`);
  }

  if (extracted.latestPlanText) {
    sections.push(`## 最新计划（Plan）\n${truncate(extracted.latestPlanText, 1200)}`);
  }

  if (extracted.touchedFiles.length > 0) {
    sections.push(
      `## 关键文件\n${extracted.touchedFiles.slice(-15).map((file) => `- \`${file}\``).join("\n")}`,
    );
  }

  if (extracted.recentCommands.length > 0) {
    const cmdLines = extracted.recentCommands
      .slice(-6)
      .map((cmd) => `- [${cmd.status}${cmd.exitCode === null ? "" : ` exit=${cmd.exitCode}`}] \`${cmd.command}\``);
    sections.push(`## 最近命令摘要\n${cmdLines.join("\n")}`);
  }

  if (extracted.errorSummaries.length > 0) {
    sections.push(
      `## 阻塞与错误摘要\n${extracted.errorSummaries.slice(-4).map((err) => `- ${err}`).join("\n")}`,
    );
  }

  if (extracted.recentMessages.length > 0) {
    const dialogLines = extracted.recentMessages
      .slice(-4)
      .map((msg) => `**${msg.role === "user" ? "User" : "Assistant"}**: ${truncate(msg.text, 700)}`);
    sections.push(`## 最近对话摘要\n${dialogLines.join("\n\n")}`);
  }

  sections.push(
    `## 接力指令\n请基于以上进度与归档记录 \`${handoffFilePath}\` 直接继续完成尚未收尾的工作，不要重复执行已完成步骤。`,
  );

  if (extracted.efficiencyGuardBlock) {
    sections.push(extracted.efficiencyGuardBlock);
  }

  return redactSecrets(sections.join("\n\n"));
}
