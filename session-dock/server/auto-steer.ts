import { createHash } from "node:crypto";
import type { AgentTimelineItem, JsonValue } from "@getpaseo/protocol/agent-types";
import {
  buildActiveTurnEvaluationEntries,
  evaluateSessionHud,
  toEpochMs,
  type LiveIssue,
  type SessionHudEvaluation,
} from "../shared/hud-rules";
import type { AutoSteerInfo, TriggerSteerOutputSchema } from "../shared/rpc";
import { sessionDockSettingsSchema, type SessionDockSettings } from "../shared/settings";
import { isEligibleDockParent, resolveParentAgentId } from "../shared/subagents";
import type { z } from "zod";
import { isIgnoredHelperAgent, type HookAgentLike, type ServerAgentSnapshotLike } from "./hooks";
import { redactSecrets } from "./redact";
import {
  parseStructuredRequestId,
  type AutoSteerRecord,
  type ManualSteerRequestRecord,
  type SessionDockStateStore,
} from "./state";

// 原因：锁定自动 Steer 最小冷却下限（300s）、单回合最大次数（2）及明确拒绝短退避（30s）；业务背景：落实 DEC-SD001-04 防无限纠偏循环；影响范围：auto-steer.ts。
export const AUTO_STEER_MIN_COOLDOWN_MS = 300_000;
export const AUTO_STEER_MAX_PER_TURN = 2;
export const AUTO_STEER_FAILURE_BACKOFF_MS = 30_000;
// 原因：连续明确拒绝失败达到上限后判定无法自愈并触发 P0 耗尽告警；业务背景：Contract-3 焊点 3 通知触发边界；影响范围：AutoSteerController。
export const AUTO_STEER_MAX_CONSECUTIVE_FAILURES = 3;
const MAX_CONSECUTIVE_FAILURE_ENTRIES = 512;

// 原因：定义服务端固定安全 Steer 指令模板（严禁拼接时间线或模型自由文本）；业务背景：防止 Prompt 注入并保证纠偏一致性；影响范围：自动与手动 Steer。
export const FIXED_AUTO_STEER_TEMPLATE =
  "[Session Dock] 系统检测到当前工具调用可能陷入重复循环或同类参数错误。请先暂停重复执行，检查前序失败原因与上下文假设，切换排查路径或调整参数后再继续推进。";

export const FIXED_MANUAL_STEER_TEMPLATE =
  "[Session Dock] 用户请求人工纠偏当前执行轨迹：请暂停当前重复或阻塞动作，核对目标任务与既有进展，说明卡点并改用更直接有效的下一步方案继续推进。";

export type TriggerSteerOutput = z.output<typeof TriggerSteerOutputSchema>;

export interface AutoSteerTimelineEntryLike {
  readonly item: AgentTimelineItem;
  readonly turnId?: string | null;
  readonly timestamp?: string | number | null;
  // 原因：补充可选 startedAt/createdAt 可信时间字段以支持运行中工具起始时间回退；业务背景：对齐客户端 slow_tool 判定；影响范围：AutoSteerTimelineEntryLike。
  readonly startedAt?: string | number | null;
  readonly createdAt?: string | number | null;
}

export interface AutoSteerAgentSnapshotLike {
  readonly id: string;
  readonly workspaceId?: string | null;
  readonly provider: string;
  readonly cwd?: string;
  readonly title?: string | null;
  readonly status: "initializing" | "idle" | "running" | "error" | "closed";
  readonly parentAgentId?: string | null;
  readonly labels?: Readonly<Record<string, string>>;
  readonly metadata?: Readonly<Record<string, JsonValue>>;
  readonly background?: boolean;
  readonly internal?: boolean;
  readonly archivedAt?: string | null;
  readonly pendingPermissions?: readonly unknown[] | null;
  readonly activeTurn?: { readonly turnId: string; readonly startedAt?: string | null } | null;
  readonly updatedAt?: string;
  // 原因：补充可选 lastActivityAt 字段以透传给 evaluateSessionHud；业务背景：修复客户端与服务端 stuck 停滞基准不一致；影响范围：AutoSteerAgentSnapshotLike 与 triggerManualSteer。
  readonly lastActivityAt?: string | number | null;
}

export interface AutoSteerAgentHandleLike {
  readonly archivedAt?: string | null;
  readonly activeTurn?: { readonly turnId: string; readonly startedAt?: string | null } | null;
  current(): AutoSteerAgentSnapshotLike | null;
  refresh(): Promise<{ agent: AutoSteerAgentSnapshotLike } | null>;
  reload?(): Promise<unknown>;
  timeline: {
    refetch(options?: {
      direction?: "tail" | "before" | "after";
      limit?: number;
      projection?: "projected" | "canonical";
      wholeTurns?: boolean;
    }): Promise<{ entries: readonly AutoSteerTimelineEntryLike[] }>;
  };
  send(text: string, options?: { activeTurnBehavior?: "steer" | "interrupt" | "queue" }): Promise<unknown>;
}

export interface AutoSteerPaseoLike {
  readonly hostId?: string;
  readonly serverId?: string;
  agents: {
    ref(id: string): AutoSteerAgentHandleLike;
    list?: (options?: Record<string, unknown>) => Promise<{
      entries?: ReadonlyArray<{ agent?: AutoSteerAgentSnapshotLike } | AutoSteerAgentSnapshotLike>;
    }>;
  };
}

export type EligibleMainAgentResult =
  | {
      ok: true;
      handle: AutoSteerAgentHandleLike;
      agent: AutoSteerAgentSnapshotLike;
    }
  | {
      ok: false;
      code: "INVALID_TARGET";
      message: string;
    };

export interface AutoSteerEvalResult {
  readonly steered: boolean;
  readonly reason: string;
  readonly turnId?: string;
  readonly issueKey?: string;
  readonly error?: string;
}

export interface AutoSteerAuditLog {
  readonly agentId: string;
  readonly turnId: string;
  readonly source: "poll" | "hook" | "manual";
  readonly issueKey: string;
  readonly result: "sent" | "rejected" | "unknown_error" | "failed";
  readonly at: number;
}

// 原因：向调用方上报高危监工告警、Auto-Steer 耗尽与健康恢复事件（供 Contract-3 桌面通知与 attention-bridge 消费）；业务背景：解耦通知通道避免影响纯单测；影响范围：AutoSteerController 与 index.server.ts。
export type AutoSteerAlertEvent =
  | {
      type: "exhausted";
      agent: AutoSteerAgentSnapshotLike;
      turnId: string;
      exhaustedReason: "max_per_turn" | "consecutive_failures";
      hudEval: SessionHudEvaluation;
      source: "poll" | "hook";
      consecutiveFailures?: number;
    }
  | {
      type: "high_issue";
      agent: AutoSteerAgentSnapshotLike;
      turnId: string;
      hudEval: SessionHudEvaluation;
      source: "poll" | "hook";
      steerReason: string;
    }
  | {
      type: "healthy";
      agentId: string;
      turnId: string;
    };

export interface EvaluateAndMaybeSteerOptions {
  activeSubagents?: readonly AutoSteerAgentSnapshotLike[];
}

export interface AutoSteerControllerOptions {
  store: SessionDockStateStore;
  getSettings?: () => SessionDockSettings;
  now?: () => number;
  logger?: Pick<Console, "info" | "warn" | "error">;
  autoSteerPrompt?: string;
  manualSteerPrompt?: string;
  backoffMs?: number;
  maxConsecutiveFailures?: number;
  onAlert?: (event: AutoSteerAlertEvent) => void | Promise<void>;
}

const UNCERTAIN_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ERR_ABORTED",
  "ABORT_ERR",
  // 原因：补充 Paseo daemon 断连与请求超时错误码；业务背景：断连或 ACK 超时后投递结果未知，须保留 inflight 与 300s 冷却防重发；影响范围：isUncertainSendError。
  "DAEMON_CONNECTION_LOST",
  "DAEMON_REQUEST_TIMEOUT",
]);

const UNCERTAIN_ERROR_RE =
  // 原因：补充 connection lost / daemon_connection_lost 及 SDK "No response to ... after" 超时特征；业务背景：与错误码双保险识别未知投递异常；影响范围：isUncertainSendError。
  /timeout|timed out|etimedout|econnreset|socket hang up|network|aborted|unknown|connection lost|daemon_connection_lost|no response to .* after/i;

