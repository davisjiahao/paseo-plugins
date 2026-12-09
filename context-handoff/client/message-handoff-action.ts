import type {
  PluginButtonRegistration,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  MESSAGE_HANDOFF_ACTION_KIND,
  messageHandoffActionDataSchema,
} from "../shared/timeline";

export const MANUAL_HANDOFF_SCREEN_ID = "context-handoff-manual";
export const MANUAL_HANDOFF_HEADER_BUTTON_ID = "context-handoff-manual-shortcut";

export interface TimelineTailEntryLike {
  seqStart: number;
  seqEnd?: number;
  turnId?: string;
  timestamp: string;
  item: AgentTimelineItem | { type: string; [key: string]: unknown };
}

interface ActionIdentity {
  sourceAgentId: string;
  turnId: string;
  upToSeq: number;
  key: string;
}

function extractActionIdentities(
  entries: readonly TimelineTailEntryLike[],
  targetSourceAgentId: string,
): ActionIdentity[] {
  const actionItems: ActionIdentity[] = [];
  const seenKeys = new Set<string>();

  for (const entry of entries) {
    if (!entry || !entry.item || entry.item.type !== "plugin") continue;
    const item = entry.item as { type: "plugin"; kind?: unknown; data?: unknown };
    if (item.kind !== MESSAGE_HANDOFF_ACTION_KIND) continue;
    const parsed = messageHandoffActionDataSchema.safeParse(item.data);
    if (!parsed.success) continue;
    if (parsed.data.sourceAgentId !== targetSourceAgentId) continue;

    const key = `${parsed.data.sourceAgentId}\0${parsed.data.turnId}\0${parsed.data.upToSeq}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    actionItems.push({
      sourceAgentId: parsed.data.sourceAgentId,
      turnId: parsed.data.turnId,
      upToSeq: parsed.data.upToSeq,
      key,
    });
  }

  return actionItems;
}

/**
 * 仅在当前会话最近 N（count）条 MESSAGE_HANDOFF_ACTION_KIND 插件卡中按精确 (sourceAgentId, turnId, upToSeq) 身份匹配；
 * 绝不做正文或时间戳模糊匹配。若不在最近 N 条内则返回 null 隐藏按钮。
 */
export function resolveRecentMessageHandoffSeq(params: {
  entries: readonly TimelineTailEntryLike[];
  count: number;
  targetSourceAgentId: string;
  targetTurnId: string;
  targetUpToSeq: number;
}): number | null {
  const { entries, count, targetSourceAgentId, targetTurnId, targetUpToSeq } = params;
  if (!Number.isFinite(count) || count <= 0) return null;
  if (!targetSourceAgentId.trim() || !targetTurnId.trim()) return null;
  if (!Number.isInteger(targetUpToSeq) || targetUpToSeq < 0) return null;

  const actionItems = extractActionIdentities(entries, targetSourceAgentId);
  if (actionItems.length === 0) return null;
  const recentActions = actionItems.slice(-Math.floor(count));
  const matched = recentActions.find(
    (action) =>
      action.sourceAgentId === targetSourceAgentId &&
      action.turnId === targetTurnId &&
      action.upToSeq === targetUpToSeq,
  );
  return matched ? matched.upToSeq : null;
}

export type TimelineTailRefetchFn = (options: {
  direction: "tail";
  limit: number;
  projection: "projected";
}) => Promise<{ entries: readonly TimelineTailEntryLike[] }>;

export interface FetchRecentTimelineOptions {
  targetSourceAgentId?: string;
  targetTurnId?: string;
  targetUpToSeq?: number;
}

interface TailCacheRecord {
  fetchedAt: number;
  requestedLimit: number;
  latestActionUpToSeq: number | null;
  actionKeys: ReadonlySet<string>;
  entries: readonly TimelineTailEntryLike[];
  generation: number;
}

interface TailInFlightRecord {
  promise: Promise<readonly TimelineTailEntryLike[]>;
  maxTargetUpToSeq: number;
  generation: number;
}

export type TimelineTailUpdateListener = (entries: readonly TimelineTailEntryLike[]) => void;

const tailCache = new Map<string, TailCacheRecord>();
const tailInFlight = new Map<string, TailInFlightRecord>();
const tailGeneration = new Map<string, number>();
const tailSubscribers = new Map<string, Set<TimelineTailUpdateListener>>();
const TAIL_CACHE_TTL_MS = 800;

function nextTailGeneration(agentId: string): number {
  const next = (tailGeneration.get(agentId) ?? 0) + 1;
  tailGeneration.set(agentId, next);
  return next;
}

function currentTailGeneration(agentId: string): number {
  return tailGeneration.get(agentId) ?? 0;
}

function summarizeCachedActions(
  entries: readonly TimelineTailEntryLike[],
  agentId: string,
): { latestActionUpToSeq: number | null; actionKeys: Set<string> } {
  const identities = extractActionIdentities(entries, agentId);
  let latestActionUpToSeq: number | null = null;
  const actionKeys = new Set<string>();
  for (const item of identities) {
    actionKeys.add(item.key);
    if (latestActionUpToSeq === null || item.upToSeq > latestActionUpToSeq) {
      latestActionUpToSeq = item.upToSeq;
    }
  }
  return { latestActionUpToSeq, actionKeys };
}

function shouldBypassTailCache(
  cached: TailCacheRecord,
  options?: FetchRecentTimelineOptions,
): boolean {
  const targetSeq = options?.targetUpToSeq;
  if (targetSeq === undefined || !Number.isInteger(targetSeq) || targetSeq < 0) {
    return false;
  }
  // 缓存尚无动作卡或请求的 upToSeq 晚于缓存中最新动作卡时，强制穿透旧缓存避免新卡被 800ms TTL 遮蔽。
  if (cached.latestActionUpToSeq === null || targetSeq > cached.latestActionUpToSeq) {
    return true;
  }
  const sourceId = options?.targetSourceAgentId?.trim();
  const turnId = options?.targetTurnId?.trim();
  if (sourceId && turnId) {
    const key = `${sourceId}\0${turnId}\0${targetSeq}`;
    if (!cached.actionKeys.has(key) && targetSeq >= cached.latestActionUpToSeq) {
      return true;
    }
  }
  return false;
}

/** 订阅同一 sourceAgentId 的尾部时间线更新，用于 N=1 等窗口收缩时即刻通知已挂载旧动作卡重算。 */
export function subscribeTimelineTailUpdates(
  agentId: string,
  listener: TimelineTailUpdateListener,
): () => void {
  let listeners = tailSubscribers.get(agentId);
  if (!listeners) {
    listeners = new Set();
    tailSubscribers.set(agentId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = tailSubscribers.get(agentId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      tailSubscribers.delete(agentId);
    }
  };
}

function notifyTimelineTailSubscribers(
  agentId: string,
  entries: readonly TimelineTailEntryLike[],
): void {
  const listeners = tailSubscribers.get(agentId);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    try {
      listener(entries);
    } catch {
      // 忽略单个订阅者异常，避免阻断同会话其余动作卡同步刷新。
    }
  }
}

/** 带短 TTL、新卡穿透失效与并发去重的尾部时间线读取；刷新成功后同步通知同会话订阅者。 */
export async function fetchRecentTimelineEntriesCached(
  refetch: TimelineTailRefetchFn,
  agentId: string,
  limit: number,
  options?: FetchRecentTimelineOptions,
): Promise<readonly TimelineTailEntryLike[]> {
  const now = Date.now();
  const cached = tailCache.get(agentId);
  const bypass = cached ? shouldBypassTailCache(cached, options) : false;
  if (bypass) {
    tailCache.delete(agentId);
  } else if (cached && now - cached.fetchedAt <= TAIL_CACHE_TTL_MS && cached.requestedLimit >= limit) {
    return cached.entries;
  }

  const inflightKey = `${agentId}:${limit}`;
  const targetSeq =
    options?.targetUpToSeq !== undefined && Number.isInteger(options.targetUpToSeq) && options.targetUpToSeq >= 0
      ? options.targetUpToSeq
      : -1;
  const existing = tailInFlight.get(inflightKey);
  if (existing && !bypass && targetSeq <= existing.maxTargetUpToSeq) {
    return existing.promise;
  }

  const gen = nextTailGeneration(agentId);
  const maxTargetUpToSeq = Math.max(targetSeq, existing?.maxTargetUpToSeq ?? -1);

  const task = refetch({
    direction: "tail",
    limit,
    projection: "projected",
  })
    .then((page) => {
      const entries = Array.isArray(page?.entries) ? page.entries : [];
      const latestCached = tailCache.get(agentId);
      // 若期间已有更新代次的请求率先落盘缓存，直接返回最新缓存并阻止旧响应回退覆盖。
      if (gen !== currentTailGeneration(agentId) && latestCached && latestCached.generation > gen) {
        return latestCached.entries;
      }
      const { latestActionUpToSeq, actionKeys } = summarizeCachedActions(entries, agentId);
      tailCache.set(agentId, {
        fetchedAt: Date.now(),
        requestedLimit: limit,
        latestActionUpToSeq,
        actionKeys,
        entries,
        generation: gen,
      });
      notifyTimelineTailSubscribers(agentId, entries);
      return entries;
    })
    .finally(() => {
      const current = tailInFlight.get(inflightKey);
      if (current?.generation === gen) {
        tailInFlight.delete(inflightKey);
      }
    });

  tailInFlight.set(inflightKey, { promise: task, maxTargetUpToSeq, generation: gen });
  return task;
}

/**
 * 挂载单个消息动作卡的观察器：订阅同会话时间线更新并触发尾页校验，
 * 确保追加新卡（如 N=1）时旧卡立即收到通知隐藏、新卡立即显现。
 */
export function observeMessageHandoffActionRow(params: {
  agentId: string;
  count: number;
  targetSourceAgentId: string;
  targetTurnId: string;
  targetUpToSeq: number;
  refetch: TimelineTailRefetchFn;
  onMatchedSeqChange: (seq: number | null) => void;
}): () => void {
  const { agentId, count, targetSourceAgentId, targetTurnId, targetUpToSeq, refetch, onMatchedSeqChange } = params;
  let cancelled = false;
  const evaluateEntries = (entries: readonly TimelineTailEntryLike[]) => {
    if (cancelled) return;
    const seq = resolveRecentMessageHandoffSeq({
      entries,
      count,
      targetSourceAgentId,
      targetTurnId,
      targetUpToSeq,
    });
    onMatchedSeqChange(seq);
  };

  const unsubscribe = subscribeTimelineTailUpdates(agentId, evaluateEntries);
  const fetchLimit = Math.max(100, count * 20);
  void fetchRecentTimelineEntriesCached(refetch, agentId, fetchLimit, {
    targetSourceAgentId,
    targetTurnId,
    targetUpToSeq,
  })
    .then((entries) => {
      evaluateEntries(entries);
    })
    .catch(() => {
      if (!cancelled) onMatchedSeqChange(null);
    });

  return () => {
    cancelled = true;
    unsubscribe();
  };
}

type HeaderButtonHost = Pick<PluginClientContext, "paseo" | "addHeaderButton" | "openScreen">;

/**
 * 监听客户端活跃工作区列表，为每个工作区顶栏注册「Fork」快捷按钮；
 * 点击后打开独立 Fork 会话页面并默认选中该工作区当前活跃会话。
 */
export function registerManualHandoffHeaderButtons(client: HeaderButtonHost): () => void {
  const buttons = new Map<string, PluginButtonRegistration>();
  let disposed = false;
  let releaseSub: (() => void) | null = null;

  const ensureButton = (workspaceId: string) => {
    if (disposed || buttons.has(workspaceId) || typeof client.addHeaderButton !== "function") return;
    const reg = client.addHeaderButton({
      id: MANUAL_HANDOFF_HEADER_BUTTON_ID,
      workspaceId,
      button: {
        title: "Fork 会话",
        icon: "GitFork",
        label: "Fork",
        behavior: {
          kind: "action",
          onPress: () => {
            client.openScreen({
              screenId: MANUAL_HANDOFF_SCREEN_ID,
              params: { workspaceId },
            });
          },
        },
      },
    });
    buttons.set(workspaceId, reg);
  };

  const dropButton = (workspaceId: string) => {
    const reg = buttons.get(workspaceId);
    if (reg) {
      reg.remove();
      buttons.delete(workspaceId);
    }
  };

  const listWorkspaces = client.paseo?.workspaces?.list;
  if (typeof listWorkspaces === "function") {
    void listWorkspaces({ subscribe: {} })
      .then(({ entries, subscription }) => {
        if (disposed) {
          void subscription?.release?.();
          return;
        }
        for (const ws of entries ?? []) {
          if (ws?.id) ensureButton(ws.id);
        }
        if (subscription) {
          const stop = subscription.subscribe({
            snapshot: ({ entries: snapEntries }) => {
              if (disposed) return;
              const activeIds = new Set((snapEntries ?? []).map((ws) => ws.id));
              for (const existingId of [...buttons.keys()]) {
                if (!activeIds.has(existingId)) dropButton(existingId);
              }
              for (const id of activeIds) ensureButton(id);
            },
            update: (message) => {
              if (disposed || message.type !== "workspace_update") return;
              const payload = message.payload;
              if (payload.kind === "upsert") {
                ensureButton(payload.workspace.id);
              } else {
                dropButton(payload.id);
              }
            },
          });
          releaseSub = () => {
            stop();
            void subscription.release?.();
          };
        }
      })
      .catch((err) => {
        if (!disposed) {
          console.warn("[context-handoff] 监听工作区注册顶栏 Handoff 按钮失败:", err);
        }
      });
  }

  return () => {
    disposed = true;
    releaseSub?.();
    releaseSub = null;
    for (const reg of buttons.values()) {
      try {
        reg.remove();
      } catch {
        // ignore
      }
    }
    buttons.clear();
  };
}
