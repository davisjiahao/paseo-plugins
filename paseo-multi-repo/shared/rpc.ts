import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  externalTaskFeedItemSchema,
  externalTaskOpenTargetSchema,
} from "./external-task-feed-contract";
import {
  AbandonEmptyWorkspaceInputSchema, // 改动原因：引入 MRA-002 放弃空多仓入参 Schema；业务背景：定义 abandonEmptyWorkspaceRpc；影响范围：shared/rpc.ts
  AbandonEmptyWorkspaceOutputSchema, // 引入放弃空多仓出参 Schema
  AiCancelJobInputSchema, // 改动原因：引入 MRA-001 取消任务入参 Schema（CONTRACT-MRA001-04）；业务背景：定义独立具名 RPC；影响范围：shared/rpc.ts
  AiCancelJobOutputSchema, // 引入取消任务出参 Schema（CONTRACT-MRA001-04）
  AiPlanEventSchema, // 引入规划流事件 Schema（CONTRACT-MRA001-01）
  AiPlanHydrateInputSchema, // 引入水合入参 Schema（CONTRACT-MRA001-02）
  AiPlanHydrateOutputSchema, // 引入水合出参 Schema（CONTRACT-MRA001-02）
  AiPlanWatchInputSchema, // 引入规划订阅入参 Schema（CONTRACT-MRA001-01）
  AiProvisionEventSchema, // 引入落盘流事件 Schema（CONTRACT-MRA001-03）
  AiProvisionWatchInputSchema, // 引入落盘订阅入参 Schema（CONTRACT-MRA001-03）
  AiResendLeadInputSchema, // 引入重发 Lead 入参 Schema（CONTRACT-MRA001-05）
  AiResendLeadOutputSchema, // 引入重发 Lead 出参 Schema（CONTRACT-MRA001-05）
  ApproveAndCommitPlanInputSchema, // 改动原因：引入 MRA-002 确认提案并后台建仓入参 Schema；业务背景：定义 approveAndCommitPlanRpc；影响范围：shared/rpc.ts
  ApproveAndCommitPlanOutputSchema, // 引入确认提案并后台建仓出参 Schema
  AssistantGetRepoStandardsInputSchema, // V2：常驻个人助理按需取回与核对逐仓规范入参 Schema
  AssistantGetRepoStandardsOutputSchema, // V2：常驻个人助理逐仓规范出参 Schema
  AssistantManageProjectInputSchema, // V2：常驻个人助理受控项目管理（授权/绑定执行者/更新进度/事件对账）入参 Schema
  AssistantManageProjectOutputSchema, // V2：常驻个人助理受控项目管理出参 Schema
  AssistantPlanWorkspaceInputSchema, // 常驻个人助理受限空多仓规划入口入参 Schema
  AssistantPlanWorkspaceOutputSchema, // 常驻个人助理受限空多仓规划入口出参 Schema
  AssistantProjectEventSchema, // V2：常驻个人助理关键事件实时推送 Schema
  AssistantQueryWorkspaceInputSchema, // 常驻个人助理受限只读查询入口入参 Schema
  AssistantQueryWorkspaceOutputSchema, // 常驻个人助理受限只读查询入口出参 Schema
  AssistantRouteTaskInputSchema, // V2：常驻个人助理结构化四路路由入参 Schema
  AssistantRouteTaskOutputSchema, // V2：常驻个人助理结构化四路路由出参 Schema
  AssistantWatchEventsInputSchema, // V2：常驻个人助理事件订阅入参 Schema
  AttachRepoInputSchema,
  AttachRepoOutputSchema,
  BatchCommitInputSchema, // 引入 Phase 2 跨仓批量提交入参 Schema（CONTRACT-MRP2001-02）
  BatchCommitOutputSchema, // 引入 Phase 2 跨仓批量提交出参 Schema（CONTRACT-MRP2001-02）
  BranchListSchema,
  BrowseDirectoryInputSchema, // 引入目录浏览入参 Schema（CONTRACT-MRW001-01）
  BrowseDirectoryOutputSchema, // 引入目录浏览出参 Schema（CONTRACT-MRW001-01）
  CancelBatchAttachInputSchema, // 改动原因：引入 MRA-002 取消后台建仓入参 Schema；业务背景：定义 cancelBatchAttachRpc；影响范围：shared/rpc.ts
  CancelBatchAttachOutputSchema, // 引入取消后台建仓出参 Schema
  CreateWorkspaceInputSchema,
  CreateWorkspaceOutputSchema,
  DetachRepoInputSchema,
  DetachRepoOutputSchema,
  DropPendingMemberInputSchema,
  DropPendingMemberOutputSchema,
  FileDiffSchema,
  FileDiffScopeSchema,
  GetPlanningStateInputSchema, // 改动原因：引入 MRA-002 查询规划状态入参 Schema；业务背景：定义 getPlanningStateRpc；影响范围：shared/rpc.ts
  GetPlanningStateOutputSchema, // 引入查询规划状态出参 Schema
  GetRepoPrFeedbackInputSchema,
  GitActionInputSchema, // 引入 Phase 2 单仓 Git 写操作入参 Schema（CONTRACT-MRP2001-01）
  GitActionOutputSchema, // 引入 Phase 2 单仓 Git 写操作出参 Schema（CONTRACT-MRP2001-01）
  ListMultiRepoWorkspacesInputSchema,
  ListMultiRepoWorkspacesOutputSchema,
  PlanningProgressEventSchema, // 改动原因：引入 MRA-002 规划与建仓实时进度事件 Schema；业务背景：定义 watchPlanningProgressSubscription；影响范围：shared/rpc.ts
  PreArchiveCheckSchema,
  PrFeedbackResultSchema,
  PreDetachCheckInputSchema, // 改动原因：引入 MRS-001 移除前安全预检入参 Schema（CONTRACT-MRS001-03）；业务背景：定义 preDetachCheckRpc；影响范围：shared/rpc.ts
  PreDetachCheckOutputSchema, // 改动原因：引入 MRS-001 移除前安全预检出参 Schema（CONTRACT-MRS001-03）；业务背景：定义 preDetachCheckRpc；影响范围：shared/rpc.ts
  PreUpgradeCheckInputSchema, // 改动原因：引入 MRS-001 单仓升级预检入参 Schema（CONTRACT-MRS001-07）；业务背景：定义 preUpgradeCheckRpc；影响范围：shared/rpc.ts
  PreUpgradeCheckOutputSchema, // 改动原因：引入 MRS-001 单仓升级预检出参 Schema（CONTRACT-MRS001-07）；业务背景：定义 preUpgradeCheckRpc；影响范围：shared/rpc.ts
  ProbeGitRepoInputSchema, // 引入 Git 探测入参 Schema（CONTRACT-MRW001-02）
  ProbeGitRepoOutputSchema, // 引入 Git 探测出参 Schema（CONTRACT-MRW001-02）
  RecommendMelosProjectInputSchema, // Task-First Wave 1：开工确认卡自动推荐 Melos 项目入参 Schema
  RecommendMelosProjectOutputSchema, // Task-First Wave 1：开工确认卡自动推荐 Melos 项目出参 Schema
  RegisterProjectInputSchema, // 引入项目注册入参 Schema（CONTRACT-MRW001-03）
  RegisterProjectOutputSchema, // 引入项目注册出参 Schema（CONTRACT-MRW001-03）
  RepoChangesSchema,
  RetryPlanningSessionInputSchema, // 改动原因：引入 MRA-002 重试规划/Lead 会话入参 Schema；业务背景：定义 retryPlanningSessionRpc；影响范围：shared/rpc.ts
  RetryPlanningSessionOutputSchema, // 引入重试规划/Lead 会话出参 Schema
  RetryPendingMemberInputSchema,
  RetryPendingMemberOutputSchema,
  RetryUpgradeHandoffInputSchema, // 改动原因：引入 MRS-001 重试 Handoff 入参 Schema（CONTRACT-MRS001-05）；业务背景：定义 retryUpgradeHandoffRpc；影响范围：shared/rpc.ts
  RetryUpgradeHandoffOutputSchema, // 改动原因：引入 MRS-001 重试 Handoff 出参 Schema（CONTRACT-MRS001-05）；业务背景：定义 retryUpgradeHandoffRpc；影响范围：shared/rpc.ts
  SetBaseBranchInputSchema, // 引入 Phase 2 切换对比基准入参 Schema（CONTRACT-MRP2001-03）
  SetBaseBranchOutputSchema, // 引入 Phase 2 切换对比基准出参 Schema（CONTRACT-MRP2001-03）
  SetFileReviewedInputSchema, // 引入 Phase 2 文件已阅标记入参 Schema（CONTRACT-MRP2001-04）
  SetFileReviewedOutputSchema, // 引入 Phase 2 文件已阅标记出参 Schema（CONTRACT-MRP2001-04）
  StartAiSessionPlanningInputSchema, // 改动原因：引入 MRA-002 秒建空多仓并启动规划会话入参 Schema；业务背景：定义 startAiSessionPlanningRpc；影响范围：shared/rpc.ts
  StartAiSessionPlanningOutputSchema, // 引入秒建空多仓出参 Schema
  SupplementPlanningRequirementInputSchema, // 改动原因：引入 MRA-002 补充需求正文入参 Schema；业务背景：定义 supplementPlanningRequirementRpc；影响范围：shared/rpc.ts
  SupplementPlanningRequirementOutputSchema, // 引入补充需求正文出参 Schema
  TopologyChangedEventSchema, // 改动原因：引入 MRS-001 结构化拓扑变更事件 Schema（CONTRACT-MRS001-06）；业务背景：定义 watchTopologySubscription；影响范围：shared/rpc.ts
  UnlockPlanningSessionInputSchema, // 引入跳过拉仓并解锁规划会话入参 Schema
  UnlockPlanningSessionOutputSchema, // 引入跳过拉仓并解锁规划会话出参 Schema
  UpgradeToMultiRepoInputSchema, // 改动原因：引入 MRS-001 单仓升级入参 Schema（CONTRACT-MRS001-05）；业务背景：定义 upgradeToMultiRepoRpc；影响范围：shared/rpc.ts
  UpgradeToMultiRepoOutputSchema, // 改动原因：引入 MRS-001 单仓升级出参 Schema（CONTRACT-MRS001-05）；业务背景：定义 upgradeToMultiRepoRpc；影响范围：shared/rpc.ts
  WatchPlanningProgressInputSchema, // 改动原因：引入 MRA-002 规划进度订阅入参 Schema；业务背景：定义 watchPlanningProgressSubscription；影响范围：shared/rpc.ts
  WorkspaceSummarySchema,
} from "./schema";

