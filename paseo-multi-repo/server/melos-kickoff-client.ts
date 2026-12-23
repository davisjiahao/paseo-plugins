import crypto from "node:crypto";
import { constants as fsConstants, watch as fsWatch, type FSWatcher, type Stats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CreateParentForKickoffInputSchema,
  CreateParentForKickoffResultSchema,
  RecommendMelosProjectInputSchema,
  RecommendMelosProjectResultSchema,
  type CreateParentForKickoffInput,
  type CreateParentForKickoffResult,
  type RecommendMelosProjectInput,
  type RecommendMelosProjectOutput,
} from "../shared/schema";
import { expandHomeDir } from "./git-exec";
import { redactSecrets } from "./handoff-bridge";
import { sanitizeRecord, sanitizeSecrets } from "./secret-sanitizer";

/**
 * Contract-2：`melos-kickoff-bridge` 原子文件信箱调用端。
 * 复用与 `claim-bridge.ts` 同等安全护栏：
 * - 环境变量 `MELOS_HUB_KICKOFF_BRIDGE_DIR` 覆盖，默认 `~/.paseo/plugin-data/melos-hub/kickoff-bridge/{requests,responses}`
 * - 目录安全 `lstat` 拒 symlink + `0o700`
 * - 请求文件 `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW` `0o600` tmp -> `rename`
 * - 响应文件 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` 限长读取（<= 262_144 字节）
 * - 读后删除 `res-*`、超时删除 `req-*`、统一脱敏错误文本
 */
export const MELOS_KICKOFF_BRIDGE_ENV_VAR = "MELOS_HUB_KICKOFF_BRIDGE_DIR" as const;
export const KICKOFF_BRIDGE_PROTOCOL_VERSION = 1 as const;
export const KICKOFF_BRIDGE_CALLER_PLUGIN = "paseo-multi-repo" as const;
export const KICKOFF_REQUEST_ID_REGEX = /^[A-Za-z0-9_-]{8,64}$/;
export const KICKOFF_MAX_REQUEST_BYTES = 65_536;
export const KICKOFF_MAX_RESPONSE_BYTES = 262_144;
export const KICKOFF_DEFAULT_POLL_INTERVAL_MS = 250;
export const KICKOFF_DEFAULT_TIMEOUT_MS = 20_000;

const MAILBOX_DIR_MODE = 0o700;
const MAILBOX_FILE_MODE = 0o600;
const O_NOFOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK_FLAG = fsConstants.O_NONBLOCK ?? 0;

export type KickoffBridgeAction = "recommend_project" | "create_parent_for_kickoff";

export interface KickoffBridgeRequestEnvelope<TInput = unknown> {
  version: 1;
  requestId: string;
  callerPlugin: "paseo-multi-repo";
  createdAt: string;
  expiresAt: string;
  action: KickoffBridgeAction;
  input: TInput;
}

export interface MelosKickoffClientOptions {
  bridgeDir?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  requestId?: string;
  nowMs?: () => number;
}

export interface MelosKickoffClient {
  recommendMelosProject(
    input: RecommendMelosProjectInput,
    options?: MelosKickoffClientOptions,
  ): Promise<RecommendMelosProjectOutput>;
  createParentForKickoff(
    input: CreateParentForKickoffInput,
    options?: MelosKickoffClientOptions,
  ): Promise<CreateParentForKickoffResult>;
}

/**
 * 结构化 Melos 开工建单桥接错误，保留可机读错误码与可用性标记。
 */
export class MelosKickoffError extends Error {
  readonly code: string;
  readonly unavailable: boolean;
  readonly upstreamCode?: string;

  constructor(code: string, message: string, options?: { unavailable?: boolean; upstreamCode?: string }) {
    const cleanMsg = sanitizeKickoffErrorText(message);
    const prefixed = cleanMsg.startsWith(`[${code}]`) ? cleanMsg : `[${code}] ${cleanMsg}`;
    super(prefixed);
    this.name = "MelosKickoffError";
    this.code = code;
    this.unavailable = options?.unavailable === true;
    this.upstreamCode = options?.upstreamCode;
  }
}

/**
 * 解析 `melos-kickoff-bridge` 信箱根目录：优先取显式参数或环境变量 `MELOS_HUB_KICKOFF_BRIDGE_DIR`，缺省落到 plugin-data 目录。
 */
