import assert from "node:assert/strict"; // 使用严格断言校验 P2-B 前端纯逻辑与静态守卫
import fs from "node:fs"; // 读取 client 源码执行关键契约核对
import path from "node:path"; // 构造跨平台路径
import test from "node:test"; // 使用 Node 内置测试运行器
import type { GatewayEventView, RoutingGroupViewSchema, UpstreamAccountViewSchema } from "../../shared/rpc"; // 引入共享 RPC 视图类型
import {
  DEFAULT_MAX_GATEWAY_BODY_BYTES,
  MAX_GATEWAY_BODY_BYTES,
  MIN_GATEWAY_BODY_BYTES,
} from "../../shared/constants"; // 引入网关请求体字节边界常量
import {
  DIAGNOSTICS_GATEWAY_EVENTS_DEFAULT_LIMIT,
  classifyGatewayEventsError,
  formatGatewayErrorCodeLabel,
  formatGatewayEventTime,
  formatGatewayLatencySummary,
  formatGatewayProtocolPair,
  formatGatewayRedactionBadge,
  formatGatewayStrategyLabel,
  getGatewayHttpStatusMeta,
  paginateGatewayEvents,
} from "../../client/shell/diagnostics-helpers"; // 引入诊断抽屉网关流水辅助函数
import {
  formatGatewayBodyLimitInput,
  parseGatewayBodyLimitInput,
  validateSettingsFormDraft,
} from "../../client/shell/settings-helpers"; // 引入设置页 maxGatewayBodyBytes 解析与全量 4 字段校验辅助函数
import {
  DEFAULT_ROUTE_GROUP_MAX_ATTEMPTS,
  addModelRewriteRule,
  createEditRouteGroupDraft,
  createEmptyRouteGroupDraft,
  removeModelRewriteRule,
  summarizeGroupAdvancedConfig,
  summarizeMemberAdvancedConfig,
  updateGroupMemberAccount,
  updateGroupMemberAdvanced,
  updateModelRewriteRule,
  validateAndBuildGroupPayload,
} from "../../client/tabs/providers/providers-helpers"; // 引入路由组高级表单草稿往返与清除语义辅助函数

// 改动原因：P2-B 补充针对性单测，验证 RouteGroupModal 高级字段往返保真与显式清除语义、DiagnosticsDrawerModal 轻量网关流水中文映射与老服务端降级，以及 SettingsScreen 保留/校验 maxGatewayBodyBytes；影响范围：tests/shell/

type AccountView = typeof UpstreamAccountViewSchema["_output"];
type RoutingGroupView = typeof RoutingGroupViewSchema["_output"];

const CLIENT_ROOT = path.resolve(import.meta.dirname, "../../client");

const SAMPLE_ACCOUNTS: AccountView[] = [
  {
    accountId: "acct_primary",
    label: "主上游 OpenAI",
    protocol: "openai_chat",
    authType: "api_key",
    baseUrl: "https://api.openai.com/v1",
    pathMode: "legacy",
    credentialMode: "protocol-default",
    maskedSecret: "sk-****1111",
    disabled: false,
    state: "active",
    cooldownUntil: null,
    credentialEpoch: 1,
    models: ["gpt-4.1", "gpt-4o-mini"],
    modelMetadata: [],
  },
  {
    accountId: "acct_backup",
    label: "备用 Anthropic",
    protocol: "anthropic_messages",
    authType: "api_key",
    baseUrl: "https://api.anthropic.com",
    pathMode: "legacy",
    credentialMode: "protocol-default",
    maskedSecret: "sk-****2222",
    disabled: false,
    state: "active",
    cooldownUntil: null,
    credentialEpoch: 1,
    models: ["claude-sonnet-4-5"],
    modelMetadata: [],
  },
];

