import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { PaseoWorkspaceCreateOptions } from "@getpaseo/client";
import type { PluginHookWorkspace } from "@getpaseo/plugin/server";
import {
  AttachRepoInputSchema,
  type AttachRepoInput,
  type AttachRepoOutput,
  type BranchList,
  CreateRepoSpecSchema,
  type CreateRepoSpec,
  CreateWorkspaceInputSchema,
  type CreateWorkspaceInput,
  type CreateWorkspaceOutput,
  DetachRepoInputSchema,
  type DetachRepoInput,
  type DetachRepoOutput,
  ListMultiRepoWorkspacesInputSchema,
  type ListMultiRepoWorkspacesInput,
  type ListMultiRepoWorkspacesOutput,
  type MultiRepoMeta,
  MultiRepoMetaSchema,
  type MultiRepoSettings,
  type MultiRepoWorkspaceItem,
  type PreArchiveCheck,
  type RepoArchiveCheckItem,
  type RepoBinding,
  isSafePathSegment,
} from "../shared/schema";
import {
  expandHomeDir,
  isPathInside,
  mapWithConcurrency,
  resolveSafeWorkspaceDir,
  resolveSafeWorktreeDir,
  runGit,
} from "./git-exec";
import {
  MultiRepoIndex,
  defaultMultiRepoIndex,
  emitWorkspaceTopologyChanged,
} from "./multi-repo-index";

export const MULTI_REPO_META_FILENAME = ".multi-repo.json";
export const MULTI_REPO_AGENTS_FILENAME = "AGENTS.md"; // 改动原因：导出根目录受管引导文件名常量；业务背景：方案 C 在聚合根目录仅生成 AGENTS.md（不生成 CLAUDE.md）提示多仓规则；影响范围：provisioner.ts 根文件生成、保留别名校验与归档清理

// 改动原因：定义聚合根目录保留文件名小写集合；业务背景：在大小写不敏感文件系统（如 macOS APFS）下防止子仓别名撞名覆盖 .multi-repo.json 或 AGENTS.md（不占 claude.md）；影响范围：createMultiRepoWorkspace 与 attachRepo 别名校验
const RESERVED_ROOT_FILENAMES = new Set<string>([
  MULTI_REPO_META_FILENAME.toLowerCase(), // 保留元数据镜像文件名（小写归一化）
  MULTI_REPO_AGENTS_FILENAME.toLowerCase(), // 保留受管引导文件名 agents.md（小写归一化，不占 claude.md）
]);

// 改动原因：定义归档读取受管 AGENTS.md 的最大字节门禁（16KB）；业务背景：防止归档时误读超大非受管文件；影响范围：cleanupArchivedMultiRepo
const MANAGED_AGENTS_MAX_BYTES = 16384;

// 改动原因：定义角色中立的聚合根目录静态受管 AGENTS.md v1 模板（文件末尾保留单个换行）；业务背景：不硬编码动态子仓/分支且不含 Lead 专属指令，适配 Lead/Worker/CLI 等所有进入聚合根目录的 Agent；影响范围：buildManagedAgentsMd / isUnmodifiedManagedAgentsMd / createMultiRepoWorkspace
const MANAGED_AGENTS_MD_V1 = [
  "<!-- paseo-multi-repo:managed v1 -->", // 受管模板版本头标识
  "# Multi-Repo Workspace Guide", // 引导标题
  "", // 段落分隔空行
  "本目录是跨仓库聚合工作区，仅用于组织多个独立 Git 仓库的 worktree，**本身不是 Git 仓库**。", // 明确聚合目录定位与非 Git 仓属性
  "", // 段落分隔空行
  "## 必循规则", // 规则小节标题
  "", // 段落分隔空行
  "1. **先确认拓扑**：子仓库别名、绝对路径与分支信息以当前目录的 `.multi-repo.json`（或 Paseo 注入的 `multi_repo_list` / 运行时指令）为唯一事实源。", // 规则 1：拓扑唯一事实源
  "2. **遵循各子仓指令**：进入、调研或修改任意子仓库目录前，必须先检查并读取该子仓库根目录及目标子目录下的 `AGENTS.md`、`CLAUDE.md`（若同时存在则全部读取）及对应局部规范，严格按目标子仓规则执行。", // 规则 2：子仓规则读取要求
  "3. **规则与变更隔离**：不同服务仓库的架构、测试与构建约束不可混用；所有文件编辑、Git 操作与构建测试命令必须显式限定在对应子仓库目录内（如使用绝对路径或 `git -C <repoPath>`），不要在聚合根目录直接混写业务代码。", // 规则 3：跨仓规则与命令隔离
  "4. **单仓角色边界**：若当前会话已被限定为单个子仓库的执行角色，仅允许修改分配的目标子仓库，其他兄弟仓库仅作只读契约参照。", // 规则 4：角色中立的单仓边界说明
  "", // 段落分隔空行
  "> 本文件由 `paseo-multi-repo` 自动生成；若手动修改内容，工作区归档时将自动保留本文件。", // 自动生成与归档保留提示
  "", // 尾随空项确保 join("\n") 末尾恰好保留单个 \n
].join("\n"); // 拼接为规范 LF 换行文本

// 改动原因：维护受管 AGENTS.md 精确版本集合；业务背景：归档清理仅精确匹配受管历史/当前未修改版本才允许自动删除，后续升级 v2 时可在此追加兼容；影响范围：isUnmodifiedManagedAgentsMd
const MANAGED_AGENTS_MD_VERSIONS = new Set<string>([
  MANAGED_AGENTS_MD_V1, // 注册 v1 受管模板全文
]);

/**
 * 改动原因：构造当前版本的聚合根目录受管 AGENTS.md 文本。
 * 业务背景：供创建工作区落盘与单测断言复用同一事实源，避免模板漂移。
 * 影响范围：writeManagedAgentsFile 与测试校验。
 */
export function buildManagedAgentsMd(): string { // 导出受管 AGENTS.md 构造函数
  return MANAGED_AGENTS_MD_V1; // 返回带单个尾换行的 v1 模板内容
} // 结束 buildManagedAgentsMd

/**
 * 改动原因：判断给定 AGENTS.md 文本是否为未经用户修改的受管模板。
 * 业务背景：归档前将 CRLF 归一化为 LF 后与受管版本集合精确比对，任何用户手改都会返回 false 从而保留现场。
 * 影响范围：cleanupArchivedMultiRepo 与单测校验。
 */
export function isUnmodifiedManagedAgentsMd(content: string): boolean { // 导出受管内容未修改判定函数
  const normalized = content.replace(/\r\n/g, "\n"); // 将 Windows CRLF 归一化为 LF 防止换行符差异误判
  return MANAGED_AGENTS_MD_VERSIONS.has(normalized); // 精确匹配受管模板版本集合
} // 结束 isUnmodifiedManagedAgentsMd

/**
 * Provisioner 依赖的 Paseo 服务端 API 最小子集，兼容真实 `@getpaseo/client` 与单测 mock。
 */
export interface ProvisionerWorkspaceHandle {
  readonly id: string;
  readonly directory: string | null;
  readonly metadata: Record<string, unknown> | null;
  refresh?(options?: { requestId?: string }): Promise<{ metadata?: Record<string, unknown> | null } | null>;
  setMetadata(patch: Record<string, unknown>): Promise<void>;
}

export interface ProvisionerWorkspaceListEntry {
  readonly id: string;
  readonly metadata?: Record<string, unknown> | null;
}

export interface ProvisionerPaseoApi {
  readonly workspaces: {
    create(options: PaseoWorkspaceCreateOptions): Promise<ProvisionerWorkspaceHandle>;
    ref(workspace: string): ProvisionerWorkspaceHandle;
    list?(options?: {
      page?: { limit: number; cursor?: string };
    }): Promise<{
      entries: readonly ProvisionerWorkspaceListEntry[];
      pageInfo?: { hasMore?: boolean; nextCursor?: string | null };
    }>;
  };
}

export interface ProvisionerMutationOptions {
  baseDir?: string;
  index?: MultiRepoIndex;
  /** 可选宿主句柄，用于归档锁内复读最新权威 metadata */
  paseo?: ProvisionerPaseoApi;
}

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * T2: 按 `workspaceId` 维护进程内异步互斥锁，串行化 `attachRepo`、`detachRepo` 与 `cleanupArchivedMultiRepo`，
 * 防止并发读写 metadata、磁盘镜像与 Git worktree 时发生后写覆盖或状态背离。
 */
const workspaceLocks = new Map<string, Promise<void>>();

export async function withWorkspaceLock<T>(
  workspaceId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = workspaceLocks.get(workspaceId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(
    () => gate,
    () => gate,
  );
  workspaceLocks.set(workspaceId, tail);

  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (workspaceLocks.get(workspaceId) === tail) {
      workspaceLocks.delete(workspaceId);
    }
  }
}

async function realpathSafe(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

/**
 * 归一化可能尚不存在的目标路径：沿祖先目录向上定位首个真实存在目录并解析 `realpath`，
 * 消除 macOS `/var` -> `/private/var` 等软链接在缺失目录校验时的路径偏差。
 */
async function canonicalizePath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await fs.realpath(resolved);
  } catch {
    const trailing: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      trailing.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor = await fs.realpath(current);
        return path.join(realAncestor, ...trailing);
      } catch {
        // 继续向上查找存在祖先
      }
    }
  }
}

/**
 * 校验目标目录是否为合法 Git 仓库，并返回规范化后的真实仓库根目录。
 */
