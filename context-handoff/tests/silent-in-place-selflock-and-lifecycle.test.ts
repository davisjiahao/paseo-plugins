import assert from "node:assert/strict";
import fs from "node:fs/promises";
import Module, { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { PluginComposer } from "@getpaseo/plugin/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import serverContribute from "../index.server";
import type { SilentHandoffClient } from "../client/silent-handoff";
import {
  ArchiveScheduler,
  executeSilentInPlaceHandoff,
  handleAgentTurnAfter,
  handleAgentUpdateForMidTurn,
  MidTurnHandoffTracker,
  restorePendingArchives,
  type AgentSnapshotLike,
  type HandoffEngineDeps,
  type PaseoServerLike,
} from "../server/handoff-engine";
import {
  ModelRouter,
  type InPlaceSwitchAgentProviderParams,
  type LocalSwitchClientLike,
} from "../server/model-router";
import { HandoffStateStore } from "../server/state";
import {
  executeSilentInPlaceHandoffRpc,
  getSilentHandoffStateRpc,
  silentHandoffStateSubscription,
  type SilentHandoffStateSnapshot,
} from "../shared/rpc";
import { DEFAULT_SETTINGS, type ContextHandoffSettings } from "../shared/settings";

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

function makeLogCapture() {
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

function makePendingSilentRecord(overrides: Partial<Parameters<HandoffStateStore["updateAgentState"]>[1]> = {}) {
  void overrides;
  return {
    mode: "native_switch" as const,
    strategy: "auto" as const,
    sourceTurnId: "acp:msg_turn_1",
    sourceSessionId: 'plugin:{"version":1,"data":{"sessionId":"25c75496-3d50-4e36-863f-a83cc233682f"}}',
    sourceProvider: "antigravity",
    sourceModel: "gemini-4-neon",
    sourceModeId: "full-access",
    sourceThinkingOptionId: "high",
    sourceRequestedThinkingOptionId: "high",
    targetProvider: "better-paseo-antigravity",
    targetModel: "gemini-4-neon",
    targetModeId: "full-access",
    targetThinkingOptionId: "high",
    resolvedProviderModel: "better-paseo-antigravity/gemini-4-neon",
    usedTokens: 324_926,
    handoffThreshold: 300_000,
    handoffFilePath: "/tmp/handoff-summary.md",
    fullTranscriptPath: "/tmp/handoff-full.md",
    resumePrompt: "接力任务（自动 Context Handoff）\n\n继续处理任务。",
    compactMessageId: "compact-msg-1",
    resumeMessageId: "resume-msg-1",
    baselineCursor: { epoch: "ep-1", seq: 817 },
    createdAt: "2026-12-21T05:23:07.311Z",
  };
}

function makeAgentSnapshot(agentId: string, overrides: Partial<AgentSnapshotLike> = {}): AgentSnapshotLike {
  return {
    id: agentId,
    title: "测试主控会话",
    provider: "antigravity",
    model: "gemini-4-neon",
    currentModeId: "full-access",
    thinkingOptionId: "high",
    effectiveThinkingOptionId: "high",
    cwd: "/tmp/work",
    workspaceId: "ws-1",
    status: "idle",
    archivedAt: null,
    activeTurn: null,
    lastUsage: { contextWindowUsedTokens: 324_926 },
    persistence: {
      sessionId: 'plugin:{"version":1,"data":{"sessionId":"25c75496-3d50-4e36-863f-a83cc233682f"}}',
    },
    ...overrides,
  };
}

function makeFakePaseo(
  agentId: string,
  snapshotRef: { current: AgentSnapshotLike },
  options?: {
    queue?: { held: boolean; items: Array<{ id?: string }> };
    timelineEntries?: Array<{ turnId?: string; seqStart?: number; seqEnd?: number; item: Record<string, unknown> }>;
  },
): PaseoServerLike {
  return {
    agents: {
      ref(id: string) {
        assert.equal(id, agentId);
        return {
          id,
          get archivedAt() {
            return snapshotRef.current.archivedAt ?? null;
          },
          get activeTurn() {
            return snapshotRef.current.activeTurn ?? null;
          },
          get lastUsage() {
            return snapshotRef.current.lastUsage ?? null;
          },
          address: { serverId: "synthetic-b2", agentId: id },
          current: () => snapshotRef.current,
          refresh: async () => ({ agent: { ...snapshotRef.current } }),
          commands: async () => ({ commands: [] }),
          queue: {
            list: async () => options?.queue ?? { held: false, items: [] },
          },
          timeline: {
            refetch: async () => ({
              epoch: "ep-1",
              entries: (options?.timelineEntries ?? [
                {
                  seqStart: 817,
                  seqEnd: 817,
                  turnId: "acp:msg_turn_1",
                  item: { type: "assistant_message", text: "done" },
                },
              ]) as never[],
              hasOlder: false,
              reset: false,
              staleCursor: false,
            }),
            append: async () => ({ seq: 818, epoch: "ep-1" }),
          },
          send: async () => undefined,
          archive: async () => undefined,
        };
      },
      create: async () => ({ id: "unused-successor" }),
    },
    workspaces: {
      ref: () => {
        throw new Error("unexpected workspace ref");
      },
    },
  };
}

function loadClientSilentHandoffModule() {
  const req = createRequire(import.meta.url);
  const originalLoad = (Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  })._load;
  const noopHook = () => {
    throw new Error("unexpected default react hook call");
  };
  const uiAction = function MockAction(props: Record<string, unknown>) {
    return { type: "Action", props };
  };
  (Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  })._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
    if (request === "@getpaseo/plugin/client") {
      return { useComposer: noopHook, useComposers: noopHook, useSettings: noopHook };
    }
    if (request === "@getpaseo/plugin/client/ui") {
      return { Action: uiAction, useToast: noopHook };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const resolved = req.resolve("../client/silent-handoff.tsx");
    delete req.cache[resolved];
    return req("../client/silent-handoff.tsx") as typeof import("../client/silent-handoff");
  } finally {
    (Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    })._load = originalLoad;
  }
}

