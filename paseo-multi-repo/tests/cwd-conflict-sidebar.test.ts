import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildWorkspaceCwdConflictMap,
  computeCwdConflictMap,
  type CwdConflictInfo,
} from "../client/sidebar/cwd-conflict";
import {
  buildUnifiedSidebarModel,
  toHostScopedKey,
  type AgentLike,
  type WorkspaceLike,
} from "../client/sidebar/sidebar-model";
import { buildTaskFlowModel, sanitizeTaskFlowText } from "../shared/sidebar-task-flow";
import type { MultiRepoMeta } from "../shared/schema";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rnStubUrl = new URL("./helpers/react-native-stub.ts", import.meta.url).href;
const tempStubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wave2-cwd-conflict-stubs-"));

function writeTempStub(fileName: string, content: string): string {
  const filePath = path.join(tempStubDir, fileName);
  fs.writeFileSync(filePath, content, "utf8");
  return pathToFileURL(filePath).href;
}

interface HookSlot {
  value: unknown;
}
interface EffectSlot {
  deps: readonly unknown[] | undefined;
  create: () => void | (() => void);
  cleanup: void | (() => void);
}
interface RenderRuntime {
  slots: HookSlot[];
  effects: EffectSlot[];
  cursor: number;
  rerenderListeners: Set<() => void>;
}

const HARNESS_KEY = "__WAVE2_CWD_CONFLICT_REACT_HARNESS__";
let currentRuntime: RenderRuntime | null = null;

function createRenderRuntime(): RenderRuntime {
  return { slots: [], effects: [], cursor: 0, rerenderListeners: new Set() };
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < next.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

(globalThis as Record<string, unknown>)[HARNESS_KEY] = {
  useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
    const rt = currentRuntime;
    if (!rt) {
      const val = typeof init === "function" ? (init as () => T)() : init;
      return [val, () => {}];
    }
    const idx = rt.cursor++;
    if (!(idx in rt.slots)) {
      rt.slots[idx] = { value: typeof init === "function" ? (init as () => T)() : init };
    }
    const slot = rt.slots[idx]!;
    const setState = (next: T | ((prev: T) => T)) => {
      const resolved = typeof next === "function" ? (next as (prev: T) => T)(slot.value as T) : next;
      if (!Object.is(slot.value, resolved)) {
        slot.value = resolved;
        for (const listener of rt.rerenderListeners) listener();
      }
    };
    return [slot.value as T, setState];
  },
  useRef<T>(init: T): { current: T } {
    const rt = currentRuntime;
    if (!rt) return { current: init };
    const idx = rt.cursor++;
    if (!(idx in rt.slots)) rt.slots[idx] = { value: { current: init } };
    return rt.slots[idx]!.value as { current: T };
  },
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
    const rt = currentRuntime;
    if (!rt) return factory();
    const idx = rt.cursor++;
    const existing = rt.slots[idx]?.value as { value: T; deps?: readonly unknown[] } | undefined;
    if (existing && !depsChanged(existing.deps, deps)) return existing.value;
    const nextValue = factory();
    rt.slots[idx] = { value: { value: nextValue, deps } };
    return nextValue;
  },
  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T {
    const rt = currentRuntime;
    if (!rt) return fn;
    const idx = rt.cursor++;
    const existing = rt.slots[idx]?.value as { value: T; deps?: readonly unknown[] } | undefined;
    if (existing && !depsChanged(existing.deps, deps)) return existing.value;
    rt.slots[idx] = { value: { value: fn, deps } };
    return fn;
  },
  useEffect(create: () => void | (() => void), deps?: readonly unknown[]): void {
    const rt = currentRuntime;
    if (!rt) return;
    const idx = rt.cursor++;
    const existing = rt.slots[idx]?.value as EffectSlot | undefined;
    if (!existing || depsChanged(existing.deps, deps)) {
      const nextSlot: EffectSlot = { deps, create, cleanup: existing?.cleanup };
      rt.slots[idx] = { value: nextSlot };
      rt.effects.push(nextSlot);
    }
  },
};

const reactStubUrl = writeTempStub(
  "react-stub.ts",
  [
    `const harness = (globalThis as Record<string, any>)[${JSON.stringify(HARNESS_KEY)}];`,
    "export const Fragment = Symbol.for('react.fragment');",
    "export function createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) {",
    "  const flatChildren = children.length === 0 ? undefined : children.length === 1 ? children[0] : children;",
    "  return { $$typeof: Symbol.for('react.transitional.element'), type, props: { ...(props ?? {}), ...(flatChildren !== undefined ? { children: flatChildren } : {}) } };",
    "}",
    "export const useState = (...args: unknown[]) => harness.useState(...args);",
    "export const useRef = (...args: unknown[]) => harness.useRef(...args);",
    "export const useMemo = (...args: unknown[]) => harness.useMemo(...args);",
    "export const useCallback = (...args: unknown[]) => harness.useCallback(...args);",
    "export const useEffect = (...args: unknown[]) => harness.useEffect(...args);",
    "export const useLayoutEffect = (...args: unknown[]) => harness.useEffect(...args);",
    "export function useSyncExternalStore(_sub: unknown, getSnapshot: () => unknown) { return getSnapshot(); }",
    "export const Animated = { Value: class { constructor(public v: number) {} interpolate() { return 0; } }, View: 'AnimatedView', loop: () => ({ start() {}, stop() {} }), timing: () => ({}) };",
    "export const Easing = { linear: () => 0 };",
    "export default { Fragment, createElement, useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useSyncExternalStore };",
  ].join("\n"),
);

const reactJsxRuntimeStubUrl = writeTempStub(
  "react-jsx-runtime-stub.ts",
  [
    "export const Fragment = Symbol.for('react.fragment');",
    "export function jsx(type: unknown, props: Record<string, unknown> | null, key?: string) {",
    "  return { $$typeof: Symbol.for('react.transitional.element'), type, key: key ?? null, props: props ?? {} };",
    "}",
    "export const jsxs = jsx;",
    "export const jsxDEV = jsx;",
  ].join("\n"),
);

const uiStubUrl = writeTempStub(
  "plugin-ui-stub.ts",
  [
    "export const Icon = function Icon(props: Record<string, unknown>) { return { type: 'Icon', props }; };",
    "const ModalContent = function ModalContent(props: Record<string, unknown>) { return { type: 'ModalContent', props }; };",
    "export const Modal = Object.assign(function Modal(props: Record<string, unknown>) { return { type: 'Modal', props }; }, { Content: ModalContent });",
    "export const ScrollView = function ScrollView(props: Record<string, unknown>) { return { type: 'ScrollView', props }; };",
    "export const FlatList = function FlatList(props: Record<string, unknown>) { return { type: 'FlatList', props }; };",
    "export const TextInput = function TextInput(props: Record<string, unknown>) { return { type: 'TextInput', props }; };",
    "export const SidebarRow = function SidebarRow(props: Record<string, unknown>) { return { type: 'SidebarRow', props }; };",
    "export function useToast() { return { show() {}, error() {} }; }",
  ].join("\n"),
);

