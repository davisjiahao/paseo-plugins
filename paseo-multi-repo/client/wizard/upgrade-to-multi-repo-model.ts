import type { GitProjectInfo } from "../../shared/rpc"; // 引入单仓 Git 归属探测结构类型
import {
  SafeAliasSchema, // 引入子仓目录别名校验 Schema
  SafeBranchNameSchema, // 引入安全 Git 分支名校验 Schema
  SafeSlugSchema, // 引入多仓目录 slug 校验 Schema
  type CreateRepoSpec, // 引入追加服务仓契约类型
  type MultiRepoMeta, // 引入多仓元数据契约类型
  type PreUpgradeCheckOutput, // 引入单仓升级预检出参契约类型
  type RetryUpgradeHandoffInput, // 引入重试 Handoff 入参契约类型
  type RetryUpgradeHandoffOutput, // 引入重试 Handoff 出参契约类型
  type UpgradeToMultiRepoOutput, // 引入单仓升级出参契约类型
  type UpgradeToMultiRepoRawInput, // 引入单仓升级原始入参契约类型
} from "../../shared/schema"; // 引入共享升级 Schema 与类型定义
import type { WorkspaceLike } from "../sidebar/sidebar-model"; // 引入侧边栏工作区轻量快照类型
import { normalizeRepoRootForCompare } from "./detach-repo-model"; // 复用跨平台仓根路径归一化函数用于源仓与追加仓去重
import { basenameOfPath, suggestUniqueAlias } from "./repo-utils"; // 复用路径末级提取与无冲突别名推导函数

/**
 * 改动原因：定义单仓升级服务端结构化错误码前缀常量（CONTRACT-MRS001-05）；
 * 业务背景：前端需准确识别 [SOURCE_HEAD_CHANGED] 等错误码以切换「刷新预检再确认」或针对性提示；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export const SOURCE_HEAD_CHANGED_CODE = "[SOURCE_HEAD_CHANGED]"; // 预检后源仓 HEAD 漂移错误码
export const SOURCE_WORKSPACE_DIRTY_CODE = "[SOURCE_WORKSPACE_DIRTY]"; // 源工作区存在未提交改动错误码
export const BRANCH_ALREADY_EXISTS_CODE = "[BRANCH_ALREADY_EXISTS]"; // 目标特性分支已被占用错误码
export const UPGRADE_SOURCE_MISMATCH_CODE = "[UPGRADE_SOURCE_MISMATCH]"; // Handoff 源会话归属不匹配错误码

const HEAD_SHA_40_RE = /^[0-9a-f]{40}$/i; // 校验 40 位十六进制 HEAD SHA 以对齐 UpgradeToMultiRepoInputSchema

/**
 * 改动原因：定义候选追加项目描述结构（零 React/SDK 依赖便于纯单测）；
 * 业务背景：承接宿主已注册项目列表与现场新增项目，用于源仓与已选仓去重过滤；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export interface UpgradeCandidateProject { // 导出追加候选项目接口
  readonly projectId: string; // 注册项目 ID
  readonly repoRoot: string; // 物理 Git 仓库根目录
  readonly displayName: string; // 界面展示名称
} // 结束 UpgradeCandidateProject

/**
 * 改动原因：定义用户在升级弹窗中已勾选的追加兄弟服务草稿结构；
 * 业务背景：保存每个追加服务的目录别名、基准分支与目标分支，便于校验与拼装 additionalRepos；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export interface UpgradeAdditionalRepoDraft { // 导出追加服务草稿条目接口
  readonly projectId: string; // 归属项目 ID
  readonly repoRoot: string; // 物理 Git 仓根
  readonly displayName: string; // 界面展示名
  readonly alias: string; // 子仓目录别名
  readonly baseBranch: string; // 基准分支
  readonly branch: string; // 新建目标分支
} // 结束 UpgradeAdditionalRepoDraft

/**
 * 改动原因：定义预检异步请求令牌，绑定递增代际序号、源工作区 ID 与预检 slug（async-ui-stale-write-guard）；
 * 业务背景：切换目标工作区、快速编辑 slug 或关闭弹窗后，await 恢复点凭此丢弃所有过期回包；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export interface PreUpgradeRequestToken { // 导出升级预检请求令牌接口
  readonly requestSeq: number; // 单调递增代际序号
  readonly sourceWorkspaceId: string; // 发起请求时的源工作区 ID
  readonly slug: string; // 发起预检时绑定的规范化 slug（缺省为空串）
} // 结束 PreUpgradeRequestToken

/**
 * 改动原因：定义升级弹窗状态机阶段枚举；
 * 业务背景：显式区分预检、就绪、HEAD 漂移待刷新、提交中、部分成功（Handoff 失败）、重试中与完成态；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export type UpgradeModalPhase = // 导出升级弹窗阶段联合类型
  | "idle" // 关闭或未锁定目标态
  | "checking" // 正在调用 preUpgradeCheckRpc
  | "ready" // 预检完成，可编辑表单与提交
  | "check_error" // 预检失败（fail-closed）
  | "head_changed" // 提交命中 [SOURCE_HEAD_CHANGED]，须刷新预检后再次确认
  | "submitting" // 正在调用 upgradeToMultiRepoRpc
  | "partial_success" // 新多仓已建但 Handoff 失败，保留新多仓供重试或直进
  | "retrying_handoff" // 正在调用 retryUpgradeHandoffRpc
  | "completed"; // 升级及 Handoff（成功或跳过）全部结束

/**
 * 改动原因：定义 UpgradeToMultiRepoModal 全量受控状态机快照结构；
 * 业务背景：把预检竞态、表单输入、HEAD 漂移恢复与部分成功重试全部收拢进零 DOM 耦合的纯状态机；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx、tests/upgrade-to-multi-repo-modal.test.ts。
 */
export interface UpgradeModalState { // 导出升级弹窗状态机快照接口
  readonly sourceWorkspaceId: string | null; // 当前弹窗锁定的原生单仓工作区 ID
  readonly requestSeq: number; // 当前有效代际序号（单调递增）
  readonly activePrecheckSlug: string; // 当前代际绑定的预检 slug（用于过期回包校验）
  readonly phase: UpgradeModalPhase; // 当前状态机阶段
  readonly check: PreUpgradeCheckOutput | null; // 最新合法服务端预检结果
  readonly checkError: string | null; // 预检报错信息
  readonly title: string; // 可编辑的新多仓工作区标题
  readonly slug: string; // 可编辑的新多仓目录 slug
  readonly sourceBranch: string; // 可编辑的源服务新建特性分支名
  readonly sourceBranchEdited: boolean; // 用户是否手工编辑过 sourceBranch（未编辑时随预检自动刷新）
  readonly selectedAdditionalRepos: readonly UpgradeAdditionalRepoDraft[]; // 已选追加服务草稿列表
  readonly handoffEnabled: boolean; // 是否启用独立 Handoff 移交
  readonly handoffTouched: boolean; // 用户是否手工操作过 Handoff 开关或下拉框
  readonly selectedSourceAgentId: string | null; // 当前下拉选中的候选源会话 ID
  readonly submitError: string | null; // 提交升级失败提示
  readonly sourceHeadChangedMessage: string | null; // [SOURCE_HEAD_CHANGED] 专属提示信息
  readonly upgradeResult: UpgradeToMultiRepoOutput | null; // 升级成功/部分成功后的权威服务端回包
  readonly retryError: string | null; // 重试移交失败提示
} // 结束 UpgradeModalState

