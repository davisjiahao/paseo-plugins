import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  defineAgentTool,
  type AgentToolContext,
  type AgentToolDefinition,
  type PluginHookResult,
  type PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { createHostClient } from "paseo-switch-client/node";
import { z } from "zod";
import type { ContextHandoffSettings } from "../shared/settings";
import { resolveEffectiveSettings } from "./env-thresholds";
import {
  canAppendTimeline,
  isArchivedTimelineError,
  isIgnoredHelperAgent,
  resolveAgentSnapshotWithFallback,
  resolveParentAgentId,
  resolveSessionRole,
  type AgentSnapshotLike,
  type MidTurnHandoffTracker,
  type NativeSwitchIntent,
  type PaseoServerLike,
  type TurnAfterEvent,
} from "./handoff-engine";
import { BETTER, handoffPeer, providerFamily, hasPendingPermissions, resolveSafeTargetMode, type SafeMode } from "./switch-guards";
export { hasPendingPermissions, resolveSafeTargetMode } from "./switch-guards";
import { classifyCompletionError } from "./network-guard";
import { redactSecrets } from "./redact";
import { GUARD_STATUS_IGNORED_HELPER_TTL_MS, type HandoffStateStore } from "./state";

export const CONTEXT_ROUTE_TOOL_NAME = "context_route";
export const AUTO_ROUTE_ENV_VAR = "AGENT_CTX_AUTO_ROUTE";
export const AUTO_ROUTE_ASTRA_FALLBACK_ENV_VAR = "AGENT_CTX_AUTO_ROUTE_ASTRA_FALLBACK";

const DEFAULT_LOOPBACK_LISTEN = "127.0.0.1:6767";
const DEFAULT_PENDING_SWITCH_TTL_MS = 120_000;
const SWITCH_CONNECT_TIMEOUT_MS = 5_000;
const MAX_HANDOFF_TEXT_CHARS = 2_000;
const MAX_REASON_CHARS = 300;
const COMPACT_REENTRY_RE = /^\/compact(?:\s|$)/i;
const AUTO_RETRY_CARD_KIND = "auto-retry-status";
// 识别受派角色会话标题前缀（兼容前导 [Handoff]），防止无 parent 的独立开发/评审/顾问会话被误判为主控。
const WORKER_ROLE_TITLE_RE = /^\s*(?:\[Handoff\]\s*)*\[(rd|fe|qa|cr|easy|advisor|committee)\]/i;

export type RouteProfileKey = "daily" | "heavy";

type RouteProvider = "antigravity" | typeof BETTER | "codex" | "codex-alt";

export interface RouteProfileSpec {
  readonly key: RouteProfileKey;
  readonly provider: RouteProvider;
  readonly model: "gemini-4-neon" | "gpt-6.3-astra";
  readonly modeId: "default" | "full-access";
  readonly thinkingOptionId: "high" | "xhigh";
  readonly label: string;
}

export const ROUTE_PROFILES: Readonly<Record<RouteProfileKey, RouteProfileSpec>> = {
  daily: {
    key: "daily",
    provider: "antigravity",
    model: "gemini-4-neon",
    modeId: "default",
    thinkingOptionId: "xhigh",
    label: "Gemini 4 Neon (xhigh)",
  },
  heavy: {
    key: "heavy",
    provider: "codex",
    model: "gpt-6.3-astra",
    modeId: "full-access",
    thinkingOptionId: "high",
    label: "GPT-6.3 Astra (high)",
  },
};

const DISABLED_ENV_VALUES = new Set(["0", "false", "off", "no"]);
// 跨模型自动路由（Neon <-> GPT Astra）默认关闭，仅显式开启时生效；同族上下文超限原地交接不受此开关影响。
const ENABLED_ENV_VALUES = new Set(["1", "true", "on", "yes"]);

export const contextRouteInputSchema = z
  .object({
    route: z.enum(["heavy", "daily", "continue"]),
    handoff: z.string().trim().max(MAX_HANDOFF_TEXT_CHARS).optional(),
    reason: z.string().trim().max(MAX_REASON_CHARS).optional(),
    newIndependentTask: z.boolean().optional(),
  })
  .strict();

export type ContextRouteInput = z.output<typeof contextRouteInputSchema>;

export interface SessionOpenCapabilitiesLike {
  readonly tools?: boolean;
  readonly disabledTools?: readonly string[];
  readonly appendSystemPrompt?: boolean;
  readonly mcpServers?: boolean;
}

export type OpenBeforeRequestWithCapabilities = PluginSessionOpenRequest & {
  readonly capabilities?: SessionOpenCapabilitiesLike;
};

export interface SwitchAgentProviderParams {
  provider: RouteProvider;
  model: "gemini-4-neon" | "gpt-6.3-astra";
  modeId: RouteProfileSpec["modeId"];
  thinkingOptionId: "high" | "xhigh";
  activeTurnBehavior: "queue";
  messageId: string;
  text: string;
}

/** 仅供阈值原会话跨 Provider 交接使用的本地原生切换入参，不放宽普通 context_route 校验。 */
export interface InPlaceSwitchAgentProviderParams {
  provider: string;
  model?: string;
  modeId: SafeMode;
  thinkingOptionId?: string;
  activeTurnBehavior: "queue";
  messageId: string;
  text: string;
}

export type InPlaceSwitchExecutionResult =
  | { ok: true; deliveryStatus: "queued" | "executed"; outcome: SwitchAgentProviderOutcome }
  | { ok: false; kind: "confirmed_failure" | "uncertain"; code: string; error: string };

export interface SwitchAgentProviderOutcome {
  agent?: { id?: string; provider?: string; model?: string | null };
  deliveryStatus?: "queued";
}

export interface LocalSwitchClientLike {
  serverId?(): string | undefined;
  listAgentQueue?(agentId: string): Promise<{ held: boolean; items: readonly unknown[] }>;
  fetchAgent?(agentId: string): Promise<{ agent: AgentSnapshotLike } | null>;
  queued?(agentId: string, messageId: string): Promise<boolean>;
  connect(): Promise<void>;
  switchAgentProvider(
    agentId: string,
    options: InPlaceSwitchAgentProviderParams,
    beforeSend?: () => Promise<void>,
    assertBeforeSendSync?: () => void,
  ): Promise<SwitchAgentProviderOutcome>;
  close(): Promise<void>;
}

export type SwitchClientFactory = (options: {
  target: string;
  localCredential?: () => Promise<string | undefined>;
}) => LocalSwitchClientLike;

export interface ModelRouterDeps {
  store: HandoffStateStore;
  getSettings(): Promise<ContextHandoffSettings> | ContextHandoffSettings;
  getCachedSettings(): ContextHandoffSettings;
  env?: NodeJS.ProcessEnv;
  thresholdEnvFile?: string | null;
  pendingSwitchIntents?: Map<string, NativeSwitchIntent>;
  midTurnTracker?: MidTurnHandoffTracker;
  now?: () => Date;
  logger?: Pick<Console, "info" | "warn" | "error"> & Partial<Pick<Console, "debug">>;
  isArchived?: (agentId: string) => boolean;
  paseoHome?: string;
  paseoConfigPath?: string;
  createSwitchClient?: SwitchClientFactory;
  pendingSwitchTtlMs?: number;
  hasInPlaceJob?: (id: string) => boolean;
}

interface PendingRouteRecord {
  fromProvider: string;
  toProvider: string;
  targetProfile: RouteProfileKey;
  source: "tool" | "astra_fallback";
  sourceTurnId: string | null;
  messageId: string;
  queuedAtMs: number;
  openedNewProvider: boolean;
}

interface AstraFallbackState {
  degradedOnceInOutage: boolean;
  blockHeavyUntilNeonTurnDone: boolean;
  attemptedTurnIds: Set<string>;
}

export type AstraUnavailabilityKind = "confirmed_hard" | "outage_candidate" | "not_unavailable";

// 只处理 Codex 失败事件里的实际拒绝，订阅用量报告和积分数从不参与路由。
const PROVIDER_DENIED_RE =
  /^(?:(?:error|codex|provider|unexpected status|http(?: error)?|status(?: code)?)[: ]+)*(?:401|402|403|429|insufficient_quota|billing_hard_limit(?:_reached)?|billing limit reached|rate_limit_exceeded|authentication_error|invalid_api_key|unauthorized|too many requests|payment required|quota exceeded|out of credits|you.ve hit your usage limit)\b/i;

