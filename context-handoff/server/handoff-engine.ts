// 引入异步文件读取，用于按需读取 Paseo config.json 中的 daemon.agentProfiles；业务背景：支持 [rd]/[fe] 子 Agent 同 Provider 模型对齐；影响范围：loadDevWorkerProfile。
import { readFile } from "node:fs/promises";
// 引入系统主目录接口，在未设置 PASEO_CONFIG_PATH/PASEO_HOME 时回退至 ~/.paseo/config.json；影响范围：resolvePaseoConfigPath。
import os from "node:os";
// 引入路径模块，用于从 PASEO_HOME 构造 config.json 绝对路径；影响范围：resolvePaseoConfigPath。
import path from "node:path";
import type { PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { AgentTimelineItem, JsonValue } from "@getpaseo/protocol/agent-types";
import { parseProviderModel, type ContextHandoffSettings } from "../shared/settings";
import { HANDOFF_NOTICE_KIND, HANDOFF_NOTICE_VERSION, type HandoffNoticeData } from "../shared/timeline";
import {
  buildExtractedContext,
  buildHandoffPrompt,
  buildHandoffTitle,
  fetchTimelineWindow,
  // 引入时间线条目类型用于标注跨页尾扫描命中的真实回合页条目；业务背景：CR R3 跨页定位真实回合与 wasCompaction 精确判定；影响范围：scanLatestRealTurnInTail。
  type TimelineEntryLike,
  type TimelinePageLike,
} from "./extractor";
import { redactSecrets } from "./redact";
// 引入服务端环境变量阈值解析与安全摘要格式化工具，实现 AGENT_CTX_* 优先覆盖插件持久化设置；业务背景：统一插件与 Hook 阈值事实源；影响范围：handleAgentTurnAfter。
import { formatEnvOverridesSummary, resolveEffectiveSettings } from "./env-thresholds";
import { HandoffStateStore, type PendingArchiveRecord, type PendingInitialPromptRecord } from "./state";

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
  labels?: Readonly<Record<string, string>>;
  metadata?: Readonly<Record<string, JsonValue>>;
  lastUsage?: {
    contextWindowUsedTokens?: number | null;
    contextWindowMaxTokens?: number | null;
  } | null;
  archivedAt?: string | null;
  activeTurn?: unknown;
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
  prompt?: string;
}

export interface AgentRefLike {
  readonly archivedAt: string | null;
  readonly activeTurn: unknown;
  readonly lastUsage: { contextWindowUsedTokens?: number | null } | null;
  current(): AgentSnapshotLike | null;
  refresh(): Promise<{ agent: AgentSnapshotLike } | null>;
  commands(): Promise<{ commands: ReadonlyArray<{ name: string; kind: string }> }>;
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
    },
  ): Promise<unknown>;
  archive(): Promise<unknown>;
}

