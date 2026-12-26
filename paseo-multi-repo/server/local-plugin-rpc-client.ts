import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  resolveLocalDaemonTarget,
  type DaemonRpcClientLike,
} from "./bots-rpc-client";
import {
  createLocalDaemonRpcClient,
  isStructuredDaemonRpcError,
} from "./local-daemon-transport";

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_INVOKE_TIMEOUT_MS = 5_000;
const PLUGIN_RPC_INVOKE_REQUEST_TYPE = "plugin.rpc.invoke.request";
const HOST_HANDLER_ERROR_CODE = "handler_error";
const HOST_RPC_REQUEST_PREFIX = "Request failed: ";

const TIMEOUT_ERROR_RE = /\btimed?\s*out\b|ETIMEDOUT|REQUEST_TIMEOUT/i;
const CONNECTION_ERROR_RE =
  /\b(?:ECONNREFUSED|ECONNRESET|EPIPE|ENOTFOUND|socket hang up|not connected|connection closed|closed before)\b/i;

export type LocalPluginRpcErrorKind =
  | "plugin_not_installed"
  | "rpc_unsupported"
  | "plugin_service_unavailable"
  | "timeout"
  | "connection_error"
  | "unknown";

export interface LocalPluginRpcClientOptions {
  readonly paseoHome?: string;
  readonly paseoConfigPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly connectTimeoutMs?: number;
  readonly invokeTimeoutMs?: number;
  readonly clientIdPrefix?: string;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly createClient?: (target: string, env: NodeJS.ProcessEnv) => DaemonRpcClientLike;
  readonly resolveTarget?: (paseoHome: string, customConfigPath?: string) => Promise<string>;
  readonly resolveHostId?: (paseoHome: string) => Promise<string | undefined>;
}

export class LocalDaemonConnectError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "LocalDaemonConnectError";
  }
}

export class LocalPluginRpcTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalPluginRpcTimeoutError";
  }
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractRawErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err ?? "");
}

/**
 * 精确分类本机插件 RPC 错误，区分插件未安装/未启用、目标 RPC 不支持、插件服务不可用、超时与断连。
 */
export function classifyLocalPluginRpcError(
  err: unknown,
  pluginId: string,
  method: string,
): { readonly kind: LocalPluginRpcErrorKind; readonly rawMessage: string } {
  const escapedPluginId = escapeRegExp(pluginId);
  const escapedMethod = escapeRegExp(method);
  const notInstalledRe = new RegExp(`^Plugin is not available: ${escapedPluginId}$`, "i");
  const unsupportedRe = new RegExp(
    `^(?:Plugin ${escapedPluginId} does not contribute RPC ${escapedMethod}|Unknown RPC method: ${escapedMethod})$`,
    "i",
  );
  const serviceUnavailableRe = /^Plugin service is unavailable$/i;

  if (
    isStructuredDaemonRpcError(err) &&
    err.requestType === PLUGIN_RPC_INVOKE_REQUEST_TYPE &&
    err.code === HOST_HANDLER_ERROR_CODE &&
    typeof err.userMessage === "string"
  ) {
    const rawUserMessage = err.userMessage.trim();
    const stripped = rawUserMessage.startsWith(HOST_RPC_REQUEST_PREFIX)
      ? rawUserMessage.slice(HOST_RPC_REQUEST_PREFIX.length)
      : rawUserMessage;
    if (notInstalledRe.test(stripped)) {
      return { kind: "plugin_not_installed", rawMessage: stripped };
    }
    if (unsupportedRe.test(stripped)) {
      return { kind: "rpc_unsupported", rawMessage: stripped };
    }
    if (serviceUnavailableRe.test(stripped)) {
      return { kind: "plugin_service_unavailable", rawMessage: stripped };
    }
    return { kind: "unknown", rawMessage: stripped || rawUserMessage };
  }

  const rawMsg = extractRawErrorMessage(err).trim();
  if (err instanceof LocalPluginRpcTimeoutError || TIMEOUT_ERROR_RE.test(rawMsg)) {
    return { kind: "timeout", rawMessage: rawMsg || "请求超时" };
  }
  if (err instanceof LocalDaemonConnectError || CONNECTION_ERROR_RE.test(rawMsg)) {
    return { kind: "connection_error", rawMessage: rawMsg || "本地 Daemon 连接不可用" };
  }
  return { kind: "unknown", rawMessage: rawMsg || "插件 RPC 调用失败" };
}

async function defaultResolveHostId(paseoHome: string): Promise<string | undefined> {
  try {
    const text = await readFile(path.join(paseoHome, "paseo.pid"), "utf8");
    const parsed = JSON.parse(text) as { serverId?: unknown } | null;
    if (typeof parsed?.serverId === "string" && parsed.serverId.trim().length > 0) {
      return parsed.serverId.trim();
    }
  } catch {
    // 读取不到 serverId 时静默降级为 undefined
  }
  return undefined;
}

