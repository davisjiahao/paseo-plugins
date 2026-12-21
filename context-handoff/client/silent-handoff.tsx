import type { PaseoAgent, PaseoAgentUpdate } from "@getpaseo/client";
import {
  useComposer,
  useComposers,
  useSettings,
  type PluginClientContext,
  type PluginComposer,
} from "@getpaseo/plugin/client";
import { Action, useToast, type ToastApi } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, type ComponentType } from "react";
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

export const SILENT_HANDOFF_ITEM_ID = "silent-handoff-bridge";
export const SILENT_IN_PLACE_COMPOSER_ACTION_ID = "silent-in-place-handoff-action";

const ATTACHMENT_BLOCK_TOAST =
  "原地交接暂不支持携带草稿附件，请先移除附件或改用新会话";
const DISABLED_IN_PLACE_TOAST =
  "静默原地交接或 Context Handoff 插件当前已关闭，请先在设置中启用后再切换";
const MISSING_IN_PLACE_TOAST =
  "当前会话已无待执行的原地交接任务";

/** 在途 Hook 拦截宽限窗：仅覆盖 better-paseo-antigravity 回执落盘与服务端推送之间的短暂空档，超时或切换完成即恢复告警。 */
const HOOK_GRACE_BEFORE_MS = 5_000;
const HOOK_GRACE_DURATION_MS = 8_000;

export type TriggerPendingInPlaceResult =
  | { status: "dispatched" }
  | { status: "busy" }
  | { status: "disabled"; message: string; notified: boolean }
  | { status: "not_found"; message: string; notified: boolean }
  | { status: "blocked_attachments"; message: string; notified: boolean }
  | { status: "error"; message: string; notified: boolean };

/** Paseo 新版宿主 addComposerPillItem 最小局部声明（兼容 @getpaseo/plugin@0.17.5 类型）。 */
type ComposerPillItemPropsLike = { workspaceId: string; agentId: string };

export type SilentHandoffClient = Pick<
  PluginClientContext,
  "paseo" | "rpc" | "composers" | "addComposerItem"
