import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DchatTwinSidebarSummaryInputSchema } from "../shared/rpc";
import {
  SAFE_DCHAT_ITEM_ID_RE,
  sanitizeTaskFlowText,
  type DchatTwinAiDraftStatus,
  type DchatTwinSidebarSummary,
  type DchatTwinSummaryUrgentItem,
} from "../shared/sidebar-task-flow";
import { expandHomeDir } from "./git-exec";
import { redactSecrets } from "./handoff-bridge";
import { sanitizeSecrets } from "./secret-sanitizer";

/** 环境变量覆盖 `sidebar-summary.json` 读取路径，供隔离测试与自定义挂载使用。 */
export const DCHAT_TWIN_SUMMARY_ENV_VAR = "MELOS_HUB_DCHAT_TWIN_SUMMARY_FILE" as const;

/** 跨插件摘要文件最大允许字节数（64KB，超限直接 fail-open 返回 null）。 */
export const MAX_DCHAT_TWIN_SUMMARY_BYTES = 65_536;

/** 默认摘要新鲜度 TTL（30 分钟）；超过后仍安全返回并标记 `stale: true`。 */
export const DEFAULT_DCHAT_TWIN_SUMMARY_TTL_MS = 30 * 60 * 1000;

const O_NOFOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK_FLAG = fsConstants.O_NONBLOCK ?? 0;
const SAFE_ISSUE_IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

export interface ReadDchatTwinSummaryOptions {
  /** 显式覆盖摘要文件路径（优先于环境变量）。 */
  readonly filePath?: string;
  /** 摘要新鲜度 TTL（毫秒），默认 30 分钟。 */
  readonly ttlMs?: number;
  /** 注入当前时间戳（毫秒），便于确定性单元测试。 */
  readonly nowMs?: number;
}

/**
 * 解析 `melos-hub` D-Chat 数字分身跨插件只读摘要路径。
 * 优先级：显式参数 > `MELOS_HUB_DCHAT_TWIN_SUMMARY_FILE` > `~/.paseo/plugin-data/melos-hub/dchat-twin/sidebar-summary.json`。
 */
export function resolveDchatTwinSummaryPath(explicitPath?: string): string {
  const raw = explicitPath ?? process.env[DCHAT_TWIN_SUMMARY_ENV_VAR];
  const trimmed = raw?.trim();
  if (trimmed) {
    const resolved = path.resolve(expandHomeDir(trimmed));
    if (resolved.includes("\0")) {
      throw new Error("摘要文件路径包含非法空字节");
    }
    return resolved;
  }
  return path.join(
    os.homedir(),
    ".paseo",
    "plugin-data",
    "melos-hub",
    "dchat-twin",
    "sidebar-summary.json",
  );
}

/**
 * 对跨插件文本字段执行统一凭据脱敏与本地路径清洗，防止任意敏感内容透传到侧栏 UI。
 */
function sanitizeSummaryText(raw: string, maxLen: number): string {
  if (!raw) return "";
  const redacted = redactSecrets(sanitizeSecrets(raw));
  return sanitizeTaskFlowText(redacted, maxLen);
}

/**
 * 使用 `lstatSync` + `O_NOFOLLOW` + 限长读取安全读取常规文件文本（防符号链接穿越与大文件内存攻击）。
 * 任一校验失败直接返回 null。
 */
function readRegularFileBoundedUtf8(filePath: string, maxBytes: number): string | null {
  const linkStat = lstatSync(filePath);
  // 严格拒绝符号链接、目录、FIFO/socket 等非常规文件
  if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
    return null;
  }
  if (linkStat.size > maxBytes) {
    return null;
  }

  let fd: number | null = null;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG);
    const openStat = fstatSync(fd);
    // 二次校验打开后的 fd，消除 lstat -> open 之间的 TOCTOU 竞态
    if (!openStat.isFile() || openStat.size > maxBytes) {
      return null;
    }

    // 多分配 1 字节探测并发增长导致的超限写入
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let totalRead = 0;
    while (totalRead < buf.length) {
      const bytesRead = readSync(fd, buf, totalRead, buf.length - totalRead, null);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    if (totalRead > maxBytes) {
      return null;
    }
    return buf.subarray(0, totalRead).toString("utf8");
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭异常，维持 fail-open
      }
    }
  }
}

