import type { BotEntry, TeamEdge, TeamEntry } from "../../shared/bots-teams";
import {
  normalizeFsPath,
  resolveBotWorkspaceDisplayName,
  type AgentLike,
  type AgentTreeNode,
  type UnifiedWorkspaceEntry,
  type WorkspaceLike,
} from "./sidebar-model";

export interface BotSessionItem<
  W extends WorkspaceLike = WorkspaceLike,
  A extends AgentLike = AgentLike,
> {
  readonly node: AgentTreeNode<A>;
  readonly workspace: W;
  /** V3：原 `.paseo-chat` 自由对话会话已 100% 无损归入置顶主 Bot「总控调度台」。 */
  readonly migratedFromFreeChat: boolean;
}

export interface BotOwnedSessionsBucket<
  W extends WorkspaceLike = WorkspaceLike,
  A extends AgentLike = AgentLike,
> {
  readonly botId: string;
  readonly sessions: readonly BotSessionItem<W, A>[];
  readonly migratedCount: number;
  readonly runningCount: number;
  readonly attentionCount: number;
}

/**
 * 将 Bot 列表按「置顶系统 Bot（如总控调度台）优先 -> 其余置顶 Bot -> 名称稳定序」排序。
 */
export function sortBotsWithPinnedSystem(bots: readonly BotEntry[]): BotEntry[] {
  return [...bots]
    .filter((b) => !b.archived)
    .sort((a, b) => {
      if (a.isSystem !== b.isSystem) return a.isSystem ? -1 : 1;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-Hans-CN");
    });
}

/** 解析默认选中的主 Bot（优先系统置顶 Bot，其次首个 Bot）。 */
export function resolvePrimaryBotId(sortedBots: readonly BotEntry[]): string | null {
  if (sortedBots.length === 0) return null;
  const dispatcher = sortedBots.find((b) => b.isSystem || b.name === "总控调度台");
  return dispatcher?.id ?? sortedBots[0]!.id;
}

/** 收集所有 Bot 的规范化托管工作目录集合，用于在「工作区」Tab 过滤掉 Bot 专用目录工作区。 */
export function collectManagedBotWorkspaceDirs(bots: readonly BotEntry[]): ReadonlySet<string> {
  const dirs = new Set<string>();
  for (const bot of bots) {
    if (bot.workspaceDir) {
      const normalized = normalizeFsPath(bot.workspaceDir);
      if (normalized) dirs.add(normalized);
    }
  }
  return dirs;
}

/** 判断目标路径是否严格命中受管目录或其子目录边界（避免 `bot-1` 误命中 `bot-10`）。 */
function isPathWithinManagedDir(targetPath: string, managedDir: string): boolean {
  const normalizedManaged = normalizeFsPath(managedDir);
  if (!normalizedManaged || normalizedManaged === "/") return false;
  if (targetPath === normalizedManaged) return true;
  return targetPath.startsWith(`${normalizedManaged}/`);
}

/** 判断某工作区是否属于本插件自建 Bot 专用目录（消费侧过滤，不触碰 sidebar-model.ts）。 */
export function isLocalManagedBotWorkspace<W extends WorkspaceLike>(
  workspace: W,
  managedBotDirs: ReadonlySet<string>,
  managedBotRoot?: string | null,
): boolean {
  const wsDir = normalizeFsPath(workspace.directory || workspace.projectRootPath || "");
  if (!wsDir) return false;
  // 1. 优先严格比对已注册受管目录集合（精确匹配或子目录边界匹配）
  if (managedBotDirs.has(wsDir)) return true;
  for (const managedDir of managedBotDirs) {
    if (isPathWithinManagedDir(wsDir, managedDir)) return true;
  }
  // 2. 仅对显式传入的受管根目录做边界匹配，避免子串 includes 误隐藏其他 Host 或普通项目路径
  if (managedBotRoot && isPathWithinManagedDir(wsDir, managedBotRoot)) {
    return true;
  }
  return false;
}

export function matchBotForWorkspace<W extends WorkspaceLike>(
  workspace: W,
  bots: readonly BotEntry[],
): BotEntry | null {
  const wsDir = normalizeFsPath(workspace.directory || workspace.projectRootPath || "");
  const wsBotName = resolveBotWorkspaceDisplayName(workspace)?.toLowerCase() ?? "";

  // 1. 优先按托管目录精确匹配（含本地 bots/<botId>、paseo-bots、personal-assistants）
  for (const bot of bots) {
    if (bot.workspaceDir && wsDir && normalizeFsPath(bot.workspaceDir) === wsDir) {
      return bot;
    }
    if (bot.paseoBotsId && wsDir.endsWith(`/paseo-bots/shared/Bots/${bot.paseoBotsId}`)) {
      return bot;
    }
    if (bot.personalAssistantId && wsDir.endsWith(`/personal-assistants/bots/${bot.personalAssistantId}/workspace`)) {
      return bot;
    }
  }
  // 2. 次选按受管工作区 title 与 Bot 名匹配
  if (wsBotName) {
    const byName = bots.find((bot) => bot.name.trim().toLowerCase() === wsBotName);
    if (byName) return byName;
  }
  return null;
}

