import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createAssistantLabServer } from "../index.server";
import { AssistantLabStore } from "../server/store";
import { ParallelSessionWatchService } from "../server/watch-service";
import {
  watchConfigureAuthRpc,
  watchConfirmCoordinationRpc,
  watchConfirmReceiverRpc,
  watchGetStateRpc,
  watchIngestObservationsRpc,
  watchMarkOverlapStoppedRpc,
  watchMarkVerifiedRpc,
  watchReconcileCoordinationRpc,
  watchRevokeAuthRpc,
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
      `拒绝在系统 /tmp 运行 watch-p1-18-r2 测试，请设置隔离 TMPDIR（当前：${base ?? "unset"}）`,
    );
  }
  const root = path.join(path.resolve(base), "watch-p1-18-r2-closure");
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
    baseSha: "base-001",
    role: "writer",
    title: overrides.sessionId,
    observedAt: nextIso(),
    ...overrides,
  };
}

// ============================================================================
// 1) D1a: 锁定预览目标，禁止旧回执/重复核对重建分工吞掉同层新冲突与并存冲突
// ============================================================================
test("R2-D1a: 重复核对/重复回执与违约重确认绝不重建范围吞掉同层新冲突", async () => {
  const hostId = "r2-d1a";
  const host = createIsolatedRpcHost(hostId);
  try {
    const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
      enabled: true,
      hostId,
      assistantAgentId: "ast-d1a",
      coordinationChannelMode: "isolated_mock_only",
    });

    // 先对 src/z.ts 形成同段双写并完成双方确认
    const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "d1a-a1",
          hostId,
          sessionId: "d1a-sa",
          matterKey: "d1a-ma",
          title: "路由负责方",
          ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
        makeObs({
          eventId: "d1a-b1",
          hostId,
          sessionId: "d1a-sb",
          matterKey: "d1a-mb",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
      ],
    });
    assert.equal(ing1.state.briefing.needsDecisionConflicts.length, 1);
    const cfZ = ing1.state.briefing.needsDecisionConflicts[0]!;
    const settledZ = await settleConflictViaRpc(host, {
      hostId,
      assistantAgentId: "ast-d1a",
      conflictId: cfZ.conflictId,
      scopeKey: cfZ.scopeKey,
      evidenceVersion: cfZ.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-d1a-z",
      sides: ["d1a-sa", "d1a-sb"],
    });

    // 保留 src/z.ts，同时新增同层 src/e3.ts 同段双写 -> Y 独立单列
    const ing2 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "d1a-a2",
          hostId,
          sessionId: "d1a-sa",
          matterKey: "d1a-ma",
          title: "路由负责方",
          ownModifiedHunks: [
            { path: "src/z.ts", lineStart: 1, lineEnd: 10 },
            { path: "src/e3.ts", lineStart: 20, lineEnd: 30 },
          ],
          sourceSeq: 2,
        }),
        makeObs({
          eventId: "d1a-b2",
          hostId,
          sessionId: "d1a-sb",
          matterKey: "d1a-mb",
          title: "协同方",
          ownModifiedHunks: [
            { path: "src/z.ts", lineStart: 1, lineEnd: 10 },
            { path: "src/e3.ts", lineStart: 20, lineEnd: 30 },
          ],
          sourceSeq: 2,
        }),
      ],
    });
    assert.equal(ing2.state.briefing.needsDecisionConflicts.length, 1);
    assert.equal(ing2.state.briefing.needsDecisionConflicts[0]!.scopeKey, "code:/synth/r:src/e3.ts");

    // 对 Z 的有效协调键执行 reconcile 与重复 confirmReceiverOnDisk
    await host.call(watchReconcileCoordinationRpc, {
      coordinationKey: settledZ.coordinationKey,
    });
    await host.call(watchConfirmReceiverRpc, {
      sessionId: "d1a-sa",
      coordinationKey: settledZ.coordinationKey,
    });

    const persistedAfterRepeat = readPersistedWatchState(host.dir);
    assert.deepEqual(
      persistedAfterRepeat.settledScopes[cfZ.conflictId]?.reservedFiles,
      ["src/z.ts"],
      "重复核对/重复回执绝不能把并存的 src/e3.ts 吸进 Z 的保留范围",
    );

    // 重启刷新后 Y（src/e3.ts）仍必须保留待决策
    host.cleanup();
    const restarted = createIsolatedRpcHost(hostId, host.dir);
    try {
      const ingAfterRestart = await restarted.call<{ state: WatchPublicState }>(
        watchIngestObservationsRpc,
        {
          observations: [
            makeObs({
              eventId: "d1a-b3",
              hostId,
              sessionId: "d1a-sb",
              matterKey: "d1a-mb",
              title: "协同方",
              nextStep: "重启后刷新",
              ownModifiedHunks: [
                { path: "src/z.ts", lineStart: 1, lineEnd: 10 },
                { path: "src/e3.ts", lineStart: 20, lineEnd: 30 },
              ],
              sourceSeq: 3,
            }),
          ],
        },
      );
      assert.equal(
        ingAfterRestart.state.briefing.needsDecisionConflicts.length,
        1,
        "重启刷新后未确认的 src/e3.ts 绝不能被旧回执吞掉",
      );
      assert.equal(
        ingAfterRestart.state.briefing.needsDecisionConflicts[0]!.scopeKey,
        "code:/synth/r:src/e3.ts",
      );

      // 进一步验证：违约 Z 后重新确认 Z，同样不得吞掉并存的 src/e3.ts
      const ingViolateZ = await restarted.call<{ state: WatchPublicState }>(
        watchIngestObservationsRpc,
        {
          observations: [
            makeObs({
              eventId: "d1a-b4",
              hostId,
              sessionId: "d1a-sb",
              matterKey: "d1a-mb",
              title: "协同方",
              ownModifiedHunks: [
                { path: "src/z.ts", lineStart: 1, lineEnd: 15 },
                { path: "src/e3.ts", lineStart: 20, lineEnd: 30 },
              ],
              sourceSeq: 4,
            }),
          ],
        },
      );
      const cfZReconf = ingViolateZ.state.briefing.needsDecisionConflicts.find(
        (c) => c.conflictId === cfZ.conflictId,
      );
      assert.ok(cfZReconf, "违约 Z 应在原槽浮出再冲突");
      assert.equal(cfZReconf.reconflictAfterSettlement, true);

      await settleConflictViaRpc(restarted, {
        hostId,
        assistantAgentId: "ast-d1a",
        conflictId: cfZReconf.conflictId,
        scopeKey: cfZReconf.scopeKey,
        evidenceVersion: cfZReconf.evidenceVersion,
        watchGeneration: auth.auth.watchGeneration,
        requestId: "req-d1a-z-resettled",
        sides: ["d1a-sa", "d1a-sb"],
      });

      const persistedResettled = readPersistedWatchState(host.dir);
      assert.deepEqual(
        persistedResettled.settledScopes[cfZ.conflictId]?.reservedFiles,
        ["src/z.ts"],
        "重新确认违约槽 Z 时绝不能把并存的新冲突 src/e3.ts 吞入 Z",
      );
      const stateAfterResettle = await restarted.call<WatchPublicState>(watchGetStateRpc);
      assert.equal(stateAfterResettle.briefing.needsDecisionConflicts.length, 1);
      assert.equal(
        stateAfterResettle.briefing.needsDecisionConflicts[0]!.scopeKey,
        "code:/synth/r:src/e3.ts",
      );
    } finally {
      restarted.cleanup();
    }
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// 2) D1b: 依次新增并确认 x/y/z（及 plan 层 px/py）绝不串槽
// ============================================================================
test("R2-D1b: 依次确认 x/y/z 不串槽，单改 x 仅触发 x 再冲突", async () => {
  const hostId = "r2-d1b";
  const host = createIsolatedRpcHost(hostId);
  try {
    const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
      enabled: true,
      hostId,
      assistantAgentId: "ast-d1b",
      coordinationChannelMode: "isolated_mock_only",
    });

    // 1. 仅 x
    const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "d1b-a1",
          hostId,
          sessionId: "d1b-sa",
          matterKey: "d1b-ma",
          title: "路由负责方",
          ownModifiedHunks: [{ path: "src/x.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
        makeObs({
          eventId: "d1b-b1",
          hostId,
          sessionId: "d1b-sb",
          matterKey: "d1b-mb",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/x.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
      ],
    });
    const cfX = ing1.state.briefing.needsDecisionConflicts[0]!;
    const sX = await settleConflictViaRpc(host, {
      hostId,
      assistantAgentId: "ast-d1b",
      conflictId: cfX.conflictId,
      scopeKey: cfX.scopeKey,
      evidenceVersion: cfX.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-d1b-x",
      sides: ["d1b-sa", "d1b-sb"],
    });

    // 2. 保留 x，新增 y
    const ing2 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "d1b-a2",
          hostId,
          sessionId: "d1b-sa",
          matterKey: "d1b-ma",
          title: "路由负责方",
          ownModifiedHunks: [
            { path: "src/x.ts", lineStart: 1, lineEnd: 10 },
            { path: "src/y.ts", lineStart: 1, lineEnd: 10 },
          ],
          sourceSeq: 2,
        }),
        makeObs({
          eventId: "d1b-b2",
          hostId,
          sessionId: "d1b-sb",
          matterKey: "d1b-mb",
          title: "协同方",
          ownModifiedHunks: [
            { path: "src/x.ts", lineStart: 1, lineEnd: 10 },
            { path: "src/y.ts", lineStart: 1, lineEnd: 10 },
          ],
          sourceSeq: 2,
        }),
      ],
    });
    const cfY = ing2.state.briefing.needsDecisionConflicts[0]!;
    const sY = await settleConflictViaRpc(host, {
      hostId,
      assistantAgentId: "ast-d1b",
      conflictId: cfY.conflictId,
      scopeKey: cfY.scopeKey,
      evidenceVersion: cfY.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-d1b-y",
      sides: ["d1b-sa", "d1b-sb"],
    });

    // 3. 保留 x、y，新增 z
    const ing3 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "d1b-a3",
          hostId,
          sessionId: "d1b-sa",
          matterKey: "d1b-ma",
          title: "路由负责方",
          ownModifiedHunks: [
            { path: "src/x.ts", lineStart: 1, lineEnd: 10 },
            { path: "src/y.ts", lineStart: 1, lineEnd: 10 },
            { path: "src/z.ts", lineStart: 1, lineEnd: 10 },
          ],
          sourceSeq: 3,
        }),
        makeObs({
          eventId: "d1b-b3",
          hostId,
          sessionId: "d1b-sb",
          matterKey: "d1b-mb",
          title: "协同方",
          ownModifiedHunks: [
            { path: "src/x.ts", lineStart: 1, lineEnd: 10 },
            { path: "src/y.ts", lineStart: 1, lineEnd: 10 },
            { path: "src/z.ts", lineStart: 1, lineEnd: 10 },
          ],
          sourceSeq: 3,
        }),
      ],
    });
    const cfZ = ing3.state.briefing.needsDecisionConflicts[0]!;
    const sZ = await settleConflictViaRpc(host, {
      hostId,
      assistantAgentId: "ast-d1b",
      conflictId: cfZ.conflictId,
      scopeKey: cfZ.scopeKey,
      evidenceVersion: cfZ.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-d1b-z",
      sides: ["d1b-sa", "d1b-sb"],
    });

    const persisted = readPersistedWatchState(host.dir);
    assert.deepEqual(persisted.settledScopes[cfX.conflictId]?.reservedFiles, ["src/x.ts"]);
    assert.deepEqual(persisted.settledScopes[cfY.conflictId]?.reservedFiles, ["src/y.ts"]);
    assert.deepEqual(persisted.settledScopes[cfZ.conflictId]?.reservedFiles, ["src/z.ts"]);

    // 只把 x 扩 1 行：只有 x 变 reconflicted，y 和 z 保持 both_confirmed/active=true
    const ingViolateX = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "d1b-b4",
          hostId,
          sessionId: "d1b-sb",
          matterKey: "d1b-mb",
          title: "协同方",
          ownModifiedHunks: [
            { path: "src/x.ts", lineStart: 1, lineEnd: 11 },
            { path: "src/y.ts", lineStart: 1, lineEnd: 10 },
            { path: "src/z.ts", lineStart: 1, lineEnd: 10 },
          ],
          sourceSeq: 4,
        }),
      ],
    });
    assert.equal(ingViolateX.state.briefing.needsDecisionConflicts.length, 1);
    assert.equal(ingViolateX.state.briefing.needsDecisionConflicts[0]!.conflictId, cfX.conflictId);
    assert.equal(ingViolateX.state.briefing.settledConflicts.length, 2);

    const persistedAfter = readPersistedWatchState(host.dir);
    assert.equal(persistedAfter.coordinations[sX.coordinationKey]?.phase, "reconflicted");
    assert.equal(persistedAfter.coordinations[sY.coordinationKey]?.phase, "both_confirmed");
    assert.equal(persistedAfter.coordinations[sZ.coordinationKey]?.phase, "both_confirmed");
    assert.equal(persistedAfter.settledScopes[cfY.conflictId]?.active, true);
    assert.equal(persistedAfter.settledScopes[cfZ.conflictId]?.active, true);
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// 3) D4: 分工按规范化仓库根隔离，跨仓同名相对路径独立检出
// ============================================================================
test("R2-D4: 分工按规范化仓库根隔离，同事项对切到新仓库同名路径独立检出", async () => {
  const hostId = "r2-d4";
  const host = createIsolatedRpcHost(hostId);
  try {
    const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
      enabled: true,
      hostId,
      assistantAgentId: "ast-d4",
      coordinationChannelMode: "isolated_mock_only",
    });

    // 在 /synth/repo-r 确认 src/z.ts
    const ingR = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "d4-a1",
          hostId,
          sessionId: "d4-sa",
          matterKey: "d4-ma",
          repoRoot: "/synth/repo-r",
          title: "路由负责方",
          ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
        makeObs({
          eventId: "d4-b1",
          hostId,
          sessionId: "d4-sb",
          matterKey: "d4-mb",
          repoRoot: "/synth/repo-r",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
      ],
    });
    assert.equal(ingR.state.briefing.needsDecisionConflicts.length, 1);
    const cfR = ingR.state.briefing.needsDecisionConflicts[0]!;
    await settleConflictViaRpc(host, {
      hostId,
      assistantAgentId: "ast-d4",
      conflictId: cfR.conflictId,
      scopeKey: cfR.scopeKey,
      evidenceVersion: cfR.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-d4-r",
      sides: ["d4-sa", "d4-sb"],
    });

    // 保留会话与事项标识，双方切到 /synth/repo-s（含尾斜杠规范化）同段双写同名相对路径 src/z.ts
    const ingS = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "d4-a2",
          hostId,
          sessionId: "d4-sa",
          matterKey: "d4-ma",
          repoRoot: "/synth/repo-s/",
          title: "路由负责方",
          ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 12 }],
          sourceSeq: 2,
        }),
        makeObs({
          eventId: "d4-b2",
          hostId,
          sessionId: "d4-sb",
          matterKey: "d4-mb",
          repoRoot: "/synth/repo-s",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 12 }],
          sourceSeq: 2,
        }),
      ],
    });

    assert.equal(
      ingS.state.briefing.needsDecisionConflicts.length,
      1,
      "切到新仓库 /synth/repo-s 同段双写 src/z.ts 必须独立检出待决策，不得被 /synth/repo-r 分工过滤",
    );
    const persistedR = readPersistedWatchState(host.dir);
    assert.equal(
      (persistedR.settledScopes[cfR.conflictId] as { repoRoot?: string | null })?.repoRoot,
      "/synth/repo-r",
      "code 分工必须持久化规范化 repoRoot",
    );
    const cfS = ingS.state.briefing.needsDecisionConflicts[0]!;
    assert.equal(cfS.scopeKey, "code:/synth/repo-s:src/z.ts");
    assert.notEqual(cfS.conflictId, cfR.conflictId, "历史分工槽仍须占位避免 ID 冲突");
    assert.equal(cfS.riskLevel, "substantive_conflict");

    // 跨仓 action 冲突仍保持按 (kind, target) 全局比对
    const ingCrossAction = await host.call<{ state: WatchPublicState }>(
      watchIngestObservationsRpc,
      {
        observations: [
          makeObs({
            eventId: "d4-a3",
            hostId,
            sessionId: "d4-sa",
            matterKey: "d4-ma",
            repoRoot: "/synth/repo-s",
            title: "路由负责方",
            plannedActions: [
              { kind: "publish", target: "Plugin:Cross@1.0", summary: "发布 A" },
            ],
            sourceSeq: 3,
          }),
          makeObs({
            eventId: "d4-b3",
            hostId,
            sessionId: "d4-sb",
            matterKey: "d4-mb",
            repoRoot: "/synth/repo-t",
            title: "协同方",
            plannedActions: [
              { kind: "publish", target: "plugin:cross@1.0", summary: "发布 B" },
            ],
            sourceSeq: 3,
          }),
        ],
      },
    );
    const actionConflict = ingCrossAction.state.briefing.needsDecisionConflicts.find(
      (c) => c.riskLevel === "high_risk_duplicate",
    );
    assert.ok(actionConflict, "跨仓相同交付动作必须继续检出高危重复");
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// 4) D5: 重复发布/高危动作与范围外代码双写分槽并存 + E2 升级兼容 + unknown 保护
// ============================================================================
test("R2-D5: 重复高危动作与范围外代码双写分槽并存，且兼容 E2 升级与 unknown", async () => {
  const hostId = "r2-d5";
  const host = createIsolatedRpcHost(hostId);
  try {
    const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
      enabled: true,
      hostId,
      assistantAgentId: "ast-d5",
      coordinationChannelMode: "isolated_mock_only",
    });

    // 确认 X（src/x.ts）
    const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "d5-a1",
          hostId,
          sessionId: "d5-sa",
          matterKey: "d5-ma",
          title: "路由负责方",
          ownModifiedHunks: [{ path: "src/x.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
        makeObs({
          eventId: "d5-b1",
          hostId,
          sessionId: "d5-sb",
          matterKey: "d5-mb",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/x.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
      ],
    });
    const cfX = ing1.state.briefing.needsDecisionConflicts[0]!;
    await settleConflictViaRpc(host, {
      hostId,
      assistantAgentId: "ast-d5",
      conflictId: cfX.conflictId,
      scopeKey: cfX.scopeKey,
      evidenceVersion: cfX.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-d5-x",
      sides: ["d5-sa", "d5-sb"],
    });

    // 同批观测同时出现重复发布动作 + 范围外 src/e3.ts 同段双写
    const ing2 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "d5-a2",
          hostId,
          sessionId: "d5-sa",
          matterKey: "d5-ma",
          title: "路由负责方",
          ownModifiedHunks: [
            { path: "src/x.ts", lineStart: 1, lineEnd: 10 },
            { path: "src/e3.ts", lineStart: 10, lineEnd: 20 },
          ],
          plannedActions: [
            { kind: "publish", target: "pkg:demo@2.0.0", summary: "发布 demo 2.0" },
          ],
          sourceSeq: 2,
        }),
        makeObs({
          eventId: "d5-b2",
          hostId,
          sessionId: "d5-sb",
          matterKey: "d5-mb",
          title: "协同方",
          ownModifiedHunks: [
            { path: "src/x.ts", lineStart: 1, lineEnd: 10 },
            { path: "src/e3.ts", lineStart: 10, lineEnd: 20 },
          ],
          plannedActions: [
            { kind: "publish", target: "pkg:demo@2.0.0", summary: "重复发布 demo 2.0" },
          ],
          sourceSeq: 2,
        }),
      ],
    });

    assert.equal(
      ing2.state.briefing.needsDecisionConflicts.length,
      2,
      "重复发布动作与范围外代码双写必须分槽并存，不得因动作 continue 遮蔽代码双写",
    );
    const cfAct = ing2.state.briefing.needsDecisionConflicts.find((c) =>
      c.scopeKey.startsWith("action:publish:"),
    );
    const cfCode = ing2.state.briefing.needsDecisionConflicts.find(
      (c) => c.scopeKey === "code:/synth/r:src/e3.ts",
    );
    assert.ok(cfAct && cfCode);
    assert.notEqual(cfAct.conflictId, cfCode.conflictId);
    assert.notEqual(cfAct.conflictId, cfX.conflictId);
    assert.notEqual(cfCode.conflictId, cfX.conflictId);

    // 仅确认发布动作后直接重启，src/e3.ts 仍必须在待决策列表中
    await settleConflictViaRpc(host, {
      hostId,
      assistantAgentId: "ast-d5",
      conflictId: cfAct.conflictId,
      scopeKey: cfAct.scopeKey,
      evidenceVersion: cfAct.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-d5-act",
      sides: ["d5-sa", "d5-sb"],
    });
    host.cleanup();

    const restarted = createIsolatedRpcHost(hostId, host.dir);
    try {
      const stateAfterRestart = await restarted.call<WatchPublicState>(watchGetStateRpc);
      assert.equal(stateAfterRestart.briefing.needsDecisionConflicts.length, 1);
      assert.equal(
        stateAfterRestart.briefing.needsDecisionConflicts[0]!.conflictId,
        cfCode.conflictId,
      );
      assert.equal(
        stateAfterRestart.briefing.needsDecisionConflicts[0]!.scopeKey,
        "code:/synth/r:src/e3.ts",
      );
    } finally {
      restarted.cleanup();
    }
  } finally {
    host.cleanup();
  }

  // E2 兼容：单个未结算范围 plan -> code 升级仍复用原槽，旧键 retry=true 返回 blocked_scope_mismatch
  const e2HostId = "r2-d5-e2";
  const e2Host = createIsolatedRpcHost(e2HostId);
  try {
    const auth = await e2Host.call<WatchPublicState>(watchConfigureAuthRpc, {
      enabled: true,
      hostId: e2HostId,
      assistantAgentId: "ast-d5-e2",
      coordinationChannelMode: "isolated_mock_only",
    });
    const ingPlan = await e2Host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "e2-a1",
          hostId: e2HostId,
          sessionId: "e2-sa",
          matterKey: "e2-ma",
          plannedEntrypoints: ["ep.e2"],
          sourceSeq: 1,
        }),
        makeObs({
          eventId: "e2-b1",
          hostId: e2HostId,
          sessionId: "e2-sb",
          matterKey: "e2-mb",
          plannedEntrypoints: ["ep.e2"],
          sourceSeq: 1,
        }),
      ],
    });
    const cfPlan = ingPlan.state.briefing.needsDecisionConflicts[0]!;
    const confirmPlan = await e2Host.call<{
      status: string;
      coordination: { coordinationKey: string } | null;
    }>(watchConfirmCoordinationRpc, {
      hostId: e2HostId,
      assistantAgentId: "ast-d5-e2",
      conflictId: cfPlan.conflictId,
      scopeKey: cfPlan.scopeKey,
      evidenceVersion: cfPlan.evidenceVersion,
      expectedWatchGeneration: auth.auth.watchGeneration,
      requestId: "req-e2-1",
    });
    assert.equal(confirmPlan.status, "delivered");
    const oldKey = confirmPlan.coordination!.coordinationKey;

    // 升级为同段代码双写
    const ingCode = await e2Host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "e2-a2",
          hostId: e2HostId,
          sessionId: "e2-sa",
          matterKey: "e2-ma",
          plannedEntrypoints: ["ep.e2"],
          ownModifiedHunks: [{ path: "src/e2.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 2,
        }),
        makeObs({
          eventId: "e2-b2",
          hostId: e2HostId,
          sessionId: "e2-sb",
          matterKey: "e2-mb",
          plannedEntrypoints: ["ep.e2"],
          ownModifiedHunks: [{ path: "src/e2.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 2,
        }),
      ],
    });
    assert.equal(ingCode.state.briefing.needsDecisionConflicts.length, 1);
    assert.equal(ingCode.state.briefing.needsDecisionConflicts[0]!.conflictId, cfPlan.conflictId);
    const recRes = await e2Host.call<{ status: string }>(watchReconcileCoordinationRpc, {
      coordinationKey: oldKey,
      retryFailedSidesOnly: true,
    });
    assert.equal(recRes.status, "blocked_scope_mismatch");

    // 证据不足时仍输出 unknown，不误判安全
    const ingUnk = await e2Host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "e2-a3",
          hostId: e2HostId,
          sessionId: "e2-sa",
          matterKey: "e2-ma",
          evidenceSufficient: false,
          missingEvidenceReasons: ["缺失最新差异基线"],
          sourceSeq: 3,
        }),
      ],
    });
    assert.equal(ingUnk.state.briefing.needsDecisionConflicts[0]?.riskLevel, "unknown");
  } finally {
    e2Host.cleanup();
  }
});

