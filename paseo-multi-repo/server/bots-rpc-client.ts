import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DaemonRpcError } from "paseo-rpc-client";
import { createHostClient } from "paseo-rpc-client/node";
import { z } from "zod";
import type {
  BotSessionFallbackReason,
  CreateBotSessionInput,
  CreateBotSessionOutput,
} from "../shared/bots-teams";
import { DAILY_CATEGORY_META_KEY, TASK_TRACK_META_KEY } from "../shared/sidebar-task-flow";
import { readBotModelOverride, type BotsTeamsStoreOptions } from "./bots-teams-store";
import { redactSecrets } from "./handoff-bridge";

const PASEO_BOTS_PLUGIN_ID = "paseo-bots";
const PASEO_BOTS_CREATE_CHAT_METHOD = "bots.create-chat";
const DEFAULT_LOOPBACK_LISTEN = "127.0.0.1:6767";
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const MAX_DETAIL_CHARS = 400;
const MAX_ERROR_CHARS = 500;
const WINDOWS_NAMED_PIPE_PREFIX = "\\\\.\\pipe\\";
const PLUGIN_RPC_INVOKE_REQUEST_TYPE = "plugin.rpc.invoke.request";
const HOST_HANDLER_ERROR_CODE = "handler_error";
const HOST_RPC_REQUEST_PREFIX = "Request failed: ";
// 与 Paseo pid-lock.js 保持一致：uptime() 秒级精度容差，防止重启前旧记录误判为本轮启动。
const BOOT_INSTANT_TOLERANCE_MS = 5_000;

/** 严格匹配 Paseo 0.22.4 宿主返回的 4 类不可用/未注册 RPC 错误原文，其他错误一律禁止降级。 */
const HOST_FALLBACK_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly reason: BotSessionFallbackReason;
}> = [
  {
    pattern: /^Plugin is not available: paseo-bots$/i,
    reason: "plugin_unavailable",
  },
  {
    pattern: /^Plugin paseo-bots does not contribute RPC bots\.create-chat$/i,
    reason: "rpc_unsupported",
  },
  {
    pattern: /^Unknown RPC method: bots\.create-chat$/i,
    reason: "rpc_unsupported",
  },
  {
    pattern: /^Plugin service is unavailable$/i,
    reason: "plugin_service_unavailable",
  },
];

const TIMEOUT_ERROR_RE = /\btimed?\s*out\b|ETIMEDOUT|REQUEST_TIMEOUT/i;
const CONNECTION_ERROR_RE =
  /\b(?:ECONNREFUSED|ECONNRESET|EPIPE|ENOTFOUND|socket hang up|not connected|connection closed|closed before)\b/i;

/** 对标 paseo-bots/shared/rpc.ts 的 6 值结构化错误码枚举。 */
const PaseoBotsCreateChatErrorCodeSchema = z.enum([
  "BOT_NOT_FOUND",
  "BOT_ARCHIVED",
  "REMOTE_HOST_BOT",
  "MODEL_UNAVAILABLE",
  "WORKSPACE_FAILED",
  "CREATE_FAILED",
]);

/** 对标 paseo-bots bots.create-chat 的结构化响应契约（严禁包含 Bearer Token / MCP URL）。 */
const PaseoBotsCreateChatOutputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    agentId: z.string().min(1),
    workspaceId: z.string().min(1),
    botId: z.string().min(1),
    provider: z.string().min(1),
    model: z.string().min(1),
    setupFingerprint: z.string().min(1),
  }),
  z.object({
    ok: z.literal(false),
    errorCode: PaseoBotsCreateChatErrorCodeSchema,
    error: z.string().min(1),
  }),
]);

export interface DaemonRpcClientLike {
  connect(): Promise<void>;
  invokePluginRpc(pluginId: string, method: string, input: unknown): Promise<unknown>;
  close(): Promise<void>;
  readonly isConnected?: boolean;
  subscribeConnectionStatus?(listener: (status: { status: string }) => void): () => void;
}

