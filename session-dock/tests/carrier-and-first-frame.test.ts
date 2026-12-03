import assert from "node:assert/strict";
import Module from "node:module";
import test from "node:test";
import React from "react";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
// 原因：TDD RED 阶段直接引入新增布局门控模块与载体代次清理接口，未实现前必然失败落盘；业务背景：MOB001-T05 / TC-MOB001-SD-01 & SD-02；影响范围：tests/carrier-and-first-frame.test.ts。
import { hasWebDom, isMobileOrCompact, type PluginLayoutLike } from "../shared/layout";
import {
  detachSubagentDockCarrier,
  getCarrierMountEpoch,
  isSubagentDockMounted,
  syncSubagentDock,
  unmountSubagentDock,
} from "../client/web";
import type { SubagentSnapshotLike } from "../shared/subagents";

// 原因：为 Node 单测环境提供可切换 Platform.OS 的 react-native 与 UI 最小桩，避免真实 RN 原生模块报错；业务背景：TC-MOB001-SD-01 跨平台首帧验证；影响范围：tests/carrier-and-first-frame.test.ts。
const mockPlatform: { OS: string } = { OS: "android" };
const moduleAny = Module as unknown as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
const originalModuleLoad = moduleAny._load;
moduleAny._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === "react-native") {
    return {
      Platform: mockPlatform,
      View: () => null,
    };
  }
  if (request === "@getpaseo/plugin/client/ui") {
    return {
      Icon: () => null,
      useToast: () => ({
        show: () => {},
        error: () => {},
      }),
    };
  }
  return originalModuleLoad.apply(this, [request, parent, isMain]);
};

interface HookSlot {
  state?: unknown;
  ref?: { current: unknown };
  deps?: readonly unknown[];
  cleanup?: (() => void) | void;
  pendingEffect?: () => (() => void) | void;
}

class ReactHookRunner {
  private readonly slots: HookSlot[] = [];
  private cursor = 0;
  private lastComponent: ((props: never) => unknown) | null = null;
  private lastProps: unknown = null;
  private mounted = false;
  public renderCount = 0;
  public lastElement: unknown = null;
  private readonly anchorEl: unknown;

  constructor(options?: { anchorEl?: unknown }) {
    this.anchorEl = options?.anchorEl;
  }

