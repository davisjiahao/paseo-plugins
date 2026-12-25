import assert from "node:assert/strict";
import contribute from "../index.server";
import { ConstraintLedgerStore } from "../server/constraint-ledger";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import {
  ArchiveScheduler, MidTurnHandoffTracker, handleAgentArchiveAfter, handleAgentOpenBefore, handleAgentTurnAfter,
  handleAgentUpdateForMidTurn, restorePendingArchives,
  type AgentSnapshotLike, type HandoffEngineDeps, type PaseoServerLike, type TurnAfterEvent,
} from "../server/handoff-engine";
import type { TimelineEntryLike } from "../server/extractor";
import { ModelRouter, type InPlaceSwitchAgentProviderParams, type LocalSwitchClientLike } from "../server/model-router";
import { BETTER, handoffPeer, providerFamily, resolveSafeTargetMode } from "../server/switch-guards";
import { HandoffStateStore } from "../server/state";
import { contextHandoffSettingsSchema, type ContextHandoffSettings } from "../shared/settings";
import { MESSAGE_HANDOFF_ACTION_KIND, IN_PLACE_HANDOFF_NOTICE_KIND, inPlaceHandoffNoticeDataSchema } from "../shared/timeline";

const target = { mainHandoffProviderModel: "codex/gpt-6.3-astra", mainHandoffThinkingOptionId: "xhigh" };

// 真引擎、磁盘状态、路由和调度器，仅替换宿主 I/O。时钟手动推进，不连接真实 daemon。
async function fixture(t: TestContext, overrides: Partial<ContextHandoffSettings> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "ch-in-place-"));
  const settings = contextHandoffSettingsSchema.parse({ archiveOldMainOnHandoff: true, archiveDelayMinutes: 0, silentMainHandoff: false, ...overrides });
  // 旧压缩路径仅用于没有配对 ID 的 Provider。原生切换用例显式指定已知来源。
  const snap: AgentSnapshotLike = {
    id: "source", title: "测试", provider: overrides.mainHandoffProviderModel ? "antigravity" : "legacy", model: "gemini-4-neon",
    persistence: { sessionId: "session-old" },
    currentModeId: "default", thinkingOptionId: "xhigh", cwd: dir, activeTurn: null, archivedAt: null,
    lastUsage: { contextWindowUsedTokens: 340_000 },
  };
  const event: TurnAfterEvent = {
    agent: { id: snap.id, provider: snap.provider, title: snap.title, cwd: dir, workspaceId: null,
      parentAgentId: null, background: false, metadata: {} },
    turnId: "initial", outcome: { kind: "completed" },
  };
  let nowMs = 1_800_000_000_000;
  const now = () => new Date(nowMs);
  const timers = new Map<() => void, number>();
  const scheduler = () => new ArchiveScheduler({
    now, setTimeoutFn: (fn, delay) => { timers.set(fn, delay); return fn; },
    clearTimeoutFn: handle => timers.delete(handle as () => void),
  });
  async function tick() {
    assert.equal(timers.size, 1);
    const [fn, delay] = [...timers][0]!;
    timers.delete(fn);
    nowMs += delay;
    await fn();
  }
  const entries: TimelineEntryLike[] = [];
  function add(item: Record<string, unknown>, turnId?: string) {
    entries.push({ item: item as TimelineEntryLike["item"], seqStart: entries.length + 1, turnId, timestamp: now().toISOString() });
  }
  add({ type: "compaction", status: "completed" }, "previous");
  add({ type: "user_message", text: "继续整理计划 Bearer sk-proj-1234567890abcdefghijkl" }, "initial");
  const complete = () => add({ type: "compaction", status: "completed" }, "compact");
  const drop = (tokens = 72_000) => { snap.lastUsage = { contextWindowUsedTokens: tokens }; };
  const commands = [{ name: "compact", kind: "command" }];
  const sent: Array<{ text: string; messageId?: string; activeTurnBehavior?: string }> = [];
  const switches: InPlaceSwitchAgentProviderParams[] = [];
  const notices: Array<ReturnType<typeof inPlaceHandoffNoticeDataSchema.parse>> = [];
  const created: string[] = [], archived: string[] = [];
  const io = {
    serverId: "host", withdrawals: 0, deliveries: [] as { id: string; text: string }[],
    paging: "", epoch: "ep", epochs: [] as string[], failSend: false, failRefresh: false, failCommands: false, noQueue: false,
    queue: { held: false, items: [] as { id: string }[] }, commandError: "", forks: [] as string[],
    onSend: () => (undefined as { deliveryStatus?: string } | undefined), onRefresh: () => {},
  };
  let successor: AgentSnapshotLike | undefined;
  const paseo: PaseoServerLike = {
    providers: {
      async listAvailable() {
        return { providers: ["antigravity", BETTER, "codex", "codex-alt"].map(provider => ({ provider, available: true })) };
      },
    },
    agents: {
      ref(id) {
        const current = () => id === snap.id ? snap : id === "successor" && successor ? successor : { ...snap, id };
        return {
          address: { serverId: io.serverId, agentId: id }, current,
          get archivedAt() { return snap.archivedAt ?? null; },
          get activeTurn() { return snap.activeTurn; },
          get lastUsage() { return snap.lastUsage ?? null; },
          async refresh() { await io.onRefresh(); return io.failRefresh ? null : { agent: { ...current() } }; },
          queue: io.noQueue ? undefined : { list: async () => io.queue, withdraw: () => { io.withdrawals++; } },
          async commands() { if (io.failCommands) throw new Error("unknown"); return { commands, error: io.commandError || null }; },
          timeline: {
            async refetch(opts) {
              if (id === "successor") return { epoch: "new", entries: [] };
              const epoch = io.epochs.shift() ?? io.epoch;
              if (!io.paging || (!opts?.wholeTurns && opts?.direction !== "before")) return { epoch, entries: [...entries] };
              const end = opts.direction === "before" ? opts.cursor!.seq - 1 : entries.length;
              if (io.paging === "stale" && opts.direction === "before") return { epoch: "other", entries: entries.slice(0, end) };
              let start = Math.max(0, end - (opts.limit ?? 128));
              while (opts.wholeTurns && io.paging === "whole" && start && entries[start]?.turnId &&
                  entries[start].turnId === entries[start - 1].turnId) start--;
              return { epoch, entries: entries.slice(start, end), hasOlder: start > 0, startCursor: { epoch, seq: start + 1 } };
            },
            async append(row) {
              if (row.kind === MESSAGE_HANDOFF_ACTION_KIND) io.forks.push((row.data as { turnId: string }).turnId);
              if (row.kind === IN_PLACE_HANDOFF_NOTICE_KIND) notices.push(inPlaceHandoffNoticeDataSchema.parse(row.data));
            },
          },
          async send(text, options) {
            io.deliveries.push({ id, text });
            if (id === snap.id) sent.push({ text, ...options });
            if (io.failSend) throw new Error("lost reply");
            return io.onSend();
          },
          async archive() { archived.push(id); },
        };
      },
      async create(opts) {
        created.push(opts.config.provider);
        const [provider, model] = opts.config.provider.split("/");
        successor = { ...snap, id: "successor", provider, model, currentModeId: opts.config.modeId ?? null,
          parentAgentId: opts.parent, labels: opts.labels };
        return { id: "successor" };
      },
    },
    workspaces: { ref() { throw new Error("unexpected workspace"); } },
  };
  const client: LocalSwitchClientLike = {
    async connect() {},
    async switchAgentProvider(id, params) {
      assert.equal(id, snap.id);
      switches.push(params);
      return { agent: { id, provider: params.provider, model: params.model } };
    },
    async close() {},
  };
  const getSettings = () => settings;
  const store = new HandoffStateStore(dir);
  const router = new ModelRouter({ store, getSettings, getCachedSettings: getSettings, now,
    paseoHome: dir, env: {}, thresholdEnvFile: null, createSwitchClient: () => client });
  const tracker = new MidTurnHandoffTracker();
  const deps: HandoffEngineDeps = {
    store, getSettings, now, scheduler: scheduler(), midTurnTracker: tracker, env: {}, thresholdEnvFile: null,
    inPlaceCompactPollIntervalMs: 10, inPlaceCompactTimeoutMs: 25,
    fetchSwitchAgent: id => router.fetchSwitchAgent(id),
    executeInPlaceSwitch: (...args) => router.executeInPlaceHandoffSwitch(...args),
    hasActiveModelRouteSwitch: id => router.hasPendingSwitch(id),
  };
  const reload = async () => {
    deps.scheduler!.dispose();
    deps.scheduler = scheduler();
    deps.store = new HandoffStateStore(dir);
    await restorePendingArchives(deps, paseo);
  };
  t.after(async () => {
    deps.scheduler!.dispose();
    router.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    deps, paseo, snap, io, settings, event, commands, sent, switches, notices, archived, created, timers, client,
    entries, add, complete, drop, tick, reload, router, advance: (ms: number) => { nowMs += ms; },
    arrive: (turnId = "resume", clientMessageId = switches.at(-1)!.messageId) => {
      const call = switches.at(-1)!;
      add({ type: "provider_switch", fromProvider: snap.provider, toProvider: call.provider,
        fromSessionId: snap.persistence?.sessionId ?? "session-old", toSessionId: null });
      Object.assign(snap, { provider: call.provider, currentModeId: call.modeId, model: call.model,
        persistence: { sessionId: switches.length === 1 ? "session-new" : turnId }, thinkingOptionId: call.thinkingOptionId });
      event.agent.provider = call.provider;
      add({ type: "user_message", text: "摘要", messageId: "host-id", clientMessageId }, turnId);
      add({ type: "assistant_message", text: "已接手" }, turnId);
    },
    turn: (turnId = "initial") => handleAgentTurnAfter(deps, { ...event, turnId }, paseo),
    update: () => handleAgentUpdateForMidTurn(deps, { kind: "upsert", agent: snap }, paseo, tracker),
    state: () => deps.store.getAgentState(snap.id),
  };
}

