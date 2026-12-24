import assert from "node:assert/strict"; // 严格断言校验 6+1 工具接管主从页正负例与契约守卫
import fs from "node:fs"; // 读取源码进行零静态 hex、零裸 TextInput 与真实契约守卫
import path from "node:path"; // 跨平台路径拼接
import test from "node:test"; // Node 原生测试框架
import { parse as parseYaml } from "yaml";
import { createTestSandbox } from "../core/helpers/sandbox";
import { TakeoverSettingsSchema, type TakeoverSettings, type PreviewTakeoverResult } from "../../shared/types"; // 引入后端冻结共享 Zod 契约校验前端补丁
import {
  buildTakeoverSubmitPayload,
  createInitialTakeoverModalState,
  filterTakeoverSettingsByDimensions,
  takeoverModalReducer,
} from "../../client/shell/takeover-preview-state"; // 引入接管预览状态机与维度裁剪函数
import {
  AGY_LAUNCHER_COMMAND,
  TAKEOVER_TOOL_SPECS,
  buildAgyLauncherCommand,
  buildTakeoverModelCatalog,
  buildTakeoverSettingsPatch,
  computeEffortIntersection,
  computeTakeoverDraftChanges,
  extractCommittedDraft,
  filterAuthorizedMcpIds,
  filterModelCatalog,
  getDraftScopeKey,
  listHermesProfileNames,
  reconcileEffortOnModelPick,
  resolveDefaultPreviewDimensions,
  resolveHermesEligibleMcpServers,
  resolveRealTakeoverStatusBadge,
  type ExtendedTargetInspection,
  type McpEndpointView,
  type McpServerView,
  type RoutingGroupView,
  type TakeoverDraft,
  type UpstreamAccountView,
} from "../../client/tabs/takeover/takeover-settings"; // 引入 6+1 工具接管核心纯逻辑与 Hermes MCP 授权筛选

// 改动原因：为六个 Agent 工具接管主从配置页补充精确正负例单测与静态守卫；影响范围：tests/shell/

const CLIENT_ROOT = path.resolve(import.meta.dirname, "../../client");

function makeAccount(
  overrides: Partial<UpstreamAccountView> & { accountId: string; label: string },
): UpstreamAccountView {
  return {
    protocol: "openai_responses",
    authType: "api_key",
    baseUrl: "https://api.example.test/v1",
    pathMode: "legacy",
    credentialMode: "protocol-default",
    maskedSecret: "sk-***001",
    disabled: false,
    state: "active",
    cooldownUntil: null,
    credentialEpoch: 1,
    models: [],
    modelMetadata: [],
    ...overrides,
  };
}

function makeGroup(
  overrides: Partial<RoutingGroupView> & { groupId: string; name: string; modelAlias: string },
): RoutingGroupView {
  return {
    disabled: false,
    members: [],
    ...overrides,
  };
}

function makeExtTarget(
  overrides: Partial<ExtendedTargetInspection> & { targetId: ExtendedTargetInspection["targetId"] },
): ExtendedTargetInspection {
  return {
    displayName: overrides.targetId,
    status: "Unmanaged",
    activePort: 3460,
    gatewayTokenEpoch: 1,
    applicableDimensions: ["providers", "mcp"],
    dimensionStatuses: { providers: "unmanaged", mcp: "unmanaged" },
    files: [{ path: `/Users/demo/.${overrides.targetId}/config.json`, existed: true, sha256: "abc" }],
    effectiveConfigFingerprint: "fp-1",
    magpieRefs: [],
    parseErrors: [],
    notes: [],
    ...overrides,
  };
}

