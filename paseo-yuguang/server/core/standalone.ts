import fs from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { dataPath, directory, localCommand, readOwned } from "./local.ts";
import { DAILY_CONFIG_FILENAME, DAILY_REPORT_FILENAME, DAILY_STATE_FILENAME, DailyStore, readDailyConfig } from "./daily-store.ts";

const help = `node standalone.ts [--home 目录] 命令
  add 标题 [--due 带时区的日期时间]    创建待办
  note ID 备注 | update ID 新标题 | due ID 日期时间或none | done ID
  list | report | ledger             本地事项、含备注报告、原始账本
  tick | serve [--interval-ms 毫秒]   单次或持续检查，仅向本地标准输出打印
  daily status|on|observe|off|ledger|report   日常开关或历史记录`;

function daily(home: string, mode = "status") {
  const dailyDir = path.join(home, "daily");
  const config = path.join(dailyDir, DAILY_CONFIG_FILENAME);
  directory(home);
  if (mode === "report") {
    const report = readOwned(path.join(dailyDir, DAILY_REPORT_FILENAME));
    return report ? report.toString("utf8").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "") : "尚无办理记录\n";
  }
  if (mode === "ledger") {
    if (!readOwned(path.join(dailyDir, DAILY_STATE_FILENAME))) return null;
    const store = new DailyStore({ dailyDir });
    if (store.isCorrupted()) throw Error("日常账本无效");
    return store.getSnapshot();
  }
  if (!["status", "on", "observe", "off"].includes(mode)) throw Error("未知日常操作");
  const revoked = readOwned(path.join(home, "scope.revoked")) !== undefined;
  readOwned(config);
  if (mode !== "status") {
    if (mode !== "off" && revoked) throw Error("本机绑定已撤销");
    if (mode !== "off" && !readDailyConfig({ dailyDir }).valid) throw Error("日常配置损坏，请先检查");
    directory(dailyDir, true);
    const tmp = path.join(dailyDir, ".tmp-" + randomUUID());
    const next = { version: 1, enabled: mode !== "off", resume: mode === "on" };
    fs.writeFileSync(tmp, JSON.stringify(next) + "\n", { mode: 0o600, flag: "wx", flush: true });
    fs.renameSync(tmp, config);
  }
  const cfg = readDailyConfig({ dailyDir });
  if (!cfg.valid) throw Error("日常配置损坏，检查后可用 daily off 关闭");
  return { mode: !cfg.enabled ? "off" : cfg.resume ? "on" : "observe", revoked, ...cfg };
}

function fail(error: unknown) {
  console.error(error instanceof Error && !("code" in error) && !(error instanceof SyntaxError)
    ? error.message : "本地数据读写或格式异常，请检查路径、权限和账本");
  process.exitCode = 1;
}

function main(args: string[]) {
  const home = dataPath(args[0] === "--home" ? args.splice(0, 2)[1] ?? "" : path.join(os.homedir(), ".yuguang"));
  if (home.split(path.sep).includes("paseo-assistant-lab")) throw Error("拒绝使用旧插件目录");
  const [cmd, option, raw] = args;
  if (!cmd || cmd === "help" || cmd === "--help") return console.log(help);
  if (cmd === "serve") {
    const ms = args.length === 1 ? 30_000 : Number(raw);
    if ((args.length !== 1 && (args.length !== 3 || option !== "--interval-ms")) ||
        !Number.isSafeInteger(ms) || ms < 50 || ms > 2_147_483_647) throw Error("提醒间隔须为 50–2147483647 毫秒");
    const tick = () => {
      const events = localCommand(home, ["tick"]);
      if (Array.isArray(events) && events.length) console.log(JSON.stringify(events));
    };
    tick();
    const timer = setInterval(() => {
      try { tick(); } catch (error) { clearInterval(timer); fail(error); }
    }, ms);
    return;
  }
  const result = cmd === "daily" && args.length <= 2 ? daily(home, option) : localCommand(home, args);
  process.stdout.write(typeof result === "string" ? result : JSON.stringify(result) + "\n");
}

try { main(process.argv.slice(2)); } catch (error) { fail(error); }
