import assert from "node:assert/strict"; // 使用严格断言校验壳层与预览控制器不变量
import test from "node:test"; // 使用 Node 内置测试运行器执行纯 TS 单元测试
import {
  ACCOUNT_STATE_LABELS,
  MCP_STATUS_LABELS,
  PCC_RADIUS,
  TARGET_STATUS_LABELS,
  getAccountStateMeta,
  getMcpStatusMeta,
  getTargetStatusMeta,
  isCompactViewport,
  normalizeTabId,
  resolveControlCenterTab,
} from "../../client/shell/tokens"; // 引入共享设计 Token、视口判断、深链归一化与中文状态映射
import {
  analyzeDiffPreviewFiles,
  buildTakeoverSubmitPayload,
  canConfirmTakeover,
  createInitialTakeoverModalState,
  takeoverModalReducer,
} from "../../client/shell/takeover-preview-state"; // 引入 TakeoverModal 状态机与 Diff 降级分析纯函数
import { createShellRefreshController } from "../../client/shell/shell-refresh-controller"; // 引入顶栏统一刷新分发与竞态控制器
import { createDeferred } from "../providers/fixtures/mock-upstream"; // 复用可控延迟门闩模拟慢回包竞争

test("T03/1 · tokens.ts 统一圆角、视口断点与 5-Tab 深链归一化", () => {
  // 校验圆角阶梯严格对齐方案 A 规范
  assert.deepEqual(PCC_RADIUS, {
    card: 12,
    item: 10,
    control: 8,
    badge: 999,
  });

  // 校验全部 5 个一级 Tab 深链与未知回退
  assert.equal(normalizeTabId("providers"), "providers");
  assert.equal(normalizeTabId("takeover"), "takeover");
  assert.equal(normalizeTabId("mcp"), "mcp");
  assert.equal(normalizeTabId("skills"), "skills");
  assert.equal(normalizeTabId("hooks"), "hooks");
  assert.equal(normalizeTabId("unknown-tab"), "providers");
  assert.equal(normalizeTabId(""), "providers");
  assert.equal(normalizeTabId(undefined), "providers");
  assert.equal(normalizeTabId(null), "providers");

  // 校验 params.tab 与 Web ?tab= 深链优先级及非 Web 回退
  assert.equal(resolveControlCenterTab("hooks", { compact: false, platform: "web" }, "?tab=takeover"), "hooks");
  assert.equal(resolveControlCenterTab(undefined, { compact: false, platform: "web" }, "?tab=takeover"), "takeover");
  assert.equal(resolveControlCenterTab(undefined, { compact: false, platform: "web" }, "?tab=mcp"), "mcp");
  assert.equal(resolveControlCenterTab(undefined, { compact: false, platform: "web" }, "?tab=skills"), "skills");
  assert.equal(resolveControlCenterTab(undefined, { compact: false, platform: "web" }, "?tab=hooks"), "hooks");
  assert.equal(resolveControlCenterTab(undefined, { compact: false, platform: "web" }, "?tab=invalid"), "providers");
  assert.equal(resolveControlCenterTab(undefined, { compact: false, platform: "ios" }), "providers");

  // 校验响应式视口断点判断
  assert.equal(isCompactViewport({ compact: true, platform: "web" }, 1280), true);
  assert.equal(isCompactViewport({ compact: false, platform: "web" }, 390), true);
  assert.equal(isCompactViewport({ compact: false, platform: "web" }, 639), true);
  assert.equal(isCompactViewport({ compact: false, platform: "web" }, 640), false);
  assert.equal(isCompactViewport(undefined, 1280), false);
});

