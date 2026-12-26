import crypto from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { redactSecrets } from "./redact";

/**
 * Contract-3：`attention-bridge` 跨插件原子文件信箱生产端与宿主桌面通知运行时窄化兼容层。
 * 遵循与 `claim-bridge` / 通用 kickoff 信箱一致的安全护栏：
 * - 环境变量 `PASEO_ATTENTION_BRIDGE_DIR` 覆盖根目录（默认 `~/.paseo/plugin-data/attention-bridge`），
 *   事件写入 `<rootDir>/events/evt-<eventId>.json`；
 * - 目录校验 `lstat` 拒符号链接并收口 `0o700`；
 * - 文件原子写入 `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` `0o600` tmp -> `rename`，上限 32KB；
 * - 写前统一脱敏私钥 / Bearer / `awt_*` / 家目录路径；
 * - 全链路 fail-open，绝不抛错打断 15s 监工轮询与 Auto-Steer。
 */
export const ATTENTION_BRIDGE_ENV_VAR = "PASEO_ATTENTION_BRIDGE_DIR" as const;
export const ATTENTION_BRIDGE_PROTOCOL_VERSION = 1 as const;
export const ATTENTION_BRIDGE_CALLER_PLUGIN = "session-dock" as const;
export const ATTENTION_CALLER_PLUGIN_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const ATTENTION_EVENT_ID_REGEX = /^[A-Za-z0-9_-]{8,64}$/;
export const ATTENTION_MAX_EVENT_BYTES = 32_768;

// 原因：同一告警键默认冷却 10 分钟并限制进程内冷却表上限为 512 条；业务背景：防 15s 轮询反复轰炸与内存无界增长；影响范围：SessionDockAlertDispatcher。
export const DEFAULT_ALERT_COOLDOWN_MS = 10 * 60_000;
export const MAX_ALERT_COOLDOWN_ENTRIES = 512;

const MAILBOX_DIR_MODE = 0o700;
const MAILBOX_FILE_MODE = 0o600;
const O_NOFOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;
const WARN_THROTTLE_MS = 60_000;
const MAX_NOTIFICATION_DATA_BYTES = 1024;
const VALID_PRIORITIES = new Set<string>(["P0", "P1", "P2"]);

export type AttentionPriority = "P0" | "P1" | "P2";

export type AttentionBridgeCallerPlugin = string;

/** 校验 `callerPlugin` 是否为合法公开插件标识（匹配 `contracts/attention-event-v1.ts` 契约）。 */
export function isValidAttentionBridgeCallerPlugin(raw: string): boolean {
  return typeof raw === "string" && ATTENTION_CALLER_PLUGIN_REGEX.test(raw);
}

export type DesktopNotifyStatus =
  | "sent"
  | "suppressed"
  | "deduplicated"
  | "rate_limited"
  | "unsupported";

export interface AttentionActionButton {
  id: string;
  label: string;
  style?: "primary" | "default" | "danger";
  actionType: "send_agent_prompt" | "approve_kickoff" | "open_paseo" | "dismiss";
  payload: Record<string, string | number | boolean>;
}

export interface AttentionBridgeEvent {
  version: 1;
  eventId: string;
  createdAt: string;
  callerPlugin: AttentionBridgeCallerPlugin;
  priority: AttentionPriority;
  kind: string;
  title: string;
  summary: string;
  agentId?: string;
  workspaceId?: string;
  issueId?: string;
  issueIdentifier?: string;
  desktopStatus?: DesktopNotifyStatus;
  escalateAfterSeconds?: number;
  dedupKey: string;
  resolveDedupKey?: string;
  actions?: AttentionActionButton[];
}

export type DesktopNotificationOpenTarget =
  | { type: "agent"; agentId: string }
  | { type: "workspace"; workspaceId: string }
  | { type: "screen"; screenId: string; params?: Record<string, string> };

export interface DesktopNotificationInput {
  title: string;
  body: string;
  key?: string;
  open?: DesktopNotificationOpenTarget;
  data?: Record<string, JsonValue>;
}

export type EmitAttentionEventInput = Omit<
  AttentionBridgeEvent,
  "version" | "callerPlugin" | "createdAt" | "eventId"
> & {
  eventId?: string;
  createdAt?: string;
};

export type EmitAttentionEventResult =
  | { ok: true; eventId: string; filePath: string }
  | { ok: false; reason: string };

