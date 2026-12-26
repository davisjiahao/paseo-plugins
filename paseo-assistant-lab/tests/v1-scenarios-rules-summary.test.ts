import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAssistantLabServer } from "../index.server";
import { createDefaultActionToolRegistry } from "../server/action-tools";
import {
  DeterministicEvidenceAnalyzer,
  IsolatedAcpAnalyzerAdapter,
} from "../server/analyzer";
import { AssistantLabEngine } from "../server/engine";
import {
  HostEventSourceAdapter,
  LocalDropDirSourceAdapter,
  createDefaultSourceSignal,
} from "../server/sources";
import { AssistantLabStore } from "../server/store";
import {
  readYuguangSidebarSummarySnapshot,
  sanitizeSidebarSummaryText,
} from "../server/summary-publisher";
import {
  NotificationFocusStore,
  matchesFocusTarget,
  selectLatestFocusTarget,
} from "../client/notification-focus";
import { buildV1MatterDraftKey } from "../client/action-card-model";
import { getSidebarSummaryRpc } from "../shared/contracts";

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

function makeHostStub(providerByAgent: Record<string, string> = {}) {
  const appended: Array<{ agentId: string; id: string; data: Record<string, unknown> }> = [];
  const notifications: Array<{ title: string; body: string; data?: Record<string, unknown> }> = [];
  const paseo = {
    agents: {
      ref(agentId: string) {
        return {
          timeline: {
            async append(item: { type: "plugin"; id: string; kind: string; version: number; data: Record<string, unknown> }) {
              appended.push({ agentId, id: item.id, data: item.data });
              return { seq: appended.length, epoch: "ep-v1-s23" };
            },
          },
          async send() {},
          async refresh() {
            const provider = providerByAgent[agentId] ?? "hermes";
            return {
              agent: {
                id: agentId,
                provider,
                workspaceId: "ws-v1",
                title: "个人助理",
                persistence: { provider, sessionId: `sess-${agentId}-${provider}` },
              },
            };
          },
        };
      },
    },
  };
  return {
    appended,
    notifications,
    paseo,
    notificationSink: {
      async send(input: { title: string; body: string; data?: Record<string, unknown> }) {
        notifications.push(input);
        return { status: "sent" as const, notificationId: `n-${notifications.length}` };
      },
    },
  };
}