async function assertValidGitRepo(repoRootInput: string): Promise<string> {
  const repoRoot = path.resolve(expandHomeDir(repoRootInput));
  try {
    const stat = await fs.stat(repoRoot);
    if (!stat.isDirectory()) {
      throw new Error(`路径不是目录: ${repoRoot}`);
    }
  } catch (err) {
    throw new Error(`仓库目录不存在或不可访问 (${repoRoot}): ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    await runGit(repoRoot, ["rev-parse", "--git-dir"]);
  } catch (err) {
    throw new Error(`路径不是合法 Git 仓库 (${repoRoot}): ${err instanceof Error ? err.message : String(err)}`);
  }
  return repoRoot;
}

/**
 * 解析 `git worktree list --porcelain` 输出中的所有规范化 worktree 路径集合（兼容缺失目录）。
 */
async function listRegisteredWorktreeRealpaths(repoRoot: string): Promise<Set<string>> {
  const out = await runGit(repoRoot, ["worktree", "list", "--porcelain"]);
  const paths = new Set<string>();
  const blocks = out.trim().split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith("worktree ")) {
        const wtPath = line.slice("worktree ".length).trim();
        if (wtPath) {
          paths.add(await canonicalizePath(wtPath));
        }
      }
    }
  }
  return paths;
}

/**
 * S2 + T3: 当目标 `worktreePath` 物理目录已缺失时，精准清理该单条 worktree 的 Git admin 注册目录：
 * - 先校验 `git worktree list --porcelain` 确有该精确路径注册且非主仓根；
 * - 再遍历 `<commonGitDir>/worktrees/<entry>`，仅当其 `gitdir` 文件指向 `<worktreePath>/.git` 时才删除该单条 admin 目录；
 * - 绝不执行仓库级全局 `git worktree prune`，确保不误删源仓内其他暂时移走或无关的 worktree 注册。
 */
async function pruneSingleMissingWorktreeAdmin(repoRoot: string, worktreePath: string): Promise<void> {
  const [registered, targetCanonical, repoRootCanonical] = await Promise.all([
    listRegisteredWorktreeRealpaths(repoRoot),
    canonicalizePath(worktreePath),
    canonicalizePath(repoRoot),
  ]);
  if (targetCanonical === repoRootCanonical || !registered.has(targetCanonical)) {
    return;
  }

  const commonDirRaw = (await runGit(repoRoot, ["rev-parse", "--git-common-dir"])).trim();
  if (!commonDirRaw) return;
  const commonGitDir = path.isAbsolute(commonDirRaw)
    ? path.resolve(commonDirRaw)
    : path.resolve(repoRoot, commonDirRaw);
  const worktreesAdminDir = path.join(commonGitDir, "worktrees");

  let entries: string[];
  try {
    entries = await fs.readdir(worktreesAdminDir);
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return;
    throw err;
  }

  for (const entryName of entries) {
    const entryDir = path.join(worktreesAdminDir, entryName);
    const entryStat = await lstatOrNull(entryDir);
    if (!entryStat || entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
      continue;
    }

    const gitdirFile = path.join(entryDir, "gitdir");
    let rawGitdir = "";
    try {
      rawGitdir = (await fs.readFile(gitdirFile, "utf8")).trim();
    } catch {
      continue;
    }
    if (!rawGitdir) continue;

    const resolvedGitdir = path.isAbsolute(rawGitdir)
      ? path.resolve(rawGitdir)
      : path.resolve(entryDir, rawGitdir);
    if (path.basename(resolvedGitdir) !== ".git") continue;

    const entryWtCanonical = await canonicalizePath(path.dirname(resolvedGitdir));
    if (entryWtCanonical === targetCanonical) {
      await fs.rm(entryDir, { recursive: true, force: true });
    }
  }
}

/**
 * 解析 `git worktree list --porcelain` 输出，返回 `branchName -> worktreePath` 占用映射。
 * 仅记录挂载到 `refs/heads/<branch>` 的工作树，忽略 detached HEAD 与 bare 条目。
 */
export function parseWorktreePorcelain(porcelainOutput: string): Record<string, string> {
  const occupied: Record<string, string> = {};
  const blocks = porcelainOutput.trim().split(/\r?\n\r?\n/);

  for (const block of blocks) {
    if (!block.trim()) continue;
    let worktreePath: string | null = null;
    let branchRef: string | null = null;

    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith("worktree ")) {
        worktreePath = line.slice("worktree ".length).trim();
      } else if (line.startsWith("branch ")) {
        branchRef = line.slice("branch ".length).trim();
      }
    }

    if (worktreePath && branchRef && branchRef.startsWith("refs/heads/")) {
      const branchName = branchRef.slice("refs/heads/".length);
      if (branchName && branchName !== "__proto__") {
        Object.defineProperty(occupied, branchName, {
          value: worktreePath,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
  }

  return occupied;
}

/**
 * 列出单个 Git 仓库的默认分支、本地分支、远端分支以及被 worktree 占用的分支映射。
 */
export async function listBranches(repoRootInput: string): Promise<BranchList> {
  const repoRoot = await assertValidGitRepo(repoRootInput);

  const [localRaw, remoteRaw, worktreeRaw, originHeadRaw, currentHeadRaw] = await Promise.all([
    runGit(repoRoot, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]).catch(() => ""),
    runGit(repoRoot, ["for-each-ref", "--format=%(refname)%09%(refname:short)%09%(symref)", "refs/remotes"]).catch(() => ""), // 携带完整 refname 与 symref，用于精准剔除 refs/remotes/<remote>/HEAD（其 short 名为裸 origin）
    runGit(repoRoot, ["worktree", "list", "--porcelain"]),
    runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]).catch(() => ""),
    runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => ""),
  ]);

  const localBranches = localRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const remoteBranches = Array.from( // 去重并严格剔除 remote HEAD 符号引用（如 refs/remotes/origin/HEAD 的短名 origin）
    new Set( // 避免同名远端分支重复
      remoteRaw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => { // 解析 tab 分隔的 fullRef / shortName / symref
          const [fullRef = "", shortName = "", symref = ""] = line.split("\t"); // 拆分三个字段
          if (symref.trim()) return ""; // 符号引用（例如 origin/HEAD -> refs/remotes/origin/main）不是真实分支
          if (fullRef.endsWith("/HEAD") || shortName.endsWith("/HEAD")) return ""; // 过滤显式 HEAD 结尾项
          const normalized = shortName.trim(); // 规范化短名称
          if (!normalized || !normalized.includes("/")) return ""; // 过滤裸远端名（如 origin），合法远端分支必为 <remote>/<branch>
          return normalized; // 保留真实远端分支
        })
        .filter(Boolean), // 清除被过滤的空项
    ),
  );

  const occupiedByWorktrees = parseWorktreePorcelain(worktreeRaw);

  let defaultBranch: string | null = null;
  const originHead = originHeadRaw.trim();
  if (originHead.startsWith("origin/")) {
    defaultBranch = originHead.slice("origin/".length);
  } else {
    const currentHead = currentHeadRaw.trim();
    if (currentHead && currentHead !== "HEAD") {
      defaultBranch = currentHead;
    } else if (localBranches.includes("main")) {
      defaultBranch = "main";
    } else if (localBranches.includes("master")) {
      defaultBranch = "master";
    } else if (localBranches.length > 0) {
      defaultBranch = localBranches[0]!;
    }
  }

  return {
    defaultBranch,
    localBranches,
    remoteBranches,
    occupiedByWorktrees,
  };
}

/**
 * 列出并安全解析宿主的全部（或指定 ID 集合的）多仓工作区元信息。
 * 全量扫描时同步刷新内存索引 `MultiRepoIndex`。
 */
export async function listMultiRepoWorkspaces(
  paseo: ProvisionerPaseoApi,
  rawInput?: ListMultiRepoWorkspacesInput,
  index: MultiRepoIndex = defaultMultiRepoIndex,
): Promise<ListMultiRepoWorkspacesOutput> {
  const input = ListMultiRepoWorkspacesInputSchema.parse(rawInput ?? {});
  const filterSet = input.workspaceIds ? new Set(input.workspaceIds) : null;
  if (filterSet && filterSet.size === 0) {
    return { workspaces: [] };
  }

  if (typeof paseo.workspaces.list !== "function") {
    throw new Error("当前宿主 Paseo API 不支持 workspaces.list()");
  }

  const scanStartRevision = index.currentRevision;
  const workspaces: MultiRepoWorkspaceItem[] = [];
  const seenIds = new Set<string>();
  let cursor: string | undefined;

  for (let page = 0; page < 50; page++) {
    const result = await paseo.workspaces.list(
      cursor ? { page: { limit: 100, cursor } } : undefined,
    );
    for (const entry of result.entries) {
      if (seenIds.has(entry.id)) continue;
      seenIds.add(entry.id);
      if (filterSet && !filterSet.has(entry.id)) continue;
      const parsed = MultiRepoMetaSchema.safeParse(entry.metadata?.multiRepo);
      if (parsed.success) {
        workspaces.push({
          workspaceId: entry.id,
          meta: parsed.data,
        });
      }
    }
    if (!result.pageInfo?.hasMore || !result.pageInfo.nextCursor) {
      break;
    }
    cursor = result.pageInfo.nextCursor;
  }

  if (!filterSet) {
    index.replaceFromScan(workspaces, scanStartRevision);
  } else {
    for (const item of workspaces) {
      index.set(item.workspaceId, item.meta);
    }
  }

  return { workspaces };
}

/**
 * 解析并校验基础分支对应的 Git ref，依次匹配本地分支、显式 ref、origin 远端分支。
 */
async function resolveBaseRef(repoRoot: string, baseBranch: string): Promise<string> {
  const candidates = [
    `refs/heads/${baseBranch}`,
    baseBranch,
    `refs/remotes/origin/${baseBranch}`,
    `refs/remotes/${baseBranch}`,
  ];
  for (const ref of candidates) {
    try {
      await runGit(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      return ref;
    } catch {
      // 继续尝试下一个候选 ref
    }
  }
  throw new Error(`仓库 (${repoRoot}) 中不存在基准分支或提交: ${baseBranch}`);
}

/**
 * 判断本地分支 `refs/heads/<branch>` 是否已存在。
 */
async function localBranchExists(repoRoot: string, branch: string): Promise<boolean> {
  try {
    await runGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * 改动原因：抽出聚合根目录通用原子写文件函数，供 `.multi-repo.json` 与受管 `AGENTS.md` 共用。
 * 业务背景：复用 T2 + T3 原子写安全基线（拒绝非物理目录/symlink 根、同目录 wx 0o644 临时文件 + fsync + close + rename 原子替换），避免跟随已有 symlink 向外部目标写入。
 * 影响范围：writeMetaMirrorFile 与 writeManagedAgentsFile。
 */
async function writeRootFileAtomic(rootDir: string, filename: string, payload: string): Promise<string> { // 聚合根受管文件通用原子写入辅助函数
  const rootStat = await fs.lstat(rootDir); // 检查聚合根目录本身状态（不跟随符号链接）
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) { // 拒绝符号链接或非目录根路径
    throw new Error(`拒绝写入受管根文件 (${filename})：聚合工作区根目录不是合法物理目录 (${rootDir})`); // 抛出清晰中文安全错误
  } // 结束根目录物理合法性检查

  const targetPath = path.join(rootDir, filename); // 拼接最终目标文件路径
  const tmpPrefix = filename.startsWith(".") ? filename : `.${filename}`; // 确保临时文件始终以点前缀隐藏
  const tmpPath = path.join(rootDir, `${tmpPrefix}.tmp.${process.pid}.${crypto.randomUUID()}`); // 构造同目录唯一临时文件路径

  try { // 独占创建临时文件、落盘同步后原子替换目标文件
    const fh = await fs.open(tmpPath, "wx", 0o644); // 以 wx 独占模式与 0o644 权限创建临时文件
    try { // 写入完整文本并刷盘，确保异常时也会关闭句柄
      await fh.writeFile(payload, "utf8"); // 写入 UTF-8 文本内容
      await fh.sync(); // 强制刷盘防止掉电/崩溃半写文件
    } finally { // 无论写入是否失败均关闭文件句柄
      await fh.close(); // 关闭临时文件描述符
    } // 结束句柄内写操作
    await fs.rename(tmpPath, targetPath); // 同目录原子替换目标文件（覆盖 symlink 本身而不跟随目标）
    return targetPath; // 返回已写出的受管根文件绝对路径供调用方登记回滚清单
  } catch (err) { // 任一步失败均清理临时文件并原样上抛异常
    await fs.unlink(tmpPath).catch(() => {}); // 清理未完成临时文件
    throw err; // 向上传播写入失败
  } // 结束原子写流程
} // 结束 writeRootFileAtomic

/**
 * T2 + T3: 将 `.multi-repo.json` 镜像文件原子替换到聚合工作区根目录：
 * - 先校验 `rootDir` 自身不是符号链接；
 * - 使用同目录唯一临时文件 (`wx` 独占创建) 写完并关闭后再 `fs.rename` 原子替换；
 * - 若已有 `.multi-repo.json` 被篡改为 symlink，`rename` 直接覆盖链接本身，绝不跟随向外部目标写入。
 */
export async function writeMetaMirrorFile(rootDir: string, meta: MultiRepoMeta): Promise<void> {
  const payload = `${JSON.stringify(meta, null, 2)}\n`; // 序列化权威多仓元数据并保留末尾换行
  await writeRootFileAtomic(rootDir, MULTI_REPO_META_FILENAME, payload); // 改动原因：复用通用原子写辅助函数；业务背景：消除与 AGENTS.md 写入的重复原子写代码；影响范围：writeMetaMirrorFile
}

/**
 * 改动原因：将静态受管 `AGENTS.md` 原子写入聚合工作区根目录（绝不生成 `CLAUDE.md`）。
 * 业务背景：方案 C 在创建多仓工作区时提供角色中立的根目录引导文档。
 * 影响范围：createMultiRepoWorkspace。
 */
async function writeManagedAgentsFile(rootDir: string): Promise<string> { // 写入受管 AGENTS.md 文件并返回绝对路径
  return writeRootFileAtomic(rootDir, MULTI_REPO_AGENTS_FILENAME, buildManagedAgentsMd()); // 复用原子写辅助函数落盘受管模板
} // 结束 writeManagedAgentsFile

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function lstatOrNull(targetPath: string): Promise<Awaited<ReturnType<typeof fs.lstat>> | null> {
  try {
    return await fs.lstat(targetPath);
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

/**
 * T3: 校验单个子仓 worktree 的物理路径与 Git 注册所有权关系：
 * 1. `alias` 合法且 `worktreePath` 词法落在 `meta.rootDir` 内；
 * 2. 若目录存在：非 symlink、物理 `realpath` 严格落在 `realRootDir` 内；
 * 3. 无论目录存在与否，均必须精确注册在 `repoRoot` 的 `git worktree list --porcelain` 中（绝不放行未注册缺失目录）。
 */
async function verifySingleRepoOwnership(
  realRootDir: string,
  metaRootDir: string,
  repo: RepoBinding,
): Promise<{ valid: boolean; reason?: string }> {
  if (!isSafePathSegment(repo.alias)) {
    return { valid: false, reason: `子仓别名非法 (${repo.alias})` };
  }
  if (!isPathInside(metaRootDir, repo.worktreePath)) {
    return { valid: false, reason: `子仓路径超出聚合根目录边界 (${repo.worktreePath})` };
  }

  const wtLstat = await lstatOrNull(repo.worktreePath);
  if (wtLstat && (wtLstat.isSymbolicLink() || !wtLstat.isDirectory())) {
    return { valid: false, reason: `子仓路径是符号链接或非目录 (${repo.worktreePath})` };
  }

  const canonicalWt = wtLstat
    ? await fs.realpath(repo.worktreePath)
    : await canonicalizePath(repo.worktreePath);
  if (!isPathInside(realRootDir, canonicalWt)) {
    return { valid: false, reason: `子仓物理 realpath 越出工作区根目录 (${canonicalWt})` };
  }

  try {
    const registered = await listRegisteredWorktreeRealpaths(repo.repoRoot);
    const realRepoRoot = await canonicalizePath(repo.repoRoot);
    if (!registered.has(canonicalWt) || canonicalWt === realRepoRoot) {
      return {
        valid: false,
        reason: wtLstat
          ? `子仓目录未注册在源仓库 (${repo.repoRoot}) 的 worktree 列表中`
          : `缺失的子仓目录未注册在源仓库 (${repo.repoRoot}) 的 worktree 列表中`,
      };
    }
  } catch (err) {
    return {
      valid: false,
      reason: `无法核验源仓库 worktree 注册表 (${repo.repoRoot}): ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  return { valid: true };
}

export interface WorkspaceOwnershipResult {
  realRootDir: string;
}

/**
 * T3: 校验多仓工作区物理路径、宿主 `workspace.directory`、`baseDir` 与全部子仓所有权：
 * - `lstat(rootDir)` 不得为符号链接且必须是目录；
 * - `realpath(rootDir) === realpath(workspace.directory)`（若宿主记录提供 directory/cwd）；
 * - 若提供 `baseDir`，`realpath(rootDir)` 必须严格位于 `realpath(baseDir)` 内；
 * - 每个 `repo.worktreePath` 的 `realpath` 必须严格位于 `realpath(rootDir)` 内且存在于 `git worktree list --porcelain` 中。
 */
export async function verifyWorkspaceOwnership(
  workspace: { readonly directory?: string | null; readonly cwd?: string },
  meta: MultiRepoMeta,
  baseDir?: string,
): Promise<WorkspaceOwnershipResult> {
  if (!isSafePathSegment(meta.slug)) {
    throw new Error(`工作区 slug 非法 (${meta.slug})`);
  }

  const rootLstat = await lstatOrNull(meta.rootDir);
  if (!rootLstat || rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new Error(`所有权校验失败：工作区根目录不存在或为符号链接 (${meta.rootDir})`);
  }

  const realRootDir = await fs.realpath(meta.rootDir);

  if (baseDir !== undefined) {
    const resolvedBase = expandHomeDir(baseDir);
    const realBase = await realpathSafe(resolvedBase);
    if (!isPathInside(realBase, realRootDir)) {
      throw new Error(`所有权校验失败：工作区目录 (${realRootDir}) 不在配置根目录 (${realBase}) 内`);
    }
  }

  const workspaceDir = "directory" in workspace ? workspace.directory : workspace.cwd;
  if (workspaceDir === null) {
    throw new Error("所有权校验失败：宿主工作区缺少 directory 绑定");
  }
  if (typeof workspaceDir === "string") {
    const realWsDir = await realpathSafe(workspaceDir);
    if (realWsDir !== realRootDir) {
      throw new Error(
        `所有权校验失败：meta.rootDir (${realRootDir}) 与宿主工作区目录 (${realWsDir}) 不一致`,
      );
    }
  }

  for (const repo of meta.repos) {
    const repoCheck = await verifySingleRepoOwnership(realRootDir, meta.rootDir, repo);
    if (!repoCheck.valid) {
      throw new Error(`所有权校验失败 (${repo.alias}): ${repoCheck.reason}`);
    }
  }

  return { realRootDir };
}

interface WorktreeAttempt {
  repoRoot: string;
  worktreePath: string;
  branch: string;
  createdNewBranch: boolean;
  baseCommitSha: string | null;
}

/**
 * P1-5：内部专用分支占用异常类，避免在尚未确认回滚清理零失败前提前打上 `[BRANCH_CONFLICT]` 可重试标记。
 * 业务背景：多仓第二仓冲突时若第一仓回滚失败，必须改抛不可重试的 `[ROLLBACK_INCOMPLETE]` 错误，杜绝客户端自动换名重试后遗留孤儿 worktree/分支。
 * 影响范围：`createSingleWorktree` 与 `createMultiRepoWorkspace` 回滚错误裁定。
 */
class BranchConflictError extends Error { // 定义内部结构化分支占用异常
  readonly branch: string; // 被占用的目标分支名
  readonly existingHolder: string; // 当前占用该分支的 worktree 路径

  constructor(branch: string, existingHolder: string) { // 保留原有中文错误文案兼容既有断言
    super(`分支 "${branch}" 已被现有 worktree 占用 (${existingHolder})`); // 构造原始中文报错信息
    this.name = "BranchConflictError"; // 标记异常名称
    this.branch = branch; // 记录分支名
    this.existingHolder = existingHolder; // 记录占用路径
  } // 结束构造函数
} // 结束分支占用异常类定义

/**
 * S2: 在主仓库下为子仓挂载 worktree，并在调用 `git worktree add` 前记录尝试项与基准提交 SHA，
 * 以便 `post-checkout` 失败或后续仓失败时能完整清理失败仓自身与新建分支。
 */
async function createSingleWorktree(
  repoRoot: string,
  worktreePath: string,
  spec: CreateRepoSpec,
  onAttempt?: (attempt: WorktreeAttempt) => void,
): Promise<WorktreeAttempt> {
  if (await pathExists(worktreePath)) {
    throw new Error(`目标 worktree 目录已存在: ${worktreePath}`);
  }

  const branchInfo = await listBranches(repoRoot);
  const existingHolder = Object.hasOwn(branchInfo.occupiedByWorktrees, spec.branch)
    ? branchInfo.occupiedByWorktrees[spec.branch]
    : undefined;
  if (existingHolder) {
    // P1-5：此处先抛未打可重试标记的 BranchConflictError，仅在 createMultiRepoWorkspace 确认回滚清理零失败后再授予 [BRANCH_CONFLICT]
    throw new BranchConflictError(spec.branch, existingHolder);
  }

  const existsLocally = await localBranchExists(repoRoot, spec.branch);
  if (existsLocally) {
    const attempt: WorktreeAttempt = {
      repoRoot,
      worktreePath,
      branch: spec.branch,
      createdNewBranch: false,
      baseCommitSha: null,
    };
    onAttempt?.(attempt);
    await runGit(repoRoot, ["worktree", "add", worktreePath, spec.branch]);
    return attempt;
  }

  const baseRef = await resolveBaseRef(repoRoot, spec.baseBranch);
  const baseCommitSha = (await runGit(repoRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`])).trim();
  const attempt: WorktreeAttempt = {
    repoRoot,
    worktreePath,
    branch: spec.branch,
    createdNewBranch: true,
    baseCommitSha,
  };
  onAttempt?.(attempt);
  await runGit(repoRoot, ["worktree", "add", "-b", spec.branch, worktreePath, baseRef]);
  return attempt;
}

/**
 * P1-5：回滚清理结果快照，精确记录本次逆序回滚是否零失败及每条清理失败摘要。
 */
interface RollbackWorktreesResult { // 定义回滚结果结构
  readonly clean: boolean; // 是否确认全部回滚步骤零失败
  readonly errors: readonly string[]; // 清理过程中捕获的失败摘要列表
} // 结束回滚结果接口定义

/**
 * S2 + T1 + P1-5: 逆序回滚本次事务已尝试的全部 worktree（含在 `post-checkout` 等阶段失败但已由 Git 注册的仓）：
 * - 目录存在时执行 `git worktree remove --force`，若目录已缺失则精准清理该单条 admin 注册（严禁运行全局 `git worktree prune`）；
 * - 若是本次事务新建的本地分支且当前 ref 仍指向 `baseCommitSha` 且未被其他 worktree 占用，执行 `git branch -D -- <branch>` 回收；
 * - 仅当 `rootDir` 为本次事务独占认领且内容清空后，通过 `fs.rmdir(rootDir)` 移除空目录（绝不误删并发工作区）；
 * - 全程追踪 cleanupErrors 并返回 `{ clean, errors }`，绝不静默吞错掩盖遗留孤儿资源。
 */
async function rollbackWorktrees(
  attempts: ReadonlyArray<WorktreeAttempt>,
  rootDir: string,
  claimedRootDir: boolean,
  wroteRootFiles: ReadonlyArray<string>, // 改动原因：将单文件布尔标记升级为已写出的受管根文件绝对路径数组；业务背景：方案 C 需在回滚时一并清理 .multi-repo.json 与 AGENTS.md 并确保 rootDir 零残留；影响范围：createMultiRepoWorkspace 与 attachRepo 全部回滚调用点
): Promise<RollbackWorktreesResult> {
  const cleanupErrors: string[] = []; // P1-5：收集本次回滚期间全部失败步骤摘要，任一非空均禁止上层授予自动重试标记
  for (let i = attempts.length - 1; i >= 0; i--) {
    const item = attempts[i]!;
    const realWtTarget = await canonicalizePath(item.worktreePath);
    let registeredBefore = new Set<string>(); // 记录回滚前该仓库已注册的 worktree 物理路径集合
    try { // 查询已注册 worktree 列表，失败时记入 cleanupErrors 防止误判已清理
      registeredBefore = await listRegisteredWorktreeRealpaths(item.repoRoot); // 读取已注册列表
    } catch (err) { // 无法核验注册表时记录回滚异常
      console.warn(`[paseo-multi-repo] 回滚查询已注册 worktree 失败 (${item.repoRoot}):`, err); // 保留告警日志
      cleanupErrors.push(`查询 worktree 注册失败 (${item.repoRoot}): ${formatErrorMessage(err)}`); // 计入回滚失败摘要
    } // 结束注册查询
    const existsOnDisk = await pathExists(item.worktreePath);
    const wasRegisteredOrCreated = registeredBefore.has(realWtTarget) || existsOnDisk;

    if (wasRegisteredOrCreated) {
      if (existsOnDisk) {
        let removeErr: unknown = null; // 暂存 git worktree remove 异常用于确认兜底清理是否真正生效
        try { // 优先通过标准 git worktree remove --force 清理
          await runGit(item.repoRoot, ["worktree", "remove", "--force", item.worktreePath]); // 移除 worktree 与 admin 注册
        } catch (err) { // 记录移除失败并继续尝试安全兜底删除
          removeErr = err; // 保留原始错误
          console.warn(`[paseo-multi-repo] 回滚移除 worktree 失败 (${item.worktreePath}):`, err); // 输出警告日志
        } // 结束 git worktree remove 尝试
        if (claimedRootDir && isPathInside(rootDir, item.worktreePath) && (await pathExists(item.worktreePath))) {
          try { // 仅对本次独占目录内的残留子目录执行兜底删除
            await fs.rm(item.worktreePath, { recursive: true, force: true }); // 尝试移除残留目录
          } catch (rmErr) { // 兜底删除仍失败必须记入 cleanupErrors
            cleanupErrors.push(`回滚删除 worktree 目录失败 (${item.worktreePath}): ${formatErrorMessage(rmErr)}`); // 计入清理失败
          } // 结束兜底删除
        }
        if (removeErr !== null && (registeredBefore.has(realWtTarget) || (await pathExists(item.worktreePath)))) { // P1-5：已注册 worktree 执行 git worktree remove 失败或兜底后目录仍残留，必须判定回滚未完成（即使目录已删也可能遗留半删 admin 注册目录）
          cleanupErrors.push(
            `回滚移除 worktree 未完成 (${item.worktreePath}): ${formatErrorMessage(removeErr)}`,
          ); // 计入清理失败摘要，阻断上层授予可重试标记
        } // 结束 worktree 移除失败与残留检查
      }
      if (!(await pathExists(item.worktreePath))) {
        try { // 目录已不在磁盘时精准清理单条 admin 注册
          await pruneSingleMissingWorktreeAdmin(item.repoRoot, item.worktreePath); // 仅清理本次目标条目
        } catch (err) { // admin 注册清理失败必须记入 cleanupErrors
          console.warn(`[paseo-multi-repo] 回滚精准清理 worktree admin 注册失败 (${item.worktreePath}):`, err); // 输出警告日志
          cleanupErrors.push(`清理 worktree admin 注册失败 (${item.worktreePath}): ${formatErrorMessage(err)}`); // 计入清理失败摘要
        } // 结束 admin 清理
      }
    }

    if (item.createdNewBranch && item.baseCommitSha && wasRegisteredOrCreated) {
      try {
        const stillExists = await localBranchExists(item.repoRoot, item.branch);
        if (stillExists) {
          const porcelain = await runGit(item.repoRoot, ["worktree", "list", "--porcelain"]); // P1-5：查询当前占用态不再吞错
          const occupiedNow = parseWorktreePorcelain(porcelain);
          if (Object.hasOwn(occupiedNow, item.branch)) { // P1-5：新建分支仍被残留 worktree 占用导致无法删除，记为回滚未完成
            cleanupErrors.push(`回滚无法删除新建分支 (${item.branch})：仍被残留 worktree 占用 (${occupiedNow[item.branch]})`); // 计入清理失败摘要
          } else {
            const currentSha = (
              await runGit(item.repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${item.branch}`])
            ).trim();
            if (currentSha === item.baseCommitSha) {
              await runGit(item.repoRoot, ["branch", "-D", "--", item.branch]);
            } else { // P1-5：新建分支已有额外提交偏离基线时绝不删除，同时必须登记回滚未完成阻断自动换名重试
              cleanupErrors.push( // 将保留已前移新建分支记入 cleanupErrors，确保 rollbackResult.clean === false
                `回滚保留已前移新建分支 (${item.branch})：当前提交 ${currentSha} 已偏离基线 ${item.baseCommitSha}`, // 记录保留分支名与基线偏离摘要供排障
              ); // 结束保留前移分支的回滚未完成登记
            } // 结束基线 SHA 比对分支
          }
        }
      } catch (err) {
        console.warn(`[paseo-multi-repo] 回滚清理新建分支失败 (${item.branch}):`, err);
        cleanupErrors.push(`回滚清理新建分支失败 (${item.branch}): ${formatErrorMessage(err)}`); // P1-5：记录分支回收失败防误重试
      }
    }
  }

  if (claimedRootDir) {
    for (const filePath of wroteRootFiles) { // 改动原因：逐一清理本次事务写出的全部受管根文件（.multi-repo.json 与 AGENTS.md）；业务背景：保证创建失败回滚后聚合根目录可安全 rmdir 零残留；影响范围：rollbackWorktrees
      let fileLstat: Awaited<ReturnType<typeof fs.lstat>> | null = null; // 记录受管根文件当前 lstat 结果
      try { // 核验目标文件状态，非 ENOENT 错误不可静默吞掉
        fileLstat = await lstatOrNull(filePath); // 不跟随 symlink 查询文件状态
      } catch (err) { // lstat 异常（如权限不足）必须计入 cleanupErrors（延续 P1-5 零静默吞错）
        cleanupErrors.push(`回滚检查受管根文件状态失败 (${filePath}): ${formatErrorMessage(err)}`); // 记录检查失败摘要
        continue; // 跳过当前条目继续回滚其余文件
      } // 结束 lstat 检查
      if (fileLstat && !fileLstat.isSymbolicLink() && fileLstat.isFile()) { // 仅当确认是非符号链接常规文件时才执行 unlink
        try { // 删除本次事务写出的受管根文件并追踪异常
          await fs.unlink(filePath); // 移除受管根文件
        } catch (err) { // 删除受管根文件失败必须计入 cleanupErrors（延续 P1-5 零静默吞错）
          cleanupErrors.push(`回滚删除受管根文件失败 (${filePath}): ${formatErrorMessage(err)}`); // 计入清理失败摘要
        } // 结束文件删除
      } else if (fileLstat) { // 若事务中该路径被篡改为符号链接或非常规文件，拒绝删除并记录回滚未完成
        cleanupErrors.push(`回滚拒绝删除非常规受管根文件 (${filePath})`); // 阻断误判回滚干净
      } // 结束常规文件校验分支
    } // 结束受管根文件清理循环
    try { // 尝试移除独占认领的空聚合根目录
      await fs.rmdir(rootDir); // 移除空聚合目录
    } catch (err) { // 聚合目录无法移除（如权限受限或残留子目录）必须计入 cleanupErrors
      console.warn(`[paseo-multi-repo] 回滚清理聚合目录失败 (${rootDir}):`, err);
      cleanupErrors.push(`回滚清理聚合目录失败 (${rootDir}): ${formatErrorMessage(err)}`); // P1-5：记录聚合目录残留
    } // 结束聚合目录清理
  }

  return { // 返回完整回滚清理结论与失败摘要
    clean: cleanupErrors.length === 0, // 零失败才视为完整回滚
    errors: cleanupErrors, // 返回失败明细
  }; // 结束回滚返回
}

