import "./isolate-bridges";
import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import type { AssistantSummaryResultOutput } from "../shared/rpc";
import { filterSummaryItems, resolveOpenTargetUrl } from "../shared/sidebar-task-flow";
import type { OpenTarget } from "../shared/source-adapter-v1";
import type { YuguangReadOnlySummary } from "../shared/yuguang-readonly-summary-v1";
import type { AtriumPalette } from "../client/sidebar/atrium-primitives";
import {
  resolvePersonalAssistantState,
  type PersonalAssistantResolvedState,
} from "../client/sidebar/personal-assistant-model";
import type { AgentLike } from "../client/sidebar/sidebar-model";

// =============================================================================
// 轻量隔离 React / RN / Paseo UI 测试替身，用于端到端验证 PersonalAssistantSection 与 openAssistantTarget
// =============================================================================

const stubRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-assistant-yuguang-"));
const HOOK_KEY = "__PASEO_YG_SIDEBAR_HOOKS__";

function writeStub(name: string, code: string): string {
  const filePath = path.join(stubRoot, name);
  fs.writeFileSync(filePath, code, "utf8");
  return pathToFileURL(filePath).href;
}

const reactStubUrl = writeStub(
  "react-stub.ts",
  `
const H = () => (globalThis as Record<string, any>)[${JSON.stringify(HOOK_KEY)}];
export const Fragment = Symbol.for("react.fragment");
export function useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
  const ctx = H();
  const idx = ctx.cursor++;
  if (!(idx in ctx.states)) {
    ctx.states[idx] = typeof init === "function" ? (init as () => T)() : init;
  }
  const setState = (next: T | ((prev: T) => T)) => {
    ctx.states[idx] = typeof next === "function" ? (next as (prev: T) => T)(ctx.states[idx]) : next;
    ctx.rerender();
  };
  return [ctx.states[idx], setState];
}
export function useRef<T>(init: T): { current: T } {
  const ctx = H();
  const idx = ctx.cursor++;
  if (!(idx in ctx.states)) {
    ctx.states[idx] = { current: init };
  }
  return ctx.states[idx];
}
export function useEffect(fn: () => void | (() => void)): void {
  const ctx = H();
  ctx.effects.push(fn);
}
export function useLayoutEffect(fn: () => void | (() => void)): void {
  const ctx = H();
  ctx.effects.push(fn);
}
export function useMemo<T>(fn: () => T): T { return fn(); }
export function useCallback<T>(fn: T): T { return fn; }
export function memo<T>(component: T): T { return component; }
export function useSyncExternalStore<T>(_subscribe: unknown, getSnapshot: () => T): T {
  return getSnapshot();
}
export function createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) {
  return { type, props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children } };
}
export default {
  Fragment,
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useMemo,
  useCallback,
  memo,
  useSyncExternalStore,
  createElement,
};
`,
);

const reactJsxStubUrl = writeStub(
  "react-jsx-stub.ts",
  `
export const Fragment = Symbol.for("react.fragment");
export function jsx(type: unknown, props: Record<string, unknown> | null, key?: unknown) {
  return { type, key, props: props ?? {} };
}
export const jsxs = jsx;
export const jsxDEV = jsx;
`,
);

const rnStubUrl = writeStub(
  "rn-stub.ts",
  `
export const Platform = { OS: "web" };
export const View = function View(props: Record<string, unknown>) { return { type: "View", props }; };
export const Text = function Text(props: Record<string, unknown>) { return { type: "Text", props }; };
export const ScrollView = function ScrollView(props: Record<string, unknown>) { return { type: "ScrollView", props }; };
export const Pressable = function Pressable(props: Record<string, unknown>) { return { type: "Pressable", props }; };
export const StyleSheet = { create: <T,>(s: T): T => s };
`,
);

const uiStubUrl = writeStub(
  "ui-stub.ts",
  `
export function Icon(props: Record<string, unknown>) { return { type: "Icon", props }; }
export function Modal(props: Record<string, unknown>) {
  return props.open ? { type: "Modal", props } : null;
}
export function TextInput(props: Record<string, unknown>) { return { type: "TextInput", props }; }
`,
);

const pluginClientStubUrl = writeStub(
  "plugin-client-stub.ts",
  `
export function usePaseo() { return {}; }
export function useRpc() { return async () => ({}); }
export function useSubscription() { return { status: "idle" }; }
export function useToast() { return { show() {}, error() {} }; }
export function useWorkspaces() { return []; }
export function useAgents() { return []; }
export function usePluginConfig() { return { config: {} }; }
export function openExternalUrl() {}
`,
);