> & {
  subscribe?: PluginClientContext["subscribe"];
  addComposerPillItem?: (contribution: {
    id: string;
    title: string;
    Component: ComponentType<ComposerPillItemPropsLike>;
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
  /** 复用同源防重入/附件守卫/草稿合并逻辑，供输入框底栏按钮或时间线就绪卡触发原地切换。 */
  triggerPendingInPlace: (agentId: string) => Promise<TriggerPendingInPlaceResult>;
  /** 复用同源防重入逻辑，忽略当前会话的待静默原地交接并弹轻提示。 */
  dismissPendingInPlace: (agentId: string) => Promise<boolean>;
  /** 判定上游 AGY 空回合告警是否应被抑制（精确匹配服务端绑定的毫秒时间戳，或 better-paseo-antigravity 处于 8s 在途宽限窗）。 */
  shouldSuppressEmptyTurnNotice: (
    agentId: string,
    noticeTimestampMs: number,
    nowMs?: number,
  ) => { suppress: boolean; recheckInMs?: number };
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
 * - 路径 B1：AGY 会话由 PreInvocation Hook 直接无感回车接管；同时在输入框底栏通过 addComposerItem 渲染原生 `<Action />` 兜底按钮（无待切返回 null 零占位）。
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
  const hookInterceptedAtMs = new Map<string, number[]>();
  const attachedKeys = new Set<string>();
  const attachingKeys = new Set<string>();
  const inFlightInPlace = new Set<string>();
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
    directComposer?: PluginComposer | null,
    directToast?: ToastApi | null,
  ): Promise<TriggerPendingInPlaceResult> => {
    const activeToast = directToast ?? toast;
    if (disposed || !pluginEnabled) {
      if (!disposed) activeToast?.show(DISABLED_IN_PLACE_TOAST, { variant: "warning" });
      return { status: "disabled", message: DISABLED_IN_PLACE_TOAST, notified: !disposed && Boolean(activeToast) };
    }
    if (inFlightInPlace.has(agentId)) return { status: "busy" };
    const entry = pendingInPlace.get(agentId);
    if (!entry || entry.sourceTurnId !== expectedTurnId) {
      notifyListeners();
      activeToast?.show(MISSING_IN_PLACE_TOAST, { variant: "warning" });
      return { status: "not_found", message: MISSING_IN_PLACE_TOAST, notified: Boolean(activeToast) };
    }
    const composer = directComposer ?? getComposer(agentId);
    // 严格拦截草稿附件，绝不静默丢弃用户已附带的附件！
    if (composer && Array.isArray(composer.attachments) && composer.attachments.length > 0) {
      activeToast?.show(ATTACHMENT_BLOCK_TOAST, { variant: "warning" });
      return { status: "blocked_attachments", message: ATTACHMENT_BLOCK_TOAST, notified: Boolean(activeToast) };
    }
    const submittedDraft = typeof composer?.prompt === "string" ? composer.prompt : "";
    const trimmedDraft = submittedDraft.trim();

    inFlightInPlace.add(agentId);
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
          notifyListeners();
        } else if (res.code === "stale_turn") {
          // 服务端回合已刷新时主动重拉快照更新本地 sourceTurnId，防止重复点击陷入 stale_turn 死循环。
          await refreshState();
        }
        activeToast?.error(res.error);
        return { status: "error", message: res.error, notified: Boolean(activeToast) };
      }

      // 仅当 RPC 成功返回且当前草稿与提交瞬间完全一致时才清空草稿，防止覆盖用户等待期间新输入的文字。
      const latestComposer = getComposer(agentId) ?? directComposer ?? null;
      if (
        submittedDraft.length > 0 &&
        latestComposer &&
        latestComposer.prompt === submittedDraft &&
        typeof latestComposer.setPrompt === "function"
      ) {
        latestComposer.setPrompt("");
      }

      pendingInPlace.delete(agentId);
      notifyListeners();
      activeToast?.show(
        trimmedDraft ? "已发起原地交接并合并发送" : "已发起原地交接并继续任务",
        { variant: "success" },
      );
      return { status: "dispatched" };
    } catch (err) {
      const message = `原地交接失败：${errMsg(err)}（草稿已保留，可重试）`;
      if (!disposed) {
        activeToast?.error(message);
      }
      return { status: "error", message, notified: !disposed && Boolean(activeToast) };
    } finally {
      inFlightInPlace.delete(agentId);
      if (!disposed) {
        notifyListeners();
      }
    }
  };

  const dismissInPlace = async (agentId: string, expectedTurnId: string): Promise<boolean> => {
    if (disposed || inFlightInPlace.has(agentId)) return false;
    const entry = pendingInPlace.get(agentId);
    if (!entry || entry.sourceTurnId !== expectedTurnId) {
      notifyListeners();
      return false;
    }
    inFlightInPlace.add(agentId);
    notifyListeners();
    try {
      const res = await client.rpc(dismissSilentInPlaceHandoffRpc, { agentId, expectedTurnId });
      if (disposed) return false;
      // 仅当服务端确认忽略成功且本地仍是同一回合时才删除条目，防止并发新回合刷新被旧忽略请求误删。
      if (res?.ok && res.dismissed) {
        if (pendingInPlace.get(agentId)?.sourceTurnId === expectedTurnId) {
          pendingInPlace.delete(agentId);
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
        notifyListeners();
      }
    }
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
      }
    }
    for (const [id, entry] of nextInPlace) {
      pendingInPlace.set(id, entry);
    }

    hookInterceptedAtMs.clear();
    if (snapshot.hookInterceptedAtMs && typeof snapshot.hookInterceptedAtMs === "object") {
      for (const [id, list] of Object.entries(snapshot.hookInterceptedAtMs)) {
        if (!Array.isArray(list)) continue;
        const cleaned = list.filter(
          (ts): ts is number => typeof ts === "number" && Number.isFinite(ts) && ts >= 0,
        );
        if (cleaned.length > 0) {
          hookInterceptedAtMs.set(id, cleaned);
        }
      }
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

  // 2) 监听 agents 目录，在新会话创建/更新时及时挂接 A1 静默上下文附件。
  const applyAgentMeta = (agent: PaseoAgent) => {
    if (disposed || !agent?.id) return;
    if (agent.archivedAt || agent.status === "closed") {
      return;
    }
    if (pendingNewSessions.has(agent.id)) {
      maybeAttachSilentContext(agent.id);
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
              if (upd.kind !== "remove") {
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

  // 3) 挂载无渲染状态桥（优先 addComposerPillItem 负责 A1 预挂附件与配置/Toast 同步），
  // 并通过 addComposerItem 在输入框底栏（紧跟 Full access 旁）挂载原生 `<Action />` 兜底按钮（无待切返回 null）。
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
    notifyListeners();
    if (active) {
      void refreshState();
    }
  };

  const hasPillItemBridge = typeof client.addComposerPillItem === "function";
  const hasComposerItemBridge = typeof client.addComposerItem === "function";

  if (hasPillItemBridge) {
    const ComposerPillSilentHandoffBridge = ({ agentId }: ComposerPillItemPropsLike) => {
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
        if (composer?.context === "agent") {
          maybeAttachSilentContext(agentId, composer);
        }
      }, [agentId, composer, composer?.attachments.length, silentActive]);

      return null;
    };

    const removePillItem = client.addComposerPillItem!({
      id: SILENT_HANDOFF_ITEM_ID,
      title: "静默交接",
      Component: ComposerPillSilentHandoffBridge,
    });
    if (typeof removePillItem === "function") cleanups.push(removePillItem);
  }

  if (hasComposerItemBridge) {
    // 注意：addComposerItem 在桌面端内联栏与移动端溢出抽屉可能双挂载，因此订阅/同步保持严格幂等无副作用。
    const SilentInPlaceComposerAction = () => {
      const [, setTick] = hooks.useState(0);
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
        const listener = () => setTick((tick) => tick + 1);
        stateListeners.add(listener);
        return () => {
          stateListeners.delete(listener);
        };
      }, []);

      hooks.useEffect(() => {
        if (hasPillItemBridge || disposed || !silentActive || composer.context !== "agent") return;
        for (const id of pendingNewSessions.keys()) {
          if (getComposer(id) === composer) {
            maybeAttachSilentContext(id, composer);
          }
        }
      }, [composer, composer.attachments.length, silentActive]);

      if (disposed || !silentActive || !pluginEnabled || composer.context !== "agent") {
        return null;
      }

      let matchedAgentId: string | null = null;
      let matchedEntry: SilentInPlaceEntry | null = null;
      for (const [id, entry] of pendingInPlace.entries()) {
        if (getComposer(id) === composer) {
          matchedAgentId = id;
          matchedEntry = entry;
          break;
        }
      }
      if (!matchedAgentId || !matchedEntry) {
        return null;
      }

      const agentId = matchedAgentId;
      const turnId = matchedEntry.sourceTurnId;
      const hasDraft = typeof composer.prompt === "string" && composer.prompt.trim().length > 0;
      const busy = inFlightInPlace.has(agentId);

      return (
        <Action
          icon="ArrowRightLeft"
          title={busy ? "切换中…" : hasDraft ? "切换并发送" : "立即切换"}
          disabled={busy}
          onPress={() => executeInPlace(agentId, turnId, composer, hostToast).then(() => undefined)}
        />
      );
    };

    const removeComposerItem = client.addComposerItem({
      id: SILENT_IN_PLACE_COMPOSER_ACTION_ID,
      Component: SilentInPlaceComposerAction,
    });
    if (typeof removeComposerItem === "function") cleanups.push(removeComposerItem);
  }

  return {
    hasPendingNewSession: (agentId: string) => pendingNewSessions.has(agentId),
    hasPendingInPlace: (agentId: string) => pendingInPlace.has(agentId),
    getPendingInPlace: (agentId: string) => pendingInPlace.get(agentId) ?? null,
    isInPlaceBusy: (agentId: string) => inFlightInPlace.has(agentId),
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
    shouldSuppressEmptyTurnNotice: (
      agentId: string,
      noticeTimestampMs: number,
      nowMs: number = Date.now(),
    ): { suppress: boolean; recheckInMs?: number } => {
      if (
        disposed ||
        !agentId ||
        !Number.isFinite(noticeTimestampMs) ||
        !Number.isFinite(nowMs)
      ) {
        return { suppress: false };
      }
      // 优先精确匹配服务端从 tailScan 绑定的误报告警毫秒时间戳（即使插件关闭或切出静默模式，已确认误报仍持续隐藏；绝不误杀哪怕晚 1ms 的真实告警）。
      const confirmedList = hookInterceptedAtMs.get(agentId);
      if (confirmedList && confirmedList.includes(Math.floor(noticeTimestampMs))) {
        return { suppress: true };
      }
      // 在途宽限窗：仅限 better-paseo-antigravity 待切记录且告警落在 8s 内时短暂抑制，并返回单次有界重检延时。
      if (pluginEnabled) {
        const pending = pendingInPlace.get(agentId);
        if (
          pending &&
          pending.hookInterceptSupported === true &&
          pending.sourceProvider === "better-paseo-antigravity"
        ) {
          const pendingCreatedAtMs = Date.parse(pending.createdAt);
          const ageMs = nowMs - noticeTimestampMs;
          if (ageMs < -HOOK_GRACE_BEFORE_MS) {
            return { suppress: false };
          }
          if (
            Number.isFinite(pendingCreatedAtMs) &&
            noticeTimestampMs >= pendingCreatedAtMs - HOOK_GRACE_BEFORE_MS &&
            ageMs < HOOK_GRACE_DURATION_MS
          ) {
            const recheckInMs = Math.min(
              HOOK_GRACE_DURATION_MS,
              Math.max(1, HOOK_GRACE_DURATION_MS - ageMs),
            );
            return { suppress: true, recheckInMs };
          }
        }
      }
      return { suppress: false };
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
      if (ownedForkCtrl) forkCtrl.dispose();
      pendingNewSessions.clear();
      pendingInPlace.clear();
      hookInterceptedAtMs.clear();
      attachedKeys.clear();
      attachingKeys.clear();
      inFlightInPlace.clear();
      stateListeners.clear();
      retiredEpochIds.clear();
      toast = null;
    },
  };
}