/**
 * 改动原因：定义服务端升级错误码解析结果结构；
 * 业务背景：统一剥离 RPC 包装前缀并精确分类 [SOURCE_HEAD_CHANGED]/[SOURCE_WORKSPACE_DIRTY]/[BRANCH_ALREADY_EXISTS]/[UPGRADE_SOURCE_MISMATCH]；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export interface ParsedUpgradeSubmitError { // 导出升级提交错误解析接口
  readonly code:
    | "SOURCE_HEAD_CHANGED"
    | "SOURCE_WORKSPACE_DIRTY"
    | "BRANCH_ALREADY_EXISTS"
    | "UPGRADE_SOURCE_MISMATCH"
    | "UNKNOWN"; // 错误码分类
  readonly message: string; // 原始完整错误文案
  readonly cleanMessage: string; // 去除错误码标记后的用户可读说明
} // 结束 ParsedUpgradeSubmitError

/**
 * 改动原因：定义升级提交资格判定与 RPC 入参决策结构；
 * 业务背景：确保脏仓、不可升级、HEAD 漂移未刷新、重复仓根或非法表单在前端即清晰阻断并给出原因；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export interface UpgradeSubmissionDecision { // 导出升级提交决策接口
  readonly canSubmit: boolean; // 当前是否允许点击提交升级
  readonly blockedReason:
    | null
    | "checking"
    | "submitting"
    | "check_error"
    | "no_check_data"
    | "not_upgradable"
    | "dirty"
    | "head_changed"
    | "already_upgraded"
    | "invalid_title"
    | "invalid_slug"
    | "invalid_source_branch"
    | "no_additional_repos"
    | "duplicate_repo"
    | "invalid_additional_repo"; // 阻断原因枚举
  readonly validationMessage: string | null; // 面向用户的表单/状态阻断提示
  readonly payload: UpgradeToMultiRepoRawInput | null; // 可提交时构造好的 upgradeToMultiRepoRpc 载荷
} // 结束 UpgradeSubmissionDecision

/**
 * 改动原因：实现原生单仓升级入口资格判定纯函数（DEC-MRS001-05、TC-MRS001-20）；
 * 业务背景：仅对原生单仓（!meta）且为 Git 仓（workspace.projectKind === "git" 或已探测到 Git 归属）返回 true，严禁在 1-repo 容器或非 Git 目录展示升级入口；
 * 影响范围：upgrade-to-multi-repo-model.ts、MultiRepoSidebar.tsx、tests/upgrade-to-multi-repo-modal.test.ts。
 */
export function canOfferNativeSingleRepoUpgrade( // 导出原生单仓升级入口资格纯函数
  workspace: Pick<WorkspaceLike, "projectKind">, // 工作区项目类型快照
  meta: MultiRepoMeta | null | undefined, // 工作区多仓/1-repo 元数据（存在即非原生单仓）
  gitProject?: GitProjectInfo | null, // 可选的目录 Git 归属探测结果
): boolean { // 返回是否允许展示「升级为多仓工作区」菜单
  if (meta) { // 凡已存在 multiRepo 元数据（含 1-repo 容器与多仓工作区）一律禁显原生升级入口
    return false; // 阻断 1-repo 容器与多仓工作区
  } // 结束 meta 排斥检查
  if (workspace.projectKind === "git") { // 原生 Git 项目直接符合升级入口资格
    return true; // 放行原生 Git 单仓
  } // 结束 projectKind 判断
  const hasDetectedGit = Boolean( // 若工作区快照未透出 projectKind，但已由 resolveGitProjectsRpc 探测到真实 Git 归属则放行
    gitProject && (gitProject.commonDir.trim().length > 0 || gitProject.repoName.trim().length > 0),
  ); // 结束 Git 探测结果判定
  return hasDetectedGit; // 其余非 Git 或未知类型返回 false
} // 结束 canOfferNativeSingleRepoUpgrade

/**
 * 改动原因：规范化传给预检令牌的 slug 字符串；
 * 业务背景：统一空串与裁剪格式，确保令牌比对精确匹配；
 * 影响范围：upgrade-to-multi-repo-model.ts。
 */
function normalizePrecheckSlug(rawSlug?: string): string { // 定义预检 slug 规范化辅助函数
  return (rawSlug ?? "").trim(); // 裁剪首尾空白，缺省返回空串
} // 结束 normalizePrecheckSlug

