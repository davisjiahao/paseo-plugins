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

const ROLE_PREFIX_RE = /\[(rd|fe|qa|cr|easy)\]/i;
const GUARD_HEADER_RE = /\[PASEO-EFFICIENCY-GUARD\][\s\S]*$/m;
const MAX_TIMELINE_ROWS = 500;
const PAGE_SIZE = 100;

function truncate(text: string, maxChars: number): string {
  const normalized = text.trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 16))}\n…(truncated)`;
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
 */
export function extractEfficiencyGuard(texts: readonly string[]): string | null {
  for (const text of texts) {
    const match = text.match(GUARD_HEADER_RE);
    if (match) return match[0].trim();
  }
  return null;
}

/**
 * 构造新会话标题：保留 [Handoff] 标记与原角色前缀，避免反复拼接多个 [Handoff]。
 */
export function buildHandoffTitle(oldTitle: string | null, rolePrefix: string | null, fallbackId: string): string {
  const raw = (oldTitle ?? "").trim();
  const stripped = raw.replace(/^(?:\[Handoff\]\s*)+/i, "").trim();
  const base = stripped || `Session ${fallbackId.slice(0, 8)}`;
  if (rolePrefix && !ROLE_PREFIX_RE.test(base)) {
    return `[Handoff] ${rolePrefix} ${base}`;
  }
  return `[Handoff] ${base}`;
}

/**
 * 分页读取目标 Agent 的时间线：先从尾部逆序拉取最近上下文，若未触及起点再读取头部以获取首条任务指令。
 */
export async function fetchTimelineWindow(
  timeline: TimelineReaderLike,
): Promise<{ entries: TimelineEntryLike[]; headEntries: TimelineEntryLike[] }> {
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

  return { entries: collected, headEntries };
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
  const initialInstruction = initialInstructionRaw ? redactSecrets(truncate(initialInstructionRaw, 2200)) : null;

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
        if (detail.filePath) fileSet.add(detail.filePath);
      } else if (detail.type === "plan" && typeof detail.text === "string" && detail.text.trim()) {
        latestPlanText = redactSecrets(truncate(detail.text, 2000));
      } else if (detail.type === "shell" && detail.command) {
        recentCommands.push({
          command: redactSecrets(truncate(detail.command, 260)),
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
        errorSummaries.push(redactSecrets(truncate(`${item.name}: ${errMsg}`, 320)));
      }
    } else if (item.type === "error" && item.message) {
      errorSummaries.push(redactSecrets(truncate(item.message, 320)));
    } else if (item.type === "notification" && item.level === "error" && item.message) {
      errorSummaries.push(redactSecrets(truncate(item.message, 320)));
    }
  }

  const rolePrefix = extractRolePrefix(input.title, initialInstructionRaw);
  const efficiencyGuardBlock = extractEfficiencyGuard(
    userMessages.map((entry) => redactSecrets(entry.item.text)),
  );

  const nowIso = (input.now ?? new Date()).toISOString();
  const touchedFiles = [...fileSet];
  const transcriptLines: string[] = [
    `# Context Handoff Transcript`,
    ``,
    `- Source Agent ID: \`${input.agentId}\``,
    `- Role: \`${input.role}\``,
    ...(input.parentAgentId ? [`- Parent Agent ID: \`${input.parentAgentId}\``] : []),
    ...(input.workspaceId ? [`- Workspace ID: \`${input.workspaceId}\``] : []),
    `- CWD: \`${input.cwd}\``,
    `- Source Provider/Model: \`${input.provider}${input.model ? `/${input.model}` : ""}\``,
    `- Context Used Tokens: ${input.usedTokens}`,
    `- Created At: ${nowIso}`,
    ``,
    `## Initial Instruction`,
    ``,
    initialInstruction ?? "(not available)",
    ``,
  ];

  if (latestTodoItems.length > 0) {
    transcriptLines.push("## Latest Todo List", "");
    for (const todo of latestTodoItems) {
      transcriptLines.push(`- [${todo.completed ? "x" : " "}] ${todo.text}`);
    }
    transcriptLines.push("");
  }

  if (latestPlanText) {
    transcriptLines.push("## Latest Plan", "", latestPlanText, "");
  }

  if (touchedFiles.length > 0) {
    transcriptLines.push("## Touched Files", "");
    for (const file of touchedFiles) {
      transcriptLines.push(`- \`${file}\``);
    }
    transcriptLines.push("");
  }

  if (recentCommands.length > 0) {
    transcriptLines.push("## Recent Shell Commands", "");
    for (const cmd of recentCommands.slice(-20)) {
      const code = cmd.exitCode === null ? "" : ` (exit=${cmd.exitCode})`;
      transcriptLines.push(`- [${cmd.status}${code}] \`${cmd.command}\``);
    }
    transcriptLines.push("");
  }

  if (errorSummaries.length > 0) {
    transcriptLines.push("## Recent Errors", "");
    for (const err of errorSummaries.slice(-10)) {
      transcriptLines.push(`- ${err}`);
    }
    transcriptLines.push("");
  }

  transcriptLines.push("## Recent Conversation (Redacted)", "");
  for (const msg of recentMessages.slice(-24)) {
    transcriptLines.push(`### ${msg.role.toUpperCase()} (${msg.timestamp})`, "", msg.text, "");
  }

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
    transcriptMarkdown: transcriptLines.join("\n"),
  };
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

  sections.push(
    [
      `原会话 \`${input.agentId}\`（${input.role === "subagent" ? "子 Agent" : "主 Agent"}）上下文用量已达 ${input.usedTokens.toLocaleString("en-US")} tokens，已自动切换至本新会话继续推进。`,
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
