import {
  SafeAliasSchema, // 校验多仓子仓别名路径安全性
  SafeBranchNameSchema, // 校验 Git 分支名与 ref 合法性
  SafeSlugSchema, // 校验工作区目录 slug 合法性
  type BranchList, // 引入单仓分支与占用信息类型
  type CreateRepoSpec, // 引入多仓创建子仓入参类型
  type CreateWorkspaceInput, // 引入多仓创建 RPC 入参类型
  type CreateWorkspaceOutput, // 引入多仓创建 RPC 返回类型
} from "../../shared/schema"; // 从零宿主依赖共享 Schema 模块导入
import type { LastMultiRepoSelection, SingleRepoIsolationMode } from "../store/ui-store"; // 引入持久化单仓隔离模式与上次多仓组合记忆类型
import type { ProjectListItem } from "./add-project-model"; // 引入轻量项目描述符类型
import {
  basenameOfPath, // 改动原因：导入路径末级名提取函数；业务背景：1-repo 容器通过 suggestUniqueAlias(basename(repoRoot) || displayName, []) 推导默认别名（TC-MRS001-15）；影响范围：create-workspace-model.ts
  buildMultiRepoWorkspaceCreateInput, // 复用多仓创建标准入参构造函数
  buildSingleRepoWorkspaceCreateInput, // 保留单仓标准化入参类型以兼容历史可选回调签名
  deriveWorkspaceKind, // 复用单/多仓自动形态推导函数（CONTRACT-MRW001-04）
  isRetryableAutoSlugError, // 复用目录 EEXIST / 分支占用可重试错误判定函数
  resolveCheckoutBranchOccupiedPath, // P1-2：复用统一 checkout 占用路径判定函数，与 BranchPicker 保持一致
  resolveCheckoutBranchRefName, // 复用单仓检出模式远端分支前缀剥离函数（修复宿主 Unknown branch）
  resolveDefaultBranchName, // 复用默认分支名拼装函数（默认 feat/）
  resolveDefaultWorkspaceTitle, // 复用默认工作区标题生成函数
  resolveUniqueAutoSlug, // 复用严格 4 位后缀有限次避冲突 slug 解析函数
  resolveWorkspaceSlug, // 复用标题优先、纯中文/空串回退 autoSlug 函数
  suggestUniqueAlias, // 改动原因：导入避让保留根文件名的唯一别名建议函数；业务背景：单仓 1-repo 容器自动生成合法子仓别名（TC-MRS001-15）；影响范围：create-workspace-model.ts
  type WorkspaceDerivedKind, // 引入工作区形态联合类型
} from "./repo-utils"; // 从零 RN 依赖命名工具模块导入

/** MRW-001：自动生成 slug 遇目录 EEXIST 或并发分支占用时的最大自动换名重试次数（CONTRACT-MRW001-04）。 */
export const MAX_AUTO_SLUG_SUBMIT_RETRIES = 3; // 严格限定最多重试 3 次，耗尽立即停止并保留表单

/**
 * 向导中已勾选的单个本地 Git 仓库草稿项（泛型 `TProjectRef` 保持本模块零 RN/SDK 运行时依赖）。
 */
export interface SelectedRepoDraft<TProjectRef = unknown> { // 导出已选仓库草稿类型
  readonly projectRef?: TProjectRef; // 可选缓存的宿主 ProjectRef，缺失时在提交期回退 workspaces.create
  readonly projectId: string; // Paseo 项目唯一 ID
  readonly repoRoot: string; // 本地 Git 仓库根路径
  readonly displayName: string; // 仓库展示名
  readonly alias: string; // 多仓聚合模式使用的子仓目录别名（单仓模式不展示、不校验）
  readonly baseBranchOverride: string | null; // 用户覆写的基准分支，null 时回退仓库默认分支或 main
  readonly branchOverride: string | null; // 用户覆写的目标分支，null 时继承顶部统一分支
} // 结束 SelectedRepoDraft 定义

/**
 * 单个仓库 `listBranchesRpc` 的异步查询状态快照。
 */
export interface BranchQueryEntry { // 导出分支查询状态类型
  readonly data?: BranchList; // 已拉取到的默认分支、本地/远端分支与占用映射
  readonly isLoading: boolean; // 是否正在加载分支列表
  readonly errorMessage?: string; // 分支读取失败时的可读错误信息
} // 结束 BranchQueryEntry 定义

/**
 * `CreateWorkspaceScreen` 的完整受控表单状态快照，供校验、一键避冲突与提交流程复用与单测。
 */
export interface CreateWorkspaceFormState<TProjectRef = unknown> { // 导出向导完整表单状态模型
  readonly selectedRepos: readonly SelectedRepoDraft<TProjectRef>[]; // 当前勾选的仓库列表
  readonly selectedSetId?: string; // 套用 Repository Set 模板时的模板 ID（退出模板或手动改选后清空）
  readonly selectedSetName?: string; // 当前模板名称（用于默认标题推导）
  readonly singleIsolationMode: SingleRepoIsolationMode; // 单仓三选一隔离模式（持久化于 ui-store）
  readonly checkoutBranch: string; // 单仓 checkout-branch 模式当前选中的待检出分支
  readonly title: string; // 用户输入的工作区标题（可留空，自动命名）
  readonly autoSlug: string; // 当前会话生成的合法 4 位无冲突自动 slug（ws-MMDD-xxxx）
  readonly slug: string; // 目录 slug 输入框受控值（仅在 slugEdited=true 时生效）
  readonly slugEdited: boolean; // 用户是否手动编辑过目录 slug（决定是否允许自动换名重试）
  readonly unifiedBranch: string; // 统一目标分支输入框受控值（仅在 branchEdited=true 时生效）
  readonly branchEdited: boolean; // 用户是否手动编辑过目标分支（决定是否允许自动换名重试）
  readonly advancedExpanded: boolean; // 高级设置折叠区当前是否处于展开态
  readonly saveAsSet: boolean; // 多仓模式下创建后是否保存为新的 Repository Set
  readonly newSetName: string; // 新模板名称输入（留空回退最终标题）
  readonly partialTolerance?: boolean; // 可选单仓局部容错开关（仅显式为 true 时向后端附带 partialTolerance: true）
} // 结束 CreateWorkspaceFormState 定义

/**
 * 根据表单当前输入推导出的有效工作区形态、默认/最终标题、slug 与统一分支。
 */
export interface EffectiveFormValues { // 导出实时推导值结构
  readonly derivedKind: WorkspaceDerivedKind; // empty / single / multi
  readonly defaultTitle: string; // 留空时采用的自动标题
  readonly effectiveTitle: string; // 提交时最终使用的工作区标题
  readonly effectiveSlug: string; // 提交时最终使用的工作区目录 slug
  readonly effectiveUnifiedBranch: string; // 提交时最终使用的统一/单仓目标分支
  readonly canAutoRetrySlugAndBranch: boolean; // 本次多仓提交的 slug 与全仓分支是否均为自动生成
} // 结束 EffectiveFormValues 定义

/**
 * 表单校验与折叠冲突外露判定结果。
 */
export interface FormValidationResult { // 导出表单校验结果类型
  readonly canSubmit: boolean; // 主操作按钮是否允许点击
  readonly problem: string | null; // 首要阻断提示（null 表示校验通过）
  readonly hasBranchConflict: boolean; // 是否存在分支被现有 worktree 占用的冲突
  readonly hasHiddenAdvancedIssue: boolean; // 高级设置折叠态下是否存在隐藏冲突或高级字段校验错误
  readonly conflictingRepoRoots: readonly string[]; // 命中分支占用冲突的仓库根路径列表
} // 结束 FormValidationResult 定义

/**
 * 一键避冲突计算返回结果。
 */
export type AvoidConflictResult<TProjectRef = unknown> = // 定义避冲突结果联合类型
  | { readonly ok: true; readonly nextForm: CreateWorkspaceFormState<TProjectRef>; readonly generatedBranch: string } // 成功生成无冲突新分支并返回新表单
  | { readonly ok: false; readonly error: string }; // 有限次候选耗尽，返回明确中文提示

/**
 * 提交编排器可注入的外部副作用依赖（便于单测以纯替身覆盖全部 SDK 与 RPC 分支）。
 */