const tanstackStubUrl = writeStub(
  "tanstack-stub.ts",
  `
export function useQuery() { return { data: null, status: "success" }; }
export function useQueryClient() { return { invalidateQueries: async () => {} }; }
`,
);

const registerHooks = (
  module as unknown as {
    registerHooks?: (hooks: {
      resolve: (
        specifier: string,
        context: Record<string, unknown>,
        nextResolve: (specifier: string, context: Record<string, unknown>) => unknown,
      ) => unknown;
    }) => void;
  }
).registerHooks;

registerHooks?.({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react") return { url: reactStubUrl, shortCircuit: true };
    if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") {
      return { url: reactJsxStubUrl, shortCircuit: true };
    }
    if (specifier === "react-native") return { url: rnStubUrl, shortCircuit: true };
    if (specifier === "@getpaseo/plugin/client/ui") return { url: uiStubUrl, shortCircuit: true };
    if (specifier === "@getpaseo/plugin/client") return { url: pluginClientStubUrl, shortCircuit: true };
    if (specifier === "@tanstack/react-query") return { url: tanstackStubUrl, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

after(() => {
  fs.rmSync(stubRoot, { recursive: true, force: true });
});

interface VNode {
  readonly type: unknown;
  readonly props: Record<string, unknown>;
}

function flattenTree(node: unknown, out: VNode[] = []): VNode[] {
  if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) flattenTree(item, out);
    return out;
  }
  if (typeof node === "object" && "type" in node) {
    const vnode = node as VNode;
    if (typeof vnode.type === "function") {
      const rendered = (vnode.type as (p: Record<string, unknown>) => unknown)(vnode.props ?? {});
      if (rendered && typeof rendered === "object" && "type" in rendered && typeof (rendered as VNode).type === "string") {
        out.push(rendered as VNode);
        flattenTree((rendered as VNode).props?.children, out);
      } else {
        flattenTree(rendered, out);
      }
      return out;
    }
    out.push(vnode);
    const children = vnode.props?.children;
    if (typeof children === "function") {
      flattenTree((children as (state: { pressed: boolean; hovered: boolean }) => unknown)({ pressed: false, hovered: false }), out);
    } else {
      flattenTree(children, out);
    }
  }
  return out;
}

function collectTexts(node: unknown, out: string[] = []): string[] {
  if (node == null || typeof node === "boolean") return out;
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectTexts(item, out);
    return out;
  }
  if (typeof node === "object" && "props" in node) {
    const props = (node as VNode).props;
    if (typeof props?.children === "function") {
      collectTexts((props.children as (s: { pressed: boolean; hovered: boolean }) => unknown)({ pressed: false, hovered: false }), out);
    } else {
      collectTexts(props?.children, out);
    }
  }
  return out;
}

