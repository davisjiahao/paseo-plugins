import type { PluginAttachmentItem } from "@getpaseo/plugin";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HandoffPreviousReplyData } from "../shared/timeline";

/** 已建接力会话但首条 Prompt 尚未被宿主接受时的持久化待投递状态；业务背景：消除投递双失败或登记后崩溃导致的接力上下文丢失；影响范围：state.json agents 与恢复流程。 */
export interface PendingInitialPromptRecord {
  /** 已创建的接力会话 ID；重投时必须复用该 ID，严禁重建第二个 successor。 */
  successorId: string;
  /** 触发本次 Handoff 的旧会话回合 ID；用于幂等生成时间线与父会话通知 ID。 */
  turnId: string;
  /** 首条交接 Prompt 的固定 messageId；重投复用同一 ID 以保证宿主幂等去重。 */
  messageId: string;
  /** 已脱敏构建好的首条交接 Prompt 正文；重投直接复用，避免重拉时间线或再次提取。 */
  prompt: string;
  /** 触发 Handoff 时判定的旧会话角色（"main" 或 "subagent"）；用于恢复时延续通知与归档分支。 */
  role: "main" | "subagent";
  /** 子 Agent 对应的父会话 ID（仅 subagent 时可能有值）；用于补发父会话通知。 */
  parentId: string | null;
  /** 提取到的子 Agent 行首角色前缀；用于补发父会话通知展示。 */
  rolePrefix: string | null;
  /** 解析后的目标 provider/model 标识；用于时间线与父会话通知展示。 */
  resolvedProviderModel: string;
  /** 可选模型对齐说明（仅 [rd]/[fe] 子 Agent 触发同 Provider Profile 对齐时写入）；业务背景：在父会话通知与完成日志中记录对齐原因；影响范围：PendingInitialPromptRecord 与通知文案。 */
  modelAlignmentNote?: string;
  /** 触发 Handoff 时的上下文 token 用量；用于通知展示。 */
  usedTokens: number;
  /** 脱敏上下文归档文件路径；用于通知展示。 */
  handoffFilePath: string;
  /** 脱敏后的旧会话标题（可选）；用于双向时间线通知展示。 */
  sourceTitle?: string;
  /** 生效的延迟归档分钟数（-1=不自动归档，0=立即归档，>0=延迟归档）；用于恢复时执行既定归档策略与文案。 */
  effectiveDelayMinutes: number;
  /** 触发 Handoff 时源会话的 provider 标识；业务背景：识别同 agentId 原生切换 provider 并阻断误重投旧 successor；影响范围：PendingInitialPromptRecord。 */
  sourceProvider?: string;
  /** Handoff 登记前源会话时间线的最新游标（epoch + seq）；业务背景：精确判定登记后新增的 provider_switch 条目；影响范围：防旧 successor 重投兜底。 */
  baselineCursor?: { epoch: string; seq: number };
  /** 主会话新建接力时上一轮回复卡片载荷（已脱敏且 <=56KB JSON），持久化以确保首轮恢复/重投不丢失且与反向通知一并幂等写入；仅 role === "main" 有值。 */
  previousReplyCard?: HandoffPreviousReplyData;
  /** 原始 Handoff 记录创建时间戳（ISO 字符串）；用于通知 createdAt。 */
  createdAt: string;
}

