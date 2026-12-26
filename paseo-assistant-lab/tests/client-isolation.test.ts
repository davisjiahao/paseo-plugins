import assert from "node:assert/strict";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  askFollowUpRpc,
  bindSessionRpc,
  getLabStateRpc,
  ingestSyntheticEventRpc,
  labStateSubscription,
  setLabEnabledRpc,
  updateMatterActionRpc,
} from "../shared/contracts";
import { AssistantLabEngine } from "../server/engine";
import { AssistantLabStore } from "../server/store";
import { DEFAULT_MATTER_ID, type LabPublicState } from "../shared/types";

interface VNode {
  type: unknown;
  props: Record<string, unknown>;
}

interface HookHarness {
  render<TProps>(Component: (props: TProps) => unknown, props: TProps): VNode | null;
  flushEffects(): Promise<void>;
  setRpcHandler(name: string, fn: (input: unknown) => Promise<unknown> | unknown): void;
  pushSubscription(event: LabPublicState): Promise<void>;
  setLiveAgent(agent: { title: string; provider: string; status: string }): void;
  unmount(): void;
}

function createMinimalReactHarness(): {
  harness: HookHarness;
  loadComponent<T>(relPath: string, exportName: string): T;
} {
  let states: unknown[] = [];
  let stateCursor = 0;
  let memos: Array<{ deps: unknown[]; value: unknown }> = [];
  let memoCursor = 0;
  let effects: Array<{
    deps?: unknown[];
    create: () => void | (() => void);
    cleanup?: () => void;
    pending: boolean;
  }> = [];
  let effectCursor = 0;

  const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown> | unknown>();
  const rpcCache = new Map<string, (input: unknown) => Promise<unknown>>();
  const subListeners = new Set<(event: LabPublicState) => void>();
  let liveAgent = { title: "隔离助手", provider: "provider-a", status: "idle" };

  const depsEqual = (a?: unknown[], b?: unknown[]) => {
    if (!a || !b || a.length !== b.length) return false;
    return a.every((v, i) => Object.is(v, b[i]));
  };

  const reactStub = {
    Fragment: Symbol("Fragment"),
    useState<T>(init: T | (() => T)) {
      const idx = stateCursor++;
      if (!(idx in states)) {
        states[idx] = typeof init === "function" ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = states[idx] as T;
        states[idx] =
          typeof next === "function" ? (next as (p: T) => T)(prev) : next;
      };
      return [states[idx] as T, setState] as const;
    },
    useMemo<T>(factory: () => T, deps: unknown[]): T {
      const idx = memoCursor++;
      const prev = memos[idx];
      if (prev && depsEqual(prev.deps, deps)) {
        return prev.value as T;
      }
      const value = factory();
      memos[idx] = { deps, value };
      return value;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const idx = effectCursor++;
      const prev = effects[idx];
      if (!prev || !depsEqual(prev.deps, deps)) {
        effects[idx] = {
          deps,
          create,
          cleanup: prev?.cleanup,
          pending: true,
        };
      }
    },
  };

  const makeEl = (type: unknown, props: Record<string, unknown> | null, key?: unknown): VNode => ({
    type,
    props: { ...(props ?? {}), ...(key !== undefined ? { key } : {}) },
  });

  const jsxStub = {
    Fragment: reactStub.Fragment,
    jsx: makeEl,
    jsxs: makeEl,
  };

  const rnStub = {
    Pressable: "Pressable",
    Text: "Text",
    TextInput: "TextInput",
    View: "View",
  };

  const pluginClientStub = {
    useAgent: () => liveAgent,
    useRpc: (contract: { name: string }) => {
      let fn = rpcCache.get(contract.name);
      if (!fn) {
        fn = async (input: unknown) => {
          const handler = rpcHandlers.get(contract.name);
          if (!handler) throw new Error(`Missing RPC handler: ${contract.name}`);
          return handler(input);
        };
        rpcCache.set(contract.name, fn);
      }
      return fn;
    },
    useSubscription: (
      contract: { name: string },
      _input: unknown,
      onEvent: (event: LabPublicState) => void,
    ) => {
      if (contract.name === labStateSubscription.name) {
        subListeners.add(onEvent);
      }
    },
  };

  const pluginUiStub = {
    ScrollView: "ScrollView",
    Icon: "Icon",
  };

  type ModuleLoadFn = (request: string, parent: unknown, isMain: boolean) => unknown;
  const origLoad = (Module as unknown as { _load: ModuleLoadFn })._load;
  const loadWithStubs = <T>(fn: () => T): T => {
    (Module as unknown as { _load: ModuleLoadFn })._load = (
      request: string,
      parent: unknown,
      isMain: boolean,
    ) => {
      if (request === "react") return reactStub;
      if (request === "react/jsx-runtime" || request === "react/jsx-dev-runtime") {
        return jsxStub;
      }
      if (request === "react-native") return rnStub;
      if (request === "@getpaseo/plugin/client") return pluginClientStub;
      if (request === "@getpaseo/plugin/client/ui") return pluginUiStub;
      return origLoad(request, parent, isMain);
    };
    try {
      return fn();
    } finally {
      (Module as unknown as { _load: ModuleLoadFn })._load = origLoad;
    }
  };

  const harness: HookHarness = {
    render<TProps>(Component: (props: TProps) => unknown, props: TProps): VNode | null {
      stateCursor = 0;
      memoCursor = 0;
      effectCursor = 0;
      subListeners.clear();
      return loadWithStubs(() => Component(props) as VNode | null);
    },
    async flushEffects() {
      for (const eff of effects) {
        if (eff.pending) {
          eff.pending = false;
          eff.cleanup?.();
          const ret = eff.create();
          eff.cleanup = typeof ret === "function" ? ret : undefined;
        }
      }
      await new Promise((r) => setImmediate(r));
    },
    setRpcHandler(name, fn) {
      rpcHandlers.set(name, fn);
    },
    async pushSubscription(event) {
      for (const listener of [...subListeners]) {
        listener(event);
      }
      await new Promise((r) => setImmediate(r));
    },
    setLiveAgent(agent) {
      liveAgent = agent;
    },
    unmount() {
      for (const eff of effects) {
        eff.cleanup?.();
      }
      states = [];
      memos = [];
      effects = [];
      subListeners.clear();
    },
  };

  const loadComponent = <T>(relPath: string, exportName: string): T =>
    loadWithStubs(() => {
      const fullPath = path.resolve(import.meta.dirname, relPath);
      delete require.cache[fullPath];
      const mod = require(fullPath) as Record<string, T>;
      const comp = mod[exportName];
      if (!comp) throw new Error(`Export ${exportName} not found in ${relPath}`);
      return comp;
    });

  return { harness, loadComponent };
}

