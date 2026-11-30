import assert from "node:assert/strict"; // 引入 Node 严格断言库用于校验纯逻辑输出与边界状态
import test from "node:test"; // 引入 Node 内置测试运行器执行 MRW-001 Ticket T2 单测
import type { ProbeGitRepoOutput, RegisterProjectOutput } from "../shared/schema"; // 引入 T1 落盘的探测与注册契约类型
import {
  canConfirmAddProject, // P1-3：引入项目添加确认准入纯判定函数（校验探测路径与当前输入一致）
  createBrowsePathGuard, // 引入目录浏览竞态守卫状态机用于复现并校验 TC-MRW001-19 默认回包晚到场景
  evaluateProbeActionState, // 引入 Git 探测结果准入与交互文案判定纯函数
  executeRegisterProjectAction, // 引入项目注册提交流程与失败原地重试编排纯函数（TC-MRW001-24）
  filterPendingAddedProjects, // 引入待同步项目过滤纯函数（useProjects 推送到达前展示、到达后自动去重）
  mergeAddedProjectSelection, // 引入本地新注册项目与现有快照双键幂等合并函数
  shouldCommitBrowseResponse, // 引入异步浏览回包有效性纯判定函数（TC-MRW001-19）
  shouldSyncPathFromBrowse, // 引入默认目录浏览防覆盖用户路径纯判定函数（TC-MRW001-19）
  upsertProjectSelection, // 引入向导/仓库组勾选列表幂等加入函数（重复添加不反转取消）
  type AddedProjectResult, // 引入项目注册成功回调结构类型
  type RegisterSubmissionState, // 引入注册提交状态结构类型
} from "../client/wizard/add-project-model"; // 从零 RN 依赖的 AddProjectModal 纯逻辑模型导入
import {
  filterBranchOptions, // 引入本地/远端分支关键词搜索过滤与占用禁选判定纯函数（TC-MRW001-17）
  pickDefaultCheckoutBranch, // 引入单仓检出模式默认可用非默认分支预选纯函数
} from "../client/wizard/branch-picker-model"; // 从零 RN 依赖的 BranchPicker 纯逻辑模型导入

/**
 * 构造可复用的 `ProbeGitRepoOutput` 测试夹具，便于按场景覆写错误码或子目录字段。
 */
function makeProbeResult(overrides: Partial<ProbeGitRepoOutput> = {}): ProbeGitRepoOutput { // 定义探测夹具工厂，减少各用例重复字段噪音
  return { // 返回默认合法 Git 根目录探测结果
    inputPath: "/tmp/repos/demo-app", // 原始输入路径
    resolvedPath: "/tmp/repos/demo-app", // 规范化路径
    exists: true, // 目录存在
    isDirectory: true, // 是目录
    isGitRepo: true, // 是合法 Git 仓库
    isSubdirectory: false, // 默认位于仓库根目录
    gitRoot: "/tmp/repos/demo-app", // Git 仓库根路径
    repoName: "demo-app", // 仓库展示名
    defaultBranch: "main", // 默认分支
    alreadyRegistered: false, // 默认尚未注册
    existingProjectId: null, // 默认无既有 Project ID
    errorCode: null, // 默认无错误码
    message: null, // 默认无错误提示
    ...overrides, // 合并单用例定制字段
  }; // 结束夹具对象
} // 结束夹具工厂函数

