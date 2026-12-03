import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

export type ProbeFn = () => Promise<boolean>;

export interface ProbeTarget {
  host: string;
  port: number;
}

export interface NetworkProbeOptions {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  proxyTargets?: readonly ProbeTarget[];
  directTargets?: readonly ProbeTarget[];
}

export const DEFAULT_PROXY_TARGETS: readonly ProbeTarget[] = [
  { host: "captive.apple.com", port: 443 },
  { host: "1.1.1.1", port: 443 },
  { host: "www.google.com", port: 443 },
];

export const DEFAULT_DIRECT_TARGETS: readonly ProbeTarget[] = [
  { host: "1.1.1.1", port: 443 },
  { host: "223.5.5.5", port: 443 },
  { host: "119.29.29.29", port: 443 },
  { host: "captive.apple.com", port: 443 },
];

const PROXY_ENV_KEYS = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
] as const;

const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

const noop = () => {};

function stripIpv6Brackets(host: string): string {
  if (host.startsWith("[") && host.endsWith("]") && host.length > 2) {
    return host.slice(1, -1);
  }
  return host;
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function safeDestroyStream(
  stream: {
    removeAllListeners(): unknown;
    on(event: "error", listener: () => void): unknown;
    destroy(): unknown;
  } | null,
): void {
  if (!stream) return;
  stream.removeAllListeners();
  // 销毁阶段挂空 error 监听，防止底层异步/同步报错触发未捕获异常
  stream.on("error", noop);
  stream.destroy();
}

function normalizeHostForNoProxy(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    return closeIdx > 1 ? trimmed.slice(1, closeIdx) : "";
  }
  // 裸 IPv6 地址含多个冒号，不能把末段当作端口剥离
  if (net.isIP(trimmed) === 6) {
    return trimmed;
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx > 0 && /^\d+$/.test(trimmed.slice(colonIdx + 1))) {
    return trimmed.slice(0, colonIdx);
  }
  return trimmed;
}

/**
 * 按环境变量优先级解析 HTTP/HTTPS 代理 URL。
 * 非法 URL 或非 http/https 协议（如 socks5://）会被跳过并继续检查下一候选项。
 */
export function resolveProxyUrl(env: NodeJS.ProcessEnv = process.env): URL | null {
  for (const key of PROXY_ENV_KEYS) {
    const raw = env[key];
    if (!raw) continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;

    const candidate = SCHEME_PREFIX_RE.test(trimmed) ? trimmed : `http://${trimmed}`;
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      continue;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      continue;
    }

    const host = stripIpv6Brackets(parsed.hostname);
    if (!host) {
      continue;
    }

    if (parsed.port !== "" && (!/^\d+$/.test(parsed.port) || Number(parsed.port) <= 0)) {
      continue;
    }

    return parsed;
  }
  return null;
}

/**
 * 判断目标主机是否命中 NO_PROXY / no_proxy 绕过规则。
 */
export function shouldBypassProxy(host: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const normalizedHost = normalizeHostForNoProxy(host);
  if (!normalizedHost) return false;

  const rawNoProxy = env.NO_PROXY?.trim() ? env.NO_PROXY : env.no_proxy;
  if (!rawNoProxy || !rawNoProxy.trim()) return false;

  for (const entry of rawNoProxy.split(",")) {
    const trimmed = entry.trim().toLowerCase();
    if (!trimmed) continue;
    if (trimmed === "*") return true;

    const rule = normalizeHostForNoProxy(trimmed);
    if (!rule) continue;

    if (rule.startsWith(".")) {
      const domain = rule.slice(1);
      if (!domain) continue;
      if (normalizedHost === domain || normalizedHost.endsWith(`.${domain}`)) {
        return true;
      }
      continue;
    }

    if (net.isIP(rule) !== 0) {
      if (normalizedHost === rule) return true;
      continue;
    }

    if (normalizedHost === rule || normalizedHost.endsWith(`.${rule}`)) {
      return true;
    }
  }

  return false;
}

/**
 * 直连 TCP 探活：支持 AbortSignal 取消与严格资源销毁。
 */
export function tcpProbe(
  host: string,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const cleanHost = stripIpv6Brackets(host.trim());
  if (signal?.aborted || !cleanHost || !Number.isFinite(port) || port <= 0 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.resolve(false);
  }

  return new Promise((resolve) => {
    let settled = false;
    let socket: net.Socket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const onAbort = () => finish(false);

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener("abort", onAbort);
      safeDestroyStream(socket);
      socket = null;
      resolve(ok);
    };

    if (signal?.aborted) {
      finish(false);
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();

    try {
      socket = net.createConnection({ host: cleanHost, port });
    } catch {
      finish(false);
      return;
    }

    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.once("close", () => finish(false));
  });
}

/**
 * 经由 HTTP/HTTPS 代理发起 CONNECT + 端到端 TLS 握手探活，防止断网时本地代理端口监听造成的假阳性。
 */
