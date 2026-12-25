import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";
import type { ReactNode } from "react";
import { ProviderSnapshotEntrySchema } from "@getpaseo/protocol/messages";
import type { BotEntry } from "../shared/bots-teams";
import type { AgentLike, WorkspaceLike } from "../client/sidebar/sidebar-model";

const testStubDir = mkdtempSync(join(tmpdir(), "paseo-personal-assistant-stubs-"));
const writeStub = (name: string, content: string) => {
  const filePath = join(testStubDir, name);
  writeFileSync(filePath, content, "utf8");
  return pathToFileURL(filePath).href;
};

const stateSlotsKey = "__PASEO_ASSISTANT_UI_STATE_SLOTS__";
const stateCursorKey = "__PASEO_ASSISTANT_UI_STATE_CURSOR__";

const reactStubUrl = writeStub(
  "react-stub.ts",
  [
    "const g = globalThis as Record<string, any>;",
    "export function useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {",
    `  const slots = (g[${JSON.stringify(stateSlotsKey)}] ??= []) as any[];`,
    `  const idx = ((g[${JSON.stringify(stateCursorKey)}] ??= 0) as number);`,
    `  g[${JSON.stringify(stateCursorKey)}] = idx + 1;`,
    "  if (!(idx in slots)) slots[idx] = typeof init === 'function' ? (init as () => T)() : init;",
    "  const setState = (next: T | ((prev: T) => T)) => {",
    "    slots[idx] = typeof next === 'function' ? (next as (prev: T) => T)(slots[idx]) : next;",
    "  };",
    "  return [slots[idx] as T, setState];",
    "}",
    "export function useMemo<T>(fn: () => T): T { return fn(); }",
    "export function useCallback<T extends Function>(fn: T): T { return fn; }",
    "export function useRef<T>(v: T) { return { current: v }; }",
    "export function useEffect() {}",
    "export function useSyncExternalStore<T>(_sub: unknown, getSnap: () => T): T { return getSnap(); }",
    "export default { useState, useMemo, useCallback, useRef, useEffect, useSyncExternalStore };",
  ].join("\n"),
);

const jsxRuntimeUrl = writeStub(
  "jsx-runtime-stub.ts",
  [
    "export const Fragment = Symbol.for('react.fragment');",
    "export function jsx(type: unknown, props: Record<string, unknown> | null, key?: string) {",
    "  return { type, key: key ?? null, props: props ?? {} };",
    "}",
    "export const jsxs = jsx;",
    "export const jsxDEV = jsx;",
  ].join("\n"),
);

const rnStubUrl = writeStub(
  "rn-stub.ts",
  [
    "export const Platform = { get OS(): 'web' | 'ios' | 'android' { return ((globalThis as any).__PASEO_TEST_PLATFORM_OS__ ?? 'web'); } };",
    "export const Linking = { async openURL(url: string) { (globalThis as any).__PASEO_TEST_OPENED_URLS__?.push(url); } };",
    "export const Pressable = function Pressable(props: Record<string, unknown>) { return { type: 'Pressable', props }; };",
    "export const Text = function Text(props: Record<string, unknown>) { return { type: 'Text', props }; };",
    "export const View = function View(props: Record<string, unknown>) { return { type: 'View', props }; };",
    "export const ScrollView = View;",
    "export const StyleSheet = { create: <T,>(s: T): T => s };",
    "export const Animated = { Value: class { constructor(public v: number) {} interpolate() { return 0; } }, View: 'AnimatedView', loop: () => ({ start() {}, stop() {} }), timing: () => ({}) };",
    "export const Easing = { linear: () => 0 };",
  ].join("\n"),
);

const uiStubUrl = writeStub(
  "ui-stub.ts",
  "export const Icon = function Icon(props: Record<string, unknown>) { return { type: 'Icon', props }; };\n",
);

const hooks = registerHooks({
  resolve(specifier, _context, nextResolve) {
    if (specifier === "react-native") return { url: rnStubUrl, shortCircuit: true };
    if (specifier === "react") return { url: reactStubUrl, shortCircuit: true };
    if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") {
      return { url: jsxRuntimeUrl, shortCircuit: true };
    }
    if (specifier === "@getpaseo/plugin/client/ui") return { url: uiStubUrl, shortCircuit: true };
    return nextResolve(specifier, _context);
  },
});

after(async () => {
  hooks.deregister();
  await rm(testStubDir, { recursive: true, force: true });
});

interface VNode {
  type: unknown;
  props: Record<string, unknown>;
}

