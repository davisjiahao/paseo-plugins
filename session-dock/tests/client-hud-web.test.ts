import assert from "node:assert/strict";
import test from "node:test";
import type { PluginTheme } from "@getpaseo/plugin";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
// 原因：在 T4 TDD RED 阶段导入 web.ts 单卡片渲染与 HUD 扩展接口；业务背景：闭合 TC-SD001-12 与 TC-SD001-15；影响范围：client/web.ts。
import {
  DOCK_STYLES_CSS,
  findComposerDockSlot,
  isSubagentDockMounted,
  syncSubagentDock,
  unmountSubagentDock,
} from "../client/web";
import type { SessionHudEvaluation } from "../shared/hud-rules";
import type { SessionHudRemoteState } from "../shared/rpc";
import type { SubagentSnapshotLike } from "../shared/subagents";

interface TestEl {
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
  children: TestEl[];
  parentElement: TestEl | null;
  style: {
    display?: string;
    paddingLeft?: string;
    paddingRight?: string;
    maxWidth?: string;
    maxHeight?: string;
    order?: string;
    flexDirection?: string;
    setProperty: (name: string, value: string, priority?: string) => void;
  };
  listeners: Map<string, Array<(event: { stopPropagation(): void; preventDefault(): void }) => void>>;
  readonly firstElementChild: TestEl | null;
  readonly nextElementSibling: TestEl | null;
  readonly previousElementSibling: TestEl | null;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  appendChild(child: TestEl): TestEl;
  insertBefore(newNode: TestEl, ref: TestEl | null): TestEl;
  replaceChildren(...nodes: TestEl[]): void;
  remove(): void;
  querySelector(selector: string): TestEl | null;
  querySelectorAll(selector: string): TestEl[];
  addEventListener(type: string, listener: (event: { stopPropagation(): void; preventDefault(): void }) => void): void;
  click(): void;
  getBoundingClientRect(): { left: number; right: number; width: number };
}

function createTestEl(tagName: string): TestEl {
  const el: TestEl = {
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
      const hits: TestEl[] = [];
      const dockValueMatch = selector.match(/^\[data-paseo-subagent-dock="([^"]+)"\]$/);
      function walk(node: TestEl) {
        for (const child of node.children) {
          const matchesClass =
            selector.startsWith(".") && child.className.split(/\s+/).includes(selector.slice(1));
          const matchesAttr =
            (selector.includes("agent-controls-toolbar") &&
              child.getAttribute("data-testid") === "agent-controls-toolbar") ||
            (selector.includes("composer-track-scroll") &&
              child.getAttribute("data-testid") === "composer-track-scroll") ||
            (selector.includes("parent-agent-callout") &&
              child.getAttribute("data-testid") === "parent-agent-callout") ||
            (selector.includes("textarea") && child.tagName === "textarea") ||
            (dockValueMatch
              ? child.getAttribute("data-paseo-subagent-dock") === dockValueMatch[1]
              : selector.includes("data-paseo-subagent-dock") &&
                child.getAttribute("data-paseo-subagent-dock") !== null) ||
            matchesClass;
          if (matchesAttr) hits.push(child);
          walk(child);
        }
      }
      walk(el);
      return hits;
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
      return { left: 0, right: 600, width: 600 };
    },
  };
  return el;
}

function collectText(el: TestEl | null): string {
  if (!el) return "";
  return [el.textContent ?? "", ...el.children.map((c) => collectText(c))].join(" ").trim();
}

const TEST_THEME: PluginTheme = {
  colors: {
    surface0: "#111",
    surface1: "#222",
    surface2: "#333",
    border: "#444",
    foreground: "#fff",
    foregroundMuted: "#999",
    accent: "#09f",
    accentForeground: "#fff",
    statusSuccess: "#0c6",
    statusWarning: "#fa0",
    statusDanger: "#f44",
  },
};

function withDom(fn: (root: TestEl, anchor: TestEl) => void): void {
  const root = createTestEl("body");
  const head = createTestEl("head");
  root.appendChild(head);

  const surface = createTestEl("div");
  const composerTrack = createTestEl("div");
  const trackScroll = createTestEl("div");
  trackScroll.setAttribute("data-testid", "composer-track-scroll");
  const anchor = createTestEl("div");
  trackScroll.appendChild(anchor);
  composerTrack.appendChild(trackScroll);

  const composerNext = createTestEl("div");
  const textarea = createTestEl("textarea");
  const toolbar = createTestEl("div");
  toolbar.setAttribute("data-testid", "agent-controls-toolbar");
  composerNext.appendChild(textarea);
  composerNext.appendChild(toolbar);

  surface.appendChild(composerTrack);
  surface.appendChild(composerNext);
  root.appendChild(surface);

  const g = globalThis as unknown as {
    document?: unknown;
    window?: unknown;
  };
  const prevDoc = g.document;
  const prevWin = g.window;

  g.document = {
    head,
    createElement: (tag: string) => createTestEl(tag),
    getElementById: (id: string) => {
      const stack = [...root.children];
      while (stack.length > 0) {
        const cur = stack.shift()!;
        if (cur.id === id) return cur;
        stack.push(...cur.children);
      }
      return null;
    },
    querySelector: (selector: string) => root.querySelector(selector),
    querySelectorAll: (selector: string) => root.querySelectorAll(selector),
  };
  g.window = {
    history: { pushState: () => {} },
    dispatchEvent: () => true,
  };

  try {
    fn(root, anchor);
  } finally {
    unmountSubagentDock("web");
    g.document = prevDoc;
    g.window = prevWin;
  }
}

function makeSubagent(id: string, overrides?: Partial<SubagentSnapshotLike>): SubagentSnapshotLike {
  return {
    id,
    workspaceId: "ws-1",
    parentAgentId: "main-1",
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    status: "running",
    createdAt: "2026-11-29T08:50:00.000Z",
    updatedAt: "2026-11-29T08:53:00.000Z",
    ...overrides,
  };
}

function makeEvaluation(): SessionHudEvaluation {
  return {
    liveIssues: [
      {
        kind: "looping",
        severity: "high",
        key: "looping:same:read_foo",
        text: "↻ 原地打转 (same: read×4)",
      },
    ],
    activeHighIssues: [
      {
        kind: "looping",
        severity: "high",
        key: "looping:same:read_foo",
        text: "↻ 原地打转 (same: read×4)",
      },
    ],
    slowTools: [],
    repeatedFails: [],
    stallMs: null,
    stuckText: null,
    testStatus: { command: "npm test", status: "failed", text: "✓✗ npm test 失败 exit 1" },
    todos: [{ id: "t1", text: "修复构建", completed: false, status: "in_progress" }],
    hasIncompleteTodo: true,
    todoDrift: false,
    hasActiveAlert: true,
    efficiencyBits: [],
  };
}

function makeRemoteState(turnId = "turn-1"): SessionHudRemoteState {
  return {
    agentId: "main-1",
    summary: {
      goal: "修复会话卡顿监控",
      progressDone: "完成服务端模块",
      progressCurrent: "集成客户端 HUD",
      blocked: "等待真实端口放行",
      reviewFindings: [{ issue: "缺少空值保护", severity: "medium", fixed: false }],
      runner: "pi",
      model: "magpie/group/normal",
      updatedAt: "2026-11-29T08:53:00.000Z",
    },
    summaryRunning: false,
    autoSteer: {
      turnId,
      count: 1,
      maxPerTurn: 2,
      lastSteerAt: "2026-11-29T08:52:00.000Z",
      lastIssueKey: "looping:same:read_foo",
    },
  };
}

test("TC-SD001-12: 唯一 .sd-card 零叠层、0 子 Agent 无 .sd-list、N/2 徽标隔离与手动 Steer 回调", () => {
  withDom((root, anchor) => {
    const steerInvocations: Array<string | undefined> = [];

    // 原因：场景 1——有 HUD 状态 + 2 个子 Agent，校验唯一 .sd-card 与 .sd-header -> .sd-hud-section -> .sd-list 子节点顺序；业务背景：单卡片零叠层；影响范围：web.ts。
    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "main-1",
      visible: true,
      subagents: [makeSubagent("child-1"), makeSubagent("child-2")],
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: {
        evaluation: makeEvaluation(),
        remoteState: makeRemoteState("turn-1"),
        activeTurnId: "turn-1",
        mainAgentStatus: "running",
      },
      onSteer: (issueKey) => {
        steerInvocations.push(issueKey);
      },
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });

    const cards1 = root.querySelectorAll(".sd-card");
    assert.equal(cards1.length, 1);
    const card1 = cards1[0]!;
    assert.deepEqual(
      card1.children.map((c) => c.className),
      ["sd-header", "sd-hud-section", "sd-list"],
    );
    assert.equal(root.querySelectorAll(".sd-row").length, 2);

    // 原因：验证渲染 ⛔ 阻塞独立行、方案 A ⚖ AI 复核轻徽标与「已自动纠偏 1/2」徽标，且点击 Steer 按钮触发 onSteer 回调；业务背景：CONTRACT-SD001-03/04 与模块 4 方案 A；影响范围：web.ts。
    const hudText = collectText(root.querySelector(".sd-hud-section"));
    assert.ok(hudText.includes("⛔"));
    assert.ok(hudText.includes("等待真实端口放行"));
    assert.ok(hudText.includes("⚖ AI 复核"));
    assert.ok(hudText.includes("缺少空值保护"));

    const headerText = collectText(root.querySelector(".sd-header"));
    assert.ok(headerText.includes("已自动纠偏 1/2"));

    const steerBtn = root.querySelector(".sd-steer-btn");
    assert.ok(steerBtn);
    steerBtn.click();
    assert.equal(steerInvocations.length, 1);
    assert.equal(steerInvocations[0], "looping:same:read_foo");

    // 原因：场景 2——0 子 Agent 且传旧 turnId ("turn-old") 时，仍只有 1 张 .sd-card、无 .sd-list 且不渲染旧回合 1/2 徽标；业务背景：01 REQ-SD001-01 与回合隔离；影响范围：web.ts。
    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "main-1",
      visible: true,
      subagents: [],
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: {
        evaluation: makeEvaluation(),
        remoteState: makeRemoteState("turn-old"),
        activeTurnId: "turn-new",
        mainAgentStatus: "running",
      },
      onSteer: (issueKey) => {
        steerInvocations.push(issueKey);
      },
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });

    assert.equal(root.querySelectorAll(".sd-card").length, 1);
    assert.equal(root.querySelectorAll(".sd-hud-section").length, 1);
    assert.equal(root.querySelectorAll(".sd-list").length, 0);
    assert.equal(collectText(root.querySelector(".sd-header")).includes("已自动纠偏"), false);
  });
});

