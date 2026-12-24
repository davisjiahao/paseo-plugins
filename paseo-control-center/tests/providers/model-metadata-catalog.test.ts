import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { sha256Buffer } from "../../server/core/atomic-fs";
import { createProvidersModuleRegistrar, getProvidersStore } from "../../server/modules/providers";
import { normalizeReasoningEfforts, normalizeSelectedModelMetadata } from "../../server/modules/providers/helpers/model-discovery";
import { MagpieModelSync } from "../../server/modules/providers/magpie-model-sync";
import { GATEWAY_TOKEN_ENV_VAR } from "../../shared/constants";
import type { PreviewTakeoverResult, TakeoverDimension } from "../../shared/types";
import type { TakeoverOutput } from "../../shared/rpc";
import {
  ALL_REASONING_EFFORTS,
  clearMagpieModelCatalogCache,
  enrichAccountModelMetadata,
  isFallbackAllEfforts,
  loadMagpieModelCatalog,
  resolveCatalogModel,
} from "../../server/modules/providers/helpers/model-metadata-catalog";
import { type ProviderModelMetadata, ProviderModelMetadataSchema } from "../../shared/rpc";
import { createTestSandbox } from "../core/helpers/sandbox";

// 改动原因：验证 Magpie 只读模型元数据目录、跨 Provider 完整度优选、去后缀/前缀别名补全、全 7 档兜底纠偏、缓存失效与 RPC 只读增强零写盘；影响范围：tests/providers/model-metadata-catalog.test.ts

function buildSampleProvidersState(): {
  version: number;
  providers: {
    providers: Array<{
      id: string;
      models: Array<{
        id: string;
        name: string;
        on: boolean;
        context?: number;
        output?: number;
        efforts?: string[];
        images?: boolean;
        inputs?: string[];
      }>;
    }>;
  };
} {
  return {
    version: 1,
    providers: {
      providers: [
        {
          id: "llmproxy",
          models: [
            {
              id: "glm-5.3-internal",
              name: "glm-5.3-internal",
              on: true,
              efforts: [...ALL_REASONING_EFFORTS],
              images: false,
            },
            {
              id: "glm-5.3",
              name: "GLM-5.3",
              on: false,
              context: 1_000_000,
              output: 128_000,
              efforts: ["low", "high", "max"],
              images: false,
            },
            {
              id: "deepseek-v4.1-flash",
              name: "DeepSeek V4.1 Flash Incomplete",
              on: true,
              context: 128_000,
              efforts: [...ALL_REASONING_EFFORTS],
              images: false,
            },
            {
              id: "ant-5.5-snt-nexus",
              name: "ant-5.5-snt-nexus",
              on: true,
              efforts: [...ALL_REASONING_EFFORTS],
              images: false,
            },
            {
              id: "ant-5.5-snt",
              name: "ant-5.5-snt",
              on: false,
              efforts: [...ALL_REASONING_EFFORTS],
              images: false,
            },
            {
              id: "oai-6.3-ast-nexus",
              name: "oai-6.3-ast-nexus",
              on: true,
              efforts: [...ALL_REASONING_EFFORTS],
              images: false,
            },
            {
              id: "chain-base",
              name: "Chain Base",
              on: false,
              context: 200_000,
              output: 32_000,
              efforts: ["low", "medium", "high"],
              images: true,
            },
          ],
        },
        {
          id: "kimi-code",
          models: [
            {
              id: "k3.1-pro",
              name: "Kimi K3.1 Pro",
              on: true,
              context: 1_048_576,
              output: 1_048_576,
              efforts: ["low", "high", "max"],
              images: true,
              inputs: ["video"],
            },
          ],
        },
        {
          id: "zcode",
          models: [
            {
              id: "GLM-5.4",
              name: "GLM-5.4",
              on: true,
              context: 500_000,
              output: 128_000,
              efforts: ["low", "high", "max"],
              images: true,
            },
            {
              id: "GLM-5.3",
              name: "GLM-5.3 ZCode",
              on: false,
              context: 500_000,
              output: 64_000,
              efforts: ["low", "high", "max"],
              images: false,
            },
          ],
        },
        {
          id: "workbuddy",
          models: [
            {
              id: "deepseek-v4.1-flash",
              name: "DeepSeek V4.1 Flash",
              on: false,
              context: 1_048_576,
              output: 384_000,
              efforts: ["none", "low", "high", "max"],
              images: true,
            },
          ],
        },
        {
          id: "google",
          models: [
            {
              id: "models/gemini-4-carbon",
              name: "Gemini 4 Carbon",
              on: true,
              context: 1_048_576,
              output: 65_536,
              efforts: ["low", "medium", "high"],
              images: true,
              inputs: ["video", "audio"],
            },
          ],
        },
        {
          id: "codex",
          models: [
            {
              id: "gpt-6.2-astra",
              name: "GPT-6.2 Astra",
              on: true,
              context: 272_000,
              output: 128_000,
              efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
              images: true,
            },
          ],
        },
      ],
    },
  };
}

