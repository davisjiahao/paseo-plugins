import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  PluginHookAgent,
  PluginHookContext,
  PluginHookEvents,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import { reviewDailyTurn, type DailyEvidence } from "./daily-evidence";
import {
  DailyStore,
  readDailyConfig,
  readDailySummaryFromDisk,
  sanitizeDisplayText,
  toShortSessionId,
  type DailyConflictEntry,
  type DailyPathOptions,
  type DailyResumeLedgerEntry,
  type DailyResumeStatus,
  type DailySessionRecord,
  type DailySupersededTurnEntry,
  type DailyTurnDecisionEntry,
  type DailyTurnWindow,
  type PersistedDailyState,
} from "./daily-store";

export type { DailyEvidence };

/** 固定只读续办指令：严禁拼接聊天正文、路径或不可信文本，且不含触发首行 */
export const FIXED_READONLY_RESUME_PROMPT =
  "【余光自动续办】请仅继续完成本轮尚未结束的本地只读核查与整理工作，给出核对结果与缺证说明；严禁修改文件、执行写操作、提交推送部署删除、发送外部消息或触发高风险/审批动作，如遇需确认事项请直接停下说明。";

const DEFAULT_SETTLE_DELAYS_MS = [200, 500] as const;
const DEFAULT_SEND_TIMEOUT_MS = 10_000;
const MAX_TRACKED_TURNS = 200;
const MAX_RESOLVED_PERMS = 32;
const OLD_TURN_BACKFILL_PAGE_LIMIT = 50;
const OLD_TURN_BACKFILL_WIDE_TAIL_LIMIT = 100;
const MAX_OLD_TURN_BACKFILL_PAGES = 4;
const OLD_TURN_BACKFILLING_HINT =
  "旧回合改动证据正在补查中，暂无法排除并发文件冲突，保守暂停自动续办";
const OLD_TURN_INFLIGHT_HINT =
  "存在尚未结束的旧回合，暂无法排除并发文件冲突，保守暂停自动续办";
const OLD_TURN_UNVERIFIED_HINT =
  "旧回合改动证据补查缺失或不可验证，暂无法排除并发文件冲突，保守暂停自动续办";

type SnapshotLike = {
  readonly id?: string;
  readonly workspaceId?: string | null;
  readonly parentAgentId?: string | null;
  readonly cwd?: string;
  readonly status?: string;
  readonly activeTurn?: { readonly turnId?: string; readonly startedAt?: string | null } | null;
  readonly pendingPermissions?: readonly unknown[];
  readonly lastUserMessageAt?: string | null;
  readonly lastError?: string | null;
  readonly attentionReason?: string | null;
  readonly archivedAt?: string | null;
  readonly background?: boolean;
  readonly internal?: boolean;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly queuedMessages?: readonly unknown[];
  readonly pendingMessages?: readonly unknown[];
  readonly queuedCount?: number;
};

type TimelineCursorLike = {
  readonly epoch: string;
  readonly seq: number;
};

type RefetchResultLike = {
  readonly entries?: readonly unknown[];
  readonly agent?: SnapshotLike | null;
  readonly startCursor?: TimelineCursorLike | null;
  readonly hasOlder?: boolean;
  readonly hasNewer?: boolean;
  readonly gap?: boolean;
  readonly hasGap?: boolean;
  readonly error?: string | null;
};

type PaseoLike = {
  readonly agents?: {
    ref?: (agentId: string) => {
      readonly timeline?: {
        refetch?: (options?: {
          direction?: "tail" | "before" | "after";
          cursor?: TimelineCursorLike;
          limit?: number;
          wholeTurns?: boolean;
        }) => Promise<RefetchResultLike>;
      };
      refresh?: () => Promise<{ readonly agent?: SnapshotLike | null } | null>;
      send?: (
        text: string,
        options?: { readonly activeTurnBehavior?: "queue"; readonly messageId?: string },
      ) => Promise<unknown>;
    };
    list?: (options?: { readonly page?: { readonly limit?: number } }) => Promise<{
      readonly entries?: ReadonlyArray<{ readonly agent?: SnapshotLike }>;
    }>;
  };
};

export interface DailyRuntimeOptions extends DailyPathOptions {
  readonly settleDelaysMs?: readonly number[];
  readonly sendTimeoutMs?: number;
  readonly now?: () => number;
  readonly logger?: Pick<Console, "info" | "warn" | "error">;
}

export interface DailyRuntimeController {
  onTurnBefore(payload: PluginHookEvents["agent.turn.before"], context: PluginHookContext): void;
  onTurnAfter(payload: PluginHookEvents["agent.turn.after"], context: PluginHookContext): Promise<void>;
  onPermissionBefore(payload: PluginHookEvents["agent.permission.before"], context: PluginHookContext): void;
  onPermissionAfter(payload: PluginHookEvents["agent.permission.after"], context: PluginHookContext): void;
  onArchiveAfter(payload: PluginHookEvents["agent.archive.after"], context: PluginHookContext): void;
  onCloseAfter(payload: PluginHookEvents["agent.close.after"], context: PluginHookContext): void;
  dispose(): Promise<void>;
}

function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function isWithinDir(filePath: string, dirPath: string): boolean {
  const rel = path.relative(dirPath, filePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function normalizeEvidenceFiles(files: readonly string[], canonicalCwd: string): string[] {
  const out = new Set<string>();
  for (const item of files) {
    if (typeof item !== "string" || !item.trim() || !path.isAbsolute(item)) continue;
    const normalized = canonicalizePath(item);
    if (isWithinDir(normalized, canonicalCwd)) out.add(normalized);
  }
  return [...out].sort();
}

function isSameWorktree(
  a: Pick<DailySessionRecord, "workspaceId" | "canonicalCwd">,
  b: Pick<DailySessionRecord, "workspaceId" | "canonicalCwd">,
): boolean {
  if (a.workspaceId && b.workspaceId && a.workspaceId === b.workspaceId) return true;
  if (!a.canonicalCwd || !b.canonicalCwd) return false;
  return (
    a.canonicalCwd === b.canonicalCwd ||
    isWithinDir(a.canonicalCwd, b.canonicalCwd) ||
    isWithinDir(b.canonicalCwd, a.canonicalCwd)
  );
}

function hasSubagentMarker(
  parentAgentId: string | null | undefined,
  labels?: Readonly<Record<string, string>> | null,
  metadata?: Readonly<Record<string, unknown>> | null,
): boolean {
  const nonEmpty = (v: unknown) => typeof v === "string" && v.trim().length > 0;
  return (
    nonEmpty(parentAgentId) ||
    nonEmpty(labels?.["paseo.parent-agent-id"]) ||
    nonEmpty(labels?.parentAgentId) ||
    nonEmpty(metadata?.parentAgentId) ||
    nonEmpty(metadata?.["paseo.parent-agent-id"])
  );
}

function isEligibleHookAgent(agent: PluginHookAgent | null | undefined): agent is PluginHookAgent {
  return Boolean(
    agent &&
      typeof agent.id === "string" &&
      agent.id.trim() &&
      agent.background !== true &&
      typeof agent.cwd === "string" &&
      path.isAbsolute(agent.cwd) &&
      !hasSubagentMarker(agent.parentAgentId, undefined, agent.metadata),
  );
}

function isEligibleSnapshot(snapshot: SnapshotLike | null | undefined): boolean {
  return Boolean(
    snapshot &&
      snapshot.background !== true &&
      snapshot.internal !== true &&
      !hasSubagentMarker(snapshot.parentAgentId, snapshot.labels, snapshot.metadata),
  );
}

function hasQueuedInput(snapshot: SnapshotLike): boolean {
  return (
    (Array.isArray(snapshot.queuedMessages) && snapshot.queuedMessages.length > 0) ||
    (Array.isArray(snapshot.pendingMessages) && snapshot.pendingMessages.length > 0) ||
    (typeof snapshot.queuedCount === "number" && snapshot.queuedCount > 0)
  );
}

/** 仅返回受控错误分类，严禁输出异常原文、自定义名称、堆栈或路径 */
function classifyError(err: unknown): string {
  if (err && typeof err === "object") {
    const obj = err as { name?: unknown; code?: unknown; message?: unknown };
    const code = typeof obj.code === "string" ? obj.code.toUpperCase() : "";
    if (code === "EPERM" || code === "EACCES") return "permission_denied";
    if (code === "ENOENT") return "not_found";
    if (code === "ENOSPC" || code === "EROFS" || code === "EIO") return "io_error";
    const name = typeof obj.name === "string" ? obj.name : "";
    const msg = typeof obj.message === "string" ? obj.message : "";
    if (name === "SendTimeoutError" || /timeout/i.test(msg)) return "timeout";
    if (name === "AbortError" || /abort/i.test(msg)) return "aborted";
    if (/disconnect|closed|socket|network|econn/i.test(msg)) return "transport_error";
    if (err instanceof SyntaxError) return "parse_error";
    if (err instanceof TypeError) return "type_error";
    if (err instanceof RangeError) return "range_error";
  }
  return "runtime_error";
}

function isDeniedPermissionResolution(resolution: unknown): boolean {
  if (!resolution || typeof resolution !== "object") return true;
  const r = resolution as Record<string, unknown>;
  if (typeof r.behavior === "string") return r.behavior.toLowerCase() !== "allow";
  if (typeof r.decision === "string") {
    const d = r.decision.toLowerCase();
    return d !== "allow" && d !== "approve";
  }
  if (typeof r.allowed === "boolean") return !r.allowed;
  if (typeof r.approved === "boolean") return !r.approved;
  return true;
}

function isAuthoritativelySettled(snapshot: SnapshotLike): boolean {
  return Boolean(
    snapshot.archivedAt ||
      (snapshot.status === "idle" &&
        snapshot.activeTurn == null &&
        (!Array.isArray(snapshot.pendingPermissions) || snapshot.pendingPermissions.length === 0) &&
        !hasQueuedInput(snapshot)),
  );
}

function resetSessionAcceptanceFields(rec: DailySessionRecord): void {
  rec.work = false;
  rec.requested = false;
  rec.unfinished = false;
  rec.blocked = false;
  rec.fileCount = 0;
  rec.tests = "unknown";
  rec.review = [];
  rec.missingEvidence = [];
  rec.resumeStatus = "none";
  rec.resumeNote = "";
}

function extractTurnUserMessageTimestampMs(entries: readonly unknown[], turnId: string): number | null {
  let maxMs: number | null = null;
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    if (obj.turnId !== turnId) continue;
    const item = obj.item && typeof obj.item === "object" ? (obj.item as Record<string, unknown>) : null;
    if (item?.type !== "user_message") continue;
    const rawTs = typeof obj.timestamp === "string" ? obj.timestamp : typeof item.timestamp === "string" ? item.timestamp : null;
    if (!rawTs) continue;
    const parsed = Date.parse(rawTs);
    if (Number.isFinite(parsed) && (maxMs === null || parsed > maxMs)) maxMs = parsed;
  }
  return maxMs;
}

function extractTurnEarliestTimestampMs(entries: readonly unknown[], turnId: string): number | null {
  let minMs: number | null = null;
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    if (obj.turnId !== turnId) continue;
    const item = obj.item && typeof obj.item === "object" ? (obj.item as Record<string, unknown>) : null;
    const rawTs =
      typeof obj.timestamp === "string"
        ? obj.timestamp
        : typeof item?.timestamp === "string"
          ? item.timestamp
          : null;
    if (!rawTs) continue;
    const parsed = Date.parse(rawTs);
    if (Number.isFinite(parsed) && (minMs === null || parsed < minMs)) minMs = parsed;
  }
  return minMs;
}