test("PCC6-FE/1 · 模型目录正负例：跨协议聚合账号同 ID 仅显示一次、禁孤立元数据、无协议标签、区分未知与无档位", () => {
  const accounts: UpstreamAccountView[] = [
    makeAccount({
      accountId: "acc-main-openai",
      label: "Main Org",
      protocol: "openai_responses",
      baseUrl: "https://api.example.test/v1",
      maskedSecret: "sk-***001",
      models: ["gpt-5.4-codex", "gpt-5.4-codex", "plain-no-effort", "mystery-model", "conflict-effort-model"],
      modelMetadata: [
        {
          id: "gpt-5.4-codex",
          contextWindow: 400_000,
          capabilities: { reasoning: true, reasoningEfforts: ["low", "high"] },
        },
        {
          id: "plain-no-effort",
          capabilities: { reasoning: false, reasoningEfforts: [] }, // 明确无档位
        },
        {
          id: "orphan-meta-only", // 仅存在于元数据但未在 models 中声明 -> 严禁列出
          contextWindow: 128_000,
          capabilities: { reasoning: true, reasoningEfforts: ["high"] },
        },
      ],
      resolvedModelMetadata: [
        {
          id: "gpt-5.4-codex",
          contextWindow: 400_000,
          maxOutputTokens: 128_000,
          capabilities: { reasoning: true, imageInput: true, toolCalling: true, reasoningEfforts: ["low", "medium", "high", "xhigh"] },
        },
        {
          id: "plain-no-effort",
          capabilities: { reasoning: false, reasoningEfforts: [] }, // 真实后端 resolvedModelMetadata 完整继承 modelMetadata 并补全目录项
        },
        {
          id: "mystery-model",
          capabilities: { toolCalling: true }, // reasoningEfforts 缺省 -> 严格未知
        },
        {
          id: "conflict-effort-model",
          capabilities: { reasoning: true, reasoningEfforts: ["low", "medium"] },
        },
        {
          id: "orphan-resolved-only", // 仅存在于 resolvedModelMetadata 但未在 models 声明 -> 严禁列出
          capabilities: { reasoning: true, reasoningEfforts: ["low"] },
        },
      ],
    }),
    // 同聚合账号（相同 label + 归一化 baseUrl + authType + maskedSecret）的另一协议通道，含重复模型 ID
    makeAccount({
      accountId: "acc-main-anthropic",
      label: "Main Org",
      protocol: "anthropic_messages",
      baseUrl: "https://api.example.test/anthropic",
      maskedSecret: "sk-***001",
      models: ["gpt-5.4-codex", "conflict-effort-model", "claude-only-channel"],
      modelMetadata: [{ id: "gpt-5.4-codex", capabilities: { reasoningEfforts: ["medium", "high"] } }],
      resolvedModelMetadata: [
        {
          id: "gpt-5.4-codex",
          contextWindow: 400_000,
          maxOutputTokens: 128_000,
          capabilities: { reasoning: true, imageInput: true, toolCalling: true, reasoningEfforts: ["low", "medium", "high", "xhigh"] },
        },
        {
          id: "conflict-effort-model",
          capabilities: { reasoning: true, reasoningEfforts: ["high", "max"] }, // 与上一通道 [low, medium] 无交集 -> 保守回落未知(undefined)
        },
      ],
    }),
    makeAccount({
      accountId: "acc-disabled",
      label: "Disabled Org",
      disabled: true,
      models: ["should-not-appear"],
    }),
  ];

  const groups: RoutingGroupView[] = [
    makeGroup({
      groupId: "grp-known",
      name: "编码主力组",
      modelAlias: "route/coding",
      members: [{ accountId: "acc-main-openai", upstreamModel: "gpt-5.4-codex" }],
    }),
    makeGroup({
      groupId: "grp-mixed",
      name: "混合未知组",
      modelAlias: "route/mixed",
      members: [
        { accountId: "acc-main-openai", upstreamModel: "gpt-5.4-codex" },
        { accountId: "acc-main-openai", upstreamModel: "mystery-model" },
      ],
    }),
    makeGroup({
      groupId: "grp-disabled",
      name: "已停用组",
      modelAlias: "route/disabled",
      disabled: true,
      members: [{ accountId: "acc-main-openai", upstreamModel: "gpt-5.4-codex" }],
    }),
  ];

  const catalog = buildTakeoverModelCatalog(accounts, groups);

  // 同聚合账号跨协议重复 ID 严格合并去重只出现 1 次
  const codexMatches = catalog.filter((m) => m.sourceType === "account" && m.id === "gpt-5.4-codex");
  assert.equal(codexMatches.length, 1);
  assert.deepEqual(codexMatches[0]?.reasoningEfforts, ["high"]);
  // 另一通道独有模型仍保留在同一聚合账号分组下
  const claudeOnlyMatches = catalog.filter((m) => m.sourceType === "account" && m.id === "claude-only-channel");
  assert.equal(claudeOnlyMatches.length, 1);
  assert.equal(claudeOnlyMatches[0]?.groupKey, codexMatches[0]?.groupKey);
  // 仅展示层声明的档位不能用于写入
  const conflictOpt = catalog.find((m) => m.sourceType === "account" && m.id === "conflict-effort-model");
  assert.equal(conflictOpt?.reasoningEfforts, undefined);
  // 严禁列出仅有 modelMetadata / resolvedModelMetadata 但未在 account.models 声明的模型
  assert.equal(catalog.some((m) => m.id === "orphan-meta-only"), false);
  assert.equal(catalog.some((m) => m.id === "orphan-resolved-only"), false);
  // 契约：模型条目不包含任何协议标签字段
  assert.equal("protocol" in codexMatches[0]!, false);
  assert.equal("protocolLabel" in codexMatches[0]!, false);

  // 停用账号与停用路由组严格排除
  assert.equal(catalog.some((m) => m.id === "should-not-appear"), false);
  assert.equal(catalog.some((m) => m.id === "route/disabled"), false);

  // 明确无档位 vs 未知档位严格区分
  const plainOpt = catalog.find((m) => m.id === "plain-no-effort");
  const mysteryOpt = catalog.find((m) => m.id === "mystery-model");
  assert.deepEqual(plainOpt?.reasoningEfforts, []);
  assert.equal(mysteryOpt?.reasoningEfforts, undefined);

  // 路由组：全成员声明时取交集，任一成员未知时保持 undefined（绝不猜测）
  const knownGrp = catalog.find((m) => m.id === "route/coding");
  const mixedGrp = catalog.find((m) => m.id === "route/mixed");
  assert.deepEqual(knownGrp?.reasoningEfforts, ["low", "high"]);
  assert.equal(mixedGrp?.reasoningEfforts, undefined);

  // 搜索与能力胶囊过滤
  assert.deepEqual(
    filterModelCatalog(catalog, "", "unknown").map((m) => m.id),
    ["route/mixed", "mystery-model", "conflict-effort-model", "claude-only-channel"],
  );
  assert.deepEqual(
    filterModelCatalog(catalog, "codex", "vision").map((m) => m.id),
    ["gpt-5.4-codex"],
  );
});

test("PCC6-FE/2 · 推理档位交集正负例：Hermes 无 max、显式区分无档位/未知/无交集、切换未知模型不伪造写入", () => {
  // Hermes 原生 6 档（无 max）与含 max 模型取交集 -> 排除 max
  const hermesInter = computeEffortIntersection("hermes", {
    reasoningEfforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  });
  assert.equal(hermesInter.kind, "available");
  assert.deepEqual(hermesInter.levels, ["none", "minimal", "low", "medium", "high", "xhigh"]);
  assert.equal(hermesInter.levels.includes("max"), false);

  // 明确无档位（[]）
  const noneInter = computeEffortIntersection("codex", { reasoningEfforts: [] });
  assert.equal(noneInter.kind, "none_supported");
  assert.deepEqual(noneInter.levels, []);

  // 未知档位（undefined 或模型不在目录）
  assert.equal(computeEffortIntersection("codex", { reasoningEfforts: undefined }).kind, "unknown");
  assert.equal(computeEffortIntersection("codex", null).kind, "unknown");

  // 客户端与模型无交集（如 claude 仅支持 low/medium/high/max，模型仅支持 none/minimal）
  const noOverlap = computeEffortIntersection("claude", { reasoningEfforts: ["none", "minimal"] });
  assert.equal(noOverlap.kind, "no_intersection");

  // 切换至未知模型时绝不推断新档位，保持基线值避免产生伪变更
  const kept = reconcileEffortOnModelPick(
    "codex",
    {
      key: "a:1:u",
      id: "u",
      groupKey: "a:1",
      groupLabel: "A",
      sourceType: "account",
      sourceId: "1",
      sourceLabel: "A",
      caps: [],
      reasoningEfforts: undefined,
    },
    "xhigh",
    "high",
  );
  assert.equal(kept, "high");

  // 切换至明确无档位模型且原基线有旧档位 -> 显式空串 "" 清除
  const cleared = reconcileEffortOnModelPick(
    "codex",
    {
      key: "a:1:p",
      id: "p",
      groupKey: "a:1",
      groupLabel: "A",
      sourceType: "account",
      sourceId: "1",
      sourceLabel: "A",
      caps: [],
      reasoningEfforts: [],
    },
    "high",
    "high",
  );
  assert.equal(cleared, "");
});

