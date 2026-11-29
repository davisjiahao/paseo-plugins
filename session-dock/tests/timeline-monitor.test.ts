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
import { getHudStateRpc, refreshSummaryRpc, triggerSteerRpc } from "../shared/rpc";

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
