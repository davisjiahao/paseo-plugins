import assert from "node:assert/strict";
import test from "node:test";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
// 原因：在 T4 TDD RED 阶段导入客户端时间线与远端 HUD 状态监控器；业务背景：闭合 TC-SD001-14 全部同步/重连/防错写/单调性约束；影响范围：client/timeline-monitor.ts。
import {
  SessionTimelineMonitor,
  type MonitorClientLike,
  type MonitorTimelineEventLike,
  type MonitorTimelineRefetchResult,
} from "../client/timeline-monitor";
import { resetSteerAndArchiveLocksForTest } from "../client/steer-lock-store";
import { LEDGER_EPOCH_RE, getHudStateRpc, refreshSummaryRpc, triggerSteerRpc } from "../shared/rpc";

function makeToolCallItem(
  callId: string,
  name: string,
  status: "running" | "completed" | "failed" | "canceled",
  opts?: { filePath?: string; command?: string; error?: string | null },
): AgentTimelineItem {
  if (name === "shell") {
    return {
      type: "tool_call",
      callId,
      name: "shell",
      status,
      error: status === "failed" ? (opts?.error ?? "exit 1") : null,
      detail: {
        type: "shell",
        command: opts?.command ?? "npm test",
        output: "",
        exitCode: status === "failed" ? 1 : status === "completed" ? 0 : null,
      },
    } as AgentTimelineItem;
  }
  return {
    type: "tool_call",
    callId,
    name: "read",
    status,
    error: status === "failed" ? (opts?.error ?? "ENOENT") : null,
    detail: {
      type: "read",
      filePath: opts?.filePath ?? "src/app.ts",
    },
  } as AgentTimelineItem;
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

interface MockMonitorController {
  client: MonitorClientLike;
  emitStream(agentId: string, event: MonitorTimelineEventLike): void;
  getUnsubscribeCount(agentId: string): number;
  getSubscribeCalls(agentId: string): number;
  getRefetchCalls(agentId: string): number;
  rpcCalls: Array<{ method: string; input: unknown }>;
  sendCalls: number;
}

function createMockMonitorClient(config: {
  refetchImpl?: (
    agentId: string,
    callIndex: number,
    options?: Record<string, unknown>,
  ) => Promise<MonitorTimelineRefetchResult>;
  rpcImpl?: (method: string, input: unknown) => Promise<unknown>;
}): MockMonitorController {
  const handlers = new Map<string, Set<(event: MonitorTimelineEventLike) => void>>();
  const unsubscribeCounts = new Map<string, number>();
  const subscribeCounts = new Map<string, number>();
  const refetchCounts = new Map<string, number>();
  const rpcCalls: Array<{ method: string; input: unknown }> = [];
  let sendCalls = 0;

  const client: MonitorClientLike = {
    paseo: {
      agents: {
        ref(agentId: string) {
          return {
            async send() {
              sendCalls += 1;
            },
            timeline: {
              async refetch(options?: Record<string, unknown>) {
                const count = (refetchCounts.get(agentId) ?? 0) + 1;
                refetchCounts.set(agentId, count);
                if (config.refetchImpl) {
                  return config.refetchImpl(agentId, count, options);
                }
                return { entries: [], epoch: "epoch-1" };
              },
              subscribe(handler: (event: MonitorTimelineEventLike) => void) {
                subscribeCounts.set(agentId, (subscribeCounts.get(agentId) ?? 0) + 1);
                let set = handlers.get(agentId);
                if (!set) {
                  set = new Set();
                  handlers.set(agentId, set);
                }
                set.add(handler);
                const unsub = () => {
                  set?.delete(handler);
                  unsubscribeCounts.set(agentId, (unsubscribeCounts.get(agentId) ?? 0) + 1);
                };
                return Object.assign(unsub, {
                  ready: Promise.resolve(),
                  release: async () => {
                    unsub();
                  },
                });
              },
            },
          };
        },
      },
    },
    async rpc(contract, input) {
      rpcCalls.push({ method: contract.name, input });
      if (config.rpcImpl) {
        return config.rpcImpl(contract.name, input) as never;
      }
      if (contract.name === getHudStateRpc.name) {
        return {
          ok: true,
          code: "OK",
          message: "ok",
          state: {
            agentId: (input as { agentId: string }).agentId,
            summary: null,
            summaryRunning: false,
            autoSteer: {
              turnId: null,
              count: 0,
              maxPerTurn: 2,
              lastSteerAt: null,
              lastIssueKey: null,
            },
          },
        } as never;
      }
      throw new Error(`unexpected rpc ${contract.name}`);
    },
  };

  return {
    client,
    emitStream(agentId, event) {
      for (const h of handlers.get(agentId) ?? []) {
        h(event);
      }
    },
    getUnsubscribeCount(agentId) {
      return unsubscribeCounts.get(agentId) ?? 0;
    },
    getSubscribeCalls(agentId) {
      return subscribeCounts.get(agentId) ?? 0;
    },
    getRefetchCalls(agentId) {
      return refetchCounts.get(agentId) ?? 0;
    },
    rpcCalls,
    get sendCalls() {
      return sendCalls;
    },
  };
}

test("TC-SD001-14 (1/3): 同 (turnId, callId) 合并去重、无效时间戳容错与 5s 定时 <= 6s 呈现慢工具告警", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"], now: 1_796_000_000_000 });
  let nowMs = 1_796_000_000_000;

  const mock = createMockMonitorClient({
    refetchImpl: async () => ({
      epoch: "epoch-1",
      entries: [
        // 原因：测试非法时间戳、空串与 undefined 不产生 NaN 破坏规则；业务背景：时钟规范化防御；影响范围：toEpochMs。
        {
          turnId: "turn-1",
          timestamp: "invalid-ts",
          item: makeToolCallItem("call-hist", "read", "completed", { filePath: "a.ts" }),
        },
        {
          turnId: "turn-1",
          timestamp: "",
          item: makeToolCallItem("call-hist-2", "read", "completed", { filePath: "b.ts" }),
        },
      ],
    }),
  });

  const monitor = new SessionTimelineMonitor({
    client: mock.client,
    now: () => nowMs,
    pollIntervalMs: 5_000,
    remotePollIntervalMs: 10_000,
  });

  try {
    monitor.setActiveAgent("main-1", {
      status: "running",
      updatedAt: "2026-11-29T08:53:20.000Z",
      activeTurn: { turnId: "turn-1" },
    });
    await flushMicrotasks();

    // 原因：同一 (turnId, callId) 连续推送 running -> 2 次中间态 -> failed，仅合并为 1 条终态记录而不误报 repeat_fail/same×4；业务背景：防流式更新重复计步；影响范围：mergeTimelineEntry。
    mock.emitStream("main-1", {
      agentId: "main-1",
      timestamp: new Date(nowMs).toISOString(),
      epoch: "epoch-1",
      event: { type: "timeline", provider: "codex", turnId: "turn-1", item: makeToolCallItem("call-1", "read", "running") },
    });
    mock.emitStream("main-1", {
      agentId: "main-1",
      timestamp: new Date(nowMs + 1_000).toISOString(),
      epoch: "epoch-1",
      event: { type: "timeline", provider: "codex", turnId: "turn-1", item: makeToolCallItem("call-1", "read", "running") },
    });
    mock.emitStream("main-1", {
      agentId: "main-1",
      timestamp: new Date(nowMs + 2_000).toISOString(),
      epoch: "epoch-1",
      event: { type: "timeline", provider: "codex", turnId: "turn-1", item: makeToolCallItem("call-1", "read", "running") },
    });
    mock.emitStream("main-1", {
      agentId: "main-1",
      timestamp: new Date(nowMs + 3_000).toISOString(),
      epoch: "epoch-1",
      event: { type: "timeline", provider: "codex", turnId: "turn-1", item: makeToolCallItem("call-1", "read", "failed") },
    });

    const snap1 = monitor.getSnapshot();
    assert.equal(snap1.lastTimelineCount, 3);
    assert.equal(snap1.evaluation?.repeatedFails.length, 0);
    assert.equal(snap1.evaluation?.activeHighIssues.some((i) => i.kind === "looping"), false);

    // 原因：验证新工具从 running 起算并在阈值到达后 <= 6s（5s tick 内）呈现慢工具 ⏱ 告警；业务背景：满足 GOAL-02 实时性要求；影响范围：5s 定时器。
    mock.emitStream("main-1", {
      agentId: "main-1",
      timestamp: new Date(nowMs + 4_000).toISOString(),
      epoch: "epoch-1",
      event: { type: "timeline", provider: "codex", turnId: "turn-1", item: makeToolCallItem("call-slow", "shell", "running") },
    });

    // 推进至工具启动后 20s 阈值刚满（t = 24s），在接下来的 5s tick（<= 6s 内）必须呈现 ⏱ 告警。
    nowMs += 24_000;
    t.mock.timers.tick(5_000);
    const snapSlow = monitor.getSnapshot();
    assert.equal(snapSlow.evaluation?.slowTools.length, 1);
    assert.ok(snapSlow.evaluation?.slowTools[0]?.text.includes("⏱"));
  } finally {
    monitor.dispose();
    t.mock.timers.reset();
  }
});