it("主 auto 双确认：旧标记、仅回落、仅新标记和 85% 边界均不续接，带外更新只投递一次", async t => {
  const f = await fixture(t);
  assert.equal(f.settings.mainHandoffStrategy, "auto");
  await Promise.all([f.turn(), f.turn()]);
  assert.deepEqual(f.sent.map(m => m.text), ["/compact"]);
  f.drop();
  await f.update();
  assert.equal(f.sent.length, 1);
  f.drop(212_500);
  f.complete();
  await f.turn("compact");
  assert.equal(f.sent.length, 1);
  f.drop();
  f.io.onSend = () => {
    f.add({ type: "user_message", messageId: f.sent.at(-1)?.messageId, text: "续接" }, "resume");
    return undefined;
  };
  await Promise.all([f.update(), f.update(), f.turn("compact")]);
  assert.equal(f.sent.length, 2);
  assert.notEqual(f.sent[0].messageId, f.sent[1].messageId);
  assert.equal(f.sent[1].activeTurnBehavior, "queue");
  assert.ok(Buffer.byteLength(f.sent[1].text) <= 4096);
  assert.match(f.sent[1].text, /当前会话/);
  assert.doesNotMatch(f.sent[1].text, /sk-proj-1234567890|切换至本新会话/);
  assert.equal(f.notices.at(-1)?.status, "completed");
  assert.equal((await f.state()).pendingInPlaceCompact, undefined);
  assert.equal(f.timers.size + f.created.length + f.archived.length, 0);
});

it("重载只复核，定时器无需 turn.after 即可续接，消费后再重载不重发", async t => {
  const f = await fixture(t);
  await f.turn();
  await f.reload();
  await f.tick();
  assert.equal(f.sent.length, 1);
  f.complete();
  f.drop();
  await f.tick();
  await f.reload();
  assert.equal(f.sent.length, 2);
  assert.equal(f.timers.size, 0);
  assert.equal(f.created.length + f.archived.length, 0);
});

it("重载发现已确认压缩直接恢复；摘要响应丢失也只消费一次", async t => {
  const f = await fixture(t);
  await f.turn();
  f.complete();
  f.drop();
  f.io.failSend = true;
  await f.reload();
  await f.reload();
  await f.update();
  assert.equal(f.sent.length, 2);
  assert.equal(f.notices.at(-1)?.status, "unconfirmed");
  assert.equal(f.created.length + f.archived.length, 0);
});

it("压缩响应丢失、无 completed 标记，重载不延长截止时间，不回退或重投", async t => {
  const f = await fixture(t);
  f.io.failSend = true;
  await f.turn();
  await f.tick();
  await f.reload();
  f.drop();
  f.add({ type: "compaction", status: "started" });
  await f.tick();
  assert.equal([...f.timers.values()][0], 5);
  await f.tick();
  await f.turn();
  assert.equal(f.sent.length, 1);
  assert.equal(f.notices.at(-1)?.status, "unconfirmed");
  assert.equal(f.timers.size + f.created.length + f.archived.length, 0);
});

for (const change of ["user", "turn", "model", "mode", "thinking", "provider", "epoch", "permission", "active", "archive", "native"]) {
  it(`等待压缩期间中止续接：${change}`, async t => {
    const f = await fixture(t);
    await f.turn();
    f.complete();
    f.drop();
    switch (change) {
      case "user": f.add({ type: "user_message", text: "新任务" }); break;
      case "turn": f.add({ type: "assistant_message", text: "其他回合" }, "another"); break;
      case "model": f.snap.model = "other"; break;
      case "mode": f.snap.currentModeId = "read-only"; break;
      case "thinking": f.snap.thinkingOptionId = "low"; break;
      case "provider": f.snap.provider = "codex"; break;
      case "epoch": f.io.epoch = "new"; break;
      case "permission": f.snap.pendingPermissions = [{ id: 1 }]; break;
      case "active": f.snap.activeTurn = { turnId: "other" }; break;
      case "archive": await handleAgentArchiveAfter(f.deps, f.snap.id); break;
      case "native": f.add({ type: "provider_switch" }); break;
    }
    await f.update();
    await f.reload();
    assert.equal(f.sent.length, 1);
    assert.equal((await f.state()).pendingInPlaceCompact, undefined);
    assert.equal(f.timers.size + f.created.length + f.archived.length, 0);
  });
}

it("子会话默认 new-session，显式 in-place 无压缩能力时不创建后继", async t => {
  const f = await fixture(t, { archiveOldSubagentOnHandoff: false });
  f.event.agent.parentAgentId = "parent";
  await f.turn();
  assert.equal(f.created.length, 1);
  assert.equal(f.sent.length, 0);
  const sub = await fixture(t, { subHandoffStrategy: "in-place" });
  sub.event.agent.parentAgentId = "parent";
  sub.commands.length = 0;
  await sub.turn();
  assert.equal(sub.notices[0]?.status, "failed");
  assert.equal(sub.sent.length + sub.created.length + sub.archived.length, 0);
});

it("auto 区分宿主明确不支持与能力查询失败，只有前者新建", async t => {
  const absent = await fixture(t, { archiveOldMainOnHandoff: false });
  absent.commands.length = 0;
  await absent.turn();
  assert.equal(absent.created.length, 1);
  const unknown = await fixture(t);
  unknown.io.failCommands = true;
  await unknown.turn();
  unknown.io.failCommands = false;
  unknown.commands.length = 0;
  await unknown.turn();
  assert.equal(unknown.notices.length, 1);
  assert.equal(unknown.notices[0]?.status, "unconfirmed");
  assert.equal(unknown.created.length + unknown.sent.length + unknown.archived.length, 0);
});

it("原生切换在 Hook 返回后执行，RPC 不持有 agent 锁，单次 queue + 原 ID + 固定安全权限", async t => {
  const f = await fixture(t, target);
  let lockEntered = false;
  const dispatch = f.client.switchAgentProvider;
  f.client.switchAgentProvider = async (id, params) => {
    await f.deps.store.withAgentLock(id, async () => { lockEntered = true; });
    return dispatch(id, params);
  };
  await Promise.all([f.turn(), f.turn()]);
  assert.equal(f.switches.length, 0);
  await f.tick();
  assert.equal(lockEntered, true);
  assert.equal(f.switches.length, 1);
  const call = f.switches[0];
  assert.equal(call.provider, "codex");
  assert.equal(call.model, "gpt-6.3-astra");
  assert.equal(call.modeId, "auto");
  assert.equal(call.activeTurnBehavior, "queue");
  assert.ok(call.messageId.includes("source"));
  assert.doesNotMatch(call.text, /sk-proj-1234567890/);
  assert.equal(f.notices.length, 0);
  f.arrive("codex-turn");
  await f.turn("codex-turn");
  assert.equal(f.notices[0]?.status, "completed");
  assert.equal(f.created.length + f.sent.length + f.archived.length, 0);
});

for (const result of ["queued", "queued-after-error", "lost", "empty-queue", "bad-reply"]) {
  it(`RPC 后 ${result} 均未确认，不回退或重投`, async t => {
    const f = await fixture(t, target);
    f.client.queued = async () => {
      if (result === "lost") throw new Error("queue timeout");
      return result === "queued-after-error";
    };
    f.client.switchAgentProvider = async (_id, params) => {
      f.switches.push(params);
      if (result === "queued") return { deliveryStatus: "queued" };
      if (result === "bad-reply") return {};
      if (result === "lost") f.io.failRefresh = true;
      throw new Error("unsupported unknown provider ECONNREFUSED");
    };
    await f.turn();
    await f.tick();
    f.io.failRefresh = false;
    await f.reload();
    assert.equal((await f.state()).pendingInPlaceSwitch?.phase, "dispatched");
    await f.tick();
    await f.tick();
    await f.tick();
    await f.turn();
    assert.equal(f.notices[0]?.status, "unconfirmed");
    assert.equal(f.switches.length, 1);
    assert.equal(f.timers.size + f.created.length + f.archived.length + f.sent.length, 0);
  });
}

it("连接前确定失败，auto 只创建一个后继，in-place 只通知失败", async t => {
  for (const strategy of ["auto", "in-place"] as const) {
    const f = await fixture(t, { ...target, mainHandoffStrategy: strategy, archiveOldMainOnHandoff: false });
    f.client.connect = async () => { throw new Error("connect failed"); };
    await f.turn();
    await f.tick();
    await f.turn();
    assert.equal(f.created.length, strategy === "auto" ? 1 : 0);
    if (strategy === "in-place") assert.equal(f.notices[0]?.status, "failed");
    assert.equal(f.archived.length + f.sent.length + f.switches.length, 0);
  }
});