const RICH_GROUP: RoutingGroupView = {
  groupId: "grp_smart",
  name: "smart",
  modelAlias: "group/smart",
  disabled: false,
  strategy: "weighted",
  maxAttempts: 4,
  modelRewriteRules: [
    { pattern: "^gpt-4o$", replacement: "gpt-4.1" },
    { pattern: "^claude-(.*)$", replacement: "claude-sonnet-$1" },
  ],
  outboundPolicy: {
    redactionMode: "redact",
    customPatterns: ["CORP_TOKEN_[0-9]+", "INTERNAL_[A-Z]{4}"],
    systemPromptPrefix: "始终使用简洁中文作答。",
    systemPromptSuffix: "禁止输出内部密钥。",
    defaultTemperature: 0.6,
    defaultReasoningEffort: "high",
  },
  members: [
    {
      accountId: "acct_primary",
      upstreamModel: "gpt-4.1",
      weight: 3,
      rpmLimit: 60,
      tpmLimit: 120_000,
      maxConcurrency: 4,
      capabilities: { vision: true, maxContextTokens: 128_000 },
    },
    {
      accountId: "acct_backup",
      upstreamModel: "claude-sonnet-4-5",
      weight: 1,
      capabilities: { vision: false, maxContextTokens: 200_000 },
    },
  ],
};

test("P2-B/1 · RouteGroupModal 编辑已有路由组未展开高级区直接保存：完整回显并保真全部组级与成员级高级字段", () => {
  const draft = createEditRouteGroupDraft(RICH_GROUP);

  // 折叠态摘要准确反映已配置的高级字段
  const groupSummary = summarizeGroupAdvancedConfig(draft);
  assert.ok(groupSummary);
  assert.match(groupSummary, /加权分流/);
  assert.match(groupSummary, /最多尝试 4 次/);
  assert.match(groupSummary, /改写规则 2 条/);
  assert.match(groupSummary, /出站脱敏/);
  assert.match(groupSummary, /自定义正则 2 条/);
  assert.match(groupSummary, /参数覆写/);

  const member0Summary = summarizeMemberAdvancedConfig(draft.members[0]!);
  assert.ok(member0Summary);
  assert.match(member0Summary, /权重 3/);
  assert.match(member0Summary, /RPM 60/);
  assert.match(member0Summary, /TPM 120000/);
  assert.match(member0Summary, /并发 4/);

  const member1Summary = summarizeMemberAdvancedConfig(draft.members[1]!);
  assert.ok(member1Summary);
  assert.match(member1Summary, /不支持视觉/);
  assert.match(member1Summary, /上下文 200000/);

  // 用户仅改路由组显示名、未展开高级区直接保存，所有既有高级字段必须 100% 保真
  const renamedDraft = { ...draft, name: "smart-v2" };
  const built = validateAndBuildGroupPayload(renamedDraft);
  assert.equal(built.ok, true);
  if (!built.ok) return;

  assert.equal(built.payload.groupId, "grp_smart");
  assert.equal(built.payload.name, "smart-v2");
  assert.equal(built.payload.strategy, "weighted");
  assert.equal(built.payload.maxAttempts, 4);
  assert.deepEqual(built.payload.modelRewriteRules, RICH_GROUP.modelRewriteRules);
  assert.deepEqual(built.payload.outboundPolicy, RICH_GROUP.outboundPolicy);
  assert.deepEqual(built.payload.members, RICH_GROUP.members);

  // 切换成员账号时同样保留既有权重、限流与能力字段
  const accountsById = new Map(SAMPLE_ACCOUNTS.map((a) => [a.accountId, a]));
  const switched = updateGroupMemberAccount(draft.members, 0, "acct_backup", accountsById);
  assert.equal(switched[0]!.weightText, "3");
  assert.equal(switched[0]!.rpmLimitText, "60");
  assert.equal(switched[0]!.vision, true);
});

