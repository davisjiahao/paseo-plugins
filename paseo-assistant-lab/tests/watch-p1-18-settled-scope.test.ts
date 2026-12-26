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
import type { WatchPublicState } from "../shared/watch-types";

function resolveTestSandboxRoot(): string {
  const base = process.env.TMPDIR?.trim();
  if (!base || base === "/tmp" || base === "/private/tmp") {
    throw new Error(
      `拒绝在系统 /tmp 运行 watch-p1-18 测试，请设置隔离 TMPDIR（当前：${base ?? "unset"}）`,
    );
  }
  const root = path.join(path.resolve(base), "watch-p1-18-settled-scope");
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

function readReceiverRecords(dir: string, sessionId: string): Array<{
  coordinationKey: string;
  conflictId: string;
  scopeKey: string;
  evidenceVersion: number;
  confirmedByReceiver: boolean;
}> {
  const fp = receiverFilePath(dir, sessionId);
  if (!fs.existsSync(fp)) return [];
  const parsed = JSON.parse(fs.readFileSync(fp, "utf8")) as {
    records?: Array<{
      coordinationKey: string;
      conflictId: string;
      scopeKey: string;
      evidenceVersion: number;
      confirmedByReceiver: boolean;
    }>;
  };
  return parsed.records ?? [];
}

function createIsolatedRpcHost(hostId: string) {
  const dir = makeRunDir(hostId);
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
    },
  );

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

test("P1-18-E3: 入口 X 已分工后，范围外 src/e3.ts 同段双写必须独立单列且可独立确认落盘", async () => {
  const hostId = "p1-18-e3";
  const host = createIsolatedRpcHost(hostId);
  try {
    const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
      enabled: true,
      hostId,
      assistantAgentId: "ast-e3",
      coordinationChannelMode: "isolated_mock_only",
    });
    const t1 = new Date().toISOString();
    const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        {
          eventId: "e3-a1",
          ingestOrigin: "isolated_fixture",
          hostId,
          sessionId: "e3-sa",
          matterKey: "e3-ma",
          repoRoot: "/synth/e3",
          title: "甲任务",
          plannedEntrypoints: ["e3.entry"],
          sourceSeq: 1,
          observedAt: t1,
        },
        {
          eventId: "e3-b1",
          ingestOrigin: "isolated_fixture",
          hostId,
          sessionId: "e3-sb",
          matterKey: "e3-mb",
          repoRoot: "/synth/e3",
          title: "乙任务",
          plannedEntrypoints: ["e3.entry"],
          sourceSeq: 1,
          observedAt: t1,
        },
      ],
    });
    assert.equal(ing1.state.briefing.needsDecisionConflicts.length, 1);
    const cfX = ing1.state.briefing.needsDecisionConflicts[0]!;
    assert.equal(cfX.scopeKey, "plan:/synth/e3:e3.entry");

    const settledX = await settleConflictViaRpc(host, {
      hostId,
      assistantAgentId: "ast-e3",
      conflictId: cfX.conflictId,
      scopeKey: cfX.scopeKey,
      evidenceVersion: cfX.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-e3-x",
      sides: ["e3-sa", "e3-sb"],
    });
    assert.equal(settledX.state.briefing.needsDecisionConflicts.length, 0);
    assert.equal(settledX.state.briefing.settledConflicts.length, 1);

    // 双方在范围外 src/e3.ts 产生同段双写
    const t2 = new Date(Date.now() + 2000).toISOString();
    const ing2 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        {
          eventId: "e3-a2",
          ingestOrigin: "isolated_fixture",
          hostId,
          sessionId: "e3-sa",
          matterKey: "e3-ma",
          repoRoot: "/synth/e3",
          title: "甲任务",
          plannedEntrypoints: ["e3.entry"],
          ownModifiedHunks: [{ path: "src/e3.ts", lineStart: 1, lineEnd: 30 }],
          sourceSeq: 2,
          observedAt: t2,
        },
        {
          eventId: "e3-b2",
          ingestOrigin: "isolated_fixture",
          hostId,
          sessionId: "e3-sb",
          matterKey: "e3-mb",
          repoRoot: "/synth/e3",
          title: "乙任务",
          plannedEntrypoints: ["e3.entry"],
          ownModifiedHunks: [{ path: "src/e3.ts", lineStart: 10, lineEnd: 35 }],
          sourceSeq: 2,
          observedAt: t2,
        },
      ],
    });

    assert.equal(
      ing2.state.briefing.needsDecisionConflicts.length,
      1,
      "范围外 src/e3.ts 同段双写必须独立出现在 needsDecisionConflicts",
    );
    const cfY = ing2.state.briefing.needsDecisionConflicts[0]!;
    assert.equal(cfY.riskLevel, "substantive_conflict");
    assert.equal(cfY.coordinationPhase, "suggested");
    assert.equal(cfY.scopeKey, "code:/synth/e3:src/e3.ts");
    assert.notEqual(cfY.conflictId, cfX.conflictId, "范围外冲突 Y 须拥有独立 conflictId");
    assert.equal(cfY.reconflictAfterSettlement, false);
    assert.equal(ing2.state.briefing.settledConflicts.length, 1, "旧分工 X 仍保持已分工");
    assert.equal(ing2.state.briefing.settledConflicts[0]!.conflictId, cfX.conflictId);

    // 旧分工 X 的协调键不能消除、结算或推进 Y
    await host.call(watchMarkOverlapStoppedRpc, { coordinationKey: settledX.coordinationKey });
    const afterOldKey = await host.call<WatchPublicState>(watchMarkVerifiedRpc, {
      coordinationKey: settledX.coordinationKey,
    });
    assert.equal(afterOldKey.briefing.needsDecisionConflicts.length, 1);
    assert.equal(afterOldKey.briefing.needsDecisionConflicts[0]!.conflictId, cfY.conflictId);
    assert.equal(afterOldKey.briefing.needsDecisionConflicts[0]!.coordinationPhase, "suggested");

    // 对 Y 可独立完成确认、双方接收端落盘读回，且不覆盖 X 的已分工记录
    const settledY = await settleConflictViaRpc(host, {
      hostId,
      assistantAgentId: "ast-e3",
      conflictId: cfY.conflictId,
      scopeKey: cfY.scopeKey,
      evidenceVersion: cfY.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-e3-y",
      sides: ["e3-sa", "e3-sb"],
    });
    assert.equal(settledY.state.briefing.needsDecisionConflicts.length, 0);
    assert.equal(settledY.state.briefing.settledConflicts.length, 2);

    const diskA = readReceiverRecords(host.dir, "e3-sa");
    const diskB = readReceiverRecords(host.dir, "e3-sb");
    assert.equal(diskA.length, 2);
    assert.equal(diskB.length, 2);
    assert.ok(
      diskA.some((r) => r.coordinationKey === settledY.coordinationKey && r.scopeKey === "code:/synth/e3:src/e3.ts" && r.confirmedByReceiver),
    );
    assert.ok(
      diskB.some((r) => r.coordinationKey === settledY.coordinationKey && r.scopeKey === "code:/synth/e3:src/e3.ts" && r.confirmedByReceiver),
    );
  } finally {
    await host.cleanup();
  }
});

