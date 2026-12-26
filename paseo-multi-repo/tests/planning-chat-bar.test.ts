// Batch 2B：PlanningChatBar 轻量交互回归测试（挂载真实组件，覆盖 proposal_ready/provisioning/failed/ready、防连点锁与脱敏错误负例）
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { WorkspacePlanRepoSchema, type MultiRepoMeta, type WorkspacePlanRepo } from "../shared/schema";
import type { PlanningChatFooterItemProps, PlanningComposerPillItemProps } from "../client/wizard/PlanningChatBar";
import { isFailedPlanningWithoutAgent, runRetryPlanningSession } from "../client/wizard/ai-workspace-model";

const rnStubUrl = new URL("./helpers/react-native-stub.ts", import.meta.url).href;
const tempStubDir = fs.mkdtempSync(path.join(os.tmpdir(), "planning-chat-bar-stubs-"));
process.once("exit", () => {
  try {
    fs.rmSync(tempStubDir, { recursive: true, force: true });
  } catch {
    // 忽略退出清理竞态
  }
});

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
}

const HARNESS_KEY = "__PCB_REACT_HARNESS__";
const STATE_KEY = "__PCB_TEST_STATE__";

interface TestState {
  agentWorkspaceId: string;
  workspaceTitle: string;
  meta: MultiRepoMeta | null;
  invalidations: unknown[];
  toasts: Array<{ level: "show" | "error"; msg: string; variant?: string }>;
  rpcs: Record<string, (input: unknown) => Promise<unknown>>;
  abandonModalProps: Array<{ open: boolean; workspaceId: string }>;
  onProgressEvent: ((event: unknown) => void) | null;
}

let currentRuntime: RenderRuntime | null = null;
let scheduleActiveRerender: (() => void) | null = null;

function createRenderRuntime(): RenderRuntime {
  return { slots: [], effects: [], cursor: 0 };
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
};

const reactStubUrl = writeTempStub(
  "react-stub.ts",
  [
    `const h = (globalThis as Record<string, any>)[${JSON.stringify(HARNESS_KEY)}];`,
    "export const Fragment = Symbol.for('react.fragment');",
    "export function createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) {",
    "  const flat = children.length === 0 ? undefined : children.length === 1 ? children[0] : children;",
    "  return { $$typeof: Symbol.for('react.transitional.element'), type, props: { ...(props ?? {}), ...(flat !== undefined ? { children: flat } : {}) } };",
    "}",
    "export const useState = (...args: unknown[]) => h.useState(...args);",
    "export const useRef = (...args: unknown[]) => h.useRef(...args);",
    "export const useMemo = (...args: unknown[]) => h.useMemo(...args);",
    "export const useCallback = (...args: unknown[]) => h.useCallback(...args);",
    "export const useEffect = (...args: unknown[]) => h.useEffect(...args);",
    "export default { Fragment, createElement, useState, useRef, useMemo, useCallback, useEffect };",
  ].join("\n"),
);

const jsxStubUrl = writeTempStub(
  "jsx-stub.ts",
  [
    "export const Fragment = Symbol.for('react.fragment');",
    "export function jsx(type: unknown, props: Record<string, unknown> | null, key?: string) {",
    "  return { $$typeof: Symbol.for('react.transitional.element'), type, key: key ?? null, props: props ?? {} };",
    "}",
    "export const jsxs = jsx;",
    "export const jsxDEV = jsx;",
  ].join("\n"),
);

const rnExtendedStubUrl = writeTempStub(
  "rn-stub.ts",
  [
    `export * from ${JSON.stringify(rnStubUrl)};`,
    "export const Pressable = function Pressable(props: Record<string, unknown>) { return { type: 'Pressable', props }; };",
    "export const Text = function Text(props: Record<string, unknown>) { return { type: 'Text', props }; };",
    "export const View = function View(props: Record<string, unknown>) { return { type: 'View', props }; };",
    "export const StyleSheet = { create: <T,>(styles: T): T => styles };",
  ].join("\n"),
);

const uiStubUrl = writeTempStub(
  "ui-stub.ts",
  [
    "export const Icon = function Icon(props: Record<string, unknown>) { return { type: 'Icon', props }; };",
    "export const ComposerPill = function ComposerPill(props: Record<string, unknown>) { return { type: 'ComposerPill', props }; };",
    "const toastObj = {",
    `  show(msg: string, opts?: { variant?: string }) { (globalThis as Record<string, any>)[${JSON.stringify(STATE_KEY)}]?.toasts.push({ level: 'show', msg, variant: opts?.variant }); },`,
    `  error(msg: string) { (globalThis as Record<string, any>)[${JSON.stringify(STATE_KEY)}]?.toasts.push({ level: 'error', msg }); },`,
    "};",
    "export function useToast() { return toastObj; }",
  ].join("\n"),
);