it("切换禁止源只读和目标提权，权限待批或其他路由进行中不能交接", async t => {
  for (const reason of ["read-only", "escalate", "permission", "route", "archive"]) {
    const f = await fixture(t, target);
    if (reason === "read-only") f.snap.currentModeId = "read-only";
    if (reason === "escalate") f.settings.mainHandoffModeId = "full-access";
    if (reason === "permission") f.snap.pendingPermissions = new Map([["pending", true]]);
    if (reason === "route") f.deps.hasActiveModelRouteSwitch = () => true;
    if (reason === "archive") await f.deps.store.upsertPendingArchive({
      oldAgentId: f.snap.id, successorId: "old", createdAt: new Date().toISOString(), delayMinutes: 10, dueAt: null,
    });
    await f.turn();
    assert.equal(f.timers.size + f.created.length + f.sent.length + f.switches.length + f.archived.length, 0, reason);
  }
});

it("异步切换前发生用户插话、配置变化、归档、重载或连接过程中变化，均不执行 RPC", async t => {
  for (const reason of ["new", "mode", "archive", "dispose", "connect"]) {
    const f = await fixture(t, target);
    await f.turn();
    if (reason === "new") f.add({ type: "user_message", text: "插入" }, "next");
    if (reason === "mode") f.snap.currentModeId = "read-only";
    if (reason === "archive") await handleAgentArchiveAfter(f.deps, f.snap.id);
    if (reason === "dispose") await f.reload();
    if (reason === "connect") f.client.connect = async () => { f.snap.model = "other"; };
    if (f.timers.size) await f.tick();
    await f.turn();
    assert.equal(f.timers.size + f.created.length + f.sent.length + f.switches.length + f.archived.length, 0, reason);
  }
});

it("消费写盘到发摘要之间插入新消息，复核中止且恢复不重投", async t => {
  const f = await fixture(t);
  await f.turn();
  f.complete();
  f.drop();
  let checks = 0;
  f.io.onRefresh = () => {
    if (++checks === 2) f.add({ type: "user_message", text: "改做其他任务" }, "changed");
  };
  await f.tick();
  await f.reload();
  assert.equal(f.sent.length, 1);
  assert.equal(f.notices[0]?.status, "unconfirmed");
  assert.equal(f.timers.size + f.created.length + f.archived.length, 0);
});

it("压缩摘要仅入队不算完成，同回合不能补发", async t => {
  const f = await fixture(t);
  await f.turn();
  f.io.onSend = () => ({ deliveryStatus: "queued" });
  f.complete();
  f.drop();
  await f.turn("compact");
  await f.reload();
  assert.equal(f.notices[0]?.status, "unconfirmed");
  assert.equal(f.sent.length, 2);
  assert.equal(f.timers.size + f.created.length + f.archived.length, 0);
});

it("同 Provider 目标变更时 in-place 不切模型、不发压缩、不建会话", async t => {
  const f = await fixture(t, { mainHandoffStrategy: "in-place", mainHandoffProviderModel: "antigravity/other" });
  await f.turn();
  await f.turn();
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0]?.status, "failed");
  assert.equal(f.timers.size + f.sent.length + f.switches.length + f.created.length + f.archived.length, 0);
});

it("真实服务入口重载后首个事件是归档，撤销待办先于恢复", async t => {
  const f = await fixture(t);
  await f.turn();
  f.deps.scheduler!.dispose();
  f.complete();
  f.drop();
  const hooks = new Map<string, (payload: unknown, ctx: { paseo: PaseoServerLike }) => Promise<void>>();
  const dir = f.snap.cwd;
  const cleanup = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: f.settings, revision: "1" }),
      subscribe: () => () => {},
    }),
    addHook: (key: string, fn: Parameters<typeof hooks.set>[1]) => {
      hooks.set(key, fn);
      return () => hooks.delete(key);
    },
  } as unknown as Parameters<typeof contribute>[0], {
    store: new HandoffStateStore(dir), ledgerStore: new ConstraintLedgerStore(dir), now: f.deps.now,
    env: {}, thresholdEnvFile: null, paseoHome: dir, createSwitchClient: () => f.client,
  });
  try {
    await hooks.get("agent.archive.after")!({ agent: f.snap }, { paseo: f.paseo });
    assert.equal((await f.state()).pendingInPlaceCompact, undefined);
    assert.equal(f.sent.length, 1);
    assert.equal(f.created.length + f.archived.length, 0);
  } finally {
    cleanup();
  }
});

it("auto 回退创建期间有新消息，只清理空后继，不归档或压缩原会话", async t => {
  const f = await fixture(t);
  f.commands.length = 0;
  const create = f.paseo.agents.create;
  f.paseo.agents.create = async opts => {
    const result = await create(opts);
    f.add({ type: "user_message", text: "新指令" }, "later");
    f.commands.push({ name: "compact", kind: "command" });
    return result;
  };
  await f.turn();
  assert.deepEqual(f.archived, ["successor"]);
  assert.equal(f.sent.length, 0);
  assert.equal((await f.state()).pendingInitialPrompt, undefined);
});

it("命令列表响应内带错误时不会误建后继", async t => {
  const f = await fixture(t);
  f.commands.length = 0;
  f.io.commandError = "timeout";
  await f.turn();
  assert.equal(f.sent.length + f.created.length + f.archived.length, 0);
  assert.equal(f.notices.at(-1)?.status, "unconfirmed");
});

it("宿主 send 无回执且时间线无匹配消息时不报完成也不重投", async t => {
  const f = await fixture(t);
  await f.turn();
  f.complete();
  f.drop();
  f.io.onSend = () => {
    f.io.queue.items.push({ id: f.sent.at(-1)!.messageId! });
    return undefined;
  };
  await f.tick();
  await f.reload();
  assert.equal(f.notices.at(-1)?.status, "unconfirmed");
  assert.equal(f.sent.length, 2);
});

it("暂停队列不压缩，重载时已有用户排队消息不注入旧任务", async t => {
  const held = await fixture(t);
  held.io.queue.held = true;
  await held.turn();
  assert.equal(held.sent.length + held.created.length, 0);
  const f = await fixture(t);
  await f.turn();
  f.io.queue.items.push({ id: "user" });
  f.complete();
  f.drop();
  await f.reload();
  assert.equal(f.sent.length, 1);
  assert.equal(f.notices.at(-1)?.status, "unconfirmed");
});

it("仅原会话失败后下一轮仍提供手动 Fork 入口", async t => {
  const f = await fixture(t, { mainHandoffStrategy: "in-place", showMessageHandoffAction: true });
  f.commands.length = 0;
  await f.turn();
  f.add({ type: "user_message", text: "继续" }, "next");
  f.add({ type: "assistant_message", text: "已处理" }, "next");
  await f.turn("next");
  assert.deepEqual(f.io.forks, ["next"]);
  assert.equal(f.sent.length + f.created.length, 0);
});

it("子会话只在原 ID 接力：旧接力链不降档，恢复后不建新会话、不归档", async t => {
  const f = await fixture(t, {
    subHandoffStrategy: "in-place", subHandoffTokens: 250_000,
    // 即使保留旧的立即归档配置，复用的子会话也不能作为旧会话被归档。
    archiveOldSubagentOnHandoff: true, archiveDelayMinutes: 0,
  });
  f.event.agent.parentAgentId = "parent";
  f.snap.labels = { "context-handoff.hop": "1", "context-handoff.from-agent": "older" };
  f.drop(250_000);
  await f.turn();
  assert.deepEqual(f.sent.map(m => m.text), ["/compact"]);
  f.complete();
  f.drop();
  await f.reload();
  await f.reload();
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1].text, /当前会话 source/);
  assert.equal(f.created.length + f.archived.length + f.switches.length + f.timers.size, 0);
  assert.ok(!(await f.deps.store.getPendingArchive(f.snap.id)));
});

for (const [source, targetProvider, mode, model] of [
  ["antigravity", BETTER, "default", "gemini-4-neon"],
  [BETTER, "antigravity", "accept-edits", "gemini-4-neon"],
  ["codex", "codex-alt", "auto-review", "gpt-6.3-astra"],
  ["codex-alt", "codex", "full-access", "gpt-6.3-astra"],
]) {
  it(`同模型配对 ${source} → ${targetProvider} 保持有效思考和模式，原生打开不清待办`, async t => {
    const f = await fixture(t);
    Object.assign(f.snap, { provider: source, model, currentModeId: mode, thinkingOptionId: "low", effectiveThinkingOptionId: "xhigh" });
    f.event.agent.provider = source;
    f.deps.pendingSwitchIntents = new Map();
    const dispatch = f.client.switchAgentProvider;
    let durable = false;
    f.client.switchAgentProvider = async (id, params) => {
      const state = await new HandoffStateStore(f.snap.cwd).getAgentState(id);
      durable = state.pendingInPlaceSwitch?.phase === "dispatched" &&
        state.pendingInPlaceSwitch.resumeMessageId === params.messageId && !state.handoffDone;
      await handleAgentOpenBefore(f.deps, { agentId: id, provider: params.provider, purpose: "interactive", reason: "create" });
      return dispatch(id, params);
    };
    await Promise.all([f.turn(), f.turn()]);
    assert.equal((await f.state()).pendingInPlaceSwitch?.phase, "prepared");
    await f.tick();
    assert.ok(durable);
    const call = f.switches[0];
    assert.equal(call.provider, targetProvider);
    assert.equal(call.model, model);
    assert.equal(call.modeId, mode);
    assert.equal(call.thinkingOptionId, "xhigh");
    assert.equal(call.activeTurnBehavior, "queue");
    assert.equal((await f.state()).pendingInPlaceSwitch?.sourceSessionId, "session-old");
    f.arrive("other-turn-id");
    await f.update();
    await f.reload();
    assert.equal(f.notices.length, 0);
    await Promise.all([f.turn("other-turn-id"), f.turn("other-turn-id")]);
    await f.reload();
    assert.deepEqual(f.notices.map(n => n.status), ["completed"]);
    assert.equal((await f.state()).lastProvider, targetProvider);
    assert.equal((await f.state()).pendingInPlaceSwitch, undefined);
    assert.equal(f.deps.pendingSwitchIntents.size, 0);
    assert.equal(f.switches.length, 1);
    assert.equal(f.sent.length + f.created.length + f.archived.length + f.timers.size, 0);
  });
}