test("TC-SD001-15: 畸形 Timeline 条目与异常 HUD 触发外层 try-catch 降级且不影响 .sd-list 与后续恢复", () => {
  withDom((root, anchor) => {
    const corruptItem = {
      get type(): "tool_call" {
        throw new Error("corrupt item at /Users/secret/file.ts");
      },
    } as unknown as AgentTimelineItem;

    // 原因：传入会在读取属性时抛错的畸形 Timeline 条目以及 2 个正常子 Agent；业务背景：验证 HUD 异常绝不抛未捕获异常且绝不拖垮下方 .sd-list；影响范围：syncSubagentDock try-catch。
    assert.doesNotThrow(() => {
      syncSubagentDock({
        platform: "web",
        anchorEl: anchor,
        parentAgentId: "main-1",
        visible: true,
        subagents: [makeSubagent("child-1"), makeSubagent("child-2")],
        archivingIds: new Set(),
        theme: TEST_THEME,
        hud: {
          mainAgentStatus: "running",
          timelineItems: [corruptItem],
        },
        onToggleCollapse: () => {},
        onSelectSubagent: () => {},
        onArchiveSubagent: async () => {},
      });
    });

    assert.equal(root.querySelectorAll(".sd-card").length, 1);
    const hudSection = root.querySelector(".sd-hud-section");
    assert.ok(hudSection);
    const degradedText = collectText(hudSection);
    assert.ok(degradedText.includes("状态监控暂不可用"));
    assert.equal(degradedText.includes("Error:"), false);
    assert.equal(degradedText.includes("at "), false);
    assert.equal(root.querySelectorAll(".sd-list").length, 1);
    assert.equal(root.querySelectorAll(".sd-row").length, 2);

    // 原因：恢复正常 HUD 数据后，同一 .sd-card 必须自动恢复正常渲染；业务背景：故障自愈；影响范围：syncSubagentDock。
    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "main-1",
      visible: true,
      subagents: [makeSubagent("child-1"), makeSubagent("child-2")],
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: {
        evaluation: makeEvaluation(),
        remoteState: makeRemoteState("turn-1"),
        activeTurnId: "turn-1",
        mainAgentStatus: "running",
      },
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });

    const recoveredText = collectText(root.querySelector(".sd-hud-section"));
    assert.equal(recoveredText.includes("状态监控暂不可用"), false);
    assert.ok(recoveredText.includes("修复会话卡顿监控"));
  });
});

test("TC-SD001-21: 子 Agent 行内告警徽标、小模型摘要、主 HUD 汇总与行内 Steer 按钮条件", () => {
  withDom((root, anchor) => {
    const childSteers: Array<{ id: string; issueKey?: string }> = [];
    let selectedChildId: string | null = null;

    // 原因：构造 running 有告警（child-run-alert）、idle 有遗留告警（child-idle-alert）、running 无告警（child-clean）三类子 Agent；业务背景：验证行内告警/摘要/汇总与仅运行且有告警显示 Steer 按钮；影响范围：web.ts。
    const childRunAlert = makeSubagent("child-run-alert");
    const childIdleAlert: SubagentSnapshotLike = { ...makeSubagent("child-idle-alert"), status: "idle" };
    const childClean = makeSubagent("child-clean");

    const subEvalAlert = makeEvaluation();
    const subEvalClean: SessionHudEvaluation = {
      liveIssues: [],
      activeHighIssues: [],
      slowTools: [],
      repeatedFails: [],
      stallMs: null,
      stuckText: null,
      testStatus: null,
      todos: [],
      hasIncompleteTodo: false,
      todoDrift: false,
      hasActiveAlert: false,
      efficiencyBits: [],
    };

    const remoteState: SessionHudRemoteState = {
      agentId: "main-1",
      summary: null,
      summaryRunning: false,
      autoSteer: { turnId: null, count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
      subagentSummaries: {
        "child-run-alert": {
          agentId: "child-run-alert",
          summaryRunning: false,
          summary: {
            goal: "排查测试失败",
            progressCurrent: "分析 mock 断言",
            reviewFindings: [],
            runner: "pi",
            model: "magpie/group/normal",
            updatedAt: "2026-11-29T08:53:00.000Z",
          },
        },
        "child-idle-alert": {
          agentId: "child-idle-alert",
          summaryRunning: false,
          summary: {
            blocked: "等待上游接口确认",
            reviewFindings: [],
            runner: "pi",
            model: "magpie/group/normal",
            updatedAt: "2026-11-29T08:53:00.000Z",
          },
        },
      },
    };

    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "main-1",
      visible: true,
      subagents: [childRunAlert, childIdleAlert, childClean],
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: {
        evaluation: subEvalClean,
        remoteState,
        activeTurnId: "main-turn-1",
        mainAgentStatus: "running",
        subagentEvaluations: {
          "child-run-alert": { activeTurnId: "sub-turn-1", evaluation: subEvalAlert },
          "child-idle-alert": { activeTurnId: null, evaluation: subEvalAlert },
          "child-clean": { activeTurnId: "sub-turn-3", evaluation: subEvalClean },
        },
      },
      onSteerSubagent: (sub, issueKey) => {
        childSteers.push({ id: sub.id, issueKey });
      },
      onToggleCollapse: () => {},
      onSelectSubagent: (sub) => {
        selectedChildId = sub.id;
      },
      onArchiveSubagent: async () => {},
    });

    // 原因：校验主卡片 .sd-header 与 .sd-hud-section 正确汇总子 Agent 告警数（2 个子任务共 4 条告警：各含 1 looping + 1 test failed，且含 2 项高危）；业务背景：主卡片统一可见子任务异常汇总；影响范围：header & .sd-hud-section。
    const headerText = collectText(root.querySelector(".sd-header"));
    assert.ok(headerText.includes("2 告警"));
    assert.equal(headerText.includes("已自动纠偏"), false);

    const hudText = collectText(root.querySelector(".sd-hud-section"));
    assert.ok(hudText.includes("子 Agent 告警"));
    assert.ok(hudText.includes("2 个子任务"));

    const rows = root.querySelectorAll(".sd-row");
    assert.equal(rows.length, 3);

    // row 0: running + alert -> 有行内告警徽标 + 摘要 + 行内 Steer 按钮
    const row0 = rows[0]!;
    assert.ok(row0.querySelector(".sd-row-alert-badge"));
    assert.ok(collectText(row0).includes("分析 mock 断言"));
    const row0Steer = row0.querySelector(".sd-row-steer-btn");
    assert.ok(row0Steer);
    assert.equal(row0Steer.disabled, false);
    row0Steer.click();
    assert.deepEqual(childSteers, [{ id: "child-run-alert", issueKey: "looping:same:read_foo" }]);
    assert.equal(selectedChildId, null);

    // row 1: idle + alert -> 有行内告警徽标 + 阻塞摘要，但非运行中绝不显示 Steer 按钮
    const row1 = rows[1]!;
    assert.ok(row1.querySelector(".sd-row-alert-badge"));
    assert.ok(collectText(row1).includes("等待上游接口确认"));
    assert.equal(row1.querySelector(".sd-row-steer-btn"), null);

    // row 2: running + no alert -> 无告警徽标且无 Steer 按钮
    const row2 = rows[2]!;
    assert.equal(row2.querySelector(".sd-row-alert-badge"), null);
    assert.equal(row2.querySelector(".sd-row-steer-btn"), null);
  });
});

test("CR P1-2: 仅 testStatus=failed 且无 liveIssues 时不渲染 Steer 按钮；多告警优先传 activeHighIssues[0].key", () => {
  withDom((root, anchor) => {
    const mainSteers: Array<string | undefined> = [];
    const subSteers: Array<{ id: string; issueKey?: string }> = [];

    const mainTestOnlyFail: SessionHudEvaluation = {
      liveIssues: [],
      activeHighIssues: [],
      slowTools: [],
      repeatedFails: [],
      stallMs: null,
      stuckText: null,
      testStatus: { command: "npm test", status: "failed", text: "✓✗ npm test 失败 exit 1" },
      todos: [],
      hasIncompleteTodo: false,
      todoDrift: false,
      hasActiveAlert: true,
      efficiencyBits: [],
    };

    const childTestOnly = makeSubagent("child-test-only");
    const childMultiIssue = makeSubagent("child-multi-issue");
    const multiEval: SessionHudEvaluation = {
      liveIssues: [
        { kind: "slow_tool", severity: "warning", key: "slow_tool:c1", text: "⏱ shell 25s", tool: "shell" },
        { kind: "looping", severity: "high", key: "looping:same:read_foo", text: "↻ 原地打转 (same: read×4)" },
      ],
      activeHighIssues: [
        { kind: "looping", severity: "high", key: "looping:same:read_foo", text: "↻ 原地打转 (same: read×4)" },
      ],
      slowTools: [{ callId: "c1", name: "shell", elapsedMs: 25_000, text: "⏱ shell 25s" }],
      repeatedFails: [],
      stallMs: null,
      stuckText: null,
      testStatus: null,
      todos: [],
      hasIncompleteTodo: false,
      todoDrift: false,
      hasActiveAlert: true,
      efficiencyBits: [],
    };

    // 原因：场景 1——主会话与子行1仅有 testStatus=failed、子行2同时存在 slow_tool 与 looping；业务背景：验证 P1-2 仅可复核 liveIssues 才渲染 Steer 按钮并优先传递高危 issueKey；影响范围：web.ts。
    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "main-1",
      visible: true,
      subagents: [childTestOnly, childMultiIssue],
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: {
        evaluation: mainTestOnlyFail,
        remoteState: null,
        activeTurnId: "main-turn-1",
        mainAgentStatus: "running",
        subagentEvaluations: {
          "child-test-only": { activeTurnId: "sub-turn-1", evaluation: mainTestOnlyFail },
          "child-multi-issue": { activeTurnId: "sub-turn-2", evaluation: multiEval },
        },
      },
      onSteer: (issueKey) => {
        mainSteers.push(issueKey);
      },
      onSteerSubagent: (sub, issueKey) => {
        subSteers.push({ id: sub.id, issueKey });
      },
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });

    assert.equal(root.querySelector(".sd-steer-btn"), null, "仅 testStatus=failed 时顶栏不得渲染 Steer 按钮");
    const rows = root.querySelectorAll(".sd-row");
    assert.equal(rows.length, 2);
    assert.ok(rows[0]!.querySelector(".sd-row-alert-badge"), "仅 testStatus=failed 仍保留行内告警徽标");
    assert.equal(rows[0]!.querySelector(".sd-row-steer-btn"), null, "仅 testStatus=failed 时子行不得渲染 Steer 按钮");

    const row1Steer = rows[1]!.querySelector(".sd-row-steer-btn");
    assert.ok(row1Steer);
    row1Steer.click();
    assert.deepEqual(subSteers, [{ id: "child-multi-issue", issueKey: "looping:same:read_foo" }]);

    // 原因：场景 2——主会话同时存在 slow_tool 与 looping 时点击顶栏按钮优先传递高危 key；业务背景：主/子优先级一致；影响范围：web.ts。
    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "main-1",
      visible: true,
      subagents: [],
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: {
        evaluation: multiEval,
        remoteState: null,
        activeTurnId: "main-turn-1",
        mainAgentStatus: "running",
      },
      onSteer: (issueKey) => {
        mainSteers.push(issueKey);
      },
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });
    const mainSteerBtn = root.querySelector(".sd-steer-btn");
    assert.ok(mainSteerBtn);
    mainSteerBtn.click();
    assert.deepEqual(mainSteers, ["looping:same:read_foo"]);
  });
});

