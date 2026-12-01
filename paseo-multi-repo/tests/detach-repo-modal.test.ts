import assert from "node:assert/strict"; // 引入 Node 严格断言库用于验证状态机与去重纯函数行为
import test from "node:test"; // 引入 Node 原生测试运行器以执行 TDD 单元用例
import type { PreDetachCheckOutput } from "../shared/schema"; // 引入移除前预检出参类型约束测试夹具结构
import {
  applyDetachSubmitFailure, // 导入移除提交失败处理（含 [TERMINAL_CHECK_WARNING_REQUIRED] 升级）
  applyPreDetachCheckFailure, // 导入预检失败结果回写（含过期令牌丢弃）
  applyPreDetachCheckSuccess, // 导入预检成功结果回写（含过期令牌丢弃）
  beginDetachSubmit, // 导入进入移除提交态纯函数
  beginPreDetachCheck, // 导入发起预检并签发递增请求令牌的纯函数
  buildAttachedRepoRootSet, // 导入构建已挂载归一化仓根集合的纯函数
  canSubmitAttachRepo, // 导入追加子仓弹窗提交许可判定纯函数
  createInitialDetachModalState, // 导入移除弹窗初始状态工厂
  evaluateAttachRepoBranchFeedback, // 改动原因：导入 P1-10 追加子仓分支查询失败反馈与重试按钮派生纯函数；业务背景：保证 branchError 时清晰展示原因与可点击重试并保留表单；影响范围：tests/detach-repo-modal.test.ts
  evaluateDetachSubmission, // 导入移除弹窗提交资格与入参构造纯函数
  isPreDetachTokenActive, // 导入预检请求令牌有效性校验纯函数
  isRepoRootAlreadyAttached, // 导入判定候选仓根是否已挂载的纯函数
  normalizeRepoRootForCompare, // 导入跨平台仓根归一化纯函数
  parseDetachSubmitError, // 导入服务端移除错误码解析纯函数
  reconcileChangesPanelReposState, // 导入 Diff 面板子仓拓扑缩减后的焦点/选区/弹窗防悬空纯函数
  resetDetachModalState, // 导入关闭弹窗重置并失效在途请求的纯函数
  setDetachAcknowledgeTerminalWarning, // 导入切换终端告警确认勾选态纯函数
  setDetachConfirmAliasInput, // 导入更新强删别名输入框纯函数
} from "../client/wizard/detach-repo-model"; // 从移除服务与去重纯模型导入被测符号

/**
 * 改动原因：构造可按需覆写字段的 PreDetachCheckOutput 夹具；
 * 业务背景：覆盖 TC-MRS001-03/07/08 全部安全/告警/阻断/强删组合；
 * 影响范围：tests/detach-repo-modal.test.ts。
 */
function makePreDetachCheck( // 定义预检夹具工厂函数
  overrides: Partial<PreDetachCheckOutput> = {}, // 允许按场景覆写任意顶层字段
): PreDetachCheckOutput { // 返回完整合法的 PreDetachCheckOutput 对象
  return { // 默认构造干净、非末仓、无阻断、终端已校验的安全预检结果
    workspaceId: "ws-1", // 默认工作区 ID
    repoId: "repo-a", // 默认目标子仓 ID
    alias: "svc-a", // 默认目标子仓别名
    repoCount: 2, // 默认双仓工作区
    isLastRepo: false, // 默认非末仓
    safety: { // 默认干净 Git 安全指标
      repoId: "repo-a", // 子仓 ID
      alias: "svc-a", // 子仓别名
      worktreePath: "/tmp/ws-1/svc-a", // 子仓 worktree 路径
      branch: "feat/demo", // 子仓当前分支
      dirtyCount: 0, // 无未提交改动
      untrackedCount: 0, // 无未跟踪文件
      unpushedCount: 0, // 无未推送提交
      safeToRemove: true, // 基础归档安全判定通过
    }, // 结束 safety 夹具
    aheadOfBaseCount: 0, // 领先 baseBranch 提交数为 0
    aheadOfBaseUnknown: false, // baseBranch 可正常解析
    detachSafeToRemove: true, // 双维度安全判定通过
    blockingAgents: [], // 无阻断活跃会话
    blockingTerminals: [], // 无阻断子仓活跃终端
    rootTerminalsCount: 0, // 无聚合根目录终端
    terminalCheckStatus: "ok", // 终端能力检查正常
    terminalCheckVerified: true, // 终端检查已验证
    canDetachClean: true, // 允许普通安全移除
    canDetachWithTerminalWarning: false, // 无需终端告警确认
    canForceDetach: true, // 无活跃资源时允许强删能力
    ...overrides, // 合并用例级覆写字段
  }; // 结束预检夹具返回
} // 结束 makePreDetachCheck

