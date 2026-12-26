// 本机控制独立于实验开关。没有用于开启或授权日常办理的远程 RPC。
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function control(mode) {
  if (process.argv.length > 3 || !["on", "observe", "off", "status", "report"].includes(mode)) {
    throw new Error("用法：node server/daily-control.mjs [status|report|observe|on|off]");
  }
  const home = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  if (!path.isAbsolute(home)) throw new Error("PASEO_HOME 须为绝对路径");
  const writing = ["on", "observe", "off"].includes(mode);
  let dir = path.normalize(home);
  for (const part of ["", "plugin-data", "paseo-assistant-lab", "daily"]) {
    dir = path.join(dir, part);
    if (!fs.lstatSync(dir, { throwIfNoEntry: false }) && writing) {
      fs.mkdirSync(dir, { mode: 0o700 });
    }
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return console.log("日常办理未开启，尚无记录");
    if (!stat.isDirectory() || stat.uid !== process.getuid()) throw new Error("请检查本机插件目录及归属");
  }
  const file = path.join(dir, mode === "report" ? "办理记录.md" : "enabled.json");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.uid !== process.getuid())) throw new Error("文件或归属异常");
  if (writing) {
    const next = { version: 1, enabled: mode !== "off", resume: mode === "on" };
    const tmp = path.join(dir, randomUUID() + ".tmp");
    fs.writeFileSync(tmp, JSON.stringify(next) + "\n", { mode: 0o600, flag: "wx", flush: true });
    fs.renameSync(tmp, file);
  } else if (!stat) {
    return console.log(mode === "report" ? "尚无办理记录" : "日常办理未开启");
  }
  const raw = fs.readFileSync(file, "utf8");
  if (mode === "report") {
    // 关停后历史报告不再重写。交互查看时先核对实时配置，重定向时保留报告原文。
    if (process.stdout.isTTY) control("status");
    return process.stdout.write(raw);
  }
  const cfg = JSON.parse(raw);
  if (cfg.version !== 1 || typeof cfg.enabled !== "boolean" || typeof cfg.resume !== "boolean") {
    throw new Error("日常配置无效，请先关闭并核查");
  }
  console.log(!cfg.enabled ? "日常办理未开启" : cfg.resume
    ? "已配置日常跟进、冲突建议、验收与单次授权续办"
    : "已配置日常跟进、冲突建议和验收，续办已关闭");
}

try {
  control(process.argv[2] ?? "status");
} catch (error) {
  console.error("未能完成日常办理控制", error.message);
  process.exitCode = 1;
}