/**
 * 事务型创建多仓聚合工作区：
 * 1. 校验 slug/alias 唯一性与安全性，核验所有 repoRoot 与路径安全性；
 * 2. 仅对 `baseDir` 做 `recursive` 创建，随后用非递归独占 `fs.mkdir(rootDir)` 认领目录（`EEXIST` 直接拒绝）；
 * 3. 逐仓创建 sibling worktree（记录 `WorktreeAttempt`），写入原子镜像并注册 Paseo Workspace；
 * 4. 任一步失败时完整逆序回滚全部已尝试仓（含失败仓自身与新建分支），并仅在目录清空后删除独占认领的 `rootDir`；
 * 5. 成功后同步更新 `MultiRepoIndex` 并广播拓扑变更事件。
 */
export async function createMultiRepoWorkspace(
  paseo: ProvisionerPaseoApi,
  settings: MultiRepoSettings,
  rawInput: CreateWorkspaceInput,
  index: MultiRepoIndex = defaultMultiRepoIndex,
): Promise<CreateWorkspaceOutput> {
  const input = CreateWorkspaceInputSchema.parse(rawInput);

  const seenAliases = new Set<string>();
  for (const repo of input.repos) {
    const key = repo.alias.trim().toLowerCase();
    if (RESERVED_ROOT_FILENAMES.has(key)) { // 改动原因：拦截命中聚合根保留文件名的子仓别名（大小写不敏感）；业务背景：防止子仓 worktree 目录与 .multi-repo.json 或 AGENTS.md 冲突；影响范围：createMultiRepoWorkspace
      throw new Error(`子仓别名与多仓工作区保留文件冲突: ${repo.alias}`); // 抛出清晰中文冲突错误
    } // 结束保留文件名拦截
    if (seenAliases.has(key)) {
      throw new Error(`子仓别名重复（忽略大小写）: ${repo.alias}`);
    }
    seenAliases.add(key);
  }

  const baseDir = expandHomeDir(settings.workspaceBaseDir);
  const rootDir = resolveSafeWorkspaceDir(settings.workspaceBaseDir, input.slug);

  const preparedRepos: Array<{
    spec: CreateRepoSpec;
    repoRoot: string;
    worktreePath: string;
  }> = [];

  for (const spec of input.repos) {
    const repoRoot = await assertValidGitRepo(spec.repoRoot);
    const worktreePath = resolveSafeWorktreeDir(rootDir, spec.alias);
    preparedRepos.push({ spec, repoRoot, worktreePath });
  }

  await fs.mkdir(baseDir, { recursive: true });
  try {
    // T1: 非递归独占创建 rootDir，避免双并发同 slug 请求同时通过存在性检查并互相删除现场
    await fs.mkdir(rootDir);
  } catch (err) {
    if ((err as { code?: string }).code === "EEXIST") {
      // MRW-001：补充稳定前缀 [SLUG_CONFLICT] 标识聚合目录零副作用撞名，供前端对自动生成 slug 执行最多 3 次自动换后缀重试
      throw new Error(`[SLUG_CONFLICT] 工作区目录已存在，拒绝覆盖: ${rootDir}`);
    }
    throw err;
  }

  const claimedRootDir = true;
  const attempts: WorktreeAttempt[] = [];
  const bindings: RepoBinding[] = [];
  const wroteRootFiles: string[] = []; // 改动原因：用路径数组精确追踪本次事务写出的受管根文件清单；业务背景：支持 .multi-repo.json 与 AGENTS.md 联合回滚零残留；影响范围：createMultiRepoWorkspace

  try {
    for (const item of preparedRepos) {
      await createSingleWorktree(item.repoRoot, item.worktreePath, item.spec, (attempt) => {
        attempts.push(attempt);
      });
      bindings.push({
        id: crypto.randomUUID(),
        projectId: item.spec.projectId,
        alias: item.spec.alias,
        repoRoot: item.repoRoot,
        worktreePath: item.worktreePath,
        baseBranch: item.spec.baseBranch,
        branch: item.spec.branch,
      });
    }

    const meta: MultiRepoMeta = MultiRepoMetaSchema.parse({
      version: 1,
      kind: "multi-repo",
      slug: input.slug,
      rootDir,
      ...(input.setId ? { setId: input.setId } : {}),
      repos: bindings,
      reviewedHashes: {},
    });

    await writeMetaMirrorFile(rootDir, meta);
    wroteRootFiles.push(path.join(rootDir, MULTI_REPO_META_FILENAME)); // 改动原因：登记已落盘的 .multi-repo.json 绝对路径；业务背景：确保后续失败时由 rollbackWorktrees 精确清理；影响范围：createMultiRepoWorkspace 回滚

    const agentsPath = await writeManagedAgentsFile(rootDir); // 改动原因：在 paseo.workspaces.create 之前原子写入根目录受管 AGENTS.md（严禁生成 CLAUDE.md）；业务背景：方案 C 让进入聚合根目录的 Agent 立即可见跨仓引导规则；影响范围：createMultiRepoWorkspace
    wroteRootFiles.push(agentsPath); // 改动原因：登记已落盘的 AGENTS.md 绝对路径；业务背景：确保 workspaces.create 失败时连同镜像一起回滚清除；影响范围：createMultiRepoWorkspace 回滚

    const createOptions: PaseoWorkspaceCreateOptions = {
      title: input.title,
      source: {
        kind: "directory",
        path: rootDir,
      },
      metadata: {
        multiRepo: meta,
      },
      ...(input.initialAgent
        ? {
            agent: {
              config: {
                provider: input.initialAgent.provider,
                ...(input.initialAgent.modeId ? { modeId: input.initialAgent.modeId } : {}),
                ...(input.initialAgent.thinkingOptionId
                  ? { thinkingOptionId: input.initialAgent.thinkingOptionId }
                  : {}),
                ...(input.initialAgent.options ? { options: input.initialAgent.options } : {}),
              },
              cwd: rootDir,
              ...(input.initialAgent.title !== undefined ? { title: input.initialAgent.title } : {}),
              ...(input.initialAgent.prompt ? { prompt: input.initialAgent.prompt } : {}),
            },
          }
        : {}),
    };

    const handle = await paseo.workspaces.create(createOptions);

    const persistedMeta = handle.metadata?.multiRepo;
    if (!persistedMeta) {
      await handle.setMetadata({ multiRepo: meta });
    }

    index.set(handle.id, meta);
    emitWorkspaceTopologyChanged(handle.id);

    return {
      workspaceId: handle.id,
      meta,
    };
  } catch (err) {
    const rollbackResult = await rollbackWorktrees(attempts, rootDir, claimedRootDir, wroteRootFiles); // 改动原因：传入已写出的全部受管根文件清单；业务背景：延续 P1-5 零静默吞错并确保 .multi-repo.json 与 AGENTS.md 均被回滚清理；影响范围：createMultiRepoWorkspace 错误回滚
    if (!rollbackResult.clean) { // P1-5：回滚存在任何清理失败时抛出不可重试错误（绝不含 [SLUG_CONFLICT]/[BRANCH_CONFLICT]）
      const rawOriginal = formatErrorMessage(err).trim(); // 提取原始异常文本用于拼装完整排障上下文
      const cleanupSummary = rollbackResult.errors.slice(0, 3).join("; "); // 汇总前 3 条清理失败原因供排障
      const sanitizedMessage = // P1-5：对最终拼装后的错误消息全文（含原始错误与 cleanupSummary）统一剥离可重试冲突标签，杜绝任何残留
        `[ROLLBACK_INCOMPLETE] 创建多仓工作区失败且回滚清理未完全成功，已中止自动重试，请检查残留目录或分支。原始错误：${rawOriginal}；清理失败摘要：${cleanupSummary}`
          .replace(/\[SLUG_CONFLICT\]/g, "") // 统一剥离全文中所有目录冲突可重试标签
          .replace(/\[BRANCH_CONFLICT\]/g, "") // 统一剥离全文中所有分支冲突可重试标签
          .trim(); // 清理首尾多余空白
      throw new Error(sanitizedMessage); // 抛出绝不残留可重试标签的不可重试回滚失败错误
    } // 结束回滚不完整拦截
    if (err instanceof BranchConflictError) { // P1-5：仅确认全部回滚清理零失败后，才向分支冲突授予 [BRANCH_CONFLICT] 可重试标记
      throw new Error(`[BRANCH_CONFLICT] ${err.message}`); // 抛出明确可重试分支冲突错误
    } // 结束完整回滚后的可重试标记授予
    throw err; // 其余异常原样上抛
  }
}