export function resolveMelosKickoffBridgeDir(explicitDir?: string): string {
  const raw = explicitDir ?? process.env[MELOS_KICKOFF_BRIDGE_ENV_VAR];
  const trimmed = raw?.trim();
  if (trimmed) {
    const resolved = path.resolve(expandHomeDir(trimmed));
    if (resolved.includes("\0")) {
      throw new Error("信箱目录包含非法空字节");
    }
    return resolved;
  }
  return path.join(os.homedir(), ".paseo", "plugin-data", "melos-hub", "kickoff-bridge");
}

/**
 * 统一脱敏桥接错误文本：移除密钥、Bearer/token、本地用户目录路径与 `awt_*` 令牌。
 */
export function sanitizeKickoffErrorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "未知错误");
  return (
    redactSecrets(sanitizeSecrets(raw))
      // 跳过已脱敏占位符 [REDACTED]，避免双端或二次脱敏产出 /Users/[REDACTED]]]
      .replace(
        /(^|[^A-Za-z0-9_])(\/(?:Users|home)\/)(?!\[REDACTED\](?:[/\\:\s"'`,;)\]]|$))(?:\[REDACTED\][^/\\:\s"'`,;)\]]+|[^/\\:\s"'`,;)\]]+)/g,
        "$1$2[REDACTED]",
      )
      .replace(
        /(\b[A-Za-z]:(?:\\+|\/)Users(?:\\+|\/))(?!\[REDACTED\](?:[/\\:\s"'`,;)\]]|$))(?:\[REDACTED\][^/\\:\s"'`,;)\]]+|[^/\\:\s"'`,;)\]]+)/gi,
        "$1[REDACTED]",
      )
      .replace(/\bawt_[A-Za-z0-9._~+/=-]{4,}/g, "[REDACTED]")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 800) || "未知错误"
  );
}

function sanitizeErrorCode(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = sanitizeKickoffErrorText(raw)
    .replace(/[^A-Za-z0-9_.-]/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return Boolean(err) && typeof err === "object" && (err as NodeJS.ErrnoException).code === code;
}

function generateRequestId(): string {
  return crypto.randomBytes(12).toString("hex");
}

/**
 * 确保目录存在、非符号链接且权限收口为 `0o700`。
 */
async function ensureSafeMailboxDir(dirPath: string): Promise<void> {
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
      throw Object.assign(new Error("Melos 信箱目录不安全（检测到符号链接或非目录）"), {
        code: "MELOS_KICKOFF_UNSAFE_PATH",
      });
    }
  } else {
    await fs.mkdir(dirPath, { recursive: true, mode: MAILBOX_DIR_MODE });
    const created = await fs.lstat(dirPath);
    if (created.isSymbolicLink() || !created.isDirectory()) {
      throw Object.assign(new Error("新建 Melos 信箱目录不安全（检测到符号链接或非目录）"), {
        code: "MELOS_KICKOFF_UNSAFE_PATH",
      });
    }
  }

  await fs.chmod(dirPath, MAILBOX_DIR_MODE);
}

async function safeUnlinkRegularFile(filePath: string): Promise<void> {
  try {
    const st = await fs.lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return;
    await fs.unlink(filePath);
  } catch {
    // 清理失败不覆盖主流程结果
  }
}

async function writeRequestAtomically(params: {
  requestsDir: string;
  requestId: string;
  serialized: string;
}): Promise<string> {
  const { requestsDir, requestId, serialized } = params;
  const reqPath = path.resolve(requestsDir, `req-${requestId}.json`);
  if (path.dirname(reqPath) !== requestsDir) {
    throw Object.assign(new Error("请求文件路径越界"), { code: "MELOS_KICKOFF_UNSAFE_PATH" });
  }
  const tmpPath = path.resolve(requestsDir, `.tmp-${requestId}-${crypto.randomBytes(6).toString("hex")}`);
  if (path.dirname(tmpPath) !== requestsDir) {
    throw Object.assign(new Error("临时请求文件路径越界"), { code: "MELOS_KICKOFF_UNSAFE_PATH" });
  }

  let handle: fs.FileHandle | null = null;
  try {
    const flags =
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      fsConstants.O_WRONLY |
      O_NOFOLLOW_FLAG;
    handle = await fs.open(tmpPath, flags, MAILBOX_FILE_MODE);
    await handle.writeFile(serialized, "utf8");
    await handle.chmod(MAILBOX_FILE_MODE);
    await handle.close();
    handle = null;

    // rename 前复核请求目录未被替换为 symlink
    const dirStat = await fs.lstat(requestsDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw Object.assign(new Error("Melos 信箱请求目录不安全"), {
        code: "MELOS_KICKOFF_UNSAFE_PATH",
      });
    }
    await fs.rename(tmpPath, reqPath);
    return reqPath;
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await safeUnlinkRegularFile(tmpPath);
    throw err;
  }
}

