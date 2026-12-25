import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { buildExtractedContext, buildHandoffPrompt, type ContextExtractionInput } from "../server/extractor";
import {
  ArchiveScheduler,
  executeSilentInPlaceHandoff,
  handleAgentTurnAfter,
  handleAgentUpdateForMidTurn,
  isPlanningReadonlyAgent,
  MidTurnHandoffTracker,
  type AgentCreateOptionsLike,
  type AgentSnapshotLike,
  type HandoffEngineDeps,
  type PaseoServerLike,
  type TurnAfterEvent,
} from "../server/handoff-engine";
import { ModelRouter, type InPlaceSwitchAgentProviderParams } from "../server/model-router";
import { HandoffStateStore } from "../server/state";
import { BETTER, resolveSafeTargetMode } from "../server/switch-guards";
import { DEFAULT_SETTINGS, type ContextHandoffSettings } from "../shared/settings";
import { IN_PLACE_HANDOFF_NOTICE_KIND } from "../shared/timeline";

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

function makeLogger() {
  const info: string[] = [];
  const warn: string[] = [];
  const error: string[] = [];
  const debug: string[] = [];
  return {
    logs: { info, warn, error, debug },
    logger: {
      info: (...args: unknown[]) => info.push(args.map(String).join(" ")),
      warn: (...args: unknown[]) => warn.push(args.map(String).join(" ")),
      error: (...args: unknown[]) => error.push(args.map(String).join(" ")),
      debug: (...args: unknown[]) => debug.push(args.map(String).join(" ")),
    },
  };
}

function makeSnapshot(id: string, overrides: Partial<AgentSnapshotLike> = {}): AgentSnapshotLike {
  return {
    id,
    provider: "antigravity",
    model: "gemini-4-neon",
    cwd: "/tmp/work",
    workspaceId: "ws-1",
    title: "测试会话",
    currentModeId: "plan",
    thinkingOptionId: "high",
    effectiveThinkingOptionId: "high",
    status: "idle",
    archivedAt: null,
    activeTurn: null,
    lastUsage: { contextWindowUsedTokens: 340_000 },
    persistence: {
      sessionId: 'plugin:{"version":1,"data":{"sessionId":"11111111-2222-3333-4444-555555555555"}}',
    },
    ...overrides,
  };
}

function makeHarness(
  agentId: string,
  snapOverrides: Partial<AgentSnapshotLike> = {},
  options?: {
    providers?: PaseoServerLike["providers"];
    timelineEntries?: Array<{ seqStart: number; seqEnd?: number; turnId: string; timestamp?: string; item: Record<string, unknown> }>;
  },
) {
  const snapshot = makeSnapshot(agentId, snapOverrides);
  const timelineEntries = options?.timelineEntries ?? [
    { seqStart: 1, seqEnd: 1, turnId: "turn-1", timestamp: "2026-12-21T08:00:00.000Z", item: { type: "user_message", text: "规划多仓改造" } },
    { seqStart: 2, seqEnd: 2, turnId: "turn-1", timestamp: "2026-12-21T08:00:05.000Z", item: { type: "assistant_message", text: "正在调研仓库结构。" } },
  ];
  const appended: Array<{ id: string; kind: string; data: JsonValue }> = [];
  const creations: Array<AgentCreateOptionsLike & { cwd?: string; workspaceId?: string | null }> = [];
  const sent: Array<{ id: string; text: string }> = [];
  const createdRefs = new Map<string, AgentSnapshotLike>();
  let createSeq = 0;

  const makeRef = (id: string) => {
    const getSnap = () => (id === agentId ? snapshot : createdRefs.get(id) ?? null);
    return {
      get archivedAt() {
        return getSnap()?.archivedAt ?? null;
      },
      get activeTurn() {
        return getSnap()?.activeTurn ?? null;
      },
      get lastUsage() {
        return getSnap()?.lastUsage ?? null;
      },
      address: { serverId: "synthetic-b2", agentId: id },
      current: () => getSnap(),
      refresh: async () => {
        const cur = getSnap();
        return cur ? { agent: { ...cur } } : null;
      },
      commands: async () => ({ commands: [] }),
      queue: { list: async () => ({ held: false, items: [] }) },
      timeline: {
        refetch: async () => ({
          epoch: "ep-1",
          entries: (id === agentId ? timelineEntries : []) as never[],
          hasOlder: false,
          reset: false,
          staleCursor: false,
        }),
        append: async (item: { type: "plugin"; id: string; kind: string; version: number; data: JsonValue }) => {
          if (id === agentId) appended.push({ id: item.id, kind: item.kind, data: item.data });
          return { seq: appended.length + 100, epoch: "ep-1" };
        },
      },
      send: async (text: string) => {
        sent.push({ id, text });
      },
      archive: async () => {
        const cur = getSnap();
        if (cur) cur.archivedAt = "2026-12-21T09:00:00.000Z";
      },
    };
  };

  const paseo: PaseoServerLike = {
    agents: {
      ref: makeRef,
      create: async (opts) => {
        const id = `succ-${++createSeq}`;
        creations.push({ ...opts, workspaceId: null });
        createdRefs.set(id, makeSnapshot(id, { title: opts.title ?? null, labels: opts.labels, metadata: opts.metadata }));
        return { id };
      },
    },
    workspaces: {
      ref: (workspaceId) => ({
        agents: {
          create: async (opts) => {
            const id = `succ-${++createSeq}`;
            creations.push({ ...opts, workspaceId });
            createdRefs.set(id, makeSnapshot(id, { workspaceId, title: opts.title ?? null, labels: opts.labels, metadata: opts.metadata }));
            return { id };
          },
        },
      }),
    },
    providers: options?.providers ?? {
      listAvailable: async () => ({
        providers: [
          { provider: "antigravity", available: true },
          { provider: BETTER, available: true },
          { provider: "codex", available: true },
        ],
      }),
      listModes: async (provider) => ({
        modes:
          provider === "codex"
            ? [{ id: "auto" }, { id: "auto-review" }, { id: "full-access" }]
            : [{ id: "default" }, { id: "accept-edits" }, { id: "auto" }, { id: "plan" }, { id: "full-access" }],
      }),
      listModels: async () => ({
        models: [
          {
            id: "gemini-4-neon",
            isSelectable: true,
            thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
          },
          {
            id: "gpt-6.3-astra",
            isSelectable: true,
            thinkingOptions: [{ id: "high" }, { id: "xhigh" }],
          },
        ],
      }),
    },
  };

  const makeEvent = (turnId: string, kind: "completed" | "canceled" = "completed"): TurnAfterEvent => ({
    agent: {
      id: agentId,
      workspaceId: snapshot.workspaceId ?? null,
      parentAgentId: snapshot.parentAgentId ?? null,
      provider: snapshot.provider,
      cwd: snapshot.cwd,
      title: snapshot.title,
      background: false,
      metadata: snapshot.metadata ? { ...snapshot.metadata } : {},
      ...(snapshot.labels ? { labels: snapshot.labels } : {}),
    },
    turnId,
    outcome: kind === "completed" ? { kind: "completed" } : { kind: "canceled", reason: "mid_turn" },
  });

  return { snapshot, timelineEntries, appended, creations, sent, paseo, makeEvent };
}

