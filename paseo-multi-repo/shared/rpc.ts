import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  AttachRepoInputSchema,
  AttachRepoOutputSchema,
  BatchCommitInputSchema, // 引入 Phase 2 跨仓批量提交入参 Schema（CONTRACT-MRP2001-02）
  BatchCommitOutputSchema, // 引入 Phase 2 跨仓批量提交出参 Schema（CONTRACT-MRP2001-02）
  BranchListSchema,
  BrowseDirectoryInputSchema, // 引入目录浏览入参 Schema（CONTRACT-MRW001-01）
  BrowseDirectoryOutputSchema, // 引入目录浏览出参 Schema（CONTRACT-MRW001-01）
  CreateWorkspaceInputSchema,
  CreateWorkspaceOutputSchema,
  DetachRepoInputSchema,
  DetachRepoOutputSchema,
  FileDiffSchema,
  FileDiffScopeSchema,
  GitActionInputSchema, // 引入 Phase 2 单仓 Git 写操作入参 Schema（CONTRACT-MRP2001-01）
  GitActionOutputSchema, // 引入 Phase 2 单仓 Git 写操作出参 Schema（CONTRACT-MRP2001-01）
  ListMultiRepoWorkspacesInputSchema,
  ListMultiRepoWorkspacesOutputSchema,
  PreArchiveCheckSchema,
  ProbeGitRepoInputSchema, // 引入 Git 探测入参 Schema（CONTRACT-MRW001-02）
  ProbeGitRepoOutputSchema, // 引入 Git 探测出参 Schema（CONTRACT-MRW001-02）
  RegisterProjectInputSchema, // 引入项目注册入参 Schema（CONTRACT-MRW001-03）
  RegisterProjectOutputSchema, // 引入项目注册出参 Schema（CONTRACT-MRW001-03）
  RepoChangesSchema,
  SetBaseBranchInputSchema, // 引入 Phase 2 切换对比基准入参 Schema（CONTRACT-MRP2001-03）
  SetBaseBranchOutputSchema, // 引入 Phase 2 切换对比基准出参 Schema（CONTRACT-MRP2001-03）
  SetFileReviewedInputSchema, // 引入 Phase 2 文件已阅标记入参 Schema（CONTRACT-MRP2001-04）
  SetFileReviewedOutputSchema, // 引入 Phase 2 文件已阅标记出参 Schema（CONTRACT-MRP2001-04）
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
