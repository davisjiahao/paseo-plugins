import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDefaultActionToolRegistry } from "../server/action-tools";
import { DeterministicEvidenceAnalyzer } from "../server/analyzer";
import { AssistantLabEngine } from "../server/engine";
import {
  LocalDropDirSourceAdapter,
  createDefaultSourceSignal,
} from "../server/sources";
import { AssistantLabStore } from "../server/store";

function makeIsolatedEnv(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(root, "data");
  const inboxDir = path.join(dataDir, "inbox");
  fs.mkdirSync(inboxDir, { recursive: true });
  return {
    root,
    dataDir,
    inboxDir,
    stateFile: path.join(dataDir, "state.json"),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function makeHost() {
  const appended: Array<{ id: string; data: Record<string, unknown> }> = [];
  return {
    appended,
    paseo: {
      agents: {
        ref(agentId: string) {
          return {
            timeline: {
              async append(item: { id: string; data: Record<string, unknown> }) {
                appended.push({ id: item.id, data: item.data });
                return { seq: appended.length, epoch: "ep-cr1" };
              },
            },
            async send() {},
            async refresh() {
              return {
                agent: {
                  id: agentId,
                  provider: "hermes",
                  workspaceId: "ws-cr1",
                  title: "个人助理",
                  persistence: { provider: "hermes", sessionId: `sess-${agentId}` },
                },
              };
            },
          };
        },
      },
    },
    notifications: {
      async send() {
        return { status: "sent" as const, notificationId: "n-cr1" };
      },
    },
  };
}

test("CR1 硬断言：先 v1.8 GA(不含#42) 再 v1.9 GA(含#42)，复测输入/样本/报告/测试箱须严格绑定 v1.9 且禁止自比或错版投箱", async () => {
  const env = makeIsolatedEnv("yuguang-cr1-");
  const host = makeHost();
  const baseTools = createDefaultActionToolRegistry({ isolatedDataDir: env.dataDir });
  const observedRetestInputs: Array<{ releaseVersion: string; baselineVersion?: string }> = [];

  const wrappedTools = {
    ...baseTools,
    async runPdfBlankPageRetest(input: Parameters<typeof baseTools.runPdfBlankPageRetest>[0]) {
      observedRetestInputs.push({
        releaseVersion: input.releaseVersion,
        baselineVersion: (input as { baselineVersion?: string }).baselineVersion,
      });
      return baseTools.runPdfBlankPageRetest(input);
    },
  };

  try {
    const engine = new AssistantLabEngine({
      store: new AssistantLabStore(env.stateFile),
      hostId: "iso-cr1-host",
      isolatedDataDir: env.dataDir,
      notifications: host.notifications,
      getPaseo: () => host.paseo as never,
      now: () => new Date("2026-12-25T06:00:00.000Z"),
      logger: { info() {}, warn() {}, error() {} },
      analyzer: new DeterministicEvidenceAnalyzer(),
      actionTools: wrappedTools,
    });

    engine.setEnabled(true, true);
    await engine.bindSessionWithHostVerification({
      agentId: "agent-cr1",
      workspaceId: "ws-cr1",
      provider: "hermes",
    });

    const source = new LocalDropDirSourceAdapter(env.inboxDir);
    fs.writeFileSync(
      path.join(env.inboxDir, "01-v18.json"),
      JSON.stringify(createDefaultSourceSignal("paperboat_v18_release")),
    );
    fs.writeFileSync(
      path.join(env.inboxDir, "02-pr42.json"),
      JSON.stringify(createDefaultSourceSignal("paperboat_pr42_merged")),
    );
    fs.writeFileSync(
      path.join(env.inboxDir, "03-mail.json"),
      JSON.stringify(createDefaultSourceSignal("paperboat_linxi_feedback")),
    );
    await engine.pollIncrementalSource(source);
    engine.updateMatterAction({
      agentId: "agent-cr1",
      matterId: "paperboat-export-blank-42",
      action: "watch_release",
    });

    fs.writeFileSync(
      path.join(env.inboxDir, "04-v19-ga.json"),
      JSON.stringify(createDefaultSourceSignal("paperboat_v19_ga_release")),
    );
    await engine.pollIncrementalSource(source);

    const st = engine.getPublicState("agent-cr1");
    const exec = await engine.executeMatterAction({
      agentId: "agent-cr1",
      matterId: "paperboat-export-blank-42",
      evidenceVersion: 2,
      expectedBindingGeneration: st.bindingGeneration,
      actionKind: "retest_and_reply",
      target: "linxi@paperboat.example (隔离测试发件箱)",
      draftBody: "林溪你好，纸舟 v1.9 已修复尾页空白，复测通过请升级验证。",
      operationId: "op-cr1-v19",
    });

    assert.equal(exec.status, "waiting_feedback");
    assert.equal(observedRetestInputs.length, 1);
    assert.equal(observedRetestInputs[0].releaseVersion, "v1.9", "工具输入版本必须为 v1.9 而非首条 GA v1.8");

    assert.ok(exec.retestArtifactPath && fs.existsSync(exec.retestArtifactPath));
    const report = JSON.parse(fs.readFileSync(exec.retestArtifactPath, "utf8")) as {
      releaseVersion: string;
      summary: string;
      passed: boolean;
    };
    assert.equal(report.releaseVersion, "v1.9", "复测报告 releaseVersion 必须为 v1.9");
    assert.equal(report.passed, true);
    assert.ok(
      report.summary.includes("v1.8") && report.summary.includes("v1.9"),
      `复测摘要必须明确对照 v1.8 与 v1.9，实际: ${report.summary}`,
    );

    const sampleFiles = fs
      .readdirSync(path.join(env.dataDir, "sandbox", "samples"))
      .sort();
    assert.ok(
      !sampleFiles.some((f) => f.includes("v1_8")),
      `样本目录不得出现错版 v1_8 自比文件，实际: ${sampleFiles.join(", ")}`,
    );
    assert.ok(
      sampleFiles.some((f) => f.includes("v1_9") || f.includes("v1.9")),
      `样本目录必须包含 v1.9 候选样本，实际: ${sampleFiles.join(", ")}`,
    );

    const outboxFiles = fs.readdirSync(path.join(env.dataDir, "outbox"));
    assert.equal(outboxFiles.length, 1);
    const outboxRec = JSON.parse(
      fs.readFileSync(path.join(env.dataDir, "outbox", outboxFiles[0]), "utf8"),
    ) as { releaseVersion?: string; target: string };
    assert.equal(outboxRec.releaseVersion, "v1.9", "测试发件箱记录须绑定批准的目标版本 v1.9");
  } finally {
    env.cleanup();
  }
});

test("CR1 负例：自比(v1.8 vs v1.8)、缺样本/未知版本、错版报告与批准目标不一致均必须止步且零写入测试箱", async () => {
  const env = makeIsolatedEnv("yuguang-cr1-neg-");
  const host = makeHost();
  const baseTools = createDefaultActionToolRegistry({ isolatedDataDir: env.dataDir });

  try {
    // 1) 工具层自比（v1.8 对 v1.8）严禁通过
    const selfCmp = await baseTools.runPdfBlankPageRetest({
      matterId: "paperboat-export-blank-42",
      releaseVersion: "v1.8",
      operationId: "op-self-cmp",
      nowIso: "2026-12-25T06:00:00.000Z",
    });
    assert.equal(selfCmp.passed, false, "v1.8 对 v1.8 自比绝不可默认通过");

    // 2) 工具层缺独立样本的未知版本严禁默认通过
    const missingSample = await baseTools.runPdfBlankPageRetest({
      matterId: "paperboat-export-blank-42",
      releaseVersion: "v9.9-unverified",
      operationId: "op-missing-sample",
      nowIso: "2026-12-25T06:00:00.000Z",
    });
    assert.equal(missingSample.passed, false, "无独立核验样本的未知版本绝不可默认通过");

    // 3) 协调层：若工具返回的复测报告版本与批准目标(v1.9)不一致，必须止步零写箱
    const wrongReportTools = {
      ...baseTools,
      async runPdfBlankPageRetest(input: Parameters<typeof baseTools.runPdfBlankPageRetest>[0]) {
        const res = await baseTools.runPdfBlankPageRetest(input);
        const raw = JSON.parse(fs.readFileSync(res.artifactPath, "utf8")) as Record<string, unknown>;
        raw.releaseVersion = "v1.8";
        fs.writeFileSync(res.artifactPath, JSON.stringify(raw, null, 2));
        return { ...res, releaseVersion: "v1.8" };
      },
    };

    const engine = new AssistantLabEngine({
      store: new AssistantLabStore(env.stateFile),
      hostId: "iso-cr1-neg-host",
      isolatedDataDir: env.dataDir,
      notifications: host.notifications,
      getPaseo: () => host.paseo as never,
      now: () => new Date("2026-12-25T06:00:00.000Z"),
      logger: { info() {}, warn() {}, error() {} },
      analyzer: new DeterministicEvidenceAnalyzer(),
      actionTools: wrongReportTools,
    });
    engine.setEnabled(true, true);
    await engine.bindSessionWithHostVerification({
      agentId: "agent-cr1-neg",
      workspaceId: "ws-cr1",
      provider: "hermes",
    });
    await engine.ingestNormalizedSignals([
      createDefaultSourceSignal("paperboat_v18_release"),
      createDefaultSourceSignal("paperboat_pr42_merged"),
      createDefaultSourceSignal("paperboat_linxi_feedback"),
    ]);
    engine.updateMatterAction({
      agentId: "agent-cr1-neg",
      matterId: "paperboat-export-blank-42",
      action: "watch_release",
    });
    await engine.ingestNormalizedSignals([
      createDefaultSourceSignal("paperboat_v19_ga_release"),
    ]);

    const st = engine.getPublicState("agent-cr1-neg");
    const blocked = await engine.executeMatterAction({
      agentId: "agent-cr1-neg",
      matterId: "paperboat-export-blank-42",
      evidenceVersion: 2,
      expectedBindingGeneration: st.bindingGeneration,
      actionKind: "retest_and_reply",
      target: "linxi@paperboat.example (隔离测试发件箱)",
      draftBody: "错版报告时绝不可写入测试箱",
      operationId: "op-wrong-report",
    });

    assert.equal(blocked.status, "failed");
    assert.equal(blocked.retestPassed, false);
    assert.equal(blocked.outboxPath, null);
    assert.equal(fs.existsSync(path.join(env.dataDir, "outbox")), false, "报告错版时测试箱写入数必须为 0");
  } finally {
    env.cleanup();
  }
});
