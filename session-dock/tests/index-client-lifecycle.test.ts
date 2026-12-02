import assert from "node:assert/strict";
import Module from "node:module";
import test from "node:test";
import React from "react";
import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import {
  // 原因：引入 getTrackedAgent 供延迟分页与销毁期分页回写单测核验快照未被污染；业务背景：CR P1-1 与 CR P2；影响范围：tests/index-client-lifecycle.test.ts。
  getTrackedAgent,
  getTrackedAgentLastKnownUsage,
  getTrackedAgentTurnTiming,
} from "../client/agent-store";
import type { SubagentSnapshotLike } from "../shared/subagents";

// 原因：拦截 react-native 与 @getpaseo/plugin/client/ui 的原生 UI 依赖，使单测可直接驱动 index.client.tsx 的真实生命周期与 React hooks；业务背景：CR P1-1 客户端生命周期回归；影响范围：tests/index-client-lifecycle.test.ts。
type LoadFn = (request: string, parent: unknown, isMain: boolean) => unknown;
const moduleAny = Module as unknown as { _load: LoadFn };
const originalModuleLoad = moduleAny._load;
moduleAny._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === "react-native") {
    return {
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
  // 原因：支持按需开启响应式重渲染并记录重渲染次数，供假时钟驱动 syncElapsedTicker 端到端校验自动重绘；业务背景：CR P2 提升 ticker 单测严谨度；影响范围：ReactHookRunner。
  private readonly autoRerender: boolean;
  private lastComponent: ((props: never) => unknown) | null = null;
  private lastProps: unknown = null;
  private mounted = false;
  public renderCount = 0;

  // 需要挂载卡片的用例显式提供该窗格的宿主锚点，模拟 React 在 effect 前提交 ref。
  private readonly anchorEl: unknown;

  constructor(options?: { autoRerender?: boolean; anchorEl?: unknown }) {
    this.autoRerender = Boolean(options?.autoRerender);
    this.anchorEl = options?.anchorEl;
  }

  render<P>(Component: (props: P) => unknown, props: P): void {
    // 原因：缓存最近一次渲染组件与 props，使 setState 触发时可自动重绘；业务背景：CR P2 真实模拟 React 状态更新重绘；影响范围：ReactHookRunner。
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
          // 原因：在 autoRerender 开启且已挂载、状态确实变化时自动触发组件重绘；业务背景：验证 1s setInterval 回调真实驱动 UI 刷新而非手动调用 render；影响范围：ReactHookRunner。
          if (this.autoRerender && this.mounted && !Object.is(prevVal, nextVal) && this.lastComponent) {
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
  }

  unmount(): void {
    // 原因：标记已卸载以阻断卸载后残留回调触发重渲染；业务背景：CR P2 真实模拟组件卸载；影响范围：ReactHookRunner。
    this.mounted = false;
    for (const slot of this.slots) {
      if (typeof slot.cleanup === "function") {
        slot.cleanup();
        slot.cleanup = undefined;
      }
    }
  }
}

function makeAgent(
  id: string,
  opts: Partial<SubagentSnapshotLike> & {
    activeTurn?: { turnId: string; startedAt?: string | null } | null;
  } = {},
): SubagentSnapshotLike & { activeTurn?: { turnId: string; startedAt?: string | null } | null } {
  return {
    id,
    workspaceId: "ws-1",
    provider: "codex",
    status: "running",
    // 原因：使用当前时间避免跨自然日后被误判为 10m 无进展 stuck；业务背景：CR P1-1 生命周期单测；影响范围：makeAgent。
    updatedAt: new Date().toISOString(),
    ...opts,
  };
}

function createIndexClientHarness(
  initialAgents: SubagentSnapshotLike[],
  options?: {
    // 原因：允许测试注入自定义分页 list 实现以模拟首屏/后续分页延迟 resolve 与 dispose 竞态；业务背景：CR P1-1 与 CR P2 异步分页回归；影响范围：createIndexClientHarness。
    listImpl?: (req?: { page?: { cursor?: string | null } }) => Promise<{
      entries: Array<{ agent: SubagentSnapshotLike }>;
      pageInfo: { hasMore: boolean; nextCursor: string | null };
      subscription?: { release: () => Promise<void> };
    }>;
  },
) {
  type AgentUpdate =
    | { kind: "upsert"; agent: SubagentSnapshotLike }
    | { kind: "remove"; agentId: string };
  let agentSubscriber: ((update: AgentUpdate) => void) | null = null;
  const timelineUnsubCounts = new Map<string, number>();
  const timelineActiveCounts = new Map<string, number>();
  const archiveCalls: string[] = [];
  const rpcCalls: string[] = [];
  const pills = new Map<
    string,
    { registration: PluginButtonRegistration; icon: (props: never) => unknown; onPress: () => void }
  >();

  const client = {
    addSettingsScreen: () => () => {},
    addTimelineRenderer: () => () => {},
    addComposerPill: (reg: {
      id: string;
      agentId: string;
      button: { icon: (props: never) => unknown; behavior?: { onPress?: () => void } };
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
    rpc: async (contract: { name: string }, input: { agentId: string }) => {
      rpcCalls.push(`${contract.name}:${input.agentId}`);
      return {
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
      };
    },
    paseo: {
      agents: {
        subscribe: (fn: (update: AgentUpdate) => void) => {
          agentSubscriber = fn;
          return () => {
            agentSubscriber = null;
          };
        },
        list: async (req?: { page?: { cursor?: string | null } }) => {
          // 原因：若测试注入了自定义分页器则委托执行，否则返回默认单页初始列表；业务背景：支持延迟分页与销毁期分页回归；影响范围：createIndexClientHarness。
          if (options?.listImpl) {
            return options.listImpl(req);
          }
          return {
            entries: initialAgents.map((agent) => ({ agent })),
            pageInfo: { hasMore: false, nextCursor: null },
            subscription: { release: async () => {} },
          };
        },
        ref: (agentId: string) => ({
          archive: async () => {
            archiveCalls.push(agentId);
          },
          timeline: {
            refetch: async () => ({ epoch: "ep-1", entries: [] }),
            subscribe: () => {
              timelineActiveCounts.set(agentId, (timelineActiveCounts.get(agentId) ?? 0) + 1);
              return {
                release: async () => {
                  timelineActiveCounts.set(agentId, Math.max(0, (timelineActiveCounts.get(agentId) ?? 1) - 1));
                  timelineUnsubCounts.set(agentId, (timelineUnsubCounts.get(agentId) ?? 0) + 1);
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
    archiveCalls,
    rpcCalls,
    emitAgentUpdate: (update: AgentUpdate) => agentSubscriber?.(update),
    getActiveSubscriptions: (agentId: string) => timelineActiveCounts.get(agentId) ?? 0,
    getUnsubscribeCount: (agentId: string) => timelineUnsubCounts.get(agentId) ?? 0,
  };
}

function makeIconProps(agentId: string) {
  return {
    context: "agent" as const,
    agentId,
    workspaceId: "ws-1",
    host: { id: "host-1" },
    size: 16,
    color: "#000",
    layout: { platform: "web" as const },
    theme: {
      colors: {
        statusDanger: "#f00",
        statusWarning: "#fa0",
        statusSuccess: "#0a0",
      },
    },
  } as never;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

test("CR P1-1 (1): 打开子会话或离开 Composer 卸载图标时按 owner 清理订阅与定时器，且不误清已接管新主会话", async (t) => {
  // 原因：在 TDD RED 阶段直接挂载 index.client.tsx 的 DockControllerIcon 验证生命周期绑定与 owner 清理；业务背景：CR P1-1 第 1 项；影响范围：index.client.tsx。
  // 原因：合并 dfc296d 后 isWebEnvironment("web") 要求存在 document/window，Node 测试环境下需注入最小 Web 全局对象并于 finally 还原；业务背景：兼容移动端 P0 守卫；影响范围：tests/index-client-lifecycle.test.ts。
  const g = globalThis as unknown as { document?: unknown; window?: unknown };
  const prevDoc = g.document;
  const prevWin = g.window;
  g.document = {
    head: null,
    createElement: () => ({}),
    getElementById: () => null,
    querySelector: () => null,
  };
  g.window = {
    history: { pushState: () => {} },
    dispatchEvent: () => true,
  };

  const mod = await import("../index.client");
  const contribute =
    (mod.default as unknown as { default?: (client: PluginClientContext) => () => void }).default ??
    (mod.default as unknown as (client: PluginClientContext) => () => void);

  t.mock.timers.enable({ apis: ["setInterval"], now: 1_796_000_000_000 });

  const main1 = makeAgent("main-1");
  const main2 = makeAgent("main-2");
  const child1 = makeAgent("child-1", { parentAgentId: "main-1" });
  const harness = createIndexClientHarness([main1, main2, child1]);
  const disposePlugin = contribute(harness.client);

  try {
    await flushMicrotasks();
    const pill1 = harness.pills.get("main-1");
    const pill2 = harness.pills.get("main-2");
    assert.ok(pill1);
    assert.ok(pill2);

    const runner1 = new ReactHookRunner();
    runner1.render(pill1.icon, makeIconProps("main-1"));
    await flushMicrotasks();

    assert.equal(harness.getActiveSubscriptions("main-1"), 1);
    assert.equal(harness.getActiveSubscriptions("child-1"), 1);
    const rpcCountAfterMount = harness.rpcCalls.length;
    assert.equal(rpcCountAfterMount, 1);

    // 模拟离开 Composer 或切到子会话：卸载 main-1 的图标，必须释放主/子订阅与 10s RPC 定时器
    runner1.unmount();
    assert.equal(harness.getActiveSubscriptions("main-1"), 0);
    assert.equal(harness.getActiveSubscriptions("child-1"), 0);
    assert.equal(harness.getUnsubscribeCount("main-1"), 1);
    assert.equal(harness.getUnsubscribeCount("child-1"), 1);

    t.mock.timers.tick(15_000);
    await flushMicrotasks();
    assert.equal(harness.rpcCalls.length, rpcCountAfterMount);

    // 验证 owner 保护：main-2 抢先挂载接管后，迟到卸载的 main-1 不能误清 main-2
    const runner1B = new ReactHookRunner();
    const runner2 = new ReactHookRunner();
    runner1B.render(pill1.icon, makeIconProps("main-1"));
    runner2.render(pill2.icon, makeIconProps("main-2"));
    await flushMicrotasks();
    assert.equal(harness.getActiveSubscriptions("main-2"), 1);

    runner1B.unmount();
    assert.equal(harness.getActiveSubscriptions("main-2"), 1);

    runner2.unmount();
    assert.equal(harness.getActiveSubscriptions("main-2"), 0);
  } finally {
    disposePlugin();
    g.document = prevDoc;
    g.window = prevWin;
  }
});

test("CR P1-1 (2): Agent 列表 remove 与本地归档删除子 Agent 后立即同步监控槽释放订阅", async (t) => {
  const mod = await import("../index.client");
  const contribute =
    (mod.default as unknown as { default?: (client: PluginClientContext) => () => void }).default ??
    (mod.default as unknown as (client: PluginClientContext) => () => void);

  // 原因：在 TDD 阶段验证列表 remove 与本地归档点击后监控槽立即同步清理；业务背景：CR P1-1 第 2 项；影响范围：index.client.tsx。
  const main1 = makeAgent("main-1");
  const childRemove = makeAgent("child-remove", { parentAgentId: "main-1" });
  const childArchive = makeAgent("child-archive", {
    parentAgentId: "main-1",
    status: "running",
    activeTurn: { turnId: "ta-1" },
  });

  const pillUpdates: Array<{ label?: string }> = [];
  const g = globalThis as unknown as { document?: unknown; window?: unknown };
  const prevDoc = g.document;
  const prevWin = g.window;

  interface MiniEl {
    tagName: string;
    id: string;
    className: string;
    textContent: string | null;
    disabled?: boolean;
    dataset: Record<string, string | undefined>;
    attrs: Map<string, string>;
    children: MiniEl[];
    parentElement: MiniEl | null;
    style: { setProperty: (n: string, v: string) => void; [k: string]: unknown };
    listeners: Map<string, Array<(e: { stopPropagation(): void; preventDefault(): void }) => void>>;
    readonly firstElementChild: MiniEl | null;
    readonly nextElementSibling: MiniEl | null;
    readonly previousElementSibling: MiniEl | null;
    setAttribute(n: string, v: string): void;
    getAttribute(n: string): string | null;
    appendChild(c: MiniEl): MiniEl;
    insertBefore(n: MiniEl, r: MiniEl | null): MiniEl;
    replaceChildren(...nodes: MiniEl[]): void;
    remove(): void;
    querySelector(sel: string): MiniEl | null;
    querySelectorAll(sel: string): MiniEl[];
    addEventListener(type: string, fn: (e: { stopPropagation(): void; preventDefault(): void }) => void): void;
    click(): void;
    getBoundingClientRect(): { left: number; right: number; width: number };
  }

  const makeEl = (tagName: string): MiniEl => {
    const el: MiniEl = {
      tagName: tagName.toUpperCase(),
      id: "",
      className: "",
      textContent: null,
      dataset: {},
      attrs: new Map(),
      children: [],
      parentElement: null,
      style: { setProperty() {} },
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
      setAttribute(n, v) {
        el.attrs.set(n, v);
      },
      getAttribute(n) {
        return el.attrs.get(n) ?? null;
      },
      appendChild(c) {
        c.parentElement = el;
        el.children.push(c);
        return c;
      },
      insertBefore(n, r) {
        n.parentElement = el;
        const idx = r ? el.children.indexOf(r) : -1;
        if (idx === -1) el.children.push(n);
        else el.children.splice(idx, 0, n);
        return n;
      },
      replaceChildren(...nodes) {
        el.children = [];
        for (const n of nodes) el.appendChild(n);
      },
      remove() {
        if (!el.parentElement) return;
        const idx = el.parentElement.children.indexOf(el);
        if (idx >= 0) el.parentElement.children.splice(idx, 1);
        el.parentElement = null;
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel) {
        const res: MiniEl[] = [];
        const parts = sel.split(",").map((s) => s.trim());
        const matchPart = (node: MiniEl, part: string) => {
          if (part.startsWith(".")) return node.className.split(/\s+/).includes(part.slice(1));
          if (part.startsWith("[")) {
            const m = part.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
            if (!m) return false;
            const attrVal = node.getAttribute(m[1]!);
            return m[2] !== undefined ? attrVal === m[2] : attrVal !== null;
          }
          return node.tagName.toLowerCase() === part.toLowerCase();
        };
        const walk = (node: MiniEl) => {
          for (const c of node.children) {
            if (parts.some((p) => matchPart(c, p))) res.push(c);
            walk(c);
          }
        };
        walk(el);
        return res;
      },
      addEventListener(type, fn) {
        const list = el.listeners.get(type) ?? [];
        list.push(fn);
        el.listeners.set(type, list);
      },
      click() {
        for (const fn of el.listeners.get("click") ?? []) {
          fn({ stopPropagation() {}, preventDefault() {} });
        }
      },
      getBoundingClientRect() {
        return { left: 0, right: 320, width: 320 };
      },
    };
    return el;
  };

  const root = makeEl("div");
  const head = makeEl("head");
  const surface = makeEl("div");
  const composerTrack = makeEl("div");
  const anchorEl = composerTrack.appendChild(makeEl("span"));
  const composerNext = makeEl("div");
  const toolbar = makeEl("div");
  toolbar.setAttribute("data-testid", "agent-controls-toolbar");
  const textarea = makeEl("textarea");
  composerNext.appendChild(textarea);
  composerNext.appendChild(toolbar);
  surface.appendChild(composerTrack);
  surface.appendChild(composerNext);
  root.appendChild(surface);

  g.document = {
    head,
    createElement: (tag: string) => makeEl(tag),
    getElementById: (id: string) => {
      const stack = [...root.children, ...head.children];
      while (stack.length > 0) {
        const cur = stack.shift()!;
        if (cur.id === id) return cur;
        stack.push(...cur.children);
      }
      return null;
    },
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
  };
  g.window = { history: { pushState() {} }, dispatchEvent() { return true; } };
  t.after(() => {
    g.document = prevDoc;
    g.window = prevWin;
  });

  const baseHarness = createIndexClientHarness([main1, childRemove, childArchive]);
  const origRef = baseHarness.client.paseo.agents.ref.bind(baseHarness.client.paseo.agents);
  const clientWithLoop = {
    ...baseHarness.client,
    addComposerPill: (reg: Parameters<typeof baseHarness.client.addComposerPill>[0]) => {
      const origReg = baseHarness.client.addComposerPill(reg);
      return {
        update(patch: { label?: string }) {
          pillUpdates.push(patch);
          origReg.update(patch);
        },
        remove() {
          origReg.remove();
        },
      };
    },
    paseo: {
      ...baseHarness.client.paseo,
      agents: {
        ...baseHarness.client.paseo.agents,
        ref(agentId: string) {
          const baseRef = origRef(agentId);
          if (agentId !== "child-archive") return baseRef;
          return {
            ...baseRef,
            timeline: {
              ...baseRef.timeline,
              refetch: async () => ({
                epoch: "ep-arch",
                agent: { status: "running", activeTurn: { turnId: "ta-1" } },
                entries: [1, 2, 3, 4].map((i) => ({
                  turnId: "ta-1",
                  timestamp: 1_796_000_000_000 - (5 - i) * 1000,
                  item: {
                    type: "tool_call",
                    callId: `c${i}`,
                    name: "read",
                    status: "completed",
                    error: null,
                    detail: { type: "read", filePath: "dup.ts" },
                  },
                })),
              }),
            },
          };
        },
      },
    },
  } as unknown as PluginClientContext;

  const disposePlugin = contribute(clientWithLoop);

  try {
    await flushMicrotasks();
    const pill1 = baseHarness.pills.get("main-1");
    assert.ok(pill1);

    const runner = new ReactHookRunner({ anchorEl });
    runner.render(pill1.icon, makeIconProps("main-1"));
    await flushMicrotasks();

    assert.equal(baseHarness.getActiveSubscriptions("child-remove"), 1);
    assert.equal(baseHarness.getActiveSubscriptions("child-archive"), 1);

    // 1) 列表 remove 事件触发后必须立即释放 child-remove 订阅，无需等待下一次 upsert
    baseHarness.emitAgentUpdate({ kind: "remove", agentId: "child-remove" });
    assert.equal(baseHarness.getActiveSubscriptions("child-remove"), 0);
    assert.equal(baseHarness.getUnsubscribeCount("child-remove"), 1);

    // 2) child-archive 转为 idle（保留 looping 告警 -> 触发展开与归档按钮）后点击本地归档，必须立即清理监控槽
    baseHarness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent("child-archive", { parentAgentId: "main-1", status: "idle" }),
    });
    await flushMicrotasks();
    runner.render(pill1.icon, makeIconProps("main-1"));
    await flushMicrotasks();

    const archiveBtn = root.querySelector(".sd-archive-btn");
    assert.ok(archiveBtn, "应渲染 child-archive 的本地归档按钮");
    archiveBtn.click();
    await flushMicrotasks();
    assert.deepEqual(baseHarness.archiveCalls, ["child-archive"]);

    // 若本地归档未同步清理 subMonitors，则重新 upsert 同 id idle 会暴露残留 looping 告警标签
    pillUpdates.length = 0;
    baseHarness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent("child-archive", { parentAgentId: "main-1", status: "idle" }),
    });
    assert.equal(pillUpdates.some((u) => u.label?.includes("告警")), false);

    // 3) 列表 remove 移除主会话自身时也必须立即释放主与子槽订阅
    baseHarness.emitAgentUpdate({ kind: "remove", agentId: "main-1" });
    assert.equal(baseHarness.getActiveSubscriptions("main-1"), 0);

    runner.unmount();
  } finally {
    disposePlugin();
  }
});

test("index.client 透传主会话耗时与合并后 Token 至顶栏 .sd-main-metrics，并在 remove 与 dispose 时清理回合计时状态", async (t) => {
  const mod = await import("../index.client");
  const contribute =
    (mod.default as unknown as { default?: (client: PluginClientContext) => () => void }).default ??
    (mod.default as unknown as (client: PluginClientContext) => () => void);

  const mainCreated = "2026-12-01T10:00:00.000Z";
  const mainTurnStart = "2026-12-01T10:05:00.000Z";
  const mainInitial = makeAgent("main-metrics", {
    provider: "antigravity",
    status: "running",
    createdAt: mainCreated,
    activeTurn: { turnId: "turn-m1", startedAt: mainTurnStart },
    updatedAt: "2026-12-01T10:06:00.000Z",
    lastUsage: {
      contextWindowUsedTokens: 82_000,
      inputTokens: 1_800,
      cachedInputTokens: 87_000,
      outputTokens: 164,
    },
  });
  const secondMain = makeAgent("main-dispose", {
    provider: "codex",
    status: "running",
    createdAt: mainCreated,
    activeTurn: { turnId: "turn-d1", startedAt: mainTurnStart },
    updatedAt: "2026-12-01T10:06:00.000Z",
  });

  // 原因：复用真实 DOM 桩与内存 localStorage 验证 index.client.tsx -> trackedAgentStore -> syncSubagentDock 端到端链路；业务背景：集成验收主会话顶栏指标与空闲展开保留展示及生命周期清理；影响范围：index.client.tsx。
  const g = globalThis as unknown as {
    document?: unknown;
    window?: unknown;
    localStorage?: { getItem(k: string): string | null; setItem(k: string, v: string): void };
  };
  const prevDoc = g.document;
  const prevWin = g.window;
  const prevStorage = g.localStorage;
  const memStorage = new Map<string, string>();
  g.localStorage = {
    getItem: (k: string) => memStorage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      memStorage.set(k, v);
    },
  };

  interface MiniEl {
    tagName: string;
    id: string;
    className: string;
    textContent: string | null;
    disabled?: boolean;
    title?: string;
    type?: string;
    dataset: Record<string, string | undefined>;
    attrs: Map<string, string>;
    children: MiniEl[];
    parentElement: MiniEl | null;
    style: { setProperty: () => void };
    readonly firstElementChild: MiniEl | null;
    readonly nextElementSibling: MiniEl | null;
    readonly previousElementSibling: MiniEl | null;
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    appendChild(c: MiniEl): MiniEl;
    insertBefore(n: MiniEl, r: MiniEl | null): MiniEl;
    replaceChildren(...ns: MiniEl[]): void;
    remove(): void;
    querySelector(sel: string): MiniEl | null;
    querySelectorAll(sel: string): MiniEl[];
    addEventListener(type: string, fn: (ev: { stopPropagation(): void; preventDefault(): void }) => void): void;
    getBoundingClientRect(): { left: number; right: number; width: number };
  }

  const makeEl = (tagName: string): MiniEl => {
    const el: MiniEl = {
      tagName,
      id: "",
      className: "",
      textContent: null,
      dataset: {},
      attrs: new Map(),
      children: [],
      parentElement: null,
      style: { setProperty() {} },
      get firstElementChild() {
        return el.children[0] ?? null;
      },
      get nextElementSibling() {
        if (!el.parentElement) return null;
        const i = el.parentElement.children.indexOf(el);
        return i >= 0 ? (el.parentElement.children[i + 1] ?? null) : null;
      },
      get previousElementSibling() {
        if (!el.parentElement) return null;
        const i = el.parentElement.children.indexOf(el);
        return i > 0 ? (el.parentElement.children[i - 1] ?? null) : null;
      },
      setAttribute(k, v) {
        el.attrs.set(k, v);
      },
      getAttribute(k) {
        return el.attrs.get(k) ?? null;
      },
      appendChild(c) {
        c.remove();
        c.parentElement = el;
        el.children.push(c);
        return c;
      },
      insertBefore(n, r) {
        n.remove();
        n.parentElement = el;
        if (!r) {
          el.children.push(n);
          return n;
        }
        const i = el.children.indexOf(r);
        if (i === -1) el.children.push(n);
        else el.children.splice(i, 0, n);
        return n;
      },
      replaceChildren(...ns) {
        for (const o of el.children) o.parentElement = null;
        el.children = [];
        for (const n of ns) el.appendChild(n);
      },
      remove() {
        if (!el.parentElement) return;
        const i = el.parentElement.children.indexOf(el);
        if (i >= 0) el.parentElement.children.splice(i, 1);
        el.parentElement = null;
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel) {
        const res: MiniEl[] = [];
        const parts = sel.split(",").map((s) => s.trim());
        const matchPart = (node: MiniEl, part: string) => {
          if (part.startsWith(".")) return node.className.split(/\s+/).includes(part.slice(1));
          if (part.startsWith("[")) {
            const m = part.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
            if (!m) return false;
            const attrVal = node.getAttribute(m[1]!);
            return m[2] !== undefined ? attrVal === m[2] : attrVal !== null;
          }
          return node.tagName.toLowerCase() === part.toLowerCase();
        };
        const walk = (node: MiniEl) => {
          for (const c of node.children) {
            if (parts.some((p) => matchPart(c, p))) res.push(c);
            walk(c);
          }
        };
        walk(el);
        return res;
      },
      addEventListener() {},
      getBoundingClientRect() {
        return { left: 0, right: 480, width: 480 };
      },
    };
    return el;
  };

  const root = makeEl("div");
  const head = makeEl("head");
  const surface = makeEl("div");
  const composerTrack = makeEl("div");
  const anchorEl = composerTrack.appendChild(makeEl("span"));
  const composerNext = makeEl("div");
  const toolbar = makeEl("div");
  toolbar.setAttribute("data-testid", "agent-controls-toolbar");
  const textarea = makeEl("textarea");
  composerNext.appendChild(textarea);
  composerNext.appendChild(toolbar);
  surface.appendChild(composerTrack);
  surface.appendChild(composerNext);
  root.appendChild(surface);

  g.document = {
    head,
    createElement: (tag: string) => makeEl(tag),
    getElementById: (id: string) => {
      const stack = [...root.children, ...head.children];
      while (stack.length > 0) {
        const cur = stack.shift()!;
        if (cur.id === id) return cur;
        stack.push(...cur.children);
      }
      return null;
    },
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
  };
  g.window = { history: { pushState() {} }, dispatchEvent() { return true; } };
  t.after(() => {
    g.document = prevDoc;
    g.window = prevWin;
    g.localStorage = prevStorage;
  });

  const harness = createIndexClientHarness([mainInitial, secondMain]);
  const disposePlugin = contribute(harness.client);
  const runner = new ReactHookRunner({ anchorEl });

  try {
    await flushMicrotasks();
    const pill = harness.pills.get("main-metrics");
    assert.ok(pill, "应为主会话注册 ComposerPill");

    // 1) 流式推送仅含 contextWindowUsedTokens 的更新，验证顶栏保留合并后的 I/O 明细并更新 ctx
    harness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent("main-metrics", {
        provider: "antigravity",
        status: "running",
        createdAt: mainCreated,
        activeTurn: { turnId: "turn-m1", startedAt: mainTurnStart },
        updatedAt: "2026-12-01T10:07:00.000Z",
        lastUsage: {
          contextWindowMaxTokens: 200_000,
          contextWindowUsedTokens: 89_000,
        },
      }),
    });
    runner.render(pill.icon, makeIconProps("main-metrics"));
    await flushMicrotasks();

    const tokensEl = root.querySelector(".sd-main-tokens");
    const elapsedEl = root.querySelector(".sd-main-elapsed");
    assert.ok(elapsedEl, "运行态主会话应在顶栏渲染 .sd-main-elapsed");
    assert.equal(elapsedEl.className, "sd-main-elapsed sd-main-elapsed-running");
    assert.ok(elapsedEl.textContent?.includes("本轮 "));
    assert.ok(elapsedEl.textContent?.includes("总 "));
    assert.equal(tokensEl?.textContent, "ctx 89k · 入 88.8k · 出 164 · 缓存 98%");
    assert.ok(getTrackedAgentTurnTiming("main-metrics")?.active === true);
    assert.equal(getTrackedAgentLastKnownUsage("main-metrics")?.contextWindowUsedTokens, 89_000);

    // 2) 主会话由 running 转 idle 后锁定末轮耗时（4m），即使后续再收到晚 10 分钟的 idle 刷新也不漂移
    harness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent("main-metrics", {
        provider: "antigravity",
        status: "idle",
        createdAt: mainCreated,
        activeTurn: null,
        updatedAt: "2026-12-01T10:09:00.000Z",
        lastUsage: null,
      }),
    });
    harness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent("main-metrics", {
        provider: "antigravity",
        status: "idle",
        title: "空闲元数据刷新",
        createdAt: mainCreated,
        activeTurn: null,
        updatedAt: "2026-12-01T10:19:00.000Z",
        lastUsage: null,
      }),
    });
    // 手动展开空闲态卡片以校验空闲保留展示
    pill.onPress();
    runner.render(pill.icon, makeIconProps("main-metrics"));
    await flushMicrotasks();

    const idleElapsedEl = root.querySelector(".sd-main-elapsed");
    assert.equal(idleElapsedEl?.className, "sd-main-elapsed sd-main-elapsed-idle");
    assert.equal(idleElapsedEl?.textContent, "本轮 4m · 总 19m");
    assert.equal(
      root.querySelector(".sd-main-tokens")?.textContent,
      "ctx 89k · 入 88.8k · 出 164 · 缓存 98%",
    );

    // 3) remove 事件必须清理该会话的回合计时状态
    harness.emitAgentUpdate({ kind: "remove", agentId: "main-metrics" });
    assert.equal(getTrackedAgentTurnTiming("main-metrics"), null, "remove 后应清理主会话回合计时状态");
    assert.ok(getTrackedAgentTurnTiming("main-dispose"), "其他活跃会话计时状态不受影响");

    runner.unmount();
  } finally {
    disposePlugin();
  }

  // 4) dispose 后应彻底清空所有回合计时与缓存状态
  assert.equal(getTrackedAgentTurnTiming("main-dispose"), null, "dispose 后应清空全部回合计时状态");
});

// 原因：为新增生命周期回归测试构建独立最小 Web DOM 环境，避免跨测试共享全局对象并在结束时自动还原；业务背景：支撑假时钟 ticker 校验与多面板挂载校验；影响范围：tests/index-client-lifecycle.test.ts。
function installMinimalWebDomForLifecycle(t: { after: (fn: () => void) => void }) {
  // 原因：定义单测使用的最小 DOM 节点结构，支持 class/attr/父子树与选择器查询；业务背景：供 syncSubagentDock 在 Node 下挂载并校验顶栏文本；影响范围：installMinimalWebDomForLifecycle。
  interface SimpleDomEl {
    tagName: string;
    id: string;
    className: string;
    textContent: string;
    title: string;
    dataset: Record<string, string>;
    style: { setProperty: (k: string, v: string) => void; removeProperty: () => void; getPropertyValue: () => string };
    parentElement: SimpleDomEl | null;
    children: SimpleDomEl[];
    attrs: Map<string, string>;
    nextElementSibling: SimpleDomEl | null;
    previousElementSibling: SimpleDomEl | null;
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    appendChild: (c: SimpleDomEl) => SimpleDomEl;
    insertBefore: (n: SimpleDomEl, r: SimpleDomEl | null) => SimpleDomEl;
    replaceChildren: (...ns: SimpleDomEl[]) => void;
    remove: () => void;
    querySelector: (sel: string) => SimpleDomEl | null;
    querySelectorAll: (sel: string) => SimpleDomEl[];
    addEventListener: () => void;
    getBoundingClientRect: () => { left: number; right: number; width: number };
  }

  // 原因：工厂函数创建单个轻量 DOM 节点，挂载树操作与选择器遍历方法；业务背景：无浏览器依赖下验证真实 DOM 更新；影响范围：installMinimalWebDomForLifecycle。
  const makeEl = (tag: string): SimpleDomEl => {
    const styleProps = new Map<string, string>();
    const el: SimpleDomEl = {
      tagName: tag.toUpperCase(),
      id: "",
      className: "",
      textContent: "",
      title: "",
      dataset: {},
      style: {
        setProperty: (k, v) => {
          styleProps.set(k, v);
        },
        removeProperty: () => {},
        getPropertyValue: () => "",
      },
      parentElement: null,
      children: [],
      attrs: new Map(),
      get nextElementSibling() {
        if (!el.parentElement) return null;
        const i = el.parentElement.children.indexOf(el);
        return i >= 0 ? (el.parentElement.children[i + 1] ?? null) : null;
      },
      get previousElementSibling() {
        if (!el.parentElement) return null;
        const i = el.parentElement.children.indexOf(el);
        return i > 0 ? (el.parentElement.children[i - 1] ?? null) : null;
      },
      setAttribute(k, v) {
        el.attrs.set(k, v);
      },
      getAttribute(k) {
        return el.attrs.get(k) ?? null;
      },
      appendChild(c) {
        // 原因：插入新子节点前先从旧父节点摘除，保持树结构唯一归属；业务背景：模拟浏览器 DOM appendChild 语义；影响范围：makeEl。
        c.remove();
        c.parentElement = el;
        el.children.push(c);
        return c;
      },
      insertBefore(n, r) {
        // 原因：按参考节点位置插入子节点，无参考节点则追加队尾；业务背景：供 syncSubagentDock 将卡片插在 Composer 上方；影响范围：makeEl。
        n.remove();
        n.parentElement = el;
        if (!r) {
          el.children.push(n);
          return n;
        }
        const i = el.children.indexOf(r);
        if (i === -1) el.children.push(n);
        else el.children.splice(i, 0, n);
        return n;
      },
      replaceChildren(...ns) {
        // 原因：清空旧子节点父指针后按序挂载新子节点；业务背景：支持顶栏重绘时替换子节点；影响范围：makeEl。
        for (const o of el.children) o.parentElement = null;
        el.children = [];
        for (const n of ns) el.appendChild(n);
      },
      remove() {
        // 原因：将当前节点从父节点 children 中移除并置空父指针；业务背景：支持 Dock 卸载清理；影响范围：makeEl。
        if (!el.parentElement) return;
        const i = el.parentElement.children.indexOf(el);
        if (i >= 0) el.parentElement.children.splice(i, 1);
        el.parentElement = null;
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel) {
        // 原因：支持逗号分隔的 class/属性/标签名简易选择器深度遍历匹配；业务背景：支撑单测查询 .sd-main-elapsed 等节点；影响范围：makeEl。
        const res: SimpleDomEl[] = [];
        const parts = sel.split(",").map((s) => s.trim());
        const matchPart = (node: SimpleDomEl, part: string) => {
          if (part.startsWith(".")) return node.className.split(/\s+/).includes(part.slice(1));
          if (part.startsWith("[")) {
            const m = part.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
            if (!m) return false;
            const attrVal = node.getAttribute(m[1]!);
            return m[2] !== undefined ? attrVal === m[2] : attrVal !== null;
          }
          return node.tagName.toLowerCase() === part.toLowerCase();
        };
        const walk = (node: SimpleDomEl) => {
          for (const c of node.children) {
            if (parts.some((p) => matchPart(c, p))) res.push(c);
            walk(c);
          }
        };
        walk(el);
        return res;
      },
      addEventListener() {},
      getBoundingClientRect() {
        return { left: 0, right: 480, width: 480 };
      },
    };
    return el;
  };

  // 原因：注入并记录原始全局 document/window/localStorage，确保测试退出后严格还原；业务背景：防止污染其他单测；影响范围：installMinimalWebDomForLifecycle。
  const g = globalThis as unknown as {
    document?: unknown;
    window?: unknown;
    localStorage?: unknown;
  };
  const prevDoc = g.document;
  const prevWin = g.window;
  const prevStorage = g.localStorage;
  const storageMap = new Map<string, string>();
  g.localStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => storageMap.set(k, v),
    removeItem: (k: string) => storageMap.delete(k),
  };

  const root = makeEl("div");
  const head = makeEl("head");
  const surface = makeEl("div");
  const composerTrack = makeEl("div");
  const anchorEl = composerTrack.appendChild(makeEl("span"));
  const composerNext = makeEl("div");
  const toolbar = makeEl("div");
  toolbar.setAttribute("data-testid", "agent-controls-toolbar");
  const textarea = makeEl("textarea");
  composerNext.appendChild(textarea);
  composerNext.appendChild(toolbar);
  surface.appendChild(composerTrack);
  surface.appendChild(composerNext);
  root.appendChild(surface);

  g.document = {
    head,
    createElement: (tag: string) => makeEl(tag),
    getElementById: (id: string) => {
      const stack = [...root.children, ...head.children];
      while (stack.length > 0) {
        const cur = stack.shift()!;
        if (cur.id === id) return cur;
        stack.push(...cur.children);
      }
      return null;
    },
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
  };
  g.window = {
    history: { pushState() {} },
    dispatchEvent() {
      return true;
    },
  };
  t.after(() => {
    g.document = prevDoc;
    g.window = prevWin;
    g.localStorage = prevStorage;
  });

  return { root, anchorEl };
}

test("CR P1-1 & CR P2 回归：延迟 agents.list/分页回包不得覆盖实时 subscribe 更新或复活已删 Agent，且 dispose 后迟到分页不得污染已清空 store", async (t) => {
  installMinimalWebDomForLifecycle(t);
  const mod = await import("../index.client");
  const contribute =
    (mod.default as unknown as { default?: (client: PluginClientContext) => () => void }).default ??
    (mod.default as unknown as (client: PluginClientContext) => () => void);

  const baseMs = Date.parse("2026-12-01T10:00:00.000Z");
  const iso = (sec: number) => new Date(baseMs + sec * 1000).toISOString();

  // 原因：构造可控异步分页器，分别挂起 firstPage 与 nextPage 以精确模拟实时订阅先到达、旧分页迟到 resolve 的竞态；业务背景：CR P1-1；影响范围：index.client.tsx startAgentSync。
  let resolveFirstPage!: (val: {
    entries: Array<{ agent: SubagentSnapshotLike }>;
    pageInfo: { hasMore: boolean; nextCursor: string | null };
    subscription: { release: () => Promise<void> };
  }) => void;
  let resolveSecondPage!: (val: {
    entries: Array<{ agent: SubagentSnapshotLike }>;
    pageInfo: { hasMore: boolean; nextCursor: string | null };
  }) => void;

  const harness = createIndexClientHarness([], {
    listImpl: (req) => {
      if (!req?.page?.cursor) {
        return new Promise((resolve) => {
          resolveFirstPage = resolve;
        });
      }
      return new Promise((resolve) => {
        resolveSecondPage = resolve;
      });
    },
  });

  const disposePlugin = contribute(harness.client);
  try {
    // 原因：在首屏 list 返回前，实时订阅先到达 main-live 的 running -> idle(60s) 较新快照以及 main-removed 的删除事件；业务背景：复现 CR P1-1 首次同步乱序竞态；影响范围：startAgentSync。
    harness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent("main-live", {
        provider: "antigravity",
        status: "running",
        createdAt: iso(0),
        lastUserMessageAt: iso(0),
        activeTurn: { turnId: "A", startedAt: iso(0) },
        updatedAt: iso(30),
        lastUsage: { contextWindowUsedTokens: 50_000, inputTokens: 1_000, outputTokens: 100 },
      }),
    });
    harness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent("main-live", {
        provider: "antigravity",
        status: "idle",
        createdAt: iso(0),
        lastUserMessageAt: iso(0),
        activeTurn: null,
        updatedAt: iso(60),
        lastUsage: { contextWindowUsedTokens: 90_000, inputTokens: 2_000, outputTokens: 300 },
      }),
    });
    harness.emitAgentUpdate({ kind: "remove", agentId: "main-removed" });

    // 原因：迟到的首屏分页携带过期 running 快照的 main-live 与已被删除的 main-removed，以及正常新条目 main-p1；业务背景：CR P1-1 合并跳过校验；影响范围：startAgentSync。
    resolveFirstPage({
      entries: [
        {
          agent: makeAgent("main-live", {
            provider: "antigravity",
            status: "running",
            createdAt: iso(0),
            lastUserMessageAt: iso(0),
            activeTurn: { turnId: "A", startedAt: iso(0) },
            updatedAt: iso(20),
            lastUsage: { contextWindowUsedTokens: 10_000, inputTokens: 100, outputTokens: 10 },
          }),
        },
        {
          agent: makeAgent("main-removed", {
            provider: "codex",
            status: "running",
            createdAt: iso(0),
            updatedAt: iso(20),
          }),
        },
        {
          agent: makeAgent("main-p1", {
            provider: "codex",
            status: "idle",
            createdAt: iso(0),
            updatedAt: iso(40),
          }),
        },
      ],
      pageInfo: { hasMore: true, nextCursor: "cursor-2" },
      subscription: { release: async () => {} },
    });
    await flushMicrotasks();

    // 原因：校验首屏分页未覆盖 main-live 的冻结计时与较新用量，也未复活 main-removed；业务背景：CR P1-1；影响范围：index.client.tsx。
    assert.equal(getTrackedAgent("main-live")?.status, "idle");
    assert.equal(getTrackedAgentTurnTiming("main-live")?.active, false);
    assert.equal(getTrackedAgentTurnTiming("main-live")?.endedAtMs, baseMs + 60_000);
    assert.equal(getTrackedAgentLastKnownUsage("main-live")?.contextWindowUsedTokens, 90_000);
    assert.equal(getTrackedAgent("main-removed"), null);
    assert.equal(harness.pills.has("main-removed"), false);
    assert.equal(getTrackedAgent("main-p1")?.status, "idle");

    // 原因：在第二页分页返回前，先收到实时订阅推送的 main-p2 较新状态，随后第二页迟到返回旧版 main-p2；业务背景：CR P1-1 后续分页跳过校验；影响范围：startAgentSync。
    harness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent("main-p2", {
        provider: "codex",
        status: "idle",
        createdAt: iso(0),
        updatedAt: iso(80),
        lastUsage: { contextWindowUsedTokens: 77_000 },
      }),
    });
    resolveSecondPage({
      entries: [
        {
          agent: makeAgent("main-p2", {
            provider: "codex",
            status: "running",
            createdAt: iso(0),
            updatedAt: iso(15),
            lastUsage: { contextWindowUsedTokens: 12_000 },
          }),
        },
      ],
      pageInfo: { hasMore: false, nextCursor: null },
    });
    await flushMicrotasks();

    assert.equal(getTrackedAgent("main-p2")?.status, "idle");
    assert.equal(getTrackedAgentLastKnownUsage("main-p2")?.contextWindowUsedTokens, 77_000);
  } finally {
    disposePlugin();
  }

  // 原因：验证插件 dispose() 发生在后续分页 await 期间时，迟到 resolve 的 nextPage 绝不向已清空的 TrackedAgentStore 写回任何记录；业务背景：修复 CR P2 销毁期分页污染；影响范围：startAgentSync。
  let resolvePage1ForDispose!: (val: {
    entries: Array<{ agent: SubagentSnapshotLike }>;
    pageInfo: { hasMore: boolean; nextCursor: string | null };
    subscription: { release: () => Promise<void> };
  }) => void;
  let resolvePage2AfterDispose!: (val: {
    entries: Array<{ agent: SubagentSnapshotLike }>;
    pageInfo: { hasMore: boolean; nextCursor: string | null };
  }) => void;

  const disposeHarness = createIndexClientHarness([], {
    listImpl: (req) => {
      if (!req?.page?.cursor) {
        return new Promise((resolve) => {
          resolvePage1ForDispose = resolve;
        });
      }
      return new Promise((resolve) => {
        resolvePage2AfterDispose = resolve;
      });
    },
  });

  const dispose2 = contribute(disposeHarness.client);
  resolvePage1ForDispose({
    entries: [
      {
        agent: makeAgent("main-before-dispose", {
          status: "running",
          createdAt: iso(0),
          updatedAt: iso(30),
        }),
      },
    ],
    pageInfo: { hasMore: true, nextCursor: "cursor-late" },
    subscription: { release: async () => {} },
  });
  await flushMicrotasks();
  assert.ok(getTrackedAgent("main-before-dispose"));

  // 原因：在第二页尚未 resolve 前销毁插件清空 store，再让第二页迟到 resolve；业务背景：CR P2 销毁期分页边界；影响范围：startAgentSync。
  dispose2();
  assert.equal(getTrackedAgent("main-before-dispose"), null);

  resolvePage2AfterDispose({
    entries: [
      {
        agent: makeAgent("main-late-after-dispose", {
          status: "running",
          createdAt: iso(0),
          updatedAt: iso(90),
          lastUsage: { contextWindowUsedTokens: 33_000 },
        }),
      },
    ],
    pageInfo: { hasMore: false, nextCursor: null },
  });
  await flushMicrotasks();

  assert.equal(getTrackedAgent("main-late-after-dispose"), null, "dispose 后迟到分页不得写入快照");
  assert.equal(getTrackedAgentTurnTiming("main-late-after-dispose"), null, "dispose 后迟到分页不得写入回合计时");
  assert.equal(getTrackedAgentLastKnownUsage("main-late-after-dispose"), null, "dispose 后迟到分页不得写入用量缓存");
});

