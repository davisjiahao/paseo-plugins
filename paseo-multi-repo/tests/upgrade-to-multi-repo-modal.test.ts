import assert from "node:assert/strict"; // 引入严格断言模块用于单元测试校验
import test from "node:test"; // 引入 Node 内置测试运行器
import type { MultiRepoMeta, PreUpgradeCheckOutput, UpgradeToMultiRepoOutput } from "../shared/schema"; // 引入共享单仓升级与元数据契约类型
import {
  applyPreUpgradeCheckFailure, // 待测：预检失败回写与过期令牌拦截纯函数
  applyPreUpgradeCheckSuccess, // 待测：预检成功回写、建议分支同步与过期令牌拦截纯函数
  applyRetryUpgradeHandoffFailure, // 待测：重试移交失败回写纯函数
  applyRetryUpgradeHandoffSuccess, // 待测：重试移交成功/再失败回写纯函数
  applyUpgradeSubmitFailure, // 待测：提交失败回写及 [SOURCE_HEAD_CHANGED] 状态切换纯函数
  applyUpgradeSubmitSuccess, // 待测：提交成功与部分成功（handoff.status === "failed"）状态切换纯函数
  beginPreUpgradeCheck, // 待测：启动预检并签发递增请求令牌纯函数
  beginRetryUpgradeHandoff, // 待测：进入重试移交态纯函数
  beginUpgradeSubmit, // 待测：进入升级提交态纯函数
  buildDirtyWorkspaceBlockingMessage, // 待测：脏仓阻断文案构造纯函数（提示提交或 git stash，禁 git add）
  buildRetryUpgradeHandoffPayload, // 待测：部分成功重试参数构造纯函数（仅用服务端合法绑定 sourceAgentId）
  canOfferNativeSingleRepoUpgrade, // 待测：原生单仓升级入口资格判定纯函数
  createAsyncSubmitGuard, // 改动原因：导入 P1-07 异步提交代次守卫控制器；业务背景：拦截弹窗关闭/卸载/切换目标后的过期提交回包；影响范围：tests/upgrade-to-multi-repo-modal.test.ts
  createInitialUpgradeModalState, // 待测：升级弹窗初始状态工厂
  evaluateUpgradeSubmission, // 待测：升级提交资格与 RPC 载荷构造纯函数
  executeGuardedRetryHandoff, // 改动原因：导入 P1-07 带代次守卫的重试移交执行器；业务背景：延迟 Promise 验证过期重试响应不导航不覆写；影响范围：tests/upgrade-to-multi-repo-modal.test.ts
  executeGuardedUpgradeSubmit, // 改动原因：导入 P1-07 带代次守卫的升级提交执行器；业务背景：延迟 Promise 验证过期升级响应仅刷新全局缓存不导航；影响范围：tests/upgrade-to-multi-repo-modal.test.ts
  filterUpgradeAdditionalCandidates, // 待测：追加服务候选仓去重过滤纯函数（归一化排除源仓与已选仓）
  isPreUpgradeTokenActive, // 待测：预检异步令牌有效性校验纯函数
  parseUpgradeSubmitError, // 待测：服务端升级错误码识别纯函数
  resetUpgradeModalState, // 待测：弹窗关闭重置并失效在途令牌纯函数
  setUpgradeHandoffEnabled, // 待测：切换 Handoff 开关纯函数
  setUpgradeSelectedAdditionalRepos, // 待测：设置追加服务列表纯函数
  setUpgradeSelectedSourceAgentId, // 待测：切换候选源会话纯函数
  setUpgradeSlugInput, // 待测：修改目标 slug 纯函数
  setUpgradeSourceBranchInput, // 待测：手工编辑源服务分支纯函数
  setUpgradeTitleInput, // 待测：修改工作区标题纯函数
  shouldApplyUpgradeSubmitResult, // 改动原因：导入 P1-07 异步提交代次纯校验函数；业务背景：统一核验 epoch/mounted/open/sourceWorkspaceId；影响范围：tests/upgrade-to-multi-repo-modal.test.ts
  type UpgradeAdditionalRepoDraft, // 待测：追加服务草稿条目类型
  type UpgradeCandidateProject, // 待测：候选追加仓库描述类型
} from "../client/wizard/upgrade-to-multi-repo-model"; // 导入待实现的纯函数模型模块

/**
 * 改动原因：构造标准化 PreUpgradeCheckOutput 测试夹具；
 * 业务背景：复用一致的干净原生 Git 单仓预检基线，减少各用例重复样板；
 * 影响范围：tests/upgrade-to-multi-repo-modal.test.ts。
 */
function makePrecheck(overrides: Partial<PreUpgradeCheckOutput> = {}): PreUpgradeCheckOutput { // 构造可覆写的预检返回对象
  return { // 返回默认可升级且干净的预检夹具
    isUpgradable: true, // 默认可升级
    sourceWorkspaceId: "ws-src-1", // 默认源工作区 ID
    projectId: "proj-api", // 默认所属项目 ID
    repoRoot: "/repos/api", // 默认经 --git-common-dir 还原的主仓根路径
    currentBranch: "feat/pay", // 默认当前分支
    headSha: "1111111111111111111111111111111111111111", // 默认 40 位 HEAD SHA
    defaultBranch: "main", // 默认主干分支
    isDirty: false, // 默认工作区干净
    stagedCount: 0, // 默认无已暂存改动
    unstagedCount: 0, // 默认无未暂存改动
    untrackedCount: 0, // 默认无未跟踪文件
    suggestedSourceBranch: "feat/pay-multi", // 默认建议分支
    candidateAgents: [ // 默认含两个候选活跃会话
      {
        agentId: "agent-main-1", // 主会话 ID
        title: "支付重构主会话", // 主会话标题
        status: "idle", // 会话状态
        provider: "codex", // 模型提供方
        model: "gpt-5", // 模型标识
        parentAgentId: null, // 主会话无父级
        updatedAt: "2026-12-01T10:00:00.000Z", // 最近更新时间
      },
      {
        agentId: "agent-sub-2", // 次候选会话 ID
        title: "排查辅助会话", // 会话标题
        status: "running", // 运行中状态
        parentAgentId: "agent-main-1", // 子会话标记
        updatedAt: "2026-12-01T09:00:00.000Z", // 较早更新时间
      },
    ],
    defaultSourceAgentId: "agent-main-1", // 默认预选主会话
    ...overrides, // 应用用例覆写字段
  }; // 结束预检夹具返回
} // 结束 makePrecheck

