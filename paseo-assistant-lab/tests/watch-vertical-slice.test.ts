import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ParallelSessionWatchService } from "../server/watch-service";

const SANDBOX_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "yuguang-watch-slice1-"));

test.after(() => {
  fs.rmSync(SANDBOX_ROOT, { recursive: true, force: true });
});

function makeIsolatedService(name: string, now?: () => Date) {
  const dir = fs.mkdtempSync(path.join(SANDBOX_ROOT, `${name}-`));
  const service = new ParallelSessionWatchService({
    stateFilePath: path.join(dir, "state.json"),
    isolatedDataDir: dir,
    hostId: "isolated-host-a",
    now,
  });
  service.configureAuthorization({
    enabled: true,
    hostId: "isolated-host-a",
    assistantAgentId: "assistant-main",
    assistantWorkspaceId: "wks-assistant",
    coordinationChannelMode: "isolated_mock_only",
  });
  return { dir, service };
}

function parentChildMatterAtAge(ageMs: number) {
  const childActivityAt = "2026-12-25T10:01:00.000Z";
  // 服务在摄入观测时计算过期状态，每次用相同的观测和独立的时钟。
  const { service } = makeIsolatedService("parent-idle-child-running", () =>
    new Date(Date.parse(childActivityAt) + ageMs),
  );
  const res = service.ingestObservations([
    {
      eventId: "ev-parent-1",
      ingestOrigin: "sdk_hook",
      hostId: "isolated-host-a",
      sessionId: "sess-parent",
      workspaceId: "wks-1",
      matterKey: "matter-export-fix",
      repoRoot: "/isolated/repos/paperboat",
      baseSha: "abc111",
      title: "修复 PDF 导出空白页",
      manualTitle: "PDF 空白页修复",
      goal: "定位并修复 v1.9 空白页导出回归",
      completedSummary: "已复现问题并拆出排查子会话",
      sessionStatus: "idle",
      lifecycleStage: "dev_done_pending_qa",
      nextStep: "等待子会话完成复测",
      sourceSeq: 1,
      observedAt: "2026-12-25T10:00:00.000Z",
      lastActivityAt: "2026-12-25T10:00:00.000Z",
      connectivity: "online",
      evidenceSufficient: true,
      role: "lead",
      isOrdinaryChat: false,
      missingEvidenceReasons: [],
      plannedFiles: [],
      plannedEntrypoints: [],
      plannedInterfaces: [],
      dependencies: [],
      inheritedFiles: [],
      ownModifiedHunks: [],
      untrackedFiles: [],
      touchedEntrypoints: [],
      touchedInterfaces: [],
      plannedActions: [],
      extraEvidence: [],
    },
    {
      eventId: "ev-child-1",
      ingestOrigin: "sdk_hook",
      hostId: "isolated-host-a",
      sessionId: "sess-child-retest",
      workspaceId: "wks-1",
      parentAgentId: "sess-parent",
      repoRoot: "/isolated/repos/paperboat",
      baseSha: "abc111",
      title: "[qa] 正在执行 v1.9 回归复测（进度 2/4）",
      goal: "执行回归复测",
      sessionStatus: "running",
      lifecycleStage: "running",
      nextStep: "回传复测报告",
      sourceSeq: 2,
      observedAt: childActivityAt,
      lastActivityAt: childActivityAt,
      connectivity: "online",
      evidenceSufficient: true,
      role: "writer",
      isOrdinaryChat: false,
      missingEvidenceReasons: [],
      plannedFiles: [],
      plannedEntrypoints: [],
      plannedInterfaces: [],
      dependencies: [],
      inheritedFiles: [],
      ownModifiedHunks: [],
      untrackedFiles: [],
      touchedEntrypoints: [],
      touchedInterfaces: [],
      plannedActions: [],
      extraEvidence: [],
    },
  ]);

  assert.equal(res.ingestedCount, 2);
  const matters = service.getMatters();
  assert.equal(matters.length, 1, "父子会话应归入同一事项，不得重复计数");
  return matters[0]!;
}

