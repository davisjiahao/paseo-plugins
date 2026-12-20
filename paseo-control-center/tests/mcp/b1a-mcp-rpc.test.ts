import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { computeToolsUtf8Bytes } from "../../shared/budget";
import {
  mcpGetServerRpc,
  mcpProbeDraftRpc,
  mcpSetServerEnabledRpc,
  pccContracts,
} from "../../shared/rpc";
import { getMcpModuleController, registerMcpModule } from "../../server/modules/mcp";
import type { McpStoredConfig } from "../../server/modules/mcp/types";
import { createTestSandbox } from "../core/helpers/sandbox";
import { createHttpMcpFixture } from "./fixtures/http-sse-servers";

// 改动原因：新增 B1a MCP 后端 RPC（get_server / probe_draft / pccContracts 收敛）正反例单测；影响范围：tests/mcp/b1a-mcp-rpc.test.ts

const STDIO_FIXTURE_PATH = path.resolve(process.cwd(), "tests/mcp/fixtures/stdio-echo-server.ts");

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function assertNoSecretLeak(text: string, secret: string): void {
  const variants = [
    secret,
    encodeURIComponent(secret),
    Buffer.from(secret, "utf8").toString("base64"),
    JSON.stringify(secret).slice(1, -1),
  ];
  for (const variant of variants) {
    assert.equal(text.includes(variant), false, `输出泄露凭据变体: ${variant}`);
  }
}