test("CR P1-3 回归：DockControllerIcon 挂载期间自动 pin 主会话防 LRU 驱逐，双面板切走其一仍保护、全卸载后释放", async (t) => {
  installMinimalWebDomForLifecycle(t);
  const mod = await import("../index.client");
  const contribute =
    (mod.default as unknown as { default?: (client: PluginClientContext) => () => void }).default ??
    (mod.default as unknown as (client: PluginClientContext) => () => void);

  const baseMs = Date.parse("2026-12-01T10:00:00.000Z");
  const iso = (sec: number) => new Date(baseMs + sec * 1000).toISOString();

  const pinnedMain = makeAgent("main-pinned-ui", {
    provider: "antigravity",
    status: "running",
    createdAt: iso(0),
    lastUserMessageAt: iso(0),
    activeTurn: { turnId: "t-pin", startedAt: iso(0) },
    updatedAt: iso(30),
    lastUsage: { contextWindowUsedTokens: 82_000, inputTokens: 1_800, outputTokens: 164 },
  });
  const harness = createIndexClientHarness([pinnedMain]);
  const disposePlugin = contribute(harness.client);
  const pane1 = new ReactHookRunner();
  const pane2 = new ReactHookRunner();

  try {
    await flushMicrotasks();
    const pill = harness.pills.get("main-pinned-ui");
    assert.ok(pill);

    // 原因：双面板同时挂载同一主会话触发两次 pinTrackedAgent 引用计数；业务背景：CR P1-3 多面板场景；影响范围：DockControllerIcon。
    pane1.render(pill.icon, makeIconProps("main-pinned-ui"));
    pane2.render(pill.icon, makeIconProps("main-pinned-ui"));
    await flushMicrotasks();

    // 原因：冻结主会话末轮耗时为 1m；业务背景：验证被 pin 主会话在大量无关写入后冻结记录不丢失；影响范围：DockControllerIcon、agent-store。
    harness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent("main-pinned-ui", {
        provider: "antigravity",
        status: "idle",
        createdAt: iso(0),
        lastUserMessageAt: iso(0),
        activeTurn: null,
        updatedAt: iso(60),
      }),
    });

    // 原因：向全局 store 连续写入超过默认 2000 上限的无关 Agent，验证未 pin 旧条目被淘汰而受 pin 主会话完整保留；业务背景：CR P1-3 端到端验证；影响范围：trackedAgentStore。
    for (let i = 0; i < 2005; i += 1) {
      harness.emitAgentUpdate({
        kind: "upsert",
        agent: makeAgent(`bg-other-${i}`, {
          parentAgentId: "other-root",
          status: "idle",
          createdAt: iso(0),
          updatedAt: iso(61 + (i % 10)),
        }),
      });
    }
    assert.equal(getTrackedAgentTurnTiming("bg-other-0"), null, "超出默认容量 2000 的普通旧条目应被淘汰");
    assert.equal(getTrackedAgentTurnTiming("main-pinned-ui")?.endedAtMs, baseMs + 60_000, "受 pin 主会话冻结计时必须保留");
    assert.equal(getTrackedAgentLastKnownUsage("main-pinned-ui")?.outputTokens, 164, "受 pin 主会话合并用量必须保留");

    // 原因：卸载其中一个面板后计数仍为 1，继续写入无关 Agent 仍须维持保护；业务背景：多面板切走其一不误解除；影响范围：DockControllerIcon。
    pane1.unmount();
    harness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent("bg-other-extra-1", {
        parentAgentId: "other-root",
        status: "idle",
        createdAt: iso(0),
        updatedAt: iso(75),
      }),
    });
    assert.equal(getTrackedAgentTurnTiming("main-pinned-ui")?.endedAtMs, baseMs + 60_000);

    // 原因：全部面板卸载释放 pin 后，因当前容量已满 2000 且 main-pinned-ui 处于 LRU 队首最旧端，再写入 1 条无关 Agent 即应将其正常按 LRU 淘汰回收；业务背景：防卸载后内存滞留；影响范围：unpinTrackedAgent。
    pane2.unmount();
    harness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent("bg-other-extra-2", {
        parentAgentId: "other-root",
        status: "idle",
        createdAt: iso(0),
        updatedAt: iso(76),
      }),
    });
    assert.equal(getTrackedAgentTurnTiming("main-pinned-ui"), null, "全部面板卸载释放保护后再写入超额条目时应被正常回收");
  } finally {
    pane1.unmount();
    pane2.unmount();
    disposePlugin();
  }
});