/**
 * 读取并校验已有 Paseo 工作区上的 `metadata.multiRepo`。
 */
export async function readWorkspaceMultiRepoMeta(
  paseo: ProvisionerPaseoApi,
  workspaceId: string,
): Promise<{ handle: ProvisionerWorkspaceHandle; meta: MultiRepoMeta }> {
  const handle = paseo.workspaces.ref(workspaceId);
  const refreshed = handle.refresh ? await handle.refresh().catch(() => null) : null;
  const rawMetadata = refreshed?.metadata ?? handle.metadata;
  const parsed = MultiRepoMetaSchema.safeParse(rawMetadata?.multiRepo);
  if (!parsed.success) {
    throw new Error(`工作区 (${workspaceId}) 不是有效的多仓工作区或缺少 multiRepo 元数据`);
  }
  return { handle, meta: parsed.data };
}

const IGNORED_CACHE_DIR_PREFIXES = [
  "node_modules/",
  ".git/",
  ".next/",
  ".cache/",
  "dist/",
  "build/",
  "target/",
];

/**
 * 判断 ignored 文件路径是否命中用户独有敏感文件模式（`.env*` / `*.local` / `*.key` / `*.pem` / `*.secret`）。
 */
function isSensitiveIgnoredPath(filePath: string): boolean {
  const trimmed = filePath.replace(/[/\\]+$/, "");
  const base = path.posix.basename(trimmed.replace(/\\/g, "/")).toLowerCase();
  if (!base) return false;
  if (base.startsWith(".env")) return true;
  return (
    base.endsWith(".local") ||
    base.endsWith(".key") ||
    base.endsWith(".pem") ||
    base.endsWith(".secret")
  );
}