/**
 * 一期全部 RPC 与 Subscription 契约定义。
 * 注意：`@getpaseo/plugin` 校验 RPC/Subscription 名称仅允许小写字母、数字及 `._-`（`/^[a-z][a-z0-9._-]*$/`），
 * 因此传输名统一采用 `multi_repo.<snake_case>`。
 */

export const listBranchesRpc = defineRpc({
  name: "multi_repo.list_branches",
  input: z.object({
    repoRoot: z.string().min(1),
  }),
  output: BranchListSchema,
});

export const listMultiRepoWorkspacesRpc = defineRpc({
  name: "multi_repo.list_multi_repo_workspaces",
  input: ListMultiRepoWorkspacesInputSchema,
  output: ListMultiRepoWorkspacesOutputSchema,
});

export const createWorkspaceRpc = defineRpc({
  name: "multi_repo.create_workspace",
  input: CreateWorkspaceInputSchema,
  output: CreateWorkspaceOutputSchema,
});

export const attachRepoRpc = defineRpc({
  name: "multi_repo.attach_repo",
  input: AttachRepoInputSchema,
  output: AttachRepoOutputSchema,
});

export const detachRepoRpc = defineRpc({
  name: "multi_repo.detach_repo",
  input: DetachRepoInputSchema,
  output: DetachRepoOutputSchema,
});

