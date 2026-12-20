import assert from "node:assert/strict"; // 引入严格断言库验证厂商归组、筛选、排序与去噪元数据逻辑
import fs from "node:fs/promises"; // 读取源码核对去双滚与零静态 hex 契约
import path from "node:path"; // 构造相对源码路径
import { describe, it } from "node:test"; // 引入 Node 原生测试框架
import { fileURLToPath } from "node:url"; // 将测试模块 URL 转为物理文件路径
import { formatModelMetadataSummary } from "../../client/tabs/providers/providerPresetHelpers"; // 核对既有摘要函数签名与语义未被破坏
import {
  filterAccountsByCategory,
  formatCompactModelMetadata,
  groupAccountsByVendor,
  sortAccounts,
  type AccountView,
} from "../../client/tabs/providers/providers-grouping"; // 引入 T02 新增厂商归组与去噪纯函数

// 改动原因：T02 新增单元测试，覆盖厂商归组折叠、分类筛选、排序、去「未提供」噪音摘要与弹窗去双滚契约；影响范围：tests/providers/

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
  };
}

describe("T02 · groupAccountsByVendor 厂商归组与健康统计", () => {
  it("同厂商多协议按 host 归入同组并保持稳定顺序，缺失 baseUrl 回退按规范化 label 归组", () => {
    const accounts: AccountView[] = [
      makeAccount({
        accountId: "kimi-chat",
        label: "Kimi Code (Chat)",
        protocol: "openai_chat",
        baseUrl: "https://api.kimi.ai/v1",
      }),
      makeAccount({
        accountId: "ds-chat",
        label: "DeepSeek Chat",
        protocol: "openai_chat",
        baseUrl: "https://api.deepseek.com/v1",
      }),
      makeAccount({
        accountId: "kimi-anthro",
        label: "Kimi Code (Anthropic)",
        protocol: "anthropic_messages",
        baseUrl: "https://api.moonshot.cn/anthropic",
      }),
      makeAccount({
        accountId: "ds-resp",
        label: "DeepSeek Responses",
        protocol: "openai_responses",
        baseUrl: "https://api.deepseek.com/v1",
        state: "cooldown",
      }),
      makeAccount({
        accountId: "ds-anthro",
        label: "DeepSeek Anthropic",
        protocol: "anthropic_messages",
        baseUrl: "https://api.deepseek.com/anthropic",
        needsCredentials: true,
        disabled: true,
        state: "disabled",
      }),
      makeAccount({
        accountId: "llm-1",
        label: "llm-proxy",
        protocol: "anthropic_messages",
        baseUrl: "https://llm-proxy.intra.xiaojukeji.com/v1",
      }),
      makeAccount({
        accountId: "or-1",
        label: "OpenRouter",
        protocol: "openai_chat",
        baseUrl: "https://openrouter.ai/api/v1",
      }),
      makeAccount({
        accountId: "gm-1",
        label: "Google Gemini",
        protocol: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      }),
      makeAccount({
        accountId: "fallback-1",
        label: "Custom Relay (OpenAI)",
        protocol: "openai_chat",
        baseUrl: "",
      }),
      makeAccount({
        accountId: "fallback-2",
        label: "Custom Relay (Anthropic)",
        protocol: "anthropic_messages",
        baseUrl: "not-a-valid-url",
      }),
    ];

    const groups = groupAccountsByVendor(accounts);
    assert.deepEqual(
      groups.map((g) => g.vendorKey),
      ["kimi", "deepseek", "llm-proxy", "openrouter", "google-gemini", "label:custom-relay"],
    );

    // 验证 Kimi 合并了 api.kimi.ai 与 api.moonshot.cn 且保序
    const kimi = groups[0]!;
    assert.equal(kimi.displayName, "Kimi Code");
    assert.equal(kimi.monogram, "K");
    assert.equal(kimi.host, "api.kimi.ai");
    assert.deepEqual(
      kimi.accounts.map((a) => a.accountId),
      ["kimi-chat", "kimi-anthro"],
    );
    assert.equal(kimi.healthyCount, 2);
    assert.equal(kimi.attentionCount, 0);

    // 验证 DeepSeek 3 协议归组与健康/关注计数
    const ds = groups[1]!;
    assert.equal(ds.displayName, "DeepSeek");
    assert.equal(ds.accounts.length, 3);
    assert.equal(ds.healthyCount, 1);
    assert.equal(ds.attentionCount, 2);

    // 验证内部网关识别
    assert.equal(groups[2]!.isInternalGateway, true);
    assert.equal(groups[3]!.isInternalGateway, false);

    // 验证无有效 baseUrl 回退到规范化 label 合并
    const fallback = groups[5]!;
    assert.equal(fallback.displayName, "Custom Relay");
    assert.equal(fallback.accounts.length, 2);
  });
});

