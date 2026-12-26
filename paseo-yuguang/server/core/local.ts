import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// macOS 的 /tmp 和 /var 是系统别名。只接受系统固定目标，用户目录各级均不能为软链。
export function dataPath(input: string): string {
  if (!input.trim() || input.split(path.sep).includes("..")) throw Error("路径为空或包含上级目录");
  const full = path.resolve(input);
  if (full === path.parse(full).root) throw Error("不能使用文件系统根目录");
  return process.platform === "darwin" ? full.replace(/^\/(tmp|var)(?=\/|$)/, "/private/$1") : full;
}

export function directory(input: string, create = false): boolean {
  const target = dataPath(input);
  let dir = path.parse(target).root;
  for (const part of target.slice(dir.length).split(path.sep)) {
    dir = path.join(dir, part);
    let stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat && create) {
      try {
        fs.mkdirSync(dir, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      stat = fs.lstatSync(dir);
    }
    if (!stat) return false;
    if (!stat.isDirectory() || (dir === target && stat.uid !== process.getuid?.()) ||
        ((stat.mode & 0o022) && !(dir !== target && (stat.mode & 0o1000)))) {
      throw Error("目录类型、权限或归属异常");
    }
  }
  return true;
}

export function readOwned(file: string): Buffer | undefined {
  if (!directory(path.dirname(file))) return undefined;
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o022)) {
    throw Error("文件类型、权限或归属异常");
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const current = fs.fstatSync(fd);
    if (info.ino !== current.ino || info.dev !== current.dev) throw Error("读取时文件已更换");
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

type Matter = { id: string; title: string; status: "open" | "done"; dueAt: string | null; updatedAt: string };
type Event = {
  id: string;
  at: string;
  op: "add" | "update" | "note" | "due" | "done" | "remind";
  text?: string;
  dueAt?: string | null;
};

function timestamp(value: string): string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/.test(value)
      || !Number.isFinite(Date.parse(value)) || new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10)) {
    throw Error("时间必须为带时区的 ISO 8601 日期时间");
  }
  return new Date(value).toISOString();
}

function content(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 1000 || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
    throw Error("标题或备注须为 1–1000 字的单行文字");
  }
  return value;
}

function replay(events: Event[]) {
  const matters = new Map<string, Matter>();
  const reminded = new Set<string>();
  for (const event of events) {
    const { id, at, op, text, dueAt } = event;
    if (typeof id !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ||
        timestamp(at) !== at || (dueAt != null && timestamp(dueAt) !== dueAt)) throw Error("事项账本格式无效");
    const item = matters.get(id);
    if (op === "add" && !item && dueAt !== undefined) {
      matters.set(id, { id, title: content(text), status: "open", dueAt, updatedAt: at });
      continue;
    }
    if (!item || item.status !== "open") throw Error("事项不存在或已完成");
    if (op === "update") item.title = content(text);
    else if (op === "note") content(text);
    else if (op === "done") item.status = "done";
    else if (op === "due" && dueAt !== undefined) {
      if (dueAt !== item.dueAt) reminded.delete(id);
      item.dueAt = dueAt;
    } else if (op === "remind" && dueAt && dueAt === item.dueAt && at >= dueAt && !reminded.has(id)) {
      reminded.add(id);
    } else throw Error("事项操作或账本无效");
    item.updatedAt = at;
  }
  return { matters: [...matters.values()], reminded };
}

function load(home: string) {
  const root = dataPath(home);
  const dir = path.join(root, "local");
  const names = directory(root) && directory(dir) ? fs.readdirSync(dir).filter(name => !name.startsWith(".tmp-")).sort() : [];
  const events: Event[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const [index, name] of names.entries()) {
    if (name !== String(index + 1).padStart(12, "0")) throw Error("事项账本序号异常");
    const raw = readOwned(path.join(dir, name, "events.json"));
    if (!raw) throw Error("事项账本缺失");
    const batch = JSON.parse(decoder.decode(raw));
    if (!Array.isArray(batch) || !batch.length) throw Error("事项账本损坏");
    events.push(...batch);
  }
  return { dir, next: String(names.length + 1).padStart(12, "0"), events, ...replay(events) };
}

export function readLocalMatters(home: string): Matter[] {
  return load(home).matters;
}

export function localCommand(home: string, args: string[]) {
  const [op, id, value] = args;
  for (let attempt = 0; attempt < 32; attempt++) {
    const { dir, next, events, matters, reminded } = load(home);
    const at = new Date().toISOString();
    let batch: Event[];
    if (args.length === 1 && op === "list") return matters;
    if (args.length === 1 && op === "ledger") return events;
    if (args.length === 1 && op === "report") {
      return matters.map(item => ({ ...item, reminded: reminded.has(item.id),
        notes: events.filter(e => e.id === item.id && e.op === "note").map(e => e.text) }));
    }
    if (args.length === 1 && op === "tick") {
      batch = matters.filter(m => m.status === "open" && m.dueAt && m.dueAt <= at && !reminded.has(m.id))
        .map(m => ({ op: "remind" as const, id: m.id, at, dueAt: m.dueAt, text: m.title }));
      if (!batch.length) return [];
    } else if (op === "add" && (args.length === 2 || (args.length === 4 && value === "--due"))) {
      batch = [{ op, id: randomUUID(), text: content(id), at, dueAt: args.length === 4 ? timestamp(args[3]!) : null }];
    } else if (id && args.length === 3 && (op === "note" || op === "update")) {
      batch = [{ op, id, text: content(value), at }];
    } else if (id && args.length === 3 && op === "due") {
      batch = [{ op, id, at, dueAt: value === "none" ? null : timestamp(value!) }];
    } else if (id && args.length === 2 && op === "done") {
      batch = [{ op, id, at }];
    } else throw Error("本地事项参数无效，请查看 help");

    // 不维护第二份快照。先验证整批，再原子发布非空序号目录；并发冲突时重读账本后重新判定。
    replay([...events, ...batch]);
    directory(dir, true);
    const tmp = fs.mkdtempSync(path.join(dir, ".tmp-"));
    const file = path.join(tmp, "events.json");
    fs.writeFileSync(file, JSON.stringify(batch) + "\n", { flag: "wx", flush: true, mode: 0o600 });
    try {
      fs.renameSync(tmp, path.join(dir, next));
      return op === "tick" ? batch : batch[0]!;
    } catch (error) {
      if (!["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      fs.unlinkSync(file);
      fs.rmdirSync(tmp);
    }
  }
  throw Error("事项账本繁忙，请重试");
}