/**
 * 改动原因：构造标准化 MultiRepoMeta 测试夹具；
 * 业务背景：覆盖 1-repo 容器资格排斥与升级部分成功元数据绑定断言；
 * 影响范围：tests/upgrade-to-multi-repo-modal.test.ts。
 */
function makeMultiRepoMeta(overrides: Partial<MultiRepoMeta> = {}): MultiRepoMeta { // 构造可覆写的多仓元数据夹具
  return { // 返回合法的 MultiRepoMeta 对象
    version: 1, // 元数据版本
    kind: "multi-repo", // 多仓元数据固定类型标识
    slug: "pay-upgrade", // 多仓目录名
    rootDir: "/Users/dev/.paseo/multi-workspaces/pay-upgrade", // 聚合根目录
    reviewedHashes: {}, // 默认空已阅文件哈希映射
    repos: [ // 默认双成员仓
      {
        id: "repo-api", // 源仓绑定 ID
        projectId: "proj-api", // 项目 ID
        alias: "api", // 源仓别名
        repoRoot: "/repos/api", // 源仓主根
        worktreePath: "/Users/dev/.paseo/multi-workspaces/pay-upgrade/api", // worktree 路径
        baseBranch: "main", // 基准分支
        branch: "feat/pay-multi", // 特性分支
      },
      {
        id: "repo-web", // 追加仓绑定 ID
        projectId: "proj-web", // 项目 ID
        alias: "web", // 追加仓别名
        repoRoot: "/repos/web", // 追加仓主根
        worktreePath: "/Users/dev/.paseo/multi-workspaces/pay-upgrade/web", // worktree 路径
        baseBranch: "main", // 基准分支
        branch: "feat/pay-upgrade", // 特性分支
      },
    ],
    serviceAuditLog: [], // 默认空审计日志
    ...overrides, // 应用覆写字段
  }; // 结束元数据夹具返回
} // 结束 makeMultiRepoMeta

/**
 * 改动原因：构造追加服务草稿夹具；
 * 业务背景：复用合法追加兄弟服务配置，聚焦验证提交资格与载荷透传；
 * 影响范围：tests/upgrade-to-multi-repo-modal.test.ts。
 */
function makeAdditionalRepo(
  overrides: Partial<UpgradeAdditionalRepoDraft> = {},
): UpgradeAdditionalRepoDraft { // 构造追加服务草稿对象
  return { // 返回默认合法的 web 服务草稿
    projectId: "proj-web", // 归属项目 ID
    repoRoot: "/repos/web", // 物理仓根
    displayName: "web", // 展示名称
    alias: "web", // 子仓别名
    baseBranch: "main", // 基准分支
    branch: "feat/pay-upgrade", // 目标分支
    ...overrides, // 应用覆写字段
  }; // 结束草稿返回
} // 结束 makeAdditionalRepo

test("canOfferNativeSingleRepoUpgrade 严格遵循原生 Git / 1-repo 容器 / 非 Git 资格矩阵", () => { // 覆盖原生单仓入口资格矩阵
  const oneRepoMeta = makeMultiRepoMeta({ repos: [makeMultiRepoMeta().repos[0]!] }); // 构造 1-repo 容器元数据
  const multiRepoMeta = makeMultiRepoMeta(); // 构造 2-repo 多仓元数据
  const gitInfo = { commonDir: "/repos/api/.git", repoName: "api" }; // 构造已探测到的 Git 归属信息

  assert.equal(canOfferNativeSingleRepoUpgrade({ projectKind: "git" }, null, undefined), true); // 原生 Git 单仓（未探测）放行
  assert.equal(canOfferNativeSingleRepoUpgrade({ projectKind: "git" }, null, null), true); // 原生 Git 单仓（projectKind=git）放行
  assert.equal(canOfferNativeSingleRepoUpgrade({ projectKind: "git" }, null, gitInfo), true); // 原生 Git 单仓（已探测 Git）放行
  assert.equal(canOfferNativeSingleRepoUpgrade({ projectKind: undefined }, null, gitInfo), true); // 未标 projectKind 但已探测 Git 归属放行
  assert.equal(canOfferNativeSingleRepoUpgrade({ projectKind: "git" }, oneRepoMeta, gitInfo), false); // 1-repo 容器严禁展示升级入口
  assert.equal(canOfferNativeSingleRepoUpgrade({ projectKind: "directory" }, multiRepoMeta, null), false); // 多仓容器严禁展示升级入口
  assert.equal(canOfferNativeSingleRepoUpgrade({ projectKind: "non_git" }, null, null), false); // 显式非 Git 单仓严禁展示升级入口
  assert.equal(canOfferNativeSingleRepoUpgrade({ projectKind: "directory" }, null, null), false); // 普通非 Git 目录严禁展示升级入口
  assert.equal(canOfferNativeSingleRepoUpgrade({ projectKind: undefined }, null, null), false); // 无 Git 标记且未探测到 Git 严禁展示升级入口
}); // 结束资格矩阵测试