test("CR P1-2 残留: hud.timelineItems 含旧回合重复失败且当前活跃回合 turn-new 无失败时不渲染 Steer 按钮，跨回合 todo_drift 仍可触发", () => {
  withDom((root, anchor) => {
    const mainSteers: Array<string | undefined> = [];
    const nowIso = new Date().toISOString();

    // 原因：在 TDD RED 阶段验证 web.ts 传入 timelineItems + activeTurnId 时严格使用与服务端一致的活跃回合取证范围；业务背景：CR P1-2 残留收口；影响范围：web.ts。
    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "main-1",
      visible: true,
      subagents: [],
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: {
        activeTurnId: "turn-new",
        mainAgentStatus: "running",
        timelineItems: [
          {
            turnId: "turn-old",
            timestamp: nowIso,
            item: {
              type: "tool_call",
              callId: "old-f1",
              name: "shell",
              status: "failed",
              error: "exit 1",
              detail: { type: "shell", command: "npm test", exitCode: 1 },
            } as AgentTimelineItem,
          },
          {
            turnId: "turn-old",
            timestamp: nowIso,
            item: {
              type: "tool_call",
              callId: "old-f2",
              name: "shell",
              status: "failed",
              error: "exit 1",
              detail: { type: "shell", command: "npm test", exitCode: 1 },
            } as AgentTimelineItem,
          },
          {
            turnId: "turn-new",
            timestamp: nowIso,
            item: {
              type: "tool_call",
              callId: "new-r1",
              name: "read",
              status: "completed",
              error: null,
              detail: { type: "read", filePath: "src/ok.ts" },
            } as AgentTimelineItem,
          },
        ],
      },
      onSteer: (issueKey) => {
        mainSteers.push(issueKey);
      },
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });

    assert.equal(root.querySelector(".sd-steer-btn"), null, "旧回合 repeat_fail 不得在当前干净回合渲染 Steer 按钮");

    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "main-1",
      visible: true,
      subagents: [],
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: {
        activeTurnId: "turn-new",
        mainAgentStatus: "running",
        timelineItems: [
          {
            turnId: "turn-old",
            timestamp: nowIso,
            item: {
              type: "todo",
              items: [{ text: "修复登录鉴权", completed: false, status: "in_progress", activeForm: "修复登录鉴权" }],
            } as AgentTimelineItem,
          },
          {
            turnId: "turn-new",
            timestamp: nowIso,
            item: {
              type: "tool_call",
              callId: "new-css",
              name: "read",
              status: "completed",
              error: null,
              detail: { type: "read", filePath: "/styles/theme.css" },
            } as AgentTimelineItem,
          },
        ],
      },
      onSteer: (issueKey) => {
        mainSteers.push(issueKey);
      },
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });

    const steerBtn = root.querySelector(".sd-steer-btn");
    assert.ok(steerBtn, "跨回合 todo_drift 在新回合仍应渲染 Steer 按钮");
    steerBtn.click();
    assert.deepEqual(mainSteers, ["todo_drift"]);
  });
});

test("顶栏 .sd-main-metrics 在有/无子 Agent 场景准确占位、区分运行/空闲态样式、保留完整 tooltip 且不挤压告警与操作按钮", () => {
  withDom((root, anchor) => {
    const nowMs = Date.parse("2026-12-01T10:18:30.000Z");
    const runningMain: SubagentSnapshotLike = {
      id: "main-1",
      workspaceId: "ws-1",
      provider: "antigravity",
      model: "gemini-4-neon",
      status: "running",
      createdAt: "2026-12-01T10:00:00.000Z",
      activeTurn: { turnId: "turn-live", startedAt: "2026-12-01T10:14:18.000Z" },
      updatedAt: "2026-12-01T10:18:00.000Z",
      lastUsage: {
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 89_000,
      },
    };
    const child1: SubagentSnapshotLike = {
      id: "child-1",
      workspaceId: "ws-1",
      parentAgentId: "main-1",
      provider: "codex",
      model: "gpt-5",
      status: "running",
      createdAt: "2026-12-01T10:15:00.000Z",
      updatedAt: "2026-12-01T10:18:00.000Z",
    };
    const highEval = makeEvaluation();
    const remoteState: SessionHudRemoteState = {
      agentId: "main-1",
      summary: null,
      summaryRunning: false,
      autoSteer: {
        turnId: "turn-live",
        count: 1,
        maxPerTurn: 2,
        lastSteerAt: "2026-12-01T10:17:00.000Z",
        lastIssueKey: "looping:same:read_foo",
      },
      subagentSummaries: {},
    };

    // 原因：验证有子 Agent + 高危告警 + 自动纠偏 + 右侧操作按钮共存时，.sd-main-metrics 严格位于 .sd-count-badge 之后、.sd-alert-badge 与 .sd-autosteer-badge 之前；业务背景：顶栏 DOM 顺序与空间保护；影响范围：client/web.ts。
    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "main-1",
      visible: true,
      subagents: [child1],
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: {
        evaluation: highEval,
        remoteState,
        activeTurnId: "turn-live",
        mainAgentStatus: "running",
        mainAgent: runningMain,
        mainAgentUsage: {
          contextWindowUsedTokens: 82_000,
          inputTokens: 1_800,
          cachedInputTokens: 87_000,
          outputTokens: 164,
        },
        nowMs,
      },
      onSteer: () => {},
      onRefreshSummary: () => {},
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });

    const titleEl = root.querySelector(".sd-header-title");
    assert.ok(titleEl, "应渲染 .sd-header-title");
    assert.deepEqual(
      titleEl.children.map((c) => c.className),
      [
        "sd-header-dot",
        "sd-header-label",
        "sd-count-badge",
        "sd-main-metrics",
        "sd-alert-badge",
        "sd-autosteer-badge",
      ],
    );

    const metricsEl = root.querySelector(".sd-main-metrics");
    const elapsedEl = root.querySelector(".sd-main-elapsed");
    const tokensEl = root.querySelector(".sd-main-tokens");
    assert.ok(metricsEl && elapsedEl && tokensEl);
    assert.equal(elapsedEl.className, "sd-main-elapsed sd-main-elapsed-running");
    assert.equal(elapsedEl.textContent, "本轮 4m12s · 总 18m30s");
    assert.equal(tokensEl.textContent, "ctx 89k · 入 88.8k · 出 164 · 缓存 98%");
    assert.equal(
      metricsEl.title,
      "主会话：本轮 4m12s · 总 18m30s · ctx 89k · 入 88.8k · 出 164 · 缓存 98%",
    );
    // 原因：验证内层 .sd-main-elapsed 与 .sd-main-tokens 不再设置局部 title，避免遮蔽父容器 .sd-main-metrics 的完整合并 tooltip；业务背景：修复 CR P2 窄宽 tooltip 继承；影响范围：client/web.ts。
    assert.equal(elapsedEl.title ?? "", "");
    assert.equal(tokensEl.title ?? "", "");

    // 确认高危告警与右侧按钮完好存在
    assert.equal(root.querySelector(".sd-alert-badge")?.textContent, "1 告警");
    assert.equal(root.querySelector(".sd-autosteer-badge")?.textContent, "已自动纠偏 1/2");
    assert.ok(root.querySelector(".sd-steer-btn"));
    assert.ok(root.querySelector(".sd-refresh-btn"));
    assert.ok(root.querySelector(".sd-collapse-btn"));

    // 原因：验证 0 子 Agent + 空闲态时 .sd-main-metrics 紧贴 .sd-header-label 之后、使用柔和中性样式 .sd-main-elapsed-idle 并保留冻结末轮耗时，且无 I/O 明细时回退 ctx；业务背景：空闲态保留展示与 0 子 Agent 布局；影响范围：client/web.ts。
    const idleMain: SubagentSnapshotLike = {
      id: "main-1",
      workspaceId: "ws-1",
      provider: "codex",
      status: "idle",
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:25:00.000Z",
      lastUsage: { contextWindowUsedTokens: 82_400 },
    };
    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "main-1",
      visible: true,
      subagents: [],
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: {
        mainAgentStatus: "idle",
        mainAgent: idleMain,
        mainAgentTurnTiming: {
          turnId: "turn-live",
          startedAtMs: Date.parse("2026-12-01T10:14:18.000Z"),
          endedAtMs: Date.parse("2026-12-01T10:18:30.000Z"),
          lastUserMessageAtMs: Date.parse("2026-12-01T10:14:00.000Z"),
          active: false,
        },
        nowMs: Date.parse("2026-12-01T10:30:00.000Z"),
      },
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });

    const idleTitleEl = root.querySelector(".sd-header-title");
    assert.ok(idleTitleEl);
    assert.deepEqual(
      idleTitleEl.children.map((c) => c.className),
      ["sd-header-dot", "sd-header-label", "sd-main-metrics"],
    );
    const idleElapsedEl = root.querySelector(".sd-main-elapsed");
    const idleTokensEl = root.querySelector(".sd-main-tokens");
    assert.equal(idleElapsedEl?.className, "sd-main-elapsed sd-main-elapsed-idle");
    assert.equal(idleElapsedEl?.textContent, "本轮 4m12s · 总 25m");
    assert.equal(idleTokensEl?.textContent, "ctx 82.4k");

    // 原因：验证无 Token 用量时仅隐藏 .sd-main-tokens，完全无指标数据时隐藏 .sd-main-metrics 且不破坏原有结构；业务背景：空态优雅隐藏；影响范围：client/web.ts。
    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "main-1",
      visible: true,
      subagents: [],
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: {
        mainAgentStatus: "idle",
        mainAgent: {
          id: "main-1",
          provider: "codex",
          status: "idle",
          createdAt: "2026-12-01T10:00:00.000Z",
          updatedAt: "2026-12-01T10:05:00.000Z",
          lastUsage: null,
        },
      },
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });
    assert.ok(root.querySelector(".sd-main-metrics"));
    assert.ok(root.querySelector(".sd-main-elapsed"));
    assert.equal(root.querySelector(".sd-main-tokens"), null);

    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "main-1",
      visible: true,
      subagents: [],
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: {
        mainAgentStatus: "idle",
        mainAgent: {
          id: "main-1",
          provider: "codex",
          status: "idle",
          updatedAt: "invalid-iso",
          lastUsage: null,
        },
      },
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });
    assert.equal(root.querySelector(".sd-main-metrics"), null);
    assert.deepEqual(
      root.querySelector(".sd-header-title")?.children.map((c) => c.className),
      ["sd-header-dot", "sd-header-label"],
    );

    // 原因：校验样式表保护固定徽标/按钮 flex-shrink: 0 且主指标在窄宽时可省略；业务背景：桌面空间保护与主题变量兼容；影响范围：DOCK_STYLES_CSS。
    assert.ok(DOCK_STYLES_CSS.includes(".sd-main-metrics"));
    assert.ok(DOCK_STYLES_CSS.includes(".sd-main-elapsed-running"));
    assert.ok(DOCK_STYLES_CSS.includes(".sd-main-elapsed-idle"));
    assert.ok(DOCK_STYLES_CSS.includes(".sd-main-tokens"));
  });
});

