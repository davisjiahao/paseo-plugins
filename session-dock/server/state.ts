import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
// 原因：复用 shared/rpc 中锁定的账本常量与正则表达式；业务背景：保证 state.json 账本校验与 RPC 协议口径一致；影响范围：server/state.ts。
import {
  LEDGER_EPOCH_RE,
  MANUAL_STEER_LEDGER_MAX_ENTRIES,
  MANUAL_STEER_LEDGER_VERSION,
  MAX_CLIENT_CLOCK_SKEW_MS,
  STRUCTURED_REQUEST_ID_RE,
  type AutoSteerInfo,
  type SteerRequestStatus,
} from "../shared/rpc";
// 原因：复用 shared/subagents 中统一的持久化 Token 用量类型与清洗合并函数；业务背景：保证 state.json 与客户端缓存口径完全一致；影响范围：server/state.ts。
import {
  extractValidTokenUsage,
  mergeTokenUsage,
  type PersistedTokenUsage,
  type SubagentUsageLike,
} from "../shared/subagents";

// 原因：重新导出 PersistedTokenUsage 供服务端调用方与测试直接引用；业务背景：保持 state.ts 类型边界完整；影响范围：server/state.ts。
export type { PersistedTokenUsage };

export interface DispatchedChildRecord {
  parentAgentId: string;
  createdAt: string;
  // 原因：在 dispatchedChildren 上新增可选 lastUsage 字段持久化子 Agent 最终 Token 用量；业务背景：保持 version: 1 与 personal_core_guard.py 100% 兼容并支撑归档后恢复展示；影响范围：state.json 与只读 RPC。
  lastUsage?: PersistedTokenUsage;
}

export interface ReportedTurnRecord {
  parentAgentId: string;
  status: "completed" | "failed";
  finishedAt: string;
}

// 原因：新增自动 Steer 持久化护栏状态枚举；业务背景：支持发前 inflight 占位防重放与重启保守恢复；影响范围：state.json 与 auto-steer。
export type AutoSteerStatus = "inflight" | "sent" | "failed";

// 原因：定义单主会话自动 Steer 持久记录结构；业务背景：记录 turnId、次数、冷却与退避时间；影响范围：state.ts 与 auto-steer.ts。
export interface AutoSteerRecord {
  status: AutoSteerStatus;
  lastSteerAt: number;
  lastAttemptAt: number;
  backoffUntil?: number;
  turnId: string;
  turnCount: number;
  lastIssueKey: string | null;
}

// 原因：定义手动 Steer 账本单条持久化记录结构；业务背景：支撑原子发前预占、64 条有界终态淘汰与权威只读回查；影响范围：state.json manualSteerRequests。
export interface ManualSteerRequestRecord {
  requestId: string;
  hostId: string;
  agentId: string;
  parentAgentId: string | null;
  expectedTurnId: string;
  issueKey: string | null;
  payloadHash: string;
  status: SteerRequestStatus;
  code: string;
  message: string;
  executed: boolean | null;
  autoSteer: AutoSteerInfo;
  createdAtMs: number;
  updatedAt: number;
}

// 原因：定义服务端 Steer 幂等账本元数据结构；业务背景：暴露代次 ledgerEpoch、初始化水位与淘汰/损坏剔除水位；影响范围：state.ts、auto-steer.ts、rpc.ts。
export interface ManualSteerLedgerMetadata {
  ledgerVersion: 1;
  ledgerEpoch: string;
  ledgerInitializedAtMs: number;
  oldestRetainedCreatedAtMs: number | null;
  lastCorruptPrunedAtMs: number | null;
}

// 原因：扩展持久化结构为统一会话状态坞结构并保留 version: 1 向后兼容；业务背景：兼容 personal_core_guard.py 读取；影响范围：服务端状态持久化。
export interface PersistedSessionDockState {
  version: 1;
  /** 已向父会话追加过派发卡的 childAgentId 索引，用于幂等防重。 */
  dispatchedChildren: Record<string, DispatchedChildRecord>;
  /** 已向父会话追加过完成汇报卡的 `${childAgentId}:${turnId}` 索引，用于幂等防重。 */
  reportedTurns: Record<string, ReportedTurnRecord>;
  // 原因：新增可选 autoSteerRecords 字段；业务背景：旧版 state.json 缺此字段时可零迁移直接兼容读取；影响范围：state.json 结构。
  autoSteerRecords?: Record<string, AutoSteerRecord>;
  // 原因：新增可选手动 Steer 幂等账本字段与水位线（全可选以保证旧版 v1 零迁移兼容且不破坏 personal_core_guard.py）；业务背景：DEC-MOB001-session-dock-04；影响范围：state.json。
  ledgerVersion?: 1;
  ledgerEpoch?: string;
  ledgerInitializedAtMs?: number;
  oldestRetainedCreatedAtMs?: number | null;
  lastCorruptPrunedAtMs?: number | null;
  manualSteerRequests?: Record<string, ManualSteerRequestRecord>;
}

// 原因：保留旧类型别名以维持既有代码与 1621 行单测零破坏；业务背景：向后兼容引用；影响范围：hooks.ts 与既有测试。
export type PersistedSubagentDockState = PersistedSessionDockState;

// 原因：定义无锁文件读取的结构化结果枚举；业务背景：精确区分不存在、损坏 JSON 与权限异常，禁止将损坏历史当空态覆盖；影响范围：readStateFileUnlocked。
export type ReadStateFileResult =
  | { ok: true; state: PersistedSessionDockState }
  | { ok: false; reason: "not_found" | "corrupt" | "permission" | "io_error"; error?: unknown };

// 原因：定义前置环境变量检查结果；业务背景：切换/回滚前拦截指向旧备份的 PERSONAL_CORE_SUBAGENT_DOCK_STATE；影响范围：正反向迁移。
export type MigrationEnvCheckResult =
  | { ok: true }
  | { ok: false; envVar: string; value: string; message: string };

const MAX_STATE_ENTRIES = 5000;

function createEmptyState(): PersistedSessionDockState {
  return {
    version: 1,
    dispatchedChildren: {},
    reportedTurns: {},
  };
}

function resolvePaseoHomeDir(): string {
  // 原因：统一提取 PASEO_HOME 或回退 ~/.paseo；业务背景：确保新旧插件数据目录均严格尊重 PASEO_HOME 隔离；影响范围：数据目录解析。
  return process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
}

/**
 * 解析插件持久化数据根目录：优先使用 $PASEO_HOME，否则回退到 ~/.paseo。
 */
export function resolvePluginDataDir(customBaseDir?: string): string {
  if (customBaseDir) return customBaseDir;
  // 原因：插件目录由 subagent-dock 升级重命名为 session-dock；业务背景：DEC-SD001-01 全量重命名；影响范围：state.json 落盘路径。
  return path.join(resolvePaseoHomeDir(), "plugin-data", "session-dock");
}

// 原因：提供旧版 subagent-dock 数据目录解析函数供启动迁移与回滚工具使用；业务背景：支撑幂等迁移与旧备份保留；影响范围：state.ts。
export function resolveLegacyPluginDataDir(customLegacyDir?: string): string {
  if (customLegacyDir) return customLegacyDir;
  return path.join(resolvePaseoHomeDir(), "plugin-data", "subagent-dock");
}

async function ensurePrivateDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  // mkdir 受 umask 影响，显式收紧目录权限为 0700。
  await chmod(dirPath, 0o700).catch(() => undefined);
}