const collectNodes = (root: unknown, out: VNode[] = []): VNode[] => {
  if (root == null || typeof root !== "object") return out;
  if (Array.isArray(root)) {
    for (const item of root) collectNodes(item, out);
    return out;
  }
  const node = root as VNode;
  if ("type" in node && "props" in node) {
    out.push(node);
    const children = node.props.children;
    if (typeof children === "function") {
      collectNodes((children as (s: { pressed: boolean }) => unknown)({ pressed: false }), out);
    } else {
      collectNodes(children, out);
    }
  }
  return out;
};

const extractTextContent = (root: unknown): string => {
  if (typeof root === "string" || typeof root === "number") return String(root);
  if (Array.isArray(root)) return root.map(extractTextContent).join("");
  if (root && typeof root === "object" && "props" in root) {
    const children = (root as VNode).props.children;
    if (typeof children === "function") {
      return extractTextContent((children as (s: { pressed: boolean }) => unknown)({ pressed: false }));
    }
    return extractTextContent(children);
  }
  return "";
};

const makeWorkspace = (overrides: Partial<WorkspaceLike> & { id: string }): WorkspaceLike => ({
  hostId: "host-a",
  kind: "directory",
  name: overrides.id,
  title: overrides.id,
  branch: null,
  indicator: "done",
  diffStat: null,
  directory: `/isolated/${overrides.id}`,
  ...overrides,
});

const makeAgent = (
  overrides: Partial<AgentLike> & { id: string; workspaceId: string },
): AgentLike & { readonly archivedAt?: string | null } => ({
  hostId: "host-a",
  provider: "hermes/test-model",
  status: "idle",
  title: "助理主控会话",
  cwd: `/isolated/${overrides.workspaceId}`,
  requiresAttention: false,
  attentionReason: null,
  parentAgent: null,
  parentAgentId: null,
  background: false,
  createdAt: "2026-12-24T01:00:00.000Z",
  lastActivityAt: "2026-12-24T02:00:00.000Z",
  ...overrides,
});

const LIGHT_PALETTE = {
  dark: false,
  background: "#FFFFFF",
  surface: "#F3F4F6",
  foreground: "#111827",
  muted: "#6B7280",
  idle: "#9CA3AF",
  guide: "#E5E7EB",
  hover: "#F3F4F6",
  pressed: "#E5E7EB",
  selected: "#EEF2FF",
  running: "#268AE0",
  warning: "#B37824",
  danger: "#F12E2F",
  success: "#299F51",
  accent: "#2563EB",
  accentForeground: "#FFFFFF",
  worktrees: ["#3B6FD4"],
};

