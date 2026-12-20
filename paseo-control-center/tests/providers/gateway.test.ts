import assert from "node:assert/strict"; // 引入严格断言库执行精确验收判断
import crypto from "node:crypto"; // 引入哈希工具核验 Vault 与 O2 凭据零漂移
import fs from "node:fs/promises"; // 引入文件只读工具验证 config.json 无明文凭据
import http from "node:http"; // 引入原生 HTTP 客户端发送真实回环数据面请求与保活连接池
import net from "node:net"; // 引入 TCP 探针获取立即可拒的未使用本地端口
import { performance } from "node:perf_hooks"; // 引入单调高精度时钟供 TC-011 P95 计时
import { describe, it } from "node:test"; // 引入 Node 原生测试框架（node --import tsx --test）
import {
  COOLDOWN_POLICY_VERSION,
  MAX_COOLDOWN_MS,
  SseIncrementalParser,
  createProvidersModuleRegistrar,
  getCooldownPolicyConstants,
  type OAuthProviderId,
  type ProviderProtocol,
  type ProvidersModuleHandle,
  type ProvidersModuleOptions,
} from "../../server/modules/providers"; // 引入 M1 生产导出与可控测试接缝
import {
  ClientStreamEncoder,
  decodeInboundRequest,
  decodeUpstreamResponse,
  encodeClientResponse,
  encodeUpstreamRequest,
  GatewayValidationError,
  UpstreamStreamDecoder,
} from "../../server/modules/providers/ir/codecs"; // 引入四协议 IR 与增量流编解码器核验 Phase 1 全能力
import { isIrrevocableSemanticEvent } from "../../server/modules/providers/ir/types"; // 引入首有效语义边界判定函数
import { resolveRoutingGroupPlan } from "../../server/modules/providers/router/gateway"; // 改动原因：验证网关与 test_group 共用的候选解析纯函数；影响范围：tests/providers/gateway.test.ts
import { controlCenterSettings } from "../../shared/settings"; // 回归验证单句柄 registerSettings 重复注册守卫
import { createTestSandbox, type TestSandbox } from "../core/helpers/sandbox"; // 引入 T0 强隔离沙箱底座
import {
  MockLlmUpstream,
  MockOAuthServer,
  ORACLE_TEXT,
  ORACLE_THINKING,
  ORACLE_TOOL_1,
  ORACLE_TOOL_2,
  ORACLE_USAGE,
  createDeferred,
} from "./fixtures/mock-upstream"; // 引入 M1 本地确定性四协议与 OAuth 测试桩

// 改动原因：编写 M1 Providers & LLM Gateway 完整自动化测试套件；业务背景：逐项覆盖 TC-PCC-pcc-010..015（13 对协议桥接、NFR-01 P95<=40ms、互斥 5 级错误分类与冷却合并、API Key 四协议多号、三厂商 OAuth 双号与双分支 epoch CAS 隔离）；影响范围：tests/providers/

interface Harness { // 单测试用例装配的完整网关隔离环境
  sandbox: TestSandbox;
  port: number;
  gatewayToken: string;
  handle: ProvidersModuleHandle;
  runtime: ReturnType<TestSandbox["createServer"]>;
  cleanup(): Promise<void>;
}

