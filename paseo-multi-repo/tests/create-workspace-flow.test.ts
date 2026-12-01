import assert from "node:assert/strict"; // 引入 Node 严格断言库校验 MRW-001 向导纯逻辑与提交流程
import test from "node:test"; // 引入 Node 内置测试运行器执行 Ticket T3 单测
import type { BranchList, CreateWorkspaceInput, CreateWorkspaceOutput } from "../shared/schema"; // 引入共享契约类型
import {
  filterPendingAddedProjects, // 复用 T2 待同步项目过滤函数验证快照同步去重
  mergeAddedProjectSelection, // 复用 T2 幂等合并函数验证现场新增立即可见
  upsertProjectSelection, // 复用 T2 幂等勾选函数验证重复添加不取消
} from "../client/wizard/add-project-model"; // 从零 RN 依赖纯模型导入
import {
  avoidBranchConflicts, // 引入折叠/展开态「一键避冲突」纯状态计算函数（TC-MRW001-15）
  collectTakenBranches, // 引入已选仓库占用与本地分支汇总函数
  computeEffectiveFormValues, // 引入自动命名与默认标题/slug/分支实时推导函数
  executeCreateWorkspaceSubmission, // 引入单仓直开/Worktree 竞态回退/多仓自动重试统一提交编排器
  filterSelectableProjects, // 引入仓库关键词实时搜索过滤函数（匹配名称与路径）
  resolveInitialSetIdParam, // TC-MRW001-13：引入 params.setId 与浏览器 URL query 兜底解析函数
  resolvePendingParamSetToApply, // TC-MRW001-13：引入仅命中后锁定单次套用的模板预选判定函数
  validateCreateWorkspaceForm, // 引入单/多仓表单校验与折叠区冲突外露检测函数
  type BranchQueryEntry, // 引入分支查询状态类型
  type CreateWorkspaceFormState, // 引入向导完整表单状态快照类型
  type SelectedRepoDraft, // 引入已选仓库草稿项类型
} from "../client/wizard/create-workspace-model"; // 导入待实现的 T3 纯逻辑与流程模型
import {
  filterBranchOptions, // P1-2：引入 BranchPicker 过滤纯函数联合验证 checkout 远端短名占用口径
  pickDefaultCheckoutBranch, // P1-2：引入检出模式默认分支预选纯函数
} from "../client/wizard/branch-picker-model"; // 导入分支选择器纯模型

/**
 * 构造可复用的分支列表测试夹具，便于按场景覆写默认分支、本地/远端分支与占用映射。
 */
function makeBranchList(overrides: Partial<BranchList> = {}): BranchList { // 定义分支列表夹具工厂
  return { // 返回默认健康分支快照
    defaultBranch: "main", // 默认主分支
    localBranches: ["main", "feat/local-only", "feat/occupied"], // 常见本地分支
    remoteBranches: ["origin/main", "origin/feat/remote-only"], // 常见远端分支
    occupiedByWorktrees: { "feat/occupied": "/tmp/worktrees/occupied" }, // 默认占用分支
    ...overrides, // 合并用例覆写字段
  }; // 结束分支夹具对象
} // 结束工厂函数

/**
 * 构造已选仓库草稿测试夹具，默认附带基本别名与空覆写。
 */
function makeRepoDraft<TRef = { readonly id: string; readonly key: string }>( // 定义仓库草稿夹具工厂
  overrides: Partial<SelectedRepoDraft<TRef>> & {
    readonly projectId: string;
    readonly repoRoot: string;
    readonly displayName: string;
  }, // 必填核心标识字段
): SelectedRepoDraft<TRef> { // 返回完整 SelectedRepoDraft
  return { // 拼装默认草稿结构
    alias: overrides.displayName, // 默认别名取仓库名
    baseBranchOverride: null, // 默认不覆写基准分支
    branchOverride: null, // 默认不覆写目标分支
    ...overrides, // 合并定制字段
  }; // 结束草稿对象
} // 结束草稿工厂函数

/**
 * 构造默认表单快照夹具，便于各单测按需覆写字段并断言失败时状态原样保留。
 */
function makeFormState<TRef = { readonly id: string; readonly key: string }>( // 定义向导表单状态工厂
  overrides: Partial<CreateWorkspaceFormState<TRef>> = {}, // 允许覆写任意字段
): CreateWorkspaceFormState<TRef> { // 返回完整表单状态
  return { // 构造默认空白/自动命名表单
    selectedRepos: [], // 默认未选仓
    selectedSetId: undefined, // 默认未套用模板
    selectedSetName: undefined, // 默认无模板名
    singleIsolationMode: "branch-off", // 默认单仓新建 Worktree 分支
    checkoutBranch: "", // 默认未选检出分支
    title: "", // 默认标题留空走自动命名
    autoSlug: "ws-1130-a1b2", // 固定合法 4 位自动 slug 便于确定性断言
    slug: "ws-1130-a1b2", // 默认跟随 autoSlug
    slugEdited: false, // 默认未手改 slug
    unifiedBranch: "feat/ws-1130-a1b2", // 默认跟随 feat/<slug>
    branchEdited: false, // 默认未手改统一分支
    advancedExpanded: false, // 默认折叠高级设置
    saveAsSet: false, // 默认不保存模板
    newSetName: "", // 默认空模板名
    ...overrides, // 合并单测定制字段
  }; // 结束表单对象
} // 结束表单工厂