test("场景二（临期预填缺完整车牌绝不提交）与场景三（非打扰启发生成真实页面样稿与开发简报、不通知不计待办）", async () => {
  const env = makeIsolatedEnv("yuguang-v1-s23-");
  const host = makeHostStub();
  try {
    const engine = new AssistantLabEngine({
      store: new AssistantLabStore(env.stateFile),
      hostId: "iso-host-s23",
      isolatedDataDir: env.dataDir,
      notifications: host.notificationSink,
      getPaseo: () => host.paseo as never,
      now: () => new Date("2026-12-25T06:00:00.000Z"),
      logger: { info() {}, warn() {}, error() {} },
    });
    engine.setEnabled(true, true);
    await engine.bindSessionWithHostVerification({
      agentId: "agent-s23",
      workspaceId: "ws-v1",
      provider: "hermes",
    });

    const stream = new HostEventSourceAdapter("s23-stream");
    // 场景二信号：会务原车尾号 + 货运换车尾号 + 南库 14:35 封存公告
    stream.push(createDefaultSourceSignal("vehicle_meeting_confirm"));
    stream.push(createDefaultSourceSignal("vehicle_freight_change"));
    stream.push(createDefaultSourceSignal("vehicle_dock_deadline"));
    await engine.pollIncrementalSource(stream);
    assert.equal(host.notifications.length, 1, "真实临期风险应触发 1 次隔离通知");

    // 场景三信号：周野 + 齐星两条反馈（普通启发必须静默、不发通知、不计待办）
    stream.push(createDefaultSourceSignal("insight_zhouye_label"));
    stream.push(createDefaultSourceSignal("insight_qixing_back_id"));
    await engine.pollIncrementalSource(stream);
    assert.equal(host.notifications.length, 1, "普通启发严禁弹窗通知");

    // 校验侧栏摘要分桶：临期进 waitingDecision，普通启发进 newDiscovery 且不计待办
    const sum1 = engine.getSidebarSummary();
    assert.equal(sum1.availability, "ready");
    assert.equal(sum1.counts.waitingDecision, 1);
    assert.equal(sum1.counts.newDiscovery, 1);
    assert.equal(sum1.waitingDecision[0].matterId, "south-dock-lh63");
    assert.equal(sum1.newDiscovery[0].matterId, "onboarding-label-tip");
    assert.equal(sum1.replacesNativeTaskCounts, false);
    assert.equal(sum1.replacesApprovalCounts, false);
    assert.equal(sum1.listeningCountsAsHandled, false);

    // 场景二：点击「核对并预填」→ 生成真实隔离预填草稿，submitted 必须为 false，缺完整车牌不提交
    const st = engine.getPublicState("agent-s23");
    const prefillRes = await engine.executeMatterAction({
      agentId: "agent-s23",
      matterId: "south-dock-lh63",
      evidenceVersion: 1,
      expectedBindingGeneration: st.bindingGeneration,
      actionKind: "prefill_deadline",
      target: "隔离调度预填单",
      operationId: "op-prefill-1",
    });
    assert.equal(prefillRes.status, "prefilled_missing_info");
    assert.ok(prefillRes.artifactPath && fs.existsSync(prefillRes.artifactPath));
    const prefillJson = JSON.parse(fs.readFileSync(prefillRes.artifactPath, "utf8")) as {
      submitted: boolean;
      missingFields: string[];
      prefilledFields: { dock: string; tripNo: string; newPlateTail: string };
    };
    assert.equal(prefillJson.submitted, false);
    assert.deepEqual(prefillJson.missingFields, ["full_license_plate"]);
    assert.equal(prefillJson.prefilledFields.dock, "南库");
    assert.equal(prefillJson.prefilledFields.tripNo, "LH-63");

    // 收到南库核准回执 → 自动销项并取消提醒
    stream.push(createDefaultSourceSignal("vehicle_dock_confirmed"));
    await engine.pollIncrementalSource(stream);
    const resolvedVehicle = engine
      .getPublicState("agent-s23")
      .v1Matters?.find((m) => m.matterId === "south-dock-lh63");
    assert.equal(resolvedVehicle?.actionState, "resolved");
    assert.equal(resolvedVehicle?.deadlineAt, null);

    // 场景三：生成真实可查看 HTML 页面样稿与 Markdown 开发简报（不静默建单、仅引用现有证据）
    const mockupRes = await engine.executeMatterAction({
      agentId: "agent-s23",
      matterId: "onboarding-label-tip",
      evidenceVersion: 1,
      expectedBindingGeneration: st.bindingGeneration,
      actionKind: "generate_mockup",
      target: "隔离沙箱产物",
      operationId: "op-mockup-1",
    });
    assert.equal(mockupRes.status, "mockup_ready");
    assert.ok(mockupRes.artifactPath && mockupRes.artifactPath.endsWith(".html"));
    const html = fs.readFileSync(mockupRes.artifactPath, "utf8");
    assert.ok(html.includes("审核通过") && html.includes("每件作品单独贴一张标签") && html.includes("周野") && html.includes("齐星"));

    const briefRes = await engine.executeMatterAction({
      agentId: "agent-s23",
      matterId: "onboarding-label-tip",
      evidenceVersion: 1,
      expectedBindingGeneration: st.bindingGeneration,
      actionKind: "generate_brief",
      target: "隔离沙箱产物",
      operationId: "op-brief-1",
    });
    assert.equal(briefRes.status, "brief_ready");
    assert.ok(briefRes.artifactPath && briefRes.artifactPath.endsWith(".md"));
    const md = fs.readFileSync(briefRes.artifactPath, "utf8");
    assert.ok(md.includes("未建单") && md.includes("向会务核实"));

    // 受控交接包：严格不创建任何 Agent 或工单
    const handoffRes = await engine.executeMatterAction({
      agentId: "agent-s23",
      matterId: "onboarding-label-tip",
      evidenceVersion: 1,
      expectedBindingGeneration: st.bindingGeneration,
      actionKind: "prepare_handoff",
      target: "隔离交接包",
      operationId: "op-handoff-1",
    });
    assert.equal(handoffRes.status, "handoff_ready");
    assert.ok(handoffRes.artifactPath && fs.existsSync(handoffRes.artifactPath));
    const handoffJson = JSON.parse(fs.readFileSync(handoffRes.artifactPath, "utf8")) as {
      createdAgents: number;
      createdTickets: number;
    };
    assert.equal(handoffJson.createdAgents, 0);
    assert.equal(handoffJson.createdTickets, 0);
  } finally {
    env.cleanup();
  }
});