/** 判定旧回合时间线中是否存在未落定或缺少目标路径的写操作记录 */
function hasAmbiguousOldTurnWrite(entries: readonly unknown[], turnId: string): boolean {
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    if (obj.turnId !== turnId) continue;
    const item = obj.item && typeof obj.item === "object" ? (obj.item as Record<string, unknown>) : null;
    if (!item || typeof item.type !== "string") return true;
    if (item.type !== "tool_call") continue;
    const detail = item.detail && typeof item.detail === "object" ? (item.detail as Record<string, unknown>) : null;
    if (!detail || typeof detail.type !== "string") return true;
    if (detail.type === "edit" || detail.type === "write") {
      if (typeof detail.filePath !== "string" || !detail.filePath.trim()) return true;
      if (item.status === "running") return true;
    }
  }
  return false;
}

function appendUniqueHint(list: string[], hint: string): void {
  if (!list.includes(hint)) list.push(hint);
}

function upsertPendingOldTurn(rec: DailySessionRecord, entry: DailySupersededTurnEntry): void {
  const list = Array.isArray(rec.pendingOldTurns) ? rec.pendingOldTurns : [];
  const idx = list.findIndex((p) => p.turnId === entry.turnId);
  if (idx >= 0) {
    const prev = list[idx]!;
    list[idx] = {
      turnId: entry.turnId,
      startedAtMs: Math.min(prev.startedAtMs, entry.startedAtMs),
      supersededAtMs: Math.min(prev.supersededAtMs, entry.supersededAtMs),
      afterReceived: prev.afterReceived || entry.afterReceived,
      endedAtMs: entry.endedAtMs ?? prev.endedAtMs,
      backfillStatus: entry.backfillStatus,
      updatedAt: entry.updatedAt,
    };
  } else {
    list.push(entry);
  }
  rec.pendingOldTurns = list;
}

function removePendingOldTurn(rec: DailySessionRecord, turnId: string): void {
  if (!Array.isArray(rec.pendingOldTurns) || rec.pendingOldTurns.length === 0) return;
  rec.pendingOldTurns = rec.pendingOldTurns.filter((p) => p.turnId !== turnId);
}

function hasActiveBlockingConflict(
  sessions: Record<string, DailySessionRecord>,
  agentId: string,
): boolean {
  return (sessions[agentId]?.conflicts ?? []).some((c) => {
    const peer = sessions[c.peerAgentId];
    return Boolean(peer && !peer.archived && !peer.closed);
  });
}

/** 严格核实本回合是否为本插件已排队发送的自动续办回显，绝不认外部来源且单账本仅绑定一轮 */
function matchAutoResumeEcho(
  entries: readonly unknown[],
  turnId: string,
  agentId: string,
  resumes: Readonly<Record<string, DailyResumeLedgerEntry>>,
): { ledger: DailyResumeLedgerEntry; sanitizedEntries: unknown[] } | null {
  let userEntryIndex = -1;
  let userEntryCount = 0;
  let userObj: Record<string, unknown> | null = null;
  let userItem: Record<string, unknown> | null = null;

  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i];
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    if (obj.turnId !== turnId) continue;
    const item = obj.item && typeof obj.item === "object" ? (obj.item as Record<string, unknown>) : null;
    if (item?.type === "user_message") {
      userEntryCount += 1;
      userEntryIndex = i;
      userObj = obj;
      userItem = item;
    }
  }
  if (userEntryCount !== 1 || !userObj || !userItem) return null;

  const text = typeof userItem.text === "string" ? userItem.text : "";
  if (text !== FIXED_READONLY_RESUME_PROMPT) return null;
  if (
    userObj.sourceAgentId ||
    userItem.sourceAgentId ||
    userObj.agentMessage !== undefined ||
    userItem.agentMessage !== undefined ||
    userObj.fromAgent === true ||
    userItem.fromAgent === true ||
    userObj.synthetic === true ||
    userItem.synthetic === true
  ) {
    return null;
  }

  const clientMessageId =
    typeof userItem.clientMessageId === "string" && userItem.clientMessageId.trim()
      ? userItem.clientMessageId.trim()
      : typeof userItem.messageId === "string" && userItem.messageId.trim()
        ? userItem.messageId.trim()
        : typeof userObj.clientMessageId === "string" && userObj.clientMessageId.trim()
          ? userObj.clientMessageId.trim()
          : typeof userObj.messageId === "string" && userObj.messageId.trim()
            ? userObj.messageId.trim()
            : "";
  if (!clientMessageId) return null;

  const ledger = Object.values(resumes).find(
    (r) =>
      r.agentId === agentId &&
      r.turnId !== turnId &&
      r.messageId === clientMessageId &&
      clientMessageId === buildResumeMessageId(agentId, r.turnId) &&
      (r.status === "sent" || r.status === "reserved" || r.status === "unknown") &&
      (!r.echoTurnId || r.echoTurnId === turnId),
  );
  if (!ledger) return null;

  const sanitizedEntries = entries.slice();
  const cleanEntry: Record<string, unknown> = { ...userObj };
  delete cleanEntry.clientMessageId;
  delete cleanEntry.messageId;
  const cleanItem: Record<string, unknown> = {
    ...userItem,
    type: "user_message",
    text: "本地只读核查当前项目状态与测试结果。",
  };
  delete cleanItem.clientMessageId;
  delete cleanItem.messageId;
  cleanEntry.item = cleanItem;
  sanitizedEntries[userEntryIndex] = cleanEntry;
  return { ledger, sanitizedEntries };
}

function inspectEntriesForTurn(
  entries: readonly unknown[],
  turnId: string,
): { hasMatchingEntry: boolean; hasAssistantOrError: boolean; hasNewerTurn: boolean } {
  let seenMatch = false;
  let hasAssistantOrError = false;
  let hasNewerTurn = false;
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    const item = obj.item && typeof obj.item === "object" ? (obj.item as Record<string, unknown>) : null;
    const entryTurnId =
      typeof obj.turnId === "string" && obj.turnId.trim()
        ? obj.turnId
        : typeof item?.turnId === "string" && item.turnId.trim()
          ? item.turnId
          : null;
    // 忽略宿主合成条目（如 failed 时的 turnId: null），绝不误判为新回合
    if (!entryTurnId) continue;
    if (entryTurnId === turnId) {
      seenMatch = true;
      if (item?.type === "assistant_message" || item?.type === "error") {
        hasAssistantOrError = true;
      }
    } else if (seenMatch) {
      hasNewerTurn = true;
    }
  }
  return { hasMatchingEntry: seenMatch, hasAssistantOrError, hasNewerTurn };
}

function buildResumeMessageId(agentId: string, turnId: string): string {
  const digest = crypto.createHash("sha256").update(`${agentId}\0${turnId}`).digest("hex").slice(0, 16);
  return `yuguang-daily-resume-${digest}`;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error("SEND_TIMEOUT");
      err.name = "SendTimeoutError";
      reject(err);
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** 响应宿主 hook signal 或插件 dispose 的有界延迟等待，退出即清理定时器 */
function waitAbortable(ms: number, signals: readonly (AbortSignal | undefined)[]): Promise<boolean> {
  if (signals.some((s) => s?.aborted)) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      for (const s of signals) s?.removeEventListener("abort", onAbort);
    };
    for (const s of signals) s?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      cleanup();
      resolve(true);
    }, ms);
  });
}

function createInitialRecord(agent: PluginHookAgent, canonicalCwd: string, nowIso: string): DailySessionRecord {
  return {
    agentId: agent.id,
    shortId: toShortSessionId(agent.id),
    workspaceId: agent.workspaceId ?? null,
    canonicalCwd,
    provider: agent.provider,
    stage: "running",
    activeTurnId: null,
    activeTurnStartedAtMs: null,
    lastTurnId: null,
    lastTurnOutcome: null,
    work: false,
    requested: false,
    unfinished: false,
    blocked: false,
    fileCount: 0,
    tests: "unknown",
    review: [],
    next: "正在跟进当前工作回合。",
    missingEvidence: [],
    pendingPermissionCount: 0,
    resumeStatus: "none",
    resumeNote: "",
    conflicts: [],
    recentFileTurns: [],
    archived: false,
    closed: false,
    updatedAt: nowIso,
  };
}

