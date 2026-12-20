import assert from "node:assert/strict";
import http, { type IncomingHttpHeaders } from "node:http";
import { describe, it } from "node:test";
import { pccContracts, providersDebugBridgeRpc } from "../../shared/rpc";
import {
  createProvidersModuleRegistrar,
  type ProviderProtocol,
  type ProvidersModuleHandle,
  type ProvidersModuleOptions,
} from "../../server/modules/providers";
import { createTestSandbox, type TestSandbox } from "../core/helpers/sandbox";
import { MockLlmUpstream, createDeferred } from "./fixtures/mock-upstream";

interface Harness {
  sandbox: TestSandbox;
  gatewayToken: string;
  handle: ProvidersModuleHandle;
  runtime: ReturnType<TestSandbox["createServer"]>;
  rpc: <T = any>(name: string, input: unknown) => Promise<T>;
  cleanup(): Promise<void>;
}

async function createHarness(options: ProvidersModuleOptions = {}): Promise<Harness> {
  const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-20T00:00:00Z" });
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
  const rotated = await sandbox.host.invokeRpc<Record<string, never>, { ok: true; epoch: number; masked: string }>(
    "pcc.runtime.rotate_token",
    {},
  );
  assert.equal(rotated.ok, true);
  const gatewayToken = runtime.ctx.secrets.get("gateway:local_bearer") ?? "";
  assert.ok(gatewayToken.length > 0);
  return {
    sandbox,
    gatewayToken,
    handle,
    runtime,
    rpc: <T = any>(name: string, input: unknown) => sandbox.host.invokeRpc<unknown, T>(name, input),
    async cleanup() {
      await sandbox.cleanup();
    },
  };
}

function assertNoSecretLeak(text: string, secret: string): void {
  const variants = [
    secret,
    encodeURIComponent(secret),
    Buffer.from(secret, "utf8").toString("base64"),
    JSON.stringify(secret).slice(1, -1),
  ];
  for (const variant of variants) {
    assert.equal(text.includes(variant), false, `调试输出泄露凭据变体: ${variant}`);
  }
}

const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function buildRichInboundPayload(protocol: ProviderProtocol, model: string): Record<string, unknown> {
  const schema = {
    type: "object",
    properties: { answer: { type: "string" } },
    required: ["answer"],
    additionalProperties: false,
  };
  if (protocol === "openai_chat") {
    return {
      model,
      messages: [
        { role: "system", content: "You are a helpful assistant." },
        {
          role: "user",
          content: [
            { type: "text", text: "Describe this image." },
            { type: "image_url", image_url: { url: `data:image/png;base64,${TINY_PNG_B64}` } },
          ],
        },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "lookup_weather",
            description: "Lookup weather",
            parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
          },
        },
      ],
      tool_choice: { type: "function", function: { name: "lookup_weather" } },
      response_format: {
        type: "json_schema",
        json_schema: { name: "weather_out", strict: true, schema },
      },
    };
  }
  if (protocol === "openai_responses") {
    return {
      model,
      instructions: "You are a helpful assistant.",
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "Describe this image." },
            { type: "input_image", image_url: `data:image/png;base64,${TINY_PNG_B64}` },
          ],
        },
      ],
      tools: [
        {
          type: "function",
          name: "lookup_weather",
          description: "Lookup weather",
          parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        },
      ],
      tool_choice: { type: "function", name: "lookup_weather" },
      text: {
        format: { type: "json_schema", name: "weather_out", strict: true, schema },
      },
    };
  }
  if (protocol === "anthropic_messages") {
    return {
      model,
      system: "You are a helpful assistant.",
      max_tokens: 256,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Describe this image." },
            { type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG_B64 } },
          ],
        },
      ],
      tools: [
        {
          name: "lookup_weather",
          description: "Lookup weather",
          input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        },
      ],
      tool_choice: { type: "tool", name: "lookup_weather" },
    };
  }
  // gemini
  return {
    systemInstruction: { parts: [{ text: "You are a helpful assistant." }] },
    contents: [
      {
        role: "user",
        parts: [
          { text: "Describe this image." },
          { inlineData: { mimeType: "image/png", data: TINY_PNG_B64 } },
        ],
      },
    ],
    tools: [
      {
        functionDeclarations: [
          {
            name: "lookup_weather",
            description: "Lookup weather",
            parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
          },
        ],
      },
    ],
    toolConfig: {
      functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["lookup_weather"] },
    },
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: schema,
    },
  };
}

