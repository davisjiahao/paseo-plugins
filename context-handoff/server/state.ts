import type { PluginAttachmentItem } from "@getpaseo/plugin";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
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
  /** 旧记录没有宿主身份，只允许结算原回执。 */
  recovery?: {
    serverId: string;
    sourceAgentId: string;
    status: "pending" | "paused" | "dispatching" | "rpc_rejected" | "unknown" | "conflict" | "received" | "running";
    receivedTurnId?: string;
    corrected?: boolean;
    rpcRejected?: boolean;
  };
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

/** 被 Hook 截停后暂存待合并或回送原会话的输入消息记录（按 sourceTurnId:interceptedAtMs 去重，有界最多保留 5 条）。 */
export interface RetainedInterceptedMessage {
  id: string;
  userMessage: string;
  interceptedAtMs: number;
  /** 所属源回合 ID，用于在跨代合并留存未重放消息时保留每条消息的真实代次归属。 */
  sourceTurnId?: string;
}

/** 暂存拦截消息最大保留条数。 */
export const MAX_RETAINED_INTERCEPTED_MESSAGES = 5;

/** 按 id 去重合并暂存的拦截消息（保留原串不裁剪空白，仅过滤空白消息，超过上限时保留最新 5 条）。 */
export function mergeRetainedInterceptedMessages(
  existing: ReadonlyArray<RetainedInterceptedMessage> | undefined,
  incoming?: RetainedInterceptedMessage,
): RetainedInterceptedMessage[] {
  const merged: RetainedInterceptedMessage[] = [];
  const seen = new Set<string>();
  const source = incoming ? [...(existing ?? []), incoming] : [...(existing ?? [])];
  for (const item of source) {
    if (!item || typeof item.id !== "string" || item.id.length === 0) continue;
    if (typeof item.userMessage !== "string" || item.userMessage.trim().length === 0) continue;
    if (typeof item.interceptedAtMs !== "number" || !Number.isFinite(item.interceptedAtMs)) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const sourceTurnId =
      typeof item.sourceTurnId === "string" && item.sourceTurnId.trim().length > 0
        ? item.sourceTurnId.trim()
        : undefined;
    merged.push({
      id: item.id,
      userMessage: item.userMessage,
      interceptedAtMs: Math.floor(item.interceptedAtMs),
      ...(sourceTurnId ? { sourceTurnId } : {}),
    });
  }
  return merged.length > MAX_RETAINED_INTERCEPTED_MESSAGES
    ? merged.slice(merged.length - MAX_RETAINED_INTERCEPTED_MESSAGES)
    : merged;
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
  /** 静默原地切换遇到瞬态失败（switch_busy / 瞬态 confirmed_failure）时的累计重试次数，超限自动解除拦截。 */
  transientRetryCount?: number;
  /** 切换可恢复失败后保留的被 Hook 截停输入（含通道 B 通知），供下次切换合并或解除拦截时回送原会话。 */
  retainedInterceptedMessages?: RetainedInterceptedMessage[];
  /** 冷缓存原地交接所需的最小闲置秒数（仅冷缓存待切写入，旧 300K 静默待切不设置此字段）。 */
  coldMinIdleSeconds?: number;
  createdAt: string;
}

