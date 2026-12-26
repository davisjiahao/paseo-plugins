import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createYuguangServer } from "../index.server.ts";
import { getReadOnlySummaryRpc, queryMattersRpc } from "../shared/contracts.ts";
import { localCommand, readLocalMatters } from "../server/core/local.ts";
import { deriveReadOnlySummary } from "../server/projection-engine.ts";
import { YuguangService } from "../server/yuguang-service.ts";
import type { HostAgentSummary } from "../shared/identity.ts";
import { yuguangMatterProjectionSchema, yuguangReadOnlySummarySchema } from "../shared/projection.ts";

const scope = { version: 1, hostId: "self", userScope: "owner", assistantId: "root", engineId: "hermes-acp" };
const secret = "不可展示的原文 /tmp/private/hidden.md";
const instant = Date.now();
const at = new Date(instant).toISOString();

function fixture(t: TestContext) {
  const home = mkdtempSync(path.join(tmpdir(), "yg-projection-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(path.join(home, "daily"));
  const write = (name: string, data: unknown) => writeFileSync(path.join(home, name),
    typeof data === "string" ? data : JSON.stringify(data), { mode: 0o600 });
  const agent = (id: string, fields?: Partial<HostAgentSummary>): HostAgentSummary => ({
    id, hostId: scope.hostId, provider: "hermes", status: "idle", updatedAt: at, ...fields,
  });
  const agents = [agent(scope.assistantId)];
  const service = new YuguangService({ coreHome: home, userScope: scope.userScope,
    enabled: true, now: () => instant, staleTtlMs: 60_000 });
  service.setHostReader({
    resolveTrustedHostId: async () => scope.hostId,
    listAgents: async () => agents,
    listWorkspaces: async () => [],
  });
  const bind = async () => {
    const { state } = await service.configureBinding({ enabled: true, assistantId: scope.assistantId });
    assert.equal(state.identity.status, "bound");
  };
  const record = (agentId: string, fields = {}) => ({
    agentId, stage: "running", updatedAt: at, archived: false, closed: false,
    next: secret, canonicalCwd: secret, lastTurnId: secret, ...fields,
  });
  const daily = (...items: ReturnType<typeof record>[]) => {
    write("daily/enabled.json", { version: 1, enabled: true, resume: false });
    write("daily/state.json", { version: 1, updatedAt: at, resumes: {},
      sessions: Object.fromEntries(items.map(item => [item.agentId, item])) });
  };
  return { home, write, agent, agents, service, bind, daily, record };
}

test("本地账本与日常状态只读合并，查询与侧栏同源，完成后不再告警", async t => {
  const { home, write, agent, agents, service, bind, daily, record } = fixture(t);
  write("scope.json", scope);
  agents.push(agent("work", { status: "running" }));
  daily(record("work"));
  localCommand(home, ["add", secret, "--due", "2000-01-01T00:00:00Z"]);
  const id = readLocalMatters(home)[0]!.id;
  await bind();
  const before = readdirSync(home, { recursive: true });
  const ledger = readFileSync(path.join(home, "daily/state.json"));
  const projection = yuguangMatterProjectionSchema.parse(await service.queryMatters());
  assert.equal(projection.counts.todoTotal, 2);
  assert.equal(projection.waitingDecision[0]?.matterId, id);
  assert.equal(projection.inProgress[0]?.openTarget?.agentId, "work");
  const summary = yuguangReadOnlySummarySchema.parse(await service.getReadOnlySummary());
  assert.deepEqual(summary, deriveReadOnlySummary(projection));
  assert.doesNotMatch(JSON.stringify([projection, summary]), /不可展示|private|hidden\.md/);
  assert.deepEqual(readdirSync(home, { recursive: true }), before);
  assert.deepEqual(readFileSync(path.join(home, "daily/state.json")), ledger);
  localCommand(home, ["done", id]);
  daily(record("work", { stage: "completed", work: true, unfinished: false }));
  for (const view of [await service.getReadOnlySummary(), await service.queryMatters()]) {
    assert.equal(view.counts.todoTotal, 0);
    assert.equal(view.counts.doneCount, 1);
  }
});

test("同会话审批以宿主为准，解决后不回退为旧的待授权", async t => {
  const { write, agents, service, bind, daily, record } = fixture(t);
  write("scope.json", scope);
  daily(record("root", { stage: "awaiting_permission", pendingPermissionCount: 1 }));
  agents[0]!.pendingPermissions = [{ id: "approval" }];
  await bind();
  const current = await service.queryMatters();
  assert.equal(current.counts.todoTotal, 1);
  assert.equal(current.waitingDecision[0]?.sourceId, "paseo-session-watch");
  agents[0]!.pendingPermissions = [];
  for (const view of [await service.queryMatters(), await service.getReadOnlySummary()]) {
    assert.equal(view.counts.todoTotal, 0);
    assert.equal(view.counts.doneCount, 1);
  }
});

test("已关闭、已归档、跨宿主、失联、过期和闲聊记录不得变回待办", async t => {
  const { write, agent, agents, service, bind, daily, record } = fixture(t);
  write("scope.json", scope);
  agents.push(agent("closed", { status: "closed" }), agent("archived", { archivedAt: at }),
    agent("other", { hostId: "other", status: "running" }), agent("old", { status: "running" }),
    agent("chat", { status: "running", metadata: { "yuguang.ordinaryChat": true } }),
    agent("finished", { attentionReason: "finished" }), agent("moved", { status: "running" }),
    agent("closed-record", { status: "running" }), agent("archived-record", { status: "running" }));
  daily(record("closed"), record("archived"), record("other"), record("gone"), record("chat"),
    record("finished", { stage: "resumed", updatedAt: new Date(instant - 500).toISOString() }),
    record("moved", { workspaceId: "different" }),
    record("closed-record", { closed: true }), record("archived-record", { archived: true }),
    record("old", { updatedAt: new Date(instant - 60_001).toISOString() }));
  await bind();
  const summary = await service.getReadOnlySummary();
  assert.equal(summary.counts.todoTotal, 0);
  assert.equal(summary.trustworthyZero, false);
  assert.equal(summary.availability, "stale");
});

test("同回合长运行按宿主实时活跃时间保鲜，宿主失活、无同回合证实或跨回合旧记录严格隔离", async t => {
  const { write, agent, agents, service, bind, daily, record } = fixture(t);
  write("scope.json", scope);
  const oldAt = new Date(instant - 120_000).toISOString();
  const freshAt = new Date(instant - 5_000).toISOString();
  const futureAt = new Date(instant + 5_000).toISOString();
  await bind();

  // 1. 同回合长运行且宿主持续活跃：不误判 stale，正常投影为办理中
  agents.push(agent("long-live", {
    status: "running",
    activeTurn: { turnId: "turn-live", startedAt: oldAt },
    updatedAt: freshAt,
  }));
  // 2. 宿主已切到新回合（turn-3），账本停留在旧回合（turn-2）：旧记录自动失效，不拖脏整源
  agents.push(agent("advanced-turn", {
    status: "running",
    activeTurn: { turnId: "turn-3", startedAt: freshAt },
    updatedAt: freshAt,
  }));
  daily(
    record("long-live", { activeTurnId: "turn-live", updatedAt: oldAt }),
    record("advanced-turn", { activeTurnId: "turn-2", updatedAt: oldAt }),
  );
  const liveProjection = yuguangMatterProjectionSchema.parse(await service.queryMatters());
  const liveDaily = liveProjection.sources.find(s => s.sourceId === "yuguang-daily");
  assert.equal(liveDaily?.status, "ready");
  assert.equal(liveDaily?.stale, false);
  assert.equal(liveProjection.counts.inProgress, 1);
  assert.equal(liveProjection.inProgress[0]?.openTarget?.agentId, "long-live");

  // 3. 同回合但宿主自身也已超过 staleTtlMs 无活跃更新：仍必须判 stale
  agents[1] = agent("long-live", {
    status: "running",
    activeTurn: { turnId: "turn-live", startedAt: oldAt },
    updatedAt: new Date(instant - 60_001).toISOString(),
  });
  const hungSummary = await service.getReadOnlySummary();
  assert.equal(hungSummary.availability, "stale");
  assert.equal(hungSummary.trustworthyZero, false);
  assert.equal(hungSummary.counts.inProgress, 0);

  // 4. 宿主时间戳未来漂移（> nowMs）：拒绝借未来时间保鲜，回退按账本时间判 stale
  agents[1] = agent("long-live", {
    status: "running",
    activeTurn: { turnId: "turn-live", startedAt: oldAt },
    updatedAt: futureAt,
  });
  const futureSummary = await service.getReadOnlySummary();
  assert.equal(futureSummary.availability, "stale");
  assert.equal(futureSummary.trustworthyZero, false);
  assert.equal(futureSummary.counts.inProgress, 0);
});

test("createYuguangServer 宿主读取器真实透传 activeTurn，长回合与跨回合旧记录端到端生效", async t => {
  const { home, write, agent, agents, daily, record } = fixture(t);
  write("scope.json", scope);
  const oldAt = new Date(instant - 120_000).toISOString();
  const freshAt = new Date(instant - 5_000).toISOString();
  agents.push(
    agent("same-turn", {
      status: "running",
      activeTurn: { turnId: "turn-same", startedAt: oldAt },
      updatedAt: freshAt,
    }),
    agent("next-turn", {
      status: "running",
      activeTurn: { turnId: "turn-new", startedAt: freshAt },
      updatedAt: freshAt,
    }),
  );
  daily(
    record("same-turn", { activeTurnId: "turn-same", updatedAt: oldAt }),
    record("next-turn", { activeTurnId: "turn-old", updatedAt: oldAt }),
  );
  const handlers = new Map<string, (input: unknown, context: unknown) => unknown>();
  const server = {
    registerSettings: () => ({
      read: async () => ({ status: "ready", revision: "r1", values: {
        enabled: true, hostId: scope.hostId, userScope: scope.userScope, defaultEngineId: scope.engineId,
        staleTtlMs: 60_000,
      } }),
      subscribe: () => () => {},
    }),
    addHook: () => () => {},
    handle: ({ name }: { name: string }, handler: (input: unknown, context: unknown) => unknown) =>
      handlers.set(name, handler),
  } as unknown as PluginServerContext;
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: scope.hostId } }) },
    agents: { list: async () => ({ entries: agents.map(a => ({ agent: a })) }) },
    workspaces: { list: async () => ({ entries: [] }) },
  };
  const plugin = createYuguangServer(server, { coreHome: home, now: () => instant });
  t.after(() => plugin.dispose());
  const query = queryMattersRpc.output.parse(await handlers.get(queryMattersRpc.name)!({}, { paseo }));
  const dailySource = query.sources.find(s => s.sourceId === "yuguang-daily");
  assert.equal(dailySource?.status, "ready");
  assert.equal(dailySource?.stale, false);
  assert.equal(query.degradedReasons.length, 0);
  assert.equal(query.counts.inProgress, 1);
  assert.equal(query.inProgress[0]?.openTarget?.agentId, "same-turn");
});

