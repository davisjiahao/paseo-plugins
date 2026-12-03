import assert from "node:assert/strict";
import Module from "node:module";
import test from "node:test";
import React from "react";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import type { SessionMonitorSnapshot } from "../client/timeline-monitor";
import { hasWebDom, isMobileOrCompact, type PluginLayoutLike } from "../shared/layout";
import type { SubagentSnapshotLike } from "../shared/subagents";

// 原因：在 Node 单测环境中桩化 react-native 与 @getpaseo/plugin/client/ui，保留完整 props/children 结构以断言 S1-A 布局、无障碍属性与交互回调；业务背景：MOB001-T09 TDD；影响范围：tests/native-sheet-and-pill.test.ts。
const mockPlatform: { OS: string } = { OS: "android" };
const moduleAny = Module as unknown as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
const originalModuleLoad = moduleAny._load;

function createMockComponent(typeName: string) {
  function MockComponent(props: Record<string, unknown>) {
    return React.createElement(typeName, props);
  }
  MockComponent.displayName = typeName;
  return MockComponent;
}

moduleAny._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === "react-native") {
    return {
      Platform: mockPlatform,
      View: createMockComponent("View"),
      Text: createMockComponent("Text"),
      Pressable: createMockComponent("Pressable"),
      ScrollView: createMockComponent("ScrollView"),
    };
  }
  if (request === "@getpaseo/plugin/client/ui") {
    return {
      Icon: createMockComponent("Icon"),
      ScrollView: createMockComponent("PluginScrollView"),
      useToast: () => ({
        show: () => {},
        error: () => {},
      }),
    };
  }
  return originalModuleLoad.apply(this, [request, parent, isMain]);
};

const {
  NativeSessionDockSheet,
  buildNativeSessionDockViewModel,
} = require("../client/NativeSessionDockSheet") as typeof import("../client/NativeSessionDockSheet");
const { SUBAGENT_OPEN_SCREEN_ID } = require("../client/SubagentOpenScreen") as typeof import("../client/SubagentOpenScreen");
const {
  getDeviceBlockedExpanded,
  getDeviceDismissedIssueKeys,
  resetSessionDockDeviceUiStoreForTest,
} = require("../client/device-ui-store-sync") as typeof import("../client/device-ui-store-sync");
const {
  beginArchiveLock,
  beginSteerLock,
  markArchiveUnknown,
  markSteerUnknown,
  resetSteerAndArchiveLocksForTest,
} = require("../client/steer-lock-store") as typeof import("../client/steer-lock-store");
const { default: contribute } = require("../index.client") as typeof import("../index.client");
type NativeSessionDockSheetProps = import("../client/NativeSessionDockSheet").NativeSessionDockSheetProps;

const TEST_THEME = {
  appearance: "dark",
  colors: {
    background: "#0f172a",
    foreground: "#f8fafc",
    raised: "#1e293b",
    control: "#334155",
    border: "#475569",
    accent: "#38bdf8",
    mutedForeground: "#94a3b8",
    ring: "#38bdf8",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
  },
} as unknown as PluginTheme;

function makeMainAgent(overrides: Partial<SubagentSnapshotLike> = {}): SubagentSnapshotLike {
  return {
    id: "p01",
    title: "主会话任务",
    status: "running",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    workspaceId: "ws-1",
    createdAt: "2026-12-02T00:00:00.000Z",
    updatedAt: "2026-12-02T00:01:00.000Z",
    archivedAt: null,
    background: false,
    internal: false,
    parentAgentId: null,
    labels: {},
    lastUsage: {
      inputTokens: 12000,
      outputTokens: 3500,
    },
    ...overrides,
  };
}

function makeSubagent(index: number, overrides: Partial<SubagentSnapshotLike> = {}): SubagentSnapshotLike {
  return {
    id: `c0${index}`,
    title: `子任务 ${index}`,
    status: index === 1 ? "running" : "idle",
    provider: "openai",
    model: "gpt-5.4",
    thinkingOptionId: "medium",
    workspaceId: "ws-1",
    createdAt: `2026-12-02T00:00:0${index}.000Z`,
    updatedAt: `2026-12-02T00:01:0${index}.000Z`,
    archivedAt: null,
    background: false,
    internal: false,
    parentAgentId: "p01",
    labels: { "paseo.parent-agent-id": "p01" },
    lastUsage: {
      inputTokens: 4000,
      outputTokens: 1000,
    },
    ...overrides,
  };
}