test("PCC6-FE/3 · 角色键契约、草稿作用域隔离、仅传变更字段+必要作用域、Hermes MCP 独立应用与 AGY 命令", () => {
  // 1. 严格校验六个工具角色键与共同接口约定一致
  assert.deepEqual(TAKEOVER_TOOL_SPECS.codex.roles.map((r) => r.key), ["subagent", "compact"]);
  assert.deepEqual(TAKEOVER_TOOL_SPECS.agy.roles.map((r) => r.key), ["subagent", "vision"]);
  assert.deepEqual(TAKEOVER_TOOL_SPECS.pi.roles.map((r) => r.key), ["submodel"]);
  assert.deepEqual(TAKEOVER_TOOL_SPECS.opencode.roles.map((r) => r.key), ["small"]);
  assert.deepEqual(TAKEOVER_TOOL_SPECS.claude.roles.map((r) => r.key), ["opus", "sonnet", "haiku", "fable", "subagent"]);
  assert.deepEqual(TAKEOVER_TOOL_SPECS.hermes.roles.map((r) => r.key), ["vision", "compact", "summary", "subagent"]);

  // 1b. 严格校验无原生支持角色与独立 effort 边界（绝不给保存假象）
  const codexCompactSpec = TAKEOVER_TOOL_SPECS.codex.roles.find((r) => r.key === "compact");
  assert.equal(codexCompactSpec?.nativeSupported, false);
  const piSubmodelSpec = TAKEOVER_TOOL_SPECS.pi.roles.find((r) => r.key === "submodel");
  assert.equal(piSubmodelSpec?.nativeSupported, false);
  const opencodeSmallSpec = TAKEOVER_TOOL_SPECS.opencode.roles.find((r) => r.key === "small");
  assert.equal(opencodeSmallSpec?.nativeSupported, true);
  assert.equal(opencodeSmallSpec?.supportsEffort, false);
  for (const seriesKey of ["opus", "sonnet", "haiku", "fable"]) {
    const s = TAKEOVER_TOOL_SPECS.claude.roles.find((r) => r.key === seriesKey);
    assert.equal(s?.nativeSupported, true);
    assert.equal(s?.supportsEffort, false, `Claude ${seriesKey} 原生不支持独立 effort`);
  }
  const claudeSubagentSpec = TAKEOVER_TOOL_SPECS.claude.roles.find((r) => r.key === "subagent");
  assert.equal(claudeSubagentSpec?.nativeSupported, true);
  assert.equal(claudeSubagentSpec?.supportsEffort, true);

  // 即使被强塞无原生支持角色或无独立 effort 角色的 effort，均不计入差异、不产出提交补丁
  const codexForceCompact = buildTakeoverSettingsPatch(
    "codex",
    { primaryModel: "gpt-5.4", roles: {} },
    { primaryModel: "gpt-5.4", roles: { compact: { model: "gpt-5-mini", effort: "low" } } },
    ["providers"],
  );
  assert.equal(codexForceCompact, undefined);
  assert.equal(
    computeTakeoverDraftChanges(
      "codex",
      { primaryModel: "gpt-5.4", roles: {} },
      { primaryModel: "gpt-5.4", roles: { compact: { model: "gpt-5-mini" } } },
    ).length,
    0,
  );

  const piForceSubmodel = buildTakeoverSettingsPatch(
    "pi",
    { primaryModel: "claude-sonnet-4-6", roles: {} },
    { primaryModel: "claude-sonnet-4-6", roles: { submodel: { model: "claude-haiku-4-5" } } },
    ["providers"],
  );
  assert.equal(piForceSubmodel, undefined);

  const claudeSeriesPatch = buildTakeoverSettingsPatch(
    "claude",
    { roles: { opus: { model: "claude-opus-4-6" }, subagent: { model: "claude-sonnet-4-6" } } },
    {
      roles: {
        opus: { model: "claude-opus-4-6", effort: "max" }, // 非原生独立 effort，严禁提交
        subagent: { model: "claude-sonnet-4-6", effort: "high" }, // 原生支持 CLAUDE_CODE_SUBAGENT_EFFORT
      },
    },
    ["providers"],
  );
  assert.deepEqual(claudeSeriesPatch, {
    roles: { subagent: { model: "claude-sonnet-4-6", effort: "high" } },
  });
  assert.equal(TakeoverSettingsSchema.safeParse(claudeSeriesPatch).success, true);

  const opencodeSmallEffortPatch = buildTakeoverSettingsPatch(
    "opencode",
    { roles: { small: { model: "gpt-5-mini" } } },
    { roles: { small: { model: "gpt-5-mini", effort: "low" } } }, // small 独立 effort 无原生支持，严禁提交
    ["providers"],
  );
  assert.equal(opencodeSmallEffortPatch, undefined);

  // 2. AGY 统一启动器命令校验
  assert.equal(AGY_LAUNCHER_COMMAND, 'bash "$HOME/.paseo/agy-profiles/pcc-work/agy-pcc"');
  assert.equal(buildAgyLauncherCommand(true), 'bash "$HOME/.paseo/agy-profiles/pcc-work/agy-pcc"');
  assert.equal(buildAgyLauncherCommand(undefined), 'bash "$HOME/.paseo/agy-profiles/pcc-work/agy-pcc"');
  assert.equal(buildAgyLauncherCommand(false), "agy");

  // 3. Hermes Profile 列表与草稿键隔离（切换工具/Profile 绝不串草稿）
  const hermesTarget = makeExtTarget({
    targetId: "hermes",
    displayName: "Hermes Agent",
    profiles: {
      work: { primaryModel: "qwen3-coder", primaryEffort: "medium", selectedMcpIds: ["srv-a"] },
      default: { primaryModel: "gpt-5.4-codex", primaryEffort: "high", selectedMcpIds: ["srv-a", "srv-b"] },
    },
  });
  assert.deepEqual(listHermesProfileNames(hermesTarget), ["default", "work"]);
  assert.notEqual(getDraftScopeKey("hermes", "default"), getDraftScopeKey("hermes", "work"));
  assert.notEqual(getDraftScopeKey("codex"), getDraftScopeKey("claude"));

  const defaultCommitted = extractCommittedDraft(hermesTarget, "default");
  const workCommitted = extractCommittedDraft(hermesTarget, "work");
  assert.equal(defaultCommitted.primaryModel, "gpt-5.4-codex");
  assert.equal(workCommitted.primaryModel, "qwen3-coder");

  // 4. Hermes 同时修改主模型与 MCP，单独应用 MCP（dimensions=["mcp"]）仅传 profile + 已授权 selectedMcpIds，未授权服务严禁写入
  const mcpServers: McpServerView[] = [
    {
      serverId: "srv-a",
      name: "Alpha",
      transport: "http",
      enabled: true,
      needsCredentials: false,
      status: "ready",
      configRevision: 1,
      toolCount: 2,
      dependsOnMagpie: false,
      lastError: null,
    },
    {
      serverId: "srv-c",
      name: "Charlie",
      transport: "stdio",
      enabled: true,
      needsCredentials: false,
      status: "ready",
      configRevision: 1,
      toolCount: 1,
      dependsOnMagpie: false,
      lastError: null,
    },
    {
      serverId: "srv-unassigned",
      name: "Unassigned",
      transport: "http",
      enabled: true,
      needsCredentials: false,
      status: "ready",
      configRevision: 1,
      toolCount: 3,
      dependsOnMagpie: false,
      lastError: null,
    },
    {
      serverId: "srv-missing-cred",
      name: "MissingCred",
      transport: "http",
      enabled: true,
      needsCredentials: true,
      status: "degraded",
      configRevision: 1,
      toolCount: 0,
      dependsOnMagpie: false,
      lastError: null,
    },
    {
      serverId: "srv-disabled",
      name: "Disabled",
      transport: "http",
      enabled: false,
      needsCredentials: false,
      status: "disabled",
      configRevision: 1,
      toolCount: 0,
      dependsOnMagpie: false,
      lastError: null,
    },
    {
      serverId: "srv-policy-off",
      name: "PolicyOff",
      transport: "http",
      enabled: true,
      needsCredentials: false,
      status: "ready",
      configRevision: 1,
      toolCount: 1,
      dependsOnMagpie: false,
      lastError: null,
    },
  ];
  const mcpEndpoints: McpEndpointView[] = [
    {
      agentId: "hermes",
      mode: "transparent",
      toolCount: 3,
      utf8Bytes: 1200,
      overBudget: false,
      serverPolicies: [
        { serverId: "srv-a", enabled: true, disabledTools: [] },
        { serverId: "srv-c", enabled: true, disabledTools: [] },
        { serverId: "srv-missing-cred", enabled: true, disabledTools: [] },
        { serverId: "srv-disabled", enabled: true, disabledTools: [] },
        { serverId: "srv-policy-off", enabled: false, disabledTools: [] },
      ],
    },
  ];
  const eligibility = resolveHermesEligibleMcpServers(mcpServers, mcpEndpoints);
  assert.deepEqual(eligibility.eligible.map((s) => s.serverId), ["srv-a", "srv-c"]);
  assert.equal(eligibility.unauthorizedCount, 4);
  // 未分配端点时（endpoints 无 hermes）eligible 为空，绝不可全选未授权服务
  const noHermesEp = resolveHermesEligibleMcpServers(mcpServers, []);
  assert.deepEqual(noHermesEp.eligible, []);
  assert.equal(noHermesEp.unauthorizedCount, mcpServers.length);
  assert.deepEqual(
    filterAuthorizedMcpIds(["srv-a", "srv-unassigned", "srv-missing-cred", "srv-c"], eligibility.eligibleIdSet),
    ["srv-a", "srv-c"],
  );

  const hermesDraft: TakeoverDraft = {
    ...defaultCommitted,
    primaryModel: "claude-opus-4-6",
    selectedMcpIds: ["srv-a", "srv-c", "srv-unassigned"], // 即使强塞未授权 ID，提交补丁时必须剔除
  };
  const mcpOnlyPatch = buildTakeoverSettingsPatch(
    "hermes",
    defaultCommitted,
    hermesDraft,
    ["mcp"],
    "default",
    eligibility.eligibleIdSet,
  );
  assert.deepEqual(mcpOnlyPatch, {
    profile: "default",
    selectedMcpIds: ["srv-a", "srv-c"],
  });
  assert.equal(TakeoverSettingsSchema.safeParse(mcpOnlyPatch).success, true);

  // 5. Codex 无改动时返回 undefined（零伪写入）；改主档位为空串清空 + 改 subagent 模型，不传未改动角色与非法 protocol
  const codexCommitted: TakeoverDraft = {
    primaryModel: "gpt-5.4-codex",
    primaryEffort: "high",
    roles: {
      subagent: { model: "gpt-5.4-mini", effort: "medium" },
      compact: { model: "gpt-4.1-mini" },
    },
  };
  assert.equal(buildTakeoverSettingsPatch("codex", codexCommitted, codexCommitted, ["providers", "mcp"]), undefined);

  const codexDraft: TakeoverDraft = {
    ...codexCommitted,
    primaryEffort: "", // 显式清除
    protocol: "openai_chat", // Codex 不支持独立协议，应被过滤丢弃
    roles: {
      ...codexCommitted.roles,
      subagent: { model: "o4-pro-codex", effort: "medium" }, // 仅改模型，未改 effort
    },
  };
  const codexPatch = buildTakeoverSettingsPatch("codex", codexCommitted, codexDraft, ["providers"]);
  assert.deepEqual(codexPatch, {
    primaryEffort: "",
    roles: {
      subagent: { model: "o4-pro-codex" }, // effort 未改不重传
    },
  });
  assert.equal("protocol" in codexPatch!, false);
  assert.equal("primaryModel" in codexPatch!, false);
  assert.equal("compact" in (codexPatch?.roles ?? {}), false);
  assert.equal(TakeoverSettingsSchema.safeParse(codexPatch).success, true);

  // 6. Pi / OpenCode 独立协议合法值可提交，非法值被拒绝
  const piCommitted: TakeoverDraft = { primaryModel: "claude-sonnet-4-6", protocol: "anthropic_messages", roles: {} };
  const piValidPatch = buildTakeoverSettingsPatch(
    "pi",
    piCommitted,
    { ...piCommitted, protocol: "openai_responses" },
    ["providers"],
  );
  assert.deepEqual(piValidPatch, { protocol: "openai_responses" });

  const piInvalidPatch = buildTakeoverSettingsPatch(
    "pi",
    piCommitted,
    { ...piCommitted, protocol: "gemini_native" }, // 不在共同约定 3 协议枚举内
    ["providers"],
  );
  assert.equal(piInvalidPatch, undefined);

  // 7. 差异摘要与默认维度推导
  const changes = computeTakeoverDraftChanges("hermes", defaultCommitted, {
    ...defaultCommitted,
    selectedMcpIds: ["srv-a"],
  });
  assert.equal(changes.length, 1);
  assert.equal(changes[0]?.dimension, "mcp");
  const takenOverHermes = makeExtTarget({ targetId: "hermes", status: "TakenOver" });
  assert.deepEqual(resolveDefaultPreviewDimensions(takenOverHermes, changes), ["mcp"]);
});

