import fsSync, { type FSWatcher } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { RepoBinding, WorkspaceSummary } from "../shared/schema";
import { runGit } from "./git-exec";
import { getWorkspaceSummary } from "./git-engine";
import { subscribeWorkspaceTopologyChanged } from "./multi-repo-index";
import { type ProvisionerPaseoApi, readWorkspaceMultiRepoMeta } from "./provisioner";

const WATCH_DEBOUNCE_MS = 350;

/** 忽略构建产物与内部目录变更，避免无意义的频繁重扫 */
const IGNORED_PATH_SEGMENTS = new Set([
  ".git",
  "node_modules",
  "target",
  "build",
  "dist",
  ".gradle",
  ".idea",
  ".DS_Store",
]);

/** worktree 真实 gitDir 下重点关注的 Git 状态文件 */
const GIT_DIR_INTERESTING_FILES = new Set(["index", "HEAD", "packed-refs", "MERGE_HEAD", "REBASE_HEAD"]);

/**
 * 解析 worktree 的真实 `gitDir` 路径（因 git worktree 下的 `.git` 是指向 `.git/worktrees/<name>` 的文本文件而非目录）。
 */
export async function resolveRealGitDir(worktreePath: string): Promise<string> {
  const raw = (await runGit(worktreePath, ["rev-parse", "--git-dir"])).trim();
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(worktreePath, raw);
}

function shouldIgnoreWorktreeEvent(filename: string | null): boolean {
  if (!filename) return false;
  const parts = filename.split(/[\\/]+/);
  return parts.some((seg) => IGNORED_PATH_SEGMENTS.has(seg));
}

function shouldIgnoreGitDirEvent(filename: string | null): boolean {
  if (!filename) return false;
  if (GIT_DIR_INTERESTING_FILES.has(filename)) return false;
  if (filename.startsWith("refs/") || filename.startsWith("refs\\") || filename === "refs") return false;
  // index.lock 等临时锁文件变动不触发刷新，等真正原子替换 index 时再刷新
  return true;
}

function computeSummarySignature(summary: WorkspaceSummary): string {
  return summary.repos.map((r) => `${r.repoId}:${r.branch}:${r.fingerprint}`).join("|");
}

export interface WatchWorkspaceOptions {
  debounceMs?: number;
  resolveGitDir?: (worktreePath: string) => Promise<string>;
  /** 测试注入点：覆写 `fsSync.watch` 以便模拟低 FD / `EMFILE` 降级场景 */
  watchFs?: typeof fsSync.watch;
}

function isEmfileOrWatchLimitError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return code === "EMFILE" || code === "ENFILE" || code === "ENOSPC";
}

/**
 * 多仓 Summary Watcher 管理器（S5）：
 * - 统一登记所有活跃订阅会话与真实打开的 `FSWatcher` 句柄；
 * - 所有异步点（`resolveGitDir`、`stat`、`readFile`）返回后与创建 `fs.watch` 后立即校验 `closed || signal.aborted`，防止取消竞态导致句柄泄漏；
 * - 优先使用低 FD 的 `fs.watch`，遇到 `EMFILE` 或平台限制时优雅降级为非递归监听或轻量轮询，确保不丢变更事件也不崩溃；
 * - 订阅服务端进程内拓扑事件总线，在 `attachRepo`/`detachRepo` 后按子仓差异动态增删 watcher 并推新摘要。
 */
export class MultiRepoWatcherRegistry {
  private readonly activeStops = new Set<() => void>();
  private readonly liveWatchers = new Set<FSWatcher>();

