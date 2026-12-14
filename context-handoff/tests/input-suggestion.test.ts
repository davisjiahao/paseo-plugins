import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { PaseoAgent, PaseoAgentUpdate, PaseoWorkspaceAgentCreateOptions } from "@getpaseo/client";
import type { PluginAttachmentItem } from "@getpaseo/plugin";
import type { PluginComposer, PluginComposerItemProps, SettingsState } from "@getpaseo/plugin/client";
import {
  estimateIdleMinutes,
  evaluateInputSuggestion,
  isEligibleTopLevelSuggestionAgent,
} from "../shared/input-suggestion";
import { FORK_CONTEXT_SOURCE_ID, type TriggerManualHandoffInput, type TriggerManualHandoffOutput } from "../shared/rpc";
import { DEFAULT_SETTINGS, type ContextHandoffSettings } from "../shared/settings";
import { createForkAttachmentController, type ForkAttachmentClientLike, type ForkAttachmentController } from "../client/fork-attachment";
import {
  INPUT_SUGGESTION_DISMISS_PILL_ID,
  INPUT_SUGGESTION_PILL_ID,
  registerInputSuggestionContributions,
  type InputSuggestionClient,
} from "../client/input-suggestion";
import { ArchiveScheduler, triggerManualHandoff, type HandoffEngineDeps, type PaseoServerLike } from "../server/handoff-engine";
import { HandoffStateStore } from "../server/state";

function makeComposer(initial = "", attachments: Array<{ sourceId: string; item: PluginAttachmentItem }> = []) {
  let prompt = initial;
  const list = [...attachments];
  let focusCalls = 0;
  const setPromptCalls: string[] = [];
  const composer = {
    context: "agent" as const,
    get prompt() {
      return prompt;
    },
    get attachments() {
      return list;
    },
    agent: { provider: "antigravity", model: "gemini-4-neon", mode: "plan", thinking: "xhigh", options: {}, metadata: {} },
    setPrompt(text: string) {
      setPromptCalls.push(text);
      prompt = text;
    },
    insertText() {},
    async focus() {
      focusCalls += 1;
    },
    addAttachment(input: { sourceId: string; item: PluginAttachmentItem }) {
      list.push(input);
    },
    removeAttachment() {},
    setProvider: async () => {},
    setModel: async () => {},
    setMode: async () => {},
    setThinking: async () => {},
    setOptions: async () => {},
    setMetadata: async () => {},
  } as unknown as PluginComposer;
  return {
    composer,
    type(next: string) {
      prompt = next;
    },
    prompt: () => prompt,
    focusCalls: () => focusCalls,
    setPromptCalls: () => setPromptCalls,
    attachments: () => list,
  };
}

function makeAgent(overrides?: Partial<PaseoAgent>): PaseoAgent {
  return {
    id: "main-1",
    workspaceId: "ws-main",
    provider: "antigravity",
    model: "gemini-4-neon",
    currentModeId: "plan",
    thinkingOptionId: "xhigh",
    cwd: "/repo/main",
    status: "idle",
    background: false,
    internal: false,
    title: "订单排查",
    createdAt: "2026-12-14T15:00:00.000Z",
    updatedAt: "2026-12-14T16:00:00.000Z",
    lastUserMessageAt: "2026-12-14T15:58:00.000Z",
    labels: {},
    lastUsage: { contextWindowUsedTokens: 186_000 },
    ...overrides,
  } as PaseoAgent;
}

const makeForkAtt = (id = "fork-context:t1"): PluginAttachmentItem => ({
  id,
  identifier: "fork-t1",
  title: "[Fork] 摘要",
  subtitle: "精简摘要",
  url: "https://paseo.local/plugins/context-handoff/forks/t1",
  text: "# Summary",
  resourceType: "context-handoff-fork-context",
});