// ============================================================================
// 5) S1: 默认核对（省略 retry）与 true 核对均拦截已再冲突旧键且零改盘
// ============================================================================
test("R2-S1: 默认核对与 retry=true 均阻断已再冲突旧键且三份磁盘文件零改动", async () => {
  const hostId = "r2-s1";
  const host = createIsolatedRpcHost(hostId);
  try {
    const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
      enabled: true,
      hostId,
      assistantAgentId: "ast-s1",
      coordinationChannelMode: "isolated_mock_only",
    });

    const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "s1-a1",
          hostId,
          sessionId: "s1-sa",
          matterKey: "s1-ma",
          title: "路由负责方",
          ownModifiedHunks: [{ path: "src/x.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
        makeObs({
          eventId: "s1-b1",
          hostId,
          sessionId: "s1-sb",
          matterKey: "s1-mb",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/x.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
      ],
    });
    const cfX = ing1.state.briefing.needsDecisionConflicts[0]!;
    const settledX = await settleConflictViaRpc(host, {
      hostId,
      assistantAgentId: "ast-s1",
      conflictId: cfX.conflictId,
      scopeKey: cfX.scopeKey,
      evidenceVersion: cfX.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-s1-x",
      sides: ["s1-sa", "s1-sb"],
    });

    // 触发再冲突
    await host.call(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "s1-b2",
          hostId,
          sessionId: "s1-sb",
          matterKey: "s1-mb",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/x.ts", lineStart: 1, lineEnd: 18 }],
          sourceSeq: 2,
        }),
      ],
    });

    const stateShaBefore = sha256OrNull(host.stateFilePath);
    const recAShaBefore = sha256OrNull(receiverFilePath(host.dir, "s1-sa"));
    const recBShaBefore = sha256OrNull(receiverFilePath(host.dir, "s1-sb"));

    // 1. 省略 retryFailedSidesOnly（默认 false）
    const defaultRec = await host.call<{
      status: string;
      coordination: { phase: string } | null;
    }>(watchReconcileCoordinationRpc, {
      coordinationKey: settledX.coordinationKey,
    });
    assert.equal(defaultRec.status, "blocked_stale_evidence");
    assert.equal(defaultRec.coordination?.phase, "reconflicted");
    assert.equal(sha256OrNull(host.stateFilePath), stateShaBefore, "默认核对旧键不得改写 watch-state.json");
    assert.equal(sha256OrNull(receiverFilePath(host.dir, "s1-sa")), recAShaBefore);
    assert.equal(sha256OrNull(receiverFilePath(host.dir, "s1-sb")), recBShaBefore);

    // 2. 显式传 retryFailedSidesOnly: true
    const trueRec = await host.call<{
      status: string;
      coordination: { phase: string } | null;
    }>(watchReconcileCoordinationRpc, {
      coordinationKey: settledX.coordinationKey,
      retryFailedSidesOnly: true,
    });
    assert.equal(trueRec.status, "blocked_stale_evidence");
    assert.equal(trueRec.coordination?.phase, "reconflicted");
    assert.equal(sha256OrNull(host.stateFilePath), stateShaBefore);
    assert.equal(sha256OrNull(receiverFilePath(host.dir, "s1-sa")), recAShaBefore);
    assert.equal(sha256OrNull(receiverFilePath(host.dir, "s1-sb")), recBShaBefore);

    // 3. 撤权优先级必须仍高于 reconflicted
    await host.call(watchRevokeAuthRpc, {});
    const revokedRec = await host.call<{ status: string }>(watchReconcileCoordinationRpc, {
      coordinationKey: settledX.coordinationKey,
    });
    assert.equal(revokedRec.status, "blocked_revoked");
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// 6) S2 / QA-D1: 再冲突期间普通进展/心跳刷新不重复升版、不清空在途协调；实际扩段仍升版
// ============================================================================
test("R2-S2: 再冲突期间普通刷新保留版本与在途协调完成双确认，真实扩段仍升版", async () => {
  // 覆盖全部 6 类违约：扩行、新增行段、新增未跟踪、触及入口、触及接口、修改动作摘要
  const cases: Array<{
    name: string;
    initA: Partial<WatchSessionObservationInput>;
    initB: Partial<WatchSessionObservationInput>;
    violateB: Partial<WatchSessionObservationInput>;
    escalateB: Partial<WatchSessionObservationInput>;
  }> = [
    {
      name: "expand-hunk",
      initA: { ownModifiedHunks: [{ path: "src/a.ts", lineStart: 1, lineEnd: 10 }] },
      initB: { ownModifiedHunks: [{ path: "src/a.ts", lineStart: 5, lineEnd: 15 }] },
      violateB: { ownModifiedHunks: [{ path: "src/a.ts", lineStart: 5, lineEnd: 25 }] },
      escalateB: { ownModifiedHunks: [{ path: "src/a.ts", lineStart: 5, lineEnd: 35 }] },
    },
    {
      name: "new-hunk",
      initA: { plannedFiles: ["src/b.ts"] },
      initB: { plannedFiles: ["src/b.ts"] },
      violateB: {
        plannedFiles: ["src/b.ts"],
        ownModifiedHunks: [{ path: "src/b.ts", lineStart: 1, lineEnd: 8 }],
      },
      escalateB: {
        plannedFiles: ["src/b.ts"],
        ownModifiedHunks: [{ path: "src/b.ts", lineStart: 1, lineEnd: 16 }],
      },
    },
    {
      name: "new-untracked",
      initA: { plannedFiles: ["docs/new.md"] },
      initB: { plannedFiles: ["docs/new.md"] },
      violateB: { plannedFiles: ["docs/new.md"], untrackedFiles: ["docs/new.md"] },
      escalateB: {
        plannedFiles: ["docs/new.md"],
        untrackedFiles: ["docs/new.md"],
        ownModifiedHunks: [{ path: "docs/new.md", lineStart: 1, lineEnd: 5 }],
      },
    },
    {
      name: "touched-entrypoint",
      initA: { plannedEntrypoints: ["ep.s2"] },
      initB: { plannedEntrypoints: ["ep.s2"] },
      violateB: { plannedEntrypoints: ["ep.s2"], touchedEntrypoints: ["ep.s2"] },
      escalateB: {
        plannedEntrypoints: ["ep.s2"],
        touchedEntrypoints: ["ep.s2"],
        ownModifiedHunks: [{ path: "src/other.ts", lineStart: 1, lineEnd: 5 }],
      },
    },
    {
      name: "touched-interface",
      initA: { plannedInterfaces: ["rpc:s2.api"] },
      initB: { plannedInterfaces: ["rpc:s2.api"] },
      violateB: { plannedInterfaces: ["rpc:s2.api"], touchedInterfaces: ["rpc:s2.api"] },
      escalateB: {
        plannedInterfaces: ["rpc:s2.api"],
        touchedInterfaces: ["rpc:s2.api"],
        ownModifiedHunks: [{ path: "src/other-iface.ts", lineStart: 1, lineEnd: 5 }],
      },
    },
    {
      name: "action-summary-change",
      initA: { plannedActions: [{ kind: "publish", target: "pkg:s2@1.0", summary: "发布 v1" }] },
      initB: { plannedActions: [{ kind: "publish", target: "pkg:s2@1.0", summary: "草稿 v1" }] },
      violateB: { plannedActions: [{ kind: "publish", target: "pkg:s2@1.0", summary: "准备强推 v1" }] },
      escalateB: { plannedActions: [{ kind: "publish", target: "pkg:s2@1.0", summary: "改为强推 v2" }] },
    },
  ];

  for (const tc of cases) {
    const hostId = `r2-s2-${tc.name}`;
    const host = createIsolatedRpcHost(hostId);
    try {
      const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
        enabled: true,
        hostId,
        assistantAgentId: `ast-${tc.name}`,
        coordinationChannelMode: "isolated_mock_only",
      });
      const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          makeObs({
            eventId: `${tc.name}-a1`,
            hostId,
            sessionId: `${tc.name}-sa`,
            matterKey: `${tc.name}-ma`,
            title: "路由负责方",
            sourceSeq: 1,
            ...tc.initA,
          }),
          makeObs({
            eventId: `${tc.name}-b1`,
            hostId,
            sessionId: `${tc.name}-sb`,
            matterKey: `${tc.name}-mb`,
            title: "协同方",
            sourceSeq: 1,
            ...tc.initB,
          }),
        ],
      });
      const cf1 = ing1.state.briefing.needsDecisionConflicts[0]!;
      await settleConflictViaRpc(host, {
        hostId,
        assistantAgentId: `ast-${tc.name}`,
        conflictId: cf1.conflictId,
        scopeKey: cf1.scopeKey,
        evidenceVersion: cf1.evidenceVersion,
        watchGeneration: auth.auth.watchGeneration,
        requestId: `req-${tc.name}-1`,
        sides: [`${tc.name}-sa`, `${tc.name}-sb`],
      });

      // 违约 -> 升到 v2
      const ingV = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          makeObs({
            eventId: `${tc.name}-b2`,
            hostId,
            sessionId: `${tc.name}-sb`,
            matterKey: `${tc.name}-mb`,
            title: "协同方",
            sourceSeq: 2,
            ...tc.violateB,
          }),
        ],
      });
      const cfV = ingV.state.briefing.needsDecisionConflicts[0]!;
      assert.equal(cfV.evidenceVersion, 2, `${tc.name}: 首次违约应升至 v2`);

      // 启动二次确认：送达 + A 先确认
      const sent2 = await host.call<{
        status: string;
        coordination: { coordinationKey: string } | null;
      }>(watchConfirmCoordinationRpc, {
        hostId,
        assistantAgentId: `ast-${tc.name}`,
        conflictId: cfV.conflictId,
        scopeKey: cfV.scopeKey,
        evidenceVersion: cfV.evidenceVersion,
        expectedWatchGeneration: auth.auth.watchGeneration,
        requestId: `req-${tc.name}-2`,
      });
      assert.equal(sent2.status, "delivered");
      const key2 = sent2.coordination!.coordinationKey;
      await host.call(watchConfirmReceiverRpc, {
        sessionId: `${tc.name}-sa`,
        coordinationKey: key2,
      });

      // 保持违约证据完全不变，仅刷新 observedAt / completedSummary / nextStep
      const ingHb = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          makeObs({
            eventId: `${tc.name}-b3`,
            hostId,
            sessionId: `${tc.name}-sb`,
            matterKey: `${tc.name}-mb`,
            title: "协同方",
            completedSummary: "已完成普通进展同步",
            nextStep: "等待确认分工",
            sourceSeq: 3,
            ...tc.violateB,
          }),
        ],
      });
      const cfHb = ingHb.state.briefing.needsDecisionConflicts[0]!;
      assert.equal(cfHb.evidenceVersion, 2, `${tc.name}: 普通刷新不得递增版本`);
      assert.equal(cfHb.activeCoordinationKey, key2, `${tc.name}: 普通刷新不得清空在途协调键`);

      // 重启恢复后再来一次原样普通刷新，依然保留 v2 与在途键，且 B 确认顺利完成
      host.cleanup();
      const restarted = createIsolatedRpcHost(hostId, host.dir);
      try {
        const ingHbRestart = await restarted.call<{ state: WatchPublicState }>(
          watchIngestObservationsRpc,
          {
            observations: [
              makeObs({
                eventId: `${tc.name}-b4`,
                hostId,
                sessionId: `${tc.name}-sb`,
                matterKey: `${tc.name}-mb`,
                title: "协同方",
                completedSummary: "重启后心跳",
                nextStep: "准备确认",
                sourceSeq: 4,
                ...tc.violateB,
              }),
            ],
          },
        );
        const cfHb2 = ingHbRestart.state.briefing.needsDecisionConflicts[0]!;
        assert.equal(cfHb2.evidenceVersion, 2);
        assert.equal(cfHb2.activeCoordinationKey, key2);

        const afterB = await restarted.call<WatchPublicState>(watchConfirmReceiverRpc, {
          sessionId: `${tc.name}-sb`,
          coordinationKey: key2,
        });
        assert.equal(
          afterB.coordinations.find((c) => c.coordinationKey === key2)?.phase,
          "both_confirmed",
          `${tc.name}: 普通刷新后 B 确认必须顺利完成进入 both_confirmed`,
        );
      } finally {
        restarted.cleanup();
      }
    } finally {
      host.cleanup();
    }
  }

  // 额外验证：再冲突期间非负责方真实扩段（5..25 -> 5..40）仍必须升版并清空在途协调键
  const escHostId = "r2-s2-escalate";
  const escHost = createIsolatedRpcHost(escHostId);
  try {
    const auth = await escHost.call<WatchPublicState>(watchConfigureAuthRpc, {
      enabled: true,
      hostId: escHostId,
      assistantAgentId: "ast-s2-esc",
      coordinationChannelMode: "isolated_mock_only",
    });
    const ing1 = await escHost.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "esc-a1",
          hostId: escHostId,
          sessionId: "esc-sa",
          matterKey: "esc-ma",
          title: "路由负责方",
          ownModifiedHunks: [{ path: "src/e.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
        makeObs({
          eventId: "esc-b1",
          hostId: escHostId,
          sessionId: "esc-sb",
          matterKey: "esc-mb",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/e.ts", lineStart: 5, lineEnd: 15 }],
          sourceSeq: 1,
        }),
      ],
    });
    const cf1 = ing1.state.briefing.needsDecisionConflicts[0]!;
    await settleConflictViaRpc(escHost, {
      hostId: escHostId,
      assistantAgentId: "ast-s2-esc",
      conflictId: cf1.conflictId,
      scopeKey: cf1.scopeKey,
      evidenceVersion: cf1.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-esc-1",
      sides: ["esc-sa", "esc-sb"],
    });
    const ingV = await escHost.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "esc-b2",
          hostId: escHostId,
          sessionId: "esc-sb",
          matterKey: "esc-mb",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/e.ts", lineStart: 5, lineEnd: 25 }],
          sourceSeq: 2,
        }),
      ],
    });
    const cfV = ingV.state.briefing.needsDecisionConflicts[0]!;
    const sent2 = await escHost.call<{
      status: string;
      coordination: { coordinationKey: string } | null;
    }>(watchConfirmCoordinationRpc, {
      hostId: escHostId,
      assistantAgentId: "ast-s2-esc",
      conflictId: cfV.conflictId,
      scopeKey: cfV.scopeKey,
      evidenceVersion: cfV.evidenceVersion,
      expectedWatchGeneration: auth.auth.watchGeneration,
      requestId: "req-esc-2",
    });
    const key2 = sent2.coordination!.coordinationKey;

    // 真实扩段 5..25 -> 5..40 -> 必须升版至 v3 并清空在途协调键
    const ingEsc = await escHost.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "esc-b3",
          hostId: escHostId,
          sessionId: "esc-sb",
          matterKey: "esc-mb",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/e.ts", lineStart: 5, lineEnd: 40 }],
          sourceSeq: 3,
        }),
      ],
    });
    const cfEsc = ingEsc.state.briefing.needsDecisionConflicts[0]!;
    assert.equal(cfEsc.evidenceVersion, 3, "真实扩段必须升版");
    assert.equal(cfEsc.activeCoordinationKey, null, "真实扩段必须清空旧在途协调键");
    const recBlocked = await escHost.call<{ status: string }>(watchReconcileCoordinationRpc, {
      coordinationKey: key2,
      retryFailedSidesOnly: true,
    });
    assert.equal(recBlocked.status, "blocked_stale_evidence");
  } finally {
    escHost.cleanup();
  }
});