test("TC-SD001-14 (2/3): replacement 清空旧代次与缓冲仅叠加新 epoch；subscription_restored 叠加缓冲且终态不被滞后 running 倒退", async () => {
  const refetch2 = createDeferred<MonitorTimelineRefetchResult>();
  const refetch3 = createDeferred<MonitorTimelineRefetchResult>();

  const mock = createMockMonitorClient({
    refetchImpl: async (_agentId, callIndex) => {
      if (callIndex === 1) {
        return {
          epoch: "epoch-1",
          entries: [
            {
              turnId: "turn-1",
              timestamp: "2026-11-29T08:50:00.000Z",
              item: makeToolCallItem("call-old-epoch", "read", "completed", { filePath: "old.ts" }),
            },
          ],
        };
      }
      if (callIndex === 2) {
        return refetch2.promise;
      }
      return refetch3.promise;
    },
  });

  const monitor = new SessionTimelineMonitor({
    client: mock.client,
    now: () => 1_796_000_000_000,
    pollIntervalMs: 0,
    remotePollIntervalMs: 0,
  });

  try {
    monitor.setActiveAgent("main-1", { status: "running", activeTurn: { turnId: "turn-1" } });
    await flushMicrotasks();

    // 原因：先在 epoch-1 注入一条运行中工具（验证 replacement 时必须清掉旧 entries 与 firstSeenAt）；业务背景：3a replacement 隔离；影响范围：epoch 切换。
    mock.emitStream("main-1", {
      agentId: "main-1",
      timestamp: "2026-11-29T08:50:10.000Z",
      epoch: "epoch-1",
      event: { type: "timeline", provider: "codex", turnId: "turn-1", item: makeToolCallItem("call-e1-live", "read", "running") },
    });
    assert.equal(monitor.getSnapshot().lastTimelineCount, 2);

    // 3a: 收到 replacement(epoch-2)，挂起 refetch2 期间先到旧 epoch-1 残留事件，再到新 epoch-2 实时事件。
    mock.emitStream("main-1", {
      agentId: "main-1",
      event: { type: "replacement", epoch: "epoch-2" },
    });
    mock.emitStream("main-1", {
      agentId: "main-1",
      timestamp: "2026-11-29T08:51:00.000Z",
      epoch: "epoch-1",
      event: { type: "timeline", provider: "codex", turnId: "turn-1", item: makeToolCallItem("call-stale-e1", "read", "failed") },
    });
    mock.emitStream("main-1", {
      agentId: "main-1",
      timestamp: "2026-11-29T08:51:05.000Z",
      epoch: "epoch-2",
      event: { type: "timeline", provider: "codex", turnId: "turn-1", item: makeToolCallItem("call-new-e2", "read", "completed") },
    });

    refetch2.resolve({
      epoch: "epoch-2",
      entries: [
        {
          turnId: "turn-1",
          timestamp: "2026-11-29T08:51:01.000Z",
          item: makeToolCallItem("call-snap-e2", "read", "completed"),
        },
      ],
    });
    await flushMicrotasks();

    const snapAfterReplace = monitor.getSnapshot();
    const callIdsReplace = monitor.getEntries().map((e) => (e.item.type === "tool_call" ? e.item.callId : ""));
    assert.deepEqual(callIdsReplace, ["call-snap-e2", "call-new-e2"]);
    assert.equal(callIdsReplace.includes("call-old-epoch"), false);
    assert.equal(callIdsReplace.includes("call-stale-e1"), false);
    assert.equal(snapAfterReplace.epoch, "epoch-2");

    // 3b: subscription_restored（保留 epoch-2），缓冲期间先到滞后 running 事件覆盖 3 种终态 + 1 条全新调用。
    mock.emitStream("main-1", {
      agentId: "main-1",
      subscriptionId: "sub-2",
      event: { type: "subscription_restored" },
    });
    for (const cid of ["call-done", "call-fail", "call-cancel"]) {
      mock.emitStream("main-1", {
        agentId: "main-1",
        timestamp: "2026-11-29T08:52:01.000Z",
        epoch: "epoch-2",
        event: { type: "timeline", provider: "codex", turnId: "turn-1", item: makeToolCallItem(cid, "read", "running") },
      });
    }
    mock.emitStream("main-1", {
      agentId: "main-1",
      timestamp: "2026-11-29T08:52:02.000Z",
      epoch: "epoch-2",
      event: { type: "timeline", provider: "codex", turnId: "turn-1", item: makeToolCallItem("call-brand-new", "read", "running") },
    });

    refetch3.resolve({
      epoch: "epoch-2",
      entries: [
        {
          turnId: "turn-1",
          timestamp: "2026-11-29T08:52:00.000Z",
          item: makeToolCallItem("call-done", "read", "completed"),
        },
        {
          turnId: "turn-1",
          timestamp: "2026-11-29T08:52:00.000Z",
          item: makeToolCallItem("call-fail", "read", "failed"),
        },
        {
          turnId: "turn-1",
          timestamp: "2026-11-29T08:52:00.000Z",
          item: makeToolCallItem("call-cancel", "read", "canceled"),
        },
      ],
    });
    await flushMicrotasks();

    // 原因：验证快照中 3 种终态（completed/failed/canceled）绝不被缓冲中的滞后 running 倒退，且全新事件保留；业务背景：终态单调状态机；影响范围：mergeTimelineEntry。
    const byId = new Map(
      monitor
        .getEntries()
        .filter((e) => e.item.type === "tool_call")
        .map((e) => [(e.item as { callId: string }).callId, (e.item as { status: string }).status]),
    );
    assert.equal(byId.get("call-done"), "completed");
    assert.equal(byId.get("call-fail"), "failed");
    assert.equal(byId.get("call-cancel"), "canceled");
    assert.equal(byId.get("call-brand-new"), "running");
  } finally {
    monitor.dispose();
  }
});

