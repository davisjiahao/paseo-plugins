import assert from "node:assert/strict";
import Module from "node:module";
import test from "node:test";
import React from "react";
import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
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

  render<P>(Component: (props: P) => unknown, props: P): void {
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
          slot.state =
            typeof updater === "function" ? (updater as (prev: unknown) => unknown)(slot.state) : updater;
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
      Component(props);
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

function createIndexClientHarness(initialAgents: SubagentSnapshotLike[]) {
  type AgentUpdate =
    | { kind: "upsert"; agent: SubagentSnapshotLike }
    | { kind: "remove"; agentId: string };
  let agentSubscriber: ((update: AgentUpdate) => void) | null = null;
  const timelineUnsubCounts = new Map<string, number>();
  const timelineActiveCounts = new Map<string, number>();
  const archiveCalls: string[] = [];
  const rpcCalls: string[] = [];
  const pills = new Map<string, { registration: PluginButtonRegistration; icon: (props: never) => unknown }>();

  const client = {
    addSettingsScreen: () => () => {},
    addTimelineRenderer: () => () => {},
    addComposerPill: (reg: {
      id: string;
      agentId: string;
      button: { icon: (props: never) => unknown };
    }) => {
      const registration: PluginButtonRegistration = {
        update: () => {},
        remove: () => {
          pills.delete(reg.agentId);
        },
      };
      pills.set(reg.agentId, { registration, icon: reg.button.icon });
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
        list: async () => ({
          entries: initialAgents.map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null },
          subscription: { release: async () => {} },
        }),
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

    const runner = new ReactHookRunner();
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
