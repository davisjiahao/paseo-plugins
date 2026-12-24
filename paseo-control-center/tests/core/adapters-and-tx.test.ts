import assert from "node:assert/strict"; // 引入 Node 严格断言库
import fs from "node:fs/promises"; // 引入异步文件系统 API 校验真实落盘内容与还原哈希
import http from "node:http"; // 引入原生 HTTP 客户端与本地上游桩验证网关真实路由命中
import path from "node:path"; // 引入路径拼接工具
import test from "node:test"; // 引入 Node 原生测试运行器
import { sha256Buffer } from "../../server/core/atomic-fs"; // 引入字节 SHA-256 哈希工具
import { sharedFileWriteLockRegistry } from "../../server/core/file-write-lock"; // 引入跨模块共享物理文件写锁注册表
import { DEFAULT_GATEWAY_PORT, GATEWAY_TOKEN_ENV_VAR } from "../../shared/constants"; // 引入默认端口与网关环境变量名常量
import type { RestoreOutput, TakeoverOutput } from "../../shared/rpc"; // 引入接管与还原出参类型
import { PreviewFileDiffSchema, type ManagedTargetId, type PreviewTakeoverResult, type TakeoverDimension } from "../../shared/types"; // 引入共享预览差异 Schema 与目标类型
import { captureFileAnchors } from "./helpers/fixtures"; // 引入多文件锚点采集工具
import { createTestSandbox, type TestSandbox } from "./helpers/sandbox"; // 引入强隔离测试沙箱

// 改动原因：新增 T02b-1 严格 TDD 单测覆盖 TC-PCCUX-pcc-006（claude/pi/opencode 适配器增强 + 6 适配器结构化 Diff + 网关真实路由 + restore）与 TC-PCCUX-pcc-011（TakeoverTx 完整 planFingerprint 防漂移与旧请求省略兼容）；影响范围：tests/core/adapters-and-tx.test.ts

interface LocalUpstreamStub { // 本地确定性上游 HTTP 桩（零公网请求，验证网关路由真命中）
  readonly port: number; // 监听端口
  readonly requests: Array<{ model?: string; path: string }>; // 收到的上游请求记录
  close(): Promise<void>; // 关闭监听
}

