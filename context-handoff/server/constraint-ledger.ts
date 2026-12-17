import { mkdir, readdir, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { PluginAttachmentItem } from "@getpaseo/plugin";
import {
  buildConstraintAttachmentItem,
  type ConstraintLedgerSnapshot,
} from "../shared/constraint-ledger";
import {
  fetchTimelineWindow,
  truncateUtf8Bytes,
  type TimelineEntryLike,
  type TimelineReaderLike,
} from "./extractor";
import { redactSecrets } from "./redact";
import {
  ensurePrivateDir,
  resolvePluginDataDir,
  sanitizeFilenameSegment,
  writePrivateFile,
} from "./state";

/** 账本落盘 JSON 与渲染摘要的硬性 UTF-8 字节上限（3KB）。 */
export const CONSTRAINT_LEDGER_MAX_BYTES = 3072;
/** 初始目标字段的独立 UTF-8 字节上限（1000B）。 */
export const ORIGINAL_GOAL_MAX_BYTES = 1000;
const MAX_TOUCHED_FILES = 12;

export interface ConstraintLedgerRecord {
  version: 1;
  agentId: string;
  updatedAt: string;
  originalGoal: string | null;
  constraints: string[];
  planOrTodo: string | null;
  touchedFiles: string[];
}

export type LoggerLike = Pick<Console, "info" | "warn" | "error">;

/** 中英文纠偏/约束句识别模式：命中后纳入滚动约束账本。 */
const CONSTRAINT_PATTERN_RE =
  /(?:不要|必须|禁止|严禁|禁|不得|不能|切勿|务必|改用|只准|只能|仅|先)|\b(?:must|never|do\s+not|don't|only|always|avoid|todo)\b/i;

const LEADING_BULLET_RE = /^[-*•]+\s+|^\d+[.)]\s+/;

/** 按行与中英文句号/分号/感叹号拆句，并剥离列表前导符。 */
function splitCandidateSentences(text: string): string[] {
  const normalized = text.replace(/\r\n/g, "\n");
  const rawLines = normalized.split("\n");
  const sentences: string[] = [];

  for (const rawLine of rawLines) {
    const trimmedLine = rawLine.trim();
    if (!trimmedLine || trimmedLine === "[PASEO-EFFICIENCY-GUARD]") continue;
    // 按中英文句末标点切分，保留各自语句完整语义（英文句号保留在句尾）
    const parts = trimmedLine.split(/(?<=[。！？；;!?])|(?<=\.)(?=\s|$)/);
    for (const part of parts) {
      const cleaned = part.trim().replace(LEADING_BULLET_RE, "").replace(/\s+/g, " ").trim();
      if (cleaned.length >= 2) {
        sentences.push(cleaned);
      }
    }
  }
  return sentences;
}

/**
 * 从用户消息文本提取纠偏与约束句：先整段脱敏再按句筛选，去重并将重复出现项移至末尾（保留最新有效顺序）。
 */
export function extractConstraintsFromText(rawText: string): string[] {
  if (!rawText || !rawText.trim()) return [];
  // 必须先对整段文本执行脱敏，防止跨行或跨句截断导致密钥片段逃逸。
  const redacted = redactSecrets(rawText);
  const deduped: string[] = [];

  for (const sentence of splitCandidateSentences(redacted)) {
    if (!CONSTRAINT_PATTERN_RE.test(sentence)) continue;
    const bounded = truncateUtf8Bytes(sentence, 280, "…");
    if (!bounded) continue;
    const existingIndex = deduped.indexOf(bounded);
    if (existingIndex >= 0) {
      deduped.splice(existingIndex, 1);
    }
    deduped.push(bounded);
  }
  return deduped;
}

/** 合并旧账本与新提取列表，保持去重且最新条目靠后，便于按字节预算从最旧项开始裁剪。 */
function mergeOrderedUnique(existing: readonly string[], incoming: readonly string[], maxItems?: number): string[] {
  const merged = [...existing];
  for (const item of incoming) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const idx = merged.indexOf(trimmed);
    if (idx >= 0) {
      merged.splice(idx, 1);
    }
    merged.push(trimmed);
  }
  if (maxItems !== undefined && merged.length > maxItems) {
    return merged.slice(merged.length - maxItems);
  }
  return merged;
}