test("P1-18-OUT-OF-SCOPE-VARIANTS: X 已分工后，范围外未跟踪碰撞、异文件同接口、新文件不同行、高危重复发布均独立单列", async () => {
  const variants: Array<{
    name: string;
    obsA: Record<string, unknown>;
    obsB: Record<string, unknown>;
    expectedRisk: string;
    expectedScopeContains: string;
  }> = [
    {
      name: "untracked",
      obsA: { untrackedFiles: ["docs/new-out.md"] },
      obsB: { untrackedFiles: ["docs/new-out.md"] },
      expectedRisk: "substantive_conflict",
      expectedScopeContains: "docs/new-out.md",
    },
    {
      name: "interface",
      obsA: {
        ownModifiedHunks: [{ path: "server/api-a.ts", lineStart: 1, lineEnd: 10 }],
        touchedInterfaces: ["rpc:out-of-scope.contract"],
      },
      obsB: {
        ownModifiedHunks: [{ path: "client/api-b.ts", lineStart: 1, lineEnd: 10 }],
        touchedInterfaces: ["rpc:out-of-scope.contract"],
      },
      expectedRisk: "substantive_conflict",
      expectedScopeContains: "rpc:out-of-scope.contract",
    },
    {
      name: "entrypoint",
      obsA: { touchedEntrypoints: ["nav.out-of-scope.entry"] },
      obsB: { touchedEntrypoints: ["nav.out-of-scope.entry"] },
      expectedRisk: "substantive_conflict",
      expectedScopeContains: "nav.out-of-scope.entry",
    },
    {
      name: "disjoint-lines",
      obsA: { ownModifiedHunks: [{ path: "src/disjoint.ts", lineStart: 1, lineEnd: 15 }] },
      obsB: { ownModifiedHunks: [{ path: "src/disjoint.ts", lineStart: 120, lineEnd: 140 }] },
      expectedRisk: "potential_overlap",
      expectedScopeContains: "src/disjoint.ts",
    },
    {
      name: "duplicate-action",
      obsA: {
        plannedActions: [
          { kind: "publish", target: "plugin:yuguang-watch@1.0.0", summary: "甲准备发布" },
        ],
      },
      obsB: {
        plannedActions: [
          { kind: "publish", target: "plugin:yuguang-watch@1.0.0", summary: "乙重复发布" },
        ],
      },
      expectedRisk: "high_risk_duplicate",
      expectedScopeContains: "action:publish:plugin:yuguang-watch@1.0.0",
    },
  ];

  for (const v of variants) {
    const hostId = `p1-18-var-${v.name}`;
    const host = createIsolatedRpcHost(hostId);
    try {
      const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
        enabled: true,
        hostId,
        assistantAgentId: `ast-${v.name}`,
        coordinationChannelMode: "isolated_mock_only",
      });
      const t1 = new Date().toISOString();
      const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          {
            eventId: `${v.name}-a1`,
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: `${v.name}-sa`,
            matterKey: `${v.name}-ma`,
            repoRoot: `/synth/${v.name}`,
            title: "甲",
            plannedEntrypoints: [`${v.name}.entry`],
            sourceSeq: 1,
            observedAt: t1,
          },
          {
            eventId: `${v.name}-b1`,
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: `${v.name}-sb`,
            matterKey: `${v.name}-mb`,
            repoRoot: `/synth/${v.name}`,
            title: "乙",
            plannedEntrypoints: [`${v.name}.entry`],
            sourceSeq: 1,
            observedAt: t1,
          },
        ],
      });
      const cfX = ing1.state.briefing.needsDecisionConflicts[0]!;
      await settleConflictViaRpc(host, {
        hostId,
        assistantAgentId: `ast-${v.name}`,
        conflictId: cfX.conflictId,
        scopeKey: cfX.scopeKey,
        evidenceVersion: cfX.evidenceVersion,
        watchGeneration: auth.auth.watchGeneration,
        requestId: `req-${v.name}-x`,
        sides: [`${v.name}-sa`, `${v.name}-sb`],
      });

      const t2 = new Date(Date.now() + 2000).toISOString();
      const ing2 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          {
            eventId: `${v.name}-a2`,
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: `${v.name}-sa`,
            matterKey: `${v.name}-ma`,
            repoRoot: `/synth/${v.name}`,
            title: "甲",
            plannedEntrypoints: [`${v.name}.entry`],
            sourceSeq: 2,
            observedAt: t2,
            ...v.obsA,
          },
          {
            eventId: `${v.name}-b2`,
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: `${v.name}-sb`,
            matterKey: `${v.name}-mb`,
            repoRoot: `/synth/${v.name}`,
            title: "乙",
            plannedEntrypoints: [`${v.name}.entry`],
            sourceSeq: 2,
            observedAt: t2,
            ...v.obsB,
          },
        ],
      });

      assert.equal(
        ing2.state.briefing.needsDecisionConflicts.length,
        1,
        `变体 ${v.name} 必须独立出现在待决策列表`,
      );
      const cfY = ing2.state.briefing.needsDecisionConflicts[0]!;
      assert.equal(cfY.riskLevel, v.expectedRisk, `变体 ${v.name} 风险等级错误`);
      assert.equal(cfY.coordinationPhase, "suggested");
      assert.ok(cfY.scopeKey.includes(v.expectedScopeContains));
      assert.notEqual(cfY.conflictId, cfX.conflictId);
      assert.equal(ing2.state.briefing.settledConflicts.length, 1);
      assert.equal(ing2.state.briefing.settledConflicts[0]!.conflictId, cfX.conflictId);
    } finally {
      await host.cleanup();
    }
  }
});

