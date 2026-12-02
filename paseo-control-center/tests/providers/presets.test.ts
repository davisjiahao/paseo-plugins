import assert from "node:assert/strict"; // 引入严格断言库校对目录与固定期望清单
import fs from "node:fs"; // 引入文件系统只读读取工作区内固定期望夹具
import path from "node:path"; // 引入路径工具定位工作区夹具
import { describe, it } from "node:test"; // 引入 Node 原生测试框架
import { buildUpstreamUrl } from "../../server/modules/providers/helpers/upstream-request"; // 引入真实上游 URL 拼接函数校验有效目标地址
import {
  PROVIDER_PRESET_CATALOG,
  type ProviderPresetCatalog,
  getProviderPresetById,
  getProviderVariantDrilldown,
  isLoopbackUrl,
  searchProviderPresets,
} from "../../shared/provider-presets"; // 引入生产供应商预设目录与纯检索函数

// 改动原因：为 PQS-04C 编写工作区自包含的离线目录门禁测试；业务背景：锁死 51 处独立 defaultModel、DeepSeek /responses、xAI/Copilot OAuth 边界、CC Switch v4.0.47 增量（Gemini OpenAI Chat /v1beta/openai 与 TeleAI->XingChenAGI）及单条漂移必红灯；影响范围：tests/providers/

interface ExpectationProvider {
  id: string;
  name: string;
  requiredAliases: string[];
  variantCount: number;
  restrictedCount: number;
}

interface ExpectationVariant {
  id: string;
  providerId: string;
  protocol: "openai_chat" | "openai_responses" | "anthropic_messages" | "gemini";
  baseUrl: string;
  pathMode: "legacy" | "base-relative";
  credentialMode: "protocol-default" | "bearer" | "loopback-none";
  defaultModel: string | null;
  expectedInferenceUrl: string;
  expectedDiscoveryUrl: string;
}

interface ExpectationRestricted {
  id: string;
  providerId: string;
  category: "oauth" | "cloud_signature" | "needs_parameters" | "adapter_required";
  oauthProvider: "codex" | "claude" | "antigravity" | null;
  endpointTemplate: string | null;
}

interface ExpectationSourceMapping {
  sourceId: string;
  disposition: "quick_setup" | "restricted";
  providerId: string;
  targetId: string;
  protocol?: "openai_chat" | "openai_responses" | "anthropic_messages" | "gemini";
  baseUrl?: string;
  pathMode?: "legacy" | "base-relative";
  credentialMode?: "protocol-default" | "bearer" | "loopback-none";
  defaultModel?: string | null;
  expectedInferenceUrl?: string;
  expectedDiscoveryUrl?: string;
  restrictedCategory?: "oauth" | "cloud_signature" | "needs_parameters" | "adapter_required";
  oauthProvider?: "codex" | "claude" | "antigravity" | null;
  endpointTemplate?: string | null;
}

interface PresetExpectationsManifest {
  schemaVersion: number;
  sourceTag: string;
  sourceCommit: string;
  generatedFrom: string[];
  totalProviders: number;
  totalVariants: number;
  totalRestrictedEntries: number;
  totalSourceObservations: number;
  modelSplitsCount: number;
  providers: ExpectationProvider[];
  variants: ExpectationVariant[];
  restrictedEntries: ExpectationRestricted[];
  sourceMappings: ExpectationSourceMapping[];
  exceptionSourceIds: string[];
}

const EXPECTATIONS_PATH = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "fixtures/preset-catalog-expectations.json",
);

function loadExpectations(): PresetExpectationsManifest {
  assert.equal(fs.existsSync(EXPECTATIONS_PATH), true, `缺少工作区固定期望夹具: ${EXPECTATIONS_PATH}`);
  return JSON.parse(fs.readFileSync(EXPECTATIONS_PATH, "utf8")) as PresetExpectationsManifest;
}