// 原因：仅将明确协议/状态未投递拒绝错误纳入回滚白名单；业务背景：闭合 P1-02 默认保守按 unknown_error 保留配额与 300s 冷却；影响范围：isExplicitRejectedSendError。
const EXPLICIT_REJECTED_ERROR_CODES = new Set([
  "AGENT_NOT_FOUND",
  "AGENT_NOT_RUNNING",
  "AGENT_STOPPED",
  "AGENT_CLOSED",
  "AGENT_ARCHIVED",
  "INVALID_REQUEST",
  "INVALID_PARAMS",
  "INVALID_ARGUMENT",
  "BAD_REQUEST",
  "VALIDATION_ERROR",
  "NOT_FOUND",
  "FORBIDDEN",
  "UNAUTHORIZED",
]);

const EXPLICIT_REJECTED_ERROR_RE =
  /\b(?:agent[_\s-]+(?:stopped|not[_\s-]+found|not[_\s-]+running|closed|archived)|invalid[_\s-]+(?:request|params?|arguments?|input)|rejected|invalid|bad[_\s-]+request|http\s*4(?:0[0-79]|[1-9]\d))\b/i;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 原因：计算手动 Steer 请求绑定载荷哈希，绑定 hostId/agentId/expectedTurnId/issueKey 与固定提示词；业务背景：同键异参触发 REQUEST_ID_CONFLICT；影响范围：triggerManualSteer。
function computeManualSteerPayloadHash(params: {
  hostId: string;
  agentId: string;
  expectedTurnId: string;
  issueKey: string | null;
  prompt: string;
}): string {
  return createHash("sha256")
    .update(JSON.stringify([params.hostId, params.agentId, params.expectedTurnId, params.issueKey, params.prompt]))
    .digest("hex")
    .slice(0, 16);
}

// 原因：将账本中既有的 ManualSteerRequestRecord 映射为线协议响应 DTO，严格维持 unknown_after_send/reserved_pre_send 不返回 executed:false；业务背景：CONTRACT-MOB001-session-dock-04；影响范围：triggerManualSteer 幂等重放。
function formatReplayedLedgerOutput(existing: ManualSteerRequestRecord): TriggerSteerOutput {
  if (existing.status === "sent") {
    return {
      ok: true,
      code: "OK",
      message: existing.message,
      requestId: existing.requestId,
      replayed: true,
      executed: true,
      outcome: "sent",
      autoSteer: existing.autoSteer,
      autoSteerSnapshot: existing.autoSteer,
    };
  }
  if (existing.status === "reserved_pre_send") {
    return {
      ok: false,
      code: "SEND_IN_PROGRESS",
      message: existing.message,
      requestId: existing.requestId,
      replayed: false,
      outcome: "reserved_pre_send",
      autoSteer: existing.autoSteer,
      autoSteerSnapshot: existing.autoSteer,
    };
  }
  if (existing.status === "unknown_after_send") {
    return {
      ok: false,
      code: "SEND_FAILED",
      message: existing.message,
      requestId: existing.requestId,
      replayed: true,
      outcome: "unknown_after_send",
      autoSteer: existing.autoSteer,
      autoSteerSnapshot: existing.autoSteer,
    };
  }
  const rejectedCode = existing.code as Exclude<
    Extract<TriggerSteerOutput, { ok: false }>["code"],
    "SEND_FAILED" | "SEND_IN_PROGRESS" | "REQUEST_ID_CONFLICT" | "REQUEST_ID_EXPIRED_OR_UNKNOWN" | "LEDGER_FULL_IN_FLIGHT"
  >;
  return {
    ok: false,
    code: rejectedCode,
    message: existing.message,
    requestId: existing.requestId,
    replayed: true,
    executed: false,
    outcome: "rejected_pre_send",
    autoSteer: existing.autoSteer,
    autoSteerSnapshot: existing.autoSteer,
  };
}

// 原因：识别超时/断连等投递结果未知异常；业务背景：优先归入 unknown_error 保留配额与 300s 冷却；影响范围：isExplicitRejectedSendError。
function isUncertainSendError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const errObj = error as { code?: unknown; name?: unknown };
    if (typeof errObj.code === "string" && UNCERTAIN_ERROR_CODES.has(errObj.code.toUpperCase())) {
      return true;
    }
    if (errObj.name === "AbortError" || errObj.name === "TimeoutError") {
      return true;
    }
  }
  return UNCERTAIN_ERROR_RE.test(errorText(error));
}

// 原因：白名单判定明确协议未投递拒绝（非断线非超时）；业务背景：仅白名单拒绝才释放 inflight 回滚计数并进入 30s 短退避；影响范围：evaluateAndMaybeSteer。
function isExplicitRejectedSendError(error: unknown): boolean {
  if (isUncertainSendError(error)) {
    return false;
  }
  if (error && typeof error === "object") {
    const errObj = error as { code?: unknown; status?: unknown; statusCode?: unknown };
    if (typeof errObj.code === "string" && EXPLICIT_REJECTED_ERROR_CODES.has(errObj.code.toUpperCase())) {
      return true;
    }
    const httpStatus =
      typeof errObj.status === "number"
        ? errObj.status
        : typeof errObj.statusCode === "number"
          ? errObj.statusCode
          : null;
    if (httpStatus !== null && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408) {
      return true;
    }
  }
  return EXPLICIT_REJECTED_ERROR_RE.test(errorText(error));
}

function toHookAgentLike(agent: AutoSteerAgentSnapshotLike): HookAgentLike {
  return {
    id: agent.id,
    workspaceId: agent.workspaceId ?? null,
    parentAgentId: agent.parentAgentId ?? null,
    provider: agent.provider,
    cwd: agent.cwd ?? "",
    title: agent.title ?? null,
    background: Boolean(agent.background),
    metadata: agent.metadata ?? {},
    labels: agent.labels,
  };
}

// 原因：拆分基础会话资格校验供顶层主会话与合格子 Agent 共用；业务背景：消除主/子校验重复并统一过滤归档、后台、内部、helper 与无工作区会话；影响范围：server/auto-steer.ts、server/rpc.ts。
export function isAgentSnapshotBaseEligible(
  agent: AutoSteerAgentSnapshotLike,
  handleArchivedAt?: string | null,
): boolean {
  if (handleArchivedAt) return false;
  const hookLike = toHookAgentLike(agent);
  if (isIgnoredHelperAgent(hookLike, agent as unknown as ServerAgentSnapshotLike)) {
    return false;
  }
  return isEligibleDockParent({
    archivedAt: agent.archivedAt,
    background: agent.background,
    internal: agent.internal,
    workspaceId: agent.workspaceId ?? undefined,
  });
}

function isAgentSnapshotEligible(
  agent: AutoSteerAgentSnapshotLike,
  handleArchivedAt?: string | null,
): boolean {
  if (!isAgentSnapshotBaseEligible(agent, handleArchivedAt)) {
    return false;
  }
  return resolveParentAgentId(agent) === null;
}

// 原因：判断运行中工具是否自带协议原生 durationMs/durationSeconds；业务背景：优先采信原生耗时避免被时间线时间戳或首见时间覆盖；影响范围：resolveRunningToolFirstSeenAt。
function hasNativeToolDuration(item: AgentTimelineItem): boolean {
  if (item.type !== "tool_call" || !item.detail || typeof item.detail !== "object") {
    return false;
  }
  const detail = item.detail as Record<string, unknown>;
  return (
    (typeof detail.durationMs === "number" && Number.isFinite(detail.durationMs)) ||
    (typeof detail.durationSeconds === "number" && Number.isFinite(detail.durationSeconds))
  );
}

// 原因：从服务端时间线条目自身可信字段提取起点毫秒时间戳（按 startedAt > createdAt > timestamp）；业务背景：不采信外部 RPC 传参，支持无 durationMs 慢工具复核；影响范围：resolveRunningToolFirstSeenAt。
function resolveEntryTrustedTimestampMs(entry: AutoSteerTimelineEntryLike): number | null {
  const rawItem = entry.item as unknown as Record<string, unknown>;
  const detail =
    rawItem.detail && typeof rawItem.detail === "object"
      ? (rawItem.detail as Record<string, unknown>)
      : null;
  const candidates: unknown[] = [
    entry.startedAt,
    entry.createdAt,
    entry.timestamp,
    rawItem.startedAt,
    rawItem.createdAt,
    rawItem.timestamp,
    detail?.startedAt,
    detail?.createdAt,
  ];
  for (const candidate of candidates) {
    const ms = toEpochMs(candidate);
    if (ms !== null) return ms;
  }
  return null;
}