const rnExtendedStubUrl = writeTempStub(
  "react-native-extended-stub.ts",
  [
    `export * from ${JSON.stringify(rnStubUrl)};`,
    "export const Pressable = function Pressable(props: Record<string, unknown>) { return { type: 'Pressable', props }; };",
    "export const ScrollView = function ScrollView(props: Record<string, unknown>) { return { type: 'ScrollView', props }; };",
    "export const Text = function Text(props: Record<string, unknown>) { return { type: 'Text', props }; };",
    "export const View = function View(props: Record<string, unknown>) { return { type: 'View', props }; };",
    "export const StyleSheet = { create: <T,>(styles: T): T => styles };",
    "export const Animated = { Value: class { constructor(public v: number) {} interpolate() { return 0; } }, View: 'AnimatedView', loop: () => ({ start() {}, stop() {} }), timing: () => ({}) };",
    "export const Easing = { linear: () => 0 };",
  ].join("\n"),
);

const tanstackStubUrl = writeTempStub(
  "tanstack-stub.ts",
  [
    "export function useQuery() { return { data: { workspaces: [] }, status: 'success' }; }",
    "export function useQueryClient() { return { invalidateQueries: async () => {} }; }",
  ].join("\n"),
);

const pluginClientStubUrl = writeTempStub(
  "plugin-client-stub.ts",
  [
    "export function usePaseo() { return {}; }",
    "export function useWorkspaces() { return []; }",
    "export function useAgents() { return []; }",
    "export function useProjects() { return []; }",
    "export function useRpc() { return async () => ({ projects: {} }); }",
    "export function useSubscription() { return { status: 'live' }; }",
    "export function useHosts() { return [{ serverId: 'host-1' }]; }",
    "export function getPaseoClient() { return {}; }",
  ].join("\n"),
);

const wizardStubUrl = writeTempStub(
  "wizard-stub.ts",
  "export const ArchiveConfirmModal = () => null; export const AttachRepoModal = () => null; export const DetachRepoConfirmModal = () => null; export const SingleWorkspaceArchiveModal = () => null; export const UpgradeToMultiRepoModal = () => null;",
);
const createModalStubUrl = writeTempStub("create-modal-stub.ts", "export const CreateSessionModal = () => null;");
const deviceSyncStubUrl = writeTempStub("device-sync-stub.ts", "export const DeviceUiStoreSync = () => null;");
const hostNavStubUrl = writeTempStub(
  "host-nav-stub.ts",
  "export function createHostHeaderNavCollapseController() { return { sync() {}, dispose() {} }; }",
);

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react") return { url: reactStubUrl, shortCircuit: true };
    if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") {
      return { url: reactJsxRuntimeStubUrl, shortCircuit: true };
    }
    if (specifier === "@getpaseo/plugin/client/ui") return { url: uiStubUrl, shortCircuit: true };
    if (specifier === "@getpaseo/plugin/client") return { url: pluginClientStubUrl, shortCircuit: true };
    if (specifier === "react-native") return { url: rnExtendedStubUrl, shortCircuit: true };
    if (specifier === "@tanstack/react-query") return { url: tanstackStubUrl, shortCircuit: true };
    if (context.parentURL?.includes("/client/sidebar/")) {
      if (specifier.includes("Wizard") || specifier.includes("Modal")) {
        if (specifier === "./CreateSessionModal") return { url: createModalStubUrl, shortCircuit: true };
        return { url: wizardStubUrl, shortCircuit: true };
      }
      if (specifier === "../store/use-device-ui-store-sync") return { url: deviceSyncStubUrl, shortCircuit: true };
      if (specifier === "./host-nav-collapse") return { url: hostNavStubUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

test.after(() => {
  hooks.deregister();
  fs.rmSync(tempStubDir, { recursive: true, force: true });
});

interface RenderedNode {
  type: unknown;
  props: Record<string, unknown>;
}

const HOST_PRIMITIVES = new Set(["Pressable", "View", "Text", "Icon", "Modal", "ModalContent", "ScrollView", "FlatList", "TextInput"]);

function collectAllNodes(nodes: RenderedNode[]): RenderedNode[] {
  const out: RenderedNode[] = [];
  const visit = (list: RenderedNode[]) => {
    for (const item of list) {
      out.push(item);
      const kids = item.props.expandedChildren as RenderedNode[] | undefined;
      if (kids?.length) visit(kids);
    }
  };
  visit(nodes);
  return out;
}

function collectText(node: unknown): string {
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (node && typeof node === "object") {
    const props = (node as RenderedNode).props;
    if (Array.isArray(props?.expandedChildren) && props.expandedChildren.length > 0) {
      return collectText(props.expandedChildren);
    }
    if (props?.children !== undefined) return collectText(props.children);
  }
  return "";
}

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flattenStyle));
  if (typeof style === "function") return flattenStyle(style({ pressed: false }));
  if (typeof style === "object") return style as Record<string, unknown>;
  return {};
}

function mountWithHarness<P extends Record<string, unknown>>(
  Component: (props: P) => unknown,
  initialProps: P,
) {
  const instances = new Map<string, RenderRuntime>();
  let tree: RenderedNode[] = [];
  let isRendering = false;
  let needsRerender = false;
  let unmounted = false;

  const renderOnce = () => {
    if (unmounted) return;
    if (isRendering) {
      needsRerender = true;
      return;
    }
    isRendering = true;
    try {
      let guard = 0;
      do {
        needsRerender = false;
        guard += 1;
        assert.ok(guard <= 25, "渲染级联次数超过上限");
        const nextActive = new Set<string>();
        const pendingEffects: EffectSlot[] = [];
        const expandNode = (node: unknown, pathKey: string): RenderedNode[] => {
          if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") return [];
          if (Array.isArray(node)) {
            return node.flatMap((child, idx) => {
              const childKey = (child as { key?: string | null } | null | undefined)?.key;
              return expandNode(child, childKey != null ? `${pathKey}[k:${String(childKey)}]` : `${pathKey}[${idx}]`);
            });
          }
          const el = node as RenderedNode & { key?: string | null };
          if (el.type === Symbol.for("react.fragment")) {
            return expandNode(el.props?.children, `${pathKey}/F#${el.key ?? ""}`);
          }
          if (typeof el.type === "function") {
            const fnName = el.type.name || "Anon";
            if (HOST_PRIMITIVES.has(fnName)) {
              const rawChildren =
                typeof el.props?.children === "function"
                  ? (el.props.children as (state: { pressed: boolean }) => unknown)({ pressed: false })
                  : el.props?.children;
              return [{ type: fnName, props: { ...el.props, expandedChildren: expandNode(rawChildren, `${pathKey}/${fnName}#${el.key ?? ""}`) } }];
            }
            const instKey = `${pathKey}/${fnName}#${el.key ?? ""}`;
            nextActive.add(instKey);
            let rt = instances.get(instKey);
            if (!rt) {
              rt = createRenderRuntime();
              rt.rerenderListeners.add(renderOnce);
              instances.set(instKey, rt);
            }
            const prevRuntime = currentRuntime;
            rt.cursor = 0;
            rt.effects = [];
            currentRuntime = rt;
            let rendered: unknown;
            try {
              rendered = (el.type as (props: Record<string, unknown>) => unknown)(el.props ?? {});
            } finally {
              currentRuntime = prevRuntime;
            }
            pendingEffects.push(...rt.effects);
            return expandNode(rendered, instKey);
          }
          if (typeof el.type === "string") {
            return [{ type: el.type, props: { ...el.props, expandedChildren: expandNode(el.props?.children, `${pathKey}/${el.type}#${el.key ?? ""}`) } }];
          }
          return [];
        };
        tree = expandNode({ type: Component, props: initialProps }, "root");
        for (const [k, rt] of instances) {
          if (!nextActive.has(k)) {
            rt.rerenderListeners.delete(renderOnce);
            instances.delete(k);
          }
        }
        for (const slot of pendingEffects) {
          slot.cleanup = slot.create();
        }
      } while (needsRerender);
    } finally {
      isRendering = false;
    }
  };

  renderOnce();
  return {
    getAllNodes: () => collectAllNodes(tree),
    findByTestId: (testId: string) => collectAllNodes(tree).find((n) => n.props?.testID === testId),
    unmount: () => {
      unmounted = true;
      for (const rt of instances.values()) {
        rt.rerenderListeners.delete(renderOnce);
        for (const slot of rt.slots) {
          const eff = slot.value as EffectSlot | undefined;
          if (eff && typeof eff.cleanup === "function") eff.cleanup();
        }
      }
      instances.clear();
    },
  };
}