// 原因：覆盖模块 1.1/1.4 槽位降级查找、多帧重试、动态指标原地更新不销毁按钮且保留 scrollTop；业务背景：彻底修复按钮偶发点击无反应与定时刷新吞 click；影响范围：tests/client-hud-web.test.ts。
test("模块1：findComposerDockSlot 锚点连接后多帧重试及动态指标局部更新复用按钮并保留 scrollTop", () => {
  // 1) 孤立锚点不能证明窗格归属，连接到消息区后才可定位同窗格 composer。
  const origDoc = (globalThis as Record<string, unknown>).document;
  const origWin = (globalThis as Record<string, unknown>).window;
  try {
    const docRoot = createTestEl("div");
    const body = createTestEl("body");
    const pane = createTestEl("div");
    const composerBox = createTestEl("div");
    const toolbar = createTestEl("div");
    toolbar.setAttribute("data-testid", "agent-controls-toolbar");
    const textarea = createTestEl("textarea");
    composerBox.appendChild(toolbar);
    composerBox.appendChild(textarea);
    pane.appendChild(composerBox);
    body.appendChild(pane);
    docRoot.appendChild(body);
    const messages = createTestEl("div");
    const delayedAnchor = createTestEl("div");
    messages.appendChild(delayedAnchor);
    pane.insertBefore(messages, composerBox);

    const queuedFrames: Array<() => void> = [];
    (globalThis as Record<string, unknown>).document = {
      head: createTestEl("head"),
      body,
      documentElement: docRoot,
      createElement: (tag: string) => createTestEl(tag),
      getElementById: (id: string) => docRoot.querySelector(`#${id}`),
      querySelector: (sel: string) => docRoot.querySelector(sel),
      querySelectorAll: (sel: string) => docRoot.querySelectorAll(sel),
    };
    (globalThis as Record<string, unknown>).window = {
      history: { pushState: () => {} },
      dispatchEvent: () => true,
      requestAnimationFrame: (cb: () => void) => {
        queuedFrames.push(cb);
        return queuedFrames.length;
      },
      cancelAnimationFrame: () => {},
      getComputedStyle: () => ({}),
    };

    const initialSlot = findComposerDockSlot(delayedAnchor);
    assert.equal(initialSlot?.surface, pane);
    assert.equal(initialSlot?.next, composerBox);

    // 2) 整个窗格暂未连接时仍多帧重试，同一锚点随窗格重连后成功挂载。
    pane.remove();
    assert.equal(findComposerDockSlot(delayedAnchor, "main-retry"), null);
    let collapseClicks = 0;
    syncSubagentDock({
      platform: "web",
      anchorEl: delayedAnchor,
      parentAgentId: "main-retry",
      visible: true,
      subagents: [makeSubagent("c1")],
      archivingIds: new Set(),
      theme: TEST_THEME,
      onToggleCollapse: () => {
        collapseClicks += 1;
      },
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });
    assert.equal(isSubagentDockMounted("main-retry"), false);
    assert.equal(queuedFrames.length, 1);

    // 第 1 帧仍未就绪，应继续排队第 2 帧
    queuedFrames.shift()!();
    assert.equal(isSubagentDockMounted("main-retry"), false);
    assert.equal(queuedFrames.length, 1);

    // 第 2 帧前挂载 composer DOM，触发后成功挂载
    body.appendChild(pane);
    queuedFrames.shift()!();
    assert.equal(isSubagentDockMounted("main-retry"), true);

    unmountSubagentDock("web", "main-retry");
    assert.equal(isSubagentDockMounted("main-retry"), false);
  } finally {
    (globalThis as Record<string, unknown>).document = origDoc;
    (globalThis as Record<string, unknown>).window = origWin;
  }

  // 3) 动态耗时/Token 刷新时原地更新文本节点，不销毁按钮实例且保留 .sd-list scrollTop
  withDom((root, anchor) => {
    let toggleCalls = 0;
    const baseSub = makeSubagent("child-1", {
      status: "running",
      createdAt: "2026-11-29T08:50:00.000Z",
      updatedAt: "2026-11-29T08:53:00.000Z",
      lastUsage: { contextWindowUsedTokens: 10_000 },
    });
    const baseMain: SubagentSnapshotLike = {
      id: "main-1",
      provider: "antigravity",
      model: "gemini-4-neon",
      status: "running",
      createdAt: "2026-11-29T08:00:00.000Z",
      updatedAt: "2026-11-29T08:53:00.000Z",
      lastUsage: { contextWindowUsedTokens: 20_000 },
    };

    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "main-1",
      visible: true,
      subagents: [baseSub],
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: {
        mainAgentStatus: "running",
        mainAgent: baseMain,
        nowMs: Date.parse("2026-11-29T08:53:10.000Z"),
      },
      onRefreshSummary: () => {},
      onToggleCollapse: () => {
        toggleCalls += 1;
      },
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });

    const cardBefore = root.querySelector(".sd-card");
    const collapseBtnBefore = root.querySelector(".sd-collapse-btn");
    const listBefore = root.querySelector(".sd-list");
    assert.ok(cardBefore && collapseBtnBefore && listBefore);
    listBefore.scrollTop = 96;

    // 1 秒后仅耗时与 Token 数值变化，结构未变
    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "main-1",
      visible: true,
      subagents: [{ ...baseSub, lastUsage: { contextWindowUsedTokens: 12_500 } }],
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: {
        mainAgentStatus: "running",
        mainAgent: { ...baseMain, lastUsage: { contextWindowUsedTokens: 25_000 } },
        nowMs: Date.parse("2026-11-29T08:53:11.000Z"),
      },
      onRefreshSummary: () => {},
      onToggleCollapse: () => {
        toggleCalls += 10;
      },
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });

    assert.equal(root.querySelector(".sd-card"), cardBefore, "仅动态指标变化时不得重建 .sd-card");
    assert.equal(root.querySelector(".sd-collapse-btn"), collapseBtnBefore, "不得销毁重建收起按钮");
    assert.equal(root.querySelector(".sd-list")?.scrollTop, 96, "不得重置 scrollTop");
    assert.ok(collectText(root.querySelector(".sd-status")).includes("3m11s"));
    assert.ok(collectText(root.querySelector(".sd-tokens")).includes("12.5k"));

    // 复用的按钮仍应调用最新回调
    collapseBtnBefore.click();
    assert.equal(toggleCalls, 10);

    // 当结构发生变化触发重绘时，仍应保留 .sd-list 的 scrollTop
    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "main-1",
      visible: true,
      subagents: [baseSub, makeSubagent("child-2")],
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: {
        mainAgentStatus: "running",
        mainAgent: baseMain,
        nowMs: Date.parse("2026-11-29T08:53:12.000Z"),
      },
      onRefreshSummary: () => {},
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });
    assert.equal(root.querySelector(".sd-list")?.scrollTop, 96, "结构重绘前后必须恢复 .sd-list scrollTop");
  });
});

// 原因：精确提取目标 CSS 选择器规则块与媒体查询块，防止全表 includes 在目标样式失效时误报通过；业务背景：闭合 CR P2-12；影响范围：tests/client-hud-web.test.ts。
function extractCssRuleBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, "m");
  const match = css.match(re);
  return match?.[1] ?? "";
}

function extractMediaBlock(css: string, mediaQuery: string): string {
  const startIdx = css.indexOf(mediaQuery);
  if (startIdx < 0) return "";
  const openBrace = css.indexOf("{", startIdx);
  if (openBrace < 0) return "";
  let depth = 0;
  for (let i = openBrace; i < css.length; i += 1) {
    const ch = css[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return css.slice(openBrace + 1, i);
      }
    }
  }
  return "";
}