test("可撤销长期委托规则：默认不开→开启后仅自动复测与拟稿(不继承发信权)→越界/暂停/撤销/重启恢复均受控", async () => {
  const env = makeIsolatedEnv("yuguang-v1-rules-");
  const host = makeHostStub();
  try {
    const engine1 = new AssistantLabEngine({
      store: new AssistantLabStore(env.stateFile),
      hostId: "iso-host-rules",
      isolatedDataDir: env.dataDir,
      notifications: host.notificationSink,
      getPaseo: () => host.paseo as never,
      logger: { info() {}, warn() {}, error() {} },
    });
    engine1.setEnabled(true, true);
    await engine1.bindSessionWithHostVerification({
      agentId: "agent-rule-1",
      workspaceId: "ws-v1",
      provider: "hermes",
    });

    // 默认无长期委托规则
    assert.equal(engine1.getPublicState("agent-rule-1").standingRules?.length, 0);

    // 显式开启纸舟长期自动复测并拟稿（明确禁止自动发信）
    const st = engine1.getPublicState("agent-rule-1");
    const up = engine1.upsertStandingRule({
      agentId: "agent-rule-1",
      scopeProject: "纸舟",
      allowedActions: ["pdf_blank_page_retest", "prepare_reply_draft"],
      stopConditions: ["复测失败即止步", "用户撤销"],
      status: "active",
      description: "纸舟发正式版时自动复测脱敏样本并拟稿",
      expectedBindingGeneration: st.bindingGeneration,
    });
    assert.equal(up.ok, true);
    assert.equal(up.rule?.forbidsAutoDelivery, true);
    const ruleId = up.rule!.ruleId;

    // 模拟进程重启后恢复长期委托规则
    const engine2 = new AssistantLabEngine({
      store: new AssistantLabStore(env.stateFile),
      hostId: "iso-host-rules",
      isolatedDataDir: env.dataDir,
      notifications: host.notificationSink,
      getPaseo: () => host.paseo as never,
      logger: { info() {}, warn() {}, error() {} },
    });
    assert.equal(engine2.getPublicState("agent-rule-1").standingRules?.length, 1);

    // 后续纸舟 v1.10 正式版到达：自动跑隔离复测+拟稿，绝不写入 outbox
    const resMatch = await engine2.ingestNormalizedSignals([
      createDefaultSourceSignal("paperboat_v110_ga_release"),
    ]);
    assert.deepEqual(resMatch.autoPreparedMatters, ["paperboat-export-blank-49"]);
    assert.equal(fs.existsSync(path.join(env.dataDir, "outbox")), false, "长期委托绝不能继承一次性投递权");
    const m49 = engine2
      .getPublicState("agent-rule-1")
      .v1Matters?.find((m) => m.matterId === "paperboat-export-blank-49");
    assert.equal(m49?.autoPreparedByRuleId, ruleId);
    assert.equal(m49?.actionState, "ready");
    assert.ok(m49 && m49.artifacts.some((a) => a.kind === "retest_report"));

    // 越界项目（非纸舟）不得触发长期规则
    const otherProj = {
      ...createDefaultSourceSignal("paperboat_v110_ga_release"),
      signalId: "sig-other-proj-ga",
      matterId: "other-project-99",
      projectLabel: "墨匣",
      issueRef: "#99",
    };
    const resOther = await engine2.ingestNormalizedSignals([otherProj]);
    assert.equal(resOther.autoPreparedMatters.length, 0);

    // 暂停后再次匹配纸舟正式版不得自动运行
    engine2.upsertStandingRule({
      agentId: "agent-rule-1",
      ruleId,
      scopeProject: "纸舟",
      allowedActions: ["pdf_blank_page_retest", "prepare_reply_draft"],
      stopConditions: ["用户暂停"],
      status: "paused",
      description: "纸舟发正式版时自动复测脱敏样本并拟稿",
    });
    const nextPb = {
      ...createDefaultSourceSignal("paperboat_v110_ga_release"),
      signalId: "sig-pb-v111-ga",
      matterId: "paperboat-export-blank-51",
      releaseVersion: "v1.11",
    };
    const resPaused = await engine2.ingestNormalizedSignals([nextPb]);
    assert.equal(resPaused.autoPreparedMatters.length, 0);
  } finally {
    env.cleanup();
  }
});

