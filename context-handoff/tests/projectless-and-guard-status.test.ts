import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import {
  ArchiveScheduler,
  handleAgentArchiveAfter,
  handleAgentTurnAfter,
  handleAgentUpdateForMidTurn,
  MidTurnHandoffTracker,
  restorePendingArchives,
  type AgentCreateOptionsLike,
  type AgentSnapshotLike,
  type HandoffEngineDeps,
  type PaseoServerLike,
  type TurnAfterEvent,
} from "../server/handoff-engine";
import {
  AUTO_ROUTE_ASTRA_FALLBACK_ENV_VAR,
  AUTO_ROUTE_ENV_VAR,
  LOCAL_CLIENT_CAPABILITIES,
  ModelRouter,
  type InPlaceSwitchAgentProviderParams,
  type LocalSwitchClientLike,
  type OpenBeforeRequestWithCapabilities,
} from "../server/model-router";
import {
  GUARD_STATUS_CIRCUIT_BREAKER_TTL_MS,
  GUARD_STATUS_IGNORED_HELPER_TTL_MS,
  GUARD_STATUS_SUBAGENT_DELIVERED_SKIP_TTL_MS,
  HandoffStateStore,
  isSafeGuardAgentId,
} from "../server/state";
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
    cwd: "/tmp/projectless-work",
    workspaceId: null,
    title: "无项目工作区测试会话",
    currentModeId: "full-access",
    thinkingOptionId: "xhigh",
    effectiveThinkingOptionId: "xhigh",
    status: "idle",
    activeTurn: null,
    archivedAt: null,
    lastUsage: {
      contextWindowUsedTokens: 310_000,
      contextWindowMaxTokens: 1_000_000,
    },
    labels: {
      "paseo.session-role": "main",
    },
    ...overrides,
  };
}

function makeTimeline(entries: Array<{ turnId: string; seq: number; role: "user" | "assistant"; text: string }>) {
  const mapped = entries.map((e) => ({
    seqStart: e.seq,
    seqEnd: e.seq,
    turnId: e.turnId,
    item:
      e.role === "user"
        ? { type: "user_message" as const, text: e.text, messageId: `m-${e.seq}` }
        : { type: "assistant_message" as const, text: e.text },
  }));
  return {
    refetch: async () => ({
      epoch: "ep-1",
      entries: mapped,
      hasOlder: false,
      staleCursor: false,
      reset: false,
      activeSegmentStartSeq: 0,
    }),
    append: async () => ({ id: "notice-1" }),
  };
}

function makeTurnEvent(
  agentId: string,
  turnId: string,
  overrides: Partial<TurnAfterEvent["agent"]> = {},
): TurnAfterEvent {
  return {
    agent: {
      id: agentId,
      workspaceId: null,
      parentAgentId: null,
      provider: "antigravity",
      cwd: "/tmp/projectless-work",
      title: "测试会话",
      background: false,
      metadata: {},
      labels: { "paseo.session-role": "main" },
      ...overrides,
    },
    turnId,
    outcome: { kind: "completed" },
  };
}