test("PCC6-FE/4 · 真实接管状态徽标（仅 MCP vs 全接管 vs 异常）与 TakeoverModal 状态机按维度裁剪 settings", () => {
  // AGY 仅接管 MCP -> 显示「仅 MCP」；全维度接管 -> 显示「已接管」；漂移 -> 显示「配置漂移」
  const agyMcpOnly = makeExtTarget({
    targetId: "agy",
    status: "TakenOver",
    applicableDimensions: ["mcp"],
    dimensionStatuses: { providers: "not_applicable", mcp: "taken_over" },
  });
  assert.equal(resolveRealTakeoverStatusBadge(agyMcpOnly).label, "仅 MCP");
  assert.equal(resolveRealTakeoverStatusBadge(agyMcpOnly).isMcpOnly, true);

  const codexFull = makeExtTarget({
    targetId: "codex",
    status: "TakenOver",
    dimensionStatuses: { providers: "taken_over", mcp: "taken_over" },
  });
  assert.equal(resolveRealTakeoverStatusBadge(codexFull).label, "已接管");

  const drifted = makeExtTarget({
    targetId: "pi",
    status: "Drifted",
    dimensionStatuses: { providers: "drifted", mcp: "taken_over" },
  });
  assert.equal(resolveRealTakeoverStatusBadge(drifted).label, "配置漂移");

  // TakeoverModal 状态机：维度切换实时裁剪 settings，提交载荷透传裁剪后的 settings
  let state = createInitialTakeoverModalState();
  state = takeoverModalReducer(state, {
    type: "OPEN",
    targetId: "codex",
    dimensions: ["providers", "mcp"],
    settings: {
      profile: "default",
      primaryModel: "gpt-5.4-codex",
      selectedMcpIds: ["srv-1"],
    },
    draftScopeKey: "codex",
  });
  assert.deepEqual(state.settings, {
    profile: "default",
    primaryModel: "gpt-5.4-codex",
    selectedMcpIds: ["srv-1"],
  });

  // 取消勾选 providers 后自动剥离 primaryModel，仅留 profile 与 selectedMcpIds
  state = takeoverModalReducer(state, { type: "SET_DIMENSIONS", dimensions: ["mcp"] });
  assert.deepEqual(state.settings, {
    profile: "default",
    selectedMcpIds: ["srv-1"],
  });

  // 验证 filterTakeoverSettingsByDimensions 独立行为
  assert.equal(filterTakeoverSettingsByDimensions({ primaryModel: "x" }, ["mcp"]), undefined);

  state = takeoverModalReducer(state, { type: "BEGIN_PREVIEW" });
  state = takeoverModalReducer(state, {
    type: "PREVIEW_SUCCEEDED",
    opId: state.previewOpId,
    preview: {
      ok: true,
      allowed: true,
      targetId: "codex",
      dimensions: ["mcp"],
      expectedFiles: [{ path: "/tmp/codex/config.toml", existed: true, sha256: "sha1" }],
      files: [{ path: "/tmp/codex/config.toml", existed: true, willCreate: false, redactedDiff: "@@" }],
      planFingerprint: "fp-1",
    },
  });
  const payload = buildTakeoverSubmitPayload(state, "op-settings-1");
  assert.deepEqual(payload?.settings, { profile: "default", selectedMcpIds: ["srv-1"] });
});

