import assert from "node:assert/strict"; // 引入 Node 严格断言校验 T05b 纯前端状态机与辅助逻辑
import test from "node:test"; // 引入 Node 原生测试运行器执行严格 TDD 单测
import type { ImportPreviewItem } from "../../shared/rpc"; // 引入快速导入共享预览条目类型
import type { PreviewFileDiff } from "../../shared/types"; // 引入共享结构化 Diff 类型
import {
  buildHookUpdateSubmitPayload,
  canConfirmHookPreviewSave,
  createEmptyStructuredHookEntryDraft,
  createInitialHookPreviewModalState,
  formDraftsToHookEntries,
  getHookGroupOwnerMeta,
  getPaseoLogStatusMeta,
  getPaseoRuleToggleMeta,
  hookEntriesToFormDrafts,
  hookPreviewModalReducer,
  switchHookEditorMode,
} from "../../client/tabs/hooks/hooks-tab-helpers"; // 引入待实现的 HooksTab 纯辅助模块
import {
  computeRoutingGroupDependencyHints,
  formatImportApplyBatchError,
  formatImportApplyItemCode,
  formatImportSecretStatusMeta,
  formatImportSkipCodeLabel,
  formatRollbackWarnings,
  getImportItemKindLabel,
  IMPORT_KIND_FILTER_OPTIONS,
  selectAllVisibleImportItems,
  toggleImportItemSelection,
} from "../../client/shell/quick-import-helpers"; // 引入待实现的 QuickImport 纯辅助模块

// 改动原因：新建 T05b HooksTab 与 QuickImportModal 纯 TS 逻辑 TDD 单测（RED→GREEN）；业务背景：覆盖 Hooks 结构化条目↔JSON 双向转换与未知字段保真、保存前 Diff 预览锚点透传及 PREVIEW_STALE/PREVIEW_PAYLOAD_MISMATCH 单调 opId 重预览守卫，以及 QuickImport routing_group 依赖联动、secretStatus/skipCode 中文格式化、新错误码与 rollbackWarnings 展示；影响范围：tests/shell/t05b-hooks-import-ui.test.ts

function makeSampleDiff(path = "/tmp/.claude/settings.json"): PreviewFileDiff { // 构造最小合法脱敏 Diff 预览夹具
  return {
    path,
    existed: true,
    willCreate: false,
    diffMode: "unified",
    hasChanges: true,
    addedLines: 2,
    removedLines: 1,
    redactedCount: 0,
    redactedDiff: "--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new",
  };
}

function makePreviewItem(overrides: Partial<ImportPreviewItem> & Pick<ImportPreviewItem, "itemId" | "kind" | "safeName">): ImportPreviewItem { // 构造快速导入预览条目夹具
  return {
    sourceId: "magpie",
    normalizedKey: overrides.safeName.toLowerCase(),
    transportOrProtocol: overrides.kind === "routing_group" ? "routing_group" : "anthropic",
    status: "new",
    selectable: true,
    defaultSelected: true,
    needsCredentials: false,
    hasSecrets: overrides.kind === "provider",
    sourceDisabled: false,
    ...overrides,
  };
}

