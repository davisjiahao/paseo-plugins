import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * 校验路径安全片段（用于 slug 与子仓 alias）：
 * 仅允许字母/数字开头，后接字母、数字、`.`、`_`、`-`，并显式拒绝 `..` 与任何路径分隔符，防止目录穿越。
 */
const SAFE_SEGMENT_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function isSafePathSegment(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("..")) return false;
  return SAFE_SEGMENT_REGEX.test(trimmed);
}

export const SafeSlugSchema = z
  .string()
  .trim()
  .min(1, "工作区 slug 不能为空")
  .max(64, "工作区 slug 长度不能超过 64")
  .refine(isSafePathSegment, "工作区 slug 仅允许字母、数字、._-，且不得包含 .. 或路径分隔符");

export const SafeAliasSchema = z
  .string()
  .trim()
  .min(1, "仓库别名不能为空")
  .max(64, "仓库别名长度不能超过 64")
  .refine(isSafePathSegment, "仓库别名仅允许字母、数字、._-，且不得包含 .. 或路径分隔符");

/**
 * 校验 Git 分支名或 ref 名：禁止空串、空白、`..`、控制字符、以 `-` 或 `/` 开头及以 `.` 结尾。
 */
export function isSafeBranchName(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (trimmed.startsWith("-") || trimmed.startsWith("/") || trimmed.endsWith("/") || trimmed.endsWith(".")) {
    return false;
  }
  if (trimmed.includes("..") || trimmed.includes("//") || trimmed.includes("@{") || trimmed.endsWith(".lock")) {
    return false;
  }
  if (/[\s~^:?*\[\\\x00-\x1f\x7f]/.test(trimmed)) {
    return false;
  }
  return true;
}

export const SafeBranchNameSchema = z
  .string()
  .trim()
  .min(1, "分支名不能为空")
  .refine(isSafeBranchName, "非法 Git 分支名");

/**
 * 单个子仓库在多仓工作区中的绑定元数据。
 */
export const RepoBindingSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  alias: SafeAliasSchema,
  repoRoot: z.string().min(1),
  worktreePath: z.string().min(1),
  baseBranch: SafeBranchNameSchema,
  branch: SafeBranchNameSchema,
  prUrl: z.string().optional(),
});
export type RepoBinding = z.output<typeof RepoBindingSchema>;

/**
 * 持久化在 `workspace.metadata.multiRepo` 与 `<rootDir>/.multi-repo.json` 的权威多仓元数据。
 */
export const MultiRepoMetaSchema = z.object({
  version: z.literal(1),
  kind: z.literal("multi-repo"),
  slug: SafeSlugSchema,
  rootDir: z.string().min(1),
  setId: z.string().min(1).optional(),
  repos: z.array(RepoBindingSchema),
  /** 预留给 Phase 2 的按仓已阅 commit/diff 摘要映射。 */
  reviewedHashes: z.record(z.string(), z.string()).default({}),
});
export type MultiRepoMeta = z.output<typeof MultiRepoMetaSchema>;

/**
 * Repository Set 中单个仓库模板项。
 */
export const RepositorySetItemSchema = z.object({
  projectId: z.string().min(1),
  repoRoot: z.string().min(1),
  alias: SafeAliasSchema,
  defaultBaseBranch: SafeBranchNameSchema.optional(),
});
export type RepositorySetItem = z.output<typeof RepositorySetItemSchema>;

/**
 * 可复用的多服务项目组合模板（Repository Set）。
 */
export const RepositorySetSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(400).optional(),
  defaultBaseBranch: SafeBranchNameSchema.optional(),
  repos: z.array(RepositorySetItemSchema).min(1),
});
export type RepositorySet = z.output<typeof RepositorySetSchema>;

export const DEFAULT_WORKSPACE_BASE_DIR = "~/.paseo/multi-workspaces";

/**
 * Host 级插件持久化配置 Schema。
 */