async function writePrivateFile(filePath: string, content: string): Promise<void> {
  await writeFile(filePath, content, { encoding: "utf8", mode: 0o600 });
  await chmod(filePath, 0o600).catch(() => undefined);
}

function pruneRecordMap<T>(record: Record<string, T>, maxEntries: number): Record<string, T> {
  const keys = Object.keys(record);
  if (keys.length <= maxEntries) return record;
  const trimmed: Record<string, T> = {};
  for (const key of keys.slice(keys.length - maxEntries)) {
    trimmed[key] = record[key]!;
  }
  return trimmed;
}

// 原因：检查未知值是否为普通对象；业务背景：P1-06 严格结构校验；影响范围：normalizeParsedState。
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

// 原因：严格校验持久化 lastUsage 对象中 5 项可选 Token 字段均为有限非负数；业务背景：防止损坏字段静默通过校验或覆盖历史状态（触发 corrupt 隔离）；影响范围：normalizeParsedState。
function normalizePersistedTokenUsage(raw: unknown): PersistedTokenUsage | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const allowedKeys = [
    "contextWindowUsedTokens",
    "inputTokens",
    "cachedInputTokens",
    "cacheWriteInputTokens",
    "outputTokens",
  ] as const;
  const normalized: PersistedTokenUsage = {};
  for (const key of allowedKeys) {
    const fieldValue = raw[key];
    if (fieldValue === undefined) continue;
    if (typeof fieldValue !== "number" || !Number.isFinite(fieldValue) || fieldValue < 0) {
      return null;
    }
    normalized[key] = fieldValue;
  }
  return normalized;
}

// 原因：生成密码学随机 ledgerEpoch 标识（ep_<12 hex>）彻底隔离账本重建前后旧请求键；业务背景：SP-01；影响范围：ensureManualSteerLedgerUnlocked。
export function generateLedgerEpoch(): string {
  return `ep_${randomBytes(6).toString("hex")}`;
}

// 原因：解析并校验结构化 requestId 与安全正整数毫秒时间戳；业务背景：拒绝 UUIDv4、无代次及不安全整数键；影响范围：reserveManualSteerRequest 与 triggerManualSteer。
export function parseStructuredRequestId(
  requestId: string,
): { epoch: string; createdAtMs: number; hexSuffix: string } | null {
  const trimmed = requestId.trim();
  const match = STRUCTURED_REQUEST_ID_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  const epoch = match[1]!;
  const createdAtMs = Number(match[2]!);
  const hexSuffix = match[3]!;
  if (!Number.isSafeInteger(createdAtMs) || createdAtMs <= 0) {
    return null;
  }
  return { epoch, createdAtMs, hexSuffix };
}

// 原因：校验并归一化持久化 AutoSteerInfo 快照；业务背景：防止 manualSteerRequests 中嵌套损坏 autoSteer 污染读盘；影响范围：normalizeParsedState。
function normalizeManualAutoSteerInfo(raw: unknown): AutoSteerInfo | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.turnId !== null && typeof raw.turnId !== "string") return null;
  if (
    typeof raw.count !== "number" ||
    !Number.isInteger(raw.count) ||
    raw.count < 0 ||
    raw.count > 2
  ) {
    return null;
  }
  if (
    typeof raw.maxPerTurn !== "number" ||
    !Number.isInteger(raw.maxPerTurn) ||
    raw.maxPerTurn < 1 ||
    raw.maxPerTurn > 2
  ) {
    return null;
  }
  if (raw.lastSteerAt !== null && typeof raw.lastSteerAt !== "string") return null;
  if (raw.lastIssueKey !== null && typeof raw.lastIssueKey !== "string") return null;
  return {
    turnId: raw.turnId,
    count: raw.count,
    maxPerTurn: raw.maxPerTurn,
    lastSteerAt: raw.lastSteerAt,
    lastIssueKey: raw.lastIssueKey,
  };
}

// 原因：仅对终态 manualSteerRequests 按 updatedAt/createdAtMs 升序淘汰至上限内并单调推进水位，严禁淘汰任何 reserved_pre_send；业务背景：DEC-MOB001-session-dock-04；影响范围：compactManualSteerLedger。
function compactManualSteerLedger(
  requests: Record<string, ManualSteerRequestRecord>,
  oldestRetainedCreatedAtMs: number | null,
  maxEntries = MANUAL_STEER_LEDGER_MAX_ENTRIES,
): {
  requests: Record<string, ManualSteerRequestRecord>;
  oldestRetainedCreatedAtMs: number | null;
  evictedCount: number;
} {
  const entries = Object.values(requests);
  if (entries.length <= maxEntries) {
    return { requests, oldestRetainedCreatedAtMs, evictedCount: 0 };
  }
  const terminal = entries
    .filter((entry) => entry.status !== "reserved_pre_send")
    .sort((a, b) => a.updatedAt - b.updatedAt || a.createdAtMs - b.createdAtMs || a.requestId.localeCompare(b.requestId));

  const nextRequests: Record<string, ManualSteerRequestRecord> = { ...requests };
  let nextOldest = oldestRetainedCreatedAtMs;
  let needToEvict = entries.length - maxEntries;
  let evictedCount = 0;

  for (const candidate of terminal) {
    if (needToEvict <= 0) break;
    delete nextRequests[candidate.requestId];
    nextOldest = nextOldest === null ? candidate.createdAtMs : Math.max(nextOldest, candidate.createdAtMs);
    needToEvict--;
    evictedCount++;
  }

  return {
    requests: nextRequests,
    oldestRetainedCreatedAtMs: nextOldest,
    evictedCount,
  };
}

