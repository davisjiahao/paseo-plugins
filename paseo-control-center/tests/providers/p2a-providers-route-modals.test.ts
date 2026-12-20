import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  applyParsedPasteToDraft,
  buildProbeDraftPayload,
  cloneAccountFormDraft,
  createAccountApiKeyValidator,
  createAccountBaseUrlValidator,
  createAccountLabelValidator,
  hasManualDraftForOAuthSwitch,
  isAccountFormDirty,
  mapParsedPasteProtocol,
  mergeSampleModelsIntoDraft,
  resolveInitialAdvancedExpanded,
} from "../../client/tabs/providers/account-form-helpers";
import { createEmptyAccountFormDraft } from "../../client/tabs/providers/providerPresetHelpers";
import {
  addKeyedGroupMember,
  attachStableRowKeys,
  buildPreviewGroupInput,
  buildSameModelRouteCandidates,
  filterAccountsForPicker,
  findDraftAliasCollisions,
  findDuplicateGroupMemberIndices,
  formatPreviewRoleLabel,
  isRouteGroupDraftDirty,
  moveKeyedGroupMember,
  removeKeyedGroupMember,
  ROUTE_GROUP_ALIAS_PRESETS,
  updateKeyedGroupMemberAccount,
  updateKeyedGroupMemberModel,
} from "../../client/tabs/providers/route-group-helpers";
import { parseProviderPaste } from "../../client/shell/smart-paste-parsers";
import type { RoutingGroupViewSchema, UpstreamAccountViewSchema } from "../../shared/rpc";

// 改动原因：P2a 供应商弹窗与路由组弹窗深层交互回归单测与静态守卫；覆盖同名模型聚合、稳定 rowKey、重复成员与别名碰撞、toggle_group 契约、智能粘贴撤销、脏检查与 OAuth 保护、prevOpenRef 开窗跃迁及全量静态合规；影响范围：tests/providers/

type AccountView = typeof UpstreamAccountViewSchema["_output"];
type RoutingGroupView = typeof RoutingGroupViewSchema["_output"];

const PROVIDERS_DIR = path.resolve(import.meta.dirname, "../../client/tabs/providers");

function makeAccount(overrides: Partial<AccountView> & { accountId: string; label: string }): AccountView {
  return {
    protocol: "openai_chat",
    authType: "api_key",
    baseUrl: "https://api.example.com/v1",
    pathMode: "legacy",
    credentialMode: "protocol-default",
    maskedSecret: "sk-****demo",
    disabled: false,
    state: "active",
    cooldownUntil: null,
    credentialEpoch: 1,
    models: [],
    modelMetadata: [],
    ...overrides,
  };
}