/** 原会话同 Provider /compact 已发送、等待确认压缩完成与用量回落后的持久化续接状态；影响范围：state.json agents 与重载恢复。 */
export interface PendingInPlaceCompactRecord {
  /** 触发本次原地交接的源回合 ID（幂等去重键）。 */
  sourceTurnId: string;
  /** 触发时的会话角色（保持主子隔离）。 */
  role: "main" | "subagent";
  /** 触发时的自动交接策略（用于确认失败时决定是否允许 auto 回退新建会话）。 */
  strategy: "auto" | "in-place";
  /** 子 Agent 对应的父会话 ID（仅 subagent 时可能有值）。 */
  parentId: string | null;
  /** 发送 /compact 时使用的固定 messageId。 */
  compactMessageId: string;
  /** 压缩确认后注入精简摘要的固定 messageId（重载或重复回调复用防重发）。 */
  resumeMessageId: string;
  /** 已脱敏构建好的压缩后精简续接摘要正文。 */
  resumePrompt: string;
  /** 压缩前上下文 token 用量，用于确认压缩后用量真实回落。 */
  preCompactTokens: number;
  /** 本次判定使用的 Handoff 阈值，用于计算回落门槛（handoffThreshold * 0.85）。 */
  handoffThreshold: number;
  /** 压缩前 4KB 脱敏交接摘要路径。 */
  handoffFilePath: string;
  /** 触发时源会话的 provider 标识，用于检测等待期是否发生原生切换。 */
  sourceProvider: string;
  sourceModel?: string | null;
  sourceModeId?: string | null;
  sourceThinkingOptionId?: string | null;
  sourceRequestedThinkingOptionId?: string | null;
  /** 解析后的目标 provider/model 展示标识。 */
  resolvedProviderModel: string;
  /** 发送 /compact 前的时间线游标（epoch + seq），用于精确识别其后 compaction 与新用户回合。 */
  baselineCursor?: { epoch: string; seq: number };
  /** 发送 /compact 的 ISO 时间戳。 */
  sentAt: string;
  /** 压缩确认超时截止时间戳（epoch ms），重载后延续原截止时间不延长。 */
  deadlineAtMs: number;
}

/** 原生切换不允许重发。保留切换前快照、目标和首轮回执，重载时只对账。 */
export interface PendingInPlaceSwitchRecord extends PendingInPlaceCompactRecord {
  sourceSessionId: string;
  targetProvider: string;
  targetModel: string;
  targetModeId: string;
  targetThinkingOptionId?: string;
  phase: "prepared" | "dispatched" | "unconfirmed";
  firstOutcome?: { turnId: string; kind: "completed" | "failed" | "canceled" };
}

/** 路径 A1：主会话静默新建后继会话的待接续状态（持久化挂在新会话 successorId 下，供附件预挂接与「立即自动继续」幂等核验）。 */
export interface PendingSilentNewSessionRecord {
  successorId: string;
  sourceAgentId: string;
  sourceTurnId: string;
  sourceTitle?: string;
  handoffFilePath: string;
  fullTranscriptPath: string | null;
  resumePrompt: string;
  resumeMessageId: string;
  attachmentItem: PluginAttachmentItem;
  createdAt: string;
}

/** 路径 B1：主会话静默原地交接的待切换状态（持久化挂在原会话 agentId 下，等用户输入下一条消息或点击 Pill 时合批切换）。 */
export interface PendingSilentInPlaceRecord {
  mode: "native_switch" | "compact_resume";
  strategy: "auto" | "in-place";
  sourceTurnId: string;
  sourceSessionId?: string;
  sourceProvider: string;
  sourceModel: string | null;
  sourceModeId: string | null;
  sourceThinkingOptionId: string | null;
  sourceRequestedThinkingOptionId?: string | null;
  targetProvider: string;
  targetModel: string | null;
  targetModeId: string | null;
  targetThinkingOptionId?: string;
  resolvedProviderModel: string;
  usedTokens: number;
  handoffThreshold: number;
  handoffFilePath: string;
  fullTranscriptPath: string | null;
  resumePrompt: string;
  compactMessageId: string;
  resumeMessageId: string;
  baselineCursor?: { epoch: string; seq: number };
  createdAt: string;
}