async function readResponseSafely(
  resPath: string,
): Promise<
  | { status: "missing" }
  | { status: "error"; errorCode: string; errorMessage: string }
  | { status: "ready"; rawText: string }
> {
  let st: Stats;
  try {
    st = await fs.lstat(resPath);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) {
      return { status: "missing" };
    }
    return {
      status: "error",
      errorCode: "MELOS_KICKOFF_IO_ERROR",
      errorMessage: sanitizeKickoffErrorText(err),
    };
  }

  // 严格拒绝符号链接与非普通文件（防止 symlink 跟踪或 FIFO 阻塞）
  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      status: "error",
      errorCode: "MELOS_KICKOFF_UNSAFE_RESPONSE",
      errorMessage: "Melos 桥接响应文件不安全（检测到符号链接或非普通文件），已拒绝读取",
    };
  }
  if (st.size > KICKOFF_MAX_RESPONSE_BYTES) {
    return {
      status: "error",
      errorCode: "MELOS_KICKOFF_RESPONSE_TOO_LARGE",
      errorMessage: `Melos 桥接响应超过 ${KICKOFF_MAX_RESPONSE_BYTES} 字节上限，已拒绝读取`,
    };
  }

  let handle: fs.FileHandle | null = null;
  try {
    const flags = fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG;
    handle = await fs.open(resPath, flags);
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      return {
        status: "error",
        errorCode: "MELOS_KICKOFF_UNSAFE_RESPONSE",
        errorMessage: "Melos 桥接响应句柄不是普通文件，已拒绝读取",
      };
    }
    if (fdStat.size > KICKOFF_MAX_RESPONSE_BYTES) {
      return {
        status: "error",
        errorCode: "MELOS_KICKOFF_RESPONSE_TOO_LARGE",
        errorMessage: `Melos 桥接响应超过 ${KICKOFF_MAX_RESPONSE_BYTES} 字节上限，已拒绝读取`,
      };
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const maxAllowed = KICKOFF_MAX_RESPONSE_BYTES + 1;
    const scratch = Buffer.allocUnsafe(16 * 1024);
    while (totalBytes < maxAllowed) {
      const toRead = Math.min(scratch.length, maxAllowed - totalBytes);
      const { bytesRead } = await handle.read(scratch, 0, toRead, null);
      if (bytesRead <= 0) break;
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
      totalBytes += bytesRead;
    }
    if (totalBytes > KICKOFF_MAX_RESPONSE_BYTES) {
      return {
        status: "error",
        errorCode: "MELOS_KICKOFF_RESPONSE_TOO_LARGE",
        errorMessage: `Melos 桥接响应超过 ${KICKOFF_MAX_RESPONSE_BYTES} 字节上限，已拒绝读取`,
      };
    }
    return {
      status: "ready",
      rawText: Buffer.concat(chunks, totalBytes).toString("utf8"),
    };
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) {
      return { status: "missing" };
    }
    if (isErrnoCode(err, "ELOOP")) {
      return {
        status: "error",
        errorCode: "MELOS_KICKOFF_UNSAFE_RESPONSE",
        errorMessage: "Melos 桥接响应文件为符号链接，已拒绝读取",
      };
    }
    return {
      status: "error",
      errorCode: "MELOS_KICKOFF_IO_ERROR",
      errorMessage: sanitizeKickoffErrorText(err),
    };
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
  }
}

type RawBridgeOutcome =
  | { ok: true; result: unknown }
  | { ok: false; unavailable: boolean; errorCode: string; errorMessage: string; upstreamCode?: string };

