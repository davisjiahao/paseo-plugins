import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { createElement } from "react";
import {
  buildConstraintAttachmentItem,
  EARLY_CONSTRAINTS_SOURCE_ID,
  formatLedgerByteSize,
  getConstraintAttachmentId,
  PROVIDER_SWITCH_LEDGER_KIND,
  PROVIDER_SWITCH_LEDGER_VERSION,
  providerSwitchLedgerDataSchema,
  type ConstraintLedgerSnapshot,
} from "../shared/constraint-ledger";
import { earlyConstraintsAttachmentSource, getConstraintLedgerRpc } from "../shared/rpc";
import type {
  AgentDirectoryEntryLike,
  AgentDirectoryUpdateLike,
  AgentSnapshotMinimalLike,
  ComposerLike,
  L2ClientContextLike,
  PluginButtonRegistrationLike,
  ProviderSwitchCardComponent,
  ProviderSwitchTimelineItemLike,
} from "./l2-types";

export const COMPOSER_LEDGER_PILL_ID = "early-constraints";
export const PROVIDER_SWITCH_TRANSFORMER_ID = "early-constraints-provider-switch";
const AGENT_UPDATE_DEBOUNCE_MS = 150;

/** 兼容提取真实 Paseo FetchAgentsEntry ({ agent }) 与扁平会话快照 ({ id, workspaceId, archivedAt })。 */
export function extractAgentSnapshot(
  entry: AgentDirectoryEntryLike | null | undefined,
): AgentSnapshotMinimalLike | null {
  if (!entry || typeof entry !== "object") return null;
  if ("agent" in entry && entry.agent && typeof entry.agent === "object" && typeof entry.agent.id === "string") {
    return entry.agent;
  }
  if ("id" in entry && typeof entry.id === "string") {
    return entry;
  }
  return null;
}

function isAgentDirectoryUpdate(value: unknown): value is AgentDirectoryUpdateLike {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<AgentDirectoryUpdateLike>;
  return candidate.kind === "upsert" || candidate.kind === "remove";
}

/** 判断目标 composer 是否已挂载本插件的早期约束附件。 */
export function isConstraintAttachmentPresent(composer: ComposerLike, agentId: string): boolean {
  const targetId = getConstraintAttachmentId(agentId);
  return composer.attachments.some(
    (attachment) =>
      attachment.sourceId === EARLY_CONSTRAINTS_SOURCE_ID && attachment.item.id === targetId,
  );
}

/**
 * 幂等切换挂载/移除约束附件并在操作后调用 composer.focus()。
 * 返回操作后的挂载状态（true=已挂载，false=已移除）。
 */
export async function toggleConstraintAttachment(params: {
  composer: ComposerLike;
  snapshot: ConstraintLedgerSnapshot;
}): Promise<boolean> {
  const { composer, snapshot } = params;
  const itemId = getConstraintAttachmentId(snapshot.agentId);
  const currentlyAttached = isConstraintAttachmentPresent(composer, snapshot.agentId);

  if (currentlyAttached) {
    composer.removeAttachment({
      sourceId: EARLY_CONSTRAINTS_SOURCE_ID,
      itemId,
    });
    await composer.focus();
    return false;
  }

  composer.addAttachment({
    sourceId: EARLY_CONSTRAINTS_SOURCE_ID,
    item: buildConstraintAttachmentItem(snapshot),
  });
  await composer.focus();
  return true;
}

/** 创建 Paseo 0.19 provider_switch 时间线转换器：仅在 complete 且 truncated=true 时替换为补齐卡片。 */
export function createProviderSwitchTransformer() {
  return {
    id: PROVIDER_SWITCH_TRANSFORMER_ID,
    query: { itemType: "provider_switch" },
    transform({
      item,
      phase,
    }: {
      item: ProviderSwitchTimelineItemLike;
      phase: "streaming" | "complete";
    }) {
      if (phase !== "complete") return undefined;
      if (!item || item.type !== "provider_switch") return undefined;
      if (!item.context?.truncated) return undefined;

      return {
        items: [
          {
            type: "plugin" as const,
            kind: PROVIDER_SWITCH_LEDGER_KIND,
            version: PROVIDER_SWITCH_LEDGER_VERSION,
            data: {
              fromProvider: item.fromProvider,
              toProvider: item.toProvider,
              fromModel: item.fromModel ?? null,
              toModel: item.toModel ?? null,
              fromSessionId: item.fromSessionId ?? null,
              toSessionId: item.toSessionId ?? null,
              context: {
                includedItems: item.context.includedItems,
                truncated: item.context.truncated,
                charCount: item.context.charCount,
                budgetChars: item.context.budgetChars,
                ...(item.context.omittedReasons
                  ? { omittedReasons: item.context.omittedReasons }
                  : {}),
              },
            },
          },
        ],
      };
    },
  };
}