// 原因：抽取共享句柄刷新与基础快照资格校验 helper；业务背景：避免主会话与子 Agent 准入校验重复写 ref/refresh/异常脱敏逻辑；影响范围：assertEligibleMainAgent 与 assertEligibleSummaryOrManualSteerAgent。
async function fetchAndValidateBaseAgent(
  paseo: AutoSteerPaseoLike,
  agentId: string,
): Promise<EligibleMainAgentResult> {
  const trimmedId = agentId.trim();
  if (!trimmedId) {
    return { ok: false, code: "INVALID_TARGET", message: "agentId 不能为空" };
  }
  try {
    const handle = paseo.agents.ref(trimmedId);
    const refreshed = await handle.refresh();
    const agent = refreshed?.agent ?? null;
    if (!agent) {
      return { ok: false, code: "INVALID_TARGET", message: "目标会话不存在或不可访问" };
    }
    if (!isAgentSnapshotBaseEligible(agent, handle.archivedAt)) {
      return { ok: false, code: "INVALID_TARGET", message: "目标会话未归档/工作区/非辅助条件不满足" };
    }
    return { ok: true, handle, agent };
  } catch (error) {
    return {
      ok: false,
      code: "INVALID_TARGET",
      message: `校验目标会话失败: ${redactSecrets(errorText(error))}`,
    };
  }
}

/**
 * 统一校验目标会话是否为同宿主下合格的未归档顶层主会话（非子 Agent、非后台、非内部辅助会话），
 * 仅使用非中断的 `handle.refresh()`，严禁调用 `handle.reload()`。
 */
export async function assertEligibleMainAgent(
  paseo: AutoSteerPaseoLike,
  agentId: string,
): Promise<EligibleMainAgentResult> {
  const base = await fetchAndValidateBaseAgent(paseo, agentId);
  if (!base.ok) {
    return base;
  }
  if (resolveParentAgentId(base.agent) !== null) {
    return { ok: false, code: "INVALID_TARGET", message: "目标会话不是合格的顶层主会话" };
  }
  return base;
}

/**
 * 原因：新增摘要与手动 Steer 专用准入校验（放行合格顶层主会话及其直属合格子 Agent）；
 * 业务背景：支持对直属合格子 Agent 跑小模型进度摘要、查询 HUD 态与手动 Steer，同时确保自动 Steer 仍仅作用于顶层主会话；
 * 影响范围：triggerManualSteer、summarizer、server/rpc.ts。
 */
export async function assertEligibleSummaryOrManualSteerAgent(
  paseo: AutoSteerPaseoLike,
  agentId: string,
): Promise<EligibleMainAgentResult> {
  const base = await fetchAndValidateBaseAgent(paseo, agentId);
  if (!base.ok) {
    return base;
  }
  const parentId = resolveParentAgentId(base.agent);
  if (!parentId) {
    return base;
  }
  if (parentId === base.agent.id) {
    return { ok: false, code: "INVALID_TARGET", message: "目标子会话父级引用非法" };
  }
  // 原因：子 Agent 准入必须复核其父会话为合格顶层主会话；业务背景：拒绝孤儿、孙子或归属后台/已归档/内部主会话的子 Agent；影响范围：assertEligibleSummaryOrManualSteerAgent。
  const parentEligible = await assertEligibleMainAgent(paseo, parentId);
  if (!parentEligible.ok) {
    return { ok: false, code: "INVALID_TARGET", message: "目标子会话的父会话不是合格的顶层主会话" };
  }
  // 原因：父会话刷新期间子会话可能已进入权限等待、切回合、归档或改挂父会话，必须在父复核完成后最后再刷新子快照并同步校验归属与基础资格；业务背景：闭合 CR P1-3 发送前子快照过期竞态；影响范围：assertEligibleSummaryOrManualSteerAgent 与 triggerManualSteer。
  try {
    const latestRefreshed = await base.handle.refresh();
    const freshChild = latestRefreshed?.agent ?? null;
    if (!freshChild) {
      return { ok: false, code: "INVALID_TARGET", message: "目标会话不存在或不可访问" };
    }
    if (!isAgentSnapshotBaseEligible(freshChild, base.handle.archivedAt)) {
      return { ok: false, code: "INVALID_TARGET", message: "目标会话未归档/工作区/非辅助条件不满足" };
    }
    if (resolveParentAgentId(freshChild) !== parentId) {
      return { ok: false, code: "INVALID_TARGET", message: "目标子会话父级归属已变更" };
    }
    return { ok: true, handle: base.handle, agent: freshChild };
  } catch (error) {
    return {
      ok: false,
      code: "INVALID_TARGET",
      message: `复核目标子会话失败: ${redactSecrets(errorText(error))}`,
    };
  }
}

/**
 * 管理服务端自动 Steer 巡检/Hook 评估与手动 Steer RPC 唯一通道，
 * 保障按 `agentId` 串行占位、发前 `inflight` 落盘防重放、跨回合冷却与结果未知保守恢复。
 */
export class AutoSteerController {
  private readonly store: SessionDockStateStore;
  private readonly getSettings: () => SessionDockSettings;
  private readonly now: () => number;
  private readonly logger: Pick<Console, "info" | "warn" | "error">;
  private readonly autoSteerPrompt: string;
  private readonly manualSteerPrompt: string;
  private readonly backoffMs: number;
  private readonly maxConsecutiveFailures: number;
  private readonly onAlert?: (event: AutoSteerAlertEvent) => void | Promise<void>;
  private readonly agentLocks = new Map<string, Promise<void>>();
  // 原因：记录本进程生命周期内已确认新安全边界的 (agentId:turnId)；业务背景：进程重载后未确认新安全边界时跳过旧活跃回合；影响范围：重启恢复护栏。
  private readonly confirmedTurns = new Set<string>();
  // 原因：维护服务端可信的运行中工具首见时间观测（按 agentId\0turnId\0callId 隔离）；业务背景：闭合 CR P1-2 无 durationMs 且无条目时间戳的 slow_tool 复核；影响范围：resolveRunningToolFirstSeenAt。
  private readonly toolFirstSeenAt = new Map<string, number>();
  // 原因：记录同回合连续明确拒绝失败次数（有界进程内 Map，零改动 state.json 兼容旧版）；业务背景：达到退避上限无法自愈时触发 P0 耗尽告警；影响范围：AutoSteerController。
  private readonly consecutiveFailures = new Map<string, number>();
  private readonly auditLogs: AutoSteerAuditLog[] = [];

  constructor(options: AutoSteerControllerOptions) {
    this.store = options.store;
    this.getSettings = options.getSettings ?? (() => sessionDockSettingsSchema.parse({}));
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger ?? console;
    this.autoSteerPrompt = options.autoSteerPrompt ?? FIXED_AUTO_STEER_TEMPLATE;
    this.manualSteerPrompt = options.manualSteerPrompt ?? FIXED_MANUAL_STEER_TEMPLATE;
    this.backoffMs = options.backoffMs ?? AUTO_STEER_FAILURE_BACKOFF_MS;
    this.maxConsecutiveFailures = Math.max(1, options.maxConsecutiveFailures ?? AUTO_STEER_MAX_CONSECUTIVE_FAILURES);
    this.onAlert = options.onAlert;
  }

  /** 记录本进程中已确认开始的新回合安全边界。 */
  noteTurnStarted(agentId: string, turnId: string): void {
    if (!agentId || !turnId) return;
    this.confirmedTurns.add(`${agentId}:${turnId}`);
    // 原因：新回合开始时清理同 agentId 旧回合的 toolFirstSeenAt 与连续失败计数；业务背景：防止跨回合残留；影响范围：toolFirstSeenAt 与 consecutiveFailures。
    const prefix = `${agentId}\u0000`;
    const activePrefix = `${agentId}\u0000${turnId}\u0000`;
    const activeFailureKey = `${agentId}\u0000${turnId}`;
    for (const key of this.toolFirstSeenAt.keys()) {
      if (key.startsWith(prefix) && !key.startsWith(activePrefix)) {
        this.toolFirstSeenAt.delete(key);
      }
    }
    for (const key of this.consecutiveFailures.keys()) {
      if (key.startsWith(prefix) && key !== activeFailureKey) {
        this.consecutiveFailures.delete(key);
      }
    }
  }