function findByTestId(node: unknown, targetId: string): VNode | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findByTestId(child, targetId);
      if (hit) return hit;
    }
    return null;
  }
  const vnode = node as VNode;
  if (vnode.props?.testID === targetId) return vnode;
  return findByTestId(vnode.props?.children, targetId);
}

const mockTheme = {
  colors: {
    surface0: "#fff",
    surface1: "#f5f5f5",
    surface2: "#eee",
    border: "#ddd",
    foreground: "#111",
    foregroundMuted: "#666",
    accent: "#06c",
    statusSuccess: "#080",
    statusWarning: "#c60",
    statusDanger: "#c00",
  },
  fontSize: { base: 14, sm: 12 },
};

function createBackendHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-lab-client-test-"));
  const sentPrompts: Array<{
    agentId: string;
    text: string;
    options?: Record<string, unknown>;
  }> = [];
  const engine = new AssistantLabEngine({
    store: new AssistantLabStore(path.join(dir, "state.json")),
    hostId: "host-client-1",
    getPaseo: () =>
      ({
        agents: {
          ref(agentId: string) {
            return {
              timeline: {
                async append() {
                  return { seq: 1, epoch: "ep-client" };
                },
              },
              async send(text: string, opts?: Record<string, unknown>) {
                sentPrompts.push({ agentId, text, options: opts });
              },
            };
          },
        },
      }) as never,
    logger: { info() {}, warn() {}, error() {} },
  });

  const wireRpcs = (harness: HookHarness) => {
    harness.setRpcHandler(getLabStateRpc.name, (input) =>
      engine.getPublicState((input as { agentId?: string }).agentId),
    );
    harness.setRpcHandler(setLabEnabledRpc.name, (input) => {
      const p = input as { enabled: boolean; notificationsEnabled?: boolean };
      return engine.setEnabled(p.enabled, p.notificationsEnabled);
    });
    harness.setRpcHandler(bindSessionRpc.name, (input) =>
      engine.bindSession(input as Parameters<typeof engine.bindSession>[0]),
    );
    harness.setRpcHandler(ingestSyntheticEventRpc.name, (input) =>
      engine.ingestSyntheticEvent(
        input as Parameters<typeof engine.ingestSyntheticEvent>[0],
      ),
    );
    harness.setRpcHandler(updateMatterActionRpc.name, (input) =>
      engine.updateMatterAction(
        input as Parameters<typeof engine.updateMatterAction>[0],
      ),
    );
    harness.setRpcHandler(askFollowUpRpc.name, (input) =>
      engine.askFollowUp(input as Parameters<typeof engine.askFollowUp>[0]),
    );
  };

  return {
    engine,
    sentPrompts,
    wireRpcs,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test("A组 #8（客户端组件红绿）：AssistantLabPopover 双续办事项交叉编辑，甲草稿绝不能随乙提交且乙发送不清空甲草稿", async () => {
  const b = createBackendHarness();
  const { harness, loadComponent } = createMinimalReactHarness();
  try {
    b.wireRpcs(harness);
    b.engine.setEnabled(true);
    b.engine.bindSession({
      agentId: "agent-a",
      workspaceId: "ws-1",
      provider: "provider-a",
    });
    await b.engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
      matterId: "matter-alpha",
    });
    await b.engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
      matterId: "matter-beta",
    });
    // 切换至 agent-b，形成双续办事项
    b.engine.bindSession({
      agentId: "agent-b",
      workspaceId: "ws-1",
      provider: "provider-b",
    });

    const AssistantLabPopover = loadComponent<
      (props: Record<string, unknown>) => unknown
    >("../client/lab-controls.tsx", "AssistantLabPopover");
    const props = {
      context: "agent",
      agentId: "agent-b",
      workspaceId: "ws-1",
      theme: mockTheme,
      layout: { compact: false },
    };

    harness.render(AssistantLabPopover, props);
    await harness.flushEffects();
    let tree = harness.render(AssistantLabPopover, props);

    const alphaInput = findByTestId(tree, "yuguang-continue-input-matter-alpha");
    const betaInput = findByTestId(tree, "yuguang-continue-input-matter-beta");
    assert.ok(alphaInput && betaInput, "双续办事项输入框均应渲染");

    // 仅编辑甲草稿
    (alphaInput.props.onChangeText as (t: string) => void)("甲事项私有追问草稿");
    tree = harness.render(AssistantLabPopover, props);

    const alphaAfter = findByTestId(tree, "yuguang-continue-input-matter-alpha")!;
    const betaAfter = findByTestId(tree, "yuguang-continue-input-matter-beta")!;
    assert.equal(alphaAfter.props.value, "甲事项私有追问草稿");
    assert.equal(
      betaAfter.props.value,
      "",
      "编辑甲事项草稿绝不得污染乙事项输入框",
    );

    // 直接点击乙事项「重新授权并追问」
    const betaConfirm = findByTestId(tree, "yuguang-continue-confirm-matter-beta")!;
    await (betaConfirm.props.onPress as () => Promise<void> | void)();
    await new Promise((r) => setImmediate(r));
    tree = harness.render(AssistantLabPopover, props);

    assert.equal(b.sentPrompts.length, 1);
    const betaPrompt = b.sentPrompts[0]!.text;
    assert.match(betaPrompt, /matter-beta/);
    assert.doesNotMatch(
      betaPrompt,
      /甲事项私有追问草稿/,
      "乙事项发送内容绝不得夹带甲事项草稿",
    );
    assert.equal(
      findByTestId(tree, "yuguang-continue-input-matter-alpha")!.props.value,
      "甲事项私有追问草稿",
      "乙事项发送成功后应仅清空乙草稿，保留甲草稿",
    );
  } finally {
    harness.unmount();
    b.cleanup();
  }
});

