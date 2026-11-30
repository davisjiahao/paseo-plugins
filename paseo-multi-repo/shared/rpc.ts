import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  AttachRepoInputSchema,
  AttachRepoOutputSchema,
  BranchListSchema,
  CreateWorkspaceInputSchema,
  CreateWorkspaceOutputSchema,
  DetachRepoInputSchema,
  DetachRepoOutputSchema,
  FileDiffSchema,
  FileDiffScopeSchema,
  ListMultiRepoWorkspacesInputSchema,
  ListMultiRepoWorkspacesOutputSchema,
  PreArchiveCheckSchema,
  RepoChangesSchema,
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