export const preArchiveCheckRpc = defineRpc({
  name: "multi_repo.pre_archive_check",
  input: z.object({
    workspaceId: z.string().min(1),
  }),
  output: PreArchiveCheckSchema,
});

export const getWorkspaceSummaryRpc = defineRpc({
  name: "multi_repo.get_workspace_summary",
  input: z.object({
    workspaceId: z.string().min(1),
  }),
  output: WorkspaceSummarySchema,
});

export const watchSummarySubscription = defineSubscription({
  name: "multi_repo.watch_summary",
  input: z.object({
    workspaceId: z.string().min(1),
  }),
  event: WorkspaceSummarySchema,
});

export const getRepoChangesRpc = defineRpc({
  name: "multi_repo.get_repo_changes",
  input: z.object({
    workspaceId: z.string().min(1),
    repoId: z.string().min(1).optional(),
  }),
  output: RepoChangesSchema,
});

export const getFileDiffRpc = defineRpc({
  name: "multi_repo.get_file_diff",
  input: z.object({
    workspaceId: z.string().min(1),
    repoId: z.string().min(1),
    path: z.string().min(1),
    scope: FileDiffScopeSchema,
    commitSha: z.string().min(1).optional(),
    maxLines: z.number().int().positive().max(20_000).default(1500),
  }),
  output: FileDiffSchema,
});

/** 单个目录解析出的真实 Git 仓库归属信息（公共 .git 目录绝对路径与仓库展示名）。 */
export const GitProjectInfoSchema = z.object({
  commonDir: z.string().min(1), // git rev-parse --git-common-dir 绝对路径，用于合并同一仓库的不同 worktree
  repoName: z.string().min(1), // 真实 git 仓库展示名，替代 Paseo 随机 worktree hash 名
});

export type GitProjectInfo = z.infer<typeof GitProjectInfoSchema>;

/** 批量解析单仓工作区目录真实 Git 归属项目的只读 RPC（供侧边栏按项目分组与展示真实仓库名）。 */
export const resolveGitProjectsRpc = defineRpc({
  name: "multi_repo.resolve_git_projects",
  input: z.object({
    dirs: z.array(z.string()), // 待探测工作区目录列表，由服务端统一去重并截断上限
  }),
  output: z.object({
    projects: z.record(z.string(), GitProjectInfoSchema.nullable()), // 非 git 目录或探测失败返回 null
  }),
});

/**
 * 浏览目标主机本地目录并返回快捷根目录与 Git 仓标记的独立只读 RPC（DEC-MRW001-01，不改动 multiRepoContracts 既有 10 项）。
 */
export const browseDirectoryRpc = defineRpc({ // 声明目录浏览 RPC 契约，供 AddProjectModal 复用
  name: "multi_repo.browse_directory", // 严格遵循 multi_repo.<snake_case> 传输命名规范
  input: BrowseDirectoryInputSchema, // 绑定目录浏览入参 Schema
  output: BrowseDirectoryOutputSchema, // 绑定目录浏览出参 Schema
}); // 结束 browseDirectoryRpc 定义

/**
 * 探测目标主机本地路径是否为合法 Git 仓、子目录及是否已注册的独立只读 RPC（DEC-MRW001-01）。
 */
export const probeGitRepoRpc = defineRpc({ // 声明 Git 仓库探测 RPC 契约，供 AddProjectModal 防抖实时校验
  name: "multi_repo.probe_git_repo", // 严格遵循 multi_repo.<snake_case> 传输命名规范
  input: ProbeGitRepoInputSchema, // 绑定探测入参 Schema
  output: ProbeGitRepoOutputSchema, // 绑定探测出参 Schema
}); // 结束 probeGitRepoRpc 定义

/**
 * 将本地 Git 仓库以 Fail-Closed 校验并幂等注册至当前 Paseo 实例的独立 RPC（DEC-MRW001-01）。
 */
export const registerProjectRpc = defineRpc({ // 声明项目注册 RPC 契约，供向导/追加仓库/仓库组三处入口复用
  name: "multi_repo.register_project", // 严格遵循 multi_repo.<snake_case> 传输命名规范
  input: RegisterProjectInputSchema, // 绑定注册入参 Schema
  output: RegisterProjectOutputSchema, // 绑定注册出参 Schema
}); // 结束 registerProjectRpc 定义

/**
 * CONTRACT-MRP2001-01：单仓 Git 写操作独立具名 RPC（Stage/Unstage/Discard 文件与 Hunk、Commit/Amend/Push），不改动 multiRepoContracts 既有 10 项。
 */
export const gitActionRpc = defineRpc({ // 声明单仓 Git 写操作独立 RPC 契约（DEC-MRP2001-01）
  name: "multi_repo.git_action", // 严格遵循 multi_repo.<snake_case> 传输命名规范
  input: GitActionInputSchema, // 绑定 8 类写动作判别联合入参 Schema
  output: GitActionOutputSchema, // 绑定含分步 Commit/Push 结果的出参 Schema
}); // 结束 gitActionRpc 定义