async function startLocalUpstreamStub(): Promise<LocalUpstreamStub> { // 启动本地 127.0.0.1 OpenAI 兼容上游桩
  const requests: Array<{ model?: string; path: string }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let parsed: Record<string, unknown> = {};
      try {
        parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      } catch {
        parsed = {};
      }
      const reqPath = req.url ?? "/";
      const model = typeof parsed.model === "string" ? parsed.model : undefined;
      requests.push({ model, path: reqPath });
      const payload = JSON.stringify({
        id: "chatcmpl-stub",
        object: "chat.completion",
        created: 1700000000,
        model: model ?? "stub-model",
        choices: [{ index: 0, message: { role: "assistant", content: `ok:${model ?? ""}` }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      res.statusCode = 200;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(payload);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("上游桩未能绑定 TCP 端口");
  return {
    port: addr.port,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function postGatewayJson(
  port: number,
  reqPath: string,
  gatewayToken: string,
  body: Record<string, unknown>,
): Promise<{ statusCode: number; json: Record<string, unknown> }> { // 调用本地 PCC 网关校验真实路由解析与上游转发
  const raw = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: reqPath,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(raw, "utf8"),
          authorization: `Bearer ${gatewayToken}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            statusCode: res.statusCode ?? 0,
            json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
      },
    );
    req.on("error", reject);
    req.write(raw);
    req.end();
  });
}

async function seedJson(filePath: string, data: unknown): Promise<void> { // 写入测试初始 JSON 配置文件
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

async function seedDataPccux005(sandbox: TestSandbox): Promise<string[]> { // 按 04-test-plan DATA-PCCUX-005 构造 Claude / Pi / OpenCode 起始文件
  await seedJson(sandbox.paths.claudeSettingsPath(), {
    theme: "dark",
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [] }] },
    permissions: { allow: ["Read"] },
    modelPicker: {
      options: [
        { id: "group/legacy-magpie", label: "Legacy Model (via magpie)" },
        { id: "magpie/group/old", label: "Magpie Direct" },
        { id: "user/custom-keep", label: "User Custom Model" },
      ],
    },
    env: {
      ANTHROPIC_BASE_URL: "http://127.0.0.1:3425",
      ANTHROPIC_AUTH_TOKEN: "magpie-secret-token-value",
      CUSTOM_KEEP: "preserve-me",
      CLAUDE_CODE_MODEL_CAPABILITIES: JSON.stringify({
        "magpie/group/normal": { reasoning: true },
        "user/custom-keep": { vision: true },
      }),
    },
  });

  await seedJson(sandbox.paths.claudeJsonPath(), {
    projects: { "/demo": { allowedTools: ["Read"] } },
    mcpServers: {
      magpie: { type: "http", url: "http://127.0.0.1:3425/mcp/claude" },
      keepLocal: { type: "http", url: "https://keep-claude.example.com/mcp" },
    },
  });

  await seedJson(sandbox.paths.piModelsPath(), {
    providers: {
      magpie: {
        baseUrl: "http://127.0.0.1:3425/v1",
        api: "openai-completions",
        authHeader: true,
        apiKey: "magpie-pi-secret",
        models: [
          { id: "group/normal", name: "Magpie Normal" },
          { id: "group/simple", name: "Magpie Simple" },
          { id: "group/off", name: "Magpie Off" },
        ],
      },
      custom: {
        baseUrl: "https://custom-llm.example.com/v1",
        api: "openai-completions",
        models: [{ id: "gpt-6.2-sol", name: "User Custom" }],
      },
    },
  });

  await seedJson(sandbox.paths.piSettingsPath(), {
    defaultProvider: "openai",
    defaultModel: "openai/gpt-6.2-sol",
    jevRouter: {
      options: ["magpie/group/simple", "magpie/group/off", "anthropic/claude-custom"],
      fallback: "magpie/group/normal",
    },
    compaction: {
      modelOverrides: {
        default: "magpie/group/normal",
        paused: "magpie/group/off",
        custom: "anthropic/claude-custom",
      },
    },
    fallback: ["magpie/group/simple", "magpie/group/off", "anthropic/claude-custom"],
    fallbackModels: ["magpie/group/normal"],
    uiDensity: "compact",
  });

  await seedJson(sandbox.paths.piMcpPath(), {
    mcpServers: {
      magpie: { url: "http://127.0.0.1:3425/mcp/pi" },
      keepPi: { url: "https://keep-pi.example.com/mcp" },
    },
  });

  await seedJson(sandbox.paths.opencodeConfigPath(), {
    model: "magpie/group/normal",
    provider: {
      magpie: {
        options: {
          baseURL: "http://127.0.0.1:3425/v1",
          apiKey: "magpie-oc-secret",
        },
      },
      custom: {
        options: {
          baseURL: "https://custom-oc.example.com/v1",
          apiKey: "custom-oc-secret",
        },
      },
    },
    agents: {
      coder: { model: "magpie/group/normal" },
      fast: { model: "magpie/group/simple" },
    },
    agent: {
      paused: { model: "magpie/group/off" },
      reviewer: { model: "custom/my-model" },
    },
    mcp: {
      magpie: { type: "remote", url: "http://127.0.0.1:3425/mcp/opencode", enabled: true },
      keepOc: { type: "remote", url: "https://keep-oc.example.com/mcp", enabled: true },
    },
  });

  return [
    sandbox.paths.claudeSettingsPath(),
    sandbox.paths.claudeJsonPath(),
    sandbox.paths.piModelsPath(),
    sandbox.paths.piSettingsPath(),
    sandbox.paths.piMcpPath(),
    sandbox.paths.opencodeConfigPath(),
  ];
}

async function seedProvidersCatalog(
  sandbox: TestSandbox,
  upstreamPort: number,
  mode: "full" | "partial_missing_simple" | "empty",
): Promise<void> { // 通过公开 RPC 写入确定性 Providers 目录（full / partial / empty）
  if (mode === "empty") return;

  const acctRes = await sandbox.host.invokeRpc<unknown, { ok: true; account: { accountId: string } }>(
    "pcc.providers.upsert_account",
    {
      label: "Local Upstream",
      protocol: "openai_chat",
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      apiKey: "sk-upstream-stub-key-12345",
      models: ["upstream-normal", "upstream-simple"],
    },
  );
  assert.equal(acctRes.ok, true);
  const accountId = acctRes.account.accountId;

  const normalRes = await sandbox.host.invokeRpc<unknown, { ok: true; group: { groupId: string } }>(
    "pcc.providers.upsert_group",
    {
      name: "Normal Group",
      modelAlias: "group/normal",
      disabled: false,
      members: [{ accountId, upstreamModel: "upstream-normal" }],
    },
  );
  assert.equal(normalRes.ok, true);

  if (mode === "full") {
    const simpleRes = await sandbox.host.invokeRpc<unknown, { ok: true; group: { groupId: string } }>(
      "pcc.providers.upsert_group",
      {
        name: "Simple Group",
        modelAlias: "group/simple",
        disabled: false,
        members: [{ accountId, upstreamModel: "upstream-simple" }],
      },
    );
    assert.equal(simpleRes.ok, true);

    const offRes = await sandbox.host.invokeRpc<unknown, { ok: true; group: { groupId: string } }>(
      "pcc.providers.upsert_group",
      {
        name: "Off Group",
        modelAlias: "group/off",
        disabled: true,
        members: [{ accountId, upstreamModel: "upstream-simple" }],
      },
    );
    assert.equal(offRes.ok, true);
  }
}

async function listDirEntriesSafe(dirPath: string): Promise<string[]> { // 读取目录条目，不存在返回空数组
  try {
    return (await fs.readdir(dirPath)).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

async function readSha256Safe(filePath: string): Promise<string | null> { // 读取文件 SHA-256，不存在返回 null
  try {
    return sha256Buffer(await fs.readFile(filePath));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

// ============================================================================
// TC-PCCUX-pcc-006（完整目录）：公开入口迁移、自定义保留、维度独立、网关路由与还原
// ============================================================================
test("TC-PCCUX-pcc-006.1 · 完整目录公开接管：Claude/Pi/OpenCode 授权迁移、停用组保留告警、维度独立、网关真实路由与还原", async () => {
  const sandbox = await createTestSandbox({ runId: "tc006-full" });
  const upstream = await startLocalUpstreamStub();
  try {
    const managedPaths = await seedDataPccux005(sandbox);
    const originalAnchors = await captureFileAnchors(managedPaths);
    const runtime = sandbox.createServer({ initialPort: 3471 });
    await runtime.readyPromise;
    await seedProvidersCatalog(sandbox, upstream.port, "full");

    const gatewayToken = runtime.ctx.secrets.getGatewayToken().token;
    sandbox.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR] = gatewayToken;

    // 阶段 A：仅传 dimensions: ["providers"]
    const claudePreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "claude",
      dimensions: ["providers"],
    });
    assert.equal(claudePreview.allowed, true);
    if (!claudePreview.allowed) throw new Error("claude preview failed");
    assert.ok(typeof claudePreview.planFingerprint === "string" && claudePreview.planFingerprint.length > 0);
    for (const diffItem of claudePreview.files) {
      assert.equal(PreviewFileDiffSchema.safeParse(diffItem).success, true);
      assert.ok(diffItem.diffMode === "unified" || diffItem.diffMode === "empty" || diffItem.diffMode === "safe_summary");
      assert.equal(diffItem.dimension, "providers");
    }

    const claudeTk = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-006-claude-prov",
      targetId: "claude",
      dimensions: ["providers"],
      expectedFiles: claudePreview.expectedFiles,
      planFingerprint: claudePreview.planFingerprint,
    });
    assert.equal(claudeTk.status, "committed", `Claude providers 接管应成功: ${JSON.stringify(claudeTk)}`);
    if (claudeTk.status !== "committed") throw new Error("unexpected");

    const claudeSettings = JSON.parse(await fs.readFile(sandbox.paths.claudeSettingsPath(), "utf8")) as Record<string, any>;
    assert.equal(claudeSettings.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:3471");
    assert.equal(claudeSettings.env.CUSTOM_KEEP, "preserve-me");
    assert.deepEqual(claudeSettings.hooks, { PreToolUse: [{ matcher: "Bash", hooks: [] }] });
    assert.deepEqual(claudeSettings.permissions, { allow: ["Read"] });
    const pickerOptions = (claudeSettings.modelPicker?.options ?? []) as Array<Record<string, unknown>>;
    assert.equal(
      pickerOptions.some((item) => JSON.stringify(item).toLowerCase().includes("via magpie") || String(item.id ?? "").startsWith("magpie/")),
      false,
      "Claude modelPicker 必须清理旧 via magpie 与 magpie/* 项",
    );
    assert.equal(
      pickerOptions.some((item) => item.id === "user/custom-keep"),
      true,
      "Claude modelPicker 必须保留用户非 Magpie 项",
    );
    assert.equal(
      pickerOptions.some((item) => item.id === "group/normal") && pickerOptions.some((item) => item.id === "group/simple"),
      true,
      "Claude modelPicker 必须同步启用 PCC 目录模型",
    );
    assert.equal(
      pickerOptions.some((item) => item.id === "group/off"),
      false,
      "Claude modelPicker 不得同步已停用组",
    );
    const claudeCaps = JSON.parse(String(claudeSettings.env.CLAUDE_CODE_MODEL_CAPABILITIES ?? "{}")) as Record<string, unknown>;
    assert.equal("magpie/group/normal" in claudeCaps, false, "必须清理 CLAUDE_CODE_MODEL_CAPABILITIES 中的 magpie/ 残留");
    assert.ok("user/custom-keep" in claudeCaps, "必须保留非 Magpie 模型能力");

    // 维度独立：Claude mcp 配置文件零变化
    const claudeJsonAfterProv = JSON.parse(await fs.readFile(sandbox.paths.claudeJsonPath(), "utf8")) as Record<string, any>;
    assert.equal(claudeJsonAfterProv.mcpServers?.magpie?.url, "http://127.0.0.1:3425/mcp/claude");

    // Pi：阶段 A（仅 providers）
    const piPreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "pi",
      dimensions: ["providers"],
    });
    assert.equal(piPreview.allowed, true);
    if (!piPreview.allowed) throw new Error("pi preview failed");
    assert.ok(
      (piPreview.warnings ?? []).some((w) => w.includes("magpie/group/off")),
      `Pi 预览 warnings 应提示停用组 magpie/group/off: ${JSON.stringify(piPreview.warnings)}`,
    );

    const piTk = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-006-pi-prov",
      targetId: "pi",
      dimensions: ["providers"],
      expectedFiles: piPreview.expectedFiles,
      planFingerprint: piPreview.planFingerprint,
    });
    assert.equal(piTk.status, "committed", `Pi providers 接管应成功: ${JSON.stringify(piTk)}`);
    if (piTk.status !== "committed") throw new Error("unexpected");

    const piSettings = JSON.parse(await fs.readFile(sandbox.paths.piSettingsPath(), "utf8")) as Record<string, any>;
    const piModels = JSON.parse(await fs.readFile(sandbox.paths.piModelsPath(), "utf8")) as Record<string, any>;
    const piMcpAfterProv = JSON.parse(await fs.readFile(sandbox.paths.piMcpPath(), "utf8")) as Record<string, any>;

    assert.equal(piSettings.defaultProvider, "openai", "非 magpie 用户自定义 defaultProvider 不得被强制覆写");
    assert.equal(piSettings.defaultModel, "openai/gpt-6.2-sol", "用户自定义 defaultModel 不得误截前缀或强改为 pcc/");
    assert.deepEqual(piSettings.jevRouter.options, ["pcc/group/simple", "magpie/group/off", "anthropic/claude-custom"]);
    assert.equal(piSettings.jevRouter.fallback, "pcc/group/normal");
    assert.equal(piSettings.compaction.modelOverrides.default, "pcc/group/normal");
    assert.equal(piSettings.compaction.modelOverrides.paused, "magpie/group/off");
    assert.equal(piSettings.compaction.modelOverrides.custom, "anthropic/claude-custom");
    assert.deepEqual(piSettings.fallback, ["pcc/group/simple", "magpie/group/off", "anthropic/claude-custom"]);
    assert.deepEqual(piSettings.fallbackModels, ["pcc/group/normal"]);

    const piPccModelIds = ((piModels.providers?.pcc?.models ?? []) as Array<{ id: string }>).map((m) => m.id);
    assert.equal(piPccModelIds.includes("group/normal"), true);
    assert.equal(piPccModelIds.includes("group/simple"), true);
    assert.equal(piPccModelIds.includes("group/off"), false, "停用组不得出现在 providers.pcc.models");
    assert.ok(piModels.providers?.magpie, "仍有未迁移 magpie/group/off 引用时不得移除 providers.magpie");
    assert.ok(piModels.providers?.custom, "必须保留用户自定义 provider");
    assert.equal(piMcpAfterProv.mcpServers?.magpie?.url, "http://127.0.0.1:3425/mcp/pi", "仅选 providers 时 Pi mcp.json 零修改");

    // 网关真实路由验证（Pi 生成的 pcc.models 与迁移后的 pcc/* 指针）
    const routeNormal = await postGatewayJson(3471, "/v1/chat/completions", gatewayToken, {
      model: String(piSettings.jevRouter.fallback),
      messages: [{ role: "user", content: "hello" }],
    });
    assert.equal(routeNormal.statusCode, 200, `网关应真实路由 ${piSettings.jevRouter.fallback}: ${JSON.stringify(routeNormal)}`);
    const routeSimple = await postGatewayJson(3471, "/v1/chat/completions", gatewayToken, {
      model: `pcc/${piPccModelIds.find((id) => id === "group/simple")}`,
      messages: [{ role: "user", content: "hello" }],
    });
    assert.equal(routeSimple.statusCode, 200, "网关应真实路由 pcc/group/simple");
    const routeOff = await postGatewayJson(3471, "/v1/chat/completions", gatewayToken, {
      model: "pcc/group/off",
      messages: [{ role: "user", content: "hello" }],
    });
    assert.equal(routeOff.statusCode, 404, "停用组不得被网关路由命中");

    // OpenCode：阶段 A（仅 providers）
    const ocPreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "opencode",
      dimensions: ["providers"],
    });
    assert.equal(ocPreview.allowed, true);
    if (!ocPreview.allowed) throw new Error("oc preview failed");
    assert.ok((ocPreview.warnings ?? []).some((w) => w.includes("magpie/group/off")));

    const ocTk = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-006-oc-prov",
      targetId: "opencode",
      dimensions: ["providers"],
      expectedFiles: ocPreview.expectedFiles,
      planFingerprint: ocPreview.planFingerprint,
    });
    assert.equal(ocTk.status, "committed", `OpenCode providers 接管应成功: ${JSON.stringify(ocTk)}`);
    if (ocTk.status !== "committed") throw new Error("unexpected");

    const ocAfterProv = JSON.parse(await fs.readFile(sandbox.paths.opencodeConfigPath(), "utf8")) as Record<string, any>;
    assert.equal(ocAfterProv.model, "pcc/group/normal");
    assert.equal(ocAfterProv.agents.coder.model, "pcc/group/normal");
    assert.equal(ocAfterProv.agents.fast.model, "pcc/group/simple");
    assert.equal(ocAfterProv.agent.paused.model, "magpie/group/off", "停用组引用必须原样保留");
    assert.equal(ocAfterProv.agent.reviewer.model, "custom/my-model", "用户自定义 agent 模型必须保留");
    assert.ok(ocAfterProv.provider?.custom, "用户自定义 provider.custom 必须保留");
    assert.ok(ocAfterProv.provider?.magpie, "仍有未迁移 magpie/group/off 引用时不得移除 provider.magpie");
    assert.equal(ocAfterProv.mcp?.magpie?.url, "http://127.0.0.1:3425/mcp/opencode", "仅选 providers 时 mcp.magpie 零修改");

    // 阶段 B：仅传 dimensions: ["mcp"] 验证 mcp 维度严格独立
    const ocMcpPreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "opencode",
      dimensions: ["mcp"],
    });
    assert.equal(ocMcpPreview.allowed, true);
    if (!ocMcpPreview.allowed) throw new Error("oc mcp preview failed");
    const ocMcpTk = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-006-oc-mcp",
      targetId: "opencode",
      dimensions: ["mcp"],
      expectedFiles: ocMcpPreview.expectedFiles,
      planFingerprint: ocMcpPreview.planFingerprint,
    });
    assert.equal(ocMcpTk.status, "committed");
    if (ocMcpTk.status !== "committed") throw new Error("unexpected");

    const ocAfterMcp = JSON.parse(await fs.readFile(sandbox.paths.opencodeConfigPath(), "utf8")) as Record<string, any>;
    assert.equal(ocAfterMcp.mcp.pcc.enabled, true);
    assert.equal(ocAfterMcp.mcp.magpie, undefined, "阶段 B 选 mcp 时移除 mcp.magpie");
    assert.equal(ocAfterMcp.agent.paused.model, "magpie/group/off", "阶段 B 仅选 mcp 不得改动 providers 模型引用");
    assert.ok(ocAfterMcp.provider?.magpie, "阶段 B 仅选 mcp 不得改动 provider.magpie");

    // 按倒序 restore（OpenCode mcp -> OpenCode prov -> Pi prov -> Claude prov）验证字节级还原
    for (const [idx, snapId] of [ocMcpTk.snapshotId, ocTk.snapshotId, piTk.snapshotId, claudeTk.snapshotId].entries()) {
      const res = await sandbox.host.invokeRpc<unknown, RestoreOutput>("pcc.cli.restore", {
        opId: `op-006-restore-${idx}`,
        snapshotId: snapId,
      });
      assert.equal(res.status, "restored", `restore 失败: ${JSON.stringify(res)}`);
    }
    const restoredAnchors = await captureFileAnchors(managedPaths);
    assert.deepEqual(restoredAnchors, originalAnchors, "全部文件 restore 后必须 SHA-256 字节级一致");
  } finally {
    await upstream.close();
    await sandbox.cleanup();
  }
});

// ============================================================================
// TC-PCCUX-pcc-006（部分缺目标、空目录、零剩余移除 providers.magpie）
// ============================================================================
test("TC-PCCUX-pcc-006.2 · 部分缺目标、空目录不伪造模型及零剩余时移除旧 magpie provider", async () => {
  // 1) 部分缺目标（仅含 group/normal，缺 group/simple）
  {
    const sandbox = await createTestSandbox({ runId: "tc006-partial" });
    const upstream = await startLocalUpstreamStub();
    try {
      await seedDataPccux005(sandbox);
      const runtime = sandbox.createServer({ initialPort: 3472 });
      await runtime.readyPromise;
      await seedProvidersCatalog(sandbox, upstream.port, "partial_missing_simple");

      const piPreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
        targetId: "pi",
        dimensions: ["providers"],
      });
      assert.equal(piPreview.allowed, true);
      if (!piPreview.allowed) throw new Error("unexpected");
      assert.ok((piPreview.warnings ?? []).some((w) => w.includes("magpie/group/simple")));
      assert.ok((piPreview.warnings ?? []).some((w) => w.includes("magpie/group/off")));

      const piTk = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        opId: "op-006-partial-pi",
        targetId: "pi",
        dimensions: ["providers"],
        expectedFiles: piPreview.expectedFiles,
        planFingerprint: piPreview.planFingerprint,
      });
      assert.equal(piTk.status, "committed");

      const piSettings = JSON.parse(await fs.readFile(sandbox.paths.piSettingsPath(), "utf8")) as Record<string, any>;
      const piModels = JSON.parse(await fs.readFile(sandbox.paths.piModelsPath(), "utf8")) as Record<string, any>;
      assert.deepEqual(piSettings.jevRouter.options, ["magpie/group/simple", "magpie/group/off", "anthropic/claude-custom"]);
      assert.equal(piSettings.jevRouter.fallback, "pcc/group/normal");
      assert.ok(piModels.providers?.magpie, "缺目标引用保留时不得删除 providers.magpie");
    } finally {
      await upstream.close();
      await sandbox.cleanup();
    }
  }

  // 2) 空目录：pcc.models 为 []，不伪造 group/normal，全部 magpie/* 原样保留
  {
    const sandbox = await createTestSandbox({ runId: "tc006-empty" });
    try {
      await seedDataPccux005(sandbox);
      const runtime = sandbox.createServer({ initialPort: 3473 });
      await runtime.readyPromise;

      const piPreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
        targetId: "pi",
        dimensions: ["providers"],
      });
      assert.equal(piPreview.allowed, true);
      if (!piPreview.allowed) throw new Error("unexpected");
      assert.ok((piPreview.warnings ?? []).some((w) => w.includes("magpie/group/normal")));

      const piTk = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        opId: "op-006-empty-pi",
        targetId: "pi",
        dimensions: ["providers"],
        expectedFiles: piPreview.expectedFiles,
        planFingerprint: piPreview.planFingerprint,
      });
      assert.equal(piTk.status, "committed");
      const piModels = JSON.parse(await fs.readFile(sandbox.paths.piModelsPath(), "utf8")) as Record<string, any>;
      const piSettings = JSON.parse(await fs.readFile(sandbox.paths.piSettingsPath(), "utf8")) as Record<string, any>;
      assert.deepEqual(piModels.providers.pcc.models, [], "空目录必须产出 []，严禁伪造 group/normal");
      assert.ok(piModels.providers?.magpie, "空目录不得移除 providers.magpie");
      assert.equal(piSettings.jevRouter.fallback, "magpie/group/normal");

      const ocPreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
        targetId: "opencode",
        dimensions: ["providers"],
      });
      assert.equal(ocPreview.allowed, true);
      if (!ocPreview.allowed) throw new Error("unexpected");
      const ocTk = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        opId: "op-006-empty-oc",
        targetId: "opencode",
        dimensions: ["providers"],
        expectedFiles: ocPreview.expectedFiles,
        planFingerprint: ocPreview.planFingerprint,
      });
      assert.equal(ocTk.status, "committed");
      const ocJson = JSON.parse(await fs.readFile(sandbox.paths.opencodeConfigPath(), "utf8")) as Record<string, any>;
      assert.equal(ocJson.model, "magpie/group/normal");
      assert.ok(ocJson.provider?.magpie, "空目录不得移除 provider.magpie");
    } finally {
      await sandbox.cleanup();
    }
  }

  // 3) 全部 magpie/* 均有有效映射且无剩余引用时，安全移除 providers.magpie / provider.magpie
  {
    const sandbox = await createTestSandbox({ runId: "tc006-clean-remove" });
    const upstream = await startLocalUpstreamStub();
    try {
      await seedJson(sandbox.paths.piModelsPath(), {
        providers: {
          magpie: { baseUrl: "http://127.0.0.1:3425/v1", api: "openai-completions", models: [{ id: "group/normal", name: "N" }] },
        },
      });
      await seedJson(sandbox.paths.piSettingsPath(), {
        defaultProvider: "magpie",
        defaultModel: "magpie/group/normal",
        fallback: ["magpie/group/simple"],
      });
      await seedJson(sandbox.paths.opencodeConfigPath(), {
        model: "magpie/group/normal",
        provider: {
          magpie: { options: { baseURL: "http://127.0.0.1:3425/v1", apiKey: "k" } },
        },
        agents: { coder: { model: "magpie/group/simple" } },
      });

      const runtime = sandbox.createServer({ initialPort: 3474 });
      await runtime.readyPromise;
      await seedProvidersCatalog(sandbox, upstream.port, "full");

      const piPreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
        targetId: "pi",
        dimensions: ["providers"],
      });
      assert.equal(piPreview.allowed, true);
      if (!piPreview.allowed) throw new Error("unexpected");
      assert.equal((piPreview.warnings ?? []).length, 0);
      const piTk = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        opId: "op-006-clean-pi",
        targetId: "pi",
        dimensions: ["providers"],
        expectedFiles: piPreview.expectedFiles,
        planFingerprint: piPreview.planFingerprint,
      });
      assert.equal(piTk.status, "committed");
      const piModels = JSON.parse(await fs.readFile(sandbox.paths.piModelsPath(), "utf8")) as Record<string, any>;
      assert.equal(piModels.providers.magpie, undefined, "零剩余引用时必须安全移除 providers.magpie");

      const ocPreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
        targetId: "opencode",
        dimensions: ["providers"],
      });
      assert.equal(ocPreview.allowed, true);
      if (!ocPreview.allowed) throw new Error("unexpected");
      assert.equal((ocPreview.warnings ?? []).length, 0);
      const ocTk = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        opId: "op-006-clean-oc",
        targetId: "opencode",
        dimensions: ["providers"],
        expectedFiles: ocPreview.expectedFiles,
        planFingerprint: ocPreview.planFingerprint,
      });
      assert.equal(ocTk.status, "committed");
      const ocJson = JSON.parse(await fs.readFile(sandbox.paths.opencodeConfigPath(), "utf8")) as Record<string, any>;
      assert.equal(ocJson.provider.magpie, undefined, "零剩余引用时必须安全移除 provider.magpie");
    } finally {
      await upstream.close();
      await sandbox.cleanup();
    }
  }
});

// ============================================================================
// TC-PCCUX-pcc-006.3 · 6 适配器结构化 Diff 输出一致性验证
// ============================================================================
test("TC-PCCUX-pcc-006.3 · 6 适配器全部接入 buildPreviewFileDiff 结构化 Diff DTO", async () => {
  const sandbox = await createTestSandbox({ runId: "tc006-6adapters" });
  const upstream = await startLocalUpstreamStub();
  try {
    await seedDataPccux005(sandbox);
    await seedJson(sandbox.paths.agyMcpConfigPath(), {
      authMode: "oauth-personal",
      mcpServers: { magpie: { url: "http://127.0.0.1:3425/mcp/agy" } },
    });
    await fs.mkdir(path.dirname(sandbox.paths.codexConfigPath()), { recursive: true });
    await fs.writeFile(
      sandbox.paths.codexConfigPath(),
      '# keep comment\nmodel_provider = "magpie"\n[model_providers.magpie]\nbase_url = "http://127.0.0.1:3425/v1"\n',
      "utf8",
    );
    await seedJson(sandbox.paths.paseoConfigPath(), {
      agents: { metadataGeneration: { providers: [{ provider: "pi", model: "magpie/group/normal", thinkingOptionId: "high" }] } },
    });

    const runtime = sandbox.createServer({ initialPort: 3475 });
    await runtime.readyPromise;
    await seedProvidersCatalog(sandbox, upstream.port, "full");

    const targets: Array<{ targetId: ManagedTargetId; dims: TakeoverDimension[] }> = [
      { targetId: "agy", dims: ["mcp"] },
      { targetId: "codex", dims: ["providers", "mcp"] },
      { targetId: "claude", dims: ["providers", "mcp"] },
      { targetId: "pi", dims: ["providers", "mcp"] },
      { targetId: "opencode", dims: ["providers", "mcp"] },
      { targetId: "paseo", dims: ["providers"] },
    ];

    for (const item of targets) {
      const preview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
        targetId: item.targetId,
        dimensions: item.dims,
      });
      assert.equal(preview.allowed, true, `${item.targetId} 预览失败`);
      if (!preview.allowed) throw new Error("unexpected");
      assert.ok(preview.files.length >= 1);
      for (const fileDiff of preview.files) {
        assert.equal(PreviewFileDiffSchema.safeParse(fileDiff).success, true);
        assert.equal(fileDiff.diffMode, "unified", `${item.targetId} 应输出 unified 结构化 Diff`);
        assert.equal(fileDiff.hasChanges, true);
        assert.ok(Array.isArray(fileDiff.hunks) && fileDiff.hunks.length >= 1);
        assert.ok(Array.isArray(fileDiff.summaryItems));
        assert.ok(typeof fileDiff.addedLines === "number" && fileDiff.addedLines >= 1);
        assert.ok(typeof fileDiff.removedLines === "number");
        assert.ok(typeof fileDiff.redactedCount === "number");
        assert.ok(fileDiff.dimension === "providers" || fileDiff.dimension === "mcp");
      }
    }
  } finally {
    await upstream.close();
    await sandbox.cleanup();
  }
});

// ============================================================================
// TC-PCCUX-pcc-011 · L1 planFingerprint 四维漂移 PREVIEW_STALE（零新增写盘）与省略兼容
// ============================================================================
test("TC-PCCUX-pcc-011 · L1 planFingerprint 四维独立漂移返 PREVIEW_STALE 零写入，旧省略请求兼容通过", async () => {
  const sandbox = await createTestSandbox({ runId: "tc011-fingerprint" });
  const upstream = await startLocalUpstreamStub();
  try {
    await seedDataPccux005(sandbox);
    const runtime = sandbox.createServer({ initialPort: 3476 });
    await runtime.readyPromise;
    await seedProvidersCatalog(sandbox, upstream.port, "full");

    const gatewayToken = runtime.ctx.secrets.getGatewayToken().token;
    sandbox.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR] = gatewayToken;

    const assertZeroSideEffects = async (
      opId: string,
      targetId: ManagedTargetId,
      dimensions: TakeoverDimension[],
      expectedFiles: Array<{ path: string; existed: boolean; sha256: string | null }>,
      planFingerprint: string,
      label: string,
    ): Promise<void> => {
      const targetBefore = await Promise.all(expectedFiles.map((f) => readSha256Safe(f.path)));
      const snapshotsBefore = await listDirEntriesSafe(sandbox.paths.snapshotsDir());
      const journalBefore = await readSha256Safe(sandbox.paths.txJournalPath());
      const configBefore = await readSha256Safe(sandbox.paths.configPath());
      const secretsBefore = await readSha256Safe(sandbox.paths.secretsPath());
      sandbox.clearWriteEvents();

      const res = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        opId,
        targetId,
        dimensions,
        expectedFiles,
        planFingerprint,
      });
      assert.equal(res.status, "rejected", `${label} 必须被拒绝: ${JSON.stringify(res)}`);
      if (res.status !== "rejected") throw new Error("unexpected");
      assert.equal(res.code, "PREVIEW_STALE", `${label} 必须返回 PREVIEW_STALE`);
      assert.equal(sandbox.writeEvents.length, 0, `${label} 不得触发任何受管写事件`);
      assert.deepEqual(await Promise.all(expectedFiles.map((f) => readSha256Safe(f.path))), targetBefore, `${label} 目标文件 SHA-256 不变`);
      assert.deepEqual(await listDirEntriesSafe(sandbox.paths.snapshotsDir()), snapshotsBefore, `${label} 快照目录零新增`);
      assert.equal(await readSha256Safe(sandbox.paths.txJournalPath()), journalBefore, `${label} tx-journal.json 零写入`);
      assert.equal(await readSha256Safe(sandbox.paths.configPath()), configBefore, `${label} config.json 零写入`);
      assert.equal(await readSha256Safe(sandbox.paths.secretsPath()), secretsBefore, `${label} secrets.json 零写入`);
    };

    // (a) 仅目标文件漂移 -> PREVIEW_STALE
    const previewA = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "pi",
      dimensions: ["providers"],
    });
    assert.equal(previewA.allowed, true);
    if (!previewA.allowed) throw new Error("unexpected");
    assert.ok(previewA.planFingerprint, "previewTakeover 必须返回 planFingerprint");
    const piSettingsOrig = await fs.readFile(sandbox.paths.piSettingsPath(), "utf8");
    await fs.writeFile(sandbox.paths.piSettingsPath(), `${piSettingsOrig.trimEnd()}\n`, "utf8");
    await fs.writeFile(
      sandbox.paths.piSettingsPath(),
      `${JSON.stringify({ ...JSON.parse(piSettingsOrig), externalTouched: true }, null, 2)}\n`,
      "utf8",
    );
    await assertZeroSideEffects("op-011-a", "pi", ["providers"], previewA.expectedFiles, previewA.planFingerprint!, "(a) 目标文件漂移");

    // (b) 仅启用 Providers 目录漂移（目标文件不变） -> PREVIEW_STALE
    const previewB = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "pi",
      dimensions: ["providers"],
    });
    assert.equal(previewB.allowed, true);
    if (!previewB.allowed) throw new Error("unexpected");
    const acctRes = await sandbox.host.invokeRpc<unknown, { ok: true; account: { accountId: string } }>(
      "pcc.providers.upsert_account",
      {
        label: "Extra Upstream",
        protocol: "openai_chat",
        baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
        apiKey: "sk-extra-12345",
        models: ["extra-model"],
      },
    );
    assert.equal(acctRes.ok, true);
    await assertZeroSideEffects("op-011-b", "pi", ["providers"], previewB.expectedFiles, previewB.planFingerprint!, "(b) Providers 目录漂移");

    // (c1) 仅网关 Token 轮换漂移（同步更新 env 以隔离仅 Token 变化） -> PREVIEW_STALE
    const previewC1 = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "claude",
      dimensions: ["providers"],
    });
    assert.equal(previewC1.allowed, true);
    if (!previewC1.allowed) throw new Error("unexpected");
    await sandbox.host.invokeRpc("pcc.runtime.rotate_token", {});
    sandbox.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR] = runtime.ctx.secrets.getGatewayToken().token;
    await assertZeroSideEffects("op-011-c1", "claude", ["providers"], previewC1.expectedFiles, previewC1.planFingerprint!, "(c1) 网关 Token 漂移");

    // (c2) 仅网关端口变化漂移 -> PREVIEW_STALE
    const previewC2 = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "claude",
      dimensions: ["providers"],
    });
    assert.equal(previewC2.allowed, true);
    if (!previewC2.allowed) throw new Error("unexpected");
    await runtime.restartHttp(3477);
    await assertZeroSideEffects("op-011-c2", "claude", ["providers"], previewC2.expectedFiles, previewC2.planFingerprint!, "(c2) 网关端口漂移");

    // (d) 仅 useEnvRef 状态漂移 -> PREVIEW_STALE
    const previewD = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "claude",
      dimensions: ["providers"],
    });
    assert.equal(previewD.allowed, true);
    if (!previewD.allowed) throw new Error("unexpected");
    delete sandbox.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR];
    await assertZeroSideEffects("op-011-d", "claude", ["providers"], previewD.expectedFiles, previewD.planFingerprint!, "(d) useEnvRef 漂移");

    // 旧请求省略 planFingerprint 仅传 expectedFiles 兼容通过
    const previewLegacy = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "claude",
      dimensions: ["providers"],
    });
    assert.equal(previewLegacy.allowed, true);
    if (!previewLegacy.allowed) throw new Error("unexpected");
    const legacyRes = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-011-legacy-omit-fp",
      targetId: "claude",
      dimensions: ["providers"],
      expectedFiles: previewLegacy.expectedFiles,
    });
    assert.equal(legacyRes.status, "committed", `省略 planFingerprint 的旧请求应兼容通过: ${JSON.stringify(legacyRes)}`);
  } finally {
    await upstream.close();
    await sandbox.cleanup();
  }
});

test("CR P1-3/P1-4 · 接管预览告警/错误脱敏去重与快照创建前预加载防漂移 PREVIEW_STALE", async () => {
  const upstream = await startLocalUpstreamStub();
  const sandbox = await createTestSandbox({ runId: "cr-p13-p14" });
  try {
    const runtime = sandbox.createServer({ initialPort: 3478 });
    await runtime.readyPromise;
    const gwSecret = runtime.ctx.secrets.getGatewayToken().token;
    // 1. 创建一个启用账号，并在 OpenCode 配置中写入含网关明文 Token 的未迁移 magpie/* 引用（且重复两次以验证去重）
    const acctRes = await sandbox.host.invokeRpc<unknown, { ok: true }>("pcc.providers.upsert_account", {
      label: "Primary OpenAI",
      protocol: "openai_chat",
      baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
      apiKey: "sk-p13-primary-secret",
      models: ["gpt-4o"],
    });
    assert.equal(acctRes.ok, true);

    await fs.mkdir(path.dirname(sandbox.paths.opencodeConfigPath()), { recursive: true });
    await fs.writeFile(
      sandbox.paths.opencodeConfigPath(),
      JSON.stringify(
        {
          model: `magpie/${gwSecret}`,
          small_model: `magpie/${gwSecret}`,
          provider: {
            magpie: {
              npm: "@ai-sdk/openai-compatible",
              options: { baseURL: "http://127.0.0.1:3425/v1", apiKey: "magpie-key" },
              models: {},
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    // P1-3: previewTakeover 返回的 warnings 必须经过 redactor 脱敏且去重
    const previewWarn = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "opencode",
      dimensions: ["providers"],
    });
    assert.equal(previewWarn.allowed, true);
    if (!previewWarn.allowed) throw new Error("unexpected");
    assert.ok(previewWarn.warnings && previewWarn.warnings.length === 1, `重复告警应去重为 1 条: ${JSON.stringify(previewWarn.warnings)}`);
    assert.equal(JSON.stringify(previewWarn).includes(gwSecret), false, "previewTakeover warnings 不得回显明文网关 Token");

    // P1-2: 未登记旧 Key 嵌入 opencode.json options.apiKey 与 magpie/* 指针 + 坏 JSON 片段，整个预览响应零明文
    const unregisteredLegacyKey = "legacy-unregistered-opencode-key-9xK2";
    await fs.writeFile(
      sandbox.paths.opencodeConfigPath(),
      JSON.stringify(
        {
          model: `magpie/${unregisteredLegacyKey}`,
          small_model: `magpie/${unregisteredLegacyKey}`,
          provider: {
            magpie: {
              npm: "@ai-sdk/openai-compatible",
              options: { baseURL: "http://127.0.0.1:3425/v1", apiKey: unregisteredLegacyKey },
              models: {},
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    const previewUnregistered = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "opencode",
      dimensions: ["providers"],
    });
    assert.equal(previewUnregistered.allowed, true);
    if (!previewUnregistered.allowed) throw new Error("unexpected");
    assert.ok((previewUnregistered.warnings?.length ?? 0) >= 1, "未映射 magpie/* 应保留并输出告警");
    assert.equal(
      JSON.stringify(previewUnregistered).includes(unregisteredLegacyKey),
      false,
      "未登记旧 Key 不得出现在预览 warnings 或 files diff 中",
    );

    const malformedSnippet = "brokenSecretFragment_9qZ4";
    await fs.writeFile(sandbox.paths.opencodeConfigPath(), malformedSnippet, "utf8");
    const previewParseErr = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "opencode",
      dimensions: ["providers"],
    });
    assert.equal(previewParseErr.allowed, false);
    if (previewParseErr.allowed) throw new Error("unexpected");
    assert.equal(previewParseErr.code, "PARSE_ERROR");
    assert.equal(
      previewParseErr.message.includes(malformedSnippet),
      false,
      "PARSE_ERROR 拒绝消息绝不能回显原始坏 JSON 文本片段",
    );

    // P1-4: 锁内预加载后、snapshot_create 落盘前发生外部文件漂移，必须在创建快照目录前拦截并返回 PREVIEW_STALE
    const previewValid = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "claude",
      dimensions: ["providers"],
    });
    assert.equal(previewValid.allowed, true);
    if (!previewValid.allowed) throw new Error("unexpected");

    const snapshotsBefore = await listDirEntriesSafe(sandbox.paths.snapshotsDir());
    const claudeSettingsPath = sandbox.paths.claudeSettingsPath();
    const unsubDrift = sandbox.faults.addRule({
      stage: "snapshot_create",
      onHit: async () => {
        await fs.mkdir(path.dirname(claudeSettingsPath), { recursive: true });
        await fs.writeFile(claudeSettingsPath, JSON.stringify({ driftedInSnapshotStage: true }, null, 2), "utf8");
      },
    });
    const staleRes = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-p14-snapshot-drift",
      targetId: "claude",
      dimensions: ["providers"],
      expectedFiles: previewValid.expectedFiles,
      planFingerprint: previewValid.planFingerprint,
    });
    unsubDrift();

    assert.equal(staleRes.status, "rejected", `snapshot_create 前文件漂移必须拒绝: ${JSON.stringify(staleRes)}`);
    if (staleRes.status !== "rejected") throw new Error("unexpected");
    assert.equal(staleRes.code, "PREVIEW_STALE");
  } finally {
    await upstream.close();
    await sandbox.cleanup();
  }
});

test("CR P1-4 · 物理写锁等待期间网关端口切换，takeover 入锁后拒绝 PREVIEW_STALE 且零写盘", async () => {
  const upstream = await startLocalUpstreamStub();
  const sandbox = await createTestSandbox({ runId: "cr-p14-port-drift-in-lock" });
  try {
    await seedDataPccux005(sandbox);
    const runtime = sandbox.createServer({ initialPort: 0 });
    await runtime.readyPromise;
    const initialPort = runtime.getStatus().activePort;
    assert.ok(initialPort !== null, "初始网关端口必须已就绪");
    await seedProvidersCatalog(sandbox, upstream.port, "full");

    const gatewayToken = runtime.ctx.secrets.getGatewayToken().token;
    sandbox.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR] = gatewayToken;

    const preview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "claude",
      dimensions: ["providers"],
    });
    assert.equal(preview.allowed, true);
    if (!preview.allowed) throw new Error("unexpected");
    assert.ok(preview.planFingerprint, "previewTakeover 必须返回 planFingerprint");

    const claudeSettingsPath = sandbox.paths.claudeSettingsPath();
    const targetBefore = await readSha256Safe(claudeSettingsPath);
    const snapshotsBefore = await listDirEntriesSafe(sandbox.paths.snapshotsDir());
    const journalBefore = await readSha256Safe(sandbox.paths.txJournalPath());
    sandbox.clearWriteEvents();

    // 1. 先外部持有与 claude 目标文件重合的物理文件写锁
    let externalLockEntered!: () => void;
    let releaseExternalLock!: () => void;
    const externalLockEnteredPromise = new Promise<void>((resolve) => {
      externalLockEntered = resolve;
    });
    const releaseExternalLockPromise = new Promise<void>((resolve) => {
      releaseExternalLock = resolve;
    });
    const externalHolderPromise = sharedFileWriteLockRegistry.withLock(claudeSettingsPath, async () => {
      externalLockEntered();
      await releaseExternalLockPromise;
    });
    await externalLockEnteredPromise;

    // 2. 在物理写锁被外部持有期间发起 takeover，并观测其已进入目标锁准备等物理锁
    let takeoverEnteredTargetLock!: () => void;
    const takeoverEnteredTargetLockPromise = new Promise<void>((resolve) => {
      takeoverEnteredTargetLock = resolve;
    });
    const removeFaultRule = sandbox.faults.addRule({
      stage: "lock_entered",
      opId: "op-cr-p14-port-drift",
      targetId: "claude",
      maxHits: 1,
      onHit: () => {
        takeoverEnteredTargetLock();
      },
    });

    let takeoverResolvedBeforeUnlock = false;
    const takeoverPromise = sandbox.host
      .invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        opId: "op-cr-p14-port-drift",
        targetId: "claude",
        dimensions: ["providers"],
        expectedFiles: preview.expectedFiles,
        planFingerprint: preview.planFingerprint,
      })
      .then((res) => {
        takeoverResolvedBeforeUnlock = true;
        return res;
      });

    await takeoverEnteredTargetLockPromise;
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(takeoverResolvedBeforeUnlock, false, "物理写锁被占用期间 takeover 必须阻塞等待");

    // 3. 等锁期间重启本地网关并切换监听端口，随后释放物理写锁
    const restarted = await runtime.restartHttp(0);
    assert.ok(restarted.activePort !== null && restarted.activePort !== initialPort, "重启后本地网关端口必须发生切换");
    assert.equal(takeoverResolvedBeforeUnlock, false, "端口切换完成前物理写锁尚未释放，takeover 不得抢跑返回");

    releaseExternalLock();
    removeFaultRule();
    await externalHolderPromise;

    const staleRes = await takeoverPromise;
    assert.equal(staleRes.status, "rejected", `等锁期间端口漂移必须被拒绝: ${JSON.stringify(staleRes)}`);
    if (staleRes.status !== "rejected") throw new Error("unexpected");
    assert.equal(staleRes.code, "PREVIEW_STALE");
    assert.equal(sandbox.writeEvents.length, 0, "PREVIEW_STALE 拒绝分支严禁触发任何受管写事件");
    assert.equal(await readSha256Safe(claudeSettingsPath), targetBefore, "目标文件 SHA-256 必须零变化");
    assert.deepEqual(await listDirEntriesSafe(sandbox.paths.snapshotsDir()), snapshotsBefore, "快照目录必须零新增");
    assert.equal(await readSha256Safe(sandbox.paths.txJournalPath()), journalBefore, "tx-journal.json 必须零写入");
  } finally {
    await upstream.close();
    await sandbox.cleanup();
  }
});

test("CR P1-5 · restore 持物理锁期间并发提交旧锚点 Hooks 更新必须严格串行等待并返 PREVIEW_STALE", async () => {
  const upstream = await startLocalUpstreamStub();
  const sandbox = await createTestSandbox({ runId: "cr-p15-restore-hooks-serial" });
  try {
    const claudeSettingsPath = sandbox.paths.claudeSettingsPath();
    await seedJson(claudeSettingsPath, {
      theme: "dark",
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            _source: "user",
            customMeta: "keep",
            hooks: [{ type: "command", command: "echo claude-user-orig" }],
          },
        ],
      },
      permissions: { allow: ["Read"] },
      env: {
        ANTHROPIC_BASE_URL: "http://127.0.0.1:3425",
        ANTHROPIC_AUTH_TOKEN: "magpie-secret-token-value",
        CUSTOM_KEEP: "preserve-me",
      },
    });
    const preTakeoverSha = await readSha256Safe(claudeSettingsPath);
    assert.ok(preTakeoverSha !== null);

    const runtime = sandbox.createServer({ initialPort: 0 });
    await runtime.readyPromise;
    await seedProvidersCatalog(sandbox, upstream.port, "full");
    sandbox.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR] = runtime.ctx.secrets.getGatewayToken().token;

    // 1. 先执行一次 Claude takeover 产生合法快照并改变 settings.json 内容
    const tkPreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "claude",
      dimensions: ["providers"],
    });
    assert.equal(tkPreview.allowed, true);
    if (!tkPreview.allowed) throw new Error("unexpected");
    const tkRes = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-cr-p15-takeover",
      targetId: "claude",
      dimensions: ["providers"],
      expectedFiles: tkPreview.expectedFiles,
      planFingerprint: tkPreview.planFingerprint,
    });
    assert.equal(tkRes.status, "committed");
    if (tkRes.status !== "committed") throw new Error("unexpected");
    const takeoverSnapshotId = tkRes.snapshotId;

    // 2. 基于接管后状态执行 Hooks 预览，获取旧 expectedFileSha256 与 previewDigest
    const listed = await sandbox.host.invokeRpc<
      Record<string, never>,
      {
        ok: true;
        cliGroups: Array<{
          groupId: string;
          targetId: string;
          owner: string;
          locked: boolean;
          entries: Array<Record<string, unknown>>;
        }>;
      }
    >("pcc.hooks.list", {});
    const claudeUserGroup = listed.cliGroups.find((g) => g.targetId === "claude" && g.owner === "user" && !g.locked);
    assert.ok(claudeUserGroup, "必须扫描出 Claude 用户钩子组");

    const nextHooksEntries = claudeUserGroup.entries.map((entry) => {
      const clone = structuredClone(entry);
      (clone.hooks as Array<Record<string, unknown>>)[0]!.command = "echo claude-user-stale-update";
      return clone;
    });
    const hooksPreview = await sandbox.host.invokeRpc<
      unknown,
      | { ok: true; allowed: true; expectedFileSha256: string; previewDigest: string }
      | { ok: false; code: string; message: string }
    >("pcc.hooks.preview_cli_group", {
      groupId: claudeUserGroup.groupId,
      targetId: "claude",
      entries: nextHooksEntries,
    });
    assert.equal(hooksPreview.ok, true);
    if (!hooksPreview.ok) throw new Error("unexpected");

    // 3. 在 restore 物理写锁内（restore_pre_image 阶段）设置屏障，再并发发起携带旧锚点的 update_cli_group
    let restoreEnteredLock!: () => void;
    let releaseRestoreLock!: () => void;
    const restoreEnteredPromise = new Promise<void>((resolve) => {
      restoreEnteredLock = resolve;
    });
    const releaseRestorePromise = new Promise<void>((resolve) => {
      releaseRestoreLock = resolve;
    });
    const removeRestoreRule = sandbox.faults.addRule({
      stage: "restore_pre_image",
      opId: "op-cr-p15-restore",
      targetId: "claude",
      maxHits: 1,
      onHit: async () => {
        restoreEnteredLock();
        await releaseRestorePromise;
      },
    });

    const restorePromise = sandbox.host.invokeRpc<unknown, RestoreOutput>("pcc.cli.restore", {
      opId: "op-cr-p15-restore",
      snapshotId: takeoverSnapshotId,
    });
    await restoreEnteredPromise;

    let hooksResolvedBeforeRestoreRelease = false;
    const hooksPromise = sandbox.host
      .invokeRpc<unknown, { ok: true; snapshotId: string } | { ok: false; code: string; message: string }>(
        "pcc.hooks.update_cli_group",
        {
          groupId: claudeUserGroup.groupId,
          targetId: "claude",
          entries: nextHooksEntries,
          expectedFileSha256: hooksPreview.expectedFileSha256,
          expectedPreviewDigest: hooksPreview.previewDigest,
        },
      )
      .then((res) => {
        hooksResolvedBeforeRestoreRelease = true;
        return res;
      });

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(hooksResolvedBeforeRestoreRelease, false, "restore 持有物理写锁期间，同文件 Hooks 更新必须严格串行等待");

    releaseRestoreLock();
    removeRestoreRule();

    const [restoreRes, hooksRes] = await Promise.all([restorePromise, hooksPromise]);
    assert.equal(restoreRes.status, "restored", `restore 必须成功还原: ${JSON.stringify(restoreRes)}`);
    assert.equal(hooksRes.ok, false, "携带旧 expectedFileSha256 的后发 Hooks 提交必须被拒绝");
    if (!hooksRes.ok) {
      assert.equal(hooksRes.code, "PREVIEW_STALE");
    }
    assert.equal(await readSha256Safe(claudeSettingsPath), preTakeoverSha, "还原后的 claude/settings.json 必须与接管前字节一致且未被 Hooks 污染");
    const restoredJson = JSON.parse(await fs.readFile(claudeSettingsPath, "utf8")) as {
      env: { ANTHROPIC_BASE_URL: string };
      hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
    };
    assert.equal(restoredJson.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:3425");
    assert.equal(restoredJson.hooks.PreToolUse[0]?.hooks[0]?.command, "echo claude-user-orig");
  } finally {
    await upstream.close();
    await sandbox.cleanup();
  }
});

// ============================================================================
// Phase 3 · 适配器增强回归：Paseo 动态目录/漂移、AGY inline-only/远端同名保护、三口径一致与 5 CLI Token 漂移零回显
// ============================================================================
test("P3-ADAPTER-01 · Paseo 动态读取启用目录（无 group/normal 硬编码）、端口/纪元漂移检测与 resolveEffectiveProbes", async () => {
  const sandbox = await createTestSandbox({ runId: "p3-paseo-dynamic" });
  const upstream = await startLocalUpstreamStub();
  try {
    const runtime = sandbox.createServer({ initialPort: 0 });
    await runtime.readyPromise;
    const activePort = runtime.httpServer.getActivePort()!;
    const gwToken = runtime.ctx.secrets.getGatewayToken().token;
    sandbox.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR] = gwToken;

    // 仅注册自定义路由组 group/custom-fast（不创建 group/normal）
    const acct = await sandbox.host.invokeRpc<unknown, { ok: true; account: { accountId: string } }>(
      "pcc.providers.upsert_account",
      {
        label: "Custom Upstream",
        protocol: "openai_chat",
        baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
        apiKey: "sk-p3-paseo-custom-key",
        models: ["custom-fast-model"],
      },
    );
    await sandbox.host.invokeRpc("pcc.providers.upsert_group", {
      name: "Custom Fast",
      modelAlias: "group/custom-fast",
      disabled: false,
      members: [{ accountId: acct.account.accountId, upstreamModel: "custom-fast-model" }],
    });

    // Paseo 从 Missing 新建接管：必须动态采用 pcc/group/custom-fast，而非硬编码 pcc/group/normal
    const preview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "paseo",
      dimensions: ["providers"],
    });
    assert.equal(preview.allowed, true);
    if (!preview.allowed) throw new Error("unexpected");
    const takeover = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-p3-paseo-dyn",
      targetId: "paseo",
      dimensions: ["providers"],
      expectedFiles: preview.expectedFiles,
    });
    assert.equal(takeover.status, "committed");

    const paseoDoc = JSON.parse(await fs.readFile(sandbox.paths.paseoConfigPath(), "utf8")) as {
      agents: { metadataGeneration: { providers: Array<{ provider: string; model: string }>; pccGateway?: unknown } };
    };
    assert.equal(paseoDoc.agents.metadataGeneration.providers[0]?.model, "pcc/group/custom-fast", "应动态选取启用路由组而非硬编码 pcc/group/normal");
    assert.equal("pccGateway" in paseoDoc.agents.metadataGeneration, false, "不得将私有字段 pccGateway 写入 ~/.paseo/config.json（会触发 Paseo strict schema 启动失败）");
    const paseoGwState = JSON.parse(await fs.readFile(sandbox.paths.paseoGatewayStatePath(), "utf8")) as {
      baseUrl: string;
      port: number;
      tokenEpoch: number;
    };
    assert.equal(paseoGwState.port, activePort);
    assert.equal(paseoGwState.baseUrl, `http://127.0.0.1:${activePort}/v1`);

    const paseoAdapter = runtime.ctx.adapters.get("paseo")!;
    // 1) 正常态 inspect 为 TakenOver 且 resolveEffectiveProbes 返回有效 token
    const okInspect = await paseoAdapter.inspect(activePort, runtime.ctx.secrets.getGatewayToken().epoch, gwToken);
    assert.equal(okInspect.status, "TakenOver");
    const okProbes = await paseoAdapter.resolveEffectiveProbes!(activePort);
    assert.equal(okProbes.length, 1);
    assert.equal(okProbes[0]?.endpointPath, "/v1/models");
    assert.equal(okProbes[0]?.token, gwToken);
    assert.equal(okProbes[0]?.reason, undefined);

    // 2) 端口漂移检测（activePort + 1）
    const portDriftInspect = await paseoAdapter.inspect(activePort + 1, runtime.ctx.secrets.getGatewayToken().epoch, gwToken);
    assert.equal(portDriftInspect.status, "Drifted", "端口变化必须检出 Paseo Drifted");
    const driftProbes = await paseoAdapter.resolveEffectiveProbes!(activePort + 1);
    assert.equal(driftProbes[0]?.token, "", "端口漂移时探针不得返回可用 token");
    assert.ok(driftProbes[0]?.reason, "端口漂移时必须说明阻断原因");

    // 3) Token 纪元漂移检测（epoch + 1）
    const epochDriftInspect = await paseoAdapter.inspect(activePort, runtime.ctx.secrets.getGatewayToken().epoch + 1, gwToken);
    assert.equal(epochDriftInspect.status, "Drifted", "Token 纪元变更必须检出 Paseo Drifted");

    // 4) 历史残留 pccGateway 检出 Drifted 并在重新接管时自动剥离
    const pollutedDoc = JSON.parse(await fs.readFile(sandbox.paths.paseoConfigPath(), "utf8")) as {
      agents: { metadataGeneration: Record<string, unknown> };
    };
    pollutedDoc.agents.metadataGeneration.pccGateway = {
      baseUrl: `http://127.0.0.1:${activePort}/v1`,
      port: activePort,
      tokenEpoch: runtime.ctx.secrets.getGatewayToken().epoch,
    };
    await fs.writeFile(sandbox.paths.paseoConfigPath(), `${JSON.stringify(pollutedDoc, null, 2)}\n`, "utf8");
    const pollutedInspect = await paseoAdapter.inspect(activePort, runtime.ctx.secrets.getGatewayToken().epoch, gwToken);
    assert.equal(pollutedInspect.status, "Drifted", "config.json 残留 pccGateway 必须检出 Drifted");
    const cleanPreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "paseo",
      dimensions: ["providers"],
    });
    assert.equal(cleanPreview.allowed, true);
    if (!cleanPreview.allowed) throw new Error("unexpected");
    const cleanTakeover = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-p3-paseo-clean-legacy",
      targetId: "paseo",
      dimensions: ["providers"],
      expectedFiles: cleanPreview.expectedFiles,
    });
    assert.equal(cleanTakeover.status, "committed");
    const cleanedDoc = JSON.parse(await fs.readFile(sandbox.paths.paseoConfigPath(), "utf8")) as {
      agents: { metadataGeneration: Record<string, unknown> };
    };
    assert.equal("pccGateway" in cleanedDoc.agents.metadataGeneration, false, "重新接管后必须自动剥离残留 pccGateway");

    // 5) strict schema 预校验门禁：除已剥离的 pccGateway 外，其他未知键必须在写盘前拦截并保持原文件字节不变
    const unknownKeyDoc = JSON.parse(await fs.readFile(sandbox.paths.paseoConfigPath(), "utf8")) as {
      agents: { metadataGeneration: Record<string, unknown> };
    };
    unknownKeyDoc.agents.metadataGeneration.unexpectedFutureKey = { bad: true };
    const beforeRejectText = `${JSON.stringify(unknownKeyDoc, null, 2)}\n`;
    await fs.writeFile(sandbox.paths.paseoConfigPath(), beforeRejectText, "utf8");
    await assert.rejects(
      () =>
        paseoAdapter.applyTakeover(["providers"], {
          opId: "op-p3-paseo-strict-reject",
          activePort,
          gatewayTokenEpoch: runtime.ctx.secrets.getGatewayToken().epoch,
          gatewayToken: gwToken,
          redactor: runtime.ctx.redactor,
          fsOptions: {},
        } as never),
      /STRICT_SCHEMA_ERROR.*unexpectedFutureKey/,
    );
    assert.equal(
      await fs.readFile(sandbox.paths.paseoConfigPath(), "utf8"),
      beforeRejectText,
      "strict schema 拦截时严禁修改 ~/.paseo/config.json",
    );
  } finally {
    await upstream.close();
    await sandbox.cleanup();
  }
});

