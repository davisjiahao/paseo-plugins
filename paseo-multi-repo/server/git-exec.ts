import { execFile, spawn } from "node:child_process";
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