test("TC-MRW001-17: BranchPicker filterBranchOptions 突破 4 项限制支持本地/远端关键词搜索与占用标灰禁选", () => { // 验证 BranchPicker 搜索、远端标记与占用禁用规则
  const localBranches = [ // 构造超过 4 个本地分支以验证突破旧版 4 个 chip 上限
    "main", // 默认分支
    "base/custom", // 自定义基准分支
    "feat/local-only", // 仅本地存在的特性分支
    "feat/occupied", // 被已有 worktree 占用的分支
    "fix/payment-retry", // 第 5 个本地分支
    "release/2026-11", // 第 6 个本地分支
  ]; // 结束本地分支夹具
  const remoteBranches = [ // 构造远端分支列表（包含仅远端与同名去重项）
    "main", // 与本地同名的远端项，应按本地优先去重避免重复渲染
    "origin/feat/remote-only", // 仅远端存在的新分支
    "origin/base/custom-remote", // 另一条远端基准分支
  ]; // 结束远端分支夹具
  const occupiedByWorktrees = { // 构造分支占用映射表
    "feat/occupied": "/tmp/worktrees/occupied-wt", // 占用路径
  }; // 结束占用映射

  // 1. base 模式空查询：返回全部去重后本地 + 远端分支（>4 条），且占用分支在 base 模式下仍允许作为基准起点
  const allBase = filterBranchOptions({ // 调用基准分支模式空查询
    mode: "base", // 基准分支模式
    query: "", // 空关键词返回全集
    defaultBranch: "main", // 默认分支为 main
    localBranches, // 传入 6 条本地分支
    remoteBranches, // 传入 3 条远端分支（其中 main 与本地重名）
    occupiedByWorktrees, // 传入占用映射
  }); // 结束过滤调用
  assert.equal(allBase.length, 8); // 6 条本地 + 2 条不重复远端 = 8 条，突破 4 个限制
  assert.equal(allBase[0]?.name, "main"); // base 模式下默认分支置顶便于快速选取
  assert.equal(allBase[0]?.isDefault, true); // 准确标记默认分支
  const occupiedInBase = allBase.find((item) => item.name === "feat/occupied"); // 查找占用分支在 base 模式的状态
  assert.equal(occupiedInBase?.occupiedPath, "/tmp/worktrees/occupied-wt"); // 保留占用路径提示
  assert.equal(occupiedInBase?.disabled, false); // base 模式下允许以被占用分支作为新建分支起点

  // 2. base 模式关键词搜索（大小写不敏感）：命中自定义基准与远端分支
  const baseSearch = filterBranchOptions({ // 使用大写关键词搜索 base/custom
    mode: "base", // 基准模式
    query: "BASE/CUSTOM", // 大写查询验证大小写不敏感
    defaultBranch: "main", // 默认分支
    localBranches, // 本地列表
    remoteBranches, // 远端列表
    occupiedByWorktrees, // 占用映射
  }); // 结束搜索调用
  assert.deepEqual(
    baseSearch.map((item) => ({ name: item.name, source: item.source })), // 提取名称与来源核对
    [
      { name: "base/custom", source: "local" }, // 命中本地基准分支
      { name: "origin/base/custom-remote", source: "remote" }, // 命中远端基准分支并标出 remote
    ],
  ); // 结束断言

  // 3. checkout 模式搜索远端分支与占用分支：占用分支必须标灰禁用并展示占用路径
  const remoteSearch = filterBranchOptions({ // 在检出模式下搜索仅远端分支
    mode: "checkout", // 检出已有分支模式
    query: "remote-only", // 子串查询
    defaultBranch: "main", // 默认分支
    localBranches, // 本地列表
    remoteBranches, // 远端列表
    occupiedByWorktrees, // 占用映射
  }); // 结束搜索
  assert.equal(remoteSearch.length, 1); // 仅命中 1 条远端分支
  assert.equal(remoteSearch[0]?.name, "origin/feat/remote-only"); // 精确命中远端分支名
  assert.equal(remoteSearch[0]?.source, "remote"); // 标出远端标签
  assert.equal(remoteSearch[0]?.disabled, false); // 未被占用允许检出

  const occupiedSearch = filterBranchOptions({ // 在检出模式下搜索被占用分支
    mode: "checkout", // 检出模式
    query: "occupied", // 搜索关键字
    defaultBranch: "main", // 默认分支
    localBranches, // 本地列表
    remoteBranches, // 远端列表
    occupiedByWorktrees, // 占用映射
  }); // 结束搜索
  assert.equal(occupiedSearch.length, 1); // 命中被占用分支
  assert.equal(occupiedSearch[0]?.occupiedPath, "/tmp/worktrees/occupied-wt"); // 展示占用 worktree 路径
  assert.equal(occupiedSearch[0]?.disabled, true); // checkout 模式下强制禁用，阻止误选
}); // 结束 BranchPicker 搜索过滤测试