test("P3-ADAPTER-02 · AGY inline-only warning + Token 漂移检出零回显，且 agy/opencode/pi 仅删本地 Magpie 绝不误删远端同名服务", async () => {
  const sandbox = await createTestSandbox({ runId: "p3-agy-remote-magpie" });
  try {
    const runtime = sandbox.createServer({ initialPort: 0 });
    await runtime.readyPromise;
    const activePort = runtime.httpServer.getActivePort()!;
    const initialToken = runtime.ctx.secrets.getGatewayToken().token;
    sandbox.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR] = initialToken;

    const remoteMagpieUrl = "https://remote-magpie.example.com/mcp";
    await seedJson(sandbox.paths.agyMcpConfigPath(), {
      mcpServers: {
        magpie: { url: remoteMagpieUrl }, // 远端同名非 Magpie 服务：必须保留
        local3425: { url: "http://127.0.0.1:3425/mcp/agy" }, // 本地 3425：必须清理
      },
    });
    await seedJson(sandbox.paths.opencodeConfigPath(), {
      mcp: {
        magpie: { type: "remote", url: remoteMagpieUrl, enabled: true }, // 远端同名非 Magpie 服务：必须保留
        legacy3425: { type: "remote", url: "http://127.0.0.1:3425/mcp/opencode", enabled: true },
      },
    });
    await seedJson(sandbox.paths.piMcpPath(), {
      mcpServers: {
        magpie: { url: remoteMagpieUrl }, // 远端同名非 Magpie 服务：必须保留
        legacy3425: { url: "http://127.0.0.1:3425/mcp/pi" },
      },
    });

    // 1) AGY preview 在 useEnvRef=true 时返回 inline-only warning，且接管后保留远端 magpie、清理本地 3425
    const agyPrev = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "agy",
      dimensions: ["mcp"],
    });
    assert.equal(agyPrev.allowed, true);
    if (!agyPrev.allowed) throw new Error("unexpected");
    assert.ok(agyPrev.warnings?.some((w) => w.includes("inline-only")), "AGY preview 必须返回 inline-only warning");
    const agyTx = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-p3-agy-remote",
      targetId: "agy",
      dimensions: ["mcp"],
      expectedFiles: agyPrev.expectedFiles,
    });
    assert.equal(agyTx.status, "committed");
    const agyJson = JSON.parse(await fs.readFile(sandbox.paths.agyMcpConfigPath(), "utf8")) as { mcpServers: Record<string, { url?: string }> };
    assert.equal(agyJson.mcpServers.magpie?.url, remoteMagpieUrl, "AGY 绝不得误删远端同名 magpie 服务");
    assert.equal(agyJson.mcpServers.local3425, undefined, "AGY 必须清理本地 3425 项");

    // 2) OpenCode & Pi 接管 MCP 同样保留远端同名 magpie，仅清理本地 3425
    for (const targetId of ["opencode", "pi"] as const) {
      const prev = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
        targetId,
        dimensions: ["mcp"],
      });
      assert.equal(prev.allowed, true);
      if (!prev.allowed) throw new Error("unexpected");
      const tx = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        opId: `op-p3-${targetId}-remote`,
        targetId,
        dimensions: ["mcp"],
        expectedFiles: prev.expectedFiles,
      });
      assert.equal(tx.status, "committed");
    }
    const ocJson = JSON.parse(await fs.readFile(sandbox.paths.opencodeConfigPath(), "utf8")) as { mcp: Record<string, { url?: string }> };
    assert.equal(ocJson.mcp.magpie?.url, remoteMagpieUrl, "OpenCode 绝不得误删远端同名 magpie 服务");
    assert.equal(ocJson.mcp.legacy3425, undefined, "OpenCode 必须清理本地 3425 项");
    const piJson = JSON.parse(await fs.readFile(sandbox.paths.piMcpPath(), "utf8")) as { mcpServers: Record<string, { url?: string }> };
    assert.equal(piJson.mcpServers.magpie?.url, remoteMagpieUrl, "Pi 绝不得误删远端同名 magpie 服务");
    assert.equal(piJson.mcpServers.legacy3425, undefined, "Pi 必须清理本地 3425 项");

    // 3) 轮换网关 Token 后，AGY 静态内联 Token 必须被 inspect 检出 Drifted，且零明文回显
    await sandbox.host.invokeRpc("pcc.runtime.rotate_token", {});
    const rotatedToken = runtime.ctx.secrets.getGatewayToken().token;
    assert.notEqual(rotatedToken, initialToken);
    const agyScan = await sandbox.host.invokeRpc<unknown, { ok: true; targets: Array<{ targetId: string; status: string; notes: string[] }> }>(
      "pcc.cli.scan",
      { targetId: "agy" },
    );
    assert.equal(agyScan.targets[0]?.status, "Drifted", "轮换 Token 后 AGY 必须检出 Drifted");
    const scanDump = JSON.stringify(agyScan);
    assert.equal(scanDump.includes(initialToken), false, "scan 严禁回显旧明文 Token");
    assert.equal(scanDump.includes(rotatedToken), false, "scan 严禁回显新明文 Token");
    assert.ok(activePort > 0);
  } finally {
    await sandbox.cleanup();
  }
});

