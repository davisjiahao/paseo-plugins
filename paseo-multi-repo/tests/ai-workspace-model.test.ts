// Batch 2：对话内轻量规划确认卡 + 36px 进度/失败条、设置草稿校验、放弃守卫与下线大屏回归单测
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  AiWorkspaceSettingsSchema,
  WorkspacePlanRepoSchema,
  type GetPlanningStateOutput,
  type MultiRepoMeta,
  type PlanningProgressEvent,
  type WorkspacePlanRepo,
} from "../shared/schema";
import {
  MAX_REQUIREMENT_TEXT_LENGTH,
  aiSettingsToFormDraft,
  applyPlanningProgressEvent,
  beginPlanningMutation,
  beginPlanningRefresh,
  buildPlanningConfirmSubmitDecision,
  canCancelBatchProvision,
  createPlanningPanelSyncState,
  evaluateAbandonEmptyGuard,
  hasActiveWorkspaceSession,
  initPlanningViewState,
  isBatchProvisionAllDone,
  reconcilePlanningMutationResult,
  reconcilePlanningProgressEvent,
  reconcilePlanningRefreshResult,
  resetPlanningPanelSyncState,
  resolveEffectivePlanningPhase,
  resolveFailedBarAction,
  resolvePlanningChatBarViewMode,
  resolvePlanningStatusPill,
  sanitizePlanningError,
  shouldAcceptPlanningRefreshError,
  syncDraftReposWithPlanVersion,
  togglePlanRepoSelected,
  validateAiSettingsDraft,
  validateDraftPlanReposForCommit,
} from "../client/wizard/ai-workspace-model";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makePlanRepo(overrides: Partial<WorkspacePlanRepo> = {}): WorkspacePlanRepo {
  return WorkspacePlanRepoSchema.parse({
    key: "r-uranus",
    alias: "uranus",
    serviceName: "uranus",
    sourceKind: "registered",
    projectId: "proj-uranus",
    repoRoot: "/repos/uranus",
    baseBranch: "main",
    branch: "feat/channel-discount",
    branchMode: "branch-off",
    role: "write",
    selected: true,
    ...overrides,
  });
}

function makeBaseMeta(overrides: Partial<MultiRepoMeta> = {}): MultiRepoMeta {
  return {
    version: 1,
    kind: "multi-repo",
    slug: "channel-discount",
    rootDir: "/tmp/ws-channel-discount",
    repos: [],
    reviewedHashes: {},
    serviceAuditLog: [],
    planningOrigin: "ai-session",
    planningPhase: "proposal_ready",
    planningSession: { agentId: "ag-plan-1", status: "active" },
    pendingPlan: {
      planVersion: 1,
      summary: "电销报价接口增加渠道折扣透传字段",
      repos: [
        makePlanRepo(),
        makePlanRepo({
          key: "r-mcp",
          alias: "insurance-mcp-server",
          serviceName: "insurance-mcp-server",
          repoRoot: "/repos/insurance-mcp-server",
          role: "downstream-verify",
          branchMode: "checkout-branch",
          baseBranch: "release/1.0",
        }),
      ],
      updatedAt: "2026-12-23T08:00:00.000Z",
    },
    ...overrides,
  };
}