export interface BotsRpcClientOptions {
  readonly paseoHome?: string;
  readonly paseoConfigPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly connectTimeoutMs?: number;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly createClient?: (target: string, env: NodeJS.ProcessEnv) => DaemonRpcClientLike;
  readonly resolveTarget?: (paseoHome: string, customConfigPath?: string) => Promise<string>;
}

export interface ResolveLocalDaemonTargetOptions {
  readonly isProcessAlive?: (pid: number) => boolean;
}

class DaemonConnectError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "DaemonConnectError";
  }
}

interface PaseoPidLockRecord {
  pid?: unknown;
  listen?: unknown;
  serverId?: unknown;
  ownerEndpoint?: unknown;
  startedAt?: unknown;
  bootId?: unknown;
}

interface WorkerOwnerEndpointRecord {
  pid?: unknown;
  supervisorPid?: unknown;
  serverId?: unknown;
  ownerEndpoint?: unknown;
  startedAt?: unknown;
  bootId?: unknown;
}

function sanitizeText(raw: string, maxChars: number, fallback: string): string {
  const cleaned = redactSecrets(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

function extractRawErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err ?? "");
}

/** 仅按 Paseo 0.22.4 宿主 4 类不可用/未注册原文精确归因降级原因；其余返回 null。 */
export function classifyHostFallbackReason(rawMessage: string): BotSessionFallbackReason | null {
  const normalized = rawMessage.trim();
  if (!normalized) return null;
  for (const rule of HOST_FALLBACK_PATTERNS) {
    if (rule.pattern.test(normalized)) {
      return rule.reason;
    }
  }
  return null;
}

function isStructuredDaemonRpcError(
  err: unknown,
): err is {
  readonly requestType?: unknown;
  readonly code?: unknown;
  readonly userMessage?: unknown;
} {
  if (err instanceof DaemonRpcError) {
    return true;
  }
  if (!err || typeof err !== "object") {
    return false;
  }
  const record = err as Record<string, unknown>;
  return (
    record.name === "DaemonRpcError" &&
    typeof record.requestId === "string" &&
    typeof record.requestType === "string" &&
    typeof record.code === "string" &&
    typeof record.userMessage === "string"
  );
}

/**
 * 基于真实 SDK `DaemonRpcError` 结构化字段归因可安全降级的宿主错误：
 * - 必须满足 `requestType === "plugin.rpc.invoke.request"` 且 `code === "handler_error"`；
 * - 从 `userMessage` 至多剥离一次宿主固定前缀 `"Request failed: "`（双前缀严禁降级）；
 * - 仅匹配 4 类精确宿主原文，其余错误一律返回 null。
 */
export function classifyHostFallbackError(
  err: unknown,
): { reason: BotSessionFallbackReason; detail: string } | null {
  if (!isStructuredDaemonRpcError(err)) {
    return null;
  }
  if (
    err.requestType !== PLUGIN_RPC_INVOKE_REQUEST_TYPE ||
    err.code !== HOST_HANDLER_ERROR_CODE ||
    typeof err.userMessage !== "string"
  ) {
    return null;
  }
  const rawUserMessage = err.userMessage.trim();
  if (!rawUserMessage) {
    return null;
  }
  const stripped = rawUserMessage.startsWith(HOST_RPC_REQUEST_PREFIX)
    ? rawUserMessage.slice(HOST_RPC_REQUEST_PREFIX.length)
    : rawUserMessage;
  const reason = classifyHostFallbackReason(stripped);
  if (!reason) {
    return null;
  }
  return {
    reason,
    detail: sanitizeText(stripped, MAX_DETAIL_CHARS, reason),
  };
}

