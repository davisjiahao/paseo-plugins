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
  restorePendingArchives,
  type AgentSnapshotLike,
  type HandoffEngineDeps,
  type HandoffLoggerLike,
  type PaseoServerLike,
  type TurnAfterEvent,
} from "../server/handoff-engine";
import { ConstraintLedgerStore } from "../server/constraint-ledger";
import type { TimelineEntryLike } from "../server/extractor";
import { ModelRouter, type LocalSwitchClientLike } from "../server/model-router";
import { HandoffStateStore } from "../server/state";
import { DEFAULT_SETTINGS, type ContextHandoffSettings } from "../shared/settings";
import { handoffNoticeDataSchema } from "../shared/timeline";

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

function makeFakeScheduler(initialNowMs = 1_800_000_000_000) {
  let nowMs = initialNowMs;
  let nextHandle = 1;
  const activeTimers = new Map<number, { fn: () => unknown; delay: number }>();
  const clearedHandles: number[] = [];
  const scheduler = new ArchiveScheduler({
    now: () => new Date(nowMs),
    setTimeoutFn: (fn, ms) => {
      const id = nextHandle++;
      activeTimers.set(id, { fn, delay: ms });
      return id;
    },
    clearTimeoutFn: (handle) => {
      const id = handle as number;
      clearedHandles.push(id);
      activeTimers.delete(id);
    },
  });
  return {
    scheduler,
    activeTimers,
    clearedHandles,
    now: () => new Date(nowMs),
    async fireNextTimer(): Promise<number> {
      const first = activeTimers.entries().next();
      assert.equal(first.done, false, "expected a scheduled timer to fire");
      const [id, entry] = first.value;
      activeTimers.delete(id);
      nowMs += entry.delay;
      await entry.fn();
      return entry.delay;
    },
  };
}

function makeMainSettings(overrides: Partial<ContextHandoffSettings> = {}): ContextHandoffSettings {
  return {
    ...DEFAULT_SETTINGS,
    enabled: true,
    mainHandoffTriggerMode: "auto",
    silentMainHandoff: false,
    mainHandoffStrategy: "new-session",
    subHandoffStrategy: "new-session",
    mainHandoffTokens: 250_000,
    mainCompactTokens: 320_000,
    archiveOldMainOnHandoff: false,
    archiveOldSubagentOnHandoff: false,
    showMessageHandoffAction: true,
    ...overrides,
  };
}

function makeSessionHarness(options: {
  id: string;
  usedTokens?: number;
  activeTurn?: unknown;
  archivedAt?: string | null;
  status?: string | null;
  provider?: string;
  model?: string | null;
  entries?: TimelineEntryLike[];
  onAppend?: (item: { kind: string; id: string }) => Promise<unknown> | unknown;
}) {
  const snapshot: AgentSnapshotLike = {
    id: options.id,
    provider: options.provider ?? "antigravity",
    model: options.model ?? "gemini-4-neon",
    cwd: "/repo/app",
    workspaceId: "ws-1",
    title: `Main ${options.id}`,
    currentModeId: "default",
    thinkingOptionId: "xhigh",
    effectiveThinkingOptionId: "xhigh",
    lastUsage: { contextWindowUsedTokens: options.usedTokens ?? 310_000 },
    archivedAt: options.archivedAt ?? null,
    status: options.status ?? "idle",
    activeTurn: options.activeTurn ?? null,
    labels: {},
    metadata: {},
  };
  const ts = "2026-12-17T00:00:00.000Z";
  const entries: TimelineEntryLike[] = options.entries ?? [
    { item: { type: "user_message", text: "继续处理任务" }, seqStart: 1, seqEnd: 1, turnId: "t-1", timestamp: ts },
    { item: { type: "assistant_message", text: "阶段进展已完成，待继续下一步。" }, seqStart: 2, seqEnd: 2, turnId: "t-1", timestamp: ts },
  ];
  const archived: string[] = [];
  const creations: unknown[] = [];
  const appended: Array<{ kind: string; id: string }> = [];
  const sent: Array<{ id: string; text: string }> = [];
  let appendCalls = 0;

  const paseo: PaseoServerLike = {
    agents: {
      ref(refId: string) {
        const isPrimary = refId === snapshot.id;
        return {
          get archivedAt() {
            return isPrimary ? (snapshot.archivedAt ?? null) : null;
          },
          get activeTurn() {
            return isPrimary ? snapshot.activeTurn : null;
          },
          get lastUsage() {
            return isPrimary ? (snapshot.lastUsage ?? null) : null;
          },
          current() {
            return isPrimary ? snapshot : { ...snapshot, id: refId, activeTurn: null, archivedAt: null };
          },
          async refresh() {
            return {
              agent: isPrimary ? { ...snapshot } : { ...snapshot, id: refId, activeTurn: null, archivedAt: null },
            };
          },
          async commands() {
            return { commands: [] };
          },
          timeline: {
            async refetch() {
              return { epoch: "ep-1", entries: [...entries] };
            },
            async append(item) {
              appendCalls += 1;
              appended.push({ kind: item.kind, id: item.id });
              if (options.onAppend) return await options.onAppend(item);
              return { seq: appendCalls, epoch: "ep-1" };
            },
          },
          async send(text) {
            sent.push({ id: refId, text });
          },
          async archive() {
            archived.push(refId);
            if (isPrimary) snapshot.archivedAt = new Date().toISOString();
          },
        };
      },
      async create(opts) {
        creations.push(opts);
        return { id: `succ-${creations.length}` };
      },
    },
    workspaces: {
      ref() {
        return {
          agents: {
            async create(opts) {
              creations.push(opts);
              return { id: `succ-${creations.length}` };
            },
          },
        };
      },
    },
  };

  const makeEvent = (turnId: string | null, outcome: TurnAfterEvent["outcome"] = { kind: "completed" }): TurnAfterEvent => ({
    agent: {
      id: snapshot.id,
      workspaceId: snapshot.workspaceId ?? null,
      parentAgentId: null,
      provider: snapshot.provider,
      cwd: snapshot.cwd,
      title: snapshot.title,
      background: false,
      metadata: {},
      labels: snapshot.labels,
    },
    turnId,
    outcome,
  });

  return {
    snapshot,
    entries,
    creations,
    archived,
    appended,
    sent,
    getAppendCalls: () => appendCalls,
    paseo,
    makeEvent,
  };
}

