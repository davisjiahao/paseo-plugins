import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import { describe, it } from "node:test";
import {
  GatewayEventBuffer,
  createProvidersModuleRegistrar,
  validateSafeRegexPattern,
  type ProvidersModuleHandle,
  type ProvidersModuleOptions,
} from "../../server/modules/providers";
import { Redactor } from "../../server/core/redactor";
import { createTestSandbox, type TestSandbox } from "../core/helpers/sandbox";
import { MockLlmUpstream, createDeferred } from "./fixtures/mock-upstream";

interface Harness {
  sandbox: TestSandbox;
  port: number;
  gatewayToken: string;
  handle: ProvidersModuleHandle;
  runtime: ReturnType<TestSandbox["createServer"]>;
  cleanup(): Promise<void>;
}

async function createGatewayHarness(options: ProvidersModuleOptions = {}): Promise<Harness> {
  const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-01T00:00:00Z" });
  let handle!: ProvidersModuleHandle;
  const runtime = sandbox.createServer({
    initialPort: 0,
    modules: [
      createProvidersModuleRegistrar(options, (h) => {
        handle = h;
      }),
    ],
  });
  await runtime.readyPromise;
  const port = runtime.httpServer.getActivePort();
  assert.ok(port && port > 0);
  const rotated = await sandbox.host.invokeRpc<Record<string, never>, { ok: true; epoch: number; masked: string }>(
    "pcc.runtime.rotate_token",
    {},
  );
  assert.equal(rotated.ok, true);
  const gatewayToken = runtime.ctx.secrets.get("gateway:local_bearer") ?? "";
  return {
    sandbox,
    port,
    gatewayToken,
    handle,
    runtime,
    async cleanup() {
      await sandbox.cleanup();
    },
  };
}

async function postJson(
  port: number,
  token: string,
  path: string,
  body: Record<string, unknown>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any }> {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": String(payload.byteLength),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: any = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = text;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
        });
      },
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