test("TC-MRW001-04: 新注册项目快照推送竞态时回退 workspaces.create，推送到达后唯一去重并走 projectRef", async () => { // 验证 TC-MRW001-04 推送竞态回退与去重
  // 1. 模拟 AddProjectModal 刚注册完 proj-new，此时 useProjects 快照仍冻结在旧列表 [proj-old]
  const snapshotBefore = [{ projectId: "proj-old", rootPath: "/repos/old-svc", displayName: "old-svc" }]; // 冻结快照仅含旧项目
  const localAdded = [{ projectId: "proj-new", rootPath: "/repos/new-svc", displayName: "new-svc" }]; // 刚现场注册的新项目

  const mergedBefore = mergeAddedProjectSelection(snapshotBefore, localAdded); // 合并后新项目立即可见
  assert.deepEqual(
    mergedBefore.map((p) => p.projectId), // 核对展示列表顺序与去重
    ["proj-new", "proj-old"], // 新项目置顶可见且不丢失
  ); // 结束断言
  assert.equal(filterPendingAddedProjects(localAdded, new Set(["proj-old"])).length, 1); // 推送前保留临时展示项

  const selectedRepos = upsertProjectSelection( // 幂等勾选刚注册的项目（此时无 projectRef）
    [], // 初始空选择
    makeRepoDraft<{ readonly id: string; readonly key: string }>({ // 刚注册的项目尚无 projectRef
      projectId: "proj-new", // 服务端返回的 Project ID
      repoRoot: "/repos/new-svc", // 服务端返回的规范化仓根
      displayName: "new-svc", // 展示名
    }),
  ); // 结束勾选
  assert.equal(selectedRepos.length, 1); // 确认新项处于勾选态

  const branchStates: Record<string, BranchQueryEntry> = { // 模拟新仓分支探测已就绪
    "/repos/new-svc": { data: makeBranchList({ defaultBranch: "main" }), isLoading: false }, // 默认分支 main
  }; // 结束分支状态

  const refCalls: Array<{ ref: { readonly id: string }; input: unknown }> = []; // 记录已废弃原生 projectRef.createWorkspace 调用（不应触发）
  const directCalls: unknown[] = []; // 记录已废弃原生 workspaces.create 调用（不应触发）
  const multiCalls: CreateWorkspaceInput[] = []; // 改动原因：记录单仓 branch-off 走 1-repo 容器创建 RPC 的真实入参；业务背景：MRS-001 统一单仓 Worktree 通过 createWorkspaceRpc 创建 1-repo 容器（TC-MRS001-15）；影响范围：TC-MRW001-04 回归测试
  const navCalls: Array<{ workspaceId: string; serverId: string }> = []; // 记录跳转工作区调用

  // 2. 在 projectRefs 尚未包含 proj-new 时立即提交单仓 branch-off -> 直接走 createWorkspaceRpc 创建 1-repo 容器（不依赖 projectRef 同步）
  const fallbackRes = await executeCreateWorkspaceSubmission({ // 执行提交编排
    hostId: "host-local", // 当前主机 ID
    form: makeFormState({ selectedRepos }), // 仅勾选刚新增的 1 个仓，标题/slug/分支均自动
    branchStates, // 传入分支状态
    deps: { // 注入受控 SDK 替身
      findProjectRefById: () => undefined, // 模拟 useProjects 快照冻结，尚无 projectRef
      openWorkspace: async () => { // local 模式入口，本场景不应触发
        throw new Error("unexpected openWorkspace"); // 误调用立即报错
      },
      createSingleWorkspaceByRef: async (ref, input) => { // 改动原因：单仓 branch-off 改为 1-repo 容器后不应触发原生 ref 创建；业务背景：TC-MRS001-15；影响范围：TC-MRW001-04
        refCalls.push({ ref, input }); // 记录误调用
        return { id: "wks-by-ref" }; // 返回 ID
      },
      createSingleWorkspaceDirect: async (input) => { // 改动原因：单仓 branch-off 改为 1-repo 容器后不应触发原生 direct 创建；业务背景：TC-MRS001-15；影响范围：TC-MRW001-04
        directCalls.push(input); // 记录误调用
        return { id: "wks-direct-new" }; // 返回 ID
      },
      createMultiWorkspace: async (input) => { // 改动原因：1-repo 容器通过 createWorkspaceRpc 创建；业务背景：TC-MRS001-15；影响范围：TC-MRW001-04
        multiCalls.push(input); // 记录完整 1-repo 容器入参
        return { // 返回模拟 1-repo 容器创建结果
          workspaceId: "wks-1repo-new", // 新工作区 ID
          meta: { version: 1, kind: "multi-repo", slug: input.slug, rootDir: `/tmp/multi/${input.slug}`, repos: [], reviewedHashes: {}, serviceAuditLog: [] }, // 合法容器元数据
        }; // 结束返回
      },
      navigateToWorkspace: (target) => { // 记录导航目标
        navCalls.push(target); // 记录跳转参数
      },
    }, // 结束依赖注入
  }); // 结束提交

  assert.equal(fallbackRes.ok, true); // 提交必须成功
  assert.equal(refCalls.length, 0); // 绝不触发原生 projectRef.createWorkspace
  assert.equal(directCalls.length, 0); // 绝不触发原生 workspaces.create
  assert.equal(multiCalls.length, 1); // 精准调用一次 createWorkspaceRpc 创建 1-repo 容器
  assert.deepEqual(multiCalls[0], { // 改动原因：断言 1-repo 容器入参包含自动建议别名与默认标题/分支；业务背景：TC-MRS001-15；影响范围：TC-MRW001-04
    title: "new-svc", // 自动默认标题为仓库名
    slug: "ws-1130-a1b2", // 自动 4 位后缀目录名
    repos: [ // 单子仓列表
      {
        projectId: "proj-new", // 服务端注册的 Project ID
        repoRoot: "/repos/new-svc", // 规范化仓根
        alias: "new-svc", // suggestUniqueAlias(basename(repoRoot) || displayName, [])
        baseBranch: "main", // 基准分支
        branch: "feat/ws-1130-a1b2", // 自动无冲突分支
      },
    ], // 结束子仓列表
  }); // 结束入参断言
  assert.deepEqual(navCalls, [{ workspaceId: "wks-1repo-new", serverId: "host-local" }]); // 成功跳转至新建 1-repo 容器

  // 3. 模拟随后 useProjects 快照推送到达包含 proj-new -> 列表去重唯一，再次提交仍稳定走 createWorkspaceRpc 创建 1-repo 容器
  assert.equal(filterPendingAddedProjects(localAdded, new Set(["proj-old", "proj-new"])).length, 0); // 推送到达后临时项自动消去，列表中仅唯一一条
  const mergedAfter = mergeAddedProjectSelection(
    [...snapshotBefore, { projectId: "proj-new", rootPath: "/repos/new-svc", displayName: "new-svc" }], // 快照已包含 proj-new
    localAdded, // 本地缓存仍在时也不得重复渲染
  ); // 结束合并
  assert.equal(mergedAfter.filter((p) => p.projectId === "proj-new").length, 1); // 严格唯一一条

  const syncedRef = { id: "proj-new", key: "host-local:proj-new" }; // 快照到达后的真实 ProjectRef
  const byRefRes = await executeCreateWorkspaceSubmission({ // 再次提交验证仍统一走 1-repo 容器创建
    hostId: "host-local", // 主机 ID
    form: makeFormState({ selectedRepos }), // 沿用已勾选草稿
    branchStates, // 分支状态
    deps: { // 注入最新快照已同步的替身
      findProjectRefById: (id) => (id === "proj-new" ? syncedRef : undefined), // 快照已命中 syncedRef
      openWorkspace: async () => {
        throw new Error("unexpected openWorkspace");
      },
      createSingleWorkspaceByRef: async (ref, input) => { // 绝不应再走原生 ref 路径
        refCalls.push({ ref, input }); // 记录误调用
        return { id: "wks-by-ref-2" }; // 不应到达
      },
      createSingleWorkspaceDirect: async (input) => { // 绝不应再走原生 direct 路径
        directCalls.push(input); // 记录误调用
        return { id: "unexpected" }; // 不应到达
      },
      createMultiWorkspace: async (input) => { // 改动原因：快照同步后单仓 branch-off 仍统一走 createWorkspaceRpc；业务背景：TC-MRS001-15；影响范围：TC-MRW001-04
        multiCalls.push(input); // 记录第二次容器创建
        return { // 返回容器结果
          workspaceId: "wks-1repo-2", // 工作区 ID
          meta: { version: 1, kind: "multi-repo", slug: input.slug, rootDir: `/tmp/multi/${input.slug}`, repos: [], reviewedHashes: {}, serviceAuditLog: [] }, // 元数据
        }; // 结束返回
      },
      navigateToWorkspace: (target) => {
        navCalls.push(target);
      },
    }, // 结束替身
  }); // 结束提交

  assert.equal(byRefRes.ok, true); // 提交成功
  assert.equal(refCalls.length, 0); // 原生 ref 创建调用保持 0
  assert.equal(directCalls.length, 0); // 原生 direct 创建调用保持 0
  assert.equal(multiCalls.length, 2); // 两次提交均走 1-repo 容器 RPC
  assert.deepEqual(navCalls[1], { workspaceId: "wks-1repo-2", serverId: "host-local" }); // 导航至新工作区
}); // 结束 TC-MRW001-04 测试

test("TC-MRW001-05: 单仓 local 模式在 listBranchesRpc 永久 pending 时立即打开本地目录并导航，零 worktree 创建调用", async () => { // 验证 TC-MRW001-05 零分支阻塞
  let releasePendingBranchQuery: () => void = () => {}; // 持有挂起 Promise 释放器用于测试结束清理（赋空函数避免 TS 将回调窄化为 never）
  let branchQuerySettled = false; // 记录分支查询是否已经结束
  const pendingBranchPromise = new Promise<BranchList>((resolve) => { // 构造可控永久 pending 的 listBranchesRpc Promise
    releasePendingBranchQuery = () => { // 注册释放函数
      branchQuerySettled = true; // 标记已释放
      resolve(makeBranchList()); // 释放 Promise 避免测试泄露悬空句柄
    }; // 结束释放函数
  }); // 结束 pending Promise

  try { // 包裹断言确保 finally 必然释放 pending Promise
    const singleRepo = makeRepoDraft({ // 选中单个本地仓库
      projectId: "proj-single", // 项目 ID
      repoRoot: "/repos/single-svc", // 仓库路径
      displayName: "single-svc", // 仓库名
    }); // 结束仓库草稿
    const localForm = makeFormState({ // 切换为单仓「直接打开本地目录」模式
      selectedRepos: [singleRepo], // 单仓
      singleIsolationMode: "local", // 本地直开模式
    }); // 结束表单
    // 模拟 listBranchesRpc 仍处于 loading 且无任何分支数据返回
    const pendingBranchStates: Record<string, BranchQueryEntry> = { // 挂起中的分支状态
      "/repos/single-svc": { isLoading: true }, // 正在加载中
    }; // 结束分支状态

    // 1. 表单校验必须立即放行（严禁因分支 loading 禁用主按钮）
    const validation = validateCreateWorkspaceForm(localForm, pendingBranchStates); // 执行校验
    assert.equal(validation.canSubmit, true); // local 模式立即可提交
    assert.equal(validation.problem, null); // 无阻塞问题

    // 2. 尚未释放 pendingBranchPromise 前直接提交 -> 立即完成 workspaces.open + 导航，零 worktree 创建
    const openedPaths: string[] = []; // 记录 openWorkspace 入参
    const navCalls: Array<{ workspaceId: string; serverId: string }> = []; // 记录导航调用
    let worktreeCreateCalls = 0; // 记录任何 worktree 创建调用次数

    const result = await executeCreateWorkspaceSubmission({ // 执行提交
      hostId: "host-local", // 主机 ID
      form: localForm, // local 模式表单
      branchStates: pendingBranchStates, // 分支仍在 pending
      deps: { // 注入受控替身
        findProjectRefById: () => undefined, // 无需 projectRef
        openWorkspace: async (cwd) => { // 记录本地目录打开调用
          openedPaths.push(cwd); // 记录路径
          return { id: "wks-local-reuse-1" }; // 返回复用或新建的本地工作区 ID
        },
        createSingleWorkspaceByRef: async () => { // 严禁触发
          worktreeCreateCalls += 1;
          return { id: "bad" };
        },
        createSingleWorkspaceDirect: async () => { // 严禁触发
          worktreeCreateCalls += 1;
          return { id: "bad" };
        },
        createMultiWorkspace: async () => { // 严禁触发
          worktreeCreateCalls += 1;
          throw new Error("unexpected");
        },
        navigateToWorkspace: (target) => { // 记录导航
          navCalls.push(target);
        },
      }, // 结束替身
    }); // 结束提交

    assert.equal(branchQuerySettled, false); // 确认在 pending 分支查询尚未返回前就已经提交完成
    assert.equal(result.ok, true); // 提交成功
    assert.deepEqual(openedPaths, ["/repos/single-svc"]); // 精准调用一次 workspaces.open(repoRoot)
    assert.deepEqual(navCalls, [{ workspaceId: "wks-local-reuse-1", serverId: "host-local" }]); // 精准导航到返回的 workspaceId
    assert.equal(worktreeCreateCalls, 0); // 严禁发起任何 worktree 创建请求
  } finally { // 清理悬空 Promise（符合 04-test-plan 清理契约）
    releasePendingBranchQuery?.(); // 释放挂起 Promise
    await pendingBranchPromise; // 等待微任务清空
  } // 结束 finally 清理
}); // 结束 TC-MRW001-05 测试

