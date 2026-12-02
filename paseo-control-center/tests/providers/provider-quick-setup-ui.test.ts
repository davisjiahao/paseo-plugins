import assert from "node:assert/strict"; // 引入严格断言库验证前端预设状态机与安全规则
import fs from "node:fs/promises"; // 读取 ProvidersTab 源码确认表单事件走统一状态路径
import path from "node:path"; // 解析被测组件相对路径
import { describe, it } from "node:test"; // 引入 Node 原生测试框架
import { fileURLToPath } from "node:url"; // 将模块 URL 转为物理文件路径
import {
  getProviderPresetById,
  searchProviderPresets,
} from "../../shared/provider-presets"; // 引入共享预设目录与搜索纯函数
import * as presetHelpers from "../../client/tabs/providers/providerPresetHelpers"; // 检查 PQS-05B 统一编辑器状态导出函数
import { createProvidersModuleRegistrar } from "../../server/modules/providers"; // 引入 Providers 后端模块做保存与读回真实闭环
import { createTestSandbox } from "../core/helpers/sandbox"; // 引入隔离测试沙箱
import {
  applyModeChangeToDraft,
  applyPresetVariantToDraft,
  buildAccountUpsertPayload,
  createEmptyAccountFormDraft,
  filterProviderVariants,
  formatCredentialModeLabel,
  formatPathModeLabel,
  hasFormTargetChanged,
  mergeDiscoveredModelsIntoDraft,
  POPULAR_PRESET_IDS,
  resolveRestrictedCategoryLabel,
  type AccountFormDraft,
  type AccountTargetBaseline,
} from "../../client/tabs/providers/providerPresetHelpers"; // 引入待测纯前端表单状态辅助（TDD RED）

// 改动原因：为 PQS-01 前端预设选择、下钻过滤、切换清空密钥与编辑目标绑定编写 TDD 单元测试；业务背景：确保纯 RN 表单与后端安全契约严格一致（01-presets.md / TC-PQS-01/03）；影响范围：tests/providers/

