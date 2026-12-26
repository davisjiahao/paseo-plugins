import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DAILY_REPORT_FILENAME = "办理记录.md";
export const DAILY_CONFIG_FILENAME = "enabled.json";
export const DAILY_STATE_FILENAME = "state.json";

const MAX_SESSIONS = 30;
const MAX_RESUMES = 200;
const MAX_DECISIONS = 400;
const MAX_FILE_TURNS = 5;
const MAX_FILES_PER_TURN = 50;
const MAX_REVIEW_ITEMS = 8;
const MAX_CONFLICTS = 8;
const MAX_PENDING_OLD_TURNS = 10;

export interface DailyPathOptions {
  readonly paseoHome?: string;
  readonly dailyDir?: string;
}

export interface DailyConfigState {
  readonly enabled: boolean;
  readonly resume: boolean;
  readonly valid: boolean;
}

export interface DailyTurnWindow {
  readonly turnId: string;
  readonly startedAtMs: number;
  readonly endedAtMs: number;
  readonly files: string[];
}

export interface DailySupersededTurnEntry {
  readonly turnId: string;
  readonly startedAtMs: number;
  readonly supersededAtMs: number;
  afterReceived: boolean;
  endedAtMs: number | null;
  backfillStatus: "pending" | "unverified";
  updatedAt: string;
}

export type DailySessionStage =
  | "running"
  | "awaiting_permission"
  | "completed"
  | "failed"
  | "canceled"
  | "resumed"
  | "archived"
  | "closed";

export type DailyResumeStatus =
  | "none"
  | "reserved"
  | "sent"
  | "unknown"
  | "failed"
  | "skipped_disabled"
  | "skipped_no_request"
  | "skipped_not_unfinished"
  | "skipped_blocked"
  | "skipped_conflict"
  | "skipped_concurrent_unsettled"
  | "skipped_already_resumed"
  | "skipped_state_changed"
  | "skipped_outcome";

export interface DailyConflictEntry {
  readonly conflictKey: string;
  readonly peerAgentId: string;
  readonly peerShortId: string;
  readonly fileCount: number;
  readonly keepShortId: string;
  readonly yieldShortId: string;
  readonly detectedAt: string;
  readonly suggestion: string;
}

export interface DailySessionRecord {
  readonly agentId: string;
  readonly shortId: string;
  readonly workspaceId: string | null;
  readonly canonicalCwd: string;
  readonly provider: string;
  stage: DailySessionStage;
  activeTurnId: string | null;
  activeTurnStartedAtMs: number | null;
  lastTurnId: string | null;
  lastTurnOutcome: "completed" | "failed" | "canceled" | null;
  work: boolean;
  requested: boolean;
  unfinished: boolean;
  blocked: boolean;
  fileCount: number;
  tests: "passed" | "failed" | "unknown";
  review: string[];
  next: string;
  missingEvidence: string[];
  pendingPermissionCount: number;
  resumeStatus: DailyResumeStatus;
  resumeNote: string;
  conflicts: DailyConflictEntry[];
  recentFileTurns: DailyTurnWindow[];
  pendingOldTurns?: DailySupersededTurnEntry[];
  archived: boolean;
  closed: boolean;
  latestTurnSeq?: number;
  updatedAt: string;
}

export interface DailyResumeLedgerEntry {
  readonly resumeKey: string;
  readonly agentId: string;
  readonly turnId: string;
  readonly messageId: string;
  status: "reserved" | "sent" | "unknown" | "failed";
  echoTurnId?: string | null;
  readonly createdAt: string;
  updatedAt: string;
}

export interface DailyTurnDecisionEntry {
  readonly key: string;
  readonly agentId: string;
  readonly turnId: string;
  readonly decision: DailyResumeStatus | "superseded" | "auto_resumed_echo";
  readonly updatedAt: string;
}

export interface PersistedDailyState {
  version: 1;
  updatedAt: string;
  sessions: Record<string, DailySessionRecord>;
  resumes: Record<string, DailyResumeLedgerEntry>;
  decisions?: Record<string, DailyTurnDecisionEntry>;
}

const STAGE_LABELS: Record<DailySessionStage, string> = {
  running: "进行中",
  awaiting_permission: "待授权确认",
  completed: "已停下待验收",
  failed: "执行失败",
  canceled: "已取消",
  resumed: "已排队续办一次",
  archived: "已归档",
  closed: "已关闭",
};