interface PillEntryState {
  workspaceId: string;
  agentId: string;
  registration: PluginButtonRegistrationLike;
  snapshot: ConstraintLedgerSnapshot | null;
  attached: boolean;
}

export const DEFAULT_CARD_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000, 3500];

/** 现拉指定会话的最新早期约束账本快照；宿主不支持 rpc 时返回 null。 */
export async function fetchLatestConstraintLedger(
  client: L2ClientContextLike,
  agentId: string,
): Promise<ConstraintLedgerSnapshot | null> {
  if (typeof client.rpc !== "function") return null;
  return client.rpc<{ agentId: string }, ConstraintLedgerSnapshot>(getConstraintLedgerRpc, {
    agentId,
  });
}

/**
 * 裁剪卡片点击切换附件：
 * - 若当前未挂载：强制先现拉一次最新 getConstraintLedgerRpc，若为空则不挂载并返回 emptyReason=true；
 * - 若当前已挂载：幂等移除附件并 focus()，无需阻断离线卸载。
 * - 支持传入 isCancelled() 挂载/取消守卫，在异步 RPC 返回后、写入附件与 focus() 前中止已卸载操作。
 */
export async function toggleProviderSwitchCardAttachment(params: {
  client: L2ClientContextLike;
  composer: ComposerLike;
  agentId: string;
  cachedSnapshot: ConstraintLedgerSnapshot | null;
  isCancelled?: () => boolean;
}): Promise<{
  attached: boolean;
  snapshot: ConstraintLedgerSnapshot | null;
  emptyReason: boolean;
  cancelled?: boolean;
}> {
  const { client, composer, agentId, cachedSnapshot, isCancelled } = params;
  const currentlyAttached = isConstraintAttachmentPresent(composer, agentId);
  if (isCancelled?.()) {
    return {
      attached: currentlyAttached,
      snapshot: null,
      emptyReason: false,
      cancelled: true,
    };
  }

  if (currentlyAttached) {
    const removalSnapshot: ConstraintLedgerSnapshot = cachedSnapshot ?? {
      exists: false,
      agentId,
      summary: "",
      bytes: 0,
      updatedAt: null,
    };
    const nextAttached = await toggleConstraintAttachment({
      composer,
      snapshot: removalSnapshot,
    });
    return {
      attached: nextAttached,
      snapshot: cachedSnapshot,
      emptyReason: false,
    };
  }

  const latest = await fetchLatestConstraintLedger(client, agentId);
  if (isCancelled?.()) {
    return {
      attached: isConstraintAttachmentPresent(composer, agentId),
      snapshot: null,
      emptyReason: false,
      cancelled: true,
    };
  }
  if (!latest || !latest.exists || !latest.summary.trim()) {
    return {
      attached: false,
      snapshot: latest,
      emptyReason: true,
    };
  }

  const nextAttached = await toggleConstraintAttachment({
    composer,
    snapshot: latest,
  });
  return {
    attached: nextAttached,
    snapshot: latest,
    emptyReason: false,
  };
}

export interface CardLedgerMonitor {
  start(): Promise<ConstraintLedgerSnapshot | null>;
  refreshNow(): Promise<ConstraintLedgerSnapshot | null>;
  dispose(): void;
}

/**
 * 为裁剪补齐卡片维护首读 + 空账本轻量重试 + 手动刷新串行序号守卫，
 * 防止首读早于服务端写盘导致永久无按钮，并在卸载时清理全部定时器。
 */