export interface CreateWorkspaceSubmissionDeps<TProjectRef = unknown> { // 导出提交编排依赖接口
  readonly findProjectRefById?: (projectId: string) => TProjectRef | undefined; // 改动原因：改为可选兼容字段；业务背景：单仓 branch-off/checkout-branch 统一走 createWorkspaceRpc 后不再依赖宿主 ProjectRef（TC-MRS001-15）；影响范围：CreateWorkspaceSubmissionDeps
  readonly openWorkspace: (cwd: string) => Promise<{ readonly id: string }>; // 单仓 local 直开或多仓导航兜底
  readonly createSingleWorkspaceByRef?: ( // 改动原因：改为可选兼容字段；业务背景：MRS-001 单仓 Worktree 统一走 1-repo 容器 RPC 不再走原生单仓创建；影响范围：CreateWorkspaceSubmissionDeps
    projectRef: TProjectRef, // 命中同步快照时的项目引用
    input: ReturnType<typeof buildSingleRepoWorkspaceCreateInput>, // 标准化单仓入参
  ) => Promise<{ readonly id: string }>; // 返回新建工作区句柄
  readonly createSingleWorkspaceDirect?: ( // 改动原因：改为可选兼容字段；业务背景：MRS-001 单仓 Worktree 统一走 1-repo 容器 RPC 不再走原生单仓创建；影响范围：CreateWorkspaceSubmissionDeps
    input: ReturnType<typeof buildSingleRepoWorkspaceCreateInput>, // 推送竞态缺失 projectRef 时的降级创建入参
  ) => Promise<{ readonly id: string }>; // 返回新建工作区句柄
  readonly createMultiWorkspace: (input: CreateWorkspaceInput) => Promise<CreateWorkspaceOutput>; // 1-repo 容器与多仓统一创建 RPC
  readonly saveRepositorySet?: (input: { // 可选保存仓库组回调（失败仅轻提示不阻断主流程）
    readonly name: string; // 模板名
    readonly repos: readonly CreateRepoSpec[]; // 仓库配置列表
  }) => Promise<boolean>; // 返回保存是否成功
  readonly navigateToWorkspace?: (target: { readonly workspaceId: string; readonly serverId: string }) => void; // 跳转目标工作区
  readonly isActive?: () => boolean; // P1-4：导航副作用前校验创建向导页面与本次提交是否仍处于存活激活态，离开后不再触发迟到跳转
} // 结束依赖接口定义

/**
 * 提交执行结果快照（绝不篡改原始表单输入，保证失败可原地重试）。
 */
export interface CreateWorkspaceSubmissionResult { // 导出提交结果类型
  readonly ok: boolean; // 提交是否成功
  readonly kind: "single-local" | "single-worktree" | "multi" | "invalid"; // 执行路径分类
  readonly workspaceId?: string; // 成功创建或复用的工作区 ID
  readonly finalTitle?: string; // 最终使用的工作区标题
  readonly finalSlug?: string; // 最终使用的目录 slug
  readonly finalUnifiedBranch?: string; // 最终使用的统一/目标分支
  readonly usedProjectRefFallback?: boolean; // 单仓是否命中 projectRef 未同步降级路径（TC-MRW001-04）
  readonly savedSetWarning?: string; // 保存 Repository Set 失败时的非致命警告文案
  readonly retryCount: number; // 自动换后缀实际重试次数（0..3）
  readonly error?: string; // 失败时的可读中文错误提示
} // 结束 CreateWorkspaceSubmissionResult 定义

/**
 * 按关键词实时过滤候选项目列表（大小写不敏感匹配 `displayName` 与 `rootPath`，AC-MRW001-01）。
 */
export function filterSelectableProjects<T extends ProjectListItem>( // 导出项目列表搜索过滤纯函数
  projects: readonly T[], // 候选项目列表
  query: string, // 搜索关键词
): T[] { // 返回命中关键词的项目子集
  const normalized = query.trim().toLowerCase(); // 规范化关键词以支持大小写不敏感匹配
  if (!normalized) { // 空关键词直接返回全集浅拷贝
    return [...projects]; // 保持不可变返回
  } // 结束空搜索分支
  return projects.filter( // 同时按展示名与仓库路径子串匹配
    (item) =>
      item.displayName.toLowerCase().includes(normalized) || // 匹配仓库展示名
      item.rootPath.toLowerCase().includes(normalized), // 匹配仓库本地路径
  ); // 结束过滤
} // 结束项目搜索过滤函数

/**
 * 汇总当前所有已选仓库的本地分支与被 worktree 占用的分支集合，供无冲突自动命名避让使用。
 */
export function collectTakenBranches<TProjectRef = unknown>( // 导出已占分支汇总纯函数
  selectedRepos: readonly SelectedRepoDraft<TProjectRef>[], // 当前已选仓库列表
  branchStates: Readonly<Record<string, BranchQueryEntry>>, // 各仓库分支查询状态表
): Set<string> { // 返回去重后的已存在/已占用分支集合
  const taken = new Set<string>(); // 初始化已占分支集合
  for (const repo of selectedRepos) { // 遍历每个已选仓库
    const data = branchStates[repo.repoRoot]?.data; // 读取该仓已加载的分支列表
    if (!data) continue; // 尚未加载完成时跳过
    for (const localBranch of data.localBranches) { // 收录全部既有本地分支防止 worktree add -b 撞名
      if (localBranch.trim()) taken.add(localBranch.trim()); // 写入非空本地分支
    } // 结束本地分支收录
    for (const occupiedBranch of Object.keys(data.occupiedByWorktrees)) { // 收录全部被 worktree 占用的分支
      if (occupiedBranch.trim()) taken.add(occupiedBranch.trim()); // 写入非空占用分支
    } // 结束占用分支收录
  } // 结束仓库遍历
  return taken; // 返回汇总集合
} // 结束已占分支汇总函数

/**
 * 实时计算工作区形态、自动标题、有效 slug、有效目标分支及是否允许自动换名重试。
 */
export function computeEffectiveFormValues<TProjectRef = unknown>( // 导出表单有效值推导纯函数
  form: CreateWorkspaceFormState<TProjectRef>, // 当前向导表单快照
): EffectiveFormValues { // 返回实时有效值
  const derivedKind = deriveWorkspaceKind(form.selectedRepos.length, form.selectedSetId); // 按选仓数与模板态自动推导形态
  const defaultTitle = resolveDefaultWorkspaceTitle({ // 按形态与单仓隔离模式计算人类可读默认标题
    kind: derivedKind, // 当前形态
    repoNames: form.selectedRepos.map((r) => r.displayName), // 已选仓库名列表
    isolationMode: form.singleIsolationMode, // 单仓隔离模式
    checkoutBranch: form.checkoutBranch, // 单仓检出分支名
    selectedSetName: form.selectedSetName, // 模板名称（若有）
  }); // 结束默认标题计算
  const effectiveTitle = form.title.trim() || defaultTitle; // 手填标题优先，留空自动使用默认标题
  const baseAutoSlug = // 未手改 slug 时：检出模式可参考所选分支，其余按标题优先/中文回退 autoSlug
    derivedKind === "single" && form.singleIsolationMode === "checkout-branch"
      ? resolveWorkspaceSlug(form.checkoutBranch, form.autoSlug) // 检出模式按分支名规整或回退 autoSlug
      : resolveWorkspaceSlug(form.title, form.autoSlug); // 新建 Worktree / 多仓按标题 ASCII 规整或回退 autoSlug
  const effectiveSlug = form.slugEdited ? form.slug.trim() : baseAutoSlug; // 手改 slug 优先，否则用推导值
  const effectiveUnifiedBranch = form.branchEdited // 手改统一分支优先，否则按 feat/<effectiveSlug> 拼装
    ? form.unifiedBranch.trim() // 保留用户手动填写的目标分支
    : resolveDefaultBranchName(effectiveSlug); // 自动生成 feat/<slug>
  const canAutoRetrySlugAndBranch = // 仅当 slug、统一分支及全部子仓目标分支均未手动改写时，允许自动换 4 位后缀重试
    !form.slugEdited && // 用户未手动编辑 slug
    !form.branchEdited && // 用户未手动编辑统一分支
    form.selectedRepos.every((repo) => repo.branchOverride === null); // 所有子仓均未手动覆写目标分支

  return { // 返回完整推导快照
    derivedKind, // 工作区形态
    defaultTitle, // 默认标题
    effectiveTitle, // 最终标题
    effectiveSlug, // 最终目录 slug
    effectiveUnifiedBranch, // 最终统一/单仓目标分支
    canAutoRetrySlugAndBranch, // 自动换名重试资格标记
  }; // 结束返回
} // 结束有效值推导函数