test("P1-18-EXISTING-DIFF-NO-FALSE-ALARM: 确认前已存在的旧差异在无新增修改时不得误报再冲突", async () => {
  // 1) 文件行段旧差异
  {
    const hostId = "p1-18-old-hunk";
    const host = createIsolatedRpcHost(hostId);
    try {
      const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
        enabled: true,
        hostId,
        assistantAgentId: "ast-old-hunk",
        coordinationChannelMode: "isolated_mock_only",
      });
      const t1 = new Date().toISOString();
      const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          {
            eventId: "oh-a1",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: "oh-sa",
            matterKey: "oh-ma",
            repoRoot: "/synth/old-hunk",
            title: "路由负责方",
            ownModifiedHunks: [{ path: "src/shared.ts", lineStart: 1, lineEnd: 25 }],
            sourceSeq: 1,
            observedAt: t1,
          },
          {
            eventId: "oh-b1",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: "oh-sb",
            matterKey: "oh-mb",
            repoRoot: "/synth/old-hunk",
            title: "非负责方",
            ownModifiedHunks: [{ path: "src/shared.ts", lineStart: 15, lineEnd: 35 }],
            sourceSeq: 1,
            observedAt: t1,
          },
        ],
      });
      const cfX = ing1.state.briefing.needsDecisionConflicts[0]!;
      assert.equal(cfX.scopeKey, "code:/synth/old-hunk:src/shared.ts");
      const nonOwnerId = cfX.suggestion.otherSessionId;
      const nonOwnerMatter = nonOwnerId === "oh-sb" ? "oh-mb" : "oh-ma";

      await settleConflictViaRpc(host, {
        hostId,
        assistantAgentId: "ast-old-hunk",
        conflictId: cfX.conflictId,
        scopeKey: cfX.scopeKey,
        evidenceVersion: cfX.evidenceVersion,
        watchGeneration: auth.auth.watchGeneration,
        requestId: "req-oh-1",
        sides: ["oh-sa", "oh-sb"],
      });

      // 确认后非负责方仅刷新普通进展并修改完全无关模块文件，仍携带确认前旧行段（15..35）
      const t2 = new Date(Date.now() + 3000).toISOString();
      const ing2 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          {
            eventId: "oh-b2-heartbeat",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: nonOwnerId,
            matterKey: nonOwnerMatter,
            repoRoot: "/synth/old-hunk",
            title: "非负责方",
            completedSummary: "完成无关模块单测",
            nextStep: "继续收尾无关模块",
            ownModifiedHunks: [
              { path: "src/shared.ts", lineStart: 15, lineEnd: 35 },
              { path: "src/unrelated-module.ts", lineStart: 1, lineEnd: 40 },
            ],
            sourceSeq: 2,
            observedAt: t2,
          },
        ],
      });

      assert.equal(
        ing2.state.briefing.needsDecisionConflicts.length,
        0,
        "确认前旧行段差异在无新增修改时绝不得误报再冲突",
      );
      assert.equal(ing2.state.briefing.settledConflicts.length, 1);
      assert.equal(ing2.state.briefing.settledConflicts[0]!.reconflictAfterSettlement, false);
    } finally {
      await host.cleanup();
    }
  }

  // 2) 既有入口触及记录旧差异
  {
    const hostId = "p1-18-old-ep";
    const host = createIsolatedRpcHost(hostId);
    try {
      const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
        enabled: true,
        hostId,
        assistantAgentId: "ast-old-ep",
        coordinationChannelMode: "isolated_mock_only",
      });
      const t1 = new Date().toISOString();
      const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          {
            eventId: "oep-a1",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: "oep-sa",
            matterKey: "oep-ma",
            repoRoot: "/synth/old-ep",
            title: "入口负责方",
            touchedEntrypoints: ["nav.entry"],
            sourceSeq: 1,
            observedAt: t1,
          },
          {
            eventId: "oep-b1",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: "oep-sb",
            matterKey: "oep-mb",
            repoRoot: "/synth/old-ep",
            title: "协同方",
            touchedEntrypoints: ["nav.entry"],
            sourceSeq: 1,
            observedAt: t1,
          },
        ],
      });
      const cfX = ing1.state.briefing.needsDecisionConflicts[0]!;
      const nonOwnerId = cfX.suggestion.otherSessionId;
      const nonOwnerMatter = nonOwnerId === "oep-sb" ? "oep-mb" : "oep-ma";

      await settleConflictViaRpc(host, {
        hostId,
        assistantAgentId: "ast-old-ep",
        conflictId: cfX.conflictId,
        scopeKey: cfX.scopeKey,
        evidenceVersion: cfX.evidenceVersion,
        watchGeneration: auth.auth.watchGeneration,
        requestId: "req-oep-1",
        sides: ["oep-sa", "oep-sb"],
      });

      const t2 = new Date(Date.now() + 3000).toISOString();
      const ing2 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          {
            eventId: "oep-b2-heartbeat",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: nonOwnerId,
            matterKey: nonOwnerMatter,
            repoRoot: "/synth/old-ep",
            title: "协同方",
            nextStep: "普通进展刷新",
            touchedEntrypoints: ["nav.entry"],
            sourceSeq: 2,
            observedAt: t2,
          },
        ],
      });

      assert.equal(ing2.state.briefing.needsDecisionConflicts.length, 0);
      assert.equal(ing2.state.briefing.settledConflicts.length, 1);
      assert.equal(ing2.state.briefing.settledConflicts[0]!.reconflictAfterSettlement, false);
    } finally {
      await host.cleanup();
    }
  }
});