test("TC-SD001-14 (3/3): A 切 B 丢弃 agent-A 迟到成功/失败回包，旧回合 autoSteer 计数隔离且 RPC 通道唯一", async () => {
  const refetchA = createDeferred<MonitorTimelineRefetchResult>();
  const rpcHudA = createDeferred<unknown>();
  const rpcRefreshA = createDeferred<unknown>();

  const mock = createMockMonitorClient({
    refetchImpl: async (agentId) => {
      if (agentId === "agent-A") return refetchA.promise;
      return {
        epoch: "epoch-B",
        entries: [
          {
            turnId: "turn-new",
            timestamp: "2026-11-29T08:53:00.000Z",
            item: makeToolCallItem("call-b", "read", "completed"),
          },
        ],
      };
    },
    rpcImpl: async (method, input) => {
      const payload = input as { agentId: string };
      if (method === getHudStateRpc.name) {
        if (payload.agentId === "agent-A") return rpcHudA.promise;
        return {
          ok: true,
          code: "OK",
          message: "ok",
          state: {
            agentId: "agent-B",
            summary: {
              goal: "B 会话目标",
              reviewFindings: [],
              runner: "pi",
              model: "magpie/group/normal",
              updatedAt: "2026-11-29T08:53:00.000Z",
            },
            summaryRunning: false,
            autoSteer: {
              turnId: "turn-old",
              count: 2,
              maxPerTurn: 2,
              lastSteerAt: "2026-11-29T08:50:00.000Z",
              lastIssueKey: "looping:same:old",
            },
          },
        };
      }
      if (method === refreshSummaryRpc.name && payload.agentId === "agent-A") {
        return rpcRefreshA.promise;
      }
      if (method === triggerSteerRpc.name) {
        return {
          ok: true,
          code: "OK",
          message: "sent",
          autoSteer: {
            turnId: "turn-new",
            count: 0,
            maxPerTurn: 2,
            lastSteerAt: null,
            lastIssueKey: null,
          },
        };
      }
      throw new Error("unexpected");
    },
  });

  const monitor = new SessionTimelineMonitor({
    client: mock.client,
    now: () => 1_796_000_000_000,
    pollIntervalMs: 0,
    remotePollIntervalMs: 0,
  });

  try {
    monitor.setActiveAgent("agent-A", { status: "running", activeTurn: { turnId: "turn-A" } });
    // 发起 agent-A 的 refreshSummary 挂起请求，然后立刻切至 agent-B。
    const refreshAPromise = monitor.refreshSummary("agent-A");
    monitor.setActiveAgent("agent-B", { status: "running", activeTurn: { turnId: "turn-new" } });

    // 原因：切走后必须立即退订 agent-A；业务背景：防后台订阅与定时器泄漏；影响范围：setActiveAgent。
    assert.equal(mock.getUnsubscribeCount("agent-A"), 1);

    await Promise.resolve();
    await Promise.resolve();

    // 分别让 agent-A 挂起的 refetch、get-hud-state（成功）与 refresh-summary（失败 reject）迟到落地。
    refetchA.resolve({
      epoch: "epoch-A",
      entries: [
        {
          turnId: "turn-A",
          timestamp: "2026-11-29T08:53:10.000Z",
          item: makeToolCallItem("call-a-late", "shell", "failed"),
        },
      ],
    });
    rpcHudA.resolve({
      ok: true,
      code: "OK",
      message: "ok",
      state: {
        agentId: "agent-A",
        summary: {
          goal: "A 的旧摘要绝不污染 B",
          reviewFindings: [],
          runner: "pi",
          model: "magpie/group/normal",
          updatedAt: "2026-11-29T08:53:00.000Z",
        },
        summaryRunning: false,
        autoSteer: { turnId: "turn-A", count: 1, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
      },
    });
    rpcRefreshA.reject(new Error("agent-A late failure"));

    const refreshRes = await refreshAPromise;
    assert.equal(refreshRes, null);
    await Promise.resolve();
    await Promise.resolve();

    const snapB = monitor.getSnapshot();
    assert.equal(snapB.agentId, "agent-B");
    assert.equal(snapB.remoteState?.agentId, "agent-B");
    assert.equal(snapB.remoteState?.summary?.goal, "B 会话目标");
    assert.equal(snapB.summaryRefreshError, null);
    assert.equal(snapB.lastTimelineCount, 1);

    // 原因：验证服务端返回旧 turnId ("turn-old", count=2) 时，当前回合 "turn-new" 的 activeTurnAutoSteer 必须为 null；业务背景：旧回合徽标隔离；影响范围：activeTurnAutoSteer。
    assert.equal(snapB.activeTurnAutoSteer, null);

    // 原因：验证 triggerSteer 唯一走 session-dock.trigger-steer RPC，绝不直调 agents.ref(id).send；业务背景：CONTRACT-SD001-03；影响范围：triggerSteer。
    const steerRes = await monitor.triggerSteer("agent-B", "turn-new", "looping:same:x");
    assert.equal(steerRes?.ok, true);
    assert.equal(mock.sendCalls, 0);
    assert.ok(
      mock.rpcCalls.some(
        (c) =>
          c.method === triggerSteerRpc.name &&
          (c.input as { agentId: string; expectedTurnId: string }).expectedTurnId === "turn-new",
      ),
    );
  } finally {
    monitor.dispose();
  }
});

test("CR P1-03: 回合 A 切 B 不滞留旧 turnId、初始 null 不压流，且 replacement 清 pending 并丢弃旧 subGen 迟到回包", async () => {
  const initialRefetch = createDeferred<MonitorTimelineRefetchResult>();
  const rpcHudGen1 = createDeferred<unknown>();
  const rpcRefreshGen1 = createDeferred<unknown>();
  let refetchCount = 0;
  let hudCallCount = 0;

  const mock = createMockMonitorClient({
    refetchImpl: async () => {
      refetchCount += 1;
      if (refetchCount === 1) {
        return initialRefetch.promise;
      }
      return {
        epoch: "epoch-2",
        agent: {
          status: "running",
          activeTurn: { turnId: "turn-B", startedAt: "2026-11-29T08:55:00.000Z" },
        },
        entries: [
          {
            turnId: "turn-B",
            timestamp: "2026-11-29T08:55:01.000Z",
            item: makeToolCallItem("call-b1", "read", "completed"),
          },
        ],
      };
    },
    rpcImpl: async (method) => {
      if (method === getHudStateRpc.name) {
        hudCallCount += 1;
        if (hudCallCount === 1) {
          return rpcHudGen1.promise;
        }
        return {
          ok: true,
          code: "OK",
          message: "ok",
          state: {
            agentId: "main-1",
            summary: {
              goal: "新代次 epoch-2 摘要",
              reviewFindings: [],
              runner: "pi",
              model: "magpie/group/normal",
              updatedAt: "2026-11-29T08:55:02.000Z",
            },
            summaryRunning: false,
            autoSteer: { turnId: "turn-B", count: 1, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
          },
        };
      }
      if (method === refreshSummaryRpc.name) {
        return rpcRefreshGen1.promise;
      }
      throw new Error(`unexpected rpc ${method}`);
    },
  });

  const monitor = new SessionTimelineMonitor({
    client: mock.client,
    now: () => 1_796_000_000_000,
    pollIntervalMs: 0,
    remotePollIntervalMs: 0,
  });

  try {
    // ① 初始传入无 activeTurn 的元数据，并在 initialRefetch 挂起期间收到 turn_started(turn-B)
    monitor.setActiveAgent("main-1", { status: "idle", activeTurn: null });
    // 原因：先让流式进入 turn-A 后再切 turn-B，并同步覆盖 initialRefetch 迟到返回旧 turn-A 与 null 场景；业务背景：验证 P1-03 权威回合单调性；影响范围：authoritativeTurnId。
    mock.emitStream("main-1", {
      agentId: "main-1",
      timestamp: "2026-11-29T08:54:00.000Z",
      epoch: "epoch-1",
      event: { type: "turn_started", turnId: "turn-A" },
    });
    assert.equal(monitor.getSnapshot().activeTurnId, "turn-A");

    mock.emitStream("main-1", {
      agentId: "main-1",
      timestamp: "2026-11-29T08:54:20.000Z",
      epoch: "epoch-1",
      event: { type: "turn_completed", turnId: "turn-A" },
    });
    mock.emitStream("main-1", {
      agentId: "main-1",
      timestamp: "2026-11-29T08:54:30.000Z",
      epoch: "epoch-1",
      event: { type: "turn_started", turnId: "turn-B" },
    });
    assert.equal(monitor.getSnapshot().activeTurnId, "turn-B");

    // 即使宿主后续再推送不带 activeTurn 的常规元数据同步，也不得覆盖掉 turn-B
    monitor.setActiveAgent("main-1", { status: "running" });
    assert.equal(monitor.getSnapshot().activeTurnId, "turn-B");

    // 迟到的 initialRefetch 带旧回合 turn-A 落地 -> 被 turnVersion 与 endedTurnIds 拦截，activeTurnId 仍为 turn-B
    initialRefetch.resolve({
      epoch: "epoch-1",
      agent: { status: "running", activeTurn: { turnId: "turn-A" } },
      entries: [],
    });
    await flushMicrotasks();
    assert.equal(monitor.getSnapshot().activeTurnId, "turn-B");

    // ② 验证初始 activeTurn=null 快照不压制后到 turn_started，以及 replacement 重置 pending 并丢弃旧 subGen 回包
    const refreshPromise = monitor.refreshSummary("main-1");
    assert.equal(monitor.getSnapshot().summaryRefreshPending, true);

    mock.emitStream("main-1", {
      agentId: "main-1",
      event: { type: "replacement", epoch: "epoch-2" },
    });
    // 原因：replacement 递增 subscriptionGeneration 后必须立即清理挂起态；业务背景：防按钮永久卡在刷新中；影响范围：summaryRefreshPending。
    assert.equal(monitor.getSnapshot().summaryRefreshPending, false);
    assert.equal(monitor.getSnapshot().summaryRefreshError, null);

    // 旧 subGen 的 get-hud-state（携带旧摘要）与 refresh-summary（reject）迟到落地 -> 必须彻底丢弃
    rpcHudGen1.resolve({
      ok: true,
      code: "OK",
      message: "ok",
      state: {
        agentId: "main-1",
        summary: {
          goal: "STALE_SUBGEN_1_GOAL",
          reviewFindings: [],
          runner: "pi",
          model: "magpie/group/normal",
          updatedAt: "2026-11-29T08:50:00.000Z",
        },
        summaryRunning: false,
        autoSteer: { turnId: "turn-A", count: 2, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
      },
    });
    rpcRefreshGen1.reject(new Error("old subGen refresh failed"));
    const staleRefreshRes = await refreshPromise;
    assert.equal(staleRefreshRes, null);
    await flushMicrotasks();

    const finalSnap = monitor.getSnapshot();
    assert.equal(finalSnap.epoch, "epoch-2");
    assert.equal(finalSnap.activeTurnId, "turn-B");
    assert.equal(finalSnap.summaryRefreshPending, false);
    assert.equal(finalSnap.summaryRefreshError, null);
    assert.equal(finalSnap.remoteState?.summary?.goal, "新代次 epoch-2 摘要");
    assert.equal(finalSnap.activeTurnAutoSteer?.turnId, "turn-B");
  } finally {
    monitor.dispose();
  }
});

test("CR P1-03 (收口): 初始空元数据启动并流式进入回合 B 后，迟到未结束旧回合 A 快照不得覆盖 B", async () => {
  const initialRefetch = createDeferred<MonitorTimelineRefetchResult>();
  const mock = createMockMonitorClient({
    refetchImpl: () => initialRefetch.promise,
  });
  const monitor = new SessionTimelineMonitor({
    client: mock.client,
    now: () => 1_796_000_000_000,
    pollIntervalMs: 0,
    remotePollIntervalMs: 0,
  });

  try {
    // 原因：模拟列表以空 activeTurn 启动后流式直接观测到回合 B，再同步到达未进入 endedTurnIds 的旧回合 A 快照；业务背景：验证 P1-03 迟到元数据快照不回退流式权威回合；影响范围：setActiveAgent。
    monitor.setActiveAgent("main-1", { status: "idle", activeTurn: null });
    mock.emitStream("main-1", {
      agentId: "main-1",
      timestamp: "2026-11-29T08:54:30.000Z",
      epoch: "epoch-1",
      event: { type: "turn_started", turnId: "turn-B" },
    });
    assert.equal(monitor.getSnapshot().activeTurnId, "turn-B");
    assert.equal(monitor.getActiveTurnId(), "turn-B");

    // 注入无时间戳及较早 startedAt 的迟到旧回合 A 快照（turn-A 未进 endedTurnIds）
    monitor.setActiveAgent("main-1", { status: "running", activeTurn: { turnId: "turn-A" } });
    assert.equal(monitor.getSnapshot().activeTurnId, "turn-B");
    assert.equal(monitor.getActiveTurnId(), "turn-B");

    monitor.setActiveAgent("main-1", {
      status: "running",
      activeTurn: { turnId: "turn-A", startedAt: "2026-11-29T08:54:00.000Z" },
    });
    assert.equal(monitor.getSnapshot().activeTurnId, "turn-B");
    assert.equal(monitor.getActiveTurnId(), "turn-B");

    initialRefetch.resolve({ epoch: "epoch-1", agent: null, entries: [] });
    await flushMicrotasks();
    assert.equal(monitor.getSnapshot().activeTurnId, "turn-B");
    assert.equal(monitor.getActiveTurnId(), "turn-B");
  } finally {
    monitor.dispose();
  }
});

test("TC-SD001-20 (1/2): 子 Agent 规则命中(停滞/重复失败/打转/5s定时重算)与触发子 Agent trigger-steer", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"], now: 1_796_000_000_000 });
  let nowMs = 1_796_000_000_000;

  // 原因：构造主会话及 3 类直属子 Agent（停滞、重复失败、打转）+ 非法/非运行排除子 Agent；业务背景：验证子 Agent 跑全量 HUD 规则且豁免/过滤一致；影响范围：SessionTimelineMonitor 子槽。
  const mock = createMockMonitorClient({
    refetchImpl: async (agentId) => {
      if (agentId === "child-loop") {
        return {
          epoch: "ep-loop",
          agent: { status: "running", activeTurn: { turnId: "sub-turn-1" }, updatedAt: new Date(nowMs).toISOString() },
          entries: [
            { turnId: "sub-turn-1", timestamp: nowMs - 4_000, item: makeToolCallItem("l1", "read", "completed", { filePath: "x.ts" }) },
            { turnId: "sub-turn-1", timestamp: nowMs - 3_000, item: makeToolCallItem("l2", "read", "completed", { filePath: "x.ts" }) },
            { turnId: "sub-turn-1", timestamp: nowMs - 2_000, item: makeToolCallItem("l3", "read", "completed", { filePath: "x.ts" }) },
            { turnId: "sub-turn-1", timestamp: nowMs - 1_000, item: makeToolCallItem("l4", "read", "completed", { filePath: "x.ts" }) },
          ],
        };
      }
      if (agentId === "child-fail") {
        return {
          epoch: "ep-fail",
          agent: { status: "running", activeTurn: { turnId: "sub-turn-2" }, updatedAt: new Date(nowMs).toISOString() },
          entries: [
            { turnId: "sub-turn-2", timestamp: nowMs - 5_000, item: makeToolCallItem("f1", "shell", "failed", { command: "npm test", error: "fail 1" }) },
            { turnId: "sub-turn-2", timestamp: nowMs - 2_000, item: makeToolCallItem("f2", "shell", "failed", { command: "npm test", error: "fail 2" }) },
          ],
        };
      }
      return { epoch: "ep-1", entries: [] };
    },
    rpcImpl: async (method, input) => {
      if (method === getHudStateRpc.name) {
        return {
          ok: true,
          code: "OK",
          message: "ok",
          state: {
            agentId: (input as { agentId: string }).agentId,
            summary: null,
            summaryRunning: false,
            autoSteer: { turnId: null, count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
            subagentSummaries: {
              "child-loop": {
                agentId: "child-loop",
                summaryRunning: false,
                summary: {
                  goal: "读取配置",
                  progressCurrent: "检查 x.ts",
                  reviewFindings: [],
                  runner: "pi",
                  model: "magpie/group/normal",
                  updatedAt: new Date(nowMs).toISOString(),
                },
              },
            },
          },
        };
      }
      if (method === triggerSteerRpc.name) {
        return {
          ok: true,
          code: "OK",
          message: "已发送手动纠偏指令",
          autoSteer: { turnId: (input as { expectedTurnId: string }).expectedTurnId, count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
        };
      }
      throw new Error(`unexpected rpc ${method}`);
    },
  });

  const monitor = new SessionTimelineMonitor({
    client: mock.client,
    now: () => nowMs,
    pollIntervalMs: 5_000,
    remotePollIntervalMs: 0,
  });

  try {
    monitor.setActiveAgent("main-1", {
      status: "running",
      updatedAt: new Date(nowMs).toISOString(),
      activeTurn: { turnId: "main-turn-1" },
      activeSubagents: [
        { id: "child-loop", status: "running", updatedAt: new Date(nowMs).toISOString(), activeTurn: { turnId: "sub-turn-1" } },
        { id: "child-fail", status: "running", updatedAt: new Date(nowMs).toISOString(), activeTurn: { turnId: "sub-turn-2" } },
        { id: "child-stuck", status: "running", updatedAt: new Date(nowMs - 595_000).toISOString(), lastActivityAt: nowMs - 595_000, activeTurn: { turnId: "sub-turn-3" } },
        { id: "child-idle", status: "idle", updatedAt: new Date(nowMs).toISOString() },
        { id: "child-bg", status: "running", background: true, updatedAt: new Date(nowMs).toISOString() },
        { id: "child-arch", status: "running", archivedAt: "2026-11-29T00:00:00.000Z", updatedAt: new Date(nowMs).toISOString() },
      ],
    });
    await flushMicrotasks();

    // 原因：仅 running/initializing 且非后台未归档子 Agent 建立订阅与 refetch；业务背景：避免无效订阅消耗资源；影响范围：subMonitors 过滤。
    assert.equal(mock.getRefetchCalls("child-loop"), 1);
    assert.equal(mock.getRefetchCalls("child-fail"), 1);
    assert.equal(mock.getRefetchCalls("child-stuck"), 1);
    assert.equal(mock.getRefetchCalls("child-idle"), 0);
    assert.equal(mock.getRefetchCalls("child-bg"), 0);
    assert.equal(mock.getRefetchCalls("child-arch"), 0);

    const snap1 = monitor.getSnapshot();
    const loopEval = snap1.subagentEvaluations["child-loop"]?.evaluation;
    const failEval = snap1.subagentEvaluations["child-fail"]?.evaluation;
    const stuckEval1 = snap1.subagentEvaluations["child-stuck"]?.evaluation;
    assert.ok(loopEval?.liveIssues.some((i) => i.kind === "looping"));
    assert.ok(failEval?.liveIssues.some((i) => i.kind === "repeat_fail"));
    assert.equal(stuckEval1?.liveIssues.some((i) => i.kind === "stuck"), false);
    assert.ok(snap1.remoteState?.subagentSummaries?.["child-loop"]?.summary?.progressCurrent?.includes("x.ts"));

    // 原因：推进 5s 定时器跨越 600s 停滞阈值，验证 ruleTimer 一并重算子 Agent 且不因主会话有其他运行子 Agent 而被抑制；业务背景：activeSubagents 传 []；影响范围：5s 重算与停滞规则。
    nowMs += 5_000;
    t.mock.timers.tick(5_000);
    const snap2 = monitor.getSnapshot();
    const stuckEval2 = snap2.subagentEvaluations["child-stuck"]?.evaluation;
    assert.ok(stuckEval2?.liveIssues.some((i) => i.kind === "stuck"));

    // 原因：调用 triggerSteer 目标传子 agentId 与子回合 ID，验证直接走 trigger-steer RPC 且不校验 activeAgentId 拒绝；业务背景：行内手动 Steer 复用 RPC 通道；影响范围：triggerSteer。
    const loopIssueKey = loopEval!.liveIssues[0]!.key;
    const steerRes = await monitor.triggerSteer("child-loop", "sub-turn-1", loopIssueKey);
    assert.equal(steerRes?.ok, true);
    const steerCall = mock.rpcCalls.find((c) => c.method === triggerSteerRpc.name);
    assert.deepEqual(steerCall?.input, {
      agentId: "child-loop",
      expectedTurnId: "sub-turn-1",
      issueKey: loopIssueKey,
    });
  } finally {
    monitor.dispose();
  }
});

test("TC-SD001-20 (2/2): 子 Agent 结束释放订阅保留结果，切换主会话清空且丢弃旧子订阅迟到回包", async () => {
  const nowMs = 1_796_000_000_000;
  const childADeferred = createDeferred<MonitorTimelineRefetchResult>();
  const childBEndDeferred = createDeferred<MonitorTimelineRefetchResult>();
  let childBRefetchCount = 0;

  // 原因：注入受控 deferred 模拟子 Agent 结束后迟到 refetch 与主会话切换后旧子订阅迟到回包；业务背景：防跨代次错写与订阅泄漏；影响范围：SessionTimelineMonitor slotGeneration。
  const mock = createMockMonitorClient({
    refetchImpl: async (agentId) => {
      if (agentId === "child-A") {
        return childADeferred.promise;
      }
      if (agentId === "child-B") {
        childBRefetchCount += 1;
        if (childBRefetchCount === 1) {
          return {
            epoch: "ep-b",
            agent: { status: "running", activeTurn: { turnId: "tb-1" }, updatedAt: new Date(nowMs).toISOString() },
            entries: [
              { turnId: "tb-1", timestamp: nowMs - 4_000, item: makeToolCallItem("b1", "read", "completed", { filePath: "b.ts" }) },
              { turnId: "tb-1", timestamp: nowMs - 3_000, item: makeToolCallItem("b2", "read", "completed", { filePath: "b.ts" }) },
              { turnId: "tb-1", timestamp: nowMs - 2_000, item: makeToolCallItem("b3", "read", "completed", { filePath: "b.ts" }) },
              { turnId: "tb-1", timestamp: nowMs - 1_000, item: makeToolCallItem("b4", "read", "completed", { filePath: "b.ts" }) },
            ],
          };
        }
        return childBEndDeferred.promise;
      }
      return { epoch: "ep-main", entries: [] };
    },
  });

  const monitor = new SessionTimelineMonitor({
    client: mock.client,
    now: () => nowMs,
    pollIntervalMs: 0,
    remotePollIntervalMs: 0,
  });

  try {
    monitor.setActiveAgent("main-1", {
      status: "running",
      updatedAt: new Date(nowMs).toISOString(),
      activeSubagents: [
        { id: "child-A", status: "running", updatedAt: new Date(nowMs).toISOString(), activeTurn: { turnId: "ta-1" } },
        { id: "child-B", status: "running", updatedAt: new Date(nowMs).toISOString(), activeTurn: { turnId: "tb-1" } },
      ],
    });
    await flushMicrotasks();

    // child-B 首次 refetch 完成，命中打转
    assert.ok(monitor.getSnapshot().subagentEvaluations["child-B"]?.evaluation?.liveIssues.some((i) => i.kind === "looping"));

    // 原因：child-B 状态转为 idle 结束时必须立即释放订阅并保留最后一次告警结果；业务背景：停止无意义流订阅同时不丢失排障现场；影响范围：syncSubagentMonitors。
    monitor.updateAgentMeta("main-1", {
      status: "running",
      updatedAt: new Date(nowMs).toISOString(),
      activeSubagents: [
        { id: "child-A", status: "running", updatedAt: new Date(nowMs).toISOString(), activeTurn: { turnId: "ta-1" } },
        { id: "child-B", status: "idle", updatedAt: new Date(nowMs).toISOString(), activeTurn: null },
      ],
    });
    assert.equal(mock.getUnsubscribeCount("child-B"), 1);
    assert.ok(monitor.getSnapshot().subagentEvaluations["child-B"]?.evaluation?.liveIssues.some((i) => i.kind === "looping"));

    // 结束后旧 stream 事件也应被丢弃
    mock.emitStream("child-B", {
      agentId: "child-B",
      timestamp: nowMs + 1_000,
      epoch: "ep-b",
      event: { type: "timeline", turnId: "tb-1", item: makeToolCallItem("b5", "shell", "running", { command: "ls" }) },
    });
    assert.equal(monitor.getSnapshot().subagentEvaluations["child-B"]?.lastTimelineCount, 4);

    // 原因：主会话从 main-1 切至 main-2 时清空全部 subagentEvaluations 与释放 child-A 订阅；业务背景：切换会话绝对隔离；影响范围：setActiveAgent。
    monitor.setActiveAgent("main-2", { status: "idle", activeSubagents: [] });
    assert.equal(mock.getUnsubscribeCount("child-A"), 1);
    assert.deepEqual(monitor.getSnapshot().subagentEvaluations, {});

    // 原因：main-1 的 child-A 迟到 refetch 返回后必须被 sessionGeneration 丢弃；业务背景：禁止旧会话子订阅写入新主会话；影响范围：runSubagentRefetch。
    childADeferred.resolve({
      epoch: "ep-a",
      entries: [
        { turnId: "ta-1", timestamp: nowMs - 4_000, item: makeToolCallItem("a1", "read", "completed", { filePath: "a.ts" }) },
        { turnId: "ta-1", timestamp: nowMs - 3_000, item: makeToolCallItem("a2", "read", "completed", { filePath: "a.ts" }) },
        { turnId: "ta-1", timestamp: nowMs - 2_000, item: makeToolCallItem("a3", "read", "completed", { filePath: "a.ts" }) },
        { turnId: "ta-1", timestamp: nowMs - 1_000, item: makeToolCallItem("a4", "read", "completed", { filePath: "a.ts" }) },
      ],
    });
    await flushMicrotasks();
    assert.deepEqual(monitor.getSnapshot().subagentEvaluations, {});
  } finally {
    monitor.dispose();
  }
});

test("CR P1-1 (3): 子槽收到权威 turn_completed 时先释放订阅并保留最后一次 stuck 评估结果", async () => {
  const nowMs = 1_796_000_000_000;
  // 原因：在 TDD RED 阶段复现子槽权威回合结束时先释放订阅并保留末次 stuck 结果的期望行为；业务背景：CR P1-1 第 3 项；影响范围：handleSlotStreamMessage。
  const mock = createMockMonitorClient({
    refetchImpl: async (agentId) => {
      if (agentId === "child-stuck") {
        return {
          epoch: "ep-stuck",
          agent: {
            status: "running",
            activeTurn: { turnId: "sub-turn-1" },
            updatedAt: new Date(nowMs - 605_000).toISOString(),
            lastActivityAt: new Date(nowMs - 605_000).toISOString(),
          },
          entries: [],
        };
      }
      return { epoch: "ep-main", entries: [] };
    },
  });

  const monitor = new SessionTimelineMonitor({
    client: mock.client,
    now: () => nowMs,
    pollIntervalMs: 0,
    remotePollIntervalMs: 0,
  });

  try {
    monitor.setActiveAgent("main-1", {
      status: "running",
      updatedAt: new Date(nowMs).toISOString(),
      activeTurn: { turnId: "main-turn-1" },
      activeSubagents: [
        {
          id: "child-stuck",
          status: "running",
          updatedAt: new Date(nowMs - 605_000).toISOString(),
          lastActivityAt: nowMs - 605_000,
          activeTurn: { turnId: "sub-turn-1" },
        },
      ],
    });
    await flushMicrotasks();

    const beforeEnd = monitor.getSnapshot().subagentEvaluations["child-stuck"];
    assert.ok(beforeEnd?.evaluation?.liveIssues.some((i) => i.kind === "stuck"));
    assert.equal(beforeEnd?.activeTurnId, "sub-turn-1");
    assert.equal(mock.getUnsubscribeCount("child-stuck"), 0);

    // 未收到 idle upsert 前先收到权威 turn_completed：必须立即释放订阅，并保留末次 stuck 评估
    mock.emitStream("child-stuck", {
      agentId: "child-stuck",
      timestamp: nowMs + 1_000,
      epoch: "ep-stuck",
      event: { type: "turn_completed", turnId: "sub-turn-1" },
    });

    assert.equal(mock.getUnsubscribeCount("child-stuck"), 1);
    const afterEnd = monitor.getSnapshot().subagentEvaluations["child-stuck"];
    assert.equal(afterEnd?.activeTurnId, null);
    assert.ok(afterEnd?.evaluation?.liveIssues.some((i) => i.kind === "stuck"));

    // 释放订阅后同子槽迟到事件应被彻底丢弃
    mock.emitStream("child-stuck", {
      agentId: "child-stuck",
      timestamp: nowMs + 2_000,
      epoch: "ep-stuck",
      event: { type: "timeline", turnId: "sub-turn-1", item: makeToolCallItem("s1", "read", "completed") },
    });
    assert.equal(monitor.getSnapshot().subagentEvaluations["child-stuck"]?.lastTimelineCount, 0);
  } finally {
    monitor.dispose();
  }
});

test("CR P1-1/P2 (4): 子槽停/重启后 triggerSteer 迟到回包被代次守卫丢弃且主摘要刷新保留 subagentSummaries", async () => {
  const nowMs = 1_796_000_000_000;
  const steer1Deferred = createDeferred<{
    ok: false;
    code: "STALE_TURN";
    message: string;
  }>();
  const steer2Deferred = createDeferred<{
    ok: true;
    code: "OK";
    message: string;
    autoSteer: { turnId: string; count: number; maxPerTurn: 2; lastSteerAt: null; lastIssueKey: null };
  }>();
  let steerCallIdx = 0;

  // 原因：在 TDD RED 阶段覆盖子槽停/重启后迟到 triggerSteer 回包隔离与主摘要刷新保留子摘要字段；业务背景：CR P2 第 4 项；影响范围：triggerSteer 与 refreshSummary。
  const mock = createMockMonitorClient({
    refetchImpl: async (agentId) => {
      if (agentId === "child-1") {
        return {
          epoch: "ep-child",
          agent: { status: "running", activeTurn: { turnId: "sub-t1" }, updatedAt: new Date(nowMs).toISOString() },
          entries: [
            { turnId: "sub-t1", timestamp: nowMs - 4_000, item: makeToolCallItem("c1", "read", "completed", { filePath: "a.ts" }) },
            { turnId: "sub-t1", timestamp: nowMs - 3_000, item: makeToolCallItem("c2", "read", "completed", { filePath: "a.ts" }) },
            { turnId: "sub-t1", timestamp: nowMs - 2_000, item: makeToolCallItem("c3", "read", "completed", { filePath: "a.ts" }) },
            { turnId: "sub-t1", timestamp: nowMs - 1_000, item: makeToolCallItem("c4", "read", "completed", { filePath: "a.ts" }) },
          ],
        };
      }
      return { epoch: "ep-main", entries: [] };
    },
    rpcImpl: async (method, input) => {
      if (method === getHudStateRpc.name) {
        return {
          ok: true,
          code: "OK",
          message: "ok",
          state: {
            agentId: (input as { agentId: string }).agentId,
            summary: null,
            summaryRunning: false,
            autoSteer: { turnId: null, count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
            subagentSummaries: {
              "child-1": {
                agentId: "child-1",
                summaryRunning: false,
                summary: {
                  goal: "子任务目标",
                  progressCurrent: "执行中",
                  reviewFindings: [],
                  runner: "pi",
                  model: "magpie/group/normal",
                  updatedAt: new Date(nowMs).toISOString(),
                },
              },
            },
          },
        };
      }
      if (method === refreshSummaryRpc.name) {
        return {
          ok: true,
          code: "OK",
          message: "ok",
          state: {
            agentId: (input as { agentId: string }).agentId,
            summary: {
              goal: "主会话新摘要",
              progressCurrent: "继续汇总",
              reviewFindings: [],
              runner: "pi",
              model: "magpie/group/normal",
              updatedAt: new Date(nowMs + 5_000).toISOString(),
            },
            summaryRunning: false,
            autoSteer: { turnId: null, count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
          },
        };
      }
      if (method === triggerSteerRpc.name) {
        steerCallIdx += 1;
        return steerCallIdx === 1 ? steer1Deferred.promise : steer2Deferred.promise;
      }
      throw new Error(`unexpected rpc ${method}`);
    },
  });

  const monitor = new SessionTimelineMonitor({
    client: mock.client,
    now: () => nowMs,
    pollIntervalMs: 0,
    remotePollIntervalMs: 0,
  });

  try {
    monitor.setActiveAgent("main-1", {
      status: "running",
      updatedAt: new Date(nowMs).toISOString(),
      activeSubagents: [
        { id: "child-1", status: "running", updatedAt: new Date(nowMs).toISOString(), activeTurn: { turnId: "sub-t1" } },
      ],
    });
    await flushMicrotasks();

    // 1) 主摘要刷新响应不含 subagentSummaries 时，不得抹除既有 subagentSummaries
    const refreshRes = await monitor.refreshSummary("main-1");
    assert.equal(refreshRes?.ok, true);
    assert.equal(monitor.getSnapshot().remoteState?.summary?.goal, "主会话新摘要");
    assert.equal(monitor.getSnapshot().remoteState?.subagentSummaries?.["child-1"]?.summary?.goal, "子任务目标");

    // 2) 子槽发起 triggerSteer 后停止，再重启并再次发起 triggerSteer，旧回包迟到必须被丢弃
    const p1 = monitor.triggerSteer("child-1", "sub-t1", "looping:same:x");
    assert.equal(monitor.getSnapshot().subagentEvaluations["child-1"]?.steerPending, true);

    mock.emitStream("child-1", {
      agentId: "child-1",
      timestamp: nowMs + 1_000,
      epoch: "ep-child",
      event: { type: "turn_completed", turnId: "sub-t1" },
    });
    assert.equal(monitor.getSnapshot().subagentEvaluations["child-1"]?.steerPending, false);

    // 停止态期间或重启后先起新 steer，旧请求迟到返回错误不能污染当前槽
    monitor.updateAgentMeta("main-1", {
      status: "running",
      updatedAt: new Date(nowMs + 2_000).toISOString(),
      activeSubagents: [
        { id: "child-1", status: "running", updatedAt: new Date(nowMs + 2_000).toISOString(), activeTurn: { turnId: "sub-t2" } },
      ],
    });
    await flushMicrotasks();

    const p2 = monitor.triggerSteer("child-1", "sub-t2", "looping:same:x");
    assert.equal(monitor.getSnapshot().subagentEvaluations["child-1"]?.steerPending, true);

    steer1Deferred.resolve({
      ok: false,
      code: "STALE_TURN",
      message: "OLD_STEER_ERROR_SHOULD_BE_DROPPED",
    });
    assert.equal(await p1, null);
    assert.equal(monitor.getSnapshot().subagentEvaluations["child-1"]?.steerPending, true);
    assert.equal(monitor.getSnapshot().subagentEvaluations["child-1"]?.steerError, null);

    steer2Deferred.resolve({
      ok: true,
      code: "OK",
      message: "ok",
      autoSteer: { turnId: "sub-t2", count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
    });
    const res2 = await p2;
    assert.equal(res2?.ok, true);
    assert.equal(monitor.getSnapshot().subagentEvaluations["child-1"]?.steerPending, false);
    assert.equal(monitor.getSnapshot().subagentEvaluations["child-1"]?.steerError, null);
  } finally {
    monitor.dispose();
  }
});

test("CR P1-1 残留: 子槽 turn_completed(A) 后列表仍携带旧 running/A 快照不得二次订阅，idle 保留末次 stuck，新回合 B 正常重启订阅", async () => {
  const nowMs = 1_796_000_000_000;
  let childRefetchSeq = 0;

  // 原因：在 TDD RED 阶段精准复现子槽回合 A 结束后主会话列表 upsert 仍携带旧 running/A 导致二次订阅与 idle 补拉清空 stuck 的问题；业务背景：CR P1-1 残留收口；影响范围：syncSubagentMonitors。
  const mock = createMockMonitorClient({
    refetchImpl: async (agentId) => {
      if (agentId === "child-stuck") {
        childRefetchSeq += 1;
        if (childRefetchSeq === 1) {
          return {
            epoch: "ep-stuck",
            agent: {
              status: "running",
              activeTurn: { turnId: "A" },
              updatedAt: new Date(nowMs - 605_000).toISOString(),
              lastActivityAt: new Date(nowMs - 605_000).toISOString(),
            },
            entries: [],
          };
        }
        return {
          epoch: "ep-stuck",
          agent: {
            status: "running",
            activeTurn: { turnId: "B" },
            updatedAt: new Date(nowMs + 4_000).toISOString(),
            lastActivityAt: new Date(nowMs + 4_000).toISOString(),
          },
          entries: [],
        };
      }
      return { epoch: "ep-main", entries: [] };
    },
  });

  const monitor = new SessionTimelineMonitor({
    client: mock.client,
    now: () => nowMs,
    pollIntervalMs: 0,
    remotePollIntervalMs: 0,
  });

  try {
    monitor.setActiveAgent("main-1", {
      status: "running",
      updatedAt: new Date(nowMs).toISOString(),
      activeTurn: { turnId: "main-turn-1" },
      activeSubagents: [
        {
          id: "child-stuck",
          status: "running",
          updatedAt: new Date(nowMs - 605_000).toISOString(),
          lastActivityAt: nowMs - 605_000,
          activeTurn: { turnId: "A" },
        },
      ],
    });
    await flushMicrotasks();

    assert.equal(mock.getSubscribeCalls("child-stuck"), 1);
    assert.ok(monitor.getSnapshot().subagentEvaluations["child-stuck"]?.evaluation?.liveIssues.some((i) => i.kind === "stuck"));

    // 收到权威 turn_completed(A)：释放订阅并保留 stuck
    mock.emitStream("child-stuck", {
      agentId: "child-stuck",
      timestamp: nowMs + 1_000,
      epoch: "ep-stuck",
      event: { type: "turn_completed", turnId: "A" },
    });
    assert.equal(mock.getUnsubscribeCount("child-stuck"), 1);
    assert.ok(monitor.getSnapshot().subagentEvaluations["child-stuck"]?.evaluation?.liveIssues.some((i) => i.kind === "stuck"));

    // 主会话列表更新仍携带陈旧的 running + activeTurn.turnId === "A"：不得第 2 次订阅，且 stuck 必须保留
    monitor.updateAgentMeta("main-1", {
      status: "running",
      updatedAt: new Date(nowMs + 2_000).toISOString(),
      activeSubagents: [
        {
          id: "child-stuck",
          status: "running",
          updatedAt: new Date(nowMs - 605_000).toISOString(),
          lastActivityAt: nowMs - 605_000,
          activeTurn: { turnId: "A" },
        },
      ],
    });
    await flushMicrotasks();

    assert.equal(mock.getSubscribeCalls("child-stuck"), 1, "陈旧 running/A 快照不得触发第 2 次订阅");
    assert.equal(mock.getRefetchCalls("child-stuck"), 1, "陈旧 running/A 快照不得触发第 2 次 refetch");
    assert.ok(
      monitor.getSnapshot().subagentEvaluations["child-stuck"]?.evaluation?.liveIssues.some((i) => i.kind === "stuck"),
      "陈旧 running/A 快照到达后末次 stuck 评估必须保留",
    );

    // 随后列表推送 idle：末次 stuck 仍保留
    monitor.updateAgentMeta("main-1", {
      status: "running",
      updatedAt: new Date(nowMs + 3_000).toISOString(),
      activeSubagents: [
        {
          id: "child-stuck",
          status: "idle",
          updatedAt: new Date(nowMs + 3_000).toISOString(),
          activeTurn: null,
        },
      ],
    });
    await flushMicrotasks();
    assert.equal(mock.getSubscribeCalls("child-stuck"), 1);
    assert.ok(
      monitor.getSnapshot().subagentEvaluations["child-stuck"]?.evaluation?.liveIssues.some((i) => i.kind === "stuck"),
      "idle 快照到达后末次 stuck 评估仍须保留",
    );

    // 推进到全新未结束回合 B：正常重启订阅
    monitor.updateAgentMeta("main-1", {
      status: "running",
      updatedAt: new Date(nowMs + 4_000).toISOString(),
      activeSubagents: [
        {
          id: "child-stuck",
          status: "running",
          updatedAt: new Date(nowMs + 4_000).toISOString(),
          activeTurn: { turnId: "B" },
        },
      ],
    });
    await flushMicrotasks();
    assert.equal(mock.getSubscribeCalls("child-stuck"), 2, "新回合 B 必须正常重启订阅");
    assert.equal(monitor.getSnapshot().subagentEvaluations["child-stuck"]?.activeTurnId, "B");
  } finally {
    monitor.dispose();
  }
});

test("CR P1-2 残留: 子槽旧回合 turn-old 两次失败、当前活跃回合 turn-new 无失败时不生成 repeat_fail，跨回合 todo 漂移仍检出", async () => {
  const nowMs = 1_796_000_000_000;

  // 原因：在 TDD RED 阶段精准复现子槽 turn-old 有两次工具失败而 turn-new 无失败时客户端仍报 repeat_fail（与服务端 triggerManualSteer NO_ACTIVE_ISSUE 失配）；业务背景：CR P1-2 残留收口；影响范围：timeline-monitor.ts。
  const mock = createMockMonitorClient({
    refetchImpl: async (agentId) => {
      if (agentId === "child-old-fail") {
        return {
          epoch: "ep-fail",
          agent: {
            status: "running",
            activeTurn: { turnId: "turn-new" },
            updatedAt: new Date(nowMs).toISOString(),
          },
          entries: [
            {
              turnId: "turn-old",
              timestamp: nowMs - 60_000,
              item: makeToolCallItem("old-1", "shell", "failed", { command: "npm test", error: "exit 1" }),
            },
            {
              turnId: "turn-old",
              timestamp: nowMs - 50_000,
              item: makeToolCallItem("old-2", "shell", "failed", { command: "npm test", error: "exit 1" }),
            },
            {
              turnId: "turn-new",
              timestamp: nowMs - 2_000,
              item: makeToolCallItem("new-1", "read", "completed", { filePath: "src/ok.ts" }),
            },
          ],
        };
      }
      if (agentId === "child-cross-todo") {
        return {
          epoch: "ep-todo",
          agent: {
            status: "running",
            activeTurn: { turnId: "turn-new" },
            updatedAt: new Date(nowMs).toISOString(),
          },
          entries: [
            {
              turnId: "turn-old",
              timestamp: nowMs - 60_000,
              item: {
                type: "todo",
                items: [{ text: "修复登录鉴权", completed: false, status: "in_progress", activeForm: "修复登录鉴权" }],
              } as AgentTimelineItem,
            },
            {
              turnId: "turn-new",
              timestamp: nowMs - 2_000,
              item: makeToolCallItem("new-css", "read", "completed", { filePath: "/styles/theme.css" }),
            },
          ],
        };
      }
      return { epoch: "ep-main", entries: [] };
    },
  });

  const monitor = new SessionTimelineMonitor({
    client: mock.client,
    now: () => nowMs,
    pollIntervalMs: 0,
    remotePollIntervalMs: 0,
  });

  try {
    monitor.setActiveAgent("main-1", {
      status: "running",
      updatedAt: new Date(nowMs).toISOString(),
      activeTurn: { turnId: "main-turn-1" },
      activeSubagents: [
        { id: "child-old-fail", status: "running", updatedAt: new Date(nowMs).toISOString(), activeTurn: { turnId: "turn-new" } },
        { id: "child-cross-todo", status: "running", updatedAt: new Date(nowMs).toISOString(), activeTurn: { turnId: "turn-new" } },
      ],
    });
    await flushMicrotasks();

    const oldFailEval = monitor.getSnapshot().subagentEvaluations["child-old-fail"]?.evaluation;
    assert.ok(oldFailEval);
    assert.equal(
      oldFailEval.liveIssues.some((i) => i.kind === "repeat_fail"),
      false,
      "旧回合 turn-old 的两次失败不得泄漏到活跃回合 turn-new 产生可点击 Steer 的 repeat_fail",
    );
    assert.equal(oldFailEval.activeHighIssues.length, 0);

    const crossTodoEval = monitor.getSnapshot().subagentEvaluations["child-cross-todo"]?.evaluation;
    assert.ok(crossTodoEval);
    assert.equal(
      crossTodoEval.liveIssues.some((i) => i.kind === "todo_drift"),
      true,
      "跨回合 todo 漂移在活跃回合 turn-new 仍须被客户端与服务端一致检出",
    );
  } finally {
    monitor.dispose();
  }
});

test("CR P1-1 回归: refreshSummary 仅返回摘要字段时不抹除已建立账本能力，triggerSteer 仍携带 ledgerEpoch requestId；未知能力绝不降级 legacy", async () => {
  resetSteerAndArchiveLocksForTest();
  let nowMs = 1_764_652_800_000;
  const ledgerEpoch = "ep_aabbccddeeff";
  let hudOk = true;
  let summaryExplicitLegacy = false;
  const triggerInputs: Array<Record<string, unknown>> = [];

  const mock = createMockMonitorClient({
    refetchImpl: async () => ({
      epoch: "ep-p1-1",
      agent: { status: "running", activeTurn: { turnId: "turn-1" } },
      entries: [],
    }),
    rpcImpl: async (method, input) => {
      if (method === getHudStateRpc.name) {
        if (!hudOk) {
          return { ok: false, code: "INVALID_TARGET", message: "unavailable", state: null };
        }
        return {
          ok: true,
          code: "OK",
          message: "ok",
          supportsRequestLedger: true,
          ledgerEpoch,
          state: {
            agentId: "main-p1-1",
            summary: null,
            summaryRunning: false,
            autoSteer: { turnId: null, count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
            supportsRequestLedger: true,
            ledgerEpoch,
          },
        };
      }
      if (method === refreshSummaryRpc.name) {
        return {
          ok: true,
          code: "OK",
          message: "ok",
          state: {
            agentId: "main-p1-1",
            summary: {
              goal: "完成 CR 修复",
              progress_done: "已阅读",
              progress_current: "改码中",
              blocked: null,
              updatedAt: nowMs,
            },
            summaryRunning: false,
            autoSteer: { turnId: null, count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
            ...(summaryExplicitLegacy ? { supportsRequestLedger: false } : {}),
          },
        };
      }
      if (method === triggerSteerRpc.name) {
        const req = input as Record<string, unknown>;
        triggerInputs.push(req);
        return {
          ok: true,
          code: "OK",
          message: "sent",
          ...(typeof req.requestId === "string"
            ? { requestId: req.requestId, replayed: false, executed: true, outcome: "sent" }
            : {}),
          autoSteer: { turnId: "turn-1", count: 1, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
        };
      }
      throw new Error(`unexpected rpc ${method}`);
    },
  });

  const monitor = new SessionTimelineMonitor({
    client: mock.client,
    hostId: "H-P1-1",
    now: () => nowMs,
    pollIntervalMs: 0,
    remotePollIntervalMs: 0,
  });

  try {
    // 1) 未获知账本能力（hudOk=false 维持 unknown）时，triggerSteer 禁止降级为无 requestId 的 legacy 请求
    hudOk = false;
    monitor.setActiveAgent("main-p1-1", { status: "running", activeTurn: { turnId: "turn-1" } });
    await flushMicrotasks();
    const blockedUnknown = await monitor.triggerSteer("main-p1-1", "turn-1", "looping:same:k1");
    assert.equal(blockedUnknown, null);
    assert.equal(triggerInputs.length, 0);
    assert.equal(monitor.getSnapshot().steerPending, false);
    assert.ok(monitor.getSnapshot().steerError);

    // 2) 建立账本能力后执行仅含摘要字段的 refreshSummary，仍保留 ledgerEpoch 并携带结构化 requestId
    hudOk = true;
    nowMs += 1_000;
    await monitor.refreshSummary("main-p1-1");
    // 先切走再切回以触发 getHudState 获取账本能力，再刷新仅摘要字段的 refreshSummary
    monitor.setActiveAgent("other-p1-1", { status: "running", activeTurn: { turnId: "turn-x" } });
    monitor.setActiveAgent("main-p1-1", { status: "running", activeTurn: { turnId: "turn-1" } });
    await flushMicrotasks();

    const summaryRes = await monitor.refreshSummary("main-p1-1");
    assert.equal(summaryRes?.ok, true);
    assert.equal(monitor.getSnapshot().remoteState?.supportsRequestLedger, true);
    assert.equal(monitor.getSnapshot().remoteState?.ledgerEpoch, ledgerEpoch);

    const steerRes = await monitor.triggerSteer("main-p1-1", "turn-1", "looping:same:k1");
    assert.equal(steerRes?.ok, true);
    assert.equal(triggerInputs.length, 1);
    const reqId = triggerInputs[0]?.requestId;
    assert.equal(typeof reqId, "string");
    assert.ok(LEDGER_EPOCH_RE.test(ledgerEpoch));
    assert.match(String(reqId), new RegExp(`^steer_${ledgerEpoch}_`));

    // 3) 仅当 refreshSummary 显式声明 supportsRequestLedger === false 时才降级为 legacy
    summaryExplicitLegacy = true;
    await monitor.refreshSummary("main-p1-1");
    const legacyRes = await monitor.triggerSteer("main-p1-1", "turn-2", "looping:same:k2");
    assert.equal(legacyRes?.ok, true);
    assert.equal(triggerInputs.length, 2);
    assert.equal(triggerInputs[1]?.requestId, undefined);
  } finally {
    monitor.dispose();
    resetSteerAndArchiveLocksForTest();
  }
});

test("Plan A 项 1 回归: 服务端冷却拒绝后同回合原告警冷却期内（含换 issueKey）拦截，冷却到期后原回合原 issueKey 恢复可发", async () => {
  resetSteerAndArchiveLocksForTest();
  let nowMs = 1_764_652_800_000;
  const ledgerEpoch = "ep_aabbccddeeff";
  const triggerInputs: Array<Record<string, unknown>> = [];

  const mock = createMockMonitorClient({
    refetchImpl: async () => ({
      epoch: "ep-cooldown-1",
      agent: { status: "running", activeTurn: { turnId: "turn-cd-1" } },
      entries: [],
    }),
    rpcImpl: async (method, input) => {
      if (method === getHudStateRpc.name) {
        return {
          ok: true,
          code: "OK",
          message: "ok",
          supportsRequestLedger: true,
          ledgerEpoch,
          state: {
            agentId: "main-cd-1",
            summary: null,
            summaryRunning: false,
            autoSteer: { turnId: "turn-cd-1", count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
            supportsRequestLedger: true,
            ledgerEpoch,
          },
        };
      }
      if (method === triggerSteerRpc.name) {
        const req = input as Record<string, unknown>;
        triggerInputs.push(req);
        if (triggerInputs.length === 1) {
          return {
            ok: false,
            code: "NO_ACTIVE_ISSUE",
            message: "当前目标同回合处于 Steer 冷却期内（剩余约 300s），暂不允许重复纠偏",
            requestId: String(req.requestId),
            replayed: false,
            executed: false,
            outcome: "rejected_pre_send",
            retryAfterMs: 300_000,
          };
        }
        return {
          ok: true,
          code: "OK",
          message: "sent",
          requestId: String(req.requestId),
          replayed: false,
          executed: true,
          outcome: "sent",
          autoSteer: {
            turnId: "turn-cd-1",
            count: 1,
            maxPerTurn: 2,
            lastSteerAt: new Date(nowMs).toISOString(),
            lastIssueKey: String(req.issueKey ?? "looping:same:k1"),
          },
        };
      }
      throw new Error(`unexpected rpc ${method}`);
    },
  });

  const monitor = new SessionTimelineMonitor({
    client: mock.client,
    hostId: "H-COOLDOWN-1",
    now: () => nowMs,
    pollIntervalMs: 0,
    remotePollIntervalMs: 0,
  });

  try {
    monitor.setActiveAgent("main-cd-1", { status: "running", activeTurn: { turnId: "turn-cd-1" } });
    await flushMicrotasks();

    const firstRes = await monitor.triggerSteer("main-cd-1", "turn-cd-1", "looping:same:k1");
    assert.equal(firstRes?.ok, false);
    assert.equal(triggerInputs.length, 1);

    // 冷却期内（+1_000ms）原 issueKey 与更换 issueKey 均不得发出写 RPC
    nowMs += 1_000;
    const blockedSame = await monitor.triggerSteer("main-cd-1", "turn-cd-1", "looping:same:k1");
    assert.equal(blockedSame, null);
    assert.equal(triggerInputs.length, 1);

    const blockedSwitchedIssue = await monitor.triggerSteer("main-cd-1", "turn-cd-1", "looping:same:k2");
    assert.equal(blockedSwitchedIssue, null);
    assert.equal(triggerInputs.length, 1);

    // 推进至冷却到期（+300_001ms），同回合与原 issueKey 恢复可发
    nowMs += 300_001;
    const retryRes = await monitor.triggerSteer("main-cd-1", "turn-cd-1", "looping:same:k1");
    assert.equal(retryRes?.ok, true);
    assert.equal(triggerInputs.length, 2);
  } finally {
    monitor.dispose();
    resetSteerAndArchiveLocksForTest();
  }
});

test("Plan A 项 3 回归: get-hud-state 返回 supportsRequestLedger=true 但缺合法 ledgerEpoch 时保持 unknown 不降级 legacy，triggerSteer 发出写 RPC 次数为 0", async () => {
  resetSteerAndArchiveLocksForTest();
  const nowMs = 1_764_652_800_000;
  let steerWriteRpcCount = 0;

  const mock = createMockMonitorClient({
    refetchImpl: async () => ({
      epoch: "ep-missing-ledger-epoch",
      agent: { status: "running", activeTurn: { turnId: "turn-1" } },
      entries: [],
    }),
    rpcImpl: async (method) => {
      if (method === getHudStateRpc.name) {
        return {
          ok: true,
          code: "OK",
          message: "ok",
          supportsRequestLedger: true,
          state: {
            agentId: "main-p1-1-miss",
            summary: null,
            summaryRunning: false,
            autoSteer: { turnId: null, count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
            supportsRequestLedger: true,
          },
        };
      }
      if (method === triggerSteerRpc.name) {
        steerWriteRpcCount += 1;
        return { ok: true, code: "OK", message: "unexpected" };
      }
      throw new Error(`unexpected rpc ${method}`);
    },
  });

  const monitor = new SessionTimelineMonitor({
    client: mock.client,
    hostId: "H-P1-1-MISS",
    now: () => nowMs,
    pollIntervalMs: 0,
    remotePollIntervalMs: 0,
  });

  try {
    monitor.setActiveAgent("main-p1-1-miss", { status: "running", activeTurn: { turnId: "turn-1" } });
    await flushMicrotasks();

    const blocked = await monitor.triggerSteer("main-p1-1-miss", "turn-1", "looping:same:k1");
    assert.equal(blocked, null);
    assert.equal(steerWriteRpcCount, 0, "supportsRequestLedger=true 且缺合法 ledgerEpoch 时严禁降级 legacy 发出写 RPC");
    assert.equal(monitor.getSnapshot().steerPending, false);
    assert.ok(monitor.getSnapshot().steerError);
  } finally {
    monitor.dispose();
    resetSteerAndArchiveLocksForTest();
  }
});
