import "./isolate-bridges";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
// 原因：在 T3 TDD RED 阶段导入服务端自动与手动 Steer 核心模块及子 Agent 准入校验；业务背景：覆盖子 Agent 摘要/手动 Steer 准入与自动 Steer 拒绝边界；影响范围：tests/auto-steer.test.ts。
import {
  AutoSteerController,
  FIXED_AUTO_STEER_TEMPLATE,
  FIXED_MANUAL_STEER_TEMPLATE,
  assertEligibleMainAgent,
  assertEligibleSummaryOrManualSteerAgent,
  type AutoSteerAgentSnapshotLike,
  type AutoSteerPaseoLike,
  type AutoSteerTimelineEntryLike,
} from "../server/auto-steer";
import { SessionDockStateStore } from "../server/state";
import { sessionDockSettingsSchema, type SessionDockSettings } from "../shared/settings";

interface MockAgentData {
  snapshot: AutoSteerAgentSnapshotLike;
  entries: AutoSteerTimelineEntryLike[];
  refreshQueue?: Array<(() => Promise<AutoSteerAgentSnapshotLike | null>) | AutoSteerAgentSnapshotLike | null>;
  refetchQueue?: Array<() => Promise<AutoSteerTimelineEntryLike[]>>;
  sendHandler?: (text: string, options?: Record<string, unknown>) => Promise<void>;
}

function createLoopingTurnEntries(turnId: string, baseMs = 1_796_000_000_000): AutoSteerTimelineEntryLike[] {
  const entries: AutoSteerTimelineEntryLike[] = [];
  for (let idx = 0; idx < 4; idx += 1) {
    const item: AgentTimelineItem = {
      type: "tool_call",
      callId: `call-same-${idx}`,
      name: "read",
      status: "completed",
      detail: {
        type: "read",
        filePath: "src/app.ts",
        offset: 1,
        limit: 50,
        content: "const x = 1;",
      },
      error: null,
    };
    entries.push({
      turnId,
      timestamp: new Date(baseMs + idx * 1_000).toISOString(),
      item,
    });
  }
  return entries;
}

function createRepeatFailTurnEntries(turnId: string, baseMs = 1_796_000_000_000): AutoSteerTimelineEntryLike[] {
  const entries: AutoSteerTimelineEntryLike[] = [];
  for (let idx = 0; idx < 2; idx += 1) {
    entries.push({
      turnId,
      timestamp: new Date(baseMs + idx * 40_000).toISOString(),
      item: {
        type: "tool_call",
        callId: `call-fail-${idx}`,
        name: "shell",
        status: "failed",
        detail: {
          type: "shell",
          command: "npm test",
          exitCode: 1,
          output: "fail",
        },
        error: "exit 1",
      },
    });
  }
  return entries;
}

function createMockPaseo(initialAgents: Record<string, MockAgentData>) {
  const agents = { ...initialAgents };
  const sendCalls: Array<{ agentId: string; prompt: string; options: Record<string, unknown> | undefined }> = [];
  let refreshCalls = 0;
  let reloadCalls = 0;

  const paseo: AutoSteerPaseoLike = {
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
          current() {
            return entry ? entry.snapshot : null;
          },
          async refresh() {
            refreshCalls += 1;
            if (!entry) return null;
            if (entry.refreshQueue && entry.refreshQueue.length > 0) {
              const next = entry.refreshQueue.shift()!;
              const snap = typeof next === "function" ? await next() : next;
              if (snap) entry.snapshot = snap;
              return snap ? { agent: snap } : null;
            }
            return { agent: entry.snapshot };
          },
          async reload() {
            reloadCalls += 1;
            return entry ? { agent: entry.snapshot } : null;
          },
          timeline: {
            async refetch() {
              if (!entry) return { entries: [] };
              if (entry.refetchQueue && entry.refetchQueue.length > 0) {
                const fn = entry.refetchQueue.shift()!;
                return { entries: await fn() };
              }
              return { entries: entry.entries };
            },
          },
          async send(prompt: string, options?: Record<string, unknown>) {
            sendCalls.push({ agentId: id, prompt, options });
            if (entry?.sendHandler) {
              await entry.sendHandler(prompt, options);
            }
          },
        };
      },
    },
  };

  return {
    paseo,
    agents,
    sendCalls,
    get refreshCalls() {
      return refreshCalls;
    },
    get reloadCalls() {
      return reloadCalls;
    },
  };
}

function makeMainAgentSnapshot(
  overrides: Partial<AutoSteerAgentSnapshotLike> & { id: string },
): AutoSteerAgentSnapshotLike {
  return {
    workspaceId: "ws-main",
    provider: "agy",
    status: "running",
    parentAgentId: null,
    labels: {},
    metadata: {},
    background: false,
    internal: false,
    archivedAt: null,
    pendingPermissions: [],
    activeTurn: { turnId: "turn-live", startedAt: "2026-11-29T08:50:00.000Z" },
    updatedAt: "2026-11-29T08:50:05.000Z",
    ...overrides,
  };
}