test("CR P2 回归：假定时器驱动仅主会话运行（0 子 Agent）每秒自动重绘推进秒数，转 idle 与 dispose 后停止定时器", async (t) => {
  const { root, anchorEl } = installMinimalWebDomForLifecycle(t);
  const mod = await import("../index.client");
  const contribute =
    (mod.default as unknown as { default?: (client: PluginClientContext) => () => void }).default ??
    (mod.default as unknown as (client: PluginClientContext) => () => void);

  // 原因：启用 setInterval 与 Date 假时钟以确定性推进 1000ms 并验证 Date.now() 实时计算秒数；业务背景：CR P2 真实证明 syncElapsedTicker 自动重绘与停表；影响范围：index.client.tsx syncElapsedTicker。
  const baseMs = Date.parse("2026-12-01T10:05:00.000Z");
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: baseMs });

  const soloRunningMain = makeAgent("main-solo-tick", {
    provider: "antigravity",
    status: "running",
    createdAt: "2026-12-01T10:00:00.000Z",
    activeTurn: { turnId: "turn-tick-1", startedAt: "2026-12-01T10:04:00.000Z" },
    updatedAt: "2026-12-01T10:05:00.000Z",
  });
  const harness = createIndexClientHarness([soloRunningMain]);
  const disposePlugin = contribute(harness.client);
  // 原因：开启 autoRerender 让 setTick 真实触发 DockControllerIcon 重绘，杜绝手动调用 render 掩盖定时失效；业务背景：CR P2；影响范围：ReactHookRunner。
  const runner = new ReactHookRunner({ autoRerender: true, anchorEl });

  try {
    await flushMicrotasks();
    const pill = harness.pills.get("main-solo-tick");
    assert.ok(pill);

    runner.render(pill.icon, makeIconProps("main-solo-tick"));
    await flushMicrotasks();

    assert.equal(root.querySelector(".sd-main-elapsed")?.textContent, "本轮 1m · 总 5m");
    const countBeforeTick = runner.renderCount;

    // 原因：不手动调用 render，仅推进假时钟 1000ms，验证 syncElapsedTicker 自动触发重绘并推进秒数；业务背景：CR P2 0 子 Agent 运行态秒跳；影响范围：syncElapsedTicker。
    t.mock.timers.tick(1000);
    assert.ok(runner.renderCount > countBeforeTick, "1000ms tick 必须自动触发 React 重绘");
    assert.equal(root.querySelector(".sd-main-elapsed")?.textContent, "本轮 1m1s · 总 5m1s");

    // 原因：再推进 2000ms 验证持续秒跳；业务背景：CR P2；影响范围：syncElapsedTicker。
    t.mock.timers.tick(2000);
    assert.equal(root.querySelector(".sd-main-elapsed")?.textContent, "本轮 1m3s · 总 5m3s");

    // 原因：主会话转 idle 后 syncElapsedTicker 须立即 clearInterval 停表，逐秒推进 4 次 1000ms（4000ms，避开 monitor 独立的 5s 规则评估周期）不得触发任何 1s tick 重绘，且末轮保持 1m3s；业务背景：CR P2 空闲停表校验；影响范围：syncElapsedTicker。
    harness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent("main-solo-tick", {
        provider: "antigravity",
        status: "idle",
        createdAt: "2026-12-01T10:00:00.000Z",
        activeTurn: null,
        updatedAt: "2026-12-01T10:05:03.000Z",
      }),
    });
    // 原因：展开空闲卡片并越过 monitor 既有 5000ms 节点（当前 t=3000ms -> t=5500ms）后，再连续推进 4 次 1000ms（至 t=9500ms，避开 10000ms），若 1s ticker 未清理则必在 6s/7s/8s/9s 触发 4 次重绘，清理干净则严格 0 次；业务背景：CR P2 空闲停表精准校验；影响范围：syncElapsedTicker。
    pill.onPress();
    t.mock.timers.tick(2500);
    const countAfterIdle = runner.renderCount;
    t.mock.timers.tick(1000);
    t.mock.timers.tick(1000);
    t.mock.timers.tick(1000);
    t.mock.timers.tick(1000);
    assert.equal(runner.renderCount, countAfterIdle, "转 idle 后 1s 计时定时器已清理，连续推进 4 秒不得再触发重绘");
    assert.equal(root.querySelector(".sd-main-elapsed")?.textContent, "本轮 1m3s · 总 5m3s");

    // 原因：再次进入 running 恢复定时器，随后在运行态直接 disposePlugin() 验证清理定时器（含 1s ticker 与 monitor 定时器）不再触发重绘；业务背景：CR P2 dispose 停表校验；影响范围：contribute 清理函数。
    harness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent("main-solo-tick", {
        provider: "antigravity",
        status: "running",
        createdAt: "2026-12-01T10:00:00.000Z",
        lastUserMessageAt: "2026-12-01T10:05:09.500Z",
        activeTurn: { turnId: "turn-tick-2", startedAt: "2026-12-01T10:05:09.500Z" },
        updatedAt: "2026-12-01T10:05:09.500Z",
      }),
    });
    const countBeforeTick2 = runner.renderCount;
    t.mock.timers.tick(1000);
    assert.ok(runner.renderCount > countBeforeTick2, "重入 running 后应重新启动 1s 定时器");
    assert.equal(root.querySelector(".sd-main-elapsed")?.textContent, "本轮 1s · 总 5m10s");

    disposePlugin();
    const countAfterDispose = runner.renderCount;
    t.mock.timers.tick(10_000);
    assert.equal(runner.renderCount, countAfterDispose, "插件 dispose 后必须彻底清理全部定时器不再触发重绘");
  } finally {
    runner.unmount();
    disposePlugin();
  }
});

