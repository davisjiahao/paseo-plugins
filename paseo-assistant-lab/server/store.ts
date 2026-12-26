import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  auditEntrySchema,
  continuableMatterSchema,
  focusedTargetSchema,
  matterAuthorizationSchema,
  matterRecordSchema,
  normalizedSignalSchema,
  operationIdempotencyRecordSchema,
  pendingDeliveryIntentSchema,
  reminderIdempotencyRecordSchema,
  sessionBindingSchema,
  standingRuleSchema,
  v1MatterStateSchema,
  type AuditEntry,
  type ContinuableMatter,
  type FocusedTarget,
  type MatterAuthorization,
  type MatterRecord,
  type NormalizedSignal,
  type OperationIdempotencyRecord,
  type PendingDeliveryIntent,
  type ReminderIdempotencyRecord,
  type SessionBinding,
  type StandingRule,
  type V1MatterState,
} from "../shared/types";

const persistedStateSchema = z.object({
  version: z.literal(1).default(1),
  hostId: z.string().min(1).nullable().default(null),
  enabled: z.boolean().default(false),
  notificationsEnabled: z.boolean().default(true),
  bindingGeneration: z.number().int().nonnegative().default(0),
  authRevision: z.number().int().nonnegative().default(0),
  focusSeq: z.number().int().nonnegative().default(0),
  binding: sessionBindingSchema.nullable().default(null),
  matters: z.record(z.string(), matterRecordSchema).default({}),
  continuableMatters: z.record(z.string(), continuableMatterSchema).default({}),
  authorizations: z.record(z.string(), matterAuthorizationSchema).default({}),
  deliveredKeys: z.array(z.string()).default([]),
  pendingDeliveries: z.record(z.string(), pendingDeliveryIntentSchema).default({}),
  focusedTarget: focusedTargetSchema.nullable().default(null),
  consumedFocusIds: z.array(z.string()).default([]),
  auditLog: z.array(auditEntrySchema).default([]),
  sourceCursors: z.record(z.string(), z.string()).default({}),
  ingestedSignals: z.record(z.string(), z.array(normalizedSignalSchema)).default({}),
  v1Matters: z.record(z.string(), v1MatterStateSchema).default({}),
  operationIdempotency: z.record(z.string(), operationIdempotencyRecordSchema).default({}),
  reminderIdempotency: z.record(z.string(), reminderIdempotencyRecordSchema).default({}),
  standingRules: z.record(z.string(), standingRuleSchema).default({}),
});

export type PersistedLabState = z.infer<typeof persistedStateSchema>;

/** 持久化文件损坏或校验失败时显式抛出的错误（严禁静默当作空状态覆盖） */
export class StoreCorruptionError extends Error {
  readonly filePath: string;
  readonly causeDetail: string;

  constructor(filePath: string, causeDetail: string) {
    super(`余光实验持久化状态文件损坏或校验失败（${filePath}）：${causeDetail}`);
    this.name = "StoreCorruptionError";
    this.filePath = filePath;
    this.causeDetail = causeDetail;
  }
}

export function createEmptyPersistedState(): PersistedLabState {
  return {
    version: 1,
    hostId: null,
    enabled: false,
    notificationsEnabled: true,
    bindingGeneration: 0,
    authRevision: 0,
    focusSeq: 0,
    binding: null,
    matters: {},
    continuableMatters: {},
    authorizations: {},
    deliveredKeys: [],
    pendingDeliveries: {},
    focusedTarget: null,
    consumedFocusIds: [],
    auditLog: [],
    sourceCursors: {},
    ingestedSignals: {},
    v1Matters: {},
    operationIdempotency: {},
    reminderIdempotency: {},
    standingRules: {},
  };
}