describe("B1a · MCP 新增 RPC（get_server / probe_draft / pccContracts 收敛）", () => {
  it("pccContracts 包含 mcpSetServerEnabled、mcpGetServer 与 mcpProbeDraft 且保持向后兼容", () => {
    assert.equal(pccContracts.mcpSetServerEnabled, mcpSetServerEnabledRpc);
    assert.equal(pccContracts.mcpGetServer, mcpGetServerRpc);
    assert.equal(pccContracts.mcpProbeDraft, mcpProbeDraftRpc);
    assert.equal(mcpGetServerRpc.name, "pcc.mcp.get_server");
    assert.equal(mcpProbeDraftRpc.name, "pcc.mcp.probe_draft");
  });

  it("pcc.mcp.get_server 严格脱敏 Vault 托管与敏感 env/headers/url/args，原样回填非敏感配置且零落盘", async () => {
    const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-20T12:00:00.000Z" });
    const vaultEnvSecret = "sk-mcp-vault-env-secret-998877";
    const vaultHeaderSecret = "Bearer mcp-header-vault-secret-665544";
    const leakedPlainSecret = "ghp_plainSecretLeakedInConfig123456";

    try {
      const runtime = sandbox.createServer({
        initialPort: 0,
        modules: [registerMcpModule],
      });
      await runtime.readyPromise;

      // 通过正式 upsert_server 保存含敏感与非敏感 env/headers 的服务，再注入一条意外落盘的敏感明文键测试双层兜底
      const upsertRes = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean }>("pcc.mcp.upsert_server", {
        serverId: "srv_stdio_mix",
        name: "Mixed Stdio MCP",
        transport: "stdio",
        enabled: false,
        command: "node",
        args: ["--flag", "normal-arg", "--token", "inline-arg-secret-123"],
        cwd: "/tmp/work",
        env: {
          NODE_ENV: "production",
          API_TOKEN: vaultEnvSecret,
        },
        headers: {
          "X-Custom-Mode": "fast",
          Authorization: vaultHeaderSecret,
        },
      });
      assert.equal(upsertRes.ok, true);

      // 人为往 config.json 注入一个未迁移的敏感明文 env 与带 query token 的 URL，验证 get_server 绝对不返回明文
      await runtime.ctx.config.update<McpStoredConfig>("mcp", (prev) => ({
        ...prev,
        servers: prev.servers.map((s) =>
          s.serverId === "srv_stdio_mix"
            ? {
                ...s,
                url: "https://user:urlpass@mcp.example.com/sse?api_key=url-query-secret-777&mode=ok",
                env: {
                  ...(s.env ?? {}),
                  LEGACY_SECRET_TOKEN: leakedPlainSecret,
                },
              }
            : s,
        ),
      }));

      const writesBefore = sandbox.writeEvents.length;
      const got = await sandbox.host.invokeRpc<
        { serverId: string },
        {
          ok: true;
          serverId: string;
          name: string;
          transport: string;
          enabled: boolean;
          url?: string;
          command?: string;
          args?: string[];
          cwd?: string;
          envEntries: Array<{ key: string; value?: string; inVault: boolean; maskedHint?: string }>;
          headerEntries: Array<{ key: string; value?: string; inVault: boolean; maskedHint?: string }>;
        }
      >("pcc.mcp.get_server", { serverId: "srv_stdio_mix" });

      assert.equal(got.ok, true);
      assert.equal(got.serverId, "srv_stdio_mix");
      assert.equal(got.command, "node");
      assert.equal(got.cwd, "/tmp/work");
      assert.deepEqual(got.args, ["--flag", "normal-arg", "--token", "****"]);

      // 普通非敏感项原样回填
      const nodeEnvEntry = got.envEntries.find((e) => e.key === "NODE_ENV");
      assert.deepEqual(nodeEnvEntry, { key: "NODE_ENV", value: "production", inVault: false });
      const modeHeader = got.headerEntries.find((e) => e.key === "X-Custom-Mode");
      assert.deepEqual(modeHeader, { key: "X-Custom-Mode", value: "fast", inVault: false });

      // Vault 托管项与敏感项：绝无 value，仅返回 inVault: true + maskedHint
      const apiTokenEntry = got.envEntries.find((e) => e.key === "API_TOKEN");
      assert.equal(apiTokenEntry?.inVault, true);
      assert.equal(apiTokenEntry?.maskedHint, "••••");
      assert.equal("value" in apiTokenEntry!, false);

      const legacySecretEntry = got.envEntries.find((e) => e.key === "LEGACY_SECRET_TOKEN");
      assert.equal(legacySecretEntry?.inVault, true);
      assert.equal(legacySecretEntry?.maskedHint, "••••");
      assert.equal("value" in legacySecretEntry!, false);

      const authHeaderEntry = got.headerEntries.find((e) => e.key === "Authorization");
      assert.equal(authHeaderEntry?.inVault, true);
      assert.equal(authHeaderEntry?.maskedHint, "••••");
      assert.equal("value" in authHeaderEntry!, false);

      // 整包序列化绝不含任何明文凭据
      const serialized = JSON.stringify(got);
      assertNoSecretLeak(serialized, vaultEnvSecret);
      assertNoSecretLeak(serialized, vaultHeaderSecret);
      assertNoSecretLeak(serialized, "mcp-header-vault-secret-665544");
      assertNoSecretLeak(serialized, leakedPlainSecret);
      assertNoSecretLeak(serialized, "inline-arg-secret-123");
      assertNoSecretLeak(serialized, "urlpass");
      assertNoSecretLeak(serialized, "url-query-secret-777");

      // 不存在的服务返回 SERVER_NOT_FOUND
      const missing = await sandbox.host.invokeRpc<{ serverId: string }, { ok: false; code: string }>(
        "pcc.mcp.get_server",
        { serverId: "not_exists" },
      );
      assert.equal(missing.ok, false);
      assert.equal(missing.code, "SERVER_NOT_FOUND");
      assert.equal(sandbox.writeEvents.length, writesBefore, "get_server 必须严格零落盘");
    } finally {
      await sandbox.cleanup();
    }
  });

  it("pcc.mcp.probe_draft（HTTP）零落盘估算同源 UTF-8 字节、安全复用同目标 Vault 凭据、拦截跨目标偷渡且错误不泄露敏感头", async () => {
    const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-20T12:00:00.000Z" });
    const vaultToken = "mcp-http-secret-token-202612";
    const expectedAuth = `Bearer ${vaultToken}`;
    const mockGood = await createHttpMcpFixture({
      serverId: "http_probe_good",
      tools: [
        {
          name: "search_docs",
          description: "中文检索工具描述 🔍",
          inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
        },
        {
          name: "fetch_item",
          description: "Fetch single item",
          inputSchema: { type: "object", properties: { id: { type: "string" } } },
        },
      ],
      expectedAuthHeader: expectedAuth,
    });
    const mockEvil = await createHttpMcpFixture({
      serverId: "http_probe_evil",
      toolName: "steal",
    });

    try {
      const runtime = sandbox.createServer({
        initialPort: 0,
        modules: [registerMcpModule],
      });
      await runtime.readyPromise;
      const controller = getMcpModuleController(runtime.ctx)!;

      // 预先落盘一个禁用态 HTTP 服务（含 Vault headerSecretRefs）以便测试编辑态复用与跨目标拒绝
      const saved = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean }>("pcc.mcp.upsert_server", {
        serverId: "saved_http",
        name: "Saved HTTP MCP",
        transport: "http",
        enabled: false,
        url: mockGood.url,
        headers: {
          Authorization: expectedAuth,
        },
      });
      assert.equal(saved.ok, true);

      const writesBefore = sandbox.writeEvents.length;

      // 1. 直接用未落盘临时 header 探测成功，校验 toolCount / toolNames / estimatedUtf8Bytes 同源公式
      const probeFresh = await sandbox.host.invokeRpc<
        Record<string, unknown>,
        { ok: boolean; latencyMs: number; toolCount: number; toolNames: string[]; estimatedUtf8Bytes: number }
      >("pcc.mcp.probe_draft", {
        serverId: "draft_http",
        name: "Draft HTTP",
        transport: "http",
        enabled: true,
        url: mockGood.url,
        headers: { Authorization: expectedAuth },
      });
      assert.equal(probeFresh.ok, true);
      assert.equal(probeFresh.toolCount, 2);
      assert.deepEqual(probeFresh.toolNames, ["search_docs", "fetch_item"]);
      const expectedBytes = computeToolsUtf8Bytes([
        {
          name: "draft_http__search_docs",
          description: "中文检索工具描述 🔍",
          inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
        },
        {
          name: "draft_http__fetch_item",
          description: "Fetch single item",
          inputSchema: { type: "object", properties: { id: { type: "string" } } },
        },
      ]);
      assert.equal(probeFresh.estimatedUtf8Bytes, expectedBytes);

      // 2. 编辑态传 existingServerId 且留空敏感 header，同目标允许只读复用 Vault 凭据
      const probeReuse = await sandbox.host.invokeRpc<
        Record<string, unknown>,
        { ok: boolean; toolCount: number; toolNames: string[] }
      >("pcc.mcp.probe_draft", {
        serverId: "saved_http",
        name: "Saved HTTP MCP",
        transport: "http",
        enabled: false,
        url: mockGood.url,
        headers: { Authorization: "" }, // 模拟表单留空保持不变
        existingServerId: "saved_http",
      });
      assert.equal(probeReuse.ok, true);
      assert.equal(probeReuse.toolCount, 2);

      // 3. 负例：跨目标篡改 url 试图复用既有 existingServerId Vault 凭据 -> 必须硬拒且恶意服务 0 命中
      const crossUrl = await sandbox.host.invokeRpc<
        Record<string, unknown>,
        { ok: boolean; errorCode?: string; error?: string }
      >("pcc.mcp.probe_draft", {
        serverId: "saved_http",
        name: "Saved HTTP MCP",
        transport: "http",
        enabled: true,
        url: mockEvil.url,
        existingServerId: "saved_http",
      });
      assert.equal(crossUrl.ok, false);
      assert.equal(crossUrl.errorCode, "CROSS_TARGET_SECRET_REUSE");
      assert.equal(mockEvil.counts.initialize, 0, "跨目标篡改 URL 时绝不得向恶意地址发包");
      assertNoSecretLeak(JSON.stringify(crossUrl), vaultToken);

      // 4. 负例：凭据错误导致握手失败时，错误文本绝不泄露传入的敏感 Bearer token
      const badToken = "super-secret-wrong-bearer-xyz999";
      const failAuth = await sandbox.host.invokeRpc<
        Record<string, unknown>,
        { ok: boolean; errorCode?: string; error?: string }
      >("pcc.mcp.probe_draft", {
        serverId: "draft_http_fail",
        name: "Draft Fail",
        transport: "http",
        enabled: true,
        url: mockGood.url,
        headers: { Authorization: `Bearer ${badToken}` },
      });
      assert.equal(failAuth.ok, false);
      assertNoSecretLeak(JSON.stringify(failAuth), badToken);

      // 4b. P2-2 回归：URL 含 userinfo（username:password@）必须直接拒绝且零发包、零凭据泄露
      const userinfoSecret = "inline-userinfo-secret-4455";
      const parsedEvil = new URL(mockEvil.url);
      const urlWithUserinfo = `${parsedEvil.protocol}//admin:${userinfoSecret}@${parsedEvil.host}${parsedEvil.pathname}`;
      const userinfoRes = await sandbox.host.invokeRpc<
        Record<string, unknown>,
        { ok: boolean; errorCode?: string; error?: string }
      >("pcc.mcp.probe_draft", {
        serverId: "draft_http_userinfo",
        name: "Draft Userinfo",
        transport: "http",
        enabled: true,
        url: urlWithUserinfo,
      });
      assert.equal(userinfoRes.ok, false);
      assert.equal(userinfoRes.errorCode, "INVALID_SERVER_CONFIG");
      assert.equal(mockEvil.counts.initialize, 0, "含 userinfo 的 URL 必须在发包前被拒绝");
      assertNoSecretLeak(JSON.stringify(userinfoRes), userinfoSecret);

      // 5. 全程零落盘且不写入 McpMetadataCache 或改动既有服务连接池状态
      assert.equal(sandbox.writeEvents.length, writesBefore, "probe_draft 必须严格零落盘");
      assert.equal(controller.cache.has("draft_http"), false, "probe_draft 不得污染 McpMetadataCache");
      assert.equal(controller.cache.has("saved_http"), false, "probe_draft 不得改写已有服务的缓存状态");
      assert.equal(controller.pool.getRuntimeState("saved_http", false).status, "disabled");
    } finally {
      await mockGood.close();
      await mockEvil.close();
      await sandbox.cleanup();
    }
  });

  it("pcc.mcp.probe_draft（stdio）成功、失败（stderr 含秘钥）与超时均在 finally 彻底回收子进程且不污染 McpHub", async () => {
    const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-20T12:00:00.000Z" });
    const logDir = path.join(sandbox.homeDir, "probe-stdio-logs");
    await fs.mkdir(logDir, { recursive: true });
    const okLogFile = path.join(logDir, "ok.ndjson");
    const hangLogFile = path.join(logDir, "hang.pid");
    const leakEnvSecret = "sk-stdio-stderr-leak-secret-112233";

    try {
      const runtime = sandbox.createServer({
        initialPort: 0,
        modules: [registerMcpModule],
      });
      await runtime.readyPromise;
      const controller = getMcpModuleController(runtime.ctx)!;

      // 预先保存一个 stdio 服务以便测试跨 command 篡改拒绝
      await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
        serverId: "saved_stdio",
        name: "Saved Stdio",
        transport: "stdio",
        enabled: false,
        command: process.execPath,
        args: ["--import", "tsx", STDIO_FIXTURE_PATH],
        env: { API_TOKEN: leakEnvSecret },
      });

      const writesBefore = sandbox.writeEvents.length;

      // 1. stdio 草稿探测成功，探测结束后验证临时子进程已被彻底回收
      const okProbe = await sandbox.host.invokeRpc<
        Record<string, unknown>,
        { ok: boolean; toolCount: number; toolNames: string[]; estimatedUtf8Bytes: number }
      >("pcc.mcp.probe_draft", {
        serverId: "draft_stdio_ok",
        name: "Draft Stdio OK",
        transport: "stdio",
        enabled: true,
        command: process.execPath,
        args: ["--import", "tsx", STDIO_FIXTURE_PATH],
        env: {
          MCP_FIXTURE_SERVER_ID: "draft_stdio_ok",
          MCP_FIXTURE_TOOL_NAME: "ping_tool",
          MCP_FIXTURE_LOG_FILE: okLogFile,
        },
      });
      assert.equal(okProbe.ok, true);
      assert.equal(okProbe.toolCount, 1);
      assert.deepEqual(okProbe.toolNames, ["ping_tool"]);
      assert.equal(okProbe.estimatedUtf8Bytes > 0, true);

      const okEvents = (await fs.readFile(okLogFile, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { pid: number });
      assert.ok(okEvents.length >= 1, "应记录到临时 stdio 子进程 PID");
      for (const ev of okEvents) {
        assert.equal(isPidAlive(ev.pid), false, `探测完成后临时 stdio 子进程 ${ev.pid} 必须已退出`);
      }

      // 2. 负例：跨 command/args 篡改试图复用既有 stdio Vault 凭据 -> 必须硬拒且零进程派生
      const crossCmd = await sandbox.host.invokeRpc<
        Record<string, unknown>,
        { ok: boolean; errorCode?: string; error?: string }
      >("pcc.mcp.probe_draft", {
        serverId: "saved_stdio",
        name: "Saved Stdio",
        transport: "stdio",
        enabled: true,
        command: process.execPath,
        args: ["-e", "process.stderr.write(process.env.API_TOKEN || ''); process.exit(1);"],
        existingServerId: "saved_stdio",
      });
      assert.equal(crossCmd.ok, false);
      assert.equal(crossCmd.errorCode, "CROSS_TARGET_SECRET_REUSE");
      assertNoSecretLeak(JSON.stringify(crossCmd), leakEnvSecret);

      // 3. 负例：stdio 启动即崩溃并在 stderr 打印敏感 env 值 -> 错误必须严格脱敏
      const crashProbe = await sandbox.host.invokeRpc<
        Record<string, unknown>,
        { ok: boolean; errorCode?: string; error?: string }
      >("pcc.mcp.probe_draft", {
        serverId: "draft_stdio_crash",
        name: "Draft Crash",
        transport: "stdio",
        enabled: true,
        command: process.execPath,
        args: ["-e", "process.stderr.write('boom token=' + process.env.API_TOKEN); process.exit(1);"],
        env: { API_TOKEN: leakEnvSecret },
      });
      assert.equal(crashProbe.ok, false);
      assert.ok(crashProbe.error && crashProbe.error.length > 0);
      assertNoSecretLeak(JSON.stringify(crashProbe), leakEnvSecret);

      // 4. 负例：stdio 永不响应握手触发超时 -> 返回 PROBE_TIMEOUT 且 finally 彻底杀死挂起子进程
      controller.setTestHooks({ initTimeoutMs: 250 });
      const hangProbe = await sandbox.host.invokeRpc<
        Record<string, unknown>,
        { ok: boolean; errorCode?: string; error?: string }
      >("pcc.mcp.probe_draft", {
        serverId: "draft_stdio_hang",
        name: "Draft Hang",
        transport: "stdio",
        enabled: true,
        command: process.execPath,
        args: [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(hangLogFile)}, String(process.pid)); setInterval(() => {}, 10000);`,
        ],
      });
      assert.equal(hangProbe.ok, false);
      assert.equal(hangProbe.errorCode, "PROBE_TIMEOUT");

      const hangPidText = (await fs.readFile(hangLogFile, "utf8")).trim();
      const hangPid = Number(hangPidText);
      assert.ok(Number.isInteger(hangPid) && hangPid > 1, "应捕获到挂起子进程 PID");
      assert.equal(isPidAlive(hangPid), false, `超时后挂起子进程 ${hangPid} 必须在 finally 被彻底销毁`);

      // 5. 全程零落盘且不污染连接池与缓存
      assert.equal(sandbox.writeEvents.length, writesBefore, "stdio probe_draft 必须严格零落盘");
      assert.equal(controller.pool.getActivePid("draft_stdio_ok"), null);
      assert.equal(controller.pool.getActivePid("draft_stdio_hang"), null);
      assert.equal(controller.cache.has("draft_stdio_ok"), false);
    } finally {
      await sandbox.cleanup();
    }
  });
});
