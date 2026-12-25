import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { TimelineEntryLike } from "../server/extractor";
import {
  ArchiveScheduler,
  executeSilentInPlaceHandoff,
  handleAgentTurnAfter,
  MidTurnHandoffTracker,
  restorePendingArchives,
  type AgentSnapshotLike,
  type HandoffEngineDeps,
  type PaseoServerLike,
  type TurnAfterEvent,
} from "../server/handoff-engine";
import { ModelRouter, type LocalSwitchClientLike } from "../server/model-router";
import { HandoffStateStore, type PendingSilentInPlaceRecord } from "../server/state";
import { contextHandoffSettingsSchema, DEFAULT_SETTINGS } from "../shared/settings";
import { HANDOFF_NOTICE_KIND, IN_PLACE_HANDOFF_NOTICE_KIND } from "../shared/timeline";

async function fileExists(filePath: string): Promise<boolean> {
  return access(filePath).then(
    () => true,
    () => false,
  );
}

function makeEntry(
  seq: number,
  turnId: string,
  item: Record<string, unknown>,
  timestamp = "2026-12-25T10:00:00.000Z",
): TimelineEntryLike {
  return { seqStart: seq, seqEnd: seq, turnId, timestamp, item: item as TimelineEntryLike["item"] };
}

async function createProjectlessFallbackFixture(
  t: TestContext,
  opts: {
    parentServerId?: string;
    successorFallbackMode?: "ok" | "null" | "wrong-workspace" | "wrong-parent" | "wrong-mode";
    parentFallbackMode?: "ok" | "null-on-notify" | "held-on-notify";
  } = {},
) {
  const dir = await mkdtemp(path.join(tmpdir(), "ch-b3-projectless-"));
  let nowMs = Date.parse("2026-12-25T10:00:00.000Z");
  const now = () => new Date(nowMs);
  const timers = new Map<() => void, number>();
  const scheduler = new ArchiveScheduler({
    now,
    setTimeoutFn: (fn, delay) => {
      timers.set(fn, delay);
      return fn;
    },
    clearTimeoutFn: (h) => timers.delete(h as () => void),
  });
  const settings = contextHandoffSettingsSchema.parse({
    enabled: true,
    mainHandoffStrategy: "auto",
    subHandoffStrategy: "auto",
    subHandoffTokens: 230_000,
    subCompactTokens: 250_000,
    archiveOldSubagentOnHandoff: false,
    archiveDelayMinutes: -1,
  });

  const sourceSnap: AgentSnapshotLike = {
    id: "sub-projless",
    title: "[rd] 无项目子会话",
    provider: "antigravity",
    model: "gemini-4-neon",
    currentModeId: "full-access",
    thinkingOptionId: "xhigh",
    effectiveThinkingOptionId: "xhigh",
    cwd: dir,
    workspaceId: "ws-projectless-1",
    parentAgentId: "parent-projless",
    persistence: { sessionId: "sess-sub-1" },
    runtimeInfo: { sessionId: "sess-sub-1" },
    status: "idle",
    activeTurn: null,
    archivedAt: null,
    lastUsage: { contextWindowUsedTokens: 238_809 },
    labels: { "paseo.session-role": "subagent", "paseo.parent-agent-id": "parent-projless" },
  };
  const parentSnap: AgentSnapshotLike = {
    id: "parent-projless",
    title: "[led] 无项目父会话",
    provider: "antigravity",
    model: "gemini-4-neon",
    currentModeId: "full-access",
    thinkingOptionId: "xhigh",
    effectiveThinkingOptionId: "xhigh",
    cwd: dir,
    workspaceId: "ws-projectless-1",
    parentAgentId: null,
    persistence: { sessionId: "sess-parent-1" },
    status: "idle",
    activeTurn: null,
    archivedAt: null,
    lastUsage: { contextWindowUsedTokens: 50_000 },
    labels: { "paseo.session-role": "main" },
  };

  let successorSnap: AgentSnapshotLike | null = null;
  let createCalls = 0;
  let fetchReads = 0;
  let parentNotifyCount = 0;
  const deliveries: Array<{ id: string; text: string; messageId?: string }> = [];
  const successorAppends: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const sourceNotices: Array<{ kind: string; data: Record<string, unknown> }> = [];
  let createdPhasePassed = false;

  const entries: TimelineEntryLike[] = [
    makeEntry(1, "turn-1", { type: "user_message", text: "继续修复并保留断点", sourceAgentId: "parent-projless" }),
    makeEntry(2, "turn-1", {
      type: "assistant_message",
      text: "已完成前两步，剩余实施尚未完成，待自动接力继续修复。",
    }),
  ];

  const makeAgentRef = (id: string) => {
    const serverId = id === "parent-projless" ? (opts.parentServerId ?? "srv-b3") : "srv-b3";
    return {
      address: { serverId, agentId: id },
      id,
      archivedAt: null,
      activeTurn: null,
      lastUsage: id === "sub-projless" ? sourceSnap.lastUsage : null,
      // 模拟无项目工作区下宿主直取快照全为空（source / parent / successor 三方全空）。
      current: () => null,
      refresh: async () => null,
      queue: {
        list: async () => {
          if (id === "parent-projless" && createdPhasePassed && opts.parentFallbackMode === "held-on-notify") {
            return { held: true, items: [] };
          }
          return { held: false, items: [] };
        },
      },
      timeline: {
        refetch: async () => {
          if (id === "sub-projless") return { epoch: "ep-1", entries: [...entries], hasOlder: false };
          return { epoch: "ep-succ", entries: [], hasOlder: false };
        },
        append: async (item: { kind: string; data: Record<string, unknown> }) => {
          if (id === "sub-projless") sourceNotices.push(item);
          if (id === "succ-projless") successorAppends.push(item);
        },
      },
      send: async (text: string, sendOpts?: { messageId?: string }) => {
        deliveries.push({ id, text, messageId: sendOpts?.messageId });
        if (id === "succ-projless") createdPhasePassed = true;
        if (id === "parent-projless") parentNotifyCount += 1;
        return { messageId: sendOpts?.messageId ?? `m-${deliveries.length}` };
      },
      archive: async () => ({}),
    };
  };

  const createAgent = async (createOpts: {
    title?: string;
    labels?: Record<string, string>;
    parent?: string;
    config: { provider: string; modeId?: string; thinkingOptionId?: string };
  }) => {
    createCalls += 1;
    const [provider, model] = createOpts.config.provider.split("/");
    successorSnap = {
      id: "succ-projless",
      title: createOpts.title ?? "[Handoff] 后继",
      provider,
      model,
      currentModeId: createOpts.config.modeId ?? null,
      thinkingOptionId: createOpts.config.thinkingOptionId ?? null,
      effectiveThinkingOptionId: createOpts.config.thinkingOptionId ?? null,
      cwd: dir,
      workspaceId: "ws-projectless-1",
      parentAgentId: createOpts.parent ?? null,
      persistence: { sessionId: "sess-succ-1" },
      status: "idle",
      activeTurn: null,
      archivedAt: null,
      lastUsage: { contextWindowUsedTokens: 0 },
      labels: createOpts.labels ?? {},
    };
    return { id: "succ-projless" };
  };

  const paseo = {
    providers: {
      // 目标配对 Provider 不可用 -> 在 RPC 发出前安全走 auto 降级新建。
      listAvailable: async () => ({ providers: [{ provider: "antigravity", available: true }] }),
    },
    agents: {
      ref: makeAgentRef,
      create: createAgent,
    },
    workspaces: {
      ref: (wsId: string) => {
        assert.equal(wsId, "ws-projectless-1");
        return { agents: { create: createAgent } };
      },
    },
  } as unknown as PaseoServerLike;

  const client: LocalSwitchClientLike = {
    async connect() {},
    async fetchAgent(id: string) {
      fetchReads += 1;
      if (id === "sub-projless") return { agent: { ...sourceSnap } };
      if (id === "parent-projless") {
        if (createdPhasePassed && opts.parentFallbackMode === "null-on-notify") return null;
        return { agent: { ...parentSnap } };
      }
      if (id === "succ-projless" && successorSnap) {
        if (opts.successorFallbackMode === "null") return null;
        if (opts.successorFallbackMode === "wrong-workspace") {
          return { agent: { ...successorSnap, workspaceId: "ws-other" } };
        }
        if (opts.successorFallbackMode === "wrong-parent") {
          return { agent: { ...successorSnap, parentAgentId: "other-parent" } };
        }
        if (opts.successorFallbackMode === "wrong-mode") {
          return { agent: { ...successorSnap, currentModeId: "default" } };
        }
        return { agent: { ...successorSnap } };
      }
      return null;
    },
    async switchAgentProvider() {
      throw new Error("should not call switchAgentProvider in fallback test");
    },
    async close() {},
  };

  const store = new HandoffStateStore(dir);
  const router = new ModelRouter({
    store,
    getSettings: () => settings,
    getCachedSettings: () => settings,
    now,
    paseoHome: dir,
    env: {},
    thresholdEnvFile: null,
    createSwitchClient: () => client,
  });
  const deps: HandoffEngineDeps = {
    store,
    scheduler,
    midTurnTracker: new MidTurnHandoffTracker(),
    getSettings: () => settings,
    now,
    env: {},
    thresholdEnvFile: null,
    inPlaceCompactPollIntervalMs: 10,
    inPlaceCompactTimeoutMs: 5_000,
    fetchSwitchAgent: (id) => router.fetchSwitchAgent(id),
    executeInPlaceSwitch: (...args) => router.executeInPlaceHandoffSwitch(...args),
    hasActiveModelRouteSwitch: (id) => router.hasPendingSwitch(id),
  };

  const event: TurnAfterEvent = {
    agent: {
      id: "sub-projless",
      provider: "antigravity",
      title: sourceSnap.title,
      cwd: dir,
      workspaceId: "ws-projectless-1",
      parentAgentId: "parent-projless",
      labels: sourceSnap.labels,
      background: false,
      metadata: {},
    },
    turnId: "turn-1",
    outcome: { kind: "completed" },
  };

  t.after(async () => {
    scheduler.dispose();
    router.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  return {
    deps,
    store,
    paseo,
    event,
    deliveries,
    successorAppends,
    sourceNotices,
    getCounts: () => ({ createCalls, fetchReads, parentNotifyCount }),
    tickAll: async () => {
      while (timers.size > 0) {
        const [fn, delay] = [...timers][0]!;
        timers.delete(fn);
        nowMs += delay;
        await fn();
      }
    },
  };
}

function makePendingSilent(tmpDir: string, agentId: string, sourceTurnId: string, convId: string): PendingSilentInPlaceRecord {
  return {
    mode: "native_switch",
    strategy: "auto",
    sourceTurnId,
    sourceSessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: convId } })}`,
    sourceProvider: "antigravity",
    sourceModel: "gemini-4-neon",
    sourceModeId: "full-access",
    sourceThinkingOptionId: "xhigh",
    sourceRequestedThinkingOptionId: "xhigh",
    targetProvider: "better-paseo-antigravity",
    targetModel: "gemini-4-neon",
    targetModeId: "full-access",
    targetThinkingOptionId: "xhigh",
    resolvedProviderModel: "better-paseo-antigravity/gemini-4-neon",
    usedTokens: 310_000,
    handoffThreshold: 250_000,
    handoffFilePath: path.join(tmpDir, `handoff-${sourceTurnId}.md`),
    fullTranscriptPath: null,
    resumePrompt: `交接摘要 (${sourceTurnId})`,
    compactMessageId: `context-handoff-compact:${agentId}:${sourceTurnId}`,
    resumeMessageId: `context-handoff-resume:${agentId}:${sourceTurnId}`,
    baselineCursor: { epoch: "ep-1", seq: 10 },
    createdAt: "2026-12-25T10:00:00.000Z",
  };
}

async function createSilentFixture(
  t: TestContext,
  opts: {
    agentId?: string;
    sourceTurnId?: string;
    convId?: string;
    addressMode?: "ok" | "throw" | "missing";
    serverId?: string;
    userMessage?: string;
    availableProviders?: Array<{ provider: string; available: boolean }>;
    snapshotOverrides?: Partial<AgentSnapshotLike>;
  } = {},
) {
  const tmpDir = await mkdtemp(path.join(tmpdir(), "ch-b3-silent-"));
  const agentId = opts.agentId ?? "main-b3";
  const sourceTurnId = opts.sourceTurnId ?? "turn-1";
  const convId = opts.convId ?? "11111111-2222-3333-4444-555555555555";
  const nowMs = Date.parse("2026-12-25T10:05:00.000Z");
  const now = () => new Date(nowMs);
  const store = new HandoffStateStore(tmpDir);
  const scheduler = new ArchiveScheduler({ now });
  const pending = makePendingSilent(tmpDir, agentId, sourceTurnId, convId);
  const sessionId = pending.sourceSessionId!;

  const snapshot: AgentSnapshotLike = {
    id: agentId,
    title: "[led] 主控会话",
    provider: "antigravity",
    model: "gemini-4-neon",
    currentModeId: "full-access",
    thinkingOptionId: "xhigh",
    effectiveThinkingOptionId: "xhigh",
    cwd: tmpDir,
    workspaceId: "ws-1",
    status: "idle",
    archivedAt: null,
    activeTurn: null,
    lastUsage: { contextWindowUsedTokens: 0 },
    persistence: { sessionId },
    runtimeInfo: { sessionId },
    ...(opts.snapshotOverrides ?? {}),
  };

  let addressMode = opts.addressMode ?? "ok";
  let serverId = opts.serverId ?? "srv-b3-main";
  let queueHeld = false;
  let queueItems: Array<Record<string, unknown>> = [];
  const appendedItems: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const sentMessages: Array<{ text: string; opts?: Record<string, unknown> }> = [];
  const logs: Array<{ level: string; text: string }> = [];
  let stateChangeNotifications = 0;

  const paseo = {
    ...(opts.availableProviders !== undefined
      ? {
          providers: {
            listAvailable: async () => ({ providers: opts.availableProviders }),
          },
        }
      : {}),
    agents: {
      ref: (id: string) => ({
        get address() {
          if (addressMode === "throw") {
            throw new Error("Connect to a host before obtaining an agent address");
          }
          if (addressMode === "missing") return undefined;
          return { serverId, agentId: id };
        },
        id,
        archivedAt: null,
        activeTurn: null,
        lastUsage: snapshot.lastUsage,
        current: () => snapshot,
        refresh: async () => ({ agent: snapshot }),
        send: async (text: string, sendOpts?: Record<string, unknown>) => {
          sentMessages.push({ text, opts: sendOpts });
          return { messageId: `sent-${sentMessages.length}` };
        },
        timeline: {
          refetch: async () => ({
            epoch: "ep-1",
            entries: [
              makeEntry(11, "turn-hook-2", {
                type: "user_message",
                text: opts.userMessage ?? "CANARY_SECRET_USER_TEXT_9911",
              }),
            ],
            hasOlder: false,
            reset: false,
            staleCursor: false,
          }),
          append: async (item: { kind: string; data: Record<string, unknown> }) => {
            appendedItems.push(item);
          },
        },
        queue: {
          list: async () => ({ held: queueHeld, items: queueItems }),
        },
      }),
    },
  } as unknown as PaseoServerLike;

  const logger = {
    info: (...args: unknown[]) => logs.push({ level: "info", text: args.map(String).join(" ") }),
    warn: (...args: unknown[]) => logs.push({ level: "warn", text: args.map(String).join(" ") }),
    error: (...args: unknown[]) => logs.push({ level: "error", text: args.map(String).join(" ") }),
    debug: (...args: unknown[]) => logs.push({ level: "debug", text: args.map(String).join(" ") }),
  };

  t.after(async () => {
    scheduler.dispose();
    await rm(tmpDir, { recursive: true, force: true });
  });

  const writeReceipt = async (turnId = sourceTurnId, text = opts.userMessage ?? "CANARY_SECRET_USER_TEXT_9911", cid = convId) => {
    await mkdir(store.silentInterceptsDir, { recursive: true });
    await writeFile(
      store.getSilentInterceptReceiptPath(agentId),
      JSON.stringify({
        version: 1,
        agentId,
        sourceTurnId: turnId,
        conversationId: cid,
        userMessage: text,
        interceptedAtMs: nowMs - 1_000,
      }),
      "utf8",
    );
  };

  const markerPath = (cid = convId) => path.join(store.silentHooksDir, `${cid}.json`);

  return {
    tmpDir,
    agentId,
    sourceTurnId,
    convId,
    nowMs,
    now,
    store,
    scheduler,
    pending,
    paseo,
    logger,
    appendedItems,
    sentMessages,
    logs,
    writeReceipt,
    markerPath,
    getStateChangeNotifications: () => stateChangeNotifications,
    setAddressMode: (m: "ok" | "throw" | "missing") => {
      addressMode = m;
    },
    setServerId: (s: string) => {
      serverId = s;
    },
    setQueue: (held: boolean, items: Array<Record<string, unknown>>) => {
      queueHeld = held;
      queueItems = items;
    },
    makeDeps: (executeInPlaceSwitch?: HandoffEngineDeps["executeInPlaceSwitch"]): HandoffEngineDeps => ({
      store,
      scheduler,
      now,
      logger,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" }),
      onSilentHandoffStateChange: () => {
        stateChangeNotifications += 1;
      },
      executeInPlaceSwitch,
    }),
    hookTurnEvent: (): TurnAfterEvent => ({
      agent: {
        id: agentId,
        title: "[led] 主控会话",
        provider: "antigravity",
        cwd: tmpDir,
        workspaceId: "ws-1",
        parentAgentId: null,
        background: false,
        metadata: {},
      },
      turnId: "turn-hook-2",
      outcome: { kind: "canceled", reason: "hook_terminated" },
    }),
  };
}

describe("B3 项 1+2：无项目工作区降级三方快照兜底与守卫", () => {
  it("源/父/后继三方直取快照全空且公开兜底正确时，创建/首投/父通知各严格一次，重放不新增", async (t) => {
    const f = await createProjectlessFallbackFixture(t);
    await handleAgentTurnAfter(f.deps, f.event, f.paseo);
    await f.tickAll();

    const stateAfterFirst = await f.store.getAgentState("sub-projless");
    assert.ok(f.getCounts().fetchReads >= 3, "应触发多方公开兜底读取");
    assert.equal(f.getCounts().createCalls, 1);
    assert.deepEqual(
      f.deliveries.map((d) => d.id),
      ["succ-projless", "parent-projless"],
    );
    assert.equal(stateAfterFirst.handoffDone, true);
    assert.equal(stateAfterFirst.handoffTargetAgentId, "succ-projless");
    assert.equal(stateAfterFirst.nativeFallback?.phase, "sent");
    assert.equal(stateAfterFirst.nativeFallback?.parentNotice, "notified");
    assert.ok(
      f.successorAppends.some((item) => item.kind === HANDOFF_NOTICE_KIND),
      "无项目后继应成功写入反向交接通知卡片",
    );

    // 重放同一回合，确认绝不新增创建、首投或父通知。
    await handleAgentTurnAfter(f.deps, f.event, f.paseo);
    await f.tickAll();
    assert.equal(f.getCounts().createCalls, 1);
    assert.deepEqual(
      f.deliveries.map((d) => d.id),
      ["succ-projless", "parent-projless"],
    );
  });

  it("反向对照：父级宿主身份冲突时 0 创建、0 发送且不重试", async (t) => {
    const f = await createProjectlessFallbackFixture(t, { parentServerId: "srv-foreign" });
    await handleAgentTurnAfter(f.deps, f.event, f.paseo);
    await f.tickAll();
    await handleAgentTurnAfter(f.deps, f.event, f.paseo);
    await f.tickAll();

    const state = await f.store.getAgentState("sub-projless");
    assert.equal(f.getCounts().createCalls, 0);
    assert.equal(f.deliveries.length, 0);
    assert.equal(state.nativeFallback, undefined);
  });

  for (const mode of ["null", "wrong-workspace", "wrong-parent", "wrong-mode"] as const) {
    it(`反向对照：后继兜底证据不足 (${mode}) 时不投递、冻结为 blocked 且重放不重试`, async (t) => {
      const f = await createProjectlessFallbackFixture(t, { successorFallbackMode: mode });
      await handleAgentTurnAfter(f.deps, f.event, f.paseo);
      await f.tickAll();

      const state = await f.store.getAgentState("sub-projless");
      assert.equal(f.getCounts().createCalls, 1);
      assert.equal(f.deliveries.length, 0);
      assert.equal(state.nativeFallback?.phase, "blocked");

      // 重放同回合不得重试创建或补发。
      await handleAgentTurnAfter(f.deps, f.event, f.paseo);
      await f.tickAll();
      assert.equal(f.getCounts().createCalls, 1);
      assert.equal(f.deliveries.length, 0);
    });
  }

  for (const mode of ["null-on-notify", "held-on-notify"] as const) {
    it(`反向对照：父通知阶段证据不足 (${mode}) 时不向父级发送并标记 parentNotice=unknown`, async (t) => {
      const f = await createProjectlessFallbackFixture(t, { parentFallbackMode: mode });
      await handleAgentTurnAfter(f.deps, f.event, f.paseo);
      await f.tickAll();

      const state = await f.store.getAgentState("sub-projless");
      assert.equal(f.getCounts().createCalls, 1);
      assert.deepEqual(
        f.deliveries.map((d) => d.id),
        ["succ-projless"],
      );
      assert.equal(state.nativeFallback?.phase, "sent");
      assert.equal(state.nativeFallback?.parentNotice, "unknown");
    });
  }
});

describe("B3 项 3：静默入口身份缺失/已有接力冲突停止本代拦截且不重放/不改写既有记录", () => {
  it("Hook 接管遇 session.address 抛错：停止本代拦截、不重武装 marker、不自动重放、不丢原消息且不提示重投", async (t) => {
    const canary = "CANARY_SECRET_USER_TEXT_9911";
    const f = await createSilentFixture(t, { addressMode: "throw", userMessage: canary });
    await f.store.updateAgentState(f.agentId, (prev) => ({
      ...prev,
      handoffDone: false,
      handoffFilePath: "/prior/handoff.md",
      lastInPlaceHandoffTurnId: "prior-turn",
      pendingSilentInPlace: f.pending,
    }));
    // 模拟 Hook 已消费 marker 并写入回执。
    await rm(f.markerPath(), { force: true });
    await f.writeReceipt(f.sourceTurnId, canary);

    let switchCalls = 0;
    const deps = f.makeDeps(async () => {
      switchCalls += 1;
      return { ok: true, kind: "switched" } as never;
    });

    await handleAgentTurnAfter(deps, f.hookTurnEvent(), f.paseo);

    const state = await f.store.getAgentState(f.agentId);
    assert.equal(switchCalls, 0);
    assert.equal(f.sentMessages.length, 0, "严禁自动重放原消息");
    assert.equal(state.pendingSilentInPlace, undefined, "应停止本代静默拦截");
    assert.equal(await fileExists(f.markerPath()), false, "严禁重新武装 marker");
    assert.equal(await fileExists(f.store.getSilentInterceptReceiptPath(f.agentId)), false);
    // 保留原消息与人工核实信息。
    assert.equal(state.unreplayedSilentIntercept?.reason, "missing_identity");
    assert.equal(state.unreplayedSilentIntercept?.sourceTurnId, f.sourceTurnId);
    assert.equal(state.unreplayedSilentIntercept?.messages.length, 1);
    assert.equal(state.unreplayedSilentIntercept?.messages[0]?.userMessage, canary);
    // 不改写既有接力记录。
    assert.equal(state.handoffFilePath, "/prior/handoff.md");
    assert.equal(state.lastInPlaceHandoffTurnId, "prior-turn");
    assert.equal(state.inPlaceCircuitBreaker, undefined);
    // 失败可诊断且不泄露用户正文。
    const warnLogs = f.logs.filter((l) => l.level === "warn").map((l) => l.text);
    assert.ok(warnLogs.some((line) => line.includes("route_conflict") && line.includes("missing_identity")));
    assert.equal(warnLogs.some((line) => line.includes(canary)), false, "日志严禁泄露用户原消息");
    // 通知卡片仅 1 张 unconfirmed，不提示重发/立即切换，不泄露用户正文。
    const notices = f.appendedItems.filter((item) => item.kind === IN_PLACE_HANDOFF_NOTICE_KIND);
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.data.status, "unconfirmed");
    const reason = String(notices[0]?.data.reason ?? "");
    assert.ok(reason.includes("人工核实"));
    assert.equal(reason.includes("请重发消息"), false);
    assert.equal(reason.includes("立即切换"), false);
    assert.equal(reason.includes(canary), false);
  });

  for (const conflict of ["handoffTargetAgentId", "nativeFallback", "pendingInitialPrompt"] as const) {
    it(`Hook 接管遇已有接力 (${conflict})：停止拦截、不重武装、保留既有记录与原消息`, async (t) => {
      const canary = `CANARY_EXISTING_${conflict}`;
      const f = await createSilentFixture(t, { addressMode: "ok", userMessage: canary });
      await f.store.updateAgentState(f.agentId, (prev) => ({
        ...prev,
        handoffDone: false,
        handoffFilePath: "/orig/prior.md",
        lastInPlaceHandoffTurnId: "orig-turn",
        ...(conflict === "handoffTargetAgentId" ? { handoffTargetAgentId: "succ-existing-99" } : {}),
        ...(conflict === "nativeFallback"
          ? {
              nativeFallback: {
                serverId: "srv-b3-main",
                sourceTurnId: "orig-turn",
                messageId: "msg-orig",
                successorId: "succ-fb-99",
                phase: "sent" as const,
                parentNotice: "notified" as const,
                notice: {
                  role: "main" as const,
                  strategy: "auto" as const,
                  resolvedProviderModel: "better-paseo-antigravity/gemini-4-neon",
                  handoffFilePath: "/orig/prior.md",
                  preCompactTokens: 280_000,
                  sourceTurnId: "orig-turn",
                },
              },
            }
          : {}),
        ...(conflict === "pendingInitialPrompt"
          ? {
              pendingInitialPrompt: {
                successorId: "succ-init-99",
                turnId: "orig-turn",
                messageId: "init-msg-99",
                prompt: "orig prompt",
                role: "main" as const,
                parentId: null,
                rolePrefix: null,
                resolvedProviderModel: "better-paseo-antigravity/gemini-4-neon",
                usedTokens: 280_000,
                handoffFilePath: "/orig/prior.md",
                effectiveDelayMinutes: -1,
                createdAt: "2026-12-25T09:00:00.000Z",
              },
            }
          : {}),
        pendingSilentInPlace: f.pending,
      }));
      await rm(f.markerPath(), { force: true });
      await f.writeReceipt(f.sourceTurnId, canary);

      let switchCalls = 0;
      const deps = f.makeDeps(async () => {
        switchCalls += 1;
        return { ok: true, kind: "switched" } as never;
      });
      await handleAgentTurnAfter(deps, f.hookTurnEvent(), f.paseo);

      const state = await f.store.getAgentState(f.agentId);
      assert.equal(switchCalls, 0);
      assert.equal(f.sentMessages.length, 0);
      assert.equal(state.pendingSilentInPlace, undefined);
      assert.equal(await fileExists(f.markerPath()), false);
      assert.equal(state.unreplayedSilentIntercept?.reason, "existing_handoff");
      assert.equal(state.unreplayedSilentIntercept?.messages[0]?.userMessage, canary);
      assert.equal(state.handoffFilePath, "/orig/prior.md");
      assert.equal(state.lastInPlaceHandoffTurnId, "orig-turn");
      if (conflict === "handoffTargetAgentId") assert.equal(state.handoffTargetAgentId, "succ-existing-99");
      if (conflict === "nativeFallback") assert.equal(state.nativeFallback?.successorId, "succ-fb-99");
      if (conflict === "pendingInitialPrompt") assert.equal(state.pendingInitialPrompt?.successorId, "succ-init-99");
      const warnLogs = f.logs.filter((l) => l.level === "warn").map((l) => l.text);
      assert.ok(warnLogs.some((line) => line.includes("existing_handoff")));
      assert.equal(warnLogs.some((line) => line.includes(canary)), false);
    });
  }

  it("兼容 E4b-d：手动 RPC 首次与再次调用均拒绝且零切换零副作用", async (t) => {
    const f = await createSilentFixture(t, { addressMode: "throw" });
    await f.store.updateAgentState(f.agentId, (prev) => ({
      ...prev,
      handoffDone: false,
      handoffTargetAgentId: "succ-e4b",
      pendingSilentInPlace: f.pending,
    }));
    let switchCalls = 0;
    const deps = f.makeDeps(async () => {
      switchCalls += 1;
      return { ok: true, kind: "switched" } as never;
    });
    const r1 = await executeSilentInPlaceHandoff(deps, { agentId: f.agentId, expectedTurnId: f.sourceTurnId }, f.paseo);
    const r2 = await executeSilentInPlaceHandoff(deps, { agentId: f.agentId, expectedTurnId: f.sourceTurnId }, f.paseo);
    assert.equal(r1.ok, false);
    assert.equal(r1.code, "route_conflict");
    assert.equal(r2.ok, false);
    assert.equal(switchCalls, 0);
    assert.equal(f.sentMessages.length, 0);
    const state = await f.store.getAgentState(f.agentId);
    assert.equal(state.pendingSilentInPlace, undefined);
    assert.equal(state.handoffTargetAgentId, "succ-e4b");
  });
});

describe("B3 项 4：switch_rpc_rejected 正常拒绝、先结清再迟到与反向对照", () => {
  it("Hook 接管正常 switch_rpc_rejected：记录拒绝、清理同代待切/marker/回执，仅 1 张 unconfirmed 卡，不劝重发、不泄露内容，重试防重", async (t) => {
    const canary = "CANARY_REJECT_NORMAL_7721";
    const f = await createSilentFixture(t, { addressMode: "ok", userMessage: canary });
    await f.store.updateAgentState(f.agentId, (prev) => ({
      ...prev,
      handoffDone: false,
      pendingSilentInPlace: f.pending,
    }));
    await rm(f.markerPath(), { force: true });
    await f.writeReceipt(f.sourceTurnId, canary);

    let switchCalls = 0;
    const deps = f.makeDeps(async (_id, params) => {
      switchCalls += 1;
      f.setQueue(true, [{ id: params.messageId, state: "queued", held: true, providerSwitch: { provider: params.provider } }]);
      return { ok: false, kind: "uncertain", code: "switch_rpc_rejected", error: "rejected by daemon" } as never;
    });

    await handleAgentTurnAfter(deps, f.hookTurnEvent(), f.paseo);

    const state = await f.store.getAgentState(f.agentId);
    assert.equal(switchCalls, 1);
    assert.equal(state.pendingSilentInPlace, undefined);
    assert.equal(await fileExists(f.markerPath()), false);
    assert.equal(await fileExists(f.store.getSilentInterceptReceiptPath(f.agentId)), false);
    assert.equal(state.pendingInPlaceSwitch?.phase, "unconfirmed");
    assert.equal(state.pendingInPlaceSwitch?.recovery?.rpcRejected, true);
    assert.equal(state.pendingInPlaceSwitch?.recovery?.status, "paused");

    const notices = f.appendedItems.filter((item) => item.kind === IN_PLACE_HANDOFF_NOTICE_KIND);
    assert.equal(notices.length, 1, "严禁在 reviewSwitch 后追加第二张重复告警卡");
    assert.equal(notices[0]?.data.status, "unconfirmed");
    const reason = String(notices[0]?.data.reason ?? "");
    assert.equal(reason.includes("请重发消息"), false);
    assert.equal(reason.includes(canary), false);

    const allLogs = f.logs.map((l) => l.text);
    assert.ok(allLogs.some((line) => line.includes("switch_rpc_rejected")));
    assert.equal(allLogs.some((line) => line.includes(canary)), false);

    // 防重：再次手动调用必须失败且不增加切换次数。
    const retryRes = await executeSilentInPlaceHandoff(
      deps,
      { agentId: f.agentId, expectedTurnId: f.sourceTurnId },
      f.paseo,
    );
    assert.equal(retryRes.ok, false);
    assert.equal(switchCalls, 1);
  });

  it("Hook 接管先结清（superseded）再迟到 switch_rpc_rejected：解耦清理同代 pendingSilentInPlace/marker，不覆写已结清且不重复告警/不劝重发", async (t) => {
    const canary = "CANARY_LATE_SUPERSEDED_8832";
    const f = await createSilentFixture(t, { addressMode: "ok", userMessage: canary });
    await f.store.updateAgentState(f.agentId, (prev) => ({
      ...prev,
      handoffDone: false,
      pendingSilentInPlace: f.pending,
    }));
    await rm(f.markerPath(), { force: true });
    await f.writeReceipt(f.sourceTurnId, canary);

    const deps = f.makeDeps(async () => {
      const queued = (await f.store.getAgentState(f.agentId)).pendingInPlaceSwitch!;
      const consumed = await f.store.finishInPlaceSwitch(f.agentId, queued.resumeMessageId, undefined, "superseded");
      assert.equal(consumed, true);
      return { ok: false, kind: "uncertain", code: "switch_rpc_rejected", error: "late reject" } as never;
    });

    await handleAgentTurnAfter(deps, f.hookTurnEvent(), f.paseo);

    const state = await f.store.getAgentState(f.agentId);
    assert.equal(state.pendingSilentInPlace, undefined, "必须与 reconcileRejectedSwitch 解耦并清理同代待切");
    assert.equal(await fileExists(f.markerPath()), false);
    assert.equal(await fileExists(f.store.getSilentInterceptReceiptPath(f.agentId)), false);
    assert.equal(state.pendingInPlaceSwitch, undefined, "严禁重建已结清的 pendingInPlaceSwitch");
    assert.equal(state.lastSwitchReceipt?.status, "superseded", "严禁覆写已结清回执");
    const notices = f.appendedItems.filter((item) => item.kind === IN_PLACE_HANDOFF_NOTICE_KIND);
    assert.equal(notices.length, 0, "已结清后迟到拒绝不得追加重复告警或劝重发卡片");
    assert.equal(f.logs.some((l) => l.text.includes(canary)), false);
  });

  it("反向对照：新代替换后旧代迟到 switch_rpc_rejected 绝不清除新代 pendingSilentInPlace、marker、回执或 pendingInPlaceSwitch", async (t) => {
    const f = await createSilentFixture(t, { sourceTurnId: "turn-old" });
    const newConvId = "99999999-8888-7777-6666-555555555555";
    const newPending = makePendingSilent(f.tmpDir, f.agentId, "turn-new", newConvId);
    await f.store.updateAgentState(f.agentId, (prev) => ({
      ...prev,
      handoffDone: false,
      pendingSilentInPlace: f.pending,
    }));

    const deps = f.makeDeps(async () => {
      // 模拟锁外期间旧代先结清，并且已产生新代 turn-new 的 pendingSilentInPlace、marker 与新代回执。
      const oldSwitch = (await f.store.getAgentState(f.agentId)).pendingInPlaceSwitch!;
      await f.store.finishInPlaceSwitch(f.agentId, oldSwitch.resumeMessageId, undefined, "superseded");
      await f.store.updateAgentState(f.agentId, (prev) => ({
        ...prev,
        pendingSilentInPlace: newPending,
      }));
      await f.writeReceipt("turn-new", "NEW_GEN_USER_INPUT", newConvId);
      return { ok: false, kind: "uncertain", code: "switch_rpc_rejected", error: "late old gen" } as never;
    });

    const res = await executeSilentInPlaceHandoff(
      deps,
      { agentId: f.agentId, expectedTurnId: "turn-old" },
      f.paseo,
    );
    assert.equal(res.ok, false);

    const state = await f.store.getAgentState(f.agentId);
    assert.equal(state.pendingSilentInPlace?.sourceTurnId, "turn-new", "严禁清除新代 pendingSilentInPlace");
    assert.equal(await fileExists(f.store.getSilentInterceptReceiptPath(f.agentId)), true, "严禁误删新代回执");
    assert.equal(state.lastSwitchReceipt?.status, "superseded");
  });

  for (const guardMode of ["foreign-host", "disposed"] as const) {
    it(`反向对照：switch_rpc_rejected 遇到 ${guardMode} 时不得清理或覆写状态`, async (t) => {
      const f = await createSilentFixture(t, { sourceTurnId: "turn-guard" });
      await f.store.updateAgentState(f.agentId, (prev) => ({
        ...prev,
        handoffDone: false,
        pendingSilentInPlace: f.pending,
      }));
      await f.writeReceipt("turn-guard", "GUARD_MSG");

      const deps = f.makeDeps(async () => {
        if (guardMode === "foreign-host") f.setServerId("srv-other-host");
        if (guardMode === "disposed") f.scheduler.dispose();
        return { ok: false, kind: "uncertain", code: "switch_rpc_rejected", error: "late" } as never;
      });

      const res = await executeSilentInPlaceHandoff(
        deps,
        { agentId: f.agentId, expectedTurnId: "turn-guard" },
        f.paseo,
      );
      assert.equal(res.ok, false);

      const state = await f.store.getAgentState(f.agentId);
      assert.equal(state.pendingSilentInPlace?.sourceTurnId, "turn-guard", "来源不匹配或已销毁时严禁清理状态");
      assert.equal(state.pendingInPlaceSwitch?.recovery?.rpcRejected, undefined);
      assert.equal(await fileExists(f.store.getSilentInterceptReceiptPath(f.agentId)), true);
      assert.equal(f.appendedItems.length, 0);
    });
  }

  it("反向对照：其余瞬态重试（switch_busy / confirmed_failure）保持原重试计数与 marker 补写", async (t) => {
    const f = await createSilentFixture(t, { sourceTurnId: "turn-retry" });
    await f.store.updateAgentState(f.agentId, (prev) => ({
      ...prev,
      handoffDone: false,
      pendingSilentInPlace: f.pending,
    }));
    await rm(f.markerPath(), { force: true });
    await f.writeReceipt("turn-retry", "RETRY_MSG");

    const deps = f.makeDeps(async () => ({
      ok: false,
      kind: "confirmed_failure",
      code: "connect_failed",
      error: "temp offline",
    }) as never);

    await handleAgentTurnAfter(deps, f.hookTurnEvent(), f.paseo);

    const state = await f.store.getAgentState(f.agentId);
    assert.equal(state.pendingSilentInPlace?.sourceTurnId, "turn-retry");
    assert.equal(state.pendingSilentInPlace?.transientRetryCount, 1);
    assert.equal(state.pendingSilentInPlace?.retainedInterceptedMessages?.length, 1);
    assert.equal(await fileExists(f.markerPath()), true, "瞬态失败未超限仍应补写 marker");
  });
});

describe("B3 增量修正 A/D/E：普通父通知不绕过校验、native 冲突前移与 superseded 迟到保留", () => {
  it("修正 A：普通非降级恢复父 refresh 为空且公开兜底父有待批权限/队列 held 时，父 send 严格为 0", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "ch-b3-fix-a-"));
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler({ now: () => new Date("2026-12-25T10:00:00.000Z") });
    t.after(async () => {
      scheduler.dispose();
      await rm(dir, { recursive: true, force: true });
    });

    await store.updateAgentState("old-sub-a", (prev) => ({
      ...prev,
      handoffDone: true,
      handoffTargetAgentId: "succ-sub-a",
      pendingInitialPrompt: {
        successorId: "succ-sub-a",
        turnId: "t-a-1",
        messageId: "context-handoff-init:old-sub-a:t-a-1",
        prompt: "普通交接首条提示",
        role: "subagent",
        parentId: "parent-a",
        rolePrefix: "[rd]",
        resolvedProviderModel: "antigravity/gemini-4-neon",
        usedTokens: 235_000,
        handoffFilePath: path.join(dir, "handoff-a.md"),
        effectiveDelayMinutes: -1,
        createdAt: "2026-12-25T09:59:00.000Z",
      },
    }));

    const oldSnap: AgentSnapshotLike = {
      id: "old-sub-a",
      title: "[rd] 旧子会话",
      provider: "antigravity",
      model: "gemini-4-neon",
      currentModeId: "full-access",
      cwd: dir,
      workspaceId: "ws-a",
      parentAgentId: "parent-a",
      status: "idle",
      activeTurn: null,
      archivedAt: null,
      lastUsage: { contextWindowUsedTokens: 235_000 },
    };
    const succSnap: AgentSnapshotLike = {
      ...oldSnap,
      id: "succ-sub-a",
      title: "[Handoff] 后继",
      lastUsage: { contextWindowUsedTokens: 0 },
    };
    const parentFallbackSnap: AgentSnapshotLike = {
      ...oldSnap,
      id: "parent-a",
      parentAgentId: null,
      pendingPermissions: { req1: { id: "req1" } },
    };

    const sends: Array<{ id: string; text: string }> = [];
    let parentFallbackReadsDuringNotify = 0;
    const paseo = {
      agents: {
        ref: (id: string) => ({
          id,
          archivedAt: null,
          activeTurn: null,
          lastUsage: id === "old-sub-a" ? oldSnap.lastUsage : null,
          current: () => (id === "old-sub-a" ? oldSnap : id === "succ-sub-a" ? succSnap : null),
          refresh: async () =>
            id === "old-sub-a" ? { agent: oldSnap } : id === "succ-sub-a" ? { agent: succSnap } : null,
          queue: { list: async () => ({ held: id === "parent-a", items: [] }) },
          timeline: {
            refetch: async () => ({ epoch: "ep-a", entries: [], hasOlder: false }),
            append: async () => undefined,
          },
          send: async (text: string) => {
            sends.push({ id, text });
            return { messageId: `m-${sends.length}` };
          },
          archive: async () => ({}),
        }),
      },
    } as unknown as PaseoServerLike;

    const deps: HandoffEngineDeps = {
      store,
      scheduler,
      getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true }),
      now: () => new Date("2026-12-25T10:00:00.000Z"),
      env: {},
      thresholdEnvFile: null,
      fetchSwitchAgent: async (id: string) => {
        if (id === "parent-a") {
          if (sends.length > 0) {
            parentFallbackReadsDuringNotify += 1;
          }
          return parentFallbackSnap;
        }
        return null;
      },
    };

    await restorePendingArchives(deps, paseo);

    assert.deepEqual(
      sends.map((s) => s.id),
      ["succ-sub-a"],
      "普通非降级恢复不得经公开补查绕过父校验向父级发送通知",
    );
    assert.equal(parentFallbackReadsDuringNotify, 0, "普通非降级父通知阶段恢复 B2 行为，不得调用公开补查");
  });

  it("修正 D：listAvailable 返回空列表叠加已有接力冲突时，零自动回送、零切换、原消息仅留待核实", async (t) => {
    const canary = "CANARY_FIX_D_EMPTY_PROVIDERS_4410";
    const f = await createSilentFixture(t, {
      addressMode: "ok",
      userMessage: canary,
      availableProviders: [],
    });
    await f.store.updateAgentState(f.agentId, (prev) => ({
      ...prev,
      handoffDone: false,
      handoffTargetAgentId: "succ-existing-d",
      handoffFilePath: "/orig/d.md",
      lastInPlaceHandoffTurnId: "orig-turn-d",
      pendingSilentInPlace: f.pending,
    }));
    await rm(f.markerPath(), { force: true });
    await f.writeReceipt(f.sourceTurnId, canary);

    let switchCalls = 0;
    const deps = f.makeDeps(async () => {
      switchCalls += 1;
      return { ok: true, kind: "switched" } as never;
    });

    await handleAgentTurnAfter(deps, f.hookTurnEvent(), f.paseo);

    const state = await f.store.getAgentState(f.agentId);
    assert.equal(switchCalls, 0);
    assert.equal(f.sentMessages.length, 0, "已有接力叠加 listAvailable=[] 严禁自动回送旧会话");
    assert.equal(state.pendingSilentInPlace, undefined);
    assert.equal(await fileExists(f.markerPath()), false);
    assert.equal(state.handoffTargetAgentId, "succ-existing-d");
    assert.equal(state.handoffFilePath, "/orig/d.md");
    assert.equal(state.lastInPlaceHandoffTurnId, "orig-turn-d");
    assert.equal(state.unreplayedSilentIntercept?.reason, "existing_handoff");
    assert.equal(state.unreplayedSilentIntercept?.messages.length, 1);
    assert.equal(state.unreplayedSilentIntercept?.messages[0]?.userMessage, canary);
    assert.equal(f.logs.some((l) => l.text.includes(canary)), false);
  });

  it("修正 D 叠加边界：身份抛错叠加 activeTurn/source 变动时同样先拦截且零重放、零重试", async (t) => {
    const canary = "CANARY_FIX_D_IDENTITY_BUSY_5521";
    const f = await createSilentFixture(t, {
      addressMode: "throw",
      userMessage: canary,
      snapshotOverrides: { activeTurn: { turnId: "busy-turn" }, model: "other-model-drifted" },
    });
    await f.store.updateAgentState(f.agentId, (prev) => ({
      ...prev,
      handoffDone: false,
      pendingSilentInPlace: f.pending,
    }));
    await rm(f.markerPath(), { force: true });
    await f.writeReceipt(f.sourceTurnId, canary);

    let switchCalls = 0;
    const deps = f.makeDeps(async () => {
      switchCalls += 1;
      return { ok: true, kind: "switched" } as never;
    });

    const res = await executeSilentInPlaceHandoff(
      deps,
      {
        agentId: f.agentId,
        expectedTurnId: f.sourceTurnId,
        userMessage: canary,
        hookIntercepted: true,
        interceptedAtMs: f.nowMs,
      },
      f.paseo,
    );

    const state = await f.store.getAgentState(f.agentId);
    assert.equal(res.ok, false);
    assert.equal(res.code, "route_conflict");
    assert.equal(switchCalls, 0);
    assert.equal(f.sentMessages.length, 0, "身份缺失叠加配置漂移/活跃回合严禁回送或重试");
    assert.equal(state.pendingSilentInPlace, undefined);
    assert.equal(await fileExists(f.markerPath()), false);
    assert.equal(state.unreplayedSilentIntercept?.reason, "missing_identity");
    assert.equal(state.unreplayedSilentIntercept?.messages[0]?.userMessage, canary);
  });

  it("修正 D 临发重检：异步预检期间出现已有接力或宿主漂移时，临发前重检拦截且零切换、零回送", async (t) => {
    const canary = "CANARY_FIX_D_LATE_DRIFT_5529";
    const f = await createSilentFixture(t, {
      addressMode: "ok",
      userMessage: canary,
      availableProviders: [{ provider: "better-paseo-antigravity", available: true }],
    });
    await f.store.updateAgentState(f.agentId, (prev) => ({
      ...prev,
      handoffDone: false,
      pendingSilentInPlace: f.pending,
    }));
    await rm(f.markerPath(), { force: true });
    await f.writeReceipt(f.sourceTurnId, canary);

    const origListAvailable = f.paseo.providers!.listAvailable!;
    f.paseo.providers!.listAvailable = async () => {
      // 模拟异步预检期间宿主 serverId 漂移，验证临发重检同源约束生效。
      f.setServerId("srv-drifted-midflight");
      return origListAvailable();
    };

    let switchCalls = 0;
    const deps = f.makeDeps(async () => {
      switchCalls += 1;
      return { ok: true, kind: "switched" } as never;
    });

    await handleAgentTurnAfter(deps, f.hookTurnEvent(), f.paseo);

    const state = await f.store.getAgentState(f.agentId);
    assert.equal(switchCalls, 0, "临发重检发现同源漂移必须阻断切换");
    assert.equal(f.sentMessages.length, 0, "临发重检阻断后严禁自动回送");
    assert.equal(state.pendingSilentInPlace, undefined);
    assert.equal(await fileExists(f.markerPath()), false);
    assert.equal(state.unreplayedSilentIntercept?.reason, "missing_identity");
    assert.equal(state.unreplayedSilentIntercept?.messages[0]?.userMessage, canary);
  });

  it("修正 E：superseded 先结清再迟到 switch_rpc_rejected，已有暂存与当前 Hook 原文均保留供人工核实且 state.json 为 0600", async (t) => {
    const earlierMsg = "CANARY_EARLIER_RETAINED_6601";
    const currentMsg = "CANARY_CURRENT_HOOK_6602";
    const f = await createSilentFixture(t, { addressMode: "ok", userMessage: currentMsg });
    await f.store.updateAgentState(f.agentId, (prev) => ({
      ...prev,
      handoffDone: false,
      pendingSilentInPlace: {
        ...f.pending,
        transientRetryCount: 1,
        retainedInterceptedMessages: [
          {
            id: `${f.sourceTurnId}:${f.nowMs - 5_000}`,
            userMessage: earlierMsg,
            interceptedAtMs: f.nowMs - 5_000,
          },
        ],
      },
    }));
    await rm(f.markerPath(), { force: true });
    await f.writeReceipt(f.sourceTurnId, currentMsg);

    const deps = f.makeDeps(async () => {
      const queued = (await f.store.getAgentState(f.agentId)).pendingInPlaceSwitch!;
      const consumed = await f.store.finishInPlaceSwitch(f.agentId, queued.resumeMessageId, undefined, "superseded");
      assert.equal(consumed, true);
      return { ok: false, kind: "uncertain", code: "switch_rpc_rejected", error: "late superseded reject" } as never;
    });

    await handleAgentTurnAfter(deps, f.hookTurnEvent(), f.paseo);

    const state = await f.store.getAgentState(f.agentId);
    assert.equal(state.pendingSilentInPlace, undefined);
    assert.equal(await fileExists(f.markerPath()), false);
    assert.equal(await fileExists(f.store.getSilentInterceptReceiptPath(f.agentId)), false);
    assert.equal(state.pendingInPlaceSwitch, undefined);
    assert.equal(state.lastSwitchReceipt?.status, "superseded");
    assert.equal(f.sentMessages.length, 0, "零自动重放");
    assert.equal(f.appendedItems.filter((item) => item.kind === IN_PLACE_HANDOFF_NOTICE_KIND).length, 0, "零多余通知");

    // 已有暂存 + 当前 Hook 原文两条均保留且带代次归属。
    assert.equal(state.unreplayedSilentIntercept?.reason, "superseded_late_reject");
    assert.equal(state.unreplayedSilentIntercept?.sourceTurnId, f.sourceTurnId);
    assert.deepEqual(
      state.unreplayedSilentIntercept?.messages.map((m) => m.userMessage),
      [earlierMsg, currentMsg],
    );
    assert.deepEqual(
      state.unreplayedSilentIntercept?.messages.map((m) => m.sourceTurnId),
      [f.sourceTurnId, f.sourceTurnId],
    );
    assert.equal(f.logs.some((l) => l.text.includes(earlierMsg) || l.text.includes(currentMsg)), false);
    const stMode = (await stat(f.store.stateFilePath)).mode & 0o777;
    assert.equal(stMode, 0o600, "state.json 必须保持 0600 私有权限");
  });

  for (const terminalStatus of ["completed", "failed"] as const) {
    it(`修正 E 反向对照：单纯 ${terminalStatus} 结清再迟到 switch_rpc_rejected 不得误判写入 unreplayedSilentIntercept`, async (t) => {
      const f = await createSilentFixture(t, { addressMode: "ok", userMessage: `CANARY_${terminalStatus}` });
      await f.store.updateAgentState(f.agentId, (prev) => ({
        ...prev,
        handoffDone: false,
        pendingSilentInPlace: {
          ...f.pending,
          retainedInterceptedMessages: [
            {
              id: `${f.sourceTurnId}:${f.nowMs - 4_000}`,
              userMessage: `EARLIER_${terminalStatus}`,
              interceptedAtMs: f.nowMs - 4_000,
            },
          ],
        },
      }));
      await rm(f.markerPath(), { force: true });
      await f.writeReceipt(f.sourceTurnId, `CANARY_${terminalStatus}`);

      const deps = f.makeDeps(async () => {
        const queued = (await f.store.getAgentState(f.agentId)).pendingInPlaceSwitch!;
        await f.store.finishInPlaceSwitch(f.agentId, queued.resumeMessageId, "better-paseo-antigravity", terminalStatus);
        return { ok: false, kind: "uncertain", code: "switch_rpc_rejected", error: "late terminal reject" } as never;
      });

      await handleAgentTurnAfter(deps, f.hookTurnEvent(), f.paseo);

      const state = await f.store.getAgentState(f.agentId);
      assert.equal(state.pendingSilentInPlace, undefined);
      assert.equal(state.lastSwitchReceipt?.status, terminalStatus);
      assert.equal(state.unreplayedSilentIntercept, undefined, `${terminalStatus} 结清不得误判为 superseded 留存`);
      assert.equal(f.appendedItems.filter((item) => item.kind === IN_PLACE_HANDOFF_NOTICE_KIND).length, 0);
    });
  }

  it("修正 E 反向对照：跨代空输入冲突不得覆写早前 unreplayedSilentIntercept 元数据", async (t) => {
    const f = await createSilentFixture(t, { sourceTurnId: "turn-new-empty", addressMode: "throw" });
    await f.store.updateAgentState(f.agentId, (prev) => ({
      ...prev,
      handoffDone: false,
      unreplayedSilentIntercept: {
        sourceTurnId: "turn-old-0",
        reason: "existing_handoff",
        handoffFilePath: "/orig/turn-0.md",
        messages: [
          {
            id: "turn-old-0:1000",
            sourceTurnId: "turn-old-0",
            userMessage: "PRIOR_TURN_MSG_0",
            interceptedAtMs: 1000,
          },
        ],
        recordedAt: "2026-12-25T09:00:00.000Z",
      },
      pendingSilentInPlace: f.pending,
    }));

    const deps = f.makeDeps(async () => ({ ok: true, kind: "switched" }) as never);
    const res = await executeSilentInPlaceHandoff(
      deps,
      { agentId: f.agentId, expectedTurnId: "turn-new-empty" },
      f.paseo,
    );
    assert.equal(res.ok, false);
    assert.equal(res.code, "route_conflict");

    const state = await f.store.getAgentState(f.agentId);
    assert.equal(state.pendingSilentInPlace, undefined);
    assert.equal(state.unreplayedSilentIntercept?.sourceTurnId, "turn-old-0", "空输入严禁覆写早前 sourceTurnId");
    assert.equal(state.unreplayedSilentIntercept?.reason, "existing_handoff", "空输入严禁覆写早前 reason");
    assert.equal(state.unreplayedSilentIntercept?.handoffFilePath, "/orig/turn-0.md");
    assert.equal(state.unreplayedSilentIntercept?.recordedAt, "2026-12-25T09:00:00.000Z");
    assert.deepEqual(
      state.unreplayedSilentIntercept?.messages.map((m) => m.userMessage),
      ["PRIOR_TURN_MSG_0"],
    );
  });
});

describe("B4 回归守卫：宿主绑定贯穿回送、在途互斥防绕过与普通重试格式兼容", () => {
  for (const driftMode of ["server-drift", "address-throw", "new-handoff"] as const) {
    it(`B4-1a：listAvailable 返回空列表期间发生 ${driftMode} 时禁止回送、私有留存且不劝重发/不重复通知/不泄露`, async (t) => {
      const canary = `CANARY_B4_D1_PREFLIGHT_${driftMode}`;
      const f = await createSilentFixture(t, {
        addressMode: "ok",
        userMessage: canary,
        availableProviders: [],
      });
      await f.store.updateAgentState(f.agentId, (prev) => ({
        ...prev,
        handoffDone: false,
        pendingSilentInPlace: f.pending,
      }));
      await rm(f.markerPath(), { force: true });
      await f.writeReceipt(f.sourceTurnId, canary);

      f.paseo.providers!.listAvailable = async () => {
        if (driftMode === "server-drift") f.setServerId("srv-other-host");
        if (driftMode === "address-throw") f.setAddressMode("throw");
        if (driftMode === "new-handoff") {
          await f.store.updateAgentState(f.agentId, (prev) => ({
            ...prev,
            handoffTargetAgentId: "succ-midflight-b4",
          }));
        }
        return { providers: [] };
      };

      let switchCalls = 0;
      const deps = f.makeDeps(async () => {
        switchCalls += 1;
        return { ok: true, kind: "switched" } as never;
      });
      await handleAgentTurnAfter(deps, f.hookTurnEvent(), f.paseo);

      const state = await f.store.getAgentState(f.agentId);
      assert.equal(switchCalls, 0);
      assert.equal(f.sentMessages.length, 0, "预检期间身份变化或出现新接力严禁回送原会话");
      assert.equal(state.pendingSilentInPlace, undefined);
      assert.equal(await fileExists(f.markerPath()), false);
      assert.equal(await fileExists(f.store.getSilentInterceptReceiptPath(f.agentId)), false);
      assert.equal(
        state.unreplayedSilentIntercept?.reason,
        driftMode === "new-handoff" ? "existing_handoff" : "missing_identity",
      );
      assert.deepEqual(
        state.unreplayedSilentIntercept?.messages.map((m) => ({
          userMessage: m.userMessage,
          sourceTurnId: m.sourceTurnId,
        })),
        [{ userMessage: canary, sourceTurnId: f.sourceTurnId }],
      );
      if (driftMode === "new-handoff") {
        assert.equal(state.handoffTargetAgentId, "succ-midflight-b4");
      }
      const notices = f.appendedItems.filter((item) => item.kind === IN_PLACE_HANDOFF_NOTICE_KIND);
      assert.equal(notices.length, 1, "严禁重复通知");
      assert.equal(notices[0]?.data.status, "unconfirmed");
      const noticeReason = String(notices[0]?.data.reason ?? "");
      assert.ok(noticeReason.includes("人工核实"));
      assert.equal(noticeReason.includes("请重发消息"), false);
      assert.equal(noticeReason.includes("立即切换"), false);
      assert.equal(noticeReason.includes(canary), false);
      assert.equal(f.logs.some((l) => l.text.includes(canary)), false);
    });
  }

  for (const stage of ["during-refresh", "during-state-read", "during-provider-read", "between-sends-provider", "between-sends-host-drift", "between-sends-new-gen"] as const) {
    it(`B4-1b：锁外回送在 ${stage} 触发宿主/归属复核失败时仅保存未发消息，不误删新代且不泄露`, async (t) => {
      const msg1 = `CANARY_B4_MSG1_${stage}`;
      const msg2 = `CANARY_B4_MSG2_${stage}`;
      const f = await createSilentFixture(t, {
        addressMode: "ok",
        userMessage: msg2,
        availableProviders: [],
      });
      const newConvId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
      const newPending = makePendingSilent(f.tmpDir, f.agentId, "turn-new-gen", newConvId);
      await f.store.updateAgentState(f.agentId, (prev) => ({
        ...prev,
        handoffDone: false,
        pendingSilentInPlace: {
          ...f.pending,
          retainedInterceptedMessages: [
            { id: `${f.sourceTurnId}:${f.nowMs - 3_000}`, userMessage: msg1, interceptedAtMs: f.nowMs - 3_000 },
          ],
        },
      }));
      await rm(f.markerPath(), { force: true });
      await f.writeReceipt(f.sourceTurnId, msg2);

      // 在 phase1 解锁后的 replay 阶段注入 refresh 或首条 send 之后的宿主漂移/新代接管。
      let replayPhaseStarted = false;
      const origListAvailable = f.paseo.providers!.listAvailable!;
      f.paseo.providers!.listAvailable = async () => {
        replayPhaseStarted = true;
        return origListAvailable();
      };
      let replayRefreshed = false;
      const readState = f.store.getAgentState.bind(f.store);
      if (stage === "during-state-read" || stage === "during-provider-read") {
        f.store.getAgentState = async (id) => {
          const state = await readState(id);
          if (replayRefreshed) {
            if (stage === "during-provider-read") origRef(id).current()!.provider = "codex";
            else f.setServerId("srv-changed-during-read");
          }
          return state;
        };
      }
      const origRef = f.paseo.agents.ref.bind(f.paseo.agents);
      f.paseo.agents.ref = (id: string) => {
        const ref = origRef(id);
        const origRefresh = ref.refresh.bind(ref);
        const origSend = ref.send.bind(ref);
        ref.refresh = async () => {
          const res = await origRefresh();
          replayRefreshed = replayPhaseStarted;
          if (stage === "during-provider-read" && res?.agent) return { ...res, agent: { ...res.agent } };
          if (replayPhaseStarted && stage === "during-refresh") {
            f.setServerId("srv-drifted-in-refresh");
            await f.store.updateAgentState(f.agentId, (prev) => ({
              ...prev,
              pendingSilentInPlace: newPending,
            }));
            await f.writeReceipt("turn-new-gen", "NEW_GEN_RECEIPT_TEXT", newConvId);
          }
          return res;
        };
        ref.send = async (text: string, sendOpts?: Record<string, unknown>) => {
          const res = await origSend(text, sendOpts);
          if (replayPhaseStarted && stage === "between-sends-provider") ref.current()!.provider = "codex";
          if (replayPhaseStarted && stage === "between-sends-host-drift") {
            f.setServerId("srv-drifted-between-sends");
          }
          if (replayPhaseStarted && stage === "between-sends-new-gen") {
            await f.store.updateAgentState(f.agentId, (prev) => ({
              ...prev,
              pendingSilentInPlace: newPending,
            }));
            await f.writeReceipt("turn-new-gen", "NEW_GEN_RECEIPT_TEXT", newConvId);
          }
          return res;
        };
        return ref;
      };

      const deps = f.makeDeps(async () => ({ ok: true, kind: "switched" }) as never);
      await handleAgentTurnAfter(deps, f.hookTurnEvent(), f.paseo);

      const state = await f.store.getAgentState(f.agentId);
      if (stage === "during-state-read" || stage === "during-provider-read") {
        assert.equal(replayRefreshed, true);
        assert.equal(f.sentMessages.length, 0, "读状态期间宿主漂移必须零回送");
        assert.deepEqual(state.unreplayedSilentIntercept?.messages.map((m) => m.userMessage), [msg1, msg2]);
      } else if (stage === "during-refresh") {
        assert.equal(f.sentMessages.length, 0, "refresh 后宿主漂移必须零回送");
        assert.deepEqual(
          state.unreplayedSilentIntercept?.messages.map((m) => m.userMessage),
          [msg1, msg2],
        );
        assert.equal(state.pendingSilentInPlace?.sourceTurnId, "turn-new-gen", "严禁误删新代 pendingSilentInPlace");
        assert.equal(await fileExists(f.store.getSilentInterceptReceiptPath(f.agentId)), true, "严禁误删新代回执");
      } else {
        assert.equal(f.sentMessages.length, 1, "仅首条已发，次条发前复核失败必须阻断");
        assert.equal(f.sentMessages[0]?.text, msg1);
        assert.deepEqual(
          state.unreplayedSilentIntercept?.messages.map((m) => ({
            userMessage: m.userMessage,
            sourceTurnId: m.sourceTurnId,
          })),
          [{ userMessage: msg2, sourceTurnId: f.sourceTurnId }],
          "仅保存未发的第二条消息，不得重复保存已发首条",
        );
        if (stage === "between-sends-new-gen") {
          assert.equal(state.pendingSilentInPlace?.sourceTurnId, "turn-new-gen", "严禁误删新代 pendingSilentInPlace");
          assert.equal(await fileExists(f.store.getSilentInterceptReceiptPath(f.agentId)), true, "严禁误删新代回执");
        }
      }
      const notices = f.appendedItems.filter((item) => item.kind === IN_PLACE_HANDOFF_NOTICE_KIND);
      assert.equal(notices.length, 1, "锁外复核阻断仅允许单张人工核实卡片");
      assert.equal(notices[0]?.data.status, "unconfirmed");
      assert.equal(String(notices[0]?.data.reason ?? "").includes("请重发消息"), false);
      assert.equal(String(notices[0]?.data.reason ?? "").includes(msg1), false);
      assert.equal(String(notices[0]?.data.reason ?? "").includes(msg2), false);
      assert.equal(f.logs.some((l) => l.text.includes(msg1) || l.text.includes(msg2)), false);
    });
  }

  it("B4-1c 健康对照：同宿主无新接力安全回送保留，且 compact_resume 正常回送不受 native 宿主守卫阻断", async (t) => {
    // (1) 健康 native_switch：目标不可用且同宿主无新接力 -> 正常安全回送
    {
      const msg = "HEALTHY_NATIVE_REPLAY_MSG";
      const f = await createSilentFixture(t, {
        addressMode: "ok",
        userMessage: msg,
        availableProviders: [],
      });
      await f.store.updateAgentState(f.agentId, (prev) => ({
        ...prev,
        handoffDone: false,
        pendingSilentInPlace: f.pending,
      }));
      await rm(f.markerPath(), { force: true });
      await f.writeReceipt(f.sourceTurnId, msg);

      const deps = f.makeDeps(async () => ({ ok: true, kind: "switched" }) as never);
      await handleAgentTurnAfter(deps, f.hookTurnEvent(), f.paseo);

      const state = await f.store.getAgentState(f.agentId);
      assert.equal(f.sentMessages.length, 1);
      assert.equal(f.sentMessages[0]?.text, msg);
      assert.equal(state.pendingSilentInPlace, undefined);
      assert.equal(state.unreplayedSilentIntercept, undefined);
    }

    // (2) compact_resume：即使 address 缺失也保持原 compact 行为（超限解除后正常回送）
    {
      const msg = "HEALTHY_COMPACT_REPLAY_MSG";
      const f = await createSilentFixture(t, {
        addressMode: "missing",
        userMessage: msg,
      });
      const compactPending: PendingSilentInPlaceRecord = {
        ...f.pending,
        mode: "compact_resume",
        targetProvider: "antigravity",
        transientRetryCount: 2,
      };
      await f.store.updateAgentState(f.agentId, (prev) => ({
        ...prev,
        handoffDone: false,
        pendingSilentInPlace: compactPending,
      }));
      // 模拟 /compact 发送失败触发第 3 次超限解除，随后正常回送原消息。
      let sendCount = 0;
      const origRef = f.paseo.agents.ref.bind(f.paseo.agents);
      f.paseo.agents.ref = (id: string) => {
        const ref = origRef(id);
        const origSend = ref.send.bind(ref);
        ref.send = async (text: string, sendOpts?: Record<string, unknown>) => {
          sendCount += 1;
          if (sendCount === 1) throw new Error("compact_send_fail");
          return origSend(text, sendOpts);
        };
        return ref;
      };

      const deps = f.makeDeps();
      const res = await executeSilentInPlaceHandoff(
        deps,
        {
          agentId: f.agentId,
          expectedTurnId: f.sourceTurnId,
          userMessage: msg,
          hookIntercepted: true,
          interceptedAtMs: f.nowMs,
        },
        f.paseo,
      );
      assert.equal(res.ok, false);
      assert.equal(f.sentMessages.length, 1, "compact_resume 超限解除后应正常回送原消息");
      assert.equal(f.sentMessages[0]?.text, msg);
      const state = await f.store.getAgentState(f.agentId);
      assert.equal(state.unreplayedSilentIntercept, undefined);
    }
  });

  for (const secondKind of ["manual", "hook"] as const) {
    it(`B4-2a：并发 ${secondKind} 二次请求遇地址先抛错后恢复时，在途互斥始终生效、零覆盖/取消/二次执行/回送，首笔拒绝可对账`, async (t) => {
      const f = await createSilentFixture(t, { addressMode: "ok", userMessage: "FIRST_HOOK_MSG" });
      await f.store.updateAgentState(f.agentId, (prev) => ({
        ...prev,
        handoffDone: false,
        pendingSilentInPlace: f.pending,
      }));
      await rm(f.markerPath(), { force: true });
      await f.writeReceipt(f.sourceTurnId, "FIRST_HOOK_MSG");

      let calls = 0;
      let pendingStillIntact = false;
      let schedulerStillIntact = false;
      const secondHookMsg = "CANARY_B4_SECOND_HOOK_MSG";
      const deps = f.makeDeps(async () => {
        calls += 1;
        if (calls > 1) {
          return { ok: false, kind: "confirmed_failure", code: "switch_busy", error: "busy" } as never;
        }
        deps.hasActiveModelRouteSwitch = () => true;
        f.setAddressMode("throw");
        const origRef = f.paseo.agents.ref.bind(f.paseo.agents);
        f.paseo.agents.ref = (id: string) => {
          const ref = origRef(id);
          const origRefresh = ref.refresh.bind(ref);
          ref.refresh = async () => {
            f.setAddressMode("ok");
            return origRefresh();
          };
          return ref;
        };

        const secondRes = await executeSilentInPlaceHandoff(
          deps,
          secondKind === "hook"
            ? {
                agentId: f.agentId,
                expectedTurnId: f.sourceTurnId,
                userMessage: secondHookMsg,
                hookIntercepted: true,
                interceptedAtMs: f.nowMs + 500,
              }
            : { agentId: f.agentId, expectedTurnId: f.sourceTurnId },
          f.paseo,
        );
        assert.equal(secondRes.ok, false);
        assert.equal(secondRes.code, "route_conflict");

        pendingStillIntact = Boolean((await f.store.getAgentState(f.agentId)).pendingInPlaceSwitch);
        schedulerStillIntact = f.scheduler.hasInPlace(f.agentId);
        // 确保无论二次请求是否触发 refresh，地址均在首笔返回拒绝前恢复。
        f.setAddressMode("ok");
        deps.hasActiveModelRouteSwitch = () => false;
        return { ok: false, kind: "uncertain", code: "switch_rpc_rejected", error: "synthetic refusal" } as never;
      });

      await handleAgentTurnAfter(deps, f.hookTurnEvent(), f.paseo);

      const state = await f.store.getAgentState(f.agentId);
      assert.equal(calls, 1, "严禁二次进入执行器");
      assert.equal(pendingStillIntact, true, "严禁覆盖或清除首笔 pendingInPlaceSwitch");
      assert.equal(schedulerStillIntact, true, "严禁取消首笔调度");
      assert.equal(f.sentMessages.length, 0, "严禁自动回送");
      assert.equal(state.pendingInPlaceSwitch?.recovery?.rpcRejected, true, "首笔迟到拒绝必须可对账");
      assert.equal(await fileExists(f.markerPath()), false, "严禁重武装 marker");
      if (secondKind === "hook") {
        assert.deepEqual(
          state.unreplayedSilentIntercept?.messages.map((m) => m.userMessage),
          [secondHookMsg],
          "二次 Hook 消息应私有留存",
        );
        assert.equal(f.logs.some((l) => l.text.includes(secondHookMsg)), false);
      }
    });
  }

  it("B4-2b：非并发入口地址先抛错后在 refresh 恢复时，身份不明严禁自动派发或回送", async (t) => {
    const canary = "CANARY_B4_NO_DISPATCH_ON_RECOVERY";
    const f = await createSilentFixture(t, { addressMode: "throw", userMessage: canary });
    await f.store.updateAgentState(f.agentId, (prev) => ({
      ...prev,
      handoffDone: false,
      pendingSilentInPlace: f.pending,
    }));
    await rm(f.markerPath(), { force: true });
    await f.writeReceipt(f.sourceTurnId, canary);

    const origRef = f.paseo.agents.ref.bind(f.paseo.agents);
    f.paseo.agents.ref = (id: string) => {
      const ref = origRef(id);
      const origRefresh = ref.refresh.bind(ref);
      ref.refresh = async () => {
        f.setAddressMode("ok");
        return origRefresh();
      };
      return ref;
    };

    let calls = 0;
    const deps = f.makeDeps(async () => {
      calls += 1;
      return { ok: true, kind: "switched" } as never;
    });
    const res = await executeSilentInPlaceHandoff(
      deps,
      {
        agentId: f.agentId,
        expectedTurnId: f.sourceTurnId,
        userMessage: canary,
        hookIntercepted: true,
        interceptedAtMs: f.nowMs,
      },
      f.paseo,
    );

    const state = await f.store.getAgentState(f.agentId);
    assert.equal(res.ok, false);
    assert.equal(res.code, "route_conflict");
    assert.equal(calls, 0, "入口身份不明即使 refresh 后恢复也严禁自动派发");
    assert.equal(f.sentMessages.length, 0);
    assert.equal(state.pendingSilentInPlace, undefined);
    assert.equal(await fileExists(f.markerPath()), false);
    assert.equal(state.unreplayedSilentIntercept?.reason, "missing_identity");
    assert.deepEqual(
      state.unreplayedSilentIntercept?.messages.map((m) => m.userMessage),
      [canary],
    );
  });

  it("B4-3：普通瞬态重试 retainedInterceptedMessages 保持旧格式（不含 sourceTurnId），转入人工核实时标注跨代归属并保留去重上限", async (t) => {
    const f = await createSilentFixture(t, { addressMode: "ok", userMessage: "RETRY_LEGACY_1" });
    await f.store.updateAgentState(f.agentId, (prev) => ({
      ...prev,
      handoffDone: false,
      pendingSilentInPlace: f.pending,
    }));
    await rm(f.markerPath(), { force: true });
    await f.writeReceipt(f.sourceTurnId, "RETRY_LEGACY_1");

    const deps = f.makeDeps(async () => ({
      ok: false,
      kind: "confirmed_failure",
      code: "connect_failed",
      error: "temp offline",
    }) as never);

    const r1 = await executeSilentInPlaceHandoff(
      deps,
      {
        agentId: f.agentId,
        expectedTurnId: f.sourceTurnId,
        userMessage: "RETRY_LEGACY_1",
        hookIntercepted: true,
        interceptedAtMs: f.nowMs,
      },
      f.paseo,
    );
    assert.equal(r1.ok, false);
    const afterRetry = (await f.store.getAgentState(f.agentId)).pendingSilentInPlace;
    assert.deepEqual(afterRetry?.retainedInterceptedMessages, [
      { id: `${f.sourceTurnId}:${f.nowMs}`, userMessage: "RETRY_LEGACY_1", interceptedAtMs: f.nowMs },
    ]);
    assert.equal(
      Object.prototype.hasOwnProperty.call(afterRetry?.retainedInterceptedMessages?.[0] ?? {}, "sourceTurnId"),
      false,
      "普通重试记录严禁新增 sourceTurnId 字段",
    );

    // 转入人工核实记录时应补全 sourceTurnId，并保留此前跨代留存及 5 条去重上限。
    await f.store.updateAgentState(f.agentId, (prev) => ({
      ...prev,
      unreplayedSilentIntercept: {
        sourceTurnId: "turn-old",
        reason: "existing_handoff",
        handoffFilePath: "/orig/old.md",
        messages: [1, 2, 3, 4].map((n) => ({
          id: `turn-old:${n}`,
          sourceTurnId: "turn-old",
          userMessage: `OLD_${n}`,
          interceptedAtMs: n,
        })),
        recordedAt: "2026-12-25T09:00:00.000Z",
      },
    }));
    f.setAddressMode("throw");
    const r2 = await executeSilentInPlaceHandoff(
      deps,
      {
        agentId: f.agentId,
        expectedTurnId: f.sourceTurnId,
        userMessage: "NEW_INTERCEPT_2",
        hookIntercepted: true,
        interceptedAtMs: f.nowMs + 1_000,
      },
      f.paseo,
    );
    assert.equal(r2.ok, false);
    assert.equal(r2.code, "route_conflict");

    const finalState = await f.store.getAgentState(f.agentId);
    assert.equal(finalState.unreplayedSilentIntercept?.messages.length, 5, "合并留存上限保持最新 5 条");
    assert.deepEqual(
      finalState.unreplayedSilentIntercept?.messages.map((m) => ({
        userMessage: m.userMessage,
        sourceTurnId: m.sourceTurnId,
      })),
      [
        { userMessage: "OLD_2", sourceTurnId: "turn-old" },
        { userMessage: "OLD_3", sourceTurnId: "turn-old" },
        { userMessage: "OLD_4", sourceTurnId: "turn-old" },
        { userMessage: "RETRY_LEGACY_1", sourceTurnId: f.sourceTurnId },
        { userMessage: "NEW_INTERCEPT_2", sourceTurnId: f.sourceTurnId },
      ],
    );
  });

  it("B4-2c 健康对照：正常地址下在途互斥保持原有暂时忙重试计数、旧格式留存与补写 marker", async (t) => {
    const f = await createSilentFixture(t, { addressMode: "ok", userMessage: "HEALTHY_BUSY_RETRY" });
    await f.store.updateAgentState(f.agentId, (prev) => ({
      ...prev,
      handoffDone: false,
      pendingSilentInPlace: f.pending,
    }));
    await rm(f.markerPath(), { force: true });
    await f.writeReceipt(f.sourceTurnId, "HEALTHY_BUSY_RETRY");

    const deps = f.makeDeps(async () => ({ ok: true, kind: "switched" }) as never);
    deps.hasActiveModelRouteSwitch = () => true;
    const res = await executeSilentInPlaceHandoff(
      deps,
      {
        agentId: f.agentId,
        expectedTurnId: f.sourceTurnId,
        userMessage: "HEALTHY_BUSY_RETRY",
        hookIntercepted: true,
        interceptedAtMs: f.nowMs,
      },
      f.paseo,
    );

    const state = await f.store.getAgentState(f.agentId);
    assert.equal(res.ok, false);
    assert.equal(res.code, "route_conflict");
    assert.equal(state.pendingSilentInPlace?.transientRetryCount, 1);
    assert.deepEqual(state.pendingSilentInPlace?.retainedInterceptedMessages, [
      { id: `${f.sourceTurnId}:${f.nowMs}`, userMessage: "HEALTHY_BUSY_RETRY", interceptedAtMs: f.nowMs },
    ]);
    assert.equal(await fileExists(f.markerPath()), true, "正常地址在途忙未超限时应补写 marker");
    assert.equal(state.unreplayedSilentIntercept, undefined);
  });
});

// 两个入口都需要在首次异步刷新之前绑定原宿主，覆盖正常回送与刷新、消费回执时的漂移。
describe("B4 冷缓存关闭后的回送", () => {
  for (const entry of ["restore", "hook"] as const) {
    for (const drift of ["none", "refresh", "receipt"] as const) {
      it(`${entry} / ${drift}`, async (t) => {
        const f = await createSilentFixture(t, { userMessage: "cold-probe" });
        await f.store.updateAgentState(f.agentId, (prev) => ({
          ...prev,
          pendingSilentInPlace: { ...f.pending, coldMinIdleSeconds: 121 },
        }));
        await rm(f.markerPath(), { force: true });
        await f.writeReceipt(f.sourceTurnId, "cold-probe");

        const getRef = f.paseo.agents.ref.bind(f.paseo.agents);
        f.paseo.agents.ref = (id: string) => {
          const ref = getRef(id);
          const refresh = ref.refresh.bind(ref);
          ref.refresh = async () => {
            const result = await refresh();
            if (drift === "refresh") f.setServerId("changed-during-refresh");
            return result;
          };
          return ref;
        };
        const consume = f.store.consumeSilentInterceptReceipt.bind(f.store);
        f.store.consumeSilentInterceptReceipt = async (args) => {
          const result = await consume(args);
          if (drift === "receipt") f.setServerId("changed-during-receipt");
          return result;
        };

        const deps = { ...f.makeDeps(), env: { AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS: "0" } };
        if (entry === "restore") await restorePendingArchives(deps, f.paseo);
        else await handleAgentTurnAfter(deps, f.hookTurnEvent(), f.paseo);

        const state = await f.store.getAgentState(f.agentId);
        assert.deepEqual(f.sentMessages.map((m) => m.text), drift === "none" ? ["cold-probe"] : []);
        assert.deepEqual(
          state.unreplayedSilentIntercept?.messages.map((m) => m.userMessage) ?? [],
          drift === "none" ? [] : ["cold-probe"],
        );
        assert.equal(state.pendingSilentInPlace, undefined);
        assert.equal(await fileExists(f.markerPath()), false);
        assert.ok(!JSON.stringify([f.logs, f.appendedItems]).includes("cold-probe"));
      });
    }
  }
});
