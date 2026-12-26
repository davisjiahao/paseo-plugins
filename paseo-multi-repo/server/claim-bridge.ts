import crypto from "node:crypto";
import { constants as fsConstants, watch as fsWatch, type FSWatcher, type Stats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AssistantGetRepoStandardsInputSchema,
  AssistantManageProjectInputSchema,
  AssistantPlanWorkspaceInputSchema,
  AssistantQueryWorkspaceInputSchema,
  StartAiSessionPlanningInputSchema,
  type AssistantGetRepoStandardsInput,
  type AssistantManageProjectInput,
  type AssistantPlanWorkspaceInput,
  type AssistantQueryWorkspaceInput,
  type StartAiSessionPlanningInput,
} from "../shared/schema";
import { expandHomeDir } from "./git-exec";
import { redactSecrets } from "./handoff-bridge";
import { sanitizeSecrets } from "./secret-sanitizer";

/**
 * 跨插件免宿主升级原子文件信箱桥接（消费端）：
 * 监听授权外部插件写入的 `requests/req-<requestId>.json`，执行 fail-closed 校验后
 * 复用 `startAiSessionPlanning` 同源执行函数，并将结果原子写入 `responses/res-<requestId>.json`。
 */
export const CLAIM_BRIDGE_ENV_VAR = "PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR";
export const CLAIM_BRIDGE_ALLOWED_CALLERS_ENV_VAR = "PASEO_CLAIM_BRIDGE_ALLOWED_CALLERS";
export const CLAIM_BRIDGE_PROTOCOL_VERSION = 1;
export const CLAIM_BRIDGE_HERMES_ASSISTANT_CALLER = "hermes-assistant";
export const CLAIM_BRIDGE_CALLER_PLUGIN_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;
/**
 * 默认允许通过原子文件信箱触发多仓 AI 规划的受管插件白名单；
 * 包含 `personal-assistants`、`paseo-bots`、`paseo-yuguang` 与常驻个人助理独立真实来源 `hermes-assistant`，
 * 可通过 `options.allowedCallerPlugins` 或环境变量 `PASEO_CLAIM_BRIDGE_ALLOWED_CALLERS`（逗号分隔）扩展，
 * 严禁放行未授权或含路径穿越的调用方标识。
 */
export const CLAIM_BRIDGE_DEFAULT_ALLOWED_CALLER_PLUGINS = new Set<string>([
  "personal-assistants",
  "paseo-bots",
  "paseo-yuguang",
  CLAIM_BRIDGE_HERMES_ASSISTANT_CALLER,
]);

export function resolveAllowedClaimCallerPlugins(
  explicitAllowed?: Iterable<string>,
  envValue: string | undefined = process.env[CLAIM_BRIDGE_ALLOWED_CALLERS_ENV_VAR],
): ReadonlySet<string> {
  if (explicitAllowed !== undefined) {
    const allowed = new Set<string>();
    for (const raw of explicitAllowed) {
      const normalized = typeof raw === "string" ? raw.trim() : "";
      if (normalized && CLAIM_BRIDGE_CALLER_PLUGIN_REGEX.test(normalized)) {
        allowed.add(normalized);
      }
    }
    return allowed;
  }

  const merged = new Set<string>(CLAIM_BRIDGE_DEFAULT_ALLOWED_CALLER_PLUGINS);
  if (typeof envValue === "string" && envValue.trim().length > 0) {
    for (const part of envValue.split(",")) {
      const normalized = part.trim();
      if (normalized && CLAIM_BRIDGE_CALLER_PLUGIN_REGEX.test(normalized)) {
        merged.add(normalized);
      }
    }
  }
  return merged;
}
export const CLAIM_BRIDGE_MAX_REQUEST_BYTES = 65_536;
export const CLAIM_BRIDGE_DEFAULT_POLL_INTERVAL_MS = 500;
export const CLAIM_BRIDGE_DEFAULT_STALE_TTL_MS = 120_000;
export const CLAIM_BRIDGE_DEFAULT_CLEANUP_INTERVAL_MS = 30_000;
export const CLAIM_BRIDGE_DEFAULT_DEBOUNCE_MS = 50;