const tanstackStubUrl = writeTempStub(
  "tanstack-stub.ts",
  [
    `export function useQuery() { return { data: (globalThis as Record<string, any>)[${JSON.stringify(STATE_KEY)}]?.meta ?? null, status: 'success' }; }`,
    `const queryClientObj = { invalidateQueries: async (q: unknown) => { (globalThis as Record<string, any>)[${JSON.stringify(STATE_KEY)}]?.invalidations.push(q); } };`,
    "export function useQueryClient() { return queryClientObj; }",
  ].join("\n"),
);

const pluginClientStubUrl = writeTempStub(
  "plugin-client-stub.ts",
  [
    `export function useAgent(_id: string, sel: (a: { workspaceId: string }) => unknown) { return sel({ workspaceId: (globalThis as Record<string, any>)[${JSON.stringify(STATE_KEY)}]?.agentWorkspaceId ?? '' }); }`,
    `export function useWorkspace() { return { title: (globalThis as Record<string, any>)[${JSON.stringify(STATE_KEY)}]?.workspaceTitle ?? '' }; }`,
    "const rpcCache = new Map<string, (input: unknown) => Promise<unknown>>();",
    "export function useRpc(def: { name?: string }) {",
    "  const name = def?.name ?? '';",
    "  let fn = rpcCache.get(name);",
    "  if (!fn) {",
    "    fn = async (input: unknown) => {",
    `      const handler = (globalThis as Record<string, any>)[${JSON.stringify(STATE_KEY)}]?.rpcs?.[name];`,
    "      if (typeof handler === 'function') return handler(input);",
    "      return {};",
    "    };",
    "    rpcCache.set(name, fn);",
    "  }",
    "  return fn;",
    "}",
    "export function useSubscription(_def: unknown, _input: unknown, onEvent: (e: unknown) => void) {",
    `  const st = (globalThis as Record<string, any>)[${JSON.stringify(STATE_KEY)}];`,
    "  if (st) st.onProgressEvent = onEvent;",
    "}",
  ].join("\n"),
);

const abandonModalStubUrl = writeTempStub(
  "abandon-modal-stub.ts",
  [
    "export function AbandonEmptyWorkspaceModal(props: { open: boolean; workspaceId: string }) {",
    `  (globalThis as Record<string, any>)[${JSON.stringify(STATE_KEY)}]?.abandonModalProps.push({ open: props.open, workspaceId: props.workspaceId });`,
    "  return { type: 'AbandonEmptyWorkspaceModal', props };",
    "}",
  ].join("\n"),
);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react") return { url: reactStubUrl, shortCircuit: true };
    if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") {
      return { url: jsxStubUrl, shortCircuit: true };
    }
    if (specifier === "react-native") return { url: rnExtendedStubUrl, shortCircuit: true };
    if (specifier === "@getpaseo/plugin/client/ui") return { url: uiStubUrl, shortCircuit: true };
    if (specifier === "@getpaseo/plugin/client") return { url: pluginClientStubUrl, shortCircuit: true };
    if (specifier === "@tanstack/react-query") return { url: tanstackStubUrl, shortCircuit: true };
    if (context.parentURL?.includes("/client/wizard/") && specifier === "./AbandonEmptyWorkspaceModal") {
      return { url: abandonModalStubUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

let PlanningChatBar!: (typeof import("../client/wizard/PlanningChatBar"))["PlanningChatBar"];
let PlanningComposerStatusPill!: (typeof import("../client/wizard/PlanningChatBar"))["PlanningComposerStatusPill"];
test.before(async () => {
  ({ PlanningChatBar, PlanningComposerStatusPill } = await import("../client/wizard/PlanningChatBar"));
});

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
    statusSuccess: "#73daca",
    statusDanger: "#f7796d",
    statusWarning: "#db932e",
  },
} as PlanningChatFooterItemProps["theme"];

interface RenderedNode {
  type: unknown;
  props: Record<string, unknown>;
}

const HOST_PRIMITIVES = new Set(["Pressable", "Text", "View", "Icon", "ComposerPill", "AbandonEmptyWorkspaceModal"]);

function collectAllNodes(nodes: RenderedNode[]): RenderedNode[] {
  const out: RenderedNode[] = [];
  const visit = (n: RenderedNode) => {
    out.push(n);
    const children = n.props.expandedChildren;
    if (Array.isArray(children)) {
      for (const child of children) visit(child as RenderedNode);
    }
  };
  for (const n of nodes) visit(n);
  return out;
}

function extractText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (node && typeof node === "object" && "props" in node) {
    const props = (node as { props?: { children?: unknown } }).props;
    return extractText(props?.children);
  }
  return "";
}