describe("PQS-01 · Providers 前端快配状态机与安全守卫", () => {
  it("热门快捷供应商列表与中文/别名/域名搜索命中期望条目", () => {
    assert.ok(POPULAR_PRESET_IDS.includes("openai"), "热门预设应包含 OpenAI");
    assert.ok(POPULAR_PRESET_IDS.includes("anthropic"), "热门预设应包含 Anthropic");
    assert.ok(POPULAR_PRESET_IDS.includes("openrouter"), "热门预设应包含 OpenRouter");
    assert.ok(POPULAR_PRESET_IDS.includes("ollama"), "热门预设应包含 Ollama");

    const cnHits = searchProviderPresets("月之暗面");
    assert.equal(cnHits[0]?.id, "kimi", "中文别名月之暗面应优先命中 Kimi");

    const domainHits = searchProviderPresets("openrouter.ai");
    assert.ok(domainHits.some((p) => p.id === "openrouter"), "域名搜索应命中 OpenRouter");

    const bedrock = getProviderPresetById("aws-bedrock");
    assert.ok(bedrock && bedrock.restrictedEntries.length > 0, "AWS Bedrock 应暴露受限条目");
    assert.equal(resolveRestrictedCategoryLabel("oauth"), "OAuth 登录");
    assert.equal(resolveRestrictedCategoryLabel("cloud_signature"), "云签名认证");
    assert.equal(resolveRestrictedCategoryLabel("needs_parameters"), "需手动补参数");
    assert.equal(resolveRestrictedCategoryLabel("adapter_required"), "待适配协议");
  });

  it("多变体供应商按地区、套餐与协议正确过滤，并在改选后预填可编辑字段且清空已输入 Key", () => {
    const kimi = getProviderPresetById("kimi");
    assert.ok(kimi, "Kimi 预设必须存在");

    const cnCoding = filterProviderVariants(kimi.variants, {
      region: "cn",
      plan: "coding",
    });
    assert.ok(cnCoding.length > 0, "Kimi 国内 coding 变体必须存在");
    assert.ok(cnCoding.every((v) => v.region === "cn" && v.plan === "coding"));

    const initial: AccountFormDraft = {
      ...createEmptyAccountFormDraft(),
      apiKey: "sk-typed-for-previous-target",
    };

    const afterKimi = applyPresetVariantToDraft(initial, kimi, cnCoding[0]!, {
      wasLabelAutoFilled: true,
    });
    assert.equal(afterKimi.presetId, kimi.id);
    assert.equal(afterKimi.variantId, cnCoding[0]!.id);
    assert.equal(afterKimi.protocol, cnCoding[0]!.protocol);
    assert.equal(afterKimi.baseUrl, cnCoding[0]!.baseUrl);
    assert.equal(afterKimi.pathMode, cnCoding[0]!.pathMode);
    assert.equal(afterKimi.credentialMode, cnCoding[0]!.credentialMode);
    assert.equal(afterKimi.apiKey, "", "切换预设/变体时必须清空原输入的 API Key，防止误发给新目标");
    assert.ok(afterKimi.label.length > 0, "空标签应自动生成预设建议标签");

    // 用户手写自定义标签后切换变体，应保留用户手写标签但仍同步 URL/协议/模型并清空 Key
    const customLabeled: AccountFormDraft = {
      ...afterKimi,
      label: "my-custom-kimi",
      apiKey: "sk-secret-abc",
    };
    const ollama = getProviderPresetById("ollama");
    assert.ok(ollama && ollama.variants[0], "Ollama 预设必须存在");
    const afterOllama = applyPresetVariantToDraft(customLabeled, ollama, ollama.variants[0]!, {
      wasLabelAutoFilled: false,
    });
    assert.equal(afterOllama.label, "my-custom-kimi", "用户手写标签不应被预设覆盖");
    assert.equal(afterOllama.credentialMode, "loopback-none");
    assert.equal(afterOllama.apiKey, "", "切换至环回无凭据预设必须清空原 API Key");
  });

  it("切换协议或模式时同步重置不兼容鉴权模式并清空已输入的 API Key", () => {
    const draft: AccountFormDraft = {
      ...createEmptyAccountFormDraft(),
      protocol: "anthropic_messages",
      baseUrl: "https://api.moonshot.cn/anthropic",
      pathMode: "legacy",
      credentialMode: "bearer",
      apiKey: "sk-anthropic-bearer-123",
    };

    const switchedProtocol = applyModeChangeToDraft(draft, { protocol: "openai_chat" });
    assert.equal(switchedProtocol.protocol, "openai_chat");
    assert.equal(switchedProtocol.credentialMode, "protocol-default", "非 Anthropic 协议时 bearer 应自动回落为 protocol-default");
    assert.equal(switchedProtocol.apiKey, "", "切换协议时必须清空已输入 API Key");

    const switchedPath = applyModeChangeToDraft(
      { ...draft, apiKey: "sk-stay-isolated" },
      { pathMode: "base-relative" },
    );
    assert.equal(switchedPath.pathMode, "base-relative");
    assert.equal(switchedPath.apiKey, "", "切换路径模式时必须清空已输入 API Key");
  });

  it("编辑已有账号变更目标或模式时拒绝复用旧 Vault Key，环回无凭据模式免 Key 且禁止带 Key 提交", () => {
    const baseline: AccountTargetBaseline = {
      protocol: "openai_chat",
      baseUrl: "https://api.openai.com/v1",
      pathMode: "legacy",
      credentialMode: "protocol-default",
    };

    // 1. 仅微调尾部斜杠与大小写主机不算变更目标
    assert.equal(
      hasFormTargetChanged(baseline, {
        ...createEmptyAccountFormDraft(),
        protocol: "openai_chat",
        baseUrl: "https://API.OPENAI.COM/v1/",
        pathMode: "legacy",
        credentialMode: "protocol-default",
      }),
      false,
    );

    // 2. 同目标编辑留空 Key 允许通过
    const sameTargetPayload = buildAccountUpsertPayload({
      editingAccountId: "acct_1",
      editingNeedsCredentials: false,
      baseline,
      draft: {
        ...createEmptyAccountFormDraft(),
        label: "openai-renamed",
        protocol: "openai_chat",
        baseUrl: "https://api.openai.com/v1",
        pathMode: "legacy",
        credentialMode: "protocol-default",
        modelsText: "gpt-4.1",
        apiKey: "",
      },
    });
    assert.equal(sameTargetPayload.ok, true);
    if (sameTargetPayload.ok) {
      assert.equal(sameTargetPayload.payload.apiKey, undefined);
      assert.equal(sameTargetPayload.payload.pathMode, "legacy");
      assert.equal(sameTargetPayload.payload.credentialMode, "protocol-default");
    }

    // 3. 修改 Base URL 或模式但未重输 Key 时必须拦截
    const changedUrlBlocked = buildAccountUpsertPayload({
      editingAccountId: "acct_1",
      editingNeedsCredentials: false,
      baseline,
      draft: {
        ...createEmptyAccountFormDraft(),
        label: "openai-moved",
        protocol: "openai_chat",
        baseUrl: "https://evil.example.com/v1",
        pathMode: "legacy",
        credentialMode: "protocol-default",
        modelsText: "gpt-4.1",
        apiKey: "",
      },
    });
    assert.equal(changedUrlBlocked.ok, false);

    // 4. 完整 API 根 + loopback-none 校验
    const invalidLoopback = buildAccountUpsertPayload({
      editingAccountId: null,
      editingNeedsCredentials: false,
      baseline: null,
      draft: {
        ...createEmptyAccountFormDraft(),
        label: "remote-no-key",
        protocol: "openai_chat",
        baseUrl: "https://api.openai.com/v1",
        pathMode: "base-relative",
        credentialMode: "loopback-none",
        modelsText: "qwen3.5",
        apiKey: "sk-should-not-pass",
      },
    });
    assert.equal(invalidLoopback.ok, false);

    const validLoopback = buildAccountUpsertPayload({
      editingAccountId: null,
      editingNeedsCredentials: false,
      baseline: null,
      draft: {
        ...createEmptyAccountFormDraft(),
        label: "ollama-local",
        protocol: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        pathMode: "base-relative",
        credentialMode: "loopback-none",
        modelsText: "qwen3.5",
        apiKey: "sk-must-be-stripped",
      },
    });
    assert.equal(validLoopback.ok, true);
    if (validLoopback.ok) {
      assert.equal(validLoopback.payload.apiKey, undefined, "loopback-none 绝不能发送 apiKey");
      assert.equal(validLoopback.payload.pathMode, "base-relative");
      assert.equal(validLoopback.payload.credentialMode, "loopback-none");
    }

    assert.equal(formatPathModeLabel("base-relative"), "完整 API 根");
    assert.equal(formatCredentialModeLabel("loopback-none"), "环回免 Key");
    assert.equal(formatCredentialModeLabel("bearer"), "Bearer Token");
  });

  // 改动原因：为 PQS-05B 预设切目标清除未应用手填草稿、同目标保留用户编辑及同 ID 32k/128k 保存读回编写 TDD 回归；业务背景：关闭 spec 复审第 1 项阻塞；影响范围：tests/providers/provider-quick-setup-ui.test.ts
  it("PQS-05B · 预设改目标丢弃未应用手填草稿，同目标保留用户编辑，同 ID 发现 128k 保存读回不被旧 32k 覆盖", async () => {
    const helpersAny = presetHelpers as Record<string, any>;
    assert.equal(typeof helpersAny.createEmptyAccountEditorState, "function", "必须导出 createEmptyAccountEditorState");
    assert.equal(typeof helpersAny.applyPresetVariantToEditorState, "function", "必须导出 applyPresetVariantToEditorState");
    assert.equal(typeof helpersAny.applyBaseUrlChangeToEditorState, "function", "必须导出 applyBaseUrlChangeToEditorState");
    assert.equal(typeof helpersAny.applyModeChangeToEditorState, "function", "必须导出 applyModeChangeToEditorState");
    assert.equal(typeof helpersAny.prepareAccountUpsertFromEditorState, "function", "必须导出 prepareAccountUpsertFromEditorState");

    const providersTabSource = await fs.readFile(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../client/tabs/providers/ProvidersTab.tsx"),
      "utf8",
    );
    assert.equal(
      providersTabSource.includes("applyPresetVariantToEditorState"),
      true,
      "ProvidersTab.tsx 预设切换必须经过统一 applyPresetVariantToEditorState 路径",
    );
    assert.equal(
      providersTabSource.includes("prepareAccountUpsertFromEditorState"),
      true,
      "ProvidersTab.tsx 保存回调必须经过统一 prepareAccountUpsertFromEditorState 路径",
    );

    const gemini = getProviderPresetById("google-gemini")!;
    const geminiVariant = gemini.variants.find((v) => v.id === "google-gemini--v2")!;
    assert.ok(gemini && geminiVariant && geminiVariant.defaultModel);

    // 1. 目标 A 已有未应用手填草稿（同模型 ID，32,000）
    const targetAState = {
      ...helpersAny.createEmptyAccountEditorState(),
      draft: {
        ...createEmptyAccountFormDraft(),
        label: "target-a-draft",
        protocol: "openai_chat",
        baseUrl: "https://target-a.fixture.invalid/v1",
        apiKey: "sk-synth-target-a",
        modelsText: geminiVariant.defaultModel,
      },
      manualOpen: true,
      manualDraft: {
        id: geminiVariant.defaultModel,
        displayName: "",
        contextWindowText: "32000",
        maxInputTokensText: "",
        maxOutputTokensText: "",
        imageInput: undefined,
        reasoning: undefined,
        toolCalling: undefined,
      },
      manualError: "旧错误提示",
    };

    // 2. 点击预设按钮切换到目标 B：目标改变，未应用 manualOpen/manualDraft/manualError 必须全部丢弃
    const switched = helpersAny.applyPresetVariantToEditorState(targetAState, gemini, geminiVariant, {
      wasLabelAutoFilled: false,
    });
    assert.equal(switched.targetChanged, true);
    assert.equal(switched.state.manualOpen, false, "预设改目标后必须关闭未应用手填面板");
    assert.equal(switched.state.manualDraft.id, "", "预设改目标后必须清空旧手填模型 ID");
    assert.equal(switched.state.manualDraft.contextWindowText, "", "预设改目标后必须清空旧 32,000 手填草稿");
    assert.equal(switched.state.manualError, null);
    assert.deepEqual(switched.state.draft.modelMetadataMap, {});

    // 3. 在目标 B 填入新 Key 并拉取同 ID 模型（128,000），准备保存
    const discoveredBState = {
      ...switched.state,
      draft: mergeDiscoveredModelsIntoDraft(
        { ...switched.state.draft, apiKey: "sk-synth-preset-b" },
        [{ id: geminiVariant.defaultModel, contextWindow: 128000 }],
      ),
    };

    // 4. 在同一目标 B 上用户补充手填草稿与 Key，再次点击同目标预设按钮时必须保留当前用户编辑
    const editedSameTargetState = {
      ...discoveredBState,
      draft: {
        ...discoveredBState.draft,
        label: "custom-gemini-label",
        apiKey: "sk-synth-keep-same-target",
        modelsText: `${geminiVariant.defaultModel}, extra-model`,
      },
      manualOpen: true,
      manualDraft: {
        ...discoveredBState.manualDraft,
        id: "extra-model",
        contextWindowText: "64000",
      },
    };
    const sameTargetClick = helpersAny.applyPresetVariantToEditorState(editedSameTargetState, gemini, geminiVariant, {
      wasLabelAutoFilled: false,
    });
    assert.equal(sameTargetClick.targetChanged, false, "同目标预设点击不应判定为换目标");
    assert.equal(sameTargetClick.state.manualOpen, true, "同目标预设点击应保留打开的手填面板");
    assert.equal(sameTargetClick.state.manualDraft.contextWindowText, "64000", "同目标预设点击应保留未应用手填草稿");
    assert.equal(sameTargetClick.state.draft.apiKey, "sk-synth-keep-same-target", "同目标预设点击应保留当前输入 Key");
    assert.equal(sameTargetClick.state.draft.label, "custom-gemini-label", "同目标预设点击应保留当前账号名");
    assert.equal(sameTargetClick.state.draft.modelsText, `${geminiVariant.defaultModel}, extra-model`);
    assert.equal(sameTargetClick.state.draft.modelMetadataMap[geminiVariant.defaultModel]?.contextWindow, 128000);

    // 5. 换回发现 B（无 extra-model 手填干扰）经统一保存入口与真实 RPC 落盘读回，确认保留 128,000 而非旧 32,000
    const prepared = helpersAny.prepareAccountUpsertFromEditorState({
      editingAccountId: null,
      editingNeedsCredentials: false,
      baseline: null,
      editorState: discoveredBState,
    });
    assert.equal(prepared.ok, true);

    const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-02T00:00:00Z" });
    try {
      const runtime = sandbox.createServer({
        initialPort: 0,
        autoStartHttp: false,
        modules: [createProvidersModuleRegistrar()],
      });
      await runtime.readyPromise;
      const rpc = (name: string, input: object) => sandbox.host.invokeRpc<any, any>(name, input);
      const saved = await rpc("pcc.providers.upsert_account", prepared.payload);
      assert.equal(saved.ok, true);
      const listed = await rpc("pcc.providers.list", {});
      const persisted = listed.accounts.find((a: any) => a.accountId === saved.account.accountId);
      assert.equal(
        persisted?.modelMetadata?.[0]?.contextWindow,
        128000,
        "预设切换并发现保存读回后必须保留新目标 128,000，禁止被旧目标 32,000 草稿覆盖",
      );
    } finally {
      await sandbox.cleanup();
    }

    // 6. 验证统一路径对 URL 与模式切换同样仅在真实变更目标时丢弃手填草稿，同目标保留
    const urlSame = helpersAny.applyBaseUrlChangeToEditorState(
      editedSameTargetState,
      `${geminiVariant.baseUrl}/`,
    );
    assert.equal(urlSame.targetChanged, false);
    assert.equal(urlSame.state.manualOpen, true);
    assert.equal(urlSame.state.manualDraft.contextWindowText, "64000");

    const urlChanged = helpersAny.applyBaseUrlChangeToEditorState(
      editedSameTargetState,
      "https://target-c.fixture.invalid/v1",
    );
    assert.equal(urlChanged.targetChanged, true);
    assert.equal(urlChanged.state.manualOpen, false);
    assert.equal(urlChanged.state.manualDraft.contextWindowText, "");

    const modeSame = helpersAny.applyModeChangeToEditorState(editedSameTargetState, {
      protocol: geminiVariant.protocol,
    });
    assert.equal(modeSame.targetChanged, false);
    assert.equal(modeSame.state.manualOpen, true);

    const modeChanged = helpersAny.applyModeChangeToEditorState(editedSameTargetState, {
      protocol: "anthropic_messages",
    });
    assert.equal(modeChanged.targetChanged, true);
    assert.equal(modeChanged.state.manualOpen, false);
    assert.equal(modeChanged.state.manualDraft.contextWindowText, "");
  });
});