test("1. AI 设置草稿校验：合法与空配置放行，含凭据/非法 gitUrl 拦截且零凭据回显", () => {
  assert.equal(MAX_REQUIREMENT_TEXT_LENGTH, 20_000);
  const defaultDraft = aiSettingsToFormDraft(AiWorkspaceSettingsSchema.parse({}));
  const okDefault = validateAiSettingsDraft(defaultDraft);
  assert.equal(okDefault.ok, true);

  const secretToken = "ghp_SecretToken999999";
  const credResult = validateAiSettingsDraft({
    ...defaultDraft,
    serviceCatalog: [
      {
        alias: "order",
        name: "订单服务",
        description: "",
        gitUrl: `https://alice:${secretToken}@github.com/acme/order.git`,
        defaultBaseBranch: "main",
        localPath: "",
      },
    ],
  });
  assert.equal(credResult.ok, false);
  if (!credResult.ok) {
    assert.equal(credResult.error.includes(secretToken), false, "错误消息严禁回显明文凭据");
  }

  const validCatalog = validateAiSettingsDraft({
    ...defaultDraft,
    requireServiceMapSource: true,
    serviceCatalog: [
      {
        alias: "order",
        name: "订单服务",
        description: "核心订单",
        gitUrl: "https://github.com/acme/order.git",
        defaultBaseBranch: "main",
        localPath: "/repos/order",
      },
    ],
  });
  assert.equal(validCatalog.ok, true);
  if (validCatalog.ok) {
    assert.equal(validCatalog.value.requireServiceMapSource, true);
    assert.equal(validCatalog.value.serviceCatalog[0]?.alias, "order");
  }
});

test("2. 提案就绪确认卡：勾选透传原 role/baseBranch/branchMode、外部工单开关、多仓 approve 与 0 仓 unlock", () => {
  const meta = makeBaseMeta();
  const initialDraft = syncDraftReposWithPlanVersion(null, meta.pendingPlan);
  assert.ok(initialDraft);
  assert.equal(initialDraft.repos.length, 2);

  // 多仓确认 + 开启外部工单：透传原 role / baseBranch / branchMode
  const multiDecision = buildPlanningConfirmSubmitDecision({
    workspaceId: "ws-1",
    meta,
    draftRepos: initialDraft.repos,
    manualOverrideConfirmed: false,
    createExternalIssue: true,
    externalProjectAlias: "mcp-rd",
    externalIssueTitle: "电销报价支持渠道折扣",
  });
  assert.equal(multiDecision.mode, "approve_and_commit");
  if (multiDecision.mode === "approve_and_commit") {
    assert.equal(multiDecision.payload.workspaceId, "ws-1");
    assert.equal(multiDecision.payload.expectedPlanVersion, 1);
    assert.equal(multiDecision.payload.createExternalIssue, true);
    assert.equal(multiDecision.payload.externalProjectAlias, "mcp-rd");
    assert.equal(multiDecision.payload.repos?.[0]?.role, "write");
    assert.equal(multiDecision.payload.repos?.[1]?.role, "downstream-verify");
    assert.equal(multiDecision.payload.repos?.[1]?.baseBranch, "release/1.0");
    assert.equal(multiDecision.payload.repos?.[1]?.branchMode, "checkout-branch");
  }

  // 已绑定外部工单时，不再重复创建外部父单
  const boundDecision = buildPlanningConfirmSubmitDecision({
    workspaceId: "ws-1",
    meta: makeBaseMeta({ externalIssueIdentifier: "INS-888" }),
    draftRepos: initialDraft.repos,
    manualOverrideConfirmed: false,
    createExternalIssue: true,
    externalProjectAlias: "mcp-rd",
    externalIssueTitle: "已绑单需求",
  });
  assert.equal(boundDecision.mode, "approve_and_commit");
  if (boundDecision.mode === "approve_and_commit") {
    assert.equal(boundDecision.payload.createExternalIssue, false);
  }

  // 开启外部工单但未选项目时明确阻断，绝不静默放行
  const missingProjectDecision = buildPlanningConfirmSubmitDecision({
    workspaceId: "ws-1",
    meta,
    draftRepos: initialDraft.repos,
    manualOverrideConfirmed: false,
    createExternalIssue: true,
    externalProjectAlias: "",
    externalIssueTitle: "缺项目",
  });
  assert.equal(missingProjectDecision.mode, "blocked");

  // 全部取消勾选（0 仓）自动路由至 unlock_zero_repo（调用 unlockPlanningSessionRpc）
  let repos = togglePlanRepoSelected(initialDraft.repos, "r-uranus");
  repos = togglePlanRepoSelected(repos, "r-mcp");
  assert.equal(validateDraftPlanReposForCommit(repos).valid, false);
  const zeroRepoDecision = buildPlanningConfirmSubmitDecision({
    workspaceId: "ws-1",
    meta,
    draftRepos: repos,
    manualOverrideConfirmed: false,
    createExternalIssue: true,
    externalProjectAlias: "mcp-rd",
    externalIssueTitle: "0 仓跳过拉仓",
  });
  assert.equal(zeroRepoDecision.mode, "unlock_zero_repo");

  // 纯外链阻断未勾选人工确认时阻断，勾选后放行
  const blockedMeta = makeBaseMeta({
    pendingPlan: { ...meta.pendingPlan!, externalLinkBlocked: true },
  });
  const blockedDecision = buildPlanningConfirmSubmitDecision({
    workspaceId: "ws-1",
    meta: blockedMeta,
    draftRepos: initialDraft.repos,
    manualOverrideConfirmed: false,
    createExternalIssue: false,
    externalProjectAlias: "",
    externalIssueTitle: "纯外链",
  });
  assert.equal(blockedDecision.mode, "blocked");
  const overriddenDecision = buildPlanningConfirmSubmitDecision({
    workspaceId: "ws-1",
    meta: blockedMeta,
    draftRepos: initialDraft.repos,
    manualOverrideConfirmed: true,
    createExternalIssue: false,
    externalProjectAlias: "",
    externalIssueTitle: "纯外链",
  });
  assert.equal(overriddenDecision.mode, "approve_and_commit");
});

