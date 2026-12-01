import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import type { PluginClientContext, PluginPaseoApi } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
// 原因：引入新增的只读子 Agent Token 查询 RPC 契约供客户端兜底回填；业务背景：跨刷新/重启后恢复归档派发卡 Token；影响范围：client/agent-store.ts。
import { getSubagentUsageRpc } from "../shared/rpc";
import {
  areTokenUsagesEqual,
  elapsedText,
  extractValidTokenUsage,
  formatContextTokens,
  formatProviderModel,
  getSubagentDisplayTitle,
  getSubagentElapsedText,
  getSubagentStatusMeta,
  getSubagentThinkingOption,
  getSubagentTokenDetails,
  getUsedContextTokens,
  // 原因：引入统一快照单调新鲜度判定函数，拦截乱序旧快照覆盖展示快照、用量与计时状态机；业务背景：修复 CR P1-1；影响范围：client/agent-store.ts。
  isStaleAgentSnapshot,
  mergeTokenUsage,
  // 原因：引入回合计时纯函数与类型供 store 按 agentId 跟踪并冻结单轮耗时；业务背景：主会话顶栏展示本轮耗时；影响范围：client/agent-store.ts。
  updateAgentTurnTiming,
  type AgentTurnTimingRecord,
  type PersistedTokenUsage,
  type SubagentSnapshotLike,
  type SubagentStatusMeta,
  type SubagentUsageLike,
} from "../shared/subagents";
import type { SubagentResultData, SubagentTaskData } from "../shared/timeline";

type ListenerFn = () => void;

// 原因：定义客户端读取服务端持久化 Token 用量的异步函数签名；业务背景：便于运行时注入 client.rpc 及单测注入 mock fetcher；影响范围：TrackedAgentStore 与 useTrackedSubagent。
export type PersistedUsageFetcher = (
  childAgentId: string,
) => Promise<SubagentUsageLike | null | undefined>;

// 原因：限定内存 Token 缓存与去重集合最大条目数（默认 2000 条）防止长时间运行内存无界增长；业务背景：满足 LRU/FIFO 有界缓存约束；影响范围：createTrackedAgentStore。
export const DEFAULT_MAX_LAST_KNOWN_USAGE_ENTRIES = 2000;

export interface TrackedAgentStoreOptions {
  readonly maxLastKnownUsageEntries?: number;
}

// 原因：区分内存 Token 缓存写入来源与单调代次参数，防止历史完成卡或迟到异步回填覆盖较新实时用量；业务背景：修复 P1-2 用量倒退竞态；影响范围：TrackedAgentStore 与 timeline-cards。
export type TrackedUsageSource = "live" | "result-card" | "rpc" | "ref";

export interface RecordUsageOptions {
  readonly source?: TrackedUsageSource;
  readonly finishedAt?: string | number | null;
  readonly expectedVersion?: number;
}

interface StoredUsageEntry {
  readonly usage: PersistedTokenUsage;
  readonly source: TrackedUsageSource;
  readonly finishedAtMs: number;
}