/**
 * 改动原因：创建升级弹窗初始空闲状态；
 * 业务背景：确保组件挂载与单测起点完全一致；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function createInitialUpgradeModalState(): UpgradeModalState { // 导出初始状态工厂
  return { // 返回全字段清空的初始态
    sourceWorkspaceId: null, // 未锁定源工作区
    requestSeq: 0, // 初始代际序号为 0
    activePrecheckSlug: "", // 初始预检 slug 为空
    phase: "idle", // 处于空闲态
    check: null, // 无预检结果
    checkError: null, // 无预检报错
    title: "", // 初始标题为空
    slug: "", // 初始 slug 为空
    sourceBranch: "", // 初始源分支为空
    sourceBranchEdited: false, // 初始未手工编辑分支
    selectedAdditionalRepos: [], // 初始未选追加服务
    handoffEnabled: true, // 默认开启 Handoff 移交
    handoffTouched: false, // 初始未手工修改移交配置
    selectedSourceAgentId: null, // 初始无选中源会话
    submitError: null, // 无提交错误
    sourceHeadChangedMessage: null, // 无 HEAD 漂移提示
    upgradeResult: null, // 无升级回包
    retryError: null, // 无重试错误
  }; // 结束初始状态对象
} // 结束 createInitialUpgradeModalState

/**
 * 改动原因：校验预检/提交异步令牌是否仍匹配当前有效代际、源工作区 ID 与预检 slug（async-ui-stale-write-guard）；
 * 业务背景：在每个 await 恢复点调用，防止切换工作区、快速修改 slug 或关闭弹窗后旧回包覆写当前状态；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function isPreUpgradeTokenActive( // 导出预检异步令牌有效性校验纯函数
  state: UpgradeModalState, // 当前状态机快照
  token: PreUpgradeRequestToken, // 待核验请求令牌
): boolean { // 返回该令牌是否仍处于活跃代际
  return ( // 必须同时满足目标非空、代际序号相等、源工作区 ID 一致且预检 slug 一致
    state.sourceWorkspaceId !== null && // 弹窗处于打开并锁定源工作区态
    state.requestSeq === token.requestSeq && // 代际序号未被后续请求或关闭取代
    state.sourceWorkspaceId === token.sourceWorkspaceId && // 源工作区 ID 完全一致
    state.activePrecheckSlug === token.slug // 预检 slug 完全一致
  ); // 结束有效性校验
} // 结束 isPreUpgradeTokenActive

/**
 * 改动原因：启动新一轮预检并签发递增请求令牌，自动失效先前所有在途预检；
 * 业务背景：支持首次打开（重置表单）与修改 slug / 点击「刷新预检」（保留用户已填标题与已选追加服务）两种模式；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function beginPreUpgradeCheck( // 导出启动预检纯状态转移函数
  state: UpgradeModalState, // 迁移前状态
  params: {
    readonly sourceWorkspaceId: string; // 目标原生单仓工作区 ID
    readonly slug?: string; // 可选预检 slug
    readonly initialTitle?: string; // 首次打开时预填的默认工作区标题
    readonly preserveForm?: boolean; // 是否保留当前表单草稿（修改 slug 或刷新预检时为 true）
  },
): { readonly state: UpgradeModalState; readonly token: PreUpgradeRequestToken } { // 返回新状态与新令牌
  const nextSeq = state.requestSeq + 1; // 单调递增代际序号使旧在途请求立即失效
  const normalizedSlug = normalizePrecheckSlug(params.slug); // 规范化本次预检 slug
  const token: PreUpgradeRequestToken = { // 构造本次预检专属令牌
    requestSeq: nextSeq, // 绑定递增序号
    sourceWorkspaceId: params.sourceWorkspaceId, // 绑定源工作区 ID
    slug: normalizedSlug, // 绑定本次预检 slug
  }; // 结束令牌构造

  const shouldPreserve = Boolean(params.preserveForm) && state.sourceWorkspaceId === params.sourceWorkspaceId; // 仅同源工作区才允许保留表单草稿
  if (shouldPreserve) { // 同源刷新预检：保留表单草稿与已选追加服务
    return {
      token, // 透出新令牌
      state: {
        ...state, // 保留用户已输入的标题、分支编辑态、追加仓与移交选择
        sourceWorkspaceId: params.sourceWorkspaceId, // 锁定源工作区 ID
        requestSeq: nextSeq, // 写入新代际序号
        activePrecheckSlug: normalizedSlug, // 绑定本次预检 slug
        phase: "checking", // 切入预检中态
        checkError: null, // 清空旧预检报错
        submitError: null, // 清空旧提交报错
        sourceHeadChangedMessage: null, // 清空 HEAD 漂移告警待刷新复核
      },
    }; // 结束同源保留刷新返回
  } // 结束保留模式判断

  return { // 首次打开或切换源工作区：彻底重置草稿防跨目标残留
    token, // 透出新令牌
    state: {
      ...createInitialUpgradeModalState(), // 从空白初始态派生
      sourceWorkspaceId: params.sourceWorkspaceId, // 锁定新源工作区 ID
      requestSeq: nextSeq, // 写入递增代际序号
      activePrecheckSlug: normalizedSlug, // 绑定预检 slug
      phase: "checking", // 进入预检加载态
      title: params.initialTitle ?? "", // 预填初始工作区标题
      slug: normalizedSlug, // 预填初始 slug
    },
  }; // 结束全新初始化返回
} // 结束 beginPreUpgradeCheck

/**
 * 改动原因：关闭弹窗时重置全部状态并递增代际序号失效在途请求；
 * 业务背景：确保弹窗关闭后延迟到达的预检或提交回包绝不回写状态；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function resetUpgradeModalState(state: UpgradeModalState): UpgradeModalState { // 导出弹窗关闭重置纯函数
  return { // 返回递增代际序号后的空闲态
    ...createInitialUpgradeModalState(), // 恢复全部字段初始值
    requestSeq: state.requestSeq + 1, // 递增代际序号令关闭前在途令牌全部失效
  }; // 结束状态返回
} // 结束 resetUpgradeModalState

/**
 * 改动原因：安全应用预检成功回包，若令牌过期或源工作区不匹配则原样丢弃；
 * 业务背景：自动同步建议分支（未手工编辑时）、候选活跃会话默认预选并按最新源仓 repoRoot 二次去重已选追加服务；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function applyPreUpgradeCheckSuccess( // 导出预检成功回写纯函数
  state: UpgradeModalState, // 当前状态快照
  token: PreUpgradeRequestToken, // 本次请求令牌
  result: PreUpgradeCheckOutput, // 服务端返回的预检数据
): UpgradeModalState { // 返回新状态或原引用（过期时）
  if (!isPreUpgradeTokenActive(state, token)) { // 令牌已过期直接短路丢弃
    return state; // 保持原状态引用不变
  } // 结束令牌校验
  if (result.sourceWorkspaceId !== token.sourceWorkspaceId) { // 二次校验回包源工作区 ID 一致
    return state; // 目标错位回包直接丢弃
  } // 结束载荷校验

  const nextSourceBranch = // 用户未手工编辑源分支时自动刷新为服务端建议分支
    !state.sourceBranchEdited && result.suggestedSourceBranch
      ? result.suggestedSourceBranch // 采用服务端最新避冲突建议分支
      : state.sourceBranch || result.suggestedSourceBranch || ""; // 已有手填保留，空时兜底建议值

  const candidateIds = new Set(result.candidateAgents.map((item) => item.agentId)); // 构建候选会话 ID 查找集
  const serverDefaultAgentId = // 解析服务端推荐默认源会话
    (result.defaultSourceAgentId && candidateIds.has(result.defaultSourceAgentId)
      ? result.defaultSourceAgentId
      : result.candidateAgents[0]?.agentId) ?? null;

  let nextSelectedSourceAgentId = state.selectedSourceAgentId; // 保留已有合法选择
  if (!nextSelectedSourceAgentId || !candidateIds.has(nextSelectedSourceAgentId)) { // 原选择为空或已失效时回退服务端默认候选
    nextSelectedSourceAgentId = serverDefaultAgentId; // 预选默认活跃会话
  } // 结束候选会话对齐

  const nextHandoffEnabled = state.handoffTouched // 用户手工操作过开关时尊重用户选择（但无候选时强制不可移交）
    ? result.candidateAgents.length > 0 && state.handoffEnabled
    : result.candidateAgents.length > 0; // 首次预检有候选时默认勾选，无候选默认不勾选

  const normalizedSourceRoot = normalizeRepoRootForCompare(result.repoRoot ?? ""); // 归一化服务端还原的真实源仓根路径
  const cleanedAdditionalRepos = normalizedSourceRoot // 按真实源仓根路径剔除任何同源追加项
    ? state.selectedAdditionalRepos.filter(
        (repo) => normalizeRepoRootForCompare(repo.repoRoot) !== normalizedSourceRoot,
      )
    : state.selectedAdditionalRepos; // 无源根时保持原数组

  return { // 提交最新合法预检结果并进入 ready 态
    ...state, // 保留目标、代际与用户输入
    phase: "ready", // 进入可交互就绪态
    check: result, // 保存权威预检快照
    checkError: null, // 清空预检报错
    submitError: null, // 清空旧提交报错
    sourceHeadChangedMessage: null, // 清除 HEAD 漂移标记
    sourceBranch: nextSourceBranch, // 同步建议或保留自定义源分支
    selectedAdditionalRepos: cleanedAdditionalRepos, // 剔除同源重复项后的追加服务列表
    handoffEnabled: nextHandoffEnabled, // 同步移交开关态
    selectedSourceAgentId: nextSelectedSourceAgentId, // 同步候选会话选择
  }; // 结束状态迁移
} // 结束 applyPreUpgradeCheckSuccess

/**
 * 改动原因：安全应用预检失败报错，若令牌过期则原样丢弃；
 * 业务背景：防止旧 slug 或旧工作区请求超时覆盖当前有效状态；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function applyPreUpgradeCheckFailure( // 导出预检失败回写纯函数
  state: UpgradeModalState, // 当前状态快照
  token: PreUpgradeRequestToken, // 本次请求令牌
  errorMessage: string, // 脱敏错误说明
): UpgradeModalState { // 返回新状态或原引用
  if (!isPreUpgradeTokenActive(state, token)) { // 过期请求报错一律丢弃
    return state; // 保持原状态不变
  } // 结束令牌校验
  return { // 切入 fail-closed 预检报错态
    ...state, // 保留目标与表单草稿
    phase: "check_error", // 标记预检失败
    checkError: errorMessage, // 展示错误原因供用户点击重试
  }; // 结束状态返回
} // 结束 applyPreUpgradeCheckFailure

/**
 * 改动原因：更新工作区标题草稿；
 * 业务背景：用户输入标题时清除陈旧提交报错；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function setUpgradeTitleInput(state: UpgradeModalState, title: string): UpgradeModalState { // 导出标题更新纯函数
  return { ...state, title, submitError: null }; // 写入新标题并清理旧提交报错
} // 结束 setUpgradeTitleInput

/**
 * 改动原因：更新目标工作区 slug 草稿；
 * 业务背景：支持用户输入 slug 后按最新值驱动预检刷新建议分支；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function setUpgradeSlugInput(state: UpgradeModalState, slug: string): UpgradeModalState { // 导出 slug 更新纯函数
  return { ...state, slug, submitError: null }; // 写入新 slug 并清理旧提交报错
} // 结束 setUpgradeSlugInput

/**
 * 改动原因：更新用户手工编辑的源服务分支名；
 * 业务背景：标记 sourceBranchEdited=true 防止后续预检自动覆写用户的手工定制；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function setUpgradeSourceBranchInput( // 导出源分支手工编辑纯函数
  state: UpgradeModalState, // 当前状态
  sourceBranch: string, // 用户输入的分支名
): UpgradeModalState { // 返回更新后的状态
  return { // 写入手填分支并置位手工编辑标记
    ...state, // 保留其余字段
    sourceBranch, // 写入分支文本
    sourceBranchEdited: true, // 标记已手工编辑，保留用户意图
    submitError: null, // 清除旧提交报错
  }; // 结束状态返回
} // 结束 setUpgradeSourceBranchInput

/**
 * 改动原因：采纳服务端最新建议分支并重置手工编辑标记；
 * 业务背景：当用户手填过分支后又修改 slug，可一键同步为最新服务端建议分支；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function adoptSuggestedSourceBranch(state: UpgradeModalState): UpgradeModalState { // 导出采纳建议分支纯函数
  const suggested = state.check?.suggestedSourceBranch; // 读取最新服务端建议分支
  if (!suggested) return state; // 无建议分支时无操作
  return { // 同步为建议分支并清除手工锁定
    ...state, // 保留其余字段
    sourceBranch: suggested, // 采纳建议值
    sourceBranchEdited: false, // 恢复随 slug 自动刷新
    submitError: null, // 清除旧报错
  }; // 结束状态返回
} // 结束 adoptSuggestedSourceBranch

/**
 * 改动原因：更新已选追加服务草稿列表；
 * 业务背景：用于新增、删除或修改追加服务的别名/基准分支/目标分支；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function setUpgradeSelectedAdditionalRepos( // 导出追加服务列表更新纯函数
  state: UpgradeModalState, // 当前状态
  selectedAdditionalRepos: readonly UpgradeAdditionalRepoDraft[], // 最新追加服务列表
): UpgradeModalState { // 返回新状态
  return { ...state, selectedAdditionalRepos, submitError: null }; // 写入列表并清空旧提交报错
} // 结束 setUpgradeSelectedAdditionalRepos

/**
 * 改动原因：切换独立 Handoff 移交开关；
 * 业务背景：记录 handoffTouched=true 尊重用户显式取消或启用选择（TC-MRS001-20）；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function setUpgradeHandoffEnabled( // 导出 Handoff 开关切换纯函数
  state: UpgradeModalState, // 当前状态
  enabled: boolean, // 最新开关状态
): UpgradeModalState { // 返回新状态
  return { ...state, handoffEnabled: enabled, handoffTouched: true, submitError: null }; // 写入开关与手工标记
} // 结束 setUpgradeHandoffEnabled

/**
 * 改动原因：切换候选源会话下拉选中项；
 * 业务背景：允许用户在多个活跃会话中指定待移交上下文的源会话；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function setUpgradeSelectedSourceAgentId( // 导出候选源会话选择更新纯函数
  state: UpgradeModalState, // 当前状态
  agentId: string | null, // 选中的源会话 ID
): UpgradeModalState { // 返回新状态
  return { ...state, selectedSourceAgentId: agentId, handoffTouched: true, submitError: null }; // 写入所选会话与手工标记
} // 结束 setUpgradeSelectedSourceAgentId

/**
 * 改动原因：生成脏仓阻断横幅提示文案（TC-MRS001-20）；
 * 业务背景：明确列出三类未提交文件计数，指引用户先提交改动或执行 git stash 暂存，严禁引导 git add（git add 仍属 staged 未提交改动）；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx、tests/upgrade-to-multi-repo-modal.test.ts。
 */
