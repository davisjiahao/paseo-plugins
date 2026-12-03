import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { afterEach, describe, it } from "node:test";
import {
  createNetworkProbe,
  defaultNetworkProbe,
  httpProxyTlsProbe,
  resolveProxyUrl,
  shouldBypassProxy,
  tcpProbe,
} from "../server/network-probe";

// 预生成测试用 EC P-256 自签证书与私钥（有效期至 2126 年，零外部 openssl 依赖）
const TEST_KEY_PEM = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgcGNhOxWCOigvj6Bg
WJ9S1r+OmW9J3dr9Jn2CIJlVkX2hRANCAARRcqxEoniraT9eY9B1ld9TwCM3O9/R
9nyWo8N4eCIdC32oMqzncqL/l5nHBoKqqYJJareOAAWVG4wKY9s4hADH
-----END PRIVATE KEY-----`;

const TEST_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIBezCCASCgAwIBAgIUXscpwPRaX5ZYiApjnQA9aNLeabEwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIwMzEwNTQzN1oYDzIxMjYxMTA5
MTA1NDM3WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAARRcqxEoniraT9eY9B1ld9TwCM3O9/R9nyWo8N4eCIdC32oMqzncqL/
l5nHBoKqqYJJareOAAWVG4wKY9s4hADHo04wTDAdBgNVHQ4EFgQU2+hXi+AQwfry
YvdjIIxMTsbKINIwDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhv
c3SHBH8AAAEwCgYIKoZIzj0EAwIDSQAwRgIhAMoHkmqBcS1p8szwfJpbbIhrAsYx
iz8X9OtyUBwgz0+mAiEArOM/7qaDCIn3aspjG5gRq9X86qDtwAZsOMVi6umjGL4=
-----END CERTIFICATE-----`;

const closers: Array<() => Promise<void>> = [];