/** 严格校验本机回环监听地址，拒绝远程地址或非法格式。 */
function parseLoopbackListenTarget(raw: string): string {
  const trimmed =
    raw
      .split(",")
      .map((x) => x.trim())
      .find((x) => /^(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1?\]):\d{1,5}$/i.test(x)) ?? "";
  if (!trimmed || /[\s/@?#]/.test(trimmed) || trimmed.includes("://")) {
    throw new Error("拒绝非回环地址的本地 Daemon 目标");
  }

  let host: string;
  let portStr: string;
  const ipv6Match = trimmed.match(/^\[([^\]]+)\]:(\d{1,5})$/);
  if (ipv6Match) {
    host = ipv6Match[1]!.toLowerCase();
    portStr = ipv6Match[2]!;
    if (host !== "::1" && host !== "::") {
      throw new Error("拒绝非回环 IPv6 地址的本地 Daemon 目标");
    }
    host = "[::1]";
  } else {
    const colonIdx = trimmed.lastIndexOf(":");
    if (colonIdx <= 0 || trimmed.indexOf(":") !== colonIdx) {
      throw new Error("本地 Daemon 目标缺少合法端口");
    }
    host = trimmed.slice(0, colonIdx).toLowerCase();
    portStr = trimmed.slice(colonIdx + 1);
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "0.0.0.0") {
      throw new Error("拒绝非回环主机的本地 Daemon 目标");
    }
    host = "127.0.0.1";
  }

  const port = Number.parseInt(portStr, 10);
  if (!/^\d{1,5}$/.test(portStr) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("本地 Daemon 目标端口超出合法范围");
  }
  return `${host}:${port}`;
}

/** 严格校验本机 owner IPC 端点（仅允许 Unix socket 绝对路径或 Windows named pipe）。 */
function parseOwnerEndpointTarget(raw: string): string {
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

  if (
    !candidate.startsWith("/") ||
    candidate.startsWith("//") ||
    candidate.endsWith("/") ||
    candidate.includes("\\")
  ) {
    throw new Error("拒绝非本机绝对路径的 Unix socket ownerEndpoint");
  }
  const segments = candidate.slice(1).split("/");
  if (segments.length === 0 || segments.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new Error("拒绝包含路径穿越或空片段的 Unix socket ownerEndpoint");
  }
  return `unix://${candidate}`;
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

let cachedBootId: string | null | undefined;

function currentBootId(): string | null {
  if (cachedBootId === undefined) {
    try {
      cachedBootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
    } catch {
      cachedBootId = null;
    }
  }
  return cachedBootId;
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    // EPERM 表示目标进程存活但当前用户无权发送信号；ESRCH 等表示已退出。
    return code === "EPERM";
  }
}

function precedesThisBoot(startedAtMs: number): boolean {
  return startedAtMs < Date.now() - os.uptime() * 1000 - BOOT_INSTANT_TOLERANCE_MS;
}

function isValidWorkerStamp(
  lock: PaseoPidLockRecord,
  workerRecord: WorkerOwnerEndpointRecord,
): boolean {
  if (typeof workerRecord.startedAt !== "string") {
    return false;
  }
  const workerStartedMs = Date.parse(workerRecord.startedAt);
  if (!Number.isFinite(workerStartedMs)) {
    return false;
  }
  if (workerRecord.bootId !== undefined && typeof workerRecord.bootId !== "string") {
    return false;
  }
  if (lock.bootId !== undefined && typeof lock.bootId !== "string") {
    return false;
  }

  const thisBoot = currentBootId();
  // 若 paseo.pid 携带 bootId，要求 worker 启动标记与之严格一致。
  if (typeof lock.bootId === "string" && lock.bootId.length > 0) {
    if (workerRecord.bootId !== lock.bootId) {
      return false;
    }
  }
  if (typeof workerRecord.bootId === "string" && workerRecord.bootId.length > 0 && thisBoot) {
    if (workerRecord.bootId !== thisBoot) {
      return false;
    }
  } else if (precedesThisBoot(workerStartedMs)) {
    return false;
  }

  // 同轮启动内 worker 记录不得早于当前 supervisor 的 startedAt。
  if (typeof lock.startedAt === "string") {
    const lockStartedMs = Date.parse(lock.startedAt);
    if (Number.isFinite(lockStartedMs) && workerStartedMs < lockStartedMs) {
      return false;
    }
  }
  return true;
}