function makeBaseSummary(overrides?: Partial<YuguangReadOnlySummary>): YuguangReadOnlySummary {
  return {
    contractVersion: 1,
    contractMinor: 1,
    pluginId: "paseo-yuguang",
    readOnlyMode: true,
    availability: "ready",
    trustworthyZero: false,
    degradedReasons: [],
    scope: {
      hostId: "host-a",
      userScope: "default",
      assistantId: "assist-1",
      engineId: "hermes-acp",
      authGeneration: 1,
    },
    engineId: "yuguang-core",
    updatedAt: "2026-12-26T04:00:00.000Z",
    duty: {
      state: "listening",
      listening: true,
      lastReceiveAt: "2026-12-26T03:58:00.000Z",
      lastApprovalAt: "2026-12-26T03:45:00.000Z",
    },
    defaultOpenTarget: {
      kind: "plugin_screen",
      pluginId: "paseo-yuguang",
      screenId: "yuguang-home",
      label: "打开余光工作台",
    },
    counts: {
      waitingDecision: 2,
      inProgress: 1,
      todoTotal: 3,
      discoveryCount: 1,
      doneCount: 4,
    },
    waitingDecision: [
      {
        sourceId: "source-chat",
        matterId: "m-1",
        actionKey: "approve",
        latestRoundKey: "r-2",
        bucket: "waiting_decision",
        countsAsTodo: true,
        title: "审批核心接口变更方案",
        statusLabel: "待我拍板",
        priority: "high",
        reopenCount: 2,
        openTarget: {
          kind: "plugin_screen",
          pluginId: "paseo-yuguang",
          screenId: "yuguang-detail",
          itemId: "m-1",
          label: "去拍板",
        },
        updatedAt: "2026-12-26T03:55:00.000Z",
      },
      {
        sourceId: "source-tracker",
        matterId: "m-unsafe",
        actionKey: "review",
        latestRoundKey: "r-1",
        bucket: "waiting_decision",
        countsAsTodo: true,
        title: "含非法协议链接的条目",
        statusLabel: "待确认",
        priority: "normal",
        reopenCount: 0,
        openTarget: {
          kind: "external_url",
          url: "javascript:alert(1)",
          label: "恶意链接",
        },
        updatedAt: "2026-12-26T03:50:00.000Z",
      },
    ],
    inProgress: [
      {
        sourceId: "source-tracker",
        matterId: "m-2",
        actionKey: "follow",
        latestRoundKey: "r-1",
        bucket: "in_progress",
        countsAsTodo: true,
        title: "跟进预发回归流水线",
        statusLabel: "执行中",
        priority: "normal",
        reopenCount: 0,
        openTarget: {
          kind: "external_url",
          url: "https://tracker.example.com/issues/202",
          label: "查看流水线",
        },
        updatedAt: "2026-12-26T03:40:00.000Z",
      },
    ],
    discoveries: [
      {
        sourceId: "source-chat",
        matterId: "d-1",
        actionKey: "fyi",
        latestRoundKey: "r-1",
        bucket: "discovery",
        countsAsTodo: false,
        title: "下周例会时间微调提醒",
        statusLabel: "低打扰提醒",
        priority: "low",
        reopenCount: 0,
        updatedAt: "2026-12-26T03:20:00.000Z",
      },
    ],
    sources: [
      {
        sourceId: "source-chat",
        displayName: "团队消息",
        kind: "optional_provider",
        contractVersion: 1,
        expectedContractVersion: 1,
        status: "ready",
        stale: false,
        itemCount: 2,
        observedAt: "2026-12-26T03:58:00.000Z",
        reason: null,
        duty: {
          state: "listening",
          listening: true,
          lastReceiveAt: "2026-12-26T03:58:00.000Z",
          lastApprovalAt: "2026-12-26T03:45:00.000Z",
        },
      },
      {
        sourceId: "source-tracker",
        displayName: "协作工单",
        kind: "optional_provider",
        contractVersion: 1,
        expectedContractVersion: 1,
        status: "ready",
        stale: false,
        itemCount: 2,
        observedAt: "2026-12-26T03:50:00.000Z",
        reason: null,
      },
    ],
    replacesNativeTaskCounts: false,
    replacesApprovalCounts: false,
    ...overrides,
  };
}

const TEST_PALETTE: AtriumPalette = {
  dark: false,
  background: "#ffffff",
  foreground: "#111827",
  muted: "#6b7280",
  guide: "#e5e7eb",
  hover: "#f9fafb",
  pressed: "#f3f4f6",
  accent: "#16a34a",
  danger: "#dc2626",
  warning: "#d97706",
  success: "#15803d",
} as unknown as AtriumPalette;

const MOCK_ASSISTANT_STATE: PersonalAssistantResolvedState<AgentLike> = resolvePersonalAssistantState({
  agents: [],
  workspaces: [],
  currentHostId: "host-a",
});

const NO_HOST_ASSISTANT_STATE: PersonalAssistantResolvedState<AgentLike> = resolvePersonalAssistantState({
  agents: [],
  workspaces: [],
  currentHostId: null,
});

