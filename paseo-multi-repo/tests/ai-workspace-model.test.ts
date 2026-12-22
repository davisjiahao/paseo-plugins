// 改动原因：新增 MRA-001 T4 前端纯模型与状态机 TDD 单测套件；业务背景：覆盖 TC-MRA001-01..03, 14..16, 36, 38 及 6 态流转、防抖乱序保护、纯外链阻断解除与分界点后告警态；影响范围：client/wizard/ai-workspace-model.ts 及设置校验纯函数
import assert from "node:assert/strict"; // 引入 Node 严格断言库
import fs from "node:fs"; // 引入文件系统用于 TC-MRA001-38 静态检查 Client SDK 公开导入路径
import path from "node:path"; // 引入路径工具定位客户端源码文件
import test from "node:test"; // 引入 Node 内置测试运行器与全仓既有测试保持一致
import { fileURLToPath } from "node:url"; // 将 ESM 模块 URL 解析为本地路径
import {
  AiPlanWatchInputSchema, // 引入共享规划订阅入参 Schema 对齐校验边界
  evaluatePlanGate, // 引入共享门控函数核验两端裁定一致
  type AiPlanEvent, // 引入规划流事件类型
  type AiProvisionEvent, // 引入落盘流事件类型
  type WorkspacePlan, // 引入规划方案类型
  type WorkspacePlanRepo, // 引入单仓规划条目类型
} from "../shared/schema"; // 从零宿主依赖共享 Schema 模块导入
import {
  MAX_REQUIREMENT_TEXT_LENGTH, // 需求输入最大合法字符数常量（20000）
  aiWorkspaceReducer, // 6 态核心纯 reducer
  applyPlanningProgressEvent, // MRA-002：实时进度增量合入与切仓防串态纯函数
  beginPlanningMutation, // QA + CR P1-4：变更 RPC 发起前捕获 mutationEpoch
  beginPlanningRefresh, // QA + CR P1-4：初始化查询发起前推进 refreshEpoch
  buildOpenWorkspaceTarget, // 改动原因：引入工作区导航目标构造器（CR-P1-01）；业务背景：锁死与手动创建一致的 { workspaceId, serverId } 契约；影响范围：tests/ai-workspace-model.test.ts
  canConfirmProvision, // 是否允许点击确认创建选择器
  canResendLead, // 是否允许分界点后幂等重发首条 Lead 消息选择器
  canSubmitPlan, // 是否允许提交规划选择器
  createInitialAiWorkspaceState, // 创建初始向导状态工厂函数
  createPlanningPanelSyncState, // QA + CR P1-4：规划面板双序号状态协调初始化
  derivePlanningPanelActions, // MRA-002：五阶段动作矩阵衍生函数
  evaluateAbandonEmptyGuard, // Batch 1：放弃空多仓二次确认守卫
  extractRequirementPreview, // Batch 1：需求预览与 [DCHAT_TOPIC] 协议折叠
  getPostCommitLeadBanner, // 分界点后 Lead 状态告警文案派生器
  hasActiveAiJob, // 改动原因：引入活跃 AI 订阅判定选择器（CR-P1-02）；业务背景：核验规划/落盘快照常驻与终态清空语义；影响范围：tests/ai-workspace-model.test.ts
  hasActiveWorkspaceSession, // CR P1-2：放弃空工作区活跃会话（含 unlocked/devLead）风险门控
  shouldDelegateWorkspaceNavigationToPlanningPanel, // QA D-01：桌面端是否委托规划面板跳转工作区
  initPlanningViewState, // MRA-002：规划面板状态初始化
  isPureExternalLinkRequirement, // Batch 1：纯外链需求检测
  reconcilePlanningMutationResult, // QA + CR P1-4：变更回包防覆盖协调
  reconcilePlanningProgressEvent, // QA + CR P1-4：实时事件防误杀初始化与推进 mutationEpoch
  reconcilePlanningRefreshResult, // QA + CR P1-4：初始查询回包防丢弃/防回退协调
  resetPlanningPanelSyncState, // QA + CR P1-4：切仓或重置面板协调状态
  resolveInitialEntryMode, // 双通道入口模式解析函数（params.entry / URL ?entry=ai / 旧 setId）
  shouldAcceptPlanningRefreshError, // 刷新失败错误归属判断纯函数
  shouldRoutePlanningToScreen, // CR P1-7：Compact/移动端规划入口路由判定
  syncDraftReposWithPlanVersion, // MRA-002：提案版本号草稿同步
  togglePlanRepoSelected, // MRA-002：提案仓库勾选切换
  updatePlanRepoField, // MRA-002：提案仓库行字段编辑
  validateAiSettingsDraft, // 插件设置页 AI 配置草稿校验函数（拦截凭据 URL）
  validateDraftPlanReposForCommit, // MRA-002：提交建仓前提案校验
  validateRequirementText, // 需求输入 1..20000 字符边界校验函数
} from "../client/wizard/ai-workspace-model"; // 从待实现的 T4 前端纯模型导入

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."); // 定位 paseo-multi-repo 插件根目录

// 构造可复用的无阻断规划单仓夹具，便于各用例按需覆盖字段
function makeRepo(overrides: Partial<WorkspacePlanRepo> = {}): WorkspacePlanRepo {
  return {
    key: "r-orders", // 稳定唯一仓键
    selected: true, // 默认勾选
    serviceName: "orders-service", // 服务名
    alias: "orders", // 合法子仓别名
    sourceKind: "registered", // 默认已注册来源
    projectId: "proj-orders", // 项目 ID
    repoRoot: "/tmp/repos/orders", // 本地仓根路径
    gitUrl: null, // 本地已注册无需远端 URL
    branchMode: "branch-off", // 默认基于基线新建分支
    baseBranch: "main", // 基线分支
    branch: "feat/mra-demo", // 目标分支
    reason: "涉及订单核心逻辑", // 推荐理由
    availableLocalBranches: ["main"], // 本地分支列表
    availableRemoteBranches: ["origin/main"], // 远端分支列表
    occupiedByWorktrees: {}, // 无 worktree 占用
    blockingIssues: [], // 默认零阻断
    ...overrides, // 应用用例覆写
  };
}

// 构造可复用的完整规划方案夹具
function makePlan(overrides: Partial<WorkspacePlan> = {}): WorkspacePlan {
  return {
    requirementText: "为订单服务与支付服务增加优惠券核销字段", // 实质性需求正文
    requirementSummary: "跨订单与支付服务新增优惠券核销字段并联动校验", // 脱敏摘要
    hasSubstantiveText: true, // 默认含实质正文
    externalOnlyFailedResolvedByUser: false, // 默认未人工解除纯外链失败阻断
    externalRefs: [], // 默认无外链
    title: "优惠券核销联调", // 建议标题
    slug: "coupon-verify", // 合法 slug
    workspaceKind: "multi", // 默认多仓
    workspaceKindLockedMulti: false, // 默认未锁定多仓
    repos: [
      makeRepo(), // 仓 1：orders
      makeRepo({
        key: "r-payment", // 仓 2：payment
        serviceName: "payment-service", // 服务名
        alias: "payment", // 别名
        projectId: "proj-payment", // 项目 ID
        repoRoot: "/tmp/repos/payment", // 路径
        reason: "同步扣减优惠券金额", // 理由
      }),
    ],
    globalBlockingIssues: [], // 默认零全局阻断
    warnings: [], // 默认零告警
    ...overrides, // 应用用例覆写
  };
}

test("TC-MRA001-01: 双通道入口解析支持 params.entry=ai、URL ?entry=ai 与旧 setId 兼容，且保留草稿", () => {
  // 1. params.entry="ai" 最高优先级直达 AI 模式
  assert.equal(resolveInitialEntryMode({ params: { entry: "ai" }, search: "" }), "ai");
  // 2. 仅 URL query ?entry=ai 兜底直达 AI 模式（GAP-03）
  assert.equal(resolveInitialEntryMode({ params: {}, search: "?foo=1&entry=ai" }), "ai");
  // 3. params.entry="manual" 覆盖 URL query
  assert.equal(resolveInitialEntryMode({ params: { entry: "manual" }, search: "?entry=ai" }), "manual");
  // 4. 旧 setId 参数不带 entry=ai 时保持手动模式零回归
  assert.equal(resolveInitialEntryMode({ params: { setId: "set-legacy" }, search: "" }), "manual");
  // 5. 缺省保持手动模式（不破坏 MRW-001 既有行为）
  assert.equal(resolveInitialEntryMode({ params: {}, search: "" }), "manual");

  // 验证草稿与配置在状态对象中稳定保留
  let state = createInitialAiWorkspaceState(); // 初始化状态
  state = aiWorkspaceReducer(state, { type: "SET_REQUIREMENT_TEXT", text: "重构订单退款流" }); // 填写草稿
  state = aiWorkspaceReducer(state, { type: "SET_AUTO_CREATE", value: true }); // 勾选免确认
  assert.equal(state.requirementText, "重构订单退款流"); // 草稿保留
  assert.equal(state.autoCreate, true); // 开关状态保留
});

