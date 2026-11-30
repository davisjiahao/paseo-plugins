import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isSafePathSegment } from "../shared/schema";

export interface RunGitOptions {
  /** 命令超时毫秒数，默认 15_000ms。 */
  timeoutMs?: number;
  /** 允许作为正常结果返回的非 0 退出码列表（如 git diff --exit-code 的 1）。 */
  allowExit?: number[];
  /** 最大 stdout/stderr 缓冲字节数，默认 32MB。 */
  maxBuffer?: number;
  /** 额外环境变量覆盖。 */
  env?: NodeJS.ProcessEnv;
}

export interface RunGitBoundedOptions {
  /** 最大 stdout 收集字节数（默认 512KB），超出立即截断并终止子进程 */
  maxBytes?: number;
  /** 命令超时毫秒数，默认 15_000ms */
  timeoutMs?: number;
  /** 允许作为正常结果返回的非 0 退出码列表 */
  allowExit?: number[];
  /** 额外环境变量覆盖 */
  env?: NodeJS.ProcessEnv;
}

export interface RunGitBoundedResult {
  stdout: string;
  stdoutBytes: number;
  truncatedByBytes: boolean;
  hasNullByte: boolean;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BUFFER = 32 * 1024 * 1024;
const DEFAULT_BOUNDED_BYTES = 512 * 1024;
const MAX_BOUNDED_STDERR_BYTES = 64 * 1024;

/**
 * S7: 有界流式 Git CLI 执行器：
 * 使用 `spawn` 流式收集 stdout，一旦达到 `maxBytes`（默认 512KB）立即停止读取并终止子进程，
 * 返回 `{ stdout, stdoutBytes, truncatedByBytes: true, hasNullByte }`，避免单行超大 diff 或历史大 blob 触发 32MB 通用异常。
 */
export function runGitBounded(
  cwd: string,
  args: readonly string[],
  opts: RunGitBoundedOptions = {},
): Promise<RunGitBoundedResult> {
  const maxBytes = Math.max(1, opts.maxBytes ?? DEFAULT_BOUNDED_BYTES);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const allowExit = opts.allowExit ?? [];

  return new Promise((resolve, reject) => {
    const child = spawn("git", [...args], {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      ...(opts.env ? { env: opts.env } : {}),
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncatedByBytes = false;
    let hasNullByte = false;
    let timedOut = false;
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanupTimers = (): void => {
      clearTimeout(timeoutTimer);
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = null;
      }
    };

    const terminateChild = (): void => {
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // 忽略销毁流异常
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // 忽略已退出进程异常
      }
      killEscalationTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 200);
      killEscalationTimer.unref?.();
    };

    const timeoutTimer = setTimeout(() => {
      if (settled || truncatedByBytes) return;
      timedOut = true;
      terminateChild();
      settled = true;
      cleanupTimers();
      const cmdPreview = `git ${args.slice(0, 4).join(" ")}`;
      reject(new Error(`[${cmdPreview}] 执行超时 (${timeoutMs}ms, cwd=${cwd})`));
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (truncatedByBytes || settled) return;
      if (!hasNullByte && chunk.includes(0)) {
        hasNullByte = true;
      }

      if (stdoutBytes + chunk.length > maxBytes) {
        const remaining = maxBytes - stdoutBytes;
        if (remaining > 0) {
          stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutBytes += remaining;
        }
        truncatedByBytes = true;
        terminateChild();
        return;
      }

      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_BOUNDED_STDERR_BYTES) return;
      const remaining = MAX_BOUNDED_STDERR_BYTES - stderrBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      const cmdPreview = `git ${args.slice(0, 4).join(" ")}`;
      reject(new Error(`[${cmdPreview}] 执行失败 (cwd=${cwd}): ${err.message}`));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (timedOut) return;

      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      if (truncatedByBytes || code === 0 || (code !== null && allowExit.includes(code))) {
        resolve({
          stdout,
          stdoutBytes,
          truncatedByBytes,
          hasNullByte,
        });
        return;
      }

      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
      const cmdPreview = `git ${args.slice(0, 4).join(" ")}`;
      reject(
        new Error(
          `[${cmdPreview}] 执行失败 (cwd=${cwd}, code=${String(code)}): ${stderrText || "git exit non-zero"}`,
        ),
      );
    });
  });
}

/**
 * 统一 Git CLI 执行器：
 * 复用 git-tree 的安全参数约定（execFile 防 shell 注入、15s 超时、32MB 缓冲、windowsHide），
 * 并在错误时附带明确的子命令上下文便于排查。
 */
