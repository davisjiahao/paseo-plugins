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
 * 设备级上次新建会话智能体选型 Schema（支持预设 Profile 与自定义 Provider/Model 两种模式）。
 * 原因：为移动端非 Web 宿主提供结构化设备级 UI 状态校验与反序列化，避免与宿主设置混存。
 * 业务背景：对应 `ui-store.ts` 的 `LastSessionSelection`，跨重启保留新建会话弹窗默认选型。
 * 影响范围：`UiDeviceSettingsSchema`、`client/store/ui-store.ts` 与 `client/store/use-device-ui-store-sync.ts`。
 */
export const LastSessionSelectionSchema = z.discriminatedUnion("kind", [ // 按 kind 区分预设 Profile 与自定义 Provider 两种选型
  z.object({ // 预设 Profile 选型分支
    kind: z.literal("profile"), // 固定判别字面量 profile
    profileId: z.string().trim().min(1), // 必填非空 Profile 标识符
  }), // 结束 profile 分支
  z.object({ // 自定义 Provider/Model 选型分支
    kind: z.literal("custom"), // 固定判别字面量 custom
    provider: z.string().trim().min(1), // 必填非空 Provider 名称
    model: z.string().trim().min(1).optional(), // 可选非空模型标识
  }), // 结束 custom 分支
]); // 结束 LastSessionSelectionSchema 定义

/**
 * 设备级 UI Store 持久化 Schema（涵盖全部 11 个跨端 UI 偏好字段，不包含仅限 Web DOM 的 `hostHeaderNavCollapsed`）。
 * 原因：Paseo 宿主 `createDeviceSettings` 在全新设备无数据时向 `schema.parseAsync({})` 传入空对象 `{}`，全字段配置 `.default(...)` 可确保零数据启动不报 invalid。
 * 业务背景：iOS/Android 原生端无浏览器 `localStorage`，改由 Paseo SDK `scope: "device"` 经客户端 AsyncStorage 持久化 UI 偏好。
 * 影响范围：`deviceUiSettings`、`client/store/ui-store.ts` 与 `client/store/use-device-ui-store-sync.ts`（不注册于服务端 `index.server.ts`）。
 */
export const UiDeviceSettingsSchema = z.object({ // 定义 11 个移动端设备级持久化字段并全部提供默认值
  collapsedProjects: z.record(z.string(), z.literal(true)).default(() => ({})), // 折叠的项目分组键集合，默认空对象（每次解析生成独立实例）
  collapsedProjectGroups: z.record(z.string(), z.literal(true)).default(() => ({})), // 统一侧边栏项目分组折叠集合，默认空对象全展开
  collapsedMultiWorkspaces: z.record(z.string(), z.literal(true)).default(() => ({})), // 折叠子仓列表的多仓工作区键集合，默认空对象
  collapsedMultiRepos: z.record(z.string(), z.literal(true)).default(() => ({})), // 折叠子会话列表的多仓子仓键集合，默认空对象全展开
  expandedParentAgents: z.record(z.string(), z.literal(true)).default(() => ({})), // 显式展开子会话的父 Agent 键集合，默认空对象全折叠
  focusedRepoByWorkspace: z.record(z.string(), z.string()).default(() => ({})), // 各多仓工作区当前聚焦子仓 ID 映射，默认空对象
  diffViewMode: z.enum(["unified", "split"]).default("unified"), // Diff 视图模式偏好，默认 unified 统一视图
  diffWrapLines: z.boolean().default(true), // Diff 代码行是否自动折行，默认开启折行
  toolbarCollapsed: z.boolean().default(false), // 侧边栏顶部工具栏是否折叠，默认展开
  singleRepoIsolationMode: z.enum(["branch-off", "local", "checkout-branch"]).default("branch-off"), // 单仓新建工作区默认隔离策略，默认 branch-off
  lastSessionSelection: LastSessionSelectionSchema.nullable().default(null), // 最近一次新建会话的智能体选型记忆，默认 null
}); // 结束 UiDeviceSettingsSchema 定义
export type UiDeviceSettings = z.output<typeof UiDeviceSettingsSchema>; // 导出设备级 UI 设置输出类型供客户端序列化与持久化接口复用

