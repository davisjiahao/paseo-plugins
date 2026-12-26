import { createRequire } from "node:module";

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
declare const require: NodeJS.Require | undefined;
declare const __filename: string | undefined;

export interface DaemonRpcClientLike {
  connect(): Promise<void>;
  invokePluginRpc(pluginId: string, method: string, input: unknown): Promise<unknown>;
  close(): Promise<void>;
  readonly isConnected?: boolean;
  subscribeConnectionStatus?(listener: (status: { status: string }) => void): () => void;
}

export interface LocalDaemonSdkLoaders {
  readonly trySyncRequire?: (specifier: string) => unknown;
  readonly tryDynamicImport?: (specifier: string) => Promise<unknown>;
}

export interface LocalDaemonClientCreateOptions {
  readonly clientId: string;
  readonly password?: string;
  readonly connectTimeoutMs?: number;
  readonly sdkLoaders?: LocalDaemonSdkLoaders;
}

export class LocalDaemonSdkUnavailableError extends Error {
  constructor(message = "本地 Paseo 客户端 SDK 不可用（缺少支持插件 RPC 的 @getpaseo/client >= 0.22）") {
    super(message);
    this.name = "LocalDaemonSdkUnavailableError";
  }
}

/** 识别官方 `@getpaseo/client` `DaemonRpcError` 结构化错误，避免模块加载期静态绑定外部包。 */
export function isStructuredDaemonRpcError(
  err: unknown,
): err is { readonly requestId: string; readonly requestType: string; readonly code: string; readonly userMessage: string } {
  if (!err || typeof err !== "object") return false;
  const r = err as Record<string, unknown>;
  return (
    r.name === "DaemonRpcError" &&
    typeof r.requestId === "string" &&
    typeof r.requestType === "string" &&
    typeof r.code === "string" &&
    typeof r.userMessage === "string"
  );
}

type SdkHostClientFactory = (target: string, config: Record<string, unknown>) => DaemonRpcClientLike;
interface SdkCandidate {
  readonly specifier: string;
  readonly exportName: "createLeanHostClient" | "createHostClient";
  readonly requireRootDaemonRpcError?: string;
}

// 运行时拼接包名，防止 esbuild 在零 node_modules 插件目录静态解析外部依赖。
const OFFICIAL_SDK_CANDIDATES: readonly SdkCandidate[] = [
  { specifier: ["@getpaseo", "client", "node", "lean"].join("/"), exportName: "createLeanHostClient" },
  { specifier: ["@getpaseo", "client", "node"].join("/"), exportName: "createHostClient", requireRootDaemonRpcError: ["@getpaseo", "client"].join("/") },
  { specifier: ["paseo-rpc-client", "node", "lean"].join("/"), exportName: "createLeanHostClient" },
  { specifier: ["paseo-rpc-client", "node"].join("/"), exportName: "createHostClient", requireRootDaemonRpcError: "paseo-rpc-client" },
];

let cachedFactory: SdkHostClientFactory | null | undefined;
let cachedPromise: Promise<SdkHostClientFactory | null> | null = null;

function resolveModuleBase(): string | null {
  if (typeof import.meta !== "undefined" && typeof import.meta.url === "string" && import.meta.url.startsWith("file:")) {
    return import.meta.url;
  }
  return typeof __filename === "string" && __filename.length > 0 ? __filename : null;
}

function defaultSyncRequire(specifier: string): unknown {
  if (typeof require === "function") {
    try { return require(specifier); } catch { /* 回退模块自身相对解析 */ }
  }
  const moduleBase = resolveModuleBase();
  if (!moduleBase) return undefined;
  try { return createRequire(moduleBase)(specifier); } catch { return undefined; }
}

async function loadModule(specifier: string, loaders?: LocalDaemonSdkLoaders): Promise<unknown> {
  try {
    const syncMod = (loaders?.trySyncRequire ?? defaultSyncRequire)(specifier);
    if (syncMod !== undefined) return syncMod;
  } catch { /* 忽略同步失败 */ }
  try {
    return await (loaders?.tryDynamicImport ?? ((s) => import(s)))(specifier);
  } catch { return undefined; }
}