// 原因：覆盖模块 4 方案 A 样式与交互（精确选择器块断言 flex-shrink:0 / margin-left:auto / 无 smooth / 430px 阻塞条 2 行截断、>3 滑动提示栏/<=3 无、精简模型名+完整 title、内联摘要中、主阻塞条展开/收起跨刷新记忆与假阻塞过滤）；业务背景：模块 4 验收门禁与闭合 CR P2-7/P2-8/P2-12 & QA R1 5B；影响范围：tests/client-hud-web.test.ts。
test("模块4：方案 A 样式、3 条可视滑动、微调 1/2、内联摘要中、阻塞条展开记忆与假阻塞过滤", () => {
  const rowRule = extractCssRuleBlock(DOCK_STYLES_CSS, `[data-paseo-subagent-dock] .sd-row`);
  assert.ok(rowRule.includes("flex-shrink: 0;"), ".sd-row 规则块内必须含 flex-shrink: 0 杜绝重叠");

  const statusRule = extractCssRuleBlock(DOCK_STYLES_CSS, `[data-paseo-subagent-dock] .sd-status`);
  assert.ok(statusRule.includes("margin-left: auto;"), ".sd-status 规则块内需保持 margin-left: auto 右对齐");

  const listRule = extractCssRuleBlock(DOCK_STYLES_CSS, `[data-paseo-subagent-dock] .sd-list`);
  assert.equal(listRule.includes("scroll-behavior: smooth"), false, ".sd-list 不得使用 smooth 避免恢复 scrollTop 回弹");

  const mobileMedia = extractMediaBlock(DOCK_STYLES_CSS, "@media (max-width: 430px)");
  assert.ok(mobileMedia.length > 0, "必须包含 @media (max-width: 430px) 媒体查询");
  const mobileBlockedCollapsedRule = extractCssRuleBlock(
    mobileMedia,
    `[data-paseo-subagent-dock] .sd-hud-blocked-text`,
  );
  assert.ok(
    mobileBlockedCollapsedRule.includes("display: -webkit-box;"),
    "<=430px 折叠态阻塞条必须保持 -webkit-box",
  );
  assert.ok(
    mobileBlockedCollapsedRule.includes("-webkit-line-clamp: 2;"),
    "<=430px 折叠态阻塞条必须保留 2 行截断",
  );
  assert.ok(
    mobileBlockedCollapsedRule.includes("overflow: hidden;"),
    "<=430px 折叠态阻塞条必须保持 overflow: hidden",
  );
  const mobileBlockedExpandedRule = extractCssRuleBlock(
    mobileMedia,
    `[data-paseo-subagent-dock] .sd-hud-blocked-text.is-expanded`,
  );
  assert.ok(
    mobileBlockedExpandedRule.includes("-webkit-line-clamp: unset;"),
    "<=430px 仅 .is-expanded 展开态解除 2 行截断",
  );

  assert.ok(DOCK_STYLES_CSS.includes(".sd-scroll-footer"));
  assert.ok(DOCK_STYLES_CSS.includes(".sd-hud-tag-goal"));
  assert.ok(DOCK_STYLES_CSS.includes(".sd-summarizing-tag"));

  withDom((root, anchor) => {
    const longBlocked = "等待用户正式批准 Gate 1 v0.4 基线（未提前翻为 Approved）；执行证据尚未产生，请确认是否放行后续阶段";
    const children = [
      makeSubagent("c1", { provider: "antigravity", model: "antigravity/gemini-4-hydrogen", status: "running" }),
      makeSubagent("c2", { provider: "codex", model: "gpt-5.3", status: "running" }),
      makeSubagent("c3", { provider: "claude", model: "claude/claude-sonnet-4", status: "idle" }),
    ];

    // 1) <=3 条不渲染底部滑动提示栏；校验状态胶囊右对齐顺序、精简模型名+完整 title、内联「· 摘要中」与阻塞条展开态记忆
    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "main-a",
      visible: true,
      subagents: children,
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: {
        mainAgentStatus: "running",
        remoteState: {
          agentId: "main-a",
          summaryRunning: false,
          autoSteer: { turnId: null, count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
          summary: {
            goal: "推进 session-dock 方案 A 落地",
            progressCurrent: "已完成方案 A 样式调整",
            blocked: longBlocked,
            reviewFindings: [{ issue: "补齐单测", severity: "low", fixed: false }],
            runner: "pi",
            model: "grok",
            updatedAt: "2026-11-29T08:53:00.000Z",
          },
          subagentSummaries: {
            c1: { agentId: "c1", summary: null, summaryRunning: true },
            c2: {
              agentId: "c2",
              summaryRunning: false,
              summary: {
                blocked: "未观察到明确阻塞；但 PRD 编辑尚未完成，工具仍在运行中",
                reviewFindings: [],
                runner: "pi",
                model: "grok",
                updatedAt: "2026-11-29T08:53:00.000Z",
              },
            },
          },
        },
      },
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });

    assert.equal(root.querySelector(".sd-scroll-footer"), null, "<=3 条不得渲染底部滑动提示栏");

    const rows3 = root.querySelectorAll(".sd-row");
    assert.equal(rows3.length, 3);
    // 微调 1：状态胶囊位于标题后（最右侧）
    const topChildren = rows3[0]!.querySelector(".sd-row-top")!.children.map((c) => c.className);
    assert.ok(topChildren[1] === "sd-title");
    assert.ok(topChildren[topChildren.length - 1]!.startsWith("sd-status"));

    // 微调 2：模型名省略 provider 前缀，但 title 保留完整 provider/model
    const model0 = rows3[0]!.querySelector(".sd-model")!;
    assert.equal(model0.textContent, "gemini-4-hydrogen");
    assert.equal(model0.title, "antigravity/gemini-4-hydrogen");

    // 摘要中内联进 .sd-meta，不占第 3 行
    assert.equal(
      rows3[0]!.querySelector(".sd-meta")?.querySelector(".sd-summarizing-tag")?.textContent,
      "· 摘要中",
    );
    assert.equal(rows3[0]!.querySelector(".sd-row-summary"), null);

    // 缓存旧摘要中的假阻塞在 Web 渲染层被过滤，不渲染假红字第 3 行
    assert.equal(rows3[1]!.querySelector(".sd-row-summary"), null);

    // 主阻塞条可点击展开/收起，且跨刷新保持展开态
    const toggleBtn = root.querySelector(".sd-hud-blocked-toggle");
    assert.ok(toggleBtn);
    assert.equal(toggleBtn.textContent, "展开");
    toggleBtn.click();
    assert.equal(toggleBtn.textContent, "收起");
    assert.ok(root.querySelector(".sd-hud-blocked-text")?.className.includes("is-expanded"));

    // 2) >3 条（4 条）触发结构重绘：渲染底部滑动提示栏且保留主阻塞条展开态
    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "main-a",
      visible: true,
      subagents: [...children, makeSubagent("c4", { provider: "codex", model: "codex/gpt-5", status: "idle" })],
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: {
        mainAgentStatus: "running",
        remoteState: {
          agentId: "main-a",
          summaryRunning: false,
          autoSteer: { turnId: null, count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
          summary: {
            goal: "推进 session-dock 方案 A 落地",
            progressCurrent: "已完成方案 A 样式调整",
            blocked: longBlocked,
            reviewFindings: [],
            runner: "pi",
            model: "grok",
            updatedAt: "2026-11-29T08:53:00.000Z",
          },
        },
      },
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });

    const scrollFooter = root.querySelector(".sd-scroll-footer");
    assert.ok(scrollFooter, ">3 条必须渲染底部滑动提示栏");
    assert.ok(scrollFooter.textContent?.includes("已展示前 3 条"));
    assert.ok(scrollFooter.textContent?.includes("其余 1 条"));
    assert.equal(root.querySelector(".sd-hud-blocked-toggle")?.textContent, "收起", "跨刷新应保持主阻塞条展开态");
  });
});

// 原因：补充 CR P1-1 双窗格分屏防错挂单测（窗格 A 就绪、窗格 B toolbar 延迟挂载时，B 绝不挂到 A 或公共祖先，待 B 就绪后再挂到 B，且 isSubagentDockMounted 不误认断连节点）；业务背景：闭合 CR P1-1；影响范围：tests/client-hud-web.test.ts。
test("CR P1-1: 分屏下窗格 A 就绪、窗格 B 延迟挂载时 B 绝不错挂到 A，待 B 就绪后精准挂到 B", () => {
  const g = globalThis as Record<string, unknown>;
  const origDoc = g.document;
  const origWin = g.window;
  try {
    const docRoot = createTestEl("html");
    const head = createTestEl("head");
    const body = createTestEl("body");
    const splitRoot = createTestEl("div");
    body.appendChild(splitRoot);
    docRoot.appendChild(head);
    docRoot.appendChild(body);

    const buildPaneShell = (withComposer: boolean) => {
      const paneContainer = createTestEl("div");
      const surface = createTestEl("div");
      const messages = createTestEl("div");
      const trackScroll = createTestEl("div");
      trackScroll.setAttribute("data-testid", "composer-track-scroll");
      const anchor = createTestEl("div");
      trackScroll.appendChild(anchor);
      messages.appendChild(trackScroll);
      surface.appendChild(messages);

      const composer = createTestEl("div");
      const toolbar = createTestEl("div");
      toolbar.setAttribute("data-testid", "agent-controls-toolbar");
      const textarea = createTestEl("textarea");
      composer.appendChild(toolbar);
      composer.appendChild(textarea);
      if (withComposer) {
        surface.appendChild(composer);
      }

      paneContainer.appendChild(surface);
      return { paneContainer, surface, messages, anchor, composer };
    };

    const paneB = buildPaneShell(false);
    const paneA = buildPaneShell(true);
    // 故意把未就绪的 paneB 放在 paneA 之前，验证既不会通过 nextNonDockSibling 抓到 paneA，也不会通过全局 querySelector 抓到 paneA
    splitRoot.appendChild(paneB.paneContainer);
    splitRoot.appendChild(paneA.paneContainer);

    g.document = {
      head,
      body,
      documentElement: docRoot,
      createElement: (tag: string) => createTestEl(tag),
      getElementById: (id: string) => docRoot.querySelector(`#${id}`),
      querySelector: (sel: string) => docRoot.querySelector(sel),
      querySelectorAll: (sel: string) => docRoot.querySelectorAll(sel),
    };
    g.window = {
      history: { pushState: () => {} },
      dispatchEvent: () => true,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      getComputedStyle: () => ({}),
    };

    const baseOpts = {
      platform: "web" as const,
      visible: true,
      archivingIds: new Set<string>(),
      theme: TEST_THEME,
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    };

    // 先挂载已就绪的窗格 A
    syncSubagentDock({
      ...baseOpts,
      anchorEl: paneA.anchor,
      parentAgentId: "parent-a",
      subagents: [makeSubagent("child-a")],
    });
    assert.equal(isSubagentDockMounted("parent-a"), true);

    // 窗格 B 尚未挂载 composer：findComposerDockSlot 必须返回 null，绝不错挂到 A 或 splitRoot
    assert.equal(findComposerDockSlot(paneB.anchor, "parent-b"), null);
    syncSubagentDock({
      ...baseOpts,
      anchorEl: paneB.anchor,
      parentAgentId: "parent-b",
      subagents: [makeSubagent("child-b")],
    });
    assert.equal(isSubagentDockMounted("parent-b"), false);
    assert.equal(paneA.surface.querySelector('[data-paseo-subagent-dock="parent-b"]'), null);
    assert.equal(
      splitRoot.children.some((c) => c.getAttribute("data-paseo-subagent-dock") === "parent-b"),
      false,
    );

    // 当窗格 B 的 composer 延迟出现后，B 精准挂载到 paneB.surface
    paneB.surface.appendChild(paneB.composer);
    const slotB = findComposerDockSlot(paneB.anchor, "parent-b");
    assert.ok(slotB);
    assert.equal(slotB.surface, paneB.surface);
    assert.equal(slotB.next, paneB.composer);

    syncSubagentDock({
      ...baseOpts,
      anchorEl: paneB.anchor,
      parentAgentId: "parent-b",
      subagents: [makeSubagent("child-b")],
    });
    assert.equal(isSubagentDockMounted("parent-b"), true);
    assert.ok(paneB.surface.querySelector('[data-paseo-subagent-dock="parent-b"]'));
    assert.equal(paneA.surface.querySelector('[data-paseo-subagent-dock="parent-b"]'), null);

    // 断连或失去 composer 兄弟后，isSubagentDockMounted 必须返回 false
    paneB.composer.remove();
    assert.equal(isSubagentDockMounted("parent-b"), false);
  } finally {
    unmountSubagentDock("web");
    g.document = origDoc;
    g.window = origWin;
  }
});