const HOST = "host-1";
const BASE_TIME = "2026-12-26T04:00:00.000Z";

function makeWs(id: string, overrides: Partial<WorkspaceLike> = {}): WorkspaceLike {
  return {
    id,
    hostId: HOST,
    projectId: "proj-1",
    projectDisplayName: "demo-repo",
    projectRootPath: "/Users/dev/demo-repo",
    directory: "/Users/dev/demo-repo",
    projectKind: "git",
    kind: "local_checkout",
    name: id,
    title: `工作区 ${id}`,
    branch: "main",
    indicator: "done",
    diffStat: null,
    createdAt: BASE_TIME,
    lastPromptAt: BASE_TIME,
    ...overrides,
  };
}

function makeAgent(id: string, workspaceId: string, overrides: Partial<AgentLike> = {}): AgentLike {
  return {
    id,
    hostId: HOST,
    workspaceId,
    provider: "codex",
    status: "idle",
    title: `会话 ${id}`,
    cwd: "/Users/dev/demo-repo",
    background: false,
    createdAt: BASE_TIME,
    lastActivityAt: BASE_TIME,
    ...overrides,
  };
}

const LIGHT_PALETTE = {
  dark: false,
  background: "#ffffff",
  surface: "#f8fafc",
  foreground: "#111111",
  muted: "#666666",
  idle: "#9ca3af",
  guide: "#d4d4d8",
  hover: "#f4f4f5",
  pressed: "#e4e4e7",
  selected: "#dbeafe",
  running: "#268ae0",
  warning: "#d97706",
  danger: "#dc2626",
  success: "#16a34a",
  accent: "#2563eb",
  accentForeground: "#ffffff",
  worktrees: ["#3b6fd4"],
};

test("computeCwdConflictMap: 跨工作区共享 local Git 触发 high 并将尾斜杠与 .. 归一化", () => {
  const map = computeCwdConflictMap({
    workspaces: [makeWs("ws-a"), makeWs("ws-b")],
    agents: [
      makeAgent("a1", "ws-a", { cwd: "/Users/dev/demo-repo/", title: "[rd] 改登录" }),
      makeAgent("a2", "ws-b", { cwd: "/Users/dev/sub/../demo-repo", title: "[easy] 只读核对" }),
    ],
  });

  const info = map.get("/Users/dev/demo-repo");
  assert.ok(info);
  assert.equal(info.severity, "high");
  assert.equal(info.crossWorkspace, true);
  assert.equal(info.peerCount, 2);
  assert.equal(info.writerCount, 1);
  assert.equal(info.runningCount, 0);
  assert.deepEqual(info.workspaceIds, ["ws-a", "ws-b"]);
  assert.equal(info.summaryLabel, "同目录并发 2");
  assert.match(info.detailText, /共 2 个会话，2 个工作区/);
  assert.match(info.detailText, /\[rd\] 改登录/);
  assert.match(info.detailText, /建议新建 worktree 隔离开发，避免同目录并发覆盖/);
});

test("computeCwdConflictMap: 同工作区双写者分级（running→high / 全 idle→warn）与前 4 条截断提示", () => {
  const warnMap = computeCwdConflictMap({
    workspaces: [makeWs("ws-w")],
    agents: [
      makeAgent("a1", "ws-w", { status: "idle", title: "[rd] 任务一" }),
      makeAgent("a2", "ws-w", { status: "initializing", title: "[fe] 任务二" }),
    ],
  });
  assert.equal(warnMap.get("/Users/dev/demo-repo")?.severity, "warn");
  assert.equal(warnMap.get("/Users/dev/demo-repo")?.crossWorkspace, false);

  const highMap = computeCwdConflictMap({
    workspaces: [makeWs("ws-h")],
    agents: [
      makeAgent("a1", "ws-h", { status: "running", title: "[rd] 写者1" }),
      makeAgent("a2", "ws-h", { status: "idle", title: "[fe] 写者2" }),
      makeAgent("a3", "ws-h", { status: "running", title: "写者3" }),
      makeAgent("a4", "ws-h", { status: "idle", title: "写者4" }),
      makeAgent("a5", "ws-h", { status: "idle", title: "写者5" }),
    ],
  });
  const info = highMap.get("/Users/dev/demo-repo");
  assert.ok(info);
  assert.equal(info.severity, "high");
  assert.equal(info.peerCount, 5);
  assert.equal(info.runningCount, 2);
  assert.equal(info.writerCount, 5);
  assert.match(info.detailText, /…等共 5 个会话/);
  // 前 4 条展示（running 排前，按标题升序）
  assert.equal((info.detailText.match(/^• /gm) ?? []).length, 4);
});

