import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildCoordinationRequest,
  navigateToWatchSession,
  resolveCoordinationSendError,
  resolveCoordinationSendNotice,
  resolveBriefingWatermarkLabel,
  resolveCoordinationPhaseLabel,
  resolveWatchConflictStep,
} from "../client/watch-card-model";
import { watchConfirmCoordinationRpc } from "../shared/contracts";
import { ParallelSessionWatchService } from "../server/watch-service";

const SANDBOX_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "yuguang-watch-w4w5-"));

test.after(() => {
  fs.rmSync(SANDBOX_ROOT, { recursive: true, force: true });
});

function setupConflictPair(name: string, channelMode: "none" | "isolated_mock_only" = "isolated_mock_only") {
  const dir = fs.mkdtempSync(path.join(SANDBOX_ROOT, `${name}-`));
  const statePath = path.join(dir, "watch-state.json");
  const service = new ParallelSessionWatchService({
    stateFilePath: statePath,
    isolatedDataDir: dir,
    hostId: "host-w5",
  });
  service.configureAuthorization({
    enabled: true,
    hostId: "host-w5",
    assistantAgentId: "assistant-w5",
    coordinationChannelMode: channelMode,
  });
  service.ingestObservations([
    {
      eventId: "a1",
      ingestOrigin: "isolated_fixture",
      hostId: "host-w5",
      sessionId: "sess-route",
      matterKey: "m-route",
      repoRoot: "/iso/paseo-plugins",
      baseSha: "sha-1",
      title: "会话路由",
      plannedEntrypoints: ["sidebar.assistantCard.onPress"],
      plannedFiles: ["sidebar/entry.tsx"],
      sourceSeq: 1,
      observedAt: "2026-12-25T14:00:00.000Z",
    },
    {
      eventId: "b1",
      ingestOrigin: "isolated_fixture",
      hostId: "host-w5",
      sessionId: "sess-yuguang",
      matterKey: "m-yuguang",
      repoRoot: "/iso/paseo-plugins",
      baseSha: "sha-1",
      title: "余光摘要",
      plannedEntrypoints: ["sidebar.assistantCard.onPress"],
      plannedFiles: ["sidebar/entry.tsx"],
      sourceSeq: 1,
      observedAt: "2026-12-25T14:00:05.000Z",
    },
  ]);
  const conflict = service.getConflicts()[0]!;
  return { dir, statePath, service, conflict };
}

test("W4: 长冲突标识完整保留，同一毫秒的两次确认有独立短请求号", (t) => {
  t.mock.method(Date, "now", () => 1798267927478);
  const hostId = "qa-watch-release-host";
  const input = {
    hostId,
    assistantAgentId: "assistant",
    conflictId: `conflict::${hostId}::matter::${hostId}::fx-route-matter::matter::${hostId}::fx-summary-matter`,
    scopeKey: "code:repo:entry",
    evidenceVersion: 1,
    expectedWatchGeneration: 2,
  };
  const schema = watchConfirmCoordinationRpc.input;
  const first = buildCoordinationRequest(input);
  assert.equal(schema.safeParse({ ...input, requestId: "x".repeat(128) }).success, true);
  assert.equal(schema.safeParse({ ...input, requestId: "x".repeat(129) }).success, false);
  assert.deepEqual(schema.parse(first), { ...input, requestId: first.requestId });
  assert.notEqual(buildCoordinationRequest(input).requestId, first.requestId);
});

test("W4: 发送提示区分校验拒绝、送达不明与业务拦截，不显示内部错误", () => {
  const raw = 'Request failed: [{"code":"too_big","maximum":128,"path":["requestId"]}]';
  assert.match(resolveCoordinationSendError(new Error(raw)), /未发送.*请求号/);
  for (const err of [new Error("socket closed"), "handler_error", raw.replace("requestId", "other")]) {
    const message = resolveCoordinationSendError(err);
    assert.match(message, /无法确认.*送达.*重发/);
    assert.doesNotMatch(message, /socket|handler_error|too_big|未发送/);
  }
  const message = "internal details";
  assert.match(resolveCoordinationSendNotice({ status: "blocked_stale_evidence", message }), /未发送.*预览/);
  assert.match(resolveCoordinationSendNotice({ status: "blocked_revoked", message }), /未发送.*授权/);
  assert.match(resolveCoordinationSendNotice({ status: "receipt_unknown", message }), /回执.*核对/);
  assert.match(resolveCoordinationSendNotice({ status: "partial_failed", message }), /失败.*核对/);
  assert.equal(resolveCoordinationSendNotice({ status: "delivered", message }), message);
});