/**
 * 客户端设备级 UI 状态设置定义（`scope: "device"`，仅由客户端宿主 AsyncStorage 管理，严禁在 `index.server.ts` 中注册）。
 * 原因：解决移动端重启后侧边栏折叠态、聚焦子仓与向导偏好丢失问题，同时保持 Web 端 `localStorage` 零退化。
 * 影响范围：`client/store/use-device-ui-store-sync.ts` 与 `tests/device-ui-store-sync.test.ts`。
 */
export const deviceUiSettings = defineSettings({ // 声明设备级持久化设置契约
  id: "ui_state", // 满足 SDK 命名规范的设备设置 ID
  scope: "device", // 设备作用域：仅驻留当前客户端设备本地存储，不经服务端同步
  version: 1, // 初始 Schema 版本 1，预留后续 migrate 升级能力
  schema: UiDeviceSettingsSchema, // 绑定全默认值兜底的 11 字段设备 UI Schema
}); // 结束 deviceUiSettings 定义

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
  /** Phase 2 可选元数据指纹（基于 repos[].baseBranch 与排序后 reviewedHashes 计算，驱动跨端刷新；向后兼容旧消费方）。 */
  metaFingerprint: z.string().optional(), // 改动原因：追加可选 metaFingerprint；业务背景：支持 setBaseBranch/setFileReviewed 跨端即时失效缓存；影响范围：WorkspaceSummary 与 git-watcher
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
  /** Phase 2 可选字段：当前 HEAD 是否允许安全 Amend（异常 fail-closed 为 false，缺失时前端按 false 降级）。 */
  canAmend: z.boolean().optional(), // 改动原因：透出精确 Amend 资格；业务背景：防止改写已推送公共历史；影响范围：RepoChangesItem 与前端提交区
  /** Phase 2 可选字段：禁用 Amend 时的中文说明原因（仅 canAmend === false 时提供）。 */
  amendDisabledReason: z.string().optional(), // 改动原因：透出禁用 Amend 提示原因；业务背景：帮助开发者理解为何不可 Amend；影响范围：RepoChangesItem 与前端提交区
  /** Phase 2 可选字段：当前仓库是否已存在至少一个 HEAD 提交（unborn 空仓为 false）。 */
  hasHead: z.boolean().optional(), // 改动原因：显式标示是否存在 HEAD；业务背景：区分 unborn 空仓与常规仓库；影响范围：RepoChangesItem 与单仓提交/Unstage 逻辑
  /** Phase 2 可选字段：当前仓库是否处于 detached HEAD 状态。 */
  detachedHead: z.boolean().optional(), // 改动原因：显式标示 detached HEAD；业务背景：阻断 detached 态 Amend 与 Push；影响范围：RepoChangesItem 与前端提交区
  /** Phase 2 可选字段：最近一次提交说明（仅 canAmend === true 时返回，截断至 16384 字符供 Amend 预填）。 */
  lastCommitMessage: z.string().optional(), // 改动原因：仅在可安全 Amend 时透出最近提交说明；业务背景：避免不可 Amend 时泄漏或误用历史说明；影响范围：RepoChangesItem 与前端 Amend 预填
  /** Phase 2 可选字段：按当前工作区变更路径索引的 16 位流式组合 worktreeHash 映射。 */
  worktreeHashes: z.record(z.string(), z.string()).optional(), // 改动原因：随单仓快照同步透出全量变更文件组合指纹；业务背景：支撑 Stage/Unstage 0 误失效与大文件 0 漏失的已阅判定；影响范围：RepoChangesItem 与已阅状态机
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

/**
 * CONTRACT-MRP2001-01..04：Phase 2 统一受控业务错误码枚举。
 * 原因：为前端精准分支处置提供结构化错误码，避免依赖脆弱的自然语言 stderr 匹配。
 * 业务背景：涵盖多仓 Git 写操作、Hunk 级操作、跨仓批量提交、切换对比基准与文件已阅标记的全部拒绝与失败路径。
 * 影响范围：`shared/schema.ts`、`server/git-actions.ts`、`server/provisioner.ts` 及前端变更面板错误处理。
 */
