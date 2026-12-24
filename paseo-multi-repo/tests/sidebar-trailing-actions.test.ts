// 改动原因：MOB001-T03 方案 A 移动端行尾常显操作条、单仓/会话 ActionMenu 与 Web/compact 焦点回落 TDD 单测（TC-MOB001-MR-05）；业务背景：锁定 4 组件 5 处 RowTrailingStatusOrActions 桌面 hover 零回归与移动/紧凑端常显 +/···、36x36 热区、单主会话双归档区分、会话菜单二次确认与 Web/compact Escape 焦点回落；影响范围：MultiRepoSidebar.tsx 与本测试文件
import assert from "node:assert/strict"; // 引入严格断言库
import fs from "node:fs"; // 引入文件系统创建测试期 stub 与读取源码 AST
import { registerHooks } from "node:module"; // 引入 Node ESM 加载钩子隔离宿主 UI/RN/Query 依赖
import os from "node:os"; // 引入系统临时目录隔离测试 stub
import path from "node:path"; // 引入路径工具定位仓库文件
import test from "node:test"; // 引入 Node 内置测试运行器
import { fileURLToPath, pathToFileURL } from "node:url"; // 引入 URL 路径转换工具

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."); // 定位插件根目录
const rnStubUrl = new URL("./helpers/react-native-stub.ts", import.meta.url).href; // 复用仓库既有 react-native 平台 stub
const tempStubDir = fs.mkdtempSync(path.join(os.tmpdir(), "mob001-t03-stubs-")); // 创建隔离临时 stub 目录

/** 在系统临时目录写入虚拟模块并返回 file:// URL。 */
function writeTempStub(fileName: string, content: string): string {
  const filePath = path.join(tempStubDir, fileName);
  fs.writeFileSync(filePath, content, "utf8");
  return pathToFileURL(filePath).href;
}

/**
 * 轻量 React Hooks 调度器（挂载在 globalThis.__MOB001_T03_REACT_HARNESS__），
 * 使单元测试能在 Node 环境直接执行含 useState/useEffect/useRef/useMemo/useCallback 的侧边栏组件并驱动重渲染。
 */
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

const HARNESS_KEY = "__MOB001_T03_REACT_HARNESS__";
let currentRuntime: RenderRuntime | null = null;

function createRenderRuntime(): RenderRuntime {
  return {
    slots: [],
    effects: [],
    cursor: 0,
    rerenderListeners: new Set(),
  };
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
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
    if (!(idx in rt.slots)) {
      rt.slots[idx] = { value: { current: init } };
    }
    return rt.slots[idx]!.value as { current: T };
  },
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
    const rt = currentRuntime;
    if (!rt) return factory();
    const idx = rt.cursor++;
    const existing = rt.slots[idx]?.value as { value: T; deps?: readonly unknown[] } | undefined;
    if (existing && !depsChanged(existing.deps, deps)) {
      return existing.value;
    }
    const nextValue = factory();
    rt.slots[idx] = { value: { value: nextValue, deps } };
    return nextValue;
  },
  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T {
    const rt = currentRuntime;
    if (!rt) return fn;
    const idx = rt.cursor++;
    const existing = rt.slots[idx]?.value as { value: T; deps?: readonly unknown[] } | undefined;
    if (existing && !depsChanged(existing.deps, deps)) {
      return existing.value;
    }
    rt.slots[idx] = { value: { value: fn, deps } };
    return fn;
  },
  useEffect(create: () => void | (() => void), deps?: readonly unknown[]): void {
    const rt = currentRuntime;
    if (!rt) return;
    const idx = rt.cursor++;
    const existing = rt.slots[idx]?.value as EffectSlot | undefined;
    if (!existing || depsChanged(existing.deps, deps)) {
      const nextSlot: EffectSlot = {
        deps,
        create,
        cleanup: existing?.cleanup,
      };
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
    "export function useToast() {",
    "  return ((globalThis as Record<string, any>).__MOB001_T03_TOAST__ ?? { show() {}, error() {} });",
    "}",
  ].join("\n"),
);

const rnExtendedStubUrl = writeTempStub(
  "react-native-extended-stub.ts",
  [
    `export * from ${JSON.stringify(rnStubUrl)};`,
    "export const Pressable = function Pressable(props: Record<string, unknown>) { return { type: 'Pressable', props }; };",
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
    "export function useQuery(opts?: { queryKey?: unknown[] }) {",
    "  const state = (globalThis as Record<string, any>).__MOB001_T03_DATA__ ?? {};",
    "  if (Array.isArray(opts?.queryKey) && opts.queryKey.includes('hostDirectory')) {",
    "    return { data: { self: { serverId: 'host-1' }, hosts: [{ serverId: 'host-1' }] }, status: 'success' };",
    "  }",
    "  return { data: { workspaces: state.multiRepoList ?? [] }, status: 'success' };",
    "}",
    "export function useQueryClient() { return { invalidateQueries: async () => {} }; }",
  ].join("\n"),
);

const pluginClientStubUrl = writeTempStub(
  "plugin-client-stub.ts",
  [
    "export function usePaseo() { return (globalThis as Record<string, any>).__MOB001_T03_PASEO__; }",
    "export function useWorkspaces() { return (globalThis as Record<string, any>).__MOB001_T03_DATA__?.workspaceGroups ?? []; }",
    "export function useAgents() { return (globalThis as Record<string, any>).__MOB001_T03_DATA__?.agentGroups ?? []; }",
    "export function useProjects() { return (globalThis as Record<string, any>).__MOB001_T03_DATA__?.projects ?? []; }",
    "export function useRpc() { return async () => ({ projects: {} }); }",
    "export function useSubscription() { return { status: 'live' }; }",
    "export function useHosts() { return [{ serverId: 'host-1' }]; }",
    "export function getPaseoClient() { return (globalThis as Record<string, any>).__MOB001_T03_PASEO__; }",
  ].join("\n"),
);

const wizardStubUrl = writeTempStub("wizard-stub.ts", "export const ArchiveConfirmModal = () => null; export const AttachRepoModal = () => null; export const DetachRepoConfirmModal = () => null; export const SingleWorkspaceArchiveModal = () => null; export const UpgradeToMultiRepoModal = () => null;");
const createModalStubUrl = writeTempStub("create-modal-stub.ts", "export const CreateSessionModal = () => null;");
const deviceSyncStubUrl = writeTempStub("device-sync-stub.ts", "export const DeviceUiStoreSync = () => null;");
const hostNavStubUrl = writeTempStub("host-nav-stub.ts", "export function createHostHeaderNavCollapseController() { return { sync() {}, dispose() {} }; }");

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

interface RenderedNode {
  type: unknown;
  props: Record<string, unknown>;
}

const HOST_PRIMITIVES = new Set(["Pressable", "View", "Text", "Icon", "Modal", "ModalContent", "ScrollView", "FlatList", "TextInput"]);

/** 深度扁平收集全部展开后的节点。 */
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

/** 使用 per-fiber RenderRuntime 挂载组件树并执行 effects，防止条件挂载/状态点动画切换导致 hook 槽位错位。 */
function mountWithHarness<P extends Record<string, unknown>>(
  Component: (props: P) => unknown,
  initialProps: P,
) {
  const instances = new Map<string, RenderRuntime>();
  let latestProps = initialProps;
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
          if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
            return [];
          }
          if (Array.isArray(node)) {
            return node.flatMap((child, idx) => {
              const childKey = (child as { key?: string | null } | null | undefined)?.key;
              const childPath = childKey != null ? `${pathKey}[k:${String(childKey)}]` : `${pathKey}[${idx}]`;
              return expandNode(child, childPath);
            });
          }
          const el = node as RenderedNode & { key?: string | null };
          if (el.type === Symbol.for("react.fragment")) {
            return expandNode(el.props?.children, `${pathKey}/F#${el.key ?? ""}`);
          }
          if (typeof el.type === "function") {
            const fnName = el.type.name || "Anon";
            if (HOST_PRIMITIVES.has(fnName)) {
              const rawChildren = typeof el.props?.children === "function"
                ? (el.props.children as (state: { pressed: boolean }) => unknown)({ pressed: false })
                : el.props?.children;
              const expandedChildren = expandNode(rawChildren, `${pathKey}/${fnName}#${el.key ?? ""}`);
              return [{ type: fnName, props: { ...el.props, expandedChildren } }];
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
            const expandedChildren = expandNode(el.props?.children, `${pathKey}/${el.type}#${el.key ?? ""}`);
            return [{ type: el.type, props: { ...el.props, expandedChildren } }];
          }
          return [];
        };

        tree = expandNode({ $$typeof: Symbol.for("react.transitional.element"), type: Component, props: latestProps }, "root");

        for (const [instKey, rt] of [...instances.entries()]) {
          if (!nextActive.has(instKey)) {
            rt.rerenderListeners.delete(renderOnce);
            for (const slot of rt.slots) {
              const val = slot.value as EffectSlot | undefined;
              if (val && typeof val.cleanup === "function") val.cleanup();
            }
            instances.delete(instKey);
          }
        }

        for (const eff of pendingEffects) {
          if (typeof eff.cleanup === "function") eff.cleanup();
          eff.cleanup = eff.create();
        }
      } while (needsRerender && !unmounted);
    } finally {
      isRendering = false;
    }
  };

  renderOnce();

  return {
    getTree: () => tree,
    getNodes: () => collectAllNodes(tree),
    rerender: (nextProps: P) => {
      latestProps = nextProps;
      renderOnce();
    },
    unmount: () => {
      unmounted = true;
      for (const rt of instances.values()) {
        rt.rerenderListeners.delete(renderOnce);
        for (const slot of rt.slots) {
          const val = slot.value as EffectSlot | undefined;
          if (val && typeof val.cleanup === "function") val.cleanup();
        }
      }
      instances.clear();
    },
  };
}

/** 将 RN style（对象或数组或函数返回值）拍平检查宽高/最小宽高。 */
function flattenStyle(styleProp: unknown): Record<string, unknown> {
  const resolved = typeof styleProp === "function" ? (styleProp as (s: { pressed: boolean }) => unknown)({ pressed: false }) : styleProp;
  if (!resolved) return {};
  if (Array.isArray(resolved)) {
    return Object.assign({}, ...resolved.map(flattenStyle));
  }
  return typeof resolved === "object" ? (resolved as Record<string, unknown>) : {};
}