/**
 * S3: 从 `git ls-files --others --ignored --exclude-standard -z` 输出中提取命中敏感模式的文件路径，
 * 跳过常见可重建大缓存目录（如 `node_modules/`、`dist/` 等），避免被整体忽略目录（如 `private/`）折叠漏检 `private/.env.local`。
 */
function findSensitiveIgnoredFiles(lsFilesOutput: string): string[] {
  if (!lsFilesOutput) return [];
  const matches: string[] = [];
  for (const rawEntry of lsFilesOutput.split("\0")) {
    if (!rawEntry) continue;
    const normalized = rawEntry.replace(/\\/g, "/").replace(/^\.\//, "");
    const lower = normalized.toLowerCase();
    if (
      IGNORED_CACHE_DIR_PREFIXES.some((prefix) => lower.startsWith(prefix)) ||
      lower.includes("/node_modules/") ||
      lower.includes("/.git/")
    ) {
      continue;
    }
    if (isSensitiveIgnoredPath(normalized)) {
      matches.push(normalized);
    }
  }
  return matches;
}

/**
 * 解析 `git status --porcelain=v1 -z -uall [--ignored=matching]` 输出，
 * 统计 dirty（已跟踪变更/冲突）、untracked 以及敏感 ignored 文件数。
 */
export function parsePorcelainStatusZ(statusOutput: string): {
  dirtyCount: number;
  untrackedCount: number;
  sensitiveIgnoredFiles: string[];
} {
  if (!statusOutput) {
    return { dirtyCount: 0, untrackedCount: 0, sensitiveIgnoredFiles: [] };
  }
  const tokens = statusOutput.split("\0");
  let dirtyCount = 0;
  let untrackedCount = 0;
  const sensitiveIgnoredFiles: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]!;
    if (!entry) continue;
    const x = entry[0] ?? " ";
    const y = entry[1] ?? " ";
    const filePath = entry.slice(3);

    if (x === "?" && y === "?") {
      untrackedCount++;
    } else if (x === "!" && y === "!") {
      if (isSensitiveIgnoredPath(filePath)) {
        sensitiveIgnoredFiles.push(filePath);
      }
    } else {
      dirtyCount++;
    }
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      // 重命名/复制记录在 -z 下额外占用一个 NUL 字段存放原路径
      i++;
    }
  }

  return { dirtyCount, untrackedCount, sensitiveIgnoredFiles };
}