  /** 会话归档或关闭时清理该会话的内存观测缓存，防止跨生命周期残留。 */
  clearAgent(agentId: string): void {
    const prefix = `${agentId}\u0000`;
    for (const key of this.toolFirstSeenAt.keys()) {
      if (key.startsWith(prefix)) {
        this.toolFirstSeenAt.delete(key);
      }
    }
    for (const key of this.consecutiveFailures.keys()) {
      if (key.startsWith(prefix)) {
        this.consecutiveFailures.delete(key);
      }
    }
  }

  private recordConsecutiveFailure(agentId: string, turnId: string): number {
    const key = `${agentId}\u0000${turnId}`;
    const next = (this.consecutiveFailures.get(key) ?? 0) + 1;
    this.consecutiveFailures.delete(key);
    while (this.consecutiveFailures.size >= MAX_CONSECUTIVE_FAILURE_ENTRIES) {
      const oldest = this.consecutiveFailures.keys().next().value;
      if (oldest === undefined) break;
      this.consecutiveFailures.delete(oldest);
    }
    this.consecutiveFailures.set(key, next);
    return next;
  }

  private clearConsecutiveFailure(agentId: string, turnId: string): void {
    this.consecutiveFailures.delete(`${agentId}\u0000${turnId}`);
  }

  private async emitAlertSafe(event: AutoSteerAlertEvent): Promise<void> {
    if (!this.onAlert) return;
    try {
      await this.onAlert(event);
    } catch (error) {
      this.logger.warn(
        `[session-dock] auto-steer 告警回调异常: ${redactSecrets(errorText(error))}`,
      );
    }
  }

  private async evaluateHudSnapshot(
    handle: AutoSteerAgentHandleLike,
    agent: AutoSteerAgentSnapshotLike,
    turnId: string,
    activeSubagents?: readonly AutoSteerAgentSnapshotLike[],
  ): Promise<SessionHudEvaluation> {
    const page = await handle.timeline.refetch({
      direction: "tail",
      limit: 120,
      wholeTurns: true,
    });
    const turnEntries = buildActiveTurnEvaluationEntries(page.entries, turnId);
    const evalNow = this.now();
    const firstSeenAt = this.resolveRunningToolFirstSeenAt(agent.id, turnId, turnEntries, evalNow);
    return evaluateSessionHud({
      items: turnEntries,
      firstSeenAt,
      activeSubagents,
      agentStatus: agent.status,
      updatedAt: agent.updatedAt ?? null,
      lastActivityAt: agent.lastActivityAt ?? null,
      activeTurnId: turnId,
      nowMs: evalNow,
    });
  }

  // 原因：为当前回合运行中工具计算服务端可信 firstSeenAt（原生 durationMs 优先不覆盖，其次条目可信时间戳，最后回退服务端首见时刻）；业务背景：闭合 CR P1-2 slow_tool 双端一致；影响范围：evaluateAndMaybeSteer 与 triggerManualSteer。
  private resolveRunningToolFirstSeenAt(
    agentId: string,
    turnId: string,
    entries: readonly AutoSteerTimelineEntryLike[],
    nowMs: number,
  ): Map<string, number> {
    const prefix = `${agentId}\u0000`;
    const activePrefix = `${agentId}\u0000${turnId}\u0000`;
    const terminalCallIds = new Set<string>();
    for (const entry of entries) {
      if (entry.item.type === "tool_call" && entry.item.status !== "running" && entry.item.callId) {
        terminalCallIds.add(entry.item.callId);
      }
    }
    for (const key of this.toolFirstSeenAt.keys()) {
      if (!key.startsWith(prefix)) continue;
      if (!key.startsWith(activePrefix) || terminalCallIds.has(key.slice(activePrefix.length))) {
        this.toolFirstSeenAt.delete(key);
      }
    }

    const firstSeenAt = new Map<string, number>();
    for (const entry of entries) {
      if (entry.item.type !== "tool_call" || entry.item.status !== "running") continue;
      const callId = typeof entry.item.callId === "string" ? entry.item.callId : "";
      if (!callId || hasNativeToolDuration(entry.item)) continue;

      const cacheKey = `${activePrefix}${callId}`;
      const entryTs = resolveEntryTrustedTimestampMs(entry);
      const prevSeen = this.toolFirstSeenAt.get(cacheKey);
      const resolved =
        prevSeen !== undefined
          ? entryTs !== null
            ? Math.min(prevSeen, entryTs)
            : prevSeen
          : (entryTs ?? nowMs);

      this.toolFirstSeenAt.set(cacheKey, resolved);
      while (this.toolFirstSeenAt.size > 2000) {
        const oldestKey = this.toolFirstSeenAt.keys().next().value;
        if (oldestKey === undefined) break;
        this.toolFirstSeenAt.delete(oldestKey);
      }
      firstSeenAt.set(`${turnId}:${callId}`, resolved);
    }
    return firstSeenAt;
  }

  /** 返回近期审计日志只读快照（用于诊断与测试断言）。 */
  getAuditLogs(): readonly AutoSteerAuditLog[] {
    return this.auditLogs;
  }

  // 原因：将 PersistedSessionDockState 同步格式化为 AutoSteerInfo DTO；业务背景：供 triggerManualSteer 在最终 refresh 后零 await 同步组装响应；影响范围：getAutoSteerInfo 与 triggerManualSteer。
  private formatAutoSteerInfo(
    state: Awaited<ReturnType<SessionDockStateStore["readState"]>>,
    agentId: string,
    activeTurnId?: string | null,
  ): AutoSteerInfo {
    const settings = this.getSettings();
    const maxPerTurn = Math.min(AUTO_STEER_MAX_PER_TURN, Math.max(1, settings.autoSteerMaxPerTurn));
    const record = state.autoSteerRecords?.[agentId];
    if (!record) {
      return {
        turnId: activeTurnId ?? null,
        count: 0,
        maxPerTurn,
        lastSteerAt: null,
        lastIssueKey: null,
      };
    }
    return {
      turnId: record.turnId,
      count: Math.min(AUTO_STEER_MAX_PER_TURN, Math.max(0, record.turnCount)),
      maxPerTurn,
      lastSteerAt:
        typeof record.lastSteerAt === "number" && record.lastSteerAt > 0
          ? new Date(record.lastSteerAt).toISOString()
          : null,
      lastIssueKey: record.lastIssueKey ?? null,
    };
  }

  /** 读取单主会话面向客户端 DTO 的自动 Steer 状态摘要。 */
  async getAutoSteerInfo(agentId: string, activeTurnId?: string | null): Promise<AutoSteerInfo> {
    const state = await this.store.readState();
    return this.formatAutoSteerInfo(state, agentId, activeTurnId);
  }

  private async withAgentLock<T>(agentId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.agentLocks.get(agentId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => gate);
    this.agentLocks.set(agentId, chained);

    await prev;
    try {
      return await task();
    } finally {
      release();
      if (this.agentLocks.get(agentId) === chained) {
        this.agentLocks.delete(agentId);
      }
    }
  }

  private recordAudit(entry: AutoSteerAuditLog): void {
    this.auditLogs.push(entry);
    if (this.auditLogs.length > 200) {
      this.auditLogs.shift();
    }
    const payload = JSON.stringify(entry);
    if (entry.result === "sent") {
      this.logger.info(`[session-dock] auto-steer ${payload}`);
    } else {
      this.logger.warn(`[session-dock] auto-steer ${payload}`);
    }
  }