test("A组 #5（客户端组件红绿）：MatterTimelineCard 同 host/agentId 切换 Provider A→B 必须清空草稿与关闭旧预览且禁止旧卡直发", async () => {
  const b = createBackendHarness();
  const { harness, loadComponent } = createMinimalReactHarness();
  try {
    b.wireRpcs(harness);
    b.engine.setEnabled(true);
    b.engine.bindSession({
      agentId: "agent-same-card",
      workspaceId: "ws-1",
      provider: "provider-a",
    });
    const delivered = await b.engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    const card = delivered.state.matters[0]!.latestCard;

    const MatterTimelineCard = loadComponent<
      (props: Record<string, unknown>) => unknown
    >("../client/matter-card.tsx", "MatterTimelineCard");
    const props = {
      agentId: "agent-same-card",
      item: { data: card },
      theme: mockTheme,
      layout: { compact: false },
    };

    harness.render(MatterTimelineCard, props);
    await harness.flushEffects();
    let tree = harness.render(MatterTimelineCard, props);
    await harness.flushEffects();
    tree = harness.render(MatterTimelineCard, props);

    // 打开追问预览面板并输入草稿
    const openAskBtn = findByTestId(tree, `yuguang-btn-ask-${card.cardId}`)!;
    (openAskBtn.props.onPress as () => void)();
    tree = harness.render(MatterTimelineCard, props);

    const askInput = findByTestId(tree, `yuguang-ask-input-${card.cardId}`)!;
    (askInput.props.onChangeText as (t: string) => void)("Provider A 旧卡片未发送草稿");
    tree = harness.render(MatterTimelineCard, props);
    assert.ok(findByTestId(tree, `yuguang-ask-panel-${card.cardId}`));
    assert.equal(
      findByTestId(tree, `yuguang-ask-input-${card.cardId}`)!.props.value,
      "Provider A 旧卡片未发送草稿",
    );

    // 同 agentId 切换 Provider A -> B 并通过订阅推送新状态
    const switched = b.engine.bindSession({
      agentId: "agent-same-card",
      workspaceId: "ws-1",
      provider: "provider-b",
    });
    await harness.pushSubscription(switched.state);
    tree = harness.render(MatterTimelineCard, props);
    await harness.flushEffects();
    tree = harness.render(MatterTimelineCard, props);

    assert.equal(
      findByTestId(tree, `yuguang-ask-panel-${card.cardId}`),
      null,
      "同 agentId 切换 Provider 后旧预览授权面板必须关闭",
    );

    // 重新打开面板时，草稿必须为空，且确认按钮对旧绑定卡片禁用
    const reopenBtn = findByTestId(tree, `yuguang-btn-ask-${card.cardId}`)!;
    if (!reopenBtn.props.disabled) {
      (reopenBtn.props.onPress as () => void)();
      tree = harness.render(MatterTimelineCard, props);
      const reopenedInput = findByTestId(tree, `yuguang-ask-input-${card.cardId}`);
      if (reopenedInput) {
        assert.equal(
          reopenedInput.props.value,
          "",
          "切换 Provider 后绝不得残留旧草稿",
        );
      }
      const confirmBtn = findByTestId(tree, `yuguang-ask-confirm-${card.cardId}`);
      if (confirmBtn) {
        assert.equal(
          confirmBtn.props.disabled,
          true,
          "旧绑定/旧处理者卡片在 Provider B 下必须禁止直接确认发送",
        );
      }
    }
    assert.equal(b.sentPrompts.length, 0);

    // 确认 A->B->A 后也不得复活旧草稿
    const backToA = b.engine.bindSession({
      agentId: "agent-same-card",
      workspaceId: "ws-1",
      provider: "provider-a",
    });
    await harness.pushSubscription(backToA.state);
    tree = harness.render(MatterTimelineCard, props);
    await harness.flushEffects();
    tree = harness.render(MatterTimelineCard, props);
    assert.equal(findByTestId(tree, `yuguang-ask-panel-${card.cardId}`), null);
    assert.equal(b.sentPrompts.length, 0);
  } finally {
    harness.unmount();
    b.cleanup();
  }
});