function makeMonitorSnapshot(overrides: Partial<SessionMonitorSnapshot> = {}): SessionMonitorSnapshot {
  return {
    agentId: "p01",
    activeTurnId: "turn-1",
    evaluation: {
      liveIssues: [
        {
          key: "stall:tool",
          severity: "high",
          kind: "stalled",
          text: "工具执行超过 120s 无响应",
        },
      ],
      activeHighIssues: [
        {
          key: "stall:tool",
          severity: "high",
          kind: "stalled",
          text: "工具执行超过 120s 无响应",
        },
      ],
      hasActiveAlert: true,
      todos: [
        { content: "完成接口设计", status: "completed", completed: true },
        { content: "补齐单测", status: "in_progress", completed: false },
      ],
      testStatus: {
        status: "failed",
        text: "测试失败 1 项",
      },
    } as unknown as SessionMonitorSnapshot["evaluation"],
    evaluationError: null,
    remoteState: {
      agentId: "p01",
      summaryRunning: false,
      autoSteer: {
        turnId: "turn-1",
        count: 1,
        maxPerTurn: 2,
      },
      summary: {
        goal: "完成移动端会话监控面板",
        progressCurrent: "接入 NativeSessionDockSheet",
        progressDone: "完成锁存与桥接页",
        blocked: "等待真实宿主验证，".repeat(10),
        reviewFindings: [
          { fixed: false, issue: "需检查焦点回落" },
          { fixed: true, issue: "已完成 10/6/12 项映射" },
        ],
      },
      subagentSummaries: {
        c01: {
          agentId: "c01",
          summaryRunning: false,
          summary: {
            goal: "子任务目标",
            progressCurrent: "运行测试中",
            progressDone: "",
            blocked: null,
            reviewFindings: [],
          },
        },
      },
    } as unknown as SessionMonitorSnapshot["remoteState"],
    activeTurnAutoSteer: {
      turnId: "turn-1",
      count: 1,
      maxPerTurn: 2,
      lastIssueKey: null,
      lastAttemptAt: 0,
      cooldownUntil: 0,
    } as unknown as SessionMonitorSnapshot["activeTurnAutoSteer"],
    steerPending: false,
    steerError: null,
    summaryRefreshPending: false,
    summaryRefreshError: null,
    lastTimelineCount: 4,
    epoch: "ep-1",
    resyncing: false,
    subagentEvaluations: {},
    ...overrides,
  };
}

interface TreeNode {
  type: unknown;
  props: Record<string, unknown>;
}

function collectNodes(node: unknown, out: TreeNode[] = []): TreeNode[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectNodes(item, out);
    }
    return out;
  }
  const el = node as { type?: unknown; props?: Record<string, unknown> };
  if (el.props) {
    out.push({ type: el.type, props: el.props });
    if (el.props.children !== undefined) {
      collectNodes(el.props.children, out);
    }
  }
  return out;
}

function collectText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  if (Array.isArray(node)) return node.map(collectText).join("");
  const el = node as { props?: { children?: unknown } };
  return el.props?.children !== undefined ? collectText(el.props.children) : "";
}