function mountComponent<P extends object>(Root: (props: P) => unknown, props: P) {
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

        const expand = (node: unknown, pathKey: string): RenderedNode[] => {
          if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") return [];
          if (Array.isArray(node)) {
            return node.flatMap((c, i) => {
              const k = (c as { key?: string | null } | null)?.key;
              return expand(c, k != null ? `${pathKey}[k:${String(k)}]` : `${pathKey}[${i}]`);
            });
          }
          const el = node as RenderedNode & { key?: string | null };
          if (el.type === Symbol.for("react.fragment")) return expand(el.props?.children, `${pathKey}/F#${el.key ?? ""}`);
          if (typeof el.type === "function") {
            const name = el.type.name || "Anon";
            if (HOST_PRIMITIVES.has(name)) {
              const expandedChildren = expand(el.props?.children, `${pathKey}/${name}#${el.key ?? ""}`);
              return [{ type: name, props: { ...el.props, expandedChildren } }];
            }
            const instKey = `${pathKey}/${name}#${el.key ?? ""}`;
            nextActive.add(instKey);
            let rt = instances.get(instKey);
            if (!rt) {
              rt = createRenderRuntime();
              instances.set(instKey, rt);
            }
            const prev = currentRuntime;
            rt.cursor = 0;
            rt.effects = [];
            currentRuntime = rt;
            let rendered: unknown;
            try {
              rendered = (el.type as (p: Record<string, unknown>) => unknown)(el.props ?? {});
            } finally {
              currentRuntime = prev;
            }
            pendingEffects.push(...rt.effects);
            return expand(rendered, instKey);
          }
          return [];
        };

        tree = expand({ $$typeof: Symbol.for("react.transitional.element"), type: Root, props }, "root");
        for (const [k, rt] of [...instances.entries()]) {
          if (!nextActive.has(k)) {
            for (const s of rt.slots) {
              const eff = s.value as EffectSlot | undefined;
              if (eff && typeof eff.cleanup === "function") eff.cleanup();
            }
            instances.delete(k);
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

  scheduleActiveRerender = renderOnce;
  renderOnce();

  return {
    getNodes: () => collectAllNodes(tree),
    findByTestId: (id: string) => collectAllNodes(tree).find((n) => n.props.testID === id),
    unmount: () => {
      unmounted = true;
      for (const rt of instances.values()) {
        for (const s of rt.slots) {
          const eff = s.value as EffectSlot | undefined;
          if (eff && typeof eff.cleanup === "function") eff.cleanup();
        }
      }
      instances.clear();
      if (scheduleActiveRerender === renderOnce) scheduleActiveRerender = null;
    },
  };
}

function mountBar(props: PlanningChatFooterItemProps) {
  return mountComponent(PlanningChatBar, props);
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

function makePlanRepo(overrides: Partial<WorkspacePlanRepo> = {}): WorkspacePlanRepo {
  return WorkspacePlanRepoSchema.parse({
    key: "r-uranus",
    alias: "uranus",
    serviceName: "uranus",
    sourceKind: "registered",
    projectId: "proj-uranus",
    repoRoot: "/repos/uranus",
    baseBranch: "main",
    branch: "feat/discount",
    branchMode: "branch-off",
    role: "write",
    selected: true,
    ...overrides,
  });
}

function makeMeta(overrides: Partial<MultiRepoMeta> = {}): MultiRepoMeta {
  return {
    version: 1,
    kind: "multi-repo",
    slug: "discount-plan",
    rootDir: "/tmp/ws-discount-plan",
    repos: [],
    reviewedHashes: {},
    serviceAuditLog: [],
    planningOrigin: "ai-session",
    planningPhase: "proposal_ready",
    planningSession: { agentId: "ag-plan-1", status: "active" },
    pendingPlan: {
      planVersion: 1,
      summary: "增加渠道折扣字段",
      repos: [
        makePlanRepo(),
        makePlanRepo({
          key: "r-mcp",
          alias: "insurance-mcp-server",
          serviceName: "insurance-mcp-server",
          repoRoot: "/repos/mcp",
          role: "downstream-verify",
          baseBranch: "release/1.0",
          branchMode: "checkout-branch",
        }),
      ],
      updatedAt: "2026-12-23T08:00:00.000Z",
    },
    ...overrides,
  };
}

function setTestState(meta: MultiRepoMeta | null, rpcs: TestState["rpcs"] = {}): TestState {
  const state: TestState = {
    agentWorkspaceId: "ws-bar-1",
    workspaceTitle: "渠道折扣需求",
    meta,
    invalidations: [],
    toasts: [],
    rpcs: {
      "multi_repo.get_planning_state": async () => ({
        workspaceId: "ws-bar-1",
        planningOrigin: meta?.planningOrigin ?? "ai-session",
        planningPhase: meta?.planningPhase ?? "ready",
        meta,
      }),
      "multi_repo.recommend_external_project": async () => ({
        available: true,
        recommendedProjectAlias: "mcp-rd",
        confidence: "high",
        matchedRepos: ["uranus"],
        availableProjects: [
          { alias: "mcp-rd", name: "MCP 研发" },
          { alias: "crm-rd", name: "国内 CRM" },
        ],
      }),
      ...rpcs,
    },
    abandonModalProps: [],
    onProgressEvent: null,
  };
  (globalThis as Record<string, unknown>)[STATE_KEY] = state;
  return state;
}

test("PlanningChatBar: ready 态与 completed 全量拉仓态均返回 null 零残留", () => {
  setTestState(makeMeta({ planningPhase: "ready" }));
  const readyMounted = mountBar({ agentId: "ag-1", theme: TEST_THEME } as PlanningChatFooterItemProps);
  try {
    assert.equal(readyMounted.getNodes().length, 0);
  } finally {
    readyMounted.unmount();
  }

  setTestState(
    makeMeta({
      planningPhase: "provisioning",
      batchProgress: {
        txnId: "txn-done",
        status: "running",
        total: 2,
        completed: 2,
        steps: [
          { alias: "uranus", status: "done" },
          { alias: "insurance-mcp-server", status: "done" },
        ],
        updatedAt: "2026-12-23T08:05:00.000Z",
      },
    }),
  );
  const doneMounted = mountBar({ agentId: "ag-1", theme: TEST_THEME } as PlanningChatFooterItemProps);
  try {
    assert.equal(doneMounted.getNodes().length, 0);
  } finally {
    doneMounted.unmount();
  }
});

test("PlanningChatBar: proposal_ready 勾选仓库/切换外部项目与开关、多仓防连点调 approveAndCommitPlanRpc 与脱敏报错", async () => {
  const approveCalls: unknown[] = [];
  const unlockCalls: unknown[] = [];
  let releaseApprove!: () => void;
  const approveGate = new Promise<void>((resolve) => {
    releaseApprove = resolve;
  });
  let approveMode: "reject" | "ok" = "reject";
  const meta = makeMeta();

  const st = setTestState(meta, {
    "multi_repo.unlock_planning_session": async (input) => {
      unlockCalls.push(input);
      return { planningPhase: "ready", meta: makeMeta({ planningPhase: "ready" }) };
    },
    "multi_repo.approve_and_commit_plan": async (input) => {
      approveCalls.push(input);
      if (approveMode === "reject") {
        throw new Error("commit fail Bearer secret_token_xyz");
      }
      await approveGate;
      return {
        planningPhase: "provisioning",
        meta: makeMeta({
          planningPhase: "provisioning",
          externalIssueIdentifier: "INS-42",
          batchProgress: {
            txnId: "txn-2",
            status: "running",
            total: 2,
            completed: 0,
            steps: [],
            updatedAt: "2026-12-23T08:02:00.000Z",
          },
        }),
      };
    },
  });

  const mounted = mountBar({ agentId: "ag-1", theme: TEST_THEME } as PlanningChatFooterItemProps);
  try {
    await flushMicrotasks();
    assert.ok(mounted.findByTestId("planning-proposal-card"));

    // 切换仓库勾选再恢复，确保勾选交互不丢失元数据且输出 role=checkbox 与 aria-checked
    const mcpRowBefore = mounted.findByTestId("planning-repo-row-r-mcp")!;
    assert.equal(mcpRowBefore.props.accessibilityRole, "checkbox");
    assert.equal((mcpRowBefore.props.accessibilityState as { checked: boolean }).checked, true);
    assert.equal(mcpRowBefore.props["aria-checked"], true);
    (mcpRowBefore.props.onPress as () => void)();
    const mcpRowAfter = mounted.findByTestId("planning-repo-row-r-mcp")!;
    assert.equal((mcpRowAfter.props.accessibilityState as { checked: boolean }).checked, false);
    assert.equal(mcpRowAfter.props["aria-checked"], false);
    (mcpRowAfter.props.onPress as () => void)();

    // 切换外部项目并测试开关关闭 -> 再开启
    (mounted.findByTestId("planning-external-project-cycle-btn")!.props.onPress as () => void)();
    (mounted.findByTestId("planning-external-issue-toggle-btn")!.props.onPress as () => void)();
    assert.equal((mounted.findByTestId("planning-external-issue-toggle-btn")!.props.accessibilityState as { checked: boolean }).checked, false);
    (mounted.findByTestId("planning-external-issue-toggle-btn")!.props.onPress as () => void)();
    assert.equal((mounted.findByTestId("planning-external-issue-toggle-btn")!.props.accessibilityState as { checked: boolean }).checked, true);

    // 错误负例：报错脱敏提示且按钮恢复可点
    (mounted.findByTestId("planning-approve-commit-btn")!.props.onPress as () => void)();
    await flushMicrotasks();
    assert.equal(approveCalls.length, 1);
    const errToast = st.toasts.find((t) => t.level === "error");
    assert.ok(errToast, "提交失败必须弹出 error toast");
    assert.equal(errToast.msg.includes("secret_token_xyz"), false, "错误 toast 严禁透出明文凭据");
    assert.match(errToast.msg, /\[REDACTED\]/);
    assert.equal(mounted.findByTestId("planning-approve-commit-btn")!.props.disabled, false);

    // 并发防连点锁 + 正常切换至 provisioning 进度条
    approveMode = "ok";
    approveCalls.length = 0;
    const submitBtn = mounted.findByTestId("planning-approve-commit-btn")!;
    (submitBtn.props.onPress as () => void)();
    (submitBtn.props.onPress as () => void)();
    assert.equal(approveCalls.length, 1, "并发连点只允许发送 1 次 approveAndCommitPlanRpc");
    releaseApprove();
    await flushMicrotasks();

    assert.equal(unlockCalls.length, 0);
    const payload = approveCalls[0] as {
      createExternalIssue: boolean;
      externalProjectAlias: string;
      repos: Array<{ key: string; role?: string; baseBranch?: string; branchMode?: string }>;
    };
    assert.equal(payload.createExternalIssue, true);
    assert.equal(payload.externalProjectAlias, "crm-rd");
    assert.equal(payload.repos.length, 2);
    assert.equal(payload.repos[1]?.role, "downstream-verify");
    assert.equal(payload.repos[1]?.baseBranch, "release/1.0");
    assert.equal(payload.repos[1]?.branchMode, "checkout-branch");
    assert.ok(mounted.findByTestId("planning-provisioning-bar"), "确认成功后必须切到 36px 进度条");
  } finally {
    mounted.unmount();
  }
});

test("PlanningChatBar: proposal_ready 取消全部仓库（0 仓）直调 unlockPlanningSessionRpc", async () => {
  const approveCalls: unknown[] = [];
  const unlockCalls: unknown[] = [];
  const st = setTestState(makeMeta(), {
    "multi_repo.approve_and_commit_plan": async (input) => {
      approveCalls.push(input);
      return {};
    },
    "multi_repo.unlock_planning_session": async (input) => {
      unlockCalls.push(input);
      return { planningPhase: "ready", meta: makeMeta({ planningPhase: "ready" }) };
    },
  });

  const mounted = mountBar({ agentId: "ag-1", theme: TEST_THEME } as PlanningChatFooterItemProps);
  try {
    await flushMicrotasks();
    (mounted.findByTestId("planning-repo-row-r-uranus")!.props.onPress as () => void)();
    (mounted.findByTestId("planning-repo-row-r-mcp")!.props.onPress as () => void)();
    const btn = mounted.findByTestId("planning-approve-commit-btn")!;
    assert.equal(extractText(btn.props.children), "确认跳过拉仓并解锁");

    (btn.props.onPress as () => void)();
    await flushMicrotasks();
    assert.deepEqual(unlockCalls, [{ workspaceId: "ws-bar-1" }]);
    assert.equal(approveCalls.length, 0);
    assert.ok(st.toasts.some((t) => t.level === "show" && t.variant === "success"));
  } finally {
    mounted.unmount();
  }
});

test("PlanningChatBar: provisioning 36px 取消直调 cancelBatchAttachRpc（含防连点与脱敏报错）", async () => {
  const cancelCalls: unknown[] = [];
  let releaseCancel!: () => void;
  const cancelGate = new Promise<void>((resolve) => {
    releaseCancel = resolve;
  });
  let mode: "reject" | "ok" = "reject";
  const provMeta = makeMeta({
    planningPhase: "provisioning",
    batchProgress: {
      txnId: "txn-9",
      status: "running",
      total: 3,
      completed: 1,
      currentRepo: "insurance-mcp-server",
      steps: [],
      updatedAt: "2026-12-23T08:03:00.000Z",
    },
  });
  const st = setTestState(provMeta, {
    "multi_repo.cancel_batch_attach": async (input) => {
      cancelCalls.push(input);
      if (mode === "reject") throw new Error("cancel failed token=abc999");
      await cancelGate;
      return {
        planningPhase: "proposal_ready",
        meta: makeMeta({ planningPhase: "proposal_ready" }),
      };
    },
  });

  const mounted = mountBar({ agentId: "ag-1", theme: TEST_THEME } as PlanningChatFooterItemProps);
  try {
    await flushMicrotasks();
    const bar = mounted.findByTestId("planning-provisioning-bar");
    assert.ok(bar);
    const barStyles = bar.props.style as Array<{ height?: number }>;
    assert.equal(barStyles[0]?.height, 36, "拉仓进度条高度必须为 36px");

    // 报错负例：脱敏 toast 且留在进度条
    (mounted.findByTestId("planning-cancel-batch-btn")!.props.onPress as () => void)();
    await flushMicrotasks();
    assert.equal(st.toasts.some((t) => t.level === "error" && !t.msg.includes("abc999")), true);
    assert.ok(mounted.findByTestId("planning-provisioning-bar"));

    // 正常取消 + 防连点锁
    mode = "ok";
    cancelCalls.length = 0;
    const cancelBtn = mounted.findByTestId("planning-cancel-batch-btn")!;
    (cancelBtn.props.onPress as () => void)();
    (cancelBtn.props.onPress as () => void)();
    assert.equal(cancelCalls.length, 1);
    assert.deepEqual(cancelCalls[0], { workspaceId: "ws-bar-1", txnId: "txn-9" });
    releaseCancel();
    await flushMicrotasks();
    assert.ok(mounted.findByTestId("planning-proposal-card"), "取消成功后应回退至确认卡");
  } finally {
    mounted.unmount();
  }
});

test("PlanningChatBar: failed 条支持重试与回退（拉仓失败回确认卡 / 会话失败调 retryPlanningSessionRpc 与打开放弃弹窗）", async () => {
  // 5a) 拉仓失败：重试走 approveAndCommitPlanRpc，回退切回确认卡
  const approveCalls: unknown[] = [];
  const retryCalls: unknown[] = [];
  const batchFailedMeta = makeMeta({
    planningPhase: "failed",
    batchProgress: {
      txnId: "txn-fail",
      status: "failed",
      total: 2,
      completed: 1,
      steps: [],
      error: "fetch timeout Bearer hide_me_777",
      updatedAt: "2026-12-23T08:04:00.000Z",
    },
  });
  setTestState(batchFailedMeta, {
    "multi_repo.approve_and_commit_plan": async (input) => {
      approveCalls.push(input);
      return {
        planningPhase: "provisioning",
        meta: makeMeta({
          planningPhase: "provisioning",
          batchProgress: { txnId: "txn-r2", status: "running", total: 2, completed: 0, steps: [], updatedAt: "2026-12-23T08:05:00.000Z" },
        }),
      };
    },
    "multi_repo.retry_planning_session": async (input) => {
      retryCalls.push(input);
      return { meta: makeMeta({ planningPhase: "planning" }) };
    },
  });
  const m1 = mountBar({ agentId: "ag-1", theme: TEST_THEME } as PlanningChatFooterItemProps);
  try {
    await flushMicrotasks();
    const failedBar = m1.findByTestId("planning-failed-bar")!;
    assert.equal(extractText(failedBar.props.expandedChildren).includes("hide_me_777"), false);
    // 先点回退验证回到确认卡
    (m1.findByTestId("planning-fallback-btn")!.props.onPress as () => void)();
    assert.ok(m1.findByTestId("planning-proposal-card"));
  } finally {
    m1.unmount();
  }

  const m2 = mountBar({ agentId: "ag-1", theme: TEST_THEME } as PlanningChatFooterItemProps);
  try {
    await flushMicrotasks();
    (m2.findByTestId("planning-retry-btn")!.props.onPress as () => void)();
    await flushMicrotasks();
    assert.equal(approveCalls.length, 1);
    assert.equal(retryCalls.length, 0);
  } finally {
    m2.unmount();
  }

  // 5b) 规划会话失败（无 pendingPlan）：重试走 retryPlanningSessionRpc（含错误脱敏），回退打开放弃二次确认弹窗
  const sessionRetryCalls: unknown[] = [];
  let retryFail = true;
  const sessionFailedMeta = makeMeta({
    planningPhase: "failed",
    pendingPlan: undefined,
    planningSession: { status: "failed", error: "agent start failed sk-secret999999" },
  });
  const st3 = setTestState(sessionFailedMeta, {
    "multi_repo.retry_planning_session": async (input) => {
      sessionRetryCalls.push(input);
      if (retryFail) throw new Error("retry boom sk-token888888");
      return { meta: makeMeta({ planningPhase: "planning", pendingPlan: undefined }) };
    },
  });
  const m3 = mountBar({ agentId: "ag-1", theme: TEST_THEME } as PlanningChatFooterItemProps);
  try {
    await flushMicrotasks();
    (m3.findByTestId("planning-retry-btn")!.props.onPress as () => void)();
    await flushMicrotasks();
    assert.deepEqual(sessionRetryCalls, [{ workspaceId: "ws-bar-1", target: "planning" }]);
    assert.equal(st3.toasts.some((t) => t.level === "error" && !t.msg.includes("sk-token888888")), true);

    (m3.findByTestId("planning-fallback-btn")!.props.onPress as () => void)();
    const abandonNode = m3.getNodes().find((n) => n.type === "AbandonEmptyWorkspaceModal");
    assert.equal(abandonNode?.props.open, true, "无提案失败态点回退应打开 AbandonEmptyWorkspaceModal");

    retryFail = false;
    (m3.findByTestId("planning-retry-btn")!.props.onPress as () => void)();
    await flushMicrotasks();
    assert.equal(sessionRetryCalls.length, 2);
    assert.ok(st3.toasts.some((t) => t.level === "show" && t.variant === "success"));
    assert.equal(m3.findByTestId("planning-failed-bar"), undefined, "重试成功后应退出 failed 警示条");
  } finally {
    m3.unmount();
  }
});

test("CR P1-1 & QA P1-1: PlanningComposerStatusPill 必传可执行 onPress 且点击零报错，外部父单开关含 accessibilityLabel", async () => {
  // QA P1-1: 验证 planning-external-issue-toggle-btn 含清晰 accessibilityLabel
  setTestState(makeMeta());
  const barMounted = mountBar({ agentId: "ag-1", theme: TEST_THEME } as PlanningChatFooterItemProps);
  try {
    await flushMicrotasks();
    const toggleBtn = barMounted.findByTestId("planning-external-issue-toggle-btn");
    assert.ok(toggleBtn);
    assert.equal(toggleBtn.props.accessibilityLabel, "同步创建外部父单开关");
  } finally {
    barMounted.unmount();
  }

  // CR P1-1a: 有 openPopover 时，点击胶囊打开 popover，点重试按钮关闭 popover 并调 retryPlanningSessionRpc + 导航
  const retryCalls: unknown[] = [];
  const openedAgents: unknown[] = [];
  let capturedPopover: ((p: { readonly close?: () => void }) => unknown) | null = null;
  let closedCount = 0;
  const failedNoAgentMeta = makeMeta({
    planningPhase: "failed",
    pendingPlan: undefined,
    planningSession: { status: "failed", error: "start failed sk-hidden123456" },
  });
  setTestState(failedNoAgentMeta, {
    "multi_repo.retry_planning_session": async (input) => {
      retryCalls.push(input);
      return {
        workspaceId: "ws-bar-1",
        target: "planning",
        meta: makeMeta({
          planningPhase: "planning",
          pendingPlan: undefined,
          planningSession: { status: "active", agentId: "ag-retry-1" },
        }),
      };
    },
  });
  const pillProps: PlanningComposerPillItemProps = {
    workspaceId: "ws-bar-1",
    agentId: "ag-other",
    host: { id: "srv-1", label: "Local" },
    layout: { compact: false, platform: "web" },
    theme: TEST_THEME,
    openPopover: (Content) => {
      capturedPopover = Content as (p: { readonly close?: () => void }) => unknown;
    },
    navigation: {
      openAgent: (input) => openedAgents.push(input),
      openWorkspace: () => {},
    },
  };
  const pillMounted = mountComponent(PlanningComposerStatusPill, pillProps);
  try {
    const pillNode = pillMounted.getNodes().find((n) => n.type === "ComposerPill");
    assert.ok(pillNode, "failed 规划态应渲染 ComposerPill");
    assert.equal(typeof pillNode.props.onPress, "function", "ComposerPill 必须传可执行 onPress");
    assert.doesNotThrow(() => (pillNode.props.onPress as () => void)());
    assert.ok(capturedPopover, "存在 openPopover 时点击胶囊应弹出状态 popover");

    const popMounted = mountComponent(capturedPopover!, {
      close: () => {
        closedCount += 1;
      },
    });
    try {
      const actionBtn = popMounted.findByTestId("planning-status-pill-action-btn");
      assert.ok(actionBtn);
      assert.equal(actionBtn.props.accessibilityLabel, "重试启动规划会话");
      (actionBtn.props.onPress as () => void)();
      await flushMicrotasks();
      assert.equal(closedCount, 1);
      assert.deepEqual(retryCalls, [{ workspaceId: "ws-bar-1", target: "planning" }]);
      assert.deepEqual(openedAgents, [{ agentId: "ag-retry-1", serverId: "srv-1" }]);
    } finally {
      popMounted.unmount();
    }
  } finally {
    pillMounted.unmount();
  }

  // CR P1-1b: 无 openPopover 时直接触发重试，点击零报错
  retryCalls.length = 0;
  openedAgents.length = 0;
  const fallbackPillMounted = mountComponent(PlanningComposerStatusPill, {
    ...pillProps,
    openPopover: undefined,
  });
  try {
    const pillNode = fallbackPillMounted.getNodes().find((n) => n.type === "ComposerPill");
    assert.ok(pillNode);
    assert.equal(typeof pillNode.props.onPress, "function");
    assert.doesNotThrow(() => (pillNode.props.onPress as () => void)());
    await flushMicrotasks();
    assert.deepEqual(retryCalls, [{ workspaceId: "ws-bar-1", target: "planning" }]);
    assert.deepEqual(openedAgents, [{ agentId: "ag-retry-1", serverId: "srv-1" }]);
  } finally {
    fallbackPillMounted.unmount();
  }
});

test("CR P1-2: 无 agentId 且 status=failed 规划工作区恢复路径（防连点、直调重试导航、失败脱敏与接线守卫）", async () => {
  assert.equal(
    isFailedPlanningWithoutAgent(
      makeMeta({ planningPhase: "failed", planningSession: { status: "failed" } }),
    ),
    true,
  );
  assert.equal(
    isFailedPlanningWithoutAgent(
      makeMeta({ planningPhase: "failed", planningSession: { status: "failed", agentId: "ag-old" } }),
    ),
    false,
  );
  assert.equal(
    isFailedPlanningWithoutAgent(
      makeMeta({ planningPhase: "planning", planningSession: { status: "failed" } }),
    ),
    true,
  );
  assert.equal(
    isFailedPlanningWithoutAgent(makeMeta({ planningPhase: "ready", planningSession: undefined })),
    false,
  );

  // 1) 并发防连点锁 + 成功拿到新 agentId 后导航
  const lock = { current: false };
  let releaseRetry!: () => void;
  const retryGate = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });
  const calls: unknown[] = [];
  let invalidated = 0;
  const navigated: string[] = [];
  const errors: string[] = [];

  const firstPromise = runRetryPlanningSession({
    workspaceId: "ws-fail-1",
    inFlightRef: lock,
    retryRpc: async (params) => {
      calls.push(params);
      await retryGate;
      return {
        meta: makeMeta({
          planningPhase: "planning",
          planningSession: { status: "active", agentId: "ag-new-99" },
        }),
      };
    },
    onInvalidate: () => {
      invalidated += 1;
    },
    onSuccess: (agentId) => navigated.push(agentId),
    onError: (msg) => errors.push(msg),
  });
  const secondRes = await runRetryPlanningSession({
    workspaceId: "ws-fail-1",
    inFlightRef: lock,
    retryRpc: async (params) => {
      calls.push(params);
      return { meta: makeMeta() };
    },
  });
  assert.deepEqual(secondRes, { status: "skipped" });
  releaseRetry();
  const firstRes = await firstPromise;
  assert.equal(firstRes.status, "ok");
  assert.deepEqual(calls, [{ workspaceId: "ws-fail-1", target: "planning" }]);
  assert.equal(invalidated, 1);
  assert.deepEqual(navigated, ["ag-new-99"]);
  assert.deepEqual(errors, []);

  // 2) 服务端未抛错但返回 status=failed 无 agentId -> 脱敏报错不误导航
  const softNavigated: string[] = [];
  const softErrors: string[] = [];
  const softFailRes = await runRetryPlanningSession({
    workspaceId: "ws-fail-1",
    inFlightRef: lock,
    retryRpc: async () => ({
      meta: makeMeta({
        planningPhase: "failed",
        planningSession: { status: "failed", error: "provider boom sk-secret999888" },
      }),
    }),
    onSuccess: (agentId) => softNavigated.push(agentId),
    onError: (msg) => softErrors.push(msg),
  });
  assert.equal(softFailRes.status, "failed");
  assert.deepEqual(softNavigated, []);
  assert.equal(softErrors.length, 1);
  assert.equal(softErrors[0]!.includes("sk-secret999888"), false);
  assert.match(softErrors[0]!, /\[REDACTED\]/);

  // 3) RPC 抛错 -> 脱敏报错
  const thrownErrors: string[] = [];
  const thrownRes = await runRetryPlanningSession({
    workspaceId: "ws-fail-1",
    inFlightRef: lock,
    retryRpc: async () => {
      throw new Error("network error Bearer tok_secret_123");
    },
    onError: (msg) => thrownErrors.push(msg),
  });
  assert.equal(thrownRes.status, "failed");
  assert.equal(thrownErrors.length, 1);
  assert.equal(thrownErrors[0]!.includes("tok_secret_123"), false);
  assert.match(thrownErrors[0]!, /\[REDACTED\]/);

  // 4) Changes 面板 / Sidebar 接线与裸空格清理静态守卫
  const pluginRoot = path.resolve(import.meta.dirname, "..");
  const changesSrc = fs.readFileSync(path.join(pluginRoot, "client/changes/MultiRepoChangesPanel.tsx"), "utf8");
  const sidebarSrc = fs.readFileSync(path.join(pluginRoot, "client/sidebar/MultiRepoSidebar.tsx"), "utf8");
  const pillSrc = fs.readFileSync(path.join(pluginRoot, "client/wizard/PlanningComposerStatusPill.tsx"), "utf8");
  assert.match(changesSrc, /empty-planning-retry-btn/);
  assert.match(changesSrc, /empty-planning-abandon-btn/);
  assert.match(changesSrc, /runRetryPlanningSession/);
  assert.match(changesSrc, /<AbandonEmptyWorkspaceModal\b/);
  assert.match(sidebarSrc, /handleRetryOrOpenFailedPlanningWorkspace/);
  assert.match(sidebarSrc, /handleOpenFailedWorkspaceWithChanges/);
  assert.match(sidebarSrc, /creatingPlanningWorkspaceIds/);
  assert.match(sidebarSrc, /handleCreatingPlanningProgressEvent/);
  const openFailedStart = sidebarSrc.indexOf("const handleOpenFailedWorkspaceWithChanges = useCallback(");
  const hostGuardIdx = sidebarSrc.indexOf("workspace.hostId !== currentHostId", openFailedStart);
  const openWsIdx = sidebarSrc.indexOf("navigation.openWorkspace(workspace.ref);", openFailedStart);
  const openChangesIdx = sidebarSrc.indexOf("onOpenChangesPanel(workspace.id);", openFailedStart);
  assert.ok(
    openFailedStart > 0 &&
      hostGuardIdx > openFailedStart &&
      openWsIdx > hostGuardIdx &&
      openChangesIdx > openWsIdx,
    "失败回退打开必须先校验同主机，再先 openWorkspace 后 onOpenChangesPanel",
  );
  assert.match(sidebarSrc, /isFailedPlanningWithoutAgent/);
  assert.match(sidebarSrc, /runRetryPlanningSession/);
  assert.equal(/\S[ \t]+\{\/\*/.test(sidebarSrc), false, "MultiRepoSidebar.tsx 不得残留 JSX 行尾注释导致的裸空格文本节点");
  assert.match(pillSrc, /onPress=\{handlePress\}/);
});