test("P1-18-TRUE-RECONFLICT: 确认后非负责方对保留范围产生实质新增修改必须重开再冲突并阻断旧协调键", async () => {
  // 1) 在已有旧行段基础上扩展行段 -> 真再冲突
  {
    const hostId = "p1-18-true-expand";
    const host = createIsolatedRpcHost(hostId);
    try {
      const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
        enabled: true,
        hostId,
        assistantAgentId: "ast-reconf",
        coordinationChannelMode: "isolated_mock_only",
      });
      const t1 = new Date().toISOString();
      const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          {
            eventId: "tr-a1",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: "tr-sa",
            matterKey: "tr-ma",
            repoRoot: "/synth/reconf",
            title: "路由负责方",
            ownModifiedHunks: [{ path: "src/protected.ts", lineStart: 1, lineEnd: 20 }],
            sourceSeq: 1,
            observedAt: t1,
          },
          {
            eventId: "tr-b1",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: "tr-sb",
            matterKey: "tr-mb",
            repoRoot: "/synth/reconf",
            title: "非负责方",
            ownModifiedHunks: [{ path: "src/protected.ts", lineStart: 15, lineEnd: 25 }],
            sourceSeq: 1,
            observedAt: t1,
          },
        ],
      });
      const cfX = ing1.state.briefing.needsDecisionConflicts[0]!;
      const nonOwnerId = cfX.suggestion.otherSessionId;
      const nonOwnerMatter = nonOwnerId === "tr-sb" ? "tr-mb" : "tr-ma";

      const settled = await settleConflictViaRpc(host, {
        hostId,
        assistantAgentId: "ast-reconf",
        conflictId: cfX.conflictId,
        scopeKey: cfX.scopeKey,
        evidenceVersion: cfX.evidenceVersion,
        watchGeneration: auth.auth.watchGeneration,
        requestId: "req-tr-1",
        sides: ["tr-sa", "tr-sb"],
      });

      // 确认后非负责方扩展了受保留文件行段（15..25 -> 15..45）
      const t2 = new Date(Date.now() + 2000).toISOString();
      const ing2 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          {
            eventId: "tr-b2-expand",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: nonOwnerId,
            matterKey: nonOwnerMatter,
            repoRoot: "/synth/reconf",
            title: "非负责方",
            ownModifiedHunks: [{ path: "src/protected.ts", lineStart: 15, lineEnd: 45 }],
            sourceSeq: 2,
            observedAt: t2,
          },
        ],
      });

      assert.equal(ing2.state.briefing.needsDecisionConflicts.length, 1);
      const reconf = ing2.state.briefing.needsDecisionConflicts[0]!;
      assert.equal(reconf.conflictId, cfX.conflictId);
      assert.equal(reconf.reconflictAfterSettlement, true);
      assert.equal(reconf.riskLevel, "substantive_conflict");
      assert.ok(reconf.evidenceVersion > cfX.evidenceVersion);
      const oldCoord = ing2.state.coordinations.find(
        (c) => c.coordinationKey === settled.coordinationKey,
      );
      assert.equal(oldCoord?.phase, "reconflicted");

      // 旧协调键推进 overlap_stopped / verified 必须被拒且零改盘
      const stateShaBefore = sha256OrNull(host.stateFilePath);
      const aShaBefore = sha256OrNull(receiverFilePath(host.dir, "tr-sa"));
      const bShaBefore = sha256OrNull(receiverFilePath(host.dir, "tr-sb"));
      await host.call(watchMarkOverlapStoppedRpc, { coordinationKey: settled.coordinationKey });
      await host.call(watchMarkVerifiedRpc, { coordinationKey: settled.coordinationKey });
      assert.equal(sha256OrNull(host.stateFilePath), stateShaBefore, "旧键推进必须零改状态盘");
      assert.equal(sha256OrNull(receiverFilePath(host.dir, "tr-sa")), aShaBefore);
      assert.equal(sha256OrNull(receiverFilePath(host.dir, "tr-sb")), bShaBefore);
      const finalState = await host.call<WatchPublicState>(watchGetStateRpc, {});
      assert.equal(
        finalState.coordinations.find((c) => c.coordinationKey === settled.coordinationKey)?.phase,
        "reconflicted",
      );
    } finally {
      await host.cleanup();
    }
  }

  // 2) 确认计划入口/接口/文件后，非负责方首次新增触及保留接口 -> 真再冲突
  {
    const hostId = "p1-18-true-iface";
    const host = createIsolatedRpcHost(hostId);
    try {
      const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
        enabled: true,
        hostId,
        assistantAgentId: "ast-reconf-iface",
        coordinationChannelMode: "isolated_mock_only",
      });
      const t1 = new Date().toISOString();
      const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          {
            eventId: "tri-a1",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: "tri-sa",
            matterKey: "tri-ma",
            repoRoot: "/synth/reconf-i",
            title: "路由负责方",
            plannedInterfaces: ["rpc:shared.protected"],
            sourceSeq: 1,
            observedAt: t1,
          },
          {
            eventId: "tri-b1",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: "tri-sb",
            matterKey: "tri-mb",
            repoRoot: "/synth/reconf-i",
            title: "非负责方",
            plannedInterfaces: ["rpc:shared.protected"],
            sourceSeq: 1,
            observedAt: t1,
          },
        ],
      });
      const cfX = ing1.state.briefing.needsDecisionConflicts[0]!;
      const nonOwnerId = cfX.suggestion.otherSessionId;
      const nonOwnerMatter = nonOwnerId === "tri-sb" ? "tri-mb" : "tri-ma";

      const settled = await settleConflictViaRpc(host, {
        hostId,
        assistantAgentId: "ast-reconf-iface",
        conflictId: cfX.conflictId,
        scopeKey: cfX.scopeKey,
        evidenceVersion: cfX.evidenceVersion,
        watchGeneration: auth.auth.watchGeneration,
        requestId: "req-tri-1",
        sides: ["tri-sa", "tri-sb"],
      });

      const t2 = new Date(Date.now() + 2000).toISOString();
      const ing2 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          {
            eventId: "tri-b2-touch",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: nonOwnerId,
            matterKey: nonOwnerMatter,
            repoRoot: "/synth/reconf-i",
            title: "非负责方",
            plannedInterfaces: ["rpc:shared.protected"],
            touchedInterfaces: ["rpc:shared.protected"],
            sourceSeq: 2,
            observedAt: t2,
          },
        ],
      });

      assert.equal(ing2.state.briefing.needsDecisionConflicts.length, 1);
      const reconf = ing2.state.briefing.needsDecisionConflicts[0]!;
      assert.equal(reconf.reconflictAfterSettlement, true);
      assert.equal(reconf.riskLevel, "substantive_conflict");
      assert.ok(reconf.evidenceVersion > cfX.evidenceVersion);
      assert.equal(
        ing2.state.coordinations.find((c) => c.coordinationKey === settled.coordinationKey)?.phase,
        "reconflicted",
      );
    } finally {
      await host.cleanup();
    }
  }

  // 3) 确认计划文件与入口后，非负责方新增未跟踪碰撞或新增触及保留入口 -> 真再冲突且旧键零改盘
  {
    const hostId = "p1-18-true-untracked-ep";
    const host = createIsolatedRpcHost(hostId);
    try {
      const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
        enabled: true,
        hostId,
        assistantAgentId: "ast-reconf-ue",
        coordinationChannelMode: "isolated_mock_only",
      });
      const t1 = new Date().toISOString();
      const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          {
            eventId: "true-a1",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: "true-sa",
            matterKey: "true-ma",
            repoRoot: "/synth/reconf-ue",
            title: "路由负责方",
            plannedFiles: ["src/reserved-new.ts"],
            sourceSeq: 1,
            observedAt: t1,
          },
          {
            eventId: "true-b1",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: "true-sb",
            matterKey: "true-mb",
            repoRoot: "/synth/reconf-ue",
            title: "非负责方",
            plannedFiles: ["src/reserved-new.ts"],
            sourceSeq: 1,
            observedAt: t1,
          },
        ],
      });
      const cfX = ing1.state.briefing.needsDecisionConflicts[0]!;
      const nonOwnerId = cfX.suggestion.otherSessionId;
      const nonOwnerMatter = nonOwnerId === "true-sb" ? "true-mb" : "true-ma";

      const settled = await settleConflictViaRpc(host, {
        hostId,
        assistantAgentId: "ast-reconf-ue",
        conflictId: cfX.conflictId,
        scopeKey: cfX.scopeKey,
        evidenceVersion: cfX.evidenceVersion,
        watchGeneration: auth.auth.watchGeneration,
        requestId: "req-true-1",
        sides: ["true-sa", "true-sb"],
      });

      const t2 = new Date(Date.now() + 2000).toISOString();
      const ing2 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          {
            eventId: "true-b2-untracked",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: nonOwnerId,
            matterKey: nonOwnerMatter,
            repoRoot: "/synth/reconf-ue",
            title: "非负责方",
            plannedFiles: ["src/reserved-new.ts"],
            untrackedFiles: ["src/reserved-new.ts"],
            sourceSeq: 2,
            observedAt: t2,
          },
        ],
      });

      assert.equal(ing2.state.briefing.needsDecisionConflicts.length, 1);
      const reconf = ing2.state.briefing.needsDecisionConflicts[0]!;
      assert.equal(reconf.reconflictAfterSettlement, true);
      assert.equal(reconf.riskLevel, "substantive_conflict");
      assert.ok(reconf.evidenceVersion > cfX.evidenceVersion);

      const shaBefore = sha256OrNull(host.stateFilePath);
      await host.call(watchMarkOverlapStoppedRpc, { coordinationKey: settled.coordinationKey });
      await host.call(watchMarkVerifiedRpc, { coordinationKey: settled.coordinationKey });
      assert.equal(sha256OrNull(host.stateFilePath), shaBefore);
    } finally {
      await host.cleanup();
    }
  }
});