// 原因：补充 CR P1-2 单测，验证前 6 帧 rAF 重试不反复重建或关闭 2.5s MutationObserver，跨过第 6 帧后插入 toolbar 仍自动挂载，卸载后再插入无副作用；业务背景：闭合 CR P1-2；影响范围：tests/client-hud-web.test.ts。
test("CR P1-2: 跨过第 6 帧后 2.5s MutationObserver 仍存活并自动挂载，卸载后再插入无副作用", () => {
  const g = globalThis as Record<string, unknown>;
  const origDoc = g.document;
  const origWin = g.window;
  const origMO = g.MutationObserver;
  try {
    const docRoot = createTestEl("html");
    const head = createTestEl("head");
    const body = createTestEl("body");
    const surface = createTestEl("div");
    const messages = createTestEl("div");
    const anchor = createTestEl("div");
    messages.appendChild(anchor);
    surface.appendChild(messages);
    body.appendChild(surface);
    docRoot.appendChild(head);
    docRoot.appendChild(body);

    const queuedFrames: Array<() => void> = [];
    const scheduledTimers = new Map<number, { fn: () => void; ms: number; cleared: boolean }>();
    let nextTimerId = 1;
    const observers: Array<{ callback: () => void; disconnected: boolean }> = [];

    class FakeMutationObserver {
      private entry: { callback: () => void; disconnected: boolean };
      constructor(callback: () => void) {
        this.entry = { callback, disconnected: false };
        observers.push(this.entry);
      }
      observe() {}
      disconnect() {
        this.entry.disconnected = true;
      }
    }

    g.MutationObserver = FakeMutationObserver;
    g.document = {
      head,
      body,
      documentElement: docRoot,
      createElement: (tag: string) => createTestEl(tag),
      getElementById: (id: string) => docRoot.querySelector(`#${id}`),
      querySelector: (sel: string) => docRoot.querySelector(sel),
      querySelectorAll: (sel: string) => docRoot.querySelectorAll(sel),
    };
    g.window = {
      history: { pushState: () => {} },
      dispatchEvent: () => true,
      requestAnimationFrame: (cb: () => void) => {
        queuedFrames.push(cb);
        return queuedFrames.length;
      },
      cancelAnimationFrame: () => {},
      setTimeout: (fn: () => void, ms: number) => {
        const id = nextTimerId++;
        scheduledTimers.set(id, { fn, ms, cleared: false });
        return id;
      },
      clearTimeout: (id: number) => {
        const rec = scheduledTimers.get(id);
        if (rec) rec.cleared = true;
      },
      getComputedStyle: () => ({}),
    };

    const opts = {
      platform: "web" as const,
      anchorEl: anchor,
      parentAgentId: "parent-late-mo",
      visible: true,
      subagents: [makeSubagent("c1")],
      archivingIds: new Set<string>(),
      theme: TEST_THEME,
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    };

    syncSubagentDock(opts);
    assert.equal(observers.length, 1, "仅创建单个 MutationObserver");
    const deadlineTimer = Array.from(scheduledTimers.values()).find((t) => t.ms === 2500);
    assert.ok(deadlineTimer && !deadlineTimer.cleared, "必须注册独立的 2.5s 截止定时器");

    // 跑完全部 6 帧 rAF 重试
    for (let frame = 0; frame < 6; frame += 1) {
      const fn = queuedFrames.shift();
      assert.ok(fn, `第 ${frame + 1} 帧应存在`);
      fn();
    }
    assert.equal(queuedFrames.length, 0, "第 6 帧预算耗尽后不再继续排 rAF");
    assert.equal(observers.length, 1, "前 6 帧重试不得反复重建 MutationObserver");
    assert.equal(observers[0]!.disconnected, false, "第 6 帧耗尽后仍须保留 2.5s MutationObserver");
    assert.equal(isSubagentDockMounted("parent-late-mo"), false);

    // 跨过第 6 帧后（模拟 300ms）再插入 composer toolbar，触发 observer 回调自动挂载成功
    const composer = createTestEl("div");
    const toolbar = createTestEl("div");
    toolbar.setAttribute("data-testid", "agent-controls-toolbar");
    const textarea = createTestEl("textarea");
    composer.appendChild(toolbar);
    composer.appendChild(textarea);
    surface.appendChild(composer);

    observers[0]!.callback();
    assert.equal(isSubagentDockMounted("parent-late-mo"), true, "跨过第 6 帧后插入控件仍须自动挂载");
    assert.equal(observers[0]!.disconnected, true, "挂载成功后应断开 MutationObserver");
    assert.equal(deadlineTimer.cleared, true, "挂载成功后应清理 2.5s 截止定时器");

    // 场景 2：卸载后再插入 composer 无任何副作用
    composer.remove();
    unmountSubagentDock("web", "parent-late-mo");
    syncSubagentDock({ ...opts, parentAgentId: "parent-unmounted" });
    assert.equal(observers.length, 2);
    unmountSubagentDock("web", "parent-unmounted");
    assert.equal(observers[1]!.disconnected, true, "卸载后必须立即断开 MutationObserver");

    surface.appendChild(composer);
    observers[1]!.callback();
    assert.equal(isSubagentDockMounted("parent-unmounted"), false, "卸载后 DOM 变更不得产生任何挂载副作用");

    unmountSubagentDock("web");
  } finally {
    g.document = origDoc;
    g.window = origWin;
    g.MutationObserver = origMO;
  }
});