export function httpProxyTlsProbe(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const cleanTargetHost = stripIpv6Brackets(targetHost.trim());
  const proxyHost = stripIpv6Brackets(proxyUrl.hostname);
  const isHttpsProxy = proxyUrl.protocol === "https:";
  const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : isHttpsProxy ? 443 : 80;

  if (
    signal?.aborted ||
    !cleanTargetHost ||
    !proxyHost ||
    !Number.isFinite(targetPort) ||
    targetPort <= 0 ||
    !Number.isFinite(proxyPort) ||
    proxyPort <= 0 ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    (proxyUrl.protocol !== "http:" && proxyUrl.protocol !== "https:")
  ) {
    return Promise.resolve(false);
  }

  const authority =
    net.isIP(cleanTargetHost) === 6
      ? `[${cleanTargetHost}]:${targetPort}`
      : `${cleanTargetHost}:${targetPort}`;

  const headers: Record<string, string> = {
    Host: authority,
  };
  if (proxyUrl.username || proxyUrl.password) {
    const user = safeDecodeURIComponent(proxyUrl.username);
    const pass = safeDecodeURIComponent(proxyUrl.password);
    const encoded = Buffer.from(`${user}:${pass}`, "utf8").toString("base64");
    headers["Proxy-Authorization"] = `Basic ${encoded}`;
  }

  return new Promise((resolve) => {
    let settled = false;
    let upgraded = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let req: http.ClientRequest | null = null;
    let tunnelSocket: net.Socket | null = null;
    let tlsSocket: tls.TLSSocket | null = null;

    const onAbort = () => finish(false);

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener("abort", onAbort);
      safeDestroyStream(tlsSocket);
      tlsSocket = null;
      safeDestroyStream(tunnelSocket);
      tunnelSocket = null;
      if (req) {
        const reqSock = req.socket;
        safeDestroyStream(req);
        if (reqSock && !reqSock.destroyed) {
          safeDestroyStream(reqSock);
        }
        req = null;
      }
      resolve(ok);
    };

    if (signal?.aborted) {
      finish(false);
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();

    const requestOptions: https.RequestOptions = {
      host: proxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      headers,
      // 禁用连接池，保证探活结束后立即彻底释放底层 socket
      agent: false,
      ...(isHttpsProxy ? { rejectUnauthorized: false } : {}),
    };

    try {
      req = isHttpsProxy ? https.request(requestOptions) : http.request(requestOptions);
    } catch {
      finish(false);
      return;
    }

    req.once("connect", (res, socket, head) => {
      tunnelSocket = socket;
      if (settled) {
        safeDestroyStream(socket);
        return;
      }
      if (res.statusCode !== 200) {
        finish(false);
        return;
      }

      upgraded = true;
      if (head && head.length > 0) {
        socket.unshift(head);
      }

      // 仅用于连通性握手验证（兼容企业 MITM CA），IP 目标不设 servername 以免触发 Node DEP0123
      const tlsOptions: tls.ConnectionOptions = {
        socket,
        rejectUnauthorized: false,
      };
      if (net.isIP(cleanTargetHost) === 0) {
        tlsOptions.servername = cleanTargetHost;
      }

      try {
        const tlsSock = tls.connect(tlsOptions);
        tlsSocket = tlsSock;
        tlsSock.once("secureConnect", () => finish(true));
        tlsSock.once("error", () => finish(false));
        tlsSock.once("close", () => finish(false));
        tlsSock.once("end", () => finish(false));
      } catch {
        finish(false);
      }
    });

    req.once("response", (res) => {
      res.resume();
      finish(false);
    });
    req.once("error", () => finish(false));
    req.once("close", () => {
      // CONNECT 200 升级时 req 会随即关闭并移交 socket 给 tls.connect，未升级前关闭才判失败
      if (!upgraded) {
        finish(false);
      }
    });

    req.end();
  });
}

/**
 * 构建支持代理与多端点并发竞速的网络探活函数（First-True-Wins + 共享取消信号回收）。
 */
export function createNetworkProbe(options?: NetworkProbeOptions): ProbeFn {
  return async () => {
    try {
      const timeoutMs = options?.timeoutMs ?? 2000;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return false;
      }

      const env = options?.env ?? process.env;
      const proxyTargets = options?.proxyTargets ?? DEFAULT_PROXY_TARGETS;
      const directTargets = options?.directTargets ?? DEFAULT_DIRECT_TARGETS;
      const proxyUrl = resolveProxyUrl(env);

      const tasks: Array<(signal: AbortSignal) => Promise<boolean>> = [];

      if (proxyUrl) {
        for (const target of proxyTargets) {
          if (!shouldBypassProxy(target.host, env)) {
            tasks.push((signal) =>
              httpProxyTlsProbe(proxyUrl, target.host, target.port, timeoutMs, signal),
            );
          }
        }
      }

      for (const target of directTargets) {
        tasks.push((signal) => tcpProbe(target.host, target.port, timeoutMs, signal));
      }

      if (tasks.length === 0) {
        return false;
      }

      return await new Promise<boolean>((resolve) => {
        const controller = new AbortController();
        let settled = false;
        let remaining = tasks.length;

        const overallTimer = setTimeout(() => {
          finish(false);
        }, timeoutMs);
        overallTimer.unref?.();

        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(overallTimer);
          controller.abort();
          resolve(ok);
        };

        for (const runTask of tasks) {
          Promise.resolve()
            .then(() => runTask(controller.signal))
            .then(
              (ok) => {
                if (settled) return;
                if (ok) {
                  finish(true);
                  return;
                }
                remaining -= 1;
                if (remaining <= 0) {
                  finish(false);
                }
              },
              () => {
                if (settled) return;
                remaining -= 1;
                if (remaining <= 0) {
                  finish(false);
                }
              },
            );
        }
      });
    } catch {
      return false;
    }
  };
}

/**
 * 轻量网络探活：结合环境变量代理（CONNECT + TLS 握手）与多端点直连并发竞速确认本机网络可达性，绝不抛异常。
 */
export async function defaultNetworkProbe(timeoutMs = 2000): Promise<boolean> {
  try {
    return await createNetworkProbe({ timeoutMs })();
  } catch {
    return false;
  }
}