it("原生切换缺少 SDK 队列时，派发、连接后复查和回退新建均须确认回环队列为空", async t => {
  for (const reason of ["held", "missing", "before-rpc", "fallback", "empty"]) {
    const f = await fixture(t, { archiveOldMainOnHandoff: false });
    f.snap.provider = BETTER;
    f.io.noQueue = true;
    let probes = 0;
    if (reason !== "missing" && reason !== "fallback") {
      f.deps.switchQueueEmpty = id => f.router.switchQueueEmpty(id);
      f.client.listAgentQueue = async () => ({
        held: reason === "held", items: reason === "before-rpc" && ++probes > 1 ? [{ id: "user" }] : [],
      });
    }
    if (reason === "fallback") f.paseo.providers = { listAvailable: async () => ({ providers: [] }) };
    await f.turn();
    if (f.timers.size) await f.tick();
    assert.equal(f.switches.length, reason === "empty" ? 1 : 0, reason);
    assert.equal(f.created.length + f.sent.length, 0, reason);
    if (reason !== "empty") assert.equal((await f.state()).pendingInPlaceSwitch, undefined, reason);
  }
});

it("原生切换换代后仅在独立新用户回合结束且队列空时释放，下一轮可再次交接", async t => {
  const f = await fixture(t, target);
  await f.turn();
  await f.tick();
  f.arrive();
  f.io.epoch = "other";
  await f.turn("resume");
  f.add({ type: "user_message", text: "历史回放" }, "old");
  for (let i = 0; i < 3; i++) await f.tick();
  await f.reload();
  await f.turn("old");
  assert.equal((await f.state()).pendingInPlaceSwitch?.phase, "unconfirmed");
  f.add({ type: "user_message", text: "摘要", clientMessageId: f.switches[0].messageId }, "replayed");
  await f.turn("replayed");
  assert.ok((await f.state()).pendingInPlaceSwitch);
  f.add({ type: "user_message", text: "独立任务" }, "independent");
  f.snap.activeTurn = { turnId: "active" };
  await f.turn("independent");
  assert.ok((await f.state()).pendingInPlaceSwitch);
  f.snap.activeTurn = null;
  f.io.queue.held = true;
  await f.turn("independent");
  assert.ok((await f.state()).pendingInPlaceSwitch);
  f.io.queue.held = false;
  f.io.noQueue = true;
  await f.turn("independent");
  assert.ok((await f.state()).pendingInPlaceSwitch);
  f.io.noQueue = false;
  f.io.epochs.push("other", "drift");
  await f.turn("independent");
  assert.ok((await f.state()).pendingInPlaceSwitch);
  await f.turn("independent");
  assert.equal((await f.state()).pendingInPlaceSwitch, undefined);
  assert.equal((await f.state()).lastInPlaceHandoffTurnId, "initial");
  assert.ok(f.notices.every(n => n.status === "unconfirmed"));
  await f.turn("independent");
  assert.equal(f.timers.size, 0);
  f.add({ type: "user_message", text: "下一轮" }, "next");
  await f.turn("next");
  await f.tick();
  assert.equal(f.switches.length, 2);
  assert.notEqual(f.switches[0].messageId, f.switches[1].messageId);
  assert.equal(f.created.length + f.sent.length, 0);
});

async function resumeSub(t: TestContext, late = false) {
  const f = await fixture(t, { subHandoffStrategy: "auto", subHandoffTokens: 230_000, subCompactTokens: 280_000 });
  Object.assign(f.snap, { workspaceId: "project", parentAgentId: "parent", provider: "antigravity" });
  Object.assign(f.event.agent, { workspaceId: "project", parentAgentId: "parent", provider: f.snap.provider });
  f.drop(232_334);
  await f.turn();
  await f.tick();
  assert.equal(f.switches.length, 1);
  if (late) {
    for (let i = 0; i < 3; i++) await f.tick();
    assert.equal((await f.state()).pendingInPlaceSwitch?.phase, "unconfirmed");
  }
  f.arrive();
  return f;
}

function progress(f: Awaited<ReturnType<typeof fixture>>, turnId = "resume", count = 1) {
  for (let i = 0; i < count; i++) {
    f.add({ type: "tool_call", callId: `${turnId}-${i}`, name: "plan", status: "completed", error: null,
      detail: { type: "plan", text: "核查进度" } }, turnId);
  }
  f.add({ type: "assistant_message", text: `本轮断点 ${turnId}，仍需完成回归验证，下一步继续执行。` }, turnId);
}

for (const late of [false, true]) {
  it(`原地接力首轮真实增长后仅续接一次，超时=${late}`, async t => {
    const f = await resumeSub(t, late);
    f.advance(15 * 60_000);
    progress(f, "resume", late ? 73 : 1);
    f.drop(238_102);
    await f.turn("resume");
    assert.equal(f.notices.at(-1)?.status, "completed");
    assert.equal((await f.state()).lastInPlaceResumeTurnId, "resume");
    assert.equal((await f.state()).pendingInPlaceSwitch?.sourceTurnId, "resume");
    await f.tick();
    assert.equal(f.switches.length, 2);
    assert.notEqual(f.switches[0].messageId, f.switches[1].messageId);
    assert.match(f.switches[1].text, /本轮断点 resume/);
    assert.equal(f.sent.length + f.created.length + f.archived.length, 0);
  });
}

async function registeredSub(t: TestContext) {
  const f = await fixture(t, { subHandoffStrategy: "auto", subHandoffTokens: 230_000, subCompactTokens: 280_000 });
  Object.assign(f.snap, { workspaceId: "project", parentAgentId: "parent", provider: "antigravity" });
  Object.assign(f.event.agent, { workspaceId: "project", parentAgentId: "parent", provider: f.snap.provider });
  const hooks = new Map<string, (payload: unknown, ctx: { paseo: PaseoServerLike }) => Promise<void>>();
  const cleanup = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: f.settings, revision: "1" }), subscribe: () => () => {},
    }),
    addHook: (name: string, fn: Parameters<typeof hooks.set>[1]) => {
      hooks.set(name, fn);
      return () => hooks.delete(name);
    },
  } as unknown as Parameters<typeof contribute>[0], {
    store: f.deps.store, ledgerStore: new ConstraintLedgerStore(f.snap.cwd), scheduler: f.deps.scheduler, now: f.deps.now,
    env: {}, thresholdEnvFile: null, paseoHome: f.snap.cwd, createSwitchClient: () => f.client,
  });
  t.after(() => cleanup());
  const after = (turnId: string, provider = f.event.agent.provider) => hooks.get("agent.turn.after")!(
    { ...f.event, agent: { ...f.event.agent, provider }, turnId }, { paseo: f.paseo });
  return { f, after };
}

