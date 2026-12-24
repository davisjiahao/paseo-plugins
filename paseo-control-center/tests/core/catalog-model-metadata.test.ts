import assert from "node:assert/strict"; // 引入 Node 严格断言库
import fs from "node:fs/promises"; // 引入文件读取以校验真实落盘配置
import path from "node:path"; // 引入路径处理以创建沙箱目录
import http from "node:http"; // 引入本地 HTTP 上游桩供沙箱启动
import test from "node:test"; // 引入 Node 原生测试运行器
import {
  buildCatalogMappingIndex,
  buildOpenCodeCatalogModels,
  buildPiCatalogModels,
  type CatalogModelEntry,
  type ProvidersCatalogSnapshot,
} from "../../server/core/adapters/types"; // 引入目录索引与 Pi/OpenCode 模型构建函数
import { GATEWAY_TOKEN_ENV_VAR } from "../../shared/constants"; // 引入网关 Token 环境变量名常量
import type { PreviewTakeoverResult, TakeoverDimension } from "../../shared/types"; // 引入预览/接管类型
import type { TakeoverOutput } from "../../shared/rpc"; // 引入接管返回类型
import { createTestSandbox } from "./helpers/sandbox"; // 引入强隔离测试沙箱
import { MagpieModelSync } from "../../server/modules/providers/magpie-model-sync"; // 引入 Magpie 本地目录同步器验证真实 Kimi 元数据
import { schedulePaseoProviderRefresh } from "../../server/modules/providers/agent-sync"; // 验证 Paseo 模型目录异步单飞刷新与卸载中止
import { getProvidersStore } from "../../server/modules/providers"; // 获取当前运行时 ProvidersStore

// 改动原因：验证 PCC 目录元数据（contextWindow/maxInputTokens/maxOutputTokens/capabilities）在适配器写出 Pi models.json 与 OpenCode provider.pcc.models 时正确映射与跨账号合并；影响范围：tests/core/catalog-model-metadata.test.ts

test("catalog model metadata · buildCatalogMappingIndex 跨账号字段级合并 modelMetadata 且保留去重顺序", () => {
  const catalog: ProvidersCatalogSnapshot = {
    groups: [{ groupId: "g1", name: "normal", modelAlias: "group/normal", members: [{ accountId: "a1", upstreamModel: "m1" }, { accountId: "a2", upstreamModel: "m1" }] }],
    accounts: [
      { accountId: "stray", label: "Stray", protocol: "openai_chat", models: ["other"], modelMetadata: [{ id: "m1", contextWindow: 1 }] },
      {
        accountId: "a1",
        label: "A1",
        protocol: "openai_chat",
        models: ["m1", "m2", "m3"],
        modelMetadata: [
          { id: "m1", contextWindow: 200000, displayName: "First Name", capabilities: { reasoning: false } },
          { id: "m2", maxInputTokens: 500000, maxOutputTokens: 8000 },
        ],
      },
      {
        accountId: "a2",
        label: "A2",
        protocol: "openai_chat",
        models: ["m1", "m4"],
        modelMetadata: [
          {
            id: "m1",
            contextWindow: 999999, // 同字段已被前账号提供时不覆盖
            maxOutputTokens: 16000, // 前一账号缺失字段在此补齐
            displayName: "Second Name",
            capabilities: { imageInput: true }, // 与前一账号 capabilities.reasoning=false 互补合并
          },
        ],
      },
      {
        accountId: "a3",
        label: "DisabledOrNoCred",
        protocol: "openai_chat",
        models: [], // 不启用目录中未声明的模型
      },
    ],
  };
  const mapping = buildCatalogMappingIndex({ getProvidersCatalog: () => catalog } as never);
  assert.equal(mapping.hasCatalog, true);
  assert.deepEqual(mapping.models.map((m) => m.id), ["group/normal", "other", "m1", "m2", "m3", "m4"]);
  assert.deepEqual(mapping.orphanedMetadataModelIds, ["m1"]);

  const m1 = mapping.models.find((m) => m.id === "m1")!;
  assert.equal(m1.name, "m1"); // 索引条目默认 name 保持 modelId 不变
  assert.deepEqual(m1.modelMetadata, {
    id: "m1",
    displayName: "First Name",
    contextWindow: 200000,
    maxOutputTokens: 16000,
    capabilities: { reasoning: false, imageInput: true },
  });
  const m2 = mapping.models.find((m) => m.id === "m2")!;
  assert.equal(m2.modelMetadata?.maxInputTokens, 500000);
  assert.equal(mapping.models.find((m) => m.id === "m3")?.modelMetadata, undefined);
  const group = mapping.models.find((m) => m.id === "group/normal")!;
  assert.equal(group.modelMetadata?.contextWindow, 200000); // 组取成员最小窗口
  assert.equal(group.modelMetadata?.maxOutputTokens, 16000);
  assert.equal(group.modelMetadata?.capabilities?.reasoning, false); // 任一成员不支持即整组关闭
  assert.equal(group.modelMetadata?.capabilities?.imageInput, undefined); // true/false 冲突不伪造图像能力
});