test("3. 36px 进度条取消、终态自动消失与失败条重试/回退/错误脱敏", () => {
  const provisioningMeta = makeBaseMeta({
    planningPhase: "provisioning",
    batchProgress: {
      txnId: "txn-1",
      status: "running",
      total: 3,
      completed: 1,
      currentRepo: "insurance-mcp-server",
      steps: [
        { alias: "uranus", status: "done" },
        { alias: "insurance-mcp-server", status: "attaching" },
        { alias: "order-svc", status: "pending" },
      ],
      updatedAt: "2026-12-23T08:01:00.000Z",
    },
  });

  assert.equal(
    resolvePlanningChatBarViewMode({
      phase: "provisioning",
      meta: provisioningMeta,
      collapsedProposal: false,
      failedFallbackToProposal: false,
    }),
    "provisioning",
  );
  assert.equal(canCancelBatchProvision("provisioning", provisioningMeta.batchProgress), true);
  assert.deepEqual(resolvePlanningStatusPill(provisioningMeta), {
    phase: "provisioning",
    label: "准备仓库 1/3",
    icon: "RefreshCw",
  });

  // done === total 瞬间立即进入 ready 并自动消失
  const allDoneBatch = {
    txnId: "txn-1",
    status: "running" as const,
    total: 2,
    completed: 2,
    steps: [
      { alias: "uranus", status: "done" as const },
      { alias: "insurance-mcp-server", status: "done" as const },
    ],
    updatedAt: "2026-12-23T08:02:00.000Z",
  };
  assert.equal(isBatchProvisionAllDone(allDoneBatch), true);
  assert.equal(resolveEffectivePlanningPhase("provisioning", allDoneBatch), "ready");
  assert.equal(canCancelBatchProvision("provisioning", allDoneBatch), false);
  assert.equal(
    resolvePlanningChatBarViewMode({
      phase: "provisioning",
      meta: makeBaseMeta({ planningPhase: "provisioning", batchProgress: allDoneBatch }),
      collapsedProposal: false,
      failedFallbackToProposal: false,
    }),
    "hidden",
  );
  assert.equal(resolvePlanningStatusPill(makeBaseMeta({ planningPhase: "ready" })), null);

  // 拉仓失败：retryKind=approve_plan、可回退确认卡、凭据脱敏
  const batchFailedMeta = makeBaseMeta({
    planningPhase: "failed",
    batchProgress: {
      txnId: "txn-1",
      status: "failed",
      total: 2,
      completed: 1,
      steps: [],
      error: "fetch 超时 Bearer secret_abc123456 token=my-secret-pw",
      updatedAt: "2026-12-23T08:03:00.000Z",
    },
  });
  const batchFailAction = resolveFailedBarAction(batchFailedMeta);
  assert.equal(batchFailAction.retryKind, "approve_plan");
  assert.equal(batchFailAction.canFallbackToProposal, true);
  assert.equal(batchFailAction.errorText.includes("secret_abc123456"), false);
  assert.equal(batchFailAction.errorText.includes("my-secret-pw"), false);
  assert.match(batchFailAction.errorText, /\[REDACTED\]/);

  // 失败态点击 [回退] 回到 proposal_ready 确认卡
  assert.equal(
    resolvePlanningChatBarViewMode({
      phase: "failed",
      meta: batchFailedMeta,
      collapsedProposal: false,
      failedFallbackToProposal: true,
    }),
    "proposal_ready",
  );

  // 规划会话本身失败（无拉仓失败）：retryKind=retry_planning_session
  const sessionFailedMeta = makeBaseMeta({
    planningPhase: "failed",
    pendingPlan: undefined,
    planningSession: { status: "failed", error: "规划 Agent 启动超时 sk-test-9876543210" },
  });
  const sessionFailAction = resolveFailedBarAction(sessionFailedMeta);
  assert.equal(sessionFailAction.retryKind, "retry_planning_session");
  assert.equal(sessionFailAction.canFallbackToProposal, false);
  assert.equal(sessionFailAction.errorText.includes("sk-test-9876543210"), false);

  assert.equal(sanitizePlanningError("", "默认报错"), "默认报错");
  assert.equal(
    sanitizePlanningError(
      new Error(
        "Request failed: [EXTERNAL_KICKOFF_UNAVAILABLE] 当前宿主未连接外部工单服务 requestType=multi_repo.retry_planning_session code=INTERNAL_ERROR",
      ),
      "默认报错",
    ),
    "[EXTERNAL_KICKOFF_UNAVAILABLE] 当前宿主未连接外部工单服务",
  );
  assert.equal(
    sanitizePlanningError(
      "Request failed: 调用异常 Bearer top_secret_xyz requestType=plugin.rpc code=E_FAIL",
      "默认报错",
    ),
    "调用异常 Bearer [REDACTED]",
  );
  assert.equal(
    sanitizePlanningError("Request failed:  requestType=a.b code=ERR", "默认报错"),
    "默认报错",
  );
  assert.equal(sanitizePlanningError("普通业务错误：请检查分支名", "默认报错"), "普通业务错误：请检查分支名");
});