/**
 * 校验表单是否满足提交条件，并在高级设置折叠时准确识别隐藏的分支占用冲突或校验错误（RISK-MRW001-05）。
 */
export function validateCreateWorkspaceForm<TProjectRef = unknown>( // 导出表单校验纯函数
  form: CreateWorkspaceFormState<TProjectRef>, // 当前表单快照
  branchStates: Readonly<Record<string, BranchQueryEntry>>, // 各仓分支查询状态
): FormValidationResult { // 返回完整校验结果与折叠冲突标记
  const effective = computeEffectiveFormValues(form); // 计算当前形态与有效字段值

  if (effective.derivedKind === "empty" || form.selectedRepos.length === 0) { // 未选仓库：空态禁用提交
    return { // 返回空态校验结果
      canSubmit: false, // 禁用提交按钮
      problem: "请至少选择一个本地 Git 仓库", // 引导文案
      hasBranchConflict: false, // 无分支冲突
      hasHiddenAdvancedIssue: false, // 无隐藏高级问题
      conflictingRepoRoots: [], // 无冲突仓库
    }; // 结束返回
  } // 结束空态校验

  // 单仓「直接打开本地目录」模式：绝不依赖或等待 listBranchesRpc，立即可提交（TC-MRW001-05）
  if (effective.derivedKind === "single" && form.singleIsolationMode === "local") { // 本地直开模式快速放行
    const repo = form.selectedRepos[0]!; // 取唯一仓库
    if (!repo.repoRoot.trim()) { // 兜底防御空路径
      return {
        canSubmit: false,
        problem: "所选仓库路径无效，请重新选择",
        hasBranchConflict: false,
        hasHiddenAdvancedIssue: false,
        conflictingRepoRoots: [],
      };
    }
    return { // 零分支阻塞直接就绪
      canSubmit: true, // 主按钮立即可点击
      problem: null, // 无阻断问题
      hasBranchConflict: false, // 无分支冲突
      hasHiddenAdvancedIssue: false, // 无隐藏高级区
      conflictingRepoRoots: [], // 无冲突仓库
    }; // 结束 local 模式放行
  } // 结束 local 分支

  // 单仓「检出已有分支」模式：校验分支列表就绪、已选分支合法且未被占用，同时检查折叠高级区手填 slug
  if (effective.derivedKind === "single" && form.singleIsolationMode === "checkout-branch") { // 单仓检出分支校验
    const repo = form.selectedRepos[0]!; // 取唯一仓库
    const branchState = branchStates[repo.repoRoot]; // 读取分支加载状态
    if (!branchState || branchState.isLoading) { // 等待分支列表加载
      return {
        canSubmit: false,
        problem: `正在加载 ${repo.displayName} 的分支列表...`,
        hasBranchConflict: false,
        hasHiddenAdvancedIssue: false,
        conflictingRepoRoots: [],
      };
    }
    if (branchState.errorMessage) { // 分支读取失败阻断提交
      return {
        canSubmit: false,
        problem: `仓库 ${repo.displayName} 分支读取失败：${branchState.errorMessage}`,
        hasBranchConflict: false,
        hasHiddenAdvancedIssue: false,
        conflictingRepoRoots: [],
      };
    }
    const targetCheckout = form.checkoutBranch.trim(); // 裁剪选中分支名
    if (!targetCheckout) { // 全部被占用或未选中分支时提示
      return {
        canSubmit: false,
        problem: "请选择一个未被占用的本地或远端分支以检出",
        hasBranchConflict: false,
        hasHiddenAdvancedIssue: false,
        conflictingRepoRoots: [],
      };
    }
    if (!SafeBranchNameSchema.safeParse(targetCheckout).success) { // 校验分支名安全性
      return {
        canSubmit: false,
        problem: "所选检出分支名格式不合法",
        hasBranchConflict: false,
        hasHiddenAdvancedIssue: false,
        conflictingRepoRoots: [],
      };
    }
    const occupied = resolveCheckoutBranchOccupiedPath(targetCheckout, branchState.data); // P1-2：复用与 BranchPicker 一致的检出分支引用解析与占用路径判定
    if (occupied) { // 已被 worktree 占用时阻断提交
      return {
        canSubmit: false,
        problem: `分支 "${targetCheckout}" 已被现有 worktree 占用（${occupied}），请选择其他分支`,
        hasBranchConflict: true,
        hasHiddenAdvancedIssue: false, // BranchPicker 已在主区直接展示
        conflictingRepoRoots: [repo.repoRoot],
      };
    }
    if (!SafeSlugSchema.safeParse(effective.effectiveSlug).success) { // 改动原因：单仓 checkout-branch 统一走 createWorkspaceRpc 创建 1-repo 容器，必须强校验非空合法目录 slug；业务背景：避免用户手改清空或填非法 slug 穿透到服务端（TC-MRS001-15）；影响范围：validateCreateWorkspaceForm 单仓检出校验
      return { // 返回目录名非法阻断结果
        canSubmit: false, // 禁用提交
        problem: "工作区目录名 (slug) 格式不合法（仅允许字母/数字/._-）", // 明确中文提示
        hasBranchConflict: false, // 非分支冲突
        hasHiddenAdvancedIssue: !form.advancedExpanded, // 折叠态外露高级区错误
        conflictingRepoRoots: [], // 无冲突仓库
      }; // 结束拦截返回
    } // 结束 slug 校验
    const resolvedShortBranch = resolveCheckoutBranchRefName(targetCheckout, branchState.data); // 改动原因：提前校验远端分支剥离后的本地短分支名合法性；业务背景：确保拆解后的 branch 符合 SafeBranchNameSchema（TC-MRS001-15）；影响范围：validateCreateWorkspaceForm
    if (!SafeBranchNameSchema.safeParse(resolvedShortBranch).success) { // 校验拆解后本地短分支名
      return { // 返回短分支名非法阻断结果
        canSubmit: false, // 禁用提交
        problem: "所选检出分支解析后的本地分支名格式不合法", // 提示文案
        hasBranchConflict: false, // 非占用冲突
        hasHiddenAdvancedIssue: false, // 主区可见
        conflictingRepoRoots: [], // 无冲突仓库
      }; // 结束返回
    } // 结束短分支名校验
    return { // 单仓检出校验通过
      canSubmit: true,
      problem: null,
      hasBranchConflict: false,
      hasHiddenAdvancedIssue: false,
      conflictingRepoRoots: [],
    };
  } // 结束 single checkout-branch 校验

  // 单仓「新建 Worktree 分支」模式：不校验无用 alias，重点检查分支探测、目标/基准分支与折叠冲突外露
  if (effective.derivedKind === "single") { // 单仓 branch-off 校验
    const repo = form.selectedRepos[0]!; // 取唯一仓库
    const branchState = branchStates[repo.repoRoot]; // 读取分支探测状态
    if (!branchState || branchState.isLoading) { // 分支探测进行中暂禁用主按钮
      return {
        canSubmit: false,
        problem: `正在探测 ${repo.displayName} 的分支占用状态...`,
        hasBranchConflict: false,
        hasHiddenAdvancedIssue: false,
        conflictingRepoRoots: [],
      };
    }
    if (branchState.errorMessage) { // 分支探测失败阻断提交
      return {
        canSubmit: false,
        problem: `仓库 ${repo.displayName} 分支读取失败：${branchState.errorMessage}`,
        hasBranchConflict: false,
        hasHiddenAdvancedIssue: false,
        conflictingRepoRoots: [],
      };
    }
    if (!SafeSlugSchema.safeParse(effective.effectiveSlug).success) { // 校验工作区目录 slug
      return {
        canSubmit: false,
        problem: "工作区目录名 (slug) 格式不合法（仅允许字母/数字/._-）",
        hasBranchConflict: false,
        hasHiddenAdvancedIssue: !form.advancedExpanded, // 折叠态下外露提示
        conflictingRepoRoots: [],
      };
    }
    const baseBranch = (repo.baseBranchOverride ?? branchState.data?.defaultBranch ?? "main").trim(); // 解析基准分支
    if (!SafeBranchNameSchema.safeParse(baseBranch).success) { // 校验基准分支合法性
      return {
        canSubmit: false,
        problem: `基准分支 "${baseBranch}" 格式不合法`,
        hasBranchConflict: false,
        hasHiddenAdvancedIssue: !form.advancedExpanded, // 折叠态下外露提示
        conflictingRepoRoots: [],
      };
    }
    const targetBranch = (repo.branchOverride ?? effective.effectiveUnifiedBranch).trim(); // 单仓仅有一个目标分支源
    if (!SafeBranchNameSchema.safeParse(targetBranch).success) { // 校验目标分支合法性
      return {
        canSubmit: false,
        problem: `目标分支 "${targetBranch}" 格式不合法`,
        hasBranchConflict: false,
        hasHiddenAdvancedIssue: !form.advancedExpanded, // 折叠态下外露提示
        conflictingRepoRoots: [],
      };
    }
    const occupied = branchState.data?.occupiedByWorktrees[targetBranch]; // 检查目标分支是否被现有 worktree 占用
    if (occupied) { // 命中分支占用冲突：阻断提交并在折叠态触发外露告警与一键避冲突
      return {
        canSubmit: false,
        problem: `分支 "${targetBranch}" 已被现有 worktree 占用（${occupied}）`,
        hasBranchConflict: true, // 标记分支占用冲突
        hasHiddenAdvancedIssue: !form.advancedExpanded, // 折叠态外露醒目警告卡片（RISK-MRW001-05）
        conflictingRepoRoots: [repo.repoRoot], // 记录冲突仓库
      };
    }
    return { // 单仓 branch-off 校验通过
      canSubmit: true,
      problem: null,
      hasBranchConflict: false,
      hasHiddenAdvancedIssue: false,
      conflictingRepoRoots: [],
    };
  } // 结束单仓 branch-off 校验

  // 多仓聚合模式校验：标题可选（已自动推导），重点校验 slug、别名去重与逐仓分支占用（折叠时全部外露告警）
  if (!SafeSlugSchema.safeParse(effective.effectiveSlug).success) { // 校验聚合目录 slug
    return {
      canSubmit: false,
      problem: "工作区目录名 (slug) 格式不合法（仅允许字母/数字/._-）",
      hasBranchConflict: false,
      hasHiddenAdvancedIssue: !form.advancedExpanded, // 折叠态外露提示
      conflictingRepoRoots: [],
    };
  }

  // 检查多仓子仓别名重复（大小写不敏感）
  const aliasCounts = new Map<string, number>(); // 统计各别名出现频次
  for (const repo of form.selectedRepos) { // 累计所有仓库别名
    const key = repo.alias.trim().toLowerCase(); // 大小写不敏感键
    aliasCounts.set(key, (aliasCounts.get(key) ?? 0) + 1); // 频次加 1
  } // 结束统计
  const hasDuplicateAlias = Array.from(aliasCounts.values()).some((count) => count > 1); // 判定是否存在重复别名
  if (hasDuplicateAlias) { // 存在重复别名时阻断并在折叠态外露告警
    return {
      canSubmit: false,
      problem: "高级设置中存在重复的子仓目录别名，请展开修正",
      hasBranchConflict: false,
      hasHiddenAdvancedIssue: !form.advancedExpanded, // 折叠态外露提示
      conflictingRepoRoots: [],
    };
  }

  const conflictingRepoRoots: string[] = []; // 收集所有存在分支占用冲突的仓库路径
  let firstConflictProblem: string | null = null; // 记录首个分支冲突中文说明
  let firstLoadingProblem: string | null = null; // 记录首个加载中提示
  let firstErrorProblem: string | null = null; // 记录首个格式或分支读取错误
  let firstErrorIsAdvanced = false; // 标记首个非冲突错误是否位于高级设置内

  for (const repo of form.selectedRepos) { // 逐仓检查分支状态、别名与占用冲突
    const branchState = branchStates[repo.repoRoot]; // 读取该仓分支状态
    if (!branchState || branchState.isLoading) { // 分支尚未探测完成
      firstLoadingProblem ??= `正在探测 ${repo.displayName} 的分支占用状态...`; // 记录加载提示
      continue; // 继续检查其余仓库以便尽早暴露已知冲突
    }
    if (branchState.errorMessage) { // 分支读取失败
      firstErrorProblem ??= `仓库 ${repo.displayName} 分支读取失败：${branchState.errorMessage}`; // 记录错误
      continue; // 继续下一仓
    }
    if (!SafeAliasSchema.safeParse(repo.alias).success) { // 校验子仓别名合法性
      if (!firstErrorProblem) { // 仅记录首个错误
        firstErrorProblem = `仓库 ${repo.displayName} 的子仓别名不合法`;
        firstErrorIsAdvanced = true; // 别名位于高级设置内
      }
      continue;
    }
    const effectiveBase = (repo.baseBranchOverride ?? branchState.data?.defaultBranch ?? "main").trim(); // 解析基准分支
    if (!SafeBranchNameSchema.safeParse(effectiveBase).success) { // 校验基准分支合法性
      if (!firstErrorProblem) {
        firstErrorProblem = `仓库 ${repo.displayName} 的基准分支 "${effectiveBase}" 不合法`;
        firstErrorIsAdvanced = true; // 基准分支位于高级设置内
      }
      continue;
    }
    const effectiveBranch = (repo.branchOverride ?? effective.effectiveUnifiedBranch).trim(); // 解析该仓最终目标分支
    if (!SafeBranchNameSchema.safeParse(effectiveBranch).success) { // 校验目标分支合法性
      if (!firstErrorProblem) {
        firstErrorProblem = `仓库 ${repo.displayName} 的目标分支 "${effectiveBranch}" 不合法`;
        firstErrorIsAdvanced = true; // 目标分支位于高级设置内
      }
      continue;
    }
    const occupied = branchState.data?.occupiedByWorktrees[effectiveBranch]; // 检查目标分支是否被占用
    if (occupied) { // 命中占用冲突
      conflictingRepoRoots.push(repo.repoRoot); // 登记冲突仓库
      firstConflictProblem ??= `仓库 ${repo.displayName} 的分支 "${effectiveBranch}" 已被 worktree 占用（${occupied}）`; // 记录冲突详情
    }
  } // 结束逐仓校验

  if (conflictingRepoRoots.length > 0 && firstConflictProblem) { // 分支占用冲突优先外露，提供一键避冲突按钮
    return {
      canSubmit: false,
      problem: firstConflictProblem,
      hasBranchConflict: true, // 触发一键避冲突按钮
      hasHiddenAdvancedIssue: !form.advancedExpanded, // 折叠态外露告警卡片
      conflictingRepoRoots,
    };
  }
  if (firstErrorProblem) { // 存在读取失败或高级字段格式错误
    return {
      canSubmit: false,
      problem: firstErrorProblem,
      hasBranchConflict: false,
      hasHiddenAdvancedIssue: firstErrorIsAdvanced && !form.advancedExpanded, // 高级区格式错误折叠外露
      conflictingRepoRoots: [],
    };
  }
  if (firstLoadingProblem) { // 存在分支探测加载中
    return {
      canSubmit: false,
      problem: firstLoadingProblem,
      hasBranchConflict: false,
      hasHiddenAdvancedIssue: false,
      conflictingRepoRoots: [],
    };
  }

  return { // 全部多仓校验通过，立即可一键提交
    canSubmit: true,
    problem: null,
    hasBranchConflict: false,
    hasHiddenAdvancedIssue: false,
    conflictingRepoRoots: [],
  };
} // 结束表单校验函数