test("TC-MRW001-01/15: 多仓自动命名遇目录 EEXIST/分支占用最多重试 3 次换合法 4 位后缀，耗尽保留输入，手改值绝不静默重试", async () => { // 验证多仓提交自动避冲突有限重试契约
  const fixedDate = new Date(2026, 10, 30, 14, 0, 0); // 固定日期 11 月 30 日
  const repoA = makeRepoDraft({ projectId: "p-a", repoRoot: "/repos/svc-a", displayName: "svc-a" }); // 仓库 A
  const repoB = makeRepoDraft({ projectId: "p-b", repoRoot: "/repos/svc-b", displayName: "svc-b" }); // 仓库 B
  const branchStates: Record<string, BranchQueryEntry> = { // 两仓分支状态就绪
    "/repos/svc-a": { data: makeBranchList(), isLoading: false }, // 仓 A 分支
    "/repos/svc-b": { data: makeBranchList(), isLoading: false }, // 仓 B 分支
  }; // 结束分支状态

  // 场景 1：纯中文标题「支付联调」（slug/branch 均为自动生成），前 3 次分别遇目录 EEXIST 与分支占用，第 4 次（第 3 次重试）成功
  const seq1 = ["r111", "r222", "ok33"]; // 3 次重试生成的新合法 4 位后缀序列
  let idx1 = 0; // 后缀游标
  const attemptedInputs1: CreateWorkspaceInput[] = []; // 收集每次提交入参
  const navCalls1: Array<{ workspaceId: string; serverId: string }> = []; // 收集导航调用

  const retrySuccessForm = makeFormState({ // 构造自动命名多仓表单
    selectedRepos: [repoA, repoB], // 2 仓推导为 multi
    title: "支付联调", // 纯中文标题回退 autoSlug
    autoSlug: "ws-1130-init", // 初始自动 slug
    slug: "ws-1130-init", // 未手改 slug
    slugEdited: false, // 自动 slug
    unifiedBranch: "feat/ws-1130-init", // 未手改分支
    branchEdited: false, // 自动分支
  }); // 结束表单

  const resRetrySuccess = await executeCreateWorkspaceSubmission({ // 执行多仓提交
    hostId: "host-local", // 主机 ID
    form: retrySuccessForm, // 传入自动命名表单
    branchStates, // 分支状态
    retryOptions: { // 注入可控时钟与后缀序列
      now: fixedDate, // 固定 11 月 30 日
      nextSuffix: () => seq1[idx1++] ?? "zzzz", // 按序生成 4 位后缀
    }, // 结束重试配置
    deps: { // 注入前 3 次冲突、第 4 次成功的 RPC 替身
      findProjectRefById: () => undefined,
      openWorkspace: async () => ({ id: "unused" }),
      createSingleWorkspaceByRef: async () => ({ id: "unused" }),
      createSingleWorkspaceDirect: async () => ({ id: "unused" }),
      createMultiWorkspace: async (input): Promise<CreateWorkspaceOutput> => { // 模拟前 3 次冲突失败、第 4 次成功
        attemptedInputs1.push(input); // 记录本次入参
        if (attemptedInputs1.length === 1) { // 初次提交遇目录 EEXIST
          throw new Error("[SLUG_CONFLICT] 工作区目录已存在，拒绝覆盖: /tmp/ws-1130-init"); // 可重试目录撞名
        }
        if (attemptedInputs1.length === 2) { // 第 1 次重试遇目录 EEXIST
          throw new Error("[SLUG_CONFLICT] 工作区目录已存在，拒绝覆盖: /tmp/ws-1130-r111"); // 可重试目录撞名
        }
        if (attemptedInputs1.length === 3) { // 第 2 次重试遇并发分支占用回滚
          throw new Error("[BRANCH_CONFLICT] 分支 \"feat/ws-1130-r222\" 已被现有 worktree 占用"); // 可重试分支占用
        }
        return { // 第 3 次重试成功返回
          workspaceId: "wks-multi-retry-ok", // 工作区 ID
          meta: { // 最小合法元数据
            version: 1,
            kind: "multi-repo",
            slug: input.slug,
            rootDir: `/tmp/multi-workspaces/${input.slug}`,
            repos: [],
            reviewedHashes: {},
            serviceAuditLog: [], // 改动原因：适配 MRS-001 MultiRepoMetaSchema 新增 serviceAuditLog 字段；业务背景：多仓创建重试单测夹具需满足最新类型契约；影响范围：create-workspace-flow.test.ts 单元测试
          },
        }; // 结束成功回包
      },
      navigateToWorkspace: (target) => navCalls1.push(target), // 记录跳转
    }, // 结束替身
  }); // 结束提交

  assert.equal(resRetrySuccess.ok, true); // 3 次重试内应成功
  assert.equal(resRetrySuccess.retryCount, 3); // 精确执行了 3 次自动重试
  assert.equal(attemptedInputs1.length, 4); // 共尝试 4 次（初次 + 3 次重试）
  assert.deepEqual(
    attemptedInputs1.map((i) => i.slug), // 校验每次候选 slug 严格符合 4 位格式且互不重复
    ["ws-1130-init", "ws-1130-r111", "ws-1130-r222", "ws-1130-ok33"],
  ); // 结束 slug 序列断言
  for (const inp of attemptedInputs1) { // 逐项校验 4 位格式与分支同步更新
    assert.match(inp.slug, /^ws-1130-[a-z0-9]{4}$/); // 严格 4 位格式，绝无超长时间戳后缀
    assert.equal(inp.repos[0]?.branch, `feat/${inp.slug}`); // 仓 A 分支同步换新
    assert.equal(inp.repos[1]?.branch, `feat/${inp.slug}`); // 仓 B 分支同步换新
  } // 结束格式断言
  assert.deepEqual(navCalls1, [{ workspaceId: "wks-multi-retry-ok", serverId: "host-local" }]); // 成功跳转

  // 场景 2：全部 3 次自动重试耗尽均遇目录 EEXIST -> 停止重试、返回明确失败且原表单未被篡改
  const seq2 = ["c111", "c222", "c333", "c444"]; // 备用后缀序列
  let idx2 = 0; // 游标
  let exhaustedCalls = 0; // 调用计数
  const formSnapshotBefore = structuredClone(retrySuccessForm); // 冻结提交前表单快照校验零污染

  const resExhausted = await executeCreateWorkspaceSubmission({ // 执行耗尽测试
    hostId: "host-local",
    form: retrySuccessForm,
    branchStates,
    retryOptions: { now: fixedDate, nextSuffix: () => seq2[idx2++] ?? "zzzz" },
    deps: {
      findProjectRefById: () => undefined,
      openWorkspace: async () => ({ id: "unused" }),
      createSingleWorkspaceByRef: async () => ({ id: "unused" }),
      createSingleWorkspaceDirect: async () => ({ id: "unused" }),
      createMultiWorkspace: async (input) => { // 每次都抛目录已存在冲突
        exhaustedCalls += 1; // 累加调用
        throw new Error(`[SLUG_CONFLICT] 工作区目录已存在: ${input.slug}`); // 持续撞名
      },
      navigateToWorkspace: () => {
        throw new Error("耗尽失败时严禁跳转");
      },
    },
  }); // 结束耗尽测试

  assert.equal(resExhausted.ok, false); // 必须失败
  assert.equal(exhaustedCalls, 4); // 最多 1 次初次 + 3 次重试 = 4 次，绝不无限重试
  assert.equal(resExhausted.retryCount, 3); // 记录耗尽 3 次重试
  assert.match(resExhausted.error ?? "", /重试|目录|高级设置|已存在/); // 给出明确中文失败指引
  assert.deepEqual(retrySuccessForm, formSnapshotBefore); // 表单对象完整保留未被篡改

  // 场景 3：用户手动编辑了 slug 或统一分支 -> 遇冲突绝不静默换名重试（仅调 1 次）
  let manualSlugCalls = 0; // 计数
  const resManualSlug = await executeCreateWorkspaceSubmission({ // 手动 slug 遇冲突
    hostId: "host-local",
    form: makeFormState({
      selectedRepos: [repoA, repoB],
      title: "支付联调",
      slug: "custom-pay-dir", // 用户手填目录名
      slugEdited: true, // 标记用户手动编辑过 slug
      unifiedBranch: "feat/custom-pay-dir",
      branchEdited: false,
    }),
    branchStates,
    deps: {
      findProjectRefById: () => undefined,
      openWorkspace: async () => ({ id: "unused" }),
      createSingleWorkspaceByRef: async () => ({ id: "unused" }),
      createSingleWorkspaceDirect: async () => ({ id: "unused" }),
      createMultiWorkspace: async () => {
        manualSlugCalls += 1;
        throw new Error("[SLUG_CONFLICT] 工作区目录已存在: custom-pay-dir");
      },
      navigateToWorkspace: () => {},
    },
  }); // 结束手改 slug 测试
  assert.equal(resManualSlug.ok, false); // 直接失败
  assert.equal(manualSlugCalls, 1); // 严格仅调 1 次，绝不静默改名重试
  assert.equal(resManualSlug.retryCount, 0); // 重试次数为 0

  let manualBranchCalls = 0; // 计数
  const resManualBranch = await executeCreateWorkspaceSubmission({ // 手动分支遇冲突
    hostId: "host-local",
    form: makeFormState({
      selectedRepos: [repoA, repoB],
      title: "支付联调",
      slugEdited: false,
      unifiedBranch: "feat/my-manual-branch", // 用户手填统一分支
      branchEdited: true, // 标记手动编辑过分支
    }),
    branchStates,
    deps: {
      findProjectRefById: () => undefined,
      openWorkspace: async () => ({ id: "unused" }),
      createSingleWorkspaceByRef: async () => ({ id: "unused" }),
      createSingleWorkspaceDirect: async () => ({ id: "unused" }),
      createMultiWorkspace: async () => {
        manualBranchCalls += 1;
        throw new Error("[BRANCH_CONFLICT] 分支已被现有 worktree 占用");
      },
      navigateToWorkspace: () => {},
    },
  }); // 结束手改分支测试
  assert.equal(resManualBranch.ok, false); // 直接失败
  assert.equal(manualBranchCalls, 1); // 严格仅调 1 次，绝不静默改分支重试
  assert.equal(resManualBranch.retryCount, 0); // 重试次数为 0

  // 场景 4：非冲突错误（网络/daemon 异常）即使全自动也不盲目重试
  let nonConflictCalls = 0; // 计数
  const resNonConflict = await executeCreateWorkspaceSubmission({
    hostId: "host-local",
    form: retrySuccessForm,
    branchStates,
    deps: {
      findProjectRefById: () => undefined,
      openWorkspace: async () => ({ id: "unused" }),
      createSingleWorkspaceByRef: async () => ({ id: "unused" }),
      createSingleWorkspaceDirect: async () => ({ id: "unused" }),
      createMultiWorkspace: async () => {
        nonConflictCalls += 1;
        throw new Error("daemon RPC timeout");
      },
      navigateToWorkspace: () => {},
    },
  }); // 结束非冲突错误测试
  assert.equal(resNonConflict.ok, false); // 直接失败
  assert.equal(nonConflictCalls, 1); // 仅调用 1 次不重试

  // 场景 4b：P1-5 无明确契约前缀的自然语言冲突文案（缺少 [SLUG_CONFLICT]/[BRANCH_CONFLICT]）绝不触发自动重试
  let naturalLangCalls = 0; // 记录无契约前缀自然语言错误下的总创建请求数
  const resNaturalLang = await executeCreateWorkspaceSubmission({ // 执行多仓自动命名提交流
    hostId: "host-local", // 主机 ID
    form: retrySuccessForm, // 复用全自动命名表单（原本具备自动重试资格）
    branchStates, // 传入分支状态
    deps: { // 注入仅返回自然语言冲突文案的替身
      findProjectRefById: () => undefined, // 占位
      openWorkspace: async () => ({ id: "unused" }), // 占位
      createSingleWorkspaceByRef: async () => ({ id: "unused" }), // 占位
      createSingleWorkspaceDirect: async () => ({ id: "unused" }), // 占位
      createMultiWorkspace: async () => { // 模拟无契约前缀的中文/英文冲突文本
        naturalLangCalls += 1; // 递增请求计数
        throw new Error('分支 "feat/ws-1130-init" 已被现有 worktree 占用 (already used by worktree)'); // 缺少显式契约前缀
      }, // 结束多仓回调
      navigateToWorkspace: () => {}, // 占位
    }, // 结束依赖
  }); // 结束无契约前缀自然语言错误测试
  assert.equal(resNaturalLang.ok, false); // 必须直接失败
  assert.equal(naturalLangCalls, 1); // 严格仅调用 1 次，绝不触发自动换名重试
  assert.equal(resNaturalLang.retryCount, 0); // 重试计数必须为 0
}); // 结束 TC-MRW001-01/15 多仓重试测试