export interface AgentHandoffRecord {
  /** 是否已完成过一次 Handoff；为 true 时禁止在同阈值附近每轮重复创建。 */
  handoffDone: boolean;
  /** 最近一次已知的有效非空 provider 标识；业务背景：识别 Paseo 0.19+ 同 agentId 原生切换 provider；影响范围：agent.open.before 与兜底检测。 */
  lastProvider?: string;
  handoffAt?: string;
  handoffTargetAgentId?: string;
  handoffTokens?: number;
  handoffFilePath?: string;
  /** 已建 successor 但首条 Prompt 尚未被宿主接受时的待投递记录；宿主接受后立即清除，失败时保留以便恢复重投。 */
  pendingInitialPrompt?: PendingInitialPromptRecord;
  /** 原会话同 Provider /compact 已发送、待确认压缩完成并注入摘要的持久化记录；重载或重复回调绝不重发 /compact。 */
  pendingInPlaceCompact?: PendingInPlaceCompactRecord;
  pendingInPlaceSwitch?: PendingInPlaceSwitchRecord;
  /** 路径 A1：主会话静默新建后继会话的待接续记录（存于 successorId 对应条目中）。 */
  pendingSilentNewSession?: PendingSilentNewSessionRecord;
  /** 路径 B1：主会话静默原地交接的待切换记录（存于原会话 agentId 对应条目中）。 */
  pendingSilentInPlace?: PendingSilentInPlaceRecord;
  lastInPlaceResumeTurnId?: string;
  /** 最近一次已发起或收口原会话交接的源回合 ID，防重复回调或重载后同回合重发。 */
  lastInPlaceHandoffTurnId?: string;
  /** 最近一次主动发送 /compact 的源 turnId，避免同 turn 重复发送。 */
  lastCompactedTurnId?: string;
  lastCompactedAt?: string;
}

export interface PendingArchiveRecord {
  /** 待归档的旧会话 ID（每个旧会话至多一条记录，作为幂等键）；业务背景：支持延迟归档持久化与重载恢复；影响范围：state.json pendingArchives。 */
  oldAgentId: string;
  /** 接力会话 ID；定时器在 successor 完成首轮 agent.turn.after 后才启动；影响范围：首轮完成触发匹配。 */
  successorId: string;
  /** 延迟归档分钟数（> 0）；影响范围：dueAt 计算。 */
  delayMinutes: number;
  /** 到期时间戳（epoch ms）；为 null 表示 successor 尚未完成首轮，暂不开始计时；影响范围：定时器装载与重启恢复。 */
  dueAt: number | null;
  /** 记录创建时间（ISO 字符串）；影响范围：排查与审计。 */
  createdAt: string;
  /** 触发 Handoff 时源会话的 provider 标识；业务背景：执行期核验是否发生同 agentId 原生切换；影响范围：PendingArchiveRecord。 */
  sourceProvider?: string;
  /** 归档登记前源会话时间线的最新游标（epoch + seq）；业务背景：精确识别登记后新增的 provider_switch；影响范围：延迟归档执行期兜底。 */
  baselineCursor?: { epoch: string; seq: number };
}

export interface PersistedHandoffState {
  version: 1;
  agents: Record<string, AgentHandoffRecord>;
  /** 待归档旧会话映射（按 oldAgentId 去重，保证每个旧会话至多一条记录）；影响范围：state.json 持久化结构。 */
  pendingArchives?: Record<string, PendingArchiveRecord>;
}

const DEFAULT_STATE: PersistedHandoffState = {
  version: 1,
  agents: {},
  pendingArchives: {},
};

/**
 * 解析插件持久化数据根目录：优先使用 $PASEO_HOME，否则回退到 ~/.paseo。
 */
export function resolvePluginDataDir(customBaseDir?: string): string {
  if (customBaseDir) return customBaseDir;
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "plugin-data", "context-handoff");
}

export function sanitizeFilenameSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  return cleaned || "agent";
}

export async function ensurePrivateDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  // mkdir 受 umask 影响，显式 chmod 确保目录权限收紧为 0700。
  await chmod(dirPath, 0o700).catch(() => undefined);
}