export function createCardLedgerMonitor(params: {
  client: L2ClientContextLike;
  agentId: string;
  retryDelaysMs?: readonly number[];
  onSnapshot: (snapshot: ConstraintLedgerSnapshot) => void;
  onLoadingChange?: (loading: boolean) => void;
}): CardLedgerMonitor {
  const {
    client,
    agentId,
    retryDelaysMs = DEFAULT_CARD_RETRY_DELAYS_MS,
    onSnapshot,
    onLoadingChange,
  } = params;

  let disposed = false;
  let requestSeq = 0;
  let retryAttempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const scheduleNextRetry = () => {
    if (disposed || retryAttempt >= retryDelaysMs.length) return;
    const delay = retryDelaysMs[retryAttempt]!;
    retryAttempt += 1;
    clearRetryTimer();
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!disposed) {
        void executeFetch(false);
      }
    }, delay);
  };

  const executeFetch = async (isInitial: boolean): Promise<ConstraintLedgerSnapshot | null> => {
    if (disposed) return null;
    if (typeof client.rpc !== "function") {
      if (isInitial) onLoadingChange?.(false);
      return null;
    }
    clearRetryTimer();
    const seq = ++requestSeq;
    if (isInitial) onLoadingChange?.(true);

    try {
      const res = await client.rpc<{ agentId: string }, ConstraintLedgerSnapshot>(getConstraintLedgerRpc, {
        agentId,
      });
      if (disposed || requestSeq !== seq) return null;
      onSnapshot(res);
      if (isInitial) onLoadingChange?.(false);
      if (!res.exists || !res.summary.trim()) {
        scheduleNextRetry();
      }
      return res;
    } catch {
      if (disposed || requestSeq !== seq) return null;
      if (isInitial) onLoadingChange?.(false);
      scheduleNextRetry();
      return null;
    }
  };

  return {
    start() {
      retryAttempt = 0;
      return executeFetch(true);
    },
    refreshNow() {
      return executeFetch(false);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      requestSeq += 1;
      clearRetryTimer();
    },
  };
}

/** 格式化常驻 Pill 文案：已挂载显示「已附早期约束」，未挂载显示「早期约束 1.8KB」。 */
export function formatComposerPillLabel(attached: boolean, bytes: number): string {
  if (attached) return "已附早期约束";
  return bytes > 0 ? `早期约束 ${formatLedgerByteSize(bytes)}` : "早期约束";
}

export interface ComposerPillController {
  syncAttachmentState(agentId: string, attached: boolean, snapshotBytes?: number): void;
  markTruncatedSwitchSeen(agentId: string): void;
  dispose(): void;
}

/**
 * 注册并维护输入框上方常驻 Pill（按 workspaceId + agentId 管理，卸载与归档时调用 registration.remove()）。
 * 若宿主不支持 addComposerPill / composers / agents 列表订阅，则安全降级为空操作。
 */