test("T05b/1 · HooksTab 中文状态映射与结构化条目↔JSON 双向保真转换", () => {
  // 校验 owner / 规则开关 / 日志状态全部为全中文语义映射
  assert.deepEqual(getHookGroupOwnerMeta("user"), { label: "用户配置", tone: "success" });
  assert.deepEqual(getHookGroupOwnerMeta("herdr"), { label: "herdr 托管", tone: "danger" });
  assert.deepEqual(getHookGroupOwnerMeta("external-unknown"), { label: "外部未知", tone: "warning" });
  assert.deepEqual(getPaseoRuleToggleMeta(true), { label: "已开启", tone: "success" });
  assert.deepEqual(getPaseoRuleToggleMeta(false), { label: "已关闭", tone: "muted" });
  assert.deepEqual(getPaseoLogStatusMeta("ok"), { label: "成功", tone: "success" });
  assert.deepEqual(getPaseoLogStatusMeta("error"), { label: "异常", tone: "danger" });

  // 原始条目包含结构化字段 + 内部定位键 + 未识别扩展字段（含嵌套结构与非字符串字段）
  const originalEntries: Array<Record<string, unknown>> = [
    {
      __event: "PreToolUse",
      __index: 2,
      matcher: "Bash",
      command: "echo check",
      timeout: 5000,
      customMeta: { tag: "keep-me", nested: [1, 2] },
      hooks: [{ type: "command", command: "echo nested-cmd" }],
    },
  ];

  // 转成结构化表单草稿后修改 event/matcher/command，并新增第二条空白草稿
  const drafts = hookEntriesToFormDrafts(originalEntries);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]!.event, "PreToolUse");
  assert.equal(drafts[0]!.matcher, "Bash");
  assert.equal(drafts[0]!.command, "echo check");

  const editedFirst = {
    ...drafts[0]!,
    event: "PostToolUse",
    matcher: "Edit|Write",
    command: "echo updated-check",
  };
  const second = {
    ...createEmptyStructuredHookEntryDraft(1),
    event: "Stop",
    matcher: "*",
    command: "echo done",
  };

  const roundTripped = formDraftsToHookEntries([editedFirst, second]);
  assert.equal(roundTripped.length, 2);
  // 首条仅原带 __event 时只同步更新 __event（不凭空注入冗余 event 键），同时 100% 保留未识别扩展字段与 __index
  assert.equal(roundTripped[0]!.event, undefined);
  assert.equal(roundTripped[0]!.__event, "PostToolUse");
  assert.equal(roundTripped[0]!.matcher, "Edit|Write");
  assert.equal(roundTripped[0]!.command, "echo updated-check");
  assert.equal(roundTripped[0]!.__index, 2);
  assert.equal(roundTripped[0]!.timeout, 5000);
  assert.deepEqual(roundTripped[0]!.customMeta, { tag: "keep-me", nested: [1, 2] });
  assert.deepEqual(roundTripped[0]!.hooks, [{ type: "command", command: "echo nested-cmd" }]);
  assert.equal(roundTripped[1]!.event, "Stop");
  assert.equal(roundTripped[1]!.command, "echo done");

  // 若原条目本身带顶层 event（如 AGY），则保留并更新顶层 event
  const agyDrafts = hookEntriesToFormDrafts([{ event: "PreToolUse", __event: "PreToolUse", command: "echo a" }]);
  const agyOut = formDraftsToHookEntries([{ ...agyDrafts[0]!, event: "PostToolUse" }]);
  assert.equal(agyOut[0]!.event, "PostToolUse");
  assert.equal(agyOut[0]!.__event, "PostToolUse");

  // 双向切换「结构化 <-> 高级 JSON」：合法 JSON 顺利切换，非法 JSON 拦截且不丢编辑
  const toJson = switchHookEditorMode({
    targetMode: "json",
    drafts: [editedFirst, second],
    draftJson: "",
  });
  assert.equal(toJson.ok, true);
  if (toJson.ok) {
    assert.equal(toJson.mode, "json");
    const backToStructured = switchHookEditorMode({
      targetMode: "structured",
      drafts: [],
      draftJson: toJson.draftJson,
    });
    assert.equal(backToStructured.ok, true);
    if (backToStructured.ok) {
      assert.equal(backToStructured.mode, "structured");
      assert.equal(backToStructured.drafts.length, 2);
      assert.deepEqual(backToStructured.drafts[0]!.extraFields.customMeta, { tag: "keep-me", nested: [1, 2] });
    }
  }

  const invalidJsonSwitch = switchHookEditorMode({
    targetMode: "structured",
    drafts: [editedFirst],
    draftJson: "{bad json",
  });
  assert.equal(invalidJsonSwitch.ok, false);
});