test("TC-MRA001-02: 需求文本 1..20000 字符边界校验与共享 Schema 后置 trim 口径严格一致", () => {
  assert.equal(MAX_REQUIREMENT_TEXT_LENGTH, 20_000); // 确认常量为 20000

  const emptyRes = validateRequirementText(""); // 空串
  assert.equal(emptyRes.valid, false); // 阻断
  assert.equal(emptyRes.code, "empty"); // 精确错误码
  assert.equal(AiPlanWatchInputSchema.safeParse({ jobId: "j1", requirementText: "" }).success, false); // Schema 一致拒绝

  const blankRes = validateRequirementText("   \n\t  "); // 纯空白
  assert.equal(blankRes.valid, false); // 阻断
  assert.equal(blankRes.code, "empty"); // 精确错误码
  assert.equal(AiPlanWatchInputSchema.safeParse({ jobId: "j1", requirementText: "   \n\t  " }).success, false); // Schema 一致拒绝

  const exact20k = "a".repeat(20_000); // 恰 20000 字符
  const exactRes = validateRequirementText(exact20k); // 校验
  assert.equal(exactRes.valid, true); // 放行
  assert.equal(exactRes.trimmedLength, 20_000); // 长度准确
  assert.equal(AiPlanWatchInputSchema.safeParse({ jobId: "j1", requirementText: exact20k }).success, true); // Schema 一致放行

  const padded20k = `  \n${exact20k}\t `; // 加首尾空白后 trim 恰为 20000 字符
  const paddedRes = validateRequirementText(padded20k); // 校验
  assert.equal(paddedRes.valid, true); // 放行
  assert.equal(paddedRes.trimmedLength, 20_000); // 长度准确
  assert.equal(AiPlanWatchInputSchema.safeParse({ jobId: "j1", requirementText: padded20k }).success, true); // Schema 一致放行

  const over20k = "a".repeat(20_001); // 20001 字符超限
  const overRes = validateRequirementText(over20k); // 校验
  assert.equal(overRes.valid, false); // 阻断
  assert.equal(overRes.code, "too_long"); // 超长错误码
  assert.equal(AiPlanWatchInputSchema.safeParse({ jobId: "j1", requirementText: over20k }).success, false); // Schema 一致拒绝

  // 状态机层守卫：非法输入禁止进入 Planning
  const invalidState = aiWorkspaceReducer(createInitialAiWorkspaceState(), { type: "SET_REQUIREMENT_TEXT", text: over20k }); // 设置超长文本
  assert.equal(canSubmitPlan(invalidState), false); // 按钮禁用
  const afterAttempt = aiWorkspaceReducer(invalidState, { type: "START_PLAN", jobId: "plan-over" }); // 尝试提交
  assert.equal(afterAttempt.phase, "InputReady"); // 保持输入态不发起 PlanJob
  assert.equal(afterAttempt.activePlanJobId, null); // 订阅数为 0
});

test("TC-MRA001-03: 规划取消、失败、超时均回到 InputReady 并完整保留原始草稿，且丢弃过期旧任务事件", () => {
  let state = aiWorkspaceReducer(createInitialAiWorkspaceState(), {
    type: "SET_REQUIREMENT_TEXT",
    text: "优化支付回调幂等校验", // 原始输入草稿
  });
  state = aiWorkspaceReducer(state, { type: "START_PLAN", jobId: "plan-1" }); // 启动任务 1
  assert.equal(state.phase, "Planning"); // 进入规划态
  assert.equal(state.activePlanJobId, "plan-1"); // 记录活跃任务 ID

  // 推送进度事件
  const progressEvent: AiPlanEvent = {
    type: "progress",
    jobId: "plan-1",
    stage: "planning",
    message: "正在匹配服务仓库",
    timestamp: "2026-12-01T14:00:00.000Z",
  };
  state = aiWorkspaceReducer(state, { type: "PLAN_EVENT", event: progressEvent });
  assert.equal(state.planStages.length, 1); // 记录阶段进度

  // 模拟过期旧任务事件到达，不得覆盖当前状态
  state = aiWorkspaceReducer(state, {
    type: "PLAN_EVENT",
    event: { type: "failed", jobId: "plan-stale-0", code: "timeout", message: "旧任务超时" },
  });
  assert.equal(state.phase, "Planning"); // 保持原态
  assert.equal(state.planError, null); // 未受污染

  // 主动取消终态回到 InputReady 并保留草稿
  state = aiWorkspaceReducer(state, {
    type: "PLAN_EVENT",
    event: { type: "cancelled", jobId: "plan-1", message: "已取消规划" },
  });
  assert.equal(state.phase, "InputReady"); // 回到输入态
  assert.equal(state.activePlanJobId, null); // 清理活跃任务 ID
  assert.equal(state.requirementText, "优化支付回调幂等校验"); // 原始草稿 100% 保留
  assert.equal(state.planNotice, "已取消规划"); // 展示取消提示

  // 再次启动并触发硬超时失败：区分超时与格式错，不记为 cancelled
  state = aiWorkspaceReducer(state, { type: "START_PLAN", jobId: "plan-2" });
  state = aiWorkspaceReducer(state, {
    type: "PLAN_EVENT",
    event: { type: "failed", jobId: "plan-2", code: "timeout", message: "规划超时，请重试" },
  });
  assert.equal(state.phase, "InputReady"); // 回到输入态
  assert.equal(state.planError?.code, "timeout"); // 精确区分超时错误码
  assert.equal(state.requirementText, "优化支付回调幂等校验"); // 草稿原样保留
});

test("TC-MRA001-14: 预览编辑支持单/多仓切换、仓库增删改、乱序水合响应丢弃与阻断清零后恢复确认", () => {
  const plan = makePlan(); // 2 仓无阻断方案
  const gate = evaluatePlanGate(plan, false); // D-01 -> PreviewReady
  let state = aiWorkspaceReducer(createInitialAiWorkspaceState(), { type: "SET_REQUIREMENT_TEXT", text: plan.requirementText });
  state = aiWorkspaceReducer(state, { type: "START_PLAN", jobId: "plan-14" });
  state = aiWorkspaceReducer(state, {
    type: "PLAN_EVENT",
    event: { type: "plan_ready", jobId: "plan-14", plan, gate, usedProvider: "codex", usedModeId: "read-only" },
  });
  assert.equal(state.phase, "PreviewReady"); // 默认停预览
  assert.equal(canConfirmProvision(state), true); // 可确认

  // 取消勾选第 2 仓，仅剩 1 仓时自动推导为 single
  state = aiWorkspaceReducer(state, { type: "TOGGLE_REPO_SELECTED", repoKey: "r-payment", selected: false });
  assert.equal(state.plan?.workspaceKind, "single"); // 仅 1 仓默认 single
  assert.equal(state.dirtySinceHydrate, true); // 标记待服务端水合重算
  assert.equal(canConfirmProvision(state), false); // 待水合完成前禁确认，避免陈旧预检提交
  const revAfterSingle = state.hydrateRevision; // 记录第 1 次编辑版本号

  // 仅 1 仓时用户手动切换为 multi，锁定 workspaceKindLockedMulti
  state = aiWorkspaceReducer(state, { type: "SET_WORKSPACE_KIND", kind: "multi" });
  assert.equal(state.plan?.workspaceKind, "multi"); // 成功切换多仓
  assert.equal(state.plan?.workspaceKindLockedMulti, true); // 记录锁定标记
  const revAfterMulti = state.hydrateRevision; // 记录第 2 次编辑版本号
  assert.ok(revAfterMulti > revAfterSingle); // 版本号严格递增

  // 注入较早版本的乱序水合响应（revAfterSingle），必须被丢弃不得覆盖新方案
  const stalePlan = makePlan({ workspaceKind: "single", workspaceKindLockedMulti: false });
  state = aiWorkspaceReducer(state, {
    type: "HYDRATE_SUCCEEDED",
    revision: revAfterSingle,
    plan: stalePlan,
    gate: evaluatePlanGate(stalePlan, false),
  });
  assert.equal(state.plan?.workspaceKind, "multi"); // 保持新方案未被覆盖
  assert.equal(state.dirtySinceHydrate, true); // 仍等待最新版本号水合回包

  // 最新版本号水合回包到达且 0 阻断 -> 恢复可确认
  const freshPlan = state.plan!;
  state = aiWorkspaceReducer(state, {
    type: "HYDRATE_SUCCEEDED",
    revision: revAfterMulti,
    plan: freshPlan,
    gate: evaluatePlanGate(freshPlan, false),
  });
  assert.equal(state.dirtySinceHydrate, false); // 已水合同步
  assert.equal(state.phase, "PreviewReady"); // 确认就绪
  assert.equal(canConfirmProvision(state), true); // 恢复确认按钮
});