// 原因：将完成卡 finishedAt 规范化为非负毫秒时间戳，缺失或非法值记 0；业务背景：用于按完成时间排序历史完成卡回填；影响范围：createTrackedAgentStore。
function parseFinishedAtMs(finishedAt: string | number | null | undefined): number {
  if (typeof finishedAt === "number") {
    return Number.isFinite(finishedAt) && finishedAt > 0 ? Math.floor(finishedAt) : 0;
  }
  if (typeof finishedAt === "string") {
    const parsed = Date.parse(finishedAt);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

export interface TrackedAgentStore {
  get(agentId: string): SubagentSnapshotLike | null;
  // 原因：暴露按 agentId 查询最后已知 Token 用量缓存接口；业务背景：归档移除活跃快照后保留并读取最后用量；影响范围：TrackedAgentStore。
  getLastKnownUsage(agentId: string): PersistedTokenUsage | null;
  // 原因：暴露按 agentId 查询活跃/末轮回合计时记录接口；业务背景：供主会话顶栏展示冻结的末轮耗时与实时本轮耗时；影响范围：TrackedAgentStore。
  getTurnTiming(agentId: string): AgentTurnTimingRecord | null;
  // 原因：暴露按 agentId 读取用量单调版本号，供异步 ref.refresh 返回前校验期间是否已有更新；业务背景：防止迟到 refresh 快照覆盖更新的实时用量；影响范围：TrackedAgentStore 与 useTrackedSubagent。
  getUsageVersion(agentId: string): number;
  // 原因：允许可选传入 nowMs 以便单测确定性推进回合计时；业务背景：向后兼容原有 upsert(agent) 调用；影响范围：TrackedAgentStore。
  upsert(agent: SubagentSnapshotLike, nowMs?: number): void;
  // 原因：允许完成卡、ref 或只读 RPC 携带来源/时间/期望代次写入有效 Token 用量并通知订阅者重渲染；业务背景：实现防倒退回填与实时优先保护；影响范围：TrackedAgentStore。
  recordUsage(
    agentId: string,
    usage: SubagentUsageLike | null | undefined,
    options?: RecordUsageOptions,
  ): boolean;
  // 原因：按 childAgentId 去重执行一次只读 RPC 兜底拉取并静默容错；业务背景：跨刷新/虚拟列表下恢复持久化 Token 且防止重试风暴；影响范围：TrackedAgentStore。
  fetchPersistedUsageOnce(
    agentId: string,
    fetcher: PersistedUsageFetcher,
  ): Promise<PersistedTokenUsage | null>;
  // 原因：暴露按 agentId 增减活跃主会话保护引用计数的接口，防止无关 Agent LRU 驱逐当前打开主会话的计时与用量；业务背景：修复 CR P1-3；影响范围：TrackedAgentStore 与 index.client.tsx。
  pinAgent(agentId: string): void;
  // 原因：暴露按 agentId 释放活跃主会话保护引用计数的接口，卸载或切换面板时归还容量回收权；业务背景：修复 CR P1-3；影响范围：TrackedAgentStore 与 index.client.tsx。
  unpinAgent(agentId: string): void;
  remove(agentId: string): void;
  clear(): void;
  subscribe(agentId: string, listener: ListenerFn): () => void;
}

// 原因：裁剪超出容量上限的 Map 中最旧的非受保护条目；业务背景：支持在 LRU 写入及解除 pin 保护后回收普通会话条目同时绝不驱逐当前打开主会话；影响范围：createTrackedAgentStore。
function pruneBoundedLruMap<V>(
  map: Map<string, V>,
  maxEntries: number,
  protectedKeys?: ReadonlyMap<string, number>,
): void {
  // 原因：仅在条目数超过上限时按插入/访问顺序扫描并淘汰最早的非受保护键；业务背景：保证内存有界且保护受 pin 主会话；影响范围：pruneBoundedLruMap。
  while (map.size > maxEntries) {
    let evictedKey: string | undefined;
    // 原因：跳过引用计数大于 0 的受保护主会话键，定位第一个可淘汰的普通键；业务背景：修复 CR P1-3 当前打开主会话被无关 Agent 写入驱逐；影响范围：pruneBoundedLruMap。
    for (const candidateKey of map.keys()) {
      if (!protectedKeys || (protectedKeys.get(candidateKey) ?? 0) <= 0) {
        evictedKey = candidateKey;
        break;
      }
    }
    // 原因：若全部条目均处于活跃保护态则停止淘汰避免死循环；业务背景：多面板同时挂载边界保护；影响范围：pruneBoundedLruMap。
    if (evictedKey === undefined) break;
    map.delete(evictedKey);
  }
}

// 原因：封装支持受保护键豁免的有上限 Map LRU 写入辅助函数（写入移至队尾，超上限仅删除最旧非受保护键）；业务背景：控制 lastKnownUsageByAgentId 与 turnTimingByAgentId 内存边界且修复 CR P1-3；影响范围：createTrackedAgentStore。
function setBoundedLruMap<V>(
  map: Map<string, V>,
  key: string,
  value: V,
  maxEntries: number,
  protectedKeys?: ReadonlyMap<string, number>,
): void {
  // 原因：已有键先删后插以刷新其在 Map 中的 LRU 队尾位置；业务背景：标准 LRU 排序；影响范围：setBoundedLruMap。
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  // 原因：写入后立即按受保护集合裁剪超额普通条目；业务背景：保证容量上限与当前打开主会话保护并存；影响范围：setBoundedLruMap。
  pruneBoundedLruMap(map, maxEntries, protectedKeys);
}

// 原因：封装有上限的 Set FIFO 写入辅助函数；业务背景：防止持久化 RPC 去重集合无界增长；影响范围：createTrackedAgentStore。
function addBoundedFifoSet(set: Set<string>, key: string, maxEntries: number): void {
  if (set.has(key)) return;
  set.add(key);
  while (set.size > maxEntries) {
    const oldestKey = set.keys().next().value;
    if (oldestKey === undefined) break;
    set.delete(oldestKey);
  }
}

/**
 * 创建按 agentId 隔离订阅的实时 Agent 完整快照存储，
 * 供客户端入口写入 `agents.list`/`agents.subscribe` 的完整快照（含思考强度与 lastUsage），
 * 并维护有界 `lastKnownUsageByAgentId` 缓存，在子 Agent 归档移除活跃快照后继续保留最后已知 Token 用量。
 */
export function createTrackedAgentStore(options?: TrackedAgentStoreOptions): TrackedAgentStore {
  const maxUsageEntries = Math.max(
    1,
    Math.floor(options?.maxLastKnownUsageEntries ?? DEFAULT_MAX_LAST_KNOWN_USAGE_ENTRIES),
  );
  const agentsById = new Map<string, SubagentSnapshotLike>();
  // 原因：独立维护有上限的最后已知 Token 用量条目（含来源与 finishedAtMs），使 remove() 仅清理活跃态且防旧回填覆盖；业务背景：修复归档空白与回填倒退；影响范围：createTrackedAgentStore。
  const lastKnownUsageByAgentId = new Map<string, StoredUsageEntry>();
  // 原因：按 agentId 维护有界回合计时记录，追踪活跃回合起点并在转空闲时锁定结束时间；业务背景：多轮主会话精确展示本轮耗时并防止内存无界增长；影响范围：createTrackedAgentStore。
  const turnTimingByAgentId = new Map<string, AgentTurnTimingRecord>();
  // 原因：维护当前已挂载打开主会话的引用计数表，供 LRU 淘汰时豁免当前活跃会话并在多面板切走时防误解除；业务背景：修复 CR P1-3 无关 Agent 写入驱逐当前打开主会话计时与用量；影响范围：createTrackedAgentStore。
  const pinnedAgentRefCounts = new Map<string, number>();
  // 原因：维护每个 agentId 的单调代次版本号及全局 clear 纪元，用于校验异步 RPC/ref.refresh 期间是否已有新写入；业务背景：防止迟到回包覆盖实时用量；影响范围：createTrackedAgentStore。
  const usageVersionByAgentId = new Map<string, number>();
  let globalUsageSeq = 0;
  let storeEpoch = 0;
  // 原因：记录已发起过只读持久化 RPC 查询的 agentId，失败或未命中后不重试风暴；业务背景：跨刷新兜底查询防抖与去重；影响范围：fetchPersistedUsageOnce。
  const persistedUsageRequestedIds = new Set<string>();
  // 原因：合并同一 agentId 并发发起的只读 RPC 在途 Promise；业务背景：避免多个卡片同时挂载重复请求；影响范围：fetchPersistedUsageOnce。
  const persistedUsageInflightById = new Map<string, Promise<PersistedTokenUsage | null>>();
  const listenersById = new Map<string, Set<ListenerFn>>();

  function notify(agentId: string): void {
    const listeners = listenersById.get(agentId);
    if (!listeners) return;
    for (const listener of Array.from(listeners)) {
      listener();
    }
  }

  // 原因：统一递增并记录 agentId 的单调代次版本号，并传入受保护集合避免当前主会话版本号被无关写入挤出；业务背景：确保每次有效写入都能被在途异步请求感知；影响范围：mergeAndStoreUsage。
  function bumpUsageVersion(agentId: string): void {
    globalUsageSeq += 1;
    setBoundedLruMap(
      usageVersionByAgentId,
      agentId,
      globalUsageSeq,
      maxUsageEntries,
      pinnedAgentRefCounts,
    );
  }

  // 原因：按来源优先级与 finishedAt/usageVersion 校验并合并有效 Token 用量；业务背景：保证实时 live 优先、历史完成卡按时间单调更新且迟到异步回填不覆盖新值；影响范围：upsert/recordUsage/fetchPersistedUsageOnce。
  function mergeAndStoreUsage(
    agentId: string,
    usage: SubagentUsageLike | null | undefined,
    options?: RecordUsageOptions,
  ): boolean {
    const validNext = extractValidTokenUsage(usage);
    if (!validNext) return false;

    const source: TrackedUsageSource = options?.source ?? "result-card";
    const currentVersion = usageVersionByAgentId.get(agentId) ?? 0;
    // 原因：当异步调用方声明 expectedVersion 且期间代次已推进时丢弃过期写入；业务背景：阻断迟到 ref.refresh 覆盖；影响范围：mergeAndStoreUsage。
    if (options?.expectedVersion !== undefined && currentVersion !== options.expectedVersion) {
      return false;
    }

    const prev = lastKnownUsageByAgentId.get(agentId) ?? null;

    if (source === "result-card") {
      // 原因：本会话已有实时 live 或服务端持久化 rpc 用量时，历史完成卡严禁覆盖；业务背景：防止虚拟列表重挂旧完成卡导致派发卡倒退；影响范围：mergeAndStoreUsage。
      if (prev && (prev.source === "live" || prev.source === "rpc")) {
        return false;
      }
      const nextFinishedAtMs = parseFinishedAtMs(options?.finishedAt);
      // 原因：防御性按 finishedAtMs 校验完成卡回填（不限 prev.source），严禁更早完成卡覆盖较新时间戳记录；业务背景：修复 P1-2 旧完成卡越权覆盖缓存边界；影响范围：mergeAndStoreUsage。
      if (prev && prev.finishedAtMs > nextFinishedAtMs) {
        return false;
      }
      const merged = mergeTokenUsage(prev?.usage, validNext);
      if (!merged) return false;
      const changed = !areTokenUsagesEqual(prev?.usage ?? null, merged);
      const nextFinishedAt = Math.max(prev?.finishedAtMs ?? 0, nextFinishedAtMs);
      setBoundedLruMap(
        lastKnownUsageByAgentId,
        agentId,
        { usage: merged, source: "result-card", finishedAtMs: nextFinishedAt },
        maxUsageEntries,
        pinnedAgentRefCounts,
      );
      if (changed || !prev || nextFinishedAt > prev.finishedAtMs) {
        bumpUsageVersion(agentId);
      }
      return changed;
    }

    if (source === "rpc") {
      // 原因：只读 RPC 仅用于空缓存兜底，已有任何缓存时绝不覆写；业务背景：双重防御迟到 RPC 回包；影响范围：mergeAndStoreUsage。
      if (prev) return false;
      setBoundedLruMap(
        lastKnownUsageByAgentId,
        agentId,
        { usage: validNext, source: "rpc", finishedAtMs: 0 },
        maxUsageEntries,
        pinnedAgentRefCounts,
      );
      bumpUsageVersion(agentId);
      return true;
    }

    if (source === "ref") {
      // 原因：ref 仅作为冷启动/归档空缓存兜底源，已有任何缓存（live/rpc/result-card/ref）时严禁覆盖或改写 prev.source；业务背景：修复 P1-2 ref 回填降级 result-card 来源导致旧完成卡绕过 finishedAt 校验；影响范围：mergeAndStoreUsage。
      if (prev) return false;
      // 原因：仅在空缓存时写入 ref 兜底用量并递增单调代次；业务背景：冷启动或归档直读场景下补全最后已知 Token；影响范围：mergeAndStoreUsage。
      setBoundedLruMap(
        lastKnownUsageByAgentId,
        agentId,
        { usage: validNext, source: "ref", finishedAtMs: 0 },
        maxUsageEntries,
        pinnedAgentRefCounts,
      );
      bumpUsageVersion(agentId);
      return true;
    }

    // 原因：实时 live 更新始终合并并升级来源为 live 同时递增代次；业务背景：确立实时流最高优先级，锁定防止后续历史回填覆盖；影响范围：mergeAndStoreUsage。
    const merged = mergeTokenUsage(prev?.usage, validNext);
    if (!merged) return false;
    const changed = !areTokenUsagesEqual(prev?.usage ?? null, merged);
    setBoundedLruMap(
      lastKnownUsageByAgentId,
      agentId,
      { usage: merged, source: "live", finishedAtMs: prev?.finishedAtMs ?? 0 },
      maxUsageEntries,
      pinnedAgentRefCounts,
    );
    bumpUsageVersion(agentId);
    return changed;
  }

  return {
    get(agentId: string): SubagentSnapshotLike | null {
      const id = agentId.trim();
      return id ? (agentsById.get(id) ?? null) : null;
    },
    getLastKnownUsage(agentId: string): PersistedTokenUsage | null {
      const id = agentId.trim();
      return id ? (lastKnownUsageByAgentId.get(id)?.usage ?? null) : null;
    },
    getTurnTiming(agentId: string): AgentTurnTimingRecord | null {
      const id = agentId.trim();
      return id ? (turnTimingByAgentId.get(id) ?? null) : null;
    },
    getUsageVersion(agentId: string): number {
      const id = agentId.trim();
      return id ? (usageVersionByAgentId.get(id) ?? 0) : 0;
    },
    upsert(agent: SubagentSnapshotLike, nowMs?: number): void {
      const id = agent.id.trim();
      if (!id) return;
      // 原因：写入边界同时读取当前已接收的最新快照与回合计时记录并透传给统一新鲜度校验，确保展示快照、Token 用量与回合计时服从同一高水位及有效回合裁决，杜绝组合边界脑裂；业务背景：修复 CR P1-1 及定向复核组合边界 1/2；影响范围：TrackedAgentStore.upsert。
      const prevAgent = agentsById.get(id) ?? null;
      const prevTurnTiming = turnTimingByAgentId.get(id) ?? null;
      if (isStaleAgentSnapshot(prevAgent, agent, prevTurnTiming)) {
        return;
      }
      agentsById.set(id, agent);
      // 原因：随活跃快照同步推进或冻结该 agentId 的回合计时记录，并传入 pinnedAgentRefCounts 豁免当前已打开主会话免被无关写入驱逐；业务背景：修复 CR P1-3 并支撑主会话本轮耗时展示；影响范围：upsert。
      const nextTiming = updateAgentTurnTiming(prevTurnTiming, agent, nowMs);
      if (nextTiming) {
        setBoundedLruMap(
          turnTimingByAgentId,
          id,
          nextTiming,
          maxUsageEntries,
          pinnedAgentRefCounts,
        );
      } else {
        turnTimingByAgentId.delete(id);
      }
      // 原因：在活跃快照更新时以 live 来源同步刷新有界 Token 缓存并递增代次；业务背景：确保实时用量受保护且归档前已落内存缓存；影响范围：upsert。
      mergeAndStoreUsage(id, agent.lastUsage, { source: "live" });
      notify(id);
    },
    recordUsage(
      agentId: string,
      usage: SubagentUsageLike | null | undefined,
      options?: RecordUsageOptions,
    ): boolean {
      const id = agentId.trim();
      if (!id) return false;
      const changed = mergeAndStoreUsage(id, usage, options);
      // 原因：仅当缓存发生实质更新时通知订阅者重渲染，避免完成卡 useEffect 重复刷屏；业务背景：SubagentResultCard 联动回填；影响范围：recordUsage。
      if (changed) {
        notify(id);
      }
      return changed;
    },
    async fetchPersistedUsageOnce(
      agentId: string,
      fetcher: PersistedUsageFetcher,
    ): Promise<PersistedTokenUsage | null> {
      const id = agentId.trim();
      if (!id) return null;
      // 原因：内存缓存已有有效用量时直接命中返回，零额外 RPC 开销；业务背景：避免无谓网络往返；影响范围：fetchPersistedUsageOnce。
      const cached = lastKnownUsageByAgentId.get(id);
      if (cached) return cached.usage;
      // 原因：若同 agentId 已有在途请求则直接复用 Promise；业务背景：防止并发重复请求；影响范围：fetchPersistedUsageOnce。
      const inflight = persistedUsageInflightById.get(id);
      if (inflight) return inflight;
      // 原因：已查询过且未命中/失败的 agentId 不再重复请求，避免重试风暴；业务背景：只读 RPC 兜底限流；影响范围：fetchPersistedUsageOnce。
      if (persistedUsageRequestedIds.has(id)) return null;

      // 原因：发起异步 RPC 前快照当前代次与纪元，返回后仅在缓存仍为空且代次未变化时写入；业务背景：阻止迟到 RPC 回包覆盖期间到达的实时 upsert；影响范围：fetchPersistedUsageOnce。
      const versionBeforeFetch = usageVersionByAgentId.get(id) ?? 0;
      const epochBeforeFetch = storeEpoch;
      addBoundedFifoSet(persistedUsageRequestedIds, id, maxUsageEntries);
      const task = (async (): Promise<PersistedTokenUsage | null> => {
        try {
          const fetched = await fetcher(id);
          const currentVersion = usageVersionByAgentId.get(id) ?? 0;
          if (
            epochBeforeFetch !== storeEpoch ||
            lastKnownUsageByAgentId.has(id) ||
            currentVersion !== versionBeforeFetch
          ) {
            return lastKnownUsageByAgentId.get(id)?.usage ?? null;
          }
          if (mergeAndStoreUsage(id, fetched, { source: "rpc" })) {
            notify(id);
          }
          return lastKnownUsageByAgentId.get(id)?.usage ?? null;
        } catch {
          // 原因：RPC 异常静默降级不抛错，不影响卡片基础渲染；业务背景：容错降级要求；影响范围：fetchPersistedUsageOnce。
          return null;
        } finally {
          if (epochBeforeFetch === storeEpoch) {
            persistedUsageInflightById.delete(id);
          }
        }
      })();
      persistedUsageInflightById.set(id, task);
      return task;
    },
    pinAgent(agentId: string): void {
      // 原因：去除空白并校验有效 agentId；业务背景：防御空字符串进入保护集合；影响范围：pinAgent。
      const id = agentId.trim();
      if (!id) return;
      // 原因：对同一主会话采用引用计数累加，确保多面板同时挂载时切走其一不误解除保护；业务背景：修复 CR P1-3 多面板主会话保护；影响范围：pinAgent。
      pinnedAgentRefCounts.set(id, (pinnedAgentRefCounts.get(id) ?? 0) + 1);
    },
    unpinAgent(agentId: string): void {
      // 原因：去除空白并校验有效 agentId；业务背景：防御空字符串；影响范围：unpinAgent。
      const id = agentId.trim();
      if (!id) return;
      const currentCount = pinnedAgentRefCounts.get(id) ?? 0;
      if (currentCount <= 1) {
        // 原因：引用计数归零时移除保护标记并立即按容量上限回收可能暂存的超额条目；业务背景：保证面板卸载后普通内存可正常回收；影响范围：unpinAgent。
        pinnedAgentRefCounts.delete(id);
        pruneBoundedLruMap(turnTimingByAgentId, maxUsageEntries, pinnedAgentRefCounts);
        pruneBoundedLruMap(lastKnownUsageByAgentId, maxUsageEntries, pinnedAgentRefCounts);
        pruneBoundedLruMap(usageVersionByAgentId, maxUsageEntries, pinnedAgentRefCounts);
      } else {
        // 原因：仍有其他面板挂载同一主会话时仅递减引用计数并维持保护；业务背景：多面板并发挂载安全；影响范围：unpinAgent。
        pinnedAgentRefCounts.set(id, currentCount - 1);
      }
    },
    remove(agentId: string): void {
      const id = agentId.trim();
      if (!id) return;
      // 原因：移除会话时同步清理回合计时状态避免内存泄漏；业务背景：仅活跃/未移除会话需要内存回合计时；影响范围：remove。
      const removedTiming = turnTimingByAgentId.delete(id);
      // 原因：仅删除活跃快照以让状态徽标准确切换为“已结束/已归档”，同时保留 lastKnownUsageByAgentId 供派发卡回退展示；业务背景：修复归档瞬间 Token 消失；影响范围：remove。
      if (agentsById.delete(id) || removedTiming) {
        notify(id);
      }
    },
    clear(): void {
      const affectedIds = new Set<string>([
        ...agentsById.keys(),
        ...lastKnownUsageByAgentId.keys(),
        ...turnTimingByAgentId.keys(),
      ]);
      if (
        affectedIds.size === 0 &&
        persistedUsageRequestedIds.size === 0 &&
        usageVersionByAgentId.size === 0 &&
        pinnedAgentRefCounts.size === 0
      ) {
        return;
      }
      // 原因：清空状态时递增纪元并清理代次、保护计数与回合计时映射，使清空前在途异步请求自动作废且无状态残留；业务背景：防止跨生命周期迟到回包与旧 pin 计数污染新会话；影响范围：clear。
      storeEpoch += 1;
      agentsById.clear();
      lastKnownUsageByAgentId.clear();
      turnTimingByAgentId.clear();
      usageVersionByAgentId.clear();
      pinnedAgentRefCounts.clear();
      persistedUsageRequestedIds.clear();
      persistedUsageInflightById.clear();
      for (const id of affectedIds) {
        notify(id);
      }
    },
    subscribe(agentId: string, listener: ListenerFn): () => void {
      const id = agentId.trim();
      if (!id) {
        return function noopUnsubscribe() {};
      }
      let listeners = listenersById.get(id);
      if (!listeners) {
        listeners = new Set<ListenerFn>();
        listenersById.set(id, listeners);
      }
      listeners.add(listener);
      return function unsubscribe() {
        const current = listenersById.get(id);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) {
          listenersById.delete(id);
        }
      };
    },
  };
}

export const trackedAgentStore = createTrackedAgentStore();

export function upsertTrackedAgent(agent: SubagentSnapshotLike): void {
  trackedAgentStore.upsert(agent);
}

export function removeTrackedAgent(agentId: string): void {
  trackedAgentStore.remove(agentId);
}

export function clearTrackedAgents(): void {
  trackedAgentStore.clear();
}

export function getTrackedAgent(agentId: string): SubagentSnapshotLike | null {
  return trackedAgentStore.get(agentId);
}

// 原因：导出默认单例 store 的 Token 缓存写入与读取封装（支持传入来源与完成时间）；业务背景：供 SubagentResultCard 与 SubagentTaskCard 直接调用；影响范围：client/timeline-cards.tsx。
export function recordTrackedAgentUsage(
  agentId: string,
  usage: SubagentUsageLike | null | undefined,
  options?: RecordUsageOptions,
): boolean {
  return trackedAgentStore.recordUsage(agentId, usage, options);
}

export function getTrackedAgentLastKnownUsage(agentId: string): PersistedTokenUsage | null {
  return trackedAgentStore.getLastKnownUsage(agentId);
}

// 原因：导出默认单例 store 的回合计时读取与主会话 LRU 保护封装；业务背景：供 index.client.tsx 读取主会话本轮计时并在挂载/卸载时 pin/unpin 当前主会话；影响范围：index.client.tsx。
export function getTrackedAgentTurnTiming(agentId: string): AgentTurnTimingRecord | null {
  return trackedAgentStore.getTurnTiming(agentId);
}

// 原因：导出默认单例 store 的主会话引用计数 pin 接口；业务背景：修复 CR P1-3 防止无关 Agent 写入驱逐当前打开主会话的冻结计时与用量；影响范围：index.client.tsx。
export function pinTrackedAgent(agentId: string): void {
  trackedAgentStore.pinAgent(agentId);
}

// 原因：导出默认单例 store 的主会话引用计数 unpin 接口；业务背景：修复 CR P1-3 在主会话面板切走/卸载时释放保护；影响范围：index.client.tsx。
export function unpinTrackedAgent(agentId: string): void {
  trackedAgentStore.unpinAgent(agentId);
}

export function subscribeTrackedAgent(agentId: string, listener: ListenerFn): () => void {
  return trackedAgentStore.subscribe(agentId, listener);
}

// 原因：封装通过 PluginClientContext.rpc 调用 session-dock.get-subagent-usage 的只读 fetcher；业务背景：复用既有 client.rpc 调用风格并静默容错；影响范围：index.client.tsx 与 SubagentTaskCard。
export function createPersistedUsageRpcFetcher(
  rpc: PluginClientContext["rpc"],
): PersistedUsageFetcher {
  return async function fetchPersistedUsageFromRpc(
    childAgentId: string,
  ): Promise<SubagentUsageLike | null> {
    const id = childAgentId.trim();
    if (!id) return null;
    try {
      const response = await rpc(getSubagentUsageRpc, { childAgentId: id });
      return response.ok ? response.lastUsage : null;
    } catch {
      return null;
    }
  };
}

/**
 * 通过 `paseo.agents.ref(agentId).refresh()` 拉取完整快照（含思考强度与 lastUsage），
 * 供 store 缺失时（冷启动首帧或已归档历史会话）在客户端异步回填。
 */
export async function fetchAgentSnapshotFromRef(
  agentId: string,
  paseo: Pick<PluginPaseoApi, "agents"> | null | undefined,
): Promise<SubagentSnapshotLike | null> {
  const id = agentId.trim();
  if (!id || !paseo?.agents) return null;
  try {
    const handle = paseo.agents.ref(id);
    const refreshed = await handle.refresh();
    return ((refreshed?.agent ?? handle.current()) as SubagentSnapshotLike | null) ?? null;
  } catch {
    return null;
  }
}

/**
 * 订阅指定子 Agent 的完整实时快照：
 * 1) 优先读取共享 store（由 `index.client.tsx` 实时同步完整 `AgentSnapshot`）；
 * 2) 若 store 中尚无该 `agentId`（如已归档历史子会话或冷启动首帧），使用 `async function`（兼容 Hermes）调一次 `ref.refresh()` 回填；
 * 3) 若仍不在活跃列表且 `ref.refresh()` 拿不到有效 `lastUsage` 且内存 `lastKnownUsage` 为空，按 `agentId` 去重调用一次只读持久化 RPC 回填缓存；
 * 4) 同时监听 `paseo.agents.ref(agentId).subscribe(...)` 的实时更新。
 */
export function useTrackedSubagent(
  agentId: string,
  paseo: Pick<PluginPaseoApi, "agents"> | null | undefined,
  store: TrackedAgentStore = trackedAgentStore,
  fetchPersistedUsage?: PersistedUsageFetcher,
): SubagentSnapshotLike | null {
  const normalizedId = agentId.trim();
  const [storeState, setStoreState] = useState<{
    readonly agentId: string;
    readonly snapshot: SubagentSnapshotLike | null;
    // 原因：将 lastKnownUsage 纳入 storeState 使 recordUsage 或 RPC 回填后立即触发订阅组件重渲染；业务背景：完成卡与只读 RPC 回填联动顶部派发卡；影响范围：useTrackedSubagent。
    readonly lastKnownUsage: PersistedTokenUsage | null;
  }>(function initStoreState() {
    return {
      agentId: normalizedId,
      snapshot: normalizedId ? store.get(normalizedId) : null,
      lastKnownUsage: normalizedId ? store.getLastKnownUsage(normalizedId) : null,
    };
  });
  const [refState, setRefState] = useState<{
    readonly agentId: string;
    readonly snapshot: SubagentSnapshotLike | null;
  }>(function initRefState() {
    return {
      agentId: normalizedId,
      snapshot: null,
    };
  });

  useEffect(() => {
    if (!normalizedId) return undefined;

    let cancelled = false;
    let didRefresh = false;

    let handle: ReturnType<PluginPaseoApi["agents"]["ref"]> | null = null;
    try {
      if (paseo?.agents) {
        handle = paseo.agents.ref(normalizedId);
      }
    } catch {
      handle = null;
    }

    // 原因：仅当目标不在活跃列表、ref 未拿到有效用量且内存缓存为空时触发一次去重只读 RPC 回填；业务背景：跨刷新/重启与虚拟列表持久化兜底；影响范围：useTrackedSubagent。
    function maybeFetchPersistedUsage(refSnapshot: SubagentSnapshotLike | null): void {
      if (cancelled || !fetchPersistedUsage) return;
      if (store.get(normalizedId)) return;
      if (extractValidTokenUsage(refSnapshot?.lastUsage)) return;
      if (store.getLastKnownUsage(normalizedId)) return;
      void store.fetchPersistedUsageOnce(normalizedId, fetchPersistedUsage);
    }

    async function refreshMissingSnapshot() {
      if (cancelled || didRefresh || !paseo?.agents) return;
      didRefresh = true;
      // 原因：发起异步 ref.refresh() 前记录当前 usageVersion，返回后校验期间是否有实时或完成卡写入；业务背景：防止迟到 refresh 快照覆盖较新用量；影响范围：useTrackedSubagent。
      const versionBeforeRefresh = store.getUsageVersion(normalizedId);
      const next = await fetchAgentSnapshotFromRef(normalizedId, paseo);
      if (cancelled) return;
      if (next) {
        const hasNewerUsage = store.getUsageVersion(normalizedId) !== versionBeforeRefresh;
        // 原因：先尝试以 ref 来源校验并写入 store 缓存，取得 acceptedRefUsage 再更新 refState；业务背景：修复 P1-2 refresh 发起前已有缓存时旧 lastUsage 经 refState 绕过 store 保护泄漏到派发卡；影响范围：useTrackedSubagent。
        const acceptedRefUsage =
          !hasNewerUsage && extractValidTokenUsage(next.lastUsage)
            ? store.recordUsage(normalizedId, next.lastUsage, {
                source: "ref",
                expectedVersion: versionBeforeRefresh,
              })
            : false;
        // 原因：凡期间已有新写入、ref 写入被拒或 store 已有缓存时一律剥离 refState.snapshot.lastUsage，统一由 store 缓存提供用量；业务背景：阻断过期或已落库 ref 快照遮蔽最新 Token；影响范围：useTrackedSubagent。
        const shouldStripRefUsage =
          hasNewerUsage || !acceptedRefUsage || Boolean(store.getLastKnownUsage(normalizedId));
        setRefState({
          agentId: normalizedId,
          snapshot: shouldStripRefUsage ? { ...next, lastUsage: null } : next,
        });
        if (hasNewerUsage || acceptedRefUsage || store.getLastKnownUsage(normalizedId)) {
          return;
        }
      }
      maybeFetchPersistedUsage(next);
    }

    function handleStoreChange(): void {
      if (cancelled) return;
      const next = store.get(normalizedId);
      const nextUsage = store.getLastKnownUsage(normalizedId);
      setStoreState({ agentId: normalizedId, snapshot: next, lastKnownUsage: nextUsage });
      if (!next && !didRefresh && handle) {
        void refreshMissingSnapshot();
      } else if (!next && !handle) {
        maybeFetchPersistedUsage(null);
      }
    }

    handleStoreChange();
    const unsubscribeStore = store.subscribe(normalizedId, handleStoreChange);

    let unsubscribeRef: (() => void) | undefined;
    if (handle) {
      try {
        const currentRef = handle.current() as SubagentSnapshotLike | null;
        if (currentRef) {
          // 原因：ref.current() 先尝试以 ref 来源回填缓存，凡写入未接受或 store 已有缓存一律剥离 refState.snapshot.lastUsage；业务背景：消除 handle.current() 路径旧 lastUsage 绕过 store 保护或后续遮蔽新缓存的漏洞；影响范围：useTrackedSubagent。
          const acceptedRefUsage = extractValidTokenUsage(currentRef.lastUsage)
            ? store.recordUsage(normalizedId, currentRef.lastUsage, { source: "ref" })
            : false;
          const shouldStripCurrentRefUsage =
            !acceptedRefUsage || Boolean(store.getLastKnownUsage(normalizedId));
          setRefState({
            agentId: normalizedId,
            snapshot: shouldStripCurrentRefUsage ? { ...currentRef, lastUsage: null } : currentRef,
          });
        }
        unsubscribeRef = handle.subscribe((update) => {
          if (cancelled) return;
          if (update.kind === "upsert") {
            const nextAgent = update.agent as SubagentSnapshotLike;
            setRefState({
              agentId: normalizedId,
              snapshot: nextAgent,
            });
            // 原因：ref.subscribe 推送的 upsert 属于实时事件，以 live 来源写入缓存并提升代次；业务背景：保持与 store.upsert 一致的实时优先级；影响范围：useTrackedSubagent。
            if (extractValidTokenUsage(nextAgent.lastUsage)) {
              store.recordUsage(normalizedId, nextAgent.lastUsage, { source: "live" });
            }
          } else if (update.kind === "remove") {
            const current = handle?.current() as SubagentSnapshotLike | null;
            if (current) {
              // 原因：归档移除时若 store 已有缓存则剥离 current.lastUsage，避免过期归档快照遮蔽缓存；业务背景：保障归档后展示最新缓存；影响范围：useTrackedSubagent。
              setRefState({
                agentId: normalizedId,
                snapshot: store.getLastKnownUsage(normalizedId)
                  ? { ...current, lastUsage: null }
                  : current,
              });
            }
          }
        });
      } catch {
        unsubscribeRef = undefined;
      }

      if (!store.get(normalizedId) && !didRefresh) {
        void refreshMissingSnapshot();
      }
    } else if (!store.get(normalizedId)) {
      maybeFetchPersistedUsage(null);
    }

    return () => {
      cancelled = true;
      unsubscribeStore();
      unsubscribeRef?.();
    };
  }, [normalizedId, paseo, store, fetchPersistedUsage]);

  if (!normalizedId) return null;
  const currentStoreSnapshot =
    storeState.agentId === normalizedId ? storeState.snapshot : store.get(normalizedId);
  const currentRefSnapshot = refState.agentId === normalizedId ? refState.snapshot : null;
  return currentStoreSnapshot ?? currentRefSnapshot;
}

export interface SubagentCardDisplayMeta {
  readonly displayTitle: string;
  readonly provider: string;
  readonly modelText: string;
  readonly thinkingOption: string;
  readonly elapsedLabel: string;
  readonly tokenSummaryText: string;
  readonly workspaceId: string | undefined;
  readonly statusMeta: SubagentStatusMeta;
  readonly isArchivedOrMissing: boolean;
}

function formatTokenSummary(
  usage: SubagentUsageLike | null | undefined,
  provider: string,
): string {
  const details = getSubagentTokenDetails(usage, provider);
  if (details.fullText) return details.fullText;
  const fallbackContext = getUsedContextTokens(usage);
  if (fallbackContext !== null && fallbackContext > 0) {
    return `ctx ${formatContextTokens(fallbackContext)}`;
  }
  return "";
}

/**
 * 合并 `useAgent` 轻量快照、`useTrackedSubagent` 完整快照与时间线卡片持久化字段，
 * 解析 `SubagentTaskCard` 所需的展示元数据（实时字段优先）。
 */
export function resolveSubagentTaskCardMeta(input: {
  readonly data: SubagentTaskData;
  readonly liveAgent: PluginAgentSnapshot | null;
  readonly trackedAgent: SubagentSnapshotLike | null;
  // 原因：允许传入内存/完成卡/RPC 回填的最后已知 Token 用量作为回退源；业务背景：子 Agent 归档或刷新后恢复派发卡 Token 展示；影响范围：resolveSubagentTaskCardMeta。
  readonly lastKnownUsage?: SubagentUsageLike | null;
  readonly nowMs?: number;
}): SubagentCardDisplayMeta {
  const { data, liveAgent, trackedAgent, lastKnownUsage, nowMs } = input;
  const runtimeAgent =
    liveAgent ?? (trackedAgent && !trackedAgent.archivedAt ? trackedAgent : null);
  const isArchivedOrMissing = !runtimeAgent;
  const statusMeta = runtimeAgent
    ? getSubagentStatusMeta(runtimeAgent)
    : { tone: "idle" as const, label: "已结束/已归档", pulse: false };

  const displayTitle = getSubagentDisplayTitle({
    id: data.childAgentId,
    title: liveAgent?.title ?? trackedAgent?.title ?? data.title,
  });
  const provider = liveAgent?.provider || trackedAgent?.provider || data.provider;
  const model = liveAgent?.model ?? trackedAgent?.model ?? data.model;
  const modelText = formatProviderModel({ provider, model });
  const thinkingOption =
    getSubagentThinkingOption(trackedAgent) ||
    getSubagentThinkingOption(liveAgent) ||
    getSubagentThinkingOption({ thinkingOption: data.thinkingOption });

  const liveUsage = (liveAgent as { lastUsage?: SubagentUsageLike | null } | null)?.lastUsage;
  // 原因：以 lastKnownUsage 缓存为基底并依次合并 liveUsage 与 trackedAgent.lastUsage；业务背景：流式快照仅更新 ctx 时保留已有入/出明细并使用最新 ctx，完整回合更新时以最新 I/O 组刷新；影响范围：resolveSubagentTaskCardMeta。
  const mergedLiveUsage = mergeTokenUsage(extractValidTokenUsage(lastKnownUsage), liveUsage);
  const usage =
    mergeTokenUsage(mergedLiveUsage, trackedAgent?.lastUsage) ??
    lastKnownUsage ??
    trackedAgent?.lastUsage ??
    liveUsage;
  const tokenSummaryText = formatTokenSummary(usage, provider);

  const elapsedSource = liveAgent ?? trackedAgent;
  const elapsedLabel = elapsedSource
    ? getSubagentElapsedText(
        {
          status: elapsedSource.status,
          createdAt: elapsedSource.createdAt || data.createdAt,
          updatedAt: elapsedSource.updatedAt,
        },
        nowMs,
      )
    : "";

  return {
    displayTitle,
    provider,
    modelText,
    thinkingOption,
    elapsedLabel,
    tokenSummaryText,
    workspaceId: liveAgent?.workspaceId ?? trackedAgent?.workspaceId,
    statusMeta,
    isArchivedOrMissing,
  };
}

/**
 * 解析 `SubagentResultCard` 展示元数据：
 * 优先使用卡片落盘的 `thinkingOption` 与各项 token 用量，若旧卡片缺字段则自动回退读取 `trackedAgent`。
 */
export function resolveSubagentResultCardMeta(input: {
  readonly data: SubagentResultData;
  readonly liveAgent: PluginAgentSnapshot | null;
  readonly trackedAgent: SubagentSnapshotLike | null;
  // 原因：支持旧完成卡缺失分项 Token 字段时额外回退到 lastKnownUsage 缓存；业务背景：增强历史卡片容错；影响范围：resolveSubagentResultCardMeta。
  readonly lastKnownUsage?: SubagentUsageLike | null;
}): SubagentCardDisplayMeta {
  const { data, liveAgent, trackedAgent, lastKnownUsage } = input;
  const isFailed = data.status === "failed";
  const statusMeta: SubagentStatusMeta = isFailed
    ? { tone: "error", label: "执行失败", pulse: false }
    : { tone: "idle", label: "已完成", pulse: false };

  const displayTitle = getSubagentDisplayTitle({
    id: data.childAgentId,
    title: data.title || trackedAgent?.title || liveAgent?.title,
  });
  const provider = data.provider || trackedAgent?.provider || liveAgent?.provider || "unknown";
  const model = data.model ?? trackedAgent?.model ?? liveAgent?.model;
  const modelText = formatProviderModel({ provider, model });
  const thinkingOption =
    getSubagentThinkingOption({ thinkingOption: data.thinkingOption }) ||
    getSubagentThinkingOption(trackedAgent) ||
    getSubagentThinkingOption(liveAgent);

  const liveUsage = (liveAgent as { lastUsage?: SubagentUsageLike | null } | null)?.lastUsage;
  const fallbackUsage = extractValidTokenUsage(trackedAgent?.lastUsage)
    ? trackedAgent!.lastUsage
    : extractValidTokenUsage(liveUsage)
      ? liveUsage
      : (lastKnownUsage ?? trackedAgent?.lastUsage ?? liveUsage);
  const mergedUsage: SubagentUsageLike = {
    contextWindowUsedTokens: data.usedTokens ?? fallbackUsage?.contextWindowUsedTokens,
    inputTokens: data.inputTokens ?? fallbackUsage?.inputTokens,
    cachedInputTokens: data.cachedInputTokens ?? fallbackUsage?.cachedInputTokens,
    cacheWriteInputTokens: data.cacheWriteInputTokens ?? fallbackUsage?.cacheWriteInputTokens,
    outputTokens: data.outputTokens ?? fallbackUsage?.outputTokens,
  };
  const tokenSummaryText = formatTokenSummary(mergedUsage, provider);

  return {
    displayTitle,
    provider,
    modelText,
    thinkingOption,
    elapsedLabel: elapsedText(data.durationMs),
    tokenSummaryText,
    workspaceId: liveAgent?.workspaceId ?? trackedAgent?.workspaceId,
    statusMeta,
    isArchivedOrMissing: false,
  };
}