function mountSdkHarness(cfg?: {
  agent?: PaseoAgent;
  initialPrompt?: string;
  sourceAttachments?: Array<{ sourceId: string; item: PluginAttachmentItem }>;
  targetPrompt?: string;
  omitTarget?: boolean;
  usePillItemBridge?: boolean;
  forkAttachmentController?: ForkAttachmentController;
  createError?: () => string | null;
  rpcHandler?: (input: TriggerManualHandoffInput) => Promise<TriggerManualHandoffOutput>;
}) {
  const agent = cfg?.agent ?? makeAgent();
  const source = makeComposer(cfg?.initialPrompt ?? "", cfg?.sourceAttachments);
  const targets = new Map<string, ReturnType<typeof makeComposer>>();
  const composers = new Map<string, PluginComposer>([[agent.id, source.composer]]);
  const composerListeners = new Map<string, Set<() => void>>();
  let focused: PluginComposer | null = source.composer;
  let settingsState: SettingsState<any> = {
    status: "loading",
    saving: false,
    saveError: null,
    save: async () => true,
    reset: async () => true,
    reload: async () => {},
  };
  let bridgeComponent: ((props: PluginComposerItemProps) => unknown) | null = null;
  let pillBridgeComponent: ((props: { workspaceId: string; agentId: string }) => unknown) | null = null;
  let updateHandler: ((msg: { type: string; payload: PaseoAgentUpdate }) => void) | null = null;
  const pills = new Map<
    string,
    { title?: string; label?: string; visible: boolean; disabled: boolean; onPress: () => void | Promise<void> }
  >();
  const created: Array<{ wsId: string; opts: PaseoWorkspaceAgentCreateOptions }> = [];
  const rpcCalls: TriggerManualHandoffInput[] = [];
  const toasts: Array<{ variant: string; message: string }> = [];
  let released = false;
  let seq = 1;

  const client = {
    composers(sel: { agentId: string } | { focused: true }) {
      if ("focused" in sel) return focused ? [focused] : [];
      const c = composers.get(sel.agentId);
      return c ? [c] : [];
    },
    composersSource: {
      resolve(sel: { agentId: string }) {
        const c = composers.get(sel.agentId);
        return c ? [c] : [];
      },
      subscribe(sel: { agentId: string }, listener: () => void) {
        let set = composerListeners.get(sel.agentId);
        if (!set) {
          set = new Set();
          composerListeners.set(sel.agentId, set);
        }
        set.add(listener);
        return () => {
          set?.delete(listener);
        };
      },
    },
    ...(cfg?.usePillItemBridge
      ? {
          addComposerPillItem(contrib: {
            id: string;
            title: string;
            Component: (props: { workspaceId: string; agentId: string }) => unknown;
          }) {
            pillBridgeComponent = contrib.Component;
            return () => {
              pillBridgeComponent = null;
            };
          },
          addComposerItem() {
            throw new Error("addComposerItem should not be registered when addComposerPillItem exists");
          },
        }
      : {
          addComposerItem(contrib: { id: string; Component: (props: PluginComposerItemProps) => unknown }) {
            bridgeComponent = contrib.Component;
            return () => {
              bridgeComponent = null;
            };
          },
        }),
    addComposerPill(contrib: { id: string; agentId: string; button: any }) {
      const key = `${contrib.agentId}:${contrib.id}`;
      const rec = {
        title: contrib.button.title,
        label: contrib.button.label,
        visible: contrib.button.visible ?? true,
        disabled: contrib.button.disabled ?? false,
        onPress: contrib.button.behavior.onPress,
      };
      pills.set(key, rec);
      return {
        update(patch: any) {
          if (patch.title !== undefined) rec.title = patch.title;
          if (patch.label !== undefined) rec.label = patch.label;
          if (patch.visible !== undefined) rec.visible = patch.visible;
          if (patch.disabled !== undefined) rec.disabled = patch.disabled;
          if (patch.behavior?.onPress) rec.onPress = patch.behavior.onPress;
        },
        remove() {
          pills.delete(key);
        },
      };
    },
    rpc: async (_contract: unknown, input: TriggerManualHandoffInput) => {
      rpcCalls.push(input);
      if (cfg?.rpcHandler) return cfg.rpcHandler(input);
      const id = `fork-${seq++}`;
      if (!cfg?.omitTarget) {
        const t = makeComposer(cfg?.targetPrompt ?? "");
        targets.set(id, t);
        composers.set(id, t.composer);
      }
      return {
        ok: true as const,
        launchMode: "idle_attached" as const,
        sourceAgentId: input.sourceAgentId,
        targetAgentId: id,
        resolvedProviderModel: "antigravity/gemini-4-neon",
        handoffFilePath: "/tmp/h.md",
        fullTranscriptPath: null,
        archivedSource: false,
        forkAttachment: makeForkAtt(`fork-context:${id}`),
      };
    },
    paseo: {
      agents: {
        list: async () => ({
          entries: [{ agent }],
          subscription: {
            subscribe: (handlers: { update?: (msg: { type: string; payload: PaseoAgentUpdate }) => void }) => {
              updateHandler = handlers.update ?? null;
              return () => {
                updateHandler = null;
              };
            },
            release: () => {
              released = true;
            },
          },
        }),
      },
      workspaces: {
        ref: (wsId: string) => ({
          agents: {
            create: async (opts: PaseoWorkspaceAgentCreateOptions) => {
              created.push({ wsId, opts });
              const err = cfg?.createError?.();
              if (err) throw new Error(err);
              const id = `new-${seq++}`;
              if (!cfg?.omitTarget) {
                const t = makeComposer(cfg?.targetPrompt ?? "");
                targets.set(id, t);
                composers.set(id, t.composer);
              }
              return { id };
            },
          },
        }),
      },
    },
  } as unknown as InputSuggestionClient & ForkAttachmentClientLike;

  const dispose = registerInputSuggestionContributions(client, {
    forkAttachmentController: cfg?.forkAttachmentController,
    now: () => Date.parse("2026-12-14T16:42:00.000Z"),
    draftTimeoutMs: 50,
    draftRetryDelaysMs: [15, 30],
    hooks: {
      useComposer: () => source.composer,
      useComposers: (sel) => client.composers(sel),
      useSettings: () => settingsState,
      useToast: () => ({
        show: (message, opts) => toasts.push({ variant: opts?.variant ?? "default", message }),
        error: (message) => toasts.push({ variant: "error", message }),
      }),
      useEffect: ((fn: () => void) => {
        fn();
      }) as typeof import("react").useEffect,
    },
  });

  const renderBridge = (agentId = agent.id) => {
    if (pillBridgeComponent) return pillBridgeComponent({ workspaceId: agent.workspaceId ?? "ws-main", agentId });
    return bridgeComponent?.({} as PluginComposerItemProps);
  };
  const setEnabled = (enabled: boolean) => {
    settingsState = {
      status: "ready",
      values: { enabled } as ContextHandoffSettings,
      revision: "r1",
      saving: false,
      saveError: null,
      save: async () => true,
      reset: async () => true,
      reload: async () => {},
    };
    renderBridge();
  };

  return {
    client,
    agent,
    source,
    targets,
    composers,
    pills,
    created,
    rpcCalls,
    toasts,
    renderBridge,
    setEnabled,
    emitAgentUpdate: (payload: PaseoAgentUpdate) => updateHandler?.({ type: "agent_update", payload }),
    notifyComposerReady: (agentId: string) => {
      for (const listener of [...(composerListeners.get(agentId) ?? [])]) listener();
    },
    setFocused: (c: PluginComposer | null) => {
      focused = c;
    },
    isReleased: () => released,
    dispose,
  };
}