test("computeCwdConflictMap: 过滤非 Git、worktree、豁免目录、只读去噪、无效状态与跨 Host", () => {
  const workspaces = [
    makeWs("ws-non-git", { projectKind: "non_git", directory: "/Users/dev/notes" }),
    makeWs("ws-dir", { projectKind: "directory", directory: "/Users/dev/plain" }),
    makeWs("ws-wt-kind", { kind: "worktree", directory: "/Users/dev/wt-repo" }),
    makeWs("ws-wt-path", { directory: "/Users/dev/.paseo/worktrees/abc/demo" }),
    makeWs("ws-hermes", { directory: "/Users/alice/.hermes/workspace" }),
    makeWs("ws-custom-exempt", { directory: "/Users/dev/sandbox/sub" }),
    makeWs("ws-archiving", { directory: "/Users/dev/archiving-repo", archivingAt: BASE_TIME }),
    makeWs("ws-readonly", { directory: "/Users/dev/readonly-repo" }),
    makeWs("ws-filtered", { directory: "/Users/dev/filtered-repo" }),
    makeWs("ws-host-a", { hostId: "host-a", directory: "/Users/dev/shared-path" }),
    makeWs("ws-host-b", { hostId: "host-b", directory: "/Users/dev/shared-path" }),
  ];

  const agents = [
    // 非 Git / directory
    makeAgent("ng1", "ws-non-git", { cwd: "/Users/dev/notes", status: "running" }),
    makeAgent("ng2", "ws-non-git", { cwd: "/Users/dev/notes", status: "running" }),
    makeAgent("dr1", "ws-dir", { cwd: "/Users/dev/plain", status: "running" }),
    makeAgent("dr2", "ws-dir", { cwd: "/Users/dev/plain", status: "running" }),
    // worktree kind & path
    makeAgent("wk1", "ws-wt-kind", { cwd: "/Users/dev/wt-repo", status: "running" }),
    makeAgent("wk2", "ws-wt-kind", { cwd: "/Users/dev/wt-repo", status: "running" }),
    makeAgent("wp1", "ws-wt-path", { cwd: "/Users/dev/.paseo/worktrees/abc/demo", status: "running" }),
    makeAgent("wp2", "ws-wt-path", { cwd: "/Users/dev/.paseo/worktrees/abc/demo", status: "running" }),
    // 豁免目录
    makeAgent("hm1", "ws-hermes", { cwd: "/Users/alice/.hermes/workspace", status: "running" }),
    makeAgent("hm2", "ws-hermes", { cwd: "/Users/alice/.hermes/workspace", status: "running" }),
    makeAgent("ce1", "ws-custom-exempt", { cwd: "/Users/dev/sandbox/sub", status: "running" }),
    makeAgent("ce2", "ws-custom-exempt", { cwd: "/Users/dev/sandbox/sub", status: "running" }),
    // archivingAt
    makeAgent("ar1", "ws-archiving", { cwd: "/Users/dev/archiving-repo", status: "running" }),
    makeAgent("ar2", "ws-archiving", { cwd: "/Users/dev/archiving-repo", status: "running" }),
    // 1 写者 + 多只读角色前缀去噪
    makeAgent("ro-w", "ws-readonly", { cwd: "/Users/dev/readonly-repo", status: "running", title: "[rd] 开发" }),
    makeAgent("ro-1", "ws-readonly", { cwd: "/Users/dev/readonly-repo", status: "running", title: "[easy] 查代码" }),
    makeAgent("ro-2", "ws-readonly", { cwd: "/Users/dev/readonly-repo", status: "running", title: "[cr] 审校" }),
    makeAgent("ro-3", "ws-readonly", { cwd: "/Users/dev/readonly-repo", status: "running", title: "[qa] 验证" }),
    makeAgent("ro-4", "ws-readonly", { cwd: "/Users/dev/readonly-repo", status: "running", title: "[Advisor] 顾问" }),
    makeAgent("ro-5", "ws-readonly", { cwd: "/Users/dev/readonly-repo", status: "running", title: "[committee] 复盘" }),
    // archivedAt / closed / internal / background 过滤
    makeAgent("fl-live", "ws-filtered", { cwd: "/Users/dev/filtered-repo", status: "running" }),
    makeAgent("fl-arch", "ws-filtered", { cwd: "/Users/dev/filtered-repo", status: "running", archivedAt: BASE_TIME }),
    makeAgent("fl-close", "ws-filtered", { cwd: "/Users/dev/filtered-repo", status: "closed" }),
    makeAgent("fl-int", "ws-filtered", { cwd: "/Users/dev/filtered-repo", status: "running", internal: true }),
    makeAgent("fl-bg", "ws-filtered", { cwd: "/Users/dev/filtered-repo", status: "running", background: true }),
    // 不同 Host 相同目录不互相误报
    makeAgent("ha1", "ws-host-a", { hostId: "host-a", cwd: "/Users/dev/shared-path", status: "running" }),
    makeAgent("hb1", "ws-host-b", { hostId: "host-b", cwd: "/Users/dev/shared-path", status: "running" }),
  ];

  const map = computeCwdConflictMap({
    workspaces,
    agents,
    exemptPaths: ["/.hermes/workspace", "/Users/dev/sandbox"],
  });
  assert.equal(map.size, 0, `预期零冲突，实际命中: ${Array.from(map.keys()).join(", ")}`);
});

test("buildWorkspaceCwdConflictMap 与 buildUnifiedSidebarModel / buildTaskFlowModel 投影（含多仓最高风险聚合）", () => {
  const wsSingle = makeWs("ws-single", { directory: "/Users/dev/api-repo" });
  const wsMulti = makeWs("ws-multi", {
    projectKind: "directory",
    kind: "directory",
    directory: "/Users/dev/multi-root",
    projectRootPath: "/Users/dev/multi-root",
    title: "订单多仓",
  });
  const multiMeta: MultiRepoMeta = {
    version: 1,
    kind: "multi-repo",
    slug: "订单多仓",
    rootDir: "/Users/dev/multi-root",
    reviewedHashes: {},
    repos: [
      { id: "r1", projectId: "p1", alias: "api", repoRoot: "/Users/dev/api-repo", worktreePath: "/Users/dev/api-repo", baseBranch: "main", branch: "main" },
      { id: "r2", projectId: "p2", alias: "web", repoRoot: "/Users/dev/web-repo", worktreePath: "/Users/dev/.paseo/worktrees/w1/web", baseBranch: "main", branch: "main" },
    ],
    serviceAuditLog: [],
  };
  const multiRepoMap = new Map<string, MultiRepoMeta>([[toHostScopedKey(HOST, "ws-multi"), multiMeta]]);
  const agents = [
    makeAgent("s1", "ws-single", { cwd: "/Users/dev/api-repo", status: "running", title: "[rd] 接口" }),
    makeAgent("s2", "ws-single", { cwd: "/Users/dev/api-repo", status: "idle", title: "[fe] 联调" }),
  ];

  const byWs = buildWorkspaceCwdConflictMap({ workspaces: [wsSingle, wsMulti], agents, multiRepoMap });
  assert.equal(byWs.get(toHostScopedKey(HOST, "ws-single"))?.severity, "high");
  assert.equal(byWs.get(toHostScopedKey(HOST, "ws-multi"))?.severity, "high");

  const unified = buildUnifiedSidebarModel({
    workspaces: [wsSingle, wsMulti],
    multiRepoMap,
    agents,
  });
  const singleEntry = unified.workspaceEntries.find((e) => e.workspace.id === "ws-single");
  const multiEntry = unified.workspaceEntries.find((e) => e.workspace.id === "ws-multi");
  assert.equal(singleEntry?.cwdConflict?.severity, "high");
  assert.equal(multiEntry?.cwdConflict?.severity, "high");

  const taskFlow = buildTaskFlowModel({
    workspaces: [wsSingle],
    agentsByWorkspaceKey: new Map([[toHostScopedKey(HOST, "ws-single"), agents]]),
    multiRepoByWorkspaceKey: new Map(),
    cwdConflictByWorkspaceKey: byWs,
  });
  const rdCard = taskFlow.rdGroups.flatMap((g) => g.items).find((c) => c.workspaceId === "ws-single");
  assert.equal(rdCard?.cwdConflict?.severity, "high");
  assert.equal(rdCard?.cwdConflict?.summaryLabel, "同目录并发 2");
});