async function resolveOwnerEndpointFromHome(
  paseoHome: string,
  options?: ResolveLocalDaemonTargetOptions,
): Promise<string | null> {
  const lock = await readOptionalJsonObject<PaseoPidLockRecord>(
    path.join(paseoHome, "paseo.pid"),
    "Paseo pid 文件",
  );
  if (!lock) return null;

  if (Object.hasOwn(lock, "ownerEndpoint") && lock.ownerEndpoint !== undefined) {
    if (typeof lock.ownerEndpoint !== "string") {
      throw new Error("拒绝非字符串的本地 ownerEndpoint 目标");
    }
    return parseOwnerEndpointTarget(lock.ownerEndpoint);
  }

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
  if (
    typeof workerRecord.pid !== "number" ||
    !Number.isSafeInteger(workerRecord.pid) ||
    workerRecord.pid <= 0
  ) {
    return null;
  }
  if (!isValidWorkerStamp(lock, workerRecord)) {
    return null;
  }
  const isProcessAlive = options?.isProcessAlive ?? defaultIsProcessAlive;
  if (!isProcessAlive(workerRecord.pid)) {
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

/** 优先解析 $PASEO_HOME/paseo.pid 的 ownerEndpoint，缺失时回退 config.json 本机回环监听地址。 */
export async function resolveLocalDaemonTarget(
  paseoHome: string,
  customConfigPath?: string,
  options?: ResolveLocalDaemonTargetOptions,
): Promise<string> {
  const ownerTarget = await resolveOwnerEndpointFromHome(paseoHome, options);
  if (ownerTarget) {
    return ownerTarget;
  }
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

function defaultCreateClient(target: string, env: NodeJS.ProcessEnv): DaemonRpcClientLike {
  const password = env.PASEO_PASSWORD;
  return createHostClient(target, {
    clientId: `paseo-multi-repo-bots-${randomUUID().slice(0, 8)}`,
    clientType: "cli",
    ...(password?.trim() ? { password } : {}),
    capabilities: { projectless_workspaces: true },
    connectTimeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
    // Daemon 重启后旧端点已失效，禁用 SDK 自动重连，交由 ensureClient() 按需重新解析最新端点并建连。
    reconnect: { enabled: false },
  });
}

function safeCloseClient(client: DaemonRpcClientLike | null | undefined): void {
  if (!client) return;
  try {
    void Promise.resolve(client.close()).catch(() => {});
  } catch {
    // 关闭阶段忽略异常，避免影响主流程或宿主卸载
  }
}

/**
 * 复用型长连接 DaemonClient 管理器：
 * - 支持启动阶段非阻塞 warmup() 预热，避免 Bot `+` 首击冷启动 CLI 子进程；
 * - single-flight connectPromise 防并发建连；
 * - 断开/异常自动清缓存并在下次调用重连；
 * - dispose() 同步释放连接并阻断后续在途建连残留。
 */
export class BotsRpcClient {
  private readonly options: BotsRpcClientOptions;
  private connectPromise: Promise<DaemonRpcClientLike> | null = null;
  private connectingClient: DaemonRpcClientLike | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private cancelPendingConnect: ((err: Error) => void) | null = null;
  private activeClient: DaemonRpcClientLike | null = null;
  private unsubscribeStatus: (() => void) | null = null;
  private disposed = false;
  private generation = 0;

  constructor(options: BotsRpcClientOptions = {}) {
    this.options = options;
  }

  private getEnv(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env;
  }

  private resolvePaseoHome(): string {
    return (
      this.options.paseoHome?.trim() ||
      this.getEnv().PASEO_HOME?.trim() ||
      path.join(os.homedir(), ".paseo")
    );
  }

  private clearClientCache(expected?: DaemonRpcClientLike): void {
    if (expected && this.activeClient && this.activeClient !== expected) {
      return;
    }
    const client = this.activeClient;
    const unsub = this.unsubscribeStatus;
    this.activeClient = null;
    this.connectPromise = null;
    this.unsubscribeStatus = null;
    unsub?.();
    if (client) {
      safeCloseClient(client);
    }
  }

  warmup(): void {
    if (this.disposed || this.connectPromise || this.activeClient) return;
    void this.ensureClient().catch(() => {
      // 预热失败仅静默清理状态，绝不影响插件启动，首次实际调用会重试
    });
  }

  private async ensureClient(): Promise<DaemonRpcClientLike> {
    if (this.disposed) {
      throw new DaemonConnectError("Bot RPC 客户端已卸载");
    }
    if (this.activeClient && this.activeClient.isConnected !== false) {
      return this.activeClient;
    }
    if (this.activeClient && this.activeClient.isConnected === false) {
      this.clearClientCache(this.activeClient);
    }
    if (this.connectPromise) {
      return await this.connectPromise;
    }

    const gen = this.generation;
    const connectTimeoutMs = Math.max(1, this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let rejectControl: ((err: Error) => void) | null = null;

    const attemptPromise = (async (): Promise<DaemonRpcClientLike> => {
      let client: DaemonRpcClientLike | null = null;
      try {
        const env = this.getEnv();
        const target = this.options.resolveTarget
          ? await this.options.resolveTarget(this.resolvePaseoHome(), this.options.paseoConfigPath)
          : await resolveLocalDaemonTarget(this.resolvePaseoHome(), this.options.paseoConfigPath, {
              isProcessAlive: this.options.isProcessAlive,
            });
        if (this.disposed || gen !== this.generation) {
          throw new DaemonConnectError(timedOut ? "连接本地 Paseo Daemon 超时" : "Bot RPC 客户端已卸载");
        }
        const factory = this.options.createClient ?? defaultCreateClient;
        client = factory(target, env);
        // 在调用 connect() 之前立即记录在途实例，确保首连超时或 dispose() 可同步关闭它。
        this.connectingClient = client;
        await client.connect();
        if (this.disposed || gen !== this.generation) {
          if (this.connectingClient === client) {
            this.connectingClient = null;
            safeCloseClient(client);
          }
          throw new DaemonConnectError(timedOut ? "连接本地 Paseo Daemon 超时" : "Bot RPC 客户端已卸载");
        }
        if (this.connectingClient === client) {
          this.connectingClient = null;
        }
        this.activeClient = client;
        if (typeof client.subscribeConnectionStatus === "function") {
          const boundClient = client;
          this.unsubscribeStatus = client.subscribeConnectionStatus((state) => {
            if (state.status === "disposed" && this.activeClient === boundClient) {
              this.clearClientCache(boundClient);
            }
          });
        }
        return client;
      } catch (err) {
        if (client && this.connectingClient === client) {
          this.connectingClient = null;
          safeCloseClient(client);
        } else if (client && this.activeClient === client) {
          this.activeClient = null;
          safeCloseClient(client);
        }
        if (gen === this.generation) {
          this.activeClient = null;
          this.connectPromise = null;
          this.connectingClient = null;
          const unsub = this.unsubscribeStatus;
          this.unsubscribeStatus = null;
          unsub?.();
        }
        if (err instanceof DaemonConnectError) throw err;
        throw new DaemonConnectError(extractRawErrorMessage(err) || "连接本地 Paseo Daemon 失败", err);
      }
    })();

    const controlPromise = new Promise<never>((_resolve, reject) => {
      rejectControl = reject;
      this.cancelPendingConnect = reject;
      timer = setTimeout(() => {
        if (gen !== this.generation || this.disposed) return;
        timedOut = true;
        this.generation += 1;
        const inFlight = this.connectingClient;
        this.connectingClient = null;
        this.connectPromise = null;
        if (this.connectTimer === timer) {
          this.connectTimer = null;
        }
        if (this.cancelPendingConnect === rejectControl) {
          this.cancelPendingConnect = null;
        }
        safeCloseClient(inFlight);
        reject(new DaemonConnectError("连接本地 Paseo Daemon 超时"));
      }, connectTimeoutMs);
      this.connectTimer = timer;
    });

    // 超时或卸载先结算后，吞掉底层延迟 reject 以防产生未捕获拒绝。
    void attemptPromise.catch(() => {});

    const pending = Promise.race([attemptPromise, controlPromise]).finally(() => {
      if (timer !== null) {
        clearTimeout(timer);
        if (this.connectTimer === timer) {
          this.connectTimer = null;
        }
        timer = null;
      }
      if (this.cancelPendingConnect === rejectControl) {
        this.cancelPendingConnect = null;
      }
    });

    this.connectPromise = pending;
    return await pending;
  }

  async invokeCreateChat(payload: Record<string, unknown>): Promise<unknown> {
    if (this.disposed) {
      throw new DaemonConnectError("Bot RPC 客户端已卸载");
    }
    const client = await this.ensureClient();
    const gen = this.generation;
    if (this.disposed || this.activeClient !== client) {
      throw new DaemonConnectError("Bot RPC 客户端已重置，请重试");
    }
    try {
      return await client.invokePluginRpc(
        PASEO_BOTS_PLUGIN_ID,
        PASEO_BOTS_CREATE_CHAT_METHOD,
        payload,
      );
    } catch (err) {
      const rawMsg = extractRawErrorMessage(err);
      // 宿主返回可降级结构化错误说明 Daemon 连接本身健康，保留长连接复用；仅连接断开/失效时清缓存待下次重连
      if (
        gen === this.generation &&
        this.activeClient === client &&
        !classifyHostFallbackError(err) &&
        (client.isConnected === false || CONNECTION_ERROR_RE.test(rawMsg))
      ) {
        this.clearClientCache(client);
      }
      throw err;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.generation += 1;
    const unsub = this.unsubscribeStatus;
    this.unsubscribeStatus = null;
    unsub?.();
    const timer = this.connectTimer;
    this.connectTimer = null;
    if (timer !== null) {
      clearTimeout(timer);
    }
    const cancelPending = this.cancelPendingConnect;
    this.cancelPendingConnect = null;
    const current = this.activeClient;
    const connecting = this.connectingClient;
    this.activeClient = null;
    this.connectingClient = null;
    this.connectPromise = null;
    if (current) {
      safeCloseClient(current);
    }
    if (connecting && connecting !== current) {
      safeCloseClient(connecting);
    }
    if (cancelPending) {
      cancelPending(new DaemonConnectError("Bot RPC 客户端已卸载"));
    }
  }
}

export function buildBotSessionMetadata(
  taskTrack: CreateBotSessionInput["taskTrack"],
  dailyCategory: CreateBotSessionInput["dailyCategory"],
): Record<string, string> {
  if (taskTrack === "rd") {
    return { [TASK_TRACK_META_KEY]: "rd" };
  }
  return {
    [TASK_TRACK_META_KEY]: "daily",
    [DAILY_CATEGORY_META_KEY]: dailyCategory,
  };
}

/**
 * 合并显式 override 与本地 botOverrides；两者均空时返回 undefined 以免清空 paseo-bots 原有 options。
 * P1-5 协同边界：provider/model 原样透传，严禁在此剥离 `${provider}/` 前缀（避免双重剥离损坏 `pi/pi/custom-v1`）。
 */
export function mergeBotSessionOverride(
  stored: { provider?: string; model?: string } | undefined,
  explicit: CreateBotSessionInput["override"] | undefined,
): { provider?: string; model?: string | null } | undefined {
  const explicitProvider = explicit?.provider?.trim() || undefined;
  const storedProvider = stored?.provider?.trim() || undefined;
  const provider = explicitProvider ?? storedProvider;

  const switchingProvider =
    Boolean(explicitProvider && storedProvider && explicitProvider !== storedProvider);

  let model: string | null | undefined;
  if (explicit?.model !== undefined) {
    model = explicit.model === null ? null : explicit.model.trim() || undefined;
  } else if (!switchingProvider) {
    model = stored?.model?.trim() || undefined;
  }

  if (!provider && model === undefined) {
    return undefined;
  }
  return {
    ...(provider ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

export interface CreatePaseoBotSessionDeps {
  readonly client: Pick<BotsRpcClient, "invokeCreateChat">;
  readonly storeOptions?: BotsTeamsStoreOptions;
  readonly readOverride?: (
    botId: string,
    entryId?: string,
    options?: BotsTeamsStoreOptions,
  ) => Promise<{ provider?: string; model?: string } | undefined>;
}

/**
 * 调用 paseo-bots 的 bots.create-chat 创建完整 Bot 会话并执行结构化归因与脱敏：
 * - 仅 4 类精确宿主不可用/未注册原文返回 status: "fallback"；
 * - ok: false、失契约回包、连接失败、超时与其他异常一律返回 status: "error"（严禁静默降级）。
 */
export async function createPaseoBotSession(
  input: CreateBotSessionInput,
  deps: CreatePaseoBotSessionDeps,
): Promise<CreateBotSessionOutput> {
  try {
    const readOverride = deps.readOverride ?? readBotModelOverride;
    const storedOverride = await readOverride(input.botId, input.entryId, deps.storeOptions);
    const mergedOverride = mergeBotSessionOverride(storedOverride, input.override);
    const metadata = buildBotSessionMetadata(input.taskTrack, input.dailyCategory);

    const payload: Record<string, unknown> = {
      botId: input.botId,
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(mergedOverride ? { override: mergedOverride } : {}),
      metadata,
    };

    let raw: unknown;
    try {
      raw = await deps.client.invokeCreateChat(payload);
    } catch (err) {
      const rawMsg = extractRawErrorMessage(err);
      if (err instanceof DaemonConnectError) {
        return {
          status: "error",
          errorCode: "DAEMON_CONNECT_FAILED",
          error: sanitizeText(rawMsg, MAX_ERROR_CHARS, "连接本地 Paseo Daemon 失败"),
        };
      }
      const fallback = classifyHostFallbackError(err);
      if (fallback) {
        return {
          status: "fallback",
          reason: fallback.reason,
          detail: fallback.detail,
        };
      }
      const errorCode = TIMEOUT_ERROR_RE.test(rawMsg)
        ? "RPC_TIMEOUT"
        : CONNECTION_ERROR_RE.test(rawMsg)
          ? "DAEMON_CONNECT_FAILED"
          : "RPC_ERROR";
      return {
        status: "error",
        errorCode,
        error: sanitizeText(rawMsg, MAX_ERROR_CHARS, "创建 Bot 会话失败"),
      };
    }

    const parsed = PaseoBotsCreateChatOutputSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        status: "error",
        errorCode: "INVALID_RESPONSE",
        error: "paseo-bots 返回结构异常",
      };
    }
    if (parsed.data.ok) {
      if (parsed.data.botId !== input.botId) {
        return {
          status: "error",
          errorCode: "INVALID_RESPONSE",
          error: "paseo-bots 返回的 Bot ID 与请求不匹配",
        };
      }
      return {
        status: "created",
        agentId: parsed.data.agentId,
        workspaceId: parsed.data.workspaceId,
        botId: parsed.data.botId,
        provider: parsed.data.provider,
        model: parsed.data.model,
        setupFingerprint: parsed.data.setupFingerprint,
      };
    }
    return {
      status: "error",
      errorCode: parsed.data.errorCode,
      error: sanitizeText(parsed.data.error, MAX_ERROR_CHARS, "paseo-bots 创建会话失败"),
    };
  } catch (err) {
    // readOverride 等非 invokeCreateChat 异常严禁走宿主降级归因，统一按 error 出口脱敏。
    const rawMsg = extractRawErrorMessage(err);
    const errorCode = TIMEOUT_ERROR_RE.test(rawMsg)
      ? "RPC_TIMEOUT"
      : CONNECTION_ERROR_RE.test(rawMsg)
        ? "DAEMON_CONNECT_FAILED"
        : "RPC_ERROR";
    return {
      status: "error",
      errorCode,
      error: sanitizeText(rawMsg, MAX_ERROR_CHARS, "创建 Bot 会话失败"),
    };
  }
}