export interface AttentionClientOptions {
  bridgeDir?: string;
  callerPlugin?: string;
  now?: () => number;
  logger?: Pick<Console, "warn">;
  maxEventBytes?: number;
}

export interface SessionDockAlertDispatcherOptions extends AttentionClientOptions {
  server: unknown;
  cooldownMs?: number;
  maxEntries?: number;
}

export interface NotifyP0AlertInput {
  kind: "session_dock_alert" | "auto_steer_exhausted";
  agentId: string;
  alertKind: string;
  turnAnchor: string;
  title: string;
  summary: string;
  workspaceId?: string | null;
  metadata?: Readonly<Record<string, unknown>> | null;
}

export interface NotifyP0AlertResult {
  dispatched: boolean;
  dedupKey: string;
  desktopStatus?: DesktopNotifyStatus;
  eventResult?: EmitAttentionEventResult;
}

interface RuntimeNotificationsLike {
  send?: (input: DesktopNotificationInput) => Promise<{ status?: string } | null | undefined>;
}

const lastWarnAt = new Map<string, number>();

function warnThrottled(
  logger: Pick<Console, "warn"> | undefined,
  key: string,
  message: string,
  nowMs: number,
): void {
  const prev = lastWarnAt.get(key);
  if (prev !== undefined && nowMs - prev < WARN_THROTTLE_MS) {
    return;
  }
  lastWarnAt.set(key, nowMs);
  if (lastWarnAt.size > 128) {
    const oldestKey = lastWarnAt.keys().next().value;
    if (oldestKey !== undefined) {
      lastWarnAt.delete(oldestKey);
    }
  }
  (logger ?? console).warn(message);
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === code;
}

function expandHomeDir(raw: string): string {
  if (raw === "~") {
    return os.homedir();
  }
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
}

function truncateUtf8(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;
  let result = "";
  let used = 0;
  for (const ch of input) {
    const len = Buffer.byteLength(ch, "utf8");
    if (used + len > maxBytes) break;
    result += ch;
    used += len;
  }
  return result;
}

/**
 * 解析 `attention-bridge` 信箱根目录：优先取显式参数或环境变量 `PASEO_ATTENTION_BRIDGE_DIR`，
 * 缺省跟随当前宿主的 PASEO_HOME，未配置时使用 ~/.paseo。
 */
export function resolveAttentionBridgeDir(explicitDir?: string): string {
  const raw = explicitDir ?? process.env[ATTENTION_BRIDGE_ENV_VAR];
  const trimmed = raw?.trim();
  const home = process.env.PASEO_HOME?.trim() || "~/.paseo";
  const resolved = trimmed
    ? path.resolve(expandHomeDir(trimmed))
    : path.resolve(expandHomeDir(home), "plugin-data", "attention-bridge");
  if (resolved.includes("\0")) {
    throw new Error("attention-bridge 目录包含非法空字节");
  }
  return resolved;
}

/**
 * 解析 `attention-bridge` 事件写入子目录（`<rootDir>/events`）。
 */
export function resolveAttentionEventsDir(explicitDir?: string): string {
  return path.join(resolveAttentionBridgeDir(explicitDir), "events");
}

/**
 * 统一脱敏待推送或落盘的通知文本：私钥、Bearer/API Key、`awt_*` 令牌及本机家目录路径，并归一化为单行有界文本。
 */
export function sanitizeAttentionText(raw: string, maxChars = 1000): string {
  if (!raw) return "";
  const cleaned = redactSecrets(raw)
    .replace(/\bawt_[A-Za-z0-9._~+/=-]{4,}/g, "[REDACTED]")
    // 原因：跳过已脱敏的 [REDACTED] 占位符避免二次处理时产生 /Users/[REDACTED]]] 残片；业务背景：对齐 Wave 1 桥接脱敏规范；影响范围：attention-client.ts。
    .replace(
      /(^|[^A-Za-z0-9_])(\/(?:Users|home)\/)(?!\[REDACTED\](?:[/\\:\s"'`,;)\]]|$))(?:\[REDACTED\][^/\\:\s"'`,;)\]]+|[^/\\:\s"'`,;)\]]+)/g,
      "$1$2[REDACTED]",
    )
    .replace(
      /(\b[A-Za-z]:(?:\\+|\/)Users(?:\\+|\/))(?!\[REDACTED\])[^/\\:\s"'`,;)\]]+/gi,
      "$1[REDACTED]",
    )
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars <= 1) return cleaned.slice(0, Math.max(0, maxChars));
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