function parseRawEnvelope(rawText: string, expectedRequestId: string): RawBridgeOutcome {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      unavailable: false,
      errorCode: "MELOS_KICKOFF_INVALID_RESPONSE",
      errorMessage: "Melos 桥接响应不是合法 JSON",
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      unavailable: false,
      errorCode: "MELOS_KICKOFF_INVALID_RESPONSE",
      errorMessage: "Melos 桥接响应必须为 JSON 对象",
    };
  }

  const env = parsed as Record<string, unknown>;
  if (env.version !== KICKOFF_BRIDGE_PROTOCOL_VERSION || env.requestId !== expectedRequestId) {
    return {
      ok: false,
      unavailable: false,
      errorCode: "MELOS_KICKOFF_INVALID_RESPONSE",
      errorMessage: "Melos 桥接响应协议版本或 requestId 不匹配",
    };
  }

  if (env.ok === true) {
    return { ok: true, result: env.result };
  }
  if (env.ok === false) {
    const upstreamCode = sanitizeErrorCode(env.errorCode, "MELOS_KICKOFF_CREATE_FAILED");
    return {
      ok: false,
      unavailable: upstreamCode === "MELOS_KICKOFF_UNAVAILABLE" || upstreamCode === "PASEO_NOT_READY",
      errorCode: upstreamCode,
      upstreamCode,
      errorMessage: sanitizeKickoffErrorText(env.errorMessage ?? "Melos 桥接执行失败"),
    };
  }

  return {
    ok: false,
    unavailable: false,
    errorCode: "MELOS_KICKOFF_INVALID_RESPONSE",
    errorMessage: "Melos 桥接响应缺少布尔字段 ok",
  };
}

/**
 * 底层原子信箱往返：发 `req-<id>.json` 并等待 `res-<id>.json`，读后删 `res-*`，超时删 `req-*`。
 */
