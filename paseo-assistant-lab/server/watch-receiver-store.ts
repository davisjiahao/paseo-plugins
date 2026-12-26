import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isMainPaseoHomePath } from "./store";

export const watchReceiverRecordSchema = z.object({
  coordinationKey: z.string().min(1),
  conflictId: z.string().min(1),
  hostId: z.string().min(1),
  recipientSessionId: z.string().min(1),
  scopeKey: z.string().min(1),
  evidenceVersion: z.number().int().positive(),
  roleAssignment: z.enum(["owner", "keep_other"]),
  instructionSummary: z.string().min(1),
  deliveredAt: z.string().min(1),
  confirmedAt: z.string().nullable(),
  confirmedByReceiver: z.boolean(),
});

export type WatchReceiverRecord = z.infer<typeof watchReceiverRecordSchema>;

const receiverFileSchema = z.object({
  version: z.literal(1).default(1),
  sessionId: z.string().min(1),
  isolatedMockOnly: z.literal(true).default(true),
  records: z.array(watchReceiverRecordSchema).default([]),
});

type ReceiverFileData = z.infer<typeof receiverFileSchema>;

export type ReceiverSimulateMode =
  | "ok"
  | "fail"
  | "unknown_after_write"
  | "unknown_without_write";

function sanitizeSessionId(sessionId: string): string {
  const cleaned = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error(`非法模拟接收端会话标识：${sessionId}`);
  }
  return cleaned;
}

/**
 * 隔离模拟接收端独立磁盘存储：
 * - 双方分别落盘在 `<isolatedDataDir>/watch-receivers/<sessionId>.json`
 * - 严格拒绝主环境 `~/.paseo`、符号链接与路径穿越
 * - 写入采用 0o600 + tmp -> rename 原子落盘，按 coordinationKey 幂等防重
 * - 提供真实磁盘读回，严禁把请求回显当作回执
 */
export class IsolatedWatchReceiverStore {
  private readonly rootDir: string;

  constructor(isolatedDataDir: string) {
    if (!isolatedDataDir.trim() || isMainPaseoHomePath(isolatedDataDir)) {
      throw new Error(
        `拒绝在非隔离目录或主环境 ~/.paseo 创建模拟接收端存储：${isolatedDataDir}`,
      );
    }
    this.rootDir = path.resolve(isolatedDataDir, "watch-receivers");
  }

  getReceiverFilePath(sessionId: string): string {
    const fileName = `${sanitizeSessionId(sessionId)}.json`;
    const resolved = path.resolve(this.rootDir, fileName);
    if (!resolved.startsWith(`${this.rootDir}${path.sep}`)) {
      throw new Error(`模拟接收端路径越界：${resolved}`);
    }
    return resolved;
  }

