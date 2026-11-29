import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  ChangedFileItem,
  ChangedFileStatus,
  FileDiff,
  FileDiffScope,
  RepoBinding,
  RepoChanges,
  RepoChangesItem,
  RepoCommitItem,
  RepoSummary,
  WorkspaceSummary,
} from "../shared/schema";
import { parseUnifiedDiff } from "./diff-parser";
import { isPathInside, mapWithConcurrency, runGit, runGitBounded } from "./git-exec";
import { type ProvisionerPaseoApi, readWorkspaceMultiRepoMeta } from "./provisioner";

/** 空仓库无 HEAD commit 时的 Git 内置空树 SHA，用于兼容空仓 diff/校验 */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Untracked 文件预览/行数统计大小上限（512KB），超限保护防卡死 */
export const MAX_UNTRACKED_DIFF_BYTES = 512 * 1024;

/** 检测二进制文件 NUL 字节的探测窗口（8KB） */
const BINARY_PROBE_BYTES = 8192;

interface NumstatEntry {
  additions: number | null;
  deletions: number | null;
  isBinary: boolean;
  oldPath: string | null;
}

/**
 * 校验客户端传入的相对路径严格落在 worktree 目录内部，拦截 `../` 或绝对路径穿越。
 */
async function resolveSafeFileInWorktree(worktreePath: string, relPath: string): Promise<string> {
  if (!relPath || relPath.includes("\0") || path.isAbsolute(relPath)) {
    throw new Error(`非法文件路径: ${relPath}`);
  }
  const base = path.resolve(worktreePath);
  const resolved = path.resolve(base, relPath);
  if (!isPathInside(base, resolved)) {
    throw new Error(`路径越界，禁止访问 worktree 之外的文件: ${relPath}`);
  }
  // 若目标文件已存在，再校验 realpath 防止符号链接逃逸出 worktree
  try {
    const [realBase, realTarget] = await Promise.all([fs.realpath(base), fs.realpath(resolved)]);
    if (!isPathInside(realBase, realTarget)) {
      throw new Error(`符号链接越界，禁止访问 worktree 之外的文件: ${relPath}`);
    }
  } catch (err) {
    // 仅放行文件不存在（如已删除文件看 diff）；越界错误直接上抛
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }
  return resolved;
}

/**
 * 校验 commit SHA / ref 参数，防止以 `-` 开头触发 Git 参数注入。
 */
function assertSafeCommitSha(commitSha: string | undefined): string {
  const trimmed = commitSha?.trim() ?? "";
  if (!trimmed || trimmed.startsWith("-") || !/^[0-9a-fA-F]{4,64}$/.test(trimmed)) {
    throw new Error(`非法的 commitSha: ${commitSha ?? ""}`);
  }
  return trimmed;
}

/**
 * 解析 `git diff --numstat -z -M` 输出：
 * - 普通记录：`<add>\t<del>\t<path>\0`
 * - 重命名/复制记录（`-z -M` 下）：`<add>\t<del>\t\0<oldPath>\0<newPath>\0`
 */
export function parseNumstatZ(output: string): Map<string, NumstatEntry> {
  const map = new Map<string, NumstatEntry>();
  if (!output) return map;

  const tokens = output.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;

    const firstTab = token.indexOf("\t");
    if (firstTab === -1) continue;
    const secondTab = token.indexOf("\t", firstTab + 1);
    if (secondTab === -1) continue;

    const addStr = token.slice(0, firstTab);
    const delStr = token.slice(firstTab + 1, secondTab);
    const pathPart = token.slice(secondTab + 1);

    const isBinary = addStr === "-" || delStr === "-";
    const additions = isBinary ? null : Number.parseInt(addStr, 10) || 0;
    const deletions = isBinary ? null : Number.parseInt(delStr, 10) || 0;

    if (pathPart === "") {
      // `-z -M` 下重命名/复制条目紧随两个 NUL 分隔路径：oldPath 与 newPath
      const oldPath = tokens[i + 1] ?? null;
      const newPath = tokens[i + 2] ?? "";
      i += 2;
      if (newPath) {
        map.set(newPath, { additions, deletions, isBinary, oldPath });
      }
    } else {
      map.set(pathPart, { additions, deletions, isBinary, oldPath: null });
    }
  }

  return map;
}