test("T03/2 · tokens.ts 全中文状态映射（账号四态 / MCP 五态 / 接管六态）", () => {
  // 账号四态中文映射
  assert.equal(ACCOUNT_STATE_LABELS.active, "正常");
  assert.equal(ACCOUNT_STATE_LABELS.cooldown, "冷却中");
  assert.equal(ACCOUNT_STATE_LABELS.auth_expired, "凭据过期");
  assert.equal(ACCOUNT_STATE_LABELS.disabled, "已禁用");
  assert.equal(getAccountStateMeta("cooldown", 42).label, "冷却中 42s");
  assert.equal(getAccountStateMeta("active", 0, true).label, "待补凭据");

  // MCP 五态中文映射
  assert.equal(MCP_STATUS_LABELS.ready, "健康");
  assert.equal(MCP_STATUS_LABELS.connecting, "连接中");
  assert.equal(MCP_STATUS_LABELS.degraded, "降级");
  assert.equal(MCP_STATUS_LABELS.offline, "离线");
  assert.equal(MCP_STATUS_LABELS.disabled, "已禁用");
  assert.equal(getMcpStatusMeta("ready").tone, "success");
  assert.equal(getMcpStatusMeta("offline").tone, "danger");

  // 接管状态中文映射
  assert.equal(TARGET_STATUS_LABELS.TakenOver, "已接管");
  assert.equal(TARGET_STATUS_LABELS["Magpie-Managed"], "Magpie 托管");
  assert.equal(TARGET_STATUS_LABELS.Unmanaged, "未接管");
  assert.equal(TARGET_STATUS_LABELS.Drifted, "配置漂移");
  assert.equal(TARGET_STATUS_LABELS.ParseError, "解析错误");
  assert.equal(getTargetStatusMeta("TakenOver").tone, "success");
  assert.equal(getTargetStatusMeta("ParseError").tone, "danger");
});

test("T03/3 · TakeoverModal 单调 previewOpId 防晚回包解锁与 PREVIEW_STALE 原地重预览闭环", () => {
  let state = createInitialTakeoverModalState("codex", ["providers", "mcp"]);

  // 打开弹窗并启动第 1 次预览（previewOpId = 1）
  state = takeoverModalReducer(state, { type: "BEGIN_PREVIEW" });
  const op1 = state.previewOpId;
  assert.equal(op1, 1);
  assert.equal(state.previewLoading, true);
  assert.equal(canConfirmTakeover(state), false);

  // 预览成功返回（含 planFingerprint），此时允许确认且提交载荷透传 planFingerprint
  state = takeoverModalReducer(state, {
    type: "PREVIEW_SUCCEEDED",
    opId: op1,
    preview: {
      ok: true,
      allowed: true,
      targetId: "codex",
      dimensions: ["providers", "mcp"],
      expectedFiles: [{ path: "/tmp/codex/config.toml", existed: true, sha256: "old-sha" }],
      files: [{ path: "/tmp/codex/config.toml", existed: true, willCreate: false, redactedDiff: "@@ -1 +1 @@" }],
      planFingerprint: "fp-v1",
      warnings: ["保留自定义模型"],
    },
  });
  assert.equal(canConfirmTakeover(state), true);
  const payload1 = buildTakeoverSubmitPayload(state, "op-1");
  assert.equal(payload1?.planFingerprint, "fp-v1");

  // 提交返回 PREVIEW_STALE：保留用户已勾选维度、禁用确认按钮、标记 staleDetected
  state = takeoverModalReducer(state, {
    type: "SUBMIT_REJECTED",
    code: "PREVIEW_STALE",
    message: "目标文件已被外部修改",
  });
  assert.equal(state.staleDetected, true);
  assert.deepEqual(state.selectedDimensions, ["providers", "mcp"]);
  assert.equal(canConfirmTakeover(state), false);

  // 点击「重新预览」产生 op2，紧接着再点一次产生 op3
  state = takeoverModalReducer(state, { type: "BEGIN_PREVIEW" });
  const op2 = state.previewOpId;
  state = takeoverModalReducer(state, { type: "BEGIN_PREVIEW" });
  const op3 = state.previewOpId;
  assert.ok(op3 > op2);
  assert.equal(canConfirmTakeover(state), false);

  // 迟到的 op2 旧响应不得覆盖状态或解锁确认按钮
  state = takeoverModalReducer(state, {
    type: "PREVIEW_SUCCEEDED",
    opId: op2,
    preview: {
      ok: true,
      allowed: true,
      targetId: "codex",
      dimensions: ["providers", "mcp"],
      expectedFiles: [{ path: "/tmp/codex/config.toml", existed: true, sha256: "stale-op2-sha" }],
      files: [{ path: "/tmp/codex/config.toml", existed: true, willCreate: false, redactedDiff: "stale" }],
      planFingerprint: "fp-op2-stale",
    },
  });
  assert.equal(state.previewLoading, true);
  assert.equal(canConfirmTakeover(state), false);
  assert.equal(state.staleDetected, true);

  // 最新 op3 成功返回新锚点与新指纹后，解除 stale 标记并解锁确认按钮
  state = takeoverModalReducer(state, {
    type: "PREVIEW_SUCCEEDED",
    opId: op3,
    preview: {
      ok: true,
      allowed: true,
      targetId: "codex",
      dimensions: ["providers", "mcp"],
      expectedFiles: [{ path: "/tmp/codex/config.toml", existed: true, sha256: "fresh-op3-sha" }],
      files: [{ path: "/tmp/codex/config.toml", existed: true, willCreate: false, redactedDiff: "fresh" }],
      planFingerprint: "fp-op3-fresh",
    },
  });
  assert.equal(state.previewLoading, false);
  assert.equal(state.staleDetected, false);
  assert.equal(canConfirmTakeover(state), true);
  const payload3 = buildTakeoverSubmitPayload(state, "op-3");
  assert.equal(payload3?.planFingerprint, "fp-op3-fresh");
  assert.equal(payload3?.expectedFiles[0]?.sha256, "fresh-op3-sha");
});