// ============================================================================
// 7) S3 / QA-D2: 违约回退至基线后保留原槽与保护范围（不漂移 ::s2），并保持 QA-07a/c
// ============================================================================
test("R2-S3: 违约回退保原槽不漂移 ::s2，清空后再单写重开原槽升版，且 QA-07a/c 全成立", async () => {
  // Part A: QA-07b + 清空后再单写重开原槽
  const hostId = "r2-s3-main";
  const host = createIsolatedRpcHost(hostId);
  try {
    const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
      enabled: true,
      hostId,
      assistantAgentId: "ast-s3",
      coordinationChannelMode: "isolated_mock_only",
    });

    // 双方在 src/z.ts 原基线 1-10
    const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "s3-a1",
          hostId,
          sessionId: "s3-sa",
          matterKey: "s3-ma",
          title: "路由负责方",
          ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
        makeObs({
          eventId: "s3-b1",
          hostId,
          sessionId: "s3-sb",
          matterKey: "s3-mb",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
      ],
    });
    const cfZ = ing1.state.briefing.needsDecisionConflicts[0]!;
    const settledZ = await settleConflictViaRpc(host, {
      hostId,
      assistantAgentId: "ast-s3",
      conflictId: cfZ.conflictId,
      scopeKey: cfZ.scopeKey,
      evidenceVersion: cfZ.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-s3-1",
      sides: ["s3-sa", "s3-sb"],
    });

    // B 扩到 1-11 -> 违约再冲突（v2）
    const ingViolate = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "s3-b2",
          hostId,
          sessionId: "s3-sb",
          matterKey: "s3-mb",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 11 }],
          sourceSeq: 2,
        }),
      ],
    });
    assert.equal(ingViolate.state.briefing.needsDecisionConflicts[0]?.evidenceVersion, 2);

    // B 撤回到确认基线 1-10 -> 原槽收起、绝不漂移生成 ::s2、旧键仍永久 reconflicted
    const ingRevert = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "s3-b3",
          hostId,
          sessionId: "s3-sb",
          matterKey: "s3-mb",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 3,
        }),
      ],
    });
    assert.equal(
      ingRevert.state.briefing.needsDecisionConflicts.length,
      0,
      "撤回至确认基线后违约应收起，绝不生成 ::s2 重复报警",
    );
    const wsRevert = readPersistedWatchState(host.dir);
    assert.deepEqual(
      Object.keys(wsRevert.conflicts),
      [cfZ.conflictId],
      "应保留原槽记录且绝不生成 ::s2",
    );
    assert.equal(wsRevert.coordinations[settledZ.coordinationKey]?.phase, "reconflicted");
    const recOld = await host.call<{ status: string }>(watchReconcileCoordinationRpc, {
      coordinationKey: settledZ.coordinationKey,
    });
    assert.equal(recOld.status, "blocked_stale_evidence");

    // 重启并双方清空差异，随后 B 再单写 src/z.ts 25-26 行 -> 仍在原槽重开并升版至 v3
    host.cleanup();
    const restarted = createIsolatedRpcHost(hostId, host.dir);
    try {
      const ingClear = await restarted.call<{ state: WatchPublicState }>(
        watchIngestObservationsRpc,
        {
          observations: [
            makeObs({
              eventId: "s3-a2",
              hostId,
              sessionId: "s3-sa",
              matterKey: "s3-ma",
              title: "路由负责方",
              ownModifiedHunks: [],
              sourceSeq: 2,
            }),
            makeObs({
              eventId: "s3-b4",
              hostId,
              sessionId: "s3-sb",
              matterKey: "s3-mb",
              title: "协同方",
              ownModifiedHunks: [],
              sourceSeq: 4,
            }),
          ],
        },
      );
      assert.equal(ingClear.state.briefing.needsDecisionConflicts.length, 0);

      const ingSoloWrite = await restarted.call<{ state: WatchPublicState }>(
        watchIngestObservationsRpc,
        {
          observations: [
            makeObs({
              eventId: "s3-b5",
              hostId,
              sessionId: "s3-sb",
              matterKey: "s3-mb",
              title: "协同方",
              ownModifiedHunks: [{ path: "src/z.ts", lineStart: 25, lineEnd: 26 }],
              sourceSeq: 5,
            }),
          ],
        },
      );
      assert.equal(
        ingSoloWrite.state.briefing.needsDecisionConflicts.length,
        1,
        "清空差异后非负责方再次单写受保护文件必须重新告警",
      );
      const reopened = ingSoloWrite.state.briefing.needsDecisionConflicts[0]!;
      assert.equal(reopened.conflictId, cfZ.conflictId, "必须在原槽重开");
      assert.equal(reopened.reconflictAfterSettlement, true);
      assert.ok(reopened.evidenceVersion >= 3, `重开必须升版（实际 v${reopened.evidenceVersion}）`);
    } finally {
      restarted.cleanup();
    }
  } finally {
    host.cleanup();
  }

  // Part B: QA-07a（彻底撤销违约与规划时无残留待决策与幽灵冲突）
  const host7a = createIsolatedRpcHost("r2-s3-7a");
  try {
    const auth = await host7a.call<WatchPublicState>(watchConfigureAuthRpc, {
      enabled: true,
      hostId: "r2-s3-7a",
      assistantAgentId: "ast-7a",
      coordinationChannelMode: "isolated_mock_only",
    });
    const ing1 = await host7a.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "7a-a1",
          hostId: "r2-s3-7a",
          sessionId: "7a-sa",
          matterKey: "7a-ma",
          title: "路由负责方",
          plannedEntrypoints: ["ep.7a"],
          sourceSeq: 1,
        }),
        makeObs({
          eventId: "7a-b1",
          hostId: "r2-s3-7a",
          sessionId: "7a-sb",
          matterKey: "7a-mb",
          title: "协同方",
          plannedEntrypoints: ["ep.7a"],
          sourceSeq: 1,
        }),
      ],
    });
    const cf = ing1.state.briefing.needsDecisionConflicts[0]!;
    const settled = await settleConflictViaRpc(host7a, {
      hostId: "r2-s3-7a",
      assistantAgentId: "ast-7a",
      conflictId: cf.conflictId,
      scopeKey: cf.scopeKey,
      evidenceVersion: cf.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-7a",
      sides: ["7a-sa", "7a-sb"],
    });
    await host7a.call(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "7a-b2",
          hostId: "r2-s3-7a",
          sessionId: "7a-sb",
          matterKey: "7a-mb",
          title: "协同方",
          plannedEntrypoints: ["ep.7a"],
          touchedEntrypoints: ["ep.7a"],
          sourceSeq: 2,
        }),
      ],
    });
    const ingRev = await host7a.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "7a-b3",
          hostId: "r2-s3-7a",
          sessionId: "7a-sb",
          matterKey: "7a-mb",
          title: "协同方",
          sourceSeq: 3,
        }),
      ],
    });
    const ws7a = readPersistedWatchState(host7a.dir);
    assert.equal(ingRev.state.briefing.needsDecisionConflicts.length, 0);
    assert.equal(ingRev.state.briefing.settledConflicts.length, 0);
    assert.equal(Object.keys(ws7a.conflicts).length, 0);
    assert.equal(ws7a.coordinations[settled.coordinationKey]?.phase, "reconflicted");
    assert.equal(ws7a.settledScopes[cf.conflictId]?.active, false);
  } finally {
    host7a.cleanup();
  }

  // Part C: QA-07c（再冲突后重新双确认更新基线与二次违约检出）
  const host7c = createIsolatedRpcHost("r2-s3-7c");
  try {
    const auth = await host7c.call<WatchPublicState>(watchConfigureAuthRpc, {
      enabled: true,
      hostId: "r2-s3-7c",
      assistantAgentId: "ast-7c",
      coordinationChannelMode: "isolated_mock_only",
    });
    const ing1 = await host7c.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "7c-a1",
          hostId: "r2-s3-7c",
          sessionId: "7c-sa",
          matterKey: "7c-ma",
          title: "路由负责方",
          ownModifiedHunks: [{ path: "src/x.ts", lineStart: 1, lineEnd: 20 }],
          sourceSeq: 1,
        }),
        makeObs({
          eventId: "7c-b1",
          hostId: "r2-s3-7c",
          sessionId: "7c-sb",
          matterKey: "7c-mb",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/x.ts", lineStart: 15, lineEnd: 25 }],
          sourceSeq: 1,
        }),
      ],
    });
    const cf1 = ing1.state.briefing.needsDecisionConflicts[0]!;
    const s1 = await settleConflictViaRpc(host7c, {
      hostId: "r2-s3-7c",
      assistantAgentId: "ast-7c",
      conflictId: cf1.conflictId,
      scopeKey: cf1.scopeKey,
      evidenceVersion: cf1.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-7c-1",
      sides: ["7c-sa", "7c-sb"],
    });
    const ingV1 = await host7c.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "7c-b2",
          hostId: "r2-s3-7c",
          sessionId: "7c-sb",
          matterKey: "7c-mb",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/x.ts", lineStart: 15, lineEnd: 45 }],
          sourceSeq: 2,
        }),
      ],
    });
    const cfRe1 = ingV1.state.briefing.needsDecisionConflicts[0]!;
    const s2 = await settleConflictViaRpc(host7c, {
      hostId: "r2-s3-7c",
      assistantAgentId: "ast-7c",
      conflictId: cfRe1.conflictId,
      scopeKey: cfRe1.scopeKey,
      evidenceVersion: cfRe1.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-7c-2",
      sides: ["7c-sa", "7c-sb"],
    });
    assert.notEqual(s1.coordinationKey, s2.coordinationKey);

    const ingRefresh = await host7c.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "7c-b3",
          hostId: "r2-s3-7c",
          sessionId: "7c-sb",
          matterKey: "7c-mb",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/x.ts", lineStart: 15, lineEnd: 45 }],
          sourceSeq: 3,
        }),
      ],
    });
    assert.equal(ingRefresh.state.briefing.needsDecisionConflicts.length, 0);
    assert.equal(ingRefresh.state.briefing.settledConflicts.length, 1);

    const ingV2 = await host7c.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "7c-b4",
          hostId: "r2-s3-7c",
          sessionId: "7c-sb",
          matterKey: "7c-mb",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/x.ts", lineStart: 15, lineEnd: 60 }],
          sourceSeq: 4,
        }),
      ],
    });
    assert.equal(ingV2.state.briefing.needsDecisionConflicts.length, 1);
    assert.equal(ingV2.state.briefing.needsDecisionConflicts[0]!.evidenceVersion, 3);
    const ws7c = readPersistedWatchState(host7c.dir);
    assert.equal(ws7c.coordinations[s1.coordinationKey]?.phase, "reconflicted");
    assert.equal(ws7c.coordinations[s2.coordinationKey]?.phase, "reconflicted");
  } finally {
    host7c.cleanup();
  }
});

