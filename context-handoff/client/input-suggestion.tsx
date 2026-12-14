import type { PaseoAgent, PaseoAgentUpdate } from "@getpaseo/client";
import type { PluginAttachmentItem } from "@getpaseo/plugin";
import {
  useComposer,
  useComposers,
  useSettings,
  type PluginButtonRegistration,
  type PluginClientContext,
  type PluginComposer,
} from "@getpaseo/plugin/client";
import { useToast, type ToastApi } from "@getpaseo/plugin/client/ui";
import { useEffect, type ComponentType } from "react";
import {
  estimateIdleMinutes,
  evaluateInputSuggestion,
  isEligibleTopLevelSuggestionAgent,
  normalizeDraftKey,
  type InputSuggestionDecision,
  type InputSuggestionKind,
} from "../shared/input-suggestion";
import { triggerManualHandoffRpc } from "../shared/rpc";
import { contextHandoffSettings } from "../shared/settings";
import {
  createForkAttachmentController,
  type ForkAttachmentClientLike,
  type ForkAttachmentController,
} from "./fork-attachment";

export const INPUT_SUGGESTION_PILL_ID = "input-suggestion";
export const INPUT_SUGGESTION_DISMISS_PILL_ID = "input-suggestion-dismiss";
export const INPUT_SUGGESTION_ITEM_ID = "input-suggestion-bridge";

/** Paseo 新版宿主 addComposerPillItem 最小局部声明（兼容 @getpaseo/plugin@0.17.5 类型）。 */
type ComposerPillItemPropsLike = { workspaceId: string; agentId: string };

export type InputSuggestionClient = Pick<
  PluginClientContext,
  "paseo" | "rpc" | "composers" | "addComposerPill" | "addComposerItem"
> & {
  addComposerPillItem?: (contribution: {
    id: string;
    title: string;
    Component: ComponentType<ComposerPillItemPropsLike>;
  }) => () => void;
};

export interface InputSuggestionOptions {
  forkAttachmentController?: ForkAttachmentController;
  now?: () => number;
  draftTimeoutMs?: number;
  draftRetryDelaysMs?: readonly number[];
  hooks?: {
    useComposer?: () => PluginComposer;
    useComposers?: typeof useComposers;
    useSettings?: typeof useSettings;
    useToast?: () => ToastApi;
    useEffect?: typeof useEffect;
  };
}

interface ExpectedSuggestion {
  draftKey: string;
  kind: InputSuggestionKind;
}

interface ActiveSuggestion {
  workspaceId: string;
  draftKey: string;
  decision: InputSuggestionDecision;
  busy: boolean;
}

const ICONS = {
  new: "MessageSquarePlus",
  fork: "GitFork",
  handoff: "ArrowRightLeft",
} as const;

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * 注册第一期纯本地输入建议贡献：
 * - 单路监听 paseo.agents.list({ subscribe: {} }) 读取强类型 PaseoAgent（含 lastUsage / updatedAt）；
 * - 经 addComposerItem 无渲染桥同步 useComposer / useSettings / useToast；
 * - 经 addComposerPill 展示主建议与忽略按钮，复用 forkAttachmentController 完成草稿填充与摘要挂载。
 */