/** 从渲染节点中按无障碍文案查找按钮。 */
function findButtonByLabel(nodes: RenderedNode[], labelSubstring: string): RenderedNode | undefined {
  return nodes.find(
    (n) =>
      n.type === "Pressable" &&
      n.props.accessibilityRole === "button" &&
      typeof n.props.accessibilityLabel === "string" &&
      n.props.accessibilityLabel.includes(labelSubstring),
  );
}

/** 从节点树提取所有紧凑操作按钮（仅匹配最内层不含嵌套 Pressable 的 Icon 按钮，避免外层整行 Pressable 重复命中）。 */
function findTrailingIconButtons(nodes: RenderedNode[]): Array<{ node: RenderedNode; iconName: string; label: string; style: Record<string, unknown> }> {
  const results: Array<{ node: RenderedNode; iconName: string; label: string; style: Record<string, unknown> }> = [];
  const collectDirectIcons = (list: RenderedNode[]): RenderedNode[] => {
    const icons: RenderedNode[] = [];
    for (const child of list) {
      if (child.type === "Pressable") continue;
      if (child.type === "Icon") icons.push(child);
      const kids = child.props.expandedChildren as RenderedNode[] | undefined;
      if (kids?.length) icons.push(...collectDirectIcons(kids));
    }
    return icons;
  };
  for (const n of nodes) {
    if (n.type !== "Pressable") continue;
    const directIcons = collectDirectIcons((n.props.expandedChildren as RenderedNode[]) ?? []);
    const iconNode = directIcons.find((c) => ["Plus", "Archive", "MoreHorizontal", "Trash2"].includes(String(c.props.name)));
    if (iconNode) {
      results.push({
        node: n,
        iconName: String(iconNode.props.name),
        label: String(n.props.accessibilityLabel ?? ""),
        style: flattenStyle(n.props.style),
      });
    }
  }
  return results;
}