describe("P2a/1 · RouteGroupModal 同名模型聚合、稳定 rowKey、重复/别名碰撞与预览入参", () => {
  const accounts: AccountView[] = [
    makeAccount({
      accountId: "acc_cool",
      label: "Beta Cool",
      state: "cooldown",
      cooldownUntil: Date.now() + 30_000,
      models: ["gpt-4.1", "claude-sonnet-4"],
    }),
    makeAccount({
      accountId: "acc_ready_a",
      label: "Alpha Ready",
      state: "active",
      models: ["gpt-4.1", "claude-sonnet-4", "unique-only"],
    }),
    makeAccount({
      accountId: "acc_ready_b",
      label: "Gamma Ready",
      state: "active",
      models: ["gpt-4.1"],
    }),
    makeAccount({
      accountId: "acc_disabled",
      label: "Disabled Pool",
      disabled: true,
      state: "disabled",
      models: ["gpt-4.1", "claude-sonnet-4", "disabled-shared"],
    }),
    makeAccount({
      accountId: "acc_nocred",
      label: "Missing Cred",
      needsCredentials: true,
      models: ["claude-sonnet-4", "disabled-shared"],
    }),
  ];

  it("buildSameModelRouteCandidates 仅聚合 >=2 个未禁用账号共有模型并按数量与健康态排序", () => {
    const candidates = buildSameModelRouteCandidates(accounts);
    assert.deepEqual(
      candidates.map((c) => c.modelId),
      ["claude-sonnet-4", "gpt-4.1"],
      "3 账号共有的两项按模型名字典序排列，已禁用账号与单账号模型均不参与",
    );

    const gpt = candidates.find((c) => c.modelId === "gpt-4.1")!;
    assert.equal(gpt.suggestedName, "gpt-4.1-pool");
    assert.equal(gpt.suggestedAlias, "group/gpt-4.1");
    assert.deepEqual(
      gpt.members.map((m) => m.accountId),
      ["acc_ready_a", "acc_ready_b", "acc_cool"],
      "同模型主备链应优先排列就绪账号再排冷却账号",
    );

    const claude = candidates.find((c) => c.modelId === "claude-sonnet-4")!;
    assert.deepEqual(
      claude.members.map((m) => m.accountId),
      ["acc_ready_a", "acc_cool", "acc_nocred"],
      "排序应遵循 就绪 > 冷却 > 缺凭据",
    );

    assert.equal(ROUTE_GROUP_ALIAS_PRESETS.length, 3);
    assert.equal(ROUTE_GROUP_ALIAS_PRESETS[0]?.alias, "group/coding");
  });

  it("稳定 rowKey 在新增、上移、下移、改字段与删除后均保持单调与对象身份不变性", () => {
    const byId = new Map(accounts.map((a) => [a.accountId, a]));
    let rows = attachStableRowKeys([
      { accountId: "acc_ready_a", upstreamModel: "gpt-4.1" },
      { accountId: "acc_ready_b", upstreamModel: "gpt-4.1" },
    ]);
    const keyA = rows[0]!.rowKey;
    const keyB = rows[1]!.rowKey;
    assert.notEqual(keyA, keyB);

    // 新增成员仅追加新单调 key，既有行 key 不变
    rows = addKeyedGroupMember(rows, accounts);
    const keyC = rows[2]!.rowKey;
    assert.equal(rows[0]!.rowKey, keyA);
    assert.equal(rows[1]!.rowKey, keyB);
    assert.notEqual(keyC, keyA);
    assert.notEqual(keyC, keyB);

    // 上移第 3 行至第 2 位：rowKey 必须随元素一起移动
    rows = moveKeyedGroupMember(rows, 2, "up");
    assert.deepEqual(
      rows.map((r) => r.rowKey),
      [keyA, keyC, keyB],
    );

    // 下移第 1 行至第 2 位：rowKey 必须随元素一起移动
    rows = moveKeyedGroupMember(rows, 0, "down");
    assert.deepEqual(
      rows.map((r) => r.rowKey),
      [keyC, keyA, keyB],
    );

    // 修改账号与模型不得重置该行 rowKey
    rows = updateKeyedGroupMemberAccount(rows, 1, "acc_cool", byId);
    rows = updateKeyedGroupMemberModel(rows, 1, "claude-sonnet-4");
    assert.equal(rows[1]!.rowKey, keyA);
    assert.equal(rows[1]!.accountId, "acc_cool");
    assert.equal(rows[1]!.upstreamModel, "claude-sonnet-4");

    // 删除中间行：其余行 rowKey 严格不变
    rows = removeKeyedGroupMember(rows, 1);
    assert.deepEqual(
      rows.map((r) => r.rowKey),
      [keyC, keyB],
    );
  });

  it("重复成员检测、全局模型别名碰撞检测、可搜索账号筛选、干跑预览入参与脏态判定", () => {
    const dupes = findDuplicateGroupMemberIndices([
      { accountId: "acc_ready_a", upstreamModel: "gpt-4.1" },
      { accountId: "acc_ready_b", upstreamModel: "gpt-4.1" },
      { accountId: "acc_ready_a", upstreamModel: "gpt-4.1" },
      { accountId: "", upstreamModel: "" },
    ]);
    assert.deepEqual(dupes, [0, 2]);

    const existingGroups: RoutingGroupView[] = [
      {
        groupId: "grp_1",
        name: "coding",
        modelAlias: "group/coding",
        disabled: false,
        members: [{ accountId: "acc_ready_a", upstreamModel: "gpt-4.1" }],
      },
    ];

    // 碰撞其他路由组别名
    const groupHit = findDraftAliasCollisions({ groupId: null, modelAlias: "group/coding" }, accounts, existingGroups);
    assert.equal(groupHit.hasCollision, true);
    assert.deepEqual(groupHit.groupNames, ["coding"]);

    // 编辑自身不误报自碰撞
    const selfEdit = findDraftAliasCollisions({ groupId: "grp_1", modelAlias: "group/coding" }, accounts, existingGroups);
    assert.equal(selfEdit.hasCollision, false);

    // 碰撞已启用账号声明模型（兼容 pcc/ 前缀），忽略已禁用账号
    const modelHit = findDraftAliasCollisions({ groupId: null, modelAlias: "pcc/unique-only" }, accounts, existingGroups);
    assert.equal(modelHit.hasCollision, true);
    assert.deepEqual(modelHit.accountLabels, ["Alpha Ready"]);

    // 账号选择器关键词搜索
    assert.deepEqual(
      filterAccountsForPicker(accounts, "gamma").map((a) => a.accountId),
      ["acc_ready_b"],
    );
    assert.deepEqual(
      filterAccountsForPicker(accounts, "unique-only").map((a) => a.accountId),
      ["acc_ready_a"],
    );

    // 干跑预览入参自动过滤不完整行
    const previewInput = buildPreviewGroupInput({
      groupId: "grp_1",
      name: " coding ",
      modelAlias: " group/coding ",
      disabled: false,
      members: [
        { accountId: "acc_ready_a", upstreamModel: "gpt-4.1" },
        { accountId: "acc_ready_b", upstreamModel: "   " },
        { accountId: "", upstreamModel: "gpt-4.1" },
      ],
    });
    assert.deepEqual(previewInput, {
      groupId: "grp_1",
      name: "coding",
      modelAlias: "group/coding",
      members: [{ accountId: "acc_ready_a", upstreamModel: "gpt-4.1" }],
    });

    assert.equal(formatPreviewRoleLabel(0, 3), "#1 主用");
    assert.equal(formatPreviewRoleLabel(1, 3), "#2 备选");
    assert.equal(formatPreviewRoleLabel(2, 3), "#3 兜底");

    const initDraft = {
      groupId: null,
      name: "pool",
      modelAlias: "group/pool",
      disabled: false,
      members: [{ accountId: "acc_ready_a", upstreamModel: "gpt-4.1" }],
    };
    assert.equal(isRouteGroupDraftDirty({ ...initDraft }, initDraft), false);
    assert.equal(isRouteGroupDraftDirty({ ...initDraft, modelAlias: "group/fast" }, initDraft), true);
  });
});

