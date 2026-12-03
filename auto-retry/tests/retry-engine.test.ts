import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { AgentTimelineItem, JsonValue } from "@getpaseo/protocol/agent-types";
import { DEFAULT_SETTINGS, type AutoRetrySettings } from "../shared/settings";
import { AutoRetryStateStore } from "../server/state-store";
import {
  RetryEngine,
  type AgentSnapshotLike,
  type PaseoServerLike,
  type TurnAfterEvent,
} from "../server/retry-engine";
import contributeServer from "../index.server";

const tempDirs: string[] = [];

async function makeTempStore(): Promise<AutoRetryStateStore> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "auto-retry-test-"));
  tempDirs.push(dir);
  return new AutoRetryStateStore(dir);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

interface MockAgent {
  snapshot: AgentSnapshotLike;
  timeline: Array<{ turnId?: string; item: AgentTimelineItem }>;
  sent: Array<{ text: string; options?: Record<string, unknown> }>;
  cards: Array<{ id: string; kind: string; version: number; data: JsonValue }>;
}

function makeFakeTimers() {
  let nowMs = Date.UTC(2026, 11, 3, 0, 0, 0);
  let nextId = 1;
  const tasks = new Map<number, { dueAt: number; fn: () => void }>();

  return {
    now: () => new Date(nowMs),
    setTimeoutFn: (fn: () => void, ms: number) => {
      const id = nextId++;
      tasks.set(id, { dueAt: nowMs + Math.max(0, ms), fn });
      return id;
    },
    clearTimeoutFn: (handle: unknown) => {
      if (typeof handle === "number") tasks.delete(handle);
    },
    activeCount: () => tasks.size,
    async advanceBy(ms: number) {
      const target = nowMs + ms;
      while (true) {
        let nextEntry: [number, { dueAt: number; fn: () => void }] | null = null;
        for (const entry of tasks.entries()) {
          if (entry[1].dueAt <= target && (!nextEntry || entry[1].dueAt < nextEntry[1].dueAt)) {
            nextEntry = entry;
          }
        }
        if (!nextEntry) break;
        const [id, task] = nextEntry;
        tasks.delete(id);
        nowMs = Math.max(nowMs, task.dueAt);
        task.fn();
        await flushMicrotasks();
      }
      nowMs = target;
      await flushMicrotasks();
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 15; i += 1) {
    await Promise.resolve();
  }
}

function createMockPaseo(options?: {
  agents?: Record<string, MockAgent>;
  onSend?: (agentId: string, text: string, opts?: Record<string, unknown>) => Promise<void> | void;
  onRefresh?: (agentId: string, count: number) => void;
}) {
  const agents = options?.agents ?? {};
  const refreshCounts = new Map<string, number>();

  const api: PaseoServerLike = {
    agents: {
      ref(id: string) {
        const entry = agents[id];
        return {
          get archivedAt() {
            return entry?.snapshot.archivedAt ?? null;
          },
          get activeTurn() {
            return entry?.snapshot.activeTurn ?? null;
          },
          get pendingPermissions() {
            return entry?.snapshot.pendingPermissions ?? null;
          },
          current() {
            return entry?.snapshot ?? null;
          },
          async refresh() {
            if (!entry) return null;
            const c = (refreshCounts.get(id) ?? 0) + 1;
            refreshCounts.set(id, c);
            options?.onRefresh?.(id, c);
            return { agent: entry.snapshot };
          },
          timeline: {
            async refetch() {
              const rows = entry?.timeline ?? [];
              return { epoch: "e1", entries: rows };
            },
            async append(item) {
              entry?.cards.push({ id: item.id, kind: item.kind, version: item.version, data: item.data });
              return { seq: entry?.cards.length ?? 1, epoch: "e1" };
            },
          },
          async send(text, sendOpts) {
            if (!entry) throw new Error("AGENT_NOT_FOUND");
            await options?.onSend?.(id, text, sendOpts as Record<string, unknown> | undefined);
            entry.sent.push({ text, options: sendOpts as Record<string, unknown> | undefined });
          },
        };
      },
    },
  };

  return { api, agents };
}

function makeAgent(id: string, overrides?: Partial<AgentSnapshotLike>): MockAgent {
  return {
    snapshot: {
      id,
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: "/tmp/repo",
      workspaceId: "wks-1",
      title: "Test Agent",
      archivedAt: null,
      activeTurn: null,
      pendingPermissions: null,
      background: false,
      internal: false,
      parentAgentId: null,
      labels: {},
      ...overrides,
    },
    timeline: [],
    sent: [],
    cards: [],
  };
}

describe("RetryEngine state machine & scheduling", () => {
  it("AC-01: retries disguised agy completion with toolAwareRetryPrompt when tool_call present", async () => {
    const store = await makeTempStore();
    const timers = makeFakeTimers();
    const mock = createMockPaseo({
      agents: {
        "main-1": {
          ...makeAgent("main-1"),
          timeline: [
            {
              turnId: "t1",
              item: {
                type: "tool_call",
                callId: "c1",
                name: "edit",
                status: "completed",
                error: null,
                detail: { type: "edit", filePath: "a.ts" },
              },
            },
            {
              turnId: "t1",
              item: {
                type: "assistant_message",
                text: "已修改文件。\n⚠ There was a network issue connecting to the server, please try again.\n",
              },
            },
          ],
        },
      },
    });

    const engine = new RetryEngine({
      store,
      getSettings: () => ({ ...DEFAULT_SETTINGS, maxOfflineWaitSec: 5 }),
      probeFn: async () => true,
      jitterFn: () => 0,
      now: timers.now,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    await engine.handleTurnAfter(
      {
        agent: {
          id: "main-1",
          workspaceId: "wks-1",
          parentAgentId: null,
          provider: "antigravity",
          cwd: "/tmp/repo",
          title: "Main",
          background: false,
          metadata: {},
        },
        turnId: "t1",
        outcome: { kind: "completed" },
      },
      mock.api,
    );

    assert.equal(mock.agents["main-1"]!.sent.length, 0);
    await timers.advanceBy(2000);
    assert.equal(mock.agents["main-1"]!.sent.length, 1);
    assert.equal(mock.agents["main-1"]!.sent[0]!.text, DEFAULT_SETTINGS.toolAwareRetryPrompt);
    assert.ok(mock.agents["main-1"]!.cards.length >= 1);
  });

  it("AC-03: enforces dual budget on pure unknown and mixed known+unknown error chains", async () => {
    const store = await makeTempStore();
    const timers = makeFakeTimers();
    const settings: AutoRetrySettings = {
      ...DEFAULT_SETTINGS,
      maxRetries: 5,
      autoDetectMaxRetries: 3,
      maxOfflineWaitSec: 0,
      backoffMs: [1000, 1000, 1000, 1000, 1000],
    };

    const mock = createMockPaseo({
      agents: {
        "mix-1": makeAgent("mix-1"),
      },
    });

    const engine = new RetryEngine({
      store,
      getSettings: () => settings,
      probeFn: async () => true,
      jitterFn: () => 0,
      now: timers.now,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    const sendTurn = async (turnId: string, outcome: TurnAfterEvent["outcome"], text?: string) => {
      if (text) {
        mock.agents["mix-1"]!.timeline = [{ turnId, item: { type: "assistant_message", text } }];
      } else {
        mock.agents["mix-1"]!.timeline = [];
      }
      await engine.handleTurnAfter(
        {
          agent: {
            id: "mix-1",
            workspaceId: "wks-1",
            parentAgentId: null,
            provider: "codex",
            cwd: "/tmp/repo",
            title: "Mix",
            background: false,
            metadata: {},
          },
          turnId,
          outcome,
        },
        mock.api,
      );
      await timers.advanceBy(1000);
    };

    // 1. 已知 agy (sent=1, ad=0)
    await sendTurn("t1", { kind: "completed" }, "\n⚠ There was a network issue connecting to the server, please try again.\n");
    assert.equal(mock.agents["mix-1"]!.sent.length, 1);
    // 2. 未知 A (sent=2, ad=1)
    await sendTurn("t2", { kind: "failed", error: { message: "HTTP/2 GOAWAY: ENHANCE_YOUR_CALM" } });
    assert.equal(mock.agents["mix-1"]!.sent.length, 2);
    // 3. 未知 B (sent=3, ad=2)
    await sendTurn("t3", { kind: "failed", error: { message: "upstream TLS handshake timed out" } });
    assert.equal(mock.agents["mix-1"]!.sent.length, 3);
    // 4. 未知 A (sent=4, ad=3)
    await sendTurn("t4", { kind: "failed", error: { message: "HTTP/2 GOAWAY: ENHANCE_YOUR_CALM" } });
    assert.equal(mock.agents["mix-1"]!.sent.length, 4);
    // 5a. 再遇未知 C -> ad=3 被拦截进 Exhausted（无第5次）
    await sendTurn("t5a", { kind: "failed", error: { message: "gRPC UNAVAILABLE" } });
    assert.equal(mock.agents["mix-1"]!.sent.length, 4);
    assert.equal((await store.getChain("mix-1"))?.status, "Exhausted");

    // 验证 5b：重置后重新走到 sent=4, ad=3，第 5 次改用已知 agy 断网可发第 5 次，第 6 次已知断网进 Exhausted
    await store.clearChain("mix-1");
    mock.agents["mix-1"]!.sent.length = 0;
    await sendTurn("k1", { kind: "completed" }, "\n⚠ There was a network issue connecting to the server, please try again.\n");
    await sendTurn("k2", { kind: "failed", error: { message: "HTTP/2 GOAWAY: ENHANCE_YOUR_CALM" } });
    await sendTurn("k3", { kind: "failed", error: { message: "upstream TLS handshake timed out" } });
    await sendTurn("k4", { kind: "failed", error: { message: "HTTP/2 GOAWAY: ENHANCE_YOUR_CALM" } });
    await sendTurn("k5", { kind: "completed" }, "\n⚠ There was a network issue connecting to the server, please try again.\n");
    assert.equal(mock.agents["mix-1"]!.sent.length, 5);
    await sendTurn("k6", { kind: "completed" }, "\n⚠ There was a network issue connecting to the server, please try again.\n");
    assert.equal(mock.agents["mix-1"]!.sent.length, 5);
    assert.equal((await store.getChain("mix-1"))?.status, "Exhausted");
  });

  it("AC-06: offline probe wait, timeout, cancel during refresh, explicit reject, IPC lost receipt, crash pendingDispatch & reload interrupt", async () => {
    // A & B & D & H & I & E
    const store = await makeTempStore();
    const timers = makeFakeTimers();
    let online = false;
    const mock = createMockPaseo({
      agents: {
        "a1": makeAgent("a1"),
        "b1": makeAgent("b1"),
        "sub-reload": makeAgent("sub-reload", { parentAgentId: "parent-1" }),
        "parent-1": makeAgent("parent-1", { activeTurn: { id: "pt1" } }),
        "reject-1": makeAgent("reject-1"),
        "ipc-1": makeAgent("ipc-1"),
      },
      onSend: async (id, text, opts) => {
        if (id === "reject-1") {
          throw new Error("400 Host rejected message: invalid state");
        }
        if (id === "ipc-1") {
          // 模拟 Daemon 已入队但 IPC 回执超时丢失
          mock.agents["ipc-1"]!.timeline.push({
            turnId: "t-next",
            item: { type: "user_message", text, messageId: String(opts?.messageId ?? "") },
          });
          throw new Error("IPC request timed out");
        }
      },
    });

    const engine = new RetryEngine({
      store,
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        maxRetries: 5,
        maxOfflineWaitSec: 25,
        probeIntervalSec: 5,
        backoffMs: [2000, 5000, 15000, 30000, 60000],
      }),
      probeFn: async () => online,
      jitterFn: () => 0,
      now: timers.now,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    // A) a1 离线 15s 后恢复，不消耗预算
    await engine.handleTurnAfter(
      {
        agent: { id: "a1", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "A1", background: false, metadata: {} },
        turnId: "ta1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      mock.api,
    );
    await timers.advanceBy(15_000);
    assert.equal(mock.agents["a1"]!.sent.length, 0);
    online = true;
    await timers.advanceBy(5_000); // 探活成功 -> 进入 2000ms 退避
    await timers.advanceBy(2_000);
    assert.equal(mock.agents["a1"]!.sent.length, 1);
    assert.equal((await store.getChain("a1"))?.sentCount, 1);

    // B) b1 离线超 25s -> Exhausted
    online = false;
    await engine.handleTurnAfter(
      {
        agent: { id: "b1", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "B1", background: false, metadata: {} },
        turnId: "tb1",
        outcome: { kind: "failed", error: { message: "ETIMEDOUT" } },
      },
      mock.api,
    );
    await timers.advanceBy(30_000);
    assert.equal(mock.agents["b1"]!.sent.length, 0);
    assert.equal((await store.getChain("b1"))?.status, "Exhausted");

    // H) explicit reject -> Exhausted immediately; IPC lost -> verified in timeline -> sentCount=1, 0 resend
    online = true;
    await engine.handleTurnAfter(
      {
        agent: { id: "reject-1", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "R1", background: false, metadata: {} },
        turnId: "tr1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      mock.api,
    );
    await timers.advanceBy(2_000);
    assert.equal((await store.getChain("reject-1"))?.status, "Exhausted");

    await engine.handleTurnAfter(
      {
        agent: { id: "ipc-1", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "I1", background: false, metadata: {} },
        turnId: "ti1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      mock.api,
    );
    await timers.advanceBy(2_000);
    assert.equal(mock.agents["ipc-1"]!.sent.length, 0);
    assert.equal((await store.getChain("ipc-1"))?.sentCount, 1);
    assert.equal((await store.getChain("ipc-1"))?.status, "Retrying");

    // I) 写前落盘 pendingDispatch 跨重启核实防 4->5->6 越限
    await store.saveChain({
      agentId: "crash-5",
      chainId: "chain-crash-5",
      sentCount: 4,
      autoDetectSentCount: 0,
      lastHandledTurnId: "t4",
      pendingDispatch: {
        messageId: "auto-retry-send:chain-crash-5:5",
        attempt: 5,
        isAutoDetect: false,
        turnId: "t4",
        dispatchedAt: timers.now().toISOString(),
      },
      parentAgentId: null,
      parentNotifiedStart: false,
      parentNotifiedReloadInterrupt: false,
      parentNotifiedFinal: false,
      status: "BackingOff",
      updatedAt: timers.now().toISOString(),
    });
    mock.agents["crash-5"] = {
      ...makeAgent("crash-5"),
      timeline: [
        {
          turnId: "t5",
          item: { type: "user_message", text: "continue", messageId: "auto-retry-send:chain-crash-5:5" },
        },
      ],
    };
    await engine.restore(mock.api);
    assert.equal((await store.getChain("crash-5"))?.sentCount, 5);
    assert.equal((await store.getChain("crash-5"))?.pendingDispatch, null);
    // 第 5 次回合再失败，立进 Exhausted，0 第 6 次发送
    await engine.handleTurnAfter(
      {
        agent: { id: "crash-5", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "C5", background: false, metadata: {} },
        turnId: "t5",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      mock.api,
    );
    await timers.advanceBy(60_000);
    assert.equal(mock.agents["crash-5"]!.sent.length, 0);
    assert.equal((await store.getChain("crash-5"))?.status, "Exhausted");

    // E) 子 Agent 已发 4 次、处退避期发生两次插件重载 -> 仅补发 1 次重载中断 -> 新 turnId 用掉第 5 次 -> 完成补发完成通知
    await store.saveChain({
      agentId: "sub-reload",
      chainId: "chain-sub-reload",
      sentCount: 4,
      autoDetectSentCount: 0,
      lastHandledTurnId: "sr-4",
      pendingDispatch: null,
      parentAgentId: "parent-1",
      parentNotifiedStart: true,
      parentNotifiedReloadInterrupt: false,
      parentNotifiedFinal: false,
      status: "BackingOff",
      updatedAt: timers.now().toISOString(),
    });
    await engine.restore(mock.api);
    await engine.restore(mock.api); // 连续二次重载不重复发送
    const reloadMsgs = mock.agents["parent-1"]!.sent.filter((s) => s.text.includes("[Auto-Retry 重载中断]"));
    assert.equal(reloadMsgs.length, 1);

    mock.agents["sub-reload"]!.timeline = [
      { turnId: "sr-5-fail", item: { type: "assistant_message", text: "\n⚠ There was a network issue connecting to the server, please try again.\n" } },
    ];
    await engine.handleTurnAfter(
      {
        agent: { id: "sub-reload", workspaceId: "wks-1", parentAgentId: "parent-1", provider: "antigravity", cwd: "/tmp", title: "Sub", background: false, metadata: {} },
        turnId: "sr-5-fail",
        outcome: { kind: "completed" },
      },
      mock.api,
    );
    await timers.advanceBy(60_000);
    assert.equal(mock.agents["sub-reload"]!.sent.length, 1);

    mock.agents["sub-reload"]!.timeline = [{ turnId: "sr-6-ok", item: { type: "assistant_message", text: "任务已完成" } }];
    await engine.handleTurnAfter(
      {
        agent: { id: "sub-reload", workspaceId: "wks-1", parentAgentId: "parent-1", provider: "antigravity", cwd: "/tmp", title: "Sub", background: false, metadata: {} },
        turnId: "sr-6-ok",
        outcome: { kind: "completed" },
      },
      mock.api,
    );
    const completeMsgs = mock.agents["parent-1"]!.sent.filter((s) => s.text.includes("[Auto-Retry 完成通知]"));
    assert.equal(completeMsgs.length, 1);

    engine.dispose();
    assert.equal(timers.activeCount(), 0);
  });

  it("AC-06 D: cancels pending retry when agent.turn.before arrives during refresh() right before send()", async () => {
    const store = await makeTempStore();
    const timers = makeFakeTimers();
    let engineRef!: RetryEngine;
    const mock = createMockPaseo({
      agents: {
        "race-1": makeAgent("race-1"),
      },
      onRefresh: (id, count) => {
        if (id === "race-1" && count === 2) {
          // 模拟提交前 refresh() 返回瞬间人工发消息触发 agent.turn.before
          void engineRef.handleTurnBefore({
            agent: { id: "race-1", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "Race", background: false, metadata: {} },
            turnId: "human-turn",
          });
        }
      },
    });

    engineRef = new RetryEngine({
      store,
      getSettings: () => ({ ...DEFAULT_SETTINGS, maxOfflineWaitSec: 0, backoffMs: [1000] }),
      probeFn: async () => true,
      jitterFn: () => 0,
      now: timers.now,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    await engineRef.handleTurnAfter(
      {
        agent: { id: "race-1", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "Race", background: false, metadata: {} },
        turnId: "t1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      mock.api,
    );
    await timers.advanceBy(1000);
    assert.equal(mock.agents["race-1"]!.sent.length, 0);
  });

  it("AC-07 & AC-08: subagent start, pre-archive race, main role exemption, and all 8 terminal branches", async () => {
    const store = await makeTempStore();
    const timers = makeFakeTimers();
    let currentSettings: AutoRetrySettings = {
      ...DEFAULT_SETTINGS,
      maxOfflineWaitSec: 0,
      backoffMs: [1000, 1000],
      maxRetries: 2,
    };

    const mock = createMockPaseo({
      agents: {
        "parent-a": makeAgent("parent-a", { activeTurn: { id: "p1" } }),
        "sub-a": makeAgent("sub-a", { parentAgentId: "parent-a" }),
        "sub-archived": makeAgent("sub-archived", { parentAgentId: "parent-a", archivedAt: "2026-12-03T00:00:00Z" }),
        "lead-main": makeAgent("lead-main", { parentAgentId: "parent-a", labels: { "paseo.session-role": "main" } }),
        "sub-plain": makeAgent("sub-plain", { parentAgentId: "parent-a" }),
        "sub-susp": makeAgent("sub-susp", { parentAgentId: "parent-a" }),
      },
    });

    const engine = new RetryEngine({
      store,
      getSettings: () => currentSettings,
      probeFn: async () => true,
      jitterFn: () => 0,
      now: timers.now,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    // ① sub-a 连续两次重试，仅第 1 次通知 parent-a
    await engine.handleTurnAfter(
      {
        agent: { id: "sub-a", workspaceId: "wks-1", parentAgentId: "parent-a", provider: "codex", cwd: "/tmp", title: "SubA", background: false, metadata: {} },
        turnId: "s1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      mock.api,
    );
    assert.equal(mock.agents["parent-a"]!.sent.filter((s) => s.text.includes("[Auto-Retry 通知]")).length, 1);
    assert.equal(mock.agents["parent-a"]!.sent[0]!.options?.sourceAgentId, "sub-a");
    assert.equal(mock.agents["parent-a"]!.sent[0]!.options?.activeTurnBehavior, "queue");
    await timers.advanceBy(1000);

    await engine.handleTurnAfter(
      {
        agent: { id: "sub-a", workspaceId: "wks-1", parentAgentId: "parent-a", provider: "codex", cwd: "/tmp", title: "SubA", background: false, metadata: {} },
        turnId: "s2",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      mock.api,
    );
    assert.equal(mock.agents["parent-a"]!.sent.filter((s) => s.text.includes("[Auto-Retry 通知]")).length, 1);
    await timers.advanceBy(1000);

    // 正常完成 -> 完成通知
    mock.agents["sub-a"]!.timeline = [{ turnId: "s3", item: { type: "assistant_message", text: "搞定" } }];
    await engine.handleTurnAfter(
      {
        agent: { id: "sub-a", workspaceId: "wks-1", parentAgentId: "parent-a", provider: "codex", cwd: "/tmp", title: "SubA", background: false, metadata: {} },
        turnId: "s3",
        outcome: { kind: "completed" },
      },
      mock.api,
    );
    assert.equal(mock.agents["parent-a"]!.sent.filter((s) => s.text.includes("[Auto-Retry 完成通知]")).length, 1);

    // ② 父抢先归档 sub-archived -> 0 续跑 0 通知
    const beforeArchiveCount = mock.agents["parent-a"]!.sent.length;
    await engine.handleTurnAfter(
      {
        agent: { id: "sub-archived", workspaceId: "wks-1", parentAgentId: "parent-a", provider: "codex", cwd: "/tmp", title: "SubArch", background: false, metadata: {} },
        turnId: "sa1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      mock.api,
    );
    await timers.advanceBy(2000);
    assert.equal(mock.agents["sub-archived"]!.sent.length, 0);
    assert.equal(mock.agents["parent-a"]!.sent.length, beforeArchiveCount);

    // ③ [led] paseo.session-role=main -> 0 父通知（即使有 parentAgentId）
    await engine.handleTurnAfter(
      {
        agent: { id: "lead-main", workspaceId: "wks-1", parentAgentId: "parent-a", provider: "codex", cwd: "/tmp", title: "[led] Main", background: false, metadata: {} },
        turnId: "lm1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      mock.api,
    );
    await timers.advanceBy(1000);
    mock.agents["lead-main"]!.timeline = [{ turnId: "lm2", item: { type: "assistant_message", text: "完成" } }];
    await engine.handleTurnAfter(
      {
        agent: { id: "lead-main", workspaceId: "wks-1", parentAgentId: "parent-a", provider: "codex", cwd: "/tmp", title: "[led] Main", background: false, metadata: {} },
        turnId: "lm2",
        outcome: { kind: "completed" },
      },
      mock.api,
    );
    assert.equal(mock.agents["lead-main"]!.sent.length, 1);
    assert.equal(mock.agents["parent-a"]!.sent.length, beforeArchiveCount);

    // C) 未重试普通子 Agent 正常完成 -> 0 父通知
    mock.agents["sub-plain"]!.timeline = [{ turnId: "sp1", item: { type: "assistant_message", text: "普通完成" } }];
    await engine.handleTurnAfter(
      {
        agent: { id: "sub-plain", workspaceId: "wks-1", parentAgentId: "parent-a", provider: "codex", cwd: "/tmp", title: "SubPlain", background: false, metadata: {} },
        turnId: "sp1",
        outcome: { kind: "completed" },
      },
      mock.api,
    );
    assert.equal(mock.agents["parent-a"]!.sent.length, beforeArchiveCount);

    // H) 活跃链子 Agent 在关闭 autoDetectUnknownTransient=false 后收到新过载独立尾行 -> Exhausted + 重试耗尽通知（绝不发完成通知）
    await engine.handleTurnAfter(
      {
        agent: { id: "sub-susp", workspaceId: "wks-1", parentAgentId: "parent-a", provider: "antigravity", cwd: "/tmp", title: "SubSusp", background: false, metadata: {} },
        turnId: "ss1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      mock.api,
    );
    await timers.advanceBy(1000);
    currentSettings = { ...currentSettings, autoDetectUnknownTransient: false };
    mock.agents["sub-susp"]!.timeline = [
      { turnId: "ss2", item: { type: "assistant_message", text: "处理中\n⚠ Temporary server overload, please retry later.\n" } },
    ];
    await engine.handleTurnAfter(
      {
        agent: { id: "sub-susp", workspaceId: "wks-1", parentAgentId: "parent-a", provider: "antigravity", cwd: "/tmp", title: "SubSusp", background: false, metadata: {} },
        turnId: "ss2",
        outcome: { kind: "completed" },
      },
      mock.api,
    );
    const completeAfterSusp = mock.agents["parent-a"]!.sent.filter(
      (s) => s.options?.sourceAgentId === "sub-susp" && s.text.includes("[Auto-Retry 完成通知]"),
    );
    const exhaustedAfterSusp = mock.agents["parent-a"]!.sent.filter(
      (s) => s.options?.sourceAgentId === "sub-susp" && s.text.includes("[Auto-Retry 重试耗尽]"),
    );
    assert.equal(completeAfterSusp.length, 0);
    assert.equal(exhaustedAfterSusp.length, 1);
  });

  it("AC-09: hot-reload lowering maxRetries -> Exhausted + notify vs enabled=false -> Idle without notify + RPC endpoints", async () => {
    const store = await makeTempStore();
    const timers = makeFakeTimers();
    let settings: AutoRetrySettings = {
      ...DEFAULT_SETTINGS,
      maxRetries: 5,
      maxOfflineWaitSec: 0,
      backoffMs: [5000, 5000, 5000],
    };

    const mock = createMockPaseo({
      agents: {
        "parent-hot": makeAgent("parent-hot"),
        "sub-hot-a": makeAgent("sub-hot-a", { parentAgentId: "parent-hot" }),
        "sub-hot-b": makeAgent("sub-hot-b", { parentAgentId: "parent-hot" }),
      },
    });

    const engine = new RetryEngine({
      store,
      getSettings: () => settings,
      probeFn: async () => true,
      jitterFn: () => 0,
      now: timers.now,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    // 预置两条都已发过 2 次、正处于第 3 次退避等待中的子 Agent 链
    for (const id of ["sub-hot-a", "sub-hot-b"]) {
      await store.saveChain({
        agentId: id,
        chainId: `c-${id}`,
        sentCount: 2,
        autoDetectSentCount: 0,
        lastHandledTurnId: "t0",
        pendingDispatch: null,
        parentAgentId: "parent-hot",
        parentNotifiedStart: true,
        parentNotifiedReloadInterrupt: false,
        parentNotifiedFinal: false,
        status: "Retrying",
        updatedAt: timers.now().toISOString(),
      });
      await engine.handleTurnAfter(
        {
          agent: { id, workspaceId: "wks-1", parentAgentId: "parent-hot", provider: "codex", cwd: "/tmp", title: id, background: false, metadata: {} },
          turnId: "t3",
          outcome: { kind: "failed", error: { message: "ECONNRESET" } },
        },
        mock.api,
      );
    }

    // 分支 2a: maxRetries 降为 2 -> 立即取消定时转 Exhausted 并发 1 次 [Auto-Retry 重试耗尽]
    settings = { ...settings, maxRetries: 2 };
    await engine.onSettingsChanged(settings, mock.api);
    assert.equal((await store.getChain("sub-hot-a"))?.status, "Exhausted");
    assert.equal(
      mock.agents["parent-hot"]!.sent.filter(
        (s) => s.options?.sourceAgentId === "sub-hot-a" && s.text.includes("[Auto-Retry 重试耗尽]"),
      ).length,
      1,
    );

    // 重新测试分支 2b: enabled=false -> 立即取消定时转 Idle 且 0 耗尽通知
    await store.saveChain({
      agentId: "sub-hot-b",
      chainId: "c-sub-hot-b-2",
      sentCount: 2,
      autoDetectSentCount: 0,
      lastHandledTurnId: "tb0",
      pendingDispatch: null,
      parentAgentId: "parent-hot",
      parentNotifiedStart: true,
      parentNotifiedReloadInterrupt: false,
      parentNotifiedFinal: false,
      status: "Retrying",
      updatedAt: timers.now().toISOString(),
    });
    settings = { ...DEFAULT_SETTINGS, maxRetries: 5, maxOfflineWaitSec: 0, backoffMs: [5000] };
    await engine.onSettingsChanged(settings, mock.api);
    await engine.handleTurnAfter(
      {
        agent: { id: "sub-hot-b", workspaceId: "wks-1", parentAgentId: "parent-hot", provider: "codex", cwd: "/tmp", title: "B", background: false, metadata: {} },
        turnId: "tb1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      mock.api,
    );
    const beforeDisableCount = mock.agents["parent-hot"]!.sent.filter(
      (s) => s.options?.sourceAgentId === "sub-hot-b" && s.text.includes("[Auto-Retry 重试耗尽]"),
    ).length;
    settings = { ...settings, enabled: false };
    await engine.onSettingsChanged(settings, mock.api);
    assert.equal((await store.getChain("sub-hot-b"))?.status, "Idle");
    const afterDisableCount = mock.agents["parent-hot"]!.sent.filter(
      (s) => s.options?.sourceAgentId === "sub-hot-b" && s.text.includes("[Auto-Retry 重试耗尽]"),
    ).length;
    assert.equal(afterDisableCount, beforeDisableCount);

    // 测试 index.server.ts RPC 端点注册、脱敏种子注入与清空历史
    const handlers = new Map<string, (input: unknown, ctx: { paseo: PaseoServerLike }) => Promise<unknown>>();
    const fakeServer = {
      registerSettings: () => ({
        read: async () => ({ status: "ready" as const, revision: "r1", values: DEFAULT_SETTINGS }),
        subscribe: () => () => {},
      }),
      addHook: () => () => {},
      handle: (contract: { name: string }, fn: (input: unknown, ctx: { paseo: PaseoServerLike }) => Promise<unknown>) => {
        handlers.set(contract.name, fn);
      },
      registerProvider: () => {},
      registerUsageSource: () => {},
      registerWorktreeManager: () => () => {},
    };
    const cleanup = contributeServer(fakeServer as never, { store });
    const seedFn = handlers.get("seed-history");
    const getFn = handlers.get("get-history");
    const clearFn = handlers.get("clear-history");
    assert.ok(seedFn && getFn && clearFn);

    await seedFn(
      {
        agentId: "e2e-1",
        matchedBy: "auto-detect",
        outcomeKind: "failed",
        rawSummary: "HTTP/2 GOAWAY token=secret999 (node-1)",
      },
      { paseo: mock.api },
    );
    const hist = (await getFn({}, { paseo: mock.api })) as { entries: Array<{ sanitizedSummary: string }> };
    assert.equal(hist.entries.length, 1);
    assert.equal(hist.entries[0]!.sanitizedSummary.includes("secret999"), false);
    assert.ok(hist.entries[0]!.sanitizedSummary.includes("[REDACTED]"));

    await clearFn({}, { paseo: mock.api });
    const cleared = (await getFn({}, { paseo: mock.api })) as { entries: unknown[] };
    assert.equal(cleared.entries.length, 0);
    cleanup();
  });

  it("AC-02 fake timer: clamps Retry-After: 300 to exact 120_000ms before send()", async () => {
    const store = await makeTempStore();
    const timers = makeFakeTimers();
    const mock = createMockPaseo({ agents: { "rl-1": makeAgent("rl-1") } });

    const engine = new RetryEngine({
      store,
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        maxOfflineWaitSec: 0,
        backoffMs: [2000],
        maxRetryAfterSec: 120,
      }),
      probeFn: async () => true,
      jitterFn: () => 0,
      now: timers.now,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    await engine.handleTurnAfter(
      {
        agent: { id: "rl-1", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "RL1", background: false, metadata: {} },
        turnId: "t-429",
        outcome: { kind: "failed", error: { message: "429 Too Many Requests (Retry-After: 300)" } },
      },
      mock.api,
    );

    await timers.advanceBy(119_999);
    assert.equal(mock.agents["rl-1"]!.sent.length, 0);
    await timers.advanceBy(1);
    assert.equal(mock.agents["rl-1"]!.sent.length, 1);
    engine.dispose();
  });

  it("AC-05 guards: skips canceled, background, internal, archivedAt, enabled=false, enableMainSession=false, enableSubagent=false", async () => {
    const store = await makeTempStore();
    const timers = makeFakeTimers();
    let settings: AutoRetrySettings = { ...DEFAULT_SETTINGS, maxOfflineWaitSec: 0, backoffMs: [1000] };

    const mock = createMockPaseo({
      agents: {
        "g-cancel": makeAgent("g-cancel"),
        "g-bg": makeAgent("g-bg", { background: true }),
        "g-int": makeAgent("g-int", { internal: true }),
        "g-arch": makeAgent("g-arch", { archivedAt: "2026-12-03T00:00:00Z" }),
        "g-main": makeAgent("g-main"),
        "g-sub": makeAgent("g-sub", { parentAgentId: "g-main" }),
      },
    });

    const engine = new RetryEngine({
      store,
      getSettings: () => settings,
      probeFn: async () => true,
      jitterFn: () => 0,
      now: timers.now,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    const fire = (id: string, outcome: TurnAfterEvent["outcome"], extra?: { background?: boolean; internal?: boolean; parentAgentId?: string | null }) =>
      engine.handleTurnAfter(
        {
          agent: {
            id,
            workspaceId: "wks-1",
            parentAgentId: extra?.parentAgentId ?? null,
            provider: "codex",
            cwd: "/tmp",
            title: id,
            background: extra?.background ?? false,
            ...(extra?.internal ? { internal: true } : {}),
            metadata: {},
          },
          turnId: `t-${id}-${Math.random()}`,
          outcome,
        },
        mock.api,
      );

    await fire("g-cancel", { kind: "canceled", reason: "user stop" });
    await fire("g-bg", { kind: "failed", error: { message: "ECONNRESET" } }, { background: true });
    await fire("g-int", { kind: "failed", error: { message: "ECONNRESET" } }, { internal: true });
    await fire("g-arch", { kind: "failed", error: { message: "ECONNRESET" } });

    settings = { ...settings, enabled: false };
    await fire("g-main", { kind: "failed", error: { message: "ECONNRESET" } });

    settings = { ...settings, enabled: true, enableMainSession: false };
    await fire("g-main", { kind: "failed", error: { message: "ECONNRESET" } });

    settings = { ...settings, enableMainSession: true, enableSubagent: false };
    await fire("g-sub", { kind: "failed", error: { message: "ECONNRESET" } }, { parentAgentId: "g-main" });

    await timers.advanceBy(5000);
    for (const id of ["g-cancel", "g-bg", "g-int", "g-arch", "g-main", "g-sub"]) {
      assert.equal(mock.agents[id]!.sent.length, 0, `Expected 0 retries for guarded ${id}`);
    }
    engine.dispose();
  });

  it("AC-06 C/F/G: 5 consecutive failures -> Exhausted (no 6th), concurrent cancel A spares B, maxOfflineWaitSec=0 skips probe", async () => {
    const store = await makeTempStore();
    const timers = makeFakeTimers();
    let probeCalls = 0;

    const mock = createMockPaseo({
      agents: {
        "c-5": makeAgent("c-5"),
        "f-a": makeAgent("f-a"),
        "f-b": makeAgent("f-b"),
        "g-0": makeAgent("g-0"),
      },
    });

    const engine = new RetryEngine({
      store,
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        maxRetries: 5,
        maxOfflineWaitSec: 0,
        backoffMs: [1000, 1000, 1000, 1000, 1000],
      }),
      probeFn: async () => {
        probeCalls += 1;
        return true;
      },
      jitterFn: () => 0,
      now: timers.now,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    // C & G: 0 probe calls when maxOfflineWaitSec=0; 5 failures -> 5 sends -> 6th Exhausted
    for (let i = 1; i <= 6; i += 1) {
      await engine.handleTurnAfter(
        {
          agent: { id: "c-5", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "C5", background: false, metadata: {} },
          turnId: `c-${i}`,
          outcome: { kind: "failed", error: { message: "ECONNRESET" } },
        },
        mock.api,
      );
      await timers.advanceBy(1000);
    }
    assert.equal(probeCalls, 0);
    assert.equal(mock.agents["c-5"]!.sent.length, 5);
    assert.equal((await store.getChain("c-5"))?.status, "Exhausted");

    // F: concurrent A & B -> archive A mid-backoff, B still completes retry
    await Promise.all([
      engine.handleTurnAfter(
        {
          agent: { id: "f-a", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "FA", background: false, metadata: {} },
          turnId: "fa-1",
          outcome: { kind: "failed", error: { message: "ECONNRESET" } },
        },
        mock.api,
      ),
      engine.handleTurnAfter(
        {
          agent: { id: "f-b", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "FB", background: false, metadata: {} },
          turnId: "fb-1",
          outcome: { kind: "failed", error: { message: "ECONNRESET" } },
        },
        mock.api,
      ),
    ]);
    await engine.handleArchiveAfter("f-a");
    await timers.advanceBy(1000);
    assert.equal(mock.agents["f-a"]!.sent.length, 0);
    assert.equal(mock.agents["f-b"]!.sent.length, 1);
    engine.dispose();
  });

  it("AC-08 B/D/E/G: Exhausted parent alerts (ban/timeout/reject/budget), archived parent silent skip, human takeover clears notice, notifyParent=false silent", async () => {
    const store = await makeTempStore();
    const timers = makeFakeTimers();
    let settings: AutoRetrySettings = {
      ...DEFAULT_SETTINGS,
      maxOfflineWaitSec: 0,
      backoffMs: [1000],
      maxRetries: 1,
      notifyParentOnSubagentRetry: true,
    };

    const mock = createMockPaseo({
      agents: {
        "p-main": makeAgent("p-main"),
        "p-arch": makeAgent("p-arch"),
        "sub-ban": makeAgent("sub-ban", { parentAgentId: "p-main" }),
        "sub-rej": makeAgent("sub-rej", { parentAgentId: "p-main" }),
        "sub-p-arch": makeAgent("sub-p-arch", { parentAgentId: "p-arch" }),
        "sub-takeover": makeAgent("sub-takeover", { parentAgentId: "p-main" }),
        "sub-mute": makeAgent("sub-mute", { parentAgentId: "p-main" }),
      },
      onSend: async (id) => {
        if (id === "sub-rej") throw new Error("400 invalid state");
      },
    });

    const engine = new RetryEngine({
      store,
      getSettings: () => settings,
      probeFn: async () => true,
      jitterFn: () => 0,
      now: timers.now,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    // B1: long ban Retry-After: 7200 -> Exhausted + [Auto-Retry 重试耗尽]
    await engine.handleTurnAfter(
      {
        agent: { id: "sub-ban", workspaceId: "wks-1", parentAgentId: "p-main", provider: "codex", cwd: "/tmp", title: "SB", background: false, metadata: {} },
        turnId: "sb-1",
        outcome: { kind: "failed", error: { message: "429 Retry-After: 7200" } },
      },
      mock.api,
    );
    assert.equal(
      mock.agents["p-main"]!.sent.filter((s) => s.options?.sourceAgentId === "sub-ban" && s.text.includes("[Auto-Retry 重试耗尽]")).length,
      1,
    );

    // B2: explicit reject -> Exhausted + [Auto-Retry 重试耗尽]
    await engine.handleTurnAfter(
      {
        agent: { id: "sub-rej", workspaceId: "wks-1", parentAgentId: "p-main", provider: "codex", cwd: "/tmp", title: "SR", background: false, metadata: {} },
        turnId: "sr-1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      mock.api,
    );
    await timers.advanceBy(1000);
    assert.equal(
      mock.agents["p-main"]!.sent.filter((s) => s.options?.sourceAgentId === "sub-rej" && s.text.includes("[Auto-Retry 重试耗尽]")).length,
      1,
    );

    // D: parent archived mid-retry -> completion skips silently without throw
    await engine.handleTurnAfter(
      {
        agent: { id: "sub-p-arch", workspaceId: "wks-1", parentAgentId: "p-arch", provider: "codex", cwd: "/tmp", title: "SPA", background: false, metadata: {} },
        turnId: "spa-1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      mock.api,
    );
    await timers.advanceBy(1000);
    mock.agents["p-arch"]!.snapshot.archivedAt = "2026-12-03T01:00:00Z";
    const beforeArchParentMsgs = mock.agents["p-arch"]!.sent.length;
    mock.agents["sub-p-arch"]!.timeline = [{ turnId: "spa-2", item: { type: "assistant_message", text: "完成" } }];
    await engine.handleTurnAfter(
      {
        agent: { id: "sub-p-arch", workspaceId: "wks-1", parentAgentId: "p-arch", provider: "codex", cwd: "/tmp", title: "SPA", background: false, metadata: {} },
        turnId: "spa-2",
        outcome: { kind: "completed" },
      },
      mock.api,
    );
    assert.equal(mock.agents["p-arch"]!.sent.length, beforeArchParentMsgs);

    // E: human takeover during backoff clears chain -> subsequent completion sends 0 completion notice
    await engine.handleTurnAfter(
      {
        agent: { id: "sub-takeover", workspaceId: "wks-1", parentAgentId: "p-main", provider: "codex", cwd: "/tmp", title: "ST", background: false, metadata: {} },
        turnId: "st-1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      mock.api,
    );
    await engine.handleTurnBefore({
      agent: { id: "sub-takeover", workspaceId: "wks-1", parentAgentId: "p-main", provider: "codex", cwd: "/tmp", title: "ST", background: false, metadata: {} },
      turnId: "st-human",
    });
    mock.agents["sub-takeover"]!.timeline = [{ turnId: "st-human", item: { type: "assistant_message", text: "人工完成" } }];
    await engine.handleTurnAfter(
      {
        agent: { id: "sub-takeover", workspaceId: "wks-1", parentAgentId: "p-main", provider: "codex", cwd: "/tmp", title: "ST", background: false, metadata: {} },
        turnId: "st-human",
        outcome: { kind: "completed" },
      },
      mock.api,
    );
    assert.equal(
      mock.agents["p-main"]!.sent.filter((s) => s.options?.sourceAgentId === "sub-takeover" && s.text.includes("[Auto-Retry 完成通知]")).length,
      0,
    );

    // G: notifyParentOnSubagentRetry=false -> 0 start/complete/exhausted notices
    settings = { ...settings, notifyParentOnSubagentRetry: false };
    await engine.handleTurnAfter(
      {
        agent: { id: "sub-mute", workspaceId: "wks-1", parentAgentId: "p-main", provider: "codex", cwd: "/tmp", title: "SM", background: false, metadata: {} },
        turnId: "sm-1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      mock.api,
    );
    await timers.advanceBy(1000);
    await engine.handleTurnAfter(
      {
        agent: { id: "sub-mute", workspaceId: "wks-1", parentAgentId: "p-main", provider: "codex", cwd: "/tmp", title: "SM", background: false, metadata: {} },
        turnId: "sm-2",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      mock.api,
    );
    assert.equal(
      mock.agents["p-main"]!.sent.filter((s) => s.options?.sourceAgentId === "sub-mute").length,
      0,
    );
    engine.dispose();
  });

  it("P1-S1, P1-B1, P1-B4, P1-B5, P1-B6, P2-B7: CR regressions", async () => {
    const store = await makeTempStore();
    const timers = makeFakeTimers();

    // P1-S1: retry send uses sourceAgentId + activeTurnBehavior="queue" and does not interrupt human turn activated after refresh()
    let humanInterrupted = false;
    let pendingCleared = false;
    const s1Mock = createMockPaseo({
      agents: {
        "s1-agent": makeAgent("s1-agent", { pendingPermissions: [{ id: "perm-1" }] }),
      },
      onSend: (id, _text, opts) => {
        if (id === "s1-agent") {
          const behavior = opts?.activeTurnBehavior ?? "interrupt";
          if (!opts?.sourceAgentId || behavior === "interrupt") {
            humanInterrupted = true;
            pendingCleared = true;
          }
        }
      },
    });
    const s1OrigRef = s1Mock.api.agents.ref("s1-agent");
    let s1RefreshCount = 0;
    const s1HostApi: PaseoServerLike = {
      agents: {
        ref(id: string) {
          const base = s1Mock.api.agents.ref(id);
          if (id !== "s1-agent") return base;
          return {
            ...base,
            async refresh() {
              s1RefreshCount += 1;
              const res = await base.refresh();
              if (!res) return res;
              const snapshotCopy = { ...res.agent };
              if (s1RefreshCount >= 2) {
                // 人工回合在 dispatch 阶段 refresh() 返回后先被宿主激活
                s1Mock.agents["s1-agent"]!.snapshot.activeTurn = { id: "human-after-refresh" };
              }
              return { agent: snapshotCopy };
            },
          };
        },
      },
    };
    void s1OrigRef;
    const s1Engine = new RetryEngine({
      store,
      getSettings: () => ({ ...DEFAULT_SETTINGS, maxOfflineWaitSec: 0, backoffMs: [500] }),
      probeFn: async () => true,
      jitterFn: () => 0,
      now: timers.now,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });
    // 清空 pendingPermissions 使 handleTurnAfter 入队，然后由 refresh() 钩子模拟 refresh 后人工激活
    s1Mock.agents["s1-agent"]!.snapshot.pendingPermissions = null;
    await s1Engine.handleTurnAfter(
      {
        agent: { id: "s1-agent", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "S1", background: false, metadata: {} },
        turnId: "s1-t1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      s1HostApi,
    );
    await timers.advanceBy(500);
    assert.equal(s1Mock.agents["s1-agent"]!.sent.length, 1);
    assert.equal(s1Mock.agents["s1-agent"]!.sent[0]!.options?.sourceAgentId, "s1-agent");
    assert.equal(s1Mock.agents["s1-agent"]!.sent[0]!.options?.activeTurnBehavior, "queue");
    assert.equal(humanInterrupted, false);
    assert.equal(pendingCleared, false);
    // P2-B7: normal_completion 补写 Recovered 卡片
    s1Mock.agents["s1-agent"]!.snapshot.activeTurn = null;
    s1Mock.agents["s1-agent"]!.timeline = [{ turnId: "s1-t2", item: { type: "assistant_message", text: "done" } }];
    await s1Engine.handleTurnAfter(
      {
        agent: { id: "s1-agent", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "S1", background: false, metadata: {} },
        turnId: "s1-t2",
        outcome: { kind: "completed" },
      },
      s1Mock.api,
    );
    assert.equal(
      s1Mock.agents["s1-agent"]!.cards.some((c) => (c.data as { status?: string }).status === "Recovered"),
      true,
    );
    s1Engine.dispose();

    // P1-B1: saveChain(pendingDispatch) 落盘后、send 前交付 handleTurnBefore / onSettingsChanged(enabled=false) / 实时 pendingPermissions getter 均 0 send 并清理链
    const b1Store = await makeTempStore();
    const b1Mock = createMockPaseo({
      agents: {
        "b1-cancel": makeAgent("b1-cancel"),
        "b1-disable": makeAgent("b1-disable"),
        "b1-perm": makeAgent("b1-perm", { pendingPermissions: [] }),
      },
    });
    const b1HostApi: PaseoServerLike = {
      agents: {
        ref(id: string) {
          const base = b1Mock.api.agents.ref(id);
          if (id !== "b1-perm") return base;
          return {
            ...base,
            get pendingPermissions() {
              return b1Mock.agents["b1-perm"]!.snapshot.pendingPermissions ?? null;
            },
            async refresh() {
              // 模拟刷新快照仍保留空数组，但实时 getter 在 saveChain 后返回新待审权限
              return { agent: { ...b1Mock.agents["b1-perm"]!.snapshot, pendingPermissions: [] } };
            },
          };
        },
      },
    };
    let b1Engine!: RetryEngine;
    const origSaveChain = b1Store.saveChain.bind(b1Store);
    b1Store.saveChain = async (chain) => {
      const saved = await origSaveChain(chain);
      if (chain.pendingDispatch && chain.agentId === "b1-cancel") {
        void b1Engine.handleTurnBefore({
          agent: { id: "b1-cancel", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "B1C", background: false, metadata: {} },
          turnId: "human-race",
        });
      }
      if (chain.pendingDispatch && chain.agentId === "b1-disable") {
        void b1Engine.onSettingsChanged({ ...DEFAULT_SETTINGS, enabled: false }, b1Mock.api);
      }
      if (chain.pendingDispatch && chain.agentId === "b1-perm") {
        b1Mock.agents["b1-perm"]!.snapshot.pendingPermissions = [{ id: "perm-live-1" }];
      }
      return saved;
    };
    b1Engine = new RetryEngine({
      store: b1Store,
      getSettings: () => ({ ...DEFAULT_SETTINGS, maxOfflineWaitSec: 0, backoffMs: [500] }),
      probeFn: async () => true,
      jitterFn: () => 0,
      now: timers.now,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });
    await b1Engine.handleTurnAfter(
      {
        agent: { id: "b1-cancel", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "B1C", background: false, metadata: {} },
        turnId: "b1c-1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      b1Mock.api,
    );
    await b1Engine.handleTurnAfter(
      {
        agent: { id: "b1-perm", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "B1P", background: false, metadata: {} },
        turnId: "b1p-1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      b1HostApi,
    );
    await timers.advanceBy(500);
    await b1Engine.handleTurnAfter(
      {
        agent: { id: "b1-disable", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "B1D", background: false, metadata: {} },
        turnId: "b1d-1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      b1Mock.api,
    );
    await timers.advanceBy(500);
    assert.equal(b1Mock.agents["b1-cancel"]!.sent.length, 0);
    assert.equal(b1Mock.agents["b1-disable"]!.sent.length, 0);
    assert.equal(b1Mock.agents["b1-perm"]!.sent.length, 0);
    assert.equal(await b1Store.getChain("b1-perm"), null);
    assert.equal((await b1Store.getChain("b1-disable"))?.status, "Idle");
    b1Engine.dispose();

    // P1-B4 & P2-B7:
    // - 真实在时间线查到 target messageId 的 pendingDispatch 恢复为 Retrying(5)；
    // - pending 尚未入队且当前为不同人工回合（activeTurn 非空）时，按结果未知收口为 Exhausted，不写入 Retrying 也不发恢复通知；
    // - 宿主全量 reachable lifecycle hooks 均触发恢复；main/enabled=false 重载 0 父通知；ReloadInterrupted 卡片
    const b4Store = await makeTempStore();
    await b4Store.saveChain({
      agentId: "b4-act",
      chainId: "c-b4-act",
      sentCount: 4,
      autoDetectSentCount: 0,
      lastHandledTurnId: "t4",
      pendingDispatch: {
        messageId: "auto-retry-send:c-b4-act:5",
        attempt: 5,
        isAutoDetect: false,
        turnId: "t4",
        dispatchedAt: timers.now().toISOString(),
      },
      parentAgentId: null,
      parentNotifiedStart: false,
      parentNotifiedReloadInterrupt: false,
      parentNotifiedFinal: false,
      status: "BackingOff",
      updatedAt: timers.now().toISOString(),
    });
    await b4Store.saveChain({
      agentId: "b4-human-race",
      chainId: "c-b4-human",
      sentCount: 4,
      autoDetectSentCount: 0,
      lastHandledTurnId: "t4",
      pendingDispatch: {
        messageId: "auto-retry-send:c-b4-human:5",
        attempt: 5,
        isAutoDetect: false,
        turnId: "t4",
        dispatchedAt: timers.now().toISOString(),
      },
      parentAgentId: "b4-parent",
      parentNotifiedStart: true,
      parentNotifiedReloadInterrupt: false,
      parentNotifiedFinal: false,
      status: "BackingOff",
      updatedAt: timers.now().toISOString(),
    });
    await b4Store.saveChain({
      agentId: "b4-main",
      chainId: "c-b4-main",
      sentCount: 1,
      autoDetectSentCount: 0,
      lastHandledTurnId: "tm1",
      pendingDispatch: null,
      parentAgentId: "b4-parent",
      parentNotifiedStart: true,
      parentNotifiedReloadInterrupt: false,
      parentNotifiedFinal: false,
      status: "BackingOff",
      updatedAt: timers.now().toISOString(),
    });
    await b4Store.saveChain({
      agentId: "b4-sub",
      chainId: "c-b4-sub",
      sentCount: 1,
      autoDetectSentCount: 0,
      lastHandledTurnId: "ts1",
      pendingDispatch: null,
      parentAgentId: "b4-parent",
      parentNotifiedStart: true,
      parentNotifiedReloadInterrupt: false,
      parentNotifiedFinal: false,
      status: "BackingOff",
      updatedAt: timers.now().toISOString(),
    });
    const b4Mock = createMockPaseo({
      agents: {
        "b4-parent": makeAgent("b4-parent"),
        "b4-act": {
          ...makeAgent("b4-act", { activeTurn: { id: "t5-running" } }),
          timeline: [
            { turnId: "t5-running", item: { type: "user_message", text: "继续", messageId: "auto-retry-send:c-b4-act:5" } },
          ],
        },
        "b4-human-race": makeAgent("b4-human-race", {
          parentAgentId: "b4-parent",
          status: "running",
          activeTurn: { id: "human-turn-99" },
        }),
        "b4-main": makeAgent("b4-main", { parentAgentId: "b4-parent", labels: { "paseo.session-role": "main" } }),
        "b4-sub": makeAgent("b4-sub", { parentAgentId: "b4-parent" }),
      },
    });
    const hookMap = new Map<string, (payload: unknown, ctx: { paseo: PaseoServerLike }) => Promise<void>>();
    const rpcMap = new Map<string, (input: unknown, ctx: { paseo: PaseoServerLike }) => Promise<unknown>>();
    let currentB4Settings: AutoRetrySettings = { ...DEFAULT_SETTINGS, enabled: true };
    const b4Cleanup = contributeServer(
      {
        registerSettings: () => ({
          read: async () => ({ status: "ready" as const, revision: "r1", values: currentB4Settings }),
          subscribe: () => () => {},
        }),
        addHook: (name: string, fn: (payload: unknown, ctx: { paseo: PaseoServerLike }) => Promise<void>) => {
          hookMap.set(name, fn);
          return () => {};
        },
        handle: (contract: { name: string }, fn: (input: unknown, ctx: { paseo: PaseoServerLike }) => Promise<unknown>) => {
          rpcMap.set(contract.name, fn);
        },
        registerProvider: () => {},
        registerUsageSource: () => {},
        registerWorktreeManager: () => () => {},
      } as never,
      { store: b4Store },
    );
    for (const expectedHook of [
      "agent.open.before",
      "agent.create.before",
      "agent.create.after",
      "agent.close.after",
      "agent.permission.before",
      "agent.permission.after",
      "workspace.create.before",
      "workspace.create.after",
      "workspace.archive.after",
      "worktree.create.before",
      "worktree.create.after",
      "terminal.create.before",
      "command.run.before",
      "agent.turn.before",
      "agent.turn.after",
      "agent.archive.after",
    ]) {
      assert.ok(hookMap.has(expectedHook), `Missing lifecycle restore hook: ${expectedHook}`);
    }
    assert.equal(rpcMap.has("add-pattern-rule"), false);
    await hookMap.get("workspace.create.after")!({}, { paseo: b4Mock.api });
    assert.equal((await b4Store.getChain("b4-act"))?.sentCount, 5);
    assert.equal((await b4Store.getChain("b4-act"))?.status, "Retrying");
    // pending 尚未入队且存在不同人工回合 -> 必须收口为 Exhausted，不得写入 Retrying
    const humanRaceChain = await b4Store.getChain("b4-human-race");
    assert.equal(humanRaceChain?.status, "Exhausted");
    assert.equal(
      b4Mock.agents["b4-human-race"]!.cards.some((c) => (c.data as { status?: string }).status === "Retrying"),
      false,
    );
    assert.equal(b4Mock.agents["b4-parent"]!.sent.some((s) => s.options?.sourceAgentId === "b4-main"), false);
    assert.equal(
      b4Mock.agents["b4-sub"]!.cards.some((c) => (c.data as { status?: string }).status === "ReloadInterrupted"),
      true,
    );
    // 人工回合正常完成后不得向父会话发送 [Auto-Retry 完成通知]
    b4Mock.agents["b4-human-race"]!.snapshot.activeTurn = null;
    b4Mock.agents["b4-human-race"]!.snapshot.status = "idle";
    b4Mock.agents["b4-human-race"]!.timeline = [{ turnId: "human-turn-99", item: { type: "assistant_message", text: "人工接管完成" } }];
    await hookMap.get("agent.turn.after")!(
      {
        agent: { id: "b4-human-race", workspaceId: "wks-1", parentAgentId: "b4-parent", provider: "codex", cwd: "/tmp", title: "B4H", background: false, metadata: {} },
        turnId: "human-turn-99",
        outcome: { kind: "completed" },
      },
      { paseo: b4Mock.api },
    );
    assert.equal(
      b4Mock.agents["b4-parent"]!.sent.some(
        (s) => s.options?.sourceAgentId === "b4-human-race" && s.text.includes("[Auto-Retry 完成通知]"),
      ),
      false,
    );
    b4Cleanup();

    // disabled=false 时重载 0 父通知
    const b4DisabledStore = await makeTempStore();
    await b4DisabledStore.saveChain({
      agentId: "b4-sub",
      chainId: "c-b4-sub-dis",
      sentCount: 1,
      autoDetectSentCount: 0,
      lastHandledTurnId: "ts1",
      pendingDispatch: null,
      parentAgentId: "b4-parent",
      parentNotifiedStart: true,
      parentNotifiedReloadInterrupt: false,
      parentNotifiedFinal: false,
      status: "BackingOff",
      updatedAt: timers.now().toISOString(),
    });
    const beforeDisCount = b4Mock.agents["b4-parent"]!.sent.length;
    const b4DisEngine = new RetryEngine({
      store: b4DisabledStore,
      getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: false }),
      now: timers.now,
    });
    await b4DisEngine.restore(b4Mock.api);
    assert.equal(b4Mock.agents["b4-parent"]!.sent.length, beforeDisCount);
    assert.equal((await b4DisabledStore.getChain("b4-sub"))?.status, "Idle");
    b4DisEngine.dispose();

    // P1-B5: 第 5 次 Retrying 时修改提示词保存不提前报耗尽且完成后通知父会话；BackingOff 改提示词生效 & 关 autoDetect 取消发送
    const b5Store = await makeTempStore();
    let b5Settings: AutoRetrySettings = {
      ...DEFAULT_SETTINGS,
      maxRetries: 5,
      maxOfflineWaitSec: 0,
      backoffMs: [1000, 1000, 1000, 1000, 1000],
    };
    await b5Store.saveChain({
      agentId: "b5-retrying",
      chainId: "c-b5-ret",
      sentCount: 5,
      autoDetectSentCount: 0,
      lastHandledTurnId: "t5",
      pendingDispatch: null,
      parentAgentId: "b5-parent",
      parentNotifiedStart: true,
      parentNotifiedReloadInterrupt: false,
      parentNotifiedFinal: false,
      status: "Retrying",
      updatedAt: timers.now().toISOString(),
    });
    const b5Mock = createMockPaseo({
      agents: {
        "b5-parent": makeAgent("b5-parent"),
        "b5-retrying": makeAgent("b5-retrying", { parentAgentId: "b5-parent" }),
        "b5-prompt": makeAgent("b5-prompt"),
        "b5-ad": makeAgent("b5-ad"),
      },
    });
    const b5Engine = new RetryEngine({
      store: b5Store,
      getSettings: () => b5Settings,
      probeFn: async () => true,
      jitterFn: () => 0,
      now: timers.now,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });
    b5Settings = { ...b5Settings, retryPrompt: "HOT_UPDATED_PROMPT" };
    await b5Engine.onSettingsChanged(b5Settings, b5Mock.api);
    assert.equal((await b5Store.getChain("b5-retrying"))?.status, "Retrying");
    assert.equal(b5Mock.agents["b5-parent"]!.sent.filter((s) => s.text.includes("[Auto-Retry 重试耗尽]")).length, 0);
    b5Mock.agents["b5-retrying"]!.timeline = [{ turnId: "t6", item: { type: "assistant_message", text: "ok" } }];
    await b5Engine.handleTurnAfter(
      {
        agent: { id: "b5-retrying", workspaceId: "wks-1", parentAgentId: "b5-parent", provider: "codex", cwd: "/tmp", title: "B5R", background: false, metadata: {} },
        turnId: "t6",
        outcome: { kind: "completed" },
      },
      b5Mock.api,
    );
    assert.equal(b5Mock.agents["b5-parent"]!.sent.filter((s) => s.text.includes("[Auto-Retry 完成通知]")).length, 1);

    await b5Engine.handleTurnAfter(
      {
        agent: { id: "b5-prompt", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "B5P", background: false, metadata: {} },
        turnId: "bp-1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      b5Mock.api,
    );
    b5Settings = { ...b5Settings, retryPrompt: "UPDATED_WHILE_BACKOFF" };
    await b5Engine.onSettingsChanged(b5Settings, b5Mock.api);
    await timers.advanceBy(1000);
    assert.equal(b5Mock.agents["b5-prompt"]!.sent[0]?.text, "UPDATED_WHILE_BACKOFF");

    await b5Engine.handleTurnAfter(
      {
        agent: { id: "b5-ad", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "B5A", background: false, metadata: {} },
        turnId: "ba-1",
        outcome: { kind: "failed", error: { message: "HTTP/2 GOAWAY: ENHANCE_YOUR_CALM" } },
      },
      b5Mock.api,
    );
    b5Settings = { ...b5Settings, autoDetectUnknownTransient: false };
    await b5Engine.onSettingsChanged(b5Settings, b5Mock.api);
    await timers.advanceBy(1000);
    assert.equal(b5Mock.agents["b5-ad"]!.sent.length, 0);
    b5Engine.dispose();

    // P1-B6: maxOfflineWaitSec=2, probeIntervalSec=5 -> 2s 到期进 Exhausted 且 0 send（即便第 5 秒恢复）
    const b6Store = await makeTempStore();
    const b6Timers = makeFakeTimers();
    let b6Online = false;
    const b6Mock = createMockPaseo({ agents: { "b6-1": makeAgent("b6-1") } });
    const b6Engine = new RetryEngine({
      store: b6Store,
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        maxOfflineWaitSec: 2,
        probeIntervalSec: 5,
        backoffMs: [500],
      }),
      probeFn: async () => b6Online,
      jitterFn: () => 0,
      now: b6Timers.now,
      setTimeoutFn: b6Timers.setTimeoutFn,
      clearTimeoutFn: b6Timers.clearTimeoutFn,
    });
    await b6Engine.handleTurnAfter(
      {
        agent: { id: "b6-1", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "B6", background: false, metadata: {} },
        turnId: "b6-t1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      b6Mock.api,
    );
    await b6Timers.advanceBy(2000);
    assert.equal((await b6Store.getChain("b6-1"))?.status, "Exhausted");
    b6Online = true;
    await b6Timers.advanceBy(5000);
    assert.equal(b6Mock.agents["b6-1"]!.sent.length, 0);
    b6Engine.dispose();

    // P1-B6: 首次探活跨 deadline (2.1s > 2s) 后返回 online 也必须进入 Exhausted 且零 send
    const b6LateStore = await makeTempStore();
    let lateNowMs = Date.UTC(2026, 11, 3, 0, 0, 0);
    const b6LateTimers = makeFakeTimers();
    const b6LateMock = createMockPaseo({ agents: { "b6-late": makeAgent("b6-late") } });
    const b6LateEngine = new RetryEngine({
      store: b6LateStore,
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        maxOfflineWaitSec: 2,
        probeIntervalSec: 5,
        backoffMs: [500],
      }),
      probeFn: async () => {
        lateNowMs += 2100;
        return true;
      },
      jitterFn: () => 0,
      now: () => new Date(lateNowMs),
      setTimeoutFn: b6LateTimers.setTimeoutFn,
      clearTimeoutFn: b6LateTimers.clearTimeoutFn,
    });
    await b6LateEngine.handleTurnAfter(
      {
        agent: { id: "b6-late", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "B6L", background: false, metadata: {} },
        turnId: "b6-late-1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      b6LateMock.api,
    );
    await b6LateTimers.advanceBy(1000);
    assert.equal((await b6LateStore.getChain("b6-late"))?.status, "Exhausted");
    assert.equal(b6LateMock.agents["b6-late"]!.sent.length, 0);
    b6LateEngine.dispose();
  });

  it("P1-B1 & P1-B4 CR v3 regressions: permission hook during saveChain cancels with 0 send, and recovered 5th retry turn.before preserves budget through Exhausted", async () => {
    // P1-B1: 模拟 SDK pendingPermissions 缓存仍为 []，在 saveChain(pendingDispatch) 返回前交付 agent.permission.before
    const permStore = await makeTempStore();
    const permTimers = makeFakeTimers();
    const permMock = createMockPaseo({
      agents: {
        "b1-hook-race": makeAgent("b1-hook-race", { pendingPermissions: [] }),
      },
    });
    const permHostApi: PaseoServerLike = {
      agents: {
        ref(id: string) {
          const base = permMock.api.agents.ref(id);
          if (id !== "b1-hook-race") return base;
          return {
            ...base,
            // SDK 缓存语义：未刷新/未订阅前仍返回旧空数组 []
            get pendingPermissions() {
              return [];
            },
            async refresh() {
              return { agent: { ...permMock.agents["b1-hook-race"]!.snapshot, pendingPermissions: [] } };
            },
          };
        },
      },
    };
    let permEngine!: RetryEngine;
    const origSaveChain = permStore.saveChain.bind(permStore);
    permStore.saveChain = async (chain) => {
      if (chain.pendingDispatch && chain.agentId === "b1-hook-race") {
        // 在 saveChain(pendingDispatch) 落盘返回前投递权限请求钩子（未等待其异步锁释放）
        void permEngine.handlePermissionBefore("b1-hook-race");
      }
      return await origSaveChain(chain);
    };
    permEngine = new RetryEngine({
      store: permStore,
      getSettings: () => ({ ...DEFAULT_SETTINGS, maxOfflineWaitSec: 0, backoffMs: [500] }),
      probeFn: async () => true,
      jitterFn: () => 0,
      now: permTimers.now,
      setTimeoutFn: permTimers.setTimeoutFn,
      clearTimeoutFn: permTimers.clearTimeoutFn,
    });
    await permEngine.handleTurnAfter(
      {
        agent: { id: "b1-hook-race", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "B1HR", background: false, metadata: {} },
        turnId: "b1hr-1",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      permHostApi,
    );
    await permTimers.advanceBy(500);
    assert.equal(permMock.agents["b1-hook-race"]!.sent.length, 0);
    assert.equal(await permStore.getChain("b1-hook-race"), null);
    permEngine.dispose();

    // P1-B4: 第 5 次续跑已被宿主接收但回执未落盘，重载后由第 5 次续跑自身的 agent.turn.before 首次触发 ensureRestored
    const r5Store = await makeTempStore();
    const r5Timers = makeFakeTimers();
    await r5Store.saveChain({
      agentId: "b4-fifth-turn",
      chainId: "c-b4-fifth",
      sentCount: 4,
      autoDetectSentCount: 0,
      lastHandledTurnId: "t4",
      pendingDispatch: {
        messageId: "auto-retry-send:c-b4-fifth:5",
        attempt: 5,
        isAutoDetect: false,
        turnId: "t4",
        dispatchedAt: r5Timers.now().toISOString(),
      },
      parentAgentId: null,
      parentNotifiedStart: false,
      parentNotifiedReloadInterrupt: false,
      parentNotifiedFinal: false,
      status: "BackingOff",
      updatedAt: r5Timers.now().toISOString(),
    });
    const r5Mock = createMockPaseo({
      agents: {
        "b4-fifth-turn": {
          ...makeAgent("b4-fifth-turn", { activeTurn: { id: "t5-retry" } }),
          timeline: [
            {
              turnId: "t5-retry",
              item: { type: "user_message", text: "继续", messageId: "auto-retry-send:c-b4-fifth:5" },
            },
          ],
        },
      },
    });
    const r5Hooks = new Map<string, (payload: unknown, ctx: { paseo: PaseoServerLike }) => Promise<void>>();
    const r5Cleanup = contributeServer(
      {
        registerSettings: () => ({
          read: async () => ({ status: "ready" as const, revision: "r1", values: { ...DEFAULT_SETTINGS, maxRetries: 5 } }),
          subscribe: () => () => {},
        }),
        addHook: (name: string, fn: (payload: unknown, ctx: { paseo: PaseoServerLike }) => Promise<void>) => {
          r5Hooks.set(name, fn);
          return () => {};
        },
        handle: () => {},
        registerProvider: () => {},
        registerUsageSource: () => {},
        registerWorktreeManager: () => () => {},
      } as never,
      { store: r5Store, now: r5Timers.now },
    );

    // 首次唤醒即第 5 次续跑自身的 agent.turn.before
    await r5Hooks.get("agent.turn.before")!(
      {
        agent: { id: "b4-fifth-turn", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "B4F", background: false, metadata: {} },
        turnId: "t5-retry",
      },
      { paseo: r5Mock.api },
    );
    const afterTurnBefore = await r5Store.getChain("b4-fifth-turn");
    assert.equal(afterTurnBefore?.status, "Retrying");
    assert.equal(afterTurnBefore?.sentCount, 5);

    // 第 5 次续跑失败 -> 保留第 5 次预算并转 Exhausted，零第 6 次发送
    r5Mock.agents["b4-fifth-turn"]!.snapshot.activeTurn = null;
    await r5Hooks.get("agent.turn.after")!(
      {
        agent: { id: "b4-fifth-turn", workspaceId: "wks-1", parentAgentId: null, provider: "codex", cwd: "/tmp", title: "B4F", background: false, metadata: {} },
        turnId: "t5-retry",
        outcome: { kind: "failed", error: { message: "ECONNRESET" } },
      },
      { paseo: r5Mock.api },
    );
    const afterFifthFail = await r5Store.getChain("b4-fifth-turn");
    assert.equal(afterFifthFail?.status, "Exhausted");
    assert.equal(afterFifthFail?.sentCount, 5);
    assert.equal(r5Mock.agents["b4-fifth-turn"]!.sent.length, 0);
    r5Cleanup();
  });
});
