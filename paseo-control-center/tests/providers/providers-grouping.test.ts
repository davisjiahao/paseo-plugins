import assert from "node:assert/strict"; // 引入严格断言库验证厂商归组、筛选、排序与去噪元数据逻辑
import fs from "node:fs/promises"; // 读取源码核对去双滚与零静态 hex 契约
import path from "node:path"; // 构造相对源码路径
import { describe, it } from "node:test"; // 引入 Node 原生测试框架
import { fileURLToPath } from "node:url"; // 将测试模块 URL 转为物理文件路径
import { formatModelMetadataSummary } from "../../client/tabs/providers/providerPresetHelpers"; // 核对既有摘要函数签名与语义未被破坏
import {
  aggregateAccountsIntoCards,
  beginQuotaRequest,
  buildSiblingSyncPayloads,
  canApplyQuotaResult,
  chunkAccountIds,
  createQuotaRequestGuardState,
  deleteAggregatedCardMembers,
  filterAccountsByCategory,
  filterAggregatedCards,
  filterVendorGroupsByCardPredicate,
  finishQuotaRequest,
  formatCompactModelMetadata,
  groupAccountsByVendor,
  resolveAggregatedCardQuota,
  sortAccounts,
  type AccountView,
} from "../../client/tabs/providers/providers-grouping"; // 引入厂商归组、账号主卡聚合、额度保护与同步/删号纯函数
import type { ProviderQuotaView } from "../../shared/rpc";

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
      "AccountQuotaSection.tsx",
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
    assert.equal(tabContent.includes("windowWidth >= 1050"), true);
  });
});

describe("账号主卡聚合（aggregateAccountsIntoCards）", () => {
  it("组内相同 label + baseUrl + authType/oauthProvider + maskedSecret 聚合为单主卡，保留底层 accountId 与独立协议", () => {
    const accounts: AccountView[] = [
      makeAccount({
        accountId: "kimi_chat",
        label: "Kimi Code",
        protocol: "openai_chat",
        baseUrl: "https://api.kimi.ai/coding/v1",
        maskedSecret: "sk-***9bW",
        models: ["k3.1-pro", "k3.2-flash"],
      }),
      makeAccount({
        accountId: "kimi_anthropic",
        label: "Kimi Code",
        protocol: "anthropic_messages",
        baseUrl: "https://api.kimi.ai/coding",
        maskedSecret: "sk-***9bW",
        models: ["k3.1-pro"],
        disabled: true,
        state: "disabled",
      }),
      makeAccount({
        accountId: "kimi_other_key",
        label: "Kimi Code",
        protocol: "openai_chat",
        baseUrl: "https://api.kimi.ai/coding/v1",
        maskedSecret: "sk-***XYZ",
        models: ["k3.1-pro"],
      }),
      makeAccount({
        accountId: "relay_tenant_a",
        label: "Corp Relay",
        protocol: "openai_chat",
        baseUrl: "https://relay.example.com/team-a/v1",
        maskedSecret: "sk-***111",
      }),
      makeAccount({
        accountId: "relay_tenant_b",
        label: "Corp Relay",
        protocol: "anthropic_messages",
        baseUrl: "https://relay.example.com/team-b/anthropic",
        maskedSecret: "sk-***111",
      }),
    ];

    const cards = aggregateAccountsIntoCards(accounts);
    assert.equal(cards.length, 4, "同账号双协议合并为 1 卡，不同密钥或不同租户路径保持独立");
    const mergedKimi = cards[0]!;
    assert.deepEqual(
      mergedKimi.members.map((m) => m.accountId),
      ["kimi_chat", "kimi_anthropic"],
    );
    assert.deepEqual(mergedKimi.models, ["k3.1-pro", "k3.2-flash"]);
    assert.equal(mergedKimi.healthyCount, 1);
    assert.equal(mergedKimi.attentionCount, 1);

    // 验证 groupAccountsByVendor 同步产出 aggregatedAccounts
    const groups = groupAccountsByVendor(accounts);
    const kimiGroup = groups.find((g) => g.vendorKey === "kimi")!;
    assert.equal(kimiGroup.accounts.length, 3);
    assert.equal(kimiGroup.aggregatedAccounts.length, 2);
  });
});