// 原因：补充 CR P1-4 前端缓存展示路径、P1-6 前端 DOM 凭据零泄漏、P2-6 第 4+ 条 AI 复核 tooltip 同步更新、P2-10 阻塞条有界清理与 P2-11 快捷路径容器替换重绑 ResizeObserver 单测；业务背景：全量闭合 CR R1 剩余项；影响范围：tests/client-hud-web.test.ts。
test("CR P1-4/P1-6/P2-6/P2-10/P2-11: 混合阻塞展示、DOM 凭据零泄漏、第 4+ 条复核 tooltip、有界阻塞记忆与快捷路径容器替换重绑 ResizeObserver", () => {
  const g = globalThis as Record<string, unknown>;
  const origRO = g.ResizeObserver;
  const roInstances: Array<{ targets: unknown[]; callback: () => void; disconnected: boolean }> = [];
  class FakeResizeObserver {
    private entry: { targets: unknown[]; callback: () => void; disconnected: boolean };
    constructor(callback: () => void) {
      this.entry = { targets: [], callback, disconnected: false };
      roInstances.push(this.entry);
    }
    observe(target: unknown) {
      this.entry.targets.push(target);
    }
    disconnect() {
      this.entry.disconnected = true;
    }
  }
  g.ResizeObserver = FakeResizeObserver;

  try {
    withDom((root, anchor) => {
      // P1-4 前端缓存展示路径 + P1-6 前端 DOM 文本/title 凭据零泄漏 + P2-6 第 4+ 条 AI 复核 tooltip
      const secretShellItem: AgentTimelineItem = {
        type: "tool_call",
        callId: "sec-dom-1",
        name: "shell",
        status: "completed",
        detail: {
          type: "shell",
          command:
            'npm test -- --password="domSecA;domSecB" --token domTokSecret99 -p domPwd88 tests/auth.test.ts',
        },
        error: null,
      };
      const baseFindings = [
        { issue: "复核项1", severity: "low" as const, fixed: false },
        { issue: "复核项2", severity: "low" as const, fixed: false },
        { issue: "复核项3", severity: "low" as const, fixed: false },
        { issue: "第4条旧结论", severity: "medium" as const, fixed: false },
      ];

      const makeRemote = (fourthIssue: string): SessionHudRemoteState => ({
        agentId: "main-polish",
        summaryRunning: false,
        autoSteer: { turnId: null, count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
        summary: {
          goal: "验证 CR R1 修复",
          progressCurrent: "同步校验",
          blocked: "暂无阻塞，但部署因权限不足失败，等待用户批准",
          reviewFindings: [...baseFindings.slice(0, 3), { issue: fourthIssue, severity: "medium", fixed: false }],
          runner: "pi",
          model: "grok",
          updatedAt: "2026-12-01T10:00:00.000Z",
        },
      });

      const baseSyncOpts = {
        platform: "web" as const,
        anchorEl: anchor,
        parentAgentId: "main-polish",
        visible: true,
        subagents: [makeSubagent("c1")],
        archivingIds: new Set<string>(),
        theme: TEST_THEME,
        hud: {
          mainAgentStatus: "running" as const,
          timelineItems: [secretShellItem],
          remoteState: makeRemote("第4条旧结论"),
        },
        onToggleCollapse: () => {},
        onSelectSubagent: () => {},
        onArchiveSubagent: async () => {},
      };

      syncSubagentDock(baseSyncOpts);

      // P1-4 前端阻塞条展示真实阻塞
      const blockedText = root.querySelector(".sd-hud-blocked-text")?.textContent ?? "";
      assert.ok(blockedText.includes("部署因权限不足失败，等待用户批准"));

      // P1-6 前端 DOM 文本与 title 绝不含任何合成凭据片段
      const hudLine = root.querySelector(".sd-hud-line");
      assert.ok(hudLine);
      const hudLineText = `${hudLine.textContent ?? ""} ${hudLine.title ?? ""}`;
      for (const secretFrag of ["domSecA", "domSecB", "domTokSecret99", "domPwd88"]) {
        assert.equal(hudLineText.includes(secretFrag), false, `前端 DOM 不得泄漏 ${secretFrag}`);
      }

      // P2-6 仅第 4 条复核结论变化时，tooltip 同步刷新为新结论
      const findingsBefore = root.querySelector(".sd-hud-findings");
      assert.ok(findingsBefore?.title?.includes("第4条旧结论"));

      syncSubagentDock({
        ...baseSyncOpts,
        hud: {
          ...baseSyncOpts.hud,
          remoteState: makeRemote("第4条已更新结论"),
        },
      });
      const findingsAfter = root.querySelector(".sd-hud-findings");
      assert.ok(findingsAfter?.title?.includes("第4条已更新结论"), "仅第 4 条复核变化时 title 必须同步更新");
      assert.equal(findingsAfter?.title?.includes("第4条旧结论"), false);

      // P2-11 数据完全相同（命中快捷路径）但宿主替换 composer 容器节点时，先解除旧 ResizeObserver 再重绑新目标
      const cardBeforeSwap = root.querySelector(".sd-card");
      const roBeforeSwap = roInstances[roInstances.length - 1]!;
      assert.equal(roBeforeSwap.disconnected, false);

      const surface = anchor.parentElement!.parentElement!.parentElement!;
      const oldComposer = surface.children[surface.children.length - 1]!;
      oldComposer.remove();

      const newComposer = createTestEl("div");
      const newTextarea = createTestEl("textarea");
      const newToolbar = createTestEl("div");
      newToolbar.setAttribute("data-testid", "agent-controls-toolbar");
      newComposer.appendChild(newTextarea);
      newComposer.appendChild(newToolbar);
      surface.appendChild(newComposer);

      syncSubagentDock({
        ...baseSyncOpts,
        hud: {
          ...baseSyncOpts.hud,
          remoteState: makeRemote("第4条已更新结论"),
        },
      });
      assert.equal(root.querySelector(".sd-card"), cardBeforeSwap, "数据未变时应走快捷路径复用 .sd-card");
      assert.equal(roBeforeSwap.disconnected, true, "composer 节点替换后必须先断开旧 ResizeObserver");
      const roAfterSwap = roInstances[roInstances.length - 1]!;
      assert.notEqual(roAfterSwap, roBeforeSwap);
      assert.equal(roAfterSwap.disconnected, false);
      assert.ok(roAfterSwap.targets.includes(surface), "新 ResizeObserver 必须观察 surface");

      // P2-10 阻塞条展开/收起清理与 purgeSessionState 销毁清理及 64 上限 LRU 淘汰（先卸载上一主会话避免分屏隔离保护拦截不同 parentAgentId 复用同一 surface）
      unmountSubagentDock("web", "main-polish");
      const longBlocked = "等待用户正式批准 Gate 1 v0.4 基线（未提前翻为 Approved），请确认是否继续部署验证流程";
      const makeBlockedOpts = (pid: string) => ({
        ...baseSyncOpts,
        parentAgentId: pid,
        hud: {
          mainAgentStatus: "running" as const,
          remoteState: {
            ...makeRemote("第4条已更新结论"),
            agentId: pid,
            summary: {
              goal: "测试阻塞记忆",
              blocked: longBlocked,
              reviewFindings: [],
              runner: "pi" as const,
              model: "grok",
              updatedAt: "2026-12-01T10:00:00.000Z",
            },
          },
        },
      });

      syncSubagentDock(makeBlockedOpts("p-mem"));
      const toggle1 = root.querySelector(".sd-hud-blocked-toggle")!;
      assert.equal(toggle1.textContent, "展开");
      toggle1.click();
      assert.equal(toggle1.textContent, "收起");

      // 普通折叠卸载保留同会话记忆
      unmountSubagentDock("web", "p-mem");
      syncSubagentDock(makeBlockedOpts("p-mem"));
      assert.equal(root.querySelector(".sd-hud-blocked-toggle")?.textContent, "收起");

      // 彻底移除/归档会话（purgeSessionState=true）清理展开记忆
      unmountSubagentDock("web", "p-mem", { purgeSessionState: true });
      syncSubagentDock(makeBlockedOpts("p-mem"));
      assert.equal(root.querySelector(".sd-hud-blocked-toggle")?.textContent, "展开");

      // 连续展开 66 个不同主会话后触发 64 上限 LRU 淘汰（最早的 p-lru-0 被淘汰，最新的 p-lru-65 保留）
      unmountSubagentDock("web");
      for (let i = 0; i < 66; i += 1) {
        const pid = `p-lru-${i}`;
        syncSubagentDock(makeBlockedOpts(pid));
        root.querySelector(".sd-hud-blocked-toggle")!.click();
        unmountSubagentDock("web", pid);
      }
      syncSubagentDock(makeBlockedOpts("p-lru-0"));
      assert.equal(root.querySelector(".sd-hud-blocked-toggle")?.textContent, "展开", "超过 64 上限后最早会话应被 LRU 淘汰");
      unmountSubagentDock("web", "p-lru-0");

      syncSubagentDock(makeBlockedOpts("p-lru-65"));
      assert.equal(root.querySelector(".sd-hud-blocked-toggle")?.textContent, "收起", "最新会话应保留在 64 上限缓存中");
      unmountSubagentDock("web");
    });
  } finally {
    g.ResizeObserver = origRO;
  }
});

// A 已就绪但保持折叠时，B 的缺失或断连锚点都无法证明窗格归属。
test("CR R2 P1-1: 缺失或断连锚点不会错挂到已就绪但收起的另一窗格", () => {
  withDom((root, anchorA) => {
    const messages = createTestEl("div");
    const anchorB = createTestEl("span");
    messages.appendChild(anchorB);
    const opts = {
      platform: "web" as const,
      parentAgentId: "parent-b",
      visible: true,
      subagents: [makeSubagent("child-b")],
      archivingIds: new Set<string>(),
      theme: TEST_THEME,
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    };
    assert.ok(findComposerDockSlot(anchorA, "parent-a"));
    for (const anchorEl of [null, undefined, anchorB]) {
      syncSubagentDock({ ...opts, anchorEl });
      assert.equal(isSubagentDockMounted("parent-b"), false);
      assert.equal(root.querySelector(".sd-card"), null);
    }

    // 真实卡片旁仍有控件时，已断连的归属锚点也必须使 mounted 立即失效。
    syncSubagentDock({ ...opts, parentAgentId: "parent-a", anchorEl: anchorA });
    assert.equal(isSubagentDockMounted("parent-a"), true);
    anchorA.remove();
    assert.equal(isSubagentDockMounted("parent-a"), false);
  });
});

// 同一 Composer 的隐藏辅助输入可能与主输入共存，面板身份应以控件组为准。
test("CR R2 P2: 同一 composer 含两个输入时仍挂载到已连接锚点", () => {
  withDom((root, anchor) => {
    const slot = findComposerDockSlot(anchor, "parent-a")!;
    const composer = root.querySelector("textarea")!.parentElement!;
    const mirror = createTestEl("textarea");
    mirror.setAttribute("hidden", "");
    composer.appendChild(mirror);
    assert.equal(findComposerDockSlot(anchor, "parent-a")?.surface, slot.surface);
    assert.equal(findComposerDockSlot(anchor, "parent-a")?.next, composer);
    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "parent-a",
      visible: true,
      subagents: [makeSubagent("child-a")],
      archivingIds: new Set(),
      theme: TEST_THEME,
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });
    assert.equal(isSubagentDockMounted("parent-a"), true);
    assert.ok(composer.previousElementSibling?.querySelector(".sd-card"));
  });
});

// 用真实失败 HUD 投影验证长凭据的任何首段都不会进入正文或悬停提示。
test("CR R2 P1-6: 失败 HUD 的 DOM 正文与 title 均隐藏长凭据", () => {
  withDom((root, anchor) => {
    const failure: AgentTimelineItem = {
      type: "tool_call",
      callId: "failed-secret-dom",
      name: "shell",
      status: "failed",
      error: null,
      detail: {
        type: "shell",
        command: 'npm test -- --token="SyntheticCommand;PrivateValue"',
        output: `password="SyntheticDomStart;${"SyntheticDomTail".repeat(180)}"`,
        exitCode: 1,
      },
    };
    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "failed-secret-parent",
      visible: true,
      subagents: [],
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: { mainAgentStatus: "running", timelineItems: [failure] },
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });
    const line = root.querySelector(".sd-hud-line");
    const expected = '✓✗ npm test 失败 password="[REDACTED]"';
    assert.equal(line?.textContent, expected);
    assert.equal(line?.title, expected);
  });
});