/**
 * MRW-001：「一键避冲突」纯状态计算器（TC-MRW001-15 / RISK-MRW001-05）：
 * - 单仓 `branch-off`：生成全新合法 4 位后缀 `ws-MMDD-<4位>` 并更新目标分支为 `feat/<slug>`；
 * - 多仓：若统一分支冲突则刷新统一分支与自动 slug；若仅单仓 `branchOverride` 冲突则仅替冲突子仓换新无冲突分支，保留其余仓库正常配置。
 */
export function avoidBranchConflicts<TProjectRef = unknown>( // 导出「一键避冲突」纯函数
  form: CreateWorkspaceFormState<TProjectRef>, // 当前冲突态表单快照
  branchStates: Readonly<Record<string, BranchQueryEntry>>, // 各仓分支状态
  options?: { readonly now?: Date; readonly nextSuffix?: () => string; readonly takenSlugs?: ReadonlySet<string> }, // 支持注入时钟与后缀序列便于单测
): AvoidConflictResult<TProjectRef> { // 返回避冲突后的新表单或耗尽错误
  const effective = computeEffectiveFormValues(form); // 计算当前有效形态与统一分支
  const takenBranches = collectTakenBranches(form.selectedRepos, branchStates); // 汇总全部既有与占用分支
  const takenSlugs = new Set<string>(options?.takenSlugs ?? []); // 复制已知冲突目录集合
  if (effective.effectiveSlug) { // 将当前冲突 slug 也纳入避让集合确保必然换新值
    takenSlugs.add(effective.effectiveSlug); // 避让旧 slug
  } // 结束旧 slug 登记

  // 判断是否为单仓 branch-off 或多仓统一分支本身存在占用冲突
  const unifiedBranchHasConflict = form.selectedRepos.some((repo) => { // 检查未覆写目标分支的仓库是否撞统一分支
    if (repo.branchOverride !== null && effective.derivedKind === "multi") return false; // 多仓已单独覆写的仓库单独处理
    const occupied = branchStates[repo.repoRoot]?.data?.occupiedByWorktrees; // 读取该仓占用映射
    const targetBranch = repo.branchOverride ?? effective.effectiveUnifiedBranch; // 计算实际目标分支
    return Boolean(occupied?.[targetBranch]); // 命中占用即为冲突
  }); // 结束统一分支冲突检测

  let nextForm = form; // 初始化待更新的表单副本
  let lastGeneratedBranch = ""; // 记录最新生成的无冲突分支名用于反馈提示

  if (effective.derivedKind === "single" || unifiedBranchHasConflict) { // 单仓或统一分支冲突：刷新自动 slug 与统一分支
    const resolved = resolveUniqueAutoSlug(takenBranches, { // 有限次生成合法 4 位无冲突 slug
      now: options?.now, // 透传时钟
      nextSuffix: options?.nextSuffix, // 透传后缀序列
      takenSlugs, // 透传已占 slug 集合
    }); // 结束生成
    if (!resolved.ok) { // 有限次耗尽则原样保留表单并提示
      return { ok: false, error: resolved.error }; // 返回耗尽错误
    }
    const freshBranch = resolveDefaultBranchName(resolved.slug); // 拼装 feat/<新slug>
    takenSlugs.add(resolved.slug); // 登记新 slug 防后续子仓覆写撞名
    takenBranches.add(freshBranch); // 登记新分支防撞名
    lastGeneratedBranch = freshBranch; // 记录生成分支
    nextForm = { // 构造解除冲突后的新表单快照
      ...nextForm, // 保留标题、选仓与基准分支等所有用户输入
      autoSlug: resolved.slug, // 更新自动 slug
      slug: nextForm.slugEdited ? nextForm.slug : resolved.slug, // 未手改 slug 时同步更新
      unifiedBranch: freshBranch, // 更新目标分支为全新无冲突分支
      branchEdited: true, // P1-1：锁定避冲突显式选中的新分支，防止 ASCII 标题（如 Billing）或手填 slug 重新推导出原冲突分支
      selectedRepos: nextForm.selectedRepos.map((repo) => { // 单仓清除残留 branchOverride，多仓保持非冲突覆写
        if (effective.derivedKind === "single") {
          return { ...repo, branchOverride: null }; // 单仓仅保留单一目标分支源
        }
        return repo; // 多仓覆写由下方精确检查
      }),
    }; // 结束新表单构造
  } // 结束统一分支避冲突

  // 多仓场景：额外检查每个显式设置了 branchOverride 且仍命中占用的子仓，逐一替换为新无冲突分支
  if (effective.derivedKind === "multi") { // 处理多仓单仓覆写冲突
    const updatedRepos: SelectedRepoDraft<TProjectRef>[] = []; // 收集更新后的仓库列表
    for (const repo of nextForm.selectedRepos) { // 遍历全部子仓
      const occupied = branchStates[repo.repoRoot]?.data?.occupiedByWorktrees; // 读取该仓占用映射
      if (repo.branchOverride !== null && occupied?.[repo.branchOverride.trim()]) { // 该子仓覆写分支被占用
        const resolved = resolveUniqueAutoSlug(takenBranches, { // 为冲突子仓生成独立无冲突 4 位后缀分支
          now: options?.now, // 透传时钟
          nextSuffix: options?.nextSuffix, // 透传后缀序列
          takenSlugs, // 避让已用 slug
        }); // 结束生成
        if (!resolved.ok) { // 耗尽返回错误
          return { ok: false, error: resolved.error }; // 保留原表单并报错
        }
        const freshBranch = resolveDefaultBranchName(resolved.slug); // 生成新分支名
        takenSlugs.add(resolved.slug); // 登记防重
        takenBranches.add(freshBranch); // 登记防重
        lastGeneratedBranch = freshBranch; // 记录结果分支
        updatedRepos.push({ ...repo, branchOverride: freshBranch }); // 仅更新该冲突子仓的覆写分支
      } else { // 非冲突子仓保持原配置不变
        updatedRepos.push(repo); // 原样保留
      } // 结束单仓判断
    } // 结束遍历
    nextForm = { ...nextForm, selectedRepos: updatedRepos }; // 写回更新后的子仓列表
  } // 结束多仓单仓覆写处理

  return { // 返回避冲突后的完整表单
    ok: true, // 成功解除冲突
    nextForm, // 新表单状态
    generatedBranch: lastGeneratedBranch || resolveDefaultBranchName(nextForm.autoSlug), // 返回新分支供 toast 提示
  }; // 结束返回
} // 结束一键避冲突函数