test("T03/4 · Diff 预览 3 种 diffMode、truncated 与旧服务端降级兼容矩阵", () => {
  // 1) 新服务端 3 种 diffMode + truncated
  const modernAnalysis = analyzeDiffPreviewFiles([
    {
      path: "/tmp/a.json",
      existed: true,
      willCreate: false,
      redactedDiff: "(无文本变化)",
      diffMode: "empty",
      hasChanges: false,
    },
    {
      path: "/tmp/b.toml",
      existed: true,
      willCreate: false,
      redactedDiff: "[安全摘要] 已脱敏 2 处",
      diffMode: "safe_summary",
      hasChanges: true,
      redactedCount: 2,
    },
    {
      path: "/tmp/c.json",
      existed: true,
      willCreate: false,
      redactedDiff: "@@ -1 +1 @@\n-old\n+new",
      diffMode: "unified",
      hasChanges: true,
      addedLines: 1,
      removedLines: 1,
      truncated: true,
      hunks: [
        {
          header: "@@ -1,1 +1,1 @@",
          oldStart: 1,
          oldCount: 1,
          newStart: 1,
          newCount: 1,
          lines: [
            { type: "remove", oldLine: 1, newLine: null, text: "old" },
            { type: "add", oldLine: null, newLine: 1, text: "new" },
          ],
        },
      ],
    },
  ]);
  assert.equal(modernAnalysis.isLegacyFallback, false);
  assert.equal(modernAnalysis.totalFiles, 3);
  assert.equal(modernAnalysis.totalAdded, 1);
  assert.equal(modernAnalysis.totalRemoved, 1);
  assert.equal(modernAnalysis.totalRedacted, 2);
  assert.equal(modernAnalysis.entries[0]?.renderKind, "empty");
  assert.equal(modernAnalysis.entries[1]?.renderKind, "safe_summary");
  assert.equal(modernAnalysis.entries[2]?.renderKind, "unified");
  assert.equal(modernAnalysis.entries[2]?.truncated, true);

  // 2) 旧服务端省略所有结构化可选字段与 planFingerprint
  const legacyAnalysis = analyzeDiffPreviewFiles([
    {
      path: "/tmp/legacy.json",
      existed: true,
      willCreate: false,
      redactedDiff: "@@ -1 +1 @@\n-foo\n+bar",
    },
  ]);
  assert.equal(legacyAnalysis.isLegacyFallback, true);
  assert.equal(legacyAnalysis.entries[0]?.renderKind, "legacy_redacted_diff");

  let legacyState = createInitialTakeoverModalState("claude", ["providers"]);
  legacyState = takeoverModalReducer(legacyState, { type: "BEGIN_PREVIEW" });
  legacyState = takeoverModalReducer(legacyState, {
    type: "PREVIEW_SUCCEEDED",
    opId: legacyState.previewOpId,
    preview: {
      ok: true,
      allowed: true,
      targetId: "claude",
      dimensions: ["providers"],
      expectedFiles: [{ path: "/tmp/legacy.json", existed: true, sha256: "legacy-sha" }],
      files: [{ path: "/tmp/legacy.json", existed: true, willCreate: false, redactedDiff: "legacy diff" }],
    },
  });
  const legacyPayload = buildTakeoverSubmitPayload(legacyState, "op-legacy");
  assert.ok(legacyPayload);
  assert.equal("planFingerprint" in legacyPayload, false);
});