function mapPorcelainCodeToStatus(code: string): ChangedFileStatus {
  switch (code) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "U":
      return "unmerged";
    default:
      return "modified";
  }
}

interface RawStatusSplit {
  staged: Array<{ path: string; oldPath: string | null; status: ChangedFileStatus }>;
  unstaged: Array<{ path: string; oldPath: string | null; status: ChangedFileStatus }>;
  untracked: string[];
}

/**
 * 解析 `git status --porcelain=v1 -z -uall` 输出，精确拆分 Staged / Unstaged / Untracked。
 * 当同一文件同时存在暂存区改动与工作区改动（如 `MM file.ts`）时，两边都会收录该文件。
 */
export function parsePorcelainStatusDetailedZ(output: string): RawStatusSplit {
  const staged: RawStatusSplit["staged"] = [];
  const unstaged: RawStatusSplit["unstaged"] = [];
  const untracked: string[] = [];
  if (!output) {
    return { staged, unstaged, untracked };
  }

  const tokens = output.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;

    const x = entry[0]!;
    const y = entry[1]!;
    const filePath = entry.slice(3);
    let oldPath: string | null = null;

    if (x === "R" || x === "C" || y === "R" || y === "C") {
      oldPath = tokens[i + 1] ?? null;
      i++;
    }

    if (x === "?" && y === "?") {
      untracked.push(filePath);
      continue;
    }

    if (x === "!" && y === "!") {
      continue;
    }

    if (x !== " ") {
      staged.push({
        path: filePath,
        oldPath,
        status: mapPorcelainCodeToStatus(x),
      });
    }

    if (y !== " ") {
      unstaged.push({
        path: filePath,
        oldPath: x === " " ? oldPath : null,
        status: mapPorcelainCodeToStatus(y),
      });
    }
  }

  return { staged, unstaged, untracked };
}

/**
 * 探测未跟踪文件体积（<= 512KB）与二进制特征，安全统计新增行数（不卡死大型产物）。
 */
async function inspectUntrackedFile(worktreePath: string, relPath: string): Promise<ChangedFileItem> {
  try {
    const absPath = await resolveSafeFileInWorktree(worktreePath, relPath);
    const stat = await fs.stat(absPath);
    if (stat.size > MAX_UNTRACKED_DIFF_BYTES) {
      // 超出 512KB 上限直接跳过 diff/行数扫描并标记 binary/不可预览，避免阻塞事件循环
      return {
        path: relPath,
        oldPath: null,
        status: "untracked",
        additions: null,
        deletions: null,
        isBinary: true,
      };
    }

    if (stat.size === 0) {
      return {
        path: relPath,
        oldPath: null,
        status: "untracked",
        additions: 0,
        deletions: 0,
        isBinary: false,
      };
    }

    const buf = await fs.readFile(absPath);
    const probeLen = Math.min(buf.length, BINARY_PROBE_BYTES);
    if (buf.subarray(0, probeLen).includes(0)) {
      return {
        path: relPath,
        oldPath: null,
        status: "untracked",
        additions: null,
        deletions: null,
        isBinary: true,
      };
    }

    let lineCount = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) lineCount++;
    }
    if (buf[buf.length - 1] !== 0x0a) {
      lineCount++;
    }

    return {
      path: relPath,
      oldPath: null,
      status: "untracked",
      additions: lineCount,
      deletions: 0,
      isBinary: false,
    };
  } catch {
    return {
      path: relPath,
      oldPath: null,
      status: "untracked",
      additions: null,
      deletions: null,
      isBinary: false,
    };
  }
}

/**
 * 判断仓库是否已存在至少一次提交（空仓库返回 false，供回退 `EMPTY_TREE`）。
 */
