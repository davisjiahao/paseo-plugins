import type { MultiRepoMeta } from "../shared/schema";
import { MultiRepoMetaSchema } from "../shared/schema";

export interface IndexListEntry {
  readonly id: string;
  readonly metadata?: Record<string, unknown> | null;
}

export interface IndexListPaseoLike {
  readonly workspaces: {
    list?(options?: {
      page?: { limit: number; cursor?: string };
    }): Promise<{
      entries: readonly IndexListEntry[];
      pageInfo?: { hasMore?: boolean; nextCursor?: string | null };
    }>;
  };
}

/**
 * 服务端进程内多仓工作区内存索引（S8）：
 * - 为 `agent.open.before` 提供 O(1) (<1ms) 的工作区元数据查询，避免普通单仓或已就绪多仓走 RPC `refresh()`；
 * - 跟踪预热期间的并发写入序号，防止后台异步预热用旧快照覆盖刚创建的/修改的条目。
 */
export class MultiRepoIndex {
  private readonly entriesMap = new Map<string, MultiRepoMeta>();
  // S8: 单调递增全局变更版本号与按 workspaceId 归档的最后变更版本，防止预热扫描旧页覆盖运行期新增/修改的拓扑
  private globalRevision = 0;
  private lastClearedRevision = 0;
  private readonly mutatedAtRevision = new Map<string, number>();
  private warmed = false;
  private warmupPromise: Promise<void> | null = null;

  get(workspaceId: string): MultiRepoMeta | undefined {
    return this.entriesMap.get(workspaceId);
  }

  has(workspaceId: string): boolean {
    return this.entriesMap.has(workspaceId);
  }

  get isWarmed(): boolean {
    return this.warmed;
  }

  get size(): number {
    return this.entriesMap.size;
  }

  get currentRevision(): number {
    return this.globalRevision;
  }

  set(workspaceId: string, meta: MultiRepoMeta): void {
    this.globalRevision += 1;
    this.mutatedAtRevision.set(workspaceId, this.globalRevision);
    this.entriesMap.set(workspaceId, meta);
  }

  delete(workspaceId: string): void {
    this.globalRevision += 1;
    this.mutatedAtRevision.set(workspaceId, this.globalRevision);
    this.entriesMap.delete(workspaceId);
  }

  /**
   * 使用全量列表结果同步索引（仅当该工作区最后变更版本 <= scanStartRevision 时才写入，避免旧分页覆盖运行期新拓扑）。
   */
  replaceFromScan(
    items: ReadonlyArray<{ workspaceId: string; meta: MultiRepoMeta }>,
    scanStartRevision?: number,
  ): void {
    if (scanStartRevision !== undefined && this.lastClearedRevision > scanStartRevision) {
      return;
    }

    const incomingIds = new Set<string>();
    for (const item of items) {
      incomingIds.add(item.workspaceId);
      if (
        scanStartRevision !== undefined &&
        (this.mutatedAtRevision.get(item.workspaceId) ?? 0) > scanStartRevision
      ) {
        continue;
      }
      this.entriesMap.set(item.workspaceId, item.meta);
    }

    for (const existingId of [...this.entriesMap.keys()]) {
      if (incomingIds.has(existingId)) continue;
      if (
        scanStartRevision !== undefined &&
        (this.mutatedAtRevision.get(existingId) ?? 0) > scanStartRevision
      ) {
        continue;
      }
      this.entriesMap.delete(existingId);
    }
    this.warmed = true;
  }

  /**
   * 后台非阻塞异步预热一次，并发调用共享同一个 in-flight Promise。
   */
  warmupInBackground(paseo: IndexListPaseoLike): Promise<void> {
    if (this.warmed) return Promise.resolve();
    if (this.warmupPromise) return this.warmupPromise;
    if (typeof paseo.workspaces.list !== "function") {
      return Promise.resolve();
    }

    // S8: 必须在首个分页请求发出前快照全局变更版本号，确保扫描期间任何新写入都能压过旧页
    const scanStartRevision = this.globalRevision;
    this.warmupPromise = (async () => {
      try {
        const collected: Array<{ workspaceId: string; meta: MultiRepoMeta }> = [];
        const seenIds = new Set<string>();
        let cursor: string | undefined;

        for (let page = 0; page < 50; page++) {
          const result = await paseo.workspaces.list!(
            cursor ? { page: { limit: 100, cursor } } : undefined,
          );
          for (const entry of result.entries) {
            if (seenIds.has(entry.id)) continue;
            seenIds.add(entry.id);
            const parsed = MultiRepoMetaSchema.safeParse(entry.metadata?.multiRepo);
            if (parsed.success) {
              collected.push({ workspaceId: entry.id, meta: parsed.data });
            }
          }
          if (!result.pageInfo?.hasMore || !result.pageInfo.nextCursor) {
            break;
          }
          cursor = result.pageInfo.nextCursor;
        }

        this.replaceFromScan(collected, scanStartRevision);
      } catch {
        // 预热失败不阻断正常请求，后续仍可通过有界单次查询与全量列表自愈
      } finally {
        this.warmupPromise = null;
      }
    })();

    return this.warmupPromise;
  }

  clear(): void {
    this.globalRevision += 1;
    this.lastClearedRevision = this.globalRevision;
    this.entriesMap.clear();
    this.mutatedAtRevision.clear();
    this.warmed = false;
    this.warmupPromise = null;
  }
}

export const defaultMultiRepoIndex = new MultiRepoIndex();

type TopologyListener = (workspaceId: string) => void;
const topologyListeners = new Set<TopologyListener>();

/**
 * 服务端进程内拓扑变更事件总线（S5）：
 * 在 `createMultiRepoWorkspace`、`attachRepo`、`detachRepo`、`cleanupArchivedMultiRepo` 成功后触发，
 * 通知运行中的 `MultiRepoWatcherRegistry` 动态增删子仓 watcher 并推送最新摘要。
 */
export function emitWorkspaceTopologyChanged(workspaceId: string): void {
  for (const listener of [...topologyListeners]) {
    try {
      listener(workspaceId);
    } catch (err) {
      console.warn("[paseo-multi-repo] 拓扑变更监听器执行失败:", err);
    }
  }
}

export function subscribeWorkspaceTopologyChanged(listener: TopologyListener): () => void {
  topologyListeners.add(listener);
  return () => {
    topologyListeners.delete(listener);
  };
}