test("未绑定、无映射、四种错域、撤权标记与运行时失权均不展示核心账本", async t => {
  const { home, service, write, bind } = fixture(t);
  localCommand(home, ["add", secret]);
  write("scope.json", scope);
  assert.equal((await service.queryMatters()).availability, "unbound");
  await bind();
  assert.equal((await service.queryMatters()).counts.todoTotal, 1);
  rmSync(path.join(home, "scope.json"));
  const legacy = await service.queryMatters();
  assert.equal(legacy.sources.length, 1);
  assert.equal(legacy.trustworthyZero, true);
  for (const key of ["hostId", "userScope", "assistantId", "engineId"]) {
    write("scope.json", { ...scope, [key]: "other" });
    const view = await service.getReadOnlySummary();
    assert.equal(view.counts.todoTotal, 0);
    assert.equal(view.trustworthyZero, false);
  }
  write("scope.json", scope);
  write("scope.revoked", "revoked");
  assert.equal((await service.queryMatters()).counts.todoTotal, 0);
  rmSync(path.join(home, "scope.revoked"));
  assert.equal((await service.queryMatters()).counts.todoTotal, 1);
  service.revokeAuthorization();
  assert.equal((await service.getReadOnlySummary()).counts.todoTotal, 0);
});

test("配置、日常、账本损坏只报告受控状态，不能把未知报成可信零", async t => {
  const { home, service, write, bind, daily, record } = fixture(t);
  await bind();
  const unavailable = async () => {
    const view = await service.getReadOnlySummary();
    assert.equal(view.counts.todoTotal, 0);
    assert.equal(view.trustworthyZero, false);
    assert.doesNotMatch(JSON.stringify(view), /不可展示|private|hidden\.md/);
  };
  write("scope.json", secret);
  await unavailable();
  write("scope.json", scope);
  write("daily/enabled.json", secret);
  await unavailable();
  daily(record("root"));
  write("daily/state.json", secret);
  await unavailable();
  write("daily/enabled.json", { version: 1, enabled: false, resume: false });
  assert.equal((await service.queryMatters()).trustworthyZero, true);
  mkdirSync(path.join(home, "local"));
  write("local/invalid", secret);
  await unavailable();
});