test("B4 · 同名模型按全部可用账号取交集，别名优先，展示补全与未知能力不参与写入", () => {
  const a = makeAccount({
    accountId: "a", label: "A", models: ["model", "alias", "inferred", "off"],
    modelMetadata: [
      { id: "model", capabilities: { reasoningEfforts: ["low", "high"] } },
      { id: "alias", capabilities: { reasoningEfforts: ["high"] } },
      { id: "off", capabilities: { reasoning: false, reasoningEfforts: ["high"] } },
    ],
    resolvedModelMetadata: [{ id: "inferred", contextWindow: 4096, capabilities: { reasoningEfforts: ["high"] } }],
  });
  const b = makeAccount({
    accountId: "b", label: "B", baseUrl: "https://gateway.invalid/v1", models: ["model"],
    modelMetadata: [{ id: "model", capabilities: { reasoningEfforts: ["low"] } }],
  });
  const group = makeGroup({ groupId: "g", name: "G", modelAlias: "alias", members: [{ accountId: "b", upstreamModel: "model" }] });
  const catalog = buildTakeoverModelCatalog([a, b, { ...b, accountId: "c", takeoverEligible: false, modelMetadata: [] }], [group]);
  assert.deepEqual(catalog.filter((row) => row.id === "model").map((row) => row.reasoningEfforts), [["low"], ["low"]]);
  assert.deepEqual(catalog.filter((row) => row.id === "alias").map((row) => row.reasoningEfforts), [["low"]]);
  assert.equal(catalog.find((row) => row.id === "inferred")?.contextTokens, 4096);
  assert.equal(catalog.find((row) => row.id === "inferred")?.reasoningEfforts, undefined);
  assert.deepEqual(catalog.find((row) => row.id === "off")?.reasoningEfforts, []);
  const disjoint = buildTakeoverModelCatalog([a, { ...b, modelMetadata: [{ id: "model", capabilities: { reasoningEfforts: ["max"] } }] }], []);
  assert.deepEqual(disjoint.filter((row) => row.id === "model").map((row) => row.reasoningEfforts), [[], []]);
  assert.deepEqual(buildTakeoverModelCatalog([{ ...b, needsCredentials: true }], [group]), []);
});