test("TC-MRW001-15: 折叠区分支占用冲突外露告警与「一键避冲突」自动生成新无冲突分支（单仓与双仓覆写）", () => { // 验证 RISK-MRW001-05 折叠冲突外露与一键避冲突
  const fixedDate = new Date(2026, 10, 30, 14, 0, 0); // 固定 11 月 30 日
  const singleRepo = makeRepoDraft({ projectId: "p-s", repoRoot: "/repos/single-svc", displayName: "single-svc" }); // 单仓
  const singleBranches: Record<string, BranchQueryEntry> = { // 含占用分支 feat/occupied
    "/repos/single-svc": { data: makeBranchList(), isLoading: false },
  }; // 结束分支映射

  // 1. 单仓手填 feat/occupied 并折叠高级设置 -> 校验阻断且折叠外露告警标志为 true
  const singleConflictForm = makeFormState({
    selectedRepos: [singleRepo], // 单仓
    singleIsolationMode: "branch-off", // 新建 worktree 分支
    unifiedBranch: "feat/occupied", // 手填被占用分支
    branchEdited: true, // 手动编辑态
    advancedExpanded: false, // 高级设置已折叠
  }); // 结束单仓冲突表单

  const singleValBefore = validateCreateWorkspaceForm(singleConflictForm, singleBranches); // 校验冲突态
  assert.equal(singleValBefore.canSubmit, false); // 主按钮必须禁用
  assert.equal(singleValBefore.hasBranchConflict, true); // 识别分支冲突
  assert.equal(singleValBefore.hasHiddenAdvancedIssue, true); // 折叠态外露告警必须触发
  assert.match(singleValBefore.problem ?? "", /feat\/occupied/); // 冲突文案明确指出被占用分支

  // 点击「一键避冲突」-> 生成新合法无冲突分支并解锁提交
  const avoidedSingle = avoidBranchConflicts(singleConflictForm, singleBranches, { // 调用一键避冲突纯函数
    now: fixedDate, // 固定日期
    nextSuffix: () => "safe", // 生成 ws-1130-safe
  }); // 结束避冲突计算
  assert.equal(avoidedSingle.ok, true); // 避冲突成功
  if (avoidedSingle.ok) { // 收窄结果类型
    assert.equal(avoidedSingle.nextForm.unifiedBranch, "feat/ws-1130-safe"); // 生成新无冲突分支
    const singleValAfter = validateCreateWorkspaceForm(avoidedSingle.nextForm, singleBranches); // 再次校验
    assert.equal(singleValAfter.canSubmit, true); // 主按钮恢复可点击
    assert.equal(singleValAfter.hasBranchConflict, false); // 冲突已解除
  } // 结束收窄

  // 2. 双仓中仅 svc-a 覆写为占用分支 feat/occupied 并折叠高级设置 -> 外露告警 + 一键避冲突仅修正冲突覆写
  const repoA = makeRepoDraft({
    projectId: "p-a",
    repoRoot: "/repos/svc-a",
    displayName: "svc-a",
    branchOverride: "feat/occupied", // 仅仓 A 覆写为被占用分支
  }); // 结束仓 A
  const repoB = makeRepoDraft({
    projectId: "p-b",
    repoRoot: "/repos/svc-b",
    displayName: "svc-b",
    branchOverride: null, // 仓 B 跟随正常统一分支
  }); // 结束仓 B
  const multiBranches: Record<string, BranchQueryEntry> = {
    "/repos/svc-a": { data: makeBranchList(), isLoading: false },
    "/repos/svc-b": { data: makeBranchList(), isLoading: false },
  }; // 结束双仓分支状态
  const multiConflictForm = makeFormState({
    selectedRepos: [repoA, repoB], // 双仓
    advancedExpanded: false, // 折叠态
  }); // 结束双仓表单

  const multiValBefore = validateCreateWorkspaceForm(multiConflictForm, multiBranches); // 校验双仓冲突
  assert.equal(multiValBefore.canSubmit, false); // 阻断提交
  assert.equal(multiValBefore.hasHiddenAdvancedIssue, true); // 折叠态外露告警
  assert.equal(multiValBefore.hasBranchConflict, true); // 标记分支占用冲突

  const avoidedMulti = avoidBranchConflicts(multiConflictForm, multiBranches, { // 一键避冲突
    now: fixedDate,
    nextSuffix: () => "fix9",
  }); // 结束避冲突
  assert.equal(avoidedMulti.ok, true); // 避冲突成功
  if (avoidedMulti.ok) { // 收窄校验
    assert.equal(avoidedMulti.nextForm.selectedRepos[0]?.branchOverride, "feat/ws-1130-fix9"); // 仓 A 覆写已切换为无冲突新分支
    assert.equal(avoidedMulti.nextForm.selectedRepos[1]?.branchOverride, null); // 仓 B 正常配置不受影响
    assert.equal(validateCreateWorkspaceForm(avoidedMulti.nextForm, multiBranches).canSubmit, true); // 解除冲突恢复可提交
  } // 结束收窄
}); // 结束折叠冲突外露与一键避冲突测试

