import dns from "node:dns/promises";
import net from "node:net";

export type ProbeFn = () => Promise<boolean>;

function tcpProbe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/**
 * 轻量网络探活：优先验证 DNS 解析，再通过快速 TCP 连通检测确认本机网络可达性，绝不抛异常。
 */
export async function defaultNetworkProbe(timeoutMs = 2000): Promise<boolean> {
  try {
    const resolved = await Promise.race([
      dns.lookup("1.1.1.1").then(() => true).catch(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
    ]);
    if (!resolved) {
      return await tcpProbe("1.1.1.1", 443, timeoutMs);
    }
    return await tcpProbe("1.1.1.1", 443, timeoutMs);
  } catch {
    return false;
  }
}
