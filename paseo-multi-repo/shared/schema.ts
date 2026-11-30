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

/**
 * MRW-001 路径基础校验辅助：拒绝包含 NUL (`\0`) 控制字符的路径（安全隔离，不引入 Node 依赖）。
 * 原因：防止非法 NUL 字节在跨 IPC 或底层系统调用阶段引发截断与未定义行为。
 * 业务背景：新建工作区现场浏览/探测/注册本地项目均接受用户输入路径。
 * 影响范围：`BrowseDirectoryInputSchema`、`ProbeGitRepoInputSchema`、`RegisterProjectInputSchema`。
 */
function hasNoNullByte(value: string): boolean { // 纯字符串检测函数，确保 shared 层零宿主/Node 依赖
  return !value.includes("\0"); // 存在任意 NUL 字符即判定非法
} // 结束 NUL 字节校验辅助

/**
 * CONTRACT-MRW001-01：服务端目录浏览入参 Schema（支持省略 path 默认进入主目录、query 过滤、隐藏开关与上限 200）。
 */
export const BrowseDirectoryInputSchema = z.object({ // 定义目录浏览入参结构与默认值
  path: z.string().max(4096).refine(hasNoNullByte, "路径不能包含非法 NUL 字符").optional(), // 可选待浏览路径，省略或空串由服务端默认进入主目录
  query: z.string().max(256).refine(hasNoNullByte, "查询词不能包含非法 NUL 字符").optional(), // 可选子目录名大小写不敏感子串过滤词
  showHidden: z.boolean().optional().default(false), // 默认跳过隐藏目录与 node_modules，开启时仍跳过 .git
  limit: z.number().int().min(1).max(200).optional().default(200), // 单页返回上限，强制约束 1..200 防止大目录过载
}); // 结束 BrowseDirectoryInputSchema 定义
export type BrowseDirectoryInput = z.output<typeof BrowseDirectoryInputSchema>; // 导出经默认值补全后的输出类型
export type BrowseDirectoryRawInput = z.input<typeof BrowseDirectoryInputSchema>; // 导出允许省略默认字段的原始入参类型

export const BrowseDirectoryErrorCodeSchema = z.enum([ // 定义目录浏览可恢复结构化错误码枚举
  "not_found", // 目标目录不存在（ENOENT）
  "not_directory", // 目标路径不是目录（ENOTDIR 或普通文件）
  "permission_denied", // 目标目录无权限访问（EACCES / EPERM）
]); // 结束错误码枚举定义
export type BrowseDirectoryErrorCode = z.output<typeof BrowseDirectoryErrorCodeSchema>; // 导出目录浏览错误码联合类型

export const BrowseDirectoryQuickRootSchema = z.object({ // 定义常用快捷根目录 Chip 数据结构
  label: z.string().min(1), // 面向用户的简短展示标签（如主目录 ~ 或高频父目录名）
  path: z.string().min(1), // 目标主机上真实存在的规范绝对路径
}); // 结束快捷根结构定义
export type BrowseDirectoryQuickRoot = z.output<typeof BrowseDirectoryQuickRootSchema>; // 导出快捷根类型

export const BrowseDirectoryEntrySchema = z.object({ // 定义目录浏览单条子目录项结构
  name: z.string().min(1), // 子目录名称（用于列表展示与排序）
  path: z.string().min(1), // 子目录绝对路径（点击进入或选中探测）
  isGitRepo: z.boolean(), // 是否存在 .git 标记（用于 UI 展示 Git 仓徽标）
}); // 结束目录项结构定义
export type BrowseDirectoryEntry = z.output<typeof BrowseDirectoryEntrySchema>; // 导出目录项类型

export const BrowseDirectoryOutputSchema = z.object({ // 定义目录浏览出参完整契约（CONTRACT-MRW001-01）
  currentPath: z.string().min(1), // 当前规范化目录路径
  parentPath: z.string().min(1).nullable(), // 上级目录路径，到达文件系统卷根时为 null
  sep: z.string().min(1), // 目标主机路径分隔符（`/` 或 `\`）
  quickRoots: z.array(BrowseDirectoryQuickRootSchema), // 动态探测去重后的常用快捷根目录（最多 8 项）
  entries: z.array(BrowseDirectoryEntrySchema), // 过滤并按名排序后的子目录列表（最多 200 项）
  truncated: z.boolean(), // 是否因超过 limit 截断，供前端展示筛选引导提示
  errorCode: BrowseDirectoryErrorCodeSchema.nullable(), // 结构化错误码，成功时为 null
  message: z.string().nullable(), // 面向用户的中文错误提示，成功时为 null
}); // 结束 BrowseDirectoryOutputSchema 定义
export type BrowseDirectoryOutput = z.output<typeof BrowseDirectoryOutputSchema>; // 导出目录浏览出参类型

