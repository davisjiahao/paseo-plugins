import crypto from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expandHomeDir } from "./git-exec";
import { redactSecrets } from "./handoff-bridge";
import { sanitizeSecrets } from "./secret-sanitizer";

/**
 * Contract-3：`attention-bridge` 生产端与 SDK 桌面通知安全窄化辅助（Wave 2 · MRA-002）。
 * - 复用 `claim-bridge` 同款安全护栏：`lstat` 拒 symlink + `0o700` 目录 + `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW` `0o600` tmp->rename；
 * - 严禁为 P3 过程事件写入信箱，且所有路径 fail-open 绝不抛错阻断主流程。
 */
export const ATTENTION_BRIDGE_ENV_VAR = "PASEO_ATTENTION_BRIDGE_DIR";
export const ATTENTION_BRIDGE_PROTOCOL_VERSION = 1 as const;
export const ATTENTION_BRIDGE_CALLER_PLUGIN = "paseo-multi-repo" as const;
export const ATTENTION_CALLER_PLUGIN_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const ATTENTION_EVENT_ID_REGEX = /^[A-Za-z0-9_-]{8,64}$/;
export const ATTENTION_BRIDGE_MAX_EVENT_BYTES = 32_768;
export const DEFAULT_P1_ESCALATE_AFTER_SECONDS = 180;

export type AttentionPriority = "P0" | "P1" | "P2";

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
  callerPlugin: string;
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

