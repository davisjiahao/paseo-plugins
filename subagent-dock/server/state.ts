import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface DispatchedChildRecord {
  parentAgentId: string;
  createdAt: string;
}

export interface ReportedTurnRecord {
  parentAgentId: string;
  status: "completed" | "failed";
  finishedAt: string;
}

export interface PersistedSubagentDockState {
  version: 1;
  /** 已向父会话追加过派发卡的 childAgentId 索引，用于幂等防重。 */
  dispatchedChildren: Record<string, DispatchedChildRecord>;
  /** 已向父会话追加过完成汇报卡的 `${childAgentId}:${turnId}` 索引，用于幂等防重。 */
  reportedTurns: Record<string, ReportedTurnRecord>;
}

const MAX_STATE_ENTRIES = 5000;

function createEmptyState(): PersistedSubagentDockState {
  return {
    version: 1,
    dispatchedChildren: {},
    reportedTurns: {},
  };
}

/**
 * 解析插件持久化数据根目录：优先使用 $PASEO_HOME，否则回退到 ~/.paseo。
 */
export function resolvePluginDataDir(customBaseDir?: string): string {
  if (customBaseDir) return customBaseDir;
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "plugin-data", "subagent-dock");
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

export function buildTurnReportKey(childAgentId: string, turnId: string): string {
  return `${childAgentId}:${turnId}`;
}

/**
 * 管理单子 Agent 内存串行锁与 `~/.paseo/plugin-data/subagent-dock/state.json` 原子持久化去重状态。
 */
export class SubagentDockStateStore {
  readonly baseDir: string;
  readonly stateFilePath: string;
  private readonly childQueues = new Map<string, Promise<void>>();
  private stateWriteQueue: Promise<void> = Promise.resolve();

  constructor(baseDir?: string) {
    this.baseDir = resolvePluginDataDir(baseDir);
    this.stateFilePath = path.join(this.baseDir, "state.json");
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

  async readState(): Promise<PersistedSubagentDockState> {
    try {
      const raw = await readFile(this.stateFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedSubagentDockState>;
      if (!parsed || typeof parsed !== "object") {
        return createEmptyState();
      }
      return {
        version: 1,
        dispatchedChildren:
          parsed.dispatchedChildren && typeof parsed.dispatchedChildren === "object"
            ? { ...parsed.dispatchedChildren }
            : {},
        reportedTurns:
          parsed.reportedTurns && typeof parsed.reportedTurns === "object"
            ? { ...parsed.reportedTurns }
            : {},
      };
    } catch {
      return createEmptyState();
    }
  }

  private async updateState(
    updater: (state: PersistedSubagentDockState) => PersistedSubagentDockState,
  ): Promise<PersistedSubagentDockState> {
    let nextState = createEmptyState();
    const run = this.stateWriteQueue.then(async () => {
      await ensurePrivateDir(this.baseDir);
      const current = await this.readState();
      nextState = updater(current);
      nextState = {
        version: 1,
        dispatchedChildren: pruneRecordMap(nextState.dispatchedChildren, MAX_STATE_ENTRIES),
        reportedTurns: pruneRecordMap(nextState.reportedTurns, MAX_STATE_ENTRIES),
      };

      const tmpPath = `${this.stateFilePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      await writePrivateFile(tmpPath, `${JSON.stringify(nextState, null, 2)}\n`);
      await rename(tmpPath, this.stateFilePath);
      await chmod(this.stateFilePath, 0o600).catch(() => undefined);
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
    await this.updateState((state) => ({
      ...state,
      dispatchedChildren: {
        ...state.dispatchedChildren,
        [childAgentId]: { parentAgentId, createdAt },
      },
    }));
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
}
