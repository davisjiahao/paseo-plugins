import assert from "node:assert/strict";
import test from "node:test";
import type { PluginTheme } from "@getpaseo/plugin";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
// 原因：在 T4 TDD RED 阶段导入 web.ts 单卡片渲染与 HUD 扩展接口；业务背景：闭合 TC-SD001-12 与 TC-SD001-15；影响范围：client/web.ts。
import { syncSubagentDock, unmountSubagentDock } from "../client/web";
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