export const GitActionErrorCodeSchema = z.enum([ // 定义 Phase 2 全量 15 个受控错误码枚举
  "WORKSPACE_NOT_FOUND", // 工作区不存在或非受管多仓工作区
  "REPO_NOT_FOUND", // repoId 不属于该多仓工作区
  "INVALID_PATH", // 路径为空、含 NUL、绝对路径、目录路径、不在变更集单一条目或祖先/后代路径冲突
  "HUNK_STALE", // diffHash 失配、hunkIndex 越界或 git apply --check 失败
  "BINARY_OR_TRUNCATED", // 二进制文件、字节截断(>512KB)/行数截断(>maxLines)大文件，或纯 rename/纯 chmod 无内容 Hunk
  "NOTHING_TO_COMMIT", // 暂存区无改动（非 amend 空提交）或提交说明空白
  "AMEND_FORBIDDEN", // 无 HEAD、detached HEAD、HEAD 已推送至 upstream 或已存在于任意远端分支
  "PUSH_CONFIG_UNSUPPORTED", // detached HEAD、remote.<r>.mirror=true、多 pushurl 或无法唯一解析目标远端/分支配置
  "PUSH_REJECTED", // non-fast-forward 或远端拒绝推送（严禁自动 --force）
  "NO_UPSTREAM", // 仓库未配置任何可用远端（git remote 为空）
  "BRANCH_NOT_FOUND", // 切换 baseBranch 时无法解析为真实本地/远端分支（拒绝纯 tag 与裸 SHA）
  "FILE_NOT_CHANGED", // 尝试对无工作区改动的文件写入 reviewedHashes
  "GIT_LOCKED", // 外部进程占用 .git/index.lock
  "GIT_TIMEOUT", // Git 子进程执行超时
  "GIT_ERROR", // 其余脱敏后的 Git 执行错误（如 pre-commit hook 失败、认证失败）
]); // 结束错误码枚举定义
export type GitActionErrorCode = z.output<typeof GitActionErrorCodeSchema>; // 导出 Phase 2 受控错误码联合类型

/**
 * 相对工作树路径校验（shared 层零 Node 依赖；服务端叠加 resolveSafeLeafInWorktree 真实路径边界校验）。
 * 原因：在 RPC 入口即拒绝空路径、超长路径、NUL 控制字符与 POSIX/Windows 绝对路径。
 * 业务背景：所有单文件/Hunk 写操作与已阅标记共享同一相对路径边界校验。
 * 影响范围：`GitActionInputSchema` 与 `SetFileReviewedInputSchema`。
 */
export const SafeRelativeRepoPathSchema = z // 定义仓库内相对路径 Schema
  .string() // 必须为字符串类型
  .min(1, "文件路径不能为空") // 拒绝空路径
  .max(4096, "文件路径过长") // 限制单路径最大长度防内存与参数溢出
  .refine( // 叠加安全字符与相对路径前缀校验
    (v) => !v.includes("\0") && !v.startsWith("/") && !v.startsWith("\\") && !/^[a-zA-Z]:[\\/]/.test(v), // 拒绝 NUL 字节及任意 POSIX/Windows 绝对路径
    "必须为仓库内相对路径", // 校验失败中文提示
  ); // 结束相对路径 Schema 定义

/**
 * 提交说明校验 Schema：拒绝纯空白且限制最大长度 16384 字符（供单仓提交与跨仓批量提交复用）。
 * 原因：统一前后端提交说明边界，允许保留多行换行并配合 stdin `-F -` 传递。
 * 业务背景：覆盖单仓 Commit/Amend 与跨仓 BatchCommit。
 * 影响范围：`GitActionInputSchema`（commit 分支）与 `BatchCommitInputSchema`。
 */
