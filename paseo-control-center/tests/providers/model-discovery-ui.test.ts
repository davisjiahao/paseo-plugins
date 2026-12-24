import assert from "node:assert/strict"; // 引入严格断言库验证 PQS-02 模型拉取、元数据合并、手填与竞态守卫逻辑
import { describe, it } from "node:test"; // 引入 Node 原生测试框架
import { getProviderPresetById } from "../../shared/provider-presets"; // 引入预设目录验证默认折叠策略
import type { ProviderModelMetadata } from "../../shared/rpc"; // 引入 PQS-02 共享元数据契约类型
import {
  applyManualModelMetadataToDraft,
  applyModeChangeToDraft,
  applyPresetVariantToDraft,
  buildAccountUpsertPayload,
  buildDiscoverModelsPayload,
  createDiscoveryRequestGuard,
  createEmptyAccountFormDraft,
  formatModelCapabilities,
  formatModelMetadataSummary,
  formatTokenLimit,
  mergeDiscoveredModelsIntoDraft,
  parseSelectedModelIds,
  shouldCollapseRestrictedByDefault,
  toggleDiscoveredModelSelection,
  type AccountFormDraft,
  type AccountTargetBaseline,
  type ManualModelMetadataInput,
} from "../../client/tabs/providers/providerPresetHelpers"; // 引入待实现的纯前端模型发现与元数据辅助函数（TDD RED）

// 改动原因：为 PQS-02 前端模型发现、元数据展示/合并、手填限制与异步旧回包守卫编写 TDD 单元测试；业务背景：覆盖 02-discovery.md / TC-PQS-02/03/04/05 全部纯状态与校验契约；影响范围：tests/providers/