async function hasHeadCommitInWorktree(worktreePath: string): Promise<boolean> {
  try {
    await runGit(worktreePath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    return true;
  } catch {
    return false;
  }
}

/**
 * 计算当前 worktree 相对于 upstream 或基准分支的未推送/未合入提交数。
 * 当仓库有提交但 upstream 与 baseBranch 均不可解析时，标记 `unpushedUnknown = true`（fail-closed）。
 */
async function countUnpushedCommits(
  worktreePath: string,
  baseBranch: string,
  hasHead: boolean,
): Promise<{ unpushedCount: number; unpushedUnknown: boolean; warning?: string }> {
  if (!hasHead) {
    return { unpushedCount: 0, unpushedUnknown: false };
  }

  try {
    const out = await runGit(worktreePath, ["rev-list", "--count", "@{u}..HEAD"]);
    return { unpushedCount: Number.parseInt(out.trim(), 10) || 0, unpushedUnknown: false };
  } catch {
    const candidates = [
      `refs/remotes/origin/${baseBranch}`,
      `refs/heads/${baseBranch}`,
      baseBranch,
    ];
    for (const ref of candidates) {
      try {
        await runGit(worktreePath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
        const out = await runGit(worktreePath, ["rev-list", "--count", `${ref}..HEAD`]);
        return { unpushedCount: Number.parseInt(out.trim(), 10) || 0, unpushedUnknown: false };
      } catch {
        // 尝试下一个候选基线
      }
    }
    return {
      unpushedCount: 0,
      unpushedUnknown: true,
      warning: `未配置 upstream 且无法解析基准分支 ${baseBranch}，未推送状态未知（保留现场）`,
    };
  }
}

/**
 * S3: 统一归档安全判定（供 `preArchiveCheck` 与 `cleanupArchivedMultiRepo` 复用）：
 * 覆盖 dirty、untracked、未推送提交、upstream/base 未知（fail-closed）、
 * detached HEAD 不可达提交、已初始化 submodule 以及 `.env*`/`*.local`/`*.key`/`*.pem`/`*.secret` 等敏感 ignored 文件。
 */
export async function evaluateRepoArchiveSafety(repo: RepoBinding): Promise<RepoArchiveCheckItem> {
  if (!(await pathExists(repo.worktreePath))) {
    return {
      repoId: repo.id,
      alias: repo.alias,
      worktreePath: repo.worktreePath,
      branch: repo.branch,
      dirtyCount: 0,
      untrackedCount: 0,
      unpushedCount: 0,
      unpushedUnknown: false,
      detachedHead: false,
      unreachableCommit: false,
      submoduleInitialized: false,
      sensitiveIgnoredCount: 0,
      safeToRemove: true,
      warning: "worktree 目录已不存在，归档时将仅清理 Git 元数据",
    };
  }

  const hasHead = await hasHeadCommitInWorktree(repo.worktreePath);
  const [statusOut, lsFilesOut, unpushed, headSymRef, submoduleOut] = await Promise.all([
    runGit(repo.worktreePath, ["status", "--porcelain=v1", "-z", "-uall"]),
    runGit(repo.worktreePath, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]).catch(
      () => null,
    ),
    countUnpushedCommits(repo.worktreePath, repo.baseBranch, hasHead),
    hasHead
      ? runGit(repo.worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"])
          .then((s) => s.trim())
          .catch(() => null)
      : Promise.resolve("__UNBORN__"),
    runGit(repo.worktreePath, ["submodule", "status", "--recursive"]).catch(() => null),
  ]);

  const { dirtyCount, untrackedCount } = parsePorcelainStatusZ(statusOut);
  const ignoredScanFailed = lsFilesOut === null;
  const sensitiveIgnoredFiles = lsFilesOut !== null ? findSensitiveIgnoredFiles(lsFilesOut) : [];
  const sensitiveIgnoredCount = sensitiveIgnoredFiles.length;

  const detachedHead = hasHead && headSymRef === null;
  let unreachableCommit = false;
  if (detachedHead) {
    try {
      const refsContainingHead = (
        await runGit(repo.worktreePath, [
          "for-each-ref",
          "--contains",
          "HEAD",
          "--count=1",
          "refs/heads",
          "refs/remotes",
          "refs/tags",
        ])
      ).trim();
      unreachableCommit = refsContainingHead.length === 0;
    } catch {
      unreachableCommit = true;
    }
  }

  let submoduleInitialized = false;
  if (submoduleOut === null) {
    // 无法确认 submodule 状态时 fail-closed 保留现场
    submoduleInitialized = true;
  } else {
    const lines = submoduleOut
      .split(/\r?\n/)
      .map((line) => line.replace(/\r$/, ""))
      .filter((line) => line.trim().length > 0);
    submoduleInitialized = lines.some((line) => !line.startsWith("-"));
  }

  const reasons: string[] = [];
  if (dirtyCount > 0 || untrackedCount > 0) {
    reasons.push(`存在未提交改动 (dirty=${dirtyCount}, untracked=${untrackedCount})`);
  }
  if (unpushed.unpushedCount > 0) {
    reasons.push(`存在 ${unpushed.unpushedCount} 个未推送提交`);
  }
  if (unpushed.unpushedUnknown && unpushed.warning) {
    reasons.push(unpushed.warning);
  }
  if (unreachableCommit) {
    reasons.push("处于 detached HEAD 且当前提交不可从任何分支/标签到达，移除将丢失提交");
  }
  if (submoduleInitialized) {
    reasons.push("存在已初始化的 Git submodule，禁止自动删除");
  }
  if (ignoredScanFailed) {
    reasons.push("无法枚举 ignored 文件（git ls-files 执行失败，fail-closed 保留现场）");
  }
  if (sensitiveIgnoredCount > 0) {
    reasons.push(
      `存在 ${sensitiveIgnoredCount} 个敏感 ignored 本地文件 (${sensitiveIgnoredFiles.slice(0, 3).join(", ")})`,
    );
  }

  const safeToRemove =
    dirtyCount === 0 &&
    untrackedCount === 0 &&
    unpushed.unpushedCount === 0 &&
    !unpushed.unpushedUnknown &&
    !unreachableCommit &&
    !submoduleInitialized &&
    !ignoredScanFailed &&
    sensitiveIgnoredCount === 0;

  return {
    repoId: repo.id,
    alias: repo.alias,
    worktreePath: repo.worktreePath,
    branch: repo.branch,
    dirtyCount,
    untrackedCount,
    unpushedCount: unpushed.unpushedCount,
    unpushedUnknown: unpushed.unpushedUnknown,
    detachedHead,
    unreachableCommit,
    submoduleInitialized,
    sensitiveIgnoredCount,
    safeToRemove,
    ...(reasons.length > 0 ? { warning: reasons.join("；") } : {}),
  };
}

/**
 * 运行期向已有多仓工作区动态追加一个兄弟仓 worktree，同步更新 metadata、`.multi-repo.json` 与 `MultiRepoIndex`。
 * T2 + T3: 通过 `withWorkspaceLock` 串行化并复读权威元数据，持久化失败时回滚 worktree/branch/metadata。
 */
export async function attachRepo(
  paseo: ProvisionerPaseoApi,
  rawInput: AttachRepoInput,
  opts: ProvisionerMutationOptions = {},
): Promise<AttachRepoOutput> {
  const input = AttachRepoInputSchema.parse(rawInput);
  const spec = CreateRepoSpecSchema.parse(input.repo);
  const index = opts.index ?? defaultMultiRepoIndex;

  return withWorkspaceLock(input.workspaceId, async () => {
    const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId);
    await verifyWorkspaceOwnership(handle, meta, opts.baseDir);

    const normalizedAlias = spec.alias.trim().toLowerCase(); // 改动原因：归一化待追加子仓别名用于保留名与重名校验；业务背景：在大小写不敏感文件系统下防止与 .multi-repo.json 或 AGENTS.md 撞名；影响范围：attachRepo
    if (RESERVED_ROOT_FILENAMES.has(normalizedAlias)) { // 改动原因：拦截命中保留根文件名的追加子仓别名；业务背景：防止运行期追加子仓覆盖受管根文件；影响范围：attachRepo
      throw new Error(`子仓别名与多仓工作区保留文件冲突: ${spec.alias}`); // 抛出清晰中文冲突错误
    } // 结束保留别名拦截

    const duplicateAlias = meta.repos.some(
      (item) => item.alias.toLowerCase() === normalizedAlias, // 复用已归一化的别名进行重名校验
    );
    if (duplicateAlias) {
      throw new Error(`工作区已存在别名 "${spec.alias}"`);
    }

    const repoRoot = await assertValidGitRepo(spec.repoRoot);
    const worktreePath = resolveSafeWorktreeDir(meta.rootDir, spec.alias);

    const attempts: WorktreeAttempt[] = [];
    try {
      await createSingleWorktree(repoRoot, worktreePath, spec, (attempt) => {
        attempts.push(attempt);
      });
    } catch (err) {
      await rollbackWorktrees(attempts, meta.rootDir, false, []); // 改动原因：对齐 rollbackWorktrees 新签名传入空根文件数组；业务背景：attachRepo 未创建或改写受管根文件；影响范围：attachRepo 失败回滚
      throw err;
    }

    const added: RepoBinding = {
      id: crypto.randomUUID(),
      projectId: spec.projectId,
      alias: spec.alias,
      repoRoot,
      worktreePath,
      baseBranch: spec.baseBranch,
      branch: spec.branch,
    };

    const nextMeta: MultiRepoMeta = {
      ...meta,
      repos: [...meta.repos, added],
    };

    let metadataCommitted = false;
    try {
      await handle.setMetadata({ multiRepo: nextMeta });
      metadataCommitted = true;
      await writeMetaMirrorFile(meta.rootDir, nextMeta);
    } catch (err) {
      if (metadataCommitted) {
        try {
          await handle.setMetadata({ multiRepo: meta });
        } catch (rollbackErr) {
          // T2: 补偿写 metadata 也失败时，严禁删除新建 Git worktree，保持远端绑定与 Git 现场一致
          throw new Error(
            `attachRepo 写入镜像失败 (${formatErrorMessage(err)})，且回滚远端 metadata 补偿失败 (${formatErrorMessage(rollbackErr)})；为保持状态一致已保留新建 Git worktree (${worktreePath})`,
          );
        }
      }
      await rollbackWorktrees(attempts, meta.rootDir, false, []); // 改动原因：对齐 rollbackWorktrees 新签名传入空根文件数组；业务背景：attachRepo 补偿回滚不得误删已有受管根文件；影响范围：attachRepo 失败补偿
      await writeMetaMirrorFile(meta.rootDir, meta).catch(() => {});
      throw err;
    }

    index.set(input.workspaceId, nextMeta);
    emitWorkspaceTopologyChanged(input.workspaceId);

    return {
      workspaceId: input.workspaceId,
      added,
      meta: nextMeta,
    };
  });
}

/**
 * 运行期从多仓工作区移除一个子仓 worktree；默认先校验工作区是否干净，非 force 拒绝移除脏仓。
 * T2 + T3: 先提交持久层（失败无副作用），再移除 Git worktree（失败回滚 metadata 与镜像），保证持久层与 Git 一致。
 */
export async function detachRepo(
  paseo: ProvisionerPaseoApi,
  rawInput: DetachRepoInput,
  opts: ProvisionerMutationOptions = {},
): Promise<DetachRepoOutput> {
  const input = DetachRepoInputSchema.parse(rawInput);
  const index = opts.index ?? defaultMultiRepoIndex;

  return withWorkspaceLock(input.workspaceId, async () => {
    const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId);
    await verifyWorkspaceOwnership(handle, meta, opts.baseDir);

    const target = meta.repos.find((item) => item.id === input.repoId);
    if (!target) {
      throw new Error(`未在工作区 (${input.workspaceId}) 中找到子仓 ${input.repoId}`);
    }

    const wtExists = await pathExists(target.worktreePath);
    if (wtExists && !input.force) {
      const statusOut = await runGit(target.worktreePath, ["status", "--porcelain=v1", "-z", "-uall"]);
      const { dirtyCount, untrackedCount } = parsePorcelainStatusZ(statusOut);
      if (dirtyCount > 0 || untrackedCount > 0) {
        throw new Error(
          `子仓 "${target.alias}" 存在未提交改动 (dirty=${dirtyCount}, untracked=${untrackedCount})，非 force 模式下拒绝移除`,
        );
      }
    }

    const nextMeta: MultiRepoMeta = {
      ...meta,
      repos: meta.repos.filter((item) => item.id !== input.repoId),
    };

    await handle.setMetadata({ multiRepo: nextMeta });
    try {
      await writeMetaMirrorFile(meta.rootDir, nextMeta);
    } catch (err) {
      try {
        await handle.setMetadata({ multiRepo: meta });
      } catch (rollbackErr) {
        throw new Error(
          `detachRepo 写入镜像失败 (${formatErrorMessage(err)})，且回滚远端 metadata 失败 (${formatErrorMessage(rollbackErr)})；工作区元数据可能不一致`,
        );
      }
      throw err;
    }

    if (wtExists) {
      const removeArgs = input.force
        ? ["worktree", "remove", "--force", target.worktreePath]
        : ["worktree", "remove", target.worktreePath];
      try {
        await runGit(target.repoRoot, removeArgs);
      } catch (err) {
        const rollbackErrors: string[] = [];
        try {
          await handle.setMetadata({ multiRepo: meta });
        } catch (rollbackErr) {
          rollbackErrors.push(`metadata 回滚失败: ${formatErrorMessage(rollbackErr)}`);
        }
        try {
          await writeMetaMirrorFile(meta.rootDir, meta);
        } catch (mirrorErr) {
          rollbackErrors.push(`镜像回滚失败: ${formatErrorMessage(mirrorErr)}`);
        }
        if (rollbackErrors.length > 0) {
          throw new Error(
            `detachRepo 移除 Git worktree 失败 (${formatErrorMessage(err)})，且持久化补偿恢复失败 (${rollbackErrors.join("；")})；工作区元数据与 Git 状态可能不一致`,
          );
        }
        throw err;
      }
    } else {
      await pruneSingleMissingWorktreeAdmin(target.repoRoot, target.worktreePath).catch(() => {});
    }

    index.set(input.workspaceId, nextMeta);
    emitWorkspaceTopologyChanged(input.workspaceId);

    return {
      workspaceId: input.workspaceId,
      removedRepoId: input.repoId,
      meta: nextMeta,
    };
  });
}

