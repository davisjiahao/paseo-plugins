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
  // 改动原因：在摘要签名中纳入 metaFingerprint 与各仓 baseBranch（P1-04）；业务背景：仅修改 baseBranch 或 reviewedHashes 时也能可靠识别变化并推送；影响范围：MultiRepoWatcherRegistry 去重推送判定
  const repoSig = summary.repos.map((r) => `${r.repoId}:${r.branch}:${r.baseBranch}:${r.fingerprint}`).join("|"); // 拼接各仓 ID/分支/基准分支/指纹
  const pendingSig = (summary.pendingMembers ?? [])
    .map((m) => `${m.memberId}:${m.state}:${m.attempts}:${m.stale ? "1" : "0"}`)
    .join(",");
  return pendingSig
    ? `${summary.metaFingerprint ?? ""}|${repoSig}|${pendingSig}`
    : `${summary.metaFingerprint ?? ""}|${repoSig}`; // 前置 16 位元数据指纹确保元数据变更必不漏推
}

export interface WatchWorkspaceOptions {
  debounceMs?: number;
  resolveGitDir?: (worktreePath: string) => Promise<string>;
  /** 测试注入点：覆写 `fsSync.watch` 以便模拟低 FD / `EMFILE` 降级场景 */
  watchFs?: typeof fsSync.watch;
  /** 改动原因：新增可选摘要采集接缝（MOCK-MRP2001-02）；业务背景：供 TC-MRP2001-16 注入 inFlight 屏障验证 urgentRerun <300ms 行为；影响范围：WatchWorkspaceOptions */
  getSummary?: (paseo: ProvisionerPaseoApi, workspaceId: string) => Promise<WorkspaceSummary>; // 可选覆写默认 getWorkspaceSummary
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
  private readonly sessionsByWorkspace = new Map<string, Set<() => void>>(); // 改动原因：按 workspaceId 登记活跃订阅的加急刷新回调（DEC-MRP2001-04 / P1-04）；业务背景：支持 notifyWorkspace 绕过 350ms 防抖即时唤醒全订阅端；影响范围：watchWorkspace / notifyWorkspace / disposeAll
  private readonly sharedSummaryFetches = new Map<string, Promise<WorkspaceSummary>>(); // 改动原因：按 workspaceId 合流同批活跃订阅的默认 getWorkspaceSummary 请求；业务背景：同一工作区在侧栏/Diff面板/多端同时订阅时（4 订阅×3 仓）可避免重复 fork 数十个 git 子进程，保障跨端推送稳定 <300ms；影响范围：MultiRepoWatcherRegistry.watchWorkspace / notifyWorkspace / disposeAll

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
    const customGetSummary = opts.getSummary; // 改动原因：区分单测自定义 getSummary 接缝与生产默认采集；业务背景：仅对生产默认 getWorkspaceSummary 启用同工作区在途合流，绝不干扰单测 inFlight 屏障；影响范围：refreshAndMaybePush
    const getSummary = customGetSummary // 若调用方注入自定义采集器则原样透传
      ? customGetSummary // 保留自定义接缝行为
      : (p: ProvisionerPaseoApi, wsId: string): Promise<WorkspaceSummary> => { // 生产默认路径按 workspaceId 合流并发摘要采集
          const existing = this.sharedSummaryFetches.get(wsId); // 查询是否已有新鲜的在途同工作区摘要任务
          if (existing) return existing; // 复用在途 Promise，避免多面板/多端重复 fork git
          const pending = getWorkspaceSummary(p, wsId).finally(() => { // 发起单次权威摘要采集并在完成后清理当前槽位
            if (this.sharedSummaryFetches.get(wsId) === pending) { // 仅当槽位仍指向本次任务时才删除，避免误清后续 notifyWorkspace 启动的新任务
              this.sharedSummaryFetches.delete(wsId); // 释放合流槽位
            } // 结束身份校验
          }); // 结束 finally 清理
          this.sharedSummaryFetches.set(wsId, pending); // 登记本次在途摘要 Promise
          return pending; // 返回共享 Promise
        }; // 结束生产合流采集包装

    let closed = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;
    let rerunPending = false;
    let urgentRerun = false; // 改动原因：记录在途期间是否收到加急通知；业务背景：inFlight 结束时绕过防抖定时器立即重跑（<300ms）；影响范围：triggerUrgentRefresh / refreshAndMaybePush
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

