import assert from "node:assert/strict";
import Module from "node:module";
import test from "node:test";
import React from "react";
import type { PluginTheme } from "@getpaseo/plugin";
import type {
  PluginClientContext,
  PluginOpenScreenInput,
  PluginScreenProps,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import type { PaseoAgent, PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
// 原因：TDD RED 阶段直接导入 T07 新增模块与更新后的卡片/监控接口，未实现前必然失败落盘；业务背景：MOB001-T07 / TC-MOB001-SD-05,06,07,09；影响范围：tests/client-locks-and-open-screen.test.ts。
import {
  ARCHIVE_LOCK_STORAGE_PREFIX,
  buildStructuredSteerRequestId,
  getArchiveLock,
  getSteerLock,
  isArchiveTargetLocked,
  isSteerTargetLocked,
  pendingArchiveTargetsByKey,
  reconcileArchiveLockForTarget,
  resetSteerAndArchiveLocksForTest,
} from "../client/steer-lock-store";
import { canNavigateToSubagent, navigateToSubagent } from "../client/web";
import {
  getHudStateRpc,
  getSteerRequestStatusRpc,
  refreshSummaryRpc,
  triggerSteerRpc,
} from "../shared/rpc";
import { SUBAGENT_RESULT_KIND, SUBAGENT_TASK_KIND } from "../shared/timeline";
import type { SessionTimelineMonitor as SessionTimelineMonitorType } from "../client/timeline-monitor";

// 原因：在动态加载任何引入 react-native 或 @getpaseo/plugin/client 的源码模块前，先挂载 Node Module._load 桩，避免 Flow 语法 react-native/index.js 被 esbuild 提前加载报错；业务背景：TC-MOB001-SD-05/06/07/09；影响范围：tests/client-locks-and-open-screen.test.ts。
const mockPlatform: { OS: "ios" | "android" | "web" } = { OS: "android" };
const mockToastMessages: Array<{ variant: string; message: string }> = [];
let mockPaseoApi: unknown = {};
const mockRemoteClients = new Map<string, unknown>();
const mockAgentsById = new Map<string, unknown>();

const moduleAny = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const originalModuleLoad = moduleAny._load;
moduleAny._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === "react-native") {
    return {
      Platform: mockPlatform,
      View: "View",
      Text: "Text",
      Pressable: "Pressable",
      ScrollView: "ScrollView",
    };
  }
  if (request === "@getpaseo/plugin/client") {
    const actual = originalModuleLoad.apply(this, [request, parent, isMain]) as Record<string, unknown>;
    return {
      ...actual,
      usePaseo: () => mockPaseoApi,
      useAgent: (id: string) => mockAgentsById.get(id) ?? null,
      getPaseoClient: (serverId: string) => {
        if (mockRemoteClients.has(serverId)) {
          const entry = mockRemoteClients.get(serverId);
          if (entry instanceof Error) throw entry;
          return entry;
        }
        throw new Error(`host unreachable: ${serverId}`);
      },
    };
  }
  if (request === "@getpaseo/plugin/client/ui") {
    return {
      Icon: "Icon",
      ScrollView: "ScrollView",
      useToast: () => ({
        show: (message: string, opts?: { variant?: string }) => {
          mockToastMessages.push({ variant: opts?.variant ?? "default", message });
        },
        error: (message: string) => {
          mockToastMessages.push({ variant: "error", message });
        },
      }),
    };
  }
  return originalModuleLoad.apply(this, [request, parent, isMain]);
};

// 原因：待 Module._load 桩就绪后再通过同步 require 加载依赖 react-native 与插件 UI 的组件及入口模块，避免 CJS 下 top-level await 报错；业务背景：保证测试环境零原生编译依赖；影响范围：tests/client-locks-and-open-screen.test.ts。
const {
  SUBAGENT_OPEN_SCREEN_ID,
  SUBAGENT_OPEN_STATUSES,
  SubagentOpenScreen,
  buildSubagentOpenParams,
} = require("../client/SubagentOpenScreen") as typeof import("../client/SubagentOpenScreen");
const {
  SubagentResultCard,
  SubagentTaskCard,
  areSubagentLiveSnapshotsEqual,
  selectSubagentLiveSnapshot,
} = require("../client/timeline-cards") as typeof import("../client/timeline-cards");
const {
  resolveSubagentTaskCardMeta,
} = require("../client/agent-store") as typeof import("../client/agent-store");
const {
  SessionTimelineMonitor,
} = require("../client/timeline-monitor") as typeof import("../client/timeline-monitor");
const {
  default: contribute,
  SUBAGENT_OPEN_SCREEN_ID: EXPORTED_SCREEN_ID,
  buildSubagentOpenParams: exportedBuildSubagentOpenParams,
} = require("../index.client") as typeof import("../index.client");
type SessionTimelineMonitorCtor = typeof SessionTimelineMonitorType;
void (0 as unknown as SessionTimelineMonitorCtor);