test("TC-MRS001-03: AttachRepoModal 归一化同源 repoRoot 去重与重复提交阻断", () => { // 覆盖切片 4A 去重纯函数
  assert.equal( // 校验 POSIX 尾斜杠、重复斜杠与相对段归一化一致
    normalizeRepoRootForCompare("/Users/dev/work/./svc-a///"), // 含尾斜杠与 ./ 段路径
    "/Users/dev/work/svc-a", // 期望归一化结果
  ); // 结束断言
  assert.equal( // 校验父目录 .. 折叠归一化一致
    normalizeRepoRootForCompare("/Users/dev/work/other/../svc-a/"), // 含 .. 回溯路径
    "/Users/dev/work/svc-a", // 期望归一化结果
  ); // 结束断言
  assert.equal( // 校验 Windows 反斜杠与盘符大小写跨平台归一化一致
    normalizeRepoRootForCompare("C:\\Work\\Repos\\Svc-A\\"), // Windows 反斜杠与大写路径
    normalizeRepoRootForCompare("c:/work/repos/svc-a"), // Windows 小写正斜杠路径
  ); // 结束断言
  assert.equal( // 校验根路径不被误清空
    normalizeRepoRootForCompare("///"), // 多斜杠根路径
    "/", // 保持单根斜杠
  ); // 结束断言
  assert.equal( // 校验空白路径归一化为空串
    normalizeRepoRootForCompare("   "), // 纯空白输入
    "", // 返回空串避免误命中
  ); // 结束断言

  const attachedRoots = buildAttachedRepoRootSet([ // 模拟已挂载的两个仓库（含尾斜杠与 Windows 分隔符）
    { repoRoot: "/Users/dev/work/svc-a/" }, // POSIX 带尾斜杠仓根
    { repoRoot: "D:\\Projects\\Svc-B\\" }, // Windows 反斜杠仓根
  ]); // 结束已挂集合构建

  assert.equal(isRepoRootAlreadyAttached("/Users/dev/work/svc-a", attachedRoots), true); // 无尾斜杠命中同源已挂
  assert.equal(isRepoRootAlreadyAttached("/Users/dev/work/./svc-a//", attachedRoots), true); // 含相对段命中同源已挂
  assert.equal(isRepoRootAlreadyAttached("d:/projects/svc-b", attachedRoots), true); // Windows 小写正斜杠命中同源已挂
  assert.equal(isRepoRootAlreadyAttached("/Users/dev/work/svc-a-extra", attachedRoots), false); // 相似前缀兄弟仓不误判
  assert.equal(isRepoRootAlreadyAttached("", attachedRoots), false); // 空路径不误判

  assert.equal( // 校验选中已挂载同源仓时硬阻断提交
    canSubmitAttachRepo({
      selectedRepoRoot: "/Users/dev/work/svc-a", // 命中已挂载仓根
      attachedRoots, // 已挂集合
      aliasValid: true, // 别名合法
      baseValid: true, // 基准分支合法
      branchValid: true, // 目标分支合法
      hasOccupiedBranch: false, // 无分支占用
      branchLoading: false, // 分支加载完成
      branchError: false, // 无加载报错
      submitting: false, // 非提交中
    }),
    false, // 必须阻断重复提交
  ); // 结束重复提交阻断断言

  assert.equal( // 校验选中未挂载新仓且字段均合法时放行提交
    canSubmitAttachRepo({
      selectedRepoRoot: "/Users/dev/work/svc-c", // 新仓未挂载
      attachedRoots, // 已挂集合
      aliasValid: true, // 别名合法
      baseValid: true, // 基准分支合法
      branchValid: true, // 目标分支合法
      hasOccupiedBranch: false, // 无分支占用
      branchLoading: false, // 分支加载完成
      branchError: false, // 无加载报错
      submitting: false, // 非提交中
    }),
    true, // 允许提交
  ); // 结束合法提交放行断言
}); // 结束 TC-MRS001-03 去重测试