export function buildDirtyWorkspaceBlockingMessage( // 导出脏仓阻断文案构造纯函数
  check: Pick<PreUpgradeCheckOutput, "stagedCount" | "unstagedCount" | "untrackedCount">, // 实时脏文件计数
): string { // 返回用户可读阻断提示
  const parts: string[] = []; // 收集非零脏文件明细
  if (check.stagedCount > 0) parts.push(`已暂存 ${check.stagedCount} 个`); // 汇总 staged 计数
  if (check.unstagedCount > 0) parts.push(`未暂存 ${check.unstagedCount} 个`); // 汇总 unstaged 计数
  if (check.untrackedCount > 0) parts.push(`未跟踪 ${check.untrackedCount} 个`); // 汇总 untracked 计数
  const detail = parts.length > 0 ? `（${parts.join("、")}）` : ""; // 拼装计数明细
  return `当前源工作区存在未提交改动${detail}，升级已阻断。请先提交改动或执行 git stash 暂存后，再点击「刷新预检」。`; // 明确指引提交或 git stash，绝不引导 git add
} // 结束 buildDirtyWorkspaceBlockingMessage

/**
 * 改动原因：归一化过滤追加服务候选仓库列表（排除源仓 repoRoot、已选追加仓与候选内部重复路径）；
 * 业务背景：防止用户将源单仓本身或同一物理仓库重复追加进多仓工作区；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx、tests/upgrade-to-multi-repo-modal.test.ts。
 */
export function filterUpgradeAdditionalCandidates<T extends UpgradeCandidateProject>( // 导出候选追加仓去重过滤纯函数
  candidates: readonly T[], // 宿主已注册与现场新增的候选 Git 项目列表
  sourceRepoRoot: string | null | undefined, // 源单仓物理根路径（优先取预检 --git-common-dir 还原值）
  selectedAdditionalRepos: readonly Pick<UpgradeAdditionalRepoDraft, "repoRoot">[] = [], // 当前已选追加服务列表
): T[] { // 返回去重后的可选兄弟服务列表
  const excluded = new Set<string>(); // 维护所有需要排除的归一化仓根路径集合
  const normalizedSource = normalizeRepoRootForCompare(sourceRepoRoot ?? ""); // 归一化源仓根路径
  if (normalizedSource) excluded.add(normalizedSource); // 排除源仓自身

  for (const repo of selectedAdditionalRepos) { // 将全部已选追加服务仓根纳入排除集
    const normalized = normalizeRepoRootForCompare(repo.repoRoot); // 归一化已选路径
    if (normalized) excluded.add(normalized); // 写入排除集
  } // 结束已选仓遍历

  const seen = new Set<string>(); // 候选列表内部同源去重集
  const result: T[] = []; // 累积过滤后的合法候选
  for (const item of candidates) { // 遍历候选项目
    const normalized = normalizeRepoRootForCompare(item.repoRoot); // 归一化候选路径
    if (!normalized) continue; // 忽略非法空路径
    if (excluded.has(normalized) || seen.has(normalized)) continue; // 排除源仓、已选仓与列表内重复路径
    seen.add(normalized); // 记录已保留路径
    result.push(item); // 纳入可选列表
  } // 结束候选过滤
  return result; // 返回干净可选列表
} // 结束 filterUpgradeAdditionalCandidates

/**
 * 改动原因：解析服务端 upgradeToMultiRepoRpc 抛出的结构化错误码；
 * 业务背景：识别 [SOURCE_HEAD_CHANGED] 等契约码以触发「刷新预检再确认」等精细化交互；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function parseUpgradeSubmitError(rawError: unknown): ParsedUpgradeSubmitError { // 导出升级提交错误解析纯函数
  const message = rawError instanceof Error ? rawError.message : String(rawError ?? "升级失败"); // 提取原始错误字符串
  if (message.includes(SOURCE_HEAD_CHANGED_CODE)) { // 命中锁内 HEAD 漂移错误码
    const clean = message.replace(SOURCE_HEAD_CHANGED_CODE, "").trim() || "源工作区 HEAD 已发生变化，请刷新预检后再次确认"; // 剥离前缀
    return { code: "SOURCE_HEAD_CHANGED", message, cleanMessage: clean }; // 返回 HEAD 漂移分类
  } // 结束 HEAD 漂移判断
  if (message.includes(SOURCE_WORKSPACE_DIRTY_CODE)) { // 命中锁内脏仓复验错误码
    const clean = message.replace(SOURCE_WORKSPACE_DIRTY_CODE, "").trim() || "源工作区存在未提交改动，请先提交或执行 git stash 后刷新预检"; // 剥离前缀
    return { code: "SOURCE_WORKSPACE_DIRTY", message, cleanMessage: clean }; // 返回脏仓分类
  } // 结束脏仓判断
  if (message.includes(BRANCH_ALREADY_EXISTS_CODE)) { // 命中分支已被占用错误码
    const clean = message.replace(BRANCH_ALREADY_EXISTS_CODE, "").trim() || "目标特性分支已存在，请修改分支名后重试"; // 剥离前缀
    return { code: "BRANCH_ALREADY_EXISTS", message, cleanMessage: clean }; // 返回分支冲突分类
  } // 结束分支冲突判断
  if (message.includes(UPGRADE_SOURCE_MISMATCH_CODE)) { // 命中源会话归属不匹配错误码
    const clean = message.replace(UPGRADE_SOURCE_MISMATCH_CODE, "").trim() || "源会话归属校验未通过"; // 剥离前缀
    return { code: "UPGRADE_SOURCE_MISMATCH", message, cleanMessage: clean }; // 返回源会话不匹配分类
  } // 结束源会话不匹配判断
  return { code: "UNKNOWN", message, cleanMessage: message }; // 其余错误原样返回
} // 结束 parseUpgradeSubmitError

/**
 * 改动原因：进入升级提交中态防止重复点击；
 * 业务背景：调用 upgradeToMultiRepoRpc 前同步锁定按钮并清理旧报错；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function beginUpgradeSubmit(state: UpgradeModalState): UpgradeModalState { // 导出进入提交态纯函数
  return { // 返回 submitting 快照
    ...state, // 保留预检与表单状态
    phase: "submitting", // 标记提交在途
    submitError: null, // 清空旧提交错误
    sourceHeadChangedMessage: null, // 清空旧 HEAD 漂移提示
  }; // 结束返回
} // 结束 beginUpgradeSubmit

/**
 * 改动原因：处理 upgradeToMultiRepoRpc 成功与部分成功（handoff.status === "failed"）回包；
 * 业务背景：当 Handoff 失败时绝不丢弃新多仓，切入 partial_success 保留新多仓 ID 供「重试移交」或「直接进入新多仓」；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function applyUpgradeSubmitSuccess( // 导出升级提交成功回写纯函数
  state: UpgradeModalState, // 当前状态快照
  token: PreUpgradeRequestToken, // 发起提交时绑定的代际令牌
  result: UpgradeToMultiRepoOutput, // 服务端升级出参
): UpgradeModalState { // 返回新状态或原引用（过期时）
  if (!isPreUpgradeTokenActive(state, token)) { // 目标切换或弹窗关闭时丢弃旧回包
    return state; // 保持原状态不变
  } // 结束令牌校验
  const isPartialSuccess = result.handoff.status === "failed"; // 独立容错边界：新多仓已建但 Handoff 失败
  return { // 写入权威结果并分流至 partial_success 或 completed
    ...state, // 保留目标与令牌代际
    phase: isPartialSuccess ? "partial_success" : "completed", // 部分成功停留弹窗供用户重试或直进
    upgradeResult: result, // 持久化新多仓 ID、meta 与 handoff 结果
    submitError: null, // 清除提交报错
    retryError: null, // 清除旧重试报错
  }; // 结束状态返回
} // 结束 applyUpgradeSubmitSuccess

/**
 * 改动原因：处理 upgradeToMultiRepoRpc 失败回包并精确切换 [SOURCE_HEAD_CHANGED] 刷新再确认态；
 * 业务背景：遇到 HEAD 漂移时强制阻断直接重提，要求用户先刷新预检核对新 HEAD 后再确认（TC-MRS001-20）；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function applyUpgradeSubmitFailure( // 导出升级提交失败回写纯函数
  state: UpgradeModalState, // 当前状态快照
  token: PreUpgradeRequestToken, // 提交时绑定的代际令牌
  rawError: unknown, // 服务端抛出异常
): UpgradeModalState { // 返回新状态或原引用
  if (!isPreUpgradeTokenActive(state, token)) { // 过期提交报错丢弃
    return state; // 保持原状态不变
  } // 结束令牌校验
  const parsed = parseUpgradeSubmitError(rawError); // 解析结构化错误码
  if (parsed.code === "SOURCE_HEAD_CHANGED") { // HEAD 漂移切入专属 head_changed 阶段要求刷新预检
    return {
      ...state, // 保留用户输入草稿避免重填
      phase: "head_changed", // 锁定提交按钮直至刷新预检完成
      sourceHeadChangedMessage: parsed.cleanMessage, // 展示 HEAD 变化告警
      submitError: null, // 由专属横幅展示避免重复报错
    }; // 结束 HEAD 漂移返回
  } // 结束 HEAD 漂移分支
  return { // 其余提交错误退回 ready 态并内联展示原因
    ...state, // 保留预检与表单输入
    phase: state.check ? "ready" : "check_error", // 有预检数据退回 ready，否则退回 check_error
    submitError: parsed.cleanMessage, // 展示用户可读错误说明
  }; // 结束普通失败返回
} // 结束 applyUpgradeSubmitFailure

/**
 * 改动原因：严格基于服务端返回并持久化的合法源绑定构造 retryUpgradeHandoffRpc 入参（CONTRACT-MRS001-05、TC-MRS001-21）；
 * 业务背景：严禁回退表单选值伪造重试参数；仅当 meta.upgradedFrom.sourceWorkspaceId 与持久化嵌套 handoff.sourceAgentId 合法绑定且无顶层冲突时返回入参，否则返回 null 禁用重试；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx、tests/upgrade-to-multi-repo-modal.test.ts。
 */