// ============================================================================
// 8) S4: 重新双确认即刻清除再冲突标记并收起待决策（推进 verified 与重启均保持）
// ============================================================================
test("R2-S4: 再冲突后重新双确认无需额外观测即刻收起，verified 与重启保持待决策 0 / 已分工 1", async () => {
  const hostId = "r2-s4";
  const host = createIsolatedRpcHost(hostId);
  try {
    const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
      enabled: true,
      hostId,
      assistantAgentId: "ast-s4",
      coordinationChannelMode: "isolated_mock_only",
    });

    const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "s4-a1",
          hostId,
          sessionId: "s4-sa",
          matterKey: "s4-ma",
          title: "路由负责方",
          ownModifiedHunks: [{ path: "src/x.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
        makeObs({
          eventId: "s4-b1",
          hostId,
          sessionId: "s4-sb",
          matterKey: "s4-mb",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/x.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
      ],
    });
    const cf1 = ing1.state.briefing.needsDecisionConflicts[0]!;
    await settleConflictViaRpc(host, {
      hostId,
      assistantAgentId: "ast-s4",
      conflictId: cf1.conflictId,
      scopeKey: cf1.scopeKey,
      evidenceVersion: cf1.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-s4-1",
      sides: ["s4-sa", "s4-sb"],
    });

    // 触发再冲突
    const ingV = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "s4-b2",
          hostId,
          sessionId: "s4-sb",
          matterKey: "s4-mb",
          title: "协同方",
          ownModifiedHunks: [{ path: "src/x.ts", lineStart: 1, lineEnd: 20 }],
          sourceSeq: 2,
        }),
      ],
    });
    const cfRe = ingV.state.briefing.needsDecisionConflicts[0]!;
    assert.equal(cfRe.reconflictAfterSettlement, true);

    // 重新双确认：不得需要额外观测，即刻收起待决策！
    const settled2 = await settleConflictViaRpc(host, {
      hostId,
      assistantAgentId: "ast-s4",
      conflictId: cfRe.conflictId,
      scopeKey: cfRe.scopeKey,
      evidenceVersion: cfRe.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-s4-2",
      sides: ["s4-sa", "s4-sb"],
    });

    assert.equal(
      settled2.state.briefing.needsDecisionConflicts.length,
      0,
      "重新双确认后必须无需额外观测即刻收起待决策",
    );
    assert.equal(settled2.state.briefing.settledConflicts.length, 1);
    assert.equal(settled2.state.briefing.settledConflicts[0]!.reconflictAfterSettlement, false);
    assert.equal(settled2.state.briefing.settledConflicts[0]!.riskLevel, "parallel_safe");

    // 推进到 overlap_stopped -> verified，并重启读盘核验
    await host.call(watchMarkOverlapStoppedRpc, {
      coordinationKey: settled2.coordinationKey,
    });
    const afterVerified = await host.call<WatchPublicState>(watchMarkVerifiedRpc, {
      coordinationKey: settled2.coordinationKey,
    });
    assert.equal(afterVerified.briefing.needsDecisionConflicts.length, 0);
    assert.equal(afterVerified.briefing.settledConflicts.length, 1);
    assert.equal(afterVerified.briefing.settledConflicts[0]!.coordinationPhase, "verified");

    host.cleanup();
    const restarted = createIsolatedRpcHost(hostId, host.dir);
    try {
      const bootState = await restarted.call<WatchPublicState>(watchGetStateRpc);
      assert.equal(bootState.briefing.needsDecisionConflicts.length, 0);
      assert.equal(bootState.briefing.settledConflicts.length, 1);
      assert.equal(bootState.briefing.settledConflicts[0]!.coordinationPhase, "verified");
      assert.equal(bootState.briefing.settledConflicts[0]!.reconflictAfterSettlement, false);
    } finally {
      restarted.cleanup();
    }
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// 9) D2: 同事项多写者按 (sessionId, worktreePath) 分桶保存和比对基线
// ============================================================================
test("R2-D2: 同事项子写者不得借用队友旧基线，且继续排除 QA 与只读评审", async () => {
  const hostId = "r2-d2";
  const host = createIsolatedRpcHost(hostId);
  try {
    const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
      enabled: true,
      hostId,
      assistantAgentId: "ast-d2",
      coordinationChannelMode: "isolated_mock_only",
    });

    // 确认前：A 与 B 都在 src/z.ts 1-10；同事项子写者 C 在另一工作树确认前无差异
    const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "d2-a1",
          hostId,
          sessionId: "d2-sa",
          matterKey: "d2-ma",
          worktreePath: "/synth/wt/a",
          title: "路由负责方",
          ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
        makeObs({
          eventId: "d2-b1",
          hostId,
          sessionId: "d2-sb",
          matterKey: "d2-mb",
          worktreePath: "/synth/wt/b",
          title: "协同方主写者",
          ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
        makeObs({
          eventId: "d2-c1",
          hostId,
          sessionId: "d2-sc",
          parentAgentId: "d2-sb",
          matterKey: "d2-mb",
          worktreePath: "/synth/wt/c",
          title: "协同方子写者",
          ownModifiedHunks: [],
          sourceSeq: 1,
        }),
      ],
    });
    const cf = ing1.state.briefing.needsDecisionConflicts[0]!;
    await settleConflictViaRpc(host, {
      hostId,
      assistantAgentId: "ast-d2",
      conflictId: cf.conflictId,
      scopeKey: cf.scopeKey,
      evidenceVersion: cf.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-d2-1",
      sides: ["d2-sa", "d2-sb"],
    });

    // 先验证 QA / reviewer 角色带 src/z.ts 1-10 绝不误报
    const ingReadonly = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "d2-qa1",
          hostId,
          sessionId: "d2-sqa",
          parentAgentId: "d2-sb",
          matterKey: "d2-mb",
          worktreePath: "/synth/wt/qa",
          role: "qa",
          title: "只读QA",
          ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
        makeObs({
          eventId: "d2-rev1",
          hostId,
          sessionId: "d2-srev",
          parentAgentId: "d2-sb",
          matterKey: "d2-mb",
          worktreePath: "/synth/wt/rev",
          role: "reviewer",
          title: "只读评审",
          ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 1,
        }),
      ],
    });
    assert.equal(ingReadonly.state.briefing.needsDecisionConflicts.length, 0, "QA/reviewer 不得触发违约");

    // 确认后：子写者 C 在 /synth/wt/c 首次独立改 src/z.ts 1-10 行（与 B 旧基线同区间），B 原差异仍在
    const ingCWrite = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        makeObs({
          eventId: "d2-c2",
          hostId,
          sessionId: "d2-sc",
          parentAgentId: "d2-sb",
          matterKey: "d2-mb",
          worktreePath: "/synth/wt/c",
          title: "协同方子写者",
          ownModifiedHunks: [{ path: "src/z.ts", lineStart: 1, lineEnd: 10 }],
          sourceSeq: 2,
        }),
      ],
    });
    assert.equal(
      ingCWrite.state.briefing.needsDecisionConflicts.length,
      1,
      "子写者 C 从空基线起算，首次改写 src/z.ts 1-10 行不得借用队友 B 的旧基线，必须触发再冲突",
    );
    assert.equal(ingCWrite.state.briefing.needsDecisionConflicts[0]!.reconflictAfterSettlement, true);
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// 10) D3: 有符号证据按符号分别合并基线行段（foo 1-5 + bar 6-10 不掩盖 foo 1-10）
// ============================================================================
test("R2-D3: 有符号证据按符号分别合并基线行段，foo 扩段不得被 bar 掩盖，无符号仍合并", async () => {
  const dir = makeRunDir("r2-d3");
  const svc = new ParallelSessionWatchService({
    stateFilePath: path.join(dir, "watch-state.json"),
    isolatedDataDir: dir,
    hostId: "r2-d3",
  });
  const auth = svc.configureAuthorization({
    enabled: true,
    hostId: "r2-d3",
    assistantAgentId: "ast-d3",
    coordinationChannelMode: "isolated_mock_only",
  });

  // B 基线含 foo 1-5、bar 6-10，以及无符号文件 src/nosym.ts 1-5 + 6-10
  const ing1 = svc.ingestObservations([
    makeObs({
      eventId: "d3-a1",
      hostId: "r2-d3",
      sessionId: "d3-sa",
      matterKey: "d3-ma",
      title: "路由负责方",
      ownModifiedHunks: [
        { path: "src/sym.ts", lineStart: 1, lineEnd: 10, symbol: "foo" },
        { path: "src/nosym.ts", lineStart: 1, lineEnd: 10 },
      ],
      sourceSeq: 1,
    }),
    makeObs({
      eventId: "d3-b1",
      hostId: "r2-d3",
      sessionId: "d3-sb",
      matterKey: "d3-mb",
      title: "协同方",
      ownModifiedHunks: [
        { path: "src/sym.ts", lineStart: 1, lineEnd: 5, symbol: "foo" },
        { path: "src/sym.ts", lineStart: 6, lineEnd: 10, symbol: "bar" },
        { path: "src/nosym.ts", lineStart: 1, lineEnd: 5 },
        { path: "src/nosym.ts", lineStart: 6, lineEnd: 10 },
      ],
      sourceSeq: 1,
    }),
  ]);
  const cf = ing1.state.briefing.needsDecisionConflicts[0]!;
  const sent = await svc.confirmCoordination({
    hostId: "r2-d3",
    assistantAgentId: "ast-d3",
    conflictId: cf.conflictId,
    scopeKey: cf.scopeKey,
    evidenceVersion: cf.evidenceVersion,
    expectedWatchGeneration: auth.auth.watchGeneration,
    requestId: "req-d3-1",
  });
  assert.equal(sent.status, "delivered");
  const key = sent.coordination!.coordinationKey;
  svc.confirmReceiverOnDisk("d3-sa", key);
  svc.confirmReceiverOnDisk("d3-sb", key);

  // 1. 无符号相邻行段合并为 1-10，且有符号保持不变 -> 零误报
  const ingNoSymMerge = svc.ingestObservations([
    makeObs({
      eventId: "d3-b2",
      hostId: "r2-d3",
      sessionId: "d3-sb",
      matterKey: "d3-mb",
      title: "协同方",
      ownModifiedHunks: [
        { path: "src/sym.ts", lineStart: 1, lineEnd: 5, symbol: "foo" },
        { path: "src/sym.ts", lineStart: 6, lineEnd: 10, symbol: "bar" },
        { path: "src/nosym.ts", lineStart: 1, lineEnd: 10 },
      ],
      sourceSeq: 2,
    }),
  ]);
  assert.equal(
    ingNoSymMerge.state.briefing.needsDecisionConflicts.length,
    0,
    "无符号相邻区间合并 1-5 + 6-10 -> 1-10 仍应放行",
  );

  // 2. foo 扩段至 1-10 -> 不得被 bar 6-10 掩盖，必须触发再冲突！
  const ingFooExpand = svc.ingestObservations([
    makeObs({
      eventId: "d3-b3",
      hostId: "r2-d3",
      sessionId: "d3-sb",
      matterKey: "d3-mb",
      title: "协同方",
      ownModifiedHunks: [
        { path: "src/sym.ts", lineStart: 1, lineEnd: 10, symbol: "foo" },
        { path: "src/nosym.ts", lineStart: 1, lineEnd: 10 },
      ],
      sourceSeq: 3,
    }),
  ]);
  assert.equal(
    ingFooExpand.state.briefing.needsDecisionConflicts.length,
    1,
    "foo 1-5 + bar 6-10 绝不能掩盖 foo 1-10 扩段，必须检出再冲突",
  );
  assert.equal(ingFooExpand.state.briefing.needsDecisionConflicts[0]!.reconflictAfterSettlement, true);
});