describe("PQS-02 · Providers 前端模型发现、元数据保存与旧回包守卫", () => {
  it("同厂商既有可用变体又有受限条目时默认折叠受限区，仅受限条目时默认展开", () => {
    const kimi = getProviderPresetById("kimi");
    assert.ok(kimi && kimi.variants.length > 0 && kimi.restrictedEntries.length > 0);
    assert.equal(shouldCollapseRestrictedByDefault(kimi), true, "Kimi 有可用变体时受限条目应默认折叠");

    const bedrock = getProviderPresetById("aws-bedrock");
    assert.ok(bedrock && bedrock.variants.length === 0 && bedrock.restrictedEntries.length > 0);
    assert.equal(shouldCollapseRestrictedByDefault(bedrock), false, "仅有受限条目时应直接展开便于发现");
  });

  it("异步发现请求守卫在连续拉取、改 Key、换目标、改鉴权或关闭表单后使旧回包失效", () => {
    const guard = createDiscoveryRequestGuard();

    const op1 = guard.begin();
    assert.equal(guard.isActive(op1), true);
    assert.equal(op1.signal.aborted, false);

    // 1. 连续拉取：新请求 op2 使 op1 立即失效并 abort
    const op2 = guard.begin();
    assert.equal(guard.isActive(op1), false, "连续发起拉取后旧 op1 必须失活");
    assert.equal(op1.signal.aborted, true, "连续发起拉取后旧 op1 abort signal 必须置为 aborted");
    assert.equal(guard.isActive(op2), true);

    // 2. 改 Key / 改鉴权 / 换目标 / 关闭表单均通过 invalidate 使在途 op2 失活
    guard.invalidate();
    assert.equal(guard.isActive(op2), false, "目标/Key/鉴权变更或表单关闭后在途请求必须失活");
    assert.equal(op2.signal.aborted, true);
  });

  it("discover_models 入参构造遵守同目标编辑借用、跨目标禁复用旧 Key 与环回免 Key", () => {
    const baseline: AccountTargetBaseline = {
      protocol: "openai_chat",
      baseUrl: "http://127.0.0.1:18080/v1",
      pathMode: "legacy",
      credentialMode: "protocol-default",
    };

    // 1. 同目标编辑留空 Key 允许传 accountId 借用 Vault
    const sameTargetReq = buildDiscoverModelsPayload({
      editingAccountId: "acct_vault_1",
      editingNeedsCredentials: false,
      baseline,
      draft: {
        ...createEmptyAccountFormDraft(),
        protocol: "openai_chat",
        baseUrl: "http://127.0.0.1:18080/v1/",
        pathMode: "legacy",
        credentialMode: "protocol-default",
        apiKey: "",
      },
    });
    assert.equal(sameTargetReq.ok, true);
    if (sameTargetReq.ok) {
      assert.equal(sameTargetReq.payload.accountId, "acct_vault_1");
      assert.equal(sameTargetReq.payload.apiKey, undefined);
    }

    // 2. 编辑态换目标但未输入新 Key 必须前端拦截
    const movedTargetReq = buildDiscoverModelsPayload({
      editingAccountId: "acct_vault_1",
      editingNeedsCredentials: false,
      baseline,
      draft: {
        ...createEmptyAccountFormDraft(),
        protocol: "openai_chat",
        baseUrl: "http://127.0.0.1:19999/v1",
        pathMode: "legacy",
        credentialMode: "protocol-default",
        apiKey: "",
      },
    });
    assert.equal(movedTargetReq.ok, false);

    // 3. 环回无凭据不传 apiKey
    const loopbackReq = buildDiscoverModelsPayload({
      editingAccountId: null,
      editingNeedsCredentials: false,
      baseline: null,
      draft: {
        ...createEmptyAccountFormDraft(),
        protocol: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        pathMode: "base-relative",
        credentialMode: "loopback-none",
        apiKey: "sk-must-not-send",
      },
    });
    assert.equal(loopbackReq.ok, true);
    if (loopbackReq.ok) {
      assert.equal(loopbackReq.payload.apiKey, undefined);
      assert.equal(loopbackReq.payload.credentialMode, "loopback-none");
    }
  });

  it("合并拉取结果不自动提交、保留已有选择、保留未改字段与手动补充", () => {
    const initialDraft: AccountFormDraft = {
      ...createEmptyAccountFormDraft(),
      label: "openrouter-test",
      protocol: "openai_chat",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-temp",
      modelsText: "manual-keep-1, claude-sonnet-4",
      modelMetadataMap: {
        "manual-keep-1": {
          id: "manual-keep-1",
          displayName: "My Manual Model",
          maxInputTokens: 90000,
        },
        "claude-sonnet-4": {
          id: "claude-sonnet-4",
          maxInputTokens: 150000, // 用户手动补充过 maxInputTokens
          capabilities: { reasoning: false }, // 显式 false 必须保留
        },
      },
    };

    const discovered: ProviderModelMetadata[] = [
      {
        id: "claude-sonnet-4",
        displayName: "Claude Sonnet 4",
        contextWindow: 200000,
        maxOutputTokens: 64000,
        capabilities: {
          imageInput: true,
          reasoning: true, // 不应覆盖用户显式设置的 false
          toolCalling: true,
          inputModalities: ["text", "image"],
        },
      },
      {
        id: "gpt-4.1",
      },
    ];

    const afterMerge = mergeDiscoveredModelsIntoDraft(initialDraft, discovered);
    // 1. 已有 modelsText 选择保持原样，不自动追加未勾选的 gpt-4.1
    assert.deepEqual(parseSelectedModelIds(afterMerge.modelsText), ["manual-keep-1", "claude-sonnet-4"]);
    // 2. 已有手动字段与显式 false 保留，未知字段由发现结果补齐
    assert.equal(afterMerge.modelMetadataMap["manual-keep-1"]?.maxInputTokens, 90000);
    assert.equal(afterMerge.modelMetadataMap["claude-sonnet-4"]?.maxInputTokens, 150000);
    assert.equal(afterMerge.modelMetadataMap["claude-sonnet-4"]?.displayName, "Claude Sonnet 4");
    assert.equal(afterMerge.modelMetadataMap["claude-sonnet-4"]?.contextWindow, 200000);
    assert.equal(afterMerge.modelMetadataMap["claude-sonnet-4"]?.maxOutputTokens, 64000);
    assert.equal(afterMerge.modelMetadataMap["claude-sonnet-4"]?.capabilities?.reasoning, false);
    assert.equal(afterMerge.modelMetadataMap["claude-sonnet-4"]?.capabilities?.imageInput, true);

    // 3. 手动勾选 gpt-4.1 后加入已选列表，取消勾选则移除
    const checked = toggleDiscoveredModelSelection(afterMerge, { id: "gpt-4.1" }, true);
    assert.deepEqual(parseSelectedModelIds(checked.modelsText), ["manual-keep-1", "claude-sonnet-4", "gpt-4.1"]);
    const unchecked = toggleDiscoveredModelSelection(checked, { id: "manual-keep-1" }, false);
    assert.deepEqual(parseSelectedModelIds(unchecked.modelsText), ["claude-sonnet-4", "gpt-4.1"]);
  });

  it("手填模型与限制校验合法正安全整数并正确构建 upsert modelMetadata，未知字段格式化为「未提供」", () => {
    assert.equal(formatTokenLimit(undefined), "未提供");
    assert.equal(formatTokenLimit(200000), "200K");
    assert.equal(formatTokenLimit(128000), "128K");
    assert.equal(formatTokenLimit(64000), "64K");
    assert.equal(formatTokenLimit(16384), "16K");
    assert.equal(formatTokenLimit(1048576), "1M");
    assert.equal(formatTokenLimit(12345), "12345");
    assert.equal(formatModelCapabilities(undefined), "未提供");
    assert.ok(formatModelCapabilities({ imageInput: true, reasoning: false }).includes("图像输入"));
    assert.ok(formatModelCapabilities({ imageInput: true, reasoning: false }).includes("推理: 否"));

    const draft = createEmptyAccountFormDraft();
    const invalidInput: ManualModelMetadataInput = {
      id: "manual-model-1",
      displayName: "",
      contextWindowText: "0",
      maxInputTokensText: "",
      maxOutputTokensText: "16384",
      imageInput: undefined,
      reasoning: undefined,
      reasoningEffortsText: "",
      toolCalling: undefined,
    };
    const invalidRes = applyManualModelMetadataToDraft(draft, invalidInput);
    assert.equal(invalidRes.ok, false, "0 / 负数 / 小数 / 超出 MAX_SAFE_INTEGER 必须被手填校验拒绝");

    const overflowRes = applyManualModelMetadataToDraft(draft, {
      ...invalidInput,
      contextWindowText: "9007199254740992",
    });
    assert.equal(overflowRes.ok, false, "超过 MAX_SAFE_INTEGER 必须被拒绝");

    const validRes = applyManualModelMetadataToDraft(
      {
        ...draft,
        label: "manual-acct",
        baseUrl: "http://127.0.0.1:18080/v1",
        apiKey: "sk-manual-1",
      },
      {
        ...invalidInput,
        displayName: "Manual One",
        contextWindowText: "128000",
        maxInputTokensText: "100000",
        maxOutputTokensText: "16384",
        reasoning: true,
        reasoningEffortsText: "low, high, xhigh",
        toolCalling: false,
      },
    );
    assert.equal(validRes.ok, true);
    if (validRes.ok) {
      const built = buildAccountUpsertPayload({
        editingAccountId: null,
        editingNeedsCredentials: false,
        baseline: null,
        draft: validRes.draft,
      });
      assert.equal(built.ok, true);
      if (built.ok) {
        assert.deepEqual(built.payload.models, ["manual-model-1"]);
        assert.deepEqual(built.payload.modelMetadata, [
          {
            id: "manual-model-1",
            displayName: "Manual One",
            contextWindow: 128000,
            maxInputTokens: 100000,
            maxOutputTokens: 16384,
            capabilities: { reasoning: true, reasoningEfforts: ["low", "high", "xhigh"], toolCalling: false },
          },
        ]);
      }
    }
  });

  it("切换协议或换目标编辑时清除基线旧元数据并保留当前表单未提交草稿限制校验", () => {
    const baseline: AccountTargetBaseline = {
      protocol: "openai_chat",
      baseUrl: "http://127.0.0.1:18080/v1",
      pathMode: "legacy",
      credentialMode: "protocol-default",
    };
    const editingDraft: AccountFormDraft = {
      ...createEmptyAccountFormDraft(),
      label: "acct-meta",
      protocol: "openai_chat",
      baseUrl: "http://127.0.0.1:18080/v1",
      modelsText: "gpt-4.1",
      modelMetadataMap: {
        "gpt-4.1": { id: "gpt-4.1", contextWindow: 128000 },
      },
      baselineMetadataIds: ["gpt-4.1"],
    };

    // 切换协议时清理基线旧目标元数据
    const switchedProtocol = applyModeChangeToDraft(editingDraft, { protocol: "anthropic_messages" });
    assert.equal(switchedProtocol.modelMetadataMap["gpt-4.1"], undefined);

    // 切换预设时也清空旧元数据
    const kimi = getProviderPresetById("kimi")!;
    const afterPreset = applyPresetVariantToDraft(editingDraft, kimi, kimi.variants[0]!, {
      wasLabelAutoFilled: false,
    });
    assert.deepEqual(afterPreset.modelMetadataMap, {});

    // 同目标编辑清空选中模型时，upsert 显式传空数组以清除服务端元数据
    const clearedPayload = buildAccountUpsertPayload({
      editingAccountId: "acct_1",
      editingNeedsCredentials: false,
      baseline,
      draft: {
        ...editingDraft,
        modelsText: "",
      },
    });
    assert.equal(clearedPayload.ok, true);
    if (clearedPayload.ok) {
      assert.deepEqual(clearedPayload.payload.models, []);
      assert.deepEqual(clearedPayload.payload.modelMetadata, []);
    }
  });

  it("导入预览与账号行式元数据摘要格式化安全规范，未知字段保持「未提供」且保留显式 false", () => {
    const summary = formatModelMetadataSummary([
      { id: "gemini-2.5-pro", maxInputTokens: 1000000 },
      {
        id: "claude-sonnet-4",
        displayName: "Claude Sonnet 4",
        contextWindow: 200000,
        maxOutputTokens: 64000,
        capabilities: { imageInput: true, reasoning: false },
      },
    ]);
    assert.equal(
      summary,
      "gemini-2.5-pro（未提供 · 上下文 未提供 / 输入 1M / 输出 未提供 · 未提供）；claude-sonnet-4（Claude Sonnet 4 · 上下文 200K / 输入 未提供 / 输出 64K · 图像输入 · 推理: 否）",
    );
  });
});