test("catalog model metadata · buildPiCatalogModels / buildOpenCodeCatalogModels 纯映射规则（元数据优先、继承与 reasoning 关闭分支）", () => {
  const entries: CatalogModelEntry[] = [
    { id: "m-full", name: "m-full", modelMetadata: { id: "m-full", displayName: "Full Model", contextWindow: 1048576, maxOutputTokens: 65536, capabilities: { imageInput: true, reasoning: true, reasoningEfforts: ["xhigh", "low", "high"] } } },
    { id: "m-maxinput", name: "m-maxinput", modelMetadata: { id: "m-maxinput", maxInputTokens: 922000, maxOutputTokens: 128000, capabilities: { imageInput: false } } },
    { id: "m-off", name: "m-off", modelMetadata: { id: "m-off", contextWindow: 128000, capabilities: { reasoning: false } } },
    { id: "m-bare", name: "m-bare" },
    { id: "m-new", name: "m-new" },
  ];
  const prev = [
    { id: "m-bare", name: "Bare Old", contextWindow: 256000, maxTokens: 32000, reasoning: false, input: ["text"] },
  ];

  const pi = buildPiCatalogModels(entries, prev);
  const byId = new Map(pi.map((m) => [m.id as string, m]));

  const full = byId.get("m-full")!;
  assert.equal(full.name, "Full Model");
  assert.equal(full.contextWindow, 1048576);
  assert.equal(full.maxTokens, 65536);
  assert.equal(full.reasoning, true);
  assert.deepEqual(full.input, ["text", "image"]);
  assert.equal((full.compat as Record<string, unknown>).supportsReasoningEffort, true);
  assert.deepEqual(full.thinkingLevelMap, { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: "xhigh", max: null });

  const maxInput = byId.get("m-maxinput")!;
  assert.equal(maxInput.contextWindow, 922000); // maxInputTokens 回退为 contextWindow
  assert.equal(maxInput.maxTokens, 128000);
  assert.deepEqual(maxInput.input, ["text"]); // imageInput=false 限制纯文本

  const off = byId.get("m-off")!;
  assert.equal(off.reasoning, false);
  assert.equal(off.thinkingLevelMap, undefined);
  assert.equal(off.contextWindow, 128000);

  const bare = byId.get("m-bare")!; // 无元数据时继承 prev 数值与 reasoning=false
  assert.equal(bare.name, "Bare Old");
  assert.equal(bare.contextWindow, 256000);
  assert.equal(bare.maxTokens, 32000);
  assert.equal(bare.reasoning, false);

  const fresh = byId.get("m-new")!; // 完全无元数据时不伪造 contextWindow/maxTokens，未知推理不默认开启
  assert.equal(fresh.contextWindow, undefined);
  assert.equal(fresh.maxTokens, undefined);
  assert.equal(fresh.reasoning, false);
  assert.equal(fresh.thinkingLevelMap, undefined);

  const oc = buildOpenCodeCatalogModels(entries, {
    "m-bare": { name: "Old OC", limit: { context: 300000, output: 4096 }, reasoning: false },
    "m-removed": { name: "Stale Model", limit: { context: 200000, output: 32000 } }, // PCC 已下线旧模型应被清理
  });
  assert.equal("m-removed" in oc, false, "已不在 PCC 启用目录的 models 必须移除");
  assert.deepEqual(Object.keys(oc).sort(), [...entries.map((e) => e.id)].sort());
  assert.deepEqual(oc["m-full"].limit, { context: 1048576, output: 65536 });
  assert.equal(oc["m-full"].reasoning, true);
  assert.deepEqual(oc["m-full"].variants, {
    low: { reasoningEffort: "low" },
    high: { reasoningEffort: "high" },
    xhigh: { reasoningEffort: "xhigh" },
  });
  assert.equal(oc["m-full"].attachment, true);
  assert.deepEqual(oc["m-full"].modalities, { input: ["text", "image"], output: undefined });
  assert.deepEqual(oc["m-off"].variants, {}, "不支持推理的模型必须写空 variants 以防 OpenCode 2.5.1 自动补 low/medium/high");
  assert.equal(oc["m-off"].reasoning, false);
  assert.deepEqual(oc["m-maxinput"].limit, { context: 922000, output: 128000 });
  assert.deepEqual(oc["m-bare"].limit, { context: 300000, output: 4096 });
  assert.deepEqual(oc["m-bare"].variants, {});
  assert.equal(oc["m-new"].limit, undefined); // 无元数据且无 prev 时不写 limit（交由 OpenCode 默认）
  assert.equal(oc["m-new"].modalities, undefined); // 未知模型绝不伪造图像输入
  assert.equal(oc["m-new"].attachment, undefined);
  assert.equal(oc["m-new"].reasoning, false);

  const clampedPi = buildPiCatalogModels([{ id: "clamped", name: "Clamped", modelMetadata: { id: "clamped", contextWindow: 128000, maxOutputTokens: 384000 } }], []);
  const clampedOc = buildOpenCodeCatalogModels([{ id: "clamped", name: "Clamped", modelMetadata: { id: "clamped", contextWindow: 128000, maxOutputTokens: 384000 } }], {});
  assert.equal(clampedPi[0].maxTokens, 128000);
  assert.deepEqual(clampedOc.clamped.limit, { context: 128000, output: 128000 });
  const preservedPi = buildPiCatalogModels([{ id: "m-off", name: "m-off" }], [{ id: "m-off", api: "openai-responses", promptCache: { short: 300 }, compat: { sendSessionAffinityHeaders: true }, reasoning: false }]);
  assert.equal(preservedPi[0].api, "openai-responses");
  assert.deepEqual(preservedPi[0].promptCache, { short: 300 });
  assert.deepEqual(preservedPi[0].compat, { sendSessionAffinityHeaders: true, supportsReasoningEffort: false });
  const preservedOc = buildOpenCodeCatalogModels([{ id: "m-off", name: "m-off" }], { "m-off": { options: { custom: true }, tool_call: false } });
  assert.deepEqual(preservedOc["m-off"].options, { custom: true });
  assert.equal(preservedOc["m-off"].tool_call, false);
});