test("repos 与 tasks 双轨侧栏组件渲染角标、分级配色、点击展开明细与无冲突零渲染", async () => {
  const { SingleWorkspaceRow, MultiRepoWorkspaceSection } = await import("../client/sidebar/MultiRepoSidebar");
  const { TaskFlowSidebar } = await import("../client/sidebar/TaskFlowSidebar");

  const highConflict: CwdConflictInfo = {
    cwd: "/Users/dev/demo-repo",
    severity: "high",
    peerCount: 2,
    writerCount: 2,
    runningCount: 1,
    crossWorkspace: true,
    workspaceIds: ["ws-1", "ws-2"],
    peers: [
      { id: "a1", title: "[rd] 写者1", status: "running", workspaceId: "ws-1" },
      { id: "a2", title: "[fe] 写者2", status: "idle", workspaceId: "ws-2" },
    ],
    summaryLabel: "同目录并发 2",
    detailText: "共享目录（共 2 个会话，2 个工作区）：\n• [rd] 写者1（running）\n• [fe] 写者2（idle）\n建议新建 worktree 隔离开发，避免同目录并发覆盖",
  };
  const warnConflict: CwdConflictInfo = {
    ...highConflict,
    severity: "warn",
    runningCount: 0,
    crossWorkspace: false,
    workspaceIds: ["ws-multi-root"],
  };

  const singleWs = {
    ...makeWs("ws-single"),
    ref: { kind: "workspace" as const, key: `${HOST}:ws-single`, hostId: HOST, id: "ws-single" },
  };
  const singleAgent = {
    ...makeAgent("a1", "ws-single", { status: "running" }),
    ref: { kind: "agent" as const, key: `${HOST}:a1`, hostId: HOST, id: "a1" },
  };
  const secondAgent = {
    ...makeAgent("a2", "ws-single", { status: "idle" }),
    ref: { kind: "agent" as const, key: `${HOST}:a2`, hostId: HOST, id: "a2" },
  };

  // 1. repos 轨：SingleWorkspaceRow 单根分支 high 角标 + 行高 36px + 点击阻止冒泡并展开明细
  const singleMounted = mountWithHarness(SingleWorkspaceRow as (p: Record<string, unknown>) => unknown, {
    workspace: singleWs,
    meta: null,
    cwdConflict: highConflict,
    capabilities: { showAggregateMenu: false, showMultiRepoVisual: false },
    agentForest: [{ key: `${HOST}:a1`, agent: singleAgent, children: [] }],
    expandedParentAgents: {},
    hasSearchQuery: false,
    expandedInactiveGroups: {},
    onToggleInactiveGroup: () => {},
    activeWorkspaceKey: null,
    activeAgentKey: null,
    creatingSession: false,
    palette: LIGHT_PALETTE,
    onOpenWorkspace: () => {},
    onOpenAgent: () => {},
    onCreateWorkspaceSession: () => {},
    onOpenActionMenu: () => {},
    onArchiveAgent: () => {},
  });
  try {
    const rowPressable = singleMounted.getAllNodes().find((n) => n.props?.accessibilityLabel === "打开会话 工作区 ws-single");
    assert.equal(flattenStyle(rowPressable?.props?.style).minHeight, 36);
    const badge = singleMounted.findByTestId("cwd-conflict-badge-ws-single");
    assert.ok(badge, "SingleWorkspaceRow 单根分支应渲染冲突角标");
    assert.equal(flattenStyle(badge.props?.style).borderColor, "rgba(220, 38, 38, 0.45)");
    assert.equal(singleMounted.findByTestId("cwd-conflict-detail-ws-single"), undefined);
    assert.equal(badge.props["aria-expanded"], false);
    let stopped = false;
    (badge.props.onPress as (e: { stopPropagation: () => void }) => void)({
      stopPropagation: () => {
        stopped = true;
      },
    });
    assert.equal(stopped, true);
    assert.equal(singleMounted.findByTestId("cwd-conflict-badge-ws-single")?.props["aria-expanded"], true);
    const detail = singleMounted.findByTestId("cwd-conflict-detail-ws-single");
    assert.ok(detail, "点按角标后应展开明细");
    assert.match(collectText(detail), /建议新建 worktree 隔离开发/);
  } finally {
    singleMounted.unmount();
  }

  // 2. repos 轨：SingleWorkspaceRow 多根分支 warn 配色 + 无冲突不渲染
  const multiRootMounted = mountWithHarness(SingleWorkspaceRow as (p: Record<string, unknown>) => unknown, {
    workspace: { ...singleWs, id: "ws-multi-root" },
    meta: null,
    cwdConflict: warnConflict,
    capabilities: { showAggregateMenu: false, showMultiRepoVisual: false },
    agentForest: [
      { key: `${HOST}:a1`, agent: singleAgent, children: [] },
      { key: `${HOST}:a2`, agent: secondAgent, children: [] },
    ],
    expandedParentAgents: {},
    hasSearchQuery: false,
    expandedInactiveGroups: {},
    onToggleInactiveGroup: () => {},
    activeWorkspaceKey: null,
    activeAgentKey: null,
    creatingSession: false,
    palette: LIGHT_PALETTE,
    onOpenWorkspace: () => {},
    onOpenAgent: () => {},
    onCreateWorkspaceSession: () => {},
    onOpenActionMenu: () => {},
    onArchiveAgent: () => {},
  });
  try {
    const warnBadge = multiRootMounted.findByTestId("cwd-conflict-badge-ws-multi-root");
    assert.ok(warnBadge, "SingleWorkspaceRow 多根分支应渲染 warn 角标");
    assert.equal(flattenStyle(warnBadge.props?.style).borderColor, "rgba(217, 119, 6, 0.45)");
  } finally {
    multiRootMounted.unmount();
  }

  // 3. repos 轨：MultiRepoWorkspaceSection 渲染角标
  const multiMeta: MultiRepoMeta = {
    version: 1,
    kind: "multi-repo",
    slug: "订单多仓",
    rootDir: "/Users/dev/multi-root",
    reviewedHashes: {},
    repos: [
      { id: "r1", projectId: "p1", alias: "api", repoRoot: "/Users/dev/api-repo", worktreePath: "/Users/dev/api-repo", baseBranch: "main", branch: "main" },
      { id: "r2", projectId: "p2", alias: "web", repoRoot: "/Users/dev/web-repo", worktreePath: "/Users/dev/web-repo", baseBranch: "main", branch: "main" },
    ],
    serviceAuditLog: [],
  };
  const multiWsMounted = mountWithHarness(MultiRepoWorkspaceSection as (p: Record<string, unknown>) => unknown, {
    workspace: { ...singleWs, id: "ws-multi-sec" },
    meta: multiMeta,
    cwdConflict: highConflict,
    unassignedAgentForest: [],
    repoSessionGroups: [],
    collapsed: true,
    collapsedMultiRepos: {},
    searchQuery: "",
    focusedRepoId: null,
    expandedParentAgents: {},
    activeExpandedWorkspace: false,
    activeExpandedRepoKeys: new Set<string>(),
    activeTempExpandedParentKeys: new Set<string>(),
    expandedInactiveGroups: {},
    onToggleInactiveGroup: () => {},
    activeWorkspaceKey: null,
    activeAgentKey: null,
    creatingRepoKey: null,
    isCurrentHost: true,
    palette: LIGHT_PALETTE,
    onOpenWorkspace: () => {},
    onOpenAgent: () => {},
    onCreateWorkspaceRootSession: () => {},
    onCreateRepoSession: () => {},
    onArchiveAgent: () => {},
    onOpenArchiveModal: () => {},
    onOpenActionMenu: () => {},
    onRequestDetachRepo: () => {},
  });
  try {
    assert.ok(multiWsMounted.findByTestId("cwd-conflict-badge-ws-multi-sec"));
  } finally {
    multiWsMounted.unmount();
  }

  // 4. tasks 轨：TaskFlowSidebar 渲染 high/warn 角标，点按展开明细并阻止冒泡
  const tfModel = buildTaskFlowModel({
    workspaces: [
      makeWs("ws-tf-high", { title: "高危卡" }),
      makeWs("ws-tf-warn", { title: "警告卡" }),
      makeWs("ws-tf-clean", { title: "正常卡" }),
    ],
    agentsByWorkspaceKey: new Map([
      [toHostScopedKey(HOST, "ws-tf-high"), [makeAgent("th1", "ws-tf-high", { status: "running" })]],
      [toHostScopedKey(HOST, "ws-tf-warn"), [makeAgent("tw1", "ws-tf-warn", { status: "idle" })]],
      [toHostScopedKey(HOST, "ws-tf-clean"), [makeAgent("tc1", "ws-tf-clean", { status: "idle" })]],
    ]),
    multiRepoByWorkspaceKey: new Map(),
    cwdConflictByWorkspaceKey: new Map([
      [toHostScopedKey(HOST, "ws-tf-high"), highConflict],
      [toHostScopedKey(HOST, "ws-tf-warn"), warnConflict],
    ]),
  });
  const tfMounted = mountWithHarness(TaskFlowSidebar as unknown as (p: Record<string, unknown>) => unknown, {
    model: tfModel,
    activeWorkspaceKey: null,
    palette: LIGHT_PALETTE,
    onSubmitNewRequirement: async () => true,
    onOpenCard: () => {},
    onSwitchToRepos: () => {},
  });
  try {
    const highBadge = tfMounted.findByTestId("task-flow-cwd-conflict-ws-tf-high");
    const warnBadge = tfMounted.findByTestId("task-flow-cwd-conflict-ws-tf-warn");
    assert.ok(highBadge, "tasks 轨高危卡应渲染冲突角标");
    assert.ok(warnBadge, "tasks 轨 warn 卡应渲染冲突角标");
    assert.equal(tfMounted.findByTestId("task-flow-cwd-conflict-ws-tf-clean"), undefined);
    assert.equal(flattenStyle(highBadge.props?.style).borderColor, LIGHT_PALETTE.danger);
    assert.equal(flattenStyle(warnBadge.props?.style).borderColor, LIGHT_PALETTE.warning);

    assert.equal(highBadge.props["aria-expanded"], false);
    let stopped = false;
    (highBadge.props.onPress as (e: { stopPropagation: () => void }) => void)({
      stopPropagation: () => {
        stopped = true;
      },
    });
    assert.equal(stopped, true);
    assert.equal(tfMounted.findByTestId("task-flow-cwd-conflict-ws-tf-high")?.props["aria-expanded"], true);
    const detail = tfMounted.findByTestId("task-flow-cwd-conflict-detail-ws-tf-high");
    assert.ok(detail, "tasks 轨点按角标后应展开明细");
    assert.match(collectText(detail), /建议新建 worktree 隔离开发/);
  } finally {
    tfMounted.unmount();
  }
});