function makeQuota(
  accountId: string,
  status: ProviderQuotaView["status"],
  message?: string,
): ProviderQuotaView {
  return {
    accountId,
    adapter: "kimi_code",
    status,
    windows: [],
    balances: [],
    ...(message ? { message } : {}),
  };
}

describe("批次 2 · resolveAggregatedCardQuota 聚合额度优先级回归", () => {
  it("[ok, auth_error] 与 [stale, auth_error] 均返回 auth_error 并保留脱敏错误信息", () => {
    const m1 = makeAccount({ accountId: "m1", label: "Kimi", protocol: "openai_chat" });
    const m2 = makeAccount({ accountId: "m2", label: "Kimi", protocol: "anthropic_messages" });
    const card = aggregateAccountsIntoCards([m1, m2])[0]!;

    const okVsAuth = resolveAggregatedCardQuota(card, {
      m1: makeQuota("m1", "ok"),
      m2: makeQuota("m2", "auth_error", "HTTP 401：凭据无效"),
    });
    assert.equal(okVsAuth?.status, "auth_error");
    assert.equal(okVsAuth?.accountId, "m2");
    assert.equal(okVsAuth?.message, "HTTP 401：凭据无效");

    const staleVsAuth = resolveAggregatedCardQuota(card, {
      m1: makeQuota("m1", "stale", "缓存旧值"),
      m2: makeQuota("m2", "auth_error", "HTTP 401：密钥已失效"),
    });
    assert.equal(staleVsAuth?.status, "auth_error");
    assert.equal(staleVsAuth?.accountId, "m2");
    assert.equal(staleVsAuth?.message, "HTTP 401：密钥已失效");

    // 保持 ok/stale 优先于非鉴权阻断态
    assert.equal(
      resolveAggregatedCardQuota(card, {
        m1: makeQuota("m1", "unsupported"),
        m2: makeQuota("m2", "ok"),
      })?.status,
      "ok",
    );
    assert.equal(
      resolveAggregatedCardQuota(card, {
        m1: makeQuota("m1", "local_auth_required"),
        m2: makeQuota("m2", "stale"),
      })?.status,
      "stale",
    );
    assert.equal(resolveAggregatedCardQuota(card, {}), undefined);
  });
});

describe("批次 2 · 聚合编辑兄弟通道同步回归", () => {
  it("targetChanged=true 时严禁向旧目标兄弟通道写 apiKey/label", () => {
    const sibling = makeAccount({
      accountId: "sib-1",
      label: "Relay Old",
      protocol: "anthropic_messages",
      baseUrl: "https://old.example.com/anthropic",
    });
    const payloads = buildSiblingSyncPayloads({
      siblingIds: [sibling.accountId],
      latestAccounts: [sibling],
      targetChanged: true,
      nextLabel: "Relay New",
      nextApiKey: "sk-new-secret-value",
    });
    assert.deepEqual(payloads, []);
  });

  it("未换目标时仅从最新 accounts 读取兄弟现状，保留并发修改的 disabled/models 并跳过已删除兄弟", () => {
    const latestSibling = makeAccount({
      accountId: "sib-live",
      label: "Kimi Old",
      protocol: "anthropic_messages",
      baseUrl: "https://api.kimi.ai/coding",
      disabled: true,
      state: "disabled",
      models: ["k3.2-flash", "k3.2-pro"],
      modelMetadata: [{ id: "k3.2-flash", maxInputTokens: 262144 }],
    });
    const payloads = buildSiblingSyncPayloads({
      siblingIds: ["sib-live", "sib-deleted"],
      latestAccounts: [latestSibling],
      targetChanged: false,
      nextLabel: "Kimi Renamed",
      nextApiKey: "sk-rotated-key",
    });
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0]!.accountId, "sib-live");
    assert.equal(payloads[0]!.label, "Kimi Renamed");
    assert.equal(payloads[0]!.apiKey, "sk-rotated-key");
    assert.equal(payloads[0]!.disabled, true);
    assert.deepEqual(payloads[0]!.models, ["k3.2-flash", "k3.2-pro"]);
    assert.deepEqual(payloads[0]!.modelMetadata, [{ id: "k3.2-flash", maxInputTokens: 262144 }]);
    assert.equal(payloads[0]!.baseUrl, "https://api.kimi.ai/coding");
    assert.equal(payloads[0]!.protocol, "anthropic_messages");
  });
});

