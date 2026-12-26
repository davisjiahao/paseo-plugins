import type { MultiRepoMeta, TopologyChangedEvent } from "../shared/schema"; // 改动原因：引入结构化 TopologyChangedEvent 类型；业务背景：CONTRACT-MRS001-06 扩展事件总线载荷；影响范围：server/multi-repo-index.ts
import { MultiRepoMetaSchema } from "../shared/schema";
import {
  persistWorkspaceMetaWithRollback,
  safeParsePersistedMultiRepoMeta,
  withWorkspaceLock,
} from "./workspace-meta-persistence";

export interface IndexListEntry {
  readonly id: string;
  readonly metadata?: Record<string, unknown> | null;
}

export interface IndexListWorkspaceHandle {
  refresh?(): Promise<{ metadata?: Record<string, unknown> | null } | null>;
  setMetadata?(patch: Record<string, unknown>): Promise<void>;
}

export interface IndexListPaseoLike {
  readonly workspaces: {
    list?(options?: {
      page?: { limit: number; cursor?: string };
    }): Promise<{
      entries: readonly IndexListEntry[];
      pageInfo?: { hasMore?: boolean; nextCursor?: string | null };
    }>;
    ref?(workspaceId: string): IndexListWorkspaceHandle;
  };
}

/**
 * Phase 2：纯函数将滞留于 `queued` / `creating` 状态的 pendingMembers 原子转为 `interrupted`（绝不自动续跑）。
 */
export function reconcileInterruptedPendingMembers(
  meta: MultiRepoMeta,
  nowIso: string = new Date().toISOString(),
): { changed: boolean; meta: MultiRepoMeta } {
  const pending = meta.pendingMembers;
  if (!pending || pending.length === 0) {
    return { changed: false, meta };
  }
  let changed = false;
  const nextPending = pending.map((member) => {
    if (member.state !== "queued" && member.state !== "creating") {
      return member;
    }
    changed = true;
    return {
      ...member,
      state: "interrupted" as const,
      failure: member.failure ?? {
        code: "PROCESS_INTERRUPTED",
        message: "创建过程因进程中断而中止，请手动重试或移除占位",
        at: nowIso,
      },
    };
  });
  if (!changed) {
    return { changed: false, meta };
  }
  return {
    changed: true,
    meta: MultiRepoMetaSchema.parse({
      ...meta,
      pendingMembers: nextPending,
    }),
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
  // 记录已归档清理过的工作区 ID：取消归档后仍可绕过 isWarmed 短路触发有界 refresh 自愈索引
  private readonly archivedIds = new Set<string>();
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
    this.archivedIds.delete(workspaceId);
  }

  delete(workspaceId: string): void {
    this.globalRevision += 1;
    this.mutatedAtRevision.set(workspaceId, this.globalRevision);
    this.entriesMap.delete(workspaceId);
  }

  /**
   * 归档清理后移除内存索引并登记归档标记，供取消归档时 `readMultiRepoMetaBounded` 识别并有界 refresh 自愈。
   */
  markArchived(workspaceId: string): void {
    this.globalRevision += 1;
    this.mutatedAtRevision.set(workspaceId, this.globalRevision);
    this.entriesMap.delete(workspaceId);
    this.archivedIds.add(workspaceId);
  }

  /**
   * 判断工作区是否曾在本进程内被归档移除，用于区分“未归档普通单仓”与“可能已取消归档的历史多仓”。
   */
  wasArchived(workspaceId: string): boolean {
    return this.archivedIds.has(workspaceId);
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
      this.archivedIds.delete(item.workspaceId);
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
            const parsed = safeParsePersistedMultiRepoMeta(entry.metadata);
            if (parsed.success) {
              collected.push({ workspaceId: entry.id, meta: parsed.data });
            }
          }
          if (!result.pageInfo?.hasMore || !result.pageInfo.nextCursor) {
            break;
          }
          cursor = result.pageInfo.nextCursor;
        }

        const publishItems: Array<{ workspaceId: string; meta: MultiRepoMeta }> = [];
        for (let i = 0; i < collected.length; i++) {
          const item = collected[i]!;
          const initialCheck = reconcileInterruptedPendingMembers(item.meta);
          if (!initialCheck.changed) {
            publishItems.push(item);
            continue;
          }
          if (typeof paseo.workspaces.ref !== "function") {
            // 缺少 ref 无法在锁内 strictRefresh，跳过该条旧快照以免污染内存索引
            continue;
          }
          try {
            let syncedMeta: MultiRepoMeta | null = null;
            await withWorkspaceLock(item.workspaceId, async () => {
              const handle = paseo.workspaces.ref!(item.workspaceId);
              if (typeof handle.refresh !== "function" || typeof handle.setMetadata !== "function") {
                throw new Error(
                  `工作区 (${item.workspaceId}) 句柄缺少 refresh/setMetadata，拒绝使用旧分页快照覆盖`,
                );
              }
              const refreshed = await handle.refresh();
              if (!refreshed) {
                throw new Error(`工作区 (${item.workspaceId}) strictRefresh 返回空，拒绝覆盖`);
              }
              const freshParsed = safeParsePersistedMultiRepoMeta(refreshed.metadata);
              if (!freshParsed.success) {
                throw new Error(`工作区 (${item.workspaceId}) strictRefresh 缺少合法 multiRepo 元数据`);
              }
              const freshMeta = freshParsed.data;
              const reconciled = reconcileInterruptedPendingMembers(freshMeta);
              if (!reconciled.changed) {
                syncedMeta = freshMeta;
                return;
              }
              await persistWorkspaceMetaWithRollback(
                { setMetadata: handle.setMetadata.bind(handle) },
                freshMeta,
                reconciled.meta,
                "warmupInBackground(reconcileInterrupted)",
              );
              syncedMeta = reconciled.meta;
            });
            if (syncedMeta) {
              if ((this.mutatedAtRevision.get(item.workspaceId) ?? 0) > scanStartRevision) {
                this.set(item.workspaceId, syncedMeta);
              } else {
                publishItems.push({ workspaceId: item.workspaceId, meta: syncedMeta });
              }
            }
          } catch (err) {
            console.warn(`[paseo-multi-repo] 启动标记中断 pendingMembers 失败 (${item.workspaceId}):`, err);
            // 锁内 strictRefresh 或补偿双写失败时严禁将旧分页快照加入 replaceFromScan 发布集
          }
        }

        this.replaceFromScan(publishItems, scanStartRevision);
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
    this.archivedIds.clear();
    this.warmed = false;
    this.warmupPromise = null;
  }
}