async function createGatewayHarness(options: ProvidersModuleOptions = {}): Promise<Harness> { // 在独立沙箱内启动带 M1 模块的真实回环数据面
  const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-01T00:00:00Z" });
  let handle!: ProvidersModuleHandle;
  const runtime = sandbox.createServer({
    initialPort: 0, // 由操作系统分配独占回环空闲端口避免并发冲突
    modules: [
      createProvidersModuleRegistrar(options, (h) => {
        handle = h;
      }),
    ],
  });
  await runtime.readyPromise;
  const port = runtime.httpServer.getActivePort();
  assert.ok(port && port > 0, "本地数据面必须成功监听回环端口");
  const rotated = await sandbox.host.invokeRpc<Record<string, never>, { ok: true; epoch: number; masked: string }>(
    "pcc.runtime.rotate_token",
    {},
  );
  assert.equal(rotated.ok, true);
  const gatewayToken = runtime.ctx.secrets.get("gateway:local_bearer") ?? "";
  assert.ok(gatewayToken.length > 8, "必须成功签发本地数据面 Bearer Token");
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

async function allocateClosedPort(): Promise<number> { // 获取一个立即释放的本地端口用于模拟 ECONNREFUSED
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  const port = addr && typeof addr === "object" ? addr.port : 0;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function buildClientEndpointAndPayload( // 按客户端入站协议构造标准请求路径与负载（含工具定义与多轮历史）
  protocol: ProviderProtocol,
  model: string,
  stream: boolean,
  extra?: { includeToolHistory?: boolean; includeThinkingWithoutSig?: boolean; includeComplexSchema?: boolean },
): { path: string; body: Record<string, unknown> } {
  const echoSchema = extra?.includeComplexSchema
    ? {
        $schema: "http://json-schema.org/draft-07/schema#",
        type: "object",
        additionalProperties: false,
        properties: { text: { type: "string", minLength: 1 } },
        required: ["text"],
      }
    : { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
  const sumSchema = { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] };

  if (protocol === "openai_chat") {
    const messages: Record<string, unknown>[] = [{ role: "user", content: "Run qa tools" }];
    if (extra?.includeToolHistory) { // 刻意制造错位 tool result 检验 fixToolUseOrdering
      messages.push(
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "hist_1", type: "function", function: { name: "qa_echo", arguments: '{"text":"hi"}' } }],
        },
        { role: "user", content: "interleaved user" },
        { role: "tool", tool_call_id: "hist_1", content: "done" },
      );
    }
    return {
      path: "/v1/chat/completions",
      body: {
        model,
        stream,
        messages,
        tools: [
          { type: "function", function: { name: "qa_echo", description: "echo", parameters: echoSchema } },
          { type: "function", function: { name: "qa_sum", description: "sum", parameters: sumSchema } },
        ],
      },
    };
  }

  if (protocol === "openai_responses") {
    return {
      path: "/v1/responses",
      body: {
        model,
        stream,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Run qa tools" }] }],
        tools: [
          { type: "function", name: "qa_echo", description: "echo", parameters: echoSchema },
          { type: "function", name: "qa_sum", description: "sum", parameters: sumSchema },
        ],
      },
    };
  }

  if (protocol === "anthropic_messages") {
    const messages: Record<string, unknown>[] = [{ role: "user", content: [{ type: "text", text: "Run qa tools" }] }];
    if (extra?.includeThinkingWithoutSig) {
      messages.push(
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: ORACLE_THINKING.text }, // 刻意省略 signature 验证网关 LRU 回填
            { type: "text", text: "prev" },
          ],
        },
        { role: "user", content: [{ type: "text", text: "continue" }] },
      );
    }
    return {
      path: "/v1/messages",
      body: {
        model,
        max_tokens: 256,
        stream,
        messages,
        tools: [
          { name: "qa_echo", description: "echo", input_schema: echoSchema },
          { name: "qa_sum", description: "sum", input_schema: sumSchema },
        ],
      },
    };
  }

  // Gemini 入站协议
  return {
    path: stream
      ? `/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`
      : `/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    body: {
      contents: [{ role: "user", parts: [{ text: "Run qa tools" }] }],
      tools: [
        {
          functionDeclarations: [
            { name: "qa_echo", description: "echo", parameters: echoSchema },
            { name: "qa_sum", description: "sum", parameters: sumSchema },
          ],
        },
      ],
    },
  };
}

async function httpJsonPost( // 向本地回环服务发起非流式 JSON 请求
  port: number,
  reqPath: string,
  token: string,
  body: Record<string, unknown>,
  agent?: http.Agent,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; rawText: string; json: Record<string, unknown> | null }> {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(payload.byteLength),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        agent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const rawText = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> | null = null;
          try {
            json = JSON.parse(rawText) as Record<string, unknown>;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, rawText, json });
        });
      },
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

async function httpJsonGet( // 向本地回环服务发起 GET 请求
  port: number,
  reqPath: string,
  token?: string,
): Promise<{ status: number; rawText: string; json: Record<string, unknown> | null }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method: "GET",
        headers: token ? { authorization: `Bearer ${token}` } : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const rawText = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> | null = null;
          try {
            json = JSON.parse(rawText) as Record<string, unknown>;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, rawText, json });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

interface DecodedStreamSummary { // 增量解析客户端 SSE 流后的汇总断言结构
  status: number;
  contentType: string;
  text: string;
  thinking: string;
  tools: Array<{ id: string; name: string; argsRaw: string }>;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
  stoppedNormally: boolean;
  errorEvents: Array<{ code: string; message: string }>;
  firstSemanticMonotonicMs: number | null;
  rawFrames: string[];
}

async function consumeProtocolSseStream( // 以真实客户端增量流方式消费 SSE，支持首语义回调与中途主动中止
  opts: {
    port: number;
    path: string;
    token: string;
    body: Record<string, unknown>;
    clientProtocol: ProviderProtocol;
    agent?: http.Agent;
    onFirstSemantic?: (ctx: { abort: () => void; monotonicMs: number }) => void;
  },
): Promise<DecodedStreamSummary> {
  const payload = Buffer.from(JSON.stringify(opts.body), "utf8");
  return new Promise((resolve, reject) => {
    const summary: DecodedStreamSummary = {
      status: 0,
      contentType: "",
      text: "",
      thinking: "",
      tools: [],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      stoppedNormally: false,
      errorEvents: [],
      firstSemanticMonotonicMs: null,
      rawFrames: [],
    };
    const toolByIndex = new Map<number, { id: string; name: string; argsRaw: string }>();
    let abortedByClient = false;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      summary.tools = [...toolByIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
      resolve(summary);
    };

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        path: opts.path,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(payload.byteLength),
          ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        },
        agent: opts.agent,
      },
      (res) => {
        summary.status = res.statusCode ?? 0;
        summary.contentType = String(res.headers["content-type"] ?? "");
        const sse = new SseIncrementalParser();
        const decoder = new UpstreamStreamDecoder(opts.clientProtocol);

        const processMsg = (msg: { event?: string; data: string }) => {
          summary.rawFrames.push(`${msg.event ? `event:${msg.event}\n` : ""}data:${msg.data}`);
          const events = decoder.decodeSseMessage(msg);
          for (const ev of events) {
            if (summary.firstSemanticMonotonicMs === null && isIrrevocableSemanticEvent(ev)) {
              summary.firstSemanticMonotonicMs = performance.now();
              opts.onFirstSemantic?.({
                monotonicMs: summary.firstSemanticMonotonicMs,
                abort: () => {
                  abortedByClient = true;
                  req.destroy();
                  finish();
                },
              });
            }
            if (ev.kind === "text") summary.text += ev.delta;
            else if (ev.kind === "think") summary.thinking += ev.delta;
            else if (ev.kind === "tool_start") {
              toolByIndex.set(ev.index, { id: ev.id, name: ev.name, argsRaw: "" });
            } else if (ev.kind === "tool_args") {
              const slot = toolByIndex.get(ev.index) ?? { id: ev.id ?? `call_${ev.index + 1}`, name: "", argsRaw: "" };
              slot.argsRaw += ev.delta;
              toolByIndex.set(ev.index, slot);
            } else if (ev.kind === "usage") {
              if (ev.usage.inputTokens > 0) summary.usage.inputTokens = ev.usage.inputTokens;
              if (ev.usage.outputTokens > 0) summary.usage.outputTokens = ev.usage.outputTokens;
              summary.usage.totalTokens =
                ev.usage.totalTokens > 0
                  ? ev.usage.totalTokens
                  : summary.usage.inputTokens + summary.usage.outputTokens;
            } else if (ev.kind === "stop") {
              summary.stoppedNormally = true;
            } else if (ev.kind === "error") {
              summary.errorEvents.push({ code: ev.code, message: ev.message });
            }
          }
        };

        res.on("data", (chunk: Buffer) => {
          if (abortedByClient) return;
          sse.push(chunk, processMsg);
        });
        res.on("end", () => {
          if (!abortedByClient) {
            sse.flush(processMsg);
          }
          finish();
        });
        res.on("error", (err) => {
          if (abortedByClient) finish();
          else reject(err);
        });
      },
    );
    req.on("error", (err) => {
      if (abortedByClient) finish();
      else reject(err);
    });
    req.write(payload);
    req.end();
  });
}

function assertNonStreamOracle(clientProtocol: ProviderProtocol, body: Record<string, unknown>): void { // 核验四协议非流式响应精确匹配 TC-010 oracle
  if (clientProtocol === "openai_chat") {
    const choices = body.choices as Array<{ message: { content: string; tool_calls: Array<{ id: string; function: { name: string; arguments: string } }> } }>;
    const msg = choices[0]!.message;
    assert.equal(msg.content, ORACLE_TEXT);
    assert.equal(msg.tool_calls.length, 2);
    assert.equal(msg.tool_calls[0]!.id, ORACLE_TOOL_1.id);
    assert.equal(msg.tool_calls[0]!.function.name, ORACLE_TOOL_1.name);
    assert.deepEqual(JSON.parse(msg.tool_calls[0]!.function.arguments), ORACLE_TOOL_1.argumentsObj);
    assert.equal(msg.tool_calls[1]!.id, ORACLE_TOOL_2.id);
    assert.equal(msg.tool_calls[1]!.function.name, ORACLE_TOOL_2.name);
    assert.deepEqual(JSON.parse(msg.tool_calls[1]!.function.arguments), ORACLE_TOOL_2.argumentsObj);
    const usage = body.usage as { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    assert.deepEqual(usage, {
      prompt_tokens: ORACLE_USAGE.inputTokens,
      completion_tokens: ORACLE_USAGE.outputTokens,
      total_tokens: ORACLE_USAGE.totalTokens,
    });
    return;
  }

  if (clientProtocol === "openai_responses") {
    const output = body.output as Array<Record<string, unknown>>;
    const msgItem = output.find((o) => o.type === "message") as { content: Array<{ text: string }> };
    assert.equal(msgItem.content[0]!.text, ORACLE_TEXT);
    const fnItems = output.filter((o) => o.type === "function_call") as Array<{ call_id: string; name: string; arguments: string }>;
    assert.equal(fnItems.length, 2);
    assert.equal(fnItems[0]!.call_id, ORACLE_TOOL_1.id);
    assert.equal(fnItems[0]!.name, ORACLE_TOOL_1.name);
    assert.deepEqual(JSON.parse(fnItems[0]!.arguments), ORACLE_TOOL_1.argumentsObj);
    assert.equal(fnItems[1]!.call_id, ORACLE_TOOL_2.id);
    assert.equal(fnItems[1]!.name, ORACLE_TOOL_2.name);
    assert.deepEqual(JSON.parse(fnItems[1]!.arguments), ORACLE_TOOL_2.argumentsObj);
    const usage = body.usage as { input_tokens: number; output_tokens: number; total_tokens: number };
    assert.deepEqual(usage, {
      input_tokens: ORACLE_USAGE.inputTokens,
      output_tokens: ORACLE_USAGE.outputTokens,
      total_tokens: ORACLE_USAGE.totalTokens,
    });
    return;
  }

  if (clientProtocol === "anthropic_messages") {
    const content = body.content as Array<Record<string, unknown>>;
    const textBlock = content.find((b) => b.type === "text") as { text: string };
    assert.equal(textBlock.text, ORACLE_TEXT);
    const toolBlocks = content.filter((b) => b.type === "tool_use") as Array<{ id: string; name: string; input: unknown }>;
    assert.equal(toolBlocks.length, 2);
    assert.equal(toolBlocks[0]!.id, ORACLE_TOOL_1.id);
    assert.equal(toolBlocks[0]!.name, ORACLE_TOOL_1.name);
    assert.deepEqual(toolBlocks[0]!.input, ORACLE_TOOL_1.argumentsObj);
    assert.equal(toolBlocks[1]!.id, ORACLE_TOOL_2.id);
    assert.equal(toolBlocks[1]!.name, ORACLE_TOOL_2.name);
    assert.deepEqual(toolBlocks[1]!.input, ORACLE_TOOL_2.argumentsObj);
    const usage = body.usage as { input_tokens: number; output_tokens: number };
    assert.equal(usage.input_tokens, ORACLE_USAGE.inputTokens);
    assert.equal(usage.output_tokens, ORACLE_USAGE.outputTokens);
    return;
  }

  // Gemini 非流式响应校验
  const cands = body.candidates as Array<{ content: { parts: Array<Record<string, unknown>> } }>;
  const parts = cands[0]!.content.parts;
  const textPart = parts.find((p) => typeof p.text === "string" && !p.thought) as { text: string };
  assert.equal(textPart.text, ORACLE_TEXT);
  const fnParts = parts.filter((p) => p.functionCall) as Array<{ functionCall: { id?: string; name: string; args: unknown } }>;
  assert.equal(fnParts.length, 2);
  assert.equal(fnParts[0]!.functionCall.id, ORACLE_TOOL_1.id);
  assert.equal(fnParts[0]!.functionCall.name, ORACLE_TOOL_1.name);
  assert.deepEqual(fnParts[0]!.functionCall.args, ORACLE_TOOL_1.argumentsObj);
  assert.equal(fnParts[1]!.functionCall.id, ORACLE_TOOL_2.id);
  assert.equal(fnParts[1]!.functionCall.name, ORACLE_TOOL_2.name);
  assert.deepEqual(fnParts[1]!.functionCall.args, ORACLE_TOOL_2.argumentsObj);
  const usageMeta = body.usageMetadata as { promptTokenCount: number; candidatesTokenCount: number; totalTokenCount: number };
  assert.deepEqual(usageMeta, {
    promptTokenCount: ORACLE_USAGE.inputTokens,
    candidatesTokenCount: ORACLE_USAGE.outputTokens,
    totalTokenCount: ORACLE_USAGE.totalTokens,
  });
}

function assertStreamOracle(summary: DecodedStreamSummary): void { // 核验增量 SSE 解码结果完全对齐 TC-010 oracle
  assert.equal(summary.status, 200);
  assert.match(summary.contentType, /text\/event-stream/i);
  assert.equal(summary.text, ORACLE_TEXT);
  assert.equal(summary.tools.length, 2);
  assert.equal(summary.tools[0]!.id, ORACLE_TOOL_1.id);
  assert.equal(summary.tools[0]!.name, ORACLE_TOOL_1.name);
  assert.deepEqual(JSON.parse(summary.tools[0]!.argsRaw), ORACLE_TOOL_1.argumentsObj);
  assert.equal(summary.tools[1]!.id, ORACLE_TOOL_2.id);
  assert.equal(summary.tools[1]!.name, ORACLE_TOOL_2.name);
  assert.deepEqual(JSON.parse(summary.tools[1]!.argsRaw), ORACLE_TOOL_2.argumentsObj);
  assert.equal(summary.usage.inputTokens, ORACLE_USAGE.inputTokens);
  assert.equal(summary.usage.outputTokens, ORACLE_USAGE.outputTokens);
  assert.equal(summary.usage.totalTokens, ORACLE_USAGE.totalTokens);
  assert.equal(summary.stoppedNormally, true);
  assert.equal(summary.errorEvents.length, 0);
}

describe("M1 Providers & LLM Gateway (TC-PCC-pcc-010..015)", () => {
  it("TC-PCC-pcc-010: 13 组有向协议桥接（9 跨协议 + 4 透传）、半包/合包/门闩流式、错误/中止与 Thinking 签名缓存降级", async () => {
    const harness = await createGatewayHarness();
    const mocks: Record<ProviderProtocol, MockLlmUpstream> = {
      openai_chat: new MockLlmUpstream("openai_chat"),
      openai_responses: new MockLlmUpstream("openai_responses"),
      anthropic_messages: new MockLlmUpstream("anthropic_messages"),
      gemini: new MockLlmUpstream("gemini"),
    };

    try {
      await Promise.all(Object.values(mocks).map((m) => m.start()));

      // 注册 4 个协议上游账号与对应路由组
      const protocols: ProviderProtocol[] = ["openai_chat", "openai_responses", "anthropic_messages", "gemini"];
      for (const proto of protocols) {
        const upRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
          accountId: `acct_${proto}`,
          label: `mock-${proto}`,
          protocol: proto,
          baseUrl: mocks[proto].baseUrl,
          apiKey: `sk-mock-secret-${proto}`,
          models: [`model-${proto}`],
        });
        assert.equal(upRes.ok, true);
        const grpRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_group", {
          name: `grp-${proto}`,
          modelAlias: `qa-${proto}`,
          members: [{ accountId: `acct_${proto}`, upstreamModel: `upstream-${proto}` }],
        });
        assert.equal(grpRes.ok, true);
      }

      // 核验 GET /v1/models 鉴权与模型别名可见性
      const unauthModels = await httpJsonGet(harness.port, "/v1/models");
      assert.equal(unauthModels.status, 401);
      const authModels = await httpJsonGet(harness.port, "/v1/models", harness.gatewayToken);
      assert.equal(authModels.status, 200);
      const modelIds = ((authModels.json?.data as Array<{ id: string }>) ?? []).map((m) => m.id);
      assert.ok(modelIds.includes("qa-openai_chat"));
      assert.ok(modelIds.includes("qa-gemini"));

      // 13 组完整矩阵：9 跨协议 + 4 透传
      const pairs: Array<[ProviderProtocol, ProviderProtocol]> = [
        ["openai_chat", "anthropic_messages"],
        ["anthropic_messages", "openai_chat"],
        ["openai_chat", "gemini"],
        ["gemini", "openai_chat"],
        ["anthropic_messages", "gemini"],
        ["gemini", "anthropic_messages"],
        ["openai_responses", "openai_chat"],
        ["openai_responses", "anthropic_messages"],
        ["openai_responses", "gemini"],
        ["openai_chat", "openai_chat"],
        ["openai_responses", "openai_responses"],
        ["anthropic_messages", "anthropic_messages"],
        ["gemini", "gemini"],
      ];

      for (const [inbound, upstream] of pairs) {
        const mock = mocks[upstream];
        const alias = `qa-${upstream}`;

        // 1. 非流式 + 工具顺序与 Gemini Schema 清洗核验
        mock.reset();
        mock.setDefaultBehavior({ mode: "ok_oracle", includeTools: true });
        const nonStreamReq = buildClientEndpointAndPayload(inbound, alias, false, {
          includeToolHistory: inbound === "openai_chat",
          includeComplexSchema: upstream === "gemini",
        });
        const nonStreamRes = await httpJsonPost(harness.port, nonStreamReq.path, harness.gatewayToken, nonStreamReq.body);
        assert.equal(nonStreamRes.status, 200, `non-stream ${inbound}->${upstream} status`);
        assert.match(String(nonStreamRes.headers["content-type"] ?? ""), /application\/json/i);
        assert.ok(nonStreamRes.json, "响应必须为 JSON");
        assertNonStreamOracle(inbound, nonStreamRes.json);

        // 核验上游路由模型与边缘清洗
        const lastCaptured = mock.requests[mock.requests.length - 1]!;
        if (upstream === "gemini") {
          assert.ok(lastCaptured.pathname.includes(`upstream-${upstream}`));
          const serializedReq = JSON.stringify(lastCaptured.body);
          assert.equal(serializedReq.includes('"$schema"'), false, "Gemini 上游 Schema 不得保留 $schema");
          assert.equal(serializedReq.includes('"additionalProperties"'), false, "Gemini 上游 Schema 不得保留 additionalProperties");
        } else {
          assert.equal(lastCaptured.body.model, `upstream-${upstream}`);
        }

        // 2. SSE 半包（多字节 UTF-8 + JSON 转义 + SSE 分隔符拆包）
        mock.reset();
        mock.setDefaultBehavior({ mode: "ok_oracle", streamChunking: "half_packet", includeTools: true });
        const streamReq = buildClientEndpointAndPayload(inbound, alias, true);
        const halfSummary = await consumeProtocolSseStream({
          port: harness.port,
          path: streamReq.path,
          token: harness.gatewayToken,
          body: streamReq.body,
          clientProtocol: inbound,
        });
        assertStreamOracle(halfSummary);

        // 3. SSE 合包（单次 TCP 写入至少两帧完整事件）
        mock.reset();
        mock.setDefaultBehavior({ mode: "ok_oracle", streamChunking: "coalesced", includeTools: true });
        const coalescedSummary = await consumeProtocolSseStream({
          port: harness.port,
          path: streamReq.path,
          token: harness.gatewayToken,
          body: streamReq.body,
          clientProtocol: inbound,
        });
        assertStreamOracle(coalescedSummary);

        // 4. 门闩逐块输出验证（首语义解码后才释放尾帧，证实零全流缓冲）
        mock.reset();
        const tailLatch = createDeferred<void>();
        let unlockedBeforeEnd = false;
        mock.enqueueBehavior({
          mode: "ok_oracle",
          streamChunking: "gated_tail",
          includeTools: true,
          tailLatch: tailLatch.promise,
        });
        const gatedSummary = await consumeProtocolSseStream({
          port: harness.port,
          path: streamReq.path,
          token: harness.gatewayToken,
          body: streamReq.body,
          clientProtocol: inbound,
          onFirstSemantic: () => {
            unlockedBeforeEnd = true;
            tailLatch.resolve();
          },
        });
        assert.equal(unlockedBeforeEnd, true, `${inbound}->${upstream} 必须在尾帧发送前即解码首个语义事件`);
        assertStreamOracle(gatedSummary);

        // 5. 协议内结构化错误事件
        mock.reset();
        mock.enqueueBehavior({ mode: "mid_stream_error" });
        const errSummary = await consumeProtocolSseStream({
          port: harness.port,
          path: streamReq.path,
          token: harness.gatewayToken,
          body: streamReq.body,
          clientProtocol: inbound,
        });
        assert.equal(errSummary.stoppedNormally, false, `${inbound}->${upstream} 错误流不得伪造正常结束`);
        assert.ok(errSummary.errorEvents.length >= 1, `${inbound}->${upstream} 必须发出协议内结构化错误事件`);

        // 6. 客户端中止联动取消上游（无重复调用）
        mock.reset();
        const upstreamAborted = createDeferred<void>();
        mock.enqueueBehavior({
          mode: "abort_wait",
          onAborted: () => upstreamAborted.resolve(),
        });
        await consumeProtocolSseStream({
          port: harness.port,
          path: streamReq.path,
          token: harness.gatewayToken,
          body: streamReq.body,
          clientProtocol: inbound,
          onFirstSemantic: ({ abort }) => abort(),
        });
        await Promise.race([
          upstreamAborted.promise,
          new Promise((_, rej) => setTimeout(() => rej(new Error(`Abort not propagated for ${inbound}->${upstream}`)), 2000)),
        ]);
        assert.equal(mock.requests.length, 1, `${inbound}->${upstream} 中止后不得触发重复上游调用`);
      }

      // 7. Thinking 签名多轮绑定与重启/不支持协议安全降级
      mocks.anthropic_messages.reset();
      mocks.anthropic_messages.setDefaultBehavior({ mode: "ok_oracle", includeThinking: true, includeTools: false });
      const turn1Req = buildClientEndpointAndPayload("anthropic_messages", "qa-anthropic_messages", false);
      const turn1Res = await httpJsonPost(harness.port, turn1Req.path, harness.gatewayToken, turn1Req.body);
      assert.equal(turn1Res.status, 200);
      assert.equal(harness.handle.gateway.signatureCache.get(`anthropic:thinking:${ORACLE_THINKING.text}`)?.signature, ORACLE_THINKING.signature);

      // 第二轮省略 signature，验证网关从 LRU 缓存回填绑定签名
      const turn2Req = buildClientEndpointAndPayload("anthropic_messages", "qa-anthropic_messages", false, {
        includeThinkingWithoutSig: true,
      });
      const turn2Res = await httpJsonPost(harness.port, turn2Req.path, harness.gatewayToken, turn2Req.body);
      assert.equal(turn2Res.status, 200);
      const capturedTurn2 = mocks.anthropic_messages.requests[mocks.anthropic_messages.requests.length - 1]!;
      assert.ok(JSON.stringify(capturedTurn2.body).includes(ORACLE_THINKING.signature), "多轮续传应自动回填已缓存 Thinking 签名");

      // 清空缓存模拟进程重启：缺失签名时安全降级为普通文本块且不携带无效 thinking
      harness.handle.gateway.signatureCache.clear();
      const turn3Res = await httpJsonPost(harness.port, turn2Req.path, harness.gatewayToken, turn2Req.body);
      assert.equal(turn3Res.status, 200);
      const capturedTurn3 = mocks.anthropic_messages.requests[mocks.anthropic_messages.requests.length - 1]!;
      assert.equal(JSON.stringify(capturedTurn3.body).includes('"type":"thinking"'), false, "重启后缺失签名应安全降级不发送裸 thinking 块");
    } finally {
      await Promise.all(Object.values(mocks).map((m) => m.close()));
      await harness.cleanup();
    }
  });

  it("TC-PCC-pcc-011 (NFR-01): 透传 Chat->Chat 与跨协议 Chat->Messages 各自 5×10 并发 P95<=40ms 且热路径 0 磁盘读取", async () => {
    const gatewayStarts: number[] = [];
    const harness = await createGatewayHarness({
      onGatewayRequestStart: ({ monotonicStartMs }) => {
        gatewayStarts.push(monotonicStartMs);
      },
    });
    const chatMock = new MockLlmUpstream("openai_chat");
    const msgMock = new MockLlmUpstream("anthropic_messages");
    const gatewayAgent = new http.Agent({ keepAlive: true, maxSockets: 32 });
    const directAgent = new http.Agent({ keepAlive: true, maxSockets: 32 });

    try {
      await Promise.all([chatMock.start(), msgMock.start()]);
      chatMock.setDefaultBehavior({ mode: "fast_text", streamChunking: "normal", includeTools: false });
      msgMock.setDefaultBehavior({ mode: "fast_text", streamChunking: "normal", includeTools: false });

      await harness.sandbox.host.invokeRpc("pcc.providers.upsert_account", {
        accountId: "perf_chat",
        label: "perf-chat",
        protocol: "openai_chat",
        baseUrl: chatMock.baseUrl,
        apiKey: "sk-perf-chat",
        models: ["perf-chat-model"],
      });
      await harness.sandbox.host.invokeRpc("pcc.providers.upsert_account", {
        accountId: "perf_msg",
        label: "perf-msg",
        protocol: "anthropic_messages",
        baseUrl: msgMock.baseUrl,
        apiKey: "sk-perf-msg",
        models: ["perf-msg-model"],
      });
      await harness.sandbox.host.invokeRpc("pcc.providers.upsert_group", {
        name: "grp-perf-chat",
        modelAlias: "nfr-chat",
        members: [{ accountId: "perf_chat", upstreamModel: "perf-chat-model" }],
      });
      await harness.sandbox.host.invokeRpc("pcc.providers.upsert_group", {
        name: "grp-perf-msg",
        modelAlias: "nfr-msg",
        members: [{ accountId: "perf_msg", upstreamModel: "perf-msg-model" }],
      });

      const runScenario = async (scenario: {
        name: string;
        alias: string;
        upstreamProtocol: ProviderProtocol;
        mock: MockLlmUpstream;
      }) => {
        const runBatch = async (leg: "gateway" | "direct"): Promise<number[]> => {
          const directStarts: number[] = [];
          gatewayStarts.length = 0;
          scenario.mock.onRequestStart =
            leg === "direct"
              ? ({ monotonicStartMs }) => {
                  directStarts.push(monotonicStartMs);
                }
              : undefined;

          const startGate = createDeferred<void>();
          const tasks = Array.from({ length: 10 }, async (_, slotIdx) => {
            await startGate.promise;
            const reqSpec =
              leg === "gateway"
                ? buildClientEndpointAndPayload("openai_chat", scenario.alias, true)
                : buildClientEndpointAndPayload(scenario.upstreamProtocol, "direct-model", true);
            const summary = await consumeProtocolSseStream({
              port: leg === "gateway" ? harness.port : scenario.mock.port,
              path: reqSpec.path,
              token: leg === "gateway" ? harness.gatewayToken : "",
              body: reqSpec.body,
              clientProtocol: leg === "gateway" ? "openai_chat" : scenario.upstreamProtocol,
              agent: leg === "gateway" ? gatewayAgent : directAgent,
            });
            assert.equal(summary.status, 200, `${scenario.name} ${leg} slot ${slotIdx} failed`);
            assert.equal(summary.text, "ok");
            assert.ok(summary.firstSemanticMonotonicMs !== null, "必须记录首有效语义时间戳");
            return summary.firstSemanticMonotonicMs;
          });
          startGate.resolve();
          const ends = await Promise.all(tasks);
          const starts = leg === "gateway" ? [...gatewayStarts] : [...directStarts];
          assert.equal(starts.length, 10, `${scenario.name} ${leg} 入口采样数必须为 10`);
          // 同批按到达顺序对齐计算每个请求自 handler 入口至首语义解码耗时
          const sortedStarts = [...starts].sort((a, b) => a - b);
          const sortedEnds = [...ends].sort((a, b) => a - b);
          return sortedEnds.map((endMs, idx) => Math.max(0, endMs - sortedStarts[idx]!));
        };

        // 2 波 × 10 预热（交替先跑，不计入正式样本）
        for (let w = 0; w < 2; w += 1) {
          if (w % 2 === 0) {
            await runBatch("gateway");
            await runBatch("direct");
          } else {
            await runBatch("direct");
            await runBatch("gateway");
          }
        }

        // 正式采样期监测热路径 0 磁盘读（监控 fs.readFile 调用数）
        let hotPathDiskReads = 0;
        const origReadFile = fs.readFile;
        (fs as unknown as { readFile: typeof fs.readFile }).readFile = ((...args: Parameters<typeof fs.readFile>) => {
          hotPathDiskReads += 1;
          return origReadFile(...args);
        }) as typeof fs.readFile;

        const deltas: number[] = [];
        try {
          for (let wave = 1; wave <= 5; wave += 1) {
            const gatewayFirst = wave % 2 === 1; // 第 1/3/5 波网关先，第 2/4 波直连先
            const gwLat = gatewayFirst ? await runBatch("gateway") : [];
            const dirLat = await runBatch("direct");
            const gwLatFinal = gatewayFirst ? gwLat : await runBatch("gateway");
            for (let s = 0; s < 10; s += 1) {
              deltas.push(gwLatFinal[s]! - dirLat[s]!); // 保留负值与原始配对
            }
          }
        } finally {
          (fs as unknown as { readFile: typeof fs.readFile }).readFile = origReadFile;
        }

        assert.equal(hotPathDiskReads, 0, `${scenario.name} 热路径不得产生任何 Vault/ConfigStore 磁盘读取`);
        assert.equal(deltas.length, 50);
        const sorted = [...deltas].sort((a, b) => a - b);
        const p95NearestRank = sorted[47]!; // ceil(0.95 * 50) = 48 -> 0-based index 47
        assert.ok(
          p95NearestRank <= 40,
          `${scenario.name} NFR-01 P95(rank 48/50)=${p95NearestRank.toFixed(2)}ms 超过 40ms 门禁`,
        );
      };

      await runScenario({ name: "Chat->Chat", alias: "nfr-chat", upstreamProtocol: "openai_chat", mock: chatMock });
      await runScenario({ name: "Chat->Messages", alias: "nfr-msg", upstreamProtocol: "anthropic_messages", mock: msgMock });
    } finally {
      gatewayAgent.destroy();
      directAgent.destroy();
      await Promise.all([chatMock.close(), msgMock.close()]);
      await harness.cleanup();
    }
  });

  it("TC-PCC-pcc-012: 互斥 5 级错误分类、最多一备号切号、协议内错误帧、并发 429 max 合并与可注入时钟冷却恢复", async () => {
    const harness = await createGatewayHarness({ readTimeoutMs: 70 });
    const mockA = new MockLlmUpstream("openai_chat");
    const mockB = new MockLlmUpstream("openai_chat");
    const mockC = new MockLlmUpstream("openai_chat");

    try {
      await Promise.all([mockA.start(), mockB.start(), mockC.start()]);
      mockB.setDefaultBehavior({ mode: "fast_text", includeTools: false });
      mockC.setDefaultBehavior({ mode: "fast_text", includeTools: false });

      for (const [id, baseUrl] of [
        ["acct_A", mockA.baseUrl],
        ["acct_B", mockB.baseUrl],
        ["acct_C", mockC.baseUrl],
      ] as const) {
        const res = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
          accountId: id,
          label: id,
          protocol: "openai_chat",
          baseUrl,
          apiKey: `sk-${id}`,
          models: ["code-m"],
        });
        assert.equal(res.ok, true);
      }

      const grp = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_group", {
        name: "default-code",
        modelAlias: "default-code",
        members: [
          { accountId: "acct_A", upstreamModel: "code-m" },
          { accountId: "acct_B", upstreamModel: "code-m" },
          { accountId: "acct_C", upstreamModel: "code-m" },
        ],
      });
      assert.equal(grp.ok, true);

      // 重名路由组必须被拒绝
      const dupGrp = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_group", {
        name: "default-code",
        modelAlias: "other-alias",
        members: [],
      });
      assert.equal(dupGrp.ok, false);
      assert.equal(dupGrp.code, "DUPLICATE_ROUTING_GROUP");

      // 空路由组明确不可路由且 0 上游请求（T01a 起新建空组被拒绝，此处模拟历史删账号遗留空组）
      await harness.handle.store.mutate((section) => { // 直接预置历史空组以保留 503 不可路由基线覆盖
        section.groups.push({ // 写入无成员的遗留路由组
          groupId: "empty-group-legacy", // 固定测试组 ID
          name: "empty-group", // 保留原测试组名
          modelAlias: "empty-alias", // 保留原测试别名
          disabled: false, // 显式启用但无成员
          members: [], // 模拟历史删除账号后残留的空成员列表
        }); // 完成预置
        return section; // 返回更新后的分区
      });
      const emptyRes = await httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
        model: "empty-alias",
        messages: [{ role: "user", content: "hi" }],
      });
      assert.equal(emptyRes.status, 503);

      const resetAccountA = async () => { // 每轮单故障前复位 A 为健康 Active 态
        await harness.handle.store.mutate((s) => {
          const a = s.accounts.find((x) => x.accountId === "acct_A")!;
          a.disabled = false;
          a.state = "active";
          a.cooldownUntil = null;
          a.consecutiveFailures = 0;
          a.baseUrl = mockA.baseUrl;
          const b = s.accounts.find((x) => x.accountId === "acct_B")!;
          b.disabled = false;
          b.state = "active";
          b.cooldownUntil = null;
          b.consecutiveFailures = 0;
          return s;
        });
        mockA.reset();
        mockB.reset();
        mockC.reset();
      };

      // 1. 允许切备号列表：503 / 500 / 502 / 真实 429 / 401（各 B=1）
      for (const status of [503, 500, 502, 429, 401]) {
        await resetAccountA();
        mockA.enqueueBehavior({ mode: "http_error", httpStatus: status, httpBody: { error: { message: `err ${status}` } } });
        const r = await httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
          model: "default-code",
          messages: [{ role: "user", content: "ping" }],
        });
        assert.equal(r.status, 200, `HTTP ${status} 应切备号 B 成功`);
        assert.equal(mockA.requests.length, 1);
        assert.equal(mockB.requests.length, 1, `HTTP ${status} 应命中 B=1`);
        assert.equal(mockC.requests.length, 0);
        const aSnap = harness.handle.store.getAccountSnapshot("acct_A")!;
        assert.equal(aSnap.state, status === 401 ? "auth_expired" : "cooldown");
      }

      // 建连拒绝（ECONNREFUSED）=> B=1
      await resetAccountA();
      const closedPort = await allocateClosedPort();
      await harness.handle.store.mutate((s) => {
        s.accounts.find((x) => x.accountId === "acct_A")!.baseUrl = `http://127.0.0.1:${closedPort}`;
        return s;
      });
      const refusedRes = await httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
        model: "default-code",
        messages: [{ role: "user", content: "ping" }],
      });
      assert.equal(refusedRes.status, 200);
      assert.equal(mockB.requests.length, 1, "ECONNREFUSED 应切备号 B=1");

      // 断言最多一备号尝试：A=503 且 B=503，绝不尝试第 3 个账号 C
      await resetAccountA();
      mockA.enqueueBehavior({ mode: "http_error", httpStatus: 503 });
      mockB.enqueueBehavior({ mode: "http_error", httpStatus: 503 });
      const cappedRes = await httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
        model: "default-code",
        messages: [{ role: "user", content: "ping" }],
      });
      assert.equal(cappedRes.status, 503);
      assert.equal(mockA.requests.length, 1);
      assert.equal(mockB.requests.length, 1);
      assert.equal(mockC.requests.length, 0, "单次请求最多仅允许尝试 1 个备号");

      // 2. 禁止切备号列表（B=0）：504 / 已发包读超时 / HTTP 200+role 挂起超时
      for (const variant of ["http_504", "hang_before_headers", "hang_after_role"] as const) {
        await resetAccountA();
        if (variant === "http_504") {
          mockA.enqueueBehavior({ mode: "http_error", httpStatus: 504 });
        } else {
          mockA.enqueueBehavior({ mode: variant });
        }
        const r = await httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
          model: "default-code",
          stream: variant === "hang_after_role",
          messages: [{ role: "user", content: "ping" }],
        });
        assert.equal(r.status, 504, `${variant} 必须返回 HTTP 504 UPSTREAM_RESULT_UNKNOWN`);
        assert.ok(r.rawText.includes("UPSTREAM_RESULT_UNKNOWN"), `${variant} 响应体需标明 UPSTREAM_RESULT_UNKNOWN`);
        assert.equal(mockB.requests.length, 0, `${variant} 绝不可切备号重试`);
      }

      // 3. 400 / 403 / 404 / 422 与 AGY 假性 429 (prompt_turned_away)：B=0 且 A 保持 active 不冷却
      for (const c of [
        { status: 400, body: { error: { message: "bad request" } } },
        { status: 403, body: { error: { message: "forbidden" } } },
        { status: 404, body: { error: { message: "not found" } } },
        { status: 422, body: { error: { message: "unprocessable" } } },
        { status: 429, body: { error: { status: "RESOURCE_EXHAUSTED", message: "prompt_turned_away by safety" } } },
      ]) {
        await resetAccountA();
        mockA.enqueueBehavior({ mode: "http_error", httpStatus: c.status, httpBody: c.body });
        const r = await httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
          model: "default-code",
          messages: [{ role: "user", content: "ping" }],
        });
        assert.equal(r.status, c.status === 429 ? 400 : c.status);
        assert.equal(mockB.requests.length, 0, `状态 ${c.status} 不可切备号`);
        const aSnap = harness.handle.store.getAccountSnapshot("acct_A")!;
        assert.equal(aSnap.state, "active", `状态 ${c.status} 不得冷却账号 A`);
      }

      // 4. 四客户端协议首文本后 EOF / 首工具片段后 EOF：B=0 且发协议内错误帧、无正常结束帧
      for (const clientProto of ["openai_chat", "openai_responses", "anthropic_messages", "gemini"] as ProviderProtocol[]) {
        for (const eofMode of ["eof_after_text", "eof_after_tool"] as const) {
          await resetAccountA();
          mockA.enqueueBehavior({ mode: eofMode });
          const reqSpec = buildClientEndpointAndPayload(clientProto, "default-code", true);
          const s = await consumeProtocolSseStream({
            port: harness.port,
            path: reqSpec.path,
            token: harness.gatewayToken,
            body: reqSpec.body,
            clientProtocol: clientProto,
          });
          assert.equal(mockB.requests.length, 0, `${clientProto}/${eofMode} 吐出后 EOF 严禁切备号`);
          assert.equal(s.stoppedNormally, false, `${clientProto}/${eofMode} 严禁伪造正常结束帧`);
          assert.ok(s.errorEvents.length >= 1, `${clientProto}/${eofMode} 必须发出协议内错误帧`);
          const joined = s.rawFrames.join("\n");
          assert.equal(joined.includes("[DONE]"), false);
          assert.equal(joined.includes("response.completed"), false);
          assert.equal(joined.includes("message_stop"), false);
          assert.equal(joined.includes('"finishReason":"STOP"'), false);
        }
      }

      // 5. 禁用 A 后释放在途旧 429 响应：A 保持 disabled 不被覆写或复活
      await resetAccountA();
      const holdGate = createDeferred<void>();
      mockA.enqueueBehavior({ mode: "http_error", httpStatus: 429, holdBeforeRespond: holdGate.promise });
      const inflightPromise = httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
        model: "default-code",
        messages: [{ role: "user", content: "inflight" }],
      });
      await new Promise((r) => setImmediate(r));
      await harness.sandbox.host.invokeRpc("pcc.providers.toggle_account", { accountId: "acct_A", disabled: true });
      holdGate.resolve();
      await inflightPromise;
      const aAfterDisable = harness.handle.store.getAccountSnapshot("acct_A")!;
      assert.equal(aAfterDisable.disabled, true);
      assert.equal(aAfterDisable.state, "disabled");

      // 6. 并发 429 max 合并与可注入时钟冷却恢复（t0+10s 与 t0+3s -> 合并为 t0+10s；9999ms 走 B，10000ms A 恢复）
      await resetAccountA();
      const t0 = harness.sandbox.clock.now();
      const gateFirst = createDeferred<void>();
      const gateSecond = createDeferred<void>();
      mockA.enqueueBehavior(
        { mode: "http_error", httpStatus: 429, httpHeaders: { "retry-after": "10" }, holdBeforeRespond: gateFirst.promise },
        { mode: "http_error", httpStatus: 429, httpHeaders: { "retry-after": "3" }, holdBeforeRespond: gateSecond.promise },
      );
      const req1 = httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
        model: "default-code",
        messages: [{ role: "user", content: "c1" }],
      });
      const req2 = httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
        model: "default-code",
        messages: [{ role: "user", content: "c2" }],
      });
      gateFirst.resolve(); // 先交付 Retry-After=10s
      await req1;
      gateSecond.resolve(); // 后交付 Retry-After=3s，max 合并仍保留 t0+10s
      await req2;
      assert.equal(harness.handle.store.getAccountSnapshot("acct_A")!.cooldownUntil, t0 + 10_000);

      // t0 + 9999ms 仅走 B
      mockA.reset();
      mockB.reset();
      harness.sandbox.clock.advanceBy(9_999);
      const at9999 = await httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
        model: "default-code",
        messages: [{ role: "user", content: "at9999" }],
      });
      assert.equal(at9999.status, 200);
      assert.equal(mockA.requests.length, 0);
      assert.equal(mockB.requests.length, 1);

      // t0 + 10000ms A 恢复候选
      mockA.reset();
      mockB.reset();
      mockA.setDefaultBehavior({ mode: "fast_text", includeTools: false });
      harness.sandbox.clock.advanceBy(1);
      const at10000 = await httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
        model: "default-code",
        messages: [{ role: "user", content: "at10000" }],
      });
      assert.equal(at10000.status, 200);
      assert.equal(mockA.requests.length, 1);
      assert.equal(mockB.requests.length, 0);

      // 核验超大 Retry-After 封顶于 MAX_COOLDOWN_MS 与策略版本常量
      const policy = getCooldownPolicyConstants();
      assert.equal(policy.version, COOLDOWN_POLICY_VERSION);
      assert.equal(policy.maxCooldownMs, MAX_COOLDOWN_MS);
      const tCap = harness.sandbox.clock.now();
      mockA.enqueueBehavior({ mode: "http_error", httpStatus: 429, httpHeaders: { "retry-after": "999999" } });
      await httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
        model: "default-code",
        messages: [{ role: "user", content: "cap" }],
      });
      assert.equal(harness.handle.store.getAccountSnapshot("acct_A")!.cooldownUntil, tCap + MAX_COOLDOWN_MS);

      // 全账号禁用/冷却时返回分类汇总且追加上游请求为 0
      await harness.sandbox.host.invokeRpc("pcc.providers.toggle_account", { accountId: "acct_A", disabled: true });
      await harness.sandbox.host.invokeRpc("pcc.providers.toggle_account", { accountId: "acct_B", disabled: true });
      await harness.sandbox.host.invokeRpc("pcc.providers.toggle_account", { accountId: "acct_C", disabled: true });
      mockA.reset();
      mockB.reset();
      mockC.reset();
      const allDown = await httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
        model: "default-code",
        messages: [{ role: "user", content: "none" }],
      });
      assert.equal(allDown.status, 503);
      assert.equal(mockA.requests.length + mockB.requests.length + mockC.requests.length, 0);
    } finally {
      await Promise.all([mockA.close(), mockB.close(), mockC.close()]);
      await harness.cleanup();
    }
  });

  it("TC-PCC-pcc-013: 四协议 API Key / 中转双号独立配置、只读连通探测不改启停态、Vault 隔离与禁用不命中", async () => {
    const harness = await createGatewayHarness();
    const mockA = new MockLlmUpstream("openai_chat");
    const mockB = new MockLlmUpstream("openai_chat");

    try {
      await Promise.all([mockA.start(), mockB.start()]);
      mockA.setDefaultBehavior({ mode: "fast_text", includeTools: false });
      mockB.setDefaultBehavior({ mode: "fast_text", includeTools: false });
      const closedPort = await allocateClosedPort();

      const protocols: ProviderProtocol[] = ["openai_chat", "openai_responses", "anthropic_messages", "gemini"];
      for (const proto of protocols) {
        const keyA = `sk-tc013-${proto}-alpha-secret-9999`;
        const keyB = `sk-tc013-${proto}-beta-secret-8888`;
        const aId = `tc13_${proto}_a`;
        const bId = `tc13_${proto}_b`;

        await harness.sandbox.host.invokeRpc("pcc.providers.upsert_account", {
          accountId: aId,
          label: `${proto}-A`,
          protocol: proto,
          baseUrl: mockA.baseUrl,
          apiKey: keyA,
          models: [`m-${proto}`],
        });
        await harness.sandbox.host.invokeRpc("pcc.providers.upsert_account", {
          accountId: bId,
          label: `${proto}-B`,
          protocol: proto,
          baseUrl: `http://127.0.0.1:${closedPort}`,
          apiKey: keyB,
          models: [`m-${proto}`],
        });

        // 从独立管理连接读回：明文绝不出现在视图与 config.json，Vault 持有精确引用
        const listRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.list", {});
        const viewA = listRes.accounts.find((x: any) => x.accountId === aId);
        const viewB = listRes.accounts.find((x: any) => x.accountId === bId);
        assert.ok(viewA && viewB);
        assert.equal(JSON.stringify(listRes).includes(keyA), false);
        assert.equal(JSON.stringify(listRes).includes(keyB), false);
        assert.equal(harness.runtime.ctx.secrets.get(`provider:${aId}:api_key`), keyA);
        assert.equal(harness.runtime.ctx.secrets.get(`provider:${bId}:api_key`), keyB);

        // 连通探测：A 成功、B 拒绝连接，但 B 的 disabled 与 state 不被偷偷修改
        const testA = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.test_account", { accountId: aId });
        const testB = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.test_account", { accountId: bId });
        assert.equal(testA.ok, true, `${proto} A 应探测成功`);
        assert.equal(testB.ok, false, `${proto} B 应探测失败`);
        const bAfterTest = harness.handle.store.getAccountSnapshot(bId)!;
        assert.equal(bAfterTest.disabled, false, "探测失败不得偷偷禁用账号 B");
        assert.equal(bAfterTest.state, "active");

        // 修正 B Base URL、配置路由组并禁用 A -> 请求同别名严格命中 B=1、A=0（PQS-01 改目标必须重传 apiKey 防止旧凭据跨目标复用）
        const fixB = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
          accountId: bId,
          label: `${proto}-B`,
          protocol: proto,
          baseUrl: mockB.baseUrl,
          apiKey: keyB,
          models: [`m-${proto}`],
        });
        assert.equal(fixB.ok, true);
        await harness.sandbox.host.invokeRpc("pcc.providers.upsert_group", {
          name: `grp-tc13-${proto}`,
          modelAlias: `alias-tc13-${proto}`,
          members: [
            { accountId: aId, upstreamModel: `m-${proto}` },
            { accountId: bId, upstreamModel: `m-${proto}` },
          ],
        });
        await harness.sandbox.host.invokeRpc("pcc.providers.toggle_account", { accountId: aId, disabled: true });

        mockA.reset();
        mockB.reset();
        const reqSpec = buildClientEndpointAndPayload(proto, `alias-tc13-${proto}`, false);
        const callRes = await httpJsonPost(harness.port, reqSpec.path, harness.gatewayToken, reqSpec.body);
        assert.equal(callRes.status, 200);
        assert.equal(mockA.requests.length, 0, `${proto} 禁用账号 A 命中数必须为 0`);
        assert.equal(mockB.requests.length, 1, `${proto} 启用账号 B 命中数必须为 1`);
      }

      // 校验磁盘 config.json 绝不含明文 API Key
      const rawCfg = await fs.readFile(harness.sandbox.paths.configPath(), "utf8");
      assert.equal(rawCfg.includes("sk-tc013-"), false, "主配置只能存 secretRef 严禁存明文 API Key");
    } finally {
      await Promise.all([mockA.close(), mockB.close()]);
      await harness.cleanup();
    }
  });

  it("TC-PCC-pcc-014: 三厂商 OAuth 双号并存、Codex 1455 占口降级/无 scope 刷新、AGY 无 openid 与回调生命周期", async () => {
    const oauthMock = new MockOAuthServer();
    const upstreamMock = new MockLlmUpstream("openai_responses");
    await Promise.all([oauthMock.start(), upstreamMock.start()]);
    upstreamMock.setDefaultBehavior({ mode: "fast_text", includeTools: false });

    const harness = await createGatewayHarness({
      oauthEndpoints: {
        codex: {
          authorizeUrl: `${oauthMock.baseUrl}/codex/authorize`,
          tokenUrl: `${oauthMock.baseUrl}/oauth/token`,
          defaultBaseUrl: upstreamMock.baseUrl,
          callbackPort: 1455,
        },
        claude: {
          authorizeUrl: `${oauthMock.baseUrl}/claude/authorize`,
          tokenUrl: `${oauthMock.baseUrl}/oauth/token`,
          bootstrapUrl: `${oauthMock.baseUrl}/bootstrap`,
          defaultBaseUrl: upstreamMock.baseUrl,
        },
        antigravity: {
          authorizeUrl: `${oauthMock.baseUrl}/agy/authorize`,
          tokenUrl: `${oauthMock.baseUrl}/oauth/token`,
          codeAssistBaseUrl: oauthMock.baseUrl,
          defaultBaseUrl: upstreamMock.baseUrl,
          callbackPort: 0,
        },
      },
    });

    const eventsSub = harness.sandbox.host.subscribe<Record<string, never>, { kind: string; summary: string }>(
      "pcc.events.stream",
      {},
    );

    try {
      // 1. 占用 1455 端口（若宿主已占则转为只读存活观测），验证 Codex 自动降级 paste 模式且占位存活
      const occupant1455 = await harness.sandbox.occupyOrObservePort(1455, "codex-1455-occupant");
      const codexS1 = await harness.sandbox.host.invokeRpc<any, any>("pcc.oauth.start", {
        provider: "codex",
        accountLabel: "codex-O1",
      });
      assert.equal(codexS1.ok, true);
      assert.equal(codexS1.callbackMode, "paste", "1455 已占用时 Codex 必须无害降级为 paste 模式");
      const codexAuthUrl = new URL(codexS1.authorizeUrl);
      assert.equal(codexAuthUrl.searchParams.get("prompt"), "login", "Codex 授权链接必须携带 prompt=login");
      assert.equal((await occupant1455.verifyAlive()).alive, true, "1455 既有占位服务必须存活不受影响");

      // 错 state 拒绝（零写盘）
      const badState = await harness.sandbox.host.invokeRpc<any, any>("pcc.oauth.submit_callback", {
        sessionId: codexS1.sessionId,
        callbackUrlOrCode: `http://localhost:1455/auth/callback?code=c_bad&state=wrong_state`,
      });
      assert.equal(badState.ok, false);
      assert.equal(badState.code, "STATE_MISMATCH");

      // 正常提交完成 O1 并验证已消费重放拒绝
      const rawCallback1 = `http://localhost:1455/auth/callback?code=code_codex_o1_secret&state=${codexS1.state}`;
      const codexDone1 = await harness.sandbox.host.invokeRpc<any, any>("pcc.oauth.submit_callback", {
        sessionId: codexS1.sessionId,
        callbackUrlOrCode: rawCallback1,
      });
      assert.equal(codexDone1.ok, true);
      const replay1 = await harness.sandbox.host.invokeRpc<any, any>("pcc.oauth.submit_callback", {
        sessionId: codexS1.sessionId,
        callbackUrlOrCode: rawCallback1,
      });
      assert.equal(replay1.ok, false);
      assert.equal(replay1.code, "SESSION_ALREADY_CONSUMED");
      const st1 = await harness.sandbox.host.invokeRpc<any, any>("pcc.oauth.status", { sessionId: codexS1.sessionId });
      assert.equal(st1.status, "completed");

      // Codex O2（同厂商双号独立并存）
      const codexS2 = await harness.sandbox.host.invokeRpc<any, any>("pcc.oauth.start", {
        provider: "codex",
        accountLabel: "codex-O2",
      });
      const codexDone2 = await harness.sandbox.host.invokeRpc<any, any>("pcc.oauth.submit_callback", {
        sessionId: codexS2.sessionId,
        callbackUrlOrCode: `code_codex_o2`,
        state: codexS2.state,
      });
      assert.equal(codexDone2.ok, true);
      assert.notEqual(codexDone1.accountId, codexDone2.accountId);

      // 2. Claude 双号并存 + 取消后再回调拒绝 + 时钟超 expiresAt 拒绝
      const claudeCancelled = await harness.sandbox.host.invokeRpc<any, any>("pcc.oauth.start", {
        provider: "claude",
        accountLabel: "claude-cancel-test",
      });
      const cancelRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.oauth.cancel", {
        sessionId: claudeCancelled.sessionId,
      });
      assert.equal(cancelRes.ok, true);
      const afterCancel = await harness.sandbox.host.invokeRpc<any, any>("pcc.oauth.submit_callback", {
        sessionId: claudeCancelled.sessionId,
        callbackUrlOrCode: `code_after_cancel#${claudeCancelled.state}`,
      });
      assert.equal(afterCancel.ok, false);
      assert.equal(afterCancel.code, "SESSION_EXPIRED");

      const claudeExp = await harness.sandbox.host.invokeRpc<any, any>("pcc.oauth.start", {
        provider: "claude",
        accountLabel: "claude-exp-test",
      });
      harness.sandbox.clock.advanceBy(11 * 60 * 1000); // 推过 10 分钟有效期
      const afterExp = await harness.sandbox.host.invokeRpc<any, any>("pcc.oauth.submit_callback", {
        sessionId: claudeExp.sessionId,
        callbackUrlOrCode: `code_expired#${claudeExp.state}`,
      });
      assert.equal(afterExp.ok, false);
      assert.equal(afterExp.code, "SESSION_EXPIRED");

      const claudeAccounts: string[] = [];
      for (const lbl of ["claude-O1", "claude-O2"]) {
        const s = await harness.sandbox.host.invokeRpc<any, any>("pcc.oauth.start", { provider: "claude", accountLabel: lbl });
        const d = await harness.sandbox.host.invokeRpc<any, any>("pcc.oauth.submit_callback", {
          sessionId: s.sessionId,
          callbackUrlOrCode: `code_${lbl}#${s.state}`,
        });
        assert.equal(d.ok, true);
        claudeAccounts.push(d.accountId);
      }
      assert.notEqual(claudeAccounts[0], claudeAccounts[1]);

      // 3. Antigravity 双号（无 openid scope + 本地回环回调 + loadCodeAssist/onboardUser）
      const agyAccounts: string[] = [];
      for (const lbl of ["agy-O1", "agy-O2"]) {
        const s = await harness.sandbox.host.invokeRpc<any, any>("pcc.oauth.start", {
          provider: "antigravity",
          accountLabel: lbl,
        });
        assert.equal(s.ok, true);
        assert.equal(s.callbackMode, "local");
        const agyUrl = new URL(s.authorizeUrl);
        const scopeVal = agyUrl.searchParams.get("scope") ?? "";
        assert.equal(scopeVal.split(/\s+/).includes("openid"), false, "AGY 授权链接严禁包含 openid scope");
        const redirectUri = agyUrl.searchParams.get("redirect_uri")!;
        const cbUrl = new URL(redirectUri);
        const cbResp = await httpJsonGet(Number(cbUrl.port), `${cbUrl.pathname}?code=code_${lbl}&state=${s.state}`);
        assert.equal(cbResp.status, 200);
        const st = await harness.sandbox.host.invokeRpc<any, any>("pcc.oauth.status", { sessionId: s.sessionId });
        assert.equal(st.status, "completed");
        agyAccounts.push(st.accountId);
      }
      assert.notEqual(agyAccounts[0], agyAccounts[1]);
      assert.ok(oauthMock.codeAssistCalls.some((c) => c.path.includes("loadCodeAssist")));
      assert.ok(oauthMock.codeAssistCalls.some((c) => c.path.includes("onboardUser")));

      // 4. Codex O1 临期双并发请求触发 Singleflight（仅 1 次刷新且严格省略 scope），O2 未受影响
      const o1Id = codexDone1.accountId as string;
      const o2Id = codexDone2.accountId as string;
      const o2BeforeToken = harness.runtime.ctx.secrets.get(`provider:${o2Id}:oauth_access`);
      await harness.sandbox.host.invokeRpc("pcc.providers.upsert_group", {
        name: "grp-codex-oauth",
        modelAlias: "codex-pool",
        members: [
          { accountId: o1Id, upstreamModel: "codex-m" },
          { accountId: o2Id, upstreamModel: "codex-m" },
        ],
      });
      await harness.handle.store.mutate((s) => {
        const o1 = s.accounts.find((x) => x.accountId === o1Id)!;
        o1.tokenExpiresAt = harness.sandbox.clock.now() + 30_000; // 落在 5 分钟提前刷新窗口内
        return s;
      });
      const refreshBarrier = createDeferred<void>();
      let refreshCalls = 0;
      oauthMock.onRefreshToken = async (req) => {
        refreshCalls += 1;
        assert.equal("scope" in req.params, false, "Codex 刷新请求严禁发送 scope 字段");
        await refreshBarrier.promise;
        return {
          status: 200,
          body: { access_token: "codex_o1_refreshed_tok", refresh_token: "codex_o1_refreshed_rt", expires_in: 3600 },
        };
      };
      const p1 = httpJsonPost(harness.port, "/v1/responses", harness.gatewayToken, { model: "codex-pool", input: "r1" });
      const p2 = httpJsonPost(harness.port, "/v1/responses", harness.gatewayToken, { model: "codex-pool", input: "r2" });
      await new Promise((r) => setImmediate(r));
      refreshBarrier.resolve();
      const [res1, res2] = await Promise.all([p1, p2]);
      assert.equal(res1.status, 200);
      assert.equal(res2.status, 200);
      assert.equal(refreshCalls, 1, "同 epoch 并发刷新必须命中 Singleflight 仅发 1 次刷新请求");
      assert.equal(harness.runtime.ctx.secrets.get(`provider:${o1Id}:oauth_access`), "codex_o1_refreshed_tok");
      assert.equal(harness.runtime.ctx.secrets.get(`provider:${o2Id}:oauth_access`), o2BeforeToken);

      // 5. 同 epoch invalid_grant 标 O1 为 auth_expired 并无缝切 O2；真实 429 标 cooldown 并切 O2
      await harness.handle.store.mutate((s) => {
        s.accounts.find((x) => x.accountId === o1Id)!.tokenExpiresAt = harness.sandbox.clock.now() + 10_000;
        return s;
      });
      oauthMock.onRefreshToken = async () => ({
        status: 400,
        body: { error: "invalid_grant", error_description: "refresh token revoked" },
      });
      upstreamMock.reset();
      const failoverAfterInvalidGrant = await httpJsonPost(harness.port, "/v1/responses", harness.gatewayToken, {
        model: "codex-pool",
        input: "after-invalid-grant",
      });
      assert.equal(failoverAfterInvalidGrant.status, 200);
      assert.equal(harness.handle.store.getAccountSnapshot(o1Id)!.state, "auth_expired");
      assert.equal(upstreamMock.requests.length, 1);
      assert.equal(upstreamMock.requests[0]!.headers.authorization, `Bearer ${o2BeforeToken}`);

      // 回调原文与明文 Token 不得进入 config.json 或事件流
      const rawCfg = await fs.readFile(harness.sandbox.paths.configPath(), "utf8");
      assert.equal(rawCfg.includes("code_codex_o1_secret"), false);
      assert.equal(rawCfg.includes("codex_o1_refreshed_tok"), false);
      assert.equal(JSON.stringify(eventsSub.events).includes("code_codex_o1_secret"), false);
    } finally {
      eventsSub.unsubscribe();
      await Promise.all([oauthMock.close(), upstreamMock.close()]);
      await harness.cleanup();
    }
  });

  it("TC-PCC-pcc-015: 三厂商 OAuth 延迟旧刷新成功/旧 invalid_grant 跨禁用、重授权(e->e+1)、改凭据与删除均零污染", async () => {
    const oauthMock = new MockOAuthServer();
    const upstreamMock = new MockLlmUpstream("openai_responses");
    await Promise.all([oauthMock.start(), upstreamMock.start()]);
    upstreamMock.setDefaultBehavior({ mode: "fast_text", includeTools: false });

    const commitDecisions: Array<{
      accountId: string;
      startEpoch: number;
      currentEpoch: number | null;
      outcome: string;
      applied: boolean;
      reason: string;
    }> = [];

    const harness = await createGatewayHarness({
      oauthEndpoints: {
        codex: {
          authorizeUrl: `${oauthMock.baseUrl}/codex/auth`,
          tokenUrl: `${oauthMock.baseUrl}/oauth/token`,
          defaultBaseUrl: upstreamMock.baseUrl,
          callbackPort: 0,
        },
        claude: {
          authorizeUrl: `${oauthMock.baseUrl}/claude/auth`,
          tokenUrl: `${oauthMock.baseUrl}/oauth/token`,
          defaultBaseUrl: upstreamMock.baseUrl,
        },
        antigravity: {
          authorizeUrl: `${oauthMock.baseUrl}/agy/auth`,
          tokenUrl: `${oauthMock.baseUrl}/oauth/token`,
          codeAssistBaseUrl: oauthMock.baseUrl,
          defaultBaseUrl: upstreamMock.baseUrl,
          callbackPort: 0,
        },
      },
      onCommitDecision: (ev) => commitDecisions.push(ev),
    });

    const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

    const loginOAuth = async (provider: OAuthProviderId, label: string): Promise<{ accountId: string; epoch: number }> => {
      const started = await harness.sandbox.host.invokeRpc<any, any>("pcc.oauth.start", { provider, accountLabel: label });
      assert.equal(started.ok, true);
      const done = await harness.sandbox.host.invokeRpc<any, any>("pcc.oauth.submit_callback", {
        sessionId: started.sessionId,
        callbackUrlOrCode: `code_${provider}_${label}_${Math.random().toString(36).slice(2)}`,
        state: started.state,
      });
      assert.equal(done.ok, true);
      return { accountId: done.accountId as string, epoch: done.credentialEpoch as number };
    };

    try {
      const providers: OAuthProviderId[] = ["codex", "claude", "antigravity"];

      for (const provider of providers) {
        // 先建立对照账号 O2 验证全程哈希 0 变化
        const o2 = await loginOAuth(provider, `${provider}-peer-o2`);
        const o2HashBefore = sha(harness.runtime.ctx.secrets.get(`provider:${o2.accountId}:oauth_access`) ?? "");

        for (const mutation of ["disable", "reauth"] as const) {
          for (const lateOutcome of ["refresh_success", "invalid_grant"] as const) {
            const label = `${provider}-${mutation}-${lateOutcome}`;
            const { accountId, epoch: e } = await loginOAuth(provider, label);
            const oldRt = harness.runtime.ctx.secrets.get(`provider:${accountId}:oauth_refresh`)!;

            // 触发临期刷新窗口
            await harness.handle.store.mutate((s) => {
              s.accounts.find((x) => x.accountId === accountId)!.tokenExpiresAt = harness.sandbox.clock.now() + 10_000;
              return s;
            });

            const barrierOld = createDeferred<void>();
            const enteredOld = createDeferred<void>();
            let oldRefreshCount = 0;
            let newEpochRefreshCount = 0;

            oauthMock.onRefreshToken = async (req) => {
              if (req.params.refresh_token === oldRt) { // epoch = e 刷新请求在门闩汇合
                oldRefreshCount += 1;
                enteredOld.resolve();
                await barrierOld.promise;
                if (lateOutcome === "refresh_success") {
                  return { status: 200, body: { access_token: `stale_tok_${label}`, refresh_token: `stale_rt_${label}`, expires_in: 3600 } };
                }
                return { status: 400, body: { error: "invalid_grant" } };
              }
              // epoch = e+1 的独立新刷新请求
              newEpochRefreshCount += 1;
              return { status: 200, body: { access_token: `fresh_e1_tok_${label}`, refresh_token: `fresh_e1_rt_${label}`, expires_in: 3600 } };
            };

            // 同 epoch=e 双并发刷新汇合在 singleflight
            const flightA = harness.handle.oauth.refreshAccountTokenSingleflight(accountId, e);
            const flightB = harness.handle.oauth.refreshAccountTokenSingleflight(accountId, e);
            await enteredOld.promise;
            assert.equal(oldRefreshCount, 1, `${label} 同 epoch 并发刷新只允许发出 1 次请求`);

            if (mutation === "disable") {
              await harness.sandbox.host.invokeRpc("pcc.providers.toggle_account", { accountId, disabled: true });
              const vaultHashBefore = sha(harness.runtime.ctx.secrets.get(`provider:${accountId}:oauth_access`) ?? "");
              barrierOld.resolve();
              const [rA, rB] = await Promise.all([flightA, flightB]);
              assert.equal(rA.applied, false);
              assert.equal(rB.applied, false);
              const snap = harness.handle.store.getAccountSnapshot(accountId)!;
              assert.equal(snap.disabled, true);
              assert.equal(snap.state, "disabled");
              assert.equal(sha(harness.runtime.ctx.secrets.get(`provider:${accountId}:oauth_access`) ?? ""), vaultHashBefore);
            } else {
              // 重授权推进至 e+1，且在释放旧 e 之前安排一次新 epoch e+1 临期刷新，证实两个 singleflight 独立运行
              const reauthed = await loginOAuth(provider, label);
              assert.equal(reauthed.accountId, accountId);
              assert.equal(reauthed.epoch, e + 1);
              const e1RefreshRes = await harness.handle.oauth.refreshAccountTokenSingleflight(accountId, e + 1);
              assert.equal(e1RefreshRes.ok, true);
              assert.equal(e1RefreshRes.applied, true);
              assert.equal(newEpochRefreshCount, 1, `${label} 新 epoch 必须建立独立 singleflight`);

              // 现在才释放旧 epoch e 的迟到结果（无论成功还是 invalid_grant 都不得覆盖或标过期）
              barrierOld.resolve();
              const [rA, rB] = await Promise.all([flightA, flightB]);
              assert.equal(rA.applied, false);
              assert.equal(rB.applied, false);
              const snap = harness.handle.store.getAccountSnapshot(accountId)!;
              assert.equal(snap.credentialEpoch, e + 1);
              assert.equal(snap.state, "active", `${label} 迟到旧 ${lateOutcome} 绝不可将新授权账号标为过期`);
              assert.equal(harness.runtime.ctx.secrets.get(`provider:${accountId}:oauth_access`), `fresh_e1_tok_${label}`);
            }
          }
        }

        // 核验 O2 凭据哈希全程零变更
        assert.equal(sha(harness.runtime.ctx.secrets.get(`provider:${o2.accountId}:oauth_access`) ?? ""), o2HashBefore);
      }

      // 额外验证：旧刷新在途时删除账号 -> 迟到结果不得复活账号或写入 Vault
      const delAcct = await loginOAuth("codex", "codex-delete-race");
      const delBarrier = createDeferred<void>();
      const delEntered = createDeferred<void>();
      oauthMock.onRefreshToken = async () => {
        delEntered.resolve();
        await delBarrier.promise;
        return { status: 200, body: { access_token: "zombie_token", refresh_token: "zombie_rt", expires_in: 3600 } };
      };
      const delFlight = harness.handle.oauth.refreshAccountTokenSingleflight(delAcct.accountId, delAcct.epoch);
      await delEntered.promise;
      await harness.sandbox.host.invokeRpc("pcc.providers.delete_account", { accountId: delAcct.accountId });
      delBarrier.resolve();
      const delRes = await delFlight;
      assert.equal(delRes.applied, false);
      assert.equal(harness.handle.store.getAccountSnapshot(delAcct.accountId), undefined, "删除账号后旧刷新不得复活该账号");
      assert.equal(harness.runtime.ctx.secrets.get(`provider:${delAcct.accountId}:oauth_access`), undefined);
      assert.ok(commitDecisions.some((d) => d.accountId === delAcct.accountId && d.applied === false));
    } finally {
      await Promise.all([oauthMock.close(), upstreamMock.close()]);
      await harness.cleanup();
    }
  });

  it("CR-S06: OAuth 回调原子转 exchanging（并发双回调仅 1 次换票）且在途取消 0 写 Vault 保持 cancelled", async () => {
    const exchangeEntered = createDeferred<void>(); // 换票请求进入屏障
    const exchangeRelease = createDeferred<void>(); // 换票响应放行屏障
    let exchangeRequestCount = 0; // 记录真实网络换票请求次数

    const gatedTokenServer = http.createServer((req, res) => { // 构造带可控屏障的本地 OAuth 换票桩
      if (req.url === "/oauth/token" && req.method === "POST") {
        exchangeRequestCount += 1; // 累加换票次数
        exchangeEntered.resolve(); // 通知测试已进入网络换票
        void exchangeRelease.promise.then(() => { // 等待测试释放门闩后返回有效 Token
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              access_token: "should_never_be_persisted_tok",
              refresh_token: "should_never_be_persisted_rt",
              expires_in: 3600,
            }),
          );
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => gatedTokenServer.listen(0, "127.0.0.1", () => resolve())); // 绑定随机回环端口
    const addr = gatedTokenServer.address() as net.AddressInfo;
    const tokenBaseUrl = `http://127.0.0.1:${addr.port}`;

    const harness = await createGatewayHarness({
      oauthEndpoints: {
        codex: {
          authorizeUrl: `${tokenBaseUrl}/codex/auth`,
          tokenUrl: `${tokenBaseUrl}/oauth/token`,
          defaultBaseUrl: `${tokenBaseUrl}/api`,
          callbackPort: 0,
        },
      },
    });

    try {
      const started = await harness.sandbox.host.invokeRpc<
        unknown,
        { ok: true; sessionId: string; state: string }
      >("pcc.oauth.start", { provider: "codex", accountLabel: "s06-race-acct" }); // 启动 OAuth 会话
      assert.equal(started.ok, true);

      // 并发提交两次相同合法回调：仅第一次原子领取并进入网络换票，第二次立即被拦截拒绝
      const firstCbPromise = harness.sandbox.host.invokeRpc<
        unknown,
        { ok: boolean; code?: string }
      >("pcc.oauth.submit_callback", {
        sessionId: started.sessionId,
        callbackUrlOrCode: `http://127.0.0.1/cb?code=code_s06&state=${started.state}`,
      });
      await exchangeEntered.promise; // 确保首次回调已进入网络换票阶段

      const secondCbResult = await harness.sandbox.host.invokeRpc<
        unknown,
        { ok: boolean; code?: string }
      >("pcc.oauth.submit_callback", {
        sessionId: started.sessionId,
        callbackUrlOrCode: `http://127.0.0.1/cb?code=code_s06&state=${started.state}`,
      }); // 在首次换票在途时并发触发二次回调
      assert.equal(secondCbResult.ok, false, "并发二次回调必须被拒绝");
      assert.equal(secondCbResult.code, "SESSION_ALREADY_CONSUMED", "并发二次回调须返回 SESSION_ALREADY_CONSUMED");
      assert.equal(exchangeRequestCount, 1, "并发双回调全链路只允许发出 1 次网络换票请求");

      // 在途取消会话，然后放行换票成功响应：必须 0 写 Vault、0 建账号、状态保持 cancelled
      const cancelRes = await harness.sandbox.host.invokeRpc<unknown, { ok: boolean; status?: string }>(
        "pcc.oauth.cancel",
        { sessionId: started.sessionId },
      );
      assert.equal(cancelRes.ok, true);
      assert.equal(cancelRes.status, "cancelled");

      exchangeRelease.resolve(); // 放行已发出的换票网络响应
      const firstCbResult = await firstCbPromise;
      assert.equal(firstCbResult.ok, false, "在途取消后换票返回必须放弃提交");
      assert.equal(firstCbResult.code, "SESSION_EXPIRED");

      const statusAfter = await harness.sandbox.host.invokeRpc<unknown, { status: string }>("pcc.oauth.status", {
        sessionId: started.sessionId,
      });
      assert.equal(statusAfter.status, "cancelled", "在途取消后状态必须保持 cancelled 不被覆写为 completed");
      assert.equal(
        harness.runtime.ctx.secrets.listRefs().filter((ref) => ref.includes("oauth")).length,
        0,
        "在途取消后换票返回必须 0 写入 Vault",
      );
      assert.equal(harness.handle.store.getHotSection().accounts.length, 0, "在途取消后不得创建 OAuth 账号");
    } finally {
      await new Promise<void>((resolve) => {
        gatedTokenServer.closeAllConnections?.();
        gatedTokenServer.close(() => resolve());
      });
      await harness.cleanup();
    }
  });

  it("CR-S06-R2: 首个 Vault 持久化屏障处并发 cancelSession 必须返回失败，取消结果、会话终态、账号与 Vault 100% 一致", async () => {
    const tokenServer = http.createServer((req, res) => { // 本地即时换票桩
      if (req.url === "/oauth/token" && req.method === "POST") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            access_token: "committed_s06_r2_access_tok",
            refresh_token: "committed_s06_r2_refresh_tok",
            expires_in: 3600,
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => tokenServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = tokenServer.address() as net.AddressInfo;
    const tokenBaseUrl = `http://127.0.0.1:${addr.port}`;

    const harness = await createGatewayHarness({
      oauthEndpoints: {
        codex: {
          authorizeUrl: `${tokenBaseUrl}/codex/auth`,
          tokenUrl: `${tokenBaseUrl}/oauth/token`,
          defaultBaseUrl: `${tokenBaseUrl}/api`,
          callbackPort: 0,
        },
      },
    });

    const vaultWriteEntered = createDeferred<void>(); // 首个 Vault 写进入屏障
    const vaultWriteRelease = createDeferred<void>(); // 放行 Vault 写屏障
    const secrets = harness.runtime.ctx.secrets;
    const origSet = secrets.set.bind(secrets);
    let interceptedFirstVaultWrite = false;
    secrets.set = async (ref, kind, plaintext) => { // 在首个 OAuth Vault 持久化调用处挂起屏障验证不可取消态 committing（修复 S06）
      if (!interceptedFirstVaultWrite && ref.includes(":oauth_access")) {
        interceptedFirstVaultWrite = true;
        vaultWriteEntered.resolve();
        await vaultWriteRelease.promise;
      }
      return origSet(ref, kind, plaintext);
    };

    try {
      const started = await harness.sandbox.host.invokeRpc<
        unknown,
        { ok: true; sessionId: string; state: string }
      >("pcc.oauth.start", { provider: "codex", accountLabel: "s06-commit-barrier" });
      assert.equal(started.ok, true);

      const submitPromise = harness.sandbox.host.invokeRpc<
        unknown,
        { ok: true; accountId: string; credentialEpoch: number } | { ok: false; code: string }
      >("pcc.oauth.submit_callback", {
        sessionId: started.sessionId,
        callbackUrlOrCode: `http://127.0.0.1/cb?code=code_commit_r2&state=${started.state}`,
      });

      await vaultWriteEntered.promise; // 此时回调已在会话锁内进入不可取消态 committing 并停在首个 Vault 写

      // 在持久化屏障处并发调用 cancelSession：必须观测到已不可取消并返回失败（严禁返回 ok:true）
      const cancelDuringCommit = await harness.sandbox.host.invokeRpc<
        unknown,
        { ok: true; status: string } | { ok: false; code: string }
      >("pcc.oauth.cancel", { sessionId: started.sessionId });
      assert.equal(cancelDuringCommit.ok, false, "进入 committing 后 cancelSession 必须返回失败，禁止假成功");
      assert.equal(cancelDuringCommit.code, "ALREADY_COMPLETED");

      vaultWriteRelease.resolve(); // 放行持久化写入
      const submitRes = await submitPromise;
      assert.equal(submitRes.ok, true, "进入 committing 后回调必须完成提交");
      if (!submitRes.ok) throw new Error("unreachable");

      const statusAfter = await harness.sandbox.host.invokeRpc<unknown, { status: string; accountId?: string }>(
        "pcc.oauth.status",
        { sessionId: started.sessionId },
      );
      assert.equal(statusAfter.status, "completed", "最终会话态必须为 completed");
      assert.equal(statusAfter.accountId, submitRes.accountId);
      assert.equal(
        harness.handle.store.getHotSection().accounts.some((a) => a.accountId === submitRes.accountId),
        true,
        "账号必须已一致写入配置",
      );
      assert.equal(
        secrets.get(`provider:${submitRes.accountId}:oauth_access`),
        "committed_s06_r2_access_tok",
        "Vault 必须持有已提交的 access_token",
      );
    } finally {
      secrets.set = origSet; // 恢复原 secrets.set
      await new Promise<void>((resolve) => {
        tokenServer.closeAllConnections?.();
        tokenServer.close(() => resolve());
      });
      await harness.cleanup();
    }
  });

  it("CR-S07: 网关 AuthExpired 与 Cooldown 持久化失败时有界收口、无 unhandledRejection 且后续请求继续服务", async () => {
    const mockA = new MockLlmUpstream("openai_chat");
    const mockB = new MockLlmUpstream("openai_chat");
    await Promise.all([mockA.start(), mockB.start()]);
    mockB.setDefaultBehavior({ mode: "fast_text", includeTools: false });

    const harness = await createGatewayHarness();
    const unhandledErrors: unknown[] = []; // 捕获进程级未处理 Promise 拒绝
    const onUnhandled = (reason: unknown) => {
      unhandledErrors.push(reason); // 记录任何逃逸的 unhandledRejection
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      await harness.sandbox.host.invokeRpc("pcc.providers.upsert_account", {
        accountId: "s07_acct_a",
        label: "s07-a",
        protocol: "openai_chat",
        baseUrl: mockA.baseUrl,
        apiKey: "sk-s07-account-a-12345678",
        models: ["gpt-test"],
      });
      await harness.sandbox.host.invokeRpc("pcc.providers.upsert_account", {
        accountId: "s07_acct_b",
        label: "s07-b",
        protocol: "openai_chat",
        baseUrl: mockB.baseUrl,
        apiKey: "sk-s07-account-b-12345678",
        models: ["gpt-test"],
      });
      await harness.sandbox.host.invokeRpc("pcc.providers.upsert_group", {
        groupId: "s07-group",
        name: "s07-group",
        modelAlias: "s07-model",
        strategy: "priority",
        members: [
          { accountId: "s07_acct_a", upstreamModel: "gpt-test", priority: 1 },
          { accountId: "s07_acct_b", upstreamModel: "gpt-test", priority: 2 },
        ],
      });

      // 注入 ProvidersStore.mutate 写盘故障（模拟磁盘满 ENOSPC），覆盖 401 AuthExpired 与 429 Cooldown 两条异步持久化路径
      const origMutate = harness.handle.store.mutate.bind(harness.handle.store);
      let failPersistCount = 0;
      (harness.handle.store as unknown as { mutate: typeof origMutate }).mutate = async (...args) => {
        failPersistCount += 1; // 记录被拦截的持久化次数
        throw new Error("ENOSPC: simulated disk full during account state persistence"); // 抛出持久化失败
      };

      // 1) 401 AuthExpired 持久化抛错：不得挂起连接或泄漏 unhandledRejection，正常切备号 B 返回 200
      mockA.enqueueBehavior({ mode: "http_error", httpStatus: 401, httpBody: { error: { message: "bad auth" } } });
      const res401 = await httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
        model: "s07-model",
        messages: [{ role: "user", content: "ping-401" }],
      });
      assert.equal(res401.status, 200, "401 持久化抛错后应有界收口并切备号成功返回 200");

      // 2) 429 Cooldown 持久化抛错且备号 B 返回 503：两个账号状态写盘均失败时仍须有界返回 503 JSON
      mockA.enqueueBehavior({ mode: "http_error", httpStatus: 429, httpHeaders: { "retry-after": "5" } });
      mockB.enqueueBehavior({ mode: "http_error", httpStatus: 503 });
      const res429 = await httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
        model: "s07-model",
        messages: [{ role: "user", content: "ping-429" }],
      });
      assert.equal(res429.status, 503, "双号持久化均失败时仍应在有界时间内返回 503 错误响应");
      assert.ok(failPersistCount >= 3, "故障注入必须实际命中 AuthExpired 与 Cooldown 持久化路径");

      // 3) 恢复正常持久化后，后续请求继续正常服务
      (harness.handle.store as unknown as { mutate: typeof origMutate }).mutate = origMutate;
      mockA.enqueueBehavior({ mode: "fast_text", includeTools: false });
      const resHealthy = await httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
        model: "s07-model",
        messages: [{ role: "user", content: "ping-recovered" }],
      });
      assert.equal(resHealthy.status, 200, "异常收口后后续请求必须继续正常服务");

      await new Promise((r) => setImmediate(r)); // 等待一轮事件循环核验无逃逸拒绝
      assert.equal(unhandledErrors.length, 0, `进程不允许出现任何 unhandledRejection，实际=${String(unhandledErrors[0])}`);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await Promise.all([mockA.close(), mockB.close()]);
      await harness.cleanup();
    }
  });
});

