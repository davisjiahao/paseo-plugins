import type { PaseoAgent, PaseoAgentUpdate } from "@getpaseo/client";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  useComposer,
  useComposers,
  useSettings,
  type PluginButtonRegistration,
  type PluginClientContext,
  type PluginComposer,
} from "@getpaseo/plugin/client";
import { Icon, useToast, type ToastApi } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, type ComponentType } from "react";
import { Pressable, Text, View } from "react-native";
import {
  dismissSilentInPlaceHandoffRpc,
  executeSilentInPlaceHandoffRpc,
  FORK_CONTEXT_SOURCE_ID,
  getSilentHandoffStateRpc,
  silentHandoffStateSubscription,
  type SilentHandoffStateSnapshot,
  type SilentInPlaceEntry,
  type SilentNewSessionEntry,
} from "../shared/rpc";
import { allowsSilentMainHandoff, contextHandoffSettings } from "../shared/settings";
import {
  createForkAttachmentController,
  type ForkAttachmentClientLike,
  type ForkAttachmentController,
} from "./fork-attachment";
import { formatCompactTokenCount } from "./layout-metrics";

export const SILENT_IN_PLACE_PILL_ID = "silent-in-place-handoff";
export const SILENT_IN_PLACE_DISMISS_PILL_ID = "silent-in-place-handoff-dismiss";
export const SILENT_HANDOFF_ITEM_ID = "silent-handoff-bridge";
export const SILENT_IN_PLACE_FOOTER_ID = "silent-in-place-handoff-footer";

const FOOTER_COMPACT_HIT_SLOP = { top: 4, bottom: 4, left: 4, right: 4 } as const;

const ATTACHMENT_BLOCK_TOAST =
  "原地交接暂不支持携带草稿附件，请先移除附件或改用新会话";
const DISABLED_IN_PLACE_TOAST =
  "静默原地交接或 Context Handoff 插件当前已关闭，请先在设置中启用后再切换";
const MISSING_IN_PLACE_TOAST =
  "当前会话已无待执行的原地交接任务";

export type TriggerPendingInPlaceResult =
  | { status: "dispatched" }
  | { status: "busy" }
  | { status: "disabled"; message: string; notified: boolean }
  | { status: "not_found"; message: string; notified: boolean }
  | { status: "blocked_attachments"; message: string; notified: boolean }
  | { status: "error"; message: string; notified: boolean };

/** Paseo 新版宿主 addComposerPillItem 最小局部声明（兼容 @getpaseo/plugin@0.17.5 类型）。 */
type ComposerPillItemPropsLike = { workspaceId: string; agentId: string };

/** Paseo 0.22.1 宿主 addChatFooterItem 最小局部声明（零修改 node_modules）。 */
export interface ChatFooterItemPropsLike {
  theme: PluginTheme;
  host: { id: string; label?: string };
  layout: { compact: boolean; platform?: string };
  agentId: string;
  openScreen?: PluginClientContext["openScreen"];
}

export type SilentHandoffClient = Pick<
  PluginClientContext,
  "paseo" | "rpc" | "composers" | "addComposerPill" | "addComposerItem"
> & {
  subscribe?: PluginClientContext["subscribe"];
  addComposerPillItem?: (contribution: {
    id: string;
    title: string;
    Component: ComponentType<ComposerPillItemPropsLike>;
  }) => () => void;
  addChatFooterItem?: (contribution: {
    id: string;
    Component: ComponentType<ChatFooterItemPropsLike>;
  }) => () => void;
};

export interface SilentHandoffControllerOptions {
  forkAttachmentController?: ForkAttachmentController;
  attachTimeoutMs?: number;
  attachRetryDelaysMs?: readonly number[];
  hooks?: {
    useComposer?: () => PluginComposer;
    useComposers?: typeof useComposers;
    useSettings?: typeof useSettings;
    useToast?: () => ToastApi;
    useEffect?: typeof useEffect;
    useState?: typeof useState;
  };
}