/**
 * MRW-001：统一执行工作区创建/打开提交流程（供 `CreateWorkspaceScreen` 与单测共享同一核心路径）：
 * 1) 单仓 `local`：跳过全部分支检查，直调 `openWorkspace(repoRoot)` + 跳转（TC-MRW001-05）；
 * 2) 单仓 `branch-off`/`checkout-branch`：统一走 `createWorkspaceRpc` 创建 1-repo 容器（支持后续无缝新增服务，含远端跟踪分支拆解及自动换后缀避冲突重试，TC-MRS001-15）； // 改动原因：同步更新 P2-01 过时注释；业务背景：单仓 worktree 路径已由旧 projectRef.createWorkspace 迁移为 createWorkspaceRpc 1-repo 容器；影响范围：create-workspace-model.ts 注释文档
 * 3) 多仓：仅当 slug 与分支均为自动生成且遇目录 EEXIST / 分支占用时，最多自动换合法 4 位后缀重试 3 次，耗尽则停止并保留全部输入（TC-MRW001-01/15/24）。
 */
export async function executeCreateWorkspaceSubmission<TProjectRef = unknown>(params: { // 导出统一提交编排函数
  readonly hostId: string; // 目标主机 ID
  readonly form: CreateWorkspaceFormState<TProjectRef>; // 当前表单快照（只读，绝不原地修改）
  readonly branchStates: Readonly<Record<string, BranchQueryEntry>>; // 当前各仓分支查询状态
  readonly deps: CreateWorkspaceSubmissionDeps<TProjectRef>; // 注入的 SDK / RPC 副作用依赖
  readonly retryOptions?: {
    readonly now?: Date;
    readonly nextSuffix?: () => string;
    readonly maxRetries?: number;
    readonly partialTolerance?: boolean;
  }; // 可选自动重试与局部容错参数
}): Promise<CreateWorkspaceSubmissionResult> { // 返回结构化提交结果
  const { hostId, form, branchStates, deps, retryOptions } = params; // 解构参数
  const validation = validateCreateWorkspaceForm(form, branchStates); // 提交前统一校验表单准入
  if (!validation.canSubmit) { // 校验未通过时直接拦截不发 RPC
    return { // 返回阻断结果
      ok: false, // 提交未通过
      kind: "invalid", // 校验拦截
      retryCount: 0, // 未重试
      error: validation.problem ?? "表单校验未通过，请检查配置后重试", // 返回具体原因
    }; // 结束拦截返回
  } // 结束前置校验

  const effective = computeEffectiveFormValues(form); // 计算有效形态、标题、slug 与分支
  const canNavigate = (): boolean => (deps.isActive ? deps.isActive() : true); // P1-4：在执行任何导航副作用前核对向导页面仍存活且提交未过期

  // 路径 1：单仓直接打开本地目录（零分支查询阻塞、零 worktree 创建，TC-MRW001-05）
  if (effective.derivedKind === "single" && form.singleIsolationMode === "local") { // 命中本地直开路径
    const singleRepo = form.selectedRepos[0]!; // 取唯一仓库
    try { // 调用 workspaces.open 并导航
      const opened = await deps.openWorkspace(singleRepo.repoRoot); // 复用或打开本地目录工作区
      if (canNavigate()) { // P1-4：仅在用户仍停留当前向导页时触发跳转，已离开则静默保留已打开工作区不跳回
        deps.navigateToWorkspace?.({ workspaceId: opened.id, serverId: hostId }); // 立即跳转至目标工作区
      } // 结束存活导航守卫
      return { // 返回直开成功结果
        ok: true, // 成功
        kind: "single-local", // 路径标识
        workspaceId: opened.id, // 工作区 ID
        finalTitle: effective.effectiveTitle, // 展示标题
        retryCount: 0, // 无重试
      }; // 结束成功返回
    } catch (err) { // 打开失败保留原表单允许原地重试
      return { // 返回失败结果
        ok: false, // 失败
        kind: "single-local", // 路径标识
        retryCount: 0, // 无重试
        error: err instanceof Error ? err.message : String(err ?? "打开本地工作区失败"), // 提取错误消息
      }; // 结束失败返回
    } // 结束异常捕获
  } // 结束单仓 local 路径

  // 路径 2：单仓 Worktree（branch-off 或 checkout-branch）统一走 createWorkspaceRpc 创建 1-repo 容器（TC-MRS001-15）
  if (effective.derivedKind === "single") { // 改动原因：单仓 branch-off 与 checkout-branch 统一创建 1-repo 容器以支持后续无缝新增服务；业务背景：MRS-001 消除新建单仓工作区后再升级迁移的割裂；影响范围：executeCreateWorkspaceSubmission 路径 2
    const singleRepo = form.selectedRepos[0]!; // 取唯一仓库
    const branchState = branchStates[singleRepo.repoRoot]; // 读取已加载的分支信息
    const singleAlias = suggestUniqueAlias( // 改动原因：按 basename(repoRoot) || displayName 推导 1-repo 唯一别名并避让保留根文件名；业务背景：保留 MRW-001 单仓极简表单不暴露别名输入框（TC-MRS001-15）；影响范围：1-repo 容器创建
      basenameOfPath(singleRepo.repoRoot) || singleRepo.displayName, // 优先仓目录末级名，空时回退展示名
      [], // 单仓初始无兄弟别名冲突，仅避让 RESERVED_ROOT_FILENAMES
    ); // 结束别名推导
    const isCheckoutMode = form.singleIsolationMode === "checkout-branch"; // 区分检出已有分支与新建分支模式
    const maxRetries = Math.max(0, retryOptions?.maxRetries ?? MAX_AUTO_SLUG_SUBMIT_RETRIES); // 沿用最多 3 次自动换后缀上限
    const takenBranches = collectTakenBranches(form.selectedRepos, branchStates); // 收集已占/既有分支用于 branch-off 自动重试避让
    const takenSlugs = new Set<string>(); // 记录本轮已撞名的容器目录 slug
    let currentSlug = effective.effectiveSlug; // 当前待提交容器目录 slug
    let currentUnifiedBranch = effective.effectiveUnifiedBranch; // 当前待提交新分支（仅 branch-off 使用）
    let retryCount = 0; // 已执行自动重试次数

    const resolveSingleRepoSpec = (branchForAuto: string): CreateRepoSpec => { // 改动原因：按隔离模式构造 1-repo 容器子仓入参，并在 checkout-branch 远端跟踪分支时拆解 baseBranch + 本地短 branch；业务背景：TC-MRS001-15；影响范围：1-repo 容器创建
      if (isCheckoutMode) { // 检出已有分支模式
        const rawCheckoutBranch = form.checkoutBranch.trim(); // 用户选中的原始分支展示名
        const localBranchSet = new Set( // 构造本地分支查找集以精确区分带斜杠本地分支与远端跟踪分支
          (branchState?.data?.localBranches ?? []).map((b) => b.trim()).filter(Boolean),
        ); // 结束本地分支集合
        const resolvedShortBranch = resolveCheckoutBranchRefName(rawCheckoutBranch, branchState?.data); // 沿用既有纯函数剥离远端 <remote>/ 前缀
        const isRemoteTracking = !localBranchSet.has(rawCheckoutBranch) && resolvedShortBranch !== rawCheckoutBranch; // 不在 localBranches 且剥离后产生本地短名即判定为远端跟踪分支
        const baseBranch = isRemoteTracking // 远端跟踪分支以原始 origin/<name> 作为起点，本地分支沿用仓库默认分支作为 Diff 对比基准
          ? rawCheckoutBranch // 例如 origin/feat-x
          : (singleRepo.baseBranchOverride ?? branchState?.data?.defaultBranch ?? "main").trim(); // 本地分支默认基准
        return { // 返回 checkout-branch 1-repo 子仓入参
          projectId: singleRepo.projectId, // 项目 ID
          repoRoot: singleRepo.repoRoot, // 仓根路径
          alias: singleAlias, // 自动避让保留名的子仓别名
          baseBranch, // 远端跟踪分支或默认基准分支
          branch: resolvedShortBranch, // 拆解后的本地短分支名（本地带斜杠分支原样保留）
        }; // 结束 checkout-branch 子仓入参
      } // 结束 checkout-branch 分支
      return { // 新建 Worktree 分支模式（branch-off）
        projectId: singleRepo.projectId, // 项目 ID
        repoRoot: singleRepo.repoRoot, // 仓根路径
        alias: singleAlias, // 自动避让保留名的子仓别名
        baseBranch: (singleRepo.baseBranchOverride ?? branchState?.data?.defaultBranch ?? "main").trim(), // 新建分支基准起点
        branch: (singleRepo.branchOverride ?? branchForAuto).trim(), // 目标新分支名
      }; // 结束 branch-off 子仓入参
    }; // 结束单子仓入参构造

    while (true) { // 初次尝试 + 有限次自动换后缀重试循环
      const repoSpec = resolveSingleRepoSpec(currentUnifiedBranch); // 构造本轮 1-repo 子仓入参
      try { // 统一调用 createWorkspaceRpc 创建 1-repo 容器
        const result = await deps.createMultiWorkspace( // 复用多仓创建 RPC 构造 1-repo 容器
          buildMultiRepoWorkspaceCreateInput({ // 构造标准 CreateWorkspaceInput
            title: effective.effectiveTitle, // 沿用自动或手填标题
            slug: currentSlug, // 本轮容器目录 slug
            repos: [repoSpec], // 严格 1-repo 容器成员清单
          }), // 结束入参构造
        ); // 结束 RPC 调用
        if (canNavigate()) { // P1-4：await 恢复后确认向导仍存活再触发导航，阻断离开后的迟到跳转
          if (deps.navigateToWorkspace) { // 优先走宿主导航进入新容器工作区
            deps.navigateToWorkspace({ workspaceId: result.workspaceId, serverId: hostId }); // 立即跳转
          } else { // 导航回调缺失时兜底打开聚合根目录
            await deps.openWorkspace(result.meta.rootDir).catch(() => {}); // 兜底直开
          } // 结束导航分支
        } // 结束存活导航守卫
        return { // 返回 1-repo 容器创建成功结果
          ok: true, // 成功
          kind: "single-worktree", // 保持单仓 Worktree 路径标识兼容上层提示
          workspaceId: result.workspaceId, // 新建 1-repo 容器工作区 ID
          finalTitle: effective.effectiveTitle, // 最终标题
          finalSlug: currentSlug, // 最终落盘目录 slug
          finalUnifiedBranch: repoSpec.branch, // 记录实际检出或新建的本地分支名
          retryCount, // 实际自动重试次数
        }; // 结束成功返回
      } catch (err) { // 捕获容器创建异常：按模式决定是否执行有限次自动换后缀重试
        const message = err instanceof Error ? err.message : String(err ?? "创建工作区失败"); // 提取错误文案
        const canRetryCheckoutSlug = // checkout-branch 仅在未手改 slug 且命中目录 [SLUG_CONFLICT] 时允许换目录重试（绝不改动用户所选检出分支）
          isCheckoutMode && !form.slugEdited && isRetryableAutoSlugError(err) && message.includes("[SLUG_CONFLICT]");
        const canRetryBranchOff = // branch-off 在 slug 与分支均自动生成且命中可重试冲突时自动换 4 位后缀重试
          !isCheckoutMode && effective.canAutoRetrySlugAndBranch && isRetryableAutoSlugError(err);
        if (canRetryCheckoutSlug || canRetryBranchOff) { // 命中自动换名重试条件
          if (retryCount >= maxRetries) { // 耗尽全部 3 次自动重试后停止并保留表单
            return { // 返回耗尽错误
              ok: false, // 失败
              kind: "single-worktree", // 路径标识
              retryCount, // 已达重试上限
              error: `已自动更换 ${maxRetries} 次后缀仍存在目录或分支冲突，请展开高级设置手动指定分支或目录名（${message}）`, // 中文引导
            }; // 结束耗尽返回
          } // 结束耗尽检查
          takenSlugs.add(currentSlug); // 将冲突目录 slug 加入避让集合
          if (!isCheckoutMode) { // branch-off 同步避让冲突分支
            takenBranches.add(currentUnifiedBranch); // 记录冲突分支
          } // 结束分支避让记录
          const nextCandidate = resolveUniqueAutoSlug(takenBranches, { // 生成严格 4 位新后缀候选
            now: retryOptions?.now, // 透传时钟
            nextSuffix: retryOptions?.nextSuffix, // 透传后缀生成器
            takenSlugs, // 传入累积冲突目录集合
          }); // 结束候选解析
          if (!nextCandidate.ok) { // 候选空间耗尽立即返回
            return { // 返回候选耗尽错误
              ok: false, // 失败
              kind: "single-worktree", // 路径标识
              retryCount, // 当前重试次数
              error: nextCandidate.error, // 透传中文提示
            }; // 结束返回
          } // 结束候选检查
          retryCount += 1; // 递增重试计数
          currentSlug = nextCandidate.slug; // 切换新目录 slug
          if (!isCheckoutMode) { // 仅 branch-off 同步更新自动分支名
            currentUnifiedBranch = resolveDefaultBranchName(nextCandidate.slug); // 更新 feat/<slug>
          } // 结束分支同步
          continue; // 发起下一轮重试
        } // 结束自动重试分支
        return { // 不可重试或非冲突异常：保留用户输入并原样透出错误
          ok: false, // 失败
          kind: "single-worktree", // 路径标识
          retryCount, // 重试次数
          error: message, // 错误文案
        }; // 结束失败返回
      } // 结束异常捕获
    } // 结束重试循环
  } // 结束单仓 1-repo 容器创建路径

  // 路径 3：多仓聚合模式（支持自动生成 slug/分支遇目录 EEXIST 或分支占用最多重试 3 次，TC-MRW001-01/15）
  const maxRetries = Math.max(0, retryOptions?.maxRetries ?? MAX_AUTO_SLUG_SUBMIT_RETRIES); // 默认上限 3 次
  const takenBranches = collectTakenBranches(form.selectedRepos, branchStates); // 初始已占分支集合
  const takenSlugs = new Set<string>(); // 记录本次提交已撞名的聚合目录 slug
  let currentSlug = effective.effectiveSlug; // 当前待提交目录 slug
  let currentUnifiedBranch = effective.effectiveUnifiedBranch; // 当前待提交统一分支
  let retryCount = 0; // 已执行自动重试次数

  const buildMultiReposPayload = (branchForAuto: string): CreateRepoSpec[] => // 按当前统一分支构造各子仓入参列表
    form.selectedRepos.map((repo) => { // 逐仓拼装 CreateRepoSpec
      const branchState = branchStates[repo.repoRoot]; // 读取分支快照
      const baseBranch = (repo.baseBranchOverride ?? branchState?.data?.defaultBranch ?? "main").trim(); // 解析基准分支
      const branch = (repo.branchOverride ?? branchForAuto).trim(); // 覆写分支优先，否则沿用当前统一分支
      return { // 返回单仓提交对象
        projectId: repo.projectId, // 项目 ID
        repoRoot: repo.repoRoot, // 仓根路径
        alias: repo.alias.trim(), // 子仓别名
        baseBranch, // 基准分支
        branch, // 目标分支
      }; // 结束单仓对象
    }); // 结束子仓入参构建

  while (true) { // 初次尝试 + 最多 maxRetries 次自动换 4 位后缀重试循环
    const reposPayload = buildMultiReposPayload(currentUnifiedBranch); // 构造本轮提交子仓清单
    const usePartialTolerance =
      (form.partialTolerance === true || retryOptions?.partialTolerance === true) && reposPayload.length >= 2;
    try { // 发起 createWorkspaceRpc
      const result = await deps.createMultiWorkspace(
        buildMultiRepoWorkspaceCreateInput({ // 构造标准化多仓 RPC 入参
          title: effective.effectiveTitle, // 标题（可由自动命名推导）
          slug: currentSlug, // 本轮目录 slug
          selectedSetId: form.selectedSetId, // 保留套用模板 setId（含 1 仓模板）
          repos: reposPayload, // 子仓配置列表
          ...(usePartialTolerance ? { partialTolerance: true } : {}), // 仅调用方显式开启时附带 partialTolerance: true，保持事务默认路径
        }),
      ); // 结束 RPC 调用

      // 若用户勾选了创建后保存为新 Repository Set，则追加保存（失败仅轻提示警告，不阻断工作区跳转）
      let savedSetWarning: string | undefined; // 非致命保存模板警告
      if (form.saveAsSet && deps.saveRepositorySet) { // 仅多仓创建成功后执行模板保存
        try { // 保护模板保存不影响主流程跳转
          const saved = await deps.saveRepositorySet({ // 调用宿主设置保存回调
            name: (form.newSetName.trim() || effective.effectiveTitle).slice(0, 80), // 模板名回退最终标题
            repos: reposPayload, // 保存各仓绑定与基准分支
          }); // 结束保存
          if (!saved) { // 返回 false 时记录非致命警告
            savedSetWarning = "工作区已创建，但保存为 Repository Set 失败"; // 提示文案
          } // 结束失败判断
        } catch { // 保存模板抛错同样降级为非致命警告
          savedSetWarning = "工作区已创建，但保存为 Repository Set 失败"; // 提示文案
        } // 结束保护
      } // 结束模板保存逻辑

      if (canNavigate()) { // P1-4：多仓创建/模板保存完成后同样在导航前校验页面存活态，避免卸载后迟到跳转
        if (deps.navigateToWorkspace) { // 优先走宿主导航打开新工作区
          deps.navigateToWorkspace({ workspaceId: result.workspaceId, serverId: hostId }); // 导航跳转
        } else { // 导航不可用时兜底直接打开聚合目录
          await deps.openWorkspace(result.meta.rootDir).catch(() => {}); // 兜底打开
        } // 结束导航分支
      } // 结束存活导航守卫

      return { // 返回多仓创建成功结果
        ok: true, // 成功
        kind: "multi", // 路径标识
        workspaceId: result.workspaceId, // 工作区 ID
        finalTitle: effective.effectiveTitle, // 最终标题
        finalSlug: currentSlug, // 最终落盘目录 slug
        finalUnifiedBranch: currentUnifiedBranch, // 最终统一分支
        savedSetWarning, // 可选模板保存警告
        retryCount, // 实际重试次数
      }; // 结束成功返回
    } catch (err) { // 捕获多仓创建异常：仅对自动生成值 + 可重试目录/分支冲突执行有限次换名重试
      const message = err instanceof Error ? err.message : String(err ?? "创建工作区失败"); // 提取异常文案
      if (effective.canAutoRetrySlugAndBranch && isRetryableAutoSlugError(err)) { // 命中自动换名重试条件
        if (retryCount >= maxRetries) { // 已耗尽全部 3 次自动重试：停止重试、保留全部表单输入并报错
          return { // 返回重试耗尽错误
            ok: false, // 失败
            kind: "multi", // 路径标识
            retryCount, // 已达最大重试次数 3
            error: `已自动更换 ${maxRetries} 次后缀仍存在目录或分支冲突，请展开高级设置手动指定分支或目录名（${message}）`, // 明确中文引导
          }; // 结束耗尽返回
        } // 结束耗尽检查

        takenSlugs.add(currentSlug); // 将刚冲突的目录 slug 加入避让集合
        takenBranches.add(currentUnifiedBranch); // 将刚冲突的分支加入避让集合
        const nextCandidate = resolveUniqueAutoSlug(takenBranches, { // 生成严格 4 位新后缀候选
          now: retryOptions?.now, // 透传时钟
          nextSuffix: retryOptions?.nextSuffix, // 透传后缀序列
          takenSlugs, // 传入累积冲突目录集合
        }); // 结束候选解析
        if (!nextCandidate.ok) { // 候选空间耗尽同样立即停止并保留表单
          return { // 返回候选耗尽错误
            ok: false, // 失败
            kind: "multi", // 路径标识
            retryCount, // 当前重试次数
            error: nextCandidate.error, // 透传明确中文指引
          }; // 结束候选耗尽返回
        } // 结束候选检查

        retryCount += 1; // 递增自动重试计数
        currentSlug = nextCandidate.slug; // 切换新合法 4 位目录 slug
        currentUnifiedBranch = resolveDefaultBranchName(nextCandidate.slug); // 同步切换新统一分支
        continue; // 进入下一轮自动重试
      } // 结束自动重试分支

      // 手动编辑值或非冲突异常：绝不静默换名重试，原样保留表单并返回错误（TC-MRW001-01/15/24）
      return { // 返回直接失败结果
        ok: false, // 失败
        kind: "multi", // 路径标识
        retryCount, // 重试次数为 0
        error: message, // 透出原始失败文案
      }; // 结束失败返回
    } // 结束异常捕获
  } // 结束重试循环
} // 结束统一提交编排函数