it("QI-03 CR4 · 历史空白 Key 拦截启用、路由组、模型目录和转发", async () => { // 借真实网关覆盖已存在的无效值
  const h = await createGatewayHarness(); // 启动隔离回环网关
  try {
    const rpc = (name: string, input: object) => h.sandbox.host.invokeRpc<object, any>(name, input); // 复用注册契约与校验
    const input = { label: "Fixture blank", protocol: "openai_chat", baseUrl: "http://127.0.0.1:1/v1", models: ["fixture-routing-model"] }; // 避免真实网络与凭据
    const created = await rpc("pcc.providers.upsert_account", { ...input, apiKey: "fixture-original" }); // 先创建正常账号
    const accountId = created.account.accountId; // 获取实际账号 ID
    await h.runtime.ctx.secrets.set(`provider:${accountId}:api_key`, "api_key", " \t "); // 模拟旧版本落盘的空白值
    const headers = { Authorization: `Bearer ${h.gatewayToken}` }; // 使用隔离网关返回的凭据
    const models = await fetch(`http://127.0.0.1:${h.port}/v1/models`, { headers }); // 读取实际模型目录
    assert.equal((await models.text()).includes("fixture-routing-model"), false); // 不能宣告空白凭据模型
    assert.equal((await rpc("pcc.providers.toggle_account", { accountId, disabled: false })).code, "API_KEY_REQUIRED"); // 独立启用入口拒绝
    assert.equal((await rpc("pcc.providers.upsert_group", { name: "Fixture", modelAlias: "fixture-group", members: [{ accountId, upstreamModel: "fixture-routing-model" }] })).code, "API_KEY_REQUIRED"); // 禁止加入新组
    const response = await fetch(`http://127.0.0.1:${h.port}/v1/chat/completions`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ model: "fixture-routing-model", messages: [{ role: "user", content: "fixture" }] }) }); // 触发网关路由
    assert.equal(response.status, 503); // 在选路阶段就拒绝无可用账号
    await assert.rejects(rpc("pcc.providers.upsert_account", { ...input, apiKey: " \t " })); // 空白 API Key 无法通过新保存
  } finally { // 释放本地网关
    await h.cleanup(); // 仅读写沙箱自身目录
  }
});