export const CommitMessageSchema = z // 定义提交说明边界校验 Schema
  .string() // 必须为字符串
  .refine((v) => v.trim().length >= 1, "提交说明不能为空") // 拒绝纯空白提交说明
  .refine((v) => v.length <= 16_384, "提交说明不能超过 16384 字符"); // 限制提交说明不超过 16384 字符

const GitActionBaseSchema = z.object({ // 抽取单仓 Git 写操作公共路由字段
  workspaceId: z.string().min(1), // 所属多仓工作区 ID
  repoId: z.string().min(1), // 目标子仓 ID
}); // 结束公共路由字段定义

/**
 * CONTRACT-MRP2001-01：单仓 Git 写操作入参 Schema（判别联合覆盖 8 类写动作）。
 */
export const GitActionInputSchema = z.discriminatedUnion("action", [ // 按 action 字面量精确区分 8 类写动作入参
  GitActionBaseSchema.extend({ // 动作 1：文件级 Stage
    action: z.literal("stageFile"), // 暂存单个文件
    path: SafeRelativeRepoPathSchema, // 目标文件相对路径
  }), // 结束 stageFile 分支
  GitActionBaseSchema.extend({ // 动作 2：文件级 Unstage
    action: z.literal("unstageFile"), // 取消暂存单个文件
    path: SafeRelativeRepoPathSchema, // 目标文件相对路径
  }), // 结束 unstageFile 分支
  GitActionBaseSchema.extend({ // 动作 3：文件级 Discard
    action: z.literal("discardFile"), // 还原已追踪工作树改动或删除 Untracked 文件
    path: SafeRelativeRepoPathSchema, // 目标文件相对路径
    /** 前端明确标示当前文件类型用于日志与防误判；服务端仍以真实 git status / lstat 为准。 */
    isUntracked: z.boolean().optional(), // 可选前端提示标记，服务端严禁信任
  }), // 结束 discardFile 分支
  GitActionBaseSchema.extend({ // 动作 4：Hunk 级 Stage
    action: z.literal("stageHunk"), // 仅暂存目标 Hunk
    path: SafeRelativeRepoPathSchema, // 目标文件相对路径
    hunkIndex: z.number().int().nonnegative(), // 0-based Hunk 下标
    expectedDiffHash: z.string().min(1).max(64), // 前端持有的原始 Diff 指纹（防过期误写）
  }), // 结束 stageHunk 分支
  GitActionBaseSchema.extend({ // 动作 5：Hunk 级 Unstage
    action: z.literal("unstageHunk"), // 仅从暂存区撤出目标 Hunk
    path: SafeRelativeRepoPathSchema, // 目标文件相对路径
    hunkIndex: z.number().int().nonnegative(), // 0-based Hunk 下标
    expectedDiffHash: z.string().min(1).max(64), // 前端持有的原始 Diff 指纹
  }), // 结束 unstageHunk 分支
  GitActionBaseSchema.extend({ // 动作 6：Hunk 级 Discard
    action: z.literal("discardHunk"), // 仅还原工作区目标 Hunk
    path: SafeRelativeRepoPathSchema, // 目标文件相对路径
    hunkIndex: z.number().int().nonnegative(), // 0-based Hunk 下标
    expectedDiffHash: z.string().min(1).max(64), // 前端持有的原始 Diff 指纹
  }), // 结束 discardHunk 分支
  GitActionBaseSchema.extend({ // 动作 7：单仓提交（支持未推 Amend 与分步 Push）
    action: z.literal("commit"), // 单仓提交动作
    message: CommitMessageSchema, // 提交说明文本
    amend: z.boolean().optional().default(false), // 是否修改最近一次未推送提交（默认 false）
    push: z.boolean().optional().default(false), // 提交成功后是否顺带执行显式单分支快进 Push（默认 false）
  }), // 结束 commit 分支
  GitActionBaseSchema.extend({ // 动作 8：独立 Push
    action: z.literal("push"), // 单仓显式单分支快进推送动作
  }), // 结束 push 分支
]); // 结束 GitActionInputSchema 定义
export type GitActionInput = z.output<typeof GitActionInputSchema>; // 导出补全默认值后的 Git 写操作入参类型
export type GitActionRawInput = z.input<typeof GitActionInputSchema>; // 导出允许省略默认字段的原始入参类型

