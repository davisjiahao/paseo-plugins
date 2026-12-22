import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  BotEntrySchema,
  TeamEntrySchema,
  TeamRunRecordSchema,
  type BotEntry,
  type BotsTeamsSnapshot,
  type TeamEdge,
  type TeamEntry,
  type TeamRunRecord,
  type TeamTopologyMode,
} from "../shared/bots-teams";

const BOT_ACCENT_PALETTE = [
  "#4F8EF7",
  "#2F9E66",
  "#D97706",
  "#7C3AED",
  "#0EA5E9",
  "#E11D48",
] as const;

interface LocalBotsTeamsFile {
  readonly version: 1;
  readonly bots: BotEntry[];
  readonly teams: TeamEntry[];
  readonly runs: TeamRunRecord[];
  /** 对外部插件聚合过来的只读 Bot 允许在本地覆盖部分展示元数据，绝不回写外部插件文件。 */
  readonly botOverrides: Record<
    string,
    Partial<Pick<BotEntry, "name" | "subtitle" | "instructions" | "accentColor" | "badgeText" | "provider" | "model" | "pinned">>
  >;
}

const EMPTY_LOCAL_FILE: LocalBotsTeamsFile = {
  version: 1,
  bots: [],
  teams: [],
  runs: [],
  botOverrides: {},
};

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

/** 明确跨插件合并的系统调度台唯一标识（普通同名 Bot 严格按 source + id 隔离）。 */
export const SYSTEM_DISPATCH_BOT_ID = "bot-system-dispatcher";
const SYSTEM_DISPATCH_BOT_NAME = "总控调度台";
const SAFE_LOCAL_BOT_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;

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

export function resolveLocalBotWorkspaceDir(paseoHome: string, botId: string): string {
  if (!botId || botId === "." || botId === ".." || !SAFE_LOCAL_BOT_ID_PATTERN.test(botId)) {
    throw new Error(`非法本地 Bot ID: ${String(botId)}`);
  }
  const managedRoot = resolve(paseoHome, "plugin-data", "paseo-multi-repo", "bots");
  const candidate = resolve(managedRoot, botId);
  const rel = relative(managedRoot, candidate);
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`本地 Bot 工作目录越界: ${botId}`);
  }
  return candidate;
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

/** 原子写盘（随机 UUID 临时文件 + rename，失败时尽量清理临时文件），防止并发碰撞或半截 JSON。 */
async function writeLocalStore(filePath: string, data: LocalBotsTeamsFile): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

async function readLocalStore(paseoHome: string): Promise<{ file: LocalBotsTeamsFile; exists: boolean }> {
  const filePath = resolveLocalStorePath(paseoHome);
  const raw = await readJsonSafe(filePath);
  if (!raw || typeof raw !== "object") {
    return {
      file: { version: 1, bots: [], teams: [], runs: [], botOverrides: {} },
      exists: false,
    };
  }
  const obj = raw as Record<string, unknown>;
  const bots = Array.isArray(obj.bots)
    ? obj.bots.map((item) => BotEntrySchema.safeParse(item)).filter((r) => r.success).map((r) => r.data)
    : [];
  const teams = Array.isArray(obj.teams)
    ? obj.teams.map((item) => TeamEntrySchema.safeParse(item)).filter((r) => r.success).map((r) => r.data)
    : [];
  const runs = Array.isArray(obj.runs)
    ? obj.runs.map((item) => TeamRunRecordSchema.safeParse(item)).filter((r) => r.success).map((r) => r.data)
    : [];
  const botOverrides =
    obj.botOverrides && typeof obj.botOverrides === "object" && !Array.isArray(obj.botOverrides)
      ? (obj.botOverrides as LocalBotsTeamsFile["botOverrides"])
      : {};
  return {
    file: { version: 1, bots, teams, runs, botOverrides },
    exists: true,
  };
}