export async function writePrivateFile(filePath: string, content: string): Promise<void> {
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
  /** 当前插件实例的静默交接状态 epoch 标识，每次实例初始化/热重载生成新 UUID，供客户端识别基线切换。 */
  readonly silentStateEpochId: string;
  /** 当前 epoch 内静默交接状态单调递增版本号（每次新建/刷新/清理/执行/忽略原子递增）。 */
  private silentStateRevision = 0;
  private readonly agentQueues = new Map<string, Promise<void>>();
  // 独立维护待归档生命周期锁队列，避免旧会话持锁投递首条 prompt 时与接力首轮激活锁互锁死；影响范围：pendingArchives 并发安全。
  private readonly archiveQueues = new Map<string, Promise<void>>();
  private stateWriteQueue: Promise<void> = Promise.resolve();

  constructor(baseDir?: string) {
    this.baseDir = resolvePluginDataDir(baseDir);
    this.stateFilePath = path.join(this.baseDir, "state.json");
    this.handoffsDir = path.join(this.baseDir, "handoffs");
    this.silentStateEpochId = randomUUID();
  }

  /**
   * 通用按键串行锁辅助，确保同一队列键下的异步任务严格串行执行；影响范围：withAgentLock 与 withArchiveLock。
   */
  private async withQueueLock<T>(
    queues: Map<string, Promise<void>>,
    key: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    queues.set(key, chained);

    await previous;
    try {
      return await task();
    } finally {
      release();
      if (queues.get(key) === chained) {
        queues.delete(key);
      }
    }
  }

  /**
   * 对同一 agentId 的异步处理严格串行化，防止并发回调绕过状态检查。
   */
  async withAgentLock<T>(agentId: string, task: () => Promise<T>): Promise<T> {
    return this.withQueueLock(this.agentQueues, agentId, task);
  }

  /**
   * 对同一 oldAgentId 的延迟归档状态迁移与定时调度串行化（与回合处理锁解耦，防止首轮边界同步到达时互锁）；影响范围：pendingArchives 生命周期。
   */
  async withArchiveLock<T>(oldAgentId: string, task: () => Promise<T>): Promise<T> {
    return this.withQueueLock(this.archiveQueues, oldAgentId, task);
  }

  async readState(): Promise<PersistedHandoffState> {
    try {
      const raw = await readFile(this.stateFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedHandoffState>;
      if (parsed && typeof parsed === "object" && parsed.agents && typeof parsed.agents === "object") {
        // 兼容旧版 state.json（无 pendingArchives）以及外部数组形态，统一规范化为按 oldAgentId 键控的 Record；影响范围：重启恢复读取。
        const pendingArchives: Record<string, PendingArchiveRecord> = {};
        if (Array.isArray(parsed.pendingArchives)) {
          for (const item of parsed.pendingArchives as PendingArchiveRecord[]) {
            if (item && typeof item.oldAgentId === "string") {
              pendingArchives[item.oldAgentId] = item;
            }
          }
        } else if (parsed.pendingArchives && typeof parsed.pendingArchives === "object") {
          Object.assign(pendingArchives, parsed.pendingArchives);
        }
        return {
          version: 1,
          agents: { ...parsed.agents },
          pendingArchives,
        };
      }
      return { ...DEFAULT_STATE, agents: {}, pendingArchives: {} };
    } catch {
      return { ...DEFAULT_STATE, agents: {}, pendingArchives: {} };
    }
  }

  async getAgentState(agentId: string): Promise<AgentHandoffRecord> {
    const state = await this.readState();
    return state.agents[agentId] ?? { handoffDone: false };
  }

  /** 提取静默交接相关字段的确定性摘要，用于在 mutateState 中精准判定是否递增 silentStateRevision。 */
  private extractSilentStateDigest(state: PersistedHandoffState): string {
    const entries: Array<
      [string, PendingSilentNewSessionRecord | undefined, PendingSilentInPlaceRecord | undefined]
    > = [];
    for (const id of Object.keys(state.agents).sort()) {
      const rec = state.agents[id];
      if (rec?.pendingSilentNewSession || rec?.pendingSilentInPlace) {
        entries.push([id, rec.pendingSilentNewSession, rec.pendingSilentInPlace]);
      }
    }
    return JSON.stringify(entries);
  }

  /**
   * 串行读取-修改-原子写入 state.json 的内部公共辅助，避免 agents 与 pendingArchives 并发写入互相覆盖；影响范围：所有持久化状态变更。
   */
  private async mutateState<T>(mutator: (state: PersistedHandoffState) => T): Promise<T> {
    let result!: T;
    const run = this.stateWriteQueue.then(async () => {
      await ensurePrivateDir(this.baseDir);
      const state = await this.readState();
      if (!state.pendingArchives) state.pendingArchives = {};
      const beforeSilentDigest = this.extractSilentStateDigest(state);
      result = mutator(state);
      const afterSilentDigest = this.extractSilentStateDigest(state);

      const tmpPath = `${this.stateFilePath}.${process.pid}.${Date.now()}.tmp`;
      await writePrivateFile(tmpPath, JSON.stringify(state, null, 2) + "\n");
      await rename(tmpPath, this.stateFilePath);
      await chmod(this.stateFilePath, 0o600).catch(() => undefined);
      if (beforeSilentDigest !== afterSilentDigest) {
        this.silentStateRevision += 1;
      }
    });
    this.stateWriteQueue = run.catch(() => undefined);
    await run;
    return result;
  }

  /**
   * 通过文件级队列 + 原子重命名更新单个 Agent 状态，避免多 Agent 并发写入互相覆盖。
   */
  async updateAgentState(
    agentId: string,
    updater: (prev: AgentHandoffRecord) => AgentHandoffRecord,
  ): Promise<AgentHandoffRecord> {
    return this.mutateState((state) => {
      const prev = state.agents[agentId] ?? { handoffDone: false };
      const updated = updater(prev);
      state.agents[agentId] = updated;
      return updated;
    });
  }

  /**
   * 在同一次原子 state.json 写入中登记 Handoff 状态与待归档记录（或清理旧待办），消除双写窗口与首轮完成早到丢失问题；影响范围：Handoff 创建后登记。
   */
  async commitHandoffCreated(params: {
    agentId: string;
    recordUpdater: (prev: AgentHandoffRecord) => AgentHandoffRecord;
    pendingArchive: PendingArchiveRecord | null;
    silentNewSession?: PendingSilentNewSessionRecord | null;
  }): Promise<AgentHandoffRecord> {
    return this.mutateState((state) => {
      const prev = state.agents[params.agentId] ?? { handoffDone: false };
      const updated = params.recordUpdater(prev);
      state.agents[params.agentId] = updated;
      if (params.silentNewSession) {
        const succPrev = state.agents[params.silentNewSession.successorId] ?? { handoffDone: false };
        state.agents[params.silentNewSession.successorId] = {
          ...succPrev,
          pendingSilentNewSession: params.silentNewSession,
        };
      }
      if (params.pendingArchive) {
        state.pendingArchives![params.pendingArchive.oldAgentId] = params.pendingArchive;
      } else if (state.pendingArchives) {
        delete state.pendingArchives[params.agentId];
      }
      return updated;
    });
  }

  /** 列出所有待归档记录；业务背景：插件启动/重载时扫描 state.json 恢复定时器；影响范围：restorePendingArchives。 */
  async listPendingArchives(): Promise<PendingArchiveRecord[]> {
    const state = await this.readState();
    return Object.values(state.pendingArchives ?? {});
  }

  /** 读取指定旧会话的待归档记录；影响范围：归档执行前二次核对。 */
  async getPendingArchive(oldAgentId: string): Promise<PendingArchiveRecord | null> {
    const state = await this.readState();
    return state.pendingArchives?.[oldAgentId] ?? null;
  }

  /** 按接力会话 ID 查询尚未开始计时的待归档记录；业务背景：successor 完成首轮时定位对应旧会话；影响范围：延迟归档计时触发。 */
  async findPendingArchivesBySuccessor(successorId: string): Promise<PendingArchiveRecord[]> {
    const records = await this.listPendingArchives();
    return records.filter((rec) => rec.successorId === successorId);
  }

  /** 幂等写入或覆盖指定旧会话的待归档记录（每个旧会话至多一条）；影响范围：Handoff 延迟归档登记。 */
  async upsertPendingArchive(record: PendingArchiveRecord): Promise<PendingArchiveRecord> {
    return this.mutateState((state) => {
      state.pendingArchives![record.oldAgentId] = record;
      return record;
    });
  }

  /** 原子更新指定旧会话的待归档记录（回调返回 null 时删除）；影响范围：successor 首轮完成设置 dueAt。 */
  async updatePendingArchive(
    oldAgentId: string,
    updater: (prev: PendingArchiveRecord) => PendingArchiveRecord | null,
  ): Promise<PendingArchiveRecord | null> {
    return this.mutateState((state) => {
      const prev = state.pendingArchives?.[oldAgentId];
      if (!prev) return null;
      const next = updater(prev);
      if (next === null) {
        delete state.pendingArchives![oldAgentId];
        return null;
      }
      state.pendingArchives![oldAgentId] = next;
      return next;
    });
  }

  /** 删除指定旧会话的待归档记录；影响范围：归档完成或手动归档静默清理。 */
  async removePendingArchive(oldAgentId: string): Promise<void> {
    await this.mutateState((state) => {
      if (state.pendingArchives) {
        delete state.pendingArchives[oldAgentId];
      }
    });
  }

  /** 列出所有存在未完成首条 Prompt 投递的旧会话记录；业务背景：插件启动/重载恢复未接受的接力投递；影响范围：restorePendingArchives。 */
  async listPendingInitialPrompts(): Promise<Array<{ agentId: string; pending: PendingInitialPromptRecord }>> {
    // 读取最新持久化状态并筛选挂有 pendingInitialPrompt 的会话；影响范围：恢复扫描。
    const state = await this.readState();
    const result: Array<{ agentId: string; pending: PendingInitialPromptRecord }> = [];
    for (const [agentId, record] of Object.entries(state.agents)) {
      if (record.pendingInitialPrompt) {
        result.push({ agentId, pending: record.pendingInitialPrompt });
      }
    }
    return result;
  }

  /** 在宿主接受接力首条 Prompt 后清除待投递标记，保留 handoffDone 等已完成字段；影响范围：state.json agents 原子更新。 */
  async clearPendingInitialPrompt(agentId: string): Promise<AgentHandoffRecord> {
    // 通过单 Agent 状态原子更新移除 pendingInitialPrompt，确保幂等且不覆盖其他并发状态；影响范围：投递收尾。
    return this.updateAgentState(agentId, (prev) => {
      const { pendingInitialPrompt: _cleared, ...rest } = prev;
      return rest;
    });
  }

  /** 列出所有等待确认 /compact 完成的原会话原地交接记录；影响范围：启动/重载恢复。 */
  async listPendingInPlaceCompacts(): Promise<Array<{ agentId: string; pending: PendingInPlaceCompactRecord }>> {
    const state = await this.readState();
    const result: Array<{ agentId: string; pending: PendingInPlaceCompactRecord }> = [];
    for (const [agentId, record] of Object.entries(state.agents)) {
      if (record.pendingInPlaceCompact) {
        result.push({ agentId, pending: record.pendingInPlaceCompact });
      }
    }
    return result;
  }

  /** 仅消费本次切换。源回合和续接首轮都防重，后续新任务可以再次交接。 */
  async finishInPlaceSwitch(agentId: string, messageId?: string, provider?: string): Promise<boolean> {
    return this.mutateState(state => {
      const record = state.agents[agentId];
      const pending = record?.pendingInPlaceSwitch;
      if (!pending || (messageId && pending.resumeMessageId !== messageId)) return false;
      delete record.pendingInPlaceSwitch;
      record.handoffDone = false;
      if (provider) record.lastProvider = provider;
      if (pending.firstOutcome) record.lastInPlaceResumeTurnId = pending.firstOutcome.turnId;
      return true;
    });
  }

  /** 按 messageId 原子消费。仅持有当前待办的调用方可以发摘要，保留源回合防重标记。 */
  async clearPendingInPlaceCompact(agentId: string, messageId?: string, reset = false): Promise<boolean> {
    return this.mutateState(state => {
      const record = state.agents[agentId];
      const pending = record?.pendingInPlaceCompact;
      if (!pending || (messageId && pending.resumeMessageId !== messageId)) return false;
      delete record.pendingInPlaceCompact;
      if (reset) record.handoffDone = false;
      return true;
    });
  }

  /**
   * 在 stateWriteQueue 串行线性化点内执行单次 readState()，原子派生全部静默交接双路径状态与 (epochId, revision)，
   * 避免分别读取两类列表产生混合快照或版本与文件状态倒挂。
   */
  async readSilentHandoffSnapshot(): Promise<{
    epochId: string;
    revision: number;
    pendingNewSessions: PendingSilentNewSessionRecord[];
    pendingInPlace: Array<{ agentId: string; pending: PendingSilentInPlaceRecord }>;
  }> {
    let snapshot!: {
      epochId: string;
      revision: number;
      pendingNewSessions: PendingSilentNewSessionRecord[];
      pendingInPlace: Array<{ agentId: string; pending: PendingSilentInPlaceRecord }>;
    };
    const run = this.stateWriteQueue.then(async () => {
      const state = await this.readState();
      const pendingNewSessions: PendingSilentNewSessionRecord[] = [];
      const pendingInPlace: Array<{ agentId: string; pending: PendingSilentInPlaceRecord }> = [];
      for (const [agentId, record] of Object.entries(state.agents)) {
        if (record.pendingSilentNewSession) {
          pendingNewSessions.push(record.pendingSilentNewSession);
        }
        if (record.pendingSilentInPlace) {
          pendingInPlace.push({ agentId, pending: record.pendingSilentInPlace });
        }
      }
      snapshot = {
        epochId: this.silentStateEpochId,
        revision: this.silentStateRevision,
        pendingNewSessions,
        pendingInPlace,
      };
    });
    this.stateWriteQueue = run.catch(() => undefined);
    await run;
    return snapshot;
  }

  /** 列出所有待静默接续的新会话记录（路径 A1），供客户端挂载同步与重启恢复。 */
  async listPendingSilentNewSessions(): Promise<PendingSilentNewSessionRecord[]> {
    const state = await this.readState();
    const result: PendingSilentNewSessionRecord[] = [];
    for (const record of Object.values(state.agents)) {
      if (record.pendingSilentNewSession) {
        result.push(record.pendingSilentNewSession);
      }
    }
    return result;
  }

  /** 清理指定新会话的静默接续待办（首轮完成、点击继续或归档后调用）；返回是否实际清理。 */
  async clearPendingSilentNewSession(successorId: string): Promise<boolean> {
    return this.mutateState((state) => {
      const record = state.agents[successorId];
      if (!record?.pendingSilentNewSession) return false;
      delete record.pendingSilentNewSession;
      return true;
    });
  }

  /** 列出所有待静默原地切换的原会话记录（路径 B1），供客户端 Pill 同步。 */
  async listPendingSilentInPlace(): Promise<Array<{ agentId: string; pending: PendingSilentInPlaceRecord }>> {
    const state = await this.readState();
    const result: Array<{ agentId: string; pending: PendingSilentInPlaceRecord }> = [];
    for (const [agentId, record] of Object.entries(state.agents)) {
      if (record.pendingSilentInPlace) {
        result.push({ agentId, pending: record.pendingSilentInPlace });
      }
    }
    return result;
  }

  /** 清理指定原会话的静默原地待切记录（可选按 expectedTurnId 核验防误清最新回合）；返回是否实际清理。 */
  async clearPendingSilentInPlace(agentId: string, expectedTurnId?: string): Promise<boolean> {
    return this.mutateState((state) => {
      const record = state.agents[agentId];
      const pending = record?.pendingSilentInPlace;
      if (!pending) return false;
      if (expectedTurnId && pending.sourceTurnId !== expectedTurnId) return false;
      delete record.pendingSilentInPlace;
      return true;
    });
  }

  /**
   * 检测到同 agentId 原生切换 provider 时，原子清理旧周期待归档与待重投状态并复位 handoff 状态；
   * 业务背景：同时阻断隐患 A（误归档活跃会话）与隐患 B（误重投旧 successor），并允许新 provider 后续正常触发 handoff；影响范围：state.json agents 与 pendingArchives。
   */
  async clearProviderSwitchArtifacts(
    agentId: string,
    nextProvider?: string,
  ): Promise<{
    agentState: AgentHandoffRecord;
    clearedPendingArchive: boolean;
    clearedPendingInitialPrompt: boolean;
  }> {
    // 通过单次 mutateState 原子更新 agents 与 pendingArchives，消除切换清理期间的双写竞争；影响范围：clearProviderSwitchArtifacts。
    return this.mutateState((state) => {
      // 读取当前会话历史记录（缺失时回退初始结构）；影响范围：clearProviderSwitchArtifacts。
      const prev = state.agents[agentId] ?? { handoffDone: false };
      // 记录切换前是否存在待重投标记以便日志观测；影响范围：clearProviderSwitchArtifacts。
      const clearedPendingInitialPrompt = Boolean(prev.pendingInitialPrompt);
      // 剥离旧 provider 的待重投上下文、待确认压缩、静默待切、/compact 去重回合号与旧 provider 标识；影响范围：新 provider 回合接管。
      const {
        pendingInitialPrompt: _clearedPending,
        pendingInPlaceCompact: _clearedInPlaceCompact,
        pendingInPlaceSwitch: _clearedInPlaceSwitch,
        pendingSilentInPlace: _clearedSilentInPlace,
        pendingSilentNewSession: _clearedSilentNewSession,
        lastCompactedTurnId: _clearedCompact,
        lastProvider: _clearedProvider,
        ...rest
      } = prev;
      // 规范化新 provider 字符串，仅写入有效非空值；影响范围：lastProvider 持久化。
      const trimmedProvider = typeof nextProvider === "string" ? nextProvider.trim() : "";
      // 构造复位后的会话状态：handoffDone 置 false 并记录新 provider；影响范围：state.agents[agentId]。
      const agentState: AgentHandoffRecord = {
        ...rest,
        handoffDone: false,
        ...(trimmedProvider ? { lastProvider: trimmedProvider } : {}),
      };
      // 回写复位后的会话记录；影响范围：state.agents[agentId]。
      state.agents[agentId] = agentState;
      // 检查是否存在对应待归档记录以便日志观测；影响范围：pendingArchives 清理。
      const clearedPendingArchive = Boolean(state.pendingArchives?.[agentId]);
      // 删除当前会话的待归档记录，彻底阻断旧定时器或重启恢复误归档；影响范围：state.pendingArchives。
      if (state.pendingArchives) {
        delete state.pendingArchives[agentId];
      }
      // 返回最新状态与清理明细供上层记录诊断日志；影响范围：clearProviderSwitchArtifacts。
      return {
        agentState,
        clearedPendingArchive,
        clearedPendingInitialPrompt,
      };
    });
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

  /**
   * 将 48KB 脱敏详档交接上下文落盘到 handoffs/<agentId>-<ts>-full.md（0700 目录 / 0600 文件）。
   * 业务背景：双层快照策略——4KB 摘要与 48KB 详档并行落盘，供接力会话按需分段读取；影响范围：自动与手动 Handoff。
   */
  async writeFullHandoffTranscript(agentId: string, content: string, now: Date = new Date()): Promise<string> {
    await ensurePrivateDir(this.baseDir);
    await ensurePrivateDir(this.handoffsDir);
    const safeId = sanitizeFilenameSegment(agentId);
    const ts = now.toISOString().replace(/[:.]/g, "-");
    const filePath = path.join(this.handoffsDir, `${safeId}-${ts}-full.md`);
    await writePrivateFile(filePath, content);
    return filePath;
  }
}