async function sendKickoffBridgeRequest<TInput>(
  action: KickoffBridgeAction,
  sanitizedInput: TInput,
  options: MelosKickoffClientOptions = {},
): Promise<RawBridgeOutcome> {
  const requestId = options.requestId ?? generateRequestId();
  if (!KICKOFF_REQUEST_ID_REGEX.test(requestId)) {
    return {
      ok: false,
      unavailable: false,
      errorCode: "MELOS_KICKOFF_INVALID_INPUT",
      errorMessage: "Melos 桥接 requestId 格式非法",
    };
  }

  const nowMs = options.nowMs ?? Date.now;
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : KICKOFF_DEFAULT_TIMEOUT_MS;
  const pollIntervalMs =
    typeof options.pollIntervalMs === "number" &&
    Number.isFinite(options.pollIntervalMs) &&
    options.pollIntervalMs >= 10
      ? Math.floor(options.pollIntervalMs)
      : KICKOFF_DEFAULT_POLL_INTERVAL_MS;

  const createdAtMs = nowMs();
  const envelope: KickoffBridgeRequestEnvelope<TInput> = {
    version: KICKOFF_BRIDGE_PROTOCOL_VERSION,
    requestId,
    callerPlugin: KICKOFF_BRIDGE_CALLER_PLUGIN,
    createdAt: new Date(createdAtMs).toISOString(),
    expiresAt: new Date(createdAtMs + timeoutMs).toISOString(),
    action,
    input: sanitizedInput,
  };

  const serialized = JSON.stringify(envelope);
  if (Buffer.byteLength(serialized, "utf8") > KICKOFF_MAX_REQUEST_BYTES) {
    return {
      ok: false,
      unavailable: false,
      errorCode: "MELOS_KICKOFF_REQUEST_TOO_LARGE",
      errorMessage: `Melos 桥接请求体超过 ${KICKOFF_MAX_REQUEST_BYTES} 字节上限`,
    };
  }

  let bridgeDir: string;
  try {
    bridgeDir = resolveMelosKickoffBridgeDir(options.bridgeDir);
  } catch (err) {
    return {
      ok: false,
      unavailable: true,
      errorCode: "MELOS_KICKOFF_UNSAFE_PATH",
      errorMessage: sanitizeKickoffErrorText(err),
    };
  }
  const requestsDir = path.join(bridgeDir, "requests");
  const responsesDir = path.join(bridgeDir, "responses");
  const resFileName = `res-${requestId}.json`;
  const resPath = path.resolve(responsesDir, resFileName);
  if (path.dirname(resPath) !== responsesDir) {
    return {
      ok: false,
      unavailable: false,
      errorCode: "MELOS_KICKOFF_UNSAFE_PATH",
      errorMessage: "Melos 桥接响应路径越界",
    };
  }

  try {
    await ensureSafeMailboxDir(bridgeDir);
    await ensureSafeMailboxDir(requestsDir);
    await ensureSafeMailboxDir(responsesDir);
  } catch (err) {
    return {
      ok: false,
      unavailable: !isErrnoCode(err, "MELOS_KICKOFF_UNSAFE_PATH"),
      errorCode: isErrnoCode(err, "MELOS_KICKOFF_UNSAFE_PATH")
        ? "MELOS_KICKOFF_UNSAFE_PATH"
        : "MELOS_KICKOFF_IO_ERROR",
      errorMessage: sanitizeKickoffErrorText(err),
    };
  }

  let reqPath: string;
  try {
    reqPath = await writeRequestAtomically({ requestsDir, requestId, serialized });
  } catch (err) {
    return {
      ok: false,
      unavailable: false,
      errorCode: isErrnoCode(err, "MELOS_KICKOFF_UNSAFE_PATH")
        ? "MELOS_KICKOFF_UNSAFE_PATH"
        : "MELOS_KICKOFF_IO_ERROR",
      errorMessage: sanitizeKickoffErrorText(err),
    };
  }

  return await new Promise<RawBridgeOutcome>((resolve) => {
    let settled = false;
    let checking = false;
    let watcher: FSWatcher | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // 忽略 watcher 关闭瞬态异常
        }
        watcher = null;
      }
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
    };

    const finish = (outcome: RawBridgeOutcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const checkOnce = async () => {
      if (settled || checking) return;
      checking = true;
      try {
        const dirStat = await fs.lstat(responsesDir);
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
          finish({
            ok: false,
            unavailable: false,
            errorCode: "MELOS_KICKOFF_UNSAFE_PATH",
            errorMessage: "Melos 桥接响应目录不安全（检测到符号链接或非目录），已拒绝读取",
          });
          return;
        }

        const readRes = await readResponseSafely(resPath);
        if (settled || readRes.status === "missing") return;
        if (readRes.status === "error") {
          finish({
            ok: false,
            unavailable: false,
            errorCode: readRes.errorCode,
            errorMessage: readRes.errorMessage,
          });
          return;
        }

        const parsed = parseRawEnvelope(readRes.rawText, requestId);
        if (settled) return;
        settled = true;
        cleanup();
        try {
          // 读后清理合法/普通响应文件（symlink 与超限文件已在上方拦截，绝不触碰目标）
          await safeUnlinkRegularFile(resPath);
        } finally {
          resolve(parsed);
        }
      } catch (err) {
        if (!settled) {
          finish({
            ok: false,
            unavailable: false,
            errorCode: "MELOS_KICKOFF_IO_ERROR",
            errorMessage: sanitizeKickoffErrorText(err),
          });
        }
      } finally {
        checking = false;
      }
    };

    try {
      watcher = fsWatch(responsesDir, { persistent: false }, (_eventType, filename) => {
        if (settled) return;
        if (!filename || filename.toString() === resFileName) {
          void checkOnce();
        }
      });
      watcher.on("error", () => {
        // watcher 异常时回退定时轮询
      });
    } catch {
      // 文件系统不支持 watch 时回退定时轮询
    }

    pollTimer = setInterval(() => {
      void checkOnce();
    }, pollIntervalMs);

    timeoutTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      void safeUnlinkRegularFile(reqPath).finally(() => {
        resolve({
          ok: false,
          unavailable: true,
          errorCode: "MELOS_KICKOFF_UNAVAILABLE",
          errorMessage: "未检测到运行中的 melos-hub 服务或请求超时，可稍后重试或关闭建单开关继续开工",
        });
      });
    }, timeoutMs);

    void checkOnce();
  });
}

/**
 * 推荐匹配当前代码仓的 Melos 项目（fail-open 友好：melos-hub 离线/超时/异常时返回 `available: false` 而不阻断开工）。
 */