test("W4: 卡片交互状态机、阶段语义标签、水位提示与原会话导航（可用 vs SDK 缺口降级）", () => {
  const { service, conflict } = setupConflictPair("w4-model", "none");
  const pub = service.getPublicState();

  assert.equal(resolveWatchConflictStep(conflict, "intro"), "intro");
  assert.equal(resolveWatchConflictStep(conflict, "plan"), "plan");
  assert.equal(resolveWatchConflictStep(conflict, "later"), "later");

  assert.match(resolveBriefingWatermarkLabel(pub.briefing), /首次/);
  const viewed = service.markBriefingViewed();
  assert.match(resolveBriefingWatermarkLabel(viewed), /上次查看/);

  assert.notEqual(
    resolveCoordinationPhaseLabel("both_confirmed"),
    resolveCoordinationPhaseLabel("overlap_stopped"),
  );
  assert.notEqual(
    resolveCoordinationPhaseLabel("overlap_stopped"),
    resolveCoordinationPhaseLabel("verified"),
  );

  // 原会话导航可用时精准调用 openAgent
  const opened: Array<{ readonly agentId: string; readonly serverId?: string }> = [];
  const okNav = navigateToWatchSession({
    currentHostId: "host-w5",
    targetHostId: "host-w5",
    targetSessionId: "sess-route",
    targetShortTitle: "会话路由",
    navigation: { openAgent: (x) => opened.push(x) },
  });
  assert.equal(okNav.ok, true);
  assert.equal(okNav.reason, "navigated");
  assert.deepEqual(opened, [{ agentId: "sess-route", serverId: "host-w5" }]);

  // 时间线卡片无 navigation 时明确提示缺口而不报错
  const gapNav = navigateToWatchSession({
    currentHostId: "host-w5",
    targetHostId: "host-w5",
    targetSessionId: "sess-route",
    targetShortTitle: "会话路由",
    navigation: null,
  });
  assert.equal(gapNav.ok, false);
  assert.equal(gapNav.reason, "navigation_unavailable");
  assert.match(gapNav.hint, /sess-route/);

  // 异宿主拒绝跳转
  let mismatchCalled = 0;
  const mismatchNav = navigateToWatchSession({
    currentHostId: "host-w5",
    targetHostId: "host-other",
    targetSessionId: "sess-route",
    targetShortTitle: "会话路由",
    navigation: {
      openAgent: () => {
        mismatchCalled += 1;
      },
    },
  });
  assert.equal(mismatchNav.ok, false);
  assert.equal(mismatchNav.reason, "host_mismatch");
  assert.equal(mismatchCalled, 0);
});

test("W5.1: 无通道、错版、变更、撤销均严格止步零写入", async () => {
  // 1) 无通道权限 -> 只给建议，零写
  const noChan = setupConflictPair("no-channel", "none");
  assert.equal(noChan.service.getPublicState().briefing.channelAvailable, false);
  const resNoChan = await noChan.service.confirmCoordination({
    hostId: "host-w5",
    assistantAgentId: "assistant-w5",
    conflictId: noChan.conflict.conflictId,
    scopeKey: noChan.conflict.scopeKey,
    evidenceVersion: noChan.conflict.evidenceVersion,
    expectedWatchGeneration: noChan.service.getPublicState().auth.watchGeneration,
    requestId: "req-no-chan",
  });
  assert.equal(resNoChan.status, "blocked_no_channel");
  assert.equal(noChan.service.readReceiverRecordsFromDisk("sess-route").length, 0);
  assert.equal(noChan.service.readReceiverRecordsFromDisk("sess-yuguang").length, 0);

  // 2) 错版 evidenceVersion / 变更后版本升级 / 撤销后代次变化 -> 全部零写
  const { service, conflict } = setupConflictPair("guards");
  const gen = service.getPublicState().auth.watchGeneration;

  const resWrongVer = await service.confirmCoordination({
    hostId: "host-w5",
    assistantAgentId: "assistant-w5",
    conflictId: conflict.conflictId,
    scopeKey: conflict.scopeKey,
    evidenceVersion: conflict.evidenceVersion + 99,
    expectedWatchGeneration: gen,
    requestId: "req-wrong-ver",
  });
  assert.equal(resWrongVer.status, "blocked_stale_evidence");

  // 新改动到来导致冲突升级（版本变更），旧确认立即阻断
  service.ingestObservations([
    {
      eventId: "b2-change",
      ingestOrigin: "isolated_fixture",
      hostId: "host-w5",
      sessionId: "sess-yuguang",
      matterKey: "m-yuguang",
      repoRoot: "/iso/paseo-plugins",
      baseSha: "sha-1",
      title: "余光摘要",
      ownModifiedHunks: [{ path: "sidebar/entry.tsx", lineStart: 1, lineEnd: 40 }],
      touchedEntrypoints: ["sidebar.assistantCard.onPress"],
      sourceSeq: 2,
      observedAt: "2026-12-25T14:02:00.000Z",
    },
    {
      eventId: "a2-change",
      ingestOrigin: "isolated_fixture",
      hostId: "host-w5",
      sessionId: "sess-route",
      matterKey: "m-route",
      repoRoot: "/iso/paseo-plugins",
      baseSha: "sha-1",
      title: "会话路由",
      ownModifiedHunks: [{ path: "sidebar/entry.tsx", lineStart: 10, lineEnd: 35 }],
      touchedEntrypoints: ["sidebar.assistantCard.onPress"],
      sourceSeq: 2,
      observedAt: "2026-12-25T14:02:05.000Z",
    },
  ]);
  const resStale = await service.confirmCoordination({
    hostId: "host-w5",
    assistantAgentId: "assistant-w5",
    conflictId: conflict.conflictId,
    scopeKey: conflict.scopeKey,
    evidenceVersion: conflict.evidenceVersion,
    expectedWatchGeneration: gen,
    requestId: "req-stale",
  });
  assert.equal(resStale.status, "blocked_scope_mismatch");

  // 撤销授权 -> 零写
  const latestConflict = service.getConflicts()[0]!;
  service.revokeAuthorization();
  const resRevoked = await service.confirmCoordination({
    hostId: "host-w5",
    assistantAgentId: "assistant-w5",
    conflictId: latestConflict.conflictId,
    scopeKey: latestConflict.scopeKey,
    evidenceVersion: latestConflict.evidenceVersion,
    expectedWatchGeneration: gen,
    requestId: "req-revoked",
  });
  assert.equal(resRevoked.status, "blocked_revoked");
  assert.equal(service.readReceiverRecordsFromDisk("sess-route").length, 0);
  assert.equal(service.readReceiverRecordsFromDisk("sess-yuguang").length, 0);
});