export interface SilentHandoffController {
  hasPendingNewSession: (agentId: string) => boolean;
  hasPendingInPlace: (agentId: string) => boolean;
  getPendingInPlace: (agentId: string) => SilentInPlaceEntry | null;
  isInPlaceBusy: (agentId: string) => boolean;
  hasChatFooter: () => boolean;
  /** 复用同源防重入/附件守卫/草稿合并逻辑，供底部条或时间线就绪卡触发原地切换。 */
  triggerPendingInPlace: (agentId: string) => Promise<TriggerPendingInPlaceResult>;
  /** 复用同源防重入逻辑，忽略当前会话的待静默原地交接并弹轻提示。 */
  dismissPendingInPlace: (agentId: string) => Promise<boolean>;
  hasSynced: () => boolean;
  subscribeState: (listener: () => void) => () => void;
  refreshState: () => Promise<void>;
  dispose: () => void;
}

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * 注册主会话双路径静默交接客户端控制器（零轮询定时器、零 Node 依赖）：
 * - 通过 subscription（降级 initial RPC）接收服务端 pendingSilentNewSession / pendingSilentInPlace 快照；
 * - 路径 A1：在目标新会话 composer 就绪或后续点开时自动预挂接上下文快照附件（按 item.id 幂等去重、绝不覆盖草稿、绝不抢焦点）；
 * - 路径 B1：在原会话输入框上方挂载「原地交接并发送 / 原地交接并继续」与「忽略」Pill，执行前校验草稿附件防丢、成功后比对原草稿防覆盖。
 */