test("TC-MRW001-17: pickDefaultCheckoutBranch 优先预选首个未占用非默认本地分支并正确逐级回退", () => { // 验证检出模式默认分支预选策略
  // 1. 存在多个本地分支：跳过默认分支与被占用分支，选中首个可用非默认本地分支
  assert.equal(
    pickDefaultCheckoutBranch({ // 正常场景调用
      defaultBranch: "main", // 默认分支应被跳过
      localBranches: ["main", "feat/occupied", "feat/local-only", "fix/other"], // 依次为默认、占用、首个可用非默认
      remoteBranches: ["origin/feat/remote-only"], // 远端候选
      occupiedByWorktrees: { "feat/occupied": "/tmp/wt-1" }, // 标记 feat/occupied 已被占用
    }),
    "feat/local-only", // 应精准预选 feat/local-only
  ); // 结束断言

  // 2. 所有非默认本地分支均被占用时，回退至未占用的默认本地分支
  assert.equal(
    pickDefaultCheckoutBranch({ // 非默认全占场景
      defaultBranch: "main", // 默认分支未占用
      localBranches: ["main", "feat/occupied"], // 仅非默认分支被占
      remoteBranches: ["origin/feat/remote-only"], // 远端候选
      occupiedByWorktrees: { "feat/occupied": "/tmp/wt-1" }, // 占用映射
    }),
    "main", // 回退至未占用的默认本地分支
  ); // 结束断言

  // 3. 全部本地分支均被占用时，回退至首个未占用的远端分支
  assert.equal(
    pickDefaultCheckoutBranch({ // 本地全占场景
      defaultBranch: "main", // 默认分支也被占用
      localBranches: ["main", "feat/occupied"], // 全部本地分支均占用
      remoteBranches: ["origin/feat/remote-only", "origin/fix/next"], // 远端存在可用分支
      occupiedByWorktrees: { main: "/tmp/wt-main", "feat/occupied": "/tmp/wt-1" }, // 全部本地占用
    }),
    "origin/feat/remote-only", // 回退至首个未占用远端分支
  ); // 结束断言

  // 4. 所有本地与远端分支均被占用或列表为空时返回空串
  assert.equal(
    pickDefaultCheckoutBranch({ // 全部不可用场景
      defaultBranch: "main", // 默认分支
      localBranches: ["main"], // 仅 1 条本地分支
      remoteBranches: [], // 无远端分支
      occupiedByWorktrees: { main: "/tmp/wt-main" }, // 已被占用
    }),
    "", // 无可用分支返回空串
  ); // 结束断言

  // 5. 防御性过滤：忽略异常裸远端名 "origin" 与 "origin/HEAD"，预选真正的远端分支
  assert.equal(
    pickDefaultCheckoutBranch({ // 本地全占且远端列表混入裸 origin 符号别名场景
      defaultBranch: "main", // 默认分支
      localBranches: ["main"], // 仅 1 条本地分支
      remoteBranches: ["origin", "origin/HEAD", "origin/feat/remote-only"], // 模拟异常远端符号引用排在最前
      occupiedByWorktrees: { main: "/tmp/wt-main" }, // 本地分支被占用
    }),
    "origin/feat/remote-only", // 应跳过 origin 与 origin/HEAD 预选真实远端分支
  ); // 结束防御预选断言
  const filteredRemote = filterBranchOptions({ // 校验过滤器同样剔除裸 origin 与 origin/HEAD
    mode: "checkout", // 检出模式
    query: "", // 空查询
    defaultBranch: "main", // 默认分支
    localBranches: ["main"], // 本地分支
    remoteBranches: ["origin", "origin/HEAD", "origin/feat/remote-only"], // 含非法远端别名
  }); // 结束过滤
  assert.deepEqual(
    filteredRemote.map((item) => item.name), // 提取过滤后分支名
    ["main", "origin/feat/remote-only"], // 仅保留合法分支
  ); // 结束过滤断言
}); // 结束默认检出分支预选测试