test("W5.2: 不同请求号并发点击 + 进程重启重放均严格每方只写 1 次", async () => {
  const { dir, statePath, service, conflict } = setupConflictPair("concurrency-restart");
  const gen = service.getPublicState().auth.watchGeneration;

  // 并发 3 个不同 requestId 同时确认同一分工
  const [r1, r2, r3] = await Promise.all([
    service.confirmCoordination({
      hostId: "host-w5",
      assistantAgentId: "assistant-w5",
      conflictId: conflict.conflictId,
      scopeKey: conflict.scopeKey,
      evidenceVersion: conflict.evidenceVersion,
      expectedWatchGeneration: gen,
      requestId: "req-concurrent-A",
    }),
    service.confirmCoordination({
      hostId: "host-w5",
      assistantAgentId: "assistant-w5",
      conflictId: conflict.conflictId,
      scopeKey: conflict.scopeKey,
      evidenceVersion: conflict.evidenceVersion,
      expectedWatchGeneration: gen,
      requestId: "req-concurrent-B",
    }),
    service.confirmCoordination({
      hostId: "host-w5",
      assistantAgentId: "assistant-w5",
      conflictId: conflict.conflictId,
      scopeKey: conflict.scopeKey,
      evidenceVersion: conflict.evidenceVersion,
      expectedWatchGeneration: gen,
      requestId: "req-concurrent-C",
    }),
  ]);

  const statuses = [r1.status, r2.status, r3.status];
  assert.equal(statuses.filter((s) => s === "delivered").length, 1);
  assert.equal(statuses.filter((s) => s === "deduplicated").length, 2);

  // 重启进程并以第 4 个 requestId 重放
  const restarted = new ParallelSessionWatchService({
    stateFilePath: statePath,
    isolatedDataDir: dir,
    hostId: "host-w5",
  });
  const r4 = await restarted.confirmCoordination({
    hostId: "host-w5",
    assistantAgentId: "assistant-w5",
    conflictId: conflict.conflictId,
    scopeKey: conflict.scopeKey,
    evidenceVersion: conflict.evidenceVersion,
    expectedWatchGeneration: gen,
    requestId: "req-after-restart-D",
  });
  assert.equal(r4.status, "deduplicated");

  // 独立接收端磁盘读回：双方各恰 1 条记录
  assert.equal(restarted.readReceiverRecordsFromDisk("sess-route").length, 1);
  assert.equal(restarted.readReceiverRecordsFromDisk("sess-yuguang").length, 1);
});