for (const scenario of ["B2-send", "B2-send-long", "B5", "P1-gap", "P1-claim", "B3", "early", "A3a", "A3b", "A3-stale", "A2a", "A2c"]) {
  it(`B2增量 ${scenario} 注册回调按当前消息对账`, async t => {
    const { f, after } = await registeredSub(t);
    const intervening = scenario === "P1-gap";
    const second = intervening || scenario === "B5" || scenario.startsWith("B2-send");
    const late = intervening || scenario === "B5" || scenario === "P1-claim" || scenario === "B3";
    const old = intervening ? "t2" : "initial";
    const source = scenario === "P1-claim" ? "t2" : "initial";
    if (source === "t2") {
      f.drop(); await after("initial");
      f.add({ type: "user_message", text: "继续" }, source);
    }
    f.drop(232_334); await after(source); await f.tick();
    if (second) {
      f.arrive(intervening ? "t2" : "resume");
      if (intervening) {
        f.drop(); await after("t2");
        f.add({ type: "user_message", text: "追问" }, "t3"); await after("t3");
        f.add({ type: "user_message", text: "继续" }, "t4");
      }
      const next = intervening ? "t4" : "resume";
      if (scenario === "B2-send-long") f.io.paging = "whole";
      progress(f, next, scenario === "B2-send-long" ? 145 : 1); f.drop(238_102); await after(next);
      if (scenario.startsWith("B2-send")) {
        const send = f.client.switchAgentProvider;
        let sameRecord = false;
        f.client.switchAgentProvider = async (id, params, before, sync) => {
          const beforeReplay = (await f.state()).pendingInPlaceSwitch;
          await after("initial", "antigravity");
          sameRecord = JSON.stringify(beforeReplay) === JSON.stringify((await f.state()).pendingInPlaceSwitch);
          await before!(); sync!();
          return send(id, params);
        };
        await f.tick();
        assert.equal(f.switches.length, 2);
        assert.equal(sameRecord, true, "旧事件不得修改派发中的记录");
        assert.match(f.switches[1].text, /本轮断点 resume/);
        return;
      }
      await f.tick();
    }
    const turn = second ? "t5" : "resume";
    const previous = f.snap.persistence;
    const target = f.switches.at(-1)!;
    if (scenario === "early") {
      await after(turn, target.provider);
      assert.equal((await f.state()).pendingInPlaceSwitch?.firstOutcome, undefined);
      await f.reload();
    }
    f.arrive(turn);
    const fresh = f.snap.persistence;
    if (late) f.snap.persistence = previous;
    if (scenario.startsWith("A2")) {
      if (scenario === "A2a") f.entries.splice(f.entries.findIndex(e => String(e.item.type) === "provider_switch"), 1);
      f.add({ type: "provider_switch", fromProvider: "antigravity", toProvider: target.provider }, turn);
    }
    const long = scenario.startsWith("A3") || scenario === "B5";
    f.io.paging = long ? (scenario === "A3b" ? "cap" : "whole") : "";
    if (scenario === "A3-stale") f.io.paging = "stale";
    f.add({ type: "todo", items: [{ text: "继续验证", completed: false }] }, turn);
    progress(f, turn, long ? 145 : 1);
    f.drop(second ? 239_000 : 238_102);
    if (scenario !== "early") await after(turn);
    if (scenario === "A3-stale") {
      assert.equal((await f.state()).pendingInPlaceSwitch?.firstOutcome, undefined);
      assert.equal(f.switches.length, 1);
      f.io.paging = "whole";
      await f.update();
    }
    if (scenario.startsWith("A2")) {
      assert.ok((await f.state()).pendingInPlaceSwitch);
      assert.equal(f.switches.length, 1);
      return;
    }
    if (late) {
      assert.equal((await f.state()).pendingInPlaceSwitch?.firstOutcome?.turnId, turn);
      if (scenario === "P1-claim") f.snap.persistence = fresh;
      if (scenario === "B3") f.event.outcome = { kind: "failed", error: { message: "late conflict" } };
      await after(scenario === "B3" ? turn : old, scenario === "P1-claim" ? "antigravity" : target.provider);
      assert.deepEqual((await f.state()).pendingInPlaceSwitch?.firstOutcome, { turnId: turn, kind: "completed" });
      f.snap.persistence = fresh;
    }
    if (late || scenario === "early") await f.update();
    assert.equal((await f.state()).pendingInPlaceSwitch?.sourceTurnId, turn);
    await f.tick();
    assert.equal(f.switches.length, second ? 3 : 2);
    assert.match(f.switches.at(-1)!.text, new RegExp("本轮断点 " + turn));
  });
}

it("B2增量 在途无回执的更新不反向刷新，发送前仍核验来源", async t => {
  const f = await fixture(t, target);
  const send = f.client.switchAgentProvider;
  let refreshes = 0, beforeGuard = -1;
  f.client.switchAgentProvider = async (id, params, before, sync) => {
    f.io.onRefresh = () => { refreshes++; };
    await f.update();
    beforeGuard = refreshes;
    await before!();
    sync!();
    return send(id, params);
  };
  await f.turn();
  await f.tick();
  assert.equal(f.switches.length, 1);
  assert.equal(beforeGuard, 0);
  assert.ok(refreshes > beforeGuard);
});

for (const changed of [false, true]) {
  it(`B2增量 F3 只读断点是否变化=${changed}`, async t => {
    const { f, after } = await registeredSub(t);
    f.drop(232_334); await after("initial"); await f.tick();
    for (let hop = 1; hop <= (changed ? 6 : 2); hop++) {
      const id = "hop-" + hop;
      f.arrive(id);
      f.add({ type: "tool_call", callId: id, name: "read", status: "completed", error: null,
        detail: { type: "read", filePath: "/repo/a.ts" } }, id);
      f.add({ type: "assistant_message", text: `本轮断点：已核验至 ${changed ? hop : 1}，下一步继续验证。` }, id);
      f.drop(238_000 + 100 * hop);
      await after(id);
      if (f.timers.size) await f.tick();
    }
    assert.equal(f.switches.length, changed ? 7 : 2);
    assert.equal(f.created.length + f.sent.length, 0);
  });
}

it("接力正常结束经 agent.turn.after 续接断点，预警后工具成功，无需拒绝或取消", async t => {
  const { f, after } = await registeredSub(t);
  f.drop(232_334);
  await after("initial");
  await f.tick();
  f.arrive();
  f.snap.activeTurn = { turnId: "resume" };
  f.drop(38_357); // 请求 1
  f.advance(120_000);
  await f.tick();
  assert.equal(f.notices.at(-1)?.status, "unconfirmed");
  f.advance(13 * 60_000);
  f.drop(231_700); // 请求 31，仅预警
  assert.equal(await f.update(), false);
  f.add({ type: "notification", level: "warning", message: "上下文预警" }, "resume");
  f.add({ type: "todo", items: [{ text: "回归验证", completed: false }] }, "resume");
  f.add({ type: "tool_call", callId: "retry", name: "edit", status: "failed", error: "oldString not found",
    detail: { type: "edit", filePath: "/repo/a.ts" } }, "resume");
  progress(f, "resume", 72);
  assert.equal(f.switches.length, 1);
  f.drop(238_102); // 请求 35，正常 end_turn
  f.snap.activeTurn = null;
  await after("resume");
  assert.deepEqual(f.notices.map(n => n.status), ["unconfirmed", "completed"]);
  assert.equal((await f.state()).pendingInPlaceSwitch?.preCompactTokens, 238_102);
  await f.tick();
  assert.equal(f.switches.length, 2);
  assert.match(f.switches[1].text, /本轮断点 resume/);
});

it("接力连续多棒可反向切回，同轮并发和重启后旧回执不重复派发", async t => {
  const f = await resumeSub(t);
  for (const [turnId, used] of [["resume", 238_102], ["third", 230_000]] as const) {
    progress(f, turnId);
    f.drop(used);
    await Promise.all([f.turn(turnId), f.turn(turnId), f.update()]);
    assert.equal((await f.state()).pendingInPlaceSwitch?.sourceTurnId, turnId);
    await f.turn("initial"); // 更早一棒的重复事件不能使已准备的切换失效
    await f.tick();
    await f.reload();
    await f.turn(turnId);
    f.arrive(turnId === "resume" ? "third" : "last");
  }
  f.drop();
  await f.turn("last");
  await f.reload();
  await Promise.all(["initial", "resume", "third", "last"].map(id => f.turn(id)));
  assert.deepEqual(f.switches.map(s => s.provider), [BETTER, "antigravity", BETTER]);
  assert.equal(new Set(f.switches.map(s => s.messageId)).size, 3);
  assert.match(f.switches[2].text, /本轮断点 third/);
  assert.equal(f.timers.size + f.created.length + f.sent.length + f.archived.length, 0);
});

for (const wake of ["update", "timer", "restart", "stale-source"]) {
  it(`接力句柄迟于 completed，${wake} 对账后复核一次`, async t => {
    const f = await resumeSub(t, wake !== "timer");
    f.snap.persistence = { sessionId: "session-old" };
    progress(f);
    f.drop(238_102);
    await f.turn("resume");
    assert.equal((await f.state()).pendingInPlaceSwitch?.firstOutcome?.turnId, "resume");
    f.snap.persistence = { sessionId: "session-new" };
    if (wake === "stale-source") await f.turn("initial");
    if (wake === "restart") await f.reload();
    else if (wake === "timer") await f.tick();
    else await Promise.all([f.update(), f.update()]);
    assert.equal((await f.state()).pendingInPlaceSwitch?.sourceTurnId, "resume");
    await f.tick();
    await f.reload();
    assert.equal(f.switches.length, 2);
  });
}

it("接力无项目主会话沿用 main 门槛与自动策略，快照缺失时由隔离客户端核实", async t => {
  const f = await fixture(t, { mainHandoffTriggerMode: "auto" });
  f.event.agent.provider = f.snap.provider = "codex";
  f.snap.model = "gpt-6.3-astra";
  f.snap.currentModeId = "auto-review";
  f.snap.labels = { "paseo.session-role": "main" };
  f.event.agent.parentAgentId = "parent";
  await f.turn();
  await f.tick();
  f.arrive();
  f.io.failRefresh = true;
  f.deps.fetchSwitchAgent = async id => ({ ...f.snap, id });
  progress(f);
  f.drop(250_000);
  await f.turn("resume");
  assert.equal((await f.state()).pendingInPlaceSwitch?.role, "main");
  await f.tick();
  assert.equal(f.switches[1].provider, "codex");
});

