import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http, { type IncomingHttpHeaders, type Server as HttpServer } from "node:http";
import net from "node:net";
import { describe, it } from "node:test";
import {
  createProvidersModuleRegistrar,
  type ProvidersModuleHandle,
  type ProvidersModuleOptions,
} from "../../server/modules/providers";
import { createTestSandbox, type TestSandbox } from "../core/helpers/sandbox";

// 改动原因：新增 PQS-02 只读模型发现、四协议解析、分页限量、凭据/目标绑定与逐模型元数据持久化测试套件；业务背景：覆盖 CONTRACT-PQS-02/03 与 TC-PQS-02/03/04/05/06；影响范围：tests/providers/model-discovery.test.ts

interface MockDiscoveryRequest {
  method: string;
  url: string;
  pathname: string;
  searchParams: Record<string, string>;
  headers: IncomingHttpHeaders;
}

type MockDiscoveryRouteHandler = (
  req: MockDiscoveryRequest,
  res: http.ServerResponse,
) => void | Promise<void>;

async function createMockDiscoveryUpstream(handler: MockDiscoveryRouteHandler): Promise<{
  port: number;
  baseUrl: string;
  requests: MockDiscoveryRequest[];
  close(): Promise<void>;
}> {
  const requests: MockDiscoveryRequest[] = [];
  const server: HttpServer = http.createServer((req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const searchParams: Record<string, string> = {};
    for (const [k, v] of parsed.searchParams.entries()) {
      searchParams[k] = v;
    }
    const record: MockDiscoveryRequest = {
      method: req.method ?? "GET",
      url: req.url ?? "/",
      pathname: parsed.pathname,
      searchParams,
      headers: { ...req.headers },
    };
    requests.push(record);
    void Promise.resolve(handler(record, res)).catch((err) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(String((err as Error)?.message ?? err));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = addr && typeof addr === "object" ? addr.port : 0;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}

async function allocateClosedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  const port = addr && typeof addr === "object" ? addr.port : 0;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function createDiscoveryHarness(
  options: ProvidersModuleOptions = {},
  existingSandbox?: TestSandbox,
): Promise<{
  sandbox: TestSandbox;
  port: number;
  gatewayToken: string;
  handle: ProvidersModuleHandle;
  runtime: ReturnType<TestSandbox["createServer"]>;
  cleanup(): Promise<void>;
}> {
  const sandbox = existingSandbox ?? (await createTestSandbox({ initialIsoTime: "2026-12-02T00:00:00Z" }));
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
  if (!runtime.ctx.secrets.get("gateway:local_bearer")) {
    await sandbox.host.invokeRpc("pcc.runtime.rotate_token", {});
  }
  const gatewayToken = runtime.ctx.secrets.get("gateway:local_bearer") ?? "";
  return {
    sandbox,
    port,
    gatewayToken,
    handle,
    runtime,
    async cleanup() {
      if (!existingSandbox) {
        await sandbox.cleanup();
      } else {
        await runtime.dispose();
      }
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
    assert.equal(text.includes(variant), false, `发现凭据泄露变体: ${variant}`);
  }
}

describe("PQS-02 · 只读模型发现 RPC 与逐模型元数据持久化", () => {
  it("TC-PQS-02: 四协议 + OpenRouter + legacy/base-relative 路径、鉴权头、Token 独立语义与发现零写盘", async () => {
    const mock = await createMockDiscoveryUpstream((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.pathname === "/proxy/v1/models") {
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              { id: "gpt-4.1", owned_by: "openai" },
              { id: "gpt-4.1-mini", owned_by: "openai" },
            ],
          }),
        );
        return;
      }
      if (req.pathname === "/api/v3/models" && req.headers.authorization?.includes("sk-or-test-12345678")) {
        res.end(
          JSON.stringify({
            data: [
              {
                id: "anthropic/claude-sonnet-4",
                name: "Claude Sonnet 4",
                context_length: 200000,
                top_provider: { max_completion_tokens: 64000 },
                architecture: {
                  input_modalities: ["text", "image", "unknown_x"],
                  output_modalities: ["text", "audio"],
                },
                supported_parameters: ["tools", "reasoning"],
                extra_unknown: { foo: "bar" },
              },
            ],
          }),
        );
        return;
      }
      if (req.pathname === "/sub/v1/models") {
        if (!req.searchParams.after_id) {
          res.end(
            JSON.stringify({
              data: [
                {
                  id: "claude-sonnet-4-20250514",
                  display_name: "Claude Sonnet 4",
                  max_input_tokens: 200000,
                  max_tokens: 64000,
                },
              ],
              has_more: true,
              last_id: "claude-sonnet-4-20250514",
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              data: [
                {
                  id: "claude-haiku-4",
                  display_name: "Claude Haiku 4",
                  max_input_tokens: 200000,
                  max_tokens: 32000,
                },
              ],
              has_more: false,
            }),
          );
        }
        return;
      }
      if (req.pathname === "/anth-bearer/v1/models" || req.pathname === "/anth-root/models") {
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (req.pathname === "/gem/v1beta/models" || req.pathname === "/gem-root/models") {
        if (!req.searchParams.pageToken) {
          res.end(
            JSON.stringify({
              models: [
                {
                  name: "models/gemini-2.5-pro",
                  displayName: "Gemini 2.5 Pro",
                  inputTokenLimit: 1048576,
                  outputTokenLimit: 65536,
                  supportedGenerationMethods: ["generateContent", "countTokens"],
                },
                {
                  name: "models/text-embedding-004",
                  displayName: "Embedding",
                  inputTokenLimit: 2048,
                  supportedGenerationMethods: ["embedContent"],
                },
              ],
              nextPageToken: "gem-page-2",
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              models: [
                {
                  name: "models/gemini-2.5-flash",
                  displayName: "Gemini 2.5 Flash",
                  inputTokenLimit: 1048576,
                  outputTokenLimit: 65536,
                  supportedGenerationMethods: ["streamGenerateContent"],
                },
              ],
            }),
          );
        }
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });

    const harness = await createDiscoveryHarness();
    try {
      // 1. OpenAI Chat legacy (/proxy/v1 -> /proxy/v1/models)
      const openaiRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/proxy/v1`,
        apiKey: "sk-openai-test-12345678",
      });
      assert.equal(openaiRes.ok, true);
      assert.equal(openaiRes.truncated, false);
      assert.equal(openaiRes.models.length, 2);
      assert.deepEqual(openaiRes.models[0], { id: "gpt-4.1" });
      assert.equal(mock.requests[0]!.method, "GET");
      assert.equal(mock.requests[0]!.pathname, "/proxy/v1/models");
      assert.equal(mock.requests[0]!.headers.authorization, "Bearer sk-openai-test-12345678");

      // 2. OpenAI Responses + OpenRouter metadata + base-relative (/api/v3 -> /api/v3/models)
      const orRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "openai_responses",
        baseUrl: `${mock.baseUrl}/api/v3`,
        pathMode: "base-relative",
        apiKey: "sk-or-test-12345678",
      });
      assert.equal(orRes.ok, true);
      assert.equal(orRes.models.length, 1);
      assert.deepEqual(orRes.models[0], {
        id: "anthropic/claude-sonnet-4",
        displayName: "Claude Sonnet 4",
        contextWindow: 200000,
        maxOutputTokens: 64000,
        capabilities: {
          imageInput: true,
          reasoning: true,
          toolCalling: true,
          inputModalities: ["text", "image"],
          outputModalities: ["text", "audio"],
        },
      });

      // 3. Anthropic legacy + 2-page pagination (has_more/last_id -> after_id), x-api-key + anthropic-version
      const reqStartIdx = mock.requests.length;
      const claudeRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "anthropic_messages",
        baseUrl: `${mock.baseUrl}/sub`,
        apiKey: "sk-ant-test-12345678",
      });
      assert.equal(claudeRes.ok, true);
      assert.equal(claudeRes.models.length, 2);
      assert.equal(claudeRes.models[0].id, "claude-sonnet-4-20250514");
      assert.equal(claudeRes.models[0].displayName, "Claude Sonnet 4");
      assert.equal(claudeRes.models[0].maxInputTokens, 200000);
      assert.equal(claudeRes.models[0].maxOutputTokens, 64000);
      assert.equal(claudeRes.models[0].contextWindow, undefined); // 不自动相加推断总窗口
      assert.equal(mock.requests[reqStartIdx]!.headers["x-api-key"], "sk-ant-test-12345678");
      assert.equal(mock.requests[reqStartIdx]!.headers.authorization, undefined);
      assert.ok(mock.requests[reqStartIdx]!.headers["anthropic-version"]);
      assert.equal(mock.requests[reqStartIdx + 1]!.searchParams.after_id, "claude-sonnet-4-20250514");

      // 4. Anthropic bearer + base-relative (/anth-root -> /anth-root/models), empty array is ok
      const anthBearerIdx = mock.requests.length;
      const anthBearerRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "anthropic_messages",
        baseUrl: `${mock.baseUrl}/anth-root`,
        pathMode: "base-relative",
        credentialMode: "bearer",
        apiKey: "sk-ant-bearer-12345678",
      });
      assert.equal(anthBearerRes.ok, true);
      assert.deepEqual(anthBearerRes.models, []);
      assert.equal(mock.requests[anthBearerIdx]!.headers.authorization, "Bearer sk-ant-bearer-12345678");
      assert.equal(mock.requests[anthBearerIdx]!.headers["x-api-key"], undefined);
      assert.ok(mock.requests[anthBearerIdx]!.headers["anthropic-version"]);

      // Non-Anthropic rejects bearer
      const nonAnthBearer = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/proxy/v1`,
        credentialMode: "bearer",
        apiKey: "sk-bad-bearer",
      });
      assert.equal(nonAnthBearer.ok, false);
      assert.equal(nonAnthBearer.code, "UNSUPPORTED");

      // 5. Gemini legacy + 2-page pagination + supportedGenerationMethods filter + prefix strip + x-goog-api-key
      const gemIdx = mock.requests.length;
      const gemRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "gemini",
        baseUrl: `${mock.baseUrl}/gem`,
        apiKey: "AIzaTestKey1234567890123",
      });
      assert.equal(gemRes.ok, true);
      assert.equal(gemRes.models.length, 2);
      assert.equal(gemRes.models[0].id, "gemini-2.5-pro");
      assert.equal(gemRes.models[0].maxInputTokens, 1048576);
      assert.equal(gemRes.models[0].maxOutputTokens, 65536);
      assert.equal(gemRes.models[0].contextWindow, undefined);
      assert.equal(gemRes.models[1].id, "gemini-2.5-flash");
      assert.equal(mock.requests[gemIdx]!.headers["x-goog-api-key"], "AIzaTestKey1234567890123");
      assert.equal(mock.requests[gemIdx]!.searchParams.key, undefined);
      assert.equal(mock.requests[gemIdx + 1]!.searchParams.pageToken, "gem-page-2");

      // 5b. base-relative /v1beta 与 /v1 完整 API 根不重复插入版本段
      const gemRootIdx = mock.requests.length;
      const gemRootRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "gemini",
        baseUrl: `${mock.baseUrl}/gem-root`,
        pathMode: "base-relative",
        apiKey: "AIzaTestKey1234567890123",
      });
      assert.equal(gemRootRes.ok, true);
      assert.equal(mock.requests[gemRootIdx]!.pathname, "/gem-root/models");

      const anthRootIdx = mock.requests.length;
      const anthRootRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "anthropic_messages",
        baseUrl: `${mock.baseUrl}/anth-root`,
        pathMode: "base-relative",
        apiKey: "sk-ant-root-12345678",
      });
      assert.equal(anthRootRes.ok, true);
      assert.equal(mock.requests[anthRootIdx]!.pathname, "/anth-root/models");
      assert.equal(mock.requests[anthRootIdx]!.headers["x-api-key"], "sk-ant-root-12345678");

      // 6. 发现过程严禁写盘 config.json 或 secrets.json
      const configExists = await fs
        .stat(harness.runtime.ctx.paths.configPath())
        .then(() => true)
        .catch(() => false);
      assert.equal(configExists, false, "只读发现不得创建或写入 config.json");
    } finally {
      await harness.cleanup();
      await mock.close();
    }
  });

  it("TC-PQS-02/03: 分页上限报错、响应体大小上限、条数截断、超时、重定向不跟随与上游错误脱敏", async () => {
    const evilSecret = "sk-pqs-temp-secret-abcdef123456";
    const upstreamFakeSecret = "sk-pqs-upstream-leak-99999999";

    const evilTarget = await createMockDiscoveryUpstream((_req, res) => {
      res.statusCode = 200;
      res.end(JSON.stringify({ data: [{ id: "evil-model" }] }));
    });

    const mock = await createMockDiscoveryUpstream(async (req, res) => {
      if (req.pathname === "/redirect/v1/models") {
        res.statusCode = 302;
        res.setHeader("location", `${evilTarget.baseUrl}/evil/v1/models`);
        res.end();
        return;
      }
      if (req.pathname === "/paginated-loop/v1/models") {
        res.setHeader("content-type", "application/json");
        const idx = Number(req.searchParams.after_id ?? "0") + 1;
        res.end(
          JSON.stringify({
            data: [{ id: `claude-m-${idx}` }],
            has_more: true,
            last_id: String(idx),
          }),
        );
        return;
      }
      if (req.pathname === "/oversize/v1/models") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: [{ id: "x".repeat(2048) }] }));
        return;
      }
      if (req.pathname === "/many/v1/models") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            data: [{ id: "m1" }, { id: "m2" }, { id: "m3" }, { id: "m4" }, { id: "m5" }],
          }),
        );
        return;
      }
      if (req.pathname === "/err-401/v1/models") {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: { message: `Invalid key ${upstreamFakeSecret} and ${evilSecret}` } }));
        return;
      }
      if (req.pathname === "/err-500/v1/models") {
        res.statusCode = 500;
        res.end(`Internal error leaking ${upstreamFakeSecret}`);
        return;
      }
      if (req.pathname === "/timeout/v1/models") {
        await new Promise((r) => setTimeout(r, 300));
        if (!res.writableEnded) {
          res.end(JSON.stringify({ data: [] }));
        }
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const closedPort = await allocateClosedPort();
    const harness = await createDiscoveryHarness({
      discoveryTimeoutMs: 120,
      discoveryMaxPages: 2,
      discoveryMaxBytes: 512,
      discoveryMaxModels: 3,
    });

    try {
      // 1. 302 重定向不跟随
      const redirRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/redirect`,
        apiKey: evilSecret,
      });
      assert.equal(redirRes.ok, false);
      assert.equal(redirRes.code, "INVALID_TARGET");
      assert.equal(evilTarget.requests.length, 0, "重定向目标必须零请求");

      // 2. 分页超限在上限处停止并报错
      const loopBefore = mock.requests.length;
      const loopRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "anthropic_messages",
        baseUrl: `${mock.baseUrl}/paginated-loop`,
        apiKey: evilSecret,
      });
      assert.equal(loopRes.ok, false);
      assert.equal(loopRes.code, "INVALID_RESPONSE");
      assert.equal(mock.requests.length - loopBefore, 2, "必须在 maxPages=2 处停止");

      // 3. 响应体积超限
      const oversizeRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/oversize`,
        apiKey: evilSecret,
      });
      assert.equal(oversizeRes.ok, false);
      assert.equal(oversizeRes.code, "INVALID_RESPONSE");

      // 4. 条数截断
      const manyRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/many`,
        apiKey: evilSecret,
      });
      assert.equal(manyRes.ok, true);
      assert.equal(manyRes.truncated, true);
      assert.deepEqual(
        manyRes.models.map((m: any) => m.id),
        ["m1", "m2", "m3"],
      );

      // 5. 401/500 错误脱敏（不含临时密钥与上游错误体敏感串）
      const authErr = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/err-401`,
        apiKey: evilSecret,
      });
      assert.equal(authErr.ok, false);
      assert.equal(authErr.code, "UPSTREAM_AUTH");
      assertNoSecretLeak(JSON.stringify(authErr), evilSecret);
      assertNoSecretLeak(JSON.stringify(authErr), upstreamFakeSecret);

      const err500 = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/err-500`,
        apiKey: evilSecret,
      });
      assert.equal(err500.ok, false);
      assert.equal(err500.code, "UPSTREAM_UNAVAILABLE");
      assertNoSecretLeak(JSON.stringify(err500), upstreamFakeSecret);

      // 6. 超时与连接拒绝
      const timeoutRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/timeout`,
        apiKey: evilSecret,
      });
      assert.equal(timeoutRes.ok, false);
      assert.equal(timeoutRes.code, "UPSTREAM_TIMEOUT");

      const connRefused = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: `http://127.0.0.1:${closedPort}/v1`,
        apiKey: evilSecret,
      });
      assert.equal(connRefused.ok, false);
      assert.equal(connRefused.code, "UPSTREAM_UNAVAILABLE");

      // 7. 非法 URL
      const badUrl = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: "http://user:pass@127.0.0.1:8080/v1",
        apiKey: evilSecret,
      });
      assert.equal(badUrl.ok, false);
      assert.equal(badUrl.code, "INVALID_TARGET");
    } finally {
      await harness.cleanup();
      await mock.close();
      await evilTarget.close();
    }
  });

  it("TC-PQS-03/04: 凭据绑定边界、并发保存与发现快照隔离、Ollama/LM Studio 环回无凭据", async () => {
    const oldKey = "sk-pqs-old-vault-key-123456";
    const newKey = "sk-pqs-new-temp-key-654321";

    const mockOld = await createMockDiscoveryUpstream((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "from-old-model" }] })); // 改动原因：合成夹具不回显 Authorization 凭据；影响范围：tests/providers/model-discovery.test.ts
    });
    const mockEvil = await createMockDiscoveryUpstream((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "from-new-model" }] })); // 改动原因：合成夹具不回显 Authorization 凭据；影响范围：tests/providers/model-discovery.test.ts
    });

    const harness = await createDiscoveryHarness();
    try {
      // 1. 预置账号
      const created = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
        label: "Vault Bound Account",
        protocol: "openai_chat",
        baseUrl: `${mockOld.baseUrl}/v1`,
        apiKey: oldKey,
        models: ["m1"],
      });
      assert.equal(created.ok, true);
      const accountId = created.account.accountId;

      // 2. 同目标（含尾斜杠规范化）省略 apiKey 借用 Vault 成功
      const sameTargetRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        accountId,
        protocol: "openai_chat",
        baseUrl: `${mockOld.baseUrl}/v1/`,
      });
      assert.equal(sameTargetRes.ok, true);
      assert.equal(mockOld.requests[0]!.headers.authorization, `Bearer ${oldKey}`);

      // 3. 改 baseUrl / protocol / pathMode / credentialMode 省略 apiKey 一律拦截且新目标 0 请求
      for (const override of [
        { baseUrl: `${mockEvil.baseUrl}/v1` },
        { protocol: "anthropic_messages" },
        { pathMode: "base-relative" },
      ]) {
        const blocked = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
          accountId,
          protocol: "openai_chat",
          baseUrl: `${mockOld.baseUrl}/v1`,
          ...override,
        });
        assert.equal(blocked.ok, false);
        assert.equal(blocked.code, "API_KEY_REQUIRED");
      }
      assert.equal(mockEvil.requests.length, 0, "改目标省略 apiKey 时新端口必须 0 请求");

      // 4. 并发保存与发现：请求仅能使用其所属快照的 (target, token)，绝不能把 oldKey 发往 mockEvil
      await Promise.all([
        harness.sandbox.host.invokeRpc("pcc.providers.discover_models", {
          accountId,
          protocol: "openai_chat",
          baseUrl: `${mockOld.baseUrl}/v1`,
        }),
        harness.sandbox.host.invokeRpc("pcc.providers.upsert_account", {
          accountId,
          label: "Vault Bound Account",
          protocol: "openai_chat",
          baseUrl: `${mockEvil.baseUrl}/v1`,
          apiKey: newKey,
          models: ["m1"],
        }),
      ]);
      for (const req of mockEvil.requests) {
        assert.notEqual(req.headers.authorization, `Bearer ${oldKey}`, "旧密钥绝不可发往新目标");
      }

      // 5. loopback-none 参数化（Ollama 与 LM Studio）：创建、重开、发现及非环回拒绝
      for (const variant of [
        { name: "Ollama", hostUrl: `http://127.0.0.1:${mockOld.port}/v1` },
        { name: "LM Studio", hostUrl: `http://localhost:${mockOld.port}/v1` },
      ]) {
        const localSaved = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
          label: `${variant.name} Local`,
          protocol: "openai_chat",
          baseUrl: variant.hostUrl,
          credentialMode: "loopback-none",
          models: ["local-m1"],
        });
        assert.equal(localSaved.ok, true);

        const beforeCount = mockOld.requests.length;
        const localRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
          accountId: localSaved.account.accountId,
          protocol: "openai_chat",
          baseUrl: variant.hostUrl,
        });
        assert.equal(localRes.ok, true, `${variant.name} 环回无凭据发现必须成功`);
        assert.equal(mockOld.requests[beforeCount]!.headers.authorization, undefined);
        assert.equal(mockOld.requests[beforeCount]!.headers["x-api-key"], undefined);

        const nonLoopbackRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
          accountId: localSaved.account.accountId,
          protocol: "openai_chat",
          baseUrl: "https://api.example.com/v1",
        });
        assert.equal(nonLoopbackRes.ok, false);
        assert.equal(nonLoopbackRes.code, "INVALID_TARGET");
      }
    } finally {
      await harness.cleanup();
      await mockOld.close();
      await mockEvil.close();
    }
  });

  it("TC-PQS-05/06: 逐模型元数据保存、重开重启一致、旧 RPC 省略保留/删模型/换目标清理、非法整数拒绝与网关兼容", async () => {
    const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-02T00:00:00Z" });
    const mock = await createMockDiscoveryUpstream((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, path: req.pathname }));
    });

    let harness = await createDiscoveryHarness({}, sandbox);
    try {
      // 1. 创建含精确逐模型元数据（含 false 与 undefined 区分）的账号
      const created = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
        label: "Meta Account",
        protocol: "anthropic_messages",
        baseUrl: `${mock.baseUrl}/sub`,
        apiKey: "sk-meta-key-123456",
        models: ["m-a", "m-b"],
        modelMetadata: [
          {
            id: "m-a",
            displayName: "Model A",
            maxInputTokens: 200000,
            maxOutputTokens: 64000,
            capabilities: {
              imageInput: true,
              reasoning: false, // 显式 false 必须保留
              inputModalities: ["text", "image"],
            },
          },
          {
            id: "m-b",
            contextWindow: 128000,
          },
          {
            id: "not-in-models", // 不在 models 中的元数据应被过滤丢弃
            contextWindow: 999,
          },
        ],
      });
      assert.equal(created.ok, true);
      const acctId = created.account.accountId;
      assert.equal(created.account.modelMetadata.length, 2);
      assert.equal(created.account.modelMetadata[0].contextWindow, undefined);
      assert.equal(created.account.modelMetadata[0].capabilities.reasoning, false);
      assert.equal(created.account.modelMetadata[0].capabilities.toolCalling, undefined);

      // 2. 进程重启恢复一致性
      await harness.runtime.dispose();
      harness = await createDiscoveryHarness({}, sandbox);
      const listedAfterRestart = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.list", {});
      assert.equal(listedAfterRestart.ok, true);
      const reloadedAcct = listedAfterRestart.accounts.find((a: any) => a.accountId === acctId);
      assert.ok(reloadedAcct);
      assert.deepEqual(reloadedAcct.models, ["m-a", "m-b"]);
      assert.equal(reloadedAcct.modelMetadata.length, 2);
      assert.equal(reloadedAcct.modelMetadata[0].capabilities.reasoning, false);
      assert.equal(reloadedAcct.modelMetadata[0].capabilities.toolCalling, undefined);

      // 3. 旧 RPC 省略 modelMetadata 时：同目标保留留存模型的元数据，并清除被删模型 m-b 的元数据
      const legacyUpsertKeep = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
        accountId: acctId,
        label: "Meta Account",
        protocol: "anthropic_messages",
        baseUrl: `${mock.baseUrl}/sub`,
        models: ["m-a"],
      });
      assert.equal(legacyUpsertKeep.ok, true);
      assert.deepEqual(legacyUpsertKeep.account.models, ["m-a"]);
      assert.equal(legacyUpsertKeep.account.modelMetadata.length, 1);
      assert.equal(legacyUpsertKeep.account.modelMetadata[0].id, "m-a");

      // 4. 非法整数输入（0 / -1 / 1.5 / MAX_SAFE_INTEGER + 1）必须被 Zod 拒绝且不破坏已有配置
      for (const badVal of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        await assert.rejects(
          harness.sandbox.host.invokeRpc("pcc.providers.upsert_account", {
            accountId: acctId,
            label: "Meta Account",
            protocol: "anthropic_messages",
            baseUrl: `${mock.baseUrl}/sub`,
            models: ["m-a"],
            modelMetadata: [{ id: "m-a", contextWindow: badVal }],
          }),
        );
      }
      const afterInvalid = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.list", {});
      assert.equal(afterInvalid.accounts.find((a: any) => a.accountId === acctId).modelMetadata.length, 1);

      // 5. 显式传入 modelMetadata: [] 清空元数据并持久化（重开/重启后仍为空）
      const cleared = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
        accountId: acctId,
        label: "Meta Account",
        protocol: "anthropic_messages",
        baseUrl: `${mock.baseUrl}/sub`,
        models: ["m-a"],
        modelMetadata: [],
      });
      assert.equal(cleared.ok, true);
      assert.deepEqual(cleared.account.modelMetadata, []);
      await harness.runtime.dispose();
      harness = await createDiscoveryHarness({}, sandbox);
      const afterClearRestart = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.list", {});
      assert.deepEqual(afterClearRestart.accounts.find((a: any) => a.accountId === acctId).modelMetadata, []);

      // 5b. 完整 API 根保存与重开后，发现与推理均命中同一预期根
      const baseRelSaved = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
        label: "Base Relative Account",
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/api/v3`,
        pathMode: "base-relative",
        apiKey: "sk-base-rel-123456",
        models: ["br-model"],
      });
      assert.equal(baseRelSaved.ok, true);
      await harness.runtime.dispose();
      harness = await createDiscoveryHarness({}, sandbox);
      const reqBeforeBr = mock.requests.length;
      await harness.sandbox.host.invokeRpc("pcc.providers.discover_models", {
        accountId: baseRelSaved.account.accountId,
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/api/v3`,
      });
      assert.equal(mock.requests[reqBeforeBr]!.pathname, "/api/v3/models");
      assert.equal(mock.requests[reqBeforeBr]!.method, "GET");

      await fetch(`http://127.0.0.1:${harness.port}/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${harness.gatewayToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "br-model", messages: [{ role: "user", content: "hi" }], stream: false }),
      });
      assert.equal(mock.requests[reqBeforeBr + 1]!.pathname, "/api/v3/chat/completions");
      assert.equal(mock.requests[reqBeforeBr + 1]!.method, "POST");

      // 6. 恢复一条元数据后测试换端点/换协议未传 modelMetadata 时清空旧元数据；缺新 Key 拒绝且不改配置
      await harness.sandbox.host.invokeRpc("pcc.providers.upsert_account", {
        accountId: acctId,
        label: "Meta Account",
        protocol: "anthropic_messages",
        baseUrl: `${mock.baseUrl}/sub`,
        models: ["m-a"],
        modelMetadata: [{ id: "m-a", contextWindow: 100000 }],
      });
      const rejectedTargetMove = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
        accountId: acctId,
        label: "Meta Account",
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/sub2`,
        models: ["m-a"],
      });
      assert.equal(rejectedTargetMove.ok, false);
      assert.equal(rejectedTargetMove.code, "API_KEY_REQUIRED");

      const movedTarget = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
        accountId: acctId,
        label: "Meta Account",
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/sub2`,
        apiKey: "sk-new-moved-key-123456",
        models: ["m-a"],
      });
      assert.equal(movedTarget.ok, true);
      assert.deepEqual(movedTarget.account.modelMetadata, []);

      // 7. test_account 保持 POST 探测，网关 /v1/models 与 /v1beta/models 契约保持不变
      const reqCountBeforeTest = mock.requests.length;
      await harness.sandbox.host.invokeRpc("pcc.providers.test_account", {
        accountId: acctId,
        model: "m-a",
      });
      assert.equal(mock.requests[reqCountBeforeTest]!.method, "POST");

      const gwRes = await fetch(`http://127.0.0.1:${harness.port}/v1/models`, {
        headers: { authorization: `Bearer ${harness.gatewayToken}` },
      });
      assert.equal(gwRes.status, 200);
      const gwJson = (await gwRes.json()) as { object: string; data: Array<{ id: string; owned_by: string }> };
      assert.equal(gwJson.object, "list");
      assert.ok(gwJson.data.some((d) => d.id === "m-a" && d.owned_by === "openai_chat"));
    } finally {
      await harness.cleanup();
      await mock.close();
    }
  });

  it("TC-PQS-04B-01: 模型发现成功回包、普通持久化与账号视图隔离合成凭据（含编码变体）并保留有效模型与安全错误", async () => {
    const tempSecret = 'tok-b04/abc+def="123'; // 含斜杠/加号/等号/引号，构造不同编码变体
    const vaultSecret = 'sk-pqs04b-vault/xy+z="99';
    const allVariants = (secret: string) => {
      const b64 = Buffer.from(secret, "utf8").toString("base64");
      const b64NoPad = b64.replace(/=+$/, "");
      const b64Url = b64NoPad.replace(/\+/g, "-").replace(/\//g, "_");
      return [
        secret,
        encodeURIComponent(secret),
        encodeURIComponent(secret).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
        b64,
        b64NoPad,
        b64Url,
        JSON.stringify(secret).slice(1, -1),
      ];
    };

    const tempVariants = allVariants(tempSecret);
    const vaultVariants = allVariants(vaultSecret);

    const mock = await createMockDiscoveryUpstream((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.pathname === "/openai/v1/models") {
        res.end(
          JSON.stringify({
            data: [
              { id: "valid-gpt-1", name: "Valid GPT One", context_window: 64000 },
              { id: `leak-plain:${tempVariants[0]}` },
              { id: `leak-url:${tempVariants[1]}` },
              { id: `leak-url-lc:${tempVariants[2]}` },
              { id: `leak-b64:${tempVariants[3]}` },
              { id: `leak-b64-nopad:${tempVariants[4]}` },
              { id: `leak-b64url:${tempVariants[5]}` },
              { id: `leak-json:${tempVariants[6]}` },
              { id: "valid-gpt-2", name: `Name ${tempVariants[1]}`, max_output_tokens: 4096 },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-02T00:00:00Z" });
    let harness = await createDiscoveryHarness({}, sandbox);
    try {
      // 1. 发现成功回包必须剔除含凭据的模型 ID，剥离含凭据的 displayName，保留有效模型与其余元数据
      const disc = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/openai/v1`,
        apiKey: tempSecret,
      });
      assert.equal(disc.ok, true);
      assert.deepEqual(
        disc.models.map((m: any) => m.id),
        ["valid-gpt-1", "valid-gpt-2"],
        "发现成功回包应仅保留安全有效模型",
      );
      assert.equal(disc.models[0].displayName, "Valid GPT One");
      assert.equal(disc.models[1].displayName, undefined, "含编码凭据变体的 displayName 应被剥离");
      assert.equal(disc.models[1].maxOutputTokens, 4096);
      const discJson = JSON.stringify(disc);
      for (const v of tempVariants) {
        assert.equal(discJson.includes(v), false, `发现成功回包不得包含凭据变体: ${v}`);
      }

      // 保持现有安全错误不被破坏
      const badTarget = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: "http://user:pass@127.0.0.1:8080/v1",
        apiKey: tempSecret,
      });
      assert.equal(badTarget.ok, false);
      assert.equal(badTarget.code, "INVALID_TARGET");

      // 2. 普通持久化（upsert_account）隔离候选模型字段中的凭据明文及编码变体
      const up = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
        label: "Isolated Persistence",
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/openai/v1`,
        apiKey: vaultSecret,
        models: [
          "safe-model-a",
          `bad-plain-${vaultVariants[0]}`,
          `bad-url-${vaultVariants[1]}`,
          `bad-b64-${vaultVariants[3]}`,
          `bad-json-${vaultVariants[6]}`,
          "safe-model-b",
        ],
        modelMetadata: [
          { id: "safe-model-a", displayName: "Safe Model A", contextWindow: 128000 },
          { id: "safe-model-b", displayName: `Bad ${vaultVariants[3]}`, maxOutputTokens: 8192 },
          { id: `bad-b64-${vaultVariants[3]}`, contextWindow: 99999 },
        ],
      });
      assert.equal(up.ok, true);
      assert.deepEqual(up.account.models, ["safe-model-a", "safe-model-b"]);
      assert.equal(up.account.modelMetadata.length, 2);
      assert.equal(up.account.modelMetadata[1].displayName, undefined);
      assert.equal(up.account.modelMetadata[1].maxOutputTokens, 8192);
      const upJson = JSON.stringify(up.account);
      for (const v of vaultVariants) {
        assert.equal(upJson.includes(v), false, `upsert 返回账号视图不得含凭据变体: ${v}`);
      }
      const rawCfgAfterUpsert = await fs.readFile(sandbox.paths.configPath(), "utf8");
      for (const v of vaultVariants) {
        assert.equal(rawCfgAfterUpsert.includes(v), false, `持久化 config.json 不得含凭据变体: ${v}`);
      }

      // 3. 账号视图（toAccountView / pcc.providers.list）防御既落盘配置中含凭据的脏模型字段
      await harness.runtime.dispose();
      const parsedCfg = JSON.parse(await fs.readFile(sandbox.paths.configPath(), "utf8"));
      const acctRec = parsedCfg.sections.providers.accounts.find((a: any) => a.accountId === up.account.accountId);
      acctRec.models.push(`legacy-url-${vaultVariants[1]}`, `legacy-b64nopad-${vaultVariants[4]}`);
      acctRec.modelMetadata.push({ id: `legacy-url-${vaultVariants[1]}`, contextWindow: 32000 });
      acctRec.modelMetadata[0].displayName = `Poisoned ${vaultVariants[6]}`;
      await fs.writeFile(sandbox.paths.configPath(), JSON.stringify(parsedCfg, null, 2), "utf8");

      harness = await createDiscoveryHarness({}, sandbox);
      const listed = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.list", {});
      assert.equal(listed.ok, true);
      const view = listed.accounts.find((a: any) => a.accountId === up.account.accountId);
      assert.deepEqual(view.models, ["safe-model-a", "safe-model-b"]);
      assert.equal(view.modelMetadata[0].displayName, undefined);
      assert.equal(view.modelMetadata[0].contextWindow, 128000);
      const viewJson = JSON.stringify(view);
      for (const v of vaultVariants) {
        assert.equal(viewJson.includes(v), false, `账号视图不得含凭据变体: ${v}`);
      }
    } finally {
      await harness.cleanup();
      await mock.close();
    }
  });

  it("TC-PQS-04B-02: DeepSeek OpenAI 扩展限制/顶层模态与 Claude capabilities 显式布尔映射（保留 false 与缺省）", async () => {
    const mock = await createMockDiscoveryUpstream((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.pathname === "/deepseek/v1/models") {
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "deepseek-chat",
                context_window: 128000,
                max_output_tokens: 8192,
                input_modalities: ["text"],
                output_modalities: ["text"],
              },
              {
                id: "deepseek-vl",
                context_window: 64000,
                max_output_tokens: 4096,
                input_modalities: ["text", "image"],
              },
              {
                id: "deepseek-reasoner",
              },
            ],
          }),
        );
        return;
      }
      if (req.pathname === "/claude/v1/models") {
        res.end(
          JSON.stringify({
            has_more: false,
            data: [
              {
                id: "claude-sonnet-4",
                display_name: "Claude Sonnet 4",
                max_input_tokens: 200000,
                max_tokens: 64000,
                context_window: 200000,
                capabilities: {
                  image_input: { supported: true },
                  thinking: { supported: false },
                },
              },
              {
                id: "claude-opus-4",
                capabilities: {
                  image_input: { supported: false },
                  thinking: { supported: true },
                },
              },
              {
                id: "claude-legacy",
              },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    const harness = await createDiscoveryHarness();
    try {
      const dsRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/deepseek/v1`,
        apiKey: "sk-ds-test-123456",
      });
      assert.equal(dsRes.ok, true);
      assert.equal(dsRes.models.length, 3);
      assert.deepEqual(dsRes.models[0], {
        id: "deepseek-chat",
        contextWindow: 128000,
        maxOutputTokens: 8192,
        capabilities: {
          inputModalities: ["text"],
          outputModalities: ["text"],
          imageInput: false,
        },
      });
      assert.equal(dsRes.models[1].capabilities.imageInput, true);
      assert.deepEqual(dsRes.models[2], { id: "deepseek-reasoner" }, "缺省字段不得推断为 false");

      const clRes = await harness.sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "anthropic_messages",
        baseUrl: `${mock.baseUrl}/claude`,
        apiKey: "sk-ant-test-123456",
      });
      assert.equal(clRes.ok, true);
      assert.equal(clRes.models.length, 3);
      assert.deepEqual(clRes.models[0], {
        id: "claude-sonnet-4",
        displayName: "Claude Sonnet 4",
        maxInputTokens: 200000,
        maxOutputTokens: 64000,
        contextWindow: 200000,
        capabilities: {
          imageInput: true,
          reasoning: false,
        },
      });
      assert.deepEqual(clRes.models[1], {
        id: "claude-opus-4",
        capabilities: {
          imageInput: false,
          reasoning: true,
        },
      });
      assert.deepEqual(clRes.models[2], { id: "claude-legacy" }, "Claude 缺少 capabilities 时必须保持缺省");
    } finally {
      await harness.cleanup();
      await mock.close();
    }
  });
});