async function runProvidersTakeover(
  sandbox: ReturnType<typeof createTestSandbox> extends Promise<infer T> ? T : never,
  targetId: "pi" | "opencode",
) {
  const preview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
    targetId,
    dimensions: ["providers"] satisfies TakeoverDimension[],
  });
  assert.equal(preview.allowed, true, `${targetId} preview 应允许`);
  if (!preview.allowed) throw new Error(`${targetId} preview failed`);
  const tk = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
    opId: `op-meta-${targetId}-${Date.now()}`,
    targetId,
    dimensions: ["providers"],
    expectedFiles: preview.expectedFiles,
    planFingerprint: preview.planFingerprint,
  });
  assert.equal(tk.status, "committed", `${targetId} takeover 应提交成功: ${JSON.stringify(tk)}`);
  return tk;
}

test("catalog model metadata · 公开接管链路端到端：index.server 透传 modelMetadata 写入 Pi models.json 与 OpenCode opencode.json 并移除旧下线模型", async (t) => {
  const sandbox = await createTestSandbox({ runId: "catalog-meta-e2e" });
  const server = http.createServer((req, res) => {
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "ok", object: "chat.completion", created: 1, model: "m", choices: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await sandbox.cleanup();
  });

  const runtime = sandbox.createServer({ initialPort: 3487 });
  await runtime.readyPromise;
  const gatewayToken = runtime.ctx.secrets.getGatewayToken().token;
  sandbox.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR] = gatewayToken;

  // 预置旧配置：含下线旧模型 stale-old 与手写继承字段
  await fs.mkdir(path.dirname(sandbox.paths.piModelsPath()), { recursive: true });
  await fs.mkdir(path.dirname(sandbox.paths.opencodeConfigPath()), { recursive: true });
  await fs.writeFile(
    sandbox.paths.piModelsPath(),
    JSON.stringify({ providers: { pcc: { baseUrl: "http://127.0.0.1:3425/v1", models: [{ id: "k-new", name: "K New Prev" }, { id: "stale-old", name: "Stale" }] }, magpie: { baseUrl: "http://127.0.0.1:3425/v1" } } }),
    "utf8",
  );
  await fs.mkdir(path.dirname(sandbox.paths.piSettingsPath()), { recursive: true });
  await fs.writeFile(sandbox.paths.piSettingsPath(), JSON.stringify({
    defaultProvider: "magpie", defaultModel: "magpie/group/normal", enabledModels: ["magpie/group/normal", "openai/gpt-user"],
    fallback: ["pcc/stale-old:high"],
  }), "utf8");
  await fs.writeFile(
    sandbox.paths.opencodeConfigPath(),
    JSON.stringify({
      model: "magpie/group/normal",
      small_model: "pcc/stale-old",
      agents: { coder: { model: "magpie/group/normal" }, reviewer: { model: "pcc/stale-old" } },
      provider: {
        magpie: { options: { baseURL: "http://127.0.0.1:3425/v1" } },
        pcc: {
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL: "http://127.0.0.1:3425/v1", apiKey: "old-key" },
          models: { "stale-old": { name: "Stale" }, "k-new": { name: "K New Prev" } },
        },
        custom: { options: { baseURL: "https://custom.example.com/v1" } },
      },
    }),
    "utf8",
  );

  // 空目录：providers 下无任何启用账号/路由组，Pi 输出 []，OpenCode 输出 {}
  // 初始先验证不含 Magpie 引用的空目录同步，避免保留旧 provider 的安全约束影响后续模型新增场景
  await fs.writeFile(sandbox.paths.piSettingsPath(), JSON.stringify({ defaultProvider: "pcc", defaultModel: "group/normal" }), "utf8");
  await fs.writeFile(sandbox.paths.opencodeConfigPath(), JSON.stringify({ provider: { pcc: { models: { "stale-old": {} } } } }), "utf8");
  await runProvidersTakeover(sandbox, "pi");
  await runProvidersTakeover(sandbox, "opencode");
  const emptyPi = JSON.parse(await fs.readFile(sandbox.paths.piModelsPath(), "utf8")) as Record<string, any>;
  const emptyOc = JSON.parse(await fs.readFile(sandbox.paths.opencodeConfigPath(), "utf8")) as Record<string, any>;
  assert.deepEqual(emptyPi.providers.pcc.models, []);
  assert.deepEqual(emptyOc.provider.pcc.models, {});
  assert.equal(emptyOc.model, undefined); // 空目录不猜测默认模型
  const emptyPiSettings = JSON.parse(await fs.readFile(sandbox.paths.piSettingsPath(), "utf8")) as Record<string, any>;
  assert.equal(emptyPiSettings.defaultProvider, "pcc");

  // 恢复真实旧配置：无映射 Magpie 引用必须保留，不能因目录后来出现模型而误删旧 provider
  await fs.writeFile(sandbox.paths.piSettingsPath(), JSON.stringify({ defaultProvider: "magpie", defaultModel: "magpie/group/normal", enabledModels: ["magpie/group/normal"] }), "utf8");
  await fs.writeFile(sandbox.paths.opencodeConfigPath(), JSON.stringify({ model: "magpie/group/normal", small_model: "pcc/stale-old", agents: { coder: { model: "magpie/group/normal" } }, provider: { magpie: { options: { baseURL: "http://127.0.0.1:3425/v1" } }, custom: { options: { baseURL: "https://custom.example.com/v1" } } } }), "utf8");

  // 经公开 RPC 写入带 modelMetadata 的账号（含跨账号部分元数据互补）
  const acct1 = await sandbox.host.invokeRpc<unknown, { ok: true; account: { accountId: string } }>("pcc.providers.upsert_account", {
    label: "Upstream 1",
    protocol: "openai_chat",
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    apiKey: "sk-test-meta-1-123456",
    models: ["k-new", "only-ctx"],
    modelMetadata: [
      { id: "k-new", contextWindow: 1048576, displayName: "K New", capabilities: { imageInput: true, reasoning: true, reasoningEfforts: ["low", "high"] } },
      { id: "only-ctx", maxInputTokens: 262144, maxOutputTokens: 8192, capabilities: { reasoning: false, imageInput: false } },
    ],
  });
  assert.equal(acct1.ok, true, JSON.stringify(acct1));
  const acct2 = await sandbox.host.invokeRpc<unknown, { ok: true; account: { accountId: string } }>("pcc.providers.upsert_account", {
    label: "Upstream 2",
    protocol: "openai_chat",
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    apiKey: "sk-test-meta-2-123456",
    models: ["k-new"],
    modelMetadata: [{ id: "k-new", maxOutputTokens: 65536 }],
  });
  assert.equal(acct2.ok, true, JSON.stringify(acct2));

  await runProvidersTakeover(sandbox, "pi");
  await runProvidersTakeover(sandbox, "opencode");

  const piModels = JSON.parse(await fs.readFile(sandbox.paths.piModelsPath(), "utf8")) as Record<string, any>;
  const piList = piModels.providers.pcc.models as Array<Record<string, any>>;
  assert.deepEqual(piList.map((m) => m.id), ["k-new", "only-ctx"]);
  const piK = piList.find((m) => m.id === "k-new")!;
  assert.equal(piK.contextWindow, 1048576);
  assert.equal(piK.maxTokens, 65536); // 第二个账号补齐 maxOutputTokens
  assert.equal(piK.reasoning, true);
  assert.deepEqual(piK.input, ["text", "image"]);
  const piOnlyCtx = piList.find((m) => m.id === "only-ctx")!;
  assert.equal(piOnlyCtx.contextWindow, 262144); // maxInputTokens 映射 contextWindow
  assert.equal(piOnlyCtx.maxTokens, 8192);
  assert.equal(piOnlyCtx.reasoning, false);
  assert.deepEqual(piOnlyCtx.input, ["text"]);
  assert.equal(piK.name, "K New");
  assert.equal(piModels.providers.pcc.baseUrl, "http://127.0.0.1:3487/v1");

  const ocConfig = JSON.parse(await fs.readFile(sandbox.paths.opencodeConfigPath(), "utf8")) as Record<string, any>;
  assert.deepEqual(Object.keys(ocConfig.provider.pcc.models), ["k-new", "only-ctx"]);
  assert.deepEqual(ocConfig.provider.pcc.models["k-new"].limit, { context: 1048576, output: 65536 });
  assert.deepEqual(ocConfig.provider.pcc.models["only-ctx"].limit, { context: 262144, output: 8192 });
  assert.deepEqual(ocConfig.provider.pcc.models["only-ctx"].variants, {});
  assert.ok(ocConfig.provider.pcc.models["k-new"].variants.low);
  assert.equal(ocConfig.provider.pcc.options.baseURL, "http://127.0.0.1:3487/v1");
  assert.equal(ocConfig.provider.pcc.models["k-new"].name, "K New");
  assert.deepEqual(ocConfig.provider.pcc.models["only-ctx"].modalities.input, ["text"]);
  assert.ok(ocConfig.provider.custom, "非 pcc 自定义 provider 保持不变");
  assert.equal(ocConfig.model, "magpie/group/normal");
  assert.equal(ocConfig.small_model, "pcc/k-new"); // 仅 PCC 自己写出的下线引用自动重绑
  assert.equal(ocConfig.agents.coder.model, "magpie/group/normal");
  assert.ok(ocConfig.provider.magpie, "未映射旧 Magpie 引用必须保留并告警");
  const piSettings = JSON.parse(await fs.readFile(sandbox.paths.piSettingsPath(), "utf8")) as Record<string, any>;
  assert.equal(piSettings.defaultProvider, "magpie");
  assert.equal(piSettings.defaultModel, "magpie/group/normal");
  assert.deepEqual(piSettings.enabledModels, ["magpie/group/normal"]);

  // 独立验证活跃 pcc/* 默认及各 Agent 引用的 reseat，不涉及 Magpie 保留分支
  await fs.writeFile(sandbox.paths.piSettingsPath(), JSON.stringify({ defaultProvider: "pcc", defaultModel: "pcc/stale-old:high", enabledModels: ["pcc/stale-old", "openai/gpt-user"], fallback: ["pcc/stale-old:high"] }), "utf8");
  await fs.writeFile(sandbox.paths.opencodeConfigPath(), JSON.stringify({ model: "pcc/stale-old", small_model: "pcc/stale-old", agents: { coder: { model: "pcc/stale-old" } }, provider: {} }), "utf8");
  await runProvidersTakeover(sandbox, "pi");
  await runProvidersTakeover(sandbox, "opencode");
  const reseatPi = JSON.parse(await fs.readFile(sandbox.paths.piSettingsPath(), "utf8")) as Record<string, any>;
  assert.equal(reseatPi.defaultModel, "k-new:high"); // defaultModel 裸 ID，保留思考后缀
  assert.deepEqual(reseatPi.enabledModels, ["pcc/k-new", "openai/gpt-user"]);
  assert.deepEqual(reseatPi.fallback, ["pcc/k-new:high"]);
  const reseatOc = JSON.parse(await fs.readFile(sandbox.paths.opencodeConfigPath(), "utf8")) as Record<string, any>;
  assert.equal(reseatOc.model, "pcc/k-new");
  assert.equal(reseatOc.small_model, "pcc/k-new");
  assert.equal(reseatOc.agents.coder.model, "pcc/k-new");

  // 自动同步：不再手动 takeover，仅保存账号元数据，已接管的 Pi/OpenCode 必须经事务得到新档位且保留用户字段
  const piBeforeAuto = JSON.parse(await fs.readFile(sandbox.paths.piModelsPath(), "utf8")) as Record<string, any>;
  piBeforeAuto.providers.pcc.models[0].promptCache = { short: 300 };
  await fs.writeFile(sandbox.paths.piModelsPath(), JSON.stringify(piBeforeAuto), "utf8");
  const ocBeforeAuto = JSON.parse(await fs.readFile(sandbox.paths.opencodeConfigPath(), "utf8")) as Record<string, any>;
  ocBeforeAuto.provider.pcc.models["k-new"].options = { custom: "keep" };
  await fs.writeFile(sandbox.paths.opencodeConfigPath(), JSON.stringify(ocBeforeAuto), "utf8");
  const updated = await sandbox.host.invokeRpc<unknown, { ok: true }>("pcc.providers.upsert_account", {
    accountId: acct1.account.accountId,
    label: "Upstream 1",
    protocol: "openai_chat",
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    models: ["k-new", "only-ctx"],
    modelMetadata: [
      { id: "k-new", contextWindow: 1048576, displayName: "K New", capabilities: { imageInput: true, reasoning: true, reasoningEfforts: ["high"] } },
      { id: "only-ctx", maxInputTokens: 262144, maxOutputTokens: 8192, capabilities: { reasoning: false, imageInput: false } },
    ],
  });
  assert.equal(updated.ok, true);
  const piAfterAuto = JSON.parse(await fs.readFile(sandbox.paths.piModelsPath(), "utf8")) as Record<string, any>;
  const autoK = piAfterAuto.providers.pcc.models.find((m: Record<string, any>) => m.id === "k-new");
  assert.deepEqual(autoK.thinkingLevelMap, { off: null, minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null });
  assert.deepEqual(autoK.promptCache, { short: 300 });
  const ocAfterAuto = JSON.parse(await fs.readFile(sandbox.paths.opencodeConfigPath(), "utf8")) as Record<string, any>;
  assert.deepEqual(ocAfterAuto.provider.pcc.models["k-new"].variants, { high: { reasoningEffort: "high" } });
  assert.deepEqual(ocAfterAuto.provider.pcc.models["k-new"].options, { custom: "keep" });
});