    const triggerUrgentRefresh = (): void => { // 改动原因：定义单订阅加急刷新入口（DEC-MRP2001-04）；业务背景：写操作后清空防抖定时器并走签名去重立即推送，在途时合并为单次 urgentRerun；影响范围：notifyWorkspace 与拓扑变更回调
      if (closed || context.signal.aborted) return; // 已关闭或已取消订阅直接忽略
      if (debounceTimer) { // 若存在待触发的防抖定时器则立即撤销
        clearTimeout(debounceTimer); // 取消防抖等待
        debounceTimer = null; // 复位定时器引用
      } // 结束防抖撤销
      if (inFlight) { // 当前已有刷新在途时置 urgentRerun，结束后跳过防抖直接重扫
        rerunPending = true; // 标记待重跑
        urgentRerun = true; // 标记走加急重跑路径
        return; // 合并多次在途通知为单次重扫
      } // 结束在途合并
      void refreshAndMaybePush(false); // 传 false 保持签名去重，避免连续加急通知造成重复推送
    }; // 结束 triggerUrgentRefresh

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
      const wsSessions = this.sessionsByWorkspace.get(workspaceId); // 改动原因：退订时同步从 sessionsByWorkspace 摘除回调；业务背景：保证退订后 notifyWorkspace 零残留零触发；影响范围：cleanup
      if (wsSessions) { // 若该工作区存在会话集合则执行清理
        wsSessions.delete(triggerUrgentRefresh); // 移除当前订阅的加急刷新回调
        if (wsSessions.size === 0) { // 集合为空时释放 Map 键防止内存泄漏
          this.sessionsByWorkspace.delete(workspaceId); // 删除空工作区映射
        } // 结束空集合检查
      } // 结束会话注销
    };

    this.activeStops.add(cleanup);
    let workspaceSessions = this.sessionsByWorkspace.get(workspaceId); // 改动原因：登记当前订阅到 workspace 维度的加急通知表；业务背景：使 notifyWorkspace 可精准广播至同工作区全部订阅端且跨工作区零串扰；影响范围：watchWorkspace
    if (!workspaceSessions) { // 首次订阅该工作区时创建集合
      workspaceSessions = new Set<() => void>(); // 初始化会话回调集合
      this.sessionsByWorkspace.set(workspaceId, workspaceSessions); // 写入注册表
    } // 结束集合初始化
    workspaceSessions.add(triggerUrgentRefresh); // 注册加急刷新回调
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
        const summary = await getSummary(paseo, workspaceId); // 改动原因：经可注入的 getSummary 采集摘要；业务背景：支持单测注入屏障同时生产默认走 getWorkspaceSummary；影响范围：refreshAndMaybePush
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
        if (!closed && !context.signal.aborted) { // 改动原因：区分加急重跑与常规防抖重跑；业务背景：inFlight 期间收到 notifyWorkspace 时立即绕过 350ms 防抖重扫（<300ms）且保持签名去重；影响范围：refreshAndMaybePush
          if (urgentRerun) { // 命中加急重跑标记
            urgentRerun = false; // 复位加急标记
            rerunPending = false; // 合并清空常规待重跑标记
            void refreshAndMaybePush(false); // 立即重扫且保持签名去重防止重复推送
          } else if (rerunPending) { // 仅普通文件事件待重跑时沿用防抖合并
            rerunPending = false; // 复位常规重跑标记
            scheduleRefresh(); // 走常规防抖调度
          } // 结束重跑分流
        } // 结束关闭态检查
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
        triggerUrgentRefresh(); // 改动原因：拓扑变更后统一走 triggerUrgentRefresh（03-tech-spec §4.7.3）；业务背景：消除普通在途分支阻塞，确保新拓扑即时推送；影响范围：subscribeWorkspaceTopologyChanged 回调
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

  /**
   * 改动原因：新增 `notifyWorkspace` 写后加急广播入口（DEC-MRP2001-04 / P1-04）。
   * 业务背景：服务端写操作成功后立即触发目标工作区全部活跃订阅绕过 350ms 防抖推送最新摘要与 `metaFingerprint`，不影响其他工作区。
   * 影响范围：index.server.ts (`gitActionRpc` / `batchCommitRpc` / `setBaseBranchRpc` / `setFileReviewedRpc`) 与 TC-MRP2001-16。
   */
  notifyWorkspace(workspaceId: string): void { // 导出工作区维度加急刷新广播方法
    this.sharedSummaryFetches.delete(workspaceId); // 改动原因：加急通知前立即作废旧合流槽位；业务背景：确保写后广播绝不复用写前已启动的旧快照，同时让本批全部空闲订阅共享同一次全新采集；影响范围：notifyWorkspace
    const sessions = this.sessionsByWorkspace.get(workspaceId); // 查找目标工作区的全部活跃订阅回调
    if (!sessions || sessions.size === 0) return; // 无订阅时零开销直接返回
    for (const trigger of [...sessions]) { // 拷贝快照后逐一触发，防止回调内退订修改集合
      trigger(); // 唤醒单订阅加急刷新
    } // 结束广播循环
  } // 结束 notifyWorkspace

  /** 在插件停止/重载时统一回收所有活跃 watcher 与定时器。 */
  disposeAll(): void {
    for (const stop of [...this.activeStops]) {
      stop();
    }
    this.activeStops.clear();
    this.sessionsByWorkspace.clear(); // 改动原因：重载/停机时兜底清空工作区会话映射；业务背景：保证插件销毁零引用残留；影响范围：disposeAll
    this.sharedSummaryFetches.clear(); // 改动原因：停机时清空合流 Promise 映射避免残余引用；业务背景：保障插件重载零内存泄漏；影响范围：disposeAll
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