export function registerComposerLedgerPills(
  client: L2ClientContextLike,
): (() => void) & { controller?: ComposerPillController } {
  const noop = Object.assign(() => {}, {
    controller: {
      syncAttachmentState() {},
      markTruncatedSwitchSeen() {},
      dispose() {},
    },
  });

  if (
    typeof client.addComposerPill !== "function" ||
    typeof client.composers !== "function" ||
    typeof client.rpc !== "function" ||
    typeof client.paseo?.agents?.list !== "function"
  ) {
    return noop;
  }

  let disposed = false;
  const pills = new Map<string, PillEntryState>();
  const activeWorkspaces = new Map<string, string>();
  const requestSeq = new Map<string, number>();
  const truncatedAgents = new Set<string>();
  const pendingRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const cleanups: Array<() => void> = [];

  const bumpRequestSeq = (agentId: string): number => {
    const next = (requestSeq.get(agentId) ?? 0) + 1;
    requestSeq.set(agentId, next);
    return next;
  };

  const clearRefreshTimer = (agentId: string) => {
    const timer = pendingRefreshTimers.get(agentId);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingRefreshTimers.delete(agentId);
    }
  };

  const removePillRegistration = (agentId: string) => {
    const existing = pills.get(agentId);
    if (!existing) return;
    pills.delete(agentId);
    try {
      existing.registration.remove();
    } catch {
      // ignore removal errors during teardown
    }
  };

  // 归档/移除/工作区失效时：清理防抖定时器、递增序号作废在途 RPC、移出活跃工作区与 Pill 注册。
  const deactivateAgent = (agentId: string) => {
    clearRefreshTimer(agentId);
    bumpRequestSeq(agentId);
    activeWorkspaces.delete(agentId);
    truncatedAgents.delete(agentId);
    removePillRegistration(agentId);
  };

  const getActiveComposer = (agentId: string): ComposerLike | null => {
    try {
      const list = client.composers?.({ agentId }) ?? [];
      return list[0] ?? null;
    } catch {
      return null;
    }
  };

  const refreshAgentPill = async (agentId: string, workspaceId: string | null | undefined) => {
    if (disposed || !workspaceId) {
      deactivateAgent(agentId);
      return;
    }

    const prevWorkspace = activeWorkspaces.get(agentId);
    if (prevWorkspace && prevWorkspace !== workspaceId) {
      removePillRegistration(agentId);
    }
    activeWorkspaces.set(agentId, workspaceId);
    const seq = bumpRequestSeq(agentId);

    let snapshot: ConstraintLedgerSnapshot;
    try {
      snapshot = await client.rpc!<{ agentId: string }, ConstraintLedgerSnapshot>(getConstraintLedgerRpc, {
        agentId,
      });
    } catch {
      return;
    }
    if (disposed) return;
    if (requestSeq.get(agentId) !== seq || activeWorkspaces.get(agentId) !== workspaceId) {
      return;
    }

    const shouldShow = (snapshot.exists && snapshot.summary.trim().length > 0) || truncatedAgents.has(agentId);
    if (!shouldShow) {
      removePillRegistration(agentId);
      return;
    }

    const composer = getActiveComposer(agentId);
    const attached = composer ? isConstraintAttachmentPresent(composer, agentId) : false;
    const label = formatComposerPillLabel(attached, snapshot.bytes);
    const existing = pills.get(agentId);

    if (existing) {
      existing.snapshot = snapshot;
      existing.attached = attached;
      existing.registration.update({
        label,
        visible: true,
      });
      return;
    }

    const state: PillEntryState = {
      workspaceId,
      agentId,
      snapshot,
      attached,
      registration: null as unknown as PluginButtonRegistrationLike,
    };

    const registration = client.addComposerPill!({
      id: COMPOSER_LEDGER_PILL_ID,
      workspaceId,
      agentId,
      button: {
        title: "早期目标与约束",
        icon: "FileText",
        label,
        visible: true,
        behavior: {
          kind: "action",
          async onPress() {
            if (disposed || pills.get(agentId) !== state || activeWorkspaces.get(agentId) !== workspaceId) {
              return;
            }
            const targetComposer = getActiveComposer(agentId);
            if (!targetComposer) return;
            // 与后台 refreshAgentPill 共用 requestSeq，确保更早的在途后台空查回包不会误删本次点击挂载的 Pill。
            const pressSeq = bumpRequestSeq(agentId);
            let latest = state.snapshot;
            try {
              latest = await client.rpc!<
                { agentId: string },
                ConstraintLedgerSnapshot
              >(getConstraintLedgerRpc, { agentId });
              if (
                disposed ||
                pills.get(agentId) !== state ||
                activeWorkspaces.get(agentId) !== workspaceId ||
                requestSeq.get(agentId) !== pressSeq
              ) {
                return;
              }
              state.snapshot = latest;
            } catch {
              // 主动刷新失败时沿用已缓存快照作为降级兜底
            }
            if (
              disposed ||
              pills.get(agentId) !== state ||
              activeWorkspaces.get(agentId) !== workspaceId ||
              requestSeq.get(agentId) !== pressSeq
            ) {
              return;
            }
            const currentlyAttached = isConstraintAttachmentPresent(targetComposer, agentId);
            if (!currentlyAttached && (!latest || !latest.exists || !latest.summary.trim())) return;
            const snapshotForToggle: ConstraintLedgerSnapshot = latest ?? {
              exists: false,
              agentId,
              summary: "",
              bytes: 0,
              updatedAt: null,
            };
            const nextAttached = await toggleConstraintAttachment({
              composer: targetComposer,
              snapshot: snapshotForToggle,
            });
            if (
              disposed ||
              pills.get(agentId) !== state ||
              activeWorkspaces.get(agentId) !== workspaceId ||
              requestSeq.get(agentId) !== pressSeq
            ) {
              return;
            }
            state.attached = nextAttached;
            state.registration.update({
              label: formatComposerPillLabel(nextAttached, snapshotForToggle.bytes),
              visible: true,
            });
          },
        },
      },
    });

    if (disposed || requestSeq.get(agentId) !== seq || activeWorkspaces.get(agentId) !== workspaceId) {
      try {
        registration.remove();
      } catch {
        // ignore teardown errors
      }
      return;
    }
    state.registration = registration;
    pills.set(agentId, state);
  };

  const scheduleAgentRefresh = (agentId: string, workspaceId: string | null | undefined) => {
    if (disposed || !workspaceId) {
      deactivateAgent(agentId);
      return;
    }
    clearRefreshTimer(agentId);
    activeWorkspaces.set(agentId, workspaceId);
    const timer = setTimeout(() => {
      pendingRefreshTimers.delete(agentId);
      if (!disposed && activeWorkspaces.get(agentId) === workspaceId) {
        void refreshAgentPill(agentId, workspaceId);
      }
    }, AGENT_UPDATE_DEBOUNCE_MS);
    pendingRefreshTimers.set(agentId, timer);
  };

  const handleAgentUpdate = (update: AgentDirectoryUpdateLike) => {
    if (disposed) return;
    if (update.kind === "remove") {
      if (update.agentId) deactivateAgent(update.agentId);
      return;
    }
    const agent = update.agent;
    if (!agent?.id) return;
    if (agent.archivedAt) {
      deactivateAgent(agent.id);
      return;
    }
    const resolvedWorkspaceId = agent.workspaceId ?? activeWorkspaces.get(agent.id);
    if (agent.status === "idle" || update.kind === "upsert") {
      scheduleAgentRefresh(agent.id, resolvedWorkspaceId);
    }
  };

  const syncEntries = (entries: readonly AgentDirectoryEntryLike[]) => {
    const activeIds = new Set<string>();
    for (const rawEntry of entries) {
      const entry = extractAgentSnapshot(rawEntry);
      if (!entry?.id || entry.archivedAt) continue;
      activeIds.add(entry.id);
      if (entry.workspaceId) {
        void refreshAgentPill(entry.id, entry.workspaceId);
      }
    }
    const trackedIds = new Set([
      ...pills.keys(),
      ...activeWorkspaces.keys(),
      ...pendingRefreshTimers.keys(),
    ]);
    for (const trackedId of trackedIds) {
      if (!activeIds.has(trackedId)) {
        deactivateAgent(trackedId);
      }
    }
  };

  void (async () => {
    try {
      const listFn = client.paseo?.agents?.list;
      if (!listFn || disposed) return;
      const res = await listFn({ subscribe: {} });
      if (disposed) {
        void res.subscription?.release?.();
        return;
      }
      if (Array.isArray(res.entries)) {
        syncEntries(res.entries);
      }
      if (res.subscription) {
        const unsub = res.subscription.subscribe({
          snapshot(data) {
            if (!disposed && Array.isArray(data?.entries)) syncEntries(data.entries);
          },
          update(message) {
            if (disposed || !message || typeof message !== "object") return;
            if (message.type === "agent_update" && isAgentDirectoryUpdate(message.payload)) {
              handleAgentUpdate(message.payload);
            }
          },
        });
        cleanups.push(() => {
          unsub();
          void res.subscription?.release?.();
        });
      }
    } catch {
      // ignore initial list failure on unsupported/offline hosts
    }
  })();

  if (typeof client.paseo?.agents?.subscribe === "function") {
    const unsubEvent = client.paseo.agents.subscribe(handleAgentUpdate);
    cleanups.push(unsubEvent);
  }

  const controller: ComposerPillController = {
    syncAttachmentState(agentId, attached, snapshotBytes) {
      const entry = pills.get(agentId);
      if (!entry) return;
      entry.attached = attached;
      const bytes = snapshotBytes ?? entry.snapshot?.bytes ?? 0;
      entry.registration.update({
        label: formatComposerPillLabel(attached, bytes),
      });
    },
    markTruncatedSwitchSeen(agentId) {
      truncatedAgents.add(agentId);
      const ws = activeWorkspaces.get(agentId);
      if (ws) void refreshAgentPill(agentId, ws);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const timer of pendingRefreshTimers.values()) {
        clearTimeout(timer);
      }
      pendingRefreshTimers.clear();
      for (const cleanup of cleanups) {
        try {
          cleanup();
        } catch (error) {
          console.warn("[context-handoff] composer pill cleanup failed:", error);
        }
      }
      for (const agentId of [...pills.keys()]) {
        deactivateAgent(agentId);
      }
      activeWorkspaces.clear();
      requestSeq.clear();
      truncatedAgents.clear();
    },
  };

  return Object.assign(() => controller.dispose(), { controller });
}