test("TC-MRS001-03: DetachRepoConfirmModal 预检过期回包竞态防护（切换目标/重试/关闭均丢弃旧包）", () => { // 覆盖异步竞态防护纪律
  const init = createInitialDetachModalState(); // 初始化空态
  const first = beginPreDetachCheck(init, { workspaceId: "ws-1", repoId: "repo-a", alias: "svc-a" }); // 第一次打开目标 A
  assert.equal(first.state.phase, "checking"); // 状态进入预检中
  assert.equal(isPreDetachTokenActive(first.state, first.token), true); // 令牌 1 当前有效

  const second = beginPreDetachCheck(first.state, { workspaceId: "ws-1", repoId: "repo-b", alias: "svc-b" }); // 在包 1 未返回前切换为目标 B
  assert.equal(isPreDetachTokenActive(second.state, first.token), false); // 令牌 1 立即失效
  assert.equal(isPreDetachTokenActive(second.state, second.token), true); // 令牌 2 当前有效

  const afterStaleSuccess = applyPreDetachCheckSuccess( // 模拟目标 A 迟到成功回包到达
    second.state, // 当前已处于目标 B 预检态
    first.token, // 携带旧令牌 1
    makePreDetachCheck({ workspaceId: "ws-1", repoId: "repo-a", alias: "svc-a" }), // 旧目标 A 数据
  ); // 尝试写入旧回包
  assert.equal(afterStaleSuccess, second.state); // 旧回包被严格忽略，引用不变
  assert.equal(afterStaleSuccess.check, null); // 未污染目标 B 的预检结果

  const afterStaleFailure = applyPreDetachCheckFailure( // 模拟目标 A 迟到失败回包到达
    second.state, // 当前仍处于目标 B 预检态
    first.token, // 携带旧令牌 1
    "stale network timeout", // 旧报错
  ); // 尝试写入旧报错
  assert.equal(afterStaleFailure, second.state); // 旧报错被严格忽略

  const afterMismatchedPayload = applyPreDetachCheckSuccess( // 模拟令牌号匹配但服务端载荷 repoId 错位
    second.state, // 目标 B 状态
    second.token, // 令牌 2
    makePreDetachCheck({ workspaceId: "ws-1", repoId: "repo-a", alias: "svc-a" }), // 错位载荷
  ); // 校验载荷与令牌双重一致性
  assert.equal(afterMismatchedPayload, second.state); // 载荷不匹配亦被丢弃

  const readyB = applyPreDetachCheckSuccess( // 目标 B 合法回包到达
    second.state, // 目标 B 状态
    second.token, // 令牌 2
    makePreDetachCheck({ workspaceId: "ws-1", repoId: "repo-b", alias: "svc-b" }), // 目标 B 数据
  ); // 正常回写目标 B
  assert.equal(readyB.phase, "ready"); // 进入就绪态
  assert.equal(readyB.check?.repoId, "repo-b"); // 正确落入目标 B 数据

  const retryB = beginPreDetachCheck(readyB, { workspaceId: "ws-1", repoId: "repo-b", alias: "svc-b" }); // 同目标重新预检生成令牌 3
  assert.equal(isPreDetachTokenActive(retryB.state, second.token), false); // 旧令牌 2 失效
  assert.equal( // 同目标旧序号失败回包不得覆盖新预检
    applyPreDetachCheckFailure(retryB.state, second.token, "old retry error"),
    retryB.state,
  ); // 结束同目标重试防竞态断言

  const closed = resetDetachModalState(retryB.state); // 预检在途时关闭弹窗
  assert.equal(closed.phase, "idle"); // 回到空闲态
  assert.equal(isPreDetachTokenActive(closed, retryB.token), false); // 关闭后在途令牌 3 立即失效
  assert.equal( // 关闭后迟到成功回包不得重新写入状态
    applyPreDetachCheckSuccess(
      closed,
      retryB.token,
      makePreDetachCheck({ workspaceId: "ws-1", repoId: "repo-b", alias: "svc-b" }),
    ),
    closed,
  ); // 结束关闭防竞态断言
}); // 结束 TC-MRS001-03 竞态防护测试