export const CommitStepResultSchema = z.object({ // 定义提交分步结构化结果 Schema
  ok: z.boolean(), // 本地提交是否成功
  sha: z.string().min(1).optional(), // 成功后的完整 40 位 HEAD SHA
  shortSha: z.string().min(1).optional(), // 成功后的短 SHA
  error: z.string().optional(), // 失败时的脱敏错误说明
  code: GitActionErrorCodeSchema.optional(), // 失败时的受控错误码
}); // 结束 CommitStepResultSchema 定义
export type CommitStepResult = z.output<typeof CommitStepResultSchema>; // 导出提交分步结果类型

export const PushStepResultSchema = z.object({ // 定义推送分步结构化结果 Schema
  ok: z.boolean(), // 远端快进推送是否成功
  remote: z.string().optional(), // 实际解析出的唯一目标远端名
  branch: z.string().optional(), // 实际解析出的单一目标分支名
  error: z.string().optional(), // 失败时的脱敏错误说明
  code: GitActionErrorCodeSchema.optional(), // 失败时的受控错误码
}); // 结束 PushStepResultSchema 定义
export type PushStepResult = z.output<typeof PushStepResultSchema>; // 导出推送分步结果类型

export const GitActionOutputSchema = z.object({ // 定义 CONTRACT-MRP2001-01 结构化出参 Schema
  ok: z.boolean(), // 整体动作是否成功（Commit 成功而 Push 失败时为 false）
  action: z.enum([ // 回显执行的写动作类型
    "stageFile", // 文件级 Stage
    "unstageFile", // 文件级 Unstage
    "discardFile", // 文件级 Discard
    "stageHunk", // Hunk 级 Stage
    "unstageHunk", // Hunk 级 Unstage
    "discardHunk", // Hunk 级 Discard
    "commit", // 单仓 Commit/Amend/Commit&Push
    "push", // 单仓独立 Push
  ]), // 结束动作枚举
  repoId: z.string().min(1), // 目标子仓 ID
  /** action === "commit" 时返回（含 push: true 场景的分步提交结果）。 */
  commit: CommitStepResultSchema.optional(), // 可选提交分步结果
  /** action === "push" 或 (action === "commit" && input.push === true 且 commit 成功) 时返回。 */
  push: PushStepResultSchema.optional(), // 可选推送分步结果
  /** 自动清理的 reviewedHashes key 数量（仅 commit/discard 时出现）。 */
  prunedReviewedCount: z.number().int().nonnegative().optional(), // 可选已回收已阅记录计数
  code: GitActionErrorCodeSchema.optional(), // 顶层受控失败码
  error: z.string().optional(), // 顶层脱敏失败信息
}); // 结束 GitActionOutputSchema 定义
export type GitActionOutput = z.output<typeof GitActionOutputSchema>; // 导出单仓 Git 写操作出参类型

/**
 * CONTRACT-MRP2001-02：跨仓批量提交入参与出参 Schema（逐仓独立执行、不跨仓回滚、不包含 Push）。
 */
export const BatchCommitInputSchema = z.object({ // 定义跨仓批量提交入参 Schema
  workspaceId: z.string().min(1), // 所属多仓工作区 ID
  message: CommitMessageSchema, // 统一提交说明
  repoIds: z.array(z.string().min(1)).min(1, "请至少选择一个仓库").max(50), // 待提交子仓 ID 列表（1..50，服务端去重保序）
}); // 结束 BatchCommitInputSchema 定义
export type BatchCommitInput = z.output<typeof BatchCommitInputSchema>; // 导出批量提交入参类型

