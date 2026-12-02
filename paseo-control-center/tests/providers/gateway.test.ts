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
import { UpstreamStreamDecoder } from "../../server/modules/providers/ir/codecs"; // 引入四协议增量流解码器核验客户端流帧
import { isIrrevocableSemanticEvent } from "../../server/modules/providers/ir/types"; // 引入首有效语义边界判定函数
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

      // 空路由组明确不可路由且 0 上游请求
      await harness.sandbox.host.invokeRpc("pcc.providers.upsert_group", {
        name: "empty-group",
        modelAlias: "empty-alias",
        members: [],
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