/** 基于并发区间重叠与同物理文件真实改动证据生成冲突建议，保留先结束一方，确认前不协调 */
function recomputeConflicts(
  sessions: Record<string, DailySessionRecord>,
  targetAgentId: string,
  nowIso: string,
): void {
  const target = sessions[targetAgentId];
  if (!target) return;

  const targetConflicts = new Map<string, DailyConflictEntry>();
  for (const peer of Object.values(sessions)) {
    if (peer.agentId === target.agentId || !isSameWorktree(target, peer)) continue;
    if (target.recentFileTurns.length === 0 || peer.recentFileTurns.length === 0) continue;

    let best: { overlap: number; ta: DailyTurnWindow; tb: DailyTurnWindow } | null = null;
    for (const ta of target.recentFileTurns) {
      if (ta.files.length === 0) continue;
      const setA = new Set(ta.files);
      for (const tb of peer.recentFileTurns) {
        if (tb.files.length === 0) continue;
        if (ta.startedAtMs > tb.endedAtMs || tb.startedAtMs > ta.endedAtMs) continue;
        let overlap = 0;
        for (const f of tb.files) if (setA.has(f)) overlap += 1;
        if (overlap === 0) continue;
        if (!best || tb.endedAtMs > best.tb.endedAtMs || ta.endedAtMs > best.ta.endedAtMs) {
          best = { overlap, ta, tb };
        }
      }
    }
    if (!best) continue;

    const targetFirst =
      best.ta.endedAtMs < best.tb.endedAtMs ||
      (best.ta.endedAtMs === best.tb.endedAtMs && target.agentId < peer.agentId);
    const keepShortId = targetFirst ? target.shortId : peer.shortId;
    const yieldShortId = targetFirst ? peer.shortId : target.shortId;
    const conflictKey = [...[target.agentId, peer.agentId].sort(), ...[best.ta.turnId, best.tb.turnId].sort()].join("::");

    const makeText = (otherShortId: string, selfFirst: boolean) =>
      selfFirst
        ? `同工作树与会话 ${otherShortId} 在并行区间改动了 ${best!.overlap} 个相同文件；本会话先结束，建议保留本会话改动，确认后再协调会话 ${otherShortId} 复核，确认前不自动协调。`
        : `同工作树与会话 ${otherShortId} 在并行区间改动了 ${best!.overlap} 个相同文件；会话 ${otherShortId} 先结束，建议优先保留会话 ${otherShortId} 改动并暂停重叠修改，确认前不自动协调。`;

    targetConflicts.set(peer.agentId, {
      conflictKey,
      peerAgentId: peer.agentId,
      peerShortId: peer.shortId,
      fileCount: best.overlap,
      keepShortId,
      yieldShortId,
      detectedAt: nowIso,
      suggestion: makeText(peer.shortId, targetFirst),
    });

    peer.conflicts = [
      ...peer.conflicts.filter((c) => c.peerAgentId !== target.agentId),
      {
        conflictKey,
        peerAgentId: target.agentId,
        peerShortId: target.shortId,
        fileCount: best.overlap,
        keepShortId,
        yieldShortId,
        detectedAt: nowIso,
        suggestion: makeText(target.shortId, !targetFirst),
      },
    ];
    peer.updatedAt = nowIso;
  }
  target.conflicts = [...targetConflicts.values()];
}