test("TC-MRW001-24: 向导提交失败完整保留标题、选仓与高级配置，恢复后原地重试成功并导航", async () => { // 验证 TC-MRW001-24 原地重试与状态保留
  const repoA = makeRepoDraft({
    projectId: "p-a",
    repoRoot: "/repos/svc-a",
    displayName: "svc-a",
    alias: "api-a", // 用户自定义别名
    baseBranchOverride: "base/custom", // 用户自定义基准分支
  }); // 结束仓 A
  const repoB = makeRepoDraft({
    projectId: "p-b",
    repoRoot: "/repos/svc-b",
    displayName: "svc-b",
    alias: "web-b", // 用户自定义别名
  }); // 结束仓 B
  const richForm = makeFormState({ // 构造包含标题、高级覆写与保存模板的完整用户输入
    selectedRepos: [repoA, repoB],
    title: "订单支付重构",
    slug: "order-pay-refactor",
    slugEdited: true,
    unifiedBranch: "feat/order-pay-refactor",
    branchEdited: true,
    advancedExpanded: true,
    saveAsSet: true,
    newSetName: "核心支付组",
  }); // 结束表单
  const beforeSnapshot = structuredClone(richForm); // 记录初始快照用于比对是否原样保留
  const branchStates: Record<string, BranchQueryEntry> = {
    "/repos/svc-a": { data: makeBranchList(), isLoading: false },
    "/repos/svc-b": { data: makeBranchList(), isLoading: false },
  }; // 结束分支状态

  const navCalls: Array<{ workspaceId: string; serverId: string }> = []; // 记录跳转
  const savedSetCalls: Array<{ name: string; repoCount: number }> = []; // 记录保存模板回调
  let shouldFail = true; // 首次注入失败，二次恢复成功

  const deps = { // 共享受控替身，通过 shouldFail 控制失败与恢复
    findProjectRefById: () => undefined,
    openWorkspace: async () => ({ id: "unused" }),
    createSingleWorkspaceByRef: async () => ({ id: "unused" }),
    createSingleWorkspaceDirect: async () => ({ id: "unused" }),
    createMultiWorkspace: async (input: CreateWorkspaceInput): Promise<CreateWorkspaceOutput> => {
      if (shouldFail) { // 首次提交模拟服务端异常
        throw new Error("daemon RPC unavailable"); // 返回明确失败
      }
      return { // 第二次原地重试成功返回
        workspaceId: "wks-recovered-1",
        meta: {
          version: 1,
          kind: "multi-repo",
          slug: input.slug,
          rootDir: `/tmp/multi-workspaces/${input.slug}`,
          repos: [],
          reviewedHashes: {},
          serviceAuditLog: [], // 改动原因：适配 MRS-001 MultiRepoMetaSchema 新增 serviceAuditLog 字段；业务背景：提交失败恢复单测夹具需满足最新类型契约；影响范围：create-workspace-flow.test.ts 单元测试
        },
      };
    },
    saveRepositorySet: async (input: { name: string; repos: readonly unknown[] }) => { // 验证保存仓库组仅在成功时触发
      savedSetCalls.push({ name: input.name, repoCount: input.repos.length }); // 记录保存调用
      return true; // 保存成功
    },
    navigateToWorkspace: (target: { workspaceId: string; serverId: string }) => {
      navCalls.push(target);
    },
  }; // 结束替身

  // 1. 首次提交失败：错误可见、不跳转、不误存模板、全部用户输入原样保留
  const failedAttempt = await executeCreateWorkspaceSubmission({
    hostId: "host-local",
    form: richForm,
    branchStates,
    deps,
  }); // 结束首次提交
  assert.equal(failedAttempt.ok, false); // 应失败
  assert.match(failedAttempt.error ?? "", /daemon RPC unavailable/); // 透出错误文案
  assert.deepEqual(richForm, beforeSnapshot); // 标题、选仓、别名、基准分支、模板设置全部原样保留
  assert.equal(navCalls.length, 0); // 失败不跳转
  assert.equal(savedSetCalls.length, 0); // 失败不写模板

  // 2. 服务端恢复后，直接用同一份保留的表单原地重试 -> 成功并保存模板且跳转
  shouldFail = false; // 恢复服务
  const retryAttempt = await executeCreateWorkspaceSubmission({
    hostId: "host-local",
    form: richForm,
    branchStates,
    deps,
  }); // 结束重试提交
  assert.equal(retryAttempt.ok, true); // 重试成功
  assert.deepEqual(savedSetCalls, [{ name: "核心支付组", repoCount: 2 }]); // 成功保存仓库组
  assert.deepEqual(navCalls, [{ workspaceId: "wks-recovered-1", serverId: "host-local" }]); // 成功跳转
}); // 结束 TC-MRW001-24 测试

test("CreateWorkspace 纯辅助：仓库搜索匹配名称与路径、自动标题/分支推导及已占分支汇总", () => { // 验证搜索、默认推导与占用汇总纯逻辑
  const items = [ // 构造候选项目列表
    { projectId: "p1", displayName: "payment-api", rootPath: "/Users/dev/work/payment-api" },
    { projectId: "p2", displayName: "order-web", rootPath: "/Users/dev/frontend/order-web" },
  ]; // 结束列表
  assert.equal(filterSelectableProjects(items, "").length, 2); // 空关键词返回全集
  assert.deepEqual(
    filterSelectableProjects(items, "PAY").map((i) => i.projectId), // 按名称大小写不敏感匹配
    ["p1"],
  ); // 结束断言
  assert.deepEqual(
    filterSelectableProjects(items, "frontend").map((i) => i.projectId), // 按路径子串匹配
    ["p2"],
  ); // 结束断言
  assert.equal(filterSelectableProjects(items, "non-existent").length, 0); // 无命中返回空

  const repoA = makeRepoDraft({ projectId: "p1", repoRoot: "/repos/a", displayName: "payment-api" });
  const taken = collectTakenBranches([repoA], {
    "/repos/a": { data: makeBranchList(), isLoading: false },
  }); // 汇总本地与占用分支
  assert.equal(taken.has("main"), true); // 包含本地分支
  assert.equal(taken.has("feat/occupied"), true); // 包含占用分支

  // 1 仓模板推导为 multi 且优先使用模板名作为默认标题
  const derivedSingleSet = computeEffectiveFormValues(
    makeFormState({
      selectedRepos: [repoA], // 1 个仓
      selectedSetId: "set-single", // 套用 1 仓模板
      selectedSetName: "核心单仓模板", // 模板名
    }),
  ); // 结束推导
  assert.equal(derivedSingleSet.derivedKind, "multi"); // 1 仓模板保持 multi 态
  assert.equal(derivedSingleSet.effectiveTitle, "核心单仓模板"); // 默认标题取模板名
}); // 结束纯辅助测试

test("TC-MRW001-17 回归：单仓 checkout-branch 检出远端分支剥离 <remote>/ 前缀，检出带斜杠本地分支保持原样", async () => { // 验证 Paseo 宿主 checkout 远端分支 refName 契约修复
  const singleRepo = makeRepoDraft({ projectId: "proj-single", repoRoot: "/repos/single-svc", displayName: "single-svc" }); // 构造单仓草稿
  const branchStates: Record<string, BranchQueryEntry> = { // 构造同时含带斜杠本地分支与仅远端分支的快照
    "/repos/single-svc": { // 单仓分支表
      isLoading: false, // 已就绪
      data: makeBranchList({ // 分支数据
        localBranches: ["main", "feat/local-only"], // 带斜杠本地分支
        remoteBranches: ["origin/main", "origin/feat/remote-only"], // 仅远端分支
        occupiedByWorktrees: { main: "/repos/single-svc" }, // 仅 main 占用
      }), // 结束数据
    }, // 结束仓库条目
  }; // 结束分支状态表

  const receivedPayloads: CreateWorkspaceInput[] = []; // 改动原因：收集传给 createWorkspaceRpc 的 1-repo 容器入参；业务背景：MRS-001 单仓 checkout-branch 改为创建 1-repo 容器并拆解远端跟踪分支（TC-MRS001-15）；影响范围：TC-MRW001-17 回归测试
  const makeDeps = () => ({ // 构造最小替身依赖，确保不触发原生单仓创建
    findProjectRefById: () => undefined, // 占位
    openWorkspace: async () => ({ id: "unexpected" }), // 不应触发
    createSingleWorkspaceByRef: async () => { // 绝不应触发原生 ref 创建
      throw new Error("unexpected single by ref"); // 阻断误调用
    }, // 结束 ref 回调
    createSingleWorkspaceDirect: async () => { // 绝不应触发原生 direct 创建
      throw new Error("unexpected single direct"); // 阻断误调用
    }, // 结束 direct 回调
    createMultiWorkspace: async (input: CreateWorkspaceInput): Promise<CreateWorkspaceOutput> => { // 改动原因：收集 1-repo 容器创建请求；业务背景：TC-MRS001-15；影响范围：TC-MRW001-17
      receivedPayloads.push(input); // 保存入参
      return { // 返回容器结果
        workspaceId: `wks-1repo-${receivedPayloads.length}`, // 模拟 ID
        meta: { version: 1, kind: "multi-repo", slug: input.slug, rootDir: `/tmp/multi/${input.slug}`, repos: [], reviewedHashes: {}, serviceAuditLog: [] }, // 元数据
      }; // 结束返回
    }, // 结束容器创建回调
  }); // 结束依赖构造

  // 1. 检出仅远端分支 origin/feat/remote-only -> 拆解为 baseBranch="origin/feat/remote-only" + branch="feat/remote-only"
  const remoteRes = await executeCreateWorkspaceSubmission({ // 执行远端检出提交
    hostId: "host-local", // 主机 ID
    form: makeFormState({ // 构造检出远端表单
      selectedRepos: [singleRepo], // 单仓
      singleIsolationMode: "checkout-branch", // 检出已有分支模式
      checkoutBranch: "origin/feat/remote-only", // 选中仅远端分支
    }), // 结束表单
    branchStates, // 传入分支状态
    deps: makeDeps(), // 注入替身
  }); // 结束远端检出
  assert.equal(remoteRes.ok, true); // 提交成功
  assert.equal(receivedPayloads[0]?.repos.length, 1); // 创建 1-repo 容器
  assert.equal(receivedPayloads[0]?.repos[0]?.alias, "single-svc"); // 自动推导子仓别名
  assert.equal(receivedPayloads[0]?.repos[0]?.baseBranch, "origin/feat/remote-only"); // 远端跟踪分支作为创建起点 baseBranch
  assert.equal(receivedPayloads[0]?.repos[0]?.branch, "feat/remote-only"); // 本地短名经 resolveCheckoutBranchRefName 剥离 origin/

  // 2. 检出带斜杠本地分支 feat/local-only -> baseBranch 回退默认分支 main，branch 保持原样 feat/local-only 绝不误剥离
  const localRes = await executeCreateWorkspaceSubmission({ // 执行本地检出提交
    hostId: "host-local", // 主机 ID
    form: makeFormState({ // 构造检出本地表单
      selectedRepos: [singleRepo], // 单仓
      singleIsolationMode: "checkout-branch", // 检出已有分支模式
      checkoutBranch: "feat/local-only", // 选中带斜杠本地分支
    }), // 结束表单
    branchStates, // 传入分支状态
    deps: makeDeps(), // 注入替身
  }); // 结束本地检出
  assert.equal(localRes.ok, true); // 提交成功
  assert.equal(receivedPayloads[1]?.repos.length, 1); // 创建 1-repo 容器
  assert.equal(receivedPayloads[1]?.repos[0]?.baseBranch, "main"); // 本地分支检出沿用仓库默认分支作为对比基准
  assert.equal(receivedPayloads[1]?.repos[0]?.branch, "feat/local-only"); // 本地分支带斜杠不得被误剥离
}); // 结束远端与本地检出回归测试