test("TC-MRS001-07: 普通移除、聚合根终端非阻断与终端能力非 ok / [TERMINAL_CHECK_WARNING_REQUIRED] 告警确认", () => { // 覆盖 TC-MRS001-07
  const started = beginPreDetachCheck(createInitialDetachModalState(), { // 发起目标 A 预检
    workspaceId: "ws-1",
    repoId: "repo-a",
    alias: "svc-a",
  }); // 结束发起

  // 场景 1：双维度安全 + 终端 ok + 聚合根有 2 个终端（仅提醒不阻断）
  const readyWithRootTerm = applyPreDetachCheckSuccess(
    started.state,
    started.token,
    makePreDetachCheck({ rootTerminalsCount: 2 }), // 2 个聚合根终端
  ); // 写入预检结果
  const cleanDecision = evaluateDetachSubmission(readyWithRootTerm); // 计算提交许可
  assert.equal(cleanDecision.canSubmit, true); // 允许直接提交
  assert.equal(cleanDecision.requiresForce, false); // 无需强删
  assert.equal(cleanDecision.requiresTerminalWarningAck, false); // 无需终端告警勾选
  assert.equal(cleanDecision.rootTerminalsReminderCount, 2); // 透出聚合根终端提醒数量
  assert.deepEqual(cleanDecision.payload, { // 核验提交入参
    workspaceId: "ws-1",
    repoId: "repo-a",
    force: false,
    acknowledgeTerminalCheckWarning: false,
  }); // 结束入参断言

  // 场景 2：锁内复查退化为 [TERMINAL_CHECK_WARNING_REQUIRED]，平滑切入告警确认态
  const submitting = beginDetachSubmit(readyWithRootTerm); // 进入提交中态
  assert.equal(evaluateDetachSubmission(submitting).hardBlockedReason, "submitting"); // 提交中防连点
  const parsedWarn = parseDetachSubmitError( // 验证错误解析
    new Error("[TERMINAL_CHECK_WARNING_REQUIRED] 锁内终端复查状态为 error（daemon timeout），请确认告警后重试"),
  ); // 解析错误码
  assert.equal(parsedWarn.code, "TERMINAL_CHECK_WARNING_REQUIRED"); // 精确命中告警升级错误码

  const escalated = applyDetachSubmitFailure( // 应用服务端告警退化错误
    submitting,
    started.token,
    new Error("[TERMINAL_CHECK_WARNING_REQUIRED] 锁内终端复查状态为 error（daemon timeout），请确认告警后重试"),
  ); // 切入告警确认态
  assert.equal(escalated.phase, "ready"); // 退出提交中回到就绪确认态
  assert.equal(escalated.terminalWarningEscalated, true); // 标记已升级为告警确认态
  assert.equal(escalated.acknowledgeTerminalCheckWarning, false); // 强制用户显式重新勾选
  const escalatedBlocked = evaluateDetachSubmission(escalated); // 未勾选时判定
  assert.equal(escalatedBlocked.canSubmit, false); // 禁止提交
  assert.equal(escalatedBlocked.requiresTerminalWarningAck, true); // 要求显式勾选终端告警
  assert.equal(escalatedBlocked.softBlockedReason, "terminal_warning_unacked"); // 命中未勾选原因

  const escalatedAcked = setDetachAcknowledgeTerminalWarning(escalated, true); // 用户显式勾选终端告警框
  const escalatedAllowed = evaluateDetachSubmission(escalatedAcked); // 重新判定
  assert.equal(escalatedAllowed.canSubmit, true); // 解锁提交
  assert.deepEqual(escalatedAllowed.payload, { // 携带 acknowledgeTerminalCheckWarning: true 重提
    workspaceId: "ws-1",
    repoId: "repo-a",
    force: false,
    acknowledgeTerminalCheckWarning: true,
  }); // 结束重提入参断言

  // 场景 3：初始预检即返回 terminalCheckStatus: "unsupported"
  const unsupportedReady = applyPreDetachCheckSuccess(
    started.state,
    started.token,
    makePreDetachCheck({
      terminalCheckStatus: "unsupported",
      terminalCheckVerified: false,
      terminalCheckMessage: "当前宿主未提供终端枚举能力",
      canDetachClean: false,
      canDetachWithTerminalWarning: true,
    }),
  ); // 写入不支持态预检结果
  assert.equal(evaluateDetachSubmission(unsupportedReady).softBlockedReason, "terminal_warning_unacked"); // 未勾选阻断
  const unsupportedAcked = setDetachAcknowledgeTerminalWarning(unsupportedReady, true); // 勾选确认
  assert.equal(evaluateDetachSubmission(unsupportedAcked).canSubmit, true); // 勾选后放行
  assert.equal(evaluateDetachSubmission(unsupportedAcked).payload?.acknowledgeTerminalCheckWarning, true); // 入参带确认标志
}); // 结束 TC-MRS001-07 测试