export interface PaseoServerLike {
  agents: {
    ref(id: string): AgentRefLike;
    create(options: AgentCreateOptionsLike & { cwd: string }): Promise<{ id: string }>;
  };
  workspaces: {
    ref(id: string): {
      agents: {
        create(options: AgentCreateOptionsLike): Promise<{ id: string }>;
      };
    };
  };
  providers?: {
    listModels?(provider: string): Promise<{
      models?: ReadonlyArray<{
        id: string;
        thinkingOptions?: ReadonlyArray<{ id: string }>;
      }>;
    }>;
    listModes?(provider: string): Promise<{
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

export interface HandoffEngineDeps {
  store: HandoffStateStore;
  getSettings(): Promise<ContextHandoffSettings> | ContextHandoffSettings;
  now?: () => Date;
  logger?: Pick<Console, "info" | "warn" | "error">;
  /** 可选注入的延迟归档定时器调度器；省略时回退进程级默认调度器。影响范围：延迟归档计时与单测可控性。 */
  scheduler?: ArchiveScheduler;
  /** 可选注入的 Paseo 配置文件路径；未传时按 PASEO_CONFIG_PATH -> PASEO_HOME -> ~/.paseo/config.json 顺序解析；业务背景：支持单测配置隔离；影响范围：子 Agent 开发 Profile 对齐。 */
  paseoConfigPath?: string;
  /** 可选注入的环境变量映射（省略时回退 process.env）；业务背景：支持单测无污染测试 AGENT_CTX_* 覆盖；影响范围：handleAgentTurnAfter 阈值解析。 */
  env?: NodeJS.ProcessEnv;
  /** 可选注入的阈值 .env 文件路径（传 null 禁用文件读取，省略时按 AGENT_CTX_ENV_FILE -> ~/.agents/env/context-thresholds.env 解析）；业务背景：支持单测与宿主环境隔离；影响范围：handleAgentTurnAfter 阈值解析。 */
  thresholdEnvFile?: string | null;
}

const COMPACT_COMMAND = "/compact";
const COMPACT_REENTRY_RE = /^\/compact(?:\s|$)/i;
const COMPACT_RESET_RATIO = 0.85;
const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";
const PARENT_SERVER_ID_LABEL = "paseo.parent-server-id";
// 定义主/子会话权威角色标签键名，与 session-dock 共用；业务背景：彻底消除无前缀子 Agent 自动接力与主控 Handoff 撞车；影响范围：resolveSessionRole 与新建接力 labels。
const SESSION_ROLE_LABEL = "paseo.session-role";
// 匹配剥离零个或多个前导 [Handoff] 后的行首开发角色标签（[rd]/[fe]，忽略大小写）；业务背景：限定仅开发角色子 Agent 触发同 Provider 模型对齐；影响范围：matchDevSubagentTitleTag。
const DEV_SUBAGENT_TITLE_RE = /^\s*(?:\[Handoff\]\s*)*\[(rd|fe)\]/i;
// 开发子 Agent 对齐优先查找的 Paseo Profile ID；业务背景：将历史 hydrogen [rd]/[fe] 会话对齐到最新主力开发 Profile；影响范围：loadDevWorkerProfile。
const DEV_WORKER_PROFILE_ID = "worker-agy-neon";
// 备选开发 Profile 检索模式：缺少固定 ID 时匹配 notes 含 [rd] 或 [fe] 的首个有效 Profile；影响范围：loadDevWorkerProfile。
const DEV_PROFILE_NOTES_RE = /\[(rd|fe)\]/i;
/** Node.js setTimeout 最大合法延时（2^31 - 1 ms，约 24.85 天），超限会溢出并立即触发；影响范围：ArchiveScheduler 分段定时。 */
export const MAX_TIMEOUT_MS = 2_147_483_647;
/** 旧会话到期时若仍存在 activeTurn，则延后 60s 重试归档；影响范围：executePendingArchive。 */
const ACTIVE_TURN_RETRY_MS = 60_000;
// 尾回合扫描允许向前翻页的最大总页数（含首次 tail 页），防止纯插件历史或异常游标触发死循环与过量 RPC；业务背景：CR R3 P1 跨页向前查找真实回合；影响范围：scanLatestRealTurnInTail。
const MAX_TAIL_TURN_SCAN_PAGES = 10;

export interface ArchiveSchedulerOptions {
  now?: () => Date;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  logger?: Pick<Console, "info" | "warn" | "error">;
}

/**
 * 延迟归档定时器调度器：
 * 1) 对同一 oldAgentId 至多保留一个活动定时器（幂等覆盖）；
 * 2) 对超过 Node.js 2^31-1 ms 上限的延时自动分段续接，避免 TimeoutOverflowWarning 立即触发；
 * 3) 默认调用 timer.unref() 且支持 dispose() 集中销毁。
 * 业务背景：支持可配置的旧会话延迟归档；影响范围：handoff-engine 与 index.server.ts 生命周期。
 */
export class ArchiveScheduler {
  private readonly timers = new Map<string, unknown>();
  private readonly nowFn: () => Date;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (handle: unknown) => void;
  private readonly logger: Pick<Console, "info" | "warn" | "error">;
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

  /** 为指定 oldAgentId 装载或重置到期定时器；超过 2^31-1 ms 时按上限分段触发。 */
  schedule(oldAgentId: string, dueAtMs: number, onDue: () => Promise<unknown> | unknown): void {
    if (this.disposed) return;
    this.cancel(oldAgentId);

    const arm = () => {
      if (this.disposed) return;
      const remainingMs = dueAtMs - this.nowFn().getTime();
      const delayMs = remainingMs <= 0 ? 0 : Math.min(remainingMs, MAX_TIMEOUT_MS);
      const handle = this.setTimeoutFn(() => {
        this.timers.delete(oldAgentId);
        if (this.disposed) return;
        const leftAfterWake = dueAtMs - this.nowFn().getTime();
        if (leftAfterWake > 0) {
          arm();
          return;
        }
        Promise.resolve(onDue()).catch((err) => {
          this.logger.warn(`[context-handoff] 延迟归档执行异常 (${oldAgentId}):`, errorText(err));
        });
      }, delayMs);
      this.timers.set(oldAgentId, handle);
    };

    arm();
  }

  cancel(oldAgentId: string): void {
    const existing = this.timers.get(oldAgentId);
    if (existing !== undefined) {
      this.clearTimeoutFn(existing);
      this.timers.delete(oldAgentId);
    }
  }

  has(oldAgentId: string): boolean {
    return this.timers.has(oldAgentId);
  }

  size(): number {
    return this.timers.size;
  }

  dispose(): void {
    this.disposed = true;
    for (const handle of this.timers.values()) {
      this.clearTimeoutFn(handle);
    }
    this.timers.clear();
  }
}

const defaultArchiveScheduler = new ArchiveScheduler();

function getScheduler(deps: HandoffEngineDeps): ArchiveScheduler {
  return deps.scheduler ?? defaultArchiveScheduler;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

// 定义尾回合跨页扫描结果结构，返回命中的最新真实回合 ID、对应页条目及累计扫描统计；业务背景：修复独立 turnId 插件尾页导致真实回合被切入前页而错过 Handoff；影响范围：scanLatestRealTurnInTail 与 handleAgentTurnAfter。
interface TailTurnScanResult {
  // 扫描命中的最新真实非插件回合 ID（未找到则为 null）；业务背景：供比对当前 turnId 与跳过日志输出；影响范围：handleAgentTurnAfter。
  lastRealTurnId: string | null;
  // 命中真实回合所在页的条目列表（未命中时回落为最后扫描页）；业务背景：确保 isCompactionTurn 读取真实回合所在页而非纯插件末页；影响范围：handleAgentTurnAfter。
  matchedEntries: readonly TimelineEntryLike[];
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
    // 累计扫描页数；业务背景：跨页跳过日志诊断字段；影响范围：handleAgentTurnAfter。
    scannedPages,
    // 累计扫描条目数；业务背景：跨页跳过日志诊断字段；影响范围：handleAgentTurnAfter。
    scannedEntries,
  };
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
  options: { includeParent: boolean },
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceLabels ?? {})) {
    if (key === "context-handoff.from-agent") continue;
    if (!options.includeParent && (key === PARENT_AGENT_ID_LABEL || key === PARENT_SERVER_ID_LABEL)) {
      continue;
    }
    result[key] = value;
  }
  return result;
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
  // 提取可选 Profile ID；影响范围：worker-agy-neon 优先匹配与摘要展示。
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

// 从 Paseo config.json 读取 daemon.agentProfiles 并查找开发 Profile（优先 worker-agy-neon，备选 notes 含 [rd]/[fe]）；业务背景：避免硬编码模型并确保配置异常 fail-open；影响范围：resolveTargetConfig。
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
    // 优先查找 id === "worker-agy-neon" 的主力开发 Profile；影响范围：首选匹配。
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

/**
 * 解析新会话的目标 provider/model、modeId 与 thinkingOptionId。
 * 切换 provider 时校验目标 provider 对 modeId 与 thinkingOptionId 的支持情况，避免不兼容参数导致创建失败。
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
  // 可选对齐上下文：仅在子 Agent 自动接力且未显式配置 subHandoffProviderModel 时用于同 Provider 开发 Profile 对齐；影响范围：resolveTargetConfig。
  alignmentContext?: {
    role: "main" | "subagent";
    sourceTitle: string | null;
    paseoConfigPath?: string;
  },
): Promise<{ config: AgentCreateConfig; resolvedProviderModel: string; modelAlignmentNote?: string }> {
  // 初始化生效的目标配置（默认保持入参不变）；业务背景：承接开发子 Agent 同 Provider 对齐结果；影响范围：下方模型/模式/思考强度解析。
  let effectiveConfigured = configured;
  // 初始化可选模型对齐摘要（仅触发对齐时写入，供日志与父会话通知展示）；影响范围：返回值 modelAlignmentNote。
  let modelAlignmentNote: string | undefined;
  // 仅当子 Agent 自动接力且 subHandoffProviderModel 为空（继承路径）时尝试开发 Profile 同 Provider 对齐；业务背景：不破坏显式配置与异构角色继承；影响范围：子 Agent 接力目标解析。
  if (alignmentContext?.role === "subagent" && !configured.providerModel.trim()) {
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
      thinkingOptionId = sourceThinking;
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
): Promise<{ id: string }> {
  const invokeCreate = async (createOpts: AgentCreateOptionsLike) => {
    if (workspaceId) {
      return paseo.workspaces.ref(workspaceId).agents.create(createOpts);
    }
    return paseo.agents.create({ ...createOpts, cwd });
  };

  try {
    return await invokeCreate(options);
  } catch (firstError) {
    if (!options.config.thinkingOptionId) throw firstError;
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
 * 使用固定 messageId 向接力会话投递首条交接 Prompt；首次失败时按同一 messageId 重试一次，保持幂等且不重复投递。
 * 业务背景：create 不再直带 prompt 以防首轮完成回调抢跑待办登记；影响范围：接力会话首条 Prompt 投递。
 */
async function sendInitialPromptWithRetry(
  session: AgentRefLike,
  prompt: string,
  messageId: string,
  logger: Pick<Console, "info" | "warn" | "error">,
): Promise<void> {
  try {
    await session.send(prompt, { messageId });
  } catch (firstError) {
    logger.warn(
      `[context-handoff] 投递接力首条 Prompt 失败 (${errorText(firstError)})，将使用固定 messageId=${messageId} 重试一次`,
    );
    await session.send(prompt, { messageId });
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
  paseo: PaseoServerLike;
  logger: Pick<Console, "info" | "warn" | "error">;
}): Promise<{ archivedOldNow: boolean }> {
  const { deps, oldAgentId, oldSession, pending, paseo, logger } = params;
  // 按已登记的 successorId 获取接力会话引用，绝不新建第二个 successor；影响范围：接力会话投递。
  const successorSession = paseo.agents.ref(pending.successorId);
  // 以固定 messageId 投递首条交接 Prompt；若两次尝试均在宿主接受前失败则向上抛错，保留 pendingInitialPrompt 以便后续恢复。
  await sendInitialPromptWithRetry(successorSession, pending.prompt, pending.messageId, logger);
  // 宿主已接受首条 Prompt 后才清除持久化待投递标记，确保崩溃或双失败场景可恢复；影响范围：state.json pendingInitialPrompt。
  await deps.store.clearPendingInitialPrompt(oldAgentId);

  // 初始化本轮是否完成立即归档的标志；影响范围：父会话通知与反向通知 archivedOld 字段。
  let archivedOldNow = false;
  // 从持久化投递上下文还原立即归档与延迟归档策略，避免受恢复时刻配置变化影响；影响范围：旧会话归档与通知文案。
  const shouldImmediateArchive = pending.effectiveDelayMinutes === 0;
  const shouldDelayArchive = pending.effectiveDelayMinutes > 0;

  // 修复 5：主会话正向通知必须在立即归档前追加，避免宿主归档关闭实时会话后 timeline.append 被拒绝；影响范围：主会话时间线正向通知。
  if (pending.role === "main") {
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
        logger.warn(`[context-handoff] 追加旧主会话时间线通知失败:`, errorText(err));
      });
  }