test("P1-1 回归: ASCII 标题 Billing 与手填 slug 下点击一键避冲突后可提交且实际提交目标分支等于新分支", async () => { // 覆盖 CR P1-1 阻塞项
  const fixedDate = new Date(2026, 10, 30, 14, 0, 0); // 固定 11 月 30 日
  const singleRepo = makeRepoDraft({ projectId: "p-bill", repoRoot: "/repos/billing-svc", displayName: "billing-svc" }); // 单仓草稿
  const branchStates: Record<string, BranchQueryEntry> = { // 构造 feat/billing 已被占用的分支表
    "/repos/billing-svc": { // 仓库分支状态
      isLoading: false, // 加载完成
      data: makeBranchList({ // 分支清单
        localBranches: ["main", "feat/billing"], // feat/billing 已存在
        occupiedByWorktrees: { "feat/billing": "/tmp/wt-billing" }, // feat/billing 被占用
      }), // 结束数据
    }, // 结束条目
  }; // 结束分支状态表

  // 1. ASCII 标题 "Billing" 推导出冲突分支 feat/billing -> 避冲突后标题保留、canSubmit=true 且实际提交新分支
  const asciiForm = makeFormState({ // 构造 ASCII 标题冲突表单
    selectedRepos: [singleRepo], // 单仓
    singleIsolationMode: "branch-off", // 新建 worktree 分支模式
    title: "Billing", // ASCII 标题自动推导 slug=billing -> feat/billing
    slugEdited: false, // 未手改 slug
    branchEdited: false, // 未手改分支
  }); // 结束表单
  assert.equal(validateCreateWorkspaceForm(asciiForm, branchStates).canSubmit, false); // 冲突态禁用提交

  const avoided = avoidBranchConflicts(asciiForm, branchStates, { now: fixedDate, nextSuffix: () => "ok42" }); // 执行一键避冲突
  assert.equal(avoided.ok, true); // 避冲突应成功
  assert.equal(avoided.generatedBranch, "feat/ws-1130-ok42"); // 返回全新无冲突分支
  assert.equal(avoided.nextForm.title, "Billing"); // 严格保留用户输入的 ASCII 标题
  const revalidated = validateCreateWorkspaceForm(avoided.nextForm, branchStates); // 对返回表单重新执行校验
  assert.equal(revalidated.canSubmit, true); // 重算后必须允许提交
  assert.equal(revalidated.hasBranchConflict, false); // 分支冲突必须已解除

  const submittedBranches: string[] = []; // 记录实际提交给 1-repo 容器的目标分支
  const submitRes = await executeCreateWorkspaceSubmission({ // 提交避冲突后的表单
    hostId: "host-local", // 主机 ID
    form: avoided.nextForm, // 传入新表单
    branchStates, // 分支状态
    deps: { // 注入替身记录提交分支
      findProjectRefById: () => undefined, // 占位
      openWorkspace: async () => ({ id: "unused" }), // 不应触发
      createSingleWorkspaceByRef: async () => ({ id: "unused" }), // 不应触发
      createSingleWorkspaceDirect: async () => ({ id: "unused" }), // 不应触发
      createMultiWorkspace: async (input) => { // 改动原因：捕获 1-repo 容器实际提交的目标分支；业务背景：MRS-001 单仓 branch-off 走 createWorkspaceRpc；影响范围：P1-1 回归测试
        if (input.repos[0]?.branch) { // 提取单子仓目标分支
          submittedBranches.push(input.repos[0].branch); // 记录目标分支
        } // 结束分支名捕获
        return { // 返回容器结果
          workspaceId: "wks-p1-1", // 工作区 ID
          meta: { version: 1, kind: "multi-repo", slug: input.slug, rootDir: `/tmp/multi/${input.slug}`, repos: [], reviewedHashes: {}, serviceAuditLog: [] }, // 元数据
        }; // 结束返回
      }, // 结束容器创建回调
    }, // 结束依赖
  }); // 结束提交
  assert.equal(submitRes.ok, true); // 提交成功
  assert.equal(submitRes.finalUnifiedBranch, avoided.generatedBranch); // 结果记录目标分支等于提示值
  assert.deepEqual(submittedBranches, [avoided.generatedBranch]); // 实际提交目标分支严格等于避冲突新分支

  // 2. 手填 slug="billing"（slugEdited=true）下避冲突同样保留手填 slug 并解锁提交
  const editedSlugForm = makeFormState({ // 构造手填 slug 冲突表单
    selectedRepos: [singleRepo], // 单仓
    singleIsolationMode: "branch-off", // 新建分支模式
    title: "中文账单", // 中文标题
    slug: "billing", // 手填目录名
    slugEdited: true, // 标记手填目录名
    branchEdited: false, // 跟随 slug 推导出 feat/billing
  }); // 结束表单
  const avoidedEditedSlug = avoidBranchConflicts(editedSlugForm, branchStates, { now: fixedDate, nextSuffix: () => "ok99" }); // 执行避冲突
  assert.equal(avoidedEditedSlug.ok, true); // 避冲突成功
  if (avoidedEditedSlug.ok) { // 收窄分支
    assert.equal(avoidedEditedSlug.nextForm.slug, "billing"); // 保留用户手填目录名
    assert.equal(avoidedEditedSlug.nextForm.slugEdited, true); // 保持手填目录名标志
    assert.equal(validateCreateWorkspaceForm(avoidedEditedSlug.nextForm, branchStates).canSubmit, true); // 校验必须通过
    assert.equal(computeEffectiveFormValues(avoidedEditedSlug.nextForm).effectiveUnifiedBranch, "feat/ws-1130-ok99"); // 有效目标分支等于新分支
  } // 结束收窄
}); // 结束 P1-1 回归测试

test("P1-2 回归: main 已占用时 origin/main 标为已占用禁选、默认选中 origin/topic 且校验 canSubmit=true，base 模式不受影响", () => { // 覆盖 CR P1-2 阻塞项
  const branchData = makeBranchList({ // 构造 main 被占用、远端含 origin/main 与 origin/topic 的快照
    defaultBranch: "main", // 默认分支
    localBranches: ["main"], // 本地仅 main
    remoteBranches: ["origin/main", "origin/topic"], // 远端依次为 origin/main、origin/topic
    occupiedByWorktrees: { main: "/tmp/wt-main" }, // 仅本地短名 main 被占用
  }); // 结束分支夹具

  // 1. BranchPicker checkout 模式：origin/main 必须显示被占用且禁选，origin/topic 可选
  const checkoutOptions = filterBranchOptions({ // 过滤检出模式候选
    mode: "checkout", // 检出模式
    query: "", // 空搜索
    defaultBranch: branchData.defaultBranch, // 默认分支
    localBranches: branchData.localBranches, // 本地列表
    remoteBranches: branchData.remoteBranches, // 远端列表
    occupiedByWorktrees: branchData.occupiedByWorktrees, // 占用表
  }); // 结束过滤
  const originMainOpt = checkoutOptions.find((item) => item.name === "origin/main"); // 查找 origin/main 选项
  const originTopicOpt = checkoutOptions.find((item) => item.name === "origin/topic"); // 查找 origin/topic 选项
  assert.equal(originMainOpt?.occupiedPath, "/tmp/wt-main"); // origin/main 展示本地 main 的占用路径
  assert.equal(originMainOpt?.disabled, true); // origin/main 在 checkout 模式下必须禁选
  assert.equal(originTopicOpt?.occupiedPath, null); // origin/topic 未被占用
  assert.equal(originTopicOpt?.disabled, false); // origin/topic 允许选中

  // 2. base 基准模式：严格保留原选择语义（不因 main 占用禁用 origin/main）
  const baseOptions = filterBranchOptions({ // 过滤基准模式候选
    mode: "base", // 基准模式
    query: "", // 空搜索
    defaultBranch: branchData.defaultBranch, // 默认分支
    localBranches: branchData.localBranches, // 本地列表
    remoteBranches: branchData.remoteBranches, // 远端列表
    occupiedByWorktrees: branchData.occupiedByWorktrees, // 占用表
  }); // 结束过滤
  const baseOriginMain = baseOptions.find((item) => item.name === "origin/main"); // 查找 base 模式 origin/main
  assert.equal(baseOriginMain?.disabled, false); // base 模式绝不禁用
  assert.equal(baseOriginMain?.occupiedPath, null); // base 模式保留原展示名语义

  // 3. 默认预选跳过 origin/main，精准选中 origin/topic，且表单校验直接 canSubmit=true
  const picked = pickDefaultCheckoutBranch({ // 计算默认检出分支
    defaultBranch: branchData.defaultBranch, // 默认分支
    localBranches: branchData.localBranches, // 本地列表
    remoteBranches: branchData.remoteBranches, // 远端列表
    occupiedByWorktrees: branchData.occupiedByWorktrees, // 占用表
  }); // 结束预选
  assert.equal(picked, "origin/topic"); // 必须跳过已占用的 origin/main 选中 origin/topic

  const singleRepo = makeRepoDraft({ projectId: "p-s", repoRoot: "/repos/s", displayName: "s" }); // 单仓
  const form = makeFormState({ // 构造带预选结果的检出表单
    selectedRepos: [singleRepo], // 单仓
    singleIsolationMode: "checkout-branch", // 检出模式
    checkoutBranch: picked, // 填入默认预选分支
  }); // 结束表单
  const val = validateCreateWorkspaceForm(form, { "/repos/s": { data: branchData, isLoading: false } }); // 校验表单
  assert.equal(val.canSubmit, true); // 打开表单即可直接提交不被阻断
}); // 结束 P1-2 回归测试