  render<P>(Component: (props: P) => unknown, props: P): unknown {
    this.lastComponent = Component as (props: never) => unknown;
    this.lastProps = props;
    this.mounted = true;
    this.renderCount += 1;
    const internals = (
      React as unknown as {
        __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
      }
    ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    const prevH = internals.H;
    this.cursor = 0;

    internals.H = {
      useState: (initial: unknown) => {
        const idx = this.cursor++;
        if (!this.slots[idx]) {
          const initVal = typeof initial === "function" ? (initial as () => unknown)() : initial;
          this.slots[idx] = { state: initVal };
        }
        const slot = this.slots[idx]!;
        const setState = (updater: unknown) => {
          const prevVal = slot.state;
          const nextVal =
            typeof updater === "function" ? (updater as (prev: unknown) => unknown)(slot.state) : updater;
          slot.state = nextVal;
          if (this.mounted && !Object.is(prevVal, nextVal) && this.lastComponent) {
            this.render(this.lastComponent, this.lastProps as never);
          }
        };
        return [slot.state, setState];
      },
      useRef: (initial: unknown) => {
        const idx = this.cursor++;
        if (!this.slots[idx]) {
          this.slots[idx] = { ref: { current: initial } };
        }
        return this.slots[idx]!.ref!;
      },
      useEffect: (effect: () => (() => void) | void, deps?: readonly unknown[]) => {
        const idx = this.cursor++;
        const prevSlot = this.slots[idx];
        const depsChanged =
          !prevSlot ||
          !deps ||
          !prevSlot.deps ||
          deps.length !== prevSlot.deps.length ||
          deps.some((d, i) => !Object.is(d, prevSlot.deps![i]));

        if (!prevSlot) {
          this.slots[idx] = { deps, pendingEffect: effect };
        } else if (depsChanged) {
          prevSlot.deps = deps;
          prevSlot.pendingEffect = effect;
        }
      },
    };

    try {
      const element = Component(props);
      this.lastElement = element;
      if (this.anchorEl && React.isValidElement<{ ref?: (node: unknown) => void }>(element)) {
        element.props.ref?.(this.anchorEl);
      }
    } finally {
      internals.H = prevH;
    }

    for (const slot of this.slots) {
      if (slot.pendingEffect) {
        if (typeof slot.cleanup === "function") {
          slot.cleanup();
          slot.cleanup = undefined;
        }
        const effect = slot.pendingEffect;
        slot.pendingEffect = undefined;
        slot.cleanup = effect();
      }
    }
    return this.lastElement;
  }

  unmount(): void {
    this.mounted = false;
    for (const slot of this.slots) {
      if (typeof slot.cleanup === "function") {
        slot.cleanup();
        slot.cleanup = undefined;
      }
    }
  }
}

interface FakeEl {
  tagName: string;
  id: string;
  textContent: string | null;
  className: string;
  disabled?: boolean;
  title?: string;
  type?: string;
  scrollTop?: number;
  scrollHeight?: number;
  clientHeight?: number;
  offsetHeight?: number;
  dataset: Record<string, string | undefined>;
  attrs: Map<string, string>;
  children: FakeEl[];
  parentElement: FakeEl | null;
  style: {
    paddingLeft?: string;
    paddingRight?: string;
    maxWidth?: string;
    maxHeight?: string;
    order?: string;
    flexDirection?: string;
    setProperty: (name: string, value: string, priority?: string) => void;
  };
  listeners: Map<string, Array<(event: { stopPropagation(): void; preventDefault(): void }) => void>>;
  readonly firstElementChild: FakeEl | null;
  readonly nextElementSibling: FakeEl | null;
  readonly previousElementSibling: FakeEl | null;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  appendChild(child: FakeEl): FakeEl;
  insertBefore(newNode: FakeEl, ref: FakeEl | null): FakeEl;
  replaceChildren(...nodes: FakeEl[]): void;
  remove(): void;
  querySelector(selector: string): FakeEl | null;
  querySelectorAll(selector: string): FakeEl[];
  contains(other: FakeEl): boolean;
  addEventListener(type: string, listener: (event: { stopPropagation(): void; preventDefault(): void }) => void): void;
  click(): void;
  getBoundingClientRect(): { left: number; right: number; width: number; height: number };
}

function createFakeEl(tagName: string): FakeEl {
  const el: FakeEl = {
    tagName,
    id: "",
    textContent: null,
    className: "",
    dataset: {},
    attrs: new Map(),
    children: [],
    parentElement: null,
    style: {
      setProperty: (name, value) => {
        if (name === "order") el.style.order = value;
      },
    },
    listeners: new Map(),
    get firstElementChild() {
      return el.children[0] ?? null;
    },
    get nextElementSibling() {
      if (!el.parentElement) return null;
      const idx = el.parentElement.children.indexOf(el);
      return idx >= 0 ? (el.parentElement.children[idx + 1] ?? null) : null;
    },
    get previousElementSibling() {
      if (!el.parentElement) return null;
      const idx = el.parentElement.children.indexOf(el);
      return idx > 0 ? (el.parentElement.children[idx - 1] ?? null) : null;
    },
    setAttribute(name, value) {
      el.attrs.set(name, value);
    },
    getAttribute(name) {
      return el.attrs.get(name) ?? null;
    },
    appendChild(child) {
      child.remove();
      child.parentElement = el;
      el.children.push(child);
      return child;
    },
    insertBefore(newNode, ref) {
      newNode.remove();
      newNode.parentElement = el;
      if (!ref) {
        el.children.push(newNode);
        return newNode;
      }
      const idx = el.children.indexOf(ref);
      if (idx === -1) el.children.push(newNode);
      else el.children.splice(idx, 0, newNode);
      return newNode;
    },
    replaceChildren(...nodes) {
      for (const old of el.children) old.parentElement = null;
      el.children = [];
      for (const node of nodes) el.appendChild(node);
    },
    remove() {
      if (!el.parentElement) return;
      const siblings = el.parentElement.children;
      const idx = siblings.indexOf(el);
      if (idx >= 0) siblings.splice(idx, 1);
      el.parentElement = null;
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector) {
      const results: FakeEl[] = [];
      const selectors = selector.split(",").map((s) => s.trim());
      const matchesOne = (node: FakeEl, sel: string): boolean => {
        if (sel.startsWith(".")) {
          return node.className.split(/\s+/).includes(sel.slice(1));
        }
        if (sel.startsWith("#")) {
          return node.id === sel.slice(1);
        }
        const attrMatch = sel.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        if (attrMatch) {
          const val = node.getAttribute(attrMatch[1]!);
          return attrMatch[2] !== undefined ? val === attrMatch[2] : val !== null;
        }
        return node.tagName.toLowerCase() === sel.toLowerCase();
      };
      const visit = (node: FakeEl) => {
        if (selectors.some((sel) => matchesOne(node, sel))) {
          results.push(node);
        }
        for (const child of node.children) visit(child);
      };
      for (const child of el.children) visit(child);
      return results;
    },
    contains(other) {
      let cur: FakeEl | null = other;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    addEventListener(type, listener) {
      const arr = el.listeners.get(type) ?? [];
      arr.push(listener);
      el.listeners.set(type, arr);
    },
    click() {
      for (const fn of el.listeners.get("click") ?? []) {
        fn({ stopPropagation() {}, preventDefault() {} });
      }
    },
    getBoundingClientRect() {
      return { left: 0, right: 640, width: 640, height: 48 };
    },
  };
  return el;
}

const TEST_THEME: PluginTheme = {
  colors: {
    background: "#ffffff",
    surface: "#f7f7f7",
    surfaceMuted: "#efefef",
    border: "#d4d4d4",
    text: "#111111",
    textMuted: "#666666",
    accent: "#2563eb",
    statusSuccess: "#16a34a",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
  },
} as unknown as PluginTheme;

function makeAgent(id: string, opts: Partial<SubagentSnapshotLike> = {}): SubagentSnapshotLike {
  return {
    id,
    workspaceId: "ws-1",
    provider: "codex",
    status: "running",
    updatedAt: new Date().toISOString(),
    ...opts,
  };
}

function createIndexClientHarness(initialAgents: SubagentSnapshotLike[]) {
  type AgentUpdate =
    | { kind: "upsert"; agent: SubagentSnapshotLike }
    | { kind: "remove"; agentId: string };
  let agentSubscriber: ((update: AgentUpdate) => void) | null = null;
  const timelineActiveCounts = new Map<string, number>();
  const pills = new Map<
    string,
    { registration: PluginButtonRegistration; icon: (props: Record<string, unknown>) => unknown; onPress: () => void }
  >();

  const client = {
    addSettingsScreen: () => () => {},
    addTimelineRenderer: () => () => {},
    addComposerPill: (reg: {
      id: string;
      agentId: string;
      button: { icon: (props: Record<string, unknown>) => unknown; behavior?: { onPress?: () => void } };
    }) => {
      const registration: PluginButtonRegistration = {
        update: () => {},
        remove: () => {
          pills.delete(reg.agentId);
        },
      };
      pills.set(reg.agentId, {
        registration,
        icon: reg.button.icon,
        onPress: () => reg.button.behavior?.onPress?.(),
      });
      return registration;
    },
    rpc: async (contract: { name: string }, input: { agentId: string }) => ({
      ok: true,
      code: "OK",
      message: "ok",
      state: {
        agentId: input.agentId,
        summary: null,
        summaryRunning: false,
        autoSteer: { turnId: null, count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
        subagentSummaries: {},
      },
    }),
    paseo: {
      agents: {
        subscribe: (fn: (update: AgentUpdate) => void) => {
          agentSubscriber = fn;
          return () => {
            agentSubscriber = null;
          };
        },
        list: async () => ({
          entries: initialAgents.map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null },
          subscription: { release: async () => {} },
        }),
        ref: (agentId: string) => ({
          archive: async () => {},
          timeline: {
            refetch: async () => ({ epoch: "ep-1", entries: [] }),
            subscribe: () => {
              timelineActiveCounts.set(agentId, (timelineActiveCounts.get(agentId) ?? 0) + 1);
              return {
                release: async () => {
                  timelineActiveCounts.set(agentId, Math.max(0, (timelineActiveCounts.get(agentId) ?? 1) - 1));
                },
              };
            },
          },
        }),
      },
    },
  } as unknown as PluginClientContext;

  return {
    client,
    pills,
    emitAgentUpdate: (update: AgentUpdate) => agentSubscriber?.(update),
    getActiveTimelineSubscriptions: (agentId: string) => timelineActiveCounts.get(agentId) ?? 0,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

test("shared/layout.ts 正交矩阵校验 isMobileOrCompact 与 hasWebDom（含原生 DOM polyfill 反例）", () => {
  const g = globalThis as Record<string, unknown>;
  const prevDoc = g.document;
  const prevWin = g.window;

  try {
    // 无 DOM 全局对象场景
    delete g.document;
    delete g.window;

    assert.equal(isMobileOrCompact(undefined), true);
    assert.equal(isMobileOrCompact(null), true);
    assert.equal(hasWebDom(undefined), false);
    assert.equal(hasWebDom(null), false);

    const casesNoDom: Array<{ layout: PluginLayoutLike; mobileOrCompact: boolean; webDom: boolean }> = [
      { layout: { platform: "android", compact: false }, mobileOrCompact: true, webDom: false },
      { layout: { platform: "android", compact: true }, mobileOrCompact: true, webDom: false },
      { layout: { platform: "ios", compact: false }, mobileOrCompact: true, webDom: false },
      { layout: { platform: "ios", compact: true }, mobileOrCompact: true, webDom: false },
      { layout: { platform: "web", compact: true }, mobileOrCompact: true, webDom: false },
      { layout: { platform: "web", compact: false }, mobileOrCompact: false, webDom: false },
    ];
    for (const item of casesNoDom) {
      assert.equal(isMobileOrCompact(item.layout), item.mobileOrCompact);
      assert.equal(hasWebDom(item.layout), item.webDom);
    }

    // 注入全局 DOM polyfill（模拟原生环境挂载全局假 document/window 的反例）
    g.document = {};
    g.window = {};
    assert.equal(hasWebDom({ platform: "android", compact: false }), false, "android 挂全局 DOM polyfill 仍必须短路返回 false");
    assert.equal(hasWebDom({ platform: "android", compact: true }), false);
    assert.equal(hasWebDom({ platform: "ios", compact: false }), false, "ios 挂全局 DOM polyfill 仍必须短路返回 false");
    assert.equal(hasWebDom({ platform: "ios", compact: true }), false);
    assert.equal(hasWebDom({ platform: "web", compact: true }), true);
    assert.equal(hasWebDom({ platform: "web", compact: false }), true);
    assert.equal(isMobileOrCompact({ platform: "web", compact: true }), true);
    assert.equal(isMobileOrCompact({ platform: "web", compact: false }), false);

    // 缺失 window 或 document 其一时 Web 仍返回 hasWebDom === false
    delete g.window;
    assert.equal(hasWebDom({ platform: "web", compact: false }), false);
  } finally {
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
    if (prevWin === undefined) delete g.window;
    else g.window = prevWin;
  }
});

test("TC-MOB001-SD-01: Platform.OS android/ios（含全局 DOM polyfill）与 Web 首帧竞态消除及全平台活跃 DockControllerIcon", async () => {
  const mod = await import("../index.client");
  const contribute =
    (mod.default as unknown as { default?: (client: PluginClientContext) => () => void }).default ??
    (mod.default as unknown as (client: PluginClientContext) => () => void);

  const g = globalThis as Record<string, unknown>;
  const prevDoc = g.document;
  const prevWin = g.window;
  const prevStorage = g.localStorage;

  try {
    for (const nativeOs of ["android", "ios"] as const) {
      for (const withDomPolyfill of [false, true]) {
        let domAccessCount = 0;
        let storageAccessCount = 0;

        if (withDomPolyfill) {
          g.document = new Proxy(
            {
              head: null,
              createElement: () => ({}),
              getElementById: () => null,
              querySelector: () => null,
              querySelectorAll: () => [],
            },
            {
              get(target, prop) {
                domAccessCount += 1;
                return Reflect.get(target, prop);
              },
            },
          );
          g.window = new Proxy(
            {
              history: { pushState: () => {} },
              dispatchEvent: () => true,
            },
            {
              get(target, prop) {
                domAccessCount += 1;
                return Reflect.get(target, prop);
              },
            },
          );
          g.localStorage = {
            getItem() {
              storageAccessCount += 1;
              return null;
            },
            setItem() {
              storageAccessCount += 1;
            },
          };
        } else {
          delete g.document;
          delete g.window;
          delete g.localStorage;
        }

        mockPlatform.OS = nativeOs;
        const mainId = `main-${nativeOs}-${withDomPolyfill ? "poly" : "nodom"}`;
        const childId = `child-${nativeOs}-${withDomPolyfill ? "poly" : "nodom"}`;
        const harness = createIndexClientHarness([
          makeAgent(mainId, { status: "running" }),
          makeAgent(childId, { parentAgentId: mainId, status: "running" }),
        ]);

        const dispose = contribute(harness.client);
        try {
          await flushMicrotasks();

          // 合格主会话注册胶囊，子会话 0 胶囊，且零 DOM/localStorage 访问
          assert.equal(harness.pills.has(mainId), true, `${nativeOs} 合格主会话应注册胶囊`);
          assert.equal(harness.pills.has(childId), false, `${nativeOs} 子会话不得注册胶囊`);
          assert.equal(domAccessCount, 0, `${nativeOs} (polyfill=${withDomPolyfill}) startAgentSync 首帧 DOM 访问必须为 0`);
          assert.equal(storageAccessCount, 0, `${nativeOs} (polyfill=${withDomPolyfill}) localStorage 访问必须为 0`);

          // 在 DockControllerIcon 渲染前并发触发 remove（模拟早期事件），activePlatform 不得为 "web"
          harness.emitAgentUpdate({ kind: "remove", agentId: "missing-early-agent" });
          assert.equal(domAccessCount, 0, `${nativeOs} remove 事件不得触发 DOM 访问`);

          // 挂载 DockControllerIcon，校验全平台均渲染图标且激活监控订阅，同时 0 DOM/localStorage 访问
          const runner = new ReactHookRunner();
          const pill = harness.pills.get(mainId)!;
          const rendered = runner.render(pill.icon, {
            context: "agent",
            agentId: mainId,
            workspaceId: "ws-1",
            host: { id: "host-1" },
            size: 16,
            color: "#000",
            layout: { platform: nativeOs, compact: nativeOs === "android" },
            theme: TEST_THEME,
          });
          assert.notEqual(rendered, null, `${nativeOs} DockControllerIcon 不得返回 null`);
          assert.equal(harness.getActiveTimelineSubscriptions(mainId), 1, `${nativeOs} 应激活主会话监控订阅`);
          assert.equal(domAccessCount, 0, `${nativeOs} 渲染后 DOM 访问仍必须为 0`);
          assert.equal(storageAccessCount, 0, `${nativeOs} 渲染后 localStorage 访问仍必须为 0`);
          assert.equal(isSubagentDockMounted(mainId), false);
          runner.unmount();
        } finally {
          dispose();
        }
      }
    }

    // Web 无 DOM 首帧保守期测试：即使 Platform.OS === "web"，无 DOM 时绝不激活 .sd-card 挂载且零崩溃
    delete g.document;
    delete g.window;
    delete g.localStorage;
    mockPlatform.OS = "web";
    const webNoDomHarness = createIndexClientHarness([
      makeAgent("main-web-nodom", { status: "running" }),
      makeAgent("child-web-nodom", { parentAgentId: "main-web-nodom", status: "running" }),
    ]);
    const disposeNoDom = contribute(webNoDomHarness.client);
    try {
      await flushMicrotasks();
      assert.equal(webNoDomHarness.pills.has("main-web-nodom"), true);
      const runner = new ReactHookRunner();
      runner.render(webNoDomHarness.pills.get("main-web-nodom")!.icon, {
        context: "agent",
        agentId: "main-web-nodom",
        workspaceId: "ws-1",
        host: { id: "host-1" },
        size: 16,
        color: "#000",
        layout: { platform: "web", compact: false },
        theme: TEST_THEME,
      });
      assert.equal(webNoDomHarness.getActiveTimelineSubscriptions("main-web-nodom"), 1);
      assert.equal(isSubagentDockMounted("main-web-nodom"), false);
      runner.unmount();
    } finally {
      disposeNoDom();
    }
  } finally {
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
    if (prevWin === undefined) delete g.window;
    else g.window = prevWin;
    if (prevStorage === undefined) delete g.localStorage;
    else g.localStorage = prevStorage;
  }
});

test("TC-MOB001-SD-01 & SD-02 (N01): 首帧 activeCompact=null 不挂 DOM；切入 compact 递增 carrierMountEpoch 并阻断已入队 rAF/定时器/MutationObserver 复活，同时保留多父会话状态与 manualState", async () => {
  const g = globalThis as Record<string, unknown>;
  const prevDoc = g.document;
  const prevWin = g.window;
  const prevStorage = g.localStorage;
  const prevRO = g.ResizeObserver;
  const prevMO = g.MutationObserver;

  const memStorage = new Map<string, string>();
  const queuedRafs: Array<{ id: number; cancelled: boolean; fn: () => void }> = [];
  const queuedTimers: Array<{ id: number; cleared: boolean; fn: () => void }> = [];
  const createdObservers: Array<{ disconnected: boolean; fn: () => void }> = [];
  const createdResizeObservers: Array<{ disconnected: boolean }> = [];
  let nextRafId = 1;
  let nextTimerId = 100;

  const root = createFakeEl("body");
  const head = createFakeEl("head");
  root.appendChild(head);
  const surface = createFakeEl("div");
  const composerTrack = createFakeEl("div");
  const trackScroll = createFakeEl("div");
  trackScroll.setAttribute("data-testid", "composer-track-scroll");
  const pillAnchor = createFakeEl("div");
  trackScroll.appendChild(pillAnchor);
  composerTrack.appendChild(trackScroll);

  const composerNext = createFakeEl("div");
  const textarea = createFakeEl("textarea");
  const toolbar = createFakeEl("div");
  toolbar.setAttribute("data-testid", "agent-controls-toolbar");
  composerNext.appendChild(textarea);
  composerNext.appendChild(toolbar);

  surface.appendChild(composerTrack);
  root.appendChild(surface);

  const installSlotDom = (hasSlot: boolean) => {
    if (hasSlot) {
      if (composerNext.parentElement !== surface) {
        surface.appendChild(composerNext);
      }
    } else {
      composerNext.remove();
    }
  };

  g.localStorage = {
    getItem: (k: string) => memStorage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      memStorage.set(k, v);
    },
  };
  g.document = {
    head,
    body: root,
    documentElement: root,
    createElement: (tag: string) => createFakeEl(tag),
    getElementById: (id: string) => head.querySelector(`#${id}`) ?? root.querySelector(`#${id}`),
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
  };
  g.window = {
    history: { pushState: () => {} },
    dispatchEvent: () => true,
    getComputedStyle: () => ({ flexGrow: "0", overflow: "visible", flexDirection: "row" }),
    requestAnimationFrame: (fn: () => void) => {
      const id = nextRafId++;
      queuedRafs.push({ id, cancelled: false, fn });
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      const hit = queuedRafs.find((item) => item.id === id);
      if (hit) hit.cancelled = true;
    },
    setTimeout: (fn: () => void) => {
      const id = nextTimerId++;
      queuedTimers.push({ id, cleared: false, fn });
      return id;
    },
    clearTimeout: (id: number) => {
      const hit = queuedTimers.find((item) => item.id === id);
      if (hit) hit.cleared = true;
    },
  };
  g.ResizeObserver = class MockResizeObserver {
    private readonly record = { disconnected: false };
    constructor(_cb: () => void) {
      createdResizeObservers.push(this.record);
    }
    observe() {}
    disconnect() {
      this.record.disconnected = true;
    }
  };
  g.MutationObserver = class MockMutationObserver {
    private readonly record: { disconnected: boolean; fn: () => void };
    constructor(cb: () => void) {
      this.record = { disconnected: false, fn: cb };
      createdObservers.push(this.record);
    }
    observe() {}
    disconnect() {
      this.record.disconnected = true;
    }
  };

  try {
    // Part A: 直接测试 client/web.ts N01 压栈异步回调在 detachSubagentDockCarrier 切入 compact 后彻底拦截 + 多父会话记忆保留
    installSlotDom(true);
    const longBlocked = "等待外部审批通过后再执行全量发布，请确认当前变更边界和风险清单";
    const makeOpts = (parentAgentId: string, compact = false) => ({
      platform: "web" as const,
      compact,
      anchorEl: pillAnchor,
      parentAgentId,
      visible: true,
      subagents: [makeAgent(`sub-${parentAgentId}`, { parentAgentId, status: "running" })],
      archivingIds: new Set<string>(),
      theme: TEST_THEME,
      hud: {
        mainAgentStatus: "running" as const,
        remoteState: {
          agentId: parentAgentId,
          summary: {
            goal: "测试宽窄载体保留",
            blocked: longBlocked,
            reviewFindings: [],
            runner: "pi" as const,
            model: "grok",
            updatedAt: "2026-12-01T10:00:00.000Z",
          },
          summaryRunning: false,
          autoSteer: { turnId: null, count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
          subagentSummaries: {},
        },
      },
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });

    // 先为 p01、p02 各自写入 Web manualState 并展开长阻塞条
    memStorage.set("session-dock:ui:v1:p01", JSON.stringify({ manualState: "expanded", dismissedIssueKeys: [], updatedAt: 100 }));
    memStorage.set("session-dock:ui:v1:p02", JSON.stringify({ manualState: "collapsed", dismissedIssueKeys: ["k1"], updatedAt: 200 }));

    syncSubagentDock(makeOpts("p01", false));
    root.querySelector(".sd-hud-blocked-toggle")!.click();
    assert.equal(root.querySelector(".sd-hud-blocked-toggle")?.textContent, "收起");
    detachSubagentDockCarrier("web", "p01");

    syncSubagentDock(makeOpts("p02", false));
    root.querySelector(".sd-hud-blocked-toggle")!.click();
    assert.equal(root.querySelector(".sd-hud-blocked-toggle")?.textContent, "收起");
    detachSubagentDockCarrier("web", "p02");

    // 令插槽暂时缺席，宽屏同步 p01 压入待挂载 rAF、slot observer timer 与 MutationObserver
    installSlotDom(false);
    const epochBefore = getCarrierMountEpoch("p01");
    syncSubagentDock(makeOpts("p01", false));
    assert.equal(queuedRafs.length > 0, true, "插槽缺席时应入队待挂载 rAF");
    assert.equal(queuedTimers.length > 0, true, "插槽缺席时应入队 slot observer 定时器");
    assert.equal(createdObservers.length > 0, true, "插槽缺席时应创建 MutationObserver");

    // 切入 compact: true 并触发纯载体清理 detachSubagentDockCarrier("web")
    detachSubagentDockCarrier("web");
    const epochAfter = getCarrierMountEpoch("p01");
    assert.ok(epochAfter > epochBefore, "detachSubagentDockCarrier 必须递增 carrierMountEpoch");
    assert.equal(queuedRafs.every((r) => r.cancelled), true, "必须同步取消全部待挂载 rAF");
    assert.equal(queuedTimers.every((t) => t.cleared), true, "必须同步清理全部待挂载定时器");
    assert.equal(createdObservers.every((o) => o.disconnected), true, "必须同步断开全部 slot MutationObserver");
    assert.equal(createdResizeObservers.every((o) => o.disconnected), true, "必须断开 ResizeObserver");

    // 模拟插槽 DOM 迟到出现，并且已经被压栈的旧 rAF / 定时器 / MutationObserver 回调全部晚到执行
    installSlotDom(true);
    for (const raf of queuedRafs) raf.fn();
    for (const timer of queuedTimers) timer.fn();
    for (const obs of createdObservers) obs.fn();

    assert.equal(isSubagentDockMounted("p01"), false, "旧 epoch 回调不得复活 p01 .sd-card");
    assert.equal(root.querySelectorAll(".sd-card").length, 0, "切入 compact 后 DOM 中 .sd-card 重建次数必须为 0");

    // 验证 compact: true 传入 syncSubagentDock 也不得挂载任何 .sd-card
    syncSubagentDock(makeOpts("p01", true));
    assert.equal(root.querySelectorAll(".sd-card").length, 0);

    // 切回宽屏：p01、p02 均可正常挂载且保留各自 blockedExpandedByParent 与 Web manualState
    syncSubagentDock(makeOpts("p01", false));
    assert.equal(isSubagentDockMounted("p01"), true);
    assert.equal(root.querySelector(".sd-hud-blocked-toggle")?.textContent, "收起", "p01 阻塞条展开记忆不得丢失");
    assert.equal(JSON.parse(memStorage.get("session-dock:ui:v1:p01")!).manualState, "expanded", "p01 manualState 不得丢失");
    detachSubagentDockCarrier("web", "p01");

    syncSubagentDock(makeOpts("p02", false));
    assert.equal(root.querySelector(".sd-hud-blocked-toggle")?.textContent, "收起", "p02 阻塞条展开记忆不得丢失");
    assert.equal(JSON.parse(memStorage.get("session-dock:ui:v1:p02")!).manualState, "collapsed", "p02 manualState 不得丢失");

    // 对照验证 unmountSubagentDock(..., { purgeSessionState: true }) 仅清理目标会话 p02 内存状态
    unmountSubagentDock("web", "p02", { purgeSessionState: true });
    syncSubagentDock(makeOpts("p02", false));
    assert.equal(root.querySelector(".sd-hud-blocked-toggle")?.textContent, "展开", "purgeSessionState=true 后 p02 阻塞条应回到默认收起态");
    unmountSubagentDock("web", "p02", { purgeSessionState: true });

    syncSubagentDock(makeOpts("p01", false));
    assert.equal(root.querySelector(".sd-hud-blocked-toggle")?.textContent, "收起", "清理 p02 不得误清 p01 阻塞条展开记忆");
    unmountSubagentDock("web", undefined, { purgeSessionState: true });

    // Part B: 驱动完整 contribute() + DockControllerIcon 验证首帧 activeCompact=null 不挂 DOM，宽->窄->宽生命周期
    mockPlatform.OS = "web";
    installSlotDom(true);
    memStorage.set("session-dock:ui:v1:p-life", JSON.stringify({ manualState: "expanded", dismissedIssueKeys: [], updatedAt: 300 }));
    const mod = await import("../index.client");
    const contribute =
      (mod.default as unknown as { default?: (client: PluginClientContext) => () => void }).default ??
      (mod.default as unknown as (client: PluginClientContext) => () => void);
    const harness = createIndexClientHarness([
      makeAgent("p-life", { status: "running" }),
      makeAgent("c-life", { parentAgentId: "p-life", status: "running" }),
    ]);
    const dispose = contribute(harness.client);
    try {
      await flushMicrotasks();
      // 首帧 DockControllerIcon 尚未渲染（activeCompact === null），严禁提前挂载 .sd-card
      assert.equal(root.querySelectorAll(".sd-card").length, 0, "首帧未拿到 layout 前不得挂载 .sd-card");

      const runner = new ReactHookRunner({ anchorEl: pillAnchor });
      const pill = harness.pills.get("p-life")!;
      // 1. 首帧以 web + compact: true 渲染 -> 仍不得挂载 .sd-card，且监控活跃
      runner.render(pill.icon, {
        context: "agent",
        agentId: "p-life",
        workspaceId: "ws-1",
        host: { id: "host-1" },
        size: 16,
        color: "#000",
        layout: { platform: "web", compact: true },
        theme: TEST_THEME,
      });
      assert.equal(root.querySelectorAll(".sd-card").length, 0, "web + compact 不得挂载 .sd-card");
      assert.equal(harness.getActiveTimelineSubscriptions("p-life"), 1, "web + compact 应保持监控活跃");

      // 2. 切入 web + compact: false 宽屏 -> 正常挂载 .sd-card
      runner.render(pill.icon, {
        context: "agent",
        agentId: "p-life",
        workspaceId: "ws-1",
        host: { id: "host-1" },
        size: 16,
        color: "#000",
        layout: { platform: "web", compact: false },
        theme: TEST_THEME,
      });
      assert.equal(root.querySelectorAll(".sd-card").length, 1, "web + !compact 应挂载 .sd-card");

      // 3. 切回 web + compact: true -> 卸载 .sd-card 但保留 manualState
      runner.render(pill.icon, {
        context: "agent",
        agentId: "p-life",
        workspaceId: "ws-1",
        host: { id: "host-1" },
        size: 16,
        color: "#000",
        layout: { platform: "web", compact: true },
        theme: TEST_THEME,
      });
      assert.equal(root.querySelectorAll(".sd-card").length, 0, "切入 compact 应清理 .sd-card");
      assert.equal(JSON.parse(memStorage.get("session-dock:ui:v1:p-life")!).manualState, "expanded");
      assert.equal(harness.getActiveTimelineSubscriptions("p-life"), 1, "切入 compact 不得中断监控订阅");
      runner.unmount();
    } finally {
      dispose();
    }
  } finally {
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
    if (prevWin === undefined) delete g.window;
    else g.window = prevWin;
    if (prevStorage === undefined) delete g.localStorage;
    else g.localStorage = prevStorage;
    if (prevRO === undefined) delete g.ResizeObserver;
    else g.ResizeObserver = prevRO;
    if (prevMO === undefined) delete g.MutationObserver;
    else g.MutationObserver = prevMO;
  }
});
