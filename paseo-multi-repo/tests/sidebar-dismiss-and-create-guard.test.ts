// 改动原因：MOB001-T02/CR-Fix MultiRepoSidebar 全导航 dismiss?.() 守卫与三类创建后置失败防重送 TDD 单测（TC-MOB001-MR-01/02/03）；
// 业务背景：通过真实注册 MultiRepoSidebarView 与真实挂载 MultiRepoSidebar / CreateSessionModal / UpgradeToMultiRepoModal 驱动 MR-01..03 全参数表、Spec P1-2/P1-3、Standards P1-1/P1-2；
// 影响范围：index.client.tsx、MultiRepoSidebar.tsx、CreateSessionModal.tsx、UpgradeToMultiRepoModal.tsx、upgrade-to-multi-repo-model.ts
import assert from "node:assert/strict"; // 引入严格断言库验证导航与防重送语义
import fs from "node:fs"; // 引入文件系统读取目标 TSX 源码进行结构守卫校验
import { registerHooks } from "node:module"; // 引入 ESM 加载钩子隔离宿主 UI 与 react-native 依赖
import os from "node:os"; // 引入系统临时目录隔离单测 stub
import path from "node:path"; // 引入路径工具定位仓库文件
import test from "node:test"; // 引入 Node 内置测试运行器
import { fileURLToPath, pathToFileURL } from "node:url"; // 引入 URL 路径转换工具
import ts from "typescript"; // 引入 TypeScript AST 编译器精准核验组件与调用守卫
import type { PluginClientContext, PluginSidebarViewProps } from "@getpaseo/plugin/client"; // 引入宿主插件上下文与侧栏 View Props 类型
import type { MultiRepoMeta, PreUpgradeCheckOutput, UpgradeToMultiRepoOutput } from "../shared/schema"; // 引入多仓升级契约类型
import {
  applyPreUpgradeCheckSuccess, // 注入预检成功态
  beginPreUpgradeCheck, // 构造预检状态
  beginRetryUpgradeHandoff, // 构造重试移交态
  beginUpgradeSubmit, // 构造升级提交态
  createInitialUpgradeModalState, // 构造升级弹窗初始状态
  executeGuardedRetryHandoff, // 待测：#12 重试移交守卫编排器
  executeGuardedUpgradeSubmit, // 待测：#12 单仓升级提交守卫编排器
} from "../client/wizard/upgrade-to-multi-repo-model"; // 导入生产升级状态机编排器

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."); // 定位 paseo-multi-repo 插件根目录
const SIDEBAR_PATH = path.join(PLUGIN_ROOT, "client", "sidebar", "MultiRepoSidebar.tsx"); // 定位侧边栏主组件源码
const UPGRADE_MODAL_PATH = path.join(PLUGIN_ROOT, "client", "wizard", "UpgradeToMultiRepoModal.tsx"); // 定位升级向导弹窗源码

const rnStubUrl = new URL("./helpers/react-native-stub.ts", import.meta.url).href; // 复用既有 react-native 平台 stub
const tempStubDir = fs.mkdtempSync(path.join(os.tmpdir(), "mob001-t02-stubs-")); // 创建隔离临时 stub 目录

/** 在系统临时目录写入单测专用虚拟模块并返回 file:// URL。 */
function writeTempStub(fileName: string, content: string): string {
  const filePath = path.join(tempStubDir, fileName);
  fs.writeFileSync(filePath, content, "utf8");
  return pathToFileURL(filePath).href;
}

/** 轻量 Fiber-path React Hooks 调度器，使完整 MultiRepoSidebar + CreateSessionModal + UpgradeToMultiRepoModal 可在 Node 内真实执行与动态挂载/卸载。 */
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
  unmounted: boolean; // 记录组件实例是否已卸载，供核验卸载后零 setState 写回
  postUnmountSetStateCount: number; // 统计组件卸载后仍被触发的 setState 次数
}

const HARNESS_KEY = "__MOB001_MR_REACT_HARNESS__";
const DATA_KEY = "__MOB001_MR_DATA__";
const PASEO_KEY = "__MOB001_MR_PASEO__";
const TOAST_KEY = "__MOB001_MR_TOAST__";
const QUERY_CLIENT_KEY = "__MOB001_MR_QUERY_CLIENT__";
const RPC_KEY = "__MOB001_MR_RPCS__";

let currentRuntime: RenderRuntime | null = null;
let scheduleActiveRerender: (() => void) | null = null;

function createRenderRuntime(): RenderRuntime {
  return { slots: [], effects: [], cursor: 0, unmounted: false, postUnmountSetStateCount: 0 };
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
      if (rt.unmounted) {
        rt.postUnmountSetStateCount += 1; // 捕获卸载后晚回包或未清理定时器引发的非法 setState
      }
      const resolved = typeof next === "function" ? (next as (prev: T) => T)(slot.value as T) : next;
      if (!Object.is(slot.value, resolved)) {
        slot.value = resolved;
        scheduleActiveRerender?.();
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
  useSyncExternalStore<T>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
  ): T {
    const rt = currentRuntime;
    const snapshot = getSnapshot();
    if (!rt) return snapshot;
    const idx = rt.cursor++;
    const existing = rt.slots[idx]?.value as EffectSlot | undefined;
    if (!existing || existing.deps?.[0] !== subscribe) {
      const nextSlot: EffectSlot = {
        deps: [subscribe],
        create: () =>
          subscribe(() => {
            scheduleActiveRerender?.();
          }),
        cleanup: existing?.cleanup,
      };
      rt.slots[idx] = { value: nextSlot };
      rt.effects.push(nextSlot);
    }
    return snapshot;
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
    "export const useSyncExternalStore = (...args: unknown[]) => harness.useSyncExternalStore(...args);",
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
    "export const Loading = function Loading(props: Record<string, unknown>) { return { type: 'Loading', props }; };",
    "const ModalContent = function ModalContent(props: Record<string, unknown>) { return { type: 'ModalContent', props }; };",
    "export const Modal = Object.assign(function Modal(props: Record<string, unknown>) { return { type: 'Modal', props }; }, { Content: ModalContent });",
    "export const ScrollView = function ScrollView(props: Record<string, unknown>) { return { type: 'ScrollView', props }; };",
    "export const FlatList = function FlatList(props: Record<string, unknown>) { return { type: 'FlatList', props }; };",
    "export const TextInput = function TextInput(props: Record<string, unknown>) { return { type: 'TextInput', props }; };",
    "export const SidebarRow = function SidebarRow(props: Record<string, unknown>) { return { type: 'SidebarRow', props }; };",
    `export function useToast() { return ((globalThis as Record<string, any>)[${JSON.stringify(TOAST_KEY)}] ?? { show() {}, error() {} }); }`,
  ].join("\n"),
);

const rnExtendedStubUrl = writeTempStub(
  "react-native-extended-stub.ts",
  [
    `export * from ${JSON.stringify(rnStubUrl)};`,
    "export const Pressable = function Pressable(props: Record<string, unknown>) { return { type: 'Pressable', props }; };",
    "export const Text = function Text(props: Record<string, unknown>) { return { type: 'Text', props }; };",
    "export const View = function View(props: Record<string, unknown>) { return { type: 'View', props }; };",
    "export const ScrollView = function ScrollView(props: Record<string, unknown>) { return { type: 'ScrollView', props }; };",
    "export const StyleSheet = { create: <T,>(styles: T): T => styles };",
    "export const Animated = { Value: class { constructor(public v: number) {} interpolate() { return 0; } }, View: 'AnimatedView', loop: () => ({ start() {}, stop() {} }), timing: () => ({}) };",
    "export const Easing = { linear: () => 0 };",
  ].join("\n"),
);

const tanstackStubUrl = writeTempStub(
  "tanstack-stub.ts",
  [
    "export function useQuery(opts?: { queryKey?: unknown[] }) {",
    `  const state = (globalThis as Record<string, any>)[${JSON.stringify(DATA_KEY)}] ?? {};`,
    "  if (Array.isArray(opts?.queryKey) && opts.queryKey.includes('hostDirectory')) {",
    "    if (state.hostDirectory !== undefined) return state.hostDirectory;",
    "    return { data: { self: { serverId: state.selfHostId ?? 'host-1' }, hosts: [{ serverId: state.selfHostId ?? 'host-1' }] }, status: 'success' };",
    "  }",
    "  if (Array.isArray(opts?.queryKey) && opts.queryKey.includes('bots-teams')) {",
    "    if (state.botsTeams !== undefined) return state.botsTeams;",
    "    return { data: { bots: [], sourcesDetected: { paseoBots: false, localStore: false } }, status: 'success' };",
    "  }",
    "  if (Array.isArray(opts?.queryKey) && opts.queryKey.includes('externalTaskFeed')) {",
    "    return { data: state.externalTaskFeed ?? { source: 'issue-hub', generatedAt: null, truncated: false, items: [] }, dataUpdatedAt: state.externalTaskFeedUpdatedAt ?? 1, status: 'success' };",
    "  }",
    "  if (Array.isArray(opts?.queryKey) && opts.queryKey.includes('assistant-summary')) {",
    "    return { data: state.assistantSummary ?? { installState: 'not_installed', summary: null }, status: 'success' };",
    "  }",
    "  return { data: { workspaces: state.multiRepoList ?? [] }, status: 'success' };",
    "}",
    `export function useQueryClient() { return (globalThis as Record<string, any>)[${JSON.stringify(QUERY_CLIENT_KEY)}] ?? { invalidateQueries: async () => {} }; }`,
  ].join("\n"),
);

const pluginClientStubUrl = writeTempStub(
  "plugin-client-stub.ts",
  [
    `export function usePaseo() { return (globalThis as Record<string, any>)[${JSON.stringify(PASEO_KEY)}]; }`,
    "export function useWorkspaces(opts?: { where?: (w: any) => boolean; groupBy?: (w: any) => string }) {",
    `  const raw = ((globalThis as Record<string, any>)[${JSON.stringify(DATA_KEY)}]?.rawWorkspaces ?? []) as any[];`,
    "  const filtered = typeof opts?.where === 'function' ? raw.filter(opts.where) : raw;",
    "  if (typeof opts?.groupBy === 'function') {",
    "    const map = new Map<string, any[]>();",
    "    for (const w of filtered) { const k = opts.groupBy(w); const list = map.get(k) ?? []; list.push(w.ref); map.set(k, list); }",
    "    return [...map.entries()].map(([key, items]) => ({ key, items }));",
    "  }",
    "  return filtered.map((w) => w.ref);",
    "}",
    "export function useAgents(opts?: { where?: (a: any) => boolean; groupBy?: (a: any) => string }) {",
    `  const raw = ((globalThis as Record<string, any>)[${JSON.stringify(DATA_KEY)}]?.rawAgents ?? []) as any[];`,
    "  const filtered = typeof opts?.where === 'function' ? raw.filter(opts.where) : raw;",
    "  if (typeof opts?.groupBy === 'function') {",
    "    const map = new Map<string, any[]>();",
    "    for (const a of filtered) { const k = opts.groupBy(a); const list = map.get(k) ?? []; list.push(a.ref); map.set(k, list); }",
    "    return [...map.entries()].map(([key, items]) => ({ key, items }));",
    "  }",
    "  return filtered.map((a) => a.ref);",
    "}",
    "export function useProjects(opts?: { where?: (p: any) => boolean; groupBy?: (p: any) => string }) {",
    `  const raw = ((globalThis as Record<string, any>)[${JSON.stringify(DATA_KEY)}]?.rawProjects ?? []) as any[];`,
    "  const filtered = typeof opts?.where === 'function' ? raw.filter(opts.where) : raw;",
    "  if (typeof opts?.groupBy === 'function') {",
    "    const map = new Map<string, any[]>();",
    "    for (const p of filtered) { const k = opts.groupBy(p); const list = map.get(k) ?? []; list.push(p.ref); map.set(k, list); }",
    "    return [...map.entries()].map(([key, items]) => ({ key, items }));",
    "  }",
    "  return filtered.map((p) => p.ref);",
    "}",
    "const rpcFnCache = new Map<string, (input: unknown) => Promise<unknown>>();",
    "export function useRpc(def: { name?: string }) {",
    "  const name = def?.name ?? '';",
    "  let fn = rpcFnCache.get(name);",
    "  if (!fn) {",
    "    fn = async (input: unknown) => {",
    `      const rpcs = (globalThis as Record<string, any>)[${JSON.stringify(RPC_KEY)}] ?? {};`,
    "      if (typeof rpcs[name] === 'function') return rpcs[name](input);",
    "      if (name.includes('resolveGitProjects')) return { projects: (globalThis as Record<string, any>).__MOB001_MR_DATA__?.gitProjects ?? {} };",
    "      if (name.includes('listMultiRepoWorkspaces')) return { workspaces: (globalThis as Record<string, any>).__MOB001_MR_DATA__?.multiRepoList ?? [] };",
    "      if (name.includes('listBranches')) return { branches: ['main'], defaultBranch: 'main' };",
    "      return {};",
    "    };",
    "    rpcFnCache.set(name, fn);",
    "  }",
    "  return fn;",
    "}",
    "export function useSubscription(def: { name?: string }, input: unknown, onEvent: (event: unknown) => void) {",
    `  const harness = (globalThis as Record<string, any>)[${JSON.stringify(HARNESS_KEY)}];`,
    `  const state = (globalThis as Record<string, any>)[${JSON.stringify(DATA_KEY)}] ?? {};`,
    "  const onEventRef = harness.useRef(onEvent);",
    "  onEventRef.current = onEvent;",
    "  const isExternalFeed = Boolean(def?.name?.includes('external_task_feed'));",
    "  harness.useEffect(() => {",
    "    if (!isExternalFeed) return;",
    "    const observer = {",
    "      unsubscribed: false,",
    "      emit: (event: unknown) => onEventRef.current(event),",
    "    };",
    "    const list = Array.isArray(state.externalTaskSubscriptionObservers)",
    "      ? state.externalTaskSubscriptionObservers",
    "      : (state.externalTaskSubscriptionObservers = []);",
    "    list.push(observer);",
    "    state.externalTaskSubscriptionHandler = observer.emit;",
    "    return () => {",
    "      observer.unsubscribed = true;",
    "    };",
    "  }, [isExternalFeed, def?.name]);",
    "  return state.externalTaskSubscription ?? { status: 'live' };",
    "}",
    `export function useHosts() { return (globalThis as Record<string, any>)[${JSON.stringify(DATA_KEY)}]?.configuredHosts ?? [{ serverId: 'host-1' }]; }`,
    `export function getPaseoClient() { return (globalThis as Record<string, any>)[${JSON.stringify(PASEO_KEY)}]; }`,
  ].join("\n"),
);