test("TC-MRW001-18/19: evaluateProbeActionState 准确判定合法仓根、Git 子目录、已注册态与各类非法路径", () => { // 验证 AddProjectModal 探测准入规则
  // 1. 合法 Git 根目录（未注册）：允许提交且按钮文案为「添加并选中」
  const validNew = evaluateProbeActionState(makeProbeResult(), { inputPath: "/tmp/repos/demo-app" }); // 探测未注册仓根
  assert.equal(validNew.canSubmit, true); // 允许确认提交
  assert.equal(validNew.tone, "valid"); // 正常绿/强调态
  assert.equal(validNew.confirmLabel, "添加并选中"); // 展示新增文案
  assert.equal(validNew.errorText, null); // 无错误信息

  // 2. 合法 Git 根目录（已注册幂等态）：允许提交且按钮文案切换为「直接选中」
  const validExisting = evaluateProbeActionState(
    makeProbeResult({ alreadyRegistered: true, existingProjectId: "proj-1" }), // 构造已注册探测结果
    { inputPath: "/tmp/repos/demo-app" }, // 输入路径
  ); // 结束判定
  assert.equal(validExisting.canSubmit, true); // 允许直接确认选中
  assert.equal(validExisting.isAlreadyRegistered, true); // 标记已注册态
  assert.equal(validExisting.confirmLabel, "直接选中"); // 按钮文案明确区分幂等选中

  // 3. Git 子目录：明确提示将注册仓库根目录，且允许点击确认按 useGitRoot: true 注册
  const subdir = evaluateProbeActionState(
    makeProbeResult({ // 构造 Git 子目录探测结果
      inputPath: "/tmp/repos/demo-app/src/nested", // 用户粘贴的子目录
      resolvedPath: "/tmp/repos/demo-app/src/nested", // 规范化子目录路径
      isSubdirectory: true, // 标记属于子目录
      gitRoot: "/tmp/repos/demo-app", // 仓库真实根目录
    }),
    { inputPath: "/tmp/repos/demo-app/src/nested" }, // 当前输入框路径
  ); // 结束判定
  assert.equal(subdir.canSubmit, true); // 允许直接确认切根注册
  assert.equal(subdir.isSubdirectory, true); // 标记子目录态以渲染一键切根按钮
  assert.equal(subdir.tone, "subdirectory"); // 子目录警示态
  assert.match(subdir.helperText, /检测到为 Git 子目录/); // 明确提示为子目录
  assert.match(subdir.helperText, /\/tmp\/repos\/demo-app/); // 包含真实仓根路径

  // 4. 非 Git / 不存在 / 非目录 / 无权限 / 卷根禁止：全部禁用确认并返回内联错误提示
  const errorCodes: ReadonlyArray<NonNullable<ProbeGitRepoOutput["errorCode"]>> = [ // 枚举全部 5 类非法探测错误码
    "not_git_repo", // 非 Git 目录
    "not_found", // 路径不存在
    "not_directory", // 普通文件非目录
    "permission_denied", // 权限不足
    "root_forbidden", // 文件系统卷根禁止注册
  ]; // 结束错误码清单
  for (const errorCode of errorCodes) { // 逐一校验所有错误码均阻断提交
    const res = evaluateProbeActionState(
      makeProbeResult({ // 构造失败探测对象
        isGitRepo: false, // 非法仓
        gitRoot: null, // 无仓根
        repoName: null, // 无仓名
        defaultBranch: null, // 无默认分支
        errorCode, // 注入当前错误码
        message: null, // 验证缺失服务端文案时前端仍有兜底中文提示
      }),
      { inputPath: "/invalid/path" }, // 保留用户输入路径
    ); // 结束判定
    assert.equal(res.canSubmit, false, `${errorCode} 必须禁用确认按钮`); // 确认禁用提交
    assert.equal(res.tone, "error", `${errorCode} 必须呈现错误态`); // 确认错误态
    assert.ok(res.errorText && res.errorText.length > 0, `${errorCode} 必须提供可读中文错误提示`); // 确认非空中文提示
  } // 结束循环校验

  // 5. 探测进行中与提交进行中均禁用确认按钮防重复点击
  assert.equal(
    evaluateProbeActionState(makeProbeResult(), { probing: true, inputPath: "/tmp/repos/demo-app" }).canSubmit,
    false, // 探测中禁用
  ); // 结束断言
  assert.equal(
    evaluateProbeActionState(makeProbeResult(), { submitting: true, inputPath: "/tmp/repos/demo-app" }).canSubmit,
    false, // 提交中禁用
  ); // 结束断言
}); // 结束探测准入测试