describe("PQS-01 · 完整 API 根、Anthropic Bearer、环回无凭据与跨目标旧 Key 隔离", () => {
  it("base-relative 四协议完整 API 根：probe 与网关推理均命中精确相对路径且不重复拼 /v1 或 /v1beta", async () => {
    const h = await createGatewayHarness();
    const mockOpenAi = new MockLlmUpstream("openai_chat");
    const mockResponses = new MockLlmUpstream("openai_responses");
    const mockClaude = new MockLlmUpstream("anthropic_messages");
    const mockGemini = new MockLlmUpstream("gemini");
    try {
      await Promise.all([
        mockOpenAi.start(),
        mockResponses.start(),
        mockClaude.start(),
        mockGemini.start(),
      ]);
      const [p1, p2, p3, p4] = [mockOpenAi.port, mockResponses.port, mockClaude.port, mockGemini.port];
      const rpc = (name: string, input: object) => h.sandbox.host.invokeRpc<object, any>(name, input);

      const accounts = [
        {
          label: "volc-root",
          protocol: "openai_chat" as const,
          baseUrl: `http://127.0.0.1:${p1}/api/v3`,
          pathMode: "base-relative" as const,
          credentialMode: "protocol-default" as const,
          apiKey: "sk-pqs-volc",
          models: ["pqs-chat-v3"],
          mock: mockOpenAi,
          expectedPath: "/api/v3/chat/completions",
          clientEndpoint: "/v1/chat/completions",
          clientBody: { model: "pqs-chat-v3", stream: false, messages: [{ role: "user", content: "hi" }] },
        },
        {
          label: "qianfan-resp",
          protocol: "openai_responses" as const,
          baseUrl: `http://127.0.0.1:${p2}/v2`,
          pathMode: "base-relative" as const,
          credentialMode: "protocol-default" as const,
          apiKey: "sk-pqs-resp",
          models: ["pqs-resp-v2"],
          mock: mockResponses,
          expectedPath: "/v2/responses",
          clientEndpoint: "/v1/responses",
          clientBody: { model: "pqs-resp-v2", stream: false, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] },
        },
        {
          label: "claude-root",
          protocol: "anthropic_messages" as const,
          baseUrl: `http://127.0.0.1:${p3}/v1`,
          pathMode: "base-relative" as const,
          credentialMode: "protocol-default" as const,
          apiKey: "sk-pqs-claude",
          models: ["pqs-claude-v1"],
          mock: mockClaude,
          expectedPath: "/v1/messages",
          clientEndpoint: "/v1/messages",
          clientBody: { model: "pqs-claude-v1", max_tokens: 32, stream: false, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] },
        },
        {
          label: "gemini-root",
          protocol: "gemini" as const,
          baseUrl: `http://127.0.0.1:${p4}/v1beta`,
          pathMode: "base-relative" as const,
          credentialMode: "protocol-default" as const,
          apiKey: "sk-pqs-gemini",
          models: ["pqs-gemini-root"],
          mock: mockGemini,
          expectedPath: "/v1beta/models/pqs-gemini-root:generateContent",
          clientEndpoint: "/v1beta/models/pqs-gemini-root:generateContent",
          clientBody: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
        },
      ];

      for (const item of accounts) {
        const res = await rpc("pcc.providers.upsert_account", {
          label: item.label,
          protocol: item.protocol,
          baseUrl: item.baseUrl,
          pathMode: item.pathMode,
          credentialMode: item.credentialMode,
          apiKey: item.apiKey,
          models: item.models,
        });
        assert.equal(res.ok, true, `${item.label} 保存失败: ${JSON.stringify(res)}`);
        assert.equal(res.account.pathMode, "base-relative");
        assert.equal(res.account.credentialMode, "protocol-default");

        item.mock.enqueueBehavior({ mode: "fast_text", includeTools: false });
        const probeRes = await rpc("pcc.providers.test_account", { accountId: res.account.accountId });
        assert.equal(probeRes.ok, true, `${item.label} probe 失败: ${probeRes.message}`);

        item.mock.enqueueBehavior({ mode: "fast_text", includeTools: false });
        const gwRes = await httpJsonPost(h.port, item.clientEndpoint, h.gatewayToken, item.clientBody);
        assert.equal(gwRes.status, 200, `${item.label} 网关推理失败: ${gwRes.rawText}`);

        assert.equal(item.mock.requests.length, 2);
        assert.equal(item.mock.requests[0]?.pathname, item.expectedPath);
        assert.equal(item.mock.requests[1]?.pathname, item.expectedPath);
      }
    } finally {
      await Promise.all([mockOpenAi.close(), mockResponses.close(), mockClaude.close(), mockGemini.close()]);
      await h.cleanup();
    }
  });

  it("Anthropic Bearer 模式使用 Authorization Bearer 且不带 x-api-key，对比 legacy x-api-key，非 Anthropic 拒绝 bearer", async () => {
    const h = await createGatewayHarness();
    const mockBearer = new MockLlmUpstream("anthropic_messages");
    const mockXApiKey = new MockLlmUpstream("anthropic_messages");
    try {
      await Promise.all([mockBearer.start(), mockXApiKey.start()]);
      const [pBearer, pXKey] = [mockBearer.port, mockXApiKey.port];
      const rpc = (name: string, input: object) => h.sandbox.host.invokeRpc<object, any>(name, input);

      const invalidBearer = await rpc("pcc.providers.upsert_account", {
        label: "bad-bearer-openai",
        protocol: "openai_chat",
        baseUrl: `http://127.0.0.1:${pBearer}/v1`,
        credentialMode: "bearer",
        apiKey: "sk-bad",
        models: ["m-bad"],
      });
      assert.equal(invalidBearer.ok, false, "非 Anthropic 协议不允许选择 bearer 模式");

      const bearerAcc = await rpc("pcc.providers.upsert_account", {
        label: "anthropic-bearer",
        protocol: "anthropic_messages",
        baseUrl: `http://127.0.0.1:${pBearer}`,
        pathMode: "legacy",
        credentialMode: "bearer",
        apiKey: "sk-ant-bearer-secret",
        models: ["m-bearer"],
      });
      assert.equal(bearerAcc.ok, true);
      assert.equal(bearerAcc.account.credentialMode, "bearer");

      const legacyAcc = await rpc("pcc.providers.upsert_account", {
        label: "anthropic-xkey",
        protocol: "anthropic_messages",
        baseUrl: `http://127.0.0.1:${pXKey}`,
        models: ["m-xkey"],
        apiKey: "sk-ant-xkey-secret",
      });
      assert.equal(legacyAcc.ok, true);
      assert.equal(legacyAcc.account.credentialMode, "protocol-default");
      assert.equal(legacyAcc.account.pathMode, "legacy");

      mockBearer.enqueueBehavior({ mode: "fast_text", includeTools: false });
      mockBearer.enqueueBehavior({ mode: "fast_text", includeTools: false });
      assert.equal((await rpc("pcc.providers.test_account", { accountId: bearerAcc.account.accountId })).ok, true);
      const gwBearer = await httpJsonPost(h.port, "/v1/messages", h.gatewayToken, {
        model: "m-bearer",
        max_tokens: 32,
        stream: false,
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      });
      assert.equal(gwBearer.status, 200);

      for (const req of mockBearer.requests) {
        assert.equal(req.headers.authorization, "Bearer sk-ant-bearer-secret");
        assert.equal(req.headers["x-api-key"], undefined, "bearer 模式不得同时发送 x-api-key");
        assert.equal(req.headers["anthropic-version"], "2023-06-01");
      }

      mockXApiKey.enqueueBehavior({ mode: "fast_text", includeTools: false });
      mockXApiKey.enqueueBehavior({ mode: "fast_text", includeTools: false });
      assert.equal((await rpc("pcc.providers.test_account", { accountId: legacyAcc.account.accountId })).ok, true);
      const gwXKey = await httpJsonPost(h.port, "/v1/messages", h.gatewayToken, {
        model: "m-xkey",
        max_tokens: 32,
        stream: false,
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      });
      assert.equal(gwXKey.status, 200);

      for (const req of mockXApiKey.requests) {
        assert.equal(req.headers["x-api-key"], "sk-ant-xkey-secret");
        assert.equal(req.headers.authorization, undefined, "protocol-default Anthropic 不得发送 Authorization");
        assert.equal(req.headers["anthropic-version"], "2023-06-01");
      }
    } finally {
      await Promise.all([mockBearer.close(), mockXApiKey.close()]);
      await h.cleanup();
    }
  });

  for (const localCase of [
    { name: "Ollama", host: "localhost", model: "qwen3:8b" },
    { name: "LM Studio", host: "127.0.0.1", model: "qwen2.5-coder" },
  ]) {
    it(`loopback-none 参数化 (${localCase.name})：空凭据保存/探测/推理零认证头且非环回地址拒绝`, async () => {
      const h = await createGatewayHarness();
      const mockLocal = new MockLlmUpstream("openai_chat");
      try {
        await mockLocal.start();
        const port = mockLocal.port;
        const rpc = (name: string, input: object) => h.sandbox.host.invokeRpc<object, any>(name, input);

        // 非环回地址必须被拒绝
        const remoteRejected = await rpc("pcc.providers.upsert_account", {
          label: `${localCase.name}-remote`,
          protocol: "openai_chat",
          baseUrl: "https://api.example.com/v1",
          pathMode: "base-relative",
          credentialMode: "loopback-none",
          models: [localCase.model],
        });
        assert.equal(remoteRejected.ok, false, "非环回端点禁止使用 loopback-none");

        // 环回地址无需 apiKey 直接保存并处于 active
        const saved = await rpc("pcc.providers.upsert_account", {
          label: `${localCase.name}-local`,
          protocol: "openai_chat",
          baseUrl: `http://${localCase.host}:${port}/v1`,
          pathMode: "base-relative",
          credentialMode: "loopback-none",
          models: [localCase.model],
        });
        assert.equal(saved.ok, true, `${localCase.name} 无凭据保存失败: ${JSON.stringify(saved)}`);
        assert.equal(saved.account.state, "active");
        assert.equal(saved.account.needsCredentials, false);
        assert.equal(saved.account.credentialMode, "loopback-none");

        // Vault 不得被写入凭据
        assert.equal(h.runtime.ctx.secrets.get(`provider:${saved.account.accountId}:api_key`), undefined);

        // 探测与推理均不携带任何认证头
        mockLocal.enqueueBehavior({ mode: "fast_text", includeTools: false });
        const probeRes = await rpc("pcc.providers.test_account", { accountId: saved.account.accountId });
        assert.equal(probeRes.ok, true);

        mockLocal.enqueueBehavior({ mode: "fast_text", includeTools: false });
        const gwRes = await httpJsonPost(h.port, "/v1/chat/completions", h.gatewayToken, {
          model: localCase.model,
          stream: false,
          messages: [{ role: "user", content: "local ping" }],
        });
        assert.equal(gwRes.status, 200);

        assert.equal(mockLocal.requests.length, 2);
        for (const req of mockLocal.requests) {
          assert.equal(req.headers.authorization, undefined);
          assert.equal(req.headers["x-api-key"], undefined);
          assert.equal(req.headers["x-goog-api-key"], undefined);
        }

        // 将已存环回账号改为非环回地址且未切离 loopback-none 必须被拒绝
        const editRemoteRejected = await rpc("pcc.providers.upsert_account", {
          accountId: saved.account.accountId,
          label: `${localCase.name}-local`,
          protocol: "openai_chat",
          baseUrl: "https://remote.example.org/v1",
          pathMode: "base-relative",
          credentialMode: "loopback-none",
          models: [localCase.model],
        });
        assert.equal(editRemoteRejected.ok, false, "环回账号修改为非环回端点必须拒绝 loopback-none");
      } finally {
        await mockLocal.close();
        await h.cleanup();
      }
    });
  }

  it("跨目标保存拒绝复用旧 Vault 凭据，同目标更新保留原凭据，换 Key 后只向新目标发新 Key，且兼容缺省老账号", async () => {
    const h = await createGatewayHarness();
    const mockOld = new MockLlmUpstream("openai_chat");
    const mockNew = new MockLlmUpstream("anthropic_messages");
    try {
      await Promise.all([mockOld.start(), mockNew.start()]);
      const [pOld, pNew] = [mockOld.port, mockNew.port];
      const rpc = (name: string, input: object) => h.sandbox.host.invokeRpc<object, any>(name, input);

      const created = await rpc("pcc.providers.upsert_account", {
        label: "target-guard",
        protocol: "openai_chat",
        baseUrl: `http://127.0.0.1:${pOld}/v1`,
        apiKey: "sk-old-vault-secret",
        models: ["guard-m1"],
      });
      assert.equal(created.ok, true);
      const accountId = created.account.accountId;

      // 模拟老版本落盘配置（缺少 pathMode/credentialMode）读回与推理兼容
      await h.runtime.ctx.config.update("providers", (prev: any) => {
        const acct = prev.accounts.find((a: any) => a.accountId === accountId);
        if (acct) {
          delete acct.pathMode;
          delete acct.credentialMode;
        }
        return prev;
      });
      const listed = await rpc("pcc.providers.list", {});
      const legacyView = listed.accounts.find((a: any) => a.accountId === accountId);
      assert.equal(legacyView.pathMode, "legacy");
      assert.equal(legacyView.credentialMode, "protocol-default");

      // 1) 仅改 label 与 models（同目标）省略 apiKey 必须成功并保留原密钥
      const sameTarget = await rpc("pcc.providers.upsert_account", {
        accountId,
        label: "target-guard-renamed",
        protocol: "openai_chat",
        baseUrl: `http://127.0.0.1:${pOld}/v1`,
        models: ["guard-m1", "guard-m2"],
      });
      assert.equal(sameTarget.ok, true);
      assert.equal(h.runtime.ctx.secrets.get(`provider:${accountId}:api_key`), "sk-old-vault-secret");

      // 2) 改 baseUrl / protocol / pathMode / credentialMode 但省略 apiKey 一律拒绝
      for (const mutation of [
        { baseUrl: `http://127.0.0.1:${pNew}/v1`, protocol: "openai_chat" },
        { baseUrl: `http://127.0.0.1:${pOld}/v1`, protocol: "anthropic_messages" },
        { baseUrl: `http://127.0.0.1:${pOld}/v1`, protocol: "openai_chat", pathMode: "base-relative" },
        { baseUrl: `http://127.0.0.1:${pOld}/v1`, protocol: "anthropic_messages", credentialMode: "bearer" },
      ]) {
        const rejected = await rpc("pcc.providers.upsert_account", {
          accountId,
          label: "target-guard-renamed",
          models: ["guard-m1"],
          ...mutation,
        });
        assert.equal(rejected.ok, false, `改目标省略 apiKey 必须拒绝: ${JSON.stringify(mutation)}`);
        assert.equal(rejected.code, "API_KEY_REQUIRED");
      }
      assert.equal(mockNew.requests.length, 0);

      // 3) 显式提供新 apiKey 切换到新目标：epoch 递增且只向新目标发新 Key
      const switched = await rpc("pcc.providers.upsert_account", {
        accountId,
        label: "target-guard-switched",
        protocol: "anthropic_messages",
        baseUrl: `http://127.0.0.1:${pNew}/v1`,
        pathMode: "base-relative",
        credentialMode: "bearer",
        apiKey: "sk-new-target-secret",
        models: ["guard-m1"],
      });
      assert.equal(switched.ok, true);
      assert.equal(switched.account.credentialEpoch, 2);

      mockNew.enqueueBehavior({ mode: "fast_text", includeTools: false });
      mockNew.enqueueBehavior({ mode: "fast_text", includeTools: false });
      assert.equal((await rpc("pcc.providers.test_account", { accountId })).ok, true);
      const gwRes = await httpJsonPost(h.port, "/v1/messages", h.gatewayToken, {
        model: "guard-m1",
        max_tokens: 32,
        stream: false,
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      });
      assert.equal(gwRes.status, 200);
      assert.equal(mockOld.requests.length, 0);
      for (const req of mockNew.requests) {
        assert.equal(req.headers.authorization, "Bearer sk-new-target-secret");
      }
    } finally {
      await Promise.all([mockOld.close(), mockNew.close()]);
      await h.cleanup();
    }
  });
});