describe("T02 · filterAccountsByCategory 与 sortAccounts", () => {
  const sample: AccountView[] = [
    makeAccount({
      accountId: "a1",
      label: "Beta Active",
      authType: "api_key",
      state: "active",
      models: ["m1"],
    }),
    makeAccount({
      accountId: "a2",
      label: "Alpha OAuth",
      authType: "oauth",
      oauthProvider: "claude",
      state: "active",
      models: ["m1", "m2", "m3"],
    }),
    makeAccount({
      accountId: "a3",
      label: "Gamma Missing",
      authType: "api_key",
      disabled: true,
      needsCredentials: true,
      state: "disabled",
      models: [],
    }),
    makeAccount({
      accountId: "a4",
      label: "Delta Cooldown",
      authType: "api_key",
      state: "cooldown",
      models: ["m1", "m2"],
    }),
  ];

  it("按 all / healthy / attention / oauth / apikey 准确筛选", () => {
    assert.equal(filterAccountsByCategory(sample, "all").length, 4);
    assert.deepEqual(
      filterAccountsByCategory(sample, "healthy").map((a) => a.accountId),
      ["a1", "a2"],
    );
    assert.deepEqual(
      filterAccountsByCategory(sample, "attention").map((a) => a.accountId),
      ["a3", "a4"],
    );
    assert.deepEqual(
      filterAccountsByCategory(sample, "oauth").map((a) => a.accountId),
      ["a2"],
    );
    assert.deepEqual(
      filterAccountsByCategory(sample, "apikey").map((a) => a.accountId),
      ["a1", "a3", "a4"],
    );
  });

  it("按 default / status / name / models 稳定排序且不修改原数组", () => {
    const before = sample.map((a) => a.accountId);
    assert.deepEqual(
      sortAccounts(sample, "default").map((a) => a.accountId),
      before,
    );
    assert.deepEqual(
      sortAccounts(sample, "status").map((a) => a.accountId),
      ["a3", "a4", "a2", "a1"],
    );
    assert.deepEqual(
      sortAccounts(sample, "name").map((a) => a.accountId),
      ["a2", "a1", "a4", "a3"],
    );
    assert.deepEqual(
      sortAccounts(sample, "models").map((a) => a.accountId),
      ["a2", "a4", "a1", "a3"],
    );
    assert.deepEqual(
      sample.map((a) => a.accountId),
      before,
      "sortAccounts 不得原地修改入参数组",
    );
  });
});

describe("T02 · formatCompactModelMetadata 去噪摘要与兼容性守卫", () => {
  it("仅拼装真实有效字段，彻底过滤「未提供」噪音并在全空时返回 null", () => {
    assert.equal(formatCompactModelMetadata(undefined), null);
    assert.equal(formatCompactModelMetadata([]), null);
    assert.equal(formatCompactModelMetadata([{ id: "empty-model" }]), null);

    // 仅提供最大输入 -> 简洁单段（对齐 Kimi 原型「输入 256K」）
    assert.equal(
      formatCompactModelMetadata([
        { id: "k3.1-pro", maxInputTokens: 262144 },
        { id: "kimi-for-coding", maxInputTokens: 262144 },
      ]),
      "输入 256K",
    );

    // 完整字段 + 能力标签 -> 无「未提供」且保留 E2E 所需的 200K / 64K / 推理 关键字
    const fullCompact = formatCompactModelMetadata([
      {
        id: "claude-sonnet-4-20250514",
        displayName: "Claude Sonnet 4",
        contextWindow: 200000,
        maxInputTokens: 200000,
        maxOutputTokens: 64000,
        capabilities: { reasoning: true },
      },
    ]);
    assert.equal(fullCompact, "上下文 200K · 输入 200K · 输出 64K · 推理");
    assert.equal(fullCompact?.includes("未提供"), false);

    // 校验 providerPresetHelpers.ts 既有 formatModelMetadataSummary 语义未被破坏
    const legacySummary = formatModelMetadataSummary([{ id: "m-empty" }]);
    assert.equal(legacySummary.includes("未提供"), true);
  });

  it("静态契约守卫：弹窗去双滚（scrollable={false}、零 maxHeight: 560）且全目录零静态 hex", async () => {
    const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../client/tabs/providers");
    const files = [
      "ProvidersTab.tsx",
      "AccountCard.tsx",
      "RoutingGroupCard.tsx",
      "AccountFormModal.tsx",
      "RouteGroupModal.tsx",
      "ProviderModelsSection.tsx",
      "ProviderPresetPicker.tsx",
      "providers-grouping.ts",
    ];
    const hexRe = /#[0-9a-fA-F]{3,8}\b/;
    for (const file of files) {
      const content = await fs.readFile(path.join(dir, file), "utf8");
      assert.equal(hexRe.test(content), false, `${file} 严禁出现硬编码静态 hex 颜色`);
    }

    for (const modalFile of ["AccountFormModal.tsx", "RouteGroupModal.tsx"]) {
      const content = await fs.readFile(path.join(dir, modalFile), "utf8");
      assert.equal(content.includes("scrollable={false}"), true, `${modalFile} 必须显式设置 Modal.Content scrollable={false}`);
      assert.equal(content.includes("maxHeight: 560"), false, `${modalFile} 不得残留写死 maxHeight: 560`);
    }

    const tabContent = await fs.readFile(path.join(dir, "ProvidersTab.tsx"), "utf8");
    assert.equal(tabContent.includes("pcc-providers-view-grouped"), true);
    assert.equal(tabContent.includes("pcc-providers-view-flat"), true);
    assert.equal(tabContent.includes("isCompactViewport(layout"), true);
  });
});
