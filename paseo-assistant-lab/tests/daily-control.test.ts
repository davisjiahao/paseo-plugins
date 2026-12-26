import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../server/daily-control.mjs", import.meta.url));

function fixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "daily-control-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "host");
  const dir = path.join(home, "plugin-data/paseo-assistant-lab/daily");
  const config = path.join(dir, "enabled.json");
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], {
    env: { HOME: root, PASEO_HOME: home }, encoding: "utf8",
  });
  return { root, home, dir, config, run };
}

test("日常开关独立，查询无写入，授权可收窄或撤销", (t) => {
  const { home, config, dir, run } = fixture(t);
  assert.match(run("status").stdout, /未开启/);
  assert.equal(fs.existsSync(home), false);
  for (const mode of ["on", "observe", "off"]) {
    assert.equal(run(mode).status, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(config, "utf8")), {
      version: 1, enabled: mode !== "off", resume: mode === "on",
    });
    assert.equal(fs.statSync(config).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.deepEqual(fs.readdirSync(dir), ["enabled.json"]);
  }
  const report = path.join(dir, "办理记录.md");
  fs.writeFileSync(report, "核对记录");
  assert.match(run("report").stdout, /核对记录/);
  assert.match(run("status").stdout, /未开启/);
});

test("参数错误、配置损坏和链接路径不会误开启或越界", (t) => {
  const { root, home, dir, config, run } = fixture(t);
  assert.notEqual(run("on", "force").status, 0);
  assert.equal(fs.existsSync(home), false);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(config, '{"enabled":"true"}');
  assert.notEqual(run("status").status, 0);
  assert.equal(run("off").status, 0);
  fs.unlinkSync(config);
  const target = path.join(root, "untouched");
  fs.writeFileSync(target, "0");
  fs.symlinkSync(target, config);
  assert.notEqual(run("on").status, 0);
  assert.equal(fs.readFileSync(target, "utf8"), "0");
  fs.unlinkSync(config);
  fs.rmdirSync(dir);
  fs.symlinkSync(root, dir);
  assert.notEqual(run("on").status, 0);
  assert.equal(fs.existsSync(path.join(root, "enabled.json")), false);
});