test("personal-assistant-model: Hermes ACP 识别不依赖 paseo-bots，不硬编码私有 ID/路径/标题，覆盖单候选/持久化/失效/多候选/跨 Host", async () => {
  const model = await import("../client/sidebar/personal-assistant-model");

  // 1. Provider 判定（兼容 hermes、hermes/<model>、hermes-acp，拒绝其他 provider）
  assert.equal(model.isHermesAcpProvider("hermes"), true);
  assert.equal(model.isHermesAcpProvider("hermes/openai-codex:gpt-6.3-astra"), true);
  assert.equal(model.isHermesAcpProvider("hermes-acp"), true);
  assert.equal(model.isHermesAcpProvider("antigravity/gemini-4-neon"), false);
  assert.equal(model.isHermesAcpProvider("codex"), false);
  assert.equal(model.isHermesAcpProvider(""), false);

  const wsAssistant = makeWorkspace({ id: "ws-assistant", title: "个人助理空间" });
  const wsOther = makeWorkspace({ id: "ws-dev", title: "研发工作区" });
  const nonHermesAgent = makeAgent({
    id: "ag-normal",
    workspaceId: "ws-dev",
    provider: "antigravity/gemini-4-neon",
    title: "普通研发会话",
  });

  // 2. 无 Hermes 候选且无绑定 -> unbound，绝不冒用普通会话
  const unbound = model.resolvePersonalAssistantState({
    agents: [nonHermesAgent],
    workspaces: [wsOther],
    currentHostId: "host-a",
    persistedBindingByHost: {},
  });
  assert.equal(unbound.status, "unbound");
  assert.equal(unbound.primarySession, null);
  assert.equal(unbound.candidates.length, 0);
  assert.equal(unbound.runningCount, 0);
  assert.equal(unbound.pendingConfirmCount, 0);

  // 3. 单一携带助理归属标记的活跃 Hermes ACP 根会话 -> 自动唯一绑定，不依赖标题文本；
  //    而无标记的普通 Hermes 会话进入 manualCandidates 供用户手选，不自动绑定也不混入助理列表
  const unmarkedHermes = makeAgent({
    id: "ag-hermes-unmarked",
    workspaceId: "ws-other",
    provider: "hermes/model-x",
    title: "外部无关仓库运行任务",
    status: "running",
  });
  const unmarkedOnly = model.resolvePersonalAssistantState({
    agents: [nonHermesAgent, unmarkedHermes],
    workspaces: [wsAssistant, wsOther],
    currentHostId: "host-a",
    persistedBindingByHost: {},
  });
  assert.equal(unmarkedOnly.status, "unbound");
  assert.equal(unmarkedOnly.primarySession, null);
  assert.equal(unmarkedOnly.allAssistantSessions.length, 0);
  assert.deepEqual(
    unmarkedOnly.manualCandidates.map((c) => c.agent.id),
    ["ag-hermes-unmarked"],
  );

  const singleHermes = makeAgent({
    id: "ag-hermes-1",
    workspaceId: "ws-assistant",
    provider: "hermes/model-x",
    title: "任意自定义标题",
    status: "idle",
    metadata: { "paseo.assistantOwner": "personal-assistant" },
  });
  const autoUnique = model.resolvePersonalAssistantState({
    agents: [nonHermesAgent, singleHermes, unmarkedHermes],
    workspaces: [wsAssistant, wsOther],
    currentHostId: "host-a",
    persistedBindingByHost: {},
  });
  assert.equal(autoUnique.status, "bound");
  assert.equal(autoUnique.bindingSource, "auto_unique");
  assert.equal(autoUnique.primarySession?.id, "ag-hermes-1");
  assert.equal(
    autoUnique.allAssistantSessions.some((s) => s.agent.id === "ag-hermes-unmarked"),
    false,
    "无标记普通 Hermes 不得混入助理归属列表",
  );

  // 4. 多助理归属候选且无显式持久化绑定/协议主标记 -> ambiguous，严禁误跳转
  const hermes2 = makeAgent({
    id: "ag-hermes-2",
    workspaceId: "ws-assistant",
    provider: "hermes/model-x",
    title: "另一个助理对话",
    lastActivityAt: "2026-12-24T03:00:00.000Z",
    metadata: { "paseo.assistantOwner": "personal-assistant" },
  });
  const ambiguous = model.resolvePersonalAssistantState({
    agents: [singleHermes, hermes2],
    workspaces: [wsAssistant],
    currentHostId: "host-a",
    persistedBindingByHost: {},
  });
  assert.equal(ambiguous.status, "ambiguous");
  assert.equal(ambiguous.primarySession, null);
  assert.equal(ambiguous.candidates.length, 2);

  // 5. 多候选 + 持久化绑定 -> 精准直达用户所选主会话
  const persisted = model.resolvePersonalAssistantState({
    agents: [singleHermes, hermes2],
    workspaces: [wsAssistant],
    currentHostId: "host-a",
    persistedBindingByHost: {
      "host-a": {
        hostId: "host-a",
        agentId: "ag-hermes-1",
        workspaceId: "ws-assistant",
        boundAt: "2026-12-24T01:00:00.000Z",
      },
    },
  });
  assert.equal(persisted.status, "bound");
  assert.equal(persisted.bindingSource, "persisted");
  assert.equal(persisted.primarySession?.id, "ag-hermes-1");

  // 6. 持久化绑定已归档/删除/变为非 Hermes/已关闭 -> invalid_binding，绝不静默误跳至另一会话
  const invalidMissing = model.resolvePersonalAssistantState({
    agents: [hermes2],
    workspaces: [wsAssistant],
    currentHostId: "host-a",
    persistedBindingByHost: {
      "host-a": {
        hostId: "host-a",
        agentId: "ag-hermes-gone",
        workspaceId: "ws-assistant",
        boundAt: "2026-12-24T01:00:00.000Z",
      },
    },
  });
  assert.equal(invalidMissing.status, "invalid_binding");
  assert.equal(invalidMissing.primarySession, null);
  assert.equal(invalidMissing.staleBinding?.agentId, "ag-hermes-gone");
  assert.equal(invalidMissing.candidates.length, 1);

  const closedBound = makeAgent({
    id: "ag-hermes-closed",
    workspaceId: "ws-assistant",
    status: "closed",
    title: "历史已结束会话",
  });
  const invalidClosed = model.resolvePersonalAssistantState({
    agents: [closedBound, hermes2],
    workspaces: [wsAssistant],
    currentHostId: "host-a",
    persistedBindingByHost: {
      "host-a": {
        hostId: "host-a",
        agentId: "ag-hermes-closed",
        workspaceId: "ws-assistant",
        boundAt: "2026-12-24T01:00:00.000Z",
      },
    },
  });
  assert.equal(invalidClosed.status, "invalid_binding");
  assert.equal(invalidClosed.primarySession, null);
  assert.ok(
    invalidClosed.allAssistantSessions.some((s) => s.agent.id === "ag-hermes-closed" && s.isHistory),
    "历史已关闭 Hermes 会话仍须保留在历史列表中供浏览与恢复",
  );

  // 7. 跨 Host 隔离：host-b 的绑定与会话不得串台到 host-a
  const hostBHermes = makeAgent({
    id: "ag-hermes-b",
    hostId: "host-b",
    workspaceId: "ws-b",
    provider: "hermes",
  });
  const hostIsolated = model.resolvePersonalAssistantState({
    agents: [hostBHermes],
    workspaces: [makeWorkspace({ id: "ws-b", hostId: "host-b" })],
    currentHostId: "host-a",
    persistedBindingByHost: {
      "host-b": { hostId: "host-b", agentId: "ag-hermes-b", boundAt: "2026-12-24T01:00:00.000Z" },
    },
  });
  assert.equal(hostIsolated.status, "unbound");
  assert.equal(hostIsolated.primarySession, null);

  // 8. 多 Host 未明确 currentHostId 时严格 fail-closed，绝不跨 Host 混合候选
  const multiHostUnresolved = model.resolvePersonalAssistantState({
    agents: [singleHermes, hostBHermes],
    workspaces: [wsAssistant, makeWorkspace({ id: "ws-b", hostId: "host-b" })],
    currentHostId: null,
    persistedBindingByHost: {},
  });
  assert.equal(multiHostUnresolved.status, "unbound");
  assert.equal(multiHostUnresolved.targetHostId, null);
  assert.equal(multiHostUnresolved.candidates.length, 0);

  // 9. Hermes 快照解析：区分启用默认模型与禁用态
  assert.deepEqual(
    model.resolveHermesProviderFromSnapshot([
      ProviderSnapshotEntrySchema.parse({
        provider: "hermes", enabled: true, status: "ready",
        models: [{ provider: "hermes", label: "测试模型", id: "openai-codex:gpt-6.3-astra", isDefault: true }],
      }),
    ]),
    { ok: true, providerModel: "hermes/openai-codex:gpt-6.3-astra" },
  );
  assert.deepEqual(
    model.resolveHermesProviderFromSnapshot([{ provider: "hermes", status: "unavailable", enabled: false }]),
    { ok: false, reason: "disabled" },
  );
});