/** 将结构化约束账本渲染为紧凑可读的 Markdown 摘要文本。 */
export function renderConstraintLedgerSummary(record: ConstraintLedgerRecord): string {
  const sections: string[] = [];
  if (record.originalGoal) {
    sections.push(`- 初始目标: ${record.originalGoal}`);
  }
  if (record.constraints.length > 0) {
    const lines = record.constraints.map((c) => `  - ${c}`).join("\n");
    sections.push(`- 关键约束:\n${lines}`);
  }
  if (record.planOrTodo) {
    sections.push(`- 当前计划/待办: ${record.planOrTodo}`);
  }
  if (record.touchedFiles.length > 0) {
    sections.push(`- 涉及文件: ${record.touchedFiles.join(", ")}`);
  }
  if (sections.length === 0) return "";
  return `## 早期目标与约束账本\n${sections.join("\n")}`;
}

/**
 * 裁剪账本字段直到满足双硬上限：
 * 1) 渲染摘要 renderConstraintLedgerSummary(record) <= 3072B UTF-8；
 * 2) 落盘 JSON 序列化内容 <= 3072B UTF-8。
 */
export function enforceLedgerByteBudget(input: ConstraintLedgerRecord): ConstraintLedgerRecord {
  const record: ConstraintLedgerRecord = {
    version: 1,
    agentId: input.agentId,
    updatedAt: input.updatedAt,
    originalGoal: input.originalGoal
      ? truncateUtf8Bytes(input.originalGoal, ORIGINAL_GOAL_MAX_BYTES, "…")
      : null,
    constraints: [...input.constraints],
    planOrTodo: input.planOrTodo ? truncateUtf8Bytes(input.planOrTodo, 600, "…") : null,
    touchedFiles: input.touchedFiles.slice(-MAX_TOUCHED_FILES),
  };

  const fits = (): boolean => {
    const jsonBytes = Buffer.byteLength(JSON.stringify(record) + "\n", "utf8");
    const summaryBytes = Buffer.byteLength(renderConstraintLedgerSummary(record), "utf8");
    return jsonBytes <= CONSTRAINT_LEDGER_MAX_BYTES && summaryBytes <= CONSTRAINT_LEDGER_MAX_BYTES;
  };

  // 移除 200 次人为上限：每轮必然严格缩减条目或字节数，对任意规模历史消息收敛且绝不死循环。
  while (!fits()) {
    if (record.touchedFiles.length > 0) {
      record.touchedFiles.shift();
      continue;
    }
    if (record.constraints.length > 1) {
      record.constraints.shift();
      continue;
    }
    if (record.planOrTodo && Buffer.byteLength(record.planOrTodo, "utf8") > 120) {
      const curBytes = Buffer.byteLength(record.planOrTodo, "utf8");
      const nextBytes = Math.max(60, Math.floor(curBytes * 0.6));
      const next = truncateUtf8Bytes(record.planOrTodo, nextBytes, "…");
      record.planOrTodo = Buffer.byteLength(next, "utf8") < curBytes ? next : null;
      continue;
    }
    if (record.constraints.length === 1 && Buffer.byteLength(record.constraints[0]!, "utf8") > 120) {
      const curBytes = Buffer.byteLength(record.constraints[0]!, "utf8");
      const nextBytes = Math.max(60, Math.floor(curBytes * 0.6));
      const next = truncateUtf8Bytes(record.constraints[0]!, nextBytes, "…");
      if (Buffer.byteLength(next, "utf8") < curBytes && next.length > 0) {
        record.constraints[0] = next;
      } else {
        record.constraints.shift();
      }
      continue;
    }
    if (record.planOrTodo) {
      record.planOrTodo = null;
      continue;
    }
    if (record.originalGoal && Buffer.byteLength(record.originalGoal, "utf8") > 120) {
      const curBytes = Buffer.byteLength(record.originalGoal, "utf8");
      const nextBytes = Math.max(80, Math.floor(curBytes * 0.6));
      const next = truncateUtf8Bytes(record.originalGoal, nextBytes, "…");
      record.originalGoal = Buffer.byteLength(next, "utf8") < curBytes ? next : null;
      continue;
    }
    if (record.constraints.length > 0) {
      record.constraints.shift();
      continue;
    }
    if (record.originalGoal) {
      const curBytes = Buffer.byteLength(record.originalGoal, "utf8");
      if (curBytes > 24) {
        const nextBytes = Math.max(12, Math.floor(curBytes * 0.5));
        const next = truncateUtf8Bytes(record.originalGoal, nextBytes, "…");
        record.originalGoal = Buffer.byteLength(next, "utf8") < curBytes && next.length > 0 ? next : null;
      } else {
        record.originalGoal = null;
      }
      continue;
    }
    break;
  }

  // 循环后最终兜底裁剪：若仍超限依次清空 touchedFiles / planOrTodo / 尾部外多余 constraints / 缩减 originalGoal。
  if (!fits()) {
    record.touchedFiles = [];
  }
  if (!fits()) {
    record.planOrTodo = null;
  }
  if (!fits() && record.constraints.length > 1) {
    record.constraints = [record.constraints[record.constraints.length - 1]!];
  }
  while (!fits() && record.originalGoal) {
    const curBytes = Buffer.byteLength(record.originalGoal, "utf8");
    if (curBytes <= 16) {
      record.originalGoal = null;
    } else {
      const next = truncateUtf8Bytes(record.originalGoal, Math.floor(curBytes * 0.5), "…");
      record.originalGoal = Buffer.byteLength(next, "utf8") < curBytes && next.length > 0 ? next : null;
    }
  }
  if (!fits() && record.constraints.length > 0) {
    record.constraints = [];
  }

  return record;
}