test("预检过期回包竞态防护：切换目标、快速修改 slug 或关闭弹窗后旧回包绝不覆写状态", () => { // 覆盖 async-ui-stale-write-guard 竞态防护
  let state = createInitialUpgradeModalState(); // 初始化弹窗空闲态
  const first = beginPreUpgradeCheck(state, { sourceWorkspaceId: "ws-a", slug: "slug-a" }); // 发起源工作区 A 的首次预检
  state = first.state; // 更新状态至 A 预检中
  assert.equal(isPreUpgradeTokenActive(state, first.token), true); // 确认首个令牌活跃

  // 场景 1：快速修改 slug 触发第 2 次预检，旧 slug-a 的晚到成功/失败回包必须被丢弃
  const slugChanged = beginPreUpgradeCheck(state, {
    sourceWorkspaceId: "ws-a", // 同一源工作区
    slug: "slug-b", // 新 slug
    preserveForm: true, // 保留表单输入
  }); // 发起 slug-b 的新预检
  state = slugChanged.state; // 切换状态至新代际
  assert.equal(isPreUpgradeTokenActive(state, first.token), false); // 旧 slug 令牌立即失效
  assert.equal(isPreUpgradeTokenActive(state, slugChanged.token), true); // 新 slug 令牌生效

  const afterStaleSuccess = applyPreUpgradeCheckSuccess(
    state,
    first.token,
    makePrecheck({ sourceWorkspaceId: "ws-a", suggestedSourceBranch: "feat/slug-a" }),
  ); // 模拟旧请求 A 迟到成功
  assert.equal(afterStaleSuccess, state); // 必须原样返回原引用，绝不覆盖
  assert.equal(afterStaleSuccess.check, null); // 未写入过期预检数据

  const afterStaleFail = applyPreUpgradeCheckFailure(state, first.token, "旧请求超时"); // 模拟旧请求迟到报错
  assert.equal(afterStaleFail, state); // 过期报错同样丢弃

  // 新请求成功回写并自动刷新建议分支
  state = applyPreUpgradeCheckSuccess(
    state,
    slugChanged.token,
    makePrecheck({ sourceWorkspaceId: "ws-a", suggestedSourceBranch: "feat/slug-b" }),
  ); // 应用新 slug 预检结果
  assert.equal(state.phase, "ready"); // 进入就绪态
  assert.equal(state.sourceBranch, "feat/slug-b"); // 建议分支已刷新为新 slug 对应值

  // 场景 2：切换至源工作区 B 后，工作区 A 的新回包或载荷错位回包必须丢弃
  const switchToB = beginPreUpgradeCheck(state, { sourceWorkspaceId: "ws-b", slug: "slug-b" }); // 切换到工作区 B
  state = switchToB.state; // 更新状态为工作区 B 预检中
  const mismatchedPayload = applyPreUpgradeCheckSuccess(
    state,
    switchToB.token,
    makePrecheck({ sourceWorkspaceId: "ws-a" }),
  ); // 模拟载荷 sourceWorkspaceId 与当前目标不符
  assert.equal(mismatchedPayload, state); // 载荷错位直接丢弃

  // 场景 3：关闭弹窗后所有在途令牌立即失效
  const closed = resetUpgradeModalState(state); // 关闭弹窗重置状态并递增代际序号
  assert.equal(isPreUpgradeTokenActive(closed, switchToB.token), false); // 关闭前的令牌全部失效
  const afterCloseLate = applyPreUpgradeCheckSuccess(
    closed,
    switchToB.token,
    makePrecheck({ sourceWorkspaceId: "ws-b" }),
  ); // 模拟关闭后迟到回包
  assert.equal(afterCloseLate, closed); // 严禁在关闭态回写
}); // 结束预检竞态防护测试

test("脏仓与不可升级阻断：严格阻断提交并提示先提交或 git stash，绝不引导 git add", () => { // 覆盖 TC-MRS001-20 脏仓与不可升级阻断
  let state = createInitialUpgradeModalState(); // 初始化状态
  const started = beginPreUpgradeCheck(state, { sourceWorkspaceId: "ws-dirty", slug: "pay-ws" }); // 发起预检
  state = applyPreUpgradeCheckSuccess(
    started.state,
    started.token,
    makePrecheck({
      sourceWorkspaceId: "ws-dirty", // 脏仓 ID
      isDirty: true, // 实时检测到未提交改动
      stagedCount: 1, // 1 个已暂存文件
      unstagedCount: 2, // 2 个未暂存改动
      untrackedCount: 1, // 1 个未跟踪文件
    }),
  ); // 回写脏仓预检结果
  state = setUpgradeTitleInput(state, "支付多仓"); // 填写合法标题
  state = setUpgradeSlugInput(state, "pay-ws"); // 填写合法 slug
  state = setUpgradeSelectedAdditionalRepos(state, [makeAdditionalRepo()]); // 选好合法追加服务

  const decision = evaluateUpgradeSubmission(state); // 计算提交资格决策
  assert.equal(decision.canSubmit, false); // 脏仓必须硬阻断提交
  assert.equal(decision.blockedReason, "dirty"); // 明确标记脏仓阻断原因
  assert.equal(decision.payload, null); // 阻断时绝不构造 RPC 载荷

  const dirtyMsg = buildDirtyWorkspaceBlockingMessage(state.check!); // 生成脏仓提示文案
  assert.match(dirtyMsg, /git stash/i); // 明确提示可使用 git stash 暂存
  assert.match(dirtyMsg, /提交/); // 明确提示先提交改动
  assert.doesNotMatch(dirtyMsg, /git\s+add/i); // 严禁引导用户执行 git add

  // 不可升级工作区（isUpgradable: false）同样硬阻断
  const nonUpgradableStart = beginPreUpgradeCheck(createInitialUpgradeModalState(), {
    sourceWorkspaceId: "ws-non-git",
  }); // 发起非 Git 工作区预检
  const nonUpgradableState = applyPreUpgradeCheckSuccess(
    nonUpgradableStart.state,
    nonUpgradableStart.token,
    makePrecheck({
      sourceWorkspaceId: "ws-non-git",
      isUpgradable: false, // 服务端权威判定不可升级
      reason: "非 Git 工作区不可升级", // 服务端不可升级原因
    }),
  ); // 回写不可升级状态
  const nonUpgradableDecision = evaluateUpgradeSubmission(nonUpgradableState); // 计算资格
  assert.equal(nonUpgradableDecision.canSubmit, false); // 硬阻断
  assert.equal(nonUpgradableDecision.blockedReason, "not_upgradable"); // 标记不可升级原因
}); // 结束脏仓阻断测试

