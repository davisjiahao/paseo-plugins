import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import {
  BotDefaultTrackSchema,
  BotEntrySchema,
  type BotDefaultTrack,
  type BotEntry,
  type BotsTeamsSnapshot,
} from "../shared/bots-teams";

const BOT_ACCENT_PALETTE = [
  "#4F8EF7",
  "#2F9E66",
  "#D97706",
  "#7C3AED",
  "#0EA5E9",
  "#E11D48",
] as const;

interface LocalBotsStoreFile {
  readonly version: 1;
  readonly bots: BotEntry[];
  /** 对外部插件聚合过来的 Bot 允许在本地覆盖部分展示元数据，绝不回写外部插件文件。 */
  readonly botOverrides: Record<
    string,
    Partial<
      Pick<
        BotEntry,
        "name" | "subtitle" | "instructions" | "accentColor" | "badgeText" | "provider" | "model" | "pinned" | "defaultTrack"
      >
    >
  >;
}

const EMPTY_LOCAL_FILE: LocalBotsStoreFile = {
  version: 1,
  bots: [],
  botOverrides: {},
};

/** 兼容 @oliexe/paseo-bots v3 BotSchema 的既有条目校验（passthrough 保留未知扩展字段以兼容未来可选新增字段）。 */
const ExistingPaseoBotV3Schema = z.object({
  id: z.string().refine((v) => v.trim().length > 0, "不能为空"),
  name: z.string().refine((v) => v.trim().length > 0, "不能为空"),
  title: z.string().optional(),
  description: z.string().optional(),
  avatar: z.object({
    seed: z.string(),
    style: z.string().optional(),
    palette: z.number().int().nullable().optional(),
    shape: z.enum(["circle", "rounded", "square"]).optional(),
    imageUrl: z.string().nullable().optional(),
  }).passthrough(),
  hostId: z.string().nullable().optional(),
  provider: z.string(),
  model: z.string().nullable().optional(),
  modeId: z.string().nullable().optional(),
  thinkingOptionId: z.string().nullable().optional(),
  soul: z.string().optional(),
  memory: z.boolean().optional(),
  mcpServerIds: z.array(z.string()).optional(),
  alwaysAllow: z.array(z.string()).optional(),
  skillIds: z.array(z.string()).optional(),
  apps: z.array(z.string()).optional(),
  appRules: z.record(
    z.string(),
    z.object({
      tools: z.union([z.enum(["all", "read"]), z.array(z.string())]).optional(),
      account: z.string().nullable().optional(),
    }).passthrough(),
  ).optional(),
  voice: z.object({
    name: z.string().nullable().optional(),
    readReplies: z.boolean().optional(),
  }).passthrough().optional(),
  contactBots: z.enum(["ask", "allow", "off"]).optional(),
  routines: z.array(z.object({}).passthrough()).optional(),
  playbooks: z.array(z.object({}).passthrough()).optional(),
  cwd: z.string().nullable().optional(),
  chatWorkspace: z.enum(["background", "visible"]).optional(),
  notify: z.enum(["chats", "all", "off"]).optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).passthrough();

export interface BotsTeamsStoreOptions {
  /** 可覆盖 Paseo 根目录，便于单测完全隔离 ~/.paseo。 */
  readonly paseoHome?: string;
}

function resolvePaseoHome(options?: BotsTeamsStoreOptions): string {
  return options?.paseoHome || process.env.PASEO_HOME || join(homedir(), ".paseo");
}

function resolveLocalStorePath(paseoHome: string): string {
  return join(paseoHome, "plugin-data", "paseo-multi-repo", "bots-teams.json");
}

function resolvePaseoBotsSettingsPath(paseoHome: string): string {
  return join(paseoHome, "plugin-settings", "paseo-bots", "bots.json");
}

/** 明确系统调度台唯一标识（普通同名 Bot 严格按 source + id 隔离）。 */
export const SYSTEM_DISPATCH_BOT_ID = "bot-system-dispatcher";
const SYSTEM_DISPATCH_BOT_NAME = "总控调度台";
const SAFE_LOCAL_BOT_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;
const BASE36_CHARS = "0123456789abcdefghijklmnopqrstuvwxyz";

/** 按规范化存储路径维护进程内异步互斥队列，保证读-改-写-落盘严格串行。 */
const storeFileLocks = new Map<string, Promise<void>>();

async function withStoreFileLock<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  const lockKey = resolve(filePath);
  const previous = storeFileLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((res) => {
    release = res;
  });
  // 先登记当前占位 Promise，确保后续并发调用严格排在上一任务之后，且上一任务异常不阻塞队列
  const tail = previous.then(() => current);
  storeFileLocks.set(lockKey, tail);

  await previous;
  try {
    return await task();
  } finally {
    release();
    if (storeFileLocks.get(lockKey) === tail) {
      storeFileLocks.delete(lockKey);
    }
  }
}