test("TC-MRA001-15: 纯外链失败且模型预选有效仓时强制 PreviewBlocked，用户显式手选/确认解除后转 PreviewReady", () => {
  // 模型已预选有效仓 A（selected=true、0 仓级阻断），但 hasSubstantiveText=false 且外链失败
  const blockedPlan = makePlan({
    requirementText: "MRA-404", // 仅单号无实质正文
    hasSubstantiveText: false, // 无实质需求正文
    externalOnlyFailedResolvedByUser: false, // 尚未人工解除
    externalRefs: [{ raw: "MRA-404", kind: "issue", status: "failed", error: "MCP auth expired" }], // 外链失败
    repos: [makeRepo({ selected: true, blockingIssues: [] })], // 模型预选有效仓 A
    workspaceKind: "single", // 单仓
  });
  const blockedGate = evaluatePlanGate(blockedPlan, true); // 即使开启 autoCreate 也强制阻断
  assert.equal(blockedGate.targetState, "PreviewBlocked"); // D-03 强制阻断
  assert.equal(blockedGate.canConfirm, false); // 禁确认
  assert.equal(blockedGate.downgradedFromAutoCreate, true); // 标记免确认降级

  let state = aiWorkspaceReducer(createInitialAiWorkspaceState(), { type: "SET_REQUIREMENT_TEXT", text: "MRA-404" });
  state = aiWorkspaceReducer(state, { type: "SET_AUTO_CREATE", value: true }); // 开启免确认
  state = aiWorkspaceReducer(state, { type: "START_PLAN", jobId: "plan-15" });
  state = aiWorkspaceReducer(state, {
    type: "PLAN_EVENT",
    event: { type: "plan_ready", jobId: "plan-15", plan: blockedPlan, gate: blockedGate, usedProvider: "codex", usedModeId: "read-only" },
    autoProvisionJobId: "prov-should-not-start", // 即使提供自动落盘 ID 也绝不能启动
  });
  assert.equal(state.phase, "PreviewBlocked"); // 强制停阻断预览
  assert.equal(state.activeProvisionJobId, null); // ProvisionJob 数为 0
  assert.equal(canConfirmProvision(state), false); // 确认按钮禁用

  // 对照 1：用户在预览页显式确认/手选仓 A -> 置位 externalOnlyFailedResolvedByUser = true
  state = aiWorkspaceReducer(state, { type: "CONFIRM_EXTERNAL_ONLY_MANUAL" });
  assert.equal(state.plan?.externalOnlyFailedResolvedByUser, true); // 显式置位
  const resolvedGate = evaluatePlanGate(state.plan!, false); // 服务端水合后门控裁定
  assert.equal(resolvedGate.targetState, "PreviewReady"); // 解除阻断转为 PreviewReady
  assert.equal(resolvedGate.canConfirm, true); // 允许人工确认
  assert.equal(resolvedGate.hasFailedExternalRefs, true); // 仍保留外链告警高亮

  state = aiWorkspaceReducer(state, {
    type: "HYDRATE_SUCCEEDED",
    revision: state.hydrateRevision,
    plan: state.plan!,
    gate: resolvedGate,
  });
  assert.equal(state.phase, "PreviewReady"); // 转为可确认态
  assert.equal(canConfirmProvision(state), true); // 确认按钮亮起

  // 对照 2：手选含阻断项的无效仓（unresolved）仍保持 PreviewBlocked
  let invalidPickState = aiWorkspaceReducer(state, {
    type: "ADD_PLAN_REPO",
    repo: makeRepo({
      key: "r-unresolved",
      alias: "unknown-svc",
      sourceKind: "unresolved",
      projectId: null,
      repoRoot: null,
      gitUrl: null,
      blockingIssues: [{ code: "unresolved_repo", message: "请补充合法无凭据 Git URL", repoKey: "r-unresolved" }],
    }),
  });
  const invalidGate = evaluatePlanGate(invalidPickState.plan!, false);
  invalidPickState = aiWorkspaceReducer(invalidPickState, {
    type: "HYDRATE_SUCCEEDED",
    revision: invalidPickState.hydrateRevision,
    plan: invalidPickState.plan!,
    gate: invalidGate,
  });
  assert.equal(invalidPickState.phase, "PreviewBlocked"); // 仍阻断
  assert.equal(canConfirmProvision(invalidPickState), false); // 禁确认
});

test("TC-MRA001-16: D-02 免确认直建自动进 Provisioning；D-04 有正文+外链失败免确认降级 PreviewReady；分界点后告警支持幂等重发", () => {
  // D-02：autoCreate=true 且 0 阻断、0 外链失败、>=1 仓 -> 直接进入 Provisioning
  const cleanPlan = makePlan();
  const d02Gate = evaluatePlanGate(cleanPlan, true);
  assert.equal(d02Gate.targetState, "Provisioning"); // 门控直放

  let d02State = aiWorkspaceReducer(createInitialAiWorkspaceState(), { type: "SET_REQUIREMENT_TEXT", text: cleanPlan.requirementText });
  d02State = aiWorkspaceReducer(d02State, { type: "SET_AUTO_CREATE", value: true });
  d02State = aiWorkspaceReducer(d02State, { type: "START_PLAN", jobId: "plan-d02" });
  d02State = aiWorkspaceReducer(d02State, {
    type: "PLAN_EVENT",
    event: { type: "plan_ready", jobId: "plan-d02", plan: cleanPlan, gate: d02Gate, usedProvider: "codex", usedModeId: "read-only" },
    autoProvisionJobId: "prov-d02",
  });
  assert.equal(d02State.phase, "Provisioning"); // 免确认跳过预览直接落盘
  assert.equal(d02State.activeProvisionJobId, "prov-d02"); // 恰启动 1 个 ProvisionJob

  // 模拟越过分界点后 Lead 首条消息发送失败 -> 进入 Done 告警态且保留 workspaceId / leadAgentId / leadMessageId 供幂等重发
  const committedEv: AiProvisionEvent = {
    type: "committed",
    jobId: "prov-d02",
    workspaceId: "ws-d02",
    workspaceKind: "multi",
    rootDir: "/tmp/ws/coupon-verify",
  };
  const leadCreatedEv: AiProvisionEvent = {
    type: "lead_created",
    jobId: "prov-d02",
    workspaceId: "ws-d02",
    leadAgentId: "agent-lead-1",
  };
  const completedSendFailEv: AiProvisionEvent = {
    type: "completed",
    jobId: "prov-d02",
    workspaceId: "ws-d02",
    workspaceKind: "multi",
    rootDir: "/tmp/ws/coupon-verify",
    leadStatus: "send_failed",
    leadAgentId: "agent-lead-1",
    leadMessageId: "mra-lead-prov-d02",
    leadWarning: "首条需求消息投递超时",
  };
  d02State = aiWorkspaceReducer(d02State, { type: "PROVISION_EVENT", event: committedEv });
  d02State = aiWorkspaceReducer(d02State, { type: "PROVISION_EVENT", event: leadCreatedEv });
  d02State = aiWorkspaceReducer(d02State, { type: "PROVISION_EVENT", event: completedSendFailEv });
  assert.equal(d02State.phase, "Done"); // 越过分界点后不回滚
  assert.equal(d02State.doneResult?.workspaceId, "ws-d02"); // 保留工作区 ID
  assert.equal(d02State.doneResult?.leadAgentId, "agent-lead-1"); // 保留唯一 Lead ID
  assert.equal(d02State.doneResult?.leadMessageId, "mra-lead-prov-d02"); // 保留固定幂等消息 ID
  assert.equal(canResendLead(d02State), true); // 允许单点重发
  assert.match(getPostCommitLeadBanner(d02State.doneResult) ?? "", /首条需求消息未送达/); // 精确区分未送达告警

  // 幂等重发成功后清除告警并关闭重发按钮
  d02State = aiWorkspaceReducer(d02State, { type: "RESEND_LEAD_STARTED" });
  assert.equal(canResendLead(d02State), false); // 发送中防重复连点
  d02State = aiWorkspaceReducer(d02State, { type: "RESEND_LEAD_FINISHED", sent: true, error: null });
  assert.equal(d02State.doneResult?.leadStatus, "sent"); // 转为已送达
  assert.equal(canResendLead(d02State), false); // 已送达不再重发
  assert.equal(getPostCommitLeadBanner(d02State.doneResult), null); // 告警清除

  // D-04：有实质正文命中有效仓但附带外链失败 -> autoCreate=true 必降级停在 PreviewReady
  const d04Plan = makePlan({
    hasSubstantiveText: true,
    externalRefs: [{ raw: "https://doc.invalid/123", kind: "doc", status: "failed", error: "403" }],
  });
  const d04Gate = evaluatePlanGate(d04Plan, true);
  assert.equal(d04Gate.targetState, "PreviewReady"); // 降级停预览
  assert.equal(d04Gate.downgradedFromAutoCreate, true); // 标记降级
  assert.equal(d04Gate.canConfirm, true); // 允许人工确认

  let d04State = aiWorkspaceReducer(createInitialAiWorkspaceState(), { type: "SET_REQUIREMENT_TEXT", text: d04Plan.requirementText });
  d04State = aiWorkspaceReducer(d04State, { type: "SET_AUTO_CREATE", value: true });
  d04State = aiWorkspaceReducer(d04State, { type: "START_PLAN", jobId: "plan-d04" });
  d04State = aiWorkspaceReducer(d04State, {
    type: "PLAN_EVENT",
    event: { type: "plan_ready", jobId: "plan-d04", plan: d04Plan, gate: d04Gate, usedProvider: "codex", usedModeId: "read-only" },
    autoProvisionJobId: "prov-d04-blocked",
  });
  assert.equal(d04State.phase, "PreviewReady"); // 未自动落盘
  assert.equal(d04State.activeProvisionJobId, null); // 0 ProvisionJob
  assert.equal(canConfirmProvision(d04State), true); // 人工核对后可一键确认
});