describe("projectless_workspaces fallback, subagent follow-up re-evaluation, and guard-status contract v1", () => {
  it("declares projectless_workspaces capability in LOCAL_CLIENT_CAPABILITIES and model-router createHostClient", async () => {
    assert.equal(LOCAL_CLIENT_CAPABILITIES.projectless_workspaces, true);
    const routerSrc = await fs.readFile(path.resolve("server/model-router.ts"), "utf8");
    assert.match(routerSrc, /capabilities:\s*\{\s*\.\.\.LOCAL_CLIENT_CAPABILITIES\s*\}/);
  });

  it("recovers projectless agent snapshot via fetchSwitchAgent when session.refresh/current return null and triggers handoff", async () => {
    const dir = await makeTempDir("ch-projectless-ok-");
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const { logger, logs } = makeLogger();
    const now = new Date("2026-12-21T13:30:00.000Z");
    const agentId = "agent-projectless-1";
    const createdCalls: Array<AgentCreateOptionsLike & { workspaceId?: string | null; cwd?: string }> = [];
    const fetchCalls: string[] = [];

    const fallbackSnap = makeSnapshot(agentId, {
      workspaceId: null,
      lastUsage: { contextWindowUsedTokens: 320_000, contextWindowMaxTokens: 1_000_000 },
    });
    const timeline = makeTimeline([
      { turnId: "t-1", seq: 1, role: "user", text: "请继续处理任务" },
      { turnId: "t-1", seq: 2, role: "assistant", text: "处理中，还有后续步骤待完成。" },
    ]);

    const paseo = {
      agents: {
        ref: (id: string) => {
          if (id === agentId) {
            return {
              archivedAt: null,
              activeTurn: null,
              lastUsage: null,
              current: () => null,
              refresh: async () => null,
              timeline,
              send: async () => undefined,
              commands: async () => ({ commands: [] }),
            };
          }
          return {
            archivedAt: null,
            activeTurn: null,
            lastUsage: null,
            current: () => makeSnapshot(id),
            refresh: async () => ({ agent: makeSnapshot(id) }),
            timeline: makeTimeline([]),
            send: async () => undefined,
            commands: async () => ({ commands: [] }),
          };
        },
        create: async (options: AgentCreateOptionsLike & { workspaceId?: string | null; cwd?: string }) => {
          createdCalls.push(options);
          return { id: "succ-projectless-1", workspaceId: options.workspaceId ?? null, cwd: options.cwd ?? "" };
        },
      },
      providers: {
        listAvailable: async () => ({
          providers: [{ provider: "antigravity", available: true }],
        }),
      },
    } as unknown as PaseoServerLike;

    const settings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      enabled: true,
      mainHandoffTokens: 300_000,
      mainCompactTokens: 350_000,
      mainHandoffStrategy: "new-session",
      mainHandoffTriggerMode: "auto",
      archiveOldMainOnHandoff: false,
    };

    const deps: HandoffEngineDeps = {
      store,
      scheduler,
      logger,
      now: () => now,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => settings,
      fetchSwitchAgent: async (id) => {
        fetchCalls.push(id);
        return id === agentId ? fallbackSnap : null;
      },
    };

    await handleAgentTurnAfter(deps, makeTurnEvent(agentId, "t-1"), paseo);
    scheduler.dispose();

    assert.ok(fetchCalls.includes(agentId), "should invoke local fallback fetchSwitchAgent");
    assert.equal(createdCalls.length, 1, "should trigger handoff and create successor for projectless workspace");
    assert.equal(createdCalls[0].workspaceId, undefined);
    assert.equal(createdCalls[0].cwd, "/tmp/projectless-work");
    assert.ok(logs.info.some((line) => line.includes("projectless_workspaces 客户端兜底拉取")));
  });

  it("logs rate-limited diagnostic warning instead of silent return when both refresh and fallback return null", async () => {
    const dir = await makeTempDir("ch-projectless-miss-");
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const { logger, logs } = makeLogger();
    const now = new Date("2026-12-21T13:30:00.000Z");
    const agentId = "agent-missing-1";
    const timeline = makeTimeline([
      { turnId: "t-1", seq: 1, role: "user", text: "hi" },
      { turnId: "t-1", seq: 2, role: "assistant", text: "hello" },
    ]);

    const paseo = {
      agents: {
        ref: () => ({
          archivedAt: null,
          activeTurn: null,
          lastUsage: null,
          current: () => null,
          refresh: async () => null,
          timeline,
          send: async () => undefined,
          commands: async () => ({ commands: [] }),
        }),
      },
    } as unknown as PaseoServerLike;

    const deps: HandoffEngineDeps = {
      store,
      scheduler,
      logger,
      now: () => now,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true }),
      fetchSwitchAgent: async () => null,
    };

    await handleAgentTurnAfter(deps, makeTurnEvent(agentId, "t-1"), paseo);
    await handleAgentTurnAfter(deps, makeTurnEvent(agentId, "t-2"), paseo);

    const warnCount = logs.warn.filter((line) => line.includes(agentId) && line.includes("无法获取会话快照")).length;
    assert.equal(warnCount, 1, "should log warning once within rate-limit window instead of silent return or spam");

    await handleAgentArchiveAfter(deps, agentId);
    await handleAgentTurnAfter(deps, makeTurnEvent(agentId, "t-3"), paseo);
    const warnCountAfterArchive = logs.warn.filter((line) => line.includes(agentId) && line.includes("无法获取会话快照")).length;
    assert.equal(warnCountAfterArchive, 2, "archive should clear rate-limit cache");
    scheduler.dispose();
  });

  it("writes subagent_delivered_skip on final delivery, does not lock follow-up turn, and clears guard-status when follow-up triggers handoff", async () => {
    const dir = await makeTempDir("ch-subagent-followup-");
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const { logger } = makeLogger();
    const baseMs = Date.parse("2026-12-21T13:30:00.000Z");
    const now = new Date(baseMs);
    const agentId = "subagent-followup-1";
    const createdCalls: AgentCreateOptionsLike[] = [];

    let entries = [
      { turnId: "t-1", seq: 1, role: "user" as const, text: "请修复问题并落盘报告" },
      {
        turnId: "t-1",
        seq: 2,
        role: "assistant" as const,
        text: "已完成全部修复，全部单测通过，最终报告已落盘。结论：PASS",
      },
    ];
    let currentSnap = makeSnapshot(agentId, {
      workspaceId: "ws-1",
      title: "[rd] 子任务",
      labels: {
        "paseo.session-role": "subagent",
        "paseo.parent-agent-id": "parent-1",
      },
      lastUsage: { contextWindowUsedTokens: 260_000, contextWindowMaxTokens: 1_000_000 },
    });

    const paseo = {
      agents: {
        ref: (id: string) => {
          if (id === agentId) {
            return {
              archivedAt: null,
              activeTurn: null,
              lastUsage: currentSnap.lastUsage,
              current: () => currentSnap,
              refresh: async () => ({ agent: currentSnap }),
              timeline: makeTimeline(entries),
              send: async () => undefined,
              commands: async () => ({ commands: [] }),
              queue: { list: async () => ({ held: false, items: [] }) },
            };
          }
          return {
            archivedAt: null,
            activeTurn: null,
            lastUsage: null,
            current: () => makeSnapshot(id, { workspaceId: "ws-1" }),
            refresh: async () => ({ agent: makeSnapshot(id, { workspaceId: "ws-1" }) }),
            timeline: makeTimeline([]),
            send: async () => undefined,
            commands: async () => ({ commands: [] }),
          };
        },
        create: async (options: AgentCreateOptionsLike & { workspaceId?: string | null; cwd?: string }) => {
          createdCalls.push(options);
          return { id: "sub-succ-1", workspaceId: "ws-1", cwd: options.cwd ?? "/tmp/projectless-work" };
        },
      },
      workspaces: {
        ref: () => ({
          agents: {
            create: async (options: AgentCreateOptionsLike) => {
              createdCalls.push(options);
              return { id: "sub-succ-1", workspaceId: "ws-1", cwd: "/tmp/projectless-work" };
            },
          },
        }),
      },
      providers: {
        listAvailable: async () => ({
          providers: [{ provider: "antigravity", available: true }],
        }),
      },
    } as unknown as PaseoServerLike;

    const settings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      enabled: true,
      subHandoffTokens: 250_000,
      subCompactTokens: 300_000,
      subHandoffStrategy: "auto",
      subHandoffProviderModel: "antigravity/gemini-4-neon",
      archiveOldSubagentOnHandoff: false,
    };

    const deps: HandoffEngineDeps = {
      store,
      scheduler,
      logger,
      now: () => now,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => settings,
      switchQueueEmpty: async () => true,
    };

    const subEvent = (turnId: string) =>
      makeTurnEvent(agentId, turnId, {
        workspaceId: "ws-1",
        parentAgentId: "parent-1",
        title: "[rd] 子任务",
        labels: { "paseo.session-role": "subagent", "paseo.parent-agent-id": "parent-1" },
      });

    // 第 1 轮：明确交付完结，跳过交接并写出 subagent_delivered_skip
    await handleAgentTurnAfter(deps, subEvent("t-1"), paseo);
    assert.equal(createdCalls.length, 0, "final delivery turn should skip handoff");
    const recAfterT1 = await store.getAgentState(agentId);
    assert.equal(recAfterT1.handoffDone, false, "delivery skip must not lock handoffDone");
    assert.equal(recAfterT1.lastInPlaceHandoffTurnId, undefined);

    const guardAfterT1 = await store.readGuardStatus(agentId);
    assert.ok(guardAfterT1);
    assert.equal(guardAfterT1.version, 1);
    assert.equal(guardAfterT1.status, "subagent_delivered_skip");
    assert.equal(guardAfterT1.expiresAtMs, baseMs + GUARD_STATUS_SUBAGENT_DELIVERED_SKIP_TTL_MS);
    const guardPath = store.getGuardStatusPath(agentId)!;
    assert.equal((await fs.stat(guardPath)).mode & 0o777, 0o600);
    assert.equal((await fs.stat(store.guardStatusDir)).mode & 0o777, 0o700);

    // 第 2 轮：被主控续问且未交付完结，应重新评估并按 auto 策略（无 /compact 支持时回退新建后继）触发交接并清除 guard-status
    entries = [
      ...entries,
      { turnId: "t-2", seq: 3, role: "user", text: "请继续排查另一个边界问题" },
      { turnId: "t-2", seq: 4, role: "assistant", text: "已定位到一半，接下来还需要继续修改剩余模块。" },
    ];
    currentSnap = {
      ...currentSnap,
      lastUsage: { contextWindowUsedTokens: 275_000, contextWindowMaxTokens: 1_000_000 },
    };

    await handleAgentTurnAfter(deps, subEvent("t-2"), paseo);
    scheduler.dispose();

    assert.equal(createdCalls.length, 1, "follow-up turn must re-evaluate and trigger handoff");
    assert.equal(await store.readGuardStatus(agentId), null, "subagent_delivered_skip must be cleared when follow-up triggers handoff");
  });

  it("enforces guard-status v1 atomic writes, circuit_broken sync, ignored_helper dedup, path traversal guard, and fail-open behavior", async () => {
    const dir = await makeTempDir("ch-guard-status-");
    const store = new HandoffStateStore(dir);
    const baseMs = Date.parse("2026-12-21T13:30:00.000Z");

    // 路径穿越与非法 ID 防护
    for (const badId of ["../escape", "a/b", "a\\b", "..", ".", ".hidden", ""]) {
      assert.equal(isSafeGuardAgentId(badId), false, `expected invalid id: ${JSON.stringify(badId)}`);
      assert.equal(store.getGuardStatusPath(badId), null);
      assert.equal(
        await store.writeGuardStatus({
          agentId: badId,
          status: "ignored_helper",
          reason: "bad",
          expiresAtMs: baseMs + 1000,
          nowMs: baseMs,
        }),
        false,
      );
      assert.equal(await store.readGuardStatus(badId), null);
      assert.equal(await store.clearGuardStatus(badId), false);
    }

    // circuit_broken 自动随 state.json 同步写/删
    const cbAgent = "agent-cb-1";
    await store.updateAgentState(cbAgent, (prev) => ({
      ...prev,
      inPlaceCircuitBreaker: {
        signature: "antigravity|plan|codex|gpt-6.3-astra|auto|in-place|high",
        reason: "只读模式禁止跨族提权",
        sourceTurnId: "t-cb",
        recordedAt: new Date(baseMs).toISOString(),
      },
    }));
    const cbGuard = await store.readGuardStatus(cbAgent);
    assert.ok(cbGuard);
    assert.equal(cbGuard.status, "circuit_broken");
    assert.equal(cbGuard.expiresAtMs, baseMs + GUARD_STATUS_CIRCUIT_BREAKER_TTL_MS);
    const dirEntries = await fs.readdir(store.guardStatusDir);
    assert.deepEqual(dirEntries, [`${cbAgent}.json`], "should leave no temp files behind");

    // onlyStatuses 不会误删 circuit_broken
    assert.equal(await store.clearGuardStatus(cbAgent, ["subagent_delivered_skip"]), false);
    assert.equal((await store.readGuardStatus(cbAgent))?.status, "circuit_broken");

    // finishInPlaceSwitch 成功时自动清除 circuit_broken 与 guard-status 文件
    await store.updateAgentState(cbAgent, (prev) => ({
      ...prev,
      pendingInPlaceSwitch: {
        sourceTurnId: "t-cb",
        sourceSessionId: "sess-1",
        role: "main",
        strategy: "auto",
        parentId: null,
        compactMessageId: "c-1",
        resumeMessageId: "r-1",
        resumePrompt: "resume",
        preCompactTokens: 310_000,
        handoffThreshold: 300_000,
        handoffFilePath: "/tmp/h.md",
        sourceProvider: "antigravity",
        resolvedProviderModel: "codex/gpt-6.3-astra",
        targetProvider: "codex",
        targetModel: "gpt-6.3-astra",
        targetModeId: "auto",
        phase: "dispatched",
        sentAt: new Date(baseMs).toISOString(),
        deadlineAtMs: baseMs + 60_000,
      },
    }));
    await store.finishInPlaceSwitch(cbAgent, "r-1", "codex");
    assert.equal(await store.readGuardStatus(cbAgent), null);

    // ignored_helper 写盘、12h 内去重与归档删除
    const helperAgent = "helper-bg-1";
    const { logger } = makeLogger();
    const deps: HandoffEngineDeps = {
      store,
      logger,
      now: () => new Date(baseMs),
      env: {},
      thresholdEnvFile: null,
      getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true }),
    };
    const helperSnap = makeSnapshot(helperAgent, { background: true, status: "running", activeTurn: { turnId: "t-h1" } });
    const didInterrupt = await handleAgentUpdateForMidTurn(
      deps,
      { kind: "upsert", agent: helperSnap },
      { agents: { ref: () => { throw new Error("should not call ref"); } } } as unknown as PaseoServerLike,
      new MidTurnHandoffTracker(),
    );
    assert.equal(didInterrupt, false);
    const helperGuard = await store.readGuardStatus(helperAgent);
    assert.ok(helperGuard);
    assert.equal(helperGuard.status, "ignored_helper");
    assert.equal(helperGuard.expiresAtMs, baseMs + GUARD_STATUS_IGNORED_HELPER_TTL_MS);

    // 12h 内重复调用应被去重跳过
    assert.equal(
      await store.writeGuardStatus({
        agentId: helperAgent,
        status: "ignored_helper",
        reason: "内部或后台辅助会话，跳过自动交接",
        expiresAtMs: baseMs + 60_000 + GUARD_STATUS_IGNORED_HELPER_TTL_MS,
        nowMs: baseMs + 60_000,
      }),
      false,
    );
    await handleAgentArchiveAfter(deps, helperAgent);
    assert.equal(await store.readGuardStatus(helperAgent), null);

    // fail-open：当 guard-status 被占为普通文件导致 IO 失败时，不中断主状态持久化
    const badDir = await makeTempDir("ch-guard-failopen-");
    const badStore = new HandoffStateStore(badDir);
    await fs.writeFile(path.join(badDir, "guard-status"), "not-a-dir", "utf8");
    await badStore.updateAgentState("agent-fo-1", (prev) => ({
      ...prev,
      inPlaceCircuitBreaker: {
        signature: "sig",
        reason: "reason",
        sourceTurnId: "t-fo",
        recordedAt: new Date(baseMs).toISOString(),
      },
    }));
    const savedState = await badStore.getAgentState("agent-fo-1");
    assert.equal(savedState.inPlaceCircuitBreaker?.sourceTurnId, "t-fo");
  });

  it("P1-1: recovers null session.refresh() via local fetchSwitchAgent on explicit context_route and closes client", async () => {
    const dir = await makeTempDir("ch-p1-1-tool-");
    const paseoHome = path.join(dir, "paseo-home");
    await fs.mkdir(paseoHome, { recursive: true });
    await fs.writeFile(path.join(paseoHome, "local-credential"), "cred-p1-1", "utf8");
    const store = new HandoffStateStore(path.join(dir, "plugin-data"));
    const { logger } = makeLogger();
    const agentId = "agent-route-null-1";
    const clientTrackers: Array<{ closed: boolean }> = [];
    const fetchCalls: string[] = [];
    const switchCalls: Array<{ agentId: string; params: InPlaceSwitchAgentProviderParams }> = [];
    let fetchResult: AgentSnapshotLike | null = makeSnapshot(agentId, {
      provider: "antigravity",
      model: "gemini-4-neon",
      currentModeId: "default",
      thinkingOptionId: "xhigh",
      effectiveThinkingOptionId: "xhigh",
      lastUsage: { contextWindowUsedTokens: 50_000, contextWindowMaxTokens: 1_000_000 },
    });

    const router = new ModelRouter({
      store,
      logger,
      env: { [AUTO_ROUTE_ENV_VAR]: "1" },
      thresholdEnvFile: null,
      paseoHome,
      getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true }),
      getCachedSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true }),
      now: () => new Date("2026-12-21T13:30:00.000Z"),
      createSwitchClient: (): LocalSwitchClientLike => {
        const tracker = { closed: false };
        clientTrackers.push(tracker);
        return {
          connect: async () => undefined,
          fetchAgent: async (id) => {
            fetchCalls.push(id);
            return fetchResult ? { agent: fetchResult } : null;
          },
          listAgentQueue: async () => ({ held: false, items: [] }),
          queued: async () => false,
          switchAgentProvider: async (id, params) => {
            switchCalls.push({ agentId: id, params });
            return { agent: { id, provider: params.provider, model: params.model }, deliveryStatus: "queued" };
          },
          close: async () => {
            tracker.closed = true;
          },
        };
      },
    });

    const paseo = {
      agents: {
        ref: () => ({
          archivedAt: null,
          activeTurn: null,
          lastUsage: null,
          current: () => null,
          refresh: async () => null,
          timeline: makeTimeline([]),
          send: async () => undefined,
          commands: async () => ({ commands: [] }),
        }),
      },
      providers: {
        listAvailable: async () => ({
          providers: [
            { provider: "antigravity", available: true },
            { provider: "codex", available: true },
          ],
        }),
      },
    } as unknown as PaseoServerLike;

    const okRes = (await router.tool.execute(
      { route: "heavy", handoff: "需要深度架构排查" },
      {
        agent: {
          id: agentId,
          provider: "antigravity",
          title: "主控会话",
          labels: { "paseo.session-role": "main" },
        },
        paseo,
        signal: new AbortController().signal,
      } as unknown as AgentToolContext,
    )) as { isError?: boolean; structuredContent?: { ok?: boolean; action?: string; code?: string; provider?: string } };

    assert.equal(okRes.isError, undefined);
    assert.equal(okRes.structuredContent?.action, "queued");
    assert.equal(okRes.structuredContent?.provider, "codex");
    assert.deepEqual(fetchCalls, [agentId]);
    assert.equal(switchCalls.length, 1);
    assert.equal(switchCalls[0].params.provider, "codex");
    assert.ok(clientTrackers.length > 0 && clientTrackers.every((c) => c.closed));

    // 当本地兜底也返回 null 时保持 fail-closed 返回 snapshot_unavailable 并关闭客户端
    fetchResult = null;
    const missRes = (await router.tool.execute(
      { route: "heavy", handoff: "无快照应拒绝" },
      {
        agent: {
          id: "agent-route-null-miss",
          provider: "antigravity",
          title: "主控会话",
          labels: { "paseo.session-role": "main" },
        },
        paseo,
        signal: new AbortController().signal,
      } as unknown as AgentToolContext,
    )) as { isError?: boolean; structuredContent?: { ok?: boolean; code?: string } };
    router.dispose();

    assert.equal(missRes.isError, true);
    assert.equal(missRes.structuredContent?.code, "snapshot_unavailable");
    assert.ok(clientTrackers.every((c) => c.closed));
  });

  it("P1-1: recovers null session.refresh() via local fetchSwitchAgent on completed-turn daily return and closes client", async () => {
    const dir = await makeTempDir("ch-p1-1-daily-");
    const paseoHome = path.join(dir, "paseo-home");
    await fs.mkdir(paseoHome, { recursive: true });
    await fs.writeFile(path.join(paseoHome, "local-credential"), "cred-daily", "utf8");
    const store = new HandoffStateStore(path.join(dir, "plugin-data"));
    const { logger } = makeLogger();
    const agentId = "agent-daily-null-1";
    const clientTrackers: Array<{ closed: boolean }> = [];
    const fetchCalls: string[] = [];
    const switchCalls: Array<{ agentId: string; params: InPlaceSwitchAgentProviderParams }> = [];
    const codexSnap = makeSnapshot(agentId, {
      provider: "codex",
      model: "gpt-6.3-astra",
      currentModeId: "full-access",
      thinkingOptionId: "high",
      effectiveThinkingOptionId: "high",
      lastUsage: { contextWindowUsedTokens: 50_000, contextWindowMaxTokens: 1_000_000 },
    });

    const router = new ModelRouter({
      store,
      logger,
      env: { [AUTO_ROUTE_ENV_VAR]: "1" },
      thresholdEnvFile: null,
      paseoHome,
      getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true }),
      getCachedSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true }),
      now: () => new Date("2026-12-21T13:30:00.000Z"),
      createSwitchClient: (): LocalSwitchClientLike => {
        const tracker = { closed: false };
        clientTrackers.push(tracker);
        return {
          connect: async () => undefined,
          fetchAgent: async (id) => {
            fetchCalls.push(id);
            return id === agentId ? { agent: codexSnap } : null;
          },
          listAgentQueue: async () => ({ held: false, items: [] }),
          queued: async () => false,
          switchAgentProvider: async (id, params) => {
            switchCalls.push({ agentId: id, params });
            return { agent: { id, provider: params.provider, model: params.model }, deliveryStatus: "queued" };
          },
          close: async () => {
            tracker.closed = true;
          },
        };
      },
    });

    const paseo = {
      agents: {
        ref: () => ({
          archivedAt: null,
          activeTurn: null,
          lastUsage: null,
          current: () => null,
          refresh: async () => null,
          timeline: makeTimeline([
            { turnId: "t-daily", seq: 1, role: "user", text: "帮我整理今天的待办清单" },
            { turnId: "t-daily", seq: 2, role: "assistant", text: "切回 Gemini 4 Neon，接续新的日常任务。" },
          ]),
          send: async () => undefined,
          commands: async () => ({ commands: [] }),
        }),
      },
      providers: {
        listAvailable: async () => ({
          providers: [
            { provider: "antigravity", available: true },
            { provider: "codex", available: true },
          ],
        }),
      },
    } as unknown as PaseoServerLike;

    router.handleOpenBefore(
      {
        agentId,
        workspaceId: null,
        provider: "codex",
        cwd: "/tmp/projectless-work",
        reason: "create",
        purpose: "interactive",
        title: "主控会话",
        background: false,
        labels: { "paseo.session-role": "main" },
        metadata: {},
        tools: [],
        env: {},
        mcpServers: {},
        capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
      } as OpenBeforeRequestWithCapabilities,
      paseo,
    );

    await router.handleTurnAfter(makeTurnEvent(agentId, "t-daily", { provider: "codex" }), paseo);
    router.dispose();

    assert.ok(fetchCalls.includes(agentId));
    assert.equal(switchCalls.length, 1);
    assert.equal(switchCalls[0].params.provider, "antigravity");
    assert.equal(switchCalls[0].params.model, "gemini-4-neon");
    assert.ok(clientTrackers.length > 0 && clientTrackers.every((c) => c.closed));
  });

  it("P1-1: recovers null session.refresh() via local fetchSwitchAgent on Astra failure fallback and closes client", async () => {
    const dir = await makeTempDir("ch-p1-1-fallback-");
    const paseoHome = path.join(dir, "paseo-home");
    await fs.mkdir(paseoHome, { recursive: true });
    await fs.writeFile(path.join(paseoHome, "local-credential"), "cred-fb", "utf8");
    const store = new HandoffStateStore(path.join(dir, "plugin-data"));
    const { logger } = makeLogger();
    const agentId = "agent-astra-fb-null-1";
    const clientTrackers: Array<{ closed: boolean }> = [];
    const fetchCalls: string[] = [];
    const switchCalls: Array<{ agentId: string; params: InPlaceSwitchAgentProviderParams }> = [];
    const codexSnap = makeSnapshot(agentId, {
      provider: "codex",
      model: "gpt-6.3-astra",
      currentModeId: "full-access",
      thinkingOptionId: "high",
      effectiveThinkingOptionId: "high",
      lastUsage: { contextWindowUsedTokens: 50_000, contextWindowMaxTokens: 1_000_000 },
    });

    const router = new ModelRouter({
      store,
      logger,
      env: { [AUTO_ROUTE_ENV_VAR]: "1", [AUTO_ROUTE_ASTRA_FALLBACK_ENV_VAR]: "1" },
      thresholdEnvFile: null,
      paseoHome,
      getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true }),
      getCachedSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true }),
      now: () => new Date("2026-12-21T13:30:00.000Z"),
      createSwitchClient: (): LocalSwitchClientLike => {
        const tracker = { closed: false };
        clientTrackers.push(tracker);
        return {
          connect: async () => undefined,
          fetchAgent: async (id) => {
            fetchCalls.push(id);
            return id === agentId ? { agent: codexSnap } : null;
          },
          listAgentQueue: async () => ({ held: false, items: [] }),
          queued: async () => false,
          switchAgentProvider: async (id, params) => {
            switchCalls.push({ agentId: id, params });
            return { agent: { id, provider: params.provider, model: params.model }, deliveryStatus: "queued" };
          },
          close: async () => {
            tracker.closed = true;
          },
        };
      },
    });

    const paseo = {
      agents: {
        ref: () => ({
          archivedAt: null,
          activeTurn: null,
          lastUsage: null,
          current: () => null,
          refresh: async () => null,
          timeline: makeTimeline([{ turnId: "t-fail", seq: 1, role: "user", text: "继续排查" }]),
          send: async () => undefined,
          commands: async () => ({ commands: [] }),
        }),
      },
      providers: {
        listAvailable: async () => ({
          providers: [
            { provider: "antigravity", available: true },
            { provider: "codex", available: true },
          ],
        }),
      },
    } as unknown as PaseoServerLike;

    await router.handleTurnAfter(
      {
        ...makeTurnEvent(agentId, "t-fail", { provider: "codex" }),
        outcome: { kind: "failed", error: { code: "rate_limit_exceeded", message: "rate limit exceeded" } },
      },
      paseo,
    );
    router.dispose();

    assert.ok(fetchCalls.includes(agentId));
    assert.equal(switchCalls.length, 1);
    assert.equal(switchCalls[0].params.provider, "antigravity");
    assert.equal(switchCalls[0].params.model, "gemini-4-neon");
    assert.ok(clientTrackers.length > 0 && clientTrackers.every((c) => c.closed));
  });

  it("P1-2: cold-start restorePendingArchives recovers null refresh() via fetchSwitchAgent and only cleans up when fallback also returns null", async () => {
    const dir = await makeTempDir("ch-p1-2-cold-");
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const { logger } = makeLogger();
    const oldId = "old-cold-null-1";
    const succId = "succ-cold-null-1";
    const sentToSucc: Array<{ text: string; opts: unknown }> = [];
    const archivedIds: string[] = [];

    await store.updateAgentState(oldId, (prev) => ({
      ...prev,
      handoffDone: true,
      handoffTargetAgentId: succId,
      lastProvider: "antigravity",
      pendingInitialPrompt: {
        successorId: succId,
        turnId: "t-old-1",
        messageId: "msg-cold-1",
        prompt: "冷启动恢复的首条交接 Prompt",
        role: "main",
        parentId: null,
        rolePrefix: null,
        resolvedProviderModel: "antigravity/gemini-4-neon",
        usedTokens: 310_000,
        handoffFilePath: "/tmp/h.md",
        effectiveDelayMinutes: -1,
        sourceProvider: "antigravity",
        createdAt: "2026-12-21T13:00:00.000Z",
      },
    }));

    const paseo = {
      agents: {
        ref: (id: string) => ({
          archivedAt: null,
          activeTurn: null,
          lastUsage: null,
          current: () => null,
          refresh: async () => null,
          timeline: makeTimeline(id === oldId ? [{ turnId: "t-old-1", seq: 1, role: "user", text: "hi" }] : []),
          send: async (text: string, opts: unknown) => {
            if (id === succId) sentToSucc.push({ text, opts });
          },
          archive: async () => {
            archivedIds.push(id);
          },
          commands: async () => ({ commands: [] }),
        }),
      },
    } as unknown as PaseoServerLike;

    const snapshots = new Map<string, AgentSnapshotLike>([
      [oldId, makeSnapshot(oldId)],
      [succId, makeSnapshot(succId)],
    ]);
    const deps: HandoffEngineDeps = {
      store,
      scheduler,
      logger,
      now: () => new Date("2026-12-21T13:30:00.000Z"),
      env: {},
      thresholdEnvFile: null,
      getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true }),
      fetchSwitchAgent: async (id) => snapshots.get(id) ?? null,
    };

    await restorePendingArchives(deps, paseo);
    assert.equal(sentToSucc.length, 1, "should deliver pending prompt when fallback recovers old & successor");
    assert.equal(archivedIds.length, 0, "should not abort/archive healthy projectless successor");
    assert.equal((await store.getAgentState(oldId)).pendingInitialPrompt, undefined);

    // 当 successor 在 refresh 与本地兜底 fetchSwitchAgent 均返回 null 时，才按 treatNullAsGone 清理
    const oldId2 = "old-cold-null-2";
    const succId2 = "succ-cold-gone-2";
    await store.updateAgentState(oldId2, (prev) => ({
      ...prev,
      handoffDone: true,
      handoffTargetAgentId: succId2,
      lastProvider: "antigravity",
      pendingInitialPrompt: {
        successorId: succId2,
        turnId: "t-old-2",
        messageId: "msg-cold-2",
        prompt: "不应投递",
        role: "main",
        parentId: null,
        rolePrefix: null,
        resolvedProviderModel: "antigravity/gemini-4-neon",
        usedTokens: 310_000,
        handoffFilePath: "/tmp/h2.md",
        effectiveDelayMinutes: -1,
        sourceProvider: "antigravity",
        createdAt: "2026-12-21T13:00:00.000Z",
      },
    }));
    snapshots.set(oldId2, makeSnapshot(oldId2));
    await restorePendingArchives(deps, paseo);
    scheduler.dispose();

    assert.equal(sentToSucc.length, 1, "must not send to missing successor");
    assert.equal((await store.getAgentState(oldId2)).pendingInitialPrompt, undefined, "should clean up when fallback confirms successor is gone");
  });

  it("P1-2: maybeTriggerCompactFallback recovers null refresh() via fetchSwitchAgent before sending /compact", async () => {
    const dir = await makeTempDir("ch-p1-2-compact-");
    const store = new HandoffStateStore(dir);
    const scheduler = new ArchiveScheduler();
    const { logger } = makeLogger();
    const agentId = "main-compact-null-1";
    const sentMessages: string[] = [];

    // 标记已完成过 handoff 以跳过新建后继，直接进入 /compact 兜底路径（使用无 handoffPeer 的 provider=claude）
    await store.updateAgentState(agentId, (prev) => ({ ...prev, handoffDone: true }));

    let fallbackSnap: AgentSnapshotLike | null = makeSnapshot(agentId, {
      provider: "claude",
      model: "claude-sonnet-4",
      lastUsage: { contextWindowUsedTokens: 360_000, contextWindowMaxTokens: 1_000_000 },
    });

    const paseo = {
      agents: {
        ref: () => ({
          archivedAt: null,
          activeTurn: null,
          lastUsage: null,
          current: () => null,
          refresh: async () => null,
          timeline: makeTimeline([
            { turnId: "t-c1", seq: 1, role: "user", text: "hi" },
            { turnId: "t-c1", seq: 2, role: "assistant", text: "ok" },
          ]),
          send: async (text: string) => {
            sentMessages.push(text);
          },
          commands: async () => ({ commands: [{ name: "compact", kind: "command" }] }),
        }),
      },
    } as unknown as PaseoServerLike;

    const deps: HandoffEngineDeps = {
      store,
      scheduler,
      logger,
      now: () => new Date("2026-12-21T13:30:00.000Z"),
      env: {},
      thresholdEnvFile: null,
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        enabled: true,
        mainHandoffTokens: 300_000,
        mainCompactTokens: 350_000,
        mainHandoffStrategy: "new-session",
        archiveOldMainOnHandoff: false,
      }),
      fetchSwitchAgent: async (id) => (id === agentId ? fallbackSnap : null),
    };

    await handleAgentTurnAfter(deps, makeTurnEvent(agentId, "t-c1", { provider: "claude" }), paseo);
    assert.deepEqual(sentMessages, ["/compact"]);

    // 兜底同样返回 null 时安全跳过不发送 /compact
    fallbackSnap = null;
    await handleAgentTurnAfter(deps, makeTurnEvent(agentId, "t-c2", { provider: "claude" }), paseo);
    scheduler.dispose();

    assert.deepEqual(sentMessages, ["/compact"]);
  });

  it("P1-3: rejects symlinked guard-status directory and target file on write/clear without escaping baseDir", async () => {
    const root = await makeTempDir("ch-guard-symlink-");
    const baseDir = path.join(root, "data");
    const outsideDir = path.join(root, "outside");
    await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(outsideDir, { recursive: true, mode: 0o700 });
    const existingOutside = path.join(outsideDir, "keep-me.json");
    await fs.writeFile(
      existingOutside,
      JSON.stringify({
        version: 1,
        agentId: "keep-me",
        status: "ignored_helper",
        reason: "outside",
        updatedAt: "2026-12-21T13:00:00.000Z",
        expiresAtMs: Date.now() + 60_000,
      }),
      "utf8",
    );
    await fs.symlink(outsideDir, path.join(baseDir, "guard-status"));

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    try {
      const store = new HandoffStateStore(baseDir);
      const wrote = await store.writeGuardStatus({
        agentId: "agent-sym-1",
        status: "ignored_helper",
        reason: "should be rejected",
        expiresAtMs: Date.now() + 60_000,
      });
      assert.equal(wrote, false);
      await assert.rejects(() => fs.stat(path.join(outsideDir, "agent-sym-1.json")));
      assert.equal(await store.clearGuardStatus("keep-me"), false);
      assert.ok((await fs.stat(existingOutside)).isFile());
      assert.equal(await store.readGuardStatus("keep-me"), null);
      assert.ok(warnings.some((w) => w.includes("软链")), "should log warning on symlink rejection");

      // 真实目录内目标文件本身为软链时同样拒绝写入和删除
      const realBase = path.join(root, "real-data");
      const realGuardDir = path.join(realBase, "guard-status");
      await fs.mkdir(realGuardDir, { recursive: true, mode: 0o700 });
      const outsideTargetFile = path.join(outsideDir, "target-file.json");
      await fs.writeFile(outsideTargetFile, "ORIGINAL", "utf8");
      await fs.symlink(outsideTargetFile, path.join(realGuardDir, "agent-file-sym.json"));

      const realStore = new HandoffStateStore(realBase);
      const wroteFileSym = await realStore.writeGuardStatus({
        agentId: "agent-file-sym",
        status: "ignored_helper",
        reason: "should be rejected",
        expiresAtMs: Date.now() + 60_000,
      });
      assert.equal(wroteFileSym, false);
      assert.equal(await fs.readFile(outsideTargetFile, "utf8"), "ORIGINAL");
      assert.equal(await realStore.clearGuardStatus("agent-file-sym"), false);
      assert.equal(await fs.readFile(outsideTargetFile, "utf8"), "ORIGINAL");
    } finally {
      console.warn = origWarn;
    }
  });
});
