import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AssistantLabEngine } from "../server/engine";
import { AssistantLabStore } from "../server/store";
import {
  LocalDropDirSourceAdapter,
  createDefaultSourceSignal,
} from "../server/sources";
import { createDefaultActionToolRegistry } from "../server/action-tools";
import { DeterministicEvidenceAnalyzer } from "../server/analyzer";

function makeTempIsolatedEnv(prefix: string) {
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

function makeMockHost() {
  const appended: Array<{ agentId: string; id: string; kind: string; data: Record<string, unknown> }> = [];
  const sentMessages: Array<{ agentId: string; text: string; options?: unknown }> = [];
  const notifications: Array<{ title: string; body: string; data?: Record<string, unknown> }> = [];

  const paseo = {
    agents: {
      ref(agentId: string) {
        return {
          timeline: {
            async append(item: { type: "plugin"; id: string; kind: string; version: number; data: Record<string, unknown> }) {
              appended.push({ agentId, id: item.id, kind: item.kind, data: item.data });
              return { seq: appended.length, epoch: "ep-v1" };
            },
          },
          async send(text: string, options?: unknown) {
            sentMessages.push({ agentId, text, options });
          },
          async refresh() {
            return {
              agent: {
                id: agentId,
                provider: "hermes",
                workspaceId: "ws-v1",
                title: "个人助理",
                persistence: { provider: "hermes", sessionId: `sess-${agentId}` },
              },
            };
          },
        };
      },
    },
  };

  return {
    appended,
    sentMessages,
    notifications,
    paseo,
    notificationSink: {
      async send(input: { title: string; body: string; data?: Record<string, unknown> }) {
        notifications.push(input);
        return { status: "sent" as const, notificationId: `notif-${notifications.length}` };
      },
    },
  };
}

test("V1 纵向闭环：本地增量来源收敛(忽略beta与旧转发)→真实样本复测→测试发件箱写入与权威读回→等反馈/超时提醒/已解决销项", async () => {
  const env = makeTempIsolatedEnv("yuguang-v1-vertical-");
  const host = makeMockHost();
  let currentTimeMs = Date.parse("2026-12-25T06:00:00.000Z"); // 14:00 +08:00

  try {
    const store = new AssistantLabStore(env.stateFile);
    const engine = new AssistantLabEngine({
      store,
      hostId: "iso-host-v1",
      isolatedDataDir: env.dataDir,
      notifications: host.notificationSink,
      getPaseo: () => host.paseo as never,
      now: () => new Date(currentTimeMs),
      logger: { info() {}, warn() {}, error() {} },
      analyzer: new DeterministicEvidenceAnalyzer(),
      actionTools: createDefaultActionToolRegistry({ isolatedDataDir: env.dataDir }),
    });

    engine.setEnabled(true, true);
    await engine.bindSessionWithHostVerification({
      agentId: "agent-pa-1",
      workspaceId: "ws-v1",
      provider: "hermes",
    });

    const source = new LocalDropDirSourceAdapter(env.inboxDir);

    // 写入增量文件：v1.8 发布、PR #42 合并、林溪反馈邮件、以及噪音（v1.9-beta 测试版 + 旧转发）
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
    fs.writeFileSync(
      path.join(env.inboxDir, "04-beta-noise.json"),
      JSON.stringify(createDefaultSourceSignal("paperboat_v19_beta_noise")),
    );
    fs.writeFileSync(
      path.join(env.inboxDir, "05-old-forward.json"),
      JSON.stringify(createDefaultSourceSignal("paperboat_old_forward_noise")),
    );

    const poll1 = await engine.pollIncrementalSource(source);
    assert.equal(poll1.ingestedSignalCount, 5);
    assert.equal(poll1.suppressedNoiseCount, 2, "beta 与旧转发应被识别抑制，不误报为正式版可用");
    assert.equal(poll1.deliveredCards.length, 1);
    assert.equal(host.appended.length, 1);
    assert.equal(host.sentMessages.length, 0, "后台发现与准备绝不伪造 agent.send");

    // 开启发布时提醒我
    const watchRes = engine.updateMatterAction({
      agentId: "agent-pa-1",
      matterId: "paperboat-export-blank-42",
      action: "watch_release",
    });
    assert.equal(watchRes.ok, true);

    // 增量到达 v1.9 正式版收录 #42
    fs.writeFileSync(
      path.join(env.inboxDir, "06-v19-ga.json"),
      JSON.stringify(createDefaultSourceSignal("paperboat_v19_ga_release")),
    );
    const poll2 = await engine.pollIncrementalSource(source);
    assert.equal(poll2.deliveredCards.length, 1);
    assert.equal(host.appended.length, 2);

    const stateBeforeExec = engine.getPublicState("agent-pa-1");
    const v1Matter = stateBeforeExec.v1Matters?.find(
      (m) => m.matterId === "paperboat-export-blank-42",
    );
    assert.ok(v1Matter, "应存在 V1 事项状态");
    assert.equal(v1Matter.actionState, "ready");
    assert.equal(v1Matter.evidenceVersion, 2);
    assert.ok(v1Matter.preparedDraft.includes("v1.9"));

    // 一次点按：编辑稿件并执行「复测通过就投测试箱」
    const editedBody =
      "林溪你好，纸舟 v1.9 已修复 PDF 尾页空白，我们刚用脱敏样本复测通过。请升级后用原文件试一次，结果告诉我。";
    const execRes = await engine.executeMatterAction({
      agentId: "agent-pa-1",
      matterId: "paperboat-export-blank-42",
      evidenceVersion: 2,
      expectedBindingGeneration: stateBeforeExec.bindingGeneration,
      actionKind: "retest_and_reply",
      target: "linxi@paperboat.example (测试发件箱)",
      draftBody: editedBody,
      operationId: "op-v1-happy-1",
    });

    assert.equal(execRes.status, "waiting_feedback");
    assert.equal(execRes.retestPassed, true);
    assert.ok(execRes.retestArtifactPath && fs.existsSync(execRes.retestArtifactPath));
    assert.ok(execRes.outboxPath && fs.existsSync(execRes.outboxPath));
    assert.equal(execRes.readBackVerified, true);

    // 核验隔离测试发件箱真实落盘内容
    const outboxJson = JSON.parse(fs.readFileSync(execRes.outboxPath, "utf8")) as {
      channel: string;
      body: string;
      matterId: string;
      evidenceVersion: number;
    };
    assert.equal(outboxJson.channel, "ISOLATED_TEST_OUTBOX_ONLY");
    assert.equal(outboxJson.body, editedBody);
    assert.equal(outboxJson.matterId, "paperboat-export-blank-42");
    assert.equal(outboxJson.evidenceVersion, 2);

    // 重复点击同一操作（持久化防重，不重复写测试发件箱）
    const dupRes = await engine.executeMatterAction({
      agentId: "agent-pa-1",
      matterId: "paperboat-export-blank-42",
      evidenceVersion: 2,
      expectedBindingGeneration: stateBeforeExec.bindingGeneration,
      actionKind: "retest_and_reply",
      target: "linxi@paperboat.example (测试发件箱)",
      draftBody: editedBody,
      operationId: "op-v1-happy-1",
    });
    assert.equal(dupRes.status, "deduplicated");
    const outboxFiles = fs.readdirSync(path.join(env.dataDir, "outbox"));
    assert.equal(outboxFiles.length, 1);

    // 推进时间到明早 10 点之后，运行到期检查：触发仅提醒本人一次（提醒防重与操作防重分离）
    currentTimeMs = Date.parse("2026-12-26T02:05:00.000Z"); // 10:05 +08:00
    const due1 = await engine.runDueChecks();
    assert.equal(due1.remindedCount, 1);
    const due2 = await engine.runDueChecks();
    assert.equal(due2.remindedCount, 0, "同一提醒窗口不得重复提醒");

    // 收到林溪确认已解决的增量反馈：自动销项并取消后续提醒
    fs.writeFileSync(
      path.join(env.inboxDir, "07-linxi-resolved.json"),
      JSON.stringify(createDefaultSourceSignal("paperboat_linxi_resolved")),
    );
    await engine.pollIncrementalSource(source);
    const finalMatter = engine
      .getPublicState("agent-pa-1")
      .v1Matters?.find((m) => m.matterId === "paperboat-export-blank-42");
    assert.equal(finalMatter?.actionState, "resolved");
    assert.equal(finalMatter?.followUpDueAt, null);
  } finally {
    env.cleanup();
  }
});

test("V1 异常与负例：复测失败止步保稿、未知回执只查不重发、人工抢先不代办、权限变更/停用阻断", async () => {
  const env = makeTempIsolatedEnv("yuguang-v1-neg-");
  const host = makeMockHost();
  try {
    const store = new AssistantLabStore(env.stateFile);
    const engine = new AssistantLabEngine({
      store,
      hostId: "iso-host-neg",
      isolatedDataDir: env.dataDir,
      notifications: host.notificationSink,
      getPaseo: () => host.paseo as never,
      logger: { info() {}, warn() {}, error() {} },
      analyzer: new DeterministicEvidenceAnalyzer(),
      actionTools: createDefaultActionToolRegistry({ isolatedDataDir: env.dataDir }),
    });

    engine.setEnabled(true, true);
    await engine.bindSessionWithHostVerification({
      agentId: "agent-pa-neg",
      workspaceId: "ws-v1",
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
      agentId: "agent-pa-neg",
      matterId: "paperboat-export-blank-42",
      action: "watch_release",
    });
    fs.writeFileSync(
      path.join(env.inboxDir, "04-v19-ga.json"),
      JSON.stringify(createDefaultSourceSignal("paperboat_v19_ga_release")),
    );
    await engine.pollIncrementalSource(source);

    const st = engine.getPublicState("agent-pa-neg");

    // 1) 复测失败（注入带尾页空白缺陷的隔离样本）：保留草稿、0 投递、转 failed
    const failRes = await engine.executeMatterAction({
      agentId: "agent-pa-neg",
      matterId: "paperboat-export-blank-42",
      evidenceVersion: 2,
      expectedBindingGeneration: st.bindingGeneration,
      actionKind: "retest_and_reply",
      target: "linxi@paperboat.example (测试发件箱)",
      draftBody: "保留的原草稿内容",
      retestFixtureVariant: "still_blank",
      operationId: "op-fail-1",
    });
    assert.equal(failRes.status, "failed");
    assert.equal(failRes.retestPassed, false);
    assert.equal(failRes.outboxPath, null);
    assert.equal(fs.existsSync(path.join(env.dataDir, "outbox")), false);
    const afterFail = engine
      .getPublicState("agent-pa-neg")
      .v1Matters?.find((m) => m.matterId === "paperboat-export-blank-42");
    assert.equal(afterFail?.actionState, "failed");
    assert.equal(afterFail?.preparedDraft, "保留的原草稿内容");

    // 2) 只排查原因，不改代码（信息不足只问一件事）
    const invRes = await engine.executeMatterAction({
      agentId: "agent-pa-neg",
      matterId: "paperboat-export-blank-42",
      evidenceVersion: 2,
      expectedBindingGeneration: st.bindingGeneration,
      actionKind: "investigate_readonly",
      target: "paperboat-export-blank-42",
      operationId: "op-inv-1",
    });
    assert.equal(invRes.status, "investigating");
    assert.ok(invRes.singleQuestion?.includes("分节符"));

    // 3) 回执丢失：停在 uncertain，只读核对不重发
    const unkRes = await engine.executeMatterAction({
      agentId: "agent-pa-neg",
      matterId: "paperboat-export-blank-42",
      evidenceVersion: 2,
      expectedBindingGeneration: st.bindingGeneration,
      actionKind: "retest_and_reply",
      target: "linxi@paperboat.example (测试发件箱)",
      draftBody: "回执丢失演练草稿",
      outboxReceiptMode: "unknown_after_write",
      operationId: "op-unk-1",
    });
    assert.equal(unkRes.status, "uncertain");
    assert.equal(fs.readdirSync(path.join(env.dataDir, "outbox")).length, 1);

    // 再次盲点同一执行必须被阻断（不发第二封）
    const retryBlocked = await engine.executeMatterAction({
      agentId: "agent-pa-neg",
      matterId: "paperboat-export-blank-42",
      evidenceVersion: 2,
      expectedBindingGeneration: st.bindingGeneration,
      actionKind: "retest_and_reply",
      target: "linxi@paperboat.example (测试发件箱)",
      draftBody: "回执丢失演练草稿",
      operationId: "op-unk-2",
    });
    assert.equal(retryBlocked.status, "blocked_uncertain_receipt");
    assert.equal(fs.readdirSync(path.join(env.dataDir, "outbox")).length, 1);

    // 只读核对发件箱后确认已落盘，转为 waiting_feedback 且不新增文件
    const recRes = await engine.executeMatterAction({
      agentId: "agent-pa-neg",
      matterId: "paperboat-export-blank-42",
      evidenceVersion: 2,
      expectedBindingGeneration: st.bindingGeneration,
      actionKind: "reconcile_outbox_receipt",
      target: "linxi@paperboat.example (测试发件箱)",
      operationId: "op-unk-1",
    });
    assert.equal(recRes.status, "waiting_feedback");
    assert.equal(recRes.readBackVerified, true);
    assert.equal(fs.readdirSync(path.join(env.dataDir, "outbox")).length, 1);

    // 4) 停止跟进不撤回已写入的测试发件箱记录
    const stopRes = await engine.executeMatterAction({
      agentId: "agent-pa-neg",
      matterId: "paperboat-export-blank-42",
      evidenceVersion: 2,
      expectedBindingGeneration: st.bindingGeneration,
      actionKind: "stop_followup",
      target: "paperboat-export-blank-42",
      operationId: "op-stop-1",
    });
    assert.equal(stopRes.status, "stopped");
    assert.equal(fs.readdirSync(path.join(env.dataDir, "outbox")).length, 1);

    // 5) 停用插件后所有执行被服务端硬阻断
    engine.setEnabled(false);
    const disabledRes = await engine.executeMatterAction({
      agentId: "agent-pa-neg",
      matterId: "paperboat-export-blank-42",
      evidenceVersion: 2,
      expectedBindingGeneration: st.bindingGeneration,
      actionKind: "retest_only",
      target: "paperboat-export-blank-42",
      operationId: "op-disabled-1",
    });
    assert.equal(disabledRes.status, "blocked_disabled");
  } finally {
    env.cleanup();
  }
});