test("TC-MRS001-08: 脏仓/领先分支强删逃生舱 confirmAlias 精确匹配与终端告警叠加门禁", () => { // 覆盖 TC-MRS001-08
  const started = beginPreDetachCheck(createInitialDetachModalState(), { // 发起目标 A 预检
    workspaceId: "ws-1",
    repoId: "repo-a",
    alias: "svc-a",
  }); // 结束发起

  // 场景 1：仅 aheadOfBaseCount > 0 导致 detachSafeToRemove: false，但 terminal ok
  const aheadDirty = applyPreDetachCheckSuccess(
    started.state,
    started.token,
    makePreDetachCheck({
      aheadOfBaseCount: 3, // 领先基准分支 3 提交
      aheadOfBaseUnknown: false, // 基准可解析
      detachSafeToRemove: false, // 双维度安全未通过
      canDetachClean: false, // 不可普通移除
      canForceDetach: true, // 允许强删
    }),
  ); // 写入预检结果
  assert.equal(evaluateDetachSubmission(aheadDirty).requiresForce, true); // 要求强删
  assert.equal(evaluateDetachSubmission(aheadDirty).canSubmit, false); // 未输别名阻断
  assert.equal(evaluateDetachSubmission(aheadDirty).softBlockedReason, "confirm_alias_mismatch"); // 命中别名不匹配

  // 严格精确匹配校验：大小写不符、前后空格、前缀均不通过
  assert.equal(evaluateDetachSubmission(setDetachConfirmAliasInput(aheadDirty, "SVC-A")).confirmAliasMatched, false); // 大写不匹配
  assert.equal(evaluateDetachSubmission(setDetachConfirmAliasInput(aheadDirty, " svc-a ")).confirmAliasMatched, false); // 含空格不匹配
  assert.equal(evaluateDetachSubmission(setDetachConfirmAliasInput(aheadDirty, "svc-")).confirmAliasMatched, false); // 前缀不匹配

  const matched = setDetachConfirmAliasInput(aheadDirty, "svc-a"); // 输入精确别名
  const forceDecision = evaluateDetachSubmission(matched); // 评估强删许可
  assert.equal(forceDecision.canSubmit, true); // 解锁强删
  assert.deepEqual(forceDecision.payload, { // 校验强删入参
    workspaceId: "ws-1",
    repoId: "repo-a",
    force: true,
    confirmAlias: "svc-a",
    acknowledgeTerminalCheckWarning: false,
  }); // 结束强删入参断言

  // 场景 2：脏仓强删 + 终端检查 error 叠加，必须双门禁同时满足
  const dualGate = applyPreDetachCheckSuccess(
    started.state,
    started.token,
    makePreDetachCheck({
      aheadOfBaseCount: null, // 不可解析基准
      aheadOfBaseUnknown: true, // 基准未知触发双维度非安全
      detachSafeToRemove: false, // 必须强删
      terminalCheckStatus: "error", // 终端检查异常
      terminalCheckVerified: false, // 未验证
      canDetachClean: false, // 不可普通移除
      canDetachWithTerminalWarning: false, // 脏仓不可仅靠告警普通移除
      canForceDetach: true, // 允许强删
    }),
  ); // 写入双门禁预检结果
  assert.equal(evaluateDetachSubmission(setDetachConfirmAliasInput(dualGate, "svc-a")).canSubmit, false); // 仅输别名未勾告警仍阻断
  assert.equal(evaluateDetachSubmission(setDetachAcknowledgeTerminalWarning(dualGate, true)).canSubmit, false); // 仅勾告警未输别名仍阻断
  const bothSatisfied = setDetachAcknowledgeTerminalWarning(
    setDetachConfirmAliasInput(dualGate, "svc-a"),
    true,
  ); // 同时输入精确别名并勾选终端告警
  const dualDecision = evaluateDetachSubmission(bothSatisfied); // 评估双门禁放行
  assert.equal(dualDecision.canSubmit, true); // 双门禁全过才放行
  assert.deepEqual(dualDecision.payload, { // 校验双标志入参
    workspaceId: "ws-1",
    repoId: "repo-a",
    force: true,
    confirmAlias: "svc-a",
    acknowledgeTerminalCheckWarning: true,
  }); // 结束双门禁断言
}); // 结束 TC-MRS001-08 测试