test("静态守卫：新增模块零 RN/Node/DOM 依赖，双轨 UI 零 HTML 标签与 window/document", () => {
  const pureSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "client", "sidebar", "cwd-conflict.ts"), "utf8");
  const sidebarSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "client", "sidebar", "MultiRepoSidebar.tsx"), "utf8");
  const taskFlowSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "client", "sidebar", "TaskFlowSidebar.tsx"), "utf8");

  assert.equal(/from\s+["'](?:react|react-native|node:|fs|path|os)/.test(pureSrc), false);
  const htmlDomRegex =
    /<(?:div|span|button|input|textarea|select|form|table|tr|td|th|ul|li|p|a|img|h[1-6]|section|header|footer|nav)\b|window\.document|document\.createElement|innerHTML|dangerouslySetInnerHTML/;
  assert.equal(htmlDomRegex.test(pureSrc), false);
  assert.equal(htmlDomRegex.test(taskFlowSrc), false);
  assert.equal(/\b(?:window|document)\b/.test(pureSrc), false);

  const badgeStart = sidebarSrc.indexOf("function CwdConflictBadge(");
  const badgeEnd = sidebarSrc.indexOf("function NestedChildWorkspaceBranch(", badgeStart);
  assert.ok(badgeStart > 0 && badgeEnd > badgeStart);
  const badgeSlice = sidebarSrc.slice(badgeStart, badgeEnd);
  assert.equal(htmlDomRegex.test(badgeSlice), false);
  assert.equal(/\b(?:window|document)\b/.test(badgeSlice), false);

  assert.match(sidebarSrc, /projectKind:\s*w\.projectKind/);
  assert.match(sidebarSrc, /archivingAt:\s*w\.archivingAt/);
  assert.match(sidebarSrc, /background:\s*true/);
  assert.match(sidebarSrc, /internal:\s*true/);
});

test("同目录角标清洗紧接中文、标点与等号的本机路径，保留正文和网址", () => {
  for (const prefix of ["修复：", "位置=", "查看", "目录，", "检查（", "文件、", "路径:"]) {
    const result = sanitizeTaskFlowText(`${prefix}/home/alice/源码/app.ts，继续核验`);
    assert.ok(result.startsWith(prefix), result);
    assert.ok(result.endsWith("，继续核验"), result);
    assert.doesNotMatch(result, /\/home\/|alice|源码|app\.ts/);
  }
  const normal = "查看 https://docs.example/Users/help/home/start?next=/home/intro 和普通文字";
  assert.equal(sanitizeTaskFlowText(normal), normal);
});