/**
 * 统一挂载 L2 客户端四入口：+ 号附件源、Composer 常驻 Pill、provider_switch 时间线变换器、补齐卡渲染器。
 * 全部新 API 均按函数存在性动态探测并做独立 try/catch 隔离；宿主拒绝任一扩展（如 0.19.0 暂未放行 provider_switch）时
 * 仅记录单次降级告警并安全跳过，确保其余 L2 入口与核心渲染器不受影响。
 */
export function registerL2ClientContributions(
  client: L2ClientContextLike,
  CardComponent: ProviderSwitchCardComponent,
): () => void {
  const cleanups: Array<() => void> = [];

  if (typeof client.addAttachmentSource === "function") {
    try {
      const cleanup = client.addAttachmentSource(earlyConstraintsAttachmentSource);
      if (typeof cleanup === "function") cleanups.push(cleanup);
    } catch (error) {
      console.warn("[context-handoff] addAttachmentSource degraded:", error);
    }
  }

  let pillCleanup: ReturnType<typeof registerComposerLedgerPills> | undefined;
  try {
    pillCleanup = registerComposerLedgerPills(client);
    if (typeof pillCleanup === "function") cleanups.push(pillCleanup);
  } catch (error) {
    console.warn("[context-handoff] registerComposerLedgerPills degraded:", error);
  }

  if (typeof client.addTimelineTransformer === "function") {
    try {
      // Paseo 0.19.0 运行时白名单暂未放行 provider_switch，此处独立隔离异常，待 0.19.1+ 补齐后可自动恢复生效
      const cleanup = client.addTimelineTransformer(createProviderSwitchTransformer());
      if (typeof cleanup === "function") cleanups.push(cleanup);
    } catch (error) {
      console.warn("[context-handoff] addTimelineTransformer degraded:", error);
    }
  }

  if (typeof client.addTimelineRenderer === "function") {
    try {
      const cleanup = client.addTimelineRenderer({
        kind: PROVIDER_SWITCH_LEDGER_KIND,
        version: PROVIDER_SWITCH_LEDGER_VERSION,
        schema: providerSwitchLedgerDataSchema,
        Component: function ProviderSwitchCardWrapper(props: PluginTimelineItemProps<unknown>) {
          return createElement(CardComponent, {
            ...props,
            client,
            onAttachmentSync: (agentId: string, attached: boolean, bytes?: number) =>
              pillCleanup?.controller?.syncAttachmentState(agentId, attached, bytes),
            onTruncatedSwitchSeen: (agentId: string) =>
              pillCleanup?.controller?.markTruncatedSwitchSeen(agentId),
          });
        },
      });
      if (typeof cleanup === "function") cleanups.push(cleanup);
    } catch (error) {
      console.warn("[context-handoff] addTimelineRenderer degraded:", error);
    }
  }

  return () => {
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch (error) {
        console.warn("[context-handoff] L2 cleanup failed:", error);
      }
    }
  };
}