  /** 真实从磁盘读取该模拟接收端的全部持久化记录（拒符号链接） */
  readRecordsFromDisk(sessionId: string): WatchReceiverRecord[] {
    const filePath = this.getReceiverFilePath(sessionId);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        return [];
      }
      throw err;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`拒绝读取符号链接或非常规模拟接收端文件：${filePath}`);
    }
    const fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
    );
    try {
      const raw = fs.readFileSync(fd, "utf8");
      const parsed = receiverFileSchema.parse(JSON.parse(raw));
      return parsed.records;
    } finally {
      fs.closeSync(fd);
    }
  }

  /** 按 coordinationKey 真实从磁盘核对单条记录是否存在且接收端/宿主/范围/版本一致 */
  readRecordByKeyFromDisk(
    sessionId: string,
    coordinationKey: string,
    expected?: {
      readonly hostId?: string;
      readonly scopeKey?: string;
      readonly evidenceVersion?: number;
    },
  ): WatchReceiverRecord | null {
    const records = this.readRecordsFromDisk(sessionId);
    return (
      records.find(
        (r) =>
          r.coordinationKey === coordinationKey &&
          r.recipientSessionId === sessionId &&
          (expected?.hostId === undefined || r.hostId === expected.hostId) &&
          (expected?.scopeKey === undefined || r.scopeKey === expected.scopeKey) &&
          (expected?.evidenceVersion === undefined ||
            r.evidenceVersion === expected.evidenceVersion),
      ) ?? null
    );
  }

  /** 向隔离模拟接收端写入分工通知（按 coordinationKey 幂等；支持失败/回执不明故障注入与写前授权门禁） */
  deliverToMockReceiver(
    record: WatchReceiverRecord,
    mode: ReceiverSimulateMode = "ok",
    options?: { readonly assertAuthorized?: () => void },
  ): {
    readonly outcome: "ack" | "failed" | "unknown_receipt";
    readonly written: boolean;
    readonly filePath: string;
    readonly error?: string;
  } {
    options?.assertAuthorized?.();
    const filePath = this.getReceiverFilePath(record.recipientSessionId);
    if (mode === "fail") {
      return {
        outcome: "failed",
        written: false,
        filePath,
        error: "模拟接收端写入失败（未落盘）",
      };
    }
    if (mode === "unknown_without_write") {
      return {
        outcome: "unknown_receipt",
        written: false,
        filePath,
        error: "模拟回执超时（实际未落盘，须只读核对）",
      };
    }

    const existing = this.readRecordsFromDisk(record.recipientSessionId);
    const alreadyExists = existing.some(
      (r) =>
        r.coordinationKey === record.coordinationKey &&
        r.recipientSessionId === record.recipientSessionId,
    );
    if (!alreadyExists) {
      options?.assertAuthorized?.();
      const payload: ReceiverFileData = {
        version: 1,
        sessionId: record.recipientSessionId,
        isolatedMockOnly: true,
        records: [...existing, record],
      };
      this.writeFileAtomic(filePath, payload);
    }

    if (mode === "unknown_after_write") {
      return {
        outcome: "unknown_receipt",
        written: !alreadyExists,
        filePath,
        error: "模拟写后回执丢失（已落盘，后续须只读核对不可重发）",
      };
    }

    return {
      outcome: "ack",
      written: !alreadyExists,
      filePath,
    };
  }

  /** 在模拟接收端独立磁盘上记录该接收端确认接受分工（落盘前复核记录归属与当前授权门禁） */
  markReceiverConfirmedOnDisk(
    sessionId: string,
    coordinationKey: string,
    confirmedAt: string,
    options?: {
      readonly hostId?: string;
      readonly scopeKey?: string;
      readonly evidenceVersion?: number;
      readonly assertAuthorized?: () => void;
    },
  ): WatchReceiverRecord | null {
    options?.assertAuthorized?.();
    const filePath = this.getReceiverFilePath(sessionId);
    const existing = this.readRecordsFromDisk(sessionId);
    const idx = existing.findIndex(
      (r) =>
        r.coordinationKey === coordinationKey &&
        r.recipientSessionId === sessionId &&
        (options?.hostId === undefined || r.hostId === options.hostId) &&
        (options?.scopeKey === undefined || r.scopeKey === options.scopeKey) &&
        (options?.evidenceVersion === undefined ||
          r.evidenceVersion === options.evidenceVersion),
    );
    if (idx < 0) return null;

    if (existing[idx]!.confirmedByReceiver) {
      return existing[idx]!;
    }

    options?.assertAuthorized?.();
    const updatedRecord: WatchReceiverRecord = {
      ...existing[idx]!,
      confirmedByReceiver: true,
      confirmedAt: existing[idx]!.confirmedAt ?? confirmedAt,
    };
    const nextRecords = existing.map((r, i) => (i === idx ? updatedRecord : r));
    this.writeFileAtomic(filePath, {
      version: 1,
      sessionId,
      isolatedMockOnly: true,
      records: nextRecords,
    });
    return updatedRecord;
  }

  private writeFileAtomic(filePath: string, data: ReceiverFileData): void {
    fs.mkdirSync(this.rootDir, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // 忽略清理异常
      }
      throw err;
    }
  }
}