/**
 * 确保目标叶子目录存在、非符号链接且权限为 `0o700`（不触碰父级系统目录，避免误拒 macOS `/var -> /private/var`）。
 */
async function ensureSafeDirectory(dirPath: string): Promise<boolean> {
  let st: Stats | null = null;
  try {
    st = await fs.lstat(dirPath);
  } catch (err) {
    if (!isErrnoCode(err, "ENOENT")) {
      throw err;
    }
  }

  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return false;
    }
  } else {
    await fs.mkdir(dirPath, { recursive: true, mode: MAILBOX_DIR_MODE });
    const createdStat = await fs.lstat(dirPath);
    if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
      return false;
    }
  }

  await fs.chmod(dirPath, MAILBOX_DIR_MODE);
  return true;
}

function generateEventId(): string {
  return crypto.randomBytes(12).toString("base64url");
}

function sanitizeOptionalId(value: string | undefined | null, maxChars = 128): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = sanitizeAttentionText(value, maxChars);
  return cleaned || undefined;
}

function sanitizeActions(actions: readonly AttentionActionButton[] | undefined): AttentionActionButton[] | undefined {
  if (!actions || actions.length === 0) return undefined;
  return actions.map((action) => {
    const safePayload: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(action.payload)) {
      if (typeof v === "string") {
        safePayload[k] = sanitizeAttentionText(v, 256);
      } else if ((typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean") {
        safePayload[k] = v;
      }
    }
    return {
      id: action.id.trim(),
      label: sanitizeAttentionText(action.label, 48),
      ...(action.style ? { style: action.style } : {}),
      actionType: action.actionType,
      payload: safePayload,
    };
  });
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractIssueFieldFromMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  field: "issueIdentifier" | "issueId",
  maxChars: number,
): string | undefined {
  if (!metadata) return undefined;
  const suffixCap = field === "issueIdentifier" ? "IssueIdentifier" : "IssueId";
  const multiRepo = asPlainRecord(metadata.multiRepo);
  const dotSuffixRe = new RegExp(`^[a-zA-Z0-9_-]+\\.${field}$`);
  const camelSuffixRe = new RegExp(`^[a-zA-Z0-9_-]+${suffixCap}$`);

  const readFirstNonEmpty = (values: readonly unknown[]): string | undefined => {
    for (const candidate of values) {
      if (typeof candidate === "string") {
        const cleaned = sanitizeAttentionText(candidate, maxChars);
        if (cleaned) return cleaned;
      }
    }
    return undefined;
  };

  // 优先读取通用标准键（含 contracts/labels.ts 中的 paseo.external* 键位）
  const explicitTop = readFirstNonEmpty([
    metadata[`external.${field}`],
    metadata[`paseo.external${suffixCap}`],
    metadata[`external${suffixCap}`],
    metadata[field],
  ]);
  if (explicitTop) return explicitTop;

  if (multiRepo) {
    const explicitNested = readFirstNonEmpty([
      multiRepo[`external.${field}`],
      multiRepo[`paseo.external${suffixCap}`],
      multiRepo[`external${suffixCap}`],
      multiRepo[field],
    ]);
    if (explicitNested) return explicitNested;
  }

  // 回退动态扫描任意 `<prefix>.issueIdentifier` / `<prefix>IssueIdentifier`（及 `issueId`）以兼容外部任务源元数据
  const scanDynamic = (record: Record<string, unknown>): string | undefined => {
    const keys = Object.keys(record)
      .filter((key) => dotSuffixRe.test(key) || camelSuffixRe.test(key))
      .sort();
    return readFirstNonEmpty(keys.map((key) => record[key]));
  };

  const dynamicTop = scanDynamic(metadata);
  if (dynamicTop) return dynamicTop;
  return multiRepo ? scanDynamic(multiRepo) : undefined;
}

/**
 * 从会话 `metadata` 安全提取可选 `issueIdentifier`（优先通用 `external.issueIdentifier` / `externalIssueIdentifier` / `issueIdentifier`，并动态兼容 `<prefix>.issueIdentifier` 与嵌套 `multiRepo`）。
 */