test("P1-18-SCOPE-PRECISION: 确认分工 X 时不把无关计划文件 Z 误写入保留范围，后续 Z 冲突可正常独立报警", async () => {
  const hostId = "p1-18-precision";
  const host = createIsolatedRpcHost(hostId);
  try {
    const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
      enabled: true,
      hostId,
      assistantAgentId: "ast-prec",
      coordinationChannelMode: "isolated_mock_only",
    });
    const t1 = new Date().toISOString();
    const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        {
          eventId: "pr-a1",
          ingestOrigin: "isolated_fixture",
          hostId,
          sessionId: "pr-sa",
          matterKey: "pr-ma",
          repoRoot: "/synth/prec",
          title: "路由负责方",
          plannedEntrypoints: ["entry.X"],
          plannedFiles: ["src/z-unrelated.ts"],
          ownModifiedHunks: [{ path: "src/a-only.ts", lineStart: 1, lineEnd: 20 }],
          sourceSeq: 1,
          observedAt: t1,
        },
        {
          eventId: "pr-b1",
          ingestOrigin: "isolated_fixture",
          hostId,
          sessionId: "pr-sb",
          matterKey: "pr-mb",
          repoRoot: "/synth/prec",
          title: "协同方",
          plannedEntrypoints: ["entry.X"],
          plannedFiles: ["src/b-only.ts"],
          sourceSeq: 1,
          observedAt: t1,
        },
      ],
    });
    const cfX = ing1.state.briefing.needsDecisionConflicts[0]!;
    assert.equal(cfX.scopeKey, "plan:/synth/prec:entry.X");

    await settleConflictViaRpc(host, {
      hostId,
      assistantAgentId: "ast-prec",
      conflictId: cfX.conflictId,
      scopeKey: cfX.scopeKey,
      evidenceVersion: cfX.evidenceVersion,
      watchGeneration: auth.auth.watchGeneration,
      requestId: "req-pr-x",
      sides: ["pr-sa", "pr-sb"],
    });

    // 核查持久化 watch-state.json：无关文件绝不得混入 X 的 reservedFiles
    const persisted = JSON.parse(fs.readFileSync(host.stateFilePath, "utf8")) as {
      settledScopes: Record<string, { reservedFiles: string[]; reservedEntrypoints: string[] }>;
    };
    const settledRecord = persisted.settledScopes[cfX.conflictId];
    assert.ok(settledRecord);
    assert.deepEqual(settledRecord.reservedEntrypoints, ["entry.X"]);
    assert.deepEqual(settledRecord.reservedFiles, []);

    // 随后双方在 Z（src/z-unrelated.ts）产生冲突 -> 独立报警，且 X 保持已分工不误判为 X 再冲突
    const t2 = new Date(Date.now() + 2000).toISOString();
    const ing2 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
      observations: [
        {
          eventId: "pr-a2",
          ingestOrigin: "isolated_fixture",
          hostId,
          sessionId: "pr-sa",
          matterKey: "pr-ma",
          repoRoot: "/synth/prec",
          title: "路由负责方",
          plannedEntrypoints: ["entry.X"],
          plannedFiles: ["src/z-unrelated.ts"],
          ownModifiedHunks: [
            { path: "src/a-only.ts", lineStart: 1, lineEnd: 20 },
            { path: "src/z-unrelated.ts", lineStart: 5, lineEnd: 25 },
          ],
          sourceSeq: 2,
          observedAt: t2,
        },
        {
          eventId: "pr-b2",
          ingestOrigin: "isolated_fixture",
          hostId,
          sessionId: "pr-sb",
          matterKey: "pr-mb",
          repoRoot: "/synth/prec",
          title: "协同方",
          plannedEntrypoints: ["entry.X"],
          plannedFiles: ["src/b-only.ts", "src/z-unrelated.ts"],
          ownModifiedHunks: [{ path: "src/z-unrelated.ts", lineStart: 10, lineEnd: 30 }],
          sourceSeq: 2,
          observedAt: t2,
        },
      ],
    });

    assert.equal(ing2.state.briefing.needsDecisionConflicts.length, 1);
    const cfZ = ing2.state.briefing.needsDecisionConflicts[0]!;
    assert.equal(cfZ.scopeKey, "code:/synth/prec:src/z-unrelated.ts");
    assert.equal(cfZ.riskLevel, "substantive_conflict");
    assert.equal(cfZ.reconflictAfterSettlement, false);
    assert.notEqual(cfZ.conflictId, cfX.conflictId);
    assert.equal(ing2.state.briefing.settledConflicts.length, 1);
    assert.equal(ing2.state.briefing.settledConflicts[0]!.conflictId, cfX.conflictId);
  } finally {
    await host.cleanup();
  }
});