/** 根据小队拓扑模式和成员列表自动生成默认协作边，供主区图谱立即可视化。 */
export function buildDefaultTeamEdges(
  leadBotId: string | null,
  memberBotIds: readonly string[],
  mode: TeamTopologyMode,
): TeamEdge[] {
  const uniqueMembers = Array.from(new Set(memberBotIds.filter(Boolean)));
  if (uniqueMembers.length < 2) return [];
  const effectiveLead = leadBotId && uniqueMembers.includes(leadBotId) ? leadBotId : uniqueMembers[0]!;
  const others = uniqueMembers.filter((id) => id !== effectiveLead);
  const edges: TeamEdge[] = [];

  if (mode === "pipeline") {
    const chain = [effectiveLead, ...others];
    for (let i = 0; i < chain.length - 1; i += 1) {
      edges.push({
        id: `edge-${chain[i]}-${chain[i + 1]}`,
        fromBotId: chain[i]!,
        toBotId: chain[i + 1]!,
        label: i === 0 ? "任务派发" : "阶段交接",
        kind: i === 0 ? "dispatch" : "handoff",
      });
    }
    return edges;
  }

  if (mode === "review-loop") {
    for (const memberId of others) {
      edges.push({
        id: `edge-${effectiveLead}-${memberId}`,
        fromBotId: effectiveLead,
        toBotId: memberId,
        label: "派发执行",
        kind: "dispatch",
      });
      edges.push({
        id: `edge-${memberId}-${effectiveLead}`,
        fromBotId: memberId,
        toBotId: effectiveLead,
        label: "汇总评审",
        kind: "review",
      });
    }
    return edges;
  }

  // 默认 hub-spoke：队长向各成员派发任务
  for (const memberId of others) {
    edges.push({
      id: `edge-${effectiveLead}-${memberId}`,
      fromBotId: effectiveLead,
      toBotId: memberId,
      label: "任务协同",
      kind: "dispatch",
    });
  }
  return edges;
}

/**
 * 聚合只读外部插件（paseo-bots 与 personal-assistants）与本地存储的 Bots/小队快照。
 * 安全约束：仅读取名称/定位/公开配置字段，绝不读取或透传任何私密 MCP 凭据、邮件密钥或环境变量。
 */