export function registerInputSuggestionContributions(
  client: InputSuggestionClient,
  options?: InputSuggestionOptions,
): () => void {
  const hasPillItemBridge = typeof client.addComposerPillItem === "function";
  const hasComposerItemBridge = typeof client.addComposerItem === "function";
  if (
    typeof client.addComposerPill !== "function" ||
    typeof client.composers !== "function" ||
    (!hasPillItemBridge && !hasComposerItemBridge)
  ) {
    return () => {};
  }

  let disposed = false;
  let pluginEnabled = false;
  let toast: ToastApi | null = null;
  const nowFn = options?.now ?? (() => Date.now());
  const ownedForkCtrl = !options?.forkAttachmentController;
  const forkCtrl =
    options?.forkAttachmentController ??
    createForkAttachmentController(client as unknown as ForkAttachmentClientLike);

  const agents = new Map<string, PaseoAgent>();
  const dismissedDraft = new Map<string, string>();
  const active = new Map<string, ActiveSuggestion>();
  const pills = new Map<
    string,
    { workspaceId: string; action: PluginButtonRegistration; dismiss: PluginButtonRegistration }
  >();
  const inFlight = new Set<string>();
  const inFlightAborts = new Map<string, AbortController>();
  const acceptGen = new Map<string, number>();
  const cleanups: Array<() => void> = [];

  const abortInFlight = (agentId?: string) => {
    if (agentId !== undefined) {
      const ctrl = inFlightAborts.get(agentId);
      if (ctrl) {
        inFlightAborts.delete(agentId);
        ctrl.abort();
      }
      return;
    }
    for (const ctrl of [...inFlightAborts.values()]) ctrl.abort();
    inFlightAborts.clear();
  };

  const getComposer = (agentId: string): PluginComposer | null => {
    try {
      return client.composers({ agentId })[0] ?? null;
    } catch {
      return null;
    }
  };

  const clearAgent = (agentId: string, dropSnapshot = false) => {
    active.delete(agentId);
    const pair = pills.get(agentId);
    if (pair) {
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
    }
    if (dropSnapshot) {
      acceptGen.set(agentId, (acceptGen.get(agentId) ?? 0) + 1);
      abortInFlight(agentId);
      agents.delete(agentId);
      dismissedDraft.delete(agentId);
    }
  };

  const dismissAgent = (agentId: string, expectedDraftKey: string) => {
    if (disposed || !pluginEnabled || inFlight.has(agentId)) return;
    const liveKey = normalizeDraftKey(getComposer(agentId)?.prompt ?? "");
    if (!liveKey || liveKey !== expectedDraftKey) {
      evaluateAgent(agentId);
      return;
    }
    dismissedDraft.set(agentId, expectedDraftKey);
    clearAgent(agentId);
  };

  const syncPills = (agentId: string, state: ActiveSuggestion) => {
    const title = `${state.decision.actionLabel} · ${state.decision.hint}`;
    const label = state.busy ? `${state.decision.actionLabel}中…` : state.decision.shortLabel;
    // 按钮闭包精确绑定用户当时看到的草稿与动作；同按钮 update 同步替换 behavior 防止旧闭包残留。
    const expected: ExpectedSuggestion = { draftKey: state.draftKey, kind: state.decision.kind };
    const actionBehavior = {
      kind: "action" as const,
      onPress: () => acceptAgent(agentId, expected),
    };
    const dismissBehavior = {
      kind: "action" as const,
      onPress: () => dismissAgent(agentId, state.draftKey),
    };
    const existing = pills.get(agentId);
    if (existing && existing.workspaceId === state.workspaceId) {
      existing.action.update({
        title,
        icon: ICONS[state.decision.kind],
        label,
        visible: true,
        disabled: state.busy,
        behavior: actionBehavior,
      });
      existing.dismiss.update({
        visible: !state.busy,
        disabled: state.busy,
        behavior: dismissBehavior,
      });
      return;
    }
    clearAgent(agentId);
    active.set(agentId, state);
    const action = client.addComposerPill({
      id: INPUT_SUGGESTION_PILL_ID,
      workspaceId: state.workspaceId,
      agentId,
      button: {
        title,
        icon: ICONS[state.decision.kind],
        label,
        visible: true,
        disabled: state.busy,
        behavior: actionBehavior,
      },
    });
    const dismiss = client.addComposerPill({
      id: INPUT_SUGGESTION_DISMISS_PILL_ID,
      workspaceId: state.workspaceId,
      agentId,
      button: {
        title: "忽略建议",
        icon: "X",
        label: "忽略",
        visible: !state.busy,
        disabled: state.busy,
        behavior: dismissBehavior,
      },
    });
    if (disposed) {
      action.remove();
      dismiss.remove();
      return;
    }
    pills.set(agentId, { workspaceId: state.workspaceId, action, dismiss });
  };

  const evaluateAgent = (agentId: string, direct?: PluginComposer): ActiveSuggestion | null => {
    const agent = agents.get(agentId);
    const composer = direct ?? getComposer(agentId);
    if (
      disposed ||
      !pluginEnabled ||
      !agent?.workspaceId ||
      !isEligibleTopLevelSuggestionAgent(agent) ||
      composer?.context !== "agent"
    ) {
      clearAgent(agentId);
      return null;
    }
    const draftKey = normalizeDraftKey(composer.prompt);
    if (!draftKey || dismissedDraft.get(agentId) === draftKey) {
      clearAgent(agentId);
      return null;
    }
    const decision = evaluateInputSuggestion({
      draft: composer.prompt,
      usedTokens: agent.lastUsage?.contextWindowUsedTokens ?? null,
      idleMinutes: estimateIdleMinutes(agent.updatedAt, agent.lastUserMessageAt, nowFn()),
    });
    if (!decision) {
      clearAgent(agentId);
      return null;
    }
    const next: ActiveSuggestion = {
      workspaceId: agent.workspaceId,
      draftKey,
      decision,
      busy: inFlight.has(agentId),
    };
    const prev = active.get(agentId);
    active.set(agentId, next);
    if (
      !prev ||
      prev.workspaceId !== next.workspaceId ||
      prev.draftKey !== next.draftKey ||
      prev.decision.kind !== next.decision.kind ||
      prev.decision.hint !== next.decision.hint ||
      prev.busy !== next.busy
    ) {
      syncPills(agentId, next);
    }
    return next;
  };

  const acceptAgent = async (agentId: string, expected: ExpectedSuggestion): Promise<void> => {
    if (disposed || !pluginEnabled || inFlight.has(agentId)) return;
    const composer = getComposer(agentId);
    const current = evaluateAgent(agentId, composer ?? undefined);
    const agent = agents.get(agentId);
    if (
      !current ||
      !agent?.workspaceId ||
      !composer ||
      current.draftKey !== expected.draftKey ||
      current.decision.kind !== expected.kind
    ) {
      return;
    }

    const draftText = composer.prompt;
    const { draftKey, decision } = current;
    const hasSourceAttachments = composer.attachments.length > 0;
    const provider = agent.provider.trim() || composer.agent.provider?.trim() || "";
    const model = composer.agent.model?.trim() || agent.model?.trim() || "";
    const modeId = composer.agent.mode?.trim() || agent.currentModeId?.trim() || undefined;
    const thinkingOptionId =
      composer.agent.thinking?.trim() ||
      agent.thinkingOptionId?.trim() ||
      agent.effectiveThinkingOptionId?.trim() ||
      undefined;
    const gen = (acceptGen.get(agentId) ?? 0) + 1;
    acceptGen.set(agentId, gen);
    const abortCtrl = new AbortController();
    inFlightAborts.set(agentId, abortCtrl);
    inFlight.add(agentId);
    evaluateAgent(agentId, composer);

    const isStale = () =>
      disposed || !pluginEnabled || abortCtrl.signal.aborted || acceptGen.get(agentId) !== gen;

    try {
      let targetAgentId: string;
      let forkAttachment: PluginAttachmentItem | null = null;

      if (decision.kind === "new") {
        if (!provider) throw new Error("无法识别当前会话模型，无法新建草稿");
        const wsAgents = client.paseo.workspaces.ref(agent.workspaceId).agents;
        const create = (withThinking: boolean) =>
          wsAgents.create({
            config: {
              provider: model ? `${provider}/${model}` : provider,
              ...(modeId ? { modeId } : {}),
              ...(withThinking && thinkingOptionId ? { thinkingOptionId } : {}),
            },
            labels: { "paseo.session-role": "main" },
          });
        try {
          targetAgentId = (await create(true)).id;
        } catch (err) {
          if (thinkingOptionId && /thinking/i.test(errMsg(err))) {
            targetAgentId = (await create(false)).id;
          } else {
            throw err;
          }
        }
      } else {
        // 严禁上传草稿 nextMessage；仅提取 focused 摘要并要求失败路径保留目标会话不自动归档。
        const res = await client.rpc(triggerManualHandoffRpc, {
          sourceAgentId: agentId,
          mode: "focused",
          ...(provider ? { targetProvider: provider } : {}),
          ...(model ? { targetModel: model } : {}),
          ...(modeId ? { targetModeId: modeId } : {}),
          ...(thinkingOptionId ? { targetThinking: thinkingOptionId } : {}),
          archiveSource: false,
          preserveTargetOnFailure: true,
          intentKey: `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        });
        if (!res.ok) throw new Error(res.error);
        targetAgentId = res.targetAgentId;
        forkAttachment = res.forkAttachment ?? null;
      }

      if (isStale()) return;

      // 先对目标会话预置同草稿抑制，避免 setPrompt/focus 同步触发新会话重复弹出相同建议 Pill。
      dismissedDraft.set(targetAgentId, draftKey);
      clearAgent(targetAgentId);

      const prep = await forkCtrl.scheduleForkComposerAttachment(targetAgentId, forkAttachment, {
        draftText,
        timeoutMs: options?.draftTimeoutMs,
        retryDelaysMs: options?.draftRetryDelaysMs,
        signal: abortCtrl.signal,
        shouldFocus: () => {
          // 以执行当时的第三方焦点为准，避免等待期间切换到其他会话后被抢焦。
          const focusedNow = client.composers({ focused: true })[0] ?? null;
          return !focusedNow || focusedNow === getComposer(agentId) || focusedNow === getComposer(targetAgentId);
        },
      });
      if (!prep.promptApplied && dismissedDraft.get(targetAgentId) === draftKey) {
        dismissedDraft.delete(targetAgentId);
      }
      if (isStale() || prep.status === "cancelled") return;

      dismissedDraft.set(agentId, draftKey);
      const attachmentDegraded = decision.kind !== "new" && !prep.attachmentAdded;
      const notes: string[] = [];
      if (prep.promptPreservedExisting) notes.push("目标输入框已有文字未覆盖");
      else if (!prep.promptApplied) notes.push("文字未复制，请从源草稿手动复制");
      if (attachmentDegraded) notes.push("精简摘要未自动挂入，可通过 + -> Fork 上下文快照手动挂载");
      if (hasSourceAttachments) notes.push("仅复制文字，原附件无法移交");
      if (!prep.focused) notes.push(`请手动切至新会话 ${targetAgentId}`);
      notes.push("源草稿已保留");

      const degraded = Boolean(!prep.promptApplied || attachmentDegraded || hasSourceAttachments || !prep.focused);
      const result = prep.promptApplied ? `已准备${decision.actionLabel}` : "已创建会话，未写入草稿";
      toast?.show(`${result}（${notes.join("；")}）`, {
        variant: degraded ? "warning" : "success",
      });
    } catch (err) {
      if (!isStale()) {
        toast?.error(`准备${decision.actionLabel}失败：${errMsg(err)}（源草稿已保留，可重试）`);
      }
    } finally {
      if (inFlightAborts.get(agentId) === abortCtrl) inFlightAborts.delete(agentId);
      inFlight.delete(agentId);
      if (!disposed) evaluateAgent(agentId);
    }
  };

  const applyAgent = (agent: PaseoAgent) => {
    if (disposed) return;
    if (agent.archivedAt || agent.status === "closed") {
      clearAgent(agent.id, true);
      return;
    }
    agents.set(agent.id, agent);
    evaluateAgent(agent.id);
  };

  const syncEntries = (entries: readonly { agent: PaseoAgent }[]) => {
    const alive = new Set<string>();
    for (const { agent } of entries) {
      if (!agent?.id || agent.archivedAt || agent.status === "closed") continue;
      alive.add(agent.id);
      applyAgent(agent);
    }
    for (const id of [...agents.keys()]) {
      if (!alive.has(id)) clearAgent(id, true);
    }
  };

  void client.paseo.agents
    .list({ subscribe: {} })
    .then((res) => {
      if (disposed) {
        void res.subscription?.release?.();
        return;
      }
      syncEntries(res.entries);
      if (res.subscription) {
        const unsub = res.subscription.subscribe({
          snapshot: (data) => !disposed && syncEntries(data.entries),
          update: (msg) => {
            if (disposed || msg.type !== "agent_update") return;
            const upd = msg.payload as PaseoAgentUpdate;
            if (upd.kind === "remove") clearAgent(upd.agentId, true);
            else applyAgent(upd.agent);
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

  const hooks = {
    useComposer: options?.hooks?.useComposer ?? useComposer,
    useComposers: options?.hooks?.useComposers ?? useComposers,
    useSettings: options?.hooks?.useSettings ?? useSettings,
    useToast: options?.hooks?.useToast ?? useToast,
    useEffect: options?.hooks?.useEffect ?? useEffect,
  };

  const syncRuntimeContext = (hostToast: ToastApi, enabled: boolean) => {
    toast = hostToast;
    if (pluginEnabled === enabled) return;
    pluginEnabled = enabled;
    if (!enabled) {
      for (const id of [...acceptGen.keys()]) acceptGen.set(id, (acceptGen.get(id) ?? 0) + 1);
      abortInFlight();
      for (const id of [...active.keys()]) clearAgent(id);
    } else {
      for (const id of agents.keys()) evaluateAgent(id);
    }
  };

  if (hasPillItemBridge) {
    // 优先使用 addComposerPillItem + useComposers({ agentId }) 订阅可见标签输入框：
    // 在窄屏/移动端冷启动时直接挂载，不受 addComposerItem 折叠进溢出菜单影响，且不轮询。
    const ComposerPillSuggestionBridge = ({ agentId }: ComposerPillItemPropsLike) => {
      const composers = hooks.useComposers({ agentId });
      const composer = composers[0] ?? null;
      const settings = hooks.useSettings(contextHandoffSettings);
      const hostToast = hooks.useToast();
      const enabled = settings.status === "ready" ? settings.values.enabled : false;

      hooks.useEffect(() => {
        syncRuntimeContext(hostToast, enabled);
      }, [hostToast, enabled]);

      hooks.useEffect(() => {
        if (disposed || !agentId || composer?.context !== "agent") return;
        evaluateAgent(agentId, composer);
      }, [agentId, composer, composer?.prompt, composer?.attachments.length, enabled]);

      return null;
    };

    const removePillItem = client.addComposerPillItem!({
      id: INPUT_SUGGESTION_ITEM_ID,
      title: "输入建议",
      Component: ComposerPillSuggestionBridge,
    });
    if (typeof removePillItem === "function") cleanups.push(removePillItem);
  } else {
    const ComposerSuggestionBridge = () => {
      const composer = hooks.useComposer();
      const settings = hooks.useSettings(contextHandoffSettings);
      const hostToast = hooks.useToast();
      const enabled = settings.status === "ready" ? settings.values.enabled : false;

      hooks.useEffect(() => {
        syncRuntimeContext(hostToast, enabled);
      }, [hostToast, enabled]);

      hooks.useEffect(() => {
        if (disposed || composer.context !== "agent") return;
        for (const id of agents.keys()) {
          if (getComposer(id) === composer) {
            evaluateAgent(id, composer);
            return;
          }
        }
        for (const id of agents.keys()) evaluateAgent(id);
      }, [composer, composer.prompt, composer.attachments.length, enabled]);

      return null;
    };

    const removeItem = client.addComposerItem({
      id: INPUT_SUGGESTION_ITEM_ID,
      Component: ComposerSuggestionBridge,
    });
    if (typeof removeItem === "function") cleanups.push(removeItem);
  }

  return () => {
    if (disposed) return;
    disposed = true;
    abortInFlight();
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        /* ignore */
      }
    }
    cleanups.length = 0;
    for (const id of [...pills.keys()]) clearAgent(id);
    if (ownedForkCtrl) forkCtrl.dispose();
    agents.clear();
    active.clear();
    dismissedDraft.clear();
    inFlight.clear();
    toast = null;
  };
}