async function prepareSwitch(store: HandoffStateStore, id: string) {
  await store.updateAgentState(id, (prev) => ({
    ...prev,
    pendingInPlaceSwitch: {
      sourceTurnId: "t-1",
      role: "subagent",
      strategy: "auto",
      parentId: "parent-1",
      compactMessageId: "c-1",
      resumeMessageId: "r-1",
      resumePrompt: "resume",
      preCompactTokens: 260_000,
      handoffThreshold: 250_000,
      handoffFilePath: "/tmp/h.md",
      resolvedProviderModel: "better-paseo-antigravity/gemini-4-neon",
      baselineCursor: { epoch: "ep-1", seq: 2 },
      sourceProvider: "antigravity",
      sourceModel: "gemini-4-neon",
      sourceModeId: "default",
      sourceRequestedThinkingOptionId: "high",
      sourceThinkingOptionId: "high",
      sentAt: "2026-12-17T00:00:00.000Z",
      deadlineAtMs: 1_900_000_000_000,
      targetProvider: "better-paseo-antigravity",
      targetModel: "gemini-4-neon",
      targetModeId: "default",
      targetThinkingOptionId: "high",
      sourceSessionId: "sess-1",
      phase: "prepared",
    },
  }));
}

describe("Race A: archived timeline.append Unknown agent / archived guards", () => {
  it("appendInPlaceNotice skips directly when ledgerStore.isArchived(id) is true", async () => {
    const dir = await makeTempDir("ch-race-a-ledger-");
    const store = new HandoffStateStore(dir);
    const ledgerStore = new ConstraintLedgerStore(dir);
    ledgerStore.markArchived("sub-archived-ledger");

    await prepareSwitch(store, "sub-archived-ledger");

    const { logs, logger } = makeLoggerCapture();
    const h = makeSessionHarness({ id: "sub-archived-ledger", archivedAt: null });
    const scheduler = new ArchiveScheduler({ logger });
    try {
      await restorePendingArchives(
        { store, ledgerStore, scheduler, logger, getSettings: () => makeMainSettings(), env: {}, thresholdEnvFile: null },
        h.paseo,
      );
      assert.equal(h.getAppendCalls(), 0, "must skip timeline.append when ledgerStore marks agent archived");
      assert.equal(logs.warn.length, 0);
    } finally {
      scheduler.dispose();
    }
  });

  it("appendInPlaceNotice downgrades Unknown agent / archived errors to debug and warns on other errors without throwing", async () => {
    const scenarios = [
      { id: "sub-err-unknown", error: new Error("Error handling message: Unknown agent 'sub-err-unknown'"), expectDebug: true },
      { id: "sub-err-archived", error: new Error("Agent is already ARCHIVED"), expectDebug: true },
      { id: "sub-err-other", error: new Error("transient storage write timeout"), expectDebug: false },
    ];

    for (const sc of scenarios) {
      const dir = await makeTempDir(`ch-race-a-${sc.id}-`);
      const store = new HandoffStateStore(dir);
      await prepareSwitch(store, sc.id);

      const { logs, logger } = makeLoggerCapture();
      const h = makeSessionHarness({
        id: sc.id,
        onAppend: async () => {
          throw sc.error;
        },
      });
      const scheduler = new ArchiveScheduler({ logger });
      try {
        await assert.doesNotReject(() =>
          restorePendingArchives(
            { store, scheduler, logger, getSettings: () => makeMainSettings(), env: {}, thresholdEnvFile: null },
            h.paseo,
          ),
        );
        assert.equal(h.getAppendCalls(), 1);
        if (sc.expectDebug) {
          assert.equal(logs.debug.length, 1, `expected debug log for ${sc.id}`);
          assert.equal(logs.warn.length, 0, `expected zero warn logs for ${sc.id}`);
        } else {
          assert.equal(logs.debug.length, 0, `expected zero debug logs for ${sc.id}`);
          assert.equal(logs.warn.length, 1, `expected warn log for ${sc.id}`);
          assert.match(logs.warn[0]!, /transient storage write timeout/);
        }
      } finally {
        scheduler.dispose();
      }
    }
  });

  it("model-router context-route-unconfirmed safely downgrades Unknown agent error and respects isArchived guard", async () => {
    const dir = await makeTempDir("ch-race-a-router-");
    const store = new HandoffStateStore(dir);
    const { logs, logger } = makeLoggerCapture();
    let archivedFlag = false;

    const fakeClient: LocalSwitchClientLike = {
      async connect() {},
      async switchAgentProvider() {
        throw new Error("queue held");
      },
      async queued() {
        return false;
      },
      async close() {},
    };

    const router = new ModelRouter({
      store,
      getSettings: () => makeMainSettings(),
      getCachedSettings: () => makeMainSettings(),
      env: { AGENT_CTX_AUTO_ROUTE: "1" },
      thresholdEnvFile: null,
      logger,
      paseoHome: dir,
      createSwitchClient: () => fakeClient,
      isArchived: () => archivedFlag,
    });

    const h = makeSessionHarness({
      id: "main-router-race",
      provider: "codex",
      model: "gpt-6.3-astra",
      usedTokens: 50_000,
      entries: [
        { item: { type: "user_message", text: "切回处理新日常任务" }, seqStart: 1, seqEnd: 1, turnId: "t-route-1", timestamp: "2026-12-17T00:00:00.000Z" },
        {
          item: { type: "assistant_message", text: "切回 Gemini 4 Neon，接续新的日常任务。" },
          seqStart: 2,
          seqEnd: 2,
          turnId: "t-route-1",
          timestamp: "2026-12-17T00:00:01.000Z",
        },
      ],
      onAppend: async () => {
        throw new Error("Unknown agent 'main-router-race'");
      },
    });
    h.snapshot.currentModeId = "full-access";
    h.snapshot.effectiveThinkingOptionId = "high";
    h.snapshot.thinkingOptionId = "high";

    try {
      await router.handleOpenBefore(
        {
          agentId: "main-router-race",
          workspaceId: "ws-1",
          provider: "codex",
          cwd: "/repo/app",
          reason: "create",
          purpose: "interactive",
          title: "Main",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true, appendSystemPrompt: true },
        },
        h.paseo,
      );

      // Case 1: timeline.append throws Unknown agent -> must not throw, logs debug instead of append warn
      await assert.doesNotReject(() => router.handleTurnAfter(h.makeEvent("t-route-1"), h.paseo));
      assert.equal(h.getAppendCalls(), 1);
      assert.equal(logs.debug.length, 1);
      assert.equal(logs.warn.filter((l) => l.includes("追加回切未确认时间线通知失败")).length, 0);

      // Case 2: isArchived returns true -> skips timeline.append completely
      archivedFlag = true;
      h.entries.push(
        { item: { type: "user_message", text: "另一个新日常任务" }, seqStart: 3, seqEnd: 3, turnId: "t-route-2", timestamp: "2026-12-17T00:00:02.000Z" },
        {
          item: { type: "assistant_message", text: "切回 Gemini 4 Neon，接续新的日常任务。" },
          seqStart: 4,
          seqEnd: 4,
          turnId: "t-route-2",
          timestamp: "2026-12-17T00:00:03.000Z",
        },
      );
      await assert.doesNotReject(() => router.handleTurnAfter(h.makeEvent("t-route-2"), h.paseo));
      assert.equal(h.getAppendCalls(), 1, "must skip timeline.append when isArchived(agentId) is true");
    } finally {
      router.dispose();
    }
  });
});