export function extractIssueIdentifierFromMetadata(
  metadata?: Readonly<Record<string, unknown>> | null,
): string | undefined {
  return extractIssueFieldFromMetadata(metadata, "issueIdentifier", 64);
}

/**
 * 从会话 `metadata` 安全提取可选 `issueId`（优先通用 `external.issueId` / `externalIssueId` / `issueId`，并动态兼容 `<prefix>.issueId` 与嵌套 `multiRepo`）。
 */
export function extractIssueIdFromMetadata(
  metadata?: Readonly<Record<string, unknown>> | null,
): string | undefined {
  return extractIssueFieldFromMetadata(metadata, "issueId", 128);
}

/**
 * 构造 Session Dock P0 阻断告警统一快捷操作按钮。
 */
export function buildSessionDockAlertActions(agentId: string): AttentionActionButton[] {
  return [
    {
      id: "retry_steer",
      label: "继续尝试纠偏",
      style: "primary",
      actionType: "send_agent_prompt",
      payload: {
        agentId,
        prompt: "请暂停重复失败路径，先输出当前报错根因与 2 个备选方案等待确认。",
      },
    },
    {
      id: "open_paseo",
      label: "回 Paseo 查看",
      style: "default",
      actionType: "open_paseo",
      payload: { agentId },
    },
    {
      id: "pause_wait",
      label: "暂停等我回电脑处理",
      style: "default",
      actionType: "dismiss",
      payload: { agentId },
    },
  ];
}

/**
 * 运行时安全调用宿主桌面通知：
 * 本插件锁定 `@getpaseo/plugin@0.17.5`（`.d.ts` 无 `server.notifications`），
 * 通过运行时可选窄化探测 `notifications.send`，不可用、返回未知状态或抛错时统一降级返回 `"unsupported"`。
 */
export async function sendDesktopNotificationSafe(
  server: unknown,
  input: DesktopNotificationInput,
  logger?: Pick<Console, "warn">,
  nowMs: number = Date.now(),
): Promise<DesktopNotifyStatus> {
  if (!server || typeof server !== "object") {
    return "unsupported";
  }
  const notifications = (server as { notifications?: RuntimeNotificationsLike }).notifications;
  const sendFn = notifications?.send;
  if (typeof sendFn !== "function") {
    return "unsupported";
  }

  let safeData: Record<string, JsonValue> | undefined;
  if (input.data) {
    try {
      if (Buffer.byteLength(JSON.stringify(input.data), "utf8") <= MAX_NOTIFICATION_DATA_BYTES) {
        safeData = input.data;
      }
    } catch {
      safeData = undefined;
    }
  }

  const sanitizedInput: DesktopNotificationInput = {
    title: sanitizeAttentionText(input.title, 120),
    body: sanitizeAttentionText(input.body, 500),
    ...(input.key ? { key: sanitizeAttentionText(input.key, 200) } : {}),
    ...(input.open ? { open: input.open } : {}),
    ...(safeData ? { data: safeData } : {}),
  };

  try {
    const result = await sendFn.call(notifications, sanitizedInput);
    const status = result?.status;
    if (
      status === "sent" ||
      status === "suppressed" ||
      status === "deduplicated" ||
      status === "rate_limited"
    ) {
      return status;
    }
    return "unsupported";
  } catch (error) {
    const detail = sanitizeAttentionText(error instanceof Error ? error.message : String(error), 200);
    warnThrottled(
      logger,
      "desktop-notify-error",
      `[session-dock:attention-client] 桌面通知调用异常，降级 unsupported: ${detail}`,
      nowMs,
    );
    return "unsupported";
  }
}

/**
 * 原子写入单条 Contract-3 事件至 `attention-bridge/events/evt-<eventId>.json`；
 * 异常、symlink、非法优先级或超限均 fail-open 返回 `{ ok: false, reason }`，绝不向外抛错。
 */