export function buildRetryUpgradeHandoffPayload( // 导出部分成功重试参数构造纯函数
  upgradeResult: UpgradeToMultiRepoOutput | null | undefined, // 服务端返回的升级结果
): RetryUpgradeHandoffInput | null { // 合法绑定返回重试载荷，否则返回 null
  if (!upgradeResult || upgradeResult.handoff.status !== "failed") { // 非 Handoff 失败态无需重试
    return null; // 不构造重试参数
  } // 结束失败态守卫
  const upgradedFrom = upgradeResult.meta.upgradedFrom; // 读取服务端持久化的升级溯源块
  const sourceWorkspaceId = upgradedFrom?.sourceWorkspaceId?.trim() ?? ""; // 读取持久化源工作区 ID
  const persistedSourceAgentId = upgradedFrom?.handoff?.sourceAgentId?.trim() ?? ""; // 仅信任服务端经正向校验后持久化的嵌套源会话 ID
  const topSourceAgentId = upgradedFrom?.sourceAgentId?.trim() ?? ""; // 读取顶层源会话 ID 核验 P1-03 一致性
  const resultSourceAgentId = upgradeResult.handoff.sourceAgentId?.trim() ?? ""; // 读取结果对象源会话 ID 核验一致性

  if (!sourceWorkspaceId || !persistedSourceAgentId) { // 缺失持久化合法绑定（如 [UPGRADE_SOURCE_MISMATCH] 或 skipped）一律禁止重试
    return null; // 严禁回退前端表单值伪造参数
  } // 结束绑定存在性校验
  if (topSourceAgentId && topSourceAgentId !== persistedSourceAgentId) { // 顶层与嵌套绑定冲突时 fail-closed
    return null; // 禁止发起必败重试
  } // 结束顶层一致校验
  if (resultSourceAgentId && resultSourceAgentId !== persistedSourceAgentId) { // 结果与持久化绑定冲突时 fail-closed
    return null; // 禁止发起不一致重试
  } // 结束结果一致校验

  return { // 构造严格命中服务端锁内源绑定谓词的重试入参
    targetWorkspaceId: upgradeResult.workspaceId, // 已保留的新多仓工作区 ID
    sourceWorkspaceId, // 持久化源工作区 ID
    sourceAgentId: persistedSourceAgentId, // 服务端合法绑定的源会话 ID
  }; // 结束重试入参返回
} // 结束 buildRetryUpgradeHandoffPayload

/**
 * 改动原因：进入部分成功后的重试移交中态；
 * 业务背景：发起 retryUpgradeHandoffRpc 前防重复点击并清理旧重试报错；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function beginRetryUpgradeHandoff(state: UpgradeModalState): UpgradeModalState { // 导出进入重试移交态纯函数
  return { // 返回 retrying_handoff 快照
    ...state, // 保留已建新多仓结果
    phase: "retrying_handoff", // 标记重试请求在途
    retryError: null, // 清空旧重试错误
  }; // 结束返回
} // 结束 beginRetryUpgradeHandoff

/**
 * 改动原因：处理 retryUpgradeHandoffRpc 返回结果（支持幂等成功或再次失败保持 partial_success）；
 * 业务背景：同步刷新 upgradeResult.handoff 并在重试成功后切入 completed 态以跳转新 Lead 会话；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function applyRetryUpgradeHandoffSuccess( // 导出重试移交回写纯函数
  state: UpgradeModalState, // 当前状态快照
  token: PreUpgradeRequestToken, // 活跃代际令牌
  retryOutput: RetryUpgradeHandoffOutput, // 服务端重试回包
): UpgradeModalState { // 返回新状态或原引用
  if (!isPreUpgradeTokenActive(state, token) || !state.upgradeResult) { // 过期令牌或缺少升级结果直接忽略
    return state; // 保持原状态不变
  } // 结束令牌守卫
  const updatedResult: UpgradeToMultiRepoOutput = { // 合并最新 Handoff 结果到升级快照
    ...state.upgradeResult, // 保留新多仓 ID 与 meta
    handoff: retryOutput.handoff, // 写入最新移交结果
  }; // 结束结果合并
  const stillFailed = retryOutput.handoff.status === "failed"; // 检查重试是否仍失败
  return { // 更新状态机阶段
    ...state, // 保留目标与令牌
    phase: stillFailed ? "partial_success" : "completed", // 仍失败停留部分成功，成功则切完成态
    upgradeResult: updatedResult, // 保存最新升级结果
    retryError: stillFailed ? (retryOutput.handoff.error ?? "重试移交失败") : null, // 失败时展示最新错误
  }; // 结束状态返回
} // 结束 applyRetryUpgradeHandoffSuccess

/**
 * 改动原因：处理 retryUpgradeHandoffRpc 抛出异常；
 * 业务背景：重试抛错后保持 partial_success 态，确保新多仓依然可直接进入；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx。
 */
export function applyRetryUpgradeHandoffFailure( // 导出重试移交异常回写纯函数
  state: UpgradeModalState, // 当前状态快照
  token: PreUpgradeRequestToken, // 活跃代际令牌
  rawError: unknown, // 重试抛出的异常
): UpgradeModalState { // 返回新状态或原引用
  if (!isPreUpgradeTokenActive(state, token)) { // 过期报错丢弃
    return state; // 保持原状态不变
  } // 结束令牌校验
  const parsed = parseUpgradeSubmitError(rawError); // 解析脱敏错误消息
  return { // 回到 partial_success 并展示错误
    ...state, // 保留已建新多仓 ID
    phase: "partial_success", // 保持部分成功态支持再次重试或直进新多仓
    retryError: parsed.cleanMessage, // 展示错误详情
  }; // 结束返回
} // 结束 applyRetryUpgradeHandoffFailure

/**
 * 改动原因：统一评估升级弹窗提交资格并构造符合 UpgradeToMultiRepoInputSchema 的 RPC 载荷；
 * 业务背景：收敛预检阻塞（不可升级/脏仓）、HEAD 漂移待刷新、表单校验、源仓/重复仓去重与 expectedHeadSha/handoff 透传；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx、tests/upgrade-to-multi-repo-modal.test.ts。
 */
