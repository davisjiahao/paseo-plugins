import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createAssistantLabServer } from "../index.server";
import { AssistantLabStore } from "../server/store";
import {
  watchConfigureAuthRpc,
  watchConfirmCoordinationRpc,
  watchConfirmReceiverRpc,
  watchGetStateRpc,
  watchIngestObservationsRpc,
  watchMarkOverlapStoppedRpc,
  watchMarkVerifiedRpc,
  watchReconcileCoordinationRpc,
} from "../shared/contracts";
import type {
  PersistedWatchState,
  WatchPublicState,
  WatchSessionObservationInput,
} from "../shared/watch-types";

function resolveTestSandboxRoot(): string {
  const base = process.env.TMPDIR?.trim();
  if (!base || base === "/tmp" || base === "/private/tmp") {
    throw new Error(
      `拒绝在系统 /tmp 运行 watch-p1-18-r3 测试，请设置隔离 TMPDIR（当前：${base ?? "unset"}）`,
    );
  }
  const root = path.join(path.resolve(base), "watch-p1-18-r3-closure");
  fs.mkdirSync(root, { recursive: true });
  return root;
}

function makeRunDir(label: string): string {
  const dir = path.join(
    resolveTestSandboxRoot(),
    `${label}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sha256OrNull(filePath: string): string | null {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    throw err;
  }
}

function receiverFilePath(dir: string, sessionId: string): string {
  return path.join(
    dir,
    "watch-receivers",
    `${sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96)}.json`,
  );
}

function readPersistedWatchState(dir: string): PersistedWatchState {
  return JSON.parse(
    fs.readFileSync(path.join(dir, "watch-state.json"), "utf8"),
  ) as PersistedWatchState;
}

function snapshotThreeFiles(dir: string, sessionA: string, sessionB: string) {
  return {
    state: sha256OrNull(path.join(dir, "watch-state.json")),
    a: sha256OrNull(receiverFilePath(dir, sessionA)),
    b: sha256OrNull(receiverFilePath(dir, sessionB)),
  };
}

let clockStep = 0;
function nextIso(): string {
  clockStep += 1;
  return new Date(Date.now() + clockStep * 1000).toISOString();
}

function createIsolatedRpcHost(hostId: string, existingDir?: string) {
  const dir = existingDir ?? makeRunDir(hostId);
  const handlers = new Map<string, (input: unknown, ctx: { paseo: unknown }) => unknown>();
  const fakeServer = {
    registerSettings: () => ({
      read: async () => ({
        status: "ready" as const,
        revision: "rev-1",
        values: { enabled: false, notificationsEnabled: false, hostLabel: hostId },
      }),
      subscribe: () => () => undefined,
    }),
    addHook: () => () => undefined,
    handle: (
      def: { name: string },
      h: (input: unknown, ctx: { paseo: unknown }) => unknown,
    ) => {
      handlers.set(def.name, h);
    },
    notifications: {
      send: async () => undefined,
    },
  } as unknown as Parameters<typeof createAssistantLabServer>[0];

  const dispose = createAssistantLabServer(fakeServer, {
    store: new AssistantLabStore(path.join(dir, "assistant-lab-state.json")),
    hostId,
    isolatedDataDir: dir,
    eventBridgePort: null,
    dueCheckIntervalMs: null,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });

  return {
    dir,
    stateFilePath: path.join(dir, "watch-state.json"),
    async call<T>(
      def: { name: string; input: { parse: (raw: unknown) => unknown } },
      raw: unknown = {},
    ): Promise<T> {
      const handler = handlers.get(def.name);
      assert.ok(handler, `缺少 RPC 处理器：${def.name}`);
      const parsed = def.input.parse(raw);
      return (await handler(parsed, { paseo: {} })) as T;
    },
    cleanup: dispose,
  };
}

function makeObs(
  overrides: Partial<WatchSessionObservationInput> & {
    eventId: string;
    hostId: string;
    sessionId: string;
    matterKey: string;
    sourceSeq: number;
  },
): WatchSessionObservationInput {
  return {
    ingestOrigin: "isolated_fixture",
    repoRoot: "/synth/r",
    worktreePath: `/synth/wt/${overrides.sessionId}`,
    baseSha: "base-r3",
    role: "writer",
    title: overrides.sessionId,
    observedAt: nextIso(),
    ...overrides,
  };
}

async function settleConflictViaRpc(
  host: ReturnType<typeof createIsolatedRpcHost>,
  params: {
    hostId: string;
    assistantAgentId: string;
    conflictId: string;
    scopeKey: string;
    evidenceVersion: number;
    watchGeneration: number;
    requestId: string;
    sides: [string, string];
  },
): Promise<{ coordinationKey: string; state: WatchPublicState }> {
  const confirmed = await host.call<{
    status: string;
    coordination: { coordinationKey: string } | null;
    state: WatchPublicState;
  }>(watchConfirmCoordinationRpc, {
    hostId: params.hostId,
    assistantAgentId: params.assistantAgentId,
    conflictId: params.conflictId,
    scopeKey: params.scopeKey,
    evidenceVersion: params.evidenceVersion,
    expectedWatchGeneration: params.watchGeneration,
    requestId: params.requestId,
  });
  assert.equal(confirmed.status, "delivered");
  assert.ok(confirmed.coordination);
  const coordinationKey = confirmed.coordination.coordinationKey;
  await host.call(watchConfirmReceiverRpc, {
    sessionId: params.sides[0],
    coordinationKey,
  });
  const afterBoth = await host.call<WatchPublicState>(watchConfirmReceiverRpc, {
    sessionId: params.sides[1],
    coordinationKey,
  });
  const rec = afterBoth.coordinations.find((c) => c.coordinationKey === coordinationKey);
  assert.equal(rec?.phase, "both_confirmed");
  return { coordinationKey, state: afterBoth };
}

/** 公共前置：A/B 确认 Z 1-10 (v1) -> B 扩至 1-11 (v2) -> 送达 K2 且仅 A 确认 */
async function setupV2HalfConfirmed(hostId: string, opts?: { titleA?: string; titleB?: string }) {
  const host = createIsolatedRpcHost(hostId);
  const assistantAgentId = `ast-${hostId}`;
  const sessionA = `${hostId}-sa`;
  const sessionB = `${hostId}-sb`;
  const matterKeyA = `${hostId}-ma`;
  const matterKeyB = `${hostId}-mb`;
  const titleA = opts?.titleA ?? "模块A";
  const titleB = opts?.titleB ?? "模块B";

  const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
    enabled: true,
    hostId,
    assistantAgentId,
    coordinationChannelMode: "isolated_mock_only",
  });
  const watchGeneration = auth.auth.watchGeneration;

  const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
    observations: [
      makeObs({
        eventId: `${hostId}-a1`,
        hostId,
        sessionId: sessionA,
        matterKey: matterKeyA,
        title: titleA,
        ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
        sourceSeq: 1,
      }),
      makeObs({
        eventId: `${hostId}-b1`,
        hostId,
        sessionId: sessionB,
        matterKey: matterKeyB,
        title: titleB,
        ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
        sourceSeq: 1,
      }),
    ],
  });
  assert.equal(ing1.state.briefing.needsDecisionConflicts.length, 1);
  const cf1 = ing1.state.briefing.needsDecisionConflicts[0]!;
  assert.equal(cf1.suggestion.ownerSessionId, sessionA);
  assert.equal(cf1.suggestion.otherSessionId, sessionB);

  const settledV1 = await settleConflictViaRpc(host, {
    hostId,
    assistantAgentId,
    conflictId: cf1.conflictId,
    scopeKey: cf1.scopeKey,
    evidenceVersion: cf1.evidenceVersion,
    watchGeneration,
    requestId: `req-${hostId}-v1`,
    sides: [sessionA, sessionB],
  });

  // B 扩至 1-11 -> 触发 v2
  const ingV2 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
    observations: [
      makeObs({
        eventId: `${hostId}-b2`,
        hostId,
        sessionId: sessionB,
        matterKey: matterKeyB,
        title: titleB,
        ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 11 }],
        sourceSeq: 2,
      }),
    ],
  });
  assert.equal(ingV2.state.briefing.needsDecisionConflicts.length, 1);
  const cfV2 = ingV2.state.briefing.needsDecisionConflicts[0]!;
  assert.equal(cfV2.conflictId, cf1.conflictId);
  assert.equal(cfV2.evidenceVersion, 2);

  // 送达 v2 协调 K2 且仅 A 确认
  const sentV2 = await host.call<{
    status: string;
    coordination: { coordinationKey: string } | null;
  }>(watchConfirmCoordinationRpc, {
    hostId,
    assistantAgentId,
    conflictId: cfV2.conflictId,
    scopeKey: cfV2.scopeKey,
    evidenceVersion: cfV2.evidenceVersion,
    expectedWatchGeneration: watchGeneration,
    requestId: `req-${hostId}-v2`,
  });
  assert.equal(sentV2.status, "delivered");
  assert.ok(sentV2.coordination);
  const key2 = sentV2.coordination.coordinationKey;

  await host.call(watchConfirmReceiverRpc, {
    sessionId: sessionA,
    coordinationKey: key2,
  });

  return {
    host,
    hostId,
    assistantAgentId,
    watchGeneration,
    sessionA,
    sessionB,
    matterKeyA,
    matterKeyB,
    titleA,
    titleB,
    conflictId: cf1.conflictId,
    scopeKey: cf1.scopeKey,
    key1: settledV1.coordinationKey,
    key2,
  };
}

// ============================================================================
// 1) R2-1: 持续再冲突指纹同时纳入负责方在锁定仓库与目标内的实际写入，心跳保 v2
// ============================================================================
test("R3-1 (R2-1): 持续再冲突期间负责方扩行至重叠必升 v3 清键作废 K2，普通心跳与无关文件保 v2", async () => {
  const ctx = await setupV2HalfConfirmed("r3-1");
  try {
    // 1) 负责方仅刷普通进展与无关文件 -> 必须保持 v2 与 activeCoordinationKey=K2
    const ingHb = await ctx.host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "r3-1-a-hb",
          hostId: ctx.hostId,
          sessionId: ctx.sessionA,
          matterKey: ctx.matterKeyA,
          title: ctx.titleA,
          completedSummary: "负责方普通心跳同步",
          nextStep: "等待确认",
          ownModifiedHunks: [
            { path: "src/z.ts", lineStart: 1, lineEnd: 10 },
            { path: "src/unrelated.ts", lineStart: 1, lineEnd: 20 },
          ],
          sourceSeq: 2,
        }),
      ],
    });
    const cfHb = ingHb.state.briefing.needsDecisionConflicts[0]!;
    assert.equal(cfHb.evidenceVersion, 2, "负责方心跳与无关文件变动不得误升版");
    assert.equal(cfHb.activeCoordinationKey, ctx.key2, "负责方心跳不得清空在途协调键 K2");

    // 2) 负责方 A 将 src/z.ts 扩至 1-18（第 11 行变为双方重叠）-> 必升 v3、清键、作废 K2
    const ingOwnerExpand = await ctx.host.call<{ state: WatchPublicState }>(
      watchIngestObservationsRpc,
      {
        observations: [
          makeObs({
            eventId: "r3-1-a-exp",
            hostId: ctx.hostId,
            sessionId: ctx.sessionA,
            matterKey: ctx.matterKeyA,
            title: ctx.titleA,
            ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 18 }],
            sourceSeq: 3,
          }),
        ],
      },
    );
    assert.equal(ingOwnerExpand.state.briefing.needsDecisionConflicts.length, 1);
    const cfV3 = ingOwnerExpand.state.briefing.needsDecisionConflicts[0]!;
    assert.equal(cfV3.conflictId, ctx.conflictId);
    assert.equal(cfV3.evidenceVersion, 3, "负责方在锁定目标内扩行必须升至 v3");
    assert.equal(cfV3.activeCoordinationKey, null, "升至 v3 后必须清空 activeCoordinationKey");
    assert.equal(cfV3.reconflictAfterSettlement, true, "B 侧原违约告警必须保留");

    const wsV3 = readPersistedWatchState(ctx.host.dir);
    assert.equal(wsV3.coordinations[ctx.key2]?.phase, "reconflicted", "旧 v2 键 K2 必须作废");

    // 3) 重启后 B 用旧 v2 键确认/核对/停止/验收均被拒且三份磁盘文件 SHA256 零变动
    ctx.host.cleanup();
    const restarted = createIsolatedRpcHost(ctx.hostId, ctx.host.dir);
    try {
      const before = snapshotThreeFiles(ctx.host.dir, ctx.sessionA, ctx.sessionB);

      const confirmOld = await restarted.call<{ status: string }>(watchConfirmCoordinationRpc, {
        hostId: ctx.hostId,
        assistantAgentId: ctx.assistantAgentId,
        conflictId: ctx.conflictId,
        scopeKey: ctx.scopeKey,
        evidenceVersion: 2,
        expectedWatchGeneration: ctx.watchGeneration,
        requestId: "req-r3-1-stale-v2",
      });
      assert.equal(confirmOld.status, "blocked_stale_evidence");

      await restarted.call<WatchPublicState>(watchConfirmReceiverRpc, {
        sessionId: ctx.sessionB,
        coordinationKey: ctx.key2,
      });

      const recDefault = await restarted.call<{ status: string }>(watchReconcileCoordinationRpc, {
        coordinationKey: ctx.key2,
      });
      assert.equal(recDefault.status, "blocked_stale_evidence");

      const recTrue = await restarted.call<{ status: string }>(watchReconcileCoordinationRpc, {
        coordinationKey: ctx.key2,
        retryFailedSidesOnly: true,
      });
      assert.equal(recTrue.status, "blocked_stale_evidence");

      await restarted.call(watchMarkOverlapStoppedRpc, { coordinationKey: ctx.key2 });
      await restarted.call(watchMarkVerifiedRpc, { coordinationKey: ctx.key2 });

      const after = snapshotThreeFiles(ctx.host.dir, ctx.sessionA, ctx.sessionB);
      assert.deepEqual(after, before, "旧 v2 键被拒后三份磁盘文件 SHA256 必须零变动");

      const stateAfter = await restarted.call<WatchPublicState>(watchGetStateRpc);
      assert.equal(stateAfter.briefing.needsDecisionConflicts.length, 1);
      assert.equal(stateAfter.briefing.needsDecisionConflicts[0]!.evidenceVersion, 3);
      assert.equal(stateAfter.briefing.needsDecisionConflicts[0]!.reconflictAfterSettlement, true);
    } finally {
      restarted.cleanup();
    }
  } finally {
    ctx.host.cleanup();
  }
});

// ============================================================================
// 2a) R2-2a: 会话接手（A -> C）升至 v3、作废旧 A/B 键，重新以 C/B 双确认并持久化正确身份
// ============================================================================
test("R3-2a (R2-2a): 会话接手 A->C 必升 v3 作废旧 A/B 键，B 迟到确认零写，C/B 重确认持久化准确", async () => {
  const ctx = await setupV2HalfConfirmed("r3-2a");
  const sessionC = "r3-2a-sc";
  try {
    // A 转 readonly，同批 C 以 writer、matterKey=A、handoffFromSessionId=A 接手同行段
    const ingHandoff = await ctx.host.call<{ state: WatchPublicState }>(
      watchIngestObservationsRpc,
      {
        observations: [
          makeObs({
            eventId: "r3-2a-a-ro",
            hostId: ctx.hostId,
            sessionId: ctx.sessionA,
            matterKey: ctx.matterKeyA,
            title: ctx.titleA,
            role: "readonly",
            ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
            sourceSeq: 2,
          }),
          makeObs({
            eventId: "r3-2a-c1",
            hostId: ctx.hostId,
            sessionId: sessionC,
            matterKey: ctx.matterKeyA,
            handoffFromSessionId: ctx.sessionA,
            title: ctx.titleA,
            role: "writer",
            ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
            sourceSeq: 1,
          }),
        ],
      },
    );

    assert.equal(ingHandoff.state.briefing.needsDecisionConflicts.length, 1);
    const cfV3 = ingHandoff.state.briefing.needsDecisionConflicts[0]!;
    assert.equal(cfV3.sides[0].sessionId, sessionC, "负责方卡片应切换为接手会话 C");
    assert.equal(cfV3.sides[1].sessionId, ctx.sessionB);
    assert.equal(cfV3.suggestion.ownerSessionId, sessionC);
    assert.equal(cfV3.suggestion.otherSessionId, ctx.sessionB);
    assert.equal(cfV3.evidenceVersion, 3, "接手换人必须升至 v3");
    assert.equal(cfV3.activeCoordinationKey, null, "接手换人必须清空旧 A/B 活动键");

    const wsHandoff = readPersistedWatchState(ctx.host.dir);
    assert.equal(wsHandoff.coordinations[ctx.key2]?.phase, "reconflicted", "旧 A/B 键必须作废");

    // B 迟到确认旧 A/B 键 -> 三份磁盘文件零写入
    const before = snapshotThreeFiles(ctx.host.dir, ctx.sessionA, ctx.sessionB);
    await ctx.host.call(watchConfirmReceiverRpc, {
      sessionId: ctx.sessionB,
      coordinationKey: ctx.key2,
    });
    const recOld = await ctx.host.call<{ status: string }>(watchReconcileCoordinationRpc, {
      coordinationKey: ctx.key2,
      retryFailedSidesOnly: true,
    });
    assert.equal(recOld.status, "blocked_stale_evidence");
    const after = snapshotThreeFiles(ctx.host.dir, ctx.sessionA, ctx.sessionB);
    assert.deepEqual(after, before, "B 迟到确认旧 A/B 键三份磁盘文件必须零写入");

    // 重新以 C/B 送达并双确认 -> 重启核验 settledScope 双方与 matterId 完整非空
    const settledCB = await settleConflictViaRpc(ctx.host, {
      hostId: ctx.hostId,
      assistantAgentId: ctx.assistantAgentId,
      conflictId: cfV3.conflictId,
      scopeKey: cfV3.scopeKey,
      evidenceVersion: cfV3.evidenceVersion,
      watchGeneration: ctx.watchGeneration,
      requestId: "req-r3-2a-cb",
      sides: [sessionC, ctx.sessionB],
    });
    assert.equal(settledCB.state.briefing.needsDecisionConflicts.length, 0);
    assert.equal(settledCB.state.briefing.settledConflicts.length, 1);

    ctx.host.cleanup();
    const restarted = createIsolatedRpcHost(ctx.hostId, ctx.host.dir);
    try {
      const wsRestart = readPersistedWatchState(ctx.host.dir);
      const scope = wsRestart.settledScopes[ctx.conflictId];
      assert.ok(scope, "重启后应保留已确认分工");
      assert.equal(scope.ownerSessionId, sessionC);
      assert.equal(scope.otherSessionId, ctx.sessionB);
      assert.equal(scope.ownerMatterId, `matter::${ctx.hostId}::${ctx.matterKeyA}`);
      assert.equal(scope.otherMatterId, `matter::${ctx.hostId}::${ctx.matterKeyB}`);
      assert.ok(scope.ownerMatterId && scope.ownerMatterId.length > 0);
      assert.ok(scope.otherMatterId && scope.otherMatterId.length > 0);
      assert.equal(scope.active, true);
    } finally {
      restarted.cleanup();
    }
  } finally {
    ctx.host.cleanup();
  }
});

// ============================================================================
// 2b) R2-2b: 职责互换（A/B -> B/A）升至 v3、作废旧键，重确认后 B 扩行不违约、A 扩行才违约
// ============================================================================
test("R3-2b (R2-2b): 职责互换 A/B->B/A 必升 v3 拒旧键，重新以 B/A 双确认后保护归属正确切换", async () => {
  const ctx = await setupV2HalfConfirmed("r3-2b");
  try {
    // 仅改 B 的 manualTitle 为“路由改造”，触发建议负责人由 A 换为 B
    const ingSwap = await ctx.host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "r3-2b-b-swap",
          hostId: ctx.hostId,
          sessionId: ctx.sessionB,
          matterKey: ctx.matterKeyB,
          title: ctx.titleB,
          manualTitle: "路由改造",
          ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 11 }],
          sourceSeq: 3,
        }),
      ],
    });
    assert.equal(ingSwap.state.briefing.needsDecisionConflicts.length, 1);
    const cfV3 = ingSwap.state.briefing.needsDecisionConflicts[0]!;
    assert.equal(cfV3.sides[0].sessionId, ctx.sessionB, "建议负责方必须切换为 B");
    assert.equal(cfV3.sides[1].sessionId, ctx.sessionA, "协同方必须切换为 A");
    assert.equal(cfV3.suggestion.ownerSessionId, ctx.sessionB);
    assert.equal(cfV3.suggestion.otherSessionId, ctx.sessionA);
    assert.equal(cfV3.evidenceVersion, 3, "职责互换必须升至 v3");
    assert.equal(cfV3.activeCoordinationKey, null, "职责互换必须清空旧 A/B 活动键");

    const wsSwap = readPersistedWatchState(ctx.host.dir);
    assert.equal(wsSwap.coordinations[ctx.key2]?.phase, "reconflicted");

    // B 试图用旧 A/B 键结案 -> 三文件零写
    const before = snapshotThreeFiles(ctx.host.dir, ctx.sessionA, ctx.sessionB);
    await ctx.host.call(watchConfirmReceiverRpc, {
      sessionId: ctx.sessionB,
      coordinationKey: ctx.key2,
    });
    const recOld = await ctx.host.call<{ status: string }>(watchReconcileCoordinationRpc, {
      coordinationKey: ctx.key2,
      retryFailedSidesOnly: true,
    });
    assert.equal(recOld.status, "blocked_stale_evidence");
    const after = snapshotThreeFiles(ctx.host.dir, ctx.sessionA, ctx.sessionB);
    assert.deepEqual(after, before, "职责互换后旧 A/B 键确认必须零写入");

    // 重新以 B/A 送达并双确认
    await settleConflictViaRpc(ctx.host, {
      hostId: ctx.hostId,
      assistantAgentId: ctx.assistantAgentId,
      conflictId: cfV3.conflictId,
      scopeKey: cfV3.scopeKey,
      evidenceVersion: cfV3.evidenceVersion,
      watchGeneration: ctx.watchGeneration,
      requestId: "req-r3-2b-ba",
      sides: [ctx.sessionB, ctx.sessionA],
    });

    const wsSettled = readPersistedWatchState(ctx.host.dir);
    const scope = wsSettled.settledScopes[ctx.conflictId];
    assert.equal(scope?.ownerSessionId, ctx.sessionB);
    assert.equal(scope?.otherSessionId, ctx.sessionA);
    assert.equal(scope?.ownerMatterId, `matter::${ctx.hostId}::${ctx.matterKeyB}`);
    assert.equal(scope?.otherMatterId, `matter::${ctx.hostId}::${ctx.matterKeyA}`);

    // 新负责方 B 扩行 -> 不应被误判违约
    const ingBExpand = await ctx.host.call<{ state: WatchPublicState }>(
      watchIngestObservationsRpc,
      {
        observations: [
          makeObs({
            eventId: "r3-2b-b-exp",
            hostId: ctx.hostId,
            sessionId: ctx.sessionB,
            matterKey: ctx.matterKeyB,
            title: ctx.titleB,
            manualTitle: "路由改造",
            ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 16 }],
            sourceSeq: 4,
          }),
        ],
      },
    );
    assert.equal(
      ingBExpand.state.briefing.needsDecisionConflicts.length,
      0,
      "新负责方 B 扩行绝不能被误判违约",
    );

    // 原负责方现非负责方 A 扩行 -> 必须被精准判为违约
    const ingAExpand = await ctx.host.call<{ state: WatchPublicState }>(
      watchIngestObservationsRpc,
      {
        observations: [
          makeObs({
            eventId: "r3-2b-a-exp",
            hostId: ctx.hostId,
            sessionId: ctx.sessionA,
            matterKey: ctx.matterKeyA,
            title: ctx.titleA,
            ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 13 }],
            sourceSeq: 2,
          }),
        ],
      },
    );
    assert.equal(
      ingAExpand.state.briefing.needsDecisionConflicts.length,
      1,
      "角色互换后 A 扩行必须触发违约再冲突",
    );
    assert.equal(ingAExpand.state.briefing.needsDecisionConflicts[0]!.reconflictAfterSettlement, true);
  } finally {
    ctx.host.cleanup();
  }
});

// ============================================================================
// 3) R2-3: 违约撤回至基线同步作废在途 K2，空活动键写操作一律拒且零写，再扩行原槽升 v3
// ============================================================================
test("R3-3 (R2-3): 违约撤回至基线同步作废 K2，重启后全操作零写，再扩行原槽严升 v3", async () => {
  const ctx = await setupV2HalfConfirmed("r3-3");
  try {
    // B 退回 1-10 并重启
    const ingRetreat = await ctx.host.call<{ state: WatchPublicState }>(
      watchIngestObservationsRpc,
      {
        observations: [
          makeObs({
            eventId: "r3-3-b-retreat",
            hostId: ctx.hostId,
            sessionId: ctx.sessionB,
            matterKey: ctx.matterKeyB,
            title: ctx.titleB,
            ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
            sourceSeq: 3,
          }),
        ],
      },
    );
    assert.equal(ingRetreat.state.briefing.needsDecisionConflicts.length, 0);

    ctx.host.cleanup();
    const restarted = createIsolatedRpcHost(ctx.hostId, ctx.host.dir);
    try {
      const ws = readPersistedWatchState(ctx.host.dir);
      const conflict = ws.conflicts[ctx.conflictId];
      assert.ok(conflict, "原槽应保留");
      assert.equal(conflict.riskLevel, "parallel_safe");
      assert.equal(conflict.activeCoordinationKey, null);
      assert.equal(ws.coordinations[ctx.key1]?.phase, "reconflicted");
      assert.equal(
        ws.coordinations[ctx.key2]?.phase,
        "reconflicted",
        "撤回至基线时被解绑的第二轮在途键 K2 必须同步置为 reconflicted",
      );
      assert.equal(ws.settledScopes[ctx.conflictId]?.protectionActive, true);
      assert.equal(ws.settledScopes[ctx.conflictId]?.lastConflictVersion, 2);

      // 对 K2 调用确认、核对（省略及 true）、停止、验收均被拒绝且三份文件零写入
      const before = snapshotThreeFiles(ctx.host.dir, ctx.sessionA, ctx.sessionB);

      await restarted.call(watchConfirmReceiverRpc, {
        sessionId: ctx.sessionB,
        coordinationKey: ctx.key2,
      });
      const recDefault = await restarted.call<{ status: string }>(watchReconcileCoordinationRpc, {
        coordinationKey: ctx.key2,
      });
      assert.equal(recDefault.status, "blocked_stale_evidence");

      const recTrue = await restarted.call<{ status: string }>(watchReconcileCoordinationRpc, {
        coordinationKey: ctx.key2,
        retryFailedSidesOnly: true,
      });
      assert.equal(recTrue.status, "blocked_stale_evidence");

      await restarted.call(watchMarkOverlapStoppedRpc, { coordinationKey: ctx.key2 });
      await restarted.call(watchMarkVerifiedRpc, { coordinationKey: ctx.key2 });

      const after = snapshotThreeFiles(ctx.host.dir, ctx.sessionA, ctx.sessionB);
      assert.deepEqual(after, before, "撤回后对 K2 的全部写/核对操作必须三文件零写入");

      // 之后 B 再次扩行 -> 仍在原槽重开并严格升至 v3（绝不漂移 ::s2）
      const ingReopen = await restarted.call<{ state: WatchPublicState }>(
        watchIngestObservationsRpc,
        {
          observations: [
            makeObs({
              eventId: "r3-3-b-reopen",
              hostId: ctx.hostId,
              sessionId: ctx.sessionB,
              matterKey: ctx.matterKeyB,
              title: ctx.titleB,
              ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 14 }],
              sourceSeq: 4,
            }),
          ],
        },
      );
      assert.equal(ingReopen.state.briefing.needsDecisionConflicts.length, 1);
      const reopened = ingReopen.state.briefing.needsDecisionConflicts[0]!;
      assert.equal(reopened.conflictId, ctx.conflictId, "再次扩行必须在原槽重开，不得漂移 ::s2");
      assert.equal(reopened.evidenceVersion, 3, "再次扩行必须严格升至 v3");
      assert.equal(reopened.reconflictAfterSettlement, true);
    } finally {
      restarted.cleanup();
    }
  } finally {
    ctx.host.cleanup();
  }
});

// ============================================================================
// 4) R2-4: 主会话留守 /r，子写者在 /s 与 /s/ 双写/计划独立按仓分组、过滤与分槽
// ============================================================================
test("R3-4 (R2-4): 按写者规范化仓库根分组独立过滤分槽，覆盖 code:/s:Z、plan:/s:Z 与 code:/s:Y", async () => {
  // (a) code:/r:Z 已确认，子写者 C/D 在 /s 与 /s/ 同改 Z 1-10 -> 新增 code:/s:Z，再确认后 D 扩改仅重开 /s
  {
    const hostId = "r3-4a";
    const host = createIsolatedRpcHost(hostId);
    try {
      const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
        enabled: true,
        hostId,
        assistantAgentId: "ast-r3-4a",
        coordinationChannelMode: "isolated_mock_only",
      });

      const ingR = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          makeObs({
            eventId: "r3-4a-a1",
            hostId,
            sessionId: "r3-4a-sa",
            matterKey: "r3-4a-ma",
            repoRoot: "/synth/r",
            worktreePath: "/synth/wt/a",
            title: "路由负责方",
            ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
            sourceSeq: 1,
          }),
          makeObs({
            eventId: "r3-4a-b1",
            hostId,
            sessionId: "r3-4a-sb",
            matterKey: "r3-4a-mb",
            repoRoot: "/synth/r",
            worktreePath: "/synth/wt/b",
            title: "协同方",
            ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
            sourceSeq: 1,
          }),
        ],
      });
      const cfR = ingR.state.briefing.needsDecisionConflicts[0]!;
      assert.equal(cfR.scopeKey, "code:/synth/r:src/z.ts");
      await settleConflictViaRpc(host, {
        hostId,
        assistantAgentId: "ast-r3-4a",
        conflictId: cfR.conflictId,
        scopeKey: cfR.scopeKey,
        evidenceVersion: cfR.evidenceVersion,
        watchGeneration: auth.auth.watchGeneration,
        requestId: "req-r3-4a-r",
        sides: ["r3-4a-sa", "r3-4a-sb"],
      });

      // A/B 留守 /synth/r，子写者 C/D 在 /synth/s 与 /synth/s/ 同改 src/z.ts 1-10
      await host.call(watchIngestObservationsRpc, {
        observations: [
          makeObs({
            eventId: "r3-4a-c1",
            hostId,
            sessionId: "r3-4a-sc",
            parentAgentId: "r3-4a-sa",
            matterKey: "r3-4a-ma",
            repoRoot: "/synth/s",
            worktreePath: "/synth/wt/c",
            title: "子写者C",
            ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
            sourceSeq: 1,
          }),
          makeObs({
            eventId: "r3-4a-d1",
            hostId,
            sessionId: "r3-4a-sd",
            parentAgentId: "r3-4a-sb",
            matterKey: "r3-4a-mb",
            repoRoot: "/synth/s/",
            worktreePath: "/synth/wt/d",
            title: "子写者D",
            ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
            sourceSeq: 1,
          }),
        ],
      });

      // 重启验证：保留 /r 安全记录 + 新增 code:/synth/s:src/z.ts 待决策（1 条）
      host.cleanup();
      const restarted = createIsolatedRpcHost(hostId, host.dir);
      try {
        const boot = await restarted.call<WatchPublicState>(watchGetStateRpc);
        assert.equal(boot.briefing.settledConflicts.length, 1);
        assert.equal(boot.briefing.settledConflicts[0]!.conflictId, cfR.conflictId);
        assert.equal(boot.briefing.needsDecisionConflicts.length, 1, "必须检出 /s 仓双写待决策");
        const cfS = boot.briefing.needsDecisionConflicts[0]!;
        assert.equal(cfS.scopeKey, "code:/synth/s:src/z.ts");
        assert.equal(cfS.previewTargets?.repoRoot, "/synth/s");
        assert.notEqual(cfS.conflictId, cfR.conflictId);

        // 确认 code:/synth/s:src/z.ts
        await settleConflictViaRpc(restarted, {
          hostId,
          assistantAgentId: "ast-r3-4a",
          conflictId: cfS.conflictId,
          scopeKey: cfS.scopeKey,
          evidenceVersion: cfS.evidenceVersion,
          watchGeneration: auth.auth.watchGeneration,
          requestId: "req-r3-4a-s",
          sides: ["r3-4a-sa", "r3-4a-sb"],
        });

        const wsAfterS = readPersistedWatchState(host.dir);
        assert.equal(wsAfterS.settledScopes[cfS.conflictId]?.repoRoot, "/synth/s");
        assert.equal(wsAfterS.settledScopes[cfR.conflictId]?.repoRoot, "/synth/r");

        // D 在 /synth/s 扩改 -> 精准抓出 /s 再冲突而不影响 /r
        const ingDExpand = await restarted.call<{ state: WatchPublicState }>(
          watchIngestObservationsRpc,
          {
            observations: [
              makeObs({
                eventId: "r3-4a-d2",
                hostId,
                sessionId: "r3-4a-sd",
                parentAgentId: "r3-4a-sb",
                matterKey: "r3-4a-mb",
                repoRoot: "/synth/s/",
                worktreePath: "/synth/wt/d",
                title: "子写者D",
                ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 15 }],
                sourceSeq: 2,
              }),
            ],
          },
        );
        assert.equal(ingDExpand.state.briefing.needsDecisionConflicts.length, 1);
        assert.equal(ingDExpand.state.briefing.needsDecisionConflicts[0]!.conflictId, cfS.conflictId);
        assert.equal(ingDExpand.state.briefing.needsDecisionConflicts[0]!.reconflictAfterSettlement, true);
        assert.equal(ingDExpand.state.briefing.settledConflicts.length, 1);
        assert.equal(ingDExpand.state.briefing.settledConflicts[0]!.conflictId, cfR.conflictId);
      } finally {
        restarted.cleanup();
      }
    } finally {
      host.cleanup();
    }
  }

  // (b) plan:/r:Z 已确认 + 子写者 C/D 在 /s 与 /s/ 共同计划 Z -> 新增 plan:/s:Z，/r 不动
  {
    const hostId = "r3-4b";
    const host = createIsolatedRpcHost(hostId);
    try {
      const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
        enabled: true,
        hostId,
        assistantAgentId: "ast-r3-4b",
        coordinationChannelMode: "isolated_mock_only",
      });
      const ingPlanR = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          makeObs({
            eventId: "r3-4b-a1",
            hostId,
            sessionId: "r3-4b-sa",
            matterKey: "r3-4b-ma",
            repoRoot: "/synth/r",
            worktreePath: "/synth/wt/a",
            title: "路由负责方",
            plannedFiles: ["src/z.ts"],
            sourceSeq: 1,
          }),
          makeObs({
            eventId: "r3-4b-b1",
            hostId,
            sessionId: "r3-4b-sb",
            matterKey: "r3-4b-mb",
            repoRoot: "/synth/r",
            worktreePath: "/synth/wt/b",
            title: "协同方",
            plannedFiles: ["src/z.ts"],
            sourceSeq: 1,
          }),
        ],
      });
      const cfPlanR = ingPlanR.state.briefing.needsDecisionConflicts[0]!;
      assert.equal(cfPlanR.scopeKey, "plan:/synth/r:src/z.ts");
      await settleConflictViaRpc(host, {
        hostId,
        assistantAgentId: "ast-r3-4b",
        conflictId: cfPlanR.conflictId,
        scopeKey: cfPlanR.scopeKey,
        evidenceVersion: cfPlanR.evidenceVersion,
        watchGeneration: auth.auth.watchGeneration,
        requestId: "req-r3-4b-r",
        sides: ["r3-4b-sa", "r3-4b-sb"],
      });

      const ingPlanS = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          makeObs({
            eventId: "r3-4b-c1",
            hostId,
            sessionId: "r3-4b-sc",
            parentAgentId: "r3-4b-sa",
            matterKey: "r3-4b-ma",
            repoRoot: "/synth/s",
            worktreePath: "/synth/wt/c",
            title: "子写者C",
            plannedFiles: ["src/z.ts"],
            sourceSeq: 1,
          }),
          makeObs({
            eventId: "r3-4b-d1",
            hostId,
            sessionId: "r3-4b-sd",
            parentAgentId: "r3-4b-sb",
            matterKey: "r3-4b-mb",
            repoRoot: "/synth/s/",
            worktreePath: "/synth/wt/d",
            title: "子写者D",
            plannedFiles: ["src/z.ts"],
            sourceSeq: 1,
          }),
        ],
      });
      assert.equal(ingPlanS.state.briefing.settledConflicts.length, 1);
      assert.equal(ingPlanS.state.briefing.settledConflicts[0]!.conflictId, cfPlanR.conflictId);
      assert.equal(ingPlanS.state.briefing.needsDecisionConflicts.length, 1);
      const cfPlanS = ingPlanS.state.briefing.needsDecisionConflicts[0]!;
      assert.equal(cfPlanS.scopeKey, "plan:/synth/s:src/z.ts");
      assert.equal(cfPlanS.previewTargets?.repoRoot, "/synth/s");
      assert.equal(cfPlanS.riskLevel, "potential_overlap");
    } finally {
      host.cleanup();
    }
  }

  // (c) 子写者 C/D 在 /s 同改新文件 Y -> 必须标为 code:/synth/s:src/y.ts & repoRoot="/synth/s"，绝非 /r
  {
    const hostId = "r3-4c";
    const host = createIsolatedRpcHost(hostId);
    try {
      const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
        enabled: true,
        hostId,
        assistantAgentId: "ast-r3-4c",
        coordinationChannelMode: "isolated_mock_only",
      });
      const ingR = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          makeObs({
            eventId: "r3-4c-a1",
            hostId,
            sessionId: "r3-4c-sa",
            matterKey: "r3-4c-ma",
            repoRoot: "/synth/r",
            worktreePath: "/synth/wt/a",
            title: "路由负责方",
            ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
            sourceSeq: 1,
          }),
          makeObs({
            eventId: "r3-4c-b1",
            hostId,
            sessionId: "r3-4c-sb",
            matterKey: "r3-4c-mb",
            repoRoot: "/synth/r",
            worktreePath: "/synth/wt/b",
            title: "协同方",
            ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
            sourceSeq: 1,
          }),
        ],
      });
      const cfR = ingR.state.briefing.needsDecisionConflicts[0]!;
      await settleConflictViaRpc(host, {
        hostId,
        assistantAgentId: "ast-r3-4c",
        conflictId: cfR.conflictId,
        scopeKey: cfR.scopeKey,
        evidenceVersion: cfR.evidenceVersion,
        watchGeneration: auth.auth.watchGeneration,
        requestId: "req-r3-4c-r",
        sides: ["r3-4c-sa", "r3-4c-sb"],
      });

      const ingY = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          makeObs({
            eventId: "r3-4c-c1",
            hostId,
            sessionId: "r3-4c-sc",
            parentAgentId: "r3-4c-sa",
            matterKey: "r3-4c-ma",
            repoRoot: "/synth/s",
            worktreePath: "/synth/wt/c",
            title: "子写者C",
            ownModifiedHunks: [{ path: "src/y.ts", lineStart: 1, lineEnd: 10 }],
            sourceSeq: 1,
          }),
          makeObs({
            eventId: "r3-4c-d1",
            hostId,
            sessionId: "r3-4c-sd",
            parentAgentId: "r3-4c-sb",
            matterKey: "r3-4c-mb",
            repoRoot: "/synth/s/",
            worktreePath: "/synth/wt/d",
            title: "子写者D",
            ownModifiedHunks: [{ path: "src/y.ts", lineStart: 1, lineEnd: 10 }],
            sourceSeq: 1,
          }),
        ],
      });
      assert.equal(ingY.state.briefing.needsDecisionConflicts.length, 1);
      const cfY = ingY.state.briefing.needsDecisionConflicts[0]!;
      assert.equal(cfY.scopeKey, "code:/synth/s:src/y.ts", "必须标为 /synth/s，绝不能错标 /synth/r");
      assert.equal(cfY.previewTargets?.repoRoot, "/synth/s");
    } finally {
      host.cleanup();
    }
  }
});

// ============================================================================
// 5) R2-5: evidenceSufficient=false 且原因列表为空时自动补兜底说明，始终产出 unknown
// ============================================================================
test("R3-5 (R2-5): 仅传 evidenceSufficient=false 必产 unknown，并保留动作冲突与已分工再冲突", async () => {
  // (a) 确认 Z 1-10 后同批新增 Y 双写 + publish:Prod + B 仅传 evidenceSufficient=false -> 两槽并存，确认发布重启后留 unknown
  {
    const hostId = "r3-5a";
    const host = createIsolatedRpcHost(hostId);
    try {
      const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
        enabled: true,
        hostId,
        assistantAgentId: "ast-r3-5a",
        coordinationChannelMode: "isolated_mock_only",
      });
      const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          makeObs({
            eventId: "r3-5a-a1",
            hostId,
            sessionId: "r3-5a-sa",
            matterKey: "r3-5a-ma",
            title: "路由负责方",
            ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
            sourceSeq: 1,
          }),
          makeObs({
            eventId: "r3-5a-b1",
            hostId,
            sessionId: "r3-5a-sb",
            matterKey: "r3-5a-mb",
            title: "协同方B",
            ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
            sourceSeq: 1,
          }),
        ],
      });
      const cfZ = ing1.state.briefing.needsDecisionConflicts[0]!;
      await settleConflictViaRpc(host, {
        hostId,
        assistantAgentId: "ast-r3-5a",
        conflictId: cfZ.conflictId,
        scopeKey: cfZ.scopeKey,
        evidenceVersion: cfZ.evidenceVersion,
        watchGeneration: auth.auth.watchGeneration,
        requestId: "req-r3-5a-z",
        sides: ["r3-5a-sa", "r3-5a-sb"],
      });

      const ing2 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          makeObs({
            eventId: "r3-5a-a2",
            hostId,
            sessionId: "r3-5a-sa",
            matterKey: "r3-5a-ma",
            title: "路由负责方",
            ownModifiedHunks: [
              { path: "src/z.ts", lineStart: 1, lineEnd: 10 },
              { path: "src/y.ts", lineStart: 1, lineEnd: 10 },
            ],
            plannedActions: [{ kind: "publish", target: "Prod", summary: "发布 Prod" }],
            sourceSeq: 2,
          }),
          makeObs({
            eventId: "r3-5a-b2",
            hostId,
            sessionId: "r3-5a-sb",
            matterKey: "r3-5a-mb",
            title: "协同方B",
            evidenceSufficient: false,
            missingEvidenceReasons: [],
            ownModifiedHunks: [
              { path: "src/z.ts", lineStart: 1, lineEnd: 10 },
              { path: "src/y.ts", lineStart: 1, lineEnd: 10 },
            ],
            plannedActions: [{ kind: "publish", target: "Prod", summary: "重复发布 Prod" }],
            sourceSeq: 2,
          }),
        ],
      });
      assert.equal(
        ing2.state.briefing.needsDecisionConflicts.length,
        2,
        "必须同时产出 high_risk_duplicate 与 unknown 两槽",
      );
      const cfAct = ing2.state.briefing.needsDecisionConflicts.find(
        (c) => c.riskLevel === "high_risk_duplicate",
      );
      const cfUnk = ing2.state.briefing.needsDecisionConflicts.find(
        (c) => c.riskLevel === "unknown",
      );
      assert.ok(cfAct, "应存在 high_risk_duplicate 动作槽");
      assert.ok(cfUnk, "仅传 evidenceSufficient=false 且原因列表为空时必须产出 unknown 槽");
      assert.ok(cfUnk.missingEvidence.length > 0, "unknown 必须自动补齐兜底缺证说明");
      assert.ok(
        cfUnk.missingEvidence.some((r) => r.includes("协同方B")),
        "兜底缺证说明必须指明声明证据不足的一侧",
      );

      // 确认 publish 并重启 -> 仍保留 unknown（1 条）
      await settleConflictViaRpc(host, {
        hostId,
        assistantAgentId: "ast-r3-5a",
        conflictId: cfAct.conflictId,
        scopeKey: cfAct.scopeKey,
        evidenceVersion: cfAct.evidenceVersion,
        watchGeneration: auth.auth.watchGeneration,
        requestId: "req-r3-5a-act",
        sides: ["r3-5a-sa", "r3-5a-sb"],
      });
      host.cleanup();

      const restarted = createIsolatedRpcHost(hostId, host.dir);
      try {
        const boot = await restarted.call<WatchPublicState>(watchGetStateRpc);
        assert.equal(boot.briefing.needsDecisionConflicts.length, 1);
        assert.equal(boot.briefing.needsDecisionConflicts[0]!.riskLevel, "unknown");
      } finally {
        restarted.cleanup();
      }
    } finally {
      host.cleanup();
    }
  }

  // (b) 同上且 B 同时扩写 Z 到 1-11 -> 已分工再冲突 + 重复发布动作 + unknown 三槽并存
  {
    const hostId = "r3-5b";
    const host = createIsolatedRpcHost(hostId);
    try {
      const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
        enabled: true,
        hostId,
        assistantAgentId: "ast-r3-5b",
        coordinationChannelMode: "isolated_mock_only",
      });
      const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          makeObs({
            eventId: "r3-5b-a1",
            hostId,
            sessionId: "r3-5b-sa",
            matterKey: "r3-5b-ma",
            title: "路由负责方",
            ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
            sourceSeq: 1,
          }),
          makeObs({
            eventId: "r3-5b-b1",
            hostId,
            sessionId: "r3-5b-sb",
            matterKey: "r3-5b-mb",
            title: "协同方B",
            ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
            sourceSeq: 1,
          }),
        ],
      });
      const cfZ = ing1.state.briefing.needsDecisionConflicts[0]!;
      await settleConflictViaRpc(host, {
        hostId,
        assistantAgentId: "ast-r3-5b",
        conflictId: cfZ.conflictId,
        scopeKey: cfZ.scopeKey,
        evidenceVersion: cfZ.evidenceVersion,
        watchGeneration: auth.auth.watchGeneration,
        requestId: "req-r3-5b-z",
        sides: ["r3-5b-sa", "r3-5b-sb"],
      });

      const ing3 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          makeObs({
            eventId: "r3-5b-a2",
            hostId,
            sessionId: "r3-5b-sa",
            matterKey: "r3-5b-ma",
            title: "路由负责方",
            ownModifiedHunks: [
              { path: "src/z.ts", lineStart: 1, lineEnd: 10 },
              { path: "src/y.ts", lineStart: 1, lineEnd: 10 },
            ],
            plannedActions: [{ kind: "publish", target: "Prod", summary: "发布 Prod" }],
            sourceSeq: 2,
          }),
          makeObs({
            eventId: "r3-5b-b2",
            hostId,
            sessionId: "r3-5b-sb",
            matterKey: "r3-5b-mb",
            title: "协同方B",
            evidenceSufficient: false,
            missingEvidenceReasons: [],
            ownModifiedHunks: [
              { path: "src/z.ts", lineStart: 1, lineEnd: 11 },
              { path: "src/y.ts", lineStart: 1, lineEnd: 10 },
            ],
            plannedActions: [{ kind: "publish", target: "Prod", summary: "重复发布 Prod" }],
            sourceSeq: 2,
          }),
        ],
      });

      assert.equal(
        ing3.state.briefing.needsDecisionConflicts.length,
        3,
        "必须同时存在已分工再冲突 + 重复发布动作 + unknown 三槽并存",
      );
      const reconf = ing3.state.briefing.needsDecisionConflicts.find(
        (c) => c.conflictId === cfZ.conflictId && c.reconflictAfterSettlement,
      );
      const act = ing3.state.briefing.needsDecisionConflicts.find(
        (c) => c.riskLevel === "high_risk_duplicate",
      );
      const unk = ing3.state.briefing.needsDecisionConflicts.find(
        (c) => c.riskLevel === "unknown",
      );
      assert.ok(reconf, "应存在已分工再冲突槽");
      assert.ok(act, "应存在重复发布动作槽");
      assert.ok(unk, "应存在无原因兜底的 unknown 槽");
      assert.ok(unk.missingEvidence.some((r) => r.includes("协同方B")));
    } finally {
      host.cleanup();
    }
  }
});