export async function resolveOfficialSdkFactory(loaders?: LocalDaemonSdkLoaders): Promise<SdkHostClientFactory | null> {
  if (!loaders && cachedFactory !== undefined) return cachedFactory;
  if (!loaders && cachedPromise) return await cachedPromise;
  const task = (async (): Promise<SdkHostClientFactory | null> => {
    for (const c of OFFICIAL_SDK_CANDIDATES) {
      const mod = await loadModule(c.specifier, loaders);
      const factory = mod && typeof mod === "object" ? (mod as Record<string, unknown>)[c.exportName] : undefined;
      if (typeof factory !== "function") continue;
      if (c.requireRootDaemonRpcError) {
        const root = await loadModule(c.requireRootDaemonRpcError, loaders);
        if (!root || typeof root !== "object" || typeof (root as Record<string, unknown>).DaemonRpcError !== "function") continue;
      }
      return factory as SdkHostClientFactory;
    }
    return null;
  })();
  if (loaders) return await task;
  cachedPromise = task.then((f) => ((cachedFactory = f), (cachedPromise = null), f), () => ((cachedFactory = null), (cachedPromise = null), null));
  return await cachedPromise;
}

/** 延迟加载宿主/官方 `@getpaseo/client` 本机 RPC 客户端；无兼容 SDK 时显性报 `LocalDaemonSdkUnavailableError`。 */
export function createLocalDaemonRpcClient(target: string, options: LocalDaemonClientCreateOptions): DaemonRpcClientLike {
  let inner: DaemonRpcClientLike | null = null;
  let innerStatusUnsub: (() => void) | null = null;
  let status = "idle";
  let closed = false;
  const listeners = new Set<(state: { status: string }) => void>();
  const emitStatus = (next: string) => {
    if (status === next) return;
    status = next;
    for (const listener of listeners) {
      try { listener({ status: next }); } catch { /* 隔离监听异常 */ }
    }
  };
  return {
    get isConnected(): boolean {
      return !closed && Boolean(inner) && inner!.isConnected !== false && status === "connected";
    },
    subscribeConnectionStatus(listener) {
      listeners.add(listener);
      listener({ status });
      return () => listeners.delete(listener);
    },
    async connect(): Promise<void> {
      if (closed) throw new Error("Local daemon client is closed");
      if (!inner) {
        const sdkFactory = await resolveOfficialSdkFactory(options.sdkLoaders);
        if (closed) throw new Error("Local daemon client is closed");
        if (!sdkFactory) throw new LocalDaemonSdkUnavailableError();
        const password = options.password?.trim();
        const candidate = sdkFactory(target, {
          clientId: options.clientId,
          clientType: "cli",
          ...(password ? { password } : {}),
          capabilities: { projectless_workspaces: true },
          connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
          reconnect: { enabled: false },
        });
        if (
          !candidate || typeof candidate !== "object" ||
          typeof candidate.connect !== "function" ||
          typeof candidate.invokePluginRpc !== "function" ||
          typeof candidate.close !== "function"
        ) {
          throw new LocalDaemonSdkUnavailableError("已加载的 Paseo 客户端 SDK 缺少 invokePluginRpc 能力");
        }
        if (closed) {
          await Promise.resolve(candidate.close()).catch(() => {});
          throw new Error("Local daemon client is closed");
        }
        inner = candidate;
        if (typeof candidate.subscribeConnectionStatus === "function") {
          innerStatusUnsub = candidate.subscribeConnectionStatus((s) => emitStatus(s.status));
        }
      }
      await inner.connect();
      if (closed) throw new Error("Local daemon client is closed");
      emitStatus("connected");
    },
    async invokePluginRpc(pluginId, method, input): Promise<unknown> {
      if (closed || !inner) throw new Error("Local daemon client is not connected");
      return await inner.invokePluginRpc(pluginId, method, input);
    },
    async close(): Promise<void> {
      closed = true;
      innerStatusUnsub?.();
      innerStatusUnsub = null;
      const client = inner;
      inner = null;
      emitStatus("disposed");
      if (client) await client.close();
    },
  };
}