test("TC-SD001-04: 自动 Steer 默认关闭、仅合格顶层主会话当前活跃回合高置信 looping 触发且禁调 reload() 与禁传 sourceAgentId", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd001-autosteer-04-"));
  try {
    const store = new SessionDockStateStore(tmpDir);
    let nowMs = 1_796_000_010_000;
    let settings: SessionDockSettings = sessionDockSettingsSchema.parse({});

    const loopEntries = createLoopingTurnEntries("turn-live", nowMs - 10_000);
    const repeatFailEntries = createRepeatFailTurnEntries("turn-live", nowMs - 100_000);

    const mock = createMockPaseo({
      "main-loop": {
        snapshot: makeMainAgentSnapshot({ id: "main-loop" }),
        entries: loopEntries,
      },
      "main-stuck": {
        snapshot: makeMainAgentSnapshot({
          id: "main-stuck",
          updatedAt: new Date(nowMs - 15 * 60_000).toISOString(),
        }),
        entries: repeatFailEntries,
      },
      "child-loop": {
        snapshot: makeMainAgentSnapshot({
          id: "child-loop",
          parentAgentId: "lead-1",
        }),
        entries: loopEntries,
      },
      "bg-loop": {
        snapshot: makeMainAgentSnapshot({
          id: "bg-loop",
          background: true,
        }),
        entries: loopEntries,
      },
      "internal-loop": {
        snapshot: makeMainAgentSnapshot({
          id: "internal-loop",
          internal: true,
        }),
        entries: loopEntries,
      },
      "helper-loop": {
        snapshot: makeMainAgentSnapshot({
          id: "helper-loop",
          metadata: { "observatory.role": "insight" },
        }),
        entries: loopEntries,
      },
      "perm-loop": {
        snapshot: makeMainAgentSnapshot({
          id: "perm-loop",
          pendingPermissions: [
            {
              id: "perm-1",
              requestId: "req-1",
              toolName: "shell",
              kind: "command",
              status: "pending",
              createdAt: "2026-11-29T08:51:00.000Z",
            },
          ],
        }),
        entries: loopEntries,
      },
      "no-turn": {
        snapshot: makeMainAgentSnapshot({
          id: "no-turn",
          activeTurn: null,
        }),
        entries: loopEntries,
      },
      "old-turn-loop": {
        snapshot: makeMainAgentSnapshot({
          id: "old-turn-loop",
          activeTurn: { turnId: "turn-current", startedAt: "2026-11-29T08:50:00.000Z" },
        }),
        entries: createLoopingTurnEntries("turn-old", nowMs - 10_000),
      },
    });

    const controller = new AutoSteerController({
      store,
      getSettings: () => settings,
      now: () => nowMs,
    });

    // ① 默认 autoSteerEnabled=false 时必须零触发
    const rDisabled = await controller.evaluateAndMaybeSteer(mock.paseo, "main-loop", "poll");
    assert.equal(rDisabled.steered, false);
    assert.equal(mock.sendCalls.length, 0);

    // 打开 autoSteerEnabled
    settings = sessionDockSettingsSchema.parse({ autoSteerEnabled: true });

    // ② 仅命中 stuck / repeat_fail 时不触发自动 Steer
    const rStuck = await controller.evaluateAndMaybeSteer(mock.paseo, "main-stuck", "poll");
    assert.equal(rStuck.steered, false);

    // ④ 普通子 Agent 不触发
    const rChild = await controller.evaluateAndMaybeSteer(mock.paseo, "child-loop", "poll");
    assert.equal(rChild.steered, false);
    assert.equal((await assertEligibleMainAgent(mock.paseo, "child-loop")).ok, false);

    // ⑤ background / internal / observatory insight 辅助会话不触发
    assert.equal((await controller.evaluateAndMaybeSteer(mock.paseo, "bg-loop", "poll")).steered, false);
    assert.equal((await controller.evaluateAndMaybeSteer(mock.paseo, "internal-loop", "poll")).steered, false);
    assert.equal((await controller.evaluateAndMaybeSteer(mock.paseo, "helper-loop", "poll")).steered, false);

    // ⑥ pendingPermissions 非空数组不触发
    assert.equal((await controller.evaluateAndMaybeSteer(mock.paseo, "perm-loop", "poll")).steered, false);

    // ⑦ activeTurn 为 null 或打转仅在旧回合不触发
    assert.equal((await controller.evaluateAndMaybeSteer(mock.paseo, "no-turn", "poll")).steered, false);
    assert.equal((await controller.evaluateAndMaybeSteer(mock.paseo, "old-turn-loop", "poll")).steered, false);
    assert.equal(mock.sendCalls.length, 0);

    // ③ 合格顶层主会话当前活跃 turnId 命中 looping -> 发送固定安全模板且无 sourceAgentId
    const rMain = await controller.evaluateAndMaybeSteer(mock.paseo, "main-loop", "hook");
    assert.equal(rMain.steered, true);
    assert.equal(mock.sendCalls.length, 1);
    assert.equal(mock.sendCalls[0]!.agentId, "main-loop");
    assert.equal(mock.sendCalls[0]!.prompt, FIXED_AUTO_STEER_TEMPLATE);
    assert.deepEqual(mock.sendCalls[0]!.options, { activeTurnBehavior: "steer" });
    assert.equal("sourceAgentId" in (mock.sendCalls[0]!.options ?? {}), false);
    assert.ok(mock.refreshCalls >= 1);
    assert.equal(mock.reloadCalls, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("TC-SD001-05 (1/2): 并发挂起占位、单回合 2 次上限、跨回合 300s 冷却与异步期间换回合放弃", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd001-autosteer-05a-"));
  try {
    const store = new SessionDockStateStore(tmpDir);
    let nowMs = 1_796_000_000_000;
    const settings = sessionDockSettingsSchema.parse({
      autoSteerEnabled: true,
      autoSteerCooldownSec: 300,
      autoSteerMaxPerTurn: 2,
    });

    let releaseFirstSend!: () => void;
    const firstSendGate = new Promise<void>((resolve) => {
      releaseFirstSend = resolve;
    });
    let firstSendStarted!: () => void;
    const firstSendStartedPromise = new Promise<void>((resolve) => {
      firstSendStarted = resolve;
    });

    let sendBehavior: ((prompt: string, opts?: Record<string, unknown>) => Promise<void>) | null = async () => {
      firstSendStarted();
      await firstSendGate;
    };

    const mock = createMockPaseo({
      "main-1": {
        snapshot: makeMainAgentSnapshot({
          id: "main-1",
          activeTurn: { turnId: "turn-A", startedAt: new Date(nowMs - 20_000).toISOString() },
        }),
        entries: createLoopingTurnEntries("turn-A", nowMs - 10_000),
        sendHandler: async (prompt, opts) => {
          if (sendBehavior) {
            await sendBehavior(prompt, opts);
          }
        },
      },
    });

    const controller = new AutoSteerController({
      store,
      getSettings: () => settings,
      now: () => nowMs,
    });

    // ① 并发挂起 send：Hook 与 15s 巡检同时触发同一 agentId，仅发送 1 次
    const p1 = controller.evaluateAndMaybeSteer(mock.paseo, "main-1", "hook");
    await firstSendStartedPromise;
    const p2 = controller.evaluateAndMaybeSteer(mock.paseo, "main-1", "poll");
    releaseFirstSend();
    const [res1, res2] = await Promise.all([p1, p2]);
    assert.equal(res1.steered, true);
    assert.equal(res2.steered, false);
    assert.equal(mock.sendCalls.length, 1);

    // 切换为普通快速 send
    sendBehavior = null;

    // ② turn-A 内冷却与 2 次上限校验
    nowMs += 10_000;
    assert.equal((await controller.evaluateAndMaybeSteer(mock.paseo, "main-1", "poll")).steered, false);
    assert.equal(mock.sendCalls.length, 1);

    nowMs += 289_999; // 总计 +299_999ms
    assert.equal((await controller.evaluateAndMaybeSteer(mock.paseo, "main-1", "poll")).steered, false);
    assert.equal(mock.sendCalls.length, 1);

    // 满 300_000ms 允许第 2 次
    nowMs += 1;
    // 变更一下打转证据以覆盖 key2
    mock.agents["main-1"]!.entries = createLoopingTurnEntries("turn-A", nowMs - 10_000).map((e, i) => ({
      ...e,
      item: {
        ...(e.item as Extract<AgentTimelineItem, { type: "tool_call" }>),
        callId: `call-key2-${i}`,
        detail: { type: "read", filePath: "src/other.ts", offset: 1, limit: 20, content: "x" },
      },
    }));
    const r2nd = await controller.evaluateAndMaybeSteer(mock.paseo, "main-1", "poll");
    assert.equal(r2nd.steered, true);
    assert.equal(mock.sendCalls.length, 2);
    assert.equal((await controller.getAutoSteerInfo("main-1", "turn-A")).count, 2);

    // +600_000ms 即使冷却已过，turn-A 达到 maxPerTurn=2 必拒
    nowMs += 600_000;
    const r3rd = await controller.evaluateAndMaybeSteer(mock.paseo, "main-1", "poll");
    assert.equal(r3rd.steered, false);
    assert.equal(mock.sendCalls.length, 2);

    // ③ 跨回合保留 300s 冷却：先切 turn-B 且刚刚在 nowMs 上一次发送未满 300s（刚在 turn-A 满配额是 600s 前，若我们在 turn-B 先发 1 次再切 turn-C 测 <300s）
    mock.agents["main-1"]!.snapshot = makeMainAgentSnapshot({
      id: "main-1",
      activeTurn: { turnId: "turn-B", startedAt: new Date(nowMs).toISOString() },
    });
    mock.agents["main-1"]!.entries = createLoopingTurnEntries("turn-B", nowMs - 10_000);
    const rTurnB = await controller.evaluateAndMaybeSteer(mock.paseo, "main-1", "poll");
    assert.equal(rTurnB.steered, true);
    assert.equal(mock.sendCalls.length, 3);
    assert.equal((await controller.getAutoSteerInfo("main-1", "turn-B")).count, 1);

    // 切 turn-C 且 <300s 必须被跨回合冷却拦截
    nowMs += 100_000;
    mock.agents["main-1"]!.snapshot = makeMainAgentSnapshot({
      id: "main-1",
      activeTurn: { turnId: "turn-C", startedAt: new Date(nowMs).toISOString() },
    });
    mock.agents["main-1"]!.entries = createLoopingTurnEntries("turn-C", nowMs - 10_000);
    assert.equal((await controller.evaluateAndMaybeSteer(mock.paseo, "main-1", "poll")).steered, false);
    assert.equal(mock.sendCalls.length, 3);

    // ④ 满 300s 后允许，但如果在 timeline.refetch 与最后 handle.refresh() 之间切换回合至 turn-D，必须放弃发送
    nowMs += 200_000;
    mock.agents["main-1"]!.refreshQueue = [
      makeMainAgentSnapshot({
        id: "main-1",
        activeTurn: { turnId: "turn-C", startedAt: new Date(nowMs).toISOString() },
      }),
      makeMainAgentSnapshot({
        id: "main-1",
        activeTurn: { turnId: "turn-D", startedAt: new Date(nowMs).toISOString() },
      }),
    ];
    const rTurnChanged = await controller.evaluateAndMaybeSteer(mock.paseo, "main-1", "poll");
    assert.equal(rTurnChanged.steered, false);
    assert.equal(mock.sendCalls.length, 3);
    assert.equal(mock.reloadCalls, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("TC-SD001-05 (2/2): inflight 占位未回写即进程重载保守占配额、sent 重载跳过旧回合、明确拒绝 vs 结果未知超时", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd001-autosteer-05b-"));
  try {
    const store = new SessionDockStateStore(tmpDir);
    let nowMs = 1_796_000_000_000;
    const settings = sessionDockSettingsSchema.parse({
      autoSteerEnabled: true,
      autoSteerCooldownSec: 300,
      autoSteerMaxPerTurn: 2,
    });

    // ⑥ 发前 inflight 占位 -> send() 投递后在回写 "sent" 前进程重载
    let observedInflightBeforeSend = false;
    const mockInflight = createMockPaseo({
      "main-inflight": {
        snapshot: makeMainAgentSnapshot({
          id: "main-inflight",
          activeTurn: { turnId: "turn-A", startedAt: new Date(nowMs - 20_000).toISOString() },
        }),
        entries: createLoopingTurnEntries("turn-A", nowMs - 10_000),
        sendHandler: async () => {
          const stateDuringSend = await store.readState();
          const rec = stateDuringSend.autoSteerRecords?.["main-inflight"];
          observedInflightBeforeSend =
            rec?.status === "inflight" &&
            rec.turnId === "turn-A" &&
            rec.lastAttemptAt === nowMs &&
            rec.turnCount === 1;
          // 模拟投递后、回写 "sent" 前进程崩溃/重载（抛出自定义中断让外部控制器未写 "sent"，然后重建控制器）
          throw Object.assign(new Error("Simulated crash after delivery"), { code: "ETIMEDOUT" });
        },
      },
    });

    const controller1 = new AutoSteerController({
      store,
      getSettings: () => settings,
      now: () => nowMs,
    });

    const crashRes = await controller1.evaluateAndMaybeSteer(mockInflight.paseo, "main-inflight", "poll");
    assert.equal(crashRes.steered, false);
    assert.equal(observedInflightBeforeSend, true);
    assert.equal(mockInflight.sendCalls.length, 1);

    // 进程重载（新建 AutoSteerController 实例，取消 Crash Handler）
    mockInflight.agents["main-inflight"]!.sendHandler = undefined;
    const controllerReloaded = new AutoSteerController({
      store: new SessionDockStateStore(tmpDir),
      getSettings: () => settings,
      now: () => nowMs,
    });

    nowMs += 10_000;
    // 同回合 turn-A 必拦截
    assert.equal(
      (await controllerReloaded.evaluateAndMaybeSteer(mockInflight.paseo, "main-inflight", "poll")).steered,
      false,
    );
    // 切 turn-B 且 <300s 必拦截（因为 inflight 保守视为自 lastAttemptAt 起算 300s 冷却）
    mockInflight.agents["main-inflight"]!.snapshot = makeMainAgentSnapshot({
      id: "main-inflight",
      activeTurn: { turnId: "turn-B", startedAt: new Date(nowMs).toISOString() },
    });
    mockInflight.agents["main-inflight"]!.entries = createLoopingTurnEntries("turn-B", nowMs - 10_000);
    assert.equal(
      (await controllerReloaded.evaluateAndMaybeSteer(mockInflight.paseo, "main-inflight", "poll")).steered,
      false,
    );
    assert.equal(mockInflight.sendCalls.length, 1);

    // ⑤ 已落盘 "sent" 进程重载：新建控制器后保留冷却与跳过未确认新安全边界的旧回合
    const mockSent = createMockPaseo({
      "main-sent": {
        snapshot: makeMainAgentSnapshot({
          id: "main-sent",
          activeTurn: { turnId: "turn-S1", startedAt: new Date(nowMs).toISOString() },
        }),
        entries: createLoopingTurnEntries("turn-S1", nowMs - 10_000),
      },
    });
    const sentCtrl1 = new AutoSteerController({
      store,
      getSettings: () => settings,
      now: () => nowMs,
    });
    assert.equal((await sentCtrl1.evaluateAndMaybeSteer(mockSent.paseo, "main-sent", "poll")).steered, true);
    assert.equal(mockSent.sendCalls.length, 1);

    const sentCtrlReloaded = new AutoSteerController({
      store: new SessionDockStateStore(tmpDir),
      getSettings: () => settings,
      now: () => nowMs,
    });
    // 重载后同旧活跃回合（即使冷却过去 400s）因未确认新安全边界仍跳过，绝不重发
    nowMs += 400_000;
    assert.equal(
      (await sentCtrlReloaded.evaluateAndMaybeSteer(mockSent.paseo, "main-sent", "poll")).steered,
      false,
    );
    assert.equal(mockSent.sendCalls.length, 1);

    // ⑦ 明确拒绝失败 ("Agent stopped") 回滚 turnCount-1 + 30s 短退避 vs 结果未知超时 ("ETIMEDOUT") 保留 300s 冷却
    let rejectNext = true;
    const mockErr = createMockPaseo({
      "main-reject": {
        snapshot: makeMainAgentSnapshot({
          id: "main-reject",
          activeTurn: { turnId: "turn-R1", startedAt: new Date(nowMs).toISOString() },
        }),
        entries: createLoopingTurnEntries("turn-R1", nowMs - 10_000),
        sendHandler: async () => {
          if (rejectNext) throw new Error("Agent stopped");
        },
      },
      "main-timeout": {
        snapshot: makeMainAgentSnapshot({
          id: "main-timeout",
          activeTurn: { turnId: "turn-T1", startedAt: new Date(nowMs).toISOString() },
        }),
        entries: createLoopingTurnEntries("turn-T1", nowMs - 10_000),
        sendHandler: async () => {
          throw Object.assign(new Error("Request ETIMEDOUT"), { code: "ETIMEDOUT" });
        },
      },
    });

    const errCtrl = new AutoSteerController({
      store,
      getSettings: () => settings,
      now: () => nowMs,
    });

    // 明确拒绝 -> 回滚 turnCount=0 并写 30s 短退避
    assert.equal((await errCtrl.evaluateAndMaybeSteer(mockErr.paseo, "main-reject", "poll")).steered, false);
    const rejectInfo = await errCtrl.getAutoSteerInfo("main-reject", "turn-R1");
    assert.equal(rejectInfo.count, 0);

    // 29s 内被 30s 退避拦截
    nowMs += 29_000;
    rejectNext = false;
    assert.equal((await errCtrl.evaluateAndMaybeSteer(mockErr.paseo, "main-reject", "poll")).steered, false);
    // 满 30s 后允许重试并成功
    nowMs += 1_000;
    assert.equal((await errCtrl.evaluateAndMaybeSteer(mockErr.paseo, "main-reject", "poll")).steered, true);

    // 结果未知超时 -> 保留 turnCount=1 与 300s 冷却
    assert.equal((await errCtrl.evaluateAndMaybeSteer(mockErr.paseo, "main-timeout", "poll")).steered, false);
    assert.equal((await errCtrl.getAutoSteerInfo("main-timeout", "turn-T1")).count, 1);
    nowMs += 299_999;
    mockErr.agents["main-timeout"]!.sendHandler = undefined;
    assert.equal((await errCtrl.evaluateAndMaybeSteer(mockErr.paseo, "main-timeout", "poll")).steered, false);
    assert.equal(mockErr.reloadCalls, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("CR P1-01: 阻塞状态读写期间换回合、新增待审批权限或关闭开关，自动与手动 Steer 均不调用 send()", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd001-autosteer-p1-01-"));
  try {
    const nowMs = 1_796_000_000_000;
    let settings = sessionDockSettingsSchema.parse({
      autoSteerEnabled: true,
      autoSteerCooldownSec: 300,
      autoSteerMaxPerTurn: 2,
    });
    const store = new SessionDockStateStore(tmpDir);
    // 原因：通过状态写入钩子拦截 inflight 落盘时机并模拟磁盘 I/O 期间外部状态变更；业务背景：锁定 P1-01 自动 Steer 发前同步复核窗口；影响范围：evaluateAndMaybeSteer。
    let onNextUpdateState: (() => void) | null = null;
    const origUpdateState = store.updateState.bind(store);
    store.updateState = async (updater) => {
      const res = await origUpdateState(updater);
      const hook = onNextUpdateState;
      onNextUpdateState = null;
      hook?.();
      return res;
    };
    // 原因：通过状态读取钩子拦截手动 Steer 发前 readState 时机并注入变体；业务背景：锁定 P1-01 手动 Steer 零 await 保护窗口；影响范围：triggerManualSteer。
    let onNextReadState: (() => void) | null = null;
    const origReadState = store.readState.bind(store);
    store.readState = async () => {
      const res = await origReadState();
      const hook = onNextReadState;
      onNextReadState = null;
      hook?.();
      return res;
    };

    const mock = createMockPaseo({
      "auto-turn": {
        snapshot: makeMainAgentSnapshot({ id: "auto-turn", activeTurn: { turnId: "turn-A" } }),
        entries: createLoopingTurnEntries("turn-A", nowMs - 10_000),
      },
      "auto-perm": {
        snapshot: makeMainAgentSnapshot({ id: "auto-perm", activeTurn: { turnId: "turn-A" } }),
        entries: createLoopingTurnEntries("turn-A", nowMs - 10_000),
      },
      "auto-off": {
        snapshot: makeMainAgentSnapshot({ id: "auto-off", activeTurn: { turnId: "turn-A" } }),
        entries: createLoopingTurnEntries("turn-A", nowMs - 10_000),
      },
      "manual-turn": {
        snapshot: makeMainAgentSnapshot({ id: "manual-turn", activeTurn: { turnId: "turn-A" } }),
        entries: createLoopingTurnEntries("turn-A", nowMs - 10_000),
      },
      "manual-perm": {
        snapshot: makeMainAgentSnapshot({ id: "manual-perm", activeTurn: { turnId: "turn-A" } }),
        entries: createLoopingTurnEntries("turn-A", nowMs - 10_000),
      },
    });

    const controller = new AutoSteerController({
      store,
      getSettings: () => settings,
      now: () => nowMs,
    });

    // ① 自动 Steer：inflight 持久化后立即切换至 turn-B -> 必须中止且回滚占位，不调用 send()
    onNextUpdateState = () => {
      mock.agents["auto-turn"]!.snapshot = makeMainAgentSnapshot({
        id: "auto-turn",
        activeTurn: { turnId: "turn-B" },
      });
    };
    const rAutoTurn = await controller.evaluateAndMaybeSteer(mock.paseo, "auto-turn", "poll");
    assert.equal(rAutoTurn.steered, false);
    assert.equal(rAutoTurn.reason, "turn_changed_before_send");
    assert.equal((await origReadState()).autoSteerRecords?.["auto-turn"], undefined);

    // ② 自动 Steer：inflight 持久化后新增待审批权限 -> 必须中止且回滚占位，不调用 send()
    onNextUpdateState = () => {
      mock.agents["auto-perm"]!.snapshot = makeMainAgentSnapshot({
        id: "auto-perm",
        activeTurn: { turnId: "turn-A" },
        pendingPermissions: [{ id: "p-new", status: "pending" }],
      });
    };
    const rAutoPerm = await controller.evaluateAndMaybeSteer(mock.paseo, "auto-perm", "poll");
    assert.equal(rAutoPerm.steered, false);
    assert.equal(rAutoPerm.reason, "permission_pending_before_send");
    assert.equal((await origReadState()).autoSteerRecords?.["auto-perm"], undefined);

    // ③ 自动 Steer：inflight 持久化后关闭开关 -> 必须中止且回滚占位，不调用 send()
    onNextUpdateState = () => {
      settings = sessionDockSettingsSchema.parse({ autoSteerEnabled: false });
    };
    const rAutoOff = await controller.evaluateAndMaybeSteer(mock.paseo, "auto-off", "poll");
    assert.equal(rAutoOff.steered, false);
    assert.equal(rAutoOff.reason, "disabled_before_send");
    assert.equal((await origReadState()).autoSteerRecords?.["auto-off"], undefined);

    // ④ 手动 Steer：在 readState() 期间换回合或新增权限 -> 必须被 postRead 拦截且不调用 send()
    onNextReadState = () => {
      mock.agents["manual-turn"]!.snapshot = makeMainAgentSnapshot({
        id: "manual-turn",
        activeTurn: { turnId: "turn-B" },
      });
    };
    const rManualTurn = await controller.triggerManualSteer(mock.paseo, {
      agentId: "manual-turn",
      expectedTurnId: "turn-A",
    });
    assert.equal(rManualTurn.ok, false);
    assert.equal(rManualTurn.code, "STALE_TURN");

    onNextReadState = () => {
      mock.agents["manual-perm"]!.snapshot = makeMainAgentSnapshot({
        id: "manual-perm",
        activeTurn: { turnId: "turn-A" },
        pendingPermissions: [{ id: "p-manual", status: "pending" }],
      });
    };
    const rManualPerm = await controller.triggerManualSteer(mock.paseo, {
      agentId: "manual-perm",
      expectedTurnId: "turn-A",
    });
    assert.equal(rManualPerm.ok, false);
    assert.equal(rManualPerm.code, "PERMISSION_PENDING");
    assert.equal(mock.sendCalls.length, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("CR P1-02: SDK 断线错误 DAEMON_CONNECTION_LOST/Connection lost 保留配额与 300s 冷却；send 后回写 sent 抛错不误入拒绝回滚", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd001-autosteer-p1-02-"));
  try {
    let nowMs = 1_796_000_000_000;
    const settings = sessionDockSettingsSchema.parse({
      autoSteerEnabled: true,
      autoSteerCooldownSec: 300,
      autoSteerMaxPerTurn: 2,
    });
    const errorLogs: string[] = [];
    const store = new SessionDockStateStore(tmpDir);

    const mock = createMockPaseo({
      "sdk-lost-code": {
        snapshot: makeMainAgentSnapshot({ id: "sdk-lost-code", activeTurn: { turnId: "turn-L1" } }),
        entries: createLoopingTurnEntries("turn-L1", nowMs - 10_000),
        sendHandler: async () => {
          // 原因：注入真实 @getpaseo/client daemon-client.js 断线错误形状；业务背景：验证 P1-02 保留 inflight 与 300s 冷却；影响范围：isUncertainSendError。
          throw Object.assign(new Error("Connection lost"), { code: "DAEMON_CONNECTION_LOST" });
        },
      },
      "sdk-lost-msg": {
        snapshot: makeMainAgentSnapshot({ id: "sdk-lost-msg", activeTurn: { turnId: "turn-L2" } }),
        entries: createLoopingTurnEntries("turn-L2", nowMs - 10_000),
        sendHandler: async () => {
          throw new Error("Connection lost");
        },
      },
      "persist-sent-fail": {
        snapshot: makeMainAgentSnapshot({ id: "persist-sent-fail", activeTurn: { turnId: "turn-P1" } }),
        entries: createLoopingTurnEntries("turn-P1", nowMs - 10_000),
      },
    });

    const controller = new AutoSteerController({
      store,
      getSettings: () => settings,
      now: () => nowMs,
      logger: {
        info: () => {},
        warn: () => {},
        error: (...args: unknown[]) => errorLogs.push(args.map(String).join(" ")),
      },
    });

    // ① DAEMON_CONNECTION_LOST + "Connection lost" -> unknown_error，保留 inflight 配额=1 与 300s 冷却
    const lostCodeRes = await controller.evaluateAndMaybeSteer(mock.paseo, "sdk-lost-code", "poll");
    assert.equal(lostCodeRes.steered, false);
    assert.equal(lostCodeRes.reason, "unknown_error");
    const diskLost = (await store.readState()).autoSteerRecords?.["sdk-lost-code"];
    assert.equal(diskLost?.status, "inflight");
    assert.equal(diskLost?.turnCount, 1);

    // +35s（已超过 30s 短退避但远未满 300s）依然被 300s 冷却拦截
    nowMs += 35_000;
    mock.agents["sdk-lost-code"]!.sendHandler = undefined;
    const stillCooling = await controller.evaluateAndMaybeSteer(mock.paseo, "sdk-lost-code", "poll");
    assert.equal(stillCooling.steered, false);
    assert.equal(mock.sendCalls.length, 1);

    // 仅消息 "Connection lost" 无 code 同样走 unknown_error
    const lostMsgRes = await controller.evaluateAndMaybeSteer(mock.paseo, "sdk-lost-msg", "poll");
    assert.equal(lostMsgRes.steered, false);
    assert.equal(lostMsgRes.reason, "unknown_error");
    assert.equal((await store.readState()).autoSteerRecords?.["sdk-lost-msg"]?.status, "inflight");

    // ② send() 成功后回写 "sent" 抛错（含敏感 sk- 验证日志脱敏）-> 不回滚为 rejected/failed，保留 inflight 且返回 sent
    const origUpdateRecord = store.updateAutoSteerRecord.bind(store);
    store.updateAutoSteerRecord = async () => {
      throw new Error("EIO writing sent sk-proj-secret1234567890abcdef");
    };
    const sentFailRes = await controller.evaluateAndMaybeSteer(mock.paseo, "persist-sent-fail", "poll");
    store.updateAutoSteerRecord = origUpdateRecord;
    assert.equal(sentFailRes.steered, true);
    assert.equal(sentFailRes.reason, "sent");
    const diskPersistFail = (await store.readState()).autoSteerRecords?.["persist-sent-fail"];
    assert.equal(diskPersistFail?.status, "inflight");
    assert.equal(diskPersistFail?.turnCount, 1);
    assert.ok(errorLogs.some((line) => line.includes("回写 sent 失败")));
    assert.equal(errorLogs.some((line) => line.includes("sk-proj-secret1234567890abcdef")), false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("CR P1-02 (收口): SDK DAEMON_REQUEST_TIMEOUT 及未知错误保守归入 unknown_error、保留 inflight 配额与 300s 冷却", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd001-autosteer-p1-02-timeout-"));
  try {
    let nowMs = 1_796_000_000_000;
    const settings = sessionDockSettingsSchema.parse({
      autoSteerEnabled: true,
      autoSteerCooldownSec: 300,
      autoSteerMaxPerTurn: 2,
    });
    const store = new SessionDockStateStore(tmpDir);

    const mock = createMockPaseo({
      "sdk-ack-timeout": {
        snapshot: makeMainAgentSnapshot({ id: "sdk-ack-timeout", activeTurn: { turnId: "turn-TO1" } }),
        entries: createLoopingTurnEntries("turn-TO1", nowMs - 10_000),
        sendHandler: async () => {
          // 原因：注入真实 SDK ACK 超时错误形状；业务背景：验证 P1-02 闭合后归为 unknown_error 并保持 inflight 与 300s 冷却；影响范围：isExplicitRejectedSendError。
          throw Object.assign(new Error("No response to send_agent_message after 30000ms"), {
            code: "DAEMON_REQUEST_TIMEOUT",
          });
        },
      },
      "unknown-unclassified": {
        snapshot: makeMainAgentSnapshot({ id: "unknown-unclassified", activeTurn: { turnId: "turn-U1" } }),
        entries: createLoopingTurnEntries("turn-U1", nowMs - 10_000),
        sendHandler: async () => {
          throw new Error("Unexpected opaque transport glitch");
        },
      },
    });

    const controller = new AutoSteerController({
      store,
      getSettings: () => settings,
      now: () => nowMs,
    });

    const timeoutRes = await controller.evaluateAndMaybeSteer(mock.paseo, "sdk-ack-timeout", "poll");
    assert.equal(timeoutRes.steered, false);
    assert.equal(timeoutRes.reason, "unknown_error");
    const diskTimeout = (await store.readState()).autoSteerRecords?.["sdk-ack-timeout"];
    assert.equal(diskTimeout?.status, "inflight");
    assert.equal(diskTimeout?.turnCount, 1);
    assert.equal((await controller.getAutoSteerInfo("sdk-ack-timeout", "turn-TO1")).count, 1);

    // +35s（超过 30s 短退避但仍在 300s 冷却内）即使取消故障也不得重发
    nowMs += 35_000;
    mock.agents["sdk-ack-timeout"]!.sendHandler = undefined;
    const blockedRes = await controller.evaluateAndMaybeSteer(mock.paseo, "sdk-ack-timeout", "poll");
    assert.equal(blockedRes.steered, false);
    assert.equal(mock.sendCalls.length, 1);

    // 未分类非白名单异常同样保守归入 unknown_error，不释放 inflight
    const unclassifiedRes = await controller.evaluateAndMaybeSteer(mock.paseo, "unknown-unclassified", "poll");
    assert.equal(unclassifiedRes.steered, false);
    assert.equal(unclassifiedRes.reason, "unknown_error");
    const diskUnclassified = (await store.readState()).autoSteerRecords?.["unknown-unclassified"];
    assert.equal(diskUnclassified?.status, "inflight");
    assert.equal(diskUnclassified?.turnCount, 1);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// 原因：新增子 Agent 准入与手动/自动 Steer 隔离 TDD 用例；业务背景：允许合格子 Agent 手动 Steer/摘要同时严禁自动 Steer 与不合格父会话；影响范围：server/auto-steer.ts。
test("子 Agent 准入与手动 Steer 放行：自动 Steer 仍拒绝、权限等待拒绝、不合格父会话与 helper/background/internal 拒绝", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd001-subagent-steer-"));
  try {
    const store = new SessionDockStateStore(tmpDir);
    const nowMs = 1_796_000_020_000;
    const settings = sessionDockSettingsSchema.parse({ autoSteerEnabled: true });
    const loopEntries = createLoopingTurnEntries("turn-sub", nowMs - 10_000);

    const mock = createMockPaseo({
      "main-ok": {
        snapshot: makeMainAgentSnapshot({ id: "main-ok" }),
        entries: [],
      },
      "main-bg": {
        snapshot: makeMainAgentSnapshot({ id: "main-bg", background: true }),
        entries: [],
      },
      "main-archived": {
        snapshot: makeMainAgentSnapshot({ id: "main-archived", archivedAt: "2026-11-29T09:00:00.000Z" }),
        entries: [],
      },
      "child-ok": {
        snapshot: makeMainAgentSnapshot({
          id: "child-ok",
          parentAgentId: "main-ok",
          activeTurn: { turnId: "turn-sub", startedAt: "2026-11-29T08:50:00.000Z" },
        }),
        entries: loopEntries,
      },
      "child-label-ok": {
        snapshot: makeMainAgentSnapshot({
          id: "child-label-ok",
          parentAgentId: null,
          labels: { "paseo.parent-agent-id": "main-ok" },
          activeTurn: { turnId: "turn-sub", startedAt: "2026-11-29T08:50:00.000Z" },
        }),
        entries: loopEntries,
      },
      "child-perm": {
        snapshot: makeMainAgentSnapshot({
          id: "child-perm",
          parentAgentId: "main-ok",
          activeTurn: { turnId: "turn-sub", startedAt: "2026-11-29T08:50:00.000Z" },
          pendingPermissions: [{ id: "p-sub", status: "pending" }],
        }),
        entries: loopEntries,
      },
      "child-bad-parent-bg": {
        snapshot: makeMainAgentSnapshot({
          id: "child-bad-parent-bg",
          parentAgentId: "main-bg",
          activeTurn: { turnId: "turn-sub", startedAt: "2026-11-29T08:50:00.000Z" },
        }),
        entries: loopEntries,
      },
      "child-bad-parent-arch": {
        snapshot: makeMainAgentSnapshot({ id: "child-bad-parent-arch", parentAgentId: "main-archived" }),
        entries: loopEntries,
      },
      "child-missing-parent": {
        snapshot: makeMainAgentSnapshot({ id: "child-missing-parent", parentAgentId: "no-such-main" }),
        entries: loopEntries,
      },
      "grandchild": {
        snapshot: makeMainAgentSnapshot({ id: "grandchild", parentAgentId: "child-ok" }),
        entries: loopEntries,
      },
      "self-parent": {
        snapshot: makeMainAgentSnapshot({ id: "self-parent", parentAgentId: "self-parent" }),
        entries: loopEntries,
      },
      "child-bg": {
        snapshot: makeMainAgentSnapshot({ id: "child-bg", parentAgentId: "main-ok", background: true }),
        entries: loopEntries,
      },
      "child-internal": {
        snapshot: makeMainAgentSnapshot({ id: "child-internal", parentAgentId: "main-ok", internal: true }),
        entries: loopEntries,
      },
      "child-helper": {
        snapshot: makeMainAgentSnapshot({
          id: "child-helper",
          parentAgentId: "main-ok",
          title: "[Handoff Writer] child",
        }),
        entries: loopEntries,
      },
      "child-insight": {
        snapshot: makeMainAgentSnapshot({
          id: "child-insight",
          parentAgentId: "main-ok",
          labels: { "observatory.role": "insight" },
        }),
        entries: loopEntries,
      },
      "child-no-ws": {
        snapshot: makeMainAgentSnapshot({ id: "child-no-ws", parentAgentId: "main-ok", workspaceId: "" }),
        entries: loopEntries,
      },
    });

    const controller = new AutoSteerController({
      store,
      getSettings: () => settings,
      now: () => nowMs,
    });

    // ① 合格子 Agent（direct 与 label）通过 assertEligibleSummaryOrManualSteerAgent，但被 assertEligibleMainAgent 与自动 Steer 严格拒绝
    assert.equal((await assertEligibleSummaryOrManualSteerAgent(mock.paseo, "child-ok")).ok, true);
    assert.equal((await assertEligibleSummaryOrManualSteerAgent(mock.paseo, "child-label-ok")).ok, true);
    assert.equal((await assertEligibleMainAgent(mock.paseo, "child-ok")).ok, false);
    assert.equal((await assertEligibleMainAgent(mock.paseo, "child-label-ok")).ok, false);
    assert.equal((await controller.evaluateAndMaybeSteer(mock.paseo, "child-ok", "poll")).steered, false);
    assert.equal((await controller.evaluateAndMaybeSteer(mock.paseo, "child-label-ok", "hook")).steered, false);
    assert.equal(mock.sendCalls.length, 0);

    // ② 不合格父会话 / 孙子 / 自指 / helper / background / internal / 无工作区均被拒绝
    for (const badId of [
      "child-bad-parent-bg",
      "child-bad-parent-arch",
      "child-missing-parent",
      "grandchild",
      "self-parent",
      "child-bg",
      "child-internal",
      "child-helper",
      "child-insight",
      "child-no-ws",
    ]) {
      assert.equal((await assertEligibleSummaryOrManualSteerAgent(mock.paseo, badId)).ok, false, `${badId} 应被拒绝`);
    }

    // ③ 合格子 Agent 手动 Steer 成功，走安全模板且禁传 sourceAgentId
    const manualOk = await controller.triggerManualSteer(mock.paseo, {
      agentId: "child-ok",
      expectedTurnId: "turn-sub",
    });
    assert.equal(manualOk.ok, true);
    assert.equal(mock.sendCalls.length, 1);
    assert.equal(mock.sendCalls[0]!.agentId, "child-ok");
    assert.equal(mock.sendCalls[0]!.prompt, FIXED_MANUAL_STEER_TEMPLATE);
    assert.deepEqual(mock.sendCalls[0]!.options, { activeTurnBehavior: "steer" });
    assert.equal("sourceAgentId" in (mock.sendCalls[0]!.options ?? {}), false);

    // ④ 权限等待中的子 Agent 拒绝手动 Steer；不合格父会话拒绝手动 Steer
    const permRes = await controller.triggerManualSteer(mock.paseo, {
      agentId: "child-perm",
      expectedTurnId: "turn-sub",
    });
    assert.equal(permRes.ok, false);
    assert.equal(permRes.code, "PERMISSION_PENDING");

    const badParentRes = await controller.triggerManualSteer(mock.paseo, {
      agentId: "child-bad-parent-bg",
      expectedTurnId: "turn-sub",
    });
    assert.equal(badParentRes.ok, false);
    assert.equal(badParentRes.code, "INVALID_TARGET");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("CR P1-3: 父会话 refresh 期间子会话变权限等待 / 切回合 / 归档 / 改挂父会话，手动 Steer 均拦截拒绝发送", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd001-autosteer-p1-3-"));
  try {
    const nowMs = 1_796_000_000_000;
    const settings = sessionDockSettingsSchema.parse({ autoSteerEnabled: false });
    const store = new SessionDockStateStore(tmpDir);
    const loopEntries = createLoopingTurnEntries("turn-sub", nowMs - 10_000);

    const mainBase = makeMainAgentSnapshot({ id: "main-race" });
    const mainOther = makeMainAgentSnapshot({ id: "main-other" });

    // 原因：构造 4 组子 Agent，并在 postRead 阶段的父会话 refresh() 期间外部篡改对应子会话快照；业务背景：锁定 CR P1-3 发送前子快照过期竞态修复；影响范围：assertEligibleSummaryOrManualSteerAgent 与 triggerManualSteer。
    let raceMutator: (() => void) | null = null;
    const mock = createMockPaseo({
      "main-race": {
        snapshot: mainBase,
        entries: [],
        refreshQueue: [
          mainBase,
          async () => {
            raceMutator?.();
            return mainBase;
          },
          mainBase,
          async () => {
            raceMutator?.();
            return mainBase;
          },
          mainBase,
          async () => {
            raceMutator?.();
            return mainBase;
          },
          mainBase,
          async () => {
            raceMutator?.();
            return mainBase;
          },
        ],
      },
      "main-other": {
        snapshot: mainOther,
        entries: [],
      },
      "child-race-perm": {
        snapshot: makeMainAgentSnapshot({
          id: "child-race-perm",
          parentAgentId: "main-race",
          activeTurn: { turnId: "turn-sub" },
        }),
        entries: loopEntries,
      },
      "child-race-turn": {
        snapshot: makeMainAgentSnapshot({
          id: "child-race-turn",
          parentAgentId: "main-race",
          activeTurn: { turnId: "turn-sub" },
        }),
        entries: loopEntries,
      },
      "child-race-arch": {
        snapshot: makeMainAgentSnapshot({
          id: "child-race-arch",
          parentAgentId: "main-race",
          activeTurn: { turnId: "turn-sub" },
        }),
        entries: loopEntries,
      },
      "child-race-reparent": {
        snapshot: makeMainAgentSnapshot({
          id: "child-race-reparent",
          parentAgentId: "main-race",
          activeTurn: { turnId: "turn-sub" },
        }),
        entries: loopEntries,
      },
    });

    const controller = new AutoSteerController({
      store,
      getSettings: () => settings,
      now: () => nowMs,
    });

    raceMutator = () => {
      mock.agents["child-race-perm"]!.snapshot = makeMainAgentSnapshot({
        id: "child-race-perm",
        parentAgentId: "main-race",
        activeTurn: { turnId: "turn-sub" },
        pendingPermissions: [{ id: "p-race", status: "pending" }],
      });
    };
    const resPerm = await controller.triggerManualSteer(mock.paseo, {
      agentId: "child-race-perm",
      expectedTurnId: "turn-sub",
    });
    assert.equal(resPerm.ok, false);
    assert.equal(resPerm.code, "PERMISSION_PENDING");

    raceMutator = () => {
      mock.agents["child-race-turn"]!.snapshot = makeMainAgentSnapshot({
        id: "child-race-turn",
        parentAgentId: "main-race",
        activeTurn: { turnId: "turn-next" },
      });
    };
    const resTurn = await controller.triggerManualSteer(mock.paseo, {
      agentId: "child-race-turn",
      expectedTurnId: "turn-sub",
    });
    assert.equal(resTurn.ok, false);
    assert.equal(resTurn.code, "STALE_TURN");

    raceMutator = () => {
      mock.agents["child-race-arch"]!.snapshot = makeMainAgentSnapshot({
        id: "child-race-arch",
        parentAgentId: "main-race",
        activeTurn: { turnId: "turn-sub" },
        archivedAt: "2026-11-30T00:00:00.000Z",
      });
    };
    const resArch = await controller.triggerManualSteer(mock.paseo, {
      agentId: "child-race-arch",
      expectedTurnId: "turn-sub",
    });
    assert.equal(resArch.ok, false);
    assert.equal(resArch.code, "INVALID_TARGET");

    raceMutator = () => {
      mock.agents["child-race-reparent"]!.snapshot = makeMainAgentSnapshot({
        id: "child-race-reparent",
        parentAgentId: "main-other",
        activeTurn: { turnId: "turn-sub" },
      });
    };
    const resReparent = await controller.triggerManualSteer(mock.paseo, {
      agentId: "child-race-reparent",
      expectedTurnId: "turn-sub",
    });
    assert.equal(resReparent.ok, false);
    assert.equal(resReparent.code, "INVALID_TARGET");

    assert.equal(mock.sendCalls.length, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("CR P1-2: 手动 Steer 对齐慢工具时间戳/观测起点、跨回合 Todo 漂移与 lastActivityAt stuck，并隔离旧回合失败", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd001-autosteer-p1-2-"));
  try {
    let nowMs = 1_796_000_000_000;
    const settings = sessionDockSettingsSchema.parse({ autoSteerEnabled: false });
    const store = new SessionDockStateStore(tmpDir);

    const mock = createMockPaseo({
      "main-ok": {
        snapshot: makeMainAgentSnapshot({ id: "main-ok" }),
        entries: [],
      },
      // 1) 无 detail.durationMs 但有条目 timestamp 的 running 慢工具（主/子一致）
      "child-slow-ts": {
        snapshot: makeMainAgentSnapshot({
          id: "child-slow-ts",
          parentAgentId: "main-ok",
          activeTurn: { turnId: "turn-slow" },
        }),
        entries: [
          {
            turnId: "turn-slow",
            timestamp: new Date(nowMs - 25_000).toISOString(),
            item: {
              type: "tool_call",
              callId: "call-slow-ts",
              name: "shell",
              status: "running",
              error: null,
              detail: { type: "shell", command: "npm run build" },
            } as AgentTimelineItem,
          },
        ],
      },
      // 2) 无 detail.durationMs 且无条目 timestamp，依赖服务端 toolFirstSeenAt 轻量观测计时
      "main-slow-obs": {
        snapshot: makeMainAgentSnapshot({
          id: "main-slow-obs",
          activeTurn: { turnId: "turn-obs" },
          updatedAt: undefined,
        }),
        entries: [
          {
            turnId: "turn-obs",
            item: {
              type: "tool_call",
              callId: "call-slow-obs",
              name: "shell",
              status: "running",
              error: null,
              detail: { type: "shell", command: "sleep 30" },
            } as AgentTimelineItem,
          },
        ],
      },
      // 3) 跨回合 todo_drift（turn-1 建 Todo，turn-2 无关工具）
      "child-cross-todo": {
        snapshot: makeMainAgentSnapshot({
          id: "child-cross-todo",
          parentAgentId: "main-ok",
          activeTurn: { turnId: "turn-2" },
        }),
        entries: [
          {
            turnId: "turn-1",
            timestamp: new Date(nowMs - 60_000).toISOString(),
            item: {
              type: "todo",
              items: [
                { text: "修复登录鉴权", completed: false, status: "in_progress", activeForm: "修复登录鉴权" },
              ],
            } as AgentTimelineItem,
          },
          {
            turnId: "turn-2",
            timestamp: new Date(nowMs - 5_000).toISOString(),
            item: {
              type: "tool_call",
              callId: "c-css-1",
              name: "read",
              status: "completed",
              error: null,
              detail: { type: "read", filePath: "/styles/theme.css" },
            } as AgentTimelineItem,
          },
        ],
      },
      // 4) 旧回合 repeat_fail 不得泄漏到当前干净回合
      "child-old-fail-only": {
        snapshot: makeMainAgentSnapshot({
          id: "child-old-fail-only",
          parentAgentId: "main-ok",
          activeTurn: { turnId: "turn-2" },
        }),
        entries: [
          ...createRepeatFailTurnEntries("turn-1", nowMs - 80_000),
          {
            turnId: "turn-2",
            timestamp: new Date(nowMs - 2_000).toISOString(),
            item: {
              type: "tool_call",
              callId: "c-clean-1",
              name: "read",
              status: "completed",
              error: null,
              detail: { type: "read", filePath: "src/ok.ts" },
            } as AgentTimelineItem,
          },
        ],
      },
      // 5) 透传 lastActivityAt 触发 stuck（无 updatedAt 且尾窗为空）
      "child-stuck-activity": {
        snapshot: makeMainAgentSnapshot({
          id: "child-stuck-activity",
          parentAgentId: "main-ok",
          activeTurn: { turnId: "turn-stuck" },
          updatedAt: undefined,
          lastActivityAt: new Date(nowMs - 11 * 60_000).toISOString(),
        }),
        entries: [],
      },
    });

    const controller = new AutoSteerController({
      store,
      getSettings: () => settings,
      now: () => nowMs,
    });

    const slowTsRes = await controller.triggerManualSteer(mock.paseo, {
      agentId: "child-slow-ts",
      expectedTurnId: "turn-slow",
      issueKey: "slow_tool:call-slow-ts",
    });
    assert.equal(slowTsRes.ok, true);
    assert.equal(slowTsRes.code, "OK");

    const obsFirstRes = await controller.triggerManualSteer(mock.paseo, {
      agentId: "main-slow-obs",
      expectedTurnId: "turn-obs",
      issueKey: "slow_tool:call-slow-obs",
    });
    assert.equal(obsFirstRes.ok, false);
    assert.equal(obsFirstRes.code, "NO_ACTIVE_ISSUE");

    nowMs += 21_000;
    const obsSecondRes = await controller.triggerManualSteer(mock.paseo, {
      agentId: "main-slow-obs",
      expectedTurnId: "turn-obs",
      issueKey: "slow_tool:call-slow-obs",
    });
    assert.equal(obsSecondRes.ok, true);
    assert.equal(obsSecondRes.code, "OK");

    const todoDriftRes = await controller.triggerManualSteer(mock.paseo, {
      agentId: "child-cross-todo",
      expectedTurnId: "turn-2",
      issueKey: "todo_drift",
    });
    assert.equal(todoDriftRes.ok, true);
    assert.equal(todoDriftRes.code, "OK");

    const oldFailRes = await controller.triggerManualSteer(mock.paseo, {
      agentId: "child-old-fail-only",
      expectedTurnId: "turn-2",
    });
    assert.equal(oldFailRes.ok, false);
    assert.equal(oldFailRes.code, "NO_ACTIVE_ISSUE");

    const stuckRes = await controller.triggerManualSteer(mock.paseo, {
      agentId: "child-stuck-activity",
      expectedTurnId: "turn-stuck",
      issueKey: "stuck:idle",
    });
    assert.equal(stuckRes.ok, true);
    assert.equal(stuckRes.code, "OK");

    assert.equal(mock.sendCalls.length, 4);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
