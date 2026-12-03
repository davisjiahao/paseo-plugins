import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeErrorFingerprint } from "../shared/classifier";
import type { HistoryEntry } from "../shared/rpc";
import { sanitizeErrorText, truncateSummary } from "../shared/sanitize";

export type ChainStatus =
  | "Idle"
  | "Probing"
  | "BackingOff"
  | "Retrying"
  | "ReloadInterrupted"
  | "Exhausted";

export interface PendingDispatch {
  messageId: string;
  attempt: number;
  isAutoDetect: boolean;
  turnId: string;
  dispatchedAt: string;
}

export interface RetryChain {
  agentId: string;
  chainId: string;
  sentCount: number;
  autoDetectSentCount: number;
  lastHandledTurnId: string | null;
  lastDispatchedMessageId?: string | null;
  pendingDispatch: PendingDispatch | null;
  parentAgentId: string | null;
  parentNotifiedStart: boolean;
  parentNotifiedReloadInterrupt: boolean;
  parentNotifiedFinal: boolean;
  status: ChainStatus;
  updatedAt: string;
  lastReason?: string;
  lastAttemptIsAutoDetect?: boolean;
}

export interface PersistedAutoRetryState {
  version: 1;
  chains: Record<string, RetryChain>;
  history: HistoryEntry[];
}

const MAX_HISTORY_ENTRIES = 50;

export function resolvePluginDataDir(customBaseDir?: string): string {
  if (customBaseDir) return customBaseDir;
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "plugin-data", "auto-retry");
}

function ensurePrivateDirSync(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    // 忽略不支持 chmod 的文件系统
  }
}

function writePrivateFileSync(filePath: string, content: string): void {
  writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // 忽略不支持 chmod 的文件系统
  }
}

/**
 * 持久化存储与单会话互斥锁：
 * - state.json 同步原子落盘（0700 目录 / 0600 文件），保证写前 pendingDispatch 零微任务漂移
 * - retry_chain 持久化
 * - 50 条脱敏识别历史环形缓冲（按脱敏指纹去重计数）
 */
export class AutoRetryStateStore {
  readonly baseDir: string;
  readonly stateFilePath: string;
  private readonly agentQueues = new Map<string, Promise<void>>();

  constructor(baseDir?: string) {
    this.baseDir = resolvePluginDataDir(baseDir);
    this.stateFilePath = path.join(this.baseDir, "state.json");
  }

  /**
   * 按 agentId 串行化异步状态流转，隔离多会话并发不串扰。
   */
  async withAgentLock<T>(agentId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.agentQueues.get(agentId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.agentQueues.set(agentId, chained);

    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.agentQueues.get(agentId) === chained) {
        this.agentQueues.delete(agentId);
      }
    }
  }

  private readStateSync(): PersistedAutoRetryState {
    try {
      const raw = readFileSync(this.stateFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedAutoRetryState>;
      if (parsed && typeof parsed === "object") {
        const chains =
          parsed.chains && typeof parsed.chains === "object" ? { ...parsed.chains } : {};
        const history = Array.isArray(parsed.history) ? [...parsed.history] : [];
        return { version: 1, chains, history };
      }
    } catch {
      // 文件尚未创建或损坏时安全回退默认空状态
    }
    return { version: 1, chains: {}, history: [] };
  }

  async readState(): Promise<PersistedAutoRetryState> {
    return this.readStateSync();
  }

  private mutateStateSync<T>(mutator: (state: PersistedAutoRetryState) => T): T {
    ensurePrivateDirSync(this.baseDir);
    const state = this.readStateSync();
    const result = mutator(state);
    const tmpPath = `${this.stateFilePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    writePrivateFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`);
    renameSync(tmpPath, this.stateFilePath);
    try {
      chmodSync(this.stateFilePath, 0o600);
    } catch {
      // 忽略
    }
    return result;
  }

  async getChain(agentId: string): Promise<RetryChain | null> {
    const state = this.readStateSync();
    return state.chains[agentId] ?? null;
  }

  async listChains(): Promise<RetryChain[]> {
    const state = this.readStateSync();
    return Object.values(state.chains);
  }

  async saveChain(chain: RetryChain): Promise<RetryChain> {
    return this.mutateStateSync((state) => {
      state.chains[chain.agentId] = chain;
      return chain;
    });
  }

  async clearChain(agentId: string): Promise<void> {
    this.mutateStateSync((state) => {
      delete state.chains[agentId];
    });
  }

  async getHistory(): Promise<HistoryEntry[]> {
    return this.readStateSync().history;
  }

  async clearHistory(): Promise<void> {
    this.mutateStateSync((state) => {
      state.history = [];
    });
  }

  /**
   * 写入脱敏后的自动识别历史（强制前置脱敏 + <=240 截断 + 按指纹去重累加 + 50 条环形上限）。
   */
  async recordHistory(input: {
    agentId: string;
    matchedBy: string;
    outcomeKind: "completed" | "failed";
    rawOrSanitizedSummary: string;
    fingerprint?: string;
    now?: Date;
  }): Promise<HistoryEntry> {
    const sanitizedSummary = truncateSummary(sanitizeErrorText(input.rawOrSanitizedSummary), 240);
    const fingerprint = input.fingerprint || computeErrorFingerprint(sanitizedSummary);
    const nowIso = (input.now ?? new Date()).toISOString();

    return this.mutateStateSync((state) => {
      const existingIdx = state.history.findIndex((entry) => entry.fingerprint === fingerprint);
      if (existingIdx >= 0) {
        const prev = state.history[existingIdx]!;
        const updated: HistoryEntry = {
          ...prev,
          agentId: input.agentId,
          matchedBy: input.matchedBy,
          outcomeKind: input.outcomeKind,
          sanitizedSummary,
          count: prev.count + 1,
          lastSeenAt: nowIso,
        };
        state.history.splice(existingIdx, 1);
        state.history.unshift(updated);
        return updated;
      }

      const created: HistoryEntry = {
        id: `hist-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        fingerprint,
        sanitizedSummary,
        matchedBy: input.matchedBy,
        outcomeKind: input.outcomeKind,
        agentId: input.agentId,
        count: 1,
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
      };
      state.history.unshift(created);
      if (state.history.length > MAX_HISTORY_ENTRIES) {
        state.history.length = MAX_HISTORY_ENTRIES;
      }
      return created;
    });
  }
}