test("R2 回归：P1-1 脱敏 / P1-2 metadata.archived / P1-3 派生与嵌套行角标 / P1-4 只读去噪与分级 / P2-1 多仓次仓 high", async () => {
  // P1-1: 任务卡严禁泄露 cwd 与含绝对路径的未清洗标题
  const secretPath = "/Users/alice/private-repo/src/auth.ts";
  const p1Ws = makeWs("ws-p1", { directory: "/Users/alice/private-repo", title: "鉴权排查" });
  const p1Agents = [
    makeAgent("p1a", "ws-p1", { cwd: "/Users/alice/private-repo", status: "running", title: `[rd] 修复 ${secretPath} 报错` }),
    makeAgent("p1b", "ws-p1", { cwd: "/Users/alice/private-repo", status: "idle", parentAgentId: "p1a", attentionReason: "finished", title: `[fe] 修复：${secretPath}` }),
  ];
  const p1ByWs = buildWorkspaceCwdConflictMap({ workspaces: [p1Ws], agents: p1Agents });
  const p1Model = buildTaskFlowModel({
    workspaces: [p1Ws],
    agentsByWorkspaceKey: new Map([[toHostScopedKey(HOST, "ws-p1"), p1Agents]]),
    multiRepoByWorkspaceKey: new Map(),
    cwdConflictByWorkspaceKey: p1ByWs,
  });
  const p1Card = p1Model.rdGroups.flatMap((g) => g.items).find((c) => c.workspaceId === "ws-p1");
  assert.ok(p1Card?.cwdConflict);
  assert.deepEqual(p1Card.sessions.map((session) => session.agentId), ["p1a"]);
  assert.equal(p1Card.cwdConflict.peers.find((peer) => peer.id === "p1b")?.title, "[fe] 修复：");
  assert.equal("cwd" in p1Card.cwdConflict, false, "TaskFlowCard.cwdConflict 不得携带 cwd");
  assert.equal(JSON.stringify(p1Model).includes("/Users/"), false, "序列化 TaskFlowModel 不得含本机路径");
  const { TaskFlowSidebar } = await import("../client/sidebar/TaskFlowSidebar");
  const p1TfMounted = mountWithHarness(TaskFlowSidebar as unknown as (p: Record<string, unknown>) => unknown, {
    model: p1Model,
    activeWorkspaceKey: null,
    palette: LIGHT_PALETTE,
    onSubmitNewRequirement: async () => true,
    onOpenCard: () => {},
    onSwitchToRepos: () => {},
  });
  try {
    const badge = p1TfMounted.findByTestId("task-flow-cwd-conflict-ws-p1");
    assert.ok(badge);
    assert.match(String(badge.props.accessibilityLabel), /\[fe\] 修复：/);
    assert.doesNotMatch(String(badge.props.accessibilityLabel), /\/Users\/|private-repo|auth\.ts/);
    (badge.props.onPress as (e: { stopPropagation: () => void }) => void)({ stopPropagation: () => {} });
    const detail = p1TfMounted.findByTestId("task-flow-cwd-conflict-detail-ws-p1");
    assert.match(collectText(detail), /\[fe\] 修复：/);
    assert.doesNotMatch(collectText(detail), /\/Users\/|private-repo|auth\.ts/);
  } finally {
    p1TfMounted.unmount();
  }

  // P1-2: metadata.archived === true 两轨均不触发冲突告警
  const archWs = makeWs("ws-arch-meta", { directory: "/Users/dev/arch-meta" });
  const archAgents = [
    makeAgent("am-live", "ws-arch-meta", { cwd: "/Users/dev/arch-meta", status: "running", title: "[rd] 活跃" }),
    makeAgent("am-old", "ws-arch-meta", { cwd: "/Users/dev/arch-meta", status: "running", title: "[fe] 已归档", archivedAt: null, metadata: { archived: true } }),
  ];
  const archByWs = buildWorkspaceCwdConflictMap({ workspaces: [archWs], agents: archAgents });
  assert.equal(archByWs.size, 0);
  const archTf = buildTaskFlowModel({
    workspaces: [archWs],
    agentsByWorkspaceKey: new Map([[toHostScopedKey(HOST, "ws-arch-meta"), archAgents]]),
    multiRepoByWorkspaceKey: new Map(),
    cwdConflictByWorkspaceKey: archByWs,
  });
  assert.equal(archTf.rdGroups.flatMap((g) => g.items).find((c) => c.workspaceId === "ws-arch-meta")?.cwdConflict, undefined);

  // P1-4: 紧跟中文只读前缀不误报，[easy-dev] 仍算写者，跨区全只读不误报，同区仅只读运行保持 warn
  assert.equal(
    computeCwdConflictMap({
      workspaces: [makeWs("ws-ro-zh", { directory: "/Users/dev/ro-zh" })],
      agents: [
        makeAgent("rz1", "ws-ro-zh", { cwd: "/Users/dev/ro-zh", status: "idle", title: "[rd] 主写" }),
        makeAgent("rz2", "ws-ro-zh", { cwd: "/Users/dev/ro-zh", status: "running", title: "[qa]核验" }),
      ],
    }).size,
    0,
  );
  assert.equal(
    computeCwdConflictMap({
      workspaces: [makeWs("ws-ed", { directory: "/Users/dev/ed-repo" })],
      agents: [
        makeAgent("ed1", "ws-ed", { cwd: "/Users/dev/ed-repo", status: "idle", title: "[easy-dev] 改代码" }),
        makeAgent("ed2", "ws-ed", { cwd: "/Users/dev/ed-repo", status: "running", title: "[rd] 并行" }),
      ],
    }).get("/Users/dev/ed-repo")?.severity,
    "high",
  );
  assert.equal(
    computeCwdConflictMap({
      workspaces: [
        makeWs("ws-xr1", { directory: "/Users/dev/xro" }),
        makeWs("ws-xr2", { directory: "/Users/dev/xro" }),
      ],
      agents: [
        makeAgent("xr1", "ws-xr1", { cwd: "/Users/dev/xro", status: "running", title: "[easy]查" }),
        makeAgent("xr2", "ws-xr2", { cwd: "/Users/dev/xro", status: "running", title: "[cr]审" }),
      ],
    }).size,
    0,
  );
  assert.equal(
    computeCwdConflictMap({
      workspaces: [makeWs("ws-rw", { directory: "/Users/dev/rw-warn" })],
      agents: [
        makeAgent("rw1", "ws-rw", { cwd: "/Users/dev/rw-warn", status: "idle", title: "[rd] 写1" }),
        makeAgent("rw2", "ws-rw", { cwd: "/Users/dev/rw-warn", status: "idle", title: "[fe] 写2" }),
        makeAgent("rw3", "ws-rw", { cwd: "/Users/dev/rw-warn", status: "running", title: "[qa]核验" }),
      ],
    }).get("/Users/dev/rw-warn")?.severity,
    "warn",
  );

  // P2-1: 多仓聚合首仓 warn、次仓 high 时结果必须来自次仓 high
  const wsW = makeWs("ws-agg-w", { directory: "/Users/dev/repo-warn" });
  const wsH = makeWs("ws-agg-h", { directory: "/Users/dev/repo-high" });
  const wsAgg = makeWs("ws-agg-m", { projectKind: "directory", kind: "directory", directory: "/Users/dev/agg-root", projectRootPath: "/Users/dev/agg-root" });
  const aggMeta: MultiRepoMeta = {
    version: 1,
    kind: "multi-repo",
    slug: "双仓聚合",
    rootDir: "/Users/dev/agg-root",
    reviewedHashes: {},
    repos: [
      { id: "r1", projectId: "p1", alias: "warn-svc", repoRoot: "/Users/dev/repo-warn", worktreePath: "/Users/dev/repo-warn", baseBranch: "main", branch: "main" },
      { id: "r2", projectId: "p2", alias: "high-svc", repoRoot: "/Users/dev/repo-high", worktreePath: "/Users/dev/repo-high", baseBranch: "main", branch: "main" },
    ],
    serviceAuditLog: [],
  };
  const aggRes = buildWorkspaceCwdConflictMap({
    workspaces: [wsW, wsH, wsAgg],
    multiRepoMap: new Map([[toHostScopedKey(HOST, "ws-agg-m"), aggMeta]]),
    agents: [
      makeAgent("aw1", "ws-agg-w", { cwd: "/Users/dev/repo-warn", status: "idle", title: "[rd] 1" }),
      makeAgent("aw2", "ws-agg-w", { cwd: "/Users/dev/repo-warn", status: "idle", title: "[fe] 2" }),
      makeAgent("ah1", "ws-agg-h", { cwd: "/Users/dev/repo-high", status: "running", title: "[rd] 3" }),
      makeAgent("ah2", "ws-agg-h", { cwd: "/Users/dev/repo-high", status: "idle", title: "[fe] 4" }),
    ],
  }).get(toHostScopedKey(HOST, "ws-agg-m"));
  assert.equal(aggRes?.severity, "high");
  assert.equal(aggRes?.cwd, "/Users/dev/repo-high");

  // P1-3: 父子异目录（父无冲突、子双写）— D1 派生行与 D2 嵌套行均渲染角标且点击不触发打开/选中
  const withRef = <T extends WorkspaceLike>(ws: T) => ({ ...ws, ref: { kind: "workspace" as const, key: `${HOST}:${ws.id}`, hostId: HOST, id: ws.id } });
  const withARef = <T extends AgentLike>(a: T) => ({ ...a, ref: { kind: "agent" as const, key: `${HOST}:${a.id}`, hostId: HOST, id: a.id } });
  const parentWs = withRef(makeWs("ws-parent", { directory: "/Users/dev/parent-repo" }));
  const d1ChildWs = withRef(makeWs("ws-derived", { directory: "/Users/dev/d1-child", parentWorkspace: { id: "ws-parent" } }));
  const d2ChildWs = withRef(makeWs("ws-nested", { directory: "/Users/dev/d2-child", parentWorkspace: { id: "ws-parent" } }));
  const pRoot = withARef(makeAgent("p-root", "ws-parent", { cwd: "/Users/dev/parent-repo", status: "idle" }));
  const d1A1 = withARef(makeAgent("d1-a1", "ws-derived", { cwd: "/Users/dev/d1-child", status: "idle", parentAgentId: "p-root" }));
  const d1A2 = withARef(makeAgent("d1-a2", "ws-derived", { cwd: "/Users/dev/d1-child", status: "idle", parentAgentId: "d1-a1", title: "[fe] 核查=/home/alice/private-repo" }));
  const d2A1 = withARef(makeAgent("d2-a1", "ws-nested", { cwd: "/Users/dev/d2-child", status: "idle" }));
  const d2A2 = withARef(makeAgent("d2-a2", "ws-nested", { cwd: "/Users/dev/d2-child", status: "idle", title: `[fe] 核查${secretPath}` }));
  const treeModel = buildUnifiedSidebarModel({
    workspaces: [parentWs, d1ChildWs, d2ChildWs],
    multiRepoMap: new Map(),
    agents: [pRoot, d1A1, d1A2, d2A1, d2A2],
  });
  const parentEntry = treeModel.workspaceEntries.find((e) => e.workspace.id === "ws-parent")!;
  assert.equal(parentEntry.cwdConflict, undefined);
  assert.equal(parentEntry.agentForest[0]?.derivedWorkspaces?.[0]?.entry.cwdConflict?.severity, "warn");
  assert.equal(parentEntry.childWorkspaces?.[0]?.cwdConflict?.severity, "warn");
  const { SingleWorkspaceRow } = await import("../client/sidebar/MultiRepoSidebar");
  let openedOrSelected = 0;
  const nestedMounted = mountWithHarness(SingleWorkspaceRow as (p: Record<string, unknown>) => unknown, {
    workspace: parentEntry.workspace,
    meta: null,
    cwdConflict: parentEntry.cwdConflict,
    capabilities: { showAggregateMenu: false, showMultiRepoVisual: false },
    agentForest: parentEntry.agentForest,
    childWorkspaces: parentEntry.childWorkspaces,
    expandedParentAgents: { [`${HOST}:p-root`]: true },
    hasSearchQuery: false,
    expandedInactiveGroups: {},
    onToggleInactiveGroup: () => {},
    activeWorkspaceKey: null,
    activeAgentKey: null,
    creatingSession: false,
    palette: LIGHT_PALETTE,
    onSelectAgentRow: () => { openedOrSelected += 1; },
    onOpenWorkspace: () => { openedOrSelected += 1; },
    onOpenAgent: () => { openedOrSelected += 1; },
    onCreateWorkspaceSession: () => {},
    onOpenActionMenu: () => {},
    onArchiveAgent: () => {},
  });
  try {
    for (const id of ["ws-derived", "ws-nested"]) {
      const b = nestedMounted.findByTestId(`cwd-conflict-badge-${id}`);
      assert.ok(b, `缺少子行角标 ${id}`);
      let stopped = false;
      (b.props.onPress as (e: { stopPropagation: () => void }) => void)({ stopPropagation: () => { stopped = true; } });
      assert.equal(stopped, true);
      const detail = nestedMounted.findByTestId(`cwd-conflict-detail-${id}`);
      for (const text of [String(b.props.accessibilityLabel), collectText(detail)]) {
        assert.match(text, /\[fe\] 核查/);
        assert.doesNotMatch(text, /\/(Users|home)\/|private-repo|auth\.ts/);
      }
    }
    assert.equal(openedOrSelected, 0, "点击子行冲突角标不得触发切换或选中会话");
  } finally {
    nestedMounted.unmount();
  }
});