function resolveManagedBotDir(managedRoot: string, botId: string, label: string): string {
  if (!botId || botId === "." || botId === ".." || !SAFE_LOCAL_BOT_ID_PATTERN.test(botId)) {
    throw new Error(`非法${label} Bot ID: ${String(botId)}`);
  }
  const normalizedRoot = resolve(managedRoot);
  const candidate = resolve(normalizedRoot, botId);
  const rel = relative(normalizedRoot, candidate);
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`${label} Bot 工作目录越界: ${botId}`);
  }
  return candidate;
}

export function resolveLocalBotWorkspaceDir(paseoHome: string, botId: string): string {
  return resolveManagedBotDir(
    resolve(paseoHome, "plugin-data", "paseo-multi-repo", "bots"),
    botId,
    "本地",
  );
}

export function resolvePaseoBotHomeDir(paseoHome: string, botId: string): string {
  return resolveManagedBotDir(
    resolve(paseoHome, "plugin-data", "paseo-bots", "shared", "Bots"),
    botId,
    "paseo-bots",
  );
}

function generatePaseoBotId(existingIds: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const bytes = randomBytes(4);
    let suffix = "";
    for (let i = 0; i < 4; i += 1) {
      suffix += BASE36_CHARS[bytes[i]! % BASE36_CHARS.length]!;
    }
    const candidate = `bot-${Date.now().toString(36)}${suffix}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  throw new Error("生成唯一 paseo-bots Bot ID 失败");
}

function pickAccentColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return BOT_ACCENT_PALETTE[hash % BOT_ACCENT_PALETTE.length]!;
}

function deriveBadgeText(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "B";
  const asciiWords = trimmed.split(/[\s_-]+/).filter(Boolean);
  if (/^[A-Za-z0-9]/.test(trimmed)) {
    if (asciiWords.length >= 2) {
      return `${asciiWords[0]![0] ?? ""}${asciiWords[1]![0] ?? ""}`.toUpperCase();
    }
    return trimmed.slice(0, 2).toUpperCase();
  }
  return trimmed.slice(0, 2);
}

/** 从角色长文本中安全提取首句作为简洁副标题，避免侧栏溢出。 */
function extractShortSubtitle(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  const firstSentence = cleaned.split(/[。！？\n]/)[0]?.trim() || cleaned;
  return firstSentence.length > 44 ? `${firstSentence.slice(0, 44)}…` : firstSentence;
}

async function readJsonSafe(filePath: string): Promise<unknown | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/** 原子写盘（随机 UUID 临时文件 + 显式 0600 权限 + rename，失败时尽量清理临时文件），防止并发碰撞或半截 JSON。 */
async function writeJsonAtomic0600(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

async function readLocalStore(paseoHome: string): Promise<{ file: LocalBotsStoreFile; exists: boolean }> {
  const filePath = resolveLocalStorePath(paseoHome);
  const raw = await readJsonSafe(filePath);
  if (!raw || typeof raw !== "object") {
    return {
      file: { version: 1, bots: [], botOverrides: {} },
      exists: false,
    };
  }
  const obj = raw as Record<string, unknown>;
  // 向后兼容历史 bots-teams.json：安全忽略旧版 teams / runs 字段，无损保留 bots 与 botOverrides
  const bots = Array.isArray(obj.bots)
    ? obj.bots.map((item) => BotEntrySchema.safeParse(item)).filter((r) => r.success).map((r) => r.data)
    : [];
  const rawOverrides =
    obj.botOverrides && typeof obj.botOverrides === "object" && !Array.isArray(obj.botOverrides)
      ? (obj.botOverrides as Record<string, unknown>)
      : {};
  const botOverrides: LocalBotsStoreFile["botOverrides"] = {};
  for (const [botId, rawOverride] of Object.entries(rawOverrides)) {
    if (!isPlainRecord(rawOverride)) continue;
    const sanitized = { ...rawOverride } as Record<string, unknown>;
    if ("defaultTrack" in sanitized) {
      const parsedTrack = BotDefaultTrackSchema.safeParse(sanitized.defaultTrack);
      if (parsedTrack.success) {
        sanitized.defaultTrack = parsedTrack.data;
      } else {
        delete sanitized.defaultTrack;
      }
    }
    botOverrides[botId] = sanitized as LocalBotsStoreFile["botOverrides"][string];
  }
  return {
    file: { version: 1, bots, botOverrides },
    exists: true,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 聚合 @oliexe/paseo-bots 与本地回退存储的 Bots 快照（停读已停用的 personal-assistants 目录）。
 * 安全约束：仅读取名称/定位/公开配置字段，绝不读取或透传任何私密 MCP 凭据、邮件密钥或环境变量。
 */
export async function loadBotsAndTeamsSnapshot(options?: BotsTeamsStoreOptions): Promise<BotsTeamsSnapshot> {
  const paseoHome = resolvePaseoHome(options);
  const { file: localFile, exists: localExists } = await readLocalStore(paseoHome);

  // 1. 读取 @oliexe/paseo-bots 设置文件
  const pbRaw = await readJsonSafe(resolvePaseoBotsSettingsPath(paseoHome));
  const pbValues =
    isPlainRecord(pbRaw) && "values" in pbRaw
      ? (isPlainRecord(pbRaw.values) ? pbRaw.values : null)
      : isPlainRecord(pbRaw)
        ? pbRaw
        : null;
  const paseoBotsDetected = Boolean(pbValues && Array.isArray(pbValues.bots));

  const isSystemDispatchIdentity = (bot: BotEntry): boolean =>
    bot.id === SYSTEM_DISPATCH_BOT_ID || (bot.isSystem && bot.name.trim() === SYSTEM_DISPATCH_BOT_NAME);

  const mergedByKey = new Map<string, BotEntry>();
  const addOrMergeBot = (candidate: BotEntry) => {
    // 严格按 source + id 隔离，确保 paseo-bots 中任意 Bot（含同名 Bot）都不会互相覆盖或合并丢 ID
    const existingKey = `bot:${candidate.source}:${candidate.id}`;
    const existing = mergedByKey.get(existingKey);
    if (!existing) {
      mergedByKey.set(existingKey, candidate);
      return;
    }
    const merged: BotEntry = {
      ...existing,
      subtitle: existing.subtitle || candidate.subtitle,
      instructions: existing.instructions || candidate.instructions,
      pinned: existing.pinned || candidate.pinned,
      isSystem: existing.isSystem || candidate.isSystem,
      paseoBotsId: existing.paseoBotsId ?? candidate.paseoBotsId,
      provider: existing.provider ?? candidate.provider,
      model: existing.model ?? candidate.model,
      workspaceDir: existing.workspaceDir ?? candidate.workspaceDir,
      primaryAgentId: existing.primaryAgentId ?? candidate.primaryAgentId,
      defaultTrack: existing.defaultTrack ?? candidate.defaultTrack,
      accentColor: existing.accentColor || candidate.accentColor,
    };
    mergedByKey.set(existingKey, merged);
  };

  if (pbValues && Array.isArray(pbValues.bots)) {
    for (const rawBot of pbValues.bots) {
      if (!rawBot || typeof rawBot !== "object") continue;
      const b = rawBot as Record<string, unknown>;
      const id = typeof b.id === "string" ? b.id.trim() : "";
      const name = typeof b.name === "string" ? b.name.trim() : "";
      if (!id || !name || b.archived === true) continue;
      const isDispatcher = name === SYSTEM_DISPATCH_BOT_NAME || b.pinned === true;
      addOrMergeBot({
        id,
        name,
        subtitle:
          (typeof b.title === "string" && b.title.trim()) ||
          extractShortSubtitle(b.description) ||
          (isDispatcher ? "自动派发任务" : ""),
        instructions: typeof b.soul === "string" ? b.soul.slice(0, 16_000) : "",
        accentColor: isDispatcher ? "#4F8EF7" : pickAccentColor(id),
        badgeText: deriveBadgeText(name),
        pinned: isDispatcher,
        isSystem: name === SYSTEM_DISPATCH_BOT_NAME,
        archived: false,
        source: "paseo-bots",
        paseoBotsId: id,
        provider: typeof b.provider === "string" ? b.provider : undefined,
        model: typeof b.model === "string" ? b.model : undefined,
        workspaceDir:
          typeof b.cwd === "string" && b.cwd.trim()
            ? b.cwd.trim()
            : join(paseoHome, "plugin-data", "paseo-bots", "shared", "Bots", id),
        createdAt: typeof b.createdAt === "string" ? b.createdAt : "",
        updatedAt: typeof b.updatedAt === "string" ? b.updatedAt : "",
      });
    }
  }

  // 2. 叠加本地回退存储中的 Bot
  for (const localBot of localFile.bots) {
    if (localBot.archived) continue;
    addOrMergeBot(localBot);
  }

  // 应用本地对聚合 Bot 的增量展示覆盖
  const bots: BotEntry[] = [];
  for (const bot of mergedByKey.values()) {
    const override = localFile.botOverrides[bot.id];
    bots.push(override ? { ...bot, ...override } : bot);
  }

  // 若当前环境尚无系统置顶「总控调度台」（例如全新隔离 PASEO_HOME），自动落盘其专属本地工作目录并注入默认置顶项
  if (!bots.some((b) => isSystemDispatchIdentity(b))) {
    const defaultDir = resolveLocalBotWorkspaceDir(paseoHome, SYSTEM_DISPATCH_BOT_ID);
    await mkdir(defaultDir, { recursive: true, mode: 0o700 });
    const override = localFile.botOverrides[SYSTEM_DISPATCH_BOT_ID];
    const defaultDispatcher: BotEntry = {
      id: SYSTEM_DISPATCH_BOT_ID,
      name: SYSTEM_DISPATCH_BOT_NAME,
      subtitle: "自动派发任务",
      instructions: "",
      accentColor: "#4F8EF7",
      badgeText: "总控",
      pinned: true,
      isSystem: true,
      archived: false,
      source: "local",
      workspaceDir: defaultDir,
      createdAt: "",
      updatedAt: "",
    };
    bots.unshift(override ? { ...defaultDispatcher, ...override } : defaultDispatcher);
  }

  return {
    bots,
    sourcesDetected: {
      paseoBots: paseoBotsDetected,
      localStore: localExists,
    },
  };
}

/** 初始化 @oliexe/paseo-bots 家目录（memory/log/ 与 0600 权限的 MEMORY.md，避免覆盖已有文件或写入 symlink）。 */
async function ensurePaseoBotHomeInitialized(paseoHome: string, botId: string): Promise<string> {
  const botHome = resolvePaseoBotHomeDir(paseoHome, botId);
  await mkdir(join(botHome, "memory", "log"), { recursive: true, mode: 0o700 });
  const memoryMdPath = join(botHome, "MEMORY.md");
  try {
    await writeFile(memoryMdPath, "", { encoding: "utf8", mode: 0o600, flag: "wx" });
    await chmod(memoryMdPath, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") {
      throw error;
    }
  }
  return botHome;
}

export async function createLocalBot(
  input: {
    readonly name: string;
    readonly subtitle?: string;
    readonly instructions?: string;
    readonly accentColor?: string;
    readonly badgeText?: string;
    readonly provider?: string;
    readonly model?: string;
    readonly pinned?: boolean;
    readonly defaultTrack?: BotDefaultTrack;
  },
  options?: BotsTeamsStoreOptions,
): Promise<{ bot: BotEntry; snapshot: BotsTeamsSnapshot }> {
  const paseoHome = resolvePaseoHome(options);
  const pbSettingsPath = resolvePaseoBotsSettingsPath(paseoHome);

  // 1. 优先直写 @oliexe/paseo-bots 设置文件；仅在文件不存在（ENOENT）时回退到本地 bots-teams.json
  const pbResult = await withStoreFileLock(pbSettingsPath, async () => {
    let rawText: string;
    try {
      rawText = await readFile(pbSettingsPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return null;
      }
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText) as unknown;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`paseo-bots 配置文件 JSON 损坏，已中止写入以免覆写现有 Bot: ${detail}`);
    }

    if (!isPlainRecord(parsed)) {
      throw new Error("paseo-bots 配置文件结构非法：顶层必须为 JSON 对象");
    }

    const hasValuesWrapper = "values" in parsed;
    const container = hasValuesWrapper ? parsed.values : parsed;
    if (!isPlainRecord(container) || !Array.isArray(container.bots)) {
      throw new Error("paseo-bots 配置文件结构非法：缺少有效的 bots 数组");
    }

    const existingIds = new Set<string>();
    for (let i = 0; i < container.bots.length; i += 1) {
      const parsedBot = ExistingPaseoBotV3Schema.safeParse(container.bots[i]);
      if (!parsedBot.success) {
        const issueSummary = parsedBot.error.issues
          .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "(根元素)"}: ${issue.message}`)
          .join("；");
        throw new Error(
          `paseo-bots 配置文件结构非法：bots[${i}] 不符合 v3 BotSchema（${issueSummary}），已中止写入以免覆写现有 Bot`,
        );
      }
      existingIds.add(parsedBot.data.id.trim());
    }

    const now = new Date().toISOString();
    const id = generatePaseoBotId(existingIds);
    // 先初始化家目录（memory/log/ + MEMORY.md）再原子写入 bots.json，防止写盘半成功污染配置
    const botHome = await ensurePaseoBotHomeInitialized(paseoHome, id);

    // 严格同构 @oliexe/paseo-bots v3 BotSchema
    const pbBot = {
      id,
      name: input.name.trim(),
      title: (input.subtitle ?? "").trim(),
      description: "",
      soul: input.instructions ?? "",
      avatar: {
        seed: id,
        style: "sprout" as const,
        palette: null,
        shape: "rounded" as const,
        imageUrl: null,
      },
      hostId: null,
      provider: input.provider?.trim() || "antigravity",
      model: input.model?.trim() || "gemini-4-neon",
      modeId: "full-access",
      thinkingOptionId: "high",
      memory: true,
      mcpServerIds: [] as string[],
      alwaysAllow: [] as string[],
      skillIds: [] as string[],
      apps: [] as string[],
      appRules: {} as Record<string, never>,
      voice: { name: null, readReplies: false },
      contactBots: "allow" as const,
      routines: [] as unknown[],
      playbooks: [] as unknown[],
      cwd: null,
      chatWorkspace: "background" as const,
      notify: "chats" as const,
      pinned: Boolean(input.pinned),
      archived: false,
      createdAt: now,
      updatedAt: now,
    };

    const nextBots = [...container.bots, pbBot];
    const nextDocument = hasValuesWrapper
      ? {
          ...parsed,
          values: {
            ...container,
            bots: nextBots,
          },
        }
      : {
          ...parsed,
          bots: nextBots,
        };

    await writeJsonAtomic0600(pbSettingsPath, nextDocument);
    // 外部 paseo-bots Bot 的 defaultTrack 仅落盘至本地 botOverrides，绝不写入外部 bots.json
    if (input.defaultTrack !== undefined) {
      const localPath = resolveLocalStorePath(paseoHome);
      await withStoreFileLock(localPath, async () => {
        const { file } = await readLocalStore(paseoHome);
        const nextLocal: LocalBotsStoreFile = {
          ...EMPTY_LOCAL_FILE,
          ...file,
          botOverrides: {
            ...file.botOverrides,
            [id]: {
              ...(file.botOverrides[id] ?? {}),
              defaultTrack: input.defaultTrack,
            },
          },
        };
        await writeJsonAtomic0600(localPath, nextLocal);
      });
    }
    const snapshot = await loadBotsAndTeamsSnapshot(options);
    const resolved = snapshot.bots.find((b) => b.id === id);
    if (!resolved) {
      throw new Error(`写入 paseo-bots 后未能回读新建 Bot: ${id}`);
    }
    return {
      bot: {
        ...resolved,
        source: "paseo-bots" as const,
        paseoBotsId: id,
        workspaceDir: botHome,
      },
      snapshot,
    };
  });

  if (pbResult) {
    return pbResult;
  }

  // 2. 回退分支：未安装 paseo-bots（bots.json 不存在）时沿用本地隔离 bots-teams.json
  const filePath = resolveLocalStorePath(paseoHome);
  return await withStoreFileLock(filePath, async () => {
    const { file } = await readLocalStore(paseoHome);
    const now = new Date().toISOString();
    const id = `bot-local-${randomUUID().slice(0, 8)}`;
    // 为每个新建本地 Bot 在 <paseoHome>/plugin-data/paseo-multi-repo/bots/<botId> 落盘真实独立工作目录，隔离宿主与多会话
    const workspaceDir = resolveLocalBotWorkspaceDir(paseoHome, id);
    await mkdir(workspaceDir, { recursive: true, mode: 0o700 });
    const bot: BotEntry = {
      id,
      name: input.name.trim(),
      subtitle: (input.subtitle ?? "").trim() || "自定义协作 Bot",
      instructions: input.instructions ?? "",
      accentColor: input.accentColor ?? pickAccentColor(id),
      badgeText: (input.badgeText ?? "").trim() || deriveBadgeText(input.name),
      pinned: Boolean(input.pinned),
      isSystem: false,
      archived: false,
      source: "local",
      provider: input.provider?.trim() || undefined,
      model: input.model?.trim() || undefined,
      workspaceDir,
      ...(input.defaultTrack !== undefined ? { defaultTrack: input.defaultTrack } : {}),
      createdAt: now,
      updatedAt: now,
    };
    const next: LocalBotsStoreFile = {
      ...EMPTY_LOCAL_FILE,
      ...file,
      bots: [...file.bots, bot],
    };
    await writeJsonAtomic0600(filePath, next);
    const snapshot = await loadBotsAndTeamsSnapshot(options);
    return { bot, snapshot };
  });
}