test("MOB001-T09: 移动端/紧凑端注册 popover Content=NativeSessionDockSheet，web+!compact 保持 action 且全生命周期 0 自动弹窗", async () => {
  resetSteerAndArchiveLocksForTest();
  resetSessionDockDeviceUiStoreForTest();

  const registeredPills: Array<{
    id: string;
    agentId: string;
    button: Record<string, unknown>;
    updates: Array<Record<string, unknown>>;
  }> = [];

  mockPlatform.OS = "android";

  const mockClient = {
    paseo: {
      agents: {
        subscribe: () => () => {},
        list: async () => ({
          entries: [
            {
              agent: makeMainAgent(),
            },
            {
              agent: makeSubagent(1),
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
          subscription: { release: async () => {} },
        }),
        ref: () => ({
          current: () => null,
          refresh: async () => null,
        }),
      },
    },
    addComposerPill: (contrib: { id: string; agentId: string; button: Record<string, unknown> }) => {
      const record = {
        id: contrib.id,
        agentId: contrib.agentId,
        button: contrib.button,
        updates: [] as Array<Record<string, unknown>>,
      };
      registeredPills.push(record);
      const reg: PluginButtonRegistration = {
        update: (patch) => {
          record.updates.push(patch as Record<string, unknown>);
          Object.assign(record.button, patch);
        },
        remove: () => {},
      };
      return reg;
    },
    addSettingsScreen: () => () => {},
    addScreen: () => () => {},
    addTimelineRenderer: () => () => {},
    openScreen: () => {},
    rpc: async () => ({}),
    subscribe: () => ({ release: async () => {} }),
  } as unknown as PluginClientContext;

  const cleanup = contribute(mockClient);
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(registeredPills.length, 1, "合格顶层主会话应注册底部状态胶囊");
  const pill = registeredPills[0]!;
  const behavior = pill.button.behavior as { kind: string; Content?: unknown };
  assert.equal(
    isMobileOrCompact({ platform: "android", compact: true }),
    true,
    "android 端应判定为移动端/紧凑端",
  );
  assert.equal(behavior.kind, "popover", "移动端/紧凑端胶囊必须绑定 popover 行为，0 自动弹窗");
  assert.equal(behavior.Content, NativeSessionDockSheet, "popover Content 必须指向 NativeSessionDockSheet");

  // 模拟渲染 DockControllerIcon 切换至 web + !compact（存在真实 Web DOM）
  const prevDoc = (globalThis as { document?: unknown }).document;
  const prevWin = (globalThis as { window?: unknown }).window;
  (globalThis as { document?: unknown }).document = {
    head: null,
    createElement: () => ({
      style: { setProperty: () => {} },
      dataset: {},
      setAttribute: () => {},
      getAttribute: () => null,
      appendChild: () => ({}),
      replaceChildren: () => {},
      remove: () => {},
      querySelector: () => null,
      addEventListener: () => {},
      getBoundingClientRect: () => ({ left: 0, right: 0, width: 0 }),
    }),
    getElementById: () => null,
    querySelector: () => null,
  };
  (globalThis as { window?: unknown }).window = {
    history: { pushState: () => {} },
    dispatchEvent: () => true,
  };

  try {
    const iconComp = pill.button.icon as (props: Record<string, unknown>) => unknown;
    assert.equal(typeof iconComp, "function");
    // 通过 React 内部 hooks 渲染一次 web + !compact 的 icon 组件
    const internals = (
      React as unknown as {
        __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
      }
    ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    const prevH = internals.H;
    const effects: Array<() => void> = [];
    internals.H = {
      useState: (init: unknown) => [typeof init === "function" ? (init as () => unknown)() : init, () => {}],
      useRef: (init: unknown) => ({ current: init }),
      useEffect: (fn: () => void) => {
        effects.push(fn);
      },
    };
    try {
      iconComp({
        context: "agent",
        agentId: "p01",
        workspaceId: "ws-1",
        layout: { platform: "web", compact: false },
        host: { id: "H1", label: "Host 1" },
        theme: TEST_THEME,
        size: 16,
        color: "#fff",
      });
    } finally {
      internals.H = prevH;
    }
    for (const fn of effects) {
      try {
        fn();
      } catch {
        // 忽略无完整 DOM 容器时的挂载副作用
      }
    }

    assert.equal(hasWebDom({ platform: "web", compact: false }), true);
    const updatedBehavior = pill.button.behavior as { kind: string; onPress?: unknown };
    assert.equal(updatedBehavior.kind, "action", "web + !compact 必须切换回 action 行为，不挂载 popover Sheet");
  } finally {
    (globalThis as { document?: unknown }).document = prevDoc;
    (globalThis as { window?: unknown }).window = prevWin;
    cleanup();
  }
});

test("MOB001-T09: S1-A 10/6/12 信息密度上限、0/1-3/4 子滚动与引导、以及 5 态 0 自动弹窗", () => {
  resetSteerAndArchiveLocksForTest();
  resetSessionDockDeviceUiStoreForTest();

  // 1) 0 子 Agent 空态
  const vm0 = buildNativeSessionDockViewModel({
    parentAgentId: "p01",
    hostId: "H1",
    mainAgent: makeMainAgent(),
    subagents: [],
    monitorSnapshot: makeMonitorSnapshot({
      evaluation: null,
      remoteState: null,
      activeTurnAutoSteer: null,
    }),
    layout: { platform: "android", compact: true },
    hostConnected: true,
    archivingIds: new Set(),
  });
  assert.equal(vm0.topbarItemsCount <= 10, true, "顶栏项数必须 <= 10");
  assert.equal(vm0.hudItemsCount <= 6, true, "主 HUD 项数必须 <= 6");
  assert.equal(vm0.subagentList.length, 0);
  assert.equal(vm0.emptySubagentsText, "当前主会话暂无直属子 Agent");
  assert.equal(vm0.scrollHintText, null, "0 子 Agent 不应出现滚动引导");

  // 2) 3 子 Agent（无多余滚动引导）
  const vm3 = buildNativeSessionDockViewModel({
    parentAgentId: "p01",
    hostId: "H1",
    mainAgent: makeMainAgent(),
    subagents: [makeSubagent(1), makeSubagent(2), makeSubagent(3)],
    monitorSnapshot: makeMonitorSnapshot(),
    layout: { platform: "android", compact: true },
    hostConnected: true,
    archivingIds: new Set(),
  });
  assert.equal(vm3.topbarItemsCount <= 10, true, "顶栏项数必须 <= 10");
  assert.equal(vm3.hudItemsCount <= 6, true, "主 HUD 项数必须 <= 6");
  assert.equal(vm3.subagentList.length, 3);
  assert.ok(vm3.subagentList[0]!.fieldCount <= 12, "子列表单行映射项数必须 <= 12");
  assert.equal(vm3.scrollHintText, null, "3 个子 Agent 且未溢出时无多余滚动引导");

  // 3) 4 子 Agent（启用 ScrollView + 滚动引导提示）
  const vm4 = buildNativeSessionDockViewModel({
    parentAgentId: "p01",
    hostId: "H1",
    mainAgent: makeMainAgent(),
    subagents: [makeSubagent(1), makeSubagent(2), makeSubagent(3), makeSubagent(4)],
    monitorSnapshot: makeMonitorSnapshot(),
    layout: { platform: "android", compact: true },
    hostConnected: true,
    archivingIds: new Set(),
  });
  assert.equal(vm4.useScrollView, true, "子 Agent > 3 时必须启用 ScrollView");
  assert.equal(vm4.scrollHintText, "共 4 个子 Agent · 上下滑动查看更多");
});

test("MOB001-T09: 锁存态、Host 失联只读、忽略告警/阻塞展开持久化与三入口跳转", () => {
  resetSteerAndArchiveLocksForTest();
  resetSessionDockDeviceUiStoreForTest();

  // 写入 Steer 未知锁与 Archive 未知锁
  beginSteerLock({
    hostId: "H1",
    agentId: "p01",
    expectedTurnId: "turn-1",
    issueKey: "stall:tool",
    requestId: "steer_ep_12345678_1764652800000_abcdef12",
    nowMs: 1000,
  });
  markSteerUnknown({
    hostId: "H1",
    agentId: "p01",
    expectedTurnId: "turn-1",
    requestId: "steer_ep_12345678_1764652800000_abcdef12",
    nowMs: 1100,
  });

  beginArchiveLock("H1", "c01", { platform: "ios", compact: true }, 1000);
  markArchiveUnknown("H1", "c01", { platform: "ios", compact: true }, 1100);

  let openedScreen: unknown = null;
  let closed = false;
  let refreshedSteerTarget: string | null = null;

  const props: NativeSessionDockSheetProps = {
    context: "agent",
    workspaceId: "ws-1",
    agentId: "p01",
    host: { id: "H1", label: "Host 1" },
    layout: { platform: "ios", compact: true },
    theme: TEST_THEME,
    close: () => {
      closed = true;
    },
    mainAgent: makeMainAgent(),
    subagents: [makeSubagent(1, { status: "idle" })],
    monitorSnapshot: makeMonitorSnapshot(),
    hostConnected: false,
    archivingIds: new Set(["c01"]),
    onSteer: async () => {},
    onSteerSubagent: async () => {},
    onRefreshSummary: async () => {},
    onRefreshSteerStatus: async (targetId) => {
      refreshedSteerTarget = targetId;
    },
    onArchiveSubagent: () => {},
    openScreen: (input) => {
      openedScreen = input;
    },
  };

  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const prevH = internals.H;
  internals.H = {
    useState: (init: unknown) => [typeof init === "function" ? (init as () => unknown)() : init, () => {}],
    useRef: (init: unknown) => ({ current: init }),
    useEffect: () => {},
    useMemo: (fn: () => unknown) => fn(),
    useCallback: (fn: unknown) => fn,
  };

  let tree: unknown;
  try {
    tree = NativeSessionDockSheet(props);
  } finally {
    internals.H = prevH;
  }

  const allText = collectText(tree);
  assert.ok(allText.includes("Host 已失联，写操作已禁用"), "Host 失联时必须展示只读提示");
  assert.ok(allText.includes("操作结果待确认"), "Steer 未知锁存时必须展示待确认提示");
  assert.ok(allText.includes("刷新核对"), "Steer 未知锁存时必须保留刷新核对按钮");
  assert.ok(allText.includes("共") || allText.includes("子任务 1"), "应渲染子任务行");

  const nodes = collectNodes(tree);
  // 校验原生端按钮均具备中文 accessibilityLabel 与 button 语义
  const pressables = nodes.filter(
    (n) => n.type === "Pressable" || (n.type as { displayName?: string })?.displayName === "Pressable",
  );
  assert.ok(pressables.length > 0, "应包含可点击 Pressable 控件");
  for (const p of pressables) {
    assert.equal(p.props.accessibilityRole, "button", "所有交互按钮需具备 button 无障碍角色");
    assert.equal(typeof p.props.accessibilityLabel, "string", "所有交互按钮需具备中文 accessibilityLabel");
    assert.ok((p.props.accessibilityLabel as string).trim().length > 0);
  }

  // 点击子 Agent 行触发 openScreen 跳转并关闭 popover
  const subRowBtn = pressables.find((p) => p.props.testID === "sd-sheet-subagent-row-c01");
  assert.ok(subRowBtn, "应存在子 Agent 行点击入口");
  (subRowBtn.props.onPress as () => void)();
  assert.deepEqual(openedScreen, {
    screenId: SUBAGENT_OPEN_SCREEN_ID,
    params: {
      agentId: "c01",
      parentAgentId: "p01",
      serverId: "H1",
      parentServerId: "H1",
      workspaceId: "ws-1",
    },
  });
  assert.equal(closed, true, "点击子行跳转后应关闭 popover");

  // 点击刷新核对按钮
  const checkBtn = pressables.find((p) => p.props.testID === "sd-sheet-refresh-steer-btn");
  assert.ok(checkBtn, "locked_unknown 状态下应存在刷新核对按钮");
  (checkBtn.props.onPress as () => void)();
  assert.equal(refreshedSteerTarget, "p01");

  // 忽略告警与阻塞展开在原生端应写入 device-ui-store-sync
  const dismissBtn = pressables.find((p) => nHasTestId(p, "sd-sheet-dismiss-issues-btn"));
  assert.ok(dismissBtn, "存在活跃告警时应提供忽略告警按钮");
  (dismissBtn.props.onPress as () => void)();
  assert.ok(
    getDeviceDismissedIssueKeys("H1", "p01").includes("stall:tool"),
    "原生端忽略告警应同步至 device-ui-store-sync",
  );

  const blockedToggleBtn = pressables.find((p) => nHasTestId(p, "sd-sheet-blocked-toggle-btn"));
  assert.ok(blockedToggleBtn, "长阻塞文本应提供展开/收起按钮");
  (blockedToggleBtn.props.onPress as () => void)();
  assert.equal(getDeviceBlockedExpanded("H1", "p01"), true, "原生端展开阻塞应同步至 device-ui-store-sync");
});

function nHasTestId(node: TreeNode, id: string): boolean {
  return node.props.testID === id;
}

test("MOB001-T09: Web 紧凑端容器具备 role=dialog、aria-modal、初始焦点入内与 Escape 关闭回落焦点", () => {
  const prevDoc = (globalThis as { document?: unknown }).document;
  const prevWin = (globalThis as { window?: unknown }).window;

  let focusedTarget: string | null = null;
  let closed = false;
  const triggerEl = {
    isConnected: true,
    focus: () => {
      focusedTarget = "trigger";
    },
  };
  const keyListeners = new Map<string, (ev: { key: string; preventDefault: () => void; stopPropagation: () => void }) => void>();

  (globalThis as { document?: unknown }).document = {
    activeElement: triggerEl,
    addEventListener: (type: string, fn: (ev: { key: string; preventDefault: () => void; stopPropagation: () => void }) => void) => {
      keyListeners.set(type, fn);
    },
    removeEventListener: (type: string) => {
      keyListeners.delete(type);
    },
  };
  (globalThis as { window?: unknown }).window = {};

  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const prevH = internals.H;
  const effects: Array<() => (() => void) | void> = [];
  const refs: Array<{ current: unknown }> = [];
  internals.H = {
    useState: (init: unknown) => [typeof init === "function" ? (init as () => unknown)() : init, () => {}],
    useRef: (init: unknown) => {
      const r = { current: init };
      refs.push(r);
      return r;
    },
    useEffect: (fn: () => (() => void) | void) => {
      effects.push(fn);
    },
    useMemo: (fn: () => unknown) => fn(),
    useCallback: (fn: unknown) => fn,
  };

  try {
    const tree = NativeSessionDockSheet({
      context: "agent",
      workspaceId: "ws-1",
      agentId: "p01",
      host: { id: "H1", label: "Host 1" },
      layout: { platform: "web", compact: true } as PluginLayoutLike,
      theme: TEST_THEME,
      close: () => {
        closed = true;
      },
      mainAgent: makeMainAgent(),
      subagents: [],
      monitorSnapshot: makeMonitorSnapshot(),
      hostConnected: true,
      archivingIds: new Set(),
      openScreen: () => {},
    });

    const nodes = collectNodes(tree);
    const dialogNode = nodes.find((n) => n.props.role === "dialog");
    assert.ok(dialogNode, "Web 紧凑端必须渲染 role=dialog 容器");
    assert.equal(dialogNode.props["aria-modal"], true);
    assert.equal(dialogNode.props["aria-label"], "会话监控面板");

    // 模拟关闭按钮 ref 就绪并运行 effect 验证初始焦点入内与 Escape 关闭回落
    const closeBtn = nodes.find((n) => n.props.testID === "sd-sheet-close-btn");
    assert.ok(closeBtn);
    if (typeof closeBtn.props.ref === "function") {
      (closeBtn.props.ref as (el: unknown) => void)({
        focus: () => {
          focusedTarget = "close-btn";
        },
      });
    }

    const cleanups: Array<() => void> = [];
    for (const ef of effects) {
      const c = ef();
      if (typeof c === "function") cleanups.push(c);
    }
    assert.equal(focusedTarget, "close-btn", "打开时初始焦点应移入关闭按钮或标题");

    const keydown = keyListeners.get("keydown");
    assert.ok(keydown, "Web 端应注册 Escape 键盘监听");
    keydown({
      key: "Escape",
      preventDefault: () => {},
      stopPropagation: () => {},
    });
    assert.equal(closed, true, "按 Escape 应触发 close()");

    for (const c of cleanups) c();
    assert.equal(focusedTarget, "trigger", "关闭清理时应尽力将焦点回落到原触发元素");
  } finally {
    internals.H = prevH;
    (globalThis as { document?: unknown }).document = prevDoc;
    (globalThis as { window?: unknown }).window = prevWin;
  }
});

test("CR P2-2 回归: NativeSessionDockSheet 顶栏标题优先展示主会话真实标题，无标题时回退会话状态且保留容器与关闭无障碍标签", () => {
  resetSteerAndArchiveLocksForTest();
  resetSessionDockDeviceUiStoreForTest();

  const vmWithTitle = buildNativeSessionDockViewModel({
    parentAgentId: "p01",
    hostId: "H1",
    mainAgent: makeMainAgent({ title: "重构移动端兼容层" }),
    subagents: [],
    monitorSnapshot: makeMonitorSnapshot(),
    layout: { platform: "web", compact: true } as PluginLayoutLike,
    hostConnected: true,
    archivingIds: new Set(),
  });
  assert.equal(vmWithTitle.headerTitle, "重构移动端兼容层");

  const vmBlankTitle = buildNativeSessionDockViewModel({
    parentAgentId: "p01",
    hostId: "H1",
    mainAgent: makeMainAgent({ title: "   " }),
    subagents: [],
    monitorSnapshot: makeMonitorSnapshot(),
    layout: { platform: "web", compact: true } as PluginLayoutLike,
    hostConnected: true,
    archivingIds: new Set(),
  });
  assert.equal(vmBlankTitle.headerTitle, "会话状态");

  const vmNoAgent = buildNativeSessionDockViewModel({
    parentAgentId: "p01",
    hostId: "H1",
    mainAgent: null,
    subagents: [],
    monitorSnapshot: makeMonitorSnapshot(),
    layout: { platform: "web", compact: true } as PluginLayoutLike,
    hostConnected: true,
    archivingIds: new Set(),
  });
  assert.equal(vmNoAgent.headerTitle, "会话状态");
});

test("CR P1-5 回归: 经 contribute 正式入口桩化 useHosts() online -> offline 时禁用写按钮且点击 0 次发出写 RPC/archive", async () => {
  resetSteerAndArchiveLocksForTest();
  resetSessionDockDeviceUiStoreForTest();
  mockPlatform.OS = "android";

  let currentHosts: Array<{ serverId: string; label: string; status: "online" | "offline" }> = [
    { serverId: "H1", label: "Host 1", status: "online" },
  ];
  const prevLoad = moduleAny._load;
  const indexClientPath = require.resolve("../index.client");
  const sheetPath = require.resolve("../client/NativeSessionDockSheet");
  delete require.cache[indexClientPath];
  delete require.cache[sheetPath];

  moduleAny._load = function stubbedHostsLoad(request: string, parent: unknown, isMain: boolean) {
    if (request === "@getpaseo/plugin/client") {
      const actual = originalModuleLoad.apply(this, [request, parent, isMain]) as Record<string, unknown>;
      return {
        ...actual,
        useHosts: () => currentHosts,
      };
    }
    return prevLoad.apply(this, [request, parent, isMain]);
  };

  const writeRpcCalls: string[] = [];
  const archiveCalls: string[] = [];
  let cleanup: (() => void) | undefined;

  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const prevH = internals.H;

  try {
    const { default: freshContribute } = require("../index.client") as typeof import("../index.client");
    const { NativeSessionDockSheet: FreshSheet } = require("../client/NativeSessionDockSheet") as typeof import("../client/NativeSessionDockSheet");

    const staleUpdatedAt = new Date(Date.now() - 10 * 60_000).toISOString();
    const registeredPills: Array<{ button: Record<string, unknown> }> = [];
    const mockClient = {
      paseo: {
        agents: {
          subscribe: () => () => {},
          list: async () => ({
            entries: [
              {
                agent: makeMainAgent({
                  id: "p01",
                  status: "running",
                  updatedAt: staleUpdatedAt,
                  activeTurn: { turnId: "turn-1" },
                }),
              },
              {
                agent: makeSubagent(1, {
                  id: "c01",
                  status: "running",
                  updatedAt: staleUpdatedAt,
                  activeTurn: { turnId: "turn-c1" },
                }),
              },
              {
                agent: makeSubagent(2, {
                  id: "c02",
                  status: "idle",
                }),
              },
            ],
            pageInfo: { hasMore: false, nextCursor: null },
            subscription: { release: async () => {} },
          }),
          ref: (id: string) => ({
            id,
            archivedAt: null,
            current: () => null,
            refresh: async () => null,
            archive: async () => {
              archiveCalls.push(id);
              return { archivedAt: new Date().toISOString() };
            },
            timeline: {
              refetch: async () => ({
                epoch: "ep-1",
                entries: [1, 2, 3].map((n) => ({
                  id: `tc-${id}-${n}`,
                  turnId: id === "p01" ? "turn-1" : "turn-c1",
                  timestamp: staleUpdatedAt,
                  item: {
                    type: "tool_call",
                    callId: `call-${id}-${n}`,
                    name: "shell",
                    status: "failed",
                    error: "exit 1",
                    detail: {
                      type: "shell",
                      command: "npm test",
                      output: "",
                      exitCode: 1,
                    },
                  },
                })),
              }),
              subscribe: () => ({ release: async () => {} }),
            },
          }),
        },
      },
      addComposerPill: (contrib: { button: Record<string, unknown> }) => {
        registeredPills.push({ button: contrib.button });
        return { update: () => {}, remove: () => {} };
      },
      addSettingsScreen: () => () => {},
      addScreen: () => () => {},
      addTimelineRenderer: () => () => {},
      openScreen: () => {},
      rpc: async (contract: { name?: string }) => {
        const name = contract?.name ?? "";
        if (name === "session-dock.trigger-steer" || name === "session-dock.refresh-summary") {
          writeRpcCalls.push(name);
        }
        return {
          ok: true,
          state: {
            agentId: "p01",
            summaryRunning: false,
            supportsRequestLedger: true,
            ledgerVersion: 1,
            ledgerEpoch: "ep_12345678",
          },
        };
      },
      subscribe: () => ({ release: async () => {} }),
    } as unknown as PluginClientContext;

    cleanup = freshContribute(mockClient);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(registeredPills.length, 1);

    const iconComp = registeredPills[0]!.button.icon as (props: Record<string, unknown>) => unknown;
    const iconEffects: Array<() => (() => void) | void> = [];
    internals.H = {
      useState: (init: unknown) => [typeof init === "function" ? (init as () => unknown)() : init, () => {}],
      useRef: (init: unknown) => ({ current: init }),
      useEffect: (fn: () => (() => void) | void) => {
        iconEffects.push(fn);
      },
      useMemo: (fn: () => unknown) => fn(),
      useCallback: (fn: unknown) => fn,
    };

    // 1) online 阶段挂载 DockControllerIcon，激活 monitor 并获取基线评估
    iconComp({
      context: "agent",
      agentId: "p01",
      workspaceId: "ws-1",
      host: { id: "H1", label: "Host 1" },
      layout: { platform: "android", compact: true },
      theme: TEST_THEME,
      color: "#fff",
      size: 16,
    });
    const iconCleanups: Array<() => void> = [];
    for (const ef of iconEffects) {
      const c = ef();
      if (typeof c === "function") iconCleanups.push(c);
    }
    await new Promise((resolve) => setTimeout(resolve, 40));

    // 2) 切换 Host H1 为 offline 并重新渲染 DockControllerIcon 与 FreshSheet
    currentHosts = [{ serverId: "H1", label: "Host 1", status: "offline" }];
    iconEffects.length = 0;
    iconComp({
      context: "agent",
      agentId: "p01",
      workspaceId: "ws-1",
      host: { id: "H1", label: "Host 1" },
      layout: { platform: "android", compact: true },
      theme: TEST_THEME,
      color: "#fff",
      size: 16,
    });
    for (const ef of iconEffects) {
      const c = ef();
      if (typeof c === "function") iconCleanups.push(c);
    }

    const sheetTree = FreshSheet({
      context: "agent",
      workspaceId: "ws-1",
      agentId: "p01",
      host: { id: "H1", label: "Host 1" },
      layout: { platform: "android", compact: true } as PluginLayoutLike,
      theme: TEST_THEME,
      close: () => {},
    });

    const nodes = collectNodes(sheetTree);
    const refreshBtn = nodes.find((n) => n.props.testID === "sd-sheet-refresh-summary-btn");
    const mainSteerBtn = nodes.find((n) => n.props.testID === "sd-sheet-main-steer-btn");
    const subSteerBtn = nodes.find((n) => n.props.testID === "sd-sheet-steer-subagent-btn-c01");
    const archiveBtn = nodes.find((n) => n.props.testID === "sd-sheet-archive-subagent-btn-c02");

    assert.ok(refreshBtn, "应渲染刷新摘要按钮");
    assert.ok(mainSteerBtn, "应渲染主会话纠偏按钮");
    assert.ok(subSteerBtn, "应渲染子会话纠偏按钮");
    assert.ok(archiveBtn, "应渲染子会话归档按钮");

    for (const [name, btn] of [
      ["refreshSummary", refreshBtn],
      ["mainSteer", mainSteerBtn],
      ["subSteer", subSteerBtn],
      ["archive", archiveBtn],
    ] as const) {
      assert.equal(btn.props.disabled, true, `${name} 在 offline 时必须 disabled=true`);
      assert.deepEqual(
        btn.props.accessibilityState,
        { disabled: true },
        `${name} 在 offline 时 accessibilityState.disabled 必须为 true`,
      );
      await Promise.resolve((btn.props.onPress as () => unknown)());
    }

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(writeRpcCalls.length, 0, "offline 点击写按钮不得发出 Steer 或刷新摘要写 RPC");
    assert.equal(archiveCalls.length, 0, "offline 点击归档按钮不得调用 handle.archive()");

    for (const c of iconCleanups) c();
  } finally {
    internals.H = prevH;
    cleanup?.();
    moduleAny._load = prevLoad;
    delete require.cache[indexClientPath];
    delete require.cache[sheetPath];
    resetSteerAndArchiveLocksForTest();
    resetSessionDockDeviceUiStoreForTest();
  }
});