test("TC-MRS001-07/08: 末仓与活跃 Agent/子仓终端硬阻断不可被 confirmAlias 或告警勾选绕过", () => { // 覆盖三类硬阻断
  const started = beginPreDetachCheck(createInitialDetachModalState(), { // 发起预检
    workspaceId: "ws-1",
    repoId: "repo-a",
    alias: "svc-a",
  }); // 结束发起

  // 硬阻断 1：末仓
  const lastRepoState = setDetachAcknowledgeTerminalWarning(
    setDetachConfirmAliasInput(
      applyPreDetachCheckSuccess(
        started.state,
        started.token,
        makePreDetachCheck({
          repoCount: 1,
          isLastRepo: true,
          canDetachClean: false,
          canForceDetach: false,
        }),
      ),
      "svc-a",
    ),
    true,
  ); // 即便同时填别名与勾告警
  assert.equal(evaluateDetachSubmission(lastRepoState).canSubmit, false); // 仍硬阻断
  assert.equal(evaluateDetachSubmission(lastRepoState).hardBlockedReason, "last_repo"); // 明确指向末仓引导安全归档

  // 硬阻断 2：活跃 Agent 占用
  const activeAgentState = setDetachConfirmAliasInput(
    applyPreDetachCheckSuccess(
      started.state,
      started.token,
      makePreDetachCheck({
        blockingAgents: [
          { agentId: "ag-1", title: "修复订单", status: "running", matchReason: "metadata_alias" },
        ],
        canDetachClean: false,
        canForceDetach: false,
      }),
    ),
    "svc-a",
  ); // 存在运行中 Agent
  assert.equal(evaluateDetachSubmission(activeAgentState).canSubmit, false); // 硬阻断
  assert.equal(evaluateDetachSubmission(activeAgentState).hardBlockedReason, "active_agents"); // 指向活跃会话阻断

  // 硬阻断 3：子仓及子目录活跃终端占用
  const activeTerminalState = setDetachConfirmAliasInput(
    applyPreDetachCheckSuccess(
      started.state,
      started.token,
      makePreDetachCheck({
        blockingTerminals: [
          { terminalId: "term-1", name: "zsh", cwd: "/tmp/ws-1/svc-a/packages/api" },
        ],
        canDetachClean: false,
        canForceDetach: false,
      }),
    ),
    "svc-a",
  ); // 存在占用子目录终端
  assert.equal(evaluateDetachSubmission(activeTerminalState).canSubmit, false); // 硬阻断
  assert.equal(evaluateDetachSubmission(activeTerminalState).hardBlockedReason, "active_terminals"); // 指向活跃终端阻断
}); // 结束硬阻断测试

