import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyManualEditorDraft,
  applyManualModelMetadataToDraft,
  buildAccountUpsertPayload,
  createEmptyAccountEditorState,
  createEmptyAccountFormDraft,
  createManualModelDraftFromMetadata,
  formatModelCapabilities,
  hasAnyMetadataFields,
  mergeDiscoveredModelsIntoDraft,
  openManualModelEditorState,
  parseReasoningEffortsText,
  prepareAccountUpsertFromEditorState,
  resolveDisplayModelMetadata,
  toggleDiscoveredModelInEditorState,
  toggleDiscoveredModelSelection,
  toggleManualReasoningEffort,
  updateManualModelDraftInEditorState,
  updateManualReasoningEffortsText,
} from "../../client/tabs/providers/providerPresetHelpers";
import {
  aggregateAccountsIntoCards,
  buildAccountModelDisplayRows,
  buildSiblingSyncPayloads,
  formatMetadataSourceBadge,
  formatReasoningEffortsDisplay,
  getAccountDisplayMetadata,
  getUnsupportedQuotaTagText,
  isPlaceholderSevenEfforts,
  resolveMasterDetailPaneMode,
  resolveMasterNavQuotaBadge,
  resolveSelectedAccountCard,
  truncateInternalAccountId,
  type AccountView,
} from "../../client/tabs/providers/providers-grouping";
import type { ProviderModelMetadata, ProviderQuotaView } from "../../shared/rpc";

function makeAccount(overrides: Partial<AccountView> & { accountId: string; label: string }): AccountView {
  return {
    accountId: overrides.accountId,
    label: overrides.label,
    protocol: overrides.protocol ?? "openai_chat",
    authType: overrides.authType ?? "api_key",
    oauthProvider: overrides.oauthProvider,
    baseUrl: overrides.baseUrl ?? "https://api.example.com/v1",
    pathMode: overrides.pathMode ?? "legacy",
    credentialMode: overrides.credentialMode ?? "protocol-default",
    maskedSecret: overrides.maskedSecret ?? "sk-***123",
    disabled: overrides.disabled ?? false,
    needsCredentials: overrides.needsCredentials ?? false,
    state: overrides.state ?? "active",
    cooldownUntil: overrides.cooldownUntil ?? null,
    credentialEpoch: overrides.credentialEpoch ?? 1,
    models: overrides.models ?? [],
    modelMetadata: overrides.modelMetadata ?? [],
    ...(overrides.resolvedModelMetadata ? { resolvedModelMetadata: overrides.resolvedModelMetadata } : {}),
  };
}

describe("方案 A · 展示与保存字段严格分离边界", () => {
  it("list 展示优先 acct.resolvedModelMetadata ?? acct.modelMetadata，原始 members 与兄弟同步绝不泄漏目录推断", () => {
    const acct = makeAccount({
      accountId: "acct_nexus_1",
      label: "Internal Nexus",
      protocol: "anthropic_messages",
      baseUrl: "https://llm-proxy.intra.example.com/v1",
      models: ["glm-5.3-internal", "plain-no-meta"],
      modelMetadata: [
        { id: "glm-5.3-internal", maxOutputTokens: 65536 },
      ],
      resolvedModelMetadata: [
        {
          id: "glm-5.3-internal",
          contextWindow: 1_000_000,
          maxOutputTokens: 65536,
          capabilities: { reasoning: true, toolCalling: true, reasoningEfforts: ["low", "high", "max"] },
          metadataSource: "alias",
          resolvedFromModelId: "glm-5.3",
        },
      ],
    });

    assert.equal(getAccountDisplayMetadata(acct)[0]?.contextWindow, 1_000_000);
    const card = aggregateAccountsIntoCards([acct])[0]!;
    assert.equal(card.resolvedModelMetadata[0]?.contextWindow, 1_000_000);
    assert.equal(card.modelMetadata[0]?.contextWindow, undefined, "原始聚合 modelMetadata 不得混入目录推断");
    assert.equal(card.members[0]!.modelMetadata[0]?.contextWindow, undefined, "原始 members 必须保持原样");

    // 兄弟通道更名同步只读原始 sibling.modelMetadata，不得固化 resolvedModelMetadata 或来源标记
    const syncPayloads = buildSiblingSyncPayloads({
      siblingIds: [acct.accountId],
      latestAccounts: [acct],
      targetChanged: false,
      nextLabel: "Internal Nexus Renamed",
    });
    assert.equal(syncPayloads.length, 1);
    assert.deepEqual(syncPayloads[0]!.modelMetadata, [{ id: "glm-5.3-internal", maxOutputTokens: 65536 }]);
  });

  it("discover_models 展示合并优先 resolvedModelMetadata，但草稿/勾选/保存仅保留原始 res.models 与手填 reasoningEfforts", () => {
    const rawUpstream: ProviderModelMetadata[] = [{ id: "glm-5.4-nexus" }];
    const resolvedDisplay: ProviderModelMetadata[] = [
      {
        id: "glm-5.4-nexus",
        contextWindow: 500_000,
        maxOutputTokens: 128_000,
        capabilities: { reasoning: true, reasoningEfforts: ["low", "high", "max"] },
        metadataSource: "alias",
        resolvedFromModelId: "GLM-5.4",
      },
    ];

    // 展示侧可见补全结果与来源
    const shown = resolveDisplayModelMetadata(undefined, resolvedDisplay[0]);
    assert.equal(shown?.contextWindow, 500_000);
    assert.equal(formatMetadataSourceBadge(shown), "按 GLM-5.4 补全");

    // 草稿合并与勾选严格只收 rawUpstream，保存时绝不把目录推断写回
    let draft = {
      ...createEmptyAccountFormDraft(),
      label: "nexus",
      baseUrl: "https://llm-proxy.intra.example.com/v1",
      apiKey: "sk-test-1",
    };
    draft = mergeDiscoveredModelsIntoDraft(draft, rawUpstream);
    draft = toggleDiscoveredModelSelection(draft, rawUpstream[0]!, true);

    const builtWithoutManual = buildAccountUpsertPayload({
      editingAccountId: null,
      editingNeedsCredentials: false,
      baseline: null,
      draft,
    });
    assert.equal(builtWithoutManual.ok, true);
    if (builtWithoutManual.ok) {
      assert.deepEqual(builtWithoutManual.payload.models, ["glm-5.4-nexus"]);
      assert.deepEqual(builtWithoutManual.payload.modelMetadata, [], "未手填时绝不固化目录推断值");
    }

    // 手工微调支持档位后应保留显式 reasoningEfforts 且可回填编辑
    const applied = applyManualModelMetadataToDraft(draft, {
      ...createManualModelDraftFromMetadata("glm-5.4-nexus", draft.modelMetadataMap["glm-5.4-nexus"]),
      reasoning: true,
      reasoningEfforts: ["max", "low", "high"],
    });
    assert.equal(applied.ok, true);
    if (applied.ok) {
      assert.equal(hasAnyMetadataFields(applied.draft.modelMetadataMap["glm-5.4-nexus"]!), true);
      const builtWithManual = buildAccountUpsertPayload({
        editingAccountId: null,
        editingNeedsCredentials: false,
        baseline: null,
        draft: applied.draft,
      });
      assert.equal(builtWithManual.ok, true);
      if (builtWithManual.ok) {
        assert.deepEqual(builtWithManual.payload.modelMetadata, [
          {
            id: "glm-5.4-nexus",
            capabilities: { reasoning: true, reasoningEfforts: ["low", "high", "max"] },
          },
        ]);
      }
      const reopened = createManualModelDraftFromMetadata(
        "glm-5.4-nexus",
        applied.draft.modelMetadataMap["glm-5.4-nexus"],
      );
      assert.deepEqual(reopened.reasoningEfforts, ["low", "high", "max"]);
    }
  });
});