  private evaluateGuardrail(
    agentId: string,
    turnId: string,
    record: AutoSteerRecord | undefined,
    settings: SessionDockSettings,
    nowMs: number,
  ): { allowed: true; sameTurnCount: number } | { allowed: false; reason: string } {
    if (!record) {
      return { allowed: true, sameTurnCount: 0 };
    }
    const cooldownMs = Math.max(AUTO_STEER_MIN_COOLDOWN_MS, settings.autoSteerCooldownSec * 1000);
    const maxPerTurn = Math.min(AUTO_STEER_MAX_PER_TURN, Math.max(1, settings.autoSteerMaxPerTurn));

    // 原因：进程重载后若发现磁盘记录的 turnId 与当前活跃回合一致且尚未在本进程确认新安全边界，则跳过旧活跃回合；业务背景：防止重启后对未知历史回合重复发 Steer；影响范围：重启恢复安全。
    if (
      record.turnId === turnId &&
      record.status !== "failed" &&
      !this.confirmedTurns.has(`${agentId}:${turnId}`)
    ) {
      return { allowed: false, reason: "unconfirmed_pre_restart_turn" };
    }

    if (record.status === "inflight") {
      const anchor = Math.max(record.lastAttemptAt, record.lastSteerAt);
      if (nowMs - anchor < cooldownMs) {
        return { allowed: false, reason: "inflight_cooldown" };
      }
    } else if (record.status === "sent") {
      const anchor = Math.max(record.lastSteerAt, record.lastAttemptAt);
      if (nowMs - anchor < cooldownMs) {
        return { allowed: false, reason: "cooldown" };
      }
    } else if (record.status === "failed") {
      const backoffUntil = record.backoffUntil ?? record.lastAttemptAt + this.backoffMs;
      if (nowMs < backoffUntil) {
        return { allowed: false, reason: "backoff" };
      }
      if (record.lastSteerAt > 0 && nowMs - record.lastSteerAt < cooldownMs) {
        return { allowed: false, reason: "cooldown" };
      }
    }

    const sameTurnCount = record.turnId === turnId ? record.turnCount : 0;
    if (sameTurnCount >= maxPerTurn) {
      return { allowed: false, reason: "max_per_turn" };
    }
    return { allowed: true, sameTurnCount };
  }