function trackServer(server: net.Server | http.Server | https.Server | tls.Server): void {
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  closers.push(async () => {
    for (const s of sockets) {
      s.destroy();
    }
    if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
}

async function listenServer<T extends net.Server>(server: T): Promise<{ server: T; port: number }> {
  trackServer(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return { server, port: addr.port };
}

async function getUnusedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const { port } = addr;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function attachConnectHandler(
  server: http.Server | https.Server,
  targetPort: number,
  options?: {
    expectedAuth?: string;
    onConnect?: (req: http.IncomingMessage) => void;
    mode?: "tunnel" | "502" | "drop-after-200" | "hang-after-200" | "garbage-after-200";
  },
): void {
  server.on("connect", (req, clientSocket, head) => {
    options?.onConnect?.(req);

    if (options?.expectedAuth && req.headers["proxy-authorization"] !== options.expectedAuth) {
      clientSocket.write("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
      clientSocket.end();
      return;
    }

    const mode = options?.mode ?? "tunnel";
    if (mode === "502") {
      clientSocket.write("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      clientSocket.end();
      return;
    }
    if (mode === "drop-after-200") {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    if (mode === "hang-after-200") {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      return;
    }
    if (mode === "garbage-after-200") {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\nNOT_TLS_BYTES\r\n");
      clientSocket.end();
      return;
    }

    const upstream = net.createConnection({ host: "127.0.0.1", port: targetPort }, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    const destroyBoth = () => {
      upstream.destroy();
      clientSocket.destroy();
    };
    upstream.on("error", destroyBoth);
    clientSocket.on("error", destroyBoth);
    clientSocket.on("close", () => upstream.destroy());
    upstream.on("close", () => clientSocket.destroy());
  });
}

afterEach(async () => {
  while (closers.length > 0) {
    const closeFn = closers.pop()!;
    await closeFn().catch(() => undefined);
  }
});

describe("resolveProxyUrl & shouldBypassProxy", () => {
  it("resolves proxy env vars by priority and falls back cleanly", () => {
    const u1 = resolveProxyUrl({
      HTTPS_PROXY: "http://127.0.0.1:7890",
      https_proxy: "http://127.0.0.1:7891",
      HTTP_PROXY: "http://127.0.0.1:7892",
      ALL_PROXY: "http://127.0.0.1:7893",
    });
    assert.equal(u1?.href, "http://127.0.0.1:7890/");

    const u2 = resolveProxyUrl({
      https_proxy: "https://proxy.corp:8443",
      HTTP_PROXY: "http://127.0.0.1:7892",
    });
    assert.equal(u2?.href, "https://proxy.corp:8443/");

    const u3 = resolveProxyUrl({
      HTTP_PROXY: "  ",
      http_proxy: "127.0.0.1:7890",
      ALL_PROXY: "http://127.0.0.1:7893",
    });
    assert.equal(u3?.href, "http://127.0.0.1:7890/");

    const u4 = resolveProxyUrl({
      ALL_PROXY: "proxy.internal:8080",
    });
    assert.equal(u4?.href, "http://proxy.internal:8080/");
  });

  it("skips socks5 and malformed URLs until a valid http/https proxy is found", () => {
    const resolved = resolveProxyUrl({
      HTTPS_PROXY: "socks5://127.0.0.1:7891",
      https_proxy: "not a valid url",
      HTTP_PROXY: "http://",
      http_proxy: "ftp://127.0.0.1:21",
      ALL_PROXY: "socks5h://127.0.0.1:1080",
      all_proxy: "http://127.0.0.1:7890",
    });
    assert.equal(resolved?.href, "http://127.0.0.1:7890/");

    const none = resolveProxyUrl({
      HTTPS_PROXY: "socks5://127.0.0.1:7891",
      HTTP_PROXY: "://broken",
      ALL_PROXY: "127.0.0.1:0",
    });
    assert.equal(none, null);
    assert.equal(resolveProxyUrl({}), null);
  });

  it("preserves encoded credentials in resolved proxy URL", () => {
    const parsed = resolveProxyUrl({
      HTTPS_PROXY: "http://alice%40corp:p%40ss%3A123@127.0.0.1:7890",
    });
    assert.ok(parsed);
    assert.equal(decodeURIComponent(parsed.username), "alice@corp");
    assert.equal(decodeURIComponent(parsed.password), "p@ss:123");
  });

  it("matches NO_PROXY / no_proxy wildcard, exact, suffix, port-stripping, and IPv6", () => {
    assert.equal(shouldBypassProxy("captive.apple.com", { NO_PROXY: "*" }), true);
    assert.equal(shouldBypassProxy("1.1.1.1", { no_proxy: " 127.0.0.1 , 1.1.1.1:443 " }), true);
    assert.equal(shouldBypassProxy("8.8.8.8", { NO_PROXY: "1.1.1.1" }), false);

    // .example.com 和 example.com 均匹配子域与自身，不误匹配相似后缀
    for (const rule of [".example.com", "example.com", " .Example.COM:443 "]) {
      const env = { NO_PROXY: rule };
      assert.equal(shouldBypassProxy("example.com", env), true, `self failed for ${rule}`);
      assert.equal(shouldBypassProxy("api.example.com", env), true, `sub failed for ${rule}`);
      assert.equal(shouldBypassProxy("v2.api.example.com:8443", env), true, `deep sub failed for ${rule}`);
      assert.equal(shouldBypassProxy("badexample.com", env), false, `false match for ${rule}`);
    }

    assert.equal(shouldBypassProxy("[::1]:443", { NO_PROXY: "::1" }), true);
    assert.equal(shouldBypassProxy("1.1.1.1", {}), false);
  });
});

describe("tcpProbe & direct multi-endpoint racing", () => {
  it("resolves true quickly when first endpoint fails/hangs and second endpoint is reachable", async () => {
    const deadPort = await getUnusedPort();
    // 挂起服务器：接收连接前不直接测试 TCP connect（因为 listen 就会触发 TCP ACK）；
    // 这里用“不可达端口 + 可达端口”及“可控延迟”验证竞速不会等满 timeoutMs
    const reachable = await listenServer(net.createServer((sock) => sock.destroy()));

    const probe = createNetworkProbe({
      timeoutMs: 1500,
      env: {},
      directTargets: [
        { host: "127.0.0.1", port: deadPort },
        { host: "127.0.0.1", port: reachable.port },
      ],
    });

    const t0 = Date.now();
    const ok = await probe();
    const elapsed = Date.now() - t0;
    assert.equal(ok, true);
    assert.ok(elapsed < 500, `expected fast race win, got ${elapsed}ms`);

    // 验证当一个探活分支在 200 后永久挂起时，另一分支成功会立即通过 AbortController 中止挂起分支并快速返回
    const tlsTarget = await listenServer(
      tls.createServer({ key: TEST_KEY_PEM, cert: TEST_CERT_PEM }, (sock) => sock.end()),
    );
    let hangingBranchOpened = false;
    let hangingBranchClosed = false;
    const racingProxy = await listenServer(http.createServer());
    racingProxy.server.on("connect", (req, clientSocket, head) => {
      if (req.url === "captive.apple.com:443") {
        hangingBranchOpened = true;
        // Node http.Server 的 socket 默认 allowHalfOpen=true，客户端销毁后会立即触发 end
        clientSocket.resume();
        clientSocket.on("end", () => {
          hangingBranchClosed = true;
          clientSocket.destroy();
        });
        clientSocket.on("close", () => {
          hangingBranchClosed = true;
        });
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        return;
      }
      // 延迟 30ms 再放行第二个端点，确保首个挂起分支已进入 TLS 握手等待态
      setTimeout(() => {
        if (clientSocket.destroyed) return;
        const upstream = net.createConnection({ host: "127.0.0.1", port: tlsTarget.port }, () => {
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head && head.length > 0) upstream.write(head);
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        });
        upstream.on("error", () => clientSocket.destroy());
        clientSocket.on("error", () => upstream.destroy());
        clientSocket.on("close", () => upstream.destroy());
      }, 30);
    });

    const raceWithHangProbe = createNetworkProbe({
      timeoutMs: 2000,
      env: { HTTPS_PROXY: `http://127.0.0.1:${racingProxy.port}` },
      proxyTargets: [
        { host: "captive.apple.com", port: 443 },
        { host: "1.1.1.1", port: 443 },
      ],
      directTargets: [],
    });

    const t1 = Date.now();
    const raceOk = await raceWithHangProbe();
    const raceElapsed = Date.now() - t1;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(raceOk, true);
    assert.ok(raceElapsed < 500, `expected immediate win despite hanging branch, got ${raceElapsed}ms`);
    assert.equal(hangingBranchOpened, true);
    assert.equal(hangingBranchClosed, true);
  });

  it("returns false when all direct endpoints are unreachable and aborts on signal", async () => {
    const deadPort1 = await getUnusedPort();
    const deadPort2 = await getUnusedPort();

    const probe = createNetworkProbe({
      timeoutMs: 800,
      env: {},
      directTargets: [
        { host: "127.0.0.1", port: deadPort1 },
        { host: "127.0.0.1", port: deadPort2 },
      ],
    });

    const t0 = Date.now();
    const ok = await probe();
    const elapsed = Date.now() - t0;
    assert.equal(ok, false);
    assert.ok(elapsed < 500, `expected fast failure on ECONNREFUSED, got ${elapsed}ms`);

    const ac = new AbortController();
    ac.abort();
    const reachable = await listenServer(net.createServer((sock) => sock.destroy()));
    assert.equal(await tcpProbe("127.0.0.1", reachable.port, 500, ac.signal), false);
  });
});

describe("httpProxyTlsProbe & anti-false-positive verification", () => {
  it("succeeds over HTTP CONNECT proxy + TLS server (no auth, Basic auth, IP & hostname, no DEP0123)", async () => {
    const tlsTarget = await listenServer(
      tls.createServer({ key: TEST_KEY_PEM, cert: TEST_CERT_PEM }, (sock) => {
        sock.end();
      }),
    );

    const seenConnectTargets: string[] = [];
    const seenAuthHeaders: Array<string | undefined> = [];

    const httpProxy = await listenServer(http.createServer());
    attachConnectHandler(httpProxy.server, tlsTarget.port, {
      mode: "tunnel",
      onConnect: (req) => {
        seenConnectTargets.push(req.url ?? "");
        seenAuthHeaders.push(req.headers["proxy-authorization"]);
      },
    });

    const warnings: string[] = [];
    const onWarning = (w: Error) => {
      warnings.push(`${w.name}:${w.message}`);
    };
    process.on("warning", onWarning);

    try {
      // 无认证 + 域名目标
      const noAuthUrl = new URL(`http://127.0.0.1:${httpProxy.port}`);
      assert.equal(await httpProxyTlsProbe(noAuthUrl, "captive.apple.com", 443, 1500), true);
      // 无认证 + IP 目标（不得触发 DEP0123）
      assert.equal(await httpProxyTlsProbe(noAuthUrl, "1.1.1.1", 443, 1500), true);
    } finally {
      process.removeListener("warning", onWarning);
    }

    assert.deepEqual(seenConnectTargets, ["captive.apple.com:443", "1.1.1.1:443"]);
    assert.deepEqual(seenAuthHeaders, [undefined, undefined]);
    assert.equal(
      warnings.some((w) => w.includes("DEP0123")),
      false,
      `unexpected DEP0123 warning: ${warnings.join(", ")}`,
    );

    // Basic 认证校验（含百分号编码用户名和密码）
    const expectedBasic = `Basic ${Buffer.from("alice@corp:p@ss:123", "utf8").toString("base64")}`;
    const authProxy = await listenServer(http.createServer());
    attachConnectHandler(authProxy.server, tlsTarget.port, {
      mode: "tunnel",
      expectedAuth: expectedBasic,
    });

    const validAuthUrl = new URL(`http://alice%40corp:p%40ss%3A123@127.0.0.1:${authProxy.port}`);
    const wrongAuthUrl = new URL(`http://alice:wrong@127.0.0.1:${authProxy.port}`);
    assert.equal(await httpProxyTlsProbe(validAuthUrl, "captive.apple.com", 443, 1500), true);
    assert.equal(await httpProxyTlsProbe(wrongAuthUrl, "captive.apple.com", 443, 1500), false);
  });

  it("supports HTTPS proxy server (https.request CONNECT + TLS tunnel)", async () => {
    const tlsTarget = await listenServer(
      tls.createServer({ key: TEST_KEY_PEM, cert: TEST_CERT_PEM }, (sock) => {
        sock.end();
      }),
    );
    const httpsProxy = await listenServer(
      https.createServer({ key: TEST_KEY_PEM, cert: TEST_CERT_PEM }),
    );
    attachConnectHandler(httpsProxy.server, tlsTarget.port, { mode: "tunnel" });

    const proxyUrl = new URL(`https://127.0.0.1:${httpsProxy.port}`);
    assert.equal(await httpProxyTlsProbe(proxyUrl, "captive.apple.com", 443, 1500), true);
  });

  it("prevents false positives when proxy drops after 200, hangs after 200, sends garbage, or returns 502", async () => {
    const unusedTarget = await getUnusedPort();

    const dropProxy = await listenServer(http.createServer());
    attachConnectHandler(dropProxy.server, unusedTarget, { mode: "drop-after-200" });

    const hangProxy = await listenServer(http.createServer());
    attachConnectHandler(hangProxy.server, unusedTarget, { mode: "hang-after-200" });

    const garbageProxy = await listenServer(http.createServer());
    attachConnectHandler(garbageProxy.server, unusedTarget, { mode: "garbage-after-200" });

    const badGatewayProxy = await listenServer(http.createServer());
    attachConnectHandler(badGatewayProxy.server, unusedTarget, { mode: "502" });

    assert.equal(
      await httpProxyTlsProbe(new URL(`http://127.0.0.1:${dropProxy.port}`), "1.1.1.1", 443, 800),
      false,
    );
    assert.equal(
      await httpProxyTlsProbe(new URL(`http://127.0.0.1:${hangProxy.port}`), "1.1.1.1", 443, 250),
      false,
    );
    assert.equal(
      await httpProxyTlsProbe(
        new URL(`http://127.0.0.1:${garbageProxy.port}`),
        "1.1.1.1",
        443,
        800,
      ),
      false,
    );
    assert.equal(
      await httpProxyTlsProbe(
        new URL(`http://127.0.0.1:${badGatewayProxy.port}`),
        "1.1.1.1",
        443,
        800,
      ),
      false,
    );
  });
});

describe("createNetworkProbe integration & defaultNetworkProbe safety", () => {
  it("bypasses proxy when NO_PROXY matches and succeeds via direct fallback", async () => {
    const tlsTarget = await listenServer(
      tls.createServer({ key: TEST_KEY_PEM, cert: TEST_CERT_PEM }, (sock) => sock.end()),
    );
    let proxyConnectCount = 0;
    const proxy = await listenServer(http.createServer());
    attachConnectHandler(proxy.server, tlsTarget.port, {
      mode: "tunnel",
      onConnect: () => {
        proxyConnectCount += 1;
      },
    });
    const directReachable = await listenServer(net.createServer((sock) => sock.destroy()));

    const probe = createNetworkProbe({
      timeoutMs: 1000,
      env: {
        HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
        NO_PROXY: "captive.apple.com, 1.1.1.1",
      },
      proxyTargets: [
        { host: "captive.apple.com", port: 443 },
        { host: "1.1.1.1", port: 443 },
      ],
      directTargets: [{ host: "127.0.0.1", port: directReachable.port }],
    });

    assert.equal(await probe(), true);
    assert.equal(proxyConnectCount, 0);
  });

  it("falls back to direct endpoint when proxy is unreachable or returns 502", async () => {
    const deadProxyPort = await getUnusedPort();
    const directReachable = await listenServer(net.createServer((sock) => sock.destroy()));

    const deadProxyProbe = createNetworkProbe({
      timeoutMs: 1000,
      env: { HTTPS_PROXY: `http://127.0.0.1:${deadProxyPort}` },
      proxyTargets: [{ host: "captive.apple.com", port: 443 }],
      directTargets: [{ host: "127.0.0.1", port: directReachable.port }],
    });
    assert.equal(await deadProxyProbe(), true);

    const badProxy = await listenServer(http.createServer());
    attachConnectHandler(badProxy.server, deadProxyPort, { mode: "502" });
    const badProxyProbe = createNetworkProbe({
      timeoutMs: 1000,
      env: { HTTPS_PROXY: `http://127.0.0.1:${badProxy.port}` },
      proxyTargets: [{ host: "captive.apple.com", port: 443 }],
      directTargets: [{ host: "127.0.0.1", port: directReachable.port }],
    });
    assert.equal(await badProxyProbe(), true);
  });

  it("returns true via proxy when direct endpoints are unreachable, and false when both proxy and direct fail", async () => {
    const tlsTarget = await listenServer(
      tls.createServer({ key: TEST_KEY_PEM, cert: TEST_CERT_PEM }, (sock) => sock.end()),
    );
    const healthyProxy = await listenServer(http.createServer());
    attachConnectHandler(healthyProxy.server, tlsTarget.port, { mode: "tunnel" });
    const deadDirectPort = await getUnusedPort();

    const viaProxy = createNetworkProbe({
      timeoutMs: 1200,
      env: { HTTPS_PROXY: `http://127.0.0.1:${healthyProxy.port}` },
      proxyTargets: [{ host: "captive.apple.com", port: 443 }],
      directTargets: [{ host: "127.0.0.1", port: deadDirectPort }],
    });
    assert.equal(await viaProxy(), true);

    const fakeProxy = await listenServer(http.createServer());
    attachConnectHandler(fakeProxy.server, deadDirectPort, { mode: "hang-after-200" });
    const offlineProbe = createNetworkProbe({
      timeoutMs: 250,
      env: { HTTPS_PROXY: `http://127.0.0.1:${fakeProxy.port}` },
      proxyTargets: [{ host: "captive.apple.com", port: 443 }],
      directTargets: [{ host: "127.0.0.1", port: deadDirectPort }],
    });
    assert.equal(await offlineProbe(), false);
  });

  it("defaultNetworkProbe never throws on invalid timeouts or malformed proxy env", async () => {
    assert.equal(await defaultNetworkProbe(0), false);
    assert.equal(await defaultNetworkProbe(-100), false);
    assert.equal(await defaultNetworkProbe(Number.NaN), false);

    const prev = process.env.HTTPS_PROXY;
    process.env.HTTPS_PROXY = "not-a-valid-proxy://[broken";
    try {
      const result = await defaultNetworkProbe(50);
      assert.equal(typeof result, "boolean");
    } finally {
      if (prev === undefined) {
        delete process.env.HTTPS_PROXY;
      } else {
        process.env.HTTPS_PROXY = prev;
      }
    }
  });
});
