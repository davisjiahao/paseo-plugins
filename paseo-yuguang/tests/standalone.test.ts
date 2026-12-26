import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { promisify } from "node:util";
import { test, type TestContext } from "node:test";
import { readLocalMatters } from "../server/core/local.ts";

const past = "2025-01-01T08:00:00+08:00";
const identity = { version: 1, hostId: "test-local", userScope: "default", assistantId: "a", engineId: "hermes-acp" };

function fixture(t: TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yg-local-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const core = path.join(tmp, "core");
  fs.mkdirSync(core);
  for (const name of ["standalone.ts", "local.ts", "daily-store.ts", "migrate.ts", "package.json"]) {
    fs.copyFileSync(new URL("../server/core/" + name, import.meta.url), path.join(core, name));
  }
  const home = path.join(tmp, ".yuguang");
  const options = { cwd: core, env: { HOME: tmp, PASEO_HOME: path.join(tmp, "unused") }, encoding: "utf8" as const };
  const run = (args: string[], ok = true) => {
    const result = spawnSync(process.execPath, args, options);
    assert.equal(result.status, ok ? 0 : 1, result.stderr);
    return result.stdout;
  };
  const cli = (...args: string[]) => JSON.parse(run(["standalone.ts", "--home", home, ...args]));
  const concurrent = async (...args: string[]) => {
    const result = await promisify(execFile)(process.execPath, ["standalone.ts", "--home", home, ...args], options);
    return JSON.parse(result.stdout);
  };
  const from = path.join(tmp, "old");
  const scope = path.join(tmp, "scope.json");
  const migrate = (ok: boolean) => run(["migrate.ts", "--home", home, "--from", from, "--scope", scope], ok);
  return { tmp, home, cli, run, concurrent, options, from, scope, migrate };
}

test("拷出的核心独立工作，共用一个账本，备注和状态跨进程保留", t => {
  const { tmp, home, cli, run } = fixture(t);
  assert.deepEqual(readLocalMatters(home), []);
  assert.equal(fs.existsSync(home), false);
  const { id } = JSON.parse(run(["standalone.ts", "add", "写日报", "--due", past]));
  cli("note", id, "本机备注");
  cli("update", id, "已改标题");
  assert.deepEqual(readLocalMatters(home), cli("list"));
  assert.equal(readLocalMatters(home)[0]?.title, "已改标题");
  assert.deepEqual(cli("report")[0].notes, ["本机备注"]);
  assert.equal(cli("tick")[0].id, id);
  assert.deepEqual(cli("tick"), []);
  cli("due", id, "2025-01-01T00:00:00Z");
  assert.deepEqual(cli("tick"), []);
  cli("due", id, "2025-01-02T00:00:00Z");
  assert.equal(cli("tick").length, 1);
  cli("due", id, "none");
  cli("done", id);
  assert.equal(readLocalMatters(home)[0]?.status, "done");
  assert.deepEqual(cli("tick"), []);
  run(["standalone.ts", "note", id, "已完成"], false);
  assert.equal(fs.existsSync(path.join(tmp, "unused")), false);
  assert.equal(fs.statSync(path.join(home, "local", "000000000001", "events.json")).mode & 0o777, 0o600);
});

test("并发新增不丢记录，多个提醒进程合计只提醒一次，已完成不提醒", async t => {
  const { cli, concurrent } = fixture(t);
  const id = cli("add", "无需提醒", "--due", past).id;
  cli("done", id);
  const items = await Promise.all(Array.from({ length: 6 }, (_, i) => concurrent("add", "事项" + i, "--due", past)));
  const ticks = await Promise.all(Array.from({ length: 5 }, () => concurrent("tick")));
  assert.deepEqual(ticks.flat().map(row => row.id).sort(), items.map(row => row.id).sort());
  assert.equal(cli("ledger").length, 14);
});

test("长驻进程处理启动前和启动后待办，强制退出后账本可恢复", async t => {
  const { options, cli, concurrent } = fixture(t);
  const first = cli("add", "之前", "--due", past).id;
  const child = spawn(process.execPath, ["standalone.ts", "serve", "--interval-ms", "75"], options);
  t.after(() => { if (!child.killed) child.kill("SIGKILL"); });
  const next = () => once(child.stdout, "data", { signal: AbortSignal.timeout(8000) });
  const [initial] = await next();
  assert.equal(JSON.parse(initial.toString())[0].id, first);
  const updated = next();
  const second = await concurrent("add", "之后", "--due", past);
  const [line] = await updated;
  assert.equal(JSON.parse(line.toString())[0].id, second.id);
  const stopped = once(child, "exit");
  child.kill("SIGKILL");
  await stopped;
  assert.deepEqual(cli("tick"), []);
  assert.equal(cli("ledger").length, 4);
});