test("TC-MRW001-24: executeRegisterProjectAction 注册失败/超时时保留路径与打开态，随后重试成功并自动回调关闭", async () => { // 验证 TC-MRW001-24 弹窗原地重试链路
  const probe = makeProbeResult({ // 构造 Git 子目录探测结果以同时校验 useGitRoot: true 透传
    inputPath: "/tmp/repos/new-app/packages/web", // 用户粘贴路径
    resolvedPath: "/tmp/repos/new-app/packages/web", // 规范化子目录
    isSubdirectory: true, // 处于子目录
    gitRoot: "/tmp/repos/new-app", // 仓库真实根目录
    repoName: "new-app", // 仓库名
  }); // 结束探测对象

  const initialState: RegisterSubmissionState = { // 构造提交前弹窗状态
    open: true, // 弹窗处于打开态
    pathInput: "/tmp/repos/new-app/packages/web", // 用户输入的原始路径
    submitting: false, // 未提交中
    submitError: null, // 无错误
    lastAdded: null, // 尚未添加成功
  }; // 结束初始状态

  const addedCalls: AddedProjectResult[] = []; // 记录 onProjectAdded 回调次数与载荷
  let closeCalls = 0; // 记录弹窗关闭回调次数
  const rpcInputs: Array<{ path: string; useGitRoot: boolean }> = []; // 记录传给 registerProjectRpc 的入参

  // 第 1 次提交：模拟超时/服务端失败 -> 弹窗保持打开、原路径保留、错误可见、不触发关闭或选中回调
  const firstAttempt = await executeRegisterProjectAction({ // 执行首次失败提交
    state: initialState, // 传入初始状态
    probe, // 传入有效探测结果
    registerFn: async (input) => { // 模拟超时失败的 RPC 替身
      rpcInputs.push(input); // 记录入参
      throw new Error("RPC timeout: register_project exceeded 15000ms"); // 抛出超时异常
    }, // 结束失败替身
    onProjectAdded: (item) => addedCalls.push(item), // 记录成功回调
    onClose: () => { // 记录关闭回调
      closeCalls += 1; // 累加计数
    }, // 结束关闭回调
  }); // 结束首次提交

  assert.equal(firstAttempt.ok, false); // 首次提交应失败
  assert.equal(firstAttempt.nextState.open, true); // 弹窗保持打开不关闭
  assert.equal(firstAttempt.nextState.pathInput, "/tmp/repos/new-app/packages/web"); // 原路径输入完整保留
  assert.equal(firstAttempt.nextState.submitting, false); // 提交态复位允许立即重试
  assert.match(firstAttempt.nextState.submitError ?? "", /timeout/i); // 错误文案内联可见
  assert.equal(addedCalls.length, 0); // 失败时不触发选中回调
  assert.equal(closeCalls, 0); // 失败时不关闭弹窗
  assert.deepEqual(rpcInputs[0], { path: "/tmp/repos/new-app/packages/web", useGitRoot: true }); // 按约定携带原路径与 useGitRoot: true

  // 第 2 次原位重试：恢复正常回包 -> 成功回调 onProjectAdded 并关闭弹窗
  const expectedOutput: RegisterProjectOutput = { // 构造服务端成功注册返回
    projectId: "proj-new-app", // 新生成的 Project ID
    displayName: "new-app", // 仓库展示名
    rootPath: "/tmp/repos/new-app", // 切根注册后的仓根路径
    alreadyRegistered: false, // 首次注册
    resolvedFromSubdirectory: true, // 由子目录切根解析
  }; // 结束成功回包

  const retryAttempt = await executeRegisterProjectAction({ // 在保留后的失败状态上直接发起重试
    state: firstAttempt.nextState, // 沿用首次失败保留的弹窗状态
    probe, // 沿用探测结果
    registerFn: async (input) => { // 模拟成功回包
      rpcInputs.push(input); // 记录重试入参
      return expectedOutput; // 返回注册成功结果
    }, // 结束成功替身
    onProjectAdded: (item) => addedCalls.push(item), // 记录成功回调
    onClose: () => { // 记录关闭回调
      closeCalls += 1; // 累加关闭计数
    }, // 结束关闭回调
  }); // 结束重试提交

  assert.equal(retryAttempt.ok, true); // 重试成功
  assert.equal(retryAttempt.nextState.open, false); // 成功后关闭弹窗
  assert.equal(retryAttempt.nextState.submitError, null); // 清除历史错误提示
  assert.equal(closeCalls, 1); // 精准触发一次关闭回调
  assert.deepEqual(addedCalls, [expectedOutput]); // 精准回调注册结果供外层自动勾选
}); // 结束失败原地重试测试

