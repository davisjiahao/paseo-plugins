import fs from "node:fs";
import path from "node:path";
import { dataPath, directory, readOwned } from "./local.ts";
import { DAILY_CONFIG_FILENAME, DAILY_REPORT_FILENAME, DAILY_STATE_FILENAME, DailyStore, readDailyConfig } from "./daily-store.ts";

const files = [DAILY_CONFIG_FILENAME, DAILY_STATE_FILENAME, DAILY_REPORT_FILENAME];
const privateWrite = { flag: "wx", flush: true, mode: 0o600 };
const decoder = new TextDecoder("utf-8", { fatal: true });

function validateScope(raw: Buffer) {
  if (raw.length > 4096) throw Error("身份文件超出大小限制");
  const scope = JSON.parse(raw.toString("utf8"));
  decoder.decode(raw);
  const limits = { hostId: 128, userScope: 128, assistantId: 160, engineId: 64 };
  if (scope?.version !== 1 || Object.keys(scope).length !== 5 ||
      Object.entries(limits).some(([key, max]) => typeof scope[key] !== "string" ||
        !scope[key] || scope[key].trim() !== scope[key] || scope[key].length > max || /[\x00-\x1f\x7f]/.test(scope[key]))) {
    throw Error("须提供 version 1 和完整的四项身份，不得包含授权或其他字段");
  }
}

function validateDaily(dailyDir: string) {
  const store = new DailyStore({ dailyDir });
  if (!readDailyConfig({ dailyDir }).valid || store.isCorrupted()) throw Error("旧日常配置或状态无效");
  const state = store.getSnapshot();
  if (typeof state.updatedAt !== "string" || !Number.isFinite(Date.parse(state.updatedAt))) throw Error("旧状态时间无效");
  for (const [id, row] of Object.entries(state.sessions)) {
    if (!id || row?.agentId !== id || !Array.isArray(row.review) || !Array.isArray(row.missingEvidence) ||
        !Array.isArray(row.conflicts) || !Array.isArray(row.recentFileTurns)) throw Error("旧会话条目无效");
  }
  for (const [key, row] of Object.entries(state.resumes)) {
    if (!row?.agentId || !row.turnId || key !== row.resumeKey || key !== row.agentId + "::" + row.turnId ||
        !row.messageId || !["reserved", "sent", "unknown", "failed"].includes(row.status)) throw Error("旧续办账本无效");
  }
  for (const [key, row] of Object.entries(state.decisions ?? {})) {
    if (!row?.agentId || !row.turnId || key !== row.key || key !== row.agentId + "::" + row.turnId ||
        typeof row.decision !== "string" || !row.decision) throw Error("旧决策账本无效");
  }
}

function migrate(args: string[]) {
  if (args.length !== 6 || args[0] !== "--home" || args[2] !== "--from" || args[4] !== "--scope") {
    throw Error("用法：node migrate.ts --home 新数据目录 --from 旧日常目录 --scope 身份JSON文件");
  }
  const home = dataPath(args[1]!);
  const from = dataPath(args[3]!);
  const scope = dataPath(args[5]!);
  if (home === from || home.startsWith(from + path.sep) || from.startsWith(home + path.sep) ||
      home.split(path.sep).includes("paseo-assistant-lab")) throw Error("新数据目录和旧目录必须独立");
  directory(home);
  const guard = () => {
    for (const name of ["scope.json", "scope.revoked"]) {
      if (fs.lstatSync(path.join(home, name), { throwIfNoEntry: false })) throw Error("绑定已存在或已撤销，拒绝迁移");
    }
  };
  guard();
  const dest = path.join(home, "daily");
  if (fs.lstatSync(dest, { throwIfNoEntry: false })) throw Error("目标日常目录已存在，拒绝覆盖");
  if (!directory(from)) throw Error("旧日常目录不存在");
  const identity = readOwned(scope);
  if (!identity) throw Error("缺少身份文件");
  validateScope(identity);
  const source = new Map<string, Buffer>();
  for (const name of files) {
    const bytes = readOwned(path.join(from, name));
    if (bytes) {
      decoder.decode(bytes);
      source.set(name, bytes);
    }
  }
  if (!source.has(DAILY_CONFIG_FILENAME) && !source.has(DAILY_STATE_FILENAME)) throw Error("未发现日常数据");
  if (source.has(DAILY_REPORT_FILENAME) && !source.has(DAILY_STATE_FILENAME)) throw Error("有办理报告但缺少决策账本");
  validateDaily(from);

  // 先备份并逐字节复核。最后独占发布身份，途中退出的未绑定数据不能启动日常办理。
  directory(home, true);
  const backup = fs.mkdtempSync(path.join(home, "backup-"));
  for (const [name, bytes] of source) {
    fs.writeFileSync(path.join(backup, name), bytes, privateWrite);
    if (!readOwned(path.join(backup, name))?.equals(bytes)) throw Error("备份校验失败");
  }
  for (const name of files) {
    const current = readOwned(path.join(from, name));
    const saved = source.get(name);
    if (current ? !saved || !current.equals(saved) : saved) throw Error("源目录发生变化，请先停机");
  }
  if (!readOwned(scope)?.equals(identity)) throw Error("身份文件已更换");
  guard();
  fs.mkdirSync(dest, { mode: 0o700 });
  for (const [name, bytes] of source) {
    fs.writeFileSync(path.join(dest, name), bytes, privateWrite);
    if (!readOwned(path.join(dest, name))?.equals(bytes)) throw Error("迁移文件校验失败");
  }
  validateDaily(dest);
  guard();
  const temp = path.join(backup, ".scope.tmp");
  fs.writeFileSync(temp, identity, privateWrite);
  fs.linkSync(temp, path.join(home, "scope.json"));
  fs.unlinkSync(temp);
  console.log(JSON.stringify({ imported: [...source.keys()], backup: path.basename(backup) }));
}

try { migrate(process.argv.slice(2)); } catch (error) {
  console.error(error instanceof Error && !("code" in error) && !(error instanceof SyntaxError)
    ? error.message : "迁移失败，请检查离线源、目标、权限或文件格式。保留原目录，切勿覆盖已有文件。");
  process.exitCode = 1;
}