test("Slice 1.1: 父空闲子运行不误报完成、不重复计数且保持短标题稳定", () => {
  const matter = parentChildMatterAtAge(0);
  assert.equal(matter.stage, "running", "父空闲子运行时绝不能误报完成");
  assert.equal(matter.parentIdleChildRunning, true);
  assert.equal(matter.shortTitle, "PDF 空白页修复", "手动命名短标题应稳定优先");
  assert.deepEqual(matter.activeSubagentIds, ["sess-child-retest"]);
});

test("Slice 1.1: 以子会话最后活动为准，超过 30 分钟才标记过期", () => {
  const thresholdMs = 30 * 60 * 1000;
  assert.equal(parentChildMatterAtAge(thresholdMs - 1).stage, "running");
  assert.equal(parentChildMatterAtAge(thresholdMs).stage, "running");
  const expired = parentChildMatterAtAge(thresholdMs + 1);
  assert.equal(expired.stage, "unknown_stale");
  assert.equal(expired.connectivity, "stale");
});

test("Slice 1.2: 同标题异项/异仓不误合并，且同名文件异仓判为可并行", () => {
  const { service } = makeIsolatedService("same-title-diff-matters");
  service.ingestObservations([
    {
      eventId: "ev-alpha-1",
      ingestOrigin: "isolated_fixture",
      hostId: "isolated-host-a",
      sessionId: "sess-alpha",
      workspaceId: "wks-alpha",
      repoRoot: "/isolated/repos/repo-alpha",
      baseSha: "sha-a",
      title: "侧栏入口改造",
      goal: "在 repo-alpha 调整侧栏入口",
      sessionStatus: "running",
      lifecycleStage: "running",
      sourceSeq: 1,
      observedAt: "2026-12-25T10:02:00.000Z",
      lastActivityAt: "2026-12-25T10:02:00.000Z",
      connectivity: "online",
      evidenceSufficient: true,
      role: "writer",
      isOrdinaryChat: false,
      missingEvidenceReasons: [],
      plannedFiles: ["src/sidebar.ts"],
      plannedEntrypoints: ["sidebar.click"],
      plannedInterfaces: [],
      dependencies: [],
      inheritedFiles: [],
      ownModifiedHunks: [{ path: "src/sidebar.ts", lineStart: 10, lineEnd: 40 }],
      untrackedFiles: [],
      touchedEntrypoints: ["sidebar.click"],
      touchedInterfaces: [],
      plannedActions: [],
      extraEvidence: [],
    },
    {
      eventId: "ev-beta-1",
      ingestOrigin: "isolated_fixture",
      hostId: "isolated-host-a",
      sessionId: "sess-beta",
      workspaceId: "wks-beta",
      repoRoot: "/isolated/repos/repo-beta",
      baseSha: "sha-b",
      title: "侧栏入口改造",
      goal: "在 repo-beta 调整侧栏入口",
      sessionStatus: "running",
      lifecycleStage: "running",
      sourceSeq: 1,
      observedAt: "2026-12-25T10:02:30.000Z",
      lastActivityAt: "2026-12-25T10:02:30.000Z",
      connectivity: "online",
      evidenceSufficient: true,
      role: "writer",
      isOrdinaryChat: false,
      missingEvidenceReasons: [],
      plannedFiles: ["src/sidebar.ts"],
      plannedEntrypoints: ["sidebar.click"],
      plannedInterfaces: [],
      dependencies: [],
      inheritedFiles: [],
      ownModifiedHunks: [{ path: "src/sidebar.ts", lineStart: 10, lineEnd: 40 }],
      untrackedFiles: [],
      touchedEntrypoints: ["sidebar.click"],
      touchedInterfaces: [],
      plannedActions: [],
      extraEvidence: [],
    },
  ]);

  const matters = service.getMatters();
  assert.equal(matters.length, 2, "同标题异仓会话必须保持为 2 个独立事项");
  const conflicts = service.getConflicts();
  assert.equal(
    conflicts.filter((c) => c.riskLevel !== "parallel_safe").length,
    0,
    "同名文件位于不同仓库时不得误报冲突",
  );
});