test("TC-MRW001-18/20: mergeAddedProjectSelection、filterPendingAddedProjects 与 upsertProjectSelection 跨三处入口幂等去重", () => { // 验证跨三处入口的幂等去重与推送前兜底展示
  // 1. useProjects 快照推送前，临时新增项目可见且按 projectId / rootPath（含尾部斜杠）双键去重
  const mergedBeforePush = mergeAddedProjectSelection(
    [
      { projectId: "proj-a", rootPath: "/repos/svc-a", displayName: "svc-a" }, // 已有快照项目
    ],
    [
      { projectId: "proj-new", rootPath: "/repos/new-svc", displayName: "new-svc" }, // 刚注册的新项目
      { projectId: "proj-new", rootPath: "/repos/new-svc/", displayName: "new-svc" }, // 重复触发同项目（带尾部斜杠）
      { projectId: "proj-a-dup", rootPath: "/repos/svc-a/", displayName: "svc-a" }, // 与快照同 rootPath 的重复项
    ],
  ); // 结束合并调用
  assert.deepEqual(
    mergedBeforePush.map((item) => item.projectId), // 核对去重后仅剩 2 项
    ["proj-new", "proj-a"], // 新项目置顶显示，原有项目保留，不重复
  ); // 结束断言

  // 2. useProjects 快照推送到达后，filterPendingAddedProjects 自动移除已同步项目避免双行展示
  const pendingBefore = filterPendingAddedProjects(
    [{ projectId: "proj-new", rootPath: "/repos/new-svc", displayName: "new-svc" }], // 刚注册项目
    new Set(["proj-a"]), // 快照尚未包含 proj-new
  ); // 结束过滤
  assert.equal(pendingBefore.length, 1); // 推送到达前保留临时展示行

  const pendingAfter = filterPendingAddedProjects(
    [{ projectId: "proj-new", rootPath: "/repos/new-svc", displayName: "new-svc" }], // 刚注册项目
    new Set(["proj-a", "proj-new"]), // 快照已推送到达包含 proj-new
  ); // 结束过滤
  assert.equal(pendingAfter.length, 0); // 推送到达后自动去重消失

  // 3. upsertProjectSelection：重复添加已存在项目时保持选中不反转取消（用于 RepoSetsScreen / CreateWorkspaceScreen）
  const initialDraft = [
    { projectId: "proj-a", repoRoot: "/repos/svc-a", displayName: "svc-a", alias: "svc-a" }, // 已选仓 A
  ]; // 结束初始草稿
  const afterNew = upsertProjectSelection(initialDraft, { // 添加全新项目
    projectId: "proj-set", // 新项目 ID
    repoRoot: "/repos/set-svc", // 新仓根
    displayName: "set-svc", // 展示名
    alias: "set-svc", // 别名
  }); // 结束新增
  assert.equal(afterNew.length, 2); // 列表增长至 2 项
  assert.equal(afterNew[1]?.projectId, "proj-set"); // 保留新增项

  const afterRepeat = upsertProjectSelection(afterNew, { // 再次添加已存在的同一个项目（幂等重选）
    projectId: "proj-set", // 相同项目 ID
    repoRoot: "/repos/set-svc/", // 带尾部斜杠的同一路径
    displayName: "set-svc", // 展示名
    alias: "set-svc-2", // 若已存在不应误覆写或取消勾选
  }); // 结束重复添加
  assert.equal(afterRepeat.length, 2); // 数量保持不变且未被误取消勾选
  assert.equal(afterRepeat[1]?.alias, "set-svc"); // 保留用户原有配置不变
}); // 结束跨三处入口幂等去重测试