  // 执行立即归档（delay=0 路径）；放在旧主会话正向通知之后，并在父会话与接力会话通知之前得出真实归档结果；影响范围：archivedOldNow 与后续通知描述。
  if (shouldImmediateArchive) {
    try {
      await oldSession.archive();
      archivedOldNow = true;
    } catch (err) {
      logger.warn(`[context-handoff] 归档旧会话 ${oldAgentId} 失败:`, errorText(err));
    }
  }

  if (pending.role === "subagent" && pending.parentId) {
    // 子 Agent 自动 Handoff 后通知未归档的父 Agent，按实际归档结果写明成功/失败/延迟策略；影响范围：父会话通知文案。
    try {
      const parentSession = paseo.agents.ref(pending.parentId);
      const parentSnap = await parentSession.refresh();
      if (parentSnap?.agent && !parentSnap.agent.archivedAt) {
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
          `请后续通过 \`${pending.successorId}\` 跟进该子任务进度与结果。`,
        ].join("\n");
        await parentSession.send(parentNotice, {
          // 传入触发 Handoff 的子 Agent ID，满足 @getpaseo/client 对 queue 投递的来源校验；业务背景：修复子 Agent 通知父 Agent 100% 报错；影响范围：仅子 Agent 接力通知父会话
          sourceAgentId: oldAgentId,
          messageId: `context-handoff-notify:${oldAgentId}:${pending.turnId}`,
          activeTurnBehavior: "queue",
        });
      }
    } catch (err) {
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
  await successorSession.timeline
    .append({
      type: "plugin",
      id: `context-handoff-from-${oldAgentId}-${pending.turnId}`,
      kind: HANDOFF_NOTICE_KIND,
      version: HANDOFF_NOTICE_VERSION,
      data: reverseNoticeData,
    })
    .catch((err) => {
      logger.warn(`[context-handoff] 追加接力会话反向时间线通知失败:`, errorText(err));
    });

  logger.info(
    // 完成日志在存在模型对齐摘要时追加原因说明，便于审计每次接力的模型变更来源；影响范围：服务端完成日志。
    `[context-handoff] ${pending.role} ${oldAgentId} (${pending.usedTokens} tokens) 已完成 Handoff -> ${pending.successorId} (${pending.resolvedProviderModel})${pending.modelAlignmentNote ? ` [${pending.modelAlignmentNote}]` : ""}`,
  );

  return { archivedOldNow };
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

  const latestState = await deps.store.getAgentState(agentId);
  if (latestState.lastCompactedTurnId === turnId) return false;

  const { commands } = await session.commands();
  const supportsCompact = commands.some(({ name, kind }) => name === "compact" && kind === "command");
  if (!supportsCompact) {
    logger.info(`[context-handoff] Agent ${agentId} 不支持 /compact 命令，跳过压缩兜底`);
    return false;
  }

  // 发送前再次核对 session 尚未归档且无新的 activeTurn
  await session.refresh();
  const freshSnap = session.current();
  if (freshSnap?.archivedAt || freshSnap?.activeTurn || session.archivedAt || session.activeTurn) {
    return false;
  }

  await session.send(COMPACT_COMMAND, {
    activeTurnBehavior: "steer",
    messageId: `context-handoff-compact:${turnId}`,
  });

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
      return "cleaned";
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
      return "cleaned";
    }