export const MultiRepoSettingsSchema = z.object({
  workspaceBaseDir: z.string().trim().min(1).default(DEFAULT_WORKSPACE_BASE_DIR),
  repositorySets: z.array(RepositorySetSchema).default([]),
});
export type MultiRepoSettings = z.output<typeof MultiRepoSettingsSchema>;

export const DEFAULT_MULTI_REPO_SETTINGS: MultiRepoSettings = MultiRepoSettingsSchema.parse({});

/**
 * 注意：`@getpaseo/plugin` SDK 校验 `defineSettings({ id })` 必须匹配 `/^[a-z][a-z0-9_-]*$/`（不支持点号或大写），
 * 因此使用 `"settings"`（与 context-handoff 一致）并通过 `scope: "host"` 隔离不同主机配置。
 */
export const pluginSettings = defineSettings({
  id: "settings",
  scope: "host",
  version: 1,
  schema: MultiRepoSettingsSchema,
});

/**
 * `listBranches` 返回结构：包含默认分支、本地/远端分支与已被 worktree 占用的分支映射。
 */
export const BranchListSchema = z.object({
  defaultBranch: z.string().nullable(),
  localBranches: z.array(z.string()),
  remoteBranches: z.array(z.string()),
  occupiedByWorktrees: z.record(z.string(), z.string()),
});
export type BranchList = z.output<typeof BranchListSchema>;

/**
 * 创建多仓工作区时的单仓配置输入（支持 `unified_with_override` 覆写）。
 */
export const CreateRepoSpecSchema = z.object({
  projectId: z.string().min(1),
  repoRoot: z.string().min(1),
  alias: SafeAliasSchema,
  baseBranch: SafeBranchNameSchema,
  branch: SafeBranchNameSchema,
});
export type CreateRepoSpec = z.output<typeof CreateRepoSpecSchema>;

/**
 * 可选的初始 Lead Agent 配置，透传至 `paseo.workspaces.create({ agent })`。
 */
export const InitialAgentConfigSchema = z.object({
  provider: z.string().min(1),
  modeId: z.string().optional(),
  thinkingOptionId: z.string().optional(),
  title: z.string().nullable().optional(),
  prompt: z.string().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
});
export type InitialAgentConfig = z.output<typeof InitialAgentConfigSchema>;

export const CreateWorkspaceInputSchema = z.object({
  title: z.string().trim().min(1).max(120),
  slug: SafeSlugSchema,
  setId: z.string().min(1).optional(),
  repos: z.array(CreateRepoSpecSchema).min(1, "至少选择一个 Git 仓库"),
  initialAgent: InitialAgentConfigSchema.optional(),
});
export type CreateWorkspaceInput = z.output<typeof CreateWorkspaceInputSchema>;

export const CreateWorkspaceOutputSchema = z.object({
  workspaceId: z.string().min(1),
  meta: MultiRepoMetaSchema,
});
export type CreateWorkspaceOutput = z.output<typeof CreateWorkspaceOutputSchema>;

export const AttachRepoInputSchema = z.object({
  workspaceId: z.string().min(1),
  repo: CreateRepoSpecSchema,
});
export type AttachRepoInput = z.output<typeof AttachRepoInputSchema>;

export const AttachRepoOutputSchema = z.object({
  workspaceId: z.string().min(1),
  added: RepoBindingSchema,
  meta: MultiRepoMetaSchema,
});
export type AttachRepoOutput = z.output<typeof AttachRepoOutputSchema>;

export const DetachRepoInputSchema = z.object({
  workspaceId: z.string().min(1),
  repoId: z.string().min(1),
  force: z.boolean().default(false),
});
export type DetachRepoInput = z.output<typeof DetachRepoInputSchema>;

export const DetachRepoOutputSchema = z.object({
  workspaceId: z.string().min(1),
  removedRepoId: z.string().min(1),
  meta: MultiRepoMetaSchema,
});
export type DetachRepoOutput = z.output<typeof DetachRepoOutputSchema>;