// CR 定向复核 P1-6：失败输出里的残缺短选项凭据必须在 HUD 正文和悬停提示中同时遮盖。
test("CR 定向复核 P1-6: 失败 HUD 正文和 title 遮盖缺右引号的 -p 长凭据", () => {
  withDom((root, anchor) => {
    const failure: AgentTimelineItem = {
      type: "tool_call",
      callId: "failed-short-secret-dom",
      name: "shell",
      status: "failed",
      error: null,
      detail: {
        type: "shell",
        command: "npm test",
        output: `-p "SyntheticDomStart;${"SyntheticDomTail".repeat(180)}`,
        exitCode: 1,
      },
    };
    syncSubagentDock({
      platform: "web",
      anchorEl: anchor,
      parentAgentId: "failed-short-secret-parent",
      visible: true,
      subagents: [],
      archivingIds: new Set(),
      theme: TEST_THEME,
      hud: { mainAgentStatus: "running", timelineItems: [failure] },
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });
    const line = root.querySelector(".sd-hud-line");
    const expected = '✓✗ npm test 失败 -p "[REDACTED]"';
    assert.equal(line?.textContent, expected);
    assert.equal(line?.title, expected);
  });
});

// 第 65 条写入发生前回访第一条，验证被淘汰的是访问最早的第二条。
test("CR R2 P2-10: 访问已展开会话会刷新 64 项阻塞状态 LRU", () => {
  withDom((root, anchor) => {
    const show = (i: number) => {
      const parentAgentId = `access-lru-${i}`;
      const remoteState = makeRemoteState();
      syncSubagentDock({
        platform: "web",
        anchorEl: anchor,
        parentAgentId,
        visible: true,
        subagents: [],
        archivingIds: new Set(),
        theme: TEST_THEME,
        hud: {
          remoteState: {
            ...remoteState,
            agentId: parentAgentId,
            summary: {
              ...remoteState.summary!,
              blocked: "部署因权限不足失败，等待负责人审批后继续验证正式环境的完整发布流程",
            },
          },
        },
        onToggleCollapse: () => {},
        onSelectSubagent: () => {},
        onArchiveSubagent: async () => {},
      });
      const button = root.querySelector(".sd-hud-blocked-toggle");
      assert.ok(button);
      return button;
    };
    for (let i = 1; i <= 64; i += 1) {
      show(i).click();
      unmountSubagentDock("web", `access-lru-${i}`);
    }
    assert.equal(show(1).textContent, "收起");
    unmountSubagentDock("web", "access-lru-1");
    show(65).click();
    unmountSubagentDock("web", "access-lru-65");
    assert.equal(show(1).textContent, "收起");
    unmountSubagentDock("web", "access-lru-1");
    assert.equal(show(2).textContent, "展开");
  });
});

// 原因：验证 Paseo 0.19.0 回归：1) 超时暂停后同锚点每秒刷新不重建 MutationObserver 也不刷屏 warn；2) RetainedPanel display:none 隐藏态静默跳过；3) composer-track-scroll 容器内即使消息流含 stray textarea 仍精准挂载到兄弟 Composer；业务背景：修复 Paseo 0.19.0 368 次超时刷屏；影响范围：client/web.ts。
test("Paseo 0.19.0 回归：插槽等待超时后静默暂停并去重告警、隐藏面板不重试、track 内仍可定位兄弟 Composer", () => {
  const g = globalThis as Record<string, unknown>;
  const origDoc = g.document;
  const origWin = g.window;
  const origMO = g.MutationObserver;
  const origWarn = console.warn;
  try {
    const docRoot = createTestEl("html");
    const head = createTestEl("head");
    const body = createTestEl("body");
    const retainedHiddenPane = createTestEl("div");
    retainedHiddenPane.style.display = "none";
    const sheetMessages = createTestEl("div");
    const sheetAnchor = createTestEl("div");
    sheetMessages.appendChild(sheetAnchor);
    retainedHiddenPane.appendChild(sheetMessages);
    body.appendChild(retainedHiddenPane);
    docRoot.appendChild(head);
    docRoot.appendChild(body);

    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };

    const scheduledTimers = new Map<number, { fn: () => void; ms: number; cleared: boolean }>();
    let nextTimerId = 1;
    const observers: Array<{ disconnected: boolean }> = [];

    class FakeMutationObserver {
      private entry: { disconnected: boolean };
      constructor() {
        this.entry = { disconnected: false };
        observers.push(this.entry);
      }
      observe() {}
      disconnect() {
        this.entry.disconnected = true;
      }
    }

    g.MutationObserver = FakeMutationObserver;
    g.document = {
      head,
      body,
      documentElement: docRoot,
      createElement: (tag: string) => createTestEl(tag),
      getElementById: (id: string) => docRoot.querySelector(`#${id}`),
      querySelector: (sel: string) => docRoot.querySelector(sel),
      querySelectorAll: (sel: string) => docRoot.querySelectorAll(sel),
    };
    g.window = {
      history: { pushState: () => {} },
      dispatchEvent: () => true,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      setTimeout: (fn: () => void, ms: number) => {
        const id = nextTimerId++;
        scheduledTimers.set(id, { fn, ms, cleared: false });
        return id;
      },
      clearTimeout: (id: number) => {
        const rec = scheduledTimers.get(id);
        if (rec) rec.cleared = true;
      },
      getComputedStyle: (el: TestEl) => ({ display: el.style.display }),
    };

    const baseOpts = {
      platform: "web" as const,
      anchorEl: sheetAnchor,
      parentAgentId: "parent-019-warn",
      visible: true,
      subagents: [makeSubagent("c1")],
      archivingIds: new Set<string>(),
      theme: TEST_THEME,
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    };

    // 1) RetainedPanel 隐藏态（display: none）下既不建观察器也不告警
    syncSubagentDock(baseOpts);
    assert.equal(observers.length, 0);
    assert.equal(warnings.length, 0);

    // 2) 变为可见但所在视图无 Composer（如 host==="sheet"）：只等待 1 轮并只告警 1 次，之后每秒重绘均静默暂停
    retainedHiddenPane.style.display = "flex";
    syncSubagentDock(baseOpts);
    assert.equal(observers.length, 1);
    const deadlineTimer = Array.from(scheduledTimers.values()).find((t) => t.ms === 2500);
    assert.ok(deadlineTimer);
    deadlineTimer.fn();
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0]!.includes("Composer Dock 插槽等待超时"));

    // 模拟 1s elapsedTimer 连续 5 次触发同一锚点重渲染
    for (let i = 0; i < 5; i += 1) {
      syncSubagentDock(baseOpts);
    }
    assert.equal(observers.length, 1, "超时暂停后同锚点不得重建 MutationObserver");
    assert.equal(warnings.length, 1, "超时暂停后同锚点不得重复告警");

    // 3) 若切换到新锚点（如 Paseo 0.19.0 AgentPane 结构：C.content 含 composer-track-scroll 且消息区偶发含 textarea），恢复查找并精准挂载
    const surface = createTestEl("div");
    const contentPane = createTestEl("div");
    const strayTextarea = createTestEl("textarea");
    const trackScroll = createTestEl("div");
    trackScroll.setAttribute("data-testid", "composer-track-scroll");
    const newAnchor = createTestEl("div");
    trackScroll.appendChild(newAnchor);
    contentPane.appendChild(strayTextarea);
    contentPane.appendChild(trackScroll);

    const composerPane = createTestEl("div");
    const toolbar = createTestEl("div");
    toolbar.setAttribute("data-testid", "agent-controls-toolbar");
    const composerTextarea = createTestEl("textarea");
    composerPane.appendChild(toolbar);
    composerPane.appendChild(composerTextarea);

    surface.appendChild(contentPane);
    surface.appendChild(composerPane);
    body.appendChild(surface);

    syncSubagentDock({ ...baseOpts, anchorEl: newAnchor });
    assert.equal(isSubagentDockMounted("parent-019-warn"), true);
    const mountedDock = surface.querySelector('[data-paseo-subagent-dock="parent-019-warn"]');
    assert.ok(mountedDock);
    assert.equal(mountedDock.nextElementSibling, composerPane);

    unmountSubagentDock("web");
  } finally {
    console.warn = origWarn;
    g.document = origDoc;
    g.window = origWin;
    g.MutationObserver = origMO;
  }
});

test("Paseo 0.19.0 回归：含 ParentAgentCallout 的无 Composer sheet 视图静默跳过，不启观察器也不告警", () => {
  const g = globalThis as Record<string, unknown>;
  const origDoc = g.document;
  const origWin = g.window;
  const origMO = g.MutationObserver;
  const origWarn = console.warn;
  try {
    const docRoot = createTestEl("html");
    const head = createTestEl("head");
    const body = createTestEl("body");

    const sheetPane = createTestEl("div");
    const contentContainer = createTestEl("div");
    const content = createTestEl("div");
    const trackScroll = createTestEl("div");
    trackScroll.setAttribute("data-testid", "composer-track-scroll");
    const sheetAnchor = createTestEl("div");
    trackScroll.appendChild(sheetAnchor);
    content.appendChild(trackScroll);
    contentContainer.appendChild(content);

    const calloutWrapper = createTestEl("div");
    const callout = createTestEl("div");
    callout.setAttribute("data-testid", "parent-agent-callout");
    calloutWrapper.appendChild(callout);

    sheetPane.appendChild(contentContainer);
    sheetPane.appendChild(calloutWrapper);
    body.appendChild(sheetPane);
    docRoot.appendChild(head);
    docRoot.appendChild(body);

    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };

    let observerCreated = 0;
    class FakeMutationObserver {
      constructor() {
        observerCreated += 1;
      }
      observe() {}
      disconnect() {}
    }

    g.MutationObserver = FakeMutationObserver;
    g.document = {
      head,
      body,
      documentElement: docRoot,
      createElement: (tag: string) => createTestEl(tag),
      getElementById: (id: string) => docRoot.querySelector(`#${id}`),
      querySelector: (sel: string) => docRoot.querySelector(sel),
      querySelectorAll: (sel: string) => docRoot.querySelectorAll(sel),
    };
    g.window = {
      history: { pushState: () => {} },
      dispatchEvent: () => true,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      getComputedStyle: (el: TestEl) => ({ display: el.style.display || "flex" }),
    };

    syncSubagentDock({
      platform: "web",
      anchorEl: sheetAnchor,
      parentAgentId: "parent-019-sheet-callout",
      visible: true,
      subagents: [makeSubagent("c1")],
      archivingIds: new Set<string>(),
      theme: TEST_THEME,
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });

    assert.equal(observerCreated, 0);
    assert.equal(warnings.length, 0);
    assert.equal(isSubagentDockMounted("parent-019-sheet-callout"), false);

    unmountSubagentDock("web");
  } finally {
    console.warn = origWarn;
    g.document = origDoc;
    g.window = origWin;
    g.MutationObserver = origMO;
  }
});