test("P2-B/2 · RouteGroupModal 清空高级字段对齐 providers/rpc.ts 清除语义，且新建默认组载荷保持精简", () => {
  // 1. 新建普通组未触碰高级区：不冗余下发空高级字段
  const fresh = {
    ...createEmptyRouteGroupDraft(SAMPLE_ACCOUNTS),
    name: "plain",
    modelAlias: "group/plain",
  };
  const freshBuilt = validateAndBuildGroupPayload(fresh);
  assert.equal(freshBuilt.ok, true);
  if (freshBuilt.ok) {
    assert.equal("strategy" in freshBuilt.payload, false);
    assert.equal("maxAttempts" in freshBuilt.payload, false);
    assert.equal("modelRewriteRules" in freshBuilt.payload, false);
    assert.equal("outboundPolicy" in freshBuilt.payload, false);
    assert.deepEqual(freshBuilt.payload.members, [
      { accountId: "acct_primary", upstreamModel: "gpt-4.1" },
    ]);
  }

  // 2. 编辑曾配置高级字段的路由组，将全部高级字段恢复默认/清空：必须按 rpc.ts 契约显式清除
  const editDraft = createEditRouteGroupDraft(RICH_GROUP);
  const clearedDraft = {
    ...editDraft,
    strategy: "priority" as const,
    maxAttemptsText: "",
    modelRewriteRules: [],
    outboundPolicy: {
      redactionMode: "off" as const,
      customPatternsText: "   \n\n  ",
      systemPromptPrefix: "",
      systemPromptSuffix: "",
      defaultTemperatureText: "",
      defaultReasoningEffort: "" as const,
    },
    members: editDraft.members.map((m, idx) =>
      updateGroupMemberAdvanced(editDraft.members, idx, {
        weightText: "",
        rpmLimitText: "",
        tpmLimitText: "",
        maxConcurrencyText: "",
        vision: undefined,
        maxContextTokensText: "",
      })[idx]!,
    ),
  };

  const clearedBuilt = validateAndBuildGroupPayload(clearedDraft);
  assert.equal(clearedBuilt.ok, true);
  if (!clearedBuilt.ok) return;

  assert.equal(clearedBuilt.payload.strategy, "priority"); // 显式覆盖旧 weighted
  assert.equal(clearedBuilt.payload.maxAttempts, DEFAULT_ROUTE_GROUP_MAX_ATTEMPTS); // 显式重置旧 4 为默认 2
  assert.deepEqual(clearedBuilt.payload.modelRewriteRules, []); // 显式空数组触发服务端清空
  assert.deepEqual(clearedBuilt.payload.outboundPolicy, {}); // 显式空对象触发服务端清空
  assert.deepEqual(clearedBuilt.payload.members, [
    { accountId: "acct_primary", upstreamModel: "gpt-4.1" },
    { accountId: "acct_backup", upstreamModel: "claude-sonnet-4-5" },
  ]);
});