/**
 * V3 Bots 会话归属模型：
 * - 「工作区」Tab 彻底移除独立「自由对话」分组，所有 `.paseo-chat`（`chatEntries`）历史与运行中会话
 *   100% 无损归属到置顶主 Bot「总控调度台」的会话桶；
 * - 其他各 Bot 仍严格聚合属于自己的独立工作目录会话（按 `bot.workspaceDir` 精确匹配、以及 `paseo-bots` / `personal-assistants` 目录匹配），绝不串台；
 * - 支持额外扫描 `extraWorkspaceEntries`（消费侧传入的本地 Bot 目录工作区，如 `<paseoHome>/plugin-data/paseo-multi-repo/bots/<botId>`）。
 */
export function buildEffectiveBotsAndSessions<W extends WorkspaceLike, A extends AgentLike>({
  bots,
  botsEntries,
  chatEntries = [],
  extraWorkspaceEntries = [],
  selectedBotId,
}: {
  readonly bots: readonly BotEntry[];
  readonly botsEntries: readonly UnifiedWorkspaceEntry<W, A>[];
  readonly chatEntries?: readonly UnifiedWorkspaceEntry<W, A>[];
  readonly extraWorkspaceEntries?: readonly UnifiedWorkspaceEntry<W, A>[];
  readonly selectedBotId?: string | null;
}): {
  readonly effectiveBots: readonly BotEntry[];
  readonly activeBotId: string | null;
  readonly sessionsByBotId: ReadonlyMap<string, BotOwnedSessionsBucket<W, A>>;
  readonly totalMigratedFreeChatSessions: number;
} {
  let effectiveBots = sortBotsWithPinnedSystem(bots);

  // 空 Bot 列表时合成默认置顶「总控调度台」，保证 Bots Tab 始终可用
  if (effectiveBots.length === 0) {
    effectiveBots = [
      {
        id: "bot-system-dispatcher",
        name: "总控调度台",
        subtitle: "自动派发任务",
        instructions: "",
        accentColor: "#4F8EF7",
        badgeText: "总控",
        pinned: true,
        isSystem: true,
        archived: false,
        source: "local",
        createdAt: "",
        updatedAt: "",
      },
    ];
  }

  const primaryBotId = resolvePrimaryBotId(effectiveBots);
  const activeBotId =
    selectedBotId && effectiveBots.some((b) => b.id === selectedBotId)
      ? selectedBotId
      : primaryBotId;

  const bucketMap = new Map<string, BotSessionItem<W, A>[]>();
  const seenAgentKeysByBot = new Map<string, Set<string>>();
  const migratedCountByBot = new Map<string, number>();
  for (const bot of effectiveBots) {
    bucketMap.set(bot.id, []);
    seenAgentKeysByBot.set(bot.id, new Set());
    migratedCountByBot.set(bot.id, 0);
  }

  const pushEntryToBot = (
    entry: UnifiedWorkspaceEntry<W, A>,
    fallbackToPrimary: boolean,
    migratedFromFreeChat = false,
  ) => {
    const matchedBot = migratedFromFreeChat ? null : matchBotForWorkspace(entry.workspace, effectiveBots);
    const targetBotId = matchedBot?.id ?? (fallbackToPrimary ? primaryBotId : null);
    if (!targetBotId) return;
    const list = bucketMap.get(targetBotId);
    const seen = seenAgentKeysByBot.get(targetBotId);
    if (!list || !seen) return;
    for (const node of entry.agentForest) {
      if (seen.has(node.key)) continue;
      seen.add(node.key);
      list.push({ node, workspace: entry.workspace, migratedFromFreeChat });
      if (migratedFromFreeChat) {
        migratedCountByBot.set(targetBotId, (migratedCountByBot.get(targetBotId) ?? 0) + 1);
      }
    }
  };

  // 1. 归属受管 Bots 工作区下的会话（paseo-bots / personal-assistants）
  for (const entry of botsEntries) {
    pushEntryToBot(entry, true, false);
  }

  // 2. 归属本插件自建 Bot 独立目录工作区下的会话（仅严格匹配具体 Bot 目录，绝不混入普通项目）
  for (const entry of extraWorkspaceEntries) {
    pushEntryToBot(entry, false, false);
  }

  // 3. V3：将 `.paseo-chat` 全部原自由对话会话无损归入置顶主 Bot「总控调度台」
  for (const entry of chatEntries) {
    pushEntryToBot(entry, true, true);
  }

  let totalMigratedFreeChatSessions = 0;
  const sessionsByBotId = new Map<string, BotOwnedSessionsBucket<W, A>>();
  for (const [botId, items] of bucketMap.entries()) {
    items.sort((a, b) => {
      const aRunning = a.node.agent.status === "running" || a.node.agent.status === "initializing" ? 1 : 0;
      const bRunning = b.node.agent.status === "running" || b.node.agent.status === "initializing" ? 1 : 0;
      if (aRunning !== bRunning) return bRunning - aRunning;
      const aAny = a.node.agent as { readonly updatedAt?: string | null; readonly lastActivityAt?: string | null; readonly createdAt?: string | null };
      const bAny = b.node.agent as { readonly updatedAt?: string | null; readonly lastActivityAt?: string | null; readonly createdAt?: string | null };
      const aTs = Date.parse(aAny.updatedAt ?? aAny.lastActivityAt ?? aAny.createdAt ?? "") || 0;
      const bTs = Date.parse(bAny.updatedAt ?? bAny.lastActivityAt ?? bAny.createdAt ?? "") || 0;
      return bTs - aTs;
    });
    let runningCount = 0;
    let attentionCount = 0;
    for (const item of items) {
      if (item.node.agent.status === "running" || item.node.agent.status === "initializing") {
        runningCount += 1;
      }
      if (item.node.agent.requiresAttention) attentionCount += 1;
    }
    const migratedCount = migratedCountByBot.get(botId) ?? 0;
    totalMigratedFreeChatSessions += migratedCount;
    sessionsByBotId.set(botId, {
      botId,
      sessions: items,
      migratedCount,
      runningCount,
      attentionCount,
    });
  }

  return {
    effectiveBots,
    activeBotId,
    sessionsByBotId,
    totalMigratedFreeChatSessions,
  };
}

