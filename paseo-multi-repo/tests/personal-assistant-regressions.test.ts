import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { createPaseoApi, type PaseoAgentListResult, type PaseoAgentListOptions, type PaseoProviderModelsResult } from "@getpaseo/client";
import { createPaseoApi as createPaseoApi022 } from "paseo-rpc-client";
import { OwnedSubscriptions } from "../node_modules/@getpaseo/client/dist/connection/owned.js";
import { HostDirectorySchema } from "../node_modules/@getpaseo/protocol/dist/hosts.js";
import {
  AgentPermissionRequestMessageSchema, AgentPermissionResolvedMessageSchema,
  AgentSnapshotPayloadSchema, AgentUpdateMessageSchema, FetchAgentsRequestMessageSchema,
  FetchAgentsResponseMessageSchema, GetProvidersSnapshotResponseMessageSchema,
  ListAvailableProvidersResponseSchema, ListProviderModelsResponseMessageSchema,
  ProviderSnapshotEntrySchema, SessionEventsSetSubscriptionResponseSchema,
} from "@getpaseo/protocol/messages";
import { createPluginReferenceApi } from "../node_modules/@getpaseo/plugin/dist/client/reference-api.js";
import type { AgentLike, WorkspaceLike } from "../client/sidebar/sidebar-model";

// 独立模拟 React Hooks + 真实 MultiRepoSidebar + 真实 @getpaseo/client / @getpaseo/plugin reference-api 的行为回归套件（覆盖 S1–S4、R1–R6 及 QA 键盘防重入）
const tempStubDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-pa-reg-stubs-"));
const writeTempStub = (fileName: string, content: string): string => {
  const filePath = path.join(tempStubDir, fileName);
  fs.writeFileSync(filePath, content, "utf8");
  return pathToFileURL(filePath).href;
};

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
  unmounted: boolean;
}

const HARNESS_KEY = "__PA_REG_REACT_HARNESS__";
const DATA_KEY = "__PA_REG_DATA__";
const PASEO_KEY = "__PA_REG_PASEO__";
const PASEO_BY_HOST_KEY = "__PA_REG_PASEO_BY_HOST__";
const TOAST_KEY = "__PA_REG_TOAST__";
const SETTINGS_KEY = "__PA_REG_SETTINGS__";

let currentRuntime: RenderRuntime | null = null;
let scheduleActiveRerender: (() => void) | null = null;
let mockPlatformOs: "web" | "ios" | "android" = "web";

Object.defineProperty(globalThis, "__PASEO_TEST_PLATFORM_OS__", {
  get: () => mockPlatformOs,
  configurable: true,
});

function createRenderRuntime(): RenderRuntime {
  return { slots: [], effects: [], cursor: 0, unmounted: false };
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
      return [typeof init === "function" ? (init as () => T)() : init, () => {}];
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
  useSyncExternalStore<T>(subscribe: (cb: () => void) => () => void, getSnapshot: () => T): T {
    const rt = currentRuntime;
    const snap = getSnapshot();
    if (!rt) return snap;
    const idx = rt.cursor++;
    const existing = rt.slots[idx]?.value as EffectSlot | undefined;
    if (!existing || existing.deps?.[0] !== subscribe) {
      const nextSlot: EffectSlot = {
        deps: [subscribe],
        create: () => subscribe(() => scheduleActiveRerender?.()),
        cleanup: existing?.cleanup,
      };
      rt.slots[idx] = { value: nextSlot };
      rt.effects.push(nextSlot);
    }
    return snap;
  },
};

const rnStubUrl = new URL("./helpers/react-native-stub.ts", import.meta.url).href;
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
    "    if ('hostDirectoryData' in state) return { data: state.hostDirectoryData, status: 'success' };",
    "    return { data: { self: { serverId: state.selfHostId ?? 'host-a', label: 'test' }, hosts: [] }, status: 'success' };",
    "  }",
    "  if (Array.isArray(opts?.queryKey) && opts.queryKey.includes('bots-teams')) {",
    "    return { data: { bots: state.bots ?? [], sourcesDetected: { paseoBots: false, localStore: false } }, status: 'success' };",
    "  }",
    "  if (Array.isArray(opts?.queryKey) && opts.queryKey.includes('externalTaskFeed')) {",
    "    return { data: { source: 'issue-hub', generatedAt: null, truncated: false, items: [] }, dataUpdatedAt: 1, status: 'success' };",
    "  }",
    "  if (Array.isArray(opts?.queryKey) && opts.queryKey.includes('assistant-summary')) {",
    "    return { data: state.assistantSummary ?? { installState: 'not_installed', summary: null }, status: 'success' };",
    "  }",
    "  return { data: { workspaces: [] }, status: 'success' };",
    "}",
    "export function useQueryClient() { return { invalidateQueries: async () => {} }; }",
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
    "export function useProjects() { return []; }",
    "export function useRpc() { return async () => ({}); }",
    "export function useSubscription() { return { status: 'live' }; }",
    "export function useHosts() {",
    `  const state = (globalThis as Record<string, any>)[${JSON.stringify(DATA_KEY)}] ?? {};`,
    "  return state.configuredHosts ?? [{ serverId: state.selfHostId ?? 'host-a' }];",
    "}",
    "export function getPaseoClient(hostId?: string) {",
    `  const byHost = (globalThis as Record<string, any>)[${JSON.stringify(PASEO_BY_HOST_KEY)}] ?? {};`,
    "  if (hostId && byHost[hostId]) return byHost[hostId];",
    `  return (globalThis as Record<string, any>)[${JSON.stringify(PASEO_KEY)}];`,
    "}",
    "export function useSettings(def: { id: string }) {",
    `  const map = (globalThis as Record<string, any>)[${JSON.stringify(SETTINGS_KEY)}] ?? {};`,
    "  return map[def.id] ?? null;",
    "}",
  ].join("\n"),
);