export function evaluateUpgradeSubmission(state: UpgradeModalState): UpgradeSubmissionDecision { // 导出提交资格评估纯函数
  if (!state.sourceWorkspaceId || state.phase === "idle" || state.phase === "checking") { // 预检未完成禁提
    return { canSubmit: false, blockedReason: "checking", validationMessage: null, payload: null }; // 返回预检中阻断
  } // 结束预检中判断
  if (state.phase === "submitting") { // 提交在途防连点
    return { canSubmit: false, blockedReason: "submitting", validationMessage: null, payload: null }; // 返回提交中阻断
  } // 结束提交中判断
  if (state.phase === "check_error") { // 预检失败 fail-closed
    return { canSubmit: false, blockedReason: "check_error", validationMessage: state.checkError, payload: null }; // 返回预检失败阻断
  } // 结束预检失败判断
  if (state.phase === "head_changed") { // HEAD 漂移必须先刷新预检再确认
    return {
      canSubmit: false, // 禁止直接重提旧 HEAD
      blockedReason: "head_changed", // 标记 HEAD 漂移阻断
      validationMessage: state.sourceHeadChangedMessage ?? "源仓 HEAD 已变化，请先点击「刷新预检」重新确认", // 引导刷新预检
      payload: null, // 不输出陈旧载荷
    }; // 结束 HEAD 漂移阻断
  } // 结束 HEAD 漂移判断
  if (state.phase === "partial_success" || state.phase === "retrying_handoff" || state.phase === "completed") { // 已创建新多仓禁重复提交
    return { canSubmit: false, blockedReason: "already_upgraded", validationMessage: null, payload: null }; // 防止重复建仓
  } // 结束已升级判断

  const check = state.check; // 取出权威预检结果
  if (!check) { // 无预检快照 fail-closed
    return { canSubmit: false, blockedReason: "no_check_data", validationMessage: null, payload: null }; // 返回缺失数据阻断
  } // 结束空快照判断
  if (!check.isUpgradable) { // 服务端权威判定不可升级
    return {
      canSubmit: false, // 硬阻断
      blockedReason: "not_upgradable", // 标记不可升级
      validationMessage: check.reason || "当前工作区不符合原生 Git 单仓升级条件", // 透出服务端原因
      payload: null, // 无载荷
    }; // 结束不可升级阻断
  } // 结束不可升级判断
  if (check.isDirty) { // 实时脏仓硬阻断
    return {
      canSubmit: false, // 硬阻断
      blockedReason: "dirty", // 标记脏仓阻断
      validationMessage: buildDirtyWorkspaceBlockingMessage(check), // 返回提交或 git stash 提示
      payload: null, // 无载荷
    }; // 结束脏仓阻断
  } // 结束脏仓判断

  const title = state.title.trim(); // 裁剪工作区标题
  if (!title || title.length > 120) { // 校验标题非空且 <= 120 字符
    return { canSubmit: false, blockedReason: "invalid_title", validationMessage: "请输入 1-120 字的工作区标题", payload: null }; // 标题不合法
  } // 结束标题校验

  const slug = state.slug.trim(); // 裁剪目录 slug
  if (!SafeSlugSchema.safeParse(slug).success) { // 校验 slug 符合 SafeSlugSchema
    return { canSubmit: false, blockedReason: "invalid_slug", validationMessage: "工作区目录名 (slug) 格式不合法，仅允许字母、数字、点、下划线和连字符", payload: null }; // slug 不合法
  } // 结束 slug 校验

  const sourceBranch = state.sourceBranch.trim(); // 裁剪源服务分支名
  if (!SafeBranchNameSchema.safeParse(sourceBranch).success) { // 校验源分支名合法
    return { canSubmit: false, blockedReason: "invalid_source_branch", validationMessage: "源服务分支名格式不合法", payload: null }; // 源分支不合法
  } // 结束源分支校验

  if (state.selectedAdditionalRepos.length < 1) { // 至少追加 1 个兄弟服务仓
    return { canSubmit: false, blockedReason: "no_additional_repos", validationMessage: "请至少选择 1 个要追加的兄弟服务仓库", payload: null }; // 缺少追加服务
  } // 结束追加服务数量校验

  const normalizedSourceRoot = normalizeRepoRootForCompare(check.repoRoot ?? ""); // 归一化源仓真实根路径
  const seenRoots = new Set<string>(normalizedSourceRoot ? [normalizedSourceRoot] : []); // 初始化仓根去重集（含源仓）
  const derivedSourceAlias = suggestUniqueAlias(basenameOfPath(check.repoRoot ?? "") || "source", []); // 推导源服务默认别名用于冲突检测
  const seenAliases = new Set<string>([derivedSourceAlias.toLowerCase()]); // 初始化子仓别名去重集（含源服务别名）
  const additionalRepos: CreateRepoSpec[] = []; // 累积合法 CreateRepoSpec 载荷

  for (const repo of state.selectedAdditionalRepos) { // 逐项校验追加服务草稿
    const normRoot = normalizeRepoRootForCompare(repo.repoRoot); // 归一化当前追加仓路径
    if (!normRoot || seenRoots.has(normRoot)) { // 命中源仓或重复追加仓硬阻断
      return {
        canSubmit: false, // 阻断提交
        blockedReason: "duplicate_repo", // 标记同源重复阻断
        validationMessage: `仓库「${repo.displayName}」与源仓或已选服务重复`, // 明确提示重复仓库
        payload: null, // 无载荷
      }; // 结束重复仓阻断
    } // 结束仓根去重检查
    seenRoots.add(normRoot); // 登记已用仓根

    const alias = repo.alias.trim(); // 裁剪别名
    const baseBranch = repo.baseBranch.trim(); // 裁剪基准分支
    const branch = repo.branch.trim(); // 裁剪目标分支
    if (
      !SafeAliasSchema.safeParse(alias).success || // 校验别名格式
      seenAliases.has(alias.toLowerCase()) || // 校验别名与源仓及其他追加仓不重名
      !SafeBranchNameSchema.safeParse(baseBranch).success || // 校验基准分支格式
      !SafeBranchNameSchema.safeParse(branch).success // 校验目标分支格式
    ) {
      return {
        canSubmit: false, // 阻断提交
        blockedReason: "invalid_additional_repo", // 标记追加服务字段不合法
        validationMessage: `追加服务「${repo.displayName}」的别名或分支配置不合法或存在重名`, // 明确错误提示
        payload: null, // 无载荷
      }; // 结束追加服务字段阻断
    } // 结束字段校验
    seenAliases.add(alias.toLowerCase()); // 登记已用别名

    additionalRepos.push({ // 组装标准 CreateRepoSpec 条目
      projectId: repo.projectId, // 归属项目 ID
      repoRoot: repo.repoRoot, // 物理仓根
      alias, // 子仓别名
      baseBranch, // 基准分支
      branch, // 目标分支
    }); // 结束条目追加
  } // 结束追加服务遍历

  const expectedHeadSha = // 仅当预检返回合法 40 位十六进制 SHA 时透传 expectedHeadSha
    check.headSha && HEAD_SHA_40_RE.test(check.headSha.trim())
      ? check.headSha.trim()
      : undefined;

  const hasValidSelectedAgent = Boolean( // 校验选中的候选源会话仍在最新预检候选列表中
    state.selectedSourceAgentId &&
      check.candidateAgents.some((agent) => agent.agentId === state.selectedSourceAgentId),
  ); // 结束候选有效性核对

  const handoff = // 按用户勾选与候选会话存在性构造 Handoff 载荷
    state.handoffEnabled && hasValidSelectedAgent && state.selectedSourceAgentId
      ? { enabled: true, sourceAgentId: state.selectedSourceAgentId } // 启用并透传所选源会话 ID
      : { enabled: false }; // 无候选或手工取消时显式关闭走 skipped

  const payload: UpgradeToMultiRepoRawInput = { // 构造符合 CONTRACT-MRS001-05 的完整提交载荷
    sourceWorkspaceId: state.sourceWorkspaceId, // 源原生单仓工作区 ID
    title, // 新多仓展示标题
    slug, // 新多仓目录 slug
    sourceAlias: derivedSourceAlias, // 显式传递已校验无冲突的源服务别名
    sourceBranch, // 基于源 HEAD 新建的特性分支名
    ...(expectedHeadSha ? { expectedHeadSha } : {}), // 透传预检 HEAD SHA 触发锁内漂移防护
    additionalRepos, // 至少 1 个合法兄弟服务仓
    handoff, // 独立 Handoff 配置
  }; // 结束载荷构造

  return { // 所有校验通过，允许提交升级
    canSubmit: true, // 解锁提交按钮
    blockedReason: null, // 无阻断原因
    validationMessage: null, // 无错误提示
    payload, // 返回可执行 RPC 载荷
  }; // 结束放行结果
} // 结束 evaluateUpgradeSubmission