export interface TeamTopologyNode {
  readonly botId: string;
  readonly name: string;
  readonly subtitle: string;
  readonly badgeText: string;
  readonly accentColor: string;
  readonly isLead: boolean;
  readonly roleLabel: string;
  readonly incomingCount: number;
  readonly outgoingCount: number;
}

export interface TeamTopologyGraph {
  readonly leadNode: TeamTopologyNode | null;
  readonly memberNodes: readonly TeamTopologyNode[];
  readonly edges: readonly TeamEdge[];
}

/** 为主区「图谱」Tab 计算结构化拓扑节点与有向边（不塞在侧栏）。 */
export function deriveTeamTopology(
  team: TeamEntry,
  bots: readonly BotEntry[],
): TeamTopologyGraph {
  const botMap = new Map(bots.map((b) => [b.id, b]));
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, number>();
  for (const edge of team.edges) {
    outgoing.set(edge.fromBotId, (outgoing.get(edge.fromBotId) ?? 0) + 1);
    incoming.set(edge.toBotId, (incoming.get(edge.toBotId) ?? 0) + 1);
  }

  const allNodes: TeamTopologyNode[] = team.memberBotIds.map((botId, idx) => {
    const bot = botMap.get(botId);
    const isLead = team.leadBotId ? team.leadBotId === botId : idx === 0;
    return {
      botId,
      name: bot?.name ?? `成员 ${idx + 1}`,
      subtitle: bot?.subtitle ?? "协同执行",
      badgeText: bot?.badgeText || (bot?.name ?? "B").slice(0, 2),
      accentColor: bot?.accentColor ?? "#4F8EF7",
      isLead,
      roleLabel: isLead ? "队长 / 协调" : "执行成员",
      incomingCount: incoming.get(botId) ?? 0,
      outgoingCount: outgoing.get(botId) ?? 0,
    };
  });

  const leadNode = allNodes.find((n) => n.isLead) ?? allNodes[0] ?? null;
  const memberNodes = allNodes.filter((n) => n.botId !== leadNode?.botId);
  return {
    leadNode,
    memberNodes,
    edges: team.edges,
  };
}

/**
 * 计算 Bot 详情抽屉「进入完整配置页」的目标跳转方式：
 * - 若该 Bot 关联了原 `paseo-bots` 插件 ID，优先直达 `paseo-bots` 原有完整配置页路由；
 * - 否则打开本插件内置的完整 Bot 配置页（`bot-config`），保证每个 Bot 都可无阻进入完整配置。
 */
export function resolveBotFullConfigTarget(
  bot: BotEntry,
  hostId?: string | null,
):
  | { readonly kind: "external-paseo-url"; readonly url: string; readonly label: string }
  | { readonly kind: "internal-screen"; readonly botId: string; readonly label: string } {
  const cleanHost = hostId?.trim();
  if (bot.paseoBotsId && cleanHost) {
    return {
      kind: "external-paseo-url",
      url: `paseo://h/${encodeURIComponent(cleanHost)}/plugin/paseo-bots/surface/bot-settings?botId=${encodeURIComponent(bot.paseoBotsId)}`,
      label: "进入机器人完整配置页",
    };
  }
  return {
    kind: "internal-screen",
    botId: bot.id,
    label: "进入完整配置页",
  };
}