test("CR P2 回归：agents.list 初始化抛错时通过 finally 释放 subscribedIdsDuringInitialSync，后续订阅不再累加集合且仍正常更新", async () => {
  const mod = await import("../index.client");
  const contribute =
    (mod.default as unknown as { default?: (client: PluginClientContext) => () => void }).default ??
    (mod.default as unknown as (client: PluginClientContext) => () => void);

  // 原因：捕获初始化 list 抛错后的告警并观测探针前缀 ID 是否被写入 Set，验证 finally 关闭追踪并清空集合；业务背景：修复 CR P2 异常路径内存累积；影响范围：index.client.tsx startAgentSync。
  const probePrefix = "list-fail-probe-";
  const addedProbeIds: string[] = [];
  const origSetAdd = Set.prototype.add;
  const origConsoleWarn = console.warn;
  const warnings: unknown[][] = [];
  let rejectList!: (err: Error) => void;

  Set.prototype.add = function patchedSetAdd(value: unknown) {
    if (typeof value === "string" && value.startsWith(probePrefix)) {
      addedProbeIds.push(value);
    }
    return origSetAdd.call(this, value);
  };
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };

  const harness = createIndexClientHarness([], {
    listImpl: () =>
      new Promise((_, reject) => {
        rejectList = reject;
      }),
  });
  const disposePlugin = contribute(harness.client);

  try {
    // 原因：list 尚在途期间收到实时 upsert 应按预期登记到初始去重集合；业务背景：确认探针观测机制本身有效；影响范围：startAgentSync。
    harness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent(`${probePrefix}before-reject`, {
        status: "running",
        updatedAt: "2026-12-01T10:00:10.000Z",
      }),
    });
    assert.deepEqual(addedProbeIds, [`${probePrefix}before-reject`]);

    // 原因：触发 agents.list 拒绝并等待 catch/finally 收尾；业务背景：复现初始化分页失败路径；影响范围：startAgentSync。
    rejectList(new Error("simulated list failure"));
    await flushMicrotasks();
    assert.equal(warnings.length, 1, "agents.list 抛错应被捕获并记录告警");

    // 原因：list 抛错收尾后继续接收不同 ID 的 upsert 与 remove 实时事件，验证不再向 subscribedIdsDuringInitialSync 写入且实时同步仍正常工作；业务背景：CR P2 finally 释放验证；影响范围：startAgentSync。
    harness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent(`${probePrefix}after-reject-1`, {
        status: "running",
        updatedAt: "2026-12-01T10:00:20.000Z",
      }),
    });
    harness.emitAgentUpdate({
      kind: "remove",
      agentId: `${probePrefix}after-reject-2`,
    });

    assert.deepEqual(
      addedProbeIds,
      [`${probePrefix}before-reject`],
      "agents.list 失败后 finally 必须关闭初始追踪开关，后续事件不得继续累加集合",
    );
    assert.equal(
      getTrackedAgent(`${probePrefix}after-reject-1`)?.status,
      "running",
      "list 失败后实时 subscribe 仍应继续正常更新 TrackedAgentStore",
    );
  } finally {
    Set.prototype.add = origSetAdd;
    console.warn = origConsoleWarn;
    disposePlugin();
  }
});

