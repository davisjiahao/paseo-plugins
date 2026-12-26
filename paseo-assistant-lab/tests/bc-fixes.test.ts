import assert from "node:assert/strict";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAssistantLabServer } from "../index.server";
import { AssistantLabEngine } from "../server/engine";
import { AssistantLabStore } from "../server/store";
import {
  askFollowUpRpc,
  focusMatterAckRpc,
  getLabStateRpc,
  labStateSubscription,
  updateMatterActionRpc,
} from "../shared/contracts";
import {
  ASSISTANT_LAB_CARD_KIND,
  ASSISTANT_LAB_CARD_VERSION,
  DEFAULT_MATTER_ID,
  buildDeliveryDedupKey,
  type LabPublicState,
} from "../shared/types";

interface TimelineEntry {
  seq: number;
  item: {
    type: "plugin";
    id: string;
    pluginId: string;
    kind: string;
    version: number;
    data: Record<string, unknown>;
  };
}

function createSharedTimelineHarness(options: {
  readonly hostId?: string;
  readonly onAppend?: (
    agentId: string,
    item: Record<string, unknown>,
    nextSeq: number,
  ) => Promise<{ seq: number; epoch: string }> | { seq: number; epoch: string };
  readonly supportRefetch?: boolean;
  readonly refetchGap?: boolean;
  readonly refetchError?: Error;
  readonly pageSize?: number;
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-r3-b3-"));
  const stateFile = path.join(dir, "state.json");
  const timeline: TimelineEntry[] = [];
  const notifications: Array<Record<string, unknown>> = [];
  const sentPrompts: Array<{ agentId: string; text: string }> = [];
  let appendCalls = 0;
  let seq = 0;

  const makePaseo = (cfg: {
    supportRefetch?: boolean;
    refetchGap?: boolean;
    refetchError?: Error;
    pageSize?: number;
  } = {}) => ({
    agents: {
      ref(agentId: string) {
        const supportRefetch = cfg.supportRefetch ?? options.supportRefetch ?? true;
        const timelineHandle: Record<string, unknown> = {
          async append(item: Record<string, unknown>) {
            appendCalls += 1;
            const nextSeq = seq + 1;
            if (options.onAppend) {
              const res = await options.onAppend(agentId, item, nextSeq);
              seq = Math.max(seq, res.seq);
              timeline.push({
                seq: res.seq,
                item: {
                  type: "plugin",
                  id: String(item.id),
                  pluginId: "paseo-assistant-lab",
                  kind: String(item.kind ?? ASSISTANT_LAB_CARD_KIND),
                  version: Number(item.version ?? ASSISTANT_LAB_CARD_VERSION),
                  data: structuredClone((item.data ?? {}) as Record<string, unknown>),
                },
              });
              return res;
            }
            seq = nextSeq;
            timeline.push({
              seq,
              item: {
                type: "plugin",
                id: String(item.id),
                pluginId: "paseo-assistant-lab",
                kind: String(item.kind ?? ASSISTANT_LAB_CARD_KIND),
                version: Number(item.version ?? ASSISTANT_LAB_CARD_VERSION),
                data: structuredClone((item.data ?? {}) as Record<string, unknown>),
              },
            });
            return { seq, epoch: "ep-r3" };
          },
        };
        if (supportRefetch) {
          timelineHandle.refetch = async (req: {
            direction?: "tail" | "before" | "after";
            cursor?: { epoch: string; seq: number };
            limit?: number;
          } = {}) => {
            if (cfg.refetchError ?? options.refetchError) {
              throw (cfg.refetchError ?? options.refetchError)!;
            }
            const limit = Math.min(req.limit ?? 100, cfg.pageSize ?? options.pageSize ?? 100);
            let eligible = timeline;
            if (req.direction === "before" && req.cursor) {
              eligible = timeline.filter((entry) => entry.seq < req.cursor!.seq);
            }
            const slice = eligible.slice(-limit);
            const hasOlder = eligible.length > slice.length;
            const firstSeq = slice[0]?.seq ?? 0;
            const lastSeq = slice.at(-1)?.seq ?? 0;
            return {
              requestId: "req-refetch",
              agentId,
              agent: null,
              direction: req.direction ?? "tail",
              projection: "projected" as const,
              epoch: "ep-r3",
              reset: false,
              staleCursor: false,
              gap: Boolean(cfg.refetchGap ?? options.refetchGap),
              window: {
                minSeq: timeline[0]?.seq ?? 0,
                maxSeq: timeline.at(-1)?.seq ?? 0,
                nextSeq: (timeline.at(-1)?.seq ?? 0) + 1,
              },
              startCursor: slice.length > 0 ? { epoch: "ep-r3", seq: firstSeq } : null,
              endCursor: slice.length > 0 ? { epoch: "ep-r3", seq: lastSeq } : null,
              hasOlder,
              hasNewer: false,
              entries: slice.map((e) => ({
                seqStart: e.seq,
                seqEnd: e.seq,
                item: e.item,
              })),
              error: null,
            };
          };
        }
        return {
          timeline: timelineHandle,
          async send(text: string) {
            sentPrompts.push({ agentId, text });
          },
        };
      },
    },
  });

  const notificationsMock = {
    async send(input: unknown) {
      notifications.push(input as Record<string, unknown>);
      return { status: "sent" as const, notificationId: `notif-${notifications.length}` };
    },
  };

  const createInstance = (instOpts: {
    hostId?: string;
    supportRefetch?: boolean;
    refetchGap?: boolean;
    refetchError?: Error;
    pageSize?: number;
  } = {}) =>
    new AssistantLabEngine({
      store: new AssistantLabStore(stateFile),
      hostId: instOpts.hostId ?? options.hostId,
      notifications: notificationsMock,
      getPaseo: () => makePaseo(instOpts) as never,
      logger: { info() {}, warn() {}, error() {} },
    });

  return {
    dir,
    stateFile,
    timeline,
    notifications,
    sentPrompts,
    getAppendCalls: () => appendCalls,
    createInstance,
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

test("B组 #3a：append 成功后最终落盘失败，立刻丢弃原进程内存（禁止同进程补写），新实例恢复可写后重放必须核对原卡且不重发", async () => {
  let failFinalPersist = true;
  let targetDir = "";
  const h = createSharedTimelineHarness({
    hostId: "host-b3",
    onAppend(_agentId, _item, nextSeq) {
      if (failFinalPersist) {
        // 模拟 timeline.append 已成功写入独立时间线后，本地磁盘变为只读导致最终状态落盘失败
        fs.chmodSync(targetDir, 0o500);
      }
      return { seq: nextSeq, epoch: "ep-r3" };
    },
  });
  targetDir = h.dir;

  try {
    // 进程 1：开启、绑定并投递（写意图成功 -> append 成功 -> 最终落盘失败）
    const proc1 = h.createInstance();
    proc1.setEnabled(true);
    proc1.bindSession({
      agentId: "agent-b3-1",
      workspaceId: "ws-b3",
      provider: "provider-a",
    });

    const firstRes = await proc1.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(firstRes.status, "persisted_unconfirmed");
    assert.equal(firstRes.timelineSeq, 1);
    assert.equal(firstRes.notificationStatus, "skipped");
    assert.equal(h.timeline.length, 1, "独立时间线应已保留原卡");
    assert.equal(h.getAppendCalls(), 1);
    assert.equal(h.notifications.length, 0);

    // 关键：立刻丢弃进程 1，绝不在原进程补写或重放！
    failFinalPersist = false;
    fs.chmodSync(h.dir, 0o700);

    // 进程 2（全新 store + engine，零原进程内存）：恢复可写后重放同一事件
    const proc2 = h.createInstance();
    const expectedKey = buildDeliveryDedupKey({
      hostId: "host-b3",
      agentId: "agent-b3-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
    });
    assert.equal(
      proc2.getPublicState().unconfirmedDeliveries.length,
      1,
      "重启后新实例必须从磁盘读取到待确认意图（而非仅依赖旧进程内存 Map）",
    );

    const replay = await proc2.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(replay.status, "deduplicated", "新实例经时间线核对原卡后必须去重对账，不得重复追加");
    assert.equal(replay.timelineSeq, 1);
    assert.equal(replay.notificationStatus, "skipped");
    assert.equal(h.getAppendCalls(), 1, "绝不能第二次调用 timeline.append");
    assert.equal(h.timeline.length, 1, "独立时间线必须只有原卡");
    assert.ok(proc2.getPublicState().deliveredKeys.includes(expectedKey));
    assert.equal(proc2.getPublicState().matters.length, 1);
    assert.equal(proc2.getPublicState().unconfirmedDeliveries.length, 0);
  } finally {
    h.cleanup();
  }
});

test("B组 #3b：写待确认意图失败时零追加；区分明确拒绝与回执不明；无 refetch 能力如实留缺口且禁盲重发", async () => {
  // 1) 写意图失败 -> 零追加
  const hIntentFail = createSharedTimelineHarness({ hostId: "host-b3-intent" });
  try {
    const engine = hIntentFail.createInstance();
    engine.setEnabled(true);
    engine.bindSession({
      agentId: "agent-b3-2",
      workspaceId: "ws-b3",
      provider: "provider-a",
    });
    fs.chmodSync(hIntentFail.dir, 0o500);
    await assert.rejects(() =>
      engine.ingestSyntheticEvent({ eventType: "initial_feedback_mismatch" }),
    );
    assert.equal(hIntentFail.getAppendCalls(), 0, "写待确认意图失败必须零追加");
    assert.equal(hIntentFail.timeline.length, 0);
  } finally {
    hIntentFail.cleanup();
  }

  // 2) 明确拒绝 -> 清除意图并返回 append_rejected，不伪装成已追加也不永远卡死
  let rejectOnce = true;
  const hReject = createSharedTimelineHarness({
    hostId: "host-b3-reject",
    onAppend() {
      if (rejectOnce) {
        rejectOnce = false;
        throw new Error("Invalid plugin timeline kind: bad.kind");
      }
      return { seq: 1, epoch: "ep-r3" };
    },
  });
  try {
    const engine = hReject.createInstance();
    engine.setEnabled(true);
    engine.bindSession({
      agentId: "agent-b3-3",
      workspaceId: "ws-b3",
      provider: "provider-a",
    });
    const rej = await engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(rej.status, "append_rejected");
    assert.equal(rej.notificationStatus, "skipped");
    assert.equal(rej.state.unconfirmedDeliveries.length, 0, "明确拒绝应清除待确认意图");
    assert.equal(hReject.timeline.length, 0);
  } finally {
    hReject.cleanup();
  }

  // 3) 回执不明（超时/断连）-> 保留持久化意图，重启到无 refetch 宿主如实报缺口且零盲重发；有 gap 也禁盲重发
  const hUnknown = createSharedTimelineHarness({
    hostId: "host-b3-unknown",
    onAppend() {
      throw new Error("socket hang up during append");
    },
  });
  try {
    const proc1 = hUnknown.createInstance();
    proc1.setEnabled(true);
    proc1.bindSession({
      agentId: "agent-b3-4",
      workspaceId: "ws-b3",
      provider: "provider-a",
    });
    const unk = await proc1.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(unk.status, "persisted_unconfirmed");
    assert.equal(hUnknown.getAppendCalls(), 1);

    // 重启到不支持 timeline.refetch 的宿主 -> 如实留缺口且禁盲重发
    const procNoRefetch = hUnknown.createInstance({ supportRefetch: false });
    const noRefetchRes = await procNoRefetch.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(noRefetchRes.status, "persisted_unconfirmed");
    assert.match(noRefetchRes.reason, /refetch|核对|能力缺口/);
    assert.equal(hUnknown.getAppendCalls(), 1, "无核对能力时严禁盲重发");

    // 重启到有 gap 的 refetch 宿主 -> 仍禁盲重发且不虚报成功
    const procGap = hUnknown.createInstance({ supportRefetch: true, refetchGap: true });
    const gapRes = await procGap.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
    });
    assert.equal(gapRes.status, "persisted_unconfirmed");
    assert.equal(hUnknown.getAppendCalls(), 1, "核对有 gap 时严禁盲重发");
  } finally {
    hUnknown.cleanup();
  }
});

test("B组 #4：无环境 hostId + 自定义 hostLabel 初始化投卡、重启、交替入口重绑重放恢复同一权威宿主身份；不同真实宿主不串用", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-r3-b4-"));
  const stateFile = path.join(dir, "state.json");
  const prevEnvHostId = process.env.PASEO_ASSISTANT_LAB_HOST_ID;
  delete process.env.PASEO_ASSISTANT_LAB_HOST_ID;
  let appendCalls = 0;

  const makeFakeServer = (
    hostLabel: string,
    settingsDelayMs = 0,
  ) => {
    const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
    const fakeServer = {
      registerSettings() {
        return {
          async read() {
            if (settingsDelayMs > 0) {
              await new Promise((r) => setTimeout(r, settingsDelayMs));
            }
            return {
              status: "ready" as const,
              revision: "1",
              values: {
                enabled: false,
                notificationsEnabled: true,
                hostLabel,
              },
            };
          },
          subscribe() {
            return () => {};
          },
        };
      },
      addHook() {
        return () => {};
      },
      handle(contract: { name: string }, handler: (input: unknown, ctx: unknown) => unknown) {
        rpcHandlers.set(contract.name, handler);
      },
      notifications: {
        async send() {
          return { status: "sent" as const, notificationId: "notif-b4" };
        },
      },
    };
    return { fakeServer, rpcHandlers };
  };

  const fakePaseo = {
    agents: {
      ref() {
        return {
          timeline: {
            async append() {
              appendCalls += 1;
              return { seq: appendCalls, epoch: "ep-b4" };
            },
          },
          async send() {},
        };
      },
    },
  };

  let dispose1: (() => Promise<void>) | null = null;
  let dispose2: (() => Promise<void>) | null = null;
  let disposeOther: (() => Promise<void>) | null = null;
  try {
    // 1) 无环境 hostId + 自定义 hostLabel="studio-custom-mac"，初始化并立即绑定投卡
    const s1 = makeFakeServer("studio-custom-mac", 15);
    dispose1 = createAssistantLabServer(s1.fakeServer as never, {
      store: new AssistantLabStore(stateFile),
      eventBridgePort: null,
      logger: { info() {}, warn() {}, error() {} },
    });
    await s1.rpcHandlers.get("assistant-lab.set-enabled")!({ enabled: true }, { paseo: fakePaseo });
    const b1 = (await s1.rpcHandlers.get("assistant-lab.bind-session")!(
      { agentId: "agent-b4-1", workspaceId: "ws-b4", provider: "provider-a" },
      { paseo: fakePaseo },
    )) as { state: { hostId: string; binding: { hostId: string }; bindingGeneration: number } };
    assert.equal(b1.state.hostId, "studio-custom-mac", "首次无环境 hostId 绑定必须使用自定义 hostLabel");
    assert.equal(b1.state.binding.hostId, "studio-custom-mac");
    const ev1 = (await s1.rpcHandlers.get("assistant-lab.ingest-synthetic-event")!(
      { eventType: "initial_feedback_mismatch" },
      { paseo: fakePaseo },
    )) as { status: string };
    assert.equal(ev1.status, "delivered");
    assert.equal(appendCalls, 1);
    await dispose1();
    dispose1 = null;

    // 2) 重启（模拟 settings 仍未完成且后续返回默认 "isolated-lab"）：必须同步恢复权威 hostId="studio-custom-mac"
    const s2 = makeFakeServer("isolated-lab", 25);
    dispose2 = createAssistantLabServer(s2.fakeServer as never, {
      store: new AssistantLabStore(stateFile),
      eventBridgePort: null,
      logger: { info() {}, warn() {}, error() {} },
    });
    const stAfterRestart = (await s2.rpcHandlers.get("assistant-lab.get-state")!(
      { agentId: "agent-b4-1" },
      { paseo: fakePaseo },
    )) as { hostId: string; matters: unknown[]; bindingGeneration: number };
    assert.equal(stAfterRestart.hostId, "studio-custom-mac", "重启后必须立刻恢复同一权威宿主身份");
    assert.equal(stAfterRestart.matters.length, 1, "重启后原事项必须仍在");

    // 交替入口重绑（模拟胶囊传入漂移 hostId）并重放 v1 -> 代次不变且去重
    const bAlt = (await s2.rpcHandlers.get("assistant-lab.bind-session")!(
      {
        hostId: "client-divergent-host",
        agentId: "agent-b4-1",
        workspaceId: "ws-b4",
        provider: "provider-a",
      },
      { paseo: fakePaseo },
    )) as { state: { hostId: string; bindingGeneration: number; matters: unknown[] } };
    assert.equal(bAlt.state.hostId, "studio-custom-mac");
    assert.equal(bAlt.state.bindingGeneration, b1.state.bindingGeneration);
    assert.equal(bAlt.state.matters.length, 1);
    const replay = (await s2.rpcHandlers.get("assistant-lab.ingest-synthetic-event")!(
      { eventType: "initial_feedback_mismatch" },
      { paseo: fakePaseo },
    )) as { status: string };
    assert.equal(replay.status, "deduplicated");
    assert.equal(appendCalls, 1);
    await dispose2();
    dispose2 = null;

    // 3) 不同真实宿主（显式 hostId="real-host-2"）绝不串用原宿主事项、授权、续办或审计
    const sOther = makeFakeServer("real-host-2", 0);
    disposeOther = createAssistantLabServer(sOther.fakeServer as never, {
      store: new AssistantLabStore(stateFile),
      hostId: "real-host-2",
      eventBridgePort: null,
      logger: { info() {}, warn() {}, error() {} },
    });
    const otherStateBefore = (await sOther.rpcHandlers.get("assistant-lab.get-state")!(
      { agentId: "agent-b4-1" },
      { paseo: fakePaseo },
    )) as { hostId: string; matters: unknown[]; continuableMatters: unknown[]; deliveredKeys: string[]; recentAudit: Array<{ hostId: string }> };
    assert.equal(otherStateBefore.hostId, "real-host-2");
    assert.equal(otherStateBefore.matters.length, 0);
    assert.equal(otherStateBefore.continuableMatters.length, 0);
    assert.equal(otherStateBefore.deliveredKeys.length, 0);
    assert.ok(otherStateBefore.recentAudit.every((e) => e.hostId === "real-host-2"));

    const otherBind = (await sOther.rpcHandlers.get("assistant-lab.bind-session")!(
      { agentId: "agent-b4-1", workspaceId: "ws-b4", provider: "provider-a" },
      { paseo: fakePaseo },
    )) as { state: { hostId: string; continuableMatters: unknown[] } };
    assert.equal(otherBind.state.hostId, "real-host-2");
    assert.equal(otherBind.state.continuableMatters.length, 0, "不同真实宿主绝不得跨宿主继承续办事项");
  } finally {
    if (dispose1) await dispose1();
    if (dispose2) await dispose2();
    if (disposeOther) await disposeOther();
    if (prevEnvHostId === undefined) delete process.env.PASEO_ASSISTANT_LAB_HOST_ID;
    else process.env.PASEO_ASSISTANT_LAB_HOST_ID = prevEnvHostId;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("B组 #6：watching 一次订阅遇同事项 v2/v3 并发（双顺序可控 deferred）仅一次追加与通知，不死等第二个 append、不覆盖在途忽略、不锁死无关事项", async () => {
  const createDeferred = <T,>() => {
    let resolve!: (val: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };

  for (const order of [
    [2, 3],
    [3, 2],
  ] as const) {
    let holdAppend = false;
    let firstStarted!: () => void;
    const startedPromise = new Promise<void>((r) => {
      firstStarted = r;
    });
    const gate = createDeferred<{ seq: number; epoch: string }>();
    const appendEvents: Array<{ matterId: string; version: number }> = [];
    const matterAppendCount = new Map<string, number>();

    const h = createSharedTimelineHarness({
      hostId: `host-b6-${order.join("-")}`,
      async onAppend(_agentId, item, nextSeq) {
        const data = item.data as { matterId: string; evidenceVersion: number };
        appendEvents.push({ matterId: data.matterId, version: data.evidenceVersion });
        const cur = (matterAppendCount.get(data.matterId) ?? 0) + 1;
        matterAppendCount.set(data.matterId, cur);
        if (holdAppend && data.matterId === DEFAULT_MATTER_ID) {
          if (cur === 2) {
            firstStarted();
            await gate.promise;
          }
        }
        return { seq: nextSeq, epoch: "ep-b6" };
      },
    });

    try {
      const engine = h.createInstance();
      engine.setEnabled(true);
      engine.bindSession({
        agentId: "agent-b6-1",
        workspaceId: "ws-b6",
        provider: "provider-a",
      });

      // 投递 v1 并开启单次 watching 订阅
      await engine.ingestSyntheticEvent({ eventType: "initial_feedback_mismatch" });
      engine.updateMatterAction({
        agentId: "agent-b6-1",
        matterId: DEFAULT_MATTER_ID,
        action: "watch_release",
      });
      const notifBefore = h.notifications.length;
      const appendsBefore = appendEvents.length;

      holdAppend = true;
      const pFirst = engine.ingestSyntheticEvent({
        eventType: "release_v1_9_includes_42",
        evidenceVersion: order[0],
      });
      const pSecond = engine.ingestSyntheticEvent({
        eventType: "release_v1_9_includes_42",
        evidenceVersion: order[1],
      });

      // 等待第一条真正进入 append，并让微任务充分推进，核验第二条不得并发进入 append
      await startedPromise;
      await new Promise((r) => setImmediate(r));
      assert.equal(
        matterAppendCount.get(DEFAULT_MATTER_ID),
        2,
        `顺序 v${order[0]}->v${order[1]}：第一条未完成时另一条不得同时追加（含前置 v1 共 2 次）`,
      );

      // 无关事项不得被该事项锁死
      const unrelatedRes = await engine.ingestSyntheticEvent({
        eventType: "initial_feedback_mismatch",
        matterId: "matter-unrelated",
      });
      assert.equal(unrelatedRes.status, "delivered", "无关事项不得被串行锁阻塞");

      // 只放行第一条 deferred，绝不死等第二个 append
      gate.resolve({ seq: 99, epoch: "ep-b6" });
      const [rFirst, rSecond] = await Promise.all([pFirst, pSecond]);
      assert.equal(rFirst.status, "delivered");
      assert.equal(rSecond.status, "suppressed_not_watching");
      assert.equal(matterAppendCount.get(DEFAULT_MATTER_ID), 2);
      assert.equal(appendEvents.length - appendsBefore, 2, "总计仅目标事项 1 次 + 无关事项 1 次");
      assert.equal(
        h.notifications.length - notifBefore,
        2,
        "通知仅目标事项跟进 1 次 + 无关事项 1 次",
      );

      // 重复重放与旧版本负例
      const dup = await engine.ingestSyntheticEvent({
        eventType: "release_v1_9_includes_42",
        evidenceVersion: order[0],
      });
      assert.equal(dup.status, "deduplicated");
      const stale = await engine.ingestSyntheticEvent({
        eventType: "initial_feedback_mismatch",
        evidenceVersion: 1,
      });
      assert.equal(stale.status, "deduplicated");
      assert.equal(matterAppendCount.get(DEFAULT_MATTER_ID), 2);
    } finally {
      h.cleanup();
    }
  }

  // 在途忽略不覆盖：v2 在途期间用户 dismiss，放行后 v2 与排队 v3 均不得覆盖 dismissed 或发通知
  {
    const gate = createDeferred<void>();
    let started!: () => void;
    const startedP = new Promise<void>((r) => {
      started = r;
    });
    let hold = false;
    let mainAppends = 0;
    const h = createSharedTimelineHarness({
      hostId: "host-b6-dismiss",
      async onAppend(_agentId, item, nextSeq) {
        const data = item.data as { matterId: string };
        if (data.matterId === DEFAULT_MATTER_ID) {
          mainAppends += 1;
          if (hold && mainAppends === 2) {
            started();
            await gate.promise;
          }
        }
        return { seq: nextSeq, epoch: "ep-b6" };
      },
    });
    try {
      const engine = h.createInstance();
      engine.setEnabled(true);
      engine.bindSession({
        agentId: "agent-b6-2",
        workspaceId: "ws-b6",
        provider: "provider-a",
      });
      await engine.ingestSyntheticEvent({ eventType: "initial_feedback_mismatch" });
      engine.updateMatterAction({
        agentId: "agent-b6-2",
        matterId: DEFAULT_MATTER_ID,
        action: "watch_release",
      });
      const notifBefore = h.notifications.length;
      hold = true;
      const p2 = engine.ingestSyntheticEvent({
        eventType: "release_v1_9_includes_42",
        evidenceVersion: 2,
      });
      const p3 = engine.ingestSyntheticEvent({
        eventType: "release_v1_9_includes_42",
        evidenceVersion: 3,
      });
      await startedP;
      engine.updateMatterAction({
        agentId: "agent-b6-2",
        matterId: DEFAULT_MATTER_ID,
        action: "dismiss",
      });
      gate.resolve();
      const [r2, r3] = await Promise.all([p2, p3]);
      assert.equal(r2.status, "suppressed_dismissed");
      assert.equal(r3.status, "suppressed_dismissed");
      assert.equal(engine.getPublicState().matters[0]!.status, "dismissed");
      assert.equal(h.notifications.length, notifBefore);
      assert.equal(mainAppends, 2);
    } finally {
      h.cleanup();
    }
  }
});

test("C组 #7（组件替身+真实引擎红绿）：快速连点不同卡与回执乱序只认最新；刷新/卸载重建零重滚；流式推送不抢位置；后续新点击仍可定位", async () => {
  const scrollCalls: string[] = [];
  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    querySelector(selector: string) {
      const m = selector.match(/data-testid="yuguang-card-([^"]+)"/);
      if (!m) return null;
      const cardId = m[1]!;
      return {
        scrollIntoView() {
          scrollCalls.push(cardId);
        },
      };
    },
  };

  const makeCardHarness = (
    rpcHandlers: Map<string, (input: unknown) => Promise<unknown> | unknown>,
  ) => {
    let states: unknown[] = [];
    let stateCursor = 0;
    let memos: Array<{ deps: unknown[]; value: unknown }> = [];
    let memoCursor = 0;
    let effects: Array<{
      deps?: unknown[];
      create: () => void | (() => void);
      cleanup?: () => void;
      pending: boolean;
    }> = [];
    let effectCursor = 0;
    const rpcCache = new Map<string, (input: unknown) => Promise<unknown>>();
    const subListeners = new Set<(event: LabPublicState) => void>();

    const depsEqual = (a?: unknown[], b?: unknown[]) =>
      Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));

    const reactStub = {
      Fragment: Symbol("Fragment"),
      useState<T>(init: T | (() => T)) {
        const idx = stateCursor++;
        if (!(idx in states)) {
          states[idx] = typeof init === "function" ? (init as () => T)() : init;
        }
        const setState = (next: T | ((prev: T) => T)) => {
          const prev = states[idx] as T;
          states[idx] = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
        };
        return [states[idx] as T, setState] as const;
      },
      useMemo<T>(factory: () => T, deps: unknown[]): T {
        const idx = memoCursor++;
        const prev = memos[idx];
        if (prev && depsEqual(prev.deps, deps)) return prev.value as T;
        const value = factory();
        memos[idx] = { deps, value };
        return value;
      },
      useEffect(create: () => void | (() => void), deps?: unknown[]) {
        const idx = effectCursor++;
        const prev = effects[idx];
        if (!prev || !depsEqual(prev.deps, deps)) {
          effects[idx] = { deps, create, cleanup: prev?.cleanup, pending: true };
        }
      },
    };
    const makeEl = (type: unknown, props: Record<string, unknown> | null, key?: unknown) => ({
      type,
      props: { ...(props ?? {}), ...(key !== undefined ? { key } : {}) },
    });
    const jsxStub = { Fragment: reactStub.Fragment, jsx: makeEl, jsxs: makeEl };
    const rnStub = {
      Platform: { OS: "web" },
      Pressable: "Pressable",
      Text: "Text",
      TextInput: "TextInput",
      View: "View",
    };
    const pluginClientStub = {
      useRpc: (contract: { name: string }) => {
        let fn = rpcCache.get(contract.name);
        if (!fn) {
          fn = async (input: unknown) => {
            const handler = rpcHandlers.get(contract.name);
            if (!handler) throw new Error(`Missing RPC handler: ${contract.name}`);
            return handler(input);
          };
          rpcCache.set(contract.name, fn);
        }
        return fn;
      },
      useSubscription: (
        contract: { name: string },
        _input: unknown,
        onEvent: (event: LabPublicState) => void,
      ) => {
        if (contract.name === labStateSubscription.name) subListeners.add(onEvent);
      },
    };
    const pluginUiStub = { Icon: "Icon" };
    type ModuleLoadFn = (req: string, parent: unknown, isMain: boolean) => unknown;
    const origLoad = (Module as unknown as { _load: ModuleLoadFn })._load;
    const loadWithStubs = <T>(fn: () => T): T => {
      (Module as unknown as { _load: ModuleLoadFn })._load = (req, parent, isMain) => {
        if (req === "react") return reactStub;
        if (req === "react/jsx-runtime" || req === "react/jsx-dev-runtime") return jsxStub;
        if (req === "react-native") return rnStub;
        if (req === "@getpaseo/plugin/client") return pluginClientStub;
        if (req === "@getpaseo/plugin/client/ui") return pluginUiStub;
        return origLoad(req, parent, isMain);
      };
      try {
        return fn();
      } finally {
        (Module as unknown as { _load: ModuleLoadFn })._load = origLoad;
      }
    };
    const loadModule = <T>(relPath: string): T =>
      loadWithStubs(() => {
        const fullPath = path.resolve(import.meta.dirname, relPath);
        delete require.cache[fullPath];
        return require(fullPath) as T;
      });
    return {
      loadModule,
      render(Comp: (p: Record<string, unknown>) => unknown, props: Record<string, unknown>) {
        stateCursor = 0;
        memoCursor = 0;
        effectCursor = 0;
        subListeners.clear();
        return loadWithStubs(() => Comp(props));
      },
      async flushEffects() {
        for (const eff of effects) {
          if (eff.pending) {
            eff.pending = false;
            eff.cleanup?.();
            const ret = eff.create();
            eff.cleanup = typeof ret === "function" ? ret : undefined;
          }
        }
        await new Promise((r) => setImmediate(r));
      },
      async pushSubscription(event: LabPublicState) {
        for (const listener of [...subListeners]) listener(event);
        await new Promise((r) => setImmediate(r));
      },
      unmount() {
        for (const eff of effects) eff.cleanup?.();
        states = [];
        memos = [];
        effects = [];
        subListeners.clear();
      },
    };
  };

  const mockTheme = {
    colors: {
      surface0: "#fff",
      surface1: "#f5f5f5",
      surface2: "#eee",
      border: "#ddd",
      foreground: "#111",
      foregroundMuted: "#666",
      accent: "#06c",
      statusSuccess: "#080",
      statusWarning: "#c60",
      statusDanger: "#c00",
    },
    fontSize: { base: 14, sm: 12 },
  };

  const h = createSharedTimelineHarness({ hostId: "host-c7" });
  const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown> | unknown>();
  try {
    const engine = h.createInstance();
    engine.setEnabled(true);
    engine.bindSession({
      agentId: "agent-c7-1",
      workspaceId: "ws-c7",
      provider: "provider-a",
    });
    const ev1 = await engine.ingestSyntheticEvent({ eventType: "initial_feedback_mismatch" });
    const cardV1 = ev1.state.matters[0]!.latestCard;
    engine.updateMatterAction({
      agentId: "agent-c7-1",
      matterId: DEFAULT_MATTER_ID,
      action: "watch_release",
    });
    const ev2 = await engine.ingestSyntheticEvent({ eventType: "release_v1_9_includes_42" });
    const cardV2 = ev2.state.matters[0]!.latestCard;

    rpcHandlers.set(getLabStateRpc.name, (input) =>
      engine.getPublicState((input as { agentId?: string }).agentId),
    );
    rpcHandlers.set(updateMatterActionRpc.name, (input) =>
      engine.updateMatterAction(input as Parameters<typeof engine.updateMatterAction>[0]),
    );
    rpcHandlers.set(askFollowUpRpc.name, (input) =>
      engine.askFollowUp(input as Parameters<typeof engine.askFollowUp>[0]),
    );
    rpcHandlers.set(focusMatterAckRpc.name, (input) => ({
      ok: true,
      state: engine.recordFocusedTarget(
        input as Parameters<typeof engine.recordFocusedTarget>[0],
      ),
    }));
    // 动态绑定消费 RPC（若已导出），避免红灯期因缺符号变夹具抛错
    const contractsMod = (await import("../shared/contracts")) as Record<string, { name?: string }>;
    const consumeRpcName = contractsMod.consumeFocusAckRpc?.name;
    if (consumeRpcName) {
      rpcHandlers.set(consumeRpcName, (input) => {
        const fn = (engine as unknown as Record<string, (i: unknown) => unknown>).consumeFocusedTarget;
        return { ok: true, state: fn ? fn.call(engine, input) : engine.getPublicState() };
      });
    }

    const focusMod = await import("../client/notification-focus");
    const focusStore = focusMod.notificationFocusStore;
    focusStore.resetForTest();

    // 1) 快速连点不同卡（先 v1 再 v2），模拟 server 回执乱序：v2 先到、v1 后到
    const clickTime = Date.now();
    const focusId1 = focusStore.nextFocusId();
    const focusId2 = focusStore.nextFocusId();
    const t1 = {
      focusId: focusId1,
      clientSeq: 1,
      hostId: cardV1.hostId,
      agentId: cardV1.agentId,
      matterId: cardV1.matterId,
      cardId: cardV1.cardId,
      evidenceVersion: 1,
      openedAt: clickTime,
    };
    const t2 = {
      focusId: focusId2,
      clientSeq: 2,
      hostId: cardV2.hostId,
      agentId: cardV2.agentId,
      matterId: cardV2.matterId,
      cardId: cardV2.cardId,
      evidenceVersion: 2,
      openedAt: clickTime,
    };
    // 客户端本地先后更新：最新为 v2
    focusStore.set(t1);
    focusStore.set(t2);
    // 服务端回执乱序：v2 先落盘，迟到 v1 后到达
    engine.recordFocusedTarget(t2);
    engine.recordFocusedTarget(t1);
    assert.equal(
      engine.getPublicState("agent-c7-1").focusedTarget?.cardId,
      cardV2.cardId,
      "回执乱序时迟到的 v1 不得覆盖最新的 v2 定位目标",
    );

    // 挂载真实 MatterTimelineCard（v1 与 v2 双卡同屏）
    const c1 = makeCardHarness(rpcHandlers);
    const c2 = makeCardHarness(rpcHandlers);
    const Card1 = c1.loadModule<{ MatterTimelineCard: (p: Record<string, unknown>) => unknown }>(
      "../client/matter-card.tsx",
    ).MatterTimelineCard;
    const Card2 = c2.loadModule<{ MatterTimelineCard: (p: Record<string, unknown>) => unknown }>(
      "../client/matter-card.tsx",
    ).MatterTimelineCard;
    const props1 = { agentId: cardV1.agentId, item: { data: cardV1 }, theme: mockTheme, layout: { compact: false } };
    const props2 = { agentId: cardV2.agentId, item: { data: cardV2 }, theme: mockTheme, layout: { compact: false } };

    c1.render(Card1, props1);
    c2.render(Card2, props2);
    await c1.flushEffects();
    await c2.flushEffects();
    c1.render(Card1, props1);
    c2.render(Card2, props2);
    await c1.flushEffects();
    await c2.flushEffects();

    assert.deepEqual(scrollCalls, [cardV2.cardId], "快速连点后应仅滚动最新目标 v2 一次，绝不滚动 v1");

    // 2) 后续状态推送 / 流式回复刷新不重滚
    await c2.pushSubscription(engine.getPublicState("agent-c7-1"));
    c2.render(Card2, props2);
    await c2.flushEffects();
    assert.deepEqual(scrollCalls, [cardV2.cardId], "后续流式推送不得重滚");

    // 3) 卸载重建 + 清空内存 focusStore（模拟页面整页刷新）后无新点击 -> 严禁再次滚动
    c1.unmount();
    c2.unmount();
    focusStore.resetForTest();
    // 卸载重建时模拟重新加载模块或新建组件
    const r1 = makeCardHarness(rpcHandlers);
    const r2 = makeCardHarness(rpcHandlers);
    const Card1R = r1.loadModule<{ MatterTimelineCard: (p: Record<string, unknown>) => unknown }>(
      "../client/matter-card.tsx",
    ).MatterTimelineCard;
    const Card2R = r2.loadModule<{ MatterTimelineCard: (p: Record<string, unknown>) => unknown }>(
      "../client/matter-card.tsx",
    ).MatterTimelineCard;
    r1.render(Card1R, props1);
    r2.render(Card2R, props2);
    await r1.flushEffects();
    await r2.flushEffects();
    r1.render(Card1R, props1);
    r2.render(Card2R, props2);
    await r1.flushEffects();
    await r2.flushEffects();

    assert.deepEqual(
      scrollCalls,
      [cardV2.cardId],
      "刷新/卸载重建后（内存 Set 已清空）无新点击严禁重复滚动旧目标 v2",
    );

    // 4) 之后用户发起全新点击（v1）仍能精确定位滚动一次
    const focusId3 = focusStore.nextFocusId();
    const t3 = {
      focusId: focusId3,
      clientSeq: 3,
      hostId: cardV1.hostId,
      agentId: cardV1.agentId,
      matterId: cardV1.matterId,
      cardId: cardV1.cardId,
      evidenceVersion: 1,
      openedAt: clickTime + 10,
    };
    focusStore.set(t3);
    engine.recordFocusedTarget(t3);
    r1.render(Card1R, props1);
    r2.render(Card2R, props2);
    await r1.flushEffects();
    await r2.flushEffects();
    assert.deepEqual(
      scrollCalls,
      [cardV2.cardId, cardV1.cardId],
      "后续用户新点击 v1 仍必须精确滚动定位一次",
    );
    r1.unmount();
    r2.unmount();
  } finally {
    if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = prevDoc;
    h.cleanup();
  }
});