/**
 * TC-MRW001-13：解析向导初始预选模板 `setId` 参数（优先读取宿主透传 `params.setId`，缺失时安全兜底浏览器 `location.search`，静默忽略旧 `mode` 参数）。
 * 业务背景：Paseo Web 宿主经完整 URL（如 `?setId=<id>&mode=single`）直达插件表面时，可能未将 URL query 注入 `props.params.setId`。
 * 影响范围：`CreateWorkspaceScreen.tsx` URL 模板自动预选与 `tests/create-workspace-flow.test.ts`。
 */
export function resolveInitialSetIdParam( // 导出 URL / 路由参数 setId 安全解析纯函数
  params?: Readonly<Record<string, unknown>> | null, // 宿主路由传入的 params 对象
  locationSearch?: string | null, // 可选显式传入的 URL query 串（单测可注入，缺省在浏览器自动读取 window.location.search）
): string | null { // 返回非空目标 setId 或 null
  const fromParams = typeof params?.setId === "string" ? params.setId.trim() : ""; // 优先读取宿主透传的 params.setId
  if (fromParams) { // 命中非空路由参数直接返回
    return fromParams; // 返回宿主 params.setId
  } // 结束宿主参数优先分支
  const rawSearch = // 缺失 params.setId 时按注入值或浏览器 window.location.search 安全兜底
    locationSearch !== undefined
      ? (locationSearch ?? "") // 显式传入（含单测）优先使用
      : typeof globalThis !== "undefined" && // Node/SSR 环境下安全判断全局对象
          "window" in globalThis && // 确认存在浏览器 window
          typeof (globalThis as { window?: { location?: { search?: unknown } } }).window?.location?.search === "string"
        ? ((globalThis as { window?: { location?: { search?: string } } }).window?.location?.search ?? "") // 读取浏览器 URL 查询串
        : ""; // 非浏览器环境返回空串
  if (!rawSearch.trim()) { // 无查询参数时直接返回 null
    return null; // 未指定模板
  } // 结束空查询判断
  try { // 解析 URLSearchParams 并忽略 mode 等历史无关参数
    const fromSearch = new URLSearchParams(rawSearch).get("setId")?.trim() ?? ""; // 仅提取非空 setId
    return fromSearch || null; // 返回解析出的 setId 或 null
  } catch { // 畸形查询串安全兜底返回 null 不抛错
    return null; // 容错返回
  } // 结束查询解析
} // 结束初始 setId 解析函数