function normalizeUrgentItem(
  raw: {
    readonly id: string;
    readonly title: string;
    readonly senderName: string;
    readonly channelType: "dm" | "group";
    readonly kind: string;
    readonly level: "L0" | "L1" | "L2";
    readonly linkedIssueIdentifier?: string | null;
    readonly displayRef?: string | null;
    readonly aiDraftStatus?: DchatTwinAiDraftStatus | null;
    readonly aiSummary?: string | null;
    readonly updatedAt: string;
  },
): DchatTwinSummaryUrgentItem | null {
  // 不对 raw.id 做 trim 归一化：空串、纯空白、首尾带空格/\t/\n 或超长/非法字符仅丢弃当前坏项
  if (!SAFE_DCHAT_ITEM_ID_RE.test(raw.id)) return null;
  const id = raw.id;
  const itemTs = Date.parse(raw.updatedAt);
  if (!Number.isFinite(itemTs)) return null;

  const senderName = sanitizeSummaryText(raw.senderName, 80) || "未知联系人";
  const title = sanitizeSummaryText(raw.title, 160) || senderName;
  const kind = sanitizeSummaryText(raw.kind, 32) || "message";
  const candidateIssue =
    typeof raw.linkedIssueIdentifier === "string"
      ? raw.linkedIssueIdentifier.trim()
      : undefined;
  const linkedIssueIdentifier =
    candidateIssue && SAFE_ISSUE_IDENTIFIER_RE.test(candidateIssue)
      ? candidateIssue
      : undefined;
  const displayRef =
    typeof raw.displayRef === "string" ? sanitizeSummaryText(raw.displayRef, 32) : "";
  const aiDraftStatus = raw.aiDraftStatus ?? undefined;
  const aiSummary =
    typeof raw.aiSummary === "string" ? sanitizeSummaryText(raw.aiSummary, 120) : "";

  return {
    id,
    title,
    senderName,
    channelType: raw.channelType,
    kind,
    level: raw.level,
    ...(linkedIssueIdentifier ? { linkedIssueIdentifier } : {}),
    ...(displayRef ? { displayRef } : {}),
    ...(aiDraftStatus ? { aiDraftStatus } : {}),
    ...(aiSummary ? { aiSummary } : {}),
    updatedAt: new Date(itemTs).toISOString(),
  };
}

/**
 * 只读读取并严格校验 Work Hub D-Chat 数字分身跨插件摘要文件。
 * 彻底 fail-open：文件缺失、权限异常、符号链接、超 64KB、JSON 损坏或 Schema 不合法均静默返回 `null`；
 * `updatedAt` 超过 TTL（默认 30 分钟）时保留归一化内容并标记 `stale: true`。
 */
export function readDchatTwinSidebarSummary(
  options: ReadDchatTwinSummaryOptions = {},
): DchatTwinSidebarSummary | null {
  try {
    const filePath = resolveDchatTwinSummaryPath(options.filePath);
    const rawText = readRegularFileBoundedUtf8(filePath, MAX_DCHAT_TWIN_SUMMARY_BYTES);
    if (rawText === null) return null;

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return null;
    }

    const parsed = DchatTwinSidebarSummaryInputSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return null;
    }

    const data = parsed.data;
    const updatedAtMs = Date.parse(data.updatedAt);
    if (!Number.isFinite(updatedAtMs)) {
      return null;
    }

    const nowMs = options.nowMs ?? Date.now();
    const ttlMs =
      typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
        ? options.ttlMs
        : DEFAULT_DCHAT_TWIN_SUMMARY_TTL_MS;
    const stale = nowMs - updatedAtMs > ttlMs;

    const urgentItems: DchatTwinSummaryUrgentItem[] = [];
    for (const item of data.urgentItems) {
      const normalized = normalizeUrgentItem(item);
      if (normalized) {
        urgentItems.push(normalized);
      }
    }

    const botBoundLabel =
      typeof data.botBoundLabel === "string"
        ? sanitizeSummaryText(data.botBoundLabel, 64)
        : "";
    const archivedCount =
      typeof data.archivedCount === "number" ? data.archivedCount : undefined;
    const windowDays =
      typeof data.windowDays === "number" ? data.windowDays : undefined;
    const aiAutoDraftEnabled =
      typeof data.aiAutoDraftEnabled === "boolean" ? data.aiAutoDraftEnabled : undefined;

    return {
      version: 1,
      ...(data.personalScope ? {personalScope:data.personalScope,verified:data.verified,
        lastApprovalAt:data.lastApprovalAt,lastReceiveAt:data.lastReceiveAt}:{}),
      updatedAt: new Date(updatedAtMs).toISOString(),
      stale,
      listening: data.listening,
      dmEnabled: data.dmEnabled,
      whitelistGroupCount: data.whitelistGroupCount,
      pendingCount: data.pendingCount,
      urgentApprovalCount: data.urgentApprovalCount,
      autoHandledTodayCount: data.autoHandledTodayCount,
      ...(archivedCount !== undefined ? { archivedCount } : {}),
      ...(windowDays !== undefined ? { windowDays } : {}),
      ...(botBoundLabel ? { botBoundLabel } : {}),
      ...(aiAutoDraftEnabled !== undefined ? { aiAutoDraftEnabled } : {}),
      urgentItems,
    };
  } catch {
    // 彻底 fail-open：权限错误、ENOENT、ELOOP 等任意异常绝不阻断侧栏渲染
    return null;
  }
}