export interface EmitAttentionEventInput {
  eventId?: string;
  callerPlugin?: string;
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

export interface EmitAttentionOptions {
  bridgeDir?: string;
  nowFn?: () => Date;
  logger?: { warn: (message: string, err?: unknown) => void };
}

export interface EmitAttentionResult {
  ok: boolean;
  reason?: string;
  eventId?: string;
  filePath?: string;
  error?: string;
}

export interface DesktopNotificationSendInput {
  title: string;
  body: string;
  key?: string;
  open?:
    | { type: "agent"; agentId: string }
    | { type: "workspace"; workspaceId: string }
    | { type: "screen"; screenId: string; params?: Record<string, string> };
  data?: Record<string, string | number | boolean | null>;
}

export interface RuntimeNotificationsLike {
  send?(input: DesktopNotificationSendInput): Promise<unknown> | unknown;
}

export interface RuntimeServerWithNotificationsLike {
  notifications?: RuntimeNotificationsLike;
}

const VALID_ATTENTION_PRIORITIES = new Set<string>(["P0", "P1", "P2"]);

const VALID_DESKTOP_STATUSES = new Set<DesktopNotifyStatus>([
  "sent",
  "suppressed",
  "deduplicated",
  "rate_limited",
]);

function isErrnoCode(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === code;
}

/**
 * 脱敏所有外发至桌面通知与 `attention-bridge` 的文本：清洗秘钥、家目录路径及 `awt_*` 令牌。
 */
export function sanitizeAttentionText(raw: unknown, maxLen = 1000): string {
  const text = raw instanceof Error ? raw.message : String(raw ?? "");
  return redactSecrets(sanitizeSecrets(text))
    .replace(/(^|[^A-Za-z0-9_])(\/(?:Users|home)\/)[^/\\:\s"'`,;)\]]+/g, "$1$2[REDACTED]")
    .replace(/(\b[A-Za-z]:(?:\\+|\/)Users(?:\\+|\/))[^/\\:\s"'`,;)\]]+/gi, "$1[REDACTED]")
    .replace(/\bawt_[A-Za-z0-9._~+/=-]{4,}/g, "[REDACTED]")
    .trim()
    .slice(0, maxLen);
}

const VENDOR_ISSUE_ID_KEY_RE = /^[a-z][a-z0-9_-]{0,31}\.issueId$/i;
const VENDOR_ISSUE_IDENTIFIER_KEY_RE = /^[a-z][a-z0-9_-]{0,31}\.issueIdentifier$/i;

/**
 * 从会话或工作区元数据提取通用外部工单标识（优先 `external.*`，兼容任意 `<vendor>.issueId` / `<vendor>.issueIdentifier`）。
 */
export function extractExternalIssueMeta(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): { readonly issueId?: string; readonly issueIdentifier?: string } {
  if (!metadata || typeof metadata !== "object") return {};
  let issueId: string | undefined;
  let issueIdentifier: string | undefined;

  const readNonEmpty = (raw: unknown, maxLen: number): string | undefined => {
    if (typeof raw !== "string") return undefined;
    const cleaned = sanitizeAttentionText(raw, maxLen);
    return cleaned || undefined;
  };

  issueId = readNonEmpty(metadata["external.issueId"] ?? metadata["externalIssueId"], 128);
  issueIdentifier = readNonEmpty(
    metadata["external.issueIdentifier"] ?? metadata["externalIssueIdentifier"],
    64,
  );

  if (!issueId || !issueIdentifier) {
    const keys = Object.keys(metadata).sort();
    for (const key of keys) {
      if (!issueId && VENDOR_ISSUE_ID_KEY_RE.test(key)) {
        issueId = readNonEmpty(metadata[key], 128);
      }
      if (!issueIdentifier && VENDOR_ISSUE_IDENTIFIER_KEY_RE.test(key)) {
        issueIdentifier = readNonEmpty(metadata[key], 64);
      }
    }
  }

  return {
    ...(issueId ? { issueId } : {}),
    ...(issueIdentifier ? { issueIdentifier } : {}),
  };
}

/**
 * 解析 `attention-bridge` 事件落盘目录（对齐 `contracts/attention-event-v1.ts`）：
 * - 缺省 `${PASEO_HOME:-~/.paseo}/plugin-data/attention-bridge`
 * - 所有显式目录与 `PASEO_ATTENTION_BRIDGE_DIR` 均按信箱根目录处理，统一返回 `eventsDir = path.join(rootDir, "events")`。
 */
export function resolveAttentionBridgePaths(explicitDir?: string): {
  rootDir: string;
  eventsDir: string;
} {
  const raw = explicitDir ?? process.env[ATTENTION_BRIDGE_ENV_VAR];
  const trimmed = raw?.trim();
  const paseoHome = process.env.PASEO_HOME?.trim()
    ? path.resolve(expandHomeDir(process.env.PASEO_HOME.trim()))
    : path.join(os.homedir(), ".paseo");
  const rootDir = trimmed
    ? path.resolve(expandHomeDir(trimmed))
    : path.join(paseoHome, "plugin-data", "attention-bridge");
  return { rootDir, eventsDir: path.join(rootDir, "events") };
}

/**
 * 复用 `claim-bridge` 同款目录护栏：`lstat` 拒 symlink 及非目录，并将权限收口为 `0o700`。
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
    await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
    const createdStat = await fs.lstat(dirPath);
    if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
      return false;
    }
  }

  await fs.chmod(dirPath, 0o700);
  return true;
}

function generateAttentionEventId(explicit?: string): string {
  const trimmed = explicit?.trim();
  if (trimmed && ATTENTION_EVENT_ID_REGEX.test(trimmed)) {
    return trimmed;
  }
  return crypto.randomBytes(12).toString("hex");
}

function sanitizeActionButtons(
  actions?: AttentionActionButton[],
): AttentionActionButton[] | undefined {
  if (!actions || actions.length === 0) return undefined;
  const cleaned: AttentionActionButton[] = [];
  for (const btn of actions.slice(0, 6)) {
    const id = btn.id.trim();
    const label = sanitizeAttentionText(btn.label, 48);
    // 路由标识不可截断；不支持的按钮不应导致整条提醒丢失。
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(id) || !label) continue;
    const payload: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(btn.payload ?? {})) {
      const cleanKey = sanitizeAttentionText(k, 64);
      if (!cleanKey) continue;
      if (typeof v === "string") {
        payload[cleanKey] = sanitizeAttentionText(v, 256);
      } else if ((typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean") {
        payload[cleanKey] = v;
      }
    }
    cleaned.push({
      id,
      label,
      ...(btn.style ? { style: btn.style } : {}),
      actionType: btn.actionType,
      payload,
    });
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

function serializeBoundedEventJson(event: AttentionBridgeEvent): string {
  let json = JSON.stringify(event, null, 2);
  if (Buffer.byteLength(json, "utf8") <= ATTENTION_BRIDGE_MAX_EVENT_BYTES) {
    return json;
  }
  // 超出 32KB 上限时优先截断 summary 与 actions，确保原子落盘不超契约上限
  const trimmedEvent: AttentionBridgeEvent = {
    ...event,
    title: event.title.slice(0, 120),
    summary: event.summary.slice(0, 400),
    ...(event.actions ? { actions: event.actions.slice(0, 3) } : {}),
  };
  json = JSON.stringify(trimmedEvent, null, 2);
  if (Buffer.byteLength(json, "utf8") <= ATTENTION_BRIDGE_MAX_EVENT_BYTES) {
    return json;
  }
  const minimalEvent: AttentionBridgeEvent = {
    version: 1,
    eventId: event.eventId,
    createdAt: event.createdAt,
    callerPlugin: event.callerPlugin,
    priority: event.priority,
    kind: event.kind.slice(0, 64),
    title: event.title.slice(0, 80),
    summary: event.summary.slice(0, 160),
    dedupKey: event.dedupKey.slice(0, 128),
    ...(event.resolveDedupKey ? { resolveDedupKey: event.resolveDedupKey.slice(0, 128) } : {}),
    ...(event.desktopStatus ? { desktopStatus: event.desktopStatus } : {}),
  };
  return JSON.stringify(minimalEvent);
}

/**
 * 原子写入 `evt-<eventId>.json` 至 `attention-bridge/events`（fail-open，永不向外抛错）。
 */
export async function emitAttentionEvent(
  input: EmitAttentionEventInput,
  options: EmitAttentionOptions = {},
): Promise<EmitAttentionResult> {
  // 运行时优先拦截非法优先级（如 P3 过程事件），绝不创建目录或落盘
  if (typeof input?.priority !== "string" || !VALID_ATTENTION_PRIORITIES.has(input.priority)) {
    return { ok: false, reason: "invalid_priority" };
  }

  const callerPlugin = (input.callerPlugin ?? ATTENTION_BRIDGE_CALLER_PLUGIN).trim();
  if (!ATTENTION_CALLER_PLUGIN_REGEX.test(callerPlugin)) {
    return { ok: false, reason: "invalid_caller_plugin" };
  }

  const nowFn = options.nowFn ?? (() => new Date());
  const logger = options.logger ?? {
    warn: (message: string, err?: unknown) => {
      if (err !== undefined) {
        console.warn(message, err);
      } else {
        console.warn(message);
      }
    },
  };

  let tmpPath: string | null = null;
  try {
    const { rootDir, eventsDir } = resolveAttentionBridgePaths(options.bridgeDir);
    if (eventsDir.includes("\0") || (rootDir && rootDir.includes("\0"))) {
      return { ok: false, error: "attention-bridge 路径包含非法空字节" };
    }

    if (rootDir) {
      const rootSafe = await ensureSafeDirectory(rootDir);
      if (!rootSafe) {
        logger.warn("[paseo-multi-repo:attention-client] attention-bridge 根目录为符号链接或非目录，已拒写");
        return { ok: false, error: "attention-bridge rootDir is unsafe or symlink" };
      }
    }

    const eventsSafe = await ensureSafeDirectory(eventsDir);
    if (!eventsSafe) {
      logger.warn("[paseo-multi-repo:attention-client] attention-bridge events 目录为符号链接或非目录，已拒写");
      return { ok: false, error: "attention-bridge eventsDir is unsafe or symlink" };
    }

    const eventId = generateAttentionEventId(input.eventId);
    const dedupKey = sanitizeAttentionText(input.dedupKey, 160);
    if (!dedupKey) {
      return { ok: false, error: "attention event dedupKey is empty" };
    }

    const sanitizedResolveKey = input.resolveDedupKey
      ? sanitizeAttentionText(input.resolveDedupKey, 160) || undefined
      : undefined;
    const sanitizedActions = sanitizeActionButtons(input.actions);

    const payload: AttentionBridgeEvent = {
      version: ATTENTION_BRIDGE_PROTOCOL_VERSION,
      eventId,
      createdAt: nowFn().toISOString(),
      callerPlugin,
      priority: input.priority,
      kind: sanitizeAttentionText(input.kind, 64) || "attention",
      title: sanitizeAttentionText(input.title, 160) || "Paseo 通知",
      summary: sanitizeAttentionText(input.summary, 1000) || "",
      ...(input.agentId ? { agentId: sanitizeAttentionText(input.agentId, 128) } : {}),
      ...(input.workspaceId ? { workspaceId: sanitizeAttentionText(input.workspaceId, 128) } : {}),
      ...(input.issueId ? { issueId: sanitizeAttentionText(input.issueId, 128) } : {}),
      ...(input.issueIdentifier
        ? { issueIdentifier: sanitizeAttentionText(input.issueIdentifier, 64) }
        : {}),
      ...(input.desktopStatus ? { desktopStatus: input.desktopStatus } : {}),
      ...(typeof input.escalateAfterSeconds === "number" &&
      Number.isInteger(input.escalateAfterSeconds) &&
      input.escalateAfterSeconds >= 0 &&
      input.escalateAfterSeconds <= 86_400
        ? { escalateAfterSeconds: input.escalateAfterSeconds }
        : {}),
      dedupKey,
      ...(sanitizedResolveKey ? { resolveDedupKey: sanitizedResolveKey } : {}),
      ...(sanitizedActions ? { actions: sanitizedActions } : {}),
    };

    const jsonText = serializeBoundedEventJson(payload);
    const finalPath = path.resolve(eventsDir, `evt-${eventId}.json`);
    if (path.dirname(finalPath) !== eventsDir) {
      return { ok: false, error: "invalid event file path" };
    }

    // 目标文件位若已存在符号链接或非普通文件，fail-closed 拒写
    try {
      const existing = await fs.lstat(finalPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        return { ok: false, error: "target event path is symlink or non-file" };
      }
    } catch (err) {
      if (!isErrnoCode(err, "ENOENT")) {
        throw err;
      }
    }

    const nonce = crypto.randomBytes(6).toString("hex");
    tmpPath = path.join(eventsDir, `.tmp-evt-${eventId}-${nonce}.json`);
    const openFlags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW ?? 0);

    const handle = await fs.open(tmpPath, openFlags, 0o600);
    try {
      await handle.writeFile(jsonText, "utf8");
      await handle.chmod(0o600);
    } finally {
      await handle.close().catch(() => {});
    }

    await fs.rename(tmpPath, finalPath);
    tmpPath = null;
    return { ok: true, eventId, filePath: finalPath };
  } catch (err) {
    if (tmpPath) {
      await fs.unlink(tmpPath).catch(() => {});
    }
    const cleanErr = sanitizeAttentionText(err, 400) || "attention emit failed";
    logger.warn("[paseo-multi-repo:attention-client] 写入 attention-bridge 失败（已降级）:", cleanErr);
    return { ok: false, error: cleanErr };
  }
}

/**
 * 写入 `resolve_attention` 事件，取消对应 `resolveDedupKey` 的待升级 P1 计时器（fail-open）。
 */
export async function emitResolveAttention(
  resolveDedupKey: string,
  extra: {
    workspaceId?: string;
    agentId?: string;
    issueId?: string;
    issueIdentifier?: string;
    summary?: string;
  } = {},
  options: EmitAttentionOptions = {},
): Promise<EmitAttentionResult> {
  const cleanKey = sanitizeAttentionText(resolveDedupKey, 160);
  if (!cleanKey) {
    return { ok: false, error: "resolveDedupKey is empty" };
  }
  return emitAttentionEvent(
    {
      priority: "P2",
      kind: "resolve_attention",
      title: "已处理待办提醒",
      summary: extra.summary ?? "用户已完成处理，取消挂起提醒",
      dedupKey: `resolve:${cleanKey}`,
      resolveDedupKey: cleanKey,
      ...(extra.workspaceId ? { workspaceId: extra.workspaceId } : {}),
      ...(extra.agentId ? { agentId: extra.agentId } : {}),
      ...(extra.issueId ? { issueId: extra.issueId } : {}),
      ...(extra.issueIdentifier ? { issueIdentifier: extra.issueIdentifier } : {}),
    },
    options,
  );
}

function buildBoundedNotificationData(
  data?: Record<string, string | number | boolean | null>,
): Record<string, string | number | boolean | null> | undefined {
  if (!data) return undefined;
  const cleaned: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(data)) {
    const cleanKey = sanitizeAttentionText(k, 48);
    if (!cleanKey) continue;
    cleaned[cleanKey] = typeof v === "string" ? sanitizeAttentionText(v, 180) : v;
  }
  const encoded = JSON.stringify(cleaned);
  if (Buffer.byteLength(encoded, "utf8") <= 1024) {
    return Object.keys(cleaned).length > 0 ? cleaned : undefined;
  }
  // 超出 Paseo 1024B 协议限制时仅保留关键短键
  const compact: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(cleaned)) {
    const candidate = { ...compact, [k]: typeof v === "string" ? v.slice(0, 64) : v };
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") > 1024) break;
    compact[k] = candidate[k];
  }
  return Object.keys(compact).length > 0 ? compact : undefined;
}

/**
 * 运行时可选窄化桌面通知发送辅助：
 * 兼容 `@getpaseo/plugin@0.18.1` `.d.ts` 缺少 `"suppressed"` 联合项的问题，
 * 安全识别 `"sent" | "suppressed" | "deduplicated" | "rate_limited"`，不可用或异常时降级返回 `"unsupported"`。
 */
export async function sendDesktopNotificationSafe(
  serverOrNotifications:
    | RuntimeServerWithNotificationsLike
    | RuntimeNotificationsLike
    | null
    | undefined,
  input: DesktopNotificationSendInput,
): Promise<DesktopNotifyStatus> {
  if (!serverOrNotifications || typeof serverOrNotifications !== "object") {
    return "unsupported";
  }
  const notifications: RuntimeNotificationsLike | undefined =
    "send" in serverOrNotifications && typeof serverOrNotifications.send === "function"
      ? serverOrNotifications
      : "notifications" in serverOrNotifications
        ? serverOrNotifications.notifications
        : undefined;

  if (!notifications || typeof notifications.send !== "function") {
    return "unsupported";
  }

  try {
    const boundedData = buildBoundedNotificationData(input.data);
    const res = await notifications.send({
      title: sanitizeAttentionText(input.title, 120) || "Paseo",
      body: sanitizeAttentionText(input.body, 360) || "",
      ...(input.key ? { key: sanitizeAttentionText(input.key, 128) } : {}),
      ...(input.open ? { open: input.open } : {}),
      ...(boundedData ? { data: boundedData } : {}),
    });
    const status =
      res && typeof res === "object" && "status" in res
        ? (res as { readonly status?: unknown }).status
        : undefined;
    if (typeof status === "string" && VALID_DESKTOP_STATUSES.has(status as DesktopNotifyStatus)) {
      return status as DesktopNotifyStatus;
    }
    return "unsupported";
  } catch {
    return "unsupported";
  }
}

export interface AttentionClient {
  sendDesktopNotificationSafe: (
    notifications: RuntimeServerWithNotificationsLike | RuntimeNotificationsLike | null | undefined,
    input: DesktopNotificationSendInput,
  ) => Promise<DesktopNotifyStatus>;
  emitAttentionEvent: (
    input: EmitAttentionEventInput,
    options?: EmitAttentionOptions,
  ) => Promise<EmitAttentionResult>;
  emitResolveAttention: (
    resolveDedupKey: string,
    extra?: {
      workspaceId?: string;
      agentId?: string;
      issueId?: string;
      issueIdentifier?: string;
      summary?: string;
    },
    options?: EmitAttentionOptions,
  ) => Promise<EmitAttentionResult>;
}

export const defaultAttentionClient: AttentionClient = {
  sendDesktopNotificationSafe,
  emitAttentionEvent,
  emitResolveAttention,
};