test("追加服务候选去重过滤：归一化排除源仓 repoRoot、已选追加仓与重复路径", () => { // 覆盖源仓与已选仓去重逻辑
  const candidates: UpgradeCandidateProject[] = [ // 构造含尾斜杠、相对片段、已选仓与正常仓的候选清单
    { projectId: "p-api-1", repoRoot: "/repos/api/", displayName: "api-trailing-slash" }, // 尾斜杠同源仓（应排除）
    { projectId: "p-api-2", repoRoot: "/repos/sub/../api", displayName: "api-dotdot" }, // 含 .. 归一同源仓（应排除）
    { projectId: "p-web-1", repoRoot: "/repos/web", displayName: "web" }, // 已被选中的追加仓（应排除）
    { projectId: "p-web-dup", repoRoot: "/repos/web/", displayName: "web-dup" }, // 已选仓尾斜杠重复项（应排除）
    { projectId: "p-billing", repoRoot: "/repos/billing", displayName: "billing" }, // 合法未选候选仓（应保留）
    { projectId: "p-billing-dup", repoRoot: "/repos/billing/", displayName: "billing-dup" }, // 候选内部重复路径（去重保留首项）
  ]; // 结束候选数组

  const filtered = filterUpgradeAdditionalCandidates(candidates, "/repos/api", [
    makeAdditionalRepo({ repoRoot: "/repos/web" }),
  ]); // 执行归一化去重过滤
  assert.deepEqual(
    filtered.map((item) => item.projectId),
    ["p-billing"],
  ); // 仅保留唯一合法未选的 billing 仓

  // Windows 路径分隔符与盘符大小写一致性验证
  const winFiltered = filterUpgradeAdditionalCandidates(
    [
      { projectId: "w-src", repoRoot: "C:\\Work\\API\\", displayName: "API" }, // 与源仓大小写/反斜杠差异同源
      { projectId: "w-other", repoRoot: "C:\\Work\\WEB", displayName: "WEB" }, // 合法兄弟仓
    ],
    "c:/work/api",
    [],
  ); // 执行跨平台路径去重
  assert.deepEqual(
    winFiltered.map((item) => item.projectId),
    ["w-other"],
  ); // 排除同源 API 仓并保留 WEB 仓
}); // 结束追加服务去重测试