for (const reason of ["low", "stale", "old-snapshot", "missing", "no-tools", "delivered", "failed", "canceled", "user", "next",
  "queue", "active", "permission", "strategy", "role", "new-session-id", "stale-again"]) {
  it(`接力首轮禁止误续接：${reason}`, async t => {
    const f = await resumeSub(t, true);
    f.drop(reason === "low" ? 229_999 : reason === "stale" ? 232_334 : 238_102);
    if (reason !== "delivered") progress(f, "resume", reason === "no-tools" ? 0 : 1);
    else {
      f.add({ type: "tool_call", name: "plan", status: "completed", callId: "done", error: null }, "resume");
      f.add({ type: "assistant_message", text: "所有任务已完成，最终报告已落盘。" }, "resume");
    }
    if (reason === "old-snapshot") f.snap.updatedAt = new Date(f.deps.now!().getTime() - 60_000).toISOString();
    if (reason === "missing") f.snap.lastUsage = null;
    if (reason === "failed") f.event.outcome = { kind: "failed", error: { message: "failed" } };
    if (reason === "canceled") f.event.outcome = { kind: "canceled", reason: "interrupted" };
    if (reason === "user") f.add({ type: "user_message", text: "暂停" }, "next");
    if (reason === "next") f.add({ type: "assistant_message", text: "另一轮" }, "next");
    if (reason === "queue") f.io.queue.items.push({ id: "queued" });
    if (reason === "active") f.snap.activeTurn = { turnId: "next" };
    if (reason === "permission") f.snap.pendingPermissions = [{ id: "permission" }];
    if (reason === "strategy") f.settings.subHandoffStrategy = "new-session";
    if (reason === "role") f.snap.labels = { "paseo.session-role": "main" };
    let reads = 0;
    f.io.onRefresh = () => {
      if (++reads !== 2) return;
      if (reason === "new-session-id") f.snap.persistence = { sessionId: "other" };
      if (reason === "stale-again") f.drop(232_334);
    };
    await f.turn("resume");
    await f.turn("resume");
    if (f.timers.size) await f.tick();
    await f.reload();
    assert.equal(f.switches.length, 1);
    assert.equal(f.created.length + f.archived.length + f.sent.length, 0);
  });
}

it("原生切换超时后仅由更新唤醒迟到句柄，重载和 refresh 嵌套更新不重入", async t => {
  const f = await fixture(t, target);
  await f.turn();
  for (let i = 0; i < 4; i++) await f.tick();
  f.arrive();
  delete f.snap.persistence;
  let sessionId = "session-old";
  f.client.fetchAgent = async id => ({ agent: { ...f.snap, id, runtimeInfo: { sessionId } } });
  let refreshes = 0;
  f.io.onRefresh = async () => { refreshes++; await f.update(); };
  await f.turn("resume");
  assert.equal((await f.state()).pendingInPlaceSwitch?.firstOutcome?.kind, "completed");
  refreshes = 0;
  await f.update();
  assert.equal(refreshes, 1);
  assert.equal(f.timers.size, 0);
  await f.reload();
  assert.equal(f.timers.size, 0);
  refreshes = 0;
  sessionId = "session-new";
  await Promise.all([f.update(), f.update()]);
  assert.deepEqual(f.notices.map(n => n.status), ["unconfirmed", "completed"]);
  assert.equal(refreshes, 1);
  assert.equal((await f.state()).pendingInPlaceSwitch, undefined);
  assert.equal(f.switches.length, 1);
  assert.equal(f.timers.size + f.sent.length + f.created.length, 0);
});

it("宿主 SDK 无句柄时使用回环 fetchAgent，响应丢失、超时、终态比句柄早到，重启只对账", async t => {
  const f = await fixture(t);
  f.snap.provider = BETTER;
  delete f.snap.persistence;
  let sessionId = "session-old";
  f.client.fetchAgent = async id => ({ agent: { ...f.snap, id, runtimeInfo: { sessionId } } });
  f.client.switchAgentProvider = async (_id, params) => {
    f.switches.push(params);
    throw new Error("lost response");
  };
  await f.turn();
  await f.tick();
  await f.tick();
  await f.tick();
  await f.tick();
  assert.equal((await f.state()).pendingInPlaceSwitch?.phase, "unconfirmed");
  await f.reload();
  await f.turn();
  f.arrive();
  delete f.snap.persistence;
  await f.turn("resume");
  assert.equal((await f.state()).pendingInPlaceSwitch?.firstOutcome?.kind, "completed");
  sessionId = "session-new";
  await f.reload();
  await f.reload();
  assert.deepEqual(f.notices.map(n => n.status), ["unconfirmed", "completed"]);
  assert.equal(f.switches.length, 1);
  assert.equal(f.timers.size + f.sent.length + f.created.length, 0);
});

for (const mismatch of ["session", "provider", "model", "mode", "thinking", "message", "turn", "epoch", "permission", "conflict", "user"]) {
  it(`原生切换阻止假完成：${mismatch}`, async t => {
    const f = await fixture(t, target);
    await f.turn();
    await f.tick();
    f.arrive("resume", mismatch === "message" ? "someone-else" : undefined);
    switch (mismatch) {
      case "session": f.snap.persistence = { sessionId: "session-old" }; break;
      case "provider": f.snap.provider = "codex-alt"; break;
      case "model": f.snap.model = "gpt-other"; break;
      case "mode": f.snap.currentModeId = "full-access"; break;
      case "thinking": f.snap.effectiveThinkingOptionId = "low"; break;
      case "permission": f.snap.pendingPermissions = [{ id: "permission" }]; break;
      case "epoch": f.io.epoch = "other"; break;
      case "conflict": f.snap.runtimeInfo = { sessionId: "different" }; break;
      case "user": f.add({ type: "user_message", text: "插话" }, "interruption"); break;
    }
    await f.turn(mismatch === "turn" ? "other" : "resume");
    await f.reload();
    assert.equal(f.notices.some(n => n.status === "completed"), false);
    assert.equal(f.switches.length, 1);
    assert.equal(f.sent.length + f.created.length + f.archived.length, 0);
  });
}

for (const problem of ["failed", "canceled", "error", "notification", "network", "codex"]) {
  it(`交接首轮异常 ${problem} 不报成功，重载不重投，后续独立任务恢复`, async t => {
    const f = await fixture(t, target);
    await f.turn();
    await f.tick();
    f.arrive();
    if (problem === "failed") f.event.outcome = { kind: "failed", error: { message: "MODEL_NOT_ROUTABLE" } };
    if (problem === "canceled") f.event.outcome = { kind: "canceled", reason: "interrupted" };
    if (problem === "error") f.add({ type: "error", message: "failed" }, "resume");
    if (problem === "notification") f.add({ type: "notification", level: "error", message: "failed" });
    if (problem === "network") f.add({ type: "assistant_message", text: "⚠ There was a network issue connecting to the server, please try again." }, "resume");
    if (problem === "codex") f.add({ type: "assistant_message", text: "unexpected status 503" }, "resume");
    await f.turn("resume");
    await f.router.handleTurnAfter({ ...f.event, turnId: "resume" }, f.paseo);
    await f.reload();
    await f.turn("resume");
    assert.deepEqual(f.notices.map(n => n.status), ["failed"]);
    assert.equal(f.switches.length, 1);
    assert.equal((await f.state()).handoffDone, false);
    assert.equal((await f.state()).pendingInPlaceSwitch, undefined);
    f.event.outcome = { kind: "completed" };
    f.add({ type: "user_message", text: "新任务" }, "next");
    await f.turn("next");
    await f.tick();
    assert.equal(f.switches[1].provider, "codex-alt");
    assert.notEqual(f.switches[0].messageId, f.switches[1].messageId);
    assert.equal(f.sent.length + f.created.length, 0);
  });
}

it("缺少配对 ID 时 auto 只回退新建一次，in-place 保存摘要并在下一轮可恢复", async t => {
  for (const [source, missingPeer] of [[BETTER, "antigravity"], ["antigravity", BETTER]] as const) {
    for (const strategy of ["auto", "in-place"] as const) {
      const f = await fixture(t, { mainHandoffStrategy: strategy, archiveOldMainOnHandoff: false });
      f.snap.provider = source;
      f.event.agent.provider = source;
      const providers = f.paseo.providers;
      f.paseo.providers = {
        listAvailable: async () => ({
          providers: [
            { provider: source, available: true },
            { provider: "better-paseo-antigravity-relay", available: true },
          ],
        }),
      };
      await f.turn();
      await f.turn();
      assert.equal(f.sent.length + f.switches.length + f.archived.length, 0);
      assert.equal(f.timers.size, 0);
      assert.deepEqual(f.created, strategy === "auto" ? [source + "/gemini-4-neon"] : []);
      assert.ok((await f.state()).handoffFilePath);
      if (strategy === "in-place") {
        assert.match(f.notices[0].reason, new RegExp(`\\b${missingPeer}\\b`));
        assert.equal((await f.state()).handoffDone, false);
        f.paseo.providers = providers;
        f.add({ type: "user_message", text: "继续" }, "next");
        await f.turn("next");
        await f.tick();
        assert.equal(f.switches.length, 1);
        assert.equal(f.switches[0].provider, missingPeer);
      }
    }
  }
});

it("拒绝已取消的 better-paseo-antigravity-relay 配对、族识别与原生切换", async t => {
  const relay = "better-paseo-antigravity-relay";
  assert.equal(providerFamily(relay), null);
  assert.equal(handoffPeer(relay), null);
  assert.equal(resolveSafeTargetMode(relay, "default", BETTER), null);
  assert.equal(resolveSafeTargetMode(BETTER, "default", relay), null);

  const asTarget = await fixture(t, {
    mainHandoffStrategy: "in-place",
    mainHandoffProviderModel: `${relay}/gemini-4-neon`,
  });
  asTarget.snap.provider = BETTER;
  asTarget.event.agent.provider = BETTER;
  await asTarget.turn();
  assert.equal(asTarget.notices[0]?.status, "failed");
  assert.equal(asTarget.switches.length + asTarget.created.length + asTarget.sent.length + asTarget.timers.size, 0);

  const asSource = await fixture(t, { mainHandoffStrategy: "in-place" });
  asSource.snap.provider = relay;
  asSource.event.agent.provider = relay;
  asSource.commands.length = 0;
  await asSource.turn();
  assert.equal(asSource.notices[0]?.status, "failed");
  assert.equal(asSource.switches.length + asSource.created.length + asSource.sent.length + asSource.timers.size, 0);
});