const TEST_LABELS: Record<"passed" | "failed" | "unknown", string> = {
  passed: "已通过",
  failed: "未通过",
  unknown: "未知（缺证，不可视为通过）",
};

const RESUME_LABELS: Record<DailyResumeStatus, string> = {
  none: "未触发",
  reserved: "续办预占中",
  sent: "已排队续办一次",
  unknown: "发送结果未知（未自动补发）",
  failed: "发送失败（未自动重试）",
  skipped_disabled: "未触发（自动续办未开启）",
  skipped_no_request: "未触发（无明确续办授权）",
  skipped_not_unfinished: "未触发（无确定未完成证据）",
  skipped_blocked: "未触发（存在阻塞、风险或证据不足）",
  skipped_conflict: "未触发（存在同工作树同文件冲突）",
  skipped_concurrent_unsettled: "未触发（同工作树存在并发未决会话）",
  skipped_already_resumed: "未触发（本回合已续办或已有未决记录）",
  skipped_state_changed: "未触发（会话状态已变化或有新输入）",
  skipped_outcome: "未触发（本回合未正常完成）",
};

const ABS_PATH_RE =
  /(?:^|[\s"'`（(])(?:\/(?:Users|home|tmp|var|etc|opt|private|Volumes|root|srv|mnt)\/|[A-Za-z]:\\)/;
const UNSAFE_MD_RE = /[\r\n`<>#]|\]\(|https?:\/\/|file:\/\//i;

export function toShortSessionId(agentId: string): string {
  return agentId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 8) || "unknown";
}

/** 拦截绝对路径、换行与 Markdown 注入，仅输出受控固定中文 */
export function sanitizeDisplayText(raw: unknown, fallback: string, maxLen = 120): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.replace(/\s+/g, " ").trim();
  if (!trimmed || ABS_PATH_RE.test(trimmed) || UNSAFE_MD_RE.test(trimmed)) return fallback;
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}

function checkOwned(target: string, kind: "dir" | "file"): "missing" | "ok" | "invalid" {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return "missing";
  const matchKind = kind === "dir" ? stat.isDirectory() : stat.isFile();
  if (!matchKind) return "invalid";
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return "invalid";
  return "ok";
}

function resolveDailyDir(
  options: DailyPathOptions,
  create: boolean,
): { ok: boolean; exists: boolean; dir: string } {
  const explicit = options.dailyDir?.trim();
  if (explicit) {
    if (!path.isAbsolute(explicit)) return { ok: false, exists: false, dir: explicit };
    const normalized = path.normalize(explicit);
    const parent = path.dirname(normalized);
    const pCheck = checkOwned(parent, "dir");
    if (pCheck === "invalid") return { ok: false, exists: false, dir: normalized };
    if (pCheck === "missing") {
      if (!create) return { ok: true, exists: false, dir: normalized };
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    }
    let dCheck = checkOwned(normalized, "dir");
    if (dCheck === "missing" && create) {
      fs.mkdirSync(normalized, { mode: 0o700 });
      dCheck = checkOwned(normalized, "dir");
    }
    return dCheck === "invalid"
      ? { ok: false, exists: false, dir: normalized }
      : { ok: true, exists: dCheck === "ok", dir: normalized };
  }

  const home =
    options.paseoHome?.trim() ||
    process.env.PASEO_HOME?.trim() ||
    path.join(os.homedir(), ".paseo");
  if (!path.isAbsolute(home)) return { ok: false, exists: false, dir: home };

  const normHome = path.normalize(home);
  const fullDir = path.join(normHome, "plugin-data", "paseo-assistant-lab", "daily");
  let cur = normHome;
  for (const part of ["", "plugin-data", "paseo-assistant-lab", "daily"]) {
    cur = part ? path.join(cur, part) : cur;
    let check = checkOwned(cur, "dir");
    if (check === "invalid") return { ok: false, exists: false, dir: fullDir };
    if (check === "missing") {
      if (!create) return { ok: true, exists: false, dir: fullDir };
      fs.mkdirSync(cur, { mode: 0o700 });
      check = checkOwned(cur, "dir");
      if (check !== "ok") return { ok: false, exists: false, dir: fullDir };
    }
  }
  return { ok: true, exists: true, dir: fullDir };
}

/** 只读主控配置；缺省、损坏或归属/符号链接异常一律按关闭处理 */
export function readDailyConfig(options: DailyPathOptions = {}): DailyConfigState {
  const dirRes = resolveDailyDir(options, false);
  if (!dirRes.ok) return { enabled: false, resume: false, valid: false };
  if (!dirRes.exists) return { enabled: false, resume: false, valid: true };

  const cfgPath = path.join(dirRes.dir, DAILY_CONFIG_FILENAME);
  const check = checkOwned(cfgPath, "file");
  if (check === "invalid") return { enabled: false, resume: false, valid: false };
  if (check === "missing") return { enabled: false, resume: false, valid: true };

  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.version !== 1 ||
      typeof parsed.enabled !== "boolean" ||
      typeof parsed.resume !== "boolean"
    ) {
      return { enabled: false, resume: false, valid: false };
    }
    return { enabled: parsed.enabled, resume: parsed.enabled && parsed.resume, valid: true };
  } catch {
    return { enabled: false, resume: false, valid: false };
  }
}

function emptyState(nowIso = new Date().toISOString()): PersistedDailyState {
  return { version: 1, updatedAt: nowIso, sessions: {}, resumes: {}, decisions: {} };
}

function writeAtomicPrivate(filePath: string, content: string): void {
  if (checkOwned(filePath, "file") === "invalid") {
    throw new Error("目标文件非当前用户常规文件，拒绝写入");
  }
  const tmpPath = path.join(path.dirname(filePath), `.tmp-${randomUUID()}`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600, flag: "wx", flush: true });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.lstatSync(tmpPath, { throwIfNoEntry: false })) fs.unlinkSync(tmpPath);
    } catch {
      // 忽略清理失败
    }
    throw err;
  }
}

function pruneState(state: PersistedDailyState): void {
  const sessions = Object.values(state.sessions);
  if (sessions.length > MAX_SESSIONS) {
    sessions.sort((a, b) => {
      const aAct = !a.archived && !a.closed ? 1 : 0;
      const bAct = !b.archived && !b.closed ? 1 : 0;
      return aAct !== bAct ? bAct - aAct : b.updatedAt.localeCompare(a.updatedAt);
    });
    const keep = new Set(sessions.slice(0, MAX_SESSIONS).map((s) => s.agentId));
    for (const id of Object.keys(state.sessions)) {
      if (!keep.has(id)) delete state.sessions[id];
    }
  }
  for (const s of Object.values(state.sessions)) {
    if (s.recentFileTurns.length > MAX_FILE_TURNS) {
      s.recentFileTurns = s.recentFileTurns.slice(-MAX_FILE_TURNS);
    }
    s.recentFileTurns = s.recentFileTurns.map((t) => ({
      ...t,
      files: t.files.slice(0, MAX_FILES_PER_TURN),
    }));
    if (s.review.length > MAX_REVIEW_ITEMS) s.review = s.review.slice(0, MAX_REVIEW_ITEMS);
    if (s.conflicts.length > MAX_CONFLICTS) s.conflicts = s.conflicts.slice(-MAX_CONFLICTS);
    if (Array.isArray(s.pendingOldTurns) && s.pendingOldTurns.length > MAX_PENDING_OLD_TURNS) {
      s.pendingOldTurns = s.pendingOldTurns.slice(-MAX_PENDING_OLD_TURNS);
    }
  }
  const resumes = Object.values(state.resumes);
  if (resumes.length > MAX_RESUMES) {
    resumes.sort((a, b) => {
      const aPin = a.status === "reserved" || a.status === "unknown" ? 1 : 0;
      const bPin = b.status === "reserved" || b.status === "unknown" ? 1 : 0;
      return aPin !== bPin ? bPin - aPin : b.updatedAt.localeCompare(a.updatedAt);
    });
    const keep = new Set(resumes.slice(0, MAX_RESUMES).map((r) => r.resumeKey));
    for (const key of Object.keys(state.resumes)) {
      if (!keep.has(key)) delete state.resumes[key];
    }
  }
  if (!state.decisions || typeof state.decisions !== "object") {
    state.decisions = {};
  }
  const decisions = Object.values(state.decisions);
  if (decisions.length > MAX_DECISIONS) {
    decisions.sort((a, b) => {
      const aAct = state.sessions[a.agentId] && !state.sessions[a.agentId]!.archived && !state.sessions[a.agentId]!.closed ? 1 : 0;
      const bAct = state.sessions[b.agentId] && !state.sessions[b.agentId]!.archived && !state.sessions[b.agentId]!.closed ? 1 : 0;
      return aAct !== bAct ? bAct - aAct : b.updatedAt.localeCompare(a.updatedAt);
    });
    const keep = new Set(decisions.slice(0, MAX_DECISIONS).map((d) => d.key));
    for (const key of Object.keys(state.decisions)) {
      if (!keep.has(key)) delete state.decisions[key];
    }
  }
}

function renderReport(state: PersistedDailyState, config: DailyConfigState): string {
  const sessions = Object.values(state.sessions).sort((a, b) => {
    const aAct = !a.archived && !a.closed ? 1 : 0;
    const bAct = !b.archived && !b.closed ? 1 : 0;
    return aAct !== bAct ? bAct - aAct : b.updatedAt.localeCompare(a.updatedAt);
  });
  const activeCount = sessions.filter((s) => !s.archived && !s.closed).length;
  const conflictCount = sessions.reduce((acc, s) => acc + s.conflicts.length, 0);

  const lines: string[] = [
    "# 余光日常办理记录",
    "",
    `- 记录时状态：${config.enabled ? "已开启" : "已关闭"}（记录时自动续办：${config.resume ? "已开启" : "已关闭"}；实时状态请以控制文件为准）`,
    `- 最近更新：${state.updatedAt}`,
    `- 会话概览：活跃 ${activeCount} 个，最近记录 ${sessions.length} 个，冲突提醒 ${conflictCount} 条`,
    "",
  ];
  if (sessions.length === 0) {
    lines.push("当前尚无启用后发生的工作会话记录。", "");
    return lines.join("\n");
  }

  for (const s of sessions) {
    const shortId = toShortSessionId(s.shortId || s.agentId);
    const nextText = sanitizeDisplayText(s.next, "请人工核查当前会话进度与改动。");
    const resumeLabel = RESUME_LABELS[s.resumeStatus] ?? "未触发";
    const resumeNote = sanitizeDisplayText(s.resumeNote, "");

    lines.push(`## 会话 ${shortId}`);
    lines.push(`- 阶段：${STAGE_LABELS[s.stage] ?? "状态待核实"}`);
    lines.push(`- 行动建议：${nextText}`);
    lines.push("- 验收清单与缺证：");
    lines.push(
      s.fileCount > 0
        ? `  - 改动证据：已观测到 ${s.fileCount} 个同仓正向改动文件`
        : "  - 改动证据：未观测到明确的文件改动证据",
    );
    lines.push(`  - 测试验收：${TEST_LABELS[s.tests] ?? TEST_LABELS.unknown}`);
    for (const item of s.review.slice(0, MAX_REVIEW_ITEMS)) {
      lines.push(`  - 核对项：${sanitizeDisplayText(item, "存在待人工核对项")}`);
    }
    for (const miss of s.missingEvidence.slice(0, 5)) {
      lines.push(`  - 缺证提示：${sanitizeDisplayText(miss, "存在缺证项，请人工核实")}`);
    }
    if (s.conflicts.length === 0) {
      lines.push("- 冲突方案：当前无同工作树并行同文件冲突");
    } else {
      lines.push("- 冲突方案：");
      for (const c of s.conflicts.slice(0, MAX_CONFLICTS)) {
        lines.push(
          `  - ${sanitizeDisplayText(c.suggestion, "检测到同工作树并行同文件冲突，建议保留先结束一方，确认前不自动协调。")}`,
        );
      }
    }
    lines.push(resumeNote ? `- 续办状态：${resumeLabel}（${resumeNote}）` : `- 续办状态：${resumeLabel}`);
    lines.push("");
  }
  return lines.join("\n");
}

export class DailyStore {
  private state: PersistedDailyState | null = null;
  private corrupted = false;

  constructor(private readonly options: DailyPathOptions = {}) {}

  isCorrupted(): boolean {
    this.ensureLoaded();
    return this.corrupted;
  }

  getSnapshot(): PersistedDailyState {
    return structuredClone(this.ensureLoaded());
  }

  mutate(
    config: DailyConfigState,
    mutator: (draft: PersistedDailyState) => void,
    nowIso = new Date().toISOString(),
  ): PersistedDailyState {
    if (!config.enabled) throw new Error("日常模式未开启，拒绝写入");
    const cur = this.ensureLoaded();
    if (this.corrupted) throw new Error("日常状态文件损坏或异常，拒绝覆盖");
    const dirRes = resolveDailyDir(this.options, true);
    if (!dirRes.ok) throw new Error("日常目录校验失败");

    const next = structuredClone(cur);
    mutator(next);
    next.updatedAt = nowIso;
    pruneState(next);

    writeAtomicPrivate(path.join(dirRes.dir, DAILY_STATE_FILENAME), `${JSON.stringify(next, null, 2)}\n`);
    writeAtomicPrivate(path.join(dirRes.dir, DAILY_REPORT_FILENAME), renderReport(next, config));
    this.state = next;
    return structuredClone(next);
  }

  private ensureLoaded(): PersistedDailyState {
    if (this.state !== null) return this.state;
    const dirRes = resolveDailyDir(this.options, false);
    if (!dirRes.ok) {
      this.corrupted = true;
      return (this.state = emptyState());
    }
    if (!dirRes.exists) return (this.state = emptyState());

    const statePath = path.join(dirRes.dir, DAILY_STATE_FILENAME);
    const check = checkOwned(statePath, "file");
    if (check === "invalid") {
      this.corrupted = true;
      return (this.state = emptyState());
    }
    if (check === "missing") return (this.state = emptyState());

    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as Record<string, unknown>;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        parsed.version !== 1 ||
        !parsed.sessions ||
        typeof parsed.sessions !== "object" ||
        Array.isArray(parsed.sessions) ||
        !parsed.resumes ||
        typeof parsed.resumes !== "object" ||
        Array.isArray(parsed.resumes) ||
        (parsed.decisions !== undefined &&
          (typeof parsed.decisions !== "object" || parsed.decisions === null || Array.isArray(parsed.decisions)))
      ) {
        this.corrupted = true;
        return (this.state = emptyState());
      }
      if (parsed.decisions === undefined) {
        parsed.decisions = {};
      }
      return (this.state = parsed as unknown as PersistedDailyState);
    } catch {
      this.corrupted = true;
      return (this.state = emptyState());
    }
  }
}

