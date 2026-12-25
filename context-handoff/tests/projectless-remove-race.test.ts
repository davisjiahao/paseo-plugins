import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  ArchiveScheduler,
  MidTurnHandoffTracker,
  handleAgentArchiveAfter,
  handleAgentTurnAfter,
  handleAgentUpdateForMidTurn,
  startMidTurnProtection,
  type AgentSnapshotLike,
  type HandoffEngineDeps,
  type HandoffLoggerLike,
  type PaseoAgentUpdateLike,
  type PaseoServerLike,
  type TurnAfterEvent,
} from "../server/handoff-engine";
import { ConstraintLedgerStore } from "../server/constraint-ledger";
import type { TimelineEntryLike } from "../server/extractor";
import {
  ModelRouter,
  defaultCreateSwitchClient,
  type InPlaceSwitchAgentProviderParams,
  type LocalSwitchClientLike,
} from "../server/model-router";
import { HandoffStateStore } from "../server/state";
import { BETTER } from "../server/switch-guards";
import { contextHandoffSettingsSchema, type ContextHandoffSettings } from "../shared/settings";
import { IN_PLACE_HANDOFF_NOTICE_KIND, inPlaceHandoffNoticeDataSchema } from "../shared/timeline";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function createBarrier() {
  let enteredResolve!: () => void;
  let releaseResolve!: () => void;
  const entered = new Promise<void>((resolve) => {
    enteredResolve = resolve;
  });
  const releasePromise = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
  return {
    entered,
    enter: () => enteredResolve(),
    wait: () => releasePromise,
    release: () => releaseResolve(),
  };
}

function makeLoggerCapture(): {
  logs: { debug: string[]; info: string[]; warn: string[]; error: string[] };
  logger: HandoffLoggerLike;
} {
  const logs = { debug: [] as string[], info: [] as string[], warn: [] as string[], error: [] as string[] };
  return {
    logs,
    logger: {
      debug: (...args: unknown[]) => logs.debug.push(args.map(String).join(" ")),
      info: (...args: unknown[]) => logs.info.push(args.map(String).join(" ")),
      warn: (...args: unknown[]) => logs.warn.push(args.map(String).join(" ")),
      error: (...args: unknown[]) => logs.error.push(args.map(String).join(" ")),
    },
  };
}

interface HarnessOptions {
  agentId?: string;
  parentId?: string | null;
  title?: string;
  workspaceId?: string | null;
  provider?: string;
  model?: string | null;
  usedTokens?: number;
  subHandoffTokens?: number;
  subHandoffStrategy?: ContextHandoffSettings["subHandoffStrategy"];
  mainHandoffStrategy?: ContextHandoffSettings["mainHandoffStrategy"];
  compatEmptyHostSnapshot?: boolean;
  includeAuthoritativeClient?: boolean;
  labels?: Record<string, string>;
}