async function startCustomJsonServer(
  handler: (req: { method: string; url: string; headers: http.IncomingHttpHeaders; body: any }) => Promise<{
    status: number;
    body: unknown;
    headers?: Record<string, string>;
  }>,
): Promise<{ baseUrl: string; requests: Array<{ url: string; body: any; headers: http.IncomingHttpHeaders }>; close(): Promise<void> }> {
  const requests: Array<{ url: string; body: any; headers: http.IncomingHttpHeaders }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : (c as Buffer));
    const raw = Buffer.concat(chunks).toString("utf8");
    const parsed = raw ? JSON.parse(raw) : {};
    requests.push({ url: req.url ?? "/", body: parsed, headers: { ...req.headers } });
    const out = await handler({ method: req.method ?? "POST", url: req.url ?? "/", headers: req.headers, body: parsed });
    res.statusCode = out.status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    for (const [k, v] of Object.entries(out.headers ?? {})) res.setHeader(k, v);
    res.end(JSON.stringify(out.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("P2-A: 智能路由、限流、出站脱敏中间件、轻量流水与扩展端点", () => {
  it("向后兼容：旧 config.json 无新增字段零破坏加载，默认 priority 且 maxAttempts 保持 2（TC-012 不变量）", async () => {
    const u1 = new MockLlmUpstream("openai_chat");
    const u2 = new MockLlmUpstream("openai_chat");
    const u3 = new MockLlmUpstream("openai_chat");
    await Promise.all([u1.start(), u2.start(), u3.start()]);
    const h = await createGatewayHarness();
    try {
      const rpc = <T = any>(name: string, input: unknown) => h.sandbox.host.invokeRpc<unknown, T>(name, input);
      const a1 = (await rpc("pcc.providers.upsert_account", { label: "A1", protocol: "openai_chat", baseUrl: u1.baseUrl, apiKey: "sk-legacy-key-0001" })).account.accountId;
      const a2 = (await rpc("pcc.providers.upsert_account", { label: "A2", protocol: "openai_chat", baseUrl: u2.baseUrl, apiKey: "sk-legacy-key-0002" })).account.accountId;
      const a3 = (await rpc("pcc.providers.upsert_account", { label: "A3", protocol: "openai_chat", baseUrl: u3.baseUrl, apiKey: "sk-legacy-key-0003" })).account.accountId;

      // 模拟旧版 config.json 路由组（无 strategy / maxAttempts / outboundPolicy / member 扩展字段）
      await h.handle.store.mutate((sec) => {
        sec.groups.push({
          groupId: "grp_legacy_v1",
          name: "Legacy Group",
          modelAlias: "legacy-alias",
          members: [
            { accountId: a1, upstreamModel: "m1" },
            { accountId: a2, upstreamModel: "m2" },
            { accountId: a3, upstreamModel: "m3" },
          ],
        });
        return sec;
      });

      const listRes = await rpc("pcc.providers.list", {});
      const g = listRes.groups.find((item: any) => item.groupId === "grp_legacy_v1");
      assert.ok(g);
      assert.equal(g.strategy, undefined);
      assert.equal(g.maxAttempts, undefined);

      // 主号与一备 503：未设 maxAttempts 时严格最多尝试 2 个，绝不请求第 3 成员
      u1.enqueueBehavior({ mode: "http_error", httpStatus: 503 });
      u2.enqueueBehavior({ mode: "http_error", httpStatus: 503 });
      const res = await postJson(h.port, h.gatewayToken, "/v1/chat/completions", {
        model: "legacy-alias",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      });
      assert.equal(res.status, 503);
      assert.equal(u1.requests.length, 1);
      assert.equal(u2.requests.length, 1);
      assert.equal(u3.requests.length, 0, "缺省 maxAttempts 必须保持 2，不得请求第 3 个备号");
    } finally {
      await h.cleanup();
      await Promise.all([u1.close(), u2.close(), u3.close()]);
    }
  });

  it("4 种路由策略（priority/weighted/round_robin/lowest_latency）+ maxAttempts=3 + modelRewriteRules + 非法/ReDoS 正则拒绝", async () => {
    const u1 = new MockLlmUpstream("openai_chat");
    const u2 = new MockLlmUpstream("openai_chat");
    const u3 = new MockLlmUpstream("openai_chat");
    u1.setDefaultBehavior({ mode: "fast_text", includeTools: false });
    u2.setDefaultBehavior({ mode: "fast_text", includeTools: false });
    u3.setDefaultBehavior({ mode: "fast_text", includeTools: false });
    await Promise.all([u1.start(), u2.start(), u3.start()]);
    const h = await createGatewayHarness();
    try {
      const rpc = <T = any>(name: string, input: unknown) => h.sandbox.host.invokeRpc<unknown, T>(name, input);
      const a1 = (await rpc("pcc.providers.upsert_account", { label: "U1", protocol: "openai_chat", baseUrl: u1.baseUrl, apiKey: "sk-strat-key-0001" })).account.accountId;
      const a2 = (await rpc("pcc.providers.upsert_account", { label: "U2", protocol: "openai_chat", baseUrl: u2.baseUrl, apiKey: "sk-strat-key-0002" })).account.accountId;
      const a3 = (await rpc("pcc.providers.upsert_account", { label: "U3", protocol: "openai_chat", baseUrl: u3.baseUrl, apiKey: "sk-strat-key-0003" })).account.accountId;

      // 1) 非法正则与 ReDoS 拒绝（零写盘）
      const configBefore = await fs.readFile(h.runtime.ctx.paths.configPath(), "utf8");
      const badSyntax = await rpc("pcc.providers.upsert_group", {
        name: "BadRegex1",
        modelAlias: "bad-regex-1",
        modelRewriteRules: [{ pattern: "[unclosed", replacement: "x" }],
        members: [{ accountId: a1, upstreamModel: "m1" }],
      });
      assert.equal(badSyntax.ok, false);
      assert.equal(badSyntax.code, "INVALID_REGEX_RULE");

      const redosReject = await rpc("pcc.providers.upsert_group", {
        name: "BadRegex2",
        modelAlias: "bad-regex-2",
        modelRewriteRules: [{ pattern: "(a+)+$", replacement: "x" }],
        members: [{ accountId: a1, upstreamModel: "m1" }],
      });
      assert.equal(redosReject.ok, false);
      assert.equal(redosReject.code, "INVALID_REGEX_RULE");
      assert.equal(await fs.readFile(h.runtime.ctx.paths.configPath(), "utf8"), configBefore);
      assert.equal(validateSafeRegexPattern("(a+)+").ok, false);
      assert.equal(validateSafeRegexPattern("^gpt-4o(-mini)?$").ok, true);

      // 2) round_robin：A -> B -> C -> A
      await rpc("pcc.providers.upsert_group", {
        name: "RR",
        modelAlias: "grp-rr",
        strategy: "round_robin",
        members: [
          { accountId: a1, upstreamModel: "m1" },
          { accountId: a2, upstreamModel: "m2" },
          { accountId: a3, upstreamModel: "m3" },
        ],
      });
      for (let i = 0; i < 4; i += 1) {
        const res = await postJson(h.port, h.gatewayToken, "/v1/chat/completions", {
          model: "grp-rr",
          stream: false,
          messages: [{ role: "user", content: `rr-${i}` }],
        });
        assert.equal(res.status, 200);
      }
      assert.equal(u1.requests.length, 2);
      assert.equal(u2.requests.length, 1);
      assert.equal(u3.requests.length, 1);

      // 3) weighted（3:1）：4 次请求严格 3 次落 U1、1 次落 U2
      u1.reset();
      u2.reset();
      await rpc("pcc.providers.upsert_group", {
        name: "Weighted",
        modelAlias: "grp-weighted",
        strategy: "weighted",
        members: [
          { accountId: a1, upstreamModel: "m1", weight: 3 },
          { accountId: a2, upstreamModel: "m2", weight: 1 },
        ],
      });
      for (let i = 0; i < 4; i += 1) {
        const res = await postJson(h.port, h.gatewayToken, "/v1/chat/completions", {
          model: "grp-weighted",
          stream: false,
          messages: [{ role: "user", content: `w-${i}` }],
        });
        assert.equal(res.status, 200);
      }
      assert.equal(u1.requests.length, 3);
      assert.equal(u2.requests.length, 1);

      // 4) lowest_latency：冷启动先探测 U1(慢) 与 U2(快)，随后稳定走最快成员 U2
      u1.reset();
      u2.reset();
      await rpc("pcc.providers.upsert_group", {
        name: "LowestLat",
        modelAlias: "grp-lat",
        strategy: "lowest_latency",
        members: [
          { accountId: a1, upstreamModel: "lat-m1" },
          { accountId: a2, upstreamModel: "lat-m2" },
        ],
      });
      // 预热延迟样本模拟 U1 慢 (250ms) / U2 快 (15ms)
      h.handle.gateway.latencyTracker.recordSuccess(a1, "lat-m1", { ttftMs: 250, durationMs: 260 });
      h.handle.gateway.latencyTracker.recordSuccess(a2, "lat-m2", { ttftMs: 15, durationMs: 20 });
      for (let i = 0; i < 3; i += 1) {
        const res = await postJson(h.port, h.gatewayToken, "/v1/chat/completions", {
          model: "grp-lat",
          stream: false,
          messages: [{ role: "user", content: `lat-${i}` }],
        });
        assert.equal(res.status, 200);
      }
      assert.equal(u1.requests.length, 0);
      assert.equal(u2.requests.length, 3);

      // 5) maxAttempts=3 多备切换 + modelRewriteRules 模型改写
      u1.reset();
      u2.reset();
      u3.reset();
      await rpc("pcc.providers.upsert_group", {
        name: "Failover3",
        modelAlias: "grp-f3",
        strategy: "priority",
        maxAttempts: 3,
        modelRewriteRules: [{ pattern: "^raw-(.+)$", replacement: "rewritten-$1" }],
        members: [
          { accountId: a1, upstreamModel: "raw-alpha" },
          { accountId: a2, upstreamModel: "raw-beta" },
          { accountId: a3, upstreamModel: "raw-gamma" },
        ],
      });
      u1.enqueueBehavior({ mode: "http_error", httpStatus: 503 });
      u2.enqueueBehavior({ mode: "http_error", httpStatus: 502 });
      const res3 = await postJson(h.port, h.gatewayToken, "/v1/chat/completions", {
        model: "grp-f3",
        stream: false,
        messages: [{ role: "user", content: "failover to third" }],
      });
      assert.equal(res3.status, 200);
      assert.equal(u1.requests.length, 1);
      assert.equal(u2.requests.length, 1);
      assert.equal(u3.requests.length, 1);
      assert.equal(u3.requests[0]!.body.model, "rewritten-gamma", "modelRewriteRules 必须将 raw-gamma 改写为 rewritten-gamma");
    } finally {
      await h.cleanup();
      await Promise.all([u1.close(), u2.close(), u3.close()]);
    }
  });

  it("能力路由：带图跳过 vision:false，全不满足回 400 零上游请求零冷却；超 maxContextTokens 跳过", async () => {
    const uNoVision = new MockLlmUpstream("openai_chat");
    const uVision = new MockLlmUpstream("openai_chat");
    uNoVision.setDefaultBehavior({ mode: "fast_text", includeTools: false });
    uVision.setDefaultBehavior({ mode: "fast_text", includeTools: false });
    await Promise.all([uNoVision.start(), uVision.start()]);
    const h = await createGatewayHarness();
    try {
      const rpc = <T = any>(name: string, input: unknown) => h.sandbox.host.invokeRpc<unknown, T>(name, input);
      const aNoVis = (await rpc("pcc.providers.upsert_account", { label: "NoVis", protocol: "openai_chat", baseUrl: uNoVision.baseUrl, apiKey: "sk-cap-key-0001" })).account.accountId;
      const aVis = (await rpc("pcc.providers.upsert_account", { label: "Vis", protocol: "openai_chat", baseUrl: uVision.baseUrl, apiKey: "sk-cap-key-0002" })).account.accountId;

      await rpc("pcc.providers.upsert_group", {
        name: "CapMix",
        modelAlias: "cap-mix",
        members: [
          { accountId: aNoVis, upstreamModel: "text-only", capabilities: { vision: false, maxContextTokens: 50 } },
          { accountId: aVis, upstreamModel: "vision-pro", capabilities: { vision: true, maxContextTokens: 100_000 } },
        ],
      });

      const imagePayload = {
        model: "cap-mix",
        stream: false,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "describe image" },
              { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
            ],
          },
        ],
      };
      const okVis = await postJson(h.port, h.gatewayToken, "/v1/chat/completions", imagePayload);
      assert.equal(okVis.status, 200);
      assert.equal(uNoVision.requests.length, 0, "带图请求必须跳过 vision:false 成员");
      assert.equal(uVision.requests.length, 1);

      // 超长上下文跳过 maxContextTokens=50 的主号直达备号
      uNoVision.reset();
      uVision.reset();
      const longTextRes = await postJson(h.port, h.gatewayToken, "/v1/chat/completions", {
        model: "cap-mix",
        stream: false,
        messages: [{ role: "user", content: "x".repeat(400) }], // ~100 tokens > 50
      });
      assert.equal(longTextRes.status, 200);
      assert.equal(uNoVision.requests.length, 0);
      assert.equal(uVision.requests.length, 1);

      // 全部 vision:false -> 400 CAPABILITY_UNSUPPORTED，零上游请求，零冷却
      await rpc("pcc.providers.upsert_group", {
        name: "NoVisAll",
        modelAlias: "cap-novis-all",
        members: [{ accountId: aNoVis, upstreamModel: "text-only", capabilities: { vision: false } }],
      });
      uNoVision.reset();
      const failVis = await postJson(h.port, h.gatewayToken, "/v1/chat/completions", {
        ...imagePayload,
        model: "cap-novis-all",
      });
      assert.equal(failVis.status, 400);
      assert.equal(failVis.json.error.code, "CAPABILITY_UNSUPPORTED");
      assert.equal(uNoVision.requests.length, 0);
      assert.equal(h.handle.store.getAccountSnapshot(aNoVis)?.state, "active", "能力不匹配绝不得冷却账号");
    } finally {
      await h.cleanup();
      await Promise.all([uNoVision.close(), uVision.close()]);
    }
  });

  it("限流负例：rpmLimit/maxConcurrency 切备号与全限流 429，异常与断流后并发槽位 100% 归还无泄露", async () => {
    const u1 = new MockLlmUpstream("openai_chat");
    const u2 = new MockLlmUpstream("openai_chat");
    u1.setDefaultBehavior({ mode: "fast_text", includeTools: false });
    u2.setDefaultBehavior({ mode: "fast_text", includeTools: false });
    await Promise.all([u1.start(), u2.start()]);
    const h = await createGatewayHarness();
    try {
      const rpc = <T = any>(name: string, input: unknown) => h.sandbox.host.invokeRpc<unknown, T>(name, input);
      const a1 = (await rpc("pcc.providers.upsert_account", { label: "RL1", protocol: "openai_chat", baseUrl: u1.baseUrl, apiKey: "sk-rl-key-0001" })).account.accountId;
      const a2 = (await rpc("pcc.providers.upsert_account", { label: "RL2", protocol: "openai_chat", baseUrl: u2.baseUrl, apiKey: "sk-rl-key-0002" })).account.accountId;

      const rpmGrp = (
        await rpc("pcc.providers.upsert_group", {
          name: "RpmGroup",
          modelAlias: "rl-rpm",
          members: [
            { accountId: a1, upstreamModel: "m1", rpmLimit: 1 },
            { accountId: a2, upstreamModel: "m2", rpmLimit: 1 },
          ],
        })
      ).group;

      // 第 1 次走 a1，第 2 次跳过限流 a1 走 a2，第 3 次全限流回 429 且账号保持 active
      const r1 = await postJson(h.port, h.gatewayToken, "/v1/chat/completions", { model: "rl-rpm", stream: false, messages: [{ role: "user", content: "1" }] });
      const r2 = await postJson(h.port, h.gatewayToken, "/v1/chat/completions", { model: "rl-rpm", stream: false, messages: [{ role: "user", content: "2" }] });
      const r3 = await postJson(h.port, h.gatewayToken, "/v1/chat/completions", { model: "rl-rpm", stream: false, messages: [{ role: "user", content: "3" }] });
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 429);
      assert.equal(r3.json.error.code, "RATE_LIMITED");
      assert.equal(u1.requests.length, 1);
      assert.equal(u2.requests.length, 1);
      assert.equal(h.handle.store.getAccountSnapshot(a1)?.state, "active", "本地限流绝不得标 auth_expired 或冷却");
      assert.equal(h.handle.store.getAccountSnapshot(a2)?.state, "active");

      // 推进时钟 61s 后滑动窗自动恢复
      h.sandbox.clock.advanceBy(61_000);
      const r4 = await postJson(h.port, h.gatewayToken, "/v1/chat/completions", { model: "rl-rpm", stream: false, messages: [{ role: "user", content: "4" }] });
      assert.equal(r4.status, 200);

      // maxConcurrency=1：在途占用时并发第 2 请求跳过 a1 走 a2；第 1 请求 500 报错后并发槽位 100% 归还
      u1.reset();
      u2.reset();
      const concGrp = (
        await rpc("pcc.providers.upsert_group", {
          name: "ConcGroup",
          modelAlias: "rl-conc",
          members: [
            { accountId: a1, upstreamModel: "cm1", maxConcurrency: 1 },
            { accountId: a2, upstreamModel: "cm2", maxConcurrency: 1 },
          ],
        })
      ).group;
      const holdLatch = createDeferred<void>();
      u1.enqueueBehavior({ mode: "http_error", httpStatus: 400, holdBeforeRespond: holdLatch.promise });
      const req1Promise = postJson(h.port, h.gatewayToken, "/v1/chat/completions", {
        model: "rl-conc",
        stream: false,
        messages: [{ role: "user", content: "inflight" }],
      });
      // 等待 req1 到达 u1
      while (u1.requests.length < 1) {
        await new Promise((r) => setImmediate(r));
      }
      const rateKey1 = `${concGrp.groupId}:${a1}:cm1`;
      assert.equal(h.handle.gateway.rateLimiter.getInFlight(rateKey1), 1);

      // req2 并发进来 -> 命中 a1 maxConcurrency 跳过直达 a2
      const req2Res = await postJson(h.port, h.gatewayToken, "/v1/chat/completions", {
        model: "rl-conc",
        stream: false,
        messages: [{ role: "user", content: "second" }],
      });
      assert.equal(req2Res.status, 200);
      assert.equal(u2.requests.length, 1);

      // 释放 req1（返回 400 失败）-> 并发槽位必须归零
      holdLatch.resolve();
      const req1Res = await req1Promise;
      assert.equal(req1Res.status, 400);
      assert.equal(h.handle.gateway.rateLimiter.getInFlight(rateKey1), 0, "上游异常返回后并发槽位必须 100% 归还");
      assert.equal(h.handle.gateway.rateLimiter.getInFlight(`${rpmGrp.groupId}:${a1}:m1`), 0);
    } finally {
      await h.cleanup();
      await Promise.all([u1.close(), u2.close()]);
    }
  });

  it("出站脱敏负例（off/redact/block）：redact 绝不破坏 thinking.signature/max_tokens/tool_use.id/base64，流水<=100 且零明文泄露", async () => {
    const uAnthropic = new MockLlmUpstream("anthropic_messages");
    uAnthropic.setDefaultBehavior({ mode: "fast_text", includeTools: false });
    await uAnthropic.start();
    const h = await createGatewayHarness();
    try {
      const rpc = <T = any>(name: string, input: unknown) => h.sandbox.host.invokeRpc<unknown, T>(name, input);
      const aId = (await rpc("pcc.providers.upsert_account", {
        label: "AnthMain",
        protocol: "anthropic_messages",
        baseUrl: uAnthropic.baseUrl,
        apiKey: "sk-ant-upstream-key-1234567890",
      })).account.accountId;

      const leakedSecret = "sk-proj-SUPERSECRETVALUE999999";
      const customToken = "INTERNAL_EMP_88481234";
      const thinkingSig = "sig_crypto_must_not_be_masked_12345";
      const toolId = "toolu_preserve_id_001";
      const imgB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

      // 1) 默认 off 直通
      await rpc("pcc.providers.upsert_group", {
        name: "RedOff",
        modelAlias: "red-off",
        members: [{ accountId: aId, upstreamModel: "claude-sonnet-4" }],
      });
      const offRes = await postJson(h.port, h.gatewayToken, "/v1/messages", {
        model: "red-off",
        max_tokens: 256,
        messages: [{ role: "user", content: `key=${leakedSecret}` }],
      });
      assert.equal(offRes.status, 200);
      assert.ok(JSON.stringify(uAnthropic.requests[0]!.body).includes(leakedSecret), "默认 off 模式必须零开销直通");

      // 2) redact 模式 + 路由组覆写（prefix/suffix/defaultTemperature/defaultReasoningEffort）
      uAnthropic.reset();
      await rpc("pcc.providers.upsert_group", {
        name: "RedRedact",
        modelAlias: "red-redact",
        outboundPolicy: {
          redactionMode: "redact",
          customPatterns: ["INTERNAL_EMP_\\d{8}"],
          systemPromptPrefix: "[PREFIX]",
          systemPromptSuffix: "[SUFFIX]",
          defaultTemperature: 0.3,
        },
        members: [{ accountId: aId, upstreamModel: "claude-sonnet-4" }],
      });
      const redactRes = await postJson(h.port, h.gatewayToken, "/v1/messages", {
        model: "red-redact",
        max_tokens: 512,
        system: `sys ${leakedSecret}`,
        messages: [
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "step 1", signature: thinkingSig },
              { type: "tool_use", id: toolId, name: "fetch_doc", input: { token_param: "keep-key-name", q: "ok" } },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: toolId, content: `result has ${customToken}` },
              { type: "text", text: `user leaked ${leakedSecret}` },
              { type: "image", source: { type: "base64", media_type: "image/png", data: imgB64 } },
            ],
          },
        ],
      });
      assert.equal(redactRes.status, 200);
      const sentBody = uAnthropic.requests[0]!.body;
      const sentStr = JSON.stringify(sentBody);
      assert.equal(sentStr.includes(leakedSecret), false, "正文与系统提示里的明文密钥必须被脱敏");
      assert.equal(sentStr.includes(customToken), false, "customPatterns 命中的敏感串必须被脱敏");
      assert.equal(sentBody.max_tokens, 512, "max_tokens 严禁被破坏");
      assert.equal(sentBody.temperature, 0.3, "defaultTemperature 必须在未指定时填充");
      assert.ok(sentStr.includes("[PREFIX]") && sentStr.includes("[SUFFIX]"), "systemPromptPrefix/Suffix 必须生效");
      assert.ok(sentStr.includes(thinkingSig), "thinking.signature 严禁被脱敏掩码");
      assert.ok(sentStr.includes(toolId), "tool_use.id 严禁被脱敏掩码");
      assert.ok(sentStr.includes("token_param"), "tool_use.input 结构键名严禁被脱敏破坏");
      assert.ok(sentStr.includes(imgB64), "image base64 严禁被修改");

      // 3) block 模式 -> 400 OUTBOUND_REDACTION_BLOCKED，零上游请求、零冷却、零明文回显
      uAnthropic.reset();
      const blkGrp = (
        await rpc("pcc.providers.upsert_group", {
          name: "RedBlock",
          modelAlias: "red-block",
          outboundPolicy: { redactionMode: "block", customPatterns: ["INTERNAL_EMP_\\d{8}"] },
          members: [{ accountId: aId, upstreamModel: "claude-sonnet-4" }],
        })
      ).group;
      const blockRes = await postJson(h.port, h.gatewayToken, "/v1/messages", {
        model: "red-block",
        max_tokens: 128,
        messages: [{ role: "user", content: `secret ${leakedSecret} and ${customToken}` }],
      });
      assert.equal(blockRes.status, 400);
      assert.equal(blockRes.json.error.code, "OUTBOUND_REDACTION_BLOCKED");
      assert.equal(JSON.stringify(blockRes.json).includes(leakedSecret), false);
      assert.equal(JSON.stringify(blockRes.json).includes(customToken), false);
      assert.equal(uAnthropic.requests.length, 0, "block 模式必须零上游请求");
      assert.equal(h.handle.store.getAccountSnapshot(aId)?.state, "active", "block 拦截绝不得冷却账号");

      // 4) 核验 pcc.providers.gateway_events 流水不含敏感明文，且环形缓冲上限严格 <= 100
      const evRes = await rpc("pcc.providers.gateway_events", { limit: 20, groupId: blkGrp.groupId });
      assert.equal(evRes.ok, true);
      assert.equal(evRes.capacity, 100);
      assert.equal(evRes.events.length, 1);
      assert.equal(evRes.events[0].redactionAction, "block");
      assert.ok(evRes.events[0].redactionHits >= 2);
      assert.equal(evRes.events[0].errorCode, "OUTBOUND_REDACTION_BLOCKED");
      assert.equal(JSON.stringify(evRes.events).includes(leakedSecret), false);
      assert.equal(JSON.stringify(evRes.events).includes(customToken), false);

      const ring = new GatewayEventBuffer(new Redactor(), 100);
      for (let i = 0; i < 115; i += 1) {
        ring.record({
          timestamp: "2026-12-01T00:00:00Z",
          path: "/v1/chat/completions",
          inboundProtocol: "openai_chat",
          model: `m-${i}`,
          attempts: 1,
          failoverCount: 0,
          statusCode: 200,
          durationMs: 5,
        });
      }
      const listed = ring.list();
      assert.equal(listed.length, 100, "内存流水缓冲上限必须严格 <= 100");
      assert.equal(listed[0]!.model, "m-114");
      assert.equal(listed[99]!.model, "m-15");
    } finally {
      await h.cleanup();
      await uAnthropic.close();
    }
  });

  it("扩展端点：/v1/embeddings 透传+Failover+413 门禁，/v1/messages/count_tokens 透传与本地回退估算", async () => {
    let emb1Calls = 0;
    const emb1 = await startCustomJsonServer(async () => {
      emb1Calls += 1;
      return { status: 503, body: { error: { message: "emb1 busy" } } };
    });
    const emb2 = await startCustomJsonServer(async ({ body }) => ({
      status: 200,
      body: {
        object: "list",
        model: body.model,
        data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3] }],
        usage: { prompt_tokens: 4, total_tokens: 4 },
      },
    }));
    let anthCountStatus = 200;
    const anthServer = await startCustomJsonServer(async ({ url }) => {
      if (url.includes("/count_tokens")) {
        if (anthCountStatus !== 200) {
          return { status: anthCountStatus, body: { type: "error", error: { type: "not_found_error", message: "unsupported" } } };
        }
        return { status: 200, body: { input_tokens: 42 } };
      }
      return { status: 200, body: { id: "msg_1", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } } };
    });

    const h = await createGatewayHarness({ maxGatewayBodyBytes: 4096 });
    try {
      const rpc = <T = any>(name: string, input: unknown) => h.sandbox.host.invokeRpc<unknown, T>(name, input);
      const aEmb1 = (await rpc("pcc.providers.upsert_account", { label: "Emb1", protocol: "openai_chat", baseUrl: emb1.baseUrl, apiKey: "sk-emb-key-0001" })).account.accountId;
      const aEmb2 = (await rpc("pcc.providers.upsert_account", { label: "Emb2", protocol: "openai_chat", baseUrl: emb2.baseUrl, apiKey: "sk-emb-key-0002" })).account.accountId;
      const aAnth = (await rpc("pcc.providers.upsert_account", { label: "Anth", protocol: "anthropic_messages", baseUrl: anthServer.baseUrl, apiKey: "sk-ant-count-0001" })).account.accountId;

      await rpc("pcc.providers.upsert_group", {
        name: "EmbGroup",
        modelAlias: "text-embed-fast",
        members: [
          { accountId: aEmb1, upstreamModel: "text-embedding-3-small" },
          { accountId: aEmb2, upstreamModel: "text-embedding-3-small" },
        ],
      });
      await rpc("pcc.providers.upsert_group", {
        name: "AnthGroup",
        modelAlias: "claude-count",
        members: [{ accountId: aAnth, upstreamModel: "claude-3-5-sonnet" }],
      });
      await rpc("pcc.providers.upsert_group", {
        name: "OpenAiCountGroup",
        modelAlias: "gpt-count",
        members: [{ accountId: aEmb2, upstreamModel: "gpt-4o" }],
      });

      // 1) /v1/embeddings 主号 503 自动 Failover 到备号并返回规范向量结果
      const embRes = await postJson(h.port, h.gatewayToken, "/v1/embeddings", {
        model: "text-embed-fast",
        input: "hello embeddings",
      });
      assert.equal(embRes.status, 200);
      assert.equal(emb1Calls, 1);
      assert.equal(emb2.requests.length, 1);
      assert.equal(emb2.requests[0]!.url, "/v1/embeddings");
      assert.deepEqual(embRes.json.data[0].embedding, [0.1, 0.2, 0.3]);

      // 2) /v1/embeddings 413 门禁
      const embBig = await postJson(h.port, h.gatewayToken, "/v1/embeddings", {
        model: "text-embed-fast",
        input: "a".repeat(5000),
      });
      assert.equal(embBig.status, 413);

      // 3) /v1/embeddings 目标组仅 Anthropic 账号 -> 400 EMBEDDINGS_UNSUPPORTED
      const embUnsup = await postJson(h.port, h.gatewayToken, "/v1/embeddings", {
        model: "claude-count",
        input: "hello",
      });
      assert.equal(embUnsup.status, 400);
      assert.equal(embUnsup.json.error.code, "EMBEDDINGS_UNSUPPORTED");

      // 4) /v1/messages/count_tokens 命中 Anthropic 上游 -> 透传返回精确 input_tokens=42
      const cntProxy = await postJson(h.port, h.gatewayToken, "/v1/messages/count_tokens", {
        model: "claude-count",
        messages: [{ role: "user", content: "count me please" }],
      });
      assert.equal(cntProxy.status, 200);
      assert.equal(cntProxy.json.input_tokens, 42);
      assert.equal(cntProxy.json.estimated, undefined);

      // 5) Anthropic 上游返回 404 不支持 count_tokens -> 平滑回退本地确定性估算且不冷却账号
      anthCountStatus = 404;
      const cntFallback404 = await postJson(h.port, h.gatewayToken, "/v1/messages/count_tokens", {
        model: "claude-count",
        messages: [{ role: "user", content: "hello world 12345" }],
      });
      assert.equal(cntFallback404.status, 200);
      assert.equal(typeof cntFallback404.json.input_tokens, "number");
      assert.ok(cntFallback404.json.input_tokens > 0);
      assert.equal(cntFallback404.json.estimated, true);
      assert.equal(h.handle.store.getAccountSnapshot(aAnth)?.state, "active", "count_tokens 404 回退绝不得冷却账号");

      // 6) 非 Anthropic 上游（OpenAI）-> 零上游请求直接返回本地估算，且写入轻量流水
      const emb2CountBefore = emb2.requests.length;
      const cntLocal = await postJson(h.port, h.gatewayToken, "/v1/messages/count_tokens", {
        model: "gpt-count",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "你好世界" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
            ],
          },
        ],
      });
      assert.equal(cntLocal.status, 200);
      assert.ok(cntLocal.json.input_tokens >= 1000, "多模态块应计入基础 Token 开销");
      assert.equal(cntLocal.json.estimated, true);
      assert.equal(emb2.requests.length, emb2CountBefore, "非 Anthropic 上游不应发上游请求");

      const events = await rpc("pcc.providers.gateway_events", { limit: 10 });
      assert.ok(events.events.some((e: any) => e.inboundProtocol === "anthropic_count_tokens" && e.outboundProtocol === "local_fallback"));
      assert.ok(events.events.some((e: any) => e.inboundProtocol === "openai_embeddings" && e.statusCode === 200 && e.failoverCount === 1));
    } finally {
      await h.cleanup();
      await Promise.all([emb1.close(), emb2.close(), anthServer.close()]);
    }
  });

  it("CR-P1-1 回归：prepareActiveCandidateAuth 期间客户端断开不发上游请求、迅速结束且并发槽位归零", async () => {
    const u1 = new MockLlmUpstream("openai_chat");
    u1.setDefaultBehavior({ mode: "fast_text", includeTools: false });
    await u1.start();
    const h = await createGatewayHarness();
    try {
      const rpc = <T = any>(name: string, input: unknown) => h.sandbox.host.invokeRpc<unknown, T>(name, input);
      const a1 = (
        await rpc("pcc.providers.upsert_account", {
          label: "AbortOAuth",
          protocol: "openai_chat",
          baseUrl: u1.baseUrl,
          apiKey: "sk-abort-init-0001",
        })
      ).account.accountId;
      // 切换为 OAuth 账号以触发 prepareActiveCandidateAuth 异步刷新路径
      await h.handle.store.mutate((sec) => {
        const acct = sec.accounts.find((item) => item.accountId === a1);
        if (acct) {
          acct.authType = "oauth";
          acct.oauthProvider = "codex";
        }
        return sec;
      });
      const grp = (
        await rpc("pcc.providers.upsert_group", {
          name: "AbortConcGroup",
          modelAlias: "abort-conc",
          members: [{ accountId: a1, upstreamModel: "gpt-4o", maxConcurrency: 1 }],
        })
      ).group;
      const rateKey = `${grp.groupId}:${a1}:gpt-4o`;

      const enteredAuth = createDeferred<void>();
      const releaseAuth = createDeferred<void>();
      const origNeedsRefresh = h.handle.oauth.needsProactiveRefresh.bind(h.handle.oauth);
      const origSingleflight = h.handle.oauth.refreshAccountTokenSingleflight.bind(h.handle.oauth);
      h.handle.oauth.needsProactiveRefresh = () => true;
      h.handle.oauth.refreshAccountTokenSingleflight = async () => {
        enteredAuth.resolve();
        await releaseAuth.promise;
        return { ok: true, accessToken: "sk-refreshed-after-abort-0001", applied: true, reason: "test_mock" };
      };

      const payload = Buffer.from(
        JSON.stringify({ model: "abort-conc", stream: false, messages: [{ role: "user", content: "abort me" }] }),
        "utf8",
      );
      const clientClosed = createDeferred<void>();
      const clientReq = http.request({
        hostname: "127.0.0.1",
        port: h.port,
        path: "/v1/chat/completions",
        method: "POST",
        headers: {
          authorization: `Bearer ${h.gatewayToken}`,
          "content-type": "application/json",
          "content-length": String(payload.byteLength),
        },
      });
      clientReq.on("error", () => {
        // 主动 destroy 引发的 ECONNRESET 属预期行为
      });
      clientReq.on("close", () => clientClosed.resolve());
      clientReq.write(payload);
      clientReq.end();

      // 等待服务端占槽并进入 prepareActiveCandidateAuth
      await enteredAuth.promise;
      assert.equal(h.handle.gateway.rateLimiter.getInFlight(rateKey), 1);

      // 主动断开客户端连接，并等待本机回环 FIN/RST 抵达服务端触发 clientAbort.abort()
      clientReq.destroy();
      await clientClosed.promise;
      await new Promise((r) => setTimeout(r, 30));

      const releaseStartMs = Date.now();
      releaseAuth.resolve();
      while (h.handle.gateway.rateLimiter.getInFlight(rateKey) > 0 && Date.now() - releaseStartMs < 2000) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const elapsedMs = Date.now() - releaseStartMs;

      assert.equal(u1.requests.length, 0, "客户端在鉴权期间已断开，严禁再发出上游请求");
      assert.ok(elapsedMs < 2000, `应在毫秒级收口而非卡死，实际耗时 ${elapsedMs}ms`);
      assert.equal(h.handle.gateway.rateLimiter.getInFlight(rateKey), 0, "并发槽位必须立即归零无泄露");

      // 恢复正常刷新行为后再次请求同一 maxConcurrency:1 成员，验证槽位可用
      h.handle.oauth.needsProactiveRefresh = origNeedsRefresh;
      h.handle.oauth.refreshAccountTokenSingleflight = origSingleflight;
      const followUp = await postJson(h.port, h.gatewayToken, "/v1/chat/completions", {
        model: "abort-conc",
        stream: false,
        messages: [{ role: "user", content: "after abort ok" }],
      });
      assert.equal(followUp.status, 200);
      assert.equal(h.handle.gateway.rateLimiter.getInFlight(rateKey), 0);
    } finally {
      await h.cleanup();
      await u1.close();
    }
  });

  it("CR-P1-2 回归：/v1/messages/count_tokens 仅白名单透传合法字段且非法 gs:// 媒体返回 400 零上游零冷却", async () => {
    const anthServer = await startCustomJsonServer(async () => ({
      status: 200,
      body: { input_tokens: 77 },
    }));
    const h = await createGatewayHarness();
    try {
      const rpc = <T = any>(name: string, input: unknown) => h.sandbox.host.invokeRpc<unknown, T>(name, input);
      const aAnth = (
        await rpc("pcc.providers.upsert_account", {
          label: "AnthCountWhitelist",
          protocol: "anthropic_messages",
          baseUrl: anthServer.baseUrl,
          apiKey: "sk-ant-wl-0001",
        })
      ).account.accountId;
      await rpc("pcc.providers.upsert_group", {
        name: "AnthTempGroup",
        modelAlias: "claude-count-wl",
        outboundPolicy: { defaultTemperature: 0.35 },
        members: [{ accountId: aAnth, upstreamModel: "claude-sonnet-4" }],
      });

      const okRes = await postJson(h.port, h.gatewayToken, "/v1/messages/count_tokens", {
        model: "claude-count-wl",
        max_tokens: 512,
        stream: true,
        top_p: 0.9,
        stop_sequences: ["END"],
        system: "be brief",
        messages: [{ role: "user", content: "hello count" }],
      });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.json.input_tokens, 77);
      assert.equal(anthServer.requests.length, 1);
      const sentBody = anthServer.requests[0]!.body as Record<string, unknown>;
      assert.equal(sentBody.model, "claude-sonnet-4");
      assert.ok(Array.isArray(sentBody.messages));
      assert.equal(sentBody.system, "be brief");
      for (const forbidden of ["temperature", "top_p", "top_k", "stop_sequences", "max_tokens", "stream", "output_config", "output_format"]) {
        assert.equal(forbidden in sentBody, false, `count_tokens 上游载荷不得包含非法字段 ${forbidden}`);
      }

      // 非法 gs:// 媒体触发 encodeUpstreamRequest 抛 GatewayValidationError -> 返回 400（非 500）、零上游请求、零冷却
      const gsRes = await postJson(h.port, h.gatewayToken, "/v1/messages/count_tokens", {
        model: "claude-count-wl",
        messages: [
          {
            role: "user",
            content: [{ type: "image", source: { type: "url", url: "gs://private-bucket/image.png" } }],
          },
        ],
      });
      assert.equal(gsRes.status, 400);
      assert.equal(gsRes.json.error.code, "UNSUPPORTED_MULTIMODAL_TARGET");
      assert.equal(anthServer.requests.length, 1, "GatewayValidationError 必须零上游请求");
      assert.equal(h.handle.store.getAccountSnapshot(aAnth)?.state, "active", "GatewayValidationError 绝不得冷却账号");
    } finally {
      await h.cleanup();
      await anthServer.close();
    }
  });

  it("CR-P1-3 回归：block 模式放行的洁净 200 请求流水 redactionAction 为 off，纯文本 document 块受脱敏保护", async () => {
    const uAnth = new MockLlmUpstream("anthropic_messages");
    uAnth.setDefaultBehavior({ mode: "fast_text", includeTools: false });
    await uAnth.start();
    const h = await createGatewayHarness();
    try {
      const rpc = <T = any>(name: string, input: unknown) => h.sandbox.host.invokeRpc<unknown, T>(name, input);
      const aId = (
        await rpc("pcc.providers.upsert_account", {
          label: "AnthCleanBlock",
          protocol: "anthropic_messages",
          baseUrl: uAnth.baseUrl,
          apiKey: "sk-ant-clean-block-0001",
        })
      ).account.accountId;
      const blkGrp = (
        await rpc("pcc.providers.upsert_group", {
          name: "CleanBlockGroup",
          modelAlias: "clean-block",
          outboundPolicy: { redactionMode: "block" },
          members: [{ accountId: aId, upstreamModel: "claude-sonnet-4" }],
        })
      ).group;

      // 1) 洁净 200 请求 -> redactionAction 必须记为 "off" 且 redactionHits === 0
      const cleanRes = await postJson(h.port, h.gatewayToken, "/v1/messages", {
        model: "clean-block",
        max_tokens: 128,
        messages: [{ role: "user", content: "hello clean world" }],
      });
      assert.equal(cleanRes.status, 200);
      const evRes = await rpc("pcc.providers.gateway_events", { limit: 5, groupId: blkGrp.groupId });
      assert.equal(evRes.events.length, 1);
      assert.equal(evRes.events[0].statusCode, 200);
      assert.equal(evRes.events[0].redactionAction, "off");
      assert.equal(evRes.events[0].redactionHits, 0);

      // 2) 纯文本 document 块含密钥 -> 被 block 拦截返回 400 且零新增上游请求（P2-1 防呆）
      const upstreamBefore = uAnth.requests.length;
      const docBlockRes = await postJson(h.port, h.gatewayToken, "/v1/messages", {
        model: "clean-block",
        max_tokens: 128,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "document",
                source: { type: "text", media_type: "text/plain", data: "leaked sk-proj-DOCSECRETVALUE999999" },
              },
            ],
          },
        ],
      });
      assert.equal(docBlockRes.status, 400);
      assert.equal(docBlockRes.json.error.code, "OUTBOUND_REDACTION_BLOCKED");
      assert.equal(uAnth.requests.length, upstreamBefore);
    } finally {
      await h.cleanup();
      await uAnth.close();
    }
  });
});
