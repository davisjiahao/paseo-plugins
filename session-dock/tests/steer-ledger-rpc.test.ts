import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { createSessionDockServer } from "../index.server";
import { AutoSteerController, type AutoSteerAgentSnapshotLike, type AutoSteerTimelineEntryLike } from "../server/auto-steer";
import { SessionDockStateStore, readStateFileUnlocked } from "../server/state";
import { evaluateSessionHud } from "../shared/hud-rules";
import {
  GetHudStateOutputSchema,
  GetSteerRequestStatusInputSchema,
  GetSteerRequestStatusOutputSchema,
  LEDGER_EPOCH_RE,
  MAX_CLIENT_CLOCK_SKEW_MS,
  STRUCTURED_REQUEST_ID_RE,
  TriggerSteerInputSchema,
  TriggerSteerOutputSchema,
  getHudStateRpc,
  getSteerRequestStatusRpc,
  triggerSteerRpc,
} from "../shared/rpc";
import { sessionDockSettingsSchema, type SessionDockSettings } from "../shared/settings";

// 原因：构造轻量隔离服务端测试台，真实经过 Zod RPC 输入/输出校验与 SessionDockStateStore 落盘队列；业务背景：覆盖 TC-MOB001-SD-08 与 SD-12；影响范围：steer-ledger-rpc.test.ts。
function createLedgerTestHarness(options: {
  baseDir: string;
  now?: () => number;
  store?: SessionDockStateStore;
  logger?: Pick<Console, "info" | "warn" | "error">;
}) {
  const initialSettings = sessionDockSettingsSchema.parse({});
  const rpcHandlers = new Map<
    string,
    {
      contract: PluginRpcContract;
      handler: (input: unknown, context: { paseo: unknown }) => Promise<unknown>;
    }
  >();

  const server: PluginServerContext = {
    registerSettings() {
      return {
        async read(): Promise<PluginSettingsState<typeof sessionDockSettingsSchema>> {
          return { status: "ready", revision: "rev-1", values: initialSettings };
        },
        subscribe() {
          return () => {};
        },
      } as never;
    },
    addHook() {
      return () => {};
    },
    on() {
      return () => {};
    },
    before() {
      return () => {};
    },
    handle: ((
      contract: PluginRpcContract,
      handler: (input: unknown, context: { paseo: unknown }) => Promise<unknown>,
    ) => {
      rpcHandlers.set(contract.name, { contract, handler });
    }) as PluginServerContext["handle"],
    registerProvider() {},
    registerUsageSource() {},
    registerWorktreeManager() {
      return () => {};
    },
  };

  const store = options.store ?? new SessionDockStateStore(options.baseDir, { now: options.now, logger: options.logger });
  const dispose = createSessionDockServer(server, {
    store,
    now: options.now,
    logger: options.logger,
    pollIntervalMs: 60_000,
  });

  async function invokeRpc<TOutput>(
    contract: PluginRpcContract,
    rawInput: unknown,
    paseo: unknown,
  ): Promise<TOutput> {
    const entry = rpcHandlers.get(contract.name);
    assert.ok(entry, `RPC ${contract.name} 未注册`);
    const parsedInput = entry.contract.input.parse(rawInput);
    const output = await entry.handler(parsedInput, { paseo });
    entry.contract.output.parse(output);
    return output as TOutput;
  }

  return { server, store, dispose, invokeRpc };
}

function makeSnapshot(
  overrides: Partial<AutoSteerAgentSnapshotLike> & { id: string },
): AutoSteerAgentSnapshotLike {
  return {
    workspaceId: "ws-1",
    provider: "agy",
    status: "running",
    parentAgentId: null,
    labels: {},
    metadata: {},
    background: false,
    internal: false,
    archivedAt: null,
    pendingPermissions: [],
    activeTurn: { turnId: "turn_9", startedAt: new Date(1_764_652_790_000).toISOString() },
    updatedAt: new Date(1_764_652_798_000).toISOString(),
    ...overrides,
  };
}

function makeLoopingEntries(turnId: string, baseMs: number): AutoSteerTimelineEntryLike[] {
  return Array.from({ length: 4 }, (_, idx) => ({
    turnId,
    timestamp: new Date(baseMs + idx * 1_000).toISOString(),
    item: {
      type: "tool_call",
      callId: `call_${idx}`,
      name: "read",
      status: "completed",
      detail: { type: "read", filePath: "/tmp/a.txt", offset: 1, limit: 10, content: "x" },
      error: null,
    } satisfies AgentTimelineItem,
  }));
}

const TEST_ISSUE_KEY =
  evaluateSessionHud({
    items: makeLoopingEntries("turn_9", 1_764_652_790_000),
    agentStatus: "running",
    activeTurnId: "turn_9",
    nowMs: 1_764_652_800_000,
  }).liveIssues[0]?.key ?? "";
assert.ok(TEST_ISSUE_KEY.startsWith("looping:same:"), `expected looping:same key, got ${TEST_ISSUE_KEY}`);

interface MockAgentState {
  snapshot: AutoSteerAgentSnapshotLike;
  entries: AutoSteerTimelineEntryLike[];
  onBeforeRefresh?: (callCount: number) => Promise<void> | void;
  onBeforeRefetch?: (callCount: number) => Promise<void> | void;
  onSend?: (text: string, options?: { activeTurnBehavior?: string }) => Promise<void> | void;
}

function createMockPaseo(
  agents: Record<string, MockAgentState>,
  options: { hostId?: string } = {},
) {
  const sendCounts = new Map<string, number>();
  const refreshCounts = new Map<string, number>();
  const refetchCounts = new Map<string, number>();

  const paseo = {
    ...(options.hostId ? { hostId: options.hostId } : {}),
    agents: {
      async list() {
        return {
          entries: Object.values(agents).map((a) => ({ agent: a.snapshot })),
        };
      },
      ref(id: string) {
        return {
          get archivedAt() {
            return agents[id]?.snapshot.archivedAt ?? null;
          },
          get activeTurn() {
            return agents[id]?.snapshot.activeTurn ?? null;
          },
          current() {
            return agents[id]?.snapshot ?? null;
          },
          async refresh() {
            const count = (refreshCounts.get(id) ?? 0) + 1;
            refreshCounts.set(id, count);
            const state = agents[id];
            if (!state) return null;
            await state.onBeforeRefresh?.(count);
            return { agent: state.snapshot };
          },
          timeline: {
            async refetch() {
              const count = (refetchCounts.get(id) ?? 0) + 1;
              refetchCounts.set(id, count);
              const state = agents[id];
              if (!state) return { entries: [] };
              await state.onBeforeRefetch?.(count);
              return { entries: state.entries };
            },
          },
          async send(text: string, sendOpts?: { activeTurnBehavior?: "steer" | "interrupt" | "queue" }) {
            const state = agents[id];
            sendCounts.set(id, (sendCounts.get(id) ?? 0) + 1);
            await state?.onSend?.(text, sendOpts);
            return { ok: true };
          },
        };
      },
    },
  };

  return {
    paseo,
    getSendCount: (id: string) => sendCounts.get(id) ?? 0,
    totalSendCount: () => [...sendCounts.values()].reduce((acc, n) => acc + n, 0),
  };
}