test("S6 · 六端主模型和支持独立档位的角色清除不兼容值，不改其余字段", () => {
  const [low] = buildTakeoverModelCatalog([makeAccount({
    accountId: "a", label: "A", models: ["new"],
    modelMetadata: [{ id: "new", capabilities: { reasoningEfforts: ["low"] } }],
  })], []);
  // 原生 AGY 仅在 Gemini 协议上保留可验证档位；其余五端沿用默认 openai_responses。
  const [geminiLow] = buildTakeoverModelCatalog([makeAccount({
    accountId: "g", label: "G", protocol: "gemini", models: ["new"],
    modelMetadata: [{ id: "new", capabilities: { reasoningEfforts: ["low"] } }],
  })], []);
  for (const spec of Object.values(TAKEOVER_TOOL_SPECS).filter((item) => item.id !== "paseo")) {
    const picked = spec.id === "agy" ? geminiLow : low;
    const before = { primaryModel: "old", primaryEffort: "high", roles: {} };
    const scope = spec.id === "hermes" ? { profile: "default" } : {};
    const primaryEffort = reconcileEffortOnModelPick(spec.id, picked, "high", "high", "old");
    const after = { ...before, primaryModel: picked.id, primaryEffort };
    const patch = buildTakeoverSettingsPatch(spec.id, before, after, ["providers"]);
    assert.deepEqual(filterTakeoverSettingsByDimensions(patch, ["providers"]), { ...scope, primaryModel: "new", primaryEffort: "" });
    assert.equal(reconcileEffortOnModelPick(spec.id, picked, "high", "high", picked.id), "high");
    assert.equal(reconcileEffortOnModelPick(spec.id, picked, "low", "high", "old"), "low");
    assert.equal(reconcileEffortOnModelPick(spec.id, picked, "high", undefined), undefined);
    for (const role of spec.roles.filter((r) => r.nativeSupported && r.supportsEffort)) {
      const prev = { ...before, roles: { [role.key]: { model: "old", effort: "high" } } };
      const next = { ...before, roles: { [role.key]: { model: picked.id, effort: primaryEffort } } };
      assert.deepEqual(buildTakeoverSettingsPatch(spec.id, prev, next, ["providers"]), {
        ...scope, roles: { [role.key]: { model: picked.id, effort: "" } },
      });
    }
  }
});

test("B2/B5/B6 · 跳过不可写模型，仅修改 Hermes 摘要时保留手工标题生成设置", () => {
  const base = { roles: {} };
  const forced = { roles: { subagent: { model: "a" }, vision: { model: "v" } } };
  assert.deepEqual(computeTakeoverDraftChanges("agy", base, forced), []);
  assert.equal(buildTakeoverSettingsPatch("agy", base, forced, ["providers"]), undefined);
  const model = { ...base, primaryModel: "new", primaryEffort: "high" };
  assert.deepEqual(computeTakeoverDraftChanges("paseo", base, model), []);
  assert.equal(buildTakeoverSettingsPatch("paseo", base, model, ["providers"]), undefined);
  assert.deepEqual(TAKEOVER_TOOL_SPECS.paseo.supportedEfforts, []);
  const roles = TAKEOVER_TOOL_SPECS.hermes.roles;
  assert.equal(roles.find((r) => r.label.includes("摘要"))?.configPathHint, "auxiliary.compression");
  assert.equal(roles.find((r) => r.label.includes("标题"))?.configPathHint, "auxiliary.title_generation");
  const title = { summary: { model: "manual", effort: "high" } };
  assert.deepEqual(buildTakeoverSettingsPatch("hermes", { roles: title }, {
    roles: { ...title, compact: { model: "new" } },
  }, ["providers"]), { profile: "default", roles: { compact: { model: "new" } } });
});

test("S7 · Hermes 撤权后仅在主动全不选时清除关联，空目录也能提交", () => {
  const base = { roles: {}, selectedMcpIds: ["a"] };
  for (const visible of [new Set(["b"]), new Set<string>()]) {
    assert.deepEqual(buildTakeoverSettingsPatch("hermes", base, base, ["mcp"], "work", visible), { profile: "work" });
    const cleared = { ...base, selectedMcpIds: [] };
    assert.deepEqual(buildTakeoverSettingsPatch("hermes", base, cleared, ["mcp"], "work", visible), {
      profile: "work", selectedMcpIds: [],
    });
    assert.deepEqual(buildTakeoverSettingsPatch("hermes", base, cleared, ["providers"], "work", visible), { profile: "work" });
  }
});