/**
 * 改动原因：MRS-001 F2 P1-07 定义升级/重试提交异步守卫实时上下文结构；
 * 业务背景：统一捕获弹窗挂载态、开关态、当前源工作区 ID 与递增提交代次，供 await 恢复点判断是否仍可修改局部状态与触发导航；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx、tests/upgrade-to-multi-repo-modal.test.ts。
 */
export interface UpgradeAsyncSubmitContext { // 导出异步提交守卫实时上下文接口
  readonly epoch: number; // 当前有效提交代次（关窗/卸载/切换源工作区/新提交均递增）
  readonly mounted: boolean; // 组件当前是否处于挂载态
  readonly open: boolean; // 弹窗当前是否处于打开态
  readonly sourceWorkspaceId: string | null; // 当前弹窗锁定的源工作区 ID
} // 结束 UpgradeAsyncSubmitContext

/**
 * 改动原因：MRS-001 F2 P1-07 定义单次异步提交（升级或重试移交）签发的代次票据结构；
 * 业务背景：在发起 upgradeToMultiRepo 或 retryUpgradeHandoff 前绑定本次提交代次与源工作区，恢复后比对一致性；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx、tests/upgrade-to-multi-repo-modal.test.ts。
 */
export interface UpgradeAsyncSubmitTicket { // 导出单次异步提交票据接口
  readonly epoch: number; // 发起提交时绑定的代次编号
  readonly sourceWorkspaceId: string; // 发起提交时锁定的源工作区 ID
} // 结束 UpgradeAsyncSubmitTicket

/**
 * 改动原因：MRS-001 F2 P1-07 校验异步提交/重试回包是否仍允许作用于当前弹窗（async-ui-stale-write-guard）；
 * 业务背景：覆盖 epoch、mounted、open 与 sourceWorkspaceId 四维一致性，任一条件失效均严禁修改局部状态、调用 onUpgraded/toast/onOpenChange(false) 或导航；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx、tests/upgrade-to-multi-repo-modal.test.ts。
 */
export function shouldApplyUpgradeSubmitResult( // 导出提交回包生效资格校验纯函数
  current: UpgradeAsyncSubmitContext, // await 恢复时刻读取的最新弹窗上下文
  ticket: UpgradeAsyncSubmitTicket | null | undefined, // 发起提交时签发的代次票据
): boolean { // 返回 true 表示仍允许执行当前弹窗副作用，false 表示过期必须拦截
  if (!ticket || !ticket.sourceWorkspaceId) return false; // 缺少有效票据直接拦截
  return ( // 四维条件必须全部成立才允许回写与导航
    current.mounted && // 1) 组件仍在挂载态
    current.open && // 2) 弹窗仍处于打开态
    current.sourceWorkspaceId !== null && // 3) 当前源工作区非空
    current.sourceWorkspaceId === ticket.sourceWorkspaceId && // 4) 源工作区未切换
    current.epoch === ticket.epoch // 5) 提交代次未被关窗/卸载/切目标/新请求取代
  ); // 结束四维一致性判断
} // 结束 shouldApplyUpgradeSubmitResult

/**
 * 改动原因：MRS-001 F2 P1-07 创建零 React 依赖的异步提交代次守卫控制器；
 * 业务背景：为组件与纯单测提供统一语义的代次递增、关窗/切目标同步、卸载失效与票据校验能力；
 * 影响范围：upgrade-to-multi-repo-model.ts、tests/upgrade-to-multi-repo-modal.test.ts。
 */
export function createAsyncSubmitGuard( // 导出异步提交代次守卫工厂
  initial: Partial<UpgradeAsyncSubmitContext> = {}, // 可选初始上下文覆盖
) { // 返回可控守卫对象
  let ctx: UpgradeAsyncSubmitContext = { // 初始化内部可变上下文快照
    epoch: initial.epoch ?? 0, // 初始提交代次
    mounted: initial.mounted ?? true, // 默认已挂载
    open: initial.open ?? false, // 默认未打开
    sourceWorkspaceId: initial.sourceWorkspaceId ?? null, // 默认无源工作区
  }; // 结束初始上下文

  return { // 暴露受控状态操作与查询方法
    getContext: (): UpgradeAsyncSubmitContext => ctx, // 读取当前只读上下文快照
    sync: (next: { readonly open: boolean; readonly sourceWorkspaceId: string | null }): number => { // 同步弹窗显隐与源工作区变化，关窗/重开/切目标均递增代次
      const normalizedSource = next.sourceWorkspaceId?.trim() || null; // 规范化源工作区 ID
      const changed = ctx.open !== next.open || ctx.sourceWorkspaceId !== normalizedSource || !next.open; // 关窗或目标/显隐变动均需失效旧提交
      ctx = { // 更新上下文快照
        ...ctx, // 保留挂载态
        epoch: changed ? ctx.epoch + 1 : ctx.epoch, // 递增代次失效在途提交
        open: next.open, // 更新打开状态
        sourceWorkspaceId: normalizedSource, // 更新锁定源工作区
      }; // 结束上下文更新
      return ctx.epoch; // 返回最新代次
    }, // 结束 sync
    invalidate: (): number => { // 主动递增代次失效全部在途提交
      ctx = { ...ctx, epoch: ctx.epoch + 1 }; // 仅递增代次
      return ctx.epoch; // 返回新代次
    }, // 结束 invalidate
    unmount: (): number => { // 组件卸载时置 mounted=false、open=false 并递增代次
      ctx = { ...ctx, mounted: false, open: false, epoch: ctx.epoch + 1 }; // 彻底失效全部在途异步任务
      return ctx.epoch; // 返回最新代次
    }, // 结束 unmount
    beginSubmit: (sourceWorkspaceId: string): UpgradeAsyncSubmitTicket | null => { // 发起新提交并签发独占代次票据
      const normalizedSource = sourceWorkspaceId.trim(); // 规范化源工作区 ID
      if (!ctx.mounted || !ctx.open || !normalizedSource || ctx.sourceWorkspaceId !== normalizedSource) { // 非法或非活跃上下文拒绝签发
        return null; // 返回 null 阻止发起
      } // 结束前置校验
      ctx = { ...ctx, epoch: ctx.epoch + 1 }; // 递增代次使同源旧提交失效
      return { epoch: ctx.epoch, sourceWorkspaceId: normalizedSource }; // 返回本次提交票据
    }, // 结束 beginSubmit
    isActive: (ticket: UpgradeAsyncSubmitTicket | null | undefined): boolean => // 校验票据当前是否仍有效
      shouldApplyUpgradeSubmitResult(ctx, ticket), // 复用统一纯函数判定
  }; // 结束守卫方法对象
} // 结束 createAsyncSubmitGuard

/**
 * 改动原因：MRS-001 F2 P1-07 抽离受代次守卫保护的单仓升级提交异步编排器，供 UpgradeToMultiRepoModal 与延迟 Promise 单测共用同一生产路径；
 * 业务背景：await upgradeToMultiRepo(...) 恢复后允许无害刷新全局多仓列表缓存，但在修改局部状态、调用 onUpgraded/toast 或导航前严格校验提交代次与预检令牌仍有效；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx、tests/upgrade-to-multi-repo-modal.test.ts。
 */