describe("方案 A · 逐模型密排表、推理档位与多通道同 ID 隔离", () => {
  it("遍历 models 全集（无 metadata 也显示），按 contextWindow ?? maxInputTokens 标记替代态并分离输出", () => {
    const acct = makeAccount({
      accountId: "acct_mix",
      label: "Mix",
      models: ["m-ctx", "m-input-fallback", "m-bare"],
      resolvedModelMetadata: [
        {
          id: "m-ctx",
          contextWindow: 1_000_000,
          maxInputTokens: 900_000,
          maxOutputTokens: 128_000,
          capabilities: { reasoning: true, toolCalling: true, reasoningEfforts: ["low", "high"] },
          metadataSource: "catalog",
        },
        {
          id: "m-input-fallback",
          maxInputTokens: 262_144,
          maxOutputTokens: 64_000,
        },
      ],
    });
    const card = aggregateAccountsIntoCards([acct])[0]!;
    const rows = buildAccountModelDisplayRows(card);

    assert.deepEqual(
      rows.map((r) => r.modelId),
      ["m-ctx", "m-input-fallback", "m-bare"],
    );
    assert.equal(rows[0]!.contextValue, 1_000_000);
    assert.equal(rows[0]!.contextIsMaxInputFallback, false);
    assert.equal(rows[0]!.maxOutputTokens, 128_000);

    assert.equal(rows[1]!.contextValue, 262_144);
    assert.equal(rows[1]!.contextIsMaxInputFallback, true, "maxInputTokens 替代上下文时须明确可辨");
    assert.equal(rows[1]!.maxOutputTokens, 64_000);

    assert.equal(rows[2]!.contextValue, undefined);
    assert.equal(rows[2]!.maxOutputTokens, undefined);
    assert.equal(rows[2]!.metadata, undefined);
  });

  it("多通道同 ID 严格一行：元数据一致保留全部 owners，真冲突保守留空并输出差异摘要绝不冒充通用值", () => {
    const openaiCh = makeAccount({
      accountId: "or_openai",
      label: "OpenRouter",
      protocol: "openai_chat",
      baseUrl: "https://openrouter.ai/api/v1",
      models: ["shared-same", "shared-diff"],
      resolvedModelMetadata: [
        { id: "shared-same", contextWindow: 256_000 },
        { id: "shared-diff", contextWindow: 128_000 },
      ],
    });
    const anthroCh = makeAccount({
      accountId: "or_anthro",
      label: "OpenRouter",
      protocol: "anthropic_messages",
      baseUrl: "https://openrouter.ai/api",
      models: ["shared-same", "shared-diff"],
      resolvedModelMetadata: [
        { id: "shared-same", contextWindow: 256_000 },
        { id: "shared-diff", contextWindow: 200_000 },
      ],
    });
    const card = aggregateAccountsIntoCards([openaiCh, anthroCh])[0]!;
    const rows = buildAccountModelDisplayRows(card);

    assert.equal(rows.length, card.models.length, "展示行数必须与导航模型数一致");

    const sameRows = rows.filter((r) => r.modelId === "shared-same");
    assert.equal(sameRows.length, 1);
    assert.equal(sameRows[0]!.contextValue, 256_000);
    assert.equal(sameRows[0]!.conflicts.length, 0);
    assert.deepEqual(
      sameRows[0]!.owners.map((o) => o.accountId),
      ["or_openai", "or_anthro"],
    );

    const diffRows = rows.filter((r) => r.modelId === "shared-diff");
    assert.equal(diffRows.length, 1, "多通道同 ID 必须聚合为一行");
    assert.deepEqual(
      diffRows[0]!.owners.map((o) => o.accountId),
      ["or_openai", "or_anthro"],
    );
    assert.equal(diffRows[0]!.contextValue, undefined, "真冲突不得将单通道上下文伪造为通用值");
    assert.equal(diffRows[0]!.metadata, undefined);
    const ctxConflict = diffRows[0]!.conflicts.find((c) => c.field === "context");
    assert.ok(ctxConflict);
    assert.match(ctxConflict.summary, /OpenAI 128K/);
    assert.match(ctxConflict.summary, /Anthropic 200K/);
  });

  it("Kimi 跨通道缺项互补与真冲突保守交集：单模型一行、保留真实 owner、去行内协议标签并渲染视频与差异", async () => {
    const kimiOpenAi = makeAccount({
      accountId: "kimi_openai",
      label: "Kimi Code",
      protocol: "openai_chat",
      baseUrl: "https://api.kimi.ai/coding/v1",
      maskedSecret: "sk-***9bW",
      models: ["k3.1-pro", "k3.2-flash", "k3.1-pro-highspeed"],
      modelMetadata: [{ id: "k3.2-flash", contextWindow: 1_048_576 }],
      resolvedModelMetadata: [
        {
          id: "k3.1-pro",
          contextWindow: 1_048_576,
          maxOutputTokens: 1_048_576,
          capabilities: { imageInput: true, reasoning: true, toolCalling: true, reasoningEfforts: ["low", "high", "max"] },
        },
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
        {
          id: "k3.1-pro-highspeed",
          contextWindow: 1_048_576,
          maxOutputTokens: 1_048_576,
          capabilities: { imageInput: true, reasoningEfforts: ["low", "high", "max"] },
          metadataSource: "catalog",
        },
      ],
    });
    const kimiAnthropic = makeAccount({
      accountId: "kimi_anthro",
      label: "Kimi Code",
      protocol: "anthropic_messages",
      baseUrl: "https://api.kimi.ai/coding",
      maskedSecret: "sk-***9bW",
      models: ["k3.1-pro", "k3.2-flash"],
      modelMetadata: [],
      resolvedModelMetadata: [
        {
          id: "k3.1-pro",
          contextWindow: 1_048_576,
          maxOutputTokens: 1_048_576,
          capabilities: { imageInput: true, reasoning: true, toolCalling: true, reasoningEfforts: ["low", "high", "max"] },
        },
      ],
    });

    const card = aggregateAccountsIntoCards([kimiOpenAi, kimiAnthropic])[0]!;
    const rows = buildAccountModelDisplayRows(card);
    assert.equal(card.models.length, 3);
    assert.equal(rows.length, 3, "模型列表行数必须与导航统计 3 模型严格一致");
    assert.deepEqual(
      rows.map((r) => r.modelId),
      ["k3.1-pro", "k3.2-flash", "k3.1-pro-highspeed"],
    );

    const flashRow = rows[1]!;
    assert.deepEqual(
      flashRow.owners.map((o) => o.accountId),
      ["kimi_openai", "kimi_anthro"],
    );
    assert.equal(flashRow.contextValue, 1_048_576);
    assert.equal(flashRow.maxOutputTokens, undefined, "不得伪造输出长度");
    assert.equal(flashRow.metadata?.capabilities?.imageInput, true);
    assert.deepEqual(flashRow.metadata?.capabilities?.inputModalities, ["text", "image", "video"]);
    assert.deepEqual(flashRow.metadata?.capabilities?.reasoningEfforts, ["low", "high", "max"]);
    assert.equal(flashRow.conflicts.length, 0);

    // 单通道模型 owners 仅保留真实归属账号，确保编辑不串写
    const hsRow = rows[2]!;
    assert.deepEqual(
      hsRow.owners.map((o) => o.accountId),
      ["kimi_openai"],
    );
    assert.equal(hsRow.channelScoped, true);

    // 多字段真冲突矩阵
    const chA = makeAccount({
      accountId: "ch_a",
      label: "Multi",
      protocol: "openai_chat",
      models: ["c-model", "c-empty-vs-list", "c-ctx-vs-in"],
      resolvedModelMetadata: [
        {
          id: "c-model",
          displayName: "Alpha",
          maxOutputTokens: 16_384,
          capabilities: {
            imageInput: true,
            reasoning: false,
            inputModalities: ["text", "image", "video"],
            reasoningEfforts: ["low", "medium", "high"],
          },
        },
        {
          id: "c-empty-vs-list",
          capabilities: { reasoningEfforts: [] },
        },
        {
          id: "c-ctx-vs-in",
          contextWindow: 1_048_576,
        },
      ],
    });
    const chB = makeAccount({
      accountId: "ch_b",
      label: "Multi",
      protocol: "anthropic_messages",
      models: ["c-model", "c-empty-vs-list", "c-ctx-vs-in"],
      resolvedModelMetadata: [
        {
          id: "c-model",
          displayName: "Beta",
          maxOutputTokens: 65_536,
          capabilities: {
            imageInput: false,
            reasoning: true,
            inputModalities: ["text", "image"],
            reasoningEfforts: ["low", "high", "max"],
          },
        },
        {
          id: "c-empty-vs-list",
          capabilities: { reasoningEfforts: ["low", "high"] },
        },
        {
          id: "c-ctx-vs-in",
          maxInputTokens: 262_144,
        },
      ],
    });
    const conflictRows = buildAccountModelDisplayRows(aggregateAccountsIntoCards([chA, chB])[0]!);
    const cModel = conflictRows[0]!;
    assert.equal(cModel.metadata?.displayName, undefined);
    assert.equal(cModel.maxOutputTokens, undefined);
    assert.equal(cModel.metadata?.capabilities?.imageInput, undefined);
    assert.equal(cModel.metadata?.capabilities?.reasoning, undefined);
    assert.deepEqual(cModel.metadata?.capabilities?.inputModalities, ["text", "image"]);
    assert.deepEqual(cModel.metadata?.capabilities?.reasoningEfforts, ["low", "high"]);
    assert.equal(cModel.ownerMetadataList.length, 2);

    const cEmpty = conflictRows[1]!;
    assert.equal(
      cEmpty.metadata?.capabilities?.reasoningEfforts,
      undefined,
      "[] 与非空档位冲突时交集为空，绝不得伪造 [] 为通用值",
    );
    assert.match(
      cEmpty.conflicts.find((c) => c.field === "reasoningEfforts")?.summary ?? "",
      /无可选档位/,
    );

    const cCtx = conflictRows[2]!;
    assert.equal(cCtx.contextValue, undefined);
    assert.match(cCtx.conflicts.find((c) => c.field === "context")?.summary ?? "", /256K\(输入\)/);

    // AccountCard 静态守卫：模型行移除协议标签（含单协议模型），保留视频与差异提示及通道选择器
    const cardPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../client/tabs/providers/AccountCard.tsx",
    );
    const cardSrc = await fs.readFile(cardPath, "utf8");
    assert.equal(cardSrc.includes("row.channelScoped"), false, "模型行不得再按 channelScoped 渲染协议标签");
    assert.equal(cardSrc.includes("formatShortProtocolTag(row.primaryOwner.protocol)"), false);
    assert.equal(cardSrc.includes('label: "视频"'), true);
    assert.equal(cardSrc.includes("pcc-account-model-conflict-"), true);
    assert.equal(cardSrc.includes("档位差异"), true);
    assert.equal(cardSrc.includes("pcc-account-model-channel-picker-"), true);
  });

  it("推理档位：未知返回 null，真实子集直显，全 7 档占位显式标待核实且不冒充已验证", () => {
    assert.equal(formatReasoningEffortsDisplay(undefined), null);
    assert.equal(formatReasoningEffortsDisplay([]), null);

    const real = formatReasoningEffortsDisplay(["high", "low", "max"], "alias");
    assert.ok(real);
    assert.equal(real.isPlaceholder, false);
    assert.equal(real.label, "low / high / max");
    assert.equal(real.detail.includes("非当前已选"), true);

    const seven = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
    assert.equal(isPlaceholderSevenEfforts(seven), true);
    const placeholder = formatReasoningEffortsDisplay(seven, "catalog");
    assert.ok(placeholder);
    assert.equal(placeholder.isPlaceholder, true);
    assert.match(placeholder.label, /待核实/);
    assert.equal(placeholder.detail.includes("非当前已选"), true);

    assert.equal(formatMetadataSourceBadge({ metadataSource: "catalog" }), "目录补全");
    assert.equal(formatMetadataSourceBadge({ metadataSource: "upstream" }), null);
  });
});