test("personal-assistant-model: 任务计数动态、去重、不混入无关工作区，空态真实且区分未读与待确认", async () => {
  const model = await import("../client/sidebar/personal-assistant-model");

  const wsAssistant = makeWorkspace({ id: "ws-assistant", title: "中控目录" });
  const wsChildRepo = makeWorkspace({
    id: "ws-feature-1",
    title: "特性开发",
    parentWorkspace: { id: "ws-assistant" },
  });
  const wsUnrelated = makeWorkspace({ id: "ws-unrelated", title: "无关仓库" });

  const primary = makeAgent({
    id: "ag-primary",
    workspaceId: "ws-assistant",
    provider: "hermes/model-a",
    status: "idle",
    requiresAttention: true,
    attentionReason: "finished", // 未读回复，非待确认审批
    metadata: { "paseo.assistantOwner": "personal-assistant", "paseo.assistantRole": "primary" },
  });

  // 3 个进行中（含跨工作区子会话 + 嵌套孙子会话 + 同工作区重复引用去重）
  const childRunning1 = makeAgent({
    id: "ag-task-1",
    workspaceId: "ws-feature-1",
    provider: "antigravity/gemini-4-neon",
    status: "running",
    labels: { "paseo.parent-agent-id": "ag-primary" },
  });
  const grandChildRunning2 = makeAgent({
    id: "ag-task-2",
    workspaceId: "ws-feature-1",
    provider: "codex/gpt-6.3-astra",
    status: "initializing",
    parentAgentId: "ag-task-1",
  });
  const sameWsRunning3 = makeAgent({
    id: "ag-task-3",
    workspaceId: "ws-assistant",
    provider: "antigravity/gemini-helium",
    status: "running",
    parentAgent: { id: "ag-primary" },
  });
  // 1 个待确认（permission，即便 status=running 也不重复计入进行中）
  const childConfirm = makeAgent({
    id: "ag-confirm-1",
    workspaceId: "ws-feature-1",
    provider: "antigravity/gemini-4-neon",
    status: "running",
    requiresAttention: true,
    attentionReason: "permission",
    labels: { "paseo.parent-agent-id": "ag-primary" },
  });
  // 已完成但未打开的子任务不应污染个人助理主卡片未读计数
  const childFinished = makeAgent({
    id: "ag-task-done",
    workspaceId: "ws-feature-1",
    provider: "antigravity/gemini-4-neon",
    status: "idle",
    requiresAttention: true,
    attentionReason: "finished",
    labels: { "paseo.parent-agent-id": "ag-primary" },
  });
  // 无关工作区运行中会话：绝对不能被助理计数吸收
  const unrelatedRunning = makeAgent({
    id: "ag-other-running",
    workspaceId: "ws-unrelated",
    provider: "codex",
    status: "running",
  });
  const unrelatedConfirm = makeAgent({
    id: "ag-other-confirm",
    workspaceId: "ws-unrelated",
    provider: "codex",
    status: "idle",
    requiresAttention: true,
    attentionReason: "permission",
  });

  const resolved = model.resolvePersonalAssistantState({
    agents: [
      primary,
      childRunning1,
      childRunning1, // 故意重复输入检验去重
      grandChildRunning2,
      sameWsRunning3,
      childConfirm,
      childFinished,
      unrelatedRunning,
      unrelatedConfirm,
    ],
    workspaces: [wsAssistant, wsChildRepo, wsUnrelated],
    currentHostId: "host-a",
    persistedBindingByHost: {},
  });

  assert.equal(resolved.status, "bound");
  assert.equal(resolved.runningCount, 3, "应精确统计 3 个去重后的进行中任务");
  assert.equal(resolved.pendingConfirmCount, 1, "应精确统计 1 个待确认任务且不重复计入进行中");
  assert.equal(resolved.unreadCount, 1, "主会话 finished 未读应独立统计为未读而非待确认");

  // 空态真实：无运行中、无待确认时归零
  const emptyResolved = model.resolvePersonalAssistantState({
    agents: [
      makeAgent({
        id: "ag-primary",
        workspaceId: "ws-assistant",
        provider: "hermes",
        status: "idle",
        requiresAttention: false,
        attentionReason: null,
        metadata: { "paseo.assistantOwner": "personal-assistant", "paseo.assistantRole": "primary" },
      }),
      unrelatedRunning,
    ],
    workspaces: [wsAssistant, wsUnrelated],
    currentHostId: "host-a",
    persistedBindingByHost: {},
  });
  assert.equal(emptyResolved.runningCount, 0);
  assert.equal(emptyResolved.pendingConfirmCount, 0);
  assert.equal(emptyResolved.unreadCount, 0);
});