export function createDailyRuntime(options: DailyRuntimeOptions = {}): DailyRuntimeController {
  const logger = options.logger ?? console;
  const nowFn = options.now ?? (() => Date.now());
  const settleDelaysMs = options.settleDelaysMs ?? DEFAULT_SETTLE_DELAYS_MS;
  const sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  const pathOptions: DailyPathOptions = { paseoHome: options.paseoHome, dailyDir: options.dailyDir };
  const store = new DailyStore(pathOptions);

  const disposeController = new AbortController();
  const sessionGen = new Map<string, number>();
  const latestOpenedSeq = new Map<string, number>();
  const turnOrder = new Map<string, number>();
  const activeTurns = new Map<string, { turnId: string | null; startedAtMs: number; seq: number }>();
  const turnStartedAt = new Map<string, number>();
  const finalizedTurns = new Set<string>();
  const inflightTurns = new Set<string>();
  const pendingPermissions = new Map<string, Set<string>>();
  const resolvedPermissions = new Map<string, Set<string>>();
  const permissionTurns = new Map<string, string | null>();
  const deniedPermissionTurns = new Set<string>();
  const agentDeniedPermission = new Set<string>();
  const evaluatingAgentCounts = new Map<string, number>();
  const activeOldBackfills = new Map<string, number>();
  const inflight = new Set<Promise<void>>();

  const bumpCount = (map: Map<string, number>, key: string, delta: 1 | -1) => {
    const next = (map.get(key) ?? 0) + delta;
    if (next <= 0) map.delete(key);
    else map.set(key, next);
  };

  const isDisposed = () => disposeController.signal.aborted;
  const nextGen = (agentId: string) => {
    const g = (sessionGen.get(agentId) ?? 0) + 1;
    sessionGen.set(agentId, g);
    return g;
  };
  const currentGen = (agentId: string) => sessionGen.get(agentId) ?? 0;

  const rememberTurnOrder = (agentId: string, turnId: string | null, seq: number) => {
    if (!turnId) return;
    const key = `${agentId}::${turnId}`;
    turnOrder.set(key, seq);
    if (turnOrder.size > MAX_TRACKED_TURNS) {
      const oldest = turnOrder.keys().next().value;
      if (oldest) turnOrder.delete(oldest);
    }
  };

  const recordDecision = (
    draft: PersistedDailyState,
    agentId: string,
    turnId: string | null,
    decision: DailyTurnDecisionEntry["decision"],
    nowIso: string,
  ) => {
    if (!turnId) return;
    if (!draft.decisions) draft.decisions = {};
    const key = `${agentId}::${turnId}`;
    draft.decisions[key] = { key, agentId, turnId, decision, updatedAt: nowIso };
  };

  const rememberTurnStart = (agentId: string, turnId: string | null, ms: number) => {
    if (!turnId) return;
    const key = `${agentId}::${turnId}`;
    turnStartedAt.set(key, ms);
    if (turnStartedAt.size > MAX_TRACKED_TURNS) {
      const oldest = turnStartedAt.keys().next().value;
      if (oldest) turnStartedAt.delete(oldest);
    }
  };

  const markTurnFinalized = (agentId: string, turnId: string | null) => {
    if (!turnId) return;
    const key = `${agentId}::${turnId}`;
    finalizedTurns.add(key);
    if (finalizedTurns.size > MAX_TRACKED_TURNS) {
      const oldest = finalizedTurns.values().next().value;
      if (oldest) finalizedTurns.delete(oldest);
    }
  };

  const safeMutate = (mutator: (draft: ReturnType<DailyStore["getSnapshot"]>) => void): boolean => {
    if (isDisposed()) return false;
    const cfg = readDailyConfig(pathOptions);
    if (!cfg.enabled) return false;
    try {
      store.mutate(cfg, mutator, new Date(nowFn()).toISOString());
      return true;
    } catch (err) {
      logger.warn(`[paseo-assistant-lab/daily] 写入日常状态失败（类别：${classifyError(err)}）`);
      return false;
    }
  };

  const hasConcurrentUnsettledPeer = async (
    agentId: string,
    workspaceId: string | null,
    canonicalCwd: string,
    paseo: PaseoLike,
  ): Promise<{ unsettled: boolean; reason?: string }> => {
    const snap = store.getSnapshot();
    const selfRef = { workspaceId, canonicalCwd };
    const locallyUnsettledPeerIds: string[] = [];

    for (const peer of Object.values(snap.sessions)) {
      if (peer.agentId === agentId || peer.archived || peer.closed || !isSameWorktree(selfRef, peer)) {
        continue;
      }
      if (
        (evaluatingAgentCounts.get(peer.agentId) ?? 0) > 0 ||
        (Array.isArray(peer.pendingOldTurns) && peer.pendingOldTurns.some((p) => !p.afterReceived))
      ) {
        return { unsettled: true, reason: "同工作树存在未结束、补查中或旧回合在途会话" };
      }
      if (
        peer.stage === "running" ||
        peer.stage === "awaiting_permission" ||
        peer.pendingPermissionCount > 0
      ) {
        locallyUnsettledPeerIds.push(peer.agentId);
      }
    }

    const hostById = new Map<string, SnapshotLike>();
    if (typeof paseo.agents?.list === "function") {
      try {
        const listed = await paseo.agents.list({ page: { limit: 100 } });
        for (const entry of listed.entries ?? []) {
          const other = entry?.agent;
          if (!other?.id || other.id === agentId) continue;
          hostById.set(other.id, other);
          if (other.archivedAt || !isEligibleSnapshot(other)) continue;
          const otherCwd =
            typeof other.cwd === "string" && path.isAbsolute(other.cwd) ? canonicalizePath(other.cwd) : "";
          if (!isSameWorktree(selfRef, { workspaceId: other.workspaceId ?? null, canonicalCwd: otherCwd })) {
            continue;
          }
          if (
            other.status === "running" ||
            other.status === "initializing" ||
            other.activeTurn != null ||
            (Array.isArray(other.pendingPermissions) && other.pendingPermissions.length > 0) ||
            hasQueuedInput(other)
          ) {
            return { unsettled: true, reason: "宿主同工作树存在并发运行中会话" };
          }
        }
      } catch {
        return { unsettled: true, reason: "复核同工作树并发会话失败，按安全策略暂不续办" };
      }
    }

    // off 期间可能漏收旧 running 结束：仅当宿主权威实时状态明确证实其已空闲/归档才放行，未知条件不放宽
    for (const peerId of locallyUnsettledPeerIds) {
      let live = hostById.get(peerId) ?? null;
      if (!live) {
        const peerRef = paseo.agents?.ref?.(peerId);
        if (typeof peerRef?.refresh === "function") {
          try {
            live = (await peerRef.refresh())?.agent ?? null;
          } catch {
            live = null;
          }
        }
      }
      if (!live || !isAuthoritativelySettled(live)) {
        return { unsettled: true, reason: "同工作树存在未结束或待审会话" };
      }
    }

    return { unsettled: false };
  };

  type OldTurnFetchResult =
    | { readonly ok: true; readonly entries: readonly unknown[] }
    | { readonly ok: false; readonly reason: "aborted" | "no_refetch" | "error" | "gap" | "missing" };

  /** 有界向前回溯旧回合时间线，兼容单页尾拉与 startCursor/before 分页宿主 */
  const fetchOldTurnTimeline = async (
    ref: ReturnType<NonNullable<NonNullable<PaseoLike["agents"]>["ref"]>> | undefined,
    targetTurnId: string,
    hookSignal?: AbortSignal,
    seedEntries?: readonly unknown[],
  ): Promise<OldTurnFetchResult> => {
    if (isDisposed() || hookSignal?.aborted) return { ok: false, reason: "aborted" };
    if (seedEntries && inspectEntriesForTurn(seedEntries, targetTurnId).hasMatchingEntry) {
      const firstObj =
        seedEntries[0] && typeof seedEntries[0] === "object"
          ? (seedEntries[0] as Record<string, unknown>)
          : null;
      const firstTurnId = typeof firstObj?.turnId === "string" ? firstObj.turnId : null;
      const firstItem =
        firstObj?.item && typeof firstObj.item === "object"
          ? (firstObj.item as Record<string, unknown>)
          : null;
      if (firstTurnId !== targetTurnId || firstItem?.type === "user_message") {
        return { ok: true, entries: seedEntries };
      }
    }
    if (!ref?.timeline?.refetch) return { ok: false, reason: "no_refetch" };

    const seenCursors = new Set<string>();
    let cursor: TimelineCursorLike | undefined;
    let collected: unknown[] = [];

    for (let page = 0; page < MAX_OLD_TURN_BACKFILL_PAGES; page += 1) {
      if (isDisposed() || hookSignal?.aborted) return { ok: false, reason: "aborted" };
      let res: RefetchResultLike;
      try {
        res = await ref.timeline.refetch(
          cursor
            ? { direction: "before", cursor, limit: OLD_TURN_BACKFILL_PAGE_LIMIT, wholeTurns: true }
            : { direction: "tail", limit: OLD_TURN_BACKFILL_PAGE_LIMIT, wholeTurns: true },
        );
      } catch (err) {
        logger.warn(`[paseo-assistant-lab/daily] 补查旧回合时间线失败（类别：${classifyError(err)}）`);
        return { ok: false, reason: "error" };
      }
      if (isDisposed() || hookSignal?.aborted) return { ok: false, reason: "aborted" };
      if (res.error) return { ok: false, reason: "error" };
      if (res.gap === true || res.hasGap === true) return { ok: false, reason: "gap" };

      const pageEntries = Array.isArray(res.entries) ? res.entries : [];
      collected = page === 0 ? pageEntries.slice() : [...pageEntries, ...collected];

      if (inspectEntriesForTurn(collected, targetTurnId).hasMatchingEntry) {
        const firstObj =
          pageEntries[0] && typeof pageEntries[0] === "object"
            ? (pageEntries[0] as Record<string, unknown>)
            : null;
        const firstTurnId = typeof firstObj?.turnId === "string" ? firstObj.turnId : null;
        const firstItem =
          firstObj?.item && typeof firstObj.item === "object"
            ? (firstObj.item as Record<string, unknown>)
            : null;
        const nextCursor = res.startCursor ?? null;
        const nextCursorKey = nextCursor ? `${nextCursor.epoch}:${nextCursor.seq}` : "";
        if (
          firstTurnId === targetTurnId &&
          firstItem?.type !== "user_message" &&
          res.hasOlder === true &&
          nextCursor &&
          !seenCursors.has(nextCursorKey) &&
          page + 1 < MAX_OLD_TURN_BACKFILL_PAGES
        ) {
          seenCursors.add(nextCursorKey);
          cursor = nextCursor;
          continue;
        }
        return { ok: true, entries: collected };
      }

      const nextCursor = res.startCursor ?? null;
      const nextCursorKey = nextCursor ? `${nextCursor.epoch}:${nextCursor.seq}` : "";
      if (res.hasOlder !== true || !nextCursor || seenCursors.has(nextCursorKey)) {
        break;
      }
      seenCursors.add(nextCursorKey);
      cursor = nextCursor;
    }

    if (inspectEntriesForTurn(collected, targetTurnId).hasMatchingEntry) {
      return { ok: true, entries: collected };
    }

    // 兜底：部分宿主/替身在 wholeTurns=true 时仅返回最新 1 轮且不返回游标，扩大非 wholeTurns tail limit 再查一次
    if (isDisposed() || hookSignal?.aborted) return { ok: false, reason: "aborted" };
    let wideRes: RefetchResultLike;
    try {
      wideRes = await ref.timeline.refetch({
        direction: "tail",
        limit: OLD_TURN_BACKFILL_WIDE_TAIL_LIMIT,
      });
    } catch (err) {
      logger.warn(`[paseo-assistant-lab/daily] 补查旧回合时间线失败（类别：${classifyError(err)}）`);
      return { ok: false, reason: "error" };
    }
    if (isDisposed() || hookSignal?.aborted) return { ok: false, reason: "aborted" };
    if (wideRes.error) return { ok: false, reason: "error" };
    if (wideRes.gap === true || wideRes.hasGap === true) return { ok: false, reason: "gap" };
    const wideEntries = Array.isArray(wideRes.entries) ? wideRes.entries : [];
    if (inspectEntriesForTurn(wideEntries, targetTurnId).hasMatchingEntry) {
      return { ok: true, entries: wideEntries };
    }
    return { ok: false, reason: "missing" };
  };

  /** 仅提取旧回合实际成功的同仓编辑文件，绝不向会话记录透传旧测试或旧验收字段 */
  const inspectOldTurnFiles = (
    oldEntries: readonly unknown[],
    targetTurnId: string,
    canonicalCwd: string,
  ): { readonly ok: true; readonly files: string[] } | { readonly ok: false } => {
    if (hasAmbiguousOldTurnWrite(oldEntries, targetTurnId)) return { ok: false };
    try {
      const ev = reviewDailyTurn(oldEntries, targetTurnId, canonicalCwd);
      return { ok: true, files: normalizeEvidenceFiles(ev.files, canonicalCwd) };
    } catch (err) {
      logger.warn(`[paseo-assistant-lab/daily] 旧回合证据解析异常（类别：${classifyError(err)}）`);
      return { ok: false };
    }
  };

  const evaluateTurn = async (params: {
    readonly agent: PluginHookAgent;
    readonly canonicalCwd: string;
    readonly turnId: string | null;
    readonly turnSeq: number;
    readonly outcomeKind: "completed" | "failed" | "canceled";
    readonly turnEndedAtMs: number;
    readonly expectedGen: number;
    readonly supersededBeforeAfter: boolean;
    readonly paseo: PaseoLike;
    readonly hookSignal?: AbortSignal;
  }): Promise<void> => {
    const {
      agent,
      canonicalCwd,
      turnId,
      turnSeq,
      outcomeKind,
      turnEndedAtMs,
      expectedGen,
      supersededBeforeAfter,
      paseo,
      hookSignal,
    } = params;

    const abortedOrStale = () =>
      isDisposed() ||
      Boolean(hookSignal?.aborted) ||
      (!supersededBeforeAfter && currentGen(agent.id) !== expectedGen);

    if (abortedOrStale() || !readDailyConfig(pathOptions).enabled) return;

    const turnKey = turnId ? `${agent.id}::${turnId}` : null;
    bumpCount(evaluatingAgentCounts, agent.id, 1);
    if (supersededBeforeAfter) bumpCount(activeOldBackfills, agent.id, 1);
    try {
      const ref = paseo.agents?.ref?.(agent.id);

      // 新轮 turn.before 已早于旧轮 turn.after 到达（harness §3 S6）：独立补查文件证据与合并冲突，严禁覆盖新进度/验收或触发旧轮续办
      if (supersededBeforeAfter) {
        if (turnId) {
          const prevPending = (store.getSnapshot().sessions[agent.id]?.pendingOldTurns ?? []).find(
            (p) => p.turnId === turnId,
          );
          const fetchRes = await fetchOldTurnTimeline(ref, turnId, hookSignal);
          const parsed = fetchRes.ok
            ? inspectOldTurnFiles(fetchRes.entries, turnId, canonicalCwd)
            : { ok: false as const };
          const nowIso = new Date(nowFn()).toISOString();
          const recordedStart =
            prevPending?.startedAtMs ??
            turnStartedAt.get(`${agent.id}::${turnId}`) ??
            (fetchRes.ok ? extractTurnEarliestTimestampMs(fetchRes.entries, turnId) : null) ??
            turnEndedAtMs;

          if (fetchRes.ok && parsed.ok) {
            safeMutate((draft) => {
              const rec = draft.sessions[agent.id];
              if (!rec) return;
              removePendingOldTurn(rec, turnId);
              if (parsed.files.length > 0) {
                rec.recentFileTurns = [
                  ...rec.recentFileTurns.filter((t) => t.turnId !== turnId),
                  {
                    turnId,
                    startedAtMs: Math.min(recordedStart, turnEndedAtMs),
                    endedAtMs: turnEndedAtMs,
                    files: parsed.files,
                  },
                ];
                recomputeConflicts(draft.sessions, agent.id, nowIso);
              }
              recordDecision(draft, agent.id, turnId, "superseded", nowIso);
            });
            markTurnFinalized(agent.id, turnId);
          } else {
            const aborted = !fetchRes.ok && fetchRes.reason === "aborted";
            safeMutate((draft) => {
              const rec = draft.sessions[agent.id];
              if (!rec) return;
              upsertPendingOldTurn(rec, {
                turnId,
                startedAtMs: Math.min(recordedStart, turnEndedAtMs),
                supersededAtMs: prevPending?.supersededAtMs ?? turnEndedAtMs,
                afterReceived: true,
                endedAtMs: turnEndedAtMs,
                backfillStatus: "unverified",
                updatedAt: nowIso,
              });
              if (rec.stage !== "running" && rec.activeTurnId === null) {
                appendUniqueHint(rec.missingEvidence, OLD_TURN_UNVERIFIED_HINT);
              }
              if (!aborted) {
                recordDecision(draft, agent.id, turnId, "superseded", nowIso);
              }
            });
            if (!aborted) markTurnFinalized(agent.id, turnId);
          }
        }
        return;
      }

      if (!turnId || !ref?.timeline?.refetch) {
        safeMutate((draft) => {
          if (currentGen(agent.id) !== expectedGen) return;
          const nowIso = new Date(nowFn()).toISOString();
          const rec = draft.sessions[agent.id] ?? createInitialRecord(agent, canonicalCwd, nowIso);
          if (
            rec.archived ||
            rec.closed ||
            (rec.activeTurnId && rec.activeTurnId !== turnId) ||
            (rec.latestTurnSeq ?? 0) > turnSeq
          ) {
            return;
          }
          resetSessionAcceptanceFields(rec);
          rec.activeTurnId = null;
          rec.activeTurnStartedAtMs = null;
          rec.lastTurnId = turnId;
          rec.lastTurnOutcome = outcomeKind;
          rec.latestTurnSeq = Math.max(rec.latestTurnSeq ?? 0, turnSeq);
          rec.stage = outcomeKind === "failed" ? "failed" : outcomeKind === "canceled" ? "canceled" : "completed";
          rec.blocked = true;
          rec.tests = outcomeKind === "failed" ? "failed" : "unknown";
          rec.missingEvidence = ["缺少权威回合标识或时间线接口，无法核验本轮证据"];
          rec.next = "证据不足，请人工核查本轮结果。";
          rec.resumeStatus = outcomeKind !== "completed" ? "skipped_outcome" : "skipped_blocked";
          rec.resumeNote = "缺少权威时间线证据，未续办";
          rec.updatedAt = nowIso;
          draft.sessions[agent.id] = rec;
          recordDecision(draft, agent.id, turnId, rec.resumeStatus, nowIso);
        });
        markTurnFinalized(agent.id, turnId);
        return;
      }

      // 在 hook 生命周期内完成首次读取与有界延迟二次读取（避免 hook 提前返回触发 signal abort）
      let entries: readonly unknown[] = [];
      let liveSnapshot: SnapshotLike | null = null;
      let timelineError: string | null = null;
      let hasNewerFlag = false;
      let hasTimelineGap = false;
      let sawQueuedInput = false;
      let sawPendingPermission = false;
      let hasObservedLastUserMessageAt = false;
      let observedLastUserMessageAt: string | null = null;
      let sawLaterUserInput = false;

      const observeSnapshotSignals = (snap: SnapshotLike | null) => {
        if (!snap) return;
        if (hasQueuedInput(snap)) sawQueuedInput = true;
        if (Array.isArray(snap.pendingPermissions) && snap.pendingPermissions.length > 0) {
          sawPendingPermission = true;
        }
        if (snap.lastUserMessageAt !== undefined) {
          const val = typeof snap.lastUserMessageAt === "string" ? snap.lastUserMessageAt : null;
          if (!hasObservedLastUserMessageAt) {
            hasObservedLastUserMessageAt = true;
            observedLastUserMessageAt = val;
          } else if (val !== observedLastUserMessageAt) {
            sawLaterUserInput = true;
          }
        }
      };

      for (let attempt = 0; attempt <= settleDelaysMs.length; attempt += 1) {
        if (abortedOrStale() || !readDailyConfig(pathOptions).enabled) return;

        let res: RefetchResultLike;
        try {
          res = await ref.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
        } catch (err) {
          logger.warn(`[paseo-assistant-lab/daily] 读取时间线失败（类别：${classifyError(err)}）`);
          if (abortedOrStale()) return;
          safeMutate((draft) => {
            if (currentGen(agent.id) !== expectedGen) return;
            const nowIso = new Date(nowFn()).toISOString();
            const rec = draft.sessions[agent.id] ?? createInitialRecord(agent, canonicalCwd, nowIso);
            if (
              rec.archived ||
              rec.closed ||
              (rec.activeTurnId && rec.activeTurnId !== turnId) ||
              (rec.latestTurnSeq ?? 0) > turnSeq
            ) {
              return;
            }
            resetSessionAcceptanceFields(rec);
            rec.activeTurnId = null;
            rec.activeTurnStartedAtMs = null;
            rec.lastTurnId = turnId;
            rec.lastTurnOutcome = outcomeKind;
            rec.latestTurnSeq = Math.max(rec.latestTurnSeq ?? 0, turnSeq);
            rec.stage = outcomeKind === "failed" ? "failed" : outcomeKind === "canceled" ? "canceled" : "completed";
            rec.blocked = true;
            rec.tests = outcomeKind === "failed" ? "failed" : "unknown";
            rec.missingEvidence = ["读取权威时间线失败，无法核验本轮证据"];
            rec.next = "时间线暂不可读，请人工核查本轮结果。";
            rec.resumeStatus = outcomeKind !== "completed" ? "skipped_outcome" : "skipped_blocked";
            rec.resumeNote = "时间线读取失败，未续办";
            rec.updatedAt = nowIso;
            draft.sessions[agent.id] = rec;
            recordDecision(draft, agent.id, turnId, rec.resumeStatus, nowIso);
          });
          markTurnFinalized(agent.id, turnId);
          return;
        }

        if (abortedOrStale()) return;

        entries = Array.isArray(res.entries) ? res.entries : [];
        timelineError = res.error ?? null;
        hasNewerFlag = res.hasNewer === true;
        hasTimelineGap = res.gap === true || res.hasGap === true;
        liveSnapshot = res.agent ?? null;
        if (!liveSnapshot && typeof ref.refresh === "function") {
          try {
            liveSnapshot = (await ref.refresh())?.agent ?? null;
          } catch {
            liveSnapshot = null;
          }
        }
        if (abortedOrStale()) return;

        observeSnapshotSignals(liveSnapshot);

        const inspected = inspectEntriesForTurn(entries, turnId);
        const newerTurnActive = Boolean(liveSnapshot?.activeTurn?.turnId) && liveSnapshot?.activeTurn?.turnId !== turnId;
        const superseded = newerTurnActive || inspected.hasNewerTurn || hasNewerFlag;
        const settling =
          !superseded &&
          !timelineError &&
          (!inspected.hasMatchingEntry ||
            (outcomeKind === "completed" && (liveSnapshot?.status === "running" || !inspected.hasAssistantOrError)));

        if (!settling || attempt >= settleDelaysMs.length) break;

        const waited = await waitAbortable(settleDelaysMs[attempt]!, [disposeController.signal, hookSignal]);
        if (!waited || abortedOrStale()) return;
      }

      if (abortedOrStale()) return;

      const inspected = inspectEntriesForTurn(entries, turnId);
      const newerTurnActive = Boolean(liveSnapshot?.activeTurn?.turnId) && liveSnapshot?.activeTurn?.turnId !== turnId;
      const supersededByNewerTurn = newerTurnActive || inspected.hasNewerTurn || hasNewerFlag;
      const hadPermissionDenied =
        (turnKey ? deniedPermissionTurns.has(turnKey) : false) || agentDeniedPermission.has(agent.id);
      agentDeniedPermission.delete(agent.id);

      const autoResumeEcho =
        !timelineError && inspected.hasMatchingEntry
          ? matchAutoResumeEcho(entries, turnId, agent.id, store.getSnapshot().resumes)
          : null;

      let evidence: DailyEvidence | null = null;
      const missingEvidence: string[] = [];
      if (timelineError) {
        missingEvidence.push("权威时间线返回异常，无法确认本轮证据");
      } else if (!inspected.hasMatchingEntry) {
        missingEvidence.push("权威时间线中未检索到本回合记录");
      } else {
        try {
          evidence = reviewDailyTurn(
            autoResumeEcho ? autoResumeEcho.sanitizedEntries : entries,
            turnId,
            canonicalCwd,
          );
        } catch (err) {
          logger.warn(`[paseo-assistant-lab/daily] 证据解析异常（类别：${classifyError(err)}）`);
          missingEvidence.push("证据解析执行异常");
        }
      }

      if (hasTimelineGap) {
        missingEvidence.push("时间线尾页存在缺口，无法确认本轮完整证据");
      }
      if (hadPermissionDenied) {
        missingEvidence.push("本回合存在被拒绝或未获批准的权限请求，保守阻断自动续办");
      }

      const normalizedFiles = evidence ? normalizeEvidenceFiles(evidence.files, canonicalCwd) : [];
      const testsStatus: "passed" | "failed" | "unknown" =
        outcomeKind === "failed" ? "failed" : evidence?.tests ?? "unknown";
      if (testsStatus === "unknown") missingEvidence.push("未观测到测试通过证据，不可视为已通过");
      if (liveSnapshot?.status === "running") {
        missingEvidence.push("回合结束事件早于空闲态，等待后仍未进入空闲态");
      }

      let hasBlockingConflict = false;
      let oldTurnPauseNote = "";
      let skippedOverwrite = false;

      // 新轮落盘前对尚未结清的旧回合执行一次有界补查（不等待正在进行中的旧轮回溯以防死锁）
      const discoveredOldFileTurns: DailyTurnWindow[] = [];
      const verifiedOldTurnIds = new Set<string>();
      const pendingOldSnapshot = (store.getSnapshot().sessions[agent.id]?.pendingOldTurns ?? []).filter(
        (p) => p.turnId !== turnId,
      );
      const reusableSeedEntries = !timelineError && !hasTimelineGap ? entries : undefined;
      for (const oldTurn of pendingOldSnapshot) {
        if (abortedOrStale()) return;
        if (inflightTurns.has(`${agent.id}::${oldTurn.turnId}`)) continue;
        const probe = await fetchOldTurnTimeline(ref, oldTurn.turnId, hookSignal, reusableSeedEntries);
        if (abortedOrStale()) return;
        if (!probe.ok) continue;
        const parsed = inspectOldTurnFiles(probe.entries, oldTurn.turnId, canonicalCwd);
        if (!parsed.ok) continue;
        if (parsed.files.length > 0) {
          const oldEnded = oldTurn.endedAtMs ?? nowFn();
          discoveredOldFileTurns.push({
            turnId: oldTurn.turnId,
            startedAtMs: Math.min(oldTurn.startedAtMs, oldEnded),
            endedAtMs: oldEnded,
            files: parsed.files,
          });
        }
        if (oldTurn.afterReceived) {
          verifiedOldTurnIds.add(oldTurn.turnId);
        }
      }
      if (abortedOrStale()) return;

      const nowIso = new Date(nowFn()).toISOString();
      const recordedStartMs = turnStartedAt.get(`${agent.id}::${turnId}`);
      const snapshotStartMs =
        typeof liveSnapshot?.activeTurn?.startedAt === "string" && Number.isFinite(Date.parse(liveSnapshot.activeTurn.startedAt))
          ? Date.parse(liveSnapshot.activeTurn.startedAt)
          : null;

      const mutated = safeMutate((draft) => {
        if (currentGen(agent.id) !== expectedGen) {
          skippedOverwrite = true;
          return;
        }
        const existing = draft.sessions[agent.id];
        // 防旧回合回放或晚到回调覆盖更新后的状态（新轮、已续办、已归档、已关闭、已有持久决策）
        if (
          (turnKey && (draft.decisions?.[turnKey] || draft.resumes[turnKey])) ||
          (existing &&
            (existing.archived ||
              existing.closed ||
              (existing.activeTurnId !== null && existing.activeTurnId !== turnId) ||
              (existing.latestTurnSeq ?? 0) > turnSeq ||
              (existing.lastTurnId === turnId &&
                (existing.stage === "resumed" ||
                  existing.resumeStatus === "sent" ||
                  existing.resumeStatus === "unknown" ||
                  existing.resumeStatus === "reserved"))))
        ) {
          skippedOverwrite = true;
          return;
        }

        const rec = existing ?? createInitialRecord(agent, canonicalCwd, nowIso);
        const startedAtMs =
          recordedStartMs ??
          (rec.activeTurnId === turnId && rec.activeTurnStartedAtMs !== null
            ? rec.activeTurnStartedAtMs
            : (snapshotStartMs ?? turnEndedAtMs));

        resetSessionAcceptanceFields(rec);
        rec.activeTurnId = null;
        rec.activeTurnStartedAtMs = null;
        rec.lastTurnId = turnId;
        rec.lastTurnOutcome = outcomeKind;
        rec.latestTurnSeq = Math.max(rec.latestTurnSeq ?? 0, turnSeq);
        rec.stage = outcomeKind === "failed" ? "failed" : outcomeKind === "canceled" ? "canceled" : "completed";
        rec.work = evidence?.work ?? false;
        rec.requested = autoResumeEcho ? false : (evidence?.requested ?? false);
        rec.unfinished = evidence?.unfinished ?? false;
        rec.blocked =
          !evidence ||
          evidence.blocked ||
          outcomeKind !== "completed" ||
          hasTimelineGap ||
          hadPermissionDenied;
        rec.fileCount = normalizedFiles.length;
        rec.tests = testsStatus;
        rec.review = evidence ? evidence.review.map((r) => sanitizeDisplayText(r, "存在待人工核对项")) : [];
        rec.next = evidence
          ? sanitizeDisplayText(evidence.next, "请人工核查当前会话进度与改动。")
          : "证据不足，请人工核查本轮结果。";
        rec.missingEvidence = missingEvidence;
        rec.updatedAt = nowIso;

        if (autoResumeEcho) {
          rec.resumeStatus = "sent";
          rec.resumeNote = "续办回合已按非打断队列执行并完成验收，不再递归续办";
          const ledgerEntry = draft.resumes[autoResumeEcho.ledger.resumeKey];
          if (ledgerEntry) {
            ledgerEntry.status = "sent";
            ledgerEntry.echoTurnId = turnId;
            ledgerEntry.updatedAt = nowIso;
          }
          recordDecision(draft, agent.id, turnId, "auto_resumed_echo", nowIso);
        }

        for (const oldFileTurn of discoveredOldFileTurns) {
          rec.recentFileTurns = [
            ...rec.recentFileTurns.filter((t) => t.turnId !== oldFileTurn.turnId),
            oldFileTurn,
          ];
        }
        for (const verifiedId of verifiedOldTurnIds) {
          removePendingOldTurn(rec, verifiedId);
          recordDecision(draft, agent.id, verifiedId, "superseded", nowIso);
        }
        removePendingOldTurn(rec, turnId);

        if (normalizedFiles.length > 0) {
          rec.recentFileTurns = [
            ...rec.recentFileTurns.filter((t) => t.turnId !== turnId),
            { turnId, startedAtMs: Math.min(startedAtMs, turnEndedAtMs), endedAtMs: turnEndedAtMs, files: normalizedFiles },
          ];
        }
        draft.sessions[agent.id] = rec;
        recomputeConflicts(draft.sessions, agent.id, nowIso);
        // 保留历史冲突提醒，但仅由未归档且未关闭的同伴冲突阻断当轮续办
        hasBlockingConflict = hasActiveBlockingConflict(draft.sessions, agent.id);
        const remainingPending = (draft.sessions[agent.id]?.pendingOldTurns ?? []).filter(
          (p) => p.turnId !== turnId,
        );
        if ((activeOldBackfills.get(agent.id) ?? 0) > 0) {
          oldTurnPauseNote = OLD_TURN_BACKFILLING_HINT;
          appendUniqueHint(rec.missingEvidence, OLD_TURN_BACKFILLING_HINT);
        } else if (remainingPending.some((p) => !p.afterReceived)) {
          oldTurnPauseNote = OLD_TURN_INFLIGHT_HINT;
          appendUniqueHint(rec.missingEvidence, OLD_TURN_INFLIGHT_HINT);
        } else if (remainingPending.length > 0) {
          oldTurnPauseNote = OLD_TURN_UNVERIFIED_HINT;
          appendUniqueHint(rec.missingEvidence, OLD_TURN_UNVERIFIED_HINT);
        }
      });

      markTurnFinalized(agent.id, turnId);
      if (!mutated || skippedOverwrite || autoResumeEcho) return;

      const setSkip = (status: DailyResumeStatus, note: string) => {
        safeMutate((draft) => {
          const nowStr = new Date(nowFn()).toISOString();
          recordDecision(draft, agent.id, turnId, status, nowStr);
          if (currentGen(agent.id) !== expectedGen) return;
          const rec = draft.sessions[agent.id];
          if (!rec || rec.archived || rec.closed || rec.activeTurnId !== null || rec.lastTurnId !== turnId) return;
          rec.resumeStatus = status;
          rec.resumeNote = note;
          rec.updatedAt = nowStr;
        });
      };

      // 严格自动续办一次门禁：每次发送前重读 pause/off 开关与实时宿主快照
      const cfgBeforeGate = readDailyConfig(pathOptions);
      if (!cfgBeforeGate.enabled) return;
      if (!cfgBeforeGate.resume) return setSkip("skipped_disabled", "仅开启观测验收，未开启自动续办");
      if (store.isCorrupted()) return setSkip("skipped_blocked", "持久化状态异常，安全停止续办");
      if (outcomeKind !== "completed") return setSkip("skipped_outcome", "失败或已取消回合禁止自动续办");
      if (!evidence) return setSkip("skipped_blocked", "本轮证据缺失，禁止自动续办");
      if (hasTimelineGap) return setSkip("skipped_blocked", "时间线尾页存在缺口，保守跳过续办");
      if (hadPermissionDenied) return setSkip("skipped_blocked", "本回合存在权限拒绝记录，禁止自动续办");
      if (!evidence.requested) return setSkip("skipped_no_request", "未检测到首行精确授权标记");
      if (evidence.blocked || evidence.tests === "failed") {
        return setSkip("skipped_blocked", "存在阻塞项、待裁决、风险或失败");
      }
      if (!evidence.work || !evidence.unfinished) {
        return setSkip("skipped_not_unfinished", "无明确未完成本地只读任务证据");
      }
      if (hasBlockingConflict) return setSkip("skipped_conflict", "存在同工作树并行同文件冲突，确认前不续办");
      if (oldTurnPauseNote) return setSkip("skipped_blocked", oldTurnPauseNote);
      if (supersededByNewerTurn || activeTurns.has(agent.id)) {
        return setSkip("skipped_state_changed", "已出现更新回合或新输入");
      }
      if (sawQueuedInput) {
        return setSkip("skipped_state_changed", "本轮观测到排队输入，保守跳过续办");
      }
      if (sawPendingPermission || (pendingPermissions.get(agent.id)?.size ?? 0) > 0) {
        return setSkip("skipped_state_changed", "存在待处理权限请求");
      }
      if (sawLaterUserInput) {
        return setSkip("skipped_state_changed", "检测到新的用户输入时间");
      }

      const expectedWorkspaceId = agent.workspaceId?.trim() || null;
      if (!expectedWorkspaceId) return setSkip("skipped_blocked", "缺少明确工作区归属，安全跳过");

      const peerCheck = await hasConcurrentUnsettledPeer(agent.id, expectedWorkspaceId, canonicalCwd, paseo);
      if (abortedOrStale()) return;
      if (peerCheck.unsettled) {
        return setSkip("skipped_concurrent_unsettled", peerCheck.reason ?? "同工作树存在并发未决会话");
      }

      // 发送前核实宿主实时快照
      let preSendSnap: SnapshotLike | null = liveSnapshot;
      if (typeof ref.refresh === "function") {
        try {
          preSendSnap = (await ref.refresh())?.agent ?? null;
        } catch {
          return setSkip("skipped_state_changed", "发送前核实会话实时状态失败");
        }
      }
      if (abortedOrStale()) return;
      observeSnapshotSignals(preSendSnap);

      if (!preSendSnap || !isEligibleSnapshot(preSendSnap)) {
        return setSkip("skipped_state_changed", "实时快照无效或非顶层工作会话");
      }
      if (preSendSnap.id && preSendSnap.id !== agent.id) {
        return setSkip("skipped_state_changed", "会话标识不一致");
      }
      if (preSendSnap.archivedAt || preSendSnap.workspaceId !== expectedWorkspaceId) {
        return setSkip("skipped_state_changed", "会话已归档或工作区已变更");
      }
      if (
        typeof preSendSnap.cwd === "string" &&
        path.isAbsolute(preSendSnap.cwd) &&
        canonicalizePath(preSendSnap.cwd) !== canonicalCwd
      ) {
        return setSkip("skipped_state_changed", "会话工作目录已变更");
      }
      if (
        preSendSnap.status !== "idle" ||
        preSendSnap.activeTurn != null ||
        (Array.isArray(preSendSnap.pendingPermissions) && preSendSnap.pendingPermissions.length > 0) ||
        hasQueuedInput(preSendSnap) ||
        sawQueuedInput ||
        sawPendingPermission ||
        activeTurns.has(agent.id)
      ) {
        return setSkip("skipped_state_changed", "会话非空闲或存在活跃/排队/待权限状态");
      }
      if (
        preSendSnap.lastError ||
        preSendSnap.attentionReason === "error" ||
        preSendSnap.attentionReason === "permission"
      ) {
        return setSkip("skipped_blocked", "会话存在错误或待权限提示");
      }
      const turnUserMsgMs = extractTurnUserMessageTimestampMs(entries, turnId);
      const preSendUserMsgMs =
        typeof preSendSnap.lastUserMessageAt === "string" ? Date.parse(preSendSnap.lastUserMessageAt) : NaN;
      if (
        sawLaterUserInput ||
        (turnUserMsgMs !== null && Number.isFinite(preSendUserMsgMs) && preSendUserMsgMs > turnUserMsgMs + 1000)
      ) {
        return setSkip("skipped_state_changed", "检测到新的用户输入时间");
      }
      if (typeof ref.send !== "function") return setSkip("skipped_blocked", "宿主句柄未提供发送能力");

      // 发送前最后一次重读 pause/off 开关（防止在等待期间被关闭或切为 observe）
      const finalCfg = readDailyConfig(pathOptions);
      if (!finalCfg.enabled) return;
      if (!finalCfg.resume) return setSkip("skipped_disabled", "续办开关在发送前已关闭");

      // 写前持久预占，跨重载防重发、防并发双发，并在预占瞬间再次核查并发冲突与在途/补查中/缺证旧回合
      const resumeKey = `${agent.id}::${turnId}`;
      const messageId = buildResumeMessageId(agent.id, turnId);
      let reserved = false;
      let dupReason = "";
      let conflictBlocked = false;
      let oldTurnBlockedNote = "";

      const reserveOk = safeMutate((draft) => {
        if (currentGen(agent.id) !== expectedGen) {
          dupReason = "发送前会话代次已变化，取消预占";
          return;
        }
        if (hasActiveBlockingConflict(draft.sessions, agent.id)) {
          conflictBlocked = true;
          return;
        }
        const livePending = (draft.sessions[agent.id]?.pendingOldTurns ?? []).filter(
          (p) => p.turnId !== turnId,
        );
        if ((activeOldBackfills.get(agent.id) ?? 0) > 0) {
          oldTurnBlockedNote = OLD_TURN_BACKFILLING_HINT;
          return;
        }
        if (livePending.some((p) => !p.afterReceived)) {
          oldTurnBlockedNote = OLD_TURN_INFLIGHT_HINT;
          return;
        }
        if (livePending.length > 0) {
          oldTurnBlockedNote = OLD_TURN_UNVERIFIED_HINT;
          return;
        }
        if (draft.resumes[resumeKey] || draft.decisions?.[resumeKey]) {
          dupReason = "本回合已存在续办或跳过决策记录，禁止重放";
          return;
        }
        const unresolved = Object.values(draft.resumes).some(
          (r) => r.agentId === agent.id && (r.status === "reserved" || r.status === "unknown"),
        );
        if (unresolved) {
          dupReason = "本会话存在未决或未知回执续办，禁止补发";
          return;
        }
        const nowStr = new Date(nowFn()).toISOString();
        draft.resumes[resumeKey] = {
          resumeKey,
          agentId: agent.id,
          turnId,
          messageId,
          status: "reserved",
          echoTurnId: null,
          createdAt: nowStr,
          updatedAt: nowStr,
        };
        const rec = draft.sessions[agent.id];
        if (rec && !rec.archived && !rec.closed && rec.activeTurnId === null && rec.lastTurnId === turnId) {
          rec.resumeStatus = "reserved";
          rec.resumeNote = "已持久化预占，准备排队发送固定只读续办指令";
          rec.updatedAt = nowStr;
        }
        reserved = true;
      });

      if (!reserveOk) return;
      if (conflictBlocked) {
        return setSkip("skipped_conflict", "存在同工作树并行同文件冲突，确认前不续办");
      }
      if (oldTurnBlockedNote) {
        return setSkip("skipped_blocked", oldTurnBlockedNote);
      }
      if (!reserved) return setSkip("skipped_already_resumed", dupReason || "已存在续办记录，跳过重复发送");

      try {
        await withTimeout(
          ref.send(FIXED_READONLY_RESUME_PROMPT, { activeTurnBehavior: "queue", messageId }),
          sendTimeoutMs,
        );
        safeMutate((draft) => {
          const nowStr = new Date(nowFn()).toISOString();
          if (draft.resumes[resumeKey]) {
            draft.resumes[resumeKey]!.status = "sent";
            draft.resumes[resumeKey]!.updatedAt = nowStr;
          }
          // 逾期回执只更新原回合台账；写会话前严格核对代次、回合与阶段
          if (currentGen(agent.id) !== expectedGen) return;
          const rec = draft.sessions[agent.id];
          if (
            rec &&
            !rec.archived &&
            !rec.closed &&
            rec.activeTurnId === null &&
            rec.lastTurnId === turnId &&
            rec.stage === "completed"
          ) {
            rec.stage = "resumed";
            rec.resumeStatus = "sent";
            rec.resumeNote = "已按非打断队列发送固定只读续办指令一次";
            rec.updatedAt = nowStr;
          }
        });
      } catch (err) {
        const isUnknown =
          err instanceof Error &&
          (err.name === "SendTimeoutError" || /timeout|abort|disconnect|closed|socket|network/i.test(err.message));
        logger.warn(`[paseo-assistant-lab/daily] 自动续办发送未确认成功（类别：${classifyError(err)}）`);
        safeMutate((draft) => {
          const nowStr = new Date(nowFn()).toISOString();
          if (draft.resumes[resumeKey] && draft.resumes[resumeKey]!.status !== "sent") {
            draft.resumes[resumeKey]!.status = isUnknown ? "unknown" : "failed";
            draft.resumes[resumeKey]!.updatedAt = nowStr;
          }
          if (currentGen(agent.id) !== expectedGen) return;
          const rec = draft.sessions[agent.id];
          if (
            rec &&
            !rec.archived &&
            !rec.closed &&
            rec.activeTurnId === null &&
            rec.lastTurnId === turnId
          ) {
            rec.resumeStatus = isUnknown ? "unknown" : "failed";
            rec.resumeNote = isUnknown
              ? "回执未知，已持久锁止且绝不自动补发"
              : "发送失败，已记录且绝不自动重试";
            rec.updatedAt = nowStr;
          }
        });
      }
    } finally {
      if (supersededBeforeAfter) bumpCount(activeOldBackfills, agent.id, -1);
      bumpCount(evaluatingAgentCounts, agent.id, -1);
    }
  };

  const markTerminalSession = (agent: PluginHookAgent, kind: "archived" | "closed") => {
    nextGen(agent.id);
    activeTurns.delete(agent.id);
    pendingPermissions.delete(agent.id);
    agentDeniedPermission.delete(agent.id);
    const nowIso = new Date(nowFn()).toISOString();
    safeMutate((draft) => {
      const rec = draft.sessions[agent.id];
      if (!rec) return;
      if (kind === "archived") {
        rec.archived = true;
        rec.stage = "archived";
      } else {
        rec.closed = true;
        // 宿主归档后会紧接 close 事件，已归档会话保持 archived 阶段
        if (!rec.archived) rec.stage = "closed";
      }
      rec.activeTurnId = null;
      rec.activeTurnStartedAtMs = null;
      rec.pendingPermissionCount = 0;
      rec.updatedAt = nowIso;
    });
  };

  return {
    onTurnBefore(payload, _context) {
      if (isDisposed() || !readDailyConfig(pathOptions).enabled || !isEligibleHookAgent(payload?.agent)) {
        return;
      }
      const agent = payload.agent;
      const newTurnId = payload.turnId ?? null;
      const canonicalCwd = canonicalizePath(agent.cwd);
      const startedMs = nowFn();
      const prevActive = activeTurns.get(agent.id);
      const snap = store.getSnapshot();
      const persistedSeq = snap.sessions[agent.id]?.latestTurnSeq ?? 0;
      const openSeq =
        newTurnId && prevActive?.turnId === newTurnId
          ? prevActive.seq
          : Math.max(latestOpenedSeq.get(agent.id) ?? 0, persistedSeq) + 1;

      latestOpenedSeq.set(agent.id, openSeq);
      rememberTurnOrder(agent.id, newTurnId, openSeq);
      nextGen(agent.id);
      agentDeniedPermission.delete(agent.id);
      activeTurns.set(agent.id, { turnId: newTurnId, startedAtMs: startedMs, seq: openSeq });
      rememberTurnStart(agent.id, newTurnId, startedMs);

      const nowIso = new Date(startedMs).toISOString();
      safeMutate((draft) => {
        const rec = draft.sessions[agent.id] ?? createInitialRecord(agent, canonicalCwd, nowIso);
        if (rec.activeTurnId && rec.activeTurnId !== newTurnId) {
          const oldTurnId = rec.activeTurnId;
          const oldKey = `${agent.id}::${oldTurnId}`;
          if (!draft.decisions?.[oldKey] && !draft.resumes[oldKey]) {
            const oldInflight = inflightTurns.has(oldKey);
            upsertPendingOldTurn(rec, {
              turnId: oldTurnId,
              startedAtMs: rec.activeTurnStartedAtMs ?? turnStartedAt.get(oldKey) ?? startedMs,
              supersededAtMs: startedMs,
              afterReceived: oldInflight,
              endedAtMs: oldInflight ? startedMs : null,
              backfillStatus: "pending",
              updatedAt: nowIso,
            });
          }
        }
        resetSessionAcceptanceFields(rec);
        rec.stage = "running";
        rec.activeTurnId = newTurnId;
        rec.activeTurnStartedAtMs = startedMs;
        rec.latestTurnSeq = Math.max(rec.latestTurnSeq ?? 0, openSeq);
        rec.archived = false;
        rec.closed = false;
        rec.next = "本回合正在执行中，结束后自动整理验收清单。";
        rec.updatedAt = nowIso;
        draft.sessions[agent.id] = rec;
      });
    },

    async onTurnAfter(payload, context) {
      if (isDisposed() || !readDailyConfig(pathOptions).enabled || !isEligibleHookAgent(payload?.agent)) {
        return;
      }
      const agent = payload.agent;
      const turnId = payload.turnId ?? null;
      const turnKey = turnId ? `${agent.id}::${turnId}` : null;

      // 相同旧回合重复/并发到达或已有持久化决策时直接跳过，绝不干扰在途评估或重发
      if (turnKey && (finalizedTurns.has(turnKey) || inflightTurns.has(turnKey))) return;
      const snap = store.getSnapshot();
      if (turnKey && (snap.decisions?.[turnKey] || snap.resumes[turnKey])) {
        markTurnFinalized(agent.id, turnId);
        return;
      }
      const existingRec = snap.sessions[agent.id];
      if (existingRec && (existingRec.archived || existingRec.closed)) {
        if (turnId) {
          safeMutate((draft) => {
            recordDecision(draft, agent.id, turnId, "superseded", new Date(nowFn()).toISOString());
          });
          markTurnFinalized(agent.id, turnId);
        }
        return;
      }

      const active = activeTurns.get(agent.id);
      const knownSeq = turnKey ? turnOrder.get(turnKey) : undefined;
      const effectiveLatestSeq = Math.max(latestOpenedSeq.get(agent.id) ?? 0, existingRec?.latestTurnSeq ?? 0);
      const supersededBySeq = knownSeq !== undefined && knownSeq < effectiveLatestSeq;
      const supersededByActive = Boolean(active?.turnId) && turnId !== active?.turnId;
      const supersededByPersistedActive =
        Boolean(existingRec?.activeTurnId) && turnId !== existingRec?.activeTurnId;
      const supersededByPendingOld = Boolean(
        turnId && (existingRec?.pendingOldTurns ?? []).some((p) => p.turnId === turnId),
      );
      const supersededBeforeAfter =
        supersededBySeq || supersededByActive || supersededByPersistedActive || supersededByPendingOld;

      let turnSeq: number;
      if (supersededBeforeAfter) {
        turnSeq = knownSeq ?? 0;
      } else {
        turnSeq = knownSeq ?? effectiveLatestSeq + 1;
        latestOpenedSeq.set(agent.id, Math.max(latestOpenedSeq.get(agent.id) ?? 0, turnSeq));
        rememberTurnOrder(agent.id, turnId, turnSeq);
        if (!active || active.turnId === turnId || turnId === null) {
          activeTurns.delete(agent.id);
        }
      }

      const expectedGen = supersededBeforeAfter ? currentGen(agent.id) : nextGen(agent.id);
      const task = evaluateTurn({
        agent,
        canonicalCwd: canonicalizePath(agent.cwd),
        turnId,
        turnSeq,
        outcomeKind: payload.outcome?.kind ?? "completed",
        turnEndedAtMs: nowFn(),
        expectedGen,
        supersededBeforeAfter,
        paseo: (context?.paseo ?? {}) as unknown as PaseoLike,
        hookSignal: context?.signal,
      });
      if (turnKey) inflightTurns.add(turnKey);
      inflight.add(task);
      try {
        await task;
      } finally {
        if (turnKey) inflightTurns.delete(turnKey);
        inflight.delete(task);
      }
    },

    onPermissionBefore(payload, _context) {
      if (isDisposed() || !readDailyConfig(pathOptions).enabled || !isEligibleHookAgent(payload?.agent)) {
        return;
      }
      const agent = payload.agent;
      const reqId = payload.request?.id || `perm-${nowFn()}`;
      // 权限事件倒序：若 permission.after 已先到达，忽略迟到的 permission.before
      if (resolvedPermissions.get(agent.id)?.has(reqId)) return;

      const curTurnId = activeTurns.get(agent.id)?.turnId ?? null;
      permissionTurns.set(`${agent.id}::${reqId}`, curTurnId);
      if (permissionTurns.size > MAX_TRACKED_TURNS) {
        const oldest = permissionTurns.keys().next().value;
        if (oldest) permissionTurns.delete(oldest);
      }

      nextGen(agent.id);
      const set = pendingPermissions.get(agent.id) ?? new Set<string>();
      set.add(reqId);
      pendingPermissions.set(agent.id, set);

      const canonicalCwd = canonicalizePath(agent.cwd);
      const nowIso = new Date(nowFn()).toISOString();
      safeMutate((draft) => {
        const rec = draft.sessions[agent.id] ?? createInitialRecord(agent, canonicalCwd, nowIso);
        if (rec.archived || rec.closed) return;
        rec.stage = "awaiting_permission";
        rec.pendingPermissionCount = set.size;
        rec.blocked = true;
        rec.next = "存在待人工确认的权限请求，确认前不自动续办。";
        rec.updatedAt = nowIso;
        draft.sessions[agent.id] = rec;
      });
    },

    onPermissionAfter(payload, _context) {
      if (isDisposed() || !readDailyConfig(pathOptions).enabled || !isEligibleHookAgent(payload?.agent)) {
        return;
      }
      const agent = payload.agent;
      const reqId = payload.requestId;
      if (reqId) {
        const resolved = resolvedPermissions.get(agent.id) ?? new Set<string>();
        resolved.add(reqId);
        if (resolved.size > MAX_RESOLVED_PERMS) {
          const oldest = resolved.values().next().value;
          if (oldest) resolved.delete(oldest);
        }
        resolvedPermissions.set(agent.id, resolved);
      }
      const pending = pendingPermissions.get(agent.id);
      if (pending) {
        if (reqId) pending.delete(reqId);
        else pending.clear();
        if (pending.size === 0) pendingPermissions.delete(agent.id);
      }

      if (isDeniedPermissionResolution(payload.resolution)) {
        const permKey = reqId ? `${agent.id}::${reqId}` : null;
        const permTurnId = permKey ? permissionTurns.get(permKey) : undefined;
        const curActiveTurnId = activeTurns.get(agent.id)?.turnId ?? null;
        const targetTurnId = permTurnId ?? curActiveTurnId;
        if (targetTurnId) {
          const dKey = `${agent.id}::${targetTurnId}`;
          deniedPermissionTurns.add(dKey);
          if (deniedPermissionTurns.size > MAX_TRACKED_TURNS) {
            const oldest = deniedPermissionTurns.values().next().value;
            if (oldest) deniedPermissionTurns.delete(oldest);
          }
        }
        if (permTurnId === undefined || permTurnId === null || permTurnId === curActiveTurnId) {
          agentDeniedPermission.add(agent.id);
        }
      }

      const nowIso = new Date(nowFn()).toISOString();
      safeMutate((draft) => {
        const rec = draft.sessions[agent.id];
        if (!rec) return;
        rec.pendingPermissionCount = pendingPermissions.get(agent.id)?.size ?? 0;
        // 若 turn.after 已先落定终态（canceled/failed/completed/resumed/archived/closed），绝不倒覆盖
        if (
          rec.pendingPermissionCount === 0 &&
          rec.stage === "awaiting_permission" &&
          rec.activeTurnId !== null &&
          !rec.archived &&
          !rec.closed
        ) {
          rec.stage = "running";
        }
        rec.updatedAt = nowIso;
      });
    },

    onArchiveAfter(payload, _context) {
      if (isDisposed() || !readDailyConfig(pathOptions).enabled || !isEligibleHookAgent(payload?.agent)) {
        return;
      }
      markTerminalSession(payload.agent, "archived");
    },

    onCloseAfter(payload, _context) {
      if (isDisposed() || !readDailyConfig(pathOptions).enabled || !isEligibleHookAgent(payload?.agent)) {
        return;
      }
      markTerminalSession(payload.agent, "closed");
    },

    async dispose() {
      disposeController.abort();
      pendingPermissions.clear();
      activeTurns.clear();
      if (inflight.size > 0) {
        await Promise.allSettled([...inflight]);
      }
    },
  };
}

/** 独立注册入口：供外部单测或宿主直接注册，返回清理函数 */
export function registerDailyRuntime(
  server: PluginServerContext,
  options: DailyRuntimeOptions = {},
): () => Promise<void> {
  const runtime = createDailyRuntime(options);
  const removers = [
    server.addHook("agent.turn.before", async (p, c) => runtime.onTurnBefore(p, c)),
    server.addHook("agent.turn.after", async (p, c) => runtime.onTurnAfter(p, c)),
    server.addHook("agent.permission.before", async (p, c) => runtime.onPermissionBefore(p, c)),
    server.addHook("agent.permission.after", async (p, c) => runtime.onPermissionAfter(p, c)),
    server.addHook("agent.archive.after", async (p, c) => runtime.onArchiveAfter(p, c)),
    server.addHook("agent.close.after", async (p, c) => runtime.onCloseAfter(p, c)),
  ];
  return async () => {
    for (const remove of removers) remove();
    await runtime.dispose();
  };
}

/** 仅本地只读返回简明中文摘要（包含启用状态与脱敏记录摘要） */
export function readDailySummary(options: DailyPathOptions = {}): string {
  return readDailySummaryFromDisk(options);
}