// 原因：规范化并严格校验已解析的 JSON 对象结构与内部字段类型；业务背景：防止类型损坏字段被误视为空态并在后续写回时覆盖历史（触发 corrupt 写隔离）；影响范围：readStateFileUnlocked。
function normalizeParsedState(
  parsed: Record<string, unknown>,
  nowMs = Date.now(),
): { state: PersistedSessionDockState; prunedCorruptManualSteer: boolean } | null {
  if (parsed.version !== undefined && parsed.version !== 1) {
    return null;
  }
  if (
    parsed.version === undefined &&
    parsed.dispatchedChildren === undefined &&
    parsed.reportedTurns === undefined &&
    parsed.autoSteerRecords === undefined
  ) {
    return null;
  }

  const dispatchedChildren: Record<string, DispatchedChildRecord> = {};
  if (parsed.dispatchedChildren !== undefined) {
    if (!isPlainRecord(parsed.dispatchedChildren)) {
      return null;
    }
    for (const [key, value] of Object.entries(parsed.dispatchedChildren)) {
      if (!isPlainRecord(value) || typeof value.parentAgentId !== "string" || typeof value.createdAt !== "string") {
        return null;
      }
      // 原因：若记录携带可选 lastUsage 字段则执行严格有限非负数校验，无该字段的旧 state.json 无痛兼容读取；业务背景：兼顾向后兼容与损坏状态隔离；影响范围：normalizeParsedState。
      let normalizedUsage: PersistedTokenUsage | undefined;
      if (value.lastUsage !== undefined) {
        const parsedUsage = normalizePersistedTokenUsage(value.lastUsage);
        if (!parsedUsage) {
          return null;
        }
        normalizedUsage = parsedUsage;
      }
      dispatchedChildren[key] = {
        parentAgentId: value.parentAgentId,
        createdAt: value.createdAt,
        ...(normalizedUsage ? { lastUsage: normalizedUsage } : {}),
      };
    }
  }

  const reportedTurns: Record<string, ReportedTurnRecord> = {};
  if (parsed.reportedTurns !== undefined) {
    if (!isPlainRecord(parsed.reportedTurns)) {
      return null;
    }
    for (const [key, value] of Object.entries(parsed.reportedTurns)) {
      if (
        !isPlainRecord(value) ||
        typeof value.parentAgentId !== "string" ||
        (value.status !== "completed" && value.status !== "failed") ||
        typeof value.finishedAt !== "string"
      ) {
        return null;
      }
      reportedTurns[key] = {
        parentAgentId: value.parentAgentId,
        status: value.status,
        finishedAt: value.finishedAt,
      };
    }
  }

  const state: PersistedSessionDockState = {
    version: 1,
    dispatchedChildren,
    reportedTurns,
  };

  if (parsed.autoSteerRecords !== undefined) {
    if (!isPlainRecord(parsed.autoSteerRecords)) {
      return null;
    }
    const autoSteerRecords: Record<string, AutoSteerRecord> = {};
    for (const [key, value] of Object.entries(parsed.autoSteerRecords)) {
      if (
        !isPlainRecord(value) ||
        (value.status !== "inflight" && value.status !== "sent" && value.status !== "failed") ||
        typeof value.lastSteerAt !== "number" ||
        !Number.isFinite(value.lastSteerAt) ||
        value.lastSteerAt < 0 ||
        typeof value.lastAttemptAt !== "number" ||
        // 原因：严格校验 lastAttemptAt、可选 backoffUntil 为有限非负整数且 turnCount 为 [0,100] 整数；业务背景：闭合 P1-06 拒绝 turnCount:0.5 等非整数损坏状态迁移与覆写；影响范围：normalizeParsedState。
        !Number.isInteger(value.lastAttemptAt) ||
        value.lastAttemptAt < 0 ||
        (value.backoffUntil !== undefined &&
          (typeof value.backoffUntil !== "number" ||
            !Number.isInteger(value.backoffUntil) ||
            value.backoffUntil < 0)) ||
        typeof value.turnId !== "string" ||
        typeof value.turnCount !== "number" ||
        !Number.isInteger(value.turnCount) ||
        value.turnCount < 0 ||
        value.turnCount > 100 ||
        (value.lastIssueKey !== null && typeof value.lastIssueKey !== "string")
      ) {
        return null;
      }
      autoSteerRecords[key] = {
        status: value.status,
        lastSteerAt: value.lastSteerAt,
        lastAttemptAt: value.lastAttemptAt,
        ...(value.backoffUntil !== undefined ? { backoffUntil: value.backoffUntil } : {}),
        turnId: value.turnId,
        turnCount: value.turnCount,
        lastIssueKey: value.lastIssueKey,
      };
    }
    state.autoSteerRecords = autoSteerRecords;
  }

  // 原因：解析可选手动 Steer 账本元数据与单条剔除损坏记录并单调推进 lastCorruptPrunedAtMs；业务背景：损坏局部账本条目只剔除并锁死旧水位，绝不破坏 v1 主结构读取；影响范围：normalizeParsedState。
  let prunedCorruptManualSteer = false;
  let nextLastCorruptPrunedAtMs: number | null =
    typeof parsed.lastCorruptPrunedAtMs === "number" &&
    Number.isSafeInteger(parsed.lastCorruptPrunedAtMs) &&
    parsed.lastCorruptPrunedAtMs >= 0
      ? parsed.lastCorruptPrunedAtMs
      : null;

  if (parsed.ledgerVersion === 1) {
    state.ledgerVersion = 1;
  }
  if (typeof parsed.ledgerEpoch === "string" && LEDGER_EPOCH_RE.test(parsed.ledgerEpoch)) {
    state.ledgerEpoch = parsed.ledgerEpoch;
  }
  if (
    typeof parsed.ledgerInitializedAtMs === "number" &&
    Number.isSafeInteger(parsed.ledgerInitializedAtMs) &&
    parsed.ledgerInitializedAtMs >= 0
  ) {
    state.ledgerInitializedAtMs = parsed.ledgerInitializedAtMs;
  }
  if (parsed.oldestRetainedCreatedAtMs === null) {
    state.oldestRetainedCreatedAtMs = null;
  } else if (
    typeof parsed.oldestRetainedCreatedAtMs === "number" &&
    Number.isSafeInteger(parsed.oldestRetainedCreatedAtMs) &&
    parsed.oldestRetainedCreatedAtMs >= 0
  ) {
    state.oldestRetainedCreatedAtMs = parsed.oldestRetainedCreatedAtMs;
  }

  if (parsed.manualSteerRequests !== undefined) {
    if (!isPlainRecord(parsed.manualSteerRequests)) {
      prunedCorruptManualSteer = true;
      nextLastCorruptPrunedAtMs = Math.max(nextLastCorruptPrunedAtMs ?? 0, nowMs);
      // 原因：当持久化 manualSteerRequests 非普通对象（损坏）时，同步清除账本代次与水位元数据，迫使写队列原子重建新 epoch（CR P1-4）；业务背景：防止保留旧 epoch/空映射放行脏重放；影响范围：normalizeParsedState。
      delete state.ledgerVersion;
      delete state.ledgerEpoch;
      delete state.ledgerInitializedAtMs;
      delete state.oldestRetainedCreatedAtMs;
      delete state.manualSteerRequests;
    } else {
      const manualSteerRequests: Record<string, ManualSteerRequestRecord> = {};
      for (const [key, rawEntry] of Object.entries(parsed.manualSteerRequests)) {
        const entry = isPlainRecord(rawEntry) ? rawEntry : null;
        const autoSteer = entry ? normalizeManualAutoSteerInfo(entry.autoSteer) : null;
        const statusValid =
          entry &&
          (entry.status === "reserved_pre_send" ||
            entry.status === "rejected_pre_send" ||
            entry.status === "sent" ||
            entry.status === "unknown_after_send");
        if (
          !entry ||
          !statusValid ||
          typeof entry.requestId !== "string" ||
          entry.requestId !== key ||
          !parseStructuredRequestId(entry.requestId) ||
          typeof entry.hostId !== "string" ||
          !entry.hostId ||
          typeof entry.agentId !== "string" ||
          !entry.agentId ||
          (entry.parentAgentId !== null && typeof entry.parentAgentId !== "string") ||
          typeof entry.expectedTurnId !== "string" ||
          !entry.expectedTurnId ||
          (entry.issueKey !== null && typeof entry.issueKey !== "string") ||
          typeof entry.payloadHash !== "string" ||
          !entry.payloadHash ||
          typeof entry.code !== "string" ||
          typeof entry.message !== "string" ||
          (entry.executed !== null && typeof entry.executed !== "boolean") ||
          !autoSteer ||
          typeof entry.createdAtMs !== "number" ||
          !Number.isSafeInteger(entry.createdAtMs) ||
          entry.createdAtMs <= 0 ||
          typeof entry.updatedAt !== "number" ||
          !Number.isSafeInteger(entry.updatedAt) ||
          entry.updatedAt < 0
        ) {
          prunedCorruptManualSteer = true;
          const maybeCreated =
            entry && typeof entry.createdAtMs === "number" && Number.isSafeInteger(entry.createdAtMs) && entry.createdAtMs > 0
              ? entry.createdAtMs
              : 0;
          nextLastCorruptPrunedAtMs = Math.max(nextLastCorruptPrunedAtMs ?? 0, nowMs, maybeCreated);
          continue;
        }
        manualSteerRequests[key] = {
          requestId: entry.requestId,
          hostId: entry.hostId,
          agentId: entry.agentId,
          parentAgentId: entry.parentAgentId,
          expectedTurnId: entry.expectedTurnId,
          issueKey: entry.issueKey,
          payloadHash: entry.payloadHash,
          status: entry.status as SteerRequestStatus,
          code: entry.code,
          message: entry.message,
          executed: entry.executed,
          autoSteer,
          createdAtMs: entry.createdAtMs,
          updatedAt: entry.updatedAt,
        };
      }
      state.manualSteerRequests = manualSteerRequests;
    }
  }

  if (nextLastCorruptPrunedAtMs !== null) {
    state.lastCorruptPrunedAtMs = nextLastCorruptPrunedAtMs;
  } else if (parsed.lastCorruptPrunedAtMs === null) {
    state.lastCorruptPrunedAtMs = null;
  }

  return { state, prunedCorruptManualSteer };
}

