import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createYuguangServer } from "../index.server.ts";
import { FIXED_READONLY_RESUME_PROMPT } from "../server/core/daily-runtime.ts";
import { resolveCoreHome } from "../server/core-adapter.ts";
import { yuguangMatterProjectionSchema, yuguangReadOnlySummarySchema } from "../shared/projection.ts";

const pin = {
  version: 1, hostId: "test-host", assistantId: "primary", userScope: "owner", engineId: "hermes-acp",
};
const settings = { enabled: true, userScope: pin.userScope };
const turnId = "turn-a";
const bind = { ...pin, enabled: true };
type Handler = (input: unknown, context: unknown) => unknown;

function fixture(t: TestContext, config: {
  scope?: object | null; enabled?: boolean; hostId?: string; archived?: boolean; resume?: boolean;
  hostFailures?: number; settings?: Record<string, unknown>;
  listAgents?: (options: { page: { cursor?: string; limit: number } }) => Promise<{
    entries: Array<{ agent: unknown }>; pageInfo: { hasMore: boolean; nextCursor: string | null };
  }>;
} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "yg-adapter-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const write = (file: string, data: unknown) =>
    fs.writeFileSync(path.join(home, file), JSON.stringify(data), { mode: 0o600 });
  if (config.scope !== null) write("scope.json", config.scope ?? pin);
  fs.mkdirSync(path.join(home, "daily"));
  write("daily/enabled.json", { version: 1, enabled: true, resume: config.resume ?? true });
  const ledger = path.join(home, "daily/state.json");
  const state = () => JSON.parse(fs.readFileSync(ledger, "utf8"));
  const agent = { id: "worker", cwd: home, workspaceId: "ws", provider: "codex",
    parentAgentId: null, background: false, metadata: { targetAgentId: "other" },
    pendingPermissions: [], activeTurn: null, status: "idle", lastUserMessageAt: new Date().toISOString() };
  let assistant = { ...agent, id: pin.assistantId, provider: "hermes", metadata: {},
    archivedAt: config.archived ? new Date().toISOString() : null };
  const reads = { hosts: 0, timeline: 0, agents: 0 };
  const sent: unknown[] = [];
  const gates = {
    async beforeTimeline() {},
    async beforeHost() {},
    async beforeSettings() {},
    async beforeAssistant() {},
    async beforePeer() {},
  };
  const paseo = {
    hosts: { async list() {
      ++reads.hosts;
      await gates.beforeHost();
      if ((config.hostFailures ?? 0) >= reads.hosts) throw new Error("isolated host unavailable");
      return { self: { serverId: config.hostId ?? pin.hostId } };
    } },
    agents: {
      list: async (options: { page: { cursor?: string; limit: number } }) => {
        ++reads.agents;
        if (config.listAgents) return config.listAgents(options);
        return { entries: [{ agent }, { agent: assistant }], pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref(id: string) {
        if (id === pin.assistantId) return {
          refresh: async () => {
            await gates.beforeAssistant();
            return assistant.id === "missing" || assistant.status === "closed" ? null : { agent: assistant };
          },
        };
        assert.equal(id, agent.id);
        return {
          timeline: { async refetch() {
            ++reads.timeline;
            await gates.beforeTimeline();
            const items = [
              { type: "user_message", text: "【余光续办一次】\n请只读核对本地项目代码清单与单测状态，仅做本地盘点。" },
              { type: "assistant_message", text: "已完成第一部分核对，仍有 1 项待核对。" },
            ];
            return { agent, entries: items.map((item, i) => ({
              item, turnId, provider: "codex", timestamp: new Date().toISOString(),
              seqStart: i + 1, seqEnd: i + 1, collapsed: [],
            })) };
          } },
          refresh: async () => {
            await gates.beforePeer();
            return { agent };
          },
          async send(text: string, options: unknown) { sent.push({ id, text, options }); },
        };
      },
    },
    workspaces: { list: async () => ({ entries: [{ id: "ws", workspaceDirectory: home }] }) },
  };
  function start() {
    const hooks = new Map<string, Handler>();
    const rpcs = new Map<string, Handler>();
    let update!: (state: unknown) => void;
    const server = {
      registerSettings: () => ({
        async read() {
          await gates.beforeSettings();
          return { status: "ready", values: { ...settings, ...config.settings, enabled: config.enabled ?? true } };
        },
        subscribe(fn: typeof update) { update = fn; return () => {}; },
      }),
      addHook(name: string, fn: Handler) {
        assert.equal(hooks.has(name), false);
        hooks.set(name, fn);
        return () => hooks.delete(name);
      },
      handle({ name }: { name: string }, fn: Handler) { rpcs.set(name, fn); },
    } as unknown as PluginServerContext;
    const instance = createYuguangServer(server, { coreHome: home });
    t.after(instance.dispose);
    assert.equal(hooks.size, 8);
    const emit = async (name: string, extra = {}) => {
      const control = new AbortController();
      try {
        await hooks.get("agent." + name)!({ agent, turnId, outcome: { kind: "completed" }, ...extra },
          { paseo, signal: control.signal });
      } finally {
        control.abort();
      }
    };
    const rpc = async (name: string, input = {}) => rpcs.get("yuguang." + name)!(input, { paseo });
    return { ...instance, emit, rpc, update, hooks };
  }
  return { home, start, ledger, state, sent, reads, gates, write, agent,
    archiveAssistant() { assistant = { ...assistant, archivedAt: new Date().toISOString() }; },
    removeAssistant() { assistant = { ...assistant, id: "missing" }; },
  };
}

function barrier() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const done = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, block: async () => { enter(); await done; } };
}