interface HookSlot {
  state?: unknown;
  ref?: { current: unknown };
  memo?: { value: unknown; deps: readonly unknown[] };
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
      useMemo: (factory: () => unknown, deps: readonly unknown[]) => {
        const idx = this.cursor++;
        const prev = this.slots[idx]?.memo;
        const changed =
          !prev ||
          deps.length !== prev.deps.length ||
          deps.some((d, i) => !Object.is(d, prev.deps[i]));
        if (changed) {
          const value = factory();
          this.slots[idx] = { memo: { value, deps } };
          return value;
        }
        return prev.value;
      },
      useCallback: (fn: unknown, deps: readonly unknown[]) => {
        const idx = this.cursor++;
        const prev = this.slots[idx]?.memo;
        const changed =
          !prev ||
          deps.length !== prev.deps.length ||
          deps.some((d, i) => !Object.is(d, prev.deps[i]));
        if (changed) {
          this.slots[idx] = { memo: { value: fn, deps } };
          return fn;
        }
        return prev.value;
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
      this.lastElement = Component(props);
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

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function collectElements(node: unknown, out: Array<React.ReactElement<Record<string, unknown>>> = []): Array<React.ReactElement<Record<string, unknown>>> {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  if (React.isValidElement<Record<string, unknown>>(node)) {
    out.push(node);
    if (typeof node.type === "function") {
      // 只收集当前组件渲染树，不展开内置 stub
    }
    if (node.props && "children" in node.props) {
      collectElements(node.props.children, out);
    }
  }
  return out;
}

function collectText(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map((n) => collectText(n)).join(" ");
  if (React.isValidElement<Record<string, unknown>>(node)) {
    return collectText(node.props?.children);
  }
  return "";
}

function makeTheme(): PluginTheme {
  return {
    colors: {
      surface0: "#111",
      surface1: "#222",
      surface2: "#333",
      border: "#444",
      foreground: "#fff",
      foregroundMuted: "#999",
      accent: "#3b82f6",
      statusSuccess: "#22c55e",
      statusWarning: "#f59e0b",
      statusDanger: "#ef4444",
    },
  } as unknown as PluginTheme;
}

function makeScreenProps(overrides: Partial<PluginScreenProps> = {}): PluginScreenProps {
  return {
    theme: makeTheme(),
    host: { id: "H1", label: "Host 1" },
    layout: { platform: "android", compact: true },
    params: {},
    ...overrides,
  };
}

function makeAgentSnapshot(id: string, overrides: Partial<PaseoAgent> = {}): PaseoAgent {
  return {
    id,
    workspaceId: "ws-1",
    status: "running",
    archivedAt: null,
    background: false,
    updatedAt: "2026-12-02T12:00:00.000Z",
    ...overrides,
  } as unknown as PaseoAgent;
}

test("TC-MOB001-SD-05: 统一跳转参数构造、冷缓存 refresh 后跳转与跨 Host 返回主会话", async () => {
  resetSteerAndArchiveLocksForTest();
  mockPlatform.OS = "android";
  mockRemoteClients.clear();

  // 1) 验证 index.client 导出的统一跳转 ID 与参数构造供 Sheet 与时间线卡片复用
  assert.equal(EXPORTED_SCREEN_ID, SUBAGENT_OPEN_SCREEN_ID);
  assert.equal(SUBAGENT_OPEN_SCREEN_ID, "session-dock-open-subagent");
  const builtParams = exportedBuildSubagentOpenParams({
    agentId: "c01",
    parentAgentId: "p01",
    serverId: "H2",
    parentServerId: "H1",
    workspaceId: "ws-1",
  });
  assert.deepEqual(builtParams, {
    agentId: "c01",
    parentAgentId: "p01",
    serverId: "H2",
    parentServerId: "H1",
    workspaceId: "ws-1",
  });
  assert.deepEqual(
    buildSubagentOpenParams({ agentId: "c01", parentAgentId: "p01" }),
    { agentId: "c01", parentAgentId: "p01" },
  );

  // 2) 冷缓存 handle.current() === null 时必须先 await handle.refresh()，再以刷新快照跳转
  const openAgentCalls: Array<{ agentId: string; serverId?: string }> = [];
  const refreshDeferred = createDeferred<{ agent: PaseoAgent } | null>();
  let currentSnapshot: PaseoAgent | null = null;
  let refreshCount = 0;

  const h2Client = {
    agents: {
      ref: (id: string) => ({
        id,
        archivedAt: currentSnapshot?.archivedAt ?? null,
        current: () => currentSnapshot,
        refresh: async () => {
          refreshCount += 1;
          const res = await refreshDeferred.promise;
          if (res?.agent) {
            currentSnapshot = res.agent;
          }
          return res;
        },
      }),
    },
  } as unknown as PaseoApi;
  mockRemoteClients.set("H2", h2Client);
  mockPaseoApi = {
    agents: {
      ref: () => {
        throw new Error("should use getPaseoClient(H2) instead of H1");
      },
    },
  };

  const runner = new ReactHookRunner();
  try {
    runner.render(
      SubagentOpenScreen,
      makeScreenProps({
        host: { id: "H1", label: "Host 1" },
        params: builtParams,
        navigation: {
          openAgent: (input) => {
            openAgentCalls.push(input);
          },
          openWorkspace: () => {},
        },
      }),
    );
    await flushMicrotasks();

    // 挂起期间：已触发 1 次 refresh，未跳转且未误报未知/已归档
    assert.equal(refreshCount, 1);
    assert.equal(openAgentCalls.length, 0);
    const loadingText = collectText(runner.lastElement);
    assert.equal(loadingText.includes("已归档"), false);

    // 释放有效活跃快照（模拟仅更新本地 current() 且返回 { agent }）
    const activeChild = makeAgentSnapshot("c01", { status: "running", archivedAt: null });
    refreshDeferred.resolve({ agent: activeChild });
    await flushMicrotasks();

    assert.equal(openAgentCalls.length, 1);
    assert.deepEqual(openAgentCalls[0], { agentId: "c01", serverId: "H2" });

    // 点击「返回主会话」使用 parentAgentId + parentServerId (H1)
    const buttons = collectElements(runner.lastElement).filter((el) => el.type === "Pressable");
    const backBtn = buttons.find((b) => String(b.props.accessibilityLabel ?? "").includes("返回主会话"));
    assert.ok(backBtn, "应渲染返回主会话按钮");
    (backBtn.props.onPress as () => void)();
    assert.equal(openAgentCalls.length, 2);
    assert.deepEqual(openAgentCalls[1], { agentId: "p01", serverId: "H1" });
  } finally {
    runner.unmount();
  }

  // 3) 缺失 parentAgentId 时返回主会话不猜测跳转，展示明确系统返回指引
  const noParentRunner = new ReactHookRunner();
  try {
    const noParentCalls: Array<{ agentId: string }> = [];
    mockPaseoApi = {
      agents: {
        ref: () => ({
          archivedAt: null,
          current: () => null,
          refresh: async () => ({ agent: makeAgentSnapshot("c01", { archivedAt: null }) }),
        }),
      },
    };
    noParentRunner.render(
      SubagentOpenScreen,
      makeScreenProps({
        params: { agentId: "c01" },
        navigation: {
          openAgent: (input) => noParentCalls.push(input),
          openWorkspace: () => {},
        },
      }),
    );
    await flushMicrotasks();
    assert.equal(noParentCalls.length, 1);
    const text = collectText(noParentRunner.lastElement);
    assert.ok(text.includes("返回") || text.includes("左上角"), "缺失 parentAgentId 应展示回退指引");
  } finally {
    noParentRunner.unmount();
  }
});

test("TC-MOB001-SD-06 (1/2): SubagentOpenScreen 5 态异常枚举严格覆盖与无障碍属性", async () => {
  resetSteerAndArchiveLocksForTest();
  mockPlatform.OS = "android";
  mockRemoteClients.clear();

  assert.deepEqual(SUBAGENT_OPEN_STATUSES, [
    "missing_navigation",
    "navigation_error",
    "empty_agent_id",
    "confirmed_archived_or_missing",
    "status_query_unknown",
  ]);

  // ① missing_navigation（能力缺失优先级高于空 ID）
  {
    let refreshCalled = 0;
    mockPaseoApi = {
      agents: {
        ref: () => ({
          archivedAt: null,
          current: () => null,
          refresh: async () => {
            refreshCalled += 1;
            return null;
          },
        }),
      },
    };
    const runner = new ReactHookRunner();
    runner.render(
      SubagentOpenScreen,
      makeScreenProps({ params: { agentId: "   ", parentAgentId: "p01" }, navigation: undefined }),
    );
    await flushMicrotasks();
    assert.equal(refreshCalled, 0);
    const els = collectElements(runner.lastElement);
    assert.ok(els.some((el) => el.props["data-status"] === "missing_navigation" || collectText(runner.lastElement).includes("导航")));
    assert.ok(els.some((el) => el.props.accessibilityRole === "header"));
    assert.ok(els.some((el) => el.props.accessibilityLiveRegion === "polite"));
    runner.unmount();
  }

  // ② navigation_error（同步抛错与 Promise reject 各一，0 自动重跳）
  for (const mode of ["sync", "reject"] as const) {
    let openCalls = 0;
    mockPaseoApi = {
      agents: {
        ref: () => ({
          archivedAt: null,
          current: () => null,
          refresh: async () => ({ agent: makeAgentSnapshot("c01", { archivedAt: null }) }),
        }),
      },
    };
    const runner = new ReactHookRunner();
    runner.render(
      SubagentOpenScreen,
      makeScreenProps({
        params: { agentId: "c01", parentAgentId: "p01" },
        navigation: {
          openAgent: () => {
            openCalls += 1;
            if (openCalls === 1) {
              if (mode === "sync") throw new Error("sync nav fail");
              return Promise.reject(new Error("async nav reject")) as unknown as void;
            }
          },
          openWorkspace: () => {},
        },
      }),
    );
    await flushMicrotasks();
    assert.equal(openCalls, 1, `${mode} 模式下不得自动重跳`);
    const text = collectText(runner.lastElement);
    assert.ok(text.includes("sync nav fail") || text.includes("async nav reject") || text.includes("失败"));
    const els = collectElements(runner.lastElement);
    assert.ok(els.some((el) => el.props["data-status"] === "navigation_error"));
    runner.unmount();
  }

  // ③ empty_agent_id（缺失、空串、三个空格）
  for (const badId of [undefined, "", "   "]) {
    let refreshCalled = 0;
    let navCalled = 0;
    mockPaseoApi = {
      agents: {
        ref: () => ({
          archivedAt: null,
          current: () => null,
          refresh: async () => {
            refreshCalled += 1;
            return null;
          },
        }),
      },
    };
    const runner = new ReactHookRunner();
    runner.render(
      SubagentOpenScreen,
      makeScreenProps({
        params: badId === undefined ? { parentAgentId: "p01" } : { agentId: badId, parentAgentId: "p01" },
        navigation: { openAgent: () => { navCalled += 1; }, openWorkspace: () => {} },
      }),
    );
    await flushMicrotasks();
    assert.equal(refreshCalled, 0);
    assert.equal(navCalled, 0);
    assert.ok(collectText(runner.lastElement).includes("未提供有效的子 Agent 标识"));
    assert.ok(collectElements(runner.lastElement).some((el) => el.props["data-status"] === "empty_agent_id"));
    runner.unmount();
  }

  // ④ confirmed_archived_or_missing（refresh 后正向 archivedAt != null）
  {
    let navCalled = 0;
    mockPaseoApi = {
      agents: {
        ref: () => ({
          archivedAt: "2026-12-02T12:10:00.000Z",
          current: () => null,
          refresh: async () => ({
            agent: makeAgentSnapshot("c01", { archivedAt: "2026-12-02T12:10:00.000Z" }),
          }),
        }),
      },
    };
    const runner = new ReactHookRunner();
    runner.render(
      SubagentOpenScreen,
      makeScreenProps({
        params: { agentId: "c01", parentAgentId: "p01" },
        navigation: { openAgent: () => { navCalled += 1; }, openWorkspace: () => {} },
      }),
    );
    await flushMicrotasks();
    assert.equal(navCalled, 0);
    assert.ok(collectText(runner.lastElement).includes("该子 Agent 已归档或不存在"));
    assert.ok(collectElements(runner.lastElement).some((el) => el.props["data-status"] === "confirmed_archived_or_missing"));
    runner.unmount();
  }

  // ⑤ status_query_unknown（refresh 返回 null / refresh 抛错 / Host 失联均不误报已归档）
  for (const scenario of ["null_snap", "refresh_error", "host_offline"] as const) {
    let navCalled = 0;
    mockRemoteClients.clear();
    if (scenario === "host_offline") {
      mockRemoteClients.set("H_OFFLINE", new Error("host disconnected"));
    } else {
      mockPaseoApi = {
        agents: {
          ref: () => ({
            archivedAt: null,
            current: () => null,
            refresh: async () => {
              if (scenario === "refresh_error") throw new Error("network timeout");
              return null;
            },
          }),
        },
      };
    }
    const runner = new ReactHookRunner();
    runner.render(
      SubagentOpenScreen,
      makeScreenProps({
        params: {
          agentId: "c01",
          parentAgentId: "p01",
          ...(scenario === "host_offline" ? { serverId: "H_OFFLINE" } : {}),
        },
        navigation: { openAgent: () => { navCalled += 1; }, openWorkspace: () => {} },
      }),
    );
    await flushMicrotasks();
    assert.equal(navCalled, 0);
    const text = collectText(runner.lastElement);
    assert.ok(text.includes("暂无法确认该子 Agent 状态（连接异常或查询超时）"));
    assert.equal(text.includes("已归档"), false, `${scenario} 绝不得误报已归档`);
    const els = collectElements(runner.lastElement);
    assert.ok(els.some((el) => el.props["data-status"] === "status_query_unknown"));
    assert.ok(els.some((el) => el.type === "Pressable" && String(el.props.accessibilityLabel ?? "").includes("重试检查/跳转")));
    assert.ok(els.some((el) => el.type === "Pressable" && String(el.props.accessibilityLabel ?? "").includes("返回主会话")));
    runner.unmount();
  }
});

test("TC-MOB001-SD-06 (2/2): querySeq 递增与单飞守卫拦截 Q1 在 Q2 挂起时与完成后迟到回包", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  resetSteerAndArchiveLocksForTest();
  mockPlatform.OS = "android";
  mockRemoteClients.clear();

  // 序列 ①：Q1 在 Q2 挂起期间晚到（分别测旧快照与迟到拒绝）
  for (const q1Outcome of ["stale_snapshot", "late_reject"] as const) {
    const q1 = createDeferred<{ agent: PaseoAgent } | null>();
    const q2 = createDeferred<{ agent: PaseoAgent } | null>();
    let refreshCount = 0;
    const openCalls: Array<{ agentId: string; serverId?: string }> = [];

    mockPaseoApi = {
      agents: {
        ref: (id: string) => ({
          id,
          archivedAt: null,
          current: () => null,
          refresh: () => {
            refreshCount += 1;
            return refreshCount === 1 ? q1.promise : q2.promise;
          },
        }),
      },
    };

    const runner = new ReactHookRunner();
    try {
      runner.render(
        SubagentOpenScreen,
        makeScreenProps({
          params: { agentId: "c01", parentAgentId: "p01" },
          navigation: { openAgent: (input) => openCalls.push(input), openWorkspace: () => {} },
        }),
      );
      await flushMicrotasks();
      assert.equal(refreshCount, 1);

      // Q1 在途期间双击重试不可触发第 2 次请求
      const retryBtnDuringQ1 = collectElements(runner.lastElement).find(
        (el) => el.type === "Pressable" && String(el.props.accessibilityLabel ?? "").includes("重试"),
      );
      (retryBtnDuringQ1?.props.onPress as (() => void) | undefined)?.();
      (retryBtnDuringQ1?.props.onPress as (() => void) | undefined)?.();
      await flushMicrotasks();
      assert.equal(refreshCount, 1);

      // 推进时钟触发 Q1 本地查询超时 -> status_query_unknown，但 Q1 底层 Promise 仍挂起
      t.mock.timers.tick(10_000);
      await flushMicrotasks();
      assert.ok(collectElements(runner.lastElement).some((el) => el.props["data-status"] === "status_query_unknown"));

      // 点击「重试检查/跳转」发起 Q2
      const retryBtn = collectElements(runner.lastElement).find(
        (el) => el.type === "Pressable" && String(el.props.accessibilityLabel ?? "").includes("重试检查/跳转"),
      );
      assert.ok(retryBtn, "超时后应允许点击重试检查/跳转");
      (retryBtn.props.onPress as () => void)();
      await flushMicrotasks();
      assert.equal(refreshCount, 2);

      // 在 Q2 仍挂起时释放 Q1 -> Q1 被丢弃，Q2 锁仍归 Q2，不能触发 Q3
      if (q1Outcome === "stale_snapshot") {
        q1.resolve({ agent: makeAgentSnapshot("c01", { archivedAt: "2026-12-01T00:00:00.000Z" }) });
      } else {
        q1.reject(new Error("late q1 error"));
      }
      await flushMicrotasks();
      assert.equal(openCalls.length, 0);
      assert.equal(
        collectElements(runner.lastElement).some((el) => el.props["data-status"] === "confirmed_archived_or_missing"),
        false,
        "Q1 迟到快照不得覆盖 Q2 查询中 UI",
      );

      // Q2 仍在途时再点重试不得发 Q3
      const retryDuringQ2 = collectElements(runner.lastElement).find(
        (el) => el.type === "Pressable" && String(el.props.accessibilityLabel ?? "").includes("重试"),
      );
      (retryDuringQ2?.props.onPress as (() => void) | undefined)?.();
      await flushMicrotasks();
      assert.equal(refreshCount, 2);

      // 释放 Q2 有效快照 -> 恰调用 openAgent 1 次
      q2.resolve({ agent: makeAgentSnapshot("c01", { status: "running", archivedAt: null }) });
      await flushMicrotasks();
      assert.equal(openCalls.length, 1);
      assert.deepEqual(openCalls[0], { agentId: "c01" });
    } finally {
      runner.unmount();
    }
  }

  // 序列 ②：Q2 先完成，Q1 在 Q2 完成后迟到 -> Q2 结果与导航计数保持 1
  {
    const q1 = createDeferred<{ agent: PaseoAgent } | null>();
    const q2 = createDeferred<{ agent: PaseoAgent } | null>();
    let refreshCount = 0;
    const openCalls: Array<{ agentId: string }> = [];

    mockPaseoApi = {
      agents: {
        ref: (id: string) => ({
          id,
          archivedAt: null,
          current: () => null,
          refresh: () => {
            refreshCount += 1;
            return refreshCount === 1 ? q1.promise : q2.promise;
          },
        }),
      },
    };

    const runner = new ReactHookRunner();
    try {
      runner.render(
        SubagentOpenScreen,
        makeScreenProps({
          params: { agentId: "c01", parentAgentId: "p01" },
          navigation: { openAgent: (input) => openCalls.push(input), openWorkspace: () => {} },
        }),
      );
      await flushMicrotasks();
      t.mock.timers.tick(10_000);
      await flushMicrotasks();

      const retryBtn = collectElements(runner.lastElement).find(
        (el) => el.type === "Pressable" && String(el.props.accessibilityLabel ?? "").includes("重试检查/跳转"),
      )!;
      (retryBtn.props.onPress as () => void)();
      await flushMicrotasks();
      assert.equal(refreshCount, 2);

      // 先释放 Q2
      q2.resolve({ agent: makeAgentSnapshot("c01", { status: "running", archivedAt: null }) });
      await flushMicrotasks();
      assert.equal(openCalls.length, 1);

      // 保持组件挂载，再迟到释放 Q1（已归档旧样本）
      q1.resolve({ agent: makeAgentSnapshot("c01", { archivedAt: "2026-12-01T00:00:00.000Z" }) });
      await flushMicrotasks();
      assert.equal(openCalls.length, 1);
      assert.equal(
        collectElements(runner.lastElement).some((el) => el.props["data-status"] === "confirmed_archived_or_missing"),
        false,
      );
    } finally {
      runner.unmount();
    }
  }
});

test("TC-MOB001-SD-07: SubagentTaskCard 与 SubagentResultCard 移动端统一桥接 openScreen，桌面 web+!compact 零回归", () => {
  resetSteerAndArchiveLocksForTest();
  mockAgentsById.clear();
  mockAgentsById.set("c01", makeAgentSnapshot("c01", { workspaceId: "ws-1" }));

  const taskItem = {
    type: "plugin" as const,
    kind: SUBAGENT_TASK_KIND,
    version: 1,
    data: {
      childAgentId: "c01",
      title: "子任务 c01",
      provider: "codex",
      model: "gpt-5.4",
      createdAt: "2026-12-02T12:00:00.000Z",
    },
  };
  const resultItem = {
    type: "plugin" as const,
    kind: SUBAGENT_RESULT_KIND,
    version: 1,
    data: {
      childAgentId: "c01",
      title: "子任务 c01",
      provider: "codex",
      model: "gpt-5.4",
      status: "completed" as const,
      summary: "已完成",
      finishedAt: "2026-12-02T12:05:00.000Z",
    },
  };

  // 1) 移动端（android / compact）下经 openScreen 桥接至 SubagentOpenScreen 并透传 parentAgentId
  mockPlatform.OS = "android";
  mockPaseoApi = {};
  const openScreenCalls: PluginOpenScreenInput[] = [];
  const taskRunner = new ReactHookRunner();
  const resultRunner = new ReactHookRunner();
  try {
    taskRunner.render(SubagentTaskCard, {
      theme: makeTheme(),
      host: { id: "H1", label: "Host 1" },
      layout: { platform: "android", compact: true },
      agentId: "p01",
      item: taskItem,
      timestamp: new Date(),
      openScreen: (input: PluginOpenScreenInput) => openScreenCalls.push(input),
    });
    const taskPressable = collectElements(taskRunner.lastElement).find((el) => el.type === "Pressable");
    assert.ok(taskPressable, "移动端提供 openScreen 时 SubagentTaskCard 应可点击");
    (taskPressable.props.onPress as () => void)();

    resultRunner.render(SubagentResultCard, {
      theme: makeTheme(),
      host: { id: "H1", label: "Host 1" },
      layout: { platform: "web", compact: true },
      agentId: "p01",
      item: resultItem,
      timestamp: new Date(),
      openScreen: (input: PluginOpenScreenInput) => openScreenCalls.push(input),
    });
    const resultPressable = collectElements(resultRunner.lastElement).find(
      (el) => el.type === "Pressable" && String(el.props.accessibilityLabel ?? "").includes("打开子会话"),
    );
    assert.ok(resultPressable, "web+compact 提供 openScreen 时 SubagentResultCard 应可点击");
    (resultPressable.props.onPress as () => void)();

    assert.equal(openScreenCalls.length, 2);
    assert.deepEqual(openScreenCalls[0], {
      screenId: SUBAGENT_OPEN_SCREEN_ID,
      params: {
        agentId: "c01",
        parentAgentId: "p01",
        serverId: "H1",
        parentServerId: "H1",
        workspaceId: "ws-1",
      },
    });
    assert.deepEqual(openScreenCalls[1], openScreenCalls[0]);

    // 缺失 openScreen 时移动端安全降级不可点击
    const noOpenScreenRunner = new ReactHookRunner();
    noOpenScreenRunner.render(SubagentTaskCard, {
      theme: makeTheme(),
      host: { id: "H1", label: "Host 1" },
      layout: { platform: "android", compact: true },
      agentId: "p01",
      item: taskItem,
      timestamp: new Date(),
    });
    assert.equal(
      collectElements(noOpenScreenRunner.lastElement).some((el) => el.type === "Pressable"),
      false,
    );
    noOpenScreenRunner.unmount();
  } finally {
    taskRunner.unmount();
    resultRunner.unmount();
  }

  // 2) 桌面 web + !compact 维持既有直跳逻辑（0 次 openScreen）
  const g = globalThis as unknown as { document?: unknown; window?: unknown };
  const prevDoc = g.document;
  const prevWin = g.window;
  const historyUrls: string[] = [];
  g.document = { head: null, getElementById: () => null, querySelector: () => null };
  g.window = {
    history: { pushState: (_s: unknown, _t: string, url: string) => historyUrls.push(url) },
    dispatchEvent: () => true,
  };
  try {
    mockPlatform.OS = "web";
    const desktopOpenCalls: PluginOpenScreenInput[] = [];
    const desktopTaskRunner = new ReactHookRunner();
    desktopTaskRunner.render(SubagentTaskCard, {
      theme: makeTheme(),
      host: { id: "H1", label: "Host 1" },
      layout: { platform: "web", compact: false },
      agentId: "p01",
      item: taskItem,
      timestamp: new Date(),
      openScreen: (input: PluginOpenScreenInput) => desktopOpenCalls.push(input),
    });
    const desktopPressable = collectElements(desktopTaskRunner.lastElement).find((el) => el.type === "Pressable");
    assert.ok(desktopPressable);
    (desktopPressable.props.onPress as () => void)();
    assert.equal(desktopOpenCalls.length, 0);
    assert.equal(historyUrls.length, 1);
    assert.ok(historyUrls[0]!.includes("agent%3Ac01"));
    assert.equal(
      canNavigateToSubagent(
        "web",
        {} as Parameters<typeof canNavigateToSubagent>[1],
        { platform: "web", compact: false },
      ),
      true,
    );
    navigateToSubagent(
      "web",
      {} as Parameters<typeof navigateToSubagent>[1],
      { serverId: "H1", agentId: "c01", workspaceId: "ws-1" },
    );
    assert.equal(historyUrls.length, 2);
    desktopTaskRunner.unmount();
  } finally {
    g.document = prevDoc;
    g.window = prevWin;
  }
});

test("TC-MOB001-SD-09 (1/2): Steer 4 态模块锁跨重挂/切会话保留，超时回查仅 rejected_pre_send 解锁，旧服务端与 Host 失联保守锁定", async () => {
  resetSteerAndArchiveLocksForTest();
  let nowMs = 1_796_000_000_000;
  const ledgerEpoch = "ep_9a1b2c3d4e5f";
  let triggerCalls = 0;
  let statusCalls = 0;
  let hudSupportsLedger = true;
  let nextTriggerMode: "reject_timeout" | "ok" = "reject_timeout";
  let nextStatusRecord:
    | { status: "sent" | "rejected_pre_send" | "unknown_after_send" | "reserved_pre_send"; executed: boolean | null }
    | { failCode: "UNAUTHORIZED_OR_UNKNOWN" | "REQUEST_ID_EXPIRED_OR_UNKNOWN" } = {
    status: "unknown_after_send",
    executed: null,
  };

  const makeMockClient = () =>
    ({
      paseo: {
        agents: {
          ref: () => ({
            timeline: {
              refetch: async () => ({ epoch: "ep-1", entries: [] }),
              subscribe: () => () => {},
            },
          }),
        },
      },
      rpc: async (contract: { name: string }, input: Record<string, unknown>) => {
        if (contract.name === getHudStateRpc.name) {
          return {
            ok: true,
            code: "OK",
            message: "ok",
            ...(hudSupportsLedger ? { supportsRequestLedger: true, ledgerEpoch } : {}),
            state: {
              agentId: input.agentId,
              summary: null,
              summaryRunning: false,
              autoSteer: { turnId: null, count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
              ...(hudSupportsLedger ? { supportsRequestLedger: true, ledgerEpoch } : {}),
            },
          };
        }
        if (contract.name === triggerSteerRpc.name) {
          triggerCalls += 1;
          if (nextTriggerMode === "reject_timeout") {
            throw new Error("RPC timeout");
          }
          return {
            ok: true,
            code: "OK",
            message: "已发送手动纠偏指令",
            requestId: input.requestId,
            replayed: false,
            executed: true,
            outcome: "sent",
            autoSteer: { turnId: input.expectedTurnId, count: 1, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
          };
        }
        if (contract.name === getSteerRequestStatusRpc.name) {
          statusCalls += 1;
          if ("failCode" in nextStatusRecord) {
            return {
              ok: false,
              code: nextStatusRecord.failCode,
              supportsRequestLedger: hudSupportsLedger,
              ledgerVersion: 1,
              ledgerEpoch,
              ledgerInitializedAtMs: nowMs - 10_000,
              oldestRetainedCreatedAtMs: null,
              record: null,
            };
          }
          return {
            ok: true,
            code: "OK",
            supportsRequestLedger: hudSupportsLedger,
            ledgerVersion: 1,
            ledgerEpoch,
            ledgerInitializedAtMs: nowMs - 10_000,
            oldestRetainedCreatedAtMs: null,
            record: {
              requestId: input.requestId,
              hostId: "H1",
              agentId: input.agentId,
              parentAgentId: null,
              expectedTurnId: "turn-1",
              issueKey: "stall:tool",
              payloadHash: "abc123",
              status: nextStatusRecord.status,
              code: nextStatusRecord.status === "rejected_pre_send" ? "PERMISSION_PENDING" : "OK",
              message: nextStatusRecord.status === "rejected_pre_send" ? "权限待审批" : "status",
              executed: nextStatusRecord.executed,
              autoSteer: { turnId: "turn-1", count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
              createdAtMs: nowMs,
              updatedAt: nowMs,
            },
          };
        }
        if (contract.name === refreshSummaryRpc.name) {
          return { ok: false, code: "THROTTLED", message: "throttled", retryAfterMs: 30_000, state: null };
        }
        throw new Error(`unexpected rpc ${contract.name}`);
      },
    }) as unknown as ConstructorParameters<typeof SessionTimelineMonitor>[0]["client"];

  const generatedId = buildStructuredSteerRequestId(ledgerEpoch, nowMs);
  assert.match(generatedId, /^steer_ep_[0-9a-f]{8,}_[1-9]\d{12,}_[0-9a-f]{8,}$/);

  const m1 = new SessionTimelineMonitor({
    client: makeMockClient(),
    hostId: "H1",
    now: () => nowMs,
    pollIntervalMs: 0,
    remotePollIntervalMs: 0,
  });
  m1.setActiveAgent("p01", { status: "running", activeTurn: { turnId: "turn-1" } });
  await flushMicrotasks();

  // 1) 超时 + 自动回查返回 unknown_after_send -> 锁定 locked_unknown
  nextTriggerMode = "reject_timeout";
  nextStatusRecord = { status: "unknown_after_send", executed: null };
  await m1.triggerSteer("p01", "turn-1", "stall:tool");
  assert.equal(triggerCalls, 1);
  assert.equal(statusCalls, 1);
  assert.equal(getSteerLock("H1", "p01")?.status, "locked_unknown");

  // 跨会话切换 & 销毁重挂实例（模拟 Sheet 卸载重挂与切主会话），锁定依然保持，禁止再次发送
  m1.setActiveAgent("p02", { status: "running", activeTurn: { turnId: "turn-2" } });
  m1.dispose();
  const m2 = new SessionTimelineMonitor({
    client: makeMockClient(),
    hostId: "H1",
    now: () => nowMs + 1000,
    pollIntervalMs: 0,
    remotePollIntervalMs: 0,
  });
  m2.setActiveAgent("p01", { status: "running", activeTurn: { turnId: "turn-1" } });
  await flushMicrotasks();
  assert.equal(getSteerLock("H1", "p01")?.status, "locked_unknown");
  await m2.triggerSteer("p01", "turn-1", "stall:tool");
  assert.equal(triggerCalls, 1, "locked_unknown 禁止换键或同键重投");

  // 2) 回查 UNAUTHORIZED_OR_UNKNOWN / 旧服务端 supportsRequestLedger=false -> 仍保持锁定
  nextStatusRecord = { failCode: "UNAUTHORIZED_OR_UNKNOWN" };
  await m2.refreshSteerLockStatus("p01");
  assert.equal(getSteerLock("H1", "p01")?.status, "locked_unknown");

  hudSupportsLedger = false;
  nextStatusRecord = { status: "rejected_pre_send", executed: false };
  await m2.refreshSteerLockStatus("p01");
  assert.equal(getSteerLock("H1", "p01")?.status, "locked_unknown", "旧服务端不支持账本时不得解锁");

  // 3) Host 失联禁用全部写操作，重连后恢复；仅 supportsRequestLedger=true 且 rejected_pre_send 解锁
  hudSupportsLedger = true;
  m2.setHostConnected(false);
  await m2.refreshSteerLockStatus("p01");
  assert.equal(getSteerLock("H1", "p01")?.status, "locked_unknown");

  m2.setHostConnected(true);
  nextStatusRecord = { status: "rejected_pre_send", executed: false };
  await m2.refreshSteerLockStatus("p01");
  const unlockedEntry = getSteerLock("H1", "p01");
  assert.equal(unlockedEntry?.status, "unlocked_failed");
  assert.equal(unlockedEntry?.rejectedHold, true);

  // 解锁后使用新 requestId 发送成功 -> 转入 sent 并更新 autoSteer
  nextTriggerMode = "ok";
  nowMs += 5000;
  const okRes = await m2.triggerSteer("p01", "turn-1", "stall:tool");
  assert.equal(okRes?.ok, true);
  assert.equal(triggerCalls, 2);
  assert.equal(getSteerLock("H1", "p01")?.status, "sent");
  assert.equal(m2.getSnapshot().activeTurnAutoSteer?.count, 1);

  // Host 失联禁用新写请求
  m2.setHostConnected(false);
  const blockedOffline = await m2.triggerSteer("p01", "turn-2", "stall:tool");
  assert.equal(blockedOffline, null);
  assert.equal(triggerCalls, 2);
  m2.dispose();
});

test("TC-MOB001-SD-09 (2/2): Archive 跨重进保守锁存不碰 localStorage/Q5，仅正向 archivedAt!=null 转 confirmed_archived", async () => {
  resetSteerAndArchiveLocksForTest();
  mockPlatform.OS = "web";

  const g = globalThis as unknown as {
    document?: unknown;
    window?: unknown;
    sessionStorage?: Storage;
    localStorage?: Storage;
  };
  const prevDoc = g.document;
  const prevWin = g.window;
  const prevSessionStorage = g.sessionStorage;
  const prevLocalStorage = g.localStorage;

  const sessionMap = new Map<string, string>();
  let localStorageTouches = 0;
  g.document = { head: null, getElementById: () => null, querySelector: () => null };
  g.window = { history: { pushState: () => {} }, dispatchEvent: () => true };
  g.sessionStorage = {
    get length() {
      return sessionMap.size;
    },
    clear: () => sessionMap.clear(),
    getItem: (k: string) => sessionMap.get(k) ?? null,
    key: (i: number) => Array.from(sessionMap.keys())[i] ?? null,
    removeItem: (k: string) => {
      sessionMap.delete(k);
    },
    setItem: (k: string, v: string) => {
      sessionMap.set(k, v);
    },
  };
  g.localStorage = {
    get length() {
      return 0;
    },
    clear: () => {
      localStorageTouches += 1;
    },
    getItem: () => {
      localStorageTouches += 1;
      return null;
    },
    key: () => null,
    removeItem: () => {
      localStorageTouches += 1;
    },
    setItem: () => {
      localStorageTouches += 1;
    },
  };

  const errRunner = new ReactHookRunner();
  let dispose: (() => void) | undefined;
  try {
    let mockRefreshSnapshot: PaseoAgent | null = null;
    let subscribedAgentUpdate:
      | ((u: { kind: "upsert"; agent: PaseoAgent } | { kind: "remove"; agentId: string }) => void)
      | null = null;
    const pillIcons = new Map<string, (props: never) => unknown>();

    // 通过 contribute 验证 archiveSubagent 在超时、列表缺席、null refresh、活跃快照与模拟重载重进均保守锁存
    const desktopClient = {
      addSettingsScreen: () => () => {},
      addScreen: () => () => {},
      addTimelineRenderer: () => () => {},
      addComposerPill: (reg: { agentId: string; button: { icon: (props: never) => unknown } }) => {
        pillIcons.set(reg.agentId, reg.button.icon);
        return { update: () => {}, remove: () => {} };
      },
      rpc: async () => ({
        ok: true,
        code: "OK",
        message: "ok",
        state: {
          agentId: "p01",
          summary: null,
          summaryRunning: false,
          autoSteer: { turnId: null, count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
        },
      }),
      paseo: {
        agents: {
          subscribe: (fn: (u: { kind: "upsert"; agent: PaseoAgent } | { kind: "remove"; agentId: string }) => void) => {
            subscribedAgentUpdate = fn;
            return () => {};
          },
          list: async () => ({
            entries: [
              { agent: makeAgentSnapshot("p01", { status: "running" }) },
              // 初始含 c01；后续列表缺席或活跃均不解锁
              { agent: makeAgentSnapshot("c01", { parentAgentId: "p01", status: "idle" } as Partial<PaseoAgent>) },
            ],
            pageInfo: { hasMore: false, nextCursor: null },
            subscription: { release: async () => {} },
          }),
          ref: (id: string) => ({
            id,
            archivedAt: mockRefreshSnapshot?.archivedAt ?? null,
            current: () => mockRefreshSnapshot,
            refresh: async () => (mockRefreshSnapshot ? { agent: mockRefreshSnapshot } : null),
            archive: async () => {
              throw new Error("archive timeout");
            },
            timeline: {
              refetch: async () => ({ epoch: "ep-1", entries: [] }),
              subscribe: () => () => {},
            },
          }),
        },
      },
    } as unknown as PluginClientContext;

    dispose = contribute(desktopClient);
    await flushMicrotasks();

    // 模拟对 H1:c01 发起归档并超时，验证模块 Map 与 sessionStorage 隔离键落盘且不碰 localStorage
    const fakeSubHandle = desktopClient.paseo.agents.ref("c01") as unknown as PaseoAgentHandle;
    // 借由挂载 pill icon 确认 register addScreen 生效
    const pillIcon = pillIcons.get("p01");
    assert.ok(pillIcon);
    errRunner.render(pillIcon as (p: unknown) => unknown, {
      context: "agent",
      agentId: "p01",
      theme: makeTheme(),
      host: { id: "H1", label: "Host 1" },
      layout: { platform: "web", compact: false },
      color: "#fff",
      size: 16,
    });
    await flushMicrotasks();

    // 卸载主 Dock 控件后清零计数，专测归档锁存全流程严禁触碰 localStorage
    errRunner.unmount();
    dispose();
    dispose = undefined;
    localStorageTouches = 0;
    const { beginArchiveLock, markArchiveUnknown } = require("../client/steer-lock-store") as typeof import("../client/steer-lock-store");
    const webLayout = { platform: "web" as const, compact: false };
    const startRes = beginArchiveLock("H1", "c01", webLayout, 1000);
    assert.equal(startRes.allowed, true);
    markArchiveUnknown("H1", "c01", webLayout, 1001);

    assert.equal(pendingArchiveTargetsByKey.get("H1:c01")?.status, "locked_unknown");
    const storedRaw = sessionMap.get(`${ARCHIVE_LOCK_STORAGE_PREFIX}H1`);
    assert.ok(storedRaw, "Web 端必须写入 session-dock:archive-lock:v1:<hostId>");
    const storedParsed = JSON.parse(storedRaw) as Array<Record<string, unknown>>;
    assert.deepEqual(Object.keys(storedParsed[0]!).sort(), ["agentId", "hostId", "lockedAt", "status"]);
    assert.equal(localStorageTouches, 0, "归档锁存严禁触碰 localStorage");

    // 1) 普通分页列表缺席 (remove 事件) 不解锁
    if (subscribedAgentUpdate) {
      (subscribedAgentUpdate as (u: { kind: "remove"; agentId: string }) => void)({ kind: "remove", agentId: "c01" });
    }
    assert.equal(isArchiveTargetLocked("H1", "c01", webLayout), true);

    // 2) refresh() === null 不解锁
    mockRefreshSnapshot = null;
    await reconcileArchiveLockForTarget("H1", fakeSubHandle, webLayout);
    assert.equal(getArchiveLock("H1", "c01", webLayout)?.status, "locked_unknown");

    // 3) 单次活跃快照 (archivedAt: null) 不解锁
    mockRefreshSnapshot = makeAgentSnapshot("c01", { archivedAt: null, status: "idle" });
    await reconcileArchiveLockForTarget("H1", fakeSubHandle, webLayout);
    assert.equal(getArchiveLock("H1", "c01", webLayout)?.status, "locked_unknown");

    // 4) 模拟 Web 手动重载重进（清空内存 Map，仅保留 sessionStorage）仍保持锁定
    pendingArchiveTargetsByKey.clear();
    assert.equal(isArchiveTargetLocked("H1", "c01", webLayout), true);
    assert.equal(getArchiveLock("H1", "c01", webLayout)?.status, "locked_unknown");

    // 5) 仅正向观测 archivedAt != null 转为 confirmed_archived
    mockRefreshSnapshot = makeAgentSnapshot("c01", { archivedAt: "2026-12-02T12:20:00.000Z" });
    await reconcileArchiveLockForTarget("H1", fakeSubHandle, webLayout);
    assert.equal(getArchiveLock("H1", "c01", webLayout)?.status, "confirmed_archived");
    assert.equal(beginArchiveLock("H1", "c01", webLayout, 2000).allowed, false);

    // 6) 原生端 (!hasWebDom) 不写 sessionStorage 且保留内存锁
    resetSteerAndArchiveLocksForTest();
    sessionMap.clear();
    const nativeLayout = { platform: "android" as const, compact: true };
    beginArchiveLock("H1", "c02", nativeLayout, 3000);
    markArchiveUnknown("H1", "c02", nativeLayout, 3001);
    assert.equal(sessionMap.size, 0);
    assert.equal(isArchiveTargetLocked("H1", "c02", nativeLayout), true);
    assert.equal(localStorageTouches, 0, "归档锁存全流程严禁触碰 localStorage");
  } finally {
    errRunner.unmount();
    dispose?.();
    g.document = prevDoc;
    g.window = prevWin;
    g.sessionStorage = prevSessionStorage;
    g.localStorage = prevLocalStorage;
  }
});

test("CR P1-6 回归: 旧端无 outcome 业务拒绝保守保留 locked_unknown；rejectedHold 同回合未改善阻断重提，条件改善/切回合后放行", async () => {
  resetSteerAndArchiveLocksForTest();
  let nowMs = 1_764_652_800_000;
  const ledgerEpoch = "ep_112233445566";
  let hudSupportsLedger = false;
  let triggerCalls = 0;
  let nextTriggerReply: Record<string, unknown> = {
    ok: false,
    code: "NO_ACTIVE_ISSUE",
    message: "旧服务端无 outcome 拒绝",
  };

  const makeMockClient = () =>
    ({
      paseo: {
        agents: {
          ref: () => ({
            timeline: {
              refetch: async () => ({ epoch: "ep-p1-6", entries: [] }),
              subscribe: () => () => {},
            },
          }),
        },
      },
      rpc: async (contract: { name: string }, input: Record<string, unknown>) => {
        if (contract.name === getHudStateRpc.name) {
          return {
            ok: true,
            code: "OK",
            message: "ok",
            ...(hudSupportsLedger ? { supportsRequestLedger: true, ledgerEpoch } : {}),
            state: {
              agentId: input.agentId,
              summary: null,
              summaryRunning: false,
              autoSteer: { turnId: null, count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
              ...(hudSupportsLedger ? { supportsRequestLedger: true, ledgerEpoch } : {}),
            },
          };
        }
        if (contract.name === triggerSteerRpc.name) {
          triggerCalls += 1;
          return nextTriggerReply;
        }
        throw new Error(`unexpected rpc ${contract.name}`);
      },
    }) as unknown as ConstructorParameters<typeof SessionTimelineMonitor>[0]["client"];

  const mLegacy = new SessionTimelineMonitor({
    client: makeMockClient(),
    hostId: "H-LEG",
    now: () => nowMs,
    pollIntervalMs: 0,
    remotePollIntervalMs: 0,
  });

  try {
    // 1) 旧端无 outcome 业务拒绝（无 requestId / 无 outcome）-> 必须保守保留 locked_unknown 并阻止重提
    mLegacy.setActiveAgent("p-legacy", { status: "running", activeTurn: { turnId: "turn-1" } });
    await flushMicrotasks();
    await mLegacy.triggerSteer("p-legacy", "turn-1", "stall:tool");
    assert.equal(triggerCalls, 1);
    assert.equal(getSteerLock("H-LEG", "p-legacy")?.status, "locked_unknown");
    await mLegacy.triggerSteer("p-legacy", "turn-1", "stall:tool");
    assert.equal(triggerCalls, 1, "旧端无 outcome 业务拒绝不得解锁放行重提");
  } finally {
    mLegacy.dispose();
  }

  // 2) 新端 rejectedHold 条件未改善阻断、条件改善/切回合后放行
  hudSupportsLedger = true;
  const mHold = new SessionTimelineMonitor({
    client: makeMockClient(),
    hostId: "H-HOLD",
    now: () => nowMs,
    pollIntervalMs: 0,
    remotePollIntervalMs: 0,
  });

  try {
    mHold.setActiveAgent("p-hold", {
      status: "running",
      attentionReason: "permission",
      activeTurn: { turnId: "turn-1" },
    });
    await flushMicrotasks();
    nextTriggerReply = {
      ok: false,
      code: "PERMISSION_PENDING",
      message: "权限待审批",
      replayed: false,
      executed: false,
      outcome: "rejected_pre_send",
    };
    await mHold.triggerSteer("p-hold", "turn-1", "stall:tool");
    assert.equal(triggerCalls, 2);
    assert.equal(getSteerLock("H-HOLD", "p-hold")?.status, "unlocked_failed");
    assert.equal(getSteerLock("H-HOLD", "p-hold")?.rejectedHold, true);

    // 同回合仍存在 pending permission -> 阻断重提
    nowMs += 1_000;
    const blockedPerm = await mHold.triggerSteer("p-hold", "turn-1", "stall:tool");
    assert.equal(blockedPerm, null);
    assert.equal(triggerCalls, 2);

    // 权限清除后 -> 放行并清除 rejectedHold，随后若返回 NO_ACTIVE_ISSUE 再检验 issueKey 变化与切回合放行
    mHold.updateAgentMeta("p-hold", {
      status: "running",
      attentionReason: null,
      activeTurn: { turnId: "turn-1" },
    });
    nextTriggerReply = {
      ok: false,
      code: "NO_ACTIVE_ISSUE",
      message: "无匹配问题",
      replayed: false,
      executed: false,
      outcome: "rejected_pre_send",
    };
    await mHold.triggerSteer("p-hold", "turn-1", "stall:tool");
    assert.equal(triggerCalls, 3);
    assert.equal(getSteerLock("H-HOLD", "p-hold")?.rejectedHold, true);

    // 同回合相同 issueKey 阻断；变更 issueKey 后放行
    const blockedSameIssue = await mHold.triggerSteer("p-hold", "turn-1", "stall:tool");
    assert.equal(blockedSameIssue, null);
    assert.equal(triggerCalls, 3);

    nextTriggerReply = {
      ok: false,
      code: "AGENT_NOT_RUNNING",
      message: "未运行",
      replayed: false,
      executed: false,
      outcome: "rejected_pre_send",
    };
    mHold.updateAgentMeta("p-hold", { status: "idle", activeTurn: { turnId: "turn-1" } });
    await mHold.triggerSteer("p-hold", "turn-1", "looping:same:new");
    assert.equal(triggerCalls, 4);

    // 同回合仍 idle -> 阻断；切回合 turn-2 -> 放行并发送成功
    assert.equal(isSteerTargetLocked("H-HOLD", "p-hold", "turn-1", { isRunning: false }), true);
    mHold.updateAgentMeta("p-hold", { status: "running", activeTurn: { turnId: "turn-2" } });
    nextTriggerReply = {
      ok: true,
      code: "OK",
      message: "sent",
      replayed: false,
      executed: true,
      outcome: "sent",
      autoSteer: { turnId: "turn-2", count: 1, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
    };
    const resTurn2 = await mHold.triggerSteer("p-hold", "turn-2", "looping:same:new");
    assert.equal(resTurn2?.ok, true);
    assert.equal(triggerCalls, 5);
    assert.equal(getSteerLock("H-HOLD", "p-hold")?.status, "sent");
  } finally {
    mHold.dispose();
    resetSteerAndArchiveLocksForTest();
  }
});

test("CR P1-3 回归: SubagentOpenScreen 超时与点击返回主会话均递增 querySeqRef 作废迟到活跃快照", async () => {
  // 1) Q1 超时后、未发起任何重试前迟到返回活跃快照，必须维持 status_query_unknown 且 openAgent 调用为 0
  let resolveLateQ1!: (value: { agent: PaseoAgent } | null) => void;
  let openCallsTimeout = 0;
  mockPaseoApi = {
    agents: {
      ref: () => ({
        archivedAt: null,
        current: () => null,
        refresh: () =>
          new Promise<{ agent: PaseoAgent } | null>((resolve) => {
            resolveLateQ1 = resolve;
          }),
      }),
    },
  };

  const timeoutRunner = new ReactHookRunner();
  timeoutRunner.render(SubagentOpenScreen, {
    ...makeScreenProps({
      params: { agentId: "c01", parentAgentId: "p01" },
      navigation: {
        openAgent: () => {
          openCallsTimeout += 1;
        },
        openWorkspace: () => {},
      },
    }),
    queryTimeoutMs: 15,
  });

  await new Promise((r) => setTimeout(r, 35));
  let els = collectElements(timeoutRunner.lastElement);
  assert.ok(els.some((el) => el.props["data-status"] === "status_query_unknown"));

  // 迟到 Q1 返回活跃快照（archivedAt: null）
  resolveLateQ1({ agent: makeAgentSnapshot("c01", { status: "running", archivedAt: null }) });
  await flushMicrotasks();

  els = collectElements(timeoutRunner.lastElement);
  assert.ok(els.some((el) => el.props["data-status"] === "status_query_unknown"));
  assert.equal(openCallsTimeout, 0, "超时后迟到活跃快照不得再跳转 openAgent");
  timeoutRunner.unmount();

  // 2) 点击返回主会话后，迟到 Q1 活跃快照不得再次跳转子会话
  let resolveReturnQ1!: (value: { agent: PaseoAgent } | null) => void;
  const openTargets: string[] = [];
  mockPaseoApi = {
    agents: {
      ref: () => ({
        archivedAt: null,
        current: () => null,
        refresh: () =>
          new Promise<{ agent: PaseoAgent } | null>((resolve) => {
            resolveReturnQ1 = resolve;
          }),
      }),
    },
  };

  const returnRunner = new ReactHookRunner();
  returnRunner.render(SubagentOpenScreen, {
    ...makeScreenProps({
      params: { agentId: "c01", parentAgentId: "p01" },
      navigation: {
        openAgent: (input) => {
          openTargets.push(input.agentId);
        },
        openWorkspace: () => {},
      },
    }),
    queryTimeoutMs: 500,
  });

  const returnEls = collectElements(returnRunner.lastElement);
  const returnBtn = returnEls.find((el) => el.props.accessibilityLabel === "返回主会话");
  assert.ok(returnBtn, "应渲染返回主会话按钮");
  (returnBtn.props.onPress as () => void)();

  resolveReturnQ1({ agent: makeAgentSnapshot("c01", { status: "running", archivedAt: null }) });
  await flushMicrotasks();
  assert.deepEqual(openTargets, ["p01"], "点击返回主会话后迟到 Q1 不得再跳转到 c01");
  returnRunner.unmount();
});

test("CR P2-1 回归: archive() 返回 void 且无 refresh 方法时维持 locked_unknown 不伪造归档", async () => {
  resetSteerAndArchiveLocksForTest();
  const prevOS = mockPlatform.OS;
  mockPlatform.OS = "android";

  const { NativeSessionDockSheet } = require("../client/NativeSessionDockSheet") as typeof import("../client/NativeSessionDockSheet");

  let dispose: (() => void) | undefined;
  const sheetRunner = new ReactHookRunner();
  try {
    const client = {
      addComposerPill: () => ({ update: () => {}, remove: () => {} }),
      addSettingsScreen: () => () => {},
      addScreen: () => () => {},
      addTimelineRenderer: () => () => {},
      openScreen: () => {},
      rpc: async () => ({}),
      subscribe: () => ({ release: async () => {} }),
      paseo: {
        agents: {
          subscribe: () => () => {},
          list: async () => ({
            entries: [
              { agent: makeAgentSnapshot("p01", { status: "running", workspaceId: "ws-1", provider: "anthropic", model: "claude-sonnet-4-5" }) },
              {
                agent: makeAgentSnapshot("c01", {
                  parentAgentId: "p01",
                  status: "error",
                  workspaceId: "ws-1",
                  provider: "anthropic",
                  model: "claude-sonnet-4-5",
                } as Partial<PaseoAgent>),
              },
            ],
            pageInfo: { hasMore: false, nextCursor: null },
            subscription: { release: async () => {} },
          }),
          // 旧句柄仅实现 void archive() 且无 refresh / archivedAt / current
          ref: () => ({
            archive: async () => {},
            timeline: {
              refetch: async () => ({ epoch: "ep-1", entries: [] }),
              subscribe: () => ({ release: async () => {} }),
            },
          }),
        },
      },
    } as unknown as PluginClientContext;

    dispose = contribute(client);
    await flushMicrotasks();

    const tree = sheetRunner.render(NativeSessionDockSheet, {
      context: "agent",
      workspaceId: "ws-1",
      agentId: "p01",
      host: { id: "H-P2-1", label: "Host P2-1" },
      layout: { platform: "android", compact: true },
      theme: makeTheme(),
      close: () => {},
    });

    const els = collectElements(tree);
    const archiveBtn = els.find((el) => el.props.testID === "sd-sheet-archive-subagent-btn-c01");
    assert.ok(archiveBtn, "应渲染子 Agent 归档按钮");
    await Promise.resolve((archiveBtn.props.onPress as () => unknown)());
    await flushMicrotasks();

    const lock = getArchiveLock("H-P2-1", "c01", { platform: "android", compact: true });
    assert.equal(lock?.status, "locked_unknown", "无正向 archivedAt 与 refresh 时必须保守维持 locked_unknown");
  } finally {
    sheetRunner.unmount();
    dispose?.();
    mockPlatform.OS = prevOS;
    resetSteerAndArchiveLocksForTest();
  }
});

test("CR-P1-1: selectSubagentLiveSnapshot 保留 requiresAttention 与 attentionReason 并正确驱动派发卡待审批与错误态", () => {
  const baseSnapshot = {
    ...makeAgentSnapshot("c-attn", {
      status: "running",
      workspaceId: "ws-1",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
    }),
    parentAgentId: "p01",
    requiresAttention: true,
    attentionReason: "permission" as const,
  } as unknown as Parameters<typeof selectSubagentLiveSnapshot>[0];

  const projectedPermission = selectSubagentLiveSnapshot(baseSnapshot);
  assert.equal(projectedPermission.requiresAttention, true);
  assert.equal(projectedPermission.attentionReason, "permission");

  const permissionMeta = resolveSubagentTaskCardMeta({
    data: {
      childAgentId: "c-attn",
      title: "待审批子代理",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      createdAt: baseSnapshot.createdAt,
    },
    liveAgent: projectedPermission,
    trackedAgent: null,
  });
  assert.equal(permissionMeta.statusMeta.label, "待审批");
  assert.equal(permissionMeta.statusMeta.tone, "attention");
  assert.equal(permissionMeta.statusMeta.pulse, true);

  const projectedError = selectSubagentLiveSnapshot({
    ...baseSnapshot,
    attentionReason: "error",
  });
  assert.equal(areSubagentLiveSnapshotsEqual(projectedPermission, projectedError), false);
  assert.equal(
    areSubagentLiveSnapshotsEqual(
      projectedPermission,
      selectSubagentLiveSnapshot({ ...baseSnapshot, requiresAttention: false, attentionReason: null }),
    ),
    false,
  );

  const errorMeta = resolveSubagentTaskCardMeta({
    data: {
      childAgentId: "c-attn",
      title: "失败子代理",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      createdAt: baseSnapshot.createdAt,
    },
    liveAgent: projectedError,
    trackedAgent: null,
  });
  assert.equal(errorMeta.statusMeta.label, "失败");
  assert.equal(errorMeta.statusMeta.tone, "error");
  assert.equal(errorMeta.statusMeta.pulse, false);
});