test("P2-B/3 · RouteGroupModal 高级字段校验与规则行增删、customPatterns 空行过滤", () => {
  const base = {
    ...createEmptyRouteGroupDraft(SAMPLE_ACCOUNTS),
    name: "checked",
    modelAlias: "group/checked",
  };

  // 非法 maxAttempts（0 / 11 / 小数）
  for (const bad of ["0", "11", "2.5", "abc"]) {
    const res = validateAndBuildGroupPayload({ ...base, maxAttemptsText: bad });
    assert.equal(res.ok, false, `非法 maxAttempts=${bad} 应拒绝`);
  }

  // 非法成员权重与限流
  for (const patch of [
    { weightText: "0" },
    { weightText: "101" },
    { rpmLimitText: "0" },
    { tpmLimitText: "-10" },
    { maxConcurrencyText: "1.5" },
    { maxContextTokensText: "abc" },
  ]) {
    const res = validateAndBuildGroupPayload({
      ...base,
      members: updateGroupMemberAdvanced(base.members, 0, patch),
    });
    assert.equal(res.ok, false, `非法成员参数 ${JSON.stringify(patch)} 应拒绝`);
  }

  // 非法温度
  for (const badTemp of ["-0.1", "2.1", "NaN", "warm"]) {
    const res = validateAndBuildGroupPayload({
      ...base,
      outboundPolicy: { ...base.outboundPolicy!, defaultTemperatureText: badTemp },
    });
    assert.equal(res.ok, false, `非法温度 ${badTemp} 应拒绝`);
  }

  // 规则行增删与空 pattern 拦截
  let rules = addModelRewriteRule([]);
  assert.equal(rules.length, 1);
  assert.equal(validateAndBuildGroupPayload({ ...base, modelRewriteRules: rules }).ok, false);
  rules = updateModelRewriteRule(rules, 0, { pattern: "^foo-(.*)$", replacement: "bar-$1" });
  rules = addModelRewriteRule(rules);
  rules = removeModelRewriteRule(rules, 1);
  assert.deepEqual(rules, [{ pattern: "^foo-(.*)$", replacement: "bar-$1" }]);

  // customPatterns 空行过滤且保留有效规则
  const okBuilt = validateAndBuildGroupPayload({
    ...base,
    modelRewriteRules: rules,
    outboundPolicy: {
      ...base.outboundPolicy!,
      redactionMode: "block",
      customPatternsText: "\n  SECRET_[0-9]+ \n\n  TOKEN_[a-f]+  \n",
      defaultTemperatureText: "0",
      defaultReasoningEffort: "xhigh",
    },
  });
  assert.equal(okBuilt.ok, true);
  if (okBuilt.ok) {
    assert.deepEqual(okBuilt.payload.outboundPolicy?.customPatterns, ["SECRET_[0-9]+", "TOKEN_[a-f]+"]);
    assert.equal(okBuilt.payload.outboundPolicy?.redactionMode, "block");
    assert.equal(okBuilt.payload.outboundPolicy?.defaultTemperature, 0);
    assert.equal(okBuilt.payload.outboundPolicy?.defaultReasoningEffort, "xhigh");
  }
});