export function registerSilentHandoffContributions(
  client: SilentHandoffClient,
  options?: SilentHandoffControllerOptions,
): SilentHandoffController {
  let disposed = false;
  let pluginEnabled = true;
  let synced = false;
  let appliedEpochId: string | null = null;
  let appliedRevision = -1;
  const retiredEpochIds = new Set<string>();
  let toast: ToastApi | null = null;

  const ownedForkCtrl = !options?.forkAttachmentController;
  const forkCtrl =
    options?.forkAttachmentController ??
    createForkAttachmentController(client as unknown as ForkAttachmentClientLike);

  const pendingNewSessions = new Map<string, SilentNewSessionEntry>();
  const pendingInPlace = new Map<string, SilentInPlaceEntry>();
  const agentWorkspaces = new Map<string, string>();
  const attachedKeys = new Set<string>();
  const attachingKeys = new Set<string>();
  const inFlightInPlace = new Set<string>();
  const pills = new Map<
    string,
    { workspaceId: string; action: PluginButtonRegistration; dismiss: PluginButtonRegistration }
  >();
  const stateListeners = new Set<() => void>();
  const cleanups: Array<() => void> = [];

  const notifyListeners = () => {
    for (const listener of [...stateListeners]) {
      try {
        listener();
      } catch {
        // 忽略单个监听者异常
      }
    }
  };

  const getComposer = (agentId: string): PluginComposer | null => {
    try {
      return typeof client.composers === "function" ? (client.composers({ agentId })[0] ?? null) : null;
    } catch {
      return null;
    }
  };

  const removePills = (agentId: string) => {
    const pair = pills.get(agentId);
    if (!pair) return;
    pills.delete(agentId);
    try {
      pair.action.remove();
    } catch {
      /* ignore */
    }
    try {
      pair.dismiss.remove();
    } catch {
      /* ignore */
    }
  };

  const maybeAttachSilentContext = (agentId: string, directComposer?: PluginComposer | null) => {
    if (disposed || !pluginEnabled) return;
    const entry = pendingNewSessions.get(agentId);
    if (!entry) return;
    const dedupeKey = `${agentId}:${entry.attachmentItem.id}`;
    const composer = directComposer ?? getComposer(agentId);
    if (
      composer &&
      Array.isArray(composer.attachments) &&
      composer.attachments.some(
        (att) => att.sourceId === FORK_CONTEXT_SOURCE_ID && att.item?.id === entry.attachmentItem.id,
      )
    ) {
      attachedKeys.add(dedupeKey);
      return;
    }
    if (attachedKeys.has(dedupeKey) || attachingKeys.has(dedupeKey)) return;
    attachingKeys.add(dedupeKey);
    void forkCtrl
      .scheduleForkComposerAttachment(agentId, entry.attachmentItem, {
        // 严格只预挂附件，绝不传 draftText、绝不抢焦点。
        shouldFocus: () => false,
        ...(options?.attachTimeoutMs !== undefined ? { timeoutMs: options.attachTimeoutMs } : {}),
        ...(options?.attachRetryDelaysMs !== undefined ? { retryDelaysMs: options.attachRetryDelaysMs } : {}),
      })
      .then((res) => {
        if (res.attachmentAdded || res.status === "attached" || res.status === "attached_unfocused") {
          attachedKeys.add(dedupeKey);
        }
      })
      .catch(() => {
        // 挂接失败静默降级，用户点开新会话重挂桥或通过 + -> Fork 上下文快照兜底
      })
      .finally(() => {
        attachingKeys.delete(dedupeKey);
      });
  };

  const executeInPlace = async (
    agentId: string,
    expectedTurnId: string,
  ): Promise<TriggerPendingInPlaceResult> => {
    if (disposed || !pluginEnabled) {
      if (!disposed) toast?.show(DISABLED_IN_PLACE_TOAST, { variant: "warning" });
      return { status: "disabled", message: DISABLED_IN_PLACE_TOAST, notified: !disposed && Boolean(toast) };
    }
    if (inFlightInPlace.has(agentId)) return { status: "busy" };
    const entry = pendingInPlace.get(agentId);
    if (!entry || entry.sourceTurnId !== expectedTurnId) {
      syncInPlacePills(agentId);
      toast?.show(MISSING_IN_PLACE_TOAST, { variant: "warning" });
      return { status: "not_found", message: MISSING_IN_PLACE_TOAST, notified: Boolean(toast) };
    }
    const composer = getComposer(agentId);
    // 严格拦截草稿附件，绝不静默丢弃用户已附带的附件！
    if (composer && Array.isArray(composer.attachments) && composer.attachments.length > 0) {
      toast?.show(ATTACHMENT_BLOCK_TOAST, { variant: "warning" });
      return { status: "blocked_attachments", message: ATTACHMENT_BLOCK_TOAST, notified: Boolean(toast) };
    }
    const submittedDraft = typeof composer?.prompt === "string" ? composer.prompt : "";
    const trimmedDraft = submittedDraft.trim();

    inFlightInPlace.add(agentId);
    syncInPlacePills(agentId, composer ?? undefined);
    notifyListeners();
    try {
      const res = await client.rpc(executeSilentInPlaceHandoffRpc, {
        agentId,
        ...(trimmedDraft ? { userMessage: trimmedDraft } : {}),
        expectedTurnId,
      });
      if (disposed) {
        return { status: "disabled", message: DISABLED_IN_PLACE_TOAST, notified: false };
      }
      if (!res.ok) {
        if (res.code === "not_found" || res.code === "archived" || res.code === "provider_changed") {
          pendingInPlace.delete(agentId);
          removePills(agentId);
          notifyListeners();
        }
        toast?.error(res.error);
        return { status: "error", message: res.error, notified: Boolean(toast) };
      }

      // 仅当 RPC 成功返回且当前草稿与提交瞬间完全一致时才清空草稿，防止覆盖用户等待期间新输入的文字。
      const latestComposer = getComposer(agentId);
      if (
        submittedDraft.length > 0 &&
        latestComposer &&
        latestComposer.prompt === submittedDraft &&
        typeof latestComposer.setPrompt === "function"
      ) {
        latestComposer.setPrompt("");
      }

      pendingInPlace.delete(agentId);
      removePills(agentId);
      notifyListeners();
      toast?.show(
        trimmedDraft ? "已发起原地交接并合并发送" : "已发起原地交接并继续任务",
        { variant: "success" },
      );
      return { status: "dispatched" };
    } catch (err) {
      const message = `原地交接失败：${errMsg(err)}（草稿已保留，可重试）`;
      if (!disposed) {
        toast?.error(message);
      }
      return { status: "error", message, notified: !disposed && Boolean(toast) };
    } finally {
      inFlightInPlace.delete(agentId);
      if (!disposed) {
        syncInPlacePills(agentId);
        notifyListeners();
      }
    }
  };

  let usesChatFooter = typeof client.addChatFooterItem === "function";

  const dismissInPlace = async (agentId: string, expectedTurnId: string): Promise<boolean> => {
    if (disposed || inFlightInPlace.has(agentId)) return false;
    const entry = pendingInPlace.get(agentId);
    if (!entry || entry.sourceTurnId !== expectedTurnId) {
      syncInPlacePills(agentId);
      return false;
    }
    inFlightInPlace.add(agentId);
    syncInPlacePills(agentId);
    notifyListeners();
    try {
      const res = await client.rpc(dismissSilentInPlaceHandoffRpc, { agentId, expectedTurnId });
      if (disposed) return false;
      // 仅当服务端确认忽略成功且本地仍是同一回合时才删除条目，防止并发新回合刷新被旧忽略请求误删。
      if (res?.ok && res.dismissed) {
        if (pendingInPlace.get(agentId)?.sourceTurnId === expectedTurnId) {
          pendingInPlace.delete(agentId);
          removePills(agentId);
        }
        toast?.show("已忽略本次待切交接", { variant: "info" });
        return true;
      }
      return false;
    } catch (err) {
      if (!disposed) {
        toast?.error(`忽略原地交接失败：${errMsg(err)}`);
      }
      return false;
    } finally {
      inFlightInPlace.delete(agentId);
      if (!disposed) {
        syncInPlacePills(agentId);
        notifyListeners();
      }
    }
  };

  const syncInPlacePills = (agentId: string, directComposer?: PluginComposer) => {
    // 宿主支持 addChatFooterItem 时由聊天底部直达条唯一承载，不再重复挂 ComposerPill 以免挤爆移动端输入框上方 Pill 栏。
    if (usesChatFooter || disposed || !pluginEnabled || typeof client.addComposerPill !== "function") {
      removePills(agentId);
      return;
    }
    const entry = pendingInPlace.get(agentId);
    const workspaceId = agentWorkspaces.get(agentId);
    if (!entry || !workspaceId) {
      removePills(agentId);
      return;
    }
    const composer = directComposer ?? getComposer(agentId);
    const hasDraftText = typeof composer?.prompt === "string" && composer.prompt.trim().length > 0;
    const busy = inFlightInPlace.has(agentId);
    const label = busy
      ? "原地交接中…"
      : hasDraftText
        ? "原地交接并发送"
        : "原地交接并继续";
    const title = hasDraftText
      ? `合并当前草稿并原地交接至 ${entry.targetProviderModel}`
      : `原地交接至 ${entry.targetProviderModel} 并继续未完任务`;
    const turnId = entry.sourceTurnId;

    const actionBehavior = {
      kind: "action" as const,
      onPress: () => {
        void executeInPlace(agentId, turnId);
      },
    };
    const dismissBehavior = {
      kind: "action" as const,
      onPress: () => {
        void dismissInPlace(agentId, turnId);
      },
    };

    const existing = pills.get(agentId);
    if (existing && existing.workspaceId === workspaceId) {
      existing.action.update({
        title,
        icon: "ArrowRightLeft",
        label,
        visible: true,
        disabled: busy,
        behavior: actionBehavior,
      });
      existing.dismiss.update({
        visible: !busy,
        disabled: busy,
        behavior: dismissBehavior,
      });
      return;
    }

    removePills(agentId);
    const action = client.addComposerPill({
      id: SILENT_IN_PLACE_PILL_ID,
      workspaceId,
      agentId,
      button: {
        title,
        icon: "ArrowRightLeft",
        label,
        visible: true,
        disabled: busy,
        behavior: actionBehavior,
      },
    });
    const dismiss = client.addComposerPill({
      id: SILENT_IN_PLACE_DISMISS_PILL_ID,
      workspaceId,
      agentId,
      button: {
        title: "忽略本次原地交接",
        icon: "X",
        label: "忽略",
        visible: !busy,
        disabled: busy,
        behavior: dismissBehavior,
      },
    });
    if (disposed) {
      action.remove();
      dismiss.remove();
      return;
    }
    pills.set(agentId, { workspaceId, action, dismiss });
  };

  const applySnapshot = (snapshot: SilentHandoffStateSnapshot) => {
    if (disposed) return;
    if (retiredEpochIds.has(snapshot.epochId)) {
      return;
    }
    if (appliedEpochId !== null) {
      if (snapshot.epochId === appliedEpochId) {
        if (snapshot.revision < appliedRevision) {
          return;
        }
      } else {
        // 服务端热重载或重启产生新 epoch 时退休旧 epoch 并切换基线。
        if (retiredEpochIds.size >= 32) {
          const oldest = retiredEpochIds.values().next().value;
          if (oldest) retiredEpochIds.delete(oldest);
        }
        retiredEpochIds.add(appliedEpochId);
      }
    }
    appliedEpochId = snapshot.epochId;
    appliedRevision = snapshot.revision;
    synced = true;

    const nextNew = new Map<string, SilentNewSessionEntry>();
    for (const entry of snapshot.pendingNewSessions) {
      nextNew.set(entry.successorId, entry);
    }
    for (const oldId of [...pendingNewSessions.keys()]) {
      if (!nextNew.has(oldId)) {
        pendingNewSessions.delete(oldId);
      }
    }
    for (const [id, entry] of nextNew) {
      pendingNewSessions.set(id, entry);
      maybeAttachSilentContext(id);
    }

    const nextInPlace = new Map<string, SilentInPlaceEntry>();
    for (const entry of snapshot.pendingInPlace) {
      nextInPlace.set(entry.agentId, entry);
    }
    for (const oldId of [...pendingInPlace.keys()]) {
      if (!nextInPlace.has(oldId)) {
        pendingInPlace.delete(oldId);
        removePills(oldId);
      }
    }
    for (const [id, entry] of nextInPlace) {
      pendingInPlace.set(id, entry);
      syncInPlacePills(id);
    }

    notifyListeners();
  };

  const refreshState = async () => {
    if (disposed || typeof client.rpc !== "function") return;
    try {
      const snapshot = await client.rpc(getSilentHandoffStateRpc, {});
      applySnapshot(snapshot);
    } catch {
      // 宿主离线或未就绪时安全静默，等待后续事件恢复
    }
  };

  // 1) 首选实时订阅推送；无论是否支持 subscribe，均同步做一次初始 RPC 拉取确保冷启动/刷新立即可用，
  // 并依赖 (epochId, revision) 单调版本校验彻底防止初始 RPC 与订阅初始事件反序覆盖。
  if (typeof client.subscribe === "function") {
    try {
      const subHandle = client.subscribe(silentHandoffStateSubscription, {}, (snapshot) => {
        applySnapshot(snapshot);
      });
      cleanups.push(() => {
        try {
          subHandle();
        } catch {
          /* ignore */
        }
      });
    } catch {
      // 订阅不可用时回退初始 RPC 与 agent 目录事件触发
    }
  }
  void refreshState();

  // 2) 监听 agents 目录获取各会话 workspaceId，并在新会话创建/更新时及时挂接附件或同步 Pill。
  const applyAgentMeta = (agent: PaseoAgent) => {
    if (disposed || !agent?.id) return;
    if (agent.archivedAt || agent.status === "closed") {
      agentWorkspaces.delete(agent.id);
      removePills(agent.id);
      return;
    }
    if (agent.workspaceId) {
      agentWorkspaces.set(agent.id, agent.workspaceId);
    }
    if (pendingNewSessions.has(agent.id)) {
      maybeAttachSilentContext(agent.id);
    }
    if (pendingInPlace.has(agent.id)) {
      syncInPlacePills(agent.id);
    }
  };

  if (typeof client.paseo?.agents?.list === "function") {
    void client.paseo.agents
      .list({ subscribe: {} })
      .then((res) => {
        if (disposed) {
          void res.subscription?.release?.();
          return;
        }
        for (const { agent } of res.entries) {
          applyAgentMeta(agent);
        }
        if (res.subscription) {
          const unsub = res.subscription.subscribe({
            snapshot: (data) => {
              if (disposed) return;
              for (const { agent } of data.entries) applyAgentMeta(agent);
            },
            update: (msg) => {
              if (disposed || msg.type !== "agent_update") return;
              const upd = msg.payload as PaseoAgentUpdate;
              if (upd.kind === "remove") {
                agentWorkspaces.delete(upd.agentId);
                removePills(upd.agentId);
              } else {
                applyAgentMeta(upd.agent);
              }
            },
          });
          cleanups.push(() => {
            unsub();
            void res.subscription?.release?.();
          });
        }
      })
      .catch(() => {
        /* 离线或受限宿主安全静默 */
      });
  }

  // 3) 挂载无渲染 composer 桥：优先 addComposerPillItem + useComposers({ agentId })，兼容降级 addComposerItem；
  // 若宿主支持 addChatFooterItem，则挂载聊天底部直达「切换并发送」交互条并停用 ComposerPill。
  const hooks = {
    useComposer: options?.hooks?.useComposer ?? useComposer,
    useComposers: options?.hooks?.useComposers ?? useComposers,
    useSettings: options?.hooks?.useSettings ?? useSettings,
    useToast: options?.hooks?.useToast ?? useToast,
    useEffect: options?.hooks?.useEffect ?? useEffect,
    useState: options?.hooks?.useState ?? useState,
  };

  const syncRuntimeContext = (hostToast: ToastApi, active: boolean) => {
    toast = hostToast;
    if (pluginEnabled === active) return;
    pluginEnabled = active;
    if (!active) {
      for (const id of [...pills.keys()]) removePills(id);
      notifyListeners();
    } else {
      for (const id of pendingInPlace.keys()) syncInPlacePills(id);
      notifyListeners();
      void refreshState();
    }
  };

  const hasPillItemBridge = typeof client.addComposerPillItem === "function";
  const hasComposerItemBridge = typeof client.addComposerItem === "function";
  if (hasPillItemBridge) {
    const ComposerPillSilentHandoffBridge = ({ workspaceId, agentId }: ComposerPillItemPropsLike) => {
      const composers = hooks.useComposers({ agentId });
      const composer = composers[0] ?? null;
      const settings = hooks.useSettings(contextHandoffSettings);
      const hostToast = hooks.useToast();
      const silentActive =
        settings.status === "ready"
          ? settings.values.enabled && allowsSilentMainHandoff(settings.values)
          : true;

      hooks.useEffect(() => {
        syncRuntimeContext(hostToast, silentActive);
      }, [hostToast, silentActive]);

      hooks.useEffect(() => {
        if (disposed || !agentId) return;
        if (workspaceId) agentWorkspaces.set(agentId, workspaceId);
        if (composer?.context === "agent") {
          maybeAttachSilentContext(agentId, composer);
          syncInPlacePills(agentId, composer);
        }
      }, [agentId, workspaceId, composer, composer?.prompt, composer?.attachments.length, silentActive]);

      return null;
    };

    const removePillItem = client.addComposerPillItem!({
      id: SILENT_HANDOFF_ITEM_ID,
      title: "静默交接",
      Component: ComposerPillSilentHandoffBridge,
    });
    if (typeof removePillItem === "function") cleanups.push(removePillItem);
  } else if (hasComposerItemBridge) {
    const ComposerSilentHandoffBridge = () => {
      const composer = hooks.useComposer();
      const settings = hooks.useSettings(contextHandoffSettings);
      const hostToast = hooks.useToast();
      const silentActive =
        settings.status === "ready"
          ? settings.values.enabled && allowsSilentMainHandoff(settings.values)
          : true;

      hooks.useEffect(() => {
        syncRuntimeContext(hostToast, silentActive);
      }, [hostToast, silentActive]);

      hooks.useEffect(() => {
        if (disposed || composer.context !== "agent") return;
        for (const id of pendingNewSessions.keys()) {
          if (getComposer(id) === composer) {
            maybeAttachSilentContext(id, composer);
          }
        }
        for (const id of pendingInPlace.keys()) {
          if (getComposer(id) === composer) {
            syncInPlacePills(id, composer);
          }
        }
      }, [composer, composer.prompt, composer.attachments.length, silentActive]);

      return null;
    };

    const removeItem = client.addComposerItem({
      id: SILENT_HANDOFF_ITEM_ID,
      Component: ComposerSilentHandoffBridge,
    });
    if (typeof removeItem === "function") cleanups.push(removeItem);
  }

  if (usesChatFooter) {
    const SilentInPlaceChatFooter = ({ theme, layout, agentId }: ChatFooterItemPropsLike) => {
      const [, setTick] = hooks.useState(0);
      const composers = hooks.useComposers({ agentId });
      const composer = composers[0] ?? null;
      const settings = hooks.useSettings(contextHandoffSettings);
      const hostToast = hooks.useToast();
      const silentActive =
        settings.status === "ready"
          ? settings.values.enabled && allowsSilentMainHandoff(settings.values)
          : true;

      hooks.useEffect(() => {
        syncRuntimeContext(hostToast, silentActive);
      }, [hostToast, silentActive]);

      hooks.useEffect(() => {
        const listener = () => setTick((tick) => tick + 1);
        stateListeners.add(listener);
        return () => {
          stateListeners.delete(listener);
        };
      }, []);

      if (disposed || !silentActive || !pluginEnabled || !agentId) {
        return null;
      }
      const entry = pendingInPlace.get(agentId);
      if (!entry) {
        return null;
      }

      const compact = Boolean(layout?.compact);
      const colors = theme.colors;
      const usedLabel = formatCompactTokenCount(entry.usedTokens);
      const draftText = typeof composer?.prompt === "string" ? composer.prompt : "";
      const hasDraft = draftText.trim().length > 0;
      const busy = inFlightInPlace.has(agentId);
      const turnId = entry.sourceTurnId;

      const hintText = hasDraft
        ? compact
          ? `${usedLabel} 已备 · 携当前输入切换`
          : `${usedLabel} 摘要已备 · 携带当前输入合为一轮`
        : compact
          ? `${usedLabel} 已备 · 打字后点切换`
          : `${usedLabel} 摘要已备 · 输入新消息后点「切换并发送」合为一轮`;
      const primaryLabel = busy
        ? "切换中…"
        : hasDraft
          ? "切换并发送"
          : "立即切换";
      const primaryA11yLabel = hasDraft ? "切换并发送" : "立即切换";
      const buttonHitSlop = compact ? FOOTER_COMPACT_HIT_SLOP : undefined;

      return (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: compact ? 6 : 10,
            paddingHorizontal: compact ? 10 : 12,
            paddingVertical: compact ? 6 : 7,
            borderTopWidth: 1,
            borderTopColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <View
            style={{
              flex: 1,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              minWidth: 0,
            }}
          >
            <Icon name="ArrowRightLeft" size={14} color={colors.accent} />
            <Text
              style={{
                flex: 1,
                color: colors.foreground,
                fontSize: 12,
                lineHeight: 16,
                fontWeight: "500",
              }}
              numberOfLines={1}
              ellipsizeMode="tail"
            >
              {hintText}
            </Text>
          </View>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: compact ? 6 : 8,
              flexShrink: 0,
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={primaryA11yLabel}
              hitSlop={buttonHitSlop}
              disabled={busy}
              onPress={() => {
                void executeInPlace(agentId, turnId);
              }}
              style={{
                minHeight: compact ? 36 : 28,
                justifyContent: "center",
                alignItems: "center",
                paddingHorizontal: compact ? 10 : 12,
                paddingVertical: compact ? 6 : 4,
                borderRadius: 6,
                backgroundColor: colors.accent,
                opacity: busy ? 0.6 : 1,
              }}
            >
              <Text
                style={{
                  color: colors.accentForeground,
                  fontSize: 12,
                  fontWeight: "600",
                }}
                numberOfLines={1}
                ellipsizeMode="tail"
              >
                {primaryLabel}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="忽略本次待切交接"
              hitSlop={buttonHitSlop}
              disabled={busy}
              onPress={() => {
                void dismissInPlace(agentId, turnId);
              }}
              style={{
                minHeight: compact ? 36 : 28,
                justifyContent: "center",
                alignItems: "center",
                paddingHorizontal: compact ? 8 : 10,
                paddingVertical: compact ? 6 : 4,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface0,
                opacity: busy ? 0.6 : 1,
              }}
            >
              <Text
                style={{
                  color: colors.foreground,
                  fontSize: 12,
                  fontWeight: "500",
                }}
                numberOfLines={1}
                ellipsizeMode="tail"
              >
                忽略
              </Text>
            </Pressable>
          </View>
        </View>
      );
    };

    try {
      const removeFooter = client.addChatFooterItem!({
        id: SILENT_IN_PLACE_FOOTER_ID,
        Component: SilentInPlaceChatFooter,
      });
      if (typeof removeFooter === "function") cleanups.push(removeFooter);
    } catch (error) {
      // 宿主 addChatFooterItem 注册异常时安全回退到 ComposerPill，不影响整个静默交接控制器。
      usesChatFooter = false;
      console.warn("[context-handoff] addChatFooterItem degraded to composer pills:", error);
      for (const id of pendingInPlace.keys()) syncInPlacePills(id);
    }
  }

  return {
    hasPendingNewSession: (agentId: string) => pendingNewSessions.has(agentId),
    hasPendingInPlace: (agentId: string) => pendingInPlace.has(agentId),
    getPendingInPlace: (agentId: string) => pendingInPlace.get(agentId) ?? null,
    isInPlaceBusy: (agentId: string) => inFlightInPlace.has(agentId),
    hasChatFooter: () => usesChatFooter,
    triggerPendingInPlace: async (agentId: string): Promise<TriggerPendingInPlaceResult> => {
      if (disposed || !pluginEnabled) {
        if (!disposed) toast?.show(DISABLED_IN_PLACE_TOAST, { variant: "warning" });
        return { status: "disabled", message: DISABLED_IN_PLACE_TOAST, notified: !disposed && Boolean(toast) };
      }
      let entry = pendingInPlace.get(agentId);
      if (!entry && !synced) {
        await refreshState();
        if (disposed || !pluginEnabled) {
          if (!disposed) toast?.show(DISABLED_IN_PLACE_TOAST, { variant: "warning" });
          return { status: "disabled", message: DISABLED_IN_PLACE_TOAST, notified: !disposed && Boolean(toast) };
        }
        entry = pendingInPlace.get(agentId);
      }
      if (!entry) {
        notifyListeners();
        toast?.show(MISSING_IN_PLACE_TOAST, { variant: "warning" });
        return { status: "not_found", message: MISSING_IN_PLACE_TOAST, notified: Boolean(toast) };
      }
      return await executeInPlace(agentId, entry.sourceTurnId);
    },
    dismissPendingInPlace: async (agentId: string): Promise<boolean> => {
      if (disposed) return false;
      let entry = pendingInPlace.get(agentId);
      if (!entry && !synced) {
        await refreshState();
        if (disposed) return false;
        entry = pendingInPlace.get(agentId);
      }
      if (!entry) return false;
      return await dismissInPlace(agentId, entry.sourceTurnId);
    },
    hasSynced: () => synced,
    subscribeState: (listener: () => void) => {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    refreshState,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const cleanup of cleanups) {
        try {
          cleanup();
        } catch {
          /* ignore */
        }
      }
      cleanups.length = 0;
      for (const id of [...pills.keys()]) removePills(id);
      if (ownedForkCtrl) forkCtrl.dispose();
      pendingNewSessions.clear();
      pendingInPlace.clear();
      agentWorkspaces.clear();
      attachedKeys.clear();
      attachingKeys.clear();
      inFlightInPlace.clear();
      stateListeners.clear();
      retiredEpochIds.clear();
      toast = null;
    },
  };
}