test("P1-18-RESTART-PERSIST: 重启服务从磁盘恢复 watch-state.json 后，旧差异不误报、范围外单列、实质新增仍触发再冲突", async () => {
  const dir = makeRunDir("p1-18-restart");
  const stateFilePath = path.join(dir, "watch-state.json");
  const hostId = "host-restart-p118";
  const fixedNow = () => new Date("2026-12-25T15:00:00.000Z");

  const svc1 = new ParallelSessionWatchService({
    stateFilePath,
    isolatedDataDir: dir,
    hostId,
    now: fixedNow,
  });
  const auth = svc1.configureAuthorization({
    enabled: true,
    hostId,
    assistantAgentId: "ast-restart",
    coordinationChannelMode: "isolated_mock_only",
  });
  svc1.ingestObservations([
    {
      eventId: "rs-a1",
      ingestOrigin: "isolated_fixture",
      hostId,
      sessionId: "rs-sa",
      matterKey: "rs-ma",
      repoRoot: "/synth/restart",
      title: "路由负责方",
      ownModifiedHunks: [{ path: "src/persist-x.ts", lineStart: 1, lineEnd: 20 }],
      sourceSeq: 1,
      observedAt: "2026-12-25T14:55:00.000Z",
    },
    {
      eventId: "rs-b1",
      ingestOrigin: "isolated_fixture",
      hostId,
      sessionId: "rs-sb",
      matterKey: "rs-mb",
      repoRoot: "/synth/restart",
      title: "协同方",
      ownModifiedHunks: [{ path: "src/persist-x.ts", lineStart: 10, lineEnd: 22 }],
      sourceSeq: 1,
      observedAt: "2026-12-25T14:55:05.000Z",
    },
  ]);

  const cfX = svc1.getPublicState().briefing.needsDecisionConflicts[0]!;
  const nonOwnerId = cfX.suggestion.otherSessionId;
  const nonOwnerMatter = nonOwnerId === "rs-sb" ? "rs-mb" : "rs-ma";
  const ownerId = cfX.suggestion.ownerSessionId;
  const ownerMatter = ownerId === "rs-sa" ? "rs-ma" : "rs-mb";

  const conf = await svc1.confirmCoordination({
    hostId,
    assistantAgentId: "ast-restart",
    conflictId: cfX.conflictId,
    scopeKey: cfX.scopeKey,
    evidenceVersion: cfX.evidenceVersion,
    expectedWatchGeneration: auth.auth.watchGeneration,
    requestId: "req-rs-x",
  });
  assert.equal(conf.status, "delivered");
  const keyX = conf.coordination!.coordinationKey;
  svc1.confirmReceiverOnDisk("rs-sa", keyX);
  svc1.confirmReceiverOnDisk("rs-sb", keyX);

  // 重启：全新实例从 watch-state.json 恢复
  const svc2 = new ParallelSessionWatchService({
    stateFilePath,
    isolatedDataDir: dir,
    hostId,
    now: () => new Date("2026-12-25T15:02:00.000Z"),
  });

  // 1) 重启后仅刷新普通进展（保留确认前旧行段 10..22）-> 不误报再冲突
  const afterHb = svc2.ingestObservations([
    {
      eventId: "rs-b2-hb",
      ingestOrigin: "isolated_fixture",
      hostId,
      sessionId: nonOwnerId,
      matterKey: nonOwnerMatter,
      repoRoot: "/synth/restart",
      title: "协同方",
      nextStep: "重启后正常刷新",
      ownModifiedHunks: [{ path: "src/persist-x.ts", lineStart: 10, lineEnd: 22 }],
      sourceSeq: 2,
      observedAt: "2026-12-25T15:01:00.000Z",
    },
  ]);
  assert.equal(afterHb.state.briefing.needsDecisionConflicts.length, 0);
  assert.equal(afterHb.state.briefing.settledConflicts.length, 1);

  // 2) 重启后范围外 src/persist-y.ts 同段双写 -> 独立单列待决策
  const afterY = svc2.ingestObservations([
    {
      eventId: "rs-a3-y",
      ingestOrigin: "isolated_fixture",
      hostId,
      sessionId: ownerId,
      matterKey: ownerMatter,
      repoRoot: "/synth/restart",
      title: "路由负责方",
      ownModifiedHunks: [
        { path: "src/persist-x.ts", lineStart: 1, lineEnd: 20 },
        { path: "src/persist-y.ts", lineStart: 50, lineEnd: 70 },
      ],
      sourceSeq: 3,
      observedAt: "2026-12-25T15:01:20.000Z",
    },
    {
      eventId: "rs-b3-y",
      ingestOrigin: "isolated_fixture",
      hostId,
      sessionId: nonOwnerId,
      matterKey: nonOwnerMatter,
      repoRoot: "/synth/restart",
      title: "协同方",
      ownModifiedHunks: [
        { path: "src/persist-x.ts", lineStart: 10, lineEnd: 22 },
        { path: "src/persist-y.ts", lineStart: 60, lineEnd: 80 },
      ],
      sourceSeq: 3,
      observedAt: "2026-12-25T15:01:25.000Z",
    },
  ]);
  assert.equal(afterY.state.briefing.needsDecisionConflicts.length, 1);
  assert.equal(afterY.state.briefing.needsDecisionConflicts[0]!.scopeKey, "code:/synth/restart:src/persist-y.ts");
  assert.equal(afterY.state.briefing.settledConflicts.length, 1);

  // 3) 重启后非负责方扩展保留文件 src/persist-x.ts 行段（10..22 -> 10..40）-> 触发真再冲突且旧键被拒
  const afterReconf = svc2.ingestObservations([
    {
      eventId: "rs-b4-reconf",
      ingestOrigin: "isolated_fixture",
      hostId,
      sessionId: nonOwnerId,
      matterKey: nonOwnerMatter,
      repoRoot: "/synth/restart",
      title: "协同方",
      ownModifiedHunks: [
        { path: "src/persist-x.ts", lineStart: 10, lineEnd: 40 },
        { path: "src/persist-y.ts", lineStart: 60, lineEnd: 80 },
      ],
      sourceSeq: 4,
      observedAt: "2026-12-25T15:01:50.000Z",
    },
  ]);
  const reconfX = afterReconf.state.briefing.needsDecisionConflicts.find(
    (c) => c.conflictId === cfX.conflictId,
  );
  assert.ok(reconfX, "重启后对保留范围的实质新增修改必须重开再冲突");
  assert.equal(reconfX!.reconflictAfterSettlement, true);
  assert.ok(reconfX!.evidenceVersion > cfX.evidenceVersion);
  assert.equal(afterReconf.state.briefing.needsDecisionConflicts.length, 2, "X 再冲突与范围外 Y 均独立存在");

  const shaBefore = sha256OrNull(stateFilePath);
  svc2.recordOverlapStopped(keyX);
  svc2.recordCoordinationVerified(keyX);
  assert.equal(sha256OrNull(stateFilePath), shaBefore, "重启后再冲突的旧协调键推进必须零改盘");
});