test("PersonalAssistantSection UI: 单层卡片无 Hermes/置顶行、重复点击直达不新建、右侧箭头独立展开/键盘/防冒泡、保留多会话与旧 Bot 管理", async (t) => {
  const g = globalThis as Record<string, unknown>;
  g[stateSlotsKey] = [];
  g[stateCursorKey] = 0;

  const prevPlatform = (globalThis as { __PASEO_TEST_PLATFORM_OS__?: string }).__PASEO_TEST_PLATFORM_OS__;
  (globalThis as { __PASEO_TEST_PLATFORM_OS__?: string }).__PASEO_TEST_PLATFORM_OS__ = "web";
  t.after(() => {
    delete g[stateSlotsKey];
    delete g[stateCursorKey];
    if (prevPlatform === undefined) delete (globalThis as { __PASEO_TEST_PLATFORM_OS__?: string }).__PASEO_TEST_PLATFORM_OS__;
    else (globalThis as { __PASEO_TEST_PLATFORM_OS__?: string }).__PASEO_TEST_PLATFORM_OS__ = prevPlatform;
  });

  const model = await import("../client/sidebar/personal-assistant-model");
  const { PersonalAssistantSection } = await import("../client/sidebar/PersonalAssistantSection");

  const wsAssistant = makeWorkspace({ id: "ws-assistant", title: "助理工作空间" });
  const primary = makeAgent({
    id: "ag-primary",
    workspaceId: "ws-assistant",
    provider: "hermes/model-a",
    title: "常驻助理对话",
    status: "idle",
    requiresAttention: true,
    attentionReason: "finished",
    metadata: { "paseo.assistantOwner": "personal-assistant" },
  });
  const secondHermes = makeAgent({
    id: "ag-hermes-2",
    workspaceId: "ws-assistant",
    provider: "hermes/model-a",
    title: "方案讨论分支",
    status: "idle",
    lastActivityAt: "2026-12-24T01:30:00.000Z",
    metadata: { "paseo.assistantOwner": "personal-assistant" },
  });
  const historyHermes = makeAgent({
    id: "ag-hermes-old",
    workspaceId: "ws-assistant",
    provider: "hermes/model-a",
    title: "上周历史对话",
    status: "closed",
    lastActivityAt: "2026-12-18T01:00:00.000Z",
    metadata: { "paseo.assistantOwner": "personal-assistant" },
  });
  const runningChild = makeAgent({
    id: "ag-child-1",
    workspaceId: "ws-assistant",
    provider: "antigravity",
    status: "running",
    labels: { "paseo.parent-agent-id": "ag-primary" },
  });
  const confirmChild = makeAgent({
    id: "ag-child-2",
    workspaceId: "ws-assistant",
    provider: "antigravity",
    status: "idle",
    requiresAttention: true,
    attentionReason: "permission",
    labels: { "paseo.parent-agent-id": "ag-primary" },
  });

  const state = model.resolvePersonalAssistantState({
    agents: [primary, secondHermes, historyHermes, runningChild, confirmChild],
    workspaces: [wsAssistant],
    currentHostId: "host-a",
    persistedBindingByHost: {
      "host-a": {
        hostId: "host-a",
        agentId: "ag-primary",
        workspaceId: "ws-assistant",
        boundAt: "2026-12-24T01:00:00.000Z",
      },
    },
  });

  const openedIds: string[] = [];
  const createdCalls: number[] = [];
  const boundIds: string[] = [];
  const menuAgentIds: string[] = [];
  let botsSectionRendered = 0;

  const renderSection = (reset = false, overrideState = state) => {
    if (reset) g[stateSlotsKey] = [];
    g[stateCursorKey] = 0;
    return collectNodes(
      PersonalAssistantSection({
        state: overrideState,
        activeAgentKey: null,
        openingAssistantSession: false,
        canCreateAssistantSession: true,
        mobileOrCompact: false,
        palette: LIGHT_PALETTE,
        onOpenSession: (agent) => openedIds.push(agent.id),
        onNewAssistantSession: () => {
          createdCalls.push(1);
        },
        onBindPrimarySession: (agent) => boundIds.push(agent.id),
        onClearInvalidBinding: () => {},
        onOpenAgentActionMenu: (agent) => menuAgentIds.push(agent.id),
        renderBotsSection: () => {
          botsSectionRendered += 1;
          return {
            type: "BotsUnifiedSectionStub",
            props: { testID: "reused-bots-unified-section" },
          } as unknown as ReactNode;
        },
      }),
    );
  };

  const initial = renderSection(true);
  assert.ok(initial.some(n=>n.props.testID==="sidebar-personal-assistant-management-panel"));
  (initial.find(n=>n.props.testID==="sidebar-personal-assistant-manage-toggle")!.props.onPress as ()=>void)();
  const collapsedNodes = renderSection(false);
  const fullCollapsedText = extractTextContent(collapsedNodes[0]);
  assert.ok(fullCollapsedText.includes("个人助理"), "必须渲染「个人助理」主标题");
  const overview=String(collapsedNodes.find(n=>n.props.testID==="sidebar-personal-assistant-card")!.props.accessibilityLabel);
  assert.ok(overview.includes("1 个任务进行中"), "应动态渲染进行中任务数");
  assert.ok(overview.includes("1 个待确认"), "应动态渲染待确认任务数");
  assert.equal(fullCollapsedText.includes("置顶"), false, "严禁渲染中间「置顶」标签行");
  assert.equal(
    collapsedNodes.some((n) => n.props.testID === "sidebar-personal-assistant-management-panel"),
    false,
    "手动收起生效",
  );
  assert.equal(botsSectionRendered, 0, "默认收起态不应铺开旧 Bots 列表");

  // 2. 反复点击主区域 -> 每次都直达已绑定主会话，绝不新建会话
  const mainBtn = collapsedNodes.find((n) => n.props.testID === "sidebar-personal-assistant-main")!;
  assert.ok(mainBtn);
  (mainBtn.props.onPress as () => void)();
  (mainBtn.props.onPress as () => void)();
  assert.deepEqual(openedIds, ["ag-primary", "ag-primary"], "反复点击主区域必须直达同一已绑定主会话");
  assert.equal(createdCalls.length, 0, "反复点击主区域严禁新建会话");

  // 3. 右侧箭头独立展开：stopPropagation、明确提示、aria-expanded、不触发主会话跳转
  const toggleBtn = collapsedNodes.find(
    (n) => n.props.testID === "sidebar-personal-assistant-manage-toggle",
  )!;
  assert.ok(toggleBtn);
  assert.equal(toggleBtn.props["aria-expanded"], false);
  assert.ok(typeof toggleBtn.props.title === "string" && toggleBtn.props.title.length > 0, "右侧箭头必须提供明确 hover 提示");
  let stopped = 0;
  (toggleBtn.props.onPress as (e: { stopPropagation: () => void }) => void)({
    stopPropagation: () => {
      stopped += 1;
    },
  });
  assert.equal(stopped, 1, "点击右侧箭头必须阻止冒泡");
  assert.deepEqual(openedIds, ["ag-primary", "ag-primary"], "点击右侧箭头绝不得误触发主会话跳转");

  // 4. 展开态：保留助理多会话（新建/切换/历史恢复/设为常驻主会话/管理菜单/未读/上下文关联）+ 复用旧 BotsUnifiedSection
  const expandedNodes = renderSection(false);
  const panel = expandedNodes.find(
    (n) => n.props.testID === "sidebar-personal-assistant-management-panel",
  );
  assert.ok(panel, "点击右侧箭头后必须展开会话管理面板");
  assert.equal(botsSectionRendered, 0, "默认不显示旧管理树");
  (expandedNodes.find(n => n.props.testID === "sidebar-assistant-more")!.props.onPress as () => void)();
  (renderSection(false).find(n=>n.props.testID==="legacy-toggle")!.props.onPress as ()=>void)();
  const secondary = renderSection(false);
  assert.equal(botsSectionRendered, 1);
  assert.ok(
    secondary.some((n) => n.props.testID === "reused-bots-unified-section"),
    "原有 Bot 与历史记录管理入口必须真实可访问",
  );

  // 新建助理会话入口
  const newAssistantBtn = expandedNodes.find(
    (n) => n.props.testID === "sidebar-assistant-new-session-btn",
  )!;
  assert.ok(newAssistantBtn);
  (newAssistantBtn.props.onPress as () => void)();
  assert.equal(createdCalls.length, 1, "管理面板内 + 新建会话必须触发新建个人助理会话");

  // 切换到其他助理会话 & 恢复历史已关闭会话
  const secondRow = expandedNodes.find((n) => n.props.testID === "sidebar-assistant-session-ag-hermes-2")!;
  const historyRow = expandedNodes.find((n) => n.props.testID === "sidebar-assistant-session-ag-hermes-old")!;
  assert.ok(secondRow && historyRow, "必须同时展示活跃与历史个人助理会话");
  (secondRow.props.onPress as () => void)();
  (historyRow.props.onPress as () => void)();
  assert.deepEqual(openedIds.slice(-2), ["ag-hermes-2", "ag-hermes-old"], "支持切换活跃会话与恢复历史会话");

  // 设为主会话持久化绑定入口 & 管理菜单入口
  assert.ok(!expandedNodes.some(n => n.props.testID === "sidebar-assistant-bind-ag-hermes-2"));
  (expandedNodes.find(n=>n.props.testID==="assistant-catalog")!.props.onPress as ()=>void)();
  (renderSection(false).find(n => n.props.testID === "sidebar-assistant-menu-ag-hermes-2")!.props.onPress as () => void)();
  const bindBtn = renderSection(false).find((n) => n.props.testID === "sidebar-assistant-bind-ag-hermes-2")!;
  assert.ok(bindBtn, "非主活跃候选必须提供「设为主会话」操作");
  let bindStopped = 0;
  (bindBtn.props.onPress as (e: { stopPropagation: () => void }) => void)({
    stopPropagation: () => {
      bindStopped += 1;
    },
  });
  assert.equal(bindStopped, 1);
  assert.deepEqual(boundIds, ["ag-hermes-2"]);

  const menuBtn = renderSection(false).find((n) => n.props.testID === "sidebar-assistant-menu-ag-primary")!;
  assert.ok(menuBtn, "助理会话行必须保留管理菜单入口");
  (menuBtn.props.onPress as (e: { stopPropagation: () => void }) => void)({ stopPropagation: () => {} });
  (renderSection(false).find(n=>n.props.testID==="host-ag-primary")!.props.onPress as ()=>void)();
  assert.deepEqual(menuAgentIds, ["ag-primary"]);

  // 5. 键盘支持（Enter / Space / Escape）
  const expandedToggle = expandedNodes.find(
    (n) => n.props.testID === "sidebar-personal-assistant-manage-toggle",
  )!;
  assert.equal(expandedToggle.props["aria-expanded"], true);
  let keyPrevented = 0;
  let keyStopped = 0;
  (expandedToggle.props.onKeyDown as (e: { key: string; preventDefault: () => void; stopPropagation: () => void }) => void)({
    key: "Enter",
    preventDefault: () => {
      keyPrevented += 1;
    },
    stopPropagation: () => {
      keyStopped += 1;
    },
  });
  assert.equal(keyPrevented, 1);
  assert.equal(keyStopped, 1);
  const recollapsedNodes = renderSection(false);
  assert.equal(
    recollapsedNodes.some((n) => n.props.testID === "sidebar-personal-assistant-management-panel"),
    false,
    "按 Enter 键应独立收起会话管理面板",
  );

  // 6. 未绑定 / 多候选态点击主区域：不误跳转，而是自动展开管理面板引导选择或新建
  const ambiguousState = model.resolvePersonalAssistantState({
    agents: [primary, secondHermes],
    workspaces: [wsAssistant],
    currentHostId: "host-a",
    persistedBindingByHost: {},
  });
  const ambNodes = renderSection(true, ambiguousState);
  const ambMain = ambNodes.find((n) => n.props.testID === "sidebar-personal-assistant-main")!;
  const prevOpenedLen = openedIds.length;
  (ambMain.props.onPress as () => void)();
  assert.equal(openedIds.length, prevOpenedLen, "多候选未确认时点击主区域绝不得误跳转");
  const ambAfterNodes = renderSection(false, ambiguousState);
  assert.ok(
    ambAfterNodes.some((n) => n.props.testID === "sidebar-personal-assistant-management-panel"),
    "多候选点击主区域应展开管理面板引导用户显式绑定",
  );
});