test("4. 实时订阅与并发 RPC 竞态协调：迟到旧回包绝不覆盖 completed 终态，跨仓事件严格隔离", () => {
  const wsA = "ws-sync-a";
  let sync = createPlanningPanelSyncState(wsA);
  const started = beginPlanningRefresh(sync);
  sync = started.nextState;

  // 未初始化期间到达的事件不得误杀首次 getPlanningState 回包
  const earlyEvent: PlanningProgressEvent = {
    workspaceId: wsA,
    type: "session_updated",
    planningPhase: "planning",
    updatedAt: "2026-12-23T08:00:01.000Z",
  };
  assert.equal(reconcilePlanningProgressEvent(sync, earlyEvent).applied, false);

  const refreshOut: GetPlanningStateOutput = {
    workspaceId: wsA,
    planningOrigin: "ai-session",
    planningPhase: "proposal_ready",
    meta: makeBaseMeta(),
  };
  const appliedRefresh = reconcilePlanningRefreshResult(sync, started.request, refreshOut);
  assert.equal(appliedRefresh.applied, true);
  sync = appliedRefresh.nextState;
  assert.equal(initPlanningViewState(refreshOut).planningPhase, "proposal_ready");

  // 发起 approveAndCommit 前记录 mutationEpoch
  const mutReq = beginPlanningMutation(sync);
  // 推送先于 RPC 回包到达 completed 终态
  const completedEvent: PlanningProgressEvent = {
    workspaceId: wsA,
    type: "completed",
    planningPhase: "ready",
    repos: [
      {
        id: "r1",
        projectId: "p1",
        alias: "uranus",
        repoRoot: "/repos/uranus",
        worktreePath: "/tmp/wt/uranus",
        branch: "feat/channel-discount",
        baseBranch: "main",
      },
    ],
    updatedAt: "2026-12-23T08:00:05.000Z",
  };
  const appliedCompleted = reconcilePlanningProgressEvent(sync, completedEvent);
  assert.equal(appliedCompleted.applied, true);
  sync = appliedCompleted.nextState;
  assert.equal(sync.viewState?.planningPhase, "ready");
  assert.equal(sync.viewState?.meta.repos.length, 1);

  // 迟到的 provisioning 回包被丢弃，不覆盖已到达的 ready 终态
  const staleMut = reconcilePlanningMutationResult(sync, mutReq, {
    planningPhase: "provisioning",
    meta: makeBaseMeta({ planningPhase: "provisioning" }),
  });
  assert.equal(staleMut.applied, false);
  assert.equal(sync.viewState?.planningPhase, "ready");

  // 跨仓事件被严格隔离
  const otherWsView = applyPlanningProgressEvent(sync.viewState, {
    workspaceId: "ws-other",
    type: "failed",
    planningPhase: "failed",
    updatedAt: "2026-12-23T08:00:06.000Z",
  });
  assert.equal(otherWsView?.planningPhase, "ready");

  // 切仓重置后旧查询失败被忽略
  const nextSync = resetPlanningPanelSyncState(sync, "ws-sync-b");
  assert.equal(shouldAcceptPlanningRefreshError(nextSync, started.request), false);
});