/**
 * CONTRACT-MRP2001-02：跨仓批量提交独立具名 RPC（逐仓独立执行、不跨仓回滚、不隐式 Push）。
 */
export const batchCommitRpc = defineRpc({ // 声明跨仓批量提交独立 RPC 契约（DEC-MRP2001-01）
  name: "multi_repo.batch_commit", // 严格遵循 multi_repo.<snake_case> 传输命名规范
  input: BatchCommitInputSchema, // 绑定批量提交入参 Schema
  output: BatchCommitOutputSchema, // 绑定逐仓明细结果出参 Schema
}); // 结束 batchCommitRpc 定义

/**
 * CONTRACT-MRP2001-03：切换子仓对比基准分支独立具名 RPC（仅改元数据不动工作树并广播 metaFingerprint）。
 */
export const setBaseBranchRpc = defineRpc({ // 声明切换对比基准独立 RPC 契约（DEC-MRP2001-01）
  name: "multi_repo.set_base_branch", // 严格遵循 multi_repo.<snake_case> 传输命名规范
  input: SetBaseBranchInputSchema, // 绑定切换对比基准入参 Schema
  output: SetBaseBranchOutputSchema, // 绑定最新元数据快照出参 Schema
}); // 结束 setBaseBranchRpc 定义

/**
 * CONTRACT-MRP2001-04：文件已阅状态切换独立具名 RPC（流式 worktreeHash 双写并广播 metaFingerprint）。
 */
export const setFileReviewedRpc = defineRpc({ // 声明文件已阅标记独立 RPC 契约（DEC-MRP2001-01）
  name: "multi_repo.set_file_reviewed", // 严格遵循 multi_repo.<snake_case> 传输命名规范
  input: SetFileReviewedInputSchema, // 绑定文件已阅入参 Schema
  output: SetFileReviewedOutputSchema, // 绑定最新 reviewedHashes 出参 Schema
}); // 结束 setFileReviewedRpc 定义

/**
 * CONTRACT-MRS001-03：移除成员服务前安全预检独立具名 RPC（不动 multiRepoContracts 原 10 项）。
 */
export const preDetachCheckRpc = defineRpc({ // 改动原因：声明移除成员前安全预检独立 RPC 契约；业务背景：支撑 DetachRepoConfirmModal 预检双维度 Git 安全与活跃进程占用；影响范围：shared/rpc.ts、index.server.ts
  name: "multi_repo.pre_detach_check", // 严格遵循 multi_repo.<snake_case> 传输命名规范
  input: PreDetachCheckInputSchema, // 绑定移除预检入参 Schema
  output: PreDetachCheckOutputSchema, // 绑定移除预检出参 Schema
}); // 结束 preDetachCheckRpc 定义

/**
 * CONTRACT-MRS001-07：存量原生单仓升级前只读权威预检独立具名 RPC。
 */
export const preUpgradeCheckRpc = defineRpc({ // 改动原因：声明原生单仓升级只读预检独立 RPC 契约；业务背景：供 T4 升级弹窗获取权威脏状态/HEAD/分支建议/候选会话；影响范围：shared/rpc.ts
  name: "multi_repo.pre_upgrade_check", // 严格遵循 multi_repo.<snake_case> 传输命名规范
  input: PreUpgradeCheckInputSchema, // 绑定升级预检入参 Schema
  output: PreUpgradeCheckOutputSchema, // 绑定升级预检出参 Schema
}); // 结束 preUpgradeCheckRpc 定义

/**
 * CONTRACT-MRS001-05：存量原生单仓升级为多仓工作区独立具名 RPC。
 */
export const upgradeToMultiRepoRpc = defineRpc({ // 改动原因：声明原生单仓升级多仓独立 RPC 契约；业务背景：供 T4 升级链路锁内复验并新建多仓与独立 Handoff；影响范围：shared/rpc.ts
  name: "multi_repo.upgrade_to_multi_repo", // 严格遵循 multi_repo.<snake_case> 传输命名规范
  input: UpgradeToMultiRepoInputSchema, // 绑定升级提交入参 Schema
  output: UpgradeToMultiRepoOutputSchema, // 绑定升级提交出参 Schema
}); // 结束 upgradeToMultiRepoRpc 定义

/**
 * CONTRACT-MRS001-05：原生单仓升级失败后幂等重试 Handoff 独立具名 RPC。
 */
export const retryUpgradeHandoffRpc = defineRpc({ // 改动原因：声明升级 Handoff 幂等重试独立 RPC 契约；业务背景：供 T4 重试失败交接并严格校验持久化源绑定；影响范围：shared/rpc.ts
  name: "multi_repo.retry_upgrade_handoff", // 严格遵循 multi_repo.<snake_case> 传输命名规范
  input: RetryUpgradeHandoffInputSchema, // 绑定重试入参 Schema
  output: RetryUpgradeHandoffOutputSchema, // 绑定重试出参 Schema
}); // 结束 retryUpgradeHandoffRpc 定义

/**
 * CONTRACT-MRS001-06：零 FS Watcher 全局轻量拓扑变更订阅独立具名契约。
 */
export const watchTopologySubscription = defineSubscription({ // 改动原因：声明全局拓扑变更订阅契约；业务背景：供 T2 注册并供 T3 侧栏单一订阅实时刷新多仓列表；影响范围：shared/rpc.ts
  name: "multi_repo.watch_topology", // 严格遵循 multi_repo.<snake_case> 传输命名规范
  input: z.object({}), // 全局轻量订阅无需入参
  event: TopologyChangedEventSchema, // 推送结构化 TopologyChangedEvent
}); // 结束 watchTopologySubscription 定义

