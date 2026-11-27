import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface AgentHandoffRecord {
  /** 是否已完成过一次 Handoff；为 true 时禁止在同阈值附近每轮重复创建。 */
  handoffDone: boolean;
  handoffAt?: string;
  handoffTargetAgentId?: string;
  handoffTokens?: number;
  handoffFilePath?: string;
  /** 最近一次主动发送 /compact 的源 turnId，避免同 turn 重复发送。 */
  lastCompactedTurnId?: string;
  lastCompactedAt?: string;
}

export interface PersistedHandoffState {
  version: 1;
  agents: Record<string, AgentHandoffRecord>;
}

const DEFAULT_STATE: PersistedHandoffState = {
  version: 1,
  agents: {},
};

/**
 * 解析插件持久化数据根目录：优先使用 $PASEO_HOME，否则回退到 ~/.paseo。
 */
export function resolvePluginDataDir(customBaseDir?: string): string {
  if (customBaseDir) return customBaseDir;
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "plugin-data", "context-handoff");
}

function sanitizeFilenameSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  return cleaned || "agent";
}

async function ensurePrivateDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  // mkdir 受 umask 影响，显式 chmod 确保目录权限收紧为 0700。
  await chmod(dirPath, 0o700).catch(() => undefined);
}

async function writePrivateFile(filePath: string, content: string): Promise<void> {
  await writeFile(filePath, content, { encoding: "utf8", mode: 0o600 });
  await chmod(filePath, 0o600).catch(() => undefined);
}

/**
 * 管理单个 agent.id 的内存串行锁、持久化幂等状态 (state.json) 以及脱敏上下文落盘 (handoffs/*.md)。
 */
export class HandoffStateStore {
  readonly baseDir: string;
  readonly stateFilePath: string;
  readonly handoffsDir: string;
  private readonly agentQueues = new Map<string, Promise<void>>();
  private stateWriteQueue: Promise<void> = Promise.resolve();

  constructor(baseDir?: string) {
    this.baseDir = resolvePluginDataDir(baseDir);
    this.stateFilePath = path.join(this.baseDir, "state.json");
    this.handoffsDir = path.join(this.baseDir, "handoffs");
  }

  /**
   * 对同一 agentId 的异步处理严格串行化，防止并发回调绕过状态检查。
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

  async readState(): Promise<PersistedHandoffState> {
    try {
      const raw = await readFile(this.stateFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedHandoffState>;
      if (parsed && typeof parsed === "object" && parsed.agents && typeof parsed.agents === "object") {
        return {
          version: 1,
          agents: { ...parsed.agents },
        };
      }
      return { ...DEFAULT_STATE, agents: {} };
    } catch {
      return { ...DEFAULT_STATE, agents: {} };
    }
  }

  async getAgentState(agentId: string): Promise<AgentHandoffRecord> {
    const state = await this.readState();
    return state.agents[agentId] ?? { handoffDone: false };
  }

  /**
   * 通过文件级队列 + 原子重命名更新单个 Agent 状态，避免多 Agent 并发写入互相覆盖。
   */
  async updateAgentState(
    agentId: string,
    updater: (prev: AgentHandoffRecord) => AgentHandoffRecord,
  ): Promise<AgentHandoffRecord> {
    let updatedRecord: AgentHandoffRecord = { handoffDone: false };
    const run = this.stateWriteQueue.then(async () => {
      await ensurePrivateDir(this.baseDir);
      const state = await this.readState();
      const prev = state.agents[agentId] ?? { handoffDone: false };
      updatedRecord = updater(prev);
      state.agents[agentId] = updatedRecord;

      const tmpPath = `${this.stateFilePath}.${process.pid}.${Date.now()}.tmp`;
      await writePrivateFile(tmpPath, JSON.stringify(state, null, 2) + "\n");
      await rename(tmpPath, this.stateFilePath);
      await chmod(this.stateFilePath, 0o600).catch(() => undefined);
    });
    this.stateWriteQueue = run.catch(() => undefined);
    await run;
    return updatedRecord;
  }

  /**
   * 将完整脱敏后的交接上下文落盘到 handoffs/<agentId>-<ts>.md（0700 目录 / 0600 文件）。
   */
  async writeHandoffTranscript(agentId: string, content: string, now: Date = new Date()): Promise<string> {
    await ensurePrivateDir(this.baseDir);
    await ensurePrivateDir(this.handoffsDir);
    const safeId = sanitizeFilenameSegment(agentId);
    const ts = now.toISOString().replace(/[:.]/g, "-");
    const filePath = path.join(this.handoffsDir, `${safeId}-${ts}.md`);
    await writePrivateFile(filePath, content);
    return filePath;
  }
}
