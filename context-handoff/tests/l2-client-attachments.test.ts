import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { describe, it } from "node:test";
import { PluginAttachmentItemSchema } from "@getpaseo/plugin";
import {
  buildConstraintAttachmentItem,
  EARLY_CONSTRAINTS_SOURCE_ID,
  getConstraintAttachmentId,
  PROVIDER_SWITCH_LEDGER_KIND,
} from "../shared/constraint-ledger";
import { HANDOFF_NOTICE_KIND } from "../shared/timeline";
import { getConstraintLedgerRpc, searchConstraintAttachmentsRpc } from "../shared/rpc";
import {
  createCardLedgerMonitor,
  createProviderSwitchTransformer,
  extractAgentSnapshot,
  registerComposerLedgerPills,
  registerL2ClientContributions,
  toggleConstraintAttachment,
  toggleProviderSwitchCardAttachment,
} from "../client/early-constraints-controller";
import type {
  AgentDirectoryEntryLike,
  AgentDirectoryUpdateLike,
  AgentSubscriptionOutboundMessageLike,
  ComposerLike,
  PluginButtonRegistrationLike,
  ProviderSwitchCardProps,
  ProviderSwitchTimelineItemLike,
} from "../client/l2-types";
import type { ConstraintLedgerSnapshot } from "../shared/constraint-ledger";

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface VNodeStub {
  type: unknown;
  props: Record<string, unknown>;
}

function collectPressables(node: unknown, out: VNodeStub[] = []): VNodeStub[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectPressables(child, out);
    return out;
  }
  const vnode = node as VNodeStub;
  if (vnode.type === "Pressable") out.push(vnode);
  if (vnode.props?.children !== undefined) {
    collectPressables(vnode.props.children, out);
  }
  return out;
}

function collectText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  const vnode = node as VNodeStub;
  return vnode.props?.children !== undefined ? collectText(vnode.props.children) : "";
}