test("B4/S6/S7 · 沙箱真实预览、保存和重扫，Kimi 官方三档与同名中转隔离", async (t) => {
  const box = await createTestSandbox();
  t.after(() => box.cleanup());
  const runtime = box.createServer({ initialPort: 0 });
  await runtime.readyPromise;
  const ctx = runtime.ctx;
  const call = <T>(name: string, args: unknown) => box.host.invokeRpc<unknown, T>("pcc." + name, args);
  const list = async () => {
    const { accounts, groups } = await call<{ accounts: UpstreamAccountView[]; groups: RoutingGroupView[] }>("providers.list", {});
    return buildTakeoverModelCatalog(accounts, groups);
  };
  const scan = async (targetId: string) => {
    const { targets } = await call<{ targets: ExtendedTargetInspection[] }>("cli.scan", { targetId });
    return extractCommittedDraft(targets.find((target) => target.targetId === targetId)!, "work");
  };
  let seq = 0;
  const apply = async (targetId: string, settings: TakeoverSettings | undefined, dimensions = ["providers"]) => {
    box.clock.advanceBy(4000);
    const args = { targetId, settings, dimensions };
    const plan = await call<PreviewTakeoverResult>("cli.preview_takeover", args);
    assert.ok(plan.allowed, plan.allowed ? "" : plan.message);
    const result = await call<{ status: string }>("cli.takeover", {
      ...args, opId: "ui-settings-" + ++seq, expectedFiles: plan.expectedFiles, planFingerprint: plan.planFingerprint,
    });
    assert.equal(result.status, "committed");
  };
  const secretRef = "provider:fixture";
  await ctx.secrets.set(secretRef, "api_key", "synthetic-fixture-only");
  const account = {
    accountId: "A", disabled: false, credentialEpoch: 1, state: "active", cooldownUntil: null,
    label: "Kimi", baseUrl: "https://api.kimi.ai/coding", authType: "api_key", protocol: "openai_chat",
    secretRef, models: ["k3.2-flash", "old", "new"], modelMetadata: [
      { id: "old", capabilities: { reasoningEfforts: ["high"] } },
      { id: "new", capabilities: { reasoningEfforts: ["low"] } },
    ],
  };
  await ctx.config.update("providers", () => ({ accounts: [account], groups: [] }));
  const options = await list();
  const kimi = options.find((o) => o.id === "k3.2-flash")!;
  assert.deepEqual(kimi.reasoningEfforts, ["low", "high", "max"]);
  for (const primaryEffort of kimi.reasoningEfforts) {
    const plan = await call<PreviewTakeoverResult>("cli.preview_takeover", {
      targetId: "pi", dimensions: ["providers"], settings: { primaryModel: kimi.id, primaryEffort },
    });
    assert.ok(plan.allowed);
  }
  const paseo = await call<PreviewTakeoverResult>("cli.preview_takeover", { targetId: "paseo", dimensions: ["providers"] });
  assert.ok(paseo.allowed);
  await apply("pi", { primaryModel: "old", primaryEffort: "high" });
  const before = await scan("pi");
  assert.equal(before.primaryEffort, "high");
  const next = options.find((o) => o.id === "new")!;
  const primaryEffort = reconcileEffortOnModelPick("pi", next, before.primaryEffort, before.primaryEffort, before.primaryModel);
  await apply("pi", buildTakeoverSettingsPatch("pi", before, { ...before, primaryModel: next.id, primaryEffort }, ["providers"]));
  const saved = await scan("pi");
  assert.equal(saved.primaryModel, next.id);
  assert.equal(saved.primaryEffort, undefined);

  const relay = { ...account, accountId: "B", label: "Relay", baseUrl: "https://gateway.invalid/v1", models: [kimi.id], modelMetadata: [] };
  await ctx.config.update("providers", () => ({ accounts: [account, relay], groups: [] }));
  assert.deepEqual((await list()).filter((o) => o.id === kimi.id).map((o) => o.reasoningEfforts), [undefined, undefined]);
  const file = path.join(box.homeDir, ".hermes", "profiles", "work", "config.yaml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const title = { model: "manual", provider: "custom", base_url: "http://127.0.0.1:11434/v1" };
  fs.writeFileSync(file, JSON.stringify({
    model: { default: "old" }, auxiliary: { title_generation: title, compression: { model: "old", reasoning_effort: "high" } },
    mcp_servers: { manual: { command: "my-server" } },
  }));
  const original = await scan("hermes");
  assert.equal(original.roles.compact.effort, "high");
  const compact = { model: next.id, effort: reconcileEffortOnModelPick("hermes", next, "high", "high", "old") };
  await apply("hermes", buildTakeoverSettingsPatch("hermes", original, {
    ...original, roles: { ...original.roles, compact },
  }, ["providers"], "work"));
  const yaml = parseYaml(fs.readFileSync(file, "utf8"));
  assert.deepEqual(yaml.auxiliary.title_generation, title);
  assert.equal(yaml.auxiliary.compression.model, next.id);
  assert.equal(yaml.auxiliary.compression.reasoning_effort, undefined);
  const configure = (enabled: boolean) => ctx.config.update("mcp", () => ({
    servers: [{ serverId: "a", transport: "http", enabled: true, configRevision: 1 }],
    endpoints: { hermes: { servers: { a: { enabled } } } },
  }));
  await configure(true);
  await apply("hermes", { profile: "work", selectedMcpIds: ["a"] }, ["mcp"]);
  await configure(false);
  const work = await scan("hermes");
  assert.deepEqual(work.selectedMcpIds, ["a"]);
  const cleared = buildTakeoverSettingsPatch("hermes", work, { ...work, selectedMcpIds: [] }, ["mcp"], "work", new Set());
  await apply("hermes", cleared, ["mcp"]);
  assert.deepEqual((await scan("hermes")).selectedMcpIds ?? [], []);
  assert.deepEqual(parseYaml(fs.readFileSync(file, "utf8")).mcp_servers, { manual: { command: "my-server" } });
});

test("PCC6-FE/5 · 源码静态守卫：零静态 hex、零裸 RN TextInput、390px 返回栏、无模型协议标签、AGY 命令与弹窗单滚", () => {
  const files = [
    "tabs/takeover/takeover-settings.ts",
    "tabs/takeover/TakeoverModelPickerModal.tsx",
    "tabs/takeover/TakeoverDetailPanel.tsx",
    "tabs/takeover/TakeoverTab.tsx",
    "shell/TakeoverModal.tsx",
    "shell/takeover-preview-state.ts",
  ];
  const hexRe = /#[0-9a-fA-F]{3,8}\b/;
  const rawRnTextInputRe = /import\s*\{[^}]*\bTextInput\b[^}]*\}\s*from\s*["']react-native["']/;

  for (const rel of files) {
    const src = fs.readFileSync(path.join(CLIENT_ROOT, rel), "utf8");
    assert.equal(hexRe.test(src), false, `${rel} 不得包含硬编码静态 hex`);
    assert.equal(rawRnTextInputRe.test(src), false, `${rel} 不得导入裸 react-native TextInput`);
  }

  const pickerSrc = fs.readFileSync(path.join(CLIENT_ROOT, "tabs/takeover/TakeoverModelPickerModal.tsx"), "utf8");
  assert.equal(pickerSrc.includes("scrollable={false}"), true, "模型选择器弹窗必须禁用 Modal.Content 默认双滚");
  assert.equal(pickerSrc.includes("getProtocolAccent"), false, "模型选择器不得给模型挂协议标签");

  const detailSrc = fs.readFileSync(path.join(CLIENT_ROOT, "tabs/takeover/TakeoverDetailPanel.tsx"), "utf8");
  assert.equal(detailSrc.includes('testID="pcc-takeover-mobile-back-bar"'), true, "详情面板必须提供 390px 窄屏返回工具列表栏");
  assert.equal(detailSrc.includes('testID="pcc-hermes-apply-mcp-btn"'), true, "Hermes 必须提供独立应用 MCP 按钮");
  assert.equal(detailSrc.includes('testID="pcc-hermes-mcp-unassigned-notice"'), true, "Hermes 无已分配 MCP 时必须提示先到 MCP 服务页分配");
  assert.equal(detailSrc.includes("pcc-role-unsupported-"), true, "无原生支持角色必须渲染只读不支持标注而非保存假象");
  assert.equal(detailSrc.includes("pcc-role-effort-unsupported-"), true, "无独立 effort 角色必须明确标注而非保存假象");
  assert.equal(detailSrc.includes('testID="pcc-agy-route-warning"'), true, "AGY 实际请求型号不可路由时必须显示提示");
  assert.equal(detailSrc.includes("-unsupported-protocol"), true, "AGY 非 Gemini 协议禁设档位时必须渲染说明");
  assert.equal(detailSrc.includes("getProtocolAccent"), false, "详情页模型卡片不得给模型挂协议标签");
  assert.equal(pickerSrc.includes("disabled={agyUnroutable}"), true, "模型选择器对 AGY 不可路由项必须禁用");
});