test("TC-MRW001-19: 初始默认浏览回包晚于用户输入到达时绝不覆盖用户输入路径、不触发默认目录探测", async () => { // 回归验证 Round 2 实测的重复打开弹窗默认目录覆盖竞态
  const guard = createBrowsePathGuard(); // 创建与 AddProjectModal 完全一致的异步浏览守卫状态机
  let pathInput = ""; // 模拟组件顶部路径输入框状态
  const probedPaths: string[] = []; // 记录所有实际触发的 probeGitRepoRpc 目标路径

  // 1. 弹窗打开：发起默认主目录浏览请求（模拟慢回包，待用户输入后再 resolve）
  guard.open(); // 模拟弹窗打开并复位 userEditedPathRef
  let resolveDefaultBrowse!: (value: { currentPath: string }) => void; // 保存慢默认浏览 Promise 的 resolve 句柄
  const defaultBrowsePromise = new Promise<{ currentPath: string }>((resolve) => { // 构造受控延迟回包
    resolveDefaultBrowse = resolve; // 暴露 resolve 以便精准控制回包晚到时序
  }); // 结束受控 Promise 构造
  const initialToken = guard.beginBrowse({ syncPathAndProbe: true, isInitialDefaultBrowse: true }); // 分配初始默认浏览序号
  const defaultBrowseTask = defaultBrowsePromise.then((result) => { // 模拟 AddProjectModal.loadDirectory 的 await 恢复逻辑
    if (!guard.canCommitBrowse(initialToken)) return; // 过期浏览回包必须直接丢弃
    if (guard.canSyncPath(initialToken)) { // 同步路径框与探测前校验双重防线
      pathInput = result.currentPath; // 若守卫放行才会写入路径框
      probedPaths.push(result.currentPath); // 若守卫放行才会触发主目录探测
    } // 结束同步判断
  }); // 结束默认浏览异步链模拟

  // 2. 在默认主目录回包到达前，用户手动输入/粘贴 ~/ 相对路径
  const userPastedPath = "~/../../private/tmp/paseo-e2e-repos-test/single-svc"; // 复现 TC-MRW001-19 的用户输入路径
  guard.markUserEditedPath(); // 置位 userEditedPathRef=true 并递增 browseOpIdRef 作废挂起默认浏览
  pathInput = userPastedPath; // 更新输入框为用户粘贴路径
  assert.equal(guard.getSnapshot().userEditedPath, true, "用户输入路径后必须置位 userEditedPath"); // 确认编辑锁生效

  // 3. 此时迟到的默认主目录回包（/Users/didi）抵达：必须被拦截，既不覆盖 pathInput 也不探测 /Users/didi
  resolveDefaultBrowse({ currentPath: "/Users/didi" }); // 触发迟到的默认目录回包
  await defaultBrowseTask; // 等待微任务恢复完成
  assert.equal(pathInput, userPastedPath, "迟到的默认主目录回包绝不可将用户输入覆盖成 /Users/didi"); // 强断言保留用户输入
  assert.deepEqual(probedPaths, [], "迟到的默认主目录回包绝不可触发对 /Users/didi 的 Git 探测"); // 强断言零默认目录探测

  // 4. 双重防线纯函数校验：即便 opId 尚未递增，只要是初始默认浏览且 userEditedPath=true，也绝不允许覆盖路径
  assert.equal(
    shouldCommitBrowseResponse({ mounted: true, visible: true, opId: initialToken.opId, latestBrowseOpId: guard.getSnapshot().browseOpId }),
    false, // 序号已递增导致旧默认浏览回包失效
  ); // 结束序号守卫断言
  assert.equal(
    shouldSyncPathFromBrowse({ syncPathAndProbe: true, isInitialDefaultBrowse: true, userEditedPath: true }),
    false, // 初始默认浏览在 userEditedPath=true 时必须禁止覆盖路径框与探测
  ); // 结束双重防线断言

  // 5. 点击快捷根/子目录/上级目录显式跳转或重新打开弹窗、点击定位后复位 userEditedPath，恢复正常联动
  guard.markExplicitNavigation(); // 模拟用户点击快捷根/子目录/上级目录
  assert.equal(guard.getSnapshot().userEditedPath, false, "显式目录跳转必须复位 userEditedPath"); // 确认复位
  const navToken = guard.beginBrowse({ syncPathAndProbe: true, isInitialDefaultBrowse: false }); // 发起显式目录跳转浏览
  assert.equal(guard.canSyncPath(navToken), true, "显式目录跳转回包应正常同步路径输入框并探测"); // 确认显式跳转放行

  guard.markUserEditedPath(); // 再次模拟用户手动编辑
  guard.markLocatePath(); // 模拟点击「定位」按钮
  assert.equal(guard.getSnapshot().userEditedPath, false, "点击「定位」时必须复位 userEditedPath"); // 确认定位复位

  guard.markUserEditedPath(); // 再次模拟用户手动编辑
  guard.close(); // 关闭弹窗
  guard.open(); // 重新打开弹窗
  assert.equal(guard.getSnapshot().userEditedPath, false, "弹窗重新打开时必须复位 userEditedPath"); // 确认重开复位
  const reopenToken = guard.beginBrowse({ syncPathAndProbe: true, isInitialDefaultBrowse: true }); // 重开后发起新初始默认浏览
  assert.equal(guard.canSyncPath(reopenToken), true, "弹窗重开且用户未编辑时默认主目录应正常回填"); // 确认重开正常回填
}); // 结束 TC-MRW001-19 默认浏览竞态回归单测