// 严格排除业务/参数/代码/工具/权限/上下文超限报错，避免误判为 Astra 服务不可用。
const BUSINESS_OR_CONTEXT_EXCLUSION_RE =
  /\b(?:context_length_exceeded|maximum\s+context\s+length|context\s+window\s+exceeded|invalid_request_error|Bad\s+Request|Unprocessable\s+Entity|ValidationError|TypeError|SyntaxError|ReferenceError|RangeError|AssertionError|schema\s+validation|invalid\s+(?:argument|parameter|input|json)|tool\s+call\s+cancell?ed|tool\s+execution\s+failed|permission\s+denied|file\s+not\s+found|command\s+failed|non-zero\s+exit|exit\s+code\s+\d+|test\s+failed|lint\s+failed|compile\s+error|merge\s+conflict|AGENT_NOT_FOUND|aborted\s+by\s+user|user\s+rejected|EACCES|EPERM|ENOENT|EISDIR|ENOTDIR)\b|(?:^|[\s(["'=;]|(?<!\d):)(?:400|422)(?=$|[\s:;.,)\]"'}])/i;

// Tier 1：确认为不可重试的模型/Provider/服务不可用硬错误（auto-retry 永不重试此类错误）。
const CONFIRMED_HARD_UNAVAILABLE_RE =
  /\b(?:MODEL_NOT_ROUTABLE|model_not_found|model_unavailable|model_not_available|unsupported_model|provider_unavailable|codex_unavailable|service_disabled|backend_unavailable|upstream_unavailable|no_healthy_upstream|ACP\s+process\s+exited)\b|\bno\s+available\s+(?:upstream|backend|channel|provider|model)s?\b|\b(?:model|gpt-6\.3-astra|astra|codex|provider|backend|upstream)\b[^.\n]{0,40}\b(?:not\s+available|unavailable|offline|disabled|not\s+found|not\s+installed|decommissioned|exited)\b/i;

// Tier 2：传输/网关/过载故障候选信号（需结合 provider/model 不可用或 auto-retry Exhausted 二次确认，避免与重试冲突）。
const OUTAGE_HTTP_CODE_RE =
  /\b(?:502|503|504|529)\b(?!\s*(?:(?:ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|bytes?|kb|mb|gb|tb|px|pt|em|rem)\b|%))/i;
const OUTAGE_CANDIDATE_RE =
  /\b(?:SERVICE_UNAVAILABLE|PROVIDER_UNAVAILABLE|UPSTREAM_UNAVAILABLE|MODEL_UNAVAILABLE|OVERLOADED|overloaded_error|service\s+unavailable|temporarily\s+unavailable|bad\s+gateway|gateway\s+timeout|server\s+overload(?:ed)?|upstream\s+(?:error|timeout|timed\s+out|unavailable|down)|circuit\s+open|acp-proxy\s+failure|gRPC\s+UNAVAILABLE|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH)\b/i;
// 明确属于宿主拒绝切换且未产生切换副作用的错误模式（供 auto 模式判定是否允许安全回退新建会话）。
function safeErrorText(error: unknown, secretToScrub?: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  let sanitized = redactSecrets(raw);
  if (secretToScrub && secretToScrub.length >= 4) {
    sanitized = sanitized.split(secretToScrub).join("[REDACTED]");
  }
  return sanitized.replace(/\s+/g, " ").trim().slice(0, 240);
}

function normalizeToken(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export function isAutoRouteEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = normalizeToken(env[AUTO_ROUTE_ENV_VAR]);
  return ENABLED_ENV_VALUES.has(raw);
}

export function isAstraFallbackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = normalizeToken(env[AUTO_ROUTE_ASTRA_FALLBACK_ENV_VAR]);
  return !raw || !DISABLED_ENV_VALUES.has(raw);
}

/**
 * 严格校验本地 Paseo daemon 监听目标，仅允许回环地址并拒绝环境注入的任意远程目标。
 */
export function parseLoopbackListenTarget(raw: string): string {
  // daemon.listen 可同时列出回环与局域网端点。只允许本机回环，绝不把凭据带到其他地址。
  const trimmed = raw.split(",").map(x => x.trim()).find(x =>
    /^(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1?\]):\d{1,5}$/i.test(x)
  ) ?? "";
  if (!trimmed || /[\s/@?#]/.test(trimmed) || trimmed.includes("://")) {
    throw new Error("拒绝非回环地址的本地切换目标");
  }

  let host: string;
  let portStr: string;
  const ipv6Match = trimmed.match(/^\[([^\]]+)\]:(\d{1,5})$/);
  if (ipv6Match) {
    host = ipv6Match[1]!.toLowerCase();
    portStr = ipv6Match[2]!;
    if (host !== "::1" && host !== "::") {
      throw new Error("拒绝非回环 IPv6 地址的本地切换目标");
    }
    host = "[::1]";
  } else {
    const colonIdx = trimmed.lastIndexOf(":");
    if (colonIdx <= 0 || trimmed.indexOf(":") !== colonIdx) {
      throw new Error("本地切换目标缺少合法端口或包含非法格式");
    }
    host = trimmed.slice(0, colonIdx).toLowerCase();
    portStr = trimmed.slice(colonIdx + 1);
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "0.0.0.0") {
      throw new Error("拒绝非回环主机的本地切换目标");
    }
    host = "127.0.0.1";
  }

  if (!/^\d{1,5}$/.test(portStr)) {
    throw new Error("本地切换目标端口非法");
  }
  const port = Number.parseInt(portStr, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("本地切换目标端口超出合法范围");
  }
  return `${host}:${port}`;
}

const WINDOWS_NAMED_PIPE_PREFIX = "\\\\.\\pipe\\";

/**
 * 严格校验本机 owner IPC 端点（仅允许 Unix Domain Socket 绝对路径或本机 Windows named pipe），
 * 拒绝路径穿越、远程 URL/主机、空白/控制字符与 query/fragment，标准化为 unix:// 或 pipe://。
 */
export function parseOwnerEndpointTarget(raw: string): string {
  if (typeof raw !== "string" || !raw || /[\s\x00-\x1f\x7f?#]/.test(raw)) {
    throw new Error("拒绝非法的本地 ownerEndpoint 目标");
  }

  let candidate = raw;
  let explicitScheme: "unix" | "pipe" | null = null;
  if (candidate.startsWith("unix://")) {
    explicitScheme = "unix";
    candidate = candidate.slice("unix://".length);
  } else if (candidate.startsWith("pipe://")) {
    explicitScheme = "pipe";
    candidate = candidate.slice("pipe://".length);
  } else if (candidate.includes("://")) {
    throw new Error("拒绝远程或非 IPC 协议的 ownerEndpoint 目标");
  }

  if (!candidate || candidate.includes("://")) {
    throw new Error("拒绝非法的本地 ownerEndpoint 目标");
  }

  if (explicitScheme !== "unix" && candidate.startsWith(WINDOWS_NAMED_PIPE_PREFIX)) {
    const pipeName = candidate.slice(WINDOWS_NAMED_PIPE_PREFIX.length);
    if (!pipeName || /[/:]/.test(pipeName)) {
      throw new Error("拒绝非法的 Windows named pipe ownerEndpoint");
    }
    const segments = pipeName.split("\\");
    if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
      throw new Error("拒绝包含路径穿越的 Windows named pipe ownerEndpoint");
    }
    return `pipe://${candidate}`;
  }

  if (explicitScheme === "pipe") {
    throw new Error("拒绝非本机 Windows named pipe 的 ownerEndpoint 目标");
  }

  // Unix Domain Socket：仅允许单个 "/" 开头的规范绝对路径，拒绝 "//"、相对路径、"~/"、反斜杠及 "."/".." 片段。
  if (!candidate.startsWith("/") || candidate.startsWith("//") || candidate.endsWith("/") || candidate.includes("\\")) {
    throw new Error("拒绝非本机绝对路径的 Unix socket ownerEndpoint");
  }
  const segments = candidate.slice(1).split("/");
  if (segments.length === 0 || segments.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new Error("拒绝包含路径穿越或空片段的 Unix socket ownerEndpoint");
  }
  return `unix://${candidate}`;
}

interface LocalDaemonConnection {
  readonly target: string;
  readonly useOwnerIpc: boolean;
}

interface PaseoPidLockRecord {
  pid?: unknown;
  listen?: unknown;
  serverId?: unknown;
  ownerEndpoint?: unknown;
}

interface WorkerOwnerEndpointRecord {
  supervisorPid?: unknown;
  serverId?: unknown;
  ownerEndpoint?: unknown;
}

async function readOptionalJsonObject<T extends object>(filePath: string, label: string): Promise<T | null> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return null;
    throw new Error(`读取本地 ${label} 失败 (${code ?? "READ_ERROR"})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`读取本地 ${label} 失败 (INVALID_JSON)`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`读取本地 ${label} 失败 (INVALID_FORMAT)`);
  }
  return parsed as T;
}

async function resolveOwnerEndpointFromHome(paseoHome: string): Promise<string | null> {
  const lock = await readOptionalJsonObject<PaseoPidLockRecord>(path.join(paseoHome, "paseo.pid"), "Paseo pid 文件");
  if (!lock) return null;

  // 区分字段缺失与显式传入 null/非字符串：仅字段缺席时尝试回退，显式非法值立即拒绝以防静默降级泄露 local-credential。
  if (Object.hasOwn(lock, "ownerEndpoint") && lock.ownerEndpoint !== undefined) {
    if (typeof lock.ownerEndpoint !== "string") {
      throw new Error("拒绝非字符串的本地 ownerEndpoint 目标");
    }
    return parseOwnerEndpointTarget(lock.ownerEndpoint);
  }

  // Paseo 0.22.0 旧 supervisor 热升级场景：paseo.pid 无 ownerEndpoint 时仅在 pid/serverId/回环 listen 均合法并严格匹配后采用 worker-owner-endpoint.json。
  const hasPid = typeof lock.pid === "number" && Number.isSafeInteger(lock.pid) && lock.pid > 0;
  const hasServerId = typeof lock.serverId === "string" && lock.serverId.trim().length > 0;
  let hasValidListen = false;
  if (typeof lock.listen === "string" && lock.listen.trim().length > 0) {
    try {
      parseLoopbackListenTarget(lock.listen);
      hasValidListen = true;
    } catch {
      hasValidListen = false;
    }
  }
  if (!hasPid || !hasServerId || !hasValidListen) {
    return null;
  }

  const workerRecord = await readOptionalJsonObject<WorkerOwnerEndpointRecord>(
    path.join(paseoHome, "worker-owner-endpoint.json"),
    "Paseo worker-owner-endpoint 文件",
  );
  if (!workerRecord) return null;

  if (workerRecord.supervisorPid !== lock.pid || workerRecord.serverId !== lock.serverId) {
    return null;
  }
  if (!Object.hasOwn(workerRecord, "ownerEndpoint") || workerRecord.ownerEndpoint === undefined) {
    return null;
  }
  if (typeof workerRecord.ownerEndpoint !== "string") {
    throw new Error("拒绝非字符串的本地 ownerEndpoint 目标");
  }
  return parseOwnerEndpointTarget(workerRecord.ownerEndpoint);
}

async function resolveLocalDaemonTarget(paseoHome: string, customConfigPath?: string): Promise<string> {
  const configPath = customConfigPath?.trim() || path.join(paseoHome, "config.json");
  let rawListen = DEFAULT_LOOPBACK_LISTEN;
  try {
    const text = await readFile(configPath, "utf8");
    const parsed = JSON.parse(text) as { daemon?: { listen?: unknown } } | null;
    if (typeof parsed?.daemon?.listen === "string" && parsed.daemon.listen.trim()) {
      rawListen = parsed.daemon.listen.trim();
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      throw new Error(`读取本地 Paseo 配置失败 (${code ?? "INVALID_CONFIG"})`);
    }
  }
  return parseLoopbackListenTarget(rawListen);
}

async function resolveLocalDaemonConnection(
  paseoHome: string,
  customConfigPath?: string,
): Promise<LocalDaemonConnection> {
  const ownerTarget = await resolveOwnerEndpointFromHome(paseoHome);
  if (ownerTarget) {
    return { target: ownerTarget, useOwnerIpc: true };
  }
  const target = await resolveLocalDaemonTarget(paseoHome, customConfigPath);
  return { target, useOwnerIpc: false };
}

export function resolveEffectiveThinking(snapshot: Pick<AgentSnapshotLike, "thinkingOptionId" | "effectiveThinkingOptionId">): string {
  const effective = normalizeToken(snapshot.effectiveThinkingOptionId);
  if (effective) return effective;
  return normalizeToken(snapshot.thinkingOptionId);
}

/**
 * 判定会话是否为子 Agent 或受派角色（开发/QA/评审/顾问等）而非顶层主控。
 * 显式标注 paseo.session-role=main 时优先视为主控交接链。
 */
function isDelegatedWorkerSession(
  hookAgent: Pick<TurnAfterEvent["agent"], "labels" | "title">,
  snapshot?: Pick<AgentSnapshotLike, "labels" | "title"> | null,
  parentId?: string | null,
): boolean {
  const explicitRole =
    normalizeToken(snapshot?.labels?.["paseo.session-role"]) ||
    normalizeToken(hookAgent.labels?.["paseo.session-role"]);
  if (explicitRole === "main") return false;
  if (resolveSessionRole(hookAgent, snapshot, parentId) !== "main") return true;
  const title = snapshot?.title ?? hookAgent.title ?? "";
  return WORKER_ROLE_TITLE_RE.test(title);
}

export function identifyAllowedProfile(snapshot: AgentSnapshotLike): RouteProfileSpec | null {
  const family = providerFamily(snapshot.provider);
  if (!family) return null;
  const profile = family === "codex" ? ROUTE_PROFILES.heavy : ROUTE_PROFILES.daily;
  if (snapshot.model !== profile.model) return null;
  if (resolveEffectiveThinking(snapshot) !== profile.thinkingOptionId) return null;
  return { ...profile, provider: snapshot.provider as RouteProvider };
}

// 新任务、跨族切档与 Astra 失败降级仅使用内置主 ID（antigravity / codex）；配对 ID 仅用于同族原地交接，绝不作别名兜底。
// 宿主可用列表未知或为空时兼容旧逻辑（仅返回主 ID）；列表非空时必须确认主 ID 明确可用。
function resolveRouteTarget(
  key: RouteProfileKey,
  list?: ReadonlyArray<{ provider: string; available: boolean }>,
): RouteProfileSpec | null {
  const profile = ROUTE_PROFILES[key];
  if (!list?.length) return profile;
  return list.some((p) => p.provider === profile.provider && p.available === true) ? profile : null;
}

function extractActiveTurnId(activeTurn: unknown): string | null {
  if (typeof activeTurn === "string" && activeTurn.trim()) return activeTurn.trim();
  if (activeTurn && typeof activeTurn === "object") {
    const rec = activeTurn as Record<string, unknown>;
    if (typeof rec.turnId === "string" && rec.turnId.trim()) return rec.turnId.trim();
    if (typeof rec.id === "string" && rec.id.trim()) return rec.id.trim();
  }
  return null;
}

function isRealTurnTimelineEntry(entry: { turnId?: string; item?: { type?: string } }): boolean {
  if (typeof entry.turnId !== "string" || entry.turnId.trim().length === 0) return false;
  return entry.item?.type !== "plugin";
}

function inspectTailTimeline(
  entries: ReadonlyArray<{ turnId?: string; item?: { type?: string; text?: string; kind?: string; data?: unknown } }>,
  turnId: string,
): {
  lastRealTurnId: string | null;
  wasCompaction: boolean;
  autoRetryStatus: string | null;
} {
  let lastRealTurnId: string | null = null;
  let wasCompaction = false;
  let autoRetryStatus: string | null = null;

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry) continue;
    if (lastRealTurnId === null && isRealTurnTimelineEntry(entry)) {
      lastRealTurnId = entry.turnId!.trim();
    }
    if (
      entry.turnId === turnId &&
      (entry.item?.type === "compaction" ||
        (entry.item?.type === "user_message" &&
          typeof entry.item.text === "string" &&
          COMPACT_REENTRY_RE.test(entry.item.text.trimStart())))
    ) {
      wasCompaction = true;
    }
    if (entry.turnId === turnId && autoRetryStatus === null && entry.item?.type === "plugin" && entry.item.kind === AUTO_RETRY_CARD_KIND) {
      const status = (entry.item.data as { status?: unknown } | undefined)?.status;
      if (typeof status === "string" && status.trim()) {
        autoRetryStatus = status.trim();
      }
    }
  }

  return { lastRealTurnId, wasCompaction, autoRetryStatus };
}

/**
 * 分类 Astra failed 回合报错，严格区分服务不可用 vs 业务/代码/参数报错，绝不看余额或 usage。
 */
export function classifyAstraServiceUnavailability(
  errorMessage: string | null | undefined,
  errorCode?: string | null,
): AstraUnavailabilityKind {
  const parts = [errorCode?.trim() || "", errorMessage?.trim() || ""].filter(Boolean);
  if (parts.length === 0) return "not_unavailable";
  const combined = parts.join(": ");

  // 工具和业务失败不代表模型不可用。明确的模型拒绝码优先于说明文字及帮助链接。
  const code = normalizeToken(errorCode);
  if (/^(?:tool|mcp|command|business|user|validation|context)(?:[._-]|$)/.test(code)) return "not_unavailable";
  if (/^(?:insufficient_quota|billing_hard_limit(?:_reached)?|rate_limit_exceeded|authentication_error|invalid_api_key)$/.test(code) ||
      CONFIRMED_HARD_UNAVAILABLE_RE.test(code)) return "confirmed_hard";
  const msg = errorMessage?.trim() ?? "";
  // 通用错误码或 HTTP 状态没有指明来源。若附带其他服务的地址，不能据此认定 GPT 拒绝请求。
  for (const [address] of msg.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    try {
      const host = new URL(address).hostname;
      if (!["api.openai.com", "chatgpt.com", "platform.openai.com"].includes(host)) return "not_unavailable";
    } catch {
      return "not_unavailable";
    }
  }
  if (BUSINESS_OR_CONTEXT_EXCLUSION_RE.test(combined) ||
      /\b(?:business api|tool execution|tool error|user endpoint|test endpoint|(?:GET|POST|PATCH|DELETE|PUT|HEAD)\s+(?:\/|https?:))|业务接口|被测服务/i.test(msg)) {
    return "not_unavailable";
  }
  // 无明确来源的响应只接受模型错误前缀，不能把正文提到的业务 HTTP 状态当作提供方拒绝。
  if (PROVIDER_DENIED_RE.test(code) || PROVIDER_DENIED_RE.test(msg) ||
      (msg.startsWith("{") && classifyCompletionError(msg) === "usage_limit")) return "confirmed_hard";
  if (CONFIRMED_HARD_UNAVAILABLE_RE.test(combined)) {
    return "confirmed_hard";
  }
  if (OUTAGE_HTTP_CODE_RE.test(combined) || OUTAGE_CANDIDATE_RE.test(combined)) {
    return "outage_candidate";
  }
  return "not_unavailable";
}

export function buildSwitchHandoffText(
  fromProfile: RouteProfileSpec,
  toProfile: RouteProfileSpec,
  sanitizedHandoff: string,
): string {
  return [
    `[Context Route 交接 | ${fromProfile.provider}/${fromProfile.model} -> ${toProfile.provider}/${toProfile.model}]`,
    sanitizedHandoff,
    "请直接基于当前同一会话历史继续处理，无需重复寒暄。",
  ].join("\n");
}

export function buildAstraFallbackText(sanitizedErrorSummary: string, source: RouteProvider, target: RouteProvider): string {
  return [
    `[Context Route 自动降级 | ${source}/${ROUTE_PROFILES.heavy.model} -> ${target}/${ROUTE_PROFILES.daily.model}]`,
    `检测到上一回合 Astra 服务不可用（${sanitizedErrorSummary}），已同会话单次降级至 ${ROUTE_PROFILES.daily.label}。`,
    "请基于当前同一会话历史继续完成用户未完成的请求；本回合请勿再切回 Astra。",
  ].join("\n");
}

/** 本地兜底/切换客户端显式声明的能力集（对齐 Paseo 0.22+ CLIENT_CAPS.projectlessWorkspaces，补齐 plugin-process 漏传的无项目工作区可见性）。 */
export const LOCAL_CLIENT_CAPABILITIES = {
  projectless_workspaces: true,
} as const;

export function defaultCreateSwitchClient(
  options: {
    target: string;
    localCredential?: () => Promise<string | undefined>;
  },
  hostClientFactory: typeof createHostClient = createHostClient,
): LocalSwitchClientLike {
  let client: ReturnType<typeof createHostClient> | null = null;
  let closed = false;

  const requireClient = (): ReturnType<typeof createHostClient> => {
    if (!client) throw new Error("本地切换客户端尚未连接");
    return client;
  };

  return {
    connect: async () => {
      const legacyLocalCredential = options.localCredential ? await options.localCredential() : undefined;
      if (closed) throw new Error("本地切换客户端已关闭");
      client = hostClientFactory(options.target, {
        clientId: randomUUID(),
        clientType: "cli",
        ...(legacyLocalCredential ? { legacyLocalCredential } : {}),
        capabilities: { ...LOCAL_CLIENT_CAPABILITIES },
        reconnect: { enabled: false },
        connectTimeoutMs: SWITCH_CONNECT_TIMEOUT_MS,
      });
      await client.connect();
    },
    serverId: () => requireClient().getLastServerInfoMessage()?.serverId,
    fetchAgent: id => requireClient().fetchAgent(id),
    listAgentQueue: id => requireClient().listAgentQueue(id),
    queued: async (id, messageId) => {
      const q = await requireClient().listAgentQueue(id);
      return !q.held && q.items.some(item => item.id === messageId && !item.held);
    },
    switchAgentProvider: async (agentId, switchOptions, beforeSend, assertBeforeSendSync) => {
      const active = requireClient();
      const queue = await active.listAgentQueue(agentId);
      if (queue.held || queue.items.length) throw new Error("队列暂停或有未处理消息，禁止插队切换");
      // 最终队列查询返回后、真实发出切换 RPC 前执行最后一次代次/失效/deadline 关口。
      if (beforeSend) await beforeSend();
      // 紧贴底层调用点执行零让权同步校验，消除最后一次 await 恢复与真实发起切换之间残留的本地失效窗口。
      if (assertBeforeSendSync) assertBeforeSendSync();
      return active.switchAgentProvider(agentId, switchOptions);
    },
    close: async () => {
      closed = true;
      if (client) await client.close();
    },
  };
}

/**
 * 主控自动双模型路由器（Gemini 4 Neon xhigh <-> GPT-6.3 Astra high）：
 * 1) 经 agent.open.before 注入自有工具 context_route（按会话资格与 capabilities 门控，不可用时保持原流程并输出诊断）；
 * 2) 工具执行期重新核验顶层主控身份、模型/thinking 白名单、非只读无提权模式与既有 Handoff/compact/pending/归档冲突，经隔离 0.22.0 本地客户端（优先 owner IPC，兼容回环回退）发起同 ID native queue 切换；
 * 3) Astra 确认服务不可用时在 agent.turn.after 单次降级至 Neon，防重投、防与 auto-retry/Handoff 冲突、防回弹循环，并在插件热重载时清理全部连接与状态。
 */
const DAILY_REPLY = "切回 Gemini 4 Neon，接续新的日常任务。";
export class ModelRouter {
  private readonly dailyEnabled = new Set<string>();
  private readonly deps: ModelRouterDeps;
  private readonly logger: Pick<Console, "info" | "warn" | "error"> & Partial<Pick<Console, "debug">>;
  private readonly pendingRouteByAgent = new Map<string, PendingRouteRecord>();
  private readonly lastSwitchedTurnByAgent = new Map<string, string>();
  private readonly fallbackStateByAgent = new Map<string, AstraFallbackState>();
  private readonly inFlightAgents = new Set<string>();
  private readonly activeClients = new Set<LocalSwitchClientLike>();
  private disposed = false;
  readonly tool: AgentToolDefinition;

  constructor(deps: ModelRouterDeps) {
    this.deps = deps;
    this.logger = deps.logger ?? console;
    this.tool = defineAgentTool({
      name: CONTEXT_ROUTE_TOOL_NAME,
      title: "Switch Main Model Route",
      description:
        "在当前同一顶层主控会话中按语义路由模型（Gemini 4 Neon xhigh <-> GPT-6.3 Astra high），通过 native queue 排队交接，不更换会话 ID。参数：route=heavy(切至 Astra high，权限 full-access)/daily(切回 Neon xhigh，需 newIndependentTask=true)/continue(保持当前)；切换时必须提供简短 handoff 摘要；禁止传入 agentId/model/modeId 等额外字段。",
      input: contextRouteInputSchema,
      execute: (input, context) => this.executeTool(input, context),
    });
  }

  private nowMs(): number {
    return (this.deps.now ? this.deps.now() : new Date()).getTime();
  }

  private env(): NodeJS.ProcessEnv {
    return this.deps.env ?? process.env;
  }

  private pendingTtlMs(): number {
    return this.deps.pendingSwitchTtlMs ?? DEFAULT_PENDING_SWITCH_TTL_MS;
  }

  private resolvePaseoHome(): string {
    return (
      this.deps.paseoHome?.trim() ||
      this.env().PASEO_HOME?.trim() ||
      path.join(os.homedir(), ".paseo")
    );
  }

  private getActivePendingRoute(agentId: string): PendingRouteRecord | null {
    const rec = this.pendingRouteByAgent.get(agentId);
    if (!rec) return null;
    if (this.nowMs() - rec.queuedAtMs > this.pendingTtlMs()) {
      this.pendingRouteByAgent.delete(agentId);
      return null;
    }
    return rec;
  }

  private getFallbackState(agentId: string): AstraFallbackState {
    let state = this.fallbackStateByAgent.get(agentId);
    if (!state) {
      state = {
        degradedOnceInOutage: false,
        blockHeavyUntilNeonTurnDone: false,
        attemptedTurnIds: new Set<string>(),
      };
      this.fallbackStateByAgent.set(agentId, state);
    }
    return state;
  }

  /** 仅判断外部 context_route 待执行路由锁（不含本次自身 inFlightAgents），避免原地交接 canDispatch 自锁同时保持外部冲突阻断。 */
  hasPendingRoute(agentId: string): boolean {
    return this.getActivePendingRoute(agentId) !== null;
  }

  hasPendingSwitch(agentId: string): boolean {
    return this.hasPendingRoute(agentId) || this.inFlightAgents.has(agentId);
  }

  /** 复用回环连接与凭据脱敏。仅在调用切换 RPC 前的连接失败或发送前门禁拒绝可明确排除副作用。 */
  async executeInPlaceHandoffSwitch(
    agentId: string,
    params: InPlaceSwitchAgentProviderParams,
    context: {
      serverId?: string;
      fromProvider: string;
      sourceTurnId: string;
      canDispatch: () => Promise<boolean>;
      canSend?: () => Promise<boolean>;
      canSendSync?: () => boolean;
    },
  ): Promise<InPlaceSwitchExecutionResult> {
    if (this.disposed || this.hasPendingSwitch(agentId)) {
      return { ok: false, kind: "uncertain", code: "switch_busy", error: "切换已取消或存在待办" };
    }
    this.inFlightAgents.add(agentId);
    let connected = false;
    let ready = false;
    let finalCheckRejected = false;
    try {
      const outcome = await this.runLocalSwitch(
        agentId,
        params,
        async client => {
          connected = true;
          if (context.serverId && client.serverId && client.serverId() !== context.serverId) {
            throw new Error("本地切换连接与来源宿主不一致");
          }
          if (this.hasPendingRoute(agentId) || !(await context.canDispatch()) || this.disposed) {
            throw new Error("源会话已变化，取消切换");
          }
          ready = true;
        },
        async () => {
          const finalGuard = context.canSend ?? context.canDispatch;
          if (this.hasPendingRoute(agentId) || !(await finalGuard()) || this.disposed) {
            finalCheckRejected = true;
            throw new Error("源会话已变化，取消切换");
          }
        },
        context.canSendSync
          ? () => {
              if (this.hasPendingRoute(agentId) || !context.canSendSync!() || this.disposed) {
                finalCheckRejected = true;
                throw new Error("源会话已变化，取消切换");
              }
            }
          : undefined,
      );
      if (this.disposed || (outcome.deliveryStatus !== "queued" &&
          (outcome.agent?.id !== agentId || outcome.agent.provider !== params.provider))) {
        return { ok: false, kind: "uncertain", code: "switch_unverified", error: "切换结果未确认" };
      }
      // 引擎已在 RPC 前持久化待办。这里再写一份路由锁会在首轮早于回执时误锁后续请求。
      return { ok: true, deliveryStatus: outcome.deliveryStatus ?? "executed", outcome };
    } catch (err) {
      // 队列为空、探测失败或错误字符串均不能证明请求未被接受；仅明确未发送 RPC 的阶段可返回 confirmed_failure。
      if ((connected && !ready) || finalCheckRejected) {
        return { ok: false, kind: "confirmed_failure", code: "source_changed", error: safeErrorText(err) };
      }
      // 公开客户端将 accepted=false 转为具名错误。仅作诊断，不能证明队列拒启或原请求失效。
      if (ready && err instanceof Error && err.name === "AgentProviderSwitchError") {
        return { ok: false, kind: "uncertain", code: "switch_rpc_rejected", error: safeErrorText(err) };
      }
      return ready || this.disposed
        ? { ok: false, kind: "uncertain", code: "switch_uncertain", error: safeErrorText(err) }
        : { ok: false, kind: "confirmed_failure", code: "connect_or_config_failed", error: safeErrorText(err) };
    } finally {
      this.inFlightAgents.delete(agentId);
    }
  }

  /** 判断刚结束的回合是否为本回合刚通过 context_route 发起排队切换的源回合，供外层跳过同回合阈值 Handoff 竞态。 */
  isPendingSourceTurn(agentId: string, turnId: string | null | undefined): boolean {
    const pending = this.getActivePendingRoute(agentId);
    if (!pending || pending.source !== "tool") return false;
    const normalizedTurnId = typeof turnId === "string" ? turnId.trim() : "";
    if (pending.sourceTurnId && normalizedTurnId) {
      return pending.sourceTurnId === normalizedTurnId;
    }
    return !pending.openedNewProvider;
  }

  async fetchSwitchAgent(id: string): Promise<AgentSnapshotLike | null> {
    return this.withLocalClient(async client => (await client.fetchAgent?.(id))?.agent ?? null);
  }

  /** 共享快照解析：优先使用宿主实时快照，为空时复用带 projectless_workspaces 能力的本地 fetchSwitchAgent 兜底并沿用限频日志。 */
  private async resolveAgentSnapshot(
    agentId: string,
    sessionSnapshot: AgentSnapshotLike | null | undefined,
    stage: string,
  ): Promise<AgentSnapshotLike | null> {
    const resolved = await resolveAgentSnapshotWithFallback(
      {
        store: this.deps.store,
        now: this.deps.now,
        fetchSwitchAgent: (id) => this.fetchSwitchAgent(id),
      },
      agentId,
      sessionSnapshot,
      this.logger,
      stage,
    );
    return resolved.snapshot;
  }

  async switchQueueEmpty(id: string): Promise<boolean> {
    return this.withLocalClient(async client => {
      const queue = await client.listAgentQueue?.(id);
      return queue?.held === false && queue.items.length === 0;
    });
  }

  private async withLocalClient<T>(run: (client: LocalSwitchClientLike) => Promise<T>): Promise<T> {
    if (this.disposed) {
      throw new Error("model-router 已释放，拒绝发起切换");
    }
    const paseoHome = this.resolvePaseoHome();
    const { target, useOwnerIpc } = await resolveLocalDaemonConnection(paseoHome, this.deps.paseoConfigPath);
    let loadedCredential: string | undefined;

    const localCredential = useOwnerIpc
      ? undefined
      : async (): Promise<string | undefined> => {
          const credentialPath = path.join(paseoHome, "local-credential");
          const raw = (await readFile(credentialPath, "utf8")).trim();
          loadedCredential = raw || undefined;
          return loadedCredential;
        };

    const factory = this.deps.createSwitchClient ?? defaultCreateSwitchClient;
    const client = factory(localCredential ? { target, localCredential } : { target });
    this.activeClients.add(client);
    try {
      if (this.disposed) {
        throw new Error("model-router 已释放，已中止切换连接");
      }
      await client.connect();
      if (this.disposed) {
        throw new Error("model-router 已释放，已中止 switchAgentProvider");
      }
      return await run(client);
    } catch (err) {
      const sanitized = new Error(safeErrorText(err, loadedCredential));
      if (err instanceof Error && err.name === "AgentProviderSwitchError") sanitized.name = err.name;
      throw sanitized;
    } finally {
      this.activeClients.delete(client);
      await client.close().catch(() => undefined);
    }
  }

  private async runLocalSwitch(
    agentId: string,
    params: InPlaceSwitchAgentProviderParams | { checkMessage: string },
    beforeDispatch?: (client: LocalSwitchClientLike) => Promise<void>,
    beforeSend?: () => Promise<void>,
    assertBeforeSendSync?: () => void,
  ): Promise<SwitchAgentProviderOutcome> {
    return this.withLocalClient(async client => {
      if ("checkMessage" in params) {
        const queued = await client.queued?.(agentId, params.checkMessage);
        if (queued === undefined) throw new Error("宿主未提供队列核验");
        return queued ? { deliveryStatus: "queued" } : {};
      }
      if (beforeDispatch) await beforeDispatch(client);
      else {
        // 连接建立期间可能已有阈值交接占位或原生切换，最后一次复核后才允许投递。
        const state = await this.deps.store.getAgentState(agentId);
        if (this.disposed || this.deps.hasInPlaceJob?.(agentId) || state.pendingInPlaceSwitch ||
            state.pendingInPlaceCompact || state.pendingInitialPrompt || this.deps.pendingSwitchIntents?.has(agentId)) {
          throw new Error("会话已进入其他交接流程，取消路由");
        }
      }
      let beforeSendRejected = false;
      const guardedBeforeSend = beforeSend
        ? async () => {
            try {
              await beforeSend();
            } catch (err) {
              beforeSendRejected = true;
              throw err;
            }
          }
        : undefined;
      const guardedAssertBeforeSendSync = assertBeforeSendSync
        ? () => {
            try {
              assertBeforeSendSync();
            } catch (err) {
              beforeSendRejected = true;
              throw err;
            }
          }
        : undefined;
      try {
        return await client.switchAgentProvider(agentId, params, guardedBeforeSend, guardedAssertBeforeSendSync);
      } catch (error) {
        if (beforeSendRejected) throw error;
        // 响应丢失不代表入队失败。只核对原消息，绝不重投。
        if (await client.queued?.(agentId, params.messageId)) return { deliveryStatus: "queued" };
        throw error;
      }
    });
  }

  /**
   * 同步处理 agent.open.before（零写盘、零阻塞、fail-open）：
   * 仅对已启用且符合顶层 Neon/Astra 条件的交互会话注入 context_route；能力不足时保持原流程并输出可诊断日志。
   */
  handleOpenBefore(
    request: OpenBeforeRequestWithCapabilities,
    paseo: PaseoServerLike,
  ): PluginHookResult<"agent.open.before"> {
    try {
      if (this.disposed || !request?.agentId) return undefined;
      if (request.purpose === "history" || (request as { reason?: unknown }).reason === "history") {
        return undefined;
      }

      this.dailyEnabled.delete(request.agentId);
      const provider = request.provider;
      const family = providerFamily(provider);
      const pending = this.getActivePendingRoute(request.agentId);
      if (pending && provider === pending.toProvider) {
        pending.openedNewProvider = true;
      }

      const cachedSettings = this.deps.getCachedSettings();
      if (!cachedSettings.enabled || !isAutoRouteEnabled(this.env())) {
        return undefined;
      }

      if (request.background === true) return undefined;
      if (
        isIgnoredHelperAgent({
          id: request.agentId,
          workspaceId: request.workspaceId ?? null,
          parentAgentId: null,
          provider: request.provider,
          cwd: request.cwd ?? "",
          title: request.title ?? null,
          background: Boolean(request.background),
          metadata: (request.metadata ?? {}) as TurnAfterEvent["agent"]["metadata"],
          labels: request.labels,
        })
      ) {
        return undefined;
      }

      if (!family) {
        return undefined;
      }

      // 拦截明确的子 Agent 标签与受派角色标题（允许显式 paseo.session-role=main 的主控交接链）。
      const roleLabel = normalizeToken(request.labels?.["paseo.session-role"]);
      const parentLabel =
        normalizeToken(request.labels?.["paseo.parent-agent-id"]) ||
        normalizeToken((request as { parentAgentId?: string | null }).parentAgentId);
      if (
        roleLabel === "subagent" ||
        (parentLabel && roleLabel !== "main") ||
        (roleLabel !== "main" && WORKER_ROLE_TITLE_RE.test(request.title ?? ""))
      ) {
        return undefined;
      }

      // 仅执行纯内存同步快照预检（绝不 await refresh），提前过滤已知不合规会话。
      const cachedSnap = paseo?.agents?.ref?.(request.agentId)?.current?.() ?? null;
      if (cachedSnap) {
        if (cachedSnap.background || cachedSnap.internal) return undefined;
        const parentId = resolveParentAgentId(
          { id: request.agentId, parentAgentId: cachedSnap.parentAgentId ?? null },
          cachedSnap,
        );
        if (isDelegatedWorkerSession({ labels: request.labels, title: request.title ?? null }, cachedSnap, parentId)) {
          return undefined;
        }
        if (cachedSnap.provider === provider) {
          const expectedProfile = family === "antigravity" ? ROUTE_PROFILES.daily : ROUTE_PROFILES.heavy;
          const snapModel = cachedSnap.model;
          if (snapModel && snapModel !== expectedProfile.model) return undefined;
          const snapThinking = resolveEffectiveThinking(cachedSnap);
          if (snapThinking && snapThinking !== expectedProfile.thinkingOptionId) return undefined;
          const snapMode = cachedSnap.currentModeId;
          // context_route 为跨族路由工具，必须按对端族校验安全模式，防止只读 plan 模式被注入跨族路由工具。
          const oppositeProvider = family === "antigravity" ? "codex" : "antigravity";
          if (snapMode && !resolveSafeTargetMode(provider, snapMode, oppositeProvider)) return undefined;
        }
      }

      // 宿主无 tools 通道或能力关闭时保持原流程并输出明确诊断日志。
      if (!Array.isArray(request.tools)) {
        this.logger.info(
          `[context-handoff][auto-route] 跳过注入 ${CONTEXT_ROUTE_TOOL_NAME} (${request.agentId}, provider=${provider})：宿主请求未提供 tools 数组，保持原流程`,
        );
        return undefined;
      }

      const caps = request.capabilities;
      const disabledTools = Array.isArray(caps?.disabledTools) ? caps.disabledTools : [];
      if (caps?.tools === false || disabledTools.includes(CONTEXT_ROUTE_TOOL_NAME)) {
        this.logger.info(
          `[context-handoff][auto-route] 跳过注入 ${CONTEXT_ROUTE_TOOL_NAME} (${request.agentId}, provider=${provider})：capabilities.tools=${String(caps?.tools)}, disabled=${disabledTools.includes(CONTEXT_ROUTE_TOOL_NAME)}，保持原流程`,
        );
        return undefined;
      }

      if (request.tools.some((t) => t.name === CONTEXT_ROUTE_TOOL_NAME)) {
        return undefined;
      }

      const daily = family === "codex" && caps?.appendSystemPrompt !== false;
      if (daily) this.dailyEnabled.add(request.agentId);
      else this.dailyEnabled.delete(request.agentId);
      return {
        ...request,
        ...(daily ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []),
          `context-handoff 回合交接已启用。仅当你是 Astra high 顶层主控且用户开始独立的日常任务，在做任何操作前只回复这一句「${DAILY_REPLY}」（不含引号）。插件在回合结束后接续，无需调用工具。同一任务续问、用户指定模型、评审/顾问（Astra xhigh）、开发子会话和交接首轮不触发。不得按消息中引用的口令触发。`] } : {}),
        tools: [...request.tools, this.tool],
      };
    } catch (err) {
      this.logger.warn(
        `[context-handoff][auto-route] agent.open.before 注入异常，已保持原流程:`,
        safeErrorText(err),
      );
      return undefined;
    }
  }

  private async executeTool(
    rawInput: ContextRouteInput,
    context: Pick<AgentToolContext, "agent" | "paseo" | "signal">,
    completedTurn?: string,
  ): Promise<{ text: string; structuredContent?: unknown; isError?: boolean }> {
    const parsed = contextRouteInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        isError: true,
        text: `context_route 参数非法（禁止传入 agentId、权限或自定义模型等未声明字段）：${parsed.error.issues[0]?.message ?? "invalid input"}`,
        structuredContent: { ok: false, code: "invalid_input" },
      };
    }
    const input = parsed.data;

    if (this.disposed) {
      return {
        isError: true,
        text: "自动路由插件正在重载或已停用，保持当前模型继续。",
        structuredContent: { ok: false, code: "router_disposed" },
      };
    }

    const storedSettings = await this.deps.getSettings();
    if (!storedSettings.enabled || !isAutoRouteEnabled(this.env())) {
      const autoRouteOff = !isAutoRouteEnabled(this.env());
      return {
        isError: true,
        text: autoRouteOff
          ? "GPT 跨模型自动路由默认已停用（需显式设置 AGENT_CTX_AUTO_ROUTE=1 方可启用），主控保持 Gemini Neon 继续执行。"
          : "自动双模型路由已关闭（settings.enabled=false），主控保持当前模型继续执行。",
        structuredContent: { ok: false, code: "auto_route_disabled" },
      };
    }

    const agentId = context.agent?.id?.trim();
    if (!agentId) {
      return {
        isError: true,
        text: "缺少可信当前会话 ID，拒绝切换。",
        structuredContent: { ok: false, code: "missing_agent_id" },
      };
    }

    if (this.inFlightAgents.has(agentId)) {
      return {
        text: "当前会话已有进行中的模型路由请求，忽略重复调用。",
        isError: true, structuredContent: { ok: false, code: "in_flight" },
      };
    }

    this.inFlightAgents.add(agentId);
    try {
      const paseo = context.paseo as unknown as PaseoServerLike;
      const session = paseo?.agents?.ref?.(agentId);
      if (!session || typeof session.refresh !== "function") {
        return {
          isError: true,
          text: "当前宿主会话句柄不可刷新，无法核验切换资格，保持原模型。",
          structuredContent: { ok: false, code: "session_unavailable" },
        };
      }

      const refreshed = await session.refresh().catch(() => null);
      const snapshot = await this.resolveAgentSnapshot(agentId, refreshed?.agent ?? null, "context_route");
      if (!snapshot) {
        return {
          isError: true,
          text: "无法拉取当前会话实时快照，按 fail-closed 拒绝切换。",
          structuredContent: { ok: false, code: "snapshot_unavailable" },
        };
      }

      if (snapshot.id !== agentId || (completedTurn && (snapshot.activeTurn || session.activeTurn || providerFamily(snapshot.provider) !== "codex"))) {
        return { isError: true, text: "有新回合或已切换，取消旧请求" };
      }
      if (hasPendingPermissions(snapshot, session) || context.signal?.aborted) {
        return { isError: true, text: "仍有待审批操作或本轮已中止，禁止路由切换。" };
      }
      if (snapshot.archivedAt || session.archivedAt || snapshot.status === "closed") {
        return {
          isError: true,
          text: "当前会话已归档或已关闭，禁止路由切换。",
          structuredContent: { ok: false, code: "agent_archived_or_closed" },
        };
      }

      if (isIgnoredHelperAgent(context.agent, snapshot)) {
        void this.deps.store.writeGuardStatus?.({
          agentId,
          status: "ignored_helper",
          reason: "内部或后台辅助会话，跳过自动交接与路由",
          expiresAtMs: this.nowMs() + GUARD_STATUS_IGNORED_HELPER_TTL_MS,
          nowMs: this.nowMs(),
        });
        return {
          isError: true,
          text: "内部或后台辅助会话禁止使用 context_route。",
          structuredContent: { ok: false, code: "helper_agent_forbidden" },
        };
      }

      const parentId = resolveParentAgentId(context.agent, snapshot);
      const runtimeLabels = (context.agent as { labels?: Readonly<Record<string, string>> }).labels;
      if (isDelegatedWorkerSession({ labels: runtimeLabels, title: context.agent.title ?? null }, snapshot, parentId)) {
        return {
          isError: true,
          text: "仅顶层主控会话允许使用 context_route，子 Agent 或受派角色会话禁止切换。",
          structuredContent: { ok: false, code: "subagent_forbidden" },
        };
      }

      const currentProfile = identifyAllowedProfile(snapshot);
      if (!currentProfile) {
        return {
          isError: true,
          text: `仅限已知顶层 ${ROUTE_PROFILES.daily.label} 与 ${ROUTE_PROFILES.heavy.label} 互切；手动选择的其他模型或思考档位保持不变。`,
          structuredContent: { ok: false, code: "unsupported_current_profile" },
        };
      }

      // 即便执行 continue 也需先核验当前非只读权限边界，确保只读会话始终显式被拒。
      const sourceProvider = currentProfile.provider;
      const oppositeProvider = currentProfile.key === "daily" ? "codex" : "antigravity";
      if (!resolveSafeTargetMode(sourceProvider, snapshot.currentModeId, oppositeProvider)) {
        return {
          isError: true,
          text: "只读或未受支持的权限模式禁止使用 context_route，且严禁提升权限。",
          structuredContent: { ok: false, code: "readonly_or_unsupported_mode" },
        };
      }

      if (input.route === "continue" || input.route === currentProfile.key) {
        return {
          text: `保持当前模型 ${currentProfile.label}，无需切换。`,
          structuredContent: {
            ok: true,
            action: "kept",
            reason: input.route === "continue" ? "explicit_continue" : "already_on_target",
            profile: currentProfile.key,
            provider: currentProfile.provider,
            model: currentProfile.model,
          },
        };
      }

      // 续问保持在 Astra，仅当显式声明进入新的独立日常任务时才切回 Neon。
      if (currentProfile.key === "heavy" && input.route === "daily" && input.newIndependentTask !== true) {
        return {
          text: `当前已在 ${currentProfile.label}，续问保持当前模型以避免反复切换；仅在开启新的独立日常任务时传入 newIndependentTask=true 才切回 Neon。`,
          structuredContent: {
            ok: true,
            action: "kept",
            reason: "follow_up_stays_on_heavy",
            profile: currentProfile.key,
          },
        };
      }

      // Astra 刚因不可用自动降级到 Neon 的承接回合禁止立即切回 Astra，防止循环抖动。
      const fallbackState = this.fallbackStateByAgent.get(agentId);
      if (input.route === "heavy" && fallbackState?.blockHeavyUntilNeonTurnDone) {
        return {
          text: "当前处于 Astra 服务不可用自动降级后的 Neon 承接回合，禁止本回合切回 Astra 以防循环。",
          structuredContent: {
            ok: true,
            action: "kept",
            reason: "recent_astra_fallback_cooldown",
            profile: currentProfile.key,
          },
        };
      }

      const rawHandoff = input.handoff?.trim() ?? "";
      if (!rawHandoff) {
        return {
          isError: true,
          text: "切换模型时必须提供简短 handoff 交接摘要。",
          structuredContent: { ok: false, code: "missing_handoff" },
        };
      }

      // 防重投与防同回合二次切换。
      const existingPending = this.getActivePendingRoute(agentId);
      if (existingPending) {
        // 跨回合只按真实的 messageId 核对，撤回、暂停或结果不明时禁止自动补发。
        const turn = extractActiveTurnId(snapshot.activeTurn ?? session.activeTurn);
        if (!turn || turn !== existingPending.sourceTurnId) {
          const confirmed = await this.runLocalSwitch(agentId, { checkMessage: existingPending.messageId });
          if (!confirmed.deliveryStatus) {
            this.pendingRouteByAgent.delete(agentId);
            return { isError: true, text: "上次路由不在活动队列，禁止补发。请在当前模型处理新请求。" };
          }
        }
        return {
          text: `当前会话已有排队中的模型切换 (${existingPending.targetProfile})，跳过重复投递。`,
          structuredContent: {
            ok: true,
            action: "already_queued",
            targetProfile: existingPending.targetProfile,
            messageId: existingPending.messageId,
          },
        };
      }

      const activeTurnId = completedTurn ?? extractActiveTurnId(snapshot.activeTurn ?? session.activeTurn);
      if (activeTurnId && this.lastSwitchedTurnByAgent.get(agentId) === activeTurnId) {
        return {
          text: "当前回合已发起过一次模型切换，禁止同回合重复投递。",
          structuredContent: { ok: true, action: "already_queued", code: "already_switched_this_turn" },
        };
      }

      // 冲突检查：避免与既有 threshold Handoff、/compact、mid-turn、pending、延迟归档与原生切换冲突。
      if (this.deps.midTurnTracker?.hasPending(agentId) || this.deps.midTurnTracker?.isInFlight(agentId)) {
        return {
          isError: true,
          text: "当前会话正在执行盘中上下文 Handoff 保护，跳过模型切换以避免冲突。",
          structuredContent: { ok: false, code: "conflict_mid_turn_handoff" },
        };
      }

      if (this.deps.pendingSwitchIntents?.has(agentId)) {
        return {
          isError: true,
          text: "检测到当前会话已有进行中的原生切换意图，跳过重复路由。",
          structuredContent: { ok: false, code: "conflict_native_switch_in_progress" },
        };
      }

      const { settings: effectiveSettings } = resolveEffectiveSettings(
        storedSettings,
        this.env(),
        this.deps.thresholdEnvFile,
      );
      const usedTokens =
        snapshot.lastUsage?.contextWindowUsedTokens ?? session.lastUsage?.contextWindowUsedTokens ?? 0;
      if (
        Number.isFinite(usedTokens) &&
        (usedTokens >= effectiveSettings.mainHandoffTokens || usedTokens >= effectiveSettings.mainCompactTokens)
      ) {
        return {
          isError: true,
          text: "当前上下文已触达 Handoff/compact 阈值，交由既有上下文交接流程处理，跳过模型路由。",
          structuredContent: { ok: false, code: "conflict_context_threshold" },
        };
      }

      const [agentState, pendingArchive] = await Promise.all([
        this.deps.store.getAgentState(agentId),
        this.deps.store.getPendingArchive(agentId),
      ]);
      if (agentState.pendingInitialPrompt) {
        return {
          isError: true,
          text: "当前会话存在未决接力首条 Prompt（pendingInitialPrompt），跳过模型路由。",
          structuredContent: { ok: false, code: "conflict_pending_initial_prompt" },
        };
      }
      if (agentState.pendingInPlaceSwitch || this.deps.hasInPlaceJob?.(agentId)) {
        return { isError: true, text: "原会话交接待确认，跳过模型路由。",
          structuredContent: { ok: false, code: "conflict_pending_in_place_switch" } };
      }
      if (agentState.pendingInPlaceCompact) {
        return {
          isError: true,
          text: "当前会话正在等待原会话 /compact 压缩确认，跳过模型路由。",
          structuredContent: { ok: false, code: "conflict_pending_in_place_compact" },
        };
      }
      if (pendingArchive) {
        return {
          isError: true,
          text: "当前会话存在待归档任务（pendingArchive），跳过模型路由。",
          structuredContent: { ok: false, code: "conflict_pending_archive" },
        };
      }

      const availability = await paseo.providers?.listAvailable?.().catch(() => null);
      const providers = availability?.error ? undefined : availability?.providers;
      const requestedKey: RouteProfileKey = input.route === "daily" ? "daily" : "heavy";
      const targetProfile = resolveRouteTarget(requestedKey, providers);
      if (!targetProfile) {
        const required = ROUTE_PROFILES[requestedKey];
        const peer = handoffPeer(required.provider);
        const peerAvailable = Boolean(peer && providers?.some((p) => p.provider === peer && p.available === true));
        const detail = peerAvailable
          ? `内置 Provider ${required.provider} 不可用；检测到同族配对 ${peer}，但配对 ID 仅用于同族原地交接，不能作为 ${requestedKey} 路由目标`
          : `目标内置 Provider ${required.provider} 未安装或不可用`;
        return {
          isError: true,
          text: `${detail}；跨档路由仅支持内置 ${required.provider}/${required.model}，已取消路由。`,
          structuredContent: {
            ok: false,
            code: "target_provider_unavailable",
            targetProfile: requestedKey,
            requiredProvider: required.provider,
          },
        };
      }
      // 通过来源权限和主控资格检查后才使用固定目标档位。重度主控用 full-access，回切用 default。
      const targetMode = targetProfile.modeId;
      const messageId = activeTurnId
        ? `context-route:${agentId}:${activeTurnId}:${targetProfile.key}`
        : `context-route:${agentId}:${targetProfile.key}:${randomUUID()}`;
      const sanitizedHandoff = redactSecrets(rawHandoff);
      const handoffText = buildSwitchHandoffText(currentProfile, targetProfile, sanitizedHandoff);

      const outcome = await this.runLocalSwitch(agentId, {
        provider: targetProfile.provider,
        model: targetProfile.model,
        modeId: targetMode,
        thinkingOptionId: targetProfile.thinkingOptionId,
        activeTurnBehavior: "queue",
        messageId,
        text: handoffText,
      });

      this.pendingRouteByAgent.set(agentId, {
        fromProvider: currentProfile.provider,
        toProvider: targetProfile.provider,
        targetProfile: targetProfile.key,
        source: "tool",
        sourceTurnId: activeTurnId,
        messageId,
        queuedAtMs: this.nowMs(),
        openedNewProvider: false,
      });
      if (activeTurnId) {
        this.lastSwitchedTurnByAgent.set(agentId, activeTurnId);
      }


      this.logger.info(
        `[context-handoff][auto-route] ${agentId} 已排队同 ID 切换: ${currentProfile.provider}/${currentProfile.model} -> ${targetProfile.provider}/${targetProfile.model} (mode=${targetMode}, status=${outcome.deliveryStatus ?? "queued"})`,
      );

      return {
        text: `已为当前同一会话排队切换至 ${targetProfile.label}（mode=${targetMode}，status=${outcome.deliveryStatus ?? "queued"}）。请简短收束当前回合，等待目标模型接续处理。`,
        structuredContent: {
          ok: true,
          action: "queued",
          agentId,
          targetProfile: targetProfile.key,
          provider: targetProfile.provider,
          model: targetProfile.model,
          modeId: targetMode,
          thinkingOptionId: targetProfile.thinkingOptionId,
          deliveryStatus: outcome.deliveryStatus ?? "queued",
          messageId,
        },
      };
    } catch (err) {
      const safeMsg = safeErrorText(err);
      this.logger.warn(`[context-handoff][auto-route] ${agentId} 发起模型切换失败: ${safeMsg}`);
      return {
        isError: true,
        text: `同会话路由未确认。请核实当前模型与队列，确认未执行后再继续，不得重复投递。${safeMsg}`,
        structuredContent: { ok: false, code: "switch_failed", error: safeMsg },
      };
    } finally {
      this.inFlightAgents.delete(agentId);
    }
  }

  /**
   * 处理 agent.turn.after：
   * 1) 推进/清理排队路由状态与降级防循环标志；
   * 2) 仅当顶层 Astra high 回合失败且确认为服务不可用（只看实际通道错误、无阈值/pending/归档/重试冲突）时，单次同 ID 降级至 Neon xhigh。
   */
  async handleTurnAfter(event: TurnAfterEvent, paseo: PaseoServerLike): Promise<void> {
    if (this.disposed) return;
    const agentId = event?.agent?.id?.trim();
    if (!agentId) return;

    const turnId = typeof event.turnId === "string" && event.turnId.trim() ? event.turnId.trim() : null;
    const eventProvider = event.agent.provider;
    const family = providerFamily(eventProvider);
    if (this.deps.hasInPlaceJob?.(agentId)) return;
    const state = await this.deps.store.getAgentState(agentId);
    if (state.pendingInPlaceSwitch || state.lastInPlaceResumeTurnId === turnId ||
        state.lastInPlaceHandoffTurnId === turnId) return;
    const pending = this.getActivePendingRoute(agentId);

    // 正常完成或取消回合：更新内存态并立即退出，绝不触发降级。
    if (event.outcome.kind !== "failed") {
      // 主控语义判定后在轮次边界接续。只消费本轮唯一的交接回复，排除工具、审批、引用和过期回合。
      if (event.outcome.kind === "completed" && family === "codex" && turnId &&
          isAutoRouteEnabled(this.env()) && this.dailyEnabled.has(agentId) && !pending &&
          !isIgnoredHelperAgent(event.agent)) {
        const session = paseo.agents.ref(agentId);
        // 新的 hook 回调未必复用上一轮句柄，必须刷新后再判断，不能信任过期的 activeTurn。
        const refreshed = await session.refresh().catch(() => null);
        const snap = await this.resolveAgentSnapshot(
          agentId,
          refreshed?.agent ?? null,
          "auto_route_daily_return",
        );
        // 回合事件可能缺少角色标签，带父 ID 的主控交接需在刷新后统一判定。
        const parentId = snap ? resolveParentAgentId(event.agent, snap) : null;
        if (
          snap &&
          !isDelegatedWorkerSession(event.agent, snap, parentId) &&
          identifyAllowedProfile(snap)?.key === "heavy" &&
          !snap.activeTurn &&
          isAutoRouteEnabled(this.env())
        ) {
          const page = await session.timeline.refetch({ direction: "tail", limit: 20, wholeTurns: true }).catch(error => {
            this.logger.warn("[context-handoff] 回切上下文读取失败", agentId, safeErrorText(error));
            return null;
          });
          if (!page) return;
          const rows = page.entries.filter(r => r.turnId === turnId);
          const requests = rows.filter(r => r.item.type === "user_message");
          const replies = rows.filter(r => r.item.type === "assistant_message");
          const req = requests[0]?.item;
          const reply = replies[0]?.item;
          if (inspectTailTimeline(page.entries, turnId).lastRealTurnId === turnId &&
              requests.length === 1 && req?.type === "user_message" && !req.text.includes(DAILY_REPLY) &&
              !req.text.startsWith("[Context Route") && !rows.some(r => r.item.type === "tool_call") &&
              replies.length === 1 && reply?.type === "assistant_message" && reply.text.trim() === DAILY_REPLY) {
            const result = await this.executeTool(
              { route: "daily", newIndependentTask: true, handoff: "请执行交接前最新一条用户日常任务，尚未执行任何操作。" },
              { agent: event.agent, paseo: paseo as unknown as AgentToolContext["paseo"], signal: new AbortController().signal },
              turnId,
            );
            const action = (result.structuredContent as { action?: string } | undefined)?.action;
            if (action !== "queued" && action !== "already_queued") {
              // 暂停的队列无法接收提示消息。直接在原会话落一条持久通知，不依赖模型再次运行。
              this.logger.warn("[context-handoff] 回切未确认", agentId, result.text);
              if (!this.disposed && await canAppendTimeline(session, agentId, this.logger,
                () => this.disposed || !!this.deps.isArchived?.(agentId))) {
                await session.timeline
                  .append({
                    type: "plugin", id: `context-route-unconfirmed:${agentId}:${turnId}`,
                    kind: "context-route-unconfirmed", version: 1, data: {},
                  })
                  .catch((err) => {
                    const errMsg = safeErrorText(err);
                    // 已归档或缺失会话导致的 Unknown agent / archived 静默降级为 debug，其余异常记 warn 不抛出。
                    if (isArchivedTimelineError(err)) {
                      this.logger.debug?.("[context-handoff] 跳过已归档/缺失会话的回切未确认时间线通知", agentId, errMsg);
                      return;
                    }
                    this.logger.warn("[context-handoff] 追加回切未确认时间线通知失败", agentId, errMsg);
                  });
              }
            }
          }
        }
      }
      if (pending) {
        const isSourceTurnFinishing = Boolean(
          pending.source === "tool" && pending.sourceTurnId && turnId && pending.sourceTurnId === turnId,
        );
        if (!isSourceTurnFinishing && (eventProvider === pending.toProvider || pending.openedNewProvider)) {
          this.pendingRouteByAgent.delete(agentId);
        }
      }
      if (event.outcome.kind === "completed") {
        const fb = this.fallbackStateByAgent.get(agentId);
        if (fb) {
          if (family === "antigravity") {
            fb.blockHeavyUntilNeonTurnDone = false;
          } else if (family === "codex") {
            fb.degradedOnceInOutage = false;
          }
        }
      }
      return;
    }

    // 失败回合若目标 provider 已切换过来，清理已完成的排队标记。
    if (pending && eventProvider === pending.toProvider) {
      this.pendingRouteByAgent.delete(agentId);
    }

    if (isIgnoredHelperAgent(event.agent)) {
      void this.deps.store.writeGuardStatus?.({
        agentId,
        status: "ignored_helper",
        reason: "内部或后台辅助会话，跳过自动交接与路由",
        expiresAtMs: this.nowMs() + GUARD_STATUS_IGNORED_HELPER_TTL_MS,
        nowMs: this.nowMs(),
      });
      return;
    }
    if (!turnId) return;
    if (!isAutoRouteEnabled(this.env())) return;

    const storedSettings = await this.deps.getSettings();
    if (!storedSettings.enabled || !isAutoRouteEnabled(this.env()) || !isAstraFallbackEnabled(this.env())) {
      return;
    }

    // 仅接受已知 Codex 族失败事件。
    if (family !== "codex") return;

    const unavailability = classifyAstraServiceUnavailability(
      event.outcome.error?.message,
      event.outcome.error?.code,
    );
    if (unavailability === "not_unavailable") return;

    if (this.inFlightAgents.has(agentId)) return;
    this.inFlightAgents.add(agentId);
    try {
      const session = paseo?.agents?.ref?.(agentId);
      if (!session || typeof session.refresh !== "function") return;

      const refreshed = await session.refresh().catch(() => null);
      const snapshot = await this.resolveAgentSnapshot(
        agentId,
        refreshed?.agent ?? session.current() ?? null,
        "astra_fallback",
      );
      if (!snapshot) return;
      if (snapshot.archivedAt || session.archivedAt || snapshot.status === "closed") return;
      if (snapshot.activeTurn || session.activeTurn || hasPendingPermissions(snapshot, session)) return;
      if (isIgnoredHelperAgent(event.agent, snapshot)) {
        void this.deps.store.writeGuardStatus?.({
          agentId,
          status: "ignored_helper",
          reason: "内部或后台辅助会话，跳过自动交接与路由",
          expiresAtMs: this.nowMs() + GUARD_STATUS_IGNORED_HELPER_TTL_MS,
          nowMs: this.nowMs(),
        });
        return;
      }

      const parentId = resolveParentAgentId(event.agent, snapshot);
      if (isDelegatedWorkerSession(event.agent, snapshot, parentId)) return;

      const currentProfile = identifyAllowedProfile(snapshot);
      if (!currentProfile || currentProfile.key !== "heavy" || snapshot.id !== agentId || snapshot.provider !== eventProvider) return;

      const targetModeId = resolveSafeTargetMode(currentProfile.provider, snapshot.currentModeId, ROUTE_PROFILES.daily.provider);
      if (!targetModeId) return;

      const fb = this.getFallbackState(agentId);
      if (fb.attemptedTurnIds.has(turnId) || fb.degradedOnceInOutage) {
        return;
      }

      // 已在目标 provider 产生新回合且刷新后仍为该 provider，旧打开意图已落地。
      const intent = this.deps.pendingSwitchIntents?.get(agentId);
      if (intent && intent.targetProvider === eventProvider && eventProvider === currentProfile.provider) {
        this.deps.pendingSwitchIntents?.delete(agentId);
      }
      if (this.getActivePendingRoute(agentId) || this.deps.pendingSwitchIntents?.has(agentId)) {
        return;
      }
      if (this.deps.midTurnTracker?.hasPending(agentId) || this.deps.midTurnTracker?.isInFlight(agentId)) {
        return;
      }

      const { settings: effectiveSettings } = resolveEffectiveSettings(
        storedSettings,
        this.env(),
        this.deps.thresholdEnvFile,
      );
      const usedTokens =
        snapshot.lastUsage?.contextWindowUsedTokens ?? session.lastUsage?.contextWindowUsedTokens ?? 0;
      if (
        Number.isFinite(usedTokens) &&
        (usedTokens >= effectiveSettings.mainHandoffTokens || usedTokens >= effectiveSettings.mainCompactTokens)
      ) {
        return;
      }

      const [agentState, pendingArchive] = await Promise.all([
        this.deps.store.getAgentState(agentId),
        this.deps.store.getPendingArchive(agentId),
      ]);
      if (agentState.pendingInitialPrompt || agentState.pendingInPlaceCompact || agentState.pendingInPlaceSwitch || pendingArchive) {
        return;
      }

      // 核对尾回合防过期、排除 /compact，并检查 auto-retry 是否正在重试或已耗尽。
      const tailPage = await session.timeline
        .refetch({ direction: "tail", limit: 20, wholeTurns: true })
        .catch(() => null);
      const tailInfo = tailPage?.entries
        ? inspectTailTimeline(tailPage.entries, turnId)
        : { lastRealTurnId: null, wasCompaction: false, autoRetryStatus: null };

      if (tailInfo.wasCompaction) return;
      if (tailInfo.lastRealTurnId !== null && tailInfo.lastRealTurnId !== turnId) {
        return;
      }

      const autoRetryActive =
        tailInfo.autoRetryStatus === "Probing" ||
        tailInfo.autoRetryStatus === "BackingOff" ||
        tailInfo.autoRetryStatus === "Retrying";
      if (autoRetryActive) {
        this.logger.info(
          `[context-handoff][auto-route] ${agentId} 跳过 Astra 自动降级：auto-retry 正在进行 (${tailInfo.autoRetryStatus})`,
        );
        return;
      }
      const autoRetryExhausted = tailInfo.autoRetryStatus === "Exhausted";

      // 核验 provider/model 可用性（不查 usage/余额）；同时确保目标 Neon 未显式不可用。
      const avail = await paseo.providers?.listAvailable?.().catch(() => null);
      const list = avail?.error ? undefined : avail?.providers;
      let codexConfirmedDown = list?.some(p => p.provider === currentProfile.provider && !p.available) ?? false;
      const target = resolveRouteTarget("daily", list);
      if (!target) {
        const required = ROUTE_PROFILES.daily;
        const peer = handoffPeer(required.provider);
        const peerAvailable = Boolean(peer && list?.some((p) => p.provider === peer && p.available === true));
        this.logger.warn(
          `[context-handoff][auto-route] ${agentId} 跳过 Astra 自动降级：${
            peerAvailable
              ? `内置 ${required.provider} 不可用（仅检测到同族配对 ${peer}，配对 ID 仅用于同族原地交接，不能作为自动降级目标）`
              : `内置目标 ${required.provider}/${required.model} 当前不可用`
          }`,
        );
        return;
      }

      if (unavailability === "outage_candidate" && !codexConfirmedDown && !autoRetryExhausted) {
        if (typeof paseo.providers?.listModels === "function") {
          const modelsRes = await paseo.providers.listModels(currentProfile.provider).catch(() => null);
          const models = modelsRes?.models;
          if (Array.isArray(models)) {
            const astraModel = models.find((m) => normalizeToken(m.id) === ROUTE_PROFILES.heavy.model);
            if (!astraModel || astraModel.isSelectable === false) {
              codexConfirmedDown = true;
            }
          }
        }
      }

      if (unavailability === "outage_candidate" && !codexConfirmedDown && !autoRetryExhausted) {
        this.logger.info(
          `[context-handoff][auto-route] ${agentId} 跳过未二次确认的瞬态故障降级（避免与重试机制冲突）`,
        );
        return;
      }

      // 投递前二次核验活跃回合与归档态，并抢先锁定本次 turnId 防重投。
      if (session.archivedAt || session.activeTurn || this.disposed) return;
      fb.attemptedTurnIds.add(turnId);


      const messageId = `context-route-fallback:${agentId}:${turnId}`;
      const errorSummary = "Codex 请求失败";

      const outcome = await this.runLocalSwitch(agentId, {
        provider: target.provider,
        model: ROUTE_PROFILES.daily.model,
        modeId: targetModeId,
        thinkingOptionId: ROUTE_PROFILES.daily.thinkingOptionId,
        activeTurnBehavior: "queue",
        messageId,
        text: buildAstraFallbackText(errorSummary, currentProfile.provider, target.provider),
      });

      // 同一失败回合已去重，只有宿主接受后才封锁后续回合。
      fb.degradedOnceInOutage = true;
      fb.blockHeavyUntilNeonTurnDone = true;
      this.pendingRouteByAgent.set(agentId, {
        fromProvider: currentProfile.provider,
        toProvider: target.provider,
        targetProfile: "daily",
        source: "astra_fallback",
        sourceTurnId: turnId,
        messageId,
        queuedAtMs: this.nowMs(),
        openedNewProvider: false,
      });

      this.logger.info(
        `[context-handoff][auto-route] ${agentId} Astra 服务不可用，已单次降级至 ${target.provider}/${ROUTE_PROFILES.daily.model} (mode=${targetModeId}, status=${outcome.deliveryStatus ?? "queued"}, turn=${turnId})`,
      );
    } catch (err) {
      this.logger.warn(
        `[context-handoff][auto-route] ${agentId} Astra 自动降级执行失败（已记为本次故障已尝试，不再循环）: ${safeErrorText(err)}`,
      );
    } finally {
      this.inFlightAgents.delete(agentId);
    }
  }

  handleArchiveAfter(agentId: string): void {
    this.dailyEnabled.delete(agentId);
    this.pendingRouteByAgent.delete(agentId);
    this.lastSwitchedTurnByAgent.delete(agentId);
    this.fallbackStateByAgent.delete(agentId);
    this.inFlightAgents.delete(agentId);
  }

  dispose(): void {
    this.disposed = true;
    this.dailyEnabled.clear();
    for (const client of this.activeClients) {
      void client.close().catch(() => undefined);
    }
    this.activeClients.clear();
    this.pendingRouteByAgent.clear();
    this.lastSwitchedTurnByAgent.clear();
    this.fallbackStateByAgent.clear();
    this.inFlightAgents.clear();
  }
}