export async function loadBotsAndTeamsSnapshot(options?: BotsTeamsStoreOptions): Promise<BotsTeamsSnapshot> {
  const paseoHome = resolvePaseoHome(options);
  const { file: localFile, exists: localExists } = await readLocalStore(paseoHome);

  // 1. 只读解析 paseo-bots 设置文件
  const pbRaw = await readJsonSafe(join(paseoHome, "plugin-settings", "paseo-bots", "bots.json"));
  const pbValues =
    pbRaw && typeof pbRaw === "object" && "values" in pbRaw
      ? ((pbRaw as { values?: unknown }).values as Record<string, unknown> | undefined)
      : (pbRaw as Record<string, unknown> | null);
  const paseoBotsDetected = Boolean(pbValues && Array.isArray(pbValues.bots));

  const isSystemDispatchIdentity = (bot: BotEntry): boolean =>
    bot.id === SYSTEM_DISPATCH_BOT_ID || (bot.isSystem && bot.name.trim() === SYSTEM_DISPATCH_BOT_NAME);

  const mergedByKey = new Map<string, BotEntry>();
  const addOrMergeBot = (candidate: BotEntry) => {
    // 默认按 source + id 严格隔离，仅明确的系统调度台身份允许跨插件合并跳转锚点
    const existingKey = isSystemDispatchIdentity(candidate)
      ? `system:${SYSTEM_DISPATCH_BOT_ID}`
      : `bot:${candidate.source}:${candidate.id}`;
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
      personalAssistantId: existing.personalAssistantId ?? candidate.personalAssistantId,
      provider: existing.provider ?? candidate.provider,
      model: existing.model ?? candidate.model,
      workspaceDir: existing.workspaceDir ?? candidate.workspaceDir,
      primaryAgentId: existing.primaryAgentId ?? candidate.primaryAgentId,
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
      const isDispatcher = name === "总控调度台" || b.pinned === true;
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
        isSystem: name === "总控调度台",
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

  // 2. 只读解析 personal-assistants 机器人与小队数据（忽略 privateMcp 等敏感字段）
  const paBotsRaw = await readJsonSafe(join(paseoHome, "plugin-data", "personal-assistants", "assistants.json"));
  const personalAssistantsDetected = Array.isArray(paBotsRaw);
  if (Array.isArray(paBotsRaw)) {
    for (const rawBot of paBotsRaw) {
      if (!rawBot || typeof rawBot !== "object") continue;
      const b = rawBot as Record<string, unknown>;
      const id = typeof b.id === "string" ? b.id.trim() : "";
      const name = typeof b.name === "string" ? b.name.trim() : "";
      if (!id || !name || typeof b.archivedAt === "string") continue;
      const isDispatcher = name === "总控调度台" || b.primary === true;
      const color = typeof b.color === "string" && /^#[0-9A-Fa-f]{6}$/.test(b.color) ? b.color : pickAccentColor(id);
      addOrMergeBot({
        id,
        name,
        subtitle: extractShortSubtitle(b.delegationNote) || extractShortSubtitle(b.role) || (isDispatcher ? "自动派发任务" : ""),
        instructions: typeof b.role === "string" ? b.role.slice(0, 16_000) : "",
        accentColor: color,
        badgeText: deriveBadgeText(name),
        pinned: isDispatcher,
        isSystem: name === "总控调度台" || b.primary === true,
        archived: false,
        source: "personal-assistants",
        personalAssistantId: id,
        workspaceDir: join(paseoHome, "plugin-data", "personal-assistants", "bots", id, "workspace"),
        primaryAgentId: typeof b.agentId === "string" ? b.agentId : undefined,
        createdAt: "",
        updatedAt: "",
      });
    }
  }

  // 3. 叠加本地新建的 Bot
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

  // 4. 聚合小队（paseo-bots groups + personal-assistants teams.json + 本地 teams）
  const teamsById = new Map<string, TeamEntry>();
  const runs: TeamRunRecord[] = [...localFile.runs];

  if (pbValues && Array.isArray(pbValues.groups)) {
    for (const rawGroup of pbValues.groups) {
      if (!rawGroup || typeof rawGroup !== "object") continue;
      const g = rawGroup as Record<string, unknown>;
      const id = typeof g.id === "string" ? g.id.trim() : "";
      const name = typeof g.name === "string" ? g.name.trim() : "";
      if (!id || !name) continue;
      const memberBotIds = Array.isArray(g.memberIds) ? g.memberIds.filter((x): x is string => typeof x === "string") : [];
      const leadBotId = typeof g.leadId === "string" ? g.leadId : memberBotIds[0] ?? null;
      teamsById.set(id, {
        id,
        name,
        description: extractShortSubtitle(g.instructions),
        instructions: typeof g.instructions === "string" ? g.instructions.slice(0, 16_000) : "",
        leadBotId,
        memberBotIds,
        topologyMode: "hub-spoke",
        edges: buildDefaultTeamEdges(leadBotId, memberBotIds, "hub-spoke"),
        source: "paseo-bots",
        archived: false,
        createdAt: typeof g.createdAt === "string" ? g.createdAt : "",
        updatedAt: typeof g.updatedAt === "string" ? g.updatedAt : "",
      });
    }
  }

  const paTeamsRaw = await readJsonSafe(join(paseoHome, "plugin-data", "personal-assistants", "teams.json"));
  if (paTeamsRaw && typeof paTeamsRaw === "object") {
    const tObj = paTeamsRaw as Record<string, unknown>;
    if (Array.isArray(tObj.teams)) {
      for (const rawTeam of tObj.teams) {
        if (!rawTeam || typeof rawTeam !== "object") continue;
        const t = rawTeam as Record<string, unknown>;
        const id = typeof t.id === "string" ? t.id.trim() : "";
        const name = typeof t.name === "string" ? t.name.trim() : "";
        if (!id || !name || typeof t.archivedAt === "string") continue;
        const memberBotIds = Array.isArray(t.members) ? t.members.filter((x): x is string => typeof x === "string") : [];
        const leadBotId = memberBotIds[0] ?? null;
        teamsById.set(id, {
          id,
          name,
          description: extractShortSubtitle(t.instructions),
          instructions: typeof t.instructions === "string" ? t.instructions.slice(0, 16_000) : "",
          leadBotId,
          memberBotIds,
          topologyMode: "hub-spoke",
          edges: buildDefaultTeamEdges(leadBotId, memberBotIds, "hub-spoke"),
          source: "personal-assistants",
          workspaceId: typeof t.workspace === "string" ? t.workspace : undefined,
          mainAgentId: typeof t.agentId === "string" ? t.agentId : undefined,
          archived: false,
          createdAt: "",
          updatedAt: "",
        });
      }
    }
    if (Array.isArray(tObj.sessions)) {
      for (const rawSession of tObj.sessions) {
        if (!rawSession || typeof rawSession !== "object") continue;
        const s = rawSession as Record<string, unknown>;
        const teamId = typeof s.team === "string" ? s.team : "";
        const main = typeof s.main === "string" ? s.main : "";
        if (!teamId || !main) continue;
        const tasks = Array.isArray(s.tasks) ? (s.tasks as Array<Record<string, unknown>>) : [];
        const hasFailed = tasks.some((tk) => tk.state === "failed" || tk.state === "uncertain");
        const hasWorking = s.running === true || tasks.some((tk) => tk.state === "working");
        const hasAttention = tasks.some((tk) => tk.state === "decision" || tk.state === "limit");
        runs.push({
          id: `pa-run-${main}`,
          teamId,
          title: (typeof tasks[0]?.task === "string" && tasks[0].task.slice(0, 80)) || `小队运行 ${main.slice(0, 8)}`,
          status: hasWorking ? "running" : hasFailed ? "failed" : hasAttention ? "attention" : "completed",
          startedAt: new Date().toISOString(),
          agentId: main,
          memberIds: Array.from(new Set(tasks.map((tk) => tk.owner).filter((x): x is string => typeof x === "string"))),
          summary: `${tasks.length} 个协作任务`,
        });
      }
    }
  }

  for (const localTeam of localFile.teams) {
    if (localTeam.archived) continue;
    teamsById.set(localTeam.id, localTeam);
  }

  return {
    bots,
    teams: Array.from(teamsById.values()),
    runs,
    sourcesDetected: {
      paseoBots: paseoBotsDetected,
      personalAssistants: personalAssistantsDetected,
      localStore: localExists,
    },
  };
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
  },
  options?: BotsTeamsStoreOptions,
): Promise<{ bot: BotEntry; snapshot: BotsTeamsSnapshot }> {
  const paseoHome = resolvePaseoHome(options);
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
      createdAt: now,
      updatedAt: now,
    };
    const next: LocalBotsTeamsFile = {
      ...EMPTY_LOCAL_FILE,
      ...file,
      bots: [...file.bots, bot],
    };
    await writeLocalStore(filePath, next);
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
  },
  options?: BotsTeamsStoreOptions,
): Promise<{ bot: BotEntry; snapshot: BotsTeamsSnapshot }> {
  const paseoHome = resolvePaseoHome(options);
  const filePath = resolveLocalStorePath(paseoHome);
  return await withStoreFileLock(filePath, async () => {
    const { file } = await readLocalStore(paseoHome);
    const now = new Date().toISOString();

    const localIdx = file.bots.findIndex((b) => b.id === input.id);
    let nextFile: LocalBotsTeamsFile;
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
      };
      nextFile = {
        ...file,
        botOverrides: {
          ...file.botOverrides,
          [input.id]: nextOverride,
        },
      };
    }

    await writeLocalStore(filePath, nextFile);
    const snapshot = await loadBotsAndTeamsSnapshot(options);
    const resolved = snapshot.bots.find((b) => b.id === input.id);
    if (!resolved) {
      throw new Error(`未找到目标 Bot: ${input.id}`);
    }
    return { bot: resolved, snapshot };
  });
}