// 原因：拆分底层无锁读取函数，绝不进入 stateWriteQueue 队列；业务背景：闭合 updateState 首写触发迁移时的队列自锁漏洞；影响范围：state.ts 读写核心。
export async function readStateFileUnlocked(
  filePath: string,
  nowMs = Date.now(),
): Promise<ReadStateFileResult & { prunedCorruptManualSteer?: boolean }> {
  try {
    const raw = await readFile(filePath, "utf8");
    if (!raw.trim()) {
      return { ok: false, reason: "corrupt" };
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: "corrupt" };
    }
    const normalized = normalizeParsedState(parsed as Record<string, unknown>, nowMs);
    if (!normalized) {
      return { ok: false, reason: "corrupt" };
    }
    return {
      ok: true,
      state: normalized.state,
      ...(normalized.prunedCorruptManualSteer ? { prunedCorruptManualSteer: true } : {}),
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return { ok: false, reason: "not_found", error };
    }
    if (code === "EACCES" || code === "EPERM") {
      return { ok: false, reason: "permission", error };
    }
    if (error instanceof SyntaxError) {
      return { ok: false, reason: "corrupt", error };
    }
    return { ok: false, reason: "io_error", error };
  }
}

// 原因：原子写入私有 state.json 并执行写后读取校验；业务背景：保证 0700/0600 权限且写后完整可读，校验失败立即报错清理临时文件；影响范围：持久化写入与迁移。
async function atomicWriteAndVerifyState(
  filePath: string,
  state: PersistedSessionDockState,
  verifyRead: (targetPath: string) => Promise<ReadStateFileResult> = readStateFileUnlocked,
): Promise<PersistedSessionDockState> {
  const dirPath = path.dirname(filePath);
  await ensurePrivateDir(dirPath);
  const compacted: PersistedSessionDockState = {
    version: 1,
    dispatchedChildren: pruneRecordMap(state.dispatchedChildren, MAX_STATE_ENTRIES),
    reportedTurns: pruneRecordMap(state.reportedTurns, MAX_STATE_ENTRIES),
  };
  if (state.autoSteerRecords && Object.keys(state.autoSteerRecords).length > 0) {
    compacted.autoSteerRecords = pruneRecordMap(state.autoSteerRecords, MAX_STATE_ENTRIES);
  }
  // 原因：写盘时保留手动 Steer 账本元数据与请求映射，并按只淘汰终态策略维持 <= 64 条有界容量；业务背景：防止旧版写盘白名单漏拷新字段；影响范围：atomicWriteAndVerifyState。
  if (state.ledgerVersion !== undefined) {
    compacted.ledgerVersion = state.ledgerVersion;
  }
  if (state.ledgerEpoch !== undefined) {
    compacted.ledgerEpoch = state.ledgerEpoch;
  }
  if (state.ledgerInitializedAtMs !== undefined) {
    compacted.ledgerInitializedAtMs = state.ledgerInitializedAtMs;
  }
  if (state.oldestRetainedCreatedAtMs !== undefined) {
    compacted.oldestRetainedCreatedAtMs = state.oldestRetainedCreatedAtMs;
  }
  if (state.lastCorruptPrunedAtMs !== undefined) {
    compacted.lastCorruptPrunedAtMs = state.lastCorruptPrunedAtMs;
  }
  if (state.manualSteerRequests !== undefined) {
    const pruned = compactManualSteerLedger(
      state.manualSteerRequests,
      compacted.oldestRetainedCreatedAtMs ?? null,
      MANUAL_STEER_LEDGER_MAX_ENTRIES,
    );
    compacted.manualSteerRequests = pruned.requests;
    if (pruned.oldestRetainedCreatedAtMs !== null || compacted.oldestRetainedCreatedAtMs === null) {
      compacted.oldestRetainedCreatedAtMs = pruned.oldestRetainedCreatedAtMs;
    }
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await writePrivateFile(tmpPath, `${JSON.stringify(compacted, null, 2)}\n`);
    await rename(tmpPath, filePath);
    await chmod(filePath, 0o600).catch(() => undefined);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
  const verified = await verifyRead(filePath);
  if (!verified.ok) {
    throw new Error(`[session-dock] 写入后读取校验失败 (${verified.reason}): ${filePath}`);
  }
  return compacted;
}

// 原因：提供正反向切换前环境核查工具；业务背景：防止生产或守护脚本误设 PERSONAL_CORE_SUBAGENT_DOCK_STATE 指向旧备份；影响范围：迁移与回滚门禁。
export function checkMigrationEnvPrecondition(
  env: Readonly<Record<string, string | undefined>> = process.env,
): MigrationEnvCheckResult {
  const value = env.PERSONAL_CORE_SUBAGENT_DOCK_STATE?.trim() ?? "";
  if (value) {
    return {
      ok: false,
      envVar: "PERSONAL_CORE_SUBAGENT_DOCK_STATE",
      value,
      message: `检测到生产/切换环境中设置了 PERSONAL_CORE_SUBAGENT_DOCK_STATE=${value}，请清除后再执行切换或回滚`,
    };
  }
  return { ok: true };
}

// 原因：合并两份状态快照的映射并集（primary 优先覆盖同名键，保留各自独有历史条目）；业务背景：支撑正反向唯一写者交接不丢数据；影响范围：迁移与回滚工具。
export function mergeDockStates(
  primary: PersistedSessionDockState,
  secondary: PersistedSessionDockState,
): PersistedSessionDockState {
  const mergedAutoSteer =
    primary.autoSteerRecords || secondary.autoSteerRecords
      ? {
          ...(secondary.autoSteerRecords ?? {}),
          ...(primary.autoSteerRecords ?? {}),
        }
      : undefined;
  const mergedManualRequests =
    primary.manualSteerRequests || secondary.manualSteerRequests
      ? {
          ...(secondary.manualSteerRequests ?? {}),
          ...(primary.manualSteerRequests ?? {}),
        }
      : undefined;
  const ledgerEpoch = primary.ledgerEpoch ?? secondary.ledgerEpoch;
  const ledgerInitializedAtMs = primary.ledgerInitializedAtMs ?? secondary.ledgerInitializedAtMs;
  const oldestRetainedCreatedAtMs =
    primary.oldestRetainedCreatedAtMs !== undefined
      ? primary.oldestRetainedCreatedAtMs
      : secondary.oldestRetainedCreatedAtMs;
  const lastCorruptPrunedAtMs =
    primary.lastCorruptPrunedAtMs !== undefined
      ? primary.lastCorruptPrunedAtMs
      : secondary.lastCorruptPrunedAtMs;
  return {
    version: 1,
    dispatchedChildren: {
      ...secondary.dispatchedChildren,
      ...primary.dispatchedChildren,
    },
    reportedTurns: {
      ...secondary.reportedTurns,
      ...primary.reportedTurns,
    },
    ...(mergedAutoSteer ? { autoSteerRecords: mergedAutoSteer } : {}),
    ...(primary.ledgerVersion || secondary.ledgerVersion ? { ledgerVersion: 1 as const } : {}),
    ...(ledgerEpoch ? { ledgerEpoch } : {}),
    ...(ledgerInitializedAtMs !== undefined ? { ledgerInitializedAtMs } : {}),
    ...(oldestRetainedCreatedAtMs !== undefined ? { oldestRetainedCreatedAtMs } : {}),
    ...(lastCorruptPrunedAtMs !== undefined ? { lastCorruptPrunedAtMs } : {}),
    ...(mergedManualRequests ? { manualSteerRequests: mergedManualRequests } : {}),
  };
}

// 原因：实现唯一写者正反向交接迁移工具（校验环境 -> 并集合并原子写目标 -> 写后读验 -> 仅验真后归档来源）；业务背景：闭合 RISK-SD001-01 交接中断丢数据风险；影响范围：升级/回滚/再升级。
export async function handoffMigrateStateFile(options: {
  sourcePath: string;
  targetPath: string;
  archiveSourceAs?: string;
  env?: Readonly<Record<string, string | undefined>>;
  verifyRead?: (targetPath: string) => Promise<ReadStateFileResult>;
}): Promise<{ ok: true; state: PersistedSessionDockState } | { ok: false; message: string; error?: unknown }> {
  const envCheck = checkMigrationEnvPrecondition(options.env ?? process.env);
  if (!envCheck.ok) {
    return { ok: false, message: envCheck.message };
  }
  const sourceRes = await readStateFileUnlocked(options.sourcePath);
  if (!sourceRes.ok) {
    return { ok: false, message: `读取来源状态失败 (${sourceRes.reason}): ${options.sourcePath}`, error: sourceRes.error };
  }
  const targetRes = await readStateFileUnlocked(options.targetPath);
  if (!targetRes.ok && targetRes.reason !== "not_found") {
    return { ok: false, message: `读取目标状态失败 (${targetRes.reason}): ${options.targetPath}`, error: targetRes.error };
  }
  const merged = targetRes.ok ? mergeDockStates(sourceRes.state, targetRes.state) : sourceRes.state;
  try {
    const written = await atomicWriteAndVerifyState(options.targetPath, merged, options.verifyRead);
    if (options.archiveSourceAs) {
      await rename(options.sourcePath, options.archiveSourceAs);
    }
    return { ok: true, state: written };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error), error };
  }
}