function defaultCreateClient(
  target: string,
  env: NodeJS.ProcessEnv,
  clientIdPrefix: string,
  connectTimeoutMs: number,
): DaemonRpcClientLike {
  const password = env.PASEO_PASSWORD;
  return createLocalDaemonRpcClient(target, {
    clientId: `${clientIdPrefix}-${randomUUID().slice(0, 8)}`,
    ...(password?.trim() ? { password } : {}),
    connectTimeoutMs,
  });
}

function safeCloseClient(client: DaemonRpcClientLike | null | undefined): void {
  if (!client) return;
  try {
    void Promise.resolve(client.close()).catch(() => {});
  } catch {
    // 忽略关闭阶段异常
  }
}

/**
 * 通用本机 Paseo Daemon 插件 RPC 客户端：
 * - 复用 `resolveLocalDaemonTarget` 解析本机安全 IPC / loopback 端点；
 * - single-flight 建连复用、超时保护与自动断连清缓存；
 * - 完整支持依赖注入便于离线单测。
 */
export class LocalPluginRpcClient {
  private readonly options: LocalPluginRpcClientOptions;
  private connectPromise: Promise<DaemonRpcClientLike> | null = null;
  private connectingClient: DaemonRpcClientLike | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private cancelPendingConnect: ((err: Error) => void) | null = null;
  private activeClient: DaemonRpcClientLike | null = null;
  private unsubscribeStatus: (() => void) | null = null;
  private disposed = false;
  private generation = 0;

  constructor(options: LocalPluginRpcClientOptions = {}) {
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
    void this.ensureClient().catch(() => {});
  }

  async resolveHostId(): Promise<string | undefined> {
    const paseoHome = this.resolvePaseoHome();
    if (this.options.resolveHostId) {
      return await this.options.resolveHostId(paseoHome);
    }
    return await defaultResolveHostId(paseoHome);
  }

  private async ensureClient(): Promise<DaemonRpcClientLike> {
    if (this.disposed) {
      throw new LocalDaemonConnectError("本地插件 RPC 客户端已卸载");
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
    const connectTimeoutMs = Math.max(
      1,
      this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
    );
    const clientIdPrefix = this.options.clientIdPrefix?.trim() || "paseo-multi-repo-rpc";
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
          throw new LocalDaemonConnectError(
            timedOut ? "连接本地 Paseo Daemon 超时" : "本地插件 RPC 客户端已卸载",
          );
        }
        client = this.options.createClient
          ? this.options.createClient(target, env)
          : defaultCreateClient(target, env, clientIdPrefix, connectTimeoutMs);
        this.connectingClient = client;
        await client.connect();
        if (this.disposed || gen !== this.generation) {
          if (this.connectingClient === client) {
            this.connectingClient = null;
            safeCloseClient(client);
          }
          throw new LocalDaemonConnectError(
            timedOut ? "连接本地 Paseo Daemon 超时" : "本地插件 RPC 客户端已卸载",
          );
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
        if (err instanceof LocalDaemonConnectError) throw err;
        throw new LocalDaemonConnectError(
          extractRawErrorMessage(err) || "连接本地 Paseo Daemon 失败",
          err,
        );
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
        reject(new LocalPluginRpcTimeoutError("连接本地 Paseo Daemon 超时"));
      }, connectTimeoutMs);
      this.connectTimer = timer;
      timer.unref?.();
    });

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

  async invokePluginRpc(
    pluginId: string,
    method: string,
    input: unknown,
    opts?: { readonly timeoutMs?: number },
  ): Promise<unknown> {
    if (this.disposed) {
      throw new LocalDaemonConnectError("本地插件 RPC 客户端已卸载");
    }
    const client = await this.ensureClient();
    const gen = this.generation;
    if (this.disposed || this.activeClient !== client) {
      throw new LocalDaemonConnectError("本地插件 RPC 客户端已重置，请重试");
    }

    const timeoutMs = Math.max(
      1,
      opts?.timeoutMs ?? this.options.invokeTimeoutMs ?? DEFAULT_INVOKE_TIMEOUT_MS,
    );
    let invokeTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const rpcCall = client.invokePluginRpc(pluginId, method, input);
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        invokeTimer = setTimeout(() => {
          reject(new LocalPluginRpcTimeoutError(`调用 ${pluginId}/${method} 超时`));
        }, timeoutMs);
        invokeTimer.unref?.();
      });
      void rpcCall.catch(() => {});
      return await Promise.race([rpcCall, timeoutPromise]);
    } catch (err) {
      const classified = classifyLocalPluginRpcError(err, pluginId, method);
      if (
        gen === this.generation &&
        this.activeClient === client &&
        classified.kind !== "plugin_not_installed" &&
        classified.kind !== "rpc_unsupported" &&
        classified.kind !== "plugin_service_unavailable" &&
        (client.isConnected === false || classified.kind === "connection_error")
      ) {
        this.clearClientCache(client);
      }
      throw err;
    } finally {
      if (invokeTimer !== null) {
        clearTimeout(invokeTimer);
      }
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
      cancelPending(new LocalDaemonConnectError("本地插件 RPC 客户端已卸载"));
    }
  }
}