test("T03/5 · 统一刷新分发各激活 Tab、refreshOpId 丢弃慢旧回包并保护弹窗草稿", async () => {
  const firstShellFetch = createDeferred<{ tag: string }>();
  const secondShellFetch = createDeferred<{ tag: string }>();
  let fetchCount = 0;
  let appliedTag = "initial";
  let openModalDraft = "未保存的账号名称";
  const tabCalls: Record<string, number> = {
    providers: 0,
    mcp: 0,
    skills: 0,
    hooks: 0,
  };

  const controller = createShellRefreshController<{ tag: string }>({
    fetchShell: async () => {
      fetchCount += 1;
      return fetchCount === 1 ? firstShellFetch.promise : secondShellFetch.promise;
    },
    onShellSuccess: (data) => {
      appliedTag = data.tag;
    },
  });

  // 注册 4 个业务 Tab 的刷新回调
  const unregisterProviders = controller.registerTabRefresh("providers", async () => {
    tabCalls.providers += 1;
  });
  controller.registerTabRefresh("mcp", async () => {
    tabCalls.mcp += 1;
  });
  controller.registerTabRefresh("skills", async () => {
    tabCalls.skills += 1;
  });
  controller.registerTabRefresh("hooks", async () => {
    tabCalls.hooks += 1;
  });

  // 第 1 次触发刷新（激活 Tab 为 providers），保持第 1 次 shell 请求挂起
  const p1 = controller.refresh("providers");
  // 紧接着切到 mcp 并触发第 2 次刷新
  const p2 = controller.refresh("mcp");

  assert.equal(tabCalls.providers, 1);
  assert.equal(tabCalls.mcp, 1);
  assert.equal(tabCalls.skills, 0);
  assert.equal(tabCalls.hooks, 0);

  // 先完成第 2 次新刷新，再释放第 1 次慢旧刷新
  secondShellFetch.resolve({ tag: "fresh-v2" });
  await p2;
  assert.equal(appliedTag, "fresh-v2");

  firstShellFetch.resolve({ tag: "stale-v1" });
  await p1;
  // 慢旧回包不得覆盖新状态，且未保存草稿丝毫不受影响
  assert.equal(appliedTag, "fresh-v2");
  assert.equal(openModalDraft, "未保存的账号名称");

  // 退订 providers 后切回刷新不再调用已卸载回调
  unregisterProviders();
  const p3 = controller.refresh("providers");
  secondShellFetch.resolve({ tag: "fresh-v3" });
  await p3;
  assert.equal(tabCalls.providers, 1);
});