describe("P2a/2 · AccountFormModal 智能粘贴撤销、失焦校验、probe_draft 安全载荷与脏态/OAuth 保护", () => {
  it("parseProviderPaste + applyParsedPasteToDraft 正确映射协议、剥离 query 告警并支持撤销还原草稿", () => {
    assert.equal(mapParsedPasteProtocol("openai-chat"), "openai_chat");
    assert.equal(mapParsedPasteProtocol("openai-responses"), "openai_responses");
    assert.equal(mapParsedPasteProtocol("anthropic"), "anthropic_messages");
    assert.equal(mapParsedPasteProtocol("gemini"), "gemini");

    const beforeDraft = {
      ...createEmptyAccountFormDraft(),
      label: "keep-my-name",
      baseUrl: "https://old.example.com/v1",
      apiKey: "sk-old-draft",
      modelsText: "old-model",
    };

    const curl = [
      'curl https://relay.example.com/v1/messages?debug=1#top \\',
      '  -H "x-api-key: sk-pasted-anthro-999" \\',
      '  -d \'{"model":"claude-sonnet-4"}\'',
    ].join("\n");
    const parsed = parseProviderPaste(curl);
    assert.equal(parsed.detected, true);
    assert.equal(parsed.format, "curl");

    const applied = applyParsedPasteToDraft(beforeDraft, parsed);
    assert.equal(applied.targetChanged, true);
    assert.equal(applied.nextDraft.label, "keep-my-name");
    assert.equal(applied.nextDraft.protocol, "anthropic_messages");
    assert.equal(applied.nextDraft.baseUrl, "https://relay.example.com");
    assert.equal(applied.nextDraft.apiKey, "sk-pasted-anthro-999");
    assert.equal(applied.nextDraft.modelsText, "claude-sonnet-4, old-model");
    assert.ok(applied.warnings.length > 0, "含 ?query/#fragment 的 URL 应保留清洗告警");

    // 撤销快照精确还原到粘贴前状态
    assert.deepEqual(applied.undoSnapshot, beforeDraft);

    // 合并探测返回的示例模型（去重保序）
    const merged = mergeSampleModelsIntoDraft(applied.nextDraft, ["claude-sonnet-4", "claude-opus-4"]);
    assert.equal(merged.modelsText, "claude-sonnet-4, old-model, claude-opus-4");
  });

  it("buildProbeDraftPayload 遵循同目标安全复用、跨目标禁复用与环回免 Key 边界", () => {
    const baseline = {
      protocol: "openai_chat" as const,
      baseUrl: "https://api.openai.com/v1",
      pathMode: "legacy" as const,
      credentialMode: "protocol-default" as const,
    };

    // 1. 编辑态同目标且留空密钥：允许透传 accountId 由服务端只读复用 Vault
    const sameTarget = buildProbeDraftPayload({
      editingAccountId: "acct_saved",
      editingNeedsCredentials: false,
      baseline,
      draft: {
        ...createEmptyAccountFormDraft(),
        label: "OpenAI",
        protocol: "openai_chat",
        baseUrl: "https://api.openai.com/v1/",
        apiKey: "",
        modelsText: "gpt-4.1",
      },
    });
    assert.equal(sameTarget.ok, true);
    if (sameTarget.ok) {
      assert.equal(sameTarget.payload.accountId, "acct_saved");
      assert.equal(sameTarget.payload.apiKey, undefined);
      assert.deepEqual(sameTarget.payload.models, ["gpt-4.1"]);
    }

    // 2. 编辑态篡改 baseUrl 且未输入新 Key：前端直接拦截，绝不透传 accountId
    const crossTarget = buildProbeDraftPayload({
      editingAccountId: "acct_saved",
      editingNeedsCredentials: false,
      baseline,
      draft: {
        ...createEmptyAccountFormDraft(),
        label: "OpenAI",
        protocol: "openai_chat",
        baseUrl: "https://evil.example.com/v1",
        apiKey: "",
      },
    });
    assert.equal(crossTarget.ok, false);

    // 3. 新建态提供临时 apiKey：不传 accountId，零落盘探测
    const freshDraft = buildProbeDraftPayload({
      editingAccountId: null,
      editingNeedsCredentials: false,
      baseline: null,
      draft: {
        ...createEmptyAccountFormDraft(),
        protocol: "openai_chat",
        baseUrl: "https://relay.example.com/v1",
        apiKey: "sk-temp-probe",
      },
    });
    assert.equal(freshDraft.ok, true);
    if (freshDraft.ok) {
      assert.equal(freshDraft.payload.accountId, undefined);
      assert.equal(freshDraft.payload.apiKey, "sk-temp-probe");
    }

    // 4. 环回免 Key 拒绝非环回域名
    const badLoopback = buildProbeDraftPayload({
      editingAccountId: null,
      editingNeedsCredentials: false,
      baseline: null,
      draft: {
        ...createEmptyAccountFormDraft(),
        baseUrl: "https://remote.example.com/v1",
        credentialMode: "loopback-none",
      },
    });
    assert.equal(badLoopback.ok, false);
  });

  it("表单失焦校验器、脏态判定与 OAuth 切换拦截状态机行为闭环", () => {
    const labelVal = createAccountLabelValidator();
    assert.equal(labelVal("   ")?.status, "error");
    assert.equal(labelVal("my-provider")?.status, "valid");

    const urlVal = createAccountBaseUrlValidator("protocol-default");
    assert.equal(urlVal("")?.status, "error");
    assert.equal(urlVal("https://api.example.com/v1?key=1")?.status, "error");
    assert.equal(urlVal("https://api.example.com/v1")?.status, "valid");

    const editKeyVal = createAccountApiKeyValidator({
      editingAccountId: "acct_1",
      editingNeedsCredentials: false,
      targetChangedWhileEditing: false,
      credentialMode: "protocol-default",
    });
    assert.equal(editKeyVal("")?.status, "idle", "同目标编辑留空保持不变不应报错");

    const newKeyVal = createAccountApiKeyValidator({
      editingAccountId: null,
      editingNeedsCredentials: false,
      targetChangedWhileEditing: false,
      credentialMode: "protocol-default",
    });
    assert.equal(newKeyVal("")?.status, "error");
    assert.equal(newKeyVal("sk-new")?.status, "valid");

    const init = createEmptyAccountFormDraft();
    const typed = { ...cloneAccountFormDraft(init), label: "hand-typed", apiKey: "sk-draft" };
    assert.equal(isAccountFormDirty(init, init), false);
    assert.equal(isAccountFormDirty(typed, init), true);
    assert.equal(hasManualDraftForOAuthSwitch(typed, init), true);
    assert.equal(resolveInitialAdvancedExpanded({ editingAccountId: null, draft: init }), false);
    assert.equal(
      resolveInitialAdvancedExpanded({
        editingAccountId: "acct_1",
        draft: { ...init, pathMode: "base-relative" },
      }),
      true,
    );

    // 验证干净态与脏态下 OAuth 切换守卫分支判定与 AccountFormModal 行内拦截接入契约
    assert.equal(hasManualDraftForOAuthSwitch(init, init), false, "空白未改表单切入 OAuth 应直接放行");
    assert.equal(hasManualDraftForOAuthSwitch(typed, init), true, "手填内容后切入 OAuth 必须触发 DirtyGuardBanner 拦截");
    const accountSrc = fs.readFileSync(path.join(PROVIDERS_DIR, "AccountFormModal.tsx"), "utf8");
    assert.match(
      accountSrc,
      /if\s*\(hasManualDraftForOAuthSwitch\(formDraft,\s*initialDraft\)\)\s*\{\s*dirtyGuard\.requestClose\(\{[\s\S]{0,200}切换 OAuth 将清空当前表单[\s\S]{0,200}onConfirm:\s*\(\)\s*=>\s*onStartOAuth\(oauthProvider,\s*suggestedLabel\)/,
      "AccountFormModal 必须在脏态切入 OAuth 时先经 DirtyGuardBanner 确认后再切换",
    );
  });
});

describe("P2a/3 · 契约与静态守卫（toggle_group、prevOpenRef、T04 零违规、E2E testID 零破坏）", () => {
  it("ProvidersTab.handleToggleGroupDisabled 改调 pcc.providers.toggle_group 且 OAuth 支持授权 URL 复制与名称联动", () => {
    const src = fs.readFileSync(path.join(PROVIDERS_DIR, "ProvidersTab.tsx"), "utf8");
    assert.match(src, /providersToggleGroupRpc/, "ProvidersTab 必须导入 providersToggleGroupRpc");
    assert.match(src, /providersPreviewGroupRpc/, "ProvidersTab 必须导入 providersPreviewGroupRpc");
    assert.match(src, /providersProbeDraftRpc/, "ProvidersTab 必须导入 providersProbeDraftRpc");
    assert.match(
      src,
      /const\s+handleToggleGroupDisabled\s*=\s*useCallback\([\s\S]{0,600}toggleGroup\(\{\s*name:\s*group\.name,\s*disabled:\s*!group\.disabled/,
      "handleToggleGroupDisabled 必须改调 toggleGroup({ name: group.name, disabled: !group.disabled }) 以修复坏组/空组无法停用 Bug",
    );
    assert.equal(
      /const\s+handleToggleGroupDisabled[\s\S]{0,500}upsertGroup\(/.test(src),
      false,
      "handleToggleGroupDisabled 不得再复用 upsertGroup 全量校验路径",
    );
    assert.ok(src.includes("pcc-oauth-authorize-url-copy"), "OAuth 会话卡应提供 CopyableBadge 复制授权链接");
    assert.match(src, /setOauthLabelDraft\(normalizedLabel\)/, "预设切入 OAuth 应将当前账号名称联动至 oauthLabelDraft");
  });

  it("AccountFormModal 与 RouteGroupModal 均采用 prevOpenRef 仅开窗跃迁重置且严禁旧索引不稳定 rowKey", () => {
    const accountSrc = fs.readFileSync(path.join(PROVIDERS_DIR, "AccountFormModal.tsx"), "utf8");
    const routeSrc = fs.readFileSync(path.join(PROVIDERS_DIR, "RouteGroupModal.tsx"), "utf8");

    for (const [name, src] of [
      ["AccountFormModal.tsx", accountSrc],
      ["RouteGroupModal.tsx", routeSrc],
    ] as const) {
      assert.match(src, /const\s+prevOpenRef\s*=\s*useRef\(false\);/, `${name} 必须声明 prevOpenRef`);
      assert.match(src, /if\s*\(!wasOpen\s*&&\s*open\)/, `${name} 必须仅在 !wasOpen && open 开窗跃迁时重置表单局部状态`);
      assert.match(src, /useDirtyCloseGuard/, `${name} 必须接入 useDirtyCloseGuard`);
      assert.match(src, /DirtyGuardBanner/, `${name} 必须渲染 DirtyGuardBanner`);
      assert.match(src, /FormField/, `${name} 必须接入 FormField`);
    }

    assert.match(accountSrc, /SecretTextInput/, "AccountFormModal 必须使用 SecretTextInput 封装 API Key");
    assert.match(accountSrc, /vaultPlaceholder=\{isVaultPlaceholder\}/, "AccountFormModal 编辑态必须透传 vaultPlaceholder");
    assert.equal(
      routeSrc.includes("key={`${index}-${member.accountId}`}"),
      false,
      "RouteGroupModal 必须彻底移除不稳定的 `${index}-${member.accountId}` React key",
    );
    assert.match(routeSrc, /key=\{member\.rowKey\}/, "RouteGroupModal 成员行必须使用稳定单调 member.rowKey");
  });

  it("providers 目录全量满足 T04 静态守卫与既有 E2E 全部 testID 零破坏", () => {
    const files = fs
      .readdirSync(PROVIDERS_DIR)
      .filter((f) => /\.(ts|tsx)$/.test(f))
      .sort();

    for (const file of files) {
      const content = fs.readFileSync(path.join(PROVIDERS_DIR, file), "utf8");

      // 1. 零静态 hex（与 oauth-poller-and-groups-ui.test.ts 及 T04 保持最严格一致）
      assert.equal(
        /#[0-9a-fA-F]{3,8}\b/.test(content),
        false,
        `${file} 严禁包含硬编码静态 hex 颜色`,
      );
      // 2. 零废弃常量
      assert.equal(content.includes("PCC_MODAL_BACKDROP_COLOR"), false, `${file} 不得包含 PCC_MODAL_BACKDROP_COLOR`);
      // 3. 零裸 react-native 值导入 TextInput
      const rnImports = content.match(/import\s+\{([^}]*)\}\s+from\s+["']react-native["']/g) ?? [];
      for (const stmt of rnImports) {
        const inner = stmt.slice(stmt.indexOf("{") + 1, stmt.lastIndexOf("}"));
        for (const spec of inner.split(",").map((s) => s.trim()).filter(Boolean)) {
          if (/^type\s+/.test(spec)) continue;
          assert.equal(/\bTextInput\b/.test(spec), false, `${file} 严禁从 react-native 值导入 TextInput`);
        }
      }
      // 4. <Modal.Content scrollable={false}> 与零禁用 maxHeight: 220/280/560
      const modalTags = content.match(/<Modal\.Content\b[\s\S]*?>/g) ?? [];
      for (const tag of modalTags) {
        assert.match(tag, /\bscrollable=\{\s*false\s*\}/, `${file} 的 <Modal.Content> 必须设置 scrollable={false}`);
      }
      if (modalTags.length > 0) {
        assert.equal(
          /\bmaxHeight\s*:\s*(220|280|560)\b/.test(content),
          false,
          `${file} 弹窗文件禁止出现 maxHeight: 220/280/560`,
        );
      }
    }

    // 5. 核对 AccountFormModal 既有 + P2a 关键 testID
    const accountSrc = fs.readFileSync(path.join(PROVIDERS_DIR, "AccountFormModal.tsx"), "utf8");
    for (const tid of [
      "pcc-account-modal",
      "pcc-account-label-input",
      "pcc-account-apikey-input",
      "pcc-account-baseurl-input",
      "pcc-account-save-btn",
      "pcc-account-form-cancel-btn",
      "pcc-account-form-error",
      "pcc-account-loopback-notice",
      "pcc-account-rekey-warning",
      "pcc-protocol-opt-",
      "pcc-pathmode-opt-",
      "pcc-credentialmode-opt-",
      "pcc-account-paste-toggle-btn",
      "pcc-account-paste-input",
      "pcc-account-paste-apply-btn",
      "pcc-account-paste-undo-btn",
      "pcc-account-probe-btn",
      "pcc-account-probe-result",
      "pcc-account-advanced-toggle-btn",
      "pcc-account-dirty-guard",
    ]) {
      assert.ok(accountSrc.includes(tid), `AccountFormModal 缺少关键 testID: ${tid}`);
    }

    // 6. 核对 RouteGroupModal 既有 + P2a 关键 testID
    const routeSrc = fs.readFileSync(path.join(PROVIDERS_DIR, "RouteGroupModal.tsx"), "utf8");
    for (const tid of [
      "pcc-group-modal",
      "pcc-group-name-input",
      "pcc-group-alias-input",
      "pcc-group-disabled-toggle",
      "pcc-group-add-member-btn",
      "pcc-group-member-row-",
      "pcc-group-member-up-",
      "pcc-group-member-down-",
      "pcc-group-member-remove-",
      "pcc-group-member-account-btn-",
      "pcc-group-member-account-list-",
      "pcc-group-member-account-search-",
      "pcc-group-member-model-input-",
      "pcc-group-save-btn",
      "pcc-group-modal-cancel-btn",
      "pcc-group-live-preview",
      "pcc-group-duplicate-warning",
      "pcc-group-alias-collision-warning",
      "pcc-group-dirty-guard",
    ]) {
      assert.ok(routeSrc.includes(tid), `RouteGroupModal 缺少关键 testID: ${tid}`);
    }
  });
});
