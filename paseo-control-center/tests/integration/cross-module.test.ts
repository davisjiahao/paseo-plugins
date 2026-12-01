import assert from "node:assert/strict"; // 引入严格断言库校验跨模块集成不变量
import crypto from "node:crypto"; // 引入哈希工具验证只读外部文件零变动
import fs from "node:fs/promises"; // 引入异步文件系统 API 递归扫描沙箱产物与权限
import http, { type IncomingMessage, type ServerResponse } from "node:http"; // 引入原生 HTTP 构造本地上游桩与发请求
import type { AddressInfo } from "node:net"; // 引入地址类型提取动态回环端口
import path from "node:path"; // 引入路径工具拼接与判定沙箱文件
import { Readable } from "node:stream"; // 引入 Readable.toWeb 构造零代理回环 SSE 流式响应供 CR-S16-R2 实测
import test from "node:test"; // 引入 Node 原生串行测试运行器
import { createControlCenterServer } from "../../index.server"; // 引入 PCC 服务端入口测试非回环绑定拒绝
import { maskSecret } from "../../server/core/redactor"; // 引入短凭据全掩码函数验证 <8 字符规则
import { sha256Buffer } from "../../server/core/atomic-fs"; // 引入 SHA-256 工具校验源目录与文件完整性
import type { ManagedTargetId, PreviewTakeoverResult } from "../../shared/types"; // 引入受管目标与预览返回类型
import { createData003SecretsFixture, seedData001MigratableAll } from "../core/helpers/fixtures"; // 复用 T0 共享确定性夹具
import { createTestSandbox } from "../core/helpers/sandbox"; // 复用 T0 强隔离沙箱
import {
  createHttpAuditState,
  evaluateHttpZeroLeakAudit,
  trackHttpResponseForAudit,
} from "../e2e/http-audit.mjs"; // 引入 E2E 生产 HTTP/SSE 零泄露审计辅助模块做 CR-S16-R2 反例与正例单测
import { createHttpMcpFixture } from "../mcp/fixtures/http-sse-servers"; // 复用 M2 本地 HTTP MCP 上游桩

// 改动原因：新增 M5 跨模块集成测试套件（TC-PCC-pcc-007 / 009 / 024）；业务背景：在全量 T0+M1+M2+M3+M4 真实挂载环境下端到端验证凭据全盘零泄露、数据面全路径 Bearer 鉴权与管理路由隔离、以及 M2→M4 实时 Magpie 退场联动（04-test-plan.md §5.2）；影响范围：paseo-control-center/tests/integration/cross-module.test.ts

interface HttpResp { // 统一本地 HTTP 响应观测结果
  status: number; // HTTP 状态码
  headers: http.IncomingHttpHeaders; // 响应头映射
  body: string; // 原始响应体文本
}

async function rawHttpRequest(options: { // 发送原生 127.0.0.1 HTTP 请求（不自动跟随或注入额外凭据）
  port: number;
  method: string;
  pathname: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<HttpResp> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1", // 严格回环请求
        port: options.port, // 目标端口
        path: options.pathname, // 请求路径
        method: options.method, // HTTP 方法
        headers: options.headers, // 自定义请求头
        timeout: 4000, // 单请求超时保护
      },
      (res) => {
        const chunks: Buffer[] = []; // 累积响应字节块
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))); // 收集分片
        res.on("end", () => { // 响应结束返回完整内容
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => { // 超时销毁请求并报错
      req.destroy(new Error(`HTTP timeout: ${options.method} ${options.pathname}`));
    });
    req.on("error", reject); // 网络异常上抛
    if (options.body !== undefined) { // 写入可选请求体
      req.write(options.body);
    }
    req.end(); // 提交请求
  });
}

async function collectAllFilesRecursively(rootDir: string): Promise<string[]> { // 递归遍历沙箱目录收集全部普通文件路径
  const results: string[] = []; // 累积文件路径列表
  const walk = async (dir: string): Promise<void> => { // 深度优先目录遍历
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []); // 容错读取目录项
    for (const entry of entries) { // 逐项分类处理
      const fullPath = path.join(dir, entry.name); // 拼接完整路径
      if (entry.isDirectory()) { // 子目录继续递归
        await walk(fullPath);
      } else if (entry.isFile()) { // 仅收集普通文件（绝不跟随软链逃逸）
        results.push(fullPath);
      }
    }
  };
  await walk(rootDir); // 从沙箱根启动扫描
  return results; // 返回文件列表
}

interface LeakHit { // 单次特征串泄露命中记录（仅记位置与编码类型，严禁打印凭据原文）
  location: string; // 命中的文件路径或 RPC 名称
  secretLabel: string; // 命中凭据的逻辑标签
  encoding: "plain" | "json_escaped" | "url_encoded" | "base64"; // 命中的编码形态
}

function buildSecretVariants(secret: string): Array<{ encoding: LeakHit["encoding"]; needle: string }> { // 为单条合成凭据派生 4 种常见编码泄露形态
  const jsonEscaped = JSON.stringify(secret).slice(1, -1); // 去掉外层引号后的 JSON 转义串
  return [
    { encoding: "plain", needle: secret }, // 原文明文形态
    { encoding: "json_escaped", needle: jsonEscaped }, // JSON 转义形态
    { encoding: "url_encoded", needle: encodeURIComponent(secret) }, // URL 编码形态
    { encoding: "base64", needle: Buffer.from(secret, "utf8").toString("base64") }, // Base64 编码形态
  ];
}

function scanTextForLeaks( // 在指定文本缓冲区中扫描所有合成凭据的 4 种编码形态
  location: string,
  text: string,
  namedSecrets: ReadonlyArray<{ label: string; value: string }>,
): LeakHit[] {
  const hits: LeakHit[] = []; // 收集命中列表
  for (const item of namedSecrets) { // 遍历每条敏感特征串
    if (!item.value) continue; // 忽略空串
    for (const variant of buildSecretVariants(item.value)) { // 检查全部 4 种编码形态
      if (variant.needle.length >= 6 && text.includes(variant.needle)) { // 命中即记录位置、标签与形态
        hits.push({ location, secretLabel: item.label, encoding: variant.encoding });
      }
    }
  }
  return hits; // 返回全部命中
}