export async function emitAttentionEvent(
  input: EmitAttentionEventInput,
  options: AttentionClientOptions = {},
): Promise<EmitAttentionEventResult> {
  const nowMs = (options.now ?? (() => Date.now()))();
  const logger = options.logger;
  const maxEventBytes = options.maxEventBytes ?? ATTENTION_MAX_EVENT_BYTES;

  // 原因：严格阻断 P3 及任何非法优先级进入信箱；业务背景：Contract-3 仅允许 P0/P1/P2；影响范围：attention-bridge 写入门禁。
  if (!VALID_PRIORITIES.has(input.priority)) {
    return { ok: false, reason: "invalid_priority" };
  }

  const eventId = input.eventId ?? generateEventId();
  if (!ATTENTION_EVENT_ID_REGEX.test(eventId)) {
    return { ok: false, reason: "invalid_event_id" };
  }

  const callerPlugin = options.callerPlugin ?? ATTENTION_BRIDGE_CALLER_PLUGIN;
  if (!isValidAttentionBridgeCallerPlugin(callerPlugin)) {
    return { ok: false, reason: "invalid_caller_plugin" };
  }

  let rootDir: string;
  let eventsDir: string;
  try {
    rootDir = resolveAttentionBridgeDir(options.bridgeDir);
    eventsDir = path.join(rootDir, "events");
  } catch (error) {
    const detail = sanitizeAttentionText(error instanceof Error ? error.message : String(error), 200);
    warnThrottled(logger, "bridge-dir-resolve", `[session-dock:attention-client] 解析信箱目录失败: ${detail}`, nowMs);
    return { ok: false, reason: "invalid_bridge_dir" };
  }

  try {
    // 原因：先校验根目录再创建/校验 events 子目录，确保 symlink 根目录在 mkdir 前即被拒绝；业务背景：防目录逃逸与 symlink 劫持；影响范围：ensureSafeDirectory。
    if (!(await ensureSafeDirectory(rootDir))) {
      warnThrottled(logger, "root-dir-unsafe", "[session-dock:attention-client] 信箱根目录为符号链接或非目录，拒绝写入", nowMs);
      return { ok: false, reason: "unsafe_directory" };
    }
    if (!(await ensureSafeDirectory(eventsDir))) {
      warnThrottled(logger, "events-dir-unsafe", "[session-dock:attention-client] 事件目录为符号链接或非目录，拒绝写入", nowMs);
      return { ok: false, reason: "unsafe_directory" };
    }
  } catch (error) {
    const detail = sanitizeAttentionText(error instanceof Error ? error.message : String(error), 200);
    warnThrottled(logger, "dir-prepare-failed", `[session-dock:attention-client] 准备信箱目录失败: ${detail}`, nowMs);
    return { ok: false, reason: "directory_error" };
  }

  const evtPath = path.resolve(eventsDir, `evt-${eventId}.json`);
  if (path.dirname(evtPath) !== eventsDir) {
    return { ok: false, reason: "invalid_event_path" };
  }

  try {
    const existing = await fs.lstat(evtPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      warnThrottled(logger, "target-unsafe", "[session-dock:attention-client] 目标事件文件位为符号链接或非普通文件，拒绝覆盖", nowMs);
      return { ok: false, reason: "unsafe_target" };
    }
    return { ok: false, reason: "event_exists" };
  } catch (err) {
    if (!isErrnoCode(err, "ENOENT")) {
      const detail = sanitizeAttentionText(err instanceof Error ? err.message : String(err), 200);
      warnThrottled(logger, "target-lstat-failed", `[session-dock:attention-client] 校验事件文件位失败: ${detail}`, nowMs);
      return { ok: false, reason: "target_error" };
    }
  }

  // 与提醒信箱 v1 的接收上限保持一致，避免写盘成功后整条通知被拒收。
  const safeTitle = sanitizeAttentionText(input.title, 160);
  const safeSummary = sanitizeAttentionText(input.summary, 1000);
  const safeKind = sanitizeAttentionText(input.kind, 64);
  const safeDedupKey = sanitizeAttentionText(input.dedupKey, 160);
  if (!safeTitle || !safeKind || !safeDedupKey) {
    return { ok: false, reason: "missing_required_fields" };
  }

  const agentId = sanitizeOptionalId(input.agentId);
  const workspaceId = sanitizeOptionalId(input.workspaceId);
  const issueId = sanitizeOptionalId(input.issueId);
  const issueIdentifier = sanitizeOptionalId(input.issueIdentifier, 64);
  const resolveDedupKey = sanitizeOptionalId(input.resolveDedupKey, 160);
  if (input.actions && input.actions.length > 6) return { ok: false, reason: "invalid_actions" };
  const actions = sanitizeActions(input.actions);
  if (actions?.some(({ id, label }) => !/^[A-Za-z0-9_-]{1,48}$/.test(id) || !label)) {
    return { ok: false, reason: "invalid_actions" };
  }

  const event: AttentionBridgeEvent = {
    version: ATTENTION_BRIDGE_PROTOCOL_VERSION,
    eventId,
    createdAt: input.createdAt ?? new Date(nowMs).toISOString(),
    callerPlugin,
    priority: input.priority,
    kind: safeKind,
    title: safeTitle,
    summary: safeSummary,
    ...(agentId ? { agentId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(issueId ? { issueId } : {}),
    ...(issueIdentifier ? { issueIdentifier } : {}),
    ...(input.desktopStatus ? { desktopStatus: input.desktopStatus } : {}),
    ...(typeof input.escalateAfterSeconds === "number" && Number.isInteger(input.escalateAfterSeconds)
      && input.escalateAfterSeconds >= 0 && input.escalateAfterSeconds <= 86_400
      ? { escalateAfterSeconds: input.escalateAfterSeconds }
      : {}),
    dedupKey: safeDedupKey,
    ...(resolveDedupKey ? { resolveDedupKey } : {}),
    ...(actions ? { actions } : {}),
  };

  let serialized = JSON.stringify(event);
  let byteLen = Buffer.byteLength(serialized, "utf8");
  if (byteLen > maxEventBytes) {
    const excess = byteLen - maxEventBytes;
    const summaryBudget = Math.max(0, Buffer.byteLength(event.summary, "utf8") - excess - 16);
    event.summary = truncateUtf8(event.summary, summaryBudget);
    serialized = JSON.stringify(event);
    byteLen = Buffer.byteLength(serialized, "utf8");
    if (byteLen > maxEventBytes) {
      warnThrottled(logger, "payload-too-large", "[session-dock:attention-client] 事件载荷超过 32KB 上限，丢弃写入", nowMs);
      return { ok: false, reason: "payload_too_large" };
    }
  }

  const tmpName = `.tmp-${eventId}-${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.resolve(eventsDir, tmpName);
  if (path.dirname(tmpPath) !== eventsDir) {
    return { ok: false, reason: "invalid_temp_path" };
  }

  const openFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW_FLAG;
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(tmpPath, openFlags, MAILBOX_FILE_MODE);
    await handle.writeFile(Buffer.from(serialized, "utf8"));
    await handle.chmod(MAILBOX_FILE_MODE);
    await handle.close();
    handle = null;
    await fs.rename(tmpPath, evtPath);
    return { ok: true, eventId, filePath: evtPath };
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fs.unlink(tmpPath).catch(() => {});
    const detail = sanitizeAttentionText(err instanceof Error ? err.message : String(err), 200);
    warnThrottled(logger, "event-write-failed", `[session-dock:attention-client] 原子写入事件失败: ${detail}`, nowMs);
    return { ok: false, reason: "write_failed" };
  }
}

/**
 * 进程内有界 P0 告警冷却与派发器：
 * 同一 `dedupKey` 在冷却窗口内（默认 10 分钟）不重复推桌面通知与 `attention-bridge`，
 * 会话恢复健康、归档或关闭时按精确 `agentId` 索引清理冷却状态，新回合则通过 `turnAnchor` 自然刷新。
 */
export class SessionDockAlertDispatcher {
  private readonly server: unknown;
  private readonly bridgeDir?: string;
  private readonly now: () => number;
  private readonly logger?: Pick<Console, "warn">;
  private readonly maxEventBytes?: number;
  private readonly cooldownMs: number;
  private readonly maxEntries: number;
  private readonly cooldowns = new Map<string, number>();
  private readonly agentKeys = new Map<string, Set<string>>();

  constructor(options: SessionDockAlertDispatcherOptions) {
    this.server = options.server;
    this.bridgeDir = options.bridgeDir;
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger;
    this.maxEventBytes = options.maxEventBytes;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_ALERT_COOLDOWN_MS;
    this.maxEntries = options.maxEntries ?? MAX_ALERT_COOLDOWN_ENTRIES;
  }

  private removeKey(dedupKey: string, agentId?: string): void {
    this.cooldowns.delete(dedupKey);
    if (agentId) {
      const set = this.agentKeys.get(agentId);
      if (set) {
        set.delete(dedupKey);
        if (set.size === 0) {
          this.agentKeys.delete(agentId);
        }
      }
      return;
    }
    for (const [aid, set] of this.agentKeys.entries()) {
      if (set.delete(dedupKey) && set.size === 0) {
        this.agentKeys.delete(aid);
      }
    }
  }

  private pruneAndRemember(agentId: string, dedupKey: string, nowMs: number): void {
    for (const [k, ts] of this.cooldowns.entries()) {
      if (nowMs - ts >= this.cooldownMs) {
        this.removeKey(k);
      }
    }
    this.removeKey(dedupKey, agentId);
    while (this.cooldowns.size >= this.maxEntries) {
      const oldest = this.cooldowns.keys().next().value;
      if (oldest === undefined) break;
      this.removeKey(oldest);
    }
    this.cooldowns.set(dedupKey, nowMs);
    let keys = this.agentKeys.get(agentId);
    if (!keys) {
      keys = new Set<string>();
      this.agentKeys.set(agentId, keys);
    }
    keys.add(dedupKey);
  }

  /** 会话恢复健康或结束生命周期时清除该会话的全部告警冷却键，避免影响同会话后续新故障告警。 */
  clearAgentAlerts(agentId: string): void {
    const keys = this.agentKeys.get(agentId);
    if (!keys) return;
    for (const key of keys) {
      this.cooldowns.delete(key);
    }
    this.agentKeys.delete(agentId);
  }

  /** 插件卸载时清空全部进程内告警冷却记录。 */
  clearAll(): void {
    this.cooldowns.clear();
    this.agentKeys.clear();
  }

  /**
   * 派发 P0 高危监工或 Auto-Steer 耗尽通知：先查冷却占位防并发刷屏，
   * 再安全调用宿主桌面通知取得 `desktopStatus`，最后原子写入 `attention-bridge` 事件。
   */
  async notifyP0Alert(input: NotifyP0AlertInput): Promise<NotifyP0AlertResult> {
    const nowMs = this.now();
    const dedupKey = `session_dock:${input.agentId}:${input.alertKind}:${input.turnAnchor}`;
    const lastSentAt = this.cooldowns.get(dedupKey);
    if (lastSentAt !== undefined && nowMs - lastSentAt < this.cooldownMs) {
      return { dispatched: false, dedupKey };
    }
    // 原因：先占位冷却键避免 Hook 与 15s 巡检并发重入导致双推；业务背景：单飞防刷屏；影响范围：notifyP0Alert。
    this.pruneAndRemember(input.agentId, dedupKey, nowMs);

    try {
      const issueIdentifier = extractIssueIdentifierFromMetadata(input.metadata);
      const issueId = extractIssueIdFromMetadata(input.metadata);
      const safeTitle = sanitizeAttentionText(input.title, 200);
      const safeSummary = sanitizeAttentionText(input.summary, 1000);

      const desktopStatus = await sendDesktopNotificationSafe(
        this.server,
        {
          title: safeTitle,
          body: safeSummary,
          key: dedupKey,
          open: { type: "agent", agentId: input.agentId },
          data: {
            priority: "P0",
            kind: input.kind,
            ...(issueIdentifier ? { issueIdentifier } : {}),
          },
        },
        this.logger,
        nowMs,
      );

      const eventResult = await emitAttentionEvent(
        {
          priority: "P0",
          kind: input.kind,
          title: safeTitle,
          summary: safeSummary,
          agentId: input.agentId,
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          ...(issueId ? { issueId } : {}),
          ...(issueIdentifier ? { issueIdentifier } : {}),
          desktopStatus,
          dedupKey,
          actions: buildSessionDockAlertActions(input.agentId),
        },
        {
          bridgeDir: this.bridgeDir,
          now: this.now,
          logger: this.logger,
          maxEventBytes: this.maxEventBytes,
        },
      );

      return {
        dispatched: true,
        dedupKey,
        desktopStatus,
        eventResult,
      };
    } catch (error) {
      const detail = sanitizeAttentionText(error instanceof Error ? error.message : String(error), 200);
      warnThrottled(this.logger, "notify-p0-failed", `[session-dock:attention-client] P0 告警派发异常: ${detail}`, nowMs);
      return {
        dispatched: false,
        dedupKey,
      };
    }
  }
}