test("5. 放弃空多仓守卫与已解锁/活跃会话识别", () => {
  assert.equal(hasActiveWorkspaceSession(makeBaseMeta({ planningSession: { status: "unlocked", agentId: "ag-u" } })), true);
  assert.equal(hasActiveWorkspaceSession(makeBaseMeta({ planningSession: { status: "archived" }, devLeadSession: { status: "active", agentId: "ag-lead" } })), true);
  assert.equal(hasActiveWorkspaceSession(makeBaseMeta({ planningSession: { status: "failed" } })), false);

  const needAck = evaluateAbandonEmptyGuard({
    hasActivePlanningSession: true,
    hasPendingPlan: true,
    planningPhase: "proposal_ready",
    riskAcknowledged: false,
    isSubmitting: false,
  });
  assert.equal(needAck.requiresRiskAck, true);
  assert.equal(needAck.canConfirm, false);
  assert.equal(needAck.preferCancelFocus, true);
  assert.equal(needAck.allowEnterConfirm, false);

  const confirmed = evaluateAbandonEmptyGuard({
    hasActivePlanningSession: true,
    hasPendingPlan: true,
    planningPhase: "proposal_ready",
    riskAcknowledged: true,
    isSubmitting: false,
  });
  assert.equal(confirmed.canConfirm, true);

  const blockedDuringProvision = evaluateAbandonEmptyGuard({
    hasActivePlanningSession: false,
    hasPendingPlan: false,
    planningPhase: "provisioning",
    riskAcknowledged: true,
    isSubmitting: false,
  });
  assert.equal(blockedDuringProvision.canConfirm, false);
});