export async function recommendMelosProject(
  rawInput: RecommendMelosProjectInput,
  options: MelosKickoffClientOptions = {},
): Promise<RecommendMelosProjectOutput> {
  const sanitizedInput = sanitizeRecord(rawInput ?? {});
  const parsedInput = RecommendMelosProjectInputSchema.safeParse(sanitizedInput);
  if (!parsedInput.success) {
    return {
      available: false,
      recommendedProjectAlias: null,
      confidence: "none",
      matchedRepos: [],
      availableProjects: [],
      reason: sanitizeKickoffErrorText(parsedInput.error.issues[0]?.message ?? "推荐项目请求参数非法"),
    };
  }

  const outcome = await sendKickoffBridgeRequest("recommend_project", parsedInput.data, options);
  if (!outcome.ok) {
    return {
      available: false,
      recommendedProjectAlias: null,
      confidence: "none",
      matchedRepos: [],
      availableProjects: [],
      reason: outcome.errorMessage,
    };
  }

  const parsedResult = RecommendMelosProjectResultSchema.safeParse(outcome.result);
  if (!parsedResult.success) {
    return {
      available: false,
      recommendedProjectAlias: null,
      confidence: "none",
      matchedRepos: [],
      availableProjects: [],
      reason: "Melos 项目推荐响应格式不符合契约",
    };
  }

  return {
    available: true,
    ...parsedResult.data,
    ...(parsedResult.data.reason ? { reason: sanitizeKickoffErrorText(parsedResult.data.reason) } : {}),
  };
}

/**
 * 原子开工创建单个 Melos 父单（严格校验返回字段，失败抛出带结构化错误码的 `MelosKickoffError`）。
 */
export async function createParentForKickoff(
  rawInput: CreateParentForKickoffInput,
  options: MelosKickoffClientOptions = {},
): Promise<CreateParentForKickoffResult> {
  const sanitizedInput = sanitizeRecord(rawInput);
  const parsedInput = CreateParentForKickoffInputSchema.safeParse(sanitizedInput);
  if (!parsedInput.success) {
    throw new MelosKickoffError(
      "MELOS_KICKOFF_INVALID_INPUT",
      parsedInput.error.issues[0]?.message ?? "创建 Melos 父单参数校验失败",
    );
  }

  const outcome = await sendKickoffBridgeRequest("create_parent_for_kickoff", parsedInput.data, options);
  if (!outcome.ok) {
    if (outcome.unavailable || outcome.errorCode === "MELOS_KICKOFF_UNAVAILABLE") {
      throw new MelosKickoffError("MELOS_KICKOFF_UNAVAILABLE", outcome.errorMessage, {
        unavailable: true,
        upstreamCode: outcome.upstreamCode,
      });
    }
    const mappedCode =
      outcome.errorCode.startsWith("MELOS_KICKOFF_")
        ? outcome.errorCode
        : "MELOS_KICKOFF_CREATE_FAILED";
    const detail =
      outcome.upstreamCode && mappedCode === "MELOS_KICKOFF_CREATE_FAILED"
        ? `${outcome.upstreamCode}: ${outcome.errorMessage}`
        : outcome.errorMessage;
    throw new MelosKickoffError(mappedCode, detail, {
      unavailable: false,
      upstreamCode: outcome.upstreamCode,
    });
  }

  const parsedResult = CreateParentForKickoffResultSchema.safeParse(outcome.result);
  if (!parsedResult.success) {
    throw new MelosKickoffError(
      "MELOS_KICKOFF_CREATE_FAILED",
      "Melos 创建父单响应缺少必要字段或格式非法",
    );
  }
  if (parsedResult.data.workspaceId !== parsedInput.data.workspaceId) {
    throw new MelosKickoffError(
      "MELOS_KICKOFF_CREATE_FAILED",
      "Melos 创建父单响应 workspaceId 与请求不一致，已拒绝绑定",
    );
  }

  return {
    ...parsedResult.data,
    ...(parsedResult.data.warning
      ? { warning: sanitizeKickoffErrorText(parsedResult.data.warning) }
      : {}),
  };
}

export const defaultMelosKickoffClient: MelosKickoffClient = {
  recommendMelosProject,
  createParentForKickoff,
};
