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
  consumeFocusAckRpc,
  getLabStateRpc,
  labStateSubscription,
  updateMatterActionRpc,
} from "../shared/contracts";
import {
  DEFAULT_MATTER_ID,
  buildDeliveryDedupKey,
  type LabPublicState,
} from "../shared/types";

function readRawState(stateFile: string) {
  return JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
    hostId: string | null;
    enabled: boolean;
    bindingGeneration: number;
    authRevision: number;
    binding: {
      hostId: string;
      agentId: string;
      provider: string;
      handlerKey?: string;
      handlerSessionId?: string;
      identitySource?: string;
    } | null;
    matters: Record<string, { hostId: string; agentId: string; matterId: string }>;
    authorizations: Record<
      string,
      {
        hostId: string;
        agentId: string;
        matterId: string;
        provider: string;
        handlerKey?: string;
        bindingGeneration?: number;
        authRevision?: number;
        authorized: boolean;
        askCount: number;
      }
    >;
    deliveredKeys: string[];
    auditLog: Array<{ hostId: string; agentId: string; kind: string; detail: string }>;
  };
}

test("R4 #4：显式 H1 切显式 H2（同 agentId 与处理者、未重绑）不得返回或使用 H1 绑定、发送或旧去重空间；H2 显式重绑及同宿主恢复正例可用", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-r4-4-"));
  const stateFile = path.join(dir, "state.json");
  let appendCount = 0;
  let sendCount = 0;
  let notifCount = 0;
  const sentTargets: Array<{ agentId: string; text: string }> = [];

  const makePaseo = () => ({
    agents: {
      ref(agentId: string) {
        return {
          timeline: {
            async append() {
              appendCount += 1;
              return { seq: appendCount, epoch: "ep-r4-4" };
            },
          },
          async send(text: string) {
            sendCount += 1;
            sentTargets.push({ agentId, text });
          },
        };
      },
    },
  });

  const notifications = {
    async send() {
      notifCount += 1;
      return { status: "sent" as const, notificationId: `notif-${notifCount}` };
    },
  };

  try {
    // 1) H1 显式绑定、投递 v1 并完成一次有效授权确认
    const h1 = new AssistantLabEngine({
      store: new AssistantLabStore(stateFile),
      hostId: "H1",
      notifications,
      getPaseo: () => makePaseo() as never,
      logger: { info() {}, warn() {}, error() {} },
    });
    h1.setEnabled(true);
    const b1 = h1.bindSession({
      agentId: "agent-same-1",
      workspaceId: "ws-same",
      provider: "hermes",
    });
    assert.equal(b1.state.binding?.hostId, "H1");
    const ev1 = await h1.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
      matterId: DEFAULT_MATTER_ID,
    });
    assert.equal(ev1.status, "delivered");
    assert.equal(appendCount, 1);
    const ask1 = await h1.askFollowUp({
      agentId: "agent-same-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "H1 初始授权问题",
    });
    assert.equal(ask1.status, "sent");
    assert.equal(sendCount, 1);

    // 2) 同一状态切显式 H2（同 agentId、同 provider，尚未重绑）
    const h2 = new AssistantLabEngine({
      store: new AssistantLabStore(stateFile),
      hostId: "H2",
      notifications,
      getPaseo: () => makePaseo() as never,
      logger: { info() {}, warn() {}, error() {} },
    });

    const pubDefault = h2.getPublicState();
    assert.equal(pubDefault.hostId, "H2");
    assert.equal(pubDefault.binding, null, "H2 重绑前默认公开态不得返回 H1 binding");
    assert.equal(pubDefault.matters.length, 0);
    assert.equal(pubDefault.continuableMatters.length, 0);
    assert.equal(pubDefault.authorizations.length, 0);
    assert.equal(pubDefault.deliveredKeys.length, 0);
    assert.ok(pubDefault.recentAudit.every((e) => e.hostId === "H2"));

    const pubFiltered = h2.getPublicState("agent-same-1");
    assert.equal(pubFiltered.hostId, "H2");
    assert.equal(pubFiltered.binding, null, "H2 重绑前按同 agentId 查询仍不得返回 H1 binding");
    assert.equal(pubFiltered.matters.length, 0);
    assert.equal(pubFiltered.continuableMatters.length, 0);
    assert.equal(pubFiltered.authorizations.length, 0);
    assert.equal(pubFiltered.deliveredKeys.length, 0);
    assert.ok(pubFiltered.recentAudit.every((e) => e.hostId === "H2"));

    // 未重绑时，用 H1 旧事项确认发送必须被阻断（发送增量 0）
    const sendBeforeH2Ask = sendCount;
    const askH2Unbound = await h2.askFollowUp({
      agentId: "agent-same-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "H2 未重绑尝试借用 H1 事项发送",
    });
    assert.equal(askH2Unbound.status, "blocked_unbound");
    assert.equal(askH2Unbound.sentPrompt, null);
    assert.equal(sendCount - sendBeforeH2Ask, 0, "H2 未重绑模拟发送增量必须为 0");
    assert.equal(askH2Unbound.state.binding, null);

    // 未重绑时，事件投递必须 blocked_unbound，不得复用 H1 去重空间或追加
    const appendBeforeH2Ev = appendCount;
    const notifBeforeH2Ev = notifCount;
    const evH2Unbound = await h2.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
      matterId: DEFAULT_MATTER_ID,
    });
    assert.equal(evH2Unbound.status, "blocked_unbound");
    assert.equal(evH2Unbound.dedupKey, null, "H2 未重绑不得返回或沿用 H1 去重键");
    assert.equal(appendCount - appendBeforeH2Ev, 0, "H2 未重绑不得追加卡片");
    assert.equal(notifCount - notifBeforeH2Ev, 0, "H2 未重绑不得发通知");

    // 验证未靠清空历史过关：重绑前 H1 历史仍在盘上
    const rawBeforeRebind = readRawState(stateFile);
    assert.equal(rawBeforeRebind.binding?.hostId, "H1");
    assert.ok(Object.values(rawBeforeRebind.matters).some((m) => m.hostId === "H1"));

    // 3) H2 明确绑定后合法新事项投递与重新授权正例
    const b2 = h2.bindSession({
      agentId: "agent-same-1",
      workspaceId: "ws-same",
      provider: "hermes",
    });
    assert.equal(b2.state.hostId, "H2");
    assert.equal(b2.state.binding?.hostId, "H2");
    assert.equal(b2.state.continuableMatters.length, 0, "跨宿主不得继承 H1 续办摘要");
    assert.equal(b2.state.matters.length, 0);
    assert.equal(b2.state.authorizations.length, 0);

    const h2DedupKey = buildDeliveryDedupKey({
      hostId: "H2",
      agentId: "agent-same-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
    });
    const evH2Bound = await h2.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
      matterId: DEFAULT_MATTER_ID,
    });
    assert.equal(evH2Bound.status, "delivered");
    assert.equal(evH2Bound.dedupKey, h2DedupKey, "H2 显式绑定后必须使用 H2 独立去重键");
    assert.equal(appendCount, 2);

    const askH2Bound = await h2.askFollowUp({
      agentId: "agent-same-1",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "H2 显式重绑后的合法追问",
    });
    assert.equal(askH2Bound.status, "sent");
    assert.equal(sendCount, 2);
    assert.equal(askH2Bound.state.authorizations.length, 1);
    assert.equal(askH2Bound.state.authorizations[0]?.hostId, "H2");
    assert.equal(askH2Bound.state.authorizations[0]?.authorized, true);

    const rawAfterRebind = readRawState(stateFile);
    assert.ok(
      Object.values(rawAfterRebind.matters).some((m) => m.hostId === "H1"),
      "H2 显式重绑不得清空 H1 历史事项",
    );
    const h1AuthAfterRebind = Object.values(rawAfterRebind.authorizations).find(
      (a) => a.hostId === "H1",
    );
    assert.equal(h1AuthAfterRebind?.authorized, false, "H2 重绑后原 H1 授权应保持撤销");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("R4 #4 正例：无环境 hostId + 自定义 hostLabel 同宿主重启恢复去重", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-r4-4-pos-"));
  const stateFile = path.join(dir, "state.json");
  const prevEnv = process.env.PASEO_ASSISTANT_LAB_HOST_ID;
  delete process.env.PASEO_ASSISTANT_LAB_HOST_ID;
  let appendCount = 0;

  const makeServer = (hostLabel: string) => {
    const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
    return {
      handlers,
      server: {
        registerSettings() {
          return {
            async read() {
              return {
                status: "ready" as const,
                revision: "1",
                values: { enabled: false, notificationsEnabled: true, hostLabel },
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
        handle(contract: { name: string }, fn: (input: unknown, ctx: unknown) => unknown) {
          handlers.set(contract.name, fn);
        },
        notifications: {
          async send() {
            return { status: "sent" as const, notificationId: "notif-pos" };
          },
        },
      },
    };
  };

  const paseo = {
    agents: {
      ref() {
        return {
          timeline: {
            async append() {
              appendCount += 1;
              return { seq: appendCount, epoch: "ep-pos" };
            },
          },
          async send() {},
        };
      },
    },
  };

  let dispose1: (() => Promise<void>) | null = null;
  let dispose2: (() => Promise<void>) | null = null;
  try {
    const s1 = makeServer("studio-r4-label");
    dispose1 = createAssistantLabServer(s1.server as never, {
      store: new AssistantLabStore(stateFile),
      eventBridgePort: null,
      logger: { info() {}, warn() {}, error() {} },
    });
    await s1.handlers.get("assistant-lab.set-enabled")!({ enabled: true }, { paseo });
    const b1 = (await s1.handlers.get("assistant-lab.bind-session")!(
      { agentId: "agent-r4-pos", workspaceId: "ws-pos", provider: "hermes" },
      { paseo },
    )) as { state: { hostId: string; binding: { hostId: string } | null; bindingGeneration: number } };
    assert.equal(b1.state.hostId, "studio-r4-label");
    assert.equal(b1.state.binding?.hostId, "studio-r4-label");
    const ev1 = (await s1.handlers.get("assistant-lab.ingest-synthetic-event")!(
      { eventType: "initial_feedback_mismatch" },
      { paseo },
    )) as { status: string };
    assert.equal(ev1.status, "delivered");
    await dispose1();
    dispose1 = null;

    const s2 = makeServer("isolated-lab");
    dispose2 = createAssistantLabServer(s2.server as never, {
      store: new AssistantLabStore(stateFile),
      eventBridgePort: null,
      logger: { info() {}, warn() {}, error() {} },
    });
    const st2 = (await s2.handlers.get("assistant-lab.get-state")!(
      { agentId: "agent-r4-pos" },
      { paseo },
    )) as { hostId: string; binding: { hostId: string } | null; matters: unknown[] };
    assert.equal(st2.hostId, "studio-r4-label");
    assert.equal(st2.binding?.hostId, "studio-r4-label");
    assert.equal(st2.matters.length, 1);

    const replay = (await s2.handlers.get("assistant-lab.ingest-synthetic-event")!(
      { eventType: "initial_feedback_mismatch" },
      { paseo },
    )) as { status: string };
    assert.equal(replay.status, "deduplicated");
    assert.equal(appendCount, 1);
  } finally {
    if (dispose1) await dispose1();
    if (dispose2) await dispose2();
    if (prevEnv === undefined) delete process.env.PASEO_ASSISTANT_LAB_HOST_ID;
    else process.env.PASEO_ASSISTANT_LAB_HOST_ID = prevEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeDeferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test("R4 #5（受控引擎，无/有 refresh 双变体）：A 在途仅 observeHostAgent 换 B 立即失效旧绑定/授权/公开态，旧回执不得新增或恢复授权，B 未重绑确认零新增发送", async () => {
  for (const variant of [
    { caseId: "H1a_hook_only_no_refresh", withRefresh: false },
    { caseId: "H1b_hook_plus_refresh_available", withRefresh: true },
  ] as const) {
    // Subcase 1：无历史授权，首次发送在途（对照 qa-r3-c7-hook-late-receipt.ts）
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `paseo-r4-5-${variant.caseId}-`));
      const stateFile = path.join(dir, "state.json");
      let hostProvider = "hermes";
      let hostSession = "ps-a-1";
      let sendCount = 0;
      const sendStarted = makeDeferred<void>();
      const sendGate = makeDeferred<void>();
      const subEvents: LabPublicState[] = [];

      const engine = new AssistantLabEngine({
        store: new AssistantLabStore(stateFile),
        hostId: "qa-hook-late-host",
        getPaseo: () => ({
          agents: {
            ref(agentId: string) {
              return {
                timeline: {
                  async append() {
                    return { seq: 1, epoch: "ep-r4-5" };
                  },
                },
                async send() {
                  sendCount += 1;
                  if (sendCount === 1) {
                    sendStarted.resolve();
                    await sendGate.promise;
                  }
                },
                refresh: variant.withRefresh
                  ? async () => ({
                      agent: {
                        id: agentId,
                        provider: hostProvider,
                        workspaceId: "ws-h",
                        persistence: { provider: hostProvider, sessionId: hostSession },
                        runtimeInfo: { provider: hostProvider, sessionId: hostSession },
                      },
                    })
                  : undefined,
              };
            },
          },
        }),
        logger: { info() {}, warn() {}, error() {} },
      });

      try {
        engine.subscribe((st) => subEvents.push(st));
        engine.setEnabled(true);
        const agentId = "agent-same-hook-1";
        const matterId = "matter-hook-42";
        if (variant.withRefresh) {
          await engine.bindSessionWithHostVerification({
            agentId,
            workspaceId: "ws-h",
            provider: "hermes",
          });
        } else {
          engine.observeHostAgent({
            id: agentId,
            provider: "hermes",
            workspaceId: "ws-h",
            persistence: { provider: "hermes", sessionId: "ps-a-1" },
          });
          engine.bindSession({ agentId, workspaceId: "ws-h", provider: "hermes" });
        }
        await engine.ingestSyntheticEvent({
          eventType: "initial_feedback_mismatch",
          matterId,
        });

        const beforeSendDisk = readRawState(stateFile);
        assert.equal(beforeSendDisk.binding?.provider, "hermes");
        assert.equal(beforeSendDisk.bindingGeneration, 1);
        assert.equal(beforeSendDisk.authRevision, 1);

        // 启动 A 在途发送
        const askAPromise = engine.askFollowUp({
          agentId,
          matterId,
          evidenceVersion: 1,
          confirmed: true,
          userQuestion: "QA_HOOK_LATE_A",
        });
        await sendStarted.promise;
        assert.equal(sendCount, 1);

        // 仅生命周期钩子观察到同 agentId 切换为 Provider B，无手动重绑、无下一次调用
        const subLenBeforeHook = subEvents.length;
        hostProvider = "yuguang-acp-b";
        hostSession = "ps-b-2";
        engine.observeHostAgent({
          id: agentId,
          provider: "yuguang-acp-b",
          workspaceId: "ws-h",
          persistence: { provider: "yuguang-acp-b", sessionId: "ps-b-2" },
          runtimeInfo: { provider: "yuguang-acp-b", sessionId: "ps-b-2" },
        });

        // 钩子后立刻核验磁盘、公开态与订阅推送
        const afterHookDisk = readRawState(stateFile);
        assert.equal(afterHookDisk.binding, null, `${variant.caseId}: 钩子后磁盘 binding 必须立即清空`);
        assert.equal(afterHookDisk.bindingGeneration, 2, `${variant.caseId}: 钩子后 bindingGeneration 必须立即递增`);
        assert.equal(afterHookDisk.authRevision, 2, `${variant.caseId}: 钩子后 authRevision 必须立即递增`);
        assert.equal(
          Object.values(afterHookDisk.authorizations).some((a) => a.authorized),
          false,
        );

        const pubAfterHook = engine.getPublicState(agentId);
        assert.equal(pubAfterHook.binding, null);
        assert.equal(pubAfterHook.bindingGeneration, 2);
        assert.equal(pubAfterHook.matters.length, 0, `${variant.caseId}: 钩子后不得再暴露旧处理者 matters`);
        assert.equal(pubAfterHook.authorizations.length, 0);
        assert.equal(pubAfterHook.continuableMatters.length, 0);
        assert.ok(subEvents.length > subLenBeforeHook, `${variant.caseId}: 钩子撤销必须立即推送订阅以清空旧输入`);
        assert.equal(subEvents.at(-1)?.binding, null);
        assert.equal(subEvents.at(-1)?.bindingGeneration, 2);

        // 放行 A 的旧迟到回执
        sendGate.resolve();
        const askARes = await askAPromise;
        assert.equal(askARes.status, "blocked_stale_state", `${variant.caseId}: 旧回执必须被判定过期拦截`);
        assert.equal(askARes.sentPrompt, null);

        // 旧回执后核验磁盘与公开态
        const afterLateDisk = readRawState(stateFile);
        assert.equal(afterLateDisk.binding, null);
        assert.equal(afterLateDisk.bindingGeneration, 2);
        assert.equal(afterLateDisk.authRevision, 2);
        assert.equal(
          Object.values(afterLateDisk.authorizations).some((a) => a.authorized),
          false,
          `${variant.caseId}: 旧回执不得新写 authorized=true`,
        );
        const pubAfterLate = engine.getPublicState(agentId);
        assert.equal(pubAfterLate.binding, null);
        assert.equal(pubAfterLate.matters.length, 0);
        assert.equal(pubAfterLate.authorizations.length, 0);

        // B 未重绑确认零新增发送
        const sendBeforeNext = sendCount;
        const nextAskRes = await engine.askFollowUp({
          agentId,
          matterId,
          evidenceVersion: 1,
          confirmed: true,
          userQuestion: "QA_HOOK_NEXT_B_NO_REBIND",
        });
        assert.equal(nextAskRes.status, "blocked_unbound");
        assert.equal(sendCount - sendBeforeNext, 0, `${variant.caseId}: 未重绑追问必须零新增发送`);
        const afterNextDisk = readRawState(stateFile);
        assert.equal(afterNextDisk.binding, null);
        assert.equal(afterNextDisk.bindingGeneration, 2);
        assert.equal(afterNextDisk.authRevision, 2);

        // 正对照：显式重绑到 B 并重新授权续办
        const reboundB = variant.withRefresh
          ? await engine.bindSessionWithHostVerification({
              agentId,
              workspaceId: "ws-h",
              provider: "yuguang-acp-b",
            })
          : engine.bindSession({
              agentId,
              workspaceId: "ws-h",
              provider: "yuguang-acp-b",
            });
        assert.equal(reboundB.state.binding?.provider, "yuguang-acp-b");
        assert.equal(reboundB.state.bindingGeneration, 3);
        assert.equal(reboundB.state.continuableMatters.length, 1);
        assert.doesNotMatch(JSON.stringify(reboundB.state), /QA_HOOK_LATE_A/);

        const sendBeforeBConfirm = sendCount;
        const askB = await engine.askFollowUp({
          agentId,
          matterId,
          evidenceVersion: 1,
          confirmed: true,
          userQuestion: "B 显式重绑确认续办",
        });
        assert.equal(askB.status, "sent");
        assert.equal(sendCount - sendBeforeBConfirm, 1, "B 显式重绑确认后应实收 1 次新请求");
        assert.equal(askB.state.authorizations.length, 1);
        assert.equal(askB.state.authorizations[0]?.handlerKey, "yuguang-acp-b");
        assert.equal(askB.state.authorizations[0]?.authorized, true);
        assert.equal(askB.state.authorizations[0]?.askCount, 1);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // Subcase 2：A 已有有效授权且第二次发送在途，钩子换 B 立即撤销旧授权，迟到回执不得恢复
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `paseo-r4-5-prior-${variant.caseId}-`));
      const stateFile = path.join(dir, "state.json");
      let hostProvider = "hermes";
      let hostSession = "ps-a-1";
      let sendCount = 0;
      const send2Started = makeDeferred<void>();
      const send2Gate = makeDeferred<void>();

      const engine = new AssistantLabEngine({
        store: new AssistantLabStore(stateFile),
        hostId: "qa-hook-prior-host",
        getPaseo: () => ({
          agents: {
            ref(agentId: string) {
              return {
                timeline: {
                  async append() {
                    return { seq: 1, epoch: "ep-r4-5p" };
                  },
                },
                async send() {
                  sendCount += 1;
                  if (sendCount === 2) {
                    send2Started.resolve();
                    await send2Gate.promise;
                  }
                },
                refresh: variant.withRefresh
                  ? async () => ({
                      agent: {
                        id: agentId,
                        provider: hostProvider,
                        workspaceId: "ws-h",
                        persistence: { provider: hostProvider, sessionId: hostSession },
                        runtimeInfo: { provider: hostProvider, sessionId: hostSession },
                      },
                    })
                  : undefined,
              };
            },
          },
        }),
        logger: { info() {}, warn() {}, error() {} },
      });

      try {
        engine.setEnabled(true);
        const agentId = "agent-same-hook-prior";
        const matterId = "matter-hook-prior";
        if (variant.withRefresh) {
          await engine.bindSessionWithHostVerification({
            agentId,
            workspaceId: "ws-h",
            provider: "hermes",
          });
        } else {
          engine.observeHostAgent({
            id: agentId,
            provider: "hermes",
            workspaceId: "ws-h",
            persistence: { provider: "hermes", sessionId: "ps-a-1" },
          });
          engine.bindSession({ agentId, workspaceId: "ws-h", provider: "hermes" });
        }
        await engine.ingestSyntheticEvent({
          eventType: "initial_feedback_mismatch",
          matterId,
        });
        const ask1 = await engine.askFollowUp({
          agentId,
          matterId,
          evidenceVersion: 1,
          confirmed: true,
          userQuestion: "A 首次有效授权",
        });
        assert.equal(ask1.status, "sent");
        assert.equal(ask1.state.authorizations[0]?.authorized, true);
        assert.equal(ask1.state.authorizations[0]?.askCount, 1);

        const ask2Promise = engine.askFollowUp({
          agentId,
          matterId,
          evidenceVersion: 1,
          confirmed: true,
          userQuestion: "A 第二次在途发送",
        });
        await send2Started.promise;

        hostProvider = "yuguang-acp-b";
        hostSession = "ps-b-2";
        engine.observeHostAgent({
          id: agentId,
          provider: "yuguang-acp-b",
          workspaceId: "ws-h",
          persistence: { provider: "yuguang-acp-b", sessionId: "ps-b-2" },
          runtimeInfo: { provider: "yuguang-acp-b", sessionId: "ps-b-2" },
        });

        const diskAfterHook = readRawState(stateFile);
        assert.equal(diskAfterHook.binding, null);
        assert.equal(diskAfterHook.bindingGeneration, 2);
        assert.equal(diskAfterHook.authRevision, 2);
        const aAuthAfterHook = Object.values(diskAfterHook.authorizations);
        assert.equal(aAuthAfterHook.length, 1);
        assert.equal(aAuthAfterHook[0]?.authorized, false, `${variant.caseId}: 已有授权必须被钩子立即撤销`);
        assert.equal(aAuthAfterHook[0]?.askCount, 1);

        send2Gate.resolve();
        const ask2Res = await ask2Promise;
        assert.equal(ask2Res.status, "blocked_stale_state");
        const diskAfterLate = readRawState(stateFile);
        const aAuthAfterLate = Object.values(diskAfterLate.authorizations);
        assert.equal(aAuthAfterLate[0]?.authorized, false, `${variant.caseId}: 旧回执绝不得恢复已有授权`);
        assert.equal(aAuthAfterLate[0]?.askCount, 1, `${variant.caseId}: 旧回执绝不得增加 askCount`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});

test("R4 #5（组件替身）：hook 观测换处理者推送 unbound 状态后，卡片立即清空输入草稿、收起面板并禁用确认", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-r4-5-ui-"));
  const stateFile = path.join(dir, "state.json");
  let sendCount = 0;

  const engine = new AssistantLabEngine({
    store: new AssistantLabStore(stateFile),
    hostId: "host-r4-5-ui",
    getPaseo: () => ({
      agents: {
        ref() {
          return {
            timeline: {
              async append() {
                return { seq: 1, epoch: "ep-ui" };
              },
            },
            async send() {
              sendCount += 1;
            },
          };
        },
      },
    }),
    logger: { info() {}, warn() {}, error() {} },
  });

  type ElNode = { type: unknown; props: Record<string, unknown> };
  const findAll = (node: unknown, pred: (n: ElNode) => boolean, out: ElNode[] = []): ElNode[] => {
    if (!node || typeof node !== "object") return out;
    if (Array.isArray(node)) {
      for (const item of node) findAll(item, pred, out);
      return out;
    }
    const el = node as ElNode;
    if (typeof el.props === "object" && el.props !== null) {
      if (pred(el)) out.push(el);
      findAll(el.props.children, pred, out);
    }
    return out;
  };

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
  const subListeners = new Set<(event: LabPublicState) => void>();
  const rpcCache = new Map<string, (input: unknown) => Promise<unknown>>();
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
  const rpcHandlers = new Map<string, (input: unknown) => unknown>([
    [getLabStateRpc.name, (input) => engine.getPublicState((input as { agentId?: string }).agentId)],
    [updateMatterActionRpc.name, (input) => engine.updateMatterAction(input as Parameters<typeof engine.updateMatterAction>[0])],
    [askFollowUpRpc.name, (input) => engine.askFollowUp(input as Parameters<typeof engine.askFollowUp>[0])],
    [consumeFocusAckRpc.name, (input) => ({ ok: true, state: engine.consumeFocusedTarget(input as Parameters<typeof engine.consumeFocusedTarget>[0]) })],
  ]);
  const origLoad = (Module as unknown as { _load: (r: string, p: unknown, m: boolean) => unknown })._load;
  const withStubs = <T>(fn: () => T): T => {
    (Module as unknown as { _load: (r: string, p: unknown, m: boolean) => unknown })._load = (req, parent, isMain) => {
      if (req === "react") return reactStub;
      if (req === "react/jsx-runtime" || req === "react/jsx-dev-runtime") {
        return { Fragment: reactStub.Fragment, jsx: makeEl, jsxs: makeEl };
      }
      if (req === "react-native") {
        return { Platform: { OS: "web" }, Pressable: "Pressable", Text: "Text", TextInput: "TextInput", View: "View" };
      }
      if (req === "@getpaseo/plugin/client") {
        return {
          useRpc: (contract: { name: string }) => {
            let fn = rpcCache.get(contract.name);
            if (!fn) {
              fn = async (input: unknown) => rpcHandlers.get(contract.name)!(input);
              rpcCache.set(contract.name, fn);
            }
            return fn;
          },
          useSubscription: (contract: { name: string }, _input: unknown, onEvent: (ev: LabPublicState) => void) => {
            if (contract.name === labStateSubscription.name) subListeners.add(onEvent);
          },
        };
      }
      if (req === "@getpaseo/plugin/client/ui") return { Icon: "Icon" };
      return origLoad(req, parent, isMain);
    };
    try {
      return fn();
    } finally {
      (Module as unknown as { _load: (r: string, p: unknown, m: boolean) => unknown })._load = origLoad;
    }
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
  const flushEffects = async () => {
    for (const eff of effects) {
      if (eff.pending) {
        eff.pending = false;
        eff.cleanup?.();
        const ret = eff.create();
        eff.cleanup = typeof ret === "function" ? ret : undefined;
      }
    }
    await new Promise((r) => setImmediate(r));
  };

  try {
    engine.setEnabled(true);
    engine.observeHostAgent({
      id: "agent-ui-hook",
      provider: "hermes",
      workspaceId: "ws-ui",
      persistence: { provider: "hermes", sessionId: "ps-ui-a" },
    });
    engine.bindSession({ agentId: "agent-ui-hook", workspaceId: "ws-ui", provider: "hermes" });
    const ev = await engine.ingestSyntheticEvent({ eventType: "initial_feedback_mismatch" });
    const card = ev.state.matters[0]!.latestCard;

    const Card = withStubs(() => {
      const fullPath = path.resolve(import.meta.dirname, "../client/matter-card.tsx");
      delete require.cache[fullPath];
      return (require(fullPath) as { MatterTimelineCard: (p: Record<string, unknown>) => unknown }).MatterTimelineCard;
    });
    const render = () => {
      stateCursor = 0;
      memoCursor = 0;
      effectCursor = 0;
      subListeners.clear();
      return withStubs(() =>
        Card({ agentId: "agent-ui-hook", item: { data: card }, theme: mockTheme, layout: { compact: false } }),
      );
    };

    engine.subscribe((next) => {
      for (const listener of [...subListeners]) listener(next);
    });

    // 首次渲染并加载绑定状态，打开追问面板并写入 A 草稿
    let tree = render();
    await flushEffects();
    tree = render();
    await flushEffects();
    const askBtn = findAll(tree, (n) => n.props.testID === `yuguang-btn-ask-${card.cardId}`)[0]!;
    (askBtn.props.onPress as () => void)();
    tree = render();
    await flushEffects();
    const input = findAll(tree, (n) => n.props.testID === `yuguang-ask-input-${card.cardId}`)[0]!;
    (input.props.onChangeText as (t: string) => void)("A 私有未发送草稿");
    tree = render();
    assert.equal(
      findAll(tree, (n) => n.props.testID === `yuguang-ask-input-${card.cardId}`)[0]?.props.value,
      "A 私有未发送草稿",
    );

    // 钩子报告同 ID 切 B：订阅立即收到 unbound 新代次
    engine.observeHostAgent({
      id: "agent-ui-hook",
      provider: "yuguang-acp-b",
      workspaceId: "ws-ui",
      persistence: { provider: "yuguang-acp-b", sessionId: "ps-ui-b" },
    });
    tree = render();
    await flushEffects();
    tree = render();
    assert.equal(
      findAll(tree, (n) => n.props.testID === `yuguang-ask-panel-${card.cardId}`).length,
      0,
      "钩子换处理者推送后必须立即收起旧追问面板并清空旧草稿",
    );
    // 即便重新展开追问面板，旧草稿也已清零且确认按钮禁用
    const askBtnAfter = findAll(tree, (n) => n.props.testID === `yuguang-btn-ask-${card.cardId}`)[0]!;
    (askBtnAfter.props.onPress as () => void)();
    tree = render();
    assert.equal(
      findAll(tree, (n) => n.props.testID === `yuguang-ask-input-${card.cardId}`)[0]?.props.value,
      "",
    );
    assert.equal(
      findAll(tree, (n) => n.props.testID === `yuguang-ask-confirm-${card.cardId}`)[0]?.props.disabled,
      true,
    );
    assert.equal(sendCount, 0);
  } finally {
    for (const eff of effects) eff.cleanup?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("R4 #5 正对照：同处理者正常回执（含改标题/补 sessionId）、无关会话事件、不同宿主事件及显式 A→B→A 均不误伤", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-r4-5-pos-"));
  const stateFile = path.join(dir, "state.json");
  let sendCount = 0;
  const gate = makeDeferred<void>();
  const started = makeDeferred<void>();
  let hold = false;

  const makePaseo = () => ({
    agents: {
      ref() {
        return {
          timeline: {
            async append() {
              return { seq: 1, epoch: "ep-pos5" };
            },
          },
          async send() {
            sendCount += 1;
            if (hold) {
              hold = false;
              started.resolve();
              await gate.promise;
            }
          },
        };
      },
    },
  });

  try {
    const engine = new AssistantLabEngine({
      store: new AssistantLabStore(stateFile),
      hostId: "H1",
      getPaseo: () => makePaseo() as never,
      logger: { info() {}, warn() {}, error() {} },
    });
    engine.setEnabled(true);
    engine.bindSession({
      agentId: "agent-pos-a",
      workspaceId: "ws-pos",
      agentTitle: "旧标题",
      provider: "hermes",
    });
    await engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
      matterId: DEFAULT_MATTER_ID,
    });
    const genBefore = engine.getPublicState().bindingGeneration;

    // 1) 同处理者在途 + 改标题/补 sessionId + 无关会话切换 + 其他宿主观察同 agentId 切换
    hold = true;
    const askP = engine.askFollowUp({
      agentId: "agent-pos-a",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "同处理者正常回执",
    });
    await started.promise;

    engine.observeHostAgent({
      id: "agent-pos-a",
      provider: "hermes",
      title: "新标题",
      persistence: { provider: "hermes", sessionId: "ps-pos-1" },
    });
    engine.observeHostAgent({
      id: "agent-unrelated-9",
      provider: "yuguang-acp-b",
      persistence: { provider: "yuguang-acp-b", sessionId: "ps-other" },
    });

    // 不同宿主实例 H2 收到同 agentId 切换事件，不得撤销 H1 绑定
    const h2 = new AssistantLabEngine({
      store: new AssistantLabStore(stateFile),
      hostId: "H2",
      getPaseo: () => makePaseo() as never,
      logger: { info() {}, warn() {}, error() {} },
    });
    h2.observeHostAgent({
      id: "agent-pos-a",
      provider: "yuguang-acp-b",
      persistence: { provider: "yuguang-acp-b", sessionId: "ps-h2-b" },
    });

    assert.equal(engine.getPublicState().bindingGeneration, genBefore);
    assert.equal(engine.getPublicState().binding?.hostId, "H1");
    assert.equal(engine.getPublicState().binding?.agentId, "agent-pos-a");

    gate.resolve();
    const askRes = await askP;
    assert.equal(askRes.status, "sent", "同处理者及无关/跨宿主事件均不得误伤在途正常回执");
    assert.equal(askRes.state.authorizations[0]?.authorized, true);
    assert.equal(askRes.state.authorizations[0]?.askCount, 1);

    // 2) 显式 A→B→A（独立会话无旧 hook 钉住 provider）与重新确认续办正对照
    engine.bindSession({
      agentId: "agent-explicit-aba",
      workspaceId: "ws-pos",
      provider: "hermes",
    });
    await engine.ingestSyntheticEvent({
      eventType: "initial_feedback_mismatch",
      matterId: DEFAULT_MATTER_ID,
    });
    const askAba1 = await engine.askFollowUp({
      agentId: "agent-explicit-aba",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "显式 A→B→A 初始授权",
    });
    assert.equal(askAba1.status, "sent");
    const genA1 = askAba1.state.bindingGeneration;

    const b = engine.bindSession({
      agentId: "agent-explicit-aba",
      workspaceId: "ws-pos",
      provider: "yuguang-acp-b",
    });
    assert.ok(b.state.bindingGeneration > genA1);
    assert.equal(b.clearedPreviousAuthorizations, true);
    const a2 = engine.bindSession({
      agentId: "agent-explicit-aba",
      workspaceId: "ws-pos",
      provider: "hermes",
    });
    assert.ok(a2.state.bindingGeneration > b.state.bindingGeneration);
    assert.equal(
      a2.state.authorizations.some((a) => a.authorized),
      false,
      "显式 A→B→A 切回后旧授权必须保持撤销",
    );
    const reconfirm = await engine.askFollowUp({
      agentId: "agent-explicit-aba",
      matterId: DEFAULT_MATTER_ID,
      evidenceVersion: 1,
      confirmed: true,
      userQuestion: "显式 A→B→A 后重确认",
    });
    assert.equal(reconfirm.status, "sent");
    assert.equal(sendCount, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