async function startSimpleLlmMock(): Promise<{ // 启动轻量回环上游 LLM 桩并统计被命中次数
  port: number;
  baseUrl: string;
  getHitCount(): number;
  resetHitCount(): void;
  close(): Promise<void>;
}> {
  let hitCount = 0; // 记录上游实际收到的请求次数
  const sockets = new Set<import("node:net").Socket>(); // 追踪连接确保彻底关闭
  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => { // 响应全部兼容 LLM 协议请求
    hitCount += 1; // 累加命中计数
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      const payload = JSON.stringify({
        id: "chatcmpl-pcc-mock",
        object: "chat.completion",
        model: "mock-model",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      });
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(payload);
    });
  });
  server.on("connection", (sock) => { // 登记连接便于销毁
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });
  await new Promise<void>((resolve, reject) => { // 仅监听 127.0.0.1 随机空闲端口
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port; // 提取分配端口
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    getHitCount: () => hitCount,
    resetHitCount: () => {
      hitCount = 0;
    },
    async close() { // 关闭全部连接并释放端口
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function seedMagpieLibraryWithMinimax(libraryPath: string, extraSecretHeader?: string): Promise<string> { // 在沙箱内构造含 minimax(3425) 与未纳管客户端的只读 Magpie library.json
  const doc = {
    version: 1,
    applied: {
      codex: ["minimax"],
      "claude-desktop": ["external-doc"], // 未纳管外部客户端供退场清单提示
    },
    mcp: [
      {
        id: "minimax", // 指向 Magpie 3425 的依赖项
        name: "minimax",
        transport: "http",
        url: "http://127.0.0.1:3425/mcp/magpie/tools/minimax",
        headers: extraSecretHeader
          ? { "X-Client": "pcc-m5", "X-API-Key": extraSecretHeader }
          : { "X-Client": "pcc-m5" },
        agents: ["codex", "agy"],
        hidden: false,
      },
      {
        id: "local-notes", // 普通健康非 3425 HTTP 上游
        name: "local-notes",
        transport: "http",
        url: "http://127.0.0.1:39999/mcp",
        agents: ["codex"],
        hidden: false,
      },
    ],
  };
  await fs.mkdir(path.dirname(libraryPath), { recursive: true }); // 确保父目录存在
  const content = JSON.stringify(doc, null, 2); // 序列化确定性内容
  await fs.writeFile(libraryPath, content, { mode: 0o644 }); // 写入只读样本文件
  return sha256Buffer(content); // 返回原始 SHA-256 供零变化复核
}

test("TC-PCC-pcc-007: 跨全模块凭据隔离、Vault 0600/0700 权限与全盘/RPC/日志四形态零泄露审计", async () => {
  const sandbox = await createTestSandbox({
    runId: "m5-tc007",
    extraEnv: { PASEO_CC_GATEWAY_TOKEN: "env-placeholder-flag-only" }, // 启用原生 env 引用模式避免 CLI 文件出现局部 Bearer 回退
  });

  try {
    // 1. 构造本轮唯一合成敏感特征串（覆盖 Providers API Key、三厂商 OAuth、MCP env/header、Hooks 载荷与 Gateway Token）
    const d003 = createData003SecretsFixture(sandbox.runId);
    const providerApiKey = d003.apiKey;
    const codexOauthAccess = `${d003.oauthAccess}-codex`;
    const claudeOauthRefresh = `${d003.oauthRefresh}-claude`;
    const agyOauthAccess = `${d003.oauthAccess}-agy`;
    const mcpSecretEnv = `sk-mcp-env-secret-${sandbox.runId}-9911`;
    const mcpSecretHeader = `sk-mcp-hdr-secret-${sandbox.runId}-7722`;
    const magpieImportHeaderSecret = `sk-magpie-hdr-secret-${sandbox.runId}-3344`;
    const hookPayloadSecret = `sk-hook-trace-secret-${sandbox.runId}-5566`;
    const legacyCodexInlineSecret = `legacy-codex-inline-secret-${sandbox.runId}-8841`; // 未入 Vault 且无 sk- 前缀的旧目标文件独有私密哨兵（关闭 S16）

    // 2. 扫描器内存正控：先证实 4 种编码形态均能被扫描器稳定检出（杜绝空扫描假绿）
    const positiveControlHits = scanTextForLeaks(
      "memory-positive-control",
      [
        providerApiKey,
        encodeURIComponent(codexOauthAccess),
        Buffer.from(mcpSecretEnv, "utf8").toString("base64"),
      ].join("\n"),
      [
        { label: "providerApiKey", value: providerApiKey },
        { label: "codexOauthAccess", value: codexOauthAccess },
        { label: "mcpSecretEnv", value: mcpSecretEnv },
      ],
    );
    assert.ok(positiveControlHits.length >= 3, "扫描器正控必须准确命中 plain/url_encoded/base64 样本");

    // 3. 在沙箱中准备 6 目标基线（向原 Codex 配置注入非前缀旧私密哨兵）与只读 Magpie library.json，然后挂载完整全模块服务端
    await seedData001MigratableAll(sandbox.paths);
    const codexConfigPath = sandbox.paths.codexConfigPath(); // 获取 Codex 原始配置文件路径
    const codexRawBefore = await fs.readFile(codexConfigPath, "utf8"); // 读取种子配置
    const codexWithLegacySecret = `${codexRawBefore.trimEnd()}\n\n[model_providers.legacy_inline]\nname = "Legacy Inline"\nbase_url = "https://legacy.example.invalid/v1"\napi_key = "${legacyCodexInlineSecret}"\n`; // 注入未入 Vault、无 sk- 前缀的旧私密字段
    await fs.writeFile(codexConfigPath, codexWithLegacySecret, "utf8"); // 写入含旧哨兵的原始基线
    const codexInitialHash = sha256Buffer(Buffer.from(codexWithLegacySecret, "utf8")); // 记录还原前原始字节哈希
    const magpieLibPath = path.join(sandbox.paths.magpieDir(), "library.json");
    const magpieInitialHash = await seedMagpieLibraryWithMinimax(magpieLibPath, magpieImportHeaderSecret);

    const runtime = sandbox.createServer({ initialPort: 0 });
    await runtime.readyPromise;
    const activePort = runtime.getStatus().activePort;
    assert.ok(activePort && activePort > 0, "全模块服务端必须成功绑定回环动态端口");

    // 轮换一次 Gateway Token 触发 secrets.json 原子落盘并获取最新明文值用于泄露扫描
    await sandbox.host.invokeRpc("pcc.runtime.rotate_token", {});
    const gatewayTokenPlain = runtime.ctx.secrets.getGatewayToken().token;
    sandbox.paths.getEnv().PASEO_CC_GATEWAY_TOKEN = gatewayTokenPlain; // 对齐 S04：同步 env 与最新 Vault Token 一致，使 Codex 接管启用原生 env_key 引用模式

    // 4. 向全部业务模块写入敏感凭据并触发全套写入、预览、接管、导入与 Hook 日志路径
    // 4a) Providers API Key 录入
    const upsertProvider = await sandbox.host.invokeRpc<unknown, { ok: boolean }>("pcc.providers.upsert_account", {
      label: "m5-openai-a",
      protocol: "openai_chat",
      baseUrl: "http://127.0.0.1:49991/v1",
      apiKey: providerApiKey,
      models: ["qa-model"],
    });
    assert.equal(upsertProvider.ok, true, "Providers API Key 录入必须成功");

    // 4b) 三厂商 OAuth Token 写入 Vault（并注册到 Redactor 模拟真实 OAuth 交换落盘）
    await runtime.ctx.secrets.set("oauth:codex:o1:access", "oauth_access", codexOauthAccess);
    await runtime.ctx.secrets.set("oauth:claude:o1:refresh", "oauth_refresh", claudeOauthRefresh);
    await runtime.ctx.secrets.set("oauth:antigravity:o1:access", "oauth_access", agyOauthAccess);
    // 验证短值（7 字符 < 8）强制全掩码为 ****
    const maskedShort = maskSecret(d003.shortSecret7);
    assert.equal(maskedShort, "****", "长度 < 8 的短敏感值必须全掩码为 ****");

    // 4c) MCP 上游含敏感 env & header 录入 + Magpie 只读导入
    const upsertMcp = await sandbox.host.invokeRpc<unknown, { ok: boolean }>("pcc.mcp.upsert_server", {
      serverId: "m5-sec-mcp",
      name: "m5-sec-mcp",
      transport: "http",
      enabled: false,
      url: "http://127.0.0.1:49992/mcp",
      env: { API_TOKEN: mcpSecretEnv, PUBLIC_MODE: "sandbox" },
      headers: { Authorization: `Bearer ${mcpSecretHeader}`, "X-Normal": "visible" },
    });
    assert.equal(upsertMcp.ok, true, "含敏感 env/header 的 MCP 上游保存必须成功");

    const importPreview = await sandbox.host.invokeRpc<unknown, { ok: boolean }>("pcc.mcp.import_magpie_preview", {});
    assert.equal(importPreview.ok, true, "Magpie 只读预览必须成功");
    const importApply = await sandbox.host.invokeRpc<unknown, { ok: boolean }>("pcc.mcp.import_magpie_apply", {
      conflictStrategy: "skip",
    });
    assert.equal(importApply.ok, true, "Magpie 导入应用必须成功");

    // 4d) 触发含敏感特征串的 Paseo Hook 执行日志与事件流推送（验证脱敏管线）
    runtime.ctx.redactor.registerSecret(hookPayloadSecret);
    const hooksListInit = await sandbox.host.invokeRpc<unknown, { ok: true; paseoRules: Array<{ ruleId: string }> }>(
      "pcc.hooks.list",
      {},
    );
    const firstRuleId = hooksListInit.paseoRules[0]?.ruleId;
    assert.ok(firstRuleId, "M4 必须内置至少一条 Paseo 生命周期规则");
    await sandbox.host.invokeRpc("pcc.hooks.toggle_paseo_rule", { ruleId: firstRuleId, enabled: true });

    const eventSub = sandbox.host.subscribe("pcc.events.stream", {});
    const registeredHooks = sandbox.host.getRegisteredHooks().filter((h) => h.event.startsWith("hook:"));
    for (const h of registeredHooks) {
      if (typeof h.handler === "function") {
        await (h.handler as (payload: unknown) => Promise<void> | void)({
          agentId: `agent-${hookPayloadSecret}`,
          authorization: `Bearer ${hookPayloadSecret}`,
          apiKey: providerApiKey,
        });
      }
    }
    runtime.ctx.emitEvent("hooks_changed", `leak-probe ${hookPayloadSecret} ${gatewayTokenPlain}`);

    // 4e) 对 Codex 真实执行预览 → 接管 → 一键还原，验证预览/RPC/非豁免文件 0 泄露且字节级恢复原状（关闭 S16）
    const codexPreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "codex",
      dimensions: ["providers", "mcp"],
    });
    assert.equal(codexPreview.allowed, true, "Codex 预览必须允许");
    const codexTakeover = await sandbox.host.invokeRpc<unknown, { status: string; snapshotId?: string }>(
      "pcc.cli.takeover",
      {
        opId: "tc007-codex-takeover",
        targetId: "codex",
        dimensions: ["providers", "mcp"],
        expectedFiles: codexPreview.expectedFiles,
      },
    );
    assert.equal(codexTakeover.status, "committed", "Codex 接管必须提交成功");
    assert.ok(codexTakeover.snapshotId, "Codex 接管必须生成源快照 ID");
    const codexRestore = await sandbox.host.invokeRpc<
      unknown,
      { status: string; sourceSnapshotId?: string; preRestoreImageId?: string }
    >("pcc.cli.restore", {
      opId: "tc007-codex-restore",
      snapshotId: codexTakeover.snapshotId,
    }); // 真实执行 restore 触发还原前像写入与字节级回退（关闭 S16）
    assert.equal(codexRestore.status, "restored", "Codex 还原必须真实返回 restored");
    assert.ok(codexRestore.preRestoreImageId, "Codex 还原必须保留还原前像 ID");
    assert.equal(
      sha256Buffer(await fs.readFile(codexConfigPath)),
      codexInitialHash,
      "Codex 还原后文件字节哈希必须与含旧私密哨兵的原始文件 100% 一致",
    );

    // 5. 收集全部管理面 RPC 返回 JSON 进行四形态零泄露扫描（含预览、接管、还原及非前缀旧私密哨兵）
    const rpcPayloads: Array<{ name: string; payload: unknown }> = [
      { name: "pcc.runtime.status", payload: await sandbox.host.invokeRpc("pcc.runtime.status", {}) },
      { name: "pcc.cli.scan", payload: await sandbox.host.invokeRpc("pcc.cli.scan", {}) },
      { name: "pcc.cli.preview_takeover", payload: codexPreview },
      { name: "pcc.cli.takeover", payload: codexTakeover },
      { name: "pcc.cli.restore", payload: codexRestore },
      { name: "pcc.cli.snapshots", payload: await sandbox.host.invokeRpc("pcc.cli.snapshots", {}) },
      { name: "pcc.providers.list", payload: await sandbox.host.invokeRpc("pcc.providers.list", {}) },
      { name: "pcc.mcp.list", payload: await sandbox.host.invokeRpc("pcc.mcp.list", {}) },
      { name: "pcc.mcp.import_magpie_preview", payload: importPreview },
      { name: "pcc.skills.list", payload: await sandbox.host.invokeRpc("pcc.skills.list", {}) },
      { name: "pcc.hooks.list", payload: await sandbox.host.invokeRpc("pcc.hooks.list", {}) },
      { name: "pcc.retirement.status", payload: await sandbox.host.invokeRpc("pcc.retirement.status", {}) },
      { name: "pcc.events.stream", payload: eventSub.events },
    ];
    eventSub.unsubscribe();

    const vaultTrackedSecrets = [ // 仅允许落盘于 0600 secrets.json 的受管凭据（快照与目标文件均不得含原值）
      { label: "providerApiKey", value: providerApiKey },
      { label: "codexOauthAccess", value: codexOauthAccess },
      { label: "claudeOauthRefresh", value: claudeOauthRefresh },
      { label: "agyOauthAccess", value: agyOauthAccess },
      { label: "mcpSecretEnv", value: mcpSecretEnv },
      { label: "mcpSecretHeader", value: mcpSecretHeader },
      { label: "magpieImportHeaderSecret", value: magpieImportHeaderSecret },
      { label: "hookPayloadSecret", value: hookPayloadSecret },
      { label: "gatewayTokenPlain", value: gatewayTokenPlain },
    ];
    const trackedSecrets = [ // 全部敏感哨兵（含未入 Vault 的非前缀旧私密哨兵）
      ...vaultTrackedSecrets,
      { label: "legacyCodexInlineSecret", value: legacyCodexInlineSecret },
    ];

    const allHits: LeakHit[] = []; // 汇总全量 RPC 与非豁免磁盘扫描命中
    for (const item of rpcPayloads) { // 扫描所有管理面 RPC 与订阅返回
      const jsonText = JSON.stringify(item.payload);
      allHits.push(...scanTextForLeaks(`rpc:${item.name}`, jsonText, trackedSecrets));
    }

    // 6. 按 04-test-plan.md:380 逐路径分类核算豁免路径，其余全部文件（含日志、缓存、manifest、config、journal）须 0 命中
    const vaultPath = path.resolve(sandbox.paths.secretsPath());
    const realMagpieLibPath = path.resolve(magpieLibPath);
    const realCodexConfigPath = path.resolve(codexConfigPath);
    const snapshotsDirPath = path.resolve(sandbox.paths.snapshotsDir());
    const allSandboxFiles = await collectAllFilesRecursively(sandbox.sandboxRoot);
    const exemptAuditLog: Array<{ path: string; category: string; mode: string }> = []; // 显式豁免路径台账
    let nonExemptFilesScanned = 0; // 统计非豁免文件扫描总数

    for (const filePath of allSandboxFiles) {
      const absPath = path.resolve(filePath);
      const relPath = path.relative(sandbox.sandboxRoot, absPath);
      const fileStat = await fs.stat(absPath);
      const modeOctal = `0${(fileStat.mode & 0o777).toString(8)}`;
      const content = await fs.readFile(absPath, "utf8");

      if (absPath === vaultPath) { // 明示允许项 1：0600 secrets.json（仅允许受管 Vault 凭据，禁止旧未入库哨兵）
        exemptAuditLog.push({ path: relPath, category: "vault_secrets_0600", mode: modeOctal });
        allHits.push(
          ...scanTextForLeaks(`exempt-vault:${relPath}`, content, [
            { label: "legacyCodexInlineSecret", value: legacyCodexInlineSecret },
          ]),
        );
        continue;
      }
      if (absPath === realMagpieLibPath) { // 明示允许项 2：只读外部源 Magpie library.json（仅允许其自带导入源头凭据）
        exemptAuditLog.push({ path: relPath, category: "readonly_magpie_source", mode: modeOctal });
        allHits.push(
          ...scanTextForLeaks(
            `exempt-magpie:${relPath}`,
            content,
            trackedSecrets.filter((s) => s.label !== "magpieImportHeaderSecret"),
          ),
        );
        continue;
      }
      if (absPath === realCodexConfigPath) { // 明示允许项 3：已字节级还原的原配置文件本体（仅允许旧私密哨兵，严禁任何 Vault 凭据）
        exemptAuditLog.push({ path: relPath, category: "restored_original_config", mode: modeOctal });
        allHits.push(...scanTextForLeaks(`exempt-original-config:${relPath}`, content, vaultTrackedSecrets));
        continue;
      }
      const isSnapshotBlob = // 明示允许项 4：0600 字节还原前像 blob（位于 snapshots/<id>/file-*.blob，仅允许旧私密哨兵，严禁 Vault 凭据且必须 0600）
        absPath.startsWith(`${snapshotsDirPath}${path.sep}`) && path.basename(absPath).endsWith(".blob");
      if (isSnapshotBlob) {
        assert.equal(fileStat.mode & 0o777, 0o600, `快照前像 blob 权限必须严格为 0600: ${relPath}`);
        exemptAuditLog.push({ path: relPath, category: "snapshot_preimage_blob_0600", mode: modeOctal });
        allHits.push(...scanTextForLeaks(`exempt-snapshot-blob:${relPath}`, content, vaultTrackedSecrets));
        continue;
      }

      nonExemptFilesScanned += 1; // 其余非豁免路径（manifest/journal/config/logs/cache 等）必须对全部凭据 0 命中
      allHits.push(...scanTextForLeaks(`file:${relPath}`, content, trackedSecrets));
    }

    assert.ok(
      exemptAuditLog.some((e) => e.category === "snapshot_preimage_blob_0600"),
      "必须真实产生并核验至少 1 份 0600 字节还原前像 blob（含接管与还原前像）",
    );
    assert.ok(nonExemptFilesScanned > 0, "必须扫描非豁免沙箱文件集");
    console.log(
      `[TC-PCC-pcc-007] 豁免路径核验(${exemptAuditLog.length}): ${JSON.stringify(exemptAuditLog)} | 非豁免文件扫描=${nonExemptFilesScanned} | 泄露命中=${allHits.length}`,
    ); // 明确打印 04:380 分类豁免清单与非豁免路径 0 命中结果（绝不打印凭据明文）

    assert.deepEqual(
      allHits,
      [],
      `发现明文凭据泄露（仅展示脱敏位置与形态）：${JSON.stringify(allHits)}`,
    );

    // 7. 严格核验 Vault 文件权限 0600、PCC 数据目录与快照目录权限 0700，以及只读 Magpie 源零变化
    const vaultStat = await fs.stat(vaultPath);
    const pccDirStat = await fs.stat(sandbox.paths.controlCenterDir());
    const snapshotsDirStat = await fs.stat(sandbox.paths.snapshotsDir());
    assert.equal(vaultStat.mode & 0o777, 0o600, "secrets.json 权限必须严格为 0600");
    assert.equal(pccDirStat.mode & 0o777, 0o700, "pcc 数据目录权限必须严格为 0700");
    assert.equal(snapshotsDirStat.mode & 0o777, 0o700, "snapshots 目录权限必须严格为 0700");

    const magpieAfterBuf = await fs.readFile(magpieLibPath);
    assert.equal(sha256Buffer(magpieAfterBuf), magpieInitialHash, "只读 Magpie library.json 字节哈希必须 0 变化");
  } finally {
    await sandbox.cleanup(); // 严格释放服务端、核验哨兵与清理沙箱
  }
});

test("TC-PCC-pcc-009: 统一数据面全路径 Bearer 鉴权、管理路由 404 隔离、回环锁定与 Token 轮换", async () => {
  const sandbox = await createTestSandbox({ runId: "m5-tc009" });
  const llmMock = await startSimpleLlmMock();
  const mcpMock = await createHttpMcpFixture({ serverId: "auth-mcp" });

  try {
    // 1. 验证非回环绑定（如 0.0.0.0）在构造期即硬拦截
    assert.throws(
      () => createControlCenterServer(sandbox.host.server, { paths: sandbox.paths, bindHost: "0.0.0.0" }),
      /NON_LOOPBACK_FORBIDDEN/,
      "非 127.0.0.1 绑定地址必须被硬拦截",
    );

    // 2. 启动全模块统一回环数据面
    const runtime = sandbox.createServer({ initialPort: 0 });
    await runtime.readyPromise;
    const status = runtime.getStatus();
    assert.equal(status.bindHost, "127.0.0.1", "监听主机必须严格锁定 127.0.0.1");
    assert.ok(status.activePort && status.activePort > 0, "必须成功绑定本地回环端口");
    const port = status.activePort;

    // 3. 配置一个真实路由的 LLM 账号/组与一个真实 HTTP MCP 上游，确保未授权请求绝不触达上游
    const accRes = await sandbox.host.invokeRpc<unknown, { ok: true; account: { accountId: string } }>(
      "pcc.providers.upsert_account",
      {
        label: "auth-upstream",
        protocol: "openai_chat",
        baseUrl: llmMock.baseUrl,
        apiKey: "sk-auth-upstream-key-1234",
        models: ["mock-model"],
      },
    );
    assert.equal(accRes.ok, true);
    const grpRes = await sandbox.host.invokeRpc<unknown, { ok: boolean }>("pcc.providers.upsert_group", {
      name: "auth-group",
      modelAlias: "gemini-2.5-pro",
      members: [{ accountId: accRes.account.accountId, upstreamModel: "mock-model" }],
    });
    assert.equal(grpRes.ok, true);

    const mcpUpsert = await sandbox.host.invokeRpc<unknown, { ok: boolean }>("pcc.mcp.upsert_server", {
      serverId: "auth-mcp",
      name: "auth-mcp",
      transport: "http",
      enabled: true,
      url: mcpMock.url,
    });
    assert.equal(mcpUpsert.ok, true);
    await sandbox.host.invokeRpc("pcc.mcp.set_tool_policy", {
      agentId: "codex",
      serverId: "auth-mcp",
      enabled: true,
      disabledTools: [],
    });
    await sandbox.host.invokeRpc("pcc.mcp.set_tool_policy", {
      agentId: "agy",
      serverId: "auth-mcp",
      enabled: true,
      disabledTools: [],
    });

    // 清零上游计数器，准备核验未授权请求期间上游命中数严格 = 0
    llmMock.resetHitCount();
    mcpMock.resetCounts();

    const validToken1 = runtime.ctx.secrets.getGatewayToken().token; // 读取当前有效网关 Bearer Token
    const wrongToken = `${validToken1}-tampered`; // 构造错误 Token

    // 4. 逐一验证 LLM 全路径与 MCP 路径：无 Token / 错 Token 必须全部返回 401
    const protectedEndpoints: Array<{ method: string; pathname: string; body?: string }> = [
      {
        method: "POST",
        pathname: "/v1/chat/completions",
        body: JSON.stringify({ model: "gemini-2.5-pro", messages: [{ role: "user", content: "hi" }] }),
      },
      {
        method: "POST",
        pathname: "/v1/responses",
        body: JSON.stringify({ model: "gemini-2.5-pro", input: "hi" }),
      },
      {
        method: "POST",
        pathname: "/v1/messages",
        body: JSON.stringify({
          model: "gemini-2.5-pro",
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      { method: "GET", pathname: "/v1/models" },
      {
        method: "POST",
        pathname: "/v1beta/models/gemini-2.5-pro:generateContent",
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      },
      {
        method: "POST",
        pathname: "/mcp/agy",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      },
      {
        method: "POST",
        pathname: "/mcp/codex",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      },
      { method: "GET", pathname: "/mcp/codex/sse" },
    ];

    for (const ep of protectedEndpoints) {
      const noTok = await rawHttpRequest({
        port,
        method: ep.method,
        pathname: ep.pathname,
        headers: ep.body ? { "Content-Type": "application/json" } : undefined,
        body: ep.body,
      });
      assert.equal(noTok.status, 401, `无 Token 访问 ${ep.method} ${ep.pathname} 必须返回 401`);

      const badTok = await rawHttpRequest({
        port,
        method: ep.method,
        pathname: ep.pathname,
        headers: {
          Authorization: `Bearer ${wrongToken}`,
          ...(ep.body ? { "Content-Type": "application/json" } : {}),
        },
        body: ep.body,
      });
      assert.equal(badTok.status, 401, `错误 Token 访问 ${ep.method} ${ep.pathname} 必须返回 401`);
    }

    assert.equal(llmMock.getHitCount(), 0, "401 鉴权拦截期间 LLM 上游调用计数必须严格为 0");
    assert.equal(mcpMock.counts.callTool, 0, "401 鉴权拦截期间 MCP 上游工具调用计数必须严格为 0");

    // 5. 持正确 Token 验证管理路由与未知 MCP 端点全部返回 404，零内部信息泄露
    const forbiddenAdminRoutes = [
      "/rpc",
      "/pcc.providers.list",
      "/pcc.cli.takeover",
      "/admin",
      "/config",
      "/secrets",
      "/takeover",
      "/mcp/unknown",
    ];
    for (const adminPath of forbiddenAdminRoutes) {
      const resp = await rawHttpRequest({
        port,
        method: "POST",
        pathname: adminPath,
        headers: {
          Authorization: `Bearer ${validToken1}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(resp.status, 404, `管理或未知路径 ${adminPath} 必须返回 404`);
      assert.ok(!resp.body.includes(validToken1), `404 响应绝不可回显 Token: ${adminPath}`);
    }

    // 6. 持正确 Token 建立真实 /mcp/codex 会话，然后携带有效 mcp-session-id 但无/错 Token 重放必须 401
    const initResp = await rawHttpRequest({
      port,
      method: "POST",
      pathname: "/mcp/codex",
      headers: {
        Authorization: `Bearer ${validToken1}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 101,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "tc009-probe", version: "1.0.0" },
        },
      }),
    });
    assert.equal(initResp.status, 200, "有效 Bearer 初始化 /mcp/codex 必须成功返回 200");
    const sessionId = String(initResp.headers["mcp-session-id"] ?? "");
    assert.ok(sessionId.length > 0, "初始化必须签发有效 mcp-session-id");

    const replayBadToken = await rawHttpRequest({
      port,
      method: "POST",
      pathname: "/mcp/codex",
      headers: {
        Authorization: `Bearer ${wrongToken}`,
        "mcp-session-id": sessionId,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 102, method: "tools/list", params: {} }),
    });
    assert.equal(replayBadToken.status, 401, "携带有效 mcp-session-id 但错误 Bearer 重放必须返回 401");

    const deleteNoToken = await rawHttpRequest({
      port,
      method: "DELETE",
      pathname: "/mcp/codex",
      headers: { "mcp-session-id": sessionId },
    });
    assert.equal(deleteNoToken.status, 401, "无 Bearer 执行 DELETE /mcp/codex 必须返回 401");

    // 7. 轮换网关 Token 后旧 Token 立即失效返回 401，新 Token 正常放行返回 200
    const rotated = await sandbox.host.invokeRpc<unknown, { ok: true; epoch: number }>("pcc.runtime.rotate_token", {});
    assert.equal(rotated.ok, true);
    const validToken2 = runtime.ctx.secrets.getGatewayToken().token;
    assert.notEqual(validToken2, validToken1, "轮换后网关 Token 必须变更");

    const oldTokModels = await rawHttpRequest({
      port,
      method: "GET",
      pathname: "/v1/models",
      headers: { Authorization: `Bearer ${validToken1}` },
    });
    assert.equal(oldTokModels.status, 401, "轮换后旧 Token 访问 /v1/models 必须立即返回 401");

    const newTokModels = await rawHttpRequest({
      port,
      method: "GET",
      pathname: "/v1/models",
      headers: { Authorization: `Bearer ${validToken2}` },
    });
    assert.equal(newTokModels.status, 200, "轮换后新 Token 访问 /v1/models 必须返回 200");
  } finally {
    await mcpMock.close().catch(() => undefined); // 关闭 MCP 上游桩
    await llmMock.close().catch(() => undefined); // 关闭 LLM 上游桩
    await sandbox.cleanup(); // 清理沙箱与 PCC 服务端
  }
});

test("TC-PCC-pcc-024: M2→M4 真实跨模块 Magpie 退场联动（minimax 启停/改址、6 目标接管、指纹漂移、端口与 Token 轮换失效）", async () => {
  const sandbox = await createTestSandbox({ runId: "m5-tc024" });
  const magpiePortHandle = await sandbox.occupyOrObservePort(3425, "magpie-3425-m5"); // 保持 3425 占位/只读存活观测

  try {
    // 1. 构造完整 6 目标起始基线（含 Pi settings.json fallback 与 Paseo config.json metadataGeneration）与含 minimax(3425) 的只读 library.json
    await seedData001MigratableAll(sandbox.paths);
    const magpieLibPath = path.join(sandbox.paths.magpieDir(), "library.json");
    const magpieInitialSha = await seedMagpieLibraryWithMinimax(magpieLibPath);

    const runtime = sandbox.createServer({ initialPort: 0 });
    await runtime.readyPromise;
    const initialPort = runtime.getStatus().activePort;
    assert.ok(initialPort && initialPort > 0, "全模块服务端必须成功绑定初始回环端口");

    // 2. 通过 M2 真实导入含 minimax (127.0.0.1:3425) 的 Magpie 库（默认禁用）
    const applyRes = await sandbox.host.invokeRpc<unknown, { ok: true; imported: string[] }>(
      "pcc.mcp.import_magpie_apply",
      { conflictStrategy: "skip" },
    );
    assert.equal(applyRes.ok, true);
    assert.ok(applyRes.imported.includes("minimax"), "M2 必须成功导入 minimax 条目");
    assert.equal(
      runtime.ctx.config.getEnabledMcpUpstreams().some((u) => u.serverId === "minimax"),
      false,
      "minimax 导入后默认禁用，getEnabledMcpUpstreams 不应返回 minimax",
    );

    // 3. 对全部 6 个目标（含 Pi fallback 与 Paseo metadataGeneration）执行真实接管
    const targetDimensions: Array<{ targetId: ManagedTargetId; dimensions: Array<"providers" | "mcp"> }> = [
      { targetId: "agy", dimensions: ["mcp"] },
      { targetId: "codex", dimensions: ["providers", "mcp"] },
      { targetId: "claude", dimensions: ["providers", "mcp"] },
      { targetId: "pi", dimensions: ["providers", "mcp"] },
      { targetId: "opencode", dimensions: ["providers", "mcp"] },
      { targetId: "paseo", dimensions: ["providers"] },
    ];
    for (const item of targetDimensions) {
      const preview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
        targetId: item.targetId,
        dimensions: item.dimensions,
      });
      assert.equal(preview.allowed, true, `目标 ${item.targetId} 接管预览必须通过`);
      const tk = await sandbox.host.invokeRpc<unknown, { status: string }>("pcc.cli.takeover", {
        opId: `tc024-tk-${item.targetId}`,
        targetId: item.targetId,
        dimensions: item.dimensions,
        expectedFiles: preview.expectedFiles,
      });
      assert.equal(tk.status, "committed", `目标 ${item.targetId} 真实接管必须提交成功`);
    }

    // 4. 运行全量自检并建立 safeToRetire === true 基线
    const sc1 = await sandbox.host.invokeRpc<unknown, { results: Array<{ targetId: string; ok: boolean }> }>(
      "pcc.retirement.self_check",
      {},
    );
    assert.equal(sc1.results.every((r) => r.ok), true, "6 目标已接管后全量自检必须全部通过");

    const baseStatus = await sandbox.host.invokeRpc<
      unknown,
      { safeToRetire: boolean; blockers: Array<{ kind: string; targetOrServerId: string }>; unmanagedMagpieClients: string[] }
    >("pcc.retirement.status", {});
    assert.equal(baseStatus.safeToRetire, true, "6 目标全接管+自检通过且 minimax 禁用时 safeToRetire 必须为 true");
    assert.deepEqual(baseStatus.blockers, [], "基线态不应有任何退场阻断项");
    assert.ok(baseStatus.unmanagedMagpieClients.includes("claude-desktop"), "未纳管客户端必须单列提示");

    // 5. M2 启用 minimax(3425) -> ConfigStore.getEnabledMcpUpstreams() 实时可见 -> M4 立即阻断 safeToRetire=false
    await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
      serverId: "minimax",
      name: "minimax",
      transport: "http",
      enabled: true,
      url: "http://127.0.0.1:3425/mcp/magpie/tools/minimax",
    });
    assert.equal(
      runtime.ctx.config.getEnabledMcpUpstreams().some((u) => u.serverId === "minimax"),
      true,
      "M2 启用 minimax 后 ConfigStore.getEnabledMcpUpstreams 必须实时包含 minimax",
    );
    const blockedByMinimax = await sandbox.host.invokeRpc<
      unknown,
      { safeToRetire: boolean; blockers: Array<{ kind: string; targetOrServerId: string }> }
    >("pcc.retirement.status", {});
    assert.equal(blockedByMinimax.safeToRetire, false, "启用指向 3425 的 minimax 必须实时阻断 safeToRetire");
    assert.ok(
      blockedByMinimax.blockers.some((b) => b.kind === "enabled_magpie_mcp" && b.targetOrServerId === "minimax"),
      "阻断项必须精确包含 enabled_magpie_mcp / minimax",
    );

    // 6. M2 禁用 minimax -> ConfigStore.getEnabledMcpUpstreams() 实时放行 -> M4 立即恢复 safeToRetire=true
    await sandbox.host.invokeRpc("pcc.mcp.upsert_server", {
      serverId: "minimax",
      name: "minimax",
      transport: "http",
      enabled: false,
      url: "http://127.0.0.1:3425/mcp/magpie/tools/minimax",
    });
    assert.equal(
      runtime.ctx.config.getEnabledMcpUpstreams().some((u) => u.serverId === "minimax"),
      false,
      "M2 禁用 minimax 后 getEnabledMcpUpstreams 必须实时移出",
    );
    const unblockedAfterDisable = await sandbox.host.invokeRpc<unknown, { safeToRetire: boolean }>(
      "pcc.retirement.status",
      {},
    );
    assert.equal(unblockedAfterDisable.safeToRetire, true, "禁用 minimax 后 safeToRetire 必须实时恢复为 true");

    // 7. 同端口配置指纹漂移（修改 Codex 活动模型名，保持端口与 Token 不变）-> 自检立即失效为 false
    const codexRaw = await fs.readFile(sandbox.paths.codexConfigPath(), "utf8");
    await fs.writeFile(
      sandbox.paths.codexConfigPath(),
      codexRaw.replace('model = "gpt-5.3-codex"', 'model = "gpt-5.3-codex-drifted"'),
      "utf8",
    );
    const afterDrift = await sandbox.host.invokeRpc<
      unknown,
      { safeToRetire: boolean; blockers: Array<{ kind: string; targetOrServerId: string }> }
    >("pcc.retirement.status", {});
    assert.equal(afterDrift.safeToRetire, false, "同端口配置指纹漂移未重检必须立即失效为 false");
    assert.ok(
      afterDrift.blockers.some((b) => b.kind === "target_drift_or_unverified" && b.targetOrServerId === "codex"),
      "指纹漂移必须产出 codex 的 target_drift_or_unverified 阻断",
    );
    await sandbox.host.invokeRpc("pcc.retirement.self_check", { targetId: "codex" });
    const afterDriftRecheck = await sandbox.host.invokeRpc<unknown, { safeToRetire: boolean }>(
      "pcc.retirement.status",
      {},
    );
    assert.equal(afterDriftRecheck.safeToRetire, true, "对漂移目标重新健康自检后必须恢复 safeToRetire=true");

    // 8. 轮换网关 Token -> 旧自检 epoch 失效 -> safeToRetire 立即变为 false
    await sandbox.host.invokeRpc("pcc.runtime.rotate_token", {});
    const afterRotate = await sandbox.host.invokeRpc<unknown, { safeToRetire: boolean }>("pcc.retirement.status", {});
    assert.equal(afterRotate.safeToRetire, false, "轮换网关 Token 后旧自检纪元失效，safeToRetire 必须立即为 false");

    // 重新自检（仅当目标使用 env 引用或仍可连通时，这里验证改端口同样立即失效）
    await runtime.restartHttp(0); // 切换到新回环端口（必然与旧已接管配置端口不同）
    const newPort = runtime.getStatus().activePort;
    assert.ok(newPort && newPort !== initialPort, "重启至动态端口后应获得与原端口不同的新端口");
    const afterPortChange = await sandbox.host.invokeRpc<unknown, { safeToRetire: boolean }>(
      "pcc.retirement.status",
      {},
    );
    assert.equal(afterPortChange.safeToRetire, false, "更改网关端口未重新同步与自检时 safeToRetire 必须立即为 false");

    // 9. 全程核验 Magpie 3425 占位存活且源 library.json 字节 0 改动
    const aliveRes = await magpiePortHandle.verifyAlive();
    assert.equal(aliveRes.alive, true, "退场清单检查全程绝不可停止或干扰 Magpie 3425 服务");
    assert.equal(
      sha256Buffer(await fs.readFile(magpieLibPath)),
      magpieInitialSha,
      "Magpie library.json 必须保持严格只读零变更",
    );
  } finally {
    await sandbox.cleanup(); // 清理沙箱、服务端与自有 3425 占位
  }
});