test("TC-MRA001-36: AI 插件设置草稿校验拦截含凭据/非法 serviceCatalog gitUrl，且合法/全空配置无阻断", () => {
  // 1. 全空默认配置放行
  const emptyCheck = validateAiSettingsDraft({
    cloneBaseDir: "",
    localScanDirsText: "",
    plannerProfileId: "",
    leadProfileId: "",
    readonlyMcpServersText: "",
    plannerInstructions: "",
    requireServiceMapSource: false,
    serviceCatalog: [],
  });
  assert.equal(emptyCheck.ok, true);
  if (emptyCheck.ok) {
    assert.equal(emptyCheck.value.cloneBaseDir, "~/paseo-repos"); // 留空自动补默认
  }

  // 2. 合法 serviceCatalog + 扫描目录 + 只读 MCP 白名单放行
  const validCheck = validateAiSettingsDraft({
    cloneBaseDir: "~/dev-repos",
    localScanDirsText: "~/work\n~/extra-repos",
    plannerProfileId: "planner-readonly",
    leadProfileId: "lead-main",
    readonlyMcpServersText: "cooper-readonly, issue-reader",
    plannerInstructions: "优先复用本地已注册项目",
    requireServiceMapSource: false,
    serviceCatalog: [
      {
        alias: "order-svc",
        name: "订单服务",
        description: "核心订单域",
        gitUrl: "https://git.example.com/team/order-svc.git",
        defaultBaseBranch: "main",
        localPath: "",
      },
    ],
  });
  assert.equal(validCheck.ok, true);
  if (validCheck.ok) {
    assert.deepEqual(validCheck.value.localScanDirs, ["~/work", "~/extra-repos"]);
    assert.deepEqual(validCheck.value.readonlyMcpServers, ["cooper-readonly", "issue-reader"]);
    assert.equal(validCheck.value.serviceCatalog[0]?.alias, "order-svc");
  }

  // 3. 拦截 HTTPS userinfo 凭据 URL（且错误文案绝不回显明文凭据）
  const credUserInfo = validateAiSettingsDraft({
    cloneBaseDir: "~/paseo-repos",
    localScanDirsText: "",
    plannerProfileId: "",
    leadProfileId: "",
    readonlyMcpServersText: "",
    plannerInstructions: "",
    requireServiceMapSource: false,
    serviceCatalog: [
      {
        alias: "secret-svc",
        name: "凭据测试服务",
        description: "",
        gitUrl: "https://fakeuser:SUPER_SECRET_PASS@example.invalid/repo.git",
        defaultBaseBranch: "",
        localPath: "",
      },
    ],
  });
  assert.equal(credUserInfo.ok, false);
  if (!credUserInfo.ok) {
    assert.equal(credUserInfo.error.includes("SUPER_SECRET_PASS"), false); // 错误文案严禁回显凭据
  }

  // 4. 拦截 query token 凭据 URL（TC-MRA001-37 联动）
  const credQuery = validateAiSettingsDraft({
    cloneBaseDir: "~/paseo-repos",
    localScanDirsText: "",
    plannerProfileId: "",
    leadProfileId: "",
    readonlyMcpServersText: "",
    plannerInstructions: "",
    requireServiceMapSource: false,
    serviceCatalog: [
      {
        alias: "token-svc",
        name: "令牌测试服务",
        description: "",
        gitUrl: "https://example.invalid/a.git?access_token=SYNTHETIC_TOKEN_XYZ",
        defaultBaseBranch: "",
        localPath: "",
      },
    ],
  });
  assert.equal(credQuery.ok, false);
  if (!credQuery.ok) {
    assert.equal(credQuery.error.includes("SYNTHETIC_TOKEN_XYZ"), false); // 错误文案严禁回显凭据
  }
});