function mountCardWithStubbedHooks(params: {
  composer: ComposerLike | null;
  onToast?: (msg: string) => void;
}) {
  const require = createRequire(import.meta.url);
  const modInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const originalLoad = modInternals._load;

  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const memos: Array<{ deps: unknown[]; value: unknown }> = [];
  const effects: Array<{ deps: unknown[] | undefined; fn: () => void | (() => void); cleanup?: () => void }> = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;

  const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined) => {
    if (!prev || !next || prev.length !== next.length) return true;
    return prev.some((item, i) => !Object.is(item, next[i]));
  };

  const makeElement = (type: unknown, props: Record<string, unknown>) => ({ type, props });

  modInternals._load = function patched(request: string, parent: unknown, isMain: boolean) {
    if (request === "react") {
      return {
        useState(init: unknown) {
          const i = stateIdx++;
          if (!(i in states)) states[i] = typeof init === "function" ? (init as () => unknown)() : init;
          const setter = (val: unknown) => {
            states[i] = typeof val === "function" ? (val as (prev: unknown) => unknown)(states[i]) : val;
          };
          return [states[i], setter];
        },
        useRef(init: unknown) {
          const i = refIdx++;
          if (!(i in refs)) refs[i] = { current: init };
          return refs[i];
        },
        useMemo(factory: () => unknown, deps: unknown[]) {
          const i = memoIdx++;
          if (!(i in memos) || depsChanged(memos[i]!.deps, deps)) {
            memos[i] = { deps, value: factory() };
          }
          return memos[i]!.value;
        },
        useEffect(fn: () => void | (() => void), deps?: unknown[]) {
          const i = effectIdx++;
          const prev = effects[i];
          if (!prev || depsChanged(prev.deps, deps)) {
            effects[i] = { deps, fn, cleanup: prev?.cleanup };
          }
        },
      };
    }
    if (request === "react/jsx-runtime") {
      return {
        jsx: makeElement,
        jsxs: makeElement,
      };
    }
    if (request === "react-native") {
      return {
        View: "View",
        Text: "Text",
        Pressable: "Pressable",
      };
    }
    if (request === "@getpaseo/plugin/client") {
      return {
        useComposers: () => (params.composer ? [params.composer] : []),
      };
    }
    if (request === "@getpaseo/plugin/client/ui") {
      return {
        Icon: "Icon",
        useToast: () => ({
          show(msg: string) {
            params.onToast?.(msg);
          },
          error(msg: string) {
            params.onToast?.(msg);
          },
        }),
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  let CardComponent!: (props: ProviderSwitchCardProps) => unknown;
  try {
    const resolved = require.resolve("../client/early-constraints.tsx");
    delete require.cache[resolved];
    const mod = require(resolved) as { ProviderSwitchLedgerCard: (props: ProviderSwitchCardProps) => unknown };
    CardComponent = mod.ProviderSwitchLedgerCard;
  } finally {
    modInternals._load = originalLoad;
  }

  let lastProps!: ProviderSwitchCardProps;
  const render = (props: ProviderSwitchCardProps) => {
    lastProps = props;
    stateIdx = 0;
    refIdx = 0;
    memoIdx = 0;
    effectIdx = 0;
    const prevEffectFns = effects.map((e) => e.fn);
    const tree = CardComponent(props);
    for (let i = 0; i < effects.length; i += 1) {
      if (effects[i]!.fn !== prevEffectFns[i]) {
        effects[i]!.cleanup?.();
        const nextCleanup = effects[i]!.fn();
        effects[i]!.cleanup = typeof nextCleanup === "function" ? nextCleanup : undefined;
      }
    }
    return tree;
  };
  const rerender = () => render(lastProps);
  const unmount = () => {
    for (const effect of effects) {
      effect.cleanup?.();
    }
  };
  return { render, rerender, unmount };
}

function loadContributeClientWithStubbedRn(): (client: unknown) => () => void {
  const require = createRequire(import.meta.url);
  const originalLoad = (Module as unknown as { _load: (...args: unknown[]) => unknown })._load;
  (Module as unknown as { _load: (...args: unknown[]) => unknown })._load = function patched(
    ...args: unknown[]
  ) {
    const [request, parent, isMain] = args;
    if (request === "react-native") {
      return {
        View: () => null,
        Text: () => null,
        Pressable: () => null,
        TextInput: () => null,
        ActivityIndicator: () => null,
        Platform: { OS: "web" },
        StyleSheet: { create: (s: unknown) => s },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const mod = require("../index.client.tsx") as { default: (client: unknown) => () => void };
    return mod.default;
  } finally {
    (Module as unknown as { _load: (...args: unknown[]) => unknown })._load = originalLoad;
  }
}

function createMockComposer(initialAttachments: Array<{ sourceId: string; item: ReturnType<typeof buildConstraintAttachmentItem> }> = []) {
  const attachments = [...initialAttachments];
  let focusCalls = 0;
  const composer: ComposerLike = {
    context: "agent",
    prompt: "",
    get attachments() {
      return attachments;
    },
    addAttachment(input) {
      if (!attachments.some((a) => a.sourceId === input.sourceId && a.item.id === input.item.id)) {
        attachments.push({ sourceId: input.sourceId, item: input.item });
      }
    },
    removeAttachment(input) {
      const idx = attachments.findIndex((a) => a.sourceId === input.sourceId && a.item.id === input.itemId);
      if (idx >= 0) attachments.splice(idx, 1);
    },
    async focus() {
      focusCalls += 1;
    },
  };
  return {
    composer,
    getFocusCalls: () => focusCalls,
  };
}

describe("L2 client attachment source, timeline transformer, composer pill & legacy downgrade", () => {
  it("transforms provider_switch only when phase=complete and truncated=true, preserving provider/model context", () => {
    const transformer = createProviderSwitchTransformer();
    assert.equal(transformer.query.itemType, "provider_switch");

    const notTruncated: ProviderSwitchTimelineItemLike = {
      type: "provider_switch",
      fromProvider: "claude",
      toProvider: "codex",
      fromModel: "claude-4",
      toModel: "gpt-6",
      context: {
        includedItems: 10,
        truncated: false,
        charCount: 500,
        budgetChars: 4000,
      },
    };
    assert.equal(transformer.transform({ item: notTruncated, phase: "complete" }), undefined);

    const truncatedStreaming: ProviderSwitchTimelineItemLike = {
      ...notTruncated,
      context: {
        includedItems: 6,
        truncated: true,
        charCount: 3900,
        budgetChars: 4000,
        omittedReasons: ["older_turns"],
      },
    };
    assert.equal(transformer.transform({ item: truncatedStreaming, phase: "streaming" }), undefined);

    const result = transformer.transform({ item: truncatedStreaming, phase: "complete" });
    assert.ok(result);
    assert.equal(result.items.length, 1);
    const card = result.items[0]!;
    assert.equal(card.type, "plugin");
    const data = card.data as Record<string, unknown>;
    assert.equal(data.fromProvider, "claude");
    assert.equal(data.toProvider, "codex");
    assert.equal(data.fromModel, "claude-4");
    assert.equal(data.toModel, "gpt-6");
    assert.deepEqual(data.context, truncatedStreaming.context);
  });

  it("idempotently attaches and removes the same early-constraints sourceId and focuses composer", async () => {
    const { composer, getFocusCalls } = createMockComposer();
    const snapshot = {
      exists: true,
      agentId: "agent-42",
      summary: "## 早期目标与约束账本\n- 初始目标: 修复边界\n- 关键约束:\n  - 不要改协议",
      bytes: 92,
      updatedAt: "2026-12-03T10:00:00.000Z",
    };

    const attached = await toggleConstraintAttachment({
      composer,
      snapshot,
    });
    assert.equal(attached, true);
    assert.equal(composer.attachments.length, 1);
    assert.equal(composer.attachments[0]!.sourceId, EARLY_CONSTRAINTS_SOURCE_ID);
    assert.equal(composer.attachments[0]!.item.id, getConstraintAttachmentId("agent-42"));
    assert.equal(PluginAttachmentItemSchema.safeParse(composer.attachments[0]!.item).success, true);
    assert.equal(getFocusCalls(), 1);

    // Calling toggle again removes the attachment and focuses composer
    const stillAttached = await toggleConstraintAttachment({
      composer,
      snapshot,
    });
    assert.equal(stillAttached, false);
    assert.equal(composer.attachments.length, 0);
    assert.equal(getFocusCalls(), 2);
  });

  it("registers composer pills via real FetchAgentsEntry ({ agent }) list+subscription, refreshes on idle/onPress, and cleans up timers on dispose", async () => {
    assert.equal(extractAgentSnapshot({ agent: { id: "a1", workspaceId: "ws-1", status: "idle" } })?.id, "a1");
    assert.equal(extractAgentSnapshot({ id: "a2", workspaceId: "ws-2" })?.id, "a2");
    assert.equal(extractAgentSnapshot(null), null);

    const pills = new Map<
      string,
      {
        id: string;
        workspaceId: string;
        agentId: string;
        button: { title: string; label?: string; behavior: { kind: string; onPress?: () => Promise<void> | void } };
        removed: boolean;
      }
    >();
    const agentListeners = new Set<(update: AgentDirectoryUpdateLike) => void>();
    const subscriptionObservers = new Set<{
      snapshot?(data: { entries?: readonly AgentDirectoryEntryLike[] }): void;
      update?(message: AgentSubscriptionOutboundMessageLike): void;
    }>();
    let subscriptionReleased = false;
    const { composer, getFocusCalls } = createMockComposer();

    const ledgerMap = new Map([
      [
        "agent-1",
        {
          exists: true,
          agentId: "agent-1",
          summary: "## 早期目标与约束账本\n- 初始目标: 保持兼容",
          bytes: 1843,
          updatedAt: "2026-12-03T10:00:00.000Z",
        },
      ],
      [
        "agent-no-ledger",
        {
          exists: false,
          agentId: "agent-no-ledger",
          summary: "",
          bytes: 0,
          updatedAt: null,
        },
      ],
    ]);

    const rpcCalls: string[] = [];
    const mockClient = {
      addComposerPill(contrib: {
        id: string;
        workspaceId: string;
        agentId: string;
        button: { title: string; label?: string; behavior: { kind: string; onPress?: () => Promise<void> | void } };
      }): PluginButtonRegistrationLike {
        const key = `${contrib.workspaceId}:${contrib.agentId}:${contrib.id}`;
        const entry = { ...contrib, removed: false };
        pills.set(key, entry);
        return {
          update(patch) {
            if (!entry.removed) {
              entry.button = { ...entry.button, ...patch };
            }
          },
          remove() {
            entry.removed = true;
            pills.delete(key);
          },
        };
      },
      composers(selector: { agentId: string }) {
        return selector.agentId === "agent-1" ? [composer] : [];
      },
      async rpc(contract: { name: string }, input: { agentId: string }) {
        if (contract.name === getConstraintLedgerRpc.name) {
          rpcCalls.push(input.agentId);
          return (
            ledgerMap.get(input.agentId) ?? {
              exists: false,
              agentId: input.agentId,
              summary: "",
              bytes: 0,
              updatedAt: null,
            }
          );
        }
        return { items: [] };
      },
      paseo: {
        agents: {
          async list(options?: { subscribe?: Record<string, never> }) {
            assert.deepEqual(options?.subscribe, {});
            return {
              entries: [
                {
                  agent: { id: "agent-1", workspaceId: "ws-1", archivedAt: null, status: "idle" },
                  project: { projectName: "paseo-plugins" },
                },
                {
                  agent: { id: "agent-no-ledger", workspaceId: "ws-1", archivedAt: null, status: "running" },
                  project: { projectName: "paseo-plugins" },
                },
              ],
              subscription: {
                subscribe(observer: {
                  snapshot?(data: { entries?: readonly AgentDirectoryEntryLike[] }): void;
                  update?(message: AgentSubscriptionOutboundMessageLike): void;
                }) {
                  subscriptionObservers.add(observer);
                  return () => subscriptionObservers.delete(observer);
                },
                async release() {
                  subscriptionReleased = true;
                },
              },
            };
          },
          subscribe(handler: (update: AgentDirectoryUpdateLike) => void) {
            agentListeners.add(handler);
            return () => agentListeners.delete(handler);
          },
        },
      },
    };

    const cleanup = registerComposerLedgerPills(mockClient as never);
    // Allow async initial list + rpc hydration to settle
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(pills.size, 1);
    const pill = pills.get("ws-1:agent-1:early-constraints");
    assert.ok(pill);
    assert.ok(pill.button.label?.includes("早期约束"));

    // Update ledger on server before pressing pill -> onPress must fetch latest RPC snapshot
    ledgerMap.set("agent-1", {
      exists: true,
      agentId: "agent-1",
      summary: "## 早期目标与约束账本\n- 初始目标: 保持兼容\n- 关键约束:\n  - 新增最新约束",
      bytes: 2048,
      updatedAt: "2026-12-03T10:05:00.000Z",
    });

    // Click pill -> fetches fresh ledger, attaches latest summary, and focuses
    await pill.button.behavior.onPress?.();
    assert.equal(composer.attachments.length, 1);
    assert.ok(composer.attachments[0]!.item.text.includes("新增最新约束"));
    assert.equal(getFocusCalls(), 1);
    assert.equal(pill.button.label, "已附早期约束");

    // Click pill again -> removes and focuses
    await pill.button.behavior.onPress?.();
    assert.equal(composer.attachments.length, 0);
    assert.equal(getFocusCalls(), 2);
    assert.ok(pill.button.label?.includes("早期约束"));

    // Simulate SessionOutboundMessage on subscription.update:
    // 1) non-agent_update message is safely ignored;
    // 2) agent_update idle upsert for agent-no-ledger triggers debounced (150ms) refresh
    ledgerMap.set("agent-no-ledger", {
      exists: true,
      agentId: "agent-no-ledger",
      summary: "## 早期目标与约束账本\n- 初始目标: 回合结束后补齐",
      bytes: 512,
      updatedAt: "2026-12-03T10:06:00.000Z",
    });
    for (const observer of subscriptionObservers) {
      observer.update?.({ type: "status", payload: { ok: true } });
      observer.update?.({
        type: "agent_update",
        payload: {
          kind: "upsert",
          agent: { id: "agent-no-ledger", workspaceId: "ws-1", archivedAt: null, status: "idle" },
        },
      });
    }
    // Before 150ms debounce elapses, pill for agent-no-ledger should not yet appear
    assert.equal(pills.has("ws-1:agent-no-ledger:early-constraints"), false);
    await new Promise((r) => setTimeout(r, 190));
    assert.equal(pills.has("ws-1:agent-no-ledger:early-constraints"), true);

    // Archive agent-1 -> removes pill registration immediately
    for (const listener of agentListeners) {
      listener({
        kind: "upsert",
        agent: { id: "agent-1", workspaceId: "ws-1", archivedAt: "2026-12-03T10:10:00.000Z", status: "closed" },
      });
    }
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pills.has("ws-1:agent-1:early-constraints"), false);

    // Schedule another debounced update and dispose before it fires -> timer must be cleared
    const callsBeforeDispose = rpcCalls.length;
    for (const listener of agentListeners) {
      listener({
        kind: "upsert",
        agent: { id: "agent-no-ledger", workspaceId: "ws-1", archivedAt: null, status: "idle" },
      });
    }
    cleanup();
    assert.equal(subscriptionReleased, true);
    assert.equal(pills.size, 0);
    await new Promise((r) => setTimeout(r, 190));
    assert.equal(rpcCalls.length, callsBeforeDispose);
  });

  it("degrades safely on Paseo 0.17.5/0.18.x hosts lacking 0.19 attachment/transformer/pill APIs", () => {
    const legacyRegistrations: string[] = [];
    const legacyClient = {
      addSettingsScreen() {
        legacyRegistrations.push("settings");
        return () => {};
      },
      addScreen() {
        legacyRegistrations.push("screen");
        return () => {};
      },
      addTimelineRenderer() {
        legacyRegistrations.push("renderer");
        return () => {};
      },
      addCommandCenterItem() {
        legacyRegistrations.push("command");
        return () => {};
      },
      async rpc() {
        throw new Error("should not call rpc during setup on legacy host");
      },
      paseo: {},
    };

    const contributeClient = loadContributeClientWithStubbedRn();
    const cleanup = contributeClient(legacyClient as never);
    assert.ok(legacyRegistrations.includes("settings"));
    assert.ok(legacyRegistrations.includes("renderer"));
    cleanup();

    // Also test full 0.19 host registers attachment source + transformer + renderer
    const fullCalls: string[] = [];
    const fullClient = {
      ...legacyClient,
      addAttachmentSource(src: { id: string; search: { name: string } }) {
        fullCalls.push(`attachment:${src.id}:${src.search.name}`);
        return () => {};
      },
      addTimelineTransformer(t: { id: string; query: { itemType: string } }) {
        fullCalls.push(`transformer:${t.id}:${t.query.itemType}`);
        return () => {};
      },
      addComposerPill() {
        fullCalls.push("pill");
        return { update() {}, remove() {} };
      },
    };
    const cleanupFull = contributeClient(fullClient as never);
    assert.ok(fullCalls.includes(`attachment:early-constraints:${searchConstraintAttachmentsRpc.name}`));
    assert.ok(
      !fullCalls.includes("transformer:early-constraints-provider-switch:provider_switch"),
      "must not register unsupported provider_switch timeline transformer on Paseo 0.22.x",
    );
    cleanupFull();
  });

  it("P1-2 regression: card retries empty initial ledger until ready and always fetches latest V2 summary on attach", async () => {
    // Part A: mount sees empty ledger -> server subsequently generates ledger -> retry flips card to actionable -> click attaches latest summary
    const { composer, getFocusCalls } = createMockComposer();
    const toasts: string[] = [];
    let currentLedger: ConstraintLedgerSnapshot = {
      exists: false,
      agentId: "agent-card-1",
      summary: "",
      bytes: 0,
      updatedAt: null,
    };
    let rpcCount = 0;
    const cardClient = {
      async rpc(_contract: { name: string }, input: { agentId: string }) {
        rpcCount += 1;
        return { ...currentLedger, agentId: input.agentId };
      },
    };

    const cardHarness = mountCardWithStubbedHooks({
      composer,
      onToast: (msg) => toasts.push(msg),
    });
    const cardProps: ProviderSwitchCardProps = {
      agentId: "agent-card-1",
      client: cardClient as never,
      retryDelaysMs: [15, 30],
      timestamp: new Date("2026-12-03T11:00:00.000Z"),
      host: {} as never,
      theme: {
        colors: {
          statusWarning: "#f59e0b",
          foreground: "#111",
          foregroundMuted: "#666",
          surface1: "#fff",
          accent: "#2563eb",
          border: "#ddd",
        },
      } as never,
      layout: { compact: false } as never,
      item: {
        id: "ps-1",
        type: "plugin",
        kind: "context-handoff-provider-switch-ledger",
        version: 1,
        data: {
          fromProvider: "claude",
          toProvider: "codex",
          context: { includedItems: 4, truncated: true, charCount: 3800, budgetChars: 4000 },
        },
      } as never,
    };

    cardHarness.render(cardProps);
    await new Promise((r) => setTimeout(r, 5));
    let tree = cardHarness.rerender();
    assert.ok(collectText(tree).includes("暂无早期约束账本"));
    assert.equal(collectPressables(tree)[0]?.props.accessibilityLabel, "刷新早期约束");

    // Server finishes writing ledger before retry triggers
    currentLedger = {
      exists: true,
      agentId: "agent-card-1",
      summary: "## 早期目标与约束账本\n- 初始目标: 延迟补齐\n- 关键约束:\n  - 必须保留分页逻辑",
      bytes: 128,
      updatedAt: "2026-12-03T11:00:00.000Z",
    };
    await new Promise((r) => setTimeout(r, 40));
    tree = cardHarness.rerender();
    const attachBtn = collectPressables(tree)[0];
    assert.equal(attachBtn?.props.accessibilityLabel, "附带早期约束");

    (attachBtn?.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(composer.attachments.length, 1);
    assert.ok(composer.attachments[0]!.item.text.includes("必须保留分页逻辑"));
    assert.equal(getFocusCalls(), 1);
    cardHarness.unmount();

    const rpcAfterUnmount = rpcCount;
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(rpcCount, rpcAfterUnmount);

    // Part B: initial read returns V1 -> ledger updates to V2 -> clicking attach fetches and attaches V2 (not V1)
    const { composer: composerV2, getFocusCalls: getFocusV2 } = createMockComposer();
    let versionedLedger: ConstraintLedgerSnapshot = {
      exists: true,
      agentId: "agent-card-v2",
      summary: "## 早期目标与约束账本\n- 初始目标: V1 旧目标",
      bytes: 80,
      updatedAt: "2026-12-03T11:01:00.000Z",
    };
    const v2Client = {
      async rpc() {
        return versionedLedger;
      },
    };
    const cardV2 = mountCardWithStubbedHooks({ composer: composerV2 });
    cardV2.render({
      ...cardProps,
      agentId: "agent-card-v2",
      client: v2Client as never,
    });
    await new Promise((r) => setTimeout(r, 5));
    let treeV2 = cardV2.rerender();
    const attachV2Btn = collectPressables(treeV2)[0];
    assert.equal(attachV2Btn?.props.accessibilityLabel, "附带早期约束");

    versionedLedger = {
      exists: true,
      agentId: "agent-card-v2",
      summary: "## 早期目标与约束账本\n- 初始目标: V2 最新目标",
      bytes: 140,
      updatedAt: "2026-12-03T11:02:00.000Z",
    };
    (attachV2Btn?.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(composerV2.attachments.length, 1);
    assert.ok(composerV2.attachments[0]!.item.text.includes("V2 最新目标"));
    assert.equal(composerV2.attachments[0]!.item.text.includes("V1 旧目标"), false);
    assert.equal(getFocusV2(), 1);
    cardV2.unmount();

    // Part C: helper returns emptyReason=true when latest snapshot became empty before click
    const { composer: emptyComposer } = createMockComposer();
    const emptyResult = await toggleProviderSwitchCardAttachment({
      client: {
        async rpc() {
          return { exists: false, agentId: "agent-gone", summary: "", bytes: 0, updatedAt: null };
        },
      } as never,
      composer: emptyComposer,
      agentId: "agent-gone",
      cachedSnapshot: versionedLedger,
    });
    assert.equal(emptyResult.emptyReason, true);
    assert.equal(emptyResult.attached, false);
    assert.equal(emptyComposer.attachments.length, 0);

    // Also verify monitor stops retry timers on dispose
    let monitorCalls = 0;
    const monitor = createCardLedgerMonitor({
      client: {
        async rpc() {
          monitorCalls += 1;
          return { exists: false, agentId: "agent-m", summary: "", bytes: 0, updatedAt: null };
        },
      } as never,
      agentId: "agent-m",
      retryDelaysMs: [20, 20],
      onSnapshot() {},
    });
    await monitor.start();
    monitor.dispose();
    const callsAtDispose = monitorCalls;
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(monitorCalls, callsAtDispose);
  });

  it("P1-4 regression: ignores out-of-order stale RPC responses and never resurrects removed/archived pills", async () => {
    const pills = new Map<string, { workspaceId: string; agentId: string; label?: string }>();
    const agentListeners = new Set<(update: AgentDirectoryUpdateLike) => void>();
    const snapshotObservers = new Set<{
      snapshot?(data: { entries?: readonly AgentDirectoryEntryLike[] }): void;
      update?(message: AgentSubscriptionOutboundMessageLike): void;
    }>();

    const pendingByAgent = new Map<string, Array<ReturnType<typeof createDeferred<ConstraintLedgerSnapshot>>>>();

    const mockClient = {
      addComposerPill(contrib: {
        id: string;
        workspaceId: string;
        agentId: string;
        button: { title: string; label?: string };
      }): PluginButtonRegistrationLike {
        const key = `${contrib.workspaceId}:${contrib.agentId}:${contrib.id}`;
        const entry = { workspaceId: contrib.workspaceId, agentId: contrib.agentId, label: contrib.button.label };
        pills.set(key, entry);
        return {
          update(patch) {
            if (pills.has(key) && patch.label !== undefined) {
              entry.label = patch.label;
            }
          },
          remove() {
            pills.delete(key);
          },
        };
      },
      composers() {
        return [];
      },
      rpc(_contract: { name: string }, input: { agentId: string }) {
        const d = createDeferred<ConstraintLedgerSnapshot>();
        const list = pendingByAgent.get(input.agentId) ?? [];
        list.push(d);
        pendingByAgent.set(input.agentId, list);
        return d.promise;
      },
      paseo: {
        agents: {
          async list() {
            return {
              entries: [
                { agent: { id: "agent-ooo", workspaceId: "ws-1", archivedAt: null, status: "idle" } },
                { agent: { id: "agent-remove-race", workspaceId: "ws-1", archivedAt: null, status: "idle" } },
                { agent: { id: "agent-archive-race", workspaceId: "ws-1", archivedAt: null, status: "idle" } },
              ],
              subscription: {
                subscribe(observer: {
                  snapshot?(data: { entries?: readonly AgentDirectoryEntryLike[] }): void;
                  update?(message: AgentSubscriptionOutboundMessageLike): void;
                }) {
                  snapshotObservers.add(observer);
                  return () => snapshotObservers.delete(observer);
                },
                async release() {},
              },
            };
          },
          subscribe(handler: (update: AgentDirectoryUpdateLike) => void) {
            agentListeners.add(handler);
            return () => agentListeners.delete(handler);
          },
        },
      },
    };

    const cleanup = registerComposerLedgerPills(mockClient as never);
    await new Promise((r) => setTimeout(r, 10));

    // Trigger a second refresh for agent-ooo via snapshot before RPC #1 settles
    for (const obs of snapshotObservers) {
      obs.snapshot?.({
        entries: [
          { agent: { id: "agent-ooo", workspaceId: "ws-1", archivedAt: null, status: "idle" } },
          { agent: { id: "agent-remove-race", workspaceId: "ws-1", archivedAt: null, status: "idle" } },
          { agent: { id: "agent-archive-race", workspaceId: "ws-1", archivedAt: null, status: "idle" } },
        ],
      });
    }
    await new Promise((r) => setTimeout(r, 10));

    const oooRequests = pendingByAgent.get("agent-ooo")!;
    assert.equal(oooRequests.length, 2);

    // 1) Newer request #2 resolves first with valid snapshot -> pill is shown
    oooRequests[1]!.resolve({
      exists: true,
      agentId: "agent-ooo",
      summary: "## 早期目标与约束账本\n- 初始目标: 有效最新快照",
      bytes: 256,
      updatedAt: "2026-12-03T11:05:00.000Z",
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pills.has("ws-1:agent-ooo:early-constraints"), true);

    // 2) Older request #1 resolves later with empty snapshot -> must be ignored, valid pill stays!
    oooRequests[0]!.resolve({
      exists: false,
      agentId: "agent-ooo",
      summary: "",
      bytes: 0,
      updatedAt: null,
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pills.has("ws-1:agent-ooo:early-constraints"), true);

    // 3) Removal & archive while RPCs are in flight -> resolving stale RPCs must NOT resurrect pills
    for (const listener of agentListeners) {
      listener({ kind: "remove", agentId: "agent-remove-race" });
      listener({
        kind: "upsert",
        agent: {
          id: "agent-archive-race",
          workspaceId: "ws-1",
          archivedAt: "2026-12-03T11:06:00.000Z",
          status: "closed",
        },
      });
    }
    for (const d of pendingByAgent.get("agent-remove-race") ?? []) {
      d.resolve({
        exists: true,
        agentId: "agent-remove-race",
        summary: "## 早期目标与约束账本\n- 初始目标: 已移除不应复活",
        bytes: 120,
        updatedAt: "2026-12-03T11:06:00.000Z",
      });
    }
    for (const d of pendingByAgent.get("agent-archive-race") ?? []) {
      d.resolve({
        exists: true,
        agentId: "agent-archive-race",
        summary: "## 早期目标与约束账本\n- 初始目标: 已归档不应复活",
        bytes: 120,
        updatedAt: "2026-12-03T11:06:00.000Z",
      });
    }
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pills.has("ws-1:agent-remove-race:early-constraints"), false);
    assert.equal(pills.has("ws-1:agent-archive-race:early-constraints"), false);

    cleanup();
  });

  it("P1-4 R2 regression: stale background empty refresh settling after onPress attach does not remove visible pill", async () => {
    const pills = new Map<
      string,
      {
        workspaceId: string;
        agentId: string;
        visible?: boolean;
        label?: string;
        removed: boolean;
        onPress?: () => void | Promise<void>;
      }
    >();
    const snapshotObservers = new Set<{
      snapshot?(data: { entries?: readonly AgentDirectoryEntryLike[] }): void;
      update?(message: AgentSubscriptionOutboundMessageLike): void;
    }>();
    const pendingRpcs: Array<ReturnType<typeof createDeferred<ConstraintLedgerSnapshot>>> = [];
    const { composer, getFocusCalls } = createMockComposer();

    const mockClient = {
      addComposerPill(contrib: {
        id: string;
        workspaceId: string;
        agentId: string;
        button: {
          title: string;
          label?: string;
          visible?: boolean;
          behavior: { kind: "action"; onPress(): void | Promise<void> };
        };
      }): PluginButtonRegistrationLike {
        const key = `${contrib.workspaceId}:${contrib.agentId}:${contrib.id}`;
        const entry = {
          workspaceId: contrib.workspaceId,
          agentId: contrib.agentId,
          visible: contrib.button.visible,
          label: contrib.button.label,
          removed: false,
          onPress: contrib.button.behavior.onPress,
        };
        pills.set(key, entry);
        return {
          update(patch) {
            if (!entry.removed && pills.has(key)) {
              if (patch.label !== undefined) entry.label = patch.label;
              if (patch.visible !== undefined) entry.visible = patch.visible;
            }
          },
          remove() {
            entry.removed = true;
            pills.delete(key);
          },
        };
      },
      composers(selector: { agentId: string }) {
        return selector.agentId === "agent-pill-race" ? [composer] : [];
      },
      rpc() {
        const d = createDeferred<ConstraintLedgerSnapshot>();
        pendingRpcs.push(d);
        return d.promise;
      },
      paseo: {
        agents: {
          async list() {
            return {
              entries: [
                { agent: { id: "agent-pill-race", workspaceId: "ws-1", archivedAt: null, status: "idle" } },
              ],
              subscription: {
                subscribe(observer: {
                  snapshot?(data: { entries?: readonly AgentDirectoryEntryLike[] }): void;
                  update?(message: AgentSubscriptionOutboundMessageLike): void;
                }) {
                  snapshotObservers.add(observer);
                  return () => snapshotObservers.delete(observer);
                },
                async release() {},
              },
            };
          },
          subscribe() {
            return () => {};
          },
        },
      },
    };

    const cleanup = registerComposerLedgerPills(mockClient as never);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pendingRpcs.length, 1);

    // 0) Initial refresh mounts visible pill
    pendingRpcs[0]!.resolve({
      exists: true,
      agentId: "agent-pill-race",
      summary: "## 早期目标与约束账本\n- 初始目标: V1 初始",
      bytes: 100,
      updatedAt: "2026-12-03T12:00:00.000Z",
    });
    await new Promise((r) => setTimeout(r, 10));

    const pillKey = "ws-1:agent-pill-race:early-constraints";
    const pill = pills.get(pillKey);
    assert.ok(pill);
    assert.equal(pill.visible, true);

    // 1) Trigger background refresh (stays in flight)
    for (const obs of snapshotObservers) {
      obs.snapshot?.({
        entries: [{ agent: { id: "agent-pill-race", workspaceId: "ws-1", archivedAt: null, status: "idle" } }],
      });
    }
    assert.equal(pendingRpcs.length, 2);

    // 2) Click onPress while background refresh is still in flight
    const pressPromise = Promise.resolve(pill.onPress?.());
    assert.equal(pendingRpcs.length, 3);

    // 3) Resolve onPress RPC first with valid snapshot -> attaches and keeps pill visible
    pendingRpcs[2]!.resolve({
      exists: true,
      agentId: "agent-pill-race",
      summary: "## 早期目标与约束账本\n- 初始目标: onPress 最新有效约束",
      bytes: 180,
      updatedAt: "2026-12-03T12:01:00.000Z",
    });
    await pressPromise;
    assert.equal(composer.attachments.length, 1);
    assert.ok(composer.attachments[0]!.item.text.includes("onPress 最新有效约束"));
    assert.equal(getFocusCalls(), 1);
    assert.equal(pills.has(pillKey), true);
    assert.equal(pill.removed, false);
    assert.equal(pill.visible, true);

    // 4) Release older background empty snapshot -> must NOT remove visible pill
    pendingRpcs[1]!.resolve({
      exists: false,
      agentId: "agent-pill-race",
      summary: "",
      bytes: 0,
      updatedAt: null,
    });
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(pills.has(pillKey), true);
    assert.equal(pill.removed, false);
    assert.equal(pill.visible, true);
    assert.equal(composer.attachments.length, 1);

    cleanup();
  });

  it("P1-2 R2 regression: unmounting ProviderSwitchLedgerCard cancels in-flight click attach without mutating old composer, focus, or toast", async () => {
    const { composer, getFocusCalls } = createMockComposer();
    const toasts: string[] = [];
    const syncCalls: Array<{ agentId: string; attached: boolean; bytes?: number }> = [];
    const pendingRpcs: Array<ReturnType<typeof createDeferred<ConstraintLedgerSnapshot>>> = [];

    const cardClient = {
      rpc() {
        const d = createDeferred<ConstraintLedgerSnapshot>();
        pendingRpcs.push(d);
        return d.promise;
      },
    };

    const cardHarness = mountCardWithStubbedHooks({
      composer,
      onToast: (msg) => toasts.push(msg),
    });
    const cardProps: ProviderSwitchCardProps = {
      agentId: "agent-card-unmount",
      client: cardClient as never,
      retryDelaysMs: [50],
      onAttachmentSync: (agentId, attached, bytes) => {
        syncCalls.push({ agentId, attached, bytes });
      },
      timestamp: new Date("2026-12-03T12:10:00.000Z"),
      host: {} as never,
      theme: {
        colors: {
          statusWarning: "#f59e0b",
          foreground: "#111",
          foregroundMuted: "#666",
          surface1: "#fff",
          accent: "#2563eb",
          border: "#ddd",
        },
      } as never,
      layout: { compact: false } as never,
      item: {
        id: "ps-unmount",
        type: "plugin",
        kind: "context-handoff-provider-switch-ledger",
        version: 1,
        data: {
          fromProvider: "claude",
          toProvider: "codex",
          context: { includedItems: 3, truncated: true, charCount: 3500, budgetChars: 4000 },
        },
      } as never,
    };

    cardHarness.render(cardProps);
    assert.equal(pendingRpcs.length, 1);

    // Initial mount receives valid V1 snapshot so attach button is rendered
    pendingRpcs[0]!.resolve({
      exists: true,
      agentId: "agent-card-unmount",
      summary: "## 早期目标与约束账本\n- 初始目标: V1 挂载前准备",
      bytes: 96,
      updatedAt: "2026-12-03T12:10:00.000Z",
    });
    await new Promise((r) => setTimeout(r, 10));

    const tree = cardHarness.rerender();
    const attachBtn = collectPressables(tree)[0];
    assert.equal(attachBtn?.props.accessibilityLabel, "附带早期约束");

    const syncCountBeforeClick = syncCalls.length;
    const toastCountBeforeClick = toasts.length;

    // Click attach button -> starts in-flight fetchLatestConstraintLedger RPC (#2)
    (attachBtn?.props.onPress as () => void)();
    assert.equal(pendingRpcs.length, 2);

    // Unmount card before RPC #2 returns
    cardHarness.unmount();

    // Release valid RPC response after unmount
    pendingRpcs[1]!.resolve({
      exists: true,
      agentId: "agent-card-unmount",
      summary: "## 早期目标与约束账本\n- 初始目标: 卸载后绝不应写入旧 Composer",
      bytes: 168,
      updatedAt: "2026-12-03T12:11:00.000Z",
    });
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(composer.attachments.length, 0);
    assert.equal(JSON.stringify(composer.attachments).includes("卸载后绝不应写入旧 Composer"), false);
    assert.equal(getFocusCalls(), 0);
    assert.equal(toasts.length, toastCountBeforeClick);
    assert.equal(syncCalls.length, syncCountBeforeClick);
  });

  it("Paseo 0.22.x regression: skips unsupported provider_switch timeline transformer registration with zero warning while keeping core and other L2 registrations", async () => {
    const warnings: unknown[][] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };

    try {
      const registeredSettings: string[] = [];
      const registeredScreens: string[] = [];
      const registeredCommands: string[] = [];
      const registeredRenderers: Array<{ kind: string; Component: (props: unknown) => unknown }> = [];
      const registeredAttachmentSources: string[] = [];
      const registeredPills: string[] = [];
      const registeredTransformers: string[] = [];
      const cleanedUp: string[] = [];

      const paseo022Host = {
        addSettingsScreen(spec: { id: string }) {
          registeredSettings.push(spec.id);
          return () => cleanedUp.push(`settings:${spec.id}`);
        },
        addScreen(spec: { id: string }) {
          registeredScreens.push(spec.id);
          return () => cleanedUp.push(`screen:${spec.id}`);
        },
        addTimelineRenderer(spec: { kind: string; Component: (props: unknown) => unknown }) {
          registeredRenderers.push(spec);
          return () => cleanedUp.push(`renderer:${spec.kind}`);
        },
        addCommandCenterItem(spec: { id: string }) {
          registeredCommands.push(spec.id);
          return () => cleanedUp.push(`command:${spec.id}`);
        },
        addAttachmentSource(src: { id: string }) {
          registeredAttachmentSources.push(src.id);
          return () => cleanedUp.push(`attachment:${src.id}`);
        },
        addTimelineTransformer(t: { id: string; query: { itemType: string } }) {
          registeredTransformers.push(`${t.id}:${t.query.itemType}`);
          if (t.query.itemType === "provider_switch") {
            console.warn(
              `[Plugins] Skipping timeline transformer ${t.id}: unsupported item type "${t.query.itemType}"`,
            );
            return () => {};
          }
          return () => cleanedUp.push(`transformer:${t.id}`);
        },
        addComposerPill(spec: { id: string }) {
          registeredPills.push(spec.id);
          return {
            update() {},
            remove() {
              cleanedUp.push(`pill:${spec.id}`);
            },
          };
        },
        composers() {
          return [createMockComposer().composer];
        },
        async rpc() {
          return {
            exists: true,
            agentId: "a-019",
            summary: "## 早期目标与约束账本\n- 原始目标: 兼容 Paseo 0.22.1",
            bytes: 64,
            updatedAt: "2026-12-03T12:00:00.000Z",
          };
        },
        paseo: {
          agents: {
            async list() {
              return {
                entries: [
                  {
                    agent: {
                      id: "a-019",
                      workspaceId: "ws-019",
                      archivedAt: null,
                    },
                  },
                ],
              };
            },
            subscribe() {
              return () => cleanedUp.push("agents:unsub");
            },
          },
        },
      };

      // 1) 直接调用 registerL2ClientContributions：绝不向宿主提交 provider_switch 转换器，正常注册其余 L2 入口且无告警
      const l2Cleanup = registerL2ClientContributions(paseo022Host as never, (() => null) as never);
      assert.ok(registeredAttachmentSources.includes(EARLY_CONSTRAINTS_SOURCE_ID));
      assert.ok(registeredRenderers.some((r) => r.kind === PROVIDER_SWITCH_LEDGER_KIND));
      assert.equal(
        registeredTransformers.some((t) => t.endsWith(":provider_switch")),
        false,
        "registerL2ClientContributions must not register provider_switch transformer",
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(registeredPills.includes("early-constraints"));
      l2Cleanup();
      assert.ok(cleanedUp.includes(`attachment:${EARLY_CONSTRAINTS_SOURCE_ID}`));
      assert.ok(cleanedUp.includes(`renderer:${PROVIDER_SWITCH_LEDGER_KIND}`));
      assert.ok(cleanedUp.includes("pill:early-constraints"));
      assert.ok(cleanedUp.includes("agents:unsub"));

      // 清空中间记录后再验证完整客户端入口 contribute(client)
      registeredSettings.length = 0;
      registeredScreens.length = 0;
      registeredCommands.length = 0;
      registeredRenderers.length = 0;
      registeredAttachmentSources.length = 0;
      registeredPills.length = 0;
      registeredTransformers.length = 0;
      cleanedUp.length = 0;

      const contributeClient = loadContributeClientWithStubbedRn();
      const cleanupAll = contributeClient(paseo022Host as never);
      await new Promise((r) => setTimeout(r, 20));

      assert.deepEqual(registeredSettings, ["context-handoff"]);
      assert.ok(registeredScreens.includes("context-handoff-open"));
      assert.ok(registeredScreens.includes("context-handoff-manual"));
      assert.ok(registeredCommands.includes("context-handoff-settings"));
      assert.ok(registeredCommands.includes("context-handoff-manual"));
      assert.ok(registeredRenderers.some((r) => r.kind === HANDOFF_NOTICE_KIND));
      assert.ok(registeredRenderers.some((r) => r.kind === PROVIDER_SWITCH_LEDGER_KIND));
      assert.ok(registeredAttachmentSources.includes(EARLY_CONSTRAINTS_SOURCE_ID));
      assert.ok(registeredPills.includes("early-constraints"));
      assert.equal(
        registeredTransformers.some((t) => t.endsWith(":provider_switch")),
        false,
        "contribute(client) must not register unsupported provider_switch transformer",
      );
      assert.equal(
        warnings.some((args) => String(args[0]).includes("provider_switch")),
        false,
        "expected zero provider_switch warning logs on Paseo 0.22.x",
      );

      cleanupAll();
      assert.ok(cleanedUp.includes("settings:context-handoff"));
      assert.ok(cleanedUp.includes(`renderer:${HANDOFF_NOTICE_KIND}`));
      assert.ok(cleanedUp.includes(`renderer:${PROVIDER_SWITCH_LEDGER_KIND}`));
      assert.ok(cleanedUp.includes(`attachment:${EARLY_CONSTRAINTS_SOURCE_ID}`));
      assert.ok(cleanedUp.includes("pill:early-constraints"));
    } finally {
      console.warn = origWarn;
    }
  });
});
