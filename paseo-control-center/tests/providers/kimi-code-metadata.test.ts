import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { sha256Buffer } from "../../server/core/atomic-fs";
import { createProvidersModuleRegistrar } from "../../server/modules/providers";
import {
  isOfficialKimiCodeBaseUrl,
  withKimiCodeMetadata,
} from "../../server/modules/providers/helpers/kimi-code-metadata";
import { clearMagpieModelCatalogCache } from "../../server/modules/providers/helpers/model-metadata-catalog";
import type { ProviderModelMetadata } from "../../shared/rpc";
import { createTestSandbox } from "../core/helpers/sandbox";

// 改动原因：验证 Kimi Code 官方端点与已核实型号只读补全、非官方/未知型号隔离、显式优先与无本机缓存 RPC 链路零写盘；影响范围：tests/providers/kimi-code-metadata.test.ts

describe("Kimi Code 官方元数据只读补全（withKimiCodeMetadata）", () => {
  it("严格限定官方 HTTPS host + /coding 路径，排除平台版、中转、伪造域名与带凭据 URL", () => {
    const allowed = [
      "https://api.kimi.ai/coding",
      "https://api.kimi.ai/coding/",
      "https://api.kimi.ai/coding/v1",
      "https://api.kimi.ai/coding/v1/",
      "https://api.kimi.com/coding",
      "https://api.kimi.com/coding/v1",
      "https://API.KIMI.AI:443/coding/v1",
    ];
    for (const url of allowed) {
      assert.equal(isOfficialKimiCodeBaseUrl(url), true, `应识别官方 Kimi Code 端点: ${url}`);
    }

    const denied = [
      "",
      "not-a-url",
      "http://api.kimi.ai/coding/v1",
      "https://user:pass@api.kimi.ai/coding/v1",
      "https://api.kimi.ai:8443/coding/v1",
      "https://api.kimi.ai/v1",
      "https://api.kimi.ai/coding-fake",
      "https://api.kimi.ai.evil.com/coding/v1",
      "https://sub.api.kimi.ai/coding/v1",
      "https://api.moonshot.cn/v1",
      "https://api.moonshot.cn/anthropic",
      "https://api.moonshot.ai/v1",
      "https://platform.kimi.com/v1",
      "https://platform.kimi.ai/v1",
      "https://llm-proxy.intra.xiaojukeji.com/v1",
      "https://relay.example.com/coding/v1",
    ];
    for (const url of denied) {
      assert.equal(isOfficialKimiCodeBaseUrl(url), false, `严禁匹配非官方/非 coding 端点: ${url}`);
    }
  });

  it("仅补全官方 k3.2-flash 缺项且不伪造输出长度，未知型号与平台/中转绝不套入三档", () => {
    const result = withKimiCodeMetadata("https://api.kimi.ai/coding/v1", [
      "k3.2-flash",
      "k3.1-pro",
      "k3.1-pro-highspeed",
      "k3.2-flash-preview",
      "kimi-k3.2-flash",
      "unknown-model",
    ]);
    assert.deepEqual(result, [
      {
        id: "k3.2-flash",
        contextWindow: 1_048_576,
        capabilities: {
          imageInput: true,
          inputModalities: ["text", "image", "video"],
          reasoning: true,
          reasoningEfforts: ["low", "high", "max"],
        },
        metadataSource: "catalog",
      },
    ]);
    assert.equal(result[0]!.maxOutputTokens, undefined, "严禁伪造输出长度");

    // 平台版与中转即使含同名 k3.2-flash 也不套用官方三档
    for (const nonOfficial of [
      "https://api.moonshot.cn/v1",
      "https://api.moonshot.ai/v1",
      "https://relay.example.com/coding/v1",
    ]) {
      const explicit: ProviderModelMetadata[] = [{ id: "k3.2-flash", maxOutputTokens: 16_384 }];
      const out = withKimiCodeMetadata(nonOfficial, ["k3.2-flash"], explicit);
      assert.deepEqual(out, explicit);
      assert.notEqual(out[0], explicit[0], "返回对象必须深拷贝避免污染入参");
    }
  });

  it("上游与手填显式值严格优先：保留 []、false、maxInputTokens、已有档位与未声明 extra 元数据", () => {
    const explicit: ProviderModelMetadata[] = [
      {
        id: "k3.2-flash",
        contextWindow: 262_144,
        maxOutputTokens: 32_768,
        capabilities: {
          imageInput: false,
          reasoning: false,
          inputModalities: ["text"],
          reasoningEfforts: [],
        },
        metadataSource: "upstream",
      },
      {
        id: "extra-not-in-models",
        maxOutputTokens: 4_096,
      },
    ];
    const snapshotBefore = structuredClone(explicit);
    const out = withKimiCodeMetadata("https://api.kimi.ai/coding", ["k3.2-flash"], explicit);
    assert.deepEqual(out, explicit, "全部显式字段均存在时应原样保留，不得被官方三档或图像/视频覆盖");
    assert.deepEqual(explicit, snapshotBefore, "严禁就地修改入参");

    // 显式 maxInputTokens 不叠加冲突 contextWindow；显式 imageInput: false 不补含 image 的 inputModalities
    const partial = withKimiCodeMetadata("https://api.kimi.ai/coding/v1", ["k3.2-flash"], [
      { id: "k3.2-flash", maxInputTokens: 524_288, capabilities: { imageInput: false } },
    ]);
    assert.deepEqual(partial, [
      {
        id: "k3.2-flash",
        maxInputTokens: 524_288,
        capabilities: {
          imageInput: false,
          reasoning: true,
          reasoningEfforts: ["low", "high", "max"],
        },
        metadataSource: "catalog",
      },
    ]);

    // 显式 reasoningEfforts: [] 不被三档覆盖且不强制 reasoning: true
    const emptyEfforts = withKimiCodeMetadata("https://api.kimi.ai/coding/v1", ["k3.2-flash"], [
      { id: "k3.2-flash", capabilities: { reasoningEfforts: [] } },
    ]);
    assert.deepEqual(emptyEfforts[0]!.capabilities?.reasoningEfforts, []);
    assert.equal(emptyEfforts[0]!.capabilities?.reasoning, undefined);
    assert.equal(emptyEfforts[0]!.contextWindow, 1_048_576);
    assert.equal(emptyEfforts[0]!.maxOutputTokens, undefined);
    assert.equal(emptyEfforts[0]!.metadataSource, "catalog");

    // 显式 upstream 仅提供 contextWindow 时补全其余缺失项并标记 catalog
    const fromUpstream = withKimiCodeMetadata("https://api.kimi.ai/coding/v1", ["k3.2-flash"], [
      { id: "k3.2-flash", contextWindow: 1_048_576, metadataSource: "upstream" },
    ]);
    assert.equal(fromUpstream[0]!.metadataSource, "catalog");
    assert.deepEqual(fromUpstream[0]!.capabilities?.reasoningEfforts, ["low", "high", "max"]);
  });

  it("无本机 Magpie 缓存时 pcc.providers.list 仍只读补全官方 k3.2-flash，不写盘、不污染平台/中转，且 discover_models 不套入非官方", async () => {
    const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-24T00:00:00Z" });
    const runtime = sandbox.createServer({
      initialPort: 0,
      modules: [createProvidersModuleRegistrar()],
    });
    const mockRelay = http.createServer((req, res) => {
      if (req.url === "/coding/v1/models") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ object: "list", data: [{ id: "k3.2-flash" }] }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((resolve) => mockRelay.listen(0, "127.0.0.1", () => resolve()));
    const addr = mockRelay.address();
    const port = addr && typeof addr === "object" ? addr.port : 0;

    try {
      await runtime.readyPromise;
      clearMagpieModelCatalogCache();

      // 确认 sandbox 内完全没有本机 Magpie 缓存文件
      const cachePath = path.join(sandbox.homeDir, ".cache", "magpie", "providers-state.json");
      await assert.rejects(() => fs.stat(cachePath));

      const kimiOpenAi = await sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
        label: "Kimi Code",
        protocol: "openai_chat",
        baseUrl: "https://api.kimi.ai/coding/v1",
        apiKey: "sk-kimi-test-001",
        models: ["k3.2-flash", "unknown-model"],
        modelMetadata: [{ id: "k3.2-flash", contextWindow: 1_048_576 }],
      });
      const kimiAnthro = await sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
        label: "Kimi Code",
        protocol: "anthropic_messages",
        baseUrl: "https://api.kimi.ai/coding",
        apiKey: "sk-kimi-test-001",
        models: ["k3.2-flash"],
        modelMetadata: [],
      });
      const kimiEmptyEfforts = await sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
        label: "Kimi Code Custom",
        protocol: "openai_chat",
        baseUrl: "https://api.kimi.ai/coding/v1",
        apiKey: "sk-kimi-test-002",
        models: ["k3.2-flash"],
        modelMetadata: [{ id: "k3.2-flash", capabilities: { reasoningEfforts: [] } }],
      });
      const moonshotPlatform = await sandbox.host.invokeRpc<any, any>("pcc.providers.upsert_account", {
        label: "Moonshot Platform",
        protocol: "openai_chat",
        baseUrl: "https://api.moonshot.cn/v1",
        apiKey: "sk-moonshot-test-003",
        models: ["k3.2-flash"],
        modelMetadata: [],
      });
      assert.equal(kimiOpenAi.ok && kimiAnthro.ok && kimiEmptyEfforts.ok && moonshotPlatform.ok, true);

      const cfgHashBefore = sha256Buffer(await fs.readFile(sandbox.paths.configPath()));
      sandbox.clearWriteEvents();

      const listed = await sandbox.host.invokeRpc<any, any>("pcc.providers.list", {});
      assert.equal(listed.ok, true);
      assert.equal(sandbox.writeEvents.length, 0, "providers.list 严禁写入磁盘");
      assert.equal(sha256Buffer(await fs.readFile(sandbox.paths.configPath())), cfgHashBefore);

      const openAiView = listed.accounts.find((a: any) => a.accountId === kimiOpenAi.account.accountId);
      assert.deepEqual(openAiView.modelMetadata, [{ id: "k3.2-flash", contextWindow: 1_048_576 }], "raw modelMetadata 不得被回写");
      assert.equal(openAiView.resolvedModelMetadata.length, 1, "unknown-model 不得被补全");
      assert.deepEqual(openAiView.resolvedModelMetadata[0], {
        id: "k3.2-flash",
        contextWindow: 1_048_576,
        capabilities: {
          imageInput: true,
          inputModalities: ["text", "image", "video"],
          reasoning: true,
          reasoningEfforts: ["low", "high", "max"],
        },
        metadataSource: "catalog",
      });

      const anthroView = listed.accounts.find((a: any) => a.accountId === kimiAnthro.account.accountId);
      assert.deepEqual(anthroView.modelMetadata, [], "Anthropic 通道原始空元数据不得被回写");
      assert.deepEqual(anthroView.resolvedModelMetadata[0], openAiView.resolvedModelMetadata[0]);

      const customView = listed.accounts.find((a: any) => a.accountId === kimiEmptyEfforts.account.accountId);
      assert.deepEqual(customView.resolvedModelMetadata[0].capabilities.reasoningEfforts, [], "手填 [] 必须保留");

      const platformView = listed.accounts.find((a: any) => a.accountId === moonshotPlatform.account.accountId);
      assert.equal(platformView.resolvedModelMetadata, undefined, "平台版不得套用 Kimi Code 补全");

      // 非官方本地 mock 即使路径为 /coding/v1 且返回 k3.2-flash，discover_models 也绝不套用三档
      const disc = await sandbox.host.invokeRpc<any, any>("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: `http://127.0.0.1:${port}/coding/v1`,
        apiKey: "sk-local-relay",
      });
      assert.equal(disc.ok, true);
      assert.deepEqual(disc.models, [{ id: "k3.2-flash" }]);
      assert.equal(disc.resolvedModelMetadata, undefined);
      assert.equal(sandbox.writeEvents.length, 0);
    } finally {
      await new Promise<void>((resolve) => {
        mockRelay.closeAllConnections?.();
        mockRelay.close(() => resolve());
      });
      await sandbox.cleanup();
    }
  });
});