export async function executeGuardedUpgradeSubmit(params: { // 导出受代次守卫的升级提交编排函数
  readonly getContext: () => UpgradeAsyncSubmitContext; // 读取实时挂载/打开/目标/代次上下文
  readonly ticket: UpgradeAsyncSubmitTicket; // 提交开始时签发的代次票据
  readonly submitToken: PreUpgradeRequestToken; // 提交开始时绑定的预检令牌
  readonly getState: () => UpgradeModalState; // 读取当前最新状态机快照
  readonly runRpc: () => Promise<UpgradeToMultiRepoOutput>; // 实际执行的 upgradeToMultiRepo RPC 调用
  readonly onInvalidateGlobalCache: () => void; // 无害刷新全局 MULTI_REPO_WORKSPACES_QUERY_KEY 缓存回调
  readonly onApplyState: (next: UpgradeModalState) => void; // 仅有效代次才调用的局部状态回写回调
  readonly onUpgraded?: (result: UpgradeToMultiRepoOutput) => void; // 仅有效代次才调用的外层升级成功回调
  readonly onToast: (message: string, variant: "info" | "success") => void; // 仅有效代次才调用的提示回调
  readonly onEnterWorkspace: (workspaceId: string, newAgentId?: string) => void; // 仅有效代次才调用的关窗与导航回调
}): Promise<{ readonly applied: boolean; readonly outcome: "applied_success" | "applied_partial" | "applied_error" | "stale_ignored" }> { // 返回本次提交回包处理结论
  let result: UpgradeToMultiRepoOutput; // 改动原因：MOB001-T02 将 RPC 异常捕获与后置导航隔离；业务背景：防止跳转抛错落入 RPC catch 把已成功升级误标为 error；影响范围：executeGuardedUpgradeSubmit
  try { // 执行升级 RPC 并守卫 await 恢复点
    result = await params.runRpc(); // 等待服务端完成单仓升级与独立 Handoff
  } catch (err) { // 捕获锁内复验或 RPC 失败（含 [SOURCE_HEAD_CHANGED] / [SOURCE_WORKSPACE_DIRTY]）
    if ( // 异常恢复点同样严格校验代次上下文与令牌，防止旧错误覆写当前弹窗
      !shouldApplyUpgradeSubmitResult(params.getContext(), params.ticket) || // 关窗/卸载/切目标直接丢弃
      !isPreUpgradeTokenActive(params.getState(), params.submitToken) // 令牌过期直接丢弃
    ) {
      return { applied: false, outcome: "stale_ignored" }; // 丢弃过期异常
    } // 结束过期异常拦截
    const nextState = applyUpgradeSubmitFailure(params.getState(), params.submitToken, err); // 计算失败或 head_changed 状态
    params.onApplyState(nextState); // 回写当前有效弹窗报错
    return { applied: true, outcome: "applied_error" }; // 返回已应用错误结论
  } // 结束升级 RPC try/catch

  params.onInvalidateGlobalCache(); // 无论弹窗是否已关/卸载，服务端新多仓已落盘，允许无害刷新全局列表缓存

  if ( // await 恢复点双守卫：提交代次上下文与状态机令牌必须同时有效
    !shouldApplyUpgradeSubmitResult(params.getContext(), params.ticket) || // 关窗/卸载/切目标/代次失效即短路
    !isPreUpgradeTokenActive(params.getState(), params.submitToken) // 状态机代际失效亦短路
  ) {
    return { applied: false, outcome: "stale_ignored" }; // 严禁修改局部状态、调用 onUpgraded/toast 或导航
  } // 结束过期回包拦截

  const nextState = applyUpgradeSubmitSuccess(params.getState(), params.submitToken, result); // 计算最新状态机快照
  params.onApplyState(nextState); // 回写当前有效弹窗局部状态
  params.onUpgraded?.(result); // 仅在当前弹窗有效时通知外层刷新

  if (result.handoff.status === "failed") { // 部分成功分支：保留弹窗展示重试移交与直接进入新多仓
    params.onToast("新多仓已创建，但会话移交失败，可重试移交或直接进入", "info"); // 友好提示部分成功
    return { applied: true, outcome: "applied_partial" }; // 返回部分成功结论
  } // 结束部分成功分支

  params.onToast( // 完全成功分支提示
    result.handoff.status === "succeeded"
      ? "已升级为多仓工作区并完成会话移交"
      : "已升级为多仓工作区",
    "success",
  ); // 弹出成功提示
  try { // 改动原因：MOB001-T02 独立隔离完全成功后的进入工作区导航；业务背景：跳转失败绝不可回滚状态机或触发重提升级；影响范围：executeGuardedUpgradeSubmit
    params.onEnterWorkspace(result.workspaceId, result.handoff.newAgentId); // 关闭当前有效弹窗并导航进入新多仓/新 Lead
  } catch { // 忽略后置导航抛错对升级结果的影响（调用方已负责关窗、刷新列表与提示）
  } // 结束导航隔离
  return { applied: true, outcome: "applied_success" }; // 返回完全成功结论
} // 结束 executeGuardedUpgradeSubmit

/**
 * 改动原因：MRS-001 F2 P1-07 抽离受代次守卫保护的重试移交异步编排器，供 UpgradeToMultiRepoModal 与延迟 Promise 单测共用同一生产路径；
 * 业务背景：await retryUpgradeHandoff(...) 恢复后允许无害刷新全局多仓缓存，但仅当代次上下文与令牌有效时才允许更新局部状态、弹 toast、关窗与导航；
 * 影响范围：upgrade-to-multi-repo-model.ts、UpgradeToMultiRepoModal.tsx、tests/upgrade-to-multi-repo-modal.test.ts。
 */
export async function executeGuardedRetryHandoff(params: { // 导出受代次守卫的重试移交编排函数
  readonly getContext: () => UpgradeAsyncSubmitContext; // 读取实时挂载/打开/目标/代次上下文
  readonly ticket: UpgradeAsyncSubmitTicket; // 重试开始时签发的代次票据
  readonly submitToken: PreUpgradeRequestToken; // 绑定的预检令牌
  readonly getState: () => UpgradeModalState; // 读取当前最新状态机快照
  readonly runRpc: () => Promise<RetryUpgradeHandoffOutput>; // 实际执行的 retryUpgradeHandoff RPC 调用
  readonly onInvalidateGlobalCache: () => void; // 无害刷新全局多仓列表缓存回调
  readonly onApplyState: (next: UpgradeModalState) => void; // 仅有效代次才调用的局部状态回写回调
  readonly onToast: (message: string, variant: "info" | "success") => void; // 仅有效代次才调用的提示回调
  readonly onEnterWorkspace: (workspaceId: string, newAgentId?: string) => void; // 仅有效代次才调用的关窗与导航回调
}): Promise<{ readonly applied: boolean; readonly outcome: "applied_success" | "applied_partial" | "applied_error" | "stale_ignored" }> { // 返回本次重试回包处理结论
  let retryResult: RetryUpgradeHandoffOutput; // 改动原因：MOB001-T02 将重试 RPC 异常捕获与后置导航隔离；业务背景：重试移交成功后即使导航抛错也不可回写 retryError；影响范围：executeGuardedRetryHandoff
  try { // 执行重试移交 RPC 并守卫 await 恢复点
    retryResult = await params.runRpc(); // 等待服务端幂等重试返回
  } catch (err) { // 捕获重试异常并做代次守卫
    if ( // 异常恢复点严禁过期错误覆写当前弹窗
      !shouldApplyUpgradeSubmitResult(params.getContext(), params.ticket) || // 关窗/卸载/切目标即拦截
      !isPreUpgradeTokenActive(params.getState(), params.submitToken) // 令牌过期即拦截
    ) {
      return { applied: false, outcome: "stale_ignored" }; // 丢弃过期异常
    } // 结束过期拦截
    const nextState = applyRetryUpgradeHandoffFailure(params.getState(), params.submitToken, err); // 回到 partial_success 并展示报错
    params.onApplyState(nextState); // 回写局部错误状态
    return { applied: true, outcome: "applied_error" }; // 返回已应用错误结论
  } // 结束重试 RPC try/catch

  params.onInvalidateGlobalCache(); // 无论当前弹窗是否关闭，允许无害刷新全局多仓列表缓存

  if ( // await 恢复点双守卫：代次上下文与令牌任一失效均严禁修改局部状态或导航
    !shouldApplyUpgradeSubmitResult(params.getContext(), params.ticket) || // 关窗/卸载/切目标即拦截
    !isPreUpgradeTokenActive(params.getState(), params.submitToken) // 令牌过期即拦截
  ) {
    return { applied: false, outcome: "stale_ignored" }; // 拦截过期重试响应
  } // 结束过期拦截

  const nextState = applyRetryUpgradeHandoffSuccess(params.getState(), params.submitToken, retryResult); // 更新重试状态机
  params.onApplyState(nextState); // 回写当前有效弹窗局部状态

  if (retryResult.handoff.status === "succeeded") { // 重试成功且代次仍有效时提示并跳转新 Lead 会话
    params.onToast("会话移交重试成功，正在进入新多仓工作区", "success"); // 弹出成功提示
    try { // 改动原因：MOB001-T02 独立隔离重试移交成功后的进入工作区导航；业务背景：确保导航失败不污染已成功的移交状态；影响范围：executeGuardedRetryHandoff
      params.onEnterWorkspace(retryResult.targetWorkspaceId, retryResult.handoff.newAgentId); // 关闭弹窗并导航
    } catch { // 忽略后置导航抛错对移交成功状态的影响（调用方已负责关窗、刷新与提示）
    } // 结束导航隔离
    return { applied: true, outcome: "applied_success" }; // 返回重试成功结论
  } // 结束成功跳转分支

  return { applied: true, outcome: "applied_partial" }; // 仍失败时停留部分成功视图
} // 结束 executeGuardedRetryHandoff