function computeTargetUrls(variant: {
  protocol: ExpectationVariant["protocol"];
  baseUrl: string;
  pathMode: ExpectationVariant["pathMode"];
  defaultModel?: string;
}): { inferenceUrl: string; discoveryUrl: string } {
  const inferencePath =
    variant.protocol === "openai_chat"
      ? "/v1/chat/completions"
      : variant.protocol === "openai_responses"
        ? "/v1/responses"
        : variant.protocol === "anthropic_messages"
          ? "/v1/messages"
          : `/v1beta/models/${encodeURIComponent(variant.defaultModel || "mock-model")}:generateContent`;
  const discoveryPath = variant.protocol === "gemini" ? "/v1beta/models" : "/v1/models";
  return {
    inferenceUrl: buildUpstreamUrl(variant.baseUrl, inferencePath, variant.pathMode).toString(),
    discoveryUrl: buildUpstreamUrl(variant.baseUrl, discoveryPath, variant.pathMode).toString(),
  };
}

function verifyCatalogAgainstExpectations(
  catalog: ProviderPresetCatalog,
  expectations: PresetExpectationsManifest,
): void {
  assert.equal(catalog.tag, expectations.sourceTag, "目录 tag 必须对齐最新源基线");
  assert.equal(catalog.commit, expectations.sourceCommit, "目录 commit 必须对齐最新源基线");
  assert.equal(catalog.providers.length, expectations.totalProviders, "规范供应商组数必须一致");

  const providerMap = new Map(catalog.providers.map((p) => [p.id, p]));
  const variantMap = new Map<string, { providerId: string; variant: ProviderPresetCatalog["providers"][number]["variants"][number] }>();
  const restrictedMap = new Map<string, { providerId: string; entry: ProviderPresetCatalog["providers"][number]["restrictedEntries"][number] }>();

  for (const p of catalog.providers) {
    for (const v of p.variants) {
      assert.ok(!variantMap.has(v.id), `重复 variant.id: ${v.id}`);
      variantMap.set(v.id, { providerId: p.id, variant: v });
    }
    for (const r of p.restrictedEntries) {
      assert.ok(!restrictedMap.has(r.id), `重复 restricted.id: ${r.id}`);
      restrictedMap.set(r.id, { providerId: p.id, entry: r });
    }
  }

  assert.equal(variantMap.size, expectations.totalVariants, "生产目录可快配变体总数必须与固定期望一致");
  assert.equal(restrictedMap.size, expectations.totalRestrictedEntries, "生产目录受限条目总数必须与固定期望一致");

  for (const expProv of expectations.providers) {
    const actual = providerMap.get(expProv.id);
    assert.ok(actual, `缺少预期供应商分组: ${expProv.id}`);
    assert.equal(actual.name, expProv.name, `供应商展示名漂移: ${expProv.id}`);
    assert.equal(actual.variants.length, expProv.variantCount, `供应商变体数漂移: ${expProv.id}`);
    assert.equal(actual.restrictedEntries.length, expProv.restrictedCount, `供应商受限条目数漂移: ${expProv.id}`);
    for (const alias of expProv.requiredAliases) {
      assert.ok(actual.aliases.includes(alias), `供应商 ${expProv.id} 缺少必需别名: ${alias}`);
    }
  }

  for (const expVar of expectations.variants) {
    const hit = variantMap.get(expVar.id);
    assert.ok(hit, `缺少预期变体: ${expVar.id}`);
    assert.equal(hit.providerId, expVar.providerId, `变体所属供应商漂移: ${expVar.id}`);
    assert.equal(hit.variant.protocol, expVar.protocol, `变体协议漂移: ${expVar.id}`);
    assert.equal(hit.variant.baseUrl, expVar.baseUrl, `变体 baseUrl 漂移: ${expVar.id}`);
    assert.equal(hit.variant.pathMode, expVar.pathMode, `变体 pathMode 漂移: ${expVar.id}`);
    assert.equal(hit.variant.credentialMode, expVar.credentialMode, `变体 credentialMode 漂移: ${expVar.id}`);
    assert.equal(hit.variant.defaultModel ?? null, expVar.defaultModel, `变体 defaultModel 漂移: ${expVar.id}`);
    const urls = computeTargetUrls(hit.variant);
    assert.equal(urls.inferenceUrl, expVar.expectedInferenceUrl, `变体推理目标 URL 漂移: ${expVar.id}`);
    assert.equal(urls.discoveryUrl, expVar.expectedDiscoveryUrl, `变体模型发现目标 URL 漂移: ${expVar.id}`);
  }

  for (const expRes of expectations.restrictedEntries) {
    const hit = restrictedMap.get(expRes.id);
    assert.ok(hit, `缺少预期受限条目: ${expRes.id}`);
    assert.equal(hit.providerId, expRes.providerId, `受限条目所属供应商漂移: ${expRes.id}`);
    assert.equal(hit.entry.category, expRes.category, `受限条目分类漂移: ${expRes.id}`);
    assert.equal(hit.entry.oauthProvider ?? null, expRes.oauthProvider, `受限条目 OAuth 归属漂移: ${expRes.id}`);
    assert.equal(hit.entry.endpointTemplate ?? null, expRes.endpointTemplate, `受限条目模板漂移: ${expRes.id}`);
  }

  const seenSourceIds = new Set<string>();
  for (const mapping of expectations.sourceMappings) {
    assert.ok(!seenSourceIds.has(mapping.sourceId), `固定期望 sourceId 重复: ${mapping.sourceId}`);
    seenSourceIds.add(mapping.sourceId);
    if (mapping.disposition === "quick_setup") {
      const hit = variantMap.get(mapping.targetId);
      assert.ok(hit, `来源 ${mapping.sourceId} 指向缺失变体 ${mapping.targetId}`);
      assert.equal(hit.providerId, mapping.providerId, `来源 ${mapping.sourceId} 供应商不匹配`);
      assert.equal(hit.variant.protocol, mapping.protocol, `来源 ${mapping.sourceId} 协议不匹配`);
      assert.equal(hit.variant.baseUrl, mapping.baseUrl, `来源 ${mapping.sourceId} baseUrl 不匹配`);
      assert.equal(hit.variant.pathMode, mapping.pathMode, `来源 ${mapping.sourceId} pathMode 不匹配`);
      assert.equal(hit.variant.credentialMode, mapping.credentialMode, `来源 ${mapping.sourceId} credentialMode 不匹配`);
      assert.equal(hit.variant.defaultModel ?? null, mapping.defaultModel ?? null, `来源 ${mapping.sourceId} defaultModel 不匹配`);
      const urls = computeTargetUrls(hit.variant);
      assert.equal(urls.inferenceUrl, mapping.expectedInferenceUrl, `来源 ${mapping.sourceId} 推理 URL 不匹配`);
      assert.equal(urls.discoveryUrl, mapping.expectedDiscoveryUrl, `来源 ${mapping.sourceId} 发现 URL 不匹配`);
    } else {
      const hit = restrictedMap.get(mapping.targetId);
      assert.ok(hit, `来源 ${mapping.sourceId} 指向缺失受限条目 ${mapping.targetId}`);
      assert.equal(hit.providerId, mapping.providerId, `来源 ${mapping.sourceId} 供应商不匹配`);
      assert.equal(hit.entry.category, mapping.restrictedCategory, `来源 ${mapping.sourceId} 受限分类不匹配`);
      assert.equal(hit.entry.oauthProvider ?? null, mapping.oauthProvider ?? null, `来源 ${mapping.sourceId} OAuth 不匹配`);
    }
  }
  assert.equal(seenSourceIds.size, expectations.totalSourceObservations, "来源观测映射总数必须完整");

  for (const excSid of expectations.exceptionSourceIds) {
    assert.ok(seenSourceIds.has(excSid), `exceptions 记录未被门禁覆盖: ${excSid}`);
  }
}