test("W5.3a: 写后回执丢失，只读核对恢复送达且不重发", async () => {
  const unkCase = setupConflictPair("unknown-after-write");
  const gen1 = unkCase.service.getPublicState().auth.watchGeneration;
  const unkRes = await unkCase.service.confirmCoordination({
    hostId: "host-w5",
    assistantAgentId: "assistant-w5",
    conflictId: unkCase.conflict.conflictId,
    scopeKey: unkCase.conflict.scopeKey,
    evidenceVersion: unkCase.conflict.evidenceVersion,
    expectedWatchGeneration: gen1,
    requestId: "req-unk-1",
    simulateReceiverBehavior: {
      "sess-route": "ok",
      "sess-yuguang": "unknown_after_write",
    },
  });
  assert.equal(unkRes.status, "receipt_unknown");
  const coordKey1 = unkRes.coordination!.coordinationKey;
  assert.equal(unkRes.coordination!.sides["sess-yuguang"]!.status, "receipt_unknown");

  const route = unkCase.service.readReceiverRecordsFromDisk("sess-route");
  const yuguang = unkCase.service.readReceiverRecordsFromDisk("sess-yuguang");
  assert.equal(route.length, 1);
  assert.equal(yuguang.length, 1);
  const rec1 = await unkCase.service.reconcileCoordination(coordKey1, false);
  assert.equal(rec1.status, "delivered");
  assert.equal(rec1.coordination!.sides["sess-yuguang"]!.readBackVerified, true);
  assert.deepEqual(unkCase.service.readReceiverRecordsFromDisk("sess-route"), route);
  assert.deepEqual(unkCase.service.readReceiverRecordsFromDisk("sess-yuguang"), yuguang);
});

test("W5.3b: 单边失败后只读核对，显式请求重试也不补发", async () => {
  const failCase = setupConflictPair("unilateral-fail");
  const gen2 = failCase.service.getPublicState().auth.watchGeneration;
  const failRes = await failCase.service.confirmCoordination({
    hostId: "host-w5",
    assistantAgentId: "assistant-w5",
    conflictId: failCase.conflict.conflictId,
    scopeKey: failCase.conflict.scopeKey,
    evidenceVersion: failCase.conflict.evidenceVersion,
    expectedWatchGeneration: gen2,
    requestId: "req-fail-1",
    simulateReceiverBehavior: {
      "sess-route": "ok",
      "sess-yuguang": "fail",
    },
  });
  assert.equal(failRes.status, "partial_failed");
  const coordKey2 = failRes.coordination!.coordinationKey;
  const delivered = failCase.service.readReceiverRecordsFromDisk("sess-route");
  assert.equal(delivered.length, 1);
  assert.equal(failCase.service.readReceiverRecordsFromDisk("sess-yuguang").length, 0);

  for (const retry of [false, true]) {
    const checked = await failCase.service.reconcileCoordination(coordKey2, retry);
    assert.equal(checked.status, "partial_failed");
    assert.equal(checked.coordination!.phase, "partial_failed");
    assert.equal(checked.coordination!.sides["sess-yuguang"]!.status, "failed");
    assert.deepEqual(failCase.service.readReceiverRecordsFromDisk("sess-route"), delivered);
    assert.deepEqual(failCase.service.readReceiverRecordsFromDisk("sess-yuguang"), []);
  }
});

test("W5.3c: 正常送达后按双方确认、停止重叠、验收的顺序推进，不能跳级", async () => {
  const { service, conflict } = setupConflictPair("normal-progression");
  const sent = await service.confirmCoordination({
    hostId: "host-w5",
    assistantAgentId: "assistant-w5",
    conflictId: conflict.conflictId,
    scopeKey: conflict.scopeKey,
    evidenceVersion: conflict.evidenceVersion,
    expectedWatchGeneration: service.getPublicState().auth.watchGeneration,
    requestId: "req-normal-1",
  });
  assert.equal(sent.status, "delivered");
  const key = sent.coordination!.coordinationKey;
  const phase = () =>
    service.getPublicState().coordinations.find((c) => c.coordinationKey === key)?.phase;
  assert.equal(phase(), "delivered");
  service.recordOverlapStopped(key);
  assert.equal(phase(), "delivered");
  service.confirmReceiverOnDisk("sess-route", key);
  assert.equal(phase(), "delivered");
  service.recordOverlapStopped(key);
  assert.equal(phase(), "delivered");

  service.confirmReceiverOnDisk("sess-yuguang", key);
  assert.equal(phase(), "both_confirmed");
  service.recordCoordinationVerified(key);
  assert.equal(phase(), "both_confirmed");
  service.recordOverlapStopped(key);
  assert.equal(phase(), "overlap_stopped");
  service.recordCoordinationVerified(key);
  assert.equal(phase(), "verified");
  for (const id of ["sess-route", "sess-yuguang"]) {
    const records = service.readReceiverRecordsFromDisk(id);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.confirmedByReceiver, true);
  }
});
