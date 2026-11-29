import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import type { PluginPaseoApi } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import {
  elapsedText,
  formatContextTokens,
  formatProviderModel,
  getSubagentDisplayTitle,
  getSubagentElapsedText,
  getSubagentStatusMeta,
  getSubagentThinkingOption,
  getSubagentTokenDetails,
  getUsedContextTokens,
  type SubagentSnapshotLike,
  type SubagentStatusMeta,
  type SubagentUsageLike,
} from "../shared/subagents";
import type { SubagentResultData, SubagentTaskData } from "../shared/timeline";

type ListenerFn = () => void;

export interface TrackedAgentStore {
  get(agentId: string): SubagentSnapshotLike | null;
  upsert(agent: SubagentSnapshotLike): void;
  remove(agentId: string): void;
  clear(): void;
  subscribe(agentId: string, listener: ListenerFn): () => void;
}

/**
 * 创建按 agentId 隔离订阅的实时 Agent 完整快照存储，
 * 供客户端入口写入 `agents.list`/`agents.subscribe` 的完整快照（含思考强度与 lastUsage）。
 */
export function createTrackedAgentStore(): TrackedAgentStore {
  const agentsById = new Map<string, SubagentSnapshotLike>();
  const listenersById = new Map<string, Set<ListenerFn>>();

  function notify(agentId: string): void {
    const listeners = listenersById.get(agentId);
    if (!listeners) return;
    for (const listener of Array.from(listeners)) {
      listener();
    }
  }

  return {
    get(agentId: string): SubagentSnapshotLike | null {
      const id = agentId.trim();
      return id ? (agentsById.get(id) ?? null) : null;
    },
    upsert(agent: SubagentSnapshotLike): void {
      const id = agent.id.trim();
      if (!id) return;
      agentsById.set(id, agent);
      notify(id);
    },
    remove(agentId: string): void {
      const id = agentId.trim();
      if (!id) return;
      if (agentsById.delete(id)) {
        notify(id);
      }
    },
    clear(): void {
      if (agentsById.size === 0) return;
      const affectedIds = Array.from(agentsById.keys());
      agentsById.clear();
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

export function subscribeTrackedAgent(agentId: string, listener: ListenerFn): () => void {
  return trackedAgentStore.subscribe(agentId, listener);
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
 * 3) 同时监听 `paseo.agents.ref(agentId).subscribe(...)` 的实时更新。
 */
export function useTrackedSubagent(
  agentId: string,
  paseo: Pick<PluginPaseoApi, "agents"> | null | undefined,
  store: TrackedAgentStore = trackedAgentStore,
): SubagentSnapshotLike | null {
  const normalizedId = agentId.trim();
  const [storeState, setStoreState] = useState<{
    readonly agentId: string;
    readonly snapshot: SubagentSnapshotLike | null;
  }>(function initStoreState() {
    return {
      agentId: normalizedId,
      snapshot: normalizedId ? store.get(normalizedId) : null,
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

    async function refreshMissingSnapshot() {
      if (cancelled || didRefresh || !paseo?.agents) return;
      didRefresh = true;
      const next = await fetchAgentSnapshotFromRef(normalizedId, paseo);
      if (!cancelled && next) {
        setRefState({ agentId: normalizedId, snapshot: next });
      }
    }

    function handleStoreChange(): void {
      if (cancelled) return;
      const next = store.get(normalizedId);
      setStoreState({ agentId: normalizedId, snapshot: next });
      if (!next && !didRefresh && handle) {
        void refreshMissingSnapshot();
      }
    }

    handleStoreChange();
    const unsubscribeStore = store.subscribe(normalizedId, handleStoreChange);

    let unsubscribeRef: (() => void) | undefined;
    if (handle) {
      try {
        const currentRef = handle.current() as SubagentSnapshotLike | null;
        if (currentRef) {
          setRefState({ agentId: normalizedId, snapshot: currentRef });
        }
        unsubscribeRef = handle.subscribe((update) => {
          if (cancelled) return;
          if (update.kind === "upsert") {
            setRefState({
              agentId: normalizedId,
              snapshot: update.agent as SubagentSnapshotLike,
            });
          } else if (update.kind === "remove") {
            const current = handle?.current() as SubagentSnapshotLike | null;
            if (current) {
              setRefState({ agentId: normalizedId, snapshot: current });
            }
          }
        });
      } catch {
        unsubscribeRef = undefined;
      }

      if (!store.get(normalizedId) && !didRefresh) {
        void refreshMissingSnapshot();
      }
    }

    return () => {
      cancelled = true;
      unsubscribeStore();
      unsubscribeRef?.();
    };
  }, [normalizedId, paseo, store]);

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
  readonly nowMs?: number;
}): SubagentCardDisplayMeta {
  const { data, liveAgent, trackedAgent, nowMs } = input;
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
  const usage = trackedAgent?.lastUsage ?? liveUsage;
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
}): SubagentCardDisplayMeta {
  const { data, liveAgent, trackedAgent } = input;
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

  const fallbackUsage =
    trackedAgent?.lastUsage ??
    (liveAgent as { lastUsage?: SubagentUsageLike | null } | null)?.lastUsage;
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