test("无效命令、损坏文件、链接和过宽写权限均拒绝，绝不重建覆盖", t => {
  const { home, tmp, cli, run } = fixture(t);
  for (const args of [["add", "坏日期", "--due", "2025-02-30T00:00:00Z"], ["exec", "echo"], ["add", ""]]) {
    run(["standalone.ts", ...args], false);
  }
  assert.equal(fs.existsSync(home), false);
  cli("add", "甲");
  const file = path.join(home, "local", "000000000001", "events.json");
  fs.chmodSync(file, 0o666);
  assert.throws(() => readLocalMatters(home));
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, "bad");
  assert.throws(() => readLocalMatters(home));
  run(["standalone.ts", "add", "乙"], false);
  assert.equal(fs.readFileSync(file, "utf8"), "bad");
  const alias = path.join(tmp, "link");
  fs.symlinkSync(home, alias);
  run(["standalone.ts", "--home", alias, "daily", "on"], false);
  assert.equal(fs.existsSync(path.join(home, "daily")), false);
});

function oldData(t: TestContext) {
  const setup = fixture(t);
  const { scope, from } = setup;
  fs.mkdirSync(from);
  fs.writeFileSync(scope, JSON.stringify(identity));
  const record = { agentId: "agent", turnId: "turn", updatedAt: past };
  const key = "agent::turn";
  const state = {
    version: 1, updatedAt: past, sessions: {},
    resumes: { [key]: { ...record, resumeKey: key, messageId: "keep", status: "sent", createdAt: past } },
    decisions: { [key]: { ...record, key, decision: "sent" } },
  };
  const raw = {
    "enabled.json": '{ "version": 1, "enabled": true, "resume": false }\n',
    "state.json": JSON.stringify(state, null, 2) + "\n",
    "办理记录.md": "# 原始记录\n",
  };
  for (const [name, value] of Object.entries(raw)) fs.writeFileSync(path.join(from, name), value);
  return { ...setup, raw, state };
}

test("离线导入逐字节保留源、备份、原账本和配置，保留本地事项，开关不提升授权", t => {
  const { cli, from, home, raw, run, state, migrate } = oldData(t);
  const { id } = cli("add", "保留");
  const { backup } = JSON.parse(migrate(true));
  for (const dir of [from, path.join(home, backup), path.join(home, "daily")]) {
    for (const [name, value] of Object.entries(raw)) assert.equal(fs.readFileSync(path.join(dir, name), "utf8"), value);
  }
  assert.deepEqual(cli("daily", "ledger"), state);
  assert.equal(run(["standalone.ts", "daily", "report"]), raw["办理记录.md"]);
  assert.equal(cli("list")[0].id, id);
  assert.equal(cli("daily", "status").mode, "observe");
  for (const mode of ["on", "observe", "off"]) assert.equal(cli("daily", mode).mode, mode);
  migrate(false);
  assert.equal(cli("daily", "status").mode, "off");
  assert.equal(fs.readFileSync(path.join(from, "enabled.json"), "utf8"), raw["enabled.json"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "scope.json"), "utf8")), identity);
  fs.writeFileSync(path.join(home, "scope.revoked"), "1");
  run(["standalone.ts", "daily", "on"], false);
  assert.equal(cli("daily", "status").mode, "off");
});

test("撤权、既有目标、源软链、坏账本、身份越界均禁止迁移", t => {
  for (const kind of ["revoked", "existing", "symlink", "bad", "scope", "target-link"]) {
    const { home, scope, from, migrate, tmp } = oldData(t);
    fs.mkdirSync(home);
    const ledger = path.join(from, "state.json");
    if (kind === "revoked") fs.writeFileSync(path.join(home, "scope.revoked"), "1");
    if (kind === "existing") fs.mkdirSync(path.join(home, "daily"));
    if (kind === "target-link") fs.symlinkSync(from, path.join(home, "daily"));
    if (kind === "bad") fs.writeFileSync(ledger, '{"version":1,"sessions":{},"resumes":{"x":{}}}');
    if (kind === "scope") fs.writeFileSync(scope, JSON.stringify({ ...identity, authGeneration: 9 }));
    if (kind === "symlink") {
      const target = path.join(tmp, "other");
      fs.renameSync(ledger, target);
      fs.symlinkSync(target, ledger);
    }
    const before = fs.readdirSync(home);
    migrate(false);
    assert.deepEqual(fs.readdirSync(home), before);
    assert.equal(fs.existsSync(path.join(home, "scope.json")), false);
  }
});

test("仅开关的旧目录可迁移，损坏开关不能开启，关闭后旧源不变", t => {
  const { from, scope, home, cli, run, migrate } = fixture(t);
  fs.mkdirSync(from);
  fs.writeFileSync(scope, JSON.stringify(identity));
  const cfg = JSON.stringify({ version: 1, enabled: true, resume: true });
  fs.writeFileSync(path.join(from, "enabled.json"), cfg);
  migrate(true);
  assert.equal(cli("daily", "status").mode, "on");
  assert.equal(cli("daily", "ledger"), null);
  fs.writeFileSync(path.join(home, "daily", "enabled.json"), "bad");
  run(["standalone.ts", "daily", "on"], false);
  assert.equal(cli("daily", "off").mode, "off");
  assert.equal(fs.readFileSync(path.join(from, "enabled.json"), "utf8"), cfg);
});