test("修改 slug 刷新建议分支、手工编辑分支保留与提交载荷透传 expectedHeadSha", () => { // 覆盖 TC-MRS001-20 分支与载荷行为
  let state = createInitialUpgradeModalState(); // 初始化状态
  const s1 = beginPreUpgradeCheck(state, { sourceWorkspaceId: "ws-src-1", slug: "pay-v1" }); // 首次预检
  state = applyPreUpgradeCheckSuccess(
    s1.state,
    s1.token,
    makePrecheck({
      headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", // 预检 HEAD SHA
      suggestedSourceBranch: "feat/pay-v1", // 首次建议分支
    }),
  ); // 应用首次预检结果
  state = setUpgradeTitleInput(state, "支付聚合"); // 设置工作区标题
  state = setUpgradeSlugInput(state, "pay-v1"); // 设置 slug
  state = setUpgradeSelectedAdditionalRepos(state, [makeAdditionalRepo()]); // 选 1 个追加服务
  assert.equal(state.sourceBranch, "feat/pay-v1"); // 自动预填建议分支
  assert.equal(state.handoffEnabled, true); // 有候选时默认开启 Handoff
  assert.equal(state.selectedSourceAgentId, "agent-main-1"); // 默认预选 defaultSourceAgentId

  // 用户手动编辑源分支后，再刷新预检不覆盖用户的手填分支
  state = setUpgradeSourceBranchInput(state, "feat/custom-pay"); // 用户手工覆盖分支名
  const s2 = beginPreUpgradeCheck(state, {
    sourceWorkspaceId: "ws-src-1",
    slug: "pay-v2",
    preserveForm: true,
  }); // 修改 slug 触发刷新预检
  state = applyPreUpgradeCheckSuccess(
    s2.state,
    s2.token,
    makePrecheck({
      headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", // 最新 HEAD SHA
      suggestedSourceBranch: "feat/pay-v2", // 新建议分支
    }),
  ); // 应用刷新结果
  assert.equal(state.sourceBranch, "feat/custom-pay"); // 尊重用户手填分支
  assert.equal(state.check?.suggestedSourceBranch, "feat/pay-v2"); // 同时保留最新服务端建议值供展示

  const decision = evaluateUpgradeSubmission(state); // 校验提交许可与载荷
  assert.equal(decision.canSubmit, true); // 允许提交
  assert.equal(decision.payload?.expectedHeadSha, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"); // 透传最新 precheck.headSha
  assert.equal(decision.payload?.sourceBranch, "feat/custom-pay"); // 透传自定义源分支
  assert.deepEqual(decision.payload?.handoff, { enabled: true, sourceAgentId: "agent-main-1" }); // 透传 Handoff 配置

  // 手工取消勾选 Handoff 后载荷显式携带 enabled: false
  const disabledState = setUpgradeHandoffEnabled(state, false); // 关闭移交开关
  const disabledDecision = evaluateUpgradeSubmission(disabledState); // 重新评估载荷
  assert.equal(disabledDecision.canSubmit, true); // 仍可升级
  assert.deepEqual(disabledDecision.payload?.handoff, { enabled: false }); // 明确传 enabled: false 走 skipped
}); // 结束分支与载荷测试

test("[SOURCE_HEAD_CHANGED] 识别并切换「刷新预检再确认」态，刷新后携新 expectedHeadSha 恢复可提交", () => { // 覆盖 TC-MRS001-20 HEAD 漂移恢复
  const parsed = parseUpgradeSubmitError(
    new Error("Error: [SOURCE_HEAD_CHANGED] 源仓 HEAD 已由 1111 变更为 2222"),
  ); // 解析带包装前缀的错误码
  assert.equal(parsed.code, "SOURCE_HEAD_CHANGED"); // 精确识别 HEAD 漂移错误码

  let state = createInitialUpgradeModalState(); // 初始化状态
  const s1 = beginPreUpgradeCheck(state, { sourceWorkspaceId: "ws-src-1", slug: "pay-ws" }); // 首次预检
  state = applyPreUpgradeCheckSuccess(
    s1.state,
    s1.token,
    makePrecheck({ headSha: "1111111111111111111111111111111111111111" }),
  ); // 锁定旧 HEAD SHA
  state = setUpgradeTitleInput(state, "支付多仓"); // 填标题
  state = setUpgradeSlugInput(state, "pay-ws"); // 填 slug
  state = setUpgradeSelectedAdditionalRepos(state, [makeAdditionalRepo()]); // 选追加仓
  state = beginUpgradeSubmit(state); // 发起升级提交

  state = applyUpgradeSubmitFailure(
    state,
    s1.token,
    new Error("[SOURCE_HEAD_CHANGED] 源工作区 HEAD 已发生变化，请刷新预检后再次确认"),
  ); // 服务端锁内检测到 HEAD 漂移
  assert.equal(state.phase, "head_changed"); // 切换至「需刷新预检再确认」阶段
  assert.ok(state.sourceHeadChangedMessage && state.sourceHeadChangedMessage.includes("HEAD")); // 展示 HEAD 变化提示

  const blockedDecision = evaluateUpgradeSubmission(state); // 校验此时禁止直接重提
  assert.equal(blockedDecision.canSubmit, false); // 刷新预检前不可再提交
  assert.equal(blockedDecision.blockedReason, "head_changed"); // 标记 HEAD 漂移阻断原因

  // 用户点击「刷新预检」重新获取最新 HEAD 并恢复就绪
  const s2 = beginPreUpgradeCheck(state, {
    sourceWorkspaceId: "ws-src-1",
    slug: "pay-ws",
    preserveForm: true,
  }); // 保留已选配置重跑预检
  state = applyPreUpgradeCheckSuccess(
    s2.state,
    s2.token,
    makePrecheck({ headSha: "2222222222222222222222222222222222222222" }),
  ); // 刷新为最新 HEAD SHA
  assert.equal(state.phase, "ready"); // 恢复可提交态
  assert.equal(state.sourceHeadChangedMessage, null); // 清空漂移告警
  const readyDecision = evaluateUpgradeSubmission(state); // 重新判定提交许可
  assert.equal(readyDecision.canSubmit, true); // 重新确认解锁提交
  assert.equal(readyDecision.payload?.expectedHeadSha, "2222222222222222222222222222222222222222"); // 携带新 HEAD SHA
}); // 结束 HEAD 漂移恢复测试

test("部分成功（handoff.status === failed）状态机：保留新多仓 ID，仅使用服务端合法绑定 sourceAgentId 构造重试载荷", () => { // 覆盖 TC-MRS001-21 部分成功与重试绑定
  let state = createInitialUpgradeModalState(); // 初始化状态
  const s1 = beginPreUpgradeCheck(state, { sourceWorkspaceId: "ws-src-1", slug: "pay-ws" }); // 预检
  state = applyPreUpgradeCheckSuccess(s1.state, s1.token, makePrecheck()); // 应用预检
  state = setUpgradeTitleInput(state, "支付多仓"); // 填标题
  state = setUpgradeSlugInput(state, "pay-ws"); // 填 slug
  state = setUpgradeSelectedAdditionalRepos(state, [makeAdditionalRepo()]); // 选追加仓
  state = setUpgradeSelectedSourceAgentId(state, "agent-main-1"); // 选源会话
  state = beginUpgradeSubmit(state); // 发起提交

  // 场景 A：合法绑定已由服务端持久化，仅 Handoff 投递失败 → 允许重试移交 + 允许直接进入新多仓
  const partialBoundResult: UpgradeToMultiRepoOutput = { // 构造部分成功返回（含服务端持久化源绑定）
    workspaceId: "ws-new-multi-1", // 已成功创建的新多仓 ID
    meta: makeMultiRepoMeta({
      upgradedFrom: {
        sourceWorkspaceId: "ws-src-1", // 源工作区 ID
        sourceAgentId: "agent-main-1", // 服务端正向校验后写入的顶层绑定
        upgradedAt: "2026-12-01T12:00:00.000Z", // 升级时间
        handoff: {
          status: "failed", // Handoff 失败
          sourceAgentId: "agent-main-1", // 服务端持久化的合法嵌套绑定
          targetAgentId: "agent-new-lead-1", // 半完成已建 Lead
          lastError: "投递超时", // 失败原因
          updatedAt: "2026-12-01T12:00:01.000Z", // Handoff 状态更新时间
        },
      },
    }),
    handoff: {
      status: "failed", // 顶层返回失败态
      sourceAgentId: "agent-main-1", // 合法绑定 ID
      newAgentId: "agent-new-lead-1", // 已建目标 Lead
      error: "投递超时", // 失败详情
    },
  }; // 结束合法部分成功结果

  const partialState = applyUpgradeSubmitSuccess(state, s1.token, partialBoundResult); // 应用部分成功结果
  assert.equal(partialState.phase, "partial_success"); // 切入部分成功阶段（保留新多仓不关闭）
  assert.equal(partialState.upgradeResult?.workspaceId, "ws-new-multi-1"); // 保留新多仓 ID 供直进
  assert.deepEqual(buildRetryUpgradeHandoffPayload(partialState.upgradeResult), { // 仅基于服务端绑定构造重试入参
    targetWorkspaceId: "ws-new-multi-1",
    sourceWorkspaceId: "ws-src-1",
    sourceAgentId: "agent-main-1",
  });

  // 重试过程：进入 retrying -> 重试失败保持 partial_success -> 再次重试成功切 completed 并携带新 Lead ID
  const retryingState = beginRetryUpgradeHandoff(partialState); // 进入重试中
  assert.equal(retryingState.phase, "retrying_handoff"); // 处于重试态
  const retryFailed = applyRetryUpgradeHandoffFailure(retryingState, s1.token, new Error("网络抖动")); // 重试抛错
  assert.equal(retryFailed.phase, "partial_success"); // 仍保留新多仓与部分成功态
  assert.equal(retryFailed.retryError, "网络抖动"); // 展示重试错误

  const retryingAgain = beginRetryUpgradeHandoff(retryFailed); // 二次重试
  const retrySucceeded = applyRetryUpgradeHandoffSuccess(retryingAgain, s1.token, {
    targetWorkspaceId: "ws-new-multi-1",
    handoff: {
      status: "succeeded", // 重试成功
      sourceAgentId: "agent-main-1",
      newAgentId: "agent-new-lead-1",
    },
  }); // 应用重试成功结果
  assert.equal(retrySucceeded.phase, "completed"); // 进入最终完成态
  assert.equal(retrySucceeded.upgradeResult?.handoff.newAgentId, "agent-new-lead-1"); // 保留新会话 ID 供跳转

  // 场景 B：首次来源校验不合法（[UPGRADE_SOURCE_MISMATCH]），服务端未持久化绑定 → 绝不回退表单态伪造重试参数
  const partialUnboundResult: UpgradeToMultiRepoOutput = { // 构造未建立合法源绑定的部分成功返回
    workspaceId: "ws-new-multi-2", // 新多仓仍成功保留
    meta: makeMultiRepoMeta({
      upgradedFrom: {
        sourceWorkspaceId: "ws-src-1", // 仅记录源工作区，未写入非法 sourceAgentId
        upgradedAt: "2026-12-01T12:05:00.000Z",
        handoff: {
          status: "failed", // 校验失败
          lastError: "[UPGRADE_SOURCE_MISMATCH] 源会话不属于源工作区", // 失败原因
          updatedAt: "2026-12-01T12:05:01.000Z", // Handoff 状态更新时间
        },
      },
    }),
    handoff: {
      status: "failed", // 顶层返回失败态（无 sourceAgentId）
      error: "[UPGRADE_SOURCE_MISMATCH] 源会话不属于源工作区", // 失败详情
    },
  }; // 结束未绑定部分成功结果

  const unboundState = applyUpgradeSubmitSuccess(state, s1.token, partialUnboundResult); // 应用未绑定部分成功结果
  assert.equal(unboundState.phase, "partial_success"); // 同样保留新多仓供直接进入
  assert.equal(unboundState.upgradeResult?.workspaceId, "ws-new-multi-2"); // 保留新多仓 ID
  assert.equal(buildRetryUpgradeHandoffPayload(unboundState.upgradeResult), null); // 严禁构造非法重试参数（按钮禁用/隐藏）
}); // 结束部分成功与重试状态机测试

test("MRS-001 F2 P1-07: 弹窗关闭、卸载或切换源工作区后，过期升级与重试成功回包仅允许刷新全局缓存，严禁状态覆写/回调/Toast/关窗或导航", async () => { // 改动原因：新增 P1-07 异步提交过期回包防护 TDD 单测；业务背景：使用延迟 Promise 复现慢回包在关窗、卸载与切目标后到达场景；影响范围：tests/upgrade-to-multi-repo-modal.test.ts
  const createDeferred = <T,>() => { // 构造可控延迟 Promise 精确模拟慢网络回包
    let resolve!: (value: T) => void; // 保存外部 resolve 触发器
    let reject!: (reason?: unknown) => void; // 保存外部 reject 触发器
    const promise = new Promise<T>((res, rej) => { // 创建待定 Promise
      resolve = res; // 绑定 resolve
      reject = rej; // 绑定 reject
    }); // 结束 Promise 构造
    return { promise, resolve, reject }; // 返回延迟句柄
  }; // 结束 createDeferred

  const makeSuccessOutput = (workspaceId: string): UpgradeToMultiRepoOutput => ({ // 构造升级成功权威回包夹具
    workspaceId, // 新建多仓工作区 ID
    meta: makeMultiRepoMeta({ // 构造多仓元数据
      upgradedFrom: { // 写入升级溯源块
        sourceWorkspaceId: "ws-src-1", // 源工作区 ID
        upgradedAt: "2026-12-01T12:10:00.000Z", // 升级时间戳（对齐 MultiRepoMetaSchema）
        sourceAgentId: "agent-main-1", // 顶层源会话 ID
        handoff: { // 嵌套 Handoff 状态
          status: "succeeded", // 移交成功
          sourceAgentId: "agent-main-1", // 源会话 ID
          targetAgentId: "agent-new-lead", // 新建目标 Lead 会话 ID（对齐元数据 Schema 字段名）
          updatedAt: "2026-12-01T12:10:00.000Z", // 更新时间
        }, // 结束 handoff
      }, // 结束 upgradedFrom
    }), // 结束 meta
    handoff: { // 顶层 Handoff 结果
      status: "succeeded", // 成功态
      sourceAgentId: "agent-main-1", // 源会话 ID
      newAgentId: "agent-new-lead", // 新 Lead ID
    }, // 结束 handoff
  }); // 结束夹具构造

  // 1) 纯函数 shouldApplyUpgradeSubmitResult 四维校验（epoch / mounted / open / sourceWorkspaceId）
  assert.equal(
    shouldApplyUpgradeSubmitResult(
      { epoch: 2, mounted: true, open: true, sourceWorkspaceId: "ws-src-1" },
      { epoch: 2, sourceWorkspaceId: "ws-src-1" },
    ),
    true,
    "代次、挂载态、打开态与源工作区 ID 全部一致时应允许应用结果",
  ); // 验证有效放行
  assert.equal(
    shouldApplyUpgradeSubmitResult(
      { epoch: 3, mounted: true, open: true, sourceWorkspaceId: "ws-src-1" },
      { epoch: 2, sourceWorkspaceId: "ws-src-1" },
    ),
    false,
    "epoch 递增失效后必须拒绝应用",
  ); // 验证 epoch 失效拦截
  assert.equal(
    shouldApplyUpgradeSubmitResult(
      { epoch: 2, mounted: false, open: true, sourceWorkspaceId: "ws-src-1" },
      { epoch: 2, sourceWorkspaceId: "ws-src-1" },
    ),
    false,
    "组件卸载后必须拒绝应用",
  ); // 验证卸载拦截
  assert.equal(
    shouldApplyUpgradeSubmitResult(
      { epoch: 2, mounted: true, open: false, sourceWorkspaceId: "ws-src-1" },
      { epoch: 2, sourceWorkspaceId: "ws-src-1" },
    ),
    false,
    "弹窗关闭后必须拒绝应用",
  ); // 验证关窗拦截
  assert.equal(
    shouldApplyUpgradeSubmitResult(
      { epoch: 2, mounted: true, open: true, sourceWorkspaceId: "ws-src-2" },
      { epoch: 2, sourceWorkspaceId: "ws-src-1" },
    ),
    false,
    "源工作区切换后必须拒绝应用",
  ); // 验证切目标拦截

  // 2) 场景 A：升级请求在途期间弹窗关闭 → 延迟成功回包仅触发全局缓存刷新，禁止状态覆写/onUpgraded/toast/导航
  const guardClose = createAsyncSubmitGuard({ mounted: true, open: true, sourceWorkspaceId: "ws-src-1" }); // 初始化打开态守卫
  const startedClose = beginPreUpgradeCheck(createInitialUpgradeModalState(), { sourceWorkspaceId: "ws-src-1", slug: "pay-multi", initialTitle: "支付多仓" }); // 启动预检
  let stateClose = applyPreUpgradeCheckSuccess(startedClose.state, startedClose.token, makePrecheck()); // 预检就绪
  stateClose = beginUpgradeSubmit(stateClose); // 进入提交中态
  const deferredClose = createDeferred<UpgradeToMultiRepoOutput>(); // 创建延迟升级 Promise
  let cacheInvalidatedClose = 0; // 记录全局缓存刷新次数
  let sideEffectsClose = 0; // 记录所有弹窗私有副作用次数（状态写/onUpgraded/toast/导航）

  const runClosePromise = executeGuardedUpgradeSubmit({ // 启动受守卫的升级提交
    getContext: () => guardClose.getContext(), // 读取实时弹窗上下文
    ticket: guardClose.beginSubmit("ws-src-1")!, // 签发本次提交代次票据
    submitToken: startedClose.token, // 绑定预检令牌
    getState: () => stateClose, // 读取最新弹窗状态
    runRpc: () => deferredClose.promise, // 注入延迟 Promise
    onInvalidateGlobalCache: () => { cacheInvalidatedClose += 1; }, // 允许刷新全局缓存
    onApplyState: (next) => { stateClose = next; sideEffectsClose += 1; }, // 不应触发
    onUpgraded: () => { sideEffectsClose += 1; }, // 不应触发
    onToast: () => { sideEffectsClose += 1; }, // 不应触发
    onEnterWorkspace: () => { sideEffectsClose += 1; }, // 不应触发
  }); // 结束启动

  guardClose.sync({ open: false, sourceWorkspaceId: "ws-src-1" }); // 在途期间关闭弹窗（递增代次并置 open=false）
  stateClose = resetUpgradeModalState(stateClose); // 模拟弹窗关闭重置
  deferredClose.resolve(makeSuccessOutput("ws-new-close")); // 过期成功回包到达
  const outcomeClose = await runClosePromise; // 等待执行结束
  assert.equal(outcomeClose.applied, false, "关闭后到达的成功回包不得应用"); // 验证拦截
  assert.equal(outcomeClose.outcome, "stale_ignored"); // 验证结果码
  assert.equal(cacheInvalidatedClose, 1, "过期成功回包仍允许无害刷新全局多仓缓存"); // 验证刷新全局缓存
  assert.equal(sideEffectsClose, 0, "关闭后严禁触发状态覆写、onUpgraded、toast 或导航"); // 验证零局部副作用
  assert.equal(stateClose.phase, "idle", "弹窗关闭状态不得被旧回包改写"); // 验证状态保持 idle

  // 3) 场景 B：升级请求在途期间组件卸载 → 延迟成功回包不触发任何局部副作用或导航
  const guardUnmount = createAsyncSubmitGuard({ mounted: true, open: true, sourceWorkspaceId: "ws-src-1" }); // 初始化守卫
  const startedUnmount = beginPreUpgradeCheck(createInitialUpgradeModalState(), { sourceWorkspaceId: "ws-src-1", slug: "pay-multi", initialTitle: "支付多仓" }); // 启动预检
  let stateUnmount = beginUpgradeSubmit(applyPreUpgradeCheckSuccess(startedUnmount.state, startedUnmount.token, makePrecheck())); // 切入提交中
  const deferredUnmount = createDeferred<UpgradeToMultiRepoOutput>(); // 延迟 Promise
  let cacheInvalidatedUnmount = 0; // 全局缓存计数
  let sideEffectsUnmount = 0; // 局部副作用计数

  const runUnmountPromise = executeGuardedUpgradeSubmit({ // 启动提交
    getContext: () => guardUnmount.getContext(), // 读取实时上下文
    ticket: guardUnmount.beginSubmit("ws-src-1")!, // 签发提交票据
    submitToken: startedUnmount.token, // 绑定令牌
    getState: () => stateUnmount, // 读取状态
    runRpc: () => deferredUnmount.promise, // 延迟 RPC
    onInvalidateGlobalCache: () => { cacheInvalidatedUnmount += 1; }, // 全局缓存刷新
    onApplyState: (next) => { stateUnmount = next; sideEffectsUnmount += 1; }, // 不应调用
    onUpgraded: () => { sideEffectsUnmount += 1; }, // 不应调用
    onToast: () => { sideEffectsUnmount += 1; }, // 不应调用
    onEnterWorkspace: () => { sideEffectsUnmount += 1; }, // 不应调用
  }); // 结束启动

  guardUnmount.unmount(); // 在途期间组件卸载（mounted=false 且递增 epoch）
  deferredUnmount.resolve(makeSuccessOutput("ws-new-unmount")); // 迟到成功回包到达
  const outcomeUnmount = await runUnmountPromise; // 等待结束
  assert.equal(outcomeUnmount.applied, false, "卸载后到达的成功回包不得应用"); // 验证拦截
  assert.equal(cacheInvalidatedUnmount, 1, "卸载后仍允许刷新全局缓存"); // 验证缓存刷新
  assert.equal(sideEffectsUnmount, 0, "卸载后严禁修改局部状态或触发回调/导航"); // 验证零副作用

  // 4) 场景 C：重试 Handoff 在途期间切换源工作区 → 延迟成功回包仅刷新全局缓存，严禁覆盖新目标或导航
  const guardSwitch = createAsyncSubmitGuard({ mounted: true, open: true, sourceWorkspaceId: "ws-src-1" }); // 锁定源工作区 1
  const startedSwitch = beginPreUpgradeCheck(createInitialUpgradeModalState(), { sourceWorkspaceId: "ws-src-1", slug: "pay-multi", initialTitle: "支付多仓" }); // 预检 1
  let stateSwitch = applyPreUpgradeCheckSuccess(startedSwitch.state, startedSwitch.token, makePrecheck()); // 就绪
  stateSwitch = applyUpgradeSubmitSuccess(beginUpgradeSubmit(stateSwitch), startedSwitch.token, { // 进入部分成功态
    workspaceId: "ws-new-partial", // 已建新多仓 ID
    meta: makeMultiRepoMeta({ // 持久化合法源绑定
      upgradedFrom: {
        sourceWorkspaceId: "ws-src-1", // 源工作区 ID
        upgradedAt: "2026-12-01T12:12:00.000Z", // 升级时间戳（对齐 MultiRepoMetaSchema）
        sourceAgentId: "agent-main-1", // 顶层源会话 ID
        handoff: {
          status: "failed", // 首次移交失败
          sourceAgentId: "agent-main-1", // 嵌套绑定源会话 ID
          lastError: "临时网络错误", // 报错
          updatedAt: "2026-12-01T12:12:00.000Z", // 更新时间
        }, // 结束 handoff
      }, // 结束 upgradedFrom
    }), // 结束 meta
    handoff: { status: "failed", sourceAgentId: "agent-main-1", error: "临时网络错误" }, // 部分成功回包
  }); // 结束部分成功构造
  stateSwitch = beginRetryUpgradeHandoff(stateSwitch); // 切入重试移交中态
  const deferredRetry = createDeferred<{ readonly targetWorkspaceId: string; readonly handoff: UpgradeToMultiRepoOutput["handoff"] }>(); // 延迟重试 Promise
  let retryCacheInvalidated = 0; // 全局缓存刷新计数
  let retrySideEffects = 0; // 局部副作用计数

  const runRetryPromise = executeGuardedRetryHandoff({ // 启动受守卫的重试移交
    getContext: () => guardSwitch.getContext(), // 读取实时上下文
    ticket: guardSwitch.beginSubmit("ws-src-1")!, // 签发目标 1 的提交票据
    submitToken: startedSwitch.token, // 绑定原预检令牌
    getState: () => stateSwitch, // 读取状态
    runRpc: () => deferredRetry.promise, // 延迟重试 RPC
    onInvalidateGlobalCache: () => { retryCacheInvalidated += 1; }, // 允许刷新全局缓存
    onApplyState: (next) => { stateSwitch = next; retrySideEffects += 1; }, // 不应调用
    onToast: () => { retrySideEffects += 1; }, // 不应调用
    onEnterWorkspace: () => { retrySideEffects += 1; }, // 不应调用
  }); // 结束启动

  guardSwitch.sync({ open: true, sourceWorkspaceId: "ws-src-2" }); // 在途期间切换为源工作区 2
  const startedWs2 = beginPreUpgradeCheck(stateSwitch, { sourceWorkspaceId: "ws-src-2", slug: "ws2-multi", initialTitle: "新目标" }); // 状态机切到目标 2
  stateSwitch = startedWs2.state; // 更新为目标 2 状态
  deferredRetry.resolve({ // 旧目标 1 的重试成功回包迟到
    targetWorkspaceId: "ws-new-partial", // 旧目标多仓 ID
    handoff: { status: "succeeded", sourceAgentId: "agent-main-1", newAgentId: "agent-retry-lead" }, // 重试成功
  }); // 结束回包释放
  const outcomeRetry = await runRetryPromise; // 等待结束
  assert.equal(outcomeRetry.applied, false, "切换源工作区后旧重试成功回包不得应用"); // 验证拦截
  assert.equal(retryCacheInvalidated, 1, "旧重试成功回包允许刷新全局缓存"); // 验证刷新缓存
  assert.equal(retrySideEffects, 0, "切换目标后严禁覆写新目标状态、弹 toast 或导航至旧目标"); // 验证零副作用
  assert.equal(stateSwitch.sourceWorkspaceId, "ws-src-2", "当前弹窗必须继续保留新源工作区 ws-src-2"); // 验证新目标完好

  // 5) 正常有效代次：升级成功回包到达应完整执行状态更新、onUpgraded、toast 与导航
  const guardValid = createAsyncSubmitGuard({ mounted: true, open: true, sourceWorkspaceId: "ws-src-1" }); // 正常打开态守卫
  const startedValid = beginPreUpgradeCheck(createInitialUpgradeModalState(), { sourceWorkspaceId: "ws-src-1", slug: "pay-multi", initialTitle: "支付多仓" }); // 启动预检
  let stateValid = beginUpgradeSubmit(applyPreUpgradeCheckSuccess(startedValid.state, startedValid.token, makePrecheck())); // 切入提交态
  const deferredValid = createDeferred<UpgradeToMultiRepoOutput>(); // 延迟成功 Promise
  let validCacheCount = 0; // 全局缓存计数
  let validUpgradedCount = 0; // onUpgraded 计数
  let validToastVariant: string | null = null; // 记录 toast 类型
  let navigatedTarget: { workspaceId: string; newAgentId?: string } | null = null; // 记录导航目标

  const runValidPromise = executeGuardedUpgradeSubmit({ // 启动有效提交
    getContext: () => guardValid.getContext(), // 读取上下文
    ticket: guardValid.beginSubmit("ws-src-1")!, // 签发有效票据
    submitToken: startedValid.token, // 绑定令牌
    getState: () => stateValid, // 读取状态
    runRpc: () => deferredValid.promise, // 延迟成功
    onInvalidateGlobalCache: () => { validCacheCount += 1; }, // 刷新缓存
    onApplyState: (next) => { stateValid = next; }, // 应用状态
    onUpgraded: () => { validUpgradedCount += 1; }, // 触发外层回调
    onToast: (_msg, variant) => { validToastVariant = variant; }, // 触发 toast
    onEnterWorkspace: (workspaceId, newAgentId) => { navigatedTarget = { workspaceId, newAgentId }; }, // 触发导航
  }); // 结束启动

  deferredValid.resolve(makeSuccessOutput("ws-new-valid")); // 有效代次内成功返回
  const outcomeValid = await runValidPromise; // 等待完成
  assert.equal(outcomeValid.applied, true); // 确认生效
  assert.equal(outcomeValid.outcome, "applied_success"); // 确认完全成功分支
  assert.equal(validCacheCount, 1); // 确认缓存刷新
  assert.equal(validUpgradedCount, 1); // 确认触发 onUpgraded
  assert.equal(validToastVariant, "success"); // 确认弹出成功提示
  assert.deepEqual(navigatedTarget, { workspaceId: "ws-new-valid", newAgentId: "agent-new-lead" }); // 确认精准导航新 Lead
  assert.equal(stateValid.phase, "completed"); // 确认状态机进入完成态
}); // 结束 P1-07 过期回包防护单测