/**
 * CONTRACT-MRW001-02：服务端 Git 仓库探测入参与出参 Schema。
 */
export const ProbeGitRepoInputSchema = z.object({ // 定义 Git 仓库探测入参校验规则
  path: z.string().trim().min(1, "路径不能为空").max(4096).refine(hasNoNullByte, "路径不能包含非法 NUL 字符"), // 必填非空路径，拒绝超长与 NUL 字符
}); // 结束 ProbeGitRepoInputSchema 定义
export type ProbeGitRepoInput = z.output<typeof ProbeGitRepoInputSchema>; // 导出探测入参类型

export const ProbeGitRepoErrorCodeSchema = z.enum([ // 定义 Git 探测结构化错误码枚举
  "not_found", // 路径不存在
  "not_directory", // 路径不是目录
  "permission_denied", // 无权限读取目录
  "not_git_repo", // 目录不属于任何 Git 仓库
  "root_forbidden", // 路径或解析出的 Git 根为文件系统卷根，安全禁止注册
]); // 结束探测错误码枚举定义
export type ProbeGitRepoErrorCode = z.output<typeof ProbeGitRepoErrorCodeSchema>; // 导出探测错误码联合类型

export const ProbeGitRepoOutputSchema = z.object({ // 定义 Git 仓库探测出参契约（CONTRACT-MRW001-02）
  inputPath: z.string(), // 原始去空白后的输入路径
  resolvedPath: z.string(), // 展开 `~` 并规范化后的绝对路径（存在目录为 realpath）
  exists: z.boolean(), // 路径是否存在
  isDirectory: z.boolean(), // 路径是否为目录
  isGitRepo: z.boolean(), // 是否为合法可注册 Git 仓库（含其子目录）
  isSubdirectory: z.boolean(), // 是否为 Git 仓库内部子目录（非仓根）
  gitRoot: z.string().nullable(), // 经 realpath 规范化后的 Git 仓根路径，非法时为 null
  repoName: z.string().nullable(), // 仓库展示名（仓根末级目录名）
  defaultBranch: z.string().nullable(), // 轻量探测的默认分支（优先 origin/HEAD，其次当前 HEAD）
  alreadyRegistered: z.boolean(), // 该仓根是否已注册在目标 Paseo 实例中
  existingProjectId: z.string().nullable(), // 若已注册则返回对应的既有 Project ID
  errorCode: ProbeGitRepoErrorCodeSchema.nullable(), // 结构化错误码，合法 Git 仓时为 null
  message: z.string().nullable(), // 面向用户的中文状态或错误说明
}); // 结束 ProbeGitRepoOutputSchema 定义
export type ProbeGitRepoOutput = z.output<typeof ProbeGitRepoOutputSchema>; // 导出探测出参类型

/**
 * CONTRACT-MRW001-03：服务端本地 Git 项目注册入参与出参 Schema。
 */
export const RegisterProjectInputSchema = z.object({ // 定义项目注册入参校验规则
  path: z.string().trim().min(1, "路径不能为空").max(4096).refine(hasNoNullByte, "路径不能包含非法 NUL 字符"), // 必填待注册本地目录路径
  useGitRoot: z.boolean().optional().default(true), // 当输入为 Git 子目录时是否自动回退注册其仓根（默认 true）
}); // 结束 RegisterProjectInputSchema 定义
export type RegisterProjectInput = z.output<typeof RegisterProjectInputSchema>; // 导出注册入参输出类型
export type RegisterProjectRawInput = z.input<typeof RegisterProjectInputSchema>; // 导出注册原始入参类型

export const RegisterProjectOutputSchema = z.object({ // 定义项目注册出参契约（CONTRACT-MRW001-03）
  projectId: z.string().min(1), // 目标 Paseo 实例中确认落盘或复用的 Project ID
  displayName: z.string().min(1), // 面向前端展示的项目名称
  rootPath: z.string().min(1), // 规范化后的 Git 仓库根目录绝对路径
  alreadyRegistered: z.boolean(), // 是否命中已有项目幂等返回
  resolvedFromSubdirectory: z.boolean(), // 是否由 Git 子目录自动切根解析得到
}); // 结束 RegisterProjectOutputSchema 定义
export type RegisterProjectOutput = z.output<typeof RegisterProjectOutputSchema>; // 导出注册出参类型