const unusedWizardStubUrl = writeTempStub(
  "unused-wizard-stub.ts",
  "export const ArchiveConfirmModal = () => null; export const AttachRepoModal = () => null; export const DetachRepoConfirmModal = () => null; export const SingleWorkspaceArchiveModal = () => null;",
);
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
      if (
        specifier.includes("ArchiveConfirmModal") ||
        specifier.includes("AttachRepoModal") ||
        specifier.includes("DetachRepoConfirmModal") ||
        specifier.includes("SingleWorkspaceArchiveModal")
      ) {
        return { url: unusedWizardStubUrl, shortCircuit: true };
      }
      if (specifier === "./host-nav-collapse") return { url: hostNavStubUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

after(() => {
  hooks.deregister();
  fs.rmSync(tempStubDir, { recursive: true, force: true });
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

const stamp = "2026-12-24T05:00:00.000Z";
const readyHermes = ProviderSnapshotEntrySchema.parse({
  provider: "hermes", status: "ready",
  models: [{ provider: "hermes", id: "gpt-6.3-astra", label: "测试模型", isDefault: true }],
});
const directory = (serverId: string) =>
  HostDirectorySchema.parse({ self: { serverId, label: serverId }, hosts: [] });
const permission = (id: string) => ({ id, provider: "acp", name: "edit", kind: "tool" });
function entry(id: string, ...requests: string[]): PaseoAgentListResult["entries"][number] {
  const cwd = "/isolated/test";
  return {
    agent: AgentSnapshotPayloadSchema.parse({
      id, cwd, status: "running", provider: "hermes-acp", model: null,
      title: null, createdAt: stamp, updatedAt: stamp, lastUserMessageAt: null,
      capabilities: {
        supportsStreaming: true, supportsSessionPersistence: false, supportsDynamicModes: false,
        supportsMcpServers: false, supportsReasoningStream: false, supportsToolInvocations: true,
      },
      currentModeId: null, availableModes: [], persistence: null,
      pendingPermissions: requests.map(permission), requiresAttention: false, attentionReason: null,
    }),
    project: { projectKey: "p", projectName: "p", checkout: {
      cwd, isGit: false, currentBranch: null, remoteUrl: null, worktreeRoot: null,
      isPaseoOwnedWorktree: false, mainRepoRoot: null,
    } },
  };
}
function page(entries: PaseoAgentListResult["entries"], nextCursor: string | null = null) {
  return FetchAgentsResponseMessageSchema.parse({
    type: "fetch_agents_response", payload: {
      requestId: "req", entries, pageInfo: { nextCursor, prevCursor: null, hasMore: !!nextCursor },
    },
  }).payload;
}

function createRealSdkDaemonApi(options: {
  readonly serverId: string;
  readonly snapshotEntries?: readonly (typeof readyHermes)[];
  readonly availableProviders?: readonly { readonly provider: string; readonly available: boolean }[];
  readonly listModelsImpl?: (provider: string, opts?: { readonly cwd?: string }) => Promise<Pick<PaseoProviderModelsResult, "models" | "provider">>;
  readonly fetchedAgentsEntries?: PaseoAgentListResult["entries"];
  readonly initialPage?: () => ReturnType<typeof page>;
  readonly nextPage?: (cursor: string) => Promise<ReturnType<typeof page>>;
  readonly afterSnapshot?: () => void;
  readonly offline?: boolean;
  readonly createDelayPromise?: () => Promise<void>;
  readonly eventReconnectGate?: Promise<void>;
  readonly sdkVersion?: "0.18.1" | "0.22.4";
  readonly findWorkspaceImpl?: (id: string) => Record<string, unknown>;
}) {
  const createdPayloads: Array<Record<string, unknown>> = [];
  const openedDirs: string[] = [];
  const listModelsCalls: Array<{ readonly provider: string; readonly cwd?: string }> = [];
  const released: string[] = [];
  const failures: unknown[] = [];
  const owned = new OwnedSubscriptions({
    release: async (id) => { released.push(id); }, failed: (error) => failures.push(error),
  });
  if (!options.offline) owned.restore();
  const cursors: string[] = [];
  const listSignals: Array<AbortSignal | undefined> = [];
  let attempts = 0;
  let fallbackReads = 0;
  let events = 0;
  let seq = 0;

  const fakeDaemonClient = {
    getLastServerInfoMessage: () => ({ serverId: options.serverId }),
    ensureConnected: () => {},
    createAgent: async (payload: Record<string, unknown>) => {
      if (options.createDelayPromise) {
        await options.createDelayPromise();
      }
      seq += 1;
      createdPayloads.push(payload);
      return AgentSnapshotPayloadSchema.parse({
        ...entry("created").agent,
        id: `ag-${options.serverId}-${seq}`,
        workspaceId: payload.workspaceId ?? `ws-${options.serverId}-chat`,
        provider: (payload.config as { provider?: string })?.provider ?? "hermes",
        model: (payload.config as { model?: string })?.model ?? null,
        status: "idle",
        title: null,
        cwd: (payload.config as { cwd?: string })?.cwd ?? "/isolated/.paseo-chat",
        labels: payload.labels ?? {},
        metadata: payload.metadata ?? {},
        createdAt: "2026-12-24T05:00:00.000Z",
        updatedAt: "2026-12-24T05:00:00.000Z",
        lastActivityAt: "2026-12-24T05:00:00.000Z",
        requiresAttention: false,
        attentionReason: null,
      });
    },
    openProject: async (cwd: string) => {
      openedDirs.push(cwd);
      return {
        workspace: {
          id: `ws-${options.serverId}-chat`,
          directory: cwd,
          workspaceDirectory: cwd,
        },
      };
    },
    openWorkspace: async (dir: string) => {
      openedDirs.push(dir);
      return {
        id: `ws-${options.serverId}-chat`,
        directory: dir,
        workspaceDirectory: dir,
      };
    },
    createWorkspace: async (opts: { source?: { path?: string } }) => {
      const dir = opts?.source?.path ?? "/isolated/.paseo-chat";
      openedDirs.push(dir);
      return {
        workspace: {
          id: `ws-${options.serverId}-chat`,
          directory: dir,
          workspaceDirectory: dir,
        },
      };
    },
    findWorkspace: async (id: string) =>
      options.findWorkspaceImpl?.(id) ?? {
        id,
        workspaceDirectory: `/isolated/${options.serverId}/${id}`,
      },
    fetchWorkspaces: async () => ({ workspaces: [] }),
    fetchAgents: async (opts: PaseoAgentListOptions = {}) => {
      FetchAgentsRequestMessageSchema.parse({ ...opts, type: "fetch_agents_request", requestId: "req" });
      if (!opts.page?.cursor) {
        fallbackReads++;
        return page(options.fetchedAgentsEntries ?? []);
      }
      cursors.push(opts.page.cursor);
      assert.ok(options.nextPage);
      return options.nextPage(opts.page.cursor);
    },
    getProvidersSnapshot: async () => GetProvidersSnapshotResponseMessageSchema.parse({
      type: "get_providers_snapshot_response",
      payload: { entries: options.snapshotEntries ?? [], requestId: "provider", generatedAt: stamp },
    }).payload,
    listAvailableProviders: async () => ListAvailableProvidersResponseSchema.parse({
      type: "list_available_providers_response",
      payload: { providers: options.availableProviders ?? [], requestId: "avail", fetchedAt: stamp },
    }).payload,
    listProviderModels: async (provider: string, opts?: { readonly cwd?: string }) => {
      listModelsCalls.push({ provider, cwd: opts?.cwd });
      const result = await options.listModelsImpl?.(provider, opts) ?? { provider, models: [] };
      return ListProviderModelsResponseMessageSchema.parse({
        type: "list_provider_models_response",
        payload: { ...result, requestId: "models", fetchedAt: stamp },
      }).payload;
    },
    getDaemonConfig: async () => ({ config: { agentProfiles: [] } }),
    listHosts: async () => directory(options.serverId),
    observeEvents: (_names: string[], opts?: { signal?: AbortSignal }) =>
      owned.observe(async (accept) => {
        if (events && options.eventReconnectGate) await options.eventReconnectGate;
        const snapshot = SessionEventsSetSubscriptionResponseSchema.parse({
          type: "session.events.set_subscription.response",
          payload: { requestId: "events", subscriptionId: `events-${++events}` },
        }).payload;
        accept(snapshot);
        return snapshot;
      }, opts?.signal),
    observeAgents: (opts: PaseoAgentListOptions) => {
      listSignals.push(opts.signal);
      return owned.observe(async (accept) => {
        // 与真实 sendCorrelatedRequest 对齐：SDK 安装转发监听后才收到网络快照。
        // accept 到 afterSnapshot 之间没有 await，增量仍严格早于 ready。
        await Promise.resolve();
        const subscriptionId = `list-${++attempts}`;
        const snapshot = { ...(options.initialPage?.() ?? page(options.fetchedAgentsEntries ?? [])), subscriptionId };
        accept(snapshot);
        options.afterSnapshot?.();
        return snapshot;
      }, opts.signal);
    },
    observeAgentBackgroundWork: () => ({ subscribe: () => () => {}, release: async () => {} }),
    subscribeAgentTimeline: () => ({ subscribe: () => () => {}, release: async () => {} }),
  };

  // DaemonClient 是带私有成员的传输类，只在注入边界适配，消息逐项经已安装协议 schema 校验。
  const api = (
    options.sdkVersion === "0.22.4"
      ? createPaseoApi022(fakeDaemonClient as unknown as Parameters<typeof createPaseoApi022>[0])
      : createPaseoApi(fakeDaemonClient as unknown as Parameters<typeof createPaseoApi>[0])
  ) as ReturnType<typeof createPaseoApi>;
  return {
    serverId: options.serverId,
    createdPayloads,
    openedDirs,
    listModelsCalls,
    owned, failures, released, cursors, listSignals,
    get attempts() { return attempts; },
    get fallbackReads() { return fallbackReads; },
    emitAgentUpdate(payload: Record<string, unknown>) {
      owned.receive(AgentUpdateMessageSchema.parse({
        type: "agent_update", payload: { ...payload, subscriptionId: `list-${attempts}` },
      }));
    },
    emitEvent(message: { type: "agent_permission_request" | "agent_permission_resolved"; payload: object }) {
      const schema = message.type === "agent_permission_request"
        ? AgentPermissionRequestMessageSchema : AgentPermissionResolvedMessageSchema;
      owned.receive(schema.parse({
        ...message, payload: { ...message.payload, subscriptionId: `events-${events}` },
      }));
    },
    api,
  };
}

function makeRawWorkspace(overrides: Partial<WorkspaceLike> & { id: string; hostId: string }) {
  const key = `${overrides.hostId}:${overrides.id}`;
  return {
    kind: "directory" as const,
    name: overrides.id,
    title: overrides.id,
    branch: null,
    indicator: "done" as const,
    diffStat: null,
    directory: `/isolated/${overrides.hostId}/${overrides.id}`,
    projectRootPath: `/isolated/${overrides.hostId}/${overrides.id}`,
    projectId: "",
    projectDisplayName: "",
    background: false,
    archivingAt: null,
    createdAt: "2026-12-24T01:00:00.000Z",
    lastPromptAt: "2026-12-24T01:00:00.000Z",
    ...overrides,
    ref: { kind: "workspace" as const, key, hostId: overrides.hostId, id: overrides.id },
  };
}

function makeRawAgent(overrides: Partial<AgentLike> & { id: string; hostId: string; workspaceId: string }) {
  const key = `${overrides.hostId}:${overrides.id}`;
  return {
    provider: "hermes/gpt-6.3-astra",
    model: "gpt-6.3-astra",
    status: "idle" as const,
    title: "会话",
    cwd: `/isolated/${overrides.hostId}/${overrides.workspaceId}`,
    requiresAttention: false,
    attentionReason: null,
    parentAgent: null,
    parentAgentId: null,
    background: false,
    archivedAt: null,
    labels: {},
    metadata: {},
    createdAt: "2026-12-24T01:00:00.000Z",
    lastActivityAt: "2026-12-24T02:00:00.000Z",
    ...overrides,
    ref: { kind: "agent" as const, key, hostId: overrides.hostId, id: overrides.id },
  };
}

function installFakeWebWindow() {
  const storage = new Map<string, string>();
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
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
  return {
    storage,
    restore() {
      if (hadWindow && prevDesc) Object.defineProperty(globalThis, "window", prevDesc);
      else delete (globalThis as { window?: unknown }).window;
    },
  };
}

async function mountRealSidebar(options: {
  readonly navigation: {
    openAgent: (ref: { hostId: string; id: string; key: string }) => void;
    openWorkspace?: (ref: unknown) => void;
    openProject?: (ref: unknown) => void;
  };
  readonly active?: { agent: { hostId: string; id: string } | null; workspace: null };
  readonly toasts?: Array<{ message: string; variant?: string }>;
}) {
  const { MultiRepoSidebar } = await import("../client/sidebar/MultiRepoSidebar");
  const rt = createRenderRuntime();
  const toasts = options.toasts ?? [];
  (globalThis as Record<string, unknown>)[TOAST_KEY] = {
    show(message: string, opts?: { variant?: string }) {
      toasts.push({ message, variant: opts?.variant });
    },
    error(message: string) {
      toasts.push({ message, variant: "error" });
    },
  };

  let latestTree: unknown = null;
  const expandVTree = (node: unknown, pathKey = "root"): unknown => {
    if (node == null || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map((item, idx) => expandVTree(item, `${pathKey}[${idx}]`));
    const vnode = node as VNode;
    if (typeof vnode.type === "function") {
      // 递归展开 PersonalAssistantSection 与内部同步组件
      const fnName = (vnode.type as { name?: string }).name ?? "";
      if (
        fnName === "PersonalAssistantSection" ||
        fnName === "DeviceUiStoreSync" ||
        fnName === "NativeDeviceUiStoreSync" ||
        fnName === "NativeSidebarSortSync" ||
        fnName === "NativePersonalAssistantBindingSync" ||
        fnName === "PersonalAssistantBindingSync"
      ) {
        const subRtKey = `__sub_${pathKey}_${fnName}`;
        const subRts = ((rt as unknown as Record<string, unknown>).__subs ??= {}) as Record<string, RenderRuntime>;
        const subRt = (subRts[subRtKey] ??= createRenderRuntime());
        const prevRt = currentRuntime;
        currentRuntime = subRt;
        subRt.cursor = 0;
        let rendered: unknown;
        try {
          rendered = (vnode.type as (p: Record<string, unknown>) => unknown)(vnode.props);
        } finally {
          currentRuntime = prevRt;
        }
        // 运行子组件挂载效果
        const pendingEffects = subRt.effects.splice(0);
        for (const eff of pendingEffects) {
          if (typeof eff.cleanup === "function") eff.cleanup();
          eff.cleanup = eff.create();
        }
        return expandVTree(rendered, `${pathKey}>${fnName}`);
      }
      if (fnName === "View" || fnName === "ScrollView" || fnName === "Pressable" || fnName === "Text" || fnName === "Icon") {
        const rendered = (vnode.type as (p: Record<string, unknown>) => unknown)(vnode.props);
        return expandVTree(rendered, `${pathKey}>${fnName}`);
      }
      return vnode;
    }
    const children = vnode.props?.children;
    if (typeof children === "function") {
      return {
        ...vnode,
        props: {
          ...vnode.props,
          children: expandVTree((children as (s: { pressed: boolean }) => unknown)({ pressed: false }), `${pathKey}.fn`),
        },
      };
    }
    if (children !== undefined) {
      return {
        ...vnode,
        props: { ...vnode.props, children: expandVTree(children, `${pathKey}.c`) },
      };
    }
    return vnode;
  };

  const render = () => {
    if (rt.unmounted) return latestTree;
    currentRuntime = rt;
    rt.cursor = 0;
    try {
      const raw = MultiRepoSidebar({
        theme: {
          mode: "light",
          colors: {
            background: "#FFFFFF",
            foreground: "#111827",
            raised: "#F3F4F6",
            control: "#E5E7EB",
            border: "#E5E7EB",
            accent: "#2563EB",
            accentForeground: "#FFFFFF",
            muted: "#6B7280",
            mutedForeground: "#6B7280",
            ring: "#2563EB",
            primary: "#2563EB",
            primaryForeground: "#FFFFFF",
            destructive: "#DC2626",
            warning: "#D97706",
            success: "#16A34A",
            surface0: "#FFFFFF",
            surface1: "#F3F4F6",
            surface2: "#E5E7EB",
            surface3: "#D1D5DB",
            surface4: "#9CA3AF",
          },
        } as never,
        layout: { platform: mockPlatformOs, compact: false, width: 320 } as never,
        active: (options.active ?? { agent: null, workspace: null }) as never,
        navigation: {
          openAgent: options.navigation.openAgent,
          openWorkspace: options.navigation.openWorkspace ?? (() => {}),
          openProject: options.navigation.openProject ?? (() => {}),
        } as never,
      } as never);
      latestTree = expandVTree(raw);
    } finally {
      currentRuntime = null;
    }
    const pendingEffects = rt.effects.splice(0);
    for (const eff of pendingEffects) {
      if (typeof eff.cleanup === "function") eff.cleanup();
      eff.cleanup = eff.create();
    }
    return latestTree;
  };

  scheduleActiveRerender = () => {
    if (!rt.unmounted) render();
  };
  render();

  return {
    rerender: render,
    getNodes: () => collectNodes(latestTree),
    unmount() {
      rt.unmounted = true;
      for (const slot of rt.slots) {
        const maybeEff = slot?.value as EffectSlot | undefined;
        if (maybeEff && typeof maybeEff.cleanup === "function") {
          maybeEff.cleanup();
          maybeEff.cleanup = undefined;
        }
      }
      const subRts = ((rt as unknown as Record<string, unknown>).__subs ?? {}) as Record<string, RenderRuntime>;
      for (const sub of Object.values(subRts)) {
        sub.unmounted = true;
        for (const slot of sub.slots) {
          const maybeEff = slot?.value as EffectSlot | undefined;
          if (maybeEff && typeof maybeEff.cleanup === "function") {
            maybeEff.cleanup();
            maybeEff.cleanup = undefined;
          }
        }
      }
    },
  };
}

// =========================================================================
// S1 行为回归：Host A 缺聊天区、Host B 有聊天区 -> 严禁跨 Host 在 B 创建；多 Host 未解析 self -> 阻止直达与创建
// =========================================================================
test("S1: A 缺聊天工作区、B 有聊天工作区时，新建助理会话绝不在 B 创建，且多 Host 未明时阻止创建与误绑 local", async (t) => {
  mockPlatformOs = "web";
  const fakeWin = installFakeWebWindow();
  const uiStore = await import("../client/store/ui-store");
  t.after(() => {
    uiStore.resetUiStoreForTest();
    fakeWin.restore();
  });
  uiStore.resetUiStoreForTest();

  const daemonA = createRealSdkDaemonApi({
    serverId: "host-a",
    snapshotEntries: [readyHermes],
  });
  const daemonB = createRealSdkDaemonApi({
    serverId: "host-b",
    snapshotEntries: [readyHermes],
  });

  const pluginApiOnA = createPluginReferenceApi({
    paseo: daemonA.api,
    resolveHost: (hostId: string) => (hostId === "host-b" ? daemonB.api : daemonA.api),
    readProject: () => null,
    navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
  });

  (globalThis as Record<string, unknown>)[PASEO_KEY] = pluginApiOnA;
  (globalThis as Record<string, unknown>)[PASEO_BY_HOST_KEY] = {
    "host-a": daemonA.api,
    "host-b": daemonB.api,
  };
  (globalThis as Record<string, unknown>)[DATA_KEY] = {
    selfHostId: "host-a",
    hosts: [{ serverId: "host-a" }, { serverId: "host-b" }],
    configuredHosts: [{ serverId: "host-a" }, { serverId: "host-b" }],
    rawWorkspaces: [
      // Host A 没有任何 .paseo-chat 工作区；仅 Host B 有 .paseo-chat 工作区
      makeRawWorkspace({
        id: "ws-b-chat",
        hostId: "host-b",
        directory: "/isolated/host-b/.paseo-chat",
        projectRootPath: "/isolated/host-b/.paseo-chat",
      }),
    ],
    rawAgents: [
      makeRawAgent({
        id: "ag-b-chat-1",
        hostId: "host-b",
        workspaceId: "ws-b-chat",
        provider: "antigravity/gemini-4-neon",
      }),
    ],
  };

  const opened: Array<{ hostId: string; id: string }> = [];
  const mounted = await mountRealSidebar({
    navigation: {
      openAgent: (ref) => opened.push({ hostId: ref.hostId, id: ref.id }),
    },
  });
  t.after(() => mounted.unmount());

  // 展开管理面板并点击「新建会话」
  const toggleBtn = mounted.getNodes().find((n) => n.props.testID === "sidebar-personal-assistant-manage-toggle")!;
  (toggleBtn.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
  const newBtn = mounted.getNodes().find((n) => n.props.testID === "sidebar-assistant-new-session-btn")!;
  await (newBtn.props.onPress as (e: unknown) => Promise<void> | void)({ stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(daemonB.createdPayloads.length, 0, "S1: Host B 必须收到 0 次创建请求");
  assert.equal(daemonA.createdPayloads.length, 1, "S1: 必须在当前安装主机 Host A 创建");
  assert.equal(opened.length, 1);
  assert.equal(opened[0]!.hostId, "host-a", "S1: 导航目标必须归属 Host A");
  assert.equal(
    uiStore.getUiStoreSnapshot().personalAssistantBindingByHost["host-a"]?.agentId,
    opened[0]!.id,
    "S1: 绑定必须写入 Host A",
  );
  assert.equal(
    uiStore.getUiStoreSnapshot().personalAssistantBindingByHost["host-b"],
    undefined,
    "S1: 严禁写入 Host B 绑定",
  );

  // S1-b：多 Host 未解析 self 且仅加载了 B 的会话 -> 严格 fail-closed，0 创建，绝不绑定字面值 "local"
  const daemonA2 = createRealSdkDaemonApi({
    serverId: "host-a",
    snapshotEntries: [readyHermes],
  });
  const pluginApiUnresolved = createPluginReferenceApi({
    paseo: Object.assign(daemonA2.api, {
      hosts: {
        list: async () => { throw new Error("offline"); },
      },
    }),
    resolveHost: (hostId: string) => (hostId === "host-b" ? daemonB.api : daemonA2.api),
    readProject: () => null,
    navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
  });
  (globalThis as Record<string, unknown>)[PASEO_KEY] = pluginApiUnresolved;
  (globalThis as Record<string, unknown>)[DATA_KEY] = {
    hostDirectoryData: undefined,
    configuredHosts: [{ serverId: "host-a" }, { serverId: "host-b" }],
    rawWorkspaces: [
      makeRawWorkspace({ id: "ws-b-only", hostId: "host-b" }),
    ],
    rawAgents: [
      makeRawAgent({
        id: "ag-b-hermes",
        hostId: "host-b",
        workspaceId: "ws-b-only",
        metadata: { "paseo.assistantRole": "primary" },
      }),
    ],
  };

  uiStore.resetUiStoreForTest();
  const openedUnresolved: Array<{ hostId: string; id: string }> = [];
  const toastsUnresolved: Array<{ message: string; variant?: string }> = [];
  const mounted2 = await mountRealSidebar({
    navigation: { openAgent: (ref) => openedUnresolved.push({ hostId: ref.hostId, id: ref.id }) },
    toasts: toastsUnresolved,
  });
  t.after(() => mounted2.unmount());

  // 多 Host 未明时点击主区不能直达 B
  const mainBtn2 = mounted2.getNodes().find((n) => n.props.testID === "sidebar-personal-assistant-main")!;
  (mainBtn2.props.onPress as () => void)();
  assert.equal(openedUnresolved.length, 0, "S1: 多 Host 未明时点击主区严禁直达 B 会话");

  // 点击新建按钮也必须阻止创建且绝不写 "local" 绑定
  const newBtn2 = mounted2.getNodes().find((n) => n.props.testID === "sidebar-assistant-new-session-btn")!;
  await (newBtn2.props.onPress as (e: unknown) => Promise<void> | void)({ stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(daemonA2.createdPayloads.length, 0, "S1: 多 Host 未明时必须阻止在 A 创建");
  assert.equal(daemonB.createdPayloads.length, 0, "S1: 多 Host 未明时必须阻止在 B 创建");
  assert.equal(uiStore.getUiStoreSnapshot().personalAssistantBindingByHost["local"], undefined, "S1: 严禁写入字面值 local 绑定");
});

// =========================================================================
// S2 行为回归：创建进行中切换主机、卸载或改绑 -> 迟到回包不得覆盖绑定或抢回导航
// =========================================================================
test("S2: 异步创建进行中卸载或切换主机后，过期回包不得改写绑定或抢回导航", async (t) => {
  mockPlatformOs = "web";
  const fakeWin = installFakeWebWindow();
  const uiStore = await import("../client/store/ui-store");
  t.after(() => {
    uiStore.resetUiStoreForTest();
    fakeWin.restore();
  });
  uiStore.resetUiStoreForTest();

  let releaseCreateA!: () => void;
  const createGateA = new Promise<void>((resolve) => {
    releaseCreateA = resolve;
  });

  const daemonA = createRealSdkDaemonApi({
    serverId: "host-a",
    snapshotEntries: [readyHermes],
    createDelayPromise: () => createGateA,
  });
  const pluginApi = createPluginReferenceApi({
    paseo: daemonA.api,
    resolveHost: () => daemonA.api,
    readProject: () => null,
    navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
  });
  (globalThis as Record<string, unknown>)[PASEO_KEY] = pluginApi;
  (globalThis as Record<string, unknown>)[PASEO_BY_HOST_KEY] = { "host-a": daemonA.api };
  (globalThis as Record<string, unknown>)[DATA_KEY] = {
    selfHostId: "host-a",
    hosts: [{ serverId: "host-a" }, { serverId: "host-b" }],
    configuredHosts: [{ serverId: "host-a" }, { serverId: "host-b" }],
    rawWorkspaces: [
      makeRawWorkspace({
        id: "ws-a-chat",
        hostId: "host-a",
        directory: "/isolated/host-a/.paseo-chat",
        projectRootPath: "/isolated/host-a/.paseo-chat",
      }),
    ],
    rawAgents: [],
  };

  const opened: Array<{ hostId: string; id: string }> = [];
  const mounted = await mountRealSidebar({
    navigation: { openAgent: (ref) => opened.push({ hostId: ref.hostId, id: ref.id }) },
  });

  const toggleBtn = mounted.getNodes().find((n) => n.props.testID === "sidebar-personal-assistant-manage-toggle")!;
  (toggleBtn.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
  const newBtn = mounted.getNodes().find((n) => n.props.testID === "sidebar-assistant-new-session-btn")!;
  const pendingCreate = (newBtn.props.onPress as (e: unknown) => Promise<void>)({ stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 10));

  // 在创建尚未返回前切换主机至 host-b
  ((globalThis as Record<string, unknown>)[DATA_KEY] as Record<string, unknown>).selfHostId = "host-b";
  mounted.rerender();

  // 放行旧请求
  releaseCreateA();
  await pendingCreate;
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(daemonA.createdPayloads.length, 1, "已发起的远端创建会话保留不删除");
  assert.equal(uiStore.getUiStoreSnapshot().personalAssistantBindingByHost["host-a"], undefined, "S2: 切换主机后的过期回包不得覆盖绑定");
  assert.equal(opened.length, 0, "S2: 切换主机后的过期回包不得抢回导航");
  mounted.unmount();

  // S2-b：请求进行中卸载组件
  let releaseCreateUnmount!: () => void;
  const unmountGate = new Promise<void>((resolve) => {
    releaseCreateUnmount = resolve;
  });
  const daemonA2 = createRealSdkDaemonApi({
    serverId: "host-a",
    snapshotEntries: [readyHermes],
    createDelayPromise: () => unmountGate,
  });
  const pluginApi2 = createPluginReferenceApi({
    paseo: daemonA2.api,
    resolveHost: () => daemonA2.api,
    readProject: () => null,
    navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
  });
  (globalThis as Record<string, unknown>)[PASEO_KEY] = pluginApi2;
  (globalThis as Record<string, unknown>)[PASEO_BY_HOST_KEY] = { "host-a": daemonA2.api };
  (globalThis as Record<string, unknown>)[DATA_KEY] = {
    selfHostId: "host-a",
    hosts: [{ serverId: "host-a" }],
    configuredHosts: [{ serverId: "host-a" }],
    rawWorkspaces: [
      makeRawWorkspace({
        id: "ws-a-chat",
        hostId: "host-a",
        directory: "/isolated/host-a/.paseo-chat",
        projectRootPath: "/isolated/host-a/.paseo-chat",
      }),
    ],
    rawAgents: [],
  };

  const openedAfterUnmount: Array<{ hostId: string; id: string }> = [];
  const mountedUnmount = await mountRealSidebar({
    navigation: { openAgent: (ref) => openedAfterUnmount.push({ hostId: ref.hostId, id: ref.id }) },
  });
  const toggleBtn2 = mountedUnmount.getNodes().find((n) => n.props.testID === "sidebar-personal-assistant-manage-toggle")!;
  (toggleBtn2.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
  const newBtn2 = mountedUnmount.getNodes().find((n) => n.props.testID === "sidebar-assistant-new-session-btn")!;
  const pending2 = (newBtn2.props.onPress as (e: unknown) => Promise<void>)({ stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 10));

  mountedUnmount.unmount();
  releaseCreateUnmount();
  await pending2;
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(uiStore.getUiStoreSnapshot().personalAssistantBindingByHost["host-a"], undefined, "S2: 卸载后的过期回包不得写入绑定");
  assert.equal(openedAfterUnmount.length, 0, "S2: 卸载后的过期回包不得触发导航");
});

// =========================================================================
// S3 行为回归：冷启动 loading/空快照 -> 仅按需向目标 Host Hermes 拉取模型并通过真实 SDK 校验；仍缺模型时阻止创建
// =========================================================================
test("S3: 冷启动 loading 空快照按需取 Hermes 模型成功通过真实 SDK，缺失模型时提示并 0 次创建", async (t) => {
  mockPlatformOs = "web";
  const fakeWin = installFakeWebWindow();
  const uiStore = await import("../client/store/ui-store");
  t.after(() => {
    uiStore.resetUiStoreForTest();
    fakeWin.restore();
  });
  uiStore.resetUiStoreForTest();

  const daemonLoading = createRealSdkDaemonApi({
    serverId: "host-a",
    snapshotEntries: [{ provider: "hermes", enabled: true, status: "loading", models: [] }],
    listModelsImpl: async (provider) => ({
      provider,
      models: [{ provider, label: "test", id: "openai-codex:gpt-6.3-astra", isDefault: true, isSelectable: true }],
    }),
  });
  const pluginApi = createPluginReferenceApi({
    paseo: daemonLoading.api,
    resolveHost: () => daemonLoading.api,
    readProject: () => null,
    navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
  });
  (globalThis as Record<string, unknown>)[PASEO_KEY] = pluginApi;
  (globalThis as Record<string, unknown>)[PASEO_BY_HOST_KEY] = { "host-a": daemonLoading.api };
  (globalThis as Record<string, unknown>)[DATA_KEY] = {
    selfHostId: "host-a",
    hosts: [{ serverId: "host-a" }],
    configuredHosts: [{ serverId: "host-a" }],
    rawWorkspaces: [
      makeRawWorkspace({
        id: "ws-a-chat",
        hostId: "host-a",
        directory: "/isolated/host-a/.paseo-chat",
        projectRootPath: "/isolated/host-a/.paseo-chat",
      }),
    ],
    rawAgents: [],
  };

  const opened: Array<{ hostId: string; id: string }> = [];
  const toasts: Array<{ message: string; variant?: string }> = [];
  const mounted = await mountRealSidebar({
    navigation: { openAgent: (ref) => opened.push({ hostId: ref.hostId, id: ref.id }) },
    toasts,
  });
  t.after(() => mounted.unmount());

  const toggleBtn = mounted.getNodes().find((n) => n.props.testID === "sidebar-personal-assistant-manage-toggle")!;
  (toggleBtn.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
  const newBtn = mounted.getNodes().find((n) => n.props.testID === "sidebar-assistant-new-session-btn")!;
  await (newBtn.props.onPress as (e: unknown) => Promise<void>)({ stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(daemonLoading.listModelsCalls.length, 1, "S3: loading 空快照应按需调用 listModels");
  assert.equal(daemonLoading.listModelsCalls[0]!.provider, "hermes");
  assert.equal(daemonLoading.createdPayloads.length, 1, "S3: 经真实 SDK 解析 provider/model 后必须成功送达守护进程");
  assert.equal((daemonLoading.createdPayloads[0]!.config as { provider?: string }).provider, "hermes");
  assert.equal((daemonLoading.createdPayloads[0]!.config as { model?: string }).model, "openai-codex:gpt-6.3-astra");
  assert.equal(opened.length, 1);

  // S3-b: 空快照且 listModels 也无模型 -> 绝不向 SDK 传入裸 "hermes"，明确报错并 0 次创建
  uiStore.resetUiStoreForTest();
  const daemonNoModel = createRealSdkDaemonApi({
    serverId: "host-a",
    snapshotEntries: [],
    availableProviders: [{ provider: "hermes-acp", available: true }],
    listModelsImpl: async () => ({ provider: "hermes-acp", models: [] }),
  });
  const pluginApiNoModel = createPluginReferenceApi({
    paseo: daemonNoModel.api,
    resolveHost: () => daemonNoModel.api,
    readProject: () => null,
    navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
  });
  (globalThis as Record<string, unknown>)[PASEO_KEY] = pluginApiNoModel;
  (globalThis as Record<string, unknown>)[PASEO_BY_HOST_KEY] = { "host-a": daemonNoModel.api };

  const toastsNoModel: Array<{ message: string; variant?: string }> = [];
  const mountedNoModel = await mountRealSidebar({
    navigation: { openAgent: () => {} },
    toasts: toastsNoModel,
  });
  t.after(() => mountedNoModel.unmount());

  const toggleBtn2 = mountedNoModel.getNodes().find((n) => n.props.testID === "sidebar-personal-assistant-manage-toggle")!;
  (toggleBtn2.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
  const newBtn2 = mountedNoModel.getNodes().find((n) => n.props.testID === "sidebar-assistant-new-session-btn")!;
  await (newBtn2.props.onPress as (e: unknown) => Promise<void>)({ stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(daemonNoModel.createdPayloads.length, 0, "S3: 缺少有效模型时必须 0 次创建");
  assert.ok(
    toastsNoModel.some((item) => item.variant === "error" && !item.message.includes('Expected config.provider in "provider/model" format')),
    `S3: 应给出明确无可用模型提示而非把裸 provider 传给 SDK 报错，实际: ${JSON.stringify(toastsNoModel)}`,
  );
});

// =========================================================================
// S4 行为回归：创建成功后导航同步抛错 -> 保留已创建 ID，再次点击仅重试导航，创建次数仍为 1
// =========================================================================
test("S4: 创建成功后导航抛错再点击重试，只打开首次创建的 ID，创建次数严格保持为 1", async (t) => {
  mockPlatformOs = "web";
  const fakeWin = installFakeWebWindow();
  const uiStore = await import("../client/store/ui-store");
  t.after(() => {
    uiStore.resetUiStoreForTest();
    fakeWin.restore();
  });
  uiStore.resetUiStoreForTest();

  const daemonA = createRealSdkDaemonApi({
    serverId: "host-a",
    snapshotEntries: [readyHermes],
  });
  const pluginApi = createPluginReferenceApi({
    paseo: daemonA.api,
    resolveHost: () => daemonA.api,
    readProject: () => null,
    navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
  });
  (globalThis as Record<string, unknown>)[PASEO_KEY] = pluginApi;
  (globalThis as Record<string, unknown>)[PASEO_BY_HOST_KEY] = { "host-a": daemonA.api };
  (globalThis as Record<string, unknown>)[DATA_KEY] = {
    selfHostId: "host-a",
    hosts: [{ serverId: "host-a" }],
    configuredHosts: [{ serverId: "host-a" }],
    rawWorkspaces: [
      makeRawWorkspace({
        id: "ws-a-chat",
        hostId: "host-a",
        directory: "/isolated/host-a/.paseo-chat",
        projectRootPath: "/isolated/host-a/.paseo-chat",
      }),
    ],
    rawAgents: [],
  };

  let failFirstNav = true;
  const opened: string[] = [];
  const toasts: Array<{ message: string; variant?: string }> = [];
  const mounted = await mountRealSidebar({
    navigation: {
      openAgent: (ref) => {
        if (failFirstNav) {
          failFirstNav = false;
          throw new Error("router temporarily unavailable");
        }
        opened.push(ref.id);
      },
    },
    toasts,
  });
  t.after(() => mounted.unmount());

  const toggleBtn = mounted.getNodes().find((n) => n.props.testID === "sidebar-personal-assistant-manage-toggle")!;
  (toggleBtn.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
  const newBtn = mounted.getNodes().find((n) => n.props.testID === "sidebar-assistant-new-session-btn")!;

  // 第一次点击：创建成功但导航抛错
  await (newBtn.props.onPress as (e: unknown) => Promise<void>)({ stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(daemonA.createdPayloads.length, 1);
  assert.equal(uiStore.getUiStoreSnapshot().personalAssistantBindingByHost["host-a"]?.agentId, "ag-host-a-1");
  assert.ok(
    toasts.some((t) => t.message.includes("跳转失败")),
    `S4: 应区分提示跳转失败而非创建失败，实际: ${JSON.stringify(toasts)}`,
  );

  // 在快照尚未刷新前再次点击：绝不重复创建，直接打开 ag-host-a-1
  const retryBtn = mounted.getNodes().find((n) => n.props.testID === "sidebar-assistant-new-session-btn")!;
  await (retryBtn.props.onPress as (e: unknown) => Promise<void>)({ stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(daemonA.createdPayloads.length, 1, "S4: 导航抛错后重试绝不得重复创建第二个会话");
  assert.deepEqual(opened, ["ag-host-a-1"], "S4: 重试必须只打开首次创建的会话 ID");
  assert.equal(uiStore.getUiStoreSnapshot().personalAssistantBindingByHost["host-a"]?.agentId, "ag-host-a-1");
});

// =========================================================================
// R1 行为回归：普通项目主控 Lead（paseo.session-role=main）与旧 Bot 不得被误选为个人助理，保留手选无标记 Hermes
// =========================================================================
test("R1: 排除普通项目主控 Lead 与旧 Bot 自动选中；保留无标记 Hermes 手选；区分助理归属与外部候选", async () => {
  const model = await import("../client/sidebar/personal-assistant-model");

  const wsDev = makeRawWorkspace({ id: "ws-dev", hostId: "host-a", title: "研发仓" });
  const wsBot = makeRawWorkspace({
    id: "ws-bot",
    hostId: "host-a",
    title: "旧值守 Bot",
    directory: "/isolated/paseo-bots/shared/Bots/bot-legacy",
    projectRootPath: "/isolated/paseo-bots/shared/Bots",
  });
  const wsUnrelated = makeRawWorkspace({ id: "ws-unrelated", hostId: "host-a", title: "无关仓库" });

  const projectLead = makeRawAgent({
    id: "ag-lead",
    hostId: "host-a",
    workspaceId: "ws-dev",
    provider: "hermes/gpt-6.3-astra",
    title: "多仓 Lead",
    labels: { "paseo.session-role": "main" },
  });
  const unmarkedHermes = makeRawAgent({
    id: "ag-unmarked",
    hostId: "host-a",
    workspaceId: "ws-unrelated",
    provider: "hermes/gpt-6.3-astra",
    title: "无关仓库运行任务",
    status: "running",
  });
  const legacyBotHermes = makeRawAgent({
    id: "ag-bot-hermes",
    hostId: "host-a",
    workspaceId: "ws-bot",
    provider: "hermes/gpt-6.3-astra",
    title: "旧 Bot 对话",
  });
  const explicitAssistant = makeRawAgent({
    id: "ag-assistant-primary",
    hostId: "host-a",
    workspaceId: "ws-dev",
    provider: "hermes/gpt-6.3-astra",
    title: "个人助理",
    metadata: { "paseo.assistantOwner": "personal-assistant", "paseo.assistantRole": "primary" },
  });

  // 1. 普通 Hermes + 带 paseo.session-role=main 的项目主控同时存在且无手工绑定 -> 绝不能自动选中项目主控
  assert.equal(model.isExplicitPrimaryAssistantSignal(projectLead), false, "R1: paseo.session-role=main 绝非个人助理主信号");
  const leadVsNormal = model.resolvePersonalAssistantState({
    agents: [unmarkedHermes, projectLead],
    workspaces: [wsDev, wsUnrelated],
    currentHostId: "host-a",
    persistedBindingByHost: {},
  });
  assert.notEqual(leadVsNormal.primarySession?.id, "ag-lead", "R1: 绝不得自动选中项目 Lead");
  assert.equal(leadVsNormal.primarySession, null, "R1: 无助理专属信号且无手工绑定时不得擅自选中");

  // 2. 助理专属主会话 + 项目主控 + 无关仓库运行任务同时存在 -> 自动选中助理，且「无关仓库运行任务」与项目主控不混入助理会话列表
  const assistantVsLead = model.resolvePersonalAssistantState({
    agents: [explicitAssistant, projectLead, unmarkedHermes, legacyBotHermes],
    workspaces: [wsDev, wsBot, wsUnrelated],
    currentHostId: "host-a",
    persistedBindingByHost: {},
  });
  assert.equal(assistantVsLead.status, "bound");
  assert.equal(assistantVsLead.primarySession?.id, "ag-assistant-primary");
  assert.equal(
    assistantVsLead.allAssistantSessions.some((s) => s.agent.id === "ag-unmarked" || s.agent.id === "ag-lead" || s.agent.id === "ag-bot-hermes"),
    false,
    "R1/QA: 无关仓库运行任务、项目 Lead 与旧 Bot 不得混入助理归属列表",
  );

  // 3. 旧 Bot 托管目录下唯一前台 Hermes 根会话 -> 绝不得被自动选为主会话，也不得作为候选
  const onlyBot = model.resolvePersonalAssistantState({
    agents: [legacyBotHermes],
    workspaces: [wsBot],
    currentHostId: "host-a",
    persistedBindingByHost: {},
  });
  assert.equal(onlyBot.status, "unbound");
  assert.equal(onlyBot.primarySession, null);
  assert.equal(onlyBot.allAssistantSessions.length, 0);
});

// =========================================================================
// R2 行为回归：失效绑定原工作区仍在、其他候选更新 -> 必须在原工作区创建而非研发仓；多候选不猜工作区
// =========================================================================
test("R2: 绑定失效但原聊天工作区仍在、研发仓有更新 Hermes 时，新建必须落在原聊天工作区", async (t) => {
  mockPlatformOs = "web";
  const fakeWin = installFakeWebWindow();
  const uiStore = await import("../client/store/ui-store");
  t.after(() => {
    uiStore.resetUiStoreForTest();
    fakeWin.restore();
  });
  uiStore.resetUiStoreForTest();
  uiStore.setPersonalAssistantBinding("host-a", {
    hostId: "host-a",
    agentId: "ag-old-gone",
    workspaceId: "ws-chat-orig",
    boundAt: "2026-12-23T01:00:00.000Z",
  });

  const daemonA = createRealSdkDaemonApi({
    serverId: "host-a",
    snapshotEntries: [readyHermes],
  });
  const pluginApi = createPluginReferenceApi({
    paseo: daemonA.api,
    resolveHost: () => daemonA.api,
    readProject: () => null,
    navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
  });
  (globalThis as Record<string, unknown>)[PASEO_KEY] = pluginApi;
  (globalThis as Record<string, unknown>)[PASEO_BY_HOST_KEY] = { "host-a": daemonA.api };
  (globalThis as Record<string, unknown>)[DATA_KEY] = {
    selfHostId: "host-a",
    hosts: [{ serverId: "host-a" }],
    configuredHosts: [{ serverId: "host-a" }],
    rawWorkspaces: [
      makeRawWorkspace({
        id: "ws-chat-orig",
        hostId: "host-a",
        directory: "/isolated/host-a/.paseo-chat",
        projectRootPath: "/isolated/host-a/.paseo-chat",
      }),
      makeRawWorkspace({
        id: "ws-dev-newer",
        hostId: "host-a",
        directory: "/isolated/host-a/dev-repo",
        projectRootPath: "/isolated/host-a/dev-repo",
      }),
    ],
    rawAgents: [
      makeRawAgent({
        id: "ag-dev-hermes",
        hostId: "host-a",
        workspaceId: "ws-dev-newer",
        provider: "hermes/gpt-6.3-astra",
        lastActivityAt: "2026-12-24T09:00:00.000Z",
        metadata: { "paseo.assistantOwner": "personal-assistant" },
      }),
    ],
  };

  const mounted = await mountRealSidebar({
    navigation: { openAgent: () => {} },
  });
  t.after(() => mounted.unmount());

  const toggleBtn = mounted.getNodes().find((n) => n.props.testID === "sidebar-personal-assistant-manage-toggle")!;
  (toggleBtn.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
  const newBtn = mounted.getNodes().find((n) => n.props.testID === "sidebar-assistant-new-session-btn")!;
  await (newBtn.props.onPress as (e: unknown) => Promise<void>)({ stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(daemonA.createdPayloads.length, 1);
  assert.equal(
    daemonA.createdPayloads[0]!.workspaceId,
    "ws-chat-orig",
    "R2: 原绑定工作区仍在时必须优先在原工作区恢复创建，绝不可写入无关研发工作区",
  );
});

// =========================================================================
// R3 & R5 行为回归：排除普通聊天根节点、纯错误子任务、完成未读、跨 Host 同名父引用；仅真实审批计待确认
// =========================================================================
test("R3 & R5: 根会话运行不计任务、子任务单纯错误不计待确认、完成未读独立、真实审批计待确认、跨 Host 同名父引用不误增", async () => {
  const model = await import("../client/sidebar/personal-assistant-model");
  const wsA = makeRawWorkspace({ id: "ws-a", hostId: "host-a" });

  // 1. 仅主会话在生成回复（无子任务）-> 主卡进行中=0、待确认=0，管理行关联任务=0
  const runningPrimary = makeRawAgent({
    id: "ag-primary",
    hostId: "host-a",
    workspaceId: "ws-a",
    status: "running",
    metadata: { "paseo.assistantOwner": "personal-assistant", "paseo.assistantRole": "primary" },
  });
  const onlyRootRunning = model.resolvePersonalAssistantState({
    agents: [runningPrimary],
    workspaces: [wsA],
    currentHostId: "host-a",
  });
  assert.equal(onlyRootRunning.runningCount, 0, "R3: 仅主会话普通聊天运行不得计为进行中跟进任务");
  assert.equal(onlyRootRunning.pendingConfirmCount, 0);
  assert.equal(onlyRootRunning.allAssistantSessions[0]?.trackedTaskCount, 0);

  // 2. 对照组：单纯失败子任务 + 完成未读子任务 + 真实审批子任务 + 跨 Host 同名父引用子任务
  const pureErrorChild = makeRawAgent({
    id: "ag-child-err",
    hostId: "host-a",
    workspaceId: "ws-a",
    provider: "codex/gpt-6.3-astra",
    status: "error",
    requiresAttention: false,
    attentionReason: null,
    parentAgentId: "ag-primary",
  });
  const finishedUnreadChild = makeRawAgent({
    id: "ag-child-done",
    hostId: "host-a",
    workspaceId: "ws-a",
    provider: "codex/gpt-6.3-astra",
    status: "idle",
    requiresAttention: true,
    attentionReason: "finished",
    parentAgentId: "ag-primary",
  });
  const realApprovalChild = makeRawAgent({
    id: "ag-child-perm",
    hostId: "host-a",
    workspaceId: "ws-a",
    provider: "codex/gpt-6.3-astra",
    status: "running",
    requiresAttention: true,
    attentionReason: "permission",
    parentAgentId: "ag-primary",
  });
  const crossHostSameParentRef1 = makeRawAgent({
    id: "ag-cross-host-1",
    hostId: "host-a",
    workspaceId: "ws-a",
    provider: "hermes/gpt-6.3-astra",
    status: "running",
    parentAgent: { id: "ag-primary", hostId: "host-b", key: "host-b:ag-primary" },
    parentAgentId: "ag-primary",
  });
  const crossHostSameParentRef2 = makeRawAgent({
    id: "ag-cross-host-2",
    hostId: "host-a",
    workspaceId: "ws-a",
    provider: "hermes/gpt-6.3-astra",
    status: "running",
    labels: {
      "paseo.parent-agent-id": "ag-primary",
      "paseo.parent-server-id": "host-b",
    },
  });

  const combined = model.resolvePersonalAssistantState({
    agents: [
      { ...runningPrimary, status: "idle", requiresAttention: true, attentionReason: "finished" },
      pureErrorChild,
      finishedUnreadChild,
      realApprovalChild,
      crossHostSameParentRef1,
      crossHostSameParentRef2,
    ],
    workspaces: [wsA],
    currentHostId: "host-a",
  });
  assert.equal(combined.runningCount, 0, "R3/R5: 审批中与跨 Host 同名父引用均不得计入进行中");
  assert.equal(combined.pendingConfirmCount, 1, "R3: 仅真实审批计为待确认，纯错误与完成未读不得计为待确认");
  assert.equal(combined.unreadCount, 1, "R3: 仅主会话 finished 未读计入未读");
  assert.equal(combined.allAssistantSessions[0]?.trackedTaskCount, 1, "R3: 主卡与管理行关联任务口径必须一致");
  assert.equal(
    combined.allAssistantSessions.some((s) => s.agent.id === "ag-cross-host-1" || s.agent.id === "ag-cross-host-2"),
    false,
    "R5: 远端派生会话仍须排除出根候选",
  );
});

// =========================================================================
// R4 行为回归：iOS / Android 原生端手选改绑后冷启动重启，必须保留手选主会话且不破坏 14 字段 UiDeviceSettings
// =========================================================================
test("R4: 原生端（iOS / Android）手选改绑后重启冷启动恢复手选主会话，保持 14 字段契约隔离", async (t) => {
  const uiStore = await import("../client/store/ui-store");
  const model = await import("../client/sidebar/personal-assistant-model");
  const schema = await import("../shared/schema");
  t.after(() => {
    mockPlatformOs = "web";
    uiStore.resetUiStoreForTest();
  });

  const wsA = makeRawWorkspace({ id: "ws-a", hostId: "host-a" });
  const primaryByMeta = makeRawAgent({
    id: "ag-meta-primary",
    hostId: "host-a",
    workspaceId: "ws-a",
    metadata: { "paseo.assistantOwner": "personal-assistant", "paseo.assistantRole": "primary" },
  });
  const manualSecond = makeRawAgent({
    id: "ag-manual-second",
    hostId: "host-a",
    workspaceId: "ws-a",
    metadata: { "paseo.assistantOwner": "personal-assistant", "paseo.assistantRole": "branch" },
  });

  for (const osName of ["ios", "android"] as const) {
    mockPlatformOs = osName;
    uiStore.resetUiStoreForTest();

    // 模拟设备本地 AsyncStorage 持久层（独立于 14 字段 ui_state）
    let persistedDoc: Parameters<import("../client/store/ui-store").PersonalAssistantBindingSettingsStateLike["save"]>[0] = { bindingByHost: {} };
    let rev = 1;
    const makeMockBindingSettings = () => ({
      status: "ready" as const,
      values: persistedDoc,
      revision: `rev-${rev}`,
      saving: false,
      saveError: null,
      save: async (values: typeof persistedDoc) => {
        persistedDoc = JSON.parse(JSON.stringify(values));
        rev += 1;
        return true;
      },
      reload: async () => {},
    });

    const bindingSettings = makeMockBindingSettings();
    const handle = uiStore.bindPersonalAssistantDevicePersistence({ getState: () => bindingSettings });
    handle.notifyUpdated();

    // 用户手选会话二作为主会话
    uiStore.setPersonalAssistantBinding("host-a", {
      hostId: "host-a",
      agentId: "ag-manual-second",
      workspaceId: "ws-a",
      boundAt: "2026-12-24T06:00:00.000Z",
    });
    await new Promise((r) => setTimeout(r, 15));
    handle.dispose();

    // 确认 14 字段 UiDeviceSettingsSchema 契约未被破坏
    assert.equal(Object.keys(schema.UiDeviceSettingsSchema.parse({})).length, 14);
    assert.equal("personalAssistantBindingByHost" in uiStore.serializeDeviceUiState(uiStore.getUiStoreSnapshot()), false);

    // 模拟原生 App 彻底重启（清零内存并重新水合 14 字段 ui_state + 独立绑定文档）
    uiStore.resetUiStoreForTest();
    uiStore.hydrateUiStoreFromDeviceSettings(schema.UiDeviceSettingsSchema.parse({}));
    const restartedSettings = makeMockBindingSettings();
    const handle2 = uiStore.bindPersonalAssistantDevicePersistence({ getState: () => restartedSettings });
    handle2.notifyUpdated();

    const resolvedAfterRestart = model.resolvePersonalAssistantState({
      agents: [primaryByMeta, manualSecond],
      workspaces: [wsA],
      currentHostId: "host-a",
      persistedBindingByHost: uiStore.getUiStoreSnapshot().personalAssistantBindingByHost,
    });
    assert.equal(
      resolvedAfterRestart.primarySession?.id,
      "ag-manual-second",
      `R4(${osName}): 原生端重启水合后必须恢复手选主会话 ag-manual-second，而不是退回元数据主会话`,
    );
    assert.equal(resolvedAfterRestart.bindingSource, "persisted");
    handle2.dispose();
  }
});

// =========================================================================
// R6 行为回归：同一 .paseo-chat 工作区内新助理主会话/分支与旧自由对话共存 -> 旧 Bot 分组仅保留旧自由对话
// =========================================================================
test("R6: 同一 .paseo-chat 工作区内新助理主会话/分支不重复出现在旧总控调度台，旧自由对话完整保留", async () => {
  const { buildEffectiveBotsAndSessions } = await import("../client/sidebar/bots-teams-model");
  const { resolvePersonalAssistantState } = await import("../client/sidebar/personal-assistant-model");

  const chatWs = makeRawWorkspace({
    id: "ws-chat",
    hostId: "host-a",
    directory: "/isolated/host-a/.paseo-chat",
    projectRootPath: "/isolated/host-a/.paseo-chat",
  });
  const legacyFreeChat = makeRawAgent({
    id: "ag-legacy-free-chat",
    hostId: "host-a",
    workspaceId: "ws-chat",
    provider: "antigravity/gemini-4-neon",
    title: "旧自由对话",
  });
  const newAssistantPrimary = makeRawAgent({
    id: "ag-assistant-primary",
    hostId: "host-a",
    workspaceId: "ws-chat",
    provider: "hermes/gpt-6.3-astra",
    title: "个人助理主会话",
    metadata: { "paseo.assistantOwner": "personal-assistant", "paseo.assistantRole": "primary" },
  });
  const newAssistantBranch = makeRawAgent({
    id: "ag-assistant-branch",
    hostId: "host-a",
    workspaceId: "ws-chat",
    provider: "hermes/gpt-6.3-astra",
    title: "个人助理分支",
    metadata: { "paseo.assistantOwner": "personal-assistant", "paseo.assistantRole": "branch" },
  });

  const makeNode = (agent: ReturnType<typeof makeRawAgent>) => ({
    key: `${agent.hostId}:${agent.id}`,
    agent,
    children: [],
    hasRunningDescendant: false,
    hasAttentionDescendant: false,
    descendantCount: 0,
    runningDescendantCount: 0,
  });

  const botsState = buildEffectiveBotsAndSessions({
    bots: [],
    botsEntries: [],
    chatEntries: [
      {
        scopedKey: "host-a:ws-chat",
        workspace: chatWs,
        meta: null,
        hasAggregateMeta: false,
        isMultiRepo: false,
        repos: [],
        agents: [legacyFreeChat, newAssistantPrimary, newAssistantBranch],
        agentForest: [
          makeNode(legacyFreeChat),
          makeNode(newAssistantPrimary),
          makeNode(newAssistantBranch),
        ],
        unassignedAgentForest: [],
        repoSessionGroups: [],
      },
    ],
  });

  const primaryBotId = botsState.effectiveBots[0]!.id;
  const botSessionIds = (botsState.sessionsByBotId.get(primaryBotId)?.sessions ?? []).map(
    (item) => item.node.agent.id,
  );
  assert.deepEqual(
    botSessionIds,
    ["ag-legacy-free-chat"],
    "R6: 旧总控调度台必须完整保留旧自由对话，且不得重复出现新个人助理主会话与分支",
  );

  const paState = resolvePersonalAssistantState({
    agents: [legacyFreeChat, newAssistantPrimary, newAssistantBranch],
    workspaces: [chatWs],
    currentHostId: "host-a",
  });
  assert.deepEqual(
    paState.allAssistantSessions.map((s) => s.agent.id).sort(),
    ["ag-assistant-branch", "ag-assistant-primary"],
  );
});

// =========================================================================
// QA T1 行为回归：useAgents() 不含 pendingPermissions 时，通过宿主真实 SDK 实时同步待确认计数
// =========================================================================
test("QA T1: useAgents() 不含 pendingPermissions 时，通过宿主 SDK agents.list/observeEvents 准确统计待确认并随审批解决实时归零", async (t) => {
  mockPlatformOs = "web";
  const fakeWin = installFakeWebWindow();
  const uiStore = await import("../client/store/ui-store");
  t.after(() => {
    uiStore.resetUiStoreForTest();
    fakeWin.restore();
  });
  uiStore.resetUiStoreForTest();

  const daemonA = createRealSdkDaemonApi({
    serverId: "host-a",
    fetchedAgentsEntries: [
      entry("ag-child-perm", "perm-acp-1"), entry("ag-child-run"),
    ],
  });
  const pluginApi = createPluginReferenceApi({
    paseo: daemonA.api,
    resolveHost: () => daemonA.api,
    readProject: () => null,
    navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
  });
  (globalThis as Record<string, unknown>)[PASEO_KEY] = pluginApi;
  (globalThis as Record<string, unknown>)[PASEO_BY_HOST_KEY] = { "host-a": daemonA.api };
  (globalThis as Record<string, unknown>)[DATA_KEY] = {
    selfHostId: "host-a",
    hosts: [{ serverId: "host-a" }],
    configuredHosts: [{ serverId: "host-a" }],
    rawWorkspaces: [makeRawWorkspace({ id: "ws-assistant", hostId: "host-a" })],
    // 真实 Paseo 0.22.4 useAgents() 快照不含 pendingPermissions，且 ACP 权限请求时 requiresAttention=false
    rawAgents: [
      makeRawAgent({
        id: "ag-primary",
        hostId: "host-a",
        workspaceId: "ws-assistant",
        provider: "hermes-acp",
        model: null,
        status: "idle",
        labels: { "paseo.assistant-role": "primary" },
      }),
      makeRawAgent({
        id: "ag-child-run",
        metadata: {"paseo.taskTrack":"rd"},
        hostId: "host-a",
        workspaceId: "ws-assistant",
        provider: "hermes-acp",
        model: null,
        status: "running",
        requiresAttention: false,
        attentionReason: null,
        labels: { "paseo.parent-agent-id": "ag-primary" },
      }),
      makeRawAgent({
        id: "ag-child-perm",
        hostId: "host-a",
        workspaceId: "ws-assistant",
        provider: "hermes-acp",
        model: null,
        status: "running",
        requiresAttention: false,
        attentionReason: null,
        labels: { "paseo.parent-agent-id": "ag-primary" },
      }),
    ],
  };

  const extractAllText = (node: unknown): string => {
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(extractAllText).join("");
    if (node && typeof node === "object" && "props" in node) {
      const ch = (node as VNode).props.children;
      return typeof ch === "function" ? extractAllText((ch as (s: { pressed: boolean }) => unknown)({ pressed: false })) : extractAllText(ch);
    }
    return "";
  };

  const data = (globalThis as Record<string, unknown>)[DATA_KEY] as {
    rawWorkspaces: ReturnType<typeof makeRawWorkspace>[];
    rawAgents: ReturnType<typeof makeRawAgent>[];
  };
  data.rawWorkspaces.push(makeRawWorkspace({ id: "remote", hostId: "host-b" }));
  data.rawAgents.push(makeRawAgent({id:"ag-child-perm", hostId:"host-b",workspaceId:"remote", status:"running",metadata:{"paseo.taskTrack":"rd"}}));
  uiStore.setSidebarViewMode("tasks");
  const mounted = await mountRealSidebar({ navigation: { openAgent: () => {} } });
  t.after(() => mounted.unmount());
  await new Promise((r) => setTimeout(r, 15));

  const cardNode1 = mounted.getNodes().find((n) => n.props.testID === "sidebar-personal-assistant-card")!;
  const text1 = String(cardNode1.props.accessibilityLabel);
  assert.ok(text1.includes("1 个任务进行中"), `应仅计 1 个进行中任务，实际: ${text1}`);
  assert.ok(text1.includes("1 个待确认"), `必须通过真实 SDK 审批源识别 1 个待确认，实际: ${text1}`);

  const checkFlow = (pendingId?: string) => {
    const model = mounted.getNodes().find(n => n.props.model && n.props.onOpenDailyItem)
      ?.props.model as import("../shared/sidebar-task-flow").TaskFlowModel;
    assert.ok(model);
    const cards = model.rdGroups.flatMap(g => [...g.items, ...g.cooledItems]);
    const local = cards.filter(c => c.hostId === "host-a");
    assert.equal(local.length, 1);
    assert.equal(local[0]!.group, pendingId ? "needs_me" : "ai_working");
    if (pendingId) {
      assert.equal(local[0]!.targetAgentId, pendingId);
      assert.match(local[0]!.statusText, /待确认/);
    }
    assert.equal(local[0]!.sessions.length, 2);
    for (const session of local[0]!.sessions) {
      assert.equal(session.statusLabel, session.agentId === pendingId ? "待确认" : "运行中");
    }
    assert.equal(cards.find(c=>c.hostId==="host-b")?.group, "ai_working");
  };
  checkFlow("ag-child-perm");
  // 审批解决事件到达 -> 待确认实时清零，恢复为 2 个任务进行中
  daemonA.emitEvent({
    type: "agent_permission_resolved",
    payload: { agentId: "ag-child-perm", requestId: "perm-acp-1", resolution: { behavior: "allow" } },
  });
  const cardNode2 = mounted.getNodes().find((n) => n.props.testID === "sidebar-personal-assistant-card")!;
  const text2 = String(cardNode2.props.accessibilityLabel);
  assert.ok(text2.includes("2 个任务进行中"), `审批解决后应恢复为 2 个进行中，实际: ${text2}`);
  assert.equal(text2.includes("待确认"), false, `审批解决后不得残留待确认，实际: ${text2}`);

  checkFlow();
  // 新的权限请求事件到达 -> 实时再次切换为 1 个待确认
  daemonA.emitEvent({
    type: "agent_permission_request",
    payload: { agentId: "ag-child-run", request: permission("perm-acp-2") },
  });
  const cardNode3 = mounted.getNodes().find((n) => n.props.testID === "sidebar-personal-assistant-card")!;
  const text3 = String(cardNode3.props.accessibilityLabel);
  assert.ok(text3.includes("1 个任务进行中") && text3.includes("1 个待确认"), `新审批请求后应实时展示 1 进行中 + 1 待确认，实际: ${text3}`);
  checkFlow("ag-child-run");
  // 同一会话重放、并存两项权限仍只计一条，解除一项不足以清除待确认。
  for (const id of ["perm-acp-2","perm-acp-3"]) {
    daemonA.emitEvent({ type: "agent_permission_request",
      payload: {agentId:"ag-child-run",request:permission(id)} });
  }
  assert.match(String(mounted.getNodes().find(n=>n.props.testID==="sidebar-personal-assistant-card")?.props.accessibilityLabel), /1 个待确认/);
  for (const id of ["perm-acp-2","perm-acp-3"]) {
    daemonA.emitEvent({type:"agent_permission_resolved",
      payload:{agentId:"ag-child-run", requestId:id, resolution:{behavior:"deny"}}});
    checkFlow(id==="perm-acp-2" ? "ag-child-run" : undefined);
  }
});

// =========================================================================
// QA T3 & T5 行为回归：Space 键（正常 keydown+keyup+onPress 与宿主吞 keydown 仅剩 keyup 两种场景）防双触发 + T5 面板内可见错误反馈
// =========================================================================
test("QA T3 & T5: Space 在宿主吞掉 keydown 仅剩 keyup 时可展开且防双触发；hermes-acp 无模型时在面板内呈现持久化错误反馈", async (t) => {
  mockPlatformOs = "web";
  const fakeWin = installFakeWebWindow();
  const uiStore = await import("../client/store/ui-store");
  t.after(() => {
    uiStore.resetUiStoreForTest();
    fakeWin.restore();
  });
  uiStore.resetUiStoreForTest();

  const daemonNoModel = createRealSdkDaemonApi({
    serverId: "host-a",
    snapshotEntries: [{ provider: "hermes-acp", enabled: true, status: "ready", models: [] }],
    availableProviders: [{ provider: "hermes-acp", available: true }],
    listModelsImpl: async () => ({ provider: "hermes-acp", models: [] }),
  });
  const pluginApi = createPluginReferenceApi({
    paseo: daemonNoModel.api,
    resolveHost: () => daemonNoModel.api,
    readProject: () => null,
    navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
  });
  (globalThis as Record<string, unknown>)[PASEO_KEY] = pluginApi;
  (globalThis as Record<string, unknown>)[PASEO_BY_HOST_KEY] = { "host-a": daemonNoModel.api };
  (globalThis as Record<string, unknown>)[DATA_KEY] = {
    selfHostId: "host-a",
    hosts: [{ serverId: "host-a" }],
    configuredHosts: [{ serverId: "host-a" }],
    rawWorkspaces: [
      makeRawWorkspace({
        id: "ws-a-chat",
        hostId: "host-a",
        directory: "/isolated/host-a/.paseo-chat",
        projectRootPath: "/isolated/host-a/.paseo-chat",
      }),
    ],
    rawAgents: [],
  };

  const toasts: Array<{ message: string; variant?: string }> = [];
  const mounted = await mountRealSidebar({
    navigation: { openAgent: () => {} },
    toasts,
  });
  t.after(() => mounted.unmount());

  (mounted.getNodes().find(n=>n.props.testID==="sidebar-personal-assistant-manage-toggle")!.props.onPress as ()=>void)();
  // T3-a：模拟 Paseo 0.22.4 宿主 window capture 吞掉 Space keydown，仅 keyup 到达聚焦按钮 -> 必须展开（false -> true）
  const toggle1 = mounted.getNodes().find((n) => n.props.testID === "sidebar-personal-assistant-manage-toggle")!;
  assert.equal(toggle1.props["aria-expanded"], false);
  const fakeBtnEl = { contains: () => true };
  (toggle1.props.onKeyUp as (e: Record<string, unknown>) => void)({
    key: " ",
    code: "Space",
    target: fakeBtnEl,
    currentTarget: fakeBtnEl,
    preventDefault() {},
    stopPropagation() {},
  });
  // 若 RNW 紧随其后合成一次 onPress -> 守卫必须抑制，不得回弹关闭
  const toggleAfterKeyUp = mounted.getNodes().find((n) => n.props.testID === "sidebar-personal-assistant-manage-toggle")!;
  assert.equal(toggleAfterKeyUp.props["aria-expanded"], true, "T3: 宿主吞掉 keydown 仅剩 keyup 时，Space 必须展开管理面板");
  (toggleAfterKeyUp.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
  assert.equal(
    mounted.getNodes().find((n) => n.props.testID === "sidebar-personal-assistant-manage-toggle")!.props["aria-expanded"],
    true,
    "T3: 紧随 keyup 的合成 onPress 必须被防重入守卫抑制，防止双击回弹",
  );

  // T3-b：正常浏览器环境 keydown + keyup + onPress 连续到达 -> 必须只切换一次（true -> false）
  const toggle2 = mounted.getNodes().find((n) => n.props.testID === "sidebar-personal-assistant-manage-toggle")!;
  (toggle2.props.onKeyDown as (e: Record<string, unknown>) => void)({
    key: " ",
    code: "Space",
    preventDefault() {},
    stopPropagation() {},
  });
  const toggleMid = mounted.getNodes().find((n) => n.props.testID === "sidebar-personal-assistant-manage-toggle")!;
  (toggleMid.props.onKeyUp as (e: Record<string, unknown>) => void)({
    key: " ",
    code: "Space",
    target: fakeBtnEl,
    currentTarget: fakeBtnEl,
    preventDefault() {},
    stopPropagation() {},
  });
  (toggleMid.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
  assert.equal(
    mounted.getNodes().find((n) => n.props.testID === "sidebar-personal-assistant-manage-toggle")!.props["aria-expanded"],
    false,
    "T3: 正常 keydown + keyup + onPress 组合必须只触发一次（true -> false），严禁双触发",
  );

  // 重新通过 keyup-only Space 展开并测试 T5 错误可见反馈
  const toggle3 = mounted.getNodes().find((n) => n.props.testID === "sidebar-personal-assistant-manage-toggle")!;
  (toggle3.props.onKeyUp as (e: Record<string, unknown>) => void)({
    key: " ",
    code: "Space",
    target: fakeBtnEl,
    currentTarget: fakeBtnEl,
    preventDefault() {},
    stopPropagation() {},
  });
  const newBtn = mounted.getNodes().find((n) => n.props.testID === "sidebar-assistant-new-session-btn")!;
  await (newBtn.props.onPress as (e: unknown) => Promise<void>)({ stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(daemonNoModel.createdPayloads.length, 0, "T5/S3: 无模型 hermes-acp 不得强行调用 SDK 创建");
  const errorBanner = mounted.getNodes().find((n) => n.props.testID === "sidebar-assistant-action-error");
  assert.ok(errorBanner, "T5: 创建失败时管理面板内必须呈现持久化可见的错误提示横幅（不依赖短时 Toast）");
  assert.equal(errorBanner!.props.role, "alert");
  const dismissErrBtn = mounted.getNodes().find((n) => n.props.testID === "sidebar-assistant-action-error-dismiss")!;
  (dismissErrBtn.props.onPress as (e: unknown) => void)({ stopPropagation() {} });
  assert.equal(
    mounted.getNodes().some((n) => n.props.testID === "sidebar-assistant-action-error"),
    false,
    "T5: 点击关闭按钮应清除面板内联错误提示",
  );
});

const drain = () => new Promise<void>((resolve) => setImmediate(resolve));
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
const newSession = "sidebar-assistant-new-session-btn";
const synthetic = "SYNTHETIC_BLUE_TILE".repeat(16);

async function mountR2(t: import("node:test").TestContext, opts: {
  native?: boolean;
  unresolved?: boolean;
  gate?: ReturnType<typeof deferred>;
  failCreate?: boolean;
  failNavigation?: number;
  nonselectable?: boolean;
  sdkVersion?: "0.18.1" | "0.22.4";
  findWorkspaceImpl?: (id: string) => Record<string, unknown>;
} = {}) {
  mockPlatformOs = opts.native ? "ios" : "web";
  const win = installFakeWebWindow();
  const store = await import("../client/store/ui-store");
  store.resetUiStoreForTest();
  const daemon = createRealSdkDaemonApi({
    serverId: "a",
    sdkVersion: opts.sdkVersion,
    findWorkspaceImpl: opts.findWorkspaceImpl,
    snapshotEntries: [opts.nonselectable ? ProviderSnapshotEntrySchema.parse({
      provider: "hermes-acp", status: "ready",
      models: [{ id: "group", label: "Group", provider: "hermes-acp", isSelectable: false }],
    }) : readyHermes],
    createDelayPromise: async () => {
      if (opts.failCreate) throw new Error(synthetic);
      await opts.gate?.promise;
    },
  });
  const hostGate = deferred();
  let queries = 0;
  daemon.api.hosts.list = async () => {
    queries++;
    await hostGate.promise;
    return directory("a");
  };
  const globals = globalThis as Record<string, unknown>;
  globals[PASEO_KEY] = createPluginReferenceApi({
    paseo: daemon.api, resolveHost: () => daemon.api, readProject: () => null,
    navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
  });
  globals[PASEO_BY_HOST_KEY] = { a: daemon.api };
  const data = {
    hostDirectoryData: opts.unresolved ? undefined : directory("a"),
    configuredHosts: [{ serverId: "a" }, { serverId: "b" }],
    rawWorkspaces: [makeRawWorkspace({ id: "work", hostId: "a" })],
    rawAgents: ["old", "other"].map(id => makeRawAgent({ id, hostId: "a", workspaceId: "work", metadata: {"paseo.taskTrack":"daily"} })),
  };
  globals[DATA_KEY] = data;
  const opened: string[] = [];
  const toasts: Array<{ message: string; variant?: string }> = [];
  const active = { agent: null as { id: string; hostId: string } | null, workspace: null };
  const view = await mountRealSidebar({
    active, toasts,
    navigation: { openAgent(ref) {
      opened.push(ref.key);
      if (opened.length <= (opts.failNavigation ?? 0)) throw new Error(synthetic);
    } },
  });
  t.after(() => {
    view.unmount();
    store.resetUiStoreForTest();
    win.restore();
    mockPlatformOs = "web";
  });
  const node = (id: string) => {
    const n = view.getNodes().find(n => n.props.testID === id);
    assert.ok(n, id);
    return n.props;
  };
  const click = (id: string) => (node(id).onPress as () => void)();
  return { store, daemon, view, node, click, active, hostGate, queries: () => queries, opened, toasts, data };
}

for (const action of ["手选改绑", "卸载"]) {
  test(`R2-S2 主机未知连点后${action}不触发工作区写入`, async t => {
    const h = await mountR2(t, { unresolved: true });
    h.store.setPersonalAssistantBinding("a", { hostId: "a", agentId: "old", workspaceId: "work", boundAt: stamp });
    const btn = h.node(newSession);
    h.click(newSession);
    h.click(newSession);
    if (action === "卸载") h.view.unmount();
    else {
      h.data.hostDirectoryData = directory("a");
      h.view.rerender();
      h.click("assistant-catalog");
      h.click("sidebar-assistant-menu-other");
      h.click("sidebar-assistant-bind-other");
    }
    h.hostGate.release();
    await drain();
    assert.deepEqual([h.queries(), h.daemon.openedDirs.length, h.daemon.createdPayloads.length, h.opened.length], [0, 0, 0, 0]);
    assert.equal(btn.disabled, true);
    assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.agentId, action === "卸载" ? "old" : "other");
  });
}

test("R2-S2 移动端等绑定水合后才可创建，保留原主", async t => {
  const h = await mountR2(t, { native: true });
  const btn = h.node(newSession);
  h.click(newSession);
  await drain();
  assert.equal(h.daemon.openedDirs.length, 0);
  assert.equal(btn.disabled, true);
  h.store.hydratePersonalAssistantBindingsFromDeviceSettings({ bindingByHost: {
    a: { hostId: "a", agentId: "old", workspaceId: "work", boundAt: stamp },
  } });
  assert.equal(h.node(newSession).disabled, false);
  h.click(newSession);
  await drain();
  assert.equal(h.daemon.createdPayloads.length, 1);
  assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.agentId, "old");
});

for (const action of ["未知", "切回", "候选直达", "新导航", "改绑", "原地连点"]) {
  test(`R2-S2 请求中${action}，晚回包遵守最后意图`, async t => {
    const gate = deferred();
    const h = await mountR2(t, { gate });
    const press = h.node(newSession).onPress as () => void;
    press();
    press();
    await drain();
    if (action === "未知" || action === "切回") {
      h.data.hostDirectoryData = action === "未知" ? undefined : directory("b");
      h.view.rerender();
      if (action === "切回") {
        h.data.hostDirectoryData = directory("a");
        h.view.rerender();
      }
    } else if (action === "候选直达" || action === "改绑") {
      if (action === "改绑") { h.click("assistant-catalog"); h.click("sidebar-assistant-menu-other"); }
      h.click(action === "改绑" ? "sidebar-assistant-bind-other" : "sidebar-assistant-session-other");
    } else if (action === "新导航") {
      h.active.agent = { hostId: "a", id: "other" };
      h.view.rerender();
    }
    gate.release();
    await drain();
    assert.equal(h.daemon.createdPayloads.length, 1);
    assert.deepEqual(h.opened, action === "候选直达" ? ["a:other"] : action === "原地连点" ? ["a:ag-a-1"] : []);
    assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.agentId,
      action === "改绑" ? "other" : action === "原地连点" ? "ag-a-1" : undefined);
  });
}

for (const route of ["主卡", "会话行"]) {
  test(`R2-重试 ${route}成功打开同一会话后允许另建`, async t => {
    const h = await mountR2(t, { failNavigation: 1 });
    h.click(newSession);
    await drain();
    h.data.rawAgents = [...h.data.rawAgents, makeRawAgent({
      id: "ag-a-1", hostId: "a", workspaceId: "ws-a-chat",
      metadata: { "paseo.assistantOwner": "personal-assistant", "paseo.assistantRole": "primary" },
    })];
    h.data.rawWorkspaces = [...h.data.rawWorkspaces, makeRawWorkspace({ id: "ws-a-chat", hostId: "a" })];
    h.view.rerender();
    h.click(route === "主卡" ? "sidebar-personal-assistant-main" : "sidebar-assistant-session-ag-a-1");
    h.click(newSession);
    await drain();
    assert.deepEqual(h.opened, ["a:ag-a-1", "a:ag-a-1", "a:ag-a-2"]);
    assert.equal(h.daemon.createdPayloads.length, 2);
  });
}

for (const failCreate of [true, false]) {
  test(`R2-提示 ${failCreate ? "创建" : "导航与重试"}失败仅展示限长安全文案`, async t => {
    const h = await mountR2(t, { failCreate, failNavigation: 2 });
    for (let i = 0; i < 2; i++) {
      h.click(newSession);
      await drain();
      const toast = h.toasts[i]?.message;
      assert.ok(toast);
      const panel = JSON.stringify(h.node("sidebar-assistant-action-error").children);
      assert.ok(panel.includes(toast));
      assert.ok(!panel.includes("SYNTHETIC") && !toast.includes("SYNTHETIC") && toast.length <= 120, "原始异常透出或超长");
      assert.match(toast, failCreate ? /新建.*失败/ : /跳转失败/);
    }
  });
}

test("R2-模型 目录只有不可选分组时拒绝创建", async t => {
  const h = await mountR2(t, { nonselectable: true });
  h.click(newSession);
  await drain();
  assert.equal(h.daemon.createdPayloads.length, 0);
  assert.match(h.toasts[0]?.message ?? "", /模型/);
});

for (const os of ["ios", "android"] as const) {
  test(`R2-持久化 ${os} 同版本暂停，版本或操作更新恢复未确认写入`, async t => {
    mockPlatformOs = os;
    const store = await import("../client/store/ui-store");
    store.resetUiStoreForTest();
    t.after(() => { store.resetUiStoreForTest(); mockPlatformOs = "web"; });
    const writes: string[][] = [];
    let reloads = 0, revision = "v1", success = false;
    const handle = store.bindPersonalAssistantDevicePersistence({ getState: () => ({
      status: "ready", revision, saving: false, saveError: null, values: { bindingByHost: {} },
      save: async doc => {
        writes.push(Object.values(doc.bindingByHost).map(b => b.agentId).sort());
        if (writes.length >= 8) handle.dispose(); // 红测熔断，避免旧逻辑无限执行
        return success;
      },
      reload: async () => { reloads++; },
    }) });
    t.after(() => handle.dispose());
    handle.notifyUpdated();
    const put = (id: string) => store.setPersonalAssistantBinding(id, { hostId: id, agentId: id, boundAt: stamp });
    put("a");
    await drain();
    assert.ok(writes.length > 0 && writes.length <= 2 && reloads === writes.length, JSON.stringify({ writes, reloads }));
    const stopped = writes.length;
    handle.notifyUpdated();
    await drain();
    assert.equal(writes.length, stopped);
    revision = "v2";
    handle.notifyUpdated();
    await drain();
    assert.ok(writes.length > stopped && writes.length <= stopped + 2);
    assert.deepEqual(writes.at(-1), ["a"]);
    success = true;
    put("b");
    await drain();
    assert.deepEqual(writes.at(-1), ["a", "b"]);
  });
}

type Daemon = ReturnType<typeof createRealSdkDaemonApi>;
async function watchPermissions(t: import("node:test").TestContext, daemon: Daemon) {
  const { subscribeHostAgentPendingPermissions } = await import("../client/sidebar/personal-assistant-model");
  const history: Readonly<Record<string, number>>[] = [];
  const stop = subscribeHostAgentPendingPermissions(daemon.api, "a", counts => history.push(counts));
  t.after(stop);
  await drain();
  return { history, stop, counts: () => history.at(-1) ?? {} };
}

for (const event of ["request", "resolved", "upsert", "upsert-resolved", "request-upsert"]) {
  test(`R2-审批 初始及重连快照已发布，ready 前 ${event}`, async t => {
    let daemon: Daemon;
    const initial = event === "resolved" ? [entry("x", "r")] : [];
    daemon = createRealSdkDaemonApi({
      serverId: "a", fetchedAgentsEntries: initial,
      afterSnapshot() {
        for (const action of event.split("-")) {
          if (action === "request") daemon.emitEvent({
            type: "agent_permission_request", payload: { agentId: "x", request: permission("r") },
          });
          if (action === "resolved") daemon.emitEvent({
            type: "agent_permission_resolved",
            payload: { agentId: "x", requestId: "r", resolution: { behavior: "allow" } },
          });
          if (action === "upsert") daemon.emitAgentUpdate({
            kind: "upsert", agent: (event === "request-upsert" ? entry("x") : entry("x", "r")).agent,
          });
        }
      },
    });
    const h = await watchPermissions(t, daemon);
    const expected = event === "request" || event === "upsert" ? { "a:x": 1 } : {};
    assert.deepEqual(daemon.failures, []);
    assert.deepEqual(h.history, [expected]);
    daemon.emitAgentUpdate({ kind: "remove", agentId: "x" });
    assert.deepEqual(h.counts(), {});
    daemon.owned.disconnected();
    daemon.owned.restore();
    await drain();
    assert.equal(daemon.attempts, 2);
    assert.deepEqual(h.counts(), expected);
    assert.deepEqual(daemon.failures, []);
    h.stop();
    await drain();
    assert.deepEqual(daemon.released.sort(), ["events-2", "list-2"]);
  });
}

test("R2-审批 订阅首次拒绝可在连接恢复时重建", async t => {
  let failed = false;
  const daemon = createRealSdkDaemonApi({
    serverId: "a", fetchedAgentsEntries: [entry("old", "r")],
    initialPage() {
      if (!failed) { failed = true; throw new Error("BLUE_TILE"); }
      return page([entry("new", "r")]);
    },
  });
  const h = await watchPermissions(t, daemon);
  assert.equal(daemon.attempts, 1);
  assert.deepEqual(h.counts(), { "a:old": 1 });
  daemon.owned.disconnected();
  daemon.owned.restore();
  await drain();
  assert.equal(daemon.attempts, 2);
  assert.deepEqual(h.counts(), { "a:new": 1 });
  daemon.emitAgentUpdate({ kind: "remove", agentId: "new" });
  assert.deepEqual(h.counts(), {});
});

for (const timing of ["失败前", "失败后"]) {
  test(`R3-审批 列表自动恢复${timing}到达的解除在本次连接生效`, async t => {
    const rejection = new Error("LIST_REJECTED");
    let attempt = 0;
    const daemon = createRealSdkDaemonApi({
      serverId: "a",
      initialPage() {
        if (++attempt === 2) throw rejection;
        return page(attempt === 1 ? [entry("x", "r"), entry("y", "keep")] : [entry("z", "fresh")]);
      },
    });
    const h = await watchPermissions(t, daemon);
    const initial = { "a:x": 1, "a:y": 1 };
    assert.deepEqual(h.history, [initial]);
    const resolve = (requestId: string) => daemon.emitEvent({
      type: "agent_permission_resolved",
      payload: { agentId: "x", requestId, resolution: { behavior: "allow" } },
    });

    daemon.owned.disconnected();
    daemon.owned.restore();
    // 权限通道已恢复，列表请求在下一微任务中拒绝。先验证同一队列中的增删顺序。
    daemon.emitEvent({ type: "agent_permission_request", payload: { agentId: "x", request: permission("temp") } });
    resolve("temp");
    if (timing === "失败前") resolve("r");
    assert.deepEqual(h.history, [initial]);
    await drain();
    assert.deepEqual(daemon.failures, [rejection]);
    if (timing === "失败后") {
      assert.deepEqual(h.history, [initial]);
      resolve("r");
    }
    assert.deepEqual(h.history, [initial, { "a:y": 1 }]);
    resolve("r");
    assert.equal(h.history.length, 2);
    assert.equal(daemon.attempts, 2);
    assert.equal(daemon.fallbackReads, 0);

    // 后续自然重连仍需重建列表，旧权限通道的迟到事件无效。
    daemon.owned.disconnected();
    daemon.owned.restore();
    await drain();
    assert.equal(daemon.attempts, 3);
    daemon.owned.receive(AgentPermissionResolvedMessageSchema.parse({
      type: "agent_permission_resolved",
      payload: { subscriptionId: "events-2", agentId: "z", requestId: "fresh", resolution: { behavior: "allow" } },
    }));
    assert.deepEqual(h.counts(), { "a:z": 1 });
    h.stop();
    daemon.emitAgentUpdate({ kind: "remove", agentId: "z" });
    await drain();
    assert.deepEqual(h.history, [initial, { "a:y": 1 }, { "a:z": 1 }]);
    assert.deepEqual(daemon.released.sort(), ["events-3", "list-3"]);
  });
}

test("R2-审批 离线卸载取消未完成列表，不在重连后补发", async t => {
  const daemon = createRealSdkDaemonApi({ serverId: "a", offline: true });
  const h = await watchPermissions(t, daemon);
  h.stop();
  await drain();
  daemon.owned.restore();
  await drain();
  assert.equal(daemon.attempts, 0);
  assert.equal(daemon.listSignals[0]?.aborted, true);
  assert.equal(daemon.fallbackReads, 0);
});

test("R2-分页 首次及重连按游标统一替换，重叠项不重复，翻页期间保留增量", async t => {
  let cycle = 0;
  let gate = deferred();
  const daemon = createRealSdkDaemonApi({
    serverId: "a",
    initialPage: () => page([entry("x", "r")], "next-" + ++cycle),
    nextPage: async cursor => {
      await gate.promise;
      return page([entry("x", "r"), entry(cursor, "p"), entry("y", "p")]);
    },
  });
  const h = await watchPermissions(t, daemon);
  for (const id of [1, 2]) {
    if (id === 2) {
      gate = deferred();
      daemon.owned.disconnected();
      daemon.owned.restore();
      await drain();
    }
    assert.equal(daemon.cursors.at(-1), "next-" + id);
    daemon.emitAgentUpdate({ kind: "remove", agentId: "y" });
    daemon.emitEvent({ type: "agent_permission_request", payload: { agentId: "x", request: permission("r") } });
    gate.release();
    await drain();
    assert.deepEqual(h.counts(), { "a:x": 1, ["a:next-" + id]: 1 });
  }
  assert.deepEqual(daemon.cursors, ["next-1", "next-2"]);
  assert.deepEqual(daemon.failures, []);
});

test("R2-分页 旧连接后续页迟到不能覆盖新快照", async t => {
  const gate = deferred();
  let first = true;
  const daemon = createRealSdkDaemonApi({
    serverId: "a", initialPage: () => first ? page([], "old") : page([entry("fresh", "p")]),
    nextPage: async () => { await gate.promise; return page([entry("old", "p")]); },
  });
  const h = await watchPermissions(t, daemon);
  first = false;
  daemon.owned.disconnected();
  daemon.owned.restore();
  await drain();
  gate.release();
  await drain();
  assert.deepEqual(daemon.cursors, ["old"]);
  assert.deepEqual(h.counts(), { "a:fresh": 1 });
});

test("R2-重试 宿主其他入口选中同主机同 ID 才消费，异主机同 ID 不消费", async t => {
  const h = await mountR2(t, { failNavigation: 2 });
  h.click(newSession);
  await drain();
  h.active.agent = { hostId: "b", id: "ag-a-1" };
  h.view.rerender();
  h.click(newSession);
  await drain();
  assert.deepEqual(h.opened, ["a:ag-a-1", "a:ag-a-1"]);
  h.active.agent = { hostId: "a", id: "ag-a-1" };
  h.view.rerender();
  h.click(newSession);
  await drain();
  assert.deepEqual(h.opened, ["a:ag-a-1", "a:ag-a-1", "a:ag-a-2"]);
});

test("R2-重试 其他入口失败时仍只重试已建会话，通知和面板无原异常", async t => {
  const h = await mountR2(t, { failNavigation: 2 });
  h.click(newSession);
  await drain();
  h.click("sidebar-assistant-session-other");
  assert.equal(JSON.stringify(h.toasts).includes("SYNTHETIC"), false);
  assert.equal(JSON.stringify(h.node("sidebar-assistant-action-error")).includes("SYNTHETIC"), false);
  h.click(newSession);
  await drain();
  assert.deepEqual(h.opened, ["a:ag-a-1", "a:other", "a:ag-a-1"]);
  assert.equal(h.daemon.createdPayloads.length, 1);
});

test("R2-分页 游标循环时不重复请求或用不完整页覆盖原状态", async t => {
  let first = true;
  const daemon = createRealSdkDaemonApi({
    serverId: "a",
    initialPage: () => first ? page([entry("old", "p")]) : page([entry("partial", "r")], "same"),
    nextPage: async () => page([], "same"),
  });
  const h = await watchPermissions(t, daemon);
  first = false;
  daemon.owned.disconnected();
  daemon.owned.restore();
  await drain();
  assert.deepEqual(daemon.cursors, ["same"]);
  assert.deepEqual(h.counts(), { "a:old": 1 });
});

test("R2-分页 重连列表先于权限通道恢复，不重放旧页期间的请求", async t => {
  const gate = deferred();
  let first = true;
  const daemon = createRealSdkDaemonApi({
    serverId: "a", eventReconnectGate: gate.promise,
    initialPage: () => first ? page([], "old") : page([entry("fresh", "p")]),
    nextPage: async () => { await gate.promise; return page([]); },
  });
  const h = await watchPermissions(t, daemon);
  daemon.emitEvent({ type: "agent_permission_request", payload: { agentId: "old", request: permission("r") } });
  first = false;
  daemon.owned.disconnected();
  daemon.owned.restore();
  await drain();
  gate.release();
  await drain();
  assert.deepEqual(h.counts(), { "a:fresh": 1 });
});

test("V2 两种模式共用助理，日常候选去重且选择与主绑定独立", async t => {
  const h = await mountR2(t);
  const {rawAgents} = h.data;
  rawAgents.push(rawAgents[1]!, makeRawAgent({id:"dev",hostId:"a",workspaceId:"work"}),
    makeRawAgent({id:"remote",hostId:"b",workspaceId:"work",metadata:{"paseo.taskTrack":"daily"}}));
  h.view.rerender();
  for (const mode of ["tasks","repos"] as const) {
    h.store.setSidebarViewMode(mode);
    h.view.rerender();
    const ids = h.view.getNodes().map(n => n.props.testID);
    assert.equal(ids.filter(id => id === "sidebar-personal-assistant-section").length, 1);
    assert.equal(ids.filter(id => id === "sidebar-assistant-session-other").length, 1);
    for (const id of ["sidebar-assistant-manual-candidates","sidebar-legacy-bots-manager",
      "sidebar-assistant-session-dev","sidebar-assistant-session-remote"]) assert.ok(!ids.includes(id));
  }
  h.click("assistant-catalog");
  h.click("sidebar-assistant-menu-other");
  h.click("sidebar-assistant-bind-other");
  h.click("sidebar-assistant-session-old");
  assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.agentId, "other");
  assert.equal(h.opened.at(-1), "a:old");
});

for (const intent of ["weekly_report","quick_ask"]) {
  test(`V2 ${intent} 通过真实 SDK 创建带上下文的 Hermes 分支，不改主、不发送首条消息`, async t => {
    const h = await mountR2(t);
    h.store.setPersonalAssistantBinding("a", { hostId:"a",agentId:"old",workspaceId:"work",boundAt:stamp });
    h.click("sidebar-assistant-more");
    h.click("sidebar-assistant-" + intent);
    await drain();
    assert.equal(h.daemon.createdPayloads.length, 1);
    const req = h.daemon.createdPayloads[0]!;
    assert.equal(req.workspaceId,"work");
    assert.equal(req.initialPrompt, undefined);
    const config = req.config as Record<string,string>;
    assert.match(config.provider!,/^hermes/);
    assert.match(config.systemPrompt!,intent === "weekly_report" ? /周报.*风险/ : /随手问/);
    assert.equal((req.metadata as Record<string,string>)["paseo.dailyCategory"],intent);
    assert.equal((req.metadata as Record<string,string>)["paseo.assistantRole"],"branch");
    assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.agentId, "old");
  });
}

test("V2 助理父行被去重后保留研发子会话、同名远端、空研发容器", async () => {
  const {projectAssistantRows,resolvePersonalAssistantState} = await import("../client/sidebar/personal-assistant-model");
  const {buildUnifiedSidebarModel} = await import("../client/sidebar/sidebar-model");
  const ws = makeRawWorkspace({hostId:"a",id:"work"});
  const root = makeRawAgent({id:"main",hostId:"a",workspaceId:"work",metadata:{"paseo.assistantRole":"primary"}});
  const child = makeRawAgent({id:"child",hostId:"a",workspaceId:"work",parentAgentId:"main",status:"running"});
  const agents = [root,child,{...root,hostId:"b"}];
  const state = resolvePersonalAssistantState({agents,workspaces:[ws],currentHostId:"a",persistedBindingByHost:{}});
  const projection = projectAssistantRows(state,[ws]);
  assert.deepEqual(agents.map(a => a.hostId+":"+a.id).filter(k=>!projection.assistantAgentKeys.has(k)),["a:child","b:main"]);
  const tree = buildUnifiedSidebarModel({workspaces:[ws],multiRepoMap:new Map(),agents,...projection});
  const group = tree.unifiedItems[0];
  assert.ok(group?.kind === "project-group");
  assert.equal(group.entries[0]?.agentForest[0]?.agent.id,"child");
  assert.equal(group.entries[0]?.agentForest[0]?.agent.status,"running");
  for(const git of [true,false]){
    const workspaces = [{...ws,projectKind:git ? "git" as const : "directory" as const}];
    const empty = buildUnifiedSidebarModel({workspaces,multiRepoMap:new Map(),activeWorkspaceKey:"a:work",
      agents:[root],...projectAssistantRows(state,workspaces)});
    assert.equal(empty.unifiedItems.length,git?1:0);
  }
});

test("V2 先继承工作区再去重，缺少 workspaceId 且 cwd 不同的子会话仍可跳转", async () => {
  const {buildUnifiedSidebarModel} = await import("../client/sidebar/sidebar-model");
  const workspace = makeRawWorkspace({hostId:"a",id:"parent"});
  const parent = makeRawAgent({hostId:"a",id:"root",workspaceId:"parent"});
  const child = makeRawAgent({hostId:"a",id:"sub",workspaceId:"",cwd:"/isolated/elsewhere",parentAgentId:"root"});
  const tree = buildUnifiedSidebarModel({agents:[parent,child], workspaces:[workspace],
    multiRepoMap:new Map(),assistantAgentKeys:new Set(["a:root"])});
  const group = tree.unifiedItems[0];
  assert.ok(group?.kind === "project-group");
  assert.deepEqual(group.entries[0]?.agentForest.map(node=>node.agent.ref.key), ["a:sub"]);
});

test("V2 已归档的日常会话和标注研发归属的候选不能混入助理", async () => {
  const {resolvePersonalAssistantState,projectAssistantRows} = await import("../client/sidebar/personal-assistant-model");
  const ws = makeRawWorkspace({hostId:"a",id:"ws"});
  const agents = [
    makeRawAgent({hostId:"a",workspaceId:"ws",id:"gone",metadata:{"paseo.taskTrack":"daily", archived:true}}),
    makeRawAgent({hostId:"a",workspaceId:"ws",id:"issue",metadata:{"paseo.taskTrack":"daily", externalIssueId:"x"}}),
    makeRawAgent({hostId:"a",workspaceId:"ws",id:"normal",metadata:{"paseo.dailyCategory":"quick_ask"}}),
  ];
  const state = resolvePersonalAssistantState({agents,workspaces:[ws],currentHostId:"a",persistedBindingByHost:{}});
  assert.deepEqual(projectAssistantRows(state,[ws]).sessions.map(s=>s.key),["a:normal"]);
  assert.equal(state.primarySession,null);
});

test("R2 仅保留一个明确标注统一助理待办的收件箱入口", async t => {
  const h = await mountR2(t);
  (h.data as Record<string, unknown>).assistantSummary = {
    installState: "ready",
    hostId: "a",
    summary: {
      contractVersion: 1,
      contractMinor: 1,
      pluginId: "paseo-yuguang",
      readOnlyMode: true,
      availability: "ready",
      trustworthyZero: false,
      degradedReasons: [],
      scope: null,
      engineId: "yuguang-core",
      updatedAt: "2026-12-26T00:00:00.000Z",
      duty: { state: "listening", listening: true, lastReceiveAt: "2026-12-26T00:00:00.000Z" },
      counts: { waitingDecision: 1, inProgress: 1, todoTotal: 2, discoveryCount: 0, doneCount: 0 },
      waitingDecision: [],
      inProgress: [],
      discoveries: [],
      sources: [],
      replacesNativeTaskCounts: false,
      replacesApprovalCounts: false,
    },
  };
  h.view.rerender();
  const button = h.view.getNodes().find(n => n.props.testID === "sidebar-assistant-inbox");
  assert.equal(button?.props.accessibilityLabel, "待办 2");
  assert.equal(h.view.getNodes().filter(n => n.props.testID === "sidebar-assistant-inbox").length, 1);
  const card = h.view.getNodes().find(n => n.props.testID === "sidebar-personal-assistant-card");
  assert.ok(card?.props.onLayout);
  (card.props.onLayout as (e: { nativeEvent: { layout: { width: number } } }) => void)({
    nativeEvent: { layout: { width: 340 } },
  });
  h.view.rerender();
  const wideButton = h.view.getNodes().find(n => n.props.testID === "sidebar-assistant-inbox");
  assert.equal(wideButton?.props.accessibilityLabel, "待我处理 2");
  assert.equal(h.view.getNodes().filter(n => n.props.testID === "sidebar-assistant-inbox").length, 1);
});

for (const [label, excludedMeta] of [
  ["工单标记 external.issueId", { "external.issueId": "ISS-101" }],
  ["研发轨道 paseo.taskTrack=rd", { "paseo.taskTrack": "rd" }],
] as const) {
  test(`P1-1 旧绑定所在工作区带${label}且有安全聊天区时：首次仅在安全区建主并可见，二次仅建分支主绑定不变`, async t => {
    const h = await mountR2(t);
    const workWs = { ...makeRawWorkspace({ id: "work", hostId: "a", directory: "/repos/rd-work", projectRootPath: "/repos/rd-work" }), metadata: excludedMeta };
    const chatWs = makeRawWorkspace({ id: "chat-safe", hostId: "a", name: ".paseo-chat", directory: "/home/u/.paseo-chat", projectRootPath: "/home/u/.paseo-chat" });
    h.data.rawWorkspaces = [workWs, chatWs];
    h.data.rawAgents = [
      makeRawAgent({ id: "old", hostId: "a", workspaceId: "work", metadata: { "paseo.assistantOwner": "personal-assistant", "paseo.assistantRole": "primary" } }),
    ];
    h.store.setPersonalAssistantBinding("a", { hostId: "a", agentId: "old", workspaceId: "work", boundAt: stamp });
    h.view.rerender();

    // 第一次点击：旧绑定已失效，不得回写被排除的 work，必须在安全聊天区建 primary
    h.click(newSession);
    await drain();
    assert.equal(h.daemon.createdPayloads.length, 1);
    const firstReq = h.daemon.createdPayloads[0]!;
    assert.equal(firstReq.workspaceId, "chat-safe", "首次新建必须落在安全聊天工作区而非被排除工作区");
    assert.equal((firstReq.metadata as Record<string, string>)["paseo.assistantRole"], "primary");
    const firstId = h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.agentId;
    assert.ok(firstId && firstId !== "old");
    assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.workspaceId, "chat-safe");

    // 模拟真实宿主把新会话写入快照并重算状态：新会话必须可见且主绑定恢复为 bound
    h.data.rawAgents = [
      ...h.data.rawAgents,
      makeRawAgent({ id: firstId, hostId: "a", workspaceId: "chat-safe", metadata: firstReq.metadata as Record<string, unknown> }),
    ];
    h.view.rerender();
    assert.ok(h.view.getNodes().some(n => n.props.testID === `sidebar-assistant-session-${firstId}`), "新建主会话必须在助理列表中可见");

    // 第二次点击：已有合法主绑定，只能建 branch，主绑定不变且 work 零写入
    h.click(newSession);
    await drain();
    assert.equal(h.daemon.createdPayloads.length, 2);
    const secondReq = h.daemon.createdPayloads[1]!;
    assert.equal(secondReq.workspaceId, "chat-safe");
    assert.equal((secondReq.metadata as Record<string, string>)["paseo.assistantRole"], "branch");
    assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.agentId, firstId);
    assert.equal(h.daemon.createdPayloads.filter(p => p.workspaceId === "work").length, 0);
  });
}

for (const [label, openResult] of [
  ["open 返回带 external.issueId 的已有工作区", { id: "work", directory: "/repos/rd-work" }],
  ["open 返回带 paseo.taskTrack=rd 的工作区", { id: "opened-rd", directory: "/home/u/.paseo-chat", metadata: { "paseo.taskTrack": "rd" } }],
  ["open 返回 Bot 托管目录工作区", { id: "opened-bot", directory: "/isolated/paseo-bots/shared/Bots/bot-alpha", projectRootPath: "/isolated/paseo-bots/shared/Bots/bot-alpha" }],
  ["open 返回跨主机工作区", { id: "opened-b", hostId: "b", directory: "/home/u/.paseo-chat" }],
] as const) {
  test(`P1-1 无安全聊天区且 ${label} 时禁止盲创并明确提示`, async t => {
    const h = await mountR2(t);
    const workWs = { ...makeRawWorkspace({ id: "work", hostId: "a", directory: "/repos/rd-work", projectRootPath: "/repos/rd-work" }), metadata: { "external.issueId": "ISS-202" } };
    const unsafeChatWs = { ...makeRawWorkspace({ id: "chat-rd", hostId: "a", name: ".paseo-chat", directory: "/home/u/.paseo-chat", projectRootPath: "/home/u/.paseo-chat" }), metadata: { "externalIssueIdentifier": "ISS-203" } };
    h.data.rawWorkspaces = [workWs, unsafeChatWs];
    h.data.rawAgents = [
      makeRawAgent({ id: "old", hostId: "a", workspaceId: "work", metadata: { "paseo.assistantOwner": "personal-assistant", "paseo.assistantRole": "primary" } }),
    ];
    h.store.setPersonalAssistantBinding("a", { hostId: "a", agentId: "old", workspaceId: "work", boundAt: stamp });
    h.daemon.api.workspaces.open = async (dir: string) => {
      h.daemon.openedDirs.push(dir);
      return openResult as never;
    };
    h.view.rerender();

    h.click(newSession);
    await drain();
    assert.equal(h.daemon.openedDirs.length, 1, "无安全聊天区时仍应走合法 open 流程");
    assert.equal(h.daemon.createdPayloads.length, 0, "open 返回被排除或跨机工作区时严禁盲创");
    assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.agentId, "old", "不得改写旧绑定");
    const errNode = h.view.getNodes().find(n => n.props.testID === "sidebar-assistant-action-error");
    assert.ok(errNode || h.toasts.length > 0, "必须给出明确错误提示");
  });
}

test("P1-1 对照：无聊天区 open 返回安全区成功；普通绑定、无绑定、跨机隔离与异步失效均保持正常", async t => {
  // 1) 无聊天区但 open 返回合法安全区：应成功建主并可见
  {
    const h = await mountR2(t);
    const workWs = { ...makeRawWorkspace({ id: "work", hostId: "a" }), metadata: { "external.issueId": "ISS-301" } };
    const remoteChatWs = makeRawWorkspace({ id: "chat-b", hostId: "b", name: ".paseo-chat", directory: "/home/u/.paseo-chat", projectRootPath: "/home/u/.paseo-chat" });
    h.data.rawWorkspaces = [workWs, remoteChatWs];
    h.data.rawAgents = [makeRawAgent({ id: "old", hostId: "a", workspaceId: "work", metadata: { "paseo.assistantRole": "primary" } })];
    h.store.setPersonalAssistantBinding("a", { hostId: "a", agentId: "old", workspaceId: "work", boundAt: stamp });
    h.daemon.api.workspaces.open = async (dir: string) => {
      h.daemon.openedDirs.push(dir);
      return { id: "opened-safe", hostId: "a", directory: "/home/u/.paseo-chat" } as never;
    };
    h.view.rerender();

    h.click(newSession);
    await drain();
    assert.equal(h.daemon.openedDirs.length, 1, "不得跨主机借用 host b 的聊天区");
    assert.equal(h.daemon.createdPayloads.length, 1);
    assert.equal(h.daemon.createdPayloads[0]!.workspaceId, "opened-safe");
    assert.equal((h.daemon.createdPayloads[0]!.metadata as Record<string, string>)["paseo.assistantRole"], "primary");
  }

  // 2) 普通绑定对照：干净工作区保留主绑定并建分支
  {
    const h = await mountR2(t);
    h.store.setPersonalAssistantBinding("a", { hostId: "a", agentId: "old", workspaceId: "work", boundAt: stamp });
    h.view.rerender();
    h.click(newSession);
    await drain();
    assert.equal(h.daemon.createdPayloads.length, 1);
    assert.equal(h.daemon.createdPayloads[0]!.workspaceId, "work");
    assert.equal((h.daemon.createdPayloads[0]!.metadata as Record<string, string>)["paseo.assistantRole"], "branch");
    assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.agentId, "old");
  }

  // 3) 无绑定对照：存在安全聊天区时直接建主，二次建分支
  {
    const h = await mountR2(t);
    const workWs = { ...makeRawWorkspace({ id: "work", hostId: "a" }), metadata: { "external.issueId": "ISS-302" } };
    const chatWs = makeRawWorkspace({ id: "chat-safe", hostId: "a", name: ".paseo-chat", directory: "/home/u/.paseo-chat", projectRootPath: "/home/u/.paseo-chat" });
    h.data.rawWorkspaces = [workWs, chatWs];
    h.data.rawAgents = [];
    h.view.rerender();
    h.click(newSession);
    await drain();
    assert.equal(h.daemon.createdPayloads.length, 1);
    assert.equal(h.daemon.createdPayloads[0]!.workspaceId, "chat-safe");
    assert.equal((h.daemon.createdPayloads[0]!.metadata as Record<string, string>)["paseo.assistantRole"], "primary");
    const createdId = h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.agentId!;
    h.data.rawAgents = [makeRawAgent({ id: createdId, hostId: "a", workspaceId: "chat-safe", metadata: h.daemon.createdPayloads[0]!.metadata as Record<string, unknown> })];
    h.view.rerender();
    h.click(newSession);
    await drain();
    assert.equal(h.daemon.createdPayloads.length, 2);
    assert.equal((h.daemon.createdPayloads[1]!.metadata as Record<string, string>)["paseo.assistantRole"], "branch");
  }

  // 4) 异步失效对照：open 期间切换主机，晚回包不得创建或改绑定
  {
    const openGate = deferred();
    const h = await mountR2(t);
    const workWs = { ...makeRawWorkspace({ id: "work", hostId: "a" }), metadata: { "paseo.taskTrack": "rd" } };
    h.data.rawWorkspaces = [workWs];
    h.data.rawAgents = [];
    h.daemon.api.workspaces.open = async (dir: string) => {
      h.daemon.openedDirs.push(dir);
      await openGate.promise;
      return { id: "opened-late", hostId: "a", directory: "/home/u/.paseo-chat" } as never;
    };
    h.view.rerender();
    h.click(newSession);
    await drain();
    h.data.hostDirectoryData = directory("b");
    h.view.rerender();
    openGate.release();
    await drain();
    assert.equal(h.daemon.createdPayloads.length, 0);
    assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a, undefined);
  }
});

for (const sdkVersion of ["0.18.1", "0.22.4"] as const) {
  for (const [label, excludedMeta] of [
    ["external.issueId", { "external.issueId": "ISS-401" }],
    ["paseo.taskTrack=rd", { "paseo.taskTrack": "rd" }],
  ] as const) {
    test(`P1-1-LATE-WS [SDK ${sdkVersion}][${label}] 旧主会话先到且工作区缺失时禁落单并提示，回填不自动建，手动重试在安全聊天区建主并二次建分支`, async t => {
      const h = await mountR2(t, {
        sdkVersion,
        findWorkspaceImpl: (id) =>
          id === "work"
            ? { id: "work", workspaceDirectory: "/repos/rd-work", metadata: excludedMeta }
            : { id, workspaceDirectory: `/isolated/a/${id}` },
      });
      const workWs = {
        ...makeRawWorkspace({ id: "work", hostId: "a", directory: "/repos/rd-work", projectRootPath: "/repos/rd-work" }),
        metadata: excludedMeta,
      };
      const chatWs = makeRawWorkspace({
        id: "chat-safe",
        hostId: "a",
        name: ".paseo-chat",
        directory: "/home/u/.paseo-chat",
        projectRootPath: "/home/u/.paseo-chat",
      });
      // 阶段 1：旧主会话与持久化绑定先到，同机工作区列表尚为空
      h.data.rawWorkspaces = [];
      h.data.rawAgents = [
        makeRawAgent({ id: "old", hostId: "a", workspaceId: "work", metadata: {} }),
      ];
      h.store.setPersonalAssistantBinding("a", { hostId: "a", agentId: "old", workspaceId: "work", boundAt: stamp });
      h.view.rerender();

      // 空列表点击：立即提示加载中，禁止 open/create/改绑/导航
      h.click(newSession);
      await drain();
      assert.equal(h.daemon.openedDirs.length, 0, "工作区未到达时不得打开兜底聊天区");
      assert.equal(h.daemon.createdPayloads.length, 0, "工作区未到达时严禁凭旧 workspaceId 盲创");
      assert.equal(h.opened.length, 0, "工作区未到达时不得触发导航");
      assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.agentId, "old");
      assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.workspaceId, "work");
      assert.ok(
        h.toasts.some(item => item.message.includes("工作区正在加载，请稍后重试")),
        "必须明确提示工作区正在加载，请稍后重试",
      );
      assert.ok(
        h.view.getNodes().some(n => n.props.testID === "sidebar-assistant-action-error"),
        "侧栏内应展示清晰错误提示",
      );

      // 阶段 2：完整工作区列表回填（含被排除旧区与安全聊天区），但不点击 -> 严禁后台排队补建
      h.data.rawWorkspaces = [workWs, chatWs];
      h.view.rerender();
      await drain();
      assert.equal(h.daemon.openedDirs.length, 0, "回填后未点击不得自动打开工作区");
      assert.equal(h.daemon.createdPayloads.length, 0, "回填后未点击不得后台补建");
      assert.equal(h.opened.length, 0, "回填后未点击不得自动导航");
      assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.agentId, "old");

      // 阶段 3：用户手动重试点击 -> 首次在合格聊天区建主、改绑、导航并回填可见，旧区零写入
      h.click(newSession);
      await drain();
      assert.equal(h.daemon.createdPayloads.length, 1);
      const firstReq = h.daemon.createdPayloads[0]!;
      assert.equal(firstReq.workspaceId, "chat-safe");
      assert.equal((firstReq.metadata as Record<string, string>)["paseo.assistantRole"], "primary");
      assert.equal(h.daemon.createdPayloads.filter(p => p.workspaceId === "work").length, 0, "旧工作区必须零写入");
      const firstId = h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.agentId;
      assert.ok(firstId && firstId !== "old");
      assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.workspaceId, "chat-safe");
      assert.deepEqual(h.opened, [`a:${firstId}`]);

      h.data.rawAgents = [
        ...h.data.rawAgents,
        makeRawAgent({ id: firstId, hostId: "a", workspaceId: "chat-safe", metadata: firstReq.metadata as Record<string, unknown> }),
      ];
      h.view.rerender();
      assert.ok(
        h.view.getNodes().some(n => n.props.testID === `sidebar-assistant-session-${firstId}`),
        "回填后新建主会话必须在助理列表可见",
      );

      // 阶段 4：再次点击 -> 仅在安全聊天区建分支，主 ID 不变，旧区仍零写入
      h.click(newSession);
      await drain();
      assert.equal(h.daemon.createdPayloads.length, 2);
      const secondReq = h.daemon.createdPayloads[1]!;
      assert.equal(secondReq.workspaceId, "chat-safe");
      assert.equal((secondReq.metadata as Record<string, string>)["paseo.assistantRole"], "branch");
      assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.agentId, firstId);
      assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.workspaceId, "chat-safe");
      assert.equal(h.opened.length, 2);
      assert.equal(h.daemon.createdPayloads.filter(p => p.workspaceId === "work").length, 0, "全程旧工作区必须零写入");
    });
  }
}

test("P1-1-LATE-WS 对照：普通主绑定、异机同 ID、晚到回包与子会话状态计数均保持正常", async t => {
  // 1) 普通主绑定对照（0.18.1 与 0.22.4）：同机干净工作区已确认，无额外等待直接建分支且主 ID 不变
  for (const sdkVersion of ["0.18.1", "0.22.4"] as const) {
    const h = await mountR2(t, { sdkVersion });
    h.store.setPersonalAssistantBinding("a", { hostId: "a", agentId: "old", workspaceId: "work", boundAt: stamp });
    h.view.rerender();
    h.click(newSession);
    await drain();
    assert.equal(h.daemon.createdPayloads.length, 1);
    assert.equal(h.daemon.createdPayloads[0]!.workspaceId, "work");
    assert.equal((h.daemon.createdPayloads[0]!.metadata as Record<string, string>)["paseo.assistantRole"], "branch");
    assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.agentId, "old");
    assert.equal(h.opened.length, 1);
    assert.equal(h.toasts.filter(item => item.message.includes("工作区正在加载")).length, 0);
  }

  // 2) 异机同 ID 对照：仅 host b 存在同名 work，host a 的 work 尚未到达时严禁借用 host b 放行
  {
    const h = await mountR2(t, { sdkVersion: "0.22.4" });
    h.data.rawWorkspaces = [makeRawWorkspace({ id: "work", hostId: "b", directory: "/repos/remote-b", projectRootPath: "/repos/remote-b" })];
    h.data.rawAgents = [makeRawAgent({ id: "old", hostId: "a", workspaceId: "work", metadata: {} })];
    h.store.setPersonalAssistantBinding("a", { hostId: "a", agentId: "old", workspaceId: "work", boundAt: stamp });
    h.view.rerender();

    h.click(newSession);
    await drain();
    assert.equal(h.daemon.openedDirs.length, 0);
    assert.equal(h.daemon.createdPayloads.length, 0);
    assert.equal(h.opened.length, 0);
    assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.agentId, "old");
    assert.ok(h.toasts.some(item => item.message.includes("工作区正在加载，请稍后重试")));
  }

  // 3) 晚到回包对照：创建挂起期间切换主机，晚回包不改绑定不抢导航
  {
    const gate = deferred();
    const h = await mountR2(t, { sdkVersion: "0.22.4", gate });
    h.store.setPersonalAssistantBinding("a", { hostId: "a", agentId: "old", workspaceId: "work", boundAt: stamp });
    h.view.rerender();
    h.click(newSession);
    await drain();
    h.data.hostDirectoryData = directory("b");
    h.view.rerender();
    gate.release();
    await drain();
    assert.equal(h.store.getUiStoreSnapshot().personalAssistantBindingByHost.a?.agentId, "old");
    assert.equal(h.opened.length, 0);
  }

  // 4) 子会话状态计数对照：同机 running + pending confirm 精准统计，异机同名子会话不混入
  {
    const { resolvePersonalAssistantState } = await import("../client/sidebar/personal-assistant-model");
    const wsA = makeRawWorkspace({ id: "work", hostId: "a" });
    const primary = makeRawAgent({ id: "old", hostId: "a", workspaceId: "work", status: "running", metadata: { "paseo.assistantRole": "primary" } });
    const childRunning = makeRawAgent({ id: "sub-run", hostId: "a", workspaceId: "work", parentAgentId: "old", status: "running" });
    const childPending = makeRawAgent({ id: "sub-perm", hostId: "a", workspaceId: "work", parentAgentId: "old", status: "idle", requiresAttention: true, attentionReason: "permission" });
    const crossHostChild = makeRawAgent({ id: "sub-b", hostId: "b", workspaceId: "work", parentAgentId: "old", status: "running" });
    const state = resolvePersonalAssistantState({
      agents: [primary, childRunning, childPending, crossHostChild],
      workspaces: [wsA],
      currentHostId: "a",
      persistedBindingByHost: { a: { hostId: "a", agentId: "old", workspaceId: "work", boundAt: stamp } },
    });
    assert.equal(state.status, "bound");
    assert.equal(state.runningCount, 1);
    assert.equal(state.pendingConfirmCount, 1);
    assert.equal(state.childActivity?.length, 2);
  }
});