/**
 * TC-MRW001-13：计算当前是否需要自动套用 URL 指定的 Repository Set 模板。
 * 业务背景：避免首次 settings 就绪时新模板尚未同步进 `repositorySets` 导致永久锁死，同时确保命中并套用一次后不再覆盖用户后续取消或手工改选。
 * 影响范围：`CreateWorkspaceScreen.tsx` 与 `tests/create-workspace-flow.test.ts`。
 */
export function resolvePendingParamSetToApply<TSet extends { readonly id: string }>(input: { // 导出模板参数待套用判定纯函数
  readonly targetSetId: string | null; // 当前解析出的目标 setId
  readonly appliedParamSetId: string | null; // 已经成功套用过的 setId（未命中不写入）
  readonly settingsReady: boolean; // 主机设置是否已加载就绪
  readonly repositorySets: readonly TSet[]; // 当前设置中的模板列表
}): TSet | null { // 命中且尚未套用过时返回目标模板，否则返回 null
  if (!input.targetSetId || !input.settingsReady) { // 无目标 setId 或设置未就绪时不套用
    return null; // 等待就绪
  } // 结束前置守卫
  if (input.appliedParamSetId === input.targetSetId) { // 该 setId 已成功套用过一次，严禁覆盖用户后续取消或手工调整
    return null; // 保持用户当前选择
  } // 结束单次幂等锁
  return input.repositorySets.find((item) => item.id === input.targetSetId) ?? null; // 仅在列表实际包含该模板时返回命中项，缺失时不锁死以便同步到达后自动套用
} // 结束模板参数待套用判定函数