test("CR-S16-R2: E2E HTTP/SSE 零泄露审计模块对普通读取失败硬判 FAIL、对持续 SSE 流有界真实分片准确捕获哨兵与放行洁净流", async () => {
  const sentinelSecret = "sk-cr-s16-sse-sentinel-987654321"; // 构造高熵 SSE 哨兵凭据供反例泄露检测
  const findLeaks = (text: string): string[] => // 复用与 E2E 一致的四形态扫描函数
    scanTextForLeaks("http-audit", text, [{ label: "sentinel", value: sentinelSecret }]).map(
      (hit) => `${hit.secretLabel}:${hit.encoding}`,
    );

  // 1. 反例 A：普通必要 HTTP 响应读取失败（readFailed > 0）必须硬判 FAIL，严禁仍报 PASS
  const failedState = createHttpAuditState(); // 创建独立审计状态容器
  trackHttpResponseForAudit(
    failedState,
    {
      headers: () => ({ "content-type": "application/json; charset=utf-8" }), // 常规 JSON 响应头
      status: () => 200, // HTTP 200 必要响应
      url: () => "http://127.0.0.1:17460/v1/models", // 模拟必要回环响应地址
      text: async () => {
        throw new Error("Target page, context or browser has been closed while reading body"); // 模拟正文读取失败
      },
    },
    { redactText: (s) => String(s ?? "") },
  );
  await Promise.allSettled(failedState.pendingReads); // 等待在途收集任务收敛
  const failedEval = evaluateHttpZeroLeakAudit(failedState, findLeaks); // 计算终态审计结论
  assert.equal(failedEval.stats.readFailed, 1, "普通 HTTP 正文读取失败必须精确计入 readFailed=1");
  assert.equal(failedEval.passed, false, "readFailed > 0 时零泄露审计必须硬判 passed=false");
  assert.equal(failedEval.status, "FAIL", "readFailed > 0 时零泄露审计状态必须为 FAIL");
  assert.ok(
    failedEval.reasons.some((r) => r.includes("http_response_read_failed")),
    "失败原因必须显式包含 http_response_read_failed",
  );

  // 2. 启动本地回环持续 SSE 服务器（永不主动关闭连接，区分携带哨兵流、洁净流与零字节挂起流）
  const sockets = new Set<import("node:net").Socket>(); // 追踪入站连接确保测试结束立刻释放端口
  const timers = new Set<NodeJS.Timeout>(); // 追踪周期推流定时器确保测试结束全部销毁
  const sseServer = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname; // 解析请求路径区分测试场景
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8", // 标准 SSE 内容类型
      "Cache-Control": "no-cache", // 禁用缓存
      Connection: "keep-alive", // 持续长连接永不主动结束
    });
    if (pathname === "/sse/silent") {
      res.flushHeaders(); // 仅刷出响应头并挂起不发送任何正文分片
      return;
    }
    const emitChunk = (seq: number) => {
      if (res.writableEnded || res.destroyed) return; // 连接断开即停止推送
      if (pathname === "/sse/leak") {
        res.write(`event: delta\ndata: {"seq":${seq},"leak":"${sentinelSecret}","pad":"${"x".repeat(512)}"}\n\n`); // 持续推送携带哨兵凭据的真实 SSE 分片
      } else {
        res.write(`event: delta\ndata: {"seq":${seq},"status":"clean","pad":"${"y".repeat(512)}"}\n\n`); // 持续推送无敏感值的真实 SSE 分片
      }
    };
    let seq = 1; // 分片递增序号
    emitChunk(seq++); // 立即写出首片数据
    const interval = setInterval(() => emitChunk(seq++), 25); // 每 25ms 持续推流模拟永不结束的长连接
    timers.add(interval); // 登记定时器便于统一清理
    req.on("close", () => {
      clearInterval(interval); // 客户端中止后立刻停止推送
      timers.delete(interval);
    });
  });
  sseServer.on("connection", (sock) => {
    sockets.add(sock); // 登记连接句柄
    sock.on("close", () => sockets.delete(sock));
  });
  await new Promise<void>((resolve, reject) => {
    sseServer.once("error", reject);
    sseServer.listen(0, "127.0.0.1", () => {
      sseServer.removeListener("error", reject);
      resolve();
    });
  });
  const ssePort = (sseServer.address() as AddressInfo).port; // 提取动态分配回环端口

  // 构造零代理回环 fetch 适配器直连本地 SSE 测试服务器
  const localLoopbackFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const parsedUrl = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url); // 解析目标 URL
    return new Promise<Response>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1", // 强制直连本地回环
          port: Number(parsedUrl.port),
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          method: init?.method || "GET",
          headers: (init?.headers as Record<string, string> | undefined) || {},
        },
        (res) => {
          const respHeaders = new Headers(); // 转换响应头为标准 Headers
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") respHeaders.set(k, v);
          }
          resolve({
            status: res.statusCode ?? 200, // 返回状态码供有界流读取器使用
            headers: respHeaders, // 返回标准响应头对象
            body: Readable.toWeb(res), // 暴露真实 Web ReadableStream 供有界分片读取
          } as unknown as Response); // 兼容 React Native 全局 Response 类型定义与 Node Readable.toWeb
        },
      );
      if (init?.signal) {
        if (init.signal.aborted) {
          req.destroy(new Error("Aborted")); // 已中止则立即销毁请求
          reject(new Error("Aborted"));
          return;
        }
        init.signal.addEventListener("abort", () => req.destroy(new Error("Aborted")), { once: true }); // 监听有界中止信号断开长连接
      }
      req.on("error", reject);
      req.end();
    });
  }) as typeof fetch;

  try {
    // 3. 反例 B：持续 SSE 流携带哨兵凭据分片 -> 有界读取（上限 4KB）准确捕获真实字节与泄露 -> 必判 FAIL
    const leakSseState = createHttpAuditState(); // 创建携带哨兵流的审计状态
    trackHttpResponseForAudit(
      leakSseState,
      await localLoopbackFetch(`http://127.0.0.1:${ssePort}/sse/leak`), // 从原始网络请求取得真实流
      { maxStreamBytes: 4096, streamTimeoutMs: 800 }, // 为同一条响应应用字节与时间上限
    );
    await Promise.allSettled(leakSseState.pendingReads); // 等待有界读取收敛
    const leakSseEval = evaluateHttpZeroLeakAudit(leakSseState, findLeaks); // 评估泄露结果
    assert.ok(leakSseEval.stats.streamBytesRead > 0, "携带哨兵的持续 SSE 流必须读取到真实字节 (> 0)");
    assert.ok(leakSseEval.stats.streamBytesRead <= 4096, "持续 SSE 流读取必须严格遵守 4KB 有界上限");
    assert.ok(leakSseEval.leaks.length > 0, "持续 SSE 流中的哨兵凭据分片必须被准确捕获 (leaks > 0)");
    assert.equal(leakSseEval.passed, false, "持续 SSE 流检出哨兵凭据必须判 passed=false");
    assert.equal(leakSseEval.status, "FAIL", "持续 SSE 流检出哨兵凭据必须判 FAIL");

    // 4. 正例：无哨兵的持续 SSE 流 -> 有界读取真实字节 > 0 且 leaks === 0 -> 判 PASS
    const cleanSseState = createHttpAuditState(); // 创建洁净 SSE 流审计状态
    trackHttpResponseForAudit(
      cleanSseState,
      await localLoopbackFetch(`http://127.0.0.1:${ssePort}/sse/clean`), // 从原始网络请求取得真实流
      { maxStreamBytes: 4096, streamTimeoutMs: 800 }, // 为同一条响应应用字节与时间上限
    );
    await Promise.allSettled(cleanSseState.pendingReads); // 等待有界读取收敛
    const cleanSseEval = evaluateHttpZeroLeakAudit(cleanSseState, findLeaks); // 评估洁净流审计结果
    assert.ok(cleanSseEval.stats.streamBytesRead > 0, "洁净持续 SSE 流必须真实读取到 > 0 字节分片");
    assert.equal(cleanSseEval.leaks.length, 0, "洁净持续 SSE 流泄露命中必须严格为 0");
    assert.equal(cleanSseEval.stats.readFailed, 0, "洁净持续 SSE 流读取失败计数必须为 0");
    assert.equal(cleanSseEval.passed, true, "洁净持续 SSE 流必须判 passed=true");
    assert.equal(cleanSseEval.status, "PASS", "洁净持续 SSE 流必须判 PASS");

    // 5. 反例 C：挂起且超时前 0 字节的未完结 SSE 流绝不可拿空串冒充 PASS -> 必判 FAIL
    const silentSseState = createHttpAuditState(); // 创建零字节超时流审计状态
    trackHttpResponseForAudit(
      silentSseState,
      await localLoopbackFetch(`http://127.0.0.1:${ssePort}/sse/silent`), // 从原始网络请求取得真实流
      { maxStreamBytes: 4096, streamTimeoutMs: 180 }, // 为同一条响应应用字节与时间上限
    );
    await Promise.allSettled(silentSseState.pendingReads); // 等待超时收敛
    const silentSseEval = evaluateHttpZeroLeakAudit(silentSseState, findLeaks); // 评估结果
    assert.equal(silentSseEval.stats.streamBytesRead, 0, "静默挂起流真实读取字节应为 0");
    assert.equal(silentSseEval.stats.streamEmptyTimeouts, 1, "零字节挂起超时必须计入 streamEmptyTimeouts=1");
    assert.equal(silentSseEval.passed, false, "零字节挂起 SSE 流绝不可冒充零泄露通过");
    assert.equal(silentSseEval.status, "FAIL", "零字节挂起 SSE 流必须硬判 FAIL");
  } finally {
    for (const timer of timers) clearInterval(timer); // 清理全部周期推流定时器
    timers.clear();
    for (const sock of sockets) sock.destroy(); // 强制断开持续长连接避免 close 阻塞
    sockets.clear();
    await new Promise<void>((resolve) => sseServer.close(() => resolve())); // 关闭测试 SSE 服务器并释放端口
  }
});