/**
 * 归档前逐仓扫描所有权与完整安全判定，返回每仓是否可安全移除。
 */
export async function preArchiveCheck(
  paseo: ProvisionerPaseoApi,
  workspaceId: string,
  opts: { baseDir?: string } = {},
): Promise<PreArchiveCheck> {
  const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId);

  let rootOwnershipError: string | null = null;
  let realRootDir = "";
  try {
    const owned = await verifyWorkspaceOwnership(handle, { ...meta, repos: [] }, opts.baseDir);
    realRootDir = owned.realRootDir;
  } catch (err) {
    rootOwnershipError = err instanceof Error ? err.message : String(err);
  }

  const repos = await mapWithConcurrency(meta.repos, 4, async (repo): Promise<RepoArchiveCheckItem> => {
    if (rootOwnershipError) {
      return {
        repoId: repo.id,
        alias: repo.alias,
        worktreePath: repo.worktreePath,
        branch: repo.branch,
        dirtyCount: 0,
        untrackedCount: 0,
        unpushedCount: 0,
        ownershipValid: false,
        safeToRemove: false,
        warning: rootOwnershipError,
      };
    }

    const repoOwnership = await verifySingleRepoOwnership(realRootDir, meta.rootDir, repo);
    if (!repoOwnership.valid) {
      return {
        repoId: repo.id,
        alias: repo.alias,
        worktreePath: repo.worktreePath,
        branch: repo.branch,
        dirtyCount: 0,
        untrackedCount: 0,
        unpushedCount: 0,
        ownershipValid: false,
        safeToRemove: false,
        warning: repoOwnership.reason ?? "子仓路径所有权校验失败",
      };
    }

    const safety = await evaluateRepoArchiveSafety(repo);
    return {
      ...safety,
      ownershipValid: true,
    };
  });

  return {
    workspaceId,
    allSafe: repos.every((item) => item.safeToRemove),
    repos,
  };
}