describe("input-suggestion local rules & real SDK flows", () => {
  it("classifies clear new/fork/handoff, stays silent on vague/conflict/slash, and checks real PaseoAgent fields", () => {
    assert.equal(evaluateInputSuggestion({ draft: "换个话题，帮我分析订单日志", usedTokens: 20_000, idleMinutes: 5 })?.kind, "new");
    assert.equal(evaluateInputSuggestion({ draft: "另开分支探索本地模型方案", usedTokens: 40_000, idleMinutes: 2 })?.kind, "fork");
    const ho = evaluateInputSuggestion({ draft: "继续刚才的设计", usedTokens: 186_000, idleMinutes: 42 });
    assert.equal(ho?.kind, "handoff");
    assert.equal(evaluateInputSuggestion({ draft: "继续", usedTokens: 100_000, idleMinutes: 30 })?.kind, "handoff");
    assert.equal(evaluateInputSuggestion({ draft: "换个话题，继续之前的任务", usedTokens: 1, idleMinutes: 0 }), null);
    assert.equal(ho?.hint, "186K · 闲置 42 分钟 · 仅估算 · 不复制原附件");
    assert.equal(ho?.shortLabel, "接力草稿·无原附件");
    assert.doesNotMatch(`${ho?.hint ?? ""} ${ho?.shortLabel ?? ""}`, /缓存|命中|失效|cache/i);
    assert.equal(evaluateInputSuggestion({ draft: "换个话题，帮我分析订单日志", usedTokens: 0, idleMinutes: 0 })?.shortLabel, "新建草稿·仅文字");
    assert.equal(evaluateInputSuggestion({ draft: "另开分支探索本地模型方案", usedTokens: 0, idleMinutes: 0 })?.shortLabel, "分支草稿·无原附件");

    for (const draft of ["", "/compact", "换个话题", "帮我看报错", "换个话题，另开分支探索本地模型方案", "另开分支继续刚才的设计"]) {
      assert.equal(evaluateInputSuggestion({ draft, usedTokens: 186_000, idleMinutes: 42 }), null);
    }
    assert.equal(evaluateInputSuggestion({ draft: "继续刚才的设计", usedTokens: 99_999, idleMinutes: 45 }), null);
    assert.equal(evaluateInputSuggestion({ draft: "继续刚才的设计", usedTokens: 120_000, idleMinutes: 29 }), null);
    assert.equal(estimateIdleMinutes("2026-12-14T18:00:00.000Z", null, Date.parse("2026-12-14T17:00:00.000Z")), null);

    assert.equal(isEligibleTopLevelSuggestionAgent(makeAgent()), true);
    assert.equal(isEligibleTopLevelSuggestionAgent(makeAgent({ status: "error" })), false);
    assert.equal(isEligibleTopLevelSuggestionAgent(makeAgent({ status: "initializing" })), false);
    assert.equal(isEligibleTopLevelSuggestionAgent(makeAgent({ status: "closed" })), false);
    assert.equal(isEligibleTopLevelSuggestionAgent(makeAgent({ background: true })), false);
    assert.equal(isEligibleTopLevelSuggestionAgent(makeAgent({ internal: true })), false);
    assert.equal(isEligibleTopLevelSuggestionAgent(makeAgent({ status: "running" })), false);
    assert.equal(isEligibleTopLevelSuggestionAgent(makeAgent({ archivedAt: "2026-12-14T17:00:00Z" })), false);
    assert.equal(isEligibleTopLevelSuggestionAgent(makeAgent({ labels: { "paseo.parent-agent-id": "p1" } })), false);
    assert.equal(isEligibleTopLevelSuggestionAgent(makeAgent({ title: "[fe] 任务" })), false);
  });

  it("gates via real addComposerItem settings/typing, dismisses per draft, and creates blank New draft in current workspace", async () => {
    const h = mountSdkHarness({ initialPrompt: "换个话题，帮我分析订单日志" });
    await Promise.resolve();
    h.renderBridge();
    assert.equal(h.pills.size, 0);

    h.setEnabled(true);
    const pillKey = `${h.agent.id}:${INPUT_SUGGESTION_PILL_ID}`;
    const dismissKey = `${h.agent.id}:${INPUT_SUGGESTION_DISMISS_PILL_ID}`;
    assert.ok(h.pills.has(pillKey) && h.pills.has(dismissKey));

    h.pills.get(dismissKey)!.onPress();
    assert.equal(h.pills.has(pillKey), false);

    h.source.type("换个话题，帮我分析支付日志");
    h.renderBridge();
    assert.ok(h.pills.has(pillKey));

    h.setEnabled(false);
    assert.equal(h.pills.size, 0);
    h.setEnabled(true);

    await h.pills.get(pillKey)!.onPress();
    assert.equal(h.rpcCalls.length, 0);
    assert.equal(h.created.length, 1);
    assert.equal(h.created[0]!.wsId, "ws-main");
    assert.deepEqual(h.created[0]!.opts, {
      config: { provider: "antigravity/gemini-4-neon", modeId: "plan", thinkingOptionId: "xhigh" },
      labels: { "paseo.session-role": "main" },
    });
    assert.equal("prompt" in (h.created[0]!.opts as Record<string, unknown>), false);

    const target = h.targets.get("new-1")!;
    assert.equal(target.prompt(), "换个话题，帮我分析支付日志");
    assert.equal(target.attachments().length, 0);
    assert.equal(target.focusCalls(), 1);
    assert.equal(h.source.prompt(), "换个话题，帮我分析支付日志");
    h.dispose();
    assert.equal(h.isReleased(), true);
  });

  it("reuses focused attachment on Fork/Handoff without uploading draft, protects non-empty target, and warns on source attachments", async () => {
    const h = mountSdkHarness({
      initialPrompt: "继续刚才的设计",
      sourceAttachments: [{ sourceId: "files", item: makeForkAtt("user-att") }],
      targetPrompt: "已有草稿请保留",
    });
    await Promise.resolve();
    h.setEnabled(true);

    await h.pills.get(`${h.agent.id}:${INPUT_SUGGESTION_PILL_ID}`)!.onPress();
    assert.equal(h.rpcCalls.length, 1);
    assert.equal(h.rpcCalls[0]!.mode, "focused");
    assert.equal(h.rpcCalls[0]!.archiveSource, false);
    assert.equal(h.rpcCalls[0]!.preserveTargetOnFailure, true);
    assert.equal(h.rpcCalls[0]!.nextMessage, undefined);
    assert.equal(h.rpcCalls[0]!.targetModeId, "plan");

    const target = h.targets.get("fork-1")!;
    assert.equal(target.prompt(), "已有草稿请保留");
    assert.equal(target.setPromptCalls().length, 0);
    assert.equal(target.attachments()[0]?.sourceId, FORK_CONTEXT_SOURCE_ID);
    assert.equal(h.source.prompt(), "继续刚才的设计");
    const last = h.toasts[h.toasts.length - 1]!;
    assert.equal(last.variant, "warning");
    assert.match(last.message, /目标输入框已有文字未覆盖/);
    assert.match(last.message, /原附件无法移交/);
    h.dispose();
  });

  it("blocks duplicate clicks, avoids focus steal on switch, degrades on timeout, and recovers after permission error", async () => {
    let resolveRpc!: (v: TriggerManualHandoffOutput) => void;
    const h1 = mountSdkHarness({
      initialPrompt: "另开分支探索本地模型方案",
      rpcHandler: () => new Promise((r) => { resolveRpc = r; }),
    });
    await Promise.resolve();
    h1.setEnabled(true);
    const pill = h1.pills.get(`${h1.agent.id}:${INPUT_SUGGESTION_PILL_ID}`)!;
    const p1 = pill.onPress();
    await pill.onPress();
    assert.equal(h1.rpcCalls.length, 1);
    assert.equal(pill.disabled, true);

    h1.setFocused(makeComposer("其他会话").composer);
    const target = makeComposer("");
    h1.targets.set("fork-late", target);
    h1.composers.set("fork-late", target.composer);
    resolveRpc({
      ok: true,
      launchMode: "idle_attached",
      sourceAgentId: h1.agent.id,
      targetAgentId: "fork-late",
      resolvedProviderModel: "antigravity/gemini-4-neon",
      handoffFilePath: "/tmp/h.md",
      fullTranscriptPath: null,
      archivedSource: false,
      forkAttachment: makeForkAtt("fork-context:fork-late"),
    });
    await p1;
    assert.equal(target.prompt(), "另开分支探索本地模型方案");
    assert.equal(target.focusCalls(), 0);
    h1.dispose();

    const h2 = mountSdkHarness({ initialPrompt: "另开分支探索本地模型方案", omitTarget: true });
    await Promise.resolve();
    h2.setEnabled(true);
    await h2.pills.get(`${h2.agent.id}:${INPUT_SUGGESTION_PILL_ID}`)!.onPress();
    assert.match(h2.toasts[h2.toasts.length - 1]!.message, /精简摘要未自动挂入/);
    assert.match(h2.toasts[h2.toasts.length - 1]!.message, /未写入草稿/);
    assert.equal(h2.toasts[h2.toasts.length - 1]!.variant, "warning");
    h2.dispose();

    let deny = true;
    const h3 = mountSdkHarness({
      initialPrompt: "换个话题，帮我分析订单日志",
      createError: () => (deny ? "Permission denied" : null),
    });
    await Promise.resolve();
    h3.setEnabled(true);
    await h3.pills.get(`${h3.agent.id}:${INPUT_SUGGESTION_PILL_ID}`)!.onPress();
    assert.equal(h3.toasts[h3.toasts.length - 1]!.variant, "error");
    assert.equal(h3.source.prompt(), "换个话题，帮我分析订单日志");
    deny = false;
    await h3.pills.get(`${h3.agent.id}:${INPUT_SUGGESTION_PILL_ID}`)!.onPress();
    assert.equal(h3.targets.get("new-1")?.prompt(), "换个话题，帮我分析订单日志");
    h3.dispose();
  });

  it("C1: rejects stale button click on changed draft/action, refreshes pill, and updates in-place button closure", async () => {
    const h = mountSdkHarness({ initialPrompt: "换个话题，帮我分析订单日志" });
    await Promise.resolve();
    h.setEnabled(true);
    const pillKey = `${h.agent.id}:${INPUT_SUGGESTION_PILL_ID}`;
    const dismissKey = `${h.agent.id}:${INPUT_SUGGESTION_DISMISS_PILL_ID}`;
    const staleNewPress = h.pills.get(pillKey)!.onPress;
    const staleDismissPress = h.pills.get(dismissKey)!.onPress;

    // 改稿为 Fork 且在桥接 effect 更新前点旧按钮：只刷新提示，0 create / 0 rpc
    h.source.type("另开分支探索本地模型方案");
    await staleNewPress();
    assert.equal(h.created.length, 0);
    assert.equal(h.rpcCalls.length, 0);
    assert.equal(h.pills.get(pillKey)?.label, "分支草稿·无原附件");
    assert.match(h.pills.get(pillKey)?.title ?? "", /分支草稿.*附精简摘要.*不复制原附件/);

    // 旧忽略按钮不得误忽略已更新的新草稿
    staleDismissPress();
    assert.ok(h.pills.has(pillKey));

    // 同按钮 update 后闭包绑定最新 Fork 草稿并可执行
    await h.pills.get(pillKey)!.onPress();
    assert.equal(h.created.length, 0);
    assert.equal(h.rpcCalls.length, 1);
    assert.equal(h.targets.get("fork-1")?.prompt(), "另开分支探索本地模型方案");
    h.dispose();
  });

  it("C2 & C3: aborts pending suggestion writes on disable without hurting manual Fork, and checks live third-party focus", async () => {
    // C2: 共享 forkAttachmentController，在目标就绪前关闭插件 -> 建议写入全为 0，手动 Fork 仍正常完成
    const sharedComposers = new Map<string, PluginComposer>();
    const listeners = new Map<string, Set<() => void>>();
    const sharedCtrl = createForkAttachmentController({
      composers: (sel) => {
        const c = sharedComposers.get(sel.agentId);
        return c ? [c] : [];
      },
      composersSource: {
        resolve: (sel) => {
          const c = sharedComposers.get(sel.agentId);
          return c ? [c] : [];
        },
        subscribe: (sel, listener) => {
          let set = listeners.get(sel.agentId);
          if (!set) {
            set = new Set();
            listeners.set(sel.agentId, set);
          }
          set.add(listener);
          return () => set?.delete(listener);
        },
      },
    });
    const notifyShared = (id: string) => {
      for (const fn of [...(listeners.get(id) ?? [])]) fn();
    };

    const h = mountSdkHarness({
      initialPrompt: "另开分支探索本地模型方案",
      omitTarget: true,
      forkAttachmentController: sharedCtrl,
    });
    await Promise.resolve();
    h.setEnabled(true);

    const manualTarget = makeComposer("");
    const manualPromise = sharedCtrl.scheduleForkComposerAttachment("manual-1", makeForkAtt("fork-context:manual-1"), {
      timeoutMs: 200,
      retryDelaysMs: [30, 60],
    });

    const suggestPromise = h.pills.get(`${h.agent.id}:${INPUT_SUGGESTION_PILL_ID}`)!.onPress();
    await Promise.resolve();
    await Promise.resolve();

    // 插件关闭后目标 composer 才就绪：建议不得触发 addAttachment / setPrompt / focus
    h.setEnabled(false);
    const lateSuggestTarget = makeComposer("");
    sharedComposers.set("fork-1", lateSuggestTarget.composer);
    notifyShared("fork-1");
    await suggestPromise;
    assert.equal(lateSuggestTarget.attachments().length, 0);
    assert.equal(lateSuggestTarget.setPromptCalls().length, 0);
    assert.equal(lateSuggestTarget.focusCalls(), 0);
    assert.equal(h.toasts.length, 0);

    // 同一共享控制器的手动 Fork 调度必须保留不受影响
    sharedComposers.set("manual-1", manualTarget.composer);
    notifyShared("manual-1");
    const manualRes = await manualPromise;
    assert.equal(manualRes.status, "attached");
    assert.equal(manualTarget.attachments().length, 1);
    assert.equal(manualTarget.focusCalls(), 1);
    h.dispose();
    sharedCtrl.dispose();

    // C3: 点击时无焦点（focused=null），等待期间切至第三个会话，目标就绪时不得抢焦点
    let resolveRpc!: (v: TriggerManualHandoffOutput) => void;
    const h3 = mountSdkHarness({
      initialPrompt: "另开分支探索本地模型方案",
      rpcHandler: () => new Promise((r) => { resolveRpc = r; }),
    });
    await Promise.resolve();
    h3.setEnabled(true);
    h3.setFocused(null);
    const p3 = h3.pills.get(`${h3.agent.id}:${INPUT_SUGGESTION_PILL_ID}`)!.onPress();
    h3.setFocused(makeComposer("第三个会话").composer);
    const lateTarget = makeComposer("");
    h3.targets.set("fork-c3", lateTarget);
    h3.composers.set("fork-c3", lateTarget.composer);
    resolveRpc({
      ok: true,
      launchMode: "idle_attached",
      sourceAgentId: h3.agent.id,
      targetAgentId: "fork-c3",
      resolvedProviderModel: "antigravity/gemini-4-neon",
      handoffFilePath: "/tmp/h.md",
      fullTranscriptPath: null,
      archivedSource: false,
      forkAttachment: makeForkAtt("fork-context:fork-c3"),
    });
    await p3;
    assert.equal(lateTarget.prompt(), "另开分支探索本地模型方案");
    assert.equal(lateTarget.focusCalls(), 0);
    h3.dispose();
  });

  it("DEFECT-01 & DEFECT-02: suppresses duplicate pill on target after copy and works via addComposerPillItem cold start", async () => {
    const h = mountSdkHarness({
      initialPrompt: "换个话题，帮我分析订单日志",
      usePillItemBridge: true,
    });
    await Promise.resolve();
    // 窄屏冷启动：未挂载 addComposerItem，直接经 addComposerPillItem + useComposers({agentId}) 触发
    h.setEnabled(true);
    const srcPillKey = `${h.agent.id}:${INPUT_SUGGESTION_PILL_ID}`;
    assert.equal(h.pills.get(srcPillKey)?.label, "新建草稿·仅文字");

    await h.pills.get(srcPillKey)!.onPress();
    const targetAgent = makeAgent({ id: "new-1", title: "新会话" });
    h.emitAgentUpdate({ kind: "upsert", agent: targetAgent });
    h.renderBridge("new-1");
    // DEFECT-01: 目标会话收到复制的相同草稿后不重复弹出建议 Pill
    assert.equal(h.pills.has(`new-1:${INPUT_SUGGESTION_PILL_ID}`), false);

    // 目标会话改稿为新意图时恢复正常提示
    h.targets.get("new-1")!.type("另开分支探索本地模型方案");
    h.renderBridge("new-1");
    assert.equal(h.pills.get(`new-1:${INPUT_SUGGESTION_PILL_ID}`)?.label, "分支草稿·无原附件");
    h.dispose();
  });

  it("S1: preserves target session with recovery hint when suggestion Fork fails post-create, while manual Fork still cleans up", async () => {
    const runScenario = async (preserveTargetOnFailure?: boolean) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ch-s1-"));
      try {
        const store = new HandoffStateStore(tmpDir);
        const scheduler = new ArchiveScheduler();
        let refreshCalls = 0;
        let sourceArchiveCalls = 0;
        let targetArchiveCalls = 0;
        const srcSnap = {
          id: "src-s1",
          workspaceId: "ws-main",
          provider: "antigravity",
          model: "gemini-4-neon",
          currentModeId: "plan",
          cwd: tmpDir,
          status: "idle",
          title: "订单排查",
          labels: {},
          archivedAt: null,
          lastUsage: { contextWindowUsedTokens: 40_000 },
        };
        const targetSnap = { ...srcSnap, id: "target-s1", title: "[Fork] 订单排查" };
        const paseo = {
          agents: {
            ref(id: string) {
              if (id === "src-s1") {
                return {
                  id,
                  archivedAt: null,
                  current: () => srcSnap,
                  async refresh() {
                    refreshCalls += 1;
                    if (refreshCalls >= 3) throw new Error("transient refresh error");
                    return { agent: srcSnap };
                  },
                  async archive() {
                    sourceArchiveCalls += 1;
                  },
                  timeline: {
                    async refetch() {
                      return {
                        entries: [
                          { seqStart: 1, seqEnd: 1, item: { type: "user_message", text: "检查订单超时" } },
                          { seqStart: 2, seqEnd: 2, item: { type: "assistant_message", text: "已定位到锁超时" } },
                        ],
                      };
                    },
                  },
                };
              }
              return {
                id,
                archivedAt: null,
                current: () => targetSnap,
                async refresh() {
                  return { agent: targetSnap };
                },
                async archive() {
                  targetArchiveCalls += 1;
                },
                timeline: { async refetch() { return { entries: [] }; } },
              };
            },
          },
          workspaces: {
            ref: () => ({
              agents: {
                create: async () => ({ id: "target-s1" }),
              },
            }),
          },
          providers: { list: async () => ({ providers: [] }) },
        } as unknown as PaseoServerLike;

        const deps: HandoffEngineDeps = {
          store,
          scheduler,
          getSettings: async () => DEFAULT_SETTINGS,
          logger: { info() {}, warn() {}, error() {} },
        };
        const res = await triggerManualHandoff(
          deps,
          {
            sourceAgentId: "src-s1",
            mode: "focused",
            archiveSource: false,
            ...(preserveTargetOnFailure ? { preserveTargetOnFailure: true } : {}),
            intentKey: `s1-${preserveTargetOnFailure ? "suggest" : "manual"}`,
          },
          paseo,
        );
        scheduler.dispose();
        return { res, sourceArchiveCalls, targetArchiveCalls };
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const suggest = await runScenario(true);
    assert.equal(suggest.res.ok, false);
    assert.equal(suggest.sourceArchiveCalls, 0);
    assert.equal(suggest.targetArchiveCalls, 0);
    assert.match(suggest.res.error, /target-s1/);

    const manual = await runScenario(false);
    assert.equal(manual.res.ok, false);
    assert.equal(manual.sourceArchiveCalls, 0);
    assert.equal(manual.targetArchiveCalls, 1);
  });
});
