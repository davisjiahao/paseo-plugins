import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ParallelSessionWatchService } from "../server/watch-service";
import type { WatchSessionObservationInput } from "../shared/watch-types";

const SANDBOX_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "yuguang-watch-w3-"));

test.after(() => {
  fs.rmSync(SANDBOX_ROOT, { recursive: true, force: true });
});

function makeSvc(name: string) {
  const dir = fs.mkdtempSync(path.join(SANDBOX_ROOT, `${name}-`));
  const service = new ParallelSessionWatchService({
    stateFilePath: path.join(dir, "watch-state.json"),
    isolatedDataDir: dir,
    hostId: "host-w3",
  });
  service.configureAuthorization({
    enabled: true,
    hostId: "host-w3",
    assistantAgentId: "assistant-w3",
    coordinationChannelMode: "isolated_mock_only",
  });
  return service;
}

function baseObs(
  overrides: Partial<WatchSessionObservationInput> & {
    eventId: string;
    sessionId: string;
    matterKey: string;
  },
): WatchSessionObservationInput {
  return {
    ingestOrigin: "isolated_fixture",
    hostId: "host-w3",
    repoRoot: "/iso/repo-shared",
    baseSha: "base-sha-1",
    title: overrides.matterKey,
    sessionStatus: "running",
    lifecycleStage: "running",
    observedAt: "2026-12-25T13:00:00.000Z",
    lastActivityAt: "2026-12-25T13:00:00.000Z",
    ...overrides,
  };
}

test("W3 负例对照：同仓不同模块、同基线继承差异、只读评审均不误报冲突", () => {
  const service = makeSvc("negatives");
  service.ingestObservations([
    baseObs({
      eventId: "e1",
      sessionId: "s-mod-a",
      matterKey: "m-mod-a",
      inheritedFiles: ["shared/common.ts"],
      ownModifiedHunks: [{ path: "modules/a/index.ts", lineStart: 1, lineEnd: 30 }],
    }),
    baseObs({
      eventId: "e2",
      sessionId: "s-mod-b",
      matterKey: "m-mod-b",
      inheritedFiles: ["shared/common.ts"],
      ownModifiedHunks: [{ path: "modules/b/index.ts", lineStart: 1, lineEnd: 30 }],
    }),
    baseObs({
      eventId: "e3",
      sessionId: "s-cr-readonly",
      matterKey: "m-cr-readonly",
      role: "reviewer",
      // 即使只读评审关注了同一文件，也绝不计作写者
      plannedFiles: ["modules/a/index.ts"],
      ownModifiedHunks: [{ path: "modules/a/index.ts", lineStart: 1, lineEnd: 30 }],
    }),
  ]);

  const active = service.getConflicts().filter((c) => c.riskLevel !== "parallel_safe");
  assert.equal(active.length, 0, "同仓不同模块、仅同基线继承差异与只读评审不得误报冲突");
});

test("W3 正例对照：同文件不同行 -> potential_overlap；同段双写 -> substantive_conflict", () => {
  const service = makeSvc("line-hunks");
  service.ingestObservations([
    baseObs({
      eventId: "l1",
      sessionId: "s-a",
      matterKey: "m-a",
      ownModifiedHunks: [{ path: "server/router.ts", lineStart: 10, lineEnd: 25 }],
      sourceSeq: 1,
    }),
    baseObs({
      eventId: "l2",
      sessionId: "s-b",
      matterKey: "m-b",
      ownModifiedHunks: [{ path: "server/router.ts", lineStart: 120, lineEnd: 145 }],
      sourceSeq: 1,
    }),
  ]);
  const c1 = service.getConflicts()[0]!;
  assert.equal(c1.riskLevel, "potential_overlap", "同文件不同代码段应判潜在重叠");
  assert.ok(c1.facts.length > 0 && c1.inference.length > 0, "需分别呈现依据与推断");

  // 稍后看后，若升级为同段双写 -> 自动升级为 substantive_conflict 并重新浮出待决策
  service.snoozeConflict(c1.conflictId);
  assert.equal(service.getPublicState().briefing.needsDecisionConflicts.length, 0);
  assert.equal(service.getPublicState().briefing.snoozedConflicts.length, 1);

  service.ingestObservations([
    baseObs({
      eventId: "l3",
      sessionId: "s-b",
      matterKey: "m-b",
      ownModifiedHunks: [{ path: "server/router.ts", lineStart: 20, lineEnd: 50 }],
      sourceSeq: 2,
      observedAt: "2026-12-25T13:05:00.000Z",
    }),
  ]);
  const afterEsc = service.getPublicState().briefing;
  assert.equal(afterEsc.needsDecisionConflicts.length, 1, "实质升级必须解除稍后看并再次提醒");
  assert.equal(afterEsc.needsDecisionConflicts[0]!.riskLevel, "substantive_conflict");
});