async function createRaceHarness(options: HarnessOptions = {}) {
  const dir = await makeTempDir("ch-projless-remove-race-");
  const agentId = options.agentId ?? "sub-led-1";
  const parentId = options.parentId === undefined ? "parent-root-1" : options.parentId;
  const workspaceId = options.workspaceId === undefined ? null : options.workspaceId;
  const provider = options.provider ?? "antigravity";
  const model = options.model === undefined ? "gemini-4-neon" : options.model;
  const usedTokens = options.usedTokens ?? 282_806;
  const compatEmpty = options.compatEmptyHostSnapshot ?? true;
  const includeAuthoritativeClient = options.includeAuthoritativeClient ?? true;

  let nowMs = 1_800_000_000_000;
  const now = () => new Date(nowMs);
  const timers = new Map<() => void, number>();
  const { logs, logger } = makeLoggerCapture();

  const scheduler = new ArchiveScheduler({
    now,
    logger,
    setTimeoutFn: (fn, delay) => {
      timers.set(fn, delay);
      return fn;
    },
    clearTimeoutFn: (handle) => {
      timers.delete(handle as () => void);
    },
  });

  const store = new HandoffStateStore(dir);
  const ledgerStore = new ConstraintLedgerStore(dir);
  const tracker = new MidTurnHandoffTracker();

  const settings = contextHandoffSettingsSchema.parse({
    enabled: true,
    subHandoffTokens: options.subHandoffTokens ?? 230_000,
    subCompactTokens: 280_000,
    mainHandoffTokens: 250_000,
    mainCompactTokens: 300_000,
    subHandoffStrategy: options.subHandoffStrategy ?? "auto",
    mainHandoffStrategy: options.mainHandoffStrategy ?? "auto",
    mainHandoffTriggerMode: "auto",
    silentMainHandoff: false,
    archiveOldSubagentOnHandoff: false,
    archiveOldMainOnHandoff: false,
  });

  const snap: AgentSnapshotLike = {
    id: agentId,
    provider,
    model,
    cwd: path.join(dir, "work"),
    workspaceId,
    title: options.title ?? "[led] 排查无项目工作区子会话交接",
    currentModeId: "full-access",
    thinkingOptionId: "xhigh",
    effectiveThinkingOptionId: "xhigh",
    persistence: { sessionId: "session-old-1" },
    status: "idle",
    activeTurn: null,
    archivedAt: null,
    parentAgentId: parentId,
    lastUsage: {
      contextWindowUsedTokens: usedTokens,
      contextWindowMaxTokens: 1_000_000,
    },
    labels: {
      ...(parentId ? { "paseo.parent-agent-id": parentId } : {}),
      ...(options.labels ?? {}),
    },
  };

  const parentSnap: AgentSnapshotLike | null = parentId
    ? {
        id: parentId,
        provider: "antigravity",
        model: "gemini-4-neon",
        cwd: path.join(dir, "work"),
        workspaceId,
        title: "父会话",
        currentModeId: "full-access",
        thinkingOptionId: "xhigh",
        effectiveThinkingOptionId: "xhigh",
        status: "idle",
        activeTurn: null,
        archivedAt: null,
        parentAgentId: null,
        lastUsage: { contextWindowUsedTokens: 50_000 },
        labels: { "paseo.session-role": "main" },
      }
    : null;

  const secretBody = "用户秘密正文 SECRET_USER_PAYLOAD Bearer sk-proj-9999999999abcdef123456";
  const entries: TimelineEntryLike[] = [
    {
      seqStart: 1,
      seqEnd: 1,
      turnId: "t-1",
      timestamp: now().toISOString(),
      item: { type: "user_message", text: secretBody, messageId: "u-1" },
    },
    {
      seqStart: 2,
      seqEnd: 2,
      turnId: "t-1",
      timestamp: now().toISOString(),
      item: {
        type: "assistant_message",
        text: "已完成第一阶段定位，下一步继续修复并补充验证用例。",
      },
    },
  ];

  const listeners = new Set<(update: PaseoAgentUpdateLike) => void>();
  const createdAgents: unknown[] = [];
  const sentMessages: Array<{ id: string; text: string; messageId?: string; activeTurnBehavior?: string }> = [];
  const switches: Array<{ agentId: string; params: InPlaceSwitchAgentProviderParams }> = [];
  const notices: Array<ReturnType<typeof inPlaceHandoffNoticeDataSchema.parse>> = [];
  const fetchCalls: string[] = [];
  const commands: Array<{ name: string; kind: string }> = [{ name: "compact", kind: "command" }];

  const hooks = {
    onRefresh: undefined as ((id: string) => Promise<void> | void) | undefined,
    onFetchAgent: undefined as ((id: string) => Promise<AgentSnapshotLike | null | undefined>) | undefined,
    onTimelineRefetch: undefined as ((callIndex: number) => Promise<void> | void) | undefined,
    onQueueList: undefined as ((callIndex: number) => Promise<void> | void) | undefined,
    onListAgentQueue: undefined as ((callIndex: number) => Promise<void> | void) | undefined,
    onFinalQueueBeforeRpc: undefined as (() => Promise<void> | void) | undefined,
    queueState: { held: false, items: [] as Array<{ id: string; held?: boolean }> },
    hostHasQueueApi: false,
    failSwitch: false,
  };
  let timelineRefetchCount = 0;
  let queueListCount = 0;
  let listAgentQueueCount = 0;

  const paseo: PaseoServerLike = {
    providers: {
      async listAvailable() {
        return {
          providers: ["antigravity", BETTER, "codex", "codex-alt", "legacy"].map((p) => ({
            provider: p,
            available: true,
          })),
        };
      },
      async listModes() {
        return { modes: [{ id: "full-access" }, { id: "default" }, { id: "read-only" }] };
      },
      async listModels() {
        return {
          models: [
            {
              id: model ?? "gemini-4-neon",
              isSelectable: true,
              thinkingOptions: [{ id: "xhigh" }, { id: "high" }, { id: "medium" }],
            },
          ],
        };
      },
    },
    agents: {
      subscribe(handler) {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
      async list() {
        return { entries: [], subscription: { release: async () => undefined } };
      },
      ref(id: string) {
        const isTarget = id === agentId;
        const isParent = Boolean(parentId && id === parentId);
        const hostVisible = (target: AgentSnapshotLike | null) => (compatEmpty ? null : target);
        return {
          get archivedAt() {
            const visible = isTarget ? hostVisible(snap) : isParent ? hostVisible(parentSnap) : null;
            return visible?.archivedAt ?? null;
          },
          get activeTurn() {
            const visible = isTarget ? hostVisible(snap) : isParent ? hostVisible(parentSnap) : null;
            return visible?.activeTurn ?? null;
          },
          get lastUsage() {
            const visible = isTarget ? hostVisible(snap) : isParent ? hostVisible(parentSnap) : null;
            return visible?.lastUsage ?? null;
          },
          current() {
            const visible = isTarget ? hostVisible(snap) : isParent ? hostVisible(parentSnap) : null;
            return visible ? { ...visible } : null;
          },
          async refresh() {
            if (hooks.onRefresh) await hooks.onRefresh(id);
            const visible = isTarget ? hostVisible(snap) : isParent ? hostVisible(parentSnap) : null;
            return visible ? { agent: { ...visible } } : null;
          },
          ...(hooks.hostHasQueueApi
            ? {
                queue: {
                  list: async () => {
                    queueListCount += 1;
                    if (hooks.onQueueList) await hooks.onQueueList(queueListCount);
                    return { held: hooks.queueState.held, items: [...hooks.queueState.items] };
                  },
                },
              }
            : {}),
          async commands() {
            return { commands: [...commands], error: null };
          },
          timeline: {
            async refetch() {
              timelineRefetchCount += 1;
              const currentCall = timelineRefetchCount;
              const staleSnapshot = [...entries];
              if (hooks.onTimelineRefetch) await hooks.onTimelineRefetch(currentCall);
              return {
                epoch: "ep-1",
                entries: staleSnapshot,
                hasOlder: false,
                staleCursor: false,
                reset: false,
                activeSegmentStartSeq: 0,
              };
            },
            async append(row) {
              if (row.kind === IN_PLACE_HANDOFF_NOTICE_KIND) {
                notices.push(inPlaceHandoffNoticeDataSchema.parse(row.data));
              }
              return { id: row.id };
            },
          },
          async send(text, sendOpts) {
            sentMessages.push({
              id,
              text,
              messageId: sendOpts?.messageId,
              activeTurnBehavior: sendOpts?.activeTurnBehavior,
            });
            return undefined;
          },
          async archive() {
            if (isTarget) snap.archivedAt = now().toISOString();
          },
        };
      },
      async create(createOpts) {
        createdAgents.push(createOpts);
        return { id: `sibling-${createdAgents.length}` };
      },
    },
    workspaces: {
      ref() {
        return {
          agents: {
            async create(createOpts) {
              createdAgents.push(createOpts);
              return { id: `ws-sibling-${createdAgents.length}` };
            },
          },
        };
      },
    },
  };

  const localClient: LocalSwitchClientLike = {
    async connect() {},
    async fetchAgent(id: string) {
      fetchCalls.push(id);
      if (hooks.onFetchAgent) {
        const custom = await hooks.onFetchAgent(id);
        if (custom !== undefined) {
          return custom ? { agent: { ...custom } } : null;
        }
      }
      if (id === agentId) return { agent: { ...snap } };
      if (parentSnap && id === parentSnap.id) return { agent: { ...parentSnap } };
      return null;
    },
    async listAgentQueue() {
      listAgentQueueCount += 1;
      if (hooks.onListAgentQueue) await hooks.onListAgentQueue(listAgentQueueCount);
      return { held: hooks.queueState.held, items: [...hooks.queueState.items] };
    },
    async switchAgentProvider(id, params, beforeSend?: () => Promise<void>) {
      if (hooks.failSwitch) throw new Error("switch failed");
      if (hooks.onFinalQueueBeforeRpc) await hooks.onFinalQueueBeforeRpc();
      if (hooks.queueState.held || hooks.queueState.items.length > 0) {
        throw new Error("队列暂停或有未处理消息，禁止插队切换");
      }
      if (beforeSend) await beforeSend();
      switches.push({ agentId: id, params });
      return {
        deliveryStatus: "queued",
        agent: { id, provider: params.provider, model: params.model },
      };
    },
    async close() {},
  };

  const router = new ModelRouter({
    store,
    getSettings: () => settings,
    getCachedSettings: () => settings,
    hasInPlaceJob: (id) => scheduler.hasInPlace(id),
    isArchived: (id) => ledgerStore.isArchived(id),
    now,
    logger,
    paseoHome: dir,
    env: {},
    thresholdEnvFile: null,
    createSwitchClient: () => localClient,
  });

  const deps: HandoffEngineDeps = {
    store,
    ledgerStore,
    scheduler,
    midTurnTracker: tracker,
    now,
    logger,
    env: {},
    thresholdEnvFile: null,
    getSettings: () => settings,
    inPlaceCompactPollIntervalMs: 10,
    inPlaceCompactTimeoutMs: 50,
    ...(includeAuthoritativeClient
      ? {
          fetchSwitchAgent: (id) => router.fetchSwitchAgent(id),
          switchQueueEmpty: (id) => router.switchQueueEmpty(id),
          executeInPlaceSwitch: (...args) => router.executeInPlaceHandoffSwitch(...args),
          hasActiveModelRouteSwitch: (id) => router.hasPendingSwitch(id),
          hasPendingModelRoute: (id) => router.hasPendingRoute(id),
        }
      : {}),
  };

  const stopProtection = startMidTurnProtection(deps, paseo);

  const emitUpdate = (update: PaseoAgentUpdateLike) => {
    for (const listener of [...listeners]) {
      listener(update);
    }
  };

  const makeEvent = (turnId = "t-1", outcome: TurnAfterEvent["outcome"] = { kind: "completed" }): TurnAfterEvent => ({
    agent: {
      id: agentId,
      workspaceId,
      parentAgentId: parentId,
      provider: snap.provider,
      cwd: snap.cwd,
      title: snap.title,
      background: false,
      metadata: {},
      labels: snap.labels,
    },
    turnId,
    outcome,
  });

  const flushMicrotasks = async (rounds = 8) => {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  };

  const drainTimers = async (maxSteps = 5) => {
    let steps = 0;
    while (timers.size > 0 && steps < maxSteps) {
      const [fn, delay] = [...timers][0]!;
      timers.delete(fn);
      nowMs += delay;
      await fn();
      steps += 1;
    }
    return steps;
  };

  const simulateSwitchCompletion = (turnId = "t-resume-1") => {
    const sw = switches[0];
    assert.ok(sw, "expected switchAgentProvider to have been called");
    entries.push({
      seqStart: entries.length + 1,
      seqEnd: entries.length + 1,
      timestamp: now().toISOString(),
      item: {
        type: "provider_switch" as unknown as "user_message",
        fromProvider: snap.provider,
        toProvider: sw.params.provider,
        fromSessionId: "session-old-1",
        toSessionId: "session-new-2",
      } as unknown as TimelineEntryLike["item"],
    });
    snap.provider = sw.params.provider;
    snap.model = sw.params.model ?? snap.model;
    snap.currentModeId = sw.params.modeId ?? snap.currentModeId;
    snap.thinkingOptionId = sw.params.thinkingOptionId ?? snap.thinkingOptionId;
    snap.effectiveThinkingOptionId = sw.params.thinkingOptionId ?? snap.effectiveThinkingOptionId;
    snap.persistence = { sessionId: "session-new-2" };
    snap.lastUsage = { contextWindowUsedTokens: 18_000, contextWindowMaxTokens: 1_000_000 };
    entries.push({
      seqStart: entries.length + 1,
      seqEnd: entries.length + 1,
      turnId,
      timestamp: now().toISOString(),
      item: {
        type: "user_message",
        text: sw.params.text,
        messageId: "host-msg-1",
        clientMessageId: sw.params.messageId,
      } as TimelineEntryLike["item"],
    });
    entries.push({
      seqStart: entries.length + 1,
      seqEnd: entries.length + 1,
      turnId,
      timestamp: now().toISOString(),
      item: {
        type: "assistant_message",
        text: "已接手当前同一子会话上下文，继续执行后续步骤。",
      },
    });
  };

  const cleanup = () => {
    stopProtection();
    scheduler.dispose();
    router.dispose();
  };

  return {
    dir,
    agentId,
    parentId,
    snap,
    parentSnap,
    entries,
    store,
    ledgerStore,
    scheduler,
    tracker,
    router,
    deps,
    paseo,
    hooks,
    advanceClock: (ms: number) => {
      nowMs += ms;
    },
    logs,
    timers,
    createdAgents,
    sentMessages,
    switches,
    notices,
    fetchCalls,
    commands,
    secretBody,
    emitUpdate,
    makeEvent,
    flushMicrotasks,
    drainTimers,
    simulateSwitchCompletion,
    cleanup,
  };
}

describe("Projectless compat remove race protection & authoritative verification", () => {
  for (const timing of ["before_after", "during_get_state", "during_refresh"] as const) {
    for (const workspaceId of [null, "ws-projectless-nonnull"] as const) {
      it(`projectless [led] subagent (workspaceId=${String(workspaceId)}) survives compat remove (${timing}) and executes single in-place switch + resume without sibling`, async () => {
        const h = await createRaceHarness({
          agentId: `sub-led-${timing}-${workspaceId ?? "null"}`,
          title: "[led] 无项目工作区主控型子会话",
          workspaceId,
          usedTokens: 282_806,
          subHandoffTokens: 230_000,
          subHandoffStrategy: "auto",
          compatEmptyHostSnapshot: true,
        });
        try {
          const fetchBarrier = createBarrier();
          let firstVerifyGated = false;
          h.hooks.onFetchAgent = async (id) => {
            if (id === h.agentId && !firstVerifyGated) {
              firstVerifyGated = true;
              fetchBarrier.enter();
              await fetchBarrier.wait();
            }
            return undefined;
          };

          if (timing === "before_after") {
            // 兼容 remove 在 turn.after 进入前到达，且权威核验仍在途
            h.emitUpdate({ kind: "remove", agentId: h.agentId });
            await h.flushMicrotasks();
            const turnPromise = handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
            await h.flushMicrotasks();
            fetchBarrier.release();
            await turnPromise;
          } else if (timing === "during_get_state") {
            const stateBarrier = createBarrier();
            const origGetAgentState = h.store.getAgentState.bind(h.store);
            let intercepted = false;
            h.store.getAgentState = async (id) => {
              const res = await origGetAgentState(id);
              if (id === h.agentId && !intercepted) {
                intercepted = true;
                h.emitUpdate({ kind: "remove", agentId: h.agentId });
                stateBarrier.enter();
                await stateBarrier.wait();
              }
              return res;
            };
            const turnPromise = handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
            await stateBarrier.entered;
            await h.flushMicrotasks();
            stateBarrier.release();
            await h.flushMicrotasks();
            fetchBarrier.release();
            await turnPromise;
          } else {
            const refreshBarrier = createBarrier();
            let intercepted = false;
            h.hooks.onRefresh = async (id) => {
              if (id === h.agentId && !intercepted) {
                intercepted = true;
                h.emitUpdate({ kind: "remove", agentId: h.agentId });
                refreshBarrier.enter();
                await refreshBarrier.wait();
              }
            };
            const turnPromise = handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
            await refreshBarrier.entered;
            // 先让 refresh 返回 null，再放行 remove 核验，验证不会在 4710 静默退出
            refreshBarrier.release();
            await h.flushMicrotasks();
            fetchBarrier.release();
            await turnPromise;
          }

          assert.equal(firstVerifyGated, true, "compat remove must trigger authoritative fetchAgent verification");

          // 触发排队好的原地切换执行
          await h.drainTimers(2);

          assert.equal(h.createdAgents.length, 0, "must NOT create any sibling successor agent");
          assert.equal(h.switches.length, 1, "must execute exactly one in-place provider switch");
          assert.equal(h.switches[0]!.agentId, h.agentId, "must switch the exact same agentId");
          assert.equal(h.switches[0]!.params.provider, BETTER);
          assert.equal(h.switches[0]!.params.activeTurnBehavior, "queue");
          assert.match(h.switches[0]!.params.text, /当前会话/);
          assert.equal(h.snap.parentAgentId, h.parentId, "must preserve parent chain on same agent");

          // 模拟切换后首轮完成，期间再次触发兼容 remove 也不应破坏 reviewSwitch 收敛
          h.simulateSwitchCompletion("t-resume-1");
          h.emitUpdate({ kind: "remove", agentId: h.agentId });
          await h.flushMicrotasks();
          await handleAgentTurnAfter(h.deps, h.makeEvent("t-resume-1"), h.paseo);
          const finalState = await h.store.getAgentState(h.agentId);
          assert.equal(finalState.pendingInPlaceSwitch, undefined, "reviewSwitch must converge and clear pendingInPlaceSwitch");
          assert.equal(h.notices.at(-1)?.status, "completed", "must append completed in-place notice even with compat empty host snapshot");
        } finally {
          h.cleanup();
        }
      });
    }
  }

  it("projectless [rd] subagent (not just [led]) survives compat remove during refresh with 282806 tokens / 230000 threshold / auto", async () => {
    const h = await createRaceHarness({
      agentId: "sub-rd-1",
      title: "[rd] 修复无项目工作区原地交接竞态",
      workspaceId: null,
      usedTokens: 282_806,
      subHandoffTokens: 230_000,
      subHandoffStrategy: "auto",
      compatEmptyHostSnapshot: true,
    });
    try {
      let fired = false;
      h.hooks.onRefresh = async (id) => {
        if (id === h.agentId && !fired) {
          fired = true;
          h.emitUpdate({ kind: "remove", agentId: h.agentId });
          await h.flushMicrotasks();
        }
      };

      await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
      await h.drainTimers(2);

      assert.equal(h.createdAgents.length, 0);
      assert.equal(h.switches.length, 1);
      assert.equal(h.switches[0]!.agentId, "sub-rd-1");
      assert.equal(h.switches[0]!.params.provider, BETTER);
      assert.equal(h.snap.parentAgentId, h.parentId);
    } finally {
      h.cleanup();
    }
  });

  it("project workspace with normal capability and projectless workspace with normal capability both switch cleanly without regression", async () => {
    for (const workspaceId of ["ws-project-normal", null] as const) {
      const h = await createRaceHarness({
        agentId: `sub-normal-${workspaceId ?? "projless"}`,
        title: "[rd] 能力正常场景",
        workspaceId,
        usedTokens: 282_806,
        subHandoffTokens: 230_000,
        subHandoffStrategy: "auto",
        compatEmptyHostSnapshot: false,
      });
      try {
        h.hooks.onRefresh = async (id) => {
          if (id === h.agentId) {
            h.emitUpdate({ kind: "upsert", agent: { ...h.snap } });
          }
        };
        await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
        await h.drainTimers(2);

        assert.equal(h.createdAgents.length, 0);
        assert.equal(h.switches.length, 1);
        assert.equal(h.switches[0]!.agentId, h.agentId);
      } finally {
        h.cleanup();
      }
    }
  });

  it("legacy compact_resume in projectless workspace is not falsely aborted by compat remove and completes resume once", async () => {
    const h = await createRaceHarness({
      agentId: "sub-legacy-compact",
      title: "[rd] 旧 provider 原地压缩",
      workspaceId: null,
      provider: "legacy",
      model: "legacy-model",
      usedTokens: 282_806,
      subHandoffTokens: 230_000,
      subHandoffStrategy: "auto",
      compatEmptyHostSnapshot: true,
    });
    try {
      await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
      assert.deepEqual(
        h.sentMessages.map((m) => m.text),
        ["/compact"],
      );
      // 压缩尚未完成前到达一次兼容 remove：不得误判 conflict 取消 pendingInPlaceCompact
      h.emitUpdate({ kind: "remove", agentId: h.agentId });
      await h.scheduler.waitForPendingRemove(h.agentId);
      await h.store.withAgentLock(h.agentId, async () => undefined);
      assert.ok(
        (await h.store.getAgentState(h.agentId)).pendingInPlaceCompact,
        "compat remove must not falsely cancel pendingInPlaceCompact while agent is alive",
      );

      // 压缩完成后再到达一次兼容 remove：应正常唤醒并仅投递一次续接摘要
      h.snap.lastUsage = { contextWindowUsedTokens: 60_000, contextWindowMaxTokens: 1_000_000 };
      h.entries.push({
        seqStart: 3,
        seqEnd: 3,
        turnId: "t-compact",
        timestamp: new Date(1_800_000_000_000).toISOString(),
        item: { type: "compaction", status: "completed" } as TimelineEntryLike["item"],
      });
      h.emitUpdate({ kind: "remove", agentId: h.agentId });
      await h.scheduler.waitForPendingRemove(h.agentId);
      await h.store.withAgentLock(h.agentId, async () => undefined);
      await h.drainTimers(2);
      assert.equal(h.sentMessages.length, 2, "must deliver /compact + single resume prompt");
      assert.equal((await h.store.getAgentState(h.agentId)).pendingInPlaceCompact, undefined);
      assert.equal(h.createdAgents.length, 0);
    } finally {
      h.cleanup();
    }
  });

  for (const mode of ["deleted", "archived", "closed", "unreachable"] as const) {
    for (const timing of ["during_get_state", "during_refresh"] as const) {
      it(`counterexample: real ${mode} remove (${timing}) fails closed, invalidates cycle with desensitized diagnostic, and prevents handoff`, async () => {
        const h = await createRaceHarness({
          agentId: `sub-neg-${mode}-${timing}`,
          title: "[led] 反例核验",
          workspaceId: null,
          usedTokens: 282_806,
          subHandoffTokens: 230_000,
          subHandoffStrategy: "auto",
          compatEmptyHostSnapshot: false, // 模拟宿主 refresh 可能返回陈旧非空快照，权威源必须仍能截断！
        });
        try {
          const verifyBarrier = createBarrier();
          h.hooks.onFetchAgent = async (id) => {
            if (id !== h.agentId) return undefined;
            verifyBarrier.enter();
            await verifyBarrier.wait();
            if (mode === "deleted") return null;
            if (mode === "archived") return { ...h.snap, archivedAt: "2026-12-25T00:00:00.000Z" };
            if (mode === "closed") return { ...h.snap, status: "closed" };
            throw new Error("ECONNREFUSED local daemon unreachable Bearer sk-secret-token-leak");
          };

          const triggerRemove = () => {
            h.emitUpdate({ kind: "remove", agentId: h.agentId });
          };

          if (timing === "during_get_state") {
            const origGet = h.store.getAgentState.bind(h.store);
            let done = false;
            h.store.getAgentState = async (id) => {
              const res = await origGet(id);
              if (id === h.agentId && !done) {
                done = true;
                triggerRemove();
                await h.flushMicrotasks();
                verifyBarrier.release();
                await h.flushMicrotasks();
              }
              return res;
            };
            await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
          } else {
            const refreshBarrier = createBarrier();
            let done = false;
            h.hooks.onRefresh = async (id) => {
              if (id === h.agentId && !done) {
                done = true;
                triggerRemove();
                refreshBarrier.enter();
                await refreshBarrier.wait();
              }
            };
            const turnPromise = handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
            await refreshBarrier.entered;
            // 先让 refresh 返回（陈旧快照），再放行 remove 核验，确认 after 在继续前等待并截断
            refreshBarrier.release();
            await h.flushMicrotasks();
            verifyBarrier.release();
            await turnPromise;
          }

          await h.drainTimers(3);

          assert.equal(h.switches.length, 0, `real ${mode} must NEVER trigger provider switch`);
          assert.equal(h.createdAgents.length, 0, `real ${mode} must NEVER create successor`);
          assert.equal(h.scheduler.hasDeferredActiveTurnCheck(h.agentId), false);
          assert.equal(h.timers.size, 0);

          // 校验最小脱敏诊断日志：含事件原因、周期代次与失效点，且绝不含对话正文或凭据
          const allLogs = [...h.logs.info, ...h.logs.warn, ...h.logs.debug].join("\n");
          assert.match(allLogs, /cycleEpoch=\d+/, "must log cycleEpoch");
          assert.match(allLogs, /reason=remove_/, "must log desensitized remove reason");
          assert.match(allLogs, /checkpoint=/, "must log invalidation checkpoint");
          assert.doesNotMatch(allLogs, /SECRET_USER_PAYLOAD/, "must never log user message body");
          assert.doesNotMatch(allLogs, /sk-proj-9999999999/, "must never log prompt secret");
          assert.doesNotMatch(allLogs, /sk-secret-token-leak/, "must redact error secret");
        } finally {
          h.cleanup();
        }
      });
    }
  }

  it("counterexample: new turn preempting (activeTurn t-2 or newer tail turn) blocks stale t-1 handoff even after compat remove", async () => {
    const h = await createRaceHarness({
      agentId: "sub-new-turn",
      title: "[rd] 新回合抢先",
      workspaceId: null,
      usedTokens: 282_806,
      subHandoffTokens: 230_000,
      subHandoffStrategy: "auto",
      compatEmptyHostSnapshot: true,
    });
    try {
      h.hooks.onRefresh = async (id) => {
        if (id === h.agentId) {
          h.snap.activeTurn = { turnId: "t-2" };
          h.emitUpdate({ kind: "remove", agentId: h.agentId });
          await h.flushMicrotasks();
        }
      };
      await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
      await h.drainTimers(2);

      assert.equal(h.switches.length, 0, "must not interrupt newer active turn t-2");
      assert.equal(h.createdAgents.length, 0);
    } finally {
      h.cleanup();
    }
  });

  it("counterexample: pending permissions or held/queued user input blocks in-place switch", async () => {
    for (const blockKind of ["permissions", "queue_held", "queue_items"] as const) {
      const h = await createRaceHarness({
        agentId: `sub-block-${blockKind}`,
        title: "[led] 门禁反例",
        workspaceId: null,
        usedTokens: 282_806,
        subHandoffTokens: 230_000,
        subHandoffStrategy: "auto",
        compatEmptyHostSnapshot: true,
      });
      try {
        if (blockKind === "permissions") {
          h.snap.pendingPermissions = [{ id: "perm-1" }];
        } else if (blockKind === "queue_held") {
          h.hooks.queueState = { held: true, items: [] };
        } else {
          h.hooks.queueState = { held: false, items: [{ id: "queued-user-msg-1" }] };
        }
        h.emitUpdate({ kind: "remove", agentId: h.agentId });
        await h.flushMicrotasks();
        await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
        await h.drainTimers(2);

        assert.equal(h.switches.length, 0, `${blockKind} must block in-place switch`);
        assert.equal(h.createdAgents.length, 0, `${blockKind} must not create sibling`);
      } finally {
        h.cleanup();
      }
    }
  });

  it("counterexample: duplicate after + burst compat removes still execute switch exactly once", async () => {
    const h = await createRaceHarness({
      agentId: "sub-dup-1",
      title: "[rd] 重复回调幂等",
      workspaceId: null,
      usedTokens: 282_806,
      subHandoffTokens: 230_000,
      subHandoffStrategy: "auto",
      compatEmptyHostSnapshot: true,
    });
    try {
      h.hooks.onRefresh = async (id) => {
        if (id === h.agentId) {
          h.emitUpdate({ kind: "remove", agentId: h.agentId });
          h.emitUpdate({ kind: "remove", agentId: h.agentId });
          h.emitUpdate({ kind: "remove", agentId: h.agentId });
        }
      };

      await Promise.all([
        handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo),
        handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo),
      ]);
      await h.drainTimers(3);

      assert.equal(h.switches.length, 1, "duplicate callbacks must trigger switch at most once");
      assert.equal(h.createdAgents.length, 0);
    } finally {
      h.cleanup();
    }
  });

  it("counterexample: out-of-order compat remove #1 (alive) followed by real delete remove #2 (null) invalidates cycle without trusting stale alive result", async () => {
    const h = await createRaceHarness({
      agentId: "sub-ooo-delete",
      title: "[led] 乱序先活后删",
      workspaceId: null,
      usedTokens: 282_806,
      subHandoffTokens: 230_000,
      subHandoffStrategy: "auto",
      compatEmptyHostSnapshot: false,
    });
    try {
      const firstFetchBarrier = createBarrier();
      let fetchCount = 0;
      h.hooks.onFetchAgent = async (id) => {
        if (id !== h.agentId) return undefined;
        fetchCount += 1;
        if (fetchCount === 1) {
          firstFetchBarrier.enter();
          await firstFetchBarrier.wait();
          // 第一次核验返回的是旧的 alive 快照
          return { ...h.snap };
        }
        // 第二次核验反映真实删除
        return null;
      };

      const refreshBarrier = createBarrier();
      h.hooks.onRefresh = async (id) => {
        if (id === h.agentId) {
          // remove #1 到达，启动第一次核验
          h.emitUpdate({ kind: "remove", agentId: h.agentId });
          await h.flushMicrotasks();
          // 在第一次核验返回前，真实删除的 remove #2 到达！
          h.emitUpdate({ kind: "remove", agentId: h.agentId });
          refreshBarrier.enter();
          await refreshBarrier.wait();
        }
      };

      const turnPromise = handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
      await refreshBarrier.entered;
      refreshBarrier.release();
      await h.flushMicrotasks();
      firstFetchBarrier.release();
      await turnPromise;
      await h.drainTimers(3);

      assert.ok(fetchCount >= 2, "must re-verify newer remove #2 instead of trusting stale alive fetch #1");
      assert.equal(h.switches.length, 0, "must not switch after real delete remove #2");
      assert.equal(h.createdAgents.length, 0);
    } finally {
      h.cleanup();
    }
  });

  it("counterexample: archive.after during refresh immediately aborts handoff", async () => {
    const h = await createRaceHarness({
      agentId: "sub-archive-race",
      title: "[rd] 归档竞态",
      workspaceId: null,
      usedTokens: 282_806,
      subHandoffTokens: 230_000,
      subHandoffStrategy: "auto",
      compatEmptyHostSnapshot: true,
    });
    try {
      h.hooks.onRefresh = async (id) => {
        if (id === h.agentId) {
          h.snap.archivedAt = new Date(1_800_000_000_000).toISOString();
          h.ledgerStore.markArchived(h.agentId);
          await handleAgentArchiveAfter(h.deps, h.agentId);
        }
      };

      await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
      await h.drainTimers(2);

      assert.equal(h.switches.length, 0);
      assert.equal(h.createdAgents.length, 0);
    } finally {
      h.cleanup();
    }
  });

  it("counterexample: without authoritative fetchSwitchAgent client, remove fails closed immediately", async () => {
    const h = await createRaceHarness({
      agentId: "sub-no-auth-client",
      title: "[led] 无权威客户端降级",
      workspaceId: "ws-proj-1",
      usedTokens: 282_806,
      subHandoffTokens: 230_000,
      subHandoffStrategy: "new-session",
      compatEmptyHostSnapshot: false,
      includeAuthoritativeClient: false,
    });
    try {
      h.hooks.onRefresh = async (id) => {
        if (id === h.agentId) {
          h.emitUpdate({ kind: "remove", agentId: h.agentId });
          await h.flushMicrotasks();
        }
      };

      await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
      await h.drainTimers(2);

      assert.equal(h.switches.length, 0);
      assert.equal(h.createdAgents.length, 0);
    } finally {
      h.cleanup();
    }
  });

  it("R1(a): compat remove #2 (t-2 active) arriving during 2nd compact timeline.refetch prevents stale resume and processes last event", async () => {
    const h = await createRaceHarness({
      agentId: "sub-r1-compact-refetch",
      title: "[rd] R1 压缩二次复核竞态",
      workspaceId: null,
      provider: "legacy",
      model: "legacy-model",
      usedTokens: 282_806,
      subHandoffTokens: 230_000,
      subHandoffStrategy: "auto",
      compatEmptyHostSnapshot: true,
    });
    try {
      await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
      assert.deepEqual(
        h.sentMessages.map((m) => m.text),
        ["/compact"],
      );

      // 压缩完成且用量下降
      h.snap.lastUsage = { contextWindowUsedTokens: 60_000, contextWindowMaxTokens: 1_000_000 };
      h.entries.push({
        seqStart: 3,
        seqEnd: 3,
        turnId: "t-compact",
        timestamp: new Date(1_800_000_000_000).toISOString(),
        item: { type: "compaction", status: "completed" } as TimelineEntryLike["item"],
      });

      const fetchesBefore = h.fetchCalls.length;
      let reviewRefetchSeen = 0;
      let injectedSecondRemove = false;
      h.hooks.onTimelineRefetch = async () => {
        reviewRefetchSeen += 1;
        // reviewCompact 第 2 次 inspectSource 的 timeline.refetch（消费 pending 之后、session.send 之前）
        if (reviewRefetchSeen === 2 && !injectedSecondRemove) {
          injectedSecondRemove = true;
          h.snap.activeTurn = { turnId: "t-2" };
          h.emitUpdate({ kind: "remove", agentId: h.agentId });
          await h.flushMicrotasks(12);
        }
      };

      // 第 1 条 remove 核实 idle 并唤醒 reviewCompact
      h.emitUpdate({ kind: "remove", agentId: h.agentId });
      await h.scheduler.waitForPendingRemove(h.agentId);
      await h.store.withAgentLock(h.agentId, async () => undefined);
      await h.scheduler.waitForPendingRemove(h.agentId);
      await h.flushMicrotasks(12);
      await h.drainTimers(3);

      assert.equal(injectedSecondRemove, true, "must have intercepted 2nd reviewCompact timeline.refetch");
      assert.deepEqual(
        h.sentMessages.map((m) => m.text),
        ["/compact"],
        "must only send /compact and NEVER deliver stale resume after t-2 remove #2",
      );
      assert.equal((await h.store.getAgentState(h.agentId)).pendingInPlaceCompact, undefined);
      assert.equal(h.scheduler.hasPendingRemove(h.agentId), false, "no residual pendingRemove");
      assert.equal(h.scheduler.hasInPlace(h.agentId), false, "no residual inPlace job");
      assert.equal(h.timers.size, 0, "no residual timers / re-delivery");
      const allDebug = h.logs.debug.join("\n");
      assert.match(allDebug, /activeTurn=true/, "2nd remove must be independently verified with activeTurn=true");
      assert.ok(h.fetchCalls.length >= fetchesBefore + 2, "must run separate authoritative fetch for remove #2");
    } finally {
      h.cleanup();
    }
  });

  it("R1(b): real delete remove #2 arriving while remove #1 waits on agent lock invalidates cycle and logs missing verdict", async () => {
    const h = await createRaceHarness({
      agentId: "sub-r1-lock-wait-delete",
      title: "[rd] R1 等锁期间真删除",
      workspaceId: null,
      provider: "legacy",
      model: "legacy-model",
      usedTokens: 282_806,
      subHandoffTokens: 230_000,
      subHandoffStrategy: "auto",
      compatEmptyHostSnapshot: true,
    });
    try {
      await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
      assert.deepEqual(
        h.sentMessages.map((m) => m.text),
        ["/compact"],
      );
      // 模拟存在活跃 turnCycle
      const cycleEpoch = h.scheduler.turnCycle(h.agentId).epoch;
      assert.ok(cycleEpoch > 0);

      h.snap.lastUsage = { contextWindowUsedTokens: 60_000, contextWindowMaxTokens: 1_000_000 };
      h.entries.push({
        seqStart: 3,
        seqEnd: 3,
        turnId: "t-compact",
        timestamp: new Date(1_800_000_000_000).toISOString(),
        item: { type: "compaction", status: "completed" } as TimelineEntryLike["item"],
      });

      const lockBarrier = createBarrier();
      const verify1Done = createBarrier();
      let deleted = false;
      let fetchIndex = 0;
      h.hooks.onFetchAgent = async (id) => {
        if (id !== h.agentId) return undefined;
        fetchIndex += 1;
        const result = deleted ? null : { ...h.snap };
        if (fetchIndex === 1) verify1Done.enter();
        return result;
      };

      // 先占住 agent 锁，让 remove #1 完成核验后确定阻塞在等锁阶段
      const lockHolder = h.store.withAgentLock(h.agentId, async () => {
        lockBarrier.enter();
        await lockBarrier.wait();
      });
      await lockBarrier.entered;

      h.emitUpdate({ kind: "remove", agentId: h.agentId });
      await verify1Done.entered;
      await h.flushMicrotasks(12);

      // 首轮核验已完成并在等锁，此时发送真实删除 remove #2
      deleted = true;
      h.emitUpdate({ kind: "remove", agentId: h.agentId });
      await h.flushMicrotasks(12);

      // 释放锁
      lockBarrier.release();
      await lockHolder;
      await h.scheduler.waitForPendingRemove(h.agentId);
      await h.store.withAgentLock(h.agentId, async () => undefined);
      await h.flushMicrotasks(12);
      await h.drainTimers(2);

      assert.equal(h.scheduler.getCycleEpoch(h.agentId), null, "cycle must be cleared by remove #2 real delete");
      assert.match(h.logs.info.join("\n"), /reason=remove_confirmed_missing/, "must emit missing verdict for remove #2");
      assert.deepEqual(
        h.sentMessages.map((m) => m.text),
        ["/compact"],
        "must not deliver resume after real delete",
      );
      assert.equal(h.scheduler.hasPendingRemove(h.agentId), false);
    } finally {
      h.cleanup();
    }
  });

  it("R1(c): turn.after seeing pendingInPlaceCompact does not cancel an in-flight remove verification", async () => {
    const h = await createRaceHarness({
      agentId: "sub-r1-clear-does-not-drop-verify",
      title: "[rd] R1 清理回合不取消在途核验",
      workspaceId: null,
      provider: "legacy",
      model: "legacy-model",
      usedTokens: 282_806,
      subHandoffTokens: 230_000,
      subHandoffStrategy: "auto",
      compatEmptyHostSnapshot: true,
    });
    try {
      await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
      const verifyBarrier = createBarrier();
      let closed = false;
      let blockedOnce = false;
      h.hooks.onFetchAgent = async (id) => {
        if (id !== h.agentId) return undefined;
        if (!blockedOnce) {
          blockedOnce = true;
          verifyBarrier.enter();
          await verifyBarrier.wait();
        }
        return closed ? { ...h.snap, status: "closed" } : { ...h.snap };
      };

      // 启动在途 remove 核验并阻塞在 fetchAgent
      h.emitUpdate({ kind: "remove", agentId: h.agentId });
      await verifyBarrier.entered;
      assert.equal(h.scheduler.hasPendingRemove(h.agentId), true);

      // 此时到达 turn.after，确定执行到 reviewCompact 入口的 getAgentState（已越过 clearActiveTurnState）
      const reviewEntered = createBarrier();
      const origGetState = h.store.getAgentState.bind(h.store);
      let getStateCalls = 0;
      h.store.getAgentState = async (id) => {
        const res = await origGetState(id);
        if (id === h.agentId) {
          getStateCalls += 1;
          if (getStateCalls === 2) reviewEntered.enter();
        }
        return res;
      };
      const turnAfterPromise = handleAgentTurnAfter(h.deps, h.makeEvent("t-compact"), h.paseo);
      await reviewEntered.entered;
      assert.equal(
        h.scheduler.hasPendingRemove(h.agentId),
        true,
        "clearActiveTurnState must NOT delete in-flight pendingRemoveStates",
      );

      // 放行迟到的 closed 回包
      closed = true;
      verifyBarrier.release();
      await h.scheduler.waitForPendingRemove(h.agentId);
      await turnAfterPromise;
      await h.drainTimers(2);

      assert.match(
        h.logs.info.join("\n"),
        /reason=remove_confirmed_closed/,
        "late closed verdict must still be logged and not silently dropped",
      );
      assert.deepEqual(
        h.sentMessages.map((m) => m.text),
        ["/compact"],
      );
    } finally {
      h.cleanup();
    }
  });

  it("R2(a): after two busy reads on t-1 enter deferred, a single compat idle remove wakes idle_deferred and switches same ID once", async () => {
    const h = await createRaceHarness({
      agentId: "sub-r2-deferred-idle",
      title: "[led] R2 兼容 idle 唤醒 deferred",
      workspaceId: null,
      usedTokens: 282_806,
      subHandoffTokens: 230_000,
      subHandoffStrategy: "auto",
      compatEmptyHostSnapshot: true,
    });
    try {
      // 第 1 次（turn.after）与第 2 次（500ms 单次复检）均读到同一个 t-1 尚活跃
      h.snap.activeTurn = { turnId: "t-1" };
      h.snap.status = "running";
      await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
      assert.equal(h.timers.size, 1, "first busy read on same t-1 schedules single short recheck");
      assert.equal(h.scheduler.hasDeferredActiveTurnCheck(h.agentId), false);

      // 执行单次 500ms 复检：仍读到 t-1 活跃 -> 转入 deferred 且定时器清零
      await h.drainTimers(2);
      assert.equal(h.scheduler.hasDeferredActiveTurnCheck(h.agentId), true, "2nd busy read must mark deferred");
      assert.equal(h.timers.size, 0, "must not keep polling timers after entering deferred");
      assert.equal(h.switches.length, 0);

      // t-1 真正空闲，宿主仅发出 1 次兼容 remove
      h.snap.activeTurn = null;
      h.snap.status = "idle";
      await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
      await h.drainTimers(4);

      assert.equal(h.scheduler.hasDeferredActiveTurnCheck(h.agentId), false, "deferred must be cleared");
      assert.equal(h.switches.length, 1, "must trigger native switch exactly once on same agent ID");
      assert.equal(h.switches[0]?.agentId, h.agentId);
      assert.equal(h.switches[0]?.params.provider, BETTER);
      assert.equal(h.createdAgents.length, 0, "must not create sibling agent");
      // 再次收到重复兼容 idle remove 不得重复切换
      await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
      await h.drainTimers(2);
      assert.equal(h.switches.length, 1, "subsequent compat idle remove must not duplicate switch");
    } finally {
      h.cleanup();
    }
  });

  it("R2(b): deferred idle compat remove protects active new turn t-2 and pending permissions", async () => {
    for (const guardKind of ["active_t2", "pending_permissions"] as const) {
      const h = await createRaceHarness({
        agentId: `sub-r2-guard-${guardKind}`,
        title: "[rd] R2 保护新回合与待批权限",
        workspaceId: null,
        usedTokens: 282_806,
        subHandoffTokens: 230_000,
        subHandoffStrategy: "auto",
        compatEmptyHostSnapshot: true,
      });
      try {
        h.snap.activeTurn = { turnId: "t-1" };
        h.snap.status = "running";
        await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
        await h.drainTimers(2);
        assert.equal(h.scheduler.hasDeferredActiveTurnCheck(h.agentId), true);

        if (guardKind === "active_t2") {
          h.snap.activeTurn = { turnId: "t-2" };
          h.snap.status = "running";
        } else {
          h.snap.activeTurn = null;
          h.snap.status = "idle";
          h.snap.pendingPermissions = [{ id: "perm-r2-1" }];
        }

        await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
        await h.drainTimers(3);

        assert.equal(h.switches.length, 0, `${guardKind} must block deferred switch`);
        assert.equal(h.createdAgents.length, 0, `${guardKind} must not create sibling`);
        assert.equal(
          h.scheduler.hasDeferredActiveTurnCheck(h.agentId),
          true,
          `${guardKind} must keep deferred untouched rather than falsely consuming it`,
        );
      } finally {
        h.cleanup();
      }
    }
  });

  it("R2(c): deferred idle compat remove clears deferred without inheriting old t-1 completed when t-2 already moved below threshold", async () => {
    const h = await createRaceHarness({
      agentId: "sub-r2-no-inherit-old-completed",
      title: "[rd] R2 禁止继承旧回合 completed",
      workspaceId: null,
      usedTokens: 282_806,
      subHandoffTokens: 230_000,
      subHandoffStrategy: "auto",
      compatEmptyHostSnapshot: true,
    });
    try {
      h.snap.activeTurn = { turnId: "t-1" };
      h.snap.status = "running";
      await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
      await h.drainTimers(2);
      assert.equal(h.scheduler.hasDeferredActiveTurnCheck(h.agentId), true);

      // 期间推进到新回合 t-2 且用量回落至阈值下方
      h.entries.push(
        {
          seqStart: 3,
          seqEnd: 3,
          turnId: "t-2",
          timestamp: new Date(1_800_000_001_000).toISOString(),
          item: { type: "user_message", text: "继续新问题", messageId: "u-2" },
        },
        {
          seqStart: 4,
          seqEnd: 4,
          turnId: "t-2",
          timestamp: new Date(1_800_000_002_000).toISOString(),
          item: { type: "assistant_message", text: "新回合已完成。" },
        },
      );
      h.snap.activeTurn = null;
      h.snap.status = "idle";
      h.snap.lastUsage = { contextWindowUsedTokens: 100_000, contextWindowMaxTokens: 1_000_000 };

      await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
      await h.drainTimers(3);

      assert.equal(h.scheduler.hasDeferredActiveTurnCheck(h.agentId), false, "deferred must be cleared once idle");
      assert.equal(h.switches.length, 0, "must not switch when latest turn t-2 is below threshold");
      assert.equal(h.createdAgents.length, 0);
    } finally {
      h.cleanup();
    }
  });

  const R3_MUTATIONS = [
    "closed",
    "deleted",
    "t2_active",
    "pending_permissions",
    "pending_remove_inflight",
    "deadline_exceeded",
  ] as const;

  for (const mutation of R3_MUTATIONS) {
    it(`R3(a): mutation (${mutation}) during connected canDispatch 2nd switchQueueEmpty blocks switch, avoids fallback, and cleans pending`, async () => {
      const h = await createRaceHarness({
        agentId: `sub-r3a-${mutation}`,
        title: "[led] R3a 连接后二次队列查询竞态",
        workspaceId: null,
        usedTokens: 282_806,
        subHandoffTokens: 230_000,
        subHandoffStrategy: "auto",
        compatEmptyHostSnapshot: true,
      });
      try {
        await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
        assert.equal((await h.store.getAgentState(h.agentId)).pendingInPlaceSwitch?.phase, "prepared");

        let deleted = false;
        let sawPendingDuringSwitch = false;
        const origSwitch = h.router.executeInPlaceHandoffSwitch.bind(h.router);
        h.deps.executeInPlaceSwitch = async (...args) => {
          const res = await origSwitch(...args);
          return res;
        };
        const inflightBarrier = createBarrier();
        let blockVerifyForInflight = false;
        h.hooks.onFetchAgent = async (id) => {
          if (id !== h.agentId) return undefined;
          if (blockVerifyForInflight) {
            blockVerifyForInflight = false;
            inflightBarrier.enter();
            await inflightBarrier.wait();
            return { ...h.snap, status: "closed" };
          }
          if (deleted) return null;
          return { ...h.snap };
        };

        let injected = false;
        h.hooks.onListAgentQueue = async (callIndex) => {
          // 第 1 次是 scheduleSwitch 外层 canDispatch，第 2 次是连接后 executeInPlaceHandoffSwitch 内 canDispatch
          if (callIndex === 2 && !injected) {
            injected = true;
            if (mutation === "closed") {
              h.snap.status = "closed";
              await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
            } else if (mutation === "deleted") {
              deleted = true;
              await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
            } else if (mutation === "t2_active") {
              h.snap.activeTurn = { turnId: "t-2" };
              h.snap.status = "running";
              await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
            } else if (mutation === "pending_permissions") {
              h.snap.pendingPermissions = [{ id: "perm-r3a" }];
              await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
            } else if (mutation === "pending_remove_inflight") {
              blockVerifyForInflight = true;
              h.emitUpdate({ kind: "remove", agentId: h.agentId });
              await inflightBarrier.entered;
              // 故意在队列返回后再异步放行核验，验证绝不会在 pending=true 时发出切换
              queueMicrotask(() => {
                if (h.switches.length > 0 && h.scheduler.hasPendingRemove(h.agentId)) {
                  sawPendingDuringSwitch = true;
                }
                inflightBarrier.release();
              });
            } else if (mutation === "deadline_exceeded") {
              h.advanceClock(100);
            }
          }
        };

        await h.drainTimers(4);
        await h.scheduler.waitForPendingRemove(h.agentId);
        await h.drainTimers(3);

        assert.equal(injected, true, "must have injected mutation during 2nd switchQueueEmpty");
        assert.equal(sawPendingDuringSwitch, false, "must NEVER dispatch switch while pendingRemove is in flight");
        assert.equal(h.switches.length, 0, `${mutation} must block native switch`);
        assert.equal(h.createdAgents.length, 0, `${mutation} must NEVER fallback-create successor`);
        assert.equal(
          (await h.store.getAgentState(h.agentId)).pendingInPlaceSwitch,
          undefined,
          `${mutation} must clean pendingInPlaceSwitch so old task cannot revive`,
        );
        assert.equal(h.scheduler.hasInPlace(h.agentId), false);
      } finally {
        h.cleanup();
      }
    });

    it(`R3(b): mutation (${mutation}) during final listAgentQueue before RPC send blocks switch, avoids fallback, and cleans pending`, async () => {
      const h = await createRaceHarness({
        agentId: `sub-r3b-${mutation}`,
        title: "[led] R3b 真实发送前最后队列查询竞态",
        workspaceId: null,
        usedTokens: 282_806,
        subHandoffTokens: 230_000,
        subHandoffStrategy: "auto",
        compatEmptyHostSnapshot: true,
      });
      try {
        await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
        assert.equal((await h.store.getAgentState(h.agentId)).pendingInPlaceSwitch?.phase, "prepared");

        let deleted = false;
        const inflightBarrier = createBarrier();
        let blockVerifyForInflight = false;
        h.hooks.onFetchAgent = async (id) => {
          if (id !== h.agentId) return undefined;
          if (blockVerifyForInflight) {
            blockVerifyForInflight = false;
            inflightBarrier.enter();
            await inflightBarrier.wait();
            return { ...h.snap, status: "closed" };
          }
          if (deleted) return null;
          return { ...h.snap };
        };

        let injected = false;
        h.hooks.onFinalQueueBeforeRpc = async () => {
          if (!injected) {
            injected = true;
            if (mutation === "closed") {
              h.snap.status = "closed";
              await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
            } else if (mutation === "deleted") {
              deleted = true;
              await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
            } else if (mutation === "t2_active") {
              h.snap.activeTurn = { turnId: "t-2" };
              h.snap.status = "running";
              await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
            } else if (mutation === "pending_permissions") {
              h.snap.pendingPermissions = [{ id: "perm-r3b" }];
              await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
            } else if (mutation === "pending_remove_inflight") {
              blockVerifyForInflight = true;
              h.emitUpdate({ kind: "remove", agentId: h.agentId });
              await inflightBarrier.entered;
              queueMicrotask(() => inflightBarrier.release());
            } else if (mutation === "deadline_exceeded") {
              h.advanceClock(100);
            }
          }
        };

        await h.drainTimers(4);
        await h.scheduler.waitForPendingRemove(h.agentId);
        await h.drainTimers(3);

        assert.equal(injected, true, "must have intercepted final queue wait before RPC");
        assert.equal(h.switches.length, 0, `${mutation} during final queue wait must block RPC switch`);
        assert.equal(h.createdAgents.length, 0, `${mutation} must NEVER fallback-create successor`);
        assert.equal(
          (await h.store.getAgentState(h.agentId)).pendingInPlaceSwitch,
          undefined,
          `${mutation} must clean pendingInPlaceSwitch so old task cannot revive`,
        );
        assert.equal(h.scheduler.hasInPlace(h.agentId), false);
      } finally {
        h.cleanup();
      }
    });
  }

  it("R3(c): cycleEpoch invalidation alone blocks native switch even if stale host snapshot still looks alive", async () => {
    const h = await createRaceHarness({
      agentId: "sub-r3c-cycle-epoch",
      title: "[led] R3c 代次失效阻断旧证据切换",
      workspaceId: null,
      usedTokens: 282_806,
      subHandoffTokens: 230_000,
      subHandoffStrategy: "auto",
      compatEmptyHostSnapshot: false,
    });
    try {
      await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
      assert.equal((await h.store.getAgentState(h.agentId)).pendingInPlaceSwitch?.phase, "prepared");
      assert.ok(h.scheduler.getCycleEpoch(h.agentId) !== null);

      // 模拟核验失效已清除 turnCycle（但模拟快照仍滞后返回旧 alive 对象）
      h.scheduler.clearActiveTurnState(h.agentId, "remove_verify_error");
      assert.equal(h.scheduler.getCycleEpoch(h.agentId), null);

      await h.drainTimers(4);
      assert.equal(h.switches.length, 0, "invalidated cycleEpoch must block switch even with stale snapshot");
      assert.equal(h.createdAgents.length, 0, "must not fallback-create successor");
      assert.equal((await h.store.getAgentState(h.agentId)).pendingInPlaceSwitch, undefined);
    } finally {
      h.cleanup();
    }
  });

  it("R3(d): production defaultCreateSwitchClient enforces beforeSend right after active.listAgentQueue before real RPC", async () => {
    const h = await createRaceHarness({
      agentId: "sub-r3d-real-default-client",
      title: "[led] R3d 真实 defaultCreateSwitchClient 最后发送关口",
      workspaceId: null,
      usedTokens: 282_806,
      subHandoffTokens: 230_000,
      subHandoffStrategy: "auto",
      compatEmptyHostSnapshot: true,
    });
    try {
      let rpcSwitchCalls = 0;
      let listQueueCalls = 0;
      let injected = false;
      const realRouter = new ModelRouter({
        store: h.store,
        getSettings: h.deps.getSettings,
        getCachedSettings: () => h.deps.getSettings() as ContextHandoffSettings,
        hasInPlaceJob: (id) => h.scheduler.hasInPlace(id),
        isArchived: (id) => h.ledgerStore.isArchived(id),
        now: h.deps.now,
        logger: h.deps.logger,
        paseoHome: h.dir,
        env: {},
        thresholdEnvFile: null,
        createSwitchClient: (opts) =>
          defaultCreateSwitchClient({ target: opts.target }, (() => ({
            connect: async () => undefined,
            close: async () => undefined,
            fetchAgent: async (id: string) => {
              if (id === h.agentId) return { agent: { ...h.snap } };
              if (h.parentSnap && id === h.parentSnap.id) return { agent: { ...h.parentSnap } };
              return null;
            },
            listAgentQueue: async () => {
              listQueueCalls += 1;
              // 第 3 次 listAgentQueue 即 defaultCreateSwitchClient.switchAgentProvider 内部真实发送前的最终队列查询
              if (listQueueCalls === 3 && !injected) {
                injected = true;
                h.snap.status = "closed";
                await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
              }
              return { held: false, items: [] };
            },
            switchAgentProvider: async () => {
              rpcSwitchCalls += 1;
              return { deliveryStatus: "queued" };
            },
          })) as unknown as Parameters<typeof defaultCreateSwitchClient>[1]),
      });

      h.deps.fetchSwitchAgent = (id) => realRouter.fetchSwitchAgent(id);
      h.deps.switchQueueEmpty = (id) => realRouter.switchQueueEmpty(id);
      h.deps.executeInPlaceSwitch = (...args) => realRouter.executeInPlaceHandoffSwitch(...args);
      h.deps.hasActiveModelRouteSwitch = (id) => realRouter.hasPendingSwitch(id);
      h.deps.hasPendingModelRoute = (id) => realRouter.hasPendingRoute(id);

      try {
        await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
        assert.equal((await h.store.getAgentState(h.agentId)).pendingInPlaceSwitch?.phase, "prepared");
        await h.drainTimers(4);

        assert.equal(injected, true, "must intercept defaultCreateSwitchClient's final listAgentQueue");
        assert.equal(rpcSwitchCalls, 0, "defaultCreateSwitchClient must NEVER call underlying switchAgentProvider after closed remove");
        assert.equal(h.createdAgents.length, 0, "must NEVER fallback-create successor");
        assert.equal((await h.store.getAgentState(h.agentId)).pendingInPlaceSwitch, undefined);
      } finally {
        realRouter.dispose();
      }
    } finally {
      h.cleanup();
    }
  });

  it("R5: verification and fallback error logs emit fixed errorCode only with zero free-text leakage and distinguish verify failure from confirmed delete", async () => {
    const h = await createRaceHarness({
      agentId: "sub-r5-error-redaction",
      title: "[led] R5 错误日志脱敏边界",
      workspaceId: null,
      usedTokens: 282_806,
      subHandoffTokens: 230_000,
      subHandoffStrategy: "auto",
      compatEmptyHostSnapshot: true,
    });
    try {
      h.scheduler.turnCycle(h.agentId);
      h.hooks.onFetchAgent = async () => {
        throw new Error("ECONNREFUSED local daemon FREE_TEXT_ERROR_LEAK_MARKER Bearer sk-secret-r5-leak");
      };

      await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
      await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);

      const allLogs = [...h.logs.info, ...h.logs.warn, ...h.logs.debug, ...h.logs.error].join("\n");
      assert.doesNotMatch(allLogs, /FREE_TEXT_ERROR_LEAK_MARKER/, "must never leak free-text error message");
      assert.doesNotMatch(allLogs, /sk-secret-r5-leak/, "must never leak bearer secret");
      assert.match(allLogs, /reason=remove_verify_error/, "must record fixed verify error reason");
      assert.match(allLogs, /errorCode=ECONNREFUSED/, "must record fixed safe errorCode");
      assert.doesNotMatch(
        h.logs.info.join("\n"),
        /权威核验确认 remove 生效.*reason=remove_verify_error/,
        "must not mislabel verify failure as confirmed deletion",
      );
      assert.equal(h.switches.length, 0);
      assert.equal(h.createdAgents.length, 0);
    } finally {
      h.cleanup();
    }
  });

  for (const variant of ["queue_t2_remove", "queue_closed_upsert", "noqueue_refetch_t2_remove"] as const) {
    it(`B3-R1(a): late event (${variant}) arriving right after final I/O resolves blocks session.send`, async () => {
      const h = await createRaceHarness({
        agentId: `sub-b3-r1a-${variant}`,
        title: "[rd] B3-R1 晚一拍发送边界",
        workspaceId: null,
        provider: "legacy",
        model: "legacy-model",
        usedTokens: 282_806,
        subHandoffTokens: 230_000,
        subHandoffStrategy: "auto",
        compatEmptyHostSnapshot: variant !== "queue_closed_upsert",
      });
      try {
        h.hooks.hostHasQueueApi = variant !== "noqueue_refetch_t2_remove";
        await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
        assert.deepEqual(h.sentMessages.map((m) => m.text), ["/compact"]);

        h.snap.lastUsage = { contextWindowUsedTokens: 60_000, contextWindowMaxTokens: 1_000_000 };
        h.entries.push({
          seqStart: 3,
          seqEnd: 3,
          turnId: "t-compact",
          timestamp: new Date(1_800_000_000_000).toISOString(),
          item: { type: "compaction", status: "completed" } as TimelineEntryLike["item"],
        });

        let ioResolve!: () => void;
        let eventResolve!: () => void;
        const ioPromise = new Promise<void>((r) => { ioResolve = r; });
        const eventPromise = new Promise<void>((r) => { eventResolve = r; });
        const entered = createBarrier();
        let intercepted = false;

        // 预注册晚一拍事件回调：先让末次 I/O 返回并使 inspectSource 完成检查，随后在 reviewCompact 调用 session.send 前注入事件
        const eventTask = eventPromise
          .then(() => undefined)
          .then(() => undefined)
          .then(() => {
            if (variant === "queue_closed_upsert") {
              h.snap.status = "closed";
              h.emitUpdate({ kind: "upsert", agent: { ...h.snap, status: "closed" } });
            } else {
              h.snap.activeTurn = { turnId: "t-2" };
              h.snap.status = "running";
              h.emitUpdate({ kind: "remove", agentId: h.agentId });
            }
          });

        if (variant === "noqueue_refetch_t2_remove") {
          let reviewRefetch = 0;
          h.hooks.onTimelineRefetch = async () => {
            reviewRefetch += 1;
            if (reviewRefetch === 2 && !intercepted) {
              intercepted = true;
              entered.enter();
              await ioPromise;
            }
          };
        } else {
          let reviewQueue = 0;
          h.hooks.onQueueList = async () => {
            reviewQueue += 1;
            if (reviewQueue === 2 && !intercepted) {
              intercepted = true;
              entered.enter();
              await ioPromise;
            }
          };
        }

        const wakePromise = handleAgentUpdateForMidTurn(
          h.deps,
          { kind: "remove", agentId: h.agentId },
          h.paseo,
          h.tracker,
        );
        await entered.entered;
        // 严格反序：同一同步任务内先放行末次 I/O，再放行已预注册的晚一拍事件
        ioResolve();
        eventResolve();
        await Promise.all([eventTask, wakePromise]);
        await h.scheduler.waitForPendingRemove(h.agentId);
        await h.drainTimers(3);

        assert.equal(intercepted, true);
        assert.deepEqual(h.sentMessages.map((m) => m.text), ["/compact"], `${variant} must send only /compact`);
        assert.equal(h.createdAgents.length, 0);
        assert.equal((await h.store.getAgentState(h.agentId)).pendingInPlaceCompact, undefined);
        assert.equal(h.scheduler.hasPendingRemove(h.agentId), false);
      } finally {
        h.cleanup();
      }
    });
  }

  for (const failMode of ["verify_timeout_then_ok", "missing_with_stale_host"] as const) {
    it(`B3-R1(b): invalidation (${failMode}) during compact review must NOT reset baseline and revive stale resume on retry`, async () => {
      const h = await createRaceHarness({
        agentId: `sub-b3-r1b-${failMode}`,
        title: "[rd] B3-R1 核验失效禁止复活旧任务",
        workspaceId: null,
        provider: "legacy",
        model: "legacy-model",
        usedTokens: 282_806,
        subHandoffTokens: 230_000,
        subHandoffStrategy: "auto",
        compatEmptyHostSnapshot: false,
      });
      try {
        await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
        assert.deepEqual(h.sentMessages.map((m) => m.text), ["/compact"]);

        h.snap.lastUsage = { contextWindowUsedTokens: 60_000, contextWindowMaxTokens: 1_000_000 };
        h.entries.push({
          seqStart: 3,
          seqEnd: 3,
          turnId: "t-compact",
          timestamp: new Date(1_800_000_000_000).toISOString(),
          item: { type: "compaction", status: "completed" } as TimelineEntryLike["item"],
        });

        let failOnce = false;
        h.hooks.onFetchAgent = async (id) => {
          if (id !== h.agentId) return undefined;
          if (failOnce) {
            failOnce = false;
            if (failMode === "verify_timeout_then_ok") throw new Error("ETIMEDOUT transient");
            return null;
          }
          return { ...h.snap };
        };

        let reviewRefetch = 0;
        let injected = false;
        h.hooks.onTimelineRefetch = async () => {
          reviewRefetch += 1;
          if (reviewRefetch === 2 && !injected) {
            injected = true;
            failOnce = true;
            await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
          }
        };

        await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
        await h.scheduler.waitForPendingRemove(h.agentId);
        await h.drainTimers(3);

        assert.equal(injected, true);
        assert.deepEqual(h.sentMessages.map((m) => m.text), ["/compact"], `${failMode} must not revive resume`);
        assert.equal(h.createdAgents.length, 0);
        assert.equal((await h.store.getAgentState(h.agentId)).pendingInPlaceCompact, undefined);
      } finally {
        h.cleanup();
      }
    });
  }

  it("B3-R2(a): unique idle compat remove settling before 2nd stale busy fallback snapshot returns must still switch same ID once without leaving deferred stuck", async () => {
    const h = await createRaceHarness({
      agentId: "sub-b3-r2a-idle-before-stale-busy",
      title: "[led] B3-R2 唯一 idle 先于第二份旧 busy 快照落定",
      workspaceId: null,
      usedTokens: 282_806,
      subHandoffTokens: 230_000,
      subHandoffStrategy: "auto",
      compatEmptyHostSnapshot: true,
    });
    try {
      // 第 1 次（turn.after）读到 t-1 活跃 -> 排入唯一 500ms 单次复检
      h.snap.activeTurn = { turnId: "t-1" };
      h.snap.status = "running";
      await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
      assert.equal(h.timers.size, 1);
      assert.equal(h.scheduler.hasDeferredActiveTurnCheck(h.agentId), false);

      let targetFetchCount = 0;
      const staleBusyFetchBarrier = createBarrier();
      h.hooks.onFetchAgent = async (id) => {
        if (id !== h.agentId) return undefined;
        targetFetchCount += 1;
        if (targetFetchCount === 1) {
          // 对应 500ms 复检的空宿主回退读取（总计第 2 次目标读取）：先截获旧 busy 副本并暂缓回包
          const staleBusyCopy = { ...h.snap, activeTurn: { turnId: "t-1" }, status: "running" };
          staleBusyFetchBarrier.enter();
          await staleBusyFetchBarrier.wait();
          return staleBusyCopy;
        }
        return { ...h.snap };
      };

      // 启动唯一 500ms 单次复检，停在第二份旧 busy 回包前
      const [recheckFn, recheckDelay] = [...h.timers][0]!;
      h.timers.clear();
      h.advanceClock(recheckDelay);
      const recheckPromise = Promise.resolve(recheckFn());
      await staleBusyFetchBarrier.entered;

      // 此时 t-1 真实转为空闲，宿主发出唯一一次兼容 remove 并等待其核验完全落定
      h.snap.activeTurn = null;
      h.snap.status = "idle";
      await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
      await h.scheduler.waitForPendingRemove(h.agentId);
      assert.equal(h.scheduler.hasDeferredActiveTurnCheck(h.agentId), false, "deferred not yet registered when unique idle settles");

      // 放行旧 busy 回包，此后不再有任何后续通知
      staleBusyFetchBarrier.release();
      await recheckPromise;
      const fetchCountAfterRecheck = targetFetchCount;
      await h.drainTimers(4);

      assert.equal(h.scheduler.hasDeferredActiveTurnCheck(h.agentId), false, "must NOT get stuck in deferred");
      assert.equal(h.scheduler.hasActiveTurnRecheck(h.agentId), false, "must leave zero activeTurn recheck timers");
      assert.equal(h.switches.length, 1, "must switch same ID exactly once without needing another remove");
      assert.equal(h.switches[0]?.agentId, h.agentId);
      assert.equal(h.switches[0]?.params.provider, BETTER);
      assert.equal(h.createdAgents.length, 0, "must NOT create successor agent");
      assert.ok(fetchCountAfterRecheck <= 6, `bounded refetch during recheck expected, got ${fetchCountAfterRecheck}`);
      // 再次收到重复兼容 idle remove 不得重复切换
      await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
      await h.drainTimers(2);
      assert.equal(h.switches.length, 1, "subsequent compat idle remove must not duplicate switch");
    } finally {
      h.cleanup();
    }
  });

  it("B3-R2(b): bounded retry after early idle must NOT inherit old t-1 completed when turn already moved to low-usage t-2", async () => {
    const h = await createRaceHarness({
      agentId: "sub-b3-r2b-no-inherit-t2",
      title: "[rd] B3-R2 有界重读禁止继承旧回合 completed",
      workspaceId: null,
      usedTokens: 282_806,
      subHandoffTokens: 230_000,
      subHandoffStrategy: "auto",
      compatEmptyHostSnapshot: true,
    });
    try {
      h.snap.activeTurn = { turnId: "t-1" };
      h.snap.status = "running";
      await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
      assert.equal(h.timers.size, 1);

      let targetFetchCount = 0;
      const staleBusyFetchBarrier = createBarrier();
      h.hooks.onFetchAgent = async (id) => {
        if (id !== h.agentId) return undefined;
        targetFetchCount += 1;
        if (targetFetchCount === 1) {
          const staleBusyCopy = { ...h.snap, activeTurn: { turnId: "t-1" }, status: "running" };
          staleBusyFetchBarrier.enter();
          await staleBusyFetchBarrier.wait();
          return staleBusyCopy;
        }
        return { ...h.snap };
      };

      const [recheckFn, recheckDelay] = [...h.timers][0]!;
      h.timers.clear();
      h.advanceClock(recheckDelay);
      const recheckPromise = Promise.resolve(recheckFn());
      await staleBusyFetchBarrier.entered;

      // 期间会话已推进到新回合 t-2 且用量回落至阈值下方，并收到唯一兼容 idle remove
      h.entries.push(
        {
          seqStart: 3,
          seqEnd: 3,
          turnId: "t-2",
          timestamp: new Date(1_800_000_001_000).toISOString(),
          item: { type: "user_message", text: "新回合问题", messageId: "u-b3-r2b" },
        },
        {
          seqStart: 4,
          seqEnd: 4,
          turnId: "t-2",
          timestamp: new Date(1_800_000_002_000).toISOString(),
          item: { type: "assistant_message", text: "新回合已完成。" },
        },
      );
      h.snap.activeTurn = null;
      h.snap.status = "idle";
      h.snap.lastUsage = { contextWindowUsedTokens: 100_000, contextWindowMaxTokens: 1_000_000 };
      await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
      await h.scheduler.waitForPendingRemove(h.agentId);

      staleBusyFetchBarrier.release();
      await recheckPromise;
      await h.drainTimers(4);

      assert.equal(h.scheduler.hasDeferredActiveTurnCheck(h.agentId), false, "deferred must be cleared");
      assert.equal(h.switches.length, 0, "must NOT inherit old t-1 completed or trigger switch on low-usage t-2");
      assert.equal(h.createdAgents.length, 0);
      assert.ok(targetFetchCount <= 5, `bounded refetch expected, got ${targetFetchCount}`);
    } finally {
      h.cleanup();
    }
  });

  for (const lateKind of ["compat_remove", "closed_upsert", "archive_after", "deadline_expired"] as const) {
    it(`B3-R3a: real defaultCreateSwitchClient blocks underlying switch RPC when late (${lateKind}) arrives after 3rd listAgentQueue resolves`, async () => {
      const h = await createRaceHarness({
        agentId: `sub-b3-r3a-${lateKind}`,
        title: "[led] B3-R3a 真实默认客户端底层同步校验",
        workspaceId: null,
        usedTokens: 282_806,
        subHandoffTokens: 230_000,
        subHandoffStrategy: "auto",
        compatEmptyHostSnapshot: lateKind === "compat_remove",
      });
      try {
        let rpcSwitchCalls = 0;
        let listQueueCalls = 0;
        let intercepted = false;
        let sawInvalidAtRpcEntry = false;
        const queueEntered = createBarrier();
        let queueResolve!: (v: { held: boolean; items: unknown[] }) => void;
        let eventResolve!: () => void;
        const queuePromise = new Promise<{ held: boolean; items: unknown[] }>((r) => {
          queueResolve = r;
        });
        const eventPromise = new Promise<void>((r) => {
          eventResolve = r;
        });

        // 预先注册事件回调：在 queuePromise 先 resolve 后、底层 switchAgentProvider 调用前落地本地失效状态
        const eventTask = eventPromise.then(async () => {
          if (lateKind === "compat_remove") {
            h.snap.status = "closed";
            h.emitUpdate({ kind: "remove", agentId: h.agentId });
          } else if (lateKind === "closed_upsert") {
            h.snap.status = "closed";
            h.emitUpdate({ kind: "upsert", agent: { ...h.snap, status: "closed" } });
          } else if (lateKind === "archive_after") {
            h.snap.archivedAt = new Date(1_800_000_000_100).toISOString();
            await handleAgentArchiveAfter(h.deps, h.agentId);
          } else {
            // 推进时钟越过 deadlineAtMs（120_000ms）
            h.advanceClock(200_000);
          }
        });

        const realRouter = new ModelRouter({
          store: h.store,
          getSettings: h.deps.getSettings,
          getCachedSettings: () => h.deps.getSettings() as ContextHandoffSettings,
          hasInPlaceJob: (id) => h.scheduler.hasInPlace(id),
          isArchived: (id) => h.ledgerStore.isArchived(id),
          now: h.deps.now,
          logger: h.deps.logger,
          paseoHome: h.dir,
          env: {},
          thresholdEnvFile: null,
          createSwitchClient: (opts) =>
            defaultCreateSwitchClient({ target: opts.target }, (() => ({
              connect: async () => undefined,
              close: async () => undefined,
              fetchAgent: async (id: string) => {
                if (id === h.agentId) return { agent: { ...h.snap } };
                if (h.parentSnap && id === h.parentSnap.id) return { agent: { ...h.parentSnap } };
                return null;
              },
              listAgentQueue: () => {
                listQueueCalls += 1;
                if (listQueueCalls === 3 && !intercepted) {
                  intercepted = true;
                  queueEntered.enter();
                  return queuePromise;
                }
                return Promise.resolve({ held: false, items: [] });
              },
              switchAgentProvider: async () => {
                rpcSwitchCalls += 1;
                if (
                  h.scheduler.hasPendingRemove(h.agentId) ||
                  h.scheduler.getCycleEpoch(h.agentId) === null ||
                  h.ledgerStore.isArchived(h.agentId) ||
                  h.deps.now!().getTime() >= 1_800_000_120_000
                ) {
                  sawInvalidAtRpcEntry = true;
                }
                return { deliveryStatus: "queued" };
              },
            })) as unknown as Parameters<typeof defaultCreateSwitchClient>[1]),
        });

        h.deps.fetchSwitchAgent = (id) => realRouter.fetchSwitchAgent(id);
        h.deps.switchQueueEmpty = (id) => realRouter.switchQueueEmpty(id);
        h.deps.executeInPlaceSwitch = (...args) => realRouter.executeInPlaceHandoffSwitch(...args);
        h.deps.hasActiveModelRouteSwitch = (id) => realRouter.hasPendingSwitch(id);
        h.deps.hasPendingModelRoute = (id) => realRouter.hasPendingRoute(id);

        try {
          await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
          assert.equal((await h.store.getAgentState(h.agentId)).pendingInPlaceSwitch?.phase, "prepared");

          // 启动 scheduleSwitch 定时器，推进至第 3 次 listAgentQueue 挂起
          const drainPromise = h.drainTimers(1);
          await queueEntered.entered;

          // 严格反序：同一同步任务内先 resolve 空队列，再放行已注册的失效事件
          queueResolve({ held: false, items: [] });
          eventResolve();

          await Promise.all([eventTask, drainPromise]);
          await h.scheduler.waitForPendingRemove(h.agentId);
          await h.drainTimers(3);

          assert.equal(intercepted, true, "must intercept 3rd listAgentQueue in defaultCreateSwitchClient");
          assert.equal(sawInvalidAtRpcEntry, false, `${lateKind} must never enter underlying switch RPC after local invalidation`);
          assert.equal(rpcSwitchCalls, 0, `${lateKind} must produce 0 underlying switch RPC calls`);
          assert.equal(h.createdAgents.length, 0, `${lateKind} must NOT create successor agent`);
          assert.equal(
            (await h.store.getAgentState(h.agentId)).pendingInPlaceSwitch,
            undefined,
            `${lateKind} must clean pendingInPlaceSwitch without revival`,
          );
          assert.equal(h.scheduler.hasInPlace(h.agentId), false);
        } finally {
          realRouter.dispose();
        }
      } finally {
        h.cleanup();
      }
    });
  }

  for (const queueCallTarget of [2, 3] as const) {
    it(`B3-R3b(a): duplicate same-turn t-1 completed during dispatched queue check #${queueCallTarget} is idempotent and preserves 1 switch on same ID with parent chain`, async () => {
      const h = await createRaceHarness({
        agentId: `sub-b3-r3b-dup-q${queueCallTarget}`,
        title: "[rd] B3-R3b dispatched 同回合重复回调幂等",
        workspaceId: null,
        parentId: "parent-led-b3-r3b",
        usedTokens: 282_806,
        subHandoffTokens: 230_000,
        subHandoffStrategy: "auto",
        compatEmptyHostSnapshot: true,
      });
      try {
        let rpcSwitchCalls = 0;
        let switchedAgentId: string | null = null;
        let switchedProvider: string | null = null;
        let listQueueCalls = 0;
        let intercepted = false;
        const queueBarrier = createBarrier();

        const realRouter = new ModelRouter({
          store: h.store,
          getSettings: h.deps.getSettings,
          getCachedSettings: () => h.deps.getSettings() as ContextHandoffSettings,
          hasInPlaceJob: (id) => h.scheduler.hasInPlace(id),
          isArchived: (id) => h.ledgerStore.isArchived(id),
          now: h.deps.now,
          logger: h.deps.logger,
          paseoHome: h.dir,
          env: {},
          thresholdEnvFile: null,
          createSwitchClient: (opts) =>
            defaultCreateSwitchClient({ target: opts.target }, (() => ({
              connect: async () => undefined,
              close: async () => undefined,
              fetchAgent: async (id: string) => {
                if (id === h.agentId) return { agent: { ...h.snap } };
                if (h.parentSnap && id === h.parentSnap.id) return { agent: { ...h.parentSnap } };
                return null;
              },
              listAgentQueue: async () => {
                listQueueCalls += 1;
                if (listQueueCalls === queueCallTarget && !intercepted) {
                  intercepted = true;
                  queueBarrier.enter();
                  await queueBarrier.wait();
                }
                return { held: false, items: [] };
              },
              switchAgentProvider: async (agentId: string, params: InPlaceSwitchAgentProviderParams) => {
                rpcSwitchCalls += 1;
                switchedAgentId = agentId;
                switchedProvider = params.provider;
                return { deliveryStatus: "queued", agent: { id: agentId, provider: params.provider, model: params.model } };
              },
            })) as unknown as Parameters<typeof defaultCreateSwitchClient>[1]),
        });

        h.deps.fetchSwitchAgent = (id) => realRouter.fetchSwitchAgent(id);
        h.deps.switchQueueEmpty = (id) => realRouter.switchQueueEmpty(id);
        h.deps.executeInPlaceSwitch = (...args) => realRouter.executeInPlaceHandoffSwitch(...args);
        h.deps.hasActiveModelRouteSwitch = (id) => realRouter.hasPendingSwitch(id);
        h.deps.hasPendingModelRoute = (id) => realRouter.hasPendingRoute(id);

        try {
          await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
          assert.equal((await h.store.getAgentState(h.agentId)).pendingInPlaceSwitch?.phase, "prepared");
          const epochBefore = h.scheduler.getCycleEpoch(h.agentId);
          assert.ok(epochBefore !== null);

          const drainPromise = h.drainTimers(1);
          await queueBarrier.entered;

          // 此时持久状态已推进至 dispatched（尚未真正发出底层 RPC）
          assert.equal((await h.store.getAgentState(h.agentId)).pendingInPlaceSwitch?.phase, "dispatched");
          // 重放完全相同的 t-1 completed 回调
          await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
          assert.equal(h.scheduler.getCycleEpoch(h.agentId), epochBefore, "duplicate t-1 must preserve turnCycle epoch");

          queueBarrier.release();
          await drainPromise;

          assert.equal(intercepted, true);
          assert.equal(rpcSwitchCalls, 1, `queue #${queueCallTarget} duplicate t-1 must still send exactly 1 underlying switch`);
          assert.equal(switchedAgentId, h.agentId);
          assert.equal(switchedProvider, BETTER);
          assert.equal(h.createdAgents.length, 0, "must NOT create successor agent");
          assert.equal(h.snap.parentAgentId, "parent-led-b3-r3b", "parentAgentId chain must stay intact");
          assert.equal(h.snap.labels?.["paseo.parent-agent-id"], "parent-led-b3-r3b");
        } finally {
          realRouter.dispose();
        }
      } finally {
        h.cleanup();
      }
    });
  }

  for (const guardKind of ["different_turn_t2", "closed_status", "archived_state", "pending_permissions"] as const) {
    it(`B3-R3b(b): dispatched queue check #3 still blocks switch on (${guardKind})`, async () => {
      const h = await createRaceHarness({
        agentId: `sub-b3-r3b-guard-${guardKind}`,
        title: "[rd] B3-R3b 异回合/关闭/归档/待批仍受保护",
        workspaceId: null,
        usedTokens: 282_806,
        subHandoffTokens: 230_000,
        subHandoffStrategy: "auto",
        compatEmptyHostSnapshot: true,
      });
      try {
        let rpcSwitchCalls = 0;
        let listQueueCalls = 0;
        let intercepted = false;
        const queueBarrier = createBarrier();

        const realRouter = new ModelRouter({
          store: h.store,
          getSettings: h.deps.getSettings,
          getCachedSettings: () => h.deps.getSettings() as ContextHandoffSettings,
          hasInPlaceJob: (id) => h.scheduler.hasInPlace(id),
          isArchived: (id) => h.ledgerStore.isArchived(id),
          now: h.deps.now,
          logger: h.deps.logger,
          paseoHome: h.dir,
          env: {},
          thresholdEnvFile: null,
          createSwitchClient: (opts) =>
            defaultCreateSwitchClient({ target: opts.target }, (() => ({
              connect: async () => undefined,
              close: async () => undefined,
              fetchAgent: async (id: string) => {
                if (id === h.agentId) return { agent: { ...h.snap } };
                if (h.parentSnap && id === h.parentSnap.id) return { agent: { ...h.parentSnap } };
                return null;
              },
              listAgentQueue: async () => {
                listQueueCalls += 1;
                if (listQueueCalls === 3 && !intercepted) {
                  intercepted = true;
                  queueBarrier.enter();
                  await queueBarrier.wait();
                }
                return { held: false, items: [] };
              },
              switchAgentProvider: async () => {
                rpcSwitchCalls += 1;
                return { deliveryStatus: "queued" };
              },
            })) as unknown as Parameters<typeof defaultCreateSwitchClient>[1]),
        });

        h.deps.fetchSwitchAgent = (id) => realRouter.fetchSwitchAgent(id);
        h.deps.switchQueueEmpty = (id) => realRouter.switchQueueEmpty(id);
        h.deps.executeInPlaceSwitch = (...args) => realRouter.executeInPlaceHandoffSwitch(...args);
        h.deps.hasActiveModelRouteSwitch = (id) => realRouter.hasPendingSwitch(id);
        h.deps.hasPendingModelRoute = (id) => realRouter.hasPendingRoute(id);

        try {
          await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
          const drainPromise = h.drainTimers(1);
          await queueBarrier.entered;
          assert.equal((await h.store.getAgentState(h.agentId)).pendingInPlaceSwitch?.phase, "dispatched");

          if (guardKind === "different_turn_t2") {
            await handleAgentTurnAfter(h.deps, h.makeEvent("t-2"), h.paseo);
          } else if (guardKind === "closed_status") {
            h.snap.status = "closed";
            await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
            await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
          } else if (guardKind === "archived_state") {
            h.snap.archivedAt = new Date(1_800_000_000_100).toISOString();
            await handleAgentArchiveAfter(h.deps, h.agentId);
            await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
          } else {
            h.snap.pendingPermissions = [{ id: "perm-b3-r3b" }];
            await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.agentId }, h.paseo, h.tracker);
            await handleAgentTurnAfter(h.deps, h.makeEvent("t-1"), h.paseo);
          }

          queueBarrier.release();
          await drainPromise;
          await h.drainTimers(3);

          assert.equal(intercepted, true);
          assert.equal(rpcSwitchCalls, 0, `${guardKind} must block underlying switch RPC`);
          assert.equal(h.createdAgents.length, 0, `${guardKind} must NOT create successor agent`);
          assert.equal((await h.store.getAgentState(h.agentId)).pendingInPlaceSwitch, undefined);
        } finally {
          realRouter.dispose();
        }
      } finally {
        h.cleanup();
      }
    });
  }
});