/** 原地交接确定性不可恢复失败的按配置签名熔断记录；配置变更、手动触发或成功交接时自动清除。 */
export interface InPlaceCircuitBreakerRecord {
  /** 配置签名：sourceProvider|sourceModeId|targetProvider|targetModel|targetModeId|strategy|targetThinkingOptionId */
  signature: string;
  /** 脱敏失败原因摘要 */
  reason: string;
  /** 触发熔断的源回合 ID */
  sourceTurnId: string;
  /** 写入时间戳（ISO） */
  recordedAt: string;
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
  lastSwitchReceipt?: {
    serverId: string; sourceAgentId: string; sourceTurnId: string; messageId: string;
    turnId?: string; status: "completed" | "failed" | "canceled" | "superseded";
  };
  /** 仅原生切换明确未发出时可占位。未知阶段只告警，不恢复调用。 */
  nativeFallback?: {
    serverId: string; sourceTurnId: string; messageId: string; successorId?: string;
    phase: "creating" | "created" | "sending" | "sent" | "blocked";
    parentNotice?: "pending" | "notified" | "unknown";
    notice: Pick<PendingInPlaceCompactRecord, "role" | "strategy" | "resolvedProviderModel" | "handoffFilePath" | "preCompactTokens" | "sourceTurnId">;
  };
  /** 路径 A1：主会话静默新建后继会话的待接续记录（存于 successorId 对应条目中）。 */
  pendingSilentNewSession?: PendingSilentNewSessionRecord;
  /** 路径 B1：主会话静默原地交接的待切换记录（存于原会话 agentId 对应条目中）。 */
  pendingSilentInPlace?: PendingSilentInPlaceRecord;
  /** 静默入口因宿主身份缺失、已有接力冲突或 superseded 先结清后迟到拒绝停止拦截后，保留供人工核实的未重放原消息与诊断（不自动重放、不武装 marker）。 */
  unreplayedSilentIntercept?: {
    sourceTurnId: string;
    reason: "missing_identity" | "existing_handoff" | "superseded_late_reject";
    handoffFilePath: string;
    messages: RetainedInterceptedMessage[];
    recordedAt: string;
  };
  /** 拒签只用于同一来源轮提示去重，不占用有效交接记录。 */
  lastSwitchRefusalTurnId?: string;
  lastInPlaceResumeTurnId?: string;
  /** 最近一次已发起或收口原会话交接的源回合 ID，防重复回调或重载后同回合重发。 */
  lastInPlaceHandoffTurnId?: string;
  /** 最近一次主动发送 /compact 的源 turnId，避免同 turn 重复发送。 */
  lastCompactedTurnId?: string;
  lastCompactedAt?: string;
  /** 原地交接确定性失败熔断标记（按配置签名隔离，防 0.4s 盘中反复强停与每轮重复刷屏）。 */
  inPlaceCircuitBreaker?: InPlaceCircuitBreakerRecord;
  /** 已确认消费的 AGY PreInvocation Hook 拦截时间戳列表（epoch ms，去重升序，最多保留最新 20 条），用于精准抑制上游空回合误报。 */
  hookInterceptedAtMs?: number[];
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

function expandHomeDir(raw: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/")) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

/**
 * 解析插件持久化数据根目录：优先使用显式 customBaseDir，其次 PASEO_CONTEXT_HANDOFF_DATA_DIR，
 * 再次 $PASEO_HOME，否则回退到 ~/.paseo。
 */
export function resolvePluginDataDir(customBaseDir?: string): string {
  if (customBaseDir) return customBaseDir;
  const overrideDir = process.env.PASEO_CONTEXT_HANDOFF_DATA_DIR?.trim();
  if (overrideDir) return expandHomeDir(overrideDir);
  const rawHome = process.env.PASEO_HOME?.trim();
  const paseoHome = rawHome ? expandHomeDir(rawHome) : path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "plugin-data", "context-handoff");
}

const SAFE_CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

/** 拦截回执最大允许时效（5 分钟）。 */
export const SILENT_INTERCEPT_MAX_AGE_MS = 300_000;

/** 每会话最多持久化的 AGY PreInvocation Hook 拦截时间戳数量。 */
const MAX_HOOK_INTERCEPT_TIMESTAMPS = 20;

/** 规范化 Hook 拦截时间戳列表：过滤非法值、取非负整数、去重升序并保留最新 20 条。 */
function normalizeHookInterceptTimestamps(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const unique = new Set<number>();
  for (const item of raw) {
    if (typeof item === "number" && Number.isFinite(item) && item >= 0) {
      unique.add(Math.floor(item));
    }
  }
  const sorted = [...unique].sort((a, b) => a - b);
  return sorted.length > MAX_HOOK_INTERCEPT_TIMESTAMPS
    ? sorted.slice(sorted.length - MAX_HOOK_INTERCEPT_TIMESTAMPS)
    : sorted;
}

/** AGY PreInvocation Hook 消费的静默待切 marker 契约 v1（落盘于 silent-hooks/<convId>.json）。 */
export interface SilentHookMarkerRecord {
  version: 1;
  agentId: string;
  sourceTurnId: string;
  sourceSessionId: string;
  conversationId: string;
  sourceProvider: string;
  createdAt: string;
  /** 冷缓存待切最小闲置秒数（可选，仅冷缓存 marker 写入，向后兼容旧 v1 marker）。 */
  minIdleSeconds?: number;
  /** 冷缓存待切武装时间戳（epoch ms，派生自 pending.createdAt；仅冷缓存 marker 写入）。 */
  armedAtMs?: number;
}

/** 控制 silent-hooks marker 同步策略：boolean 兼容旧全量开关，对象可独立控制 300K 常规静默与冷缓存两类 marker。 */
export type SilentHookMarkerSyncPolicy =
  | boolean
  | {
      regular: boolean;
      cold: boolean;
    };

export interface SilentHookMarkerSyncOptions {
  /** 为 true 时仅更新策略并删除当前不允许的 marker，绝不写入或复活任何未核验 marker。 */
  removeOnly?: boolean;
  /** 本次同步跳过补写并清理残留 marker 的会话集合（如启动恢复尾页扫描失败的会话）。 */
  skipAgentIds?: ReadonlySet<string>;
  /** 可选时钟覆盖（毫秒），供恢复与单测校验回执 5 分钟时效。 */
  nowMs?: number;
}

/** 服务端从 silent-intercepts/<agentId>.json 消费并校验通过的拦截回执。 */
export interface ConsumedSilentInterceptReceipt {
  agentId: string;
  sourceTurnId: string;
  conversationId: string;
  userMessage: string;
  interceptedAtMs: number;
}

/**
 * 从 sourceSessionId 提取安全的 AGY conversationId：
 * - 支持裸 UUID/安全 ID（^[A-Za-z0-9_-]{8,128}$）；
 * - 支持 Paseo 插件包装串 plugin:{"version":1,"data":{"sessionId":"<uuid>"}}；
 * - 严格校验正则防路径穿越，非法输入返回 null。
 */
export function extractConversationId(sourceSessionId: string | null | undefined): string | null {
  if (typeof sourceSessionId !== "string") return null;
  const trimmed = sourceSessionId.trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (trimmed.startsWith("plugin:")) {
    const jsonPart = trimmed.slice("plugin:".length).trim();
    try {
      const parsed = JSON.parse(jsonPart) as {
        version?: unknown;
        data?: { sessionId?: unknown } | null;
      };
      if (
        !parsed ||
        typeof parsed !== "object" ||
        parsed.version !== 1 ||
        !parsed.data ||
        typeof parsed.data !== "object" ||
        typeof parsed.data.sessionId !== "string"
      ) {
        return null;
      }
      candidate = parsed.data.sessionId.trim();
    } catch {
      return null;
    }
  }
  return SAFE_CONVERSATION_ID_RE.test(candidate) ? candidate : null;
}

/** 仅 AGY 族（antigravity / better-paseo-antigravity）支持 PreInvocation Hook 无感回车接管。 */
export function isHookInterceptSupportedProvider(provider: string | null | undefined): boolean {
  if (typeof provider !== "string") return false;
  const normalized = provider.trim().toLowerCase();
  return normalized === "antigravity" || normalized === "better-paseo-antigravity";
}

/** 判断某条待静默原地切换记录是否满足 AGY PreInvocation Hook 接管条件（AGY 族且具备合法 conversationId）。 */
export function isSilentInPlaceHookSupported(
  pending: Pick<PendingSilentInPlaceRecord, "sourceProvider" | "sourceSessionId"> | null | undefined,
): boolean {
  if (!pending) return false;
  return (
    isHookInterceptSupportedProvider(pending.sourceProvider) &&
    extractConversationId(pending.sourceSessionId) !== null
  );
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

/** 插件向 Hook 暴露的 O(1) 保护状态文件契约 v1（落盘于 <dataDir>/guard-status/<agentId>.json）。 */
export type GuardStatusKind = "circuit_broken" | "ignored_helper" | "subagent_delivered_skip";

export interface GuardStatusRecord {
  version: 1;
  agentId: string;
  status: GuardStatusKind;
  reason: string;
  updatedAt: string;
  expiresAtMs: number;
}

/** 保护状态 TTL：熔断默认 30 分钟、辅助会话 24 小时、子会话交付跳过 6 小时。 */
export const GUARD_STATUS_CIRCUIT_BREAKER_TTL_MS = 30 * 60_000;
export const GUARD_STATUS_IGNORED_HELPER_TTL_MS = 24 * 60 * 60_000;
export const GUARD_STATUS_SUBAGENT_DELIVERED_SKIP_TTL_MS = 6 * 60 * 60_000;
/** ignored_helper 剩余 TTL 超过 12 小时时去重跳过重复写盘。 */
const GUARD_STATUS_IGNORED_HELPER_REFRESH_THRESHOLD_MS = 12 * 60 * 60_000;
const SAFE_GUARD_AGENT_ID_RE = /^(?!\.{1,2}$)[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSafeGuardAgentId(agentId: unknown): agentId is string {
  return typeof agentId === "string" && SAFE_GUARD_AGENT_ID_RE.test(agentId);
}

/**
 * 确认私有目录存在且自身不是软链（拒绝目录软链逃逸，收紧权限为 0o700）。
 */
async function ensureSafePrivateDir(dirPath: string): Promise<void> {
  let st: Awaited<ReturnType<typeof lstat>> | null = null;
  try {
    st = await lstat(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }
  if (st !== null) {
    if (st.isSymbolicLink()) {
      throw new Error(`拒绝访问软链目录: ${dirPath}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`私有目录路径不是目录: ${dirPath}`);
    }
  } else {
    await mkdir(dirPath, { recursive: true, mode: 0o700 });
    st = await lstat(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`创建后检测到非法或软链目录: ${dirPath}`);
    }
  }
  await chmod(dirPath, 0o700).catch(() => undefined);
}

/** 校验既有 guard-status 相关目录不是软链且确为目录；缺失时返回 false，避免读/删操作创建目录或越界。 */
async function assertSafeExistingGuardDir(dirPath: string): Promise<boolean> {
  try {
    const st = await lstat(dirPath);
    if (st.isSymbolicLink()) {
      throw new Error(`拒绝访问软链目录: ${dirPath}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`私有目录路径不是目录: ${dirPath}`);
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

/** 校验已存在状态文件不是软链且为普通文件；路径不存在时放行。 */
async function assertNotSymlinkFile(targetPath: string): Promise<void> {
  try {
    const st = await lstat(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`拒绝操作软链状态文件: ${targetPath}`);
    }
    if (!st.isFile()) {
      throw new Error(`状态文件路径不是普通文件: ${targetPath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return;
    }
    throw err;
  }
}

/** 以 O_NOFOLLOW 打开并读取普通状态文件，契约对齐读取端 personal_core_guard.py。 */
async function readRegularFileNoFollow(targetPath: string): Promise<string> {
  const readFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(targetPath, readFlags);
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error(`状态文件路径不是普通文件: ${targetPath}`);
    }
    const content = await handle.readFile("utf8");
    await handle.close();
    handle = null;
    return content;
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    throw err;
  }
}

/** 原子写入 0o600 私有文件：校验非软链 + 同目录 O_EXCL|O_NOFOLLOW 临时文件 + write + fsync + fchmod + close + rename。 */
async function writePrivateFileAtomicFsync(dirPath: string, targetPath: string, content: string): Promise<void> {
  await ensureSafePrivateDir(dirPath);
  await assertNotSymlinkFile(targetPath);
  const tmpPath = path.join(
    dirPath,
    `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`,
  );
  const openFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tmpPath, openFlags, 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.chmod(0o600).catch(() => undefined);
    await handle.close();
    handle = null;
    // rename 前再次复核目录与目标节点，收窄软链替换窗口。
    await ensureSafePrivateDir(dirPath);
    await assertNotSymlinkFile(targetPath);
    await rename(tmpPath, targetPath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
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
  readonly silentHooksDir: string;
  readonly silentInterceptsDir: string;
  readonly guardStatusDir: string;
  /** 当前插件实例的静默交接状态 epoch 标识，每次实例初始化/热重载生成新 UUID，供客户端识别基线切换。 */
  readonly silentStateEpochId: string;
  /** 当前 epoch 内静默交接状态单调递增版本号（每次新建/刷新/清理/执行/忽略原子递增）。 */
  private silentStateRevision = 0;
  /** 控制是否允许向 silent-hooks/ 写入常规 300K 静默 marker（关闭插件或切为 auto 时置 false）。 */
  private silentHooksRegularEnabled = true;
  /** 控制是否允许向 silent-hooks/ 写入冷缓存 marker（独立于 300K auto/silent，仅随插件总开关与冷缓存独立开关变化）。 */
  private silentHooksColdEnabled = true;
  private readonly agentQueues = new Map<string, Promise<void>>();
  // 独立维护待归档生命周期锁队列，避免旧会话持锁投递首条 prompt 时与接力首轮激活锁互锁死；影响范围：pendingArchives 并发安全。
  private readonly archiveQueues = new Map<string, Promise<void>>();
  private readonly ignoredHelperGuardExpires = new Map<string, number>();
  private stateWriteQueue: Promise<void> = Promise.resolve();
  private guardStatusQueue: Promise<void> = Promise.resolve();

  constructor(baseDir?: string) {
    this.baseDir = resolvePluginDataDir(baseDir);
    this.stateFilePath = path.join(this.baseDir, "state.json");
    this.handoffsDir = path.join(this.baseDir, "handoffs");
    this.silentHooksDir = path.join(this.baseDir, "silent-hooks");
    this.silentInterceptsDir = path.join(this.baseDir, "silent-intercepts");
    this.guardStatusDir = path.join(this.baseDir, "guard-status");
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
      [
        string,
        PendingSilentNewSessionRecord | undefined,
        PendingSilentInPlaceRecord | undefined,
        number[] | undefined,
      ]
    > = [];
    for (const id of Object.keys(state.agents).sort()) {
      const rec = state.agents[id];
      if (
        rec?.pendingSilentNewSession ||
        rec?.pendingSilentInPlace ||
        (Array.isArray(rec?.hookInterceptedAtMs) && rec.hookInterceptedAtMs.length > 0)
      ) {
        entries.push([id, rec.pendingSilentNewSession, rec.pendingSilentInPlace, rec.hookInterceptedAtMs]);
      }
    }
    return JSON.stringify(entries);
  }

  private buildSilentHookMarker(
    agentId: string,
    pending: PendingSilentInPlaceRecord | undefined,
  ): SilentHookMarkerRecord | null {
    if (!pending || !isHookInterceptSupportedProvider(pending.sourceProvider)) {
      return null;
    }
    const isCold =
      typeof pending.coldMinIdleSeconds === "number" &&
      Number.isFinite(pending.coldMinIdleSeconds) &&
      pending.coldMinIdleSeconds > 0;
    if (isCold ? !this.silentHooksColdEnabled : !this.silentHooksRegularEnabled) {
      return null;
    }
    const conversationId = extractConversationId(pending.sourceSessionId);
    if (!conversationId || !pending.sourceSessionId) return null;
    const base: SilentHookMarkerRecord = {
      version: 1,
      agentId,
      sourceTurnId: pending.sourceTurnId,
      sourceSessionId: pending.sourceSessionId,
      conversationId,
      sourceProvider: pending.sourceProvider,
      createdAt: pending.createdAt,
    };
    if (!isCold) {
      return base;
    }
    const armedAtMs = Date.parse(pending.createdAt);
    if (!Number.isFinite(armedAtMs) || armedAtMs < 0) {
      return null;
    }
    return {
      ...base,
      minIdleSeconds: Math.floor(pending.coldMinIdleSeconds!),
      armedAtMs: Math.floor(armedAtMs),
    };
  }

  private async writeSilentHookMarkerFile(marker: SilentHookMarkerRecord): Promise<void> {
    await ensurePrivateDir(this.baseDir);
    await ensurePrivateDir(this.silentHooksDir);
    const targetPath = path.join(this.silentHooksDir, `${marker.conversationId}.json`);
    const tmpPath = path.join(
      this.silentHooksDir,
      `.${marker.conversationId}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`,
    );
    await writePrivateFile(tmpPath, JSON.stringify(marker, null, 2) + "\n");
    await rename(tmpPath, targetPath);
    await chmod(targetPath, 0o600).catch(() => undefined);
  }

  private async removeSilentHookMarkersMatching(
    predicate: (fileName: string, parsed: Partial<SilentHookMarkerRecord> | null) => boolean,
  ): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.silentHooksDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw err;
    }
    for (const fileName of entries) {
      if (!fileName.endsWith(".json")) continue;
      const fullPath = path.join(this.silentHooksDir, fileName);
      let parsed: Partial<SilentHookMarkerRecord> | null = null;
      try {
        const raw = await readFile(fullPath, "utf8");
        const data = JSON.parse(raw);
        if (data && typeof data === "object") {
          parsed = data as Partial<SilentHookMarkerRecord>;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      }
      if (predicate(fileName, parsed)) {
        await unlink(fullPath).catch((err) => {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
        });
      }
    }
  }

  private async syncAgentSilentHookMarkerUnsafe(
    agentId: string,
    prevPending: PendingSilentInPlaceRecord | undefined,
    nextPending: PendingSilentInPlaceRecord | undefined,
    options?: { skipWrite?: boolean },
  ): Promise<void> {
    const nextMarker = this.buildSilentHookMarker(agentId, nextPending);
    const prevConvId = prevPending ? extractConversationId(prevPending.sourceSessionId) : null;
    if (nextMarker) {
      if (options?.skipWrite) {
        return;
      }
      await this.writeSilentHookMarkerFile(nextMarker);
      const keepFileName = `${nextMarker.conversationId}.json`;
      await this.removeSilentHookMarkersMatching(
        (fileName, parsed) => fileName !== keepFileName && parsed?.agentId === agentId,
      );
      return;
    }
    const prevFileName = prevConvId ? `${prevConvId}.json` : null;
    await this.removeSilentHookMarkersMatching(
      (fileName, parsed) =>
        parsed?.agentId === agentId ||
        Boolean(prevFileName && fileName === prevFileName && (!parsed || parsed.agentId === agentId)),
    );
  }

  /**
   * 串行读取-修改-原子写入 state.json 的内部公共辅助，避免 agents 与 pendingArchives 并发写入互相覆盖；
   * 当任意会话的 pendingSilentInPlace 发生变化时，在同串行队列内同步维护 silent-hooks/<convId>.json。
   */
  private async mutateState<T>(mutator: (state: PersistedHandoffState) => T): Promise<T> {
    let result!: T;
    const run = this.stateWriteQueue.then(async () => {
      await ensurePrivateDir(this.baseDir);
      const state = await this.readState();
      if (!state.pendingArchives) state.pendingArchives = {};
      const beforeSilentDigest = this.extractSilentStateDigest(state);
      const beforePendingByAgent = new Map<string, PendingSilentInPlaceRecord>();
      const beforeBreakerByAgent = new Map<string, InPlaceCircuitBreakerRecord>();
      for (const [id, rec] of Object.entries(state.agents)) {
        if (rec.pendingSilentInPlace) {
          beforePendingByAgent.set(id, rec.pendingSilentInPlace);
        }
        if (rec.inPlaceCircuitBreaker) {
          beforeBreakerByAgent.set(id, rec.inPlaceCircuitBreaker);
        }
      }
      result = mutator(state);
      const afterSilentDigest = this.extractSilentStateDigest(state);

      const tmpPath = `${this.stateFilePath}.${process.pid}.${Date.now()}.tmp`;
      await writePrivateFile(tmpPath, JSON.stringify(state, null, 2) + "\n");
      await rename(tmpPath, this.stateFilePath);
      await chmod(this.stateFilePath, 0o600).catch(() => undefined);

      const touchedAgentIds = new Set<string>(beforePendingByAgent.keys());
      for (const [id, rec] of Object.entries(state.agents)) {
        if (rec.pendingSilentInPlace) {
          touchedAgentIds.add(id);
        }
      }
      for (const id of touchedAgentIds) {
        const prevPending = beforePendingByAgent.get(id);
        const rec = state.agents[id];
        const nextPending = rec?.pendingSilentInPlace;
        if (JSON.stringify(prevPending) !== JSON.stringify(nextPending)) {
          // 仅在存在未过期且匹配当前 pending 的有效回执或原地切换/压缩在途时跳过补写 marker，避免历史残文件永久阻断后续 300K marker。
          const skipWrite = Boolean(
            nextPending &&
              (rec?.pendingInPlaceSwitch ||
                rec?.pendingInPlaceCompact ||
                (await this.hasSilentInterceptReceipt(id, nextPending))),
          );
          await this.syncAgentSilentHookMarkerUnsafe(id, prevPending, nextPending, { skipWrite });
        }
      }

      // 集中同步 inPlaceCircuitBreaker -> guard-status/<agentId>.json（fail-open，覆盖全部熔断写入/清除路径）。
      const breakerAgentIds = new Set<string>(beforeBreakerByAgent.keys());
      for (const [id, rec] of Object.entries(state.agents)) {
        if (rec.inPlaceCircuitBreaker) {
          breakerAgentIds.add(id);
        }
      }
      for (const id of breakerAgentIds) {
        const prevBreaker = beforeBreakerByAgent.get(id);
        const nextBreaker = state.agents[id]?.inPlaceCircuitBreaker;
        if (nextBreaker) {
          if (
            !prevBreaker ||
            prevBreaker.signature !== nextBreaker.signature ||
            prevBreaker.reason !== nextBreaker.reason ||
            prevBreaker.sourceTurnId !== nextBreaker.sourceTurnId ||
            prevBreaker.recordedAt !== nextBreaker.recordedAt
          ) {
            const parsedMs = Date.parse(nextBreaker.recordedAt);
            const baseMs = Number.isFinite(parsedMs) ? parsedMs : Date.now();
            await this.writeGuardStatus({
              agentId: id,
              status: "circuit_broken",
              reason: nextBreaker.reason,
              expiresAtMs: baseMs + GUARD_STATUS_CIRCUIT_BREAKER_TTL_MS,
              nowMs: baseMs,
            });
          }
        } else if (prevBreaker) {
          await this.clearGuardStatus(id, ["circuit_broken"]);
        }
      }

      if (beforeSilentDigest !== afterSilentDigest) {
        this.silentStateRevision += 1;
      }
    });
    this.stateWriteQueue = run.catch(() => undefined);
    await run;
    return result;
  }

  /** 读取当前内存中的 silent-hooks marker 启用策略（供入口追踪 lastSyncedPolicy）。 */
  getSilentHookMarkerPolicy(): { regular: boolean; cold: boolean } {
    return {
      regular: this.silentHooksRegularEnabled,
      cold: this.silentHooksColdEnabled,
    };
  }

  /**
   * 轻量同步 silent-hooks marker 类别开关（零磁盘扫描，仅在 stateWriteQueue 内更新内存标志）。
   * 供 runAgentTurnAfter 在未触发 settingsHandle.subscribe 或插件重载时即时响应 .env 冷缓存开关变化。
   */
  async syncSilentHookMarkerPolicy(policy: { regular?: boolean; cold?: boolean }): Promise<boolean> {
    let changed = false;
    const run = this.stateWriteQueue.then(() => {
      if (typeof policy.regular === "boolean" && policy.regular !== this.silentHooksRegularEnabled) {
        this.silentHooksRegularEnabled = policy.regular;
        changed = true;
      }
      if (typeof policy.cold === "boolean" && policy.cold !== this.silentHooksColdEnabled) {
        this.silentHooksColdEnabled = policy.cold;
        changed = true;
      }
    });
    this.stateWriteQueue = run.catch(() => undefined);
    await run;
    return changed;
  }

  /**
   * 同步全部 silent-hooks/<convId>.json：
   * - 传入 boolean 时同时控制常规 300K 与冷缓存两类 marker（向后兼容既有调用）；
   * - 传入 `{ regular, cold }` 时分别控制常规 300K 与冷缓存 marker（支持 auto 下保留冷缓存 marker、关闭冷缓存时保留 300K marker）；
   * - `removeOnly: true` 仅删除当前不允许的残留 marker，绝不补写/复活未核验记录。
   * - 回执待消费或原地切换/压缩在途的会话跳过补写（且不列入保留清单，防止回执与 marker 并存导致二次输入覆盖首条回执）。
   */
  async syncAllSilentHookMarkers(
    policy: SilentHookMarkerSyncPolicy,
    options?: SilentHookMarkerSyncOptions,
  ): Promise<void> {
    const regular = typeof policy === "boolean" ? policy : policy.regular;
    const cold = typeof policy === "boolean" ? policy : policy.cold;
    const removeOnly = Boolean(options?.removeOnly);
    const skipAgentIds = options?.skipAgentIds;
    const nowMs = options?.nowMs;
    const run = this.stateWriteQueue.then(async () => {
      this.silentHooksRegularEnabled = regular;
      this.silentHooksColdEnabled = cold;
      if (!regular && !cold) {
        await this.removeSilentHookMarkersMatching(() => true);
        return;
      }
      const state = await this.readState();
      const desiredFiles = new Set<string>();
      for (const [agentId, rec] of Object.entries(state.agents)) {
        if (
          rec.pendingInPlaceSwitch ||
          rec.pendingInPlaceCompact ||
          skipAgentIds?.has(agentId) ||
          (rec.pendingSilentInPlace &&
            (await this.hasSilentInterceptReceipt(agentId, rec.pendingSilentInPlace, nowMs)))
        ) {
          continue;
        }
        const marker = this.buildSilentHookMarker(agentId, rec.pendingSilentInPlace);
        if (marker) {
          desiredFiles.add(`${marker.conversationId}.json`);
          if (!removeOnly) {
            await this.writeSilentHookMarkerFile(marker);
          }
        }
      }
      await this.removeSilentHookMarkersMatching((fileName) => !desiredFiles.has(fileName));
    });
    this.stateWriteQueue = run.catch(() => undefined);
    await run;
  }

  /**
   * 轻量同步已有冷缓存 pendingSilentInPlace 的阈值与最小闲置秒数：
   * - usedTokens < thresholdTokens 时清理对应冷缓存 pending（mutateState 自动撤 marker，并顺手清残余回执）；
   * - coldMinIdleSeconds !== gapSeconds 时更新 pending 并由 mutateState 自动重写磁盘 marker。
   */
  async syncColdPendingConfigs(params: {
    thresholdTokens: number;
    gapSeconds: number;
  }): Promise<boolean> {
    if (params.thresholdTokens <= 0 || params.gapSeconds <= 0) {
      return false;
    }
    const clearedAgentIds: string[] = [];
    const changed = await this.mutateState((state) => {
      let mutated = false;
      for (const [agentId, rec] of Object.entries(state.agents)) {
        const pending = rec?.pendingSilentInPlace;
        if (
          !pending ||
          typeof pending.coldMinIdleSeconds !== "number" ||
          !Number.isFinite(pending.coldMinIdleSeconds) ||
          pending.coldMinIdleSeconds <= 0
        ) {
          continue;
        }
        if (pending.usedTokens < params.thresholdTokens) {
          delete rec.pendingSilentInPlace;
          clearedAgentIds.push(agentId);
          mutated = true;
          continue;
        }
        if (pending.coldMinIdleSeconds !== params.gapSeconds) {
          rec.pendingSilentInPlace = {
            ...pending,
            coldMinIdleSeconds: params.gapSeconds,
          };
          mutated = true;
        }
      }
      return mutated;
    });
    for (const agentId of clearedAgentIds) {
      await this.clearSilentInterceptReceipt(agentId);
    }
    return changed;
  }

  /** 强制按 state.json 补写或清理单个会话的 silent-hooks/<convId>.json（存在匹配有效回执或切换/压缩在途时跳过补写）。 */
  async syncSilentHookMarkerForAgent(agentId: string, nowMs?: number): Promise<void> {
    const run = this.stateWriteQueue.then(async () => {
      const state = await this.readState();
      const rec = state.agents[agentId];
      const pending = rec?.pendingSilentInPlace;
      if (
        rec?.pendingInPlaceSwitch ||
        rec?.pendingInPlaceCompact ||
        (pending && (await this.hasSilentInterceptReceipt(agentId, pending, nowMs)))
      ) {
        return;
      }
      await this.syncAgentSilentHookMarkerUnsafe(agentId, pending, pending);
    });
    this.stateWriteQueue = run.catch(() => undefined);
    await run;
  }

  /** 返回指定 agentId 对应的 silent-intercepts/<agentId>.json 绝对路径。 */
  getSilentInterceptReceiptPath(agentId: string): string {
    return path.join(this.silentInterceptsDir, `${sanitizeFilenameSegment(agentId)}.json`);
  }

  /** 解析并校验拦截回执文本（纯函数，无磁盘副作用）。 */
  private parseValidatedSilentInterceptReceipt(
    raw: string,
    params: {
      agentId: string;
      pending: PendingSilentInPlaceRecord;
      nowMs?: number;
    },
  ): ConsumedSilentInterceptReceipt | null {
    let parsed: Record<string, unknown>;
    try {
      const json = JSON.parse(raw);
      if (!json || typeof json !== "object" || Array.isArray(json)) {
        return null;
      }
      parsed = json as Record<string, unknown>;
    } catch {
      return null;
    }

    const expectedConvId = extractConversationId(params.pending.sourceSessionId);
    const rawMs =
      typeof parsed.interceptedAtMs === "number" && Number.isFinite(parsed.interceptedAtMs)
        ? parsed.interceptedAtMs
        : typeof parsed.interceptedAt === "string"
          ? Date.parse(parsed.interceptedAt)
          : Number.NaN;
    const nowMs = params.nowMs ?? Date.now();
    const isValid =
      Boolean(expectedConvId) &&
      parsed.version === 1 &&
      parsed.agentId === params.agentId &&
      parsed.sourceTurnId === params.pending.sourceTurnId &&
      parsed.conversationId === expectedConvId &&
      typeof parsed.userMessage === "string" &&
      parsed.userMessage.trim().length > 0 &&
      Number.isFinite(rawMs) &&
      Math.abs(nowMs - rawMs) <= SILENT_INTERCEPT_MAX_AGE_MS;

    if (!isValid) {
      return null;
    }
    return {
      agentId: params.agentId,
      sourceTurnId: params.pending.sourceTurnId,
      conversationId: expectedConvId!,
      userMessage: parsed.userMessage as string,
      interceptedAtMs: rawMs,
    };
  }

  /**
   * 探测指定 agentId 是否存在拦截回执：
   * - 未传 `pending` 时做轻量存在性检查（仅用于入口门控或测试断言）；
   * - 传入 `pending` 时只读校验 5 分钟时效与回合/会话匹配性，确保过期/错回合/畸形残文件绝不阻断后续 marker。
   */
  async hasSilentInterceptReceipt(
    agentId: string,
    pending?: PendingSilentInPlaceRecord,
    nowMs?: number,
  ): Promise<boolean> {
    const receiptPath = this.getSilentInterceptReceiptPath(agentId);
    if (!pending) {
      try {
        await stat(receiptPath);
        return true;
      } catch {
        return false;
      }
    }
    try {
      const raw = await readFile(receiptPath, "utf8");
      return this.parseValidatedSilentInterceptReceipt(raw, { agentId, pending, nowMs }) !== null;
    } catch {
      return false;
    }
  }

  /** 静默清理指定 agentId 的拦截回执文件；传入 expectedTurnId 时仅清理匹配该回合的同代回执，避免误删新代回执。 */
  async clearSilentInterceptReceipt(agentId: string, expectedTurnId?: string): Promise<void> {
    const receiptPath = this.getSilentInterceptReceiptPath(agentId);
    if (expectedTurnId) {
      try {
        const raw = await readFile(receiptPath, "utf8");
        const parsed = JSON.parse(raw) as { sourceTurnId?: unknown } | null;
        if (!parsed || typeof parsed !== "object" || parsed.sourceTurnId !== expectedTurnId) {
          return;
        }
      } catch {
        return;
      }
    }
    await unlink(receiptPath).catch(() => undefined);
  }

  /**
   * 读取、严格校验并无条件立即删除 silent-intercepts/<agentId>.json：
   * 仅当 version/agentId/sourceTurnId/conversationId/userMessage/5 分钟时效全部通过时返回消费结果；
   * 过期、错回合、畸形或缺失字段一律清理文件并返回 null，绝不留脏回执在磁盘。
   */
  async consumeSilentInterceptReceipt(params: {
    agentId: string;
    pending: PendingSilentInPlaceRecord;
    nowMs?: number;
  }): Promise<ConsumedSilentInterceptReceipt | null> {
    const receiptPath = this.getSilentInterceptReceiptPath(params.agentId);
    let raw: string;
    try {
      raw = await readFile(receiptPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return null;
      }
      await unlink(receiptPath).catch(() => undefined);
      return null;
    }
    await unlink(receiptPath).catch(() => undefined);
    return this.parseValidatedSilentInterceptReceipt(raw, params);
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
      // 成功创建后继会话交接时自动清除历史原地交接熔断标记。
      delete updated.inPlaceCircuitBreaker;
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
  async finishInPlaceSwitch(agentId: string, messageId?: string, provider?: string,
    status?: "completed" | "failed" | "superseded"): Promise<boolean> {
    return this.mutateState(state => {
      const record = state.agents[agentId];
      const pending = record?.pendingInPlaceSwitch;
      if (!pending || (messageId && pending.resumeMessageId !== messageId)) return false;
      if (status && pending.recovery) {
        record.lastSwitchReceipt = {
          serverId: pending.recovery.serverId, sourceAgentId: agentId, sourceTurnId: pending.sourceTurnId,
          messageId: pending.resumeMessageId, turnId: pending.firstOutcome?.turnId,
          status: status === "failed" && pending.firstOutcome?.kind === "canceled" ? "canceled" : status,
        };
      }
      delete record.pendingInPlaceSwitch;
      record.handoffDone = false;
      if (provider) {
        record.lastProvider = provider;
        // 原地切换完成后自动清除可能残留的熔断标记。
        delete record.inPlaceCircuitBreaker;
      }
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

  /** 记录已确认消费的 AGY PreInvocation Hook 拦截时间戳（去重升序，最多保留最新 20 条，并推进 silentStateRevision）。 */
  async recordHookInterceptTimestamp(agentId: string, interceptedAtMs: number): Promise<void> {
    if (!Number.isFinite(interceptedAtMs) || interceptedAtMs < 0) return;
    const normalizedTs = Math.floor(interceptedAtMs);
    await this.mutateState((state) => {
      const prev = state.agents[agentId] ?? { handoffDone: false };
      const next = normalizeHookInterceptTimestamps([
        ...(prev.hookInterceptedAtMs ?? []),
        normalizedTs,
      ]);
      state.agents[agentId] = {
        ...prev,
        hookInterceptedAtMs: next,
      };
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
    hookInterceptedAtMs: Record<string, number[]>;
  }> {
    let snapshot!: {
      epochId: string;
      revision: number;
      pendingNewSessions: PendingSilentNewSessionRecord[];
      pendingInPlace: Array<{ agentId: string; pending: PendingSilentInPlaceRecord }>;
      hookInterceptedAtMs: Record<string, number[]>;
    };
    const run = this.stateWriteQueue.then(async () => {
      const state = await this.readState();
      const pendingNewSessions: PendingSilentNewSessionRecord[] = [];
      const pendingInPlace: Array<{ agentId: string; pending: PendingSilentInPlaceRecord }> = [];
      const hookInterceptedAtMs: Record<string, number[]> = {};
      for (const [agentId, record] of Object.entries(state.agents)) {
        if (record.pendingSilentNewSession) {
          pendingNewSessions.push(record.pendingSilentNewSession);
        }
        if (record.pendingSilentInPlace) {
          pendingInPlace.push({ agentId, pending: record.pendingSilentInPlace });
        }
        const timestamps = normalizeHookInterceptTimestamps(record.hookInterceptedAtMs);
        if (timestamps.length > 0) {
          hookInterceptedAtMs[agentId] = timestamps;
        }
      }
      snapshot = {
        epochId: this.silentStateEpochId,
        revision: this.silentStateRevision,
        pendingNewSessions,
        pendingInPlace,
        hookInterceptedAtMs,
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
        inPlaceCircuitBreaker: _clearedCircuitBreaker,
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

  /** 返回校验后的 guard-status/<agentId>.json 绝对路径；非法 ID 或路径穿越一律返回 null。 */
  getGuardStatusPath(agentId: string): string | null {
    if (!isSafeGuardAgentId(agentId)) return null;
    const resolvedDir = path.resolve(this.guardStatusDir);
    const resolvedTarget = path.resolve(resolvedDir, `${agentId}.json`);
    if (!resolvedTarget.startsWith(resolvedDir + path.sep)) return null;
    return resolvedTarget;
  }

  /**
   * 原子写入 O(1) 保护状态文件（0o700 目录 / 同目录临时文件 + fsync + rename 0o600）；
   * 全程 fail-open：非法 agentId 或 IO 异常仅记录 warn，不中断主流程。
   */
  async writeGuardStatus(params: {
    agentId: string;
    status: GuardStatusKind;
    reason: string;
    expiresAtMs: number;
    nowMs?: number;
  }): Promise<boolean> {
    const targetPath = this.getGuardStatusPath(params.agentId);
    if (!targetPath) {
      console.warn("[context-handoff] 忽略非法 guard-status agentId");
      return false;
    }
    const nowMs = typeof params.nowMs === "number" && Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
    if (params.status === "ignored_helper") {
      const cachedExpires = this.ignoredHelperGuardExpires.get(params.agentId);
      if (
        cachedExpires !== undefined &&
        cachedExpires - nowMs > GUARD_STATUS_IGNORED_HELPER_REFRESH_THRESHOLD_MS &&
        params.expiresAtMs >= cachedExpires - 1000
      ) {
        return false;
      }
    }
    const record: GuardStatusRecord = {
      version: 1,
      agentId: params.agentId,
      status: params.status,
      reason: params.reason,
      updatedAt: new Date(nowMs).toISOString(),
      expiresAtMs: Math.floor(params.expiresAtMs),
    };
    let wrote = false;
    const run = this.guardStatusQueue.then(async () => {
      try {
        await ensureSafePrivateDir(this.baseDir);
        await writePrivateFileAtomicFsync(
          this.guardStatusDir,
          targetPath,
          JSON.stringify(record, null, 2) + "\n",
        );
        if (params.status === "ignored_helper") {
          this.ignoredHelperGuardExpires.set(params.agentId, record.expiresAtMs);
        } else {
          this.ignoredHelperGuardExpires.delete(params.agentId);
        }
        wrote = true;
      } catch (err) {
        console.warn(`[context-handoff] 写入 guard-status 失败 (${params.agentId}):`, err instanceof Error ? err.message : String(err));
      }
    });
    this.guardStatusQueue = run.catch(() => undefined);
    await run;
    return wrote;
  }

  /** 读取并校验指定 agentId 的保护状态文件（fail-open，缺失或畸形返回 null）。 */
  async readGuardStatus(agentId: string): Promise<GuardStatusRecord | null> {
    const targetPath = this.getGuardStatusPath(agentId);
    if (!targetPath) return null;
    try {
      if (
        !(await assertSafeExistingGuardDir(this.baseDir)) ||
        !(await assertSafeExistingGuardDir(this.guardStatusDir))
      ) {
        return null;
      }
      await assertNotSymlinkFile(targetPath);
      const raw = await readRegularFileNoFollow(targetPath);
      const parsed = JSON.parse(raw) as Partial<GuardStatusRecord> | null;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        parsed.version !== 1 ||
        parsed.agentId !== agentId ||
        (parsed.status !== "circuit_broken" &&
          parsed.status !== "ignored_helper" &&
          parsed.status !== "subagent_delivered_skip") ||
        typeof parsed.reason !== "string" ||
        typeof parsed.updatedAt !== "string" ||
        typeof parsed.expiresAtMs !== "number" ||
        !Number.isFinite(parsed.expiresAtMs)
      ) {
        return null;
      }
      return parsed as GuardStatusRecord;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.warn(`[context-handoff] 读取 guard-status 失败 (${agentId}):`, err instanceof Error ? err.message : String(err));
      }
      return null;
    }
  }

  /**
   * 删除指定 agentId 的保护状态文件（可选仅在当前 status 命中 onlyStatuses 时删除）；
   * 全程 fail-open：非法 agentId 或 IO 异常仅记录 warn，不中断主流程。
   */
  async clearGuardStatus(agentId: string, onlyStatuses?: readonly GuardStatusKind[]): Promise<boolean> {
    const targetPath = this.getGuardStatusPath(agentId);
    if (!targetPath) return false;
    let deleted = false;
    const run = this.guardStatusQueue.then(async () => {
      try {
        if (
          !(await assertSafeExistingGuardDir(this.baseDir)) ||
          !(await assertSafeExistingGuardDir(this.guardStatusDir))
        ) {
          this.ignoredHelperGuardExpires.delete(agentId);
          return;
        }
        await assertNotSymlinkFile(targetPath);
        if (onlyStatuses && onlyStatuses.length > 0) {
          let currentStatus: GuardStatusKind | null = null;
          try {
            const raw = await readRegularFileNoFollow(targetPath);
            const parsed = JSON.parse(raw) as Partial<GuardStatusRecord> | null;
            if (
              parsed &&
              typeof parsed === "object" &&
              (parsed.status === "circuit_broken" ||
                parsed.status === "ignored_helper" ||
                parsed.status === "subagent_delivered_skip")
            ) {
              currentStatus = parsed.status;
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
              this.ignoredHelperGuardExpires.delete(agentId);
              return;
            }
            throw err;
          }
          if (!currentStatus || !onlyStatuses.includes(currentStatus)) {
            return;
          }
        }
        await assertSafeExistingGuardDir(this.baseDir);
        await assertSafeExistingGuardDir(this.guardStatusDir);
        await assertNotSymlinkFile(targetPath);
        await unlink(targetPath);
        this.ignoredHelperGuardExpires.delete(agentId);
        deleted = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          this.ignoredHelperGuardExpires.delete(agentId);
          return;
        }
        console.warn(`[context-handoff] 删除 guard-status 失败 (${agentId}):`, err instanceof Error ? err.message : String(err));
      }
    });
    this.guardStatusQueue = run.catch(() => undefined);
    await run;
    return deleted;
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