/**
 * 一期聚合导出契约集合，保持既有 10 个核心多仓契约；新增辅助只读 RPC（如 `resolveGitProjectsRpc`）按独立具名导出使用。
 */
export const multiRepoContracts = {
  listBranches: listBranchesRpc,
  listMultiRepoWorkspaces: listMultiRepoWorkspacesRpc,
  createWorkspace: createWorkspaceRpc,
  attachRepo: attachRepoRpc,
  detachRepo: detachRepoRpc,
  preArchiveCheck: preArchiveCheckRpc,
  getWorkspaceSummary: getWorkspaceSummaryRpc,
  watchSummary: watchSummarySubscription,
  getRepoChanges: getRepoChangesRpc,
  getFileDiff: getFileDiffRpc,
} as const;

/**
 * CONTRACT-MRA001-01：AI 需求规划与水合实时流订阅（末尾独立具名导出，严守 multiRepoContracts 既有 10 项不变）。
 */
export const aiPlanWatchSubscription = defineSubscription({ // 声明 AI 规划流订阅契约（DEC-MRA001-07）
  name: "multi_repo.ai_plan_watch", // 严格遵循 multi_repo.<snake_case> 传输命名规范
  input: AiPlanWatchInputSchema, // 绑定规划入参 Schema（1..20000 字符）
  event: AiPlanEventSchema, // 绑定全脱敏规划流事件 Schema
}); // 结束 aiPlanWatchSubscription 定义

/**
 * CONTRACT-MRA001-02：预览页编辑后确定性水合与门控重算独立只读 RPC（本地扫描 + 远端零落盘 ls-remote）。
 */
export const aiPlanHydrateRpc = defineRpc({ // 声明方案水合 RPC 契约（DEC-MRA001-07）
  name: "multi_repo.ai_plan_hydrate", // 严格遵循 multi_repo.<snake_case> 传输命名规范
  input: AiPlanHydrateInputSchema, // 绑定待水合方案与 autoCreate 入参
  output: AiPlanHydrateOutputSchema, // 绑定最新权威方案与门控裁定出参
}); // 结束 aiPlanHydrateRpc 定义

/**
 * CONTRACT-MRA001-03：AI 多仓/单仓工作区落盘、分界点回滚与 Lead 联动实时流订阅。
 */
export const aiProvisionWatchSubscription = defineSubscription({ // 声明 AI 落盘流订阅契约（DEC-MRA001-07）
  name: "multi_repo.ai_provision_watch", // 严格遵循 multi_repo.<snake_case> 传输命名规范
  input: AiProvisionWatchInputSchema, // 绑定落盘订阅入参 Schema
  event: AiProvisionEventSchema, // 绑定全阶段与终态落盘事件 Schema
}); // 结束 aiProvisionWatchSubscription 定义

/**
 * CONTRACT-MRA001-04：按 jobId 幂等取消活跃 AI 规划或落盘任务的独立 RPC。
 */
export const aiCancelJobRpc = defineRpc({ // 声明取消 AI 任务 RPC 契约（DEC-MRA001-07）
  name: "multi_repo.ai_cancel_job", // 严格遵循 multi_repo.<snake_case> 传输命名规范
  input: AiCancelJobInputSchema, // 绑定 jobId 入参
  output: AiCancelJobOutputSchema, // 绑定受理结果与状态反馈出参
}); // 结束 aiCancelJobRpc 定义

/**
 * CONTRACT-MRA001-05：分界点后对已创建唯一 Lead Agent 幂等重发首条需求消息的独立 RPC。
 */
export const aiResendLeadRpc = defineRpc({ // 声明重发 Lead 消息 RPC 契约（DEC-MRA001-07）
  name: "multi_repo.ai_resend_lead", // 严格遵循 multi_repo.<snake_case> 传输命名规范
  input: AiResendLeadInputSchema, // 绑定 workspaceId / leadAgentId / messageId 入参
  output: AiResendLeadOutputSchema, // 绑定重发结果与脱敏错误出参
}); // 结束 aiResendLeadRpc 定义

/**
 * 改动原因：新增普通单仓 / linked worktree 归档前实时只读预检输出 Schema；
 * 业务背景：客户端 SDK 未暴露 dirty/untracked/unpushed 等 Git 脏状态，需服务端实时扫描并汇总活跃会话与风险提示；
 * 影响范围：shared/rpc.ts、server/single-workspace-archive.ts 与 client/wizard/SingleWorkspaceArchiveModal.tsx。
 */
export const SingleWorkspaceArchiveInspectSchema = z.object({ // 定义单仓归档预检结果结构体
  workspaceId: z.string().min(1), // 目标工作区 ID
  workspaceTitle: z.string(), // 工作区展示标题（title 优先，空则回退 name）
  directory: z.string(), // 工作区本地目录路径
  workspaceKind: z.string(), // 工作区类型（worktree / checkout / local_checkout / directory）
  isLinkedWorktree: z.boolean(), // 是否为 Git linked worktree（归档会永久删除磁盘工作树目录）
  directoryExists: z.boolean(), // 磁盘目录当前是否仍存在
  isGitRepo: z.boolean(), // 目标目录是否为合法 Git 仓库
  branch: z.string().nullable(), // 当前分支名（非 Git 或未知时为 null）
  dirtyCount: z.number().int().nonnegative(), // 已跟踪 staged/unstaged/conflict 去重改动文件数
  untrackedCount: z.number().int().nonnegative(), // `-uall` 统计的全部未跟踪新文件数
  unpushedCount: z.number().int().nonnegative(), // 相对 upstream 或远端未推送提交数
  hasUpstream: z.boolean(), // 当前分支是否配置上游跟踪分支
  unarchivedAgentCount: z.number().int().nonnegative(), // 该工作区下未归档会话总数
  runningAgentCount: z.number().int().nonnegative(), // 该工作区下运行中/初始化中会话数
  hasRisk: z.boolean(), // 是否存在任一需要提示的改动、会话或目录风险
  requiresRiskAck: z.boolean(), // 高危 linked worktree 是否必须用户显式勾选风险确认
  warnings: z.array(z.string()), // 中文逐项风险告警明细列表
  sessionScopeNote: z.string().optional(), // 改动原因：保守披露宿主归档会停止全部会话（含后台及宿主内部会话，P1-S5）；业务背景：0.18.2 宿主目录屏蔽 internal 会话而归档含 internal；影响范围：SingleWorkspaceArchiveModal
}); // 结束 SingleWorkspaceArchiveInspectSchema