test("无效设置、关闭开关后通过原 RPC 单独绑定，均不得恢复核心读取", async t => {
  const { home, service, write, bind } = fixture(t);
  write("scope.json", scope);
  localCommand(home, ["add", secret]);
  await bind();
  assert.equal((await service.getReadOnlySummary()).counts.todoTotal, 1);
  service.handleInvalidSettingsUpdate("invalid");
  assert.equal((await service.getReadOnlySummary()).counts.todoTotal, 0);
  service.applySettings({ enabled: false, userScope: scope.userScope,
    defaultEngineId: scope.engineId, staleTtlMs: 60_000 });
  await bind();
  assert.equal((await service.getReadOnlySummary()).counts.todoTotal, 0);
});

test("来源读取途中撤权，不把晚到的本地事项带入响应", async t => {
  const { home, service, write, bind } = fixture(t);
  write("scope.json", scope);
  localCommand(home, ["add", secret]);
  await bind();
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  service.registerOptionalSource({
    sourceId: "delayed", kind: "optional_provider", displayName: "延迟来源", contractVersion: 1,
    async readSnapshot() {
      enter();
      await released;
      return { sourceId: "delayed", contractVersion: 1, observedAt: at, status: "empty", observations: [] };
    },
  });
  const pending = service.getReadOnlySummary();
  await entered;
  service.revokeAuthorization();
  release();
  const view = await pending;
  assert.equal(view.counts.todoTotal, 0);
  assert.equal(view.scope, null);
});