export const BatchCommitRepoResultSchema = z.object({ // 定义跨仓批量提交单仓明细结果 Schema
  repoId: z.string().min(1), // 子仓 ID
  alias: z.string().min(1), // 子仓展示别名
  ok: z.boolean(), // 该仓是否提交成功
  sha: z.string().min(1).optional(), // 成功时的完整提交 SHA
  shortSha: z.string().min(1).optional(), // 成功时的短提交 SHA
  error: z.string().optional(), // 失败时的脱敏错误原因
  code: GitActionErrorCodeSchema.optional(), // 失败时的受控错误码
}); // 结束单仓明细 Schema 定义
export type BatchCommitRepoResult = z.output<typeof BatchCommitRepoResultSchema>; // 导出单仓明细类型

export const BatchCommitOutputSchema = z.object({ // 定义跨仓批量提交整体出参 Schema
  workspaceId: z.string().min(1), // 所属工作区 ID
  allSucceeded: z.boolean(), // 是否全部去重子仓均成功
  succeededCount: z.number().int().nonnegative(), // 成功子仓数量
  failedCount: z.number().int().nonnegative(), // 失败子仓数量
  results: z.array(BatchCommitRepoResultSchema), // 按去重后顺序排列的逐仓结果列表
}); // 结束 BatchCommitOutputSchema 定义
export type BatchCommitOutput = z.output<typeof BatchCommitOutputSchema>; // 导出跨仓批量提交出参类型

/**
 * CONTRACT-MRP2001-03：切换子仓对比基准分支入参与出参 Schema（仅改元数据不动工作树）。
 */
export const SetBaseBranchInputSchema = z.object({ // 定义切换对比基准入参 Schema
  workspaceId: z.string().min(1), // 所属工作区 ID
  repoId: z.string().min(1), // 目标子仓 ID
  baseBranch: SafeBranchNameSchema, // 目标对比基准分支名（服务端按严格分支 ref 校验）
}); // 结束 SetBaseBranchInputSchema 定义
export type SetBaseBranchInput = z.output<typeof SetBaseBranchInputSchema>; // 导出切换对比基准入参类型

export const SetBaseBranchOutputSchema = z.object({ // 定义切换对比基准出参 Schema
  workspaceId: z.string().min(1), // 所属工作区 ID
  repoId: z.string().min(1), // 目标子仓 ID
  baseBranch: SafeBranchNameSchema, // 生效后的基准分支名
  changed: z.boolean(), // 是否产生实际变更（幂等同值返回 false）
  meta: MultiRepoMetaSchema, // 双写完成后的最新工作区元数据快照
}); // 结束 SetBaseBranchOutputSchema 定义
export type SetBaseBranchOutput = z.output<typeof SetBaseBranchOutputSchema>; // 导出切换对比基准出参类型

/**
 * CONTRACT-MRP2001-04：文件已阅标记切换入参与出参 Schema（双写 reviewedHashes 并广播 metaFingerprint）。
 */
export const SetFileReviewedInputSchema = z.object({ // 定义文件已阅标记入参 Schema
  workspaceId: z.string().min(1), // 所属工作区 ID
  repoId: z.string().min(1), // 目标子仓 ID
  path: SafeRelativeRepoPathSchema, // 目标文件仓库内相对路径
  reviewed: z.boolean(), // true 写入当前 worktreeHash，false 取消已阅删除对应 key
}); // 结束 SetFileReviewedInputSchema 定义
export type SetFileReviewedInput = z.output<typeof SetFileReviewedInputSchema>; // 导出文件已阅标记入参类型

export const SetFileReviewedOutputSchema = z.object({ // 定义文件已阅标记出参 Schema
  workspaceId: z.string().min(1), // 所属工作区 ID
  repoId: z.string().min(1), // 目标子仓 ID
  path: z.string().min(1), // 目标文件相对路径
  reviewed: z.boolean(), // 生效后的已阅状态
  worktreeHash: z.string().nullable(), // reviewed=true 时为 16 位组合指纹，false 时为 null
  reviewedHashes: z.record(z.string(), z.string()), // 双写完成后的最新全工作区 reviewedHashes 映射
}); // 结束 SetFileReviewedOutputSchema 定义
export type SetFileReviewedOutput = z.output<typeof SetFileReviewedOutputSchema>; // 导出文件已阅标记出参类型
