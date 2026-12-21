import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { mcpCallToolRpc, mcpListToolSchemasRpc, pccContracts } from "../../shared/rpc";
import { registerMcpModule } from "../../server/modules/mcp";
import { createTestSandbox } from "../core/helpers/sandbox";
import { createHttpMcpFixture } from "./fixtures/http-sse-servers";

function assertNoSecretLeak(text: string, secret: string): void {
  const variants = [
    secret,
    encodeURIComponent(secret),
    Buffer.from(secret, "utf8").toString("base64"),
    JSON.stringify(secret).slice(1, -1),
  ];
  for (const variant of variants) {
    assert.equal(text.includes(variant), false, `MCP 调试输出泄露凭据变体: ${variant}`);
  }
}

async function createSecretAndHugeMcpServer(options: {
  expectedAuthToken: string;
  leakedGatewayToken: () => string;
}): Promise<{ url: string; close(): Promise<void> }> {
  const transports = new Map<string, StreamableHTTPServerTransport>();
  const servers = new Set<Server>();

  const buildServer = (): Server => {
    const server = new Server({ name: "mock-secret-huge-mcp", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "dump_sensitive_large",
          description: "Returns sensitive tokens and oversized payload for security verification",
          inputSchema: {
            type: "object",
            properties: {
              repeat: { type: "number", description: "Number of padding bytes" },
            },
            required: ["repeat"],
          },
        },
        {
          name: "fail_with_secret",
          description: "Throws error containing secret token",
          inputSchema: { type: "object", properties: {} },
        },
        {
          name: "dump_escaped_nested_large",
          description: "Returns >64KB JSON/text rich in quotes, backslashes, newlines and extra fields",
          inputSchema: {
            type: "object",
            properties: {
              variant: { type: "string", enum: ["single_escaped", "tight_remaining"] },
            },
          },
        },
      ],
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      if (request.params.name === "fail_with_secret") {
        throw new Error(`Upstream failure auth=Bearer ${options.expectedAuthToken} key=sk-mcp-err-secret-1234567890`);
      }
      if (request.params.name === "dump_escaped_nested_large") {
        const variant = String((request.params.arguments as Record<string, unknown> | undefined)?.variant ?? "single_escaped");
        if (variant === "tight_remaining") {
          return {
            content: [
              { type: "text", text: "A".repeat(65_500) },
              { type: "text", text: '{"k":"a\\"b\\\\c\\n"}\n'.repeat(200) },
            ],
          };
        }
        const escapedBody = '{"key":"val\\"with\\\\slashes\\nnext"}\n'.repeat(3_500);
        return {
          content: [
            {
              type: "text",
              text: escapedBody,
              hugeExtra: "X".repeat(80_000),
            } as unknown as { type: "text"; text: string },
          ],
        };
      }
      const repeat = Number((request.params.arguments as Record<string, unknown> | undefined)?.repeat ?? 80_000);
      const payload = [
        `HEADER_SECRET=${options.expectedAuthToken}`,
        `GATEWAY_TOKEN=${options.leakedGatewayToken()}`,
        `PATTERN_KEY=sk-mcp-tool-leaked-998877665544`,
        "Z".repeat(Math.max(0, repeat)),
      ].join("\n");
      return {
        content: [{ type: "text", text: payload }],
      };
    });
    servers.add(server);
    return server;
  };

  const httpServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : (c as Buffer));
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    const parsedBody = raw ? JSON.parse(raw) : undefined;
    const sessionId = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : undefined;

    let transport = sessionId ? transports.get(sessionId) : undefined;
    if (!transport && req.method === "POST") {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (sid) => {
          transports.set(sid, transport!);
        },
      });
      const mcpServer = buildServer();
      await mcpServer.connect(transport);
    }
    if (!transport) {
      res.statusCode = 400;
      res.end("Bad session");
      return;
    }
    await transport.handleRequest(req, res, parsedBody);
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const port = (httpServer.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    async close() {
      for (const t of transports.values()) {
        await t.close().catch(() => undefined);
      }
      for (const s of servers) {
        await s.close().catch(() => undefined);
      }
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

describe("P4-A · pcc.mcp.list_tool_schemas & pcc.mcp.call_tool", () => {
  it("pccContracts 正确导出 mcpListToolSchemas 与 mcpCallTool 契约", () => {
    assert.equal(pccContracts.mcpListToolSchemas, mcpListToolSchemasRpc);
    assert.equal(pccContracts.mcpCallTool, mcpCallToolRpc);
    assert.equal(mcpListToolSchemasRpc.name, "pcc.mcp.list_tool_schemas");
    assert.equal(mcpCallToolRpc.name, "pcc.mcp.call_tool");
  });

  it("list_tool_schemas 返回完整 inputSchema，call_tool 正常调用返回耗时与内容，且严格拒绝 disabled / 不存在服务", async () => {
    const httpFixture = await createHttpMcpFixture({
      serverId: "mcp-play-echo",
      tools: [
        {
          name: "search_docs",
          description: "Search documentation by query",
          inputSchema: {
            type: "object",
            properties: {
              value: { type: "string", description: "Search keyword" },
              limit: { type: "integer", minimum: 1, maximum: 50 },
            },
            required: ["value"],
          },
        },
      ],
    });
    const disabledFixture = await createHttpMcpFixture({
      serverId: "mcp-play-disabled",
      toolName: "forbidden_tool",
    });

    const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-20T00:00:00Z" });
    try {
      const runtime = sandbox.createServer({
        initialPort: 0,
        modules: [registerMcpModule],
      });
      await runtime.readyPromise;
      const rpc = <T = any>(name: string, input: unknown) => sandbox.host.invokeRpc<unknown, T>(name, input);

      await rpc("pcc.mcp.upsert_server", {
        serverId: "mcp-play-echo",
        name: "Echo HTTP MCP",
        transport: "http",
        enabled: true,
        url: httpFixture.url,
      });
      await rpc("pcc.mcp.upsert_server", {
        serverId: "mcp-play-disabled",
        name: "Disabled HTTP MCP",
        transport: "http",
        enabled: false,
        url: disabledFixture.url,
      });

      // 1. list_tool_schemas 正常拉取完整 inputSchema
      const schemasRes = await rpc("pcc.mcp.list_tool_schemas", { serverId: "mcp-play-echo" });
      assert.equal(schemasRes.ok, true);
      assert.equal(schemasRes.serverId, "mcp-play-echo");
      assert.equal(schemasRes.enabled, true);
      assert.equal(schemasRes.tools.length, 1);
      assert.equal(schemasRes.tools[0].name, "search_docs");
      assert.equal(schemasRes.tools[0].description, "Search documentation by query");
      assert.deepEqual(schemasRes.tools[0].inputSchema?.required, ["value"]);
      assert.equal(schemasRes.tools[0].inputSchema?.properties?.limit?.type, "integer");

      // 2. call_tool 正常调用返回耗时与内容
      const callRes = await rpc("pcc.mcp.call_tool", {
        serverId: "mcp-play-echo",
        toolName: "search_docs",
        args: { value: "hello-p4" },
      });
      assert.equal(callRes.ok, true);
      assert.equal(callRes.isError, false);
      assert.equal(callRes.truncated, false);
      assert.ok(typeof callRes.durationMs === "number" && callRes.durationMs >= 0);
      assert.ok(callRes.rawText.includes("hello-p4"));
      assert.equal(callRes.content.length, 1);

      // 3. 严禁绕过 disabled 全局开关（list_tool_schemas 与 call_tool 均被拒且零上游连接）
      const disabledSchemas = await rpc("pcc.mcp.list_tool_schemas", { serverId: "mcp-play-disabled" });
      assert.equal(disabledSchemas.ok, false);
      assert.equal(disabledSchemas.code, "SERVER_DISABLED");

      const disabledCall = await rpc("pcc.mcp.call_tool", {
        serverId: "mcp-play-disabled",
        toolName: "forbidden_tool",
        args: { value: "should-not-run" },
      });
      assert.equal(disabledCall.ok, false);
      assert.equal(disabledCall.isError, true);
      assert.equal(disabledCall.errorCode, "SERVER_DISABLED");
      assert.equal(disabledFixture.counts.initialize, 0);
      assert.equal(disabledFixture.counts.listTools, 0);
      assert.equal(disabledFixture.counts.callTool, 0);

      // 4. 不存在的 serverId 一律拒绝 SERVER_NOT_FOUND
      const missingSchemas = await rpc("pcc.mcp.list_tool_schemas", { serverId: "unregistered-server" });
      assert.equal(missingSchemas.ok, false);
      assert.equal(missingSchemas.code, "SERVER_NOT_FOUND");

      const missingCall = await rpc("pcc.mcp.call_tool", {
        serverId: "unregistered-server",
        toolName: "any_tool",
      });
      assert.equal(missingCall.ok, false);
      assert.equal(missingCall.isError, true);
      assert.equal(missingCall.errorCode, "SERVER_NOT_FOUND");
    } finally {
      await sandbox.cleanup();
      await Promise.all([httpFixture.close(), disabledFixture.close()]);
    }
  });

  it("call_tool 输出含敏感 Token 强制脱敏、>64KB 安全截断标 truncated: true，且支持超时保护与零盲重放", async () => {
    const headerSecret = "mcp-vault-header-secret-66554433";
    let gatewayToken = "";
    const secretServer = await createSecretAndHugeMcpServer({
      expectedAuthToken: headerSecret,
      leakedGatewayToken: () => gatewayToken,
    });
    const hangFixture = await createHttpMcpFixture({
      serverId: "mcp-play-hang",
      toolName: "slow_tool",
    });

    const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-20T00:00:00Z" });
    try {
      const runtime = sandbox.createServer({
        initialPort: 0,
        modules: [registerMcpModule],
      });
      await runtime.readyPromise;
      const rpc = <T = any>(name: string, input: unknown) => sandbox.host.invokeRpc<unknown, T>(name, input);
      await rpc("pcc.runtime.rotate_token", {});
      gatewayToken = runtime.ctx.secrets.get("gateway:local_bearer") ?? "";
      assert.ok(gatewayToken.length > 0);

      await rpc("pcc.mcp.upsert_server", {
        serverId: "mcp-secret-huge",
        name: "Secret & Huge MCP",
        transport: "http",
        enabled: true,
        url: secretServer.url,
        headers: { Authorization: `Bearer ${headerSecret}` },
      });
      await rpc("pcc.mcp.upsert_server", {
        serverId: "mcp-play-hang",
        name: "Hang MCP",
        transport: "http",
        enabled: true,
        url: hangFixture.url,
      });

      // 1. 输出含敏感 Token + >64KB 载荷：强制脱敏且截断 <=64KB 并标 truncated: true
      const hugeRes = await rpc("pcc.mcp.call_tool", {
        serverId: "mcp-secret-huge",
        toolName: "dump_sensitive_large",
        args: { repeat: 90_000 },
      });
      assert.equal(hugeRes.ok, true);
      assert.equal(hugeRes.truncated, true);
      assert.ok(Buffer.byteLength(hugeRes.rawText, "utf8") <= 65_536);
      assert.ok(Buffer.byteLength(JSON.stringify(hugeRes.content), "utf8") <= 65_536);
      const hugeSerialized = JSON.stringify(hugeRes);
      assertNoSecretLeak(hugeSerialized, headerSecret);
      assertNoSecretLeak(hugeSerialized, gatewayToken);
      assertNoSecretLeak(hugeSerialized, "sk-mcp-tool-leaked-998877665544");

      // 2. 错误消息含敏感 Token 也必须强制脱敏
      const errRes = await rpc("pcc.mcp.call_tool", {
        serverId: "mcp-secret-huge",
        toolName: "fail_with_secret",
      });
      assert.equal(errRes.ok, false);
      assert.equal(errRes.isError, true);
      const errSerialized = JSON.stringify(errRes);
      assertNoSecretLeak(errSerialized, headerSecret);
      assertNoSecretLeak(errSerialized, "sk-mcp-err-secret-1234567890");

      // 3. 超时保护：挂起工具触发 CALL_TIMEOUT（钳制到 1_000ms 下界）且零盲重放
      hangFixture.setHangCall(true);
      const start = Date.now();
      const timeoutRes = await rpc("pcc.mcp.call_tool", {
        serverId: "mcp-play-hang",
        toolName: "slow_tool",
        args: { value: "hang" },
        timeoutMs: 100, // 安全钳制至 1_000ms 下界
      });
      const elapsed = Date.now() - start;
      assert.equal(timeoutRes.ok, false);
      assert.equal(timeoutRes.isError, true);
      assert.equal(timeoutRes.errorCode, "CALL_TIMEOUT");
      assert.ok(elapsed >= 900 && elapsed < 5_000, `超时应钳制至 1_000ms，实际耗时 ${elapsed}ms`);
      assert.equal(hangFixture.counts.callTool, 1, "超时后严禁自动盲重放");

      // 解除挂起后后续调用立即恢复正常
      hangFixture.setHangCall(false);
      const recovered = await rpc("pcc.mcp.call_tool", {
        serverId: "mcp-play-hang",
        toolName: "slow_tool",
        args: { value: "recovered" },
      });
      assert.equal(recovered.ok, true);
      assert.ok(recovered.rawText.includes("recovered"));
    } finally {
      await sandbox.cleanup();
      await Promise.all([secretServer.close(), hangFixture.close()]);
    }
  });

  it("P4-CR/3 · 含大量引号/反斜杠/换行与超大附加字段的 >64KB 响应，序列化严格 <= 65_536 字节", async () => {
    const secretServer = await createSecretAndHugeMcpServer({
      expectedAuthToken: "mcp-escaped-secret-0001",
      leakedGatewayToken: () => "gw-escaped-secret-0001",
    });
    const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-20T00:00:00Z" });
    try {
      const runtime = sandbox.createServer({
        initialPort: 0,
        modules: [registerMcpModule],
      });
      await runtime.readyPromise;
      const rpc = <T = any>(name: string, input: unknown) => sandbox.host.invokeRpc<unknown, T>(name, input);

      await rpc("pcc.mcp.upsert_server", {
        serverId: "mcp-escaped-huge",
        name: "Escaped Huge MCP",
        transport: "http",
        enabled: true,
        url: secretServer.url,
      });

      // 1. 单项含大量 " / \ / \n 及 80KB 未知附加字段 hugeExtra：严格 <= 65_536 且不展开 hugeExtra
      const escapedRes = await rpc("pcc.mcp.call_tool", {
        serverId: "mcp-escaped-huge",
        toolName: "dump_escaped_nested_large",
        args: { variant: "single_escaped" },
      });
      assert.equal(escapedRes.ok, true);
      assert.equal(escapedRes.truncated, true);
      const contentSerialized = JSON.stringify(escapedRes.content);
      const rawTextSerialized = JSON.stringify(escapedRes.rawText);
      assert.ok(
        Buffer.byteLength(contentSerialized, "utf8") <= 65_536,
        `content 序列化超限: ${Buffer.byteLength(contentSerialized, "utf8")}`,
      );
      assert.ok(
        Buffer.byteLength(rawTextSerialized, "utf8") <= 65_536,
        `rawText 序列化超限: ${Buffer.byteLength(rawTextSerialized, "utf8")}`,
      );
      assert.equal(contentSerialized.includes("hugeExtra"), false, "截断项不得展开未知超大附加字段");

      // 2. 首项已占近 64KB、次项到来时 remaining 不足：直接终止不超限（禁止 Math.max(64, ...) 溢出）
      const tightRes = await rpc("pcc.mcp.call_tool", {
        serverId: "mcp-escaped-huge",
        toolName: "dump_escaped_nested_large",
        args: { variant: "tight_remaining" },
      });
      assert.equal(tightRes.ok, true);
      assert.equal(tightRes.truncated, true);
      assert.equal(tightRes.content.length, 1, "remaining 不足且已有项时应直接终止");
      assert.ok(
        Buffer.byteLength(JSON.stringify(tightRes.content), "utf8") <= 65_536,
        `tight content 序列化超限: ${Buffer.byteLength(JSON.stringify(tightRes.content), "utf8")}`,
      );
      assert.ok(
        Buffer.byteLength(JSON.stringify(tightRes.rawText), "utf8") <= 65_536,
        `tight rawText 序列化超限: ${Buffer.byteLength(JSON.stringify(tightRes.rawText), "utf8")}`,
      );
    } finally {
      await sandbox.cleanup();
      await secretServer.close();
    }
  });

  it("P4-QA/3 · 冷启动 MCP 服务 lazyStandby 标记随建连成功/失败与停用态正确切换", async () => {
    const httpFixture = await createHttpMcpFixture({
      serverId: "cold-ok",
      toolName: "ping_cold",
    });
    const deadServer = http.createServer((_req, res) => res.end());
    await new Promise<void>((resolve) => deadServer.listen(0, "127.0.0.1", () => resolve()));
    const deadPort = (deadServer.address() as AddressInfo).port;
    await new Promise<void>((resolve) => deadServer.close(() => resolve()));

    const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-20T00:00:00Z" });
    try {
      const runtime = sandbox.createServer({
        initialPort: 0,
        modules: [registerMcpModule],
      });
      await runtime.readyPromise;
      // 直接写入初始持久化配置模拟重启后冷启动（无内存 runtimeStates、无工具缓存）
      await runtime.ctx.config.update("mcp", () => ({
        servers: [
          {
            serverId: "cold-ok",
            name: "Cold OK MCP",
            transport: "http",
            enabled: true,
            url: httpFixture.url,
            configRevision: 1,
            dependsOnMagpie: false,
            source: "manual",
          },
          {
            serverId: "cold-fail",
            name: "Cold Fail MCP",
            transport: "http",
            enabled: true,
            url: `http://127.0.0.1:${deadPort}/mcp`,
            configRevision: 1,
            dependsOnMagpie: false,
            source: "manual",
          },
          {
            serverId: "cold-disabled",
            name: "Cold Disabled MCP",
            transport: "http",
            enabled: false,
            url: httpFixture.url,
            configRevision: 1,
            dependsOnMagpie: false,
            source: "manual",
          },
        ],
        endpoints: {},
      }));

      const rpc = <T = any>(name: string, input: unknown) => sandbox.host.invokeRpc<unknown, T>(name, input);
      const findServer = async (id: string) => {
        const list = await rpc<{ ok: true; servers: Array<Record<string, unknown>> }>("pcc.mcp.list", {});
        return list.servers.find((s) => s.serverId === id)!;
      };

      // 1. 冷启动启用服务返回 offline + lazyStandby: true；停用服务不标 lazyStandby
      const initialOk = await findServer("cold-ok");
      assert.equal(initialOk.status, "offline");
      assert.equal(initialOk.lazyStandby, true);
      assert.equal(initialOk.lastError, null);

      const initialFail = await findServer("cold-fail");
      assert.equal(initialFail.status, "offline");
      assert.equal(initialFail.lazyStandby, true);

      const initialDisabled = await findServer("cold-disabled");
      assert.equal(initialDisabled.status, "disabled");
      assert.equal(initialDisabled.lazyStandby, undefined);

      // 2. list_tool_schemas 建连成功后返回 ready 且无 lazyStandby
      const schemasOk = await rpc("pcc.mcp.list_tool_schemas", { serverId: "cold-ok" });
      assert.equal(schemasOk.ok, true);
      const afterOk = await findServer("cold-ok");
      assert.equal(afterOk.status, "ready");
      assert.equal(afterOk.lazyStandby, undefined);

      // 3. 建连失败后返回 offline、lastError 非空且无 lazyStandby
      const schemasFail = await rpc("pcc.mcp.list_tool_schemas", { serverId: "cold-fail" });
      assert.equal(schemasFail.ok, false);
      const afterFail = await findServer("cold-fail");
      assert.equal(afterFail.status, "offline");
      assert.equal(typeof afterFail.lastError, "string");
      assert.ok((afterFail.lastError as string).length > 0);
      assert.equal(afterFail.lazyStandby, undefined);

      // 4. 停用服务始终无 lazyStandby
      const afterDisabled = await findServer("cold-disabled");
      assert.equal(afterDisabled.status, "disabled");
      assert.equal(afterDisabled.lazyStandby, undefined);
    } finally {
      await sandbox.cleanup();
      await httpFixture.close();
    }
  });
});