describe("PQS-04C · 供应商预设生产目录、v4.0.47 增量与离线固定期望门禁", () => {
  it("覆盖全部 132 组厂商并支持中英文、别名与域名检索及多维度下钻", () => {
    assert.equal(PROVIDER_PRESET_CATALOG.tag, "v4.0.47");
    assert.equal(PROVIDER_PRESET_CATALOG.commit, "95d4ce7bfdd1814b239ec8961d6dd29cc69e4945");
    assert.equal(PROVIDER_PRESET_CATALOG.providers.length, 132, "生产目录必须完整包含 132 个规范供应商分组");

    const requiredSearches: Array<{ query: string; expectId: string; expectName: string }> = [
      { query: "OpenAI", expectId: "openai", expectName: "OpenAI" },
      { query: "Anthropic", expectId: "anthropic", expectName: "Anthropic" },
      { query: "Gemini", expectId: "google-gemini", expectName: "Google Gemini" },
      { query: "DeepSeek", expectId: "deepseek", expectName: "DeepSeek" },
      { query: "OpenRouter", expectId: "openrouter", expectName: "OpenRouter" },
      { query: "通义千问", expectId: "ai", expectName: "千问AI平台" },
      { query: "QwenCloud", expectId: "qwencloud", expectName: "QwenCloud" },
      { query: "月之暗面", expectId: "kimi", expectName: "Kimi" },
      { query: "智谱", expectId: "zhipu-glm", expectName: "Zhipu GLM" },
      { query: "MiniMax", expectId: "minimax", expectName: "MiniMax" },
      { query: "火山方舟", expectId: "volcengine", expectName: "Volcengine" },
      { query: "腾讯混元", expectId: "tencent-cloud", expectName: "Tencent Cloud" },
      { query: "百度千帆", expectId: "baidu-qianfan", expectName: "Baidu Qianfan" },
      { query: "硅基流动", expectId: "siliconflow", expectName: "SiliconFlow" },
      { query: "Grok", expectId: "xai-grok", expectName: "xAI (Grok)" },
      { query: "Mistral", expectId: "mistral-ai", expectName: "Mistral AI" },
      { query: "Groq", expectId: "groq", expectName: "Groq" },
      { query: "Together", expectId: "together-ai", expectName: "Together AI" },
      { query: "Fireworks", expectId: "fireworks-ai", expectName: "Fireworks AI" },
      { query: "NVIDIA", expectId: "nvidia", expectName: "Nvidia" },
      { query: "Vercel", expectId: "vercel-ai-gateway", expectName: "Vercel AI Gateway" },
      { query: "Ollama", expectId: "ollama", expectName: "Ollama" },
      { query: "LM Studio", expectId: "lm-studio", expectName: "LM Studio" },
      { query: "BytePlus", expectId: "byteplus", expectName: "BytePlus" },
      { query: "StepFun", expectId: "stepfun", expectName: "StepFun" },
      { query: "Longcat", expectId: "longcat", expectName: "Longcat" },
      { query: "MiMo", expectId: "xiaomi-mimo", expectName: "Xiaomi MiMo" },
      { query: "XingChenAGI", expectId: "teleai", expectName: "XingChenAGI" },
      { query: "TeleAI", expectId: "teleai", expectName: "XingChenAGI" },
    ];

    for (const item of requiredSearches) {
      const hits = searchProviderPresets(item.query);
      assert.ok(
        hits.some((p) => p.id === item.expectId && p.name === item.expectName),
        `检索 "${item.query}" 必须命中供应商 "${item.expectId}:${item.expectName}"`,
      );
    }

    const byUrl = searchProviderPresets("openrouter.ai");
    assert.ok(byUrl.some((p) => p.name === "OpenRouter"), "应支持按端点 URL 片段检索供应商");

    const kimi = searchProviderPresets("Kimi").find((p) => p.name === "Kimi");
    assert.ok(kimi, "Kimi 预设必须存在");
    const kimiDrill = getProviderVariantDrilldown(kimi);
    assert.ok(kimiDrill.regions.includes("cn") && kimiDrill.regions.includes("intl"), "Kimi 必须区分国内与国际地区");
    assert.ok(kimiDrill.plans.includes("coding"), "Kimi 必须保留 coding plan 变体");
    assert.ok(
      kimi.variants.some((v) => v.credentialMode === "bearer" && v.protocol === "anthropic_messages"),
      "Kimi Claude ANTHROPIC_AUTH_TOKEN 变体必须标明 explicit bearer",
    );

    const zhipu = searchProviderPresets("Zhipu GLM").find((p) => p.name === "Zhipu GLM");
    assert.ok(zhipu, "Zhipu GLM 预设必须存在");
    assert.ok(
      zhipu.variants.some(
        (v) =>
          v.protocol === "openai_chat" &&
          v.baseUrl === "https://open.bigmodel.cn/api/coding/paas/v4" &&
          v.pathMode === "base-relative",
      ),
      "Zhipu GLM coding paas v4 端点必须启用 base-relative",
    );

    const volcengine = searchProviderPresets("Volcengine").find((p) => p.name === "Volcengine");
    assert.ok(volcengine, "Volcengine 预设必须存在");
    assert.ok(
      volcengine.variants.some(
        (v) => v.baseUrl === "https://ark.cn-beijing.volces.com/api/v3" && v.pathMode === "base-relative",
      ),
      "Volcengine /api/v3 端点必须启用 base-relative",
    );

    const tencent = searchProviderPresets("Tencent Cloud").find((p) => p.name === "Tencent Cloud");
    assert.ok(tencent, "Tencent Cloud 预设必须存在");
    assert.ok(
      tencent.variants.some(
        (v) => v.baseUrl === "https://api.lkeap.cloud.tencent.com/plan/v3" && v.pathMode === "base-relative",
      ),
      "Tencent Cloud /plan/v3 端点必须启用 base-relative",
    );

    for (const localName of ["Ollama", "LM Studio"]) {
      const localProvider = searchProviderPresets(localName).find((p) => p.name === localName);
      assert.ok(localProvider, `${localName} 预设必须存在`);
      assert.ok(localProvider.variants.length > 0, `${localName} 必须至少包含一个可快配变体`);
      for (const v of localProvider.variants) {
        assert.equal(v.credentialMode, "loopback-none", `${localName} 变体应显式使用 loopback-none`);
        assert.equal(isLoopbackUrl(v.baseUrl), true, `${localName} 端点必须是环回地址: ${v.baseUrl}`);
      }
    }

    const bedrock = searchProviderPresets("AWS Bedrock").find((p) => p.name === "AWS Bedrock");
    assert.ok(bedrock, "AWS Bedrock 分组应存在于目录中以便展示受限提示");
    assert.ok(
      bedrock.restrictedEntries.some((r) => r.category === "cloud_signature"),
      "AWS Bedrock 原生条目必须归类为 cloud_signature",
    );
    assert.ok(
      bedrock.restrictedEntries.some((r) => r.category === "needs_parameters"),
      "AWS Bedrock 带 ${AWS_REGION} 的 OpenAI 端点必须归类为 needs_parameters",
    );

    const cloudflare = searchProviderPresets("Cloudflare AI Gateway").find((p) => p.name === "Cloudflare AI Gateway");
    assert.ok(cloudflare, "Cloudflare AI Gateway 应存在于目录中");
    assert.ok(
      cloudflare.restrictedEntries.some((r) => r.category === "needs_parameters"),
      "Cloudflare 占位符模板必须归类为 needs_parameters",
    );
  });

  it("专项修正：DeepSeek Responses /responses、Gemini OpenAI Chat /v1beta/openai、51 处独立模型及 OAuth 边界", () => {
    // 1. DeepSeek Responses 必须命中根路径 /responses 与 /models（非 /v1/responses）
    const deepseek = getProviderPresetById("deepseek");
    assert.ok(deepseek, "DeepSeek 预设必须存在");
    const dsResponses = deepseek.variants.find((v) => v.id === "deepseek--v4");
    assert.ok(dsResponses, "DeepSeek Responses 变体 deepseek--v4 必须保留稳定 ID");
    assert.equal(dsResponses.protocol, "openai_responses");
    assert.equal(dsResponses.baseUrl, "https://api.deepseek.com");
    assert.equal(dsResponses.pathMode, "base-relative");
    assert.equal(
      buildUpstreamUrl(dsResponses.baseUrl, "/v1/responses", dsResponses.pathMode).toString(),
      "https://api.deepseek.com/responses",
    );
    assert.equal(
      buildUpstreamUrl(dsResponses.baseUrl, "/v1/models", dsResponses.pathMode).toString(),
      "https://api.deepseek.com/models",
    );

    // 2. Google Gemini 新增 OpenAI Chat 兼容变体（https://generativelanguage.googleapis.com/v1beta/openai）
    const gemini = getProviderPresetById("google-gemini");
    assert.ok(gemini, "Google Gemini 预设必须存在");
    const geminiOpenAi = gemini.variants.find((v) => v.id === "google-gemini--v2");
    assert.ok(geminiOpenAi, "Google Gemini 必须包含 v4.0.47 OpenAI Chat 兼容变体 google-gemini--v2");
    assert.equal(geminiOpenAi.protocol, "openai_chat");
    assert.equal(geminiOpenAi.baseUrl, "https://generativelanguage.googleapis.com/v1beta/openai");
    assert.equal(geminiOpenAi.pathMode, "base-relative");
    assert.equal(geminiOpenAi.credentialMode, "protocol-default");
    assert.equal(geminiOpenAi.defaultModel, "gemini-4-carbon");
    assert.equal(
      buildUpstreamUrl(geminiOpenAi.baseUrl, "/v1/models", geminiOpenAi.pathMode).toString(),
      "https://generativelanguage.googleapis.com/v1beta/openai/models",
    );
    assert.equal(
      buildUpstreamUrl(geminiOpenAi.baseUrl, "/v1/chat/completions", geminiOpenAi.pathMode).toString(),
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    );

    // 3. OpenRouter Responses 保留 gpt-6.1-sol 与 x-ai/grok-4.7 两个独立默认模型变体
    const openrouter = getProviderPresetById("openrouter");
    assert.ok(openrouter, "OpenRouter 预设必须存在");
    const orCodex = openrouter.variants.find((v) => v.id === "openrouter--v3");
    const orGrok = openrouter.variants.find(
      (v) => v.protocol === "openai_responses" && v.defaultModel === "x-ai/grok-4.7",
    );
    assert.equal(orCodex?.defaultModel, "openai/gpt-6.1-sol", "openrouter--v3 必须保留稳定 ID 与 openai/gpt-6.1-sol");
    assert.ok(orGrok, "OpenRouter 必须独立保留 x-ai/grok-4.7 Responses 变体");
    assert.equal(orGrok.baseUrl, "https://openrouter.ai/api/v1");
    assert.equal(orGrok.pathMode, "base-relative");

    // 4. OAuth 边界：仅真实支持的三厂商保留 oauthProvider；xAI 与 Copilot 严禁指向其他厂商
    const openai = getProviderPresetById("openai");
    const anthropic = getProviderPresetById("anthropic");
    const xai = getProviderPresetById("xai-grok");
    const copilot = getProviderPresetById("github-copilot");
    assert.ok(openai?.restrictedEntries.some((r) => r.category === "oauth" && r.oauthProvider === "codex"));
    assert.ok(anthropic?.restrictedEntries.some((r) => r.category === "oauth" && r.oauthProvider === "claude"));
    assert.ok(gemini.restrictedEntries.some((r) => r.category === "oauth" && r.oauthProvider === "antigravity"));
    assert.ok(xai && xai.restrictedEntries.length > 0);
    for (const r of xai.restrictedEntries) {
      assert.equal(r.category, "oauth");
      assert.equal(r.oauthProvider, undefined, `xAI 受限 OAuth 条目不得指到其他厂商: ${r.id}`);
      assert.doesNotMatch(r.reason, /\b(claude|codex|antigravity)\b/i);
    }
    assert.ok(copilot && copilot.restrictedEntries.length > 0);
    for (const r of copilot.restrictedEntries) {
      assert.equal(r.category, "oauth");
      assert.equal(r.oauthProvider, undefined, `GitHub Copilot 受限 OAuth 条目不得指到其他厂商: ${r.id}`);
      assert.doesNotMatch(r.reason, /\b(claude|codex|antigravity)\b/i);
    }
  });

  it("生产目录严格纯净：无凭据、无 [1m] 修饰符、无占位符 URL、无未知字段与脚本", () => {
    const allowedProviderKeys = new Set(["id", "name", "aliases", "tags", "variants", "restrictedEntries"]);
    const allowedVariantKeys = new Set([
      "id",
      "label",
      "region",
      "plan",
      "protocol",
      "baseUrl",
      "pathMode",
      "credentialMode",
      "defaultModel",
      "sourceRefs",
    ]);
    const allowedRestrictedKeys = new Set([
      "id",
      "label",
      "category",
      "oauthProvider",
      "endpointTemplate",
      "reason",
      "sourceRefs",
    ]);

    const seenProviderIds = new Set<string>();
    const seenVariantIds = new Set<string>();
    const seenRestrictedIds = new Set<string>();

    for (const provider of PROVIDER_PRESET_CATALOG.providers) {
      assert.ok(!seenProviderIds.has(provider.id), `重复 provider.id: ${provider.id}`);
      seenProviderIds.add(provider.id);
      for (const k of Object.keys(provider)) {
        assert.ok(allowedProviderKeys.has(k), `provider 存在非预期字段: ${provider.id}.${k}`);
      }

      for (const variant of provider.variants) {
        assert.ok(!seenVariantIds.has(variant.id), `重复 variant.id: ${variant.id}`);
        seenVariantIds.add(variant.id);
        for (const k of Object.keys(variant)) {
          assert.ok(allowedVariantKeys.has(k), `variant 存在非预期字段: ${variant.id}.${k}`);
        }
        assert.ok(!/\$\{|YOUR_/.test(variant.baseUrl), `可快配变体不可含模板占位符: ${variant.baseUrl}`);
        const parsed = new URL(variant.baseUrl);
        assert.ok(parsed.protocol === "http:" || parsed.protocol === "https:", `非法 URL 协议: ${variant.baseUrl}`);
        if (variant.credentialMode === "bearer") {
          assert.equal(variant.protocol, "anthropic_messages", `bearer 模式仅允许 anthropic_messages: ${variant.id}`);
        }
        if (variant.credentialMode === "loopback-none") {
          assert.equal(isLoopbackUrl(variant.baseUrl), true, `loopback-none 仅允许环回地址: ${variant.baseUrl}`);
        }
        if (variant.defaultModel !== undefined) {
          assert.ok(!variant.defaultModel.includes("[1m]"), `defaultModel 不可含 [1m] 修饰符: ${variant.defaultModel}`);
          assert.ok(variant.defaultModel.trim().length > 0, `defaultModel 不可为空白串: ${variant.id}`);
        }
        assert.ok(variant.sourceRefs.length > 0, `variant 必须保留 sourceRefs: ${variant.id}`);
      }

      for (const restricted of provider.restrictedEntries) {
        assert.ok(!seenRestrictedIds.has(restricted.id), `重复 restricted.id: ${restricted.id}`);
        seenRestrictedIds.add(restricted.id);
        for (const k of Object.keys(restricted)) {
          assert.ok(allowedRestrictedKeys.has(k), `restricted 存在非预期字段: ${restricted.id}.${k}`);
        }
        assert.ok(restricted.reason.trim().length > 0);
        assert.ok(restricted.sourceRefs.length > 0);
      }
    }

    const serialized = JSON.stringify(PROVIDER_PRESET_CATALOG);
    assert.equal(/sk-[a-zA-Z0-9]{16,}|ghp_[a-zA-Z0-9]{16,}/.test(serialized), false, "生产目录禁止包含任何 API 密钥");
    assert.equal(/websiteOrigin|referral|affiliate|logoData|<script/i.test(serialized), false, "生产目录禁止携带推广链接/脚本/图片");
  });

  it("离线默认全量核对工作区固定期望清单（目标 URL / 协议 / 模型 / 两模式 / 受限分类）", () => {
    const expectations = loadExpectations();
    verifyCatalogAgainstExpectations(PROVIDER_PRESET_CATALOG, expectations);
  });

  it("单条目录字段漂移（URL / 协议 / 模型 / pathMode / credentialMode / 受限分类 / OAuth 归属）必触发离线门禁红灯", () => {
    const expectations = loadExpectations();
    const clone = (): ProviderPresetCatalog => JSON.parse(JSON.stringify(PROVIDER_PRESET_CATALOG)) as ProviderPresetCatalog;

    // 1. 单条 baseUrl 漂移
    const c1 = clone();
    c1.providers.find((p) => p.id === "deepseek")!.variants.find((v) => v.id === "deepseek--v4")!.baseUrl =
      "https://api.deepseek.com/v1";
    assert.throws(() => verifyCatalogAgainstExpectations(c1, expectations), /baseUrl|URL 漂移/);

    // 2. 单条 pathMode 漂移
    const c2 = clone();
    c2.providers.find((p) => p.id === "deepseek")!.variants.find((v) => v.id === "deepseek--v4")!.pathMode = "legacy";
    assert.throws(() => verifyCatalogAgainstExpectations(c2, expectations), /pathMode 漂移|URL 漂移/);

    // 3. 单条 protocol 漂移
    const c3 = clone();
    c3.providers.find((p) => p.id === "google-gemini")!.variants.find((v) => v.id === "google-gemini--v2")!.protocol =
      "openai_responses";
    assert.throws(() => verifyCatalogAgainstExpectations(c3, expectations), /协议漂移/);

    // 4. 单条 defaultModel 漂移
    const c4 = clone();
    c4.providers.find((p) => p.id === "openrouter")!.variants.find((v) => v.id === "openrouter--v3")!.defaultModel =
      "x-ai/grok-4.7";
    assert.throws(() => verifyCatalogAgainstExpectations(c4, expectations), /defaultModel 漂移/);

    // 5. 单条 credentialMode 漂移
    const c5 = clone();
    c5.providers.find((p) => p.id === "kimi")!.variants.find((v) => v.credentialMode === "bearer")!.credentialMode =
      "protocol-default";
    assert.throws(() => verifyCatalogAgainstExpectations(c5, expectations), /credentialMode 漂移/);

    // 6. 单条受限分类漂移
    const c6 = clone();
    c6.providers.find((p) => p.id === "aws-bedrock")!.restrictedEntries[0]!.category = "adapter_required";
    assert.throws(() => verifyCatalogAgainstExpectations(c6, expectations), /受限条目分类漂移/);

    // 7. 单条 OAuth 归属漂移
    const c7 = clone();
    c7.providers.find((p) => p.id === "xai-grok")!.restrictedEntries[0]!.oauthProvider = "codex";
    assert.throws(() => verifyCatalogAgainstExpectations(c7, expectations), /OAuth 归属漂移/);
  });
});