describe("批次 2 · 聚合删号部分失败重试与筛选态完整主卡回归", () => {
  it("删号 [m1, m2] 若 m2 首败次成：首轮返回剩余 [m2]，重试跳过 m1 成功收口", async () => {
    const m1 = makeAccount({ accountId: "m1", label: "Kimi", protocol: "openai_chat" });
    const m2 = makeAccount({ accountId: "m2", label: "Kimi", protocol: "anthropic_messages" });
    const firstCalls: string[] = [];
    const deletedCallbackIds: string[] = [];

    const firstOutcome = await deleteAggregatedCardMembers(
      [m1, m2],
      async (accountId) => {
        firstCalls.push(accountId);
        if (accountId === "m2") {
          return { ok: false, code: "IO_ERROR", message: "磁盘忙" };
        }
        return { ok: true };
      },
      (id) => deletedCallbackIds.push(id),
    );
    assert.deepEqual(firstCalls, ["m1", "m2"]);
    assert.deepEqual(firstOutcome.deletedIds, ["m1"]);
    assert.deepEqual(deletedCallbackIds, ["m1"]);
    assert.deepEqual(
      firstOutcome.remainingMembers.map((m) => m.accountId),
      ["m2"],
    );
    assert.equal(firstOutcome.errors.length, 1);

    // 模拟重试：仅传入 remainingMembers，且不再请求 m1（避免 ACCOUNT_NOT_FOUND 死锁）
    const retryCalls: string[] = [];
    const retryOutcome = await deleteAggregatedCardMembers(
      firstOutcome.remainingMembers,
      async (accountId) => {
        retryCalls.push(accountId);
        if (accountId === "m1") {
          return { ok: false, code: "ACCOUNT_NOT_FOUND", message: "不应重试已删账号" };
        }
        return { ok: true };
      },
    );
    assert.deepEqual(retryCalls, ["m2"]);
    assert.deepEqual(retryOutcome.deletedIds, ["m2"]);
    assert.deepEqual(retryOutcome.remainingMembers, []);
    assert.deepEqual(retryOutcome.errors, []);

    // 异常抛错也应保留失败成员而不丢失已删记录
    const throwOutcome = await deleteAggregatedCardMembers([m1, m2], async (accountId) => {
      if (accountId === "m2") throw new Error("network down");
      return { ok: true };
    });
    assert.deepEqual(throwOutcome.deletedIds, ["m1"]);
    assert.deepEqual(
      throwOutcome.remainingMembers.map((m) => m.accountId),
      ["m2"],
    );
    assert.match(throwOutcome.errors[0]!, /network down/);
  });

  it("筛选态先聚合再过滤：单成员命中仍保留完整 card.members", () => {
    const m1 = makeAccount({
      accountId: "kimi-chat",
      label: "Kimi Code",
      protocol: "openai_chat",
      baseUrl: "https://api.kimi.ai/coding/v1",
      maskedSecret: "sk-***9bW",
      state: "active",
    });
    const m2 = makeAccount({
      accountId: "kimi-anthro",
      label: "Kimi Code",
      protocol: "anthropic_messages",
      baseUrl: "https://api.kimi.ai/coding",
      maskedSecret: "sk-***9bW",
      disabled: true,
      state: "disabled",
    });
    const other = makeAccount({
      accountId: "ds-1",
      label: "DeepSeek",
      protocol: "openai_chat",
      baseUrl: "https://api.deepseek.com/v1",
      maskedSecret: "sk-***111",
      state: "active",
    });

    const allGroups = groupAccountsByVendor([m1, m2, other]);
    const filteredGroups = filterVendorGroupsByCardPredicate(
      allGroups,
      (acct) => acct.protocol === "anthropic_messages",
    );
    assert.equal(filteredGroups.length, 1);
    assert.equal(filteredGroups[0]!.vendorKey, "kimi");
    assert.deepEqual(
      filteredGroups[0]!.aggregatedAccounts[0]!.members.map((m) => m.accountId),
      ["kimi-chat", "kimi-anthro"],
    );

    const allFlat = aggregateAccountsIntoCards([m1, m2, other]);
    const attentionCards = filterAggregatedCards(allFlat, (acct) => acct.disabled);
    assert.equal(attentionCards.length, 1);
    assert.deepEqual(
      attentionCards[0]!.members.map((m) => m.accountId),
      ["kimi-chat", "kimi-anthro"],
    );
  });
});