export const CLAIM_REQUEST_ID_REGEX = /^[A-Za-z0-9_-]{8,64}$/;
export const CLAIM_REQUEST_FILENAME_REGEX = /^req-([A-Za-z0-9_-]{8,64})\.json$/;
const CLAIM_RESPONSE_FILENAME_REGEX = /^res-([A-Za-z0-9_-]{8,64})\.json$/;
const CLAIM_PROCESSING_FILENAME_REGEX = /^req-([A-Za-z0-9_-]{8,64})\.json\.processing$/;
const WARN_THROTTLE_MS = 60_000;

export type ClaimBridgeErrorResponse = {
  version: 1;
  requestId: string;
  completedAt: string;
  ok: false;
  errorCode: string;
  errorMessage: string;
};

export type ClaimBridgeSuccessResponse<TResult = unknown> = {
  version: 1;
  requestId: string;
  completedAt: string;
  ok: true;
  result: TResult;
};

export type ClaimBridgeResponse<TResult = unknown> =
  | ClaimBridgeSuccessResponse<TResult>
  | ClaimBridgeErrorResponse;

/**
 * 携带显式错误码的桥接执行错误，供入口区分 `PASEO_NOT_READY` 等可预期错误与普通 `EXECUTION_FAILED`。
 */
export class ClaimBridgeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ClaimBridgeError";
    this.code = code;
  }
}

export interface ClaimBridgeLogger {
  warn: (message: string, err?: unknown) => void;
}

export interface ClaimBridgeOptions<TResult = unknown> {
  bridgeDir?: string;
  allowedCallerPlugins?: Iterable<string>;
  execute: (input: StartAiSessionPlanningInput) => Promise<TResult>;
  executeAssistantPlan?: (input: AssistantPlanWorkspaceInput) => Promise<unknown>;
  executeAssistantQuery?: (input: AssistantQueryWorkspaceInput) => Promise<unknown>;
  executeAssistantStandards?: (input: AssistantGetRepoStandardsInput) => Promise<unknown>;
  executeAssistantManage?: (input: AssistantManageProjectInput) => Promise<unknown>;
  nowFn?: () => Date;
  pollIntervalMs?: number;
  staleTtlMs?: number;
  cleanupIntervalMs?: number;
  debounceMs?: number;
  maxRequestBytes?: number;
  logger?: ClaimBridgeLogger;
}

export interface ClaimBridgeHandle {
  readonly rootDir: string;
  readonly requestsDir: string;
  readonly responsesDir: string;
  isRunning: () => boolean;
  scanOnce: () => Promise<void>;
  cleanupStaleFiles: () => Promise<void>;
  stop: () => void;
}

/**
 * 解析跨插件信箱根目录：优先取显式参数或环境变量 `PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR`，缺省落到 plugin-data 目录。
 */
export function resolveClaimBridgeDir(explicitDir?: string): string {
  const raw = explicitDir ?? process.env[CLAIM_BRIDGE_ENV_VAR];
  const trimmed = raw?.trim();
  if (trimmed) {
    return path.resolve(expandHomeDir(trimmed));
  }
  return path.join(os.homedir(), ".paseo", "plugin-data", "paseo-multi-repo", "claim-bridge");
}

function sanitizeBridgeErrorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "未知错误");
  return (
    redactSecrets(sanitizeSecrets(raw))
      .replace(/(^|[^A-Za-z0-9_])(\/(?:Users|home)\/)[^/\\:\s"'`,;)\]]+/g, "$1$2[REDACTED]")
      .replace(/(\b[A-Za-z]:(?:\\+|\/)Users(?:\\+|\/))[^/\\:\s"'`,;)\]]+/gi, "$1[REDACTED]")
      .replace(/\bawt_[A-Za-z0-9._~+/=-]{4,}/g, "[REDACTED]")
      .slice(0, 1000) || "未知错误"
  );
}

function formatZodIssues(issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>): string {
  const summary = issues
    .slice(0, 5)
    .map((issue) => {
      const fieldPath = issue.path.length > 0 ? issue.path.map(String).join(".") : "input";
      return `${fieldPath}: ${issue.message}`;
    })
    .join("; ");
  return sanitizeBridgeErrorText(summary || "参数不符合契约");
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === code;
}

/**
 * 非跟随校验路径是否为真实普通目录（拒绝 symlink 与非目录节点）。
 */
async function isRealDirectory(dirPath: string): Promise<boolean> {
  try {
    const st = await fs.lstat(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

/**
 * 确保目录存在、非符号链接且权限收口为 `0o700`（不触碰父级系统目录，避免误拒 macOS `/var -> /private/var`）。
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

/**
 * 以 `O_NOFOLLOW` 和严格字节上限读取 `.processing` 文件，防御运行期软链替换与超大载荷攻击。
 */
async function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
): Promise<{ tooLarge: true } | { tooLarge: false; content: string } | null> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, flags);
    const st = await handle.stat();
    if (!st.isFile()) {
      return null;
    }
    if (st.size > maxBytes) {
      return { tooLarge: true };
    }

    const limit = maxBytes + 1;
    const chunks: Buffer[] = [];
    let totalRead = 0;
    while (totalRead < limit) {
      const remaining = limit - totalRead;
      const chunk = Buffer.allocUnsafe(Math.min(remaining, 16_384));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, totalRead);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      totalRead += bytesRead;
    }
    if (totalRead > maxBytes) {
      return { tooLarge: true };
    }
    return {
      tooLarge: false,
      content: Buffer.concat(chunks, totalRead).toString("utf8"),
    };
  } catch (err) {
    if (isErrnoCode(err, "ENOENT") || isErrnoCode(err, "ELOOP")) {
      return null;
    }
    throw err;
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
  }
}

/**
 * 启动跨插件文件信箱消费端；若信箱路径非法或存在 symlink，仅记录脱敏告警并安全降级，绝不阻断插件启动。
 */
export function startClaimBridge<TResult = unknown>(
  options: ClaimBridgeOptions<TResult>,
): ClaimBridgeHandle {
  const nowFn = options.nowFn ?? (() => new Date());
  const pollIntervalMs = options.pollIntervalMs ?? CLAIM_BRIDGE_DEFAULT_POLL_INTERVAL_MS;
  const staleTtlMs = options.staleTtlMs ?? CLAIM_BRIDGE_DEFAULT_STALE_TTL_MS;
  const cleanupIntervalMs = options.cleanupIntervalMs ?? CLAIM_BRIDGE_DEFAULT_CLEANUP_INTERVAL_MS;
  const debounceMs = options.debounceMs ?? CLAIM_BRIDGE_DEFAULT_DEBOUNCE_MS;
  const maxRequestBytes = options.maxRequestBytes ?? CLAIM_BRIDGE_MAX_REQUEST_BYTES;
  const allowedCallerPlugins = resolveAllowedClaimCallerPlugins(options.allowedCallerPlugins);
  const logger: ClaimBridgeLogger = options.logger ?? {
    warn: (message, err) => {
      if (err !== undefined) {
        console.warn(message, err);
      } else {
        console.warn(message);
      }
    },
  };

  let rootDir = "";
  let requestsDir = "";
  let responsesDir = "";
  try {
    rootDir = resolveClaimBridgeDir(options.bridgeDir);
    if (rootDir.includes("\0")) {
      throw new Error("信箱根目录包含非法空字节");
    }
    requestsDir = path.join(rootDir, "requests");
    responsesDir = path.join(rootDir, "responses");
  } catch (err) {
    logger.warn("[paseo-multi-repo:claim-bridge] 信箱路径非法，已降级禁用:", sanitizeBridgeErrorText(err));
    return {
      rootDir,
      requestsDir,
      responsesDir,
      isRunning: () => false,
      scanOnce: async () => {},
      cleanupStaleFiles: async () => {},
      stop: () => {},
    };
  }

  let running = true;
  let initialized = false;
  let watcher: FSWatcher | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let cleanupTimer: ReturnType<typeof setInterval> | null = null;
  let backgroundScanRunning = false;
  let needsRescan = false;
  let initPromise: Promise<boolean> | null = null;

  const inFlightRequestIds = new Set<string>();
  const inFlightProcessingPaths = new Set<string>();
  const inFlightPromises = new Map<string, Promise<void>>();
  const warnTimestamps = new Map<string, number>();

  const warnThrottled = (key: string, message: string, err?: unknown) => {
    const nowMs = nowFn().getTime();
    const prev = warnTimestamps.get(key) ?? 0;
    if (nowMs - prev < WARN_THROTTLE_MS) return;
    warnTimestamps.set(key, nowMs);
    logger.warn(message, err !== undefined ? sanitizeBridgeErrorText(err) : undefined);
  };

  const closeWatcher = () => {
    if (!watcher) return;
    try {
      watcher.close();
    } catch {
      // 忽略关闭 watcher 时的瞬态异常
    }
    watcher = null;
  };

  const clearAllTimers = () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
  };

  const stop = () => {
    if (!running) return;
    running = false;
    needsRescan = false;
    closeWatcher();
    clearAllTimers();
  };

  const writeResponseAtomic = async (requestId: string, response: ClaimBridgeResponse<TResult>): Promise<void> => {
    if (!CLAIM_REQUEST_ID_REGEX.test(requestId)) return;
    if (!(await isRealDirectory(rootDir)) || !(await isRealDirectory(responsesDir))) {
      warnThrottled("responses-dir-invalid", `[paseo-multi-repo:claim-bridge] 响应目录不可用或为符号链接，拒绝写入: ${responsesDir}`);
      return;
    }

    const resPath = path.resolve(responsesDir, `res-${requestId}.json`);
    if (path.dirname(resPath) !== responsesDir) return;

    // 若目标响应位已存在符号链接，fail-closed 拒绝写入
    try {
      const existing = await fs.lstat(resPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        warnThrottled(`res-symlink:${requestId}`, `[paseo-multi-repo:claim-bridge] 响应文件位存在非普通文件或符号链接，拒绝覆盖: res-${requestId}.json`);
        return;
      }
    } catch (err) {
      if (!isErrnoCode(err, "ENOENT")) {
        warnThrottled(`res-lstat:${requestId}`, `[paseo-multi-repo:claim-bridge] 校验响应文件位失败: res-${requestId}.json`, err);
        return;
      }
    }

    const tmpName = `.tmp-${requestId}-${crypto.randomBytes(6).toString("hex")}`;
    const tmpPath = path.resolve(responsesDir, tmpName);
    if (path.dirname(tmpPath) !== responsesDir) return;

    const payloadBytes = Buffer.from(JSON.stringify(response), "utf8");
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
    let handle: fs.FileHandle | null = null;
    try {
      handle = await fs.open(tmpPath, flags, 0o600);
      await handle.writeFile(payloadBytes);
      await handle.chmod(0o600);
      await handle.close();
      handle = null;
      await fs.rename(tmpPath, resPath);
    } catch (err) {
      if (handle) {
        await handle.close().catch(() => {});
      }
      await fs.unlink(tmpPath).catch(() => {});
      warnThrottled(`res-write:${requestId}`, `[paseo-multi-repo:claim-bridge] 写入响应文件失败: res-${requestId}.json`, err);
    }
  };

  const writeErrorResponse = async (
    requestId: string,
    errorCode: string,
    errorMessage: string,
  ): Promise<void> => {
    await writeResponseAtomic(requestId, {
      version: CLAIM_BRIDGE_PROTOCOL_VERSION,
      requestId,
      completedAt: nowFn().toISOString(),
      ok: false,
      errorCode,
      errorMessage: sanitizeBridgeErrorText(errorMessage),
    });
  };

  const processRequestEntry = async (entryName: string): Promise<void> => {
    if (!running) return;
    const match = CLAIM_REQUEST_FILENAME_REGEX.exec(entryName);
    if (!match) return;
    const requestId = match[1];

    const reqPath = path.resolve(requestsDir, entryName);
    if (path.dirname(reqPath) !== requestsDir) return;
    const processingPath = path.resolve(requestsDir, `${entryName}.processing`);
    if (path.dirname(processingPath) !== requestsDir) return;

    if (inFlightRequestIds.has(requestId)) {
      return;
    }

    let reqStat: Stats;
    try {
      reqStat = await fs.lstat(reqPath);
    } catch (err) {
      if (!isErrnoCode(err, "ENOENT")) {
        warnThrottled(`req-lstat:${entryName}`, `[paseo-multi-repo:claim-bridge] 校验请求文件失败: ${entryName}`, err);
      }
      return;
    }

    if (reqStat.isSymbolicLink()) {
      warnThrottled(`req-symlink:${entryName}`, `[paseo-multi-repo:claim-bridge] 拒绝处理符号链接请求文件: ${entryName}`);
      return;
    }
    if (!reqStat.isFile()) {
      warnThrottled(`req-nonfile:${entryName}`, `[paseo-multi-repo:claim-bridge] 拒绝处理非普通请求文件: ${entryName}`);
      return;
    }

    if (inFlightRequestIds.has(requestId)) {
      return;
    }

    inFlightRequestIds.add(requestId);
    inFlightProcessingPaths.add(processingPath);
    let claimed = false;
    const taskPromise = (async () => {
      try {
        // 原子 rename 抢占单飞，杜绝并发扫描或双实例重复执行
        try {
          await fs.rename(reqPath, processingPath);
          claimed = true;
        } catch (err) {
          if (isErrnoCode(err, "ENOENT")) {
            return;
          }
          warnThrottled(`req-rename:${entryName}`, `[paseo-multi-repo:claim-bridge] 抢占请求文件失败: ${entryName}`, err);
          return;
        }

        const procStat = await fs.lstat(processingPath).catch((err) => {
          if (isErrnoCode(err, "ENOENT")) return null;
          throw err;
        });
        if (!procStat) return;
        if (procStat.isSymbolicLink() || !procStat.isFile()) {
          warnThrottled(`proc-invalid:${entryName}`, `[paseo-multi-repo:claim-bridge] 抢占后检测到非普通文件，拒绝执行: ${entryName}`);
          return;
        }
        if (procStat.size > maxRequestBytes) {
          await writeErrorResponse(requestId, "REQUEST_TOO_LARGE", `请求文件超过 ${maxRequestBytes} 字节限制`);
          return;
        }

        const readResult = await readBoundedRegularFile(processingPath, maxRequestBytes);
        if (!readResult) return;
        if (readResult.tooLarge) {
          await writeErrorResponse(requestId, "REQUEST_TOO_LARGE", `请求文件超过 ${maxRequestBytes} 字节限制`);
          return;
        }

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(readResult.content);
        } catch {
          await writeErrorResponse(requestId, "INVALID_JSON", "请求文件不是合法 JSON");
          return;
        }

        if (typeof parsedJson !== "object" || parsedJson === null || Array.isArray(parsedJson)) {
          await writeErrorResponse(requestId, "INVALID_ENVELOPE", "请求信封必须为 JSON 对象");
          return;
        }

        const envelope = parsedJson as Record<string, unknown>;
        if (envelope.version !== CLAIM_BRIDGE_PROTOCOL_VERSION) {
          await writeErrorResponse(requestId, "UNSUPPORTED_VERSION", "不支持的请求协议版本");
          return;
        }

        if (
          typeof envelope.requestId !== "string" ||
          !CLAIM_REQUEST_ID_REGEX.test(envelope.requestId) ||
          envelope.requestId !== requestId
        ) {
          await writeErrorResponse(requestId, "REQUEST_ID_MISMATCH", "请求 ID 非法或与文件名不一致");
          return;
        }

        if (
          typeof envelope.callerPlugin !== "string" ||
          !CLAIM_BRIDGE_CALLER_PLUGIN_REGEX.test(envelope.callerPlugin) ||
          !allowedCallerPlugins.has(envelope.callerPlugin)
        ) {
          await writeErrorResponse(requestId, "INVALID_CALLER", "不支持的调用方插件标识");
          return;
        }

        if (typeof envelope.createdAt !== "string" || !Number.isFinite(Date.parse(envelope.createdAt))) {
          await writeErrorResponse(requestId, "INVALID_CREATED_AT", "请求创建时间格式非法");
          return;
        }

        if (typeof envelope.expiresAt !== "string" || !Number.isFinite(Date.parse(envelope.expiresAt))) {
          await writeErrorResponse(requestId, "INVALID_EXPIRES_AT", "请求过期时间格式非法");
          return;
        }

        if (Date.parse(envelope.expiresAt) <= nowFn().getTime()) {
          await writeErrorResponse(requestId, "REQUEST_EXPIRED", "请求已过期，拒绝执行");
          return;
        }

        const actionRaw = envelope.action;
        const action = actionRaw === undefined ? "plan" : actionRaw;
        if (action !== "plan" && action !== "query" && action !== "standards" && action !== "manage") {
          await writeErrorResponse(requestId, "INVALID_ACTION", "不支持的桥接动作类型");
          return;
        }

        if (envelope.callerPlugin === CLAIM_BRIDGE_HERMES_ASSISTANT_CALLER) {
          if (action === "standards") {
            if (!options.executeAssistantStandards) {
              await writeErrorResponse(requestId, "UNSUPPORTED_ACTION", "当前消费端未启用逐仓规范取回能力");
              return;
            }
            const validated = AssistantGetRepoStandardsInputSchema.safeParse(envelope.input);
            if (!validated.success) {
              await writeErrorResponse(requestId, "INVALID_INPUT", `请求参数校验失败: ${formatZodIssues(validated.error.issues)}`);
              return;
            }
            if (validated.data.sourceKind !== CLAIM_BRIDGE_HERMES_ASSISTANT_CALLER) {
              await writeErrorResponse(requestId, "CALLER_ORIGIN_MISMATCH", "调用方标识与 sourceKind 不一致");
              return;
            }
            try {
              const result = await options.executeAssistantStandards(validated.data);
              await writeResponseAtomic(requestId, {
                version: CLAIM_BRIDGE_PROTOCOL_VERSION,
                requestId,
                completedAt: nowFn().toISOString(),
                ok: true,
                result: result as TResult,
              });
            } catch (err) {
              const errorCode = err instanceof ClaimBridgeError ? err.code : "EXECUTION_FAILED";
              await writeErrorResponse(requestId, errorCode, sanitizeBridgeErrorText(err));
            }
            return;
          }

          if (action === "manage") {
            if (!options.executeAssistantManage) {
              await writeErrorResponse(requestId, "UNSUPPORTED_ACTION", "当前消费端未启用受控项目管理能力");
              return;
            }
            const validated = AssistantManageProjectInputSchema.safeParse(envelope.input);
            if (!validated.success) {
              await writeErrorResponse(requestId, "INVALID_INPUT", `请求参数校验失败: ${formatZodIssues(validated.error.issues)}`);
              return;
            }
            if (validated.data.sourceKind !== CLAIM_BRIDGE_HERMES_ASSISTANT_CALLER) {
              await writeErrorResponse(requestId, "CALLER_ORIGIN_MISMATCH", "调用方标识与 sourceKind 不一致");
              return;
            }
            try {
              const result = await options.executeAssistantManage(validated.data);
              await writeResponseAtomic(requestId, {
                version: CLAIM_BRIDGE_PROTOCOL_VERSION,
                requestId,
                completedAt: nowFn().toISOString(),
                ok: true,
                result: result as TResult,
              });
            } catch (err) {
              const errorCode = err instanceof ClaimBridgeError ? err.code : "EXECUTION_FAILED";
              await writeErrorResponse(requestId, errorCode, sanitizeBridgeErrorText(err));
            }
            return;
          }

          if (action === "query") {
            if (!options.executeAssistantQuery) {
              await writeErrorResponse(requestId, "UNSUPPORTED_ACTION", "当前消费端未启用助理工作区查询能力");
              return;
            }
            const validatedQuery = AssistantQueryWorkspaceInputSchema.safeParse(envelope.input);
            if (!validatedQuery.success) {
              const detail = formatZodIssues(validatedQuery.error.issues);
              await writeErrorResponse(requestId, "INVALID_INPUT", `请求参数校验失败: ${detail}`);
              return;
            }
            if (validatedQuery.data.sourceKind !== CLAIM_BRIDGE_HERMES_ASSISTANT_CALLER) {
              await writeErrorResponse(requestId, "CALLER_ORIGIN_MISMATCH", "调用方标识与查询 sourceKind 不一致");
              return;
            }
            try {
              const result = await options.executeAssistantQuery(validatedQuery.data);
              await writeResponseAtomic(requestId, {
                version: CLAIM_BRIDGE_PROTOCOL_VERSION,
                requestId,
                completedAt: nowFn().toISOString(),
                ok: true,
                result: result as TResult,
              });
            } catch (err) {
              const errorCode = err instanceof ClaimBridgeError ? err.code : "EXECUTION_FAILED";
              await writeErrorResponse(requestId, errorCode, sanitizeBridgeErrorText(err));
            }
            return;
          }

          if (!options.executeAssistantPlan) {
            await writeErrorResponse(requestId, "UNSUPPORTED_ACTION", "当前消费端未启用助理受限规划能力");
            return;
          }
          const validatedAssistantPlan = AssistantPlanWorkspaceInputSchema.safeParse(envelope.input);
          if (!validatedAssistantPlan.success) {
            const detail = formatZodIssues(validatedAssistantPlan.error.issues);
            await writeErrorResponse(requestId, "INVALID_INPUT", `请求参数校验失败: ${detail}`);
            return;
          }
          if (validatedAssistantPlan.data.origin.sourceKind !== CLAIM_BRIDGE_HERMES_ASSISTANT_CALLER) {
            await writeErrorResponse(requestId, "CALLER_ORIGIN_MISMATCH", "调用方标识与 origin.sourceKind 不一致");
            return;
          }
          try {
            const result = await options.executeAssistantPlan(validatedAssistantPlan.data);
            await writeResponseAtomic(requestId, {
              version: CLAIM_BRIDGE_PROTOCOL_VERSION,
              requestId,
              completedAt: nowFn().toISOString(),
              ok: true,
              result: result as TResult,
            });
          } catch (err) {
            const errorCode = err instanceof ClaimBridgeError ? err.code : "EXECUTION_FAILED";
            await writeErrorResponse(requestId, errorCode, sanitizeBridgeErrorText(err));
          }
          return;
        }

        if (action !== "plan") {
          await writeErrorResponse(requestId, "INVALID_ACTION", "该调用方仅允许发起规划动作");
          return;
        }

        if (
          envelope.input &&
          typeof envelope.input === "object" &&
          "assistantOrigin" in envelope.input &&
          (envelope.input as Record<string, unknown>).assistantOrigin !== undefined
        ) {
          await writeErrorResponse(
            requestId,
            "ASSISTANT_ORIGIN_FORBIDDEN",
            "旧非助理规划桥接入口禁止携带 assistantOrigin，请改用助理专用入口 assistant_plan",
          );
          return;
        }

        const validatedInput = StartAiSessionPlanningInputSchema.safeParse(envelope.input);
        if (!validatedInput.success) {
          const detail = formatZodIssues(validatedInput.error.issues);
          await writeErrorResponse(requestId, "INVALID_INPUT", `请求参数校验失败: ${detail}`);
          return;
        }

        try {
          const result = await options.execute(validatedInput.data);
          await writeResponseAtomic(requestId, {
            version: CLAIM_BRIDGE_PROTOCOL_VERSION,
            requestId,
            completedAt: nowFn().toISOString(),
            ok: true,
            result,
          });
        } catch (err) {
          const errorCode = err instanceof ClaimBridgeError ? err.code : "EXECUTION_FAILED";
          await writeErrorResponse(requestId, errorCode, sanitizeBridgeErrorText(err));
        }
      } finally {
        if (claimed) {
          await fs.unlink(processingPath).catch(() => {});
        }
        inFlightProcessingPaths.delete(processingPath);
        inFlightRequestIds.delete(requestId);
        inFlightPromises.delete(requestId);
      }
    })();
    inFlightPromises.set(requestId, taskPromise);
    await taskPromise;
  };

  const ensureInitialized = (): Promise<boolean> => {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      try {
        const rootOk = await ensureSafeDirectory(rootDir);
        if (!rootOk) {
          logger.warn(`[paseo-multi-repo:claim-bridge] 信箱根目录非普通目录或为符号链接，已降级禁用: ${rootDir}`);
          stop();
          return false;
        }
        const reqOk = await ensureSafeDirectory(requestsDir);
        if (!reqOk) {
          logger.warn(`[paseo-multi-repo:claim-bridge] 请求目录非普通目录或为符号链接，已降级禁用: ${requestsDir}`);
          stop();
          return false;
        }
        const resOk = await ensureSafeDirectory(responsesDir);
        if (!resOk) {
          logger.warn(`[paseo-multi-repo:claim-bridge] 响应目录非普通目录或为符号链接，已降级禁用: ${responsesDir}`);
          stop();
          return false;
        }
        if (!running) return false;
        initialized = true;
        return true;
      } catch (err) {
        logger.warn("[paseo-multi-repo:claim-bridge] 初始化信箱目录失败，已降级禁用:", sanitizeBridgeErrorText(err));
        stop();
        return false;
      }
    })();
    return initPromise;
  };

  const scanOnce = async (): Promise<void> => {
    if (!running) return;
    if (!initialized) {
      const ok = await ensureInitialized();
      if (!ok || !running) return;
    }
    if (
      !(await isRealDirectory(rootDir)) ||
      !(await isRealDirectory(requestsDir)) ||
      !(await isRealDirectory(responsesDir))
    ) {
      warnThrottled("bridge-dir-invalid", `[paseo-multi-repo:claim-bridge] 信箱目录缺失或被替换为符号链接，跳过扫描: ${rootDir}`);
      return;
    }

    let entries: string[];
    try {
      entries = await fs.readdir(requestsDir);
    } catch (err) {
      warnThrottled("requests-readdir", `[paseo-multi-repo:claim-bridge] 读取请求目录失败: ${requestsDir}`, err);
      return;
    }

    for (const entryName of entries) {
      if (!running) break;
      await processRequestEntry(entryName);
    }
    if (inFlightPromises.size > 0) {
      await Promise.allSettled(Array.from(inFlightPromises.values()));
    }
  };

  const cleanupStaleFiles = async (): Promise<void> => {
    if (!initialized) {
      const ok = await ensureInitialized();
      if (!ok) return;
    }
    if (!(await isRealDirectory(rootDir))) return;

    const nowMs = nowFn().getTime();

    if (await isRealDirectory(responsesDir)) {
      const entries = await fs.readdir(responsesDir).catch(() => [] as string[]);
      for (const entryName of entries) {
        if (!CLAIM_RESPONSE_FILENAME_REGEX.test(entryName) && !entryName.startsWith(".tmp-")) {
          continue;
        }
        const filePath = path.resolve(responsesDir, entryName);
        if (path.dirname(filePath) !== responsesDir) continue;
        try {
          const st = await fs.lstat(filePath);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          if (nowMs - st.mtimeMs > staleTtlMs) {
            await fs.unlink(filePath).catch(() => {});
          }
        } catch {
          // 忽略并发已被移除的文件
        }
      }
    }

    if (await isRealDirectory(requestsDir)) {
      const entries = await fs.readdir(requestsDir).catch(() => [] as string[]);
      for (const entryName of entries) {
        if (!CLAIM_PROCESSING_FILENAME_REGEX.test(entryName) && !entryName.startsWith(".tmp-")) {
          continue;
        }
        const filePath = path.resolve(requestsDir, entryName);
        if (path.dirname(filePath) !== requestsDir) continue;
        if (inFlightProcessingPaths.has(filePath)) continue;
        try {
          const st = await fs.lstat(filePath);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          if (nowMs - st.mtimeMs > staleTtlMs) {
            await fs.unlink(filePath).catch(() => {});
          }
        } catch {
          // 忽略并发已被移除的文件
        }
      }
    }
  };

  const runBackgroundScan = () => {
    if (!running) return;
    if (backgroundScanRunning) {
      needsRescan = true;
      return;
    }
    backgroundScanRunning = true;
    void scanOnce()
      .catch((err) => {
        warnThrottled("bg-scan", "[paseo-multi-repo:claim-bridge] 后台扫描请求异常:", err);
      })
      .finally(() => {
        backgroundScanRunning = false;
        if (needsRescan && running) {
          needsRescan = false;
          runBackgroundScan();
        }
      });
  };

  const scheduleDebouncedScan = () => {
    if (!running || debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      runBackgroundScan();
    }, debounceMs);
    debounceTimer.unref?.();
  };

  // 异步完成目录初始化后挂载 fs.watch + 周期扫描 + 陈旧文件清理；初始化失败时自动降级停止
  void ensureInitialized().then((ok) => {
    if (!ok || !running) return;

    try {
      watcher = fsWatch(requestsDir, { persistent: false }, () => {
        scheduleDebouncedScan();
      });
      watcher.on("error", (err) => {
        warnThrottled("watcher-error", "[paseo-multi-repo:claim-bridge] 文件监听异常，降级为定时轮询:", err);
        closeWatcher();
      });
    } catch (err) {
      warnThrottled("watcher-init", "[paseo-multi-repo:claim-bridge] 启动文件监听失败，降级为定时轮询:", err);
    }

    pollTimer = setInterval(() => {
      runBackgroundScan();
    }, pollIntervalMs);
    pollTimer.unref?.();

    cleanupTimer = setInterval(() => {
      if (!running) return;
      void cleanupStaleFiles().catch((err) => {
        warnThrottled("cleanup", "[paseo-multi-repo:claim-bridge] 清理陈旧信箱文件异常:", err);
      });
    }, cleanupIntervalMs);
    cleanupTimer.unref?.();

    runBackgroundScan();
    void cleanupStaleFiles().catch(() => {});
  });

  return {
    rootDir,
    requestsDir,
    responsesDir,
    isRunning: () => running,
    scanOnce,
    cleanupStaleFiles,
    stop,
  };
}
