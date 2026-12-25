// 引入无 shell 子进程执行器，用于在盘中防穿仓触发时调用 paseo agent stop 纯取消当前回合（不发新 USER_INPUT）；业务背景：消除 activeTurnBehavior: "interrupt" 触发 cr=0 与 activeTurn 抢跑；影响范围：cancelActiveTurnForMidTurn。
import { execFile as nodeExecFile } from "node:child_process";
import { createHash } from "node:crypto";
// 引入异步文件读取，用于按需读取 Paseo config.json 中的 daemon.agentProfiles；业务背景：支持 [rd]/[fe] 子 Agent 同 Provider 模型对齐；影响范围：loadDevWorkerProfile。
import { readFile } from "node:fs/promises";
// 引入本地 HTTP 客户端，用于对控制中心 127.0.0.1:3460 执行 <=300ms 低开销探活；影响范围：defaultProbeControlCenter。
import http from "node:http";
// 引入系统主目录接口，在未设置 PASEO_CONFIG_PATH/PASEO_HOME 时回退至 ~/.paseo/config.json；影响范围：resolvePaseoConfigPath。
import os from "node:os";
// 引入路径模块，用于从 PASEO_HOME 构造 config.json 绝对路径；影响范围：resolvePaseoConfigPath。
import path from "node:path";
import type { PluginAttachmentItem } from "@getpaseo/plugin";
import type { PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { AgentTimelineItem, JsonValue } from "@getpaseo/protocol/agent-types";
import {
  FORK_CONTEXT_SOURCE_ID,
  type HandoffSessionSummary,
  type SilentHandoffStateSnapshot,
  type TriggerManualHandoffInput,
  type TriggerManualHandoffOutput,
} from "../shared/rpc";
import {
  allowsSilentMainHandoff,
  parseProviderModel,
  resolveMainHandoffTriggerMode,
  type ContextHandoffSettings,
} from "../shared/settings";
import {
  AGY_EMPTY_TURN_WARNING_MESSAGE,
  IN_PLACE_HANDOFF_NOTICE_KIND,
  IN_PLACE_HANDOFF_NOTICE_VERSION,
  type InPlaceHandoffNoticeData,
  HANDOFF_NOTICE_KIND,
  HANDOFF_NOTICE_VERSION,
  HANDOFF_PREVIOUS_REPLY_KIND,
  HANDOFF_PREVIOUS_REPLY_VERSION,
  MESSAGE_HANDOFF_ACTION_KIND,
  MESSAGE_HANDOFF_ACTION_VERSION,
  USAGE_LIMIT_NOTICE_KIND,
  USAGE_LIMIT_NOTICE_VERSION,
  type HandoffNoticeData,
  type MessageHandoffActionData,
  type UsageLimitNoticeData,
} from "../shared/timeline";
import { extractLedgerContextFromEntries, type ConstraintLedgerStore } from "./constraint-ledger";
import {
  buildExtractedContext,
  buildForkContextAttachmentText,
  buildForkTitle,
  buildHandoffPrompt,
  buildHandoffTitle,
  buildPreviousReplyCardData,
  buildSilentInPlaceMergedPrompt,
  fetchTimelineWindow,
  truncate,
  // 引入时间线条目类型用于标注跨页尾扫描命中的真实回合页条目；业务背景：CR R3 跨页定位真实回合与 wasCompaction 精确判定；影响范围：scanLatestRealTurnInTail。
  type TimelineEntryLike,
  type TimelinePageLike,
} from "./extractor";
import { redactSecrets } from "./redact";
import { classifyCompletionError, findLastNonEmptyAssistantText, type CompletionErrorKind } from "./network-guard";
// 引入服务端环境变量阈值解析与安全摘要格式化工具，实现 AGENT_CTX_* 优先覆盖插件持久化设置；业务背景：统一插件与 Hook 阈值事实源；影响范围：handleAgentTurnAfter。
import { formatEnvOverridesSummary, resolveEffectiveSettings } from "./env-thresholds";
import { isColdPendingSilentInPlace, resolveColdHandoffConfig } from "./cold-handoff";
import { handoffPeer, hasPendingPermissions, providerFamily, resolveSafeTargetMode } from "./switch-guards";
import type { ModelRouter } from "./model-router";
import {
  extractConversationId,
  GUARD_STATUS_IGNORED_HELPER_TTL_MS,
  GUARD_STATUS_SUBAGENT_DELIVERED_SKIP_TTL_MS,
  HandoffStateStore,
  isHookInterceptSupportedProvider,
  isSilentInPlaceHookSupported,
  mergeRetainedInterceptedMessages,
  type AgentHandoffRecord,
  type PendingArchiveRecord,
  type PendingInPlaceCompactRecord,
  type PendingInPlaceSwitchRecord,
  type PendingInitialPromptRecord,
  type PendingSilentInPlaceRecord,
  type PendingSilentNewSessionRecord,
  type RetainedInterceptedMessage,
} from "./state";

export interface AgentSnapshotLike {
  id: string;
  provider: string;
  model: string | null;
  cwd: string;
  workspaceId?: string | null;
  title: string | null;
  currentModeId: string | null;
  thinkingOptionId?: string | null;
  effectiveThinkingOptionId?: string | null;
  persistence?: { sessionId?: string | null } | null;
  runtimeInfo?: { sessionId?: string | null } | null;
  lastError?: string | null;
  labels?: Readonly<Record<string, string>>;
  metadata?: Readonly<Record<string, JsonValue>>;
  lastUsage?: {
    contextWindowUsedTokens?: number | null;
    contextWindowMaxTokens?: number | null;
  } | null;
  archivedAt?: string | null;
  // 可选会话生命周期状态（如 "closed"），供建后继前后校验会话是否已关闭；业务背景：拦截已关闭子 Agent 晚到接力；影响范围：isSessionInactiveOrArchived。
  status?: string | null;
  updatedAt?: string;
  parentAgentId?: string | null;
  activeTurn?: unknown;
  pendingPermissions?: unknown;
  background?: boolean;
  internal?: boolean;
}

export interface AgentCreateConfig {
  provider: string;
  modeId?: string;
  thinkingOptionId?: string;
}

export interface AgentCreateOptionsLike {
  idempotencyKey?: string;
  config: AgentCreateConfig;
  cwd?: string;
  parent?: string;
  title?: string | null;
  labels?: Record<string, string>;
  metadata?: Record<string, JsonValue>;
  prompt?: string;
}

export interface AgentTextAttachmentLike {
  type: "text";
  mimeType: "text/plain";
  contextKind?: "chat_history";
  title?: string | null;
  text: string;
}

export interface AgentRefLike {
  readonly address?: { serverId: string; agentId: string };
  readonly archivedAt: string | null;
  readonly activeTurn: unknown;
  readonly lastUsage: { contextWindowUsedTokens?: number | null } | null;
  current(): AgentSnapshotLike | null;
  refresh(): Promise<{ agent: AgentSnapshotLike } | null>;
  commands(): Promise<{ commands: ReadonlyArray<{ name: string; kind: string }>; error?: string | null }>;
  queue?: { list(): Promise<{ held: boolean; items: readonly unknown[] }> };
  timeline: {
    refetch(options?: {
      direction?: "tail" | "before" | "after";
      cursor?: { epoch: string; seq: number };
      limit?: number;
      projection?: "projected" | "canonical";
      wholeTurns?: boolean;
    }): Promise<TimelinePageLike>;
    append(item: {
      type: "plugin";
      id: string;
      kind: string;
      version: number;
      data: JsonValue;
    }): Promise<unknown>;
  };
  send(
    text: string,
    options?: {
      // 子 Agent 使用 queue 投递父会话时 @getpaseo/client 要求传发送方 ID；业务背景：插件代发接力通知；影响范围：仅约束 AgentRefLike.send 参数类型
      sourceAgentId?: string;
      messageId?: string;
      activeTurnBehavior?: "interrupt" | "steer" | "queue";
      attachments?: ReadonlyArray<AgentTextAttachmentLike>;
    },
  ): Promise<unknown>;
  archive(): Promise<unknown>;
  // 可选纯取消当前活跃回合能力（若未来 SDK 暴露 cancel() 时优先使用，避免走 CLI 子进程）；影响范围：cancelActiveTurnForMidTurn。
  cancel?: () => Promise<unknown>;
}

export interface PaseoAgentUpdateLike {
  // 区分快照更新与移除事件，与 @getpaseo/client PaseoAgentUpdate 契约对齐；业务背景：盘中上下文超限实时订阅；影响范围：handleAgentUpdateForMidTurn。
  kind: "upsert" | "remove";
  // remove 事件携带的会话 ID；影响范围：清理盘中防抖状态。
  agentId?: string;
  // upsert 事件携带的最新会话快照（含 lastUsage 与 activeTurn）；影响范围：盘中超限判定。
  agent?: AgentSnapshotLike;
}

export interface AgentCreateResultLike {
  id: string;
  archivedAt?: string | null;
  status?: string | null;
}

export interface PaseoServerLike {
  agents: {
    ref(id: string): AgentRefLike;
    create(options: AgentCreateOptionsLike & { cwd: string }): Promise<AgentCreateResultLike>;
    // 可选本地 agent_update 订阅接口，运行态缺失时安全降级 fail-open；业务背景：盘中防穿仓实时观测；影响范围：startMidTurnProtection。
    subscribe?: (handler: (update: PaseoAgentUpdateLike) => void) => () => void;
    // 可选列表订阅激活接口，调用 list({ subscribe: {} }) 启动 daemon 增量推送；业务背景：对齐 @getpaseo/client 订阅流机制；影响范围：startMidTurnProtection。
    list?: (options?: { subscribe?: Record<string, never>; limit?: number }) => Promise<unknown>;
  };
  workspaces: {
    ref(id: string): {
      agents: {
        create(options: AgentCreateOptionsLike): Promise<AgentCreateResultLike>;
      };
    };
  };
  providers?: {
    listAvailable?(): Promise<{
      error?: string | null;
      providers?: ReadonlyArray<{
        provider: string;
        available: boolean;
      }>;
    }>;
    listModels?(provider: string): Promise<{
      error?: string | null;
      models?: ReadonlyArray<{
        id: string;
        isSelectable?: boolean;
        isDefault?: boolean;
        thinkingOptions?: ReadonlyArray<{ id: string }>;
      }>;
    }>;
    listModes?(provider: string): Promise<{
      error?: string | null;
      modes?: ReadonlyArray<{ id: string }>;
    }>;
  };
}

export interface TurnAfterEvent {
  // 兼容 hook payload 可选携带的 labels，支持 resolveSessionRole 统一读取 paseo.session-role；业务背景：消除 hook 与 snapshot 标签口径差异；影响范围：TurnAfterEvent。
  agent: Pick<PluginHookAgent, "id" | "workspaceId" | "parentAgentId" | "provider" | "cwd" | "title" | "background" | "metadata"> & {
    labels?: Readonly<Record<string, string>>;
  };
  turnId: string | null;
  outcome: PluginTurnOutcome;
}

/** `agent.open.before` 请求中用于识别原生切换 provider 与 history 只读打开的最小字段契约；业务背景：适配 Paseo 0.19+ 同 agentId 切换；影响范围：handleAgentOpenBefore。 */
export interface AgentOpenBeforeRequest {
  /** 目标会话 ID；影响范围：锁键与状态读写键。 */
  agentId: string;
  /** 可选所属工作区 ID（对齐 Paseo 0.19+ PluginSessionOpenRequest）；影响范围：契约兼容。 */
  workspaceId?: string | null;
  /** 本次打开请求的目标 provider 标识；影响范围：lastProvider 追踪与变更对比。 */
  provider: string;
  /** 可选工作目录（对齐 Paseo 0.19+ PluginSessionOpenRequest）；影响范围：契约兼容。 */
  cwd?: string;
  /** 会话打开原因（原生切换固定为 create，另有 resume/refresh/import）；影响范围：老 state.json 兼容判定。 */
  reason: "create" | "resume" | "refresh" | "import";
  /** 打开用途（history 为只读回看，interactive 为交互会话）；影响范围：过滤只读打开不误判为切换。 */
  purpose: "interactive" | "history";
  /** 可选会话标题；影响范围：契约兼容。 */
  title?: string | null;
  /** 可选后台辅助会话标记；影响范围：忽略辅助会话。 */
  background?: boolean;
  /** 可选标签映射；影响范围：契约兼容。 */
  labels?: Readonly<Record<string, string>>;
  /** 可选扩展元数据；影响范围：契约兼容。 */
  metadata?: Readonly<Record<string, unknown>>;
}

/** 进程内未提交的原生切换意图记录（替代 open.before 阻塞写盘与提前删待办）；业务背景：P1-1/P1-2/P1-3；影响范围：handleAgentOpenBefore 与 detectNativeSwitchForPending。 */
export interface NativeSwitchIntent {
  agentId: string;
  targetProvider: string;
  reason: AgentOpenBeforeRequest["reason"];
  recordedAtMs: number;
}

export type HandoffLoggerLike = Pick<Console, "info" | "warn" | "error"> & Partial<Pick<Console, "debug">>;

export interface HandoffEngineDeps {
  store: HandoffStateStore;
  getSettings(): Promise<ContextHandoffSettings> | ContextHandoffSettings;
  now?: () => Date;
  logger?: HandoffLoggerLike;
  /** 可选注入的延迟归档定时器调度器；省略时回退进程级默认调度器。影响范围：延迟归档计时与单测可控性。 */
  scheduler?: ArchiveScheduler;
  /** 初检命中同 turnId 或不透明 activeTurn 时的单次短延迟复检时间（ms，默认 500ms）；单测可注入更小值以确定性验证。 */
  activeTurnRecheckDelayMs?: number;
  fetchSwitchAgent?: ModelRouter["fetchSwitchAgent"];
  switchQueueEmpty?: ModelRouter["switchQueueEmpty"];
  executeInPlaceSwitch?: ModelRouter["executeInPlaceHandoffSwitch"];
  hasActiveModelRouteSwitch?: (agentId: string) => boolean;
  /** 仅判外部 context_route 待执行路由锁（不含原地交接自身 inFlightAgents），供 canDispatch 防自锁同时保留外部冲突保护。 */
  hasPendingModelRoute?: (agentId: string) => boolean;
  inPlaceCompactTimeoutMs?: number;
  inPlaceCompactPollIntervalMs?: number;
  /** 可选注入的 Paseo 配置文件路径；未传时按 PASEO_CONFIG_PATH -> PASEO_HOME -> ~/.paseo/config.json 顺序解析；业务背景：支持单测配置隔离；影响范围：子 Agent 开发 Profile 对齐。 */
  paseoConfigPath?: string;
  /** 可选注入的环境变量映射（省略时回退 process.env）；业务背景：支持单测无污染测试 AGENT_CTX_* 覆盖；影响范围：handleAgentTurnAfter 阈值解析。 */
  env?: NodeJS.ProcessEnv;
  /** 可选注入的阈值 .env 文件路径（传 null 禁用文件读取，省略时按 AGENT_CTX_ENV_FILE -> ~/.agents/env/context-thresholds.env 解析）；业务背景：支持单测与宿主环境隔离；影响范围：handleAgentTurnAfter 阈值解析。 */
  thresholdEnvFile?: string | null;
  /** 可选注入的盘中防穿仓状态追踪器，统一管理按 agentId+turn 去重防抖与 pending 标记；业务背景：关联 subscribe 预警与 turn.after 承接；影响范围：startMidTurnProtection 与 handleAgentTurnAfter。 */
  midTurnTracker?: MidTurnHandoffTracker;
  /** 可选注入的原生切换内存意图表；未传时按 store 实例在 WeakMap 中自动隔离；影响范围：handleAgentOpenBefore 与 detectNativeSwitchForPending。 */
  pendingSwitchIntents?: Map<string, NativeSwitchIntent>;
  /** 原生切换意图宽限 TTL（毫秒，默认 30_000ms），超时未提交则视为切换未发生并恢复正常待办；影响范围：detectNativeSwitchForPending。 */
  switchIntentTtlMs?: number;
  /** 可选注入的盘中纯取消执行器（单测隔离与自定义运行时取消用）；影响范围：cancelActiveTurnForMidTurn。 */
  cancelAgent?: (agentId: string) => Promise<void>;
  /** 可选注入的无 shell 子进程执行器，用于单测审计 paseo agent stop argv/env；影响范围：cancelActiveTurnForMidTurn。 */
  execFile?: MidTurnExecFileFn;
  /** 可选注入的 L2 滚动约束账本存储；自动与手动 Handoff 时以 fail-open 方式并入交接 Prompt。 */
  ledgerStore?: ConstraintLedgerStore;
  /** 可选注入的控制中心探活函数（默认 <=300ms 探测 127.0.0.1:3460，失败静默返回 false）。 */
  probeControlCenter?: () => Promise<boolean>;
  /** 静默主会话交接状态变更通知回调（用于向客户端 subscription 实时推送最新待办快照）。 */
  onSilentHandoffStateChange?: () => void;
}

/** 盘中防穿仓调用 paseo agent stop 的无 shell execFile 函数签名；影响范围：HandoffEngineDeps.execFile。 */
export type MidTurnExecFileFn = (
  file: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeout?: number; windowsHide?: boolean },
) => Promise<{ stdout: string; stderr: string }>;

const COMPACT_COMMAND = "/compact";
const COMPACT_REENTRY_RE = /^\/compact(?:\s|$)/i;
const COMPACT_RESET_RATIO = 0.85;
/** 静默原地切换遇到瞬态失败（switch_busy / 瞬态 confirmed_failure）时的最大重试次数上限，超限自动解除拦截与 marker。 */
const MAX_SILENT_IN_PLACE_TRANSIENT_RETRIES = 2;
/** AI 多仓建区只读规划会话角色标识与新建后继白名单透传元数据键。 */
const PLANNING_READONLY_ROLE = "planning-readonly";
const CARRIED_MULTI_REPO_METADATA_KEYS = ["multiRepoRole", "multiRepoWorkspaceId"] as const;
const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";
const PARENT_SERVER_ID_LABEL = "paseo.parent-server-id";
// 定义主/子会话权威角色标签键名，与 session-dock 共用；业务背景：彻底消除无前缀子 Agent 自动接力与主控 Handoff 撞车；影响范围：resolveSessionRole 与新建接力 labels。
const SESSION_ROLE_LABEL = "paseo.session-role";
// 匹配剥离零个或多个前导 [Handoff] 后的行首开发角色标签（[rd]/[fe]，忽略大小写）；业务背景：限定仅开发角色子 Agent 触发同 Provider 模型对齐；影响范围：matchDevSubagentTitleTag。
const DEV_SUBAGENT_TITLE_RE = /^\s*(?:\[Handoff\]\s*)*\[(rd|fe)\]/i;
// 开发子 Agent 对齐优先查找的 Paseo Profile ID，已对齐 ~/.paseo/config.json 实际配置 worker-dev；业务背景：修正无效 worker-agy-neon 导致开发 Profile 匹配退化；影响范围：loadDevWorkerProfile。
const DEV_WORKER_PROFILE_ID = "worker-dev";
// 备选开发 Profile 检索模式：缺少固定 ID 时匹配 notes 含 [rd] 或 [fe] 的首个有效 Profile；影响范围：loadDevWorkerProfile。
const DEV_PROFILE_NOTES_RE = /\[(rd|fe)\]/i;
// 连续接力深度标签键名，用于读写并累计当前会话接力跳数（1 起算）；业务背景：支持多跳接力后思考强度阶梯降档；影响范围：resolveNextHandoffHop 与 create 标签。
const HANDOFF_HOP_LABEL = "context-handoff.hop";
// 盘中防穿仓触发倍率（>= handoffTokens * 1.1 时发送单次优雅让出回合信号）；业务背景：避免单回合工具循环撑爆上下文窗口；影响范围：handleAgentUpdateForMidTurn。
const MID_TURN_OVERFLOW_MULTIPLIER = 1.1;
// 同 Provider 多跳接力思考强度阶梯降档映射（xhigh -> high -> medium，封底 medium）；业务背景：连续接力降低高耗档位；影响范围：stepDownThinkingOption。
const THINKING_STEP_DOWN_MAP: Readonly<Record<string, string>> = {
  // 最高档降一档至 high；影响范围：nextHop >= 2。
  xhigh: "high",
  // 高档降一档至 medium；影响范围：nextHop >= 2。
  high: "medium",
};
// 匹配子 Agent 末轮明确交付完结的正向信号（如全部/全链路/完整/终审/最终/收口/交付完成、报告落盘、结论 PASS 或 WARN）；业务背景：避免已完结子 Agent 在末轮高上下文时触发无意义晚到接力，同时防止宽泛阶段性验收误判；影响范围：isSubagentFinalDeliveryCompleted。
const SUBAGENT_FINAL_DELIVERY_POSITIVE_RE =
  /(?:已完成[^\n。]{0,120}(?:全部|所有|全链路|完整|终审|最终|收口|交付|本地(?:中文)?提交)|(?:全部|所有)(?:任务|改造|修复|工作|检查|单测|验收|测试)?(?:均)?已(?:全部)?(?:完成|完结|通过|交付|提交)|(?:最终|验收|审查|调研|汇总)?(?:交付)?报告(?:均)?已?(?:落盘|生成|输出|写入|完成)|所有[^\n。]{0,40}报告(?:均)?(?:已)?落盘|任务(?:已)?(?:全部)?(?:完结|收口完成)|交付(?:完成|完毕)|(?:总体|最终|验收|审查|终审)?结论[：:]\s*(?:PASS|WARN|APPROVE|APPROVED|LGTM|通过|已完成)|(?:verdict|final\s+status)[：:]\s*(?:PASS|APPROVED?|COMPLETED|DONE)|all\s+(?:tasks?|work|checks?|tests?)\s+(?:completed|passed)|final\s+(?:delivery|report)\s+(?:completed|saved|written))/i;
// 匹配子 Agent 末轮仍含未完待续、阶段性/部分完成、待确认、超限交接、失败待修、进行中排查或暂停阻塞的负向信号；业务背景：只要存在未完或交接信号就必须放行 Handoff 防止漏接；影响范围：isSubagentFinalDeliveryCompleted。
const SUBAGENT_INCOMPLETE_OR_HANDOFF_RE =
  /(?:未完待续|尚未完成|未完成|仍待完成|还需继续|待继续|仍在(?:排查|处理|分析|定位|调试|修复|验证|进行)|接下来(?:还需|需要|将)|下一步(?:将|继续|需要)|请(?:接力|继续|接手)|需要接力|交接下一棒|接力快照|交接快照|context\s*handoff|接近\s*(?:200k|250k|阈值|上限)|上下文(?:超限|预警|已满)|盘中(?:中断|逼停)|任务暂停|已暂停|仍未通过|仍有失败|尚有失败|待修复|失败待修|(?:仍有|尚有|存在)[^\n。]{0,12}(?:失败|待修|缺陷|阻塞|未通过)|(?:有\s*)?(?:[1-9]\d*|[一二三四五六七八九十两])\s*(?:项|个|处|条)(?:检查|用例|测试|任务|问题)?(?:未通过|失败|阻塞|待修)|(?:第一|第\s*[1-9一二三四五]|上|初|首|当前|本)阶段(?:验收|排查|改造|修复|检查|工作)?|部分(?:完成|验收|排查|检查|通过|修复)|后续(?:阶段|步骤|任务)?(?:待|将|还|需)|(?:还|尚)未开始|待安排|仍需(?:人工)?确认|已阻塞|被阻塞|遇到阻塞|存在阻塞|to be continued|not yet complete|incomplete|remaining work|will continue|handoff snapshot)/i;
/** Node.js setTimeout 最大合法延时（2^31 - 1 ms，约 24.85 天），超限会溢出并立即触发；影响范围：ArchiveScheduler 分段定时。 */
export const MAX_TIMEOUT_MS = 2_147_483_647;
/** 旧会话到期时若仍存在 activeTurn，则延后 60s 重试归档；影响范围：executePendingArchive。 */
const ACTIVE_TURN_RETRY_MS = 60_000;
/** 初检命中同 turnId 刷新滞后或不透明 activeTurn 时的单次短延迟复检默认延时（500ms）；影响范围：runAgentTurnAfter。 */
const DEFAULT_ACTIVE_TURN_RECHECK_DELAY_MS = 500;
/** 匹配会话已归档或已从宿主移除的时间线/刷新异常特征（大小写不敏感）；影响范围：timeline.append 与复检降级。 */
const ARCHIVED_TIMELINE_ERROR_RE = /\bunknown agent\b|\b(?:agent|session)(?:\s+[\w.:'"-]+)?\s+(?:(?:is|was|has been)\s+)?(?:already\s+)?archived\b|\barchived (?:agent|session)\b|\bis (?:already )?archived\b/i;
// 尾回合扫描允许向前翻页的最大总页数（含首次 tail 页），防止纯插件历史或异常游标触发死循环与过量 RPC；业务背景：CR R3 P1 跨页向前查找真实回合；影响范围：scanLatestRealTurnInTail。
const MAX_TAIL_TURN_SCAN_PAGES = 10;
// 时间线检索 provider_switch 条目时每页最大条目数与翻页上限，避免长会话回溯过深或无限循环；业务背景：原生切换执行期时间线兜底；影响范围：checkProviderSwitchInTimeline。
const PROVIDER_SWITCH_SCAN_PAGE_SIZE = 50;
const MAX_PROVIDER_SWITCH_SCAN_PAGES = 10;
/** 原生切换意图默认宽限 TTL（30s），覆盖 open.before 到目标启动提交窗口；影响范围：detectNativeSwitchForPending。 */
const DEFAULT_SWITCH_INTENT_TTL_MS = 30_000;
/** 状态未决（indeterminate）时延迟归档短重试间隔（4s）；影响范围：executePendingArchive。 */
const SHORT_INDETERMINATE_ARCHIVE_RETRY_MS = 4_000;
/** 恢复期因未过期内存切换意图跳过重投时，在意图到期后追加的复核缓冲时间（ms）；影响范围：P1-3 定时复核。 */
const PROMPT_RECOVERY_INTENT_BUFFER_MS = 500;
/** 恢复期因临时读取/网络错误跳过重投时的指数退避基础延时（ms）；影响范围：P1-3 有界重试。 */
const PROMPT_RECOVERY_RETRY_BASE_MS = 4_000;
/** 恢复期临时错误定时复核的最大重试次数（防无限重调度泄露）；影响范围：P1-3 有界重试。 */
const MAX_PROMPT_RECOVERY_RETRIES = 3;
/** 按 HandoffStateStore 实例隔离默认内存切换意图表，防止跨测试或跨插件实例串扰；影响范围：getSwitchIntentMap。 */
const storeSwitchIntentMaps = new WeakMap<HandoffStateStore, Map<string, NativeSwitchIntent>>();
/** 按 HandoffStateStore 实例隔离手动 Fork intentKey 幂等结果缓存，防连点重复建会话。 */
const storeManualIntentMaps = new WeakMap<HandoffStateStore, Map<string, TriggerManualHandoffOutput>>();
const MAX_MANUAL_REVOKED_REVISION_ENTRIES = 500;
/** 按 HandoffStateStore 实例隔离已撤销创建代次表，防止孤儿归档后同 intentKey 重试重放已归档目标。 */
const storeManualRevokedRevisions = new WeakMap<HandoffStateStore, Map<string, number>>();

function getManualIntentMap(deps: HandoffEngineDeps): Map<string, TriggerManualHandoffOutput> {
  let map = storeManualIntentMaps.get(deps.store);
  if (!map) {
    map = new Map<string, TriggerManualHandoffOutput>();
    storeManualIntentMaps.set(deps.store, map);
  }
  return map;
}

function getManualRevokedRevisions(deps: HandoffEngineDeps): Map<string, number> {
  let map = storeManualRevokedRevisions.get(deps.store);
  if (!map) {
    map = new Map<string, number>();
    storeManualRevokedRevisions.set(deps.store, map);
  }
  return map;
}

function bumpManualRevokedRevision(deps: HandoffEngineDeps, key: string): number {
  const revisions = getManualRevokedRevisions(deps);
  const next = (revisions.get(key) ?? 0) + 1;
  if (revisions.has(key)) {
    revisions.delete(key);
  } else if (revisions.size >= MAX_MANUAL_REVOKED_REVISION_ENTRIES) {
    const oldestKey = revisions.keys().next().value;
    if (oldestKey) revisions.delete(oldestKey);
  }
  revisions.set(key, next);
  return next;
}

interface ForkAttachmentCacheEntry {
  targetAgentId: string;
  sourceAgentId: string;
  cwd: string;
  item: PluginAttachmentItem;
}

const MAX_FORK_CACHE_ENTRIES = 50;
const MAX_FORK_SEARCH_RESULTS = 20;
/** 按 HandoffStateStore 实例隔离已生成的 Fork 上下文附件缓存，供 + 号附件源检索复挂。 */
const storeForkAttachmentCaches = new WeakMap<HandoffStateStore, Map<string, ForkAttachmentCacheEntry>>();

function getForkAttachmentCache(deps: HandoffEngineDeps): Map<string, ForkAttachmentCacheEntry> {
  let cache = storeForkAttachmentCaches.get(deps.store);
  if (!cache) {
    cache = new Map<string, ForkAttachmentCacheEntry>();
    storeForkAttachmentCaches.set(deps.store, cache);
  }
  return cache;
}

function recordForkAttachmentCache(deps: HandoffEngineDeps, entry: ForkAttachmentCacheEntry): void {
  const cache = getForkAttachmentCache(deps);
  if (cache.has(entry.targetAgentId)) {
    cache.delete(entry.targetAgentId);
  } else if (cache.size >= MAX_FORK_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }
  cache.set(entry.targetAgentId, entry);
}

export type MainTurnWorkflowState = "in_progress" | "settled";

/** 主会话智能分流聚焦回复末尾字符窗口，避免早先段落引用历史上下文误触发。 */
const MAIN_WORKFLOW_TAIL_WINDOW_CHARS = 1200;

/** 主会话单 Turn 硬停自白首句检查窗口（Hook 规范要求在首句明示，防止后附长 UI 卡把首句挤出 tailWindow）。 */
const MAIN_HARD_CTX_LOCK_HEAD_WINDOW_CHARS = 300;

/** 本轮工具调用被 personal_core_guard 单 Turn 硬停防线阻断的特征错误。 */
const MAIN_HARD_CTX_TOOL_ERROR_RE = /\[单Turn硬停防线\]|单Turn硬阻断线/i;

/** 主会话助手因单 Turn 硬停防线被迫停手并告知工具锁死的特征文案（覆盖首句与末段复述）。 */
const MAIN_HARD_CTX_REPLY_RE =
  /工具已达\s*\d+\s*K\s*硬停锁死|\[单Turn硬停防线\]|(?:当前会话的)?(?:查询\/执行)?工具已被(?:安全门禁|硬停|硬阻断)?锁(?:死|定)|(?:上下文)?已达\s*\d+\s*K\s*(?:单Turn)?硬(?:停|阻断)(?:上限|线|锁死)/i;

/** 主会话回复末段命中明确「流程正在推进 / 未完待续」信号。 */
const MAIN_ACTIVE_WORKFLOW_RE =
  /未完待续|接下来(?:我将|我来|会|立即|马上|直接|继续)|下一步(?:我将|我来|立即|马上|直接|自动|继续)|正在(?:继续|推进|执行|排查|修复|编译|运行|验证|构建)|继续推进(?:后续|剩余|下一)?|稍后(?:继续|执行|同步)|remaining steps|continuing with|next i will|i(?:'ll| will) (?:now |immediately )?(?:continue|proceed|run|implement|fix|verify)/i;

/** 主会话回复末段命中明确「等待用户确认 / 选择 / 回复 / 审批」信号（纯用户决策信号，绝不混入阶段交付词组）。 */
const MAIN_WAITING_FOR_USER_RE =
  /请(?:直接)?(?:选择|确认|回复|拍板|告知|补充|决定|审批|指示|提供|授权)|请(?:在上方|点击上方|从上方).{0,16}(?:选择|拍板|确认|按钮|卡片)|等待(?:你|您|用户)(?:确认|回复|选择|拍板|审批|输入|指令)|是否(?:需要|要|继续|开始|执行|提交|推送|合并|部署)|要不要|需要我(?:继续|帮|进一步)|如需(?:继续|调整|修改|排查|补充)|你(?:希望|想|倾向于)(?:怎么|哪种|哪个|先)|请告诉我(?:你的|您的|选择|决定)|which option|please (?:confirm|choose|select|reply|let me know)/i;

/** 主会话回复末段命中「交付收口完成」信号（仅在无未完成 todo 时对冲推进词，严禁覆盖未完成 todo）。 */
const MAIN_DELIVERY_SETTLED_RE =
  /已完成上下文交接|(?:全部|均已)完成|已全部(?:落地|提交|推送|收口|交付)|已(?:提交|推送)至/i;

/**
 * 判定主会话本轮处于「流程进行中（in_progress）」还是「已收口等待用户输入（settled）」：
 * 1) 非正常完成或盘中强刹 -> in_progress；
 * 2) 本轮仍有 running/pending tool_call，或存在命中 [单Turn硬停防线] 的 failed tool_call -> in_progress；
 * 3) 本轮无非空助手文本（空回复/静默中断），或助手首段/末段明确宣告工具已达硬停锁死 -> in_progress；
 * 4) 最新 todo 存在未完成项时：除非末段明确在等待用户确认/拍板且无自动推进信号，否则判 in_progress；
 * 5) 无未完成 todo 时：若末段明确命中自动推进信号且无等待用户信号判 in_progress，否则判 settled。
 */
export function classifyMainTurnWorkflowState(params: {
  outcomeKind: TurnAfterEvent["outcome"]["kind"];
  isMidTurnTriggered: boolean;
  entries?: readonly TimelineEntryLike[];
  tailEntries?: readonly TimelineEntryLike[];
  turnId?: string;
}): MainTurnWorkflowState {
  if (params.outcomeKind !== "completed" || params.isMidTurnTriggered) {
    return "in_progress";
  }
  const timeline =
    params.entries && params.entries.length > 0
      ? params.entries
      : (params.tailEntries ?? []);
  const turnId = params.turnId?.trim() ?? "";
  const turnEntries = turnId
    ? timeline.filter((entry) => entry.turnId === turnId)
    : timeline;

  for (const entry of turnEntries) {
    if (entry.item.type === "tool_call") {
      const status = (entry.item as { status?: unknown }).status;
      if (status === "running" || status === "pending") {
        return "in_progress";
      }
      // 本轮真实触发单 Turn 硬停防线工具阻断时强制判 in_progress，确保 smart 模式立刻自动交接而非挂静默待切。
      if (status === "failed") {
        const rawErr = (entry.item as { error?: unknown }).error;
        const errText =
          typeof rawErr === "string"
            ? rawErr
            : rawErr != null
              ? JSON.stringify(rawErr)
              : "";
        if (errText && MAIN_HARD_CTX_TOOL_ERROR_RE.test(errText)) {
          return "in_progress";
        }
      }
    }
  }

  const assistantTexts: string[] = [];
  for (const entry of turnEntries) {
    if (entry.item.type === "assistant_message" && typeof entry.item.text === "string") {
      const trimmed = entry.item.text.trim();
      if (trimmed) assistantTexts.push(trimmed);
    }
  }
  if (assistantTexts.length === 0) {
    return "in_progress";
  }

  // 仅对匹配副本剥离 Markdown 行内装饰符，聚焦回复首尾窗口以防中间段落引用历史上下文误触发。
  const normalizedFull = stripMarkdownInlineDecorations(assistantTexts.join("\n"));
  const headWindow =
    normalizedFull.length > MAIN_HARD_CTX_LOCK_HEAD_WINDOW_CHARS
      ? normalizedFull.slice(0, MAIN_HARD_CTX_LOCK_HEAD_WINDOW_CHARS)
      : normalizedFull;
  const tailWindow =
    normalizedFull.length > MAIN_WORKFLOW_TAIL_WINDOW_CHARS
      ? normalizedFull.slice(-MAIN_WORKFLOW_TAIL_WINDOW_CHARS)
      : normalizedFull;
  // 助手在首句或末段宣告 320K 等单 Turn 工具硬停锁死时（即使未再调工具且历史 Todo 全勾），必须判 in_progress 立刻自动交接。
  if (MAIN_HARD_CTX_REPLY_RE.test(headWindow) || MAIN_HARD_CTX_REPLY_RE.test(tailWindow)) {
    return "in_progress";
  }
  const hasActiveWorkflowSignal = MAIN_ACTIVE_WORKFLOW_RE.test(tailWindow);
  const hasWaitingForUserSignal = MAIN_WAITING_FOR_USER_RE.test(tailWindow);
  const hasDeliverySettledSignal = MAIN_DELIVERY_SETTLED_RE.test(tailWindow);

  let latestTodoItems: ReadonlyArray<{ completed?: boolean; status?: string }> | null = null;
  for (const entry of timeline) {
    if (entry.item.type === "todo" && Array.isArray(entry.item.items)) {
      latestTodoItems = entry.item.items as ReadonlyArray<{ completed?: boolean; status?: string }>;
    }
  }
  const hasUnfinishedTodo = Boolean(
    latestTodoItems &&
      latestTodoItems.some(
        (item) =>
          item.completed === false ||
          item.status === "pending" ||
          item.status === "in_progress",
      ),
  );

  if (hasUnfinishedTodo) {
    // 存在未完成 todo 时，仅当末段明确等待用户拍板/确认/回复且无自动推进信号时才判 settled，绝不被阶段完成词组误覆盖。
    if (hasWaitingForUserSignal && !hasActiveWorkflowSignal) {
      return "settled";
    }
    return "in_progress";
  }

  if (hasActiveWorkflowSignal && !hasWaitingForUserSignal && !hasDeliverySettledSignal) {
    return "in_progress";
  }
  return "settled";
}

/**
 * 单一事实源判定：本轮主会话阈值交接是否采用静默防重模式（A1 静默新建 / B1 静默原地待切）。
 * 严格不变量：子会话（subagent）与盘中强刹（failed/canceled 或 midTurnTracker 触发）始终返回 false，保持自动续跑。
 */
export function shouldUseSilentMainHandoff(params: {
  settings: Partial<Pick<ContextHandoffSettings, "mainHandoffTriggerMode" | "silentMainHandoff">>;
  role: "main" | "subagent";
  outcomeKind: TurnAfterEvent["outcome"]["kind"];
  isMidTurnTriggered: boolean;
  workflowState?: MainTurnWorkflowState;
  entries?: readonly TimelineEntryLike[];
  tailEntries?: readonly TimelineEntryLike[];
  turnId?: string;
}): boolean {
  if (
    params.role !== "main" ||
    params.outcomeKind !== "completed" ||
    params.isMidTurnTriggered
  ) {
    return false;
  }
  const mode = resolveMainHandoffTriggerMode(params.settings);
  if (mode === "auto") return false;
  if (mode === "silent") return true;
  const state =
    params.workflowState ??
    classifyMainTurnWorkflowState({
      outcomeKind: params.outcomeKind,
      isMidTurnTriggered: params.isMidTurnTriggered,
      entries: params.entries,
      tailEntries: params.tailEntries,
      turnId: params.turnId,
    });
  return state === "settled";
}

/** 检索当前插件实例内存缓存中可供 + 号附件源重新挂载的 Fork 上下文快照。 */
export function searchForkAttachments(
  deps: HandoffEngineDeps,
  input: { query: string; agentId?: string },
): { items: PluginAttachmentItem[] } {
  const cache = getForkAttachmentCache(deps);
  const query = input.query.trim().toLowerCase();
  const targetFilter = input.agentId?.trim();
  const entries = [...cache.values()].reverse();
  const items: PluginAttachmentItem[] = [];

  for (const entry of entries) {
    if (targetFilter && entry.targetAgentId !== targetFilter && entry.sourceAgentId !== targetFilter) {
      continue;
    }
    if (query) {
      const hay = [
        entry.item.title,
        entry.item.subtitle ?? "",
        entry.targetAgentId,
        entry.sourceAgentId,
        entry.cwd,
        entry.item.text,
      ]
        .join("\n")
        .toLowerCase();
      if (!hay.includes(query)) continue;
    }
    items.push(entry.item);
    if (items.length >= MAX_FORK_SEARCH_RESULTS) break;
  }

  return { items };
}

/** 默认控制中心本地探活：以 <=300ms 超时向 127.0.0.1:3460 发轻请求，任何异常静默返回 false。 */
export function defaultProbeControlCenter(timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const req = http.get(
      {
        host: "127.0.0.1",
        port: 3460,
        path: "/",
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        finish(true);
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      finish(false);
    }, timeoutMs);
    req.on("error", () => finish(false));
    req.on("timeout", () => {
      req.destroy();
      finish(false);
    });
  });
}

/** fail-open 落盘 48KB 详档上下文，写入失败仅记录告警不阻断 4KB 主交接链路。 */
async function writeFullTranscriptSafe(
  deps: HandoffEngineDeps,
  agentId: string,
  content: string,
  now: Date,
  logger: Pick<Console, "info" | "warn" | "error">,
): Promise<string | null> {
  try {
    return await deps.store.writeFullHandoffTranscript(agentId, content, now);
  } catch (err) {
    logger.warn(`[context-handoff] 写入 48KB 详档失败 (fail-open, ${agentId}):`, errorText(err));
    return null;
  }
}

/** fail-open 读取指定会话的 L2 滚动约束账本摘要字段，异常或缺失时返回 null。 */
async function readLedgerContextSafe(
  deps: HandoffEngineDeps,
  agentId: string,
  logger: Pick<Console, "info" | "warn" | "error">,
): Promise<{ originalGoal?: string | null; constraints?: readonly string[] } | null> {
  if (!deps.ledgerStore) return null;
  try {
    const ledger = await deps.ledgerStore.readLedger(agentId);
    if (!ledger) return null;
    return {
      originalGoal: ledger.originalGoal,
      constraints: ledger.constraints,
    };
  } catch (err) {
    logger.warn(`[context-handoff] 读取 L2 约束账本失败 (fail-open, ${agentId}):`, errorText(err));
    return null;
  }
}

function findLastAssistantEntryForTurn(
  entries: readonly TimelineEntryLike[],
  turnId: string,
): TimelineEntryLike | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry) continue;
    if (entry.turnId && entry.turnId !== turnId) continue;
    if (
      entry.item.type === "assistant_message" &&
      typeof entry.item.text === "string" &&
      entry.item.text.trim().length > 0
    ) {
      return entry;
    }
  }
  return null;
}

/** 处理额度/配额触顶（usage_limit）：跳过自动 Handoff 与 /compact，探测控制中心状态并向时间线写入引导卡片。 */
async function handleUsageLimitDetected(params: {
  deps: HandoffEngineDeps;
  agent: TurnAfterEvent["agent"];
  snapshot: AgentSnapshotLike;
  session: AgentRefLike;
  effectiveTurnId: string;
  reasonText: string;
  valid: () => boolean;
  now: Date;
  logger: HandoffLoggerLike;
}): Promise<void> {
  const { deps, agent, snapshot, session, effectiveTurnId, reasonText, now, logger } = params;
  deps.midTurnTracker?.clearPending(agent.id);
  // idle 补检和 turn.after 可能命中同一真实回合。探测前占位，随会话生命周期清理。
  const turns = getScheduler(deps).turnCycle(agent.id).usageLimitTurns;
  if (turns.includes(effectiveTurnId)) return;
  turns.push(effectiveTurnId);
  if (turns.length > 32) turns.shift();
  const rawTokens = snapshot.lastUsage?.contextWindowUsedTokens ?? session.lastUsage?.contextWindowUsedTokens ?? 0;
  const usedTokens = Number.isFinite(rawTokens) && rawTokens > 0 ? rawTokens : 0;
  const controlCenterAvailable = await (deps.probeControlCenter ?? defaultProbeControlCenter)().catch(() => false);
  const safeReason = truncate(redactSecrets(reasonText.trim()), 240) || "检测到模型额度或配额已触顶";
  const noticeData: UsageLimitNoticeData = {
    agentId: agent.id,
    provider: snapshot.provider || agent.provider,
    model: snapshot.model ?? null,
    usedTokens,
    reason: safeReason,
    controlCenterAvailable,
    createdAt: now.toISOString(),
  };
  if (params.valid() && await canAppendTimeline(session, agent.id, logger,
      () => !!deps.ledgerStore?.isArchived(agent.id)) && params.valid()) {
    await session.timeline
      .append({
        type: "plugin",
        id: `context-handoff-usage-limit-${agent.id}-${effectiveTurnId}`,
        kind: USAGE_LIMIT_NOTICE_KIND,
        version: USAGE_LIMIT_NOTICE_VERSION,
        data: noticeData,
      })
      .catch((err) => {
        if (isArchivedTimelineError(err)) {
          logger.debug?.(`[context-handoff] 跳过已归档/缺失会话 ${agent.id} 的额度触顶引导卡片:`, errorText(err));
          return;
        }
        logger.warn(`[context-handoff] 追加额度触顶引导卡片失败 (${agent.id}):`, errorText(err));
      });
  }
  logger.info(
    `[context-handoff] ${agent.id} 回合 ${effectiveTurnId} 命中额度触顶 (usage_limit)，已跳过自动 Handoff 与 /compact (controlCenter=${controlCenterAvailable})`,
  );
}

function getSwitchIntentMap(deps: HandoffEngineDeps): Map<string, NativeSwitchIntent> {
  if (deps.pendingSwitchIntents) return deps.pendingSwitchIntents;
  let map = storeSwitchIntentMaps.get(deps.store);
  if (!map) {
    map = new Map<string, NativeSwitchIntent>();
    storeSwitchIntentMaps.set(deps.store, map);
  }
  return map;
}

export interface ArchiveSchedulerOptions {
  now?: () => Date;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  logger?: HandoffLoggerLike;
}

/** 真实在途新回合触发的轻量待补检状态：供后续 turn.after 或空闲更新补查高水位，不设循环定时器。 */
export interface DeferredActiveTurnCheck {
  event: TurnAfterEvent;
  recordedAtMs: number;
}

/**
 * 延迟归档定时器调度器：
 * 1) 对同一 oldAgentId 至多保留一个活动定时器（幂等覆盖）；
 * 2) 对超过 Node.js 2^31-1 ms 上限的延时自动分段续接，避免 TimeoutOverflowWarning 立即触发；
 * 3) 默认调用 timer.unref() 且支持 dispose() 集中销毁。
 * 业务背景：支持可配置的旧会话延迟归档；影响范围：handoff-engine 与 index.server.ts 生命周期。
 */
export type RemoveVerificationOutcome =
  | { status: "alive"; agent: AgentSnapshotLike }
  | { status: "invalid"; reason: string; errorCode?: string };

const SAFE_ERROR_CODE_RE =
  /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOENT|EACCES|EPERM|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EPIPE|EADDRNOTAVAIL|ABORT_ERR|ERR_IPC_DISCONNECTED)\b/;

/** 仅提取固定白名单错误码，避免在 remove 核验或兜底拉取诊断日志中输出自由文本。 */
function extractSafeErrorCode(error: unknown): string {
  const rawCode =
    error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code.trim()
      : "";
  if (rawCode && SAFE_ERROR_CODE_RE.test(rawCode)) {
    return rawCode.match(SAFE_ERROR_CODE_RE)![1]!;
  }
  const match = errorText(error).match(SAFE_ERROR_CODE_RE);
  return match ? match[1]! : "unknown";
}

const MAX_REMOVE_VERIFY_PASSES = 4;
const MAX_INVALIDATION_DIAGNOSTIC_ENTRIES = 256;
const MAX_AGENT_EVENT_SEQ_ENTRIES = 1024;

export class ArchiveScheduler {
  // 压缩复核与切换互斥，共用同一会话的取消信号，覆盖已唤醒但仍在等待 I/O 的任务。
  private readonly switchTimers = new Map<string, unknown>();
  private readonly inPlaceTimers = new Map<string, unknown>();
  // null 只保留超时切换的更新入口，不保留计时器或允许迟到的 RPC 回退新建。
  private readonly inPlaceJobs = new Map<string, AbortController | null>();
  private readonly timers = new Map<string, unknown>();
  // 对称维护按 agentId 去重的未决重投定时复核映射，防止与延迟归档定时器相互覆盖；影响范围：P1-3 定时复核。
  private readonly promptRecoveryTimers = new Map<string, unknown>();
  // 按 agentId 去重的 activeTurn 单次短延迟复检定时器映射，受 archive 与 dispose 统一清理防泄漏。
  private readonly activeTurnRecheckTimers = new Map<string, unknown>();
  // 真实在途新回合登记的轻量待补检映射，仅在后续 turn.after / idle 补检、归档或 dispose 时清理。
  private readonly deferredActiveTurnChecks = new Map<string, DeferredActiveTurnCheck>();
  // 防止高频 agent_update 空闲事件并发重入同一 agentId 的补检队列。
  private readonly idleRecheckInFlight = new Set<string>();
  private nextEpoch = 0;
  private nextEventSeq = 0;
  private nextInvalidationSeq = 0;
  private readonly turnCycles = new Map<string, { epoch: number; idleSeq: number; usageLimitTurns: string[] }>();
  // 按 agentId 记录单调递增的外部事件序号（有界缓存，dispose 时释放），供复核与投递边界检测异步等待期间的新事件。
  private readonly agentEventSeqs = new Map<string, number>();
  // 按 agentId 记录显式失效次数（如核验失败、确认删除/关闭/归档），防止重试重置基线复活旧任务。
  private readonly invalidationSeqs = new Map<string, number>();
  // 记录每个会话最近一次周期失效原因（有界缓存，供脱敏诊断日志输出，不含正文或凭据）。
  private readonly lastCycleInvalidation = new Map<string, { epoch: number; reason: string }>();
  // 追踪未核实 remove 的在途权威核验（按 agentId 去重并按最新到达序重验，仅覆盖 verifyOnce+同步落定，绝不跨锁/复核持有）。
  private readonly pendingRemoveStates = new Map<
    string,
    { seq: number; kind: "remove" | "live"; promise: Promise<RemoveVerificationOutcome | null> | null }
  >();

  // 清除后同 ID 再出现会分配新代数，已启动的定时回调也不能跨代写回。
  turnCycle(id: string) {
    let cycle = this.turnCycles.get(id);
    if (!cycle) {
      cycle = { epoch: ++this.nextEpoch, idleSeq: 0, usageLimitTurns: [] };
      if (!this.disposed) this.turnCycles.set(id, cycle);
    }
    return cycle;
  }

  getCycleEpoch(id: string): number | null {
    return this.turnCycles.get(id)?.epoch ?? null;
  }

  noteAgentEvent(id: string): number {
    if (this.disposed) return this.nextEventSeq;
    const seq = ++this.nextEventSeq;
    if (!this.agentEventSeqs.has(id) && this.agentEventSeqs.size >= MAX_AGENT_EVENT_SEQ_ENTRIES) {
      const oldestKey = this.agentEventSeqs.keys().next().value;
      if (oldestKey !== undefined) this.agentEventSeqs.delete(oldestKey);
    }
    this.agentEventSeqs.set(id, seq);
    return seq;
  }

  getAgentEventSeq(id: string): number {
    return this.agentEventSeqs.get(id) ?? 0;
  }

  getInvalidationSeq(id: string): number {
    return this.invalidationSeqs.get(id) ?? 0;
  }

  getInvalidationReason(id: string, epoch: number): string | null {
    if (this.disposed) return "scheduler_disposed";
    const entry = this.lastCycleInvalidation.get(id);
    return entry && entry.epoch === epoch ? entry.reason : null;
  }

  hasPendingRemove(id: string): boolean {
    return Boolean(this.pendingRemoveStates.get(id)?.promise);
  }

  async waitForPendingRemove(id: string): Promise<void> {
    const pending = this.pendingRemoveStates.get(id)?.promise;
    if (pending) await pending;
  }

  supersedePendingRemoveWithLive(id: string): void {
    const state = this.pendingRemoveStates.get(id);
    if (state) {
      state.seq += 1;
      state.kind = "live";
    }
  }

  /**
   * 对未核实的 remove 发起按 agentId 去重的权威核验：
   * 仅覆盖 verifyOnce 与同步状态落定（onVerified），完成后立即释放 pendingRemove 屏障再由调用方在屏障外执行持锁复核，
   * 避免复核/等锁期间到达的新 remove 被旧 Promise 吞掉。合并入同一核验波次的后到调用仅等待收口并返回 null，防止重复唤醒。
   */
  verifyRemoveUpdate(
    id: string,
    verifyOnce: () => Promise<RemoveVerificationOutcome>,
    onVerified: (outcome: RemoveVerificationOutcome) => void,
  ): Promise<RemoveVerificationOutcome | null> {
    if (this.disposed) return Promise.resolve(null);
    const existing = this.pendingRemoveStates.get(id);
    if (existing) {
      existing.seq += 1;
      existing.kind = "remove";
      return (existing.promise ?? Promise.resolve(null)).then(() => null);
    }
    const state: {
      seq: number;
      kind: "remove" | "live";
      promise: Promise<RemoveVerificationOutcome | null> | null;
    } = {
      seq: 1,
      kind: "remove",
      promise: null,
    };
    this.pendingRemoveStates.set(id, state);
    const run = async (): Promise<RemoveVerificationOutcome | null> => {
      let passes = 0;
      try {
        while (!this.disposed && this.pendingRemoveStates.get(id) === state) {
          const targetSeq = state.seq;
          if (state.kind !== "remove") return null;
          passes += 1;
          if (passes > MAX_REMOVE_VERIFY_PASSES) {
            const stormOutcome: RemoveVerificationOutcome = {
              status: "invalid",
              reason: "remove_storm_fail_closed",
            };
            onVerified(stormOutcome);
            return stormOutcome;
          }
          const outcome = await verifyOnce();
          if (this.disposed || this.pendingRemoveStates.get(id) !== state) return null;
          if (state.seq !== targetSeq) {
            if ((state.kind as "remove" | "live") === "live") return null;
            continue;
          }
          onVerified(outcome);
          return outcome;
        }
        return null;
      } finally {
        if (this.pendingRemoveStates.get(id) === state) {
          this.pendingRemoveStates.delete(id);
        }
      }
    };
    state.promise = run();
    return state.promise;
  }

  isCurrentCycle(id: string, epoch: number): boolean {
    return !this.disposed && this.turnCycles.get(id)?.epoch === epoch;
  }

  observeIdle(id: string): void {
    const cycle = this.turnCycles.get(id);
    if (cycle) cycle.idleSeq++;
  }

  private readonly nowFn: () => Date;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (handle: unknown) => void;
  private readonly logger: HandoffLoggerLike;
  private disposed = false;

  constructor(options?: ArchiveSchedulerOptions) {
    this.nowFn = options?.now ?? (() => new Date());
    this.setTimeoutFn =
      options?.setTimeoutFn ??
      ((fn, ms) => {
        const handle = globalThis.setTimeout(fn, ms);
        if (handle && typeof (handle as { unref?: () => void }).unref === "function") {
          (handle as { unref: () => void }).unref();
        }
        return handle;
      });
    this.clearTimeoutFn = options?.clearTimeoutFn ?? ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.logger = options?.logger ?? console;
  }

  /** 在指定定时器映射表上按 key 去重装载或分段续接定时器；影响范围：延迟归档与未决重投复核。 */
  private scheduleInMap(
    map: Map<string, unknown>,
    key: string,
    dueAtMs: number,
    onDue: () => Promise<unknown> | unknown,
    label: string,
  ): void {
    if (this.disposed) return;
    this.cancelInMap(map, key);

    const arm = () => {
      if (this.disposed) return;
      const remainingMs = dueAtMs - this.nowFn().getTime();
      const delayMs = remainingMs <= 0 ? 0 : Math.min(remainingMs, MAX_TIMEOUT_MS);
      const handle = this.setTimeoutFn(() => {
        map.delete(key);
        if (this.disposed) return;
        const leftAfterWake = dueAtMs - this.nowFn().getTime();
        if (leftAfterWake > 0) {
          arm();
          return;
        }
        return Promise.resolve(onDue()).catch((err) => {
          this.logger.warn(`[context-handoff] ${label}执行异常 (${key}):`, errorText(err));
        });
      }, delayMs);
      map.set(key, handle);
    };

    arm();
  }

  /** 从指定定时器映射表按 key 安全取消并清理句柄；影响范围：延迟归档与未决重投复核。 */
  private cancelInMap(map: Map<string, unknown>, key: string): void {
    const existing = map.get(key);
    if (existing !== undefined) {
      this.clearTimeoutFn(existing);
      map.delete(key);
    }
  }

  /** 为指定 oldAgentId 装载或重置到期定时器；超过 2^31-1 ms 时按上限分段触发。 */
  schedule(oldAgentId: string, dueAtMs: number, onDue: () => Promise<unknown> | unknown): void {
    this.scheduleInMap(this.timers, oldAgentId, dueAtMs, onDue, "延迟归档");
  }

  cancel(oldAgentId: string): void {
    this.cancelInMap(this.timers, oldAgentId);
  }

  has(oldAgentId: string): boolean {
    return this.timers.has(oldAgentId);
  }

  size(): number {
    return this.timers.size;
  }

  /** 为指定 agentId 装载或重置未决重投定时复核（按 agentId 去重，互不覆盖归档计时）；影响范围：P1-3。 */
  schedulePromptRecovery(agentId: string, dueAtMs: number, onDue: () => Promise<unknown> | unknown): void {
    this.scheduleInMap(this.promptRecoveryTimers, agentId, dueAtMs, onDue, "未决重投复核");
  }

  /** 取消指定 agentId 的未决重投定时复核；影响范围：P1-3 防泄露清理。 */
  cancelPromptRecovery(agentId: string): void {
    this.cancelInMap(this.promptRecoveryTimers, agentId);
  }

  /** 查询指定 agentId 是否已存在未决重投定时复核；影响范围：ensurePromptRecoveryScheduled 去重。 */
  hasPromptRecovery(agentId: string): boolean {
    return this.promptRecoveryTimers.has(agentId);
  }

  /** 返回当前挂起的未决重投定时复核数量；影响范围：生命周期观测。 */
  promptRecoverySize(): number {
    return this.promptRecoveryTimers.size;
  }

  /** 按 agentId 去重装载单次 activeTurn 短延迟复检定时器（互不覆盖归档与重投定时器）。 */
  scheduleActiveTurnRecheck(agentId: string, dueAtMs: number, onDue: () => Promise<unknown> | unknown): void {
    this.scheduleInMap(this.activeTurnRecheckTimers, agentId, dueAtMs, onDue, "activeTurn 复检");
  }

  /** 取消指定 agentId 的 activeTurn 单次复检定时器。 */
  cancelActiveTurnRecheck(agentId: string): void {
    this.cancelInMap(this.activeTurnRecheckTimers, agentId);
  }

  /** 查询指定 agentId 是否挂有 activeTurn 单次复检定时器。 */
  hasActiveTurnRecheck(agentId: string): boolean {
    return this.activeTurnRecheckTimers.has(agentId);
  }

  /** 返回当前挂起的 activeTurn 复检定时器数量。 */
  activeTurnRecheckSize(): number {
    return this.activeTurnRecheckTimers.size;
  }

  /** 登记真实在途新回合的轻量待补检状态，供后续回合结束或空闲更新时补查高水位。 */
  markDeferredActiveTurnCheck(agentId: string, record: DeferredActiveTurnCheck): void {
    if (this.disposed) return;
    this.deferredActiveTurnChecks.set(agentId, record);
  }

  /** 读取指定 agentId 的待补检状态。 */
  getDeferredActiveTurnCheck(agentId: string): DeferredActiveTurnCheck | null {
    return this.deferredActiveTurnChecks.get(agentId) ?? null;
  }

  /** 查询指定 agentId 是否存在待补检状态。 */
  hasDeferredActiveTurnCheck(agentId: string): boolean {
    return this.deferredActiveTurnChecks.has(agentId);
  }

  /** 清理指定 agentId 的待补检状态。 */
  clearDeferredActiveTurnCheck(agentId: string): void {
    this.deferredActiveTurnChecks.delete(agentId);
  }

  /** 一并取消指定 agentId 的 activeTurn 复检定时器与待补检状态（不取消在途 remove 核验）。 */
  clearActiveTurnState(agentId: string, reason?: string): void {
    const prev = this.turnCycles.get(agentId);
    if (reason) {
      this.noteAgentEvent(agentId);
      if (!this.invalidationSeqs.has(agentId) && this.invalidationSeqs.size >= MAX_AGENT_EVENT_SEQ_ENTRIES) {
        const oldestKey = this.invalidationSeqs.keys().next().value;
        if (oldestKey !== undefined) this.invalidationSeqs.delete(oldestKey);
      }
      this.invalidationSeqs.set(agentId, ++this.nextInvalidationSeq);
    }
    if (prev && reason) {
      if (this.lastCycleInvalidation.size >= MAX_INVALIDATION_DIAGNOSTIC_ENTRIES) {
        const oldestKey = this.lastCycleInvalidation.keys().next().value;
        if (oldestKey !== undefined) this.lastCycleInvalidation.delete(oldestKey);
      }
      this.lastCycleInvalidation.set(agentId, { epoch: prev.epoch, reason });
    }
    this.turnCycles.delete(agentId);
    this.cancelActiveTurnRecheck(agentId);
    this.clearDeferredActiveTurnCheck(agentId);
  }

  /** 尝试占有指定 agentId 的空闲补检防重入锁。 */
  tryAcquireIdleRecheck(agentId: string): boolean {
    if (this.disposed || this.idleRecheckInFlight.has(agentId)) return false;
    this.idleRecheckInFlight.add(agentId);
    return true;
  }

  /** 释放指定 agentId 的空闲补检防重入锁。 */
  releaseIdleRecheck(agentId: string): void {
    this.idleRecheckInFlight.delete(agentId);
  }

  trackInPlace(id: string): AbortSignal {
    const job = this.inPlaceJobs.get(id) ?? new AbortController();
    if (this.disposed) job.abort();
    else this.inPlaceJobs.set(id, job);
    return job.signal;
  }

  pauseInPlaceTimer(id: string): boolean {
    // 在取 agent 锁前同步消费唤醒资格，复核中的 refresh 回调不能再次取锁。
    if (this.inPlaceJobs.get(id) === null) {
      this.trackInPlace(id);
      return true;
    }
    if (!this.inPlaceTimers.has(id)) return false;
    this.cancelInMap(this.inPlaceTimers, id);
    return true;
  }

  hasInPlace(id: string): boolean {
    return this.inPlaceJobs.has(id);
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  scheduleInPlace(id: string, dueAt: number, run: () => Promise<void>): void {
    this.scheduleInMap(this.inPlaceTimers, id, dueAt, run, "原会话交接");
  }

  scheduleSwitch(id: string, run: () => Promise<void>): void {
    this.scheduleInMap(this.switchTimers, id, 0, run, "原会话切换");
  }

  cancelInPlace(id: string): void {
    this.cancelInMap(this.switchTimers, id);
    this.cancelInMap(this.inPlaceTimers, id);
    this.inPlaceJobs.get(id)?.abort();
    this.inPlaceJobs.delete(id);
  }

  waitForSwitchUpdate(id: string): void {
    this.cancelInPlace(id);
    if (!this.disposed) this.inPlaceJobs.set(id, null);
  }

  dispose(): void {
    for (const id of this.inPlaceJobs.keys()) this.cancelInPlace(id);
    this.disposed = true;
    for (const handle of this.timers.values()) {
      this.clearTimeoutFn(handle);
    }
    this.timers.clear();
    // 同步清空全部未决重投复核定时器，防止插件卸载后定时器泄露；影响范围：P1-3。
    for (const handle of this.promptRecoveryTimers.values()) {
      this.clearTimeoutFn(handle);
    }
    this.promptRecoveryTimers.clear();
    // 同步清空全部 activeTurn 复检定时器与待补检状态，防止卸载后泄漏或误触发。
    for (const handle of this.activeTurnRecheckTimers.values()) {
      this.clearTimeoutFn(handle);
    }
    this.activeTurnRecheckTimers.clear();
    this.deferredActiveTurnChecks.clear();
    this.idleRecheckInFlight.clear();
    this.turnCycles.clear();
    this.agentEventSeqs.clear();
    this.invalidationSeqs.clear();
    this.pendingRemoveStates.clear();
    this.lastCycleInvalidation.clear();
  }
}

const defaultArchiveScheduler = new ArchiveScheduler();

function getScheduler(deps: HandoffEngineDeps): ArchiveScheduler {
  return deps.scheduler ?? defaultArchiveScheduler;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 判定异常是否属于已归档或缺失会话导致的宿主拒绝（如 Unknown agent / archived）。 */
export function isArchivedTimelineError(error: unknown): boolean {
  return ARCHIVED_TIMELINE_ERROR_RE.test(errorText(error));
}

const FALLBACK_SNAPSHOT_LOG_TTL_MS = 5 * 60_000;
const fallbackSnapshotLogByStore = new WeakMap<
  HandoffStateStore,
  Map<string, { kind: string; loggedAtMs: number }>
>();

function shouldLogFallbackSnapshot(
  store: HandoffStateStore,
  agentId: string,
  kind: string,
  nowMs: number,
): boolean {
  let map = fallbackSnapshotLogByStore.get(store);
  if (!map) {
    map = new Map();
    fallbackSnapshotLogByStore.set(store, map);
  }
  const prev = map.get(agentId);
  if (prev && prev.kind === kind && nowMs - prev.loggedAtMs < FALLBACK_SNAPSHOT_LOG_TTL_MS) {
    return false;
  }
  map.set(agentId, { kind, loggedAtMs: nowMs });
  return true;
}

function clearFallbackSnapshotLog(store: HandoffStateStore, agentId: string): void {
  fallbackSnapshotLogByStore.get(store)?.delete(agentId);
}

/**
 * 兜底拉取会话快照：当宿主 plugin-process 漏声明 projectless_workspaces 导致 session.refresh()/current() 返回 null 时，
 * 复用本地 fetchSwitchAgent（携带 projectless_workspaces: true）拉取真实快照；若仍失败则按 agentId 限频记录诊断日志。
 */
export async function resolveAgentSnapshotWithFallback(
  deps: Pick<HandoffEngineDeps, "store" | "now" | "fetchSwitchAgent">,
  agentId: string,
  sessionSnapshot: AgentSnapshotLike | null | undefined,
  logger: HandoffLoggerLike,
  stage: string,
): Promise<{
  snapshot: AgentSnapshotLike | null;
  usedFallback: boolean;
  status: "session" | "recovered" | "no_fallback_client" | "fallback_null" | "fallback_error";
}> {
  if (sessionSnapshot) {
    clearFallbackSnapshotLog(deps.store, agentId);
    return { snapshot: sessionSnapshot, usedFallback: false, status: "session" };
  }
  const nowMs = deps.now ? deps.now().getTime() : Date.now();
  if (typeof deps.fetchSwitchAgent !== "function") {
    if (shouldLogFallbackSnapshot(deps.store, agentId, "no_fallback_client", nowMs)) {
      logger.warn(
        `[context-handoff] ${agentId} 无法获取会话快照（${stage}: session.refresh/current 返回 null 且未配置本地 projectless_workspaces 兜底客户端），跳过处理`,
      );
    }
    return { snapshot: null, usedFallback: false, status: "no_fallback_client" };
  }
  try {
    const fetched = await deps.fetchSwitchAgent(agentId);
    if (fetched && fetched.id === agentId) {
      if (shouldLogFallbackSnapshot(deps.store, agentId, "recovered", nowMs)) {
        logger.info(
          `[context-handoff] ${agentId} 在 ${stage} 检测到宿主快照为空，已通过本地 projectless_workspaces 客户端兜底拉取（workspaceId=${fetched.workspaceId ?? "null"}, usedTokens=${fetched.lastUsage?.contextWindowUsedTokens ?? 0}）`,
        );
      }
      return { snapshot: fetched, usedFallback: true, status: "recovered" };
    }
    if (shouldLogFallbackSnapshot(deps.store, agentId, "fallback_null", nowMs)) {
      logger.warn(
        `[context-handoff] ${agentId} 无法获取会话快照（${stage}: session.refresh 与本地兜底 fetchAgent 均未返回有效会话，可能已关闭或不存在），跳过处理`,
      );
    }
    return { snapshot: null, usedFallback: true, status: "fallback_null" };
  } catch (err) {
    if (shouldLogFallbackSnapshot(deps.store, agentId, "fallback_error", nowMs)) {
      logger.warn(
        `[context-handoff] ${agentId} 本地 projectless_workspaces 兜底 fetchAgent 失败（${stage}, errorCode=${extractSafeErrorCode(err)}）`,
      );
    }
    return { snapshot: null, usedFallback: true, status: "fallback_error" };
  }
}

// 冷启动的 ref 尚无快照，直接 append 会让宿主在返回 RPC 错误前先记 error。
export async function canAppendTimeline(
  session: AgentRefLike, id: string, logger: HandoffLoggerLike, archived: () => boolean,
  deps?: HandoffEngineDeps,
): Promise<boolean> {
  if (archived() || session.archivedAt) return false;
  let snapshot = session.current();
  if (!snapshot) {
    try {
      snapshot = (await session.refresh())?.agent ?? null;
    } catch (err) {
      if (isArchivedTimelineError(err)) logger.debug?.("[context-handoff] 跳过已归档/缺失会话", id);
      else logger.warn("[context-handoff] 追加通知前刷新失败", id, redactSecrets(errorText(err)));
      return false;
    }
    if (!snapshot && typeof deps?.fetchSwitchAgent === "function") {
      snapshot = (await resolveAgentSnapshotWithFallback(deps, id, null, logger, "canAppendTimeline")).snapshot;
    }
  }
  return snapshot?.id === id && !snapshot.archivedAt && snapshot.status !== "closed" &&
    !session.archivedAt && !session.current()?.archivedAt && !archived();
}

/** 从 activeTurn 快照中提取规范化 turnId（兼容 turnId 与 id 两种字段形态，不透明值返回 null）。 */
function extractActiveTurnId(activeTurn: unknown): string | null {
  if (!activeTurn || typeof activeTurn !== "object") return null;
  const obj = activeTurn as { turnId?: unknown; id?: unknown };
  const raw = typeof obj.turnId === "string" ? obj.turnId : typeof obj.id === "string" ? obj.id : null;
  return raw && raw.trim() ? raw.trim() : null;
}

/** 解析 activeTurn 单次短延迟复检时长（默认 500ms，允许单测注入确定性短延迟）。 */
function resolveActiveTurnRecheckDelayMs(deps: HandoffEngineDeps): number {
  const configured = deps.activeTurnRecheckDelayMs;
  if (typeof configured === "number" && Number.isFinite(configured) && configured >= 0) {
    return configured;
  }
  return DEFAULT_ACTIVE_TURN_RECHECK_DELAY_MS;
}

/**
 * 识别内部辅助 Agent（如后台任务、Insight Runner 或 Handoff writer），避免对辅助会话套娃触发 Handoff。
 */
export function isIgnoredHelperAgent(
  hookAgent: TurnAfterEvent["agent"],
  snapshot?: AgentSnapshotLike | null,
): boolean {
  if (hookAgent.background || snapshot?.background || snapshot?.internal) return true;
  const title = (snapshot?.title ?? hookAgent.title ?? "").toLowerCase();
  if (title.includes("[handoff writer]")) return true;
  if (hookAgent.metadata?.["observatory.role"] === "insight") return true;
  if (snapshot?.labels?.["observatory.role"] === "insight") return true;
  if (snapshot?.metadata?.["observatory.role"] === "insight") return true;
  return false;
}

/**
 * 判定当前 Agent 是否为子 Agent，并返回合法的父 Agent ID。
 * 结合 hook payload 的 parentAgentId 与快照标签 paseo.parent-agent-id。
 */
export function resolveParentAgentId(
  hookAgent: Pick<TurnAfterEvent["agent"], "id" | "parentAgentId">,
  snapshot?: Pick<AgentSnapshotLike, "labels"> | null,
): string | null {
  const fromHook = typeof hookAgent.parentAgentId === "string" ? hookAgent.parentAgentId.trim() : "";
  const fromLabel =
    typeof snapshot?.labels?.[PARENT_AGENT_ID_LABEL] === "string"
      ? snapshot.labels[PARENT_AGENT_ID_LABEL].trim()
      : "";
  const resolved = fromHook || fromLabel;
  if (!resolved || resolved === hookAgent.id) return null;
  return resolved;
}

/**
 * 判定当前会话角色（"main" 或 "subagent"）。
 * 优先尊重显式标签 paseo.session-role（忽略大小写与前后空白），未标注时再回退 parentId 判定。
 */
export function resolveSessionRole(
  hookAgent: Pick<TurnAfterEvent["agent"], "labels">,
  snapshot?: Pick<AgentSnapshotLike, "labels"> | null,
  parentId?: string | null,
): "main" | "subagent" {
  // 优先读取刷新后快照的 paseo.session-role 标签，缺失时回退 hookAgent 标签并规范化空白与大小写；影响范围：权威角色判定。
  const snapRole = snapshot?.labels?.[SESSION_ROLE_LABEL]?.trim().toLowerCase();
  // 提取 hook 负载中的可选角色标签作为兜底来源；影响范围：权威角色判定。
  const hookRole = hookAgent.labels?.[SESSION_ROLE_LABEL]?.trim().toLowerCase();
  // 合并两端角色标签（snapshot 优先）；影响范围：角色分支判断。
  const rawRole = snapRole || hookRole || "";
  // 显式标注为 main 时强制判为主控，避免带 parentAgentId 的主控交接被误降级为子 Agent；影响范围：主控 300K 阈值与归档策略。
  if (rawRole === "main") return "main";
  // 显式标注为 subagent 时强制判为子 Agent；影响范围：子 Agent 250K 阈值与接力标记。
  if (rawRole === "subagent") return "subagent";
  // 未携带有效角色标签时回退既有 parentId 判定；影响范围：默认创建路径。
  return parentId ? "subagent" : "main";
}

function isCompactionTurn(
  entries: ReadonlyArray<{ turnId?: string; item: AgentTimelineItem }>,
  turnId: string,
): boolean {
  return entries.some(
    ({ turnId: rowTurnId, item }) =>
      rowTurnId === turnId &&
      (item.type === "compaction" ||
        (item.type === "user_message" &&
          typeof item.text === "string" &&
          COMPACT_REENTRY_RE.test(item.text.trimStart()))),
  );
}

// 判断单条时间线条目是否代表真实非插件对话回合；业务背景：过滤尾部 plugin 卡片与无 turnId 系统条目，避免误把插件写入当作新回合；影响范围：findLastRealTurnIdInTail 与 isLatestCompletedTurnInTail。
function isRealTurnEntry(
  // 待检时间线条目；业务背景：仅读取 item.type 与 turnId；影响范围：尾回合过滤。
  entry: { turnId?: string; item?: { type?: string } },
): entry is { turnId: string; item?: { type?: string } } {
  // 排除 item.type === "plugin" 及缺少非空 turnId 的条目；业务背景：消除 session-dock/paseo-doc-viewer 等插件尾条目触发静默跳过；影响范围：尾回合校验。
  return (
    entry.item?.type !== "plugin" &&
    typeof entry.turnId === "string" &&
    entry.turnId.trim().length > 0
  );
}

// 从 tailPage.entries 逆序查找最后一个真实非插件且带有效 turnId 的回合 ID；业务背景：兼顾尾回合判定与跳过日志 lastTurnId 展示；影响范围：isLatestCompletedTurnInTail 与 handleAgentTurnAfter。
export function findLastRealTurnIdInTail(
  // 尾页条目列表；业务背景：按时间线顺序逆序扫描；影响范围：findLastRealTurnIdInTail。
  entries: ReadonlyArray<{ turnId?: string; item?: { type?: string } }>,
): string | null {
  // 从末尾向前查找首个真实对话条目，跳过末尾插件及无 turnId 条目；业务背景：不放宽并发新 Turn 防抖保护；影响范围：尾回合识别。
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    // 取出当前索引条目；业务背景：兼容严格索引访问；影响范围：尾回合识别。
    const entry = entries[i];
    // 命中最后一个有效非插件带 turnId 条目即返回其 turnId；业务背景：确认最新真实落盘回合；影响范围：尾回合识别。
    if (entry && isRealTurnEntry(entry)) {
      // 返回最新真实回合 ID；业务背景：供匹配判断与跳过日志输出；影响范围：尾回合识别。
      return entry.turnId;
    }
  }
  // 尾页不含任何真实非插件带 turnId 条目时返回 null；业务背景：阻止空尾页或纯插件尾页误放行；影响范围：尾回合识别。
  return null;
}

// 判定目标 turnId 是否为 tailPage 中最新落盘的真实非插件回合；业务背景：修复 entries.at(-1)?.turnId !== turnId 因尾部插件/无 turnId 条目静默跳过 505K 回合的缺陷；影响范围：handleAgentTurnAfter 尾回合门控。
export function isLatestCompletedTurnInTail(
  // 尾页条目列表；业务背景：由 session.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true }) 返回；影响范围：handleAgentTurnAfter。
  entries: ReadonlyArray<{ turnId?: string; item?: { type?: string } }>,
  // 当前完成事件携带的 turnId；业务背景：与尾页最新真实回合比对；影响范围：handleAgentTurnAfter。
  turnId: string,
): boolean {
  // 空 turnId 直接判为无效，避免误匹配；业务背景：防御空串输入；影响范围：尾回合门控。
  if (!turnId.trim()) return false;
  // 要求尾页包含有效真实回合且最后一个真实非插件条目的 turnId 严格等于目标 turnId；业务背景：既免疫尾部插件/无 turnId 干扰又保留并发新 Turn 防抖；影响范围：尾回合门控。
  return findLastRealTurnIdInTail(entries) === turnId;
}

// 定义尾回合跨页扫描结果结构，返回命中的最新真实回合 ID、对应页条目、尾页 epoch 及累计扫描统计；业务背景：修复独立 turnId 插件尾页并支持获取最新游标 epoch；影响范围：scanLatestRealTurnInTail 与 handleAgentTurnAfter。
interface TailTurnScanResult {
  // 扫描命中的最新真实非插件回合 ID（未找到则为 null）；业务背景：供比对当前 turnId 与跳过日志输出；影响范围：handleAgentTurnAfter。
  lastRealTurnId: string | null;
  // 命中真实回合所在页的条目列表（未命中时回落为最后扫描页）；业务背景：确保 isCompactionTurn 读取真实回合所在页而非纯插件末页；影响范围：handleAgentTurnAfter。
  matchedEntries: readonly TimelineEntryLike[];
  // 尾页所属时间线 epoch（可选）；业务背景：记录 baselineCursor 与匹配预取条目；影响范围：extractTimelineBaselineCursor 与 detectNativeSwitchForPending。
  epoch?: string;
  // 本次扫描累计请求的页数（含首次 tail 页）；业务背景：跨页跳过日志可观测诊断；影响范围：handleAgentTurnAfter 跳过日志。
  scannedPages: number;
  // 本次扫描累计检查的条目总数；业务背景：跨页跳过日志可观测诊断并兼容单页 entries=N 断言；影响范围：handleAgentTurnAfter 跳过日志。
  scannedEntries: number;
}

// 从时间线尾部起按真实 SDK 分页契约（首次 tail + 后续 before/startCursor）向前查找首个包含真实非插件回合的页面；业务背景：解决 Paseo TimelineProjection 将带独立 turnId 的尾部插件卡切为单独尾页导致错过 Handoff 的 P1 缺陷；影响范围：handleAgentTurnAfter 尾回合校验。
async function scanLatestRealTurnInTail(
  // 目标会话的时间线读取句柄；业务背景：执行 tail 与 before 分页查询；影响范围：scanLatestRealTurnInTail。
  timeline: AgentRefLike["timeline"],
): Promise<TailTurnScanResult> {
  // 首次查询严格保持 { direction: "tail", limit: 1, wholeTurns: true } 以 100% 兼容既有契约与单测；业务背景：优先单次 RPC 命中常规尾部真实回合；影响范围：scanLatestRealTurnInTail。
  let page = await timeline.refetch({
    // 首次从时间线尾部拉取最新整回合页；业务背景：对齐 Paseo SDK wholeTurns 尾页语义；影响范围：scanLatestRealTurnInTail。
    direction: "tail",
    // 每次仅拉 1 个整回合单元以控制 RPC 负载；业务背景：最小开销拉取尾回合；影响范围：scanLatestRealTurnInTail。
    limit: 1,
    // 开启整回合扩展确保真实回合的用户与助手条目位于同一页；业务背景：保证 isCompactionTurn 与尾回合识别完整；影响范围：scanLatestRealTurnInTail。
    wholeTurns: true,
  });
  // 记录首次返回页的 epoch，供跨页期间校验时间线未发生重建或跨 epoch 漂移；业务背景：对齐 extractor.ts 分页一致性保护；影响范围：scanLatestRealTurnInTail。
  const initialEpoch = page.epoch;
  // 统计累计扫描页数（含首次 tail 页）；业务背景：控制最大页数上限并写入跳过日志；影响范围：scanLatestRealTurnInTail。
  let scannedPages = 1;
  // 统计累计扫描条目数；业务背景：写入跳过诊断日志便于排障；影响范围：scanLatestRealTurnInTail。
  let scannedEntries = page.entries.length;
  // 尝试在首次尾页中提取最新真实非插件回合 ID；业务背景：常规无独立插件尾页场景直接一次命中；影响范围：scanLatestRealTurnInTail。
  let lastRealTurnId = findLastRealTurnIdInTail(page.entries);
  // 记录命中真实回合所在的分页条目（默认先指向首次尾页）；业务背景：供后续 isCompactionTurn 使用命中页；影响范围：scanLatestRealTurnInTail。
  let matchedEntries: readonly TimelineEntryLike[] = page.entries;
  // 记录已请求过的游标键（epoch:seq），防止异常服务端返回重复游标导致死循环；业务背景：跨页防死循环保护；影响范围：scanLatestRealTurnInTail。
  const seenCursors = new Set<string>();
  // 记录上一次翻页使用的游标 seq，要求后续游标严格向前递减；业务背景：防止非单调游标原地打转或向后回跳；影响范围：scanLatestRealTurnInTail。
  let prevCursorSeq: number | null = null;

  // 仅当当前页不含任何真实非插件回合且尚有更早历史页、未达页数上限时，按真实 SDK startCursor 向前翻页；业务背景：穿透尾页独立 turnId 插件卡定位真实完成回合；影响范围：scanLatestRealTurnInTail。
  while (lastRealTurnId === null && scannedPages < MAX_TAIL_TURN_SCAN_PAGES && page.hasOlder === true) {
    // 读取真实 SDK 返回的上一页起始游标 startCursor；业务背景：核对 @getpaseo/protocol FetchAgentTimelinePayload 契约；影响范围：scanLatestRealTurnInTail。
    const nextCursor = page.startCursor;
    // 若游标缺失、epoch/seq 非法或已偏离初始 epoch，立即安全停机不再翻页；业务背景：防异常分页载荷引发无效请求；影响范围：scanLatestRealTurnInTail。
    if (
      // 校验上一页起始游标存在，缺失时无法安全构造 before 分页请求；业务背景：防御异常或已触顶但误标 hasOlder=true 的分页载荷；影响范围：scanLatestRealTurnInTail。
      !nextCursor ||
      // 校验游标 epoch 为有效字符串类型，阻断非协议格式的畸形游标；业务背景：对齐 FetchAgentTimelineCursor 契约防止运行时异常；影响范围：scanLatestRealTurnInTail。
      typeof nextCursor.epoch !== "string" ||
      // 校验游标 seq 为有限数值，排除 NaN/Infinity 导致无效翻页或死循环；业务背景：保障单调递减比较可靠；影响范围：scanLatestRealTurnInTail。
      !Number.isFinite(nextCursor.seq) ||
      // 校验游标 epoch 与首次尾页 initialEpoch 一致，防止时间线重建后跨 epoch 翻页错位；业务背景：对齐 extractor.ts 跨页快照一致性保护；影响范围：scanLatestRealTurnInTail。
      (initialEpoch && nextCursor.epoch !== initialEpoch)
    ) {
      // 游标无效时中止扫描并交由上层按跳过处理；业务背景：防死循环与异常游标保护；影响范围：scanLatestRealTurnInTail。
      break;
    }
    // 构造游标唯一键用于去重校验；业务背景：识别重复 startCursor 死循环；影响范围：scanLatestRealTurnInTail。
    const cursorKey = `${nextCursor.epoch}:${nextCursor.seq}`;
    // 若游标已访问过或 seq 未严格向前递减，立即安全停机；业务背景：双重防死循环保护；影响范围：scanLatestRealTurnInTail。
    if (seenCursors.has(cursorKey) || (prevCursorSeq !== null && nextCursor.seq >= prevCursorSeq)) {
      // 命中游标重复或停滞条件时中止翻页；业务背景：确保任意异常分页均在有限步内停机；影响范围：scanLatestRealTurnInTail。
      break;
    }
    // 登记当前游标键以供后续去重检测；业务背景：维护已访问游标集合；影响范围：scanLatestRealTurnInTail。
    seenCursors.add(cursorKey);
    // 更新上次游标 seq 以校验下一次游标严格递减；业务背景：维护单调向前约束；影响范围：scanLatestRealTurnInTail。
    prevCursorSeq = nextCursor.seq;

    // 按真实 SDK 契约向更早方向拉取上一整回合页；业务背景：在插件独立尾页之前定位最近真实回合；影响范围：scanLatestRealTurnInTail。
    page = await timeline.refetch({
      // 指定向更早历史方向翻页；业务背景：对应 FetchAgentTimelineDirection "before"；影响范围：scanLatestRealTurnInTail。
      direction: "before",
      // 透传上一页返回的 startCursor；业务背景：对应 FetchAgentTimelineCursor；影响范围：scanLatestRealTurnInTail。
      cursor: nextCursor,
      // 维持每页 1 个整回合单元最小开销；业务背景：避免拉取过多无关历史条目；影响范围：scanLatestRealTurnInTail。
      limit: 1,
      // 保持整回合扩展确保命中的真实回合条目完整；业务背景：支撑后续 isCompactionTurn 判断；影响范围：scanLatestRealTurnInTail。
      wholeTurns: true,
    });
    // 累加已扫描页数；业务背景：执行 MAX_TAIL_TURN_SCAN_PAGES 上限控制与日志统计；影响范围：scanLatestRealTurnInTail。
    scannedPages += 1;
    // 累加已扫描条目数；业务背景：用于跨页跳过诊断日志；影响范围：scanLatestRealTurnInTail。
    scannedEntries += page.entries.length;

    // 若翻页期间时间线发生 epoch 切换、reset 或 staleCursor 失效，立即停机避免基于不一致快照误判；业务背景：对齐真实协议状态字段保护；影响范围：scanLatestRealTurnInTail。
    if (page.epoch !== initialEpoch || page.reset === true || page.staleCursor === true) {
      // 快照不一致时直接中止扫描并交由上层跳过；业务背景：防止跨 epoch 误匹配；影响范围：scanLatestRealTurnInTail。
      break;
    }

    // 在新拉取的前页中提取最新真实非插件回合 ID；业务背景：遇到首个含真实回合的页面即刻确定最新真实回合；影响范围：scanLatestRealTurnInTail。
    const pageRealTurnId = findLastRealTurnIdInTail(page.entries);
    // 一旦遇到首个包含真实非插件回合的页面立即锁定并停止继续向前扫；业务背景：防止穿透更新真实回合误匹配更早的过期回合；影响范围：scanLatestRealTurnInTail。
    if (pageRealTurnId !== null) {
      // 保存命中的最新真实回合 ID；业务背景：供上层严格比对是否等于当前 turnId；影响范围：scanLatestRealTurnInTail。
      lastRealTurnId = pageRealTurnId;
      // 保存命中的真实回合所在页 entries，确保 isCompactionTurn 检查正确页；业务背景：修复跨页时末页仅含插件卡导致漏判 /compact；影响范围：scanLatestRealTurnInTail。
      matchedEntries = page.entries;
      // 命中首个真实回合页后立刻退出循环；业务背景：短路停机保护并发新 Turn 防抖语义；影响范围：scanLatestRealTurnInTail。
      break;
    }
  }

  // 返回最新真实回合判定结果与累计扫描统计；业务背景：供 handleAgentTurnAfter 完成匹配校验、日志输出与 /compact 识别；影响范围：scanLatestRealTurnInTail。
  return {
    // 命中的最新真实非插件回合 ID（或 null）；业务背景：尾回合比对核心值；影响范围：handleAgentTurnAfter。
    lastRealTurnId,
    // 命中的真实回合所在页条目列表；业务背景：供 isCompactionTurn 检查；影响范围：handleAgentTurnAfter。
    matchedEntries,
    // 尾页所属时间线 epoch；业务背景：辅助记录 baselineCursor；影响范围：handleAgentTurnAfter。
    epoch: initialEpoch,
    // 累计扫描页数；业务背景：跨页跳过日志诊断字段；影响范围：handleAgentTurnAfter。
    scannedPages,
    // 累计扫描条目数；业务背景：跨页跳过日志诊断字段；影响范围：handleAgentTurnAfter。
    scannedEntries,
  };
}

/** 规范化 provider 字符串，空串或非字符串统一视作未提供，避免写入脏值；影响范围：lastProvider 与 sourceProvider 追踪。 */
function normalizeProviderId(provider: unknown): string | undefined {
  if (typeof provider !== "string") return undefined;
  const trimmed = provider.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const HOOK_EMPTY_NOTICE_BEFORE_MS = 5_000;
const HOOK_EMPTY_NOTICE_AFTER_MS = 10_000;

/**
 * 从当前 tailScan 命中的真实回合条目中精确提取 better-paseo-antigravity Hook 拦截产生的空回合误报告警毫秒时间戳。
 * 严格校验 sourceProvider、entry.provider、turnId（排除上一轮 sourceTurnId）与时间合理性；未命中返回 null（绝不回退写模糊 receipt.interceptedAtMs）。
 */
export function findHookInterceptedEmptyNoticeTimestampMs(params: {
  entries: readonly TimelineEntryLike[];
  sourceProvider: string | undefined;
  interceptTurnId: string | null | undefined;
  sourceTurnId: string;
  interceptedAtMs: number;
}): number | null {
  if (normalizeProviderId(params.sourceProvider) !== "better-paseo-antigravity") {
    return null;
  }
  const interceptTurnId =
    typeof params.interceptTurnId === "string" ? params.interceptTurnId.trim() : "";
  if (!interceptTurnId || interceptTurnId === params.sourceTurnId) {
    return null;
  }
  if (!Number.isFinite(params.interceptedAtMs)) {
    return null;
  }

  for (let i = params.entries.length - 1; i >= 0; i -= 1) {
    const entry = params.entries[i]!;
    if (
      entry.item.type !== "notification" ||
      entry.item.level !== "warning" ||
      entry.item.message !== AGY_EMPTY_TURN_WARNING_MESSAGE
    ) {
      continue;
    }
    if (normalizeProviderId(entry.provider) !== "better-paseo-antigravity") {
      continue;
    }
    if (entry.turnId !== interceptTurnId) {
      continue;
    }
    const rawTs: unknown = entry.timestamp;
    const ts =
      typeof rawTs === "string"
        ? Date.parse(rawTs)
        : rawTs instanceof Date
          ? rawTs.getTime()
          : Number.NaN;
    if (
      !Number.isFinite(ts) ||
      ts < params.interceptedAtMs - HOOK_EMPTY_NOTICE_BEFORE_MS ||
      ts > params.interceptedAtMs + HOOK_EMPTY_NOTICE_AFTER_MS
    ) {
      continue;
    }
    return Math.floor(ts);
  }
  return null;
}

/** 判定打开请求是否为只读 history 打开（purpose==="history" 或兼容旧 reason==="history"），只读打开绝不触发切换清理；影响范围：handleAgentOpenBefore。 */
function isHistoryOpenRequest(request: Pick<AgentOpenBeforeRequest, "purpose"> & { reason?: unknown }): boolean {
  return request.purpose === "history" || request.reason === "history";
}

/** 安全解析 ISO 时间戳为毫秒数，非有效日期字符串返回 null；影响范围：provider_switch 时间比较。 */
function parseIsoTimestampMs(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 从时间线快照提取最新有效游标（epoch + 最大 seq），供后续精确识别晚于登记点的新增 provider_switch；影响范围：commitHandoffCreated。 */
function extractTimelineBaselineCursor(
  epoch: string | undefined,
  entries: readonly TimelineEntryLike[],
): { epoch: string; seq: number } | undefined {
  if (!epoch || entries.length === 0) return undefined;
  let maxSeq = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    const candidate = typeof entry.seqEnd === "number" && Number.isFinite(entry.seqEnd) ? entry.seqEnd : entry.seqStart;
    if (Number.isFinite(candidate) && candidate > maxSeq) {
      maxSeq = candidate;
    }
  }
  return Number.isFinite(maxSeq) ? { epoch, seq: maxSeq } : undefined;
}

/** 计算时间线尾页可见最大序号（兼容 beta.1 投影响应的 window.maxSeq 与条目 seqEnd/seqStart），无法证明有效序号时返回 null；影响范围：P1-4 游标回退守卫。 */
function extractTailMaxSeq(page: TimelinePageLike): number | null {
  let maxSeq: number | null = null;
  // 读取可选 window.maxSeq 元数据，兼容 beta.1 投影尾页回包；影响范围：P1-4 游标回退守卫。
  const windowMaxSeq = (page as TimelinePageLike & { window?: { maxSeq?: unknown } | null }).window?.maxSeq;
  if (typeof windowMaxSeq === "number" && Number.isFinite(windowMaxSeq)) {
    maxSeq = windowMaxSeq;
  }
  // 遍历尾页条目提取 seqEnd ?? seqStart 的最大序号，兼容未带 window 字段的页对象；影响范围：P1-4 游标回退守卫。
  for (const entry of page.entries) {
    const candidate =
      typeof entry.seqEnd === "number" && Number.isFinite(entry.seqEnd) ? entry.seqEnd : entry.seqStart;
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      maxSeq = maxSeq === null ? candidate : Math.max(maxSeq, candidate);
    }
  }
  return maxSeq;
}

/** 判断单条时间线条目是否为晚于 Handoff/归档登记时间（或登记前游标之后）的 provider_switch 标记；影响范围：隐患 A/B 执行期兜底。 */
function isProviderSwitchEntryAfter(
  entry: TimelineEntryLike,
  pageEpoch: string | undefined,
  options: { refTimestamp?: string; baselineCursor?: { epoch: string; seq: number } },
): boolean {
  // Paseo 0.19+ 运行时写入 provider_switch 条目，此处通过最小结构判断兼容旧版 @getpaseo/protocol 类型定义；影响范围：provider_switch 识别。
  const itemType = (entry.item as { type?: unknown } | undefined)?.type;
  if (itemType !== "provider_switch") return false;

  // 若存在同 epoch 基准游标，优先严格比较 seqStart > baselineCursor.seq，避免同毫秒时钟误判；影响范围：精确游标边界。
  if (options.baselineCursor && pageEpoch === options.baselineCursor.epoch && Number.isFinite(entry.seqStart)) {
    return entry.seqStart > options.baselineCursor.seq;
  }

  // 回退至时间戳严格比较，仅认定严格晚于 Handoff/归档登记时间的切换条目；影响范围：无基准游标或跨 epoch 场景。
  const refMs = parseIsoTimestampMs(options.refTimestamp);
  const entryMs = parseIsoTimestampMs(entry.timestamp);
  if (refMs !== null && entryMs !== null) {
    return entryMs > refMs;
  }
  return false;
}

type TimelineSwitchCheckStatus = "switched" | "timeline_clear" | "indeterminate";

export type NativeSwitchCheckResult =
  | { status: "switched"; reason: string }
  | { status: "not_switched" }
  | { status: "indeterminate"; reason: string };

/**
 * 扫描时间线是否存在晚于登记基准的 provider_switch 条目，并严格区分「确认未切换」与「截断/异常未决」：
 * 1) 优先用同 epoch 尾页 activeSegmentStartSeq 与 baselineCursor.seq 做 O(1) 判定；
 * 2) 回退有界翻页扫描时，仅当命中基准点或触及时间线起点（hasOlder !== true）才返回 timeline_clear，达页上限或抛错一律返回 indeterminate。
 */
async function checkProviderSwitchInTimeline(
  timeline: AgentRefLike["timeline"] | undefined,
  options: {
    refTimestamp?: string;
    baselineCursor?: { epoch: string; seq: number };
    prefetchedEntries?: readonly TimelineEntryLike[];
    prefetchedEpoch?: string;
    logger?: Pick<Console, "info" | "warn" | "error">;
  },
): Promise<{ status: TimelineSwitchCheckStatus; reason?: string }> {
  // 先在已拉取的尾页条目中零开销查找；影响范围：常规无切换场景减少 RPC。
  if (options.prefetchedEntries?.some((entry) => isProviderSwitchEntryAfter(entry, options.prefetchedEpoch, options))) {
    return { status: "switched", reason: "timeline provider_switch" };
  }
  if (!timeline || typeof timeline.refetch !== "function") {
    return { status: "indeterminate", reason: "timeline unavailable" };
  }

  const refMs = parseIsoTimestampMs(options.refTimestamp);
  const seenCursors = new Set<string>();
  let prevCursorSeq: number | null = null;
  let initialEpoch: string | undefined;
  let cursor: { epoch: string; seq: number } | undefined;

  try {
    for (let pageIdx = 0; pageIdx < MAX_PROVIDER_SWITCH_SCAN_PAGES; pageIdx += 1) {
      const page = await timeline.refetch(
        cursor
          ? { direction: "before", cursor, limit: PROVIDER_SWITCH_SCAN_PAGE_SIZE, projection: "projected" }
          : { direction: "tail", limit: PROVIDER_SWITCH_SCAN_PAGE_SIZE, projection: "projected" },
      );
      if (pageIdx === 0) {
        initialEpoch = page.epoch;
        // 尾页同 epoch 且存在 activeSegmentStartSeq 时，先校验持久化基准仍落在当前尾页范围内再做 O(1) 判定；影响范围：P1-4a 与游标回退守卫。
        if (
          options.baselineCursor &&
          page.epoch === options.baselineCursor.epoch &&
          typeof page.activeSegmentStartSeq === "number" &&
          Number.isFinite(page.activeSegmentStartSeq)
        ) {
          if (page.activeSegmentStartSeq > options.baselineCursor.seq) {
            return { status: "switched", reason: "activeSegmentStartSeq > baselineCursor.seq" };
          }
          // 核验尾页可见最大序号仍不小于基准游标，防止数据库回滚或丢失提交后走 O(1) 误放行；影响范围：P1-4 游标回退守卫。
          const tailMaxSeq = extractTailMaxSeq(page);
          if (tailMaxSeq === null) {
            return { status: "indeterminate", reason: "empty tail page cannot validate baseline cursor" };
          }
          if (tailMaxSeq < options.baselineCursor.seq) {
            return { status: "indeterminate", reason: "baseline cursor exceeds tail maxSeq" };
          }
          return { status: "timeline_clear" };
        }
      } else if (page.epoch !== initialEpoch || page.reset === true || page.staleCursor === true) {
        return { status: "indeterminate", reason: "timeline epoch/cursor changed" };
      }

      for (const entry of page.entries) {
        if (isProviderSwitchEntryAfter(entry, page.epoch, options)) {
          return { status: "switched", reason: "timeline provider_switch" };
        }
      }

      // 若尾页缺少 activeSegmentStartSeq 但同 epoch 存在基准游标，同样禁止在空尾页或基准超界时误判 timeline_clear；影响范围：P1-4 游标回退守卫。
      if (pageIdx === 0 && options.baselineCursor && page.epoch === options.baselineCursor.epoch) {
        const tailMaxSeq = extractTailMaxSeq(page);
        if (tailMaxSeq === null) {
          return { status: "indeterminate", reason: "empty tail page cannot validate baseline cursor" };
        }
        if (tailMaxSeq < options.baselineCursor.seq) {
          return { status: "indeterminate", reason: "baseline cursor exceeds tail maxSeq" };
        }
      }

      // 若当前页最老一条已到达或早于登记游标/登记时间戳，说明更早历史绝不可能含切换后事件，确认无切换并提前停机；影响范围：翻页开销控制。
      const oldestEntry = page.entries[0];
      if (!oldestEntry) {
        return page.hasOlder !== true
          ? { status: "timeline_clear" }
          : { status: "indeterminate", reason: "empty page with hasOlder" };
      }
      if (options.baselineCursor && page.epoch === options.baselineCursor.epoch && oldestEntry.seqStart <= options.baselineCursor.seq) {
        return { status: "timeline_clear" };
      }
      const oldestMs = parseIsoTimestampMs(oldestEntry.timestamp);
      if (refMs !== null && oldestMs !== null && oldestMs <= refMs) {
        return { status: "timeline_clear" };
      }

      if (page.hasOlder !== true) {
        return { status: "timeline_clear" };
      }
      if (!page.startCursor) {
        return { status: "indeterminate", reason: "missing startCursor" };
      }
      const nextCursor = page.startCursor;
      if (
        typeof nextCursor.epoch !== "string" ||
        !Number.isFinite(nextCursor.seq) ||
        (initialEpoch && nextCursor.epoch !== initialEpoch)
      ) {
        return { status: "indeterminate", reason: "invalid startCursor" };
      }
      const cursorKey = `${nextCursor.epoch}:${nextCursor.seq}`;
      if (seenCursors.has(cursorKey) || (prevCursorSeq !== null && nextCursor.seq >= prevCursorSeq)) {
        return { status: "indeterminate", reason: "non-monotonic cursor" };
      }
      seenCursors.add(cursorKey);
      prevCursorSeq = nextCursor.seq;
      cursor = nextCursor;
    }
    // 扫描达到最大页数上限仍未抵达基准点或时间线起点，必须返回 indeterminate 保全待办；影响范围：P1-4b。
    return { status: "indeterminate", reason: "timeline scan page limit reached" };
  } catch (err) {
    options.logger?.warn?.(`[context-handoff] 扫描时间线 provider_switch 条目失败，判定为未决:`, errorText(err));
    return { status: "indeterminate", reason: "timeline refetch failed" };
  }
}

/** 统一三态检测待归档或待重投记录是否已发生同 agentId 原生 provider 切换（"switched" | "not_switched" | "indeterminate"）；影响范围：executePendingArchive、restorePendingArchives、handleAgentTurnAfter。 */
async function detectNativeSwitchForPending(params: {
  deps: HandoffEngineDeps;
  agentId: string;
  refreshSucceeded: boolean;
  currentProvider?: string;
  sourceProvider?: string;
  lastProvider?: string;
  refTimestamp?: string;
  baselineCursor?: { epoch: string; seq: number };
  timeline?: AgentRefLike["timeline"];
  prefetchedEntries?: readonly TimelineEntryLike[];
  prefetchedEpoch?: string;
  logger?: Pick<Console, "info" | "warn" | "error">;
}): Promise<NativeSwitchCheckResult> {
  // (b) refresh 失败时绝不信任缓存 snapshot，直接判定为 indeterminate 保留待办；影响范围：P1-4b。
  if (!params.refreshSucceeded) {
    return { status: "indeterminate", reason: "refresh failed" };
  }

  const current = normalizeProviderId(params.currentProvider);
  if (!current) {
    return { status: "indeterminate", reason: "missing current provider" };
  }

  const source = normalizeProviderId(params.sourceProvider);
  const last = normalizeProviderId(params.lastProvider);

  // (a) 先核对实时 snapshot.provider 是否已偏离记录的 sourceProvider 或 lastProvider（零额外 RPC）；影响范围：快速识别已提交切换。
  if (source && current !== source) {
    return { status: "switched", reason: `provider ${source} -> ${current}` };
  }
  if (last && current !== last) {
    return { status: "switched", reason: `lastProvider ${last} -> ${current}` };
  }

  // (c)/(d) 再检查时间线 activeSegmentStartSeq 与有界回溯，区分 switched / timeline_clear / indeterminate；影响范围：P1-4a/P1-4b。
  const timelineCheck = await checkProviderSwitchInTimeline(params.timeline, {
    refTimestamp: params.refTimestamp,
    baselineCursor: params.baselineCursor,
    prefetchedEntries: params.prefetchedEntries,
    prefetchedEpoch: params.prefetchedEpoch,
    logger: params.logger,
  });
  if (timelineCheck.status === "switched") {
    return { status: "switched", reason: timelineCheck.reason ?? "timeline provider_switch" };
  }
  if (timelineCheck.status === "indeterminate") {
    return { status: "indeterminate", reason: timelineCheck.reason ?? "timeline indeterminate" };
  }

  // (e) 时间线暂未确认切换时，检查是否存在未过期的内存切换意图（防止 open.before -> 目标启动完成期间误归档/误重投）；影响范围：P1-1/P1-3。
  const intentMap = getSwitchIntentMap(params.deps);
  const intent = intentMap.get(params.agentId);
  if (intent) {
    const ttlMs = params.deps.switchIntentTtlMs ?? DEFAULT_SWITCH_INTENT_TTL_MS;
    const nowMs = (params.deps.now ? params.deps.now() : new Date()).getTime();
    if (nowMs - intent.recordedAtMs <= ttlMs) {
      return { status: "indeterminate", reason: `pending switch intent (${intent.targetProvider})` };
    }
    intentMap.delete(params.agentId);
  }

  return { status: "not_switched" };
}

// 汇总会话归档/活跃回合跳过原因标签（仅输出脱敏状态词）；业务背景：统一初检与二次校验的跳过日志格式；影响范围：handleAgentTurnAfter 诊断日志。
function formatSessionSkipReason(
  // 是否已归档；业务背景：区分 archived 与 activeTurn；影响范围：跳过诊断日志。
  isArchived: boolean,
  // 是否存在活跃回合；业务背景：区分并发新回合跳过；影响范围：跳过诊断日志。
  hasActiveTurn: boolean,
): string {
  // 若同时命中归档与活跃回合则以 + 拼接，否则输出对应单项状态；业务背景：提供精准脱敏排障线索；影响范围：跳过诊断日志。
  return [isArchived ? "archived" : null, hasActiveTurn ? "activeTurn" : null].filter(Boolean).join("+");
}

function copyCarriedLabels(
  sourceLabels: Readonly<Record<string, string>> | undefined,
  options: { includeParent: boolean; excludeHandoffChain?: boolean },
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceLabels ?? {})) {
    if (key === "context-handoff.from-agent") continue;
    if (options.excludeHandoffChain && key === HANDOFF_HOP_LABEL) continue;
    if (!options.includeParent && (key === PARENT_AGENT_ID_LABEL || key === PARENT_SERVER_ID_LABEL)) {
      continue;
    }
    result[key] = value;
  }
  return result;
}

/**
 * 识别 AI 多仓建区只读规划会话（兼容 metadata.multiRepoRole 与 labels["multiRepo.role"] / labels["paseo.multi-repo.role"]）。
 */
export function isPlanningReadonlyAgent(
  hookAgent?: {
    metadata?: Readonly<Record<string, unknown>> | null;
    labels?: Readonly<Record<string, string>> | null;
  } | null,
  snapshot?: {
    metadata?: Readonly<Record<string, unknown>> | null;
    labels?: Readonly<Record<string, string>> | null;
  } | null,
): boolean {
  const hasMetaRole = (meta?: Readonly<Record<string, unknown>> | null) =>
    meta?.multiRepoRole === PLANNING_READONLY_ROLE;
  const hasLabelRole = (labels?: Readonly<Record<string, string>> | null) =>
    labels?.["multiRepo.role"] === PLANNING_READONLY_ROLE ||
    labels?.["paseo.multi-repo.role"] === PLANNING_READONLY_ROLE;
  return (
    hasMetaRole(snapshot?.metadata) ||
    hasMetaRole(hookAgent?.metadata) ||
    hasLabelRole(snapshot?.labels) ||
    hasLabelRole(hookAgent?.labels)
  );
}

/** 按白名单透传多仓只读元数据键（multiRepoRole、multiRepoWorkspaceId），防止新建后继丢失只读门控。 */
function copyCarriedMetadata(
  snapshotMeta?: Readonly<Record<string, JsonValue>> | null,
  hookMeta?: Readonly<Record<string, JsonValue>> | null,
): Record<string, JsonValue> | undefined {
  const result: Record<string, JsonValue> = {};
  for (const key of CARRIED_MULTI_REPO_METADATA_KEYS) {
    const val = snapshotMeta?.[key] ?? hookMeta?.[key];
    if (val !== undefined && val !== null && val !== "") {
      result[key] = val;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** 构造原地交接配置签名，用于确定性不可恢复失败熔断：任一配置变化即自动失效。 */
function buildInPlaceConfigSignature(params: {
  sourceProvider: string | null | undefined;
  sourceModeId: string | null | undefined;
  targetProvider: string | null | undefined;
  targetModel: string | null | undefined;
  targetModeId: string | null | undefined;
  strategy: string;
  targetThinkingOptionId: string | null | undefined;
}): string {
  const norm = (value: string | null | undefined) => (typeof value === "string" ? value.trim() : "");
  return [
    norm(params.sourceProvider),
    norm(params.sourceModeId),
    norm(params.targetProvider),
    norm(params.targetModel),
    norm(params.targetModeId),
    norm(params.strategy),
    norm(params.targetThinkingOptionId),
  ].join("|");
}

/** 纯同步解析当前会话原地交接目标与安全模式预检结论，供盘中防穿仓与回合后熔断核验共用。 */
function resolveInPlacePreflightPlan(
  snapshot: Pick<
    AgentSnapshotLike,
    "provider" | "model" | "currentModeId" | "thinkingOptionId" | "effectiveThinkingOptionId"
  >,
  configuredTarget: { providerModel: string; modeId: string; thinkingOptionId?: string },
  strategy: "auto" | "in-place",
): {
  willUseNativeSwitch: boolean;
  targetProvider: string;
  targetModel: string | null;
  effectiveTargetModeId: string;
  effectiveTargetThinkingOptionId: string;
  resolvedSafeMode: ReturnType<typeof resolveSafeTargetMode>;
  modeDeterministicallyBlocked: boolean;
  signature: string;
} {
  const parsed = parseProviderModel(configuredTarget.providerModel);
  const baseTargetProvider = parsed.provider || snapshot.provider;
  const targetModel = parsed.provider ? parsed.model : snapshot.model;
  const peer = handoffPeer(snapshot.provider);
  const sameProvider = baseTargetProvider === snapshot.provider;
  const willUseNativeSwitch = Boolean(peer || !sameProvider);
  const targetProvider = peer && sameProvider && targetModel === snapshot.model ? peer : baseTargetProvider;
  const explicitModeId = configuredTarget.modeId.trim();
  const resolvedSafeMode = resolveSafeTargetMode(snapshot.provider, snapshot.currentModeId, targetProvider);
  const effectiveTargetModeId = explicitModeId
    ? explicitModeId
    : sameProvider
      ? (snapshot.currentModeId ?? "")
      : (resolvedSafeMode ?? "");
  const explicitThinkingOptionId = (configuredTarget.thinkingOptionId ?? "").trim();
  const sameFamily = Boolean(
    providerFamily(snapshot.provider) && providerFamily(snapshot.provider) === providerFamily(targetProvider),
  );
  const effectiveTargetThinkingOptionId = explicitThinkingOptionId
    ? explicitThinkingOptionId
    : sameFamily
      ? (snapshot.effectiveThinkingOptionId ?? snapshot.thinkingOptionId ?? "")
      : "";
  const modeDeterministicallyBlocked =
    !resolvedSafeMode || Boolean(explicitModeId && explicitModeId !== resolvedSafeMode);
  const signature = buildInPlaceConfigSignature({
    sourceProvider: snapshot.provider,
    sourceModeId: snapshot.currentModeId,
    targetProvider,
    targetModel,
    targetModeId: effectiveTargetModeId,
    strategy,
    targetThinkingOptionId: effectiveTargetThinkingOptionId,
  });
  return {
    willUseNativeSwitch,
    targetProvider,
    targetModel,
    effectiveTargetModeId,
    effectiveTargetThinkingOptionId,
    resolvedSafeMode,
    modeDeterministicallyBlocked,
    signature,
  };
}

// 描述 Paseo daemon.agentProfiles 中与模型对齐相关的最小字段集合；业务背景：只读取对齐所需字段避免耦合完整宿主配置；影响范围：loadDevWorkerProfile 与 resolveTargetConfig。
interface PaseoAgentProfileLike {
  // Profile 唯一标识（如 worker-agy-neon），用于优先匹配与对齐日志标注；影响范围：loadDevWorkerProfile。
  id: string;
  // Profile 所属 provider（如 antigravity），用于同 Provider 安全校验；影响范围：resolveTargetConfig。
  provider: string;
  // Profile 目标 model（如 gemini-4-neon），用于比对并对齐过期模型；影响范围：resolveTargetConfig。
  model: string;
  // 可选权限模式 ID（如 full-access），在 subHandoffModeId 为空时同步对齐；影响范围：resolveTargetConfig。
  modeId?: string;
  // 可选思考强度 ID（如 high），在 subHandoffThinkingOptionId 为空时同步对齐；影响范围：resolveTargetConfig。
  thinkingOptionId?: string;
  // 可选备注说明，用于缺少固定 ID 时按 [rd]/[fe] 备选检索；影响范围：loadDevWorkerProfile。
  notes?: string;
}

// 解析 Paseo 配置文件路径（显式参数 > PASEO_CONFIG_PATH > PASEO_HOME/config.json > ~/.paseo/config.json）；业务背景：兼容线上默认路径与单测隔离；影响范围：loadDevWorkerProfile。
function resolvePaseoConfigPath(customConfigPath?: string): string {
  // 优先采用显式注入的配置路径；影响范围：单测或调用方指定路径。
  const explicit = customConfigPath?.trim();
  // 显式路径非空时直接返回；影响范围：配置路径优先级。
  if (explicit) return explicit;
  // 其次读取 PASEO_CONFIG_PATH 环境变量；影响范围：环境变量指定配置文件。
  const envConfigPath = process.env.PASEO_CONFIG_PATH?.trim();
  // 环境变量配置路径非空时直接返回；影响范围：配置路径优先级。
  if (envConfigPath) return envConfigPath;
  // 再次读取 PASEO_HOME（缺失时回退用户主目录 ~/.paseo）；影响范围：宿主默认目录解析。
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  // 返回最终的 config.json 路径；影响范围：配置文件读取。
  return path.join(paseoHome, "config.json");
}

// 判断旧子 Agent 标题剥离零个或多个前导 [Handoff] 及空白后是否以 [rd]/[fe] 开头（忽略大小写）；业务背景：只对开发子 Agent 生效并排除正文误匹配；影响范围：resolveTargetConfig。
function matchDevSubagentTitleTag(title: string | null | undefined): string | null {
  // 空标题或未命名子会话不触发对齐；影响范围：无前缀会话保护。
  if (!title) return null;
  // 执行行首角色前缀匹配；影响范围：[rd]/[fe] 角色识别。
  const match = title.match(DEV_SUBAGENT_TITLE_RE);
  // 命中时返回规范化小写标签（如 [rd]/[fe]），未命中返回 null；影响范围：对齐判定与日志标签。
  return match ? `[${match[1].toLowerCase()}]` : null;
}

// 校验并规范化单条原始 agentProfile，过滤缺少有效 provider/model 的不完整配置；业务背景：保障读取外部配置时的 fail-open 安全性；影响范围：loadDevWorkerProfile。
function normalizeAgentProfile(raw: unknown): PaseoAgentProfileLike | null {
  // 过滤 null 与非对象元素，避免属性访问异常；影响范围：防御非法配置项。
  if (!raw || typeof raw !== "object") return null;
  // 转为键值记录以安全读取字段；影响范围：字段提取。
  const record = raw as Record<string, unknown>;
  // 提取并裁剪 provider 字段，空串或非字符串视为无效；影响范围：同 Provider 校验前提。
  const provider = typeof record.provider === "string" ? record.provider.trim() : "";
  // 提取并裁剪 model 字段，空串或非字符串视为无效；影响范围：模型对齐前提。
  const model = typeof record.model === "string" ? record.model.trim() : "";
  // provider 或 model 缺失时跳过该条 Profile；影响范围：有效 Profile 过滤。
  if (!provider || !model) return null;
  // 提取可选 Profile ID；影响范围：worker-dev 优先匹配与摘要展示。
  const id = typeof record.id === "string" ? record.id.trim() : "";
  // 提取可选 modeId，空白视为未设置；影响范围：权限模式同步对齐。
  const modeId = typeof record.modeId === "string" && record.modeId.trim() ? record.modeId.trim() : undefined;
  // 提取可选 thinkingOptionId，空白视为未设置；影响范围：思考强度同步对齐。
  const thinkingOptionId =
    typeof record.thinkingOptionId === "string" && record.thinkingOptionId.trim()
      ? record.thinkingOptionId.trim()
      : undefined;
  // 提取可选 notes 文本用于备选角色匹配；影响范围：备选开发 Profile 检索。
  const notes = typeof record.notes === "string" ? record.notes : undefined;
  // 组装规范化后的有效 Profile 对象；影响范围：开发 Profile 返回值。
  return {
    id,
    provider,
    model,
    ...(modeId ? { modeId } : {}),
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
    ...(notes ? { notes } : {}),
  };
}

// 从 Paseo config.json 读取 daemon.agentProfiles 并查找开发 Profile（优先 worker-dev，备选 notes 含 [rd]/[fe]）；业务背景：避免硬编码模型并确保配置异常 fail-open；影响范围：resolveTargetConfig。
async function loadDevWorkerProfile(
  customConfigPath: string | undefined,
  logger: Pick<Console, "info" | "warn" | "error">,
): Promise<PaseoAgentProfileLike | null> {
  // 解析目标 config.json 绝对路径；影响范围：文件读取定位。
  const configPath = resolvePaseoConfigPath(customConfigPath);
  // 捕获全部文件读取与 JSON 解析错误以保证 fail-open；影响范围：接力稳定性。
  try {
    // 异步读取 Paseo 配置文件原文；影响范围：配置加载。
    const rawText = await readFile(configPath, "utf8");
    // 解析 JSON 内容并定位 daemon.agentProfiles 字段；影响范围：配置解析。
    const parsed = JSON.parse(rawText) as { daemon?: { agentProfiles?: unknown } } | null;
    // 读取 agentProfiles 列表；影响范围：Profile 列表提取。
    const rawProfiles = parsed?.daemon?.agentProfiles;
    // 缺失或非数组时直接返回 null 沿用原继承逻辑；影响范围：空配置容错。
    if (!Array.isArray(rawProfiles)) return null;
    // 过滤出所有 provider/model 完整的有效 Profile；影响范围：候选 Profile 集合。
    const validProfiles = rawProfiles
      .map((item) => normalizeAgentProfile(item))
      .filter((item): item is PaseoAgentProfileLike => item !== null);
    // 优先查找 id === "worker-dev" 的主力开发 Profile；影响范围：首选匹配。
    const byId = validProfiles.find((profile) => profile.id === DEV_WORKER_PROFILE_ID);
    // 命中首选 Profile 时立即返回；影响范围：首选命中。
    if (byId) return byId;
    // 备选查找 notes 包含 [rd] 或 [fe] 的首个有效 Profile；影响范围：备选匹配。
    return validProfiles.find((profile) => Boolean(profile.notes && DEV_PROFILE_NOTES_RE.test(profile.notes))) ?? null;
  } catch (error) {
    // 提取 Node 错误码以区分文件缺失与配置损坏；影响范围：日志降噪。
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // 非 ENOENT 异常（如 JSON 语法损坏）打印告警便于排查，ENOENT 静默降级；影响范围：故障可观测性。
    if (code !== "ENOENT") {
      logger.warn(`[context-handoff] 读取 Paseo 配置 (${configPath}) 失败，将保持原模型继承:`, errorText(error));
    }
    // 任意异常均返回 null 保持 100% 原逻辑不变；影响范围：fail-open 兜底。
    return null;
  }
}

/** 盘中防穿仓待接力记录；业务背景：在 subscribe 收到超限信号并发出单次优雅中断后，供随后的 turn.after(canceled/failed) 承接；影响范围：MidTurnHandoffTracker。 */
export interface MidTurnPendingRecord {
  // 触发盘中中断时的回合标识键；影响范围：去重与承接。
  turnKey: string;
  // 若 activeTurn 携带真实 turnId 则记录，供 turn.after 缺失 turnId 时兜底；影响范围：effectiveTurnId。
  turnId: string | null;
  // 触发预警时的上下文用量；影响范围：诊断日志。
  usedTokens: number;
  // 触发时生效的 Handoff 阈值；影响范围：诊断日志。
  handoffThreshold: number;
  // 触发时间戳（ms）；影响范围：可观测性。
  requestedAtMs: number;
}

/**
 * 盘中防穿仓内存状态追踪器：
 * 1) 按 agentId+turnKey 严格去重，绝不重复向同一回合发送中断；
 * 2) 按 agentId 记录未落定中断与并发 in-flight 门锁，防止中断引发的新短回合形成死循环中断。
 * 业务背景：弥补 PluginHookEvents 缺失实时 usage 事件的空缺；影响范围：startMidTurnProtection 与 handleAgentTurnAfter。
 */
export class MidTurnHandoffTracker {
  // 记录每个 agentId 当前挂起的盘中让出回合状态；影响范围：防循环中断与 turn.after 承接。
  private readonly pendingByAgent = new Map<string, MidTurnPendingRecord>();
  // 记录已触发过盘中预警的 agentId:turnKey 组合；影响范围：同回合严格去重。
  private readonly triggeredTurnKeys = new Set<string>();
  // 记录正在异步判定/发送中断中的 agentId，阻塞并发 agent_update 重入；影响范围：防抖。
  private readonly inFlightAgents = new Set<string>();

  // 构造统一的 agentId+turnKey 去重键；影响范围：内部 Set 键格式。
  private makeKey(agentId: string, turnKey: string): string {
    // 使用冒号分隔 agentId 与 turnKey；影响范围：triggeredTurnKeys。
    return `${agentId}:${turnKey}`;
  }

  // 判断指定 agentId+turnKey 是否已发送过盘中中断；影响范围：盘中去重门控。
  hasTriggered(agentId: string, turnKey: string): boolean {
    // 命中已触发集合即拒绝二次中断；影响范围：handleAgentUpdateForMidTurn。
    return this.triggeredTurnKeys.has(this.makeKey(agentId, turnKey));
  }

  // 标记指定 agentId+turnKey 已执行过盘中中断；影响范围：同回合防重入。
  markTriggered(agentId: string, turnKey: string): void {
    // 写入永久性回合去重键；影响范围：handleAgentUpdateForMidTurn。
    this.triggeredTurnKeys.add(this.makeKey(agentId, turnKey));
  }

  // 判断指定会话是否已有正在处理中的盘中预警检查；影响范围：异步并发防抖。
  isInFlight(agentId: string): boolean {
    // 返回内存并发锁状态；影响范围：handleAgentUpdateForMidTurn。
    return this.inFlightAgents.has(agentId);
  }

  // 占有会话级盘中检查并发锁；影响范围：异步并发防抖。
  markInFlight(agentId: string): void {
    // 登记当前正在处理中的会话 ID；影响范围：handleAgentUpdateForMidTurn。
    this.inFlightAgents.add(agentId);
  }

  // 释放会话级盘中检查并发锁；影响范围：异步并发防抖。
  clearInFlight(agentId: string): void {
    // 移除并发锁以允许后续非重复回合检测；影响范围：handleAgentUpdateForMidTurn。
    this.inFlightAgents.delete(agentId);
  }

  // 读取会话当前的挂起盘中 handoff 记录；影响范围：turn.after 承接判断。
  getPending(agentId: string): MidTurnPendingRecord | null {
    // 返回挂起记录或 null；影响范围：handleAgentTurnAfter。
    return this.pendingByAgent.get(agentId) ?? null;
  }

  // 判断会话是否已有挂起中的盘中中断，防止中断触发的短回合再次触发中断；影响范围：防死循环中断。
  hasPending(agentId: string): boolean {
    // 存在未消费的 pending 记录即停止再次中断；影响范围：handleAgentUpdateForMidTurn。
    return this.pendingByAgent.has(agentId);
  }

  // 写入或更新挂起的盘中 handoff 记录；影响范围：盘中预警登记。
  setPending(agentId: string, record: MidTurnPendingRecord): void {
    // 登记挂起记录供 turn.after 承接；影响范围：handleAgentUpdateForMidTurn。
    this.pendingByAgent.set(agentId, record);
  }

  // 清除指定会话的挂起盘中标记（如 handoff 完成或会话移除时）；影响范围：状态清理。
  clearPending(agentId: string): void {
    // 从挂起映射表移除对应会话；影响范围：handleAgentTurnAfter 与 remove 事件。
    this.pendingByAgent.delete(agentId);
  }
}

/**
 * 解析新建接力会话应写入的连续接力跳数（nextHop，1 起算）：
 * 1) 若源快照存在合法正整数标签 context-handoff.hop，则返回 hop + 1；
 * 2) 缺失时若携带 context-handoff.from-agent 或标题以 [Handoff] 开头（兼容历史未打标接力会话），视作至少已接力 1 跳并返回 2；
 * 3) 否则为首次接力，返回 1。
 * 业务背景：追踪连续接力深度以在 nextHop >= 2 时执行思考强度阶梯降档；影响范围：resolveTargetConfig 与新会话 labels。
 */
export function resolveNextHandoffHop(snapshot: Pick<AgentSnapshotLike, "labels" | "title">): number {
  // 读取源快照上已有的连续接力跳数标签并裁剪空白；影响范围：跳数解析。
  const rawHop = snapshot.labels?.[HANDOFF_HOP_LABEL]?.trim();
  // 若为严格正整数则直接递增 1 作为下一跳深度；影响范围：多跳计数。
  if (rawHop && /^\d+$/.test(rawHop)) {
    // 解析十进制整数；影响范围：数值校验。
    const parsedHop = Number.parseInt(rawHop, 10);
    // 仅接受 >= 1 的安全正整数，避免畸形值污染计数；影响范围：边界保护。
    if (Number.isSafeInteger(parsedHop) && parsedHop >= 1) {
      // 返回下一跳深度；影响范围：resolveNextHandoffHop。
      return parsedHop + 1;
    }
  }
  // 检查是否存在历史来源标签 context-handoff.from-agent（兼容老版本接力会话）；影响范围：缺失 hop 标签兜底。
  const hasFromAgent = Boolean(snapshot.labels?.["context-handoff.from-agent"]?.trim());
  // 检查标题是否以 [Handoff] 开头（忽略大小写与前导空白）；影响范围：缺失 hop 标签兜底。
  const hasHandoffTitle = /^\s*\[Handoff\]/i.test(snapshot.title ?? "");
  // 已处于接力链中却缺失 hop 标签时按第 2 跳起步（nextHop=2），全新原会话按第 1 跳起步；影响范围：阶梯降档触发门槛。
  return hasFromAgent || hasHandoffTitle ? 2 : 1;
}

/**
 * 对同 Provider 继承路径上的思考强度执行单步阶梯降档（xhigh -> high -> medium，低于或等于 medium 保持不变）。
 * 业务背景：抑制连续多跳接力继续维持高耗思考档位导致重复穿仓；影响范围：resolveTargetConfig。
 */
function stepDownThinkingOption(thinkingOptionId: string): string | undefined {
  // 规范化大小写与空白以匹配标准档位映射表；影响范围：阶梯降档查表。
  const normalized = thinkingOptionId.trim().toLowerCase();
  // 仅对 xhigh / high 返回下一级档位，其余档位返回 undefined 表示不降档；影响范围：THINKING_STEP_DOWN_MAP。
  return THINKING_STEP_DOWN_MAP[normalized];
}

/**
 * 剥离用于正则匹配副本中的常见 Markdown 行内装饰符（**、__、`），
 * 防止加粗或行内代码语法打断「结论：WARN」等交付信号匹配（原时间线文本保持不变）。
 * 影响范围：isSubagentFinalDeliveryCompleted。
 */
function stripMarkdownInlineDecorations(text: string): string {
  return text.replace(/\*\*|__|`/g, "");
}

// 只用本轮叙述判定交付。引用的旧断点、代码样例和可选建议不代表当前还有工作。
function deliveryText(text: string): string {
  let fence = "";
  const lines = text.split("\n").filter(line => {
    const marker = line.trimStart().match(/^(?:```+|~~~+)/)?.[0];
    if (fence) {
      if (marker?.startsWith(fence)) fence = "";
      return false;
    }
    if (marker) fence = marker;
    return !marker && !/^\s*(?:>|历史(?:记录|引用)[：:]|上轮原文[：:])/.test(line);
  });
  return stripMarkdownInlineDecorations(lines.join("\n"))
    .replace(/(?:此前|上轮|历史|引用)[^。！？\n「“]{0,12}[「“][^」”\n]*[」”]/g, "")
    .replace(/(?:没有|不存在|已无|无)(?:任何)?未完成(?:的)?(?:事项|任务|工作|待办|项)/g, "")
    .replace(/(?:无需|不需|不用|不必)等待(?:用户|主控|人工)(?:明确)?(?:授权|批准|确认|审批)/g, "");
}

const WAIT_FOR_USER = /(?:按|依照)?用户(?:已)?要求(?:停止|暂停|终止)|(?:等待|待|须经|需经)(?:用户|主控|人工)(?:明确)?(?:授权|批准|确认|审批)|未经(?:用户)?授权不得继续/;
const OUTSTANDING_DELIVERY = /(?:尚|仍|并|还)?未(?:宣称|宣布|表示)?(?:全部)?(?:完结|做完|交付完毕|收口|完成)|还没(?:做完|完成)|(?:接力|交接|下一棒|续接)(?:直接|请|者)?(?:从断点)?(?:继续|接手|推进|待续)|(?:等待|待)(?:自动|手动|[、或/])*(?:接力|交接|续接|下一棒)|续接(?:快照|断点)|(?:任务|交接|工作)待续|留给下一棒/;

/**
 * 判定子 Agent 末轮是否已明确完成任务并交付最终结果（仅用于 role === "subagent" 且 outcome.kind === "completed"）：
 * 1) 若该回合最新 todo 列表中仍有未完成项，禁止跳过（防止半途中断漏接）；
 * 2) 若该回合助手文本（剥离行内 Markdown 装饰后）包含未完待续、超限交接、失败待修或暂停信号，禁止跳过；
 * 3) 仅当存在明确的终审/交付完结信号时返回 true，拦截无意义的晚到接力。
 * 业务背景：根治已交付子 Agent 在末轮高上下文时被建多余 [Handoff] 后继并被父会话归档的问题；影响范围：handleAgentTurnAfter。
 */
export function isSubagentFinalDeliveryCompleted(
  // 跨页扫描命中的末轮所在页时间线条目；影响范围：末轮 todo 与 assistant_message 提取。
  entries: ReadonlyArray<TimelineEntryLike>,
  // 当前完成的末轮 turnId；影响范围：精确过滤本轮条目。
  turnId: string,
): boolean {
  // 无有效 turnId 时保守放行接力判定；影响范围：空值保护。
  if (!turnId.trim()) return false;
  // 提取属于当前完成回合的全部时间线条目；影响范围：末轮内容收集。
  const turnEntries = entries.filter((entry) => entry.turnId === turnId);
  // 收集当前回合中的最新 todo 项状态，若有未完成待办则直接判定未完结；影响范围：todo 完结校验。
  let latestTodoItems: ReadonlyArray<{ completed?: boolean; status?: string }> | null = null;
  // 收集当前回合全部助手文本输出；影响范围：文本交付信号匹配。
  const assistantTexts: string[] = [];
  // 单次遍历提取最新 todo 与全部 assistant_message 文本；影响范围：turnEntries 扫描。
  for (const entry of turnEntries) {
    // 更新本轮最新 todo 列表快照；影响范围：未完成 todo 拦截。
    if (entry.item.type === "todo" && Array.isArray(entry.item.items)) {
      // 记录最新 todo 项数组；影响范围：todo 校验。
      latestTodoItems = entry.item.items as ReadonlyArray<{ completed?: boolean; status?: string }>;
    // 收集非空助手回复正文；影响范围：交付完结正则判定。
    } else if (entry.item.type === "assistant_message" && typeof entry.item.text === "string") {
      // 裁剪空白并保留有效输出段落；影响范围：assistantTexts。
      const trimmed = entry.item.text.trim();
      // 仅收集非空文本；影响范围：assistantTexts。
      if (trimmed) assistantTexts.push(trimmed);
    }
  }
  // 若末轮存在未完成或进行中的 todo 项，明确视为任务未完结并放行接力；影响范围：防误跳过。
  if (
    latestTodoItems &&
    latestTodoItems.some((item) => item.completed === false || item.status === "pending" || item.status === "in_progress")
  ) {
    // 仍有未完成 todo，不允许跳过接力；影响范围：isSubagentFinalDeliveryCompleted。
    return false;
  }
  // 末轮无任何助手正文输出时保守放行接力；影响范围：防无输出回合漏接。
  if (assistantTexts.length === 0) return false;
  // 合并末轮助手输出文本，并仅在匹配副本上剥离 Markdown 行内装饰符（原文本不改）；影响范围：信号匹配。
  const combinedText = assistantTexts.join("\n");
  const normalizedText = deliveryText(combinedText);
  // 仅可选的新任务不构成当前待办。一般建议只跳过本分句，保留逗号后的未完说明。
  const currentWork = normalizedText.replace(/(?:可选建议|如有需要)[^。！？\n]*|建议[^，。！？；,;\n]*/g,
    clause => /尚未完成|未宣称完成|仍未完成/.test(clause) ? clause : "");
  // 若包含未完待续、超限交接、待修失败、进行中排查或暂停信号，一律禁止跳过接力；影响范围：负向安全门控。
  if (OUTSTANDING_DELIVERY.test(currentWork) || SUBAGENT_INCOMPLETE_OR_HANDOFF_RE.test(currentWork)) return false;
  // 仅当明确命中终审/全部完成/最终交付落盘/PASS 或 WARN 结论等正向信号时才判定已交付完结；影响范围：正向完结门控。
  return SUBAGENT_FINAL_DELIVERY_POSITIVE_RE.test(normalizedText);
}

/**
 * 通过二次 refresh() 核查目标会话是否已被归档、关闭或销毁；若 refresh 临时报错则 fail-open 返回 false，避免误杀健康接力。
 * 业务背景：拦截 createAgent 6.5s 异步窗口内原会话或父会话已被归档造成的晚到子 Agent；影响范围：建后继前后与投递前校验。
 */
async function isSessionInactiveOrArchived(
  // 待校验会话句柄；影响范围：调用 refresh() 获取最新状态。
  session: AgentRefLike,
  // refresh 返回 null 且本地兜底亦未返回会话时是否视作已失效（原/后继会话为 true；父会话为 false 以兼容缺省父会话测试夹具）；影响范围：null 语义区分。
  treatNullAsGone: boolean,
  // 日志器，用于记录瞬时查询异常；影响范围：故障可观测性。
  logger: HandoffLoggerLike,
  // 日志场景描述标签；影响范围：告警上下文。
  label: string,
  // projectless 空快照本地兜底上下文；影响范围：防止宿主 refresh() 返回 null 误判会话已归档/删除。
  fallback: {
    deps: HandoffEngineDeps;
    agentId: string;
    stage: string;
  },
): Promise<boolean> {
  // 捕获 refresh 网络/RPC 异常并执行 fail-open 降级；影响范围：接力稳定性。
  try {
    // 从宿主拉取目标会话最新实时快照；影响范围：竞态归档检测。
    const refreshed = await session.refresh();
    let snapshot = refreshed?.agent ?? null;
    if (!snapshot) {
      const resolved = await resolveAgentSnapshotWithFallback(
        fallback.deps,
        fallback.agentId,
        null,
        logger,
        fallback.stage,
      );
      if (resolved.snapshot) {
        snapshot = resolved.snapshot;
      } else if (resolved.status === "fallback_error") {
        // 本地兜底发生瞬时异常时按 fail-open 处理，避免误删/误归档健康后继。
        return false;
      } else {
        // 仅在本地兜底同样确认无会话（或未配置兜底）时按调用方策略判定失效。
        return treatNullAsGone;
      }
    }
    // 命中归档时间戳或生命周期 closed 状态均视作已停止；影响范围：中止/清理触发条件。
    return Boolean(snapshot.archivedAt || session.archivedAt || snapshot.status === "closed");
  } catch (error) {
    // 仅在真正抛错时打告警日志并 fail-open，避免临时抖动误归档健康会话；影响范围：异常处理。
    logger.warn(`[context-handoff] 二次核查 ${label} 状态失败，按未归档继续:`, errorText(error));
    // 返回 false 保持可用性；影响范围：fail-open 策略。
    return false;
  }
}

/**
 * 清理因竞态归档而中止投递的多余接力会话与本地待办状态。
 * 业务背景：防止 6.5s 窗口内已建出的孤儿 [Handoff] 子会话继续存活耗费 Token；影响范围：建后继后与投递前竞态拦截。
 */
async function cleanupAbortedSuccessor(params: {
  // 发动机依赖（含持久化 store 与 scheduler）；影响范围：待办清理。
  deps: HandoffEngineDeps;
  // 原会话 ID；影响范围：待办与定时清理键。
  oldAgentId: string;
  // 需要立即归档清理的多余后继会话 ID；影响范围：孤儿会话清理。
  successorId: string;
  // Paseo 客户端句柄；影响范围：调用 archive()。
  paseo: PaseoServerLike;
  // 日志器；影响范围：异常与清理日志。
  logger: Pick<Console, "info" | "warn" | "error">;
  // 拦截阶段与原因说明；影响范围：诊断日志。
  reason: string;
}): Promise<void> {
  // 解构清理参数；影响范围：下方清理步骤。
  const { deps, oldAgentId, successorId, paseo, logger, reason } = params;
  // 创建期间被移除时尚未登记待办，只回收孤儿，不能向源会话写回或清除其他后继的待办。
  try {
    const state = await deps.store.getAgentState(oldAgentId);
    if (state.pendingInitialPrompt?.successorId === successorId) {
      await deps.store.updateAgentState(oldAgentId, prev => {
        if (prev.pendingInitialPrompt?.successorId !== successorId) return prev;
        // 首条尚未投递，允许下一回合重新交接。
        return { ...prev, pendingInitialPrompt: undefined, handoffDone: false, handoffTargetAgentId: undefined };
      });
      await deps.store.withArchiveLock(oldAgentId, async () => {
        if ((await deps.store.getPendingArchive(oldAgentId))?.successorId !== successorId) return;
        getScheduler(deps).cancel(oldAgentId);
        await deps.store.removePendingArchive(oldAgentId);
      });
    }
  } catch (err) {
    logger.warn(`[context-handoff] 清理待投递及归档记录失败 (${oldAgentId}):`, errorText(err));
  }
  // 立即尝试归档多余的孤儿后继会话（若已被父会话先行归档则忽略报错）；影响范围：阻止孤儿会话启动。
  const successorSession = paseo.agents.ref(successorId);
  // 若确认后继尚未归档则执行 archive()；影响范围：孤儿清理。
  try {
    // 归档前先查一次后继当前是否已归档，避免对已归档会话重复报 warn；影响范围：日志降噪。
    const succSnap = await successorSession.refresh();
    // 仅当后继仍未归档时调用 archive()；影响范围：孤儿后继归档。
    if (succSnap?.agent?.id === successorId && !succSnap.agent.archivedAt && !successorSession.archivedAt &&
        !succSnap.agent.activeTurn && !successorSession.activeTurn && succSnap.agent.status !== "closed") {
      // 立即归档孤儿接力会话；影响范围：孤儿销毁。
      await successorSession.archive();
    }
  } catch (err) {
    // 归档失败打告警日志但不阻断外层流程；影响范围：容错。
    if (isArchivedTimelineError(err)) return;
    logger.warn(`[context-handoff] 清理孤儿接力会话 ${successorId} 失败:`, errorText(err));
  }
  // 记录竞态拦截与清理成功日志便于追踪；影响范围：daemon.log 审计。
  logger.info(`[context-handoff] ${reason}，已中止投递至接力会话 ${successorId} (old=${oldAgentId})`);
}

/**
 * 解析新会话的目标 provider/model、modeId 与 thinkingOptionId。
 * 切换 provider 时校验目标 provider 对 modeId 与 thinkingOptionId 的支持情况，避免不兼容参数导致创建失败。
 * 子 Agent 连续接力（nextHop >= 2）在显式配置为空且继承源模型时，对同 Provider 思考强度执行 xhigh -> high -> medium 安全降档；主会话保持继承源会话思考强度不自动降档。
 */
async function resolveTargetConfig(
  paseo: PaseoServerLike,
  snapshot: AgentSnapshotLike,
  configured: {
    providerModel: string;
    modeId: string;
    thinkingOptionId: string;
  },
  logger: Pick<Console, "info" | "warn" | "error">,
  // 可选对齐与接力深度上下文：支持 [rd]/[fe] 同 Provider Profile 对齐及多跳思考强度阶梯降档；影响范围：resolveTargetConfig。
  alignmentContext?: {
    role: "main" | "subagent";
    sourceTitle: string | null;
    paseoConfigPath?: string;
    // 当前接力目标跳数（1 起算，缺失时内部自动从 snapshot 计算）；影响范围：多跳阶梯降档判定。
    nextHop?: number;
  },
): Promise<{ config: AgentCreateConfig; resolvedProviderModel: string; modelAlignmentNote?: string; nextHop: number }> {
  // 计算并锁定本次接力的目标跳数（供降档判定与外层写 context-handoff.hop 标签共用）；影响范围：nextHop。
  const nextHop = alignmentContext?.nextHop ?? resolveNextHandoffHop(snapshot);
  // 记录用户是否显式配置了 provider/model（最高优先级，非空时禁止被 Profile 对齐或自动降档覆盖）；影响范围：显式优先级。
  const hasExplicitProviderModel = Boolean(configured.providerModel.trim());
  // 记录用户是否显式配置了 thinkingOptionId（最高优先级，非空时禁止被自动阶梯降档覆盖）；影响范围：显式优先级。
  const hasExplicitThinking = Boolean(configured.thinkingOptionId.trim());
  // 初始化生效的目标配置（默认保持入参不变）；业务背景：承接开发子 Agent 同 Provider 对齐结果；影响范围：下方模型/模式/思考强度解析。
  let effectiveConfigured = configured;
  // 初始化可选模型对齐摘要（仅触发对齐时写入，供日志与父会话通知展示）；影响范围：返回值 modelAlignmentNote。
  let modelAlignmentNote: string | undefined;
  // 仅当子 Agent 自动接力且 subHandoffProviderModel 为空（继承路径）时尝试开发 Profile 同 Provider 对齐；业务背景：不破坏显式配置与异构角色继承；影响范围：子 Agent 接力目标解析。
  if (alignmentContext?.role === "subagent" && !hasExplicitProviderModel) {
    // 识别旧子 Agent 标题行首是否为 [rd]/[fe] 开发角色；影响范围：排除 [qa]/[cr]/[easy]/[Advisor]/无前缀会话。
    const devTag = matchDevSubagentTitleTag(alignmentContext.sourceTitle);
    // 仅命中开发角色时才读取 Paseo config.json；影响范围：避免无关角色产生文件读取。
    if (devTag) {
      // 从 Paseo 配置加载最新开发 Profile（缺失或损坏时 fail-open 返回 null）；影响范围：Profile 获取。
      const devProfile = await loadDevWorkerProfile(alignmentContext.paseoConfigPath, logger);
      // 仅当旧子 Agent 与开发 Profile 同 Provider 且 model 不同时执行对齐，防止跨 Provider（如 codex）被强切；影响范围：同 Provider 安全对齐边界。
      if (
        devProfile &&
        snapshot.provider.trim().toLowerCase() === devProfile.provider.trim().toLowerCase() &&
        (snapshot.model?.trim() ?? "") !== devProfile.model.trim()
      ) {
        // 拼装对齐后的目标 provider/model 字符串；影响范围：新接力子 Agent 模型。
        const alignedProviderModel = `${devProfile.provider}/${devProfile.model}`;
        // 拼装旧子 Agent 模型标识用于日志与摘要对比；影响范围：对齐可观测性。
        const sourceProviderModel = snapshot.model ? `${snapshot.provider}/${snapshot.model}` : snapshot.provider;
        // 合并对齐目标：对齐 provider/model，且仅在 subHandoffModeId / subHandoffThinkingOptionId 为空时同步对齐 Profile 配置；影响范围：目标参数覆盖优先级。
        effectiveConfigured = {
          providerModel: alignedProviderModel,
          modeId: configured.modeId.trim() || devProfile.modeId || "",
          thinkingOptionId: configured.thinkingOptionId.trim() || devProfile.thinkingOptionId || "",
        };
        // 提取 Profile 展示标识（缺省回退通用名）；影响范围：对齐摘要文案。
        const profileLabel = devProfile.id || "dev-profile";
        // 构造简洁模型对齐原因摘要，供父会话通知与完成日志透传；影响范围：modelAlignmentNote。
        modelAlignmentNote = `已按开发 Profile ${profileLabel} 同 Provider 对齐: ${sourceProviderModel} -> ${alignedProviderModel}`;
        // 记录开发子 Agent 模型自动对齐日志，便于线上排障确认；影响范围：服务端日志输出。
        logger.info(`[context-handoff] 子 Agent ${snapshot.id} (${devTag}) ${modelAlignmentNote}`);
      }
    }
  }

  // 解析生效目标配置中的 provider 与 model（对齐后使用对齐值，否则沿用原配置）；影响范围：目标 provider/model 判定。
  const parsed = parseProviderModel(effectiveConfigured.providerModel);
  const targetProvider = parsed.provider || snapshot.provider;
  const targetModel = parsed.provider ? parsed.model : snapshot.model;
  const resolvedProviderModel = targetModel ? `${targetProvider}/${targetModel}` : targetProvider;

  const switchedProvider = targetProvider !== snapshot.provider;
  const switchedModel = switchedProvider || (targetModel !== null && targetModel !== snapshot.model);

  // 优先采用显式或对齐后的 modeId，为空时再按原逻辑继承 snapshot.currentModeId；影响范围：新接力会话权限模式。
  let modeId: string | undefined = effectiveConfigured.modeId.trim() || undefined;
  if (!modeId && snapshot.currentModeId) {
    if (!switchedProvider) {
      modeId = snapshot.currentModeId;
    } else if (paseo.providers?.listModes) {
      try {
        const listedModes = await paseo.providers.listModes(targetProvider);
        const supported = (listedModes.modes ?? []).some((mode) => mode.id === snapshot.currentModeId);
        if (supported) modeId = snapshot.currentModeId;
      } catch (error) {
        logger.warn("[context-handoff] 查询目标 provider mode 列表失败，将使用默认模式:", errorText(error));
      }
    }
  }

  // 优先采用显式或对齐后的 thinkingOptionId，为空时再按原逻辑继承或校验模型支持；影响范围：新接力会话思考强度。
  let thinkingOptionId: string | undefined = effectiveConfigured.thinkingOptionId.trim() || undefined;
  const sourceThinking = snapshot.effectiveThinkingOptionId ?? snapshot.thinkingOptionId ?? undefined;
  if (!thinkingOptionId && sourceThinking) {
    if (!switchedModel) {
      // 仅对子 Agent 在显式 providerModel 与显式 thinkingOptionId 均为空、未切换模型（继承源会话模型）且接力深度 >= 2 时执行同 Provider 思考强度阶梯降档；主会话保持原思考强度继承；影响范围：thinkingOptionId。
      const steppedDown =
        alignmentContext?.role === "subagent" &&
        !hasExplicitProviderModel &&
        !hasExplicitThinking &&
        nextHop >= 2
          ? stepDownThinkingOption(sourceThinking)
          : undefined;
      // 命中可降档位时校验目标模型能力列表，绝不传入模型不支持的思考强度；影响范围：同 Provider 降档安全性。
      if (steppedDown) {
        // 先预设候选为降档后的档位；影响范围：无模型目录接口时的回退值。
        let resolvedThinking: string | undefined = steppedDown;
        // 若宿主提供 listModels 能力且目标模型非空，则严格校验模型支持的 thinkingOptions；影响范围：防止不支持档位报错。
        if (targetModel && paseo.providers?.listModels) {
          // 捕获模型列表查询异常并安全回退原档位；影响范围：fail-open 稳定性。
          try {
            // 拉取同 Provider 的模型能力列表；影响范围：thinkingOptions 校验。
            const listedModels = await paseo.providers.listModels(targetProvider);
            // 定位目标模型定义；影响范围：capability lookup。
            const matchedModel = (listedModels.models ?? []).find((item) => item.id === targetModel);
            // 当模型声明了 thinkingOptions 列表时，严格校验降档值与原值是否被支持；影响范围：安全不传不支持档位。
            if (matchedModel?.thinkingOptions) {
              // 优先选用模型明确支持的降档档位；影响范围：阶梯降档生效。
              if (matchedModel.thinkingOptions.some((opt) => opt.id === steppedDown)) {
                // 降档档位受支持，采纳降档结果；影响范围：thinkingOptionId。
                resolvedThinking = steppedDown;
              // 若降档档位不受支持（如仅支持 high/xhigh 的模型遇到 high->medium），回退至受支持的原档位；影响范围：防止传 unsupported medium。
              } else if (matchedModel.thinkingOptions.some((opt) => opt.id === sourceThinking)) {
                // 保留受支持的原档位；影响范围：thinkingOptionId。
                resolvedThinking = sourceThinking;
              // 若模型声明支持列表均不含两者，则不传 thinkingOptionId 交给模型默认；影响范围：安全传参。
              } else {
                // 置空避免创建失败；影响范围：thinkingOptionId。
                resolvedThinking = undefined;
              }
            }
          } catch (error) {
            // 查询模型能力失败时打告警并保守保留原思考强度；影响范围：容错降级。
            logger.warn("[context-handoff] 多跳降档校验模型 thinkingOptions 失败，将沿用原思考强度:", errorText(error));
            // 保持源思考强度；影响范围：resolvedThinking。
            resolvedThinking = sourceThinking;
          }
        }
        // 应用最终校验后的思考强度；影响范围：thinkingOptionId。
        thinkingOptionId = resolvedThinking;
        // 若确实发生降档，输出脱敏调试日志便于追溯接力跳数与档位变化；影响范围：可观测性。
        if (thinkingOptionId && thinkingOptionId !== sourceThinking) {
          // 打印会话 ID、接力跳数及思考强度变化；影响范围：daemon.log。
          logger.info(
            `[context-handoff] 会话 ${snapshot.id} 连续接力 (nextHop=${nextHop}) 思考强度阶梯降档: ${sourceThinking} -> ${thinkingOptionId}`,
          );
        }
      } else {
        // 首跳或无需降档时保持继承源会话思考强度；影响范围：thinkingOptionId。
        thinkingOptionId = sourceThinking;
      }
    } else if (targetModel && paseo.providers?.listModels) {
      try {
        const listedModels = await paseo.providers.listModels(targetProvider);
        const matchedModel = (listedModels.models ?? []).find((item) => item.id === targetModel);
        const supported = (matchedModel?.thinkingOptions ?? []).some((opt) => opt.id === sourceThinking);
        if (supported) thinkingOptionId = sourceThinking;
      } catch (error) {
        logger.warn("[context-handoff] 查询目标模型 thinkingOptionId 失败，将使用默认强度:", errorText(error));
      }
    }
  }

  return {
    resolvedProviderModel,
    // 返回解析出的接力跳数，供创建新会话写入 context-handoff.hop 标签；影响范围：调用方 labels 写入。
    nextHop,
    // 透传可选模型对齐摘要，仅触发对齐时附加该字段；影响范围：调用方日志与父会话通知。
    ...(modelAlignmentNote ? { modelAlignmentNote } : {}),
    config: {
      provider: resolvedProviderModel,
      ...(modeId ? { modeId } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
    },
  };
}

/**
 * 创建新 Agent；当带 thinkingOptionId 创建失败时，移除 thinkingOptionId 自动重试一次。
 */
async function createAgentWithThinkingFallback(
  paseo: PaseoServerLike,
  workspaceId: string | null,
  cwd: string,
  options: AgentCreateOptionsLike,
  logger: Pick<Console, "info" | "warn" | "error">,
  canRetry?: () => Promise<boolean>,
): Promise<AgentCreateResultLike> {
  const invokeCreate = async (createOpts: AgentCreateOptionsLike) => {
    if (workspaceId) {
      return paseo.workspaces.ref(workspaceId).agents.create(createOpts);
    }
    return paseo.agents.create({ ...createOpts, cwd });
  };

  try {
    return await invokeCreate(options);
  } catch (firstError) {
    if (!options.config.thinkingOptionId || (canRetry && !await canRetry())) throw firstError;
    logger.warn(
      `[context-handoff] 创建 Agent 失败 (${errorText(firstError)})，尝试移除 thinkingOptionId (${options.config.thinkingOptionId}) 重试`,
    );
    const { thinkingOptionId: _dropped, ...restConfig } = options.config;
    const retryOptions: AgentCreateOptionsLike = {
      ...options,
      idempotencyKey: options.idempotencyKey ? `${options.idempotencyKey}-no-thinking` : undefined,
      config: restConfig,
    };
    return invokeCreate(retryOptions);
  }
}

/**
 * 使用固定 messageId 向接力/Fork 会话投递首条消息（可选携带 chat_history 附件）；
 * 首次失败时按同一 messageId 重试一次；仅在宿主/模型明确拒绝 attachments 参数时回退内联附带上下文。
 */
async function sendInitialPromptWithRetry(
  session: AgentRefLike,
  prompt: string,
  messageId: string,
  logger: Pick<Console, "info" | "warn" | "error">,
  attachments?: ReadonlyArray<AgentTextAttachmentLike>,
  canSend?: () => Promise<boolean>,
): Promise<"sent" | "unsent" | "unknown"> {
  const sendOpts = attachments && attachments.length > 0 ? { messageId, attachments } : { messageId };
  const sendWithQueueFallback = async (
    text: string,
    opts: { messageId: string; attachments?: ReadonlyArray<AgentTextAttachmentLike> },
  ): Promise<boolean> => {
    if (canSend && !await canSend()) return false;
    try {
      await session.send(text, { ...opts, activeTurnBehavior: "queue" });
      return true;
    } catch (err) {
      const msg = errorText(err);
      if (/needs an agent sender|sourceAgentId|activeTurnBehavior/i.test(msg)) {
        logger.warn(
          `[context-handoff] 宿主不支持非 Agent 显式 activeTurnBehavior=queue (${msg})，回退为默认投递`,
        );
        if (canSend && !await canSend()) return false;
        await session.send(text, opts);
        return true;
      }
      throw err;
    }
  };
  try {
    return await sendWithQueueFallback(prompt, sendOpts) ? "sent" : "unsent";
  } catch (firstError) {
    logger.warn(
      `[context-handoff] 投递接力首条 Prompt 失败 (${errorText(firstError)})，将使用固定 messageId=${messageId} 重试一次`,
    );
    try {
      // 首投报错可能只是回执丢失，重试被拦时不能把已启动的后继当成孤儿。
      return await sendWithQueueFallback(prompt, sendOpts) ? "sent" : "unknown";
    } catch (secondError) {
      if (!attachments || attachments.length === 0) {
        throw secondError;
      }
      const msg = errorText(secondError);
      if (!/attachment|schema|unsupported|unrecognized/i.test(msg)) {
        throw secondError;
      }
      logger.warn(
        `[context-handoff] 宿主或模型拒绝 attachments (${msg})，回退为内联上下文附加首条消息`,
      );
      const inlinePrompt = `${attachments.map((a) => a.text).join("\n\n")}\n\n---\n\n${prompt}`;
      return await sendWithQueueFallback(inlinePrompt, { messageId: `${messageId}-inline` }) ? "sent" : "unknown";
    }
  }
}

/**
 * 执行或恢复「已建 successor 的首条 Prompt 投递 + 宿主接受后收尾流程」：
 * 1) 使用固定 messageId 投递首条 Prompt（宿主拒绝则抛错并保留 pendingInitialPrompt）；
 * 2) 宿主接受后立即清除 pendingInitialPrompt 持久化标记；
 * 3) 按既定策略追加主会话正向通知、执行立即归档、通知父会话与追加接力会话反向通知。
 * 业务背景：统一首次投递、次轮恢复与启动恢复路径，避免双失败或崩溃后丢失上下文与通知；影响范围：handoff-engine 投递与恢复。
 */
async function completeInitialPromptDelivery(params: {
  deps: HandoffEngineDeps;
  oldAgentId: string;
  oldSession: AgentRefLike;
  pending: PendingInitialPromptRecord;
  newlyCreated?: boolean;
  sourceReady?: () => Promise<boolean>;
  valid?: () => boolean;
  paseo: PaseoServerLike;
  logger: HandoffLoggerLike;
}): Promise<{ archivedOldNow: boolean; aborted?: boolean }> {
  const { deps, oldAgentId, oldSession, pending, paseo, logger } = params;
  const scheduler = getScheduler(deps);
  const valid = params.valid ?? (() => {
    const { epoch } = scheduler.turnCycle(oldAgentId);
    return () => scheduler.isCurrentCycle(oldAgentId, epoch);
  })();
  const sourceReady = params.sourceReady ?? (async () => {
    if (!valid()) return false;
    const fresh = (
      await resolveAgentSnapshotWithFallback(
        deps,
        oldAgentId,
        (await oldSession.refresh())?.agent ?? null,
        logger,
        "completeInitialPromptDelivery.sourceReady",
      )
    ).snapshot;
    if (!valid() || fresh?.id !== oldAgentId || fresh.archivedAt || fresh.status === "closed" || fresh.activeTurn) return false;
    const latest = await scanLatestRealTurnInTail(oldSession.timeline);
    const live = oldSession.current() ?? fresh;
    return valid() && !live?.activeTurn && !live?.archivedAt && live?.status !== "closed" &&
      (!latest.lastRealTurnId || latest.lastRealTurnId === pending.turnId) &&
      !oldSession.activeTurn && !oldSession.archivedAt && !deps.ledgerStore?.isArchived(oldAgentId) &&
      !deps.hasActiveModelRouteSwitch?.(oldAgentId);
  });
  // 按已登记的 successorId 获取接力会话引用，绝不新建第二个 successor；影响范围：接力会话投递。
  const successorSession = paseo.agents.ref(pending.successorId);
  // 投递前二次 refresh()（空快照回落本地 fetchSwitchAgent）核查原会话是否已被归档/关闭/删除，拦截 6.5s 异步窗口或恢复期间的晚到投递；业务背景：根治早夭孤儿子 Agent；影响范围：completeInitialPromptDelivery。
  if (
    !valid() ||
    (!params.sourceReady &&
      (await isSessionInactiveOrArchived(oldSession, true, logger, `原会话 ${oldAgentId}`, {
        deps,
        agentId: oldAgentId,
        stage: "completeInitialPromptDelivery.source",
      })))
  ) {
    // 清理待投递与待归档状态并立刻归档孤儿后继会话；影响范围：防孤儿会话启动。
    await cleanupAbortedSuccessor({
      deps,
      oldAgentId,
      successorId: pending.successorId,
      paseo,
      logger,
      reason: `投递首条 Prompt 前校验发现原会话 ${oldAgentId} 已归档或关闭`,
    });
    // 返回中止标记以便调用方跳过后续动作；影响范围：handleAgentTurnAfter。
    return { archivedOldNow: false, aborted: true };
  }
  // 若为子 Agent 且存在父会话 ID，投递前二次 refresh() 核查父会话是否已归档/关闭；业务背景：防止父会话已结束或已接管后仍启动多余子会话；影响范围：completeInitialPromptDelivery。
  if (pending.role === "subagent" && pending.parentId) {
    // 获取父会话句柄；影响范围：父会话状态核查。
    const parentCheckSession = paseo.agents.ref(pending.parentId);
    // 父会话已确认归档或关闭时中止投递并清理孤儿后继；影响范围：子 Agent 竞态拦截。
    if (
      await isSessionInactiveOrArchived(parentCheckSession, false, logger, `父会话 ${pending.parentId}`, {
        deps,
        agentId: pending.parentId,
        stage: "completeInitialPromptDelivery.parent",
      })
    ) {
      // 清理待投递与待归档状态并立刻归档孤儿后继会话；影响范围：防孤儿会话启动。
      await cleanupAbortedSuccessor({
        deps,
        oldAgentId,
        successorId: pending.successorId,
        paseo,
        logger,
        reason: `投递首条 Prompt 前校验发现父会话 ${pending.parentId} 已归档或关闭`,
      });
      // 返回中止标记以便调用方跳过后续动作；影响范围：handleAgentTurnAfter。
      return { archivedOldNow: false, aborted: true };
    }
  }
  // 投递前二次 refresh() 核查接力会话本身是否已被外部（如父会话）归档/关闭；业务背景：避免向已归档后继重复投递；影响范围：completeInitialPromptDelivery。
  if (
    await isSessionInactiveOrArchived(successorSession, true, logger, `接力会话 ${pending.successorId}`, {
      deps,
      agentId: pending.successorId,
      stage: "completeInitialPromptDelivery.successor",
    })
  ) {
    // 清理残余待投递与待归档状态；影响范围：状态收敛。
    await cleanupAbortedSuccessor({
      deps,
      oldAgentId,
      successorId: pending.successorId,
      paseo,
      logger,
      reason: `投递首条 Prompt 前校验发现接力会话 ${pending.successorId} 已归档或关闭`,
    });
    // 返回中止标记以便调用方跳过后续动作；影响范围：handleAgentTurnAfter。
    return { archivedOldNow: false, aborted: true };
  }
  // 以固定 messageId 投递首条交接 Prompt；若两次尝试均在宿主接受前失败则向上抛错，保留 pendingInitialPrompt 以便后续恢复。
  const delivery = valid() ? await sendInitialPromptWithRetry(successorSession, pending.prompt, pending.messageId,
    logger, undefined, sourceReady) : "unsent";
  if (delivery !== "sent") {
    // 恢复重投也可能已有宿主回执在途，只有新建且从未投递的后继可安全回收。
    if (params.newlyCreated && delivery === "unsent") {
      await cleanupAbortedSuccessor({ deps, oldAgentId, successorId: pending.successorId, paseo, logger,
        reason: "源回合变化，取消首条投递" });
    }
    return { archivedOldNow: false, aborted: true };
  }
  if (!valid()) return { archivedOldNow: false };
  // 宿主已接受首条 Prompt 后才清除持久化待投递标记，确保崩溃或双失败场景可恢复；影响范围：state.json pendingInitialPrompt。
  await deps.store.clearPendingInitialPrompt(oldAgentId);
  if (!valid()) return { archivedOldNow: false };

  return finishPromptDelivery({ deps, oldAgentId, oldSession, pending, paseo, logger, valid, successorSession, sourceReady });
}

async function finishPromptDelivery(params: {
  deps: HandoffEngineDeps; oldAgentId: string; oldSession: AgentRefLike; pending: PendingInitialPromptRecord;
  paseo: PaseoServerLike; logger: HandoffLoggerLike; valid: () => boolean;
  successorSession: AgentRefLike; fallback?: NativeFallback; sourceReady?: () => Promise<boolean>;
}): Promise<{ archivedOldNow: boolean }> {
  const { deps, oldAgentId, oldSession, pending, paseo, logger, valid, successorSession, fallback } = params;
  const scheduler = getScheduler(deps);
  // 初始化本轮是否完成立即归档的标志；影响范围：父会话通知与反向通知 archivedOld 字段。
  let archivedOldNow = false;
  // 从持久化投递上下文还原立即归档与延迟归档策略，避免受恢复时刻配置变化影响；影响范围：旧会话归档与通知文案。
  const shouldImmediateArchive = pending.effectiveDelayMinutes === 0;
  const shouldDelayArchive = pending.effectiveDelayMinutes > 0;

  // 修复 5：主会话正向通知必须在立即归档前追加，避免宿主归档关闭实时会话后 timeline.append 被拒绝；影响范围：主会话时间线正向通知。
  if (
    pending.role === "main" &&
    await canAppendTimeline(
      oldSession,
      oldAgentId,
      logger,
      () => !!deps.ledgerStore?.isArchived(oldAgentId),
      fallback ? deps : undefined,
    ) && valid()
  ) {
    const noticeData: HandoffNoticeData = {
      sourceAgentId: oldAgentId,
      targetAgentId: pending.successorId,
      targetProviderModel: pending.resolvedProviderModel,
      usedTokens: pending.usedTokens,
      handoffFilePath: pending.handoffFilePath,
      archivedOld: false,
      createdAt: pending.createdAt,
      direction: "outgoing",
      ...(pending.sourceTitle ? { sourceTitle: pending.sourceTitle } : {}),
      archiveDelayMinutes: pending.effectiveDelayMinutes,
    };
    await oldSession.timeline
      .append({
        type: "plugin",
        id: `context-handoff-${oldAgentId}-${pending.turnId}`,
        kind: HANDOFF_NOTICE_KIND,
        version: HANDOFF_NOTICE_VERSION,
        data: noticeData,
      })
      .catch((err) => {
        if (isArchivedTimelineError(err)) {
          logger.debug?.(`[context-handoff] 跳过已归档/缺失旧主会话 ${oldAgentId} 的时间线通知:`, errorText(err));
          return;
        }
        logger.warn(`[context-handoff] 追加旧主会话时间线通知失败:`, errorText(err));
      });
  }

  // 执行立即归档（delay=0 路径）；放在旧主会话正向通知之后，并在父会话与接力会话通知之前得出真实归档结果；影响范围：archivedOldNow 与后续通知描述。
  if (!fallback && shouldImmediateArchive && valid() && await params.sourceReady?.() && valid()) {
    try {
      await oldSession.archive();
      archivedOldNow = true;
    } catch (err) {
      logger.warn(`[context-handoff] 归档旧会话 ${oldAgentId} 失败:`, errorText(err));
    }
  }

  // 立即归档可能在 archive 返回前使源代数失效。已投递的通知只检查插件与各自目标。
  if (scheduler.isDisposed()) return { archivedOldNow };
  if (pending.role === "subagent" && pending.parentId) {
    // 子 Agent 自动 Handoff 后通知未归档的父 Agent，按实际归档结果写明成功/失败/延迟策略；影响范围：父会话通知文案。
    try {
      const parentSession = paseo.agents.ref(pending.parentId);
      const directParentSnap = (await parentSession.refresh())?.agent ?? null;
      // 仅降级路径允许直取为空后经公开快照兜底（下游具备完整队列/权限/同宿主校验）；普通非降级路径恢复 B2 行为，避免绕过校验发父通知。
      const parentSnap = fallback
        ? (
            await resolveAgentSnapshotWithFallback(
              deps,
              pending.parentId,
              directParentSnap,
              logger,
              "finishPromptDelivery.parent",
            )
          ).snapshot
        : directParentSnap;
      if (!scheduler.isDisposed() && parentSnap?.id === pending.parentId &&
          !parentSnap.archivedAt && parentSnap.status !== "closed" &&
          !parentSession.archivedAt && !deps.ledgerStore?.isArchived(pending.parentId)) {
        const roleTag = pending.rolePrefix ? `${pending.rolePrefix} ` : "";
        const archivePolicyLine = shouldDelayArchive
          ? `- 旧子会话归档策略: 旧子会话 \`${oldAgentId}\` 将于 ${pending.effectiveDelayMinutes} 分钟后（successor 首轮完成后）归档`
          : shouldImmediateArchive
            ? archivedOldNow
              ? `- 旧子会话归档策略: 已立即归档旧子会话 \`${oldAgentId}\``
              : `- 旧子会话归档策略: 尝试立即归档旧子会话 \`${oldAgentId}\` 失败（仍保留未归档）`
            : `- 旧子会话归档策略: 不自动归档（保留旧子会话 \`${oldAgentId}\`）`;
        const parentNotice = [
          `[Context Handoff 通知] 子 Agent \`${oldAgentId}\`${roleTag ? ` (${roleTag.trim()})` : ""} 上下文用量已达 ${pending.usedTokens.toLocaleString("en-US")} tokens，已自动 Handoff 至接力子 Agent \`${pending.successorId}\`。`,
          // 当触发了开发 Profile 同 Provider 模型对齐时，在父会话通知目标模型行附带简洁原因摘要；影响范围：父会话通知可读性。
          `- 目标模型: \`${pending.resolvedProviderModel}\`${pending.modelAlignmentNote ? `（${pending.modelAlignmentNote}）` : ""}`,
          `- 交接记录文件: \`${pending.handoffFilePath}\``,
          archivePolicyLine,
          ...(fallback ? [`原回合 ${pending.turnId}，关联消息 ${fallback.messageId}。仅通知，未建立父级订阅。`] : []),
          `请后续通过 \`${pending.successorId}\` 跟进该子任务进度与结果。`,
        ].join("\n");
        if (fallback) {
          const queue = await parentSession.queue?.list();
          if (queue?.held !== false || queue.items.length || hasPendingPermissions(parentSnap, parentSession) ||
              switchIdentity(parentSession, pending.parentId)?.serverId !== fallback.serverId) {
            throw new Error("无法安全通知父级");
          }
        }
        await parentSession.send(parentNotice, {
          // 传入触发 Handoff 的子 Agent ID，满足 @getpaseo/client 对 queue 投递的来源校验；业务背景：修复子 Agent 通知父 Agent 100% 报错；影响范围：仅子 Agent 接力通知父会话
          sourceAgentId: oldAgentId,
          messageId: `context-handoff-notify:${oldAgentId}:${pending.turnId}`,
          activeTurnBehavior: "queue",
        });
        if (fallback) await recordParentNotice(deps, oldSession, oldAgentId, fallback, "notified");
      } else if (fallback) {
        throw new Error("父级已失效，未通知");
      }
    } catch (err) {
      if (fallback) await recordParentNotice(deps, oldSession, oldAgentId, fallback, "unknown");
      logger.warn(`[context-handoff] 通知父 Agent ${pending.parentId} 失败:`, errorText(err));
    }
  }

  // 在 successor 时间线追加反向通知行（archivedOld 反映实际立即归档是否成功）；影响范围：双向关联与真实归档状态。
  const reverseNoticeData: HandoffNoticeData = {
    sourceAgentId: oldAgentId,
    targetAgentId: pending.successorId,
    targetProviderModel: pending.resolvedProviderModel,
    usedTokens: pending.usedTokens,
    handoffFilePath: pending.handoffFilePath,
    archivedOld: archivedOldNow,
    createdAt: pending.createdAt,
    direction: "incoming",
    ...(pending.sourceTitle ? { sourceTitle: pending.sourceTitle } : {}),
    archiveDelayMinutes: pending.effectiveDelayMinutes,
  };
  if (
    !scheduler.isDisposed() && await canAppendTimeline(successorSession, pending.successorId, logger,
      () => !!deps.ledgerStore?.isArchived(pending.successorId), fallback ? deps : undefined) && !scheduler.isDisposed()
  ) {
    await successorSession.timeline
      .append({
        type: "plugin",
        id: `context-handoff-from-${oldAgentId}-${pending.turnId}`,
        kind: HANDOFF_NOTICE_KIND,
        version: HANDOFF_NOTICE_VERSION,
        data: reverseNoticeData,
      })
      .catch((err) => {
        if (isArchivedTimelineError(err)) {
          logger.debug?.(
            `[context-handoff] 跳过已归档/缺失接力会话 ${pending.successorId} 的反向时间线通知:`,
            errorText(err),
          );
          return;
        }
        logger.warn(`[context-handoff] 追加接力会话反向时间线通知失败:`, errorText(err));
      });

    // 主会话标准自动新建交接同步追加上一轮完整回复卡片（已脱敏且 <=56KB JSON，按固定 id 幂等写入，失败 fail-open 不阻塞主流程）；仅新建主会话执行，原地交接不走此路径。
    if (
      pending.role === "main" &&
      pending.previousReplyCard &&
      !scheduler.isDisposed() &&
      !successorSession.archivedAt &&
      !successorSession.current()?.archivedAt &&
      !deps.ledgerStore?.isArchived(pending.successorId)
    ) {
      await successorSession.timeline
        .append({
          type: "plugin",
          id: `context-handoff-prev-reply-${oldAgentId}-${pending.turnId}`,
          kind: HANDOFF_PREVIOUS_REPLY_KIND,
          version: HANDOFF_PREVIOUS_REPLY_VERSION,
          data: pending.previousReplyCard,
        })
        .catch((err) => {
          if (isArchivedTimelineError(err)) {
            logger.debug?.(
              `[context-handoff] 跳过已归档/缺失接力会话 ${pending.successorId} 的上一轮回复卡片:`,
              errorText(err),
            );
            return;
          }
          logger.warn(`[context-handoff] 追加接力会话上一轮回复卡片失败:`, errorText(err));
        });
    }
  }

  logger.info(
    // 完成日志在存在模型对齐摘要时追加原因说明，便于审计每次接力的模型变更来源；影响范围：服务端完成日志。
    `[context-handoff] ${pending.role} ${oldAgentId} (${pending.usedTokens} tokens) 已完成 Handoff -> ${pending.successorId} (${pending.resolvedProviderModel})${pending.modelAlignmentNote ? ` [${pending.modelAlignmentNote}]` : ""}`,
  );

  return { archivedOldNow };
}

async function appendInPlaceNotice(
  deps: HandoffEngineDeps, session: AgentRefLike, id: string,
  pending: NonNullable<AgentHandoffRecord["nativeFallback"]>["notice"],
  mode: InPlaceHandoffNoticeData["mode"], status: InPlaceHandoffNoticeData["status"],
  reason: string, postCompactTokens?: number, idSuffix?: string,
): Promise<void> {
  const logger = deps.logger ?? console;
  if (!await canAppendTimeline(session, id, logger, () => !!deps.ledgerStore?.isArchived(id), deps)) return;
  const data: InPlaceHandoffNoticeData = {
    agentId: id, role: pending.role, strategy: pending.strategy, targetProviderModel: pending.resolvedProviderModel,
    handoffFilePath: pending.handoffFilePath, usedTokens: pending.preCompactTokens, mode, status, reason,
    ...(postCompactTokens !== undefined ? { postCompactTokens } : {}),
    createdAt: (deps.now?.() ?? new Date()).toISOString(),
  };
  await session.timeline
    .append({
      type: "plugin",
      id: `context-handoff-in-place:${id}:${pending.sourceTurnId}:${status}${idSuffix ? `:${idSuffix}` : ""}`,
      kind: IN_PLACE_HANDOFF_NOTICE_KIND, version: IN_PLACE_HANDOFF_NOTICE_VERSION, data,
    })
    .catch((err) => {
      // 子会话原地交接后被父会话并发归档会触发 Unknown agent / archived，静默降级 debug 杜绝未捕获 L50。
      if (isArchivedTimelineError(err)) {
        logger.debug?.(`[context-handoff] 跳过已归档/缺失会话 ${id} 的原会话交接时间线通知:`, errorText(err));
        return;
      }
      logger.warn(`[context-handoff] 追加原会话交接时间线通知失败 (${id}):`, errorText(err));
    });
}

function buildPendingNoticeFromSilent(
  pending: PendingSilentInPlaceRecord,
  nowMs: number,
): PendingInPlaceCompactRecord {
  return {
    sourceTurnId: pending.sourceTurnId,
    role: "main",
    strategy: pending.strategy,
    parentId: null,
    compactMessageId: pending.compactMessageId,
    resumeMessageId: pending.resumeMessageId,
    resumePrompt: pending.resumePrompt,
    preCompactTokens: pending.usedTokens,
    handoffThreshold: pending.handoffThreshold,
    handoffFilePath: pending.handoffFilePath,
    resolvedProviderModel: pending.resolvedProviderModel,
    ...(pending.baselineCursor ? { baselineCursor: pending.baselineCursor } : {}),
    sourceProvider: pending.sourceProvider,
    sourceModel: pending.sourceModel,
    sourceModeId: pending.sourceModeId,
    sourceThinkingOptionId: pending.sourceThinkingOptionId,
    sourceRequestedThinkingOptionId: pending.sourceRequestedThinkingOptionId ?? null,
    sentAt: pending.createdAt,
    deadlineAtMs: nowMs,
  };
}

/** 将未重放的拦截消息合并入私有人工核实记录；空输入原样返回早前记录不覆写元数据，非空输入为每条消息补齐各自代次归属并保留去重上限。 */
function appendUnreplayedSilentIntercept(
  prevRecord: AgentHandoffRecord["unreplayedSilentIntercept"],
  params: {
    sourceTurnId: string;
    reason: "missing_identity" | "existing_handoff" | "superseded_late_reject";
    handoffFilePath: string;
    newMessages: ReadonlyArray<RetainedInterceptedMessage>;
    recordedAt: string;
  },
): AgentHandoffRecord["unreplayedSilentIntercept"] {
  const normalizedIncoming = mergeRetainedInterceptedMessages(
    params.newMessages.map((msg) => ({
      ...msg,
      sourceTurnId: msg.sourceTurnId ?? params.sourceTurnId,
    })),
    undefined,
  );
  if (normalizedIncoming.length === 0) {
    return prevRecord;
  }
  const prevMessages = (prevRecord?.messages ?? []).map((msg) => ({
    ...msg,
    ...(msg.sourceTurnId
      ? { sourceTurnId: msg.sourceTurnId }
      : prevRecord?.sourceTurnId
        ? { sourceTurnId: prevRecord.sourceTurnId }
        : {}),
  }));
  const mergedMessages = mergeRetainedInterceptedMessages(
    [...prevMessages, ...normalizedIncoming],
    undefined,
  );
  return {
    sourceTurnId: params.sourceTurnId,
    reason: params.reason,
    handoffFilePath: params.handoffFilePath,
    messages: mergedMessages,
    recordedAt: params.recordedAt,
  };
}

function nativeConflictErrorText(kind: "missing_identity" | "existing_handoff"): string {
  return kind === "missing_identity"
    ? "无法确认宿主身份，已停止本次静默原地切换，请人工核实，勿重复投递。"
    : "检测到已有接力记录，已停止本次静默原地切换，请人工核实原后继，勿重复投递。";
}

function hasNativeOwnershipConflict(
  deps: HandoffEngineDeps,
  agentId: string,
  pendingSourceTurnId: string,
  state: AgentHandoffRecord,
  scheduler: ArchiveScheduler,
): boolean {
  return Boolean(
    state.handoffTargetAgentId ||
      state.nativeFallback ||
      state.pendingInitialPrompt ||
      state.pendingInPlaceSwitch ||
      state.pendingInPlaceCompact ||
      (state.pendingSilentInPlace && state.pendingSilentInPlace.sourceTurnId !== pendingSourceTurnId) ||
      state.lastSwitchReceipt?.sourceTurnId === pendingSourceTurnId ||
      deps.hasActiveModelRouteSwitch?.(agentId) ||
      scheduler.hasInPlace(agentId),
  );
}

/**
 * 在解除 pending 与 silent-hooks marker 且未持有 agent 锁时，做单次 best-effort 幂等回送原会话：
 * - native_switch 路径在 refresh 前后及每次 send 前均复核原始宿主 serverId 与最新持久化归属，失配/缺失/新接力时仅保存未发消息至私有记录；
 * - 回送前核对目标会话实时状态与 liveProvider === sourceProvider，绝不向已归档会话或新 Provider 错投旧消息；
 * - 任意发送失败仅记录告警并追加时间线失败提醒卡，绝不把回执留盘。
 */
async function replayInterceptedMessagesToSession(params: {
  deps: HandoffEngineDeps;
  paseo?: PaseoServerLike;
  session: AgentRefLike;
  agentId: string;
  pending: PendingSilentInPlaceRecord;
  messages: ReadonlyArray<RetainedInterceptedMessage>;
  reason: string;
  noticeIdSuffix?: string;
  expectedServerId?: string;
  skipNativeGuardNotice?: boolean;
}): Promise<{
  allSent: boolean;
  sentCount: number;
  failedCount: number;
  blockedByNativeGuard?: "missing_identity" | "existing_handoff";
}> {
  const logger = params.deps.logger ?? console;
  const nowDate = params.deps.now ? params.deps.now() : new Date();
  const nowMs = nowDate.getTime();
  const isNativeSwitch = params.pending.mode === "native_switch";
  const scheduler = getScheduler(params.deps);
  const resolveLiveRef = () =>
    params.paseo ? params.paseo.agents.ref(params.agentId) : params.session;

  const matchesOrigin = (ref: AgentRefLike) =>
    Boolean(params.expectedServerId && switchIdentity(ref, params.agentId)?.serverId === params.expectedServerId);

  const retainUnsent = async (
    ref: AgentRefLike,
    kind: "missing_identity" | "existing_handoff",
    nextIndex: number,
    sentCountSoFar: number,
    failedCountSoFar: number,
    reason = nativeConflictErrorText(kind),
  ) => {
    const unsent = params.messages.slice(nextIndex);
    const recordedAt = (params.deps.now ? params.deps.now() : new Date()).toISOString();
    if (unsent.length > 0) {
      await params.deps.store.updateAgentState(params.agentId, (prev) => {
        const updated = appendUnreplayedSilentIntercept(prev.unreplayedSilentIntercept, {
          sourceTurnId: params.pending.sourceTurnId,
          reason: kind,
          handoffFilePath: params.pending.handoffFilePath,
          newMessages: unsent,
          recordedAt,
        });
        return updated ? { ...prev, unreplayedSilentIntercept: updated } : prev;
      });
    }
    await params.deps.store.clearSilentInterceptReceipt?.(
      params.agentId,
      params.pending.sourceTurnId,
    );
    logger.warn(
      `[context-handoff] ${params.agentId} 停止回送未发消息 (kind=${kind}, sent=${sentCountSoFar}, unsent=${unsent.length}, reason=${redactSecrets(params.reason)})`,
    );
    if (!params.skipNativeGuardNotice) {
      await appendInPlaceNotice(
        params.deps,
        ref,
        params.agentId,
        buildPendingNoticeFromSilent(params.pending, nowMs),
        params.pending.mode,
        "unconfirmed",
        `${reason} 已停止自动回送未发消息，原消息已保留供人工核实，请勿重复投递。`,
        undefined,
        params.noticeIdSuffix ?? `replay-${kind}`,
      ).catch((err) => {
        logger.warn(
          `[context-handoff] ${params.agentId} 追加停止回送提示卡异常:`,
          redactSecrets(errorText(err)),
        );
      });
    }
    return {
      allSent: false,
      sentCount: sentCountSoFar,
      failedCount: failedCountSoFar,
      blockedByNativeGuard: kind,
    };
  };

  const verifyNativeBeforeStep = async (nextIndex: number, sent: number, failed: number) => {
    if (!isNativeSwitch) return { ref: params.session, blocked: undefined };
    // 读状态可能跨越重连。前后都核实宿主，不能拿旧地址给新连接放行。
    const matchedBeforeRead = matchesOrigin(resolveLiveRef());
    const liveState = await params.deps.store.getAgentState(params.agentId);
    const ref = resolveLiveRef();
    const kind = !matchedBeforeRead || !matchesOrigin(ref)
      ? "missing_identity"
      : hasNativeOwnershipConflict(params.deps, params.agentId, params.pending.sourceTurnId, liveState, scheduler)
        ? "existing_handoff"
        : undefined;
    return { ref, blocked: kind ? await retainUnsent(ref, kind, nextIndex, sent, failed) : undefined };
  };

  const preRefresh = await verifyNativeBeforeStep(0, 0, 0);
  if (preRefresh.blocked) return preRefresh.blocked;
  const refreshed =
    typeof preRefresh.ref.refresh === "function"
      ? await preRefresh.ref.refresh().catch(() => null)
      : null;
  const postRefresh = await verifyNativeBeforeStep(0, 0, 0);
  if (postRefresh.blocked) return postRefresh.blocked;
  const activeSession = postRefresh.ref;
  const readCurrent = (ref: AgentRefLike) => {
    try {
      return ref.current?.() ?? null;
    } catch {
      return null;
    }
  };
  const liveSnap = refreshed?.agent ?? readCurrent(activeSession);
  if (
    liveSnap?.archivedAt ||
    activeSession.archivedAt ||
    liveSnap?.status === "closed" ||
    params.deps.ledgerStore?.isArchived(params.agentId)
  ) {
    if (isNativeSwitch) return retainUnsent(activeSession, "missing_identity", 0, 0, 0, "会话已归档或关闭。");
    logger.warn(
      `[context-handoff] ${params.agentId} 跳过回送 ${params.messages.length} 条被拦截消息：目标会话已归档或关闭 (reason=${params.reason})`,
    );
    return { allSent: false, sentCount: 0, failedCount: 0 };
  }
  const expectedProvider = normalizeProviderId(params.pending.sourceProvider);
  const liveProvider = liveSnap ? normalizeProviderId(liveSnap.provider) : undefined;
  const blockedByUnknownState = !liveSnap || (isNativeSwitch && liveSnap.id !== params.agentId);
  const blockedByProviderChange = Boolean(
    liveProvider && expectedProvider && liveProvider !== expectedProvider,
  );
  const providerChangedReason = "目标会话 Provider 已变更，未污染新会话。";
  if (blockedByUnknownState || blockedByProviderChange) {
    if (isNativeSwitch) {
      return retainUnsent(activeSession, "missing_identity", 0, 0, 0,
        blockedByProviderChange ? providerChangedReason : "无法核实会话状态。");
    }
    const skipReason = blockedByProviderChange
      ? `${params.reason}，目标会话 Provider 已变更 (${expectedProvider} -> ${liveProvider})，已跳过回送 ${params.messages.length} 条旧消息（未污染新会话），请按需手动重发。`
      : `${params.reason}，无法核实目标会话实时状态，已跳过回送 ${params.messages.length} 条被拦截消息，请按需手动重发。`;
    logger.warn(`[context-handoff] ${params.agentId} ${skipReason}`);
    await appendInPlaceNotice(
      params.deps,
      activeSession,
      params.agentId,
      buildPendingNoticeFromSilent(params.pending, nowMs),
      params.pending.mode,
      "failed",
      skipReason,
      undefined,
      params.noticeIdSuffix ??
        (blockedByProviderChange ? "replay-provider-changed" : "replay-state-unknown"),
    ).catch((err) => {
      logger.warn(
        `[context-handoff] ${params.agentId} 追加跳过回送提示卡异常:`,
        redactSecrets(errorText(err)),
      );
    });
    return { allSent: false, sentCount: 0, failedCount: 0 };
  }

  let sentCount = 0;
  let failedCount = 0;
  let firstError = "";
  for (let i = 0; i < params.messages.length; i += 1) {
    const item = params.messages[i]!;
    let sendRef = activeSession;
    if (i > 0) {
      const preSend = await verifyNativeBeforeStep(i, sentCount, failedCount);
      if (preSend.blocked) return preSend.blocked;
      sendRef = preSend.ref;
    }
    // 首条也要读当前句柄，不能用异步读盘前的 refresh 副本覆盖实时变更。
    if (isNativeSwitch || i > 0) {
      const midSnap = readCurrent(sendRef);
      const midProvider = normalizeProviderId(midSnap?.provider);
      const changed = Boolean(midProvider && expectedProvider && midProvider !== expectedProvider);
      if (
        sendRef.archivedAt ||
        midSnap?.archivedAt ||
        midSnap?.status === "closed" ||
        params.deps.ledgerStore?.isArchived(params.agentId) ||
        changed ||
        (isNativeSwitch && (!midProvider || !expectedProvider || midSnap?.id !== params.agentId))
      ) {
        if (isNativeSwitch) {
          return retainUnsent(sendRef, "missing_identity", i, sentCount, failedCount,
            changed ? providerChangedReason : "无法核实原会话仍可接收消息。");
        }
        logger.warn(
          `[context-handoff] ${params.agentId} 回送中途会话归档或 Provider 变化，终止剩余 ${params.messages.length - i} 条发送`,
        );
        return { allSent: false, sentCount, failedCount };
      }
    }
    // 此处到 send 之间不让出执行权，防止宿主在上次等待期间切换。
    if (isNativeSwitch && !matchesOrigin(sendRef)) {
      return retainUnsent(sendRef, "missing_identity", i, sentCount, failedCount);
    }
    try {
      await sendRef.send(item.userMessage, {
        activeTurnBehavior: "queue",
        messageId: `context-handoff-replay:${params.agentId}:${item.id}`,
      });
      sentCount += 1;
    } catch (err) {
      failedCount += 1;
      if (!firstError) firstError = redactSecrets(errorText(err));
    }
  }
  if (failedCount === 0) {
    logger.info(
      `[context-handoff] ${params.agentId} 已回送 ${sentCount} 条被拦截消息至原会话 (reason=${params.reason})`,
    );
    return { allSent: true, sentCount, failedCount: 0 };
  }
  logger.warn(
    `[context-handoff] ${params.agentId} 回送被拦截消息失败 (${failedCount}/${params.messages.length}, reason=${params.reason}): ${firstError}`,
  );
  await appendInPlaceNotice(
    params.deps,
    activeSession,
    params.agentId,
    buildPendingNoticeFromSilent(params.pending, nowMs),
    params.pending.mode,
    "failed",
    `${params.reason}，回送 ${failedCount} 条被拦截消息失败${firstError ? ` (${firstError})` : ""}，请手动重发原消息。`,
    undefined,
    params.noticeIdSuffix ?? "replay-failed",
  ).catch((err) => {
    logger.warn(
      `[context-handoff] ${params.agentId} 追加回送失败提示卡异常:`,
      redactSecrets(errorText(err)),
    );
  });
  return { allSent: false, sentCount, failedCount };
}

function sourceChanged(snap: AgentSnapshotLike, pending: PendingInPlaceCompactRecord): boolean {
  return Boolean(snap.archivedAt || snap.activeTurn || snap.status === "closed" || hasPendingPermissions(snap) ||
    snap.provider !== pending.sourceProvider || snap.model !== pending.sourceModel ||
    snap.currentModeId !== pending.sourceModeId ||
    (snap.thinkingOptionId ?? null) !== pending.sourceRequestedThinkingOptionId ||
    (snap.effectiveThinkingOptionId ?? snap.thinkingOptionId ?? null) !== pending.sourceThinkingOptionId);
}

/** 只接受同一时间线中基线后的完整增量。未知游标、外部切换和用户插话都禁止注入旧摘要。 */
async function inspectSource(
  deps: HandoffEngineDeps, paseo: PaseoServerLike, id: string, pending: PendingInPlaceCompactRecord,
  phase: "compact" | "resume" | "switch" = "compact",
): Promise<{ completed: boolean; tokens?: number | null; verifiedEventSeq: number; invalidationSeq: number } | null> {
  const session = paseo.agents.ref(id);
  const cursor = pending.baselineCursor;
  const scheduler = getScheduler(deps);
  if (scheduler.hasPendingRemove(id)) await scheduler.waitForPendingRemove(id);
  const initialInvalidationSeq = scheduler.getInvalidationSeq(id);
  // 若异步读取（快照/时间线/队列）期间有外部事件到达或在途 remove 核验，最多重检 1 轮最新状态；显式失效或仍变更则 fail-closed。
  for (let pass = 0; pass < 2; pass += 1) {
    if (scheduler.hasPendingRemove(id)) await scheduler.waitForPendingRemove(id);
    if (scheduler.getInvalidationSeq(id) !== initialInvalidationSeq) return null;
    if ((deps.now?.().getTime() ?? Date.now()) >= pending.deadlineAtMs) return null;
    const settings = await deps.getSettings();
    if (!cursor || !settings.enabled || scheduler.isDisposed() || deps.ledgerStore?.isArchived(id) ||
        scheduler.getInvalidationSeq(id) !== initialInvalidationSeq ||
        (pending.role === "main" ? settings.mainHandoffStrategy : settings.subHandoffStrategy) !== pending.strategy ||
        await deps.store.getPendingArchive(id)) return null;
    if (pending.parentId) {
      const parentResolved = await resolveAgentSnapshotWithFallback(
        deps,
        pending.parentId,
        (await paseo.agents.ref(pending.parentId).refresh())?.agent,
        deps.logger ?? console,
        "inspectSource:parent",
      );
      const parent = parentResolved.snapshot;
      if (!parent || parent.archivedAt || parent.status === "closed") return null;
    }
    const refreshedAgent = (await session.refresh())?.agent;
    if (scheduler.hasPendingRemove(id)) await scheduler.waitForPendingRemove(id);
    if (scheduler.getInvalidationSeq(id) !== initialInvalidationSeq) return null;
    // session.refresh() 本身可能同步触发宿主自发 agent_update（含兼容 remove）；
    // 在刷新与核验屏障落定后再锁定事件基线序号，确保后续 timeline.refetch / queue 等待期间的任何新事件都会触发重检。
    const postRefreshEventSeq = scheduler.getAgentEventSeq(id);
    if ((deps.now?.().getTime() ?? Date.now()) >= pending.deadlineAtMs) return null;
    if (scheduler.isDisposed() || deps.ledgerStore?.isArchived(id)) return null;
    const snapResolved = await resolveAgentSnapshotWithFallback(
      deps,
      id,
      refreshedAgent,
      deps.logger ?? console,
      "inspectSource",
    );
    const snap = snapResolved.snapshot;
    if (!snap || snap.id !== id || sourceChanged(snap, pending)) return null;
    if ("sourceSessionId" in pending && await switchSessionId(deps, snap) !== pending.sourceSessionId) return null;
    // 与 scanLatestRealTurnInTail 使用同一整回合投影，避免拿提取窗口的另一 epoch 比对。
    const page = await session.timeline.refetch({ direction: "tail", limit: 128, wholeTurns: true });
    const maxSeq = extractTailMaxSeq(page);
    if (page.staleCursor || page.reset || page.epoch !== cursor.epoch || maxSeq === null ||
        maxSeq < cursor.seq || (page.activeSegmentStartSeq ?? 0) > cursor.seq ||
        (page.hasOlder && !page.entries.some(e => e.seqStart <= cursor.seq))) return null;
    const rows = page.entries.filter(e => (e.seqEnd ?? e.seqStart) > cursor.seq && e.item.type !== "plugin");
    let completed = false;
    for (const entry of rows) {
      const { item, turnId, seqStart } = entry;
      if (phase !== "resume" || seqStart <= cursor.seq ||
          isProviderSwitchEntryAfter(entry, page.epoch, { baselineCursor: cursor })) return null;
      if (item.type === "user_message" && item.text.trim() !== COMPACT_COMMAND) return null;
      if ((turnId && !isCompactionTurn(rows, turnId)) ||
          (!turnId && item.type !== "compaction" && item.type !== "user_message" && item.type !== "notification")) return null;
      if (item.type === "compaction" && item.status === "completed" &&
          (!item.trigger || item.trigger === "manual")) completed = true;
    }
    // 暂停或等待中的用户消息尚未写入时间线。自动投递可能唤醒暂停的队列。
    if (session.queue) {
      const queue = await session.queue.list();
      if (queue.held !== false || queue.items.length !== 0) return null;
    } else if (phase === "switch" && await deps.switchQueueEmpty?.(id) !== true) return null;
    if (scheduler.hasPendingRemove(id)) await scheduler.waitForPendingRemove(id);
    if (scheduler.getInvalidationSeq(id) !== initialInvalidationSeq) return null;
    if ((deps.now?.().getTime() ?? Date.now()) >= pending.deadlineAtMs) return null;
    const live = session.current();
    const intent = getSwitchIntentMap(deps).get(id);
    if ((intent && intent.recordedAtMs >= Date.parse(pending.sentAt) - (deps.switchIntentTtlMs ?? DEFAULT_SWITCH_INTENT_TTL_MS)) ||
        scheduler.isDisposed() || deps.ledgerStore?.isArchived(id) || session.archivedAt || session.activeTurn ||
        hasPendingPermissions(session) || (live && sourceChanged(live, pending))) return null;
    if (scheduler.getAgentEventSeq(id) !== postRefreshEventSeq || scheduler.hasPendingRemove(id)) {
      if (pass === 0) continue;
      return null;
    }
    return {
      completed,
      tokens: snap.lastUsage?.contextWindowUsedTokens,
      verifiedEventSeq: postRefreshEventSeq,
      invalidationSeq: initialInvalidationSeq,
    };
  }
  return null;
}

function armCompactReview(
  deps: HandoffEngineDeps, paseo: PaseoServerLike, id: string, pending: PendingInPlaceCompactRecord,
): void {
  const now = deps.now?.().getTime() ?? Date.now();
  const due = Math.min(pending.deadlineAtMs, now + (deps.inPlaceCompactPollIntervalMs ?? 2_500));
  getScheduler(deps).scheduleInPlace(id, due, () => deps.store.withAgentLock(id, () => reviewCompact(deps, paseo, id)));
}

// 调用方持有 agent 锁。重载、带外更新、定时器和 turn.after 都只复核，绝不重发命令。
async function reviewCompact(
  deps: HandoffEngineDeps, paseo: PaseoServerLike, id: string, update?: PaseoAgentUpdateLike,
): Promise<void> {
  const { pendingInPlaceCompact: pending, pendingInitialPrompt } = await deps.store.getAgentState(id);
  if (!pending) return;
  const scheduler = getScheduler(deps);
  const reviewStartInvalidationSeq = scheduler.getInvalidationSeq(id);
  const signal = scheduler.trackInPlace(id);
  scheduler.pauseInPlaceTimer(id);
  const expired = () => (deps.now?.().getTime() ?? Date.now()) >= pending.deadlineAtMs;
  const session = paseo.agents.ref(id);
  if (signal.aborted) return;
  const conflict = pendingInitialPrompt || deps.hasActiveModelRouteSwitch?.(id) ||
    update?.kind === "remove" || (update?.agent && sourceChanged(update.agent, pending));
  let evidence: Awaited<ReturnType<typeof inspectSource>> | undefined;
  try {
    if (!conflict && !expired()) evidence = await inspectSource(deps, paseo, id, pending, "resume");
  } catch (error) {
    (deps.logger ?? console).warn(`[context-handoff] ${id} 压缩复核失败，等待下次确认`, redactSecrets(errorText(error)));
  }
  if (signal.aborted) return;
  const confirmed = (obs: typeof evidence) => obs?.completed && typeof obs.tokens === "number" &&
    obs.tokens >= 0 && obs.tokens < pending.preCompactTokens &&
    obs.tokens < Math.floor(pending.handoffThreshold * COMPACT_RESET_RATIO);
  const ready = confirmed(evidence);
  if (!expired() && !conflict && evidence !== null && !ready) {
    armCompactReview(deps, paseo, id, pending);
    return;
  }

  // 先持久化消费，宁可在崩溃窗口漏投也不因响应丢失、并发或重载重复发送。
  const claimed = await deps.store.clearPendingInPlaceCompact(id, pending.resumeMessageId, Boolean(ready));
  if (signal.aborted) return;
  if (!claimed) {
    scheduler.cancelInPlace(id);
    return;
  }
  // 等待写盘期间也可能插入新消息。消费后最后一次核对，结果未知时禁止补投。
  const latest = ready ? await inspectSource(deps, paseo, id, pending, "resume").catch(error => {
    (deps.logger ?? console).warn(`[context-handoff] ${id} 续接复核失败`, redactSecrets(errorText(error)));
    return null;
  }) : null;
  if (signal.aborted) return;
  scheduler.cancelInPlace(id);
  // 与 session.send 位于同一同步调用栈（零 await 间隔），保留已验证的事件序号、失效状态与待核验检查。
  const liveBeforeSend = session.current();
  if (
    !latest ||
    !confirmed(latest) ||
    expired() ||
    scheduler.isDisposed() ||
    deps.ledgerStore?.isArchived(id) ||
    deps.hasActiveModelRouteSwitch?.(id) ||
    scheduler.hasPendingRemove(id) ||
    scheduler.getAgentEventSeq(id) !== latest.verifiedEventSeq ||
    scheduler.getInvalidationSeq(id) !== latest.invalidationSeq ||
    scheduler.getInvalidationSeq(id) !== reviewStartInvalidationSeq ||
    session.archivedAt ||
    session.activeTurn ||
    hasPendingPermissions(session) ||
    (liveBeforeSend && sourceChanged(liveBeforeSend, pending))
  ) {
    await appendInPlaceNotice(deps, session, id, pending, "compact_resume", "unconfirmed",
      expired() ? "压缩超时，未投递摘要。" : "源会话发生变化或存在其他待办，已取消续接。");
    return;
  }
  let accepted = false;
  try {
    const result = await session.send(pending.resumePrompt, {
      activeTurnBehavior: "queue", messageId: pending.resumeMessageId,
    });
    // 0.21.2 的 ref.send 会丢弃底层回执。只有本次消息已进入真实回合才报告投递成功。
    if ((result as { deliveryStatus?: string } | null)?.deliveryStatus !== "queued") {
      const tail = await session.timeline.refetch({ direction: "tail", limit: 16, wholeTurns: true });
      accepted = tail.entries.some(({ item, turnId }) => item.type === "user_message" && Boolean(turnId) &&
        (("messageId" in item && item.messageId === pending.resumeMessageId) ||
         ("clientMessageId" in item && item.clientMessageId === pending.resumeMessageId)));
    }
  } catch (error) {
    (deps.logger ?? console).warn(`[context-handoff] ${id} 续接投递未确认`, redactSecrets(errorText(error)));
  }
  await appendInPlaceNotice(deps, session, id, pending, "compact_resume",
    accepted ? "completed" : "unconfirmed", accepted ? "压缩已完成，已投递续接摘要。" : "续接未确认，不重复投递。", latest?.tokens ?? undefined);
}

function sessionIdOf(snapshot: AgentSnapshotLike): string | null {
  const persisted = snapshot.persistence?.sessionId?.trim();
  const runtime = snapshot.runtimeInfo?.sessionId?.trim();
  if (persisted && runtime && persisted !== runtime) return null;
  return persisted || runtime || null;
}

// 旧插件 SDK 可能省略底层会话句柄。回环快照必须与当前 Agent 和运行配置一致。
async function switchSessionId(deps: HandoffEngineDeps, snap: AgentSnapshotLike): Promise<string | null> {
  if (snap.persistence?.sessionId || snap.runtimeInfo?.sessionId) return sessionIdOf(snap);
  const raw = await deps.fetchSwitchAgent?.(snap.id);
  if (!raw || raw.id !== snap.id || raw.provider !== snap.provider || raw.model !== snap.model ||
      raw.currentModeId !== snap.currentModeId || raw.archivedAt || raw.activeTurn || raw.status === "closed" || raw.status === "error" || raw.lastError ||
      hasPendingPermissions(raw) || (raw.effectiveThinkingOptionId ?? raw.thinkingOptionId ?? null) !==
        (snap.effectiveThinkingOptionId ?? snap.thinkingOptionId ?? null)) return null;
  return sessionIdOf(raw);
}

function switchIdentity(session: AgentRefLike, id: string): PendingInPlaceSwitchRecord["recovery"] {
  let address: AgentRefLike["address"];
  try {
    address = session.address;
  } catch {
    // 公开句柄在连接尚未建立时会抛出，不能因此假定本机身份。
    return;
  }
  if (address?.agentId === id && address.serverId?.trim()) {
    return { serverId: address.serverId, sourceAgentId: id, status: "pending" };
  }
}

function armSwitchReview(
  deps: HandoffEngineDeps, paseo: PaseoServerLike, id: string, pending: PendingInPlaceSwitchRecord,
): void {
  const now = deps.now?.().getTime() ?? Date.now();
  const due = Math.min(pending.deadlineAtMs, now + (deps.inPlaceCompactPollIntervalMs ?? 2_500));
  getScheduler(deps).scheduleInPlace(id, due, () => reviewPendingSwitch(deps, paseo, id));
}

// 终态可先于消息可见。未绑定的回执只按候选保留，不能作为首轮成功证据。
type SwitchReviewRecord = PendingInPlaceSwitchRecord & {
  earlyOutcomes?: NonNullable<PendingInPlaceSwitchRecord["firstOutcome"]>[];
  readCheckpoint?: string;
};

// 只有原子消费旧回执的调用方能在本次检查中复核首轮。该资格不落盘，不允许旧回调重放。
interface ResumeReview {
  turnId: string;
  sessionId: string;
  snap: AgentSnapshotLike;
  pending: PendingInPlaceSwitchRecord;
  readCheckpoint?: string;
}

// wholeTurns 不保证包含前置切换标记或更早的来源轮。复核查到基线，发送前辨认重放则查到对应旧轮。
async function switchHistory(
  session: AgentRefLike, page: TimelinePageLike, cursor: { epoch: string; seq: number }, replayTurnId?: string,
) {
  if (page.staleCursor || page.reset || page.epoch !== cursor.epoch) return;
  let head = page;
  let entries = page.entries;
  for (let pages = 1; head.hasOlder && !head.entries.some(e => e.seqStart <= cursor.seq &&
      (!replayTurnId || (e.turnId === replayTurnId && e.item.type !== "plugin"))); pages++) {
    const before = head.startCursor;
    if (pages >= MAX_PROVIDER_SWITCH_SCAN_PAGES || !before || before.epoch !== cursor.epoch ||
        !Number.isFinite(before.seq) || before.seq !== head.entries[0]?.seqStart) return;
    head = await session.timeline.refetch({ direction: "before", cursor: before, limit: 128 });
    if (head.reset || head.staleCursor || head.epoch !== cursor.epoch || !head.entries.length ||
        head.entries.some(e => e.seqStart >= before.seq || (e.seqEnd ?? e.seqStart) >= before.seq) ||
        head.activeSegmentStartSeq !== page.activeSegmentStartSeq) return;
    entries = [...head.entries, ...entries];
  }
  return entries;
}

async function inspectSwitch(
  deps: HandoffEngineDeps, session: AgentRefLike, id: string, pending: SwitchReviewRecord,
  event?: TurnAfterEvent,
): Promise<"completed" | "failed" | "superseded" | ResumeReview | undefined> {
  const cursor = pending.baselineCursor;
  if (!cursor) return;
  // 发送校验的 refresh 也会触发兼容 remove。无终态可核实时避免反向刷新打断 canSend，仍由外层续挂复核。
  if (!event && !pending.firstOutcome && !pending.earlyOutcomes?.length && deps.hasActiveModelRouteSwitch?.(id)) return;
  const snapResolved = await resolveAgentSnapshotWithFallback(
    deps,
    id,
    (await session.refresh())?.agent,
    deps.logger ?? console,
    "inspectSwitch",
  );
  const snap = snapResolved.snapshot;
  if (!snap || snap.id !== id || snap.archivedAt || session.archivedAt || snap.status === "closed") return;
  const tail = () => session.timeline.refetch({ direction: "tail", limit: 128, wholeTurns: true });
  const page = await tail();
  if (page.staleCursor || page.reset || !page.epoch?.trim()) return;
  const sameEpoch = page.epoch === cursor.epoch;
  const entries = sameEpoch ? await switchHistory(session, page, cursor) : page.entries;
  if (!entries) return;
  const rows = entries.filter(e => (!sameEpoch || e.seqStart > cursor.seq) && e.item.type !== "plugin");
  const users = rows.filter(e => e.item.type === "user_message");
  const observation = pending.recovery;
  if (observation && users.filter(e => e.item.type === "user_message" &&
      (e.item.clientMessageId || e.item.messageId) === pending.resumeMessageId).length > 1 && sameEpoch) {
    observation.status = "conflict";
    return;
  }
  const message = users[0];
  const item = message?.item;
  if (item?.type !== "user_message") return;
  const matches = (item.clientMessageId || item.messageId) === pending.resumeMessageId;
  const turnId = message.turnId;
  // 上一请求未知时只对账。不同用户回合已经完成且队列已空，释放旧占位，绝不接着重投。
  if (!sameEpoch || !matches || users.length !== 1) {
    const latest = users.at(-1);
    const user = latest?.item;
    if (!event?.turnId || event.turnId === pending.sourceTurnId || latest?.turnId !== event.turnId ||
        user?.type !== "user_message" || user.clientMessageId === pending.resumeMessageId ||
        user.messageId === pending.resumeMessageId || !user.text.trim() || user.text.trim() === pending.resumePrompt.trim() ||
        !isLatestCompletedTurnInTail(rows, event.turnId) || isCompactionTurn(rows, event.turnId) ||
        (snap.status && snap.status !== "idle") || snap.activeTurn || session.activeTurn || hasPendingPermissions(snap, session)) return;
    // 换代后序号不可比。仅凭晚于交接、两次同代尾页一致的独立用户终态释放，绝不确认旧摘要成功。
    if (!sameEpoch) {
      const sentAt = parseIsoTimestampMs(pending.sentAt);
      const receivedAt = parseIsoTimestampMs(latest.timestamp);
      if (sentAt === null || receivedAt === null || receivedAt <= sentAt || ("sourceAgentId" in user && user.sourceAgentId) ||
          (page.activeSegmentStartSeq ?? 0) > latest.seqStart ||
          users.filter(e => e.turnId === event.turnId).length !== 1) return;
      const check = await tail();
      if (check.staleCursor || check.reset || check.epoch !== page.epoch ||
          !isLatestCompletedTurnInTail(check.entries, event.turnId) || extractTailMaxSeq(check) !== extractTailMaxSeq(page)) return;
    }
    const queue = await session.queue?.list();
    const empty = queue ? queue.held === false && queue.items.length === 0 : await deps.switchQueueEmpty?.(id);
    if (empty === true && !session.activeTurn && !session.archivedAt) return "superseded";
    return;
  }
  // 其他回合不能抢走已就绪的对账结果，交给匹配回调或 update/timer/恢复路径。
  if (!turnId || turnId === pending.sourceTurnId || (event &&
      (event.turnId !== turnId || event.agent.provider !== pending.targetProvider))) return;
  const markers = rows.filter(e => (e.item as { type: string }).type === "provider_switch");
  const marker = markers[0]?.item as { fromProvider?: string; toProvider?: string; fromSessionId?: string;
    toSessionId?: string; toModel?: string } | undefined;
  if (markers.length > 1 || (marker && (markers[0].seqStart >= message.seqStart ||
      (marker.fromProvider && marker.fromProvider !== pending.sourceProvider) ||
      (marker.toProvider && marker.toProvider !== pending.targetProvider) ||
      (marker.fromSessionId && marker.fromSessionId !== pending.sourceSessionId) ||
      (marker.toModel && marker.toModel !== pending.targetModel)))) return;
  if ((page.activeSegmentStartSeq ?? 0) > message.seqStart ||
      (page.activeSegmentStartSeq && page.activeSegmentStartSeq > cursor.seq &&
        page.activeSegmentStartSeq !== markers[0]?.seqStart) || snap.provider !== pending.targetProvider) return;
  if (observation) {
    if ((observation.receivedTurnId && observation.receivedTurnId !== turnId) ||
        (pending.firstOutcome && pending.firstOutcome.turnId !== turnId)) {
      observation.status = "conflict";
      return;
    }
    observation.receivedTurnId = turnId;
    const active = (snap.activeTurn ?? session.activeTurn) as { turnId?: string } | null;
    observation.status = active?.turnId === turnId ? "running" : "received";
  }
  // 先证明新消息、代次、来源与目标身份，再绑定一次终态。冲突回执不改变已绑定结果。
  const firstOutcome = pending.firstOutcome ?? pending.earlyOutcomes?.find(o => o.turnId === turnId);
  if (firstOutcome?.turnId !== turnId || (event && event.outcome.kind !== firstOutcome.kind)) return;
  if (!pending.firstOutcome) {
    const { earlyOutcomes, ...bound } = pending;
    const saved = await deps.store.updateAgentState(id, prev =>
      prev.pendingInPlaceSwitch?.resumeMessageId === pending.resumeMessageId && !prev.pendingInPlaceSwitch.firstOutcome
        ? { ...prev, pendingInPlaceSwitch: { ...bound, firstOutcome } } : prev);
    if (saved.pendingInPlaceSwitch?.resumeMessageId !== pending.resumeMessageId ||
        saved.pendingInPlaceSwitch.firstOutcome?.turnId !== turnId) return;
  }
  const turn = rows.filter(e => e.turnId === turnId && e.seqStart > message.seqStart);
  const reply = findLastNonEmptyAssistantText(turn, turnId);
  if (firstOutcome.kind !== "completed" || snap.status === "error" || snap.lastError ||
      rows.some(e => e.item.type === "error" || (e.item.type === "notification" && e.item.level === "error")) ||
      (reply && (classifyCompletionError(reply) !== "none" || /^(?:⚠️?\s*)?(?:codex\s+)?(?:system error|error:|unexpected status [45]\d\d|stream disconnected|reconnecting\.\.\.)/i.test(reply.trim())))) {
    return "failed";
  }
  // queued、idle、助手中间输出或 provider_switch 都不能单独证明首轮正常结束。
  if (!reply || (snap.status && snap.status !== "idle") || snap.activeTurn || session.activeTurn || hasPendingPermissions(snap, session) ||
      snap.model !== pending.targetModel || snap.currentModeId !== pending.targetModeId ||
      (pending.targetThinkingOptionId && (snap.effectiveThinkingOptionId ?? snap.thinkingOptionId) !== pending.targetThinkingOptionId)) return;
  const sessionId = await switchSessionId(deps, snap);
  if (!sessionId || sessionId === pending.sourceSessionId || (marker?.toSessionId && marker.toSessionId !== sessionId)) return;
  // 句柄切换不意味着用量已刷新。旧读数、仅确认接手和非当前轮都只结清上一棒。
  const used = snap.lastUsage?.contextWindowUsedTokens;
  if (!used || !Number.isFinite(used) || used <= 0 || used === pending.preCompactTokens ||
      !isLatestCompletedTurnInTail(rows, turnId) || isCompactionTurn(rows, turnId) ||
      !turn.some(e => e.item.type === "tool_call" && e.item.status === "completed")) return "completed";
  // 仅拦相邻两棒重复读取相同对象且断点、待办均不变的空转，不以跳数或 token 差值截断进展。
  const tools = turn.map(e => e.item).filter(item => item.type === "tool_call");
  let readCheckpoint: string | undefined;
  if (tools.every(tool => tool.name === "read" && tool.status === "completed")) {
    const todo = turn.findLast(e => e.item.type === "todo")?.item;
    readCheckpoint = createHash("sha256").update(JSON.stringify([reply.trim(), todo, tools.map(t => t.detail)])).digest("hex");
    if (readCheckpoint === pending.readCheckpoint) return "completed";
  }
  return { turnId, sessionId, snap, pending, readCheckpoint };
}

/** 调用方持有 agent 锁。先保存首轮终态以容忍 SDK 时间线、底层句柄滞后和进程重启。 */
async function reviewSwitch(
  deps: HandoffEngineDeps, paseo: PaseoServerLike, id: string, pending: SwitchReviewRecord, event?: TurnAfterEvent,
): Promise<ResumeReview | undefined> {
  if (pending.phase === "prepared") return;
  const scheduler = getScheduler(deps);
  const reviewStartInvalidationSeq = scheduler.getInvalidationSeq(id);
  const signal = scheduler.trackInPlace(id);
  if (signal.aborted) return;
  scheduler.pauseInPlaceTimer(id);
  const session = paseo.agents.ref(id);
  // 保留原始绑定，禁止把别的宿主的回调带回本机对账。
  const pendingBeforeReview = pending.recovery;
  const observation = pending.recovery && { ...pending.recovery };
  if (observation) {
    pending = { ...pending, recovery: observation };
    if (observation.sourceAgentId !== id || observation.serverId !== switchIdentity(session, id)?.serverId) {
      // 不向另一宿主写入原交接文件路径。回到原宿主后再发一次本地告警。
      if (observation.status !== "conflict") {
        observation.status = "conflict";
        await deps.store.updateAgentState(id, prev => prev.pendingInPlaceSwitch?.resumeMessageId === pending.resumeMessageId
          ? { ...prev, pendingInPlaceSwitch: { ...prev.pendingInPlaceSwitch, recovery: observation } } : prev);
      }
      if (!signal.aborted) scheduler.waitForSwitchUpdate(id);
      return;
    }
  }
  // 终态先于时间线且互相矛盾时，禁止任取其一绑定。已绑定终态沿用既有防重规则。
  if (observation && event?.turnId && event.agent.provider === pending.targetProvider &&
      pending.earlyOutcomes?.some(o => o.turnId === event.turnId && o.kind !== event.outcome.kind)) {
    observation.status = "conflict";
  }
  if (observation?.status !== "conflict" && event?.turnId && event.turnId !== pending.sourceTurnId && event.agent.provider === pending.targetProvider &&
      !pending.firstOutcome && !pending.earlyOutcomes?.some(o => o.turnId === event.turnId)) {
    const earlyOutcomes = [...(pending.earlyOutcomes ?? []), { turnId: event.turnId, kind: event.outcome.kind }].slice(-8);
    const current = { ...pending, earlyOutcomes };
    const updated = (await deps.store.updateAgentState(id, prev => prev.pendingInPlaceSwitch?.resumeMessageId === current.resumeMessageId
      ? { ...prev, pendingInPlaceSwitch: current } : prev)).pendingInPlaceSwitch;
    if (updated?.resumeMessageId !== current.resumeMessageId || signal.aborted) return;
    pending = { ...updated, recovery: observation };
  }
  const expired = pending.phase === "unconfirmed" || (deps.now?.().getTime() ?? Date.now()) >= pending.deadlineAtMs;
  let result: Awaited<ReturnType<typeof inspectSwitch>>;
  let queueUnavailable = false;
  try {
    let queued = false;
    // 关闭旧句柄的 RPC 可能比本地观察期限更慢。只更新诊断，不向正在发送的路由反向刷新。
    if (expired && observation?.status === "pending") observation.status = "unknown";
    if (observation && observation.status !== "conflict" && !deps.hasActiveModelRouteSwitch?.(id)) {
      observation.status = observation.receivedTurnId ? "received" : observation.rpcRejected ? "rpc_rejected" :
        expired ? "unknown" : "pending";
      // 队列故障不抹掉时间线实收与终态，只禁止沿此次对账继续派发。
      let queue;
      try {
        queue = await session.queue?.list();
      } catch {
        queueUnavailable = true;
      }
      const items = queue?.items as { id: string; held?: boolean; state?: string; providerSwitch?: { provider: string } }[] | undefined;
      const own = items?.filter(item => item.id === pending.resumeMessageId) ?? [];
      if (own.length) {
        queued = true;
        const item = own[0];
        if (own.length !== 1 || observation.receivedTurnId ||
            (item.providerSwitch && item.providerSwitch.provider !== pending.targetProvider)) observation.status = "conflict";
        else if (item.state === "dispatching") observation.status = "dispatching";
        else if (queue?.held || item.held) observation.status = "paused";
      }
    }
    if (!queued && observation?.status !== "conflict") result = await inspectSwitch(deps, session, id, pending, event);
  } catch (error) {
    (deps.logger ?? console).warn(`[context-handoff] ${id} 切换复核失败`, redactSecrets(errorText(error)));
  }
  if (signal.aborted) return;
  if (!result) {
    const blocked = expired || observation?.status === "paused" || observation?.status === "conflict" ||
      observation?.status === "rpc_rejected";
    const correction = observation?.status === "running" && !observation.corrected && pending.phase === "unconfirmed";
    const alert = blocked && pending.phase !== "unconfirmed";
    if (observation?.status === "running" && blocked) observation.corrected = true;
    if (alert || JSON.stringify(observation) !== JSON.stringify(pendingBeforeReview)) {
      const updated = await deps.store.updateAgentState(id, prev => {
        const current = prev.pendingInPlaceSwitch;
        return current?.resumeMessageId === pending.resumeMessageId
          ? { ...prev, pendingInPlaceSwitch: { ...current, recovery: observation, phase: blocked ? "unconfirmed" : current.phase } }
          : prev;
      });
      if (signal.aborted || updated.pendingInPlaceSwitch?.resumeMessageId !== pending.resumeMessageId) return;
    }
    if (!blocked) {
      armSwitchReview(deps, paseo, id, pending);
      return;
    }
    try {
      if (alert || correction) {
        const reason = observation?.status === "paused" ? "宿主暂停了原消息，无法判定暂停来源，普通输入可能放行。" :
          observation?.status === "rpc_rejected" ? "切换接口返回拒绝，无法确认原消息是否仍可启动。" :
          observation?.status === "conflict" ? "宿主或消息身份冲突。" :
          observation?.status === "dispatching" ? "原消息仍在派发。" :
          observation?.receivedTurnId ? "原消息已实收，终态仍待核实。" : "原消息结果未知。";
        await appendInPlaceNotice(deps, session, id, pending, "native_switch", "unconfirmed",
          observation?.status === "running" ? "原消息已实收并运行，等待首轮终态，无需另投。" :
            reason + "请人工核对原消息队列及回合，勿重复投递或解暂停。", undefined, correction ? "running" : undefined);
      }
    } finally {
      if (!signal.aborted) scheduler.waitForSwitchUpdate(id);
    }
    return;
  }
  const status = typeof result === "string" ? result : "completed";
  const provider = status === "superseded" ? undefined : pending.targetProvider;
  const claimed = await deps.store.finishInPlaceSwitch(id, pending.resumeMessageId, provider, status);
  if (!claimed || signal.aborted) return;
  scheduler.cancelInPlace(id);
  if (status === "superseded" && event?.turnId) {
    // 独立用户轮仅做去重，不冒充旧交接的首轮回执。
    await deps.store.updateAgentState(id, prev => ({ ...prev, lastInPlaceResumeTurnId: event.turnId! }));
  }
  if (getSwitchIntentMap(deps).get(id)?.targetProvider === pending.targetProvider) getSwitchIntentMap(deps).delete(id);
  await appendInPlaceNotice(deps, session, id, pending, "native_switch",
    status === "superseded" ? "unconfirmed" : status, status === "completed"
      ? "已在原会话开启新上下文，交接首轮已完成。"
      : status === "failed" ? "交接首轮失败或已取消，已保留摘要。" : "检测到其他用户消息，停止本次交接。");
  if (!queueUnavailable && pending.recovery && typeof result !== "string" && scheduler.getInvalidationSeq(id) === reviewStartInvalidationSeq) return result;
}

// 调用方持有 agent 锁。等待更新会中止旧定时器的 signal，但不能丢弃同代 RPC 的迟到诊断。
async function reconcileRejectedSwitch(
  deps: HandoffEngineDeps, paseo: PaseoServerLike, id: string, sent: PendingInPlaceSwitchRecord,
  scheduler: ArchiveScheduler,
): Promise<boolean> {
  if (scheduler.isDisposed() || scheduler !== getScheduler(deps) || !sent.recovery) return false;
  let rejected: PendingInPlaceSwitchRecord | undefined;
  await deps.store.updateAgentState(id, prev => {
    const live = prev.pendingInPlaceSwitch;
    if (scheduler.isDisposed() || !live?.recovery || live.resumeMessageId !== sent.resumeMessageId ||
        live.sourceTurnId !== sent.sourceTurnId || live.sourceSessionId !== sent.sourceSessionId ||
        live.sentAt !== sent.sentAt || live.recovery.sourceAgentId !== id ||
        live.recovery.serverId !== sent.recovery?.serverId || live.recovery.rpcRejected ||
        switchIdentity(paseo.agents.ref(id), id)?.serverId !== live.recovery.serverId) return prev;
    rejected = { ...live, recovery: { ...live.recovery, rpcRejected: true } };
    return { ...prev, pendingInPlaceSwitch: rejected };
  });
  if (!rejected || scheduler.isDisposed()) return false;
  await reviewSwitch(deps, paseo, id, rejected);
  return !scheduler.isDisposed();
}

/** 句柄或时间线迟于 turn.after 时，定时器、更新和恢复共用一次对账，释放锁后才检查新水位。 */
async function reviewPendingSwitch(
  deps: HandoffEngineDeps, paseo: PaseoServerLike, id: string, wake?: "restore" | PaseoAgentUpdateLike,
): Promise<void> {
  const review = await deps.store.withAgentLock(id, async () => {
    const pending = (await deps.store.getAgentState(id)).pendingInPlaceSwitch;
    if (!pending) {
      if (wake && wake !== "restore") await reviewCompact(deps, paseo, id, wake);
      return;
    }
    if (wake === "restore" && pending.phase === "prepared") {
      if (await deps.store.finishInPlaceSwitch(id, pending.resumeMessageId)) {
        await appendInPlaceNotice(deps, paseo.agents.ref(id), id, pending, "native_switch", "failed",
          "切换前插件重载，保留摘要，不重复投递。");
      }
      return;
    }
    return reviewSwitch(deps, paseo, id, pending);
  });
  if (!review) return;
  const { snap, turnId, pending } = review;
  await runAgentTurnAfter(deps, {
    agent: { id, provider: snap.provider, title: snap.title, cwd: snap.cwd, workspaceId: snap.workspaceId ?? null,
      parentAgentId: snap.parentAgentId ?? pending.parentId, labels: snap.labels, background: Boolean(snap.background),
      metadata: snap.metadata ?? {} },
    turnId, outcome: { kind: "completed" },
  }, paseo, "normal", review);
}

type NativeFallback = NonNullable<AgentHandoffRecord["nativeFallback"]>;

// 父级通知没有订阅语义。发送结果丢失或重载中断只在源会话提示，不再向父级注入。
async function recordParentNotice(deps: HandoffEngineDeps, session: AgentRefLike, id: string,
  attempt: NativeFallback, parentNotice: "notified" | "unknown") {
  if (switchIdentity(session, id)?.serverId !== attempt.serverId) return;
  let claimed = false;
  const saved = await deps.store.updateAgentState(id, prev => {
    const current = prev.nativeFallback;
    if (current?.messageId !== attempt.messageId || current.parentNotice !== "pending") return prev;
    claimed = true;
    return { ...prev, nativeFallback: { ...current, parentNotice } };
  });
  if (claimed && parentNotice === "unknown") await appendInPlaceNotice(deps, session, id, attempt.notice,
    "native_switch", "unconfirmed", `后继 ${saved.nativeFallback?.successorId} 已投递，父级通知未确认，请人工跟踪，勿重派。`);
}

// 创建或发送可能已经生效。崩溃恢复和当场失败共用一次告警，绝不切换幂等键或重新发信。
async function freezeFallback(deps: HandoffEngineDeps, session: AgentRefLike, id: string, attempt: NativeFallback) {
  if (switchIdentity(session, id)?.serverId !== attempt.serverId) return;
  let claimed = false;
  const saved = await deps.store.updateAgentState(id, prev => {
    const current = prev.nativeFallback;
    if (!current || current.messageId !== attempt.messageId || current.serverId !== attempt.serverId ||
        current.phase === "sent" || current.phase === "blocked") return prev;
    claimed = true;
    return { ...prev, nativeFallback: { ...current, phase: "blocked" } };
  });
  if (claimed) {
    const target = saved.nativeFallback?.successorId;
    await appendInPlaceNotice(deps, session, id, attempt.notice, "native_switch", "unconfirmed",
      "接力创建或投递未确认，已停止自动操作。请人工核实" + (target ? "后继 " + target : "是否已有后继") + "，勿重派。");
  }
}

/** 与普通路由共用权限白名单和队列守卫。只有确认 RPC 尚未发出才允许 auto 新建。 */
async function startNativeSwitch(
  deps: HandoffEngineDeps, paseo: PaseoServerLike, id: string, pending: PendingInPlaceCompactRecord,
  config: AgentCreateConfig, provider: string, model: string | null,
  createSuccessor: (guard?: () => Promise<boolean>, attempt?: NativeFallback) => Promise<void>,
): Promise<void> {
  const session = paseo.agents.ref(id);
  const scheduler = getScheduler(deps);
  const identity = switchIdentity(session, id);
  const execute = deps.executeInPlaceSwitch;
  const modeId = resolveSafeTargetMode(pending.sourceProvider, pending.sourceModeId, provider);
  const signature = buildInPlaceConfigSignature({
    sourceProvider: pending.sourceProvider,
    sourceModeId: pending.sourceModeId,
    targetProvider: provider,
    targetModel: model,
    targetModeId: config.modeId ?? null,
    strategy: pending.strategy,
    targetThinkingOptionId: config.thinkingOptionId ?? null,
  });
  const notice = (status: "failed" | "unconfirmed", reason: string) =>
    appendInPlaceNotice(deps, session, id, pending, "native_switch", status, reason);
  // 身份或已有接力检查必须早于任何替换原交接路径、回合或熔断标记的写入。
  const existing = await deps.store.getAgentState(id);
  const invalidAddress = execute && "address" in session && !identity;
  if (invalidAddress || existing.handoffTargetAgentId || existing.nativeFallback) {
    if (existing.lastSwitchRefusalTurnId !== pending.sourceTurnId) {
      await deps.store.updateAgentState(id, prev => ({ ...prev, lastSwitchRefusalTurnId: pending.sourceTurnId }));
      await notice("unconfirmed", invalidAddress ? "无法确认宿主身份，已停止切换，请人工核实。" :
        "检测到已有接力记录，请人工核实原后继，勿重复派发。");
    }
    return;
  }
  const recordCircuitBreaker = async (reason: string) => {
    const recordedAt = (deps.now ? deps.now() : new Date()).toISOString();
    await deps.store.updateAgentState(id, prev => ({
      ...prev,
      handoffFilePath: pending.handoffFilePath,
      lastInPlaceHandoffTurnId: pending.sourceTurnId,
      inPlaceCircuitBreaker: {
        signature,
        reason,
        sourceTurnId: pending.sourceTurnId,
        recordedAt,
      },
    }));
  };
  // 确定性安全模式预检前移到 trackInPlace 与 updateAgentState(handoffDone: false) 之前，避免无效污染状态并写入按配置签名熔断标记。
  if (!modeId || (config.modeId && config.modeId !== modeId)) {
    const reason = "源或目标权限模式不满足安全映射";
    await recordCircuitBreaker(reason);
    await notice("failed", reason + "，已保留摘要。");
    return;
  }
  const signal = scheduler.trackInPlace(id);
  const switchCycleEpoch = scheduler.getCycleEpoch(id);
  const switchStartInvalidationSeq = scheduler.getInvalidationSeq(id);
  const isSwitchCycleAlive = () =>
    !signal.aborted &&
    !scheduler.isDisposed() &&
    !deps.ledgerStore?.isArchived(id) &&
    scheduler.getInvalidationSeq(id) === switchStartInvalidationSeq &&
    (switchCycleEpoch === null || scheduler.isCurrentCycle(id, switchCycleEpoch));
  const available = async () => {
    if (scheduler.hasPendingRemove(id)) await scheduler.waitForPendingRemove(id);
    if (!isSwitchCycleAlive()) return false;
    const state = await deps.store.getAgentState(id);
    return isSwitchCycleAlive() && (!identity || switchIdentity(paseo.agents.ref(id), id)?.serverId === identity.serverId) &&
      !state.pendingSilentInPlace && !state.pendingSilentNewSession && !state.pendingInitialPrompt && !state.pendingInPlaceCompact &&
      state.lastInPlaceHandoffTurnId === pending.sourceTurnId &&
      Boolean(await inspectSource(deps, paseo, id, pending, "switch")) &&
      isSwitchCycleAlive() && !scheduler.hasPendingRemove(id);
  };
  const failBeforeDispatch = async (reason: string, allowFallback = false, deterministic = false) => {
    if (signal.aborted) return;
    const safeFallback = async () => {
      if (scheduler.hasPendingRemove(id)) await scheduler.waitForPendingRemove(id);
      return (
        isSwitchCycleAlive() &&
        !deps.hasActiveModelRouteSwitch?.(id) &&
        (deps.now?.().getTime() ?? Date.now()) < pending.deadlineAtMs &&
        await available() &&
        isSwitchCycleAlive() &&
        !scheduler.hasPendingRemove(id)
      );
    };
    if (allowFallback && pending.strategy === "auto" && await safeFallback()) {
      // 没有原生执行器的嵌入方沿用原有新建策略，不存在可恢复的切换请求。
      if (!execute) return createSuccessor(safeFallback);
      const live = (await resolveAgentSnapshotWithFallback(deps, id, session.current(),
        deps.logger ?? console, "fallback.origin")).snapshot;
      if (!identity || !live || live.id !== id || sourceChanged(live, pending) || live.labels?.["context-handoff.native-fallback"] ||
          (pending.role === "subagent" && (!pending.parentId || live.parentAgentId !== pending.parentId)) ||
          !sessionIdOf(live) || !pending.baselineCursor) {
        await notice("unconfirmed", "无法确认原宿主、父链或交接归属，请人工核实，勿重派。");
        return;
      }
      const { sourceTurnId, role, strategy, resolvedProviderModel, handoffFilePath, preCompactTokens } = pending;
      const attempt: NativeFallback = { serverId: identity.serverId, sourceTurnId, messageId: pending.resumeMessageId,
        phase: "creating", notice: { role, strategy, resolvedProviderModel, handoffFilePath, preCompactTokens, sourceTurnId } };
      try {
        await createSuccessor(safeFallback, attempt);
      } catch (error) {
        (deps.logger ?? console).warn(`[context-handoff] ${id} 降级未确认`, redactSecrets(errorText(error)));
      } finally {
        if (!scheduler.isDisposed()) await freezeFallback(deps, session, id, attempt);
      }
    } else {
      // 确定性不可恢复失败且不会回退新建会话时落盘熔断标记，阻断后续回合反复强停与红卡刷屏。
      if (deterministic && !(allowFallback && pending.strategy === "auto")) {
        await recordCircuitBreaker(reason);
      }
      await notice("failed", reason + "，已保留摘要。");
    }
  };
  let scheduled = false;
  try {
    const initial = await deps.store.updateAgentState(id, prev => prev.handoffTargetAgentId || prev.nativeFallback ? prev : ({
      ...prev, handoffFilePath: pending.handoffFilePath, lastInPlaceHandoffTurnId: pending.sourceTurnId,
    }));
    if (signal.aborted || initial.handoffTargetAgentId || initial.nativeFallback) return;
    if (!execute || !model || provider === pending.sourceProvider || !paseo.providers?.listAvailable) {
      return await failBeforeDispatch("缺少切换能力、目标模型或可用 Provider 清单", true, true);
    }
    const availability = await paseo.providers.listAvailable();
    if (availability.error || !availability.providers) {
      return await failBeforeDispatch("无法核实目标 Provider");
    }
    if (!availability.providers.some(p => p.provider === provider && p.available)) {
      // 目标 Provider 临时未就绪/未安装属运行态可用性变化，待其恢复后允许下一轮重试，不写配置级熔断。
      return await failBeforeDispatch(`目标 Provider ${provider} 未安装或不可用`, true, false);
    }
    const modes = await paseo.providers.listModes?.(provider);
    if (modes?.error) return await failBeforeDispatch("无法核实权限模式");
    if (modes && !modes.modes?.some(m => m.id === modeId)) {
      return await failBeforeDispatch("目标 Provider 不支持该权限模式", true, true);
    }
    const catalog = await paseo.providers.listModels?.(provider);
    if (catalog?.error) return await failBeforeDispatch("无法核实目标模型");
    const selected = catalog?.models?.find(m => m.id === model);
    if (catalog && (!selected || selected.isSelectable === false || (config.thinkingOptionId &&
        selected.thinkingOptions && !selected.thinkingOptions.some(t => t.id === config.thinkingOptionId)))) {
      return await failBeforeDispatch("目标 Provider 不支持该模型或思考强度", true, true);
    }
    const snapResolved = await resolveAgentSnapshotWithFallback(
      deps,
      id,
      (await session.refresh())?.agent,
      deps.logger ?? console,
      "startNativeSwitch",
    );
    const snap = snapResolved.snapshot;
    if (!snap || snap.id !== id || sourceChanged(snap, pending)) return await failBeforeDispatch("源会话已变化");
    const sourceSessionId = await switchSessionId(deps, snap);
    if (!sourceSessionId) return await failBeforeDispatch("无法核实源会话的 session ID");
    const record: PendingInPlaceSwitchRecord = {
      ...pending, recovery: identity, sourceSessionId, targetProvider: provider, targetModeId: modeId, targetModel: model,
      targetThinkingOptionId: config.thinkingOptionId, phase: "prepared",
    };
    pending = record;
    if (signal.aborted || deps.hasActiveModelRouteSwitch?.(id)) return;
    await deps.store.updateAgentState(id, prev => ({ ...prev, pendingInPlaceSwitch: record }));
    if (signal.aborted) return;
    // 先退出阻塞钩子。RPC 可能反向触发 open.before、turn.after，期间不能持有 agent 锁。
    scheduler.scheduleSwitch(id, async () => {
      let dispatched = false;
      let lastVerifiedEventSeq: number | null = null;
      const canDispatch = async (): Promise<boolean> => {
        if (scheduler.hasPendingRemove(id)) await scheduler.waitForPendingRemove(id);
        if (!isSwitchCycleAlive()) return false;
        const state = await deps.store.getAgentState(id);
        if (!isSwitchCycleAlive() || state.pendingInPlaceSwitch?.resumeMessageId !== record.resumeMessageId) {
          return false;
        }
        if ((deps.now?.().getTime() ?? Date.now()) >= record.deadlineAtMs) return false;
        if (!(await available())) return false;
        if (scheduler.hasPendingRemove(id)) await scheduler.waitForPendingRemove(id);
        if (
          !isSwitchCycleAlive() ||
          (deps.now?.().getTime() ?? Date.now()) >= record.deadlineAtMs ||
          scheduler.hasPendingRemove(id)
        ) {
          return false;
        }
        lastVerifiedEventSeq = scheduler.getAgentEventSeq(id);
        return true;
      };
      const canSendSync = (): boolean => {
        if (
          lastVerifiedEventSeq === null ||
          !isSwitchCycleAlive() ||
          deps.hasPendingModelRoute?.(id) ||
          (deps.now?.().getTime() ?? Date.now()) >= record.deadlineAtMs ||
          scheduler.hasPendingRemove(id) ||
          scheduler.getAgentEventSeq(id) !== lastVerifiedEventSeq
        ) {
          return false;
        }
        const live = session.current();
        if (
          session.archivedAt ||
          session.activeTurn ||
          hasPendingPermissions(session) ||
          (live && sourceChanged(live, record))
        ) {
          return false;
        }
        return true;
      };
      const canSend = async (): Promise<boolean> => {
        if (scheduler.hasPendingRemove(id)) await scheduler.waitForPendingRemove(id);
        if (
          !isSwitchCycleAlive() ||
          deps.hasPendingModelRoute?.(id) ||
          (deps.now?.().getTime() ?? Date.now()) >= record.deadlineAtMs ||
          scheduler.hasPendingRemove(id)
        ) {
          return false;
        }
        const live = session.current();
        if (
          session.archivedAt ||
          session.activeTurn ||
          hasPendingPermissions(session) ||
          (live && sourceChanged(live, record))
        ) {
          return false;
        }
        if (lastVerifiedEventSeq !== null && scheduler.getAgentEventSeq(id) === lastVerifiedEventSeq) {
          return true;
        }
        // 最后一次队列等待期间有新事件抵达（如 compat remove / upsert），必须重新全量核验，仍变更或未决则 fail-closed。
        return canDispatch();
      };
      try {
        if (deps.hasActiveModelRouteSwitch?.(id) || !(await canDispatch())) return;
        const state = await deps.store.updateAgentState(id, prev => prev.pendingInPlaceSwitch?.resumeMessageId === record.resumeMessageId
          ? { ...prev, pendingInPlaceSwitch: { ...record, phase: "dispatched" } } : prev);
        if (!state.pendingInPlaceSwitch || !isSwitchCycleAlive()) return;
        armSwitchReview(deps, paseo, id, record);
        dispatched = true;
        const result = await execute(id, {
          provider, model, modeId, thinkingOptionId: record.targetThinkingOptionId,
          messageId: record.resumeMessageId, activeTurnBehavior: "queue", text: record.resumePrompt,
        }, { serverId: identity?.serverId, fromProvider: record.sourceProvider, sourceTurnId: record.sourceTurnId, canDispatch, canSend, canSendSync });
        if (!result.ok && result.code === "switch_rpc_rejected") {
          if (scheduler.getInvalidationSeq(id) === switchStartInvalidationSeq) {
            await deps.store.withAgentLock(id, () => reconcileRejectedSwitch(deps, paseo, id, record, scheduler));
          }
          return;
        }
        if (signal.aborted) return;
        if (!result.ok && result.kind === "confirmed_failure") {
          await deps.store.withAgentLock(id, async () => {
            if (signal.aborted || !await deps.store.finishInPlaceSwitch(id, record.resumeMessageId)) return;
            try {
              await failBeforeDispatch(result.code === "source_changed" ? "源会话已变化" : "切换前连接失败", result.code === "connect_or_config_failed");
            } finally {
              scheduler.cancelInPlace(id);
            }
          });
        }
      } catch (error) {
        (deps.logger ?? console).warn(`[context-handoff] ${id} 切换未确认`, redactSecrets(errorText(error)));
      } finally {
        if (!dispatched && !signal.aborted) {
          const claimed = await deps.store.finishInPlaceSwitch(id, record.resumeMessageId);
          scheduler.cancelInPlace(id);
          if (claimed) await notice("unconfirmed", "源会话已变化或切换冲突，已取消交接。");
        }
      }
    });
    scheduled = true;
  } catch (error) {
    (deps.logger ?? console).warn(`[context-handoff] ${id} 切换预检异常`, redactSecrets(errorText(error)));
    if (!signal.aborted) await notice("unconfirmed", "原地交接预检或新建未确认，保留摘要。");
  } finally {
    if (!scheduled) scheduler.cancelInPlace(id);
  }
}

/** 返回 false 仅表示 auto 已确认原地能力不可用，可以沿用原建会话路径。 */
async function startInPlace(
  deps: HandoffEngineDeps, paseo: PaseoServerLike, id: string, pending: PendingInPlaceCompactRecord,
  config: AgentCreateConfig, createSuccessor: (guard?: () => Promise<boolean>, attempt?: NativeFallback) => Promise<void>,
): Promise<boolean> {
  const session = paseo.agents.ref(id);
  const scheduler = getScheduler(deps);
  const { provider, model } = parseProviderModel(config.provider);
  const peer = handoffPeer(pending.sourceProvider);
  const sameProvider = provider === pending.sourceProvider;
  if (peer || !sameProvider) {
    const target = peer && sameProvider && model === pending.sourceModel ? peer : provider;
    await startNativeSwitch(deps, paseo, id, {
      ...pending, resolvedProviderModel: model ? target + "/" + model : target,
    }, config, target, model, createSuccessor);
    return true;
  }
  const mode = "compact_resume";
  const notice = (status: InPlaceHandoffNoticeData["status"], reason: string) =>
    appendInPlaceNotice(deps, session, id, pending, mode, status, reason);
  const sameConfig = model === pending.sourceModel && (config.modeId ?? null) === pending.sourceModeId &&
    (config.thinkingOptionId ?? null) === pending.sourceThinkingOptionId;
  let supported = sameConfig;
  let capabilityUnknown = false;
  if (sameConfig) {
    try {
      // 宿主查询失败也可能正常返回空命令表及 error，不能据此判定能力缺失。
      const { commands, error } = await session.commands();
      capabilityUnknown = Boolean(error);
      supported = !capabilityUnknown && commands.some(c => c.name === "compact" && c.kind === "command");
    } catch {
      supported = false;
      capabilityUnknown = true;
    }
  }
  if (!supported && pending.strategy === "auto" && !capabilityUnknown) {
    if (!deps.hasActiveModelRouteSwitch?.(id) && await inspectSource(deps, paseo, id, pending)) return false;
    await notice("unconfirmed", "源会话已变化，已取消新建。");
    return true;
  }
  const signal = scheduler.trackInPlace(id);
  if (signal.aborted) return true;
  const available = async () => {
    const state = await deps.store.getAgentState(id);
    return !state.pendingInitialPrompt && !state.pendingInPlaceSwitch &&
      state.lastInPlaceHandoffTurnId === pending.sourceTurnId &&
      Boolean(await inspectSource(deps, paseo, id, pending)) && !signal.aborted;
  };
  try {
    // 同轮占位先于所有副作用。定时器和进程重载都不能再发起第二次切换。
    await deps.store.updateAgentState(id, prev => ({
      ...prev, handoffDone: true, handoffTargetAgentId: undefined, handoffFilePath: pending.handoffFilePath,
      lastInPlaceHandoffTurnId: pending.sourceTurnId,
      ...(supported ? {
        pendingInPlaceCompact: pending, lastCompactedTurnId: pending.sourceTurnId, lastCompactedAt: pending.sentAt,
      } : {}),
    }));
    if (signal.aborted) return true;
    if (!supported) {
      if (capabilityUnknown) await notice("unconfirmed", "暂无法确认 /compact 能力，已停止自动交接。");
      else await notice("failed", "当前配置不支持原会话交接。");
      scheduler.cancelInPlace(id);
      return true;
    }

    if (deps.hasActiveModelRouteSwitch?.(id) || !(await available())) {
      if (!signal.aborted) {
        await deps.store.clearPendingInPlaceCompact(id, pending.resumeMessageId);
        await notice("unconfirmed", "源会话已变化，已取消压缩。");
        scheduler.cancelInPlace(id);
      }
      return true;
    }
    try {
      await session.send(COMPACT_COMMAND, { activeTurnBehavior: "queue", messageId: pending.compactMessageId });
    } catch (error) {
      // 可能已被服务端接受。继续等待双确认，绝不重发或回退新建。
      (deps.logger ?? console).warn(`[context-handoff] ${id} 压缩请求未确认`, redactSecrets(errorText(error)));
    }
    if (!signal.aborted) armCompactReview(deps, paseo, id, pending);
    return true;
  } catch (error) {
    scheduler.cancelInPlace(id);
    if (supported) await deps.store.clearPendingInPlaceCompact(id, pending.resumeMessageId);
    throw error;
  }
}

/**
 * 尝试发送 /compact 作为上下文压缩兜底（仅当会话未归档、支持 compact 命令且本轮尚未压缩过）。
 */
async function maybeTriggerCompactFallback(
  paseo: PaseoServerLike,
  session: AgentRefLike,
  agentId: string,
  turnId: string,
  usedTokens: number,
  compactThreshold: number,
  deps: HandoffEngineDeps,
  now: Date,
  logger: Pick<Console, "info" | "warn" | "error">,
): Promise<boolean> {
  if (usedTokens < compactThreshold) return false;
  const scheduler = getScheduler(deps);
  const { epoch } = scheduler.turnCycle(agentId);
  const valid = () => scheduler.isCurrentCycle(agentId, epoch) && !deps.hasActiveModelRouteSwitch?.(agentId);

  const latestState = await deps.store.getAgentState(agentId);
  if (!valid() || latestState.lastCompactedTurnId === turnId) return false;

  const { commands } = await session.commands();
  if (!valid()) return false;
  const supportsCompact = commands.some(({ name, kind }) => name === "compact" && kind === "command");
  if (!supportsCompact) {
    logger.info(`[context-handoff] Agent ${agentId} 不支持 /compact 命令，跳过压缩兜底`);
    return false;
  }

  // 发送前再次核对 session 尚未归档且无新的 activeTurn（兼容 projectless 空快照兜底）
  const freshSnap = (
    await resolveAgentSnapshotWithFallback(
      deps,
      agentId,
      (await session.refresh())?.agent ?? null,
      logger,
      "maybeTriggerCompactFallback",
    )
  ).snapshot;
  if (!valid() || !freshSnap || freshSnap.status === "closed" || freshSnap.archivedAt ||
      freshSnap.activeTurn || session.archivedAt || session.activeTurn || deps.ledgerStore?.isArchived(agentId)) {
    return false;
  }

  await session.send(COMPACT_COMMAND, {
    activeTurnBehavior: "steer",
    messageId: `context-handoff-compact:${turnId}`,
  });
  if (!valid()) return false;

  await deps.store.updateAgentState(agentId, (prev) => ({
    ...prev,
    lastCompactedTurnId: turnId,
    lastCompactedAt: now.toISOString(),
  }));

  logger.info(`[context-handoff] 已向 ${agentId} 发送 /compact 兜底 (${usedTokens} >= ${compactThreshold})`);
  return true;
}

/**
 * 到期执行单条待归档任务：
 * 在归档前再次核对旧会话未归档且无 activeTurn；若已手动归档则静默清理待办，若正在运行回合则延后重试。
 * 业务背景：避免打断旧会话正在进行的回合或对已手动归档会话重复归档；影响范围：延迟归档到期回调与重启恢复。
 */
export async function executePendingArchive(
  deps: HandoffEngineDeps,
  oldAgentId: string,
  paseo: PaseoServerLike,
): Promise<"archived" | "cleaned" | "deferred" | "skipped"> {
  const logger = deps.logger ?? console;
  const scheduler = getScheduler(deps);

  return deps.store.withArchiveLock(oldAgentId, async () => {
    const record = await deps.store.getPendingArchive(oldAgentId);
    if (!record || record.dueAt === null) {
      scheduler.cancel(oldAgentId);
      return "skipped";
    }

    const nowMs = (deps.now ? deps.now() : new Date()).getTime();
    if (record.dueAt > nowMs) {
      scheduler.schedule(oldAgentId, record.dueAt, () => executePendingArchive(deps, oldAgentId, paseo));
      return "deferred";
    }

    const oldSession = paseo.agents.ref(oldAgentId);
    // 严格区分「refresh 查询抛错（临时故障，保留待办重试）」与「成功返回 null（会话确认已删除，清理待办）」；影响范围：延迟归档可靠性。
    let refreshed: { agent: AgentSnapshotLike } | null;
    try {
      refreshed = await oldSession.refresh();
    } catch (err) {
      logger.warn(`[context-handoff] 查询旧会话 ${oldAgentId} 状态失败，保留待办并延后重试:`, errorText(err));
      scheduler.schedule(oldAgentId, nowMs + ACTIVE_TURN_RETRY_MS, () =>
        executePendingArchive(deps, oldAgentId, paseo),
      );
      return "deferred";
    }

    // refresh 成功返回 null 时不再回退旧缓存 snapshot，避免误判已删除会话仍存在；影响范围：过期状态隔离。
    const snapshot = refreshed?.agent ?? null;
    if (!snapshot || snapshot.archivedAt || oldSession.archivedAt) {
      await deps.store.removePendingArchive(oldAgentId);
      scheduler.cancel(oldAgentId);
      // 确认旧会话已归档或删除时同步取消其未决重投定时复核，防止定时器泄露；影响范围：P1-3。
      scheduler.cancelPromptRecovery(oldAgentId);
      return "cleaned";
    }

    // 隐患 A 执行期兜底（初检）：三态核验实时 snapshot.provider、lastProvider、时间线 provider_switch 与内存切换意图；影响范围：executePendingArchive。
    const archiveRefTime = record.createdAt;
    const latestAgentStateForArchive = await deps.store.getAgentState(oldAgentId);
    const firstSwitchCheck = await detectNativeSwitchForPending({
      deps,
      agentId: oldAgentId,
      refreshSucceeded: true,
      currentProvider: snapshot.provider,
      sourceProvider: record.sourceProvider,
      lastProvider: latestAgentStateForArchive.lastProvider,
      refTimestamp: archiveRefTime,
      baselineCursor: record.baselineCursor,
      timeline: oldSession.timeline,
      logger,
    });
    if (firstSwitchCheck.status === "switched") {
      getSwitchIntentMap(deps).delete(oldAgentId);
      scheduler.cancel(oldAgentId);
      // 确认已切换时同步取消未决重投定时复核；影响范围：P1-3 防泄露清理。
      scheduler.cancelPromptRecovery(oldAgentId);
      try {
        await deps.store.clearProviderSwitchArtifacts(oldAgentId, normalizeProviderId(snapshot.provider));
      } catch (err) {
        logger.warn(`[context-handoff] 清理已原生切换会话 ${oldAgentId} 历史待办失败，保留待办并中止归档:`, errorText(err));
        return "deferred";
      }
      logger.info(
        `[context-handoff] 检测到旧会话 ${oldAgentId} 已发生原生 provider 切换 (${firstSwitchCheck.reason})，取消延迟归档并清理待办`,
      );
      return "cleaned";
    }
    if (firstSwitchCheck.status === "indeterminate") {
      scheduler.schedule(oldAgentId, nowMs + SHORT_INDETERMINATE_ARCHIVE_RETRY_MS, () =>
        executePendingArchive(deps, oldAgentId, paseo),
      );
      logger.warn(
        `[context-handoff] 归档初检暂无法确认旧会话 ${oldAgentId} 是否已原生切换 (${firstSwitchCheck.reason})，保留待办并延后 ${SHORT_INDETERMINATE_ARCHIVE_RETRY_MS}ms 重试`,
      );
      return "deferred";
    }

    if (snapshot.activeTurn || oldSession.activeTurn) {
      scheduler.schedule(oldAgentId, nowMs + ACTIVE_TURN_RETRY_MS, () =>
        executePendingArchive(deps, oldAgentId, paseo),
      );
      return "deferred";
    }

    // 宿主无原子条件归档原语，归档前紧邻重新 refresh 并校验 activeTurn/archivedAt，缩小两次 RPC 间状态变化导致的误归档窗口（仍存在残余竞态窗口）；影响范围：归档前二次核对。
    const preArchiveNowMs = (deps.now ? deps.now() : new Date()).getTime();
    let rechecked: { agent: AgentSnapshotLike } | null;
    try {
      rechecked = await oldSession.refresh();
    } catch (err) {
      logger.warn(`[context-handoff] 归档前二次校验旧会话 ${oldAgentId} 失败，保留待办并延后重试:`, errorText(err));
      scheduler.schedule(oldAgentId, preArchiveNowMs + ACTIVE_TURN_RETRY_MS, () =>
        executePendingArchive(deps, oldAgentId, paseo),
      );
      return "deferred";
    }

    const confirmSnap = rechecked?.agent ?? null;
    if (!confirmSnap || confirmSnap.archivedAt || oldSession.archivedAt) {
      await deps.store.removePendingArchive(oldAgentId);
      scheduler.cancel(oldAgentId);
      // 确认旧会话已归档或删除时同步取消其未决重投定时复核；影响范围：P1-3。
      scheduler.cancelPromptRecovery(oldAgentId);
      return "cleaned";
    }

    // 隐患 A 执行期兜底（归档前紧邻二次核验）：防止两次 refresh RPC 窗口内发生原生切换或登记内存切换意图；影响范围：executePendingArchive。
    const secondSwitchCheck = await detectNativeSwitchForPending({
      deps,
      agentId: oldAgentId,
      refreshSucceeded: true,
      currentProvider: confirmSnap.provider,
      sourceProvider: record.sourceProvider,
      lastProvider: latestAgentStateForArchive.lastProvider,
      refTimestamp: archiveRefTime,
      baselineCursor: record.baselineCursor,
      timeline: oldSession.timeline,
      logger,
    });
    if (secondSwitchCheck.status === "switched") {
      getSwitchIntentMap(deps).delete(oldAgentId);
      scheduler.cancel(oldAgentId);
      // 确认已切换时同步取消未决重投定时复核；影响范围：P1-3 防泄露清理。
      scheduler.cancelPromptRecovery(oldAgentId);
      try {
        await deps.store.clearProviderSwitchArtifacts(oldAgentId, normalizeProviderId(confirmSnap.provider));
      } catch (err) {
        logger.warn(`[context-handoff] 二次校验清理已切换会话 ${oldAgentId} 历史待办失败，保留待办并中止归档:`, errorText(err));
        return "deferred";
      }
      logger.info(
        `[context-handoff] 归档前二次校验发现会话 ${oldAgentId} 已原生切换 (${secondSwitchCheck.reason})，终止归档并清理待办`,
      );
      return "cleaned";
    }
    if (secondSwitchCheck.status === "indeterminate") {
      scheduler.schedule(oldAgentId, preArchiveNowMs + SHORT_INDETERMINATE_ARCHIVE_RETRY_MS, () =>
        executePendingArchive(deps, oldAgentId, paseo),
      );
      logger.warn(
        `[context-handoff] 归档前二次校验暂无法确认会话 ${oldAgentId} 是否已原生切换 (${secondSwitchCheck.reason})，保留待办并延后 ${SHORT_INDETERMINATE_ARCHIVE_RETRY_MS}ms 重试`,
      );
      return "deferred";
    }

    if (confirmSnap.activeTurn || oldSession.activeTurn) {
      scheduler.schedule(oldAgentId, preArchiveNowMs + ACTIVE_TURN_RETRY_MS, () =>
        executePendingArchive(deps, oldAgentId, paseo),
      );
      return "deferred";
    }

    try {
      await oldSession.archive();
      getSwitchIntentMap(deps).delete(oldAgentId);
      await deps.store.removePendingArchive(oldAgentId);
      scheduler.cancel(oldAgentId);
      logger.info(
        `[context-handoff] 延迟归档已执行：旧会话 ${oldAgentId} (successor=${record.successorId}) 已归档`,
      );
      return "archived";
    } catch (err) {
      logger.warn(`[context-handoff] 延迟归档旧会话 ${oldAgentId} 失败，将延后重试:`, errorText(err));
      scheduler.schedule(oldAgentId, preArchiveNowMs + ACTIVE_TURN_RETRY_MS, () =>
        executePendingArchive(deps, oldAgentId, paseo),
      );
      return "deferred";
    }
  });
}

/**
 * 为被暂跳过（indeterminate）或投递临时失败的 pendingInitialPrompt 调度一次定时复核：
 * 1) 若存在未过期内存切换意图，按意图剩余时间 + 500ms 缓冲调度（不消耗错误重试额度）；
 * 2) 否则按指数短退避延迟执行有界重试（最多 MAX_PROMPT_RECOVERY_RETRIES 次），避免闲置会话卡死或无限泄露。
 * 业务背景：P1-3 冷启动恢复未决重投定时复核；影响范围：recoverPendingInitialPrompt 与 ensurePromptRecoveryScheduled。
 */
function schedulePromptRecoveryRecheck(
  deps: HandoffEngineDeps,
  oldAgentId: string,
  paseo: PaseoServerLike,
  attempt: number,
  options?: { forceErrorBackoff?: boolean },
): void {
  const scheduler = getScheduler(deps);
  const nowMs = (deps.now ? deps.now() : new Date()).getTime();
  const activeIntent = getSwitchIntentMap(deps).get(oldAgentId);
  const ttlMs = deps.switchIntentTtlMs ?? DEFAULT_SWITCH_INTENT_TTL_MS;

  // 若存在未过期内存切换意图且非投递阶段临时异常，则精准对齐意图宽限期到期后再复核；影响范围：P1-3。
  if (!options?.forceErrorBackoff && activeIntent && nowMs - activeIntent.recordedAtMs <= ttlMs) {
    const remainingMs = Math.max(0, ttlMs - (nowMs - activeIntent.recordedAtMs));
    const dueAtMs = nowMs + remainingMs + PROMPT_RECOVERY_INTENT_BUFFER_MS;
    scheduler.schedulePromptRecovery(oldAgentId, dueAtMs, () =>
      recoverPendingInitialPrompt(deps, oldAgentId, paseo, attempt),
    );
    return;
  }

  // 临时读取/网络错误走有界指数退避重试，超过上限后停止重调度以防止无限泄露；影响范围：P1-3。
  if (attempt < MAX_PROMPT_RECOVERY_RETRIES) {
    const backoffMs = PROMPT_RECOVERY_RETRY_BASE_MS * 2 ** attempt;
    scheduler.schedulePromptRecovery(oldAgentId, nowMs + backoffMs, () =>
      recoverPendingInitialPrompt(deps, oldAgentId, paseo, attempt + 1),
    );
  }
}

/**
 * 在 withAgentLock 保护下复核单条 pendingInitialPrompt 并在确认未切换时执行恢复重投；
 * 若仍处于未决态或临时异常则按策略调度后续定时复核（不再依赖重新调用 ensureRestored()）。
 */
async function recoverPendingInitialPrompt(
  deps: HandoffEngineDeps,
  oldAgentId: string,
  paseo: PaseoServerLike,
  attempt = 0,
): Promise<void> {
  const logger = deps.logger ?? console;
  const scheduler = getScheduler(deps);

  await deps.store.withAgentLock(oldAgentId, async () => {
    // 锁内重读最新状态，若已被回合核验或切换清理则立即取消复核定时器并退出；影响范围：并发幂等性。
    const latestAgentState = await deps.store.getAgentState(oldAgentId);
    const pending = latestAgentState.pendingInitialPrompt;
    if (!pending) {
      scheduler.cancelPromptRecovery(oldAgentId);
      return;
    }

    const oldSession = paseo.agents.ref(oldAgentId);
    // 启动恢复重投前严格通过 refresh() 获取实时 snapshot，禁止回退缓存 oldSession.current() 以防 refresh 失败时误重投；影响范围：P1-4b。
    let currentSnap: AgentSnapshotLike | null = null;
    let refreshSucceeded = false;
    try {
      const refreshed = await oldSession.refresh();
      currentSnap = refreshed?.agent ?? null;
      refreshSucceeded = true;
    } catch {
      refreshSucceeded = false;
    }
    if (refreshSucceeded && !currentSnap) {
      const fallback = await resolveAgentSnapshotWithFallback(
        deps,
        oldAgentId,
        null,
        logger,
        "recoverPendingInitialPrompt",
      );
      if (fallback.snapshot) {
        currentSnap = fallback.snapshot;
      } else if (fallback.status === "fallback_error") {
        refreshSucceeded = false;
      }
    }
    const switchCheck = await detectNativeSwitchForPending({
      deps,
      agentId: oldAgentId,
      refreshSucceeded,
      currentProvider: currentSnap?.provider,
      sourceProvider: pending.sourceProvider,
      lastProvider: latestAgentState.lastProvider,
      refTimestamp: pending.createdAt,
      baselineCursor: pending.baselineCursor,
      timeline: oldSession.timeline,
      logger,
    });
    if (switchCheck.status === "switched") {
      const nextProvider = normalizeProviderId(currentSnap?.provider);
      getSwitchIntentMap(deps).delete(oldAgentId);
      // 确认已切换时取消未决重投定时器并原子清理全部待办；影响范围：P1-3 防泄露。
      scheduler.cancelPromptRecovery(oldAgentId);
      let clearedOk = true;
      await deps.store.withArchiveLock(oldAgentId, async () => {
        scheduler.cancel(oldAgentId);
        try {
          await deps.store.clearProviderSwitchArtifacts(oldAgentId, nextProvider);
        } catch (err) {
          clearedOk = false;
          logger.warn(`[context-handoff] 启动恢复清理已切换会话 ${oldAgentId} 历史待办失败，保留待办并跳过重投:`, errorText(err));
        }
      });
      if (clearedOk) {
        logger.info(
          `[context-handoff] 启动恢复检测到 ${oldAgentId} 已原生切换 (${switchCheck.reason})，已清理 pendingInitialPrompt 并跳过旧 successor (${pending.successorId}) 重投`,
        );
      }
      return;
    }
    if (switchCheck.status === "indeterminate") {
      // 暂未决时调度按 agentId 去重的定时复核（意图未过期对齐 TTL+缓冲，临时错误走有界短退避）；影响范围：P1-3。
      schedulePromptRecoveryRecheck(deps, oldAgentId, paseo, attempt);
      logger.warn(
        `[context-handoff] 启动恢复暂无法确认 ${oldAgentId} 是否已原生切换 (${switchCheck.reason})，保留 pendingInitialPrompt 并跳过本次重投`,
      );
      return;
    }

    try {
      await completeInitialPromptDelivery({
        deps,
        oldAgentId,
        oldSession,
        pending,
        paseo,
        logger,
      });
      // 重投成功后立即取消任何残留重投复核定时器；影响范围：P1-3 防泄露。
      scheduler.cancelPromptRecovery(oldAgentId);
    } catch (err) {
      // 恢复重投仍失败时保留 pendingInitialPrompt 并按短退避调度有界复核；影响范围：P1-3 启动恢复容错。
      schedulePromptRecoveryRecheck(deps, oldAgentId, paseo, attempt, { forceErrorBackoff: true });
      logger.warn(
        `[context-handoff] 启动恢复重投接力首条 Prompt 失败 (${oldAgentId} -> ${pending.successorId}):`,
        errorText(err),
      );
    }
  });
}

/**
 * 若 ensureRestored 已完成（或与 open.before 并发）且当前会话存在 pendingInitialPrompt 但尚未装载复核定时器，补装去重定时复核。
 * 业务背景：避免一次性的 ensureRestored() 缓存导致热态/并发下的切换失败后闲置会话停止重投；影响范围：index.server.ts。
 */
export async function ensurePromptRecoveryScheduled(
  deps: HandoffEngineDeps,
  agentId: string,
  paseo: PaseoServerLike,
): Promise<void> {
  const scheduler = getScheduler(deps);
  if (scheduler.hasPromptRecovery(agentId)) return;
  const agentState = await deps.store.getAgentState(agentId);
  if (!agentState.pendingInitialPrompt) return;
  schedulePromptRecoveryRecheck(deps, agentId, paseo, 0);
}

/**
 * 插件启动/重载时从 state.json 恢复待归档任务：
 * 1) dueAt 为 null（successor 尚未完成首轮）保持挂起等待，不装定时器；
 * 2) dueAt <= now（已到期或过期）立即核对并执行；
 * 3) dueAt > now 重新装载分段定时器。
 */
export async function restorePendingArchives(
  deps: HandoffEngineDeps,
  paseo: PaseoServerLike,
): Promise<void> {
  const scheduler = getScheduler(deps);

  // 恢复压缩只复核双确认条件，已消费的摘要与原生切换都不重放。
  const persistedState = await deps.store.readState();
  // 启动/重载恢复时将持久化的静默新建上下文附件同步回内存附件缓存，保障重启后 `+ -> Fork 上下文快照` 兜底检索可用（零额外读盘）。
  for (const state of Object.values(persistedState.agents)) {
    if (state.pendingSilentNewSession) {
      recordForkAttachmentCache(deps, {
        targetAgentId: state.pendingSilentNewSession.successorId,
        sourceAgentId: state.pendingSilentNewSession.sourceAgentId,
        cwd: "",
        item: state.pendingSilentNewSession.attachmentItem,
      });
    }
  }
  for (const [id, state] of Object.entries(persistedState.agents)) {
    if (state.nativeFallback?.parentNotice === "pending") {
      const attempt = state.nativeFallback;
      await deps.store.withAgentLock(id, () => recordParentNotice(deps, paseo.agents.ref(id), id, attempt, "unknown"));
    }
    if (state.nativeFallback && !["sent", "blocked"].includes(state.nativeFallback.phase)) {
      await deps.store.withAgentLock(id, () => freezeFallback(deps, paseo.agents.ref(id), id, state.nativeFallback!));
    }
    if (!state.pendingInPlaceSwitch || scheduler.hasInPlace(id)) continue;
    await reviewPendingSwitch(deps, paseo, id, "restore");
  }
  for (const { agentId } of await deps.store.listPendingInPlaceCompacts()) {
    await deps.store.withAgentLock(agentId, () => reviewCompact(deps, paseo, agentId));
  }

  const pendingInitialPrompts = await deps.store.listPendingInitialPrompts();
  for (const { agentId: oldAgentId } of pendingInitialPrompts) {
    await recoverPendingInitialPrompt(deps, oldAgentId, paseo, 0);
  }

  const records = await deps.store.listPendingArchives();
  const nowMs = (deps.now ? deps.now() : new Date()).getTime();

  for (const record of records) {
    if (record.dueAt === null) continue;
    if (record.dueAt <= nowMs) {
      await executePendingArchive(deps, record.oldAgentId, paseo);
    } else {
      scheduler.schedule(record.oldAgentId, record.dueAt, () =>
        executePendingArchive(deps, record.oldAgentId, paseo),
      );
    }
  }

  const coldConfig = resolveColdHandoffConfig(deps.env, deps.thresholdEnvFile);

  // 启动恢复收尾：在 agent 锁内原子核验冷缓存阈值/开关、归档/切 provider、尾回合推进与闲置秒数变更，再同步 marker 并在锁外单次 best-effort 回送。
  const skipMarkerAgents = new Set<string>();
  const pendingReplays: Array<{
    agentId: string;
    session: AgentRefLike;
    pending: PendingSilentInPlaceRecord;
    messages: RetainedInterceptedMessage[];
    reason: string;
    expectedServerId?: string;
  }> = [];
  try {
    const persistedSilent = await deps.store.listPendingSilentInPlace();
    let clearedStaleSilent = false;
    for (const { agentId: silentAgentId, pending: initialPending } of persistedSilent) {
      if (scheduler.hasInPlace(silentAgentId)) continue;
      await deps.store.withAgentLock(silentAgentId, async () => {
        const silentPending = (await deps.store.getAgentState(silentAgentId)).pendingSilentInPlace;
        if (!silentPending || silentPending.sourceTurnId !== initialPending.sourceTurnId) return;

        const isCold = isColdPendingSilentInPlace(silentPending);
        const coldDisabled = isCold && !coldConfig.enabled;
        const coldThresholdRaised =
          isCold && coldConfig.enabled && silentPending.usedTokens < coldConfig.thresholdTokens;

        const ref = paseo.agents?.ref?.(silentAgentId);
        if (!ref) {
          skipMarkerAgents.add(silentAgentId);
          return;
        }
        // refresh、扫描尾页或消费回执都可能跨越重连，不能用清理后的地址作为原宿主。
        const restoreServerId = silentPending.mode === "native_switch"
          ? switchIdentity(ref, silentAgentId)?.serverId
          : undefined;
        let refreshFailed = false;
        const refreshed =
          typeof ref.refresh === "function"
            ? await ref.refresh().catch((err) => {
                refreshFailed = true;
                (deps.logger ?? console).warn(
                  `[context-handoff] 启动恢复读取会话状态失败 (${silentAgentId})，保留现场:`,
                  errorText(err),
                );
                return null;
              })
            : null;
        const snap =
          refreshed?.agent ?? (typeof ref.current === "function" ? ref.current() : null);
        // 状态未知（含 refresh 抛错且 current 为空）时严禁误判为 isGone 删除 pending 或回执，仅跳过补写 marker。
        if (!snap) {
          if (refreshFailed) {
            skipMarkerAgents.add(silentAgentId);
          }
          return;
        }
        const isGone = Boolean(
          snap.archivedAt ||
            ref.archivedAt ||
            snap.status === "closed" ||
            deps.ledgerStore?.isArchived(silentAgentId),
        );
        const liveProvider = normalizeProviderId(snap.provider);
        const providerSwitched = Boolean(
          liveProvider && liveProvider !== normalizeProviderId(silentPending.sourceProvider),
        );

        if (coldDisabled || coldThresholdRaised) {
          const reasonKey = coldDisabled ? "cold_disabled" : "cold_threshold_raised";
          const reasonText = coldDisabled ? "冷缓存原地交接已关闭" : "冷缓存阈值已抬高不再适用";
          const consumedReceipt = await deps.store.consumeSilentInterceptReceipt({
            agentId: silentAgentId,
            pending: silentPending,
            nowMs,
          });
          const cleared = await deps.store.clearPendingSilentInPlace(
            silentAgentId,
            silentPending.sourceTurnId,
          );
          if (cleared) {
            clearedStaleSilent = true;
            (deps.logger ?? console).info(
              `[context-handoff] 启动恢复清理过期冷缓存 pendingSilentInPlace (${silentAgentId}, reason=${reasonKey}${isGone ? "_gone" : providerSwitched ? "_provider_changed" : ""})`,
            );
          }
          if (!isGone && !providerSwitched) {
            const replayMessages = mergeRetainedInterceptedMessages(
              silentPending.retainedInterceptedMessages,
              consumedReceipt
                ? {
                    id: `${consumedReceipt.sourceTurnId}:${consumedReceipt.interceptedAtMs}`,
                    userMessage: consumedReceipt.userMessage,
                    interceptedAtMs: consumedReceipt.interceptedAtMs,
                  }
                : undefined,
            );
            if (replayMessages.length > 0) {
              pendingReplays.push({
                agentId: silentAgentId,
                session: ref,
                pending: silentPending,
                messages: replayMessages,
                reason: reasonText,
                expectedServerId: restoreServerId,
              });
            }
          }
          return;
        }

        if (isGone || providerSwitched) {
          const cleared = await deps.store.clearPendingSilentInPlace(
            silentAgentId,
            silentPending.sourceTurnId,
          );
          await deps.store.clearSilentInterceptReceipt?.(silentAgentId);
          if (cleared) {
            clearedStaleSilent = true;
            (deps.logger ?? console).info(
              `[context-handoff] 启动恢复清理过期 pendingSilentInPlace (${silentAgentId}, reason=${providerSwitched ? "provider_changed" : "archived"})`,
            );
          }
          return;
        }

        if (isCold) {
          // 仅做只读校验避免在 ensureRestored 紧接 turn.after 前误删健康冷切的有效回执；过期/错回合残文件不阻断 tail_turn_moved。
          const hasValidReceipt = await deps.store.hasSilentInterceptReceipt(
            silentAgentId,
            silentPending,
            nowMs,
          );
          if (!hasValidReceipt && typeof ref.timeline?.refetch === "function") {
            let tailScan: Awaited<ReturnType<typeof scanLatestRealTurnInTail>>;
            try {
              tailScan = await scanLatestRealTurnInTail(ref.timeline);
            } catch (err) {
              skipMarkerAgents.add(silentAgentId);
              (deps.logger ?? console).warn(
                `[context-handoff] 启动恢复核验冷缓存尾回合失败 (${silentAgentId})，跳过补写并清理残留 marker:`,
                errorText(err),
              );
              return;
            }
            if (tailScan.lastRealTurnId && tailScan.lastRealTurnId !== silentPending.sourceTurnId) {
              const raceReceipt = await deps.store.consumeSilentInterceptReceipt({
                agentId: silentAgentId,
                pending: silentPending,
                nowMs,
              });
              const replayMessages = mergeRetainedInterceptedMessages(
                silentPending.retainedInterceptedMessages,
                raceReceipt
                  ? {
                      id: `${raceReceipt.sourceTurnId}:${raceReceipt.interceptedAtMs}`,
                      userMessage: raceReceipt.userMessage,
                      interceptedAtMs: raceReceipt.interceptedAtMs,
                    }
                  : undefined,
              );
              const cleared = await deps.store.clearPendingSilentInPlace(
                silentAgentId,
                silentPending.sourceTurnId,
              );
              if (cleared) {
                clearedStaleSilent = true;
                (deps.logger ?? console).info(
                  `[context-handoff] 启动恢复清理过期冷缓存 pendingSilentInPlace (${silentAgentId}, reason=tail_turn_moved, from=${silentPending.sourceTurnId}, tail=${tailScan.lastRealTurnId})`,
                );
              }
              if (replayMessages.length > 0) {
                pendingReplays.push({
                  agentId: silentAgentId,
                  session: ref,
                  pending: silentPending,
                  messages: replayMessages,
                  reason: "会话已推进新回合，原冷缓存待切已取消",
                  expectedServerId: restoreServerId,
                });
              }
              return;
            }
          }
          // 闲置秒数配置变化时同步更新 pending 与磁盘 marker 的 minIdleSeconds（存在有效回执时 store 自动跳过写 marker）。
          if (silentPending.coldMinIdleSeconds !== coldConfig.gapSeconds) {
            await deps.store.updateAgentState(silentAgentId, (prev) =>
              prev.pendingSilentInPlace?.sourceTurnId === silentPending.sourceTurnId &&
              isColdPendingSilentInPlace(prev.pendingSilentInPlace)
                ? {
                    ...prev,
                    pendingSilentInPlace: {
                      ...prev.pendingSilentInPlace,
                      coldMinIdleSeconds: coldConfig.gapSeconds,
                    },
                  }
                : prev,
            );
            (deps.logger ?? console).info(
              `[context-handoff] 启动恢复已同步冷缓存闲置秒数 (${silentAgentId}, ${silentPending.coldMinIdleSeconds}s -> ${coldConfig.gapSeconds}s)`,
            );
          }
        }
      });
    }
    if (clearedStaleSilent) {
      deps.onSilentHandoffStateChange?.();
    }
  } catch (err) {
    (deps.logger ?? console).warn("[context-handoff] 启动恢复核验 pendingSilentInPlace 失败:", errorText(err));
  }

  try {
    const storedSettings = await deps.getSettings();
    const { settings: effective } = resolveEffectiveSettings(
      storedSettings,
      deps.env,
      deps.thresholdEnvFile,
    );
    await deps.store.syncAllSilentHookMarkers(
      {
        regular: effective.enabled && allowsSilentMainHandoff(effective),
        cold: effective.enabled && coldConfig.enabled,
      },
      { skipAgentIds: skipMarkerAgents, nowMs },
    );
  } catch (err) {
    (deps.logger ?? console).warn("[context-handoff] 启动恢复同步 silent-hooks marker 失败:", errorText(err));
  }

  for (const replay of pendingReplays) {
    await replayInterceptedMessagesToSession({
      deps,
      paseo,
      session: replay.session,
      agentId: replay.agentId,
      pending: replay.pending,
      messages: replay.messages,
      reason: replay.reason,
      expectedServerId: replay.expectedServerId,
    });
  }
}

/**
 * 处理 `agent.open.before` 前置钩子（纯内存、零锁、零写盘、异常不阻断宿主打开）：
 * 1) 过滤只读 history 打开与辅助会话，避免误判为切换；
 * 2) 无锁读取 state.json 识别潜在同 agentId 原生切换意图（lastProvider 变更，或老 state.json 已有历史记录且 reason==="create"）；
 * 3) 命中时仅在内存意图表登记（不取消 scheduler、不写 lastProvider、不删待办），由执行/恢复路径在确认提交后原子清理；
 * 4) 任意异常均被外层 try/catch 吸收并仅记录 warn，确保绝不阻断会话打开。
 * 业务背景：修复 CR P1-1/P1-2/P1-3/P2-1；影响范围：index.server.ts agent.open.before。
 */
export async function handleAgentOpenBefore(
  deps: HandoffEngineDeps,
  request: AgentOpenBeforeRequest,
): Promise<void> {
  const logger = deps.logger ?? console;
  try {
    if (!request?.agentId || request.background === true) return;
    if (isHistoryOpenRequest(request)) return;

    const nextProvider = normalizeProviderId(request.provider);
    if (!nextProvider) return;

    let shouldRecordIntent = false;
    try {
      const state = await deps.store.readState();
      const existingAgent = state.agents[request.agentId];
      const existingPendingArchive = state.pendingArchives?.[request.agentId];
      const prevProvider = normalizeProviderId(existingAgent?.lastProvider);

      // 条件 (a)：已有有效 lastProvider 且与本次非 history 打开的 provider 不同；影响范围：常规原生切换意图识别。
      const switchedByLastProvider = Boolean(prevProvider && nextProvider !== prevProvider);
      // 条件 (b)：兼容升级前尚无 lastProvider 的老 state.json，非 history 且 reason==="create" 且已有历史记录时判为潜在切换；影响范围：老状态迁移兼容。
      const switchedFromLegacyState = Boolean(
        !prevProvider &&
          request.reason === "create" &&
          (existingAgent !== undefined || existingPendingArchive !== undefined),
      );
      shouldRecordIntent = switchedByLastProvider || switchedFromLegacyState;
    } catch (err) {
      logger.warn(
        `[context-handoff] agent.open.before 读取状态失败，降级记录内存切换意图:`,
        errorText(err),
      );
      shouldRecordIntent = request.reason === "create";
    }

    if (shouldRecordIntent) {
      const nowMs = (deps.now ? deps.now() : new Date()).getTime();
      getSwitchIntentMap(deps).set(request.agentId, {
        agentId: request.agentId,
        targetProvider: nextProvider,
        reason: request.reason,
        recordedAtMs: nowMs,
      });
    }
  } catch (err) {
    logger.warn(`[context-handoff] agent.open.before 处理异常，已降级放行打开:`, errorText(err));
  }
}

/**
 * 处理 `agent.archive.after` 事件：静默取消对应定时器并清理待办记录。
 */
export async function handleAgentArchiveAfter(deps: HandoffEngineDeps, agentId: string): Promise<void> {
  const scheduler = getScheduler(deps);
  scheduler.cancelInPlace(agentId);
  // 归档后立即取消任何挂起的 activeTurn 单次复检定时器与待补检状态，防止泄漏或归档后误触发。
  scheduler.clearActiveTurnState(agentId, "archive_after");
  deps.midTurnTracker?.clearPending(agentId);
  await deps.store.clearPendingInPlaceCompact(agentId);
  await deps.store.finishInPlaceSwitch(agentId);
  const clearedSilentNew = await deps.store.clearPendingSilentNewSession(agentId);
  const clearedSilentInPlace = await deps.store.clearPendingSilentInPlace(agentId);
  await deps.store.clearSilentInterceptReceipt(agentId);
  await deps.store.clearGuardStatus?.(agentId);
  clearFallbackSnapshotLog(deps.store, agentId);
  if (clearedSilentNew || clearedSilentInPlace) {
    deps.onSilentHandoffStateChange?.();
  }
  // 与延迟归档状态流转共用 archive 锁，防止外部归档清理与首轮激活并发写冲突；影响范围：手动归档清理。
  await deps.store.withArchiveLock(agentId, async () => {
    scheduler.cancel(agentId);
    // 外部/手动归档后同步取消未决重投定时复核并移除切换意图，防止定时器泄露；影响范围：P1-3。
    scheduler.cancelPromptRecovery(agentId);
    getSwitchIntentMap(deps).delete(agentId);
    await deps.store.removePendingArchive(agentId);
  });
}

/**
 * 当接力会话（successor）首次完成 agent.turn.after (completed) 时，才计算 dueAt 并启动对应旧会话的延迟归档倒计时。
 * 业务背景：若 successor 首轮未完成或失败取消，旧会话永不启动归档计时；影响范围：handleAgentTurnAfter 前置触发。
 */
async function activatePendingArchivesForSuccessor(
  deps: HandoffEngineDeps,
  successorId: string,
  paseo: PaseoServerLike,
  now: Date,
): Promise<void> {
  const scheduler = getScheduler(deps);
  const { epoch } = scheduler.turnCycle(successorId);
  const valid = () => scheduler.isCurrentCycle(successorId, epoch);
  const matches = await deps.store.findPendingArchivesBySuccessor(successorId);
  for (const match of matches) {
    if (!valid()) return;
    if (match.dueAt !== null) continue;
    await deps.store.withArchiveLock(match.oldAgentId, async () => {
      const latest = await deps.store.getPendingArchive(match.oldAgentId);
      if (!valid() || !latest || latest.successorId !== successorId || latest.dueAt !== null) return;

      // 首轮激活处不再执行 refresh 存活检查（避免临时查询失败误删待办），直接持久化 dueAt 并将存活核对留到到期执行；影响范围：首轮计时激活。
      const dueAt = now.getTime() + latest.delayMinutes * 60_000;
      const updated = await deps.store.updatePendingArchive(match.oldAgentId, (prev) =>
        prev.dueAt === null ? { ...prev, dueAt } : prev,
      );
      if (valid() && updated && updated.dueAt !== null) {
        scheduler.schedule(match.oldAgentId, updated.dueAt, () =>
          executePendingArchive(deps, match.oldAgentId, paseo),
        );
      }
    });
  }
}

/**
 * 处理 `agent.turn.after` 事件：
 * 1) 过滤无效回合、辅助 Agent 与 /compact 回合，并在接力会话首轮完成时启动旧会话延迟归档计时；
 * 2) 区分主/子 Agent 并按阈值执行幂等 Handoff（脱敏落盘、创建接力会话、双向时间线通知、通知父会话与延迟/立即归档策略）；
 * 3) 对未归档、本轮未刚完成 Handoff 投递且未有效排入延迟归档、达到压缩阈值的会话触发 /compact 兜底。
 */
type TurnAfterRunMode = "normal" | "recheck" | "idle_deferred";

export async function handleAgentTurnAfter(
  deps: HandoffEngineDeps,
  event: TurnAfterEvent,
  paseo: PaseoServerLike,
): Promise<void> {
  await runAgentTurnAfter(deps, event, paseo, "normal");
}

// 记录已消费回执但尚未进入 executeSilentInPlaceHandoff 的会话，防止并发 turn.after 在锁窗口内误清 pendingSilentInPlace。
const inFlightHookDispatches = new WeakMap<ArchiveScheduler, Set<string>>();

async function runAgentTurnAfter(
  deps: HandoffEngineDeps,
  event: TurnAfterEvent,
  paseo: PaseoServerLike,
  mode: TurnAfterRunMode,
  resumeReview?: ResumeReview,
): Promise<void> {
  const logger = deps.logger ?? console;
  const scheduler = getScheduler(deps);
  if (scheduler.isDisposed()) return;
  const now = deps.now ? deps.now() : new Date();
  const { agent, outcome, turnId } = event;
  const cycle = scheduler.turnCycle(agent.id);
  const valid = () => scheduler.isCurrentCycle(agent.id, cycle.epoch);
  // 统一周期失效诊断与在途 remove 屏障：避免未核实的兼容 remove 静默截断，同时在确认失效时输出最小脱敏诊断。
  const checkValid = async (checkpoint: string, awaitPendingRemove = false): Promise<boolean> => {
    if (awaitPendingRemove && scheduler.hasPendingRemove(agent.id)) {
      await scheduler.waitForPendingRemove(agent.id);
    }
    if (valid()) return true;
    const reason = scheduler.getInvalidationReason(agent.id, cycle.epoch) ?? "cycle_invalidated";
    logger.info(
      `[context-handoff] ${agent.id} 终止回合 ${typeof turnId === "string" && turnId.trim() ? turnId.trim() : "unknown"} 检查（checkpoint=${checkpoint}, cycleEpoch=${cycle.epoch}, reason=${reason}）`,
    );
    return false;
  };
  const defer = () => {
    if (!valid()) return;
    scheduler.cancelActiveTurnRecheck(agent.id);
    scheduler.markDeferredActiveTurnCheck(agent.id, { event, recordedAtMs: deps.now?.().getTime() ?? Date.now() });
  };

  // 判断事件是否携带非空 turnId；影响范围：completed 与 failed/canceled 入口校验。
  const hasValidTurnId = typeof turnId === "string" && turnId.trim().length > 0;
  // 读取盘中防穿仓订阅为该会话登记的 pending mid-turn 标记（若有）；影响范围：failed/canceled 回合承接。
  const pendingMidTurn = deps.midTurnTracker?.getPending(agent.id) ?? null;
  if (mode !== "idle_deferred") {
    // 已完成回合仍要求必须存在有效 turnId（除非存在待消费的 Hook 拦截回执）；影响范围：既有 completed 门控。
    if (outcome.kind === "completed") {
      // 空 turnId 的 completed 事件仅在无待消费 Hook 回执时跳过；影响范围：防无效回调。
      if (!hasValidTurnId && !(await deps.store.hasSilentInterceptReceipt(agent.id))) return;
    // 当 PreToolUse 硬阻断逼停、PreInvocation Hook 终止或盘中优雅中断以 failed/canceled 结束回合时，只要存在有效 turnId、盘中 pending、待补检标记或 Hook 拦截回执即放行；
    } else if (outcome.kind === "failed" || outcome.kind === "canceled") {
      if (
        !hasValidTurnId &&
        !pendingMidTurn &&
        !scheduler.hasDeferredActiveTurnCheck(agent.id) &&
        !(await deps.store.hasSilentInterceptReceipt(agent.id))
      ) {
        return;
      }
    } else {
      // 其他未知结果类型安全退出；影响范围：防御性分支。
      return;
    }
  }
  if (isIgnoredHelperAgent(agent)) {
    if (agent.id) {
      await deps.store.writeGuardStatus?.({
        agentId: agent.id,
        status: "ignored_helper",
        reason: "内部或后台辅助会话，跳过自动交接",
        expiresAtMs: now.getTime() + GUARD_STATUS_IGNORED_HELPER_TTL_MS,
        nowMs: now.getTime(),
      });
    }
    return;
  }

  const settings = await deps.getSettings();
  if (!(await checkValid("after_get_settings"))) return;
  if (!settings.enabled) {
    // 停用期间完成新回合（或无法证明仍是源回合）时立即清理过期冷缓存 pending，防止重新启用后复活旧时钟/旧摘要（不误伤 300K pending）。
    const existingPending = (await deps.store.getAgentState(agent.id)).pendingSilentInPlace;
    if (existingPending && isColdPendingSilentInPlace(existingPending)) {
      const currentTurnId = hasValidTurnId ? turnId!.trim() : "";
      if (!currentTurnId || currentTurnId !== existingPending.sourceTurnId) {
        const cleared = await deps.store.clearPendingSilentInPlace(agent.id, existingPending.sourceTurnId);
        await deps.store.clearSilentInterceptReceipt?.(agent.id);
        if (cleared) {
          deps.onSilentHandoffStateChange?.();
          logger.info(
            `[context-handoff] ${agent.id} 插件停用期间已完成新回合 (${currentTurnId || "unknown"})，已清理过期冷缓存 pendingSilentInPlace (${existingPending.sourceTurnId})`,
          );
        }
      }
    }
    return;
  }

  // 仅在确认首轮为正常 completed（非 /compact、非 transient_network/usage_limit、非过期/活跃冲突）后，才激活旧会话延迟归档计时。
  let shouldActivateSuccessorArchives = false;
  let idleOnly = mode === "idle_deferred";
  // 若锁内检测到待消费或需回送原会话的 Hook 拦截回执，仅记录外层意图；必须在释放 withAgentLock 后再派发切换或回送，避免同锁死锁。
  const hookInterceptIntent: {
    dispatch: {
      agentId: string;
      userMessage: string;
      expectedTurnId: string;
      interceptedAtMs: number;
      pending: PendingSilentInPlaceRecord;
      expectedServerId?: string | null;
    } | null;
    replay: {
      agentId: string;
      session: AgentRefLike;
      pending: PendingSilentInPlaceRecord;
      messages: RetainedInterceptedMessage[];
      reason: string;
      expectedServerId?: string;
    } | null;
    recordedHookNoticeTs: boolean;
  } = { dispatch: null, replay: null, recordedHookNoticeTs: false };

  await deps.store.withAgentLock(agent.id, async () => {
    if (!(await checkValid("after_lock"))) return;
    // 空闲补检进入锁后先核对待补检标记是否仍在，若已被并发抵达的 turn.after 消费则直接退出避免重复评估。
    if (mode === "idle_deferred" && !scheduler.hasDeferredActiveTurnCheck(agent.id)) return;
    let state = await deps.store.getAgentState(agent.id);
    if (!(await checkValid("after_get_state"))) return;
    if (state.nativeFallback && state.nativeFallback.phase !== "sent") return;
    if (resumeReview && state.pendingInPlaceSwitch) return;
    if (state.pendingInPlaceSwitch) {
      const liveSession = paseo.agents.ref(agent.id);
      const pending = state.pendingInPlaceSwitch;
      const liveCurrent = liveSession.current();
      const eventAgentMeta = agent as { status?: string; archivedAt?: string | null };
      // 多棒时更早的回合也可能迟到。仅凭同代游标内的历史记录判为重放，不能忽略新回合。
      const cursor = pending.baselineCursor;
      let replay = turnId?.trim() === pending.sourceTurnId;
      if (!replay && hasValidTurnId && cursor &&
          (pending.phase === "prepared" || deps.hasActiveModelRouteSwitch?.(agent.id))) {
        const page = await liveSession.timeline.refetch({ direction: "tail", limit: 128, wholeTurns: true });
        const history = await switchHistory(liveSession, page, cursor, turnId!);
        replay = history?.some(e => e.turnId === turnId && e.item.type !== "plugin" && e.seqStart <= cursor.seq) === true;
      }
      const canKeepCycle =
        hasValidTurnId &&
        eventAgentMeta.status !== "closed" &&
        !eventAgentMeta.archivedAt &&
        liveCurrent?.status !== "closed" &&
        !liveSession.archivedAt &&
        !liveCurrent?.archivedAt &&
        !deps.ledgerStore?.isArchived(agent.id) &&
        !hasPendingPermissions(agent) &&
        !hasPendingPermissions(liveSession);
      if (canKeepCycle && replay) {
        // 旧来源回调既不能中止在途发送，也不能抢先消费句柄迟到的首轮回执。
        scheduler.cancelActiveTurnRecheck(agent.id);
        scheduler.clearDeferredActiveTurnCheck(agent.id);
        return;
      }
      // 复用本轮生命周期和锁，不能提前清除 turnCycle，也不能重入 turn.after。
      resumeReview = mode === "idle_deferred" ? undefined : await reviewSwitch(deps, paseo, agent.id, pending, event);
      if (!resumeReview || resumeReview.turnId !== turnId || outcome.kind !== "completed") {
        scheduler.clearActiveTurnState(agent.id);
        return;
      }
      state = await deps.store.getAgentState(agent.id);
      if (!valid()) return;
    }
    if (resumeReview && (state.lastInPlaceResumeTurnId !== turnId || state.pendingInPlaceSwitch ||
        state.pendingInitialPrompt || state.pendingInPlaceCompact || state.pendingSilentInPlace || state.handoffDone)) return;
    if (state.pendingInPlaceCompact) {
      scheduler.clearActiveTurnState(agent.id);
      if (mode !== "idle_deferred") await reviewCompact(deps, paseo, agent.id);
      return;
    }
    if (scheduler.hasInPlace(agent.id) || deps.hasActiveModelRouteSwitch?.(agent.id)) {
      scheduler.clearActiveTurnState(agent.id);
      return;
    }
    if (inFlightHookDispatches.get(scheduler)?.has(agent.id)) {
      scheduler.clearActiveTurnState(agent.id);
      return;
    }
    // 锁内重读最新存储配置并统一合并 AGENT_CTX_* 环境变量覆盖（优先级 .env > process.env > 存储设置 > 默认值）；业务背景：保证外部改 .env 免重启即时生效并消除阈值分裂；影响范围：本次回合全部阈值判定。
    const storedSettings = await deps.getSettings();
    // 调用纯函数解析最终生效阈值及覆盖明细，不读取或打印任何非 AGENT_CTX_* 环境变量；影响范围：handoffThreshold 与 compactThreshold。
    const { settings: currentSettings, envOverrides } = resolveEffectiveSettings(
      storedSettings,
      deps.env,
      deps.thresholdEnvFile,
    );
    if (!(await checkValid("after_locked_settings"))) return;
    if (!currentSettings.enabled) {
      const existingPending = state.pendingSilentInPlace;
      if (existingPending && isColdPendingSilentInPlace(existingPending)) {
        const currentTurnId = hasValidTurnId ? turnId!.trim() : "";
        if (!currentTurnId || currentTurnId !== existingPending.sourceTurnId) {
          const cleared = await deps.store.clearPendingSilentInPlace(agent.id, existingPending.sourceTurnId);
          await deps.store.clearSilentInterceptReceipt?.(agent.id);
          if (cleared) {
            delete state.pendingSilentInPlace;
            deps.onSilentHandoffStateChange?.();
            logger.info(
              `[context-handoff] ${agent.id} 插件停用期间已完成新回合 (${currentTurnId || "unknown"})，已清理过期冷缓存 pendingSilentInPlace (${existingPending.sourceTurnId})`,
            );
          }
        }
      }
      return;
    }
    // 独立解析主会话 AGY 冷缓存原地交接配置（.env > process.env > 默认 120000/300），与 300K auto/silent 解耦。
    const coldConfig = resolveColdHandoffConfig(deps.env, deps.thresholdEnvFile);
    // 即时同步 .env 冷缓存开关至内存策略，保证纯 .env 从 0 改回正值后无需 subscribe/重载也能写出 marker。
    await deps.store.syncSilentHookMarkerPolicy?.({ cold: coldConfig.enabled });

    // 锁内重读最新 pendingMidTurn，避免与刚登记的盘中取消竞争；影响范围：failed/canceled 承接。
    const activePendingMidTurn = deps.midTurnTracker?.getPending(agent.id) ?? pendingMidTurn;
    // 构造用于日志展示的回合标识（failed/canceled 且事件未带 turnId 时回退 pending/unknown）；影响范围：诊断日志可读性。
    const logTurnId = hasValidTurnId ? turnId! : (activePendingMidTurn?.turnId ?? "unknown");

    const session = paseo.agents.ref(agent.id);
    // 先绑定 Hook 来源，再刷新快照。入口缺失的身份不能用稍后的重连地址补认。
    const hookSourceServerId = state.pendingSilentInPlace?.mode === "native_switch"
      ? switchIdentity(session, agent.id)?.serverId
      : undefined;
    // 归档前置守卫：若账本墓碑或句柄已标归档，直接清理盘中与复检状态并退出，避免已归档会话再发起 refresh/复检。
    if (session.archivedAt || deps.ledgerStore?.isArchived(agent.id)) {
      deps.midTurnTracker?.clearPending(agent.id);
      scheduler.clearActiveTurnState(agent.id);
      const skipReason = formatSessionSkipReason(true, Boolean(session.activeTurn));
      logger.info(`[context-handoff] ${agent.id} 跳过回合 ${logTurnId}：初检会话状态为 ${skipReason}`);
      return;
    }

    // 唯一 idle 可能先于旧活跃快照到达（包含空宿主兜底 fetchAgent 异步期间）。锁内最多有界重读一次，防止循环。
    let retriedAfterIdle = false;
    const refreshSource = async () => {
      const seq = cycle.idleSeq;
      const result = await session.refresh();
      if (!valid()) return null;
      if (seq !== cycle.idleSeq && (result?.agent?.activeTurn || session.activeTurn)) {
        retriedAfterIdle = true;
        return session.refresh();
      }
      return result;
    };
    const idleSeqBeforeFetch = cycle.idleSeq;
    const readRefreshedSnapshot = async (stageSuffix: string): Promise<{
      refreshed: { agent: AgentSnapshotLike } | null;
      snapshot: AgentSnapshotLike | null;
      usedFallback: boolean;
    } | null> => {
      let currentRefreshed: { agent: AgentSnapshotLike } | null;
      try {
        currentRefreshed = stageSuffix ? await session.refresh() : await refreshSource();
      } catch (err) {
        if (!valid()) return null;
        if (mode !== "normal" && isArchivedTimelineError(err)) {
          deps.midTurnTracker?.clearPending(agent.id);
          scheduler.clearActiveTurnState(agent.id);
          logger.debug?.(`[context-handoff] 跳过已归档/缺失会话 ${agent.id} 的 activeTurn 复检:`, errorText(err));
          return null;
        }
        throw err;
      }
      if (!(await checkValid(`after_refresh${stageSuffix}`, true))) return null;
      const resolved = await resolveAgentSnapshotWithFallback(
        deps,
        agent.id,
        currentRefreshed?.agent ?? session.current(),
        logger,
        "runAgentTurnAfter",
      );
      if (!(await checkValid(`after_fallback_snapshot${stageSuffix}`, true))) return null;
      return { refreshed: currentRefreshed, ...resolved };
    };

    let resolvedSource = await readRefreshedSnapshot("");
    if (!resolvedSource) return;
    if (
      !retriedAfterIdle &&
      cycle.idleSeq !== idleSeqBeforeFetch &&
      resolvedSource.snapshot &&
      resolvedSource.snapshot.status !== "closed" &&
      !(resolvedSource.snapshot.archivedAt || session.archivedAt || deps.ledgerStore?.isArchived(agent.id)) &&
      Boolean(resolvedSource.snapshot.activeTurn || session.activeTurn)
    ) {
      // 在 refresh 或空快照兜底读取期间已有唯一已核实 idle 落定，登记 deferred 前执行一次有界复核消费新状态。
      retriedAfterIdle = true;
      resolvedSource = await readRefreshedSnapshot("_after_idle");
      if (!resolvedSource) return;
    }
    const refreshed = resolvedSource.refreshed;
    const source = resolvedSource.snapshot;
    const usedSnapshotFallback = resolvedSource.usedFallback;
    if (!source || source.status === "closed") {
      if (source?.status === "closed") {
        logger.info(`[context-handoff] ${agent.id} 跳过回合 ${logTurnId}：会话状态为 closed`);
      }
      scheduler.clearActiveTurnState(agent.id);
      return;
    }
    // 宿主可能原位更新 current()；保留提取前的配置用于异步投递前核对。
    const snapshot = { ...source };
    if (isIgnoredHelperAgent(agent, snapshot)) {
      if (agent.id) {
        await deps.store.writeGuardStatus?.({
          agentId: agent.id,
          status: "ignored_helper",
          reason: "内部或后台辅助会话，跳过自动交接",
          expiresAtMs: now.getTime() + GUARD_STATUS_IGNORED_HELPER_TTL_MS,
          nowMs: now.getTime(),
        });
      }
      return;
    }

    // 拆分已归档与 activeTurn 门控：已归档立即清理全部盘中与复检状态并退出，绝不排复检定时器。
    const isArchived = Boolean(snapshot.archivedAt || session.archivedAt || deps.ledgerStore?.isArchived(agent.id));
    if (isArchived) {
      deps.midTurnTracker?.clearPending(agent.id);
      scheduler.clearActiveTurnState(agent.id);
      const skipReason = formatSessionSkipReason(true, Boolean(snapshot.activeTurn || session.activeTurn));
      logger.info(`[context-handoff] ${agent.id} 跳过回合 ${logTurnId}：初检会话状态为 ${skipReason}`);
      return;
    }

    // 仅命中 activeTurn（未归档）：严格保持不打断在途回合防抖不变量，并区分刷新滞后与真实在途新回合。
    const hasActiveTurn = Boolean(snapshot.activeTurn || session.activeTurn);
    if (hasActiveTurn) {
      const activeTurnId = extractActiveTurnId(snapshot.activeTurn) ?? extractActiveTurnId(session.activeTurn);
      const currentTurnId = hasValidTurnId ? turnId!.trim() : null;
      const isDifferentNewTurn = Boolean(activeTurnId && currentTurnId && activeTurnId !== currentTurnId);

      if (mode === "normal" && !isDifferentNewTurn) {
        // 同 turnId 刷新滞后或不透明 activeTurn：按 agent.id 去重调度 1 次短延迟复检，绝不循环定时。
        const recheckDelayMs = resolveActiveTurnRecheckDelayMs(deps);
        const dueAtMs = (deps.now ? deps.now() : new Date()).getTime() + recheckDelayMs;
        scheduler.scheduleActiveTurnRecheck(agent.id, dueAtMs, () =>
          valid() && runAgentTurnAfter(deps, event, paseo, "recheck"),
        );
        logger.info(
          `[context-handoff] ${agent.id} 跳过回合 ${logTurnId}：初检会话状态为 activeTurn，已排入 ${recheckDelayMs}ms 单次复检`,
        );
        return;
      }

      // 真实在途新回合（明确不同 turnId，或单次短延迟复检后仍处于 activeTurn）：绝不打断在途回合、绝不循环定时，登记轻量待补检状态。
      defer();
      if (mode === "normal") {
        logger.info(
          `[context-handoff] ${agent.id} 跳过回合 ${logTurnId}：初检会话状态为 activeTurn（检测到在途新回合 ${activeTurnId}），已登记待补检`,
        );
      } else if (mode === "recheck") {
        logger.info(`[context-handoff] ${agent.id} 跳过回合 ${logTurnId}：复检仍处于 activeTurn，已登记待补检`);
      } else {
        logger.debug?.(`[context-handoff] ${agent.id} 空闲补检仍处于活跃态，保留待补检标记`);
      }
      return;
    }

    // 会话已空闲，取消可能遗留的旧单次复检定时器。
    scheduler.cancelActiveTurnRecheck(agent.id);
    if (idleOnly && snapshot.status && snapshot.status !== "idle") {
      scheduler.clearDeferredActiveTurnCheck(agent.id);
      return;
    }

    // 从时间线尾部起扫描最新真实非插件回合，若尾页仅含独立 turnId 插件卡则按游标安全向前翻页直至命中首个真实回合页；业务背景：修复 CR R3 P1 真实 TimelineProjection 尾页插件卡切页导致错过 Handoff；影响范围：handleAgentTurnAfter 尾回合门控。
    const tailScan = await scanLatestRealTurnInTail(session.timeline);
    if (!(await checkValid("after_tail_scan", true))) return;
    const live = session.current();
    const postArchived = Boolean(session.archivedAt || live?.archivedAt || live?.status === "closed" ||
      deps.ledgerStore?.isArchived(agent.id));
    const postActive = Boolean(session.activeTurn || live?.activeTurn);
    if (postArchived || postActive) {
      if (postArchived) {
        deps.midTurnTracker?.clearPending(agent.id);
        scheduler.clearActiveTurnState(agent.id);
      } else {
        defer();
      }
      logger.info(`[context-handoff] ${agent.id} 跳过回合 ${logTurnId}：二次校验会话状态为 ${formatSessionSkipReason(postArchived, postActive)}`);
      return;
    }
    // 已确认空闲，过期回合、错误分流和低水位同样消费待检，避免顺序 idle 重复探测。
    scheduler.clearDeferredActiveTurnCheck(agent.id);

    // 关键顺序：必须在尾回合/用量/回落早退及 movedPastTurnBelowThreshold 清理之前校验 AGY PreInvocation Hook 拦截回执；
    // Hook terminate 本轮后 usedTokens 可能为 0、outcome 可能为 completed/canceled/failed 且 effectiveTurnId !== pending.sourceTurnId。
    if (state.pendingSilentInPlace) {
      const receipt = await deps.store.consumeSilentInterceptReceipt({
        agentId: agent.id,
        pending: state.pendingSilentInPlace,
        nowMs: now.getTime(),
      });
      if (!valid()) return;
      if (receipt) {
        const isColdIntercept = isColdPendingSilentInPlace(state.pendingSilentInPlace);
        const coldThresholdRaised =
          isColdIntercept &&
          coldConfig.enabled &&
          state.pendingSilentInPlace.usedTokens < coldConfig.thresholdTokens;
        const hookObservedServerId =
          state.pendingSilentInPlace.mode === "native_switch"
            ? (hookSourceServerId && switchIdentity(session, agent.id)?.serverId === hookSourceServerId
                ? hookSourceServerId : null)
            : undefined;
        const hasNativeInterceptConflict =
          state.pendingSilentInPlace.mode === "native_switch" &&
          (hookObservedServerId === null ||
            Boolean(state.handoffTargetAgentId || state.nativeFallback || state.pendingInitialPrompt));
        if (!hasNativeInterceptConflict && isColdIntercept && (!coldConfig.enabled || coldThresholdRaised)) {
          const reasonKey = !coldConfig.enabled ? "cold_handoff_disabled" : "cold_threshold_raised";
          const reasonText = !coldConfig.enabled ? "冷缓存原地交接已关闭" : "冷缓存阈值已抬高不再适用";
          const replayMessages = mergeRetainedInterceptedMessages(
            state.pendingSilentInPlace.retainedInterceptedMessages,
            {
              id: `${receipt.sourceTurnId}:${receipt.interceptedAtMs}`,
              userMessage: receipt.userMessage,
              interceptedAtMs: receipt.interceptedAtMs,
            },
          );
          const clearedDisabledCold = await deps.store.clearPendingSilentInPlace(
            agent.id,
            state.pendingSilentInPlace.sourceTurnId,
          );
          if (clearedDisabledCold) {
            deps.onSilentHandoffStateChange?.();
          }
          hookInterceptIntent.replay = {
            agentId: agent.id,
            session,
            pending: state.pendingSilentInPlace,
            messages: replayMessages,
            reason: reasonText,
            expectedServerId: hookObservedServerId ?? undefined,
          };
          logger.warn(
            `[context-handoff] ${agent.id} 忽略 AGY Hook 冷缓存拦截回执，先撤 marker 并回送原会话 (reason=${reasonKey})`,
          );
          return;
        } else if (!isColdIntercept && !allowsSilentMainHandoff(currentSettings)) {
          logger.warn(
            `[context-handoff] ${agent.id} 忽略 AGY Hook 拦截回执 (reason=silent_handoff_disabled)`,
          );
        } else {
          const currentProviderForIntercept = normalizeProviderId(snapshot.provider || agent.provider);
          if (
            hasNativeInterceptConflict ||
            !currentProviderForIntercept ||
            currentProviderForIntercept === normalizeProviderId(state.pendingSilentInPlace.sourceProvider)
          ) {
            const interceptTurnId = hasValidTurnId ? turnId!.trim() : tailScan.lastRealTurnId;
            const exactNoticeTs = findHookInterceptedEmptyNoticeTimestampMs({
              entries: tailScan.matchedEntries,
              sourceProvider: state.pendingSilentInPlace.sourceProvider,
              interceptTurnId,
              sourceTurnId: state.pendingSilentInPlace.sourceTurnId,
              interceptedAtMs: receipt.interceptedAtMs,
            });
            if (exactNoticeTs !== null) {
              await deps.store.recordHookInterceptTimestamp(agent.id, exactNoticeTs);
              hookInterceptIntent.recordedHookNoticeTs = true;
            }
            deps.midTurnTracker?.clearPending(agent.id);
            let dispatchSet = inFlightHookDispatches.get(scheduler);
            if (!dispatchSet) {
              dispatchSet = new Set<string>();
              inFlightHookDispatches.set(scheduler, dispatchSet);
            }
            dispatchSet.add(agent.id);
            hookInterceptIntent.dispatch = {
              agentId: agent.id,
              userMessage: receipt.userMessage,
              expectedTurnId: state.pendingSilentInPlace.sourceTurnId,
              interceptedAtMs: receipt.interceptedAtMs,
              pending: state.pendingSilentInPlace,
              expectedServerId: hookObservedServerId,
            };
            return;
          }
          const replayMessages = mergeRetainedInterceptedMessages(
            state.pendingSilentInPlace.retainedInterceptedMessages,
            {
              id: `${receipt.sourceTurnId}:${receipt.interceptedAtMs}`,
              userMessage: receipt.userMessage,
              interceptedAtMs: receipt.interceptedAtMs,
            },
          );
          const clearedMismatch = await deps.store.clearPendingSilentInPlace(
            agent.id,
            state.pendingSilentInPlace.sourceTurnId,
          );
          if (clearedMismatch) {
            deps.onSilentHandoffStateChange?.();
          }
          hookInterceptIntent.replay = {
            agentId: agent.id,
            session,
            pending: state.pendingSilentInPlace,
            messages: replayMessages,
            reason: `会话 Provider 已变更 (${state.pendingSilentInPlace.sourceProvider} -> ${currentProviderForIntercept})`,
            expectedServerId: hookObservedServerId ?? undefined,
          };
          logger.warn(
            `[context-handoff] ${agent.id} 忽略 AGY Hook 拦截回执并清理过期 pendingSilentInPlace (reason=provider_changed, from=${state.pendingSilentInPlace.sourceProvider}, current=${currentProviderForIntercept})`,
          );
          return;
        }
      }
    }

    const clearStaleColdPendingIfMoved = async (candidateTurnId: string, reason: string) => {
      const pending = state.pendingSilentInPlace;
      if (!pending || !isColdPendingSilentInPlace(pending)) return;
      if (!candidateTurnId || candidateTurnId === pending.sourceTurnId) return;
      const cleared = await deps.store.clearPendingSilentInPlace(agent.id, pending.sourceTurnId);
      await deps.store.clearSilentInterceptReceipt?.(agent.id);
      if (cleared) {
        delete state.pendingSilentInPlace;
        deps.onSilentHandoffStateChange?.();
        logger.info(
          `[context-handoff] ${agent.id} ${reason} (${candidateTurnId})，已清理过期冷缓存 pendingSilentInPlace (${pending.sourceTurnId})`,
        );
      }
    };

    // 重读期间若回合已更替，唯一的 idle 仅可触发高水位补检，不能继承旧回合的 completed。
    if (retriedAfterIdle && tailScan.lastRealTurnId !== turnId?.trim()) {
      idleOnly = true;
      if (snapshot.status && snapshot.status !== "idle") {
        scheduler.clearDeferredActiveTurnCheck(agent.id);
        return;
      }
    }
    let effectiveTurnId = idleOnly ? tailScan.lastRealTurnId ?? "" : hasValidTurnId ? turnId!.trim() : "";
    let completionErrorKind: CompletionErrorKind = "none";
    // completed 回合沿用严格尾回合等值校验（防并发新 Turn 过期触发）；failed/canceled 回合在无更晚新回合或命中盘中 pending 时允许承接；业务背景：兼容 PreToolUse 阻断或盘中中断来不及写入尾页条目场景；影响范围：尾回合门控。
    if (idleOnly || outcome.kind === "completed") {
      // 校验当前 turnId 非空且严格等于跨页定位到的最新真实非插件回合 ID，否则输出含累计页数/条数的脱敏跳过日志并退出；业务背景：穿透纯插件尾页的同时严格保留并发新 Turn 防抖保护；影响范围：handleAgentTurnAfter 尾回合校验。
      if (!effectiveTurnId || (!idleOnly && tailScan.lastRealTurnId !== effectiveTurnId)) {
        // 提取跨页定位到的最新真实非插件回合 ID 用于排障日志（无则标 none）；业务背景：清晰呈现过期回合与纯插件停机差异；影响范围：尾回合跳过日志。
        const lastTurnId = tailScan.lastRealTurnId ?? "none";
        // 输出脱敏尾回合跳过日志（含 agent.id、turnId、lastTurnId、累计条数与累计扫描页数）；业务背景：保证单页与跨页 stale turn 跳过在 daemon.log 均可追溯；影响范围：尾回合跳过日志。
        logger.info(
          // 拼接不含对话正文的脱敏诊断消息，记录会话 ID、当前回合、最新有效回合及跨页扫描条数/页数；业务背景：支撑 daemon.log 排障与单测日志契约；影响范围：尾回合跳过日志。
          `[context-handoff] ${agent.id} 跳过回合 ${logTurnId}：tailPage 最新有效回合为 ${lastTurnId}（entries=${tailScan.scannedEntries}, pages=${tailScan.scannedPages}）`,
        );
        // 严格跳过过期回合或未找到真实回合的场景，严禁放宽并发新 Turn 防抖保护；业务背景：防止旧回合触发过时 Handoff；影响范围：handleAgentTurnAfter。
        return;
      }
      // 独立假完成与额度触顶分流守卫：仅在已确认的 completed 回合内执行，确保 failed/canceled 盘中超限承接不被跳过。
      const lastAssistantText = findLastNonEmptyAssistantText(tailScan.matchedEntries, effectiveTurnId);
      completionErrorKind = lastAssistantText ? classifyCompletionError(lastAssistantText) : "none";
      if (completionErrorKind === "transient_network") {
        await clearStaleColdPendingIfMoved(effectiveTurnId, "检测到伪装完成态断网新回合");
        deps.midTurnTracker?.clearPending(agent.id);
        logger.info(`[context-handoff] ${agent.id} 跳过回合 ${effectiveTurnId}：检测到伪装完成态断网告警`);
        return;
      }
      if (completionErrorKind === "usage_limit") {
        await clearStaleColdPendingIfMoved(effectiveTurnId, "检测到额度触顶新回合");
        await handleUsageLimitDetected({
          deps,
          agent,
          snapshot,
          session,
          effectiveTurnId,
          reasonText: lastAssistantText!,
          valid,
          now,
          logger,
        });
        return;
      }
    } else {
      // 当命中盘中 pending 且 turnId 匹配（或盘中快照未携带 turnId 置为 null）时，允许承接刚取消的当前回合；业务背景：避免刚启动即被纯取消尚未落盘条目被误判过期；影响范围：failed/canceled 过期防护。
      const matchesPendingMidTurn = Boolean(
        activePendingMidTurn &&
          (activePendingMidTurn.turnId === null || activePendingMidTurn.turnId === effectiveTurnId),
      );
      // 对于 failed/canceled 回合：若时间线尾页已推进到其他无关 turnId（且非当前挂起中断回合），则视作过期回合跳过；影响范围：failed/canceled 过期防护。
      if (
        effectiveTurnId &&
        tailScan.lastRealTurnId !== null &&
        tailScan.lastRealTurnId !== effectiveTurnId &&
        !matchesPendingMidTurn
      ) {
        // 记录过期失败回合跳过日志；影响范围：诊断可观测性。
        logger.info(
          `[context-handoff] ${agent.id} 跳过已失效 ${outcome.kind} 回合 ${effectiveTurnId}：tailPage 最新有效回合为 ${tailScan.lastRealTurnId}`,
        );
        // 退出过期回合；影响范围：handleAgentTurnAfter。
        return;
      }
      // 当事件自身缺失 turnId 但命中盘中 pending 标记时，按 pending.turnId -> tailScan.lastRealTurnId -> 兜底时间戳键依次解析 effectiveTurnId；影响范围：幂等 key 与通知 ID 生成。
      if (!effectiveTurnId) {
        effectiveTurnId = activePendingMidTurn?.turnId || tailScan.lastRealTurnId || `midturn-${now.getTime()}`;
      }
      // failed 回合若明确命中 usage_limit 报错，同样跳过自动 Handoff 与 /compact 并写入额度恢复引导卡；影响范围：Phase 3 额度触顶分流。
      if (outcome.kind === "failed") {
        const failedMsg =
          (typeof outcome.error?.message === "string" && outcome.error.message.trim()) ||
          findLastNonEmptyAssistantText(tailScan.matchedEntries, effectiveTurnId) ||
          "";
        if (failedMsg && classifyCompletionError(failedMsg) === "usage_limit") {
          await clearStaleColdPendingIfMoved(effectiveTurnId, "检测到失败额度触顶新回合");
          await handleUsageLimitDetected({
            deps,
            agent,
            snapshot,
            session,
            effectiveTurnId,
            reasonText: failedMsg,
            valid,
            now,
            logger,
          });
          return;
        }
      }
    }
    // 使用跨页扫描命中的真实回合所在页 entries 判定本轮是否为 /compact 回合，避免末页仅含插件卡时漏判；业务背景：CR R3 跨页修复同步修正压缩回合识别数据源；影响范围：handleAgentTurnAfter 压缩复位与防重入。
    const wasCompaction = isCompactionTurn(tailScan.matchedEntries, effectiveTurnId);
    // 已通过尾回合校验及 classifyCompletionError 正常完成校验（且非 /compact），锁后可激活作为 successor 首轮的旧会话延迟归档计时。
    if (!idleOnly && outcome.kind === "completed" && !wasCompaction) {
      shouldActivateSuccessorArchives = true;
    }

    const usedTokens = snapshot.lastUsage?.contextWindowUsedTokens ?? session.lastUsage?.contextWindowUsedTokens ?? 0;
    const parentId = resolveParentAgentId(agent, snapshot);
    // 优先根据 paseo.session-role 判定角色并回退 parentId；业务背景：消除带 parentAgentId 主控交接走 250K 子 Agent 阈值隐患；影响范围：阈值、归档与创建参数。
    const role = resolveSessionRole(agent, snapshot, parentId);

    const handoffThreshold =
      role === "subagent" ? currentSettings.subHandoffTokens : currentSettings.mainHandoffTokens;
    const compactThreshold =
      role === "subagent" ? currentSettings.subCompactTokens : currentSettings.mainCompactTokens;
    // 若非 completed 回合（failed/canceled）且当前上下文未达到 handoffThreshold，不触发普通失败回合的接力或压缩，清理盘中 pending 后退出；业务背景：精准仅承接超限逼停/盘中中断；影响范围：failed/canceled 门控。
    if (idleOnly && (wasCompaction || !(usedTokens >= Math.min(handoffThreshold, compactThreshold)))) {
      await clearStaleColdPendingIfMoved(effectiveTurnId, "空闲补检发现已推进新回合");
      return;
    }
    if (!idleOnly && outcome.kind !== "completed" && usedTokens < handoffThreshold) {
      // 若会话已手动切换 provider、冷缓存独立开关关闭/阈值抬高，或已推进至新回合，早退前必须清理过期 pendingSilentInPlace 与 marker。
      const earlyProvider = normalizeProviderId(snapshot.provider || agent.provider);
      const earlyIsCold =
        Boolean(state.pendingSilentInPlace) &&
        isColdPendingSilentInPlace(state.pendingSilentInPlace);
      const earlyColdDisabled = earlyIsCold && !coldConfig.enabled;
      const earlyColdThresholdRaised =
        earlyIsCold &&
        coldConfig.enabled &&
        state.pendingSilentInPlace!.usedTokens < coldConfig.thresholdTokens;
      const earlyColdMoved =
        earlyIsCold &&
        Boolean(effectiveTurnId && effectiveTurnId !== state.pendingSilentInPlace!.sourceTurnId);
      const earlyProviderChanged =
        Boolean(state.pendingSilentInPlace) &&
        Boolean(earlyProvider) &&
        earlyProvider !== normalizeProviderId(state.pendingSilentInPlace!.sourceProvider);
      if (
        state.pendingSilentInPlace &&
        (earlyColdDisabled || earlyColdThresholdRaised || earlyColdMoved || earlyProviderChanged)
      ) {
        const staleSourceProvider = state.pendingSilentInPlace.sourceProvider;
        const clearedStale = await deps.store.clearPendingSilentInPlace(
          agent.id,
          state.pendingSilentInPlace.sourceTurnId,
        );
        await deps.store.clearSilentInterceptReceipt?.(agent.id);
        if (clearedStale) {
          delete state.pendingSilentInPlace;
          deps.onSilentHandoffStateChange?.();
          logger.info(
            earlyColdDisabled
              ? `[context-handoff] ${agent.id} 低水位 ${outcome.kind} 回合检测到冷缓存自动交接已关闭，已清理冷缓存 pendingSilentInPlace`
              : earlyColdThresholdRaised
                ? `[context-handoff] ${agent.id} 低水位 ${outcome.kind} 回合检测到冷缓存阈值已抬高，已清理冷缓存 pendingSilentInPlace`
                : earlyColdMoved
                  ? `[context-handoff] ${agent.id} 低水位 ${outcome.kind} 回合 ${effectiveTurnId} 已偏离源回合，已清理过期冷缓存 pendingSilentInPlace`
                  : `[context-handoff] ${agent.id} 低水位 ${outcome.kind} 回合检测到 provider 变更 (${staleSourceProvider} -> ${earlyProvider})，已清理过期 pendingSilentInPlace`,
          );
        }
      }
      // 清理可能残余的盘中 pending 标记；影响范围：midTurnTracker。
      deps.midTurnTracker?.clearPending(agent.id);
      // 记录低于阈值的失败/取消跳过日志并退出；影响范围：诊断可观测性。
      logger.info(
        `[context-handoff] ${agent.id} 跳过 ${outcome.kind} 回合 ${effectiveTurnId}：usedTokens (${usedTokens}) < handoffThreshold (${handoffThreshold})`,
      );
      return;
    }
    // 若命中任一环境变量阈值覆盖且本轮达到阈值，记录脱敏安全的 AGENT_CTX_* 覆盖摘要便于排障；业务背景：让运行时生效阈值可观测且零敏感泄漏；影响范围：阈值触发日志。
    const envOverrideSummary = formatEnvOverridesSummary(envOverrides);
    // 仅在存在覆盖且即将进入 Handoff 或 /compact 判定时输出日志，避免普通回合日志刷屏；影响范围：触发日志噪声控制。
    if (envOverrideSummary && (usedTokens >= handoffThreshold || usedTokens >= compactThreshold)) {
      // 打印当前会话角色、ID 与脱敏后的环境变量阈值覆盖摘要；业务背景：让运行时实际生效的 AGENT_CTX_* 阈值在 daemon.log 可追溯；影响范围：阈值触发诊断日志。
      logger.info(`[context-handoff] ${role} ${agent.id} 阈值判定已应用环境变量覆盖: ${envOverrideSummary}`);
    }
    const archiveOld =
      role === "subagent"
        ? currentSettings.archiveOldSubagentOnHandoff
        : currentSettings.archiveOldMainOnHandoff;

    // wasCompaction 已于上方二次门控后完成判定；此处保留状态读取与原生切换兜底。
    let agentState = await deps.store.getAgentState(agent.id);
    if (!valid()) return;
    if (idleOnly && agentState.pendingInitialPrompt) return;
    if (!agentState.pendingInitialPrompt && (agentState.lastInPlaceHandoffTurnId === effectiveTurnId ||
        (agentState.lastInPlaceResumeTurnId === effectiveTurnId && !resumeReview))) return;
    if (resumeReview) {
      const { pending, sessionId } = resumeReview;
      // 二次刷新只认同一新句柄的实时用量，不回退到 session 缓存，也不把后来的用户输入纳入新基线。
      const cursor = pending.baselineCursor;
      const updatedAt = parseIsoTimestampMs(snapshot.updatedAt);
      if (idleOnly || wasCompaction || effectiveTurnId !== resumeReview.turnId || role !== pending.role ||
          (updatedAt !== null && updatedAt < Date.parse(pending.sentAt)) ||
          (role === "subagent" && parentId !== pending.parentId) ||
          (role === "subagent" ? currentSettings.subHandoffStrategy : currentSettings.mainHandoffStrategy) === "new-session" ||
          snapshot.provider !== pending.targetProvider || snapshot.model !== pending.targetModel ||
          snapshot.currentModeId !== pending.targetModeId || snapshot.lastError || (snapshot.status && snapshot.status !== "idle") ||
          (pending.targetThinkingOptionId && (snapshot.effectiveThinkingOptionId ?? snapshot.thinkingOptionId) !== pending.targetThinkingOptionId) ||
          snapshot.lastUsage?.contextWindowUsedTokens !== usedTokens || !Number.isFinite(usedTokens) ||
          usedTokens === pending.preCompactTokens || usedTokens < handoffThreshold ||
          !cursor || tailScan.epoch !== cursor.epoch ||
          tailScan.matchedEntries.some(e => e.seqStart > cursor.seq && e.item.type === "user_message" &&
            (e.item.clientMessageId || e.item.messageId) !== pending.resumeMessageId) ||
          await switchSessionId(deps, snapshot) !== sessionId || !valid()) return;
    }
    // 提取当前回合所在会话的有效 provider 标识，供执行期原生切换兜底校验与状态追踪；影响范围：隐患 B 兜底与 lastProvider 持久化。
    const currentProvider = normalizeProviderId(snapshot.provider || agent.provider);

    // 隐患 B 执行期兜底：在重投旧 successor 或判断 handoffDone 前，三态核验实时 provider、时间线 provider_switch 与内存切换意图；影响范围：handleAgentTurnAfter。
    const hadSilentArtifactsBeforeSwitch = Boolean(
      agentState.pendingSilentInPlace || agentState.pendingSilentNewSession,
    );
    let skipPendingRedelivery = false;
    if (agentState.pendingInitialPrompt) {
      const pendingSwitchCheck = await detectNativeSwitchForPending({
        deps,
        agentId: agent.id,
        refreshSucceeded: Boolean(refreshed?.agent || usedSnapshotFallback),
        currentProvider,
        sourceProvider: agentState.pendingInitialPrompt.sourceProvider,
        lastProvider: agentState.lastProvider,
        refTimestamp: agentState.pendingInitialPrompt.createdAt,
        baselineCursor: agentState.pendingInitialPrompt.baselineCursor,
        timeline: session.timeline,
        prefetchedEntries: tailScan.matchedEntries,
        prefetchedEpoch: tailScan.epoch,
        logger,
      });
      if (!valid()) return;
      if (pendingSwitchCheck.status === "switched") {
        const oldSuccessorId = agentState.pendingInitialPrompt.successorId;
        getSwitchIntentMap(deps).delete(agent.id);
        // 确认已切换时取消未决重投定时复核，防止定时器泄露；影响范围：P1-3。
        scheduler.cancelPromptRecovery(agent.id);
        await deps.store.withArchiveLock(agent.id, async () => {
          if (!valid()) return;
          scheduler.cancel(agent.id);
          try {
            const cleared = await deps.store.clearProviderSwitchArtifacts(agent.id, currentProvider);
            agentState = cleared.agentState;
          } catch (err) {
            skipPendingRedelivery = true;
            logger.warn(`[context-handoff] 回合核验清理已切换会话 ${agent.id} 历史待办失败，跳过重投:`, errorText(err));
          }
        });
        if (!valid()) return;
        if (!skipPendingRedelivery) {
          if (hadSilentArtifactsBeforeSwitch) {
            await deps.store.clearSilentInterceptReceipt?.(agent.id);
            deps.onSilentHandoffStateChange?.();
          }
          logger.info(
            `[context-handoff] 回合核验检测到 ${agent.id} 已原生切换 (${pendingSwitchCheck.reason})，已清理 pendingInitialPrompt 并跳过旧 successor (${oldSuccessorId}) 重投`,
          );
        }
      } else if (pendingSwitchCheck.status === "indeterminate") {
        skipPendingRedelivery = true;
        logger.warn(
          `[context-handoff] 回合核验暂无法确认 ${agent.id} 是否已原生切换 (${pendingSwitchCheck.reason})，保留 pendingInitialPrompt 并跳过本次重投`,
        );
      }
    } else if (agentState.lastProvider && currentProvider && agentState.lastProvider !== currentProvider) {
      // 保存变更前的 provider 标识用于日志输出，避免复位覆盖后日志打印成新值对新值；影响范围：诊断日志可读性。
      const prevProvider = agentState.lastProvider;
      getSwitchIntentMap(deps).delete(agent.id);
      let clearedOk = true;
      // 若绕过 open.before 且上次已完成 Handoff（无 pendingInitialPrompt），同样复位旧周期状态以免阻塞新 provider 后续 Handoff；影响范围：新 provider Handoff 解锁。
      scheduler.cancelPromptRecovery(agent.id);
      await deps.store.withArchiveLock(agent.id, async () => {
        if (!valid()) return;
        scheduler.cancel(agent.id);
        try {
          const cleared = await deps.store.clearProviderSwitchArtifacts(agent.id, currentProvider);
          agentState = cleared.agentState;
        } catch (err) {
          clearedOk = false;
          logger.warn(`[context-handoff] 回合核验复位会话 ${agent.id} provider 状态失败:`, errorText(err));
        }
      });
      if (!valid()) return;
      if (clearedOk) {
        if (hadSilentArtifactsBeforeSwitch) {
          await deps.store.clearSilentInterceptReceipt?.(agent.id);
          deps.onSilentHandoffStateChange?.();
        }
        logger.info(
          `[context-handoff] 回合核验检测到 ${agent.id} provider 变更 (${prevProvider} -> ${currentProvider})，已复位旧 Handoff 状态`,
        );
      }
    }

    // 路径 A1：新会话完成其首轮真实对话（用户发送首轮或点击「立即自动继续」）后，自动清理 pendingSilentNewSession 并通知客户端收起按钮与停止重复预挂接。
    if (agentState.pendingSilentNewSession && !wasCompaction && !idleOnly) {
      const clearedSilentNew = await deps.store.clearPendingSilentNewSession(agent.id);
      if (clearedSilentNew) {
        agentState = { ...agentState };
        delete agentState.pendingSilentNewSession;
        deps.onSilentHandoffStateChange?.();
      }
    }

    // 若当前尚未记录有效 lastProvider 且未触发上述切换清理，补充持久化当前有效 provider；影响范围：老会话升级后自动建立 provider 基线。
    if (currentProvider && agentState.lastProvider !== currentProvider) {
      agentState = await deps.store.updateAgentState(agent.id, (prev) =>
        prev.lastProvider === currentProvider ? prev : { ...prev, lastProvider: currentProvider },
      );
      if (!valid()) return;
    }

    // 判断本轮是否满足主会话 AGY 冷缓存待切条件（仅正常 completed、主会话、AGY 同族、低水位于 handoffThreshold 且 >= coldConfig.thresholdTokens）。
    const coldEligibleTurn =
      coldConfig.enabled &&
      !idleOnly &&
      outcome.kind === "completed" &&
      !wasCompaction &&
      completionErrorKind === "none" &&
      !activePendingMidTurn &&
      role === "main" &&
      isHookInterceptSupportedProvider(snapshot.provider) &&
      Boolean(handoffPeer(snapshot.provider)) &&
      Number.isFinite(usedTokens) &&
      usedTokens >= coldConfig.thresholdTokens &&
      usedTokens < handoffThreshold &&
      !agentState.handoffDone &&
      !agentState.pendingInitialPrompt;

    // 只有经过 /compact（或上下文确实回落至 handoffThreshold * 0.85 以下）且无待投递首条 Prompt 时才解除已 Handoff 标记；影响范围：防止未投递成功前误复位创建第二个 successor。
    const resetThreshold = Math.floor(handoffThreshold * COMPACT_RESET_RATIO);
    if (agentState.pendingSilentInPlace) {
      const existingIsCold = isColdPendingSilentInPlace(agentState.pendingSilentInPlace);
      if (existingIsCold) {
        // 冷缓存 pending 作用域独立于 300K auto/silent：仅在冷缓存独立开关关闭、用量/武装水位跌破冷阈值，或进入不刷新冷缓存的新回合时清理。
        const coldDisabled = !coldConfig.enabled;
        const droppedBelowCold =
          (usedTokens > 0 && usedTokens < coldConfig.thresholdTokens) ||
          agentState.pendingSilentInPlace.usedTokens < coldConfig.thresholdTokens;
        const movedPastWithoutColdRefresh =
          !idleOnly &&
          effectiveTurnId !== "" &&
          agentState.pendingSilentInPlace.sourceTurnId !== effectiveTurnId &&
          usedTokens < handoffThreshold &&
          !coldEligibleTurn;
        if (coldDisabled || droppedBelowCold || movedPastWithoutColdRefresh) {
          const clearedSilentInPlace = await deps.store.clearPendingSilentInPlace(agent.id);
          await deps.store.clearSilentInterceptReceipt?.(agent.id);
          if (clearedSilentInPlace) {
            agentState = { ...agentState };
            delete agentState.pendingSilentInPlace;
            deps.onSilentHandoffStateChange?.();
            logger.info(
              coldDisabled
                ? `[context-handoff] ${agent.id} 已关闭冷缓存自动交接，已清理残留冷缓存 pendingSilentInPlace`
                : `[context-handoff] ${agent.id} 上下文用量低于冷缓存阈值或已进入新回合 (${usedTokens})，已清理冷缓存待切记录`,
            );
          }
        } else if (agentState.pendingSilentInPlace.coldMinIdleSeconds !== coldConfig.gapSeconds) {
          const targetColdTurnId = agentState.pendingSilentInPlace.sourceTurnId;
          agentState = await deps.store.updateAgentState(agent.id, (prev) =>
            prev.pendingSilentInPlace?.sourceTurnId === targetColdTurnId &&
            isColdPendingSilentInPlace(prev.pendingSilentInPlace)
              ? {
                  ...prev,
                  pendingSilentInPlace: {
                    ...prev.pendingSilentInPlace,
                    coldMinIdleSeconds: coldConfig.gapSeconds,
                  },
                }
              : prev,
          );
          deps.onSilentHandoffStateChange?.();
        }
      } else {
        const silentDisabled = !allowsSilentMainHandoff(currentSettings);
        const droppedBelowReset = usedTokens > 0 && usedTokens < resetThreshold;
        const movedPastTurnBelowThreshold =
          !idleOnly &&
          effectiveTurnId !== "" &&
          agentState.pendingSilentInPlace.sourceTurnId !== effectiveTurnId &&
          usedTokens < handoffThreshold;
        if (silentDisabled || droppedBelowReset || movedPastTurnBelowThreshold) {
          const clearedSilentInPlace = await deps.store.clearPendingSilentInPlace(agent.id);
          if (clearedSilentInPlace) {
            agentState = { ...agentState };
            delete agentState.pendingSilentInPlace;
            deps.onSilentHandoffStateChange?.();
            logger.info(
              silentDisabled
                ? `[context-handoff] ${agent.id} 已关闭主会话静默待切，已清理残留 pendingSilentInPlace`
                : `[context-handoff] ${agent.id} 上下文用量回落或已进入新回合 (${usedTokens})，已清理待静默原地交接`,
            );
          }
        }
      }
    }
    if (agentState.handoffDone && !agentState.pendingInitialPrompt) {
      const droppedEnough =
        (wasCompaction && usedTokens < resetThreshold) ||
        (!wasCompaction && usedTokens > 0 && usedTokens < resetThreshold);
      // 兼容旧版本只写 handoffDone、没有原生切换待办的失败占位。
      if (droppedEnough || (handoffPeer(snapshot.provider) && agentState.lastInPlaceHandoffTurnId &&
          !agentState.handoffTargetAgentId)) {
        agentState = await deps.store.updateAgentState(agent.id, (prev) => ({
          ...prev,
          handoffDone: false,
        }));
        if (!valid()) return;
        logger.info(
          `[context-handoff] ${agent.id} 已重置 Handoff 幂等状态（用量回落或旧切换占位）`,
        );
      }
    }

    // 自动交接跨越提取、创建和投递。每次不可逆操作前复核本轮尾页及实时状态。
    // 手动 Fork 不经过这里，仍可从运行中的子会话分叉。
    let projectedEpoch: string | undefined;
    const sourceReady = async (): Promise<boolean> => {
      if (scheduler.hasPendingRemove(agent.id)) await scheduler.waitForPendingRemove(agent.id);
      if (!valid() || deps.hasActiveModelRouteSwitch?.(agent.id)) return false;
      try {
        const freshResolved = await resolveAgentSnapshotWithFallback(
          deps,
          agent.id,
          (await refreshSource())?.agent,
          logger,
          "sourceReady",
        );
        if (scheduler.hasPendingRemove(agent.id)) await scheduler.waitForPendingRemove(agent.id);
        const fresh = freshResolved.snapshot;
        if (!valid() || !fresh || fresh.id !== agent.id || fresh.archivedAt || fresh.status === "closed" ||
            session.archivedAt || deps.ledgerStore?.isArchived(agent.id)) return false;
        if (fresh.activeTurn || session.activeTurn) {
          defer();
          return false;
        }
        // 复核只读近期条目，纯插件页遮住真实回合时才回退到跨页扫描。
        const page = await session.timeline.refetch({ direction: "tail", limit: 32, projection: "projected" });
        if (!valid() || page.reset || page.staleCursor || (projectedEpoch && page.epoch !== projectedEpoch)) return false;
        let latestId = findLastRealTurnIdInTail(page.entries);
        if (!latestId && page.hasOlder) {
          const latest = await scanLatestRealTurnInTail(session.timeline);
          if (!valid() || latest.epoch !== tailScan.epoch) return false;
          latestId = latest.lastRealTurnId;
        }
        const current = session.current();
        if (session.activeTurn || current?.activeTurn) {
          defer();
          return false;
        }
        return !session.archivedAt && !current?.archivedAt && current?.status !== "closed" &&
          !deps.ledgerStore?.isArchived(agent.id) && !deps.hasActiveModelRouteSwitch?.(agent.id) &&
          latestId === tailScan.lastRealTurnId;
      } catch (err) {
        if (valid() && !isArchivedTimelineError(err)) {
          logger.warn("[context-handoff] 自动交接前无法确认源回合", agent.id, redactSecrets(errorText(err)));
        }
        return false;
      }
    };

    let archivedOldNow = false;
    // 记录本轮是否成功完成接力首条 Prompt 投递（含首次 Handoff 与 pendingInitialPrompt 恢复重投）；业务背景：防止本轮刚完成交接却在同一回合误发 /compact；影响范围：handleAgentTurnAfter 步骤二压缩兜底门控。
    let handoffDeliveredThisTurn = false;
    // 记录本轮是否因竞态归档中止了投递/创建，若是则同步跳过 /compact 兜底；影响范围：竞态中止收口。
    let handoffAbortedDueToArchive = false;

    const maybeAppendMessageHandoffAction = async (): Promise<void> => {
      if (
        idleOnly || !valid() || outcome.kind !== "completed" ||
        wasCompaction ||
        completionErrorKind !== "none" ||
        handoffDeliveredThisTurn ||
        archivedOldNow ||
        handoffAbortedDueToArchive ||
        !currentSettings.showMessageHandoffAction ||
        session.archivedAt ||
        session.current()?.archivedAt ||
        snapshot.archivedAt ||
        deps.ledgerStore?.isArchived(agent.id) ||
        snapshot.status === "closed"
      ) {
        return;
      }
      const assistantEntry = findLastAssistantEntryForTurn(tailScan.matchedEntries, effectiveTurnId);
      if (!assistantEntry || assistantEntry.item.type !== "assistant_message") return;
      const rawUpToSeq =
        typeof assistantEntry.seqEnd === "number" && Number.isFinite(assistantEntry.seqEnd)
          ? assistantEntry.seqEnd
          : assistantEntry.seqStart;
      if (!Number.isInteger(rawUpToSeq) || rawUpToSeq < 0) return;
      const text = typeof assistantEntry.item.text === "string" ? assistantEntry.item.text.trim() : "";
      if (!text) return;

      if (!await canAppendTimeline(session, agent.id, logger, () => !!deps.ledgerStore?.isArchived(agent.id), deps)) return;
      if (!valid()) return;
      const actionData: MessageHandoffActionData = {
        sourceAgentId: agent.id,
        upToSeq: rawUpToSeq,
        turnId: effectiveTurnId,
        preview: redactSecrets(text).slice(0, 120),
      };
      await session.timeline
        .append({
          type: "plugin",
          id: `context-handoff-msg-action-${agent.id}-${effectiveTurnId}`,
          kind: MESSAGE_HANDOFF_ACTION_KIND,
          version: MESSAGE_HANDOFF_ACTION_VERSION,
          data: actionData,
        })
        .catch((err) => {
          if (isArchivedTimelineError(err)) {
            logger.debug?.(`[context-handoff] 跳过已归档/缺失会话 ${agent.id} 的消息级 Handoff 动作卡:`, errorText(err));
            return;
          }
          logger.warn(`[context-handoff] 追加消息级 Handoff 动作卡失败 (${agent.id}):`, errorText(err));
        });
    };

    // 先于 handoffDone 门禁检查「已建 successor 但首条 Prompt 尚未被宿主接受」的待投递状态，复用同一 successorId + messageId 恢复投递；影响范围：双失败与崩溃后旧会话次轮恢复。
    if (agentState.pendingInitialPrompt && !skipPendingRedelivery) {
      try {
        const deliveryResult = await completeInitialPromptDelivery({
          deps,
          oldAgentId: agent.id,
          oldSession: session,
          pending: agentState.pendingInitialPrompt,
          sourceReady, valid,
          paseo,
          logger,
        });
        if (!valid()) return;
        archivedOldNow = deliveryResult.archivedOldNow;
        // 无论重投成功还是因竞态中止，均取消关联的未决重投复核定时器并清理盘中 pending；影响范围：P1-3 防泄露与竞态收敛。
        scheduler.cancelPromptRecovery(agent.id);
        deps.midTurnTracker?.clearPending(agent.id);
        if (deliveryResult.aborted) {
          // 已因原/父/后继归档中止，跳过后续创建与 /compact；影响范围：竞态中止收口。
          handoffAbortedDueToArchive = true;
        } else {
          // 标记本轮已通过恢复重投成功完成 Handoff 交接，供步骤二跳过同轮 /compact 兜底；业务背景：消除恢复重投成功仍误触发压缩；影响范围：本轮步骤二门控。
          handoffDeliveredThisTurn = true;
        }
        // 重投并清除标记后刷新内存中的 agentState，保证后续分支看到最新状态；影响范围：本轮后续判断。
        agentState = await deps.store.getAgentState(agent.id);
        if (!valid()) return;
      } catch (err) {
        if (!valid()) return;
        // 重投仍失败时保留 pendingInitialPrompt 标记与 handoffDone=true，不阻断后续 /compact 兜底；影响范围：失败恢复与压缩兜底。
        logger.error(
          `[context-handoff] ${role} ${agent.id} 重投接力首条 Prompt 失败，将继续检查 /compact 兜底:`,
          errorText(err),
        );
      }
    }

    // 若因归档竞态已中止，直接退出本轮，避免继续执行 Handoff 或 /compact；影响范围：竞态中止收口。
    if (handoffAbortedDueToArchive) return;

    // 防止在 /compact 回合自身再次触发 Handoff 或循环压缩
    if (wasCompaction) return;
    // 若非 /compact 回合且上下文用量缺失或 <= 0，输出脱敏诊断日志并跳过阈值判定；业务背景：避免高上下文回合因 lastUsage 未回传在 daemon.log 零痕迹；影响范围：handleAgentTurnAfter 阈值判定前置门控。
    if (!Number.isFinite(usedTokens) || usedTokens <= 0) {
      await maybeAppendMessageHandoffAction();
      if (!valid()) return;
      // 记录脱敏无用量跳过日志（仅含 agent.id、turnId 与 usedTokens）；业务背景：便于快速排查 provider 未上报 usage 导致的未触发；影响范围：用量缺失诊断日志。
      logger.info(`[context-handoff] ${agent.id} 跳过回合 ${effectiveTurnId}：上下文用量缺失或无效（usedTokens=${usedTokens}）`);
      // 安全退出，不进入 Handoff 与 /compact 阈值判断；业务背景：防止无效用量误算或多余存储查询；影响范围：handleAgentTurnAfter。
      return;
    }

    // 等授权和明确停止不能按“交付完成”写标记，也不应自动恢复执行。
    if (role === "subagent" && outcome.kind === "completed" && usedTokens >= handoffThreshold &&
        WAIT_FOR_USER.test(deliveryText(tailScan.matchedEntries.flatMap(e =>
          e.turnId === effectiveTurnId && e.item.type === "assistant_message" ? [e.item.text] : []).join("\n"))
          .replace(/(?:可选建议|如有需要)[^。！？\n]*/g, ""))) {
      deps.midTurnTracker?.clearPending(agent.id);
      return;
    }
    // 仅针对已正常完成（completed）的子 Agent 增加末轮交付完结门控：若末轮输出已明确任务完结且无未完/接力/暂停信号，跳过无意义的晚到接力与 /compact；业务背景：避免 31 个已交付子 Agent 被建早夭后继；影响范围：子 Agent 末轮门控。
    if (
      role === "subagent" &&
      outcome.kind === "completed" &&
      usedTokens >= handoffThreshold &&
      !agentState.handoffDone &&
      !agentState.pendingInitialPrompt &&
      isSubagentFinalDeliveryCompleted(tailScan.matchedEntries, effectiveTurnId)
    ) {
      await maybeAppendMessageHandoffAction();
      if (!valid()) return;
      // 清理盘中 pending 标记，写出 O(1) subagent_delivered_skip 保护状态（不置 handoffDone，确保后续续问新回合正常重评）。
      deps.midTurnTracker?.clearPending(agent.id);
      await deps.store.writeGuardStatus?.({
        agentId: agent.id,
        status: "subagent_delivered_skip",
        reason: "子会话末轮已明确交付完结，跳过自动交接",
        expiresAtMs: now.getTime() + GUARD_STATUS_SUBAGENT_DELIVERED_SKIP_TTL_MS,
        nowMs: now.getTime(),
      });
      logger.info(
        `[context-handoff] subagent ${agent.id} 末轮已明确交付完结，跳过自动 Handoff（turn=${effectiveTurnId}, usedTokens=${usedTokens}）`,
      );
      return;
    }

    const strategy = role === "main" ? currentSettings.mainHandoffStrategy : currentSettings.subHandoffStrategy;
    const preflightConfiguredTarget =
      role === "subagent"
        ? {
            providerModel: currentSettings.subHandoffProviderModel,
            modeId: currentSettings.subHandoffModeId,
            thinkingOptionId: currentSettings.subHandoffThinkingOptionId,
          }
        : {
            providerModel: currentSettings.mainHandoffProviderModel,
            modeId: currentSettings.mainHandoffModeId,
            thinkingOptionId: currentSettings.mainHandoffThinkingOptionId,
          };
    const currentInPlacePlan =
      strategy !== "new-session"
        ? resolveInPlacePreflightPlan(snapshot, preflightConfiguredTarget, strategy)
        : null;
    if (agentState.inPlaceCircuitBreaker) {
      if (!currentInPlacePlan || agentState.inPlaceCircuitBreaker.signature !== currentInPlacePlan.signature) {
        // 用户已变更 provider/mode/model/settings 或切回新建策略，自动清除历史原地交接熔断标记。
        agentState = await deps.store.updateAgentState(agent.id, (prev) => {
          const { inPlaceCircuitBreaker: _clearedBreaker, ...rest } = prev;
          return rest;
        });
        if (!valid()) return;
        logger.info(`[context-handoff] ${agent.id} 检测到配置变更，已自动清除原地交接熔断标记`);
      }
    }
    // 未确认的原地交接不能在后续高用量回合再触发普通压缩兜底。
    if (agentState.handoffDone && agentState.lastInPlaceHandoffTurnId && !agentState.pendingInitialPrompt &&
        !agentState.handoffTargetAgentId) {
      await maybeAppendMessageHandoffAction();
      return;
    }

    // 一、达到 Handoff 阈值且当前周期未触发过 Handoff（且无未完成待投递）：执行上下文提取、脱敏落盘并创建接力会话
    if (usedTokens >= handoffThreshold && !agentState.handoffDone && !agentState.pendingInitialPrompt) {
      if (currentInPlacePlan && agentState.inPlaceCircuitBreaker?.signature === currentInPlacePlan.signature) {
        deps.midTurnTracker?.clearPending(agent.id);
        logger.info(
          `[context-handoff] ${agent.id} 命中当前配置原地交接确定性失败熔断 (${currentInPlacePlan.signature})，跳过重复触发与红卡刷屏`,
        );
        await maybeAppendMessageHandoffAction();
        return;
      }
      const previousPendingSilentTurnId = agentState.pendingSilentInPlace?.sourceTurnId;
      try {
        if (strategy !== "new-session" && (hasPendingPermissions(session, snapshot) ||
            await deps.store.getPendingArchive(agent.id))) return;
        if (!valid()) return;
        // 若子会话此前曾因交付完结跳过交接，后续续问已进入实际交接流程时立即清理过期 subagent_delivered_skip 状态。
        if (role === "subagent") {
          await deps.store.clearGuardStatus?.(agent.id, ["subagent_delivered_skip"]);
        }
        const workspaceId = snapshot.workspaceId ?? agent.workspaceId ?? null;
        const cwd = snapshot.cwd || agent.cwd;
        const { entries, headEntries, headTrusted, epoch: windowEpoch } = await fetchTimelineWindow(session.timeline);
        if (!valid()) return;
        // 只在同种投影内比较 epoch，整回合扫描与提取窗口可能跨时间线重建。
        projectedEpoch = windowEpoch;

        const extractionInput = {
          agentId: agent.id,
          role,
          // 仅子 Agent 在摘要与 Prompt 中保留 parentAgentId，主控交接即便带历史 parentId 也不透传；影响范围：extractor 模板输出。
          parentAgentId: role === "subagent" ? parentId : null,
          provider: snapshot.provider || agent.provider,
          model: snapshot.model ?? null,
          workspaceId,
          cwd,
          title: snapshot.title ?? agent.title ?? null,
          usedTokens,
          now,
        };

        const extracted = buildExtractedContext(extractionInput, entries, headEntries, { headTrusted });
        const handoffFilePath = await deps.store.writeHandoffTranscript(
          agent.id,
          extracted.transcriptMarkdown,
          now,
        );
        if (!valid()) return;
        // Phase 1 双层快照：同步落盘 48KB 详档并 fail-open 读取 L2 约束账本，一并注入 focused 自动交接 Prompt。
        const fullTranscriptPath = await writeFullTranscriptSafe(
          deps,
          agent.id,
          extracted.fullTranscriptMarkdown,
          now,
          logger,
        );
        if (!valid()) return;
        // 计算本次接力的连续跳数，供 buildHandoffPrompt 注入长链收敛提醒、resolveTargetConfig 阶梯降档与写入标签共用；影响范围：nextHop。
        const nextHop = resolveNextHandoffHop(snapshot);
        const planningReadonly = isPlanningReadonlyAgent(agent, snapshot);
        const constraintLedger = await readLedgerContextSafe(deps, agent.id, logger);
        if (!valid()) return;
        const promptFor = (inPlace: boolean) => buildHandoffPrompt(extractionInput, extracted, handoffFilePath, {
          inPlace,
          mode: "focused",
          fullTranscriptPath,
          constraintLedger,
          nextHop,
          ...(planningReadonly ? { planningReadonly: true } : {}),
        });
        // 传入当前会话 role，确保主控旧标题行首历史角色标签（如 [cr]）被剥离而不透传给新主控；影响范围：Handoff 新会话标题
        const newTitle = buildHandoffTitle(extractionInput.title, extracted.rolePrefix, agent.id, role);

        const configuredTarget =
          role === "subagent"
            ? {
                providerModel: currentSettings.subHandoffProviderModel,
                modeId: currentSettings.subHandoffModeId,
                thinkingOptionId: currentSettings.subHandoffThinkingOptionId,
              }
            : {
                providerModel: currentSettings.mainHandoffProviderModel,
                modeId: currentSettings.mainHandoffModeId,
                thinkingOptionId: currentSettings.mainHandoffThinkingOptionId,
              };

        // 透传角色、原会话标题、接力跳数与可选 Paseo 配置路径，供 resolveTargetConfig 在 [rd]/[fe] 子 Agent 继承路径执行同 Provider 模型对齐与连续接力降档；影响范围：新接力会话模型解析。
        const { config, resolvedProviderModel, modelAlignmentNote } = await resolveTargetConfig(
          paseo,
          snapshot,
          configuredTarget,
          logger,
          // 仅复用原会话时跳过新建后继专用的模型对齐和降档，避免旧接力标签造成配置不匹配。
          strategy === "in-place" || (strategy === "auto" && handoffPeer(snapshot.provider)) ? undefined : {
            role,
            sourceTitle: extractionInput.title,
            paseoConfigPath: deps.paseoConfigPath,
            nextHop,
          },
        );
        if (!valid()) return;

        const labels = copyCarriedLabels(snapshot.labels, { includeParent: role === "subagent" });
        labels["context-handoff.from-agent"] = agent.id;
        // 写入连续接力跳数标签 context-handoff.hop，供下一跳追踪深度并触发思考强度阶梯降档；业务背景：多跳降本防穿仓；影响范围：新接力会话 labels。
        labels[HANDOFF_HOP_LABEL] = String(nextHop);
        // 写入权威角色标签 paseo.session-role（"main" 或 "subagent"），让 session-dock 与护栏共享同一信号；业务背景：防止无前缀子 Agent 自动接力被误判为主控；影响范围：新接力会话 labels。
        labels[SESSION_ROLE_LABEL] = role;
        if (role === "subagent" && parentId) {
          // 同时写入 paseo.parent-agent-id 标签与 parent 参数，保证 Paseo 与 Atrium 均能正确嵌套展示
          labels[PARENT_AGENT_ID_LABEL] = parentId;
        }

        // 在调用 createAgent 前二次 refresh() 核查原会话与父会话是否已被归档/关闭，避免耗时提取期间状态变化仍建出早夭后继；业务背景：根治 6.5s 异步竞态；影响范围：createAgent 前置门控。
        if (strategy !== "new-session" && !await sourceReady()) {
          if (!valid()) return;
          // 清理盘中 pending 并记录中止日志后直接退出；影响范围：防建多余后继。
          deps.midTurnTracker?.clearPending(agent.id);
          logger.info(`[context-handoff] 原会话 ${agent.id} 状态变化，中止自动交接`);
          return;
        }
        // 子 Agent 在建后继前同步二次 refresh() 核查父会话归档/关闭态；影响范围：父会话竞态拦截。
        if (role === "subagent" && parentId) {
          // 获取父会话句柄；影响范围：父会话状态核查。
          const parentSession = paseo.agents.ref(parentId);
          // 若父会话已确认归档/关闭则直接中止建后继；影响范围：防建孤儿子会话。
          if (
            await isSessionInactiveOrArchived(parentSession, false, logger, `父会话 ${parentId}`, {
              deps,
              agentId: parentId,
              stage: "preCreateSuccessor.parent",
            })
          ) {
            // 清理盘中 pending 并记录中止日志后直接退出；影响范围：防建多余后继。
            deps.midTurnTracker?.clearPending(agent.id);
            logger.info(
              `[context-handoff] 建后继前二次校验发现父会话 ${parentId} 已归档或关闭，中止创建子 Agent ${agent.id} 接力会话`,
            );
            return;
          }
        }
        if (!valid()) return;

        const baselineCursor = extractTimelineBaselineCursor(tailScan.epoch, tailScan.matchedEntries);
        const useSilentMainHandoff = shouldUseSilentMainHandoff({
          settings: currentSettings,
          role,
          outcomeKind: outcome.kind,
          isMidTurnTriggered: Boolean(activePendingMidTurn),
          entries,
          tailEntries: tailScan.matchedEntries,
          turnId: effectiveTurnId,
        });
        // 若此前存在待静默原地交接，但本轮转为自动续跑（如 350K 盘中强刹接管或关闭静默开关），立即清理旧待切状态并收起 Pill。
        if (!useSilentMainHandoff && agentState.pendingSilentInPlace) {
          const clearedOld = await deps.store.clearPendingSilentInPlace(agent.id);
          if (clearedOld) {
            agentState = { ...agentState };
            delete agentState.pendingSilentInPlace;
            deps.onSilentHandoffStateChange?.();
          }
        }

        const createSuccessor = async (guard?: () => Promise<boolean>, attempt?: NativeFallback) => {
          if (!await sourceReady() || !valid()) return;
          const verifyOrigin = async (successorId?: string, claimed = false) => {
            if (!attempt || !guard || !valid()) return false;
            const state = await deps.store.getAgentState(agent.id);
            const owner = state.nativeFallback;
            if (claimed || successorId) {
              if (owner?.phase !== (successorId ? "sending" : "creating") || owner.messageId !== attempt.messageId ||
                  owner.serverId !== attempt.serverId || owner.successorId !== successorId) return false;
            } else if (owner) return false;
            if (state.pendingInPlaceSwitch || state.pendingInitialPrompt || state.handoffTargetAgentId !== successorId ||
                state.handoffFilePath !== handoffFilePath ||
                await readFile(handoffFilePath, "utf8") !== extracted.transcriptMarkdown ||
                (fullTranscriptPath && await readFile(fullTranscriptPath, "utf8") !== extracted.fullTranscriptMarkdown)) return false;
            if (role === "subagent" && parentId) {
              const parent = paseo.agents.ref(parentId);
              const queue = await parent.queue?.list();
              const parentSnap = (
                await resolveAgentSnapshotWithFallback(
                  deps,
                  parentId,
                  (await parent.refresh())?.agent,
                  logger,
                  "fallback.verifyOrigin.parent",
                )
              ).snapshot;
              if (switchIdentity(parent, parentId)?.serverId !== attempt.serverId || parentSnap?.id !== parentId ||
                  parentSnap.archivedAt || parentSnap.activeTurn || parent.activeTurn ||
                  parentSnap.status === "closed" || hasPendingPermissions(parent, parentSnap) ||
                  queue?.held !== false || queue.items.length) return false;
            }
            const live = (await resolveAgentSnapshotWithFallback(deps, agent.id, session.current(),
              logger, "fallback.verifyOrigin")).snapshot;
            return !!live && live.id === agent.id && !live.archivedAt && !live.activeTurn &&
              !hasPendingPermissions(live) && !live.labels?.["context-handoff.native-fallback"] &&
              !!sessionIdOf(live) && live.cwd === cwd &&
              (live.workspaceId ?? null) === (workspaceId ?? null) && sessionIdOf(live) === sessionIdOf(snapshot) &&
              (role !== "subagent" || live.parentAgentId === parentId) && !live.lastError &&
              (!live.status || live.status === "idle") && !deps.hasPendingModelRoute?.(agent.id) && await guard() && valid();
          };
          if (attempt) {
            if (!await verifyOrigin()) return;
            // 所有可能抛错的前置核验都在占位之前。占位后才允许一次创建。
            let claimed = false;
            await deps.store.updateAgentState(agent.id, prev => {
              if (!valid() || prev.nativeFallback || prev.handoffTargetAgentId || prev.pendingInitialPrompt ||
                  prev.pendingInPlaceSwitch || prev.pendingInPlaceCompact || prev.pendingSilentInPlace ||
                  prev.lastInPlaceHandoffTurnId !== effectiveTurnId || prev.handoffFilePath !== handoffFilePath) return prev;
              claimed = true;
              return { ...prev, nativeFallback: attempt };
            });
            if (!claimed) return;
            // 写盘让出执行权后再核一次。明确从未调用创建时，仅释放本次未使用的占位。
            let ready = false;
            try {
              ready = await verifyOrigin(undefined, true);
            } finally {
              if (!ready) await deps.store.updateAgentState(agent.id, prev =>
                prev.nativeFallback?.phase === "creating" && prev.nativeFallback.messageId === attempt.messageId &&
                prev.nativeFallback.serverId === attempt.serverId ? { ...prev, nativeFallback: undefined } : prev);
            }
            if (!ready) return;
            labels["context-handoff.native-fallback"] = attempt.messageId;
          }
          const carriedMetadata = copyCarriedMetadata(snapshot.metadata, agent.metadata);
          // 修复 2：先创建不带 prompt 的接力会话，避免首轮完成回调早于待办写入；保留 thinkingOptionId 失败重试语义。影响范围：接力创建与投递顺序。
          const created = await createAgentWithThinkingFallback(
            paseo,
            workspaceId,
            cwd,
            {
              idempotencyKey: `context-handoff-${agent.id}-${effectiveTurnId}`,
              config,
              title: newTitle,
              labels,
              ...(carriedMetadata ? { metadata: carriedMetadata } : {}),
              ...(role === "subagent" && parentId ? { parent: parentId } : {}),
            },
            logger,
            attempt ? async () => false : sourceReady,
          );
          if (attempt) {
            if (!created.id || created.id === agent.id || created.id === parentId || !valid()) return;
            await deps.store.updateAgentState(agent.id, prev => prev.nativeFallback?.messageId === attempt.messageId &&
              prev.nativeFallback.phase === "creating"
              ? { ...prev, nativeFallback: { ...attempt, successorId: created.id, phase: "created" } } : prev);
          }

          // createAgent 返回后（约 6.5s 异步窗口）再次 refresh() 核查原会话与父会话是否已被归档/关闭，若已归档则立即清理新建孤儿会话并中止投递；业务背景：根治 6.5s 异步窗口竞态；影响范围：建后继后置门控。
          if (scheduler.hasPendingRemove(agent.id)) await scheduler.waitForPendingRemove(agent.id);
          const oldInactiveAfterCreate = !valid() || !await sourceReady();
          const parentInactiveAfterCreate =
            !oldInactiveAfterCreate && role === "subagent" && parentId
              ? await isSessionInactiveOrArchived(
                  paseo.agents.ref(parentId),
                  false,
                  logger,
                  `父会话 ${parentId}`,
                  {
                    deps,
                    agentId: parentId,
                    stage: "postCreateSuccessor.parent",
                  },
                )
              : false;
          // 命中任一归档/关闭竞态条件时，不落盘 handoffDone/pendingArchive，直接归档清理新建后继并退出；影响范围：防 22–52s 早夭孤儿。
          const stale = !valid() || (!oldInactiveAfterCreate && guard && !(await guard().catch(error => {
            logger.warn(`[context-handoff] ${agent.id} 创建后复核失败，取消投递`, redactSecrets(errorText(error)));
            return false;
          })));
          if (!valid() || oldInactiveAfterCreate || parentInactiveAfterCreate || stale) {
            if (attempt) return;
            if (valid()) deps.midTurnTracker?.clearPending(agent.id);
            // 立即归档多余孤儿后继会话；影响范围：孤儿会话清理。
            await cleanupAbortedSuccessor({
              deps,
              oldAgentId: agent.id,
              successorId: created.id,
              paseo,
              logger,
              reason: stale ? "原会话已变化，取消交接" : oldInactiveAfterCreate
                ? `建后继后原会话 ${agent.id} 状态变化`
                : `建后继后二次校验发现父会话 ${parentId} 已归档或关闭`,
            });
            return;
          }

          const delayMinutes = attempt ? -1 : currentSettings.archiveDelayMinutes;
          // 仅当对应 archiveOld* 开关开启时应用 archiveDelayMinutes；0=立即归档，>0=successor 首轮后延迟归档，-1=永不自动归档；影响范围：旧会话归档策略与双向通知文案。
          const shouldDelayArchive = archiveOld && delayMinutes > 0;
          const shouldImmediateArchive = archiveOld && delayMinutes === 0;
          const effectiveDelayMinutes = !archiveOld ? -1 : delayMinutes;
          // 预先固定首条 Prompt 的 messageId 与脱敏标题，随原子登记一并落盘，确保崩溃或双失败后按原 ID 幂等重投；影响范围：pendingInitialPrompt 持久化。
          const initialMessageId = `context-handoff-init:${agent.id}:${effectiveTurnId}`;
          const safeSourceTitle = extractionInput.title?.trim()
            ? redactSecrets(extractionInput.title.trim())
            : undefined;
          // 统一记录本次 Handoff 创建时间与源时间线最新游标（与 entries 同源 windowEpoch），供隐患 A/B 执行期精准识别其后新增的 provider_switch；影响范围：P2-2、pendingInitialPrompt 与 pendingArchives。
          const handoffCreatedIso = now.toISOString();
          const createdBaselineCursor =
            entries.length > 0
              ? extractTimelineBaselineCursor(windowEpoch, entries)
              : extractTimelineBaselineCursor(tailScan.epoch, tailScan.matchedEntries);

          // 路径 A1：主会话静默新建后继会话——零空转、不调用 sendPrompt、不写 pendingInitialPrompt，写入双向卡片+上轮回复卡片并预挂上下文附件。
          if (useSilentMainHandoff) {
            const forkContextText = buildForkContextAttachmentText(extractionInput, extracted, handoffFilePath, {
              mode: "focused",
              fullTranscriptPath,
              constraintLedger,
            });
            const shortTargetId = created.id.slice(0, 8) || "handoff";
            const shortSourceId = agent.id.slice(0, 8) || "source";
            const textBytes = Buffer.byteLength(forkContextText, "utf8");
            const sizeLabel = textBytes >= 1024 ? `${(textBytes / 1024).toFixed(1)}KB` : `${textBytes}B`;
            const attachmentItem: PluginAttachmentItem = {
              id: `${FORK_CONTEXT_SOURCE_ID}:${created.id}`,
              identifier: `fork-${shortTargetId}`,
              title: newTitle,
              subtitle: `来自 ${shortSourceId} · ${resolvedProviderModel} · ${sizeLabel}`,
              url: `https://paseo.local/plugins/context-handoff/forks/${encodeURIComponent(created.id)}`,
              text: forkContextText,
              resourceType: "context-handoff-fork-context",
            };
            const silentRecord: PendingSilentNewSessionRecord = {
              successorId: created.id,
              sourceAgentId: agent.id,
              sourceTurnId: effectiveTurnId,
              ...(safeSourceTitle ? { sourceTitle: safeSourceTitle } : {}),
              handoffFilePath,
              fullTranscriptPath,
              resumePrompt: promptFor(false),
              resumeMessageId: initialMessageId,
              attachmentItem,
              createdAt: handoffCreatedIso,
            };

            await deps.store.withArchiveLock(agent.id, async () => {
              if (!valid()) return;
              const pendingRecord: PendingArchiveRecord | null = shouldDelayArchive
                ? {
                    oldAgentId: agent.id,
                    successorId: created.id,
                    delayMinutes,
                    dueAt: null,
                    createdAt: handoffCreatedIso,
                    ...(currentProvider ? { sourceProvider: currentProvider } : {}),
                    ...(createdBaselineCursor ? { baselineCursor: createdBaselineCursor } : {}),
                  }
                : null;
              await deps.store.commitHandoffCreated({
                agentId: agent.id,
                recordUpdater: (prev) => {
                  const { pendingSilentInPlace: _clearedInPlace, pendingInitialPrompt: _clearedPrompt, ...rest } = prev;
                  return {
                    ...rest,
                    handoffDone: true,
                    ...(currentProvider ? { lastProvider: currentProvider } : {}),
                    handoffAt: handoffCreatedIso,
                    handoffTargetAgentId: created.id,
                    handoffTokens: usedTokens,
                    handoffFilePath,
                  };
                },
                pendingArchive: pendingRecord,
                silentNewSession: silentRecord,
              });
              if (!valid()) return;
              scheduler.cancel(agent.id);
            });
            if (!valid()) return;

            recordForkAttachmentCache(deps, {
              targetAgentId: created.id,
              sourceAgentId: agent.id,
              cwd,
              item: attachmentItem,
            });
            scheduler.cancelPromptRecovery(agent.id);
            deps.midTurnTracker?.clearPending(agent.id);

            // 1) 旧会话写入正向交接通知卡片（立即归档前执行，确保不被归档阻塞）。
            if (
              await canAppendTimeline(session, agent.id, logger, () => !!deps.ledgerStore?.isArchived(agent.id)) &&
              valid()
            ) {
              const outgoingNotice: HandoffNoticeData = {
                sourceAgentId: agent.id,
                targetAgentId: created.id,
                targetProviderModel: resolvedProviderModel,
                usedTokens,
                handoffFilePath,
                archivedOld: false,
                createdAt: handoffCreatedIso,
                direction: "outgoing",
                ...(safeSourceTitle ? { sourceTitle: safeSourceTitle } : {}),
                archiveDelayMinutes: effectiveDelayMinutes,
                silentReady: true,
              };
              await session.timeline
                .append({
                  type: "plugin",
                  id: `context-handoff-${agent.id}-${effectiveTurnId}`,
                  kind: HANDOFF_NOTICE_KIND,
                  version: HANDOFF_NOTICE_VERSION,
                  data: outgoingNotice,
                })
                .catch((err) => {
                  if (isArchivedTimelineError(err)) return;
                  logger.warn(`[context-handoff] 追加旧主会话静默交接通知失败:`, errorText(err));
                });
            }

            // 2) 若配置立即归档（delay=0），在此执行并记录真实结果。
            let silentArchivedOldNow = false;
            if (shouldImmediateArchive && valid() && await sourceReady() && valid()) {
              try {
                await session.archive();
                silentArchivedOldNow = true;
              } catch (err) {
                logger.warn(`[context-handoff] 静默交接立即归档旧会话 ${agent.id} 失败:`, errorText(err));
              }
            }

            // 3) 向新会话时间线写入 2 张卡片：反向交接通知卡片（silentReady: true）+ 上一轮回复 Markdown 卡片（若有）。
            const successorSession = paseo.agents.ref(created.id);
            if (
              !scheduler.isDisposed() &&
              await canAppendTimeline(successorSession, created.id, logger, () => !!deps.ledgerStore?.isArchived(created.id)) &&
              !scheduler.isDisposed()
            ) {
              const incomingNotice: HandoffNoticeData = {
                sourceAgentId: agent.id,
                targetAgentId: created.id,
                targetProviderModel: resolvedProviderModel,
                usedTokens,
                handoffFilePath,
                archivedOld: silentArchivedOldNow,
                createdAt: handoffCreatedIso,
                direction: "incoming",
                ...(safeSourceTitle ? { sourceTitle: safeSourceTitle } : {}),
                archiveDelayMinutes: effectiveDelayMinutes,
                silentReady: true,
              };
              await successorSession.timeline
                .append({
                  type: "plugin",
                  id: `context-handoff-from-${agent.id}-${effectiveTurnId}`,
                  kind: HANDOFF_NOTICE_KIND,
                  version: HANDOFF_NOTICE_VERSION,
                  data: incomingNotice,
                })
                .catch((err) => {
                  if (isArchivedTimelineError(err)) return;
                  logger.warn(`[context-handoff] 追加新会话静默反向通知失败:`, errorText(err));
                });

              if (extracted.lastAssistantReply) {
                const prevReplyData = buildPreviousReplyCardData({
                  sourceAgentId: agent.id,
                  sourceTitle: safeSourceTitle,
                  lastAssistantReply: extracted.lastAssistantReply,
                  fullTranscriptPath,
                  createdAt: handoffCreatedIso,
                });
                await successorSession.timeline
                  .append({
                    type: "plugin",
                    id: `context-handoff-prev-reply-${agent.id}-${effectiveTurnId}`,
                    kind: HANDOFF_PREVIOUS_REPLY_KIND,
                    version: HANDOFF_PREVIOUS_REPLY_VERSION,
                    data: prevReplyData,
                  })
                  .catch((err) => {
                    if (isArchivedTimelineError(err)) return;
                    logger.warn(`[context-handoff] 追加新会话上一轮回复卡片失败:`, errorText(err));
                  });
              }
            }

            deps.onSilentHandoffStateChange?.();
            logger.info(
              `[context-handoff] main ${agent.id} (${usedTokens} tokens) 已完成静默新建 Handoff -> ${created.id} (${resolvedProviderModel})`,
            );
            return;
          }

          // 仅主会话标准新建接力携带脱敏且 <=56KB JSON 的上一轮完整回复卡片，供新会话时间线展示且恢复/重投不丢失。
          const previousReplyCard =
            role === "main" && extracted.lastAssistantReply?.text.trim()
              ? buildPreviousReplyCardData({
                  sourceAgentId: agent.id,
                  sourceTitle: safeSourceTitle,
                  lastAssistantReply: extracted.lastAssistantReply,
                  fullTranscriptPath,
                  createdAt: handoffCreatedIso,
                })
              : undefined;

          // 构造投递前待恢复状态，覆盖重投正文与宿主接受后的通知、归档所需的最小信息；影响范围：state.json agents.pendingInitialPrompt。
          const pendingPromptRecord: PendingInitialPromptRecord = {
            successorId: created.id,
            turnId: effectiveTurnId,
            messageId: initialMessageId,
            prompt: promptFor(false),
            role,
            parentId: role === "subagent" ? parentId : null,
            rolePrefix: extracted.rolePrefix,
            resolvedProviderModel,
            // 持久化可选模型对齐摘要，确保崩溃或重投恢复后父会话通知与完成日志仍保留对齐信息；影响范围：PendingInitialPromptRecord。
            ...(modelAlignmentNote ? { modelAlignmentNote } : {}),
            usedTokens,
            handoffFilePath,
            ...(safeSourceTitle ? { sourceTitle: safeSourceTitle } : {}),
            effectiveDelayMinutes,
            // 持久化源 provider 与登记游标基准，供后续原生切换重投兜底校验；影响范围：PendingInitialPromptRecord。
            ...(currentProvider ? { sourceProvider: currentProvider } : {}),
            ...(createdBaselineCursor ? { baselineCursor: createdBaselineCursor } : {}),
            ...(previousReplyCard ? { previousReplyCard } : {}),
            createdAt: handoffCreatedIso,
          };

          // 降级单独占位，不进入普通 new-session 的可恢复重投队列。
          if (attempt) {
            const successor = paseo.agents.ref(created.id);
            let sending = false;
            await deps.store.updateAgentState(agent.id, prev => {
              const current = prev.nativeFallback;
              if (current?.phase !== "created" || current.successorId !== created.id ||
                  current.messageId !== attempt.messageId || prev.handoffTargetAgentId) return prev;
              sending = true;
              return { ...prev, handoffTargetAgentId: created.id, nativeFallback: { ...current, phase: "sending" } };
            });
            if (!sending || !valid()) return;
            const snap = (
              await resolveAgentSnapshotWithFallback(
                deps,
                created.id,
                (await successor.refresh())?.agent,
                logger,
                "fallback.successor",
              )
            ).snapshot;
            const queue = await successor.queue?.list();
            const page = await successor.timeline.refetch({ direction: "tail", limit: 1 });
            const target = parseProviderModel(config.provider);
            if (!snap || snap.id !== created.id || switchIdentity(successor, created.id)?.serverId !== attempt.serverId ||
                snap.labels?.["context-handoff.native-fallback"] !== attempt.messageId ||
                snap.labels["context-handoff.from-agent"] !== agent.id || snap.labels[SESSION_ROLE_LABEL] !== role ||
                snap.cwd !== cwd || (snap.workspaceId ?? null) !== (workspaceId ?? null) ||
                (snap.parentAgentId ?? null) !== pendingPromptRecord.parentId ||
                snap.provider !== target.provider || snap.model !== target.model || !config.modeId ||
                snap.currentModeId !== config.modeId || snap.archivedAt || snap.activeTurn || snap.lastError ||
                (snap.status && snap.status !== "idle") || hasPendingPermissions(snap, successor) ||
                queue?.held !== false || queue.items.length || page.staleCursor || page.reset || page.hasOlder ||
                page.entries.length || !await verifyOrigin(created.id) || successor.activeTurn || successor.archivedAt ||
                hasPendingPermissions(successor, successor.current())) return;
            await successor.send(pendingPromptRecord.prompt + "\n仅继续已授权工作。先核实断点与既有执行结果，不得重放结果未知的外部动作。",
              { messageId: initialMessageId, activeTurnBehavior: "queue" });
            if (!valid()) return;
            await deps.store.updateAgentState(agent.id, prev => prev.nativeFallback?.phase === "sending" &&
              prev.nativeFallback.successorId === created.id
              ? { ...prev, handoffDone: true, nativeFallback: { ...prev.nativeFallback, phase: "sent",
                parentNotice: pendingPromptRecord.parentId ? "pending" : undefined } } : prev);
            await finishPromptDelivery({ deps, oldAgentId: agent.id, oldSession: session, pending: pendingPromptRecord,
              paseo, logger, valid, successorSession: successor, fallback: attempt });
            return;
          }

          // 在同一次 state.json 写入中登记 handoffDone、pendingInitialPrompt 与待归档记录，确保投递首条 prompt 前全部恢复状态已原子落盘；影响范围：state.json 原子落盘。
          await deps.store.withArchiveLock(agent.id, async () => {
            if (!valid()) return;
            const pendingRecord: PendingArchiveRecord | null = shouldDelayArchive
              ? {
                  oldAgentId: agent.id,
                  successorId: created.id,
                  delayMinutes,
                  dueAt: null,
                  createdAt: handoffCreatedIso,
                  // 持久化源 provider 与基准游标，供延迟归档执行期兜底校验是否发生原生切换；影响范围：PendingArchiveRecord。
                  ...(currentProvider ? { sourceProvider: currentProvider } : {}),
                  ...(createdBaselineCursor ? { baselineCursor: createdBaselineCursor } : {}),
                }
              : null;
            await deps.store.commitHandoffCreated({
              agentId: agent.id,
              recordUpdater: (prev) => ({
                ...prev,
                handoffDone: true,
                // 同步固化最近已知有效 provider，保证后续同 agentId 切换可稳定识别；影响范围：state.json agents。
                ...(currentProvider ? { lastProvider: currentProvider } : {}),
                handoffAt: handoffCreatedIso,
                handoffTargetAgentId: created.id,
                handoffTokens: usedTokens,
                handoffFilePath,
                pendingInitialPrompt: pendingPromptRecord,
              }),
              pendingArchive: pendingRecord,
            });
            if (!valid()) return;
            scheduler.cancel(agent.id);
          });

          // 投递首条交接 Prompt；仅在宿主接受后清除 pendingInitialPrompt 并继续通知与立即归档流程，双失败时保留标记以便恢复；影响范围：接力启动与幂等重试。
          await completeInitialPromptDelivery({
            deps,
            oldAgentId: agent.id,
            oldSession: session,
            pending: pendingPromptRecord,
            newlyCreated: true,
            sourceReady, valid,
            paseo,
            logger,
          });
          if (!valid()) return;
          scheduler.cancelPromptRecovery(agent.id);
          deps.midTurnTracker?.clearPending(agent.id);
        };

        if (strategy === "new-session") {
          await createSuccessor();
        } else {
          // 先冻结触发轮次的游标，提取期间插入的消息不能被并入新基线。
          const sentAt = deps.now?.() ?? new Date();
          const pending: PendingInPlaceCompactRecord = {
            sourceTurnId: effectiveTurnId, role, strategy, parentId: extractionInput.parentAgentId,
            compactMessageId: `context-handoff-compact:${agent.id}:${effectiveTurnId}`,
            resumeMessageId: `context-handoff-resume:${agent.id}:${effectiveTurnId}`,
            resumePrompt: promptFor(true), preCompactTokens: usedTokens, handoffThreshold,
            ...(resumeReview?.readCheckpoint ? { readCheckpoint: resumeReview.readCheckpoint } : {}),
            handoffFilePath, resolvedProviderModel, baselineCursor,
            sourceProvider: snapshot.provider, sourceModel: snapshot.model, sourceModeId: snapshot.currentModeId,
            sourceRequestedThinkingOptionId: snapshot.thinkingOptionId ?? null,
            sourceThinkingOptionId: snapshot.effectiveThinkingOptionId ?? snapshot.thinkingOptionId ?? null,
            sentAt: sentAt.toISOString(), deadlineAtMs: sentAt.getTime() + (deps.inPlaceCompactTimeoutMs ?? 120_000),
          };
          deps.midTurnTracker?.clearPending(agent.id);
          const targetProvider = parseProviderModel(config.provider).provider;
          if (targetProvider !== snapshot.provider && !configuredTarget.modeId.trim()) {
            config.modeId = resolveSafeTargetMode(snapshot.provider, snapshot.currentModeId, targetProvider) ?? undefined;
          }
          const sameFamily = Boolean(
            providerFamily(snapshot.provider) && providerFamily(snapshot.provider) === providerFamily(targetProvider),
          );
          if (sameFamily && !configuredTarget.thinkingOptionId.trim()) {
            config.thinkingOptionId = pending.sourceThinkingOptionId ?? undefined;
          }
          // 原地交接跨族且未显式指定思考强度时，不沿用 resolveTargetConfig 的异构继承值，确保与同步预检签名 resolveInPlacePreflightPlan 口径一致（fallback 新建仍沿用原 config）。
          const inPlaceConfig: AgentCreateConfig =
            !sameFamily && targetProvider !== snapshot.provider && !configuredTarget.thinkingOptionId.trim()
              ? { ...config, thinkingOptionId: undefined }
              : config;
          if (useSilentMainHandoff) {
            const silentOutcome = await prepareSilentInPlace(
              deps,
              paseo,
              agent.id,
              pending,
              inPlaceConfig,
              fullTranscriptPath,
            );
            if (silentOutcome === "handled") return;
            if (!valid()) return;
            await createSuccessor(async () => Boolean(await inspectSource(deps, paseo, agent.id, pending)));
          } else {
            if (await startInPlace(deps, paseo, agent.id, pending, inPlaceConfig, createSuccessor)) return;
            if (!valid()) return;
            await createSuccessor(async () => Boolean(await inspectSource(deps, paseo, agent.id, pending)));
          }
        }
        // 成功和竞态中止都到此结束，禁止再对同轮发起兜底压缩。
        return;
      } catch (err) {
        if (!valid()) return;
        // Handoff 失败不阻断后续 /compact 兜底逻辑
        if (strategy !== "new-session") {
          if (previousPendingSilentTurnId) {
            const cleared = await deps.store
              .clearPendingSilentInPlace(agent.id, previousPendingSilentTurnId)
              .catch(() => false);
            await deps.store.clearSilentInterceptReceipt?.(agent.id).catch(() => undefined);
            if (cleared) {
              deps.onSilentHandoffStateChange?.();
            }
          }
          logger.warn(`[context-handoff] ${agent.id} 原会话交接异常，停止本轮自动操作`, redactSecrets(errorText(err)));
          return;
        }
        logger.error(`[context-handoff] ${role} ${agent.id} Handoff 执行失败，将继续检查 /compact 兜底:`, errorText(err));
      }
    }

    // 一点五、主会话 AGY 冷缓存待切通道（低水位于 handoffThreshold 且 >= coldConfig.thresholdTokens）：
    // 独立于 300K auto/silent，保持源 model/mode/thinking，仅走 AGY 同族 native_switch 静默武装，绝不走 compact_resume 或跨族新建。
    if (coldEligibleTurn) {
      const staleColdTurnId =
        agentState.pendingSilentInPlace &&
        isColdPendingSilentInPlace(agentState.pendingSilentInPlace) &&
        agentState.pendingSilentInPlace.sourceTurnId !== effectiveTurnId
          ? agentState.pendingSilentInPlace.sourceTurnId
          : undefined;
      const clearStaleColdPending = async () => {
        if (!staleColdTurnId) return;
        const cleared = await deps.store.clearPendingSilentInPlace(agent.id, staleColdTurnId).catch(() => false);
        await deps.store.clearSilentInterceptReceipt?.(agent.id).catch(() => undefined);
        if (cleared) {
          agentState = { ...agentState };
          delete agentState.pendingSilentInPlace;
          deps.onSilentHandoffStateChange?.();
        }
      };
      const coldPeer = handoffPeer(snapshot.provider);
      const coldModeId = coldPeer ? resolveSafeTargetMode(snapshot.provider, snapshot.currentModeId, coldPeer) : null;
      const coldThinkingOptionId = snapshot.effectiveThinkingOptionId ?? snapshot.thinkingOptionId ?? undefined;
      const coldSignature =
        coldPeer && snapshot.model && coldModeId
          ? buildInPlaceConfigSignature({
              sourceProvider: snapshot.provider,
              sourceModeId: snapshot.currentModeId,
              targetProvider: coldPeer,
              targetModel: snapshot.model,
              targetModeId: coldModeId,
              strategy: "in-place",
              targetThinkingOptionId: coldThinkingOptionId ?? null,
            })
          : null;
      const coldBlocked =
        !coldPeer ||
        !snapshot.model ||
        !coldModeId ||
        hasPendingPermissions(session, snapshot) ||
        Boolean(await deps.store.getPendingArchive(agent.id)) ||
        Boolean(deps.hasActiveModelRouteSwitch?.(agent.id)) ||
        Boolean(coldSignature && agentState.inPlaceCircuitBreaker?.signature === coldSignature);
      if (!valid()) return;
      if (coldBlocked) {
        await clearStaleColdPending();
      } else {
        try {
          const workspaceId = snapshot.workspaceId ?? agent.workspaceId ?? null;
          const cwd = snapshot.cwd || agent.cwd;
          const { entries, headEntries, headTrusted, epoch: windowEpoch } = await fetchTimelineWindow(session.timeline);
          if (!valid()) return;
          projectedEpoch = windowEpoch;

          const extractionInput = {
            agentId: agent.id,
            role: "main" as const,
            parentAgentId: null,
            provider: snapshot.provider || agent.provider,
            model: snapshot.model,
            workspaceId,
            cwd,
            title: snapshot.title ?? agent.title ?? null,
            usedTokens,
            now,
          };
          const extracted = buildExtractedContext(extractionInput, entries, headEntries, { headTrusted });
          const handoffFilePath = await deps.store.writeHandoffTranscript(
            agent.id,
            extracted.transcriptMarkdown,
            now,
          );
          if (!valid()) return;
          const fullTranscriptPath = await writeFullTranscriptSafe(
            deps,
            agent.id,
            extracted.fullTranscriptMarkdown,
            now,
            logger,
          );
          if (!valid()) return;
          const nextHop = resolveNextHandoffHop(snapshot);
          const planningReadonly = isPlanningReadonlyAgent(agent, snapshot);
          const constraintLedger = await readLedgerContextSafe(deps, agent.id, logger);
          if (!valid()) return;
          const resumePrompt = buildHandoffPrompt(extractionInput, extracted, handoffFilePath, {
            inPlace: true,
            mode: "focused",
            fullTranscriptPath,
            constraintLedger,
            nextHop,
            ...(planningReadonly ? { planningReadonly: true } : {}),
          });

          if (!await sourceReady()) {
            if (!valid()) return;
            await clearStaleColdPending();
          } else if (valid()) {
            const baselineCursor = extractTimelineBaselineCursor(tailScan.epoch, tailScan.matchedEntries);
            const sentAt = deps.now?.() ?? new Date();
            const coldResolvedProviderModel = `${coldPeer}/${snapshot.model}`;
            const coldPending: PendingInPlaceCompactRecord = {
              sourceTurnId: effectiveTurnId,
              role: "main",
              strategy: "in-place",
              parentId: null,
              compactMessageId: `context-handoff-compact:${agent.id}:${effectiveTurnId}`,
              resumeMessageId: `context-handoff-resume:${agent.id}:${effectiveTurnId}`,
              resumePrompt,
              preCompactTokens: usedTokens,
              handoffThreshold: coldConfig.thresholdTokens,
              handoffFilePath,
              resolvedProviderModel: coldResolvedProviderModel,
              baselineCursor,
              sourceProvider: snapshot.provider,
              sourceModel: snapshot.model,
              sourceModeId: snapshot.currentModeId,
              sourceRequestedThinkingOptionId: snapshot.thinkingOptionId ?? null,
              sourceThinkingOptionId: snapshot.effectiveThinkingOptionId ?? snapshot.thinkingOptionId ?? null,
              sentAt: sentAt.toISOString(),
              deadlineAtMs: sentAt.getTime() + (deps.inPlaceCompactTimeoutMs ?? 120_000),
            };
            const coldInPlaceConfig: AgentCreateConfig = {
              provider: coldResolvedProviderModel,
              modeId: coldModeId,
              ...(coldThinkingOptionId ? { thinkingOptionId: coldThinkingOptionId } : {}),
            };
            await prepareSilentInPlace(
              deps,
              paseo,
              agent.id,
              coldPending,
              coldInPlaceConfig,
              fullTranscriptPath,
              { coldMinIdleSeconds: coldConfig.gapSeconds },
            );
            if (!valid()) return;
          }
        } catch (err) {
          if (!valid()) return;
          await clearStaleColdPending();
          logger.warn(
            `[context-handoff] ${agent.id} 冷缓存静默原地交接准备异常，已跳过:`,
            redactSecrets(errorText(err)),
          );
        }
      }
    }

    // 二、若旧会话未立即归档、本轮未刚完成 Handoff 投递、非 completed 异常结束回合且未处于有效延迟归档状态，则在达到压缩阈值时触发 /compact 兜底；业务背景：消除 Handoff 成功或待延迟归档旧会话误发 /compact；影响范围：步骤二压缩兜底触发条件。
    let shouldSkipCompactFallback = Boolean(handoffPeer(snapshot.provider)) ||
      archivedOldNow || handoffDeliveredThisTurn || (!idleOnly && outcome.kind !== "completed");
    // 若本轮未立即归档且未刚完成投递，则回读最新持久化状态核对是否已有效排入延迟归档；业务背景：阻止已排入延迟归档的旧会话在后续回合误触发 /compact，同时避免投递双失败仍留有 pendingInitialPrompt 时误拦兜底；影响范围：步骤二压缩兜底门控。
    if (!shouldSkipCompactFallback) {
      // 重读最新会话状态以获取准确的 pendingInitialPrompt 标记；业务背景：区分投递失败与有效待归档；影响范围：步骤二门控判定。
      const latestAgentState = await deps.store.getAgentState(agent.id);
      if (!valid()) return;
      // 查询该旧会话的延迟归档待办记录；业务背景：识别已排入延迟归档的旧会话；影响范围：步骤二门控判定。
      const pendingArchive = await deps.store.getPendingArchive(agent.id);
      if (!valid()) return;
      // 仅当存在待归档记录且首条 Prompt 已被宿主接受（无 pendingInitialPrompt）时，才跳过 /compact 兜底；业务背景：保障投递双失败仍保留压缩兜底；影响范围：步骤二门控判定。
      shouldSkipCompactFallback = Boolean(pendingArchive && !latestAgentState.pendingInitialPrompt);
    }
    // 仅在未命中跳过条件时执行 /compact 兜底，避免对已交接或即将延迟归档的旧会话发起无意义压缩；影响范围：maybeTriggerCompactFallback 调用入口。
    if (!shouldSkipCompactFallback) {
      try {
        await maybeTriggerCompactFallback(
          paseo,
          session,
          agent.id,
          effectiveTurnId,
          usedTokens,
          compactThreshold,
          deps,
          now,
          logger,
        );
      } catch (err) {
        logger.error(`[context-handoff] 发送 /compact 兜底失败 (${agent.id}):`, errorText(err));
      }
    }

    await maybeAppendMessageHandoffAction();
    // 兜底：若任意跳过武装分支后仍残留来自旧回合的冷缓存 pending，立即清理避免复活旧时钟与旧摘要。
    if (!idleOnly && effectiveTurnId) {
      const latestPending = (await deps.store.getAgentState(agent.id)).pendingSilentInPlace;
      if (
        latestPending &&
        isColdPendingSilentInPlace(latestPending) &&
        latestPending.sourceTurnId !== effectiveTurnId
      ) {
        const cleared = await deps.store.clearPendingSilentInPlace(agent.id, latestPending.sourceTurnId);
        await deps.store.clearSilentInterceptReceipt?.(agent.id);
        if (cleared) {
          deps.onSilentHandoffStateChange?.();
          logger.info(
            `[context-handoff] ${agent.id} 回合 ${effectiveTurnId} 未刷新冷缓存待切，已清理旧回合 pendingSilentInPlace (${latestPending.sourceTurnId})`,
          );
        }
      }
    }
  });

  // 释放 withAgentLock 后再推送拦截时间戳快照、回送原会话或派发 Hook 接管的静默原地交接，彻底规避同 agentId 重入死锁。
  try {
    if (hookInterceptIntent.recordedHookNoticeTs) {
      deps.onSilentHandoffStateChange?.();
    }
    if (hookInterceptIntent.replay && valid()) {
      const replay = hookInterceptIntent.replay;
      await replayInterceptedMessagesToSession({
        deps,
        paseo,
        session: replay.session,
        agentId: replay.agentId,
        pending: replay.pending,
        messages: replay.messages,
        reason: replay.reason,
        expectedServerId: replay.expectedServerId,
      });
      return;
    }
    if (hookInterceptIntent.dispatch && valid()) {
      const dispatch = hookInterceptIntent.dispatch;
      let hookNoticeControl: { mode: "suppress" | "manual_verify"; status?: "unconfirmed" | "failed" } | null = null;
      const interceptResult = await executeSilentInPlaceHandoff(
        deps,
        {
          agentId: dispatch.agentId,
          userMessage: dispatch.userMessage,
          expectedTurnId: dispatch.expectedTurnId,
          hookIntercepted: true,
          interceptedAtMs: dispatch.interceptedAtMs,
          expectedServerId: dispatch.expectedServerId,
          onHookNoticeControl: (control) => {
            hookNoticeControl = control;
          },
        },
        paseo,
      );
      if (!interceptResult.ok) {
        logger.warn(
          `[context-handoff] ${agent.id} Hook 接管执行静默原地交接失败 (${interceptResult.code}): ${interceptResult.error}`,
        );
        const noticeControl = hookNoticeControl as
          | { mode: "suppress" | "manual_verify"; status?: "unconfirmed" | "failed" }
          | null;
        if (interceptResult.code !== "archived" && noticeControl?.mode !== "suppress") {
          const pendingNotice = buildPendingNoticeFromSilent(dispatch.pending, now.getTime());
          const reasonDetail = interceptResult.error.trim().replace(/[。！；]+$/, "");
          const latestAfterIntercept = await deps.store.getAgentState(agent.id).catch(() => null);
          const stillArmed = Boolean(
            latestAfterIntercept?.pendingSilentInPlace &&
              latestAfterIntercept.pendingSilentInPlace.sourceTurnId === dispatch.pending.sourceTurnId,
          );
          const noticeStatus = noticeControl?.mode === "manual_verify"
            ? (noticeControl.status ?? "unconfirmed")
            : "failed";
          const noticeText = noticeControl?.mode === "manual_verify"
            ? `${reasonDetail}。已停止本代静默拦截，原消息未自动重放，请人工核实后再决定后续操作。`
            : stillArmed
              ? `${reasonDetail}。上条消息已被拦截未发出，请重发消息或点击输入框底栏「立即切换」。`
              : `${reasonDetail}。已自动解除静默原地切换拦截，请调整权限模式、目标配置或新开会话后继续。`;
          await appendInPlaceNotice(
            deps,
            paseo.agents.ref(agent.id),
            agent.id,
            pendingNotice,
            dispatch.pending.mode,
            noticeStatus,
            noticeText,
          ).catch((err) => {
            logger.warn(
              `[context-handoff] ${agent.id} 追加 Hook 接管失败卡片异常:`,
              redactSecrets(errorText(err)),
            );
          });
        }
      }
      return;
    }
  } finally {
    if (hookInterceptIntent.dispatch) {
      inFlightHookDispatches.get(scheduler)?.delete(agent.id);
    }
  }

  // 仅当确认接力会话首轮为正常 completed（已排除 transient_network / usage_limit / /compact）后，才启动旧会话延迟归档计时。
  if (!valid() || idleOnly) return;
  if (shouldActivateSuccessorArchives) {
    await activatePendingArchivesForSuccessor(deps, agent.id, paseo, now);
  }

  // 若旧会话此前因 activeTurn 延后过已到期的延迟归档，在本轮结束后立即补执行一次归档核对；影响范围：activeTurn 延后收口。
  if (!valid()) return;
  const pendingSelf = await deps.store.getPendingArchive(agent.id);
  if (valid() && pendingSelf && pendingSelf.dueAt !== null && pendingSelf.dueAt <= now.getTime()) {
    await executePendingArchive(deps, agent.id, paseo);
  }
}

// 盘中防穿仓调用 paseo agent stop 的超时上限（10s）；影响范围：defaultMidTurnExecFile。
const MID_TURN_STOP_TIMEOUT_MS = 10_000;

/** 默认无 shell 子进程执行器，供盘中防穿仓调用 paseo agent stop 纯取消回合；影响范围：cancelActiveTurnForMidTurn。 */
async function defaultMidTurnExecFile(
  file: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeout?: number; windowsHide?: boolean },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    nodeExecFile(
      file,
      args,
      {
        encoding: "utf8",
        env: options.env,
        timeout: options.timeout,
        windowsHide: options.windowsHide,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

/**
 * 盘中防穿仓纯取消当前活跃回合（绝不通过 send(..., { activeTurnBehavior: "interrupt" }) 发送新 USER_INPUT）：
 * 1) 优先使用注入的 deps.cancelAgent；
 * 2) 其次使用 session.cancel()（兼容未来 SDK 暴露 cancel）；
 * 3) 默认回退无 shell 调用 `paseo [--home <PASEO_HOME>] agent stop <agentId>`（剥离 PASEO_HOST 防目标冲突）。
 * 业务背景：消除盘中预警触发额外新 Turn 导致 33%-42% 概率 cr=0 冷缓存与 activeTurn 抢跑跳过；影响范围：handleAgentUpdateForMidTurn。
 */
async function cancelActiveTurnForMidTurn(
  deps: HandoffEngineDeps,
  paseo: PaseoServerLike,
  agentId: string,
): Promise<string> {
  if (typeof deps.cancelAgent === "function") {
    await deps.cancelAgent(agentId);
    return "deps.cancelAgent";
  }
  const session = paseo.agents.ref(agentId);
  if (typeof session.cancel === "function") {
    await session.cancel();
    return "session.cancel";
  }
  const env = deps.env ?? process.env;
  const paseoBin = env.PASEO_CLI?.trim() || "paseo";
  const paseoHome = env.PASEO_HOME?.trim();
  const args = paseoHome ? ["--home", paseoHome, "agent", "stop", agentId] : ["agent", "stop", agentId];
  const childEnv: NodeJS.ProcessEnv = { ...env };
  // 若显式走本地 --home，剥离 PASEO_HOST 避免 Paseo CLI 报 TARGET_AMBIGUOUS；影响范围：paseo agent stop。
  if (paseoHome) {
    delete childEnv.PASEO_HOST;
  }
  const execFileFn = deps.execFile ?? defaultMidTurnExecFile;
  await execFileFn(paseoBin, args, {
    env: childEnv,
    timeout: MID_TURN_STOP_TIMEOUT_MS,
    windowsHide: true,
  });
  return "paseo-agent-stop";
}

/**
 * 处理单条 `agent_update` 增量事件以执行盘中防穿仓保护：
 * 当活跃回合 `lastUsage.contextWindowUsedTokens >= handoffTokens * 1.1`（非辅助/未归档/未 handoffDone）时，
 * 按 `agentId + turnKey` 严格去重防抖，登记 pending mid-turn 标记并发送单次优雅让出回合信号（禁止死循环重复中断）。
 * 业务背景：弥补 PluginHookEvents 无实时工具后 usage 事件的空白，避免单回合工具调用撑爆上下文；影响范围：startMidTurnProtection。
 */
async function wakeInPlaceReviewIfNeeded(
  deps: HandoffEngineDeps,
  paseo: PaseoServerLike,
  id: string,
  effectiveUpdate: PaseoAgentUpdateLike,
): Promise<boolean> {
  const scheduler = getScheduler(deps);
  if (!scheduler.hasInPlace(id)) return false;
  // 带外 /compact 没有普通回合，使用实时更新唤醒；刷新可能再次触发更新，锁内复核并去重。
  if (scheduler.pauseInPlaceTimer(id)) {
    await reviewPendingSwitch(deps, paseo, id, effectiveUpdate);
  }
  return true;
}

/** 核验屏障外在防重入保护下唤醒 deferred 空闲补检（严格守卫活跃回合、归档/关闭、待批权限与并发交接）。 */
async function wakeDeferredIdleRecheckIfNeeded(
  deps: HandoffEngineDeps,
  paseo: PaseoServerLike,
  id: string,
  snapshot: AgentSnapshotLike,
): Promise<void> {
  if (
    snapshot.activeTurn ||
    (snapshot.status && snapshot.status !== "idle") ||
    snapshot.archivedAt ||
    snapshot.status === "closed" ||
    hasPendingPermissions(snapshot) ||
    deps.ledgerStore?.isArchived(id)
  ) {
    return;
  }
  const scheduler = getScheduler(deps);
  const deferred = scheduler.getDeferredActiveTurnCheck(id);
  if (
    !deferred ||
    scheduler.isDisposed() ||
    scheduler.hasInPlace(id) ||
    deps.hasActiveModelRouteSwitch?.(id) ||
    !scheduler.tryAcquireIdleRecheck(id)
  ) {
    return;
  }
  try {
    await runAgentTurnAfter(deps, deferred.event, paseo, "idle_deferred");
  } finally {
    scheduler.releaseIdleRecheck(id);
  }
}

export async function handleAgentUpdateForMidTurn(
  deps: HandoffEngineDeps,
  update: PaseoAgentUpdateLike,
  paseo: PaseoServerLike,
  tracker: MidTurnHandoffTracker,
): Promise<boolean> {
  const scheduler = getScheduler(deps);
  if (scheduler.isDisposed()) return false;
  const logger = deps.logger ?? console;
  const id = update.kind === "remove" ? update.agentId : update.agent?.id;
  if (id) scheduler.noteAgentEvent(id);
  // 只有实时 upsert 显式清空归档时间才解除墓碑，迟到的 turn.after 不能复活账本。
  if (update.kind === "upsert" && update.agent?.archivedAt === null && update.agent.status !== "closed") {
    deps.ledgerStore?.unmarkArchived(update.agent.id);
  }
  if (update.kind === "remove") {
    if (!id) return false;
    // 无权威 projectless_workspaces 客户端或已标记归档时，立即 fail-closed 清理周期。
    if (deps.ledgerStore?.isArchived(id) || typeof deps.fetchSwitchAgent !== "function") {
      const reason = deps.ledgerStore?.isArchived(id) ? "remove_already_archived" : "remove_no_authoritative_client";
      const cycleEpoch = scheduler.getCycleEpoch(id);
      tracker.clearPending(id);
      scheduler.clearActiveTurnState(id, reason);
      if (cycleEpoch !== null) {
        logger.info(`[context-handoff] ${id} 收到 remove 已清理周期（cycleEpoch=${cycleEpoch}, reason=${reason}）`);
      }
      await wakeInPlaceReviewIfNeeded(deps, paseo, id, update);
      return false;
    }
    // Paseo 0.22.x 宿主未声明 projectless_workspaces 时会将无项目 upsert 兼容成 remove；
    // 核验屏障仅覆盖权威拉取与同步状态落定，释放后再于屏障外执行持锁复核，防止复核期间新 remove 被吞掉。
    const outcome = await scheduler.verifyRemoveUpdate(
      id,
      async (): Promise<RemoveVerificationOutcome> => {
        try {
          const fetched = await deps.fetchSwitchAgent!(id);
          if (deps.ledgerStore?.isArchived(id)) {
            return { status: "invalid", reason: "remove_confirmed_ledger_archived" };
          }
          if (!fetched || fetched.id !== id) {
            return { status: "invalid", reason: "remove_confirmed_missing" };
          }
          if (fetched.archivedAt) {
            return { status: "invalid", reason: "remove_confirmed_archived" };
          }
          if (fetched.status === "closed") {
            return { status: "invalid", reason: "remove_confirmed_closed" };
          }
          return { status: "alive", agent: fetched };
        } catch (err) {
          return { status: "invalid", reason: "remove_verify_error", errorCode: extractSafeErrorCode(err) };
        }
      },
      (settled) => {
        if (settled.status === "alive") {
          const cycleEpoch = scheduler.getCycleEpoch(id);
          if (!settled.agent.activeTurn && (!settled.agent.status || settled.agent.status === "idle")) {
            scheduler.observeIdle(id);
          }
          logger.debug?.(
            `[context-handoff] ${id} 忽略未核实兼容 remove（cycleEpoch=${cycleEpoch ?? "none"}, reason=compat_remove_verified_alive, status=${settled.agent.status ?? "unknown"}, activeTurn=${Boolean(settled.agent.activeTurn)}）`,
          );
          return;
        }
        const cycleEpoch = scheduler.getCycleEpoch(id);
        tracker.clearPending(id);
        scheduler.clearActiveTurnState(id, settled.reason);
        if (settled.reason.startsWith("remove_confirmed_")) {
          logger.info(
            `[context-handoff] ${id} 权威核验确认 remove 生效并清理周期（cycleEpoch=${cycleEpoch ?? "none"}, reason=${settled.reason}）`,
          );
        } else {
          logger.info(
            `[context-handoff] ${id} remove 权威核验未完成，保守清理周期（cycleEpoch=${cycleEpoch ?? "none"}, reason=${settled.reason}${settled.errorCode ? `, errorCode=${settled.errorCode}` : ""}）`,
          );
        }
      },
    );
    if (!outcome) return false;
    if (outcome.status === "invalid") {
      await wakeInPlaceReviewIfNeeded(deps, paseo, id, update);
      return false;
    }
    if (await wakeInPlaceReviewIfNeeded(deps, paseo, id, { kind: "upsert", agent: outcome.agent })) {
      return false;
    }
    await wakeDeferredIdleRecheckIfNeeded(deps, paseo, id, outcome.agent);
    return false;
  }
  if (id && (update.agent?.archivedAt || update.agent?.status === "closed")) {
    const reason = update.agent?.archivedAt ? "upsert_archived" : "upsert_closed";
    tracker.clearPending(id);
    scheduler.clearActiveTurnState(id, reason);
  } else if (id) {
    scheduler.supersedePendingRemoveWithLive(id);
  }
  if (id && await wakeInPlaceReviewIfNeeded(deps, paseo, id, update)) {
    return false;
  }
  // 仅处理携带完整快照且处于活跃回合（activeTurn 非空）且未归档的会话；影响范围：盘中前置过滤。
  const snapshot = update.agent;
  if (!snapshot || snapshot.archivedAt || snapshot.status === "closed") return false;
  // 若用户已手动原生切换 provider（已提交的新 provider 快照到达且非插件自身原地切换中），立即清理旧 provider 残留的 pendingSilentInPlace、marker 与 receipt。
  const liveUpdateProvider = normalizeProviderId(snapshot.provider);
  if (liveUpdateProvider) {
    const existingState = await deps.store.getAgentState(snapshot.id);
    if (
      existingState.pendingSilentInPlace &&
      !existingState.pendingInPlaceSwitch &&
      !getScheduler(deps).hasInPlace(snapshot.id) &&
      liveUpdateProvider !== normalizeProviderId(existingState.pendingSilentInPlace.sourceProvider)
    ) {
      await deps.store.withAgentLock(snapshot.id, async () => {
        const lockedState = await deps.store.getAgentState(snapshot.id);
        if (
          !lockedState.pendingSilentInPlace ||
          lockedState.pendingInPlaceSwitch ||
          getScheduler(deps).hasInPlace(snapshot.id)
        ) {
          return;
        }
        const prevSourceProvider = lockedState.pendingSilentInPlace.sourceProvider;
        if (liveUpdateProvider === normalizeProviderId(prevSourceProvider)) return;
        const cleared = await deps.store.clearPendingSilentInPlace(
          snapshot.id,
          lockedState.pendingSilentInPlace.sourceTurnId,
        );
        await deps.store.clearSilentInterceptReceipt?.(snapshot.id);
        if (cleared) {
          deps.onSilentHandoffStateChange?.();
          (deps.logger ?? console).info(
            `[context-handoff] agent_update 检测到 ${snapshot.id} 已手动切换 provider (${prevSourceProvider} -> ${liveUpdateProvider})，已清理过期 pendingSilentInPlace`,
          );
        }
      });
    }
  }
  if (!snapshot.activeTurn) {
    // 若此前因真实在途新回合登记了待补检标记，且当前快照已回到空闲态（无 activeTurn、无待批权限且未归档），则在防重入保护下补检一次高水位。
    if (
      (!snapshot.status || snapshot.status === "idle") &&
      !deps.ledgerStore?.isArchived(snapshot.id)
    ) {
      getScheduler(deps).observeIdle(snapshot.id);
      await wakeDeferredIdleRecheckIfNeeded(deps, paseo, snapshot.id, snapshot);
    }
    return false;
  }
  // 提取当前实时上下文用量，缺失或非正数直接忽略；影响范围：用量门控。
  const usedTokens = snapshot.lastUsage?.contextWindowUsedTokens ?? 0;
  if (!Number.isFinite(usedTokens) || usedTokens <= 0) return false;

  // 构造用于辅助会话识别的最小 HookAgent 视图并过滤后台/Insight/Handoff writer 等辅助会话；影响范围：防误伤辅助会话。
  const parentId = resolveParentAgentId({ id: snapshot.id, parentAgentId: null }, snapshot);
  const hookAgentView: TurnAfterEvent["agent"] = {
    id: snapshot.id,
    workspaceId: snapshot.workspaceId ?? null,
    parentAgentId: parentId,
    provider: snapshot.provider,
    cwd: snapshot.cwd,
    title: snapshot.title,
    background: Boolean(snapshot.background),
    metadata: snapshot.metadata ? { ...snapshot.metadata } : {},
    ...(snapshot.labels ? { labels: snapshot.labels } : {}),
  };
  // 过滤内部辅助会话；影响范围：防套娃中断。
  if (isIgnoredHelperAgent(hookAgentView, snapshot)) {
    const nowMs = deps.now ? deps.now().getTime() : Date.now();
    await deps.store.writeGuardStatus?.({
      agentId: snapshot.id,
      status: "ignored_helper",
      reason: "内部或后台辅助会话，跳过自动交接",
      expiresAtMs: nowMs + GUARD_STATUS_IGNORED_HELPER_TTL_MS,
      nowMs,
    });
    return false;
  }

  // 从 activeTurn 提取 turnId / startedAt 构造严格去重键；影响范围：按 agentId+turn 去重防抖。
  const activeTurnObj =
    typeof snapshot.activeTurn === "object"
      ? (snapshot.activeTurn as { turnId?: unknown; startedAt?: unknown })
      : null;
  // 提取真实 turnId（若存在）；影响范围：turnKey 与 pending 记录。
  const activeTurnId =
    typeof activeTurnObj?.turnId === "string" && activeTurnObj.turnId.trim() ? activeTurnObj.turnId.trim() : null;
  // 构造稳定去重键（优先 turnId，次选 startedAt，再次回退 active）；影响范围：triggeredTurnKeys。
  const turnKey =
    activeTurnId ??
    (typeof activeTurnObj?.startedAt === "string" && activeTurnObj.startedAt.trim()
      ? activeTurnObj.startedAt.trim()
      : "active");

  // 同步执行并发锁、回合去重与会话防循环中断门控（先于任意 await 避免并发流事件竞态双发）；影响范围：严禁重复中断。
  if (
    tracker.isInFlight(snapshot.id) ||
    tracker.hasTriggered(snapshot.id, turnKey) ||
    tracker.hasPending(snapshot.id)
  ) {
    return false;
  }

  // 占锁开始异步阈值判定与信号发送；影响范围：并发安全。
  tracker.markInFlight(snapshot.id);
  try {
    // 读取插件最新配置并叠加 AGENT_CTX_* 环境变量覆盖；影响范围：实时阈值对齐。
    const storedSettings = await deps.getSettings();
    const { settings: currentSettings } = resolveEffectiveSettings(
      storedSettings,
      deps.env,
      deps.thresholdEnvFile,
    );
    // 插件总开关关闭时不触发盘中中断；影响范围：enabled 门控。
    if (!currentSettings.enabled) return false;

    // 解析角色与对应 Handoff 阈值，计算 1.1x 盘中防穿仓触发水位；影响范围：midTurnThreshold。
    const role = resolveSessionRole(hookAgentView, snapshot, parentId);
    const handoffThreshold =
      role === "subagent" ? currentSettings.subHandoffTokens : currentSettings.mainHandoffTokens;
    const midTurnThreshold = handoffThreshold * MID_TURN_OVERFLOW_MULTIPLIER;
    // 未达 1.1x 盘中防穿仓门槛时不干预当前回合；影响范围：正常回合零打扰。
    if (usedTokens < midTurnThreshold) return false;

    // 核查持久化状态：若本周期已 Handoff 或尚有待投递的首条 Prompt，不再重复中断；影响范围：handoffDone 幂等门控。
    const agentState = await deps.store.getAgentState(snapshot.id);
    if (agentState.handoffDone || agentState.pendingInitialPrompt || agentState.pendingInPlaceSwitch ||
        deps.hasActiveModelRouteSwitch?.(snapshot.id) || getScheduler(deps).hasInPlace(snapshot.id)) return false;

    // 发出盘中强停前核验原地交接确定性失败熔断与安全模式映射，彻底打破 0.4s 反复强杀死循环。
    const midTurnStrategy =
      role === "main" ? currentSettings.mainHandoffStrategy : currentSettings.subHandoffStrategy;
    if (midTurnStrategy !== "new-session") {
      const midTurnConfiguredTarget =
        role === "subagent"
          ? {
              providerModel: currentSettings.subHandoffProviderModel,
              modeId: currentSettings.subHandoffModeId,
              thinkingOptionId: currentSettings.subHandoffThinkingOptionId,
            }
          : {
              providerModel: currentSettings.mainHandoffProviderModel,
              modeId: currentSettings.mainHandoffModeId,
              thinkingOptionId: currentSettings.mainHandoffThinkingOptionId,
            };
      const inPlacePlan = resolveInPlacePreflightPlan(snapshot, midTurnConfiguredTarget, midTurnStrategy);
      if (agentState.inPlaceCircuitBreaker?.signature === inPlacePlan.signature) {
        logger.debug?.(
          `[context-handoff] 盘中防穿仓跳过强停 (${snapshot.id})：已命中当前配置确定性失败熔断 (${inPlacePlan.signature})`,
        );
        return false;
      }
      if (inPlacePlan.willUseNativeSwitch && inPlacePlan.modeDeterministicallyBlocked) {
        logger.info(
          `[context-handoff] 盘中防穿仓跳过强停 (${snapshot.id})：源模式 ${snapshot.currentModeId ?? "null"} -> 目标 ${inPlacePlan.targetProvider} 不满足安全权限映射，避免盲目中断`,
        );
        return false;
      }
    }

    // 在发出中断前先行写入回合去重与挂起 pending 标记，防止异步中断过程中紧随其后的 update 再次触发；影响范围：去重与防死循环。
    const now = deps.now ? deps.now() : new Date();
    tracker.markTriggered(snapshot.id, turnKey);
    tracker.setPending(snapshot.id, {
      turnKey,
      turnId: activeTurnId,
      usedTokens,
      handoffThreshold,
      requestedAtMs: now.getTime(),
    });

    // 纯取消当前活跃回合（不发新 USER_INPUT，消除 33%-42% cr=0 冷缓存惩罚与 activeTurn 抢跑）；由随后到来的 agent.turn.after(canceled) 承接自动 Handoff；影响范围：handleAgentUpdateForMidTurn。
    const cancelMethod = await cancelActiveTurnForMidTurn(deps, paseo, snapshot.id);
    logger.info(
      `[context-handoff] 盘中防穿仓触发：${role} ${snapshot.id} (turn=${turnKey}, usedTokens=${usedTokens} >= ${Math.ceil(midTurnThreshold)})，已通过 ${cancelMethod} 纯取消当前回合`,
    );
    return true;
  } catch (error) {
    // 发送优雅中断信号失败时清除 pending 标记（保留 turnKey 已触发标记防止立即重试风暴）并打告警；影响范围：fail-open 降级。
    tracker.clearPending(snapshot.id);
    logger.warn(`[context-handoff] 盘中防穿仓发送中断信号失败 (${snapshot.id}):`, errorText(error));
    return false;
  } finally {
    // 无论成功或失败均释放并发检查锁；影响范围：inFlightAgents。
    tracker.clearInFlight(snapshot.id);
  }
}

/**
 * 挂载 `@getpaseo/client` 的 `paseo.agents.subscribe` 盘中实时用量监听；
 * 若运行态 Paseo 对象未提供 `agents.subscribe`，安全降级为空操作（fail-open）并返回空清理函数。
 * 业务背景：在活跃回合中提前拦截上下文穿仓；影响范围：index.server.ts 生命周期挂载。
 */
export function startMidTurnProtection(deps: HandoffEngineDeps, paseo: PaseoServerLike): () => void {
  // 检查运行态是否提供 paseo.agents.subscribe；缺失时安全降级 fail-open；影响范围：兼容性与单测隔离。
  if (typeof paseo.agents?.subscribe !== "function") {
    // 返回空清理函数保持调用契约统一；影响范围：fail-open 降级。
    return () => undefined;
  }
  // 优先复用 deps.midTurnTracker 以保证与 handleAgentTurnAfter 共享同一状态视图；影响范围：pending 标记协同。
  const tracker = deps.midTurnTracker ?? new MidTurnHandoffTracker();
  const logger = deps.logger ?? console;
  // 标记是否已卸载，避免卸载后异步拿到 list({ subscribe: {} }) 句柄发生泄漏；影响范围：生命周期清理。
  let disposed = false;
  // 保存 list({ subscribe: {} }) 返回的 daemon 订阅释放函数（若有）；影响范围：卸载清理。
  let releaseListSubscription: (() => Promise<unknown>) | null = null;

  // 注册本地 agent_update 事件监听，在活跃回合实时检查 lastUsage 超限；影响范围：盘中防穿仓入口。
  const unsubscribeAgentUpdates = paseo.agents.subscribe((update) => {
    // 卸载后不再响应残留回调；影响范围：清理安全。
    if (disposed) return;
    // 异步执行盘中判定并捕获未处理异常，绝不拖垮事件总线；影响范围：事件监听稳定性。
    void handleAgentUpdateForMidTurn(deps, update, paseo, tracker).catch((err) => {
      // 输出脱敏告警便于定位订阅异常；影响范围：诊断日志。
      logger.warn("[context-handoff] 处理盘中 agent_update 异常:", errorText(err));
    });
  });

  // 按 @getpaseo/client 契约调用 list({ subscribe: {} }) 启动 daemon 增量推送流（缺失或失败时 fail-open）；影响范围：真实宿主环境事件送达。
  if (typeof paseo.agents.list === "function") {
    void Promise.resolve(paseo.agents.list({ subscribe: {} }))
      .then((res) => {
        // 提取 OwnedSubscription.release 句柄以便插件卸载时一并释放；影响范围：资源释放。
        const sub = (res as { subscription?: { release?: () => Promise<unknown> } } | null)?.subscription;
        if (sub && typeof sub.release === "function") {
          // 若在等待 ready 期间已经卸载，则立刻释放刚建好的订阅；影响范围：防泄漏。
          if (disposed) {
            void sub.release().catch(() => undefined);
          } else {
            // 暂存释放回调供插件停机时调用；影响范围：cleanup。
            releaseListSubscription = () => sub.release!();
          }
        }
      })
      .catch((err) => {
        // 激活列表订阅失败仅打告警，仍保留本地 subscribe 监听不阻断主流程；影响范围：fail-open 降级。
        logger.warn("[context-handoff] 激活 agents.list({ subscribe: {} }) 失败，盘中订阅将安全降级:", errorText(err));
      });
  }

  // 返回幂等卸载清理函数，断开本地监听与 daemon 列表订阅；影响范围：index.server.ts 卸载回调。
  return () => {
    // 防止重复清理；影响范围：幂等清理。
    if (disposed) return;
    disposed = true;
    // 取消本地 agent_update 监听器；影响范围：listener 清理。
    unsubscribeAgentUpdates();
    // 释放 daemon observeAgents 订阅（若已建立）；影响范围：订阅释放。
    if (releaseListSubscription) {
      void releaseListSubscription().catch(() => undefined);
      releaseListSubscription = null;
    }
  };
}

/** 兼容提取 Paseo agents.list 返回条目中的 AgentSnapshotLike（支持 { agent } 与扁平快照）。 */
function unwrapAgentListEntry(raw: unknown): AgentSnapshotLike | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as { agent?: unknown; id?: unknown };
  if (candidate.agent && typeof candidate.agent === "object" && typeof (candidate.agent as { id?: unknown }).id === "string") {
    return candidate.agent as AgentSnapshotLike;
  }
  if (typeof candidate.id === "string") {
    return candidate as unknown as AgentSnapshotLike;
  }
  return null;
}

function toHandoffSessionSummary(
  snap: AgentSnapshotLike,
  includeSubagents: boolean,
): HandoffSessionSummary | null {
  if (snap.archivedAt || snap.status === "closed") return null;
  const hookAgentLike: TurnAfterEvent["agent"] = {
    id: snap.id,
    workspaceId: snap.workspaceId ?? null,
    parentAgentId: snap.parentAgentId ?? null,
    provider: snap.provider,
    cwd: snap.cwd,
    title: snap.title ?? null,
    background: Boolean(snap.background),
    metadata: (snap.metadata ?? {}) as Record<string, JsonValue>,
    ...(snap.labels ? { labels: snap.labels } : {}),
  };
  if (isIgnoredHelperAgent(hookAgentLike, snap)) return null;
  const parentId = resolveParentAgentId(hookAgentLike, snap);
  const role = resolveSessionRole(hookAgentLike, snap, parentId);
  if (!includeSubagents && role === "subagent") return null;
  return {
    id: snap.id,
    title: snap.title ?? null,
    provider: snap.provider,
    model: snap.model ?? null,
    role,
    workspaceId: snap.workspaceId ?? null,
    cwd: snap.cwd,
    usedTokens: snap.lastUsage?.contextWindowUsedTokens ?? 0,
    maxTokens: snap.lastUsage?.contextWindowMaxTokens ?? null,
    updatedAt: typeof snap.updatedAt === "string" ? snap.updatedAt : "",
    status: snap.status ?? null,
    tailSeq: null,
    isActive: Boolean(snap.activeTurn) || snap.status === "running",
  };
}

/** 列出当前可用于手动 Handoff 的非归档活跃会话列表（按更新时间倒序；支持 includeAgentId 补充拉取超百名录外的活跃会话）。 */
export async function listHandoffSessions(
  deps: HandoffEngineDeps,
  input: { includeSubagents?: boolean; includeAgentId?: string },
  paseo: PaseoServerLike,
): Promise<{ sessions: HandoffSessionSummary[] }> {
  const logger = deps.logger ?? console;
  const includeSubagents = input.includeSubagents !== false;
  const sessions: HandoffSessionSummary[] = [];
  const seenIds = new Set<string>();

  if (typeof paseo.agents.list === "function") {
    let entries: unknown[] = [];
    try {
      const res = (await paseo.agents.list({ limit: 100 })) as { entries?: unknown[] } | null;
      if (Array.isArray(res?.entries)) {
        entries = res.entries;
      }
    } catch (err) {
      logger.warn("[context-handoff] 获取手动 Handoff 会话列表失败:", errorText(err));
      return { sessions: [] };
    }

    for (const raw of entries) {
      const snap = unwrapAgentListEntry(raw);
      if (!snap) continue;
      const summary = toHandoffSessionSummary(snap, includeSubagents);
      if (!summary || seenIds.has(summary.id)) continue;
      seenIds.add(summary.id);
      sessions.push(summary);
    }
  }

  const extraId = input.includeAgentId?.trim();
  if (extraId && !seenIds.has(extraId) && typeof paseo.agents.ref === "function") {
    try {
      const extraRef = paseo.agents.ref(extraId);
      const refreshed = await extraRef.refresh().catch(() => null);
      const snap = refreshed?.agent ?? extraRef.current();
      if (snap) {
        const summary = toHandoffSessionSummary(snap, includeSubagents);
        if (summary) {
          seenIds.add(summary.id);
          sessions.push(summary);
        }
      }
    } catch (err) {
      logger.warn(`[context-handoff] 补充拉取指定源会话 ${extraId} 失败:`, errorText(err));
    }
  }

  sessions.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  return { sessions };
}

/** 在 avoidSourceAgent 开启时选取与源会话异构且可用的目标 provider/model。 */
async function resolveHeterogeneousTarget(
  paseo: PaseoServerLike,
  sourceProvider: string,
  logger: Pick<Console, "info" | "warn" | "error">,
): Promise<string | null> {
  const sourceNorm = normalizeProviderId(sourceProvider);
  if (!paseo.providers?.listAvailable) {
    return null;
  }
  try {
    const availableRes = await paseo.providers.listAvailable();
    const candidate = (availableRes.providers ?? []).find(
      (entry) => entry.available && normalizeProviderId(entry.provider) !== sourceNorm,
    );
    if (!candidate) return null;
    if (paseo.providers.listModels) {
      try {
        const modelsRes = await paseo.providers.listModels(candidate.provider);
        const selectable = (modelsRes.models ?? []).filter((m) => m.isSelectable !== false);
        const preferred = selectable.find((m) => m.isDefault) ?? selectable[0];
        if (preferred?.id) {
          return `${candidate.provider}/${preferred.id}`;
        }
      } catch (err) {
        logger.warn(`[context-handoff] 查询异构 provider (${candidate.provider}) 模型失败，回退默认:`, errorText(err));
      }
    }
    return candidate.provider;
  } catch (err) {
    logger.warn("[context-handoff] 查询可用 provider 列表失败:", errorText(err));
    return null;
  }
}

async function isCreatedAgentArchived(
  paseo: PaseoServerLike,
  created: AgentCreateResultLike,
): Promise<boolean> {
  if (created.archivedAt || created.status === "closed") {
    return true;
  }
  if (typeof paseo.agents?.ref !== "function") {
    return false;
  }
  try {
    const ref = paseo.agents.ref(created.id);
    if (ref.archivedAt) {
      return true;
    }
    const cur = ref.current?.();
    if (cur && cur.id === created.id && (cur.archivedAt || cur.status === "closed")) {
      return true;
    }
    if (typeof ref.refresh === "function") {
      const refreshed = await ref.refresh().catch(() => null);
      const agent = refreshed?.agent;
      if (agent && agent.id === created.id && (agent.archivedAt || agent.status === "closed")) {
        return true;
      }
    }
  } catch {
    // 忽略探测异常，交由后续流程继续
  }
  return false;
}

async function cleanupManualOrphanSuccessor(
  paseo: PaseoServerLike,
  successorId: string,
  logger: Pick<Console, "info" | "warn" | "error">,
  reason: string,
): Promise<void> {
  try {
    const successorSession = paseo.agents.ref(successorId);
    const succSnap = await successorSession.refresh().catch(() => null);
    if (!succSnap?.agent?.archivedAt && !successorSession.archivedAt) {
      await successorSession.archive();
    }
    logger.info(`[context-handoff] ${reason}，已清理孤儿手动接力会话 ${successorId}`);
  } catch (err) {
    logger.warn(`[context-handoff] 清理孤儿手动接力会话 ${successorId} 失败:`, errorText(err));
  }
}

/** 计算手动交接源会话尾页真实非插件最大序号（忽略 item.type === "plugin" 条目），供入口与阶段复核共用；影响范围：triggerManualHandoff expectedTailSeq 校验。 */
function extractManualSourceTailSeq(page: TimelinePageLike): number | null {
  let maxSeq: number | null = null;
  for (const entry of page.entries) {
    if (!entry || (entry.item as { type?: unknown } | undefined)?.type === "plugin") {
      continue;
    }
    const candidate =
      typeof entry.seqEnd === "number" && Number.isFinite(entry.seqEnd) ? entry.seqEnd : entry.seqStart;
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      maxSeq = maxSeq === null ? candidate : Math.max(maxSeq, candidate);
    }
  }
  return maxSeq;
}

async function verifyExpectedTailSeq(
  oldSession: AgentRefLike,
  expectedTailSeq: number,
): Promise<{ ok: true } | { ok: false; code: "tail_changed" | "failed"; error: string }> {
  try {
    const tailPage = await oldSession.timeline.refetch({ direction: "tail", limit: 20 });
    const actualTailSeq = extractManualSourceTailSeq(tailPage);
    if (actualTailSeq !== expectedTailSeq) {
      return {
        ok: false,
        code: "tail_changed",
        error: "源会话时间线已有新消息进展，请刷新后重试",
      };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      code: "failed",
      error: `校验源会话时间线状态失败: ${errorText(err)}`,
    };
  }
}

async function verifyManualSourceStillValid(params: {
  oldSession: AgentRefLike;
  sourceAgentId: string;
  expectedProviderNorm?: string;
  initialProviderNorm?: string;
  expectedTailSeq?: number;
}): Promise<
  | { ok: true }
  | {
      ok: false;
      code: "not_found" | "archived" | "provider_changed" | "tail_changed" | "failed";
      error: string;
    }
> {
  const { oldSession, sourceAgentId, expectedProviderNorm, initialProviderNorm, expectedTailSeq } = params;
  let refreshed: { agent?: AgentSnapshotLike | null } | null = null;
  try {
    refreshed = await oldSession.refresh();
  } catch (err) {
    return {
      ok: false,
      code: "failed",
      error: `复核源会话状态失败: ${errorText(err)}`,
    };
  }
  const latest = refreshed?.agent ?? oldSession.current();
  if (!latest) {
    return { ok: false, code: "not_found", error: `未找到源会话 ${sourceAgentId}` };
  }
  if (latest.archivedAt || oldSession.archivedAt || latest.status === "closed") {
    return { ok: false, code: "archived", error: "源会话在准备 Fork 期间已归档或关闭，无法执行 Fork" };
  }
  const actualNorm = normalizeProviderId(latest.provider);
  const expectedNorm = expectedProviderNorm ?? initialProviderNorm;
  if (expectedNorm && actualNorm && expectedNorm !== actualNorm) {
    return {
      ok: false,
      code: "provider_changed",
      error: `源会话 Provider 已变更为 ${latest.provider}，请刷新后重试`,
    };
  }
  if (expectedTailSeq !== undefined) {
    const tailCheck = await verifyExpectedTailSeq(oldSession, expectedTailSeq);
    if (!tailCheck.ok) {
      return tailCheck;
    }
  }
  return { ok: true };
}

/**
 * 执行手动独立 Fork 流程（支持全会话/消息级 upToSeq 截断、运行中随时 Fork、异构 Provider 切换与双模式启动）：
 * - 绝不写双向 HANDOFF_NOTICE_KIND、绝不写 from-agent/hop/parent 标签、绝不归档原会话、绝不向父 Agent 发接管通知；
 * - nextMessage 留空时仅创建空闲新会话并登记 forkAttachment 供前端自动挂入输入框（launchMode: "idle_attached"）；
 * - nextMessage 非空时创建新会话并以 text/plain chat_history 附件随用户首条消息发送（launchMode: "sent"）。
 * - 绝不修改自动阈值状态机的 handoffDone / pendingInitialPrompt。
 */
export async function triggerManualHandoff(
  deps: HandoffEngineDeps,
  input: TriggerManualHandoffInput,
  paseo: PaseoServerLike,
): Promise<TriggerManualHandoffOutput> {
  const logger = deps.logger ?? console;
  const now = deps.now ? deps.now() : new Date();
  const sourceAgentId = input.sourceAgentId.trim();

  return deps.store.withAgentLock(sourceAgentId, async (): Promise<TriggerManualHandoffOutput> => {
    const intentMap = getManualIntentMap(deps);
    const cacheKey = input.intentKey ? `${sourceAgentId}:${input.intentKey}` : null;
    if (cacheKey) {
      const cached = intentMap.get(cacheKey);
      if (cached && cached.ok) {
        return { ...cached, deduplicated: true };
      }
    }

    const oldSession = paseo.agents.ref(sourceAgentId);
    const refreshed = await oldSession.refresh().catch(() => null);
    const snapshot = refreshed?.agent ?? oldSession.current();
    if (!snapshot) {
      return { ok: false, code: "not_found", error: `未找到源会话 ${sourceAgentId}` };
    }
    if (snapshot.archivedAt || oldSession.archivedAt || snapshot.status === "closed") {
      return { ok: false, code: "archived", error: "源会话已归档或关闭，无法执行 Fork" };
    }

    if (input.expectedProvider && input.expectedProvider.trim()) {
      const expectedNorm = normalizeProviderId(input.expectedProvider);
      const actualNorm = normalizeProviderId(snapshot.provider);
      if (expectedNorm && actualNorm && expectedNorm !== actualNorm) {
        return {
          ok: false,
          code: "provider_changed",
          error: `源会话 Provider 已变更为 ${snapshot.provider}，请刷新后重试`,
        };
      }
    }

    if (input.expectedTailSeq !== undefined) {
      const entryTailCheck = await verifyExpectedTailSeq(oldSession, input.expectedTailSeq);
      if (!entryTailCheck.ok) {
        return entryTailCheck;
      }
    }

    const hookAgentLike: TurnAfterEvent["agent"] = {
      id: snapshot.id,
      workspaceId: snapshot.workspaceId ?? null,
      parentAgentId: snapshot.parentAgentId ?? null,
      provider: snapshot.provider,
      cwd: snapshot.cwd,
      title: snapshot.title ?? null,
      background: Boolean(snapshot.background),
      metadata: (snapshot.metadata ?? {}) as Record<string, JsonValue>,
      ...(snapshot.labels ? { labels: snapshot.labels } : {}),
    };
    const parentId = resolveParentAgentId(hookAgentLike, snapshot);
    const role = resolveSessionRole(hookAgentLike, snapshot, parentId);
    const sourceProviderNorm = normalizeProviderId(snapshot.provider);

    let configuredProviderModel = "";
    const rawTargetProvider = input.targetProvider?.trim() ?? "";
    const rawTargetModel = input.targetModel?.trim() ?? "";
    if (rawTargetProvider) {
      if (rawTargetModel) {
        const parsedBase = parseProviderModel(rawTargetProvider);
        configuredProviderModel = `${parsedBase.provider || rawTargetProvider}/${rawTargetModel}`;
      } else {
        configuredProviderModel = rawTargetProvider;
      }
      const selectedProviderNorm = normalizeProviderId(parseProviderModel(configuredProviderModel).provider);
      if (input.avoidSourceAgent && selectedProviderNorm === sourceProviderNorm) {
        const alt = await resolveHeterogeneousTarget(paseo, snapshot.provider, logger);
        if (!alt) {
          return {
            ok: false,
            code: "invalid_target",
            error: `已开启避开当前 Provider，但未找到除 ${snapshot.provider} 之外的可用异构 Provider`,
          };
        }
        configuredProviderModel = alt;
      }
    } else if (input.avoidSourceAgent) {
      const alt = await resolveHeterogeneousTarget(paseo, snapshot.provider, logger);
      if (!alt) {
        return {
          ok: false,
          code: "invalid_target",
          error: `未找到可避开当前 Provider (${snapshot.provider}) 的其他可用 Provider`,
        };
      }
      configuredProviderModel = alt;
    }

    try {
      // Fork 始终创建同工作区独立顶层 main 会话，不走子 Agent 接力 Profile 对齐与多跳降档。
      const { config, resolvedProviderModel } = await resolveTargetConfig(
        paseo,
        snapshot,
        {
          providerModel: configuredProviderModel,
          modeId: input.targetModeId?.trim() ?? "",
          thinkingOptionId: input.targetThinking?.trim() ?? "",
        },
        logger,
        {
          role: "main",
          sourceTitle: snapshot.title ?? null,
          paseoConfigPath: deps.paseoConfigPath,
          nextHop: 1,
        },
      );

      const { entries, headEntries, headTrusted } = await fetchTimelineWindow(oldSession.timeline, {
        ...(input.upToSeq !== undefined ? { upToSeq: input.upToSeq } : {}),
      });
      const usedTokens =
        snapshot.lastUsage?.contextWindowUsedTokens ?? oldSession.lastUsage?.contextWindowUsedTokens ?? 0;
      const workspaceId = snapshot.workspaceId ?? null;
      const cwd = snapshot.cwd;
      const extractionInput = {
        agentId: sourceAgentId,
        role,
        parentAgentId: null,
        provider: snapshot.provider,
        model: snapshot.model ?? null,
        workspaceId,
        cwd,
        title: snapshot.title ?? null,
        usedTokens,
        now,
      };
      const extracted = buildExtractedContext(extractionInput, entries, headEntries, { headTrusted });
      const handoffFilePath = await deps.store.writeHandoffTranscript(
        sourceAgentId,
        extracted.transcriptMarkdown,
        now,
      );
      const fullTranscriptPath = await writeFullTranscriptSafe(
        deps,
        sourceAgentId,
        extracted.fullTranscriptMarkdown,
        now,
        logger,
      );
      const constraintLedger =
        input.upToSeq !== undefined
          ? extractLedgerContextFromEntries([...headEntries, ...entries])
          : await readLedgerContextSafe(deps, sourceAgentId, logger);
      const mode = input.mode ?? "focused";
      const forkContextText = buildForkContextAttachmentText(extractionInput, extracted, handoffFilePath, {
        mode,
        fullTranscriptPath,
        constraintLedger,
        upToSeq: input.upToSeq,
      });
      const newTitle = buildForkTitle(extractionInput.title, sourceAgentId);

      // 严格排除接力链与父子归属标签，强制标记独立顶层 main 会话。
      const labels = copyCarriedLabels(snapshot.labels, { includeParent: false, excludeHandoffChain: true });
      labels[SESSION_ROLE_LABEL] = "main";

      const expectedProviderNorm = input.expectedProvider?.trim()
        ? normalizeProviderId(input.expectedProvider)
        : undefined;
      const preCreateCheck = await verifyManualSourceStillValid({
        oldSession,
        sourceAgentId,
        expectedProviderNorm,
        initialProviderNorm: sourceProviderNorm,
        expectedTailSeq: input.expectedTailSeq,
      });
      if (!preCreateCheck.ok) {
        return preCreateCheck;
      }

      const opKey = input.intentKey || `fork-${now.getTime()}`;
      const encodedSource = encodeURIComponent(sourceAgentId);
      const encodedOpKey = encodeURIComponent(opKey);
      const revKey = `${encodedSource}:${encodedOpKey}`;
      const currentRev = getManualRevokedRevisions(deps).get(revKey) ?? 0;
      // 使用结构化 percent-encoding 分隔 source、opKey 与创建代次，消除 intentKey 含 "-r1"/":" 等后缀时的键空间碰撞。
      const forkIdempotencyKey = `context-handoff-fork:v2:${encodedSource}:${encodedOpKey}:r${currentRev}`;
      const forkInitMessageId = `context-handoff-fork-init:v2:${encodedSource}:${encodedOpKey}:r${currentRev}`;
      const preserveTargetOnFailure = input.preserveTargetOnFailure === true;
      let createdTargetId: string | null = null;
      let createdRevoked = false;
      let sendAttempted = false;
      try {
        const carriedMetadata = copyCarriedMetadata(snapshot.metadata);
        const created = await createAgentWithThinkingFallback(
          paseo,
          workspaceId,
          cwd,
          {
            idempotencyKey: forkIdempotencyKey,
            config,
            title: newTitle,
            labels,
            ...(carriedMetadata ? { metadata: carriedMetadata } : {}),
          },
          logger,
        );
        createdTargetId = created.id;

        if (await isCreatedAgentArchived(paseo, created)) {
          bumpManualRevokedRevision(deps, revKey);
          createdRevoked = true;
          return {
            ok: false,
            code: "failed",
            error: "创建返回已归档的历史目标会话，已重置创建代次，请重试",
          };
        }

        const preSendCheck = await verifyManualSourceStillValid({
          oldSession,
          sourceAgentId,
          expectedProviderNorm,
          initialProviderNorm: sourceProviderNorm,
          expectedTailSeq: input.expectedTailSeq,
        });
        if (!preSendCheck.ok) {
          if (preserveTargetOnFailure) {
            // 输入建议路径失败时绝不自动归档已创建目标，保留目标并提示恢复方式。
            return {
              ...preSendCheck,
              error: `${preSendCheck.error}（已保留新建会话 ${created.id}，可在会话列表打开或手动清理）`,
            };
          }
          bumpManualRevokedRevision(deps, revKey);
          createdRevoked = true;
          await cleanupManualOrphanSuccessor(paseo, created.id, logger, preSendCheck.error);
          return preSendCheck;
        }

        const shortTargetId = created.id.slice(0, 8) || "fork";
        const shortSourceId = sourceAgentId.slice(0, 8) || "source";
        const textBytes = Buffer.byteLength(forkContextText, "utf8");
        const sizeLabel = textBytes >= 1024 ? `${(textBytes / 1024).toFixed(1)}KB` : `${textBytes}B`;
        const forkAttachment: PluginAttachmentItem = {
          id: `${FORK_CONTEXT_SOURCE_ID}:${created.id}`,
          identifier: `fork-${shortTargetId}`,
          title: newTitle,
          subtitle: `来自 ${shortSourceId} · ${resolvedProviderModel} · ${sizeLabel}`,
          url: `https://paseo.local/plugins/context-handoff/forks/${encodeURIComponent(created.id)}`,
          text: forkContextText,
          resourceType: "context-handoff-fork-context",
        };

        const trimmedNext = input.nextMessage?.trim() ?? "";
        const launchMode: "idle_attached" | "sent" = trimmedNext ? "sent" : "idle_attached";
        if (trimmedNext) {
          const successorSession = paseo.agents.ref(created.id);
          // 标记已进入首条消息投递：此后若发生确认超时等未知结果异常，不得归档目标或更换创建代次。
          sendAttempted = true;
          await sendInitialPromptWithRetry(
            successorSession,
            trimmedNext,
            forkInitMessageId,
            logger,
            [
              {
                type: "text",
                mimeType: "text/plain",
                contextKind: "chat_history",
                title: forkAttachment.title,
                text: forkContextText,
              },
            ],
          );
        }

        recordForkAttachmentCache(deps, {
          targetAgentId: created.id,
          sourceAgentId,
          cwd,
          item: forkAttachment,
        });

        const successResult: TriggerManualHandoffOutput = {
          ok: true,
          launchMode,
          sourceAgentId,
          targetAgentId: created.id,
          resolvedProviderModel,
          handoffFilePath,
          fullTranscriptPath,
          archivedSource: false,
          forkAttachment,
        };
        if (cacheKey) {
          if (intentMap.size >= 200) {
            const oldestKey = intentMap.keys().next().value;
            if (oldestKey) intentMap.delete(oldestKey);
          }
          intentMap.set(cacheKey, successResult);
        }
        // 手动触发交接成功后，若源会话曾存在原地交接熔断标记则自动清除（不触碰 handoffDone / pendingInitialPrompt）。
        const existingSourceState = await deps.store.getAgentState(sourceAgentId);
        if (existingSourceState.inPlaceCircuitBreaker) {
          await deps.store.updateAgentState(sourceAgentId, (prev) => {
            const { inPlaceCircuitBreaker: _clearedBreaker, ...rest } = prev;
            return rest;
          });
        }
        logger.info(
          `[context-handoff] 独立 Fork 完成 (${launchMode}): ${sourceAgentId} -> ${created.id} (${resolvedProviderModel})${input.upToSeq !== undefined ? ` [upToSeq=${input.upToSeq}]` : ""}`,
        );
        return successResult;
      } catch (err) {
        // 仅在尚未进入首条消息发送阶段时，目标会话才确认为未使用孤儿，可安全归档并递增创建代次；
        // 已进入发送后结果未知（如宿主已接收但确认超时），保留目标与同键以便重试收敛而非取消运行中回合或重复执行。
        if (createdTargetId && !createdRevoked && !sendAttempted) {
          if (preserveTargetOnFailure) {
            // 输入建议路径创建后异常不自动归档目标会话，保留并附带目标找回提示。
            return {
              ok: false,
              code: "failed",
              error: `Fork 会话创建失败: ${errorText(err)}（已保留新建会话 ${createdTargetId}，可在会话列表打开或手动清理）`,
            };
          }
          bumpManualRevokedRevision(deps, revKey);
          createdRevoked = true;
          await cleanupManualOrphanSuccessor(
            paseo,
            createdTargetId,
            logger,
            `Fork 创建后发送前异常 (${errorText(err)})`,
          );
        }
        throw err;
      }
    } catch (err) {
      return {
        ok: false,
        code: "failed",
        error: `Fork 会话创建失败: ${errorText(err)}`,
      };
    }
  });
}

const SILENT_IN_PLACE_READY_REASON =
  "上下文已达阈值，已静默备好原地交接摘要（零空转）—— AGY 会话下一条消息直接回车即可自动原地切换；非 AGY 会话可在输入框底栏点击「切换并发送」或「立即切换」。";

const formatColdSilentInPlaceReadyReason = (coldMinIdleSeconds: number): string =>
  `上下文已达冷缓存阈值，已静默备好 AGY 同族原地交接摘要（零空转）—— 闲置超过 ${coldMinIdleSeconds} 秒后下一次消息将自动原地切换，热缓存期内直接继续对话。`;

/**
 * 路径 B1 前置预检（与 startNativeSwitch / startInPlace 共享全部能力与安全模式校验）：
 * - 返回 `"fallback_a1"` 仅当 strategy === "auto" 且已确认原地不可用，可干净回退到路径 A1；
 * - 返回 `"handled"` 表示已进入静默待切就绪（status: "ready"）或已按规则写出失败/未确认卡片；
 * - 当传入 `options.coldMinIdleSeconds` 时仅允许 AGY 同族 native_switch，绝不回退新建、不走 compact_resume、不污染 300K 熔断。
 */
async function prepareSilentInPlace(
  deps: HandoffEngineDeps,
  paseo: PaseoServerLike,
  id: string,
  pending: PendingInPlaceCompactRecord,
  config: AgentCreateConfig,
  fullTranscriptPath: string | null,
  options?: { coldMinIdleSeconds?: number },
): Promise<"handled" | "fallback_a1"> {
  const coldMinIdleSeconds =
    typeof options?.coldMinIdleSeconds === "number" &&
    Number.isFinite(options.coldMinIdleSeconds) &&
    options.coldMinIdleSeconds > 0
      ? Math.floor(options.coldMinIdleSeconds)
      : undefined;
  const isCold = coldMinIdleSeconds !== undefined;
  const session = paseo.agents.ref(id);
  const { provider, model } = parseProviderModel(config.provider);
  const peer = handoffPeer(pending.sourceProvider);
  const sameProvider = provider === pending.sourceProvider;
  // 调用方（runAgentTurnAfter）已持有 store.withAgentLock(id)；先记录进入预检前持久化的旧 pendingSilentInPlace 记录，
  // 供终态失败/回退清理旧待办（含同回合预检失败场景，确保同步删除 marker 与 receipt），以及连续同 mode 刷新去重跳过冗余 ready 卡。
  const previousPendingRecord = (await deps.store.getAgentState(id)).pendingSilentInPlace;
  const previousPendingTurnId = previousPendingRecord?.sourceTurnId;
  const shouldClearExistingPending = (prev: AgentHandoffRecord): boolean =>
    Boolean(previousPendingTurnId) &&
    prev.pendingSilentInPlace?.sourceTurnId === previousPendingTurnId;
  const clearExistingPending = async (): Promise<boolean> => {
    if (!previousPendingTurnId) {
      return false;
    }
    const cleared = await deps.store.clearPendingSilentInPlace(id, previousPendingTurnId);
    await deps.store.clearSilentInterceptReceipt?.(id);
    if (cleared) {
      deps.onSilentHandoffStateChange?.();
    }
    return cleared;
  };

  if (isCold && (!isHookInterceptSupportedProvider(pending.sourceProvider) || !peer || provider !== peer)) {
    await clearExistingPending();
    return "handled";
  }

  if (peer || !sameProvider) {
    const target = peer && sameProvider && model === pending.sourceModel ? peer : provider;
    const resolvedProviderModel = model ? `${target}/${model}` : target;
    const pendingView: PendingInPlaceCompactRecord = { ...pending, resolvedProviderModel };
    const modeId = resolveSafeTargetMode(pending.sourceProvider, pending.sourceModeId, target);
    const signature = buildInPlaceConfigSignature({
      sourceProvider: pending.sourceProvider,
      sourceModeId: pending.sourceModeId,
      targetProvider: target,
      targetModel: model,
      targetModeId: config.modeId ?? null,
      strategy: pending.strategy,
      targetThinkingOptionId: config.thinkingOptionId ?? null,
    });

    const failPreflight = async (
      reason: string,
      allowFallback = false,
      deterministic = false,
    ): Promise<"handled" | "fallback_a1"> => {
      if (isCold) {
        await clearExistingPending();
        (deps.logger ?? console).info(
          `[context-handoff] ${id} 冷缓存原地交接预检未就绪（${reason}），已跳过武装`,
        );
        return "handled";
      }
      if (
        allowFallback &&
        pending.strategy === "auto" &&
        !deps.hasActiveModelRouteSwitch?.(id) &&
        Boolean(await inspectSource(deps, paseo, id, pendingView, "switch"))
      ) {
        await clearExistingPending();
        (deps.logger ?? console).info(`[context-handoff] ${id} 静默原地预检不可用（${reason}），回退路径 A1 静默新建会话`);
        return "fallback_a1";
      }
      let clearedOldPending = false;
      const recordedAt = (deps.now ? deps.now() : new Date()).toISOString();
      const shouldTripBreaker = deterministic && !(allowFallback && pending.strategy === "auto");
      await deps.store.updateAgentState(id, (prev) => {
        const next: AgentHandoffRecord = {
          ...prev,
          handoffDone: false,
          handoffFilePath: pending.handoffFilePath,
          lastInPlaceHandoffTurnId: pending.sourceTurnId,
          ...(shouldTripBreaker
            ? {
                inPlaceCircuitBreaker: {
                  signature,
                  reason,
                  sourceTurnId: pending.sourceTurnId,
                  recordedAt,
                },
              }
            : {}),
        };
        if (shouldClearExistingPending(prev)) {
          delete next.pendingSilentInPlace;
          clearedOldPending = true;
        }
        return next;
      });
      await deps.store.clearSilentInterceptReceipt?.(id);
      if (clearedOldPending) {
        deps.onSilentHandoffStateChange?.();
      }
      await appendInPlaceNotice(deps, session, id, pendingView, "native_switch", "failed", `${reason}，已保留摘要。`);
      return "handled";
    };

    try {
      if (!modeId || (config.modeId && config.modeId !== modeId)) {
        return await failPreflight("源或目标权限模式不满足安全映射", false, true);
      }
      if (!deps.executeInPlaceSwitch || !model || target === pending.sourceProvider || !paseo.providers?.listAvailable) {
        return await failPreflight("缺少切换能力、目标模型或可用 Provider 清单", true, true);
      }
      const availability = await paseo.providers.listAvailable();
      if (availability.error || !availability.providers) {
        return await failPreflight("无法核实目标 Provider");
      }
      if (!availability.providers.some((p) => p.provider === target && p.available)) {
        // 目标 Provider 临时未就绪属运行态可用性变化，不写配置级熔断以便下一轮恢复。
        return await failPreflight(`目标 Provider ${target} 未安装或不可用`, true, false);
      }
      const modes = await paseo.providers.listModes?.(target);
      if (modes?.error) return await failPreflight("无法核实权限模式");
      if (modes && !modes.modes?.some((m) => m.id === modeId)) {
        return await failPreflight("目标 Provider 不支持该权限模式", true, true);
      }
      const catalog = await paseo.providers.listModels?.(target);
      if (catalog?.error) return await failPreflight("无法核实目标模型");
      const selected = catalog?.models?.find((m) => m.id === model);
      if (
        catalog &&
        (!selected ||
          selected.isSelectable === false ||
          (config.thinkingOptionId &&
            selected.thinkingOptions &&
            !selected.thinkingOptions.some((t) => t.id === config.thinkingOptionId)))
      ) {
        return await failPreflight("目标 Provider 不支持该模型或思考强度", true, true);
      }
      const snapResolved = await resolveAgentSnapshotWithFallback(
        deps,
        id,
        (await session.refresh())?.agent,
        deps.logger ?? console,
        "prepareSilentInPlace",
      );
      const snap = snapResolved.snapshot;
      if (!snap || snap.id !== id || sourceChanged(snap, pendingView) || hasPendingPermissions(snap, session)) {
        return await failPreflight("源会话已变化");
      }
      const sourceSessionId = await switchSessionId(deps, snap);
      if (!sourceSessionId || (isCold && extractConversationId(sourceSessionId) === null)) {
        return await failPreflight("无法核实源会话的 session ID");
      }
      if (deps.hasActiveModelRouteSwitch?.(id)) {
        await clearExistingPending();
        return "handled";
      }

      const silentRecord: PendingSilentInPlaceRecord = {
        mode: "native_switch",
        strategy: pending.strategy,
        sourceTurnId: pending.sourceTurnId,
        sourceSessionId,
        sourceProvider: pending.sourceProvider,
        sourceModel: pending.sourceModel ?? null,
        sourceModeId: pending.sourceModeId ?? null,
        sourceThinkingOptionId: pending.sourceThinkingOptionId ?? null,
        sourceRequestedThinkingOptionId: pending.sourceRequestedThinkingOptionId ?? null,
        targetProvider: target,
        targetModel: model,
        targetModeId: modeId,
        ...(config.thinkingOptionId ? { targetThinkingOptionId: config.thinkingOptionId } : {}),
        resolvedProviderModel,
        usedTokens: pending.preCompactTokens,
        handoffThreshold: pending.handoffThreshold,
        handoffFilePath: pending.handoffFilePath,
        fullTranscriptPath,
        resumePrompt: pending.resumePrompt,
        compactMessageId: pending.compactMessageId,
        resumeMessageId: pending.resumeMessageId,
        ...(pending.baselineCursor ? { baselineCursor: pending.baselineCursor } : {}),
        ...(isCold ? { coldMinIdleSeconds } : {}),
        createdAt: pending.sentAt,
      };
      const sameModeRefresh =
        Boolean(previousPendingRecord) &&
        previousPendingRecord?.mode === "native_switch" &&
        isColdPendingSilentInPlace(previousPendingRecord) === isCold;
      await deps.store.updateAgentState(id, (prev) => ({
        ...prev,
        handoffDone: false,
        handoffTargetAgentId: undefined,
        handoffFilePath: pending.handoffFilePath,
        lastInPlaceHandoffTurnId: pending.sourceTurnId,
        pendingSilentInPlace: silentRecord,
      }));
      // 连续已收口同 mode 刷新仅更新最新待切记录并广播给底部条，不向时间线重复刷 ready 卡片。
      if (!sameModeRefresh) {
        await appendInPlaceNotice(
          deps,
          session,
          id,
          pendingView,
          "native_switch",
          "ready",
          isCold ? formatColdSilentInPlaceReadyReason(coldMinIdleSeconds) : SILENT_IN_PLACE_READY_REASON,
        );
      }
      deps.onSilentHandoffStateChange?.();
      return "handled";
    } catch (error) {
      (deps.logger ?? console).warn(`[context-handoff] ${id} 静默原地切换预检异常`, redactSecrets(errorText(error)));
      await clearExistingPending().catch(() => undefined);
      if (!isCold) {
        await appendInPlaceNotice(deps, session, id, pendingView, "native_switch", "unconfirmed", "原地交接预检未确认，已保留摘要。");
      }
      return "handled";
    }
  }

  // 同 Provider compact_resume 能力预检
  try {
    const sameConfig =
      model === pending.sourceModel &&
      (config.modeId ?? null) === pending.sourceModeId &&
      (config.thinkingOptionId ?? null) === pending.sourceThinkingOptionId;
    let supported = sameConfig;
    let capabilityUnknown = false;
    if (sameConfig) {
      try {
        const { commands, error } = await session.commands();
        capabilityUnknown = Boolean(error);
        supported = !capabilityUnknown && commands.some((c) => c.name === "compact" && c.kind === "command");
      } catch {
        supported = false;
        capabilityUnknown = true;
      }
    }
    if (!supported && pending.strategy === "auto" && !capabilityUnknown) {
      if (!deps.hasActiveModelRouteSwitch?.(id) && Boolean(await inspectSource(deps, paseo, id, pending))) {
        await clearExistingPending();
        (deps.logger ?? console).info(`[context-handoff] ${id} 当前配置不支持 /compact 原地交接，回退路径 A1 静默新建会话`);
        return "fallback_a1";
      }
      await clearExistingPending();
      await appendInPlaceNotice(deps, session, id, pending, "compact_resume", "unconfirmed", "源会话已变化，已取消新建。");
      return "handled";
    }
    if (!supported) {
      let clearedOldPending = false;
      await deps.store.updateAgentState(id, (prev) => {
        const next: AgentHandoffRecord = {
          ...prev,
          handoffDone: true,
          handoffTargetAgentId: undefined,
          handoffFilePath: pending.handoffFilePath,
          lastInPlaceHandoffTurnId: pending.sourceTurnId,
        };
        if (shouldClearExistingPending(prev)) {
          delete next.pendingSilentInPlace;
          clearedOldPending = true;
        }
        return next;
      });
      await deps.store.clearSilentInterceptReceipt?.(id);
      if (clearedOldPending) {
        deps.onSilentHandoffStateChange?.();
      }
      if (capabilityUnknown) {
        await appendInPlaceNotice(deps, session, id, pending, "compact_resume", "unconfirmed", "暂无法确认 /compact 能力，已停止自动交接。");
      } else {
        await appendInPlaceNotice(deps, session, id, pending, "compact_resume", "failed", "当前配置不支持原会话交接。");
      }
      return "handled";
    }

    const silentRecord: PendingSilentInPlaceRecord = {
      mode: "compact_resume",
      strategy: pending.strategy,
      sourceTurnId: pending.sourceTurnId,
      sourceProvider: pending.sourceProvider,
      sourceModel: pending.sourceModel ?? null,
      sourceModeId: pending.sourceModeId ?? null,
      sourceThinkingOptionId: pending.sourceThinkingOptionId ?? null,
      sourceRequestedThinkingOptionId: pending.sourceRequestedThinkingOptionId ?? null,
      targetProvider: provider,
      targetModel: model,
      targetModeId: config.modeId ?? null,
      ...(config.thinkingOptionId ? { targetThinkingOptionId: config.thinkingOptionId } : {}),
      resolvedProviderModel: pending.resolvedProviderModel,
      usedTokens: pending.preCompactTokens,
      handoffThreshold: pending.handoffThreshold,
      handoffFilePath: pending.handoffFilePath,
      fullTranscriptPath,
      resumePrompt: pending.resumePrompt,
      compactMessageId: pending.compactMessageId,
      resumeMessageId: pending.resumeMessageId,
      ...(pending.baselineCursor ? { baselineCursor: pending.baselineCursor } : {}),
      createdAt: pending.sentAt,
    };
    const sameModeRefresh =
      Boolean(previousPendingRecord) && previousPendingRecord?.mode === "compact_resume";
    await deps.store.updateAgentState(id, (prev) => ({
      ...prev,
      handoffDone: false,
      handoffTargetAgentId: undefined,
      handoffFilePath: pending.handoffFilePath,
      lastInPlaceHandoffTurnId: pending.sourceTurnId,
      pendingSilentInPlace: silentRecord,
    }));
    // 连续已收口同 mode 刷新仅更新最新待切记录并广播给底部条，不向时间线重复刷 ready 卡片。
    if (!sameModeRefresh) {
      await appendInPlaceNotice(
        deps,
        session,
        id,
        pending,
        "compact_resume",
        "ready",
        SILENT_IN_PLACE_READY_REASON,
      );
    }
    deps.onSilentHandoffStateChange?.();
    return "handled";
  } catch (error) {
    (deps.logger ?? console).warn(`[context-handoff] ${id} 静默原地 /compact 预检异常`, redactSecrets(errorText(error)));
    await clearExistingPending().catch(() => undefined);
    await appendInPlaceNotice(deps, session, id, pending, "compact_resume", "unconfirmed", "原地交接预检未确认，已保留摘要。");
    return "handled";
  }
}

/** 只读构建当前所有待静默接续的新会话与原会话客户端快照（基于单次原子 readState()，携带 epochId 与单调 revision；关闭 silentMainHandoff 时返回空列表以立即清掉残留 Pill）。 */
export async function getSilentHandoffState(deps: HandoffEngineDeps): Promise<SilentHandoffStateSnapshot> {
  const [storedSettings, { epochId, revision, pendingNewSessions, pendingInPlace, hookInterceptedAtMs }] =
    await Promise.all([
      Promise.resolve(deps.getSettings()),
      deps.store.readSilentHandoffSnapshot(),
    ]);
  const { settings: currentSettings } = resolveEffectiveSettings(
    storedSettings,
    deps.env,
    deps.thresholdEnvFile,
  );
  if (!currentSettings.enabled || !allowsSilentMainHandoff(currentSettings)) {
    return {
      epochId,
      revision,
      pendingNewSessions: [],
      pendingInPlace: [],
      hookInterceptedAtMs,
    };
  }
  return {
    epochId,
    revision,
    pendingNewSessions: pendingNewSessions.map((entry) => ({
      successorId: entry.successorId,
      sourceAgentId: entry.sourceAgentId,
      ...(entry.sourceTitle ? { sourceTitle: entry.sourceTitle } : {}),
      handoffFilePath: entry.handoffFilePath,
      fullTranscriptPath: entry.fullTranscriptPath,
      attachmentItem: entry.attachmentItem,
      createdAt: entry.createdAt,
    })),
    pendingInPlace: pendingInPlace
      // 冷缓存待切仅由 AGY PreInvocation Hook 闲置超阈值接管，不向输入框底栏透出 300K 立即切换 Pill。
      .filter(({ pending }) => !isColdPendingSilentInPlace(pending))
      .map(({ agentId, pending }) => ({
        agentId,
        mode: pending.mode,
        sourceTurnId: pending.sourceTurnId,
        targetProviderModel: pending.resolvedProviderModel,
        usedTokens: pending.usedTokens,
        handoffFilePath: pending.handoffFilePath,
        fullTranscriptPath: pending.fullTranscriptPath,
        sourceProvider: pending.sourceProvider,
        hookInterceptSupported: isSilentInPlaceHookSupported(pending),
        createdAt: pending.createdAt,
      })),
    hookInterceptedAtMs,
  };
}

/**
 * 路径 A1 RPC：在 agent 锁内二次核验新会话尚未开始对话，幂等投递 resumePrompt 并清理 pendingSilentNewSession。
 */
export async function resumeSilentNewSession(
  deps: HandoffEngineDeps,
  input: { agentId: string },
  paseo: PaseoServerLike,
): Promise<
  | { ok: true; agentId: string }
  | { ok: false; code: "not_found" | "already_started" | "archived" | "active_turn" | "failed"; error: string }
> {
  const agentId = input.agentId.trim();
  const logger = deps.logger ?? console;
  return deps.store.withAgentLock(agentId, async () => {
    const state = await deps.store.getAgentState(agentId);
    const pending = state.pendingSilentNewSession;
    if (!pending) {
      return { ok: false as const, code: "not_found" as const, error: "当前会话没有待继续的静默交接" };
    }
    const session = paseo.agents.ref(agentId);
    const refreshed = await session.refresh().catch(() => null);
    const snap = (
      await resolveAgentSnapshotWithFallback(
        deps,
        agentId,
        refreshed?.agent ?? session.current(),
        logger,
        "resumeSilentNewSession",
      )
    ).snapshot;
    if (
      !snap ||
      snap.id !== agentId ||
      snap.archivedAt ||
      session.archivedAt ||
      snap.status === "closed" ||
      deps.ledgerStore?.isArchived(agentId)
    ) {
      await deps.store.clearPendingSilentNewSession(agentId);
      deps.onSilentHandoffStateChange?.();
      return { ok: false as const, code: "archived" as const, error: "新会话已归档或关闭，无法继续" };
    }
    if (snap.activeTurn || session.activeTurn) {
      return { ok: false as const, code: "active_turn" as const, error: "新会话正在执行中，请勿重复触发" };
    }
    try {
      const tailPage = await session.timeline.refetch({ direction: "tail", limit: 64 });
      const hasRealUserMessage = tailPage.entries.some((entry) => entry.item.type === "user_message");
      if (hasRealUserMessage) {
        await deps.store.clearPendingSilentNewSession(agentId);
        deps.onSilentHandoffStateChange?.();
        return { ok: false as const, code: "already_started" as const, error: "新会话已有用户消息，无需再自动继续" };
      }
      if (session.queue) {
        const queue = await session.queue.list();
        if (queue.items.length > 0) {
          return { ok: false as const, code: "already_started" as const, error: "新会话队列中已有待发消息" };
        }
      }
      await sendInitialPromptWithRetry(session, pending.resumePrompt, pending.resumeMessageId, logger);
      await deps.store.clearPendingSilentNewSession(agentId);
      deps.onSilentHandoffStateChange?.();
      logger.info(`[context-handoff] 已按用户点击触发静默新会话 ${agentId} 自动继续`);
      return { ok: true as const, agentId };
    } catch (err) {
      return {
        ok: false as const,
        code: "failed" as const,
        error: `触发自动继续失败: ${redactSecrets(errorText(err))}`,
      };
    }
  });
}

/**
 * 路径 B1 RPC / Hook 接管：在 agent 锁内二次核验并执行原地切换（带用户新消息时合批为一轮切换）。
 */
export async function executeSilentInPlaceHandoff(
  deps: HandoffEngineDeps,
  input: {
    agentId: string;
    userMessage?: string;
    expectedTurnId?: string;
    hookIntercepted?: boolean;
    interceptedAtMs?: number;
    expectedServerId?: string | null;
    onHookNoticeControl?: (control: { mode: "suppress" | "manual_verify"; status?: "unconfirmed" | "failed" }) => void;
  },
  paseo: PaseoServerLike,
): Promise<
  | { ok: true; agentId: string; mode: "native_switch" | "compact_resume" }
  | {
      ok: false;
      code:
        | "not_found"
        | "stale_turn"
        | "archived"
        | "active_turn"
        | "provider_changed"
        | "route_conflict"
        | "failed";
      error: string;
    }
> {
  const agentId = input.agentId.trim();
  const logger = deps.logger ?? console;
  const scheduler = getScheduler(deps);
  // 脱敏结构化失败诊断日志（严禁记录 userMessage 正文、密钥或敏感路径）。
  const logFailure = (code: string, reason: string) => {
    logger.warn(
      `[context-handoff] ${agentId} 静默原地交接未执行 (code=${code}, hook=${Boolean(input.hookIntercepted)}): ${redactSecrets(reason)}`,
    );
  };

  type PreparedNativeDispatch = {
    pending: PendingSilentInPlaceRecord;
    switchRecord: PendingInPlaceSwitchRecord;
    safeModeId: NonNullable<ReturnType<typeof resolveSafeTargetMode>>;
    signal: AbortSignal;
    finalPrompt: string;
  };
  type ReplayPlan = {
    pending: PendingSilentInPlaceRecord;
    messages: RetainedInterceptedMessage[];
    reason: string;
    expectedServerId?: string;
  };
  let preparedNative: PreparedNativeDispatch | null = null;
  let earlyNativeServerId: string | undefined;
  let nativeConflictBlocked: { ok: false; code: "route_conflict"; error: string } | null = null;
  // 标记本轮前置校验是否已明确解除静默原地待切与 marker；为 true 时严禁再调 syncSilentHookMarkerForAgent 重建 marker。
  let disarmedInPhase1 = false;
  // 记录解除拦截后需在锁外幂等回送原会话的拦截消息（含通道 B 通知）。
  const replayHolder: { value: ReplayPlan | null } = { value: null };
  const rawUserMessage = typeof input.userMessage === "string" ? input.userMessage : "";
  const hasUserMessage = rawUserMessage.trim().length > 0;
  const buildIncomingIntercept = (
    pending: PendingSilentInPlaceRecord,
  ): RetainedInterceptedMessage | undefined => {
    if (!input.hookIntercepted || !hasUserMessage) return undefined;
    const ts =
      typeof input.interceptedAtMs === "number" && Number.isFinite(input.interceptedAtMs)
        ? Math.floor(input.interceptedAtMs)
        : (deps.now ? deps.now() : new Date()).getTime();
    return {
      id: `${pending.sourceTurnId}:${ts}`,
      userMessage: rawUserMessage,
      interceptedAtMs: ts,
    };
  };

  /**
   * native_switch 冲突守卫：检测宿主身份缺失/漂移或已有接力记录时，立即停止本代静默拦截与 marker，
   * 严禁复用带自动重放的 disarmSilentInPlace，也绝不改写既有接力字段。
   */
  const guardNativeConflict = async (
    pending: PendingSilentInPlaceRecord,
    session: AgentRefLike,
    liveState: AgentHandoffRecord,
    expectedServerId?: string,
    forceIdentityInvalid = false,
  ): Promise<
    | { recovery: NonNullable<ReturnType<typeof switchIdentity>>; blocked: null }
    | { recovery: null; blocked: { ok: false; code: "route_conflict"; error: string } }
  > => {
    const recovery = switchIdentity(session, agentId);
    const identityInvalid =
      forceIdentityInvalid ||
      !recovery ||
      (expectedServerId !== undefined && recovery.serverId !== expectedServerId);
    if (
      !identityInvalid &&
      !liveState.handoffTargetAgentId &&
      !liveState.nativeFallback &&
      !liveState.pendingInitialPrompt
    ) {
      return { recovery, blocked: null };
    }
    const conflictKind = identityInvalid ? "missing_identity" : "existing_handoff";
    const reason = nativeConflictErrorText(conflictKind);
    const incoming = buildIncomingIntercept(pending);
    const recordedAt = (deps.now ? deps.now() : new Date()).toISOString();
    let retainedCount = 0;
    disarmedInPhase1 = true;
    await deps.store.updateAgentState(agentId, (prev) => {
      const next: AgentHandoffRecord = { ...prev };
      const cur = next.pendingSilentInPlace;
      const currentRetained = cur?.sourceTurnId === pending.sourceTurnId
        ? mergeRetainedInterceptedMessages(cur.retainedInterceptedMessages, incoming)
        : mergeRetainedInterceptedMessages(pending.retainedInterceptedMessages, incoming);
      if (cur?.sourceTurnId === pending.sourceTurnId) {
        delete next.pendingSilentInPlace;
      }
      retainedCount = currentRetained.length;
      const updatedUnreplayed = appendUnreplayedSilentIntercept(prev.unreplayedSilentIntercept, {
        sourceTurnId: pending.sourceTurnId,
        reason: conflictKind,
        handoffFilePath: pending.handoffFilePath,
        newMessages: currentRetained,
        recordedAt,
      });
      if (updatedUnreplayed) {
        next.unreplayedSilentIntercept = updatedUnreplayed;
      }
      return next;
    });
    await deps.store.clearSilentInterceptReceipt?.(agentId, pending.sourceTurnId);
    deps.onSilentHandoffStateChange?.();
    logFailure(
      "route_conflict",
      `kind=${conflictKind}, hasRecovery=${Boolean(recovery)}, serverDrifted=${Boolean(recovery && expectedServerId !== undefined && recovery.serverId !== expectedServerId)}, target=${Boolean(liveState.handoffTargetAgentId)}, fallback=${Boolean(liveState.nativeFallback)}, pendingInitial=${Boolean(liveState.pendingInitialPrompt)}, retainedCount=${retainedCount}`,
    );
    input.onHookNoticeControl?.({ mode: "manual_verify", status: "unconfirmed" });
    return {
      recovery: null,
      blocked: { ok: false as const, code: "route_conflict" as const, error: reason },
    };
  };

  /** 可恢复失败未超重试上限时：将本次 Hook 截停原文持久化进 pendingSilentInPlace，并清理回执以便补写 marker。 */
  const persistRetainedOnRetry = async (
    pending: PendingSilentInPlaceRecord,
    nextRetryCount: number,
  ): Promise<void> => {
    const incoming = buildIncomingIntercept(pending);
    await deps.store.updateAgentState(agentId, (prev) => {
      const cur = prev.pendingSilentInPlace;
      if (!cur || cur.sourceTurnId !== pending.sourceTurnId) return prev;
      const nextRetained = incoming
        ? mergeRetainedInterceptedMessages(cur.retainedInterceptedMessages, incoming)
        : cur.retainedInterceptedMessages;
      return {
        ...prev,
        pendingSilentInPlace: {
          ...cur,
          transientRetryCount: nextRetryCount,
          ...(nextRetained && nextRetained.length > 0
            ? { retainedInterceptedMessages: nextRetained }
            : {}),
        },
      };
    });
    if (incoming) {
      await deps.store.clearSilentInterceptReceipt?.(agentId, pending.sourceTurnId);
    }
  };

  /** 确定性失败或瞬态重试超限时：原子清理 pendingSilentInPlace（同步删 marker），native_switch 复核宿主与归属不通过时仅私有留存不回送。 */
  const disarmSilentInPlace = async (
    pending: PendingSilentInPlaceRecord,
    options?: {
      circuitBreakerReason?: string;
      replayReason?: string;
      allowReplay?: boolean;
      expectedServerId?: string;
    },
  ): Promise<void> => {
    disarmedInPhase1 = true;
    const allowReplay = options?.allowReplay ?? true;
    const incoming = buildIncomingIntercept(pending);
    const boundServerId = options?.expectedServerId ?? earlyNativeServerId;
    const liveIdentity =
      pending.mode === "native_switch"
        ? switchIdentity(paseo.agents.ref(agentId), agentId)
        : undefined;
    const identityInvalid =
      pending.mode === "native_switch" &&
      (!liveIdentity || !boundServerId || liveIdentity.serverId !== boundServerId);
    let messagesToReplay: RetainedInterceptedMessage[] = [];
    let blockedKind: "missing_identity" | "existing_handoff" | null = null;
    let hasNewerPending = false;
    const signature = buildInPlaceConfigSignature({
      sourceProvider: pending.sourceProvider,
      sourceModeId: pending.sourceModeId,
      targetProvider: pending.targetProvider,
      targetModel: pending.targetModel,
      targetModeId: pending.targetModeId,
      strategy: pending.strategy,
      targetThinkingOptionId: pending.targetThinkingOptionId ?? null,
    });
    const recordedAt = (deps.now ? deps.now() : new Date()).toISOString();
    await deps.store.updateAgentState(agentId, (prev) => {
      const next: AgentHandoffRecord = { ...prev };
      const cur = next.pendingSilentInPlace;
      hasNewerPending = Boolean(cur && cur.sourceTurnId !== pending.sourceTurnId);
      if (cur?.sourceTurnId === pending.sourceTurnId) {
        messagesToReplay = mergeRetainedInterceptedMessages(cur.retainedInterceptedMessages, incoming);
        delete next.pendingSilentInPlace;
      } else {
        messagesToReplay = mergeRetainedInterceptedMessages(
          pending.retainedInterceptedMessages,
          incoming,
        );
      }
      const ownershipConflict =
        pending.mode === "native_switch" &&
        hasNativeOwnershipConflict(deps, agentId, pending.sourceTurnId, prev, scheduler);
      if (pending.mode === "native_switch" && (identityInvalid || ownershipConflict)) {
        blockedKind = identityInvalid ? "missing_identity" : "existing_handoff";
        const updatedUnreplayed = appendUnreplayedSilentIntercept(prev.unreplayedSilentIntercept, {
          sourceTurnId: pending.sourceTurnId,
          reason: blockedKind,
          handoffFilePath: pending.handoffFilePath,
          newMessages: messagesToReplay,
          recordedAt,
        });
        if (updatedUnreplayed) {
          next.unreplayedSilentIntercept = updatedUnreplayed;
        }
        return next;
      }
      if (options?.circuitBreakerReason) {
        next.inPlaceCircuitBreaker = {
          signature,
          reason: options.circuitBreakerReason,
          sourceTurnId: pending.sourceTurnId,
          recordedAt,
        };
      }
      return next;
    });
    if (blockedKind) {
      await deps.store.clearSilentInterceptReceipt?.(agentId, pending.sourceTurnId);
      deps.onSilentHandoffStateChange?.();
      logFailure(
        "route_conflict",
        `kind=${blockedKind}, disarmBlocked=true, retainedCount=${messagesToReplay.length}`,
      );
      input.onHookNoticeControl?.({ mode: "manual_verify", status: "unconfirmed" });
      nativeConflictBlocked = {
        ok: false as const,
        code: "route_conflict" as const,
        error: nativeConflictErrorText(blockedKind),
      };
      return;
    }
    if (allowReplay && messagesToReplay.length > 0) {
      replayHolder.value = {
        pending,
        messages: messagesToReplay,
        reason: options?.replayReason ?? options?.circuitBreakerReason ?? "原地切换已解除拦截",
        expectedServerId: pending.mode === "native_switch" ? boundServerId : undefined,
      };
    } else if (hasNewerPending) {
      await deps.store.clearSilentInterceptReceipt?.(agentId, pending.sourceTurnId);
    } else {
      await deps.store.clearSilentInterceptReceipt?.(agentId);
    }
    deps.onSilentHandoffStateChange?.();
  };

  /** 阶段 1 瞬态冲突/忙碌计数，超限自动解除静默拦截并回送保留消息，未超限则保留原文防止丢失。 */
  const bumpPhase1Transient = async (
    pending: PendingSilentInPlaceRecord,
    code: "route_conflict" | "active_turn",
    error: string,
  ) => {
    const nextRetryCount = (pending.transientRetryCount ?? 0) + 1;
    if (nextRetryCount > MAX_SILENT_IN_PLACE_TRANSIENT_RETRIES) {
      await disarmSilentInPlace(pending, { replayReason: error });
      return { ok: false as const, code, error: `${error}（连续重试超限，已解除静默原地拦截）` };
    }
    await persistRetainedOnRetry(pending, nextRetryCount);
    return { ok: false as const, code, error };
  };

  const phase1Result = await deps.store.withAgentLock(agentId, async () => {
    const state = await deps.store.getAgentState(agentId);
    const pending = state.pendingSilentInPlace;
    if (!pending) {
      logFailure("not_found", "state.pendingSilentInPlace 缺失");
      return { ok: false as const, code: "not_found" as const, error: "当前会话没有待执行的静默原地交接" };
    }
    if (input.expectedTurnId && pending.sourceTurnId !== input.expectedTurnId) {
      logFailure("stale_turn", `expectedTurnId=${input.expectedTurnId} != sourceTurnId=${pending.sourceTurnId}`);
      return { ok: false as const, code: "stale_turn" as const, error: "交接状态已更新到最新回合，请重新点击按钮" };
    }
    const session = paseo.agents.ref(agentId);
    const entryIdentity =
      pending.mode === "native_switch" ? switchIdentity(session, agentId) : undefined;
    earlyNativeServerId = entryIdentity?.serverId;
    const entryIdentityInvalid =
      pending.mode === "native_switch" &&
      (!entryIdentity ||
        input.expectedServerId === null ||
        (typeof input.expectedServerId === "string" &&
          entryIdentity.serverId !== input.expectedServerId));
    const hasEntryExistingHandoff =
      pending.mode === "native_switch" &&
      Boolean(state.handoffTargetAgentId || state.nativeFallback || state.pendingInitialPrompt);
    const hadInitialInFlightMutex = Boolean(
      deps.hasActiveModelRouteSwitch?.(agentId) ||
        scheduler.hasInPlace(agentId) ||
        state.pendingInPlaceSwitch ||
        state.pendingInPlaceCompact,
    );

    const refreshed = await session.refresh().catch(() => null);
    const latestAfterRefresh = await deps.store.getAgentState(agentId);
    const hasInFlightMutex = Boolean(
      hadInitialInFlightMutex ||
        deps.hasActiveModelRouteSwitch?.(agentId) ||
        scheduler.hasInPlace(agentId) ||
        latestAfterRefresh.pendingInPlaceSwitch ||
        latestAfterRefresh.pendingInPlaceCompact,
    );
    if (hasInFlightMutex) {
      logFailure(
        "route_conflict",
        `route=${Boolean(deps.hasActiveModelRouteSwitch?.(agentId))}, inPlace=${scheduler.hasInPlace(agentId)}, pendingSwitch=${Boolean(state.pendingInPlaceSwitch || latestAfterRefresh.pendingInPlaceSwitch)}, pendingCompact=${Boolean(state.pendingInPlaceCompact || latestAfterRefresh.pendingInPlaceCompact)}`,
      );
      if (entryIdentityInvalid || hasEntryExistingHandoff) {
        // 身份不明或已有接力叠加在途互斥：绝不覆盖/取消首笔、不重武装 marker、不自动回送；Hook 新消息仅私有留存。
        const conflictKind = entryIdentityInvalid ? "missing_identity" : "existing_handoff";
        const incoming = buildIncomingIntercept(pending);
        disarmedInPhase1 = true;
        if (incoming) {
          const recordedAt = (deps.now ? deps.now() : new Date()).toISOString();
          await deps.store.updateAgentState(agentId, (prev) => {
            const updated = appendUnreplayedSilentIntercept(prev.unreplayedSilentIntercept, {
              sourceTurnId: pending.sourceTurnId,
              reason: conflictKind,
              handoffFilePath: pending.handoffFilePath,
              newMessages: [incoming],
              recordedAt,
            });
            return updated ? { ...prev, unreplayedSilentIntercept: updated } : prev;
          });
          await deps.store.clearSilentInterceptReceipt?.(agentId, pending.sourceTurnId);
        }
        input.onHookNoticeControl?.({ mode: "manual_verify", status: "unconfirmed" });
        return {
          ok: false as const,
          code: "route_conflict" as const,
          error: nativeConflictErrorText(conflictKind),
        };
      }
      return bumpPhase1Transient(pending, "route_conflict", "当前会话已有进行中的切换或路由任务，请稍后再试");
    }

    const snap = (
      await resolveAgentSnapshotWithFallback(
        deps,
        agentId,
        refreshed?.agent ?? session.current(),
        logger,
        "executeSilentInPlaceHandoff",
      )
    ).snapshot;
    if (
      !snap ||
      snap.id !== agentId ||
      snap.archivedAt ||
      session.archivedAt ||
      snap.status === "closed" ||
      deps.ledgerStore?.isArchived(agentId)
    ) {
      await deps.store.clearPendingSilentInPlace(agentId);
      await deps.store.clearSilentInterceptReceipt?.(agentId);
      disarmedInPhase1 = true;
      deps.onSilentHandoffStateChange?.();
      logFailure("archived", !snap ? "snapshot 缺失" : `status=${snap.status ?? "unknown"}`);
      return { ok: false as const, code: "archived" as const, error: "当前会话已归档或关闭" };
    }

    // native_switch 身份缺失或已有接力守卫前移至任何可能回送/重试分支之前，且入口身份不明即使 refresh 后恢复也绝不放行。
    if (pending.mode === "native_switch") {
      const earlyGuard = await guardNativeConflict(
        pending,
        session,
        latestAfterRefresh,
        entryIdentity?.serverId,
        entryIdentityInvalid,
      );
      if (earlyGuard.blocked) return earlyGuard.blocked;
      earlyNativeServerId = earlyGuard.recovery.serverId;
    }

    // 优先于 activeTurn / queue 核验 Provider 与模型配置是否已变化：已手动切换 Provider 时即使新回合正在运行也必须立即清理过期 pending，防止反复卡在 active_turn。
    const configDrifted =
      normalizeProviderId(snap.provider) !== normalizeProviderId(pending.sourceProvider) ||
      snap.model !== pending.sourceModel ||
      snap.currentModeId !== pending.sourceModeId ||
      (snap.thinkingOptionId ?? null) !== (pending.sourceRequestedThinkingOptionId ?? null) ||
      (snap.effectiveThinkingOptionId ?? snap.thinkingOptionId ?? null) !== pending.sourceThinkingOptionId;
    if (configDrifted) {
      await disarmSilentInPlace(pending, {
        replayReason: "会话 Provider 或模型配置已变化，已取消旧的原地交接",
      });
      logFailure(
        "provider_changed",
        `provider ${pending.sourceProvider}->${snap.provider}, model ${pending.sourceModel ?? "null"}->${snap.model ?? "null"}, mode ${pending.sourceModeId ?? "null"}->${snap.currentModeId ?? "null"}`,
      );
      return {
        ok: false as const,
        code: "provider_changed" as const,
        error: "会话 Provider 或模型配置已变化，已取消旧的原地交接",
      };
    }

    if (snap.activeTurn || session.activeTurn || hasPendingPermissions(snap, session)) {
      logFailure(
        "active_turn",
        `activeTurn=${Boolean(snap.activeTurn || session.activeTurn)}, pendingPermissions=${hasPendingPermissions(snap, session)}`,
      );
      return bumpPhase1Transient(pending, "active_turn", "当前会话正在运行或存在待确认权限，请空闲后重试");
    }

    const sentAt = deps.now ? deps.now() : new Date();
    const deadlineAtMs = sentAt.getTime() + (deps.inPlaceCompactTimeoutMs ?? 120_000);
    const incomingForPrompt = buildIncomingIntercept(pending);
    const retainedForPrompt = mergeRetainedInterceptedMessages(
      pending.retainedInterceptedMessages,
      incomingForPrompt,
    );
    const manualMessagePart = !input.hookIntercepted && hasUserMessage ? rawUserMessage : "";
    const promptParts = [
      ...retainedForPrompt.map((item) => item.userMessage),
      ...(manualMessagePart ? [manualMessagePart] : []),
    ];
    const combinedUserMessage = promptParts.join("\n\n");
    const finalPrompt =
      combinedUserMessage.trim().length > 0
        ? buildSilentInPlaceMergedPrompt(pending.resumePrompt, combinedUserMessage, {
            hookIntercepted: Boolean(input.hookIntercepted),
          })
        : pending.resumePrompt;

    // Hook 接管时用户回车消息已写入时间线，须在构造 compactRecord/switchRecord 前刷新尾游标，避免 reviewSwitch/inspectSource 误判为并发人工插入。
    let effectiveBaselineCursor = pending.baselineCursor;
    if (input.hookIntercepted) {
      try {
        const tailPage = await session.timeline.refetch({
          direction: "tail",
          limit: 128,
          wholeTurns: true,
        });
        const epoch = tailPage?.epoch?.trim();
        const maxSeq = tailPage ? extractTailMaxSeq(tailPage) : null;
        if (tailPage && !tailPage.staleCursor && !tailPage.reset && epoch && maxSeq !== null) {
          if (
            !pending.baselineCursor ||
            pending.baselineCursor.epoch !== epoch ||
            maxSeq > pending.baselineCursor.seq
          ) {
            effectiveBaselineCursor = { epoch, seq: maxSeq };
          }
        }
      } catch (err) {
        logger.debug?.(
          `[context-handoff] ${agentId} Hook 接管刷新 baselineCursor 失败，回退旧游标:`,
          errorText(err),
        );
      }
    }

    const compactRecord: PendingInPlaceCompactRecord = {
      sourceTurnId: pending.sourceTurnId,
      role: "main",
      strategy: pending.strategy,
      parentId: null,
      compactMessageId: pending.compactMessageId,
      resumeMessageId: pending.resumeMessageId,
      resumePrompt: finalPrompt,
      preCompactTokens: pending.usedTokens,
      handoffThreshold: pending.handoffThreshold,
      handoffFilePath: pending.handoffFilePath,
      resolvedProviderModel: pending.resolvedProviderModel,
      ...(effectiveBaselineCursor ? { baselineCursor: effectiveBaselineCursor } : {}),
      sourceProvider: pending.sourceProvider,
      sourceModel: pending.sourceModel,
      sourceModeId: pending.sourceModeId,
      sourceThinkingOptionId: pending.sourceThinkingOptionId,
      sourceRequestedThinkingOptionId: pending.sourceRequestedThinkingOptionId ?? null,
      sentAt: sentAt.toISOString(),
      deadlineAtMs,
    };

    if (sourceChanged(snap, compactRecord)) {
      const stillAlive = Boolean(
        !snap.archivedAt &&
          !session.archivedAt &&
          snap.status !== "closed" &&
          !deps.ledgerStore?.isArchived(agentId),
      );
      await disarmSilentInPlace(pending, {
        allowReplay: stillAlive,
        replayReason: "会话 Provider 或模型配置已变化，已取消旧的原地交接",
      });
      logFailure("provider_changed", "sourceChanged 二次核验未通过");
      return {
        ok: false as const,
        code: "provider_changed" as const,
        error: "会话 Provider 或模型配置已变化，已取消旧的原地交接",
      };
    }

    if (session.queue) {
      const queue = await session.queue.list();
      if (queue.held !== false || queue.items.length !== 0) {
        logFailure("active_turn", `queue held=${String(queue.held)}, items=${queue.items.length}`);
        return bumpPhase1Transient(pending, "active_turn", "会话消息队列中仍有待处理消息，请先清空或恢复队列后再试");
      }
    }

    if (pending.mode === "compact_resume") {
      try {
        await session.send(COMPACT_COMMAND, {
          activeTurnBehavior: "queue",
          messageId: compactRecord.compactMessageId,
        });
      } catch (err) {
        const nextRetryCount = (pending.transientRetryCount ?? 0) + 1;
        logFailure("failed", `发送 /compact 失败 (attempt=${nextRetryCount}): ${errorText(err)}`);
        if (nextRetryCount > MAX_SILENT_IN_PLACE_TRANSIENT_RETRIES) {
          await disarmSilentInPlace(pending, { replayReason: "发送 /compact 连续失败已达重试上限" });
          return {
            ok: false as const,
            code: "failed" as const,
            error: `发送 /compact 连续失败已达重试上限 (${redactSecrets(errorText(err))})，已解除拦截，请切换模式或新开会话`,
          };
        }
        await persistRetainedOnRetry(pending, nextRetryCount);
        return {
          ok: false as const,
          code: "failed" as const,
          error: `发送 /compact 失败: ${redactSecrets(errorText(err))}`,
        };
      }
      await deps.store.updateAgentState(agentId, (prev) => {
        const { pendingSilentInPlace: _cleared, inPlaceCircuitBreaker: _clearedBreaker, ...rest } = prev;
        return {
          ...rest,
          handoffDone: true,
          handoffTargetAgentId: undefined,
          handoffFilePath: compactRecord.handoffFilePath,
          lastInPlaceHandoffTurnId: compactRecord.sourceTurnId,
          pendingInPlaceCompact: compactRecord,
          lastCompactedTurnId: compactRecord.sourceTurnId,
          lastCompactedAt: compactRecord.sentAt,
        };
      });
      await deps.store.clearSilentInterceptReceipt?.(agentId);
      armCompactReview(deps, paseo, agentId, compactRecord);
      deps.onSilentHandoffStateChange?.();
      return { ok: true as const, agentId, mode: "compact_resume" as const };
    }

    // native_switch 路径：前置预检失败时立即清理 pendingSilentInPlace / receipt / marker 并禁止重武装；仅不可回退的确定性失败才落盘配置熔断。
    const safeModeId = resolveSafeTargetMode(pending.sourceProvider, pending.sourceModeId, pending.targetProvider);
    if (!deps.executeInPlaceSwitch || !pending.targetModel || !safeModeId || (pending.targetModeId && pending.targetModeId !== safeModeId)) {
      const unsafeMode = !safeModeId || Boolean(pending.targetModeId && pending.targetModeId !== safeModeId);
      const reason = unsafeMode
        ? "源或目标权限模式不满足安全映射，无法原地切换"
        : "当前环境不支持原地跨 Provider 切换或缺少目标模型";
      await disarmSilentInPlace(pending, {
        ...(unsafeMode || pending.strategy !== "auto" ? { circuitBreakerReason: reason } : {}),
        replayReason: reason,
      });
      logFailure(
        "failed",
        `execute=${Boolean(deps.executeInPlaceSwitch)}, targetModel=${pending.targetModel ?? "null"}, safeModeId=${safeModeId ?? "null"}`,
      );
      return { ok: false as const, code: "failed" as const, error: reason };
    }
    if (paseo.providers?.listAvailable) {
      const availability = await paseo.providers.listAvailable().catch(() => null);
      if (
        availability &&
        !availability.error &&
        availability.providers &&
        !availability.providers.some((p) => p.provider === pending.targetProvider && p.available)
      ) {
        const reason = `目标 Provider ${pending.targetProvider} 未安装或不可用`;
        // 运行态临时不可用不写配置级熔断，仅解除当前静默拦截以便恢复后重试或回退。
        await disarmSilentInPlace(pending);
        logFailure("failed", reason);
        return { ok: false as const, code: "failed" as const, error: reason };
      }
    }
    if (paseo.providers?.listModes) {
      const modes = await paseo.providers.listModes(pending.targetProvider).catch(() => null);
      if (modes && !modes.error && modes.modes && !modes.modes.some((m) => m.id === safeModeId)) {
        const reason = `目标 Provider ${pending.targetProvider} 不支持权限模式 ${safeModeId}`;
        await disarmSilentInPlace(pending, {
          ...(pending.strategy === "auto" ? {} : { circuitBreakerReason: reason }),
          replayReason: reason,
        });
        logFailure("failed", reason);
        return { ok: false as const, code: "failed" as const, error: reason };
      }
    }
    if (paseo.providers?.listModels) {
      const catalog = await paseo.providers.listModels(pending.targetProvider).catch(() => null);
      if (catalog && !catalog.error && catalog.models) {
        const selected = catalog.models.find((m) => m.id === pending.targetModel);
        if (
          !selected ||
          selected.isSelectable === false ||
          (pending.targetThinkingOptionId &&
            selected.thinkingOptions &&
            !selected.thinkingOptions.some((t) => t.id === pending.targetThinkingOptionId))
        ) {
          const reason = `目标 Provider ${pending.targetProvider} 不支持模型 ${pending.targetModel} 或对应思考强度`;
          await disarmSilentInPlace(pending, {
            ...(pending.strategy === "auto" ? {} : { circuitBreakerReason: reason }),
            replayReason: reason,
          });
          logFailure("failed", reason);
          return { ok: false as const, code: "failed" as const, error: reason };
        }
      }
    }
    const sourceSessionId = pending.sourceSessionId || (await switchSessionId(deps, snap));
    if (!sourceSessionId) {
      const reason = "无法核实当前会话的底层 session ID";
      await disarmSilentInPlace(pending, { replayReason: reason });
      logFailure("failed", "无法核实源会话 sourceSessionId");
      return { ok: false as const, code: "failed" as const, error: reason };
    }
    // 临发前重读最新持久化状态并复核宿主身份同源约束，防止异步预检期间出现接力记录或宿主漂移。
    const latestState = await deps.store.getAgentState(agentId);
    const lateGuard = await guardNativeConflict(pending, session, latestState, earlyNativeServerId);
    if (lateGuard.blocked) return lateGuard.blocked;
    const recovery = lateGuard.recovery;
    const switchRecord: PendingInPlaceSwitchRecord = {
      ...compactRecord,
      recovery,
      sourceSessionId,
      targetProvider: pending.targetProvider,
      targetModel: pending.targetModel,
      targetModeId: safeModeId,
      ...(pending.targetThinkingOptionId ? { targetThinkingOptionId: pending.targetThinkingOptionId } : {}),
      phase: "dispatched",
    };
    const signal = scheduler.trackInPlace(agentId);
    if (signal.aborted) {
      logFailure("route_conflict", "scheduler.trackInPlace signal 已中止");
      return bumpPhase1Transient(pending, "route_conflict", "原地交接已被取消");
    }
    await deps.store.updateAgentState(agentId, (prev) => ({
      ...prev,
      pendingInPlaceSwitch: switchRecord,
    }));
    preparedNative = { pending, switchRecord, safeModeId, signal, finalPrompt };
    return null;
  });

  if (phase1Result !== null) {
    if (replayHolder.value) {
      const replay = replayHolder.value;
      const replayRes = await replayInterceptedMessagesToSession({
        deps,
        paseo,
        session: paseo.agents.ref(agentId),
        agentId,
        pending: replay.pending,
        messages: replay.messages,
        reason: replay.reason,
        expectedServerId: replay.expectedServerId,
        skipNativeGuardNotice: true,
      });
      if (replayRes.blockedByNativeGuard) {
        input.onHookNoticeControl?.({ mode: "manual_verify", status: "unconfirmed" });
        return {
          ok: false as const,
          code: "route_conflict" as const,
          error: nativeConflictErrorText(replayRes.blockedByNativeGuard),
        };
      }
    } else if (input.hookIntercepted && !disarmedInPhase1) {
      // 仅当未发生确定性解除且 pendingSilentInPlace 仍为可重试状态时，才补写已被 Hook 消费的 marker；确定性失败严禁重武装。
      await deps.store.syncSilentHookMarkerForAgent(agentId).catch(() => undefined);
    }
    return nativeConflictBlocked ?? phase1Result;
  }

  const dispatch = preparedNative!;
  const execute = deps.executeInPlaceSwitch!;
  const canDispatch = async () => {
    const state = await deps.store.getAgentState(agentId);
    // 仅检查外部 context_route 待执行路由锁（hasPendingModelRoute），避免误命中 ModelRouter 本次自身 inFlightAgents 导致自锁。
    return (
      !dispatch.signal.aborted && !state.handoffTargetAgentId && !state.nativeFallback && !state.pendingInitialPrompt &&
      switchIdentity(paseo.agents.ref(agentId), agentId)?.serverId === dispatch.switchRecord.recovery?.serverId &&
      !deps.hasPendingModelRoute?.(agentId) &&
      state.pendingInPlaceSwitch?.resumeMessageId === dispatch.switchRecord.resumeMessageId
    );
  };

  let switchResult: Awaited<ReturnType<typeof execute>>;
  try {
    switchResult = await execute(
      agentId,
      {
        provider: dispatch.switchRecord.targetProvider,
        model: dispatch.switchRecord.targetModel,
        modeId: dispatch.safeModeId,
        thinkingOptionId: dispatch.switchRecord.targetThinkingOptionId,
        messageId: dispatch.switchRecord.resumeMessageId,
        activeTurnBehavior: "queue",
        text: dispatch.finalPrompt,
      },
      {
        serverId: dispatch.switchRecord.recovery?.serverId,
        fromProvider: dispatch.switchRecord.sourceProvider,
        sourceTurnId: dispatch.switchRecord.sourceTurnId,
        canDispatch,
      },
    );
  } catch (err) {
    // 非确认性异常可能已被服务端受理，保守保留 switchRecord 并进入 reviewSwitch 对账，不重复派发。
    logger.warn(`[context-handoff] ${agentId} 静默原地切换派发异常，转入复核对账`, redactSecrets(errorText(err)));
    return deps.store.withAgentLock(agentId, async () => {
      await deps.store.clearPendingSilentInPlace(agentId, dispatch.pending.sourceTurnId);
      await deps.store.clearSilentInterceptReceipt?.(agentId);
      armSwitchReview(deps, paseo, agentId, dispatch.switchRecord);
      deps.onSilentHandoffStateChange?.();
      return { ok: true as const, agentId, mode: "native_switch" as const };
    });
  }

  const phase2Result = await deps.store.withAgentLock(agentId, async () => {
    const isSessionStillAlive = () => {
      const ref = paseo.agents.ref(agentId);
      const liveSnap = typeof ref.current === "function" ? ref.current() : null;
      return Boolean(
        !ref.archivedAt &&
          !liveSnap?.archivedAt &&
          liveSnap?.status !== "closed" &&
          !deps.ledgerStore?.isArchived(agentId),
      );
    };
    if (!switchResult.ok && switchResult.code === "switch_rpc_rejected") {
      input.onHookNoticeControl?.({ mode: "suppress" });
      const expectedServerId = dispatch.switchRecord.recovery?.serverId;
      const isSameHost = () =>
        Boolean(expectedServerId && switchIdentity(paseo.agents.ref(agentId), agentId)?.serverId === expectedServerId);
      const sameScheduler = !scheduler.isDisposed() && scheduler === getScheduler(deps);
      const sameHostBefore = isSameHost();
      const recordedRejected = sameScheduler && sameHostBefore
        ? await reconcileRejectedSwitch(deps, paseo, agentId, dispatch.switchRecord, scheduler)
        : false;
      const stillValid = !scheduler.isDisposed() && scheduler === getScheduler(deps) && isSameHost();
      let clearedSilent = false;
      let retainedSupersededCount = 0;
      if (stillValid) {
        const incoming = buildIncomingIntercept(dispatch.pending);
        const recordedAt = (deps.now ? deps.now() : new Date()).toISOString();
        await deps.store.updateAgentState(agentId, (prev) => {
          const matchesPending = prev.pendingSilentInPlace?.sourceTurnId === dispatch.pending.sourceTurnId;
          // 仅在同代消息 ID/源回合/宿主一致、确为 superseded 且未确认投递时，将暂存与当前 Hook 原文随同次原子更新写入人工核实记录；
          // 单纯 completed/failed/canceled 绝不误判，且完整保留既有终态与新代记录。
          const isSameSupersededUnconfirmed =
            !recordedRejected &&
            !prev.pendingInPlaceSwitch &&
            prev.lastSwitchReceipt?.status === "superseded" &&
            !prev.lastSwitchReceipt.turnId &&
            prev.lastSwitchReceipt.messageId === dispatch.switchRecord.resumeMessageId &&
            prev.lastSwitchReceipt.sourceTurnId === dispatch.switchRecord.sourceTurnId &&
            prev.lastSwitchReceipt.sourceAgentId === agentId &&
            prev.lastSwitchReceipt.serverId === expectedServerId;
          const supersededMessages = isSameSupersededUnconfirmed
            ? mergeRetainedInterceptedMessages(
                matchesPending
                  ? prev.pendingSilentInPlace?.retainedInterceptedMessages
                  : dispatch.pending.retainedInterceptedMessages,
                incoming,
              )
            : [];
          if (!matchesPending && supersededMessages.length === 0) {
            return prev;
          }
          const next: AgentHandoffRecord = { ...prev };
          if (matchesPending) {
            delete next.pendingSilentInPlace;
            clearedSilent = true;
          }
          if (supersededMessages.length > 0) {
            const updatedUnreplayed = appendUnreplayedSilentIntercept(prev.unreplayedSilentIntercept, {
              sourceTurnId: dispatch.pending.sourceTurnId,
              reason: "superseded_late_reject",
              handoffFilePath: dispatch.pending.handoffFilePath,
              newMessages: supersededMessages,
              recordedAt,
            });
            if (updatedUnreplayed) {
              next.unreplayedSilentIntercept = updatedUnreplayed;
              retainedSupersededCount = supersededMessages.length;
            }
          }
          return next;
        });
        await deps.store.clearSilentInterceptReceipt?.(agentId, dispatch.pending.sourceTurnId);
        if (clearedSilent) {
          deps.onSilentHandoffStateChange?.();
        }
      }
      logFailure(
        "failed",
        `executeInPlaceSwitch 返回 switch_rpc_rejected (recordedRejected=${recordedRejected}, clearedSilent=${clearedSilent}, retainedSupersededCount=${retainedSupersededCount}, sameHost=${sameHostBefore}, disposed=${scheduler.isDisposed()})`,
      );
      return { ok: false as const, code: "failed" as const, error: "宿主拒绝切换，原消息结果待核实，勿重复投递。" };
    }
    if (!switchResult.ok && switchResult.code === "switch_busy") {
      await deps.store.finishInPlaceSwitch(agentId, dispatch.switchRecord.resumeMessageId);
      scheduler.cancelInPlace(agentId);
      const currentPending = (await deps.store.getAgentState(agentId)).pendingSilentInPlace;
      const nextRetryCount = (currentPending?.transientRetryCount ?? dispatch.pending.transientRetryCount ?? 0) + 1;
      logFailure(
        "route_conflict",
        `executeInPlaceSwitch 返回 switch_busy (attempt=${nextRetryCount}): ${switchResult.error ?? "busy"}`,
      );
      if (nextRetryCount > MAX_SILENT_IN_PLACE_TRANSIENT_RETRIES) {
        await disarmSilentInPlace(dispatch.pending, {
          allowReplay: isSessionStillAlive(),
          replayReason: "原地切换连续冲突已达重试上限",
          expectedServerId: dispatch.switchRecord.recovery?.serverId,
        });
        return {
          ok: false as const,
          code: "route_conflict" as const,
          error: "原地切换连续冲突已达重试上限，已取消静默原地拦截，请调整配置或新开会话",
        };
      }
      await persistRetainedOnRetry(dispatch.pending, nextRetryCount);
      await deps.store.syncSilentHookMarkerForAgent(agentId).catch(() => undefined);
      return {
        ok: false as const,
        code: "route_conflict" as const,
        error: "当前会话已有进行中的切换或路由任务，请稍后再试",
      };
    }

    if (!switchResult.ok && switchResult.kind === "confirmed_failure") {
      await deps.store.finishInPlaceSwitch(agentId, dispatch.switchRecord.resumeMessageId);
      scheduler.cancelInPlace(agentId);
      if (switchResult.code === "source_changed") {
        await disarmSilentInPlace(dispatch.pending, {
          allowReplay: isSessionStillAlive(),
          replayReason: "源会话已变化，已取消原地交接",
          expectedServerId: dispatch.switchRecord.recovery?.serverId,
        });
        logFailure("provider_changed", `executeInPlaceSwitch 返回 source_changed: ${switchResult.error ?? ""}`);
        return { ok: false as const, code: "provider_changed" as const, error: "源会话已变化，已取消原地交接" };
      }
      const currentPending = (await deps.store.getAgentState(agentId)).pendingSilentInPlace;
      const nextRetryCount = (currentPending?.transientRetryCount ?? dispatch.pending.transientRetryCount ?? 0) + 1;
      logFailure(
        "failed",
        `executeInPlaceSwitch 确认失败 (${switchResult.code}, attempt=${nextRetryCount}): ${switchResult.error ?? ""}`,
      );
      if (nextRetryCount > MAX_SILENT_IN_PLACE_TRANSIENT_RETRIES) {
        await disarmSilentInPlace(dispatch.pending, {
          allowReplay: isSessionStillAlive(),
          replayReason: "原地切换连续连接失败已达重试上限",
          expectedServerId: dispatch.switchRecord.recovery?.serverId,
        });
        return {
          ok: false as const,
          code: "failed" as const,
          error: "原地切换连续连接失败已达重试上限，已取消静默原地拦截，请切换模式或新开会话",
        };
      }
      await persistRetainedOnRetry(dispatch.pending, nextRetryCount);
      // 未超重试上限且 pendingSilentInPlace 仍在：原文已落盘并清理回执，可安全补写 marker 等待下次重试合并送达。
      await deps.store.syncSilentHookMarkerForAgent(agentId).catch(() => undefined);
      return {
        ok: false as const,
        code: "failed" as const,
        error: input.hookIntercepted
          ? "原地切换连接失败，请重试"
          : "原地切换连接失败，草稿已保留，请重试",
      };
    }

    await deps.store.clearPendingSilentInPlace(agentId, dispatch.pending.sourceTurnId);
    await deps.store.clearSilentInterceptReceipt?.(agentId);
    armSwitchReview(deps, paseo, agentId, dispatch.switchRecord);
    deps.onSilentHandoffStateChange?.();
    logger.info(
      `[context-handoff] ${agentId} 已触发静默原地切换 -> ${dispatch.switchRecord.resolvedProviderModel}`,
    );
    return { ok: true as const, agentId, mode: "native_switch" as const };
  });

  if (replayHolder.value) {
    const replay = replayHolder.value;
    const replayRes = await replayInterceptedMessagesToSession({
      deps,
      paseo,
      session: paseo.agents.ref(agentId),
      agentId,
      pending: replay.pending,
      messages: replay.messages,
      reason: replay.reason,
      expectedServerId: replay.expectedServerId,
      skipNativeGuardNotice: true,
    });
    if (replayRes.blockedByNativeGuard) {
      input.onHookNoticeControl?.({ mode: "manual_verify", status: "unconfirmed" });
      return {
        ok: false as const,
        code: "route_conflict" as const,
        error: nativeConflictErrorText(replayRes.blockedByNativeGuard),
      };
    }
  }
  return nativeConflictBlocked ?? phase2Result;
}

/** 路径 B1 RPC：点击「忽略」Pill 时清除该回合待静默原地交接状态（保留磁盘摘要文件）。 */
export async function dismissSilentInPlaceHandoff(
  deps: HandoffEngineDeps,
  input: { agentId: string; expectedTurnId?: string },
): Promise<{ ok: boolean; dismissed: boolean }> {
  const agentId = input.agentId.trim();
  return deps.store.withAgentLock(agentId, async () => {
    const dismissed = await deps.store.clearPendingSilentInPlace(agentId, input.expectedTurnId);
    if (dismissed) {
      await deps.store.clearSilentInterceptReceipt?.(agentId);
      deps.onSilentHandoffStateChange?.();
    }
    return { ok: true, dismissed };
  });
}