test("P2-B/4 · DiagnosticsDrawerModal 轻量网关流水中文映射、分页与老服务端缺接口优雅降级", () => {
  // 1. 协议入→出映射
  assert.equal(
    formatGatewayProtocolPair("anthropic_messages", "openai_chat"),
    "Anthropic → OpenAI Chat",
  );
  assert.equal(
    formatGatewayProtocolPair("anthropic_count_tokens", "local_fallback"),
    "Token 计数 → 本地估算回退",
  );
  assert.equal(formatGatewayProtocolPair("openai_embeddings"), "Embeddings");

  // 2. 策略与状态码徽标映射
  assert.equal(formatGatewayStrategyLabel("lowest_latency"), "最低延迟");
  assert.equal(formatGatewayStrategyLabel("weighted"), "加权分流");
  assert.equal(formatGatewayStrategyLabel(undefined), null);

  assert.deepEqual(getGatewayHttpStatusMeta(200), { label: "HTTP 200", tone: "success" });
  assert.deepEqual(getGatewayHttpStatusMeta(429), { label: "HTTP 429", tone: "warning" });
  assert.deepEqual(getGatewayHttpStatusMeta(503), { label: "HTTP 503", tone: "danger" });
  assert.deepEqual(getGatewayHttpStatusMeta(0), { label: "连接异常", tone: "danger" });

  // 3. 脱敏动作与错误码映射
  assert.equal(formatGatewayRedactionBadge("off", 0), null);
  assert.equal(formatGatewayRedactionBadge("block", 0), null); // P1-3 防御门禁：0 命中绝不误显红标
  assert.equal(formatGatewayRedactionBadge("redact", 0), null); // P1-3 防御门禁：0 命中绝不误显黄标
  assert.equal(formatGatewayRedactionBadge("block", undefined), null);
  assert.deepEqual(formatGatewayRedactionBadge("redact", 2), { label: "已脱敏 2 处", tone: "warning" });
  assert.deepEqual(formatGatewayRedactionBadge("block", 1), { label: "脱敏拦截 1 处", tone: "danger" });
  assert.match(formatGatewayErrorCodeLabel("OUTBOUND_REDACTION_BLOCKED") ?? "", /出站脱敏拦截/);
  assert.match(formatGatewayErrorCodeLabel("RATE_LIMITED") ?? "", /触发本地限流/);
  assert.match(formatGatewayErrorCodeLabel("CAPABILITY_UNSUPPORTED") ?? "", /成员能力不匹配/);
  assert.match(formatGatewayErrorCodeLabel("CLIENT_ABORTED") ?? "", /客户端主动取消/);
  assert.equal(formatGatewayErrorCodeLabel("CUSTOM_ERR"), "CUSTOM_ERR");

  // 4. 耗时与时间格式化
  assert.equal(formatGatewayLatencySummary(450.4, 120.2), "TTFT 120ms · 总耗时 450ms");
  assert.equal(formatGatewayLatencySummary(88), "总耗时 88ms");
  assert.match(formatGatewayEventTime("2026-12-20T12:34:56.000Z"), /^\d{2}:\d{2}:\d{2}$/);
  assert.equal(formatGatewayEventTime("not-a-date"), "not-a-date");

  // 5. 分页折叠（默认 20 条，支持展开全部 100 条）
  assert.equal(DIAGNOSTICS_GATEWAY_EVENTS_DEFAULT_LIMIT, 20);
  const events: GatewayEventView[] = Array.from({ length: 35 }, (_, idx) => ({
    id: `ev-${idx + 1}`,
    timestamp: "2026-12-20T12:00:00.000Z",
    path: "/v1/chat/completions",
    inboundProtocol: "openai_chat",
    outboundProtocol: "anthropic_messages",
    groupId: "grp_smart",
    model: "group/smart",
    accountId: "acct_primary",
    strategy: "weighted",
    attempts: 2,
    failoverCount: 1,
    statusCode: 200,
    ttftMs: 110,
    durationMs: 320,
    redactionAction: "redact",
    redactionHits: 1,
  }));
  const collapsed = paginateGatewayEvents(events, false);
  assert.equal(collapsed.totalCount, 35);
  assert.equal(collapsed.visibleEvents.length, 20);
  assert.equal(collapsed.hiddenCount, 15);
  assert.equal(collapsed.canToggleExpand, true);

  const expanded = paginateGatewayEvents(events, true);
  assert.equal(expanded.visibleEvents.length, 35);
  assert.equal(expanded.hiddenCount, 0);

  // 6. 老服务端缺少 pcc.providers.gateway_events 接口时优雅降级不崩溃
  const missingRpc = classifyGatewayEventsError(new Error("METHOD_NOT_FOUND: pcc.providers.gateway_events"));
  assert.equal(missingRpc.unsupported, true);
  assert.equal(missingRpc.tone, "muted");
  assert.match(missingRpc.message, /自动降级/);

  const networkErr = classifyGatewayEventsError(new Error("ECONNRESET"));
  assert.equal(networkErr.unsupported, false);
  assert.equal(networkErr.tone, "warning");
  assert.match(networkErr.message, /ECONNRESET/);
});