export async function createLocalTeam(
  input: {
    readonly name: string;
    readonly description?: string;
    readonly instructions?: string;
    readonly leadBotId?: string | null;
    readonly memberBotIds: readonly string[];
    readonly topologyMode?: TeamTopologyMode;
  },
  options?: BotsTeamsStoreOptions,
): Promise<{ team: TeamEntry; snapshot: BotsTeamsSnapshot }> {
  const paseoHome = resolvePaseoHome(options);
  const filePath = resolveLocalStorePath(paseoHome);
  return await withStoreFileLock(filePath, async () => {
    const { file } = await readLocalStore(paseoHome);
    const now = new Date().toISOString();
    const id = `team-${randomUUID().slice(0, 8)}`;
    const uniqueMembers = Array.from(new Set(input.memberBotIds.filter(Boolean)));
    const leadBotId =
      input.leadBotId && uniqueMembers.includes(input.leadBotId)
        ? input.leadBotId
        : uniqueMembers[0] ?? null;
    const topologyMode = input.topologyMode ?? "hub-spoke";
    const team: TeamEntry = {
      id,
      name: input.name.trim(),
      description: (input.description ?? "").trim() || `${uniqueMembers.length} 个成员协同`,
      instructions: input.instructions ?? "",
      leadBotId,
      memberBotIds: uniqueMembers,
      topologyMode,
      edges: buildDefaultTeamEdges(leadBotId, uniqueMembers, topologyMode),
      source: "local",
      archived: false,
      createdAt: now,
      updatedAt: now,
    };
    const next: LocalBotsTeamsFile = {
      ...EMPTY_LOCAL_FILE,
      ...file,
      teams: [...file.teams, team],
    };
    await writeLocalStore(filePath, next);
    const snapshot = await loadBotsAndTeamsSnapshot(options);
    return { team, snapshot };
  });
}

