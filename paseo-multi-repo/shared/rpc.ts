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

/**
 * 聚合导出契约集合，便于服务端与客户端按语义名调用（对应 Spec 中的逻辑名称）。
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