test("PCC6-FE/6 · AGY 原生改名与跨协议 thinkingBudget 档位限制（不影响其他客户端）", () => {
  const meta = (id: string, reasoningEfforts: Array<"low" | "high"> = ["low", "high"]) =>
    ({ id, capabilities: { reasoning: true, reasoningEfforts } });

  // 1) 仅声明 gemini-3.1-pro：AGY 标为 unroutable 并点名 gemini-3.1-pro-preview；Codex 保持可用
  const onlyOrig = buildTakeoverModelCatalog([
    makeAccount({ accountId: "g", label: "Gemini", protocol: "gemini", models: ["gemini-3.1-pro"], modelMetadata: [meta("gemini-3.1-pro")] }),
  ], []);
  const origOpt = onlyOrig.find((o) => o.id === "gemini-3.1-pro")!;
  const agyOrig = computeEffortIntersection("agy", origOpt);
  assert.equal(agyOrig.kind, "unroutable");
  assert.ok(agyOrig.reason?.includes("gemini-3.1-pro-preview"));
  assert.deepEqual(computeEffortIntersection("codex", origOpt), { kind: "available", levels: ["low", "high"] });

  // 2) 分离通道（Gemini 声明原 ID、OpenAI Chat 声明 -preview）：AGY 禁设档位，Codex 不受影响；切入非 Gemini 自动清空旧档
  const split = buildTakeoverModelCatalog([
    makeAccount({ accountId: "g", label: "Gemini", protocol: "gemini", models: ["gemini-3.1-pro"], modelMetadata: [meta("gemini-3.1-pro")] }),
    makeAccount({ accountId: "c", label: "Chat", protocol: "openai_chat", models: ["gemini-3.1-pro-preview"], modelMetadata: [meta("gemini-3.1-pro-preview")] }),
  ], []);
  const splitOrig = split.find((o) => o.id === "gemini-3.1-pro")!;
  assert.equal(computeEffortIntersection("agy", splitOrig).kind, "unsupported_protocol");
  assert.deepEqual(computeEffortIntersection("codex", splitOrig), { kind: "available", levels: ["low", "high"] });
  assert.equal(reconcileEffortOnModelPick("agy", splitOrig, "high", "high", "other-gemini"), "");
  assert.equal(reconcileEffortOnModelPick("agy", splitOrig, "high", "high", "gemini-3.1-pro"), "high");

  // 3) 混合路由组与同名多通道保守禁用，仅纯 Gemini 原生保留可验证档位
  const mixed = buildTakeoverModelCatalog([
    makeAccount({ accountId: "g", label: "Gemini", protocol: "gemini", models: ["gemini-3.1-pro-preview"], modelMetadata: [meta("gemini-3.1-pro-preview")] }),
    makeAccount({ accountId: "r", label: "Resp", protocol: "openai_responses", models: ["gemini-3.1-pro-preview"], modelMetadata: [meta("gemini-3.1-pro-preview")] }),
  ], [makeGroup({ groupId: "mix", name: "Mix", modelAlias: "gemini-3.1-pro-preview",
    members: [{ accountId: "g", upstreamModel: "gemini-3.1-pro-preview" }, { accountId: "r", upstreamModel: "gemini-3.1-pro-preview" }] })]);
  assert.equal(computeEffortIntersection("agy", mixed.find((o) => o.id === "gemini-3.1-pro-preview")).kind, "unsupported_protocol");

  const bridged = buildTakeoverModelCatalog([
    makeAccount({ accountId: "g", label: "Gemini", protocol: "gemini", models: ["gemini-3.1-pro"], modelMetadata: [meta("gemini-3.1-pro")] }),
  ], [makeGroup({ groupId: "br", name: "Bridge", modelAlias: "gemini-3.1-pro-preview",
    members: [{ accountId: "g", upstreamModel: "gemini-3.1-pro" }] })]);
  assert.deepEqual(computeEffortIntersection("agy", bridged.find((o) => o.id === "gemini-3.1-pro")), { kind: "available", levels: ["low", "high"] });
});