export interface ArchiveCleanupResult {
  handled: boolean;
  removedRepos: string[];
  keptDirtyRepos: Array<{ repoId: string; alias: string; worktreePath: string; reason: string }>;
  removedRootDir: boolean;
}

/**
 * `workspace.archive.after` 钩子处理器（满足不变量 I2、S3、T2、T3）：
 * - 通过 `withWorkspaceLock` 串行化；
 * - 校验根目录与子仓物理 `realpath` 与 Git 注册所有权，不符时直接保留现场；
 * - 复用 `evaluateRepoArchiveSafety` 判定：任何 dirty/untracked/unpushed/未知基线/detached 不可达提交/submodule/敏感 ignored 文件均保留现场；
 * - 严禁 `--force`，严禁对父目录 `fs.rm(..., { recursive: true, force: true })`；
 * - 仅当全部子仓成功移除后，校验 `.multi-repo.json` 非 symlink 并 `unlink`，再用 `fs.rmdir(rootDir)` 仅删空目录。
 */
export async function cleanupArchivedMultiRepo(
  workspace: Pick<PluginHookWorkspace, "id"> & {
    readonly cwd?: string;
    readonly directory?: string | null;
    readonly metadata: Readonly<Record<string, unknown>>;
  },
  opts: ProvisionerMutationOptions = {},
): Promise<ArchiveCleanupResult> {
  const index = opts.index ?? defaultMultiRepoIndex;

  const result = await withWorkspaceLock(workspace.id, async (): Promise<ArchiveCleanupResult> => {
    // T2: 在写锁内通过可选 paseo 句柄 refresh() 复读最新权威 metadata，防止遗漏锁前刚挂载的子仓；
    // 若工作区记录已被宿主彻底移除导致无法读取，则安全回退到传入快照。
    let rawMultiRepo: unknown = workspace.metadata?.multiRepo;
    if (opts.paseo) {
      try {
        const handle = opts.paseo.workspaces.ref(workspace.id);
        const refreshed = handle.refresh ? await handle.refresh().catch(() => null) : null;
        const freshRaw = refreshed?.metadata?.multiRepo ?? handle.metadata?.multiRepo;
        if (freshRaw !== undefined) {
          rawMultiRepo = freshRaw;
        }
      } catch {
        // 无法读取宿主记录时回退传入快照
      }
    }

    const parsed = MultiRepoMetaSchema.safeParse(rawMultiRepo);
    if (!parsed.success) {
      return {
        handled: false,
        removedRepos: [],
        keptDirtyRepos: [],
        removedRootDir: false,
      };
    }

    const meta = parsed.data;
    const removedRepos: string[] = [];
    const keptDirtyRepos: ArchiveCleanupResult["keptDirtyRepos"] = [];

    let realRootDir = "";
    try {
      const rootCheck = await verifyWorkspaceOwnership(workspace, { ...meta, repos: [] }, opts.baseDir);
      realRootDir = rootCheck.realRootDir;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn("[paseo-multi-repo] 归档工作区所有权校验失败，保留全部现场:", {
        workspaceId: workspace.id,
        rootDir: meta.rootDir,
        reason,
      });
      for (const repo of meta.repos) {
        keptDirtyRepos.push({
          repoId: repo.id,
          alias: repo.alias,
          worktreePath: repo.worktreePath,
          reason,
        });
      }
      return {
        handled: true,
        removedRepos,
        keptDirtyRepos,
        removedRootDir: false,
      };
    }

    const outcomes = await mapWithConcurrency(meta.repos, 4, async (repo) => {
      const repoOwnership = await verifySingleRepoOwnership(realRootDir, meta.rootDir, repo);
      if (!repoOwnership.valid) {
        const reason = repoOwnership.reason ?? "子仓所有权校验失败";
        console.warn("[paseo-multi-repo] 归档子仓所有权校验失败，保留现场:", {
          workspaceId: workspace.id,
          alias: repo.alias,
          worktreePath: repo.worktreePath,
          reason,
        });
        return { status: "kept" as const, repo, reason };
      }

      const exists = await pathExists(repo.worktreePath);
      if (!exists) {
        try {
          await pruneSingleMissingWorktreeAdmin(repo.repoRoot, repo.worktreePath);
          return { status: "removed" as const, repoId: repo.id };
        } catch (err) {
          const reason = formatErrorMessage(err);
          console.warn("[paseo-multi-repo] 归档精准清理缺失 worktree 注册失败，保留现场:", {
            workspaceId: workspace.id,
            alias: repo.alias,
            worktreePath: repo.worktreePath,
            reason,
          });
          return { status: "kept" as const, repo, reason };
        }
      }

      try {
        const safety = await evaluateRepoArchiveSafety(repo);
        if (!safety.safeToRemove) {
          const reason = safety.warning ?? "子仓存在未保存变更或安全风险";
          console.warn("[paseo-multi-repo] 归档保留子仓现场，禁止强制删除:", {
            workspaceId: workspace.id,
            alias: repo.alias,
            worktreePath: repo.worktreePath,
            reason,
          });
          return { status: "kept" as const, repo, reason };
        }

        // 严禁传 --force：二次保护防止极短竞态窗口内出现未提交改动被误删
        await runGit(repo.repoRoot, ["worktree", "remove", repo.worktreePath]);
        return { status: "removed" as const, repoId: repo.id };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        console.warn("[paseo-multi-repo] 归档移除 worktree 受阻，已保留现场:", {
          workspaceId: workspace.id,
          alias: repo.alias,
          worktreePath: repo.worktreePath,
          reason,
        });
        return { status: "kept" as const, repo, reason };
      }
    });

    for (const outcome of outcomes) {
      if (outcome.status === "removed") {
        removedRepos.push(outcome.repoId);
      } else {
        keptDirtyRepos.push({
          repoId: outcome.repo.id,
          alias: outcome.repo.alias,
          worktreePath: outcome.repo.worktreePath,
          reason: outcome.reason,
        });
      }
    }

    let removedRootDir = false;
    if (keptDirtyRepos.length === 0) {
      const mirrorPath = path.join(meta.rootDir, MULTI_REPO_META_FILENAME);
      const mirrorLstat = await lstatOrNull(mirrorPath).catch(() => null);
      if (mirrorLstat?.isSymbolicLink()) {
        console.warn("[paseo-multi-repo] 镜像文件为符号链接，跳过删除并保留根目录:", mirrorPath);
      } else {
        if (mirrorLstat) {
          await fs.unlink(mirrorPath).catch(() => {});
        }
        // 改动原因：归档清理对根目录受管 AGENTS.md 执行三道门禁（绝不使用 rm -rf）；业务背景：未修改受管文件可随空目录自动清理，用户手改/symlink/超限/读取失败均保留文件与根目录；影响范围：cleanupArchivedMultiRepo
        const agentsPath = path.join(meta.rootDir, MULTI_REPO_AGENTS_FILENAME); // 拼接受管 AGENTS.md 路径
        let agentsLstat: Awaited<ReturnType<typeof fs.lstat>> | null = null; // 暂存 AGENTS.md 的 lstat 状态
        let agentsLstatFailed = false; // 标记 lstat 是否因非 ENOENT 异常失败
        try { // 门禁 1：通过 lstatOrNull 检查 AGENTS.md 是否存在（兼容历史旧目录或用户已删除）
          agentsLstat = await lstatOrNull(agentsPath); // 不跟随符号链接读取文件元信息
        } catch (err) { // 无法核验文件状态时 fail-safe 保留现场
          agentsLstatFailed = true; // 标记检查失败以跳过删除
          console.warn("[paseo-multi-repo] 归档检查 AGENTS.md 状态失败，保留文件:", agentsPath, err); // 输出告警日志
        } // 结束门禁 1
        if (!agentsLstatFailed && agentsLstat) { // 仅当文件存在且状态可读取时进入门禁 2 与门禁 3
          if (agentsLstat.isSymbolicLink() || !agentsLstat.isFile() || agentsLstat.size > MANAGED_AGENTS_MAX_BYTES) { // 门禁 2：拦截符号链接、非常规文件或体积超过 16KB 的文件
            console.warn("[paseo-multi-repo] AGENTS.md 非受管常规文件或体积超限，跳过删除并保留根目录:", agentsPath); // 告警并保留文件，绝不跟随或删除 symlink
          } else { // 通过门禁 2 后进入门禁 3 内容精确匹配校验
            try { // 门禁 3：读取文件内容并精确比对受管版本集合
              const content = await fs.readFile(agentsPath, "utf8"); // 读取受管候选文件文本
              if (isUnmodifiedManagedAgentsMd(content)) { // 仅当内容精确匹配未修改受管模板时才允许 unlink
                await fs.unlink(agentsPath).catch((err) => { // 删除未修改受管 AGENTS.md，失败时告警并交由 rmdir 保留目录
                  console.warn("[paseo-multi-repo] 归档删除未修改受管 AGENTS.md 失败，保留文件:", agentsPath, err); // 输出告警日志
                }); // 结束未修改受管文件删除
              } else { // 用户已手动修改 AGENTS.md 时安全保留文件与根目录
                console.warn("[paseo-multi-repo] 检测到用户已修改 AGENTS.md，跳过删除并保留根目录:", agentsPath); // 输出告警日志
              } // 结束内容匹配分支
            } catch (err) { // 读取失败时 fail-safe 保留文件与根目录
              console.warn("[paseo-multi-repo] 归档读取 AGENTS.md 失败，跳过删除并保留根目录:", agentsPath, err); // 输出告警日志
            } // 结束门禁 3
          } // 结束门禁 2 分支
        } // 结束 AGENTS.md 三道门禁处理
        try {
          await fs.rmdir(meta.rootDir);
          removedRootDir = true;
        } catch {
          // 聚合目录内若存在用户自建额外文件，rmdir 会拒绝删除，安全留存并记录日志
          console.warn("[paseo-multi-repo] 聚合目录非空，保留目录:", meta.rootDir);
        }
      }
    }

    return {
      handled: true,
      removedRepos,
      keptDirtyRepos,
      removedRootDir,
    };
  });

  if (result.handled) {
    index.delete(workspace.id);
    emitWorkspaceTopologyChanged(workspace.id);
  }

  return result;
}