test("T05b/2 · HooksTab 保存前预览锚点透传与 PREVIEW_STALE/PREVIEW_PAYLOAD_MISMATCH 单调 opId 重预览守卫", () => {
  let state = createInitialHookPreviewModalState();
  const entries = [{ event: "PreToolUse", matcher: "*", command: "echo hi" }];

  // 1. 打开预览并记录首批 opId
  state = hookPreviewModalReducer(state, {
    type: "OPEN_AND_BEGIN_PREVIEW",
    groupId: "claude:user",
    targetId: "claude",
    action: "update",
    entries,
  });
  const op1 = state.previewOpId;
  assert.equal(state.open, true);
  assert.equal(state.previewLoading, true);
  assert.equal(canConfirmHookPreviewSave(state), false);

  // 2. 预览成功，透传 expectedFileSha256 与 expectedPreviewDigest
  state = hookPreviewModalReducer(state, {
    type: "PREVIEW_SUCCEEDED",
    opId: op1,
    preview: {
      groupId: "claude:user",
      targetId: "claude",
      action: "update",
      entries,
      file: makeSampleDiff(),
      expectedFileSha256: "sha-v1",
      previewDigest: "digest-v1",
    },
  });
  assert.equal(canConfirmHookPreviewSave(state), true);
  assert.deepEqual(buildHookUpdateSubmitPayload(state), {
    groupId: "claude:user",
    targetId: "claude",
    action: "update",
    entries,
    expectedFileSha256: "sha-v1",
    expectedPreviewDigest: "digest-v1",
  });

  // 3. 提交遇到 PREVIEW_STALE：立即锁定确认按钮（不允许继续提交旧锚点）
  state = hookPreviewModalReducer(state, { type: "BEGIN_SUBMIT" });
  state = hookPreviewModalReducer(state, {
    type: "SUBMIT_FAILED",
    code: "PREVIEW_STALE",
    message: "目标文件已变化，请重新预览",
  });
  assert.equal(state.staleDetected, true);
  assert.equal(canConfirmHookPreviewSave(state), false);
  assert.equal(buildHookUpdateSubmitPayload(state), null);

  // 4. 触发两次重预览（op2 先发后慢，op3 后发）：op2 迟到回包严禁解锁或覆盖 op3
  state = hookPreviewModalReducer(state, { type: "BEGIN_REPREVIEW" });
  const op2 = state.previewOpId;
  state = hookPreviewModalReducer(state, { type: "BEGIN_REPREVIEW" });
  const op3 = state.previewOpId;
  assert.ok(op3 > op2);

  state = hookPreviewModalReducer(state, {
    type: "PREVIEW_SUCCEEDED",
    opId: op2,
    preview: {
      groupId: "claude:user",
      targetId: "claude",
      action: "update",
      entries,
      file: makeSampleDiff(),
      expectedFileSha256: "sha-old-op2",
      previewDigest: "digest-old-op2",
    },
  });
  assert.equal(state.staleDetected, true);
  assert.equal(canConfirmHookPreviewSave(state), false);
  assert.equal(state.preview?.expectedFileSha256, "sha-v1");

  // 5. 最新 op3 返回成功 -> 解锁确认并透传最新锚点
  state = hookPreviewModalReducer(state, {
    type: "PREVIEW_SUCCEEDED",
    opId: op3,
    preview: {
      groupId: "claude:user",
      targetId: "claude",
      action: "update",
      entries,
      file: makeSampleDiff(),
      expectedFileSha256: "sha-v3",
      previewDigest: "digest-v3",
    },
  });
  assert.equal(state.staleDetected, false);
  assert.equal(canConfirmHookPreviewSave(state), true);
  assert.deepEqual(buildHookUpdateSubmitPayload(state), {
    groupId: "claude:user",
    targetId: "claude",
    action: "update",
    entries,
    expectedFileSha256: "sha-v3",
    expectedPreviewDigest: "digest-v3",
  });

  // 6. 同样校验 PREVIEW_PAYLOAD_MISMATCH 也触发重预览锁，且清空（delete）动作正确透传 action="delete"
  state = hookPreviewModalReducer(state, {
    type: "SUBMIT_FAILED",
    code: "PREVIEW_PAYLOAD_MISMATCH",
    message: "载荷摘要不匹配",
  });
  assert.equal(state.staleDetected, true);
  assert.equal(canConfirmHookPreviewSave(state), false);

  state = hookPreviewModalReducer(state, {
    type: "OPEN_AND_BEGIN_PREVIEW",
    groupId: "claude:user",
    targetId: "claude",
    action: "delete",
    entries: [],
  });
  const deleteOpId = state.previewOpId;
  state = hookPreviewModalReducer(state, {
    type: "PREVIEW_SUCCEEDED",
    opId: deleteOpId,
    preview: {
      groupId: "claude:user",
      targetId: "claude",
      action: "delete",
      entries: [],
      file: makeSampleDiff(),
      expectedFileSha256: "sha-del",
      previewDigest: "digest-del",
    },
  });
  assert.deepEqual(buildHookUpdateSubmitPayload(state), {
    groupId: "claude:user",
    targetId: "claude",
    action: "delete",
    entries: [],
    expectedFileSha256: "sha-del",
    expectedPreviewDigest: "digest-del",
  });
});