export const defaultMultiRepoIndex = new MultiRepoIndex();

type TopologyListener = (workspaceId: string, event: TopologyChangedEvent) => void; // 改动原因：扩展监听器签名附带完整结构化事件同时保持第一参数为 workspaceId 兼容既有 git-watcher；业务背景：CONTRACT-MRS001-06；影响范围：server/multi-repo-index.ts
const topologyListeners = new Set<TopologyListener>();

/**
 * 服务端进程内拓扑变更事件总线（S5 + CONTRACT-MRS001-06）：
 * 在 `createMultiRepoWorkspace`、`attachRepo`、`detachRepo`、`cleanupArchivedMultiRepo` 及单仓升级成功后触发，
 * 广播结构化 `TopologyChangedEvent`（`workspaceId`、`action`、`repoCount`、`updatedAt`），
 * 供 `MultiRepoWatcherRegistry` 与 `watchTopologySubscription` 消费。
 */
export function emitWorkspaceTopologyChanged(event: TopologyChangedEvent): void { // 改动原因：接收并广播结构化 TopologyChangedEvent；业务背景：支撑 T2 watch_topology 与 TC-MRS001-13；影响范围：server/multi-repo-index.ts、server/provisioner.ts
  for (const listener of [...topologyListeners]) { // 快照遍历防止回调中退订修改 Set
    try { // 单监听器异常不阻断其他订阅者
      listener(event.workspaceId, event); // 首参兼容既有 workspaceId 消费方，次参传递完整结构化事件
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

/**
 * 改动原因：提供直接按结构化 TopologyChangedEvent 消费的便捷订阅入口（CONTRACT-MRS001-06）。
 * 业务背景：供 T2 `watchTopologySubscription` 与测试直接消费结构化载荷并在退订时彻底清理底层 listener。
 * 影响范围：server/multi-repo-index.ts、tests/git-engine-watcher.test.ts、tests/provisioner.test.ts。
 */
export function subscribeWorkspaceTopologyEvents( // 订阅完整结构化拓扑变更事件
  listener: (event: TopologyChangedEvent) => void, // 仅接收结构化事件载荷的回调
): () => void { // 返回幂等退订清理函数
  const wrapped: TopologyListener = (_workspaceId, event) => { // 包装为底层总线监听器
    listener(event); // 转发完整结构化事件
  }; // 结束包装函数
  topologyListeners.add(wrapped); // 注册到统一监听器集合
  return () => { // 退订时即时从 Set 中移除防止内存泄漏
    topologyListeners.delete(wrapped); // 彻底清理 listener
  }; // 结束退订函数
} // 结束 subscribeWorkspaceTopologyEvents