export type SingleWorkspaceArchiveInspect = z.infer<typeof SingleWorkspaceArchiveInspectSchema>; // 导出单仓预检静态类型供前后端共享

/**
 * 改动原因：新增单仓 / linked worktree 归档只读预检独立具名 RPC（严守 multiRepoContracts 既有 10 项不变）；
 * 业务背景：在确认弹窗打开时向插件安装 Host 实时查询单仓 Git 脏状态与未归档/运行中会话；
 * 影响范围：shared/rpc.ts、index.server.ts 与 SingleWorkspaceArchiveModal.tsx。
 */
export const inspectSingleWorkspaceArchiveRpc = defineRpc({ // 声明单仓归档只读预检 RPC 契约
  name: "multi_repo.inspect_single_workspace_archive", // 遵循 multi_repo.<snake_case> 传输命名规范
  input: z.object({ // 入参仅需目标工作区 ID
    workspaceId: z.string().min(1), // 非空工作区 ID
  }), // 结束入参定义
  output: SingleWorkspaceArchiveInspectSchema, // 绑定单仓预检结果输出 Schema
}); // 结束 inspectSingleWorkspaceArchiveRpc 定义

/**
 * 改动原因：新增 MRA-002 务实瘦身版空多仓工作区会话规划与后台建仓独立具名 RPC/Subscription（严守 multiRepoContracts 既有 10 项不变）；
 * 业务背景：取代长时间阻塞弹窗模式，支持秒建空多仓工作区、只读规划会话、补充需求、后台建仓与进度实时推送；
 * 影响范围：shared/rpc.ts 及后续 T2 服务端接线与 T3 客户端调用。
 */
export const startAiSessionPlanningRpc = defineRpc({ // 秒建空多仓工作区并启动只读规划会话
  name: "multi_repo.start_ai_session_planning", // 遵循 multi_repo.<snake_case> 传输命名规范
  input: StartAiSessionPlanningInputSchema, // 绑定需求正文与可选标题/slug/Profile 入参
  output: StartAiSessionPlanningOutputSchema, // 绑定新建空多仓工作区与会话状态出参
}); // 结束 startAiSessionPlanningRpc 定义

export const getPlanningStateRpc = defineRpc({ // 查询空多仓最新规划阶段、提案与后台建仓实时进度
  name: "multi_repo.get_planning_state", // 遵循 multi_repo.<snake_case> 传输命名规范
  input: GetPlanningStateInputSchema, // 绑定工作区 ID 入参
  output: GetPlanningStateOutputSchema, // 绑定权威规划态出参
}); // 结束 getPlanningStateRpc 定义

export const supplementPlanningRequirementRpc = defineRpc({ // 补充需求正文并重算纯外链阻断状态
  name: "multi_repo.supplement_planning_requirement", // 遵循 multi_repo.<snake_case> 传输命名规范
  input: SupplementPlanningRequirementInputSchema, // 绑定补充需求文本与可选乐观版本号入参
  output: SupplementPlanningRequirementOutputSchema, // 绑定最新规划态与 externalLinkBlocked 判定出参
}); // 结束 supplementPlanningRequirementRpc 定义

export const approveAndCommitPlanRpc = defineRpc({ // 确认仓库提案并立即返回、后台异步执行批量建仓
  name: "multi_repo.approve_and_commit_plan", // 遵循 multi_repo.<snake_case> 传输命名规范
  input: ApproveAndCommitPlanInputSchema, // 绑定工作区 ID、可选微调仓清单与人工解锁标记入参
  output: ApproveAndCommitPlanOutputSchema, // 绑定受理状态、txnId 与初始 batchProgress 出参
}); // 结束 approveAndCommitPlanRpc 定义

export const cancelBatchAttachRpc = defineRpc({ // 取消进行中的后台批量建仓并清理本次新建 worktree 回退提案态
  name: "multi_repo.cancel_batch_attach", // 遵循 multi_repo.<snake_case> 传输命名规范
  input: CancelBatchAttachInputSchema, // 绑定工作区 ID 与可选 txnId 入参
  output: CancelBatchAttachOutputSchema, // 绑定取消受理与回退后元数据出参
}); // 结束 cancelBatchAttachRpc 定义

export const abandonEmptyWorkspaceRpc = defineRpc({ // 放弃未建仓的空多仓工作区并归档清理目录
  name: "multi_repo.abandon_empty_workspace", // 遵循 multi_repo.<snake_case> 传输命名规范
  input: AbandonEmptyWorkspaceInputSchema, // 绑定空多仓工作区 ID 入参
  output: AbandonEmptyWorkspaceOutputSchema, // 绑定放弃清理结果出参
}); // 结束 abandonEmptyWorkspaceRpc 定义