// 原因：补充模块 1.2/1.3 生命周期单测，验证 Web 端未挂载时点击胶囊不会反转写入 collapsed，且 reconcilePills 签名相同不重复调用 existing.update；业务背景：彻底修复「• ⑂ N 个运行中」按钮偶发点击无反应；影响范围：tests/index-client-lifecycle.test.ts。
test("模块1：toggleCollapsed 未挂载防状态反转且 reconcilePills 对相同签名去重不重复调用 update", async () => {
  const mod = await import("../index.client");
  const contribute =
    (mod.default as unknown as { default?: (client: PluginClientContext) => () => void }).default ??
    (mod.default as unknown as (client: PluginClientContext) => () => void);
  const storageMap = new Map<string, string>();
  const origLocalStorage = (globalThis as Record<string, unknown>).localStorage;
  const origDoc = (globalThis as Record<string, unknown>).document;
  const origWin = (globalThis as Record<string, unknown>).window;

  const updatePayloads: Array<{ title?: string; label?: string; visible?: boolean }> = [];
  const mainId = "main-btn-fix";
  const childId = "child-btn-fix";

  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, v);
    },
  };
  // 模拟 Web 环境但 document 中无任何 composer 控件与已挂载 dock 节点（findComposerDockSlot 返回 null）
  (globalThis as Record<string, unknown>).document = {
    head: null,
    createElement: () => ({}),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  (globalThis as Record<string, unknown>).window = {
    history: { pushState: () => {} },
    dispatchEvent: () => true,
  };

  const harness = createIndexClientHarness([
    makeAgent(mainId, { status: "running", updatedAt: "2026-12-01T10:00:00.000Z" }),
    makeAgent(childId, { parentAgentId: mainId, status: "running", updatedAt: "2026-12-01T10:00:05.000Z" }),
  ]);

  // 包装 addComposerPill 以统计 existing.update 实际调用次数
  const rawAddPill = harness.client.addComposerPill.bind(harness.client);
  (harness.client as unknown as { addComposerPill: typeof rawAddPill }).addComposerPill = (reg) => {
    const inner = rawAddPill(reg);
    return {
      update: (payload) => {
        updatePayloads.push(payload as { title?: string; label?: string; visible?: boolean });
        inner.update(payload);
      },
      remove: () => inner.remove(),
    };
  };

  const disposePlugin = contribute(harness.client);
  try {
    await flushMicrotasks();
    const pillEntry = harness.pills.get(mainId);
    assert.ok(pillEntry, "应注册主会话胶囊");
    assert.equal(updatePayloads.length, 0, "首次注册不应额外调用 update");

    // 1) 连续触发字段不变的 upsert（同一 running 状态/数量），验证签名去重不重复调用 existing.update
    harness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent(childId, { parentAgentId: mainId, status: "running", updatedAt: "2026-12-01T10:00:06.000Z" }),
    });
    harness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent(childId, { parentAgentId: mainId, status: "running", updatedAt: "2026-12-01T10:00:07.000Z" }),
    });
    assert.equal(updatePayloads.length, 0, "title/label/visible 均未变化时不得重复调用 existing.update");

    // 2) 当逻辑为展开态但 Web DOM 未挂载时，点击胶囊不得反转为 collapsed，应写入 expanded
    pillEntry.onPress();
    const persistedRaw = storageMap.get(`session-dock:ui:v1:${mainId}`);
    assert.ok(persistedRaw);
    const persisted = JSON.parse(persistedRaw) as { manualState: string };
    assert.equal(persisted.manualState, "expanded", "未挂载时点击展开态胶囊不得反转为 collapsed");

    // 3) 当子 Agent 变为 idle 导致 label 变化（1 个运行中 -> 1 个子 Agent），应精确调用 1 次 existing.update
    harness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent(childId, { parentAgentId: mainId, status: "idle", updatedAt: "2026-12-01T10:00:08.000Z" }),
    });
    assert.equal(updatePayloads.length, 1);
    assert.equal(updatePayloads[0]?.label, "1 个子 Agent");
  } finally {
    disposePlugin();
    (globalThis as Record<string, unknown>).localStorage = origLocalStorage;
    (globalThis as Record<string, unknown>).document = origDoc;
    (globalThis as Record<string, unknown>).window = origWin;
  }
});