test("TC-MRA001-38: AI 客户端组件严格从 @getpaseo/plugin/client 公开子路径导入，零内部 rpc-context 引用", () => {
  const aiPanelPath = path.join(PLUGIN_ROOT, "client", "wizard", "AiWorkspacePanel.tsx"); // 定位 AI 向导组件路径
  const modelPath = path.join(PLUGIN_ROOT, "client", "wizard", "ai-workspace-model.ts"); // 定位纯模型路径
  assert.equal(fs.existsSync(modelPath), true, "ai-workspace-model.ts 必须存在");
  const modelSrc = fs.readFileSync(modelPath, "utf8"); // 读取模型源码
  assert.equal(modelSrc.includes("react-native"), false, "纯模型禁止依赖 react-native");
  assert.equal(modelSrc.includes("node:"), false, "纯模型禁止依赖 node 内置模块");
  if (fs.existsSync(aiPanelPath)) { // 组件就绪后校验公开导入路径与零 deep import
    const panelSrc = fs.readFileSync(aiPanelPath, "utf8");
    assert.equal(panelSrc.includes("rpc-context"), false, "严禁 deep import 内部 rpc-context");
    assert.equal(panelSrc.includes("usePluginRpcContextValue"), false, "严禁引用内部 usePluginRpcContextValue");
    assert.match(panelSrc, /from\s+["']@getpaseo\/plugin\/client["']/, "必须从 @getpaseo/plugin/client 公开入口导入");
  }
});

test("CR-P1-01: buildOpenWorkspaceTarget 锁死 { workspaceId, serverId } 契约，连续建双工作区 A->B 终态按钮严格绑定工作区 B", () => { // 改动原因：补齐 CR-P1-01 工作区导航实参契约与双工作区切换不串台回归测试；业务背景：确保自动导航与「打开工作区」按钮与手动向导 100% 传参一致且连续建区绝不残留旧工作区 ID；影响范围：client/wizard/ai-workspace-model.ts、AiWorkspacePanel.tsx
  // 1. 纯函数边界校验：缺失或空白坐标一律返回 null，有效值做 trim 后精准透传
  assert.equal(buildOpenWorkspaceTarget(null, "host-1"), null, "workspaceId 为 null 时必须拒绝导航"); // 空 workspaceId 保护
  assert.equal(buildOpenWorkspaceTarget(undefined, "host-1"), null, "workspaceId 为 undefined 时必须拒绝导航"); // undefined 保护
  assert.equal(buildOpenWorkspaceTarget("   ", "host-1"), null, "空白 workspaceId 必须拒绝导航"); // 空白串保护
  assert.equal(buildOpenWorkspaceTarget("ws-a", "   "), null, "空白 serverId 必须拒绝导航"); // 空白主机 ID 保护
  assert.deepEqual(
    buildOpenWorkspaceTarget("  ws-alpha  ", "  srv-local  "), // 带首尾空白的有效坐标
    { workspaceId: "ws-alpha", serverId: "srv-local" }, // 精确归一化结构
    "必须返回与手动创建完全一致的 { workspaceId, serverId } 结构",
  ); // 结束契约断言

  // 2. 连续创建工作区 A -> 重置 -> 创建工作区 B：终态导航目标必须严格绑定工作区 B
  const planA = makePlan({ title: "工作区 A", slug: "ws-a" }); // 夹具方案 A
  let state = createInitialAiWorkspaceState(); // 初始状态
  state = aiWorkspaceReducer(state, { type: "SET_REQUIREMENT_TEXT", text: "创建工作区 A" }); // 输入 A
  state = aiWorkspaceReducer(state, { type: "START_PLAN", jobId: "plan-a" }); // 启动规划 A
  state = aiWorkspaceReducer(state, {
    type: "PLAN_EVENT", // 规划 A 完成
    event: { type: "plan_ready", jobId: "plan-a", plan: planA, gate: evaluatePlanGate(planA, false), usedProvider: "antigravity/gemini-4-hydrogen", usedModeId: "plan" },
  }); // 进入预览 A
  state = aiWorkspaceReducer(state, { type: "START_PROVISION", jobId: "prov-a" }); // 确认落盘 A
  state = aiWorkspaceReducer(state, {
    type: "PROVISION_EVENT", // 工作区 A 落盘完成
    event: { type: "completed", jobId: "prov-a", workspaceId: "ws-A", workspaceKind: "single", rootDir: "/tmp/ws-a", leadStatus: "sent", leadAgentId: "ag-a", leadMessageId: "msg-a", leadWarning: null },
  }); // 进入完成态 A
  assert.deepEqual(
    buildOpenWorkspaceTarget(state.doneResult?.workspaceId, "srv-main"), // 解析工作区 A 目标
    { workspaceId: "ws-A", serverId: "srv-main" }, // 绑定 A
  ); // 校验 A 绑定

  // 重置后创建工作区 B
  state = aiWorkspaceReducer(state, { type: "RESET_AFTER_DONE" }); // 点击再次创建清空 A 终态
  assert.equal(state.doneResult, null, "重置后旧工作区 A 的 doneResult 必须清空"); // 防残留断言
  const planB = makePlan({ title: "工作区 B", slug: "ws-b" }); // 夹具方案 B
  state = aiWorkspaceReducer(state, { type: "SET_REQUIREMENT_TEXT", text: "创建工作区 B" }); // 输入 B
  state = aiWorkspaceReducer(state, { type: "START_PLAN", jobId: "plan-b" }); // 启动规划 B
  state = aiWorkspaceReducer(state, {
    type: "PLAN_EVENT", // 规划 B 完成
    event: { type: "plan_ready", jobId: "plan-b", plan: planB, gate: evaluatePlanGate(planB, false), usedProvider: "antigravity/gemini-4-hydrogen", usedModeId: "plan" },
  }); // 进入预览 B
  state = aiWorkspaceReducer(state, { type: "START_PROVISION", jobId: "prov-b" }); // 确认落盘 B
  state = aiWorkspaceReducer(state, {
    type: "PROVISION_EVENT", // 工作区 B 落盘完成
    event: { type: "completed", jobId: "prov-b", workspaceId: "ws-B", workspaceKind: "multi", rootDir: "/tmp/ws-b", leadStatus: "sent", leadAgentId: "ag-b", leadMessageId: "msg-b", leadWarning: null },
  }); // 进入完成态 B
  assert.deepEqual(
    buildOpenWorkspaceTarget(state.doneResult?.workspaceId, "srv-main"), // 解析工作区 B 按钮目标
    { workspaceId: "ws-B", serverId: "srv-main" }, // 必须严格绑定 B 而非 A
    "连续创建双工作区后完成态「打开工作区」按钮必须严格绑定最新工作区 B",
  ); // 结束双工作区断言

  // 3. 源码断言：AiWorkspacePanel 使用 buildOpenWorkspaceTarget(..., host.id) 调用 navigation.openWorkspace
  const panelSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "client", "wizard", "AiWorkspacePanel.tsx"), "utf8"); // 读取面板源码
  assert.match(panelSrc, /buildOpenWorkspaceTarget\(/, "AiWorkspacePanel 必须通过 buildOpenWorkspaceTarget 构造打开目标"); // 校验复用
  assert.match(panelSrc, /navigation\?\.openWorkspace\(/, "AiWorkspacePanel 必须调用宿主 navigation?.openWorkspace"); // 改动原因：匹配可选链调用 navigation?.openWorkspace（CR-P1-01）；业务背景：与 AiWorkspacePanel 实际调用写法一致；影响范围：tests/ai-workspace-model.test.ts
});

test("CR-P1-02: 规划/autoCreate/落盘期间订阅快照提升在状态机常驻，终态唯一消费且 AiJobSubscriptionHost 位于 entryMode 分支外", () => { // 改动原因：补齐 CR-P1-02 切换手动模式不中断活跃 AI 订阅与终态唯一消费回归测试；业务背景：验证 activePlanSnapshot/activeProvisionSnapshot 全生命周期流转及 CreateWorkspaceScreen 宿主提升位置；影响范围：client/wizard/ai-workspace-model.ts、CreateWorkspaceScreen.tsx、AiWorkspacePanel.tsx
  // 1. 规划中 -> activePlanSnapshot 锁定入参且 hasActiveAiJob=true
  let state = createInitialAiWorkspaceState(); // 初始态
  assert.equal(hasActiveAiJob(state), false, "初始态无活跃 AI 订阅"); // 初始断言
  state = aiWorkspaceReducer(state, { type: "SET_REQUIREMENT_TEXT", text: "  给支付服务增加对账接口  " }); // 输入带空白需求
  state = aiWorkspaceReducer(state, { type: "SET_AUTO_CREATE", value: true }); // 开启免确认直建
  state = aiWorkspaceReducer(state, { type: "SET_PLANNER_PROFILE_OVERRIDE", profileId: "planner-agy" }); // 锁定 Planner Profile
  state = aiWorkspaceReducer(state, { type: "SET_LEAD_PROFILE_OVERRIDE", profileId: "lead-agy" }); // 锁定 Lead Profile
  state = aiWorkspaceReducer(state, { type: "START_PLAN", jobId: "plan-p102" }); // 启动规划
  assert.equal(hasActiveAiJob(state), true, "规划阶段 hasActiveAiJob 必须为 true"); // 活跃态断言
  assert.deepEqual(
    state.activePlanSnapshot, // 核对持久化快照
    { jobId: "plan-p102", requirementText: "给支付服务增加对账接口", autoCreate: true, plannerProfileIdOverride: "planner-agy" }, // 精确快照值
    "START_PLAN 必须在状态机内持久化规划订阅入参快照",
  ); // 结束规划快照断言
  assert.equal(state.activeProvisionSnapshot, null, "规划阶段落盘快照必须为 null"); // 互斥断言

  // 2. autoCreate 触发直建 -> 规划快照清空，落盘快照无缝接管常驻
  const cleanPlan = makePlan({ title: "支付对账", slug: "pay-reconcile" }); // 无阻断无失败外链方案
  const autoGate = evaluatePlanGate(cleanPlan, true); // 门控返回 Provisioning
  state = aiWorkspaceReducer(state, {
    type: "PLAN_EVENT", // 规划终态命中免确认直建
    event: { type: "plan_ready", jobId: "plan-p102", plan: cleanPlan, gate: autoGate, usedProvider: "antigravity/gemini-4-hydrogen", usedModeId: "plan" },
    autoProvisionJobId: "prov-p102", // 自动分配落盘 jobId
  }); // 自动切入落盘
  assert.equal(state.phase, "Provisioning", "autoCreate 应直入 Provisioning"); // 阶段断言
  assert.equal(state.activePlanSnapshot, null, "进入落盘后规划快照必须清空"); // 清空规划快照
  assert.equal(hasActiveAiJob(state), true, "落盘阶段 hasActiveAiJob 必须持续为 true"); // 持续活跃
  assert.deepEqual(
    state.activeProvisionSnapshot, // 核对持久化落盘快照
    { jobId: "prov-p102", plan: cleanPlan, startLead: true, leadProfileIdOverride: "lead-agy" }, // 精确落盘快照
    "autoCreate 触发落盘必须在状态机内持久化落盘订阅快照",
  ); // 结束落盘快照断言

  // 3. 落盘终态唯一消费 -> 快照清空，重复/迟到旧 jobId 事件完全忽略不篡改终态
  state = aiWorkspaceReducer(state, {
    type: "PROVISION_EVENT", // 正常收到 completed 终态
    event: { type: "completed", jobId: "prov-p102", workspaceId: "ws-p102", workspaceKind: "single", rootDir: "/tmp/ws-p102", leadStatus: "sent", leadAgentId: "lead-1", leadMessageId: "msg-1", leadWarning: null },
  }); // 消费终态
  assert.equal(state.phase, "Done", "收到 completed 后进入 Done"); // 终态断言
  assert.equal(state.activeProvisionSnapshot, null, "终态后落盘快照必须清空"); // 清空快照
  assert.equal(hasActiveAiJob(state), false, "终态后 hasActiveAiJob 必须为 false"); // 停活跃
  const afterDuplicateCompleted = aiWorkspaceReducer(state, {
    type: "PROVISION_EVENT", // 模拟重复投递不同工作区 ID 的脏 completed
    event: { type: "completed", jobId: "prov-p102", workspaceId: "ws-stale-dup", workspaceKind: "single", rootDir: "/tmp/stale", leadStatus: "send_failed", leadAgentId: null, leadMessageId: null, leadWarning: "stale" },
  }); // 重复终态应被忽略
  assert.equal(afterDuplicateCompleted.doneResult?.workspaceId, "ws-p102", "终态消费后重复事件绝不得覆盖既有 doneResult"); // 唯一消费断言

  // 4. 源码结构断言：CreateWorkspaceScreen 将 AiJobSubscriptionHost 与 aiNavigatedWorkspaceIdRef 提升至 entryMode === "ai" 分支之外
  const screenSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "client", "wizard", "CreateWorkspaceScreen.tsx"), "utf8"); // 读取顶层向导源码
  const hostTagIdx = screenSrc.indexOf("<AiJobSubscriptionHost"); // 定位订阅宿主标签位置
  const panelBranchIdx = screenSrc.lastIndexOf('entryMode === "ai" ?'); // 改动原因：定位渲染 <AiWorkspacePanel 的条件分支位置（CR-P1-02）；业务背景：避免命中副标题文本中的首个 entryMode 判断；影响范围：tests/ai-workspace-model.test.ts
  const panelTagIdx = screenSrc.indexOf("<AiWorkspacePanel"); // 定位 AI 面板标签位置
  assert.ok(hostTagIdx > 0, "CreateWorkspaceScreen 必须挂载 AiJobSubscriptionHost"); // 存在性断言
  assert.ok(panelBranchIdx > 0 && panelTagIdx > panelBranchIdx, "CreateWorkspaceScreen 必须在 entryMode === \"ai\" 分支内渲染 AiWorkspacePanel"); // 面板分支存在性断言
  assert.ok(hostTagIdx < panelBranchIdx, "AiJobSubscriptionHost 必须位于渲染 AiWorkspacePanel 的 entryMode === \"ai\" 条件分支之外且在其前常驻渲染"); // 提升位置断言
  assert.match(screenSrc, /aiNavigatedWorkspaceIdRef/, "自动导航防重 Ref 必须提升至 CreateWorkspaceScreen 跨模式保留"); // 防重 Ref 提升断言
});