/**
 * 归档前安全检查单仓结果。
 */
export const RepoArchiveCheckItemSchema = z.object({
  repoId: z.string().min(1),
  alias: z.string().min(1),
  worktreePath: z.string().min(1),
  branch: z.string().min(1),
  dirtyCount: z.number().int().nonnegative(),
  untrackedCount: z.number().int().nonnegative(),
  unpushedCount: z.number().int().nonnegative(),
  /** S3: upstream 与 baseBranch 均不可解析时置 true，fail-closed 拒绝自动删除 */
  unpushedUnknown: z.boolean().optional(),
  /** S3: worktree 当前处于 detached HEAD 状态 */
  detachedHead: z.boolean().optional(),
  /** S3: detached HEAD 且提交不可从任何 branch/remote/tag 到达 */
  unreachableCommit: z.boolean().optional(),
  /** S3: worktree 内存在已初始化的 Git submodule */
  submoduleInitialized: z.boolean().optional(),
  /** S3: worktree 内命中敏感模式（.env* / *.local / *.key / *.pem / *.secret）的 ignored 文件数 */
  sensitiveIgnoredCount: z.number().int().nonnegative().optional(),
  /** T3: 路径与 Git worktree 所有权校验是否通过 */
  ownershipValid: z.boolean().optional(),
  safeToRemove: z.boolean(),
  warning: z.string().optional(),
});
export type RepoArchiveCheckItem = z.output<typeof RepoArchiveCheckItemSchema>;

export const PreArchiveCheckSchema = z.object({
  workspaceId: z.string().min(1),
  allSafe: z.boolean(),
  repos: z.array(RepoArchiveCheckItemSchema),
});
export type PreArchiveCheck = z.output<typeof PreArchiveCheckSchema>;

/**
 * 批量识别多仓工作区输入输出（客户端 `PluginWorkspaceSnapshot` 不含 `metadata`，需经服务端 RPC 读取元信息）。
 */
export const ListMultiRepoWorkspacesInputSchema = z.object({
  workspaceIds: z.array(z.string().min(1)).optional(),
});
export type ListMultiRepoWorkspacesInput = z.output<typeof ListMultiRepoWorkspacesInputSchema>;

export const MultiRepoWorkspaceItemSchema = z.object({
  workspaceId: z.string().min(1),
  meta: MultiRepoMetaSchema,
});
export type MultiRepoWorkspaceItem = z.output<typeof MultiRepoWorkspaceItemSchema>;

export const ListMultiRepoWorkspacesOutputSchema = z.object({
  workspaces: z.array(MultiRepoWorkspaceItemSchema),
});
export type ListMultiRepoWorkspacesOutput = z.output<typeof ListMultiRepoWorkspacesOutputSchema>;

/**
 * 单个子仓的工作区摘要信息（侧边栏与 Watcher 共用）。
 */