export async function updateBotEntry(
  input: {
    readonly id: string;
    readonly name?: string;
    readonly subtitle?: string;
    readonly instructions?: string;
    readonly accentColor?: string;
    readonly badgeText?: string;
    readonly provider?: string;
    readonly model?: string;
    readonly pinned?: boolean;
    readonly defaultTrack?: BotDefaultTrack;
  },
  options?: BotsTeamsStoreOptions,
): Promise<{ bot: BotEntry; snapshot: BotsTeamsSnapshot }> {
  const paseoHome = resolvePaseoHome(options);
  const filePath = resolveLocalStorePath(paseoHome);
  return await withStoreFileLock(filePath, async () => {
    const { file } = await readLocalStore(paseoHome);
    const now = new Date().toISOString();

    const localIdx = file.bots.findIndex((b) => b.id === input.id);
    let nextFile: LocalBotsStoreFile;
    if (localIdx !== -1) {
      const current = file.bots[localIdx]!;
      const updated: BotEntry = {
        ...current,
        ...(input.name !== undefined ? { name: input.name.trim(), badgeText: input.badgeText?.trim() || deriveBadgeText(input.name) } : {}),
        ...(input.subtitle !== undefined ? { subtitle: input.subtitle.trim() } : {}),
        ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
        ...(input.accentColor !== undefined ? { accentColor: input.accentColor } : {}),
        ...(input.badgeText !== undefined ? { badgeText: input.badgeText.trim() || current.badgeText } : {}),
        ...(input.provider !== undefined ? { provider: input.provider.trim() || undefined } : {}),
        ...(input.model !== undefined ? { model: input.model.trim() || undefined } : {}),
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        ...(input.defaultTrack !== undefined ? { defaultTrack: input.defaultTrack } : {}),
        updatedAt: now,
      };
      const nextBots = [...file.bots];
      nextBots[localIdx] = updated;
      nextFile = { ...file, bots: nextBots };
    } else {
      // 外部聚合 Bot 的编辑写入本地 override 表，确保不污染外部插件存储
      const prevOverride = file.botOverrides[input.id] ?? {};
      const nextOverride = {
        ...prevOverride,
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.subtitle !== undefined ? { subtitle: input.subtitle.trim() } : {}),
        ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
        ...(input.accentColor !== undefined ? { accentColor: input.accentColor } : {}),
        ...(input.badgeText !== undefined ? { badgeText: input.badgeText.trim() } : {}),
        ...(input.provider !== undefined ? { provider: input.provider.trim() || undefined } : {}),
        ...(input.model !== undefined ? { model: input.model.trim() || undefined } : {}),
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        ...(input.defaultTrack !== undefined ? { defaultTrack: input.defaultTrack } : {}),
      };
      nextFile = {
        ...file,
        botOverrides: {
          ...file.botOverrides,
          [input.id]: nextOverride,
        },
      };
    }

    await writeJsonAtomic0600(filePath, nextFile);
    const snapshot = await loadBotsAndTeamsSnapshot(options);
    const resolved = snapshot.bots.find((b) => b.id === input.id);
    if (!resolved) {
      throw new Error(`未找到目标 Bot: ${input.id}`);
    }
    return { bot: resolved, snapshot };
  });
}

/**
 * 读取 bots-teams.json 中对外部聚合 Bot 的本地 provider/model 覆盖（零副作用：不读 bots.json、不建目录）。
 * 与 loadBotsAndTeamsSnapshot 查表键完全一致：优先使用 entryId（bot.id），缺省回退 botId（paseoBotsId）。
 */
export async function readBotModelOverride(
  botId: string,
  entryId?: string,
  options?: BotsTeamsStoreOptions,
): Promise<{ provider?: string; model?: string } | undefined> {
  const paseoHome = resolvePaseoHome(options);
  const { file } = await readLocalStore(paseoHome);
  const lookupKey = entryId?.trim() || botId;
  if (!Object.hasOwn(file.botOverrides, lookupKey)) return undefined;
  const override = file.botOverrides[lookupKey];
  if (!override) return undefined;
  const provider =
    typeof override.provider === "string" && override.provider.trim().length > 0
      ? override.provider.trim()
      : undefined;
  const model =
    typeof override.model === "string" && override.model.trim().length > 0
      ? override.model.trim()
      : undefined;
  if (!provider && !model) return undefined;
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
  };
}