export function runGit(cwd: string, args: readonly string[], opts: RunGitOptions = {}): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_BUFFER;
  const allowExit = opts.allowExit ?? [];

  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer,
        windowsHide: true,
        ...(opts.env ? { env: opts.env } : {}),
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve(stdout);
          return;
        }
        const code = (err as { code?: unknown }).code;
        if (typeof code === "number" && allowExit.includes(code)) {
          resolve(stdout);
          return;
        }
        const detail = stderr.trim() || err.message;
        const cmdPreview = `git ${args.slice(0, 4).join(" ")}`;
        reject(new Error(`[${cmdPreview}] 执行失败 (cwd=${cwd}): ${detail}`));
      },
    );
  });
}

/**
 * 轻量异步并发池：限制同时执行的 Git 子进程数量（默认上限 4），
 * 保持返回数组与输入顺序一致，避免多仓场景并发创建/扫描打满句柄或 I/O。
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit = 4,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!, index);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

/**
 * 展开以 `~` 或 `~/` 开头的路径到当前用户主目录，其余路径按绝对路径规范化。
 */
export function expandHomeDir(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (!trimmed) {
    throw new Error("工作区根目录路径不能为空");
  }
  if (trimmed === "~") {
    return os.homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

/**
 * 判断 `childPath` 是否严格位于 `parentDir` 内部（不允许等于自身或逃逸出父目录）。
 */
export function isPathInside(parentDir: string, childPath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedChild = path.resolve(childPath);
  const rel = path.relative(resolvedParent, resolvedChild);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * 安全拼接并校验多仓聚合工作区目录 `<workspaceBaseDir>/<slug>`，防止路径穿越。
 */
export function resolveSafeWorkspaceDir(workspaceBaseDir: string, slug: string): string {
  if (!isSafePathSegment(slug)) {
    throw new Error(`非法工作区 slug "${slug}"：禁止路径穿越或非法字符`);
  }
  const base = expandHomeDir(workspaceBaseDir);
  const target = path.resolve(base, slug.trim());
  if (!isPathInside(base, target)) {
    throw new Error(`安全校验失败：目标工作区路径 "${target}" 超出根目录 "${base}"`);
  }
  return target;
}

/**
 * 安全拼接并校验子仓 worktree 目录 `<rootDir>/<alias>`，防止路径穿越。
 */
export function resolveSafeWorktreeDir(rootDir: string, alias: string): string {
  if (!isSafePathSegment(alias)) {
    throw new Error(`非法仓库别名 "${alias}"：禁止路径穿越或非法字符`);
  }
  const base = path.resolve(rootDir);
  const target = path.resolve(base, alias.trim());
  if (!isPathInside(base, target)) {
    throw new Error(`安全校验失败：子仓路径 "${target}" 超出工作区根目录 "${base}"`);
  }
  return target;
}

const MAX_RESOLVE_GIT_PROJECT_DIRS = 100; // 单次批量探测上限，防止异常大列表拖慢服务端
const GIT_PROJECT_RESOLVE_TIMEOUT_MS = 3_000; // 短超时兜底，避免慢盘/网络挂载阻塞侧边栏
const GIT_PROJECT_CACHE_TTL_MS = 30_000; // 进程内 30s TTL 缓存，减少重复子进程开销
const GIT_PROJECT_MAX_CACHE_SIZE = 500; // 限制进程内缓存条目上限，防止长驻内存无限增长

export interface ResolvedGitProject {
  readonly commonDir: string;
  readonly repoName: string;
}

interface GitProjectCacheEntry {
  readonly value: ResolvedGitProject | null;
  readonly expiresAt: number;
}

const gitProjectCache = new Map<string, GitProjectCacheEntry>();

/**
 * 从 `git rev-parse --path-format=absolute --git-common-dir` 输出提取真实仓库展示名：
 * - 去尾斜杠后若以 `/.git` 结尾，取其父目录 basename（如 `/path/insurance-mcp-server/.git` -> `insurance-mcp-server`）；
 * - 若裸仓以 `.git` 结尾，去掉 `.git` 后缀取 basename（如 `/repos/foo.git` -> `foo`）；
 * - 其余情况直接取 basename。
 * 原因：Paseo 对 worktree 工作区可能只暴露随机 hash 名，需通过 commonDir 还原真实项目名。
 * 业务背景：统一侧边栏“按项目分组”需要以真实 git 仓库名归并同一仓库的多个 worktree。
 * 影响范围：`resolveGitProjects` 服务端响应构造及同名纯函数单元测试。
 */
export function parseGitCommonDirRepoName(commonDir: string): string | null {
  const normalized = commonDir.trim().replace(/\\/g, "/").replace(/\/+$/, ""); // 统一斜杠并去除尾斜杠
  if (!normalized || normalized === "/" || normalized === ".git" || normalized === "/.git") {
    return null; // 空串或根目录无效结果直接返回 null
  }
  if (normalized.endsWith("/.git")) {
    const parent = normalized.slice(0, -5); // 剥离 `/.git` 后取主仓/工作树父目录名
    const base = path.posix.basename(parent);
    return base || null;
  }
  if (normalized.endsWith(".git")) {
    const baseWithExt = path.posix.basename(normalized); // 裸仓目录以 `.git` 结尾时剥离后缀
    const base = baseWithExt.slice(0, -4);
    return base || null;
  }
  const base = path.posix.basename(normalized); // 其余自定义 gitdir 取末级目录名
  return base || null;
}

/** 清空进程内 git 项目归属缓存（仅供单测隔离使用）。 */
export function clearGitProjectCacheForTest(): void {
  gitProjectCache.clear();
}

async function resolveSingleGitProject(dir: string): Promise<ResolvedGitProject | null> {
  const now = Date.now();
  const cached = gitProjectCache.get(dir);
  if (cached && now < cached.expiresAt) {
    return cached.value; // 命中 30s TTL 缓存直接返回
  }

  const writeCache = (value: ResolvedGitProject | null): ResolvedGitProject | null => {
    if (gitProjectCache.size >= GIT_PROJECT_MAX_CACHE_SIZE) {
      gitProjectCache.clear(); // 超出容量上限时整体重置，避免 OOM
    }
    gitProjectCache.set(dir, {
      value,
      expiresAt: Date.now() + GIT_PROJECT_CACHE_TTL_MS,
    });
    return value;
  };

  try {
    const resolvedDir = path.resolve(dir);
    if (resolvedDir === path.parse(resolvedDir).root) {
      return writeCache(null); // 严禁对文件系统根目录执行 git 探测
    }
    const stat = await fs.stat(resolvedDir);
    if (!stat.isDirectory()) {
      return writeCache(null); // 非目录路径不触发子进程
    }

    const stdout = await runGit(
      resolvedDir,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { timeoutMs: GIT_PROJECT_RESOLVE_TIMEOUT_MS },
    );
    const trimmedCommonDir = stdout.trim().replace(/[\\/]+$/, "");
    if (!trimmedCommonDir) {
      return writeCache(null);
    }
    const repoName = parseGitCommonDirRepoName(trimmedCommonDir);
    if (!repoName) {
      return writeCache(null);
    }
    return writeCache({
      commonDir: trimmedCommonDir,
      repoName,
    });
  } catch {
    // 非 git 目录、目录不存在或超时均静默回退 null 并短暂缓存，不阻塞侧边栏
    return writeCache(null);
  }
}

/**
 * 批量解析多个工作区目录所属的真实 Git 仓库信息（去重并限制上限 100，复用 concurrency=4 并发池）。
 * 原因：前端按主机批量上报单仓工作区目录，由服务端一次返回 `commonDir` 与 `repoName` 映射。
 * 业务背景：支持跨独立 `projectId` 的 worktree 合并归属同一真实仓库分组。
 * 影响范围：`multi_repo.resolve_git_projects` RPC 处理函数。
 */
export async function resolveGitProjects(
  dirs: readonly string[],
): Promise<{ projects: Record<string, ResolvedGitProject | null> }> {
  const uniqueDirs: string[] = [];
  const seen = new Set<string>();
  for (const rawDir of dirs) {
    const dir = rawDir.trim();
    if (!dir || seen.has(dir)) continue; // 忽略空目录并去重
    seen.add(dir);
    uniqueDirs.push(dir);
    if (uniqueDirs.length >= MAX_RESOLVE_GIT_PROJECT_DIRS) {
      break; // 截断至上限 100 条，防止过载
    }
  }

  const resolvedList = await mapWithConcurrency(uniqueDirs, 4, async (dir) => {
    const info = await resolveSingleGitProject(dir);
    return [dir, info] as const;
  });

  const projects: Record<string, ResolvedGitProject | null> = {};
  for (const [dir, info] of resolvedList) {
    projects[dir] = info;
  }
  return { projects };
}