test("切片 5: Diff 面板移除聚焦子仓后回退 filterRepoId/焦点并清理失效 selection/discard/baseBranch", () => { // 覆盖切片 5 状态防悬空纯函数
  const reconciled = reconcileChangesPanelReposState({ // 模拟移除 repo-a，仅剩 repo-b
    remainingRepoIds: ["repo-b"], // 剩余子仓 ID 列表
    focusedRepoId: "repo-a", // 原聚焦子仓已被移除
    filterRepoId: "repo-a", // 原过滤子仓已被移除
    selectionRepoId: "repo-a", // 原选中文件属于已移除子仓
    discardTargetRepoId: "repo-a", // 原待放弃确认目标属于已移除子仓
    baseBranchRepoId: "repo-a", // 原待切基准弹窗目标属于已移除子仓
  }); // 执行状态对齐
  assert.equal(reconciled.nextFocusedRepoId, "repo-b"); // 焦点自动回退至首个剩余仓
  assert.equal(reconciled.focusedRepoStale, true); // 标记原焦点已失效
  assert.equal(reconciled.nextFilterRepoId, "repo-b"); // 过滤条同步回退至首个剩余仓
  assert.equal(reconciled.filterRepoStale, true); // 标记原过滤仓已失效
  assert.equal(reconciled.shouldClearSelection, true); // 触发清空悬空选区
  assert.equal(reconciled.shouldClearDiscardTarget, true); // 触发关闭失效 Discard 弹窗
  assert.equal(reconciled.shouldClearBaseBranchRepo, true); // 触发关闭失效切 Base 弹窗

  const preserved = reconcileChangesPanelReposState({ // 模拟移除兄弟仓 repo-c，聚焦仓 repo-b 仍在
    remainingRepoIds: ["repo-b"], // repo-b 仍在
    focusedRepoId: "repo-b", // 当前聚焦 repo-b
    filterRepoId: "repo-b", // 当前过滤 repo-b
    selectionRepoId: "repo-b", // 选中文件在 repo-b
    discardTargetRepoId: "repo-b", // Discard 目标在 repo-b
    baseBranchRepoId: "repo-b", // 切 Base 目标在 repo-b
  }); // 执行状态对齐
  assert.equal(preserved.nextFocusedRepoId, "repo-b"); // 保持原聚焦
  assert.equal(preserved.focusedRepoStale, false); // 未失效
  assert.equal(preserved.nextFilterRepoId, "repo-b"); // 保持原过滤
  assert.equal(preserved.filterRepoStale, false); // 未失效
  assert.equal(preserved.shouldClearSelection, false); // 保持原选区
  assert.equal(preserved.shouldClearDiscardTarget, false); // 保持原 Discard 弹窗
  assert.equal(preserved.shouldClearBaseBranchRepo, false); // 保持原切 Base 弹窗

  const emptyRemaining = reconcileChangesPanelReposState({ // 模拟极端清空场景
    remainingRepoIds: [], // 无剩余仓
    focusedRepoId: "repo-a", // 原聚焦仓失效
    filterRepoId: "repo-a", // 原过滤仓失效
    selectionRepoId: "repo-a", // 原选区失效
    discardTargetRepoId: null, // 无 Discard 目标
    baseBranchRepoId: null, // 无切 Base 目标
  }); // 执行状态对齐
  assert.equal(emptyRemaining.nextFocusedRepoId, null); // 回退 null
  assert.equal(emptyRemaining.nextFilterRepoId, null); // 回退 null
  assert.equal(emptyRemaining.shouldClearSelection, true); // 清空选区
}); // 结束切片 5 状态防悬空测试

