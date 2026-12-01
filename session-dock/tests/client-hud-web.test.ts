import assert from "node:assert/strict";
import test from "node:test";
import type { PluginTheme } from "@getpaseo/plugin";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
// 原因：在 T4 TDD RED 阶段导入 web.ts 单卡片渲染与 HUD 扩展接口；业务背景：闭合 TC-SD001-12 与 TC-SD001-15；影响范围：client/web.ts。
import { DOCK_STYLES_CSS, syncSubagentDock, unmountSubagentDock } from "../client/web";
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
  dataset: Record<string, string | undefined>;
  attrs: Map<string, string>;
  children: TestEl[];
  parentElement: TestEl | null;
  style: {
    paddingLeft?: string;
    paddingRight?: string;
    maxWidth?: string;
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
      function walk(node: TestEl) {
        for (const child of node.children) {
          const matchesClass =
            selector.startsWith(".") && child.className.split(/\s+/).includes(selector.slice(1));
          const matchesAttr =
            (selector.includes("agent-controls-toolbar") &&
              child.getAttribute("data-testid") === "agent-controls-toolbar") ||
            (selector.includes("textarea") && child.tagName === "textarea") ||
            (selector.includes("data-paseo-subagent-dock") &&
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

function makeSubagent(id: string): SubagentSnapshotLike {
  return {
    id,
    workspaceId: "ws-1",
    parentAgentId: "main-1",
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    status: "running",
    createdAt: "2026-11-29T08:50:00.000Z",
    updatedAt: "2026-11-29T08:53:00.000Z",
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

    // 原因：验证渲染 ⛔ 阻塞独立行、⚖AI 评审发现与「已自动纠偏 1/2」徽标，且点击 Steer 按钮触发 onSteer 回调；业务背景：CONTRACT-SD001-03/04；影响范围：web.ts。
    const hudText = collectText(root.querySelector(".sd-hud-section"));
    assert.ok(hudText.includes("⛔"));
    assert.ok(hudText.includes("等待真实端口放行"));
    assert.ok(hudText.includes("⚖AI"));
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