  /**
   * 评估指定顶层主会话是否命中高置信原地打转（`looping`），通过全部护栏后先写 `inflight` 占位再发送固定安全 Steer。
   */
  async evaluateAndMaybeSteer(
    paseo: AutoSteerPaseoLike,
    agentId: string,
    source: "poll" | "hook" = "poll",
    options?: EvaluateAndMaybeSteerOptions,
  ): Promise<AutoSteerEvalResult> {
    const settings = this.getSettings();
    if (!settings.autoSteerEnabled) {
      return { steered: false, reason: "disabled" };
    }

    return this.withAgentLock(agentId, async () => {
      const latestSettings = this.getSettings();
      if (!latestSettings.autoSteerEnabled) {
        return { steered: false, reason: "disabled" };
      }

      const eligible = await assertEligibleMainAgent(paseo, agentId);
      if (!eligible.ok) {
        return { steered: false, reason: "ineligible" };
      }

      const { handle, agent } = eligible;
      const turnId = agent.activeTurn?.turnId?.trim() ?? "";
      if (agent.status !== "running" || !turnId) {
        return { steered: false, reason: "not_running_or_no_turn" };
      }
      if (!Array.isArray(agent.pendingPermissions) || agent.pendingPermissions.length > 0) {
        return { steered: false, reason: "permission_pending" };
      }

      const initialState = await this.store.readState();
      const initialGuard = this.evaluateGuardrail(
        agentId,
        turnId,
        initialState.autoSteerRecords?.[agentId],
        latestSettings,
        this.now(),
      );
      if (!initialGuard.allowed) {
        if (this.onAlert) {
          try {
            const hudEval = await this.evaluateHudSnapshot(handle, agent, turnId, options?.activeSubagents);
            if (hudEval.activeHighIssues.length === 0) {
              this.clearConsecutiveFailure(agentId, turnId);
              await this.emitAlertSafe({ type: "healthy", agentId, turnId });
            } else if (initialGuard.reason === "max_per_turn") {
              await this.emitAlertSafe({
                type: "exhausted",
                agent,
                turnId,
                exhaustedReason: "max_per_turn",
                hudEval,
                source,
              });
            } else if (
              initialGuard.reason === "backoff" &&
              (this.consecutiveFailures.get(`${agentId}\u0000${turnId}`) ?? 0) >= this.maxConsecutiveFailures
            ) {
              await this.emitAlertSafe({
                type: "exhausted",
                agent,
                turnId,
                exhaustedReason: "consecutive_failures",
                hudEval,
                source,
                consecutiveFailures: this.consecutiveFailures.get(`${agentId}\u0000${turnId}`),
              });
            } else if (initialGuard.reason === "unconfirmed_pre_restart_turn") {
              await this.emitAlertSafe({
                type: "high_issue",
                agent,
                turnId,
                hudEval,
                source,
                steerReason: initialGuard.reason,
              });
            } else {
              // 原因：自动 Steer 冷却/退避窗口内不对 looping 重复抢发 P0 告警，仅放行 auto-steer 不处理的 repeat_fail/stuck 等非 looping 高危问题；业务背景：P3 静默与防刷屏；影响范围：evaluateAndMaybeSteer。
              const nonLoopingHigh = hudEval.activeHighIssues.filter((issue) => issue.kind !== "looping");
              if (nonLoopingHigh.length > 0) {
                await this.emitAlertSafe({
                  type: "high_issue",
                  agent,
                  turnId,
                  hudEval: {
                    ...hudEval,
                    liveIssues: hudEval.liveIssues.filter((issue) => issue.kind !== "looping"),
                    activeHighIssues: nonLoopingHigh,
                  },
                  source,
                  steerReason: initialGuard.reason,
                });
              }
            }
          } catch (error) {
            this.logger.warn(
              `[session-dock] 护栏拦截期复核高危告警失败 (${agentId}): ${redactSecrets(errorText(error))}`,
            );
          }
        }
        return { steered: false, reason: initialGuard.reason };
      }

      const page = await handle.timeline.refetch({
        direction: "tail",
        limit: 120,
        wholeTurns: true,
      });

      // 原因：最后一次异步读取返回后必须重新 refresh() 复核状态、回合与待审批权限；业务背景：消除异步窗口期内换回合或弹出权限导致的误发送；影响范围：自动 Steer 竞态安全。
      const postRead = await assertEligibleMainAgent(paseo, agentId);
      if (!postRead.ok) {
        return { steered: false, reason: "ineligible_after_refetch" };
      }
      const agent2 = postRead.agent;
      if (agent2.status !== "running") {
        return { steered: false, reason: "not_running_after_refetch" };
      }
      if (agent2.activeTurn?.turnId?.trim() !== turnId) {
        return { steered: false, reason: "turn_changed" };
      }
      if (!Array.isArray(agent2.pendingPermissions) || agent2.pendingPermissions.length > 0) {
        return { steered: false, reason: "permission_pending_after_refetch" };
      }

      // 原因：复用 shared/hud-rules.ts 共享的活跃回合取证窗口构造方法，确保自动 Steer 与客户端完全同源；业务背景：CR P1-2 残留收口；影响范围：evaluateAndMaybeSteer。
      const turnEntries = buildActiveTurnEvaluationEntries(page.entries, turnId);
      const evalNow = this.now();
      const firstSeenAt = this.resolveRunningToolFirstSeenAt(agentId, turnId, turnEntries, evalNow);
      const hudEval = evaluateSessionHud({
        items: turnEntries,
        firstSeenAt,
        activeSubagents: options?.activeSubagents,
        agentStatus: agent2.status,
        updatedAt: agent2.updatedAt ?? null,
        lastActivityAt: agent2.lastActivityAt ?? null,
        activeTurnId: turnId,
        nowMs: evalNow,
      });

      const loopingIssue = hudEval.liveIssues.find((issue) => issue.kind === "looping");
      if (!loopingIssue) {
        if (hudEval.activeHighIssues.length > 0) {
          await this.emitAlertSafe({
            type: "high_issue",
            agent: agent2,
            turnId,
            hudEval,
            source,
            steerReason: "no_looping_issue",
          });
        } else {
          this.clearConsecutiveFailure(agentId, turnId);
          await this.emitAlertSafe({ type: "healthy", agentId, turnId });
        }
        return { steered: false, reason: "no_looping_issue" };
      }

      // 原因：在发前持久化 inflight 占位并再次核查同 issueKey 与冷却边界；业务背景：防止投递成功但回写前重载导致重发；影响范围：state.json autoSteerRecords。
      const attemptNow = this.now();
      let prevRecordSnapshot: AutoSteerRecord | undefined;
      let blockedReason: string | null = null;
      let reservedCount = 0;
      // 原因：记录落盘前 confirmedTurns 既有状态；业务背景：若落盘后发前复核失败需精确回滚内存与磁盘状态；影响范围：evaluateAndMaybeSteer。
      const turnConfirmKey = `${agentId}:${turnId}`;
      const hadConfirmedTurn = this.confirmedTurns.has(turnConfirmKey);

      await this.store.updateState((state) => {
        const prev = state.autoSteerRecords?.[agentId];
        prevRecordSnapshot = prev;
        const guard = this.evaluateGuardrail(agentId, turnId, prev, latestSettings, attemptNow);
        if (!guard.allowed) {
          blockedReason = guard.reason;
          return state;
        }
        const cooldownMs = Math.max(AUTO_STEER_MIN_COOLDOWN_MS, latestSettings.autoSteerCooldownSec * 1000);
        if (
          prev &&
          prev.status !== "failed" &&
          prev.lastIssueKey === loopingIssue.key &&
          attemptNow - Math.max(prev.lastAttemptAt, prev.lastSteerAt) < cooldownMs
        ) {
          blockedReason = "same_issue_cooldown";
          return state;
        }
        reservedCount = guard.sameTurnCount + 1;
        this.confirmedTurns.add(turnConfirmKey);
        const inflightRecord: AutoSteerRecord = {
          status: "inflight",
          lastSteerAt: attemptNow,
          lastAttemptAt: attemptNow,
          turnId,
          turnCount: reservedCount,
          lastIssueKey: loopingIssue.key,
        };
        return {
          ...state,
          autoSteerRecords: {
            ...(state.autoSteerRecords ?? {}),
            [agentId]: inflightRecord,
          },
        };
      });

      if (blockedReason) {
        if (blockedReason === "max_per_turn") {
          await this.emitAlertSafe({
            type: "exhausted",
            agent: agent2,
            turnId,
            exhaustedReason: "max_per_turn",
            hudEval,
            source,
          });
        }
        return { steered: false, reason: blockedReason };
      }

      // 原因：inflight 落盘后、调用 send() 前最后一次 refresh() 同步复核开关/目标/回合/权限；业务背景：消除磁盘 I/O 窗口期内换回合、新增权限或关闭开关导致的误发送；影响范围：evaluateAndMaybeSteer。
      const preSendCheck = await assertEligibleMainAgent(paseo, agentId);
      const postPersistSettings = this.getSettings();
      let preSendAbortReason: string | null = null;
      if (!postPersistSettings.autoSteerEnabled) {
        preSendAbortReason = "disabled_before_send";
      } else if (!preSendCheck.ok) {
        preSendAbortReason = "ineligible_before_send";
      } else if (preSendCheck.agent.status !== "running") {
        preSendAbortReason = "not_running_before_send";
      } else if (preSendCheck.agent.activeTurn?.turnId?.trim() !== turnId) {
        preSendAbortReason = "turn_changed_before_send";
      } else if (
        !Array.isArray(preSendCheck.agent.pendingPermissions) ||
        preSendCheck.agent.pendingPermissions.length > 0
      ) {
        preSendAbortReason = "permission_pending_before_send";
      }

      // 原因：同时显式收窄 preSendCheck.ok，确保 TypeScript 静态确认后续 handle 可用且同步窗口未失效；业务背景：消除 TS2339 类型收窄报错；影响范围：evaluateAndMaybeSteer。
      if (preSendAbortReason || !preSendCheck.ok) {
        // 原因：发前复核失败时必须恢复 confirmedTurns 并回滚 prevRecordSnapshot（无旧值则删键）；业务背景：不污染下一轮或消耗配额；影响范围：autoSteerRecords。
        if (!hadConfirmedTurn) {
          this.confirmedTurns.delete(turnConfirmKey);
        }
        await this.store.updateState((state) => {
          const nextRecords = { ...(state.autoSteerRecords ?? {}) };
          if (prevRecordSnapshot) {
            nextRecords[agentId] = prevRecordSnapshot;
          } else {
            delete nextRecords[agentId];
          }
          if (Object.keys(nextRecords).length === 0) {
            const { autoSteerRecords: _removed, ...rest } = state;
            return rest;
          }
          return {
            ...state,
            autoSteerRecords: nextRecords,
          };
        });
        return { steered: false, reason: preSendAbortReason ?? "ineligible_before_send" };
      }

      // 原因：将 send() 与成功后的 sent 回写拆分为独立 try/catch；业务背景：避免 send() 已成功投递后因状态回写失败误入 rejected 分支回滚配额；影响范围：autoSteerRecords 与返回值。
      try {
        await preSendCheck.handle.send(this.autoSteerPrompt, { activeTurnBehavior: "steer" });
      } catch (error) {
        const safeErr = redactSecrets(errorText(error));
        if (!isExplicitRejectedSendError(error)) {
          // 原因：发送失败保守默认归为 unknown_error，保留 inflight 占位配额与 300s 冷却绝不盲目重试；业务背景：防超时/未知异常重复打扰；影响范围：autoSteerRecords。
          this.recordAudit({
            agentId,
            turnId,
            source,
            issueKey: loopingIssue.key,
            result: "unknown_error",
            at: attemptNow,
          });
          return { steered: false, reason: "unknown_error", turnId, issueKey: loopingIssue.key, error: safeErr };
        }

        // 原因：仅白名单明确协议未投递拒绝时回滚 turnCount - 1 并写入 30s 短退避；业务背景：避免耗尽有限配额；影响范围：autoSteerRecords。
        await this.store.updateAutoSteerRecord(agentId, (curr) => ({
          status: "failed",
          lastSteerAt: prevRecordSnapshot?.lastSteerAt ?? 0,
          lastAttemptAt: attemptNow,
          backoffUntil: attemptNow + this.backoffMs,
          turnId,
          turnCount: Math.max(0, (curr?.turnCount ?? reservedCount) - 1),
          lastIssueKey: prevRecordSnapshot?.lastIssueKey ?? null,
        }));
        this.recordAudit({
          agentId,
          turnId,
          source,
          issueKey: loopingIssue.key,
          result: "rejected",
          at: attemptNow,
        });
        const failCount = this.recordConsecutiveFailure(agentId, turnId);
        if (failCount >= this.maxConsecutiveFailures) {
          await this.emitAlertSafe({
            type: "exhausted",
            agent: preSendCheck.agent,
            turnId,
            exhaustedReason: "consecutive_failures",
            hudEval,
            source,
            consecutiveFailures: failCount,
          });
        }
        return { steered: false, reason: "rejected", turnId, issueKey: loopingIssue.key, error: safeErr };
      }

      try {
        await this.store.updateAutoSteerRecord(agentId, (curr) => ({
          status: "sent",
          lastSteerAt: attemptNow,
          lastAttemptAt: attemptNow,
          turnId,
          turnCount: curr?.turnCount ?? reservedCount,
          lastIssueKey: loopingIssue.key,
        }));
      } catch (persistError) {
        // 原因：send() 已成功但回写 sent 失败时保留磁盘 inflight 占位并记录脱敏 error 日志；业务背景：杜绝误回滚引发重复纠偏；影响范围：auto-steer 日志与持久态。
        this.logger.error(
          `[session-dock] auto-steer 发送成功后回写 sent 失败 (${agentId}): ${redactSecrets(errorText(persistError))}`,
        );
      }
      this.clearConsecutiveFailure(agentId, turnId);
      this.recordAudit({
        agentId,
        turnId,
        source,
        issueKey: loopingIssue.key,
        result: "sent",
        at: attemptNow,
      });
      return { steered: true, reason: "sent", turnId, issueKey: loopingIssue.key };
    });
  }