it("已知配对即使 new-session、已创建后继或压缩线先到也不执行命令", async t => {
  const f = await fixture(t, { mainHandoffStrategy: "new-session", archiveOldMainOnHandoff: false });
  f.snap.provider = "codex-alt";
  f.snap.currentModeId = "auto-review";
  await f.turn();
  f.add({ type: "user_message", text: "继续" }, "other");
  await f.turn("other");
  assert.equal(f.created.length, 1);
  assert.equal(f.sent.length + f.switches.length, 0);
});

it("预检拒绝同族提权、非法模式、能力查询失败和源 session 被替换", async t => {
  for (const reason of ["elevate", "unknown-mode", "query", "replaced", "held", "missing-id"]) {
    const f = await fixture(t);
    f.snap.provider = BETTER;
    if (reason === "elevate") f.settings.mainHandoffModeId = "full-access";
    if (reason === "unknown-mode") f.snap.currentModeId = "unsafe";
    if (reason === "query") f.paseo.providers = { listAvailable: async () => { throw new Error("offline"); } };
    if (reason === "missing-id") delete f.snap.persistence;
    await f.turn();
    if (reason === "replaced") f.snap.persistence = { sessionId: "replacement" };
    if (reason === "held") f.io.queue.held = true;
    if (f.timers.size) await f.tick();
    assert.equal(f.switches.length + f.created.length + f.sent.length + f.timers.size, 0, reason);
    assert.equal((await f.state()).handoffDone, false);
  }
});

for (const scenario of ["slow", "held", "rejected", "forged", "permission", "dispatching", "wrong-host", "duplicate", "legacy", "failed", "canceled", "early"]) {
  it(`P0 注册入口只核原消息 ${scenario}`, async t => {
    const { f, after } = await registeredSub(t);
    f.drop(232_334);
    if (["rejected", "forged"].includes(scenario)) f.client.switchAgentProvider = async (_, options) => {
      f.switches.push(options);
      const error = new Error("AgentTurnStartRejectedError: close timeout");
      if (scenario === "rejected") error.name = "AgentProviderSwitchError";
      throw error;
    };
    await after("initial"); await f.tick();
    const { messageId, provider } = f.switches[0];
    const read = async () => (await f.state()).pendingInPlaceSwitch;
    if (scenario === "legacy") {
      await f.deps.store.updateAgentState("source", state => {
        delete state.pendingInPlaceSwitch!.recovery;
        return state;
      });
      f.arrive(); progress(f); f.drop(239_000); await after("resume");
      assert.equal(f.timers.size, 0);
      assert.equal(await read(), undefined);
    } else if (scenario === "failed" || scenario === "canceled") {
      f.arrive();
      f.event.outcome = scenario === "failed" ? { kind: "failed", error: { message: "test" } } :
        { kind: "canceled", reason: "interrupted" };
      await after("resume"); await f.reload();
      assert.equal((await f.state()).lastSwitchReceipt?.status, scenario);
    } else if (scenario === "early") {
      await after("unrelated", provider); await after("resume", provider);
      await f.reload(); f.arrive(); f.drop(); await f.update();
      assert.equal((await f.state()).lastSwitchReceipt?.turnId, "resume");
    } else {
      if (scenario === "held" || scenario === "dispatching") {
        f.io.queue.held = scenario === "held";
        f.io.queue.items.push({ id: messageId, ...{ state: scenario === "held" ? "queued" : "dispatching",
          held: f.io.queue.held, providerSwitch: { provider } } });
      }
      if (scenario === "permission") f.io.noQueue = true;
      if (scenario === "wrong-host" || scenario === "duplicate") {
        if (scenario === "wrong-host") f.io.serverId = "another";
        f.arrive();
        if (scenario === "duplicate") f.add({ type: "user_message", text: "repeat", clientMessageId: messageId }, "again");
        await after("resume");
        if (scenario === "wrong-host") {
          assert.equal(f.notices.length, 0, "不能把来源摘要路径写到别的宿主");
          f.io.serverId = "host";
        }
      }
      f.advance(130_000);
      await f.reload(); await f.reload(); await f.update();
      const recovery = (await read())?.recovery;
      assert.equal(recovery?.serverId, "host");
      assert.equal(recovery?.sourceAgentId, "source");
      assert.equal(recovery?.status, scenario === "held" ? "paused" : scenario === "rejected" ? "rpc_rejected" :
        scenario === "dispatching" ? "dispatching" : ["wrong-host", "duplicate"].includes(scenario) ? "conflict" : "unknown");
      assert.equal(f.notices.length, 1);
      assert.match(f.notices[0].reason, /人工/);
      if (scenario === "slow" || scenario === "held") {
        f.io.queue = { held: false, items: [] };
        f.arrive(); f.snap.activeTurn = { turnId: "resume" };
        await f.update(); await f.reload();
        assert.equal((await read())?.recovery?.status, "running");
        assert.equal(f.notices.filter(n => /已实收/.test(n.reason)).length, 1);
        f.snap.activeTurn = null; f.drop();
        await Promise.all([f.turn("resume"), f.turn("resume")]); await f.reload();
        assert.equal((await f.state()).lastSwitchReceipt?.status, "completed");
        assert.equal(f.notices.at(-1)?.status, "completed");
      }
    }
    assert.deepEqual([f.io.withdrawals, f.switches.length, f.io.deliveries.length, f.created.length, f.archived.length], [0, 1, 0, 0, 0]);
  });
}

for (const scenario of ["lost-create", "lost-send", "intervene", "pending", "parent", "parent-lost", "existing", "no-host"]) {
  it(`P0 仅 RPC 前可降级且至多一次 ${scenario}`, async t => {
    const { f, after } = await registeredSub(t);
    f.drop(232_334);
    const create = f.paseo.agents.create;
    f.paseo.workspaces.ref = workspace => ({ agents: { create: async options => {
      assert.equal(workspace, "project");
      assert.equal(options.parent, "parent");
      assert.ok(options.idempotencyKey);
      const result = await create({ ...options, cwd: f.snap.cwd });
      if (scenario === "lost-create") throw new Error("lost");
      if (scenario === "intervene") f.add({ type: "user_message", text: "new" }, "other");
      if (scenario === "pending") f.snap.pendingPermissions = new Map([["p", true]]);
      return result;
    } } });
    if (scenario === "no-host") f.io.serverId = "";
    if (scenario === "existing") await f.deps.store.updateAgentState("source", p =>
      ({ ...p, handoffTargetAgentId: "existing" }));
    f.io.failSend = scenario === "lost-send";
    if (scenario === "parent-lost") f.io.onSend = () => {
      if (f.io.deliveries.at(-1)?.id === "parent") throw new Error("lost notification");
      return undefined;
    };
    f.client.connect = async () => { throw new Error("offline"); };
    await Promise.all([after("initial"), after("initial")]);
    if (f.timers.size) await f.tick();
    await f.reload(); await f.turn(); await f.reload();
    const deliveries = f.io.deliveries;
    assert.deepEqual([f.created.length, f.switches.length, f.io.withdrawals, f.archived.length],
      [["existing", "no-host"].includes(scenario) ? 0 : 1, 0, 0, 0]);
    assert.deepEqual(deliveries.map(d => d.id), scenario.startsWith("parent") ? ["successor", "parent"] :
      scenario === "lost-send" ? ["successor"] : []);
    if (scenario.startsWith("parent")) {
      assert.equal((await f.state()).nativeFallback?.parentNotice, scenario === "parent" ? "notified" : "unknown");
      assert.equal(f.notices.filter(n => /人工/.test(n.reason)).length, scenario === "parent" ? 0 : 1);
      assert.match(deliveries[1].text, /initial/);
      assert.match(deliveries[1].text, /successor/);
      assert.match(deliveries[1].text, /未.*订阅/);
      assert.equal((await f.state()).nativeFallback?.phase, "sent");
    } else {
      assert.equal(f.notices.filter(n => /人工/.test(n.reason)).length, 1);
      if (scenario === "existing") assert.equal((await f.state()).handoffTargetAgentId, "existing");
    }
  });
}