test("Slice 1.3 + 1.4: 同根多事独立计数、协调确认与独立盘读回、及已协调后再次冲突重开告警", async () => {
  const { service } = makeIsolatedService("same-root-reconflict");

  // 1) 同根两个独立事项，计划接管同一侧栏点击入口 -> 潜在重叠
  service.ingestObservations([
    {
      eventId: "ev-router-1",
      ingestOrigin: "isolated_fixture",
      hostId: "isolated-host-a",
      sessionId: "sess-router",
      workspaceId: "wks-router",
      matterKey: "matter-session-router",
      repoRoot: "/isolated/repos/paseo-plugins",
      worktreePath: "/isolated/wt/router",
      baseSha: "base-001",
      title: "会话路由接入",
      goal: "负责个人助理侧栏点击与路由",
      sessionStatus: "running",
      lifecycleStage: "running",
      sourceSeq: 1,
      observedAt: "2026-12-25T10:05:00.000Z",
      lastActivityAt: "2026-12-25T10:05:00.000Z",
      connectivity: "online",
      evidenceSufficient: true,
      role: "writer",
      isOrdinaryChat: false,
      missingEvidenceReasons: [],
      plannedFiles: ["paseo-multi-repo/client/sidebar/PersonalAssistantSection.tsx"],
      plannedEntrypoints: ["sidebar.assistantCard.onPress"],
      plannedInterfaces: ["assistant-lab.get-sidebar-summary"],
      dependencies: [],
      inheritedFiles: [],
      ownModifiedHunks: [],
      untrackedFiles: [],
      touchedEntrypoints: [],
      touchedInterfaces: [],
      plannedActions: [],
      extraEvidence: [],
    },
    {
      eventId: "ev-summary-1",
      ingestOrigin: "isolated_fixture",
      hostId: "isolated-host-a",
      sessionId: "sess-summary",
      workspaceId: "wks-summary",
      matterKey: "matter-yuguang-summary",
      repoRoot: "/isolated/repos/paseo-plugins",
      worktreePath: "/isolated/wt/summary",
      baseSha: "base-001",
      title: "余光摘要与测试",
      goal: "提供侧栏只读摘要和单测，计划改侧栏点击处理",
      sessionStatus: "running",
      lifecycleStage: "running",
      sourceSeq: 1,
      observedAt: "2026-12-25T10:05:10.000Z",
      lastActivityAt: "2026-12-25T10:05:10.000Z",
      connectivity: "online",
      evidenceSufficient: true,
      role: "writer",
      isOrdinaryChat: false,
      missingEvidenceReasons: [],
      plannedFiles: ["paseo-multi-repo/client/sidebar/PersonalAssistantSection.tsx"],
      plannedEntrypoints: ["sidebar.assistantCard.onPress"],
      plannedInterfaces: ["assistant-lab.get-sidebar-summary"],
      dependencies: [],
      inheritedFiles: [],
      ownModifiedHunks: [],
      untrackedFiles: [],
      touchedEntrypoints: [],
      touchedInterfaces: [],
      plannedActions: [],
      extraEvidence: [],
    },
  ]);

  assert.equal(service.getMatters().length, 2, "同根多事必须保持 2 个独立事项");
  const initialConflicts = service.getConflicts();
  assert.equal(initialConflicts.length, 1);
  const conflict = initialConflicts[0]!;
  assert.equal(conflict.riskLevel, "potential_overlap");

  // 2) 单次确认后向两个隔离模拟接收端发送并真实读回
  const authGen = service.getPublicState().auth.watchGeneration;
  const coordRes = await service.confirmCoordination({
    hostId: "isolated-host-a",
    assistantAgentId: "assistant-main",
    conflictId: conflict.conflictId,
    scopeKey: conflict.scopeKey,
    evidenceVersion: conflict.evidenceVersion,
    expectedWatchGeneration: authGen,
    requestId: "req-slice-1",
  });
  assert.equal(coordRes.status, "delivered");
  assert.ok(coordRes.coordination);
  const coordKey = coordRes.coordination.coordinationKey;

  // 从双方独立接收端磁盘读回校验，各恰有 1 条记录
  const routerDisk = service.readReceiverRecordsFromDisk("sess-router");
  const summaryDisk = service.readReceiverRecordsFromDisk("sess-summary");
  assert.equal(routerDisk.length, 1);
  assert.equal(summaryDisk.length, 1);
  assert.equal(routerDisk[0]!.coordinationKey, coordKey);
  assert.equal(summaryDisk[0]!.coordinationKey, coordKey);

  // 3) 双方分别在独立接收端确认后进入 both_confirmed（尚未等于 overlap_stopped / verified）
  service.confirmReceiverOnDisk("sess-router", coordKey);
  const afterBoth = service.confirmReceiverOnDisk("sess-summary", coordKey);
  const settledCoord = afterBoth.coordinations.find((c) => c.coordinationKey === coordKey);
  assert.equal(settledCoord?.phase, "both_confirmed", "双方确认不等于已停止重叠或已验收");
  assert.equal(settledCoord?.overlapStoppedObservedAt, null);
  assert.equal(settledCoord?.verifiedAt, null);
  assert.equal(afterBoth.briefing.needsDecisionConflicts.length, 0, "已确认分工后从待决策收起");
  assert.equal(afterBoth.briefing.settledConflicts.length, 1);

  // 标记上次查看水位
  service.markBriefingViewed();

  // 4) 已协调后非保留方再次修改同一受保护入口文件同段 -> 触发实质冲突并重新提醒
  const nonOwnerId = conflict.suggestion.otherSessionId;
  service.ingestObservations([
    {
      eventId: "ev-reconflict-write",
      ingestOrigin: "isolated_fixture",
      hostId: "isolated-host-a",
      sessionId: nonOwnerId,
      workspaceId: nonOwnerId === "sess-summary" ? "wks-summary" : "wks-router",
      matterKey: nonOwnerId === "sess-summary" ? "matter-yuguang-summary" : "matter-session-router",
      repoRoot: "/isolated/repos/paseo-plugins",
      worktreePath: nonOwnerId === "sess-summary" ? "/isolated/wt/summary" : "/isolated/wt/router",
      baseSha: "base-001",
      title: "余光摘要与测试",
      goal: "再次改动侧栏点击处理",
      sessionStatus: "running",
      lifecycleStage: "running",
      sourceSeq: 2,
      observedAt: "2026-12-25T10:15:00.000Z",
      lastActivityAt: "2026-12-25T10:15:00.000Z",
      connectivity: "online",
      evidenceSufficient: true,
      role: "writer",
      isOrdinaryChat: false,
      missingEvidenceReasons: [],
      plannedFiles: ["paseo-multi-repo/client/sidebar/PersonalAssistantSection.tsx"],
      plannedEntrypoints: ["sidebar.assistantCard.onPress"],
      plannedInterfaces: ["assistant-lab.get-sidebar-summary"],
      dependencies: [],
      inheritedFiles: [],
      ownModifiedHunks: [
        {
          path: "paseo-multi-repo/client/sidebar/PersonalAssistantSection.tsx",
          lineStart: 42,
          lineEnd: 68,
        },
      ],
      untrackedFiles: [],
      touchedEntrypoints: ["sidebar.assistantCard.onPress"],
      touchedInterfaces: ["assistant-lab.get-sidebar-summary"],
      plannedActions: [],
      extraEvidence: [],
    },
  ]);

  const afterReconflict = service.getPublicState();
  assert.equal(
    afterReconflict.briefing.needsDecisionConflicts.length,
    1,
    "已协调后再次冲突必须重新浮出待决策",
  );
  const reconf = afterReconflict.briefing.needsDecisionConflicts[0]!;
  assert.equal(reconf.riskLevel, "substantive_conflict");
  assert.equal(reconf.reconflictAfterSettlement, true);
  assert.ok(
    reconf.evidenceVersion > conflict.evidenceVersion,
    "再次冲突必须递增 evidenceVersion，令旧确认失效",
  );
});