export function buildTurnReportKey(childAgentId: string, turnId: string): string {
  return `${childAgentId}:${turnId}`;
}

// 原因：定义 StateStore 可选构造配置（支持注入旧目录、时钟、日志与读后验真桩）；业务背景：便于测试隔离且绝不污染真实 ~/.paseo/plugin-data；影响范围：SessionDockStateStore。
export interface SessionDockStateStoreOptions {
  legacyBaseDir?: string;
  now?: () => number;
  logger?: Pick<Console, "info" | "warn" | "error">;
  verifyReadAfterWrite?: (filePath: string) => Promise<ReadStateFileResult>;
}

// 原因：定义原子预占结果联合类型；业务背景：在 stateWriteQueue 锁内一次完成重放、冲突、过期、满额与预占判定；影响范围：reserveManualSteerRequest 与 triggerManualSteer。
export type ReserveManualSteerResult =
  | {
      action: "reserved";
      record: ManualSteerRequestRecord;
      state: PersistedSessionDockState;
      metadata: ManualSteerLedgerMetadata;
    }
  | {
      action: "replay";
      existing: ManualSteerRequestRecord;
      metadata: ManualSteerLedgerMetadata;
    }
  | {
      action: "conflict";
      existing: ManualSteerRequestRecord;
      metadata: ManualSteerLedgerMetadata;
    }
  | {
      action: "expired_or_unknown";
      metadata: ManualSteerLedgerMetadata;
    }
  | {
      action: "full_in_flight";
      metadata: ManualSteerLedgerMetadata;
    }
  | {
      action: "cooldown_rejected";
      retryAfterMs: number;
      record: ManualSteerRequestRecord;
      state: PersistedSessionDockState;
      metadata: ManualSteerLedgerMetadata;
    };

/**
 * 管理单子 Agent 内存串行锁与 `$PASEO_HOME/plugin-data/session-dock/state.json` 原子持久化去重及自动 Steer 护栏状态。
 */
export class SessionDockStateStore {
  readonly baseDir: string;
  readonly stateFilePath: string;
  readonly legacyStateFilePath: string | null;
  private readonly now: () => number;
  private readonly logger: Pick<Console, "info" | "warn" | "error">;
  private readonly verifyReadAfterWrite?: (filePath: string) => Promise<ReadStateFileResult>;
  private readonly childQueues = new Map<string, Promise<void>>();
  private stateWriteQueue: Promise<void> = Promise.resolve();

  constructor(baseDir?: string, options?: SessionDockStateStoreOptions) {
    this.baseDir = resolvePluginDataDir(baseDir);
    this.stateFilePath = path.join(this.baseDir, "state.json");
    // 原因：仅在生产默认路径或显式传入 legacyBaseDir 时启用旧目录迁移；业务背景：防止指定 tmpDir 的普通单测意外读取宿主机真实 ~/.paseo 数据；影响范围：legacyStateFilePath。
    this.legacyStateFilePath = options?.legacyBaseDir
      ? path.join(options.legacyBaseDir, "state.json")
      : baseDir
        ? null
        : path.join(resolveLegacyPluginDataDir(), "state.json");
    this.now = options?.now ?? (() => Date.now());
    this.logger = options?.logger ?? console;
    this.verifyReadAfterWrite = options?.verifyReadAfterWrite;
  }