describe("T01a · 路由组强化与网关 pcc/ 剥离兼容 (TC-PCCUX-pcc-001..002)", () => {
  const sha256File = async (filePath: string): Promise<string> => { // 计算配置文件摘要验证拒绝分支零写入
    const buf = await fs.readFile(filePath);
    return crypto.createHash("sha256").update(buf).digest("hex");
  };

  it("TC-PCCUX-pcc-001: disabled 三态与重启回读、空组边界、4 类冲突顺序、屏障并发交错与 test_group 试跑", async () => {
    const h = await createGatewayHarness({ probeTimeoutMs: 60 }); // 启用 60ms 探测超时测试挂起分支
    const mockA = new MockLlmUpstream("openai_chat");
    const mockB = new MockLlmUpstream("openai_chat");
    try {
      await Promise.all([mockA.start(), mockB.start()]);
      mockA.setDefaultBehavior({ mode: "fast_text", includeTools: false });
      mockB.setDefaultBehavior({ mode: "fast_text", includeTools: false });
      const rpc = (name: string, input: object) => h.sandbox.host.invokeRpc<object, any>(name, input);
      const sub = h.sandbox.host.subscribe<Record<string, never>, { kind: string; summary: string }>("pcc.events.stream", {});
      const providersEventCount = () => sub.events.filter((e) => e.kind === "providers_changed").length;

      // 预置正例账号：active、active_2、cooldown、auth_expired、nokey
      assert.equal((await rpc("pcc.providers.upsert_account", {
        accountId: "acc_active",
        label: "Active 1",
        protocol: "openai_chat",
        baseUrl: mockA.baseUrl,
        apiKey: "sk-t01a-active-1",
        models: ["k3.1-pro"],
      })).ok, true);
      assert.equal((await rpc("pcc.providers.upsert_account", {
        accountId: "acc_active_2",
        label: "Active 2",
        protocol: "openai_chat",
        baseUrl: mockB.baseUrl,
        apiKey: "sk-t01a-active-2",
        models: ["k3.1-pro"],
      })).ok, true);
      assert.equal((await rpc("pcc.providers.upsert_account", {
        accountId: "acc_cooldown",
        label: "Cooldown",
        protocol: "openai_chat",
        baseUrl: mockA.baseUrl,
        apiKey: "sk-t01a-cool",
        models: ["k3.1-pro"],
      })).ok, true);
      assert.equal((await rpc("pcc.providers.upsert_account", {
        accountId: "acc_expired",
        label: "Expired",
        protocol: "openai_chat",
        baseUrl: mockA.baseUrl,
        apiKey: "sk-t01a-exp",
        models: ["k3.1-pro"],
      })).ok, true);
      const nowMs = h.sandbox.clock.now();
      await h.handle.store.mutate((section) => {
        const cool = section.accounts.find((a) => a.accountId === "acc_cooldown")!;
        cool.state = "cooldown";
        cool.cooldownUntil = nowMs + 60_000;
        const exp = section.accounts.find((a) => a.accountId === "acc_expired")!;
        exp.state = "auth_expired";
        // 预置无 Vault 凭据账号（如导入后待补凭据或存量缺 Key 账号）
        section.accounts.push({
          accountId: "acc_nokey",
          label: "NoKey",
          protocol: "openai_chat",
          authType: "api_key",
          baseUrl: mockA.baseUrl,
          secretRef: "provider:acc_nokey:api_key",
          disabled: false,
          state: "active",
          cooldownUntil: null,
          consecutiveFailures: 0,
          credentialEpoch: 1,
          models: ["k3.1-pro"],
        });
        // 写入 DATA-PCCUX-002 历史省略 disabled 与历史删号遗留空组
        section.groups.push(
          {
            groupId: "legacy-g1",
            name: "Legacy Group",
            modelAlias: "group/legacy",
            members: [{ accountId: "acc_active", upstreamModel: "k3.1-pro" }],
          },
          {
            groupId: "legacy-empty",
            name: "Empty Legacy",
            modelAlias: "group/empty",
            disabled: false,
            members: [],
          },
        );
        return section;
      });

      // 1. disabled 默认 false、编辑省略保留 true、显式 false 恢复、重启回读一致
      const listBefore = await rpc("pcc.providers.list", {});
      const legacyG1 = listBefore.groups.find((g: any) => g.groupId === "legacy-g1");
      const legacyEmpty = listBefore.groups.find((g: any) => g.groupId === "legacy-empty");
      assert.equal(legacyG1.disabled, false);
      assert.deepEqual(legacyEmpty.members, []);

      const created = await rpc("pcc.providers.upsert_group", {
        name: "State Cycle Group",
        modelAlias: "group/cycle",
        members: [{ accountId: "acc_active", upstreamModel: "k3.1-pro" }],
      });
      assert.equal(created.ok, true);
      assert.equal(created.group.disabled, false);
      const cycleId = created.group.groupId;

      const disabledRes = await rpc("pcc.providers.upsert_group", {
        groupId: cycleId,
        name: "State Cycle Group",
        modelAlias: "group/cycle",
        disabled: true,
        members: [{ accountId: "acc_active", upstreamModel: "k3.1-pro" }],
      });
      assert.equal(disabledRes.ok, true);
      assert.equal(disabledRes.group.disabled, true);

      // 旧客户端编辑省略 disabled 仅改 name：必须保留 disabled === true
      const legacyEditRes = await rpc("pcc.providers.upsert_group", {
        groupId: cycleId,
        name: "State Cycle Renamed",
        modelAlias: "group/cycle",
        members: [{ accountId: "acc_active", upstreamModel: "k3.1-pro" }],
      });
      assert.equal(legacyEditRes.ok, true);
      assert.equal(legacyEditRes.group.disabled, true);

      // 重启重载后回读 disabled === true
      await h.runtime.dispose();
      const restarted = h.sandbox.createServer({
        initialPort: 0,
        modules: [createProvidersModuleRegistrar({ probeTimeoutMs: 60 }, (nh) => { h.handle = nh; })],
      });
      await restarted.readyPromise;
      h.runtime = restarted;
      const listAfterRestart = await rpc("pcc.providers.list", {});
      assert.equal(listAfterRestart.groups.find((g: any) => g.groupId === cycleId).disabled, true);

      // 显式传 disabled: false 才恢复启用
      const reenabledRes = await rpc("pcc.providers.upsert_group", {
        groupId: cycleId,
        name: "State Cycle Renamed",
        modelAlias: "group/cycle",
        disabled: false,
        members: [{ accountId: "acc_active", upstreamModel: "k3.1-pro" }],
      });
      assert.equal(reenabledRes.ok, true);
      assert.equal(reenabledRes.group.disabled, false);

      // 历史空组可修复也可删除
      const repairedLegacy = await rpc("pcc.providers.upsert_group", {
        groupId: "legacy-empty",
        name: "Empty Legacy",
        modelAlias: "group/empty",
        members: [{ accountId: "acc_active", upstreamModel: "k3.1-pro" }],
      });
      assert.equal(repairedLegacy.ok, true);
      assert.equal((await rpc("pcc.providers.delete_group", { groupId: "legacy-empty" })).ok, true);

      // 2 & 3. 独立冲突用例与校验顺序 + 零写盘 + 零事件
      const configPath = h.runtime.ctx.paths.configPath();
      const rejectionCases: Array<{ label: string; input: object; expectedCode: string }> = [
        {
          label: "幽灵账号",
          input: {
            name: "Bad Ghost",
            modelAlias: "group/bad-ghost",
            members: [{ accountId: "acc_missing", upstreamModel: "k3.1-pro" }],
          },
          expectedCode: "INVALID_MEMBER_ACCOUNT",
        },
        {
          label: "无凭据账号",
          input: {
            name: "Bad NoKey",
            modelAlias: "group/bad-nokey",
            members: [{ accountId: "acc_nokey", upstreamModel: "k3.1-pro" }],
          },
          expectedCode: "API_KEY_REQUIRED",
        },
        {
          label: "仅重名（members:[] 也要按序先报 DUPLICATE_ROUTING_GROUP）",
          input: {
            name: "State Cycle Renamed",
            modelAlias: "group/unique-alias",
            members: [],
          },
          expectedCode: "DUPLICATE_ROUTING_GROUP",
        },
        {
          label: "仅别名冲突（members:[] 也要按序先报 GROUP_ALIAS_CONFLICT）",
          input: {
            name: "Unique Name",
            modelAlias: "group/cycle",
            members: [],
          },
          expectedCode: "GROUP_ALIAS_CONFLICT",
        },
        {
          label: "新建空组拒绝",
          input: {
            name: "Fresh Empty",
            modelAlias: "group/fresh-empty",
            members: [],
          },
          expectedCode: "EMPTY_GROUP_MEMBERS",
        },
      ];
      for (const tc of rejectionCases) {
        const beforeHash = await sha256File(configPath);
        const beforeEvents = providersEventCount();
        const res = await rpc("pcc.providers.upsert_group", tc.input);
        assert.equal(res.ok, false, `${tc.label} 必须失败`);
        assert.equal(res.code, tc.expectedCode, `${tc.label} 必须返回 ${tc.expectedCode}`);
        assert.equal(await sha256File(configPath), beforeHash, `${tc.label} 拒绝后不得写盘`);
        assert.equal(providersEventCount(), beforeEvents, `${tc.label} 拒绝后不得广播事件`);
      }

      // 4. test_group 共用 resolveRoutingGroupPlan 与单次探测验证
      assert.equal((await rpc("pcc.providers.test_group", { groupId: "not_exists", mode: "dry_run" })).code, "GROUP_NOT_FOUND");
      await h.handle.store.mutate((section) => {
        section.groups.push(
          { groupId: "g_off", name: "Group Off", modelAlias: "group/g-off", disabled: true, members: [{ accountId: "acc_active", upstreamModel: "k3.1-pro" }] },
          { groupId: "g_empty", name: "Group Empty", modelAlias: "group/g-empty", disabled: false, members: [] },
          {
            groupId: "g_no_cand",
            name: "Group NoCand",
            modelAlias: "group/g-nocand",
            disabled: false,
            members: [
              { accountId: "acc_cooldown", upstreamModel: "k3.1-pro" },
              { accountId: "acc_expired", upstreamModel: "k3.1-pro" },
              { accountId: "acc_nokey", upstreamModel: "k3.1-pro" },
              { accountId: "acc_missing", upstreamModel: "k3.1-pro" },
            ],
          },
        );
        return section;
      });
      assert.equal((await rpc("pcc.providers.test_group", { groupId: "g_off", mode: "probe" })).statusReason, "group_disabled");
      assert.equal((await rpc("pcc.providers.test_group", { groupId: "g_empty", mode: "probe" })).statusReason, "empty_group");
      const noCandRes = await rpc("pcc.providers.test_group", { groupId: "g_no_cand", mode: "probe" });
      assert.equal(noCandRes.ok, true);
      assert.equal(noCandRes.statusReason, "no_available_candidates");
      assert.equal(noCandRes.probe, undefined);
      assert.deepEqual(
        noCandRes.skipped.map((s: any) => s.reason),
        ["cooldown", "auth_expired", "api_key_required", "missing_account"],
      );
      assert.equal(mockA.requests.length + mockB.requests.length, 0);

      const gMix = (await rpc("pcc.providers.upsert_group", {
        name: "Group Mix",
        modelAlias: "group/g-mix",
        members: [
          { accountId: "acc_cooldown", upstreamModel: "m-cool" },
          { accountId: "acc_expired", upstreamModel: "m-exp" },
          { accountId: "acc_active", upstreamModel: "m-active" },
        ],
      })).group;
      const mixDry = await rpc("pcc.providers.test_group", { groupId: gMix.groupId, mode: "dry_run" });
      assert.equal(mixDry.ok, true);
      assert.equal(mixDry.statusReason, "ready");
      assert.equal(mixDry.probe, undefined);
      assert.equal(mixDry.candidates.length, 1);
      assert.equal(mixDry.candidates[0].accountId, "acc_active");
      assert.equal(mockA.requests.length, 0);

      // 确认共享纯函数 resolveRoutingGroupPlan 直接导出且判定同源
      const directPlan = resolveRoutingGroupPlan(h.handle.store.getHotSection(), "group/g-mix", h.sandbox.clock.now(), h.runtime.ctx.secrets);
      assert.equal(directPlan.foundRoute, true);
      assert.deepEqual(directPlan.candidates.map((c) => c.account.accountId), ["acc_active"]);

      // 双可用成员：probe 仅测第 1 位 acc_active，绝不串联测第 2 位 acc_active_2
      const gTwo = (await rpc("pcc.providers.upsert_group", {
        name: "Group Two Active",
        modelAlias: "group/g-two",
        members: [
          { accountId: "acc_active", upstreamModel: "m-first" },
          { accountId: "acc_active_2", upstreamModel: "m-second" },
        ],
      })).group;
      const twoProbe = await rpc("pcc.providers.test_group", { groupId: gTwo.groupId, mode: "probe" });
      assert.equal(twoProbe.ok, true);
      assert.equal(twoProbe.probe.ok, true);
      assert.equal(twoProbe.probe.attemptedAccountId, "acc_active");
      assert.equal(twoProbe.probe.upstreamModel, "m-first");
      assert.equal(mockA.requests.length, 1);
      assert.equal(mockB.requests.length, 0);

      // 首成员返回 HTTP 504 含敏感串：probe.ok === false，不串探次选，响应脱敏，且账号态不变
      mockA.reset();
      mockB.reset();
      mockA.enqueueBehavior({ mode: "http_error", httpStatus: 504, httpBody: { error: { message: "bad sk-t01a-active-1" } } });
      const failProbe = await rpc("pcc.providers.test_group", { groupId: gTwo.groupId, mode: "probe" });
      assert.equal(failProbe.ok, true);
      assert.equal(failProbe.probe.ok, false);
      assert.equal(failProbe.probe.statusCode, 504);
      assert.equal(failProbe.probe.attemptedAccountId, "acc_active");
      assert.equal(failProbe.probe.message.includes("sk-t01a-active-1"), false);
      assert.equal(mockA.requests.length, 1);
      assert.equal(mockB.requests.length, 0);
      const acctSnap = h.handle.store.getAccountSnapshot("acc_active")!;
      assert.equal(acctSnap.state, "active");
      assert.equal(acctSnap.disabled, false);
      assert.equal(acctSnap.cooldownUntil, null);
      assert.equal(acctSnap.consecutiveFailures, 0);

      // 读取超时（hang_before_headers）不改账号态
      mockA.reset();
      mockA.enqueueBehavior({ mode: "hang_before_headers" });
      const timeoutProbe = await rpc("pcc.providers.test_group", { groupId: gTwo.groupId, mode: "probe" });
      assert.equal(timeoutProbe.ok, true);
      assert.equal(timeoutProbe.probe.ok, false);
      assert.equal(timeoutProbe.probe.statusCode, undefined);
      assert.equal(h.handle.store.getAccountSnapshot("acc_active")!.state, "active");

      // 连接拒绝（已关闭端口）不改账号态
      const closedPort = await allocateClosedPort();
      await h.handle.store.mutate((s) => {
        s.accounts.find((a) => a.accountId === "acc_active")!.baseUrl = `http://127.0.0.1:${closedPort}`;
        return s;
      });
      const refusedProbe = await rpc("pcc.providers.test_group", { groupId: gTwo.groupId, mode: "probe" });
      assert.equal(refusedProbe.ok, true);
      assert.equal(refusedProbe.probe.ok, false);
      assert.equal(refusedProbe.probe.statusCode, undefined);
      sub.unsubscribe();
    } finally {
      await Promise.all([mockA.close(), mockB.close()]);
      await h.cleanup();
    }
  });

  it("TC-PCCUX-pcc-001B: 显式屏障双序并发交错 (delete_account vs upsert_group) 与 10s 探测上限受控验证", async () => {
    // 交错 A：delete_account 先取锁清 Vault 后挂起，触发 upsert_group 阻塞于同账号互斥锁并拒绝幽灵成员
    const delGate = createDeferred<void>();
    const delEntered = createDeferred<void>();
    const hA = await createGatewayHarness({
      probeTimeoutMs: 50_000, // 传入超大预算以核验服务端封顶 10_000ms
      probeTransport: async (req) => {
        assert.equal(req.timeoutMs, 10_000, "test_group 探测超时上限必须封顶 10_000ms");
        return { ok: true, statusCode: 200, message: "mocked probe ok" };
      },
      onAfterDeleteAccountSecrets: async (accountId) => {
        if (accountId === "acc_race_a") {
          delEntered.resolve();
          await delGate.promise;
        }
      },
    });
    try {
      const rpc = (name: string, input: object) => hA.sandbox.host.invokeRpc<object, any>(name, input);
      assert.equal((await rpc("pcc.providers.upsert_account", {
        accountId: "acc_race_a",
        label: "Race A",
        protocol: "openai_chat",
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-race-a",
        models: ["m1"],
      })).ok, true);

      // 先验证 10s 超时封顶接缝
      const gCap = (await rpc("pcc.providers.upsert_group", {
        name: "Cap Group",
        modelAlias: "group/cap",
        members: [{ accountId: "acc_race_a", upstreamModel: "m1" }],
      })).group;
      const capProbe = await rpc("pcc.providers.test_group", { groupId: gCap.groupId, mode: "probe" });
      assert.equal(capProbe.ok, true);
      assert.equal(capProbe.probe.ok, true);

      const subA = hA.sandbox.host.subscribe<Record<string, never>, { kind: string; summary: string }>("pcc.events.stream", {});
      const delPromise = rpc("pcc.providers.delete_account", { accountId: "acc_race_a" });
      await delEntered.promise;

      let upsertSettled = false;
      const upsertPromise = rpc("pcc.providers.upsert_group", {
        name: "Ghost Race Group",
        modelAlias: "group/ghost-race",
        members: [{ accountId: "acc_race_a", upstreamModel: "m1" }],
      }).then((res) => {
        upsertSettled = true;
        return res;
      });
      await new Promise((r) => setImmediate(r));
      assert.equal(upsertSettled, false, "upsert_group 必须阻塞在同账号 AccountCommitMutex 上");

      delGate.resolve();
      const [delRes, upsertRes] = await Promise.all([delPromise, upsertPromise]);
      assert.equal(delRes.ok, true);
      assert.equal(upsertRes.ok, false);
      assert.equal(upsertRes.code, "INVALID_MEMBER_ACCOUNT");
      const listA = await rpc("pcc.providers.list", {});
      assert.equal(listA.groups.some((g: any) => g.name === "Ghost Race Group"), false);
      assert.equal(
        subA.events.filter((e) => e.kind === "providers_changed" && e.summary.includes("group_upserted")).length,
        0,
        "交错 A 拒绝不得发建组事件",
      );
      subA.unsubscribe();
    } finally {
      await hA.cleanup();
    }

    // 交错 B：upsert_group 先取锁并在 store.mutate 前挂起，并发 delete_account 待其提交后同步清理成员不留幽灵
    const grpGate = createDeferred<void>();
    const grpEntered = createDeferred<void>();
    const hB = await createGatewayHarness({
      onAfterUpsertGroupLock: async (accountIds) => {
        if (accountIds.includes("acc_race_b")) {
          grpEntered.resolve();
          await grpGate.promise;
        }
      },
    });
    try {
      const rpc = (name: string, input: object) => hB.sandbox.host.invokeRpc<object, any>(name, input);
      assert.equal((await rpc("pcc.providers.upsert_account", {
        accountId: "acc_race_b",
        label: "Race B",
        protocol: "openai_chat",
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-race-b",
        models: ["m1"],
      })).ok, true);

      const upsertPromise = rpc("pcc.providers.upsert_group", {
        name: "Race B Group",
        modelAlias: "group/race-b",
        members: [{ accountId: "acc_race_b", upstreamModel: "m1" }],
      });
      await grpEntered.promise;

      let delSettled = false;
      const delPromise = rpc("pcc.providers.delete_account", { accountId: "acc_race_b" }).then((res) => {
        delSettled = true;
        return res;
      });
      await new Promise((r) => setImmediate(r));
      assert.equal(delSettled, false, "delete_account 必须阻塞等待 upsert_group 释放账号锁");

      grpGate.resolve();
      const [upsertRes, delRes] = await Promise.all([upsertPromise, delPromise]);
      assert.equal(upsertRes.ok, true);
      assert.equal(delRes.ok, true);
      const finalGroup = (await rpc("pcc.providers.list", {})).groups.find((g: any) => g.name === "Race B Group");
      assert.deepEqual(finalGroup.members, [], "交错 B 最终组内不得残留幽灵成员");
    } finally {
      await hB.cleanup();
    }
  });

  it("TC-PCCUX-pcc-002: /v1/models 与 /v1beta/models 过滤 disabled、四协议单层 pcc/ 剥离、Gemini %2F、停用冲突与独立 503 反例", async () => {
    const h = await createGatewayHarness();
    const mock = new MockLlmUpstream("openai_chat");
    try {
      await mock.start();
      mock.setDefaultBehavior({ mode: "fast_text", includeTools: false });
      const rpc = (name: string, input: object) => h.sandbox.host.invokeRpc<object, any>(name, input);

      assert.equal((await rpc("pcc.providers.upsert_account", {
        accountId: "acc_active",
        label: "Gateway Active",
        protocol: "openai_chat",
        baseUrl: mock.baseUrl,
        apiKey: "sk-gw-active",
        models: ["pcc/custom-model", "conflict-alias"],
      })).ok, true);
      assert.equal((await rpc("pcc.providers.upsert_account", {
        accountId: "acc_cooldown",
        label: "Gateway Cooldown",
        protocol: "openai_chat",
        baseUrl: mock.baseUrl,
        apiKey: "sk-gw-cool",
        models: [],
      })).ok, true);

      const nowMs = h.sandbox.clock.now();
      await h.handle.store.mutate((section) => {
        const cool = section.accounts.find((a) => a.accountId === "acc_cooldown")!;
        cool.state = "cooldown";
        cool.cooldownUntil = nowMs + 60_000;
        section.groups.push(
          {
            groupId: "g_normal",
            name: "Group Normal",
            modelAlias: "group/normal",
            disabled: false,
            members: [{ accountId: "acc_active", upstreamModel: "k3.1-pro:max" }],
          },
          {
            groupId: "g_legacy",
            name: "Legacy Group",
            modelAlias: "group/legacy",
            members: [{ accountId: "acc_active", upstreamModel: "k3.1-pro" }],
          },
          {
            groupId: "g_off_conflict",
            name: "Disabled Conflict",
            modelAlias: "conflict-alias",
            disabled: true,
            members: [{ accountId: "acc_active", upstreamModel: "off-model" }],
          },
          {
            groupId: "g_off",
            name: "Group Off",
            modelAlias: "group/off",
            disabled: true,
            members: [{ accountId: "acc_active", upstreamModel: "off-model-2" }],
          },
          {
            groupId: "g_nocand",
            name: "Group NoCand",
            modelAlias: "group/nocand",
            disabled: false,
            members: [{ accountId: "acc_cooldown", upstreamModel: "k3.1-pro" }],
          },
        );
        return section;
      });

      // 1. /v1/models 与 /v1beta/models 过滤 disabled 组
      const v1Models = await httpJsonGet(h.port, "/v1/models", h.gatewayToken);
      assert.equal(v1Models.status, 200);
      const v1Ids = ((v1Models.json?.data as Array<{ id: string }>) ?? []).map((d) => d.id);
      for (const expectedId of ["group/normal", "group/legacy", "pcc/custom-model", "conflict-alias"]) {
        assert.equal(v1Ids.includes(expectedId), true, `/v1/models 应包含 ${expectedId}`);
      }
      assert.equal(v1Ids.includes("group/off"), false, "/v1/models 不得暴露 disabled 路由组");

      const v1BetaModels = await httpJsonGet(h.port, "/v1beta/models", h.gatewayToken);
      assert.equal(v1BetaModels.status, 200);
      const v1BetaNames = ((v1BetaModels.json?.models as Array<{ name: string }>) ?? []).map((m) => m.name);
      for (const expectedId of ["group/normal", "group/legacy", "pcc/custom-model", "conflict-alias"]) {
        assert.equal(v1BetaNames.includes(`models/${expectedId}`), true, `/v1beta/models 应包含 models/${expectedId}`);
      }
      assert.equal(v1BetaNames.includes("models/group/off"), false, "/v1beta/models 不得暴露 disabled 路由组");

      // 2 & 3. 四协议转发 "group/normal" 与 "pcc/group/normal"，保留 ":max"，Gemini 单次 %2F 编码
      for (const proto of ["openai_chat", "openai_responses", "anthropic_messages", "gemini"] as ProviderProtocol[]) {
        for (const requested of ["group/normal", "pcc/group/normal"]) {
          mock.reset();
          const spec = buildClientEndpointAndPayload(proto, requested, false);
          const resp = await httpJsonPost(h.port, spec.path, h.gatewayToken, spec.body);
          assert.equal(resp.status, 200, `${proto} 请求 ${requested} 应返回 200`);
          assert.equal(mock.requests.length, 1);
          assert.equal(mock.requests[0]!.body.model, "k3.1-pro:max", "单层剥离不得误剥 :max 后缀");
        }
      }
      const geminiOff = await httpJsonPost(h.port, "/v1beta/models/pcc%2Fgroup%2Foff:generateContent", h.gatewayToken, {
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
      });
      assert.equal(geminiOff.status, 404);

      // 4. 原名优先（pcc/custom-model）、停用组同名声明模型（conflict-alias）、404 与 503 分界
      mock.reset();
      const customRes = await httpJsonPost(h.port, "/v1/chat/completions", h.gatewayToken, {
        model: "pcc/custom-model",
        messages: [{ role: "user", content: "hi" }],
      });
      assert.equal(customRes.status, 200);
      assert.equal(mock.requests[0]!.body.model, "pcc/custom-model");

      mock.reset();
      const conflictRes = await httpJsonPost(h.port, "/v1/chat/completions", h.gatewayToken, {
        model: "conflict-alias",
        messages: [{ role: "user", content: "hi" }],
      });
      assert.equal(conflictRes.status, 200);
      assert.equal(mock.requests[0]!.body.model, "conflict-alias");

      mock.reset();
      for (const badModel of ["pcc/group/off", "pcc/", "pcc/pcc/group/normal", "acc_active/k3.1-pro:max"]) {
        const res404 = await httpJsonPost(h.port, "/v1/chat/completions", h.gatewayToken, {
          model: badModel,
          messages: [{ role: "user", content: "hi" }],
        });
        assert.equal(res404.status, 404, `${badModel} 必须返回 404`);
        assert.equal(res404.rawText.includes("MODEL_NOT_ROUTABLE"), true);
      }
      const res503 = await httpJsonPost(h.port, "/v1/chat/completions", h.gatewayToken, {
        model: "group/nocand",
        messages: [{ role: "user", content: "hi" }],
      });
      assert.equal(res503.status, 503);
      assert.equal(res503.rawText.includes("ALL_CANDIDATES_UNAVAILABLE"), true);
      assert.equal(mock.requests.length, 0, "404 与 503 分支不得发起上游请求");

      // 验证候选解析与推理路由 0 磁盘读取
      const origReadFile = fs.readFile;
      let diskReads = 0;
      (fs as { readFile: typeof fs.readFile }).readFile = (async (...args: Parameters<typeof fs.readFile>) => {
        diskReads += 1;
        return origReadFile(...args);
      }) as typeof fs.readFile;
      try {
        const hotPlan = resolveRoutingGroupPlan(h.handle.store.getHotSection(), "pcc/group/normal", h.sandbox.clock.now(), h.runtime.ctx.secrets);
        assert.equal(hotPlan.foundRoute, true);
        const fastRes = await httpJsonPost(h.port, "/v1/chat/completions", h.gatewayToken, {
          model: "pcc/group/normal",
          messages: [{ role: "user", content: "zero-io" }],
        });
        assert.equal(fastRes.status, 200);
        assert.equal(diskReads, 0, "热路径候选解析与推理必须保持 0 磁盘 I/O");
      } finally {
        (fs as { readFile: typeof fs.readFile }).readFile = origReadFile;
      }
    } finally {
      await mock.close();
      await h.cleanup();
    }

    // 5. 独立 503 反例夹具 DATA-PCCUX-001B：原名 pcc/group/normal 冷却声明绝不剥前缀改投 group/normal
    const hB = await createGatewayHarness();
    const mockB = new MockLlmUpstream("openai_chat");
    try {
      await mockB.start();
      mockB.setDefaultBehavior({ mode: "fast_text", includeTools: false });
      const rpc = (name: string, input: object) => hB.sandbox.host.invokeRpc<object, any>(name, input);
      assert.equal((await rpc("pcc.providers.upsert_account", {
        accountId: "acc_active",
        label: "Active",
        protocol: "openai_chat",
        baseUrl: mockB.baseUrl,
        apiKey: "sk-b-active",
        models: [],
      })).ok, true);
      assert.equal((await rpc("pcc.providers.upsert_account", {
        accountId: "acc_cooldown",
        label: "Cool Declared",
        protocol: "openai_chat",
        baseUrl: mockB.baseUrl,
        apiKey: "sk-b-cool",
        models: ["pcc/group/normal"],
      })).ok, true);
      const nowMs = hB.sandbox.clock.now();
      await hB.handle.store.mutate((section) => {
        const cool = section.accounts.find((a) => a.accountId === "acc_cooldown")!;
        cool.state = "cooldown";
        cool.cooldownUntil = nowMs + 60_000;
        section.groups.push({
          groupId: "g_normal",
          name: "Group Normal",
          modelAlias: "group/normal",
          disabled: false,
          members: [{ accountId: "acc_active", upstreamModel: "k3.1-pro" }],
        });
        return section;
      });
      const r503 = await httpJsonPost(hB.port, "/v1/chat/completions", hB.gatewayToken, {
        model: "pcc/group/normal",
        messages: [{ role: "user", content: "hi" }],
      });
      assert.equal(r503.status, 503);
      assert.equal(r503.rawText.includes("ALL_CANDIDATES_UNAVAILABLE"), true);
      assert.equal(mockB.requests.length, 0, "原名命中冷却声明时绝不得剥离 pcc/ 改投 group/normal");
    } finally {
      await mockB.close();
      await hB.cleanup();
    }
  });
});