describe("批次 2 · 在途 forceRefresh 保护、100 分片与 AccountCard 标签守卫", () => {
  it("在途 forceRefresh 排除后台 !forceRefresh 且不推进其 seq，并发释放后恢复正常查询", () => {
    const guard = createQuotaRequestGuardState();
    const force1 = beginQuotaRequest(guard, ["a", "a", "b"], true);
    assert.deepEqual(force1.targetIds, ["a", "b"]);
    assert.equal(guard.inFlightForceRefreshCount.a, 1);
    assert.equal(guard.seqByAccount.a, force1.reqSeq);

    // 后台刷新触发 !forceRefresh：应排除在途 a、b，仅查询 c，且不推进 a/b 的 seq
    const bg = beginQuotaRequest(guard, ["a", "b", "c"], false);
    assert.deepEqual(bg.targetIds, ["c"]);
    assert.equal(guard.seqByAccount.a, force1.reqSeq);
    assert.equal(guard.seqByAccount.b, force1.reqSeq);
    assert.equal(guard.seqByAccount.c, bg.reqSeq);

    // 全在途时返回空 targetIds，且不推进全局计数器
    const prevCounter = guard.seqCounter;
    const bgSkipped = beginQuotaRequest(guard, ["a", "b"], false);
    assert.deepEqual(bgSkipped.targetIds, []);
    assert.equal(guard.seqCounter, prevCounter);

    // 晚到的旧 !forceRefresh 不得覆盖 a；在途 force1 仍可写入
    assert.equal(canApplyQuotaResult(guard, "a", 0, false), false);
    assert.equal(canApplyQuotaResult(guard, "a", force1.reqSeq, false), false);
    assert.equal(canApplyQuotaResult(guard, "a", force1.reqSeq, true), true);

    // 叠加第二个 forceRefresh：首个结束时计数减为 1，仍受保护
    const force2 = beginQuotaRequest(guard, ["a"], true);
    assert.equal(guard.inFlightForceRefreshCount.a, 2);
    assert.equal(canApplyQuotaResult(guard, "a", force1.reqSeq, true), false);
    finishQuotaRequest(guard, force1.targetIds, true);
    assert.equal(guard.inFlightForceRefreshCount.a, 1);
    assert.equal(canApplyQuotaResult(guard, "a", force2.reqSeq, true), true);

    finishQuotaRequest(guard, force2.targetIds, true);
    assert.equal(guard.inFlightForceRefreshCount.a, undefined);

    // 全部释放后后台 !forceRefresh 恢复纳入 a
    const bgAfter = beginQuotaRequest(guard, ["a"], false);
    assert.deepEqual(bgAfter.targetIds, ["a"]);
    assert.equal(canApplyQuotaResult(guard, "a", bgAfter.reqSeq, false), true);
  });

  it("105 个 accountIds 分片为 [100, 5]，非法 maxBatchSize 显式抛错", () => {
    const ids = Array.from({ length: 105 }, (_, i) => `acct-${i + 1}`);
    const batches = chunkAccountIds(ids);
    assert.equal(batches.length, 2);
    assert.equal(batches[0]!.length, 100);
    assert.equal(batches[1]!.length, 5);
    assert.equal(batches[0]![0], "acct-1");
    assert.equal(batches[1]![4], "acct-105");
    assert.deepEqual(chunkAccountIds([]), []);
    assert.throws(() => chunkAccountIds(ids, 0), /正整数/);
    assert.throws(() => chunkAccountIds(ids, -1), /正整数/);
  });

  it("AccountCard 保留精确 accessibilityLabel 与 testID，且移除无效 Pressable raw title", async () => {
    const filePath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../client/tabs/providers/AccountCard.tsx",
    );
    const content = await fs.readFile(filePath, "utf8");
    assert.equal(content.includes('accessibilityLabel="补全凭据"'), true);
    assert.equal(content.includes('const toggleActionLabel = member.disabled ? "启用" : "禁用";'), true);
    assert.equal(content.includes("pcc-account-toggle-"), true);
    assert.equal(content.includes("pcc-account-complete-cred-"), true);
    assert.equal(content.includes("webToggleTitleProp"), false);
  });
});