test("MRA-002: 规划面板纯状态流转、切仓防串态、提案编辑校验与动作矩阵", () => {
  const repoA = makeRepo({ key: "r-a", alias: "svc-a", branch: "feat/plan" });
  const repoB = makeRepo({ key: "r-b", alias: "svc-b", branch: "feat/plan" });
  let view = initPlanningViewState({
    workspaceId: "ws-mra2",
    planningOrigin: "ai-session",
    planningPhase: "planning",
    meta: {
      version: 1,
      kind: "multi-repo",
      slug: "mra2-demo",
      rootDir: "/tmp/mra2-demo",
      repos: [],
      reviewedHashes: {},
      serviceAuditLog: [],
      planningOrigin: "ai-session",
      planningPhase: "planning",
      planningSession: { agentId: "ag-plan-1", status: "active" },
    },
  });
  let actions = derivePlanningPanelActions(view);
  assert.equal(actions.canOpenPlanningSession, true);
  assert.equal(actions.canAbandonEmptyWorkspace, true);
  assert.equal(actions.canApprovePlan, false);

  // 1. 切仓迟到事件防串态：不同 workspaceId 事件直接丢弃
  const ignored = applyPlanningProgressEvent(view, {
    workspaceId: "ws-other",
    type: "failed",
    planningPhase: "failed",
    message: "stale",
    updatedAt: "2026-12-03T00:00:00Z",
  });
  assert.equal(ignored?.planningPhase, "planning");

  // 2. 提案就绪且纯外链阻断：默认禁止确认，人工确认或补充解除后放行
  view = applyPlanningProgressEvent(view, {
    workspaceId: "ws-mra2",
    type: "plan_updated",
    planningPhase: "proposal_ready",
    pendingPlan: {
      planVersion: 1,
      summary: "待确认双仓",
      repos: [repoA, repoB],
      externalLinkBlocked: true,
      manualOverrideConfirmed: false,
      updatedAt: "2026-12-03T00:01:00Z",
    },
    updatedAt: "2026-12-03T00:01:00Z",
  })!;
  assert.equal(derivePlanningPanelActions(view).canApprovePlan, false);
  assert.equal(derivePlanningPanelActions(view, undefined, true).canApprovePlan, true);

  // 3. 提案行勾选/字段编辑与版本号同步防护
  const draft1 = syncDraftReposWithPlanVersion(null, view.meta.pendingPlan)!;
  const edited = updatePlanRepoField(togglePlanRepoSelected(draft1.repos, "r-b"), "r-a", {
    alias: "svc-a-v2",
    branch: "feat/custom",
  });
  assert.equal(edited.filter((r) => r.selected).length, 1);
  assert.equal(validateDraftPlanReposForCommit(edited).valid, true);
  assert.equal(validateDraftPlanReposForCommit(togglePlanRepoSelected(edited, "r-a")).valid, false);
  const kept = syncDraftReposWithPlanVersion({ planVersion: 1, repos: edited }, view.meta.pendingPlan)!;
  assert.equal(kept.repos[0]!.alias, "svc-a-v2");

  // 4. provisioning 不可放弃空仓，可取消；ready 可打开 Lead 与 Changes
  view = applyPlanningProgressEvent(view, {
    workspaceId: "ws-mra2",
    type: "batch_progress",
    planningPhase: "provisioning",
    batchProgress: {
      txnId: "txn-1",
      status: "running",
      total: 1,
      completed: 0,
      steps: [{ alias: "svc-a-v2", status: "cloning" }],
      updatedAt: "2026-12-03T00:02:00Z",
    },
    updatedAt: "2026-12-03T00:02:00Z",
  })!;
  actions = derivePlanningPanelActions(view);
  assert.equal(actions.canAbandonEmptyWorkspace, false);
  assert.equal(actions.canCancelBatchAttach, true);

  view = applyPlanningProgressEvent(view, {
    workspaceId: "ws-mra2",
    type: "completed",
    planningPhase: "ready",
    repos: [
      {
        id: "repo-a",
        projectId: "proj-a",
        alias: "svc-a-v2",
        repoRoot: "/repos/svc-a",
        worktreePath: "/tmp/mra2-demo/svc-a-v2",
        branch: "feat/custom",
        baseBranch: "main",
      },
    ],
    devLeadSession: { agentId: "ag-lead-1", status: "active" },
    updatedAt: "2026-12-03T00:03:00Z",
  })!;
  assert.equal(view.meta.repos.length, 1, "completed 事件应直接合入 repos（CR P1-6）");
  actions = derivePlanningPanelActions(view);
  assert.equal(actions.canOpenDevLead, true);
  assert.equal(actions.canOpenChanges, true);

  // 5. Compact/移动端规划入口路由与 creating 态重试放行（CR P1-2 + CR P1-7）
  assert.equal(shouldRoutePlanningToScreen({ compact: false, platform: "web" }), false);
  assert.equal(shouldRoutePlanningToScreen({ compact: true, platform: "web" }), true);
  assert.equal(shouldRoutePlanningToScreen({ compact: false, platform: "ios" }), true);
  assert.equal(shouldRoutePlanningToScreen(null), false);
});

test("MRA-002 QA + CR P1-4: 初始推送（viewState=null）→ 初始查询回包 → completed 推送 → 迟到 approveAndCommit 回包不丢面板且不回退 0 仓", () => {
  const repoA = makeRepo({ key: "r-a", alias: "svc-a" });
  const repoB = makeRepo({ key: "r-b", alias: "svc-b" });

  let sync = resetPlanningPanelSyncState(createPlanningPanelSyncState("ws-race"), "ws-race");
  const refresh = beginPlanningRefresh(sync);
  sync = refresh.nextState;

  // 1. 初始推送在 getPlanningState 返回前先到（viewState=null / hasInitialized=false）
  const earlyPush = reconcilePlanningProgressEvent(sync, {
    workspaceId: "ws-race",
    type: "session_updated",
    planningPhase: "planning",
    planningSession: { agentId: "ag-plan-1", status: "active" },
    message: "只读规划会话已启动",
    updatedAt: "2026-12-03T00:00:01Z",
  });
  assert.equal(earlyPush.applied, false);
  assert.equal(earlyPush.nextState.mutationEpoch, sync.mutationEpoch, "未初始化态收到推送绝不可递增 mutationEpoch");
  sync = earlyPush.nextState;

  // 2. 初始 getPlanningState 查询回包到达 -> 必须正常落盘，面板非空（proposal_ready）
  const initialRes = reconcilePlanningRefreshResult(sync, refresh.request, {
    workspaceId: "ws-race",
    planningOrigin: "ai-session",
    planningPhase: "proposal_ready",
    meta: {
      version: 1,
      kind: "multi-repo",
      slug: "mra2-race",
      rootDir: "/tmp/mra2-race",
      repos: [],
      reviewedHashes: {},
      serviceAuditLog: [],
      planningOrigin: "ai-session",
      planningPhase: "proposal_ready",
      planningSession: { agentId: "ag-plan-1", status: "active" },
      pendingPlan: {
        planVersion: 1,
        summary: "双仓联调提案",
        repos: [repoA, repoB],
        externalLinkBlocked: false,
        updatedAt: "2026-12-03T00:00:02Z",
      },
    },
  });
  assert.equal(initialRes.applied, true);
  assert.ok(initialRes.nextState.viewState, "首次 getPlanningState 必须落盘，禁止面板空白");
  assert.equal(initialRes.nextState.hasInitialized, true);
  sync = initialRes.nextState;

  // 发起 approveAndCommitPlan 前记录 mutationReq
  const approveReq = beginPlanningMutation(sync);

  // 3. 等待 approveAndCommitPlan RPC 返回期间，订阅先推送 completed（含 2 个实际 repos）
  const completedPush = reconcilePlanningProgressEvent(sync, {
    workspaceId: "ws-race",
    type: "completed",
    planningPhase: "ready",
    repos: [
      {
        id: "repo-a",
        projectId: "proj-a",
        alias: "svc-a",
        repoRoot: "/repos/svc-a",
        worktreePath: "/tmp/mra2-race/svc-a",
        branch: "feat/mra2-race",
        baseBranch: "main",
      },
      {
        id: "repo-b",
        projectId: "proj-b",
        alias: "svc-b",
        repoRoot: "/repos/svc-b",
        worktreePath: "/tmp/mra2-race/svc-b",
        branch: "feat/mra2-race",
        baseBranch: "main",
      },
    ],
    devLeadSession: { agentId: "ag-lead-1", status: "active" },
    updatedAt: "2026-12-03T00:00:05Z",
  });
  assert.equal(completedPush.applied, true);
  assert.equal(completedPush.nextState.viewState?.planningPhase, "ready");
  assert.equal(completedPush.nextState.viewState?.meta.repos.length, 2);
  sync = completedPush.nextState;

  // 4. 迟到的 approveAndCommitPlan 确认回包（仍带旧的 provisioning + repos=[]）到达 -> 必须丢弃
  const lateApprove = reconcilePlanningMutationResult(sync, approveReq, {
    planningPhase: "provisioning",
    meta: {
      version: 1,
      kind: "multi-repo",
      slug: "mra2-race",
      rootDir: "/tmp/mra2-race",
      repos: [],
      reviewedHashes: {},
      serviceAuditLog: [],
      planningOrigin: "ai-session",
      planningPhase: "provisioning",
    },
  });
  assert.equal(lateApprove.applied, false, "迟到 confirm 回包绝不可覆盖已推送的 completed 终态");
  sync = lateApprove.nextState;

  assert.ok(sync.viewState, "面板状态必须保持非空");
  assert.equal(sync.viewState?.planningPhase, "ready", "最终必须保持 ready");
  assert.equal(sync.viewState?.meta.repos.length, 2, "最终必须保持实际 2 个仓库，不可退回 0 仓");

  // 5. viewState 非空时若主动刷新失败，shouldAcceptPlanningRefreshError 必须放行以渲染错误横幅，并在后续成功刷新时清除
  const refreshReq = beginPlanningRefresh(sync);
  sync = refreshReq.nextState;
  assert.equal(shouldAcceptPlanningRefreshError(sync, refreshReq.request), true, "已初始化态活跃刷新失败绝不可静默丢弃");

  const staleRefreshAfterPush = reconcilePlanningProgressEvent(sync, {
    workspaceId: "ws-race",
    type: "completed",
    planningPhase: "ready",
    updatedAt: "2026-12-03T00:00:06Z",
  });
  assert.equal(staleRefreshAfterPush.applied, true);
  assert.equal(
    shouldAcceptPlanningRefreshError(staleRefreshAfterPush.nextState, refreshReq.request),
    false,
    "推送已更新状态后，过时刷新报错不应覆盖当前状态",
  );
});