describe("余光 v1.1 个人助理侧栏接管与零内网安全守卫", () => {
  it("1. resolvePersonalAssistantCardViewModel 精确区分 5 态，降级/不可信 0 绝不冒充 0 待办", async () => {
    const { resolvePersonalAssistantCardViewModel } = await import(
      "../client/sidebar/PersonalAssistantSection"
    );

    // 态 D: not_installed / null -> 无感降级，隐藏值守点与待办胶囊
    for (const input of [
      null,
      undefined,
      { installState: "not_installed" as const, summary: null },
      {
        installState: "ready" as const,
        summary: makeBaseSummary({ availability: "not_installed" }),
      },
    ]) {
      const vm = resolvePersonalAssistantCardViewModel(input, 340);
      assert.equal(vm.mode, "not_installed");
      assert.equal(vm.showDuty, false);
      assert.equal(vm.showInboxButton, false);
      assert.equal(vm.inboxLabel, null);
    }

    // 态 A: ready_with_todos（宽侧栏 >=315px）
    const readyInput: AssistantSummaryResultOutput = {
      installState: "ready",
      summary: makeBaseSummary(),
      hostId: "host-a",
    };
    const wideVm = resolvePersonalAssistantCardViewModel(readyInput, 340);
    assert.equal(wideVm.mode, "ready_with_todos");
    assert.equal(wideVm.showDuty, true);
    assert.equal(wideVm.dutyText, "值守中");
    assert.equal(wideVm.dutyTone, "listening");
    assert.equal(wideVm.showInboxButton, true);
    assert.equal(wideVm.inboxLabel, "待我处理 3");
    assert.equal(wideVm.inboxTone, "todo");
    assert.equal(wideVm.isDegraded, false);

    // 态 E: 窄侧栏 (<315px) 收窄为「待办 N」
    const narrowVm = resolvePersonalAssistantCardViewModel(readyInput, 290);
    assert.equal(narrowVm.mode, "ready_with_todos");
    assert.equal(narrowVm.inboxLabel, "待办 3");

    // 态 B: trustworthy_zero（仅 trustworthyZero === true && todoTotal === 0 && 零降级才显示绿色「无待办」）
    const zeroSummary = makeBaseSummary({
      availability: "empty",
      trustworthyZero: true,
      degradedReasons: [],
      counts: { waitingDecision: 0, inProgress: 0, todoTotal: 0, discoveryCount: 0, doneCount: 2 },
      waitingDecision: [],
      inProgress: [],
      discoveries: [],
    });
    const zeroVm = resolvePersonalAssistantCardViewModel(
      { installState: "ready", summary: zeroSummary, hostId: "host-a" },
      340,
    );
    assert.equal(zeroVm.mode, "trustworthy_zero");
    assert.equal(zeroVm.inboxLabel, "无待办");
    assert.equal(zeroVm.inboxTone, "zero_ok");
    assert.equal(zeroVm.isDegraded, false);

    // 态 C: degraded — 即使 todoTotal === 0，若 trustworthyZero === false 或存在 degradedReasons，严禁冒充「无待办」
    const untrustworthyZeroVm = resolvePersonalAssistantCardViewModel(
      {
        installState: "ready",
        summary: { ...zeroSummary, trustworthyZero: false },
        hostId: "host-a",
      },
      340,
    );
    assert.equal(untrustworthyZeroVm.mode, "degraded");
    assert.equal(untrustworthyZeroVm.inboxTone, "warning");
    assert.equal(untrustworthyZeroVm.inboxLabel, "待核对");
    assert.notEqual(untrustworthyZeroVm.inboxLabel, "无待办");

    const partialDegradedVm = resolvePersonalAssistantCardViewModel(
      {
        installState: "ready",
        summary: makeBaseSummary({
          availability: "stale",
          trustworthyZero: false,
          degradedReasons: ["source-tracker 已过期"],
        }),
        hostId: "host-a",
      },
      340,
    );
    assert.equal(partialDegradedVm.mode, "degraded");
    assert.equal(partialDegradedVm.inboxLabel, "待核对 · 3");
    assert.equal(partialDegradedVm.isDegraded, true);
    assert.deepEqual(partialDegradedVm.degradedReasons, ["source-tracker 已过期"]);

    const versionMismatchVm = resolvePersonalAssistantCardViewModel(
      {
        installState: "version_mismatch",
        summary: null,
        reason: "projection contract mismatch",
      },
      340,
    );
    assert.equal(versionMismatchVm.mode, "degraded");
    assert.equal(versionMismatchVm.dutyText, "版本不兼容");
    assert.equal(versionMismatchVm.inboxLabel, "待核对");
  });

  it("2. resolveOpenTargetUrl 与 openAssistantTarget 仅放行安全 paseo:// 与 https://，严防危险协议与路径穿越", async () => {
    const { openAssistantTarget } = await import("../index.client");

    // 合法 plugin_screen -> paseo://h/<hostId>/plugin/<pluginId>/surface/<screenId>?...
    const pluginUrl = resolveOpenTargetUrl(
      {
        kind: "plugin_screen",
        pluginId: "paseo-yuguang",
        screenId: "yuguang-home",
        itemId: "m-1",
      },
      "host-a",
      7,
    );
    assert.equal(
      pluginUrl,
      "paseo://h/host-a/plugin/paseo-yuguang/surface/yuguang-home?param.itemId=m-1&param.navSeq=7",
    );

    // 合法 https:// 外部链接
    assert.equal(
      resolveOpenTargetUrl(
        { kind: "external_url", url: "https://tracker.example.com/item/123" },
        "host-a",
      ),
      "https://tracker.example.com/item/123",
    );

    // 危险协议、路径穿越、非法 ID 与缺 hostId 全部拦截返回 null
    const badTargets: Array<{ target: OpenTarget; hostId: string | null }> = [
      { target: { kind: "external_url", url: "javascript:alert(1)" }, hostId: "host-a" },
      { target: { kind: "external_url", url: "file:///etc/passwd" }, hostId: "host-a" },
      { target: { kind: "external_url", url: "data:text/html,<script>alert(1)</script>" }, hostId: "host-a" },
      { target: { kind: "external_url", url: "http://insecure.example.com/a" }, hostId: "host-a" },
      { target: { kind: "plugin_screen", pluginId: "../evil", screenId: "home" }, hostId: "host-a" },
      { target: { kind: "plugin_screen", pluginId: "paseo-yuguang", screenId: "a/b" }, hostId: "host-a" },
      { target: { kind: "plugin_screen", pluginId: "paseo-yuguang", screenId: "home" }, hostId: null },
      { target: { kind: "plugin_screen", pluginId: "paseo-yuguang", screenId: "home" }, hostId: "../bad" },
    ];
    for (const entry of badTargets) {
      assert.equal(
        resolveOpenTargetUrl(entry.target, entry.hostId),
        null,
        `非法跳转必须拦截: ${JSON.stringify(entry)}`,
      );
    }

    // openAssistantTarget 正常调用 openExternalUrl，非法目标抛错且零调用
    const openedUrls: string[] = [];
    const host = {
      serverId: "host-a",
      openExternalUrl: (url: string) => {
        openedUrls.push(url);
      },
    };
    openAssistantTarget(
      host,
      {
        kind: "plugin_screen",
        pluginId: "paseo-yuguang",
        screenId: "yuguang-home",
      },
      { navSeq: 7 },
    );
    openAssistantTarget(host, { kind: "agent_session", agentId: "ag_01" });
    openAssistantTarget(host, {
      kind: "external_url",
      url: "https://tracker.example.com/item/123",
    });
    assert.deepEqual(openedUrls, [
      "paseo://h/host-a/plugin/paseo-yuguang/surface/yuguang-home?param.navSeq=7",
      "paseo://h/host-a/agent/ag_01",
      "https://tracker.example.com/item/123",
    ]);

    for (const badTarget of [
      { kind: "external_url", url: "javascript:void(0)" },
      { kind: "plugin_screen", pluginId: "../evil", screenId: "home" },
      { kind: "agent_session", agentId: "../escape" },
    ] as const) {
      assert.throws(() => openAssistantTarget(host, badTarget), /阻断不安全跳转/);
    }
    assert.throws(
      () =>
        openAssistantTarget(
          { openExternalUrl: host.openExternalUrl },
          { kind: "plugin_screen", pluginId: "paseo-yuguang", screenId: "yuguang-home" },
        ),
      /阻断不安全跳转/,
    );
    assert.equal(openedUrls.length, 3);
  });

  it("3. filterSummaryItems 支持按标题、状态与来源 ID 不区分大小写检索并按复合键去重", () => {
    const summary = makeBaseSummary();
    const allItems = [
      ...summary.waitingDecision,
      ...summary.inProgress,
      ...summary.discoveries,
      summary.waitingDecision[0]!, // 重复条目应去重
    ];
    assert.equal(filterSummaryItems(allItems, "   ").length, 4);
    const byTitle = filterSummaryItems(allItems, "核心接口");
    assert.deepEqual(
      byTitle.map((i) => i.matterId),
      ["m-1"],
    );
    const bySourceId = filterSummaryItems(allItems, "source-tracker");
    assert.deepEqual(
      bySourceId.map((i) => i.matterId),
      ["m-unsafe", "m-2"],
    );
    const byDiscovery = filterSummaryItems(allItems, "例会");
    assert.deepEqual(
      byDiscovery.map((i) => i.matterId),
      ["d-1"],
    );
  });

  it("4. PersonalAssistantSection 组件渲染：5 态展示、弹层分层、来源健康条、安全点击拦截与无感降级", async () => {
    const { PersonalAssistantSection } = await import(
      "../client/sidebar/PersonalAssistantSection"
    );

    const mountSection = (
      assistantSummary: AssistantSummaryResultOutput | null,
      onOpenAssistantTarget?: (target: OpenTarget, hostId?: string) => void,
      options?: {
        readonly state?: PersonalAssistantResolvedState<AgentLike>;
        readonly width?: number;
      },
    ) => {
      const stateBag: Record<number, unknown> = {};
      let latestTree: unknown = null;
      let latestNodes: VNode[] = [];
      const render = () => {
        const ctx = {
          cursor: 0,
          states: stateBag,
          effects: [] as Array<() => void>,
          rerender: render,
        };
        (globalThis as Record<string, unknown>)[HOOK_KEY] = ctx;
        latestTree = PersonalAssistantSection({
          state: options?.state ?? MOCK_ASSISTANT_STATE,
          activeAgentKey: null,
          openingAssistantSession: false,
          canCreateAssistantSession: true,
          palette: TEST_PALETTE,
          assistantSummary,
          onOpenAssistantTarget,
          onOpenSession: () => {},
          onNewAssistantSession: () => {},
          onBindPrimarySession: () => {},
          onClearInvalidBinding: () => {},
          renderBotsSection: () => null,
        });
        latestNodes = flattenTree(latestTree);
      };
      render();
      if (typeof options?.width === "number") {
        const card = latestNodes.find((n) => n.props?.testID === "sidebar-personal-assistant-card");
        (card?.props?.onLayout as (e: { nativeEvent: { layout: { width: number } } }) => void)?.({
          nativeEvent: { layout: { width: options.width } },
        });
      }
      return {
        getNodes: () => latestNodes,
        getTexts: () => collectTexts(latestTree).join(" "),
        findByTestId: (id: string) => latestNodes.find((n) => n.props?.testID === id),
      };
    };

    // 4a. 态 A（宽 340px）：值守点 + 「待我处理 3」+ 弹层来源条（含接收/审批时间）+ 三桶分层 + 原生子任务独立不重复计数
    const nativeRoot: AgentLike = {
      id: "ag-root",
      hostId: "host-a",
      workspaceId: "ws-chat",
      provider: "hermes/model-a",
      title: "助理主会话",
      cwd: "/isolated/ws-chat",
      status: "idle",
      metadata: { "paseo.assistantOwner": "personal-assistant", "paseo.assistantRole": "primary" },
    };
    const nativeRunning: AgentLike = {
      ...nativeRoot,
      id: "ag-sub-run",
      workspaceId: "ws-work",
      parentAgentId: "ag-root",
      provider: "codex",
      status: "running",
      title: "执行单测",
      metadata: {},
    };
    const nativePending: AgentLike = {
      ...nativeRoot,
      id: "ag-sub-perm",
      workspaceId: "ws-work",
      parentAgentId: "ag-root",
      provider: "codex",
      status: "running",
      requiresAttention: true,
      attentionReason: "permission",
      title: "等待审批",
      metadata: {},
    };
    const nativeStateWithDuplicates = resolvePersonalAssistantState({
      agents: [nativeRoot, nativeRunning, nativeRunning, nativePending, nativePending],
      workspaces: [],
      currentHostId: "host-a",
    });
    assert.equal(nativeStateWithDuplicates.runningCount, 1);
    assert.equal(nativeStateWithDuplicates.pendingConfirmCount, 1);

    const openedTargets: Array<{ target: OpenTarget; hostId?: string }> = [];
    const viewA = mountSection(
      { installState: "ready", summary: makeBaseSummary(), hostId: "host-a" },
      (target, hostId) => openedTargets.push({ target, hostId }),
      { state: nativeStateWithDuplicates, width: 340 },
    );
    const inboxBtnA = viewA.findByTestId("sidebar-assistant-inbox");
    assert.ok(inboxBtnA, "态 A 必须渲染待办胶囊");
    assert.equal(inboxBtnA.props.accessibilityLabel, "待我处理 3");
    assert.equal(viewA.getTexts().includes("值守中"), true);

    // 原生子任务指示器与余光外部待办计数严格隔离、绝不相加重复计数
    const nativeRunningBadge = viewA.findByTestId("child-running");
    const nativePendingBadge = viewA.findByTestId("child-pending");
    assert.equal(nativeRunningBadge?.props.accessibilityLabel, "1 个子任务运行中");
    assert.equal(nativePendingBadge?.props.accessibilityLabel, "1 个待确认");
    assert.equal(collectTexts(inboxBtnA).join(""), "待我处理 3");

    // 4a-narrow. 态 E（窄 290px）：收窄为「待办 3」且原生子任务计数不变
    const viewE = mountSection(
      { installState: "ready", summary: makeBaseSummary(), hostId: "host-a" },
      (target, hostId) => openedTargets.push({ target, hostId }),
      { state: nativeStateWithDuplicates, width: 290 },
    );
    assert.equal(viewE.findByTestId("sidebar-assistant-inbox")?.props.accessibilityLabel, "待办 3");
    assert.equal(viewE.findByTestId("child-running")?.props.accessibilityLabel, "1 个子任务运行中");
    assert.equal(viewE.findByTestId("child-pending")?.props.accessibilityLabel, "1 个待确认");

    // 点击打开「待我处理」弹层
    (inboxBtnA.props.onPress as () => void)();
    assert.ok(viewA.findByTestId("sidebar-assistant-sources-strip"), "必须渲染顶部动态来源健康条");
    const chatSourceChip = viewA.findByTestId("sidebar-assistant-source-source-chat");
    assert.ok(chatSourceChip);
    assert.equal(collectTexts(chatSourceChip).join("").includes("接收 "), true);
    assert.equal(collectTexts(chatSourceChip).join("").includes("审批 "), true);
    assert.ok(viewA.findByTestId("sidebar-assistant-source-source-tracker"));
    assert.equal(viewA.findByTestId("sidebar-assistant-degraded-banner"), undefined);
    assert.equal(viewA.getTexts().includes("待我决策 2"), true);
    assert.equal(viewA.getTexts().includes("进行中 1"), true);
    assert.equal(viewA.getTexts().includes("低打扰发现 1"), true);
    assert.equal(viewA.getTexts().includes("不覆盖原生任务与审批计数"), true);
    assert.ok(viewA.findByTestId("sidebar-assistant-bucket-waiting-decision"));
    assert.ok(viewA.findByTestId("sidebar-assistant-bucket-in-progress"));
    assert.ok(viewA.findByTestId("sidebar-assistant-bucket-discoveries"));
    assert.equal(viewA.getTexts().includes("重开 ×2"), true);
    assert.equal(viewA.getTexts().includes("不计待办"), true);

    // 非法 javascript: 条目必须退化为非可点击 View（不渲染为 Pressable）
    const unsafeNode = viewA.findByTestId("assistant-item-source-tracker-m-unsafe");
    assert.ok(unsafeNode);
    assert.equal(unsafeNode.type, "View", "非法协议 openTarget 绝不允许渲染为可点击 Pressable");

    // 合法条目点击触发 onOpenAssistantTarget 并携带 hostId
    const safeNode = viewA.findByTestId("assistant-item-source-chat-m-1");
    assert.ok(safeNode);
    assert.equal(safeNode.type, "Pressable");
    (safeNode.props.onPress as () => void)();
    assert.equal(openedTargets.length, 1);
    assert.equal(openedTargets[0]?.hostId, "host-a");
    assert.equal(openedTargets[0]?.target.kind, "plugin_screen");

    // 重新打开弹层，验证底部动态 defaultOpenTarget 入口
    (viewA.findByTestId("sidebar-assistant-inbox")!.props.onPress as () => void)();
    const detailsBtn = viewA.findByTestId("sidebar-assistant-details");
    assert.ok(detailsBtn, "配置 defaultOpenTarget 时必须渲染底部动态跳转按钮");
    assert.equal(collectTexts(detailsBtn).join(""), "打开余光工作台");
    (detailsBtn.props.onPress as () => void)();
    assert.equal(openedTargets.length, 2);

    // 4a-invalid-targets. 非法 plugin_screen / agent_session / 缺 hostId / 非法 defaultOpenTarget 均回退只读 View
    const invalidTargetsSummary = makeBaseSummary({
      defaultOpenTarget: {
        kind: "plugin_screen",
        pluginId: "../evil",
        screenId: "home",
        label: "非法工作台",
      },
      waitingDecision: [
        {
          ...makeBaseSummary().waitingDecision[0]!,
          matterId: "m-bad-plugin",
          openTarget: {
            kind: "plugin_screen",
            pluginId: "a/b",
            screenId: "home",
            label: "穿越插件",
          },
        },
        {
          ...makeBaseSummary().waitingDecision[0]!,
          matterId: "m-valid-plugin",
          openTarget: {
            kind: "plugin_screen",
            pluginId: "paseo-yuguang",
            screenId: "detail",
            label: "需 hostId",
          },
        },
      ],
      inProgress: [
        {
          ...makeBaseSummary().inProgress[0]!,
          matterId: "m-bad-agent",
          openTarget: {
            kind: "agent_session",
            agentId: "../escape",
            label: "穿越会话",
          },
        },
      ],
      discoveries: [
        {
          ...makeBaseSummary().discoveries[0]!,
          matterId: "d-safe-url",
          openTarget: {
            kind: "external_url",
            url: "https://tracker.example.com/fyi/1",
            label: "安全外链",
          },
        },
      ],
    });
    const viewInvalid = mountSection(
      { installState: "ready", summary: invalidTargetsSummary },
      (target, hostId) => openedTargets.push({ target, hostId }),
      { state: NO_HOST_ASSISTANT_STATE, width: 340 },
    );
    (viewInvalid.findByTestId("sidebar-assistant-inbox")!.props.onPress as () => void)();
    assert.equal(viewInvalid.findByTestId("assistant-item-source-chat-m-bad-plugin")?.type, "View");
    assert.equal(viewInvalid.findByTestId("assistant-item-source-chat-m-valid-plugin")?.type, "View");
    assert.equal(viewInvalid.findByTestId("assistant-item-source-tracker-m-bad-agent")?.type, "View");
    assert.equal(viewInvalid.findByTestId("assistant-item-source-chat-d-safe-url")?.type, "Pressable");
    assert.equal(viewInvalid.findByTestId("sidebar-assistant-details"), undefined);
    assert.equal(
      viewInvalid.getTexts().includes("当前为通用只读摘要，来源未配置外部跳转入口"),
      true,
    );

    // 4b. 态 B：trustworthyZero === true 显示绿色「无待办」与空态说明，无 defaultOpenTarget 时显示通用只读说明
    const zeroSummary = makeBaseSummary({
      availability: "empty",
      trustworthyZero: true,
      defaultOpenTarget: undefined,
      counts: { waitingDecision: 0, inProgress: 0, todoTotal: 0, discoveryCount: 0, doneCount: 1 },
      waitingDecision: [],
      inProgress: [],
      discoveries: [],
    });
    const viewB = mountSection(
      { installState: "ready", summary: zeroSummary, hostId: "host-a" },
      (target, hostId) => openedTargets.push({ target, hostId }),
      { width: 340 },
    );
    const inboxBtnB = viewB.findByTestId("sidebar-assistant-inbox");
    assert.ok(inboxBtnB);
    assert.equal(inboxBtnB.props.accessibilityLabel, "无待办");
    (inboxBtnB.props.onPress as () => void)();
    assert.ok(viewB.findByTestId("sidebar-assistant-empty-zero"));
    assert.equal(viewB.findByTestId("sidebar-assistant-details"), undefined);
    assert.equal(viewB.getTexts().includes("当前为通用只读摘要，来源未配置外部跳转入口"), true);

    // 4c. 态 C：降级态渲染琥珀色「待核对」/「待核对 · 3」与显式降级横幅，绝不冒充 0
    const viewC = mountSection(
      {
        installState: "ready",
        summary: makeBaseSummary({
          availability: "stale",
          trustworthyZero: false,
          degradedReasons: ["source-chat 连接超时"],
          counts: { waitingDecision: 0, inProgress: 0, todoTotal: 0, discoveryCount: 0, doneCount: 0 },
          waitingDecision: [],
          inProgress: [],
          discoveries: [],
        }),
        hostId: "host-a",
      },
      undefined,
      { width: 340 },
    );
    const inboxBtnC = viewC.findByTestId("sidebar-assistant-inbox");
    assert.ok(inboxBtnC);
    assert.equal(inboxBtnC.props.accessibilityLabel, "待核对");
    (inboxBtnC.props.onPress as () => void)();
    const banner = viewC.findByTestId("sidebar-assistant-degraded-banner");
    assert.ok(banner, "降级态必须渲染显式降级横幅");
    assert.equal(collectTexts(banner).join(" ").includes("source-chat 连接超时"), true);
    assert.equal(viewC.findByTestId("sidebar-assistant-empty-zero"), undefined, "降级态严禁渲染无待办空态");

    // 4d. 态 D：not_installed 无感降级，隐藏待办胶囊与值守点，但保留原生新建会话能力
    const viewD = mountSection({ installState: "not_installed", summary: null }, undefined, { width: 340 });
    assert.equal(viewD.findByTestId("sidebar-assistant-inbox"), undefined);
    assert.equal(viewD.getTexts().includes("值守中"), false);
    assert.ok(viewD.findByTestId("sidebar-assistant-new-session-btn"), "未安装余光时仍必须保留原生新建会话入口");
  });
});