// 仅隔离与本轮无关的子视图与非涉事 Wizard 弹窗，保留真实 MultiRepoSidebar、CreateSessionModal、UpgradeToMultiRepoModal
const indexChildStubs: ReadonlyMap<string, string> = new Map([
  ["./client/changes/MultiRepoChangesPanel", writeTempStub("changes-panel.ts", "export function MultiRepoChangesPanel() { return null; }\n")],
  ["./client/changes/header-button", writeTempStub("header-button.ts", "export function registerMultiRepoHeaderButtons() { return () => {}; }\n")],
  ["./client/settings/RepoSetsScreen", writeTempStub("repo-sets.ts", "export function RepoSetsScreen() { return null; }\n")],
  ["./client/wizard/CreateWorkspaceScreen", writeTempStub("create-screen.ts", "export function CreateWorkspaceScreen() { return null; }\n")],
]);
const unusedWizardStubUrl = writeTempStub(
  "unused-wizard-stub.ts",
  "export const ArchiveConfirmModal = () => null; export const AttachRepoModal = () => null; export const DetachRepoConfirmModal = () => null; export const SingleWorkspaceArchiveModal = () => null;",
);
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
    if (context.parentURL?.endsWith("/index.client.tsx")) {
      const stubUrl = indexChildStubs.get(specifier);
      if (stubUrl) return { url: stubUrl, shortCircuit: true };
    }
    if (context.parentURL?.includes("/client/sidebar/")) {
      if (specifier.includes("ArchiveConfirmModal") || specifier.includes("AttachRepoModal") || specifier.includes("DetachRepoConfirmModal") || specifier.includes("SingleWorkspaceArchiveModal")) {
        return { url: unusedWizardStubUrl, shortCircuit: true };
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

const HOST_PRIMITIVES = new Set(["Pressable", "View", "Text", "Icon", "Modal", "ModalContent", "ScrollView", "FlatList", "TextInput", "Loading"]);

/** 使用 per-fiber RenderRuntime 挂载组件树，支持条件挂载子弹窗与状态更新驱动。 */
function mountWithHarness<P extends object>(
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

  const retiredRuntimes: RenderRuntime[] = [];
  scheduleActiveRerender = renderOnce;
  renderOnce();

  return {
    getNodes: () => collectAllNodes(tree),
    getPostUnmountSetStateCount: () =>
      retiredRuntimes.reduce((sum, rt) => sum + rt.postUnmountSetStateCount, 0),
    rerender: (nextProps: P) => {
      latestProps = nextProps;
      renderOnce();
    },
    unmount: () => {
      unmounted = true;
      if (scheduleActiveRerender === renderOnce) scheduleActiveRerender = null;
      for (const rt of instances.values()) {
        rt.unmounted = true; // 标记已卸载以捕获任何卸载后晚回包或定时器写状态
        retiredRuntimes.push(rt);
        for (const slot of rt.slots) {
          const val = slot.value as EffectSlot | undefined;
          if (val && typeof val.cleanup === "function") val.cleanup();
        }
      }
      instances.clear();
    },
  };
}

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

function findButtonsByLabel(nodes: RenderedNode[], labelSubstring: string): RenderedNode[] {
  return nodes.filter(
    (n) =>
      n.type === "Pressable" &&
      n.props.accessibilityRole === "button" &&
      typeof n.props.accessibilityLabel === "string" &&
      n.props.accessibilityLabel.includes(labelSubstring),
  );
}

function openLegacyManager(view:{getNodes():RenderedNode[]}):void {
  if(!findButtonByExactLabel(view.getNodes(),"快捷操作")){
    (view.getNodes().find(n=>n.props.testID==="sidebar-personal-assistant-manage-toggle")!.props.onPress as ()=>void)();
  }
  const more=findButtonByExactLabel(view.getNodes(),"快捷操作");
  assert.ok(more);
  (more.props.onPress as ()=>void)();
  const manager=findButtonByExactLabel(view.getNodes(),"旧 Bot 管理");
  assert.ok(manager);
  (manager.props.onPress as ()=>void)();
}

function findButtonByExactLabel(nodes: RenderedNode[], exactLabel: string): RenderedNode | undefined {
  return nodes.find(
    (n) =>
      n.type === "Pressable" &&
      n.props.accessibilityRole === "button" &&
      n.props.accessibilityLabel === exactLabel,
  );
}

function findOpenModals(nodes: RenderedNode[]): RenderedNode[] {
  return nodes.filter((n) => n.type === "Modal" && n.props.open === true);
}

function findModalButtonByText(modal: RenderedNode, textExact: string): RenderedNode | undefined {
  const contentNodes = collectAllNodes((modal.props.expandedChildren as RenderedNode[]) ?? []);
  return contentNodes.find(
    (n) =>
      n.type === "Pressable" &&
      collectAllNodes([n]).some((t) => t.type === "Text" && t.props.children === textExact),
  );
}

async function flushMicrotasks(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

/** 将指定源码文件解析为 TypeScript TSX AST。 */
function parseTsxAst(filePath: string): { sourceFile: ts.SourceFile; sourceText: string } {
  const sourceText = fs.readFileSync(filePath, "utf8");
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  return { sourceFile, sourceText };
}

/** 在指定 AST 中按函数名查找具名函数声明。 */
function findFunctionDeclaration(sourceFile: ts.SourceFile, fnName: string): ts.FunctionDeclaration {
  let found: ts.FunctionDeclaration | null = null;
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === fnName) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(found, `未在 ${sourceFile.fileName} 找到函数 ${fnName}`);
  return found;
}

/** 构造预检夹具供 #12 升级状态机单测使用。 */
function makePrecheck(sourceWorkspaceId = "ws-src-1"): PreUpgradeCheckOutput {
  return {
    isUpgradable: true,
    sourceWorkspaceId,
    projectId: "proj-api",
    repoRoot: "/repos/api",
    currentBranch: "feat/pay",
    headSha: "1111111111111111111111111111111111111111",
    defaultBranch: "main",
    isDirty: false,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    suggestedSourceBranch: "feat/pay-multi",
    candidateAgents: [
      {
        agentId: "agent-main-1",
        title: "主会话",
        status: "idle",
        provider: "codex",
        model: "gpt-5",
        parentAgentId: null,
        updatedAt: "2026-12-01T10:00:00.000Z",
      },
    ],
    defaultSourceAgentId: "agent-main-1",
  };
}

function makeMeta(slug = "pay-upgrade"): MultiRepoMeta {
  return {
    version: 1,
    kind: "multi-repo",
    slug,
    rootDir: `/Users/dev/.paseo/multi-workspaces/${slug}`,
    reviewedHashes: {},
    repos: [
      {
        id: "repo-api",
        projectId: "proj-api",
        alias: "api",
        repoRoot: "/repos/api",
        worktreePath: `/Users/dev/.paseo/multi-workspaces/${slug}/api`,
        baseBranch: "main",
        branch: "feat/pay-multi",
      },
    ],
    serviceAuditLog: [],
  };
}

function makeReadyUpgradeState() {
  const precheck = makePrecheck();
  const s0 = createInitialUpgradeModalState();
  const { state: s1, token } = beginPreUpgradeCheck(s0, {
    sourceWorkspaceId: "ws-src-1",
    slug: "pay-upgrade",
    preserveForm: false,
  });
  const s2 = applyPreUpgradeCheckSuccess(s1, token, precheck);
  return { state: s2, token };
}

const TEST_THEME = {
  colors: {
    surface0: "#111",
    surface1: "#222",
    surface2: "#2a2a2a",
    foreground: "#eee",
    foregroundMuted: "#888",
    border: "#333",
    accent: "#7aa2f7",
    accentForeground: "#111",
    statusDanger: "#f7796d",
    statusWarning: "#db932e",
  },
};

function makeSidebarFixtureData() {
  const wsSingleOrd = {
    id: "ws-ord-1",
    hostId: "host-1",
    projectId: "proj-ord",
    project: { key: "host-1:proj-ord" },
    projectDisplayName: "普通服务",
    projectRootPath: "/repos/ord",
    directory: "/repos/ord-wt",
    kind: "worktree",
    name: "普通单仓甲",
    title: "普通单仓甲",
    branch: "feat/ord",
    indicator: "idle",
    diffStat: { additions: 1, deletions: 0 },
    createdAt: "2026-12-01T09:00:00.000Z",
    ref: { kind: "workspace", key: "host-1:ws-ord-1", hostId: "host-1", id: "ws-ord-1" },
  };
  const ws1Repo = {
    id: "ws-1repo-1",
    hostId: "host-1",
    projectId: "proj-1repo",
    project: { key: "host-1:proj-1repo" },
    projectDisplayName: "单仓聚合",
    projectRootPath: "/repos/one",
    directory: "/repos/one",
    kind: "directory",
    name: "一仓单仓甲",
    title: "一仓单仓甲",
    branch: null,
    indicator: "running",
    diffStat: null,
    createdAt: "2026-12-01T09:01:00.000Z",
    ref: { kind: "workspace", key: "host-1:ws-1repo-1", hostId: "host-1", id: "ws-1repo-1" },
  };
  const wsMulti = {
    id: "ws-multi-1",
    hostId: "host-1",
    projectId: "proj-multi",
    project: { key: "host-1:proj-multi" },
    projectDisplayName: "订单多仓",
    projectRootPath: "/repos/multi",
    directory: "/repos/multi",
    kind: "directory",
    name: "订单多仓",
    title: "订单多仓",
    branch: null,
    indicator: "idle",
    diffStat: null,
    createdAt: "2026-12-01T09:02:00.000Z",
    ref: { kind: "workspace", key: "host-1:ws-multi-1", hostId: "host-1", id: "ws-multi-1" },
  };
  const wsOrdSingleRoot = {
    id: "ws-ord-root",
    hostId: "host-1",
    projectId: "proj-ord",
    project: { key: "host-1:proj-ord" },
    projectDisplayName: "普通服务",
    projectRootPath: "/repos/ord",
    directory: "/repos/ord-root",
    kind: "directory",
    name: "普通单主",
    title: "普通单主",
    branch: "main",
    indicator: "idle",
    diffStat: null,
    createdAt: "2026-12-01T09:03:00.000Z",
    ref: { kind: "workspace", key: "host-1:ws-ord-root", hostId: "host-1", id: "ws-ord-root" },
  };
  const wsChat = {
    id: "ws-chat-1",
    hostId: "host-1",
    projectId: "proj-chat",
    project: { key: "host-1:proj-chat" },
    projectDisplayName: ".paseo-chat",
    projectRootPath: "/Users/dev/.paseo-chat",
    directory: "/Users/dev/.paseo-chat",
    kind: "directory",
    name: ".paseo-chat",
    title: null,
    branch: null,
    indicator: "idle",
    diffStat: null,
    createdAt: "2026-12-01T09:04:00.000Z",
    ref: { kind: "workspace", key: "host-1:ws-chat-1", hostId: "host-1", id: "ws-chat-1" },
  };
  const wsBots = {
    id: "ws-bots-1",
    hostId: "host-1",
    projectId: "proj-bots",
    project: { key: "host-1:proj-bots" },
    projectDisplayName: "Bots",
    projectRootPath: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/Bots/bot-1",
    directory: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/Bots/bot-1",
    kind: "directory",
    name: "值守机器人",
    title: "值守机器人",
    branch: null,
    indicator: "idle",
    diffStat: null,
    createdAt: "2026-12-01T09:05:00.000Z",
    ref: { kind: "workspace", key: "host-1:ws-bots-1", hostId: "host-1", id: "ws-bots-1" },
  };

  const makeAgent = (id: string, workspaceId: string, title: string, parentAgentId: string | null = null, status: "idle" | "running" = "idle") => ({
    id,
    hostId: "host-1",
    workspaceId,
    provider: "codex",
    model: "gpt-5",
    status,
    title,
    cwd: `/repos/${workspaceId}`,
    requiresAttention: false,
    attentionReason: null,
    parentAgent: parentAgentId ? { id: parentAgentId, key: `host-1:${parentAgentId}` } : null,
    parentAgentId,
    labels: {},
    metadata: {},
    createdAt: "2026-12-01T10:00:00.000Z",
    ref: { kind: "agent", key: `host-1:${id}`, hostId: "host-1", id },
  });

  const rawAgents = [
    makeAgent("ag-ord-multi-1", wsSingleOrd.id, "单仓普通会话甲", null, "running"),
    makeAgent("ag-ord-multi-2", wsSingleOrd.id, "单仓普通会话乙"),
    makeAgent("ag-ord-root-1", wsOrdSingleRoot.id, "单主会话甲", null, "running"),
    makeAgent("ag-multi-lead-1", wsMulti.id, "多仓聚合主会话", null, "running"),
    makeAgent("ag-multi-child-1", wsMulti.id, "多仓子会话", "ag-multi-lead-1"),
    makeAgent("ag-chat-1", wsChat.id, "自由对话一"),
    makeAgent("ag-bots-1", wsBots.id, "机器人会话"),
  ];

  const rawProjects = [
    {
      hostId: "host-1",
      displayName: "普通服务",
      rootPath: "/repos/ord",
      kind: "git",
      ref: { kind: "project", key: "host-1:proj-ord", hostId: "host-1", id: "proj-ord" },
    },
    {
      hostId: "host-1",
      displayName: "兄弟服务",
      rootPath: "/repos/brother",
      kind: "git",
      ref: { kind: "project", key: "host-1:proj-brother", hostId: "host-1", id: "proj-brother" },
    },
    {
      hostId: "host-1",
      displayName: ".paseo-chat",
      rootPath: "/Users/dev/.paseo-chat",
      kind: "directory",
      ref: { kind: "project", key: "host-1:proj-chat", hostId: "host-1", id: "proj-chat" },
    },
    {
      hostId: "host-1",
      displayName: "Bots",
      rootPath: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/Bots",
      kind: "directory",
      ref: { kind: "project", key: "host-1:proj-bots", hostId: "host-1", id: "proj-bots" },
    },
  ];

  const oneRepoMeta: MultiRepoMeta = {
    version: 1,
    kind: "multi-repo",
    slug: "一仓单仓甲",
    rootDir: "/repos/one",
    reviewedHashes: {},
    repos: [
      {
        id: "repo-one",
        projectId: "proj-1repo",
        alias: "one-svc",
        repoRoot: "/repos/one-src",
        worktreePath: "/repos/one/one-svc",
        baseBranch: "main",
        branch: "feat/one",
      },
    ],
    serviceAuditLog: [],
  };

  const multiRepoMeta: MultiRepoMeta = {
    version: 1,
    kind: "multi-repo",
    slug: "订单多仓",
    rootDir: "/repos/multi",
    reviewedHashes: {},
    repos: [
      {
        id: "repo-order-api",
        projectId: "proj-order-api",
        alias: "order-api",
        repoRoot: "/repos/order-api",
        worktreePath: "/repos/multi/order-api",
        baseBranch: "main",
        branch: "feat/order",
      },
      {
        id: "repo-order-web",
        projectId: "proj-order-web",
        alias: "order-web",
        repoRoot: "/repos/order-web",
        worktreePath: "/repos/multi/order-web",
        baseBranch: "main",
        branch: "feat/order",
      },
    ],
    serviceAuditLog: [],
  };

  return {
    rawWorkspaces: [wsSingleOrd, ws1Repo, wsMulti, wsOrdSingleRoot, wsChat, wsBots],
    rawAgents,
    rawProjects,
    multiRepoList: [
      { workspaceId: ws1Repo.id, meta: oneRepoMeta },
      { workspaceId: wsMulti.id, meta: multiRepoMeta },
    ],
    gitProjects: {
      "/repos/ord-wt": { commonDir: "/repos/ord/.git", repoName: "普通服务" },
      "/repos/ord-root": { commonDir: "/repos/ord/.git", repoName: "普通服务" },
    },
  };
}

test("MOB001-T02: 全导航 dismiss?.() 守卫与三类创建后置失败防重送", async (t) => {
  t.after(() => {
    hooks.deregister();
    fs.rmSync(tempStubDir, { recursive: true, force: true });
    delete (globalThis as Record<string, unknown>)[HARNESS_KEY];
    delete (globalThis as Record<string, unknown>)[DATA_KEY];
    delete (globalThis as Record<string, unknown>)[PASEO_KEY];
    delete (globalThis as Record<string, unknown>)[TOAST_KEY];
    delete (globalThis as Record<string, unknown>)[QUERY_CLIENT_KEY];
    delete (globalThis as Record<string, unknown>)[RPC_KEY];
  });

  const indexMod = await import("../index.client");
  const diffModelMod = await import("../client/changes/diff-model");
  const sidebarMod = (await import("../client/sidebar/MultiRepoSidebar")) as Record<string, unknown>;
  const uiStoreMod = await import("../client/store/ui-store");

  await t.test("TC-MOB001-MR-01 (#1-#12 真实组件/注册入口驱动与权威 ID 全参数矩阵)", async () => {
    type SidebarViewFn = (props: PluginSidebarViewProps) => unknown;
    let capturedSidebarView: SidebarViewFn | null = null;
    const screens: Array<{ screenId: string; params?: Record<string, string> }> = [];
    const panels: Array<{ panelId: string; opts?: Record<string, unknown> }> = [];
    const navEvents: string[] = [];
    const toasts: Array<{ msg: string; variant?: string }> = [];

    const registerView = (openScreenImpl?: (input: { screenId: string; params?: Record<string, string> }) => void) => {
      capturedSidebarView = null;
      const fakeClient = {
        addSettingsScreen: () => () => {},
        addScreen: () => () => {},
        addSidebarView: (def: { Component: SidebarViewFn }) => {
          capturedSidebarView = def.Component;
          return () => {};
        },
        addSidebarHeaderItem: () => () => {},
        addCommandCenterItem: () => () => {},
        addWorkspacePanel: () => () => {},
        openScreen: openScreenImpl ?? ((input) => {
          screens.push(input);
          navEvents.push(`openScreen:${input.params?.entry ?? "default"}`);
        }),
        openPanel: (panelId: string, opts?: Record<string, unknown>) => {
          panels.push({ panelId, opts });
          navEvents.push(`openPanel:${panelId}:${String(opts?.workspaceId ?? "")}`);
        },
      } as unknown as PluginClientContext;
      indexMod.default(fakeClient);
      assert.ok(capturedSidebarView, "必须注册 MultiRepoSidebarView");
      return capturedSidebarView!;
    };

    const matrix = [
      { layout: { platform: "android", compact: true } as const, expectedDismiss: 1, expectDiff: false },
      { layout: { platform: "ios", compact: true } as const, expectedDismiss: 1, expectDiff: false },
      { layout: { platform: "web", compact: true } as const, expectedDismiss: 1, expectDiff: false },
      { layout: { platform: "android", compact: false } as const, expectedDismiss: 1, expectDiff: true },
      { layout: { platform: "ios", compact: false } as const, expectedDismiss: 1, expectDiff: true },
      { layout: { platform: "web", compact: false } as const, expectedDismiss: 0, expectDiff: true },
    ];

    for (const withDismiss of [true, false]) { // 同时覆盖有 dismiss 回调与 dismiss === undefined 完整全分母复放
      for (const row of matrix) {
        uiStoreMod.collapseAllSubAgents(); // 每次矩阵回放前复位父子会话折叠态，确保 #10 每轮真实驱动「展开下级会话」按钮
        uiStoreMod.getUiStoreSnapshot();
        const data = makeSidebarFixtureData();
        let quickRepoSeq = 0;
        let quickWsSeq = 0;
        let botWsSeq = 0;
        (globalThis as Record<string, unknown>)[DATA_KEY] = data;
        (globalThis as Record<string, unknown>)[TOAST_KEY] = {
          show: (msg: string, opts?: { variant?: string }) => toasts.push({ msg, variant: opts?.variant }),
        };
        (globalThis as Record<string, unknown>)[QUERY_CLIENT_KEY] = { invalidateQueries: async () => {} };
        (globalThis as Record<string, unknown>)[RPC_KEY] = {
          "multi_repo.bots_create": async () => ({
            bot: {
              id: "bot-system-dispatcher",
              name: "总控调度台",
              subtitle: "自动派发任务",
              instructions: "",
              accentColor: "#4F8EF7",
              badgeText: "总控",
              workspaceDir: "/Users/dev/.paseo/plugin-data/paseo-multi-repo/bots/bot-system-dispatcher",
              pinned: true,
              isSystem: true,
              archived: false,
              source: "local",
              createdAt: "",
              updatedAt: "",
            },
            snapshot: {
              bots: [],
              sourcesDetected: { paseoBots: false, localStore: false },
            },
          }),
          "multi_repo.pre_upgrade_check": async () => makePrecheck("ws-ord-1"),
          "multi_repo.upgrade_to_multi_repo": async () => ({
            workspaceId: "qa-upgraded-mr01",
            meta: makeMeta("qa-upgraded-mr01"),
            handoff: { status: "succeeded", newAgentId: "ag-upgrade-mr01" },
          }),
        };
        (globalThis as Record<string, unknown>)[PASEO_KEY] = {
          hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [{ serverId: "host-1" }] }) },
          providers: {
            snapshot: async () => ({
              entries: [{ provider: "codex", enabled: true, status: "ready", defaultModel: "gpt-5", models: [{ id: "gpt-5", isSelectable: true }] }],
            }),
          },
          config: { get: async () => ({ config: {} }) },
          agents: {
            create: async () => ({ id: `ag-qrepo-${++quickRepoSeq}` }),
            ref: () => ({ archive: async () => {} }),
          },
          workspaces: {
            open: async (dir?: string) => ({
              id: "ws-bot-dispatcher",
              projectId: "proj-chat",
              directory:
                typeof dir === "string"
                  ? dir
                  : "/Users/dev/.paseo/plugin-data/paseo-multi-repo/bots/bot-system-dispatcher",
            }),
            ref: (target?: unknown) => ({
              agents: {
                create: async () => ({
                  id:
                    target === "ws-bot-dispatcher"
                      ? `ag-bot-new-${++botWsSeq}`
                      : `ag-qws-${++quickWsSeq}`,
                }),
              },
            }),
          },
        };

        const View = registerView();
        let dismissCount = 0;
        const expectedDismiss = withDismiss ? row.expectedDismiss : 0;
        const openedProjects: string[] = [];
        const openedWorkspaces: string[] = [];
        const openedAgents: string[] = [];
        screens.length = 0;
        panels.length = 0;
        navEvents.length = 0;

        const mounted = mountWithHarness(View as (p: PluginSidebarViewProps) => unknown, {
          theme: TEST_THEME as PluginSidebarViewProps["theme"],
          layout: row.layout,
          active: { workspace: null, agent: null },
          navigation: {
            openProject: (ref: { id: string }) => {
              openedProjects.push(ref.id);
              navEvents.push(`openProject:${ref.id}`);
            },
            openWorkspace: (ref: { id: string }) => {
              openedWorkspaces.push(ref.id);
              navEvents.push(`openWorkspace:${ref.id}`);
            },
            openAgent: (ref: { id: string }) => {
              openedAgents.push(ref.id);
              navEvents.push(`openAgent:${ref.id}`);
            },
            openTerminal: () => {},
          },
          dismiss: (withDismiss
            ? () => {
                dismissCount += 1;
                navEvents.push("dismiss");
              }
            : undefined) as unknown as PluginSidebarViewProps["dismiss"], // 模拟运行期宿主可选省略 dismiss 回调的场景
        });

        const resetCounts = () => {
          dismissCount = 0;
          openedProjects.length = 0;
          openedWorkspaces.length = 0;
          openedAgents.length = 0;
          screens.length = 0;
          panels.length = 0;
          navEvents.length = 0;
        };

        const assertNavOrder = (expectedNav: string, caseName: string) => {
          const expectedEvents = expectedDismiss > 0 ? [expectedNav, "dismiss"] : [expectedNav];
          assert.deepEqual(
            navEvents,
            expectedEvents,
            `withDismiss=${withDismiss} layout=${JSON.stringify(row.layout)} ${caseName} 目标导航必须严格早于 dismiss`,
          );
          assert.equal(dismissCount, expectedDismiss, `${caseName} dismiss 次数校验`);
        };

        // #1: 单行 40px 工具栏不再渲染「新建工作区」「AI 建区」「收起/展开工具栏」，仅保留极小 + 手动新建多仓按钮
        assert.equal(findButtonByExactLabel(mounted.getNodes(), "新建工作区"), undefined, "工具栏不得再渲染「新建工作区」按钮");
        assert.equal(findButtonByExactLabel(mounted.getNodes(), "AI 建区"), undefined, "工具栏不得再渲染「AI 建区」按钮");
        assert.equal(findButtonByExactLabel(mounted.getNodes(), "收起工具栏"), undefined, "工具栏不得再渲染「收起工具栏」按钮");
        assert.equal(findButtonByExactLabel(mounted.getNodes(), "展开工具栏"), undefined, "工具栏不得再渲染「展开工具栏」按钮");
        const manualMultiBtn = mounted.getNodes().find(
          (n) => n.type === "Pressable" && n.props.testID === "sidebar-manual-multi-repo-btn",
        );
        assert.ok(manualMultiBtn, "单行工具栏必须保留极小 + 按钮（testID=sidebar-manual-multi-repo-btn）");
        assert.equal(manualMultiBtn.props.accessibilityLabel, "手动新建多仓工作区");
        (manualMultiBtn.props.onPress as () => void)();
        assert.equal(screens[0]?.screenId, indexMod.CREATE_MULTI_REPO_SCREEN_ID);
        assertNavOrder("openScreen:default", "#1 极小 + 手动新建多仓");
        resetCounts();

        assert.ok(mounted.getNodes().find(n=>n.props.testID==="sidebar-personal-assistant-management-panel"));
        openLegacyManager(mounted);
        const newBotSessionBtn = findButtonByExactLabel(mounted.getNodes(), "为 总控调度台 新建会话");
        assert.ok(newBotSessionBtn, "展开会话管理后 Bots 面板必须渲染「为 总控调度台 新建会话」按钮");
        await (newBotSessionBtn.props.onPress as () => Promise<void> | void)();
        await flushMicrotasks();
        assert.deepEqual(openedAgents, ["ag-bot-new-1"], "#3 总控调度台新建会话必须打开权威新建 agentId");
        assertNavOrder("openAgent:ag-bot-new-1", "#3 总控调度台新建会话");
        resetCounts();

        // #4: 确认小队区块已彻底移除，不再渲染 sidebar-teams-section
        assert.equal(
          mounted.getNodes().find((n) => n.props.testID === "sidebar-teams-section"),
          undefined,
          "侧栏必须彻底移除小队区块",
        );

        // #5: 项目分组头「+」真实按钮
        (findButtonByExactLabel(mounted.getNodes(), "在 普通服务 新建工作区")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
        assert.deepEqual(openedProjects, ["proj-ord"], "#5 必须导航到权威分组 projectId");
        assertNavOrder("openProject:proj-ord", "#5 分组头+");
        resetCounts();

        // #9: 工作区点击直导（普通单仓、多仓顶行、子仓行）
        (findButtonByExactLabel(mounted.getNodes(), "打开工作区 普通单仓甲")!.props.onPress as () => void)();
        assert.deepEqual(openedWorkspaces, ["ws-ord-1"], "#9 普通单仓必须以权威 workspaceId 导航");
        assertNavOrder("openWorkspace:ws-ord-1", "#9 普通单仓");
        resetCounts();

        (findButtonByExactLabel(mounted.getNodes(), "多仓工作区 订单多仓")!.props.onPress as () => void)();
        assert.deepEqual(openedWorkspaces, ["ws-multi-1"], "#9 多仓顶行必须以权威 workspaceId 导航");
        assertNavOrder("openWorkspace:ws-multi-1", "#9 多仓顶行");
        resetCounts();

        (findButtonByExactLabel(mounted.getNodes(), "子仓 order-api 分支 feat/order")!.props.onPress as () => void)();
        assert.deepEqual(openedWorkspaces, ["ws-multi-1"], "#9 子仓行必须以权威 workspaceId 导航");
        assertNavOrder("openWorkspace:ws-multi-1", "#9 子仓行");
        resetCounts();

        // #10: 会话点击直导（单主会话、聚合主会话、SubAgentBranch 子会话、自由对话、Bots）
        (findButtonByExactLabel(mounted.getNodes(), "打开会话 普通单主")!.props.onPress as () => void)();
        assert.deepEqual(openedAgents, ["ag-ord-root-1"], "#10 单主会话权威 agentId");
        assertNavOrder("openAgent:ag-ord-root-1", "#10 单主会话");
        resetCounts();

        (findButtonByExactLabel(mounted.getNodes(), "会话 多仓聚合主会话")!.props.onPress as () => void)();
        assert.deepEqual(openedAgents, ["ag-multi-lead-1"], "#10 多仓聚合主会话权威 agentId");
        assertNavOrder("openAgent:ag-multi-lead-1", "#10 多仓聚合主会话");
        resetCounts();

        // 展开聚合主会话下级树并实点 SubAgentBranch 子会话行，结束后折叠回初始态供后续矩阵轮次复测
        const expandChildBtn = findButtonByExactLabel(mounted.getNodes(), "展开下级会话");
        assert.ok(expandChildBtn, "#10 必须渲染子会话展开箭头");
        (expandChildBtn.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
        const childSessionBtn = findButtonByExactLabel(mounted.getNodes(), "打开子会话 多仓子会话");
        assert.ok(childSessionBtn, "#10 展开后必须渲染 SubAgentBranch 子会话行");
        (childSessionBtn.props.onPress as () => void)();
        assert.deepEqual(openedAgents, ["ag-multi-child-1"], "#10 SubAgentBranch 子会话权威 agentId");
        assertNavOrder("openAgent:ag-multi-child-1", "#10 SubAgentBranch子会话");
        resetCounts();
        const collapseChildBtn = findButtonByExactLabel(mounted.getNodes(), "折叠下级会话"); // 复位展开态保持后续矩阵轮次初始一致
        assert.ok(collapseChildBtn, "#10 展开后必须切换为折叠下级会话箭头");
        (collapseChildBtn.props.onPress as (e: unknown) => void)({ stopPropagation() {} });

        openLegacyManager(mounted);
        (findButtonByExactLabel(mounted.getNodes(), "会话 自由对话一")!.props.onPress as () => void)();
        assert.deepEqual(openedAgents, ["ag-chat-1"], "#10 自由对话权威 agentId");
        assertNavOrder("openAgent:ag-chat-1", "#10 自由对话");
        resetCounts();

        // #10 Bots 会话：V4 同列不分 Tab，直接点击归入总控调度台的 Bot 会话
        assert.equal(
          mounted.getNodes().find((n) => n.type === "Pressable" && n.props.testID === "sidebar-tab-bots"),
          undefined,
          "V4 统一工作台已移除 sidebar-tab-bots Tab",
        );
        openLegacyManager(mounted);
        const botSessionBtn = findButtonByExactLabel(mounted.getNodes(), "会话 值守机器人 · 机器人会话");
        assert.ok(botSessionBtn, "展开会话管理后必须渲染「会话 值守机器人 · 机器人会话」");
        (botSessionBtn.props.onPress as () => void)();
        assert.deepEqual(openedAgents, ["ag-bots-1"], "#10 Bots 会话权威 agentId");
        assertNavOrder("openAgent:ag-bots-1", "#10 Bots会话");
        resetCounts();
        // 复位个人助理会话管理面板为默认收起态，保证后续矩阵轮次初始一致
        const collapseAssistantManageBtn = mounted.getNodes().find(
          (n) => n.type === "Pressable" && n.props.testID === "sidebar-personal-assistant-manage-toggle",
        );
        assert.ok(collapseAssistantManageBtn, "展开态必须保留收起箭头");
        (collapseAssistantManageBtn.props.onPress as (e: unknown) => void)({ stopPropagation() {} });

        // #6: 多仓顶行 `+` -> CreateSessionModal 提交创建
        if (row.layout.platform === "web" && !row.layout.compact) {
          (findButtonByExactLabel(mounted.getNodes(), "多仓工作区 订单多仓")!.props.onPointerEnter as () => void)();
        }
        (findButtonByExactLabel(mounted.getNodes(), "在 订单多仓 新建会话")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
        await flushMicrotasks();
        await (findButtonByExactLabel(mounted.getNodes(), "创建会话")!.props.onPress as () => Promise<void> | void)();
        await flushMicrotasks();
        assert.deepEqual(openedAgents, ["ag-qws-1"], "#6 多仓顶行弹窗创建必须打开权威新建 ID");
        assertNavOrder("openAgent:ag-qws-1", "#6 多仓顶行弹窗创建");
        resetCounts();

        // #7: 子仓行 `+` -> CreateSessionModal 提交创建
        (findButtonByExactLabel(mounted.getNodes(), "新建归属子仓 order-api 的会话（实际 cwd 由宿主工作区决定）")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
        await flushMicrotasks();
        await (findButtonByExactLabel(mounted.getNodes(), "创建会话")!.props.onPress as () => Promise<void> | void)();
        await flushMicrotasks();
        assert.deepEqual(openedAgents, ["ag-qrepo-1"], "#7 子仓弹窗创建必须打开权威新建 ID");
        assertNavOrder("openAgent:ag-qrepo-1", "#7 子仓弹窗创建");
        resetCounts();

        // #8 双落点真实行尾 `+` 正常导航（桌面 web+!compact 需先触发行 hover）
        if (row.layout.platform === "web" && !row.layout.compact) {
          (findButtonByExactLabel(mounted.getNodes(), "打开工作区 一仓单仓甲")!.props.onPointerEnter as () => void)();
        }
        (findButtonByExactLabel(mounted.getNodes(), "在 一仓单仓甲 新建会话")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
        await flushMicrotasks();
        assert.deepEqual(openedAgents, ["ag-qrepo-2"], "#8 handleCreateRepoSession 必须打开权威新建 ID");
        assertNavOrder("openAgent:ag-qrepo-2", "#8 1-repo快捷创建");
        resetCounts();

        if (row.layout.platform === "web" && !row.layout.compact) {
          (findButtonByExactLabel(mounted.getNodes(), "打开工作区 普通单仓甲")!.props.onPointerEnter as () => void)();
        }
        (findButtonByExactLabel(mounted.getNodes(), "在 普通单仓甲 新建会话")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
        await flushMicrotasks();
        assert.deepEqual(openedAgents, ["ag-qws-2"], "#8 handleCreateWorkspaceSession 必须打开权威新建 ID");
        assertNavOrder("openAgent:ag-qws-2", "#8 普通单仓快捷创建");
        resetCounts();

        // #11: Diff 面板在 compact 隐藏（11 类/10 路径），在 !compact 可达（12 类/11 路径）
        if (row.layout.platform === "web" && !row.layout.compact) {
          (findButtonByExactLabel(mounted.getNodes(), "多仓工作区 订单多仓")!.props.onPointerEnter as () => void)();
        }
        (findButtonByExactLabel(mounted.getNodes(), "多仓工作区 订单多仓 操作菜单")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
        const actionModal = findOpenModals(mounted.getNodes())[0]!;
        assert.ok(actionModal, "打开多仓工作区 ActionMenu");
        const diffMenuItem = findModalButtonByText(actionModal, "聚焦多仓 Diff 面板");
        assert.equal(Boolean(diffMenuItem), row.expectDiff, `layout=${JSON.stringify(row.layout)} #11 Diff 可达性`);
        assert.equal(diffModelMod.canOpenWorkspaceChangesPanel(row.layout.compact), row.expectDiff);
        if (row.expectDiff) {
          (diffMenuItem!.props.onPress as () => void)();
          assert.deepEqual(openedWorkspaces, ["ws-multi-1"], "#11 必须打开权威多仓 workspaceId");
          assert.equal(panels[0]?.panelId, indexMod.MULTI_REPO_CHANGES_PANEL_ID);
          assert.equal(panels[0]?.opts?.workspaceId, "ws-multi-1");
          const expectedDiffEvents = expectedDismiss > 0
            ? ["openWorkspace:ws-multi-1", `openPanel:${indexMod.MULTI_REPO_CHANGES_PANEL_ID}:ws-multi-1`, "dismiss"]
            : ["openWorkspace:ws-multi-1", `openPanel:${indexMod.MULTI_REPO_CHANGES_PANEL_ID}:ws-multi-1`];
          assert.deepEqual(navEvents, expectedDiffEvents, "#11 Diff 目标导航与面板打开必须严格早于 dismiss");
          assert.equal(dismissCount, expectedDismiss, "#11 Diff dismiss");
        } else {
          (actionModal.props.onOpenChange as (o: boolean) => void)(false);
        }
        resetCounts();

        // #12: 普通单仓菜单 -> 升级为多仓工作区 -> 确认升级进入新多仓 Lead 会话
        if (row.layout.platform === "web" && !row.layout.compact) {
          (findButtonByExactLabel(mounted.getNodes(), "打开工作区 普通单仓甲")!.props.onPointerEnter as () => void)();
        }
        (findButtonByExactLabel(mounted.getNodes(), "单仓工作区 普通单仓甲 操作菜单")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
        const singleMenuModal = findOpenModals(mounted.getNodes())[0]!;
        (findModalButtonByText(singleMenuModal, "升级为多仓工作区")!.props.onPress as () => void)();
        await flushMicrotasks();
        const addBrotherMr01 = findButtonByExactLabel(mounted.getNodes(), "追加服务 兄弟服务");
        if (addBrotherMr01) {
          (addBrotherMr01.props.onPress as () => void)();
          await flushMicrotasks();
        }
        await (findButtonByExactLabel(mounted.getNodes(), "确认升级为多仓工作区")!.props.onPress as () => Promise<void> | void)();
        await flushMicrotasks();
        assert.deepEqual(openedAgents, ["ag-upgrade-mr01"], "#12 升级进入新多仓必须打开权威 Lead agentId");
        assertNavOrder("openAgent:ag-upgrade-mr01", "#12 升级进入新多仓");
        resetCounts();
        mounted.unmount();

        // #3 & #4 Workspace 兜底路径（缺少 chat/bots project 时按权威 workspaceId 导航并早于 dismiss）
        const wsFallbackData = makeSidebarFixtureData();
        wsFallbackData.rawProjects = wsFallbackData.rawProjects.filter(
          (p) => p.ref.id !== "proj-chat" && p.ref.id !== "proj-bots",
        );
        (globalThis as Record<string, unknown>)[DATA_KEY] = wsFallbackData;
        const WsFallbackView = registerView();
        resetCounts();
        const wsFallbackMounted = mountWithHarness(WsFallbackView as (p: PluginSidebarViewProps) => unknown, {
          theme: TEST_THEME as PluginSidebarViewProps["theme"],
          layout: row.layout,
          active: { workspace: null, agent: null },
          navigation: {
            openProject: (ref: { id: string }) => {
              openedProjects.push(ref.id);
              navEvents.push(`openProject:${ref.id}`);
            },
            openWorkspace: (ref: { id: string }) => {
              openedWorkspaces.push(ref.id);
              navEvents.push(`openWorkspace:${ref.id}`);
            },
            openAgent: (ref: { id: string }) => {
              openedAgents.push(ref.id);
              navEvents.push(`openAgent:${ref.id}`);
            },
            openTerminal: () => {},
          },
          dismiss: (withDismiss
            ? () => {
                dismissCount += 1;
                navEvents.push("dismiss");
              }
            : undefined) as unknown as PluginSidebarViewProps["dismiss"], // 模拟运行期宿主可选省略 dismiss 回调的场景
        });
        const fallbackExpandBtn = wsFallbackMounted.getNodes().find(
          (n) => n.type === "Pressable" && n.props.testID === "sidebar-personal-assistant-manage-toggle",
        );
        assert.ok(fallbackExpandBtn, "缺少 chat/bots project 时仍必须渲染个人助理展开箭头");
        (fallbackExpandBtn.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
        openLegacyManager(wsFallbackMounted);
        const fallbackNewBotBtn = findButtonByExactLabel(wsFallbackMounted.getNodes(), "为 总控调度台 新建会话");
        assert.ok(fallbackNewBotBtn, "缺少 chat/bots project 时展开会话管理后仍必须渲染「为 总控调度台 新建会话」");
        await (fallbackNewBotBtn.props.onPress as () => Promise<void> | void)();
        await flushMicrotasks();
        assert.deepEqual(openedAgents, ["ag-bot-new-2"], "#3 缺少 chat/bots project 兜底路径必须打开权威新建 agentId");
        assertNavOrder("openAgent:ag-bot-new-2", "#3 缺少chat/bots兜底路径");
        resetCounts();
        wsFallbackMounted.unmount();
      }
    }

    // 同步抛错时 dismiss === 0（含 #1/#2/#9/#10）
    const ThrowingView = registerView(() => {
      throw new Error("screen boom");
    });
    let errDismiss = 0;
    const errMounted = mountWithHarness(ThrowingView as (p: PluginSidebarViewProps) => unknown, {
      theme: TEST_THEME as PluginSidebarViewProps["theme"],
      layout: { platform: "android", compact: true } as const,
      active: { workspace: null, agent: null },
      navigation: {
        openProject: () => { throw new Error("proj boom"); },
        openWorkspace: () => { throw new Error("ws boom"); },
        openAgent: () => { throw new Error("agent boom"); },
        openTerminal: () => {},
      },
      dismiss: () => { errDismiss += 1; },
    });
    (findButtonByExactLabel(errMounted.getNodes(), "手动新建多仓工作区")!.props.onPress as () => void)();
    (findButtonByExactLabel(errMounted.getNodes(), "打开工作区 普通单仓甲")!.props.onPress as () => void)();
    (findButtonByExactLabel(errMounted.getNodes(), "打开会话 普通单主")!.props.onPress as () => void)();
    assert.equal(errDismiss, 0, "任意导航同步抛错时 dismiss 必须为 0");
    errMounted.unmount();

    // 保留 AST 结构守卫：MultiRepoSidebar 内严禁绕过 navigateAndDismiss 或裸调 dismiss()
    const { sourceFile } = parseTsxAst(SIDEBAR_PATH);
    const sidebarFn = findFunctionDeclaration(sourceFile, "MultiRepoSidebar");
    const guardedFlowHelpers = new Set([
      "executeCreateSessionModalSubmitFlow",
      "executeQuickCreateSessionFlow",
      "executeUpgradeEnterWorkspaceFlow",
    ]);
    const unguardedNavHits: string[] = [];
    const directDismissHits: number[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "dismiss") {
        directDismissHits.push(sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1);
      }
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "navigation" &&
        ["openProject", "openWorkspace", "openAgent"].includes(node.name.text)
      ) {
        let p: ts.Node | undefined = node.parent;
        let guarded = false;
        while (p && p !== sidebarFn) {
          if (ts.isCallExpression(p) && ts.isIdentifier(p.expression)) {
            if (p.expression.text === "navigateAndDismiss") {
              guarded = true;
              break;
            }
            const firstArg = p.arguments[0];
            if (guardedFlowHelpers.has(p.expression.text) && firstArg && ts.isObjectLiteralExpression(firstArg)) {
              const propNames = new Set(
                firstArg.properties
                  .map((prop) =>
                    ts.isShorthandPropertyAssignment(prop)
                      ? prop.name.text
                      : ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)
                        ? prop.name.text
                        : "",
                  )
                  .filter(Boolean),
              );
              if (propNames.has("dismiss") && propNames.has("layout")) {
                guarded = true;
                break;
              }
            }
          }
          p = p.parent;
        }
        if (!guarded) {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          unguardedNavHits.push(`L${line}:${node.getText(sourceFile)}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sidebarFn);
    assert.deepEqual(unguardedNavHits, [], `发现未经过 navigateAndDismiss 的裸导航引用: ${unguardedNavHits.join(", ")}`);
    assert.deepEqual(directDismissHits, [], `MultiRepoSidebar 内严禁直接调用 dismiss(): ${directDismissHits.join(", ")}`);
  });

  await t.test("TC-MOB001-MR-03 & Standards P1-1 (#6/#7): 真实 CreateSessionModal 同快照双击、失败可重试、后置导航失败关窗/刷新新 ID 可见/0 二次 RPC/toast/0 dismiss", async () => {
    const MultiRepoSidebar = sidebarMod.MultiRepoSidebar as (p: Record<string, unknown>) => unknown;
    const data = makeSidebarFixtureData();
    const toasts: Array<{ msg: string; variant?: string }> = [];
    const invalidateCalls: unknown[] = [];
    const openedAgents: string[] = [];
    let dismissCount = 0;
    let openAgentShouldThrow = false;
    let createCalls = 0;
    let shouldFailCreate = false;
    let pendingResolve: ((res: { id: string }) => void) | null = null;
    let createdSeq = 0;

    (globalThis as Record<string, unknown>)[DATA_KEY] = data;
    (globalThis as Record<string, unknown>)[TOAST_KEY] = {
      show: (msg: string, opts?: { variant?: string }) => toasts.push({ msg, variant: opts?.variant }),
    };
    (globalThis as Record<string, unknown>)[QUERY_CLIENT_KEY] = {
      invalidateQueries: async (opts: unknown) => {
        invalidateCalls.push(opts);
      },
    };
    (globalThis as Record<string, unknown>)[RPC_KEY] = {};
    (globalThis as Record<string, unknown>)[PASEO_KEY] = {
      hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [{ serverId: "host-1" }] }) },
      providers: {
        snapshot: async () => ({
          entries: [{ provider: "codex", enabled: true, status: "ready", defaultModel: "gpt-5", models: [{ id: "gpt-5", isSelectable: true }] }],
        }),
      },
      config: { get: async () => ({ config: {} }) },
      agents: {
        create: async (opts: { workspaceId: string }) => {
          createCalls += 1;
          if (shouldFailCreate) throw new Error("create rpc failed");
          const nextId = `ag-modal-repo-${++createdSeq}`;
          data.rawAgents.push({
            id: nextId,
            hostId: "host-1",
            workspaceId: opts.workspaceId,
            provider: "codex",
            model: "gpt-5",
            status: "running",
            title: `新建子仓会话-${createdSeq}`,
            cwd: "/repos/multi/order-api",
            requiresAttention: false,
            attentionReason: null,
            parentAgent: null,
            parentAgentId: null,
            labels: {},
            metadata: { multiRepoId: "repo-order-api" },
            createdAt: "2026-12-01T11:00:00.000Z",
            ref: { kind: "agent", key: `host-1:${nextId}`, hostId: "host-1", id: nextId },
          });
          return { id: nextId };
        },
        ref: () => ({ archive: async () => {} }),
      },
      workspaces: {
        ref: (wsRef: { id: string }) => ({
          agents: {
            create: async () => {
              createCalls += 1;
              if (pendingResolve === null && createdSeq === 0) {
                return await new Promise<{ id: string }>((resolve) => {
                  pendingResolve = (res) => {
                    data.rawAgents.push({
                      id: res.id,
                      hostId: "host-1",
                      workspaceId: wsRef.id,
                      provider: "codex",
                      model: "gpt-5",
                      status: "running",
                      title: "新建Lead会话",
                      cwd: "/repos/multi",
                      requiresAttention: false,
                      attentionReason: null,
                      parentAgent: null,
                      parentAgentId: null,
                      labels: {},
                      metadata: {},
                      createdAt: "2026-12-01T11:00:00.000Z",
                      ref: { kind: "agent", key: `host-1:${res.id}`, hostId: "host-1", id: res.id },
                    });
                    resolve(res);
                  };
                });
              }
              if (shouldFailCreate) throw new Error("lead create failed");
              const nextId = `ag-modal-lead-${++createdSeq}`;
              data.rawAgents.push({
                id: nextId,
                hostId: "host-1",
                workspaceId: wsRef.id,
                provider: "codex",
                model: "gpt-5",
                status: "running",
                title: `新建Lead-${createdSeq}`,
                cwd: "/repos/multi",
                requiresAttention: false,
                attentionReason: null,
                parentAgent: null,
                parentAgentId: null,
                labels: {},
                metadata: {},
                createdAt: "2026-12-01T11:00:00.000Z",
                ref: { kind: "agent", key: `host-1:${nextId}`, hostId: "host-1", id: nextId },
              });
              return { id: nextId };
            },
          },
        }),
      },
    };

    const modalSidebarProps = {
      theme: TEST_THEME,
      layout: { platform: "android", compact: true },
      active: { workspace: null, agent: null },
      navigation: {
        openProject: () => {},
        openWorkspace: () => {},
        openAgent: (ref: { id: string }) => {
          openedAgents.push(ref.id); // 收集精确导航目标 ID，防止标题撞车掩盖错误 ID
          if (openAgentShouldThrow) throw new Error("modal openAgent boom");
        },
        openTerminal: () => {},
      },
      dismiss: () => { dismissCount += 1; },
      onOpenCreateScreen: () => {},
    };
    const mounted = mountWithHarness(MultiRepoSidebar, modalSidebarProps);

    // 1. #6 真实多仓顶行 `+` 打开 CreateSessionModal，同一渲染快照连续双击「创建会话」仅发 1 次 RPC
    (findButtonByExactLabel(mounted.getNodes(), "在 订单多仓 新建会话")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
    await flushMicrotasks();
    const createModal1 = findOpenModals(mounted.getNodes())[0]!;
    assert.ok(createModal1, "#6 必须打开真实 CreateSessionModal");
    const submitBtn1 = findButtonByExactLabel(mounted.getNodes(), "创建会话")!;
    assert.ok(submitBtn1, "必须渲染「创建会话」按钮");

    // 同一渲染快照并发双击：第 2 次必须被 submittingRef 拦截，精确 1 次写 RPC
    const p1 = (submitBtn1.props.onPress as () => Promise<void> | void)();
    const p2 = (submitBtn1.props.onPress as () => Promise<void> | void)();
    await flushMicrotasks();
    assert.equal(createCalls, 1, "同一渲染快照双击「创建会话」只允许发出 1 次写 RPC");

    // 2. 放行第 1 笔 RPC，且设 openAgent 抛错：必须立即关窗、刷新列表使精确新 ID 可见、弹 toast、0 dismiss，再次点击提交按钮 0 次二次 RPC
    const invalidateBeforeLead = invalidateCalls.length;
    openAgentShouldThrow = true;
    pendingResolve!({ id: "ag-modal-lead-01" });
    await p1;
    await p2;
    await flushMicrotasks();
    assert.deepEqual(openedAgents, ["ag-modal-lead-01"], "#6 必须以精确回包 agentId 触发 openAgent");
    assert.equal(findOpenModals(mounted.getNodes()).length, 0, "#6 创建落盘后即使 openAgent 抛错也必须立即关闭弹窗");
    assert.equal(invalidateCalls.length, invalidateBeforeLead + 1, "#6 必须真实触发列表刷新/失效调用计数 +1");
    assert.ok(
      toasts.some((item) => item.msg.includes("会话已创建，但跳转失败")),
      "#6 openAgent 抛错时必须弹出「会话已创建，但跳转失败」提示",
    );
    const createdLeadRow = findButtonByExactLabel(mounted.getNodes(), "会话 新建Lead会话");
    assert.ok(createdLeadRow, "新创建的 Lead 会话必须在侧栏列表中立即可见");
    openAgentShouldThrow = false;
    openedAgents.length = 0;
    (createdLeadRow.props.onPress as () => void)();
    assert.deepEqual(openedAgents, ["ag-modal-lead-01"], "#6 列表行必须持有精确回包 agentId 而非仅匹配标题");
    assert.equal(dismissCount, 1, "从刷新列表实点新建会话成功后应正常收起抽屉");

    // 旧提交按钮即使再被程序触发也绝不再发第 2 次 RPC
    (submitBtn1.props.onPress as () => void)();
    await flushMicrotasks();
    assert.equal(createCalls, 1, "创建成功后再次点击旧提交按钮不得触发二次 RPC");

    // 3. #7 子仓 `+`：创建失败后允许用户再次重试并成功
    toasts.length = 0;
    dismissCount = 0;
    openedAgents.length = 0;
    shouldFailCreate = true;
    (findButtonByExactLabel(mounted.getNodes(), "新建归属子仓 order-api 的会话（实际 cwd 由宿主工作区决定）")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
    await flushMicrotasks();
    const submitRepoBtn = findButtonByExactLabel(mounted.getNodes(), "创建会话")!;
    await (submitRepoBtn.props.onPress as () => Promise<void> | void)();
    await flushMicrotasks();
    assert.equal(createCalls, 2, "失败请求发出 1 次 RPC");
    assert.equal(findOpenModals(mounted.getNodes()).length, 1, "创建失败时弹窗保持打开供用户重试");

    shouldFailCreate = false;
    openAgentShouldThrow = true;
    toasts.length = 0;
    const invalidateBeforeRepoRetry = invalidateCalls.length;
    const retryRepoBtn = findButtonByExactLabel(mounted.getNodes(), "创建会话")!;
    await (retryRepoBtn.props.onPress as () => Promise<void> | void)();
    await flushMicrotasks();
    assert.equal(createCalls, 3, "创建失败后必须允许用户重试成功");
    assert.deepEqual(openedAgents, ["ag-modal-repo-1"], "#7 必须以精确回包 agentId 触发 openAgent");
    assert.equal(findOpenModals(mounted.getNodes()).length, 0, "#7 重试创建落盘后立即关窗");
    assert.equal(invalidateCalls.length, invalidateBeforeRepoRetry + 1, "#7 重试创建落盘后必须真实触发列表刷新/失效调用计数 +1");
    assert.ok(
      toasts.some((item) => item.msg.includes("会话已创建，但跳转失败")),
      "#7 openAgent 抛错时必须弹出「会话已创建，但跳转失败」提示",
    );
    const createdRepoRow = findButtonByExactLabel(mounted.getNodes(), "会话 新建子仓会话-1");
    assert.ok(createdRepoRow, "#7 新建子仓会话必须在列表中可见");
    assert.equal(dismissCount, 0, "#7 openAgent 抛错时 dismiss 必须为 0");
    openAgentShouldThrow = false;
    openedAgents.length = 0;
    (createdRepoRow.props.onPress as () => void)();
    assert.deepEqual(openedAgents, ["ag-modal-repo-1"], "#7 列表行必须持有精确回包 agentId 而非仅匹配标题");
    assert.equal(createCalls, 3, "#7 从列表点击新建子仓会话不得触发二次创建 RPC");
    mounted.unmount();
  });

  await t.test("TC-MOB001-MR-03 & Spec P1-2 & Standards P1-1 (#8 双落点): 宽屏零冷却、后置失败禁用与 3000ms 自动恢复、同快照双击与弹窗取消不误杀在途锁", async () => {
    const MultiRepoSidebar = sidebarMod.MultiRepoSidebar as (p: Record<string, unknown>) => unknown;
    const navigateAndDismiss = sidebarMod.navigateAndDismiss as (
      action: () => void,
      dismiss?: () => void,
      layout?: PluginSidebarViewProps["layout"] | null,
    ) => void;
    const executeQuickCreateSessionFlow = sidebarMod.executeQuickCreateSessionFlow as (p: Record<string, unknown>) => Promise<string>;
    const data = makeSidebarFixtureData();
    const toasts: Array<{ msg: string; variant?: string }> = [];
    const openedAgents: string[] = [];
    let repoCreateCalls = 0;
    let wsCreateCalls = 0;
    let openAgentShouldThrow = false;
    let dismissShouldThrow = false;
    let dismissCount = 0;
    let holdRepoRpc: ((res: { id: string }) => void) | null = null;
    let holdWsRpc: ((res: { id: string }) => void) | null = null;
    let triggerActiveRerender: (() => void) | null = null;

    const appendAgentToFixture = (id: string, workspaceId: string, multiRepoId?: string) => {
      data.rawAgents.push({
        id,
        hostId: "host-1",
        workspaceId,
        provider: "codex",
        model: "gpt-5",
        status: "running",
        title: `快捷新建-${id}`,
        cwd: `/repos/${workspaceId}`,
        requiresAttention: false,
        attentionReason: null,
        parentAgent: null,
        parentAgentId: null,
        labels: {},
        metadata: multiRepoId ? { multiRepoId } : {},
        createdAt: "2026-12-01T11:30:00.000Z",
        ref: { kind: "agent", key: `host-1:${id}`, hostId: "host-1", id },
      });
    };

    (globalThis as Record<string, unknown>)[DATA_KEY] = data;
    (globalThis as Record<string, unknown>)[TOAST_KEY] = {
      show: (msg: string, opts?: { variant?: string }) => toasts.push({ msg, variant: opts?.variant }),
    };
    (globalThis as Record<string, unknown>)[QUERY_CLIENT_KEY] = {
      invalidateQueries: async () => {
        triggerActiveRerender?.();
      },
    };
    (globalThis as Record<string, unknown>)[RPC_KEY] = {};
    (globalThis as Record<string, unknown>)[PASEO_KEY] = {
      hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [{ serverId: "host-1" }] }) },
      providers: {
        snapshot: async () => ({
          entries: [{ provider: "codex", enabled: true, status: "ready", defaultModel: "gpt-5", models: [{ id: "gpt-5", isSelectable: true }] }],
        }),
      },
      config: { get: async () => ({ config: {} }) },
      agents: {
        create: async () => {
          repoCreateCalls += 1;
          if (holdRepoRpc) {
            const resolver = holdRepoRpc;
            holdRepoRpc = null;
            return await new Promise<{ id: string }>((r) => {
              holdRepoRpc = (v) => r(v);
              void resolver;
            });
          }
          const createdId = `ag-8repo-${repoCreateCalls}`;
          appendAgentToFixture(createdId, "ws-1repo-1", "repo-one");
          return { id: createdId };
        },
        ref: () => ({ archive: async () => {} }),
      },
      workspaces: {
        ref: () => ({
          agents: {
            create: async () => {
              wsCreateCalls += 1;
              if (holdWsRpc) {
                return await new Promise<{ id: string }>((r) => {
                  holdWsRpc = (v) => r(v);
                });
              }
              const createdId = `ag-8ws-${wsCreateCalls}`;
              appendAgentToFixture(createdId, "ws-ord-1");
              return { id: createdId };
            },
          },
        }),
      },
    };

    const baseTime = 1_764_652_800_000;
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: baseTime });
    try {
      // 0. Spec P1-2：navigateAndDismiss 与 executeQuickCreateSessionFlow 独立拆离 openAgent 与 dismiss 异常边界
      let directNavCalls = 0;
      assert.doesNotThrow(() => {
        navigateAndDismiss(
          () => { directNavCalls += 1; },
          () => { throw new Error("dismiss throw"); },
          { platform: "android", compact: true },
        );
      }, "navigateAndDismiss 在 action() 成功而 dismiss() 抛错时绝不倒退为导航失败");
      assert.equal(directNavCalls, 1);

      const isolatedLockMap = new Map<string, number>();
      let isolatedPostNavLockCalled = 0;
      const isolatedToasts: string[] = [];
      let isolatedSeq = 0;
      const isolatedOutcome = await executeQuickCreateSessionFlow({
        actionKey: "host-1:ws-isolated",
        inFlightRef: { current: null },
        allocateToken: () => ++isolatedSeq,
        lockUntilByKey: isolatedLockMap,
        now: () => baseTime,
        onBusyKeyChange: () => {},
        onPostNavLock: () => { isolatedPostNavLockCalled += 1; },
        createSession: async () => ({ id: "ag-isolated-1" }),
        onCommitted: () => {},
        openCreatedAgent: () => {},
        dismiss: () => { throw new Error("drawer dismiss failed"); },
        layout: { platform: "android", compact: true },
        onToast: (msg: string) => { isolatedToasts.push(msg); },
        createErrorPrefix: "新建会话失败",
      });
      assert.equal(isolatedOutcome, "created_and_navigated", "openAgent 成功而 dismiss 抛错绝不归为 created_nav_failed");
      assert.equal(isolatedLockMap.size, 0, "openAgent 成功而 dismiss 抛错绝不写入 3000ms 冷却锁");
      assert.equal(isolatedPostNavLockCalled, 0, "openAgent 成功而 dismiss 抛错绝不触发 3000ms 禁用态");
      assert.equal(isolatedToasts.some((m) => m.includes("打开失败")), false, "openAgent 成功而 dismiss 抛错绝不报打开失败");

      // A. web + !compact 桌面宽屏：正常成功路径绝不写入 3000ms 冷却，T+500ms 连续合法创建正常通过
      const desktopMounted = mountWithHarness(MultiRepoSidebar, {
        theme: TEST_THEME,
        layout: { platform: "web", compact: false },
        active: { workspace: null, agent: null },
        navigation: {
          openProject: () => {},
          openWorkspace: () => {},
          openAgent: (ref: { id: string }) => {
            openedAgents.push(ref.id);
            if (openAgentShouldThrow) throw new Error("desktop openAgent boom");
          },
          openTerminal: () => {},
        },
        dismiss: () => {
          dismissCount += 1;
          if (dismissShouldThrow) throw new Error("desktop dismiss boom");
        },
        onOpenCreateScreen: () => {},
      });

      (findButtonByExactLabel(desktopMounted.getNodes(), "打开工作区 一仓单仓甲")!.props.onPointerEnter as () => void)();
      (findButtonByExactLabel(desktopMounted.getNodes(), "在 一仓单仓甲 新建会话")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
      await flushMicrotasks();
      assert.equal(repoCreateCalls, 1);
      t.mock.timers.tick(500);
      (findButtonByExactLabel(desktopMounted.getNodes(), "在 一仓单仓甲 新建会话")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
      await flushMicrotasks();
      assert.equal(repoCreateCalls, 2, "web + !compact 1-repo 正常成功路径 T+500ms 必须允许连续创建");

      (findButtonByExactLabel(desktopMounted.getNodes(), "打开工作区 普通单仓甲")!.props.onPointerEnter as () => void)();
      (findButtonByExactLabel(desktopMounted.getNodes(), "在 普通单仓甲 新建会话")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
      await flushMicrotasks();
      assert.equal(wsCreateCalls, 1);
      t.mock.timers.tick(500);
      (findButtonByExactLabel(desktopMounted.getNodes(), "在 普通单仓甲 新建会话")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
      await flushMicrotasks();
      assert.equal(wsCreateCalls, 2, "web + !compact 普通单仓正常成功路径 T+500ms 必须允许连续创建");
      assert.equal(dismissCount, 0);
      desktopMounted.unmount();

      // B. 移动/紧凑端：双落点验证后置 openAgent 失败 -> 可见禁用态 + 菜单禁用态 + T+0/T+2999ms 拦截 + T+3000ms 自动恢复 + 同快照双击 + 弹窗取消不误杀 + 实点新行仅导航
      const mobileSidebarProps = {
        theme: TEST_THEME,
        layout: { platform: "ios", compact: true },
        active: { workspace: null, agent: null },
        navigation: {
          openProject: () => {},
          openWorkspace: () => {},
          openAgent: (ref: { id: string }) => {
            openedAgents.push(ref.id);
            if (openAgentShouldThrow) throw new Error("mobile openAgent fail");
          },
          openTerminal: () => {},
        },
        dismiss: () => {
          dismissCount += 1;
          if (dismissShouldThrow) throw new Error("mobile dismiss boom");
        },
        onOpenCreateScreen: () => {},
      };
      const mobileMounted = mountWithHarness(MultiRepoSidebar, mobileSidebarProps);
      triggerActiveRerender = () => mobileMounted.rerender(mobileSidebarProps);

      // B0. Spec P1-2 组件级验证：openAgent 成功而 dismiss 抛错不写锁、不报打开失败、T+0ms 可继续创建
      toasts.length = 0;
      openedAgents.length = 0;
      openAgentShouldThrow = false;
      dismissShouldThrow = true;
      (findButtonByExactLabel(mobileMounted.getNodes(), "在 普通单仓甲 新建会话")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
      await flushMicrotasks();
      assert.equal(wsCreateCalls, 3);
      assert.deepEqual(openedAgents, ["ag-8ws-3"]);
      assert.equal(toasts.some((item) => item.msg.includes("打开失败")), false, "dismiss 抛错绝不能报打开失败");
      assert.equal(findButtonByExactLabel(mobileMounted.getNodes(), "在 普通单仓甲 新建会话")!.props.disabled, false, "dismiss 抛错绝不能触发 3000ms 冷却锁");
      (findButtonByExactLabel(mobileMounted.getNodes(), "在 普通单仓甲 新建会话")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
      await flushMicrotasks();
      assert.equal(wsCreateCalls, 4, "dismiss 抛错后 T+0ms 必须允许立刻再次创建");
      dismissShouldThrow = false;

      for (const entry of [
        {
          name: "handleCreateRepoSession (1-repo metadata)",
          plusLabel: "在 一仓单仓甲 新建会话",
          menuLabel: "聚合工作区 一仓单仓甲 操作菜单",
          workspaceId: "ws-1repo-1",
          multiRepoId: "repo-one",
          getCalls: () => repoCreateCalls,
        },
        {
          name: "handleCreateWorkspaceSession (普通单仓)",
          plusLabel: "在 普通单仓甲 新建会话",
          menuLabel: "单仓工作区 普通单仓甲 操作菜单",
          workspaceId: "ws-ord-1",
          multiRepoId: undefined,
          getCalls: () => wsCreateCalls,
        },
      ]) {
        const baselineCalls = entry.getCalls();
        toasts.length = 0;
        openedAgents.length = 0;
        openAgentShouldThrow = false;

        const paseoObj = (globalThis as Record<string, any>)[PASEO_KEY];
        // B-fail-retry. Standards P1-2：真实创建 RPC 失败后零冷却锁，立即可重试成功
        if (entry.name.includes("Repo")) {
          paseoObj.agents.create = async () => {
            repoCreateCalls += 1;
            throw new Error("repo rpc failed");
          };
        } else {
          paseoObj.workspaces.ref = () => ({
            agents: {
              create: async () => {
                wsCreateCalls += 1;
                throw new Error("ws rpc failed");
              },
            },
          });
        }
        await (findButtonByExactLabel(mobileMounted.getNodes(), entry.plusLabel)!.props.onPress as (e: unknown) => Promise<void> | void)({ stopPropagation() {} });
        await flushMicrotasks();
        assert.equal(entry.getCalls(), baselineCalls + 1, `${entry.name} 真实创建失败发出 1 次 RPC`);
        assert.equal(findButtonByExactLabel(mobileMounted.getNodes(), entry.plusLabel)!.props.disabled, false, `${entry.name} 创建 RPC 失败绝不写入 3000ms 冷却锁`);
        assert.ok(toasts.some((item) => item.variant === "error"), `${entry.name} 创建 RPC 失败应展示错误 toast`);

        if (entry.name.includes("Repo")) {
          paseoObj.agents.create = async () => {
            repoCreateCalls += 1;
            const id = `ag-retry-ok-${repoCreateCalls}`;
            appendAgentToFixture(id, entry.workspaceId, entry.multiRepoId);
            return { id };
          };
        } else {
          paseoObj.workspaces.ref = () => ({
            agents: {
              create: async () => {
                wsCreateCalls += 1;
                const id = `ag-retry-ok-${wsCreateCalls}`;
                appendAgentToFixture(id, entry.workspaceId, entry.multiRepoId);
                return { id };
              },
            },
          });
        }
        await (findButtonByExactLabel(mobileMounted.getNodes(), entry.plusLabel)!.props.onPress as (e: unknown) => Promise<void> | void)({ stopPropagation() {} });
        await flushMicrotasks();
        assert.equal(entry.getCalls(), baselineCalls + 2, `${entry.name} 创建 RPC 失败后 T+0ms 必须允许立刻重试成功`);

        // B1. 同快照并发双击 + 弹窗打开/取消不误杀在途快捷创建锁
        const postFailBaseline = entry.getCalls();
        const postFailId = `ag-postfail-${postFailBaseline}`;
        let resolver!: (res: { id: string }) => void;
        if (entry.name.includes("Repo")) {
          paseoObj.agents.create = () => {
            repoCreateCalls += 1;
            return new Promise<{ id: string }>((r) => { resolver = r; });
          };
        } else {
          paseoObj.workspaces.ref = () => ({
            agents: {
              create: () => {
                wsCreateCalls += 1;
                return new Promise<{ id: string }>((r) => { resolver = r; });
              },
            },
          });
        }

        const plusBtnSameRender = findButtonByExactLabel(mobileMounted.getNodes(), entry.plusLabel)!;
        const pClick1 = (plusBtnSameRender.props.onPress as (e: unknown) => Promise<void> | void)({ stopPropagation() {} });
        const pClick2 = (plusBtnSameRender.props.onPress as (e: unknown) => Promise<void> | void)({ stopPropagation() {} });
        await flushMicrotasks();
        assert.equal(entry.getCalls(), postFailBaseline + 1, `${entry.name} 同一渲染并发双击只能发 1 次 RPC`);

        // 打开再取消 CreateSessionModal 严禁清掉正在进行的快捷创建在途锁
        (findButtonByExactLabel(mobileMounted.getNodes(), "在 订单多仓 新建会话")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
        await flushMicrotasks();
        const modal = findOpenModals(mobileMounted.getNodes())[0]!;
        (modal.props.onOpenChange as (o: boolean) => void)(false);
        await flushMicrotasks();

        (plusBtnSameRender.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
        await flushMicrotasks();
        assert.equal(entry.getCalls(), postFailBaseline + 1, `${entry.name} 弹窗取消后不得清空无关在途快捷创建锁`);

        // 释放挂起 RPC 并触发后置 openAgent 抛错
        openAgentShouldThrow = true;
        appendAgentToFixture(postFailId, entry.workspaceId, entry.multiRepoId);
        resolver({ id: postFailId });
        await pClick1;
        await pClick2;
        await flushMicrotasks();
        mobileMounted.rerender(mobileSidebarProps);

        // Standards P1-2：后置导航失败后，依据回包真实 agentId 在列表中定位新会话行并实点，仅触发导航、0 次新建 RPC
        openAgentShouldThrow = false;
        openedAgents.length = 0;
        const createdSessionBtn = findButtonByExactLabel(mobileMounted.getNodes(), `打开子会话 快捷新建-${postFailId}`); // SingleWorkspaceRow 多会话下渲染为 SubAgentBranch「打开子会话 ...」
        assert.ok(createdSessionBtn, `${entry.name} 后置导航失败后新会话行必须依据真实回包 ID 出现在侧栏列表中`);
        (createdSessionBtn.props.onPress as () => void)();
        assert.deepEqual(openedAgents, [postFailId], `${entry.name} 实点列表新会话行必须使用真实回包 agentId 导航`);
        assert.equal(entry.getCalls(), postFailBaseline + 1, `${entry.name} 实点列表新会话行绝不得再发新建 RPC`);
        openAgentShouldThrow = true;

        // B2. 验证 T+0 和 T+2999ms 行尾 `+` 与 ActionMenu 「在工作区新建会话」均可见禁用且 handler 拦截提示
        for (const stepMs of [0, 2999]) {
          if (stepMs > 0) t.mock.timers.tick(2999);
          const lockedPlus = findButtonByExactLabel(mobileMounted.getNodes(), entry.plusLabel)!;
          assert.equal(lockedPlus.props.disabled, true, `${entry.name} T+${stepMs}ms 行尾 + 必须可见禁用`);
          assert.deepEqual(lockedPlus.props.accessibilityState, { disabled: true }, `${entry.name} T+${stepMs}ms 行尾 + accessibilityState.disabled`);

          (findButtonByExactLabel(mobileMounted.getNodes(), entry.menuLabel)!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
          const menuModal = findOpenModals(mobileMounted.getNodes())[0]!;
          const menuCreateItem = findModalButtonByText(menuModal, "在工作区新建会话")!;
          assert.ok(menuCreateItem, `${entry.name} 菜单必须包含「在工作区新建会话」`);
          assert.equal(menuCreateItem.props.disabled, true, `${entry.name} T+${stepMs}ms 菜单项必须可见禁用`);
          assert.deepEqual(menuCreateItem.props.accessibilityState, { disabled: true });
          (menuModal.props.onOpenChange as (o: boolean) => void)(false);

          // 直接调用 handler 也必须被同步锁拦下且发提示、0 RPC
          toasts.length = 0;
          await (lockedPlus.props.onPress as (e: unknown) => Promise<void> | void)({ stopPropagation() {} });
          await flushMicrotasks();
          assert.equal(entry.getCalls(), postFailBaseline + 1, `${entry.name} T+${stepMs}ms 不得重发创建 RPC`);
          assert.ok(toasts.some((item) => item.msg.includes("会话刚刚已创建")));
        }

        // B3. T+3000ms（再 tick 1ms）定时器自动解除禁用态，可恢复正常创建
        t.mock.timers.tick(1);
        await flushMicrotasks();
        const unlockedPlus = findButtonByExactLabel(mobileMounted.getNodes(), entry.plusLabel)!;
        assert.equal(unlockedPlus.props.disabled, false, `${entry.name} T+3000ms 行尾 + 必须自动恢复可用`);
        openAgentShouldThrow = false;
        if (entry.name.includes("Repo")) {
          paseoObj.agents.create = async () => {
            repoCreateCalls += 1;
            const id = `ag-recovered-repo-${repoCreateCalls}`;
            appendAgentToFixture(id, entry.workspaceId, entry.multiRepoId);
            return { id };
          };
        } else {
          paseoObj.workspaces.ref = () => ({
            agents: {
              create: async () => {
                wsCreateCalls += 1;
                const id = `ag-recovered-ws-${wsCreateCalls}`;
                appendAgentToFixture(id, entry.workspaceId, entry.multiRepoId);
                return { id };
              },
            },
          });
        }
        await (unlockedPlus.props.onPress as (e: unknown) => Promise<void> | void)({ stopPropagation() {} });
        await flushMicrotasks();
        assert.equal(entry.getCalls(), postFailBaseline + 2, `${entry.name} T+3000ms 自动恢复后必须可正常再次创建`);
      }

      mobileMounted.unmount();

      // C. Spec P1-2 卸载时序守卫：① 3000ms 活跃计时器期间卸载立即清理且零 setState；② 卸载后晚回包（含后置导航抛错）绝不写状态、绝不新建 3000ms 计时器
      {
        const unmountMounted = mountWithHarness(MultiRepoSidebar, mobileSidebarProps);
        triggerActiveRerender = () => unmountMounted.rerender(mobileSidebarProps);
        openAgentShouldThrow = true;
        (findButtonByExactLabel(unmountMounted.getNodes(), "在 普通单仓甲 新建会话")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
        await flushMicrotasks();
        assert.equal(findButtonByExactLabel(unmountMounted.getNodes(), "在 普通单仓甲 新建会话")!.props.disabled, true, "卸载前 3000ms 计时器必须处于活跃禁用期");
        unmountMounted.unmount();
        t.mock.timers.tick(3000);
        await flushMicrotasks();
        assert.equal(unmountMounted.getPostUnmountSetStateCount(), 0, "3000ms 活跃计时器期间卸载后，到期绝不得执行任何 setState");
      }

      {
        let lateResolve!: (res: { id: string }) => void;
        const paseoObj = (globalThis as Record<string, any>)[PASEO_KEY];
        paseoObj.workspaces.ref = () => ({
          agents: {
            create: () => new Promise<{ id: string }>((r) => { lateResolve = r; }),
          },
        });
        const lateMounted = mountWithHarness(MultiRepoSidebar, mobileSidebarProps);
        triggerActiveRerender = () => lateMounted.rerender(mobileSidebarProps);
        openAgentShouldThrow = true;

        (findButtonByExactLabel(lateMounted.getNodes(), "在 普通单仓甲 新建会话")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
        await flushMicrotasks();

        const origSetTimeout = globalThis.setTimeout;
        let postUnmountLockTimers = 0;
        (globalThis as Record<string, unknown>).setTimeout = ((fn: Parameters<typeof setTimeout>[0], delay?: number, ...args: unknown[]) => { // 兼容 Node 类型定义，拦截 3000ms 锁定定时器创建
          if (delay === 3000) postUnmountLockTimers += 1;
          return origSetTimeout(fn, delay, ...(args as []));
        }) as typeof setTimeout;

        try {
          lateMounted.unmount();
          lateResolve({ id: "ag-late-after-unmount" });
          await flushMicrotasks();
          t.mock.timers.tick(3000);
          await flushMicrotasks();
          assert.equal(lateMounted.getPostUnmountSetStateCount(), 0, "卸载后晚回包（含后置导航抛错）绝不得写入任何 React 状态");
          assert.equal(postUnmountLockTimers, 0, "卸载后晚回包（含后置导航抛错）绝不得新建 3000ms 计时器");
        } finally {
          globalThis.setTimeout = origSetTimeout;
        }
      }
    } finally {
      t.mock.timers.reset();
    }
  });

  await t.test("TC-MOB001-MR-03 (#12 真实 UpgradeToMultiRepoModal 三路径 + 保留双代次守卫): 全成功 / 部分成功直进 / 重试成功", async () => {
    const MultiRepoSidebar = sidebarMod.MultiRepoSidebar as (p: Record<string, unknown>) => unknown;
    const executeUpgradeEnterWorkspaceFlow = sidebarMod.executeUpgradeEnterWorkspaceFlow as (p: {
      workspaceId: string;
      hostId: string;
      newAgentId?: string;
      clearGitCache: () => void;
      refreshList: () => void;
      openAgent: (id: string) => void;
      openWorkspace: (id: string) => void;
      dismiss?: () => void;
      layout?: PluginSidebarViewProps["layout"] | null;
      onNavigationError: (msg: string) => void;
    }) => boolean;

    const data = makeSidebarFixtureData();
    const toasts: Array<{ msg: string; variant?: string }> = [];
    const invalidateCalls: unknown[] = [];
    const openedAgents: string[] = [];
    const openedWorkspaces: string[] = [];
    let dismissCount = 0;
    let openAgentShouldThrow = false;
    let openWorkspaceShouldThrow = false;
    let upgradeRpcCalls = 0;
    let retryRpcCalls = 0;
    let upgradeOutcomeMode: "full_success" | "partial_failed" = "full_success";
    let retryNewAgentId: string | undefined = "ag-retry-lead-01";

    (globalThis as Record<string, unknown>)[DATA_KEY] = data;
    (globalThis as Record<string, unknown>)[TOAST_KEY] = {
      show: (msg: string, opts?: { variant?: string }) => toasts.push({ msg, variant: opts?.variant }),
    };
    (globalThis as Record<string, unknown>)[QUERY_CLIENT_KEY] = {
      invalidateQueries: async (opts: unknown) => { invalidateCalls.push(opts); },
    };
    (globalThis as Record<string, unknown>)[PASEO_KEY] = {
      hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [{ serverId: "host-1" }] }) },
      agents: { ref: () => ({ archive: async () => {} }) },
      workspaces: { ref: () => ({ agents: { create: async () => ({ id: "ag-noop" }) } }) },
    };
    (globalThis as Record<string, unknown>)[RPC_KEY] = {
      "multi_repo.pre_upgrade_check": async () => makePrecheck("ws-ord-1"),
      "multi_repo.upgrade_to_multi_repo": async () => {
        upgradeRpcCalls += 1;
        if (upgradeOutcomeMode === "full_success") {
          return {
            workspaceId: "qa-upgraded-01",
            meta: makeMeta("qa-upgraded"),
            handoff: { status: "succeeded", newAgentId: "ag-upgrade-lead-01" },
          } satisfies UpgradeToMultiRepoOutput;
        }
        return {
          workspaceId: "qa-upgraded-01",
          meta: {
            ...makeMeta("qa-upgraded"),
            upgradedFrom: {
              sourceWorkspaceId: "ws-ord-1",
              upgradedAt: "2026-12-01T10:05:00.000Z",
              handoff: {
                status: "failed",
                sourceAgentId: "agent-main-1",
                lastError: "handoff timeout",
                updatedAt: "2026-12-01T10:05:00.000Z",
              },
            },
          },
          handoff: {
            status: "failed",
            error: "handoff timeout",
            sourceAgentId: "agent-main-1",
          },
        } satisfies UpgradeToMultiRepoOutput;
      },
      "multi_repo.retry_upgrade_handoff": async () => {
        retryRpcCalls += 1;
        return {
          targetWorkspaceId: "qa-upgraded-01",
          handoff: retryNewAgentId
            ? { status: "succeeded", newAgentId: retryNewAgentId }
            : { status: "succeeded" },
        };
      },
    };

    const mounted = mountWithHarness(MultiRepoSidebar, {
      theme: TEST_THEME,
      layout: { platform: "android", compact: true },
      active: { workspace: null, agent: null },
      navigation: {
        openProject: () => {},
        openWorkspace: (ref: { id: string }) => {
          openedWorkspaces.push(ref.id);
          if (openWorkspaceShouldThrow) throw new Error("upgrade openWorkspace boom");
        },
        openAgent: (ref: { id: string }) => {
          openedAgents.push(ref.id);
          if (openAgentShouldThrow) throw new Error("upgrade openAgent boom");
        },
        openTerminal: () => {},
      },
      dismiss: () => { dismissCount += 1; },
      onOpenCreateScreen: () => {},
    });

    const openUpgradeModalFromSidebar = async () => {
      await flushMicrotasks();
      (findButtonByExactLabel(mounted.getNodes(), "单仓工作区 普通单仓甲 操作菜单")!.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
      const actionMenu = findOpenModals(mounted.getNodes())[0]!;
      (findModalButtonByText(actionMenu, "升级为多仓工作区")!.props.onPress as () => void)();
      await flushMicrotasks();
      const addBrotherBtn = findButtonByExactLabel(mounted.getNodes(), "追加服务 兄弟服务");
      if (addBrotherBtn) {
        (addBrotherBtn.props.onPress as () => void)();
        await flushMicrotasks();
      }
      const upgradeModal = findOpenModals(mounted.getNodes())[0]!;
      assert.ok(upgradeModal, "必须打开真实 UpgradeToMultiRepoModal");
      return upgradeModal;
    };

    // 路径 1：全成功 + openAgent 抛错隔离（不回落 openWorkspace、0 dismiss、弹 toast、关闭弹窗）
    upgradeOutcomeMode = "full_success";
    openAgentShouldThrow = true;
    await openUpgradeModalFromSidebar();
    const confirmBtn1 = findButtonByExactLabel(mounted.getNodes(), "确认升级为多仓工作区")!;
    assert.ok(confirmBtn1);
    await (confirmBtn1.props.onPress as () => Promise<void> | void)();
    await flushMicrotasks();
    assert.deepEqual(openedAgents, ["ag-upgrade-lead-01"], "#12 全成功必须尝试打开新 Lead 会话");
    assert.deepEqual(openedWorkspaces, [], "#12 openAgent 抛错绝不回落 openWorkspace");
    assert.equal(dismissCount, 0, "#12 导航抛错 dismiss 必须为 0");
    assert.equal(findOpenModals(mounted.getNodes()).length, 0, "#12 全成功后必须关闭弹窗");
    assert.ok(toasts.some((item) => item.msg.includes("自动进入失败")));

    // 路径 2：部分成功直进（正常跳转 + openWorkspaceShouldThrow 后置导航失败：关窗、刷新、toast、0 dismiss、0 重复升级）
    for (const shouldThrowWs of [false, true]) {
      openedAgents.length = 0;
      openedWorkspaces.length = 0;
      dismissCount = 0;
      toasts.length = 0;
      openAgentShouldThrow = false;
      openWorkspaceShouldThrow = shouldThrowWs;
      upgradeOutcomeMode = "partial_failed";
      const upgradeCallsBefore = upgradeRpcCalls;
      const invalidateBefore = invalidateCalls.length;
      await openUpgradeModalFromSidebar();
      await (findButtonByExactLabel(mounted.getNodes(), "确认升级为多仓工作区")!.props.onPress as () => Promise<void> | void)();
      await flushMicrotasks();
      const directEnterBtn = findButtonByExactLabel(mounted.getNodes(), "直接进入新多仓")!;
      assert.ok(directEnterBtn, "#12 部分成功必须渲染「直接进入新多仓」按钮");
      (directEnterBtn.props.onPress as () => void)();
      assert.deepEqual(openedWorkspaces, ["qa-upgraded-01"], "#12 生产部分成功直进必须仅以 workspaceId 导航");
      assert.deepEqual(openedAgents, [], "#12 生产部分成功直进绝不调用 openAgent");
      assert.equal(findOpenModals(mounted.getNodes()).length, 0, "#12 部分成功直进点击后必须立即关窗");
      assert.ok(invalidateCalls.length > invalidateBefore, "#12 部分成功直进必须刷新侧栏列表");
      assert.equal(upgradeRpcCalls, upgradeCallsBefore + 1, "#12 绝不得重复触发升级 RPC");
      if (shouldThrowWs) {
        assert.equal(dismissCount, 0, "#12 部分成功直进 openWorkspace 抛错时 dismiss 必须为 0");
        assert.ok(toasts.some((item) => item.msg.includes("自动进入失败")), "#12 部分成功直进 openWorkspace 抛错必须弹失败 toast");
      } else {
        assert.equal(dismissCount, 1, "#12 直进成功应调用 1 次 dismiss");
      }
    }
    openWorkspaceShouldThrow = false;

    // 路径 2b（合成场景，严格与生产 workspaceId-only 区分）：当编排器收到合成 newAgentId 且 openAgent 抛错时，绝不回落 openWorkspace
    {
      let synthAgent = 0;
      let synthWs = 0;
      let synthDismiss = 0;
      const synthOk = executeUpgradeEnterWorkspaceFlow({
        workspaceId: "qa-upgraded-01",
        hostId: "host-1",
        newAgentId: "synthetic-agent-id",
        clearGitCache: () => {},
        refreshList: () => {},
        openAgent: () => { synthAgent += 1; throw new Error("synth openAgent boom"); },
        openWorkspace: () => { synthWs += 1; },
        dismiss: () => { synthDismiss += 1; },
        layout: { platform: "android", compact: true },
        onNavigationError: () => {},
      });
      assert.equal(synthOk, false);
      assert.equal(synthAgent, 1);
      assert.equal(synthWs, 0, "合成 newAgentId 场景下 openAgent 抛错不得回落 openWorkspace");
      assert.equal(synthDismiss, 0);
    }

    // 路径 3：重试移交成功（含 有/无 newAgentId × 正常与后置 openAgent/openWorkspace 失败隔离）
    for (const candidateRetryAgentId of ["ag-retry-lead-01", undefined]) {
      for (const shouldThrowNav of [false, true]) {
        openedAgents.length = 0;
        openedWorkspaces.length = 0;
        dismissCount = 0;
        toasts.length = 0;
        retryNewAgentId = candidateRetryAgentId;
        upgradeOutcomeMode = "partial_failed";
        openAgentShouldThrow = Boolean(candidateRetryAgentId && shouldThrowNav);
        openWorkspaceShouldThrow = Boolean(!candidateRetryAgentId && shouldThrowNav);
        const upgradeCallsBefore = upgradeRpcCalls;
        const retryCallsBefore = retryRpcCalls;
        const invalidateBefore = invalidateCalls.length;
        await openUpgradeModalFromSidebar();
        await (findButtonByExactLabel(mounted.getNodes(), "确认升级为多仓工作区")!.props.onPress as () => Promise<void> | void)();
        await flushMicrotasks();
        const retryBtn = findButtonByExactLabel(mounted.getNodes(), "重试移交")!;
        assert.ok(retryBtn, "#12 部分成功必须渲染「重试移交」按钮");
        await (retryBtn.props.onPress as () => Promise<void> | void)();
        await flushMicrotasks();
        if (candidateRetryAgentId) {
          assert.deepEqual(openedAgents, [candidateRetryAgentId], "#12 重试移交带 newAgentId 必须进 openAgent");
          assert.deepEqual(openedWorkspaces, [], "#12 重试移交带 newAgentId 后置抛错绝不回落 openWorkspace");
        } else {
          assert.deepEqual(openedWorkspaces, ["qa-upgraded-01"], "#12 重试移交无 newAgentId 必须进 openWorkspace");
          assert.deepEqual(openedAgents, []);
        }
        assert.equal(findOpenModals(mounted.getNodes()).length, 0, "#12 重试成功后必须关闭弹窗");
        assert.ok(invalidateCalls.length > invalidateBefore, "#12 重试成功后必须刷新列表");
        assert.equal(upgradeRpcCalls, upgradeCallsBefore + 1, "#12 绝不得触发重复升级 RPC");
        assert.equal(retryRpcCalls, retryCallsBefore + 1, "#12 绝不得触发重复重试 RPC");
        if (shouldThrowNav) {
          assert.equal(dismissCount, 0, "#12 重试后置导航抛错时 dismiss 必须为 0");
          assert.ok(toasts.some((item) => item.msg.includes("自动进入失败")), "#12 重试后置导航抛错必须弹失败 toast");
        } else {
          assert.equal(dismissCount, 1, "#12 重试导航成功应调用 1 次 dismiss");
        }
      }
    }
    openAgentShouldThrow = false;
    openWorkspaceShouldThrow = false;

    mounted.unmount();

    // 保留全部既有过期回包双代次守卫测试（executeGuardedUpgradeSubmit & executeGuardedRetryHandoff）
    for (const newAgentId of ["qa-handoff-01", undefined]) {
      const { state: baseState, token } = makeReadyUpgradeState();
      let currentState = beginUpgradeSubmit(baseState);
      let upgradeRpcCount = 0;
      let entered = 0;
      const submitResult = await executeGuardedUpgradeSubmit({
        getContext: () => ({ mounted: true, open: true, sourceWorkspaceId: "ws-src-1", epoch: 1 }),
        ticket: { epoch: 1, sourceWorkspaceId: "ws-src-1" },
        submitToken: token,
        getState: () => currentState,
        runRpc: async () => {
          upgradeRpcCount += 1;
          return {
            workspaceId: "qa-upgraded-01",
            meta: makeMeta(),
            sourceWorkspacePreserved: true,
            handoff: newAgentId ? { status: "succeeded", newAgentId } : { status: "skipped" },
          } as UpgradeToMultiRepoOutput;
        },
        onInvalidateGlobalCache: () => {},
        onApplyState: (next) => { currentState = next; },
        onToast: () => {},
        onEnterWorkspace: () => {
          entered += 1;
          throw new Error("enter workspace failed after upgrade");
        },
      });
      assert.equal(upgradeRpcCount, 1);
      assert.equal(entered, 1);
      assert.equal(submitResult.outcome, "applied_success", "后置跳转抛错绝不可将升级标为 applied_error");
      assert.equal(currentState.phase, "completed", "状态机必须保持 completed 而非 error/ready");
    }

    // 保留部分成功态 + 重试成功跳转失败隔离 + 过期 epoch 丢弃断言
    {
      const { state: baseState, token } = makeReadyUpgradeState();
      let partialState = beginUpgradeSubmit(baseState);
      const partialRes = await executeGuardedUpgradeSubmit({
        getContext: () => ({ mounted: true, open: true, sourceWorkspaceId: "ws-src-1", epoch: 1 }),
        ticket: { epoch: 1, sourceWorkspaceId: "ws-src-1" },
        submitToken: token,
        getState: () => partialState,
        runRpc: async () => ({
          workspaceId: "qa-upgraded-01",
          meta: makeMeta(),
          sourceWorkspacePreserved: true,
          handoff: { status: "failed", error: "handoff timeout", sourceAgentId: "agent-main-1", targetWorkspaceId: "qa-upgraded-01" },
        }),
        onInvalidateGlobalCache: () => {},
        onApplyState: (next) => { partialState = next; },
        onToast: () => {},
        onEnterWorkspace: () => { assert.fail("部分成功不可自动跳转"); },
      });
      assert.equal(partialRes.outcome, "applied_partial");
      assert.equal(partialState.phase, "partial_success");

      let retryingState = beginRetryUpgradeHandoff(partialState);
      const retryRes = await executeGuardedRetryHandoff({
        getContext: () => ({ mounted: true, open: true, sourceWorkspaceId: "ws-src-1", epoch: 2 }),
        ticket: { epoch: 2, sourceWorkspaceId: "ws-src-1" },
        submitToken: token,
        getState: () => retryingState,
        runRpc: async () => ({
          targetWorkspaceId: "qa-upgraded-01",
          handoff: { status: "succeeded", newAgentId: "qa-handoff-02" },
        }),
        onInvalidateGlobalCache: () => {},
        onApplyState: (next) => { retryingState = next; },
        onToast: () => {},
        onEnterWorkspace: () => { throw new Error("retry nav error"); },
      });
      assert.equal(retryRes.outcome, "applied_success");
      assert.equal(retryingState.phase, "completed");
      assert.equal(retryingState.retryError, null, "后置跳转抛错绝不可回写为 retryError");

      // 过期 epoch 守卫：切目标/关窗导致 epoch 推进后，迟到回包不得触发局部写入或跳转
      let staleEntered = 0;
      const staleRes = await executeGuardedUpgradeSubmit({
        getContext: () => ({ mounted: true, open: true, sourceWorkspaceId: "ws-src-1", epoch: 99 }),
        ticket: { epoch: 1, sourceWorkspaceId: "ws-src-1" },
        submitToken: token,
        getState: () => beginUpgradeSubmit(baseState),
        runRpc: async () => ({
          workspaceId: "qa-upgraded-stale",
          meta: makeMeta(),
          sourceWorkspacePreserved: true,
          handoff: { status: "succeeded", newAgentId: "ag-stale" },
        }),
        onInvalidateGlobalCache: () => {},
        onApplyState: () => { assert.fail("过期 epoch 严禁回写局部状态"); },
        onToast: () => { assert.fail("过期 epoch 严禁弹 toast"); },
        onEnterWorkspace: () => { staleEntered += 1; },
      });
      assert.equal(staleRes.outcome, "stale_ignored");
      assert.equal(staleEntered, 0);
    }

    const upgradeModalSrc = fs.readFileSync(UPGRADE_MODAL_PATH, "utf8");
    assert.match(upgradeModalSrc, /try\s*\{\s*onEnterNewWorkspace/, "UpgradeToMultiRepoModal.tsx handleEnterWorkspace 必须独立 try/catch onEnterNewWorkspace");
  });

  await t.test("TC-W2-MOB-390: TaskFlowSidebar 极简新需求直调 startAiSessionPlanningRpc（含空值/报错负例）且无头部重复入口", async () => {
    type SidebarViewFn = (props: PluginSidebarViewProps) => unknown;
    let capturedSidebarView: SidebarViewFn | null = null;
    const screens: Array<{ screenId: string; params?: Record<string, string> }> = [];
    const panels: Array<{ panelId: string; opts?: Record<string, unknown> }> = [];
    const headerItems: Array<{ id: string }> = [];

    const fakeClient = {
      addSettingsScreen: () => () => {},
      addScreen: () => () => {},
      addSidebarView: (def: { Component: SidebarViewFn }) => {
        capturedSidebarView = def.Component;
        return () => {};
      },
      addSidebarHeaderItem: (item: { id: string }) => {
        headerItems.push(item);
        return () => {};
      },
      addCommandCenterItem: () => () => {},
      addWorkspacePanel: () => () => {},
      openScreen: (input: { screenId: string; params?: Record<string, string> }) => {
        screens.push(input);
      },
      openPanel: (panelId: string, opts?: Record<string, unknown>) => {
        panels.push({ panelId, opts });
      },
    } as unknown as PluginClientContext;
    indexMod.default(fakeClient);
    assert.ok(capturedSidebarView, "必须注册 MultiRepoSidebarView");
    assert.deepEqual(headerItems, [], "不得再向宿主侧栏头部注册任何重复建区入口");
    const SidebarView: SidebarViewFn = capturedSidebarView;

    const matrix = [
      { layout: { platform: "android", compact: true } as const, expectedDismiss: 1 },
      { layout: { platform: "ios", compact: true } as const, expectedDismiss: 1 },
      { layout: { platform: "web", compact: true } as const, expectedDismiss: 1 },
      { layout: { platform: "android", compact: false } as const, expectedDismiss: 1 },
      { layout: { platform: "ios", compact: false } as const, expectedDismiss: 1 },
      { layout: { platform: "web", compact: false } as const, expectedDismiss: 0 },
    ];

    try {
      uiStoreMod.setSidebarViewMode("tasks");

      for (const row of matrix) {
        const data = makeSidebarFixtureData();
        const wsPlanOnly = {
          id: "ws-plan-only",
          hostId: "host-1",
          projectId: "proj-plan",
          project: { key: "host-1:proj-plan" },
          projectDisplayName: "规划待确认",
          projectRootPath: "/repos/plan",
          directory: "/repos/plan",
          kind: "directory",
          name: "规划待确认任务",
          title: "规划待确认任务",
          branch: null,
          indicator: "idle",
          diffStat: null,
          createdAt: "2026-12-01T10:05:00.000Z",
          ref: { kind: "workspace", key: "host-1:ws-plan-only", hostId: "host-1", id: "ws-plan-only" },
        };
        data.rawWorkspaces.push(wsPlanOnly as never);
        data.multiRepoList.push({
          workspaceId: "ws-plan-only",
          meta: {
            ...makeMeta("plan-only"),
            planningPhase: "proposal_ready",
            planningSession: { agentId: "ag-plan-only", status: "active" },
            pendingPlan: {
              planVersion: 1,
              summary: "等待确认建仓方案",
              repos: [],
              warnings: [],
              externalLinkBlocked: false,
              updatedAt: "2026-12-01T10:06:00.000Z",
            },
          },
        } as never);

        const toastCalls: Array<{ msg: string; opts?: { variant?: string } }> = [];
        const startPlanningCalls: Array<{ requirementText: string }> = [];
        let startPlanningImpl: (input: { requirementText: string }) => Promise<unknown> = async (input) => {
          startPlanningCalls.push(input);
          return {
            workspaceId: "ws-new-plan-1",
            meta: makeMeta("new-plan-1"),
            planningSession: { agentId: "ag-new-plan-1", status: "active" },
          };
        };

        (globalThis as Record<string, unknown>)[DATA_KEY] = data;
        (globalThis as Record<string, unknown>)[TOAST_KEY] = {
          show: (msg: string, opts?: { variant?: string }) => {
            toastCalls.push({ msg, opts });
          },
        };
        (globalThis as Record<string, unknown>)[QUERY_CLIENT_KEY] = { invalidateQueries: async () => {} };
        (globalThis as Record<string, unknown>)[RPC_KEY] = {
          "multi_repo.start_ai_session_planning": (input: { requirementText: string }) => startPlanningImpl(input),
        };
        (globalThis as Record<string, unknown>)[PASEO_KEY] = {
          hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [{ serverId: "host-1" }] }) },
          providers: { snapshot: async () => ({ entries: [] }) },
          config: { get: async () => ({ config: {} }) },
        };

        let dismissCount = 0;
        const openedAgents: string[] = [];
        const openedWorkspaces: string[] = [];
        screens.length = 0;
        panels.length = 0;

        const mounted = mountWithHarness<PluginSidebarViewProps>(
          SidebarView,
          {
          theme: TEST_THEME as PluginSidebarViewProps["theme"],
          layout: row.layout,
          active: { workspace: null, agent: null },
          navigation: {
            openProject: () => {},
            openWorkspace: (ref: { id: string }) => {
              openedWorkspaces.push(ref.id);
            },
            openAgent: (ref: { id: string }) => {
              openedAgents.push(ref.id);
            },
            openTerminal: () => {},
          },
          dismiss: () => {
            dismissCount += 1;
          },
        } as unknown as PluginSidebarViewProps);

        try {
          const nodes: RenderedNode[] = mounted.getNodes();

          // tasks 模式下严禁同时渲染 repos 工具栏的「新建工作区」「AI 建区」重复按钮
          assert.equal(findButtonByExactLabel(nodes, "新建工作区"), undefined, "tasks 模式不得渲染重复的「新建工作区」按钮");
          assert.equal(findButtonByExactLabel(nodes, "AI 建区"), undefined, "tasks 模式不得渲染重复的「AI 建区」按钮");

          // (A1) 点击「新需求（免选工作区）」-> 展开极简输入框，严禁跳 CreateWorkspaceScreen
          const newReqBtn = nodes.find((n) => n.type === "Pressable" && n.props.testID === "task-flow-new-requirement-btn");
          assert.ok(newReqBtn, "tasks 模式必须渲染唯一的 task-flow-new-requirement-btn");
          dismissCount = 0;
          screens.length = 0;
          (newReqBtn.props.onPress as () => void)();
          assert.equal(screens.length, 0, "点击「新需求」不得再跳转 CreateWorkspaceScreen");
          assert.ok(
            mounted.getNodes().find((n) => n.props.testID === "task-flow-requirement-composer"),
            "点击「新需求」后必须展开极简输入弹窗",
          );

          // (A2) 空值/纯空白输入负例：不发 RPC、显示行内错误提示
          const emptySubmitBtn = mounted.getNodes().find((n) => n.props.testID === "task-flow-requirement-submit-btn");
          assert.ok(emptySubmitBtn, "极简输入弹窗必须渲染「直接开始规划」按钮");
          const inputNode0 = mounted.getNodes().find((n) => n.props.testID === "task-flow-requirement-input");
          assert.ok(inputNode0, "极简输入弹窗必须渲染需求输入框");
          (inputNode0.props.onChangeText as (t: string) => void)("   ");
          await (emptySubmitBtn.props.onPress as () => Promise<void>)();
          await flushMicrotasks();
          assert.equal(startPlanningCalls.length, 0, "纯空白输入不得调用 startAiSessionPlanningRpc");
          assert.ok(
            mounted.getNodes().find((n) => n.props.testID === "task-flow-requirement-error"),
            "空输入提交必须展示明确校验提示",
          );
          assert.equal(dismissCount, 0);

          // (A3) 异常负例：RPC 报错时通过 toast.show(..., { variant: "error" }) 明确提示、禁吞错且保留输入
          startPlanningImpl = async () => {
            throw new Error("planning rpc boom");
          };
          const inputNodeErr = mounted.getNodes().find((n) => n.props.testID === "task-flow-requirement-input")!;
          (inputNodeErr.props.onChangeText as (t: string) => void)("排查支付回调延迟");
          const errSubmitBtn = mounted.getNodes().find((n) => n.props.testID === "task-flow-requirement-submit-btn")!;
          await (errSubmitBtn.props.onPress as () => Promise<void>)();
          await flushMicrotasks();
          assert.ok(
            toastCalls.some((c) => c.opts?.variant === "error" && c.msg.includes("planning rpc boom")),
            "RPC 异常必须触发 error toast 且不得吞错",
          );
          assert.equal(dismissCount, 0, "RPC 异常不得收起抽屉");
          assert.equal(
            mounted.getNodes().find((n) => n.props.testID === "task-flow-requirement-input")?.props.value,
            "排查支付回调延迟",
            "RPC 异常后必须保留用户输入供原地重试",
          );

          // (A4) 成功路径 + 防连点：直调 startAiSessionPlanningRpc 仅 1 次、跳入新规划会话并按端收起抽屉
          let releasePendingRpc!: () => void;
          const pendingRpcGate = new Promise<void>((resolve) => {
            releasePendingRpc = resolve;
          });
          startPlanningCalls.length = 0;
          openedAgents.length = 0;
          dismissCount = 0;
          startPlanningImpl = async (input) => {
            startPlanningCalls.push(input);
            await pendingRpcGate;
            return {
              workspaceId: "ws-new-plan-1",
              meta: makeMeta("new-plan-1"),
              planningSession: { agentId: "ag-new-plan-1", status: "active" },
            };
          };
          const okSubmitBtn = mounted.getNodes().find((n) => n.props.testID === "task-flow-requirement-submit-btn")!;
          const p1 = (okSubmitBtn.props.onPress as () => Promise<void>)();
          const p2 = (okSubmitBtn.props.onPress as () => Promise<void>)();
          releasePendingRpc();
          await Promise.all([p1, p2]);
          await flushMicrotasks();
          assert.deepEqual(startPlanningCalls, [{ requirementText: "排查支付回调延迟" }], "并发连点只允许触发 1 次 RPC");
          assert.deepEqual(openedAgents, ["ag-new-plan-1"], "成功后必须直接跳转进入新规划会话");
          assert.equal(screens.length, 0, "全链路严禁跳转 CreateWorkspaceScreen");
          assert.equal(
            dismissCount,
            row.expectedDismiss,
            `${row.layout.platform}/${row.layout.compact} 提交新需求成功后 dismiss 次数应为 ${row.expectedDismiss}`,
          );
          assert.equal(
            mounted.getNodes().find((n) => n.props.testID === "task-flow-requirement-composer"),
            undefined,
            "提交成功后应自动收起极简输入弹窗",
          );

          // (B) 点击 open_agent 卡片（ws-multi-1）-> openAgent 且 dismiss 精确匹配 expectedDismiss
          const agentCard = mounted.getNodes().find((n) => n.type === "Pressable" && n.props.testID === "task-flow-card-ws-multi-1");
          assert.ok(agentCard, "应渲染 ws-multi-1 任务卡片");
          dismissCount = 0;
          openedAgents.length = 0;
          (agentCard.props.onPress as () => void)();
          assert.equal(openedAgents.length, 1);
          assert.equal(
            dismissCount,
            row.expectedDismiss,
            `${row.layout.platform}/${row.layout.compact} 点击 agent 任务卡片 dismiss 次数应为 ${row.expectedDismiss}`,
          );

          // (C) 点击 open_planning 卡片（ws-plan-only）-> 旧规划大屏已下线，直入规划会话（openAgent）且不跳屏/不开面板
          const planCard = mounted.getNodes().find((n) => n.type === "Pressable" && n.props.testID === "task-flow-card-ws-plan-only");
          assert.ok(planCard, "应渲染 ws-plan-only 规划待确认卡片");
          dismissCount = 0;
          screens.length = 0;
          panels.length = 0;
          openedAgents.length = 0;
          openedWorkspaces.length = 0;
          (planCard.props.onPress as () => void)();
          assert.deepEqual(openedAgents, ["ag-plan-only"], "点击规划待确认卡片必须直入规划会话 openAgent");
          assert.equal(openedWorkspaces.length, 0, "存在 planningSession.agentId 时应优先直入会话而非仅切工作区");
          assert.equal(screens.length + panels.length, 0, "旧规划大屏已下线，不得再打开规划页或规划面板");
          assert.equal(
            dismissCount,
            row.expectedDismiss,
            `${row.layout.platform}/${row.layout.compact} 点击规划任务卡片 dismiss 次数应为 ${row.expectedDismiss}`,
          );

          // (D) 点击 open_workspace 卡片（ws-1repo-1 无直接 agent）-> openWorkspace 且 dismiss 精确匹配 expectedDismiss
          const wsCard = mounted.getNodes().find((n) => n.type === "Pressable" && n.props.testID === "task-flow-card-ws-1repo-1");
          assert.ok(wsCard, "应渲染 ws-1repo-1 工作区卡片");
          dismissCount = 0;
          openedWorkspaces.length = 0;
          (wsCard.props.onPress as () => void)();
          assert.deepEqual(openedWorkspaces, ["ws-1repo-1"]);
          assert.equal(
            dismissCount,
            row.expectedDismiss,
            `${row.layout.platform}/${row.layout.compact} 点击 workspace 任务卡片 dismiss 次数应为 ${row.expectedDismiss}`,
          );
        } finally {
          mounted.unmount();
        }
      }
    } finally {
      uiStoreMod.setSidebarViewMode("repos");
    }
  });

  await t.test("无 agentId 的失败空规划工作区：重试失败后同主机非紧凑态同步打开 Multi-Repo Changes 面板，紧凑态与跨主机安全回退", async () => {
    type SidebarViewFn = (props: PluginSidebarViewProps) => unknown;
    const panels: Array<{ panelId: string; opts?: Record<string, unknown> }> = [];
    let capturedSidebarView: SidebarViewFn | null = null;
    const fakeClient = {
      addSettingsScreen: () => () => {},
      addScreen: () => () => {},
      addSidebarView: (def: { Component: SidebarViewFn }) => {
        capturedSidebarView = def.Component;
        return () => {};
      },
      addSidebarHeaderItem: () => () => {},
      addCommandCenterItem: () => () => {},
      addWorkspacePanel: () => () => {},
      openScreen: () => {},
      openPanel: (panelId: string, opts?: Record<string, unknown>) => {
        panels.push({ panelId, opts });
      },
    } as unknown as PluginClientContext;
    indexMod.default(fakeClient);
    assert.ok(capturedSidebarView);
    const SidebarView: SidebarViewFn = capturedSidebarView;

    try {
      uiStoreMod.setSidebarViewMode("tasks");
      const cases = [
        {
          name: "same-host-desktop",
          layout: { platform: "web", compact: false } as const,
          wsId: "ws-failed-empty",
          hostId: "host-1",
          expectRetry: 1,
          expectPanel: true,
          expectDismiss: 0,
        },
        {
          name: "same-host-compact",
          layout: { platform: "web", compact: true } as const,
          wsId: "ws-failed-empty",
          hostId: "host-1",
          expectRetry: 1,
          expectPanel: false,
          expectDismiss: 1,
        },
        {
          name: "cross-host-desktop",
          layout: { platform: "web", compact: false } as const,
          wsId: "ws-failed-remote",
          hostId: "host-2",
          expectRetry: 0,
          expectPanel: false,
          expectDismiss: 0,
        },
      ];

      for (const c of cases) {
        const data = makeSidebarFixtureData();
        data.rawWorkspaces.push({
          id: c.wsId,
          hostId: c.hostId,
          projectId: "proj-fail",
          project: { key: `${c.hostId}:proj-fail` },
          projectDisplayName: "失败空区",
          projectRootPath: "/repos/fail",
          directory: "/repos/fail",
          kind: c.hostId === "host-1" ? "directory" : "worktree",
          name: "失败空规划区",
          title: "失败空规划区",
          branch: c.hostId === "host-1" ? null : "feat/remote",
          indicator: "idle",
          diffStat: null,
          createdAt: "2026-12-01T10:10:00.000Z",
          ref: { kind: "workspace", key: `${c.hostId}:${c.wsId}`, hostId: c.hostId, id: c.wsId },
        } as never);
        if (c.hostId === "host-1") {
          data.multiRepoList.push({
            workspaceId: c.wsId,
            meta: {
              ...makeMeta("failed-empty"),
              repos: [],
              planningPhase: "planning",
              planningSession: { status: "failed", error: "no provider" },
            },
          } as never);
        } else {
          data.rawAgents.push({
            id: "ag-remote-fail",
            hostId: c.hostId,
            workspaceId: c.wsId,
            provider: "claude",
            model: "sonnet",
            status: "running",
            title: "远端会话",
            cwd: "/repos/fail",
            requiresAttention: false,
            attentionReason: null,
            parentAgent: null,
            parentAgentId: null,
            labels: {},
            metadata: {},
            background: false,
            createdAt: "2026-12-01T10:11:00.000Z",
            lastActivityAt: "2026-12-01T10:11:00.000Z",
            ref: { kind: "agent", key: `${c.hostId}:ag-remote-fail`, hostId: c.hostId, id: "ag-remote-fail" },
          } as never);
        }

        const retryCalls: unknown[] = [];
        const errorToasts: string[] = [];
        const openedWorkspaces: string[] = [];
        let dismissCount = 0;
        panels.length = 0;

        (globalThis as Record<string, unknown>)[DATA_KEY] = data;
        (globalThis as Record<string, unknown>)[TOAST_KEY] = {
          show: () => {},
          error: (msg: string) => {
            errorToasts.push(msg);
          },
        };
        (globalThis as Record<string, unknown>)[QUERY_CLIENT_KEY] = { invalidateQueries: async () => {} };
        (globalThis as Record<string, unknown>)[RPC_KEY] = {
          "multi_repo.retry_planning_session": async (input: unknown) => {
            retryCalls.push(input);
            throw new Error(
              "Request failed: [NO_PROVIDER] 暂无可用模型 requestType=multi_repo.retry_planning_session code=ERR",
            );
          },
        };
        (globalThis as Record<string, unknown>)[PASEO_KEY] = {
          hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [{ serverId: "host-1" }] }) },
          providers: { snapshot: async () => ({ entries: [] }) },
          config: { get: async () => ({ config: {} }) },
        };

        const mounted = mountWithHarness<PluginSidebarViewProps>(SidebarView, {
          theme: TEST_THEME as PluginSidebarViewProps["theme"],
          layout: c.layout,
          active: { workspace: null, agent: null },
          navigation: {
            openProject: () => {},
            openWorkspace: (ref: { id: string }) => {
              openedWorkspaces.push(ref.id);
            },
            openAgent: () => {},
            openTerminal: () => {},
          },
          dismiss: () => {
            dismissCount += 1;
          },
        } as unknown as PluginSidebarViewProps);

        try {
          const card = mounted.getNodes().find(
            (n) => n.type === "Pressable" && n.props.testID === `task-flow-card-${c.wsId}`,
          );
          const renderedCards = mounted
            .getNodes()
            .filter((n) => String(n.props.testID ?? "").startsWith("task-flow-card-"))
            .map((n) => String(n.props.testID));
          assert.ok(
            card,
            `${c.name}: 必须渲染失败空工作区任务卡片（实渲染: ${renderedCards.join(", ")}）`,
          );
          if (c.hostId === "host-1") {
            assert.equal(
              String(card.props.accessibilityLabel ?? "").includes("规划会话启动失败 · 待重试"),
              true,
              `${c.name}: 必须展示规划会话启动失败文案`,
            );
          }
          (card.props.onPress as () => void)();
          await flushMicrotasks();
          assert.equal(retryCalls.length, c.expectRetry, `${c.name}: 重试 RPC 次数不符`);
          if (c.expectRetry > 0) {
            assert.deepEqual(errorToasts, ["[NO_PROVIDER] 暂无可用模型"], `${c.name}: 错误 toast 应剥离 RPC 包装`);
            assert.deepEqual(openedWorkspaces, [c.wsId], `${c.name}: 重试失败后应打开目标工作区`);
            assert.equal(dismissCount, c.expectDismiss, `${c.name}: dismiss 次数不符`);
            if (c.expectPanel) {
              assert.deepEqual(panels, [
                { panelId: "multi-repo-changes", opts: { workspaceId: c.wsId, location: "workspace" } },
              ]);
            } else {
              assert.deepEqual(panels, []);
            }
          } else {
            assert.deepEqual(panels, [], `${c.name}: 跨主机不得打开本地 Multi-Repo Changes 面板`);
          }
        } finally {
          mounted.unmount();
        }
      }
    } finally {
      uiStoreMod.setSidebarViewMode("repos");
    }
  });

  await t.test("Phase B2: 外部任务卡片渲染外部来源标签，点击触发 requestExternalTaskOpenRpc（含成功与 fail-open 失败路径）", async () => {
    function makeSidebarExternalTask(id: string) {
      return {
        id,
        title: `外部工单 ${id}`,
        status: "待协作审批",
        statusCategory: "review",
        projectKey: id.split("-")[0],
        isMine: true,
        updatedAt: "2026-12-23T11:55:00.000Z",
        open: {
          pluginId: "issue-hub",
          screenId: "issue-board",
          params: { issue: id },
        },
      };
    }

    type SidebarViewFn = (props: PluginSidebarViewProps) => unknown;
    let capturedSidebarView: SidebarViewFn | null = null;
    const fakeClient = {
      addSettingsScreen: () => () => {},
      addScreen: () => () => {},
      addSidebarView: (def: { Component: SidebarViewFn }) => {
        capturedSidebarView = def.Component;
        return () => {};
      },
      addSidebarHeaderItem: () => () => {},
      addCommandCenterItem: () => () => {},
      addWorkspacePanel: () => () => {},
      openScreen: () => {},
      openPanel: () => {},
    } as unknown as PluginClientContext;
    indexMod.default(fakeClient);
    assert.ok(capturedSidebarView, "必须注册 MultiRepoSidebarView");
    const SidebarView: SidebarViewFn = capturedSidebarView;

    const openReqCalls: unknown[] = [];
    const shownToasts: Array<{ msg: string; variant?: string }> = [];
    let rpcOk = true;
    let dismissCount = 0;

    (globalThis as Record<string, unknown>)[TOAST_KEY] = {
      show: (msg: string, opts?: { variant?: string }) => {
        shownToasts.push({ msg, variant: opts?.variant });
      },
      error: (msg: string) => {
        shownToasts.push({ msg, variant: "error" });
      },
    };
    (globalThis as Record<string, unknown>)[QUERY_CLIENT_KEY] = { invalidateQueries: async () => {} };
    (globalThis as Record<string, unknown>)[PASEO_KEY] = {
      hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [{ serverId: "host-1" }] }) },
      providers: { snapshot: async () => ({ entries: [] }) },
      config: { get: async () => ({ config: {} }) },
    };
    (globalThis as Record<string, unknown>)[DATA_KEY] = {
      ...makeSidebarFixtureData(),
      externalTaskFeed: {
        source: "issue-hub",
        generatedAt: "2026-12-23T12:00:00.000Z",
        truncated: false,
        items: [
          {
            id: "BAOX-1363",
            title: "外部工单测试",
            status: "待协作审批",
            statusCategory: "review",
            projectKey: "BAOX",
            isMine: true,
            updatedAt: "2026-12-23T11:55:00.000Z",
            open: {
              pluginId: "issue-hub",
              screenId: "issue-board",
              params: { issue: "BAOX-1363" },
            },
          },
        ],
      },
    };
    (globalThis as Record<string, unknown>)[RPC_KEY] = {
      "multi_repo.request_external_task_open": async (input: unknown) => {
        openReqCalls.push(input);
        return rpcOk
          ? { ok: true, requestId: "1798000000123-deadbeef" }
          : { ok: false, reason: "unsafe_directory", error: "blocked" };
      },
    };

    uiStoreMod.setSidebarViewMode("tasks");
    try {
      const mounted = mountWithHarness<PluginSidebarViewProps>(SidebarView, {
        theme: TEST_THEME as PluginSidebarViewProps["theme"],
        layout: { platform: "web", compact: true },
        active: { workspace: null, agent: null },
        navigation: {
          openProject: () => {},
          openWorkspace: () => {},
          openAgent: () => {},
          openTerminal: () => {},
        },
        dismiss: () => {
          dismissCount += 1;
        },
      });
      try {
        const expectedCardId = "task-flow-card-external:issue-hub:BAOX-1363";
        const card = mounted.getNodes().find(
          (n) => n.type === "Pressable" && n.props.testID === expectedCardId,
        );
        assert.ok(card, "必须渲染外部工单卡片");

        const badge = mounted.getNodes().find(
          (n) => n.props.testID === "task-flow-external-source-external:issue-hub:BAOX-1363",
        );
        assert.ok(badge, "外部任务卡片必须渲染外部来源标识");

        // 正常路径：触发 requestExternalTaskOpenRpc 并收起紧凑抽屉
        (card.props.onPress as () => void)();
        await flushMicrotasks();
        assert.deepEqual(openReqCalls, [
          {
            pluginId: "issue-hub",
            screenId: "issue-board",
            params: { issue: "BAOX-1363" },
          },
        ]);
        assert.equal(dismissCount, 1);

        // 失败路径（fail-open）：返回 ok=false 时提示错误且不误收起抽屉
        rpcOk = false;
        dismissCount = 0;
        (card.props.onPress as () => void)();
        await flushMicrotasks();
        assert.equal(openReqCalls.length, 2);
        assert.equal(dismissCount, 0);
        assert.equal(shownToasts.some((item) => item.variant === "error"), true);
      } finally {
        mounted.unmount();
      }
    } finally {
      uiStoreMod.setSidebarViewMode("repos");
    }
  });

  await t.test("Phase B2 CR R1: 真实侧栏在订阅关闭/错误与 Host 切换后采用当前 Query，拒绝旧订阅事件", async () => {
    type SidebarViewFn = (props: PluginSidebarViewProps) => unknown;
    let capturedSidebarView: SidebarViewFn | null = null;
    indexMod.default({
      addSettingsScreen: () => () => {},
      addScreen: () => () => {},
      addSidebarView: (def: { Component: SidebarViewFn }) => {
        capturedSidebarView = def.Component;
        return () => {};
      },
      addSidebarHeaderItem: () => () => {},
      addCommandCenterItem: () => () => {},
      addWorkspacePanel: () => () => {},
      openScreen: () => {},
      openPanel: () => {},
    } as unknown as PluginClientContext);
    assert.ok(capturedSidebarView);
    const SidebarView: SidebarViewFn = capturedSidebarView;
    const makeItem = (id: string) => ({
      id,
      title: id,
      status: "进行中",
      statusCategory: "in_progress",
      projectKey: "BAOX",
      isMine: true,
      updatedAt: "2026-12-23T11:55:00.000Z",
      open: { pluginId: "issue-hub", screenId: "issue-board", params: { issue: id } },
    });
    const props: PluginSidebarViewProps = {
      theme: TEST_THEME as PluginSidebarViewProps["theme"],
      layout: { platform: "web", compact: true },
      active: { workspace: null, agent: null },
      navigation: { openProject: () => {}, openWorkspace: () => {}, openAgent: () => {}, openTerminal: () => {} },
      dismiss: () => {},
    };
    const state: Record<string, unknown> = {
      ...makeSidebarFixtureData(),
      externalTaskFeed: { items: [makeItem("BAOX-1")] },
      externalTaskFeedUpdatedAt: 1,
      externalTaskSubscription: { status: "live" },
    };
    (globalThis as Record<string, unknown>)[DATA_KEY] = state;
    (globalThis as Record<string, unknown>)[PASEO_KEY] = {
      hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [{ serverId: "host-1" }] }) },
      providers: { snapshot: async () => ({ entries: [] }) },
      config: { get: async () => ({ config: {} }) },
    };
    (globalThis as Record<string, unknown>)[QUERY_CLIENT_KEY] = { invalidateQueries: async () => {} };
    uiStoreMod.setSidebarViewMode("tasks");
    const mounted = mountWithHarness<PluginSidebarViewProps>(SidebarView, props);
    const renderedIds = () => mounted.getNodes()
      .map((node) => String(node.props.testID ?? ""))
      .filter((id) => id.startsWith("task-flow-card-external:"));
    const push = (id: string) => (state.externalTaskSubscriptionHandler as (event: unknown) => void)({ items: [makeItem(id)] });
    try {
      push("BAOX-10");
      assert.deepEqual(renderedIds(), ["task-flow-card-external:issue-hub:BAOX-10"]);

      // 同一 Host 收到更新的 Query 时，不得永久停留在旧推送快照。
      state.externalTaskFeedUpdatedAt = Date.now() + 1;
      state.externalTaskFeed = { items: [makeItem("BAOX-11")] };
      mounted.rerender(props);
      assert.deepEqual(renderedIds(), ["task-flow-card-external:issue-hub:BAOX-11"]);

      push("BAOX-20");
      state.externalTaskSubscription = { status: "closed" };
      state.externalTaskFeed = { items: [makeItem("BAOX-21")] };
      mounted.rerender(props);
      assert.deepEqual(renderedIds(), ["task-flow-card-external:issue-hub:BAOX-21"]);
      push("BAOX-OLD");
      mounted.rerender(props);
      assert.deepEqual(renderedIds(), ["task-flow-card-external:issue-hub:BAOX-21"]);

      state.externalTaskSubscription = { status: "error", error: new Error("closed") };
      mounted.rerender(props);
      assert.deepEqual(renderedIds(), ["task-flow-card-external:issue-hub:BAOX-21"]);

      // Host B 的 Query 与旧 Host A 推送同时存在时，只能展示 B，且保存的旧 A 观察者投递合法事件不得覆盖 B。
      const observers = state.externalTaskSubscriptionObservers as Array<{
        unsubscribed: boolean;
        emit: (event: unknown) => void;
      }>;
      assert.equal(observers.length, 1);
      const observerA = observers[0]!;
      assert.equal(observerA.unsubscribed, false);

      state.selfHostId = "host-2";
      state.externalTaskSubscription = { status: "live" };
      state.externalTaskFeed = { items: [makeItem("BAOX-30")] };
      mounted.rerender(props);
      assert.equal(observerA.unsubscribed, true);
      assert.equal(observers.length, 2);
      const observerB = observers[1]!;
      assert.equal(observerB.unsubscribed, false);
      assert.deepEqual(renderedIds(), ["task-flow-card-external:issue-hub:BAOX-30"]);

      // 旧 Host A 的观察者在切换后继续投递合法事件，必须被彻底拦截，界面仍显示 Host B 的 Query。
      observerA.emit({ items: [makeItem("BAOX-12")] });
      mounted.rerender(props);
      assert.deepEqual(renderedIds(), ["task-flow-card-external:issue-hub:BAOX-30"]);

      // 仅 Host B 自身新观察者的推送可以更新 Host B 列表。
      observerB.emit({ items: [makeItem("BAOX-31")] });
      assert.deepEqual(renderedIds(), ["task-flow-card-external:issue-hub:BAOX-31"]);

      // 切回 Host A（B -> A）：不得复活 A 旧代次推送，且旧 B/旧 A 观察者的迟到事件均不得污染 A。
      state.selfHostId = "host-1";
      state.externalTaskFeedUpdatedAt = 1;
      state.externalTaskFeed = { items: [makeItem("BAOX-4")] };
      mounted.rerender(props);
      assert.equal(observerB.unsubscribed, true);
      assert.equal(observers.length, 3);
      const observerA2 = observers[2]!;
      assert.deepEqual(renderedIds(), ["task-flow-card-external:issue-hub:BAOX-4"]);

      observerB.emit({ items: [makeItem("BAOX-32")] });
      observerA.emit({ items: [makeItem("BAOX-13")] });
      mounted.rerender(props);
      assert.deepEqual(renderedIds(), ["task-flow-card-external:issue-hub:BAOX-4"]);

      observerA2.emit({ items: [makeItem("BAOX-5")] });
      assert.deepEqual(renderedIds(), ["task-flow-card-external:issue-hub:BAOX-5"]);
    } finally {
      mounted.unmount();
      uiStoreMod.setSidebarViewMode("repos");
    }
  });

  await t.test("P1-3 多主机配置且无匹配工作区时 hosts.list 失败：点击 + 报错一次、零创建、零导航、锁释放，并兼容无 hosts.list 旧环境", async () => {
    uiStoreMod.setSidebarViewMode("repos");
    const MultiRepoSidebar = sidebarMod.MultiRepoSidebar as (p: PluginSidebarViewProps) => unknown;
    const paseoBot = {
      id: "bot-p13-alpha",
      name: "Alpha Bot",
      subtitle: "P1-3 回归",
      instructions: "",
      accentColor: "#4F8EF7",
      badgeText: "AL",
      pinned: true,
      isSystem: false,
      archived: false,
      source: "paseo-bots" as const,
      paseoBotsId: "paseo-bot-alpha",
      provider: "antigravity",
      model: "gemini-4-neon",
      workspaceDir: "/tmp/paseo-bots/first-time-alpha",
      createdAt: "",
      updatedAt: "",
    };

    // 场景 A：配置 2 台主机、无匹配工作区且 hosts.list 失败/空 self -> 报错 1 次、0 创建、0 导航、锁释放后恢复成功
    let hostsMode: "throw" | "empty_self" | "ok" = "throw";
    let hostsListCalls = 0;
    let createSessionRpcCalls = 0;
    let workspaceOpenCalls = 0;
    let directAgentCreateCalls = 0;
    const openedAgents: Array<{ hostId: string; id: string }> = [];
    const errorToasts: string[] = [];

    (globalThis as Record<string, unknown>)[DATA_KEY] = {
      ...makeSidebarFixtureData(),
      rawWorkspaces: [],
      rawAgents: [],
      configuredHosts: [{ serverId: "srv-local-1" }, { serverId: "srv-remote-2" }],
      hostDirectory: { data: undefined, status: "error" },
      botsTeams: {
        data: { bots: [paseoBot], sourcesDetected: { paseoBots: true, localStore: false } },
        status: "success",
      },
    };
    (globalThis as Record<string, unknown>)[TOAST_KEY] = {
      show: (msg: string, opts?: { variant?: string }) => {
        if (opts?.variant === "error") errorToasts.push(msg);
      },
    };
    (globalThis as Record<string, unknown>)[QUERY_CLIENT_KEY] = {
      invalidateQueries: async () => {},
      fetchQuery: async (opts: { queryFn: () => Promise<unknown> }) => opts.queryFn(),
    };
    (globalThis as Record<string, unknown>)[RPC_KEY] = {
      "multi_repo.bots_create_session": async () => {
        createSessionRpcCalls += 1;
        return {
          status: "created",
          agentId: "ag-unified-recovered",
          workspaceId: "ws-unified-1",
          botId: "paseo-bot-alpha",
          provider: "antigravity",
          model: "gemini-4-neon",
          setupFingerprint: "fp-recovered",
        };
      },
    };
    (globalThis as Record<string, unknown>)[PASEO_KEY] = {
      hosts: {
        list: async () => {
          hostsListCalls += 1;
          if (hostsMode === "throw") throw new Error("hosts unavailable");
          if (hostsMode === "empty_self") {
            return { self: null, hosts: [{ serverId: "srv-local-1" }, { serverId: "srv-remote-2" }] };
          }
          return {
            self: { serverId: "srv-local-1" },
            hosts: [{ serverId: "srv-local-1" }, { serverId: "srv-remote-2" }],
          };
        },
      },
      providers: { snapshot: async () => ({ entries: [] }) },
      config: { get: async () => ({ config: {} }) },
      agents: {
        create: async () => {
          directAgentCreateCalls += 1;
          return { id: "ag-direct-unexpected" };
        },
        ref: () => ({ archive: async () => {} }),
      },
      workspaces: {
        open: async () => {
          workspaceOpenCalls += 1;
          return { id: "ws-unexpected", directory: paseoBot.workspaceDir };
        },
        ref: () => ({
          agents: {
            create: async () => {
              directAgentCreateCalls += 1;
              return { id: "ag-direct-unexpected" };
            },
          },
        }),
      },
    };

    const mounted = mountWithHarness(MultiRepoSidebar, {
      theme: TEST_THEME as PluginSidebarViewProps["theme"],
      layout: { platform: "web", compact: false },
      active: { workspace: null, agent: null },
      navigation: {
        openProject: () => {},
        openWorkspace: () => {},
        openAgent: (ref: { hostId: string; id: string }) => {
          openedAgents.push({ hostId: ref.hostId, id: ref.id });
        },
        openTerminal: () => {},
      },
    } as unknown as PluginSidebarViewProps);

    try {
      const toggle = mounted.getNodes().find(
        n => n.type === "Pressable" && n.props.testID === "sidebar-personal-assistant-manage-toggle",
      );
      assert.ok(toggle, "应能展开个人助理会话管理以访问 Alpha Bot");
      (toggle.props.onPress as () => void)();
      // 1) hosts.list 抛错：必须报错 1 次、0 创建、0 导航（严禁字面量 "local"），且释放防重入锁
      openLegacyManager(mounted);
      const btn1 = findButtonByExactLabel(mounted.getNodes(), "为 Alpha Bot 新建会话");
      assert.ok(btn1, "必须渲染 Alpha Bot 的 + 新建会话按钮");
      await (btn1.props.onPress as () => Promise<void> | void)();
      await flushMicrotasks();
      assert.equal(hostsListCalls, 1, "首击必须尝试查询 hosts.list");
      assert.equal(errorToasts.length, 1, "hosts.list 失败必须弹出 1 次错误提示");
      assert.match(errorToasts[0]!, /Host 身份/);
      assert.equal(createSessionRpcCalls, 0, "身份未明不得调用统一创建 RPC");
      assert.equal(workspaceOpenCalls, 0, "身份未明不得回退本地打开工作区");
      assert.equal(directAgentCreateCalls, 0, "身份未明不得回退本地直建会话");
      assert.deepEqual(openedAgents, [], "身份未明不得以 local 触发导航");
        openLegacyManager(mounted);
      const btnAfterFail = findButtonByExactLabel(mounted.getNodes(), "为 Alpha Bot 新建会话");
      assert.equal(Boolean(btnAfterFail?.props.disabled), false, "失败后必须释放按钮禁用锁");

      // 2) hosts.list 返回空 self：再次点击证明锁已释放，且空 self 同样拦截
      hostsMode = "empty_self";
      await (btnAfterFail!.props.onPress as () => Promise<void> | void)();
      await flushMicrotasks();
      assert.equal(hostsListCalls, 2, "锁释放后第二次点击必须重新触发查询");
      assert.equal(errorToasts.length, 2, "未取得有效 self 时必须再次弹错阻断");
      assert.equal(createSessionRpcCalls, 0);
      assert.deepEqual(openedAgents, []);

      // 3) hosts.list 恢复后第三次点击：走统一 RPC 并按真实 srv-local-1 导航
      hostsMode = "ok";
        openLegacyManager(mounted);
      const btnBeforeRecover = findButtonByExactLabel(mounted.getNodes(), "为 Alpha Bot 新建会话");
      await (btnBeforeRecover!.props.onPress as () => Promise<void> | void)();
      await flushMicrotasks();
      assert.equal(errorToasts.length, 2, "恢复成功后不应新增错误提示");
      assert.equal(createSessionRpcCalls, 1, "恢复后必须调用 1 次统一创建 RPC");
      assert.deepEqual(openedAgents, [{ hostId: "srv-local-1", id: "ag-unified-recovered" }]);
    } finally {
      mounted.unmount();
    }

    // 场景 B：旧环境缺少 paseo.hosts.list 接口 -> 保留 "local" 兼容，不误拦截
    let legacyRpcCalls = 0;
    const legacyOpened: Array<{ hostId: string; id: string }> = [];
    const legacyErrors: string[] = [];
    (globalThis as Record<string, unknown>)[DATA_KEY] = {
      ...makeSidebarFixtureData(),
      rawWorkspaces: [],
      rawAgents: [],
      configuredHosts: [],
      hostDirectory: { data: undefined, status: "success" },
      botsTeams: {
        data: { bots: [paseoBot], sourcesDetected: { paseoBots: true, localStore: false } },
        status: "success",
      },
    };
    (globalThis as Record<string, unknown>)[TOAST_KEY] = {
      show: (msg: string, opts?: { variant?: string }) => {
        if (opts?.variant === "error") legacyErrors.push(msg);
      },
    };
    (globalThis as Record<string, unknown>)[RPC_KEY] = {
      "multi_repo.bots_create_session": async () => {
        legacyRpcCalls += 1;
        return {
          status: "created",
          agentId: "ag-legacy-nav",
          workspaceId: "ws-legacy-1",
          botId: "paseo-bot-alpha",
          provider: "antigravity",
          model: "gemini-4-neon",
          setupFingerprint: "fp-legacy",
        };
      },
    };
    (globalThis as Record<string, unknown>)[PASEO_KEY] = {
      providers: { snapshot: async () => ({ entries: [] }) },
      config: { get: async () => ({ config: {} }) },
      agents: { create: async () => ({ id: "ag-unused" }), ref: () => ({ archive: async () => {} }) },
      workspaces: { open: async () => ({ id: "ws-unused" }), ref: () => ({ agents: { create: async () => ({ id: "ag-unused" }) } }) },
    };

    const legacyMounted = mountWithHarness(MultiRepoSidebar, {
      theme: TEST_THEME as PluginSidebarViewProps["theme"],
      layout: { platform: "web", compact: false },
      active: { workspace: null, agent: null },
      navigation: {
        openProject: () => {},
        openWorkspace: () => {},
        openAgent: (ref: { hostId: string; id: string }) => {
          legacyOpened.push({ hostId: ref.hostId, id: ref.id });
        },
        openTerminal: () => {},
      },
    } as unknown as PluginSidebarViewProps);

    try {
      const toggle = legacyMounted.getNodes().find(
        n => n.type === "Pressable" && n.props.testID === "sidebar-personal-assistant-manage-toggle",
      );
      assert.ok(toggle, "应能展开个人助理会话管理以访问 Alpha Bot");
      (toggle.props.onPress as () => void)();
      openLegacyManager(legacyMounted);
      const legacyBtn = findButtonByExactLabel(legacyMounted.getNodes(), "为 Alpha Bot 新建会话");
      assert.ok(legacyBtn);
      await (legacyBtn.props.onPress as () => Promise<void> | void)();
      await flushMicrotasks();
      assert.deepEqual(legacyErrors, [], "旧环境无 hosts.list 时不应误报 Host 身份错误");
      assert.equal(legacyRpcCalls, 1);
      assert.deepEqual(legacyOpened, [{ hostId: "local", id: "ag-legacy-nav" }]);
    } finally {
      legacyMounted.unmount();
    }
  });
});