/**
 * Phase 1：根据 ui-store 记忆的 LastMultiRepoSelection 与当前可见项目元数据构造回填仓库草稿列表。
 * 忽略已不存在的 projectId，保持记忆中的顺序与基准分支。
 */
export function buildDraftsFromLastMultiRepoSelection<TProjectRef = unknown>(params: {
  readonly selection: LastMultiRepoSelection | null | undefined;
  readonly availableProjects: ReadonlyArray<{
    readonly projectRef?: TProjectRef;
    readonly projectId: string;
    readonly repoRoot: string;
    readonly displayName: string;
  }>;
}): {
  readonly drafts: SelectedRepoDraft<TProjectRef>[];
  readonly missingCount: number;
} {
  const { selection, availableProjects } = params;
  if (!selection || selection.projectIds.length === 0) {
    return { drafts: [], missingCount: 0 };
  }
  const byId = new Map(availableProjects.map((p) => [p.projectId, p]));
  const drafts: SelectedRepoDraft<TProjectRef>[] = [];
  const usedAliases: string[] = [];
  let missingCount = 0;

  for (const projectId of selection.projectIds) {
    const proj = byId.get(projectId);
    if (!proj) {
      missingCount += 1;
      continue;
    }
    const alias = suggestUniqueAlias(basenameOfPath(proj.repoRoot) || proj.displayName, usedAliases);
    usedAliases.push(alias);
    const savedBase = selection.baseBranches[projectId]?.trim() || null;
    drafts.push({
      projectRef: proj.projectRef,
      projectId: proj.projectId,
      repoRoot: proj.repoRoot,
      displayName: proj.displayName,
      alias,
      baseBranchOverride: savedBase,
      branchOverride: null,
    });
  }

  return { drafts, missingCount };
}