test("P1-18-COMPAT-E2-AND-UNSETTLED: 未结算范围升级兼容 E2（blocked_scope_mismatch）与 P1-01 撤权阻断", async () => {
  // 1) 未结算（单边失败）时范围升级 -> blocked_scope_mismatch + 零写入
  {
    const hostId = "p1-18-compat-e2";
    const host = createIsolatedRpcHost(hostId);
    try {
      const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
        enabled: true,
        hostId,
        assistantAgentId: "ast-ce2",
        coordinationChannelMode: "isolated_mock_only",
      });
      const t1 = new Date().toISOString();
      const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          {
            eventId: "ce2-a1",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: "ce2-sa",
            matterKey: "ce2-ma",
            repoRoot: "/synth/ce2",
            title: "甲",
            plannedEntrypoints: ["ce2.entry"],
            sourceSeq: 1,
            observedAt: t1,
          },
          {
            eventId: "ce2-b1",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: "ce2-sb",
            matterKey: "ce2-mb",
            repoRoot: "/synth/ce2",
            title: "乙",
            plannedEntrypoints: ["ce2.entry"],
            sourceSeq: 1,
            observedAt: t1,
          },
        ],
      });
      const cf1 = ing1.state.briefing.needsDecisionConflicts[0]!;
      const init = await host.call<{
        status: string;
        coordination: { coordinationKey: string };
      }>(watchConfirmCoordinationRpc, {
        hostId,
        assistantAgentId: "ast-ce2",
        conflictId: cf1.conflictId,
        scopeKey: cf1.scopeKey,
        evidenceVersion: cf1.evidenceVersion,
        expectedWatchGeneration: auth.auth.watchGeneration,
        requestId: "req-ce2",
        simulateReceiverBehavior: { "ce2-sa": "ok", "ce2-sb": "fail" },
      });
      assert.equal(init.status, "partial_failed");
      const oldKey = init.coordination.coordinationKey;

      const t2 = new Date(Date.now() + 2000).toISOString();
      const ing2 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          {
            eventId: "ce2-a2",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: "ce2-sa",
            matterKey: "ce2-ma",
            repoRoot: "/synth/ce2",
            title: "甲",
            plannedEntrypoints: ["ce2.entry"],
            ownModifiedHunks: [{ path: "src/ce2.ts", lineStart: 10, lineEnd: 40 }],
            sourceSeq: 2,
            observedAt: t2,
          },
          {
            eventId: "ce2-b2",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: "ce2-sb",
            matterKey: "ce2-mb",
            repoRoot: "/synth/ce2",
            title: "乙",
            plannedEntrypoints: ["ce2.entry"],
            ownModifiedHunks: [{ path: "src/ce2.ts", lineStart: 20, lineEnd: 50 }],
            sourceSeq: 2,
            observedAt: t2,
          },
        ],
      });
      const cf2 = ing2.state.briefing.needsDecisionConflicts[0]!;
      assert.equal(cf2.conflictId, cf1.conflictId);
      assert.notEqual(cf2.scopeKey, cf1.scopeKey);
      assert.equal(cf2.coordinationPhase, "suggested");

      const aShaBefore = sha256OrNull(receiverFilePath(host.dir, "ce2-sa"));
      const rec = await host.call<{ status: string }>(watchReconcileCoordinationRpc, {
        coordinationKey: oldKey,
        retryFailedSidesOnly: true,
      });
      assert.equal(rec.status, "blocked_scope_mismatch");
      assert.equal(sha256OrNull(receiverFilePath(host.dir, "ce2-sa")), aShaBefore);
      assert.equal(sha256OrNull(receiverFilePath(host.dir, "ce2-sb")), null);

      // 撤权后返回 blocked_revoked 且零写入
      await host.call(watchRevokeAuthRpc, {});
      const stateShaBefore = sha256OrNull(host.stateFilePath);
      const recRevoked = await host.call<{ status: string }>(watchReconcileCoordinationRpc, {
        coordinationKey: oldKey,
        retryFailedSidesOnly: true,
      });
      assert.equal(recRevoked.status, "blocked_revoked");
      assert.equal(sha256OrNull(host.stateFilePath), stateShaBefore);
      assert.equal(sha256OrNull(receiverFilePath(host.dir, "ce2-sb")), null);
    } finally {
      await host.cleanup();
    }
  }

  // 2) 未结算（仅 delivered 未 both_confirmed）时范围升级 -> 原冲突升版回 suggested，旧键迟到确认/推进零改盘
  {
    const hostId = "p1-18-compat-delivered";
    const host = createIsolatedRpcHost(hostId);
    try {
      const auth = await host.call<WatchPublicState>(watchConfigureAuthRpc, {
        enabled: true,
        hostId,
        assistantAgentId: "ast-cdel",
        coordinationChannelMode: "isolated_mock_only",
      });
      const t1 = new Date().toISOString();
      const ing1 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          {
            eventId: "cd-a1",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: "cd-sa",
            matterKey: "cd-ma",
            repoRoot: "/synth/cd",
            title: "甲",
            plannedEntrypoints: ["cd.entry"],
            sourceSeq: 1,
            observedAt: t1,
          },
          {
            eventId: "cd-b1",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: "cd-sb",
            matterKey: "cd-mb",
            repoRoot: "/synth/cd",
            title: "乙",
            plannedEntrypoints: ["cd.entry"],
            sourceSeq: 1,
            observedAt: t1,
          },
        ],
      });
      const cf1 = ing1.state.briefing.needsDecisionConflicts[0]!;
      const init = await host.call<{
        status: string;
        coordination: { coordinationKey: string };
      }>(watchConfirmCoordinationRpc, {
        hostId,
        assistantAgentId: "ast-cdel",
        conflictId: cf1.conflictId,
        scopeKey: cf1.scopeKey,
        evidenceVersion: cf1.evidenceVersion,
        expectedWatchGeneration: auth.auth.watchGeneration,
        requestId: "req-cd",
      });
      assert.equal(init.status, "delivered");
      const oldKey = init.coordination.coordinationKey;

      const t2 = new Date(Date.now() + 2000).toISOString();
      const ing2 = await host.call<{ state: WatchPublicState }>(watchIngestObservationsRpc, {
        observations: [
          {
            eventId: "cd-a2",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: "cd-sa",
            matterKey: "cd-ma",
            repoRoot: "/synth/cd",
            title: "甲",
            plannedEntrypoints: ["cd.entry"],
            ownModifiedHunks: [{ path: "src/cd.ts", lineStart: 1, lineEnd: 25 }],
            sourceSeq: 2,
            observedAt: t2,
          },
          {
            eventId: "cd-b2",
            ingestOrigin: "isolated_fixture",
            hostId,
            sessionId: "cd-sb",
            matterKey: "cd-mb",
            repoRoot: "/synth/cd",
            title: "乙",
            plannedEntrypoints: ["cd.entry"],
            ownModifiedHunks: [{ path: "src/cd.ts", lineStart: 10, lineEnd: 30 }],
            sourceSeq: 2,
            observedAt: t2,
          },
        ],
      });
      const cf2 = ing2.state.briefing.needsDecisionConflicts[0]!;
      assert.equal(cf2.conflictId, cf1.conflictId);
      assert.equal(cf2.scopeKey, "code:/synth/cd:src/cd.ts");
      assert.equal(cf2.coordinationPhase, "suggested");

      const stateShaBefore = sha256OrNull(host.stateFilePath);
      const aShaBefore = sha256OrNull(receiverFilePath(host.dir, "cd-sa"));
      const bShaBefore = sha256OrNull(receiverFilePath(host.dir, "cd-sb"));
      await host.call(watchConfirmReceiverRpc, { sessionId: "cd-sa", coordinationKey: oldKey });
      await host.call(watchMarkOverlapStoppedRpc, { coordinationKey: oldKey });
      await host.call(watchMarkVerifiedRpc, { coordinationKey: oldKey });
      assert.equal(sha256OrNull(host.stateFilePath), stateShaBefore);
      assert.equal(sha256OrNull(receiverFilePath(host.dir, "cd-sa")), aShaBefore);
      assert.equal(sha256OrNull(receiverFilePath(host.dir, "cd-sb")), bShaBefore);
    } finally {
      await host.cleanup();
    }
  }
});
