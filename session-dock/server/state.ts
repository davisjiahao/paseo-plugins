import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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

// 原因：扩展持久化结构为统一会话状态坞结构并保留 version: 1 向后兼容；业务背景：兼容 personal_core_guard.py 读取；影响范围：服务端状态持久化。
export interface PersistedSessionDockState {
  version: 1;
  /** 已向父会话追加过派发卡的 childAgentId 索引，用于幂等防重。 */
  dispatchedChildren: Record<string, DispatchedChildRecord>;
  /** 已向父会话追加过完成汇报卡的 `${childAgentId}:${turnId}` 索引，用于幂等防重。 */
  reportedTurns: Record<string, ReportedTurnRecord>;
  // 原因：新增可选 autoSteerRecords 字段；业务背景：旧版 state.json 缺此字段时可零迁移直接兼容读取；影响范围：state.json 结构。
  autoSteerRecords?: Record<string, AutoSteerRecord>;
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

// 原因：规范化并严格校验已解析的 JSON 对象结构与内部字段类型；业务背景：防止类型损坏字段被误视为空态并在后续写回时覆盖历史（触发 corrupt 写隔离）；影响范围：readStateFileUnlocked。
function normalizeParsedState(parsed: Record<string, unknown>): PersistedSessionDockState | null {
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

  return state;
}

// 原因：拆分底层无锁读取函数，绝不进入 stateWriteQueue 队列；业务背景：闭合 updateState 首写触发迁移时的队列自锁漏洞；影响范围：state.ts 读写核心。
export async function readStateFileUnlocked(filePath: string): Promise<ReadStateFileResult> {
  try {
    const raw = await readFile(filePath, "utf8");
    if (!raw.trim()) {
      return { ok: false, reason: "corrupt" };
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: "corrupt" };
    }
    const normalized = normalizeParsedState(parsed as Record<string, unknown>);
    if (!normalized) {
      return { ok: false, reason: "corrupt" };
    }
    return { ok: true, state: normalized };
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

// 原因：定义 StateStore 可选构造配置（支持注入旧目录、日志与读后验真桩）；业务背景：便于测试隔离且绝不污染真实 ~/.paseo/plugin-data；影响范围：SessionDockStateStore。
export interface SessionDockStateStoreOptions {
  legacyBaseDir?: string;
  logger?: Pick<Console, "info" | "warn" | "error">;
  verifyReadAfterWrite?: (filePath: string) => Promise<ReadStateFileResult>;
}

/**
 * 管理单子 Agent 内存串行锁与 `$PASEO_HOME/plugin-data/session-dock/state.json` 原子持久化去重及自动 Steer 护栏状态。
 */
export class SessionDockStateStore {
  readonly baseDir: string;
  readonly stateFilePath: string;
  readonly legacyStateFilePath: string | null;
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
  private async ensureMigratedUnlocked(): Promise<
    { ok: true } | { ok: false; reason: "corrupt" | "permission" | "io_error"; error?: unknown }
  > {
    const targetRes = await readStateFileUnlocked(this.stateFilePath);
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
    const legacyRes = await readStateFileUnlocked(this.legacyStateFilePath);
    if (legacyRes.ok) {
      // 原因：二次复查目标仍不存在后原子拷贝旧态（保留旧文件作只读备份）；业务背景：幂等防重；影响范围：迁移写入。
      const recheck = await readStateFileUnlocked(this.stateFilePath);
      if (recheck.ok) {
        return { ok: true };
      }
      if (recheck.reason !== "not_found") {
        return { ok: false, reason: recheck.reason, error: recheck.error };
      }
      await atomicWriteAndVerifyState(this.stateFilePath, legacyRes.state, this.verifyReadAfterWrite);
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
    // 原因：通过队列化确保与并发写严格串行并先执行无锁幂等迁移；业务背景：消除首读与首写并发迁移竞态；影响范围：readState。
    const run = this.stateWriteQueue.then(async () => {
      const mig = await this.ensureMigratedUnlocked();
      if (!mig.ok) {
        result = createEmptyState();
        return;
      }
      const currentRes = await readStateFileUnlocked(this.stateFilePath);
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
    const run = this.stateWriteQueue.then(async () => {
      // 原因：在队列锁内直接调 ensureMigratedUnlocked 与 readStateFileUnlocked，绝不自调 readState()；业务背景：彻底根治队列自锁；影响范围：updateState。
      const mig = await this.ensureMigratedUnlocked();
      if (!mig.ok) {
        throw new Error(`[session-dock] 状态文件异常 (${mig.reason})，已阻止盲写覆盖既有历史`);
      }
      const currentRes = await readStateFileUnlocked(this.stateFilePath);
      if (!currentRes.ok && currentRes.reason !== "not_found") {
        this.logger.error(`[session-dock] 读取现有状态失败 (${currentRes.reason})，拒绝写入覆盖`);
        throw new Error(`[session-dock] 状态文件异常 (${currentRes.reason})，已阻止盲写覆盖既有历史`);
      }
      const current = currentRes.ok ? currentRes.state : createEmptyState();
      const updated = updater(current);
      // 原因：updater 返回同一引用表示无实际变更时跳过写盘；业务背景：防止未登记子会话在用量写入 no-op 时触发多余落盘；影响范围：updateState。
      if (updated === current) {
        nextState = current;
        return;
      }
      nextState = await atomicWriteAndVerifyState(this.stateFilePath, updated, this.verifyReadAfterWrite);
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
}

// 原因：保留旧类名导出别名（同时导出类型与值）以兼容原有 hooks.ts 与 1621 行单测导入；业务背景：平滑迁移零破坏；影响范围：既有引用方。
export type SubagentDockStateStore = SessionDockStateStore;
export const SubagentDockStateStore = SessionDockStateStore;