async function startCustomRawServer(
  handler: (req: { url: string; headers: IncomingHttpHeaders; body: any }, res: http.ServerResponse) => void | Promise<void>,
): Promise<{
  baseUrl: string;
  requests: Array<{ url: string; headers: IncomingHttpHeaders; body: any }>;
  close(): Promise<void>;
}> {
  const requests: Array<{ url: string; headers: IncomingHttpHeaders; body: any }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : (c as Buffer));
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: any = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = raw;
    }
    requests.push({ url: req.url ?? "/", headers: { ...req.headers }, body });
    await handler({ url: req.url ?? "/", headers: req.headers, body }, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("P4-A · pcc.providers.debug_bridge（Dry-Run / Live Run / 脱敏 / 零副作用）", () => {
  it("pccContracts 正确导出 providersDebugBridge 契约", () => {
    assert.equal(pccContracts.providersDebugBridge, providersDebugBridgeRpc);
    assert.equal(providersDebugBridgeRpc.name, "pcc.providers.debug_bridge");
  });

  it("Dry-Run 覆盖 4×4 协议转换（含多模态/json_schema/tool_choice），且全程零上游网络请求", async () => {
    const protocols: ProviderProtocol[] = ["openai_chat", "openai_responses", "anthropic_messages", "gemini"];
    const upstreams = Object.fromEntries(protocols.map((p) => [p, new MockLlmUpstream(p)])) as Record<
      ProviderProtocol,
      MockLlmUpstream
    >;
    await Promise.all(protocols.map((p) => upstreams[p].start()));
    const h = await createHarness();

    try {
      const groupByProto: Record<ProviderProtocol, string> = {} as Record<ProviderProtocol, string>;
      for (const p of protocols) {
        const acct = await h.rpc("pcc.providers.upsert_account", {
          label: `Acct-${p}`,
          protocol: p,
          baseUrl: upstreams[p].baseUrl,
          apiKey: `sk-dryrun-matrix-${p}-0001`,
          models: [`model-${p}`],
        });
        assert.equal(acct.ok, true);
        const grp = await h.rpc("pcc.providers.upsert_group", {
          name: `Group-${p}`,
          modelAlias: `alias-${p}`,
          members: [{ accountId: acct.account.accountId, upstreamModel: `model-${p}` }],
        });
        assert.equal(grp.ok, true);
        groupByProto[p] = grp.group.groupId;
      }

      for (const inbound of protocols) {
        for (const outbound of protocols) {
          const payload = buildRichInboundPayload(inbound, `alias-${outbound}`);
          const res = await h.rpc("pcc.providers.debug_bridge", {
            inboundProtocol: inbound,
            groupId: groupByProto[outbound],
            mode: "dry_run",
            payload,
          });
          assert.equal(res.ok, true, `${inbound} -> ${outbound} 应成功返回`);
          assert.equal(res.mode, "dry_run");
          assert.equal(res.blockedByRedaction, false);
          assert.equal(res.validationError, undefined, `${inbound} -> ${outbound} 不应报 validationError`);
          assert.equal(res.outboundProtocol, outbound);
          assert.equal(res.outboundModel, `model-${outbound}`);
          assert.equal(res.selectedCandidate?.protocol, outbound);
          assert.ok(res.canonicalIr && typeof res.canonicalIr === "object");
          assert.ok(res.outboundPayload && typeof res.outboundPayload === "object");
          assert.equal(res.truncated, false);
          // 验证脱敏后零密钥泄露
          const serialized = JSON.stringify(res);
          assertNoSecretLeak(serialized, `sk-dryrun-matrix-${outbound}-0001`);
          assertNoSecretLeak(serialized, h.gatewayToken);
        }
      }

      // 断言 16 组 Dry-Run 全程零上游请求
      for (const p of protocols) {
        assert.equal(upstreams[p].requests.length, 0, `${p} 上游在 Dry-Run 下必须零请求`);
      }
      assert.equal(h.handle.gateway.getRecentEvents().length, 0, "Dry-Run 不得写入网关运行流水");
    } finally {
      await h.cleanup();
      await Promise.all(protocols.map((p) => upstreams[p].close()));
    }
  });

  it("Dry-Run 出站脱敏 redact 与 block（零明文回显、零上游请求）及不可直转 Gemini gs:// 返回结构化 validationError", async () => {
    const upstream = new MockLlmUpstream("openai_chat");
    await upstream.start();
    const h = await createHarness();
    const secretInPrompt = "sk-sensitive-user-prompt-secret-987654";
    const employeeId = "EMP-654321";

    try {
      const acct = await h.rpc("pcc.providers.upsert_account", {
        label: "OpenAI-Main",
        protocol: "openai_chat",
        baseUrl: upstream.baseUrl,
        apiKey: "sk-account-real-key-11223344",
      });
      const redactGroup = await h.rpc("pcc.providers.upsert_group", {
        name: "Redact-Grp",
        modelAlias: "alias-redact",
        outboundPolicy: {
          redactionMode: "redact",
          customPatterns: ["EMP-\\d{6}"],
        },
        members: [{ accountId: acct.account.accountId, upstreamModel: "gpt-4o" }],
      });
      const blockGroup = await h.rpc("pcc.providers.upsert_group", {
        name: "Block-Grp",
        modelAlias: "alias-block",
        outboundPolicy: {
          redactionMode: "block",
          customPatterns: ["EMP-\\d{6}"],
        },
        members: [{ accountId: acct.account.accountId, upstreamModel: "gpt-4o" }],
      });

      // 1. redact 模式：敏感内容脱敏，零明文泄露
      const redactRes = await h.rpc("pcc.providers.debug_bridge", {
        inboundProtocol: "openai_chat",
        groupId: redactGroup.group.groupId,
        mode: "dry_run",
        payload: {
          model: "alias-redact",
          messages: [{ role: "user", content: `My key is ${secretInPrompt} and id ${employeeId}` }],
        },
      });
      assert.equal(redactRes.ok, true);
      assert.equal(redactRes.blockedByRedaction, false);
      assert.equal(redactRes.redaction.mode, "redact");
      assert.equal(redactRes.redaction.action, "redact");
      assert.ok(redactRes.redaction.hits >= 2);
      const redactJson = JSON.stringify(redactRes);
      assertNoSecretLeak(redactJson, secretInPrompt);
      assertNoSecretLeak(redactJson, employeeId);
      assertNoSecretLeak(redactJson, "sk-account-real-key-11223344");
      assert.ok(redactJson.includes("[REDACTED]"));

      // 2. block 模式：直接阻断，零明文回显（canonicalIr 与 outboundPayload 必须缺省），即使 live 也不发上游
      const blockRes = await h.rpc("pcc.providers.debug_bridge", {
        inboundProtocol: "openai_chat",
        groupId: blockGroup.group.modelAlias,
        mode: "live",
        payload: {
          model: "alias-block",
          messages: [{ role: "user", content: `Secret ${secretInPrompt} / ${employeeId}` }],
        },
      });
      assert.equal(blockRes.ok, true);
      assert.equal(blockRes.blockedByRedaction, true);
      assert.equal(blockRes.redaction.mode, "block");
      assert.equal(blockRes.redaction.action, "block");
      assert.ok(blockRes.redaction.hits >= 2);
      assert.equal(blockRes.canonicalIr, undefined);
      assert.equal(blockRes.outboundPayload, undefined);
      const blockJson = JSON.stringify(blockRes);
      assertNoSecretLeak(blockJson, secretInPrompt);
      assertNoSecretLeak(blockJson, employeeId);

      // 3. 不可直转的 Gemini gs:// fileUri -> openai_chat：返回结构化 validationError 而非抛 500
      const gsRes = await h.rpc("pcc.providers.debug_bridge", {
        inboundProtocol: "gemini",
        groupId: redactGroup.group.groupId,
        mode: "dry_run",
        payload: {
          contents: [
            {
              role: "user",
              parts: [
                { text: "Read this GCS document" },
                { fileData: { mimeType: "application/pdf", fileUri: "gs://private-bucket/report.pdf" } },
              ],
            },
          ],
        },
      });
      assert.equal(gsRes.ok, true);
      assert.equal(gsRes.blockedByRedaction, false);
      assert.ok(gsRes.validationError, "应返回结构化 validationError");
      assert.ok(gsRes.validationError.code.length > 0);
      assert.equal(gsRes.outboundPayload, undefined);

      // 全程零上游网络请求、零账号冷却
      assert.equal(upstream.requests.length, 0);
      const acctSnap = h.handle.store.getAccountSnapshot(acct.account.accountId);
      assert.equal(acctSnap?.state, "active");
      assert.equal(acctSnap?.cooldownUntil, null);
    } finally {
      await h.cleanup();
      await upstream.close();
    }
  });

  it("Dry-Run 严格零冷却、零消耗 RPM/TPM 限流配额、零修改轮询/加权状态，且返回跳过摘要与 >64KB 截断保护", async () => {
    const u1 = new MockLlmUpstream("openai_chat");
    const u2 = new MockLlmUpstream("openai_chat");
    await Promise.all([u1.start(), u2.start()]);
    const h = await createHarness();

    try {
      const a1 = (
        await h.rpc("pcc.providers.upsert_account", {
          label: "RR-1",
          protocol: "openai_chat",
          baseUrl: u1.baseUrl,
          apiKey: "sk-rr-1-secret-0001",
        })
      ).account.accountId;
      const a2 = (
        await h.rpc("pcc.providers.upsert_account", {
          label: "RR-2",
          protocol: "openai_chat",
          baseUrl: u2.baseUrl,
          apiKey: "sk-rr-2-secret-0002",
        })
      ).account.accountId;

      const rrGrp = await h.rpc("pcc.providers.upsert_group", {
        name: "RR-Group",
        modelAlias: "rr-alias",
        strategy: "round_robin",
        members: [
          { accountId: a1, upstreamModel: "m1", rpmLimit: 1, tpmLimit: 500, capabilities: { vision: false } },
          { accountId: a2, upstreamModel: "m2", rpmLimit: 1, tpmLimit: 500, capabilities: { vision: true } },
        ],
      });

      const weightedGrp = await h.rpc("pcc.providers.upsert_group", {
        name: "Weighted-Group",
        modelAlias: "weighted-alias",
        strategy: "weighted",
        members: [
          { accountId: a1, upstreamModel: "m1", weight: 3 },
          { accountId: a2, upstreamModel: "m2", weight: 1 },
        ],
      });

      // 连续 5 次 round_robin Dry-Run：每次选中结果必须完全一致（不推进游标、不消耗 RPM/TPM）
      for (let i = 0; i < 5; i += 1) {
        const dr = await h.rpc("pcc.providers.debug_bridge", {
          inboundProtocol: "openai_chat",
          groupId: rrGrp.group.groupId,
          mode: "dry_run",
          payload: { model: "rr-alias", messages: [{ role: "user", content: "hello" }] },
        });
        assert.equal(dr.ok, true);
        assert.equal(dr.selectedCandidate?.accountId, a1, `第 ${i + 1} 次 Dry-Run 不得推进 round_robin 游标`);
      }

      // 连续 5 次 weighted Dry-Run：每次选中结果保持一致（不改写 SWRR 权重表）
      for (let i = 0; i < 5; i += 1) {
        const dr = await h.rpc("pcc.providers.debug_bridge", {
          inboundProtocol: "openai_chat",
          groupId: weightedGrp.group.groupId,
          mode: "dry_run",
          payload: { model: "weighted-alias", messages: [{ role: "user", content: "hello" }] },
        });
        assert.equal(dr.ok, true);
        assert.equal(dr.selectedCandidate?.accountId, a1);
      }

      // 多模态 Dry-Run 跳过 vision=false 的 a1 并选中 a2
      const visionDr = await h.rpc("pcc.providers.debug_bridge", {
        inboundProtocol: "openai_chat",
        groupId: rrGrp.group.groupId,
        mode: "dry_run",
        payload: {
          model: "rr-alias",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "see image" },
                { type: "image_url", image_url: { url: `data:image/png;base64,${TINY_PNG_B64}` } },
              ],
            },
          ],
        },
      });
      assert.equal(visionDr.ok, true);
      assert.equal(visionDr.selectedCandidate?.accountId, a2);
      assert.ok(
        visionDr.skippedCandidates.some((s: any) => s.accountId === a1 && s.reason === "vision_unsupported"),
        "应记录 vision_unsupported 跳过原因",
      );

      // 超 64KB 载荷触发安全截断并标 truncated: true
      const hugeText = "A".repeat(80_000);
      const truncDr = await h.rpc("pcc.providers.debug_bridge", {
        inboundProtocol: "openai_chat",
        groupId: weightedGrp.group.groupId,
        mode: "dry_run",
        payload: { model: "weighted-alias", messages: [{ role: "user", content: hugeText }] },
      });
      assert.equal(truncDr.ok, true);
      assert.equal(truncDr.truncated, true);
      assert.ok(Buffer.byteLength(JSON.stringify(truncDr.outboundPayload), "utf8") <= 65_536);

      // 此时立即发一次 Live 请求走 rr-alias：证明 RPM=1 未被 Dry-Run 消耗且 round_robin 仍从首成员 a1 开始
      u1.enqueueBehavior({ mode: "fast_text", includeTools: false });
      const liveFirst = await h.rpc("pcc.providers.debug_bridge", {
        inboundProtocol: "openai_chat",
        groupId: rrGrp.group.groupId,
        mode: "live",
        payload: { model: "rr-alias", messages: [{ role: "user", content: "live-check" }] },
      });
      assert.equal(liveFirst.ok, true);
      assert.equal(liveFirst.statusCode, 200);
      assert.equal(liveFirst.selectedCandidate?.accountId, a1);
      assert.equal(u1.requests.length, 1);

      // 验证 Live Failover：主成员返回 503 自动故障转移至备成员，attempts=2 且 failoverCount=1
      u1.enqueueBehavior({ mode: "http_error", httpStatus: 503, httpBody: { error: { message: "temporary unavailable" } } });
      u2.enqueueBehavior({ mode: "fast_text", includeTools: false });
      const liveFailover = await h.rpc("pcc.providers.debug_bridge", {
        inboundProtocol: "openai_chat",
        groupId: weightedGrp.group.groupId,
        mode: "live",
        payload: { model: "weighted-alias", messages: [{ role: "user", content: "failover-check" }] },
      });
      assert.equal(liveFailover.ok, true);
      assert.equal(liveFailover.statusCode, 200);
      assert.equal(liveFailover.attempts, 2);
      assert.equal(liveFailover.failoverCount, 1);
      assert.equal(liveFailover.selectedCandidate?.accountId, a2);

      // 异常边界：不存在组 / 停用组 / 超 2MB 载荷
      const notFound = await h.rpc("pcc.providers.debug_bridge", {
        inboundProtocol: "openai_chat",
        groupId: "nonexistent-group",
        mode: "dry_run",
        payload: { messages: [{ role: "user", content: "hi" }] },
      });
      assert.equal(notFound.ok, false);
      assert.equal(notFound.code, "GROUP_NOT_FOUND");

      await h.rpc("pcc.providers.toggle_group", { name: "Weighted-Group", disabled: true });
      const disabledRes = await h.rpc("pcc.providers.debug_bridge", {
        inboundProtocol: "openai_chat",
        groupId: weightedGrp.group.groupId,
        mode: "dry_run",
        payload: { messages: [{ role: "user", content: "hi" }] },
      });
      assert.equal(disabledRes.ok, false);
      assert.equal(disabledRes.code, "GROUP_DISABLED");

      const tooLarge = await h.rpc("pcc.providers.debug_bridge", {
        inboundProtocol: "openai_chat",
        groupId: rrGrp.group.groupId,
        mode: "dry_run",
        payload: { messages: [{ role: "user", content: "X".repeat(2 * 1024 * 1024 + 512) }] },
      });
      assert.equal(tooLarge.ok, false);
      assert.equal(tooLarge.code, "PAYLOAD_TOO_LARGE");
    } finally {
      await h.cleanup();
      await Promise.all([u1.close(), u2.close()]);
    }
  });

  it("Live Run 支持非流式 + 跨协议流式（返回 ttftMs/durationMs/cachedTokens/reasoningTokens 与脱敏）及超时保护", async () => {
    const upstreamApiKey = "sk-live-upstream-secret-77889900";
    let serverMode: "non_stream" | "stream" | "hang" = "non_stream";
    let hangGate = createDeferred<void>();
    let leakedGatewayToken = "";

    const customUpstream = await startCustomRawServer(async (_req, res) => {
      if (serverMode === "non_stream") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            id: "chatcmpl_live_1",
            object: "chat.completion",
            model: "gpt-live-target",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: `Echo secret ${upstreamApiKey} and gw ${leakedGatewayToken}`,
                },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 120,
              completion_tokens: 45,
              total_tokens: 165,
              prompt_tokens_details: { cached_tokens: 64 },
              completion_tokens_details: { reasoning_tokens: 21 },
            },
          }),
        );
        return;
      }
      if (serverMode === "stream") {
        res.statusCode = 200;
        res.setHeader("content-type", "text/event-stream; charset=utf-8");
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl_stream_1",
            object: "chat.completion.chunk",
            model: "gpt-live-target",
            choices: [{ index: 0, delta: { role: "assistant", content: "你好，" }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl_stream_1",
            object: "chat.completion.chunk",
            model: "gpt-live-target",
            choices: [{ index: 0, delta: { content: `调试完成 ${upstreamApiKey}` }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl_stream_1",
            object: "chat.completion.chunk",
            model: "gpt-live-target",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: {
              prompt_tokens: 90,
              completion_tokens: 30,
              total_tokens: 120,
              prompt_tokens_details: { cached_tokens: 33 },
              completion_tokens_details: { reasoning_tokens: 17 },
            },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      // hang mode：挂起直到客户端中止或关闭
      res.on("close", () => hangGate.resolve());
      await hangGate.promise;
    });

    const h = await createHarness();
    leakedGatewayToken = h.gatewayToken;

    try {
      const acct = await h.rpc("pcc.providers.upsert_account", {
        label: "Live-OpenAI",
        protocol: "openai_chat",
        baseUrl: customUpstream.baseUrl,
        apiKey: upstreamApiKey,
      });
      const grp = await h.rpc("pcc.providers.upsert_group", {
        name: "Live-Group",
        modelAlias: "live-alias",
        members: [{ accountId: acct.account.accountId, upstreamModel: "gpt-live-target", maxConcurrency: 1 }],
      });

      // 1. 非流式 Live Run：验证 usage(cachedTokens/reasoningTokens) + 凭据全脱敏
      serverMode = "non_stream";
      const nonStreamRes = await h.rpc("pcc.providers.debug_bridge", {
        inboundProtocol: "openai_chat",
        groupId: grp.group.groupId,
        mode: "live",
        payload: {
          model: "live-alias",
          messages: [{ role: "user", content: "ping" }],
        },
      });
      assert.equal(nonStreamRes.ok, true);
      assert.equal(nonStreamRes.statusCode, 200);
      assert.equal(nonStreamRes.attempts, 1);
      assert.equal(nonStreamRes.failoverCount, 0);
      assert.ok(typeof nonStreamRes.durationMs === "number" && nonStreamRes.durationMs >= 0);
      assert.ok(typeof nonStreamRes.ttftMs === "number" && nonStreamRes.ttftMs >= 0);
      assert.equal(nonStreamRes.usage?.inputTokens, 120);
      assert.equal(nonStreamRes.usage?.outputTokens, 45);
      assert.equal(nonStreamRes.usage?.cachedTokens, 64);
      assert.equal(nonStreamRes.usage?.reasoningTokens, 21);
      const nonStreamJson = JSON.stringify(nonStreamRes);
      assertNoSecretLeak(nonStreamJson, upstreamApiKey);
      assertNoSecretLeak(nonStreamJson, h.gatewayToken);

      // 2. 跨协议流式 Live Run（anthropic_messages -> openai_chat）：验证流式聚合、ttftMs、cachedTokens/reasoningTokens 与脱敏
      serverMode = "stream";
      const streamRes = await h.rpc("pcc.providers.debug_bridge", {
        inboundProtocol: "anthropic_messages",
        groupId: grp.group.modelAlias,
        mode: "live",
        payload: {
          model: "live-alias",
          max_tokens: 128,
          stream: true,
          messages: [{ role: "user", content: "stream please" }],
        },
      });
      assert.equal(streamRes.ok, true);
      assert.equal(streamRes.statusCode, 200);
      assert.equal(streamRes.attempts, 1);
      assert.equal(streamRes.failoverCount, 0);
      assert.ok(typeof streamRes.ttftMs === "number" && streamRes.ttftMs >= 0);
      assert.ok(typeof streamRes.durationMs === "number" && streamRes.durationMs >= 0);
      assert.equal(streamRes.clientResponse?.stream, true);
      assert.ok(String(streamRes.clientResponse?.text ?? "").includes("你好，调试完成"));
      assert.equal(streamRes.usage?.cachedTokens, 33);
      assert.equal(streamRes.usage?.reasoningTokens, 17);
      const streamJson = JSON.stringify(streamRes);
      assertNoSecretLeak(streamJson, upstreamApiKey);
      assertNoSecretLeak(streamJson, h.gatewayToken);

      // 3. 超时保护（钳制下界 1_000ms，触发后返回 504 DEBUG_TIMEOUT 且 100% 释放并发槽位）
      serverMode = "hang";
      hangGate = createDeferred<void>();
      const timeoutStart = Date.now();
      const timeoutRes = await h.rpc("pcc.providers.debug_bridge", {
        inboundProtocol: "openai_chat",
        groupId: grp.group.groupId,
        mode: "live",
        timeoutMs: 200, // 将被安全钳制到 1_000ms 下界
        payload: {
          model: "live-alias",
          messages: [{ role: "user", content: "hang me" }],
        },
      });
      const elapsed = Date.now() - timeoutStart;
      assert.equal(timeoutRes.ok, true);
      assert.equal(timeoutRes.statusCode, 504);
      assert.equal(timeoutRes.errorCode, "DEBUG_TIMEOUT");
      assert.ok(elapsed >= 900 && elapsed < 5_000, `超时钳制到 1_000ms，实际耗时 ${elapsed}ms`);
      // 验证并发槽位 100% 归还（不发生泄露）
      const rateKey = `${grp.group.groupId}:${acct.account.accountId}:gpt-live-target`;
      assert.equal(h.handle.gateway.rateLimiter.getInFlight(rateKey), 0);
    } finally {
      hangGate.resolve();
      await h.cleanup();
      await customUpstream.close();
    }
  });

  it("P4-CR/3 · 含大量引号/反斜杠/换行的 >64KB 嵌套 JSON 在 preview 兜底截断后严格 <= 65_536 字节", async () => {
    const escapedToolCalls = Array.from({ length: 900 }, (_, i) => ({
      id: `call_${i}`,
      type: "function",
      function: {
        name: "emit_escaped_chunk",
        arguments: JSON.stringify({
          idx: i,
          snippet: 'quote="a\\b\\c"\nline2="d\\e\\f"\npath="C:\\\\dir\\\\file"\n',
        }),
      },
    }));
    const customUpstream = await startCustomRawServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(
        JSON.stringify({
          id: "chatcmpl_escaped_huge",
          object: "chat.completion",
          model: "gpt-escaped",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: escapedToolCalls,
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
      );
    });
    const h = await createHarness();

    try {
      const acct = await h.rpc("pcc.providers.upsert_account", {
        label: "Escaped-OpenAI",
        protocol: "openai_chat",
        baseUrl: customUpstream.baseUrl,
        apiKey: "sk-escaped-trunc-secret-0001",
      });
      const grp = await h.rpc("pcc.providers.upsert_group", {
        name: "Escaped-Group",
        modelAlias: "escaped-alias",
        members: [{ accountId: acct.account.accountId, upstreamModel: "gpt-escaped" }],
      });

      // 1. Dry-Run：多条短消息含大量 " / \ / \n（每条 <4KB 无法被叶子缩容压到 64KB，强制触发 preview 兜底）
      const denseEscapedMessages = Array.from({ length: 1_200 }, (_, i) => ({
        role: "user",
        content: `item#${i}: "a\\b\\c"\n"d\\e\\f"\n"g\\h\\i"`,
      }));
      const dryRes = await h.rpc("pcc.providers.debug_bridge", {
        inboundProtocol: "openai_chat",
        groupId: grp.group.groupId,
        mode: "dry_run",
        payload: { model: "escaped-alias", messages: denseEscapedMessages },
      });
      assert.equal(dryRes.ok, true);
      assert.equal(dryRes.truncated, true);
      assert.equal(dryRes.outboundPayload?._truncated, true, "应命中 preview 兜底截断分支");
      assert.ok(
        Buffer.byteLength(JSON.stringify(dryRes.outboundPayload), "utf8") <= 65_536,
        `outboundPayload 序列化超限: ${Buffer.byteLength(JSON.stringify(dryRes.outboundPayload), "utf8")}`,
      );
      assert.ok(
        Buffer.byteLength(JSON.stringify(dryRes.canonicalIr), "utf8") <= 65_536,
        `canonicalIr 序列化超限: ${Buffer.byteLength(JSON.stringify(dryRes.canonicalIr), "utf8")}`,
      );

      // 2. Live Run：上游返回含大量 " / \ / \n 的 >64KB 嵌套 JSON 响应，clientResponse 同样严格 <= 65_536 字节
      const liveRes = await h.rpc("pcc.providers.debug_bridge", {
        inboundProtocol: "openai_chat",
        groupId: grp.group.groupId,
        mode: "live",
        payload: { model: "escaped-alias", messages: [{ role: "user", content: "return huge escaped json" }] },
      });
      assert.equal(liveRes.ok, true);
      assert.equal(liveRes.statusCode, 200);
      assert.equal(liveRes.truncated, true);
      assert.equal(liveRes.clientResponse?._truncated, true, "clientResponse 应命中 preview 兜底截断分支");
      assert.ok(
        Buffer.byteLength(JSON.stringify(liveRes.clientResponse), "utf8") <= 65_536,
        `clientResponse 序列化超限: ${Buffer.byteLength(JSON.stringify(liveRes.clientResponse), "utf8")}`,
      );
    } finally {
      await h.cleanup();
      await customUpstream.close();
    }
  });
});