test("CR-S16-R3: 同 URL 的原 SSE 流命中哨兵，洁净流通过，缺失原流失败", async () => { // 验证请求内绑定及禁止二次 GET
  const sentinel = "pcc-cr-s16-r3-original-secret-731"; // 合成哨兵仅首条响应携带
  let requests = 0; // 精确统计同一 URL 请求次数
  const server = http.createServer((_req, res) => { // 同一地址每次返回不同内容
    requests += 1; // 区分原始请求与任何重放
    res.writeHead(200, { "Content-Type": "text/event-stream" }); // 走 SSE 审计路径
    res.end(`data: ${requests === 1 ? sentinel : "clean"}\n\n`); // 只有原响应包含合成凭据
  }); // 构造隔离回环夹具
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); // 动态分配监听端口
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/same`; // 两次请求共享同一地址
  const inspect = async (body: ReadableStream<Uint8Array> | null) => { // 模拟传入按原请求 ID 捕获的流
    const state = createHttpAuditState(); // 每条原响应独立审计
    trackHttpResponseForAudit(state, { url, status: 200, headers: { "content-type": "text/event-stream" }, text: async () => { throw new Error("SSE 无完整正文"); } }, { originalStream: body }); // 禁止依赖浏览器长连接的完整正文
    await Promise.all(state.pendingReads); // 等待有界原流审计结算
    return evaluateHttpZeroLeakAudit(state, (text) => text.includes(sentinel) ? ["original-sentinel"] : []); // 只回传脱敏命中标签
  }; // 共用同一审计入口
  try { // 始终关闭临时监听
    const first = await fetch(url); // 发出唯一的首条请求
    const leaked = await inspect(first.body); // 直接扫描原请求的真实字节
    assert.deepEqual(leaked.leaks, ["original-sentinel"]); // 必须确实读取并命中首条响应
    assert.equal(leaked.status, "FAIL"); // 有凭据的原响应必须失败
    assert.equal(requests, 1); // 审计期间不得自动重放
    const clean = await inspect((await fetch(url)).body); // 主动发第二条请求证明重放将得到洁净正文
    assert.equal(clean.status, "PASS"); // 洁净且确有真实字节才通过
    assert.ok(clean.stats.streamBytesRead > 0); // 排除因没读到字节而误通过
    const missing = await inspect(null); // 原请求流不可读时不得回访 URL
    assert.equal(missing.stats.readFailed, 1); // 明确计入读取失败
    assert.equal(missing.status, "FAIL"); // 无法检验原流必须失败
    assert.equal(requests, 2); // 总请求数只包含两个手工请求
  } finally { // 成功与失败均释放端口
    server.closeAllConnections(); // 避免测试客户端保活延迟清理
    await new Promise<void>((resolve) => server.close(() => resolve())); // 确认监听关闭
  } // 结束夹具生命周期
}); // 完成同 URL 原流回归