// 原因：集成验证 index.client.tsx alertAgentIds 采集与 Dock 渲染顺序，确保仅运行中高危告警/活跃阻塞置顶，已结束或失败残留告警/阻塞绝不压过进行中；业务背景：修复子 Agent 状态排序顺序；影响范围：tests/index-client-lifecycle.test.ts。
test("index.client 集成：alertAgentIds 仅置顶运行中高危/活跃阻塞，已结束(含未读完成提醒与历史失败/阻塞)与失败不压过运行中", async (t) => {
  const mod = await import("../index.client");
  const contribute =
    (mod.default as unknown as { default?: (client: PluginClientContext) => () => void }).default ??
    (mod.default as unknown as (client: PluginClientContext) => () => void);

  const g = globalThis as unknown as { document?: unknown; window?: unknown; localStorage?: unknown };
  const prevDoc = g.document;
  const prevWin = g.window;
  const prevStorage = g.localStorage;
  const storageMap = new Map<string, string>();

  interface MiniEl {
    tagName: string;
    id: string;
    className: string;
    textContent: string | null;
    title?: string;
    disabled?: boolean;
    dataset: Record<string, string | undefined>;
    attrs: Map<string, string>;
    children: MiniEl[];
    parentElement: MiniEl | null;
    style: { setProperty: (n: string, v: string) => void; [k: string]: unknown };
    listeners: Map<string, Array<(e: { stopPropagation(): void; preventDefault(): void }) => void>>;
    readonly firstElementChild: MiniEl | null;
    readonly nextElementSibling: MiniEl | null;
    readonly previousElementSibling: MiniEl | null;
    setAttribute(n: string, v: string): void;
    getAttribute(n: string): string | null;
    appendChild(c: MiniEl): MiniEl;
    insertBefore(n: MiniEl, r: MiniEl | null): MiniEl;
    replaceChildren(...nodes: MiniEl[]): void;
    remove(): void;
    querySelector(sel: string): MiniEl | null;
    querySelectorAll(sel: string): MiniEl[];
    addEventListener(type: string, fn: (e: { stopPropagation(): void; preventDefault(): void }) => void): void;
    click(): void;
    getBoundingClientRect(): { left: number; right: number; width: number };
  }

  const makeEl = (tagName: string): MiniEl => {
    const el: MiniEl = {
      tagName: tagName.toUpperCase(),
      id: "",
      className: "",
      textContent: null,
      dataset: {},
      attrs: new Map(),
      children: [],
      parentElement: null,
      style: { setProperty() {} },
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
      setAttribute(n, v) {
        el.attrs.set(n, v);
      },
      getAttribute(n) {
        return el.attrs.get(n) ?? null;
      },
      appendChild(c) {
        c.parentElement = el;
        el.children.push(c);
        return c;
      },
      insertBefore(n, r) {
        n.parentElement = el;
        const idx = r ? el.children.indexOf(r) : -1;
        if (idx === -1) el.children.push(n);
        else el.children.splice(idx, 0, n);
        return n;
      },
      replaceChildren(...nodes) {
        el.children = [];
        for (const n of nodes) el.appendChild(n);
      },
      remove() {
        if (!el.parentElement) return;
        const idx = el.parentElement.children.indexOf(el);
        if (idx >= 0) el.parentElement.children.splice(idx, 1);
        el.parentElement = null;
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel) {
        const res: MiniEl[] = [];
        const parts = sel.split(",").map((s) => s.trim());
        const matchPart = (node: MiniEl, part: string) => {
          if (part.startsWith(".")) return node.className.split(/\s+/).includes(part.slice(1));
          if (part.startsWith("[")) {
            const m = part.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
            if (!m) return false;
            const attrVal = node.getAttribute(m[1]!);
            return m[2] !== undefined ? attrVal === m[2] : attrVal !== null;
          }
          return node.tagName.toLowerCase() === part.toLowerCase();
        };
        const walk = (node: MiniEl) => {
          for (const c of node.children) {
            if (parts.some((p) => matchPart(c, p))) res.push(c);
            walk(c);
          }
        };
        walk(el);
        return res;
      },
      addEventListener(type, fn) {
        const list = el.listeners.get(type) ?? [];
        list.push(fn);
        el.listeners.set(type, list);
      },
      click() {
        for (const fn of el.listeners.get("click") ?? []) {
          fn({ stopPropagation() {}, preventDefault() {} });
        }
      },
      getBoundingClientRect() {
        return { left: 0, right: 320, width: 320 };
      },
    };
    return el;
  };

  const root = makeEl("div");
  const head = makeEl("head");
  const surface = makeEl("div");
  const composerTrack = makeEl("div");
  const anchorEl = composerTrack.appendChild(makeEl("span"));
  const composerNext = makeEl("div");
  const toolbar = makeEl("div");
  toolbar.setAttribute("data-testid", "agent-controls-toolbar");
  composerNext.appendChild(makeEl("textarea"));
  composerNext.appendChild(toolbar);
  surface.appendChild(composerTrack);
  surface.appendChild(composerNext);
  root.appendChild(surface);

  g.localStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, v);
    },
  };
  g.document = {
    head,
    createElement: (tag: string) => makeEl(tag),
    getElementById: (id: string) => {
      const stack = [...root.children, ...head.children];
      while (stack.length > 0) {
        const cur = stack.shift()!;
        if (cur.id === id) return cur;
        stack.push(...cur.children);
      }
      return null;
    },
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
  };
  g.window = { history: { pushState() {} }, dispatchEvent() { return true; } };
  t.after(() => {
    g.document = prevDoc;
    g.window = prevWin;
    g.localStorage = prevStorage;
  });

  // 原因：基于当前时间戳构造 2 分钟内的相对时间，避免普通 running 子 Agent 触发 10 分钟无进展 stuck 高危告警而干扰验证；业务背景：index.client.tsx alertAgentIds 边界测试；影响范围：tests/index-client-lifecycle.test.ts。
  const baseNow = Date.now();
  const isoAgo = (seconds: number) => new Date(baseNow - seconds * 1000).toISOString();
  const mainId = "main-sort";
  const mainAgent = makeAgent(mainId, { status: "running", updatedAt: isoAgo(1) });
  const subPerm = makeAgent("sub-perm", {
    title: "sub-perm",
    parentAgentId: mainId,
    status: "idle",
    requiresAttention: true,
    attentionReason: "permission",
    updatedAt: isoAgo(100),
  });
  const subRunHigh = makeAgent("sub-run-high", {
    title: "sub-run-high",
    parentAgentId: mainId,
    status: "running",
    activeTurn: { turnId: "t-high" },
    updatedAt: isoAgo(80),
  });
  const subRunBlocked = makeAgent("sub-run-blocked", {
    title: "sub-run-blocked",
    parentAgentId: mainId,
    status: "running",
    updatedAt: isoAgo(90),
  });
  const subRunOk = makeAgent("sub-run-ok", {
    title: "sub-run-ok",
    parentAgentId: mainId,
    status: "running",
    updatedAt: isoAgo(20),
  });
  const subRunTestFailed = makeAgent("sub-run-test-failed", {
    title: "sub-run-test-failed",
    parentAgentId: mainId,
    status: "running",
    activeTurn: { turnId: "t-test-fail" },
    updatedAt: isoAgo(30),
  });
  const subError = makeAgent("sub-error", {
    title: "sub-error",
    parentAgentId: mainId,
    status: "error",
    requiresAttention: true,
    attentionReason: "error",
    updatedAt: isoAgo(15),
  });
  // 原因：先让 sub-finished-after-fail 以 running 挂载以便 monitor 采集测试失败+打转历史评估，随后转为 idle+finished，验证残留评估与摘要阻塞不会将其顶到运行中前面；业务背景：防误置顶边界；影响范围：index.client.tsx。
  const subFinishedRunning = makeAgent("sub-finished-after-fail", {
    title: "sub-finished-after-fail",
    parentAgentId: mainId,
    status: "running",
    activeTurn: { turnId: "t-fin" },
    updatedAt: isoAgo(110),
  });
  const subArchived = makeAgent("sub-archived", {
    title: "sub-archived",
    parentAgentId: mainId,
    status: "running",
    archivedAt: isoAgo(5),
    updatedAt: isoAgo(5),
  });

  const baseHarness = createIndexClientHarness([
    mainAgent,
    subPerm,
    subRunHigh,
    subRunBlocked,
    subRunOk,
    subRunTestFailed,
    subError,
    subFinishedRunning,
    subArchived,
  ]);
  const origRef = baseHarness.client.paseo.agents.ref.bind(baseHarness.client.paseo.agents);
  const customClient = {
    ...baseHarness.client,
    rpc: async (_contract: { name: string }, input: { agentId: string }) => ({
      ok: true as const,
      code: "OK" as const,
      message: "ok",
      state: {
        agentId: input.agentId,
        summary: null,
        summaryRunning: false,
        autoSteer: { turnId: null, count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
        subagentSummaries: {
          "sub-run-blocked": {
            agentId: "sub-run-blocked",
            summaryRunning: false,
            summary: {
              blocked: "等待用户确认生产发布权限",
              reviewFindings: [],
              runner: "pi",
              model: "m",
              updatedAt: isoAgo(90),
            },
          },
          "sub-error": {
            agentId: "sub-error",
            summaryRunning: false,
            summary: {
              blocked: "历史阻塞：进程异常退出",
              reviewFindings: [],
              runner: "pi",
              model: "m",
              updatedAt: isoAgo(15),
            },
          },
          "sub-finished-after-fail": {
            agentId: "sub-finished-after-fail",
            summaryRunning: false,
            summary: {
              blocked: "历史残留阻塞文本",
              reviewFindings: [],
              runner: "pi",
              model: "m",
              updatedAt: isoAgo(10),
            },
          },
        },
      },
    }),
    paseo: {
      ...baseHarness.client.paseo,
      agents: {
        ...baseHarness.client.paseo.agents,
        ref(agentId: string) {
          const baseRef = origRef(agentId);
          if (agentId === "sub-run-high" || agentId === "sub-finished-after-fail") {
            const turnId = agentId === "sub-run-high" ? "t-high" : "t-fin";
            return {
              ...baseRef,
              timeline: {
                ...baseRef.timeline,
                refetch: async () => ({
                  epoch: `ep-${agentId}`,
                  agent: { status: "running", activeTurn: { turnId } },
                  entries: [1, 2, 3, 4].map((i) => ({
                    turnId,
                    timestamp: baseNow - (5 - i) * 1000,
                    item: {
                      type: "tool_call",
                      callId: `${agentId}-c${i}`,
                      name: "read",
                      status: "completed",
                      error: null,
                      detail: { type: "read", filePath: "dup.ts" },
                    },
                  })),
                }),
              },
            };
          }
          if (agentId === "sub-run-test-failed") {
            return {
              ...baseRef,
              timeline: {
                ...baseRef.timeline,
                refetch: async () => ({
                  epoch: "ep-test-fail",
                  agent: { status: "running", activeTurn: { turnId: "t-test-fail" } },
                  entries: [
                    {
                      turnId: "t-test-fail",
                      timestamp: baseNow - 30_000,
                      item: {
                        type: "tool_call",
                        callId: "c-test-1",
                        name: "shell",
                        status: "failed",
                        error: "exit 1",
                        detail: { type: "shell", command: "npm test" },
                      },
                    },
                  ],
                }),
              },
            };
          }
          return baseRef;
        },
      },
    },
  } as unknown as PluginClientContext;

  const disposePlugin = contribute(customClient);
  const runner = new ReactHookRunner({ autoRerender: true, anchorEl });
  try {
    await flushMicrotasks();
    const pill = baseHarness.pills.get(mainId);
    assert.ok(pill);

    runner.render(pill.icon, makeIconProps(mainId));
    await flushMicrotasks();

    // 将 sub-finished-after-fail 转为已完成（带未读完成提醒），monitor 会保留其历史 looping 评估
    baseHarness.emitAgentUpdate({
      kind: "upsert",
      agent: makeAgent("sub-finished-after-fail", {
        title: "sub-finished-after-fail",
        parentAgentId: mainId,
        status: "idle",
        requiresAttention: true,
        attentionReason: "finished",
        updatedAt: isoAgo(10),
      }),
    });
    await flushMicrotasks();

    const rowTitles = root.querySelectorAll(".sd-row").map((row) => row.querySelector(".sd-title")?.textContent);
    assert.deepEqual(rowTitles, [
      "sub-run-high",
      "sub-run-blocked",
      "sub-perm",
      "sub-run-ok",
      "sub-run-test-failed",
      "sub-error",
      "sub-finished-after-fail",
    ]);
  } finally {
    runner.unmount();
    disposePlugin();
  }
});