  /**
   * 服务端唯一手动 Steer 校验与执行通道（`session-dock.trigger-steer`）：
   * 支持结构化 `requestId` 原子发前预占、代次/水位/时钟拦截、退队列后零 `await` 最终复核与发送未知态保守收口，同时兼容无 `requestId` 旧客户端。
   */
  async triggerManualSteer(
    paseo: AutoSteerPaseoLike,
    input: { agentId: string; expectedTurnId: string; issueKey?: string; requestId?: string; hostId?: string },
  ): Promise<TriggerSteerOutput> {
    if (input.requestId === undefined) {
      return this.executeLegacyManualSteer(paseo, input);
    }

    const requestId = input.requestId.trim();
    if (!parseStructuredRequestId(requestId)) {
      return {
        ok: false,
        code: "REQUEST_ID_EXPIRED_OR_UNKNOWN",
        message: "requestId 格式非法、早于账本代次或已淘汰，拒绝执行发送",
        requestId,
        replayed: false,
        executed: false,
      };
    }

    const hostId = input.hostId?.trim() || paseo.hostId || paseo.serverId || "local";
    const currentSnap = paseo.agents.ref(input.agentId).current();
    const inferredParentId = currentSnap ? resolveParentAgentId(currentSnap) : null;
    const payloadHash = computeManualSteerPayloadHash({
      hostId,
      agentId: input.agentId,
      expectedTurnId: input.expectedTurnId,
      issueKey: input.issueKey ?? null,
      prompt: this.manualSteerPrompt,
    });

    const settings = this.getSettings();
    const cooldownMs = Math.max(AUTO_STEER_MIN_COOLDOWN_MS, settings.autoSteerCooldownSec * 1000);
    const reserveRes = await this.store.reserveManualSteerRequest({
      requestId,
      hostId,
      agentId: input.agentId,
      parentAgentId: inferredParentId,
      expectedTurnId: input.expectedTurnId,
      issueKey: input.issueKey ?? null,
      payloadHash,
      cooldownMs,
      nowMs: this.now(),
      buildAutoSteerSnapshot: (state) => this.formatAutoSteerInfo(state, input.agentId, input.expectedTurnId),
    });

    if (reserveRes.action === "replay") {
      return formatReplayedLedgerOutput(reserveRes.existing);
    }
    if (reserveRes.action === "conflict") {
      return {
        ok: false,
        code: "REQUEST_ID_CONFLICT",
        message: "requestId 已被另一组目标或回合载荷占用",
        requestId,
        replayed: false,
        executed: false,
      };
    }
    if (reserveRes.action === "expired_or_unknown") {
      return {
        ok: false,
        code: "REQUEST_ID_EXPIRED_OR_UNKNOWN",
        message: "requestId 格式非法、早于账本代次或已淘汰，拒绝执行发送",
        requestId,
        replayed: false,
        executed: false,
      };
    }
    if (reserveRes.action === "full_in_flight") {
      return {
        ok: false,
        code: "LEDGER_FULL_IN_FLIGHT",
        message: "服务端在途 Steer 账本已满（64 条全在途），暂拒绝新写入",
        requestId,
        replayed: false,
        executed: false,
      };
    }
    // 原因：冷却期内在写队列内直接落盘并拦截发前请求，绝不触发后续 handle.send()（CR P1-7）；业务背景：防止客户端清锁或重进换新键高频连发；影响范围：triggerManualSteer。
    if (reserveRes.action === "cooldown_rejected") {
      return {
        ok: false,
        code: "NO_ACTIVE_ISSUE",
        message: reserveRes.record.message,
        requestId,
        replayed: false,
        executed: false,
        outcome: "rejected_pre_send",
        retryAfterMs: reserveRes.retryAfterMs,
        autoSteer: reserveRes.record.autoSteer,
        autoSteerSnapshot: reserveRes.record.autoSteer,
      };
    }

    let postRead: EligibleMainAgentResult;
    let page: { entries: readonly AutoSteerTimelineEntryLike[] };
    let stateBeforePostRead = reserveRes.state;
    try {
      const eligible = await assertEligibleSummaryOrManualSteerAgent(paseo, input.agentId);
      if (!eligible.ok) {
        await this.store.finalizeManualSteerRequest(requestId, {
          status: "rejected_pre_send",
          code: "INVALID_TARGET",
          message: eligible.message,
          executed: false,
          autoSteer: reserveRes.record.autoSteer,
          nowMs: this.now(),
        });
        return {
          ok: false,
          code: "INVALID_TARGET",
          message: eligible.message,
          requestId,
          replayed: false,
          executed: false,
          outcome: "rejected_pre_send",
          autoSteer: reserveRes.record.autoSteer,
          autoSteerSnapshot: reserveRes.record.autoSteer,
        };
      }

      page = await eligible.handle.timeline.refetch({
        direction: "tail",
        limit: 120,
        wholeTurns: true,
      });

      // 原因：将状态读取提前至最终 postRead 之前，保证 postRead 返回到 handle.send() 之间严格零 await；业务背景：消除 Steer 窗口竞态；影响范围：triggerManualSteer。
      stateBeforePostRead = await this.store.readState();
      postRead = await assertEligibleSummaryOrManualSteerAgent(paseo, input.agentId);
    } catch (error) {
      const safeErr = redactSecrets(errorText(error));
      const message = `发前状态核验异常: ${safeErr}`;
      await this.store
        .finalizeManualSteerRequest(requestId, {
          status: "rejected_pre_send",
          code: "INVALID_TARGET",
          message,
          executed: false,
          autoSteer: reserveRes.record.autoSteer,
          nowMs: this.now(),
        })
        .catch(() => undefined);
      return {
        ok: false,
        code: "INVALID_TARGET",
        message,
        requestId,
        replayed: false,
        executed: false,
        outcome: "rejected_pre_send",
        autoSteer: reserveRes.record.autoSteer,
        autoSteerSnapshot: reserveRes.record.autoSteer,
      };
    }

    // 原因：从此处起至 postRead.handle.send() 之间严禁出现任何 await，全部资格复核均同步执行；业务背景：DEC-MOB001-session-dock-04 零 await 窗口；影响范围：triggerManualSteer。
    if (!postRead.ok) {
      const autoSteer = this.formatAutoSteerInfo(stateBeforePostRead, input.agentId, null);
      await this.store.finalizeManualSteerRequest(requestId, {
        status: "rejected_pre_send",
        code: "INVALID_TARGET",
        message: postRead.message,
        executed: false,
        autoSteer,
        nowMs: this.now(),
      });
      return {
        ok: false,
        code: "INVALID_TARGET",
        message: postRead.message,
        requestId,
        replayed: false,
        executed: false,
        outcome: "rejected_pre_send",
        autoSteer,
        autoSteerSnapshot: autoSteer,
      };
    }

    const agent = postRead.agent;
    const parentAgentId = resolveParentAgentId(agent);
    const autoSteer = this.formatAutoSteerInfo(
      stateBeforePostRead,
      input.agentId,
      agent.activeTurn?.turnId ?? null,
    );

    let preSendRejection: {
      code: "AGENT_NOT_RUNNING" | "STALE_TURN" | "PERMISSION_PENDING" | "NO_ACTIVE_ISSUE";
      message: string;
    } | null = null;
    let matchedIssueKey = input.issueKey ?? "manual";

    if (agent.status !== "running") {
      preSendRejection = {
        code: "AGENT_NOT_RUNNING",
        message: "目标会话当前未处于运行中状态",
      };
    } else if ((agent.activeTurn?.turnId ?? null) !== input.expectedTurnId) {
      preSendRejection = {
        code: "STALE_TURN",
        message: "会话已切换到新回合，请刷新后重试",
      };
    } else if (!Array.isArray(agent.pendingPermissions) || agent.pendingPermissions.length > 0) {
      preSendRejection = {
        code: "PERMISSION_PENDING",
        message: "目标会话存在待审批权限请求，暂不允许发送 Steer",
      };
    } else {
      const evalNow = this.now();
      const turnEntries = buildActiveTurnEvaluationEntries(page.entries, input.expectedTurnId);
      const firstSeenAt = this.resolveRunningToolFirstSeenAt(
        input.agentId,
        input.expectedTurnId,
        turnEntries,
        evalNow,
      );
      const hudEval = evaluateSessionHud({
        items: turnEntries,
        firstSeenAt,
        agentStatus: agent.status,
        updatedAt: agent.updatedAt ?? null,
        lastActivityAt: agent.lastActivityAt ?? null,
        activeTurnId: input.expectedTurnId,
        nowMs: evalNow,
      });
      const matchedIssue: LiveIssue | undefined = input.issueKey
        ? hudEval.liveIssues.find((issue) => issue.key === input.issueKey)
        : hudEval.liveIssues[0];
      if (!matchedIssue) {
        preSendRejection = {
          code: "NO_ACTIVE_ISSUE",
          message: "当前活跃回合未检测到匹配的异常告警",
        };
      } else {
        matchedIssueKey = matchedIssue.key;
      }
    }

    if (preSendRejection) {
      await this.store.finalizeManualSteerRequest(requestId, {
        status: "rejected_pre_send",
        code: preSendRejection.code,
        message: preSendRejection.message,
        executed: false,
        parentAgentId,
        autoSteer,
        nowMs: this.now(),
      });
      return {
        ok: false,
        code: preSendRejection.code,
        message: preSendRejection.message,
        requestId,
        replayed: false,
        executed: false,
        outcome: "rejected_pre_send",
        autoSteer,
        autoSteerSnapshot: autoSteer,
      };
    }

    // 原因：最终资格复核全部通过后立即同步发起 handle.send()（中间零 await）；业务背景：防止发送前瞬时状态漂移；影响范围：postRead.handle.send。
    try {
      await postRead.handle.send(this.manualSteerPrompt, { activeTurnBehavior: "steer" });
    } catch (error) {
      const safeErr = redactSecrets(errorText(error));
      const message = `发送手动纠偏失败: ${safeErr}`;
      this.recordAudit({
        agentId: input.agentId,
        turnId: input.expectedTurnId,
        source: "manual",
        issueKey: matchedIssueKey,
        result: "failed",
        at: this.now(),
      });
      try {
        await this.store.finalizeManualSteerRequest(requestId, {
          status: "unknown_after_send",
          code: "SEND_FAILED",
          message,
          executed: null,
          parentAgentId,
          autoSteer,
          nowMs: this.now(),
        });
      } catch (persistErr) {
        this.logger.error(`[session-dock] manual steer unknown_after_send 落盘失败: ${redactSecrets(errorText(persistErr))}`);
      }
      return {
        ok: false,
        code: "SEND_FAILED",
        message,
        requestId,
        replayed: false,
        outcome: "unknown_after_send",
        autoSteer,
        autoSteerSnapshot: autoSteer,
      };
    }

    this.recordAudit({
      agentId: input.agentId,
      turnId: input.expectedTurnId,
      source: "manual",
      issueKey: matchedIssueKey,
      result: "sent",
      at: this.now(),
    });

    // 原因：handle.send() 成功后写入终态 sent；若此时写盘失败则保留磁盘在途态并向上返回 unknown_after_send（绝不置 executed: false）；业务背景：TC-MOB001-SD-08 行 F；影响范围：triggerManualSteer。
    try {
      await this.store.finalizeManualSteerRequest(requestId, {
        status: "sent",
        code: "OK",
        message: "已发送手动纠偏指令",
        executed: true,
        parentAgentId,
        autoSteer,
        nowMs: this.now(),
      });
      return {
        ok: true,
        code: "OK",
        message: "已发送手动纠偏指令",
        requestId,
        replayed: false,
        executed: true,
        outcome: "sent",
        autoSteer,
        autoSteerSnapshot: autoSteer,
      };
    } catch (writeErr) {
      const safeErr = redactSecrets(errorText(writeErr));
      this.logger.error(`[session-dock] manual steer sent 终态写盘失败: ${safeErr}`);
      return {
        ok: false,
        code: "SEND_FAILED",
        message: `手动纠偏已发送但状态落盘失败: ${safeErr}`,
        requestId,
        replayed: false,
        outcome: "unknown_after_send",
        autoSteer,
        autoSteerSnapshot: autoSteer,
      };
    }
  }

