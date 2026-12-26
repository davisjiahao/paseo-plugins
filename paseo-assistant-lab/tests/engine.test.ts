import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  NotificationFocusStore,
  createTimelineRendererSpec,
  matchesFocusTarget,
} from "../client/notification-focus";
import { AssistantLabEngine } from "../server/engine";
import {
  AssistantLabStore,
  StoreCorruptionError,
} from "../server/store";
import {
  DEFAULT_MATTER_ID,
  DEFAULT_MISSING_EVIDENCE_MATTER_ID,
  ASSISTANT_LAB_CARD_KIND,
  buildDeliveryDedupKey,
} from "../shared/types";
import { getLabStateRpc } from "../shared/contracts";

interface HarnessOptions {
  readonly onAppend?: (
    agentId: string,
    item: Record<string, unknown>,
    seq: number,
  ) => Promise<{ seq: number; epoch: string }> | { seq: number; epoch: string };
  readonly onSend?: (
    agentId: string,
    text: string,
    options?: Record<string, unknown>,
  ) => Promise<void> | void;
}

function createHarness(options: HarnessOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-assistant-lab-test-"));
  const stateFile = path.join(dir, "state.json");
  const appended: Array<{ agentId: string; item: Record<string, unknown> }> = [];
  const sentPrompts: Array<{
    agentId: string;
    text: string;
    options?: Record<string, unknown>;
  }> = [];
  const notifications: Array<Record<string, unknown>> = [];
  let seq = 0;

  const fakePaseo = {
    agents: {
      ref(agentId: string) {
        return {
          timeline: {
            async append(item: Record<string, unknown>) {
              appended.push({ agentId, item });
              seq += 1;
              if (options.onAppend) {
                return options.onAppend(agentId, item, seq);
              }
              return { seq, epoch: "ep-1" };
            },
          },
          async send(text: string, sendOpts?: Record<string, unknown>) {
            sentPrompts.push({ agentId, text, options: sendOpts });
            if (options.onSend) {
              await options.onSend(agentId, text, sendOpts);
            }
          },
        };
      },
    },
  };

  const fakeNotifications = {
    async send(input: unknown) {
      notifications.push(input as Record<string, unknown>);
      return {
        status: "sent" as const,
        notificationId: `notif-${notifications.length}`,
      };
    },
  };

  const createEngine = () =>
    new AssistantLabEngine({
      store: new AssistantLabStore(stateFile),
      hostId: "host-isolated-1",
      notifications: fakeNotifications,
      getPaseo: () => fakePaseo as never,
      logger: { info() {}, warn() {}, error() {} },
    });

  return {
    dir,
    stateFile,
    appended,
    sentPrompts,
    notifications,
    createEngine,
    cleanup: () => {
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("基线：默认停用不投递且不触发 agent.send；启用并显式绑定后后台投递自渲染卡片", async () => {
  const h = createHarness();
  try {
    const engine = h.createEngine();
    assert.equal(engine.getPublicState().enabled, false);

    const blocked = await engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(blocked.status, "blocked_disabled");
    assert.equal(h.appended.length, 0);
    assert.equal(h.sentPrompts.length, 0);

    engine.setEnabled(true);
    const unbound = await engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(unbound.status, "blocked_unbound");

    engine.bindSession({
      agentId: "agent-hermes-1",
      workspaceId: "ws-1",
      agentTitle: "隔离 Hermes",
      provider: "hermes",
    });

    const res = await engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(res.status, "delivered");
    assert.equal(h.appended.length, 1);
    assert.equal(h.sentPrompts.length, 0, "后台投递绝不能调用 agent.send");
    assert.equal(h.notifications.length, 1);

    const card = (h.appended[0]!.item as { data: Record<string, unknown> }).data;
    assert.equal(card.matterId, DEFAULT_MATTER_ID);
    assert.equal(card.evidenceVersion, 1);
    assert.ok(Array.isArray(card.facts) && card.facts.length >= 2);
    assert.match(String(card.suggestion), /v1\.8/);
    assert.match(String(card.whyNow), /未收录|正式版/);
    assert.match(String(card.demoNotice), /演示|虚构/);
    assert.match(String(card.analysisOrigin), /规则|合成/);
  } finally {
    h.cleanup();
  }
});

test("QA-KIND（P0）：原生卡片 kind 符合 Paseo 0.22.4 客户端注册与服务端写入双契约（不含点），且不误改 RPC 命名", async () => {
  const PASEO_KIND_REGEX = /^[a-z][a-z0-9-]*$/;
  assert.equal(
    PASEO_KIND_REGEX.test("assistant-lab.matter-card"),
    false,
    "修前含点 kind 必然被 Paseo 0.22.4 拒绝",
  );
  assert.equal(ASSISTANT_LAB_CARD_KIND, "assistant-lab-matter-card");
  assert.equal(
    PASEO_KIND_REGEX.test(ASSISTANT_LAB_CARD_KIND),
    true,
    "修后 kind 必须符合 ^[a-z][a-z0-9-]*$",
  );
  // 确认 RPC 命名未按 kind 规则误改
  assert.equal(getLabStateRpc.name, "assistant-lab.get-state");

  // 1) 客户端 addTimelineRenderer 注册契约回归（模拟 Paseo 0.22.4 真实正则校验 + 核对 index.client.tsx 接线）
  const indexClientSource = fs.readFileSync(
    path.resolve(import.meta.dirname, "../index.client.tsx"),
    "utf8",
  );
  assert.match(
    indexClientSource,
    /client\.addTimelineRenderer\(createTimelineRendererSpec\(MatterTimelineCard\)\)/,
    "index.client.tsx 必须通过共享 createTimelineRendererSpec 注册时间线渲染器",
  );
  assert.doesNotMatch(
    indexClientSource,
    /assistant-lab\.matter-card/,
    "index.client.tsx 不得残留含点旧 kind",
  );
  const spec = createTimelineRendererSpec(() => null);
  assert.equal(spec.kind, "assistant-lab-matter-card");
  assert.equal(
    PASEO_KIND_REGEX.test(spec.kind),
    true,
    "客户端 addTimelineRenderer 注册 kind 必须满足 Paseo 0.22.4 正则约束",
  );

  // 2) 服务端 timeline.append 写入契约回归
  const h = createHarness({
    onAppend(_agentId, item, seq) {
      const kind = String(item.kind ?? "");
      if (!PASEO_KIND_REGEX.test(kind)) {
        throw new Error(`Invalid plugin timeline kind: ${kind}`);
      }
      return { seq, epoch: "ep-kind" };
    },
  });
  try {
    const engine = h.createEngine();
    engine.setEnabled(true);
    engine.bindSession({
      agentId: "agent-hermes-kind",
      workspaceId: "ws-1",
      provider: "hermes",
    });
    const res = await engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(res.status, "delivered");
    assert.equal(h.appended[0]!.item.kind, "assistant-lab-matter-card");
  } finally {
    h.cleanup();
  }
});

test("CR #1（P0）：0.18.1 精确命中目标错时安全降级（不以任意抛错算通过），>=0.18.2 官方排队放行", async () => {
  // 1) 安装包客户端层（@getpaseo/client 0.18.1）：有效隔离 clientId，精确断言命中目标错误
  const dc0181 = new DaemonClient({
    url: "ws://127.0.0.1:1",
    clientId: "cr1-valid-isolated-client",
  }) as unknown as {
    activeTurnBehaviorForHost(opts: Record<string, unknown>): unknown;
  };
  assert.throws(
    () => dc0181.activeTurnBehaviorForHost({ activeTurnBehavior: "queue" }),
    /activeTurnBehavior "queue" needs an agent sender \(sourceAgentId\)\./,
    "夹具必须精确复现 0.18.1 queue 缺 sourceAgentId 目标错误，不能以任意构造异常充数",
  );

  const h0181 = createHarness({
    onSend(_agentId, _text, sendOpts) {
      // 直接运行 0.18.1 安装包的真实参数校验：无 sourceAgentId 且 queue 会抛错
      dc0181.activeTurnBehaviorForHost(sendOpts ?? {});
    },
  });
  try {
    const engine = h0181.createEngine();
    engine.setEnabled(true);
    engine.bindSession({
      agentId: "agent-hermes-1",
      workspaceId: "ws-1",
      provider: "hermes",
    });
    await engine.ingestSyntheticEvent({ eventType: "initial_feedback_mismatch" });

    const res = await engine.askFollowUp({
      agentId: "agent-hermes-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "是否需要现在升级？",
    });

    assert.equal(res.status, "degraded_queue_unsupported");
    assert.equal(res.sentPrompt, null);
    assert.equal(h0181.sentPrompts.length, 1, "降级后绝不重试 interrupt 或伪造 sourceAgentId");
    assert.deepEqual(h0181.sentPrompts[0]!.options, { activeTurnBehavior: "queue" });
    assert.equal("sourceAgentId" in (h0181.sentPrompts[0]!.options ?? {}), false);
    assert.equal(res.state.authorizations.length, 0, "失败降级绝不授予或恢复授权");
  } finally {
    h0181.cleanup();
  }

  // 2) >=0.18.2 / 0.22.4 宿主（支持 features.nonAgentMessageQueue）：空闲与忙碌均走 queue 不打断
  const queueLog: Array<{ busy: boolean; behavior: unknown; hasSourceAgentId: boolean }> = [];
  let agentBusy = false;
  const h0224 = createHarness({
    onSend(_agentId, _text, sendOpts) {
      assert.equal(sendOpts?.activeTurnBehavior, "queue");
      assert.equal("sourceAgentId" in (sendOpts ?? {}), false);
      queueLog.push({
        busy: agentBusy,
        behavior: sendOpts?.activeTurnBehavior,
        hasSourceAgentId: Boolean(sendOpts?.sourceAgentId),
      });
    },
  });
  try {
    const engine = h0224.createEngine();
    engine.setEnabled(true);
    engine.bindSession({
      agentId: "agent-hermes-1",
      workspaceId: "ws-1",
      provider: "hermes",
    });
    await engine.ingestSyntheticEvent({ eventType: "initial_feedback_mismatch" });

    // 空闲态确认追问
    agentBusy = false;
    const idleAsk = await engine.askFollowUp({
      agentId: "agent-hermes-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "空闲态最小摘要核验",
    });
    assert.equal(idleAsk.status, "sent");
    assert.match(h0224.sentPrompts[0]!.text, /#42/);
    assert.doesNotMatch(h0224.sentPrompts[0]!.text, /林溪/);

    // 忙碌态确认追问（走 queue 排队不打断）
    agentBusy = true;
    const busyAsk = await engine.askFollowUp({
      agentId: "agent-hermes-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "忙碌态排队核验",
    });
    assert.equal(busyAsk.status, "sent");
    assert.deepEqual(queueLog, [
      { busy: false, behavior: "queue", hasSourceAgentId: false },
      { busy: true, behavior: "queue", hasSourceAgentId: false },
    ]);
  } finally {
    h0224.cleanup();
  }
});

test("CR #2（P1）：并发在途重放不二次追加；在途期间用户忽略优先，不被 followed_up 覆盖且不发通知", async () => {
  let releaseFirst!: () => void;
  let releaseV2!: () => void;
  let appendCalls = 0;

  const h = createHarness({
    onAppend(_agentId, _item, seq) {
      appendCalls += 1;
      if (appendCalls === 1) {
        return new Promise((resolve) => {
          releaseFirst = () => resolve({ seq, epoch: "ep-1" });
        });
      }
      if (appendCalls === 2) {
        return new Promise((resolve) => {
          releaseV2 = () => resolve({ seq, epoch: "ep-1" });
        });
      }
      return { seq, epoch: "ep-1" };
    },
  });

  try {
    const engine = h.createEngine();
    engine.setEnabled(true);
    engine.bindSession({
      agentId: "agent-hermes-1",
      workspaceId: "ws-1",
      provider: "hermes",
    });

    // 1) 并发重放 v1 -> 只调用一次 timeline.append
    const p1 = engine.ingestSyntheticEvent({ eventType: "initial_feedback_mismatch" });
    const p2 = engine.ingestSyntheticEvent({ eventType: "initial_feedback_mismatch" });
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, "delivered");
    assert.equal(r2.status, "deduplicated");
    assert.equal(h.appended.length, 1, "并发在途重放绝不能二次 append");
    assert.equal(h.notifications.length, 1);

    // 2) 开启发布提醒，随后 v2 的 timeline.append 处于在途延迟；在途期间用户点击忽略
    engine.updateMatterAction({
      agentId: "agent-hermes-1",
      matterId: DEFAULT_MATTER_ID,
      action: "watch_release",
    });

    const v2Promise = engine.ingestSyntheticEvent({
      eventType: "release_v1_9_includes_42",
    });
    // 在途期间用户执行 dismiss
    const dismissRes = engine.updateMatterAction({
      agentId: "agent-hermes-1",
      matterId: DEFAULT_MATTER_ID,
      action: "dismiss",
    });
    assert.equal(dismissRes.ok, true);
    assert.equal(dismissRes.state.matters[0]!.status, "dismissed");

    // 放行在途 append
    releaseV2();
    const v2Result = await v2Promise;
    assert.equal(v2Result.status, "suppressed_dismissed");
    assert.equal(v2Result.notificationStatus, "skipped");
    assert.equal(
      engine.getPublicState().matters[0]!.status,
      "dismissed",
      "用户最新忽略意愿优先，绝不能被 followed_up 覆盖",
    );
    assert.equal(h.notifications.length, 1, "在途忽略后绝不发送 v2 通知");
  } finally {
    h.cleanup();
  }
});

test("CR #3（P1）：损坏文件显式报错；写失败不污染内存；append 后写盘失败登记未确认且不盲重放，恢复后可对账与重启", async () => {
  // 1) 损坏 JSON 与 schema 错误显式抛 StoreCorruptionError，绝不静默当空状态
  const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-lab-corrupt-"));
  try {
    const badJsonFile = path.join(corruptDir, "bad.json");
    fs.writeFileSync(badJsonFile, "{not valid json", "utf8");
    assert.throws(
      () => new AssistantLabStore(badJsonFile),
      (err) => err instanceof StoreCorruptionError,
    );

    const badSchemaFile = path.join(corruptDir, "bad-schema.json");
    fs.writeFileSync(badSchemaFile, JSON.stringify({ version: 999 }), "utf8");
    assert.throws(
      () => new AssistantLabStore(badSchemaFile),
      (err) => err instanceof StoreCorruptionError,
    );
  } finally {
    fs.rmSync(corruptDir, { recursive: true, force: true });
  }

  // 2) 写失败不替换内存状态 + timeline.append 成功后写盘失败登记未确认并阻断盲重放
  let failPersistNow = false;
  let targetDir = "";
  const h = createHarness({
    onAppend(_agentId, _item, seq) {
      if (failPersistNow) {
        // 模拟 timeline.append 成功返回后磁盘目录变为只读导致写盘失败
        fs.chmodSync(targetDir, 0o500);
      }
      return { seq, epoch: "ep-1" };
    },
  });
  targetDir = h.dir;

  try {
    const engine = h.createEngine();
    engine.setEnabled(true);
    engine.bindSession({
      agentId: "agent-hermes-1",
      workspaceId: "ws-1",
      provider: "hermes",
    });

    // 写盘前失败：内存状态保持不变
    fs.chmodSync(h.dir, 0o500);
    assert.throws(() => {
      engine.setEnabled(false);
    });
    assert.equal(
      engine.getPublicState().enabled,
      true,
      "写盘失败后内存状态不得提前替换",
    );
    fs.chmodSync(h.dir, 0o700);

    // timeline.append 成功后写盘失败 -> persisted_unconfirmed
    failPersistNow = true;
    const unconfirmedRes = await engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(unconfirmedRes.status, "persisted_unconfirmed");
    assert.equal(unconfirmedRes.timelineSeq, 1);
    assert.equal(unconfirmedRes.notificationStatus, "skipped");
    assert.equal(unconfirmedRes.state.unconfirmedDeliveries.length, 1);
    assert.equal(h.appended.length, 1);
    assert.equal(h.notifications.length, 0);

    // 磁盘仍不可写时重放 -> 仍报 persisted_unconfirmed，绝不盲重放 timeline.append
    const replayWhileRo = await engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(replayWhileRo.status, "persisted_unconfirmed");
    assert.equal(h.appended.length, 1, "未确认投递绝不盲重放 timeline.append");

    // 恢复磁盘可写 -> 重放触发对账落盘并去重，仍只追加过 1 次
    failPersistNow = false;
    fs.chmodSync(h.dir, 0o700);
    const reconciled = await engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(reconciled.status, "deduplicated");
    assert.equal(reconciled.state.unconfirmedDeliveries.length, 0);
    assert.equal(h.appended.length, 1);

    // 重启后重新加载 Store 与 Engine，验证恢复且重放去重
    const restarted = h.createEngine();
    assert.ok(
      restarted.getPublicState().deliveredKeys.includes(
        buildDeliveryDedupKey({
          hostId: "host-isolated-1",
          agentId: "agent-hermes-1",
          matterId: DEFAULT_MATTER_ID,
          evidenceVersion: 1,
        }),
      ),
    );
    const afterRestartReplay = await restarted.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(afterRestartReplay.status, "deduplicated");
    assert.equal(h.appended.length, 1);
  } finally {
    h.cleanup();
  }
});

test("CR #4（P1）：斜杠与胶囊交替绑定同一会话统一使用权威 hostId，重放去重且跟进仅一次", async () => {
  const h = createHarness();
  try {
    const engine = h.createEngine();
    engine.setEnabled(true);

    // 入口 1（模拟 /yuguang-bind 不传 hostId）
    const b1 = engine.bindSession({
      agentId: "agent-hermes-1",
      workspaceId: "ws-1",
      provider: "hermes",
    });
    assert.equal(b1.state.binding?.hostId, "host-isolated-1");

    const v1 = await engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(v1.status, "delivered");

    // 入口 2（模拟胶囊弹窗传入不同客户端 host.id）
    const b2 = engine.bindSession({
      hostId: "client-divergent-host-uuid",
      agentId: "agent-hermes-1",
      workspaceId: "ws-1",
      provider: "hermes",
    });
    assert.equal(
      b2.state.binding?.hostId,
      "host-isolated-1",
      "不同入口交替绑定不得分裂权威 hostId",
    );

    // 重放 v1 必须命中去重
    const replayV1 = await engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(replayV1.status, "deduplicated");
    assert.equal(h.appended.length, 1);

    // 开启发布提醒后再次经入口 1 交替绑定，再触发 v1.9 -> 仅跟进一次
    engine.updateMatterAction({
      agentId: "agent-hermes-1",
      matterId: DEFAULT_MATTER_ID,
      action: "watch_release",
    });
    engine.bindSession({
      agentId: "agent-hermes-1",
      workspaceId: "ws-1",
      provider: "hermes",
    });
    const v2a = await engine.ingestSyntheticEvent({
      eventType: "release_v1_9_includes_42",
    });
    const v2b = await engine.ingestSyntheticEvent({
      eventType: "release_v1_9_includes_42",
    });
    assert.equal(v2a.status, "delivered");
    assert.equal(v2b.status, "deduplicated");
    assert.equal(h.appended.length, 2);
  } finally {
    h.cleanup();
  }
});

test("CR #5（P1）：停用/撤权/换助手后在途追问回执绝不复活旧授权；失败或拒绝不恢复旧授权；旧卡不可绕过最新约束", async () => {
  let releaseInFlightSend!: () => void;
  let holdSend = false;
  let failSend = false;

  const h = createHarness({
    onSend() {
      if (failSend) {
        throw new Error("network timeout");
      }
      if (holdSend) {
        return new Promise<void>((resolve) => {
          releaseInFlightSend = resolve;
        });
      }
    },
  });

  try {
    const engine = h.createEngine();
    engine.setEnabled(true);
    engine.bindSession({
      agentId: "agent-hermes-1",
      workspaceId: "ws-1",
      provider: "hermes",
    });
    await engine.ingestSyntheticEvent({ eventType: "initial_feedback_mismatch" });

    // 1) 停用态拦截追问
    engine.setEnabled(false);
    const disabledAsk = await engine.askFollowUp({
      agentId: "agent-hermes-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "停用后追问",
    });
    assert.equal(disabledAsk.status, "blocked_disabled");
    assert.equal(h.sentPrompts.length, 0);

    // 2) 重新开启后先确认一次成功授权，随后拒绝授权 -> 撤销授权；随后发送失败 -> 不得恢复旧授权
    engine.setEnabled(true);
    const okAsk = await engine.askFollowUp({
      agentId: "agent-hermes-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "首次追问",
    });
    assert.equal(okAsk.status, "sent");
    assert.equal(okAsk.state.authorizations[0]!.authorized, true);

    const declined = await engine.askFollowUp({
      agentId: "agent-hermes-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: false,
    });
    assert.equal(declined.status, "declined");
    assert.equal(declined.state.authorizations[0]!.authorized, false);

    failSend = true;
    const failed = await engine.askFollowUp({
      agentId: "agent-hermes-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "发送失败测试",
    });
    assert.equal(failed.status, "send_failed");
    assert.equal(failed.state.authorizations[0]!.authorized, false, "失败绝不能恢复旧授权");
    failSend = false;

    // 3) 在途发送期间停用插件 -> 异步返回后绝不复活授权
    holdSend = true;
    const inFlightDisable = engine.askFollowUp({
      agentId: "agent-hermes-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "在途停用测试",
    });
    engine.setEnabled(false);
    releaseInFlightSend();
    const resAfterDisable = await inFlightDisable;
    assert.equal(resAfterDisable.status, "blocked_stale_state");
    assert.equal(resAfterDisable.state.authorizations[0]!.authorized, false);

    // 4) 在途发送期间换助手 -> 异步返回后绝不复活旧助手授权
    engine.setEnabled(true);
    const inFlightSwitch = engine.askFollowUp({
      agentId: "agent-hermes-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "在途换助手测试",
    });
    engine.bindSession({
      agentId: "agent-acp-alt-2",
      workspaceId: "ws-1",
      provider: "mock-acp-alt",
    });
    releaseInFlightSend();
    const resAfterSwitch = await inFlightSwitch;
    assert.equal(resAfterSwitch.status, "blocked_stale_state");
    assert.equal(
      engine.getPublicState("agent-hermes-1").authorizations[0]!.authorized,
      false,
    );
    holdSend = false;

    // 5) 切回后推送 v2，旧卡 v1 不可绕过最新证据版本约束
    engine.bindSession({
      agentId: "agent-hermes-1",
      workspaceId: "ws-1",
      provider: "hermes",
    });
    engine.updateMatterAction({
      agentId: "agent-hermes-1",
      matterId: DEFAULT_MATTER_ID,
      action: "watch_release",
    });
    await engine.ingestSyntheticEvent({ eventType: "release_v1_9_includes_42" });
    const oldCardAsk = await engine.askFollowUp({
      agentId: "agent-hermes-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "用旧卡 v1 尝试绕过",
    });
    assert.equal(oldCardAsk.status, "blocked_version_mismatch");
  } finally {
    h.cleanup();
  }
});

test("CR #6（P1）：无记录/未订阅拦截 v1.9；仅 watching 且版本严格递增才跟进；乱序旧版本不倒退不污染", async () => {
  const h = createHarness();
  try {
    const engine = h.createEngine();
    engine.setEnabled(true);
    engine.bindSession({
      agentId: "agent-hermes-1",
      workspaceId: "ws-1",
      provider: "hermes",
    });

    // 1) 无事项记录直接收到 v1.9 -> 必须拦截且不污染后续
    const noRecordV2 = await engine.ingestSyntheticEvent({
      eventType: "release_v1_9_includes_42",
    });
    assert.equal(noRecordV2.status, "suppressed_not_watching");
    assert.equal(h.appended.length, 0);
    assert.equal(h.notifications.length, 0);

    // 2) 正常投递 v1（状态 new，未订阅），再收到 v1.9 -> 必须拦截
    const v1 = await engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(v1.status, "delivered");
    const unsubscribedV2 = await engine.ingestSyntheticEvent({
      eventType: "release_v1_9_includes_42",
    });
    assert.equal(unsubscribedV2.status, "suppressed_not_watching");
    assert.equal(h.appended.length, 1);

    // 3) 订阅后收到 v3（跳过 v2，模拟网络乱序场景）-> 正常跟进
    engine.updateMatterAction({
      agentId: "agent-hermes-1",
      matterId: DEFAULT_MATTER_ID,
      action: "watch_release",
    });
    const subscribedV3 = await engine.ingestSyntheticEvent({
      eventType: "release_v1_9_includes_42",
      evidenceVersion: 3,
    });
    assert.equal(subscribedV3.status, "delivered");
    assert.equal(subscribedV3.state.matters[0]!.latestEvidenceVersion, 3);
    assert.equal(subscribedV3.state.matters[0]!.status, "followed_up");
    assert.equal(h.appended.length, 2);

    // 4) 乱序后到从未投递过的旧版本 v2（未命中 dedupKey）-> 必须拦截为 suppressed_stale_version，且不倒退不污染
    const outOfOrder = await engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 2,
    });
    assert.equal(outOfOrder.status, "suppressed_stale_version");
    assert.equal(h.appended.length, 2);
    assert.equal(engine.getPublicState().matters[0]!.latestEvidenceVersion, 3);
    assert.equal(engine.getPublicState().matters[0]!.status, "followed_up");

    // 5) 重新订阅后更高版本 v4 仍可正常跟进，未受乱序输入污染
    engine.updateMatterAction({
      agentId: "agent-hermes-1",
      matterId: DEFAULT_MATTER_ID,
      action: "watch_release",
    });
    const v4 = await engine.ingestSyntheticEvent({
      eventType: "release_v1_9_includes_42",
      evidenceVersion: 4,
    });
    assert.equal(v4.status, "delivered");
    assert.equal(v4.state.matters[0]!.latestEvidenceVersion, 4);
    assert.equal(h.appended.length, 3);
  } finally {
    h.cleanup();
  }
});

test("CR #7（P1）：通知定位严格匹配 hostId+agentId+cardId（同事项 v1/v2 仅 v2 高亮）且单次消费不重复滚动", () => {
  const focusStore = new NotificationFocusStore();
  const v1Card = {
    hostId: "host-isolated-1",
    agentId: "agent-hermes-1",
    cardId: "yuguang-card-paperboat-export-blank-42-v1-agent-he",
  };
  const v2Card = {
    hostId: "host-isolated-1",
    agentId: "agent-hermes-1",
    cardId: "yuguang-card-paperboat-export-blank-42-v2-agent-he",
  };
  const otherHostV2 = { ...v2Card, hostId: "host-other" };
  const otherAgentV2 = { ...v2Card, agentId: "agent-other" };

  const focusId = focusStore.nextFocusId();
  const target = {
    focusId,
    hostId: v2Card.hostId,
    agentId: v2Card.agentId,
    matterId: DEFAULT_MATTER_ID,
    cardId: v2Card.cardId,
    evidenceVersion: 2,
    openedAt: Date.now(),
  };
  focusStore.set(target);

  assert.equal(matchesFocusTarget(v2Card, target), true, "v2 卡精确命中");
  assert.equal(matchesFocusTarget(v1Card, target), false, "同事项 v1 卡绝不能被连带高亮");
  assert.equal(matchesFocusTarget(otherHostV2, target), false, "不同 hostId 不匹配");
  assert.equal(matchesFocusTarget(otherAgentV2, target), false, "不同 agentId 不匹配");

  // 单次消费：本地触发后，服务端 ACK / 流式回复 / 状态重绘绝不再触发二次滚动
  assert.equal(focusStore.tryConsumeScroll(focusId, v2Card), true);
  assert.equal(focusStore.tryConsumeScroll(focusId, v2Card), false);
  assert.equal(focusStore.tryConsumeScroll(focusId, v2Card), false);

  // 新一次通知点击产生新 focusId 时可再消费一次
  const focusId2 = focusStore.nextFocusId();
  assert.equal(focusStore.tryConsumeScroll(focusId2, v2Card), true);
  assert.equal(focusStore.tryConsumeScroll(focusId2, v2Card), false);
});

test("CR #8（P1）：换 ACP Agent B 后不重放初始事件即可重新授权续办；B 客户端响应与 B 模型实收均零泄露旧助手 A 信息", async () => {
  const h = createHarness();
  try {
    const engine = h.createEngine();
    engine.setEnabled(true);
    engine.bindSession({
      agentId: "agent-hermes-A",
      workspaceId: "ws-1",
      provider: "hermes",
    });
    await engine.ingestSyntheticEvent({ eventType: "initial_feedback_mismatch" });
    await engine.askFollowUp({
      agentId: "agent-hermes-A",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "旧助手A私有草稿追问内容",
    });
    assert.equal(h.sentPrompts.length, 1);

    // 切换到新 ACP Agent B（不重放任何初始事件）
    const switched = engine.bindSession({
      agentId: "agent-acp-alt-B",
      workspaceId: "ws-1",
      provider: "mock-acp-alt",
    });
    assert.equal(switched.switchedFromAgentId, "agent-hermes-A");
    assert.equal(switched.clearedPreviousAuthorizations, true);

    // 断言 1：B 客户端响应状态（bindSession 返回 + getPublicState(B)）仅含最小必要摘要与重新授权入口，零泄露 A 信息
    for (const clientState of [
      switched.state,
      engine.getPublicState("agent-acp-alt-B"),
      engine.getPublicState(),
    ]) {
      const serialized = JSON.stringify(clientState);
      assert.equal(clientState.matters.length, 0, "B 不直接继承 A 的完整卡片与原始证据");
      assert.equal(clientState.authorizations.length, 0, "B 初始无任何授权记录");
      assert.equal(clientState.continuableMatters.length, 1, "B 可见当前事项最小续办入口");
      assert.equal(clientState.continuableMatters[0]!.matterId, DEFAULT_MATTER_ID);
      assert.equal(clientState.continuableMatters[0]!.evidenceVersion, 1);
      assert.equal(clientState.continuableMatters[0]!.requiresReauthorization, true);
      assert.doesNotMatch(serialized, /林溪/, "B 客户端状态绝不泄露旧助手原始邮件人名");
      assert.doesNotMatch(serialized, /我在纸舟 v1\.8 上导出 PDF/, "B 客户端状态绝不泄露原始邮件全文");
      assert.doesNotMatch(serialized, /旧助手A私有草稿追问内容/, "B 客户端状态绝不泄露 A 的历史追问/草稿");
      assert.doesNotMatch(serialized, /lastAskPromptPreview/, "B 客户端状态绝不含提示词预览字段");
      assert.doesNotMatch(serialized, /agent-hermes-A/, "B 客户端状态绝不泄露旧助手 A 标识");
    }

    // 旧助手 A 越权发送必须被拦截
    const oldAgentBlocked = await engine.askFollowUp({
      agentId: "agent-hermes-A",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "越权发送",
    });
    assert.equal(oldAgentBlocked.status, "blocked_unbound");
    assert.equal(h.sentPrompts.length, 1);

    // 断言 2：不重放初始事件，直接在 B 上显式重新授权并追问 -> B 模型实收仅含最小授权摘要与 B 的问题
    const altAsk = await engine.askFollowUp({
      agentId: "agent-acp-alt-B",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "请 B 助手给出稳妥处理建议",
    });
    assert.equal(altAsk.status, "sent");
    assert.equal(h.sentPrompts.length, 2);
    const bReceived = h.sentPrompts[1]!;
    assert.equal(bReceived.agentId, "agent-acp-alt-B");
    assert.match(bReceived.text, /#42/);
    assert.match(bReceived.text, /请 B 助手给出稳妥处理建议/);
    assert.doesNotMatch(bReceived.text, /林溪/, "B 模型实收绝不含旧邮件人名");
    assert.doesNotMatch(bReceived.text, /我在纸舟 v1\.8 上导出 PDF/, "B 模型实收绝不含原始邮件全文");
    assert.doesNotMatch(bReceived.text, /旧助手A私有草稿追问内容/, "B 模型实收绝不含旧助手追问或草稿");
    assert.doesNotMatch(bReceived.text, /agent-hermes-A/, "B 模型实收绝不含旧助手标识");
  } finally {
    h.cleanup();
  }
});

test("CR #10（P2）：/yuguang-trigger v1 后串行 /yuguang-trigger missing 不去重冲突且缺证据安全降级", async () => {
  const h = createHarness();
  try {
    const engine = h.createEngine();
    engine.setEnabled(true);
    engine.bindSession({
      agentId: "agent-hermes-1",
      workspaceId: "ws-1",
      provider: "hermes",
    });

    // 与 index.client.tsx /yuguang-trigger 相同：不传自定义 matterId 串行触发 v1 与 missing
    const v1 = await engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    const missing = await engine.ingestSyntheticEvent({
      eventType: "missing_evidence_sample",
    });

    assert.equal(v1.status, "delivered");
    assert.equal(missing.status, "delivered", "missing 演练样本必须拥有独立默认 matterId 不与 v1 冲突");
    assert.notEqual(v1.dedupKey, missing.dedupKey);
    assert.equal(h.appended.length, 2);
    assert.equal(
      (h.appended[1]!.item as { data: { matterId: string } }).data.matterId,
      DEFAULT_MISSING_EVIDENCE_MATTER_ID,
    );

    const degraded = await engine.askFollowUp({
      agentId: "agent-hermes-1",
      matterId: DEFAULT_MISSING_EVIDENCE_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "请基于缺证据样本分析",
    });
    assert.equal(degraded.status, "degraded_missing_evidence");
    assert.equal(h.sentPrompts.length, 0);
  } finally {
    h.cleanup();
  }
});

test("A组 #5（红绿回归）：同 host/agentId 切换 Provider A→B→A 必须增加代次、撤权隔离、阻断迟到回执复活且不继承旧状态", async () => {
  const pendingResolves: Array<() => void> = [];
  let holdSend = false;
  let notifySendStarted: (() => void) | null = null;

  const h = createHarness({
    onSend() {
      if (holdSend) {
        notifySendStarted?.();
        return new Promise<void>((resolve) => {
          pendingResolves.push(resolve);
        });
      }
    },
  });

  try {
    const engine = h.createEngine();
    engine.setEnabled(true);

    // 1) Provider A 绑定（gen 1）并投递 v1 + 成功授权追问
    const bindA1 = engine.bindSession({
      agentId: "agent-same-1",
      workspaceId: "ws-1",
      agentTitle: "同一个显示名",
      provider: "provider-a",
    });
    const genA1 = bindA1.state.bindingGeneration;

    const v1 = await engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(v1.status, "delivered");
    assert.equal(h.sentPrompts.length, 0, "后台投递卡片必须零推理");

    const askA1 = await engine.askFollowUp({
      agentId: "agent-same-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "Provider A 私有问题草稿",
    });
    assert.equal(askA1.status, "sent");
    assert.equal(askA1.state.authorizations[0]!.authorized, true);
    assert.equal(askA1.state.authorizations[0]!.askCount, 1);

    // 2) 同 host/agentId 在途发送（gen 1，等待真实进入 send() 后再切换 Provider A -> B -> A）
    holdSend = true;
    const sendStarted = new Promise<void>((resolve) => {
      notifySendStarted = resolve;
    });
    const lateReceiptFromA1 = engine.askFollowUp({
      agentId: "agent-same-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "迟到回执验证",
    });
    await sendStarted;

    const bindB = engine.bindSession({
      agentId: "agent-same-1",
      workspaceId: "ws-1",
      agentTitle: "同一个显示名",
      provider: "provider-b",
    });
    assert.ok(
      bindB.state.bindingGeneration > genA1,
      "同 host/agentId 切换 Provider A→B 必须递增 bindingGeneration",
    );
    assert.equal(bindB.clearedPreviousAuthorizations, true, "必须撤销旧 Provider A 授权");
    assert.equal(bindB.state.authorizations.length, 0, "Provider B 不得继承 A 的授权记录或 askCount");
    assert.equal(bindB.state.matters.length, 0, "Provider B 不得直接继承 A 的完整卡片与原始证据");
    assert.equal(bindB.state.continuableMatters.length, 1, "Provider B 无需重放初始事件即可看到最小续办摘要");
    const serializedB = JSON.stringify(bindB.state);
    assert.doesNotMatch(serializedB, /林溪/, "B 状态不得泄露 A 的原始邮件人名");
    assert.doesNotMatch(serializedB, /我在纸舟 v1\.8 上导出 PDF/, "B 状态不得泄露 A 的原始邮件全文");
    assert.doesNotMatch(serializedB, /Provider A 私有问题草稿/, "B 状态不得泄露 A 的问题草稿");

    // 3) 再从 B 切回 A（A->B->A）：代次继续递增，迟到回执绝不能复活 gen 1 授权
    const bindA2 = engine.bindSession({
      agentId: "agent-same-1",
      workspaceId: "ws-1",
      agentTitle: "同一个显示名",
      provider: "provider-a",
    });
    assert.ok(
      bindA2.state.bindingGeneration > bindB.state.bindingGeneration,
      "A→B→A 切回仍必须继续递增代次",
    );
    holdSend = false;
    for (const resolve of pendingResolves) resolve();
    const lateRes = await lateReceiptFromA1;
    assert.equal(
      lateRes.status,
      "blocked_stale_state",
      "A→B→A 后迟到的 gen 1 发送回执绝不得重新授权",
    );
    assert.equal(
      engine.getPublicState("agent-same-1").authorizations.some((a) => a.authorized),
      false,
      "A→B→A 后旧授权绝不得复活",
    );

    // 4) 拒绝与显式重确认：未重确认时拒绝保持未授权；显式确认后仅送最小摘要且 queue 不打断
    const declinedA2 = await engine.askFollowUp({
      agentId: "agent-same-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: false,
    });
    assert.equal(declinedA2.status, "declined");
    assert.equal(
      declinedA2.state.authorizations.some((a) => a.authorized),
      false,
    );

    const reconfirmedA2 = await engine.askFollowUp({
      agentId: "agent-same-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "切回 A 后显式重新确认的问题",
    });
    assert.equal(reconfirmedA2.status, "sent");
    const lastSent = h.sentPrompts.at(-1)!;
    assert.deepEqual(lastSent.options, { activeTurnBehavior: "queue" });
    assert.doesNotMatch(lastSent.text, /林溪/);
    assert.doesNotMatch(lastSent.text, /Provider A 私有问题草稿/);
    assert.match(lastSent.text, /切回 A 后显式重新确认的问题/);
  } finally {
    h.cleanup();
  }
});

test("A组 #8（红绿回归）：B 有旧 v1、A 有更新 v2，切回 B 无需重注初始事件即可选中最新有效 v2 脱敏证据", async () => {
  const h = createHarness();
  try {
    const engine = h.createEngine();
    engine.setEnabled(true);

    // 1) B 持有旧 v1
    engine.bindSession({
      agentId: "agent-acp-alt-B",
      workspaceId: "ws-1",
      provider: "mock-acp-alt",
    });
    const bV1 = await engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(bV1.status, "delivered");

    // 2) 切换到 A 并更新至 v2
    engine.bindSession({
      agentId: "agent-hermes-A",
      workspaceId: "ws-1",
      provider: "hermes",
    });
    const aV1 = await engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(aV1.status, "delivered");
    engine.updateMatterAction({
      agentId: "agent-hermes-A",
      matterId: DEFAULT_MATTER_ID,
      action: "watch_release",
    });
    const aV2 = await engine.ingestSyntheticEvent({
      eventType: "release_v1_9_includes_42",
    });
    assert.equal(aV2.status, "delivered");
    await engine.askFollowUp({
      agentId: "agent-hermes-A",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 2,
      confirmed: true,
      userQuestion: "旧助手A私有草稿_绝不可泄露给B",
    });

    // 3) 切回 B（绝不重注初始事件）
    const backToB = engine.bindSession({
      agentId: "agent-acp-alt-B",
      workspaceId: "ws-1",
      provider: "mock-acp-alt",
    });
    const cm = backToB.state.continuableMatters.find(
      (item) => item.matterId === DEFAULT_MATTER_ID,
    );
    assert.ok(
      cm,
      "B 虽然本地持有旧 v1，但 A 已有更新 v2 时切回 B 必须暴露最新续办事项",
    );
    assert.equal(cm.evidenceVersion, 2, "必须选择更新的 v2 脱敏证据，不得被 B 的旧 v1 遮蔽");
    assert.match(cm.authorizedSummary, /v1\.9/);
    assert.equal(cm.requiresReauthorization, true);
    const serializedB = JSON.stringify(backToB.state.continuableMatters);
    assert.doesNotMatch(serializedB, /林溪/);
    assert.doesNotMatch(serializedB, /旧助手A私有草稿_绝不可泄露给B/);
    assert.doesNotMatch(serializedB, /agent-hermes-A/);

    // 4) B 拿旧 v1 追问必须被版本校验阻断，不得发旧摘要
    const staleAsk = await engine.askFollowUp({
      agentId: "agent-acp-alt-B",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "尝试用旧 v1 提交",
    });
    assert.equal(staleAsk.status, "blocked_version_mismatch");
    assert.equal(h.sentPrompts.length, 1);

    // 5) B 显式重新授权并按最新 v2 续办：实收必须为 v2 最小摘要，且通过发送后代次/版本复核
    const freshAsk = await engine.askFollowUp({
      agentId: "agent-acp-alt-B",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 2,
      confirmed: true,
      userQuestion: "请基于最新 v2 脱敏证据给建议",
    });
    assert.equal(freshAsk.status, "sent");
    assert.equal(h.sentPrompts.length, 2);
    const bReceived = h.sentPrompts[1]!;
    assert.equal(bReceived.agentId, "agent-acp-alt-B");
    assert.match(bReceived.text, /证据版本 v2/);
    assert.match(bReceived.text, /v1\.9/);
    assert.match(bReceived.text, /请基于最新 v2 脱敏证据给建议/);
    assert.doesNotMatch(bReceived.text, /林溪/);
    assert.doesNotMatch(bReceived.text, /我在纸舟 v1\.8 上导出 PDF/);
    assert.doesNotMatch(bReceived.text, /旧助手A私有草稿_绝不可泄露给B/);
    assert.doesNotMatch(bReceived.text, /agent-hermes-A/);
  } finally {
    h.cleanup();
  }
});