test("P1-4 回归: 等待响应期间离开创建向导（isActive=false）时三条创建/打开路径均不触发导航，未离开时正常导航 1 次", async () => { // 覆盖 CR P1-4 阻塞项
  const singleRepo = makeRepoDraft({ projectId: "p-s", repoRoot: "/repos/s", displayName: "s" }); // 单仓
  const repoB = makeRepoDraft({ projectId: "p-b", repoRoot: "/repos/b", displayName: "b" }); // 第二仓
  const branchStates: Record<string, BranchQueryEntry> = { // 均健康就绪的分支状态
    "/repos/s": { data: makeBranchList(), isLoading: false }, // 仓 s
    "/repos/b": { data: makeBranchList(), isLoading: false }, // 仓 b
  }; // 结束状态

  // 1. 路径 1（single-local）：延迟 openWorkspace 期间卸载离开 -> navigateToWorkspace 调用 0 次
  let active1 = true; // 模拟页面存活标志
  let resolveOpen!: (v: { readonly id: string }) => void; // 受控延迟 Promise
  const navCalls1: Array<{ workspaceId: string; serverId: string }> = []; // 导航计数
  const pendingLocal = executeCreateWorkspaceSubmission({ // 发起直开提交
    hostId: "host-local", // 主机 ID
    form: makeFormState({ selectedRepos: [singleRepo], singleIsolationMode: "local" }), // local 表单
    branchStates: {}, // local 不依赖分支
    deps: { // 注入延迟替身
      findProjectRefById: () => undefined, // 占位
      openWorkspace: () => new Promise((r) => { resolveOpen = r; }), // 挂起等待
      createSingleWorkspaceByRef: async () => ({ id: "unused" }), // 占位
      createSingleWorkspaceDirect: async () => ({ id: "unused" }), // 占位
      createMultiWorkspace: async () => { throw new Error("unused"); }, // 占位
      navigateToWorkspace: (t) => navCalls1.push(t), // 记录导航
      isActive: () => active1, // 存活守卫
    }, // 结束依赖
  }); // 结束发起
  active1 = false; // 模拟用户在响应到达前离开向导页
  resolveOpen({ id: "wks-late-local" }); // 迟到成功响应抵达
  const resLocal = await pendingLocal; // 等待完成
  assert.equal(resLocal.ok, true); // 工作区打开本身不撤销
  assert.equal(navCalls1.length, 0); // 已离开页面严禁触发导航

  // 2. 路径 2（single-worktree 1-repo 容器）：延迟 createMultiWorkspace 期间离开 -> 导航 0 次
  let active2 = true; // 存活标志
  let resolveSingle!: (v: CreateWorkspaceOutput) => void; // 改动原因：适配单仓 branch-off 走 createMultiWorkspace 返回 CreateWorkspaceOutput；业务背景：TC-MRS001-15；影响范围：P1-4 回归测试
  const navCalls2: Array<{ workspaceId: string; serverId: string }> = []; // 导航记录
  const pendingSingle = executeCreateWorkspaceSubmission({ // 发起单仓 1-repo 容器提交
    hostId: "host-local", // 主机 ID
    form: makeFormState({ selectedRepos: [singleRepo], singleIsolationMode: "branch-off" }), // branch-off 表单
    branchStates, // 分支就绪
    deps: { // 注入延迟替身
      findProjectRefById: () => undefined, // 占位
      openWorkspace: async () => ({ id: "unused" }), // 占位
      createSingleWorkspaceByRef: async () => ({ id: "unused" }), // 占位
      createSingleWorkspaceDirect: async () => ({ id: "unused" }), // 占位
      createMultiWorkspace: () => new Promise((r) => { resolveSingle = r; }), // 挂起等待 1-repo 容器响应
      navigateToWorkspace: (t) => navCalls2.push(t), // 记录导航
      isActive: () => active2, // 存活守卫
    }, // 结束依赖
  }); // 结束发起
  active2 = false; // 离开向导
  resolveSingle({ // 迟到响应抵达
    workspaceId: "wks-late-single",
    meta: { version: 1, kind: "multi-repo", slug: "ws-1130-a1b2", rootDir: "/tmp/ws-one", repos: [], reviewedHashes: {}, serviceAuditLog: [] },
  }); // 结束响应
  assert.equal((await pendingSingle).ok, true); // 成功返回
  assert.equal(navCalls2.length, 0); // 导航次数必须为 0

  // 3. 路径 3（multi）：离开时导航 0 次，未离开时正常导航 1 次
  let active3 = true; // 存活标志
  let resolveMulti!: (v: CreateWorkspaceOutput) => void; // 延迟句柄
  const navCalls3: Array<{ workspaceId: string; serverId: string }> = []; // 导航记录
  const pendingMulti = executeCreateWorkspaceSubmission({ // 发起多仓创建
    hostId: "host-local", // 主机 ID
    form: makeFormState({ selectedRepos: [singleRepo, repoB] }), // 双仓表单
    branchStates, // 分支就绪
    deps: { // 注入延迟替身
      findProjectRefById: () => undefined, // 占位
      openWorkspace: async () => ({ id: "unused" }), // 占位
      createSingleWorkspaceByRef: async () => ({ id: "unused" }), // 占位
      createSingleWorkspaceDirect: async () => ({ id: "unused" }), // 占位
      createMultiWorkspace: () => new Promise((r) => { resolveMulti = r; }), // 挂起等待
      navigateToWorkspace: (t) => navCalls3.push(t), // 记录导航
      isActive: () => active3, // 存活守卫
    }, // 结束依赖
  }); // 结束发起
  active3 = false; // 离开向导
  resolveMulti({ // 迟到响应抵达
    workspaceId: "wks-late-multi",
    // 改动原因：适配 MRS-001 MultiRepoMetaSchema 新增 serviceAuditLog 字段；业务背景：迟到响应不跳转单测夹具需满足最新类型契约；影响范围：create-workspace-flow.test.ts 单元测试
    meta: { version: 1, kind: "multi-repo", slug: "ws-1130-a1b2", rootDir: "/tmp/ws", repos: [], reviewedHashes: {}, serviceAuditLog: [] },
  }); // 结束响应
  assert.equal((await pendingMulti).ok, true); // 创建本身不撤销
  assert.equal(navCalls3.length, 0); // 已离开时严禁跳转

  // 对照：未离开时正常调用 1 次导航
  const navCallsActive: Array<{ workspaceId: string; serverId: string }> = []; // 活跃导航记录
  const activeRes = await executeCreateWorkspaceSubmission({ // 正常留在向导页完成创建
    hostId: "host-local", // 主机 ID
    form: makeFormState({ selectedRepos: [singleRepo], singleIsolationMode: "local" }), // local 表单
    branchStates: {}, // 无分支依赖
    deps: { // 注入活跃守卫
      findProjectRefById: () => undefined, // 占位
      openWorkspace: async () => ({ id: "wks-stay-local" }), // 立即完成
      createSingleWorkspaceByRef: async () => ({ id: "unused" }), // 占位
      createSingleWorkspaceDirect: async () => ({ id: "unused" }), // 占位
      createMultiWorkspace: async () => { throw new Error("unused"); }, // 占位
      navigateToWorkspace: (t) => navCallsActive.push(t), // 记录导航
      isActive: () => true, // 未离开页面
    }, // 结束依赖
  }); // 结束提交
  assert.equal(activeRes.ok, true); // 成功
  assert.deepEqual(navCallsActive, [{ workspaceId: "wks-stay-local", serverId: "host-local" }]); // 正常触发 1 次导航
}); // 结束 P1-4 回归测试