/** 仅本地只读返回简明脱敏中文摘要，绝不创建目录或写盘 */
export function readDailySummaryFromDisk(options: DailyPathOptions = {}): string {
  const cfg = readDailyConfig(options);
  if (!cfg.valid) return "余光日常模式：配置无效或目录归属异常，已保持关闭。";
  if (!cfg.enabled) return "余光日常模式：未开启（仅本地只读状态）。";

  const header = `余光日常模式：已开启（自动续办：${cfg.resume ? "已开启" : "已关闭"}）`;
  const dirRes = resolveDailyDir(options, false);
  if (!dirRes.ok || !dirRes.exists) return `${header}，尚无办理记录。`;

  const reportPath = path.join(dirRes.dir, DAILY_REPORT_FILENAME);
  const check = checkOwned(reportPath, "file");
  if (check === "invalid") return `${header}，办理记录文件异常，未读取。`;
  if (check === "missing") return `${header}，尚无办理记录。`;

  try {
    const raw = fs.readFileSync(reportPath, "utf8");
    const safeLines: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const stripped = trimmed.replace(/^#+\s*/, "");
      if (ABS_PATH_RE.test(trimmed) || UNSAFE_MD_RE.test(stripped)) continue;
      const cleaned = stripped.replace(/[`<>]/g, "");
      if (cleaned) safeLines.push(cleaned);
      if (safeLines.length >= 24) break;
    }
    if (safeLines.length === 0) return `${header}，尚无可读摘要。`;
    const summary = `${header}\n${safeLines.join("\n")}`;
    return summary.length > 1200 ? `${summary.slice(0, 1199)}…` : summary;
  } catch {
    return `${header}，读取办理记录失败。`;
  }
}