describe("plan 模式白名单、死锁 A/B 熔断与 planning-readonly 联动回归", () => {
  it("1. switch-guards & model-router: 同族保留 plan，跨族严禁将只读 plan 提权，handleOpenBefore 仍阻断注入", async () => {
    // 同族（antigravity <-> better-paseo-antigravity）允许原样保留 plan
    assert.equal(resolveSafeTargetMode("antigravity", "plan", BETTER), "plan");
    assert.equal(resolveSafeTargetMode(BETTER, "plan", "antigravity"), "plan");
    assert.equal(resolveSafeTargetMode("antigravity", "plan", "antigravity"), "plan");

    // 负例：跨族切换时只读 plan 严禁回落为可写的 auto / default
    assert.equal(resolveSafeTargetMode("antigravity", "plan", "codex"), null);
    assert.equal(resolveSafeTargetMode("antigravity", "plan", "codex-alt"), null);
    assert.equal(resolveSafeTargetMode(BETTER, "plan", "codex"), null);
    assert.equal(resolveSafeTargetMode("codex", "plan", "antigravity"), null);
    assert.equal(resolveSafeTargetMode("codex", "plan", "codex-alt"), null);

    // 既有跨族可写模式映射保持不变
    assert.equal(resolveSafeTargetMode("antigravity", "default", "codex"), "auto");
    assert.equal(resolveSafeTargetMode("codex", "full-access", "antigravity"), "default");

    // ModelRouter.handleOpenBefore 对 plan 模式仍不得注入跨族 context_route 工具
    const dir = await makeTempDir("ch-plan-router-");
    const store = new HandoffStateStore(dir);
    const { logger } = makeLogger();
    const router = new ModelRouter({
      store,
      getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true }),
      getCachedSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true }),
      env: { AGENT_CTX_AUTO_ROUTE: "1" },
      thresholdEnvFile: null,
      logger,
    });
    const h = makeHarness("agent-plan-router", { currentModeId: "plan", thinkingOptionId: "xhigh", effectiveThinkingOptionId: "xhigh" });
    const modified = router.handleOpenBefore(
      {
        agentId: "agent-plan-router",
        provider: "antigravity",
        reason: "resume",
        purpose: "interactive",
        tools: [],
      } as never,
      h.paseo,
    );
    assert.equal(modified, undefined, "plan 只读模式不应注入跨族 context_route 工具");
    router.dispose();
  });

  it("2A. 死锁 A: 跨族 plan 确定性失败前移预检、写入熔断，盘中不盲杀、第 2 轮不刷屏，切换配置后自动恢复", async () => {
    const dir = await makeTempDir("ch-deadlock-a-mode-");
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const tracker = new MidTurnHandoffTracker();
    const { logger } = makeLogger();
    const h = makeHarness("agent-dl-a", {
      provider: "antigravity",
      model: "gemini-4-neon",
      currentModeId: "plan",
      lastUsage: { contextWindowUsedTokens: 350_000 },
    });

    const canceledIds: string[] = [];
    const switchedCalls: InPlaceSwitchAgentProviderParams[] = [];
    let settings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      enabled: true,
      mainHandoffTriggerMode: "auto",
      mainHandoffStrategy: "auto",
      mainHandoffProviderModel: "codex/gpt-6.3-astra",
      mainHandoffModeId: "",
      archiveOldMainOnHandoff: false,
    };

    const deps: HandoffEngineDeps = {
      store,
      scheduler,
      midTurnTracker: tracker,
      logger,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => settings,
      cancelAgent: async (id) => {
        canceledIds.push(id);
      },
      executeInPlaceSwitch: async (_id, params) => {
        switchedCalls.push(params);
        return { ok: true, deliveryStatus: "queued", outcome: { deliveryStatus: "queued" } };
      },
    };

    try {
      // 1) 盘中前置校验发现 antigravity(plan) -> codex 无法安全映射：第 1 轮就不盲杀活跃回合
      h.snapshot.activeTurn = { turnId: "turn-1" };
      const killed1 = await handleAgentUpdateForMidTurn(deps, { kind: "upsert", agent: h.snapshot }, h.paseo, tracker);
      assert.equal(killed1, false);
      assert.equal(canceledIds.length, 0);

      // 2) 回合结束：startNativeSwitch 前移预检失败，记录熔断标记并仅发 1 张失败卡，不污染 trackInPlace
      h.snapshot.activeTurn = null;
      await handleAgentTurnAfter(deps, h.makeEvent("turn-1"), h.paseo);
      const state1 = await store.getAgentState("agent-dl-a");
      assert.ok(state1.inPlaceCircuitBreaker, "确定性失败必须记录按配置签名的熔断标记");
      assert.equal(scheduler.hasInPlace("agent-dl-a"), false);
      const redNoticesAfterTurn1 = h.appended.filter((item) => item.kind === IN_PLACE_HANDOFF_NOTICE_KIND);
      assert.equal(redNoticesAfterTurn1.length, 1);
      assert.equal(switchedCalls.length, 0);

      // 3) 第 2 轮同配置：盘中命中熔断不强杀，回合结束命中熔断不重复刷红卡
      h.snapshot.activeTurn = { turnId: "turn-2" };
      const killed2 = await handleAgentUpdateForMidTurn(deps, { kind: "upsert", agent: h.snapshot }, h.paseo, tracker);
      assert.equal(killed2, false);
      assert.equal(canceledIds.length, 0);

      h.snapshot.activeTurn = null;
      h.timelineEntries.push(
        { seqStart: 3, seqEnd: 3, turnId: "turn-2", item: { type: "user_message", text: "继续" } },
        { seqStart: 4, seqEnd: 4, turnId: "turn-2", item: { type: "assistant_message", text: "完成第 2 轮。" } },
      );
      await handleAgentTurnAfter(deps, h.makeEvent("turn-2"), h.paseo);
      const redNoticesAfterTurn2 = h.appended.filter((item) => item.kind === IN_PLACE_HANDOFF_NOTICE_KIND);
      assert.equal(redNoticesAfterTurn2.length, 1, "命中同签名熔断时严禁每轮反复刷红卡");

      // 4) 用户变更目标配置为同族（置空 mainHandoffProviderModel -> 同族 antigravity -> better-paseo-antigravity 保留 plan）：自动清除熔断并成功发起切换
      settings = { ...settings, mainHandoffProviderModel: "" };
      h.timelineEntries.push(
        { seqStart: 5, seqEnd: 5, turnId: "turn-3", item: { type: "user_message", text: "再试" } },
        { seqStart: 6, seqEnd: 6, turnId: "turn-3", item: { type: "assistant_message", text: "完成第 3 轮。" } },
      );
      await handleAgentTurnAfter(deps, h.makeEvent("turn-3"), h.paseo);
      const state3 = await store.getAgentState("agent-dl-a");
      assert.equal(state3.inPlaceCircuitBreaker, undefined, "配置变更后必须自动清除熔断标记");
      assert.equal(state3.pendingInPlaceSwitch?.targetProvider, BETTER);
      assert.equal(state3.pendingInPlaceSwitch?.targetModeId, "plan");
    } finally {
      scheduler.dispose();
    }
  });

  it("2B. 死锁 A (in-place 目标模型不支持): 第 1 轮熔断，第 2 轮盘中不被强杀且不刷屏，切换模型后自动恢复", async () => {
    const dir = await makeTempDir("ch-deadlock-a-model-");
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const tracker = new MidTurnHandoffTracker();
    const { logger } = makeLogger();
    const h = makeHarness("agent-dl-model", {
      provider: "antigravity",
      model: "unsupported-model-x",
      currentModeId: "default",
      lastUsage: { contextWindowUsedTokens: 350_000 },
    });

    const canceledIds: string[] = [];
    const settings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      enabled: true,
      mainHandoffTriggerMode: "auto",
      mainHandoffStrategy: "in-place",
      archiveOldMainOnHandoff: false,
    };

    const deps: HandoffEngineDeps = {
      store,
      scheduler,
      midTurnTracker: tracker,
      logger,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => settings,
      cancelAgent: async (id) => {
        canceledIds.push(id);
      },
      executeInPlaceSwitch: async () => ({ ok: true, deliveryStatus: "queued", outcome: { deliveryStatus: "queued" } }),
    };

    try {
      // 第 1 轮：目标 Provider 不支持 unsupported-model-x 且策略为 in-place -> 落盘熔断
      await handleAgentTurnAfter(deps, h.makeEvent("turn-1"), h.paseo);
      const state1 = await store.getAgentState("agent-dl-model");
      assert.ok(state1.inPlaceCircuitBreaker);
      assert.equal(h.appended.length, 1);

      // 第 2 轮：盘中防穿仓命中熔断 -> 不强杀
      h.snapshot.activeTurn = { turnId: "turn-2" };
      const killed2 = await handleAgentUpdateForMidTurn(deps, { kind: "upsert", agent: h.snapshot }, h.paseo, tracker);
      assert.equal(killed2, false);
      assert.equal(canceledIds.length, 0);

      // 第 3 轮：用户切换为支持的模型 gemini-4-neon -> 自动清熔断并恢复
      h.snapshot.activeTurn = null;
      h.snapshot.model = "gemini-4-neon";
      h.timelineEntries.push(
        { seqStart: 3, seqEnd: 3, turnId: "turn-3", item: { type: "user_message", text: "切模型后继续" } },
        { seqStart: 4, seqEnd: 4, turnId: "turn-3", item: { type: "assistant_message", text: "完成。" } },
      );
      await handleAgentTurnAfter(deps, h.makeEvent("turn-3"), h.paseo);
      const state3 = await store.getAgentState("agent-dl-model");
      assert.equal(state3.inPlaceCircuitBreaker, undefined);
      assert.equal(state3.pendingInPlaceSwitch?.targetModel, "gemini-4-neon");
    } finally {
      scheduler.dispose();
    }
  });

  it("3A. 死锁 B: executeSilentInPlaceHandoff 确定性失败清理 pending/receipt/marker 且禁重武装，不诱导重发消息", async () => {
    const dir = await makeTempDir("ch-deadlock-b-det-");
    const agentId = "agent-silent-det";
    const convId = "11111111-2222-3333-4444-555555555555";
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const { logger } = makeLogger();
    const h = makeHarness(agentId, {
      provider: "antigravity",
      model: "gemini-4-neon",
      currentModeId: "plan",
    });

    const settings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      enabled: true,
      mainHandoffTriggerMode: "smart",
      mainHandoffStrategy: "auto",
    };

    const deps: HandoffEngineDeps = {
      store,
      scheduler,
      logger,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => settings,
      executeInPlaceSwitch: async () => ({ ok: true, deliveryStatus: "queued", outcome: { deliveryStatus: "queued" } }),
    };

    try {
      // 预置跨族 plan -> codex 的非法 pendingSilentInPlace（触发 safeModeId === null 确定性失败）
      await store.updateAgentState(agentId, (prev) => ({
        ...prev,
        lastProvider: "antigravity",
        pendingSilentInPlace: {
          mode: "native_switch",
          strategy: "auto",
          sourceTurnId: "turn-1",
          sourceSessionId: `plugin:{"version":1,"data":{"sessionId":"${convId}"}}`,
          sourceProvider: "antigravity",
          sourceModel: "gemini-4-neon",
          sourceModeId: "plan",
          sourceThinkingOptionId: "high",
          sourceRequestedThinkingOptionId: "high",
          targetProvider: "codex",
          targetModel: "gpt-6.3-astra",
          targetModeId: null,
          resolvedProviderModel: "codex/gpt-6.3-astra",
          usedTokens: 320_000,
          handoffThreshold: 300_000,
          handoffFilePath: "/tmp/h.md",
          fullTranscriptPath: null,
          resumePrompt: "resume",
          compactMessageId: "c-1",
          resumeMessageId: "r-1",
          createdAt: "2026-12-21T08:00:00.000Z",
        },
      }));
      const markerPath = path.join(store.silentHooksDir, `${convId}.json`);
      await fs.access(markerPath);

      // 写入 Hook 拦截回执并通过 handleAgentTurnAfter 走完整 Hook 接管路径
      await fs.mkdir(store.silentInterceptsDir, { recursive: true });
      const receiptPath = store.getSilentInterceptReceiptPath(agentId);
      await fs.writeFile(
        receiptPath,
        JSON.stringify({
          version: 1,
          agentId,
          sourceTurnId: "turn-1",
          conversationId: convId,
          userMessage: "继续调研",
          interceptedAtMs: Date.now(),
        }),
        "utf8",
      );

      await handleAgentTurnAfter(deps, h.makeEvent("turn-intercepted", "canceled"), h.paseo);

      const after = await store.getAgentState(agentId);
      assert.equal(after.pendingSilentInPlace, undefined, "确定性失败必须清理 pendingSilentInPlace");
      assert.ok(after.inPlaceCircuitBreaker, "确定性失败应记录熔断防止立即重武装");
      await assert.rejects(() => fs.access(markerPath), "确定性失败必须删除 silent-hooks marker 且严禁重建");
      await assert.rejects(() => fs.access(receiptPath), "必须清理 silent-intercepts receipt");
      assert.equal(h.appended.length, 1);
      const noticeReason = String((h.appended[0]!.data as { reason?: string }).reason ?? "");
      assert.equal(noticeReason.includes("请重发消息"), false, `确定性失败提示不得诱导用户重发消息，实际: ${noticeReason}`);
      assert.ok(noticeReason.includes("解除静默原地切换拦截"));
    } finally {
      scheduler.dispose();
    }
  });

  it("3B. 死锁 B: executeSilentInPlaceHandoff 瞬态失败（switch_busy / confirmed_failure）超过 2 次上限自动清理 pending 与 marker", async () => {
    const dir = await makeTempDir("ch-deadlock-b-retry-");
    const agentId = "agent-silent-retry";
    const convId = "11111111-2222-3333-4444-555555555555";
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const { logger } = makeLogger();
    const h = makeHarness(agentId, {
      provider: "antigravity",
      model: "gemini-4-neon",
      currentModeId: "plan",
    });

    let failureMode: "switch_busy" | "confirmed_failure" = "switch_busy";
    const deps: HandoffEngineDeps = {
      store,
      scheduler,
      logger,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" }),
      executeInPlaceSwitch: async () =>
        failureMode === "switch_busy"
          ? { ok: false, kind: "uncertain", code: "switch_busy", error: "busy" }
          : { ok: false, kind: "confirmed_failure", code: "connect_failed", error: "dial timeout" },
    };

    const seedPending = async () => {
      await store.updateAgentState(agentId, (prev) => ({
        ...prev,
        lastProvider: "antigravity",
        pendingSilentInPlace: {
          mode: "native_switch",
          strategy: "auto",
          sourceTurnId: "turn-1",
          sourceSessionId: `plugin:{"version":1,"data":{"sessionId":"${convId}"}}`,
          sourceProvider: "antigravity",
          sourceModel: "gemini-4-neon",
          sourceModeId: "plan",
          sourceThinkingOptionId: "high",
          sourceRequestedThinkingOptionId: "high",
          targetProvider: BETTER,
          targetModel: "gemini-4-neon",
          targetModeId: "plan",
          targetThinkingOptionId: "high",
          resolvedProviderModel: `${BETTER}/gemini-4-neon`,
          usedTokens: 320_000,
          handoffThreshold: 300_000,
          handoffFilePath: "/tmp/h.md",
          fullTranscriptPath: null,
          resumePrompt: "resume",
          compactMessageId: "c-1",
          resumeMessageId: "r-1",
          createdAt: "2026-12-21T08:00:00.000Z",
        },
      }));
    };

    const markerPath = path.join(store.silentHooksDir, `${convId}.json`);
    try {
      for (const mode of ["switch_busy", "confirmed_failure"] as const) {
        failureMode = mode;
        await seedPending();
        await fs.access(markerPath);

        // 第 1、2 次瞬态失败仍在上限内：保留 pending 与 marker
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          const r = await executeSilentInPlaceHandoff(deps, { agentId, expectedTurnId: "turn-1", hookIntercepted: true }, h.paseo);
          assert.equal(r.ok, false);
          const s = await store.getAgentState(agentId);
          assert.equal(s.pendingSilentInPlace?.transientRetryCount, attempt);
          await fs.access(markerPath);
        }

        // 第 3 次瞬态失败（超过最多 2 次重试上限）：必须自动清理 pendingSilentInPlace 与 marker
        const r3 = await executeSilentInPlaceHandoff(deps, { agentId, expectedTurnId: "turn-1", hookIntercepted: true }, h.paseo);
        assert.equal(r3.ok, false);
        const s3 = await store.getAgentState(agentId);
        assert.equal(s3.pendingSilentInPlace, undefined, `${mode} 超限后必须清理 pendingSilentInPlace`);
        await assert.rejects(() => fs.access(markerPath), `${mode} 超限后必须删除 silent-hooks marker`);
      }
    } finally {
      scheduler.dispose();
    }
  });

  it("3C. 死锁 B: prepareSilentInPlace 同回合预检失败也必须清理旧 pendingSilentInPlace 与 marker", async () => {
    const dir = await makeTempDir("ch-deadlock-b-same-turn-");
    const agentId = "agent-same-turn-fail";
    const convId = "11111111-2222-3333-4444-555555555555";
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const { logger } = makeLogger();
    // 源会话是 plan，目标改成跨族 codex 导致同回合预检确定性失败
    const h = makeHarness(agentId, {
      provider: "antigravity",
      model: "gemini-4-neon",
      currentModeId: "plan",
      lastUsage: { contextWindowUsedTokens: 320_000 },
    });

    await store.updateAgentState(agentId, (prev) => ({
      ...prev,
      lastProvider: "antigravity",
      pendingSilentInPlace: {
        mode: "native_switch",
        strategy: "auto",
        sourceTurnId: "turn-1",
        sourceSessionId: `plugin:{"version":1,"data":{"sessionId":"${convId}"}}`,
        sourceProvider: "antigravity",
        sourceModel: "gemini-4-neon",
        sourceModeId: "plan",
        sourceThinkingOptionId: "high",
        sourceRequestedThinkingOptionId: "high",
        targetProvider: BETTER,
        targetModel: "gemini-4-neon",
        targetModeId: "plan",
        resolvedProviderModel: `${BETTER}/gemini-4-neon`,
        usedTokens: 320_000,
        handoffThreshold: 300_000,
        handoffFilePath: "/tmp/h.md",
        fullTranscriptPath: null,
        resumePrompt: "resume",
        compactMessageId: "c-1",
        resumeMessageId: "r-1",
        createdAt: "2026-12-21T08:00:00.000Z",
      },
    }));
    const markerPath = path.join(store.silentHooksDir, `${convId}.json`);
    await fs.access(markerPath);

    const deps: HandoffEngineDeps = {
      store,
      scheduler,
      logger,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        enabled: true,
        mainHandoffTriggerMode: "smart",
        mainHandoffStrategy: "auto",
        mainHandoffProviderModel: "codex/gpt-6.3-astra",
      }),
      executeInPlaceSwitch: async () => ({ ok: true, deliveryStatus: "queued", outcome: { deliveryStatus: "queued" } }),
    };

    try {
      // 模拟同回合（turn-1）重新进入 prepareSilentInPlace 预检失败（注意 lastInPlaceHandoffTurnId 未占位）
      await handleAgentTurnAfter(deps, h.makeEvent("turn-1"), h.paseo);
      const after = await store.getAgentState(agentId);
      assert.equal(after.pendingSilentInPlace, undefined, "同回合预检失败也必须清除旧 pendingSilentInPlace");
      await assert.rejects(() => fs.access(markerPath), "同回合预检失败必须删除 silent-hooks marker");
    } finally {
      scheduler.dispose();
    }
  });

  it("3D. CR P1-1: smart + auto 下 executeSilentInPlaceHandoff 遇 listAvailable=false 或 listModels 不支持时不写熔断，下一轮可恢复切换或回退 A1 新建", async () => {
    const dir = await makeTempDir("ch-p1-1-silent-auto-");
    const convId = "11111111-2222-3333-4444-555555555555";
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const { logger } = makeLogger();

    try {
      // 子场景 A: listAvailable=false（运行态临时不可用）-> 解除静默拦截但不写熔断；Provider 恢复后下一轮可重新进入静默待切并成功切换
      const agentA = "agent-p1-1-avail";
      let betterAvailable = false;
      const hA = makeHarness(
        agentA,
        {
          provider: "antigravity",
          model: "gemini-4-neon",
          currentModeId: "default",
          lastUsage: { contextWindowUsedTokens: 320_000 },
        },
        {
          providers: {
            listAvailable: async () => ({
              providers: [
                { provider: "antigravity", available: true },
                { provider: BETTER, available: betterAvailable },
              ],
            }),
            listModes: async () => ({ modes: [{ id: "default" }, { id: "plan" }] }),
            listModels: async () => ({
              models: [{ id: "gemini-4-neon", isSelectable: true, thinkingOptions: [{ id: "high" }] }],
            }),
          },
        },
      );
      const depsA: HandoffEngineDeps = {
        store,
        scheduler,
        logger,
        env: {},
        thresholdEnvFile: null,
        getSettings: () => ({
          ...DEFAULT_SETTINGS,
          enabled: true,
          mainHandoffTriggerMode: "smart",
          mainHandoffStrategy: "auto",
          archiveOldMainOnHandoff: false,
        }),
        executeInPlaceSwitch: async () => ({ ok: true, deliveryStatus: "queued", outcome: { deliveryStatus: "queued" } }),
      };

      await store.updateAgentState(agentA, (prev) => ({
        ...prev,
        lastProvider: "antigravity",
        pendingSilentInPlace: {
          mode: "native_switch",
          strategy: "auto",
          sourceTurnId: "turn-1",
          sourceSessionId: `plugin:{"version":1,"data":{"sessionId":"${convId}"}}`,
          sourceProvider: "antigravity",
          sourceModel: "gemini-4-neon",
          sourceModeId: "default",
          sourceThinkingOptionId: "high",
          sourceRequestedThinkingOptionId: "high",
          targetProvider: BETTER,
          targetModel: "gemini-4-neon",
          targetModeId: "default",
          targetThinkingOptionId: "high",
          resolvedProviderModel: `${BETTER}/gemini-4-neon`,
          usedTokens: 320_000,
          handoffThreshold: 300_000,
          handoffFilePath: "/tmp/h.md",
          fullTranscriptPath: null,
          resumePrompt: "resume",
          compactMessageId: "c-1",
          resumeMessageId: "r-1",
          createdAt: "2026-12-21T08:00:00.000Z",
        },
      }));
      const markerPath = path.join(store.silentHooksDir, `${convId}.json`);
      await fs.access(markerPath);
      await fs.mkdir(store.silentInterceptsDir, { recursive: true });
      const receiptPathA = store.getSilentInterceptReceiptPath(agentA);
      await fs.writeFile(receiptPathA, JSON.stringify({ version: 1, agentId: agentA, sourceTurnId: "turn-1" }), "utf8");

      const resA = await executeSilentInPlaceHandoff(
        depsA,
        { agentId: agentA, expectedTurnId: "turn-1", hookIntercepted: true },
        hA.paseo,
      );
      assert.equal(resA.ok, false);
      const afterA = await store.getAgentState(agentA);
      assert.equal(afterA.pendingSilentInPlace, undefined, "listAvailable=false 必须清理 pendingSilentInPlace");
      assert.equal(afterA.inPlaceCircuitBreaker, undefined, "listAvailable=false 属运行态临时不可用，严禁写入配置熔断");
      await assert.rejects(() => fs.access(markerPath), "必须删除 silent-hooks marker");
      await assert.rejects(() => fs.access(receiptPathA), "必须删除 silent-intercepts receipt");

      // Provider 恢复可用后下一轮可重新准备并成功执行原地切换
      betterAvailable = true;
      hA.timelineEntries.push(
        { seqStart: 3, seqEnd: 3, turnId: "turn-2", item: { type: "user_message", text: "继续" } },
        { seqStart: 4, seqEnd: 4, turnId: "turn-2", item: { type: "assistant_message", text: "收到，准备就绪。" } },
      );
      await handleAgentTurnAfter(depsA, hA.makeEvent("turn-2"), hA.paseo);
      const preparedA = await store.getAgentState(agentA);
      assert.equal(preparedA.pendingSilentInPlace?.sourceTurnId, "turn-2");
      const execA2 = await executeSilentInPlaceHandoff(
        depsA,
        { agentId: agentA, expectedTurnId: "turn-2", hookIntercepted: true },
        hA.paseo,
      );
      assert.equal(execA2.ok, true);

      // 子场景 B: smart + auto 下 listModels 不支持目标模型 -> 解除静默拦截且不写熔断，下一轮走 prepareSilentInPlace -> fallback_a1 新建会话
      const agentB = "agent-p1-1-models";
      const convIdB = "22222222-3333-4444-5555-666666666666";
      const hB = makeHarness(
        agentB,
        {
          provider: "antigravity",
          model: "unsupported-model-y",
          currentModeId: "default",
          lastUsage: { contextWindowUsedTokens: 320_000 },
          persistence: {
            sessionId: `plugin:{"version":1,"data":{"sessionId":"${convIdB}"}}`,
          },
        },
        {
          providers: {
            listAvailable: async () => ({
              providers: [
                { provider: "antigravity", available: true },
                { provider: BETTER, available: true },
              ],
            }),
            listModes: async () => ({ modes: [{ id: "default" }, { id: "plan" }] }),
            listModels: async () => ({
              models: [{ id: "gemini-4-neon", isSelectable: true, thinkingOptions: [{ id: "high" }] }],
            }),
          },
        },
      );
      const depsB: HandoffEngineDeps = {
        store,
        scheduler,
        logger,
        env: {},
        thresholdEnvFile: null,
        getSettings: () => ({
          ...DEFAULT_SETTINGS,
          enabled: true,
          mainHandoffTriggerMode: "smart",
          mainHandoffStrategy: "auto",
          archiveOldMainOnHandoff: false,
        }),
        executeInPlaceSwitch: async () => ({ ok: true, deliveryStatus: "queued", outcome: { deliveryStatus: "queued" } }),
      };

      await store.updateAgentState(agentB, (prev) => ({
        ...prev,
        lastProvider: "antigravity",
        pendingSilentInPlace: {
          mode: "native_switch",
          strategy: "auto",
          sourceTurnId: "turn-1",
          sourceSessionId: `plugin:{"version":1,"data":{"sessionId":"${convIdB}"}}`,
          sourceProvider: "antigravity",
          sourceModel: "unsupported-model-y",
          sourceModeId: "default",
          sourceThinkingOptionId: "high",
          sourceRequestedThinkingOptionId: "high",
          targetProvider: BETTER,
          targetModel: "unsupported-model-y",
          targetModeId: "default",
          targetThinkingOptionId: "high",
          resolvedProviderModel: `${BETTER}/unsupported-model-y`,
          usedTokens: 320_000,
          handoffThreshold: 300_000,
          handoffFilePath: "/tmp/h.md",
          fullTranscriptPath: null,
          resumePrompt: "resume",
          compactMessageId: "c-1",
          resumeMessageId: "r-1",
          createdAt: "2026-12-21T08:00:00.000Z",
        },
      }));
      const markerPathB = path.join(store.silentHooksDir, `${convIdB}.json`);
      await fs.access(markerPathB);
      const receiptPathB = store.getSilentInterceptReceiptPath(agentB);
      await fs.writeFile(receiptPathB, JSON.stringify({ version: 1, agentId: agentB, sourceTurnId: "turn-1" }), "utf8");

      const resB = await executeSilentInPlaceHandoff(
        depsB,
        { agentId: agentB, expectedTurnId: "turn-1", hookIntercepted: true },
        hB.paseo,
      );
      assert.equal(resB.ok, false);
      const afterB = await store.getAgentState(agentB);
      assert.equal(afterB.pendingSilentInPlace, undefined, "listModels 不支持必须清理 pendingSilentInPlace");
      assert.equal(afterB.inPlaceCircuitBreaker, undefined, "strategy=auto 下 listModels 不支持不得写死熔断，应允许下一轮回退 A1");
      await assert.rejects(() => fs.access(markerPathB), "必须删除 silent-hooks marker");
      await assert.rejects(() => fs.access(receiptPathB), "必须删除 silent-intercepts receipt");

      // 下一轮走 prepareSilentInPlace -> fallback_a1 自动新建后继会话
      hB.timelineEntries.push(
        { seqStart: 3, seqEnd: 3, turnId: "turn-2", item: { type: "user_message", text: "继续推进" } },
        { seqStart: 4, seqEnd: 4, turnId: "turn-2", item: { type: "assistant_message", text: "已整理方案。" } },
      );
      await handleAgentTurnAfter(depsB, hB.makeEvent("turn-2"), hB.paseo);
      assert.equal(hB.creations.length, 1, "strategy=auto 下一轮应经 prepareSilentInPlace 回退 A1 新建后继会话");
    } finally {
      scheduler.dispose();
    }
  });

  it("3E. CR P1-2: in-place 因 thinkingOptionId 不受支持熔断后，仅调低 thinkingOptionId 即可自动清除熔断并成功发起切换", async () => {
    const dir = await makeTempDir("ch-p1-2-thinking-sig-");
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const tracker = new MidTurnHandoffTracker();
    const { logger } = makeLogger();
    const h = makeHarness(
      "agent-p1-2-thinking",
      {
        provider: "antigravity",
        model: "gemini-4-neon",
        currentModeId: "default",
        thinkingOptionId: "xhigh",
        effectiveThinkingOptionId: "xhigh",
        lastUsage: { contextWindowUsedTokens: 350_000 },
      },
      {
        providers: {
          listAvailable: async () => ({
            providers: [
              { provider: "antigravity", available: true },
              { provider: BETTER, available: true },
            ],
          }),
          listModes: async () => ({ modes: [{ id: "default" }, { id: "plan" }] }),
          // 目标模型仅支持 low / medium / high，不支持 xhigh
          listModels: async () => ({
            models: [
              {
                id: "gemini-4-neon",
                isSelectable: true,
                thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }],
              },
            ],
          }),
        },
      },
    );

    const canceledIds: string[] = [];
    let settings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      enabled: true,
      mainHandoffTriggerMode: "auto",
      mainHandoffStrategy: "in-place",
      mainHandoffThinkingOptionId: "xhigh",
      archiveOldMainOnHandoff: false,
    };

    const deps: HandoffEngineDeps = {
      store,
      scheduler,
      midTurnTracker: tracker,
      logger,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => settings,
      cancelAgent: async (id) => {
        canceledIds.push(id);
      },
      executeInPlaceSwitch: async () => ({ ok: true, deliveryStatus: "queued", outcome: { deliveryStatus: "queued" } }),
    };

    try {
      // 1) 第 1 轮：xhigh 不受目标模型支持且策略为 in-place -> 写入带 targetThinkingOptionId=xhigh 的熔断签名
      await handleAgentTurnAfter(deps, h.makeEvent("turn-1"), h.paseo);
      const state1 = await store.getAgentState("agent-p1-2-thinking");
      assert.ok(state1.inPlaceCircuitBreaker, "thinkingOptionId 不受支持应落盘熔断");
      assert.ok(
        state1.inPlaceCircuitBreaker.signature.endsWith("|xhigh"),
        `签名应包含第 7 字段 targetThinkingOptionId=xhigh，实际: ${state1.inPlaceCircuitBreaker.signature}`,
      );
      assert.equal(h.appended.filter((item) => item.kind === IN_PLACE_HANDOFF_NOTICE_KIND).length, 1);

      // 2) 第 2 轮同思考档位：盘中命中熔断不强杀，回合结束命中熔断不清除、不重复刷红卡
      h.snapshot.activeTurn = { turnId: "turn-2" };
      const killed2 = await handleAgentUpdateForMidTurn(deps, { kind: "upsert", agent: h.snapshot }, h.paseo, tracker);
      assert.equal(killed2, false);
      assert.equal(canceledIds.length, 0);

      h.snapshot.activeTurn = null;
      h.timelineEntries.push(
        { seqStart: 3, seqEnd: 3, turnId: "turn-2", item: { type: "user_message", text: "继续" } },
        { seqStart: 4, seqEnd: 4, turnId: "turn-2", item: { type: "assistant_message", text: "第 2 轮完成。" } },
      );
      await handleAgentTurnAfter(deps, h.makeEvent("turn-2"), h.paseo);
      const state2 = await store.getAgentState("agent-p1-2-thinking");
      assert.equal(
        state2.inPlaceCircuitBreaker?.signature,
        state1.inPlaceCircuitBreaker.signature,
        "同思考档位第 2 轮应继续命中原熔断签名而不误清",
      );
      assert.equal(
        h.appended.filter((item) => item.kind === IN_PLACE_HANDOFF_NOTICE_KIND).length,
        1,
        "同思考档位命中熔断时严禁重复刷红卡",
      );

      // 3) 仅调低 mainHandoffThinkingOptionId 为 high（provider/model/mode/strategy 均不变）：自动清除熔断并成功发起原地切换
      settings = { ...settings, mainHandoffThinkingOptionId: "high" };
      h.timelineEntries.push(
        { seqStart: 5, seqEnd: 5, turnId: "turn-3", item: { type: "user_message", text: "调低思考强度后再试" } },
        { seqStart: 6, seqEnd: 6, turnId: "turn-3", item: { type: "assistant_message", text: "第 3 轮完成。" } },
      );
      await handleAgentTurnAfter(deps, h.makeEvent("turn-3"), h.paseo);
      const state3 = await store.getAgentState("agent-p1-2-thinking");
      assert.equal(state3.inPlaceCircuitBreaker, undefined, "调低思考档位后必须自动清除历史熔断标记");
      assert.equal(state3.pendingInPlaceSwitch?.targetProvider, BETTER);
      assert.equal(state3.pendingInPlaceSwitch?.targetThinkingOptionId, "high");

      // 4) 同样验证隐式同族继承（mainHandoffThinkingOptionId=""）：源会话 xhigh 熔断后仅调低源会话思考档位到 high 即可自动清熔断并恢复
      const hImplicit = makeHarness(
        "agent-p1-2-thinking-implicit",
        {
          provider: "antigravity",
          model: "gemini-4-neon",
          currentModeId: "default",
          thinkingOptionId: "xhigh",
          effectiveThinkingOptionId: "xhigh",
          lastUsage: { contextWindowUsedTokens: 350_000 },
        },
        {
          providers: {
            listAvailable: async () => ({
              providers: [
                { provider: "antigravity", available: true },
                { provider: BETTER, available: true },
              ],
            }),
            listModes: async () => ({ modes: [{ id: "default" }, { id: "plan" }] }),
            listModels: async () => ({
              models: [
                {
                  id: "gemini-4-neon",
                  isSelectable: true,
                  thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }],
                },
              ],
            }),
          },
        },
      );
      const implicitDeps: HandoffEngineDeps = {
        ...deps,
        getSettings: () => ({
          ...DEFAULT_SETTINGS,
          enabled: true,
          mainHandoffTriggerMode: "auto",
          mainHandoffStrategy: "in-place",
          mainHandoffThinkingOptionId: "",
          archiveOldMainOnHandoff: false,
        }),
      };
      await handleAgentTurnAfter(implicitDeps, hImplicit.makeEvent("turn-1"), hImplicit.paseo);
      const impState1 = await store.getAgentState("agent-p1-2-thinking-implicit");
      assert.ok(impState1.inPlaceCircuitBreaker?.signature.endsWith("|xhigh"));

      hImplicit.snapshot.thinkingOptionId = "high";
      hImplicit.snapshot.effectiveThinkingOptionId = "high";
      hImplicit.timelineEntries.push(
        { seqStart: 3, seqEnd: 3, turnId: "turn-2", item: { type: "user_message", text: "调低会话思考档位" } },
        { seqStart: 4, seqEnd: 4, turnId: "turn-2", item: { type: "assistant_message", text: "第 2 轮完成。" } },
      );
      await handleAgentTurnAfter(implicitDeps, hImplicit.makeEvent("turn-2"), hImplicit.paseo);
      const impState2 = await store.getAgentState("agent-p1-2-thinking-implicit");
      assert.equal(impState2.inPlaceCircuitBreaker, undefined, "隐式同族继承场景调低会话思考档位后也必须自动清除熔断");
      assert.equal(impState2.pendingInPlaceSwitch?.targetProvider, BETTER);
      assert.equal(impState2.pendingInPlaceSwitch?.targetThinkingOptionId, "high");
    } finally {
      scheduler.dispose();
    }
  });

  it("4. planning-readonly 联动: 识别三类标记、新建后继按白名单透传 metadata、原地与新建交接 Prompt 均追加精准规划边界（允许非改源码运维/提单，禁止未建仓改业务源码）", async () => {
    // 4a) 识别助手三类入口 + 负例
    assert.equal(isPlanningReadonlyAgent({ metadata: { multiRepoRole: "planning-readonly" } }), true);
    assert.equal(isPlanningReadonlyAgent(null, { labels: { "multiRepo.role": "planning-readonly" } }), true);
    assert.equal(isPlanningReadonlyAgent({ labels: { "paseo.multi-repo.role": "planning-readonly" } }), true);
    assert.equal(isPlanningReadonlyAgent({ metadata: { multiRepoRole: "worker" }, labels: { "multiRepo.role": "worker" } }), false);

    // 4b) buildHandoffPrompt 在 focused/full + inPlace/new-session 四组合均注入新规划会话边界，普通会话不注入
    const input: ContextExtractionInput = {
      agentId: "plan-agent-1",
      role: "main",
      parentAgentId: null,
      provider: "antigravity",
      model: "gemini-4-neon",
      workspaceId: "ws-1",
      cwd: "/tmp/work",
      title: "AI 建区规划",
      usedTokens: 320_000,
      now: new Date("2026-12-21T08:00:00.000Z"),
    };
    const extracted = buildExtractedContext(input, [
      { seqStart: 1, seqEnd: 1, turnId: "t-1", timestamp: "2026-12-21T08:00:00.000Z", item: { type: "user_message", text: "规划多仓改造方案" } },
      { seqStart: 2, seqEnd: 2, turnId: "t-1", timestamp: "2026-12-21T08:00:05.000Z", item: { type: "assistant_message", text: "已梳理相关仓库。" } },
    ]);
    for (const mode of ["focused", "full"] as const) {
      for (const inPlace of [false, true]) {
        const prompt = buildHandoffPrompt(input, extracted, "/tmp/h.md", {
          mode,
          inPlace,
          planningReadonly: true,
        });
        assert.ok(prompt.includes("## AI 建区规划会话边界"), `mode=${mode}, inPlace=${inPlace} 应含新标题`);
        assert.ok(prompt.includes("planning-readonly"), `mode=${mode}, inPlace=${inPlace} 应含 planning-readonly 声明`);
        assert.ok(prompt.includes("multi_repo_submit_plan"), `mode=${mode}, inPlace=${inPlace} 应指引调用 multi_repo_submit_plan`);
        assert.ok(prompt.includes("未确认建仓前请勿直接修改目标业务仓源码"), "应禁止未确认建仓前改业务仓源码");
        assert.ok(
          prompt.includes("查日志、执行诊断命令、调用外部 MCP/浏览器、提报或跟进 RDS/运维/Melos 工单等非修改业务源码的操作在用户授权下均可正常执行"),
          "应允许非改源码的日志/诊断/MCP/浏览器/提单操作",
        );
        assert.equal(prompt.includes("严禁修改任何代码文件"), false, "不得再包含一刀切旧禁令");
        assert.equal(prompt.includes("执行任何写操作"), false, "不得再禁止一切写操作");
      }
    }
    const normalPrompt = buildHandoffPrompt(input, extracted, "/tmp/h.md", { mode: "focused", inPlace: false });
    assert.equal(normalPrompt.includes("multi_repo_submit_plan"), false);

    // 4c) 端到端 new-session: createSuccessor 白名单透传 multiRepoRole & multiRepoWorkspaceId，过滤非白名单字段，并投递含规划边界的 Prompt
    const dir = await makeTempDir("ch-planning-readonly-");
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const { logger } = makeLogger();
    const hNew = makeHarness("plan-new-1", {
      provider: "antigravity",
      model: "gemini-4-neon",
      currentModeId: "plan",
      metadata: {
        multiRepoRole: "planning-readonly",
        multiRepoWorkspaceId: "mr-ws-42",
        unrelatedSecretFlag: "should-not-carry",
      },
      labels: { "multiRepo.role": "planning-readonly" },
      lastUsage: { contextWindowUsedTokens: 330_000 },
    });

    const newDeps: HandoffEngineDeps = {
      store,
      scheduler,
      logger,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        enabled: true,
        mainHandoffTriggerMode: "auto",
        mainHandoffStrategy: "new-session",
        archiveOldMainOnHandoff: false,
      }),
    };

    try {
      await handleAgentTurnAfter(newDeps, hNew.makeEvent("turn-1"), hNew.paseo);
      assert.equal(hNew.creations.length, 1);
      assert.deepEqual(hNew.creations[0]!.metadata, {
        multiRepoRole: "planning-readonly",
        multiRepoWorkspaceId: "mr-ws-42",
      });
      assert.equal(hNew.creations[0]!.labels?.["multiRepo.role"], "planning-readonly");
      assert.equal(hNew.sent.length, 1);
      assert.ok(hNew.sent[0]!.text.includes("## AI 建区规划会话边界"));
      assert.ok(hNew.sent[0]!.text.includes("multi_repo_submit_plan"));
      assert.ok(hNew.sent[0]!.text.includes("未确认建仓前请勿直接修改目标业务仓源码"));
      assert.ok(hNew.sent[0]!.text.includes("提报或跟进 RDS/运维/Melos 工单"));

      // 4d) 端到端 in-place (antigravity plan -> better-paseo-antigravity plan): 保留 plan 模式且 resumePrompt 含新规划边界
      const hInPlace = makeHarness("plan-inplace-1", {
        provider: "antigravity",
        model: "gemini-4-neon",
        currentModeId: "plan",
        metadata: {
          multiRepoRole: "planning-readonly",
          multiRepoWorkspaceId: "mr-ws-99",
        },
        lastUsage: { contextWindowUsedTokens: 330_000 },
      });
      const inPlaceDeps: HandoffEngineDeps = {
        store,
        scheduler,
        logger,
        env: {},
        thresholdEnvFile: null,
        getSettings: () => ({
          ...DEFAULT_SETTINGS,
          enabled: true,
          mainHandoffTriggerMode: "auto",
          mainHandoffStrategy: "auto",
          archiveOldMainOnHandoff: false,
        }),
        executeInPlaceSwitch: async () => ({ ok: true, deliveryStatus: "queued", outcome: { deliveryStatus: "queued" } }),
      };

      await handleAgentTurnAfter(inPlaceDeps, hInPlace.makeEvent("turn-1"), hInPlace.paseo);
      const inPlaceState = await store.getAgentState("plan-inplace-1");
      assert.equal(inPlaceState.pendingInPlaceSwitch?.targetProvider, BETTER);
      assert.equal(inPlaceState.pendingInPlaceSwitch?.targetModeId, "plan");
      assert.ok(inPlaceState.pendingInPlaceSwitch?.resumePrompt.includes("## AI 建区规划会话边界"));
      assert.ok(inPlaceState.pendingInPlaceSwitch?.resumePrompt.includes("multi_repo_submit_plan"));
      assert.ok(inPlaceState.pendingInPlaceSwitch?.resumePrompt.includes("未确认建仓前请勿直接修改目标业务仓源码"));
      assert.ok(inPlaceState.pendingInPlaceSwitch?.resumePrompt.includes("提报或跟进 RDS/运维/Melos 工单"));
    } finally {
      scheduler.dispose();
    }
  });
});