test("P1-3 回归: 仓库 A 探测成功后改为路径 B，B 探测返回前立即禁点确认；A 迟到的 probe/register 回包不污染 B", async () => { // 覆盖 CR P1-3 阻塞项
  const probeA = makeProbeResult({ // 构造仓库 A 的合法探测结果
    inputPath: "/tmp/repos/repo-a", // 仓库 A 路径
    resolvedPath: "/tmp/repos/repo-a", // 规范化路径
    gitRoot: "/tmp/repos/repo-a", // 仓库 A 根目录
    repoName: "repo-a", // 仓库 A 展示名
  }); // 结束仓库 A 探测夹具

  // 1. 仓库 A 探测成功时允许确认
  assert.equal(canConfirmAddProject(probeA, { inputPath: "/tmp/repos/repo-a", probedInputPath: "/tmp/repos/repo-a" }), true); // 路径一致允许提交
  assert.equal(evaluateProbeActionState(probeA, { inputPath: "/tmp/repos/repo-a", probedInputPath: "/tmp/repos/repo-a" }).canSubmit, true); // 状态机允许提交

  // 2. 用户在 250ms 防抖或 browse 间隙修改路径为 B：即使旧 probeA 尚未清除或已清空，canConfirm 必须立即为 false
  const staleStateWithOldProbe = evaluateProbeActionState(probeA, { inputPath: "/tmp/repos/repo-b" }); // 模拟未传 probedInputPath 时直接用旧 probeA 配新输入 B
  assert.equal(staleStateWithOldProbe.canSubmit, false); // 严禁沿用 A 的确认态
  assert.equal(staleStateWithOldProbe.tone, "idle"); // 严禁继续展示“合法 Git 仓库：repo-a”
  assert.equal(canConfirmAddProject(probeA, { inputPath: "/tmp/repos/repo-b", probedInputPath: "/tmp/repos/repo-a" }), false); // 显式路径键不一致立即禁点确认
  assert.equal(canConfirmAddProject(null, { inputPath: "/tmp/repos/repo-b", probedInputPath: null }), false); // 路径变更同步清空 probeResult 后立即禁点确认

  // 3. 用 A 的探测结果配 B 的路径直接调用 executeRegisterProjectAction -> 前置拦截且零 RPC 调用
  let rpcCount = 0; // 记录注册 RPC 次数
  const blockedRes = await executeRegisterProjectAction({ // 尝试错配提交
    state: { open: true, pathInput: "/tmp/repos/repo-b", submitting: false, submitError: null, lastAdded: null }, // 当前输入已改为 B
    probe: probeA, // 仍为 A 的探测结果
    probedInputPath: "/tmp/repos/repo-a", // 探测键仍为 A
    registerFn: async () => { // 若触发则计数
      rpcCount += 1; // 递增计数
      throw new Error("should not call registerFn"); // 阻断
    }, // 结束替身
  }); // 结束提交
  assert.equal(blockedRes.ok, false); // 必须前置拦截
  assert.equal(rpcCount, 0); // 严禁向服务端发出路径 B 的注册请求

  // 4. 模拟提交 A 后在等待回包期间弹窗关闭或切换到新一轮操作（isActive=false）-> A 迟到回包不触发 onProjectAdded/onClose
  let active = true; // 模拟 registerOpId & visibleRef 存活态
  let resolveRegA!: (value: RegisterProjectOutput) => void; // 延迟注册回包句柄
  let addedCalled = 0; // 选中回调次数
  let closeCalled = 0; // 关闭弹窗回调次数
  const pendingRegA = executeRegisterProjectAction({ // 发起仓库 A 注册
    state: { open: true, pathInput: "/tmp/repos/repo-a", submitting: false, submitError: null, lastAdded: null }, // 仓库 A 表单
    probe: probeA, // 仓库 A 探测结果
    probedInputPath: "/tmp/repos/repo-a", // 匹配键 A
    isActive: () => active, // 注入存活守卫
    registerFn: () => new Promise((resolve) => { resolveRegA = resolve; }), // 挂起等待
    onProjectAdded: () => { addedCalled += 1; }, // 计数选中回调
    onClose: () => { closeCalled += 1; }, // 计数关闭回调
  }); // 结束发起
  active = false; // 模拟弹窗关闭或新周期作废 A 的注册操作序号
  resolveRegA({ // A 的迟到回包抵达
    projectId: "proj-a-late", // A 项目 ID
    displayName: "repo-a", // A 名称
    rootPath: "/tmp/repos/repo-a", // A 路径
    alreadyRegistered: false, // 首次
    resolvedFromSubdirectory: false, // 根路径
  }); // 结束迟到回包
  const lateOutcome = await pendingRegA; // 等待微任务完成
  assert.equal(lateOutcome.ok, false); // 过期回包不得视为当前有效成功
  assert.equal(lateOutcome.stale, true); // 明确标记为过期丢弃
  assert.equal(addedCalled, 0); // 严禁触发 onProjectAdded 污染当前状态
  assert.equal(closeCalled, 0); // 严禁误关当前弹窗
}); // 结束 P1-3 回归单测