test("独立 CLI 写入后，正式查询和摘要 RPC 经同一授权读取，完成后同步消失", async t => {
  const { home, write, agents, agent, daily, record } = fixture(t);
  write("scope.json", scope);
  agents.push(agent("blocked"));
  daily(record("blocked", { stage: "completed", work: true, unfinished: true, blocked: true }));
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [
    fileURLToPath(new URL("../server/core/standalone.ts", import.meta.url)), "--home", home, ...args,
  ], { encoding: "utf8", env: { HOME: home, PASEO_HOME: path.join(home, ".paseo") } }));
  const { id } = cli("add", secret);
  const handlers = new Map<string, (input: unknown, context: unknown) => unknown>();
  const server = {
    registerSettings: () => ({
      read: async () => ({ status: "ready", revision: "r1", values: {
        enabled: true, hostId: scope.hostId, userScope: scope.userScope, defaultEngineId: scope.engineId,
      } }),
      subscribe: () => () => {},
    }),
    addHook: () => () => {},
    handle: ({ name }: { name: string }, handler: (input: unknown, context: unknown) => unknown) =>
      handlers.set(name, handler),
  } as unknown as PluginServerContext;
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: scope.hostId } }) },
    agents: { list: async () => ({ entries: agents.map(agent => ({ agent })) }) },
    workspaces: { list: async () => ({ entries: [] }) },
  };
  const plugin = createYuguangServer(server, { coreHome: home, now: () => instant });
  t.after(() => plugin.dispose());
  async function checkBoth() {
    const query = queryMattersRpc.output.parse(await handlers.get(queryMattersRpc.name)!({}, { paseo }));
    const summary = getReadOnlySummaryRpc.output.parse(await handlers.get(getReadOnlySummaryRpc.name)!({}, { paseo }));
    assert.deepEqual(summary, deriveReadOnlySummary(query));
    assert.doesNotMatch(JSON.stringify([query, summary]), /不可展示|private|hidden\.md/);
    return summary;
  }
  const first = await checkBoth();
  assert.equal(first.inProgress[0]?.matterId, id);
  assert.equal(first.waitingDecision[0]?.statusLabel, "办理受阻");
  cli("done", id);
  cli("daily", "off");
  const second = await checkBoth();
  assert.equal(second.counts.todoTotal, 0);
  assert.equal(second.counts.doneCount, 1);
});