test("T05b/3 · QuickImport routing_group/zcode 格式化、secretStatus/skipCode 与依赖联动勾选", () => {
  // 校验分类筛选已包含「路由组」且类别标签全中文
  assert.deepEqual(
    IMPORT_KIND_FILTER_OPTIONS.map((opt) => opt[0]),
    ["all", "mcp", "provider", "routing_group"],
  );
  assert.equal(getImportItemKindLabel("routing_group"), "路由组");
  assert.equal(getImportItemKindLabel("mcp"), "MCP");
  assert.equal(getImportItemKindLabel("provider"), "Provider");

  // 校验 secretStatus 严格不暴露任何明文或掩码
  assert.deepEqual(formatImportSecretStatusMeta("present"), { label: "凭据已就绪", tone: "success" });
  assert.deepEqual(formatImportSecretStatusMeta("missing"), { label: "缺少凭据", tone: "warning" });
  assert.equal(formatImportSecretStatusMeta(undefined), null);

  // 校验全部 skipCode 中文映射
  assert.match(formatImportSkipCodeLabel("SKIP_DISABLED_OR_UNENABLED") ?? "", /未启用/);
  assert.match(formatImportSkipCodeLabel("DUPLICATE_LOGIN_ID") ?? "", /重复 loginId/);
  assert.match(formatImportSkipCodeLabel("INVALID_SOURCE_PATH") ?? "", /非法|越界/);
  assert.match(formatImportSkipCodeLabel("UNTRUSTED_TARGET") ?? "", /受信任|白名单/);
  assert.match(formatImportSkipCodeLabel("NON_STATIC_CREDENTIAL") ?? "", /非静态凭据/);

  // 构造 routing_group + 依赖账号 + 缺失/不可选依赖夹具
  const zcodeAccount = makePreviewItem({
    itemId: "magpie-login:zcode:user-a",
    kind: "provider",
    safeName: "zcode / user-a",
    secretStatus: "present",
    defaultSelected: false,
  });
  const kimiAccount = makePreviewItem({
    itemId: "magpie-login:kimi:user-b",
    kind: "provider",
    safeName: "kimi / user-b",
    status: "conflict",
    selectable: false,
    defaultSelected: false,
    secretStatus: "missing",
  });
  const existingAccount = makePreviewItem({
    itemId: "magpie-login:existing:user-c",
    kind: "provider",
    safeName: "existing / user-c",
    status: "existing",
    selectable: false,
    defaultSelected: false,
  });
  const normalGroup = makePreviewItem({
    itemId: "magpie:group:normal",
    kind: "routing_group",
    safeName: "normal",
    defaultSelected: false,
    dependencyIds: [zcodeAccount.itemId, existingAccount.itemId],
  });
  const brokenGroup = makePreviewItem({
    itemId: "magpie:group:simple",
    kind: "routing_group",
    safeName: "simple",
    defaultSelected: false,
    dependencyIds: [kimiAccount.itemId],
  });
  const allItems = [zcodeAccount, kimiAccount, existingAccount, normalGroup, brokenGroup];

  // 1) 勾选 normal 路由组时自动联动勾选可选依赖 zcodeAccount（existingAccount 已存在不需勾选）
  const checkGroupRes = toggleImportItemSelection({
    item: normalGroup,
    selectedIds: new Set(),
    allItems,
  });
  assert.equal(checkGroupRes.nextSelectedIds.has(normalGroup.itemId), true);
  assert.equal(checkGroupRes.nextSelectedIds.has(zcodeAccount.itemId), true);
  assert.deepEqual(
    checkGroupRes.autoSelectedDependencies.map((d) => d.itemId),
    [zcodeAccount.itemId],
  );
  assert.equal(checkGroupRes.missingOrUnselectableDependencies.length, 0);

  // 2) 取消勾选被选中路由组依赖的 zcodeAccount 时，给出清晰联动提示
  const uncheckDepRes = toggleImportItemSelection({
    item: zcodeAccount,
    selectedIds: checkGroupRes.nextSelectedIds,
    allItems,
  });
  assert.equal(uncheckDepRes.nextSelectedIds.has(zcodeAccount.itemId), false);
  assert.match(uncheckDepRes.dependentGroupConflictNotice ?? "", /normal/);
  assert.match(uncheckDepRes.dependentGroupConflictNotice ?? "", /DEPENDENCY_MISSING/);

  // 3) 勾选依赖存在 conflict 不可选账号的 brokenGroup 时，识别未就绪依赖告警并高亮
  const checkBrokenRes = toggleImportItemSelection({
    item: brokenGroup,
    selectedIds: new Set(),
    allItems,
  });
  assert.deepEqual(
    checkBrokenRes.missingOrUnselectableDependencies.map((d) => d.itemId),
    [kimiAccount.itemId],
  );
  const hints = computeRoutingGroupDependencyHints(checkBrokenRes.nextSelectedIds, allItems);
  assert.equal(hints.unresolvedGroupIds.has(brokenGroup.itemId), true);
  assert.equal(hints.highlightedMissingDepIds.has(kimiAccount.itemId), true);

  // 4) 全选可见路由组时跨分类联动带上可选依赖账号
  const allSelected = selectAllVisibleImportItems({
    visibleItems: [normalGroup],
    selectedIds: new Set(),
    allItems,
  });
  assert.equal(allSelected.has(normalGroup.itemId), true);
  assert.equal(allSelected.has(zcodeAccount.itemId), true);
});