for (const [name, reply, count] of [
  ["现场", "已触达子 Agent **230K 上下文门禁**（当前 235K），按规则已完成本轮基线核验、隔离初始化与全部 4 项最小反例 RED 留证，并落盘续接快照后停手回报，待自动/手动接力继续修复（未宣称完成或冻结）。\n### 已完成\n4/4 FAIL\n### 续接断点与下一步\n接力直接从断点推进，修改两模块，同断言跑 GREEN 和回归，生成补丁与报告。", 1],
  ["否定结案", "已完成全部样例检查，但任务并未完结，等待下一棒从断点接手。", 1],
  ["阶段", "已完成所有数据整理，整体任务还没做完。下一棒从断点继续验证。", 1],
  ["无剩余", "已完成全部事项，没有未完成的任务，无需继续。", 0],
  ["行内引用", "此前写过「尚未完成，需要接力」。目前所有工作已完成。", 0],
  ["无需授权", "已完成全部基线，实施未完成，无需等待用户授权，下一棒继续处理。", 1],
  ["交接待续", "已完成全部基线，主任务待续，留给下一棒。", 1],
  ["真完结", "所有任务已完成，最终报告已落盘。无需接力。", 0],
  ["历史", "> 上一轮尚未完成，请接力继续。\n最终报告已落盘，全部任务已完成。", 0],
  ["历史代码", "历史记录如下\n~~~text\n任务未完成，需要接力\n~~~\n全部工作已完成。", 0],
  ["建议接力", "最终报告已落盘。如有需要，建议下一棒继续观察。", 0],
  ["建议", "全部任务已完成。建议下一步继续观察。", 0],
  ["授权", "已完成全部调查，剩余工作未完成，需等待用户授权后再继续。", 0],
  ["停止", "按用户要求停止，任务未完成。", 0],
  ["已有接力", "已完成全部反例，任务未完成，已有接力者在执行。", 0],
] as const) {
  it(`P0-FALSE-DONE 无项目父链 ${name}`, async t => {
    const { f, after } = await registeredSub(t);
    f.snap.workspaceId = f.event.agent.workspaceId = null;
    f.entries[1].item = { type: "user_message", text: "继续核实", sourceAgentId: "parent" } as TimelineEntryLike["item"];
    f.add({ type: "assistant_message", text: reply }, "initial");
    f.drop(238_809);
    if (name === "已有接力") await f.deps.store.updateAgentState("source", s =>
      ({ ...s, handoffDone: true, handoffTargetAgentId: "existing" }));
    await after("initial"); await after("initial");
    if (f.timers.size) await f.tick();
    await f.reload(); await f.turn();
    assert.deepEqual([f.switches.length, f.created.length, f.io.deliveries.length, f.archived.length], [count, 0, 0, 0]);
    if (count) assert.equal(f.switches[0].messageId, "context-handoff-resume:source:initial");
  });
}

for (const scenario of ["foreign-client", "conflicting-outcomes", "prior-fallback", "late-owner", "dirty-checkpoint",
  "busy-parent", "restart", "origin-approval", "no-address"]) {
  it(`P0 复核边界 ${scenario}`, async t => {
    const { f, after } = await registeredSub(t);
    f.drop(238_809);
    if (scenario === "no-address") f.io.serverId = "";
    if (scenario === "foreign-client") Object.assign(f.client, { serverId: () => "different" });
    if (scenario === "prior-fallback") f.snap.labels = { "context-handoff.native-fallback": "prior" };
    if (!["foreign-client", "conflicting-outcomes", "no-address"].includes(scenario)) {
      f.client.connect = async () => { throw new Error("offline"); };
    }
    if (scenario === "origin-approval") f.snap.pendingPermissions = { request: {} };
    const ref = f.paseo.agents.ref;
    f.paseo.agents.ref = id => {
      const session = ref(id);
      if (scenario === "busy-parent" && id === "parent") session.queue = { list: async () => ({ held: true, items: [] }) };
      return session;
    };
    f.paseo.workspaces.ref = () => ({ agents: { create: opts => f.paseo.agents.create({ ...opts, cwd: f.snap.cwd }) } });
    const update = f.deps.store.updateAgentState.bind(f.deps.store);
    let injected = false;
    f.deps.store.updateAgentState = async (id, fn) => {
      const state = await update(id, fn);
      if (state.nativeFallback?.phase === "sending" && !injected) {
        injected = true;
        if (scenario === "late-owner") f.snap.parentAgentId = "different";
        if (scenario === "dirty-checkpoint") await writeFile(state.handoffFilePath!, "changed");
        if (scenario === "restart") f.deps.scheduler!.dispose();
      }
      return state;
    };
    await after("initial");
    if (f.timers.size) await f.tick();
    if (scenario === "conflicting-outcomes") {
      const provider = f.switches[0].provider;
      await after("resume", provider);
      f.event.outcome = { kind: "canceled", reason: "interrupted" }; await after("resume", provider);
      f.arrive(); await f.reload();
      assert.equal((await f.state()).pendingInPlaceSwitch?.recovery?.status, "conflict");
    }
    await f.reload(); await f.reload();
    const created = ["late-owner", "dirty-checkpoint", "restart"].includes(scenario);
    assert.deepEqual([f.switches.length, f.created.length, f.io.deliveries.length, f.io.withdrawals, f.archived.length],
      [scenario === "conflicting-outcomes" ? 1 : 0, created ? 1 : 0, 0, 0, 0]);
    if (created) {
      assert.equal((await f.state()).nativeFallback?.phase, "blocked");
      assert.equal(f.notices.filter(n => /人工/.test(n.reason)).length, 1);
    }
  });
}

it("P0 切换 RPC 跨过截止时间，慢关闭迟到入队暂停，不重发", async t => {
  const { f, after } = await registeredSub(t);
  let called!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { called = resolve; });
  const closing = new Promise<void>(resolve => { release = resolve; });
  f.client.switchAgentProvider = async (_, opts) => {
    f.switches.push(opts);
    called();
    await closing;
    return { deliveryStatus: "queued" };
  };
  f.drop(238_809);
  await after("initial");
  const rpc = f.tick();
  await entered;
  f.advance(130_000);
  await f.tick();
  const atDeadline = (await f.state()).pendingInPlaceSwitch;
  release();
  await rpc;
  f.io.queue.held = true;
  f.io.queue.items.push({ id: f.switches[0].messageId });
  await f.update(); await f.reload();
  assert.equal(atDeadline?.recovery?.status, "unknown");
  assert.equal((await f.state()).pendingInPlaceSwitch?.recovery?.status, "paused");
  assert.deepEqual([f.notices.length, f.switches.length, f.created.length, f.io.withdrawals, f.io.deliveries.length], [1, 1, 0, 0, 0]);
});

for (const mode of ["终态", "失败", "多段授权", "建议未完", "无未完成项", "父队列异常", "既有后继", "无项目降级"]) {
  it(`恢复 B2 注册入口 ${mode}`, async t => {
    const { f, after } = await registeredSub(t);
    f.drop(238_809);
    const ref = f.paseo.agents.ref;
    const receipt = mode === "终态" || mode === "失败";
    let unavailable = false;
    let queried = 0;
    f.paseo.agents.ref = id => {
      const r = ref(id);
      if (mode === "无项目降级") {
        r.current = () => null;
        r.refresh = async () => null;
      }
      if ((id === "source" && unavailable) || (id === "parent" && mode === "父队列异常")) {
        r.queue = { list: async () => { queried++; throw new Error("offline"); } };
      }
      return r;
    };
    if (mode === "无项目降级" || mode === "父队列异常") {
      f.paseo.providers = { listAvailable: async () => ({ providers: [{ provider: "antigravity", available: true }] }) };
      f.client.fetchAgent = async id => {
        queried++;
        const live = ref(id).current();
        return live ? { agent: { ...live } } : null;
      };
      f.paseo.workspaces.ref = () => ({ agents: { create: opts => f.paseo.agents.create({ ...opts, cwd: f.snap.cwd }) } });
    }
    if (mode === "既有后继") await f.deps.store.updateAgentState("source", s => ({
      ...s, handoffTargetAgentId: "other", handoffFilePath: "before", lastInPlaceHandoffTurnId: "old",
    }));
    f.add({ type: "tool_call", name: "agent_message", status: "completed", detail: { from: "parent" } }, "initial");
    if (mode === "多段授权") {
      f.add({ type: "assistant_message", text: "等待用户授权才能写入。" }, "initial");
      f.add({ type: "tool_call", name: "note", status: "completed", detail: { type: "note" } }, "initial");
      f.add({ type: "assistant_message", text: "进度已记录，当前停手。" }, "initial");
    }
    if (mode === "建议未完") f.add({ type: "assistant_message", text: "已完成全部反例。建议先改入口，修复尚未完成。" }, "initial");
    if (mode === "无未完成项") f.add({ type: "assistant_message", text: "全部工作已完成，无未完成项。" }, "initial");
    await after("initial");
    if (f.timers.size) await f.tick();
    if (receipt) {
      f.arrive(); unavailable = true;
      if (mode === "失败") f.event.outcome = { kind: "failed", error: { message: "failed" } };
      await after("resume");
    }
    await f.reload();
    const state = await f.state();
    if (receipt || mode === "父队列异常" || mode === "无项目降级") assert.ok(queried);
    if (receipt) assert.equal(state.lastSwitchReceipt?.status, mode === "失败" ? "failed" : "completed");
    if (mode === "父队列异常") assert.equal(state.nativeFallback, undefined);
    if (mode === "既有后继") assert.deepEqual([state.handoffFilePath, state.lastInPlaceHandoffTurnId], ["before", "old"]);
    if (mode === "无项目降级") {
      assert.equal(state.nativeFallback?.phase, "sent");
      assert.equal(state.nativeFallback?.parentNotice, "notified");
      await after("initial");
      if (f.timers.size) await f.tick();
    }
    assert.deepEqual([f.switches.length, f.created.length, f.io.deliveries.map(d => d.id), f.io.withdrawals, f.archived.length],
      [receipt || mode === "建议未完" ? 1 : 0, mode === "无项目降级" ? 1 : 0,
        mode === "无项目降级" ? ["successor", "parent"] : [], 0, 0]);
  });
}