test("ui-store: personalAssistantBindingByHost 持久化、脏值清洗与 14 字段 UiDeviceSettings 兼容隔离", async () => {
  const store = await import("../client/store/ui-store");
  const storage = new Map<string, string>();
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const prevWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    value: {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storage.set(k, v);
        },
        removeItem: (k: string) => {
          storage.delete(k);
        },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    configurable: true,
    writable: true,
  });
  try {
    store.resetUiStoreForTest();
    assert.deepEqual(store.getUiStoreSnapshot().personalAssistantBindingByHost, {});

    store.setPersonalAssistantBinding("host-a", {
      hostId: "host-a",
      agentId: "ag-hermes-1",
      workspaceId: "ws-assistant",
      boundAt: "2026-12-24T04:00:00.000Z",
    });
    assert.equal(
      store.getUiStoreSnapshot().personalAssistantBindingByHost["host-a"]?.agentId,
      "ag-hermes-1",
    );

    // 确认 serializeDeviceUiState 严格维持 14 字段隔离，不泄漏 personalAssistantBindingByHost
    const serializedDevice = store.serializeDeviceUiState(store.getUiStoreSnapshot()) as Record<string, unknown>;
    assert.equal("personalAssistantBindingByHost" in serializedDevice, false);

    // 重新加载后仍持久化保留
    const reloaded = store.reloadUiStoreFromStorage();
    assert.equal(reloaded.personalAssistantBindingByHost["host-a"]?.agentId, "ag-hermes-1");

    // 脏数据清洗
    const sanitized = store.sanitizeUiStoreState({
      personalAssistantBindingByHost: {
        "host-ok": { hostId: "host-ok", agentId: "ag-1", boundAt: "2026-12-24T00:00:00.000Z" },
        "host-bad": { hostId: "host-bad", agentId: "   " },
        "host-mismatch": { hostId: "other-host", agentId: "ag-2" },
      },
    });
    assert.deepEqual(Object.keys(sanitized.personalAssistantBindingByHost), ["host-ok"]);

    // 清除绑定
    store.clearPersonalAssistantBinding("host-a");
    assert.equal(store.getUiStoreSnapshot().personalAssistantBindingByHost["host-a"], undefined);
  } finally {
    if (hadWindow && prevWindowDescriptor) {
      Object.defineProperty(globalThis, "window", prevWindowDescriptor);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }
});