async function writeCatalogFile(homeDir: string, payload: unknown): Promise<string> {
  const filePath = path.join(homeDir, ".cache", "magpie", "providers-state.json");
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, typeof payload === "string" ? payload : JSON.stringify(payload, null, 2), "utf8");
  return filePath;
}

describe("Magpie 模型元数据目录与去后缀别名补全", () => {
  it("isFallbackAllEfforts 与 sanitizeCapabilities(reasoningEfforts) 契约正确", () => {
    assert.equal(isFallbackAllEfforts([...ALL_REASONING_EFFORTS]), true);
    assert.equal(isFallbackAllEfforts(["max", "xhigh", "high", "medium", "low", "minimal", "none"]), true);
    assert.equal(isFallbackAllEfforts(["low", "high", "max"]), false);
    assert.equal(isFallbackAllEfforts(["low", "medium", "high", "xhigh", "max", "ultra"]), false);
    assert.equal(isFallbackAllEfforts([]), false);
    assert.equal(isFallbackAllEfforts(undefined), false);

    const sanitized = normalizeSelectedModelMetadata(
      ["m1"],
      [
        {
          id: "m1",
          capabilities: {
            imageInput: false,
            reasoningEfforts: ["LOW", "high", "ultra", "high", "max"],
          },
        },
      ],
    );
    assert.deepEqual(sanitized, [
      {
        id: "m1",
        capabilities: {
          imageInput: false,
          reasoningEfforts: ["low", "high", "max"],
        },
      },
    ]);

    const parsed = ProviderModelMetadataSchema.parse({
      id: "glm-5.3-internal",
      contextWindow: 1_000_000,
      capabilities: { reasoningEfforts: ["low", "high", "max"] },
      metadataSource: "alias",
      resolvedFromModelId: "glm-5.3",
    });
    assert.equal(parsed.metadataSource, "alias");
    assert.equal(parsed.resolvedFromModelId, "glm-5.3");
  });

  it("跨 Provider 全量索引、去后缀/前缀别名纠偏与显式优先不覆盖", async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "pcc-magpie-cat-"));
    try {
      clearMagpieModelCatalogCache();
      await writeCatalogFile(tmpHome, buildSampleProvidersState());
      const catalog = loadMagpieModelCatalog({ homeDir: tmpHome });
      assert.equal(catalog.loaded, true);

      // 1. glm-5.3-internal：全 7 档无 ctx 兜底被 glm-5.3 纠偏为 1M/128K + low/high/max（而非 zcode 500K/64K）
      const explicitFallback: ProviderModelMetadata[] = [
        {
          id: "glm-5.3-internal",
          capabilities: {
            reasoningEfforts: [...ALL_REASONING_EFFORTS],
          },
        },
        {
          id: "ant-5.5-snt-nexus",
          maxInputTokens: 1_000_000,
          maxOutputTokens: 128_000,
        },
        {
          id: "glm-5.4",
          contextWindow: 256_000,
          maxOutputTokens: 16_384,
          capabilities: {
            imageInput: false,
            toolCalling: true,
            reasoning: false,
            reasoningEfforts: ["low"],
          },
          metadataSource: "upstream" as const,
        },
        {
          id: "explicit-ctx-with-all-efforts",
          contextWindow: 300_000,
          capabilities: {
            reasoningEfforts: [...ALL_REASONING_EFFORTS],
          },
        },
      ];

      const models = [
        "glm-5.3-internal",
        "kimi-k3.1-pro-nexus",
        "glm-5.4-nexus",
        "deepseek-v4.1-flash-internal",
        "ant-5.5-snt-nexus",
        "glm-5.4",
        "oai-6.3-ast-nexus",
        "totally-unknown-model-xyz",
        "google/gemini-4-carbon",
        "chain-base-preview-internal:batch@200k",
        "gpt-6.2-astra",
        "explicit-ctx-with-all-efforts",
      ];

      const enriched = enrichAccountModelMetadata({
        models,
        modelMetadata: explicitFallback,
        homeDir: tmpHome,
      });
      const byId = new Map(enriched.map((m) => [m.id, m]));

      // glm-5.3-internal
      assert.deepEqual(byId.get("glm-5.3-internal"), {
        id: "glm-5.3-internal",
        displayName: "GLM-5.3",
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        capabilities: {
          imageInput: false,
          reasoningEfforts: ["low", "high", "max"],
        },
        metadataSource: "alias",
        resolvedFromModelId: "glm-5.3",
      });

      // kimi-k3.1-pro-nexus（去 -nexus + 去 kimi- 命中 k3.1-pro）
      assert.deepEqual(byId.get("kimi-k3.1-pro-nexus"), {
        id: "kimi-k3.1-pro-nexus",
        displayName: "Kimi K3.1 Pro",
        contextWindow: 1_048_576,
        maxOutputTokens: 1_048_576,
        capabilities: {
          imageInput: true,
          inputModalities: ["video"],
          reasoningEfforts: ["low", "high", "max"],
        },
        metadataSource: "alias",
        resolvedFromModelId: "k3.1-pro",
      });

      // glm-5.4-nexus（跨 Provider 大小写不敏感命中 ZCode GLM-5.4）
      assert.deepEqual(byId.get("glm-5.4-nexus"), {
        id: "glm-5.4-nexus",
        displayName: "GLM-5.4",
        contextWindow: 500_000,
        maxOutputTokens: 128_000,
        capabilities: {
          imageInput: true,
          reasoningEfforts: ["low", "high", "max"],
        },
        metadataSource: "alias",
        resolvedFromModelId: "GLM-5.4",
      });

      // deepseek-v4.1-flash-internal（跨 Provider / on: false 优选完整非兜底条目 workbuddy）
      assert.deepEqual(byId.get("deepseek-v4.1-flash-internal"), {
        id: "deepseek-v4.1-flash-internal",
        displayName: "DeepSeek V4.1 Flash",
        contextWindow: 1_048_576,
        maxOutputTokens: 384_000,
        capabilities: {
          imageInput: true,
          reasoningEfforts: ["none", "low", "high", "max"],
        },
        metadataSource: "alias",
        resolvedFromModelId: "deepseek-v4.1-flash",
      });

      // ant-5.5-snt-nexus（保留上游 maxInputTokens / maxOutputTokens 且不被 7 档兜底污染）
      assert.deepEqual(byId.get("ant-5.5-snt-nexus"), {
        id: "ant-5.5-snt-nexus",
        maxInputTokens: 1_000_000,
        maxOutputTokens: 128_000,
      });

      // 显式字段优先绝不被目录覆盖（含显式 false）；大小写不敏感精确命中时仅补齐缺失 displayName
      assert.deepEqual(byId.get("glm-5.4"), {
        id: "glm-5.4",
        displayName: "GLM-5.4",
        contextWindow: 256_000,
        maxOutputTokens: 16_384,
        capabilities: {
          imageInput: false,
          toolCalling: true,
          reasoning: false,
          reasoningEfforts: ["low"],
        },
        metadataSource: "catalog",
        resolvedFromModelId: "GLM-5.4",
      });
      // 上述仅补齐了缺失 displayName，核心数值与布尔能力绝未被覆盖；再测显式含 displayName 时完全保持 upstream
      const fullyExplicit = enrichAccountModelMetadata({
        models: ["glm-5.4"],
        modelMetadata: [
          {
            id: "glm-5.4",
            displayName: "My Custom GLM",
            contextWindow: 256_000,
            maxOutputTokens: 16_384,
            capabilities: {
              imageInput: false,
              toolCalling: true,
              reasoning: false,
              reasoningEfforts: ["low"],
            },
            metadataSource: "upstream",
          },
        ],
        catalog,
      });
      assert.deepEqual(fullyExplicit[0], {
        id: "glm-5.4",
        displayName: "My Custom GLM",
        contextWindow: 256_000,
        maxOutputTokens: 16_384,
        capabilities: {
          imageInput: false,
          toolCalling: true,
          reasoning: false,
          reasoningEfforts: ["low"],
        },
        metadataSource: "upstream",
      });

      // 未知模型与纯兜底占位模型不瞎编任何数值
      assert.equal(byId.get("oai-6.3-ast-nexus"), undefined);
      assert.equal(byId.get("totally-unknown-model-xyz"), undefined);
      assert.equal(resolveCatalogModel(catalog, "totally-unknown-model-xyz"), undefined);

      // 前缀剥离 google/gemini-4-carbon 命中 models/gemini-4-carbon，循环后缀剥离命中 chain-base
      assert.equal(byId.get("google/gemini-4-carbon")?.resolvedFromModelId, "models/gemini-4-carbon");
      assert.equal(byId.get("google/gemini-4-carbon")?.metadataSource, "alias");
      assert.equal(byId.get("chain-base-preview-internal:batch@200k")?.resolvedFromModelId, "chain-base");
      assert.equal(byId.get("chain-base-preview-internal:batch@200k")?.contextWindow, 200_000);

      // Magpie 超集档位 "ultra" 自动过滤，仅保留契约 7 档白名单
      assert.deepEqual(byId.get("gpt-6.2-astra")?.capabilities?.reasoningEfforts, [
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]);
      assert.equal(byId.get("gpt-6.2-astra")?.metadataSource, "catalog");

      // 入参对象零就地修改
      assert.deepEqual(explicitFallback[0]?.capabilities?.reasoningEfforts, [...ALL_REASONING_EFFORTS]);
      assert.equal(explicitFallback[0]?.contextWindow, undefined);

      // 显式拥有 contextWindow 时，全 7 档不被覆盖；显式有 maxInputTokens 时不覆盖且不叠冲突 contextWindow
      const guardRes = enrichAccountModelMetadata({
        models: ["glm-5.3-internal"],
        modelMetadata: [
          {
            id: "glm-5.3-internal",
            contextWindow: 512_000,
            capabilities: { reasoningEfforts: [...ALL_REASONING_EFFORTS] },
          },
        ],
        catalog,
      });
      assert.equal(guardRes[0]?.contextWindow, 512_000);
      assert.deepEqual(guardRes[0]?.capabilities?.reasoningEfforts, [...ALL_REASONING_EFFORTS]);

      // 七档本身不是目录占位的证据；没有同名占位记录时保留手填档位。
      const manual = enrichAccountModelMetadata({
        models: ["glm-5.4"],
        modelMetadata: [{ id: "glm-5.4", capabilities: { reasoningEfforts: [...ALL_REASONING_EFFORTS] } }],
        catalog,
      });
      assert.deepEqual(manual[0]?.capabilities?.reasoningEfforts, [...ALL_REASONING_EFFORTS]);

      const maxInputGuard = enrichAccountModelMetadata({
        models: ["glm-5.3-internal"],
        modelMetadata: [
          {
            id: "glm-5.3-internal",
            maxInputTokens: 1_000_000,
            maxOutputTokens: 128_000,
          },
        ],
        catalog,
      });
      assert.equal(maxInputGuard[0]?.contextWindow, undefined);
      assert.equal(maxInputGuard[0]?.maxInputTokens, 1_000_000);
      assert.equal(maxInputGuard[0]?.maxOutputTokens, 128_000);
      assert.deepEqual(maxInputGuard[0]?.capabilities?.reasoningEfforts, ["low", "high", "max"]);
    } finally {
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  });

  it("缓存文件缺失/损坏安全降级且 mtime+size 变化自动刷新失效", async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "pcc-magpie-cache-"));
    try {
      clearMagpieModelCatalogCache();
      // 1. 缺失文件安全返回空目录
      const missing = loadMagpieModelCatalog({ homeDir: tmpHome });
      assert.equal(missing.loaded, false);
      assert.equal(missing.exact.size, 0);

      // 2. 损坏 JSON 安全返回空目录且零抛错
      const filePath = await writeCatalogFile(tmpHome, "{corrupt json");
      const corrupt = loadMagpieModelCatalog({ homeDir: tmpHome });
      assert.equal(corrupt.loaded, false);

      // 3. 写入合法文件后刷新生效
      await writeCatalogFile(tmpHome, {
        version: 1,
        providers: {
          providers: [
            {
              id: "p1",
              models: [{ id: "demo-a", name: "Demo A", context: 64_000, output: 8_192, efforts: ["low"] }],
            },
          ],
        },
      });
      const first = loadMagpieModelCatalog({ homeDir: tmpHome });
      assert.equal(first.loaded, true);
      assert.equal(resolveCatalogModel(first, "demo-a")?.entry.contextWindow, 64_000);

      // 同 mtime+size 命中内存缓存返回同一实例
      const second = loadMagpieModelCatalog({ homeDir: tmpHome });
      assert.equal(second, first);

      // 更新文件内容并显式推进 mtime 触发缓存刷新
      await writeCatalogFile(tmpHome, {
        version: 1,
        providers: {
          providers: [
            {
              id: "p1",
              models: [{ id: "demo-a", name: "Demo A V2", context: 256_000, output: 32_768, efforts: ["low", "high"] }],
            },
          ],
        },
      });
      const bumpedTime = new Date(Date.now() + 5_000);
      await fs.utimes(filePath, bumpedTime, bumpedTime);
      const refreshed = loadMagpieModelCatalog({ homeDir: tmpHome });
      assert.notEqual(refreshed, first);
      assert.equal(resolveCatalogModel(refreshed, "demo-a")?.entry.contextWindow, 256_000);
      assert.deepEqual(resolveCatalogModel(refreshed, "demo-a")?.entry.reasoningEfforts, ["low", "high"]);

      // 文件删除后淘汰旧缓存并安全返回空目录
      await fs.rm(filePath);
      const removed = loadMagpieModelCatalog({ homeDir: tmpHome });
      assert.equal(removed.loaded, false);
      assert.equal(removed.exact.size, 0);
    } finally {
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  });

  it("pcc.providers.list 与 pcc.providers.discover_models 只读补全、零写盘且隔离凭据", async () => {
    const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-24T00:00:00Z" });
    const runtime = sandbox.createServer({
      initialPort: 0,
      modules: [createProvidersModuleRegistrar()],
    });
    const secret = "sk-magpie-secret-isolation-987654";
    const mockUpstream = http.createServer((req, res) => {
      if (req.url?.startsWith("/v1beta/models")) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({
          models: [{ name: "models/gemini-4-carbon", supportedGenerationMethods: ["generateContent"] }],
        }));
        return;
      }
      if (req.url === "/v1/models") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              { id: "glm-5.3-internal" },
              { id: "kimi-k3.1-pro-nexus" },
              { id: "ant-5.5-snt-nexus", max_input_tokens: 1_000_000, max_output_tokens: 128_000 },
              { id: "secret-name-model" },
              { id: "vendor/demo" },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", () => resolve()));
    const addr = mockUpstream.address();
    const port = addr && typeof addr === "object" ? addr.port : 0;

    try {
      await runtime.readyPromise;
      clearMagpieModelCatalogCache();

      const state = buildSampleProvidersState();
      state.providers.providers[0]!.models.push({
        id: `${secret}/demo`,
        name: "Public demo",
        context: 64_000,
        on: false,
      });
      state.providers.providers[0]!.models.push({
        id: "secret-name-model",
        name: `Leaked ${secret}`,
        on: true,
        context: 128_000,
        output: 16_000,
        efforts: ["low", "high"],
        images: false,
      });
      await writeCatalogFile(sandbox.homeDir, state);

      // 1. 新增账号，故意只保存 models 与部分元数据
      const upserted = await sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
        label: "LLM Proxy",
        protocol: "openai_chat",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: secret,
        models: [
          "glm-5.3-internal",
          "kimi-k3.1-pro-nexus",
          "glm-5.4-nexus",
          "deepseek-v4.1-flash-internal",
          "ant-5.5-snt-nexus",
          "secret-name-model",
          "vendor/demo",
          "unknown-only-model",
        ],
        modelMetadata: [
          { id: "glm-5.3-internal", capabilities: { reasoningEfforts: [...ALL_REASONING_EFFORTS] } },
          { id: "ant-5.5-snt-nexus", maxInputTokens: 1_000_000, maxOutputTokens: 128_000 },
        ],
      });
      assert.equal(upserted.ok, true);

      const configBeforeRaw = await fs.readFile(sandbox.paths.configPath());
      const configBeforeHash = sha256Buffer(configBeforeRaw);
      sandbox.clearWriteEvents();

      // 2. pcc.providers.list 返回只读增强且严禁写入 config.json
      const listed = await sandbox.host.invokeRpc<any, any>("pcc.providers.list", {});
      assert.equal(listed.ok, true);
      assert.equal(sandbox.writeEvents.length, 0, "list 不得触发任何磁盘写入");
      assert.equal(sha256Buffer(await fs.readFile(sandbox.paths.configPath())), configBeforeHash);

      const acctView = listed.accounts[0];
      const listById = new Map<string, any>(acctView.resolvedModelMetadata.map((m: any) => [m.id, m]));
      assert.equal(listById.get("glm-5.3-internal").contextWindow, 1_000_000);
      assert.equal(listById.get("glm-5.3-internal").maxOutputTokens, 128_000);
      assert.deepEqual(listById.get("glm-5.3-internal").capabilities.reasoningEfforts, ["low", "high", "max"]);
      assert.equal(listById.get("glm-5.3-internal").metadataSource, "alias");
      assert.equal(listById.get("glm-5.3-internal").resolvedFromModelId, "glm-5.3");
      assert.equal(listById.get("kimi-k3.1-pro-nexus").resolvedFromModelId, "k3.1-pro");
      assert.equal(listById.get("glm-5.4-nexus").contextWindow, 500_000);
      assert.equal(listById.get("deepseek-v4.1-flash-internal").maxOutputTokens, 384_000);
      assert.equal(listById.get("ant-5.5-snt-nexus").maxInputTokens, 1_000_000);
      assert.equal(listById.get("ant-5.5-snt-nexus").maxOutputTokens, 128_000);
      assert.equal(listById.get("secret-name-model").displayName, undefined, "目录 displayName 含账号密钥时必须剥离");
      assert.equal(listById.get("secret-name-model").contextWindow, 128_000);
      assert.equal(listById.get("unknown-only-model"), undefined);
      assert.equal(listById.get("vendor/demo")?.metadataSource, "alias");
      assert.equal(listById.get("vendor/demo")?.resolvedFromModelId, undefined);
      assert.equal(JSON.stringify(listed).includes(secret), false, "list 响应严禁泄露账号密钥");

      // 3. 确认 persisted config.json 仍保持原始元数据（未被别名补全回写）
      const persistedCfg = JSON.parse(await fs.readFile(sandbox.paths.configPath(), "utf8"));
      const persistedMeta = persistedCfg.sections.providers.accounts[0].modelMetadata;
      assert.equal(persistedMeta.length, 2);
      assert.deepEqual(acctView.modelMetadata, persistedMeta, "加载编辑器时，原始字段不应夹带目录推断值");
      assert.equal(persistedMeta[0].contextWindow, undefined);

      // 4. discover_models 同样返回只读补全结果且零写盘
      const disc = await sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: secret,
      });
      assert.equal(disc.ok, true);
      assert.equal(sandbox.writeEvents.length, 0, "discover_models 不得触发任何磁盘写入");
      const discById = new Map<string, any>(disc.resolvedModelMetadata.map((m: any) => [m.id, m]));
      const rawGlm = disc.models.find((m: any) => m.id === "glm-5.3-internal");
      assert.ok(rawGlm);
      assert.equal(rawGlm.contextWindow, undefined, "勾选模型时不能把别名推断的窗口写进草稿");
      assert.equal(rawGlm.capabilities?.reasoningEfforts, undefined);
      assert.equal(rawGlm.metadataSource, undefined);
      assert.equal(discById.get("glm-5.3-internal").contextWindow, 1_000_000);
      assert.deepEqual(discById.get("glm-5.3-internal").capabilities.reasoningEfforts, ["low", "high", "max"]);
      assert.equal(discById.get("kimi-k3.1-pro-nexus").resolvedFromModelId, "k3.1-pro");
      assert.equal(discById.get("secret-name-model").displayName, undefined);
      assert.equal(discById.get("vendor/demo")?.contextWindow, 64_000);
      assert.equal(discById.get("vendor/demo")?.resolvedFromModelId, undefined);
      assert.equal(JSON.stringify(disc).includes(secret), false, "discover_models 响应严禁泄露账号密钥");

      // Gemini 原生发现已去掉 models/，目录补全不能改变用于路由和保存的裸 ID。
      const gemini = await sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "gemini",
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: secret,
      });
      assert.equal(gemini.ok, true);
      assert.deepEqual(gemini.models, [{ id: "gemini-4-carbon" }]);
      const display = gemini.resolvedModelMetadata[0];
      assert.equal(display?.id, "gemini-4-carbon");
      assert.equal(display.metadataSource, "alias");
      assert.equal(display.resolvedFromModelId, "models/gemini-4-carbon");
      assert.equal(display.contextWindow, 1_048_576);
      assert.deepEqual(display.capabilities.reasoningEfforts, ["low", "medium", "high"]);
      assert.equal(sandbox.writeEvents.length, 0);
    } finally {
      await new Promise<void>((resolve) => {
        mockUpstream.closeAllConnections?.();
        mockUpstream.close(() => resolve());
      });
      await sandbox.cleanup();
    }
  });

  it("显式 [] 与 undefined 严格区分：归一化不丢空数组、纯非法数组回退 undefined、目录补全不覆盖 []、隔离跨目录只读与同端点热同步", async () => {
    // 1. 归一化层：[] 保留为 []，undefined 保持 undefined，纯非法非空数组按未知处理不伪造 []
    assert.deepEqual(normalizeReasoningEfforts([]), []);
    assert.equal(normalizeReasoningEfforts(undefined), undefined);
    assert.equal(normalizeReasoningEfforts(["ultra", "invalid"]), undefined);
    const sanitized = normalizeSelectedModelMetadata(
      ["m-empty", "m-unknown", "m-invalid"],
      [
        { id: "m-empty", capabilities: { reasoning: true, reasoningEfforts: [] } },
        { id: "m-unknown", capabilities: { reasoning: true } },
        { id: "m-invalid", capabilities: { reasoning: true, reasoningEfforts: ["ultra"] } },
      ],
    );
    const byId = new Map(sanitized.map((item) => [item.id, item]));
    assert.deepEqual(byId.get("m-empty")?.capabilities?.reasoningEfforts, []);
    assert.equal(byId.get("m-unknown")?.capabilities?.reasoningEfforts, undefined);
    assert.equal(byId.get("m-invalid")?.capabilities?.reasoningEfforts, undefined);

    // 2. 目录补全层：显式 [] 绝不被目录非空档位覆盖；目录显式 efforts: [] 仅在账号未知时补全到只读视图
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "pcc-magpie-empty-efforts-"));
    try {
      clearMagpieModelCatalogCache();
      await writeCatalogFile(tmpHome, {
        version: 1,
        providers: {
          providers: [
            {
              id: "kimi-code",
              chat: "https://api.kimi.ai/coding/v1",
              models: [
                { id: "glm-5.3", name: "GLM 5.3", on: true, context: 1_000_000, output: 128_000, efforts: ["low", "high", "max"] },
                { id: "toggle-only", name: "Toggle Only", on: true, context: 128_000, output: 16_384, efforts: [] },
              ],
            },
          ],
        },
      } as never);
      const catalog = loadMagpieModelCatalog({ homeDir: tmpHome });
      assert.equal(catalog.loaded, true);

      const enriched = enrichAccountModelMetadata({
        models: ["glm-5.3", "toggle-only"],
        modelMetadata: [{ id: "glm-5.3", capabilities: { reasoning: true, reasoningEfforts: [] } }],
        catalog,
      });
      const eById = new Map(enriched.map((item) => [item.id, item]));
      assert.deepEqual(
        eById.get("glm-5.3")?.capabilities?.reasoningEfforts,
        [],
        "账号显式 reasoningEfforts: [] 绝不得被目录非空档位覆盖",
      );
      assert.deepEqual(
        eById.get("toggle-only")?.capabilities?.reasoningEfforts,
        [],
        "账号未声明档位时，只读视图保留目录显式 []",
      );
    } finally {
      clearMagpieModelCatalogCache();
      await fs.rm(tmpHome, { recursive: true, force: true });
    }

    // 3. 隔离沙箱：跨目录只读别名推断绝不写回 config.json/Pi/OpenCode，同端点 MagpieModelSync 正常同步并保留 []
    const sandbox = await createTestSandbox({ runId: "catalog-vs-hotsync-isolation" });
    try {
      clearMagpieModelCatalogCache();
      const runtime = sandbox.createServer({ initialPort: 3491 });
      await runtime.readyPromise;
      sandbox.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR] = runtime.ctx.secrets.getGatewayToken().token;

      const sameEndpoint = "https://api.kimi.ai/coding/v1";
      const otherEndpoint = "https://other-proxy.example.com/v1";

      const crossAcct = await sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
        label: "Cross Catalog Proxy",
        protocol: "openai_chat",
        baseUrl: otherEndpoint,
        apiKey: "sk-cross-catalog-test-001",
        models: ["glm-5.3-internal"],
        modelMetadata: [],
      });
      assert.equal(crossAcct.ok, true);

      const sameAcct = await sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
        label: "Same Endpoint Kimi",
        protocol: "openai_chat",
        baseUrl: sameEndpoint,
        apiKey: "sk-same-endpoint-test-002",
        models: ["toggle-only"],
        modelMetadata: [{ id: "toggle-only", capabilities: { reasoning: true, reasoningEfforts: [] } }],
      });
      assert.equal(sameAcct.ok, true);

      // 接管 Pi / OpenCode（仅接管原始配置）
      for (const targetId of ["pi", "opencode"] as const) {
        const preview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
          targetId,
          dimensions: ["providers"] satisfies TakeoverDimension[],
        });
        assert.equal(preview.allowed, true);
        if (!preview.allowed) throw new Error(`${targetId} preview failed`);
        const tk = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
          opId: `op-iso-${targetId}-${Date.now()}`,
          targetId,
          dimensions: ["providers"],
          expectedFiles: preview.expectedFiles,
          planFingerprint: preview.planFingerprint,
        });
        assert.equal(tk.status, "committed");
      }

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
                chat: sameEndpoint,
                models: [
                  { id: "glm-5.3", name: "GLM 5.3", on: true, context: 1_000_000, output: 128_000, efforts: ["low", "high", "max"] },
                  { id: "toggle-only", name: "Toggle Only", on: true, context: 128_000, output: 16_384, efforts: [] },
                ],
              },
            ],
          },
        }),
        "utf8",
      );

      // list 只读视图：跨目录别名补全出现在 resolvedModelMetadata，但原始 modelMetadata 仍为空
      const listRes = await sandbox.host.invokeRpc<any, any>("pcc.providers.list", {});
      assert.equal(listRes.ok, true);
      const crossView = listRes.accounts.find((a: any) => a.accountId === crossAcct.account.accountId);
      assert.deepEqual(crossView.modelMetadata, []);
      assert.equal(crossView.resolvedModelMetadata?.[0]?.metadataSource, "alias");
      assert.equal(crossView.resolvedModelMetadata?.[0]?.resolvedFromModelId, "glm-5.3");

      // 执行同端点热同步：同端点 toggle-only 更新 ctx/output 并保留 []，跨目录 glm-5.3-internal 绝不回写
      const store = getProvidersStore(runtime.ctx);
      assert.ok(store);
      await new MagpieModelSync(runtime.ctx, store).refresh();

      const crossSnapshot = store.getAccountSnapshot(crossAcct.account.accountId);
      assert.deepEqual(crossSnapshot?.modelMetadata ?? [], [], "跨目录别名推断不得经热同步写入 config.json");

      const sameSnapshot = store.getAccountSnapshot(sameAcct.account.accountId);
      assert.equal(sameSnapshot?.modelMetadata?.[0]?.contextWindow, 128_000);
      assert.deepEqual(sameSnapshot?.modelMetadata?.[0]?.capabilities?.reasoningEfforts, [], "同端点热同步必须保留显式 []");

      const piModels = JSON.parse(await fs.readFile(sandbox.paths.piModelsPath(), "utf8")) as Record<string, any>;
      const piCross = (piModels.providers.pcc.models as Array<Record<string, any>>).find((m) => m.id === "glm-5.3-internal");
      assert.equal(piCross?.contextWindow, undefined, "跨目录别名推断不得流入接管同步的 Pi models.json");
      const piToggle = (piModels.providers.pcc.models as Array<Record<string, any>>).find((m) => m.id === "toggle-only");
      assert.equal(piToggle?.contextWindow, 128_000);
      assert.equal(piToggle?.reasoning, false, "显式 [] 在 Pi 同步中仍代表无可选档位");

      const ocConfig = JSON.parse(await fs.readFile(sandbox.paths.opencodeConfigPath(), "utf8")) as Record<string, any>;
      assert.equal(ocConfig.provider.pcc.models["glm-5.3-internal"]?.limit, undefined, "跨目录别名推断不得流入接管同步的 OpenCode opencode.json");
      assert.deepEqual(ocConfig.provider.pcc.models["toggle-only"]?.limit, { context: 128_000, output: 16_384 });
      assert.deepEqual(ocConfig.provider.pcc.models["toggle-only"]?.variants, {});
    } finally {
      clearMagpieModelCatalogCache();
      await sandbox.cleanup();
    }
  });
});