describe("context-handoff 立即切换自锁、生命周期清理、客户端与日志回归（真实 ModelRouter 集成）", () => {
  it("Finding 1: 经真实 index.server.ts + 真实 ModelRouter 执行 executeSilentInPlaceHandoff 不应自锁，并正确清理 pendingSilentInPlace 与 marker", async () => {
    const dir = await makeTempDir("ch-real-router-selflock-");
    const agentId = "cb9312f7-934b-4e84-9d50-a5f0f8897ee7";
    const convId = "25c75496-3d50-4e36-863f-a83cc233682f";
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const { logger } = makeLogCapture();

    const switches: Array<{ id: string; params: InPlaceSwitchAgentProviderParams }> = [];
    const switchClient: LocalSwitchClientLike = {
      async connect() {},
      async switchAgentProvider(id, params) {
        switches.push({ id, params });
        return { agent: { id, provider: params.provider, model: params.model } };
      },
      async close() {},
    };

    const settings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      enabled: true,
      mainHandoffTriggerMode: "smart",
    };

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const fakeServer: PluginServerContext = {
      registerSettings: () => ({
        read: async () => ({ status: "ready" as const, values: settings }),
        subscribe: () => () => undefined,
      }),
      handle: (contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
        handlers.set(contract.name, handler);
      },
      addHook: () => () => undefined,
    } as unknown as PluginServerContext;

    const dispose = serverContribute(fakeServer, {
      store,
      scheduler,
      logger,
      env: {},
      thresholdEnvFile: null,
      paseoHome: dir,
      createSwitchClient: () => switchClient,
    });

    try {
      await store.updateAgentState(agentId, (prev) => ({
        ...prev,
        lastProvider: "antigravity",
        pendingSilentInPlace: makePendingSilentRecord(),
      }));
      const markerPath = path.join(store.silentHooksDir, `${convId}.json`);
      await fs.access(markerPath);

      const snapshotRef = { current: makeAgentSnapshot(agentId) };
      const fakePaseo = makeFakePaseo(agentId, snapshotRef);
      const rpcHandler = handlers.get(executeSilentInPlaceHandoffRpc.name);
      assert.ok(rpcHandler, "execute-silent-in-place-handoff RPC 应已注册");

      const res = (await rpcHandler(
        {
          agentId,
          userMessage: "继续推进剩余步骤",
          expectedTurnId: "acp:msg_turn_1",
        },
        { paseo: fakePaseo },
      )) as { ok: boolean; code?: string; error?: string; mode?: string };

      assert.equal(res.ok, true, `真实 ModelRouter 不应自锁，实际返回: ${JSON.stringify(res)}`);
      assert.equal(res.mode, "native_switch");
      assert.equal(switches.length, 1);
      assert.equal(switches[0]!.id, agentId);
      assert.equal(switches[0]!.params.provider, "better-paseo-antigravity");
      assert.ok(switches[0]!.params.text.includes("继续推进剩余步骤"));

      const after = await store.getAgentState(agentId);
      assert.equal(after.pendingSilentInPlace, undefined);
      assert.ok(after.pendingInPlaceSwitch);
      await assert.rejects(() => fs.access(markerPath));
    } finally {
      dispose();
    }
  });

  it("Finding 1 互斥不变量: 真实 ModelRouter 并发二次原地切换必被 switch_busy 拦截，且外部路由冲突阻断切换", async () => {
    const dir = await makeTempDir("ch-real-router-mutex-");
    const agentId = "agent-mutex-1";
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const { logger, logs } = makeLogCapture();
    const settings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      enabled: true,
      mainHandoffTriggerMode: "smart",
    };

    let releaseConnect!: () => void;
    let connectEntered!: () => void;
    const connectEnteredPromise = new Promise<void>((resolve) => {
      connectEntered = resolve;
    });
    const connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });

    const switchCalls: string[] = [];
    const switchClient: LocalSwitchClientLike = {
      async connect() {
        connectEntered();
        await connectGate;
      },
      async switchAgentProvider(id, params) {
        switchCalls.push(`${id}:${params.provider}`);
        return { agent: { id, provider: params.provider, model: params.model } };
      },
      async close() {},
    };

    const router = new ModelRouter({
      store,
      getSettings: () => settings,
      getCachedSettings: () => settings,
      paseoHome: dir,
      env: {},
      thresholdEnvFile: null,
      logger,
      createSwitchClient: () => switchClient,
    });

    try {
      await store.updateAgentState(agentId, (prev) => ({
        ...prev,
        lastProvider: "antigravity",
        pendingSilentInPlace: makePendingSilentRecord(),
      }));

      const snapshotRef = { current: makeAgentSnapshot(agentId) };
      const fakePaseo = makeFakePaseo(agentId, snapshotRef);
      const deps: HandoffEngineDeps = {
        store,
        scheduler,
        logger,
        env: {},
        thresholdEnvFile: null,
        getSettings: () => settings,
        executeInPlaceSwitch: (...args) => router.executeInPlaceHandoffSwitch(...args),
        hasActiveModelRouteSwitch: (id) => router.hasPendingSwitch(id),
        hasPendingModelRoute: (id) =>
          typeof (router as unknown as { hasPendingRoute?: (agentId: string) => boolean }).hasPendingRoute === "function"
            ? (router as unknown as { hasPendingRoute: (agentId: string) => boolean }).hasPendingRoute(id)
            : false,
      };

      // 1) 启动第一次原地切换，停在 connect() 内保持 inFlightAgents 占位
      const firstPromise = executeSilentInPlaceHandoff(
        deps,
        { agentId, expectedTurnId: "acp:msg_turn_1" },
        fakePaseo,
      );
      await connectEnteredPromise;

      // 2) 同 agentId 并发第二次直接调用 router.executeInPlaceHandoffSwitch 必须被互斥拦截
      const secondSwitch = await router.executeInPlaceHandoffSwitch(
        agentId,
        {
          provider: "better-paseo-antigravity",
          model: "gemini-4-neon",
          modeId: "full-access",
          messageId: "dup-msg",
          activeTurnBehavior: "queue",
          text: "dup",
        },
        {
          fromProvider: "antigravity",
          sourceTurnId: "acp:msg_turn_1",
          canDispatch: async () => true,
        },
      );
      assert.equal(secondSwitch.ok, false);
      assert.equal(secondSwitch.code, "switch_busy");

      // 3) 放行第一次，第一次必须成功且只发送一次 RPC
      releaseConnect();
      const firstResult = await firstPromise;
      assert.equal(firstResult.ok, true, `第一次应成功，实际: ${JSON.stringify(firstResult)}`);
      assert.equal(switchCalls.length, 1);

      // 4) 模拟外部待切路由冲突（pendingRouteByAgent 非空），再次触发 executeSilentInPlaceHandoff 必被 route_conflict 拦截
      await store.finishInPlaceSwitch(agentId, "resume-msg-1");
      scheduler.cancelInPlace(agentId);
      await store.updateAgentState(agentId, (prev) => ({
        ...prev,
        pendingSilentInPlace: makePendingSilentRecord(),
      }));
      (
        router as unknown as {
          pendingRouteByAgent: Map<string, Record<string, unknown>>;
        }
      ).pendingRouteByAgent.set(agentId, {
        targetProfile: "heavy",
        targetProvider: "codex",
        source: "tool",
        sourceTurnId: "t-ext",
        queuedAtMs: Date.now(),
        openedNewProvider: false,
      });

      const conflictResult = await executeSilentInPlaceHandoff(
        deps,
        { agentId, expectedTurnId: "acp:msg_turn_1" },
        fakePaseo,
      );
      assert.equal(conflictResult.ok, false);
      if (!conflictResult.ok) {
        assert.equal(conflictResult.code, "route_conflict");
      }
      assert.equal(switchCalls.length, 1, "外部路由冲突期间不得发送 switchAgentProvider");
      assert.ok(logs.warn.some((line) => line.includes(agentId) && line.includes("route_conflict")));
    } finally {
      router.dispose();
      scheduler.dispose();
    }
  });

  it("Finding 2A: 手动切换 provider 后会话正处于 activeTurn 时，点击立即切换应优先判 provider_changed 并清理旧 pending 与 marker/receipt", async () => {
    const dir = await makeTempDir("ch-provider-before-active-");
    const agentId = "cb9312f7-934b-4e84-9d50-a5f0f8897ee7";
    const convId = "25c75496-3d50-4e36-863f-a83cc233682f";
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const { logger, logs } = makeLogCapture();
    let broadcastCount = 0;

    try {
      await store.updateAgentState(agentId, (prev) => ({
        ...prev,
        lastProvider: "antigravity",
        pendingSilentInPlace: makePendingSilentRecord(),
      }));
      const markerPath = path.join(store.silentHooksDir, `${convId}.json`);
      await fs.access(markerPath);
      await fs.mkdir(store.silentInterceptsDir, { recursive: true });
      const receiptPath = store.getSilentInterceptReceiptPath(agentId);
      await fs.writeFile(receiptPath, JSON.stringify({ version: 1, agentId }), "utf8");

      // 模拟 cb9312f7 真实故障现场：已手动切到 better-paseo-antigravity 且新回合仍在运行 (activeTurn != null)
      const snapshotRef = {
        current: makeAgentSnapshot(agentId, {
          provider: "better-paseo-antigravity",
          status: "running",
          activeTurn: { turnId: "acp:msg_running_turn" },
        }),
      };
      const fakePaseo = makeFakePaseo(agentId, snapshotRef);
      const deps: HandoffEngineDeps = {
        store,
        scheduler,
        logger,
        env: {},
        thresholdEnvFile: null,
        getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" }),
        onSilentHandoffStateChange: () => {
          broadcastCount += 1;
        },
      };

      const res = await executeSilentInPlaceHandoff(
        deps,
        { agentId, expectedTurnId: "acp:msg_turn_1" },
        fakePaseo,
      );
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.code, "provider_changed", "已切换 provider 时绝不能被 active_turn 截胡而保留过期 pending");
      }
      assert.equal((await store.getAgentState(agentId)).pendingSilentInPlace, undefined);
      assert.equal(broadcastCount, 1);
      await assert.rejects(() => fs.access(markerPath));
      await assert.rejects(() => fs.access(receiptPath));
      assert.ok(logs.warn.some((line) => line.includes(agentId) && line.includes("provider_changed")));
    } finally {
      scheduler.dispose();
    }
  });

  it("Finding 2B: 手动 provider_switch 在 agent_update、低水位 canceled turn.after 与插件重载 restorePendingArchives 均会清理旧 pendingSilentInPlace 与 marker", async () => {
    const dir = await makeTempDir("ch-manual-switch-cleanup-");
    const agentId = "cb9312f7-934b-4e84-9d50-a5f0f8897ee7";
    const convId = "25c75496-3d50-4e36-863f-a83cc233682f";
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const tracker = new MidTurnHandoffTracker();
    const { logger } = makeLogCapture();
    let broadcastCount = 0;

    const settings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      enabled: true,
      mainHandoffTriggerMode: "smart",
    };

    const seedPending = async () => {
      await store.updateAgentState(agentId, (prev) => ({
        ...prev,
        lastProvider: "antigravity",
        pendingSilentInPlace: makePendingSilentRecord(),
      }));
      await fs.mkdir(store.silentInterceptsDir, { recursive: true });
      await fs.writeFile(store.getSilentInterceptReceiptPath(agentId), "{}", "utf8");
    };

    const markerPath = path.join(store.silentHooksDir, `${convId}.json`);
    const receiptPath = store.getSilentInterceptReceiptPath(agentId);

    try {
      const switchedSnap = makeAgentSnapshot(agentId, {
        provider: "better-paseo-antigravity",
        status: "running",
        activeTurn: { turnId: "acp:msg_new_turn" },
        lastUsage: { contextWindowUsedTokens: 15_000 },
      });
      const snapshotRef = { current: switchedSnap };
      const fakePaseo = makeFakePaseo(agentId, snapshotRef);
      const deps: HandoffEngineDeps = {
        store,
        scheduler,
        midTurnTracker: tracker,
        logger,
        env: {},
        thresholdEnvFile: null,
        getSettings: () => settings,
        onSilentHandoffStateChange: () => {
          broadcastCount += 1;
        },
      };

      // (1) agent_update 推送已切换后的新 provider（即使仍在 running）即刻清理旧 pending 与 marker
      await seedPending();
      await fs.access(markerPath);
      await handleAgentUpdateForMidTurn(deps, { kind: "upsert", agent: switchedSnap }, fakePaseo, tracker);
      assert.equal((await store.getAgentState(agentId)).pendingSilentInPlace, undefined);
      await assert.rejects(() => fs.access(markerPath));
      await assert.rejects(() => fs.access(receiptPath));
      assert.equal(broadcastCount, 1);

      // (2) 取消/失败的低水位新 provider 回合结束时，handleAgentTurnAfter 不得因 usedTokens < handoffThreshold 提前返回而遗留旧 pending
      await seedPending();
      snapshotRef.current = makeAgentSnapshot(agentId, {
        provider: "better-paseo-antigravity",
        status: "idle",
        activeTurn: null,
        lastUsage: { contextWindowUsedTokens: 12_000 },
      });
      const fakePaseoAfter = makeFakePaseo(agentId, snapshotRef, {
        timelineEntries: [
          {
            seqStart: 819,
            seqEnd: 819,
            turnId: "acp:msg_canceled_new",
            item: { type: "user_message", text: "继续" },
          },
        ],
      });
      await handleAgentTurnAfter(
        deps,
        {
          agent: {
            id: agentId,
            title: "测试主控会话",
            provider: "better-paseo-antigravity",
            cwd: "/tmp/work",
            workspaceId: "ws-1",
            parentAgentId: null,
            background: false,
            metadata: {},
          },
          turnId: "acp:msg_canceled_new",
          outcome: { kind: "canceled", reason: "user_stopped" },
        },
        fakePaseoAfter,
      );
      assert.equal((await store.getAgentState(agentId)).pendingSilentInPlace, undefined);
      await assert.rejects(() => fs.access(markerPath));
      assert.equal(broadcastCount, 2);

      // (3) 插件重载 restorePendingArchives 发现 state.json 残留旧 pending 但会话已切至新 provider，应清理且绝不复活 marker
      await seedPending();
      await restorePendingArchives(deps, fakePaseoAfter);
      assert.equal((await store.getAgentState(agentId)).pendingSilentInPlace, undefined);
      await assert.rejects(() => fs.access(markerPath));
      await assert.rejects(() => fs.access(receiptPath));
      assert.equal(broadcastCount, 3);
    } finally {
      scheduler.dispose();
    }
  });

  it("Finding 2C & 2D: 客户端 stale_turn 自动刷新快照打破死循环，异常时必释放 inFlight 并弹出错误提示", async () => {
    const { registerSilentHandoffContributions } = loadClientSilentHandoffModule();
    const toastErrors: string[] = [];
    const toastShows: string[] = [];
    const rpcCalls: Array<{ name: string; input: unknown }> = [];
    let stateFetchCount = 0;

    const composer: PluginComposer = {
      context: "agent",
      prompt: "继续干活",
      attachments: [],
      agent: {
        provider: "antigravity",
        model: "gemini-4-neon",
        mode: "full-access",
        thinking: "high",
        options: {},
        metadata: {},
      },
      setPrompt: (next: string) => {
        (composer as { prompt: string }).prompt = next;
      },
      insertText: () => undefined,
      focus: async () => undefined,
      addAttachment: () => undefined,
      removeAttachment: () => undefined,
      setProvider: async () => undefined,
      setModel: async () => undefined,
      setMode: async () => undefined,
      setThinking: async () => undefined,
      setOptions: async () => undefined,
      setMetadata: async () => undefined,
    };

    const snapshotV1: SilentHandoffStateSnapshot = {
      epochId: "ep-1",
      revision: 1,
      pendingNewSessions: [],
      pendingInPlace: [
        {
          agentId: "agent-client-1",
          mode: "native_switch",
          sourceTurnId: "turn-old",
          targetProviderModel: "better-paseo-antigravity/gemini-4-neon",
          usedTokens: 320_000,
          handoffFilePath: "/tmp/h1.md",
          hookInterceptSupported: true,
          createdAt: "2026-12-21T05:22:00.000Z",
        },
      ],
    };
    const snapshotV2: SilentHandoffStateSnapshot = {
      epochId: "ep-1",
      revision: 2,
      pendingNewSessions: [],
      pendingInPlace: [
        {
          ...snapshotV1.pendingInPlace[0]!,
          sourceTurnId: "turn-new",
          createdAt: "2026-12-21T05:23:00.000Z",
        },
      ],
    };

    let throwOnce = false;
    const composerActionHolder: {
      render: (() => { props?: { onPress?: () => Promise<void> } } | null) | null;
    } = { render: null };

    const client: SilentHandoffClient = {
      paseo: {} as SilentHandoffClient["paseo"],
      composers: (selector) => ("agentId" in selector && selector.agentId === "agent-client-1" ? [composer] : []),
      addComposerItem: (contrib) => {
        composerActionHolder.render = contrib.Component as unknown as typeof composerActionHolder.render;
        return () => undefined;
      },
      rpc: (async (contract: { name: string }, input: Record<string, unknown>) => {
        rpcCalls.push({ name: contract.name, input });
        if (contract.name === getSilentHandoffStateRpc.name) {
          stateFetchCount += 1;
          return stateFetchCount <= 2 ? snapshotV1 : snapshotV2;
        }
        if (contract.name === executeSilentInPlaceHandoffRpc.name) {
          if (throwOnce) {
            throwOnce = false;
            throw new Error("network timeout");
          }
          if (input.expectedTurnId !== "turn-new") {
            return {
              ok: false,
              code: "stale_turn",
              error: "交接状态已更新到最新回合，请重新点击按钮",
            };
          }
          return { ok: true, agentId: "agent-client-1", mode: "native_switch" };
        }
        throw new Error(`unexpected rpc: ${contract.name}`);
      }) as SilentHandoffClient["rpc"],
    };

    const ctrl = registerSilentHandoffContributions(client, {
      hooks: {
        useComposer: () => composer,
        useComposers: () => [composer],
        useSettings: () =>
          ({ status: "ready", values: { ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" } }) as never,
        useToast: () => ({
          show: (msg: string) => toastShows.push(msg),
          error: (msg: string) => toastErrors.push(msg),
        }) as never,
        useEffect: (fn) => {
          fn();
        },
        useState: ((init: unknown) => [init, () => undefined]) as never,
      },
    });

    try {
      // 等待初始化 refreshState 完成（snapshotV1: turn-old）
      await ctrl.refreshState();
      // 模拟首轮点击时组件未提前同步，直接通过 <Action /> 渲染并点击
      assert.ok(composerActionHolder.render);
      const rendered1 = composerActionHolder.render();
      assert.ok(rendered1?.props?.onPress, "应渲染底栏 <Action /> 按钮");

      // 第 1 次点击：带旧 turn-old，服务端返回 stale_turn -> 客户端应弹错、释放 busy、并自动刷新拿到 turn-new
      await rendered1!.props!.onPress!();
      assert.equal(ctrl.isInPlaceBusy("agent-client-1"), false);
      assert.equal(ctrl.getPendingInPlace("agent-client-1")?.sourceTurnId, "turn-new", "stale_turn 后应自动刷新至最新 turnId");
      assert.ok(toastErrors.some((m) => m.includes("最新回合")));

      // 第 2 次点击：模拟网络异常 -> 必须释放 busy、保留草稿、弹出错误提示
      throwOnce = true;
      const rendered2 = composerActionHolder.render();
      await rendered2!.props!.onPress!();
      assert.equal(ctrl.isInPlaceBusy("agent-client-1"), false);
      assert.equal(composer.prompt, "继续干活", "失败时草稿必须保留");
      assert.ok(toastErrors.some((m) => m.includes("network timeout")));

      // 第 3 次点击：带最新 turn-new 成功提交并清空草稿
      const rendered3 = composerActionHolder.render();
      await rendered3!.props!.onPress!();
      assert.equal(ctrl.isInPlaceBusy("agent-client-1"), false);
      assert.equal(ctrl.hasPendingInPlace("agent-client-1"), false);
      assert.equal(composer.prompt, "");
      assert.ok(toastShows.some((m) => m.includes("原地交接")));
    } finally {
      ctrl.dispose();
    }
  });

  it("Finding 3: executeSilentInPlaceHandoff 全部失败分支均输出脱敏结构化告警日志且不泄露正文或密钥", async () => {
    const dir = await makeTempDir("ch-failure-logs-");
    const agentId = "agent-log-1";
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const { logger, logs } = makeLogCapture();
    const snapshotRef = { current: makeAgentSnapshot(agentId) };
    const fakePaseo = makeFakePaseo(agentId, snapshotRef);
    const deps: HandoffEngineDeps = {
      store,
      scheduler,
      logger,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" }),
      executeInPlaceSwitch: async () => ({
        ok: false,
        kind: "confirmed_failure",
        code: "connect_or_config_failed",
        error: "dial failed token=sk-live-secret-9999",
      }),
    };

    const secretUserMessage = "USER_PRIVATE_BODY_DO_NOT_LOG sk-live-secret-9999";

    try {
      // 1) not_found
      const rNotFound = await executeSilentInPlaceHandoff(
        deps,
        { agentId, userMessage: secretUserMessage },
        fakePaseo,
      );
      assert.equal(rNotFound.ok, false);

      // 2) stale_turn
      await store.updateAgentState(agentId, (prev) => ({
        ...prev,
        pendingSilentInPlace: makePendingSilentRecord(),
      }));
      const rStale = await executeSilentInPlaceHandoff(
        deps,
        { agentId, expectedTurnId: "wrong-turn", userMessage: secretUserMessage },
        fakePaseo,
      );
      assert.equal(rStale.ok, false);

      // 3) active_turn
      snapshotRef.current = makeAgentSnapshot(agentId, { activeTurn: { turnId: "busy-turn" } });
      const rActive = await executeSilentInPlaceHandoff(
        deps,
        { agentId, expectedTurnId: "acp:msg_turn_1", userMessage: secretUserMessage },
        fakePaseo,
      );
      assert.equal(rActive.ok, false);

      // 4) failed (connect_or_config_failed)
      snapshotRef.current = makeAgentSnapshot(agentId, { activeTurn: null });
      const rFailed = await executeSilentInPlaceHandoff(
        deps,
        { agentId, expectedTurnId: "acp:msg_turn_1", userMessage: secretUserMessage },
        fakePaseo,
      );
      assert.equal(rFailed.ok, false);

      // 校验每个失败码均有结构化日志且零正文/密钥泄漏
      for (const expectedCode of ["not_found", "stale_turn", "active_turn", "failed"]) {
        assert.ok(
          logs.warn.some((line) => line.includes(agentId) && line.includes(expectedCode)),
          `缺少 ${expectedCode} 失败诊断日志，当前 warn: ${JSON.stringify(logs.warn)}`,
        );
      }
      const allLogs = [...logs.info, ...logs.warn, ...logs.error, ...logs.debug].join("\n");
      assert.ok(!allLogs.includes("USER_PRIVATE_BODY_DO_NOT_LOG"), "日志严禁泄露用户输入正文");
      assert.ok(!allLogs.includes("sk-live-secret-9999"), "日志严禁泄露密钥");
    } finally {
      scheduler.dispose();
    }
  });

  it("负例边界: switch_busy 竞态必回滚返回 route_conflict 且不误报成功；in-flight pendingInPlaceSwitch 不被 agent_update 误清", async () => {
    const dir = await makeTempDir("ch-negative-guards-");
    const agentId = "agent-neg-1";
    const convId = "25c75496-3d50-4e36-863f-a83cc233682f";
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const tracker = new MidTurnHandoffTracker();
    const { logger, logs } = makeLogCapture();
    const snapshotRef = { current: makeAgentSnapshot(agentId) };
    const fakePaseo = makeFakePaseo(agentId, snapshotRef);
    const markerPath = path.join(store.silentHooksDir, `${convId}.json`);

    try {
      // 1) switch_busy 竞态：不删 pendingSilentInPlace、回滚 pendingInPlaceSwitch、恢复 marker 并返回 route_conflict
      await store.updateAgentState(agentId, (prev) => ({
        ...prev,
        lastProvider: "antigravity",
        pendingSilentInPlace: makePendingSilentRecord(),
      }));
      await fs.unlink(markerPath);
      const resBusy = await executeSilentInPlaceHandoff(
        {
          store,
          scheduler,
          logger,
          env: {},
          thresholdEnvFile: null,
          getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" }),
          executeInPlaceSwitch: async () => ({
            ok: false,
            kind: "uncertain",
            code: "switch_busy",
            error: "切换已取消或存在待办",
          }),
        },
        { agentId, expectedTurnId: "acp:msg_turn_1", hookIntercepted: true },
        fakePaseo,
      );
      assert.equal(resBusy.ok, false);
      if (!resBusy.ok) assert.equal(resBusy.code, "route_conflict");
      const afterBusy = await store.getAgentState(agentId);
      assert.ok(afterBusy.pendingSilentInPlace, "switch_busy 未发 RPC 时应保留 pendingSilentInPlace");
      assert.equal(afterBusy.pendingInPlaceSwitch, undefined, "switch_busy 必须回滚 pendingInPlaceSwitch");
      assert.equal(scheduler.hasInPlace(agentId), false, "switch_busy 必须释放 inPlace 信号");
      await fs.access(markerPath);
      assert.ok(logs.warn.some((line) => line.includes(agentId) && line.includes("route_conflict")));

      // 2) 当 pendingInPlaceSwitch 正在进行中，agent_update 携带新 provider 不得误清 pendingSilentInPlace
      await store.updateAgentState(agentId, (prev) => ({
        ...prev,
        pendingInPlaceSwitch: {
          sourceTurnId: "acp:msg_turn_1",
          role: "main",
          strategy: "auto",
          parentId: null,
          compactMessageId: "c1",
          resumeMessageId: "r1",
          resumePrompt: "resume",
          preCompactTokens: 320_000,
          handoffThreshold: 300_000,
          handoffFilePath: "/tmp/h.md",
          resolvedProviderModel: "better-paseo-antigravity/gemini-4-neon",
          sourceProvider: "antigravity",
          sourceModel: "gemini-4-neon",
          sourceModeId: "full-access",
          sourceThinkingOptionId: "high",
          sourceRequestedThinkingOptionId: "high",
          sourceSessionId: makePendingSilentRecord().sourceSessionId,
          targetProvider: "better-paseo-antigravity",
          targetModel: "gemini-4-neon",
          targetModeId: "full-access",
          phase: "dispatched",
          sentAt: "2026-12-21T05:24:00.000Z",
          deadlineAtMs: Date.now() + 60_000,
        },
      }));
      await handleAgentUpdateForMidTurn(
        {
          store,
          scheduler,
          midTurnTracker: tracker,
          logger,
          env: {},
          thresholdEnvFile: null,
          getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" }),
        },
        {
          kind: "upsert",
          agent: makeAgentSnapshot(agentId, { provider: "better-paseo-antigravity" }),
        },
        fakePaseo,
        tracker,
      );
      assert.ok(
        (await store.getAgentState(agentId)).pendingSilentInPlace,
        "进行中的 pendingInPlaceSwitch 期间 agent_update 不得误删 pendingSilentInPlace",
      );
    } finally {
      scheduler.dispose();
    }
  });

  it("重载时序回归: 无 server.paseo 时 settingsHandle.read()/subscribe(smart) 不得早于 ensureRestored 复活过期 marker，禁用/auto 立即清理，经 RPC/订阅/Hook 核验后仅补写有效 marker", async () => {
    const dir = await makeTempDir("ch-reload-marker-timing-");
    const staleAgentId = "agent-reload-stale";
    const staleConvId = "11111111-1111-4111-8111-111111111111";
    const validAgentId = "agent-reload-valid";
    const validConvId = "22222222-2222-4222-8222-222222222222";
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const { logger } = makeLogCapture();

    const seedBoth = async () => {
      await store.updateAgentState(staleAgentId, (prev) => ({
        ...prev,
        lastProvider: "antigravity",
        pendingSilentInPlace: {
          ...makePendingSilentRecord(),
          sourceSessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: staleConvId } })}`,
          sourceProvider: "antigravity",
        },
      }));
      await store.updateAgentState(validAgentId, (prev) => ({
        ...prev,
        lastProvider: "antigravity",
        pendingSilentInPlace: {
          ...makePendingSilentRecord(),
          sourceSessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: validConvId } })}`,
          sourceProvider: "antigravity",
        },
      }));
      await fs.unlink(path.join(store.silentHooksDir, `${staleConvId}.json`)).catch(() => undefined);
      await fs.unlink(path.join(store.silentHooksDir, `${validConvId}.json`)).catch(() => undefined);
    };

    const makeReloadFakePaseo = (): PaseoServerLike => {
      const snaps: Record<string, AgentSnapshotLike> = {
        [staleAgentId]: makeAgentSnapshot(staleAgentId, {
          provider: "better-paseo-antigravity",
          persistence: { sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: staleConvId } })}` },
        }),
        [validAgentId]: makeAgentSnapshot(validAgentId, {
          provider: "antigravity",
          persistence: { sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: validConvId } })}` },
        }),
      };
      return {
        agents: {
          ref(id: string) {
            return {
              id,
              get archivedAt() {
                return snaps[id]?.archivedAt ?? null;
              },
              get activeTurn() {
                return snaps[id]?.activeTurn ?? null;
              },
              get lastUsage() {
                return snaps[id]?.lastUsage ?? null;
              },
              current: () => snaps[id] ?? null,
              refresh: async () => ({ agent: snaps[id]! }),
              commands: async () => ({ commands: [] }),
              queue: { list: async () => ({ held: false, items: [] }) },
              timeline: {
                refetch: async () => ({ epoch: "ep-1", entries: [], hasOlder: false, reset: false, staleCursor: false }),
                append: async () => ({ seq: 1, epoch: "ep-1" }),
              },
              send: async () => undefined,
              archive: async () => undefined,
            };
          },
          create: async () => ({ id: "unused-successor" }),
        },
        workspaces: {
          ref: () => {
            throw new Error("unexpected workspace ref");
          },
        },
      };
    };

    const createFakeServer = (initialSettings: ContextHandoffSettings) => {
      const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
      const hooks = new Map<string, (payload: unknown, ctx: { paseo: PaseoServerLike }) => unknown>();
      let subFn: ((state: { status: "ready"; values: ContextHandoffSettings; revision: string }) => void) | null = null;
      const server: PluginServerContext = {
        registerSettings: () => ({
          read: async () => ({ status: "ready" as const, values: initialSettings, revision: "1" }),
          subscribe: (fn: (state: { status: "ready"; values: ContextHandoffSettings; revision: string }) => void) => {
            subFn = fn;
            return () => undefined;
          },
        }),
        handle: (contract: { name: string }, handler: (input: unknown, ctx: unknown) => unknown) => {
          handlers.set(contract.name, handler);
        },
        addHook: (name: string, handler: (payload: unknown, ctx: { paseo: PaseoServerLike }) => unknown) => {
          hooks.set(name, handler);
          return () => undefined;
        },
      } as unknown as PluginServerContext;
      return {
        server,
        handlers,
        hooks,
        emitSettings: (values: ContextHandoffSettings, revision: string) => {
          assert.ok(subFn, "settingsHandle.subscribe 应已注册");
          subFn({ status: "ready", values, revision });
        },
      };
    };

    try {
      // 场景 1: 无 server.paseo 启动（smart），read() 与 subscribe(auto->smart) 均不得复活未核验 marker；
      // 随后经 getSilentHandoffStateRpc(ctx.paseo) 触发 ensureRestored，清理过期会话并仅补写有效 marker。
      await seedBoth();
      const s1 = createFakeServer({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" });
      const dispose1 = serverContribute(s1.server, { store, scheduler, logger, env: {}, thresholdEnvFile: null });
      try {
        await new Promise((r) => setTimeout(r, 25));
        assert.deepEqual(
          await fs.readdir(store.silentHooksDir),
          [],
          "restorePendingArchives 尚未核验前，settingsHandle.read() 不得复活 stale 或未核验 marker",
        );

        s1.emitSettings({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" }, "2");
        await new Promise((r) => setTimeout(r, 25));
        assert.deepEqual(await fs.readdir(store.silentHooksDir), []);

        s1.emitSettings({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" }, "3");
        await new Promise((r) => setTimeout(r, 25));
        assert.deepEqual(
          await fs.readdir(store.silentHooksDir),
          [],
          "restorePendingArchives 尚未核验前，settingsHandle.subscribe 切回 smart 也不得复活 stale marker",
        );

        const getStateHandler = s1.handlers.get(getSilentHandoffStateRpc.name);
        assert.ok(getStateHandler, "get-silent-handoff-state RPC 应已注册");

        // ctx === undefined 时安全降级不抛错
        await getStateHandler({}, undefined);
        assert.deepEqual(await fs.readdir(store.silentHooksDir), []);

        // 带 ctx.paseo 的 RPC 触发 ensureRestored，返回已核验状态并仅补写有效 marker
        const snapshot = (await getStateHandler({}, { paseo: makeReloadFakePaseo() })) as SilentHandoffStateSnapshot;
        assert.deepEqual(
          snapshot.pendingInPlace.map((item) => item.agentId),
          [validAgentId],
        );
        assert.equal((await store.getAgentState(staleAgentId)).pendingSilentInPlace, undefined);
        assert.ok((await store.getAgentState(validAgentId)).pendingSilentInPlace);
        assert.deepEqual(await fs.readdir(store.silentHooksDir), [`${validConvId}.json`]);
      } finally {
        dispose1();
      }

      // 场景 2: 禁用/auto 模式启动时，即使尚未 ensureRestored，settingsHandle.read() 仍立即清理残留 marker。
      await store.syncAllSilentHookMarkers(true);
      await fs.access(path.join(store.silentHooksDir, `${validConvId}.json`));
      const s2 = createFakeServer({ ...DEFAULT_SETTINGS, enabled: false, mainHandoffTriggerMode: "smart" });
      const dispose2 = serverContribute(s2.server, { store, scheduler, logger, env: {}, thresholdEnvFile: null });
      try {
        await new Promise((r) => setTimeout(r, 25));
        assert.deepEqual(await fs.readdir(store.silentHooksDir), [], "禁用启动时应立即清理全部残留 marker");
      } finally {
        dispose2();
      }

      // 场景 3: silentHandoffStateSubscription 可同步返回并触发 ensureRestored，仅推送已核验状态。
      await seedBoth();
      const s3 = createFakeServer({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" });
      const dispose3 = serverContribute(s3.server, { store, scheduler, logger, env: {}, thresholdEnvFile: null });
      try {
        await new Promise((r) => setTimeout(r, 25));
        assert.deepEqual(await fs.readdir(store.silentHooksDir), []);

        const subHandler = s3.handlers.get(silentHandoffStateSubscription.name);
        assert.ok(subHandler, "silent-handoff-state 订阅应已注册");
        const pushed: SilentHandoffStateSnapshot[] = [];
        const ac = new AbortController();
        const subRet = subHandler({}, {
          paseo: makeReloadFakePaseo(),
          signal: ac.signal,
          push: async (snap: SilentHandoffStateSnapshot) => {
            pushed.push(snap);
          },
        });
        assert.equal(subRet, undefined, "订阅 handler 不应返回 Promise 以避免立即关闭订阅");
        await new Promise((r) => setTimeout(r, 40));
        ac.abort();
        assert.ok(pushed.length >= 1, "订阅应推送至少一次核验后快照");
        assert.deepEqual(
          pushed[pushed.length - 1]!.pendingInPlace.map((item) => item.agentId),
          [validAgentId],
        );
        assert.equal((await store.getAgentState(staleAgentId)).pendingSilentInPlace, undefined);
        assert.deepEqual(await fs.readdir(store.silentHooksDir), [`${validConvId}.json`]);
      } finally {
        dispose3();
      }

      // 场景 4: 生命周期 hook（agent.turn.before）触发 ensureRestored 后，清理过期会话并仅补写有效 marker。
      await seedBoth();
      const s4 = createFakeServer({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" });
      const dispose4 = serverContribute(s4.server, { store, scheduler, logger, env: {}, thresholdEnvFile: null });
      try {
        await new Promise((r) => setTimeout(r, 25));
        assert.deepEqual(await fs.readdir(store.silentHooksDir), []);
        const beforeHook = s4.hooks.get("agent.turn.before");
        assert.ok(beforeHook, "agent.turn.before 钩子应已注册");
        await beforeHook({}, { paseo: makeReloadFakePaseo() });
        assert.equal((await store.getAgentState(staleAgentId)).pendingSilentInPlace, undefined);
        assert.ok((await store.getAgentState(validAgentId)).pendingSilentInPlace);
        assert.deepEqual(await fs.readdir(store.silentHooksDir), [`${validConvId}.json`]);
      } finally {
        dispose4();
      }
    } finally {
      scheduler.dispose();
    }
  });
});