test("AI UX Batch 1: 纯外链检测、需求预览折叠、放弃守卫、动作原因与角色切换", () => {
  // 1. isPureExternalLinkRequirement
  assert.equal(isPureExternalLinkRequirement(""), false);
  assert.equal(isPureExternalLinkRequirement("短文本无链接"), false);
  assert.equal(
    isPureExternalLinkRequirement("https://cooper.didichuxing.com/knowledge/2199823850888/2210792494324"),
    true,
  );
  assert.equal(isPureExternalLinkRequirement("请看链接：https://cooper.didichuxing.com/doc/123"), true);
  assert.equal(isPureExternalLinkRequirement("[需求文档](https://cooper.didichuxing.com/doc/123)"), true);
  assert.equal(
    isPureExternalLinkRequirement("https://cooper.didichuxing.com/doc/123 排查电销录音未保存告警并给止血 SQL"),
    false,
  );

  // 2. extractRequirementPreview
  assert.deepEqual(extractRequirementPreview(undefined), {
    preview: "",
    hasProtocolHeader: false,
    isTruncated: false,
    totalLength: 0,
  });
  assert.deepEqual(extractRequirementPreview("短需求"), {
    preview: "短需求",
    hasProtocolHeader: false,
    isTruncated: false,
    totalLength: 3,
  });
  const longText = "甲".repeat(200);
  const longPreview = extractRequirementPreview(longText, 160);
  assert.equal(longPreview.hasProtocolHeader, false);
  assert.equal(longPreview.isTruncated, true);
  assert.equal(longPreview.totalLength, 200);
  assert.ok(longPreview.preview.endsWith("…"));

  const dchatRaw = [
    "[BAOX-1348] D-Chat 话题：报警排查",
    "所属项目：国内CRM 问题排查 (crm-ops)",
    "[DCHAT_TOPIC]",
    '本群默认排查服务为 manhattan_uranus，格式 {"turn":"abc","tasks":[{"id":"a"}]}',
    '{"meta":{"env":"prod"},"question":"看一下有没有 admin 接口，或者写 RDS SQL 止血"}',
  ].join("\n");
  const dchatPreview = extractRequirementPreview(dchatRaw, 160);
  assert.equal(dchatPreview.hasProtocolHeader, true);
  assert.equal(dchatPreview.isTruncated, true);
  assert.equal(dchatPreview.totalLength, dchatRaw.length);
  assert.ok(dchatPreview.preview.includes("[BAOX-1348]"));
  assert.ok(dchatPreview.preview.includes("admin 接口"));
  assert.equal(dchatPreview.preview.includes("manhattan_uranus"), false);

  // 3. evaluateAbandonEmptyGuard
  assert.deepEqual(
    evaluateAbandonEmptyGuard({
      hasActivePlanningSession: true,
      hasPendingPlan: false,
      planningPhase: "planning",
      riskAcknowledged: false,
      isSubmitting: false,
    }),
    { requiresRiskAck: true, canConfirm: false, preferCancelFocus: true, allowEnterConfirm: false },
  );
  assert.equal(
    evaluateAbandonEmptyGuard({
      hasActivePlanningSession: false,
      hasPendingPlan: true,
      planningPhase: "proposal_ready",
      riskAcknowledged: true,
      isSubmitting: false,
    }).canConfirm,
    true,
  );
  assert.equal(
    evaluateAbandonEmptyGuard({
      hasActivePlanningSession: false,
      hasPendingPlan: false,
      planningPhase: "provisioning",
      riskAcknowledged: true,
      isSubmitting: false,
    }).canConfirm,
    false,
  );
  assert.equal(
    evaluateAbandonEmptyGuard({
      hasActivePlanningSession: false,
      hasPendingPlan: false,
      planningPhase: "planning",
      riskAcknowledged: false,
      isSubmitting: false,
    }).canConfirm,
    true,
  );

  // 4. derivePlanningPanelActions: canSkipProvisionAndUnlock & approveDisabledReason 优先级
  const baseMeta = {
    version: 1 as const,
    kind: "multi-repo" as const,
    slug: "demo",
    rootDir: "/tmp/demo",
    repos: [],
    reviewedHashes: {},
    serviceAuditLog: [],
    planningOrigin: "ai-session" as const,
  };
  for (const phase of ["planning", "proposal_ready", "failed"] as const) {
    const view = initPlanningViewState({
      workspaceId: "ws-1",
      planningPhase: phase,
      meta: { ...baseMeta, planningPhase: phase },
    });
    assert.equal(derivePlanningPanelActions(view).canSkipProvisionAndUnlock, true);
  }
  assert.equal(
    derivePlanningPanelActions(
      initPlanningViewState({ workspaceId: "ws-1", planningPhase: "provisioning", meta: { ...baseMeta, planningPhase: "provisioning" } }),
    ).canSkipProvisionAndUnlock,
    false,
  );
  assert.equal(
    derivePlanningPanelActions(
      initPlanningViewState({ workspaceId: "ws-1", planningPhase: "ready", meta: { ...baseMeta, planningPhase: "ready" } }),
    ).canSkipProvisionAndUnlock,
    false,
  );
  const blockedView = initPlanningViewState({
    workspaceId: "ws-1",
    planningPhase: "proposal_ready",
    meta: {
      ...baseMeta,
      planningPhase: "proposal_ready",
      pendingPlan: {
        planVersion: 1,
        repos: [makeRepo({ key: "r1", alias: "bad alias!", selected: false })],
        externalLinkBlocked: true,
        updatedAt: "2026-12-21T00:00:00Z",
      },
    },
  });
  // 优先级 1：外链未解锁
  assert.match(derivePlanningPanelActions(blockedView).approveDisabledReason ?? "", /外部链接/);
  // 优先级 2：未勾选任何仓库
  assert.match(derivePlanningPanelActions(blockedView, undefined, true).approveDisabledReason ?? "", /至少勾选 1 个仓库/);
  // 优先级 3：校验失败具体报错
  const invalidSelected = [makeRepo({ key: "r1", alias: "bad alias!", selected: true })];
  const invalidActions = derivePlanningPanelActions(blockedView, invalidSelected, true);
  assert.equal(invalidActions.canApprovePlan, false);
  assert.match(invalidActions.approveDisabledReason ?? "", /别名不合法/);

  // 5. updatePlanRepoField 角色切换
  const refRepo = makeRepo({ key: "r-ref", alias: "uranus", role: "reference", baseBranch: "master", branch: "master" });
  const toWrite = updatePlanRepoField([refRepo], "r-ref", { role: "write" })[0]!;
  assert.equal(toWrite.role, "write");
  assert.equal(toWrite.branch, "feat/uranus");
  const toDownstream = updatePlanRepoField(
    [makeRepo({ key: "r-d", alias: "crm", role: "reference", baseBranch: "main", branch: "" })],
    "r-d",
    { role: "downstream-verify" },
  )[0]!;
  assert.equal(toDownstream.branch, "feat/crm");
  const keepCustom = updatePlanRepoField(
    [makeRepo({ key: "r-c", alias: "crm", role: "reference", baseBranch: "main", branch: "feat/keep-me" })],
    "r-c",
    { role: "write" },
  )[0]!;
  assert.equal(keepCustom.branch, "feat/keep-me");
  const toRef = updatePlanRepoField([toWrite], "r-ref", { role: "reference" })[0]!;
  assert.equal(toRef.role, "reference");
});