describe("Race B: activeTurn pre-check split, 1-shot recheck, deferred check, and cleanup", () => {
  it("archived session skips immediately, clears midTurn & activeTurn states, and schedules no timer", async () => {
    const dir = await makeTempDir("ch-race-b-archived-");
    const store = new HandoffStateStore(dir);
    const ledgerStore = new ConstraintLedgerStore(dir);
    const tracker = new MidTurnHandoffTracker();
    const fake = makeFakeScheduler();
    const { logs, logger } = makeLoggerCapture();

    const h = makeSessionHarness({
      id: "main-archived-race",
      usedTokens: 310_000,
      activeTurn: { turnId: "t-1" },
      archivedAt: null,
    });
    ledgerStore.markArchived("main-archived-race");
    tracker.setPending("main-archived-race", {
      turnKey: "t-1",
      turnId: "t-1",
      usedTokens: 310_000,
      handoffThreshold: 250_000,
      requestedAtMs: fake.now().getTime(),
    });
    fake.scheduler.scheduleActiveTurnRecheck("main-archived-race", fake.now().getTime() + 500, () => undefined);
    fake.scheduler.markDeferredActiveTurnCheck("main-archived-race", {
      event: h.makeEvent("t-1"),
      recordedAtMs: fake.now().getTime(),
    });

    try {
      await handleAgentTurnAfter(
        {
          store,
          ledgerStore,
          scheduler: fake.scheduler,
          midTurnTracker: tracker,
          now: fake.now,
          logger,
          getSettings: () => makeMainSettings(),
          env: {},
          thresholdEnvFile: null,
          activeTurnRecheckDelayMs: 500,
        },
        h.makeEvent("t-1"),
        h.paseo,
      );

      assert.equal(h.creations.length, 0);
      assert.equal(tracker.hasPending("main-archived-race"), false);
      assert.equal(fake.scheduler.hasActiveTurnRecheck("main-archived-race"), false);
      assert.equal(fake.scheduler.hasDeferredActiveTurnCheck("main-archived-race"), false);
      assert.equal(fake.activeTimers.size, 0);
      assert.ok(logs.info.some((line) => line.includes("main-archived-race") && line.includes("archived")));
    } finally {
      fake.scheduler.dispose();
    }
  });

  it("same-turnId activeTurn lag schedules 1 deduped short recheck and triggers handoff once cleared", async () => {
    const dir = await makeTempDir("ch-race-b-same-turn-");
    const store = new HandoffStateStore(dir);
    const fake = makeFakeScheduler();
    const { logger } = makeLoggerCapture();
    const h = makeSessionHarness({
      id: "main-lag-1",
      usedTokens: 310_000,
      activeTurn: { turnId: "t-1" },
    });

    const deps: HandoffEngineDeps = {
      store,
      scheduler: fake.scheduler,
      now: fake.now,
      logger,
      getSettings: () => makeMainSettings(),
      env: {},
      thresholdEnvFile: null,
      activeTurnRecheckDelayMs: 400,
    };

    try {
      await handleAgentTurnAfter(deps, h.makeEvent("t-1"), h.paseo);
      await handleAgentTurnAfter(deps, h.makeEvent("t-1"), h.paseo);
      assert.equal(h.creations.length, 0, "must not interrupt while activeTurn is set");
      assert.equal(fake.activeTimers.size, 1, "must deduplicate recheck timer by agent.id");
      assert.equal(fake.scheduler.hasDeferredActiveTurnCheck("main-lag-1"), false);

      // Clear activeTurn before the single recheck fires -> evaluates and triggers handoff
      h.snapshot.activeTurn = null;
      const delay = await fake.fireNextTimer();
      assert.equal(delay, 400);
      assert.equal(h.creations.length, 1, "single recheck should trigger handoff once activeTurn clears");
      assert.equal(fake.activeTimers.size, 0);
      assert.equal(fake.scheduler.hasDeferredActiveTurnCheck("main-lag-1"), false);
    } finally {
      fake.scheduler.dispose();
    }
  });

  it("opaque activeTurn still busy on recheck registers deferred check and NEVER loops timer", async () => {
    const dir = await makeTempDir("ch-race-b-opaque-");
    const store = new HandoffStateStore(dir);
    const fake = makeFakeScheduler();
    const { logger } = makeLoggerCapture();
    const h = makeSessionHarness({
      id: "main-opaque-1",
      usedTokens: 310_000,
      activeTurn: true,
    });

    const deps: HandoffEngineDeps = {
      store,
      scheduler: fake.scheduler,
      now: fake.now,
      logger,
      getSettings: () => makeMainSettings(),
      env: {},
      thresholdEnvFile: null,
      activeTurnRecheckDelayMs: 300,
    };

    try {
      await handleAgentTurnAfter(deps, h.makeEvent("t-1"), h.paseo);
      assert.equal(fake.activeTimers.size, 1);

      // Still active when recheck fires -> register deferred check and do NOT schedule another timer
      await fake.fireNextTimer();
      assert.equal(h.creations.length, 0);
      assert.equal(fake.activeTimers.size, 0, "must never loop activeTurn recheck timers");
      assert.equal(fake.scheduler.hasDeferredActiveTurnCheck("main-opaque-1"), true);
    } finally {
      fake.scheduler.dispose();
    }
  });

  it("real new turn activeTurn does not interrupt, marks deferred check, and completes on next turn.after without duplicate handoff", async () => {
    const dir = await makeTempDir("ch-race-b-new-turn-");
    const store = new HandoffStateStore(dir);
    const tracker = new MidTurnHandoffTracker();
    const fake = makeFakeScheduler();
    const { logger } = makeLoggerCapture();
    const h = makeSessionHarness({
      id: "main-newturn-1",
      usedTokens: 310_000,
      activeTurn: { turnId: "t-2" },
    });

    const deps: HandoffEngineDeps = {
      store,
      scheduler: fake.scheduler,
      midTurnTracker: tracker,
      now: fake.now,
      logger,
      getSettings: () => makeMainSettings(),
      env: {},
      thresholdEnvFile: null,
      activeTurnRecheckDelayMs: 500,
    };

    try {
      await handleAgentTurnAfter(deps, h.makeEvent("t-1"), h.paseo);
      assert.equal(h.creations.length, 0, "must not interrupt in-flight turn t-2");
      assert.equal(fake.activeTimers.size, 0, "different turnId should not schedule short timer");
      assert.equal(fake.scheduler.hasDeferredActiveTurnCheck("main-newturn-1"), true);

      // t-2 completes -> next turn.after evaluates high watermark and clears deferred state
      h.snapshot.activeTurn = null;
      h.entries.push(
        { item: { type: "user_message", text: "继续第二轮" }, seqStart: 3, seqEnd: 3, turnId: "t-2", timestamp: "2026-12-17T00:00:02.000Z" },
        { item: { type: "assistant_message", text: "第二轮完成，继续推进。" }, seqStart: 4, seqEnd: 4, turnId: "t-2", timestamp: "2026-12-17T00:00:03.000Z" },
      );
      await handleAgentTurnAfter(deps, h.makeEvent("t-2"), h.paseo);
      assert.equal(h.creations.length, 1);
      assert.equal(fake.scheduler.hasDeferredActiveTurnCheck("main-newturn-1"), false);

      // Subsequent idle agent_update must not duplicate handoff
      await handleAgentUpdateForMidTurn(deps, { kind: "upsert", agent: h.snapshot }, h.paseo, tracker);
      assert.equal(h.creations.length, 1);
    } finally {
      fake.scheduler.dispose();
    }
  });

  it("deferred high-watermark check completes via idle agent_update and subsequent turn.after does not duplicate handoff", async () => {
    const dir = await makeTempDir("ch-race-b-idle-");
    const store = new HandoffStateStore(dir);
    const tracker = new MidTurnHandoffTracker();
    const fake = makeFakeScheduler();
    const { logger } = makeLoggerCapture();
    const h = makeSessionHarness({
      id: "main-idle-1",
      usedTokens: 315_000,
      activeTurn: { turnId: "t-2" },
      status: "running",
    });

    const deps: HandoffEngineDeps = {
      store,
      scheduler: fake.scheduler,
      midTurnTracker: tracker,
      now: fake.now,
      logger,
      getSettings: () => makeMainSettings(),
      env: {},
      thresholdEnvFile: null,
    };

    try {
      await handleAgentTurnAfter(deps, h.makeEvent("t-1"), h.paseo);
      assert.equal(h.creations.length, 0);
      assert.equal(fake.scheduler.hasDeferredActiveTurnCheck("main-idle-1"), true);

      // Turn t-2 finishes and agent transitions to idle via agent_update
      h.snapshot.activeTurn = null;
      h.snapshot.status = "idle";
      h.entries.push(
        { item: { type: "user_message", text: "新回合输入" }, seqStart: 3, seqEnd: 3, turnId: "t-2", timestamp: "2026-12-17T00:00:02.000Z" },
        { item: { type: "assistant_message", text: "新回合完成。" }, seqStart: 4, seqEnd: 4, turnId: "t-2", timestamp: "2026-12-17T00:00:03.000Z" },
      );
      await handleAgentUpdateForMidTurn(deps, { kind: "upsert", agent: h.snapshot }, h.paseo, tracker);
      assert.equal(h.creations.length, 1, "idle agent_update should complete deferred high-watermark check");
      assert.equal(fake.scheduler.hasDeferredActiveTurnCheck("main-idle-1"), false);

      // Late turn.after for t-2 must NOT create a duplicate successor
      await handleAgentTurnAfter(deps, h.makeEvent("t-2"), h.paseo);
      assert.equal(h.creations.length, 1, "must not duplicate handoff on subsequent turn.after");
    } finally {
      fake.scheduler.dispose();
    }
  });

  it("preserves stale completed tail guard when a newer turn finishes before 1-shot recheck fires", async () => {
    const dir = await makeTempDir("ch-race-b-stale-");
    const store = new HandoffStateStore(dir);
    const fake = makeFakeScheduler();
    const { logs, logger } = makeLoggerCapture();
    const h = makeSessionHarness({
      id: "main-stale-recheck",
      usedTokens: 310_000,
      activeTurn: { turnId: "t-1" },
    });

    const deps: HandoffEngineDeps = {
      store,
      scheduler: fake.scheduler,
      now: fake.now,
      logger,
      getSettings: () => makeMainSettings(),
      env: {},
      thresholdEnvFile: null,
      activeTurnRecheckDelayMs: 500,
    };

    try {
      await handleAgentTurnAfter(deps, h.makeEvent("t-1"), h.paseo);
      assert.equal(fake.activeTimers.size, 1);

      // Before t-1's recheck fires, t-2 completes and advances the tail
      h.snapshot.activeTurn = null;
      h.entries.push(
        { item: { type: "user_message", text: "t2" }, seqStart: 3, seqEnd: 3, turnId: "t-2", timestamp: "2026-12-17T00:00:02.000Z" },
        { item: { type: "assistant_message", text: "t2 done" }, seqStart: 4, seqEnd: 4, turnId: "t-2", timestamp: "2026-12-17T00:00:03.000Z" },
      );
      await fake.fireNextTimer();
      assert.equal(h.creations.length, 0, "stale t-1 recheck must not fire handoff when tail moved to t-2");
      assert.ok(logs.info.some((line) => line.includes("tailPage 最新有效回合为 t-2")));
    } finally {
      fake.scheduler.dispose();
    }
  });

  it("dispose() and handleAgentArchiveAfter() cancel pending activeTurn recheck timers and clear deferred checks", async () => {
    // Subcase A: dispose()
    const dirA = await makeTempDir("ch-race-b-dispose-");
    const storeA = new HandoffStateStore(dirA);
    const fakeA = makeFakeScheduler();
    const hA = makeSessionHarness({ id: "main-dispose-1", usedTokens: 310_000, activeTurn: { turnId: "t-1" } });
    const depsA: HandoffEngineDeps = {
      store: storeA,
      scheduler: fakeA.scheduler,
      now: fakeA.now,
      logger: makeLoggerCapture().logger,
      getSettings: () => makeMainSettings(),
      env: {},
      thresholdEnvFile: null,
      activeTurnRecheckDelayMs: 500,
    };

    await handleAgentTurnAfter(depsA, hA.makeEvent("t-1"), hA.paseo);
    assert.equal(fakeA.activeTimers.size, 1);
    assert.equal(fakeA.scheduler.hasActiveTurnRecheck("main-dispose-1"), true);
    fakeA.scheduler.dispose();
    assert.equal(fakeA.activeTimers.size, 0, "dispose() must cancel pending activeTurn recheck timer");
    assert.equal(fakeA.scheduler.activeTurnRecheckSize(), 0);
    assert.equal(fakeA.clearedHandles.length, 1);

    // Subcase B: handleAgentArchiveAfter()
    const dirB = await makeTempDir("ch-race-b-archive-cleanup-");
    const storeB = new HandoffStateStore(dirB);
    const fakeB = makeFakeScheduler();
    const hB = makeSessionHarness({ id: "main-archive-cleanup-1", usedTokens: 310_000, activeTurn: { turnId: "t-1" } });
    const depsB: HandoffEngineDeps = {
      store: storeB,
      scheduler: fakeB.scheduler,
      now: fakeB.now,
      logger: makeLoggerCapture().logger,
      getSettings: () => makeMainSettings(),
      env: {},
      thresholdEnvFile: null,
      activeTurnRecheckDelayMs: 500,
    };

    try {
      await handleAgentTurnAfter(depsB, hB.makeEvent("t-1"), hB.paseo);
      fakeB.scheduler.markDeferredActiveTurnCheck("main-archive-cleanup-1", {
        event: hB.makeEvent("t-1"),
        recordedAtMs: fakeB.now().getTime(),
      });
      assert.equal(fakeB.activeTimers.size, 1);

      await handleAgentArchiveAfter(depsB, "main-archive-cleanup-1");
      assert.equal(fakeB.activeTimers.size, 0, "handleAgentArchiveAfter must cancel activeTurn recheck timer");
      assert.equal(fakeB.scheduler.hasActiveTurnRecheck("main-archive-cleanup-1"), false);
      assert.equal(fakeB.scheduler.hasDeferredActiveTurnCheck("main-archive-cleanup-1"), false);
      assert.equal(fakeB.clearedHandles.length, 1);
    } finally {
      fakeB.scheduler.dispose();
    }
  });
});