test("负例全集：并发点击防重、人工抢先、过期授权、切助手撤权与旧标识零泄漏、ACP 降级、摘要快照隔离/失联与 R4 通知时序/重启自动就绪", async () => {
  const env = makeIsolatedEnv("yuguang-v1-hard-");
  const providerByAgent: Record<string, string> = {
    "agent-A": "hermes",
    "agent-B": "claude-code",
  };
  const host = makeHostStub(providerByAgent);

  try {
    // 1) ACP 分析器显式降级验证（不可用 / 无引用 / 报错均明确降级）
    const acpNoTransport = new IsolatedAcpAnalyzerAdapter(null);
    const deg1 = await acpNoTransport.analyze({
      matterId: "paperboat-export-blank-42",
      scenario: "release_followup",
      signals: [createDefaultSourceSignal("paperboat_v19_ga_release")],
      existingEvidenceVersion: 1,
      isWatchingRelease: true,
    });
    assert.equal(deg1.degradedReason, "model_transport_unavailable");

    const acpBadCite = new IsolatedAcpAnalyzerAdapter({
      async synthesize() {
        return {
          summary: "编造回答",
          citedSignalIds: ["non-existent-id"],
          providerLabel: "mock-acp",
        };
      },
    });
    const deg2 = await acpBadCite.analyze({
      matterId: "paperboat-export-blank-42",
      scenario: "release_followup",
      signals: [createDefaultSourceSignal("paperboat_v19_ga_release")],
      existingEvidenceVersion: 1,
      isWatchingRelease: true,
    });
    assert.equal(deg2.degradedReason, "model_missing_grounded_citations");

    // 2) 并发连点、人工抢先、过期授权与切助手旧标识零泄漏
    const engine = new AssistantLabEngine({
      store: new AssistantLabStore(env.stateFile),
      hostId: "iso-host-hard",
      isolatedDataDir: env.dataDir,
      notifications: host.notificationSink,
      getPaseo: () => host.paseo as never,
      now: () => new Date("2026-12-25T06:00:00.000Z"),
      logger: { info() {}, warn() {}, error() {} },
    });
    engine.setEnabled(true, true);
    await engine.bindSessionWithHostVerification({
      agentId: "agent-A",
      workspaceId: "ws-v1",
      provider: "hermes",
    });

    await engine.ingestNormalizedSignals([
      createDefaultSourceSignal("paperboat_v18_release"),
      createDefaultSourceSignal("paperboat_pr42_merged"),
      createDefaultSourceSignal("paperboat_linxi_feedback"),
    ]);
    engine.updateMatterAction({
      agentId: "agent-A",
      matterId: "paperboat-export-blank-42",
      action: "watch_release",
    });
    await engine.ingestNormalizedSignals([
      createDefaultSourceSignal("paperboat_v19_ga_release"),
    ]);
    const stA = engine.getPublicState("agent-A");

    // 过期授权被阻断
    const expRes = await engine.executeMatterAction({
      agentId: "agent-A",
      matterId: "paperboat-export-blank-42",
      evidenceVersion: 2,
      expectedBindingGeneration: stA.bindingGeneration,
      actionKind: "retest_and_reply",
      target: "linxi@paperboat.example (测试发件箱)",
      draftBody: "测试正文",
      expiresAt: "2026-12-25T05:00:00.000Z",
      operationId: "op-expired",
    });
    assert.equal(expRes.status, "blocked_expired_grant");

    // 并发双点同一操作：严格仅写入 1 个测试发件箱文件
    const [c1, c2] = await Promise.all([
      engine.executeMatterAction({
        agentId: "agent-A",
        matterId: "paperboat-export-blank-42",
        evidenceVersion: 2,
        expectedBindingGeneration: stA.bindingGeneration,
        actionKind: "retest_and_reply",
        target: "linxi@paperboat.example (测试发件箱)",
        draftBody: "并发测试正文",
        operationId: "op-concurrent-1",
      }),
      engine.executeMatterAction({
        agentId: "agent-A",
        matterId: "paperboat-export-blank-42",
        evidenceVersion: 2,
        expectedBindingGeneration: stA.bindingGeneration,
        actionKind: "retest_and_reply",
        target: "linxi@paperboat.example (测试发件箱)",
        draftBody: "并发测试正文",
        operationId: "op-concurrent-1",
      }),
    ]);
    const statuses = [c1.status, c2.status].sort();
    assert.deepEqual(statuses, ["deduplicated", "waiting_feedback"]);
    assert.equal(fs.readdirSync(path.join(env.dataDir, "outbox")).length, 1);

    // 人工抢先场景（新事项，临发前已收到用户自行回复信号）
    const manualMatterId = "paperboat-manual-preempt";
    await engine.ingestNormalizedSignals([
      {
        ...createDefaultSourceSignal("paperboat_v19_ga_release"),
        signalId: "sig-manual-ga",
        matterId: manualMatterId,
      },
      {
        ...createDefaultSourceSignal("paperboat_user_manual_replied"),
        signalId: "sig-manual-replied",
        matterId: manualMatterId,
      },
    ]);
    const preemptRes = await engine.executeMatterAction({
      agentId: "agent-A",
      matterId: manualMatterId,
      evidenceVersion: 2,
      expectedBindingGeneration: stA.bindingGeneration,
      actionKind: "retest_and_reply",
      target: "linxi@paperboat.example (测试发件箱)",
      draftBody: "不应发送",
      operationId: "op-preempt-1",
    });
    assert.equal(preemptRes.status, "handled_manually");
    assert.equal(fs.readdirSync(path.join(env.dataDir, "outbox")).length, 1);

    // 开启 A 的长期规则，随后切换到助手 B → A 的长期规则与状态/旧标识绝不泄漏给 B
    engine.upsertStandingRule({
      agentId: "agent-A",
      scopeProject: "纸舟",
      allowedActions: ["pdf_blank_page_retest"],
      stopConditions: ["切换助手自动撤销"],
      status: "active",
      description: "A 的规则",
    });

    await engine.bindSessionWithHostVerification({
      agentId: "agent-B",
      workspaceId: "ws-v1",
      provider: "claude-code",
    });
    const stB = engine.getPublicState("agent-B");
    assert.equal(stB.v1Matters?.length, 0);
    assert.equal(stB.standingRules?.length, 0);
    assert.equal(JSON.stringify(stB).includes("agent-A"), false, "切助手后不得泄漏旧助手标识");
    assert.equal(JSON.stringify(stB).includes("林溪"), false, "切助手后不得泄漏旧助手原文/人名");
    assert.notEqual(
      buildV1MatterDraftKey("scope-A", "m1", 2),
      buildV1MatterDraftKey("scope-B", "m1", 2),
    );

    // 3) 侧栏摘要快照只读读取、脱敏、host 切换与失联降级
    const summaryPath = engine.getSidebarSummaryFilePath()!;
    assert.ok(fs.existsSync(summaryPath));
    const snapOk = readYuguangSidebarSummarySnapshot({
      filePath: summaryPath,
      expectedHostId: "iso-host-hard",
      nowMs: Date.parse("2026-12-25T06:05:00.000Z"),
    });
    assert.equal(snapOk.availability, "empty");
    assert.equal(snapOk.stale, false);

    const snapMismatch = readYuguangSidebarSummarySnapshot({
      filePath: summaryPath,
      expectedHostId: "other-host",
    });
    assert.equal(snapMismatch.availability, "host_mismatch");

    const snapMissing = readYuguangSidebarSummarySnapshot({
      filePath: path.join(env.dataDir, "missing-summary.json"),
      expectedHostId: "iso-host-hard",
    });
    assert.equal(snapMissing.availability, "disconnected");

    assert.equal(
      sanitizeSidebarSummaryText("token sk_live_1234567890 path /Users/demo/secret.txt", 120),
      "token [REDACTED] path [LOCAL_PATH]",
    );

    // 4) R4 修复独立验证：服务端重启后经 agent.open.before 自动就绪 + 定时器退出清理 + getSidebarSummaryRpc
    const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
    const rpcs = new Map<string, (input: unknown, ctx: unknown) => unknown>();
    const fakeServer = {
      notifications: host.notificationSink,
      registerSettings: () => ({
        read: async () => ({ status: "ready" as const, revision: "1", values: { enabled: true, notificationsEnabled: true, hostLabel: "iso-host-hard" } }),
        subscribe: () => () => {},
      }),
      addHook(name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) {
        hooks.set(name, fn);
        return () => hooks.delete(name);
      },
      handle(contract: { name: string }, fn: (input: unknown, ctx: unknown) => unknown) {
        rpcs.set(contract.name, fn);
      },
    };
    const dispose = createAssistantLabServer(fakeServer as never, {
      store: new AssistantLabStore(env.stateFile),
      hostId: "iso-host-hard",
      isolatedDataDir: env.dataDir,
      eventBridgePort: null,
      dueCheckIntervalMs: 60_000,
      logger: { info() {}, warn() {}, error() {} },
    });
    assert.ok(hooks.has("agent.open.before"), "应注册 agent.open.before 自动捕获宿主句柄");
    await hooks.get("agent.open.before")!(
      { request: { agentId: "agent-B", workspaceId: "ws-v1", provider: "claude-code", title: "B" } },
      { paseo: host.paseo, signal: new AbortController().signal },
    );
    const rpcSummaryHandler = rpcs.get(getSidebarSummaryRpc.name);
    assert.ok(rpcSummaryHandler);
    const rpcSummary = rpcSummaryHandler!({ hostId: "other-host" }, { paseo: host.paseo }) as { availability: string };
    assert.equal(rpcSummary.availability, "host_mismatch");
    await dispose();
    assert.equal(hooks.size, 0, "退出时应彻底清理全部 Hook 与自有定时器");

    // 5) R4 通知点击时序独立验证：连点/先后点击/乱序回执/刷新不重滚
    const focusStore = new NotificationFocusStore();
    const click1 = focusStore.nextClick();
    const click2 = { focusId: "focus-2", clientSeq: click1.clientSeq + 1, openedAt: click1.openedAt + 10 };
    const t1 = {
      ...click1,
      hostId: "H",
      agentId: "A",
      matterId: "m1",
      cardId: "card-v1",
      evidenceVersion: 1,
      consumed: false,
    };
    const t2 = {
      ...click2,
      hostId: "H",
      agentId: "A",
      matterId: "m1",
      cardId: "card-v2",
      evidenceVersion: 2,
      consumed: false,
    };
    // 先后点击后，即便旧回执 t1 晚到，严格只认最新点击 t2
    const winner = selectLatestFocusTarget(t2, t1);
    assert.equal(winner?.cardId, "card-v2");
    assert.equal(matchesFocusTarget({ hostId: "H", agentId: "A", cardId: "card-v1" }, winner), false);
    assert.equal(matchesFocusTarget({ hostId: "H", agentId: "A", cardId: "card-v2" }, winner), true);
    // 同一 focusId 滚动仅消费一次，刷新或重渲染不重滚
    assert.equal(focusStore.tryConsumeScroll(t2.focusId, t2), true);
    assert.equal(focusStore.tryConsumeScroll(t2.focusId, t2), false);
  } finally {
    env.cleanup();
  }
});