/** 判定路径是否指向或位于用户主目录 ~/.paseo 下，防止实验回落污染主环境 */
export function isMainPaseoHomePath(
  candidatePath: string,
  homeDir: string = os.homedir(),
): boolean {
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedMain = path.resolve(path.join(homeDir, ".paseo"));
  return (
    resolvedCandidate === resolvedMain ||
    resolvedCandidate.startsWith(`${resolvedMain}${path.sep}`)
  );
}

/** 校验当前环境是否显式配置了独立隔离存储目录（且绝不指向主 ~/.paseo） */
export function hasExplicitIsolatedStorage(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): boolean {
  const dataDir = env.PASEO_ASSISTANT_LAB_DATA_DIR?.trim();
  if (dataDir) {
    return !isMainPaseoHomePath(dataDir, homeDir);
  }
  const paseoHome = env.PASEO_HOME?.trim();
  if (paseoHome) {
    return !isMainPaseoHomePath(paseoHome, homeDir);
  }
  return false;
}

/**
 * 解析持久化文件路径：优先使用隔离实验环境变量 PASEO_ASSISTANT_LAB_DATA_DIR，
 * 其次使用隔离 daemon 的 PASEO_HOME/plugin-data/paseo-assistant-lab/state.json；
 * 拒绝回落到用户主 ~/.paseo。
 */
export function resolveDefaultStateFilePath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const overrideDir = env.PASEO_ASSISTANT_LAB_DATA_DIR?.trim();
  if (overrideDir) {
    if (isMainPaseoHomePath(overrideDir, homeDir)) {
      throw new Error(
        `拒绝使用主环境路径作为 PASEO_ASSISTANT_LAB_DATA_DIR：${overrideDir}`,
      );
    }
    return path.join(overrideDir, "state.json");
  }
  const paseoHome = env.PASEO_HOME?.trim();
  if (paseoHome && !isMainPaseoHomePath(paseoHome, homeDir)) {
    return path.join(paseoHome, "plugin-data", "paseo-assistant-lab", "state.json");
  }
  return path.join(os.tmpdir(), "paseo-assistant-lab", "state.json");
}

export class AssistantLabStore {
  private readonly filePath: string;
  private state: PersistedLabState;

  constructor(filePath: string = resolveDefaultStateFilePath()) {
    this.filePath = filePath;
    this.state = this.loadFromDisk();
  }

  getFilePath(): string {
    return this.filePath;
  }

  snapshot(): PersistedLabState {
    return structuredClone(this.state);
  }

  /**
   * 原子持久化更新：严格先原子写盘成功（tmp -> rename），成功后再替换内存状态；
   * 若写盘失败则抛出异常并保持内存状态不变。
   */
  update(mutator: (draft: PersistedLabState) => void): PersistedLabState {
    const next = structuredClone(this.state);
    mutator(next);
    // 审计日志仅保留最近 100 条，防止持久化文件无限增长
    if (next.auditLog.length > 100) {
      next.auditLog = next.auditLog.slice(-100);
    }
    this.saveToDisk(next);
    this.state = next;
    return structuredClone(this.state);
  }

  private loadFromDisk(): PersistedLabState {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        return createEmptyPersistedState();
      }
      throw new StoreCorruptionError(
        this.filePath,
        err instanceof Error ? err.message : String(err),
      );
    }

    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (err) {
      throw new StoreCorruptionError(
        this.filePath,
        `JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const parsed = persistedStateSchema.safeParse(json);
    if (!parsed.success) {
      throw new StoreCorruptionError(
        this.filePath,
        `结构校验失败：${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      );
    }
    return parsed.data;
  }

  private saveToDisk(data: PersistedLabState): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // 忽略临时文件清理失败
      }
      throw err;
    }
  }
}

export type {
  AuditEntry,
  ContinuableMatter,
  FocusedTarget,
  MatterAuthorization,
  MatterRecord,
  NormalizedSignal,
  OperationIdempotencyRecord,
  PendingDeliveryIntent,
  ReminderIdempotencyRecord,
  SessionBinding,
  StandingRule,
  V1MatterState,
};