test("TC-MRW001-13 回归: resolveInitialSetIdParam 兼容 params.setId 与 URL query 兜底、忽略旧 mode，且模板同步到达后仅套用一次", () => { // 覆盖 QA Round 3 TC-13 根因
  // 1. 优先读取 params.setId；为空时安全兜底 URL locationSearch 并忽略旧 mode=single
  assert.equal(resolveInitialSetIdParam({ setId: "set-from-param", mode: "single" }, "?setId=set-from-url&mode=single"), "set-from-param"); // params.setId 优先
  assert.equal(resolveInitialSetIdParam({ mode: "single" }, "?setId=set-from-url&mode=single"), "set-from-url"); // 宿主未透传 params.setId 时从 URL query 兜底
  assert.equal(resolveInitialSetIdParam({}, "?mode=single"), null); // 仅含旧 mode=single 返回 null 不报错
  assert.equal(resolveInitialSetIdParam({}, ""), null); // 空查询返回 null

  // 2. 首次 settings 就绪但刚创建的模板尚未同步进 repositorySets 时不得提前锁死，同步到达后自动套用一次且后续取消不再强制覆盖
  let appliedParamSetId: string | null = null; // 模拟 appliedParamSetIdRef
  const targetSetId = resolveInitialSetIdParam({}, "?setId=set-dual-new&mode=single"); // 从 URL 解析目标模板 ID
  assert.equal(targetSetId, "set-dual-new"); // 解析成功

  const firstAttempt = resolvePendingParamSetToApply({ // 首次 settings 尚无目标模板
    targetSetId, // 目标 ID
    appliedParamSetId, // 尚未套用
    settingsReady: true, // settings 已就绪
    repositorySets: [{ id: "set-other", name: "旧模板" }], // 暂未包含新模板
  }); // 结束首次判定
  assert.equal(firstAttempt, null); // 未命中返回 null
  assert.equal(appliedParamSetId, null); // 关键：绝不提前锁死 appliedParamSetId

  const secondAttempt = resolvePendingParamSetToApply({ // 设置同步更新后包含目标模板
    targetSetId, // 目标 ID
    appliedParamSetId, // 仍未锁定
    settingsReady: true, // 就绪
    repositorySets: [{ id: "set-other", name: "旧模板" }, { id: "set-dual-new", name: "双仓模板" }], // 新模板已同步到达
  }); // 结束二次判定
  assert.equal(secondAttempt?.id, "set-dual-new"); // 自动命中目标模板
  appliedParamSetId = secondAttempt?.id ?? null; // 命中后锁定该 setId

  // 用户手动取消选中后，即使 settings / projectRefs 再次刷新也不得重复强制套用
  const thirdAttempt = resolvePendingParamSetToApply({ // 再次触发 effect
    targetSetId, // 同一目标 ID
    appliedParamSetId, // 已锁定 set-dual-new
    settingsReady: true, // 就绪
    repositorySets: [{ id: "set-other", name: "旧模板" }, { id: "set-dual-new", name: "双仓模板" }], // 列表仍包含该模板
  }); // 结束三次判定
  assert.equal(thirdAttempt, null); // 同一 setId 绝不重复强制覆盖用户取消
}); // 结束 TC-MRW001-13 URL 参数与延迟同步回归测试

test("TC-MRS001-15: 单仓 branch-off/checkout-branch 走 1-repo 容器、远端 origin/feat-x 拆解、保留名别名避让与 local 原生对照", async () => { // 改动原因：新增 MRS-001 1-repo 容器向导端到端单测；业务背景：验证 1-repo 创建契约、远端分支拆解及单仓 local 对照不变；影响范围：create-workspace-model.ts 与 repo-utils.ts
  const reservedNameRepo = makeRepoDraft({ // 构造目录名撞受管根文件 AGENTS.md 的单仓草稿
    projectId: "proj-agents", // 项目 ID
    repoRoot: "/repos/AGENTS.md", // 目录末级名命中保留文件名 AGENTS.md
    displayName: "AGENTS.md", // 展示名
  }); // 结束草稿
  const normalRepo = makeRepoDraft({ // 构造普通单仓草稿
    projectId: "proj-order", // 项目 ID
    repoRoot: "/repos/order-center", // 普通目录名
    displayName: "Order Center", // 展示名
  }); // 结束草稿
  const branchStates: Record<string, BranchQueryEntry> = { // 构造两仓分支快照
    "/repos/AGENTS.md": { // 保留名仓分支
      isLoading: false,
      data: makeBranchList({ defaultBranch: "main", localBranches: ["main"], remoteBranches: ["origin/main"] }),
    },
    "/repos/order-center": { // 普通仓分支（含远端跟踪分支 origin/feat-x）
      isLoading: false,
      data: makeBranchList({
        defaultBranch: "main",
        localBranches: ["main", "feat/local-a"],
        remoteBranches: ["origin/main", "origin/feat-x"],
        occupiedByWorktrees: { main: "/repos/order-center" },
      }),
    },
  }; // 结束分支状态表

  const multiCalls: CreateWorkspaceInput[] = []; // 收集 1-repo 容器创建入参
  const openCalls: string[] = []; // 收集 local 原生直开入参
  const baseDeps = { // 共享测试依赖（不提供旧单仓原生回调以验证完全解耦）
    openWorkspace: async (cwd: string) => { // 记录 local 打开路径
      openCalls.push(cwd); // 登记打开路径
      return { id: "wks-local-native" }; // 返回原生工作区 ID
    },
    createMultiWorkspace: async (input: CreateWorkspaceInput): Promise<CreateWorkspaceOutput> => { // 记录容器创建入参
      multiCalls.push(input); // 登记入参
      return { // 返回模拟容器
        workspaceId: `wks-container-${multiCalls.length}`, // 唯一 ID
        meta: { version: 1, kind: "multi-repo", slug: input.slug, rootDir: `/tmp/multi/${input.slug}`, repos: [], reviewedHashes: {}, serviceAuditLog: [] }, // 元数据
      }; // 结束返回
    },
    navigateToWorkspace: () => {}, // 改动原因：提供导航回调防止容器创建成功后回退 openWorkspace(rootDir) 干扰 local 对照断言；业务背景：TC-MRS001-15；影响范围：create-workspace-flow.test.ts
  }; // 结束共享依赖

  // 1) 单仓 branch-off：目录名为 AGENTS.md 时经 suggestUniqueAlias 自动避让为 agents.md-2 并走 createWorkspaceRpc
  const branchOffRes = await executeCreateWorkspaceSubmission({ // 执行单仓新建分支提交
    hostId: "host-local", // 主机 ID
    form: makeFormState({ // 构造单仓 branch-off 表单
      selectedRepos: [reservedNameRepo], // 仅 1 仓
      singleIsolationMode: "branch-off", // 新建分支模式
    }), // 结束表单
    branchStates, // 分支状态
    deps: baseDeps, // 注入依赖
  }); // 结束提交
  assert.equal(branchOffRes.ok, true); // 创建必须成功
  assert.equal(branchOffRes.kind, "single-worktree"); // 保持 single-worktree 路径标识
  assert.equal(multiCalls.length, 1); // 走 createWorkspaceRpc
  assert.equal(multiCalls[0]?.repos.length, 1); // 严格 1-repo 容器
  assert.equal(multiCalls[0]?.repos[0]?.alias, "agents.md-2"); // 避让保留根文件名 AGENTS.md
  assert.equal(multiCalls[0]?.repos[0]?.baseBranch, "main"); // 基准分支 main
  assert.equal(multiCalls[0]?.repos[0]?.branch, "feat/ws-1130-a1b2"); // 自动新分支

  // 2) 单仓 checkout-branch 选中远端跟踪分支 origin/feat-x -> 拆解为 baseBranch="origin/feat-x" + branch="feat-x"
  const remoteCheckoutRes = await executeCreateWorkspaceSubmission({ // 执行远端分支检出提交
    hostId: "host-local", // 主机 ID
    form: makeFormState({ // 构造单仓检出表单
      selectedRepos: [normalRepo], // 仅 1 仓
      singleIsolationMode: "checkout-branch", // 检出已有分支模式
      checkoutBranch: "origin/feat-x", // 远端跟踪分支（不在 localBranches 中）
    }), // 结束表单
    branchStates, // 分支状态
    deps: baseDeps, // 注入依赖
  }); // 结束提交
  assert.equal(remoteCheckoutRes.ok, true); // 提交成功
  assert.equal(multiCalls.length, 2); // 第二次调用 createWorkspaceRpc
  assert.deepEqual(multiCalls[1]?.repos, [ // 校验 1-repo 远端分支拆解结构
    {
      projectId: "proj-order", // 原项目 ID
      repoRoot: "/repos/order-center", // 原仓根
      alias: "order-center", // 优先取 basename(repoRoot) 生成合法别名
      baseBranch: "origin/feat-x", // 保留远端跟踪分支作为起点
      branch: "feat-x", // 本地短名由 resolveCheckoutBranchRefName 拆解
    },
  ]); // 结束拆解断言

  // 3) 单仓 checkout-branch 手动清空 slug 时表单校验阻断（createWorkspaceRpc 强依赖合法 slug）
  const invalidSlugValidation = validateCreateWorkspaceForm( // 校验空 slug
    makeFormState({
      selectedRepos: [normalRepo],
      singleIsolationMode: "checkout-branch",
      checkoutBranch: "origin/feat-x",
      slugEdited: true,
      slug: "   ",
    }),
    branchStates,
  ); // 结束校验
  assert.equal(invalidSlugValidation.canSubmit, false); // 空 slug 必须拦截

  // 4) 单仓 local 对照：仍直接走 openWorkspace 原生单仓，不触发 createWorkspaceRpc
  const localRes = await executeCreateWorkspaceSubmission({ // 执行本地直开提交
    hostId: "host-local", // 主机 ID
    form: makeFormState({ // 构造 local 表单
      selectedRepos: [normalRepo], // 仅 1 仓
      singleIsolationMode: "local", // 直接打开本地目录
    }), // 结束表单
    branchStates: {}, // 无需分支查询
    deps: baseDeps, // 注入依赖
  }); // 结束提交
  assert.equal(localRes.ok, true); // 直开成功
  assert.equal(localRes.kind, "single-local"); // 保持 single-local 标识
  assert.deepEqual(openCalls, ["/repos/order-center"]); // 精准走 openWorkspace
  assert.equal(multiCalls.length, 2); // 未额外调用 createWorkspaceRpc
}); // 结束 TC-MRS001-15 测试