    if (confirmSnap.activeTurn || oldSession.activeTurn) {
      scheduler.schedule(oldAgentId, preArchiveNowMs + ACTIVE_TURN_RETRY_MS, () =>
        executePendingArchive(deps, oldAgentId, paseo),
      );
      return "deferred";
    }

    try {
      await oldSession.archive();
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
 * 插件启动/重载时从 state.json 恢复待归档任务：
 * 1) dueAt 为 null（successor 尚未完成首轮）保持挂起等待，不装定时器；
 * 2) dueAt <= now（已到期或过期）立即核对并执行；
 * 3) dueAt > now 重新装载分段定时器。
 */
export async function restorePendingArchives(
  deps: HandoffEngineDeps,
  paseo: PaseoServerLike,
): Promise<void> {
  const logger = deps.logger ?? console;
  const scheduler = getScheduler(deps);

  // 先恢复「已建 successor 但首条 Prompt 尚未被宿主接受」的持久化记录，确保崩溃或双失败后在首个命中事件即可重投；影响范围：启动与兜底恢复。
  const pendingInitialPrompts = await deps.store.listPendingInitialPrompts();
  for (const { agentId: oldAgentId } of pendingInitialPrompts) {
    await deps.store.withAgentLock(oldAgentId, async () => {
      // 锁内重读最新状态，避免与并发 turn.after 重复投递；影响范围：并发恢复幂等性。
      const latestAgentState = await deps.store.getAgentState(oldAgentId);
      const pending = latestAgentState.pendingInitialPrompt;
      if (!pending) return;

      const oldSession = paseo.agents.ref(oldAgentId);
      try {
        await completeInitialPromptDelivery({
          deps,
          oldAgentId,
          oldSession,
          pending,
          paseo,
          logger,
        });
      } catch (err) {
        // 恢复重投仍失败时保留 pendingInitialPrompt 标记并继续恢复其余记录，交由旧会话后续回合再试；影响范围：启动恢复容错。
        logger.warn(
          `[context-handoff] 启动恢复重投接力首条 Prompt 失败 (${oldAgentId} -> ${pending.successorId}):`,
          errorText(err),
        );
      }
    });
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
}

/**
 * 处理旧会话被手动/外部归档事件：静默取消对应定时器并清理待办记录。
 */
export async function handleAgentArchiveAfter(deps: HandoffEngineDeps, agentId: string): Promise<void> {
  const scheduler = getScheduler(deps);
  // 与延迟归档状态流转共用 archive 锁，防止外部归档清理与首轮激活并发写冲突；影响范围：手动归档清理。
  await deps.store.withArchiveLock(agentId, async () => {
    scheduler.cancel(agentId);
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
  const matches = await deps.store.findPendingArchivesBySuccessor(successorId);
  for (const match of matches) {
    if (match.dueAt !== null) continue;
    await deps.store.withArchiveLock(match.oldAgentId, async () => {
      const latest = await deps.store.getPendingArchive(match.oldAgentId);
      if (!latest || latest.successorId !== successorId || latest.dueAt !== null) return;

      // 首轮激活处不再执行 refresh 存活检查（避免临时查询失败误删待办），直接持久化 dueAt 并将存活核对留到到期执行；影响范围：首轮计时激活。
      const dueAt = now.getTime() + latest.delayMinutes * 60_000;
      const updated = await deps.store.updatePendingArchive(match.oldAgentId, (prev) =>
        prev.dueAt === null ? { ...prev, dueAt } : prev,
      );
      if (updated && updated.dueAt !== null) {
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
export async function handleAgentTurnAfter(
  deps: HandoffEngineDeps,
  event: TurnAfterEvent,
  paseo: PaseoServerLike,
): Promise<void> {
  const logger = deps.logger ?? console;
  const scheduler = getScheduler(deps);
  const now = deps.now ? deps.now() : new Date();
  const { agent, outcome, turnId } = event;

  if (outcome.kind !== "completed" || !turnId) return;
  if (isIgnoredHelperAgent(agent)) return;

  // 若当前完成首轮的会话是某旧会话的接力 successor，则在锁外先行启动旧会话的延迟归档倒计时；影响范围：延迟归档首轮触发门控。
  await activatePendingArchivesForSuccessor(deps, agent.id, paseo, now);

  const settings = await deps.getSettings();
  if (!settings.enabled) return;

  await deps.store.withAgentLock(agent.id, async () => {
    // 锁内重读最新存储配置并统一合并 AGENT_CTX_* 环境变量覆盖（优先级 process.env > .env > 存储设置 > 默认值）；业务背景：彻底消除设置页与 Hook 阈值分裂；影响范围：本次回合全部阈值判定。
    const storedSettings = await deps.getSettings();
    // 调用纯函数解析最终生效阈值及覆盖明细，不读取或打印任何非 AGENT_CTX_* 环境变量；影响范围：handoffThreshold 与 compactThreshold。
    const { settings: currentSettings, envOverrides } = resolveEffectiveSettings(
      storedSettings,
      deps.env,
      deps.thresholdEnvFile,
    );
    if (!currentSettings.enabled) return;

    const session = paseo.agents.ref(agent.id);
    const refreshed = await session.refresh();
    const snapshot = refreshed?.agent ?? session.current();
    if (!snapshot) return;
    if (isIgnoredHelperAgent(agent, snapshot)) return;
    // 初检会话是否已归档或已启动新活跃回合，命中时输出脱敏跳过日志并退出；业务背景：防止高上下文回合静默跳过在 daemon.log 零痕迹；影响范围：handleAgentTurnAfter 初检门控。
    if (snapshot.archivedAt || snapshot.activeTurn || session.archivedAt || session.activeTurn) {
      // 汇总脱敏跳过原因（archived / activeTurn）；业务背景：定位初检跳过根因；影响范围：handleAgentTurnAfter 诊断日志。
      const skipReason = formatSessionSkipReason(
        Boolean(snapshot.archivedAt || session.archivedAt),
        Boolean(snapshot.activeTurn || session.activeTurn),
      );
      // 记录脱敏初检跳过日志（仅含 agent.id、turnId 与状态原因）；业务背景：消除 daemon.log 零痕迹盲区；影响范围：handleAgentTurnAfter 诊断日志。
      logger.info(`[context-handoff] ${agent.id} 跳过回合 ${turnId}：初检会话状态为 ${skipReason}`);
      // 保持原有防抖保护，直接终止本轮处理；业务背景：避免打断并发新回合或操作已归档会话；影响范围：handleAgentTurnAfter。
      return;
    }

    // 从时间线尾部起扫描最新真实非插件回合，若尾页仅含独立 turnId 插件卡则按游标安全向前翻页直至命中首个真实回合页；业务背景：修复 CR R3 P1 真实 TimelineProjection 尾页插件卡切页导致错过 Handoff；影响范围：handleAgentTurnAfter 尾回合门控。
    const tailScan = await scanLatestRealTurnInTail(session.timeline);
    // 校验当前 turnId 非空且严格等于跨页定位到的最新真实非插件回合 ID，否则输出含累计页数/条数的脱敏跳过日志并退出；业务背景：穿透纯插件尾页的同时严格保留并发新 Turn 防抖保护；影响范围：handleAgentTurnAfter 尾回合校验。
    if (!turnId.trim() || tailScan.lastRealTurnId !== turnId) {
      // 提取跨页定位到的最新真实非插件回合 ID 用于排障日志（无则标 none）；业务背景：清晰呈现过期回合与纯插件停机差异；影响范围：尾回合跳过日志。
      const lastTurnId = tailScan.lastRealTurnId ?? "none";
      // 输出脱敏尾回合跳过日志（含 agent.id、turnId、lastTurnId、累计条数与累计扫描页数）；业务背景：保证单页与跨页 stale turn 跳过在 daemon.log 均可追溯；影响范围：尾回合跳过日志。
      logger.info(
        // 拼接不含对话正文的脱敏诊断消息，记录会话 ID、当前回合、最新有效回合及跨页扫描条数/页数；业务背景：支撑 daemon.log 排障与单测日志契约；影响范围：尾回合跳过日志。
        `[context-handoff] ${agent.id} 跳过回合 ${turnId}：tailPage 最新有效回合为 ${lastTurnId}（entries=${tailScan.scannedEntries}, pages=${tailScan.scannedPages}）`,
      );
      // 严格跳过过期回合或未找到真实回合的场景，严禁放宽并发新 Turn 防抖保护；业务背景：防止旧回合触发过时 Handoff；影响范围：handleAgentTurnAfter。
      return;
    }
    // 尾页拉取后二次校验归档与活跃回合状态，命中时记录脱敏跳过日志并退出；业务背景：保留并发防抖并补齐可观测日志；影响范围：handleAgentTurnAfter 二次门控。
    if (session.archivedAt || session.activeTurn) {
      // 汇总二次校验命中的脱敏状态原因；业务背景：区分竞态归档与竞态新回合；影响范围：二次校验跳过日志。
      const skipReason = formatSessionSkipReason(Boolean(session.archivedAt), Boolean(session.activeTurn));
      // 输出脱敏二次校验跳过日志（含 agent.id、turnId 与状态原因）；业务背景：杜绝并发竞态跳过在 daemon.log 零痕迹；影响范围：二次校验跳过日志。
      logger.info(`[context-handoff] ${agent.id} 跳过回合 ${turnId}：二次校验会话状态为 ${skipReason}`);
      // 保持二次并发防抖保护直接返回；业务背景：避免新回合已启动时仍执行 Handoff；影响范围：handleAgentTurnAfter。
      return;
    }

    const usedTokens = snapshot.lastUsage?.contextWindowUsedTokens ?? session.lastUsage?.contextWindowUsedTokens ?? 0;
    const parentId = resolveParentAgentId(agent, snapshot);
    // 优先根据 paseo.session-role 判定角色并回退 parentId；业务背景：消除带 parentAgentId 主控交接走 250K 子 Agent 阈值隐患；影响范围：阈值、归档与创建参数。
    const role = resolveSessionRole(agent, snapshot, parentId);

    const handoffThreshold =
      role === "subagent" ? currentSettings.subHandoffTokens : currentSettings.mainHandoffTokens;
    const compactThreshold =
      role === "subagent" ? currentSettings.subCompactTokens : currentSettings.mainCompactTokens;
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

    // 使用跨页扫描命中的真实回合所在页 entries 判定本轮是否为 /compact 回合，避免末页仅含插件卡时漏判；业务背景：CR R3 跨页修复同步修正压缩回合识别数据源；影响范围：handleAgentTurnAfter 压缩复位与防重入。
    const wasCompaction = isCompactionTurn(tailScan.matchedEntries, turnId);
    let agentState = await deps.store.getAgentState(agent.id);

    // 只有经过 /compact（或上下文确实回落至 handoffThreshold * 0.85 以下）且无待投递首条 Prompt 时才解除已 Handoff 标记；影响范围：防止未投递成功前误复位创建第二个 successor。
    const resetThreshold = Math.floor(handoffThreshold * COMPACT_RESET_RATIO);
    if (agentState.handoffDone && !agentState.pendingInitialPrompt) {
      const droppedEnough =
        (wasCompaction && usedTokens < resetThreshold) ||
        (!wasCompaction && usedTokens > 0 && usedTokens < resetThreshold);
      if (droppedEnough) {
        agentState = await deps.store.updateAgentState(agent.id, (prev) => ({
          ...prev,
          handoffDone: false,
        }));
        logger.info(
          `[context-handoff] ${agent.id} 上下文回落至 ${usedTokens} (< ${resetThreshold})，已重置 Handoff 幂等状态`,
        );
      }
    }

    let archivedOldNow = false;
    // 记录本轮是否成功完成接力首条 Prompt 投递（含首次 Handoff 与 pendingInitialPrompt 恢复重投）；业务背景：防止本轮刚完成交接却在同一回合误发 /compact；影响范围：handleAgentTurnAfter 步骤二压缩兜底门控。
    let handoffDeliveredThisTurn = false;

    // 先于 handoffDone 门禁检查「已建 successor 但首条 Prompt 尚未被宿主接受」的待投递状态，复用同一 successorId + messageId 恢复投递；影响范围：双失败与崩溃后旧会话次轮恢复。
    if (agentState.pendingInitialPrompt) {
      try {
        const deliveryResult = await completeInitialPromptDelivery({
          deps,
          oldAgentId: agent.id,
          oldSession: session,
          pending: agentState.pendingInitialPrompt,
          paseo,
          logger,
        });
        archivedOldNow = deliveryResult.archivedOldNow;
        // 标记本轮已通过恢复重投成功完成 Handoff 交接，供步骤二跳过同轮 /compact 兜底；业务背景：消除恢复重投成功仍误触发压缩；影响范围：本轮步骤二门控。
        handoffDeliveredThisTurn = true;
        // 重投并清除标记后刷新内存中的 agentState，保证后续分支看到最新状态；影响范围：本轮后续判断。
        agentState = await deps.store.getAgentState(agent.id);
      } catch (err) {
        // 重投仍失败时保留 pendingInitialPrompt 标记与 handoffDone=true，不阻断后续 /compact 兜底；影响范围：失败恢复与压缩兜底。
        logger.error(
          `[context-handoff] ${role} ${agent.id} 重投接力首条 Prompt 失败，将继续检查 /compact 兜底:`,
          errorText(err),
        );
      }
    }

    // 防止在 /compact 回合自身再次触发 Handoff 或循环压缩
    if (wasCompaction) return;
    // 若非 /compact 回合且上下文用量缺失或 <= 0，输出脱敏诊断日志并跳过阈值判定；业务背景：避免高上下文回合因 lastUsage 未回传在 daemon.log 零痕迹；影响范围：handleAgentTurnAfter 阈值判定前置门控。
    if (!Number.isFinite(usedTokens) || usedTokens <= 0) {
      // 记录脱敏无用量跳过日志（仅含 agent.id、turnId 与 usedTokens）；业务背景：便于快速排查 provider 未上报 usage 导致的未触发；影响范围：用量缺失诊断日志。
      logger.info(`[context-handoff] ${agent.id} 跳过回合 ${turnId}：上下文用量缺失或无效（usedTokens=${usedTokens}）`);
      // 安全退出，不进入 Handoff 与 /compact 阈值判断；业务背景：防止无效用量误算或多余存储查询；影响范围：handleAgentTurnAfter。
      return;
    }

    // 一、达到 Handoff 阈值且当前周期未触发过 Handoff（且无未完成待投递）：执行上下文提取、脱敏落盘并创建接力会话
    if (usedTokens >= handoffThreshold && !agentState.handoffDone && !agentState.pendingInitialPrompt) {
      try {
        const workspaceId = snapshot.workspaceId ?? agent.workspaceId ?? null;
        const cwd = snapshot.cwd || agent.cwd;
        const { entries, headEntries } = await fetchTimelineWindow(session.timeline);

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

        const extracted = buildExtractedContext(extractionInput, entries, headEntries);
        const handoffFilePath = await deps.store.writeHandoffTranscript(
          agent.id,
          extracted.transcriptMarkdown,
          now,
        );
        const handoffPrompt = buildHandoffPrompt(extractionInput, extracted, handoffFilePath);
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

        // 透传角色、原会话标题与可选 Paseo 配置路径，供 resolveTargetConfig 在 [rd]/[fe] 子 Agent 继承路径执行同 Provider 模型对齐；影响范围：新接力会话模型解析。
        const { config, resolvedProviderModel, modelAlignmentNote } = await resolveTargetConfig(
          paseo,
          snapshot,
          configuredTarget,
          logger,
          {
            role,
            sourceTitle: extractionInput.title,
            paseoConfigPath: deps.paseoConfigPath,
          },
        );

        const labels = copyCarriedLabels(snapshot.labels, { includeParent: role === "subagent" });
        labels["context-handoff.from-agent"] = agent.id;
        // 写入权威角色标签 paseo.session-role（"main" 或 "subagent"），让 session-dock 与护栏共享同一信号；业务背景：防止无前缀子 Agent 自动接力被误判为主控；影响范围：新接力会话 labels。
        labels[SESSION_ROLE_LABEL] = role;
        if (role === "subagent" && parentId) {
          // 同时写入 paseo.parent-agent-id 标签与 parent 参数，保证 Paseo 与 Atrium 均能正确嵌套展示
          labels[PARENT_AGENT_ID_LABEL] = parentId;
        }

        // 修复 2：先创建不带 prompt 的接力会话，避免首轮完成回调早于待办写入；保留 thinkingOptionId 失败重试语义。影响范围：接力创建与投递顺序。
        const created = await createAgentWithThinkingFallback(
          paseo,
          workspaceId,
          cwd,
          {
            idempotencyKey: `context-handoff-${agent.id}-${turnId}`,
            config,
            title: newTitle,
            labels,
            ...(role === "subagent" && parentId ? { parent: parentId } : {}),
          },
          logger,
        );

        const delayMinutes = currentSettings.archiveDelayMinutes;
        // 仅当对应 archiveOld* 开关开启时应用 archiveDelayMinutes；0=立即归档，>0=successor 首轮后延迟归档，-1=永不自动归档；影响范围：旧会话归档策略与双向通知文案。
        const shouldDelayArchive = archiveOld && delayMinutes > 0;
        const effectiveDelayMinutes = !archiveOld ? -1 : delayMinutes;
        // 预先固定首条 Prompt 的 messageId 与脱敏标题，随原子登记一并落盘，确保崩溃或双失败后按原 ID 幂等重投；影响范围：pendingInitialPrompt 持久化。
        const initialMessageId = `context-handoff-init:${agent.id}:${turnId}`;
        const safeSourceTitle = extractionInput.title?.trim()
          ? redactSecrets(extractionInput.title.trim())
          : undefined;
        // 构造投递前待恢复状态，覆盖重投正文与宿主接受后的通知、归档所需的最小信息；影响范围：state.json agents.pendingInitialPrompt。
        const pendingPromptRecord: PendingInitialPromptRecord = {
          successorId: created.id,
          turnId,
          messageId: initialMessageId,
          prompt: handoffPrompt,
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
          createdAt: now.toISOString(),
        };

        // 在同一次 state.json 写入中登记 handoffDone、pendingInitialPrompt 与待归档记录，确保投递首条 prompt 前全部恢复状态已原子落盘；影响范围：state.json 原子落盘。
        await deps.store.withArchiveLock(agent.id, async () => {
          const pendingRecord: PendingArchiveRecord | null = shouldDelayArchive
            ? {
                oldAgentId: agent.id,
                successorId: created.id,
                delayMinutes,
                dueAt: null,
                createdAt: now.toISOString(),
              }
            : null;
          await deps.store.commitHandoffCreated({
            agentId: agent.id,
            recordUpdater: (prev) => ({
              ...prev,
              handoffDone: true,
              handoffAt: now.toISOString(),
              handoffTargetAgentId: created.id,
              handoffTokens: usedTokens,
              handoffFilePath,
              pendingInitialPrompt: pendingPromptRecord,
            }),
            pendingArchive: pendingRecord,
          });
          scheduler.cancel(agent.id);
        });

        // 投递首条交接 Prompt；仅在宿主接受后清除 pendingInitialPrompt 并继续通知与立即归档流程，双失败时保留标记以便恢复；影响范围：接力启动与幂等重试。
        const deliveryResult = await completeInitialPromptDelivery({
          deps,
          oldAgentId: agent.id,
          oldSession: session,
          pending: pendingPromptRecord,
          paseo,
          logger,
        });
        archivedOldNow = deliveryResult.archivedOldNow;
        // 标记本轮首次 Handoff 投递成功，防止延迟归档或关闭自动归档时在同回合继续发送 /compact；业务背景：修复单轮跨双阈值误压缩旧会话；影响范围：本轮步骤二门控。
        handoffDeliveredThisTurn = true;
      } catch (err) {
        // Handoff 失败不阻断后续 /compact 兜底逻辑
        logger.error(`[context-handoff] ${role} ${agent.id} Handoff 执行失败，将继续检查 /compact 兜底:`, errorText(err));
      }
    }

    // 二、若旧会话未立即归档、本轮未刚完成 Handoff 投递且未处于有效延迟归档状态，则在达到压缩阈值时触发 /compact 兜底；业务背景：消除 Handoff 成功或待延迟归档旧会话误发 /compact；影响范围：步骤二压缩兜底触发条件。
    let shouldSkipCompactFallback = archivedOldNow || handoffDeliveredThisTurn;
    // 若本轮未立即归档且未刚完成投递，则回读最新持久化状态核对是否已有效排入延迟归档；业务背景：阻止已排入延迟归档的旧会话在后续回合误触发 /compact，同时避免投递双失败仍留有 pendingInitialPrompt 时误拦兜底；影响范围：步骤二压缩兜底门控。
    if (!shouldSkipCompactFallback) {
      // 重读最新会话状态以获取准确的 pendingInitialPrompt 标记；业务背景：区分投递失败与有效待归档；影响范围：步骤二门控判定。
      const latestAgentState = await deps.store.getAgentState(agent.id);
      // 查询该旧会话的延迟归档待办记录；业务背景：识别已排入延迟归档的旧会话；影响范围：步骤二门控判定。
      const pendingArchive = await deps.store.getPendingArchive(agent.id);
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
          turnId,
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
  });

  // 若旧会话此前因 activeTurn 延后过已到期的延迟归档，在本轮结束后立即补执行一次归档核对；影响范围：activeTurn 延后收口。
  const pendingSelf = await deps.store.getPendingArchive(agent.id);
  if (pendingSelf && pendingSelf.dueAt !== null && pendingSelf.dueAt <= now.getTime()) {
    await executePendingArchive(deps, agent.id, paseo);
  }
}