test("P2-B/5 · SettingsScreen 格式化、校验并完整保留 maxGatewayBodyBytes（64KB..64MB，绝不静默重置 16MB）", () => {
  // 1. 字节往返格式化
  assert.equal(formatGatewayBodyLimitInput(DEFAULT_MAX_GATEWAY_BODY_BYTES), "16MB");
  assert.equal(formatGatewayBodyLimitInput(MIN_GATEWAY_BODY_BYTES), "64KB");
  assert.equal(formatGatewayBodyLimitInput(MAX_GATEWAY_BODY_BYTES), "64MB");
  assert.equal(formatGatewayBodyLimitInput(65_537), "65537B");

  // 2. 输入解析正例（MB / KB / B / 裸 MB / 留空恢复默认 16MB）
  const blankRes = parseGatewayBodyLimitInput("   ");
  assert.equal(blankRes.ok, true);
  if (blankRes.ok) {
    assert.equal(blankRes.bytes, DEFAULT_MAX_GATEWAY_BODY_BYTES);
    assert.equal(blankRes.wasBlank, true);
  }

  for (const [raw, expected] of [
    ["64KB", 64 * 1024],
    ["512 kb", 512 * 1024],
    ["1.5MB", 1.5 * 1024 * 1024],
    ["32", 32 * 1024 * 1024],
    ["64MB", 64 * 1024 * 1024],
    ["65536B", 65_536],
  ] as const) {
    const parsed = parseGatewayBodyLimitInput(raw);
    assert.equal(parsed.ok, true, `合法输入 ${raw} 应通过`);
    if (parsed.ok) {
      assert.equal(parsed.bytes, expected);
    }
  }

  // 3. 输入解析负例（越界 / 负数 / 非法单位 / 非整数 B）
  for (const bad of ["32KB", "65535B", "65MB", "100", "0", "-4MB", "1.5B", "abc", "16GB"]) {
    const parsed = parseGatewayBodyLimitInput(bad);
    assert.equal(parsed.ok, false, `非法输入 ${bad} 必须拒绝`);
  }

  // 4. 修改端口并保存时完整提交自定义 maxGatewayBodyBytes=32MB，绝不静默重置为 16MB
  const validSave = validateSettingsFormDraft({
    portDraft: "3500",
    retentionDraft: "30",
    syncPolicyDraft: "auto_after_rotate",
    bodyLimitDraft: "32MB",
  });
  assert.equal(validSave.ok, true);
  if (validSave.ok) {
    assert.equal(validSave.value.port, 3500);
    assert.equal(validSave.value.snapshotRetention, 30);
    assert.equal(validSave.value.syncPolicy, "auto_after_rotate");
    assert.equal(validSave.value.maxGatewayBodyBytes, 32 * 1024 * 1024);
  }

  // 5. 仅 bodyLimit 非法时聚焦 bodyLimit 并阻断提交
  const invalidBody = validateSettingsFormDraft({
    portDraft: "3460",
    retentionDraft: "20",
    syncPolicyDraft: "manual",
    bodyLimitDraft: "128MB",
  });
  assert.equal(invalidBody.ok, false);
  if (!invalidBody.ok) {
    assert.equal(invalidBody.portError, null);
    assert.equal(invalidBody.retentionError, null);
    assert.ok(invalidBody.bodyLimitError);
    assert.equal(invalidBody.firstInvalidField, "bodyLimit");
  }
});

test("P2-B/6 · 前端源码契约守卫（折叠默认关、诊断零账本统计、Settings 全量保存 4 字段）", () => {
  const modalSrc = fs.readFileSync(path.join(CLIENT_ROOT, "tabs/providers/RouteGroupModal.tsx"), "utf8");
  assert.match(modalSrc, /useState\(false\).*默认折叠/);
  assert.ok(modalSrc.includes("pcc-group-advanced-toggle"));
  assert.ok(modalSrc.includes("pcc-group-member-advanced-toggle-"));
  assert.ok(modalSrc.includes("pcc-group-redaction-mode-"));

  const diagSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/DiagnosticsDrawerModal.tsx"), "utf8");
  assert.ok(diagSrc.includes("providersGatewayEventsRpc"));
  assert.ok(diagSrc.includes("pcc-diag-gateway-events-section"));
  assert.ok(diagSrc.includes("pcc-diag-gateway-events-refresh-btn"));
  assert.equal(/totalTokens|promptTokens|costUsd|账本统计.*\$/.test(diagSrc), false, "诊断抽屉严禁新增 Token/费用账本统计");

  const settingsSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/SettingsScreen.tsx"), "utf8");
  assert.ok(settingsSrc.includes("pcc-settings-body-limit-input"));
  assert.ok(settingsSrc.includes("validateSettingsFormDraft"));
  assert.ok(settingsSrc.includes("maxGatewayBodyBytes"));
});