test("AI UX Batch 2: 弹窗公开导入、防误删拦截与失效控件清理静态守卫", () => {
  const abandonModalSrc = fs.readFileSync(
    path.join(PLUGIN_ROOT, "client", "wizard", "AbandonEmptyWorkspaceModal.tsx"),
    "utf8",
  );
  const unlockModalSrc = fs.readFileSync(
    path.join(PLUGIN_ROOT, "client", "wizard", "SkipProvisionUnlockModal.tsx"),
    "utf8",
  );
  const planningPanelSrc = fs.readFileSync(
    path.join(PLUGIN_ROOT, "client", "wizard", "MultiRepoPlanningPanel.tsx"),
    "utf8",
  );
  const sidebarSrc = fs.readFileSync(
    path.join(PLUGIN_ROOT, "client", "sidebar", "MultiRepoSidebar.tsx"),
    "utf8",
  );
  const aiPanelSrc = fs.readFileSync(
    path.join(PLUGIN_ROOT, "client", "wizard", "AiWorkspacePanel.tsx"),
    "utf8",
  );
  const createScreenSrc = fs.readFileSync(
    path.join(PLUGIN_ROOT, "client", "wizard", "CreateWorkspaceScreen.tsx"),
    "utf8",
  );

  // 1. 新增与修改组件严格走公开 @getpaseo/plugin/client 入口，零内部 rpc-context 引用
  for (const [name, src] of [
    ["AbandonEmptyWorkspaceModal.tsx", abandonModalSrc],
    ["SkipProvisionUnlockModal.tsx", unlockModalSrc],
    ["AiWorkspacePanel.tsx", aiPanelSrc],
  ] as const) {
    assert.equal(src.includes("rpc-context"), false, `${name} 严禁 deep import rpc-context`);
    assert.equal(src.includes("usePluginRpcContextValue"), false, `${name} 严禁引用 usePluginRpcContextValue`);
    assert.match(src, /from\s+["']@getpaseo\/plugin\/client["']/, `${name} 必须从公开客户端入口导入`);
  }

  // 2. MultiRepoPlanningPanel 与 MultiRepoSidebar 不再直调 abandonEmptyWorkspace，均改经二次确认弹窗
  assert.equal(planningPanelSrc.includes("abandonEmptyWorkspaceRpc"), false, "MultiRepoPlanningPanel 不得直接导入 abandonEmptyWorkspaceRpc");
  assert.equal(planningPanelSrc.includes("handleAbandonEmpty"), false, "MultiRepoPlanningPanel 不得保留直删 handler");
  assert.match(planningPanelSrc, /<AbandonEmptyWorkspaceModal\b/, "MultiRepoPlanningPanel 必须挂载 AbandonEmptyWorkspaceModal");
  assert.match(planningPanelSrc, /<SkipProvisionUnlockModal\b/, "MultiRepoPlanningPanel 必须挂载 SkipProvisionUnlockModal");
  assert.match(planningPanelSrc, /extractRequirementPreview\(/, "MultiRepoPlanningPanel 必须默认折叠原始需求协议头");
  assert.match(planningPanelSrc, /工作区已解锁为常规执行态（0 仓，可随时补挂仓库）/, "MultiRepoPlanningPanel 必须兼容 0 仓 unlocked ready 展示");
  assert.match(planningPanelSrc, /打开已解锁对话/, "MultiRepoPlanningPanel 0 仓 ready 主按钮文案必须准确");

  assert.equal(sidebarSrc.includes("abandonEmptyWorkspaceRpc"), false, "MultiRepoSidebar 不得直接导入 abandonEmptyWorkspaceRpc");
  assert.equal(sidebarSrc.includes("abandonEmptyWorkspace("), false, "MultiRepoSidebar 不得直调 abandonEmptyWorkspace");
  assert.match(sidebarSrc, /<AbandonEmptyWorkspaceModal\b/, "MultiRepoSidebar 必须挂载 AbandonEmptyWorkspaceModal");
  assert.match(sidebarSrc, /<SkipProvisionUnlockModal\b/, "MultiRepoSidebar 必须挂载 SkipProvisionUnlockModal");

  // 3. 弹窗防误触守卫（默认焦点取消 + 禁 Enter + 风险勾选 + 解锁 RPC）
  assert.match(abandonModalSrc, /evaluateAbandonEmptyGuard\(/);
  assert.match(abandonModalSrc, /hasActiveWorkspaceSession\(/);
  assert.match(abandonModalSrc, /abandon-risk-ack-checkbox/);
  assert.match(abandonModalSrc, /abandon-switch-to-unlock-btn/);
  assert.match(abandonModalSrc, /event\.key === "Enter"/);
  assert.match(abandonModalSrc, /inFlightRef\.current/);
  assert.match(unlockModalSrc, /unlockPlanningSessionRpc/);
  assert.match(unlockModalSrc, /inFlightRef\.current/);

  // 4. AiWorkspacePanel InputReady 已清理失效假控件、保留 submit testID 并接入纯外链提示与提交锁
  assert.equal(aiPanelSrc.includes("ai-auto-create-switch"), false, "AiWorkspacePanel 必须移除失效 ai-auto-create-switch");
  assert.equal(aiPanelSrc.includes("ai-lead-profile"), false, "AiWorkspacePanel InputReady 必须移除未透传 Lead Profile 选择器");
  assert.match(aiPanelSrc, /testID="ai-plan-submit-btn"/);
  assert.match(aiPanelSrc, /testID="ai-pure-link-hint"/);
  assert.match(aiPanelSrc, /testID="ai-flow-strip"/);
  assert.match(aiPanelSrc, /isPureExternalLinkRequirement\(/);
  assert.match(aiPanelSrc, /editable=\{!startingSessionPlan\}/);
  assert.match(createScreenSrc, /onStartingSessionChange=\{setAiStartingSession\}/);
  assert.match(createScreenSrc, /disabled=\{aiStartingSession\}/);
});

test("AI UX fix1: hasActiveWorkspaceSession 覆盖 unlocked/devLead 风险门控与面板跳转委托判定", () => {
  const emptyReadyMeta = {
    version: 1 as const,
    kind: "multi-repo" as const,
    slug: "empty-ready",
    rootDir: "/tmp/empty-ready",
    repos: [],
    reviewedHashes: {},
    serviceAuditLog: [],
  };

  // planningSession.status === "unlocked"（无 pendingPlan）必须强制风险确认
  const unlockedMeta = {
    ...emptyReadyMeta,
    planningPhase: "ready" as const,
    planningSession: { agentId: "ag-unlocked-1", status: "unlocked" as const },
  };
  assert.equal(hasActiveWorkspaceSession(unlockedMeta), true);
  assert.deepEqual(
    evaluateAbandonEmptyGuard({
      hasActivePlanningSession: hasActiveWorkspaceSession(unlockedMeta),
      hasPendingPlan: false,
      planningPhase: "ready",
      riskAcknowledged: false,
      isSubmitting: false,
    }),
    { requiresRiskAck: true, canConfirm: false, preferCancelFocus: true, allowEnterConfirm: false },
  );
  assert.equal(
    evaluateAbandonEmptyGuard({
      hasActivePlanningSession: hasActiveWorkspaceSession(unlockedMeta),
      hasPendingPlan: false,
      planningPhase: "ready",
      riskAcknowledged: true,
      isSubmitting: false,
    }).canConfirm,
    true,
  );

  // 仅存在活跃 devLeadSession（无 planningSession、无 pendingPlan）同样强制风险确认
  const devLeadMeta = {
    ...emptyReadyMeta,
    planningPhase: "ready" as const,
    devLeadSession: { agentId: "ag-devlead-1", status: "active" as const, createdAt: "2026-12-21T10:00:00.000Z" },
  };
  assert.equal(hasActiveWorkspaceSession(devLeadMeta), true);
  assert.equal(
    evaluateAbandonEmptyGuard({
      hasActivePlanningSession: hasActiveWorkspaceSession(devLeadMeta),
      hasPendingPlan: false,
      planningPhase: "ready",
      riskAcknowledged: false,
      isSubmitting: false,
    }).canConfirm,
    false,
  );

  // creating 态为 true；archived 与缺 agentId 的 unlocked（无 devLead）为 false
  assert.equal(hasActiveWorkspaceSession({ ...emptyReadyMeta, planningSession: { status: "creating" } }), true);
  assert.equal(
    hasActiveWorkspaceSession({ ...emptyReadyMeta, planningSession: { agentId: "ag-arch", status: "archived" } }),
    false,
  );
  assert.equal(
    hasActiveWorkspaceSession({ ...emptyReadyMeta, planningSession: { status: "unlocked" } }),
    false,
  );

  // QA D-01：hasWorkspaceLayoutApi=true（planningPanelNavigatesWorkspace=false）时必须主动调 openWorkspace 且 navigateViaPanel=false
  assert.equal(
    shouldDelegateWorkspaceNavigationToPlanningPanel({
      useScreenMode: false,
      hasOpenPlanningPanel: true,
      planningPanelNavigatesWorkspace: false,
    }),
    false,
  );
  assert.equal(
    shouldDelegateWorkspaceNavigationToPlanningPanel({
      useScreenMode: false,
      hasOpenPlanningPanel: true,
      planningPanelNavigatesWorkspace: true,
    }),
    true,
  );
  assert.equal(
    shouldDelegateWorkspaceNavigationToPlanningPanel({
      useScreenMode: true,
      hasOpenPlanningPanel: true,
      planningPanelNavigatesWorkspace: true,
    }),
    false,
  );
  assert.equal(
    shouldDelegateWorkspaceNavigationToPlanningPanel({
      useScreenMode: false,
      hasOpenPlanningPanel: false,
      planningPanelNavigatesWorkspace: true,
    }),
    false,
  );
});
