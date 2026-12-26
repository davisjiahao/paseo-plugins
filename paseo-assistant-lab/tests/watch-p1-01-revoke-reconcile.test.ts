import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createAssistantLabServer } from "../index.server";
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
import { AssistantLabStore } from "../server/store";
import { ParallelSessionWatchService } from "../server/watch-service";

interface ReceiverDiskSnapshot {
  readonly sessionId: string;
  readonly filePath: string;
  readonly exists: boolean;
  readonly sha256: string | null;
  readonly recordCount: number;
  readonly rawContent: string | null;
  readonly records: unknown[];
}

interface EvidenceEntry {
  readonly caseId: string;
  readonly title: string;
  readonly status: unknown;
  readonly before: { readonly sideA: ReceiverDiskSnapshot; readonly sideB: ReceiverDiskSnapshot };
  readonly after: { readonly sideA: ReceiverDiskSnapshot; readonly sideB: ReceiverDiskSnapshot };
  readonly extra?: Record<string, unknown>;
}

const collectedEvidence: EvidenceEntry[] = [];

function getCaseRootDir(caseId: string): string {
  const customBase = process.env.WATCH_EVIDENCE_DIR?.trim();
  const base = customBase || path.join(os.tmpdir(), "paseo-watch-p1-01");
  fs.mkdirSync(base, { recursive: true });
  const dir = path.join(
    base,
    `${caseId}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readReceiverSnapshot(dir: string, sessionId: string): ReceiverDiskSnapshot {
  const sanitized = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
  const filePath = path.join(dir, "watch-receivers", `${sanitized}.json`);
  if (!fs.existsSync(filePath)) {
    return {
      sessionId,
      filePath,
      exists: false,
      sha256: null,
      recordCount: 0,
      rawContent: null,
      records: [],
    };
  }
  const rawContent = fs.readFileSync(filePath, "utf8");
  const sha256 = crypto.createHash("sha256").update(rawContent, "utf8").digest("hex");
  const parsed = JSON.parse(rawContent) as { records?: unknown[] };
  const records = Array.isArray(parsed.records) ? parsed.records : [];
  return {
    sessionId,
    filePath,
    exists: true,
    sha256,
    recordCount: records.length,
    rawContent,
    records,
  };
}

function recordEvidence(entry: EvidenceEntry): void {
  collectedEvidence.push(entry);
  const outPath = process.env.WATCH_EVIDENCE_OUT?.trim();
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(collectedEvidence, null, 2), "utf8");
  }
}

interface MockRpcHarness {
  readonly dir: string;
  call<_TIn = unknown, TOut = unknown>(rpcDef: { name: string; input: { parse: (v: unknown) => unknown } }, rawInput: unknown): Promise<TOut>;
  cleanup(): Promise<void>;
}

function createRpcHarness(dir: string, hostId: string): MockRpcHarness {
  const handlers = new Map<string, (input: unknown, ctx: { paseo: unknown }) => unknown>();
  const mockServer = {
    registerSettings: () => ({
      read: async () => ({
        status: "ready",
        values: { enabled: false, notificationsEnabled: false, hostLabel: hostId },
      }),
      subscribe: () => () => undefined,
    }),
    addHook: () => () => undefined,
    handle: (def: { name: string }, handler: (input: unknown, ctx: { paseo: unknown }) => unknown) => {
      handlers.set(def.name, handler);
    },
    notifications: null,
  } as unknown as PluginServerContext;

  const store = new AssistantLabStore(path.join(dir, "assistant-lab-state.json"));
  const dispose = createAssistantLabServer(mockServer, {
    store,
    hostId,
    isolatedDataDir: dir,
    eventBridgePort: null,
    dueCheckIntervalMs: null,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });

  return {
    dir,
    async call<_TIn = unknown, TOut = unknown>(
      rpcDef: { name: string; input: { parse: (v: unknown) => unknown } },
      rawInput: unknown,
    ): Promise<TOut> {
      const handler = handlers.get(rpcDef.name);
      if (!handler) {
        throw new Error(`RPC handler not registered: ${rpcDef.name}`);
      }
      const parsed = rpcDef.input.parse(rawInput);
      return (await handler(parsed, { paseo: {} })) as TOut;
    },
    cleanup: dispose,
  };
}

async function seedConflictViaRpc(
  harness: MockRpcHarness,
  hostId: string,
  prefix: string,
) {
  const ts = new Date().toISOString();
  const res = await harness.call<
    unknown,
    {
      state: {
        auth: { watchGeneration: number };
        briefing: {
          needsDecisionConflicts: Array<{
            conflictId: string;
            scopeKey: string;
            evidenceVersion: number;
          }>;
        };
      };
    }
  >(watchIngestObservationsRpc, {
    observations: [
      {
        eventId: `${prefix}-a1`,
        ingestOrigin: "isolated_fixture",
        hostId,
        sessionId: `${prefix}-sa`,
        matterKey: `${prefix}-ma`,
        repoRoot: `/synth/${prefix}`,
        title: `${prefix}-甲`,
        plannedEntrypoints: [`${prefix}.entry`],
        sourceSeq: 1,
        observedAt: ts,
      },
      {
        eventId: `${prefix}-b1`,
        ingestOrigin: "isolated_fixture",
        hostId,
        sessionId: `${prefix}-sb`,
        matterKey: `${prefix}-mb`,
        repoRoot: `/synth/${prefix}`,
        title: `${prefix}-乙`,
        plannedEntrypoints: [`${prefix}.entry`],
        sourceSeq: 1,
        observedAt: ts,
      },
    ],
  });
  const cf = res.state.briefing.needsDecisionConflicts.find((x) =>
    x.scopeKey.includes(prefix),
  );
  assert.ok(cf, `expected conflict for ${prefix}`);
  return cf;
}

async function setupPartialFailedPair(
  caseId: string,
  hostId: string,
  assistantAgentId: string,
  prefix: string,
  sideBMode: "unknown_without_write" | "fail" = "unknown_without_write",
) {
  const dir = getCaseRootDir(caseId);
  const harness = createRpcHarness(dir, hostId);
  const auth = await harness.call<
    Parameters<typeof watchConfigureAuthRpc.input.parse>[0],
    { auth: { watchGeneration: number } }
  >(watchConfigureAuthRpc, {
    enabled: true,
    hostId,
    assistantAgentId,
    coordinationChannelMode: "isolated_mock_only",
  });
  const cf = await seedConflictViaRpc(harness, hostId, prefix);
  const init = await harness.call<
    Parameters<typeof watchConfirmCoordinationRpc.input.parse>[0],
    {
      status: string;
      coordination: {
        coordinationKey: string;
        phase: string;
        sides: Record<string, { status: string; readBackVerified: boolean }>;
      } | null;
    }
  >(watchConfirmCoordinationRpc, {
    hostId,
    assistantAgentId,
    conflictId: cf.conflictId,
    scopeKey: cf.scopeKey,
    evidenceVersion: cf.evidenceVersion,
    expectedWatchGeneration: auth.auth.watchGeneration,
    requestId: `req-${prefix}-init`,
    simulateReceiverBehavior: {
      [`${prefix}-sa`]: "ok",
      [`${prefix}-sb`]: sideBMode,
    },
  });
  assert.ok(init.coordination, "coordination record must exist");
  const key = init.coordination.coordinationKey;

  if (sideBMode === "unknown_without_write") {
    assert.equal(init.status, "receipt_unknown");
    const rec = await harness.call<
      Parameters<typeof watchReconcileCoordinationRpc.input.parse>[0],
      { status: string; coordination: { sides: Record<string, { status: string }> } | null }
    >(watchReconcileCoordinationRpc, {
      coordinationKey: key,
      retryFailedSidesOnly: false,
    });
    assert.equal(rec.status, "partial_failed");
    assert.equal(rec.coordination?.sides[`${prefix}-sb`]?.status, "failed");
  } else {
    assert.equal(init.status, "partial_failed");
  }

  const snapA = readReceiverSnapshot(dir, `${prefix}-sa`);
  const snapB = readReceiverSnapshot(dir, `${prefix}-sb`);
  assert.equal(snapA.recordCount, 1);
  assert.equal(snapB.recordCount, 0);

  return {
    dir,
    harness,
    hostId,
    assistantAgentId,
    prefix,
    cf,
    watchGeneration: auth.auth.watchGeneration,
    key,
    initialSnapA: snapA,
    initialSnapB: snapB,
  };
}

test("P1-01 / W5-21R: 首发甲写乙未写→只读核对→撤权且证据换版→旧键 retry=true 必须拒绝且保持 [1,0]", async () => {
  const ctx = await setupPartialFailedPair(
    "w5-21r-revoke-and-stale",
    "h-uww",
    "ast-uww",
    "uww",
    "unknown_without_write",
  );
  try {
    // 证据变更 v1 -> v2（同范围新增修改行段）
    await ctx.harness.call(watchIngestObservationsRpc, {
      observations: [
        {
          eventId: "uww-a2",
          ingestOrigin: "isolated_fixture",
          hostId: ctx.hostId,
          sessionId: "uww-sa",
          matterKey: "uww-ma",
          repoRoot: "/synth/uww",
          title: "uww-甲",
          plannedEntrypoints: ["uww.entry"],
          ownModifiedHunks: [{ path: "src/uww.ts", lineStart: 1, lineEnd: 15 }],
          sourceSeq: 2,
          observedAt: new Date(Date.now() + 5000).toISOString(),
        },
      ],
    });
    // 撤销授权
    await ctx.harness.call(watchRevokeAuthRpc, {});

    const beforeA = readReceiverSnapshot(ctx.dir, "uww-sa");
    const beforeB = readReceiverSnapshot(ctx.dir, "uww-sb");

    // 显式携带旧键 + retryFailedSidesOnly=true 请求补发
    const retryRes = await ctx.harness.call<
      Parameters<typeof watchReconcileCoordinationRpc.input.parse>[0],
      { status: string; message: string }
    >(watchReconcileCoordinationRpc, {
      coordinationKey: ctx.key,
      retryFailedSidesOnly: true,
    });

    const afterA = readReceiverSnapshot(ctx.dir, "uww-sa");
    const afterB = readReceiverSnapshot(ctx.dir, "uww-sb");
    recordEvidence({
      caseId: "W5-21R",
      title: "撤权且证据换版后旧键 retry=true 拒绝补写",
      status: retryRes.status,
      before: { sideA: beforeA, sideB: beforeB },
      after: { sideA: afterA, sideB: afterB },
    });

    assert.equal(retryRes.status, "blocked_revoked");
    assert.equal(afterA.recordCount, 1);
    assert.equal(afterB.recordCount, 0);
    assert.equal(afterA.sha256, beforeA.sha256);
    assert.equal(afterB.sha256, beforeB.sha256);
    assert.equal(afterB.exists, false);
  } finally {
    await ctx.harness.cleanup();
  }
});

test("P1-01 对照-1 单独撤权：证据未变，撤权后旧键 retry=true 与 retry=false 均拒绝且保持 [1,0]", async () => {
  const ctx = await setupPartialFailedPair(
    "revoke-only",
    "h-rev",
    "ast-rev",
    "rev",
    "unknown_without_write",
  );
  try {
    await ctx.harness.call(watchRevokeAuthRpc, {});
    const beforeA = readReceiverSnapshot(ctx.dir, "rev-sa");
    const beforeB = readReceiverSnapshot(ctx.dir, "rev-sb");

    const retryTrue = await ctx.harness.call<
      Parameters<typeof watchReconcileCoordinationRpc.input.parse>[0],
      { status: string }
    >(watchReconcileCoordinationRpc, {
      coordinationKey: ctx.key,
      retryFailedSidesOnly: true,
    });
    const retryFalse = await ctx.harness.call<
      Parameters<typeof watchReconcileCoordinationRpc.input.parse>[0],
      { status: string }
    >(watchReconcileCoordinationRpc, {
      coordinationKey: ctx.key,
      retryFailedSidesOnly: false,
    });

    const afterA = readReceiverSnapshot(ctx.dir, "rev-sa");
    const afterB = readReceiverSnapshot(ctx.dir, "rev-sb");
    recordEvidence({
      caseId: "CTRL-REVOKE-ONLY",
      title: "单独撤权后 retry=true/false 均拒绝且保持 [1,0]",
      status: { retryTrue: retryTrue.status, retryFalse: retryFalse.status },
      before: { sideA: beforeA, sideB: beforeB },
      after: { sideA: afterA, sideB: afterB },
    });

    assert.equal(retryTrue.status, "blocked_revoked");
    assert.equal(retryFalse.status, "blocked_revoked");
    assert.equal(afterA.recordCount, 1);
    assert.equal(afterB.recordCount, 0);
    assert.equal(afterA.sha256, beforeA.sha256);
    assert.equal(afterB.sha256, beforeB.sha256);
  } finally {
    await ctx.harness.cleanup();
  }
});

test("P1-01 对照-2 仅换版：授权仍有效，证据换版后旧键 retry=true 必须拒绝且保持 [1,0]", async () => {
  const ctx = await setupPartialFailedPair(
    "stale-evidence-only",
    "h-ver",
    "ast-ver",
    "ver",
    "unknown_without_write",
  );
  try {
    await ctx.harness.call(watchIngestObservationsRpc, {
      observations: [
        {
          eventId: "ver-a2",
          ingestOrigin: "isolated_fixture",
          hostId: ctx.hostId,
          sessionId: "ver-sa",
          matterKey: "ver-ma",
          repoRoot: "/synth/ver",
          title: "ver-甲",
          plannedEntrypoints: ["ver.entry"],
          ownModifiedHunks: [{ path: "src/ver.ts", lineStart: 10, lineEnd: 25 }],
          sourceSeq: 2,
          observedAt: new Date(Date.now() + 5000).toISOString(),
        },
      ],
    });

    const beforeA = readReceiverSnapshot(ctx.dir, "ver-sa");
    const beforeB = readReceiverSnapshot(ctx.dir, "ver-sb");

    const retryRes = await ctx.harness.call<
      Parameters<typeof watchReconcileCoordinationRpc.input.parse>[0],
      { status: string }
    >(watchReconcileCoordinationRpc, {
      coordinationKey: ctx.key,
      retryFailedSidesOnly: true,
    });

    const afterA = readReceiverSnapshot(ctx.dir, "ver-sa");
    const afterB = readReceiverSnapshot(ctx.dir, "ver-sb");
    recordEvidence({
      caseId: "CTRL-STALE-ONLY",
      title: "仅证据换版后旧键 retry=true 拒绝补写",
      status: retryRes.status,
      before: { sideA: beforeA, sideB: beforeB },
      after: { sideA: afterA, sideB: afterB },
    });

    assert.equal(retryRes.status, "blocked_stale_evidence");
    assert.equal(afterA.recordCount, 1);
    assert.equal(afterB.recordCount, 0);
    assert.equal(afterA.sha256, beforeA.sha256);
    assert.equal(afterB.sha256, beforeB.sha256);
  } finally {
    await ctx.harness.cleanup();
  }
});

test("P1-01 对照-3 未变（授权有效且证据未换版）：单边失败即使 retry=true 也只查不重发，保持 [1,0]", async () => {
  const ctx = await setupPartialFailedPair(
    "unchanged-no-retry",
    "h-unc",
    "ast-unc",
    "unc",
    "fail",
  );
  try {
    const beforeA = readReceiverSnapshot(ctx.dir, "unc-sa");
    const beforeB = readReceiverSnapshot(ctx.dir, "unc-sb");

    const retryRes = await ctx.harness.call<
      Parameters<typeof watchReconcileCoordinationRpc.input.parse>[0],
      { status: string }
    >(watchReconcileCoordinationRpc, {
      coordinationKey: ctx.key,
      retryFailedSidesOnly: true,
    });

    const reconfirmRes = await ctx.harness.call<
      Parameters<typeof watchConfirmCoordinationRpc.input.parse>[0],
      { status: string }
    >(watchConfirmCoordinationRpc, {
      hostId: ctx.hostId,
      assistantAgentId: ctx.assistantAgentId,
      conflictId: ctx.cf.conflictId,
      scopeKey: ctx.cf.scopeKey,
      evidenceVersion: ctx.cf.evidenceVersion,
      expectedWatchGeneration: ctx.watchGeneration,
      requestId: "req-unc-reconfirm",
    });

    const afterA = readReceiverSnapshot(ctx.dir, "unc-sa");
    const afterB = readReceiverSnapshot(ctx.dir, "unc-sb");
    recordEvidence({
      caseId: "CTRL-UNCHANGED",
      title: "授权与证据均未变时单边失败 retry=true 与重确认均只查不重发",
      status: { retry: retryRes.status, reconfirm: reconfirmRes.status },
      before: { sideA: beforeA, sideB: beforeB },
      after: { sideA: afterA, sideB: afterB },
    });

    assert.equal(retryRes.status, "partial_failed");
    assert.equal(reconfirmRes.status, "partial_failed");
    assert.equal(afterA.recordCount, 1);
    assert.equal(afterB.recordCount, 0);
    assert.equal(afterA.sha256, beforeA.sha256);
    assert.equal(afterB.sha256, beforeB.sha256);
  } finally {
    await ctx.harness.cleanup();
  }
});

test("P1-01 对照-4a 未变重启：重启后旧键 retry=true 只查不重发，仍 [1,0]", async () => {
  // 4a) 未变重启
  const ctx1 = await setupPartialFailedPair(
    "restart-unchanged",
    "h-rst1",
    "ast-rst1",
    "rst1",
    "unknown_without_write",
  );
  await ctx1.harness.cleanup();

  const restarted1 = createRpcHarness(ctx1.dir, ctx1.hostId);
  try {
    const beforeA = readReceiverSnapshot(ctx1.dir, "rst1-sa");
    const beforeB = readReceiverSnapshot(ctx1.dir, "rst1-sb");

    const retryAfterRestart = await restarted1.call<
      Parameters<typeof watchReconcileCoordinationRpc.input.parse>[0],
      { status: string }
    >(watchReconcileCoordinationRpc, {
      coordinationKey: ctx1.key,
      retryFailedSidesOnly: true,
    });

    const afterA = readReceiverSnapshot(ctx1.dir, "rst1-sa");
    const afterB = readReceiverSnapshot(ctx1.dir, "rst1-sb");
    recordEvidence({
      caseId: "CTRL-RESTART-UNCHANGED",
      title: "未变重启后旧键 retry=true 只查不重发",
      status: retryAfterRestart.status,
      before: { sideA: beforeA, sideB: beforeB },
      after: { sideA: afterA, sideB: afterB },
    });

    assert.equal(retryAfterRestart.status, "partial_failed");
    assert.equal(afterA.recordCount, 1);
    assert.equal(afterB.recordCount, 0);
    assert.equal(afterA.sha256, beforeA.sha256);
    assert.equal(afterB.sha256, beforeB.sha256);
  } finally {
    await restarted1.cleanup();
  }
});

test("P1-01 对照-4b 撤权重启：撤权后重启以旧键 retry=true 返回 blocked_revoked，仍 [1,0]", async () => {
  // 4b) 撤权后重启
  const ctx2 = await setupPartialFailedPair(
    "restart-revoked",
    "h-rst2",
    "ast-rst2",
    "rst2",
    "unknown_without_write",
  );
  await ctx2.harness.call(watchRevokeAuthRpc, {});
  await ctx2.harness.cleanup();

  const restarted2 = createRpcHarness(ctx2.dir, ctx2.hostId);
  try {
    const beforeA = readReceiverSnapshot(ctx2.dir, "rst2-sa");
    const beforeB = readReceiverSnapshot(ctx2.dir, "rst2-sb");

    const retryAfterRevokeRestart = await restarted2.call<
      Parameters<typeof watchReconcileCoordinationRpc.input.parse>[0],
      { status: string }
    >(watchReconcileCoordinationRpc, {
      coordinationKey: ctx2.key,
      retryFailedSidesOnly: true,
    });

    const afterA = readReceiverSnapshot(ctx2.dir, "rst2-sa");
    const afterB = readReceiverSnapshot(ctx2.dir, "rst2-sb");
    recordEvidence({
      caseId: "CTRL-RESTART-REVOKED",
      title: "撤权重启后旧键 retry=true 返回 blocked_revoked 且保持 [1,0]",
      status: retryAfterRevokeRestart.status,
      before: { sideA: beforeA, sideB: beforeB },
      after: { sideA: afterA, sideB: afterB },
    });

    assert.equal(retryAfterRevokeRestart.status, "blocked_revoked");
    assert.equal(afterA.recordCount, 1);
    assert.equal(afterB.recordCount, 0);
    assert.equal(afterA.sha256, beforeA.sha256);
    assert.equal(afterB.sha256, beforeB.sha256);
  } finally {
    await restarted2.cleanup();
  }
});

test("P1-01 对照-5a 并发单边失败：并发 retry=true 与重确认均零补写，仍 [1,0]", async () => {
  // 5a) 单边失败并发 retry=true + confirmCoordination
  const ctx = await setupPartialFailedPair(
    "concurrent-retry-blocked",
    "h-conc1",
    "ast-conc1",
    "conc1",
    "unknown_without_write",
  );
  try {
    const beforeA = readReceiverSnapshot(ctx.dir, "conc1-sa");
    const beforeB = readReceiverSnapshot(ctx.dir, "conc1-sb");

    const results = await Promise.all([
      ctx.harness.call<
        Parameters<typeof watchReconcileCoordinationRpc.input.parse>[0],
        { status: string }
      >(watchReconcileCoordinationRpc, {
        coordinationKey: ctx.key,
        retryFailedSidesOnly: true,
      }),
      ctx.harness.call<
        Parameters<typeof watchReconcileCoordinationRpc.input.parse>[0],
        { status: string }
      >(watchReconcileCoordinationRpc, {
        coordinationKey: ctx.key,
        retryFailedSidesOnly: true,
      }),
      ctx.harness.call<
        Parameters<typeof watchConfirmCoordinationRpc.input.parse>[0],
        { status: string }
      >(watchConfirmCoordinationRpc, {
        hostId: ctx.hostId,
        assistantAgentId: ctx.assistantAgentId,
        conflictId: ctx.cf.conflictId,
        scopeKey: ctx.cf.scopeKey,
        evidenceVersion: ctx.cf.evidenceVersion,
        expectedWatchGeneration: ctx.watchGeneration,
        requestId: "req-conc1-reconfirm",
      }),
    ]);

    const afterA = readReceiverSnapshot(ctx.dir, "conc1-sa");
    const afterB = readReceiverSnapshot(ctx.dir, "conc1-sb");
    recordEvidence({
      caseId: "CTRL-CONCURRENT-PARTIAL",
      title: "单边失败并发 retry=true 与重确认全部只查不重发",
      status: results.map((r) => r.status),
      before: { sideA: beforeA, sideB: beforeB },
      after: { sideA: afterA, sideB: afterB },
    });

    for (const r of results) {
      assert.equal(r.status, "partial_failed");
    }
    assert.equal(afterA.recordCount, 1);
    assert.equal(afterB.recordCount, 0);
    assert.equal(afterA.sha256, beforeA.sha256);
    assert.equal(afterB.sha256, beforeB.sha256);
  } finally {
    await ctx.harness.cleanup();
  }
});

test("P1-01 对照-5b 并发正例：有效明确授权首次并发 3 个请求恰 1 送达 2 去重，双端各 1 条", async () => {
  // 5b) 有效明确授权首次并发 3 个不同 requestId -> 1 delivered + 2 deduplicated，双端各恰 1 条
  const dir2 = getCaseRootDir("concurrent-valid-first");
  const harness2 = createRpcHarness(dir2, "h-conc2");
  try {
    const auth = await harness2.call<
      Parameters<typeof watchConfigureAuthRpc.input.parse>[0],
      { auth: { watchGeneration: number } }
    >(watchConfigureAuthRpc, {
      enabled: true,
      hostId: "h-conc2",
      assistantAgentId: "ast-conc2",
      coordinationChannelMode: "isolated_mock_only",
    });
    const cf = await seedConflictViaRpc(harness2, "h-conc2", "conc2");
    const beforeA = readReceiverSnapshot(dir2, "conc2-sa");
    const beforeB = readReceiverSnapshot(dir2, "conc2-sb");

    const [r1, r2, r3] = await Promise.all([
      harness2.call<
        Parameters<typeof watchConfirmCoordinationRpc.input.parse>[0],
        { status: string }
      >(watchConfirmCoordinationRpc, {
        hostId: "h-conc2",
        assistantAgentId: "ast-conc2",
        conflictId: cf.conflictId,
        scopeKey: cf.scopeKey,
        evidenceVersion: cf.evidenceVersion,
        expectedWatchGeneration: auth.auth.watchGeneration,
        requestId: "req-conc2-A",
      }),
      harness2.call<
        Parameters<typeof watchConfirmCoordinationRpc.input.parse>[0],
        { status: string }
      >(watchConfirmCoordinationRpc, {
        hostId: "h-conc2",
        assistantAgentId: "ast-conc2",
        conflictId: cf.conflictId,
        scopeKey: cf.scopeKey,
        evidenceVersion: cf.evidenceVersion,
        expectedWatchGeneration: auth.auth.watchGeneration,
        requestId: "req-conc2-B",
      }),
      harness2.call<
        Parameters<typeof watchConfirmCoordinationRpc.input.parse>[0],
        { status: string }
      >(watchConfirmCoordinationRpc, {
        hostId: "h-conc2",
        assistantAgentId: "ast-conc2",
        conflictId: cf.conflictId,
        scopeKey: cf.scopeKey,
        evidenceVersion: cf.evidenceVersion,
        expectedWatchGeneration: auth.auth.watchGeneration,
        requestId: "req-conc2-C",
      }),
    ]);

    const afterA = readReceiverSnapshot(dir2, "conc2-sa");
    const afterB = readReceiverSnapshot(dir2, "conc2-sb");
    const statuses = [r1.status, r2.status, r3.status];
    recordEvidence({
      caseId: "POS-CONCURRENT-VALID",
      title: "有效授权首次并发点击恰 1 次送达 2 次去重，双端各 1 条",
      status: statuses,
      before: { sideA: beforeA, sideB: beforeB },
      after: { sideA: afterA, sideB: afterB },
    });

    assert.equal(statuses.filter((s) => s === "delivered").length, 1);
    assert.equal(statuses.filter((s) => s === "deduplicated").length, 2);
    assert.equal(afterA.recordCount, 1);
    assert.equal(afterB.recordCount, 1);
  } finally {
    await harness2.cleanup();
  }
});

test("P1-01 对照-6 落盘后丢回执（unknown_after_write）：有据只读核对可正常读回恢复 delivered，零重复写", async () => {
  const dir = getCaseRootDir("uaw-positive");
  const harness = createRpcHarness(dir, "h-uaw");
  try {
    const auth = await harness.call<
      Parameters<typeof watchConfigureAuthRpc.input.parse>[0],
      { auth: { watchGeneration: number } }
    >(watchConfigureAuthRpc, {
      enabled: true,
      hostId: "h-uaw",
      assistantAgentId: "ast-uaw",
      coordinationChannelMode: "isolated_mock_only",
    });
    const cf = await seedConflictViaRpc(harness, "h-uaw", "uaw");
    const init = await harness.call<
      Parameters<typeof watchConfirmCoordinationRpc.input.parse>[0],
      { status: string; coordination: { coordinationKey: string } | null }
    >(watchConfirmCoordinationRpc, {
      hostId: "h-uaw",
      assistantAgentId: "ast-uaw",
      conflictId: cf.conflictId,
      scopeKey: cf.scopeKey,
      evidenceVersion: cf.evidenceVersion,
      expectedWatchGeneration: auth.auth.watchGeneration,
      requestId: "req-uaw-1",
      simulateReceiverBehavior: {
        "uaw-sa": "ok",
        "uaw-sb": "unknown_after_write",
      },
    });
    assert.equal(init.status, "receipt_unknown");
    const key = init.coordination!.coordinationKey;

    const beforeA = readReceiverSnapshot(dir, "uaw-sa");
    const beforeB = readReceiverSnapshot(dir, "uaw-sb");
    assert.equal(beforeA.recordCount, 1);
    assert.equal(beforeB.recordCount, 1);

    // 有效授权下只读核对：读回已落盘记录恢复 delivered，磁盘字节不变
    const rec = await harness.call<
      Parameters<typeof watchReconcileCoordinationRpc.input.parse>[0],
      {
        status: string;
        coordination: { sides: Record<string, { status: string; readBackVerified: boolean }> } | null;
      }
    >(watchReconcileCoordinationRpc, {
      coordinationKey: key,
      retryFailedSidesOnly: false,
    });

    const afterA = readReceiverSnapshot(dir, "uaw-sa");
    const afterB = readReceiverSnapshot(dir, "uaw-sb");
    recordEvidence({
      caseId: "POS-UAW-READBACK",
      title: "unknown_after_write 有据只读核对恢复 delivered 且磁盘哈希不变",
      status: rec.status,
      before: { sideA: beforeA, sideB: beforeB },
      after: { sideA: afterA, sideB: afterB },
    });

    assert.equal(rec.status, "delivered");
    assert.equal(rec.coordination?.sides["uaw-sb"]?.status, "delivered");
    assert.equal(rec.coordination?.sides["uaw-sb"]?.readBackVerified, true);
    assert.equal(afterA.recordCount, 1);
    assert.equal(afterB.recordCount, 1);
    assert.equal(afterA.sha256, beforeA.sha256);
    assert.equal(afterB.sha256, beforeB.sha256);
  } finally {
    await harness.cleanup();
  }
});

test("P1-01 对照-7a 撤权后接收端确认：严禁借旧权限修改任一端磁盘或推进阶段", async () => {
  // 7a) 撤权后调用 confirmReceiverOnDisk：已落盘的甲、乙均不可被改为 confirmedByReceiver=true
  const dir = getCaseRootDir("post-revoke-receiver-confirm");
  const harness = createRpcHarness(dir, "h-rc");
  try {
    const auth = await harness.call<
      Parameters<typeof watchConfigureAuthRpc.input.parse>[0],
      { auth: { watchGeneration: number } }
    >(watchConfigureAuthRpc, {
      enabled: true,
      hostId: "h-rc",
      assistantAgentId: "ast-rc",
      coordinationChannelMode: "isolated_mock_only",
    });
    const cf = await seedConflictViaRpc(harness, "h-rc", "rc");
    const init = await harness.call<
      Parameters<typeof watchConfirmCoordinationRpc.input.parse>[0],
      { status: string; coordination: { coordinationKey: string } | null }
    >(watchConfirmCoordinationRpc, {
      hostId: "h-rc",
      assistantAgentId: "ast-rc",
      conflictId: cf.conflictId,
      scopeKey: cf.scopeKey,
      evidenceVersion: cf.evidenceVersion,
      expectedWatchGeneration: auth.auth.watchGeneration,
      requestId: "req-rc-1",
    });
    assert.equal(init.status, "delivered");
    const key = init.coordination!.coordinationKey;

    // 撤销授权
    await harness.call(watchRevokeAuthRpc, {});

    const beforeA = readReceiverSnapshot(dir, "rc-sa");
    const beforeB = readReceiverSnapshot(dir, "rc-sb");

    // 撤权后尝试确认甲、乙两端
    await harness.call(watchConfirmReceiverRpc, {
      sessionId: "rc-sa",
      coordinationKey: key,
    });
    const stateAfter = await harness.call<
      Parameters<typeof watchConfirmReceiverRpc.input.parse>[0],
      { coordinations: Array<{ coordinationKey: string; phase: string }> }
    >(watchConfirmReceiverRpc, {
      sessionId: "rc-sb",
      coordinationKey: key,
    });

    const afterA = readReceiverSnapshot(dir, "rc-sa");
    const afterB = readReceiverSnapshot(dir, "rc-sb");
    const coord = stateAfter.coordinations.find((c) => c.coordinationKey === key);
    recordEvidence({
      caseId: "CTRL-POST-REVOKE-CONFIRM-RECEIVER",
      title: "撤权后 confirmReceiver 不得改写任一端磁盘或推进阶段",
      status: coord?.phase,
      before: { sideA: beforeA, sideB: beforeB },
      after: { sideA: afterA, sideB: afterB },
    });

    assert.equal(afterA.sha256, beforeA.sha256, "撤权后甲端接收文件不得被修改");
    assert.equal(afterB.sha256, beforeB.sha256, "撤权后乙端接收文件不得被修改");
    assert.equal(
      (afterA.records[0] as { confirmedByReceiver: boolean }).confirmedByReceiver,
      false,
    );
    assert.equal(
      (afterB.records[0] as { confirmedByReceiver: boolean }).confirmedByReceiver,
      false,
    );
    assert.equal(coord?.phase, "delivered");
  } finally {
    await harness.cleanup();
  }
});

test("P1-01 对照-7b 撤权重开新代次后旧键：不可借新权限重试或确认旧接收端", async () => {
  const dir = getCaseRootDir("reenable-old-gen-key");
  const harness = createRpcHarness(dir, "h-rc2");
  try {
    const auth = await harness.call<
      Parameters<typeof watchConfigureAuthRpc.input.parse>[0],
      { auth: { watchGeneration: number } }
    >(watchConfigureAuthRpc, {
      enabled: true,
      hostId: "h-rc2",
      assistantAgentId: "ast-rc2",
      coordinationChannelMode: "isolated_mock_only",
    });
    const cf = await seedConflictViaRpc(harness, "h-rc2", "rc2");
    const init = await harness.call<
      Parameters<typeof watchConfirmCoordinationRpc.input.parse>[0],
      { status: string; coordination: { coordinationKey: string } | null }
    >(watchConfirmCoordinationRpc, {
      hostId: "h-rc2",
      assistantAgentId: "ast-rc2",
      conflictId: cf.conflictId,
      scopeKey: cf.scopeKey,
      evidenceVersion: cf.evidenceVersion,
      expectedWatchGeneration: auth.auth.watchGeneration,
      requestId: "req-rc2-1",
      simulateReceiverBehavior: { "rc2-sa": "ok", "rc2-sb": "fail" },
    });
    assert.equal(init.status, "partial_failed");
    const key = init.coordination!.coordinationKey;

    await harness.call(watchRevokeAuthRpc, {});
    await harness.call(watchConfigureAuthRpc, {
      enabled: true,
      hostId: "h-rc2",
      assistantAgentId: "ast-rc2",
      coordinationChannelMode: "isolated_mock_only",
    });

    const beforeA = readReceiverSnapshot(dir, "rc2-sa");
    const beforeB = readReceiverSnapshot(dir, "rc2-sb");

    const retryWithNewGen = await harness.call<
      Parameters<typeof watchReconcileCoordinationRpc.input.parse>[0],
      { status: string }
    >(watchReconcileCoordinationRpc, {
      coordinationKey: key,
      retryFailedSidesOnly: true,
    });
    await harness.call(watchConfirmReceiverRpc, {
      sessionId: "rc2-sa",
      coordinationKey: key,
    });

    const afterA = readReceiverSnapshot(dir, "rc2-sa");
    const afterB = readReceiverSnapshot(dir, "rc2-sb");
    recordEvidence({
      caseId: "CTRL-REENABLE-OLD-KEY",
      title: "撤权重开新代次后旧代次协调键不可借新权限重试或确认接收端",
      status: retryWithNewGen.status,
      before: { sideA: beforeA, sideB: beforeB },
      after: { sideA: afterA, sideB: afterB },
    });

    assert.equal(retryWithNewGen.status, "blocked_generation_mismatch");
    assert.equal(afterA.sha256, beforeA.sha256);
    assert.equal(afterB.sha256, beforeB.sha256);
    assert.equal(afterB.recordCount, 0);
  } finally {
    await harness.cleanup();
  }
});

test("P1-01 对照-7c 撤权后迟到阶段推进：overlap_stopped/verified 不得借旧权限推进", async () => {
  // 7c) 双方正常确认后撤权，迟到的 overlap_stopped / verified 请求不得推进阶段
  const dir2 = getCaseRootDir("post-revoke-phase-advance");
  const harness2 = createRpcHarness(dir2, "h-pa");
  try {
    const auth = await harness2.call<
      Parameters<typeof watchConfigureAuthRpc.input.parse>[0],
      { auth: { watchGeneration: number } }
    >(watchConfigureAuthRpc, {
      enabled: true,
      hostId: "h-pa",
      assistantAgentId: "ast-pa",
      coordinationChannelMode: "isolated_mock_only",
    });
    const cf = await seedConflictViaRpc(harness2, "h-pa", "pa");
    const init = await harness2.call<
      Parameters<typeof watchConfirmCoordinationRpc.input.parse>[0],
      { status: string; coordination: { coordinationKey: string } | null }
    >(watchConfirmCoordinationRpc, {
      hostId: "h-pa",
      assistantAgentId: "ast-pa",
      conflictId: cf.conflictId,
      scopeKey: cf.scopeKey,
      evidenceVersion: cf.evidenceVersion,
      expectedWatchGeneration: auth.auth.watchGeneration,
      requestId: "req-pa-1",
    });
    const key = init.coordination!.coordinationKey;
    await harness2.call(watchConfirmReceiverRpc, { sessionId: "pa-sa", coordinationKey: key });
    const confirmedState = await harness2.call<
      Parameters<typeof watchConfirmReceiverRpc.input.parse>[0],
      { coordinations: Array<{ coordinationKey: string; phase: string }> }
    >(watchConfirmReceiverRpc, { sessionId: "pa-sb", coordinationKey: key });
    assert.equal(
      confirmedState.coordinations.find((c) => c.coordinationKey === key)?.phase,
      "both_confirmed",
    );

    const beforeA = readReceiverSnapshot(dir2, "pa-sa");
    const beforeB = readReceiverSnapshot(dir2, "pa-sb");

    // 撤权后尝试推进 overlap_stopped 与 verified
    await harness2.call(watchRevokeAuthRpc, {});
    await harness2.call(watchMarkOverlapStoppedRpc, { coordinationKey: key });
    const finalState = await harness2.call<
      Parameters<typeof watchMarkVerifiedRpc.input.parse>[0],
      {
        coordinations: Array<{
          coordinationKey: string;
          phase: string;
          overlapStoppedObservedAt: string | null;
          verifiedAt: string | null;
        }>;
      }
    >(watchMarkVerifiedRpc, { coordinationKey: key });
    const coord = finalState.coordinations.find((c) => c.coordinationKey === key);

    const afterA = readReceiverSnapshot(dir2, "pa-sa");
    const afterB = readReceiverSnapshot(dir2, "pa-sb");
    recordEvidence({
      caseId: "CTRL-POST-REVOKE-LATE-ADVANCE",
      title: "撤权后迟到 overlap_stopped/verified 请求不得推进状态",
      status: coord?.phase,
      before: { sideA: beforeA, sideB: beforeB },
      after: { sideA: afterA, sideB: afterB },
    });

    assert.equal(coord?.phase, "both_confirmed");
    assert.equal(coord?.overlapStoppedObservedAt, null);
    assert.equal(coord?.verifiedAt, null);
    assert.equal(afterA.sha256, beforeA.sha256);
    assert.equal(afterB.sha256, beforeB.sha256);
  } finally {
    await harness2.cleanup();
  }
});

test("P1-01 对照-8a 证据换版后迟到 confirmReceiver：不得修改磁盘或结算 v2", async () => {
  // 8a) 证据换版 v1 -> v2 后，迟到 confirmReceiver 不得修改磁盘或结算 v2
  const dir1 = getCaseRootDir("late-confirm-after-v2");
  const harness1 = createRpcHarness(dir1, "h-lc");
  try {
    const auth = await harness1.call<
      Parameters<typeof watchConfigureAuthRpc.input.parse>[0],
      { auth: { watchGeneration: number } }
    >(watchConfigureAuthRpc, {
      enabled: true,
      hostId: "h-lc",
      assistantAgentId: "ast-lc",
      coordinationChannelMode: "isolated_mock_only",
    });
    const cf = await seedConflictViaRpc(harness1, "h-lc", "lc");
    const init = await harness1.call<
      Parameters<typeof watchConfirmCoordinationRpc.input.parse>[0],
      { status: string; coordination: { coordinationKey: string } | null }
    >(watchConfirmCoordinationRpc, {
      hostId: "h-lc",
      assistantAgentId: "ast-lc",
      conflictId: cf.conflictId,
      scopeKey: cf.scopeKey,
      evidenceVersion: cf.evidenceVersion,
      expectedWatchGeneration: auth.auth.watchGeneration,
      requestId: "req-lc-1",
    });
    const key = init.coordination!.coordinationKey;

    // 冲突更新为 v2
    await harness1.call(watchIngestObservationsRpc, {
      observations: [
        {
          eventId: "lc-a2",
          ingestOrigin: "isolated_fixture",
          hostId: "h-lc",
          sessionId: "lc-sa",
          matterKey: "lc-ma",
          repoRoot: "/synth/lc",
          title: "lc-甲",
          plannedEntrypoints: ["lc.entry"],
          ownModifiedHunks: [{ path: "src/lc.ts", lineStart: 1, lineEnd: 20 }],
          sourceSeq: 2,
          observedAt: new Date(Date.now() + 5000).toISOString(),
        },
      ],
    });

    const beforeA = readReceiverSnapshot(dir1, "lc-sa");
    const beforeB = readReceiverSnapshot(dir1, "lc-sb");

    await harness1.call(watchConfirmReceiverRpc, { sessionId: "lc-sa", coordinationKey: key });
    await harness1.call(watchConfirmReceiverRpc, { sessionId: "lc-sb", coordinationKey: key });
    const state = await harness1.call<
      Record<string, never>,
      { briefing: { settledConflicts: unknown[]; needsDecisionConflicts: unknown[] } }
    >(watchGetStateRpc, {});

    const afterA = readReceiverSnapshot(dir1, "lc-sa");
    const afterB = readReceiverSnapshot(dir1, "lc-sb");
    recordEvidence({
      caseId: "CTRL-LATE-CONFIRM-V2",
      title: "证据换版 v2 后迟到旧键 confirmReceiver 不得改写磁盘或结算 v2",
      status: {
        settledCount: state.briefing.settledConflicts.length,
        needsDecisionCount: state.briefing.needsDecisionConflicts.length,
      },
      before: { sideA: beforeA, sideB: beforeB },
      after: { sideA: afterA, sideB: afterB },
    });

    assert.equal(afterA.sha256, beforeA.sha256);
    assert.equal(afterB.sha256, beforeB.sha256);
    assert.equal(state.briefing.settledConflicts.length, 0);
    assert.equal(state.briefing.needsDecisionConflicts.length, 1);
  } finally {
    await harness1.cleanup();
  }
});

test("P1-01 对照-8b 通道降级与换助理对照：旧键 retry=true 均阻断且保持 [1,0]", async () => {
  // 8b) 缩通道权限（isolated_mock_only -> none）与换助理后，旧键 retry=true 均阻断
  const ctx = await setupPartialFailedPair(
    "auth-downgrade-retry",
    "h-dg",
    "ast-dg-1",
    "dg",
    "unknown_without_write",
  );
  try {
    const beforeA = readReceiverSnapshot(ctx.dir, "dg-sa");
    const beforeB = readReceiverSnapshot(ctx.dir, "dg-sb");

    // 通道降级为 none
    await ctx.harness.call(watchConfigureAuthRpc, {
      enabled: true,
      hostId: "h-dg",
      assistantAgentId: "ast-dg-1",
      coordinationChannelMode: "none",
    });
    const afterNoChannel = await ctx.harness.call<
      Parameters<typeof watchReconcileCoordinationRpc.input.parse>[0],
      { status: string }
    >(watchReconcileCoordinationRpc, {
      coordinationKey: ctx.key,
      retryFailedSidesOnly: true,
    });

    // 切换助理会话
    await ctx.harness.call(watchConfigureAuthRpc, {
      enabled: true,
      hostId: "h-dg",
      assistantAgentId: "ast-dg-2",
      coordinationChannelMode: "isolated_mock_only",
    });
    const afterSwitchAssistant = await ctx.harness.call<
      Parameters<typeof watchReconcileCoordinationRpc.input.parse>[0],
      { status: string }
    >(watchReconcileCoordinationRpc, {
      coordinationKey: ctx.key,
      retryFailedSidesOnly: true,
    });

    const afterA = readReceiverSnapshot(ctx.dir, "dg-sa");
    const afterB = readReceiverSnapshot(ctx.dir, "dg-sb");
    recordEvidence({
      caseId: "CTRL-CHANNEL-AND-ASSISTANT-CHANGE",
      title: "通道降级与切换助理后旧键 retry=true 均阻断且保持 [1,0]",
      status: {
        afterNoChannel: afterNoChannel.status,
        afterSwitchAssistant: afterSwitchAssistant.status,
      },
      before: { sideA: beforeA, sideB: beforeB },
      after: { sideA: afterA, sideB: afterB },
    });

    assert.ok(
      afterNoChannel.status === "blocked_no_channel" ||
        afterNoChannel.status === "blocked_generation_mismatch",
      `unexpected status after channel downgrade: ${afterNoChannel.status}`,
    );
    assert.equal(afterSwitchAssistant.status, "blocked_host_mismatch");
    assert.equal(afterA.recordCount, 1);
    assert.equal(afterB.recordCount, 0);
    assert.equal(afterA.sha256, beforeA.sha256);
    assert.equal(afterB.sha256, beforeB.sha256);
  } finally {
    await ctx.harness.cleanup();
  }
});

test("P1-01 正例：有效明确授权首次两端各 1 条、接收端双确认及五阶段递进正常", async () => {
  const dir = getCaseRootDir("positive-full-flow");
  const service = new ParallelSessionWatchService({
    stateFilePath: path.join(dir, "watch-state.json"),
    isolatedDataDir: dir,
    hostId: "h-pos",
    now: () => new Date("2026-12-25T10:00:00.000Z"),
  });

  const auth = service.configureAuthorization({
    enabled: true,
    hostId: "h-pos",
    assistantAgentId: "ast-pos",
    coordinationChannelMode: "isolated_mock_only",
  });
  service.ingestObservations([
    {
      eventId: "pos-a1",
      ingestOrigin: "isolated_fixture",
      hostId: "h-pos",
      sessionId: "pos-sa",
      matterKey: "pos-ma",
      repoRoot: "/synth/pos",
      title: "pos-甲",
      plannedEntrypoints: ["pos.entry"],
      sourceSeq: 1,
      observedAt: "2026-12-25T09:59:00.000Z",
    },
    {
      eventId: "pos-b1",
      ingestOrigin: "isolated_fixture",
      hostId: "h-pos",
      sessionId: "pos-sb",
      matterKey: "pos-mb",
      repoRoot: "/synth/pos",
      title: "pos-乙",
      plannedEntrypoints: ["pos.entry"],
      sourceSeq: 1,
      observedAt: "2026-12-25T09:59:05.000Z",
    },
  ]);

  const cf = service.getConflicts()[0]!;
  const beforeA = readReceiverSnapshot(dir, "pos-sa");
  const beforeB = readReceiverSnapshot(dir, "pos-sb");

  const delivered = await service.confirmCoordination({
    hostId: "h-pos",
    assistantAgentId: "ast-pos",
    conflictId: cf.conflictId,
    scopeKey: cf.scopeKey,
    evidenceVersion: cf.evidenceVersion,
    expectedWatchGeneration: auth.auth.watchGeneration,
    requestId: "req-pos-1",
  });
  assert.equal(delivered.status, "delivered");
  const key = delivered.coordination!.coordinationKey;

  const afterDeliverA = readReceiverSnapshot(dir, "pos-sa");
  const afterDeliverB = readReceiverSnapshot(dir, "pos-sb");
  assert.equal(afterDeliverA.recordCount, 1);
  assert.equal(afterDeliverB.recordCount, 1);

  // 未双确认前不能跳级 overlap_stopped
  service.recordOverlapStopped(key);
  assert.equal(service.getPublicState().coordinations[0]?.phase, "delivered");

  // 有效授权下双端确认 -> both_confirmed -> overlap_stopped -> verified
  service.confirmReceiverOnDisk("pos-sa", key);
  assert.equal(service.getPublicState().coordinations[0]?.phase, "delivered");
  service.confirmReceiverOnDisk("pos-sb", key);
  assert.equal(service.getPublicState().coordinations[0]?.phase, "both_confirmed");
  service.recordOverlapStopped(key);
  assert.equal(service.getPublicState().coordinations[0]?.phase, "overlap_stopped");
  service.recordCoordinationVerified(key);
  assert.equal(service.getPublicState().coordinations[0]?.phase, "verified");

  const afterConfirmA = readReceiverSnapshot(dir, "pos-sa");
  const afterConfirmB = readReceiverSnapshot(dir, "pos-sb");
  recordEvidence({
    caseId: "POS-FULL-FLOW",
    title: "有效明确授权首次两端各 1 条、双确认与五阶段正常递进",
    status: service.getPublicState().coordinations[0]?.phase,
    before: { sideA: beforeA, sideB: beforeB },
    after: { sideA: afterConfirmA, sideB: afterConfirmB },
  });

  assert.equal(afterConfirmA.recordCount, 1);
  assert.equal(afterConfirmB.recordCount, 1);
  assert.equal(
    (afterConfirmA.records[0] as { confirmedByReceiver: boolean }).confirmedByReceiver,
    true,
  );
  assert.equal(
    (afterConfirmB.records[0] as { confirmedByReceiver: boolean }).confirmedByReceiver,
    true,
  );
});