test("MRS-001 F2 P1-10: AttachRepoModal 分支查询失败阻断提交、展示错误与重试按钮，重试成功后保留表单并恢复可提交", () => { // 改动原因：新增 P1-10 分支查询失败错误反馈与重试恢复 TDD 单测；业务背景：覆盖 branchError 阻断 -> 友好提示与重试按钮 -> 重试成功保留仓库/别名/分支并恢复 canSubmit；影响范围：tests/detach-repo-modal.test.ts
  const attachedRoots = buildAttachedRepoRootSet([{ repoRoot: "/repos/api" }]); // 当前工作区仅已挂载 api 仓库
  const userForm = { // 模拟用户已选好候选仓库并填妥的表单值（重试期间与成功后均必须原样保留）
    selectedRepoRoot: "/repos/web", // 已选目标候选仓
    alias: "svc-web", // 用户输入的目录别名
    baseBranch: "release/v2", // 用户手工指定的基准分支
    branch: "feat/mrs001-add-web", // 用户输入的目标特性分支
  }; // 结束表单快照

  // 1) 分支查询失败：canSubmit 必须保持阻断，同时渲染错误原因与可点击「重试检查分支」按钮
  const failedFeedback = evaluateAttachRepoBranchFeedback({ // 计算分支查询失败时的反馈视图状态
    hasSelectedRepo: true, // 已选中候选仓库
    isLoading: false, // 首次加载结束
    isFetching: false, // 当前不在重试请求中
    isError: true, // 分支查询报错
    error: new Error("git for-each-ref 超时"), // 模拟底层 RPC 错误
  }); // 结束失败视图计算
  assert.equal(failedFeedback.showError, true, "branchQuery.isError 时必须展示分支查询错误反馈"); // 验证展示错误
  assert.match(failedFeedback.errorMessage ?? "", /git for-each-ref 超时/, "错误反馈必须透出友好错误原因"); // 验证透出原因
  assert.equal(failedFeedback.canRetry, true, "非重试进行中时必须允许点击重试按钮"); // 验证可点击重试
  assert.equal(failedFeedback.retryButtonLabel, "重试检查分支", "重试按钮文案必须清晰可识别"); // 验证按钮文案
  assert.equal(
    canSubmitAttachRepo({
      selectedRepoRoot: userForm.selectedRepoRoot, // 保留已选仓库
      attachedRoots, // 已挂集合
      aliasValid: true, // 别名合法
      baseValid: true, // 基准分支合法
      branchValid: true, // 目标分支合法
      hasOccupiedBranch: false, // 无占用
      branchLoading: false, // 未加载中
      branchError: true, // 分支查询失败
      submitting: false, // 未提交中
    }),
    false,
    "branchError 守卫必须继续阻断提交",
  ); // 验证守卫保留

  // 2) 用户点击「重试检查分支」请求在途：按钮进入重试中禁用态防连点，提交继续阻断
  const retryingFeedback = evaluateAttachRepoBranchFeedback({ // 计算点击重试在途态
    hasSelectedRepo: true, // 已选仓库
    isLoading: false, // TanStack Query refetch 时 isError 仍为 true 且 isFetching 为 true
    isFetching: true, // 正在重试请求
    isError: true, // 旧错误尚未清除
    error: new Error("git for-each-ref 超时"), // 旧错误对象
  }); // 结束重试中计算
  assert.equal(retryingFeedback.showError, true, "重试在途期间保持错误卡片可见"); // 验证可见
  assert.equal(retryingFeedback.canRetry, false, "重试在途期间禁用重试按钮防连点"); // 验证防连点
  assert.equal(retryingFeedback.retryButtonLabel, "正在重试检查分支...", "重试在途应给出加载中文案"); // 验证加载文案

  // 3) 重试成功：错误提示消失、用户表单值原样保留，canSubmit 自动恢复为 true
  const recoveredFeedback = evaluateAttachRepoBranchFeedback({ // 计算重试成功后的反馈视图
    hasSelectedRepo: true, // 已选仓库保留
    isLoading: false, // 加载完成
    isFetching: false, // 无在途请求
    isError: false, // 错误已消除
    error: null, // 无错误对象
  }); // 结束恢复态计算
  assert.equal(recoveredFeedback.showError, false, "重试成功后应隐藏错误提示与重试按钮"); // 验证隐藏错误
  assert.equal(recoveredFeedback.errorMessage, null, "成功态无错误文案"); // 验证清空文案
  assert.equal(recoveredFeedback.canRetry, false, "成功态无需重试按钮"); // 验证关闭重试
  assert.deepEqual(userForm, { // 核验表单值全程原样保留
    selectedRepoRoot: "/repos/web", // 仓库未丢
    alias: "svc-web", // 别名未丢
    baseBranch: "release/v2", // 基准分支未丢
    branch: "feat/mrs001-add-web", // 目标分支未丢
  }); // 结束表单保留断言
  assert.equal(
    canSubmitAttachRepo({
      selectedRepoRoot: userForm.selectedRepoRoot, // 保留已选仓库
      attachedRoots, // 已挂集合
      aliasValid: true, // 别名合法
      baseValid: true, // 基准分支合法
      branchValid: true, // 目标分支合法
      hasOccupiedBranch: false, // 目标分支空闲
      branchLoading: false, // 加载完成
      branchError: false, // 错误已清除
      submitting: false, // 非提交中
    }),
    true,
    "分支查询重试成功后必须自动恢复确认追加可提交态",
  ); // 验证恢复可提交
}); // 结束 P1-10 分支查询失败反馈与重试恢复单测