/**
 * 滚动约束账本持久化存储：将每个会话的账本隔离写入 ledgers/<safeAgentId>.json（目录 0700 / 文件 0600）。
 */
export class ConstraintLedgerStore {
  readonly baseDir: string;
  readonly ledgersDir: string;
  private readonly queues = new Map<string, Promise<void>>();
  private readonly archivedAgents = new Set<string>();

  constructor(customBaseDir?: string) {
    this.baseDir = resolvePluginDataDir(customBaseDir);
    this.ledgersDir = path.join(this.baseDir, "ledgers");
  }

  markArchived(agentId: string): void {
    this.archivedAgents.add(agentId);
  }

  unmarkArchived(agentId: string): void {
    this.archivedAgents.delete(agentId);
  }

  isArchived(agentId: string): boolean {
    return this.archivedAgents.has(agentId);
  }

  resolveLedgerPath(agentId: string): string {
    return path.join(this.ledgersDir, `${sanitizeFilenameSegment(agentId)}.json`);
  }

  async withAgentLock<T>(agentId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(agentId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this.queues.set(agentId, chained);
    await prev;
    try {
      return await task();
    } finally {
      release();
      if (this.queues.get(agentId) === chained) {
        this.queues.delete(agentId);
      }
    }
  }

  async readLedger(agentId: string): Promise<ConstraintLedgerRecord | null> {
    try {
      const raw = await readFile(this.resolveLedgerPath(agentId), "utf8");
      const parsed = JSON.parse(raw) as Partial<ConstraintLedgerRecord>;
      if (!parsed || typeof parsed !== "object" || parsed.version !== 1 || typeof parsed.agentId !== "string") {
        return null;
      }
      return {
        version: 1,
        agentId: parsed.agentId,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date(0).toISOString(),
        originalGoal: typeof parsed.originalGoal === "string" ? parsed.originalGoal : null,
        constraints: Array.isArray(parsed.constraints)
          ? parsed.constraints.filter((c): c is string => typeof c === "string")
          : [],
        planOrTodo: typeof parsed.planOrTodo === "string" ? parsed.planOrTodo : null,
        touchedFiles: Array.isArray(parsed.touchedFiles)
          ? parsed.touchedFiles.filter((f): f is string => typeof f === "string")
          : [],
      };
    } catch {
      return null;
    }
  }

  async writeLedger(record: ConstraintLedgerRecord): Promise<ConstraintLedgerRecord> {
    const bounded = enforceLedgerByteBudget(record);
    const serialized = JSON.stringify(bounded) + "\n";
    const jsonBytes = Buffer.byteLength(serialized, "utf8");
    const summaryBytes = Buffer.byteLength(renderConstraintLedgerSummary(bounded), "utf8");
    if (jsonBytes > CONSTRAINT_LEDGER_MAX_BYTES || summaryBytes > CONSTRAINT_LEDGER_MAX_BYTES) {
      throw new Error(
        `约束账本超出 ${CONSTRAINT_LEDGER_MAX_BYTES}B 硬上限 (json=${jsonBytes}B, summary=${summaryBytes}B)`,
      );
    }
    await ensurePrivateDir(this.baseDir);
    await ensurePrivateDir(this.ledgersDir);
    // 再次确认 ledgersDir 目录存在与权限，避免测试中只清理子目录后写入失败。
    await mkdir(this.ledgersDir, { recursive: true, mode: 0o700 }).catch(() => undefined);
    const targetPath = this.resolveLedgerPath(bounded.agentId);
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
    await writePrivateFile(tmpPath, serialized);
    await rename(tmpPath, targetPath);
    return bounded;
  }

  async deleteLedger(agentId: string): Promise<void> {
    const targetPath = this.resolveLedgerPath(agentId);
    try {
      await unlink(targetPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw error;
    }
  }

  async listLedgers(): Promise<ConstraintLedgerRecord[]> {
    try {
      const names = await readdir(this.ledgersDir);
      const records: ConstraintLedgerRecord[] = [];
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        try {
          const raw = await readFile(path.join(this.ledgersDir, name), "utf8");
          const parsed = JSON.parse(raw) as Partial<ConstraintLedgerRecord>;
          if (parsed && parsed.version === 1 && typeof parsed.agentId === "string") {
            records.push({
              version: 1,
              agentId: parsed.agentId,
              updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
              originalGoal: typeof parsed.originalGoal === "string" ? parsed.originalGoal : null,
              constraints: Array.isArray(parsed.constraints)
                ? parsed.constraints.filter((c): c is string => typeof c === "string")
                : [],
              planOrTodo: typeof parsed.planOrTodo === "string" ? parsed.planOrTodo : null,
              touchedFiles: Array.isArray(parsed.touchedFiles)
                ? parsed.touchedFiles.filter((f): f is string => typeof f === "string")
                : [],
            });
          }
        } catch {
          // 跳过损坏文件，保证检索 fail-open。
        }
      }
      records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return records;
    } catch {
      return [];
    }
  }
}

function formatTodoSummary(items: ReadonlyArray<{ text: string; completed: boolean; status?: string }>): string | null {
  if (!items.length) return null;
  const formatted = items
    .slice(0, 8)
    .map((item) => {
      const clean = redactSecrets(item.text).replace(/\s+/g, " ").trim();
      const mark = item.completed || item.status === "completed" ? "[x]" : "[ ]";
      return `${mark} ${clean}`;
    })
    .filter((line) => line.length > 4);
  return formatted.length > 0 ? formatted.join("; ") : null;
}

/**
 * 从已截断的时间线条目切片中实时提炼早期目标与纠偏约束（零磁盘写副作用）。
 * 业务背景：upToSeq 截断手动交接时严禁合入含未来约束的全量磁盘账本，须仅从 <= upToSeq 条目提取。
 */
export function extractLedgerContextFromEntries(
  entries: readonly TimelineEntryLike[],
): { originalGoal: string | null; constraints: string[] } | null {
  let originalGoal: string | null = null;
  let constraints: string[] = [];

  for (const entry of entries) {
    const item = entry?.item;
    if (!item || item.type !== "user_message" || typeof item.text !== "string" || !item.text.trim()) {
      continue;
    }
    const redactedText = redactSecrets(item.text.trim());
    if (!originalGoal) {
      originalGoal = truncateUtf8Bytes(
        redactedText.replace(/\s+/g, " ").trim(),
        ORIGINAL_GOAL_MAX_BYTES,
        "…",
      );
    }
    const extracted = extractConstraintsFromText(item.text);
    if (extracted.length > 0) {
      constraints = mergeOrderedUnique(constraints, extracted);
    }
  }

  if (!originalGoal && constraints.length === 0) {
    return null;
  }
  return { originalGoal, constraints };
}

/**
 * 从时间线切片提取并滚动合并至约束账本：
 * - 先脱敏再按 UTF-8 字节裁剪
 * - 任何异常均 fail-open 仅记 logger.warn，绝不阻断生命周期主链
 */
export async function updateConstraintLedgerFromTimeline(params: {
  store: ConstraintLedgerStore;
  agentId: string;
  timeline: TimelineReaderLike;
  archivedAt?: string | null;
  isArchived?: () => boolean;
  now?: Date;
  logger?: LoggerLike;
}): Promise<ConstraintLedgerRecord | null> {
  const { store, agentId, timeline, archivedAt, isArchived, now, logger } = params;
  try {
    return await store.withAgentLock(agentId, async () => {
      if (store.isArchived(agentId) || Boolean(archivedAt) || Boolean(isArchived?.())) {
        store.markArchived(agentId);
        return null;
      }
      const existing = await store.readLedger(agentId);
      const { entries, headEntries } = await fetchTimelineWindow(timeline);
      if (store.isArchived(agentId) || Boolean(isArchived?.())) {
        store.markArchived(agentId);
        return null;
      }
      const allEntries: TimelineEntryLike[] = [...headEntries, ...entries];

      let originalGoal = existing?.originalGoal ?? null;
      const incomingConstraints: string[] = [];
      let latestPlanOrTodo = existing?.planOrTodo ?? null;
      const incomingFiles: string[] = [];

      for (const entry of allEntries) {
        const item = entry.item;
        if (item.type === "user_message" && typeof item.text === "string" && item.text.trim()) {
          // 先完整脱敏，再抽取首条目标与约束句，杜绝秘钥跨截断边界泄露。
          const redactedUserText = redactSecrets(item.text.trim());
          if (!originalGoal) {
            originalGoal = truncateUtf8Bytes(
              redactedUserText.replace(/\s+/g, " ").trim(),
              ORIGINAL_GOAL_MAX_BYTES,
              "…",
            );
          }
          for (const constraint of extractConstraintsFromText(item.text)) {
            incomingConstraints.push(constraint);
          }
        } else if (item.type === "todo" && Array.isArray(item.items)) {
          const todoText = formatTodoSummary(item.items);
          if (todoText) latestPlanOrTodo = todoText;
        } else if (item.type === "tool_call") {
          const detail = item.detail;
          if ((detail.type === "read" || detail.type === "edit" || detail.type === "write") && detail.filePath) {
            const cleanPath = redactSecrets(detail.filePath).trim();
            if (cleanPath) incomingFiles.push(cleanPath);
          } else if (detail.type === "plan" && typeof detail.text === "string" && detail.text.trim()) {
            latestPlanOrTodo = truncateUtf8Bytes(
              redactSecrets(detail.text).replace(/\s+/g, " ").trim(),
              600,
              "…",
            );
          }
        }
      }

      const nextConstraints = mergeOrderedUnique(existing?.constraints ?? [], incomingConstraints);
      const nextFiles = mergeOrderedUnique(existing?.touchedFiles ?? [], incomingFiles, MAX_TOUCHED_FILES);

      if (!originalGoal && nextConstraints.length === 0 && !latestPlanOrTodo && nextFiles.length === 0) {
        return existing;
      }

      const nextRecord: ConstraintLedgerRecord = {
        version: 1,
        agentId,
        updatedAt: (now ?? new Date()).toISOString(),
        originalGoal,
        constraints: nextConstraints,
        planOrTodo: latestPlanOrTodo,
        touchedFiles: nextFiles,
      };

      return await store.writeLedger(nextRecord);
    });
  } catch (error) {
    (logger ?? console).warn(`[context-handoff] 更新会话 ${agentId} 约束账本失败（fail-open）:`, error);
    return null;
  }
}

/** 读取只读约束账本快照，异常时安全降级为 exists=false。 */
export async function getConstraintLedgerSnapshot(
  store: ConstraintLedgerStore,
  agentId: string,
  logger?: LoggerLike,
): Promise<ConstraintLedgerSnapshot> {
  try {
    if (store.isArchived(agentId)) {
      return { exists: false, agentId, summary: "", bytes: 0, updatedAt: null };
    }
    const record = await store.readLedger(agentId);
    if (!record) {
      return { exists: false, agentId, summary: "", bytes: 0, updatedAt: null };
    }
    const summary = renderConstraintLedgerSummary(record);
    if (!summary) {
      return { exists: false, agentId, summary: "", bytes: 0, updatedAt: null };
    }
    return {
      exists: true,
      agentId: record.agentId,
      summary,
      bytes: Buffer.byteLength(summary, "utf8"),
      updatedAt: record.updatedAt,
    };
  } catch (error) {
    (logger ?? console).warn(`[context-handoff] 读取会话 ${agentId} 约束账本失败:`, error);
    return { exists: false, agentId, summary: "", bytes: 0, updatedAt: null };
  }
}

/** `+` 号附件检索单次最大返回条目数（支持多会话区分选择）。 */
export const MAX_CONSTRAINT_ATTACHMENT_RESULTS = 10;

/** 检索可供 addAttachmentSource 挂载的约束账本附件（按会话精确查找或跨会话检索最多 10 条）。 */
export async function searchConstraintLedgerAttachments(
  store: ConstraintLedgerStore,
  input: { query: string; agentId?: string },
  logger?: LoggerLike,
): Promise<{ items: PluginAttachmentItem[] }> {
  try {
    if (input.agentId) {
      const snapshot = await getConstraintLedgerSnapshot(store, input.agentId, logger);
      if (!snapshot.exists) return { items: [] };
      return { items: [buildConstraintAttachmentItem(snapshot)] };
    }

    const q = input.query.trim().toLowerCase();
    const records = await store.listLedgers();
    const items: PluginAttachmentItem[] = [];
    for (const record of records) {
      if (store.isArchived(record.agentId)) continue;
      const summary = renderConstraintLedgerSummary(record);
      if (!summary) continue;
      if (q) {
        const hay = `${record.agentId}\n${summary}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const snapshot: ConstraintLedgerSnapshot = {
        exists: true,
        agentId: record.agentId,
        summary,
        bytes: Buffer.byteLength(summary, "utf8"),
        updatedAt: record.updatedAt,
      };
      items.push(
        buildConstraintAttachmentItem(snapshot, {
          goalPreview: record.originalGoal,
        }),
      );
      if (items.length >= MAX_CONSTRAINT_ATTACHMENT_RESULTS) {
        break;
      }
    }
    return { items };
  } catch (error) {
    (logger ?? console).warn("[context-handoff] 检索约束账本附件失败:", error);
    return { items: [] };
  }
}

/** 清理已归档会话的约束账本文件（锁内先标记墓碑再删文件，fail-open）。 */
export async function cleanupConstraintLedger(
  store: ConstraintLedgerStore,
  agentId: string,
  logger?: LoggerLike,
): Promise<void> {
  try {
    await store.withAgentLock(agentId, async () => {
      store.markArchived(agentId);
      await store.deleteLedger(agentId);
    });
  } catch (error) {
    (logger ?? console).warn(`[context-handoff] 清理会话 ${agentId} 约束账本失败（fail-open）:`, error);
  }
}