describe("Phase 1 · 413 请求体安全门禁与 4×4 协议转换补全", () => {
  it("Gateway 413 门禁：Content-Length 超限与 chunked 流式超限均拒收且遵循 Host Settings maxGatewayBodyBytes", async () => {
    const harness = await createGatewayHarness();
    const mock = new MockLlmUpstream("openai_chat");
    try {
      await mock.start();
      await harness.sandbox.host.invokeRpc("pcc.providers.upsert_account", {
        accountId: "acc_413",
        label: "chat-413",
        protocol: "openai_chat",
        baseUrl: mock.baseUrl,
        apiKey: "sk-413-test",
        models: ["m-413"],
      });

      // 通过 Host Settings 动态收紧 maxGatewayBodyBytes 至 64KB（验证网关实时响应设置变更）
      harness.sandbox.host.updateSettings({
        port: harness.port,
        snapshotRetention: 20,
        syncPolicy: "manual",
        maxGatewayBodyBytes: 64 * 1024,
      });

      const bigText = "A".repeat(70 * 1024);
      // 1) 带 Content-Length 超限 -> 413（OpenAI Chat 协议错误格式）
      const resCl = await httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
        model: "m-413",
        messages: [{ role: "user", content: bigText }],
      });
      assert.equal(resCl.status, 413);
      assert.equal((resCl.json?.error as Record<string, unknown>)?.code, "PAYLOAD_TOO_LARGE");
      assert.equal(mock.requests.length, 0, "413 拒收不得向任何上游发起请求");

      // 2) Transfer-Encoding: chunked（无 Content-Length）流式超限 -> 413（Anthropic 协议错误格式）
      const chunkedRes = await new Promise<{ status: number; json: Record<string, unknown> | null }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: harness.port,
            path: "/v1/messages",
            method: "POST",
            headers: {
              "content-type": "application/json",
              "transfer-encoding": "chunked",
              authorization: `Bearer ${harness.gatewayToken}`,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              const raw = Buffer.concat(chunks).toString("utf8");
              resolve({ status: res.statusCode ?? 0, json: JSON.parse(raw) as Record<string, unknown> });
            });
          },
        );
        req.on("error", reject);
        req.write('{"model":"m-413","max_tokens":16,"messages":[{"role":"user","content":"');
        const piece = "B".repeat(16 * 1024);
        for (let i = 0; i < 6; i += 1) {
          req.write(piece);
        }
        req.end('"}]}');
      });
      assert.equal(chunkedRes.status, 413);
      assert.equal(chunkedRes.json?.type, "error");
      assert.equal((chunkedRes.json?.error as Record<string, unknown>)?.code, "PAYLOAD_TOO_LARGE");
      assert.equal(mock.requests.length, 0);
    } finally {
      await mock.close();
      await harness.cleanup();
    }
  });

  it("多模态 4×4 转换（base64 image、PDF document、tool_result 多模态）与 Gemini 普通外部 URL 返回 400 零冷却", async () => {
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const pdfBase64 = Buffer.from("%PDF-1.4\n%test").toString("base64");

    // 1) OpenAI Chat (image_url data URI + PDF file) -> Anthropic & Gemini & Responses
    const chatReq = decodeInboundRequest("openai_chat", {
      model: "m-mm",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "analyze" },
            { type: "image_url", image_url: { url: `data:image/png;base64,${pngBase64}`, detail: "high" } },
            { type: "file", file: { file_data: `data:application/pdf;base64,${pdfBase64}`, filename: "report.pdf" } },
          ],
        },
      ],
    });
    const toAnthropic = encodeUpstreamRequest("anthropic_messages", chatReq, "claude-4");
    const anthUserContent = (toAnthropic.body.messages as Array<{ content: Array<Record<string, unknown>> }>)[0]!.content;
    assert.equal(anthUserContent[1]!.type, "image");
    assert.deepEqual(anthUserContent[1]!.source, { type: "base64", media_type: "image/png", data: pngBase64 });
    assert.equal(anthUserContent[2]!.type, "document");
    assert.deepEqual(anthUserContent[2]!.source, { type: "base64", media_type: "application/pdf", data: pdfBase64 });
    assert.equal(anthUserContent[2]!.title, "report.pdf");

    const toGemini = encodeUpstreamRequest("gemini", chatReq, "gemini-2.5-pro");
    const gemParts = (toGemini.body.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!.parts;
    assert.deepEqual(gemParts[1], { inlineData: { mimeType: "image/png", data: pngBase64 } });
    assert.deepEqual(gemParts[2], { inlineData: { mimeType: "application/pdf", data: pdfBase64 } });

    const toResponses = encodeUpstreamRequest("openai_responses", chatReq, "gpt-5");
    const respContent = (toResponses.body.input as Array<{ content: Array<Record<string, unknown>> }>)[0]!.content;
    assert.equal(respContent[1]!.type, "input_image");
    assert.equal(respContent[1]!.image_url, `data:image/png;base64,${pngBase64}`);
    assert.equal(respContent[2]!.type, "input_file");
    assert.equal(respContent[2]!.filename, "report.pdf");

    // 2) Anthropic tool_result 内多模态透传回 Anthropic，且发往不支持的 OpenAI Chat 时拒绝不静默丢弃
    const anthToolReq = decodeInboundRequest("anthropic_messages", {
      model: "claude-4",
      max_tokens: 128,
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "screenshot", input: {} }] },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              cache_control: { type: "ephemeral" },
              content: [
                { type: "text", text: "captured" },
                { type: "image", source: { type: "base64", media_type: "image/png", data: pngBase64 } },
              ],
            },
          ],
        },
      ],
    });
    const anthEcho = encodeUpstreamRequest("anthropic_messages", anthToolReq, "claude-4");
    const trBlock = ((anthEcho.body.messages as Array<{ content: Array<Record<string, unknown>> }>)[1]!.content)[0]!;
    assert.deepEqual(trBlock.cache_control, { type: "ephemeral" });
    assert.equal((trBlock.content as Array<Record<string, unknown>>)[1]!.type, "image");
    assert.throws(() => encodeUpstreamRequest("openai_chat", anthToolReq, "gpt-5"), GatewayValidationError);

    // 3) 网关端到端负例：普通外部 HTTP image_url 发往 Gemini -> HTTP 400、上游 0 请求、账号不冷却
    const harness = await createGatewayHarness();
    const gemMock = new MockLlmUpstream("gemini");
    try {
      await gemMock.start();
      await harness.sandbox.host.invokeRpc("pcc.providers.upsert_account", {
        accountId: "acc_gem_mm",
        label: "gem-mm",
        protocol: "gemini",
        baseUrl: gemMock.baseUrl,
        apiKey: "sk-gem-mm",
        models: ["gem-mm"],
      });
      const r400 = await httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
        model: "gem-mm",
        messages: [
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url: "https://example.com/cat.png" } }],
          },
        ],
      });
      assert.equal(r400.status, 400);
      assert.equal((r400.json?.error as Record<string, unknown>)?.code, "UNSUPPORTED_MULTIMODAL_TARGET");
      assert.equal(gemMock.requests.length, 0, "不可转换多模态必须直接回 400 且零上游请求");
      const snap = harness.handle.store.getAccountSnapshot("acc_gem_mm");
      assert.equal(snap?.state, "active", "400 协议校验错误严禁误触发账号冷却");
      assert.equal(snap?.consecutiveFailures, 0);

      // 不支持的二进制 MIME (application/zip) 发往 Gemini 同样 400
      const rZip400 = await httpJsonPost(harness.port, "/v1/chat/completions", harness.gatewayToken, {
        model: "gem-mm",
        messages: [
          {
            role: "user",
            content: [{ type: "file", file: { file_data: `data:application/zip;base64,${pdfBase64}`, filename: "a.zip" } }],
          },
        ],
      });
      assert.equal(rZip400.status, 400);
      assert.equal((rZip400.json?.error as Record<string, unknown>)?.code, "UNSUPPORTED_MEDIA_TYPE");
      assert.equal(gemMock.requests.length, 0);
    } finally {
      await gemMock.close();
      await harness.cleanup();
    }
  });

  it("toolChoice / responseFormat(json_schema) / cacheControl / topP / stopSequences / reasoning_effort 4×4 映射", () => {
    const strictSchema = {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      additionalProperties: false,
      properties: { answer: { type: "string" } },
      required: ["answer"],
    };

    // 1) Anthropic (含 system/messages/tools cache_control + output_format 兼容 + tool_choice) -> Anthropic & Gemini & Chat
    const anthIn = decodeInboundRequest("anthropic_messages", {
      model: "claude-4",
      max_tokens: 256,
      top_p: 0.85,
      stop_sequences: ["END", "STOP"],
      system: [{ type: "text", text: "sys prompt", cache_control: { type: "ephemeral", ttl: "1h" } }],
      messages: [
        { role: "user", content: [{ type: "text", text: "hello", cache_control: { type: "ephemeral" } }] },
      ],
      tools: [
        { name: "calc", description: "calc", input_schema: { type: "object", properties: {} }, cache_control: { type: "ephemeral" } },
      ],
      tool_choice: { type: "tool", name: "calc" },
      output_format: { type: "json_schema", schema: strictSchema },
    });

    const anthOut = encodeUpstreamRequest("anthropic_messages", anthIn, "claude-4");
    assert.deepEqual(anthOut.body.system, [{ type: "text", text: "sys prompt", cache_control: { type: "ephemeral", ttl: "1h" } }]);
    assert.deepEqual((anthOut.body.tools as Array<Record<string, unknown>>)[0]!.cache_control, { type: "ephemeral" });
    assert.deepEqual(anthOut.body.tool_choice, { type: "tool", name: "calc" });
    assert.deepEqual(anthOut.body.output_config, { format: { type: "json_schema", schema: strictSchema } });
    assert.equal(anthOut.body.top_p, 0.85);
    assert.deepEqual(anthOut.body.stop_sequences, ["END", "STOP"]);

    const gemOut = encodeUpstreamRequest("gemini", anthIn, "gemini-2.5-pro");
    assert.deepEqual(gemOut.body.toolConfig, {
      functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["calc"] },
    });
    const gemGen = gemOut.body.generationConfig as Record<string, unknown>;
    assert.equal(gemGen.responseMimeType, "application/json");
    assert.equal((gemGen.responseSchema as Record<string, unknown>).$schema, undefined, "Gemini responseSchema 必须经 cleanSchemaForGemini 清洗");
    assert.equal((gemGen.responseSchema as Record<string, unknown>).additionalProperties, undefined);
    assert.equal(gemGen.topP, 0.85);
    assert.deepEqual(gemGen.stopSequences, ["END", "STOP"]);

    // 2) Responses (reasoning.effort + text.format + tool_choice) -> OpenAI Chat 透传 reasoning_effort
    const respIn = decodeInboundRequest("openai_responses", {
      model: "gpt-5",
      input: "hi",
      top_p: 0.9,
      reasoning: { effort: "high" },
      tool_choice: "required",
      text: { format: { type: "json_schema", name: "out", schema: strictSchema, strict: true } },
    });
    const chatOut = encodeUpstreamRequest("openai_chat", respIn, "o3-mini");
    assert.equal(chatOut.body.reasoning_effort, "high");
    assert.equal(chatOut.body.tool_choice, "required");
    assert.equal(chatOut.body.top_p, 0.9);
    assert.deepEqual(chatOut.body.response_format, {
      type: "json_schema",
      json_schema: { name: "out", schema: strictSchema, strict: true },
    });
  });

  it("cachedTokens / cacheCreationTokens / reasoningTokens 非流式与流式跨 4 协议透传", () => {
    // 非流式：Gemini (cached + thoughts) -> OpenAI Chat / Responses / Anthropic
    const gemDecoded = decodeUpstreamResponse(
      "gemini",
      {
        responseId: "gem_u1",
        candidates: [{ index: 0, content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "SAFETY" }],
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 40,
          totalTokenCount: 140,
          cachedContentTokenCount: 60,
          thoughtsTokenCount: 15,
        },
      },
      "gemini-2.5",
    );
    assert.equal(gemDecoded.stopReason, "content_filter");
    assert.equal(gemDecoded.usage.cachedTokens, 60);
    assert.equal(gemDecoded.usage.reasoningTokens, 15);

    const chatResp = encodeClientResponse("openai_chat", gemDecoded, "alias");
    assert.deepEqual(chatResp.usage, {
      prompt_tokens: 100,
      completion_tokens: 40,
      total_tokens: 140,
      prompt_tokens_details: { cached_tokens: 60 },
      completion_tokens_details: { reasoning_tokens: 15 },
    });
    const respResp = encodeClientResponse("openai_responses", gemDecoded, "alias");
    assert.deepEqual(respResp.usage, {
      input_tokens: 100,
      output_tokens: 40,
      total_tokens: 140,
      input_tokens_details: { cached_tokens: 60 },
      output_tokens_details: { reasoning_tokens: 15 },
    });
    const anthResp = encodeClientResponse("anthropic_messages", gemDecoded, "alias");
    assert.equal(anthResp.stop_reason, "refusal", "content_filter 必须映射为 Anthropic refusal");
    assert.deepEqual(anthResp.usage, { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 60 });

    // 流式：Anthropic (cache_read + cache_creation + refusal) -> OpenAI Chat & Anthropic
    const anthDecoder = new UpstreamStreamDecoder("anthropic_messages");
    const chatEnc = new ClientStreamEncoder("openai_chat", "alias");
    const anthEnc = new ClientStreamEncoder("anthropic_messages", "alias");
    const sseInputs = [
      {
        event: "message_start",
        data: JSON.stringify({
          type: "message_start",
          message: {
            id: "msg_u1",
            model: "claude-4",
            usage: { input_tokens: 200, output_tokens: 0, cache_read_input_tokens: 120, cache_creation_input_tokens: 30 },
          },
        }),
      },
      { event: "content_block_start", data: JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "redacted_thinking", data: "enc_anth_1" } }) },
      { event: "content_block_start", data: JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }) },
      { event: "content_block_delta", data: JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "hi" } }) },
      { event: "message_delta", data: JSON.stringify({ type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 25 } }) },
    ];
    const chatFrames: string[] = [];
    const anthFrames: string[] = [];
    for (const msg of sseInputs) {
      for (const ev of anthDecoder.decodeSseMessage(msg)) {
        chatFrames.push(...chatEnc.encodeEvent(ev));
        anthFrames.push(...anthEnc.encodeEvent(ev));
      }
    }
    assert.ok(chatFrames.some((f) => f.includes('"cached_tokens":120')), "OpenAI Chat 流式 usage 必须透传 cached_tokens");
    assert.ok(anthFrames.some((f) => f.includes('"redacted_thinking"') && f.includes("enc_anth_1")), "Anthropic 流式必须补齐 sealed/redacted_thinking");
    assert.ok(anthFrames.some((f) => f.includes('"stop_reason":"refusal"')), "Anthropic 流式 content_filter 必须输出 refusal");
    assert.ok(anthFrames.some((f) => f.includes('"cache_read_input_tokens":120') && f.includes('"cache_creation_input_tokens":30')));
  });

  it("OpenAI Responses SSE 发射器完整事件序列（文本 + 工具调用 + sealed + usage 详情）", () => {
    const encoder = new ClientStreamEncoder("openai_responses", "gpt-5");
    const allFrames: string[] = [
      ...encoder.encodeEvent({ kind: "start", id: "resp_seq_1", model: "gpt-5" }),
      ...encoder.encodeEvent({ kind: "sealed", data: "enc_resp_9", sealedBy: "responses" }),
      ...encoder.encodeEvent({ kind: "text", delta: "Hel" }),
      ...encoder.encodeEvent({ kind: "text", delta: "lo" }),
      ...encoder.encodeEvent({ kind: "tool_start", index: 0, id: "call_9", name: "lookup" }),
      ...encoder.encodeEvent({ kind: "tool_args", index: 0, id: "call_9", delta: '{"q":"ok"}' }),
      ...encoder.encodeEvent({
        kind: "usage",
        usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70, cachedTokens: 10, reasoningTokens: 8 },
      }),
      ...encoder.encodeEvent({ kind: "stop", reason: "tool_calls" }),
    ];

    const parsedEvents = allFrames.map((raw) => {
      const lines = raw.trim().split("\n");
      const evLine = lines.find((l) => l.startsWith("event:"))!.slice(6).trim();
      const dataLine = lines.find((l) => l.startsWith("data:"))!.slice(5).trim();
      return { event: evLine, data: JSON.parse(dataLine) as Record<string, unknown> };
    });

    const eventNames = parsedEvents.map((e) => e.event);
    assert.deepEqual(eventNames, [
      "response.created",
      "response.output_item.added",
      "response.output_item.done",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.output_text.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ]);

    const firstTextDelta = parsedEvents.find((e) => e.event === "response.output_text.delta")!.data;
    assert.equal(firstTextDelta.item_id, "msg_1");
    assert.equal(firstTextDelta.output_index, 1);
    assert.equal(firstTextDelta.content_index, 0);

    const completed = parsedEvents[parsedEvents.length - 1]!.data.response as Record<string, unknown>;
    assert.equal(completed.output_text, "Hello");
    assert.equal((completed.output as Array<unknown>).length, 3);
    assert.deepEqual(completed.usage, {
      input_tokens: 50,
      output_tokens: 20,
      total_tokens: 70,
      input_tokens_details: { cached_tokens: 10 },
      output_tokens_details: { reasoning_tokens: 8 },
    });
  });

  it("[P1-1] 单句柄 Settings 透传：sandbox 重复 registerSettings 必抛错且启动 initialSettings.maxGatewayBodyBytes 生效", async () => {
    const sandbox = await createTestSandbox({
      initialIsoTime: "2026-12-01T00:00:00Z",
      initialSettings: {
        port: 3460,
        snapshotRetention: 20,
        syncPolicy: "manual",
        maxGatewayBodyBytes: 64 * 1024,
      },
    });
    const mock = new MockLlmUpstream("openai_chat");
    try {
      await mock.start();
      const runtime = sandbox.createServer({
        initialPort: 0, // 即使覆盖端口，readyPromise 仍须无条件 read() 同步 maxGatewayBodyBytes
        modules: [createProvidersModuleRegistrar()],
      });
      await runtime.readyPromise;
      const port = runtime.httpServer.getActivePort()!;

      // 对齐真实 Paseo PluginSettingsStore：重复注册同 id 必抛 Duplicate settings
      assert.throws(
        () => sandbox.host.server.registerSettings(controlCenterSettings),
        /Duplicate settings: paseo_control_center/,
      );

      await sandbox.host.invokeRpc("pcc.runtime.rotate_token", {});
      const token = runtime.ctx.secrets.get("gateway:local_bearer")!;
      await sandbox.host.invokeRpc("pcc.providers.upsert_account", {
        accountId: "acc_init_413",
        label: "init-413",
        protocol: "openai_chat",
        baseUrl: mock.baseUrl,
        apiKey: "sk-init-413",
        models: ["m-init-413"],
      });

      // 未调 updateSettings，启动水合的 64KB 上限即刻拦截 70KB 请求
      const res = await httpJsonPost(port, "/v1/chat/completions", token, {
        model: "m-init-413",
        messages: [{ role: "user", content: "X".repeat(70 * 1024) }],
      });
      assert.equal(res.status, 413);
      assert.equal((res.json?.error as Record<string, unknown>)?.code, "PAYLOAD_TOO_LARGE");
      assert.equal(mock.requests.length, 0);
    } finally {
      await mock.close();
      await sandbox.cleanup();
    }
  });

  it("[P1-2] OpenAI Chat 流式标准 3 帧尾序（finish_reason -> choices:[],usage -> [DONE]）端到端透传 usage 且省略 [DONE] 时 flush 兜底", async () => {
    const harness = await createGatewayHarness();
    let omitDone = false;
    const upstreamServer = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.statusCode = 200;
        res.setHeader("content-type", "text/event-stream; charset=utf-8");
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl_3frame",
            object: "chat.completion.chunk",
            model: "gpt-4o",
            choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }],
          })}\n\n`,
        );
        // 帧 1：finish_reason（无 usage）
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl_3frame",
            object: "chat.completion.chunk",
            model: "gpt-4o",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          })}\n\n`,
        );
        // 帧 2：标准 OpenAI 独立 usage 尾帧（choices: []，含 cached_tokens & reasoning_tokens）
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl_3frame",
            object: "chat.completion.chunk",
            model: "gpt-4o",
            choices: [],
            usage: {
              prompt_tokens: 120,
              completion_tokens: 30,
              total_tokens: 150,
              prompt_tokens_details: { cached_tokens: 50 },
              completion_tokens_details: { reasoning_tokens: 12 },
            },
          })}\n\n`,
        );
        // 帧 3：[DONE]（omitDone=true 时省略以验证 gateway on("end") 调 decoder.flush() 兜底）
        if (!omitDone) {
          res.write("data: [DONE]\n\n");
        }
        res.end();
      });
    });

    const readRawSse = (path: string, body: Record<string, unknown>) =>
      new Promise<{ status: number; text: string }>((resolve, reject) => {
        const payload = Buffer.from(JSON.stringify(body), "utf8");
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: harness.port,
            path,
            method: "POST",
            headers: {
              "content-type": "application/json",
              "content-length": String(payload.byteLength),
              authorization: `Bearer ${harness.gatewayToken}`,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
          },
        );
        req.on("error", reject);
        req.end(payload);
      });

    try {
      await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", () => resolve()));
      const addr = upstreamServer.address() as net.AddressInfo;
      await harness.sandbox.host.invokeRpc("pcc.providers.upsert_account", {
        accountId: "acc_3frame",
        label: "openai-3frame",
        protocol: "openai_chat",
        baseUrl: `http://127.0.0.1:${addr.port}`,
        apiKey: "sk-3frame",
        models: ["m-3frame"],
      });

      // 1) 标准 3 帧序 -> OpenAI Responses 客户端：response.completed 必须完整携带 cached_tokens & reasoning_tokens
      const respSse = await readRawSse("/v1/responses", { model: "m-3frame", input: "ping", stream: true });
      assert.equal(respSse.status, 200);
      assert.ok(respSse.text.includes("event: response.completed"), "必须收到 response.completed 终结事件");
      const completedDataLine = respSse.text
        .split("\n\n")
        .find((blk) => blk.includes("event: response.completed"))!
        .split("\n")
        .find((l) => l.startsWith("data:"))!
        .slice(5)
        .trim();
      const completedPayload = (JSON.parse(completedDataLine) as { response: Record<string, unknown> }).response;
      assert.deepEqual(completedPayload.usage, {
        input_tokens: 120,
        output_tokens: 30,
        total_tokens: 150,
        input_tokens_details: { cached_tokens: 50 },
        output_tokens_details: { reasoning_tokens: 12 },
      });
      assert.equal(respSse.text.match(/event: response\.completed/g)?.length, 1, "stop 绝不得重复发射");

      // 2) 上游省略 [DONE] 直接 EOF -> gateway on("end") 调 decoder.flush() 仍正常终结且透传 usage
      omitDone = true;
      const anthSse = await readRawSse("/v1/messages", {
        model: "m-3frame",
        max_tokens: 64,
        stream: true,
        messages: [{ role: "user", content: "ping" }],
      });
      assert.equal(anthSse.status, 200);
      assert.ok(anthSse.text.includes("event: message_stop"), "省略 [DONE] 时 flush() 必须补发 stop 正常收口");
      assert.ok(!anthSse.text.includes("event: error"), "省略 [DONE] 但已发 finish_reason 不得误判为断流错误");
      assert.ok(anthSse.text.includes('"cache_read_input_tokens":50'), "flush 兜底路径同样必须保留独立尾帧 usage");
      assert.equal(anthSse.text.match(/event: message_stop/g)?.length, 1, "stop 绝不得重复发射");
    } finally {
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
      await harness.cleanup();
    }
  });

  it("[P1-3] OpenAI Responses SSE 文本闭合后再收 text 创建新输出项且不篡改前序项（text -> tool_start/sealed -> text -> stop）", () => {
    const encoder = new ClientStreamEncoder("openai_responses", "gpt-5");
    const allFrames: string[] = [
      ...encoder.encodeEvent({ kind: "start", id: "resp_multi_txt", model: "gpt-5" }),
      ...encoder.encodeEvent({ kind: "text", delta: "A" }),
      ...encoder.encodeEvent({ kind: "tool_start", index: 0, id: "call_1", name: "lookup" }),
      ...encoder.encodeEvent({ kind: "tool_args", index: 0, id: "call_1", delta: '{"k":1}' }),
      ...encoder.encodeEvent({ kind: "text", delta: "B" }),
      ...encoder.encodeEvent({ kind: "sealed", data: "enc_r1", sealedBy: "responses" }),
      ...encoder.encodeEvent({ kind: "text", delta: "C" }),
      ...encoder.encodeEvent({ kind: "stop", reason: "stop" }),
    ];

    const parsed = allFrames.map((raw) => {
      const lines = raw.trim().split("\n");
      return {
        event: lines.find((l) => l.startsWith("event:"))!.slice(6).trim(),
        data: JSON.parse(lines.find((l) => l.startsWith("data:"))!.slice(5).trim()) as Record<string, unknown>,
      };
    });

    const textDeltas = parsed.filter((e) => e.event === "response.output_text.delta");
    assert.deepEqual(
      textDeltas.map((e) => ({ item_id: e.data.item_id, output_index: e.data.output_index, delta: e.data.delta })),
      [
        { item_id: "msg_0", output_index: 0, delta: "A" },
        { item_id: "msg_2", output_index: 2, delta: "B" },
        { item_id: "msg_4", output_index: 4, delta: "C" },
      ],
    );

    const textDones = parsed.filter((e) => e.event === "response.output_text.done");
    assert.deepEqual(
      textDones.map((e) => ({ item_id: e.data.item_id, output_index: e.data.output_index, text: e.data.text })),
      [
        { item_id: "msg_0", output_index: 0, text: "A" },
        { item_id: "msg_2", output_index: 2, text: "B" },
        { item_id: "msg_4", output_index: 4, text: "C" },
      ],
    );

    const completed = parsed[parsed.length - 1]!.data.response as Record<string, unknown>;
    assert.equal(completed.output_text, "ABC");
    const output = completed.output as Array<Record<string, unknown>>;
    assert.deepEqual(
      output.map((item) => ({ type: item.type, id: item.id })),
      [
        { type: "message", id: "msg_0" },
        { type: "function_call", id: "fc_call_1" },
        { type: "message", id: "msg_2" },
        { type: "reasoning", id: "rs_3" },
        { type: "message", id: "msg_4" },
      ],
    );
    assert.deepEqual(output[0]!.content, [{ type: "output_text", text: "A", annotations: [] }]);
    assert.deepEqual(output[2]!.content, [{ type: "output_text", text: "B", annotations: [] }]);
    assert.deepEqual(output[4]!.content, [{ type: "output_text", text: "C", annotations: [] }]);
  });

  it("[P1-4] Gemini gs:// fileData 转 OpenAI Chat/Responses 与 Anthropic 返回 400、零上游请求、零冷却", async () => {
    const harness = await createGatewayHarness();
    const chatMock = new MockLlmUpstream("openai_chat");
    const respMock = new MockLlmUpstream("openai_responses");
    const anthMock = new MockLlmUpstream("anthropic_messages");
    try {
      await Promise.all([chatMock.start(), respMock.start(), anthMock.start()]);
      await harness.sandbox.host.invokeRpc("pcc.providers.upsert_account", {
        accountId: "acc_gs_chat",
        label: "gs-chat",
        protocol: "openai_chat",
        baseUrl: chatMock.baseUrl,
        apiKey: "sk-gs-chat",
        models: ["m-gs-chat"],
      });
      await harness.sandbox.host.invokeRpc("pcc.providers.upsert_account", {
        accountId: "acc_gs_resp",
        label: "gs-resp",
        protocol: "openai_responses",
        baseUrl: respMock.baseUrl,
        apiKey: "sk-gs-resp",
        models: ["m-gs-resp"],
      });
      await harness.sandbox.host.invokeRpc("pcc.providers.upsert_account", {
        accountId: "acc_gs_anth",
        label: "gs-anth",
        protocol: "anthropic_messages",
        baseUrl: anthMock.baseUrl,
        apiKey: "sk-gs-anth",
        models: ["m-gs-anth"],
      });

      const gsImageBody = {
        contents: [
          {
            role: "user",
            parts: [
              { text: "describe" },
              { fileData: { mimeType: "image/png", fileUri: "gs://my-bucket/cat.png" } },
            ],
          },
        ],
      };
      const gsDocBody = {
        contents: [
          {
            role: "user",
            parts: [{ fileData: { mimeType: "application/pdf", fileUri: "gs://my-bucket/doc.pdf" } }],
          },
        ],
      };

      const targets = [
        { model: "m-gs-chat", accountId: "acc_gs_chat", mock: chatMock, body: gsImageBody },
        { model: "m-gs-resp", accountId: "acc_gs_resp", mock: respMock, body: gsImageBody },
        { model: "m-gs-resp", accountId: "acc_gs_resp", mock: respMock, body: gsDocBody },
        { model: "m-gs-anth", accountId: "acc_gs_anth", mock: anthMock, body: gsImageBody },
        { model: "m-gs-anth", accountId: "acc_gs_anth", mock: anthMock, body: gsDocBody },
      ];

      for (const t of targets) {
        const res = await httpJsonPost(
          harness.port,
          `/v1beta/models/${t.model}:generateContent`,
          harness.gatewayToken,
          t.body,
        );
        assert.equal(res.status, 400, `${t.model} 遇到 gs:// 必须返回 400`);
        assert.equal((res.json?.error as Record<string, unknown>)?.status, "UNSUPPORTED_MULTIMODAL_TARGET");
        assert.equal(t.mock.requests.length, 0, `${t.model} 400 拦截必须零上游请求`);
        const snap = harness.handle.store.getAccountSnapshot(t.accountId);
        assert.equal(snap?.state, "active", `${t.accountId} 严禁因 400 误进入冷却`);
        assert.equal(snap?.consecutiveFailures, 0);
      }
    } finally {
      await Promise.all([chatMock.close(), respMock.close(), anthMock.close()]);
      await harness.cleanup();
    }
  });
});