test("P3-ADAPTER-03 · OpenCode/Pi 自定义默认模型三口径一致，且 5 个外部 CLI 在 Token 不匹配时均检出漂移且零明文回显", async () => {
  const sandbox = await createTestSandbox({ runId: "p3-tri-parity-and-token-drift" });
  const upstream = await startLocalUpstreamStub();
  try {
    const runtime = sandbox.createServer({ initialPort: 0 });
    await runtime.readyPromise;
    const activePort = runtime.httpServer.getActivePort()!;
    await seedProvidersCatalog(sandbox, upstream.port, "full");
    const gwToken = runtime.ctx.secrets.getGatewayToken().token;
    sandbox.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR] = gwToken;

    // 1) 为 OpenCode 与 Pi 准备自定义非 magpie 默认模型配置并完成双维接管
    await seedJson(sandbox.paths.opencodeConfigPath(), {
      model: "custom/my-special-model",
      provider: {
        custom: { options: { baseURL: "https://custom.example.com/v1", apiKey: "custom-k" } },
      },
    });
    await seedJson(sandbox.paths.piModelsPath(), {
      providers: {
        custom: { baseUrl: "https://custom.example.com/v1", api: "openai-completions", models: [{ id: "my-pi-model", name: "My Pi" }] },
      },
    });
    await seedJson(sandbox.paths.piSettingsPath(), {
      defaultProvider: "custom",
      defaultModel: "custom/my-pi-model",
    });

    const targetsToTakeover: Array<{ id: ManagedTargetId; dims: TakeoverDimension[] }> = [
      { id: "agy", dims: ["mcp"] },
      { id: "codex", dims: ["providers", "mcp"] },
      { id: "claude", dims: ["providers", "mcp"] },
      { id: "pi", dims: ["providers", "mcp"] },
      { id: "opencode", dims: ["providers", "mcp"] },
    ];
    for (const item of targetsToTakeover) {
      const prev = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
        targetId: item.id,
        dimensions: item.dims,
      });
      assert.equal(prev.allowed, true, `${item.id} preview 应允许`);
      if (!prev.allowed) throw new Error("unexpected");
      const tx = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        opId: `op-p3-takeover-${item.id}`,
        targetId: item.id,
        dimensions: item.dims,
        expectedFiles: prev.expectedFiles,
      });
      assert.equal(tx.status, "committed", `${item.id} takeover 应成功`);
    }

    // 2) 验证 OpenCode & Pi 自定义默认模型下 inspect / verifyEffectiveConfig / resolveEffectiveProbes 三口径一致通过
    const epoch = runtime.ctx.secrets.getGatewayToken().epoch;
    for (const id of ["opencode", "pi"] as const) {
      const adapter = runtime.ctx.adapters.get(id)!;
      const insp = await adapter.inspect(activePort, epoch, gwToken);
      assert.equal(insp.status, "TakenOver", `${id} 自定义默认模型 inspect 必须为 TakenOver`);
      const verified = await adapter.verifyEffectiveConfig(["providers", "mcp"], activePort, gwToken);
      assert.equal(verified.ok, true, `${id} 自定义默认模型 verifyEffectiveConfig 必须通过`);
      const probes = await adapter.resolveEffectiveProbes!(activePort);
      assert.equal(probes.length, 2);
      for (const probe of probes) {
        assert.equal(probe.token, gwToken, `${id}.${probe.dimension} resolveEffectiveProbes 必须解析出有效 Token`);
        assert.equal(probe.reason, undefined, `${id}.${probe.dimension} resolveEffectiveProbes 不应有阻断原因`);
      }
    }

    // 3) 注入错误 env Token + 轮换网关 Token，验证全部 5 个外部 CLI 均检出 Drifted 且零明文回显
    const wrongEnvToken = "pcc_stale_wrong_env_token_secret_999888";
    sandbox.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR] = wrongEnvToken;
    await sandbox.host.invokeRpc("pcc.runtime.rotate_token", {});
    const newGwToken = runtime.ctx.secrets.getGatewayToken().token;

    const scanAfterDrift = await sandbox.host.invokeRpc<
      unknown,
      { ok: true; targets: Array<{ targetId: ManagedTargetId; status: string; notes: string[] }> }
    >("pcc.cli.scan", {});
    for (const cliId of ["agy", "codex", "claude", "pi", "opencode"] as const) {
      const t = scanAfterDrift.targets.find((item) => item.targetId === cliId);
      assert.equal(t?.status, "Drifted", `${cliId} 在 Token 不匹配时必须检出 Drifted`);
    }
    const serializedScan = JSON.stringify(scanAfterDrift);
    for (const secretVal of [gwToken, wrongEnvToken, newGwToken]) {
      assert.equal(serializedScan.includes(secretVal), false, "scan 结果严禁回显任何明文网关或错误 env Token");
    }
  } finally {
    await upstream.close();
    await sandbox.cleanup();
  }
});

