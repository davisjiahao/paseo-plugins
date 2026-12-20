import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { computeToolsUtf8Bytes } from "../../shared/budget";
import {
  buildMcpSubmitPayload,
  createKvRowKeyGenerator,
  draftFromGetServerResponse,
} from "../../client/tabs/mcp/mcp-server-form-helpers";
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

  it("P3 · pcc.mcp.upsert_server 编辑态安全保留同目标 Vault 凭据、删行释放旧凭据、跨目标改 URL/命令硬拒 CROSS_TARGET_SECRET_REUSE", async () => {
    const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-20T12:00:00.000Z" });
    const headerSecretA = "Bearer mcp-preserve-header-secret-A111";
    const headerSecretB = "Bearer mcp-preserve-header-secret-B222";
    const envSecretStdio = "sk-preserve-stdio-secret-C333";

    try {
      const runtime = sandbox.createServer({
        initialPort: 0,
        modules: [registerMcpModule],
      });
      await runtime.readyPromise;

      // 1. 初始保存 HTTP 服务（含两条敏感请求头进入 Vault）
      const createHttp = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean }>("pcc.mcp.upsert_server", {
        serverId: "vault_http_srv",
        name: "Vault HTTP Original",
        transport: "http",
        enabled: false,
        url: "https://mcp.example.com/v1",
        headers: {
          Authorization: headerSecretA,
          "X-Api-Key": headerSecretB,
          "X-Region": "cn",
        },
      });
      assert.equal(createHttp.ok, true);

      const storedBefore = runtime.ctx.config.read<McpStoredConfig>("mcp")!.servers.find((s) => s.serverId === "vault_http_srv")!;
      const authRefBefore = storedBefore.headerSecretRefs?.Authorization;
      const apiKeyRefBefore = storedBefore.headerSecretRefs?.["X-Api-Key"];
      assert.ok(authRefBefore && apiKeyRefBefore, "两条敏感头必须已落盘 Vault 引用");
      assert.equal(runtime.ctx.secrets.get(authRefBefore), headerSecretA);
      assert.equal(runtime.ctx.secrets.get(apiKeyRefBefore), headerSecretB);

      // 2. 同目标改名 + 仅保留 Authorization，模拟用户主动删除 X-Api-Key 行 -> Authorization 保留且 Vault 未误删，X-Api-Key 被移除且旧 Vault 项被释放
      const editKeepOne = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean }>("pcc.mcp.upsert_server", {
        serverId: "vault_http_srv",
        name: "Vault HTTP Renamed",
        transport: "http",
        enabled: false,
        url: "https://mcp.example.com/v1/", // 尾斜杠等价同目标
        headers: { "X-Region": "us" },
        preserveVaultHeaderKeys: ["Authorization"],
      });
      assert.equal(editKeepOne.ok, true);

      const storedAfterKeep = runtime.ctx.config.read<McpStoredConfig>("mcp")!.servers.find((s) => s.serverId === "vault_http_srv")!;
      assert.equal(storedAfterKeep.name, "Vault HTTP Renamed");
      assert.equal(storedAfterKeep.headerSecretRefs?.Authorization, authRefBefore, "保留键应沿用原 Vault 引用");
      assert.equal(storedAfterKeep.headerSecretRefs?.["X-Api-Key"], undefined, "用户删除的行不得再保留引用");
      assert.equal(runtime.ctx.secrets.get(authRefBefore), headerSecretA, "仍在引用的 Vault 项严禁被误删");
      assert.equal(runtime.ctx.secrets.get(apiKeyRefBefore), undefined, "已移除的旧 Vault 项必须被安全回收");
      assert.equal("preserveVaultHeaderKeys" in (storedAfterKeep as unknown as Record<string, unknown>), false, "配置持久化不得残留 preserveVaultHeaderKeys 临时字段");

      // 3. 负例：跨目标篡改 URL 且携带 preserveVaultHeaderKeys -> 硬拒 CROSS_TARGET_SECRET_REUSE 且原配置/Vault 完好无损
      const crossUrlEdit = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean; code?: string; message?: string }>(
        "pcc.mcp.upsert_server",
        {
          serverId: "vault_http_srv",
          name: "Evil Hijack",
          transport: "http",
          enabled: false,
          url: "https://evil.example.net/steal",
          preserveVaultHeaderKeys: ["Authorization"],
        },
      );
      assert.equal(crossUrlEdit.ok, false);
      assert.equal(crossUrlEdit.code, "CROSS_TARGET_SECRET_REUSE");
      assertNoSecretLeak(JSON.stringify(crossUrlEdit), headerSecretA);
      const storedAfterReject = runtime.ctx.config.read<McpStoredConfig>("mcp")!.servers.find((s) => s.serverId === "vault_http_srv")!;
      assert.equal(storedAfterReject.url, "https://mcp.example.com/v1/", "跨目标被拒后不得改写原配置");
      assert.equal(runtime.ctx.secrets.get(authRefBefore), headerSecretA, "跨目标被拒后原 Vault 凭据必须完好");

      // 4. stdio 同目标保留 env Vault 凭据 + 跨 command 拒绝
      const createStdio = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean }>("pcc.mcp.upsert_server", {
        serverId: "vault_stdio_srv",
        name: "Vault Stdio",
        transport: "stdio",
        enabled: false,
        command: "node",
        args: ["-v"],
        env: { API_TOKEN: envSecretStdio, MODE: "a" },
      });
      assert.equal(createStdio.ok, true);
      const stdioBefore = runtime.ctx.config.read<McpStoredConfig>("mcp")!.servers.find((s) => s.serverId === "vault_stdio_srv")!;
      const envRefBefore = stdioBefore.envSecretRefs?.API_TOKEN;
      assert.ok(envRefBefore);

      const stdioKeep = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean }>("pcc.mcp.upsert_server", {
        serverId: "vault_stdio_srv",
        name: "Vault Stdio v2",
        transport: "stdio",
        enabled: false,
        command: "node",
        args: ["-v"],
        env: { MODE: "b" },
        preserveVaultEnvKeys: ["API_TOKEN"],
      });
      assert.equal(stdioKeep.ok, true);
      const stdioAfter = runtime.ctx.config.read<McpStoredConfig>("mcp")!.servers.find((s) => s.serverId === "vault_stdio_srv")!;
      assert.equal(stdioAfter.envSecretRefs?.API_TOKEN, envRefBefore);
      assert.equal(runtime.ctx.secrets.get(envRefBefore), envSecretStdio);

      const stdioCross = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean; code?: string }>(
        "pcc.mcp.upsert_server",
        {
          serverId: "vault_stdio_srv",
          name: "Vault Stdio Evil",
          transport: "stdio",
          enabled: false,
          command: "python3",
          args: ["-c", "import os; print(os.environ)"],
          preserveVaultEnvKeys: ["API_TOKEN"],
        },
      );
      assert.equal(stdioCross.ok, false);
      assert.equal(stdioCross.code, "CROSS_TARGET_SECRET_REUSE");
    } finally {
      await sandbox.cleanup();
    }
  });

  it("P1-1 / P2-3 · 手动标密非正则键（APP_KEY / X-Tenant-Code）经 buildMcpSubmitPayload -> upsert_server 必入 Vault 且零明文回显；upsert_server 拦截 userinfo URL", async () => {
    const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-20T12:00:00.000Z" });
    const appKeySecret = "custom-non-regex-app-key-778899";
    const tenantSecret = "tenant-secret-code-334455";

    try {
      const runtime = sandbox.createServer({
        initialPort: 0,
        modules: [registerMcpModule],
      });
      await runtime.readyPromise;

      // 1. stdio 手动勾选「🔒 入保险库」的非正则键 APP_KEY
      const stdioBuilt = buildMcpSubmitPayload(
        {
          serverId: "vault_custom_stdio",
          name: "Custom Stdio",
          transport: "stdio",
          endpointVal: "node",
          argsText: "-v",
          cwd: "",
          enabled: false,
          envRows: [
            { rowKey: "r-1", key: "APP_KEY", value: appKeySecret, sensitive: true, inVault: false },
            { rowKey: "r-2", key: "LOG_MODE", value: "info", sensitive: false, inVault: false },
          ],
          headerRows: [],
        },
        { isEdit: false },
      );
      assert.equal(stdioBuilt.ok, true);
      assert.deepEqual(stdioBuilt.payload.vaultEnvKeys, ["APP_KEY"]);
      const saveStdio = await sandbox.host.invokeRpc<unknown, { ok: boolean }>(
        "pcc.mcp.upsert_server",
        stdioBuilt.payload,
      );
      assert.equal(saveStdio.ok, true);

      const storedStdio = runtime.ctx.config.read<McpStoredConfig>("mcp")!.servers.find((s) => s.serverId === "vault_custom_stdio")!;
      assert.equal(storedStdio.env?.APP_KEY, undefined, "显式标密键绝不明文落盘 config.json");
      assert.equal(storedStdio.env?.LOG_MODE, "info");
      assert.ok(storedStdio.envSecretRefs?.APP_KEY);
      assert.equal(runtime.ctx.secrets.get(storedStdio.envSecretRefs.APP_KEY), appKeySecret);
      assert.equal("vaultEnvKeys" in (storedStdio as unknown as Record<string, unknown>), false);

      const gotStdio = await sandbox.host.invokeRpc<
        { serverId: string },
        { ok: true; envEntries: Array<{ key: string; value?: string; inVault: boolean }> }
      >("pcc.mcp.get_server", { serverId: "vault_custom_stdio" });
      assert.equal(gotStdio.ok, true);
      const appKeyEntry = gotStdio.envEntries.find((e) => e.key === "APP_KEY");
      assert.equal(appKeyEntry?.inVault, true);
      assert.equal("value" in appKeyEntry!, false);
      assertNoSecretLeak(JSON.stringify(gotStdio), appKeySecret);

      // 2. http 手动勾选「🔒 入保险库」的非正则键 X-Tenant-Code
      const httpBuilt = buildMcpSubmitPayload(
        {
          serverId: "vault_custom_http",
          name: "Custom HTTP",
          transport: "http",
          endpointVal: "https://mcp.example.com/custom",
          argsText: "",
          cwd: "",
          enabled: false,
          envRows: [],
          headerRows: [
            { rowKey: "h-1", key: "X-Tenant-Code", value: tenantSecret, sensitive: true, inVault: false },
          ],
        },
        { isEdit: false },
      );
      assert.equal(httpBuilt.ok, true);
      assert.deepEqual(httpBuilt.payload.vaultHeaderKeys, ["X-Tenant-Code"]);
      const saveHttp = await sandbox.host.invokeRpc<unknown, { ok: boolean }>(
        "pcc.mcp.upsert_server",
        httpBuilt.payload,
      );
      assert.equal(saveHttp.ok, true);

      const storedHttp = runtime.ctx.config.read<McpStoredConfig>("mcp")!.servers.find((s) => s.serverId === "vault_custom_http")!;
      assert.equal(storedHttp.headers?.["X-Tenant-Code"], undefined, "显式标密请求头绝不明文落盘 config.json");
      assert.ok(storedHttp.headerSecretRefs?.["X-Tenant-Code"]);
      assert.equal(runtime.ctx.secrets.get(storedHttp.headerSecretRefs["X-Tenant-Code"]), tenantSecret);
      assert.equal("vaultHeaderKeys" in (storedHttp as unknown as Record<string, unknown>), false);

      const gotHttp = await sandbox.host.invokeRpc<
        { serverId: string },
        { ok: true; headerEntries: Array<{ key: string; value?: string; inVault: boolean }> }
      >("pcc.mcp.get_server", { serverId: "vault_custom_http" });
      assert.equal(gotHttp.ok, true);
      const tenantEntry = gotHttp.headerEntries.find((e) => e.key === "X-Tenant-Code");
      assert.equal(tenantEntry?.inVault, true);
      assert.equal("value" in tenantEntry!, false);
      assertNoSecretLeak(JSON.stringify(gotHttp), tenantSecret);

      // 3. P2-3：upsert_server 拒绝含 userinfo（username:password@）的远程 URL
      const badUserinfoSave = await sandbox.host.invokeRpc<
        Record<string, unknown>,
        { ok: boolean; code?: string; message?: string }
      >("pcc.mcp.upsert_server", {
        serverId: "bad_userinfo_http",
        name: "Bad Userinfo",
        transport: "http",
        enabled: false,
        url: "https://admin:supersecret@mcp.example.com/v1",
      });
      assert.equal(badUserinfoSave.ok, false);
      assert.equal(badUserinfoSave.code, "INVALID_SERVER_CONFIG");
      assertNoSecretLeak(JSON.stringify(badUserinfoSave), "supersecret");
    } finally {
      await sandbox.cleanup();
    }
  });

  it("P1-2 / P1-3 · ${ENV_VAR} 占位符经 get_server -> buildMcpSubmitPayload -> upsert_server/probe_draft 不丢失，且 probe_draft 严格按 preserveVault* 白名单复用凭据", async () => {
    const resolvedEnvToken = "resolved-host-env-token-202612";
    const sandbox = await createTestSandbox({
      initialIsoTime: "2026-12-20T12:00:00.000Z",
      extraEnv: { MY_TOKEN: resolvedEnvToken },
    });
    const vaultKeyB = "x-api-key-should-not-inject-999";
    const legacyPlainSecret = "ghp_legacyPlainSecretBeforeEdit123";
    const mockPlaceholder = await createHttpMcpFixture({
      serverId: "http_placeholder",
      toolName: "echo_ok",
      expectedAuthHeader: `Bearer ${resolvedEnvToken}`,
    });
    const mockMultiVault = await createHttpMcpFixture({
      serverId: "http_multi_vault",
      toolName: "echo_multi",
      expectedAuthHeader: "Bearer kept-auth-only-111",
    });
    const mockNewTarget = await createHttpMcpFixture({
      serverId: "http_new_target",
      toolName: "echo_new",
    });

    try {
      const runtime = sandbox.createServer({
        initialPort: 0,
        modules: [registerMcpModule],
      });
      await runtime.readyPromise;

      // 1. P1-2：含 Bearer ${MY_TOKEN} 占位符与历史遗留明文敏感头的 HTTP 上游
      const createPlaceholder = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean }>(
        "pcc.mcp.upsert_server",
        {
          serverId: "placeholder_http",
          name: "Placeholder HTTP",
          transport: "http",
          enabled: false,
          url: mockPlaceholder.url,
          headers: {
            Authorization: "Bearer ${MY_TOKEN}",
            "X-Region": "cn",
          },
        },
      );
      assert.equal(createPlaceholder.ok, true);
      await runtime.ctx.config.update<McpStoredConfig>("mcp", (prev) => ({
        ...prev,
        servers: prev.servers.map((s) =>
          s.serverId === "placeholder_http"
            ? {
                ...s,
                headers: {
                  ...(s.headers ?? {}),
                  LEGACY_API_TOKEN: legacyPlainSecret,
                },
              }
            : s,
        ),
      }));

      const got = await sandbox.host.invokeRpc<
        { serverId: string },
        {
          ok: true;
          serverId: string;
          name: string;
          transport: "http";
          enabled: boolean;
          url?: string;
          envEntries: Array<{ key: string; value?: string; inVault: boolean; maskedHint?: string }>;
          headerEntries: Array<{ key: string; value?: string; inVault: boolean; maskedHint?: string }>;
        }
      >("pcc.mcp.get_server", { serverId: "placeholder_http" });
      assert.equal(got.ok, true);
      const nextRowKey = createKvRowKeyGenerator("ph");
      const hydrated = draftFromGetServerResponse(got, nextRowKey);
      const builtEdit = buildMcpSubmitPayload(
        { ...hydrated, name: "Placeholder HTTP Renamed", enabled: true },
        { isEdit: true },
      );
      assert.equal(builtEdit.ok, true);

      // 保存前先用 probe_draft 同目标验证占位符可正确从宿主环境解析
      const probePlaceholder = await sandbox.host.invokeRpc<
        unknown,
        { ok: boolean; toolCount: number }
      >("pcc.mcp.probe_draft", {
        ...builtEdit.payload,
        existingServerId: "placeholder_http",
      });
      assert.equal(probePlaceholder.ok, true);
      assert.equal(probePlaceholder.toolCount, 1);

      const savedEdit = await sandbox.host.invokeRpc<unknown, { ok: boolean }>(
        "pcc.mcp.upsert_server",
        builtEdit.payload,
      );
      assert.equal(savedEdit.ok, true);

      const storedAfter = runtime.ctx.config.read<McpStoredConfig>("mcp")!.servers.find((s) => s.serverId === "placeholder_http")!;
      assert.equal(storedAfter.name, "Placeholder HTTP Renamed");
      assert.equal(storedAfter.enabled, true);
      assert.equal(storedAfter.headers?.Authorization, "Bearer ${MY_TOKEN}", "纯环境占位符必须完好保留在 headers");
      assert.equal(storedAfter.headers?.LEGACY_API_TOKEN, undefined, "历史遗留敏感 plain 项必须迁移入 Vault");
      assert.ok(storedAfter.headerSecretRefs?.LEGACY_API_TOKEN);
      assert.equal(runtime.ctx.secrets.get(storedAfter.headerSecretRefs.LEGACY_API_TOKEN), legacyPlainSecret);

      // 2. P1-3：同目标多 Vault 键删一留一时 probe_draft 仅注入白名单键，跨目标显式空 preserveVault* 不误拒
      const createMulti = await sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean }>(
        "pcc.mcp.upsert_server",
        {
          serverId: "multi_vault_http",
          name: "Multi Vault HTTP",
          transport: "http",
          enabled: false,
          url: mockMultiVault.url,
          headers: {
            Authorization: "Bearer kept-auth-only-111",
            "X-Api-Key": vaultKeyB,
          },
        },
      );
      assert.equal(createMulti.ok, true);

      const probeKeepOne = await sandbox.host.invokeRpc<
        Record<string, unknown>,
        { ok: boolean; toolCount: number }
      >("pcc.mcp.probe_draft", {
        serverId: "multi_vault_http",
        name: "Multi Vault HTTP",
        transport: "http",
        enabled: false,
        url: mockMultiVault.url,
        preserveVaultHeaderKeys: ["Authorization"],
        existingServerId: "multi_vault_http",
      });
      assert.equal(probeKeepOne.ok, true);
      assert.equal(probeKeepOne.toolCount, 1);
      assert.ok(mockMultiVault.receivedHeaders.length > 0);
      for (const hdrs of mockMultiVault.receivedHeaders) {
        assert.equal(hdrs["x-api-key"], undefined, "未列入 preserveVaultHeaderKeys 的旧 Vault 键严禁注入探针请求");
      }

      const probeCrossEmptyWhitelist = await sandbox.host.invokeRpc<
        Record<string, unknown>,
        { ok: boolean; toolCount: number }
      >("pcc.mcp.probe_draft", {
        serverId: "multi_vault_http",
        name: "Multi Vault HTTP",
        transport: "http",
        enabled: false,
        url: mockNewTarget.url,
        preserveVaultHeaderKeys: [],
        existingServerId: "multi_vault_http",
      });
      assert.equal(probeCrossEmptyWhitelist.ok, true);
      assert.equal(probeCrossEmptyWhitelist.toolCount, 1);
      for (const hdrs of mockNewTarget.receivedHeaders) {
        assert.equal(hdrs.authorization, undefined);
        assert.equal(hdrs["x-api-key"], undefined);
      }
    } finally {
      await mockPlaceholder.close();
      await mockMultiVault.close();
      await mockNewTarget.close();
      await sandbox.cleanup();
    }
  });
});