test("W3 正例对照：未跟踪文件碰撞、不同文件同一接口、高危重复发布、证据不足标未知", () => {
  // 1) 未跟踪文件同路径碰撞
  const svcUntracked = makeSvc("untracked");
  svcUntracked.ingestObservations([
    baseObs({ eventId: "u1", sessionId: "su1", matterKey: "mu1", untrackedFiles: ["docs/new-spec.md"] }),
    baseObs({ eventId: "u2", sessionId: "su2", matterKey: "mu2", untrackedFiles: ["docs/new-spec.md"] }),
  ]);
  assert.equal(svcUntracked.getConflicts()[0]?.riskLevel, "substantive_conflict");

  // 2) 不同文件但改动同一接口契约
  const svcIface = makeSvc("shared-interface");
  svcIface.ingestObservations([
    baseObs({
      eventId: "i1",
      sessionId: "si1",
      matterKey: "mi1",
      ownModifiedHunks: [{ path: "server/rpc-a.ts", lineStart: 1, lineEnd: 15 }],
      touchedInterfaces: ["rpc:assistant-lab.get-sidebar-summary"],
    }),
    baseObs({
      eventId: "i2",
      sessionId: "si2",
      matterKey: "mi2",
      ownModifiedHunks: [{ path: "client/sidebar-consumer.ts", lineStart: 1, lineEnd: 15 }],
      touchedInterfaces: ["rpc:assistant-lab.get-sidebar-summary"],
    }),
  ]);
  assert.equal(svcIface.getConflicts()[0]?.riskLevel, "substantive_conflict");

  // 3) 高危重复发布（同一目标）
  const svcDup = makeSvc("duplicate-release");
  svcDup.ingestObservations([
    baseObs({
      eventId: "d1",
      sessionId: "sd1",
      matterKey: "md1",
      repoRoot: "/iso/repo-1",
      plannedActions: [{ kind: "publish", target: "plugin:paseo-assistant-lab@0.2.0", summary: "发布插件 0.2.0" }],
    }),
    baseObs({
      eventId: "d2",
      sessionId: "sd2",
      matterKey: "md2",
      repoRoot: "/iso/repo-2",
      plannedActions: [{ kind: "publish", target: "plugin:paseo-assistant-lab@0.2.0", summary: "重复发布 0.2.0" }],
    }),
  ]);
  assert.equal(svcDup.getConflicts()[0]?.riskLevel, "high_risk_duplicate");

  // 4) 证据不足 -> unknown，绝不伪装可并行
  const svcUnknown = makeSvc("unknown-evidence");
  svcUnknown.ingestObservations([
    baseObs({
      eventId: "k1",
      sessionId: "sk1",
      matterKey: "mk1",
      repoRoot: undefined,
      evidenceSufficient: false,
      missingEvidenceReasons: ["未获取到工作区仓库根路径与差异基线"],
    }),
    baseObs({
      eventId: "k2",
      sessionId: "sk2",
      matterKey: "mk2",
      repoRoot: "/iso/repo-shared",
    }),
  ]);
  const unk = svcUnknown.getConflicts()[0];
  assert.ok(unk);
  assert.equal(unk!.riskLevel, "unknown");
  assert.ok(unk!.missingEvidence.length > 0);
});