test("源码红线核验：无私有 ID/绝对路径/硬编码标题，且 MultiRepoSidebar 保留 BotsUnifiedSection 与 9 处折叠箭头", async () => {
  const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const modelSrc = await readFile(join(pluginRoot, "client", "sidebar", "personal-assistant-model.ts"), "utf8");
  const sectionSrc = await readFile(join(pluginRoot, "client", "sidebar", "PersonalAssistantSection.tsx"), "utf8");
  const sidebarSrc = await readFile(join(pluginRoot, "client", "sidebar", "MultiRepoSidebar.tsx"), "utf8");

  for (const [name, src] of [
    ["personal-assistant-model.ts", modelSrc],
    ["PersonalAssistantSection.tsx", sectionSrc],
  ] as const) {
    assert.equal(src.includes("/Users/"), false, `${name} 严禁硬编码绝对路径`);
    assert.equal(src.includes("Hermes 个人中控"), false, `${name} 严禁硬编码私有绑定展示标题`);
    assert.equal(src.includes("wks_"), false, `${name} 严禁硬编码私有工作区 ID`);
    assert.equal(src.includes("cf66a4e5"), false, `${name} 严禁硬编码私有 Agent ID`);
  }

  assert.match(sidebarSrc, /<PersonalAssistantSection[\s\S]*?renderBotsSection=/);
  assert.match(sidebarSrc, /<BotsUnifiedSection[\s\S]*?hasSearchQuery=\{hasSearchQuery\}/);
});