describe("R2: automatic handoff lifecycle", () => {
  async function setup(id: string, usedTokens = 310_000) {
    const dir = await makeTempDir("ch-r2-");
    const store = new HandoffStateStore(dir);
    const ledgerStore = new ConstraintLedgerStore(dir);
    const fake = makeFakeScheduler();
    const tracker = new MidTurnHandoffTracker();
    const { logger, logs } = makeLoggerCapture();
    const h = makeSessionHarness({ id, usedTokens });
    const ref = h.paseo.agents.ref;
    const source = ref(id);
    h.paseo.agents.ref = key => key === id ? source : ref(key);
    const deps: HandoffEngineDeps = {
      store, ledgerStore, scheduler: fake.scheduler, now: fake.now, midTurnTracker: tracker, logger,
      getSettings: () => makeMainSettings({ archiveOldMainOnHandoff: true, archiveDelayMinutes: 0 }),
      env: {}, thresholdEnvFile: null,
    };
    const turn = (tid = "t-1", outcome?: TurnAfterEvent["outcome"]) =>
      handleAgentTurnAfter(deps, h.makeEvent(tid, outcome), h.paseo);
    const idle = () => handleAgentUpdateForMidTurn(deps, { kind: "upsert", agent: h.snapshot }, h.paseo, tracker);
    const deferred = () => fake.scheduler.hasDeferredActiveTurnCheck(id);
    const startSecond = async () => {
      h.snapshot.activeTurn = { turnId: "t-2" };
      await turn();
      assert.equal(deferred(), true);
      h.snapshot.activeTurn = null;
      h.entries.push({ item: { type: "user_message", text: "取消" }, seqStart: 3, turnId: "t-2", timestamp: fake.now().toISOString() });
    };
    return { ...h, ...fake, deps, store, ledgerStore, logs, tracker, source, turn, idle, deferred, startSecond };
  }

  it("A1 cold prepared skips archived and missing refs", async () => {
    for (const kind of ["archived", "missing", "unknown"]) {
      const h = await setup(kind);
      await prepareSwitch(h.store, kind);
      h.source.current = () => null;
      let reads = 0;
      h.source.refresh = async () => {
        reads++;
        if (kind === "unknown") throw new Error("Unknown agent 'unknown'");
        return kind === "missing" ? null : { agent: { ...h.snapshot, archivedAt: h.now().toISOString() } };
      };
      await restorePendingArchives(h.deps, h.paseo);
      assert.equal(reads, 1);
      assert.equal(h.getAppendCalls(), 0);
      assert.equal(h.logs.warn.length, 0);
      if (kind === "unknown") assert.equal(h.logs.debug.length, 1);
      h.scheduler.dispose();
    }
  });

  it("P2 archived metadata failure warns", async () => {
    const h = await setup("metadata");
    await prepareSwitch(h.store, h.snapshot.id);
    h.source.timeline.append = async () => { throw new Error("failed to read archived metadata"); };
    await restorePendingArchives(h.deps, h.paseo);
    assert.match(h.logs.warn.join(" "), /failed to read archived metadata/);
    assert.equal(h.logs.debug.length, 0);
  });

  it("B1 canceled successor never arms archive in either order", async () => {
    for (const idleFirst of [true, false]) {
      const h = await setup("succ", 3_000);
      await h.store.upsertPendingArchive({ oldAgentId: "old", successorId: "succ", dueAt: null,
        delayMinutes: 10, createdAt: h.now().toISOString() });
      await h.startSecond();
      const cancel = () => h.turn("t-2", { kind: "canceled", reason: "interrupted" });
      for (const step of idleFirst ? [h.idle, cancel] : [cancel, h.idle]) {
        await step();
        assert.equal((await h.store.getPendingArchive("old"))?.dueAt, null);
      }
      assert.equal(h.appended.length, 0);
      assert.equal(h.activeTimers.size, 0);
      assert.equal(h.deferred(), false);
    }
  });

  it("B2 active turn during extraction blocks create", async () => {
    const h = await setup("extract");
    const read = h.source.timeline.refetch;
    h.source.timeline.refetch = async req => {
      if (req?.projection === "projected") h.snapshot.activeTurn = { turnId: "t-2" };
      return read(req);
    };
    await h.turn();
    assert.equal(h.creations.length, 0);
    assert.equal(h.sent.length, 0);
    assert.deepEqual(h.archived, []);
    assert.equal(h.deferred(), true);
  });

  it("B2 changed tail or route during extraction blocks create", async () => {
    for (const kind of ["tail", "route"]) {
      const h = await setup(kind);
      const read = h.source.timeline.refetch;
      h.source.timeline.refetch = async req => {
        if (req?.projection === "projected" && h.entries.length === 2) {
          if (kind === "route") h.deps.hasActiveModelRouteSwitch = () => true;
          else h.entries.push({ item: { type: "user_message", text: "new" }, seqStart: 3, turnId: "t-2",
            timestamp: h.now().toISOString() });
        }
        return read(req);
      };
      await h.turn();
      assert.equal(h.creations.length, 0);
      assert.equal(h.sent.length, 0);
      assert.deepEqual(h.archived, []);
    }
  });

  it("B2 new turn before send cleans orphan and permits recheck", async () => {
    const h = await setup("send");
    const commit = h.store.commitHandoffCreated.bind(h.store);
    h.store.commitHandoffCreated = async params => {
      const result = await commit(params);
      h.snapshot.activeTurn = { turnId: "t-2" };
      return result;
    };
    await h.turn();
    assert.equal(h.creations.length, 1);
    assert.equal(h.sent.length, 0);
    assert.deepEqual(h.archived, ["succ-1"]);
    assert.equal(h.deferred(), true);
    assert.equal((await h.store.getAgentState("send")).handoffDone, false);
  });

  it("B2 active source after send prevents immediate archive", async () => {
    const h = await setup("archive");
    h.source.timeline.append = async () => { h.snapshot.activeTurn = { turnId: "t-2" }; };
    await h.turn();
    assert.equal(h.sent.length, 1);
    assert.deepEqual(h.archived, []);
    assert.equal(h.deferred(), true);
  });

  it("N1 immediate archive preserves parent and successor notices", async () => {
    for (const event of ["upsert", "remove", "archive.after"]) {
      const h = await setup("child");
      h.deps.getSettings = () => makeMainSettings({ archiveOldSubagentOnHandoff: true, archiveDelayMinutes: 0 });
      h.snapshot.labels = { "paseo.parent-agent-id": "parent" };
      const ref = h.paseo.agents.ref;
      const successor = ref("succ-1");
      h.paseo.agents.ref = id => id === "succ-1" ? successor : ref(id);
      const incoming: unknown[] = [];
      successor.timeline.append = async item => { incoming.push(item.data); };
      const archive = h.source.archive;
      h.source.archive = async () => {
        await archive();
        if (event === "archive.after") {
          h.ledgerStore.markArchived("child");
          await handleAgentArchiveAfter(h.deps, "child");
        } else {
          await handleAgentUpdateForMidTurn(h.deps, event === "remove"
            ? { kind: "remove", agentId: "child" } : { kind: "upsert", agent: h.snapshot }, h.paseo, h.tracker);
        }
      };
      await h.turn();
      assert.deepEqual(h.archived, ["child"], event);
      assert.deepEqual(h.sent.map(m => m.id), ["succ-1", "parent"], event);
      assert.equal(incoming.length, 1, event);
      const notice = handoffNoticeDataSchema.parse(incoming[0]);
      assert.equal(notice.direction, "incoming", event);
      assert.equal(notice.archivedOld, true, event);
    }
  });

  it("N2 lost receipt keeps one successor across a high-water t2", async () => {
    const h = await setup("timeout");
    const ref = h.paseo.agents.ref;
    const successor = ref("succ-1");
    h.paseo.agents.ref = id => id === "succ-1" ? successor : ref(id);
    let cancels = 0;
    h.deps.cancelAgent = async () => { cancels++; };
    h.source.cancel = async () => { cancels++; };
    const send = successor.send;
    const receipts: Array<string | undefined> = [];
    successor.send = async (text, opts) => {
      receipts.push(opts?.messageId);
      // 宿主已接受，后续同一 messageId 只返回回执，不重复启动。
      if (receipts.length > 1) return;
      await send(text, opts);
      successor.refresh = async () => ({ agent: { ...successor.current()!, activeTurn: { turnId: "running" } } });
      h.snapshot.activeTurn = { turnId: "t-2" };
      throw new Error("receipt timeout");
    };
    await h.turn();
    const state = await h.store.getAgentState("timeout");
    assert.equal(h.deferred(), true);
    assert.equal(receipts.length, 1);
    assert.deepEqual(h.archived, []);
    assert.deepEqual(h.snapshot.activeTurn, { turnId: "t-2" });
    h.snapshot.activeTurn = null;
    h.entries.push({ item: { type: "assistant_message", text: "继续" }, seqStart: 3, turnId: "t-2",
      timestamp: h.now().toISOString() });
    await h.turn("t-2");
    await h.idle();
    assert.equal(h.creations.length, 1);
    assert.deepEqual(h.sent.map(m => m.id), ["succ-1"]);
    assert.equal(cancels, 0);
    assert.equal(state.handoffDone, true);
    assert.equal(state.pendingInitialPrompt?.successorId, "succ-1");
    assert.equal(state.pendingInitialPrompt?.messageId, "context-handoff-init:timeout:t-1");
    assert.deepEqual([...new Set(receipts)], [state.pendingInitialPrompt.messageId]);
  });

  it("C1 explicit live restore reopens same ID", async () => {
    const h = await setup("restore");
    h.snapshot.archivedAt = h.now().toISOString();
    h.ledgerStore.markArchived("restore");
    await handleAgentArchiveAfter(h.deps, "restore");
    h.snapshot.archivedAt = null;
    await h.turn();
    assert.equal(h.creations.length, 0);
    await h.idle();
    assert.equal(h.ledgerStore.isArchived("restore"), false);
    await h.turn();
    assert.equal(h.creations.length, 1);
    assert.equal(h.sent.length, 1);
  });

  it("C2 quota and 504 consume deferred once", async () => {
    for (const quota of [true, false]) {
      const h = await setup("terminal");
      let probes = 0;
      h.deps.probeControlCenter = async () => { probes++; return true; };
      await h.startSecond();
      h.entries.push({ item: { type: "assistant_message", text: quota ? "Error: insufficient_quota" : "⚠ 504 Gateway Timeout" },
        seqStart: 4, turnId: "t-2", timestamp: h.now().toISOString() });
      await h.turn("t-2");
      assert.equal(h.deferred(), false);
      await h.idle();
      await h.idle();
      assert.equal(h.appended.length, quota ? 1 : 0);
      if (quota) assert.match(h.appended[0]!.id, /usage-limit-terminal-t-2$/);
      assert.equal(probes, quota ? 1 : 0);
      assert.equal(h.creations.length, 0);
    }
  });

  it("C2 idle before turn.after probes and appends quota once", async () => {
    const h = await setup("terminal", 350_000);
    let probes = 0;
    h.deps.probeControlCenter = async () => { probes++; return true; };
    await h.startSecond();
    h.entries.push({ item: { type: "assistant_message", text: "Error: insufficient_quota" },
      seqStart: 4, turnId: "t-2", timestamp: h.now().toISOString() });
    await h.idle();
    assert.equal(probes, 1);
    await h.turn("t-2");
    await h.idle();
    assert.equal(h.deferred(), false);
    assert.equal(probes, 1);
    assert.deepEqual(h.appended.map(item => item.id), ["context-handoff-usage-limit-terminal-t-2"]);
    assert.equal(h.creations.length, 0);
    assert.deepEqual(h.sent, []);
  });

  it("C3 dispose during timer tail scan cancels work", async () => {
    const h = await setup("dispose");
    h.snapshot.activeTurn = { turnId: "t-1" };
    await h.turn();
    h.snapshot.activeTurn = null;
    const read = h.source.timeline.refetch;
    h.source.timeline.refetch = async req => {
      const page = await read(req);
      h.scheduler.dispose();
      return page;
    };
    assert.equal(await h.fireNextTimer(), 500);
    assert.equal(h.scheduler.isDisposed(), true);
    assert.equal(h.creations.length, 0);
    assert.equal(h.sent.length, 0);
    assert.deepEqual(h.archived, []);
    assert.equal(h.deferred(), false);
  });

  it("C3 remove during refresh invalidates both writebacks", async () => {
    for (const turnId of ["t-1", "t-2"]) {
      const h = await setup("remove");
      h.source.refresh = async () => {
        const agent = { ...h.snapshot, activeTurn: { turnId } };
        await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: agent.id }, h.paseo, h.tracker);
        return { agent };
      };
      await h.turn();
      assert.equal(h.deferred(), false);
      assert.equal(h.activeTimers.size, 0);
      assert.equal(h.creations.length, 0);
    }
  });

  it("C3 remove during create only reclaims orphan", async () => {
    const h = await setup("creating");
    const workspace = h.paseo.workspaces.ref("ws-1");
    h.paseo.workspaces.ref = () => workspace;
    const create = workspace.agents.create;
    let writes = 0;
    workspace.agents.create = async opts => {
      const result = await create(opts);
      await handleAgentUpdateForMidTurn(h.deps, { kind: "remove", agentId: h.snapshot.id }, h.paseo, h.tracker);
      const update = h.store.updateAgentState.bind(h.store);
      h.store.updateAgentState = (...args) => { writes++; return update(...args); };
      return result;
    };
    await h.turn();
    assert.equal(writes, 0);
    assert.equal(h.sent.length, 0);
    assert.deepEqual(h.archived, ["succ-1"]);
    assert.equal(h.deferred(), false);
    assert.equal(h.activeTimers.size, 0);
  });

  it("C3 dispose during quota probe blocks card", async () => {
    const h = await setup("quota");
    await h.startSecond();
    h.entries.push({ item: { type: "assistant_message", text: "Error: insufficient_quota" },
      seqStart: 4, turnId: "t-2", timestamp: h.now().toISOString() });
    h.deps.probeControlCenter = async () => { h.scheduler.dispose(); return true; };
    await h.turn("t-2");
    assert.equal(h.scheduler.isDisposed(), true);
    assert.equal(h.appended.length, 0);
  });

  it("C4 single idle during stale refresh completes handoff", async () => {
    const h = await setup("stale");
    h.snapshot.activeTurn = { turnId: "t-1" };
    await h.turn();
    const refresh = h.source.refresh;
    let idleCount = 0;
    h.source.refresh = async () => {
      const result = await refresh();
      if (!idleCount) {
        idleCount++;
        h.snapshot.activeTurn = null;
        await h.idle();
      }
      return result;
    };
    assert.equal(await h.fireNextTimer(), 500);
    assert.equal(idleCount, 1);
    assert.equal(h.creations.length, 1);
    assert.equal(h.sent.length, 1);
    assert.deepEqual(h.archived, ["stale"]);
    assert.equal(h.activeTimers.size, 0);
    assert.equal(h.deferred(), false);
  });
});