export async function updateLocalTeam(
  input: {
    readonly id: string;
    readonly name?: string;
    readonly description?: string;
    readonly instructions?: string;
    readonly leadBotId?: string | null;
    readonly memberBotIds?: readonly string[];
    readonly topologyMode?: TeamTopologyMode;
    readonly edges?: readonly TeamEdge[];
    readonly mainAgentId?: string;
    readonly workspaceId?: string;
  },
  options?: BotsTeamsStoreOptions,
): Promise<{ team: TeamEntry; snapshot: BotsTeamsSnapshot }> {
  const paseoHome = resolvePaseoHome(options);
  const filePath = resolveLocalStorePath(paseoHome);
  return await withStoreFileLock(filePath, async () => {
    const { file } = await readLocalStore(paseoHome);
    const snapshotBefore = await loadBotsAndTeamsSnapshot(options);
    const existing = snapshotBefore.teams.find((t) => t.id === input.id);
    if (!existing) {
      throw new Error(`未找到目标小队: ${input.id}`);
    }
    const memberBotIds = input.memberBotIds
      ? Array.from(new Set(input.memberBotIds.filter(Boolean)))
      : existing.memberBotIds;
    const leadBotId =
      input.leadBotId !== undefined
        ? input.leadBotId && memberBotIds.includes(input.leadBotId)
          ? input.leadBotId
          : memberBotIds[0] ?? null
        : existing.leadBotId && memberBotIds.includes(existing.leadBotId)
          ? existing.leadBotId
          : memberBotIds[0] ?? null;
    const topologyMode = input.topologyMode ?? existing.topologyMode;
    const shouldRebuildEdges =
      input.edges === undefined &&
      (input.memberBotIds !== undefined || input.leadBotId !== undefined || input.topologyMode !== undefined);
    const edges = input.edges
      ? [...input.edges]
      : shouldRebuildEdges
        ? buildDefaultTeamEdges(leadBotId, memberBotIds, topologyMode)
        : existing.edges;

    const updated: TeamEntry = {
      ...existing,
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.description !== undefined ? { description: input.description.trim() } : {}),
      ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
      leadBotId,
      memberBotIds,
      topologyMode,
      edges,
      ...(input.mainAgentId !== undefined ? { mainAgentId: input.mainAgentId } : {}),
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      updatedAt: new Date().toISOString(),
    };

    const localIdx = file.teams.findIndex((t) => t.id === input.id);
    const nextTeams = [...file.teams];
    if (localIdx !== -1) {
      nextTeams[localIdx] = updated;
    } else {
      nextTeams.push(updated);
    }
    await writeLocalStore(filePath, { ...file, teams: nextTeams });
    const snapshot = await loadBotsAndTeamsSnapshot(options);
    return { team: updated, snapshot };
  });
}

export async function appendLocalTeamRun(
  input: {
    readonly teamId: string;
    readonly title: string;
    readonly status?: TeamRunRecord["status"];
    readonly agentId?: string;
    readonly workspaceId?: string;
    readonly memberIds?: readonly string[];
    readonly summary?: string;
  },
  options?: BotsTeamsStoreOptions,
): Promise<{ run: TeamRunRecord; snapshot: BotsTeamsSnapshot }> {
  const paseoHome = resolvePaseoHome(options);
  const filePath = resolveLocalStorePath(paseoHome);
  return await withStoreFileLock(filePath, async () => {
    const { file } = await readLocalStore(paseoHome);
    const run: TeamRunRecord = {
      id: `run-${randomUUID().slice(0, 8)}`,
      teamId: input.teamId,
      title: input.title.trim(),
      status: input.status ?? "running",
      startedAt: new Date().toISOString(),
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      memberIds: [...(input.memberIds ?? [])],
      summary: input.summary ?? "",
    };
    // 有界保留最近 100 条小队运行记录，避免存储文件无限膨胀
    const nextRuns = [run, ...file.runs].slice(0, 100);
    await writeLocalStore(filePath, { ...file, runs: nextRuns });
    const snapshot = await loadBotsAndTeamsSnapshot(options);
    return { run, snapshot };
  });
}