  // 原因：保留不传 requestId 旧客户端的无去重兼容路径；业务背景：确保现有客户端与旧回归零破坏；影响范围：triggerManualSteer。
  private async executeLegacyManualSteer(
    paseo: AutoSteerPaseoLike,
    input: { agentId: string; expectedTurnId: string; issueKey?: string },
  ): Promise<TriggerSteerOutput> {
    // 原因：手动 Steer 改用 assertEligibleSummaryOrManualSteerAgent 准入校验；业务背景：放行合格子 Agent 手动纠偏，同时自动 Steer 仍仅限顶层主会话；影响范围：trigger-steer RPC。
    const eligible = await assertEligibleSummaryOrManualSteerAgent(paseo, input.agentId);
    if (!eligible.ok) {
      return { ok: false, code: "INVALID_TARGET", message: eligible.message };
    }

    const page = await eligible.handle.timeline.refetch({
      direction: "tail",
      limit: 120,
      wholeTurns: true,
    });

    // 原因：将状态读取提前到最终 postRead = await assertEligibleSummaryOrManualSteerAgent 之前，确保 postRead 至 send() 之间零 await；业务背景：彻底消除手动 Steer 异步窗口竞态；影响范围：trigger-steer RPC。
    const stateBeforePostRead = await this.store.readState();

    // 原因：在最后一次异步读取返回之后再次 refresh() 复核目标状态与回合 ID（含子 Agent 父会话资格）；业务背景：防止点击瞬间切换回合或归档导致错发 Steer；影响范围：trigger-steer RPC。
    const postRead = await assertEligibleSummaryOrManualSteerAgent(paseo, input.agentId);
    if (!postRead.ok) {
      return { ok: false, code: "INVALID_TARGET", message: postRead.message };
    }

    const agent = postRead.agent;
    const autoSteer = this.formatAutoSteerInfo(stateBeforePostRead, input.agentId, agent.activeTurn?.turnId ?? null);

    if (agent.status !== "running") {
      return {
        ok: false,
        code: "AGENT_NOT_RUNNING",
        message: "目标会话当前未处于运行中状态",
        autoSteer,
      };
    }
    if ((agent.activeTurn?.turnId ?? null) !== input.expectedTurnId) {
      return {
        ok: false,
        code: "STALE_TURN",
        message: "会话已切换到新回合，请刷新后重试",
        autoSteer,
      };
    }
    if (!Array.isArray(agent.pendingPermissions) || agent.pendingPermissions.length > 0) {
      return {
        ok: false,
        code: "PERMISSION_PENDING",
        message: "目标会话存在待审批权限请求，暂不允许发送 Steer",
        autoSteer,
      };
    }

    const evalNow = this.now();
    // 原因：复用 shared/hud-rules.ts 共享的活跃回合取证窗口构造方法，确保服务端复核与客户端展示按钮条件完全同源；业务背景：CR P1-2 残留收口；影响范围：triggerManualSteer。
    const turnEntries = buildActiveTurnEvaluationEntries(page.entries, input.expectedTurnId);
    const firstSeenAt = this.resolveRunningToolFirstSeenAt(
      input.agentId,
      input.expectedTurnId,
      turnEntries,
      evalNow,
    );
    const hudEval = evaluateSessionHud({
      items: turnEntries,
      firstSeenAt,
      agentStatus: agent.status,
      updatedAt: agent.updatedAt ?? null,
      lastActivityAt: agent.lastActivityAt ?? null,
      activeTurnId: input.expectedTurnId,
      nowMs: evalNow,
    });

    const matchedIssue: LiveIssue | undefined = input.issueKey
      ? hudEval.liveIssues.find((issue) => issue.key === input.issueKey)
      : hudEval.liveIssues[0];
    if (!matchedIssue) {
      return {
        ok: false,
        code: "NO_ACTIVE_ISSUE",
        message: "当前活跃回合未检测到匹配的异常告警",
        autoSteer,
      };
    }

    try {
      await postRead.handle.send(this.manualSteerPrompt, { activeTurnBehavior: "steer" });
      this.recordAudit({
        agentId: input.agentId,
        turnId: input.expectedTurnId,
        source: "manual",
        issueKey: matchedIssue.key,
        result: "sent",
        at: this.now(),
      });
      return {
        ok: true,
        code: "OK",
        message: "已发送手动纠偏指令",
        autoSteer,
      };
    } catch (error) {
      const safeErr = redactSecrets(errorText(error));
      this.recordAudit({
        agentId: input.agentId,
        turnId: input.expectedTurnId,
        source: "manual",
        issueKey: matchedIssue.key,
        result: "failed",
        at: this.now(),
      });
      return {
        ok: false,
        code: "SEND_FAILED",
        message: `发送手动纠偏失败: ${safeErr}`,
        autoSteer,
      };
    }
  }
}