  /**
   * 为指定多仓工作区建立基于真实 `gitDir` + 工作树的防抖监听流，仅在 fingerprint 变化时推送。
   */
  watchWorkspace(
    paseo: ProvisionerPaseoApi,
    workspaceId: string,
    context: PluginSubscriptionContext<WorkspaceSummary>,
    debounceMsOrOptions: number | WatchWorkspaceOptions = WATCH_DEBOUNCE_MS,
  ): () => void {
    const opts: WatchWorkspaceOptions =
      typeof debounceMsOrOptions === "number"
        ? { debounceMs: debounceMsOrOptions }
        : debounceMsOrOptions;
    const debounceMs = opts.debounceMs ?? WATCH_DEBOUNCE_MS;
    const resolveGitDir = opts.resolveGitDir ?? resolveRealGitDir;
    const watchFs = opts.watchFs ?? fsSync.watch;

    let closed = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;
    let rerunPending = false;
    let lastSignature: string | null = null;
    let syncInFlight = false;
    let resyncPending = false;
    let unsubscribeTopology: (() => void) | null = null;

    const repoWatchersById = new Map<string, FSWatcher[]>();
    const repoCleanupsById = new Map<string, Array<() => void>>();
    const watchedRepoPathById = new Map<string, string>();

    const closeWatcher = (w: FSWatcher): void => {
      this.liveWatchers.delete(w);
      try {
        w.close();
      } catch {
        // 忽略已关闭 watcher 的清理异常
      }
    };

    const closeRepoWatchers = (repoId: string): void => {
      const list = repoWatchersById.get(repoId);
      if (list) {
        for (const w of list) {
          closeWatcher(w);
        }
        repoWatchersById.delete(repoId);
      }
      const cleanups = repoCleanupsById.get(repoId);
      if (cleanups) {
        for (const stop of cleanups) {
          try {
            stop();
          } catch {
            // 忽略降级轮询定时器清理异常
          }
        }
        repoCleanupsById.delete(repoId);
      }
      watchedRepoPathById.delete(repoId);
    };

    const closeAllWatchers = (): void => {
      for (const repoId of [...repoWatchersById.keys(), ...repoCleanupsById.keys()]) {
        closeRepoWatchers(repoId);
      }
      watchedRepoPathById.clear();
    };

    const registerRepoCleanup = (repoId: string, stop: () => void): boolean => {
      if (closed || context.signal.aborted || !watchedRepoPathById.has(repoId)) {
        stop();
        return false;
      }
      const list = repoCleanupsById.get(repoId) ?? [];
      list.push(stop);
      repoCleanupsById.set(repoId, list);
      return true;
    };

    const registerWatcher = (repoId: string, w: FSWatcher, onLimitError?: () => void): boolean => {
      if (closed || context.signal.aborted || !watchedRepoPathById.has(repoId)) {
        closeWatcher(w);
        return false;
      }
      w.on("error", (err) => {
        if (isEmfileOrWatchLimitError(err)) {
          closeWatcher(w);
          onLimitError?.();
        }
      });
      this.liveWatchers.add(w);
      const list = repoWatchersById.get(repoId) ?? [];
      list.push(w);
      repoWatchersById.set(repoId, list);
      return true;
    };

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (unsubscribeTopology) {
        unsubscribeTopology();
        unsubscribeTopology = null;
      }
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      closeAllWatchers();
      this.activeStops.delete(cleanup);
    };

    this.activeStops.add(cleanup);
    if (context.signal.aborted) {
      cleanup();
      return cleanup;
    }
    context.signal.addEventListener("abort", cleanup, { once: true });

    const refreshAndMaybePush = async (forcePush = false): Promise<void> => {
      if (closed || context.signal.aborted) return;
      if (inFlight) {
        rerunPending = true;
        return;
      }
      inFlight = true;
      try {
        const summary = await getWorkspaceSummary(paseo, workspaceId);
        if (closed || context.signal.aborted) return;

        const sig = computeSummarySignature(summary);
        if (forcePush || lastSignature !== sig) {
          lastSignature = sig;
          await context.push(summary);
        }
      } catch (err) {
        if (!closed && !context.signal.aborted) {
          console.warn(`[paseo-multi-repo] watchSummary 刷新失败 (${workspaceId}):`, err);
        }
      } finally {
        inFlight = false;
        if (rerunPending && !closed && !context.signal.aborted) {
          rerunPending = false;
          scheduleRefresh();
        }
      }
    };