test("catalog model metadata · Magpie Kimi 真实档位/上下文/模态热更新到已接管 Pi/OpenCode", async (t) => {
  const sandbox = await createTestSandbox({ runId: "magpie-kimi-sync" });
  t.after(() => sandbox.cleanup());
  const runtime = sandbox.createServer({ initialPort: 3487 });
  await runtime.readyPromise;
  const gatewayToken = runtime.ctx.secrets.getGatewayToken().token;
  sandbox.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR] = gatewayToken;
  const baseUrl = "https://api.kimi.ai/coding/v1";
  const account = await sandbox.host.invokeRpc<unknown, { ok: true; account: { accountId: string } }>("pcc.providers.upsert_account", {
    label: "Kimi Code", protocol: "openai_chat", baseUrl, apiKey: "sk-test-kimi-metadata", models: ["k3.1-pro"],
    modelMetadata: [{ id: "k3.1-pro", contextWindow: 128000, capabilities: { reasoningEfforts: ["low", "medium", "high", "xhigh"] } }],
  });
  assert.equal(account.ok, true);
  await runProvidersTakeover(sandbox, "pi");
  await runProvidersTakeover(sandbox, "opencode");

  const statePath = path.join(sandbox.paths.homeDir(), ".cache", "magpie", "providers-state.json");
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  const kimiModel = { id: "k3.1-pro", name: "Kimi K3.1 Pro", efforts: ["low", "high", "max"], images: true, ownImages: true, on: true, context: 1048576, output: 1048576, inputs: ["video"] };
  await fs.writeFile(statePath, JSON.stringify({ version: "test", providers: { providers: [{ id: "kimi-code", chat: baseUrl, models: [kimiModel] }] } }), "utf8");
  const store = getProvidersStore(runtime.ctx);
  assert.ok(store, "ProvidersStore 必须已挂载");
  await new MagpieModelSync(runtime.ctx, store).refresh();
  const syncedAccount = store.getAccountSnapshot(account.account.accountId);
  assert.deepEqual(syncedAccount?.modelMetadata?.[0]?.capabilities?.reasoningEfforts, ["low", "high", "max"]);
  assert.deepEqual(syncedAccount?.modelMetadata?.[0]?.capabilities?.inputModalities, ["text", "image", "video"]);

  const pi = JSON.parse(await fs.readFile(sandbox.paths.piModelsPath(), "utf8")) as Record<string, any>;
  const piKimi = pi.providers.pcc.models.find((model: Record<string, any>) => model.id === "k3.1-pro");
  assert.equal(piKimi.contextWindow, 1048576);
  assert.equal(piKimi.maxTokens, 1048576);
  assert.deepEqual(piKimi.thinkingLevelMap, { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" });
  const oc = JSON.parse(await fs.readFile(sandbox.paths.opencodeConfigPath(), "utf8")) as Record<string, any>;
  assert.deepEqual(oc.provider.pcc.models["k3.1-pro"].variants, { low: { reasoningEffort: "low" }, high: { reasoningEffort: "high" }, max: { reasoningEffort: "max" } });
  assert.deepEqual(oc.provider.pcc.models["k3.1-pro"].limit, { context: 1048576, output: 1048576 });
});

test("catalog model metadata · 启动期已有 config.json 与 Magpie 缓存并存时绝不清空配置且零变更不写盘", async (t) => {
  const sandbox = await createTestSandbox({ runId: "magpie-startup-preserve-config" });
  t.after(() => sandbox.cleanup());

  // 预置已存在的真实风格 config.json（含既有账号、路由组与 MCP Server，configVersion=153）
  const configPath = sandbox.paths.configPath();
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(
    configPath,
    JSON.stringify({
      version: 1,
      configVersion: 153,
      sections: {
        providers: {
          accounts: [
            {
              accountId: "acct_existing_1",
              label: "Unmatched Custom",
              protocol: "anthropic_messages",
              authType: "api_key",
              baseUrl: "https://custom.example.com/anthropic",
              secretRef: "sec_1",
              disabled: false,
              state: "active",
              cooldownUntil: null,
              credentialEpoch: 1,
              models: ["custom-m1"],
            },
          ],
          groups: [
            {
              groupId: "grp_normal",
              name: "normal",
              modelAlias: "group/normal",
              disabled: false,
              members: [{ accountId: "acct_existing_1", upstreamModel: "custom-m1" }],
            },
          ],
        },
        mcp: {
          servers: [{ serverId: "srv_1", name: "KeepMe", transport: "http", url: "http://127.0.0.1:9999/mcp", enabled: true }],
          endpoints: {},
        },
        skills: { notes: {} },
        hooks: { paseoRules: [], selfChecks: {} },
        runtime: { lastPort: 3460 },
      },
    }, null, 2),
    "utf8",
  );

  // 预置已存在的 Magpie 状态缓存（复现真实本机重载竞态）
  const statePath = path.join(sandbox.paths.homeDir(), ".cache", "magpie", "providers-state.json");
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(
    statePath,
    JSON.stringify({
      version: "test",
      providers: {
        providers: [
          {
            id: "kimi-code",
            chat: "https://api.kimi.ai/coding/v1",
            models: [{ id: "k3.1-pro", name: "Kimi K3.1 Pro", efforts: ["low", "high", "max"], images: true, on: true, context: 1048576, output: 1048576 }],
          },
        ],
      },
    }),
    "utf8",
  );

  const runtime = sandbox.createServer({ initialPort: 3488 });
  await runtime.readyPromise;
  // 等待启动后后台 MagpieModelSync 微任务完成
  await new Promise((resolve) => setTimeout(resolve, 80));

  const persisted = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, any>;
  assert.equal(persisted.configVersion, 153, "无匹配元数据变更时绝不应重写 config.json 或递增版本号");
  assert.equal(persisted.sections.providers.accounts.length, 1, "既有账号必须完整保留，绝不被清空");
  assert.equal(persisted.sections.providers.groups.length, 1, "既有路由组必须完整保留");
  assert.equal(persisted.sections.mcp.servers.length, 1, "既有 MCP Server 必须完整保留");
});

test("catalog model metadata · schedulePaseoProviderRefresh 单飞合并并发请求、错误隔离并在 dispose 时中止", async (t) => {
  const sandbox = await createTestSandbox({ runId: "paseo-refresh-coalesce" });
  t.after(() => sandbox.cleanup());
  const runtime = sandbox.createServer({ initialPort: 3489 });
  await runtime.readyPromise;

  const calls: Array<{ targetId: string; paseoHome: string }> = [];
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  const firstStartedPromise = new Promise<void>((resolve) => { firstStarted = resolve; });
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

  const runner = async (req: { targetId: "pi" | "opencode"; paseoHome: string; signal: AbortSignal }) => {
    calls.push({ targetId: req.targetId, paseoHome: req.paseoHome });
    if (calls.length === 1) {
      firstStarted();
      await firstGate;
      throw new Error("simulated diagnostic failure"); // 首轮失败也不应阻断合并后的第二轮补跑
    }
  };

  // 连续触发 3 次 opencode 刷新：应只并发跑第 1 次，剩余 2 次合并为 1 次补跑
  schedulePaseoProviderRefresh(runtime.ctx, "opencode", { runner });
  await firstStartedPromise;
  schedulePaseoProviderRefresh(runtime.ctx, "opencode", { runner });
  schedulePaseoProviderRefresh(runtime.ctx, "opencode", { runner });
  assert.equal(calls.length, 1, "同目标单飞期间绝不并发拉起第二个子进程");
  releaseFirst();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls.length, 2, "合并后的 pending 应只补跑 1 次");
  assert.equal(calls[0]?.targetId, "opencode");
  assert.equal(calls[0]?.paseoHome, sandbox.paths.paseoHome());

  // 验证插件 dispose 时会 abort 飞行中的刷新并阻止后续补跑
  let aborted = false;
  let piStarted!: () => void;
  const piStartedPromise = new Promise<void>((resolve) => { piStarted = resolve; });
  let piCalls = 0;
  const hangingRunner = async (req: { targetId: "pi" | "opencode"; signal: AbortSignal }) => {
    piCalls += 1;
    piStarted();
    await new Promise<void>((resolve) => {
      req.signal.addEventListener("abort", () => {
        aborted = true;
        resolve();
      }, { once: true });
    });
  };
  schedulePaseoProviderRefresh(runtime.ctx, "pi", { runner: hangingRunner });
  await piStartedPromise;
  schedulePaseoProviderRefresh(runtime.ctx, "pi", { runner: hangingRunner });
  await runtime.dispose();
  assert.equal(aborted, true, "插件卸载时必须中止进行中的 Paseo 刷新子进程");
  assert.equal(piCalls, 1, "插件卸载后不得继续补跑 pending 刷新");

  // 验证官方 PaseoApi 路径：OpenCode 除全局刷新外，还需按活跃工作区 cwd 显式强刷（绕过 Paseo refreshAllTargets 工作区 force=false 缺陷）
  const sandbox2 = await createTestSandbox({ runId: "paseo-refresh-api" });
  t.after(() => sandbox2.cleanup());
  const runtime2 = sandbox2.createServer({ initialPort: 3490 });
  await runtime2.readyPromise;
  const apiCalls: Array<unknown> = [];
  const fakePaseo = {
    providers: {
      refresh: async (opts?: unknown) => {
        apiCalls.push(opts);
        return { acknowledged: true, requestId: "req-1" };
      },
    },
    workspaces: {
      list: async () => ({
        entries: [
          { workspaceDirectory: "/ws/alpha", projectRootPath: "/ws/alpha" },
          { workspaceDirectory: "/ws/alpha", projectRootPath: "/ws/alpha" }, // 重复目录应去重
          { projectRootPath: "/ws/beta" }, // 缺 workspaceDirectory 时回退 projectRootPath
        ],
      }),
    },
  };
  schedulePaseoProviderRefresh(runtime2.ctx, "opencode", { paseo: fakePaseo as never });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(
    apiCalls,
    [
      { providers: ["opencode"] },
      { cwd: "/ws/alpha", providers: ["opencode"] },
      { cwd: "/ws/beta", providers: ["opencode"] },
    ],
    "OpenCode 应先刷新全局再按去重后的活跃工作区 cwd 显式强刷",
  );

  apiCalls.length = 0;
  schedulePaseoProviderRefresh(runtime2.ctx, "pi", { paseo: fakePaseo as never });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(apiCalls, [{ providers: ["pi"] }], "Pi 为全局共享目录，仅需一次全局刷新无需扇出工作区");
});