test("T05b/4 · QuickImport pcc.import.apply 全部错误码与 rollbackWarnings 中文展示", () => {
  // 单条目错误码
  assert.match(formatImportApplyItemCode("CONFLICT_SKIPPED") ?? "", /冲突/);
  assert.match(formatImportApplyItemCode("DEPENDENCY_MISSING") ?? "", /依赖/);
  assert.match(formatImportApplyItemCode("SOURCE_DRIFT") ?? "", /变更|漂移/);
  assert.match(formatImportApplyItemCode("VAULT_WRITE_FAILED") ?? "", /凭据/);
  assert.match(formatImportApplyItemCode("CONFIG_WRITE_FAILED") ?? "", /配置/);

  // 批级错误码与重扫标示
  const unknownIdErr = formatImportApplyBatchError({
    code: "UNKNOWN_ITEM_ID",
    message: "raw message",
    invalidItemIds: ["bad-1", "bad-2"],
  });
  assert.equal(unknownIdErr.requiresRescan, true);
  assert.match(unknownIdErr.bannerMessage, /bad-1/);
  assert.match(unknownIdErr.bannerMessage, /bad-2/);

  const driftErr = formatImportApplyBatchError({
    code: "SOURCE_DRIFT",
    message: "source changed",
  });
  assert.equal(driftErr.requiresRescan, true);
  assert.match(driftErr.bannerMessage, /SOURCE_DRIFT/);

  const applyWriteErr = formatImportApplyBatchError({
    code: "APPLY_WRITE_FAILED",
    message: "disk error",
  });
  assert.equal(applyWriteErr.requiresRescan, false);
  assert.match(applyWriteErr.bannerMessage, /APPLY_WRITE_FAILED/);

  // rollbackWarnings 脱敏格式化
  const warnings = formatRollbackWarnings(["vault_cleanup_failed:provider:acc-1"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /acc-1/);
  assert.deepEqual(formatRollbackWarnings([]), []);
});

test("T06/P1-7 · QuickImport 存在 2 个 ZCode 候选与 simple 路由组时不自动全勾并提示择一消歧", () => {
  const zcodeA = makePreviewItem({
    itemId: "magpie-login:zcode:login-1",
    kind: "provider",
    safeName: "ZCode 账号 A",
    endpointHint: "https://open.bigmodel.cn/api/anthropic",
    secretStatus: "present",
    defaultSelected: false,
  });
  const zcodeB = makePreviewItem({
    itemId: "magpie-login:zcode:login-2",
    kind: "provider",
    safeName: "ZCode 账号 B",
    endpointHint: "https://open.bigmodel.cn/api/anthropic",
    secretStatus: "present",
    defaultSelected: false,
  });
  const simpleGroup = makePreviewItem({
    itemId: "magpie:routing_group:simple",
    kind: "routing_group",
    safeName: "simple",
    transportOrProtocol: "routing_group",
    defaultSelected: false,
    dependencyIds: [zcodeA.itemId, zcodeB.itemId],
  });
  const allItems = [zcodeA, zcodeB, simpleGroup];

  // 1. 勾选 simple 组时绝不自动把两个 ZCode 候选全勾上
  const checkSimple = toggleImportItemSelection({
    item: simpleGroup,
    selectedIds: new Set(),
    allItems,
  });
  assert.equal(checkSimple.nextSelectedIds.has(simpleGroup.itemId), true);
  assert.equal(checkSimple.nextSelectedIds.has(zcodeA.itemId), false, "多候选歧义下不得自动勾选候选 A");
  assert.equal(checkSimple.nextSelectedIds.has(zcodeB.itemId), false, "多候选歧义下不得自动勾选候选 B");
  assert.equal(checkSimple.autoSelectedDependencies.length, 0);
  assert.equal(checkSimple.ambiguousCandidateGroups.length, 1);

  // 2. 全局依赖提示应高亮两个候选账号，提示「仅勾选 1 个目标账号」，且不得开放一键全同步
  const hintsBefore = computeRoutingGroupDependencyHints(checkSimple.nextSelectedIds, allItems);
  assert.equal(hintsBefore.unresolvedGroupIds.has(simpleGroup.itemId), true);
  assert.equal(hintsBefore.ambiguousCandidateIds.has(zcodeA.itemId), true);
  assert.equal(hintsBefore.ambiguousCandidateIds.has(zcodeB.itemId), true);
  assert.equal(hintsBefore.canAutoSyncCount, 0, "多候选歧义组禁止纳入一键同步计数");
  assert.match(hintsBefore.alerts[0]?.message ?? "", /仅勾选 1 个目标账号/);

  // 3. 全选可见路由组时同样不得自动全勾两个 ZCode 候选
  const selectAllRes = selectAllVisibleImportItems({
    visibleItems: [simpleGroup],
    selectedIds: new Set(),
    allItems,
  });
  assert.equal(selectAllRes.has(simpleGroup.itemId), true);
  assert.equal(selectAllRes.has(zcodeA.itemId), false);
  assert.equal(selectAllRes.has(zcodeB.itemId), false);

  // 4. 用户手动仅勾选其中 1 个目标账号（zcodeB）后自动消歧就绪
  const disambiguatedSelected = new Set([simpleGroup.itemId, zcodeB.itemId]);
  const hintsAfterOne = computeRoutingGroupDependencyHints(disambiguatedSelected, allItems);
  assert.equal(hintsAfterOne.unresolvedGroupIds.has(simpleGroup.itemId), false);
  assert.equal(hintsAfterOne.alerts.length, 0);

  // 5. 若两个候选都被同时勾选，仍属于多选歧义未解决态并提示仅选 1 个
  const bothSelected = new Set([simpleGroup.itemId, zcodeA.itemId, zcodeB.itemId]);
  const hintsBoth = computeRoutingGroupDependencyHints(bothSelected, allItems);
  assert.equal(hintsBoth.unresolvedGroupIds.has(simpleGroup.itemId), true);
  assert.match(hintsBoth.alerts[0]?.message ?? "", /仅勾选 1 个目标账号/);
});

test("CR R2 P1-7 · dependencyGroups 共享同端点双独立成员自动全选，单成员多协议候选精确提示歧义不自动全勾", () => {
  // 场景 A：两个独立成员共享完全相同的 sourceId / protocol / endpointHint
  const sharedAlpha = makePreviewItem({
    itemId: "magpie:provider:shared-alpha",
    kind: "provider",
    safeName: "共享端点 Alpha",
    transportOrProtocol: "openai_chat",
    endpointHint: "https://shared.example.com/v1",
    secretStatus: "present",
    defaultSelected: false,
  });
  const sharedBeta = makePreviewItem({
    itemId: "magpie:provider:shared-beta",
    kind: "provider",
    safeName: "共享端点 Beta",
    transportOrProtocol: "openai_chat",
    endpointHint: "https://shared.example.com/v1",
    secretStatus: "present",
    defaultSelected: false,
  });
  const sharedEndpointGroup = makePreviewItem({
    itemId: "magpie:routing_group:shared-endpoint",
    kind: "routing_group",
    safeName: "shared-endpoint",
    transportOrProtocol: "routing_group",
    defaultSelected: false,
    dependencyIds: [sharedAlpha.itemId, sharedBeta.itemId],
    dependencyGroups: [
      { memberLabel: "alpha/gpt-4o", candidateIds: [sharedAlpha.itemId] },
      { memberLabel: "beta/gpt-4.1", candidateIds: [sharedBeta.itemId] },
    ],
  });

  const sharedItems = [sharedAlpha, sharedBeta, sharedEndpointGroup];
  const checkSharedGroup = toggleImportItemSelection({
    item: sharedEndpointGroup,
    selectedIds: new Set(),
    allItems: sharedItems,
  });
  assert.equal(checkSharedGroup.ambiguousCandidateGroups.length, 0, "共享端点独立成员不得误互斥");
  assert.equal(checkSharedGroup.autoSelectedDependencies.length, 2);
  assert.equal(checkSharedGroup.nextSelectedIds.has(sharedAlpha.itemId), true);
  assert.equal(checkSharedGroup.nextSelectedIds.has(sharedBeta.itemId), true);
  const sharedHints = computeRoutingGroupDependencyHints(checkSharedGroup.nextSelectedIds, sharedItems);
  assert.equal(sharedHints.unresolvedGroupIds.size, 0);
  assert.equal(sharedHints.alerts.length, 0);

  // 场景 B：单个成员同时匹配多种协议候选（如 openai_chat 与 anthropic_messages），即使端点不同也不得自动全勾
  const protoOpenAI = makePreviewItem({
    itemId: "magpie:provider:dual-openai",
    kind: "provider",
    safeName: "Dual Provider (OpenAI)",
    transportOrProtocol: "openai_chat",
    endpointHint: "https://dual.example.com/v1",
    secretStatus: "present",
    defaultSelected: false,
  });
  const protoAnthropic = makePreviewItem({
    itemId: "magpie:provider:dual-anthropic",
    kind: "provider",
    safeName: "Dual Provider (Anthropic)",
    transportOrProtocol: "anthropic_messages",
    endpointHint: "https://dual.example.com/anthropic/v1",
    secretStatus: "present",
    defaultSelected: false,
  });
  const dualProtoGroup = makePreviewItem({
    itemId: "magpie:routing_group:dual-proto",
    kind: "routing_group",
    safeName: "dual-proto",
    transportOrProtocol: "routing_group",
    defaultSelected: false,
    dependencyIds: [protoOpenAI.itemId, protoAnthropic.itemId],
    dependencyGroups: [
      { memberLabel: "dual/model-x", candidateIds: [protoOpenAI.itemId, protoAnthropic.itemId] },
    ],
  });

  const dualItems = [protoOpenAI, protoAnthropic, dualProtoGroup];
  const checkDual = toggleImportItemSelection({
    item: dualProtoGroup,
    selectedIds: new Set(),
    allItems: dualItems,
  });
  assert.equal(checkDual.nextSelectedIds.has(dualProtoGroup.itemId), true);
  assert.equal(checkDual.nextSelectedIds.has(protoOpenAI.itemId), false, "单成员多协议候选不得自动勾选");
  assert.equal(checkDual.nextSelectedIds.has(protoAnthropic.itemId), false, "单成员多协议候选不得自动勾选");
  assert.equal(checkDual.autoSelectedDependencies.length, 0);
  assert.equal(checkDual.ambiguousCandidateGroups.length, 1);

  const dualHints = computeRoutingGroupDependencyHints(checkDual.nextSelectedIds, dualItems);
  assert.equal(dualHints.unresolvedGroupIds.has(dualProtoGroup.itemId), true);
  assert.equal(dualHints.ambiguousCandidateIds.has(protoOpenAI.itemId), true);
  assert.equal(dualHints.ambiguousCandidateIds.has(protoAnthropic.itemId), true);
  assert.equal(dualHints.canAutoSyncCount, 0);
  assert.match(dualHints.alerts[0]?.message ?? "", /仅勾选 1 个目标账号/);

  // 仅勾选其中一个协议候选后消歧就绪
  const resolvedDualHints = computeRoutingGroupDependencyHints(
    new Set([dualProtoGroup.itemId, protoAnthropic.itemId]),
    dualItems,
  );
  assert.equal(resolvedDualHints.unresolvedGroupIds.size, 0);
  assert.equal(resolvedDualHints.alerts.length, 0);
});

test("T06/P1-8 · HooksTab 结构化编辑原生 Claude/Codex hooks[].command 嵌套结构并禁止误写顶层伪 command", () => {
  // 使用 tests/hooks/preview-and-lock.test.ts 同款真实 Claude/Codex 事件条目夹具（无顶层 command）
  const nativeClaudeAndCodexEntries: Array<Record<string, unknown>> = [
    {
      __event: "PreToolUse",
      __index: 1,
      matcher: "Bash",
      _source: "user",
      customMeta: "keep-claude",
      hooks: [{ type: "command", command: "echo claude-user-old", timeout: 3000 }],
    },
    {
      __event: "PreToolUse",
      __index: 1,
      matcher: "Bash",
      xUserField: "keep-codex",
      hooks: [
        { type: "command", command: "echo codex-first", _source: "user" },
        { type: "command", command: "echo codex-second", _source: "user" },
      ],
    },
  ];

  const drafts = hookEntriesToFormDrafts(nativeClaudeAndCodexEntries);
  assert.equal(drafts.length, 2);

  // 首条单嵌套 hook 必须准确解析出 hooks[0].command
  assert.equal(drafts[0]!.commandSource, "nested_hooks_first");
  assert.equal(drafts[0]!.command, "echo claude-user-old");
  assert.equal(drafts[0]!.structuredUnsupportedReason, undefined);

  // 第二条含多个子 hook 的复杂条目必须标记为需切高级 JSON，禁止误写顶层 command
  assert.equal(drafts[1]!.commandSource, "unsupported");
  assert.match(drafts[1]!.structuredUnsupportedReason ?? "", /高级 JSON/);

  // 修改首条嵌套命令后序列化写回：必须精确改写 hooks[0].command 且绝不凭空注入顶层 command
  const editedDrafts = [
    {
      ...drafts[0]!,
      matcher: "Bash|Edit",
      command: "echo claude-user-updated",
    },
    drafts[1]!,
  ];
  const serialized = formDraftsToHookEntries(editedDrafts);

  assert.equal("command" in serialized[0]!, false, "原生 Claude/Codex 条目写回绝不能凭空塞入顶层 command");
  assert.equal(serialized[0]!.matcher, "Bash|Edit");
  assert.equal(serialized[0]!.customMeta, "keep-claude");
  assert.deepEqual(serialized[0]!.hooks, [
    { type: "command", command: "echo claude-user-updated", timeout: 3000 },
  ]);

  // 复杂多子 hook 条目经结构化往返后必须 100% 保持原嵌套数组且无顶层 command 污染
  assert.equal("command" in serialized[1]!, false);
  assert.deepEqual(serialized[1]!.hooks, nativeClaudeAndCodexEntries[1]!.hooks);
});