export const unlockPlanningSessionRpc = defineRpc({ // 跳过拉仓并原子解锁当前只读规划会话（保留原会话上下文）
  name: "multi_repo.unlock_planning_session", // 遵循 multi_repo.<snake_case> 传输命名规范
  input: UnlockPlanningSessionInputSchema, // 绑定空多仓工作区 ID 入参
  output: UnlockPlanningSessionOutputSchema, // 绑定解锁结果与最新元数据出参
}); // 结束 unlockPlanningSessionRpc 定义

export const retryPlanningSessionRpc = defineRpc({ // 重试失败的只读规划会话或开发 Lead 会话
  name: "multi_repo.retry_planning_session", // 遵循 multi_repo.<snake_case> 传输命名规范
  input: RetryPlanningSessionInputSchema, // 绑定工作区 ID 与重试目标会话类型入参
  output: RetryPlanningSessionOutputSchema, // 绑定重试后最新元数据出参
}); // 结束 retryPlanningSessionRpc 定义

/** Task-First Wave 1：根据选中代码仓自动推荐 Melos 目标项目与候选列表（fail-open 不阻断开工）。 */
export const recommendMelosProjectRpc = defineRpc({
  name: "multi_repo.recommend_melos_project",
  input: RecommendMelosProjectInputSchema,
  output: RecommendMelosProjectOutputSchema,
});

export const watchPlanningProgressSubscription = defineSubscription({ // 实时订阅空多仓规划态与后台建仓逐仓进度
  name: "multi_repo.watch_planning_progress", // 遵循 multi_repo.<snake_case> 传输命名规范
  input: WatchPlanningProgressInputSchema, // 绑定目标工作区 ID 入参
  event: PlanningProgressEventSchema, // 绑定规划与建仓实时进度事件 Schema
}); // 结束 watchPlanningProgressSubscription 定义

/** Phase 2：单仓局部重试挂起的失败/中断成员 RPC。 */
export const retryPendingMemberRpc = defineRpc({
  name: "multi_repo.retry_pending_member",
  input: RetryPendingMemberInputSchema,
  output: RetryPendingMemberOutputSchema,
});

/** Phase 2：仅移除失败/中断成员占位记录 RPC（不删任何磁盘目录）。 */
export const dropPendingMemberRpc = defineRpc({
  name: "multi_repo.drop_pending_member",
  input: DropPendingMemberInputSchema,
  output: DropPendingMemberOutputSchema,
});

/** Phase 3：按需拉取单仓 PR Checks & Review 评论反馈 RPC（不设后台轮询）。 */
export const getRepoPrFeedbackRpc = defineRpc({
  name: "multi_repo.get_repo_pr_feedback",
  input: GetRepoPrFeedbackInputSchema,
  output: PrFeedbackResultSchema,
});

/**
 * 跨插件只读摘要文件 `melos-hub/dchat-twin/sidebar-summary.json` 原始输入 Schema（严格校验 version === 1，
 * Zod 默认 strip 模式自动剥离任意未知敏感字段）。
 */
export const DchatTwinAiDraftStatusSchema = z.enum(["idle", "generating", "ready", "failed"]);

export const DchatTwinSummaryUrgentItemInputSchema = z.object({
  // 输入层放宽为 z.string()，防止单条超长/纯空白/带首尾空白 ID 拖垮整份摘要；逐项严格校验在 normalizeUrgentItem 完成
  id: z.string(),
  title: z.string().max(240),
  senderName: z.string().max(120),
  channelType: z.enum(["dm", "group"]),
  kind: z.string().trim().min(1).max(32),
  level: z.enum(["L0", "L1", "L2"]),
  linkedIssueIdentifier: z.string().trim().max(64).nullable().optional(),
  displayRef: z.string().max(64).nullable().optional(),
  aiDraftStatus: DchatTwinAiDraftStatusSchema.nullable().optional(),
  aiSummary: z.string().max(240).nullable().optional(),
  updatedAt: z.string().trim().min(1).max(64),
});

export const DchatTwinSidebarSummaryInputSchema = z.object({
  personalScope:z.literal("dchat-local").optional(),
  verified:z.boolean().optional(),
  lastApprovalAt:z.string().datetime({offset:true}).optional(),
  lastReceiveAt:z.string().datetime({offset:true}).optional(),
  version: z.literal(1),
  updatedAt: z.string().trim().min(1).max(64),
  listening: z.boolean(),
  dmEnabled: z.boolean(),
  whitelistGroupCount: z.number().int().nonnegative(),
  pendingCount: z.number().int().nonnegative(),
  urgentApprovalCount: z.number().int().nonnegative(),
  autoHandledTodayCount: z.number().int().nonnegative(),
  archivedCount: z.number().int().nonnegative().nullable().optional(),
  windowDays: z.number().int().positive().nullable().optional(),
  botBoundLabel: z.string().max(120).nullable().optional(),
  aiAutoDraftEnabled: z.boolean().nullable().optional(),
  urgentItems: z.array(DchatTwinSummaryUrgentItemInputSchema).max(50),
});

/** 经服务端脱敏与归一化后返回给侧栏的单条高优摘要 Schema（已将 `null` 归一化为缺省）。 */
export const DchatTwinSummaryUrgentItemOutputSchema =
  DchatTwinSummaryUrgentItemInputSchema.extend({
    id: z.string().min(1).max(256),
    linkedIssueIdentifier: z.string().trim().max(64).optional(),
    displayRef: z.string().trim().max(32).optional(),
    aiDraftStatus: DchatTwinAiDraftStatusSchema.optional(),
    aiSummary: z.string().trim().max(120).optional(),
  });