test("MOB001-T03: 方案 A 移动端行尾常显、单仓/会话 ActionMenu 与 Web/compact 焦点回落", async (t) => {
  t.after(() => {
    hooks.deregister();
    fs.rmSync(tempStubDir, { recursive: true, force: true });
    delete (globalThis as Record<string, unknown>)[HARNESS_KEY];
    delete (globalThis as Record<string, unknown>).__MOB001_T03_PASEO__;
    delete (globalThis as Record<string, unknown>).__MOB001_T03_DATA__;
    delete (globalThis as Record<string, unknown>).__MOB001_T03_TOAST__;
  });

  const sidebarMod = (await import("../client/sidebar/MultiRepoSidebar")) as Record<string, unknown>;
  const MultiRepoSidebar = sidebarMod.MultiRepoSidebar as (props: Record<string, unknown>) => unknown;
  const RowTrailingStatusOrActions = sidebarMod.RowTrailingStatusOrActions as (props: Record<string, unknown>) => unknown;
  const SubAgentBranch = sidebarMod.SubAgentBranch as (props: Record<string, unknown>) => unknown;
  const DirectWorkspaceAgentRow = sidebarMod.DirectWorkspaceAgentRow as (props: Record<string, unknown>) => unknown;
  const SingleWorkspaceRow = sidebarMod.SingleWorkspaceRow as (props: Record<string, unknown>) => unknown;
  const MultiRepoWorkspaceSection = sidebarMod.MultiRepoWorkspaceSection as (props: Record<string, unknown>) => unknown;

  assert.equal(typeof RowTrailingStatusOrActions, "function", "必须导出 RowTrailingStatusOrActions 供直接行为核验");
  assert.equal(typeof SubAgentBranch, "function", "必须导出 SubAgentBranch 供直接行为核验");
  assert.equal(typeof DirectWorkspaceAgentRow, "function", "必须导出 DirectWorkspaceAgentRow 供直接行为核验");
  assert.equal(typeof SingleWorkspaceRow, "function", "必须导出 SingleWorkspaceRow 供直接行为核验");
  assert.equal(typeof MultiRepoWorkspaceSection, "function", "必须导出 MultiRepoWorkspaceSection 供直接行为核验");

  const palette = {
    dark: true,
    background: "#111",
    foreground: "#eee",
    muted: "#888",
    idle: "#666",
    guide: "#333",
    hover: "#222",
    pressed: "#2a2a2a",
    selected: "#1a2a3a",
    running: "#5caaf6",
    warning: "#db932e",
    danger: "#f7796d",
    success: "#35c264",
    accent: "#7aa2f7",
    accentForeground: "#111",
    worktrees: ["#7aa2f7"],
  };

  const makeAgent = (id: string, title: string, parentId: string | null = null) => ({
    id,
    hostId: "host-1",
    workspaceId: "ws-1",
    provider: "codex",
    model: "gpt-5",
    status: "idle",
    title,
    cwd: "/repos/ws-1",
    requiresAttention: false,
    attentionReason: null,
    parentAgent: parentId ? { id: parentId, key: `host-1:${parentId}` } : null,
    parentAgentId: parentId,
    labels: {},
    metadata: {},
    createdAt: "2026-12-01T10:00:00.000Z",
    ref: { kind: "agent", key: `host-1:${id}`, hostId: "host-1", id },
  });

  const makeWorkspace = (id: string, name: string) => ({
    id,
    hostId: "host-1",
    projectId: "proj-1",
    project: { key: "host-1:proj-1" },
    projectDisplayName: "demo-repo",
    projectRootPath: "/repos/demo",
    directory: `/repos/${id}`,
    kind: "worktree" as const,
    name,
    title: name,
    branch: "feat/test",
    indicator: "idle",
    diffStat: { additions: 3, deletions: 1 },
    createdAt: "2026-12-01T09:00:00.000Z",
    ref: { kind: "workspace", key: `host-1:${id}`, hostId: "host-1", id },
  });

  await t.test("1. web + !compact 桌面端严格保持 hovered 替换状态点零回归", () => {
    const childAgent = makeAgent("ag-child", "子会话一", "ag-root");
    const directAgent = makeAgent("ag-direct", "直属会话一");
    const singleWs = makeWorkspace("ws-single", "单仓主分支");
    const singleAgent = makeAgent("ag-single", "主会话");

    // 1a. SubAgentBranch: 未 hover 仅状态点，hover 后显 Archive
    const subMounted = mountWithHarness(SubAgentBranch, {
      node: { key: "host-1:ag-child", agent: childAgent, children: [], descendantCount: 0, runningDescendantCount: 0 },
      depth: 0,
      continues: [],
      last: true,
      parentWorktreeKey: "/repos/ws-1",
      expandedParentAgents: {},
      activeAgentKey: null,
      mobileOrCompact: false,
      palette,
      onOpenAgent: () => {},
      onArchiveAgent: () => {},
      onOpenAgentActionMenu: () => {},
    });
    assert.equal(findTrailingIconButtons(subMounted.getNodes()).length, 0, "桌面未 hover 时子会话行不应显示操作按钮");
    const subRow = findButtonByLabel(subMounted.getNodes(), "打开子会话");
    assert.ok(subRow);
    (subRow.props.onPointerEnter as () => void)();
    const subHoverBtns = findTrailingIconButtons(subMounted.getNodes());
    assert.deepEqual(subHoverBtns.map((b) => b.iconName), ["Archive"], "桌面 hover 子会话行应保持 Archive 按钮");
    subMounted.unmount();

    // 1b. DirectWorkspaceAgentRow: 未 hover 0 按钮，hover 后显 Archive
    const directMounted = mountWithHarness(DirectWorkspaceAgentRow, {
      node: { key: "host-1:ag-direct", agent: directAgent, children: [], descendantCount: 0, runningDescendantCount: 0 },
      last: true,
      expandedParentAgents: {},
      activeAgentKey: null,
      mobileOrCompact: false,
      palette,
      onOpenAgent: () => {},
      onArchiveAgent: () => {},
      onOpenAgentActionMenu: () => {},
    });
    assert.equal(findTrailingIconButtons(directMounted.getNodes()).length, 0, "桌面未 hover 时直属会话行不应显示操作按钮");
    (findButtonByLabel(directMounted.getNodes(), "会话 直属会话一")!.props.onPointerEnter as () => void)();
    assert.deepEqual(findTrailingIconButtons(directMounted.getNodes()).map((b) => b.iconName), ["Archive"]);
    directMounted.unmount();

    // 1c. SingleWorkspaceRow 单主会话: 未 hover 0 按钮，hover 后显 Plus + Archive + MoreHorizontal
    const singleMounted = mountWithHarness(SingleWorkspaceRow, {
      workspace: singleWs,
      meta: null,
      capabilities: { showAggregateMenu: false },
      agentForest: [{ key: "host-1:ag-single", agent: singleAgent, children: [], descendantCount: 0, runningDescendantCount: 0 }],
      expandedParentAgents: {},
      hasSearchQuery: false,
      expandedInactiveGroups: {},
      onToggleInactiveGroup: () => {},
      activeWorkspaceKey: null,
      activeAgentKey: null,
      creatingSession: false,
      mobileOrCompact: false,
      palette,
      onOpenWorkspace: () => {},
      onOpenAgent: () => {},
      onCreateWorkspaceSession: () => {},
      onOpenActionMenu: () => {},
      onArchiveAgent: () => {},
      onOpenAgentActionMenu: () => {},
    });
    assert.equal(findTrailingIconButtons(singleMounted.getNodes()).length, 0, "桌面未 hover 时单仓行不应显示操作按钮");
    (findButtonByLabel(singleMounted.getNodes(), "打开会话 单仓主分支")!.props.onPointerEnter as () => void)();
    assert.deepEqual(
      findTrailingIconButtons(singleMounted.getNodes()).map((b) => b.iconName),
      ["Plus", "Archive", "MoreHorizontal"],
      "桌面 hover 单主会话行应保持 + / Archive / ···",
    );
    singleMounted.unmount();
  });

  await t.test("2. isMobileOrCompact 下 4 组件 5 处无需 hovered 即常显方案 A + >=36 热区 + 单行截断", () => {
    const childAgent = makeAgent("ag-child", "超长子会话标题用于验证窄屏三百九十像素截断不溢出", "ag-root");
    const directAgent = makeAgent("ag-direct", "超长直属会话标题用于验证窄屏三百九十像素截断不溢出");
    const singleWs = makeWorkspace("ws-single", "超长单仓标题用于验证窄屏截断");
    const singleAgent = makeAgent("ag-single", "主会话");
    const multiWs = makeWorkspace("ws-multi", "超长多仓工作区标题");
    const multiMeta = {
      version: 1,
      kind: "multi-repo",
      slug: "demo-multi",
      rootDir: "/repos/demo-multi",
      reviewedHashes: {},
      repos: [
        { id: "r1", projectId: "p1", alias: "api", repoRoot: "/repos/api", worktreePath: "/repos/demo-multi/api", baseBranch: "main", branch: "feat/1" },
      ],
      serviceAuditLog: [],
    };

    let openedMenuTarget: unknown = null;
    let directArchiveCalls = 0;

    // 2a. SubAgentBranch (调用点 1)
    const subMounted = mountWithHarness(SubAgentBranch, {
      node: { key: "host-1:ag-child", agent: childAgent, children: [], descendantCount: 0, runningDescendantCount: 0 },
      depth: 0,
      continues: [],
      last: true,
      parentWorktreeKey: "/repos/ws-1",
      expandedParentAgents: {},
      activeAgentKey: null,
      mobileOrCompact: true,
      palette,
      onOpenAgent: () => {},
      onArchiveAgent: () => { directArchiveCalls += 1; },
      onOpenAgentActionMenu: (agent: unknown) => { openedMenuTarget = agent; },
    });
    const subBtns = findTrailingIconButtons(subMounted.getNodes());
    assert.deepEqual(subBtns.map((b) => b.iconName), ["MoreHorizontal"], "移动端 SubAgentBranch 应无需 hover 常显 ···（无直接归档）");
    assert.ok(Number(subBtns[0]!.style.minWidth) >= 36 && Number(subBtns[0]!.style.minHeight) >= 36, "SubAgentBranch ··· 盒模型必须 >=36x36");
    (subBtns[0]!.node.props.onPress as (e: { stopPropagation: () => void }) => void)({ stopPropagation() {} });
    assert.equal(directArchiveCalls, 0, "点击 SubAgentBranch ··· 严禁直接归档");
    assert.equal((openedMenuTarget as { id: string })?.id, "ag-child");
    subMounted.unmount();

    // 2b. DirectWorkspaceAgentRow (调用点 2)
    openedMenuTarget = null;
    const directMounted = mountWithHarness(DirectWorkspaceAgentRow, {
      node: { key: "host-1:ag-direct", agent: directAgent, children: [], descendantCount: 0, runningDescendantCount: 0 },
      last: true,
      expandedParentAgents: {},
      activeAgentKey: null,
      mobileOrCompact: true,
      palette,
      onOpenAgent: () => {},
      onArchiveAgent: () => { directArchiveCalls += 1; },
      onOpenAgentActionMenu: (agent: unknown) => { openedMenuTarget = agent; },
    });
    const directBtns = findTrailingIconButtons(directMounted.getNodes());
    assert.deepEqual(directBtns.map((b) => b.iconName), ["MoreHorizontal"], "移动端 DirectWorkspaceAgentRow 应无需 hover 常显 ···");
    assert.ok(Number(directBtns[0]!.style.minWidth) >= 36 && Number(directBtns[0]!.style.minHeight) >= 36, "DirectWorkspaceAgentRow ··· 盒模型必须 >=36x36");
    (directBtns[0]!.node.props.onPress as (e: { stopPropagation: () => void }) => void)({ stopPropagation() {} });
    assert.equal(directArchiveCalls, 0, "点击 DirectWorkspaceAgentRow ··· 严禁直接归档");
    assert.equal((openedMenuTarget as { id: string })?.id, "ag-direct");
    directMounted.unmount();

    // 2c. SingleWorkspaceRow 单主会话 (调用点 3) & 多/空分支 (调用点 4)
    const singleRootMounted = mountWithHarness(SingleWorkspaceRow, {
      workspace: singleWs,
      meta: null,
      capabilities: { showAggregateMenu: false },
      agentForest: [{ key: "host-1:ag-single", agent: singleAgent, children: [], descendantCount: 0, runningDescendantCount: 0 }],
      expandedParentAgents: {},
      hasSearchQuery: false,
      expandedInactiveGroups: {},
      onToggleInactiveGroup: () => {},
      activeWorkspaceKey: null,
      activeAgentKey: null,
      creatingSession: false,
      mobileOrCompact: true,
      palette,
      onOpenWorkspace: () => {},
      onOpenAgent: () => {},
      onCreateWorkspaceSession: () => {},
      onOpenActionMenu: () => {},
      onArchiveAgent: () => {},
      onOpenAgentActionMenu: () => {},
    });
    const singleRootBtns = findTrailingIconButtons(singleRootMounted.getNodes());
    assert.deepEqual(singleRootBtns.map((b) => b.iconName), ["Plus", "MoreHorizontal"], "移动端单主会话行尾应收敛为 + 与 ···");
    for (const btn of singleRootBtns) {
      assert.ok(Number(btn.style.minWidth) >= 36 && Number(btn.style.minHeight) >= 36, `按钮 ${btn.iconName} 必须 >=36x36`);
    }
    const singleTitleNode = singleRootMounted.getNodes().find((n) => n.type === "Text" && n.props.children === singleWs.title);
    assert.equal(singleTitleNode?.props.numberOfLines, 1, "单仓标题必须保持 numberOfLines={1}");
    assert.equal(flattenStyle(singleTitleNode?.props.style).minWidth, 0, "单仓标题必须保持 minWidth: 0 防溢出");
    singleRootMounted.unmount();

    const multiRootMounted = mountWithHarness(SingleWorkspaceRow, {
      workspace: singleWs,
      meta: null,
      capabilities: { showAggregateMenu: false },
      agentForest: [],
      expandedParentAgents: {},
      hasSearchQuery: false,
      expandedInactiveGroups: {},
      onToggleInactiveGroup: () => {},
      activeWorkspaceKey: null,
      activeAgentKey: null,
      creatingSession: false,
      mobileOrCompact: true,
      palette,
      onOpenWorkspace: () => {},
      onOpenAgent: () => {},
      onCreateWorkspaceSession: () => {},
      onOpenActionMenu: () => {},
      onArchiveAgent: () => {},
      onOpenAgentActionMenu: () => {},
    });
    const emptyWsBtns = findTrailingIconButtons(multiRootMounted.getNodes());
    assert.deepEqual(emptyWsBtns.map((b) => b.iconName), ["Plus", "MoreHorizontal"], "移动端空/多会话单仓应常显 + 与 ···");
    for (const btn of emptyWsBtns) {
      assert.ok(Number(btn.style.minWidth) >= 36 && Number(btn.style.minHeight) >= 36);
    }
    multiRootMounted.unmount();

    // 2d. MultiRepoWorkspaceSection (调用点 5)
    const multiMounted = mountWithHarness(MultiRepoWorkspaceSection, {
      workspace: multiWs,
      meta: multiMeta,
      unassignedAgentForest: [],
      repoSessionGroups: [{ repo: multiMeta.repos[0]!, agents: [], agentForest: [] }],
      collapsed: false,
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
      mobileOrCompact: true,
      palette,
      onOpenWorkspace: () => {},
      onOpenAgent: () => {},
      onCreateWorkspaceRootSession: () => {},
      onCreateRepoSession: () => {},
      onArchiveAgent: () => {},
      onOpenArchiveModal: () => {},
      onOpenActionMenu: () => {},
      onRequestDetachRepo: () => {},
      onOpenAgentActionMenu: () => {},
    });
    const multiHeaderRow = findButtonByLabel(multiMounted.getNodes(), "多仓工作区 超长多仓工作区标题");
    assert.ok(multiHeaderRow);
    const multiHeaderBtns = findTrailingIconButtons(
      collectAllNodes((multiHeaderRow.props.expandedChildren as RenderedNode[]) ?? []),
    );
    assert.deepEqual(multiHeaderBtns.map((b) => b.iconName), ["Plus", "MoreHorizontal"], "移动端多仓顶行应收敛为常显 + 与 ···");
    for (const btn of multiHeaderBtns) {
      assert.ok(Number(btn.style.minWidth) >= 36 && Number(btn.style.minHeight) >= 36);
    }
    multiMounted.unmount();
  });

  await t.test("3. 完整 MultiRepoSidebar：单主会话菜单区分双归档、会话菜单未确认 0 写入、Web/compact Escape 与关闭焦点回落", async () => {
    const archiveAgentCalls: string[] = [];
    const singleWs = makeWorkspace("ws-single-1", "支付服务单仓");
    const singleAgent = makeAgent("ag-single-1", "支付主会话");
    singleAgent.status = "running";
    singleAgent.workspaceId = "ws-single-1";
    const multiWs = makeWorkspace("ws-multi-1", "订单多仓");
    const directAgent = makeAgent("ag-direct-1", "架构评审会话");
    directAgent.status = "running";
    directAgent.workspaceId = "ws-multi-1";
    const childAgent = makeAgent("ag-child-1", "子代理核验", "ag-direct-1");
    childAgent.workspaceId = "ws-multi-1";

    (globalThis as Record<string, unknown>).__MOB001_T03_PASEO__ = {
      hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [{ serverId: "host-1" }] }) },
      agents: {
        ref: (ref: { id: string }) => ({
          archive: async () => {
            archiveAgentCalls.push(ref.id);
          },
        }),
      },
      workspaces: { ref: () => ({ agents: { create: async () => ({ id: "new-ag" }) } }) },
    };
    (globalThis as Record<string, unknown>).__MOB001_T03_DATA__ = {
      workspaceGroups: [
        {
          key: JSON.stringify({
            id: singleWs.id,
            hostId: singleWs.hostId,
            projectId: singleWs.projectId,
            projectKey: singleWs.project.key,
            projectDisplayName: singleWs.projectDisplayName,
            projectRootPath: singleWs.projectRootPath,
            directory: singleWs.directory,
            kind: singleWs.kind,
            name: singleWs.name,
            title: singleWs.title,
            branch: singleWs.branch,
            indicator: singleWs.indicator,
            diffStat: singleWs.diffStat,
            createdAt: singleWs.createdAt,
          }),
          items: [singleWs.ref],
        },
        {
          key: JSON.stringify({
            id: multiWs.id,
            hostId: multiWs.hostId,
            projectId: multiWs.projectId,
            projectKey: multiWs.project.key,
            projectDisplayName: "multi-proj",
            projectRootPath: "/repos/multi",
            directory: "/repos/multi",
            kind: "directory",
            name: multiWs.name,
            title: multiWs.title,
            branch: null,
            indicator: "idle",
            diffStat: null,
            createdAt: multiWs.createdAt,
          }),
          items: [multiWs.ref],
        },
      ],
      agentGroups: [singleAgent, directAgent, childAgent].map((a) => ({
        key: JSON.stringify(a),
        items: [a.ref],
      })),
      multiRepoList: [
        {
          workspaceId: multiWs.id,
          meta: {
            version: 1,
            kind: "multi-repo",
            slug: "订单多仓",
            rootDir: "/repos/multi",
            reviewedHashes: {},
            repos: [
              { id: "r1", projectId: "p1", alias: "api", repoRoot: "/repos/api", worktreePath: "/repos/multi/api", baseBranch: "main", branch: "main" },
              { id: "r2", projectId: "p2", alias: "web", repoRoot: "/repos/web", worktreePath: "/repos/multi/web", baseBranch: "main", branch: "main" },
            ],
            serviceAuditLog: [],
          },
        },
      ],
      projects: [],
    };

    // 模拟 Web/compact DOM 焦点与 Escape 事件监听器
    let focusCount = 0;
    const triggerEl = {
      isConnected: true,
      focus() {
        focusCount += 1;
      },
    };
    const keyListeners = new Set<(e: { key: string; preventDefault?: () => void; stopPropagation?: () => void }) => void>();
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevWin = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "document", {
      value: { activeElement: triggerEl },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: {
        addEventListener: (type: string, fn: (e: { key: string }) => void) => {
          if (type === "keydown") keyListeners.add(fn);
        },
        removeEventListener: (type: string, fn: (e: { key: string }) => void) => {
          if (type === "keydown") keyListeners.delete(fn);
        },
      },
      configurable: true,
      writable: true,
    });

    try {
      const mounted = mountWithHarness(MultiRepoSidebar, {
        theme: { colors: { surface0: "#111", foreground: "#eee", foregroundMuted: "#888", border: "#333", surface1: "#222", surface2: "#2a2a2a", accent: "#7aa2f7", accentForeground: "#111" } },
        layout: { platform: "web", compact: true },
        active: { workspace: null, agent: null },
        navigation: { openProject: () => {}, openWorkspace: () => {}, openAgent: () => {}, openTerminal: () => {} },
        dismiss: () => {},
        onOpenCreateScreen: () => {},
      });

      // 3a. 点击单主会话工作区 ··· 打开菜单，核验同时包含「归档当前会话」与「安全归档工作区」
      const singleMoreBtn = findButtonByLabel(mounted.getNodes(), "单仓工作区 支付服务单仓 操作菜单");
      assert.ok(singleMoreBtn, "应找到单仓工作区操作菜单按钮");
      (singleMoreBtn.props.onPress as (e: { stopPropagation: () => void }) => void)({ stopPropagation() {} });

      const modalAfterSingleOpen = mounted.getNodes().find((n) => n.type === "Modal" && n.props.open === true);
      assert.ok(modalAfterSingleOpen, "点击单主会话 ··· 应打开 ActionMenu Modal");
      const modalContentNodes = collectAllNodes((modalAfterSingleOpen.props.expandedChildren as RenderedNode[]) ?? []);
      const archiveCurrentSessionItem = modalContentNodes.find(
        (n) => n.type === "Pressable" && collectAllNodes([n]).some((t) => t.type === "Text" && t.props.children === "归档当前会话"),
      );
      const archiveWorkspaceItem = modalContentNodes.find(
        (n) => n.type === "Pressable" && collectAllNodes([n]).some((t) => t.type === "Text" && String(t.props.children).includes("安全归档工作区")),
      );
      assert.ok(archiveCurrentSessionItem, "单主会话 ActionMenu 必须提供「归档当前会话」项");
      assert.ok(archiveWorkspaceItem, "单主会话 ActionMenu 必须提供「安全归档工作区」项");

      const flushFocusRestore = async () => {
        await Promise.resolve();
        await new Promise((r) => setTimeout(r, 10));
      };

      // 按 Escape 应关闭菜单并回落焦点到 triggerEl
      assert.ok(keyListeners.size > 0, "Web/compact 打开 ActionMenu 时应注册 Escape 监听");
      for (const listener of [...keyListeners]) {
        listener({ key: "Escape", preventDefault() {}, stopPropagation() {} });
      }
      await flushFocusRestore();
      assert.equal(mounted.getNodes().some((n) => n.type === "Modal" && n.props.open === true), false, "Escape 后 ActionMenu 应关闭");
      assert.equal(focusCount, 1, "Escape 关闭后焦点应回落到原触发按钮");
      assert.equal(archiveAgentCalls.length, 0, "Escape 取消后写调用应为 0");

      // 3b. 直属会话行 ··· 打开含「归档会话」的 ActionMenu；onOpenChange(false) 取消应 0 写入且回落焦点
      const directMoreBtn = findButtonByLabel(mounted.getNodes(), "会话 架构评审会话 操作菜单");
      assert.ok(directMoreBtn, "应找到直属会话行操作菜单按钮");
      (directMoreBtn.props.onPress as (e: { stopPropagation: () => void }) => void)({ stopPropagation() {} });

      const agentModal = mounted.getNodes().find((n) => n.type === "Modal" && n.props.open === true);
      assert.ok(agentModal, "点击直属会话 ··· 应打开 ActionMenu");
      (agentModal.props.onOpenChange as (open: boolean) => void)(false);
      await flushFocusRestore();
      assert.equal(focusCount, 2, "点击遮罩/取消关闭后焦点应回落到原触发按钮");
      assert.equal(archiveAgentCalls.length, 0, "未确认归档时写调用必须为 0");

      // 重新打开直属会话菜单并确认点击「归档会话」
      (directMoreBtn.props.onPress as (e: { stopPropagation: () => void }) => void)({ stopPropagation() {} });
      const agentModal2 = mounted.getNodes().find((n) => n.type === "Modal" && n.props.open === true)!;
      const agentModalNodes = collectAllNodes((agentModal2.props.expandedChildren as RenderedNode[]) ?? []);
      const confirmArchiveAgentBtn = agentModalNodes.find(
        (n) => n.type === "Pressable" && collectAllNodes([n]).some((t) => t.type === "Text" && t.props.children === "归档会话"),
      );
      assert.ok(confirmArchiveAgentBtn, "直属会话 ActionMenu 必须包含「归档会话」按钮");
      (confirmArchiveAgentBtn.props.onPress as () => void)();
      await Promise.resolve();
      await flushFocusRestore();
      assert.deepEqual(archiveAgentCalls, ["ag-direct-1"], "确认「归档会话」后应调用一次 agents.ref(agent.ref).archive()");
      assert.equal(focusCount, 3, "执行完非跳转动作「归档会话」关闭菜单后应回落焦点");

      // 3c. 原触发按钮已从 DOM 移除（isConnected=false）时严禁调用 focus()
      triggerEl.isConnected = false;
      (directMoreBtn.props.onPress as (e: { stopPropagation: () => void }) => void)({ stopPropagation() {} });
      const agentModal3 = mounted.getNodes().find((n) => n.type === "Modal" && n.props.open === true)!;
      (agentModal3.props.onOpenChange as (open: boolean) => void)(false);
      await flushFocusRestore();
      assert.equal(focusCount, 3, "原触发元素已不在 DOM 中时不得调用 focus()");

      mounted.unmount();

      // 3d. 原生端（android）即使存在 DOM polyfill 也绝对不触碰 document/window
      let domTouched = false;
      Object.defineProperty(globalThis, "document", {
        get() {
          domTouched = true;
          return { activeElement: triggerEl };
        },
        configurable: true,
      });
      Object.defineProperty(globalThis, "window", {
        get() {
          domTouched = true;
          return { addEventListener() {}, removeEventListener() {} };
        },
        configurable: true,
      });
      const androidMounted = mountWithHarness(MultiRepoSidebar, {
        theme: { colors: { surface0: "#111", foreground: "#eee", foregroundMuted: "#888", border: "#333", surface1: "#222", surface2: "#2a2a2a", accent: "#7aa2f7", accentForeground: "#111" } },
        layout: { platform: "android", compact: true },
        active: { workspace: null, agent: null },
        navigation: { openProject: () => {}, openWorkspace: () => {}, openAgent: () => {}, openTerminal: () => {} },
        dismiss: () => {},
        onOpenCreateScreen: () => {},
      });
      const androidMoreBtn = findButtonByLabel(androidMounted.getNodes(), "会话 架构评审会话 操作菜单");
      assert.ok(androidMoreBtn);
      (androidMoreBtn.props.onPress as (e: { stopPropagation: () => void }) => void)({ stopPropagation() {} });
      const androidModal = androidMounted.getNodes().find((n) => n.type === "Modal" && n.props.open === true);
      assert.ok(androidModal);
      (androidModal.props.onOpenChange as (open: boolean) => void)(false);
      assert.equal(domTouched, false, "Android 端即使存在 DOM polyfill 也不得访问 document/window");
      androidMounted.unmount();
    } finally {
      if (prevDoc) Object.defineProperty(globalThis, "document", prevDoc);
      else delete (globalThis as Record<string, unknown>).document;
      if (prevWin) Object.defineProperty(globalThis, "window", prevWin);
      else delete (globalThis as Record<string, unknown>).window;
    }
  });

  await t.test("4. Spec P1-3: 四类单仓 ActionMenu 矩阵（普通单仓 / 1-repo metadata / 空与多会话 / 桌面 web+!compact）", async () => {
    const repoCreateCalls: Array<Record<string, unknown>> = [];
    const ordinarySingleWs = makeWorkspace("ws-ord-single", "普通单主单仓");
    const ordinarySingleAgent = makeAgent("ag-ord-single", "普通单主会话");
    ordinarySingleAgent.status = "running";
    ordinarySingleAgent.workspaceId = "ws-ord-single";

    const oneRepoSingleWs = makeWorkspace("ws-1repo-single", "一仓聚合单主");
    const oneRepoSingleAgent = makeAgent("ag-1repo-single", "一仓聚合主会话");
    oneRepoSingleAgent.status = "running";
    oneRepoSingleAgent.workspaceId = "ws-1repo-single";

    const emptySingleWs = makeWorkspace("ws-ord-empty", "普通空单仓");
    const oneRepoMultiWs = makeWorkspace("ws-1repo-multi", "一仓多会话");
    const oneRepoMultiA1 = makeAgent("ag-1rm-1", "会话甲");
    oneRepoMultiA1.status = "running";
    oneRepoMultiA1.workspaceId = "ws-1repo-multi";
    const oneRepoMultiA2 = makeAgent("ag-1rm-2", "会话乙");
    oneRepoMultiA2.workspaceId = "ws-1repo-multi";

    const make1RepoMeta = (slug: string, repoId: string) => ({
      version: 1,
      kind: "multi-repo",
      slug,
      rootDir: `/repos/${slug}`,
      reviewedHashes: {},
      repos: [
        {
          id: repoId,
          projectId: "proj-1",
          alias: "svc-api",
          repoRoot: "/repos/svc-api",
          worktreePath: `/repos/${slug}/svc-api`,
          baseBranch: "main",
          branch: "feat/one-repo",
        },
      ],
      serviceAuditLog: [],
    });

    (globalThis as Record<string, unknown>).__MOB001_T03_PASEO__ = {
      hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [{ serverId: "host-1" }] }) },
      providers: {
        snapshot: async () => ({
          entries: [{ provider: "codex", enabled: true, status: "ready", defaultModel: "gpt-5", models: [{ id: "gpt-5", isSelectable: true }] }],
        }),
      },
      config: { get: async () => ({ config: {} }) },
      agents: {
        create: async (opts: Record<string, unknown>) => {
          repoCreateCalls.push(opts);
          return { id: "ag-created-1repo" };
        },
        ref: () => ({ archive: async () => {} }),
      },
      workspaces: {
        ref: () => ({
          agents: { create: async () => ({ id: "ag-created-ws" }) },
        }),
      },
    };

    const toWsGroup = (ws: ReturnType<typeof makeWorkspace>) => ({
      key: JSON.stringify({
        id: ws.id,
        hostId: ws.hostId,
        projectId: ws.projectId,
        projectKey: ws.project.key,
        projectDisplayName: ws.projectDisplayName,
        projectRootPath: ws.projectRootPath,
        directory: ws.directory,
        kind: ws.kind,
        name: ws.name,
        title: ws.title,
        branch: ws.branch,
        indicator: ws.indicator,
        diffStat: ws.diffStat,
        createdAt: ws.createdAt,
      }),
      items: [ws.ref],
    });

    (globalThis as Record<string, unknown>).__MOB001_T03_DATA__ = {
      workspaceGroups: [
        toWsGroup(ordinarySingleWs),
        toWsGroup(oneRepoSingleWs),
        toWsGroup(emptySingleWs),
        toWsGroup(oneRepoMultiWs),
      ],
      agentGroups: [ordinarySingleAgent, oneRepoSingleAgent, oneRepoMultiA1, oneRepoMultiA2].map((a) => ({
        key: JSON.stringify(a),
        items: [a.ref],
      })),
      multiRepoList: [
        { workspaceId: oneRepoSingleWs.id, meta: make1RepoMeta("一仓聚合单主", "r-one-1") },
        { workspaceId: oneRepoMultiWs.id, meta: make1RepoMeta("一仓多会话", "r-one-2") },
      ],
      projects: [],
    };

    const extractTextContent = (children: unknown): string | null => {
      if (typeof children === "string" || typeof children === "number") return String(children);
      if (Array.isArray(children)) {
        const parts = children
          .map((item) => extractTextContent(item) ?? "")
          .join("");
        return parts.length > 0 ? parts : null;
      }
      return null;
    };

    const getMenuTexts = (nodes: RenderedNode[]): string[] => {
      const modal = nodes.find((n) => n.type === "Modal" && n.props.open === true);
      assert.ok(modal, "ActionMenu Modal 必须处于打开状态");
      const contentNodes = collectAllNodes((modal.props.expandedChildren as RenderedNode[]) ?? []);
      return contentNodes
        .filter((n) => n.type === "Text")
        .map((n) => extractTextContent(n.props.children))
        .filter((txt): txt is string => typeof txt === "string");
    };

    const findMenuItemByTitle = (nodes: RenderedNode[], titleText: string): RenderedNode | undefined => {
      const modal = nodes.find((n) => n.type === "Modal" && n.props.open === true);
      if (!modal) return undefined;
      const contentNodes = collectAllNodes((modal.props.expandedChildren as RenderedNode[]) ?? []);
      return contentNodes.find(
        (n) =>
          n.type === "Pressable" &&
          collectAllNodes([n]).some((t) => t.type === "Text" && extractTextContent(t.props.children)?.trim() === titleText),
      );
    };

    // A. 移动/紧凑态（web + compact）
    const mobileMounted = mountWithHarness(MultiRepoSidebar, {
      theme: { colors: { surface0: "#111", foreground: "#eee", foregroundMuted: "#888", border: "#333", surface1: "#222", surface2: "#2a2a2a", accent: "#7aa2f7", accentForeground: "#111" } },
      layout: { platform: "web", compact: true },
      active: { workspace: emptySingleWs.ref, agent: null },
      navigation: { openProject: () => {}, openWorkspace: () => {}, openAgent: () => {}, openTerminal: () => {} },
      dismiss: () => {},
      onOpenCreateScreen: () => {},
    });

    // A1. 普通单仓（单主会话）
    (findButtonByLabel(mobileMounted.getNodes(), "单仓工作区 普通单主单仓 操作菜单")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
    const ordTexts = getMenuTexts(mobileMounted.getNodes());
    assert.ok(ordTexts.includes("在工作区新建会话"), "移动/紧凑普通单仓菜单应含「在工作区新建会话」");
    assert.ok(ordTexts.includes("归档当前会话"), "移动/紧凑普通单主菜单应含「归档当前会话」");
    assert.ok(ordTexts.some((txt) => txt.includes("安全归档工作区")), "移动/紧凑普通单仓菜单应含「安全归档工作区」");
    (mobileMounted.getNodes().find((n) => n.type === "Modal" && n.props.open === true)!.props.onOpenChange as (o: boolean) => void)(false);

    // A2. 1-repo metadata 单仓（单主会话）：必须补充「在工作区新建会话」并走 handleCreateWorkspaceSession(ws, liveMeta)
    (findButtonByLabel(mobileMounted.getNodes(), "聚合工作区 一仓聚合单主 操作菜单")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
    const oneRepoTexts = getMenuTexts(mobileMounted.getNodes());
    assert.ok(oneRepoTexts.includes("在工作区新建会话"), "移动/紧凑 1-repo metadata 单仓菜单必须补齐「在工作区新建会话」");
    assert.ok(oneRepoTexts.includes("新增服务"), "1-repo 单仓菜单必须保留「新增服务」");
    assert.ok(oneRepoTexts.includes("移除服务"), "1-repo 单仓菜单必须保留「移除服务」");
    assert.ok(oneRepoTexts.includes("归档当前会话"), "移动/紧凑 1-repo 单主菜单应含「归档当前会话」");
    assert.ok(oneRepoTexts.includes("安全归档工作区"), "1-repo 单仓菜单必须保留聚合「安全归档工作区」");
    const oneRepoCreateItem = findMenuItemByTitle(mobileMounted.getNodes(), "在工作区新建会话");
    assert.ok(oneRepoCreateItem);
    await (oneRepoCreateItem.props.onPress as () => Promise<void> | void)();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(repoCreateCalls.length, 1, "点击 1-repo 菜单「在工作区新建会话」必须调用 handleCreateWorkspaceSession(ws, liveMeta) -> client.agents.create");

    // A3. 空单仓 & 多会话 1-repo 单仓：无「归档当前会话」，保留新建会话与安全归档
    (findButtonByLabel(mobileMounted.getNodes(), "单仓工作区 普通空单仓 操作菜单")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
    const emptyTexts = getMenuTexts(mobileMounted.getNodes());
    assert.ok(emptyTexts.includes("在工作区新建会话"));
    assert.equal(emptyTexts.includes("归档当前会话"), false, "空单仓菜单不得渲染「归档当前会话」");
    (mobileMounted.getNodes().find((n) => n.type === "Modal" && n.props.open === true)!.props.onOpenChange as (o: boolean) => void)(false);

    (findButtonByLabel(mobileMounted.getNodes(), "聚合工作区 一仓多会话 操作菜单")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
    const multiSessTexts = getMenuTexts(mobileMounted.getNodes());
    assert.ok(multiSessTexts.includes("在工作区新建会话"), "移动/紧凑 1-repo 多会话菜单应含「在工作区新建会话」");
    assert.equal(multiSessTexts.includes("归档当前会话"), false, "多会话单仓菜单不得渲染「归档当前会话」");
    (mobileMounted.getNodes().find((n) => n.type === "Modal" && n.props.open === true)!.props.onOpenChange as (o: boolean) => void)(false);
    mobileMounted.unmount();

    // B. 桌面宽屏（web + !compact）：严禁渲染新增的「归档当前会话」
    const desktopMounted = mountWithHarness(MultiRepoSidebar, {
      theme: { colors: { surface0: "#111", foreground: "#eee", foregroundMuted: "#888", border: "#333", surface1: "#222", surface2: "#2a2a2a", accent: "#7aa2f7", accentForeground: "#111" } },
      layout: { platform: "web", compact: false },
      active: { workspace: null, agent: null },
      navigation: { openProject: () => {}, openWorkspace: () => {}, openAgent: () => {}, openTerminal: () => {} },
      dismiss: () => {},
      onOpenCreateScreen: () => {},
    });

    (findButtonByLabel(desktopMounted.getNodes(), "打开会话 普通单主单仓")!.props.onPointerEnter as () => void)();
    (findButtonByLabel(desktopMounted.getNodes(), "单仓工作区 普通单主单仓 操作菜单")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
    const desktopOrdTexts = getMenuTexts(desktopMounted.getNodes());
    assert.equal(desktopOrdTexts.includes("归档当前会话"), false, "web + !compact 桌面端普通单主菜单严禁渲染「归档当前会话」");
    (desktopMounted.getNodes().find((n) => n.type === "Modal" && n.props.open === true)!.props.onOpenChange as (o: boolean) => void)(false);

    (findButtonByLabel(desktopMounted.getNodes(), "打开会话 一仓聚合单主")!.props.onPointerEnter as () => void)();
    (findButtonByLabel(desktopMounted.getNodes(), "聚合工作区 一仓聚合单主 操作菜单")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
    const desktopOneRepoTexts = getMenuTexts(desktopMounted.getNodes());
    assert.equal(desktopOneRepoTexts.includes("归档当前会话"), false, "web + !compact 桌面端 1-repo 单主菜单严禁渲染「归档当前会话」");
    (desktopMounted.getNodes().find((n) => n.type === "Modal" && n.props.open === true)!.props.onOpenChange as (o: boolean) => void)(false);
    desktopMounted.unmount();
  });

  await t.test("5. P2-1: 触发前焦点位于搜索框时，优先捕获 event.currentTarget、遮罩抢焦竞争延迟回落、菜单快捷创建留栏恢复与离栏抑制", async () => {
    const singleWs = makeWorkspace("ws-focus-1", "焦点验证单仓");
    const singleAgent = makeAgent("ag-focus-1", "焦点主会话");
    singleAgent.status = "running";
    singleAgent.workspaceId = "ws-focus-1";

    let shouldFailQuickCreate = false;
    let openAgentShouldThrow = false;
    (globalThis as Record<string, unknown>).__MOB001_T03_PASEO__ = {
      hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [{ serverId: "host-1" }] }) },
      providers: {
        snapshot: async () => ({
          entries: [{ provider: "codex", enabled: true, status: "ready", defaultModel: "gpt-5", models: [{ id: "gpt-5", isSelectable: true }] }],
        }),
      },
      config: { get: async () => ({ config: {} }) },
      agents: { ref: () => ({ archive: async () => {} }) },
      workspaces: {
        ref: () => ({
          agents: {
            create: async () => {
              if (shouldFailQuickCreate) throw new Error("quick create boom");
              return { id: "ag-new" };
            },
          },
        }),
      },
    };
    (globalThis as Record<string, unknown>).__MOB001_T03_DATA__ = {
      workspaceGroups: [
        {
          key: JSON.stringify({
            id: singleWs.id,
            hostId: singleWs.hostId,
            projectId: singleWs.projectId,
            projectKey: singleWs.project.key,
            projectDisplayName: singleWs.projectDisplayName,
            projectRootPath: singleWs.projectRootPath,
            directory: singleWs.directory,
            kind: singleWs.kind,
            name: singleWs.name,
            title: singleWs.title,
            branch: singleWs.branch,
            indicator: singleWs.indicator,
            diffStat: singleWs.diffStat,
            createdAt: singleWs.createdAt,
          }),
          items: [singleWs.ref],
        },
      ],
      agentGroups: [{ key: JSON.stringify(singleAgent), items: [singleAgent.ref] }],
      multiRepoList: [],
      projects: [],
    };

    let searchFocusCount = 0;
    let triggerFocusCount = 0;
    const docObj: { activeElement: unknown } = { activeElement: null };
    const searchInputEl = {
      isConnected: true,
      focus() {
        searchFocusCount += 1;
        docObj.activeElement = searchInputEl;
      },
    };
    const triggerBtnEl = {
      isConnected: true,
      focus() {
        triggerFocusCount += 1;
        docObj.activeElement = triggerBtnEl;
      },
    };
    const maskEl = {
      isConnected: true,
      focus() {
        docObj.activeElement = maskEl; // 模拟 RNW 遮罩 Pressable 点击瞬间同步抢占 document.activeElement
      },
    };
    docObj.activeElement = searchInputEl;
    const keyListeners = new Set<(e: { key: string; preventDefault?: () => void; stopPropagation?: () => void }) => void>();
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevWin = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "document", {
      value: docObj,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: {
        addEventListener: (type: string, fn: (e: { key: string }) => void) => {
          if (type === "keydown") keyListeners.add(fn);
        },
        removeEventListener: (type: string, fn: (e: { key: string }) => void) => {
          if (type === "keydown") keyListeners.delete(fn);
        },
      },
      configurable: true,
      writable: true,
    });

    const flushFocusRestore = async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
      await new Promise((r) => setTimeout(r, 10));
    };

    try {
      const mounted = mountWithHarness(MultiRepoSidebar, {
        theme: { colors: { surface0: "#111", foreground: "#eee", foregroundMuted: "#888", border: "#333", surface1: "#222", surface2: "#2a2a2a", accent: "#7aa2f7", accentForeground: "#111" } },
        layout: { platform: "web", compact: true },
        active: { workspace: null, agent: null },
        navigation: {
          openProject: () => {},
          openWorkspace: () => {},
          openAgent: () => {
            if (openAgentShouldThrow) throw new Error("openAgent failed");
          },
          openTerminal: () => {},
        },
        dismiss: () => {},
        onOpenCreateScreen: () => {},
      });

      const moreBtn = findButtonByLabel(mounted.getNodes(), "单仓工作区 焦点验证单仓 操作菜单");
      assert.ok(moreBtn);

      // 1. 焦点在搜索框，通过 pointer/click 触发 ···（携带 currentTarget = triggerBtnEl）+ Escape 关闭
      (moreBtn.props.onPress as (e: unknown) => void)({ stopPropagation() {}, currentTarget: triggerBtnEl });
      for (const listener of [...keyListeners]) {
        listener({ key: "Escape", preventDefault() {}, stopPropagation() {} });
      }
      await flushFocusRestore();
      assert.equal(triggerFocusCount, 1, "触发前焦点在搜索框时，Escape 关闭必须精准回落到原 ··· 按钮");
      assert.equal(searchFocusCount, 0, "不得误回落到打开前的搜索框 activeElement");

      // 2. 遮罩点击竞态：onOpenChange(false) 同 tick 内 RNW 遮罩 Pressable 抢焦，延迟回落仍须将焦点夺回原 ··· 按钮
      docObj.activeElement = searchInputEl;
      (moreBtn.props.onPress as (e: unknown) => void)({ stopPropagation() {}, currentTarget: triggerBtnEl });
      const modal = mounted.getNodes().find((n) => n.type === "Modal" && n.props.open === true);
      assert.ok(modal);
      (modal.props.onOpenChange as (open: boolean) => void)(false);
      maskEl.focus(); // 模拟真实浏览器点击遮罩同步把焦点留在「底部面板背景」
      await flushFocusRestore();
      assert.equal(triggerFocusCount, 2, "遮罩关闭后经延迟回落必须将焦点精准回落到原 ··· 按钮");
      assert.equal(docObj.activeElement, triggerBtnEl, "遮罩抢焦竞争结束后 activeElement 必须停留在原 ··· 按钮而非遮罩");
      assert.equal(searchFocusCount, 0, "遮罩关闭不得误回落到搜索框");

      // 3. 菜单快捷创建失败/被锁留驻侧栏时，必须恢复焦点到原 ··· 按钮
      shouldFailQuickCreate = true;
      openAgentShouldThrow = false;
      (moreBtn.props.onPress as (e: unknown) => void)({ stopPropagation() {}, currentTarget: triggerBtnEl });
      const failMenuModal = mounted.getNodes().find((n) => n.type === "Modal" && n.props.open === true)!;
      const failMenuNodes = collectAllNodes((failMenuModal.props.expandedChildren as RenderedNode[]) ?? []);
      const failQuickCreateBtn = failMenuNodes.find(
        (n) => n.type === "Pressable" && collectAllNodes([n]).some((t) => t.type === "Text" && t.props.children === "在工作区新建会话"),
      )!;
      assert.ok(failQuickCreateBtn, "单仓 ActionMenu 必须包含「在工作区新建会话」");
      (failQuickCreateBtn.props.onPress as () => void)();
      await flushFocusRestore();
      assert.equal(triggerFocusCount, 3, "菜单快捷创建因失败仍留在侧栏时，必须恢复焦点到原 ··· 按钮");

      // 后置跳转失败触发 3000ms 冷却锁留栏时，同样必须恢复焦点到原 ··· 按钮
      shouldFailQuickCreate = false;
      openAgentShouldThrow = true;
      (moreBtn.props.onPress as (e: unknown) => void)({ stopPropagation() {}, currentTarget: triggerBtnEl });
      const navFailModal = mounted.getNodes().find((n) => n.type === "Modal" && n.props.open === true)!;
      const navFailNodes = collectAllNodes((navFailModal.props.expandedChildren as RenderedNode[]) ?? []);
      const navFailCreateBtn = navFailNodes.find(
        (n) => n.type === "Pressable" && collectAllNodes([n]).some((t) => t.type === "Text" && t.props.children === "在工作区新建会话"),
      )!;
      (navFailCreateBtn.props.onPress as () => void)();
      await flushFocusRestore();
      assert.equal(triggerFocusCount, 4, "菜单快捷创建因后置打开失败被锁留栏时，必须恢复焦点到原 ··· 按钮");

      // 4. 菜单快捷创建确认成功跳转离栏时（另选新触发按钮避免被前 key 冷却锁拦截），严禁回落焦点
      const singleWs2 = makeWorkspace("ws-focus-2", "焦点验证单仓二");
      const singleAgent2 = makeAgent("ag-focus-2", "焦点主会话二"); // 绑定非空会话使决策 C 展示焦点验证单仓二
      singleAgent2.status = "running";
      singleAgent2.workspaceId = "ws-focus-2";
      const data2 = (globalThis as Record<string, any>).__MOB001_T03_DATA__;
      data2.agentGroups = [...data2.agentGroups, { key: JSON.stringify(singleAgent2), items: [singleAgent2.ref] }]; // 生成新数组引用触发 MultiRepoSidebar useMemo 重算
      data2.workspaceGroups = [
        ...data2.workspaceGroups,
        {
        key: JSON.stringify({
          id: singleWs2.id,
          hostId: singleWs2.hostId,
          projectId: singleWs2.projectId,
          projectKey: singleWs2.project.key,
          projectDisplayName: singleWs2.projectDisplayName,
          projectRootPath: singleWs2.projectRootPath,
          directory: singleWs2.directory,
          kind: singleWs2.kind,
          name: singleWs2.name,
          title: singleWs2.title,
          branch: singleWs2.branch,
          indicator: singleWs2.indicator,
          diffStat: singleWs2.diffStat,
          createdAt: singleWs2.createdAt,
        }),
        items: [singleWs2.ref],
      },
      ];
      mounted.rerender({
        theme: { colors: { surface0: "#111", foreground: "#eee", foregroundMuted: "#888", border: "#333", surface1: "#222", surface2: "#2a2a2a", accent: "#7aa2f7", accentForeground: "#111" } },
        layout: { platform: "web", compact: true },
        active: { workspace: null, agent: null },
        navigation: {
          openProject: () => {},
          openWorkspace: () => {},
          openAgent: () => {},
          openTerminal: () => {},
        },
        dismiss: () => {},
        onOpenCreateScreen: () => {},
      });
      openAgentShouldThrow = false;
      const moreBtn2 = findButtonByLabel(mounted.getNodes(), "单仓工作区 焦点验证单仓二 操作菜单")!;
      (moreBtn2.props.onPress as (e: unknown) => void)({ stopPropagation() {}, currentTarget: triggerBtnEl });
      const okMenuModal = mounted.getNodes().find((n) => n.type === "Modal" && n.props.open === true)!;
      const okMenuNodes = collectAllNodes((okMenuModal.props.expandedChildren as RenderedNode[]) ?? []);
      const okCreateBtn = okMenuNodes.find(
        (n) => n.type === "Pressable" && collectAllNodes([n]).some((t) => t.type === "Text" && t.props.children === "在工作区新建会话"),
      )!;
      (okCreateBtn.props.onPress as () => void)();
      await flushFocusRestore();
      assert.equal(triggerFocusCount, 4, "菜单快捷创建确认成功跳转离栏时，必须抑制焦点回落");

      mounted.unmount();
    } finally {
      if (prevDoc) Object.defineProperty(globalThis, "document", prevDoc);
      else delete (globalThis as Record<string, unknown>).document;
      if (prevWin) Object.defineProperty(globalThis, "window", prevWin);
      else delete (globalThis as Record<string, unknown>).window;
    }
  });

  await t.test("5. SingleWorkspaceRow 单根分支统一接管 childWorkspaces 折叠、计数、运行态自动展开与树线末项", () => {
    const parentWs = makeWorkspace("ws-p-single", "主工作区");
    const childWs1 = makeWorkspace("ws-c-d2-1", "派生子工作区一");
    const childWs2 = makeWorkspace("ws-c-d2-2", "派生子工作区二");
    const rootAg = makeAgent("ag-root-1", "主会话");
    const localChildAg = makeAgent("ag-local-1", "本地子会话", "ag-root-1");
    const childWs1Ag = { ...makeAgent("ag-cw-1", "子工作区会话一"), workspaceId: "ws-c-d2-1" };
    const childWs2Ag = { ...makeAgent("ag-cw-2", "子工作区会话二"), workspaceId: "ws-c-d2-2", status: "running" };

    const childEntry1 = {
      scopedKey: "host-1:ws-c-d2-1",
      workspace: childWs1,
      meta: null,
      hasAggregateMeta: false,
      isMultiRepo: false,
      repos: [],
      agents: [childWs1Ag],
      agentForest: [{ key: "host-1:ag-cw-1", agent: childWs1Ag, children: [], descendantCount: 0, runningDescendantCount: 0 }],
      unassignedAgentForest: [{ key: "host-1:ag-cw-1", agent: childWs1Ag, children: [], descendantCount: 0, runningDescendantCount: 0 }],
      repoSessionGroups: [],
    };
    const childEntry2Running = {
      scopedKey: "host-1:ws-c-d2-2",
      workspace: childWs2,
      meta: null,
      hasAggregateMeta: false,
      isMultiRepo: false,
      repos: [],
      agents: [childWs2Ag],
      agentForest: [{ key: "host-1:ag-cw-2", agent: childWs2Ag, children: [], descendantCount: 0, runningDescendantCount: 0 }],
      unassignedAgentForest: [{ key: "host-1:ag-cw-2", agent: childWs2Ag, children: [], descendantCount: 0, runningDescendantCount: 0 }],
      repoSessionGroups: [],
    };

    const baseProps: Record<string, unknown> = {
      workspace: parentWs,
      meta: null,
      capabilities: { showAggregateMenu: false },
      agentForest: [
        {
          key: "host-1:ag-root-1",
          agent: rootAg,
          children: [],
          descendantCount: 0,
          runningDescendantCount: 0,
        },
      ],
      childWorkspaces: [childEntry1],
      expandedParentAgents: {},
      collapsedParentAgents: {},
      expandedParentWorkspaces: {},
      collapsedParentWorkspaces: {},
      hasSearchQuery: false,
      expandedInactiveGroups: {},
      onToggleInactiveGroup: () => {},
      activeWorkspaceKey: null,
      activeAgentKey: null,
      creatingSession: false,
      mobileOrCompact: false,
      palette,
      onOpenWorkspace: () => {},
      onOpenAgent: () => {},
      onCreateWorkspaceSession: () => {},
      onOpenActionMenu: () => {},
      onArchiveAgent: () => {},
      onOpenAgentActionMenu: () => {},
    };

    // 5a. 仅有空闲 childWorkspaces 且未展开：显示折叠箭头与计数「已折叠下级会话：1」，且不渲染子工作区节点
    const collapsedMounted = mountWithHarness(SingleWorkspaceRow, baseProps);
    const collapsedNodes = collectAllNodes(collapsedMounted.getNodes());
    assert.ok(findButtonByLabel(collapsedNodes, "展开下级会话"), "仅有 childWorkspaces 时单根分支必须显示展开箭头");
    assert.ok(
      collapsedNodes.some((n) => n.type === "Text" && n.props.children === "已折叠下级会话：1"),
      "折叠态 caption 必须计入 childWorkspaces 数量",
    );
    assert.equal(findButtonByLabel(collapsedNodes, "打开工作区 派生子工作区一"), undefined, "未展开时 childWorkspaces 不得泄露渲染在外部");

    // 5b. tempExpandedParentKeys 包含唯一根会话时：穿透展开 childWorkspaces
    collapsedMounted.rerender({
      ...baseProps,
      tempExpandedParentKeys: new Set(["host-1:ag-root-1"]),
    });
    const tempExpNodes = collectAllNodes(collapsedMounted.getNodes());
    assert.ok(findButtonByLabel(tempExpNodes, "折叠下级会话"), "穿透展开后应切换为折叠箭头");
    assert.ok(findButtonByLabel(tempExpNodes, "打开工作区 派生子工作区一"), "穿透展开后应渲染 NestedChildWorkspaceBranch");
    collapsedMounted.unmount();

    // 5c. 含运行中 childWorkspaces 且同时存在本地子会话：自动展开、准确计数运行中数、并连续计算树线（无提前 └ 断线）
    const runningMounted = mountWithHarness(SingleWorkspaceRow, {
      ...baseProps,
      agentForest: [
        {
          key: "host-1:ag-root-1",
          agent: rootAg,
          children: [{ key: "host-1:ag-local-1", agent: localChildAg, children: [], descendantCount: 0, runningDescendantCount: 0 }],
          descendantCount: 1,
          runningDescendantCount: 0,
        },
      ],
      childWorkspaces: [childEntry1, childEntry2Running],
    });
    const runningNodes = collectAllNodes(runningMounted.getNodes());
    assert.ok(
      runningNodes.some((n) => n.type === "Text" && n.props.children === "运行中的下级会话：1"),
      "运行中 childWorkspaces 应纳入 running 计数与自动展开",
    );
    assert.ok(findButtonByLabel(runningNodes, "打开子会话 本地子会话"), "应渲染本地子会话");
    assert.ok(findButtonByLabel(runningNodes, "打开工作区 派生子工作区一"), "应渲染第一个子工作区");
    assert.ok(findButtonByLabel(runningNodes, "打开工作区 派生子工作区二"), "应渲染第二个子工作区");
    runningMounted.unmount();
  });

  await t.test("6. P1-4 回归: 单根 P 仅由运行中 D2 自动展开时，点击工具栏「折叠全部子会话」隐藏 D2 并切换按钮态", async () => {
    const uiStoreMod = (await import("../client/store/ui-store")) as {
      resetUiStoreForTest: () => void;
      subscribeUiStore: (listener: () => void) => () => void;
    };
    uiStoreMod.resetUiStoreForTest();

    const wsP = {
      id: "ws-p1-4-p",
      hostId: "host-1",
      projectId: "proj-p1-4",
      project: { key: "host-1:proj-p1-4" },
      projectDisplayName: "P14Proj",
      projectRootPath: "/repos/p14",
      directory: "/repos/p14",
      kind: "checkout",
      name: "ws-p1-4-p",
      title: "单根主区P",
      branch: "main",
      indicator: "done",
      diffStat: null,
      parentWorkspace: null,
      createdAt: "2026-12-03T10:00:00.000Z",
      ref: { kind: "workspace", key: "host-1:ws-p1-4-p", hostId: "host-1", id: "ws-p1-4-p" },
    };
    const wsD2 = {
      id: "ws-p1-4-d2",
      hostId: "host-1",
      projectId: "proj-p1-4-d2",
      project: { key: "host-1:proj-p1-4-d2" },
      projectDisplayName: "P14D2Proj",
      projectRootPath: "/repos/p14-d2",
      directory: "/repos/p14-d2",
      kind: "worktree",
      name: "ws-p1-4-d2",
      title: "派生运行D2",
      branch: "feat/d2",
      indicator: "running",
      diffStat: null,
      parentWorkspace: { id: wsP.id, key: "host-1:ws-p1-4-p" },
      createdAt: "2026-12-03T10:01:00.000Z",
      ref: { kind: "workspace", key: "host-1:ws-p1-4-d2", hostId: "host-1", id: "ws-p1-4-d2" },
    };
    const agPRoot = {
      ...makeAgent("ag-p1-4-root", "主根会话"),
      workspaceId: wsP.id,
      cwd: wsP.directory,
      status: "idle",
    };
    const agD2Running = {
      ...makeAgent("ag-p1-4-d2-run", "运行中子区会话"),
      workspaceId: wsD2.id,
      cwd: wsD2.directory,
      status: "running",
    };

    (globalThis as Record<string, unknown>).__MOB001_T03_PASEO__ = {
      agents: { ref: () => ({ archive: async () => {} }) },
      workspaces: { ref: () => ({ agents: { create: async () => ({ id: "new-ag" }) } }) },
    };
    (globalThis as Record<string, unknown>).__MOB001_T03_DATA__ = {
      workspaceGroups: [wsP, wsD2].map((w) => ({
        key: JSON.stringify({
          id: w.id,
          hostId: w.hostId,
          projectId: w.projectId,
          projectKey: w.project.key,
          projectDisplayName: w.projectDisplayName,
          projectRootPath: w.projectRootPath,
          directory: w.directory,
          kind: w.kind,
          name: w.name,
          title: w.title,
          branch: w.branch,
          indicator: w.indicator,
          diffStat: w.diffStat,
          parentWorkspace: w.parentWorkspace,
          createdAt: w.createdAt,
        }),
        items: [w.ref],
      })),
      agentGroups: [agPRoot, agD2Running].map((a) => ({
        key: JSON.stringify(a),
        items: [a.ref],
      })),
      multiRepoList: [],
      projects: [],
    };

    const sidebarProps = {
      theme: { colors: { surface0: "#111", foreground: "#eee", foregroundMuted: "#888", border: "#333", surface1: "#222", surface2: "#2a2a2a", accent: "#7aa2f7", accentForeground: "#111" } },
      layout: { platform: "web", compact: false },
      active: { workspace: null, agent: null },
      navigation: { openProject: () => {}, openWorkspace: () => {}, openAgent: () => {}, openTerminal: () => {} },
      dismiss: () => {},
      onOpenCreateScreen: () => {},
    };
    const mounted = mountWithHarness(MultiRepoSidebar, sidebarProps);
    const unsub = uiStoreMod.subscribeUiStore(() => mounted.rerender(sidebarProps));

    try {
      assert.ok(findButtonByLabel(mounted.getNodes(), "打开工作区 派生运行D2"), "初始仅由运行中 D2 自动展开时，D2 子工作区应可见");
      const collapseAllBtn = findButtonByLabel(mounted.getNodes(), "折叠全部子会话");
      assert.ok(collapseAllBtn, "工具栏应展示「折叠全部子会话」按钮");
      (collapseAllBtn.props.onPress as () => void)();

      const afterNodes = mounted.getNodes();
      assert.equal(findButtonByLabel(afterNodes, "打开工作区 派生运行D2"), undefined, "点击「折叠全部子会话」后，运行中 D2 子工作区必须隐藏");
      assert.ok(findButtonByLabel(afterNodes, "展开全部子会话"), "折叠后工具栏按钮必须切换为「展开全部子会话」");
    } finally {
      unsub();
      mounted.unmount();
      uiStoreMod.resetUiStoreForTest();
    }
  });

  await t.test("7. 多根单仓同时含 D2 子工作区与未活跃会话折叠条时，末项 D2 树线持续穿底至折叠条；无折叠条时正常封口", async () => {
    const uiStoreMod = (await import("../client/store/ui-store")) as {
      resetUiStoreForTest: () => void;
    };
    uiStoreMod.resetUiStoreForTest();
    const wsP = {
      id: "ws-d2-fold-p",
      hostId: "host-1",
      projectId: "proj-d2-fold",
      project: { key: "host-1:proj-d2-fold" },
      projectDisplayName: "D2FoldProj",
      projectRootPath: "/repos/d2-fold",
      directory: "/repos/d2-fold",
      kind: "checkout",
      name: "ws-d2-fold-p",
      title: "多根父工作区",
      branch: "main",
      indicator: "running",
      diffStat: null,
      parentWorkspace: null,
      createdAt: "2026-12-03T10:00:00.000Z",
      ref: { kind: "workspace", key: "host-1:ws-d2-fold-p", hostId: "host-1", id: "ws-d2-fold-p" },
    };
    const wsD2 = {
      id: "ws-d2-fold-child",
      hostId: "host-1",
      projectId: "proj-d2-fold-child",
      project: { key: "host-1:proj-d2-fold-child" },
      projectDisplayName: "D2FoldChildProj",
      projectRootPath: "/repos/d2-fold-child",
      directory: "/repos/d2-fold-child",
      kind: "worktree",
      name: "ws-d2-fold-child",
      title: "多根派生D2",
      branch: "feat/d2-fold",
      indicator: "running",
      diffStat: null,
      parentWorkspace: { id: wsP.id, key: "host-1:ws-d2-fold-p" },
      createdAt: "2026-12-03T10:01:00.000Z",
      ref: { kind: "workspace", key: "host-1:ws-d2-fold-child", hostId: "host-1", id: "ws-d2-fold-child" },
    };
    const findVerticalConnectorStyle = (btn: RenderedNode): Record<string, unknown> | undefined => {
      const kids = (btn.props.expandedChildren as RenderedNode[] | undefined) ?? [];
      for (const node of collectAllNodes(kids)) {
        const style = node.props.style as Record<string, unknown> | undefined;
        if (
          node.type === "View" &&
          node.props.pointerEvents === "none" &&
          style &&
          style.position === "absolute" &&
          style.width === 1 &&
          style.top === -2
        ) {
          return style;
        }
      }
      return undefined;
    };
    const sidebarProps = {
      theme: { colors: { surface0: "#111", foreground: "#eee", foregroundMuted: "#888", border: "#333", surface1: "#222", surface2: "#2a2a2a", accent: "#7aa2f7", accentForeground: "#111" } },
      layout: { platform: "web", compact: false },
      active: { workspace: null, agent: null },
      navigation: { openProject: () => {}, openWorkspace: () => {}, openAgent: () => {}, openTerminal: () => {} },
      dismiss: () => {},
      onOpenCreateScreen: () => {},
    };

    const runScenario = (secondRootStatus: "idle" | "running") => {
      const agRoot1 = { ...makeAgent("ag-d2f-r1", "活跃根1"), workspaceId: wsP.id, cwd: wsP.directory, status: "running" };
      const agRoot2 = { ...makeAgent("ag-d2f-r2", "根2"), workspaceId: wsP.id, cwd: wsP.directory, status: secondRootStatus };
      const agD2 = { ...makeAgent("ag-d2f-child", "派生区会话"), workspaceId: wsD2.id, cwd: wsD2.directory, status: "running" };
      (globalThis as Record<string, unknown>).__MOB001_T03_PASEO__ = {
        agents: { ref: () => ({ archive: async () => {} }) },
        workspaces: { ref: () => ({ agents: { create: async () => ({ id: "new-ag" }) } }) },
      };
      (globalThis as Record<string, unknown>).__MOB001_T03_DATA__ = {
        workspaceGroups: [wsP, wsD2].map((w) => ({
          key: JSON.stringify({
            id: w.id,
            hostId: w.hostId,
            projectId: w.projectId,
            projectKey: w.project.key,
            projectDisplayName: w.projectDisplayName,
            projectRootPath: w.projectRootPath,
            directory: w.directory,
            kind: w.kind,
            name: w.name,
            title: w.title,
            branch: w.branch,
            indicator: w.indicator,
            diffStat: w.diffStat,
            parentWorkspace: w.parentWorkspace,
            createdAt: w.createdAt,
          }),
          items: [w.ref],
        })),
        agentGroups: [agRoot1, agRoot2, agD2].map((a) => ({
          key: JSON.stringify(a),
          items: [a.ref],
        })),
        multiRepoList: [],
        projects: [],
      };
      const mounted = mountWithHarness(MultiRepoSidebar, sidebarProps);
      try {
        const nodes = collectAllNodes(mounted.getNodes());
        const d2Btn = findButtonByLabel(nodes, "打开工作区 多根派生D2");
        assert.ok(d2Btn, "应渲染多根单仓下的 D2 子工作区");
        const d2Connector = findVerticalConnectorStyle(d2Btn);
        assert.ok(d2Connector, "D2 子工作区应渲染 TreeConnectors 竖线");
        const foldBtn = nodes.find(
          (n) => typeof n.props.accessibilityLabel === "string" && n.props.accessibilityLabel.includes("未活跃会话 · 1"),
        );
        return { d2Connector, foldConnector: foldBtn ? findVerticalConnectorStyle(foldBtn) : undefined };
      } finally {
        mounted.unmount();
        uiStoreMod.resetUiStoreForTest();
      }
    };

    // 场景 A：存在未活跃会话折叠条时，末项 D2 竖线应使用 bottom: -2 向下延续，由下方折叠条负责封口
    const withFold = runScenario("idle");
    assert.equal(withFold.d2Connector.bottom, -2, "存在尾部未活跃会话折叠条时，末项 D2 竖线必须穿底延续（last=false）");
    assert.equal(withFold.d2Connector.height, undefined, "存在尾部未活跃会话折叠条时，末项 D2 竖线不得提前封口");
    assert.ok(withFold.foldConnector && typeof withFold.foldConnector.height === "number" && withFold.foldConnector.bottom === undefined, "尾部未活跃会话折叠条应负责树线末端封口（last=true）");

    // 场景 B：无未活跃会话折叠条时，末项 D2 竖线正常封口
    const withoutFold = runScenario("running");
    assert.equal(withoutFold.foldConnector, undefined, "无未活跃会话时不应渲染折叠条");
    assert.ok(typeof withoutFold.d2Connector.height === "number" && withoutFold.d2Connector.bottom === undefined, "无尾部折叠条时，末项 D2 竖线应正常封口（last=true）");
  });
});