function makeRequestId(epoch: string, createdAtMs: number, hexSuffix = "a1b2c3d4e5f6"): string {
  return `steer_${epoch}_${createdAtMs}_${hexSuffix}`;
}

test("TC-MOB001-SD-08 Schema: 结构化 requestId 校验拒绝 UUIDv4 与无代次键，兼容旧客户端不传 requestId", () => {
  assert.equal(MAX_CLIENT_CLOCK_SKEW_MS, 5_000);
  assert.equal(LEDGER_EPOCH_RE.test("ep_9a1b2c3d4e5f"), true);
  assert.equal(STRUCTURED_REQUEST_ID_RE.test("steer_ep_9a1b2c3d4e5f_1764652800000_a1b2c3d4e5f6"), true);

  // 原因：旧客户端不传 requestId 必须合法通过；业务背景：向后兼容；影响范围：TriggerSteerInputSchema。
  assert.equal(
    TriggerSteerInputSchema.safeParse({ agentId: "c01", expectedTurnId: "turn_9" }).success,
    true,
  );
  // 原因：合法结构化 requestId 与 hostId 必须通过；业务背景：新客户端契约；影响范围：TriggerSteerInputSchema。
  assert.equal(
    TriggerSteerInputSchema.safeParse({
      agentId: "c01",
      expectedTurnId: "turn_9",
      hostId: "H1",
      issueKey: "stall:tool",
      requestId: "steer_ep_9a1b2c3d4e5f_1764652800000_a1b2c3d4e5f6",
    }).success,
    true,
  );
  // 原因：严禁 UUIDv4、空串与无 epoch 键通过 Schema 校验；业务背景：SP-01；影响范围：TriggerSteerInputSchema。
  assert.equal(
    TriggerSteerInputSchema.safeParse({
      agentId: "c01",
      expectedTurnId: "turn_9",
      requestId: "550e8400-e29b-41d4-a716-446655440000",
    }).success,
    false,
  );
  assert.equal(
    TriggerSteerInputSchema.safeParse({
      agentId: "c01",
      expectedTurnId: "turn_9",
      requestId: "steer_1764652800000_a1b2c3d4e5f6",
    }).success,
    false,
  );
  assert.equal(
    TriggerSteerInputSchema.safeParse({
      agentId: "c01",
      expectedTurnId: "turn_9",
      requestId: "",
    }).success,
    false,
  );

  // 原因：校验 GetSteerRequestStatusInputSchema 与 ResultSchema（含 UNAUTHORIZED_OR_UNKNOWN）；业务背景：CONTRACT-MOB001-session-dock-04；影响范围：shared/rpc.ts。
  assert.equal(
    GetSteerRequestStatusInputSchema.safeParse({
      requestId: "steer_ep_9a1b2c3d4e5f_1764652800000_a1b2c3d4e5f6",
      agentId: "c01",
      parentAgentId: "p01",
    }).success,
    true,
  );
  assert.equal(
    GetSteerRequestStatusOutputSchema.safeParse({
      ok: false,
      code: "UNAUTHORIZED_OR_UNKNOWN",
      supportsRequestLedger: true,
      ledgerVersion: 1,
      ledgerEpoch: "ep_9a1b2c3d4e5f",
      ledgerInitializedAtMs: 1_764_652_800_000,
      oldestRetainedCreatedAtMs: null,
      record: null,
    }).success,
    true,
  );
  assert.equal(
    TriggerSteerOutputSchema.safeParse({
      ok: false,
      code: "LEDGER_FULL_IN_FLIGHT",
      message: "full",
      requestId: "steer_ep_9a1b2c3d4e5f_1764652800001_a1b2c3d4",
      replayed: false,
      executed: false,
    }).success,
    true,
  );
  assert.equal(
    GetHudStateOutputSchema.safeParse({
      ok: true,
      code: "OK",
      message: "ok",
      supportsRequestLedger: true,
      ledgerVersion: 1,
      ledgerEpoch: "ep_9a1b2c3d4e5f",
      ledgerInitializedAtMs: 1_764_652_800_000,
      oldestRetainedCreatedAtMs: null,
      state: {
        agentId: "p01",
        summary: null,
        summaryRunning: false,
        autoSteer: { turnId: "turn_9", count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
        supportsRequestLedger: true,
        ledgerVersion: 1,
        ledgerEpoch: "ep_9a1b2c3d4e5f",
        ledgerInitializedAtMs: 1_764_652_800_000,
        oldestRetainedCreatedAtMs: null,
        recentSteerRequests: {},
      },
    }).success,
    true,
  );
});

test("TC-MOB001-SD-08 A/J: 同键并发 reserved_pre_send、4 元组冲突、正常发送与重放、旧客户端无 requestId 兼容", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd-ledger-a-"));
  const fakeNow = 1_764_652_800_000;
  try {
    const harness = createLedgerTestHarness({ baseDir: tmpDir, now: () => fakeNow });
    let holdFirstRefetch!: () => void;
    const firstRefetchPaused = new Promise<void>((resolve) => {
      holdFirstRefetch = resolve;
    });
    let notifyFirstRefetchStarted!: () => void;
    const firstRefetchStarted = new Promise<void>((resolve) => {
      notifyFirstRefetchStarted = resolve;
    });

    const mock = createMockPaseo({
      p01: { snapshot: makeSnapshot({ id: "p01" }), entries: [] },
      c01: {
        snapshot: makeSnapshot({
          id: "c01",
          parentAgentId: "p01",
          labels: { "paseo.parent-agent-id": "p01" },
        }),
        entries: makeLoopingEntries("turn_9", fakeNow - 10_000),
        async onBeforeRefetch(callCount) {
          if (callCount === 1) {
            notifyFirstRefetchStarted();
            await firstRefetchPaused;
          }
        },
      },
      c02: {
        snapshot: makeSnapshot({
          id: "c02",
          parentAgentId: "p01",
          labels: { "paseo.parent-agent-id": "p01" },
        }),
        entries: makeLoopingEntries("turn_9", fakeNow - 10_000),
      },
    });

    const hud = await harness.invokeRpc<any>(getHudStateRpc, { agentId: "p01" }, mock.paseo);
    assert.equal(hud.state.supportsRequestLedger, true);
    assert.equal(hud.state.ledgerVersion, 1);
    assert.match(hud.state.ledgerEpoch, LEDGER_EPOCH_RE);
    const epoch = hud.state.ledgerEpoch as string;
    const reqId = makeRequestId(epoch, fakeNow + 1);

    // 1. 发起首请求并扣住在途预占后边界
    const firstPromise = harness.invokeRpc<any>(
      triggerSteerRpc,
      {
        agentId: "c01",
        hostId: "H1",
        expectedTurnId: "turn_9",
        issueKey: TEST_ISSUE_KEY,
        requestId: reqId,
      },
      mock.paseo,
    );
    await firstRefetchStarted;

    // 2. 验证磁盘已有 reserved_pre_send 且版本仍为 1
    const diskState = await harness.store.readState();
    assert.equal(diskState.version, 1);
    assert.equal(diskState.manualSteerRequests?.[reqId]?.status, "reserved_pre_send");

    // 3. 并发同键同四元组 -> SEND_IN_PROGRESS，严禁返回 executed: false
    const inFlightRes = await harness.invokeRpc<any>(
      triggerSteerRpc,
      {
        agentId: "c01",
        hostId: "H1",
        expectedTurnId: "turn_9",
        issueKey: TEST_ISSUE_KEY,
        requestId: reqId,
      },
      mock.paseo,
    );
    assert.equal(inFlightRes.ok, false);
    assert.equal(inFlightRes.code, "SEND_IN_PROGRESS");
    assert.equal(inFlightRes.outcome, "reserved_pre_send");
    assert.equal("executed" in inFlightRes && inFlightRes.executed !== undefined, false);

    // 4. 并发同键变更 Host / 目标 / 回合 / issueKey(payloadHash) -> REQUEST_ID_CONFLICT, executed: false
    for (const conflictPayload of [
      { agentId: "c01", hostId: "H2", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY, requestId: reqId },
      { agentId: "c02", hostId: "H1", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY, requestId: reqId },
      { agentId: "c01", hostId: "H1", expectedTurnId: "turn_10", issueKey: TEST_ISSUE_KEY, requestId: reqId },
      { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: "stall:tool", requestId: reqId },
    ]) {
      const conflictRes = await harness.invokeRpc<any>(triggerSteerRpc, conflictPayload, mock.paseo);
      assert.equal(conflictRes.ok, false);
      assert.equal(conflictRes.code, "REQUEST_ID_CONFLICT");
      assert.equal(conflictRes.executed, false);
    }
    assert.equal(mock.getSendCount("c01"), 0);

    // 5. 释放首请求完成发送，并同绑定重放
    holdFirstRefetch();
    const firstRes = await firstPromise;
    assert.equal(firstRes.ok, true);
    assert.equal(firstRes.code, "OK");
    assert.equal(firstRes.replayed, false);
    assert.equal(firstRes.executed, true);
    assert.equal(firstRes.outcome, "sent");
    assert.ok(firstRes.autoSteerSnapshot);
    assert.equal(mock.getSendCount("c01"), 1);

    const replayRes = await harness.invokeRpc<any>(
      triggerSteerRpc,
      {
        agentId: "c01",
        hostId: "H1",
        expectedTurnId: "turn_9",
        issueKey: TEST_ISSUE_KEY,
        requestId: reqId,
      },
      mock.paseo,
    );
    assert.equal(replayRes.ok, true);
    assert.equal(replayRes.replayed, true);
    assert.equal(replayRes.executed, true);
    assert.equal(replayRes.outcome, "sent");
    assert.equal(mock.getSendCount("c01"), 1);

    // 6. Row J: 旧客户端不传 requestId 正常执行
    const legacyRes = await harness.invokeRpc<any>(
      triggerSteerRpc,
      { agentId: "c01", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY },
      mock.paseo,
    );
    assert.equal(legacyRes.ok, true);
    assert.equal(mock.getSendCount("c01"), 2);

    harness.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("TC-MOB001-SD-08 B/E: 64 条上限仅淘汰最旧终态并推进水位，已淘汰键重投 0 send；全在途满额返回 LEDGER_FULL_IN_FLIGHT", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd-ledger-be-"));
  const fakeNow = 1_764_652_800_000;
  try {
    const harness = createLedgerTestHarness({ baseDir: tmpDir, now: () => fakeNow });
    const mock = createMockPaseo({
      p01: { snapshot: makeSnapshot({ id: "p01" }), entries: [] },
      c01: {
        snapshot: makeSnapshot({ id: "c01", parentAgentId: "p01" }),
        entries: makeLoopingEntries("turn_9", fakeNow - 10_000),
      },
    });
    const hud = await harness.invokeRpc<any>(getHudStateRpc, { agentId: "p01" }, mock.paseo);
    const epoch = hud.state.ledgerEpoch as string;

    // 1. 首发旧键 (T+1)，send 1
    const oldReqId = makeRequestId(epoch, fakeNow + 1, "00000001");
    const firstSend = await harness.invokeRpc<any>(
      triggerSteerRpc,
      { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY, requestId: oldReqId },
      mock.paseo,
    );
    assert.equal(firstSend.ok, true);
    assert.equal(mock.getSendCount("c01"), 1);

    // 2. 通过夹具补齐 63 条更晚记录（含 1 条较旧的 reserved_pre_send 在途记录与 62 条较新终态）
    await harness.store.updateState((s) => {
      const nextRequests = { ...(s.manualSteerRequests ?? {}) };
      const inFlightId = makeRequestId(epoch, fakeNow + 2, "00000002");
      nextRequests[inFlightId] = {
        requestId: inFlightId,
        hostId: "H1",
        agentId: "c01",
        parentAgentId: "p01",
        expectedTurnId: "turn_9",
        issueKey: TEST_ISSUE_KEY,
        payloadHash: "h",
        status: "reserved_pre_send",
        code: "SEND_IN_PROGRESS",
        message: "in flight",
        executed: null,
        autoSteer: { turnId: "turn_9", count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
        createdAtMs: fakeNow + 2,
        updatedAt: fakeNow + 2,
      };
      for (let i = 3; i <= 64; i++) {
        const id = makeRequestId(epoch, fakeNow + i, i.toString(16).padStart(8, "0"));
        nextRequests[id] = {
          requestId: id,
          hostId: "H1",
          agentId: "c01",
          parentAgentId: "p01",
          expectedTurnId: "turn_9",
          issueKey: TEST_ISSUE_KEY,
          payloadHash: "h",
          status: "sent",
          code: "OK",
          message: "ok",
          executed: true,
          autoSteer: { turnId: "turn_9", count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
          createdAtMs: fakeNow + i,
          updatedAt: fakeNow + i,
        };
      }
      return { ...s, manualSteerRequests: nextRequests };
    });

    // 3. 用发前拒绝（无效 issueKey）触发第 65 条入账与终态淘汰，保持 send 计数仍为 1
    const triggerEvictId = makeRequestId(epoch, fakeNow + 100, "00000065");
    const evictRes = await harness.invokeRpc<any>(
      triggerSteerRpc,
      { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: "nonexistent:issue", requestId: triggerEvictId },
      mock.paseo,
    );
    assert.equal(evictRes.ok, false);
    assert.equal(evictRes.code, "NO_ACTIVE_ISSUE");
    assert.equal(evictRes.executed, false);
    assert.equal(mock.getSendCount("c01"), 1);

    const afterEvictState = await harness.store.readState();
    assert.equal(Object.keys(afterEvictState.manualSteerRequests ?? {}).length, 64);
    assert.equal(afterEvictState.manualSteerRequests?.[oldReqId], undefined);
    // 在途记录必须保留不被淘汰
    assert.equal(
      afterEvictState.manualSteerRequests?.[makeRequestId(epoch, fakeNow + 2, "00000002")]?.status,
      "reserved_pre_send",
    );
    assert.equal(afterEvictState.oldestRetainedCreatedAtMs, fakeNow + 1);

    // 4. 直接向写 RPC 重投已淘汰键 oldReqId -> REQUEST_ID_EXPIRED_OR_UNKNOWN, executed=false, 新增 send 0
    const replayEvicted = await harness.invokeRpc<any>(
      triggerSteerRpc,
      { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY, requestId: oldReqId },
      mock.paseo,
    );
    assert.equal(replayEvicted.ok, false);
    assert.equal(replayEvicted.code, "REQUEST_ID_EXPIRED_OR_UNKNOWN");
    assert.equal(replayEvicted.replayed, false);
    assert.equal(replayEvicted.executed, false);
    assert.equal(mock.getSendCount("c01"), 1);

    // 5. Row E: 将 64 个槽位全部设为 reserved_pre_send，送第 65 个合法新键 -> LEDGER_FULL_IN_FLIGHT
    await harness.store.updateState((s) => {
      const allInFlight: Record<string, any> = {};
      for (let i = 10; i < 74; i++) {
        const id = makeRequestId(epoch, fakeNow + 200 + i, i.toString(16).padStart(8, "0"));
        allInFlight[id] = {
          requestId: id,
          hostId: "H1",
          agentId: "c01",
          parentAgentId: "p01",
          expectedTurnId: "turn_9",
          issueKey: TEST_ISSUE_KEY,
          payloadHash: "h",
          status: "reserved_pre_send",
          code: "SEND_IN_PROGRESS",
          message: "in flight",
          executed: null,
          autoSteer: { turnId: "turn_9", count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
          createdAtMs: fakeNow + 200 + i,
          updatedAt: fakeNow + 200 + i,
        };
      }
      return { ...s, manualSteerRequests: allInFlight };
    });
    const fullRes = await harness.invokeRpc<any>(
      triggerSteerRpc,
      {
        agentId: "c01",
        hostId: "H1",
        expectedTurnId: "turn_9",
        issueKey: TEST_ISSUE_KEY,
        requestId: makeRequestId(epoch, fakeNow + 500, "ffffffff"),
      },
      mock.paseo,
    );
    assert.equal(fullRes.ok, false);
    assert.equal(fullRes.code, "LEDGER_FULL_IN_FLIGHT");
    assert.equal(fullRes.executed, false);
    assert.equal(fullRes.replayed, false);
    assert.equal(mock.getSendCount("c01"), 1);
    const afterFullState = await harness.store.readState();
    assert.equal(Object.keys(afterFullState.manualSteerRequests ?? {}).length, 64);

    harness.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("TC-MOB001-SD-08 C/D: 丢账本重建新 epoch 隔离 0ms 与 +30s 旧键；边界水位、不安全整数与损坏剔除拦截", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd-ledger-cd-"));
  let fakeNow = 1_764_652_800_000;
  try {
    const harness1 = createLedgerTestHarness({ baseDir: tmpDir, now: () => fakeNow });
    const mock = createMockPaseo({
      p01: { snapshot: makeSnapshot({ id: "p01" }), entries: [] },
      c01: {
        snapshot: makeSnapshot({ id: "c01", parentAgentId: "p01" }),
        entries: makeLoopingEntries("turn_9", fakeNow - 10_000),
      },
    });
    const hud1 = await harness1.invokeRpc<any>(getHudStateRpc, { agentId: "p01" }, mock.paseo);
    const oldEpoch = hud1.state.ledgerEpoch as string;
    harness1.dispose();

    // 模拟旧写盘器丢弃 manualSteerRequests 与 ledgerEpoch（仅留 v1 基础字段）
    const statePath = path.join(tmpDir, "state.json");
    await writeFile(
      statePath,
      JSON.stringify({
        version: 1,
        dispatchedChildren: { c01: { parentAgentId: "p01", createdAt: new Date(fakeNow).toISOString() } },
        reportedTurns: {},
      }),
      "utf8",
    );

    // 重启在 T
    const mockRestarted = createMockPaseo({
      p01: { snapshot: makeSnapshot({ id: "p01" }), entries: [] },
      c01: {
        snapshot: makeSnapshot({ id: "c01", parentAgentId: "p01" }),
        entries: makeLoopingEntries("turn_9", fakeNow - 10_000),
      },
      c02: {
        snapshot: makeSnapshot({ id: "c02", parentAgentId: "p01" }),
        entries: makeLoopingEntries("turn_9", fakeNow - 10_000),
      },
    });
    const harness2 = createLedgerTestHarness({ baseDir: tmpDir, now: () => fakeNow });
    const hud2 = await harness2.invokeRpc<any>(getHudStateRpc, { agentId: "p01" }, mockRestarted.paseo);
    const newEpoch = hud2.state.ledgerEpoch as string;
    assert.notEqual(newEpoch, oldEpoch);
    assert.equal(hud2.state.ledgerInitializedAtMs, fakeNow);

    // 旧代次 0ms 与 +30s 样本均拒写 REQUEST_ID_EXPIRED_OR_UNKNOWN, executed: false, send 0
    for (const oldKey of [makeRequestId(oldEpoch, fakeNow, "11111111"), makeRequestId(oldEpoch, fakeNow + 30_000, "22222222")]) {
      const res = await harness2.invokeRpc<any>(
        triggerSteerRpc,
        { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY, requestId: oldKey },
        mockRestarted.paseo,
      );
      assert.equal(res.ok, false);
      assert.equal(res.code, "REQUEST_ID_EXPIRED_OR_UNKNOWN");
      assert.equal(res.executed, false);
      assert.equal(mockRestarted.getSendCount("c01"), 0);
    }

    // 推进服务端时钟至 T+30001ms（旧 +30s 此时处于未来容许窗内且晚于初始化水位），旧 epoch 仍拒，同时间戳新 epoch 成功
    fakeNow += 30_001;
    const oldAfterAdvance = await harness2.invokeRpc<any>(
      triggerSteerRpc,
      {
        agentId: "c01",
        hostId: "H1",
        expectedTurnId: "turn_9",
        issueKey: TEST_ISSUE_KEY,
        requestId: makeRequestId(oldEpoch, 1_764_652_830_000, "22222222"),
      },
      mockRestarted.paseo,
    );
    assert.equal(oldAfterAdvance.code, "REQUEST_ID_EXPIRED_OR_UNKNOWN");
    assert.equal(mockRestarted.getSendCount("c01"), 0);

    const newEpochOk = await harness2.invokeRpc<any>(
      triggerSteerRpc,
      {
        agentId: "c01",
        hostId: "H1",
        expectedTurnId: "turn_9",
        issueKey: TEST_ISSUE_KEY,
        requestId: makeRequestId(newEpoch, 1_764_652_830_000, "33333333"),
      },
      mockRestarted.paseo,
    );
    assert.equal(newEpochOk.ok, true);
    assert.equal(mockRestarted.getSendCount("c01"), 1);

    // Row D 边界：初始化水位相等/更早、不安全整数、未来 +5001 拒写；+5000 与损坏剔除水位边界验证
    const initMs = hud2.state.ledgerInitializedAtMs as number;
    for (const badId of [
      makeRequestId(newEpoch, initMs, "44444444"),
      makeRequestId(newEpoch, initMs - 1, "55555555"),
      makeRequestId(newEpoch, fakeNow + 5_001, "66666666"),
      `steer_${newEpoch}_99999999999999999_77777777`,
    ]) {
      const r = await harness2.invokeRpc<any>(
        triggerSteerRpc,
        { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY, requestId: badId },
        mockRestarted.paseo,
      );
      assert.equal(r.code, "REQUEST_ID_EXPIRED_OR_UNKNOWN");
      assert.equal(r.executed, false);
    }
    assert.equal(mockRestarted.getSendCount("c01"), 1);

    // 原因：CR P1-7 接入同目标冷却后，时钟偏移边界正对照改用独立目标 c02，保留原 fakeNow 与 +5000ms 时钟偏移边界语义。
    const skewBoundaryOk = await harness2.invokeRpc<any>(
      triggerSteerRpc,
      {
        agentId: "c02",
        hostId: "H1",
        expectedTurnId: "turn_9",
        issueKey: TEST_ISSUE_KEY,
        requestId: makeRequestId(newEpoch, fakeNow + 5_000, "88888888"),
      },
      mockRestarted.paseo,
    );
    assert.equal(skewBoundaryOk.ok, true);
    assert.equal(mockRestarted.getSendCount("c02"), 1);
    assert.equal(mockRestarted.getSendCount("c01"), 1);

    // 注入单条损坏 manualSteerRequests 记录触发剔除并单调推进 lastCorruptPrunedAtMs
    const rawJson = JSON.parse(await readFile(statePath, "utf8"));
    rawJson.manualSteerRequests["corrupt-entry"] = { broken: true };
    await writeFile(statePath, JSON.stringify(rawJson), "utf8");
    const prunedRes = await readStateFileUnlocked(statePath, fakeNow);
    assert.equal(prunedRes.ok, true);
    assert.equal(prunedRes.state.manualSteerRequests?.["corrupt-entry"], undefined);
    assert.equal(prunedRes.state.lastCorruptPrunedAtMs, fakeNow);

    // 损坏剔除水位相等键被拒绝
    const atCorruptWatermark = await harness2.invokeRpc<any>(
      triggerSteerRpc,
      {
        agentId: "c01",
        hostId: "H1",
        expectedTurnId: "turn_9",
        issueKey: TEST_ISSUE_KEY,
        requestId: makeRequestId(newEpoch, fakeNow, "99999999"),
      },
      mockRestarted.paseo,
    );
    assert.equal(atCorruptWatermark.code, "REQUEST_ID_EXPIRED_OR_UNKNOWN");
    assert.equal(atCorruptWatermark.executed, false);
    assert.equal(mockRestarted.getSendCount("c01"), 1);

    // 整文件 JSON 损坏时 readState 返回空视图但 updateState 绝不盲写覆盖
    await writeFile(statePath, "{broken-json", "utf8");
    const degraded = await harness2.store.readState();
    assert.deepEqual(degraded.dispatchedChildren, {});
    await assert.rejects(() => harness2.store.updateState((s) => ({ ...s })));

    harness2.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("TC-MOB001-SD-08 F/H/I: 发前拒写 rejected_pre_send、send 抛错/写盘失败归 unknown_after_send 脱敏、权威归属与跨重启资格核验", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd-ledger-fhi-"));
  let fakeNow = 1_764_652_800_000;
  const loggedErrors: string[] = [];
  const logger = {
    info() {},
    warn() {},
    error(...args: unknown[]) {
      loggedErrors.push(args.map(String).join(" "));
    },
  };
  try {
    const store = new SessionDockStateStore(tmpDir, { now: () => fakeNow, logger });
    await store.markDispatchedTask("c01", "p01", new Date(fakeNow - 60_000).toISOString());

    const harness = createLedgerTestHarness({ baseDir: tmpDir, now: () => fakeNow, store, logger });
    let mutateOnPostRead = false;
    let throwOnSend = false;
    const mock = createMockPaseo(
      {
        p01: { snapshot: makeSnapshot({ id: "p01" }), entries: [] },
        c01: {
          snapshot: makeSnapshot({
            id: "c01",
            parentAgentId: "p01",
            labels: { "paseo.parent-agent-id": "p01" },
          }),
          entries: makeLoopingEntries("turn_9", fakeNow - 10_000),
          async onSend() {
            if (throwOnSend) {
              throw new Error("DAEMON_CONNECTION_LOST token=sk-secret-abc123456789");
            }
          },
        },
      },
      { hostId: "H1" },
    );

    const hud = await harness.invokeRpc<any>(getHudStateRpc, { agentId: "p01" }, mock.paseo);
    const epoch = hud.state.ledgerEpoch as string;

    // 0. 直调 triggerManualSteer 对 UUIDv4 / 无代次键也拒写 REQUEST_ID_EXPIRED_OR_UNKNOWN 且 0 次 send
    const directCtrl = new AutoSteerController({ store, now: () => fakeNow, logger });
    for (const badDirectId of ["550e8400-e29b-41d4-a716-446655440000", "steer_1764652800000_a1b2c3d4"]) {
      const directRes = await directCtrl.triggerManualSteer(mock.paseo, {
        agentId: "c01",
        hostId: "H1",
        expectedTurnId: "turn_9",
        issueKey: TEST_ISSUE_KEY,
        requestId: badDirectId,
      });
      assert.equal(directRes.ok, false);
      assert.equal(directRes.code, "REQUEST_ID_EXPIRED_OR_UNKNOWN");
      assert.equal(directRes.executed, false);
      assert.equal(mock.getSendCount("c01"), 0);
    }

    // 1. Row F(1): 预占后权限变 pending -> 写 rejected_pre_send, executed: false, send: 0
    const agentsMap: { p01: MockAgentState; c01: MockAgentState } = {
      p01: { snapshot: makeSnapshot({ id: "p01" }), entries: [] },
      c01: {
        snapshot: makeSnapshot({
          id: "c01",
          parentAgentId: "p01",
          labels: { "paseo.parent-agent-id": "p01" },
        }),
        entries: makeLoopingEntries("turn_9", fakeNow - 10_000),
        async onBeforeRefresh(callCount: number) {
          if (mutateOnPostRead && callCount >= 2) {
            agentsMap.c01.snapshot = makeSnapshot({
              id: "c01",
              parentAgentId: "p01",
              labels: { "paseo.parent-agent-id": "p01" },
              pendingPermissions: [{ id: "perm-1" }],
            });
          }
        },
        async onSend() {
          if (throwOnSend) {
            throw new Error("Authorization: Bearer secret_tok_9876543210");
          }
        },
      },
    };
    const mock2 = createMockPaseo(agentsMap, { hostId: "H1" });

    mutateOnPostRead = true;
    const preRejectId = makeRequestId(epoch, fakeNow + 10, "aa000001");
    const preRejectRes = await harness.invokeRpc<any>(
      triggerSteerRpc,
      { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY, requestId: preRejectId },
      mock2.paseo,
    );
    assert.equal(preRejectRes.ok, false);
    assert.equal(preRejectRes.code, "PERMISSION_PENDING");
    assert.equal(preRejectRes.executed, false);
    assert.equal(preRejectRes.outcome, "rejected_pre_send");
    assert.equal(mock2.getSendCount("c01"), 0);

    // 2. 恢复正常后用新键触发 send() 抛错 -> SEND_FAILED + unknown_after_send + 脱敏 + 不得有 executed: false
    mutateOnPostRead = false;
    agentsMap.c01.snapshot = makeSnapshot({
      id: "c01",
      parentAgentId: "p01",
      labels: { "paseo.parent-agent-id": "p01" },
    });
    throwOnSend = true;
    const sendErrId = makeRequestId(epoch, fakeNow + 11, "aa000002");
    const sendErrRes = await harness.invokeRpc<any>(
      triggerSteerRpc,
      { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY, requestId: sendErrId },
      mock2.paseo,
    );
    assert.equal(sendErrRes.ok, false);
    assert.equal(sendErrRes.code, "SEND_FAILED");
    assert.equal(sendErrRes.outcome, "unknown_after_send");
    assert.equal("executed" in sendErrRes && sendErrRes.executed !== undefined, false);
    assert.equal(sendErrRes.message.includes("secret_tok_9876543210"), false);
    assert.equal(mock2.getSendCount("c01"), 1);

    // 3. send 成功但 sent 写盘失败 -> 返回 unknown_after_send（无 executed: false），磁盘保留 reserved_pre_send 与脱敏日志
    // 原因：推进时钟越过前序 unknown_after_send 对 (c01, turn_9) 的冷却窗（CR P1-7）。
    fakeNow += 300_001;
    throwOnSend = false;
    const realUpdateState = store.updateState.bind(store);
    let failNextSentWrite = false;
    store.updateState = async (updater) => {
      if (failNextSentWrite) {
        failNextSentWrite = false;
        throw new Error("EIO disk error Bearer secret_write_fail_token");
      }
      return realUpdateState(updater);
    };
    const origSend = agentsMap.c01.onSend;
    agentsMap.c01.onSend = async (text, sendOpts) => {
      failNextSentWrite = true;
      await origSend?.(text, sendOpts);
    };
    const sentWriteFailId = makeRequestId(epoch, fakeNow + 12, "aa000003");
    const writeFailRes = await harness.invokeRpc<any>(
      triggerSteerRpc,
      { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY, requestId: sentWriteFailId },
      mock2.paseo,
    );
    assert.equal(writeFailRes.ok, false);
    assert.equal(writeFailRes.code, "SEND_FAILED");
    assert.equal(writeFailRes.outcome, "unknown_after_send");
    assert.equal("executed" in writeFailRes && writeFailRes.executed !== undefined, false);
    assert.equal(writeFailRes.message.includes("secret_write_fail_token"), false);
    assert.equal(loggedErrors.some((line) => line.includes("secret_write_fail_token")), false);
    const persistedAfterWriteFail = await store.readState();
    assert.equal(persistedAfterWriteFail.manualSteerRequests?.[sentWriteFailId]?.status, "reserved_pre_send");

    // 4. 正常发送成功一条记录用于 Row H 权威鉴权回查
    // 原因：推进时钟越过前序 reserved_pre_send 对 (c01, turn_9) 的冷却窗（CR P1-7）。
    fakeNow += 300_001;
    agentsMap.c01.onSend = undefined;
    const validSentId = makeRequestId(epoch, fakeNow + 13, "aa000004");
    const validSentRes = await harness.invokeRpc<any>(
      triggerSteerRpc,
      { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY, requestId: validSentId },
      mock2.paseo,
    );
    assert.equal(validSentRes.ok, true);

    // 4a. 合法父 p01 与直属子 c01 权威回查成功
    const statusOk = await harness.invokeRpc<any>(
      getSteerRequestStatusRpc,
      { requestId: validSentId, agentId: "c01", parentAgentId: "p01" },
      mock2.paseo,
    );
    assert.equal(statusOk.ok, true);
    assert.equal(statusOk.code, "OK");
    assert.equal(statusOk.record.requestId, validSentId);
    assert.equal(statusOk.record.status, "sent");

    // 4b. c01 中途失去资格（如被归档），但 Host 标签与 dispatchedChildren 仍能证实归属于合格 p01 -> 仍可回查
    agentsMap.c01.snapshot = makeSnapshot({
      id: "c01",
      parentAgentId: "p01",
      labels: { "paseo.parent-agent-id": "p01" },
      archivedAt: new Date(fakeNow).toISOString(),
    });
    const statusAfterChildArchived = await harness.invokeRpc<any>(
      getSteerRequestStatusRpc,
      { requestId: validSentId, agentId: "c01", parentAgentId: "p01" },
      mock2.paseo,
    );
    assert.equal(statusAfterChildArchived.ok, true);
    assert.equal(statusAfterChildArchived.record.requestId, validSentId);

    // 4c. 跨 Host H2 拒绝
    const mockH2 = createMockPaseo(agentsMap, { hostId: "H2" });
    const crossHostRes = await harness.invokeRpc<any>(
      getSteerRequestStatusRpc,
      { requestId: validSentId, agentId: "c01", parentAgentId: "p01" },
      mockH2.paseo,
    );
    assert.equal(crossHostRes.ok, false);
    assert.equal(crossHostRes.code, "UNAUTHORIZED_OR_UNKNOWN");
    assert.equal(crossHostRes.record, null);

    // 4d. 冒用 parentAgentId / 两权威源都缺失 / 父角色不合格 -> UNAUTHORIZED_OR_UNKNOWN
    const wrongParentRes = await harness.invokeRpc<any>(
      getSteerRequestStatusRpc,
      { requestId: validSentId, agentId: "c01", parentAgentId: "otherMain" },
      mock2.paseo,
    );
    assert.equal(wrongParentRes.ok, false);
    assert.equal(wrongParentRes.code, "UNAUTHORIZED_OR_UNKNOWN");
    assert.equal(wrongParentRes.record, null);

    // 移除 Host 标签且清空 dispatchedChildren，即使自报 parentAgentId === "p01" 仍拒
    agentsMap.c01.snapshot = makeSnapshot({ id: "c01", parentAgentId: null, labels: {} });
    await store.updateState((s) => ({ ...s, dispatchedChildren: {} }));
    const missingAuthRes = await harness.invokeRpc<any>(
      getSteerRequestStatusRpc,
      { requestId: validSentId, agentId: "c01", parentAgentId: "p01" },
      mock2.paseo,
    );
    assert.equal(missingAuthRes.ok, false);
    assert.equal(missingAuthRes.code, "UNAUTHORIZED_OR_UNKNOWN");
    assert.equal(missingAuthRes.record, null);

    // 父角色不合格（background=true）也拒
    agentsMap.c01.snapshot = makeSnapshot({ id: "c01", parentAgentId: "p01", labels: { "paseo.parent-agent-id": "p01" } });
    agentsMap.p01.snapshot = makeSnapshot({ id: "p01", background: true });
    const badParentRes = await harness.invokeRpc<any>(
      getSteerRequestStatusRpc,
      { requestId: validSentId, agentId: "c01", parentAgentId: "p01" },
      mock2.paseo,
    );
    assert.equal(badParentRes.ok, false);
    assert.equal(badParentRes.code, "UNAUTHORIZED_OR_UNKNOWN");
    assert.equal(badParentRes.record, null);

    // 4e. get-hud-state 不泄露非直属/未证实记录
    agentsMap.p01.snapshot = makeSnapshot({ id: "p01" });
    await store.markDispatchedTask("c01", "p01", new Date(fakeNow - 60_000).toISOString());
    const hudAfter = await harness.invokeRpc<any>(getHudStateRpc, { agentId: "p01" }, mock2.paseo);
    assert.ok(hudAfter.state.recentSteerRequests?.[validSentId]);
    const otherHud = await harness.invokeRpc<any>(
      getHudStateRpc,
      { agentId: "otherMain" },
      createMockPaseo({ otherMain: { snapshot: makeSnapshot({ id: "otherMain" }), entries: [] } }, { hostId: "H1" }).paseo,
    );
    assert.equal(otherHud.state.recentSteerRequests?.[validSentId], undefined);

    // 5. Row I: 进程重启后使用新 requestId 仍受服务端权威资格核验（权限待批 / 回合陈旧 / 无活跃问题），条件满足正对照成功
    // 原因：推进时钟越过上一步 validSentId 的冷却窗，确保正对照 rOk 可执行（CR P1-7）。
    fakeNow += 300_001;
    harness.dispose();
    const harnessRestart = createLedgerTestHarness({ baseDir: tmpDir, now: () => fakeNow });
    agentsMap.c01.snapshot = makeSnapshot({
      id: "c01",
      parentAgentId: "p01",
      labels: { "paseo.parent-agent-id": "p01" },
      pendingPermissions: [{ id: "p-block" }],
    });
    const sendBeforeRestart = mock2.getSendCount("c01");
    const rPerm = await harnessRestart.invokeRpc<any>(
      triggerSteerRpc,
      { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY, requestId: makeRequestId(epoch, fakeNow + 20, "bb000001") },
      mock2.paseo,
    );
    assert.equal(rPerm.code, "PERMISSION_PENDING");
    assert.equal(mock2.getSendCount("c01"), sendBeforeRestart);

    agentsMap.c01.snapshot = makeSnapshot({
      id: "c01",
      parentAgentId: "p01",
      labels: { "paseo.parent-agent-id": "p01" },
      activeTurn: { turnId: "turn_10" },
    });
    const rTurn = await harnessRestart.invokeRpc<any>(
      triggerSteerRpc,
      { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY, requestId: makeRequestId(epoch, fakeNow + 21, "bb000002") },
      mock2.paseo,
    );
    assert.equal(rTurn.code, "STALE_TURN");
    assert.equal(mock2.getSendCount("c01"), sendBeforeRestart);

    // 恢复正常条件正对照
    agentsMap.c01.snapshot = makeSnapshot({
      id: "c01",
      parentAgentId: "p01",
      labels: { "paseo.parent-agent-id": "p01" },
      activeTurn: { turnId: "turn_9" },
    });
    const rOk = await harnessRestart.invokeRpc<any>(
      triggerSteerRpc,
      { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY, requestId: makeRequestId(epoch, fakeNow + 22, "bb000003") },
      mock2.paseo,
    );
    assert.equal(rOk.ok, true);
    assert.equal(mock2.getSendCount("c01"), sendBeforeRestart + 1);

    harnessRestart.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("CR P1-4 回归: 仅删除 manualSteerRequests 保留合法元数据时强制重建新 epoch 拒放旧键；非对象损坏清除元数据", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd-cr-p1-4-"));
  const fakeNow = 1_764_652_800_000;
  try {
    const mock1 = createMockPaseo({
      p01: { snapshot: makeSnapshot({ id: "p01" }), entries: [] },
      c01: {
        snapshot: makeSnapshot({ id: "c01", parentAgentId: "p01" }),
        entries: makeLoopingEntries("turn_9", fakeNow - 10_000),
      },
    });
    const harness1 = createLedgerTestHarness({ baseDir: tmpDir, now: () => fakeNow });
    const hud1 = await harness1.invokeRpc<any>(getHudStateRpc, { agentId: "p01" }, mock1.paseo);
    const oldEpoch = hud1.state.ledgerEpoch as string;
    const sentReqId = makeRequestId(oldEpoch, fakeNow + 1, "aa112233");
    const firstSend = await harness1.invokeRpc<any>(
      triggerSteerRpc,
      { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY, requestId: sentReqId },
      mock1.paseo,
    );
    assert.equal(firstSend.ok, true);
    assert.equal(mock1.getSendCount("c01"), 1);
    harness1.dispose();

    // 保留合法账本元数据，仅删除 manualSteerRequests 映射
    const statePath = path.join(tmpDir, "state.json");
    const rawState = JSON.parse(await readFile(statePath, "utf8"));
    delete rawState.manualSteerRequests;
    await writeFile(statePath, JSON.stringify(rawState), "utf8");

    const mock2 = createMockPaseo({
      p01: { snapshot: makeSnapshot({ id: "p01" }), entries: [] },
      c01: {
        snapshot: makeSnapshot({ id: "c01", parentAgentId: "p01" }),
        entries: makeLoopingEntries("turn_9", fakeNow - 10_000),
      },
    });
    const harness2 = createLedgerTestHarness({ baseDir: tmpDir, now: () => fakeNow + 1_000 });
    const replayOld = await harness2.invokeRpc<any>(
      triggerSteerRpc,
      { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY, requestId: sentReqId },
      mock2.paseo,
    );
    assert.equal(replayOld.ok, false);
    assert.equal(replayOld.code, "REQUEST_ID_EXPIRED_OR_UNKNOWN");
    assert.equal(replayOld.executed, false);
    assert.equal(mock2.getSendCount("c01"), 0);
    const hud2 = await harness2.invokeRpc<any>(getHudStateRpc, { agentId: "p01" }, mock2.paseo);
    assert.notEqual(hud2.state.ledgerEpoch, oldEpoch);
    harness2.dispose();

    // 当 manualSteerRequests 非普通对象（如数组）时，normalizeParsedState 必须删除全部账本元数据并设损坏剔除水位
    const rawCorrupt = JSON.parse(await readFile(statePath, "utf8"));
    rawCorrupt.manualSteerRequests = ["broken"];
    await writeFile(statePath, JSON.stringify(rawCorrupt), "utf8");
    const corruptRes = await readStateFileUnlocked(statePath, fakeNow + 2_000);
    assert.equal(corruptRes.ok, true);
    assert.equal(corruptRes.state.ledgerVersion, undefined);
    assert.equal(corruptRes.state.ledgerEpoch, undefined);
    assert.equal(corruptRes.state.ledgerInitializedAtMs, undefined);
    assert.equal(corruptRes.state.oldestRetainedCreatedAtMs, undefined);
    assert.equal(corruptRes.state.manualSteerRequests, undefined);
    assert.equal(corruptRes.state.lastCorruptPrunedAtMs, fakeNow + 2_000);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("CR P1-7 回归: 清除客户端内存锁后在冷却期内换新 requestId/issueKey 提交同目标同回合 Steer 仍被服务端拦截", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd-cr-p1-7-"));
  let fakeNow = 1_764_652_800_000;
  try {
    const mock = createMockPaseo({
      p01: { snapshot: makeSnapshot({ id: "p01" }), entries: [] },
      c01: {
        snapshot: makeSnapshot({ id: "c01", parentAgentId: "p01" }),
        entries: makeLoopingEntries("turn_9", fakeNow - 10_000),
      },
    });
    const harness = createLedgerTestHarness({ baseDir: tmpDir, now: () => fakeNow });
    const hud = await harness.invokeRpc<any>(getHudStateRpc, { agentId: "p01" }, mock.paseo);
    const epoch = hud.state.ledgerEpoch as string;

    const req1 = makeRequestId(epoch, fakeNow + 1, "cc000001");
    const res1 = await harness.invokeRpc<any>(
      triggerSteerRpc,
      { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY, requestId: req1 },
      mock.paseo,
    );
    assert.equal(res1.ok, true);
    assert.equal(mock.getSendCount("c01"), 1);

    // 模拟客户端清锁后在冷却期内换新 requestId 与不同 issueKey 再次提交同目标同回合 Steer
    fakeNow += 60_000;
    const req2 = makeRequestId(epoch, fakeNow + 1, "cc000002");
    const res2 = await harness.invokeRpc<any>(
      triggerSteerRpc,
      { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: "stall:tool", requestId: req2 },
      mock.paseo,
    );
    assert.equal(res2.ok, false);
    assert.equal(res2.code, "NO_ACTIVE_ISSUE");
    assert.equal(res2.executed, false);
    assert.equal(res2.outcome, "rejected_pre_send");
    assert.match(res2.message, /冷却期/);
    assert.equal(mock.getSendCount("c01"), 1);

    // 越过冷却期后再由同回合 autoSteerRecords 触发一次冷却拦截，再越过后允许发送
    fakeNow += 300_001;
    await harness.store.updateState((s) => ({
      ...s,
      autoSteerRecords: {
        ...(s.autoSteerRecords ?? {}),
        c01: {
          status: "sent",
          lastSteerAt: fakeNow,
          lastAttemptAt: fakeNow,
          turnId: "turn_9",
          turnCount: 1,
          lastIssueKey: TEST_ISSUE_KEY,
        },
      },
    }));
    fakeNow += 10_000;
    const res3 = await harness.invokeRpc<any>(
      triggerSteerRpc,
      { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY, requestId: makeRequestId(epoch, fakeNow + 1, "cc000003") },
      mock.paseo,
    );
    assert.equal(res3.ok, false);
    assert.equal(res3.code, "NO_ACTIVE_ISSUE");
    assert.equal(res3.executed, false);
    assert.equal(mock.getSendCount("c01"), 1);

    fakeNow += 300_001;
    const res4 = await harness.invokeRpc<any>(
      triggerSteerRpc,
      { agentId: "c01", hostId: "H1", expectedTurnId: "turn_9", issueKey: TEST_ISSUE_KEY, requestId: makeRequestId(epoch, fakeNow + 1, "cc000004") },
      mock.paseo,
    );
    assert.equal(res4.ok, true);
    assert.equal(mock.getSendCount("c01"), 2);

    harness.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