async function hasHeadCommit(worktreePath: string): Promise<boolean> {
  try {
    await runGit(worktreePath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析基准分支 ref，依次尝试本地分支、origin 远端分支与裸名，均不存在时返回 null（不抛错）。
 */
async function resolveOptionalBaseRef(worktreePath: string, baseBranch: string): Promise<string | null> {
  const candidates = [
    `refs/heads/${baseBranch}`,
    `refs/remotes/origin/${baseBranch}`,
    baseBranch,
  ];
  for (const ref of candidates) {
    try {
      await runGit(worktreePath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      return ref;
    } catch {
      // 继续尝试下一个候选 ref
    }
  }
  return null;
}

/**
 * 解析最近 50 条相对于 `baseBranch` 的本地提交记录，空仓或基线不存在时安全降级为空列表。
 */
async function collectBranchCommits(worktreePath: string, baseBranch: string): Promise<RepoCommitItem[]> {
  const hasHead = await hasHeadCommit(worktreePath);
  if (!hasHead) return [];

  const baseRef = await resolveOptionalBaseRef(worktreePath, baseBranch);
  const rangeArgs = baseRef ? [`${baseRef}..HEAD`] : ["-n", "50", "HEAD"];
  const args = [
    "log",
    "--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI",
    "-n",
    "50",
    ...rangeArgs,
  ];

  try {
    const out = await runGit(worktreePath, args);
    const items: RepoCommitItem[] = [];
    for (const line of out.split(/\r?\n/)) {
      if (!line) continue;
      const [hash = "", shortHash = "", subject = "", author = "", date = ""] = line.split("\x1f");
      if (hash) {
        items.push({ hash, shortHash, subject, author, date });
      }
    }
    return items;
  } catch {
    return [];
  }
}

/**
 * 统计未合入/未推送提交数（用于 Summary 徽标），空仓或无基线时安全回退 0。
 */
async function countRepoUnpushed(worktreePath: string, baseBranch: string): Promise<number> {
  if (!(await hasHeadCommit(worktreePath))) return 0;
  try {
    const out = await runGit(worktreePath, ["rev-list", "--count", "@{u}..HEAD"]);
    return Number.parseInt(out.trim(), 10) || 0;
  } catch {
    const baseRef = await resolveOptionalBaseRef(worktreePath, baseBranch);
    if (!baseRef) return 0;
    try {
      const out = await runGit(worktreePath, ["rev-list", "--count", `${baseRef}..HEAD`]);
      return Number.parseInt(out.trim(), 10) || 0;
    } catch {
      return 0;
    }
  }
}

async function resolveCurrentBranch(worktreePath: string, fallbackBranch: string): Promise<string> {
  try {
    const headName = (await runGit(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    if (headName && headName !== "HEAD") return headName;
    if (headName === "HEAD") {
      const sha = (await runGit(worktreePath, ["rev-parse", "--short", "HEAD"])).trim();
      return sha ? `detached@${sha}` : fallbackBranch;
    }
  } catch {
    // 空仓库无 HEAD 时尝试 symbolic-ref 读取尚未落提交的分支名
    try {
      const sym = (await runGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"])).trim();
      if (sym) return sym;
    } catch {
      // 忽略异常回退绑定分支名
    }
  }
  return fallbackBranch;
}

/**
 * 计算单仓实时状态指纹：融合当前分支、HEAD sha、暂存/未暂存/未跟踪文件与行数统计、提交列表。
 */
function buildRepoFingerprint(payload: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex").slice(0, 16);
}

export interface CollectedRepoSnapshot {
  changes: RepoChangesItem;
  summary: RepoSummary;
}

/**
 * 采集单个子仓库 worktree 的只读 Git 变更全貌（Staged / Unstaged / Untracked / Commits / Summary）。
 * S4: 在 fingerprint 计算中纳入 `git diff --cached --raw -z` blob SHA、工作区变更/未跟踪文件 `fs.stat`
 * (`size + mtimeMs + ctimeMs`) 以及 `<gitDir>/HEAD` 与 `<gitDir>/index` 的 `mtimeMs`，确保同行数等长编辑立即失效缓存。
 */
export async function collectRepoSnapshot(repo: RepoBinding): Promise<CollectedRepoSnapshot> {
  try {
    const [
      branch,
      statusOut,
      stagedNumstatOut,
      stagedRawOut,
      unstagedNumstatOut,
      commits,
      unpushedCount,
      headSha,
      gitDir,
    ] = await Promise.all([
      resolveCurrentBranch(repo.worktreePath, repo.branch),
      runGit(repo.worktreePath, ["status", "--porcelain=v1", "-z", "-uall"]),
      runGit(repo.worktreePath, ["diff", "--cached", "--numstat", "-z", "-M"]).catch(() => ""),
      runGit(repo.worktreePath, ["diff", "--cached", "--raw", "-z", "-M"]).catch(() => ""),
      runGit(repo.worktreePath, ["diff", "--numstat", "-z", "-M"]).catch(() => ""),
      collectBranchCommits(repo.worktreePath, repo.baseBranch),
      countRepoUnpushed(repo.worktreePath, repo.baseBranch),
      runGit(repo.worktreePath, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => EMPTY_TREE),
      runGit(repo.worktreePath, ["rev-parse", "--git-dir"])
        .then((raw) => {
          const trimmed = raw.trim();
          return path.isAbsolute(trimmed)
            ? path.resolve(trimmed)
            : path.resolve(repo.worktreePath, trimmed);
        })
        .catch(() => null),
    ]);

    const statusSplit = parsePorcelainStatusDetailedZ(statusOut);
    const stagedStats = parseNumstatZ(stagedNumstatOut);
    const unstagedStats = parseNumstatZ(unstagedNumstatOut);

    const staged: ChangedFileItem[] = statusSplit.staged.map((item) => {
      const stat = stagedStats.get(item.path);
      return {
        path: item.path,
        oldPath: item.oldPath ?? stat?.oldPath ?? null,
        status: item.status,
        additions: stat ? stat.additions : null,
        deletions: stat ? stat.deletions : null,
        isBinary: stat?.isBinary ?? false,
      };
    });

    const trackedUnstaged: ChangedFileItem[] = statusSplit.unstaged.map((item) => {
      const stat = unstagedStats.get(item.path);
      return {
        path: item.path,
        oldPath: item.oldPath ?? stat?.oldPath ?? null,
        status: item.status,
        additions: stat ? stat.additions : null,
        deletions: stat ? stat.deletions : null,
        isBinary: stat?.isBinary ?? false,
      };
    });

    const untrackedItems = await mapWithConcurrency(statusSplit.untracked, 4, (relPath) =>
      inspectUntrackedFile(repo.worktreePath, relPath),
    );

    const unstaged = [...trackedUnstaged, ...untrackedItems];

    const worktreePathsToStat = Array.from(
      new Set([...statusSplit.unstaged.map((u) => u.path), ...statusSplit.untracked]),
    ).sort();

    const [worktreeFileStats, gitMetaMtimes] = await Promise.all([
      mapWithConcurrency(worktreePathsToStat, 8, async (relPath) => {
        try {
          const abs = await resolveSafeFileInWorktree(repo.worktreePath, relPath);
          const st = await fs.stat(abs);
          return { path: relPath, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
        } catch {
          return { path: relPath, size: -1, mtimeMs: -1, ctimeMs: -1 };
        }
      }),
      gitDir
        ? Promise.all([
            fs.stat(path.join(gitDir, "index")).then((s) => s.mtimeMs, () => null),
            fs.stat(path.join(gitDir, "HEAD")).then((s) => s.mtimeMs, () => null),
          ])
        : Promise.resolve([null, null] as [number | null, number | null]),
    ]);

    const uniquePaths = new Set<string>();
    let additions = 0;
    let deletions = 0;
    for (const item of staged) {
      uniquePaths.add(item.path);
      additions += item.additions ?? 0;
      deletions += item.deletions ?? 0;
    }
    for (const item of unstaged) {
      uniquePaths.add(item.path);
      additions += item.additions ?? 0;
      deletions += item.deletions ?? 0;
    }

    const fingerprint = buildRepoFingerprint({
      headSha: headSha.trim(),
      branch,
      staged,
      unstaged,
      stagedRawOut,
      worktreeFileStats,
      indexMtimeMs: gitMetaMtimes[0],
      headMtimeMs: gitMetaMtimes[1],
      unpushedCount,
      commits: commits.map((c) => c.hash),
    });

    return {
      changes: {
        repoId: repo.id,
        alias: repo.alias,
        branch,
        baseBranch: repo.baseBranch,
        staged,
        unstaged,
        commits,
        fingerprint,
        error: null,
      },
      summary: {
        repoId: repo.id,
        alias: repo.alias,
        branch,
        baseBranch: repo.baseBranch,
        worktreePath: repo.worktreePath,
        stagedCount: staged.length,
        unstagedCount: trackedUnstaged.length,
        untrackedCount: untrackedItems.length,
        changedFiles: uniquePaths.size,
        additions,
        deletions,
        unpushedCount,
        fingerprint,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const fingerprint = buildRepoFingerprint({ error: message });
    return {
      changes: {
        repoId: repo.id,
        alias: repo.alias,
        branch: repo.branch,
        baseBranch: repo.baseBranch,
        staged: [],
        unstaged: [],
        commits: [],
        fingerprint,
        error: message,
      },
      summary: {
        repoId: repo.id,
        alias: repo.alias,
        branch: repo.branch,
        baseBranch: repo.baseBranch,
        worktreePath: repo.worktreePath,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        changedFiles: 0,
        additions: 0,
        deletions: 0,
        unpushedCount: 0,
        fingerprint,
      },
    };
  }
}

/**
 * 采集整个多仓工作区的实时摘要信息（并发上限 4，单仓异常局部降级）。
 */
export async function getWorkspaceSummary(
  paseo: ProvisionerPaseoApi,
  workspaceId: string,
): Promise<WorkspaceSummary> {
  const { meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId);
  const snapshots = await mapWithConcurrency(meta.repos, 4, (repo) => collectRepoSnapshot(repo));
  const repos = snapshots.map((item) => item.summary);

  let totalChangedFiles = 0;
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const r of repos) {
    totalChangedFiles += r.changedFiles;
    totalAdditions += r.additions;
    totalDeletions += r.deletions;
  }

  return {
    workspaceId,
    slug: meta.slug,
    rootDir: meta.rootDir,
    repos,
    totalChangedFiles,
    totalAdditions,
    totalDeletions,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * 拉取指定多仓工作区（或单子仓 `repoId`）的三态变更明细与最近提交。
 */
export async function getRepoChanges(
  paseo: ProvisionerPaseoApi,
  workspaceId: string,
  repoId?: string,
): Promise<RepoChanges> {
  const { meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId);
  const targets = repoId ? meta.repos.filter((repo) => repo.id === repoId) : meta.repos;
  if (repoId && targets.length === 0) {
    throw new Error(`未在工作区 (${workspaceId}) 中找到子仓 ${repoId}`);
  }
  const snapshots = await mapWithConcurrency(targets, 4, (repo) => collectRepoSnapshot(repo));
  return {
    workspaceId,
    repos: snapshots.map((item) => item.changes),
  };
}

export interface GetFileDiffInput {
  workspaceId: string;
  repoId: string;
  path: string;
  scope: FileDiffScope;
  commitSha?: string;
  maxLines?: number;
}

/**
 * 读取指定子仓单文件的结构化 Unified + Split Diff（支持 staged/unstaged/untracked/commit 四种 scope）。
 */
export async function getFileDiff(
  paseo: ProvisionerPaseoApi,
  input: GetFileDiffInput,
): Promise<FileDiff> {
  const { meta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId);
  const repo = meta.repos.find((item) => item.id === input.repoId);
  if (!repo) {
    throw new Error(`未在工作区 (${input.workspaceId}) 中找到子仓 ${input.repoId}`);
  }

  const maxLines = input.maxLines ?? 1500;
  const absPath = await resolveSafeFileInWorktree(repo.worktreePath, input.path);

  try {
    let bounded = {
      stdout: "",
      stdoutBytes: 0,
      truncatedByBytes: false,
      hasNullByte: false,
    };
    let commitSha: string | null = null;

    if (input.scope === "staged") {
      bounded = await runGitBounded(
        repo.worktreePath,
        ["diff", "--cached", "-M", "--", input.path],
        { maxBytes: MAX_UNTRACKED_DIFF_BYTES },
      );
    } else if (input.scope === "unstaged") {
      bounded = await runGitBounded(
        repo.worktreePath,
        ["diff", "-M", "--", input.path],
        { maxBytes: MAX_UNTRACKED_DIFF_BYTES },
      );
    } else if (input.scope === "untracked") {
      const stat = await fs.stat(absPath);
      if (stat.size > MAX_UNTRACKED_DIFF_BYTES) {
        const hash = crypto
          .createHash("sha256")
          .update(`large:${input.path}:${stat.size}:${stat.mtimeMs}`, "utf8")
          .digest("hex")
          .slice(0, 16);
        return {
          repoId: repo.id,
          path: input.path,
          scope: input.scope,
          commitSha: null,
          isBinary: false,
          truncated: true,
          totalLines: 0,
          diffHash: hash,
          hunks: [],
          error: `文件体积 (${Math.ceil(stat.size / 1024)}KB) 超过 512KB 上限，已跳过 Diff 渲染`,
        };
      }

      if (stat.size > 0) {
        const fh = await fs.open(absPath, "r");
        try {
          const probe = Buffer.alloc(Math.min(stat.size, BINARY_PROBE_BYTES));
          const { bytesRead } = await fh.read(probe, 0, probe.length, 0);
          if (probe.subarray(0, bytesRead).includes(0)) {
            const hash = crypto
              .createHash("sha256")
              .update(`bin:${input.path}:${stat.size}:${stat.mtimeMs}`, "utf8")
              .digest("hex")
              .slice(0, 16);
            return {
              repoId: repo.id,
              path: input.path,
              scope: input.scope,
              commitSha: null,
              isBinary: true,
              truncated: false,
              totalLines: 0,
              diffHash: hash,
              hunks: [],
              error: null,
            };
          }
        } finally {
          await fh.close();
        }
      }

      bounded = await runGitBounded(
        repo.worktreePath,
        ["diff", "--no-index", "--", "/dev/null", input.path],
        { maxBytes: MAX_UNTRACKED_DIFF_BYTES, allowExit: [1] },
      );
    } else {
      commitSha = assertSafeCommitSha(input.commitSha);
      bounded = await runGitBounded(
        repo.worktreePath,
        ["show", "--format=", "-M", commitSha, "--", input.path],
        { maxBytes: MAX_UNTRACKED_DIFF_BYTES },
      );
    }

    const parsed = parseUnifiedDiff(bounded.stdout, maxLines, {
      truncatedByBytes: bounded.truncatedByBytes,
      hasNullByte: bounded.hasNullByte,
    });
    return {
      repoId: repo.id,
      path: input.path,
      scope: input.scope,
      commitSha,
      isBinary: parsed.isBinary,
      truncated: parsed.truncated,
      totalLines: parsed.totalLines,
      diffHash: parsed.diffHash,
      hunks: parsed.hunks,
      error: null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      repoId: repo.id,
      path: input.path,
      scope: input.scope,
      commitSha: input.commitSha ?? null,
      isBinary: false,
      truncated: false,
      totalLines: 0,
      diffHash: "",
      hunks: [],
      error: message,
    };
  }
}