  /**
   * 对同一 childAgentId 的 hook 处理严格串行化，防止并发回调绕过去重检查。
   */
  async withChildLock<T>(childAgentId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.childQueues.get(childAgentId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.childQueues.set(childAgentId, chained);

    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.childQueues.get(childAgentId) === chained) {
        this.childQueues.delete(childAgentId);
      }
    }
  }

  // 原因：在 stateWriteQueue 锁内执行无锁幂等迁移（仅目标不存在且旧备份合法时拷贝并保留旧文件）；业务背景：消除自锁与损坏覆写风险；影响范围：readState/updateState。
  private async ensureMigratedUnlocked(nowMs = this.now()): Promise<
    { ok: true } | { ok: false; reason: "corrupt" | "permission" | "io_error"; error?: unknown }
  > {
    const targetRes = await readStateFileUnlocked(this.stateFilePath, nowMs);
    if (targetRes.ok) {
      return { ok: true };
    }
    if (targetRes.reason !== "not_found") {
      this.logger.warn(
        `[session-dock] 读取目标状态异常 (${targetRes.reason})，已拒绝覆盖原文件: ${this.stateFilePath}`,
      );
      return { ok: false, reason: targetRes.reason, error: targetRes.error };
    }

    if (!this.legacyStateFilePath) {
      return { ok: true };
    }
    const legacyRes = await readStateFileUnlocked(this.legacyStateFilePath, nowMs);
    if (legacyRes.ok) {
      // 原因：二次复查目标仍不存在后原子拷贝旧态（保留旧文件作只读备份）；业务背景：幂等防重；影响范围：迁移写入。
      const recheck = await readStateFileUnlocked(this.stateFilePath, nowMs);
      if (recheck.ok) {
        return { ok: true };
      }
      if (recheck.reason !== "not_found") {
        return { ok: false, reason: recheck.reason, error: recheck.error };
      }
      await atomicWriteAndVerifyState(this.stateFilePath, legacyRes.state, (targetPath) =>
        this.verifyReadAfterWrite ? this.verifyReadAfterWrite(targetPath) : readStateFileUnlocked(targetPath, nowMs),
      );
      return { ok: true };
    }

    if (legacyRes.reason === "not_found") {
      return { ok: true };
    }

    this.logger.warn(
      `[session-dock] 读取旧版状态异常 (${legacyRes.reason})，拒绝写入空状态覆盖历史: ${this.legacyStateFilePath}`,
    );
    return { ok: false, reason: legacyRes.reason, error: legacyRes.error };
  }

  async readState(): Promise<PersistedSessionDockState> {
    let result = createEmptyState();
    const nowMs = this.now();
    // 原因：通过队列化确保与并发写严格串行并先执行无锁幂等迁移；业务背景：消除首读与首写并发迁移竞态；影响范围：readState。
    const run = this.stateWriteQueue.then(async () => {
      const mig = await this.ensureMigratedUnlocked(nowMs);
      if (!mig.ok) {
        result = createEmptyState();
        return;
      }
      const currentRes = await readStateFileUnlocked(this.stateFilePath, nowMs);
      if (currentRes.ok) {
        result = currentRes.state;
        return;
      }
      if (currentRes.reason !== "not_found") {
        this.logger.warn(`[session-dock] 读取状态失败 (${currentRes.reason})，已降级返回空态只读视图`);
      }
      result = createEmptyState();
    });
    this.stateWriteQueue = run.catch(() => undefined);
    await run;
    return result;
  }

  async updateState(
    updater: (state: PersistedSessionDockState) => PersistedSessionDockState,
  ): Promise<PersistedSessionDockState> {
    let nextState = createEmptyState();
    const nowMs = this.now();
    const run = this.stateWriteQueue.then(async () => {
      // 原因：在队列锁内直接调 ensureMigratedUnlocked 与 readStateFileUnlocked，绝不自调 readState()；业务背景：彻底根治队列自锁；影响范围：updateState。
      const mig = await this.ensureMigratedUnlocked(nowMs);
      if (!mig.ok) {
        throw new Error(`[session-dock] 状态文件异常 (${mig.reason})，已阻止盲写覆盖既有历史`);
      }
      const currentRes = await readStateFileUnlocked(this.stateFilePath, nowMs);
      if (!currentRes.ok && currentRes.reason !== "not_found") {
        this.logger.error(`[session-dock] 读取现有状态失败 (${currentRes.reason})，拒绝写入覆盖`);
        throw new Error(`[session-dock] 状态文件异常 (${currentRes.reason})，已阻止盲写覆盖既有历史`);
      }
      const current = currentRes.ok ? currentRes.state : createEmptyState();
      const updated = updater(current);
      // 原因：若仅因局部损坏账本剔除而产生净清理且 updater 返回同一引用，也须落盘持久化剔除结果与 lastCorruptPrunedAtMs；业务背景：防止重启后损坏条目复活；影响范围：updateState。
      if (updated === current && !(currentRes.ok && currentRes.prunedCorruptManualSteer)) {
        nextState = current;
        return;
      }
      nextState = await atomicWriteAndVerifyState(this.stateFilePath, updated, (targetPath) =>
        this.verifyReadAfterWrite ? this.verifyReadAfterWrite(targetPath) : readStateFileUnlocked(targetPath, nowMs),
      );
    });
    this.stateWriteQueue = run.catch(() => undefined);
    await run;
    return nextState;
  }

  async hasDispatchedTask(childAgentId: string): Promise<boolean> {
    const state = await this.readState();
    return Boolean(state.dispatchedChildren[childAgentId]);
  }

  async markDispatchedTask(childAgentId: string, parentAgentId: string, createdAt: string): Promise<void> {
    await this.updateState((state) => {
      // 原因：若同名 childAgentId 已有持久化 lastUsage 则予以保留；业务背景：避免重复标记派发记录时误覆盖已记录的 Token 用量；影响范围：markDispatchedTask。
      const existingUsage = state.dispatchedChildren[childAgentId]?.lastUsage;
      return {
        ...state,
        dispatchedChildren: {
          ...state.dispatchedChildren,
          [childAgentId]: {
            parentAgentId,
            createdAt,
            ...(existingUsage ? { lastUsage: existingUsage } : {}),
          },
        },
      };
    });
  }

  // 原因：提供只读查询单个子 Agent 持久化 Token 用量的方法；业务背景：供 session-dock.get-subagent-usage RPC 跨刷新兜底读取；影响范围：SessionDockStateStore。
  async getDispatchedChildUsage(childAgentId: string): Promise<PersistedTokenUsage | null> {
    const id = childAgentId.trim();
    if (!id) return null;
    const state = await this.readState();
    return state.dispatchedChildren[id]?.lastUsage ?? null;
  }

  // 原因：仅在已由 create.after 登记的 dispatchedChildren 条目上原子合并并持久化有效 Token 用量；业务背景：严禁从无到有补建条目污染身份判断，并保留原 parentAgentId 与 createdAt；影响范围：SessionDockStateStore。
  async recordDispatchedChildUsage(
    childAgentId: string,
    usage: SubagentUsageLike | null | undefined,
  ): Promise<boolean> {
    const id = childAgentId.trim();
    const validUsage = extractValidTokenUsage(usage);
    // 原因：空 ID 或无有效正数 Token 值时直接跳过写盘，避免无效 I/O 与覆写已有数据；业务背景：保护 state.json 干净与已有用量不被空值抹掉；影响范围：recordDispatchedChildUsage。
    if (!id || !validUsage) return false;
    let recorded = false;
    await this.updateState((state) => {
      const existing = state.dispatchedChildren[id];
      // 原因：若 childAgentId 不在 dispatchedChildren 中则直接 no-op 返回，保持 create.after 为唯一建项入口；业务背景：防止带 parentAgentId 的主控交接会话或未登记会话被误写入 dispatchedChildren；影响范围：recordDispatchedChildUsage。
      if (!existing) {
        return state;
      }
      const mergedUsage = mergeTokenUsage(existing.lastUsage, validUsage);
      if (!mergedUsage) {
        return state;
      }
      recorded = true;
      return {
        ...state,
        dispatchedChildren: {
          ...state.dispatchedChildren,
          [id]: {
            // 原因：更新已有条目时严格保留原有 parentAgentId 与 createdAt；业务背景：确保派发归属与创建时间不被后续用量钩子篡改；影响范围：recordDispatchedChildUsage。
            parentAgentId: existing.parentAgentId,
            createdAt: existing.createdAt,
            lastUsage: mergedUsage,
          },
        },
      };
    });
    return recorded;
  }

  async hasReportedTurn(childAgentId: string, turnId: string): Promise<boolean> {
    const state = await this.readState();
    return Boolean(state.reportedTurns[buildTurnReportKey(childAgentId, turnId)]);
  }

  async markReportedTurn(
    childAgentId: string,
    turnId: string,
    record: ReportedTurnRecord,
  ): Promise<void> {
    const key = buildTurnReportKey(childAgentId, turnId);
    await this.updateState((state) => ({
      ...state,
      reportedTurns: {
        ...state.reportedTurns,
        [key]: record,
      },
    }));
  }

  // 原因：提供自动 Steer 护栏记录的原子更新接口；业务背景：供 auto-steer 在发前写 inflight、发后写 sent/failed；影响范围：autoSteerRecords。
  async updateAutoSteerRecord(
    agentId: string,
    recordOrUpdater: AutoSteerRecord | ((prev: AutoSteerRecord | undefined) => AutoSteerRecord),
  ): Promise<AutoSteerRecord> {
    let saved!: AutoSteerRecord;
    await this.updateState((state) => {
      const prev = state.autoSteerRecords?.[agentId];
      saved = typeof recordOrUpdater === "function" ? recordOrUpdater(prev) : recordOrUpdater;
      return {
        ...state,
        autoSteerRecords: {
          ...(state.autoSteerRecords ?? {}),
          [agentId]: saved,
        },
      };
    });
    return saved;
  }

  // 原因：确保 state.json 具备合法的账本代次 ledgerEpoch、初始化水位及映射对象，缺失或损坏时在写队列内原子重建新 epoch（CR P1-4）；业务背景：SP-01 账本重建后隔离旧代次键；影响范围：get-hud-state、get-steer-request-status、reserveManualSteerRequest。
  async ensureManualSteerLedger(nowMs = this.now()): Promise<{
    state: PersistedSessionDockState;
    metadata: ManualSteerLedgerMetadata;
  }> {
    const state = await this.updateState((current) => {
      const hasValidEpoch = Boolean(current.ledgerEpoch && LEDGER_EPOCH_RE.test(current.ledgerEpoch));
      const hasValidInit =
        typeof current.ledgerInitializedAtMs === "number" &&
        Number.isSafeInteger(current.ledgerInitializedAtMs) &&
        current.ledgerInitializedAtMs >= 0;
      const hasValidRequests = isPlainRecord(current.manualSteerRequests);
      const needRebuild =
        !hasValidEpoch ||
        !hasValidInit ||
        current.ledgerVersion !== MANUAL_STEER_LEDGER_VERSION ||
        !hasValidRequests;
      if (!needRebuild) {
        return current;
      }
      return {
        ...current,
        ledgerVersion: MANUAL_STEER_LEDGER_VERSION,
        ledgerEpoch: generateLedgerEpoch(),
        ledgerInitializedAtMs: nowMs,
        oldestRetainedCreatedAtMs: null,
        lastCorruptPrunedAtMs:
          current.lastCorruptPrunedAtMs !== undefined ? current.lastCorruptPrunedAtMs : null,
        manualSteerRequests: {},
      };
    });
    return {
      state,
      metadata: {
        ledgerVersion: 1,
        ledgerEpoch: state.ledgerEpoch!,
        ledgerInitializedAtMs: state.ledgerInitializedAtMs!,
        oldestRetainedCreatedAtMs: state.oldestRetainedCreatedAtMs ?? null,
        lastCorruptPrunedAtMs: state.lastCorruptPrunedAtMs ?? null,
      },
    };
  }

  // 原因：在 stateWriteQueue 内原子完成手动 Steer 账本重放、4 元组冲突、代次/水位/时钟检验、只淘汰终态与发前预占 reserved_pre_send；业务背景：DEC-MOB001-session-dock-04；影响范围：triggerManualSteer。
  async reserveManualSteerRequest(params: {
    requestId: string;
    hostId: string;
    agentId: string;
    parentAgentId: string | null;
    expectedTurnId: string;
    issueKey: string | null;
    payloadHash: string;
    cooldownMs?: number;
    nowMs?: number;
    buildAutoSteerSnapshot: (state: PersistedSessionDockState) => AutoSteerInfo;
  }): Promise<ReserveManualSteerResult> {
    const nowMs = params.nowMs ?? this.now();
    let outcome!: ReserveManualSteerResult;

    await this.updateState((current) => {
      const hasValidEpoch = Boolean(current.ledgerEpoch && LEDGER_EPOCH_RE.test(current.ledgerEpoch));
      const hasValidInit =
        typeof current.ledgerInitializedAtMs === "number" &&
        Number.isSafeInteger(current.ledgerInitializedAtMs) &&
        current.ledgerInitializedAtMs >= 0;
      const hasValidRequests = isPlainRecord(current.manualSteerRequests);
      // 原因：账本任一元数据缺失或 manualSteerRequests 映射丢失时统一在写队列内重建新 epoch 与空映射（CR P1-4）；业务背景：防止缺失映射后复用旧 epoch；影响范围：reserveManualSteerRequest。
      const needRebuild =
        !hasValidEpoch ||
        !hasValidInit ||
        current.ledgerVersion !== MANUAL_STEER_LEDGER_VERSION ||
        !hasValidRequests;

      const ledgerEpoch = needRebuild ? generateLedgerEpoch() : current.ledgerEpoch!;
      const ledgerInitializedAtMs = needRebuild ? nowMs : current.ledgerInitializedAtMs!;
      const oldestRetainedCreatedAtMs = needRebuild
        ? null
        : current.oldestRetainedCreatedAtMs !== undefined
          ? current.oldestRetainedCreatedAtMs
          : null;
      const lastCorruptPrunedAtMs =
        current.lastCorruptPrunedAtMs !== undefined ? current.lastCorruptPrunedAtMs : null;
      const currentRequests = needRebuild ? {} : current.manualSteerRequests!;

      const baseInitializedState: PersistedSessionDockState = needRebuild
        ? {
            ...current,
            ledgerVersion: MANUAL_STEER_LEDGER_VERSION,
            ledgerEpoch,
            ledgerInitializedAtMs,
            oldestRetainedCreatedAtMs,
            lastCorruptPrunedAtMs,
            manualSteerRequests: currentRequests,
          }
        : current;

      const metadata: ManualSteerLedgerMetadata = {
        ledgerVersion: 1,
        ledgerEpoch,
        ledgerInitializedAtMs,
        oldestRetainedCreatedAtMs,
        lastCorruptPrunedAtMs,
      };

      const existing = currentRequests[params.requestId];
      if (existing) {
        if (
          existing.hostId !== params.hostId ||
          existing.agentId !== params.agentId ||
          existing.expectedTurnId !== params.expectedTurnId ||
          existing.payloadHash !== params.payloadHash
        ) {
          outcome = { action: "conflict", existing, metadata };
          return baseInitializedState;
        }
        outcome = { action: "replay", existing, metadata };
        return baseInitializedState;
      }

      const parsed = parseStructuredRequestId(params.requestId);
      if (
        !parsed ||
        parsed.epoch !== ledgerEpoch ||
        parsed.createdAtMs <= ledgerInitializedAtMs ||
        parsed.createdAtMs > nowMs + MAX_CLIENT_CLOCK_SKEW_MS ||
        (oldestRetainedCreatedAtMs !== null && parsed.createdAtMs <= oldestRetainedCreatedAtMs) ||
        (lastCorruptPrunedAtMs !== null && parsed.createdAtMs <= lastCorruptPrunedAtMs)
      ) {
        outcome = { action: "expired_or_unknown", metadata };
        return baseInitializedState;
      }

      // 原因：64 条容量上限仅允许淘汰最旧终态记录并单调推进 oldestRetainedCreatedAtMs，严禁淘汰任何在途 reserved_pre_send；业务背景：TC-MOB001-SD-08 行 B/E；影响范围：reserveManualSteerRequest。
      let workingRequests = currentRequests;
      let nextOldest = oldestRetainedCreatedAtMs;
      if (Object.keys(workingRequests).length >= MANUAL_STEER_LEDGER_MAX_ENTRIES) {
        const compacted = compactManualSteerLedger(
          workingRequests,
          nextOldest,
          MANUAL_STEER_LEDGER_MAX_ENTRIES - 1,
        );
        if (Object.keys(compacted.requests).length >= MANUAL_STEER_LEDGER_MAX_ENTRIES) {
          outcome = { action: "full_in_flight", metadata };
          return baseInitializedState;
        }
        workingRequests = compacted.requests;
        nextOldest = compacted.oldestRetainedCreatedAtMs;
      }

      // 原因：在 stateWriteQueue 同一事务内串行核验同目标（agentId + expectedTurnId）最近非拒发手动 Steer 与自动 Steer 冷却窗口（CR P1-7）；业务背景：防止客户端清锁或重进后换新键在冷却期内绕过服务端冷却拦截；影响范围：reserveManualSteerRequest。
      const cooldownMs =
        typeof params.cooldownMs === "number" && Number.isFinite(params.cooldownMs) && params.cooldownMs > 0
          ? params.cooldownMs
          : 0;
      if (cooldownMs > 0) {
        let latestSteerAtMs: number | null = null;
        for (const rec of Object.values(currentRequests)) {
          if (
            rec.agentId === params.agentId &&
            rec.expectedTurnId === params.expectedTurnId &&
            rec.status !== "rejected_pre_send"
          ) {
            latestSteerAtMs =
              latestSteerAtMs === null ? rec.updatedAt : Math.max(latestSteerAtMs, rec.updatedAt);
          }
        }
        const autoRec = current.autoSteerRecords?.[params.agentId];
        if (autoRec && autoRec.turnId === params.expectedTurnId && autoRec.status !== "failed") {
          const autoAt = Math.max(autoRec.lastAttemptAt, autoRec.lastSteerAt);
          if (autoAt > 0) {
            latestSteerAtMs =
              latestSteerAtMs === null ? autoAt : Math.max(latestSteerAtMs, autoAt);
          }
        }
        if (latestSteerAtMs !== null && nowMs - latestSteerAtMs < cooldownMs) {
          // 原因：计算并返回剩余冷却毫秒数（至少 1ms），供客户端在同回合原告警冷却到期后恢复可发（Plan A 项 1）；影响范围：reserveManualSteerRequest。
          const retryAfterMs = Math.max(1, Math.ceil(cooldownMs - (nowMs - latestSteerAtMs)));
          const remainSec = Math.max(1, Math.ceil(retryAfterMs / 1000));
          const inferredParentId =
            params.parentAgentId ?? current.dispatchedChildren[params.agentId]?.parentAgentId ?? null;
          const autoSteerSnapshot = params.buildAutoSteerSnapshot(current);
          const rejectedRecord: ManualSteerRequestRecord = {
            requestId: params.requestId,
            hostId: params.hostId,
            agentId: params.agentId,
            parentAgentId: inferredParentId,
            expectedTurnId: params.expectedTurnId,
            issueKey: params.issueKey,
            payloadHash: params.payloadHash,
            status: "rejected_pre_send",
            code: "NO_ACTIVE_ISSUE",
            message: `当前目标同回合处于 Steer 冷却期内（剩余约 ${remainSec}s），暂不允许重复纠偏`,
            executed: false,
            autoSteer: autoSteerSnapshot,
            createdAtMs: parsed.createdAtMs,
            updatedAt: nowMs,
          };
          const nextMetadata: ManualSteerLedgerMetadata = {
            ledgerVersion: 1,
            ledgerEpoch,
            ledgerInitializedAtMs,
            oldestRetainedCreatedAtMs: nextOldest,
            lastCorruptPrunedAtMs,
          };
          const nextState: PersistedSessionDockState = {
            ...baseInitializedState,
            oldestRetainedCreatedAtMs: nextOldest,
            manualSteerRequests: {
              ...workingRequests,
              [params.requestId]: rejectedRecord,
            },
          };
          outcome = {
            action: "cooldown_rejected",
            retryAfterMs,
            record: rejectedRecord,
            state: nextState,
            metadata: nextMetadata,
          };
          return nextState;
        }
      }

      const inferredParentId =
        params.parentAgentId ?? current.dispatchedChildren[params.agentId]?.parentAgentId ?? null;
      const autoSteerSnapshot = params.buildAutoSteerSnapshot(current);
      const record: ManualSteerRequestRecord = {
        requestId: params.requestId,
        hostId: params.hostId,
        agentId: params.agentId,
        parentAgentId: inferredParentId,
        expectedTurnId: params.expectedTurnId,
        issueKey: params.issueKey,
        payloadHash: params.payloadHash,
        status: "reserved_pre_send",
        code: "SEND_IN_PROGRESS",
        message: "该纠偏请求正在处理中，请稍后刷新核对状态",
        executed: null,
        autoSteer: autoSteerSnapshot,
        createdAtMs: parsed.createdAtMs,
        updatedAt: nowMs,
      };

      const nextMetadata: ManualSteerLedgerMetadata = {
        ledgerVersion: 1,
        ledgerEpoch,
        ledgerInitializedAtMs,
        oldestRetainedCreatedAtMs: nextOldest,
        lastCorruptPrunedAtMs,
      };
      const nextState: PersistedSessionDockState = {
        ...baseInitializedState,
        oldestRetainedCreatedAtMs: nextOldest,
        manualSteerRequests: {
          ...workingRequests,
          [params.requestId]: record,
        },
      };
      outcome = { action: "reserved", record, state: nextState, metadata: nextMetadata };
      return nextState;
    });

    return outcome;
  }

  // 原因：在 stateWriteQueue 内更新手动 Steer 账本记录终态（rejected_pre_send / sent / unknown_after_send）；业务背景：保证原子持久化并保留其余账本水位；影响范围：triggerManualSteer。
  async finalizeManualSteerRequest(
    requestId: string,
    update: {
      status: Exclude<SteerRequestStatus, "reserved_pre_send">;
      code: string;
      message: string;
      executed: boolean | null;
      parentAgentId?: string | null;
      autoSteer: AutoSteerInfo;
      nowMs?: number;
    },
  ): Promise<ManualSteerRequestRecord | null> {
    const nowMs = update.nowMs ?? this.now();
    let updatedRecord: ManualSteerRequestRecord | null = null;
    await this.updateState((current) => {
      const existing = current.manualSteerRequests?.[requestId];
      if (!existing) {
        return current;
      }
      updatedRecord = {
        ...existing,
        ...(update.parentAgentId !== undefined ? { parentAgentId: update.parentAgentId } : {}),
        status: update.status,
        code: update.code,
        message: update.message,
        executed: update.executed,
        autoSteer: update.autoSteer,
        updatedAt: nowMs,
      };
      return {
        ...current,
        manualSteerRequests: {
          ...(current.manualSteerRequests ?? {}),
          [requestId]: updatedRecord,
        },
      };
    });
    return updatedRecord;
  }
}

// 原因：保留旧类名导出别名（同时导出类型与值）以兼容原有 hooks.ts 与 1621 行单测导入；业务背景：平滑迁移零破坏；影响范围：既有引用方。
export type SubagentDockStateStore = SessionDockStateStore;
export const SubagentDockStateStore = SessionDockStateStore;