    const scheduleRefresh = (): void => {
      if (closed || context.signal.aborted) return;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
      }
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void refreshAndMaybePush(false);
      }, debounceMs);
    };

    // S4/S5: 当连非递归 fs.watch 都因宿主机 EMFILE/句柄上限失败时，按子仓降级为低频 stat 轮询，保证不丢变更且随取消销毁
    const attachStatFallback = (repoId: string, watchTargets: string[]): void => {
      if (closed || context.signal.aborted || !watchedRepoPathById.has(repoId)) return;
      if ((repoCleanupsById.get(repoId)?.length ?? 0) > 0) return;

      const pollMs = Math.max(80, Math.min(debounceMs, 250));
      let stopped = false;
      let checking = false;
      let lastStamp: string | null = null;

      const readStamp = async (): Promise<string> => {
        const parts: string[] = [];
        for (const p of watchTargets) {
          try {
            const st = await fs.stat(p);
            parts.push(`${p}:${st.mtimeMs}:${st.size}`);
            if (st.isDirectory()) {
              const entries = await fs.readdir(p).catch(() => []);
              for (const name of entries) {
                if (IGNORED_PATH_SEGMENTS.has(name)) continue;
                const child = await fs.stat(path.join(p, name)).catch(() => null);
                if (child) {
                  parts.push(`${name}:${child.mtimeMs}:${child.size}`);
                }
              }
            }
          } catch {
            parts.push(`${p}:missing`);
          }
        }
        return parts.join("|");
      };

      const timer = setInterval(() => {
        if (stopped || checking || closed || context.signal.aborted || !watchedRepoPathById.has(repoId)) {
          return;
        }
        checking = true;
        void readStamp()
          .then((stamp) => {
            if (stopped || closed || context.signal.aborted) return;
            if (lastStamp === null) {
              lastStamp = stamp;
              return;
            }
            if (stamp !== lastStamp) {
              lastStamp = stamp;
              scheduleRefresh();
            }
          })
          .finally(() => {
            checking = false;
          });
      }, pollMs);
      timer.unref?.();

      registerRepoCleanup(repoId, () => {
        stopped = true;
        clearInterval(timer);
      });
    };

    const watchWithFallback = (
      repoId: string,
      targetDir: string,
      preferRecursive: boolean,
      listener: (eventType: string, filename: string | Buffer | null) => void,
      fallbackPollTargets: string[],
    ): boolean => {
      const startNonRecursive = (): boolean => {
        try {
          const w = watchFs(targetDir, listener);
          return registerWatcher(repoId, w, () => {
            attachStatFallback(repoId, fallbackPollTargets);
          });
        } catch (err) {
          if (isEmfileOrWatchLimitError(err)) {
            attachStatFallback(repoId, fallbackPollTargets);
          }
          return false;
        }
      };

      if (!preferRecursive) {
        return startNonRecursive();
      }

      try {
        const w = watchFs(targetDir, { recursive: true }, listener);
        return registerWatcher(repoId, w, () => {
          // 运行期异步 EMFILE（如 FSEvents/kqueue 限流）同样自动降级为非递归监听
          startNonRecursive();
        });
      } catch {
        // recursive 抛 EMFILE 或平台不支持时，立即降级为非递归 fs.watch（再受限则转 stat 轮询）
        return startNonRecursive();
      }
    };

    const attachSingleRepo = async (repo: RepoBinding): Promise<void> => {
      if (closed || context.signal.aborted || !watchedRepoPathById.has(repo.id)) return;

      const fallbackTargets = [repo.worktreePath];
      let resolvedGitDir: string | null = null;

      // 1. 监听真实 worktree gitDir（index / HEAD / packed-refs 等）
      try {
        const gitDir = await resolveGitDir(repo.worktreePath);
        if (closed || context.signal.aborted || !watchedRepoPathById.has(repo.id)) return;
        resolvedGitDir = gitDir;
        fallbackTargets.push(path.join(gitDir, "index"), path.join(gitDir, "HEAD"));

        watchWithFallback(
          repo.id,
          gitDir,
          false,
          (_eventType, filename) => {
            if (!shouldIgnoreGitDirEvent(filename ? String(filename) : null)) {
              scheduleRefresh();
            }
          },
          fallbackTargets,
        );

        const refsHeadsDir = path.join(gitDir, "refs", "heads");
        try {
          const refsStat = await fs.stat(refsHeadsDir);
          if (closed || context.signal.aborted || !watchedRepoPathById.has(repo.id)) return;
          if (refsStat.isDirectory()) {
            watchWithFallback(
              repo.id,
              refsHeadsDir,
              true,
              () => {
                scheduleRefresh();
              },
              fallbackTargets,
            );
          }
        } catch {
          // 独立 gitDir 下无 refs/heads 时忽略（分支 refs 位于主仓库 common-dir）
        }

        // 若 worktree 指向主仓 common git dir（commondir），监听其 refs/heads 捕获分支提交与切换
        try {
          const commonDirRaw = (await fs.readFile(path.join(gitDir, "commondir"), "utf8")).trim();
          if (closed || context.signal.aborted || !watchedRepoPathById.has(repo.id)) return;
          if (commonDirRaw) {
            const commonDir = path.isAbsolute(commonDirRaw)
              ? commonDirRaw
              : path.resolve(gitDir, commonDirRaw);
            const commonHeadsDir = path.join(commonDir, "refs", "heads");
            const commonHeadsStat = await fs.stat(commonHeadsDir);
            if (closed || context.signal.aborted || !watchedRepoPathById.has(repo.id)) return;
            if (commonHeadsStat.isDirectory()) {
              fallbackTargets.push(commonHeadsDir);
              watchWithFallback(
                repo.id,
                commonHeadsDir,
                true,
                () => {
                  scheduleRefresh();
                },
                fallbackTargets,
              );
            }
          }
        } catch {
          // 主仓自身或不存在 commondir 文件时无需额外监听
        }
      } catch {
        // 忽略失效仓库路径，等待下次重建或由错误状态展现
      }

      if (closed || context.signal.aborted || !watchedRepoPathById.has(repo.id)) return;

      // 2. 监听子仓 worktree 工作树文件变更（过滤 .git / node_modules / 构建目录；遇 EMFILE 自动降级非递归监听）
      try {
        watchWithFallback(
          repo.id,
          repo.worktreePath,
          true,
          (_eventType, filename) => {
            if (!shouldIgnoreWorktreeEvent(filename ? String(filename) : null)) {
              scheduleRefresh();
            }
          },
          resolvedGitDir
            ? fallbackTargets
            : [repo.worktreePath],
        );
      } catch {
        // 目录暂不可访问时跳过
      }
    };

    const syncRepoWatchers = async (): Promise<void> => {
      if (closed || context.signal.aborted) return;
      if (syncInFlight) {
        resyncPending = true;
        return;
      }
      syncInFlight = true;
      try {
        const { meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId);
        if (closed || context.signal.aborted) return;

        const nextById = new Map<string, RepoBinding>(meta.repos.map((r) => [r.id, r]));

        // 移除已 detach 或路径变化的旧仓 watcher
        for (const [repoId, existingPath] of [...watchedRepoPathById.entries()]) {
          const next = nextById.get(repoId);
          if (!next || next.worktreePath !== existingPath) {
            closeRepoWatchers(repoId);
          }
        }

        // 为新 attach 的子仓并发挂载 watcher，避免串行等待各仓 gitDir 解析拉长初始挂载窗口
        const newRepos: RepoBinding[] = [];
        for (const repo of meta.repos) {
          if (closed || context.signal.aborted) return;
          if (watchedRepoPathById.has(repo.id)) continue;
          watchedRepoPathById.set(repo.id, repo.worktreePath);
          newRepos.push(repo);
        }
        await Promise.all(newRepos.map((repo) => attachSingleRepo(repo)));
      } catch (err) {
        if (!closed && !context.signal.aborted) {
          console.warn(`[paseo-multi-repo] 同步子仓 watcher 失败 (${workspaceId}):`, err);
        }
      } finally {
        syncInFlight = false;
        if (closed || context.signal.aborted) {
          closeAllWatchers();
        } else if (resyncPending) {
          resyncPending = false;
          void syncRepoWatchers();
        }
      }
    };

    unsubscribeTopology = subscribeWorkspaceTopologyChanged((changedWorkspaceId) => {
      if (changedWorkspaceId !== workspaceId || closed || context.signal.aborted) return;
      void (async () => {
        await syncRepoWatchers();
        await refreshAndMaybePush(true);
      })();
    });

    // 订阅启动后并发推送基线快照并挂载文件系统 watcher，消除初始挂载竞态窗口
    void Promise.all([refreshAndMaybePush(true), syncRepoWatchers()]);

    return cleanup;
  }

  /** 返回当前尚未释放的活跃 watcher 会话数量（供测试校验无会话泄漏）。 */
  get activeCount(): number {
    return this.activeStops.size;
  }

  /** 返回当前尚未关闭的底层 `FSWatcher` 句柄总数（供测试校验异步取消零句柄泄漏）。 */
  get activeWatcherCount(): number {
    return this.liveWatchers.size;
  }

  /** 在插件停止/重载时统一回收所有活跃 watcher 与定时器。 */
  disposeAll(): void {
    for (const stop of [...this.activeStops]) {
      stop();
    }
    this.activeStops.clear();
    for (const w of [...this.liveWatchers]) {
      this.liveWatchers.delete(w);
      try {
        w.close();
      } catch {
        // ignore
      }
    }
  }
}