export const RepoSummarySchema = z.object({
  repoId: z.string().min(1),
  alias: z.string().min(1),
  branch: z.string().min(1),
  baseBranch: z.string().min(1),
  worktreePath: z.string().min(1),
  stagedCount: z.number().int().nonnegative(),
  unstagedCount: z.number().int().nonnegative(),
  untrackedCount: z.number().int().nonnegative(),
  changedFiles: z.number().int().nonnegative(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  unpushedCount: z.number().int().nonnegative(),
  fingerprint: z.string(),
});
export type RepoSummary = z.output<typeof RepoSummarySchema>;

export const WorkspaceSummarySchema = z.object({
  workspaceId: z.string().min(1),
  slug: z.string().min(1),
  rootDir: z.string().min(1),
  repos: z.array(RepoSummarySchema),
  totalChangedFiles: z.number().int().nonnegative(),
  totalAdditions: z.number().int().nonnegative(),
  totalDeletions: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
export type WorkspaceSummary = z.output<typeof WorkspaceSummarySchema>;

/**
 * 单文件变更项与提交记录（供 `multiRepo.getRepoChanges` 使用）。
 */
export const ChangedFileStatusSchema = z.enum([
  "added",
  "modified",
  "deleted",
  "renamed",
  "copied",
  "untracked",
  "unmerged",
]);
export type ChangedFileStatus = z.output<typeof ChangedFileStatusSchema>;

export const ChangedFileItemSchema = z.object({
  path: z.string().min(1),
  oldPath: z.string().nullable().default(null),
  status: ChangedFileStatusSchema,
  additions: z.number().int().nonnegative().nullable(),
  deletions: z.number().int().nonnegative().nullable(),
  isBinary: z.boolean().default(false),
});
export type ChangedFileItem = z.output<typeof ChangedFileItemSchema>;

export const RepoCommitItemSchema = z.object({
  hash: z.string().min(1),
  shortHash: z.string().min(1),
  subject: z.string(),
  author: z.string(),
  date: z.string(),
});
export type RepoCommitItem = z.output<typeof RepoCommitItemSchema>;

export const RepoChangesItemSchema = z.object({
  repoId: z.string().min(1),
  alias: z.string().min(1),
  branch: z.string().min(1),
  baseBranch: z.string().min(1),
  staged: z.array(ChangedFileItemSchema),
  unstaged: z.array(ChangedFileItemSchema),
  commits: z.array(RepoCommitItemSchema),
  fingerprint: z.string(),
  error: z.string().nullable().default(null),
});
export type RepoChangesItem = z.output<typeof RepoChangesItemSchema>;

export const RepoChangesSchema = z.object({
  workspaceId: z.string().min(1),
  repos: z.array(RepoChangesItemSchema),
});
export type RepoChanges = z.output<typeof RepoChangesSchema>;

/**
 * Diff 渲染数据结构（供 Unified / Split Diff 视图与状态机复用）。
 */
export const DiffLineKindSchema = z.enum(["context", "add", "remove"]);
export type DiffLineKind = z.output<typeof DiffLineKindSchema>;

export const DiffLineNodeSchema = z.object({
  kind: DiffLineKindSchema,
  oldLineNumber: z.number().int().positive().nullable(),
  newLineNumber: z.number().int().positive().nullable(),
  content: z.string(),
});
export type DiffLineNode = z.output<typeof DiffLineNodeSchema>;

export const SplitPairCellSchema = z.object({
  lineNumber: z.number().int().positive(),
  kind: DiffLineKindSchema,
  content: z.string(),
});
export type SplitPairCell = z.output<typeof SplitPairCellSchema>;

export const SplitPairSchema = z.object({
  old: SplitPairCellSchema.nullable(),
  new: SplitPairCellSchema.nullable(),
});
export type SplitPair = z.output<typeof SplitPairSchema>;

export const DiffHunkSchema = z.object({
  header: z.string(),
  oldStart: z.number().int().nonnegative(),
  oldCount: z.number().int().nonnegative(),
  newStart: z.number().int().nonnegative(),
  newCount: z.number().int().nonnegative(),
  lines: z.array(DiffLineNodeSchema),
  split: z.array(SplitPairSchema),
});
export type DiffHunk = z.output<typeof DiffHunkSchema>;

export const FileDiffScopeSchema = z.enum(["staged", "unstaged", "untracked", "commit"]);
export type FileDiffScope = z.output<typeof FileDiffScopeSchema>;

export const FileDiffSchema = z.object({
  repoId: z.string().min(1),
  path: z.string().min(1),
  scope: FileDiffScopeSchema,
  commitSha: z.string().nullable().default(null),
  isBinary: z.boolean(),
  truncated: z.boolean(),
  totalLines: z.number().int().nonnegative(),
  diffHash: z.string(),
  hunks: z.array(DiffHunkSchema),
  error: z.string().nullable().default(null),
});
export type FileDiff = z.output<typeof FileDiffSchema>;