test("6. Batch 2 静态门禁：下线 4566 行独立规划大屏、零内部 host 导入、<=600 行、防连点锁与零 HTML/嵌套 Pressable", () => {
  // 旧 4566 行规划大屏与 2291 行旧 AI 面板必须均已物理删除
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, "client", "wizard", "MultiRepoPlanningPanel.tsx")), false);
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, "client", "wizard", "AiWorkspacePanel.tsx")), false);

  const chatBarPath = path.join(PLUGIN_ROOT, "client", "wizard", "PlanningChatBar.tsx");
  const chatBarSrc = fs.readFileSync(chatBarPath, "utf8");
  const abandonSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "client", "wizard", "AbandonEmptyWorkspaceModal.tsx"), "utf8");
  const sidebarSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "client", "sidebar", "MultiRepoSidebar.tsx"), "utf8");
  const changesSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "client", "changes", "MultiRepoChangesPanel.tsx"), "utf8");
  const headerBtnSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "client", "changes", "header-button.ts"), "utf8");
  const indexSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "index.client.tsx"), "utf8");

  // 1) 行数与公开导入门禁
  const lineCount = chatBarSrc.split(/\r?\n/).length;
  assert.ok(lineCount <= 600, `PlanningChatBar.tsx 行数(${lineCount})不得超过 600 行`);
  for (const [name, src] of [
    ["PlanningChatBar.tsx", chatBarSrc],
    ["AbandonEmptyWorkspaceModal.tsx", abandonSrc],
    ["index.client.tsx", indexSrc],
  ] as const) {
    assert.equal(src.includes("@getpaseo/plugin/client/host"), false, `${name} 严禁导入 @getpaseo/plugin/client/host`);
  }

  // 2) PlanningChatBar 必须复用 AbandonEmptyWorkspaceModal、内置同步防连点锁、脱敏错误 toast、36px 进度条与零 HTML/window/嵌套 Pressable
  assert.match(chatBarSrc, /<AbandonEmptyWorkspaceModal\b/);
  assert.equal(chatBarSrc.includes("abandonEmptyWorkspaceRpc"), false, "PlanningChatBar 必须经二次确认弹窗放弃空多仓");
  assert.match(chatBarSrc, /inFlightRef\.current/);
  assert.match(chatBarSrc, /toast\.error\(sanitizePlanningError\(/);
  assert.match(chatBarSrc, /height:\s*36/);
  const htmlTagRegex = /<(?:div|span|p|button|input|textarea|select|option|form|ul|ol|li|a|table|thead|tbody|tr|td|th|h[1-6]|img|label|section|header|footer|nav)\b/i;
  assert.equal(htmlTagRegex.test(chatBarSrc), false, "PlanningChatBar.tsx 不得包含 HTML DOM 标签");
  assert.equal(/\b(?:window|document)\./.test(chatBarSrc), false, "PlanningChatBar.tsx 不得引用 window./document.");
  const pressables = chatBarSrc.match(/<Pressable\b[^>]*\/?>|<\/Pressable>/g) ?? [];
  let depth = 0;
  let maxDepth = 0;
  for (const tok of pressables) {
    if (tok.startsWith("</Pressable")) depth -= 1;
    else if (!tok.endsWith("/>")) {
      depth += 1;
      if (depth > maxDepth) maxDepth = depth;
    }
  }
  assert.equal(depth, 0);
  assert.ok(maxDepth <= 1, `PlanningChatBar.tsx 检测到嵌套 <Pressable>（最大深度 ${maxDepth}）`);

  // 3) index.client.tsx / MultiRepoSidebar.tsx / MultiRepoChangesPanel.tsx / header-button.ts 彻底清理旧规划大屏与强跳看门狗
  assert.equal(indexSrc.includes("MULTI_REPO_PLANNING_SCREEN_ID"), false);
  assert.equal(indexSrc.includes("MULTI_REPO_PLANNING_PANEL_ID"), false);
  assert.equal(indexSrc.includes("PendingPlanningNavigation"), false);
  assert.equal(indexSrc.includes("openPlanningPanel"), false);
  assert.match(indexSrc, /addChatFooterItem/);
  assert.match(indexSrc, /addComposerPillItem/);

  assert.equal(sidebarSrc.includes("onOpenPlanningPanel"), false, "MultiRepoSidebar 不得再接收或调用 onOpenPlanningPanel");
  assert.match(sidebarSrc, /<AbandonEmptyWorkspaceModal\b/);
  assert.equal(changesSrc.includes("MultiRepoPlanningPanel"), false, "MultiRepoChangesPanel 不得再挂载旧规划大屏");
  assert.equal(headerBtnSrc.includes("multi-repo-planning-shortcut"), false, "header-button.ts 不得再注册旧规划大屏按钮");
});