describe("方案 A · 主从选态稳定性、窄屏回退与导航摘要", () => {
  it("默认有效首选；更名/换 Key 按 anchorAccountId 追踪不串号；筛选或删除后平滑回落", () => {
    const a1 = makeAccount({ accountId: "a1", label: "Nexus", baseUrl: "https://n.intra/v1" });
    const a2 = makeAccount({ accountId: "a2", label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" });
    const cards = aggregateAccountsIntoCards([a1, a2]);

    // 默认首选第一项
    assert.equal(resolveSelectedAccountCard(cards, null, null)?.cardKey, cards[0]!.cardKey);
    // 明确选中第二项
    const second = resolveSelectedAccountCard(cards, cards[1]!.cardKey, "a2");
    assert.equal(second?.primary.accountId, "a2");

    // 更名导致 cardKey 变更，但 anchorAccountId 仍稳定锁定同一账号
    const renamed = aggregateAccountsIntoCards([a1, { ...a2, label: "OpenRouter Pro" }]);
    const afterRename = resolveSelectedAccountCard(renamed, cards[1]!.cardKey, "a2");
    assert.equal(afterRename?.primary.accountId, "a2");
    assert.equal(afterRename?.label, "OpenRouter Pro");

    // 删除选中项后回落首个有效项，全空返回 null
    const afterDelete = resolveSelectedAccountCard([cards[0]!], cards[1]!.cardKey, "a2");
    assert.equal(afterDelete?.primary.accountId, "a1");
    assert.equal(resolveSelectedAccountCard([], cards[0]!.cardKey, "a1"), null);

    // 窄屏列表→详情→返回状态判定
    assert.equal(
      resolveMasterDetailPaneMode({ isSplitPane: true, narrowDetailOpen: false, selectedCard: cards[0]! }),
      "split",
    );
    assert.equal(
      resolveMasterDetailPaneMode({ isSplitPane: false, narrowDetailOpen: false, selectedCard: cards[0]! }),
      "list",
    );
    assert.equal(
      resolveMasterDetailPaneMode({ isSplitPane: false, narrowDetailOpen: true, selectedCard: cards[0]! }),
      "detail",
    );
    assert.equal(
      resolveMasterDetailPaneMode({ isSplitPane: false, narrowDetailOpen: true, selectedCard: null }),
      "list",
    );
  });

  it("左侧余额微标、不支持小标签、底层 ID 截断与源码去双列占位守卫", async () => {
    const okBalance: ProviderQuotaView = {
      accountId: "or_1",
      adapter: "openrouter",
      status: "ok",
      windows: [],
      balances: [{ currency: "USD", amount: 9.86, formatted: "$9.86" }],
    };
    assert.equal(resolveMasterNavQuotaBadge(okBalance)?.text, "$9.86");
    assert.equal(
      getUnsupportedQuotaTagText({ accountId: "n1", adapter: "unsupported", status: "unsupported", windows: [], balances: [] }, true),
      "内部网关 · 无官方额度接口",
    );
    assert.equal(truncateInternalAccountId("acct_148f99d4c65053c34420fdfe7bf2f2bf"), "acct_148f99…f2bf");

    const tabPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../client/tabs/providers/ProvidersTab.tsx",
    );
    const tabSrc = await fs.readFile(tabPath, "utf8");
    assert.equal(tabSrc.includes("spacer-"), false, "不得残留每厂商双列空占位 spacer");
    assert.equal(tabSrc.includes("res.resolvedModelMetadata ?? res.models"), true);
    assert.equal(tabSrc.includes("mergeDiscoveredModelsIntoDraft(prev, res.models)"), true);
  });
});

describe("初审修复 · S2 未修改预填不误提交、B1 拆分改名不跳回兄弟、A11y 语义与 aria-checked", () => {
  it("保存校验或请求失败后撤销换档，重试不复用失败载荷，已发现的窗口保留", () => {
    const baseline = {
      protocol: "openai_chat" as const, baseUrl: "https://api.example.com/v1",
      pathMode: "legacy" as const, credentialMode: "protocol-default" as const,
    };
    const model: ProviderModelMetadata = { id: "a", capabilities: { reasoningEfforts: ["low", "high"] } };
    const opened = openManualModelEditorState({
      ...createEmptyAccountEditorState(),
      draft: {
        ...createEmptyAccountFormDraft(), ...baseline, label: "retry", modelsText: "a",
        modelMetadataMap: { a: model }, baselineMetadataIds: ["a"],
      },
    }, model.id, model);
    const save = (editorState: typeof opened) => prepareAccountUpsertFromEditorState({
      editingAccountId: "acct_retry", editingNeedsCredentials: false, baseline, editorState,
    });
    const pulled = mergeDiscoveredModelsIntoDraft(opened.draft, [{ id: model.id, contextWindow: 128_000 }]);
    for (const label of ["", "retry"]) {
      const changed = updateManualModelDraftInEditorState(
        { ...opened, draft: { ...pulled, label } }, updateManualReasoningEffortsText(opened.manualDraft, "max"),
      );
      const first = save(changed);
      assert.equal(first.ok, Boolean(label));
      if (first.ok) assert.deepEqual(first.payload.modelMetadata[0]?.capabilities?.reasoningEfforts, ["max"]);
      assert.equal("nextDraft" in first, false, "发送请求或校验失败不能提前写回未经确认的模型");
      const reverted = updateManualModelDraftInEditorState(
        { ...changed, draft: { ...changed.draft, label: "retry" } },
        updateManualReasoningEffortsText(changed.manualDraft, "low,high"),
      );
      const applied = applyManualEditorDraft(reverted);
      assert.ok(applied.ok);
      for (const draft of [reverted.draft, applied.draft]) {
        const result = save({ ...reverted, draft });
        assert.ok(result.ok);
        assert.deepEqual(result.payload.modelMetadata[0]?.capabilities?.reasoningEfforts, ["low", "high"]);
        assert.equal(result.payload.modelMetadata[0]?.contextWindow, 128_000);
      }
    }
  });

  it("拉取后仅调整档位分隔格式，保存保留新发现的上下文，非法档位仍阻止保存", () => {
    const baseline = {
      protocol: "openai_chat" as const,
      baseUrl: "https://api.example.com/v1",
      pathMode: "legacy" as const,
      credentialMode: "protocol-default" as const,
    };
    const model: ProviderModelMetadata = {
      id: "model-a",
      capabilities: { reasoningEfforts: ["low", "high"] },
    };
    const opened = openManualModelEditorState({
      ...createEmptyAccountEditorState(),
      draft: {
        ...createEmptyAccountFormDraft(),
        ...baseline,
        label: "format",
        modelsText: model.id,
        modelMetadataMap: { [model.id]: model },
        baselineMetadataIds: [model.id],
      },
    }, model.id, model);
    const pulled = {
      ...opened,
      draft: mergeDiscoveredModelsIntoDraft(opened.draft, [{ id: model.id, contextWindow: 128_000 }]),
    };
    const edit = (state: typeof pulled, text: string) => updateManualModelDraftInEditorState(
      state, updateManualReasoningEffortsText(state.manualDraft, text),
    );
    const save = (editorState: typeof pulled) => prepareAccountUpsertFromEditorState({
      editingAccountId: "acct_format", editingNeedsCredentials: false, baseline, editorState,
    });
    const invalid = edit(pulled, "low, high, bogus");
    assert.equal(save(invalid).ok, false);
    for (const [state, text] of [[pulled, "low,high"], [invalid, "HIGH，low,low"]] as const) {
      const formatted = edit(state, text);
      assert.equal(formatted.manualDraft.reasoningEffortsText, text);
      assert.equal(formatted.manualPrefilledUnmodified, true);
      const applied = applyManualEditorDraft(formatted);
      assert.equal(applied.ok, true);
      if (applied.ok) assert.equal(applied.draft.modelMetadataMap[model.id]?.contextWindow, 128_000);
      const saved = save(formatted);
      assert.equal(saved.ok, true);
      if (!saved.ok) continue;
      assert.equal(saved.payload.modelMetadata[0]?.contextWindow, 128_000);
      assert.deepEqual(saved.payload.modelMetadata[0]?.capabilities?.reasoningEfforts, ["low", "high"]);
    }
    const changed = save(edit(pulled, "max"));
    assert.equal(changed.ok, true);
    if (changed.ok) {
      assert.deepEqual(changed.payload.modelMetadata[0]?.capabilities?.reasoningEfforts, ["max"]);
      assert.equal(changed.payload.modelMetadata[0]?.contextWindow, 128_000);
    }
  });

  it("S2 · 行编辑与弹窗编辑自动预填未修改时不覆盖新发现、不把已取消 A 加回，实际手填保留自动应用且不误清其他 ID", async () => {
    const baseline = {
      protocol: "openai_chat" as const,
      baseUrl: "https://api.example.com/v1",
      pathMode: "legacy" as const,
      credentialMode: "protocol-default" as const,
    };
    const baseState = {
      ...createEmptyAccountEditorState(),
      draft: {
        ...createEmptyAccountFormDraft(),
        label: "acct-s2",
        protocol: baseline.protocol,
        baseUrl: baseline.baseUrl,
        modelsText: "model-a",
        modelMetadataMap: {
          "model-a": { id: "model-a", maxOutputTokens: 4096 },
        },
        baselineMetadataIds: ["model-a"],
      },
    };

    // 1. 行编辑进入 A（自动预填未修改）-> 拉取发现 A（含新 contextWindow: 128000）与 B
    const rowPrefilled = openManualModelEditorState(
      baseState,
      "model-a",
      baseState.draft.modelMetadataMap["model-a"],
    );
    assert.equal(rowPrefilled.manualOpen, true);
    assert.equal(rowPrefilled.manualPrefilledUnmodified, true);

    const discoveredA: ProviderModelMetadata = {
      id: "model-a",
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
    };
    const discoveredB: ProviderModelMetadata = {
      id: "model-b",
      contextWindow: 64_000,
    };
    const afterDiscover = {
      ...rowPrefilled,
      draft: mergeDiscoveredModelsIntoDraft(rowPrefilled.draft, [discoveredA, discoveredB]),
    };

    // 1a. 未改动预填直接保存：不得用旧预填覆盖或删除 A 的新发现 128000
    const keepAPrepared = prepareAccountUpsertFromEditorState({
      editingAccountId: "acct_s2",
      editingNeedsCredentials: false,
      baseline,
      editorState: afterDiscover,
    });
    assert.equal(keepAPrepared.ok, true);
    if (keepAPrepared.ok) {
      const metaA = keepAPrepared.payload.modelMetadata.find((m) => m.id === "model-a");
      assert.equal(metaA?.contextWindow, 128_000, "未修改预填不得覆盖新发现的 contextWindow");
      assert.equal(metaA?.maxOutputTokens, 4096, "既有原始字段应保持原样");
    }

    // 1b. 无实质变化的 onChangeManualDraft（如原样回传副本）仍保持未修改态
    const noopChanged = updateManualModelDraftInEditorState(afterDiscover, {
      ...afterDiscover.manualDraft,
    });
    assert.equal(noopChanged.manualPrefilledUnmodified, true);

    // 1c. 取消 A、勾选 B 后直接保存：A 不得被加回，且同步清理 A 的预填手填态
    const uncheckedA = toggleDiscoveredModelInEditorState(noopChanged, discoveredA, false);
    assert.equal(uncheckedA.manualOpen, false);
    assert.equal(uncheckedA.manualDraft.id, "");
    assert.equal(uncheckedA.manualPrefilledUnmodified, false);
    const checkedB = toggleDiscoveredModelInEditorState(uncheckedA, discoveredB, true);
    const saveOnlyB = prepareAccountUpsertFromEditorState({
      editingAccountId: "acct_s2",
      editingNeedsCredentials: false,
      baseline,
      editorState: checkedB,
    });
    assert.equal(saveOnlyB.ok, true);
    if (saveOnlyB.ok) {
      assert.deepEqual(saveOnlyB.payload.models, ["model-b"]);
      assert.deepEqual(
        saveOnlyB.payload.modelMetadata.map((m) => m.id),
        ["model-b"],
      );
    }

    // 1d. 防御校验：即便 A 已不在 modelsText 但仍残留未改动预填状态，保存也不得将 A 加回
    const stalePrefillOnly = {
      ...noopChanged,
      draft: {
        ...noopChanged.draft,
        modelsText: "model-b",
      },
    };
    const saveWithoutReAdd = prepareAccountUpsertFromEditorState({
      editingAccountId: "acct_s2",
      editingNeedsCredentials: false,
      baseline,
      editorState: stalePrefillOnly,
    });
    assert.equal(saveWithoutReAdd.ok, true);
    if (saveWithoutReAdd.ok) {
      assert.deepEqual(saveWithoutReAdd.payload.models, ["model-b"]);
      assert.equal(
        saveWithoutReAdd.payload.modelMetadata.some((m) => m.id === "model-a"),
        false,
        "未改动预填绝不得将已移除的 A 加回 modelMetadata",
      );
    }

    // 2. 弹窗编辑进入 A 并真实修改字段：解除未修改态，保留直接保存自动应用
    const modalPrefilled = openManualModelEditorState(
      afterDiscover,
      "model-a",
      afterDiscover.draft.modelMetadataMap["model-a"],
    );
    const modifiedA = updateManualModelDraftInEditorState(modalPrefilled, {
      ...modalPrefilled.manualDraft,
      contextWindowText: "32000",
    });
    assert.equal(modifiedA.manualPrefilledUnmodified, false);
    const autoAppliedA = prepareAccountUpsertFromEditorState({
      editingAccountId: "acct_s2",
      editingNeedsCredentials: false,
      baseline,
      editorState: modifiedA,
    });
    assert.equal(autoAppliedA.ok, true);
    if (autoAppliedA.ok) {
      const metaA = autoAppliedA.payload.modelMetadata.find((m) => m.id === "model-a");
      assert.equal(metaA?.contextWindow, 32_000, "用户实际修改后直接保存必须继续自动应用");
    }

    // 2b. 实际修改 A 后若取消 A 勾选，须同步清理 A 的待应用手填态且不加回 A
    const uncheckedModifiedA = toggleDiscoveredModelInEditorState(modifiedA, discoveredA, false);
    assert.equal(uncheckedModifiedA.manualOpen, false);
    assert.equal(uncheckedModifiedA.manualDraft.id, "");
    const saveAfterUncheckModifiedA = prepareAccountUpsertFromEditorState({
      editingAccountId: "acct_s2",
      editingNeedsCredentials: false,
      baseline,
      editorState: uncheckedModifiedA,
    });
    assert.equal(saveAfterUncheckModifiedA.ok, true);
    if (saveAfterUncheckModifiedA.ok) {
      assert.deepEqual(saveAfterUncheckModifiedA.payload.models, []);
      assert.deepEqual(saveAfterUncheckModifiedA.payload.modelMetadata, []);
    }

    // 2c. 正在手填 B 时取消 A 勾选：绝不能误清 B 的待编辑状态
    const editingBWhileASelected = updateManualModelDraftInEditorState(
      openManualModelEditorState(
        {
          ...afterDiscover,
          draft: { ...afterDiscover.draft, modelsText: "model-a, model-b" },
        },
        "model-b",
        afterDiscover.draft.modelMetadataMap["model-b"],
      ),
      {
        ...createManualModelDraftFromMetadata("model-b", afterDiscover.draft.modelMetadataMap["model-b"]),
        contextWindowText: "96000",
      },
    );
    const uncheckedAWhileEditingB = toggleDiscoveredModelInEditorState(
      editingBWhileASelected,
      discoveredA,
      false,
    );
    assert.equal(uncheckedAWhileEditingB.manualOpen, true, "取消 A 时不得关闭 B 的手填面板");
    assert.equal(uncheckedAWhileEditingB.manualDraft.id, "model-b");
    assert.equal(uncheckedAWhileEditingB.manualDraft.contextWindowText, "96000");
    assert.equal(uncheckedAWhileEditingB.manualPrefilledUnmodified, false);
    const saveWithBAutoApplied = prepareAccountUpsertFromEditorState({
      editingAccountId: "acct_s2",
      editingNeedsCredentials: false,
      baseline,
      editorState: uncheckedAWhileEditingB,
    });
    assert.equal(saveWithBAutoApplied.ok, true);
    if (saveWithBAutoApplied.ok) {
      assert.deepEqual(saveWithBAutoApplied.payload.models, ["model-b"]);
      assert.equal(
        saveWithBAutoApplied.payload.modelMetadata.find((m) => m.id === "model-b")?.contextWindow,
        96_000,
      );
    }

    // 3. 核对 ProvidersTab 接线确实走统一状态转换函数
    const tabPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../client/tabs/providers/ProvidersTab.tsx",
    );
    const tabSrc = await fs.readFile(tabPath, "utf8");
    assert.equal(tabSrc.includes("openManualModelEditorState("), true);
    assert.equal(tabSrc.includes("toggleDiscoveredModelInEditorState("), true);
    assert.equal(tabSrc.includes("updateManualModelDraftInEditorState("), true);
  });

  it("B1 · 聚合卡 A+B 单改 B 更名异步刷新后 A 保留旧 cardKey，可见稳定锚点 B 优先于旧 key，覆盖回落与手选", () => {
    const acctA = makeAccount({
      accountId: "acct_a",
      label: "OpenRouter",
      protocol: "openai_chat",
      baseUrl: "https://openrouter.ai/api/v1",
      maskedSecret: "sk-***or1",
    });
    const acctB = makeAccount({
      accountId: "acct_b",
      label: "OpenRouter",
      protocol: "anthropic_messages",
      baseUrl: "https://openrouter.ai/api",
      maskedSecret: "sk-***or1",
    });

    // 初始聚合为同一张卡，记录旧 cardKey
    const initialCards = aggregateAccountsIntoCards([acctA, acctB]);
    assert.equal(initialCards.length, 1);
    const oldCardKey = initialCards[0]!.cardKey;

    // 异步刷新前：保存 B 设置 anchorAccountId="acct_b"，旧列表仍聚合 A+B 导致 effect 补回 oldCardKey
    const preRefreshSelected = resolveSelectedAccountCard(initialCards, oldCardKey, "acct_b");
    assert.equal(preRefreshSelected?.cardKey, oldCardKey);

    // 异步 list 返回：B 独立更名拆出新卡，A 仍保留旧 cardKey
    const refreshedCards = aggregateAccountsIntoCards([
      acctA,
      { ...acctB, label: "OpenRouter Anthropic B" },
    ]);
    assert.equal(refreshedCards.length, 2);
    assert.equal(refreshedCards[0]!.cardKey, oldCardKey, "兄弟通道 A 仍保留旧 cardKey");
    assert.notEqual(refreshedCards[1]!.cardKey, oldCardKey, "拆卡后的 B 应拥有新 cardKey");

    // 核心断言：旧 cardKey 与可见稳定锚点 B 冲突时，详情必须锁定 B 而非跳回 A
    const afterRefreshSelected = resolveSelectedAccountCard(refreshedCards, oldCardKey, "acct_b");
    assert.equal(afterRefreshSelected?.primary.accountId, "acct_b");
    assert.equal(afterRefreshSelected?.label, "OpenRouter Anthropic B");

    // 回落 1：锚点 B 不再可见但旧 cardKey（A）仍可见时，回落至 oldCardKey
    const fallbackToOldKey = resolveSelectedAccountCard([refreshedCards[0]!], oldCardKey, "acct_b");
    assert.equal(fallbackToOldKey?.primary.accountId, "acct_a");

    // 回落 2：锚点与旧 cardKey 均不可见时，回落首位
    const fallbackFirst = resolveSelectedAccountCard(refreshedCards, "stale-missing-key", "missing-id");
    assert.equal(fallbackFirst?.primary.accountId, "acct_a");

    // 手选：用户手点卡片 A（同时更新 cardKey 与 anchorAccountId）精确选中 A
    const manualPickA = resolveSelectedAccountCard(
      refreshedCards,
      refreshedCards[0]!.cardKey,
      refreshedCards[0]!.primary.accountId,
    );
    assert.equal(manualPickA?.primary.accountId, "acct_a");
  });

  it("A11y · AccountCard 通道开关为 switch 并显式暴露 checked/disabled，ProviderModelsSection 档位暴露 aria-checked", async () => {
    const baseDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../client/tabs/providers");
    const accountCardSrc = await fs.readFile(path.join(baseDir, "AccountCard.tsx"), "utf8");
    const toggleBlockStart = accountCardSrc.indexOf("testID={`pcc-account-toggle-${member.accountId}`}");
    assert.ok(toggleBlockStart > 0);
    const toggleBlock = accountCardSrc.slice(toggleBlockStart, toggleBlockStart + 360);
    assert.equal(toggleBlock.includes('accessibilityRole="switch"'), true);
    assert.equal(
      toggleBlock.includes("accessibilityState={{ disabled: toggleDisabled, checked: isEnabled }}"),
      true,
    );
    assert.equal(toggleBlock.includes("aria-checked={isEnabled}"), true);
    assert.equal(toggleBlock.includes("aria-disabled={toggleDisabled}"), true);
    assert.equal(toggleBlock.includes("disabled={toggleDisabled}"), true);

    const modelsSectionSrc = await fs.readFile(path.join(baseDir, "ProviderModelsSection.tsx"), "utf8");
    const effortBlockStart = modelsSectionSrc.indexOf("testID={`pcc-manual-effort-${effort}`}");
    assert.ok(effortBlockStart > 0);
    const effortBlock = modelsSectionSrc.slice(effortBlockStart, effortBlockStart + 260);
    assert.equal(effortBlock.includes('accessibilityRole="checkbox"'), true);
    assert.equal(effortBlock.includes("accessibilityState={{ checked: active }}"), true);
    assert.equal(effortBlock.includes("aria-checked={active}"), true);
  });

  it("推理档位单一状态联动：文本/粘贴/点选一致、非法输入不吞错、显式 [] 全链路保留且与 undefined 区分", async () => {
    const baseline = {
      protocol: "openai_chat" as const,
      baseUrl: "https://api.example.com/v1",
      pathMode: "legacy" as const,
      credentialMode: "protocol-default" as const,
    };

    // 1. 显式 []：有元数据价值、展示「推理档位: 无」、合并/展示不被非空覆盖、回填编辑仅改 ctx 仍保留 []
    const emptyEffortsMeta: ProviderModelMetadata = {
      id: "m-empty",
      capabilities: { reasoningEfforts: [] },
    };
    assert.equal(hasAnyMetadataFields(emptyEffortsMeta), true);
    assert.equal(formatModelCapabilities(emptyEffortsMeta.capabilities), "推理档位: 无");
    const displayMerged = resolveDisplayModelMetadata(emptyEffortsMeta, {
      id: "m-empty",
      contextWindow: 128_000,
      capabilities: { reasoningEfforts: ["low", "high"] },
      metadataSource: "alias",
    });
    assert.deepEqual(displayMerged?.capabilities?.reasoningEfforts, []);
    assert.equal(displayMerged?.contextWindow, 128_000);

    const editEmptyState = openManualModelEditorState(
      {
        ...createEmptyAccountEditorState(),
        draft: {
          ...createEmptyAccountFormDraft(),
          label: "acct-empty",
          baseUrl: baseline.baseUrl,
          modelsText: "m-empty",
          modelMetadataMap: { "m-empty": emptyEffortsMeta },
          baselineMetadataIds: ["m-empty"],
        },
      },
      "m-empty",
      emptyEffortsMeta,
    );
    assert.deepEqual(editEmptyState.manualDraft.reasoningEfforts, []);
    assert.equal(editEmptyState.manualDraft.reasoningEffortsText, "");
    const editedCtxOnly = updateManualModelDraftInEditorState(editEmptyState, {
      ...editEmptyState.manualDraft,
      contextWindowText: "256000",
    });
    assert.equal(editedCtxOnly.manualPrefilledUnmodified, false);
    const preparedEmpty = prepareAccountUpsertFromEditorState({
      editingAccountId: "acct_empty",
      editingNeedsCredentials: false,
      baseline,
      editorState: editedCtxOnly,
    });
    assert.equal(preparedEmpty.ok, true);
    if (preparedEmpty.ok) {
      assert.deepEqual(preparedEmpty.payload.modelMetadata, [
        {
          id: "m-empty",
          contextWindow: 256_000,
          capabilities: { reasoningEfforts: [] },
        },
      ]);
    }

    // 显式清空 [] -> 变为 undefined（且判定为实质修改）
    const clearedEmpty = updateManualModelDraftInEditorState(editEmptyState, {
      ...editEmptyState.manualDraft,
      reasoningEfforts: undefined,
    });
    assert.equal(clearedEmpty.manualPrefilledUnmodified, false);
    assert.equal(clearedEmpty.manualDraft.reasoningEfforts, undefined);

    // 2. 文本/粘贴与勾选单源联动，不吞非法输入
    const typed = updateManualReasoningEffortsText(editEmptyState.manualDraft, "high, low");
    assert.deepEqual(typed.reasoningEfforts, ["low", "high"]);
    assert.equal(typed.reasoningEffortsText, "high, low");

    const clearedByText = updateManualReasoningEffortsText(typed, "");
    assert.equal(clearedByText.reasoningEfforts, undefined);
    assert.equal(clearedByText.reasoningEffortsText, "");

    const withInvalid = updateManualReasoningEffortsText(clearedByText, "low, bogus");
    assert.deepEqual(withInvalid.reasoningEfforts, ["low"]);
    assert.equal(withInvalid.reasoningEffortsText, "low, bogus");
    assert.equal(parseReasoningEffortsText(withInvalid.reasoningEffortsText).ok, false);

    // 在含非法 token 时点击 checkbox high：保留 bogus 不吞输入，apply 仍报错
    const toggledWithInvalid = toggleManualReasoningEffort(withInvalid, "high");
    assert.deepEqual(toggledWithInvalid.reasoningEfforts, ["low", "high"]);
    assert.equal(toggledWithInvalid.reasoningEffortsText, "low, high, bogus");
    const applyInvalidRes = applyManualModelMetadataToDraft(editEmptyState.draft, toggledWithInvalid);
    assert.equal(applyInvalidRes.ok, false);

    // 取消勾选最后一个合法档位应回到 undefined（不伪造显式 []）
    const single = toggleManualReasoningEffort(clearedByText, "low");
    assert.deepEqual(single.reasoningEfforts, ["low"]);
    assert.equal(single.reasoningEffortsText, "low");
    const uncheckedLast = toggleManualReasoningEffort(single, "low");
    assert.equal(uncheckedLast.reasoningEfforts, undefined);
    assert.equal(uncheckedLast.reasoningEffortsText, "");

    // 直接经 updateManualModelDraftInEditorState 只改 text 或只改数组也能双向一致
    const textOnlySync = updateManualModelDraftInEditorState(editEmptyState, {
      ...editEmptyState.manualDraft,
      reasoningEffortsText: "xhigh, medium",
    });
    assert.deepEqual(textOnlySync.manualDraft.reasoningEfforts, ["medium", "xhigh"]);
    const arrayOnlySync = updateManualModelDraftInEditorState(textOnlySync, {
      ...textOnlySync.manualDraft,
      reasoningEfforts: ["max"],
    });
    assert.equal(arrayOnlySync.manualDraft.reasoningEffortsText, "max");

    // 3. 多通道同 ID：[] 与 undefined 互补为单行并严格保留显式 []
    const acctEmptyEfforts = makeAccount({
      accountId: "ch_empty",
      label: "Shared",
      protocol: "openai_chat",
      models: ["m-split"],
      modelMetadata: [{ id: "m-split", capabilities: { reasoningEfforts: [] } }],
    });
    const acctUnknownEfforts = makeAccount({
      accountId: "ch_unknown",
      label: "Shared",
      protocol: "openai_responses",
      models: ["m-split"],
      modelMetadata: [],
    });
    const splitCard = aggregateAccountsIntoCards([acctEmptyEfforts, acctUnknownEfforts])[0]!;
    const splitRows = buildAccountModelDisplayRows(splitCard);
    assert.equal(splitRows.length, 1, "精确模型 ID 必须合并为一行");
    assert.deepEqual(
      splitRows[0]!.owners.map((o) => o.accountId),
      ["ch_empty", "ch_unknown"],
    );
    assert.deepEqual(
      splitRows[0]!.metadata?.capabilities?.reasoningEfforts,
      [],
      "缺字段互补必须严格保留显式 [] 而非丢弃为 undefined",
    );
    assert.equal(splitRows[0]!.conflicts.length, 0);

    // 4. ProviderModelsSection 仅存在唯一 pcc-manual-reasoning-efforts-input 且复用统一联动函数
    const modelsSectionPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../client/tabs/providers/ProviderModelsSection.tsx",
    );
    const modelsSectionSrc = await fs.readFile(modelsSectionPath, "utf8");
    const inputCount = modelsSectionSrc.split('testID="pcc-manual-reasoning-efforts-input"').length - 1;
    assert.equal(inputCount, 1, "推理档位文本输入不得存在重复入口");
    assert.equal(modelsSectionSrc.includes("updateManualReasoningEffortsText(manualDraft, text)"), true);
    assert.equal(modelsSectionSrc.includes("toggleManualReasoningEffort(manualDraft, effort)"), true);
  });

  it("AccountCard renderEffortsCell 保留显式 []（无可选档位）与 undefined（—）可见差异，不改 formatReasoningEffortsDisplay([])契约", async () => {
    assert.equal(formatReasoningEffortsDisplay([]), null);
    assert.equal(formatReasoningEffortsDisplay(undefined), null);

    const accountCardPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../client/tabs/providers/AccountCard.tsx",
    );
    const accountCardSrc = await fs.readFile(accountCardPath, "utf8");
    const cellStart = accountCardSrc.indexOf("const renderEffortsCell = (row: AccountModelDisplayRow) => {");
    assert.ok(cellStart > 0);
    const cellEnd = accountCardSrc.indexOf("return (\n    <View testID={`pcc-account-row-${primary.accountId}`}", cellStart);
    assert.ok(cellEnd > cellStart);
    const cellSrc = accountCardSrc.slice(cellStart, cellEnd);

    assert.equal(cellSrc.includes("const rawEfforts = row.metadata?.capabilities?.reasoningEfforts;"), true);
    assert.equal(cellSrc.includes("if (rawEfforts !== undefined && rawEfforts.length === 0)"), true);
    assert.equal(cellSrc.includes("无可选档位"), true);
    assert.equal(cellSrc.includes("已明确无可选推理档位（仅开关或不支持档位选择）"), true);
    assert.equal(cellSrc.includes(">—</Text>"), true);
    // 确认桌面密排表与窄屏卡片两条渲染路径均复用 renderEffortsCell
    const callCount = accountCardSrc.split("{renderEffortsCell(row)}").length - 1;
    assert.equal(callCount, 2, "窄屏与桌面模型表须共用 renderEffortsCell");
  });
});