/** 经服务端脱敏与 TTL 判定后返回给侧栏的归一化摘要 Schema。 */
export const DchatTwinSidebarSummaryOutputSchema = DchatTwinSidebarSummaryInputSchema.extend({
  archivedCount: z.number().int().nonnegative().optional(),
  windowDays: z.number().int().positive().optional(),
  botBoundLabel: z.string().trim().max(64).optional(),
  aiAutoDraftEnabled: z.boolean().optional(),
  urgentItems: z.array(DchatTwinSummaryUrgentItemOutputSchema).max(50).readonly(),
  stale: z.boolean(),
});

/** 侧栏 V2 任务流轻量只读读取 Work Hub D-Chat 数字分身摘要 RPC（fail-open，缺失/损坏/越权返回 null）。 */
export const getDchatTwinSidebarSummaryRpc = defineRpc({
  name: "multi_repo.get_dchat_twin_sidebar_summary",
  input: z.object({}),
  output: DchatTwinSidebarSummaryOutputSchema.nullable(),
});

/**
 * 侧栏兜底只读映射：从 smartspace-bridge/melos-watch-state.json 投影的
 * workspaceId / agentId -> 规范化大写 Melos 单号（绝不透出路径/PII）。
 */
export const MelosWatchBindingsOutputSchema = z.object({
  byWorkspaceId: z.record(z.string(), z.string()),
  byAgentId: z.record(z.string(), z.string()),
});
export type MelosWatchBindingsOutput = z.output<typeof MelosWatchBindingsOutputSchema>;

export const getMelosWatchBindingsRpc = defineRpc({
  name: "multi_repo.melos_watch_bindings",
  input: z.object({}),
  output: MelosWatchBindingsOutputSchema,
});

/** 外部任务源快照出参 Schema（供左侧任务流只读消费，严守 multiRepoContracts 原 10 项不变）。 */
export const ExternalTaskFeedSnapshotOutputSchema = z.object({
  source: z.string(),
  generatedAt: z.string().nullable(),
  truncated: z.boolean(),
  items: z.array(externalTaskFeedItemSchema),
});
export type ExternalTaskFeedSnapshotOutput = z.output<
  typeof ExternalTaskFeedSnapshotOutputSchema
>;

/** 读取外部任务源最新缓存快照的只读 RPC。 */
export const getExternalTaskFeedRpc = defineRpc({
  name: "multi_repo.get_external_task_feed",
  input: z.object({}),
  output: ExternalTaskFeedSnapshotOutputSchema,
});

/** 外部任务源实时变更推送订阅（服务端 30s 定时刷新并在指纹变化时主动推送）。 */
export const watchExternalTaskFeedSubscription = defineSubscription({
  name: "multi_repo.watch_external_task_feed",
  input: z.object({}),
  event: ExternalTaskFeedSnapshotOutputSchema,
});

/** 外部任务卡片点击转发至原子信箱的回执 Schema（fail-open，不阻塞用户操作）。 */
export const RequestExternalTaskOpenOutputSchema = z.object({
  ok: z.boolean(),
  requestId: z.string().optional(),
  reason: z.string().optional(),
  error: z.string().optional(),
});
export type RequestExternalTaskOpenOutput = z.output<
  typeof RequestExternalTaskOpenOutputSchema
>;

/** 用户点击外部任务卡片时将打开请求原子写入目标插件信箱的 RPC。 */
export const requestExternalTaskOpenRpc = defineRpc({
  name: "multi_repo.request_external_task_open",
  input: externalTaskOpenTargetSchema,
  output: RequestExternalTaskOpenOutputSchema,
});

/** 常驻个人助理受限入口：幂等创建空多仓工作区并发起只读选仓规划（严守 multiRepoContracts 既有 10 项不变）。 */
export const assistantPlanWorkspaceRpc = defineRpc({
  name: "multi_repo.assistant_plan_workspace",
  input: AssistantPlanWorkspaceInputSchema,
  output: AssistantPlanWorkspaceOutputSchema,
});

/** 常驻个人助理受限入口：按真实来源与 taskKey/workspaceId 只读查询规划态与候选提案（严格隔离不同来源，禁止全量扫描）。 */
export const assistantQueryWorkspaceRpc = defineRpc({
  name: "multi_repo.assistant_query_workspace",
  input: AssistantQueryWorkspaceInputSchema,
  output: AssistantQueryWorkspaceOutputSchema,
});

/** V2：按已确认成员真实路径受控加载/核对逐仓规范（仅作规范数据不赋权，不将全文塞入全局状态）。 */
export const assistantGetRepoStandardsRpc = defineRpc({
  name: "multi_repo.assistant_get_repo_standards",
  input: AssistantGetRepoStandardsInputSchema,
  output: AssistantGetRepoStandardsOutputSchema,
});

/** V2：受控项目管理入口（显式开发授权、绑定执行者至成员 worktree、更新进度/分仓验证、事件对账确认）。 */
export const assistantManageProjectRpc = defineRpc({
  name: "multi_repo.assistant_manage_project",
  input: AssistantManageProjectInputSchema,
  output: AssistantManageProjectOutputSchema,
});

/** V2：宿主原生插件订阅流，按真实来源隔离并增量回放/实时推送关键项目事件（不发 DC、不伪造用户、不打断回合）。 */
export const assistantWatchEventsSubscription = defineSubscription({
  name: "multi_repo.assistant_watch_events",
  input: AssistantWatchEventsInputSchema,
  event: AssistantProjectEventSchema,
});

/** V2：结构化四路个人助理路由入口（普通咨询不建区 / 明确单仓独立工作树 / 跨仓或不确定空多仓先确认 / 续办按来源+taskKey 复用）。 */
export const assistantRouteTaskRpc = defineRpc({
  name: "multi_repo.assistant_route_task",
  input: AssistantRouteTaskInputSchema,
  output: AssistantRouteTaskOutputSchema,
});