test("P3-CR-P1-3 · 空目录接管 OpenCode（无顶层 model）下 inspect / 无 ctx verifyEffectiveConfig / resolveEffectiveProbes 三口径一致通过", async () => {
  const sandbox = await createTestSandbox({ runId: "p3-opencode-empty-catalog-parity" });
  try {
    const runtime = sandbox.createServer({ initialPort: 0 });
    await runtime.readyPromise;
    const activePort = runtime.httpServer.getActivePort()!;
    const gwToken = runtime.ctx.secrets.getGatewayToken().token;
    const epoch = runtime.ctx.secrets.getGatewayToken().epoch;
    sandbox.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR] = gwToken;

    // 刻意不注册任何 Provider/Group（空目录），对缺失顶层 model 的 OpenCode 执行双维接管
    await seedJson(sandbox.paths.opencodeConfigPath(), {});

    const preview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "opencode",
      dimensions: ["providers", "mcp"],
    });
    assert.equal(preview.allowed, true);
    if (!preview.allowed) throw new Error("unexpected");

    const takeover = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-p3-opencode-empty-catalog",
      targetId: "opencode",
      dimensions: ["providers", "mcp"],
      expectedFiles: preview.expectedFiles,
      planFingerprint: preview.planFingerprint,
    });
    assert.equal(takeover.status, "committed");

    const written = JSON.parse(await fs.readFile(sandbox.paths.opencodeConfigPath(), "utf8")) as Record<string, unknown>;
    assert.equal(written.model, undefined, "空目录接管 OpenCode 必须合法省略顶层 model（不伪造默认模型）");

    const adapter = runtime.ctx.adapters.get("opencode")!;
    // 1) inspect 通过
    const inspected = await adapter.inspect(activePort, epoch, gwToken);
    assert.equal(inspected.status, "TakenOver");
    assert.equal(inspected.dimensionStatuses.providers, "taken_over");
    assert.equal(inspected.dimensionStatuses.mcp, "taken_over");

    // 2) 无 ctx 调用 verifyEffectiveConfig（与 retirement.ts:445 一致）必须通过
    const verifiedNoCtx = await adapter.verifyEffectiveConfig(["providers", "mcp"], activePort, gwToken);
    assert.equal(verifiedNoCtx.ok, true, `无 ctx 读回校验空目录接管 OpenCode 必须通过，实得=${JSON.stringify(verifiedNoCtx)}`);

    // 3) resolveEffectiveProbes 通过且返回有效 Token
    const probes = await adapter.resolveEffectiveProbes!(activePort);
    assert.equal(probes.length, 2);
    for (const probe of probes) {
      assert.equal(probe.token, gwToken, `opencode.${probe.dimension} 探针必须返回有效 Token`);
      assert.equal(probe.reason, undefined, `opencode.${probe.dimension} 探针不应出现阻断原因`);
    }
  } finally {
    await sandbox.cleanup();
  }
});