test("默认根与隔离根分离，显式默认 PASEO_HOME 仍读取独立账本", t => {
  const old = process.env.PASEO_HOME;
  t.after(() => {
    if (old === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = old;
  });
  for (const value of ["", "~/.paseo", path.join(os.homedir(), ".paseo")]) {
    process.env.PASEO_HOME = value;
    assert.equal(resolveCoreHome(), path.join(os.homedir(), ".yuguang"));
  }
  process.env.PASEO_HOME = "~/isolated";
  assert.equal(resolveCoreHome(), path.join(os.homedir(), "isolated/plugin-data/paseo-yuguang/core"));
});

test("测试预加载脚本隔离默认 PASEO_HOME，避免误读写本机 ~/.yuguang，同时保留显式自定义隔离根", () => {
  const realCoreHome = path.join(os.homedir(), ".yuguang");
  const probe = `
    import { resolveCoreHome } from "./server/core-adapter.ts";
    console.log(JSON.stringify({ paseoHome: process.env.PASEO_HOME, coreHome: resolveCoreHome() }));
  `;
  const runProbe = (paseoHome?: string) => {
    const env: NodeJS.ProcessEnv = { HOME: os.homedir(), PATH: process.env.PATH };
    if (paseoHome !== undefined) env.PASEO_HOME = paseoHome;
    const stdout = execFileSync(
      process.execPath,
      ["--import", "./tests/isolate-paseo-home.ts", "--input-type=module", "-e", probe],
      { cwd: path.resolve(import.meta.dirname, ".."), env, encoding: "utf8" },
    );
    return JSON.parse(stdout.trim()) as { paseoHome: string; coreHome: string };
  };

  for (const input of [undefined, "", "~/.paseo", "~/.paseo/", path.join(os.homedir(), ".paseo")]) {
    const res = runProbe(input);
    assert.notEqual(res.coreHome, realCoreHome, `input=${String(input)} 不得落到本机 ~/.yuguang`);
    assert.equal(
      res.coreHome,
      path.join(res.paseoHome, "plugin-data", "paseo-yuguang", "core"),
    );
    assert.equal(fs.existsSync(res.paseoHome), false, "退出后应清理自动创建的临时隔离目录");
  }

  const explicitRoot = path.join(os.tmpdir(), "paseo-yuguang-explicit-custom-root");
  const custom = runProbe(explicitRoot);
  assert.equal(custom.paseoHome, explicitRoot);
  assert.equal(custom.coreHome, path.join(explicitRoot, "plugin-data", "paseo-yuguang", "core"));
});

test("首个 hook 自行恢复合法绑定，原会话只读排队一次，投影与侧栏同源", async t => {
  const f = fixture(t);
  const { emit, rpc, service, dispose, hooks } = f.start();
  await emit("turn.before");
  assert.equal(service.getState().identity.status, "bound");
  assert.equal(f.state().sessions.worker.activeTurnId, turnId);
  await emit("turn.after");
  await emit("turn.after");
  assert.equal(f.sent.length, 1);
  const receipt = f.state().resumes["worker::turn-a"];
  assert.equal(receipt.status, "sent");
  assert.deepEqual(f.sent[0], { id: "worker", text: FIXED_READONLY_RESUME_PROMPT,
    options: { activeTurnBehavior: "queue", messageId: receipt.messageId } });
  const projection = yuguangMatterProjectionSchema.parse(await rpc("query-matters"));
  const summary = yuguangReadOnlySummarySchema.parse(await rpc("get-readonly-summary"));
  assert.deepEqual(summary.counts, projection.counts);
  assert.ok(projection.sources.some(source => source.sourceId === "yuguang-daily" && source.status === "ready"));
  assert.equal(projection.inProgress[0]?.openTarget?.agentId, "worker");
  await dispose();
  assert.equal(hooks.size, 0);
});

test("审批、关闭和归档仍由同一组真实 hook 交给核心", async t => {
  const f = fixture(t);
  const { emit } = f.start();
  await emit("turn.before");
  await emit("permission.before", { request: { id: "perm", title: "核对申请" } });
  assert.equal(f.state().sessions.worker.pendingPermissionCount, 1);
  await emit("permission.after", { requestId: "perm", resolution: { behavior: "deny" } });
  assert.equal(f.state().sessions.worker.pendingPermissionCount, 0);
  await emit("close.after");
  assert.equal(f.state().sessions.worker.closed, true);
  await emit("archive.after");
  assert.equal(f.state().sessions.worker.archived, true);
  assert.equal(f.sent.length, 0);
});

test("未迁移、设置关闭、作用域缺失和用户域不匹配时零宿主读取", async t => {
  for (const cfg of [{ scope: null }, { enabled: false }, { scope: { ...pin, engineId: undefined } },
    { scope: { ...pin, userScope: "foreign" } }, { scope: { ...pin, engineId: "foreign" } }]) {
    const f = fixture(t, cfg);
    const { emit, rpc } = f.start();
    await emit("turn.before");
    assert.equal(f.reads.hosts, 0);
    await rpc("configure-binding", bind);
    await emit("turn.after");
    assert.equal(f.reads.timeline, 0);
    assert.equal(fs.existsSync(f.ledger), false);
  }
});

test("可信宿主不符、会话不存在或已归档时不接受迁移授权", async t => {
  for (const cfg of [{ hostId: "foreign" }, { scope: { ...pin, assistantId: "missing" } }, { archived: true }]) {
    const f = fixture(t, cfg);
    const { emit, service } = f.start();
    await emit("turn.before");
    assert.equal(service.getState().enabled, false);
    assert.equal(fs.existsSync(f.ledger), false);
  }
});

test("撤权后重载不能从同一迁移凭据恢复，显式重绑后可用", async t => {
  const f = fixture(t);
  const first = f.start();
  await first.rpc("get-state");
  await first.rpc("revoke-authorization");
  await first.dispose();
  const before = f.reads.hosts;
  const second = f.start();
  await second.emit("turn.before");
  assert.equal(f.reads.hosts, before);
  assert.equal(fs.existsSync(f.ledger), false);
  await second.rpc("configure-binding", bind);
  await second.emit("turn.before");
  assert.equal(f.state().sessions.worker.activeTurnId, turnId);
});

for (const action of ["撤权", "同 ID 重绑", "停用", "卸载", "改写身份文件"]) {
  test("读取时间线期间" + action + "不排队、不改账本", async t => {
    const f = fixture(t);
    const gate = barrier();
    f.gates.beforeTimeline = gate.block;
    const host = f.start();
    await host.emit("turn.before");
    const before = fs.readFileSync(f.ledger);
    const job = host.emit("turn.after");
    await gate.entered;
    let disposed;
    try {
      if (action === "撤权") await host.rpc("revoke-authorization");
      if (action === "同 ID 重绑") await host.rpc("configure-binding", bind);
      if (action === "停用") host.update({ status: "ready", values: { ...settings, enabled: false } });
      if (action === "卸载") disposed = host.dispose();
      if (action === "改写身份文件") f.write("scope.json", { ...pin, assistantId: "replacement" });
    } finally {
      gate.release();
    }
    await Promise.all([job, disposed]);
    assert.deepEqual(fs.readFileSync(f.ledger), before);
    assert.equal(f.sent.length, 0);
  });
}

test("自定义引擎已产生启动代次时仍按当前设置恢复，设置不匹配则拒绝", async t => {
  const f = fixture(t, { settings: { defaultEngineId: "custom-acp", engines: [{
    engineId: "custom-acp", displayName: "隔离引擎", protocol: "acp", providerPrefixes: ["hermes"],
  }] } });
  f.write("scope.json", { ...pin, engineId: "custom-acp" });
  const host = f.start();
  await host.emit("turn.before");
  assert.equal(host.service.getState().identity.status, "bound");
  assert.ok(host.service.getState().authGeneration > 1);
  await host.emit("turn.after");
  assert.equal(f.sent.length, 1);
});

test("冷启动宿主暂不可用不会锁死本加载周期，后续事件可恢复一次", async t => {
  const f = fixture(t, { hostFailures: 1 });
  const host = f.start();
  await host.emit("turn.before");
  assert.equal(host.service.getState().enabled, false);
  await host.emit("turn.before");
  assert.equal(host.service.getState().identity.status, "bound");
  assert.equal(f.reads.hosts, 3);
});

test("并发目录按游标完整读取，重复或缺失游标均拒绝续办", async t => {
  for (const mode of ["complete", "repeat", "missing", "limit"] as const) {
    let paged = false;
    const f = fixture(t, {
      listAgents: async ({ page }) => {
        if (!paged) return {
          entries: [{ agent: f.agent }, { agent: { ...f.agent, id: pin.assistantId, provider: "hermes" } }],
          pageInfo: { hasMore: false, nextCursor: null },
        };
        if (page.cursor === "repeat") {
          return { entries: [], pageInfo: { hasMore: true, nextCursor: "repeat" } };
        }
        if (page.cursor === "missing") {
          return { entries: [], pageInfo: { hasMore: true, nextCursor: null } };
        }
        const complete = mode === "complete" && page.cursor === "next";
        return {
          entries: [{ agent: f.agent }, { agent: { ...f.agent, id: pin.assistantId, provider: "hermes" } }],
          pageInfo: { hasMore: !complete,
            nextCursor: mode === "complete" ? "next" : mode === "limit" ? `p${Number(page.cursor?.slice(1) ?? 0) + 1}` : mode },
        };
      },
    });
    const host = f.start();
    await host.emit("turn.before");
    paged = true;
    await host.emit("turn.after");
    assert.equal(f.sent.length, mode === "complete" ? 1 : 0);
    assert.equal(f.reads.agents, mode === "limit" ? 51 : 3);
    if (mode !== "complete") {
      const receipt = f.state().resumes["worker::turn-a"];
      if (receipt) assert.equal(receipt.status, "skipped");
    }
  }
});

test("未观察到同代 turn.before 的旧 turn.after 零账本写入", async t => {
  const f = fixture(t);
  const host = f.start();
  await host.emit("turn.after");
  assert.equal(f.sent.length, 0);
  assert.equal(fs.existsSync(f.ledger), false);
});

test("主会话在事件前归档或消失时拒绝读取时间线，重载不得恢复", async t => {
  for (const action of ["archive", "remove"] as const) {
    const f = fixture(t);
    const host = f.start();
    await host.emit("turn.before");
    const before = fs.readFileSync(f.ledger);
    if (action === "archive") f.archiveAssistant();
    else f.removeAssistant();
    await host.emit("turn.after");
    assert.equal(f.sent.length, 0);
    assert.equal(f.reads.timeline, 0);
    assert.deepEqual(fs.readFileSync(f.ledger), before);
    await host.dispose();
    const reloaded = f.start();
    await reloaded.emit("turn.before");
    assert.equal(reloaded.service.getState().enabled, false,
      `${action}: revoked=${fs.existsSync(path.join(f.home, "scope.revoked"))}`);
  }
});

test("发送前主会话归档或失联时绝不排队", async t => {
  for (const action of ["archive", "remove"] as const) {
    const f = fixture(t);
    const gate = barrier();
    let assistantReads = 0;
    f.gates.beforeAssistant = async () => {
      assistantReads += 1;
      // 事件前复核放行，发送前复核阻断并变更主助理。
      if (assistantReads > 2) await gate.block();
    };
    const host = f.start();
    await host.emit("turn.before");
    const after = host.emit("turn.after");
    await gate.entered;
    if (action === "archive") f.archiveAssistant();
    else f.removeAssistant();
    gate.release();
    await after;
    assert.equal(f.sent.length, 0);
  }
});

test("绕过 RPC 的直接撤权仍写撤销标记，重载后不得恢复", async t => {
  const f = fixture(t);
  const first = f.start();
  await first.rpc("get-state");
  first.service.revokeAuthorization();
  await first.dispose();
  const reads = f.reads.hosts;
  const second = f.start();
  await second.emit("turn.before");
  assert.equal(second.service.getState().enabled, false);
  assert.equal(f.reads.hosts, reads);
  assert.equal(fs.existsSync(f.ledger), false);
});

test("设置晚到不会越过启动快照恢复旧授权", async t => {
  const f = fixture(t);
  const gate = barrier();
  f.gates.beforeSettings = gate.block;
  const host = f.start();
  await host.emit("turn.before");
  host.update({ status: "ready", values: { ...settings, enabled: false } });
  gate.release();
  await host.emit("turn.before");
  assert.equal(host.service.getState().enabled, false);
  assert.equal(fs.existsSync(f.ledger), false);
});
