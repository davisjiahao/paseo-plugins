import type {
  ExternalTaskFeedItem,
  ExternalTaskOpenTarget,
  ExternalTaskStatusCategory,
} from "./external-task-feed-contract";
import {
  resolveWorkspacePlanningPhase,
  type ExternalWorkspaceBadge,
  type MultiRepoMeta,
  type WorkspacePlanningPhase,
} from "./schema";

export type TaskTrack = "daily" | "rd";

export type DailyCategory = "weekly_report" | "quick_ask" | "writing" | "bot" | "general";

export type TaskFlowGroupKey = "needs_me" | "ai_working" | "delivered" | "discussing";

export type TaskFlowStatusTone = "danger" | "warning" | "info" | "success" | "muted";

export type TaskFlowTargetAction =
  | "open_agent"
  | "open_planning"
  | "open_workspace"
  | "external_open";

export const TASK_TRACK_META_KEY = "paseo.taskTrack";
export const DAILY_CATEGORY_META_KEY = "paseo.dailyCategory";

/** 研发轨「已交付」卡片超过 3 天自动降入 cooledItems 折叠区。 */
export const DELIVERED_COOL_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

export interface MelosWatchBindings {
  readonly byWorkspaceId?: Readonly<Record<string, string>>;
  readonly byAgentId?: Readonly<Record<string, string>>;
  /** 若指定，则仅对匹配该 hostId 的工作区生效，避免跨 Host ID 误匹配。 */
  readonly hostId?: string | null;
}

/** 安全 Melos 单号前缀正则（用于 externalBadges["melos-hub"] 文本提取并规范化为大写）。 */
export const SAFE_MELOS_ISSUE_IDENTIFIER_RE =
  /^([A-Z][A-Z0-9]{1,15}-\d{1,8})(?=\s|$|[·•:：\-–—])/i;

const SAFE_MELOS_ISSUE_EXACT_RE = /^[A-Z][A-Z0-9]{1,15}-\d{1,8}$/i;

/**
 * 严格整串校验并规范化 Melos 单号（如 `baox-123` → `BAOX-123`）。
 * 拒绝路径、任意文本、前后缀拼接与超长数字，防止非受控 metadata 误触发研发分轨或泄露到卡片。
 */
export function normalizeSafeIssueIdentifier(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_MELOS_ISSUE_EXACT_RE.test(trimmed)) return undefined;
  return trimmed.toUpperCase();
}
const EXPLICIT_MELOS_PREFIX_ISSUE_RE =
  /^(?:\[Melos\]|【Melos】)\s*([A-Z][A-Z0-9]{1,15}-\d{1,8})(?=\s|$|[·•:：\-–—])/i;
const HIGH_CONFIDENCE_BRANCH_ISSUE_RE =
  /(?:^|\/)([A-Za-z]{2,15}[A-Za-z0-9]{0,5}-\d{1,8})(?=$|[-/_])/;
const HIGH_CONFIDENCE_UPPER_NAME_ISSUE_RE =
  /(?:^|[/_])([A-Z]{2,15}[A-Z0-9]{0,5}-\d{1,8})(?=$|[\s·•:：\-–—_/])/;
const HIGH_CONFIDENCE_UPPER_TITLE_ISSUE_RE =
  /^(?:(?:\[|【|\()([A-Z]{2,15}[A-Z0-9]{0,5}-\d{1,8})(?:\]|】|\))(?=\s|$|[·•:：|\-–—])|([A-Z]{2,15}[A-Z0-9]{0,5}-\d{1,8})(?=\s|$|[·•:：|\-–—]))/;
const NON_ISSUE_KEY_PREFIX_RE =
  /^(?:ws|bot|ag|agent|pr|mr|rc|utf|sha|iso|node|npm|git|feat|fix|chore|docs|test|ci|build|perf|refactor|style|revert|release|hotfix|task|step|stage|phase|wave|demo|tmp|temp|local|dev|pre|prod|mock|stub|issue|bug|exp|poc|spike|draft|branch|wt|worktree|v\d+|p\d+|w\d+|t\d+|s\d+)$/i;

/**
 * 任务流归类所需的最小工作区输入快照（纯数据，零 React Native / Node 依赖）。
 */
export interface TaskFlowWorkspaceInput {
  readonly id: string;
  readonly hostId: string;
  readonly name: string;
  readonly title?: string | null;
  readonly directory?: string | null;
  readonly projectRootPath?: string | null;
  readonly projectDisplayName?: string | null;
  readonly kind?: string | null;
  readonly branch?: string | null;
  readonly isGitRepo?: boolean;
  readonly diffStat?: { readonly additions: number; readonly deletions: number } | null;
  readonly indicator?: "needs_input" | "failed" | "running" | "attention" | "done" | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly externalBadges?: readonly ExternalWorkspaceBadge[] | null;
  readonly botName?: string | null;
  readonly botDefaultTrack?: TaskTrack | null;
  readonly source?: "chat" | "bots" | "workspace" | null;
  readonly createdAt?: string | null;
  readonly lastPromptAt?: string | null;
  readonly background?: boolean;
  readonly archivingAt?: string | null;
}

/**
 * 任务流归类所需的最小 Agent 输入快照。
 */
export interface TaskFlowAgentInput {
  readonly id: string;
  readonly hostId: string;
  readonly workspaceId: string;
  readonly status: "initializing" | "idle" | "running" | "error" | "closed";
  readonly title?: string | null;
  readonly requiresAttention?: boolean;
  readonly attentionReason?: "finished" | "error" | "permission" | null;
  readonly background?: boolean;
  readonly parentAgent?: {
    readonly id: string;
    readonly key?: string;
    readonly hostId?: string | null;
  } | null;
  readonly parentAgentId?: string | null;
  readonly archivedAt?: string | null;
  readonly labels?: Readonly<Record<string, string>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly createdAt?: string | null;
  readonly lastActivityAt?: string | null;
}

export interface TaskFlowSessionRow {
  readonly agentId: string;
  readonly hostId: string;
  readonly title: string;
  readonly status: TaskFlowAgentInput["status"];
  readonly statusTone: TaskFlowStatusTone;
  readonly statusLabel: string;
  readonly isPrimary: boolean;
}

export interface TaskFlowDailyItem {
  readonly key: string;
  readonly workspaceId: string;
  readonly hostId: string;
  readonly agentId: string;
  readonly title: string;
  readonly dailyCategory: DailyCategory;
  readonly botName?: string;
  readonly issueIdentifier?: string;
  readonly status: TaskFlowAgentInput["status"];
  readonly statusTone: TaskFlowStatusTone;
  readonly statusLabel: string;
  readonly relativeTime: string;
  readonly updatedAtMs: number;
}

export interface TaskFlowCwdConflictPeer {
  readonly id: string;
  readonly title: string;
  readonly status: "initializing" | "idle" | "running" | "error" | "closed";
  readonly workspaceId: string;
}

export interface TaskFlowCwdConflict {
  readonly severity: "warn" | "high";
  readonly peerCount: number;
  readonly writerCount: number;
  readonly runningCount: number;
  readonly crossWorkspace: boolean;
  readonly peers: readonly TaskFlowCwdConflictPeer[];
  readonly summaryLabel: string;
  readonly detailText: string;
}

/** 任务流输入接受原始冲突对象，但投影进卡片前会剥离 cwd/workspaceIds 并脱敏标题。 */
export interface TaskFlowCwdConflictInput extends TaskFlowCwdConflict {
  readonly cwd?: string;
  readonly workspaceIds?: readonly string[];
}

export interface TaskFlowCard {
  readonly key: string;
  readonly workspaceId: string;
  readonly hostId: string;
  readonly group: TaskFlowGroupKey;
  readonly urgencyRank: number;
  readonly title: string;
  readonly statusText: string;
  readonly statusTone: TaskFlowStatusTone;
  readonly rightTag: string;
  readonly progressPercent?: number;
  readonly issueIdentifier?: string;
  readonly updatedAtMs: number;
  readonly targetAction: TaskFlowTargetAction;
  readonly targetAgentId?: string;
  /** 外部任务源标识（如 "melos-hub"），非空时表示该卡片来自外部只读任务源。 */
  readonly externalSource?: string;
  /** 外部任务点击后通过原子信箱转发的目标页面参数。 */
  readonly externalOpen?: ExternalTaskOpenTarget;
  /** 同目录并发冲突预警（可选，纯前端计算）。 */
  readonly cwdConflict?: TaskFlowCwdConflict;
  readonly sessions: readonly TaskFlowSessionRow[];
}

export interface TaskFlowGroup {
  readonly key: TaskFlowGroupKey;
  readonly label: string;
  readonly hint: string;
  readonly tone: TaskFlowStatusTone;
  readonly items: readonly TaskFlowCard[];
  readonly cooledItems: readonly TaskFlowCard[];
  readonly cooledCount: number;
}

export interface TaskFlowModel {
  readonly dailyItems: readonly TaskFlowDailyItem[];
  readonly groups: readonly TaskFlowGroup[];
  readonly rdGroups: readonly TaskFlowGroup[];
  readonly totalDailyItems: number;
  readonly totalTasks: number;
  readonly hiddenWorkspaceCount: number;
}

export interface ClassifySidebarTaskTrackInput {
  readonly workspace: TaskFlowWorkspaceInput;
  readonly meta?: MultiRepoMeta;
  readonly agents?: readonly TaskFlowAgentInput[];
  readonly isChatEntry?: boolean;
  readonly isBotsEntry?: boolean;
  readonly managedBotDirs?: ReadonlySet<string>;
  readonly melosWatchBindings?: MelosWatchBindings;
}

export interface BuildTaskFlowModelInput {
  readonly assistantAgentKeys?: ReadonlySet<string>;
  readonly workspaces: readonly TaskFlowWorkspaceInput[];
  readonly agentsByWorkspaceKey: ReadonlyMap<string, readonly TaskFlowAgentInput[]>;
  readonly multiRepoByWorkspaceKey: ReadonlyMap<string, MultiRepoMeta>;
  readonly cwdConflictByWorkspaceKey?: ReadonlyMap<string, TaskFlowCwdConflictInput>;
  readonly chatWorkspaceKeys?: ReadonlySet<string>;
  readonly botsWorkspaceKeys?: ReadonlySet<string>;
  readonly managedBotDirs?: ReadonlySet<string>;
  readonly melosWatchBindings?: MelosWatchBindings;
  /** 外部任务源（如 Melos 全空间活跃单）合入研发任务流。 */
  readonly externalTasks?: readonly ExternalTaskFeedItem[];
  readonly nowMs?: number;
}

const GROUP_META: ReadonlyArray<{
  readonly key: TaskFlowGroupKey;
  readonly label: string;
  readonly hint: string;
  readonly tone: TaskFlowStatusTone;
}> = [
  { key: "needs_me", label: "等我处理", hint: "按紧急度排序", tone: "danger" },
  { key: "ai_working", label: "AI 干活中", hint: "免打扰运行", tone: "info" },
  { key: "delivered", label: "已交付", hint: "可验收归档", tone: "success" },
  { key: "discussing", label: "探索中", hint: "只读规划 / 草稿", tone: "muted" },
];

const MELOS_ISSUE_ID_META_KEYS = ["melosIssueId", "melos.issueId"] as const;
const MELOS_ISSUE_IDENTIFIER_META_KEYS = [
  "melos.issueIdentifier",
  "melosIssueIdentifier",
] as const;

const BOT_ID_META_KEYS = ["botId", "paseo.botId", "paseoBotsId"] as const;

const VALID_DAILY_CATEGORIES = new Set<DailyCategory>([
  "weekly_report",
  "quick_ask",
  "writing",
  "bot",
  "general",
]);

/** 与 melos-hub / DUAL-TRACK-CONTRACTS.md §2.1 完全一致的日常分类关键词正则。 */
export const DAILY_WEEKLY_REPORT_RE = /周报|weekly\s*report|本周交付|本周工作|工作总结|月报/i;
export const DAILY_WRITING_RE =
  /润色|改写|翻译|起草|文案|写作|文档整理|polish|rewrite|translate/i;
export const DAILY_QUICK_ASK_RE = /随手问|生活常识|百科|请问|怎么|为什么|推荐|食谱|天气/i;

const RD_WORKSPACE_KINDS = new Set<string>(["worktree", "local_checkout", "checkout"]);

function makeScopedKey(hostId: string, id: string): string {
  return `${encodeURIComponent(hostId)}:${id}`;
}

function parseTimestampMs(raw?: string | null): number {
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizePathForMatch(raw?: string | null): string {
  if (!raw) return "";
  return raw.trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/+$/, "");
}

function hasNonEmptyMetaValue(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  keys: readonly string[],
): boolean {
  if (!metadata) return false;
  for (const key of keys) {
    const val = metadata[key];
    if (typeof val === "string" && val.trim().length > 0) return true;
  }
  return false;
}

function readSafeMetaIssueIdentifier(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): string | undefined {
  if (!metadata) return undefined;
  for (const key of MELOS_ISSUE_IDENTIFIER_META_KEYS) {
    const normalized = normalizeSafeIssueIdentifier(metadata[key]);
    if (normalized) return normalized;
  }
  return undefined;
}

function hasMelosMetaBinding(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (!metadata) return false;
  if (hasNonEmptyMetaValue(metadata, MELOS_ISSUE_ID_META_KEYS)) return true;
  return Boolean(readSafeMetaIssueIdentifier(metadata));
}

function readNormalizedMetaString(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  key: string,
): string | null {
  const raw = metadata?.[key];
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  return norm.length > 0 ? norm : null;
}

function readExplicitTrack(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): TaskTrack | null {
  const norm = readNormalizedMetaString(metadata, TASK_TRACK_META_KEY);
  return norm === "daily" || norm === "rd" ? norm : null;
}

function isChatPathHint(raw?: string | null): boolean {
  const norm = normalizePathForMatch(raw);
  if (!norm) return false;
  const baseName = norm.slice(norm.lastIndexOf("/") + 1);
  return baseName === ".paseo-chat" || baseName === "paseo-chat";
}

function isWithinDir(targetPath: string, managedDir: string): boolean {
  const normTarget = normalizePathForMatch(targetPath);
  const normManaged = normalizePathForMatch(managedDir);
  if (!normTarget || !normManaged || normManaged === "/") return false;
  return normTarget === normManaged || normTarget.startsWith(`${normManaged}/`);
}

const MANAGED_BOTS_DIR_RE =
  /(?:^|\/)(?:paseo-bots\/shared\/bots|personal-assistants\/bots|plugin-data\/paseo-multi-repo\/bots)(?:\/|$)/i;

/**
 * 判断路径是否命中受管 Bots 目录契约边界（与 melos-hub `MANAGED_BOTS_DIR_RE` 保持大小写不敏感同口径，绝不凭 displayName 放行）。
 */
export function isManagedBotPathHint(raw?: string | null): boolean {
  const norm = normalizePathForMatch(raw);
  if (!norm) return false;
  return MANAGED_BOTS_DIR_RE.test(norm);
}

function isManagedBotPathOrDir(
  ws: Pick<TaskFlowWorkspaceInput, "directory" | "projectRootPath">,
  managedBotDirs?: ReadonlySet<string>,
): boolean {
  const dir = ws.directory?.trim() || "";
  const root = ws.projectRootPath?.trim() || "";
  if (isManagedBotPathHint(dir) || isManagedBotPathHint(root)) {
    return true;
  }
  if (managedBotDirs && managedBotDirs.size > 0) {
    for (const managedDir of managedBotDirs) {
      if ((dir && isWithinDir(dir, managedDir)) || (root && isWithinDir(root, managedDir))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 判断 `background: true` 工作区是否为应保留进入任务流模型的受管 Bot 后台工作区。
 * 严格拒绝归档中、非 directory 类型以及仅凭 `projectDisplayName === "Bots"` 伪装的后台目录。
 */
export function isManagedBotBackgroundWorkspace(
  ws: Pick<TaskFlowWorkspaceInput, "background" | "archivingAt" | "kind" | "directory" | "projectRootPath">,
  managedBotDirs?: ReadonlySet<string>,
  isBotsEntry = false,
): boolean {
  if (ws.archivingAt || ws.background !== true) return false;
  const kind = ws.kind?.trim().toLowerCase() ?? "";
  if (kind && kind !== "directory") return false;
  if (isBotsEntry) return true;
  return isManagedBotPathOrDir(ws, managedBotDirs);
}

/**
 * 在进入 `buildTaskFlowModel` 前合并常规可见工作区与受管 Bot `background` 工作区（普通后台项仍保持丢弃）。
 */
export function mergeTaskFlowWorkspaces<W extends TaskFlowWorkspaceInput>(
  visibleWorkspaces: readonly W[],
  backgroundWorkspaces: readonly W[],
  managedBotDirs?: ReadonlySet<string>,
  botsWorkspaceKeys?: ReadonlySet<string>,
): W[] {
  const merged: W[] = [];
  const seenKeys = new Set<string>();
  for (const ws of visibleWorkspaces) {
    const wsKey = makeScopedKey(ws.hostId, ws.id);
    if (seenKeys.has(wsKey)) continue;
    seenKeys.add(wsKey);
    merged.push(ws);
  }
  for (const ws of backgroundWorkspaces) {
    const wsKey = makeScopedKey(ws.hostId, ws.id);
    if (seenKeys.has(wsKey)) continue;
    const isBotsEntry = botsWorkspaceKeys?.has(wsKey) ?? false;
    if (!isManagedBotBackgroundWorkspace(ws, managedBotDirs, isBotsEntry)) continue;
    seenKeys.add(wsKey);
    merged.push(ws);
  }
  return merged;
}

function isBotsWorkspaceHint(
  ws: TaskFlowWorkspaceInput,
  managedBotDirs?: ReadonlySet<string>,
): boolean {
  return isManagedBotPathOrDir(ws, managedBotDirs);
}

function hasMultiRepoPlanningOrReposMeta(meta: MultiRepoMeta | undefined): boolean {
  if (!meta) return false;
  if (meta.planningOrigin === "ai-session") return true;
  if ((meta.repos?.length ?? 0) > 0) return true;
  if (typeof meta.planningPhase === "string" && meta.planningPhase.trim().length > 0) {
    return true;
  }
  if (meta.planningSession || meta.pendingPlan || meta.batchProgress || meta.devLeadSession) {
    return true;
  }
  return false;
}

function isHighConfidenceIssueCandidate(rawId: string): boolean {
  const dashIdx = rawId.indexOf("-");
  if (dashIdx <= 0) return false;
  const prefix = rawId.slice(0, dashIdx);
  return !NON_ISSUE_KEY_PREFIX_RE.test(prefix);
}

function extractExternalBadgeMelosIdentifier(ws: TaskFlowWorkspaceInput): string | undefined {
  const badges = ws.externalBadges;
  if (!badges || badges.length === 0) return undefined;
  for (const badge of badges) {
    if (badge.pluginId !== "melos-hub") continue;
    const label = typeof badge.label === "string" ? badge.label.trim() : "";
    if (!label) continue;
    const match = SAFE_MELOS_ISSUE_IDENTIFIER_RE.exec(label);
    if (match?.[1]) {
      return match[1].toUpperCase();
    }
  }
  return undefined;
}

function isChatWorkspace(ws: TaskFlowWorkspaceInput, isChatEntry: boolean): boolean {
  return (
    isChatEntry ||
    ws.source === "chat" ||
    ws.metadata?.["isChatEntry"] === true ||
    ws.metadata?.["chatEntries"] === true ||
    ws.metadata?.["paseo.isChatFolder"] === true ||
    isChatPathHint(ws.directory) ||
    isChatPathHint(ws.projectRootPath) ||
    isChatPathHint(ws.name)
  );
}

/**
 * 识别受管 Bot / 自由对话容器工作区（排除多仓规划/执行态与 R3 伪装特征，Git 工作区不凭子会话 botId 误拆卡）。
 */
function isConversationWorkspace(
  ws: TaskFlowWorkspaceInput,
  meta: MultiRepoMeta | undefined,
  rawVisibleAgents: readonly TaskFlowAgentInput[],
  isChatEntry: boolean,
  isBotsEntry: boolean,
  managedBotDirs?: ReadonlySet<string>,
): boolean {
  if (hasMultiRepoPlanningOrReposMeta(meta)) return false;
  if (isChatWorkspace(ws, isChatEntry)) return true;
  if (isBotsEntry) return true;
  if (ws.metadata?.["isBotEntry"] === true || ws.metadata?.["botsEntries"] === true) return true;
  if (isBotsWorkspaceHint(ws, managedBotDirs)) return true;
  if (hasNonEmptyMetaValue(ws.metadata, BOT_ID_META_KEYS)) return true;
  const kind = ws.kind?.trim().toLowerCase() ?? "";
  const isGitLike =
    RD_WORKSPACE_KINDS.has(kind) ||
    Boolean(ws.branch?.trim()) ||
    ws.isGitRepo === true ||
    (ws.diffStat !== null && ws.diffStat !== undefined);
  return (
    !isGitLike &&
    rawVisibleAgents.some((agent) => hasNonEmptyMetaValue(agent.metadata, BOT_ID_META_KEYS))
  );
}

function extractWatchStateMelosIdentifier(
  ws: TaskFlowWorkspaceInput,
  agents: readonly TaskFlowAgentInput[],
  melosWatchBindings?: MelosWatchBindings,
  includeWorkspaceBinding = true,
): string | undefined {
  if (!melosWatchBindings) return undefined;
  if (melosWatchBindings.hostId && ws.hostId !== melosWatchBindings.hostId) {
    return undefined;
  }
  if (includeWorkspaceBinding) {
    const byWs = normalizeSafeIssueIdentifier(melosWatchBindings.byWorkspaceId?.[ws.id]);
    if (byWs) {
      return byWs;
    }
  }
  const byAgentMap = melosWatchBindings.byAgentId;
  if (!byAgentMap) return undefined;
  const orderedAgents =
    agents.length > 1
      ? [...agents].sort((a, b) => getAgentActivityMs(b) - getAgentActivityMs(a))
      : agents;
  for (const agent of orderedAgents) {
    const byAgent = normalizeSafeIssueIdentifier(byAgentMap[agent.id]);
    if (byAgent) {
      return byAgent;
    }
  }
  return undefined;
}

function extractExplicitMelosPrefixIdentifier(
  ws: TaskFlowWorkspaceInput,
  agents: readonly TaskFlowAgentInput[],
  includeWorkspaceTitle = true,
): string | undefined {
  const candidates: Array<string | null | undefined> = includeWorkspaceTitle
    ? [ws.title, ws.name]
    : [];
  for (const agent of agents) {
    candidates.push(agent.title);
  }
  for (const raw of candidates) {
    if (!raw) continue;
    const match = EXPLICIT_MELOS_PREFIX_ISSUE_RE.exec(raw.trim());
    if (match?.[1]) {
      return match[1].toUpperCase();
    }
  }
  return undefined;
}

function extractHighConfidenceTextIssueIdentifier(
  ws: TaskFlowWorkspaceInput,
  agents: readonly TaskFlowAgentInput[],
): string | undefined {
  const explicitPrefix = extractExplicitMelosPrefixIdentifier(ws, agents);
  if (explicitPrefix) return explicitPrefix;

  const branch = ws.branch?.trim();
  if (branch) {
    const branchMatch = HIGH_CONFIDENCE_BRANCH_ISSUE_RE.exec(branch);
    if (branchMatch?.[1] && isHighConfidenceIssueCandidate(branchMatch[1])) {
      return branchMatch[1].toUpperCase();
    }
  }

  const wsName = ws.name?.trim();
  if (wsName && !looksLikePathOnly(wsName)) {
    const nameMatch = HIGH_CONFIDENCE_UPPER_NAME_ISSUE_RE.exec(wsName);
    if (nameMatch?.[1] && isHighConfidenceIssueCandidate(nameMatch[1])) {
      return nameMatch[1].toUpperCase();
    }
  }

  const titleCandidates: Array<string | null | undefined> = [ws.title];
  for (const agent of agents) {
    titleCandidates.push(agent.title);
  }
  for (const rawTitle of titleCandidates) {
    if (!rawTitle || looksLikePathOnly(rawTitle)) continue;
    const titleMatch = HIGH_CONFIDENCE_UPPER_TITLE_ISSUE_RE.exec(rawTitle.trim());
    const matched = titleMatch?.[1] ?? titleMatch?.[2];
    if (matched && isHighConfidenceIssueCandidate(matched)) {
      return matched.toUpperCase();
    }
  }
  return undefined;
}

function hasMelosBinding(
  ws: TaskFlowWorkspaceInput,
  meta: MultiRepoMeta | undefined,
  visibleAgents: readonly TaskFlowAgentInput[],
  melosWatchBindings?: MelosWatchBindings,
): boolean {
  if (meta?.melosIssueId?.trim() || normalizeSafeIssueIdentifier(meta?.melosIssueIdentifier)) {
    return true;
  }
  if (hasMelosMetaBinding(ws.metadata)) {
    return true;
  }
  if (visibleAgents.some((agent) => hasMelosMetaBinding(agent.metadata))) {
    return true;
  }
  if (extractExternalBadgeMelosIdentifier(ws)) {
    return true;
  }
  if (extractWatchStateMelosIdentifier(ws, visibleAgents, melosWatchBindings)) {
    return true;
  }
  if (extractExplicitMelosPrefixIdentifier(ws, visibleAgents)) {
    return true;
  }
  return false;
}

function hasBotIdentity(
  ws: TaskFlowWorkspaceInput,
  visibleAgents: readonly TaskFlowAgentInput[],
  isBotsEntry: boolean,
  managedBotDirs?: ReadonlySet<string>,
): boolean {
  if (isBotsEntry) return true;
  if (ws.metadata?.["isBotEntry"] === true || ws.metadata?.["botsEntries"] === true) return true;
  if (isBotsWorkspaceHint(ws, managedBotDirs)) return true;
  if (hasNonEmptyMetaValue(ws.metadata, BOT_ID_META_KEYS)) return true;
  return visibleAgents.some((agent) => hasNonEmptyMetaValue(agent.metadata, BOT_ID_META_KEYS));
}

/**
 * 确定性双轨分流（工作区级口径，与 melos-hub / DUAL-TRACK-CONTRACTS.md §2 V2.1 对齐）：
 * 1. Melos 绑定或任意多仓规划/执行态 → 强制 `rd`；
 * 2. 显式 `agent.metadata["paseo.taskTrack"]`（多可见 Agent 冲突时 `rd` 优先）；
 * 3. 显式 `workspace.metadata["paseo.taskTrack"]`（Bot `defaultTrack="rd"` 仅作新会话默认，不强推历史）；
 * 4. 自由对话目录（basename `.paseo-chat`/`paseo-chat` 或 `isChatEntry`）或受管 Bots → `daily`；
 * 5. 真实代码仓特征（worktree/local_checkout/checkout/非空 branch/diffStat/isGitRepo）→ `rd`；
 * 6. 其余无 Melos/无多仓/无分支普通目录 → `daily`。
 */
export function classifySidebarTaskTrack({
  workspace,
  meta,
  agents = [],
  isChatEntry = false,
  isBotsEntry = false,
  managedBotDirs,
  melosWatchBindings,
}: ClassifySidebarTaskTrackInput): TaskTrack {
  const visibleAgents = agents.filter((a) => !a.background);

  // 1. Melos 工单绑定（含 externalBadges["melos-hub"] / watch_state / 显式 [Melos] 前缀）或多仓规划/执行态强制归研发轨
  if (
    hasMelosBinding(workspace, meta, visibleAgents, melosWatchBindings) ||
    hasMultiRepoPlanningOrReposMeta(meta)
  ) {
    return "rd";
  }

  // 2. Agent 显式元数据覆盖（严格对齐契约 §2：单会话级显式标签优先于 Bot 配置与 Workspace 标签；多可见 Agent 冲突时 rd 优先）
  let sawDaily = false;
  for (const agent of visibleAgents) {
    const agentTrack = readExplicitTrack(agent.metadata);
    if (agentTrack === "rd") return "rd";
    if (agentTrack === "daily") sawDaily = true;
  }
  if (sawDaily) return "daily";

  // 3. Workspace 级显式元数据覆盖（Bot defaultTrack="rd" 仅作新会话默认，不强推历史会话/工作区）
  const wsTrack = readExplicitTrack(workspace.metadata);
  if (wsTrack) return wsTrack;

  // 4. 自由对话与受管 Bots 目录/标识归日常轨
  if (
    isChatWorkspace(workspace, isChatEntry) ||
    hasBotIdentity(workspace, visibleAgents, isBotsEntry, managedBotDirs)
  ) {
    return "daily";
  }

  // 5. 真实 Git / worktree / diffStat 特征归研发轨
  const kind = workspace.kind?.trim().toLowerCase() ?? "";
  if (
    RD_WORKSPACE_KINDS.has(kind) ||
    Boolean(workspace.branch?.trim()) ||
    workspace.isGitRepo === true ||
    (workspace.diffStat !== null && workspace.diffStat !== undefined)
  ) {
    return "rd";
  }

  // 6. 其余纯无分支普通目录归日常轨
  return "daily";
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 当研发任务卡右侧角标已展示 Melos 单号时，去除标题前导重复单号前缀（如 `CRM-101 · ` / `CRM-101 ` / `[CRM-101] `）。
 * 若去除后标题为空，保留原标题以避免空标题卡片；且绝不误截 `CRM-1010` 等更长单号。
 */
export function stripLeadingIssueIdentifier(
  title: string,
  issueIdentifier?: string | null,
): string {
  const trimmedTitle = title.trim();
  const id = issueIdentifier?.trim();
  if (!trimmedTitle || !id) return trimmedTitle;
  const escaped = escapeRegExp(id);
  const leadingRe = new RegExp(
    `^(?:(?:\\[Melos\\]|【Melos】)\\s*)?(?:(?:\\[${escaped}\\]|【${escaped}】|\\(${escaped}\\))\\s*(?:[·•:：|\\-–—]+\\s*)?|${escaped}(?:\\s*[·•:：|\\-–—]+\\s*|\\s+))`,
    "i",
  );
  const stripped = trimmedTitle.replace(leadingRe, "").trim();
  return stripped.length > 0 ? stripped : trimmedTitle;
}

/**
 * 清洗面向任务流卡片的文案：严禁暴露本地文件系统路径、家目录或 git worktree 路径。
 */
export function sanitizeTaskFlowText(raw: string | null | undefined, maxLen = 80): string {
  if (!raw) return "";
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "";

  const cleaned = firstLine
    // 先保留完整网址，避免把其中的 /Users/、/home/ 当作本机路径；删除路径时保留相邻正文和标点。
    .replace(
      /(https?:\/\/[^\s<>"'`，。；：！？、（）【】“”‘’《》]+)|(^|[\s([{"'`:=,;，。；：！？、（）【】“”‘’《》\p{Script=Han}])(?:~|\/(?:Users|home|var|tmp|private|opt|srv|etc|Volumes|Workspace|workspace))\/[^\s)\]}"'`,;，。；：！？、（）【】“”‘’《》]+/gu,
      "$1$2",
    )
    // 剔除 Windows 绝对路径
    .replace(/\b[A-Za-z]:(?:\\|\/)[^\s)\]}"'`,;]+/g, " ")
    // 剔除 .paseo/multi-workspaces 等相对受管路径
    .replace(/\.paseo\/[^\s)\]}"'`,;]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return "";
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function looksLikePathOnly(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (/^(~\/|\/|[A-Za-z]:[\\/])/.test(trimmed)) return true;
  if (trimmed.includes("/.paseo/") || trimmed.includes("/worktrees/")) return true;
  return false;
}

export function formatRelativeTaskTime(updatedAtMs: number, nowMs: number): string {
  if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - updatedAtMs) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m 前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h 前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay === 1) return "昨天";
  if (diffDay < 30) return `${diffDay}d 前`;
  return `${Math.floor(diffDay / 30)}月前`;
}

/**
 * Bot/自由对话工作区单会话分轨：显式 agent paseo.taskTrack 优先；其次仅认该会话自身可信 Melos 绑定/前缀；
 * 其余一律维持 daily（绝不回退 workspace.metadata["paseo.taskTrack"]="rd"，防止旧历史会话被批量带走）。
 */
function classifyConversationSessionTrack(
  ws: TaskFlowWorkspaceInput,
  agent: TaskFlowAgentInput,
  melosWatchBindings?: MelosWatchBindings,
): TaskTrack {
  const agentTrack = readExplicitTrack(agent.metadata);
  if (agentTrack) return agentTrack;

  if (
    hasMelosMetaBinding(agent.metadata) ||
    extractWatchStateMelosIdentifier(ws, [agent], melosWatchBindings, false) ||
    extractExplicitMelosPrefixIdentifier(ws, [agent], false)
  ) {
    return "rd";
  }

  return "daily";
}

/**
 * 单会话可信 Melos 单号提取：优先自身绑定（metadata / watch_state byAgentId / 显式 [Melos] 前缀），
 * 其次工作区级可信绑定；绝不包含兄弟会话私有绑定，也不对裸 ABC-123 / BAOX-123 做文本猜测。
 */
function extractSessionIssueIdentifier(
  meta: MultiRepoMeta | undefined,
  ws: TaskFlowWorkspaceInput,
  agent: TaskFlowAgentInput,
  melosWatchBindings?: MelosWatchBindings,
): string | undefined {
  const fromAgentMeta = readSafeMetaIssueIdentifier(agent.metadata);
  if (fromAgentMeta) return fromAgentMeta;
  const fromAgentWatch = extractWatchStateMelosIdentifier(ws, [agent], melosWatchBindings, false);
  if (fromAgentWatch) return fromAgentWatch;
  const fromAgentPrefix = extractExplicitMelosPrefixIdentifier(ws, [agent], false);
  if (fromAgentPrefix) return fromAgentPrefix;

  const fromMultiRepoMeta = normalizeSafeIssueIdentifier(meta?.melosIssueIdentifier);
  if (fromMultiRepoMeta) return fromMultiRepoMeta;
  const fromWsMeta = readSafeMetaIssueIdentifier(ws.metadata);
  if (fromWsMeta) return fromWsMeta;
  const fromBadge = extractExternalBadgeMelosIdentifier(ws);
  if (fromBadge) return fromBadge;
  const fromWsWatch = extractWatchStateMelosIdentifier(ws, [], melosWatchBindings, true);
  if (fromWsWatch) return fromWsWatch;
  return extractExplicitMelosPrefixIdentifier(ws, [], true);
}

function extractIssueIdentifier(
  meta: MultiRepoMeta | undefined,
  ws: TaskFlowWorkspaceInput,
  agents: readonly TaskFlowAgentInput[],
  melosWatchBindings?: MelosWatchBindings,
  track: TaskTrack = "rd",
): string | undefined {
  const fromMultiRepoMeta = normalizeSafeIssueIdentifier(meta?.melosIssueIdentifier);
  if (fromMultiRepoMeta) return fromMultiRepoMeta;
  const fromWsMeta = readSafeMetaIssueIdentifier(ws.metadata);
  if (fromWsMeta) return fromWsMeta;
  for (const agent of agents) {
    const fromAgentMeta = readSafeMetaIssueIdentifier(agent.metadata);
    if (fromAgentMeta) return fromAgentMeta;
  }
  const fromBadge = extractExternalBadgeMelosIdentifier(ws);
  if (fromBadge) {
    return fromBadge;
  }
  const fromWatchState = extractWatchStateMelosIdentifier(ws, agents, melosWatchBindings);
  if (fromWatchState) {
    return fromWatchState;
  }
  if (track === "rd") {
    return extractHighConfidenceTextIssueIdentifier(ws, agents);
  }
  return extractExplicitMelosPrefixIdentifier(ws, agents);
}

function resolveSessionStatus(
  agent: TaskFlowAgentInput,
  track: TaskTrack,
): { readonly statusTone: TaskFlowStatusTone; readonly statusLabel: string } {
  if (agent.requiresAttention && agent.attentionReason === "permission") {
    return { statusTone: "danger", statusLabel: "待确认" };
  }
  if (agent.status === "error" || (agent.requiresAttention && agent.attentionReason === "error")) {
    return { statusTone: "danger", statusLabel: "异常" };
  }
  if (agent.requiresAttention && agent.attentionReason !== "finished") {
    return { statusTone: "warning", statusLabel: "待回复" };
  }
  if (agent.status === "running") {
    return { statusTone: "info", statusLabel: track === "daily" ? "回复中" : "运行中" };
  }
  if (agent.status === "initializing") {
    return { statusTone: "info", statusLabel: "启动中" };
  }
  if (agent.attentionReason === "finished") {
    return track === "daily"
      ? { statusTone: "muted", statusLabel: "已完成" }
      : { statusTone: "success", statusLabel: "已完成" };
  }
  if (agent.status === "closed") {
    return { statusTone: "muted", statusLabel: track === "daily" ? "已结束" : "已关闭" };
  }
  return { statusTone: "muted", statusLabel: track === "daily" ? "可续聊" : "空闲" };
}

function getAgentActivityMs(agent: TaskFlowAgentInput): number {
  return Math.max(parseTimestampMs(agent.lastActivityAt), parseTimestampMs(agent.createdAt));
}

function sessionSortWeight(row: TaskFlowSessionRow): number {
  if (row.isPrimary) return 0;
  if (row.statusTone === "danger") return 1;
  if (row.statusTone === "warning") return 2;
  if (row.statusTone === "info") return 3;
  if (row.statusTone === "success") return 4;
  return 5;
}

/**
 * 判断会话是否为子会话（与 sidebar-model 三级回退口径一致：parentAgentId / parentAgent.id / labels["paseo.parent-agent-id"]）。
 */
export function isTaskFlowSubagent(agent: TaskFlowAgentInput): boolean {
  return Boolean(
    agent.parentAgentId?.trim() ||
      agent.parentAgent?.id?.trim() ||
      agent.labels?.["paseo.parent-agent-id"]?.trim(),
  );
}

/**
 * 判断会话是否已归档（archivedAt 非空或元数据显式 archived=true）。
 */
export function isArchivedTaskFlowAgent(agent: TaskFlowAgentInput): boolean {
  if (typeof agent.archivedAt === "string" && agent.archivedAt.trim().length > 0) {
    return true;
  }
  return agent.metadata?.["archived"] === true;
}

/**
 * 任务流侧栏会话列表过滤规则：
 * - 隐藏后台与已归档会话；
 * - 隐藏已完成 / 已关闭的子会话（status="closed" 或 attentionReason="finished"，且不处于运行中/启动中/报错/待处理态）；
 * - 顶层主会话以及运行中/待审批/报错的活跃子会话保留展示。
 */
export function shouldShowAgentInTaskFlow(agent: TaskFlowAgentInput): boolean {
  if (agent.background) return false;
  if (isArchivedTaskFlowAgent(agent)) return false;
  if (!isTaskFlowSubagent(agent)) return true;
  if (
    agent.status === "running" ||
    agent.status === "initializing" ||
    agent.status === "error"
  ) {
    return true;
  }
  if (agent.requiresAttention && agent.attentionReason !== "finished") {
    return true;
  }
  return agent.status !== "closed" && agent.attentionReason !== "finished";
}

function buildSessionRows(
  visibleAgents: readonly TaskFlowAgentInput[],
  primaryAgentId: string | undefined,
): TaskFlowSessionRow[] {
  const activityById = new Map<string, number>();
  const rows: TaskFlowSessionRow[] = visibleAgents.map((agent) => {
    activityById.set(agent.id, getAgentActivityMs(agent));
    const { statusTone, statusLabel } = resolveSessionStatus(agent, "rd");
    const rawTitle = agent.title && !looksLikePathOnly(agent.title) ? agent.title : "";
    return {
      agentId: agent.id,
      hostId: agent.hostId,
      title: sanitizeTaskFlowText(rawTitle, 56) || "未命名会话",
      status: agent.status,
      statusTone,
      statusLabel,
      isPrimary: agent.id === primaryAgentId,
    };
  });

  rows.sort((a, b) => {
    const wa = sessionSortWeight(a);
    const wb = sessionSortWeight(b);
    if (wa !== wb) return wa - wb;
    const ta = activityById.get(a.agentId) ?? 0;
    const tb = activityById.get(b.agentId) ?? 0;
    if (ta !== tb) return tb - ta;
    return a.title.localeCompare(b.title);
  });

  return rows;
}

export function resolveDailyCategory(
  ws: TaskFlowWorkspaceInput,
  agent: TaskFlowAgentInput,
  title: string,
  isBot: boolean,
): DailyCategory {
  const rawAgent = readNormalizedMetaString(agent.metadata, DAILY_CATEGORY_META_KEY);
  if (rawAgent && VALID_DAILY_CATEGORIES.has(rawAgent as DailyCategory)) {
    return rawAgent as DailyCategory;
  }
  const rawWs = readNormalizedMetaString(ws.metadata, DAILY_CATEGORY_META_KEY);
  if (rawWs && VALID_DAILY_CATEGORIES.has(rawWs as DailyCategory)) {
    return rawWs as DailyCategory;
  }
  if (isBot) return "bot";
  if (DAILY_WEEKLY_REPORT_RE.test(title)) return "weekly_report";
  if (DAILY_WRITING_RE.test(title)) return "writing";
  if (DAILY_QUICK_ASK_RE.test(title)) return "quick_ask";
  return "general";
}

function resolveDailyBotName(
  ws: TaskFlowWorkspaceInput,
  agent: TaskFlowAgentInput,
  isBotWorkspace: boolean,
): string | undefined {
  const candidates: Array<unknown> = [
    ws.botName,
    agent.metadata?.["botName"],
    ws.metadata?.["botName"],
    isBotWorkspace ? ws.title : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || looksLikePathOnly(candidate)) continue;
    const cleaned = sanitizeTaskFlowText(candidate, 32);
    if (cleaned) return cleaned;
  }
  return undefined;
}

function pickPrimaryAgent(
  agents: readonly TaskFlowAgentInput[],
  meta: MultiRepoMeta | undefined,
): TaskFlowAgentInput | undefined {
  if (agents.length === 0) return undefined;
  const byId = new Map(agents.map((a) => [a.id, a]));

  // 1. 优先命中需要处理的异常/审批会话
  const attentionAgent = agents.find(
    (a) =>
      a.status === "error" ||
      (a.requiresAttention &&
        (a.attentionReason === "permission" || a.attentionReason === "error")),
  );
  if (attentionAgent) return attentionAgent;

  // 2. 规划态优先命中只读规划会话，就绪态优先命中开发 Lead 会话
  const phase = meta ? resolveWorkspacePlanningPhase(meta) : null;
  if (
    (phase === "planning" || phase === "proposal_ready" || phase === "failed") &&
    meta?.planningSession?.agentId
  ) {
    const planningAgent = byId.get(meta.planningSession.agentId);
    if (planningAgent) return planningAgent;
  }
  if (meta?.devLeadSession?.agentId) {
    const leadAgent = byId.get(meta.devLeadSession.agentId);
    if (leadAgent) return leadAgent;
  }
  if (meta?.planningSession?.agentId) {
    const planningAgent = byId.get(meta.planningSession.agentId);
    if (planningAgent) return planningAgent;
  }

  // 3. 优先命中运行中会话，其次最近活跃会话
  const running = agents.find((a) => a.status === "running" || a.status === "initializing");
  if (running) return running;

  return [...agents].sort((a, b) => getAgentActivityMs(b) - getAgentActivityMs(a))[0];
}

function resolveTaskTitle(
  ws: TaskFlowWorkspaceInput,
  meta: MultiRepoMeta | undefined,
  primaryAgent: TaskFlowAgentInput | undefined,
): string {
  const candidates: Array<string | null | undefined> = [
    meta?.pendingPlan?.summary,
    meta?.requirementContext?.requirementSummary,
    meta?.originalRequirementText,
    ws.title,
    primaryAgent?.title,
    ws.botName,
    ws.name,
  ];
  for (const candidate of candidates) {
    if (!candidate || looksLikePathOnly(candidate)) continue;
    const cleaned = sanitizeTaskFlowText(candidate, 72);
    if (cleaned) return cleaned;
  }
  const safeMetaIssueId = normalizeSafeIssueIdentifier(meta?.melosIssueIdentifier);
  return safeMetaIssueId ? `需求 ${safeMetaIssueId}` : "未命名需求";
}

function resolveUpdatedAtMs(
  ws: TaskFlowWorkspaceInput,
  meta: MultiRepoMeta | undefined,
  agents: readonly TaskFlowAgentInput[],
): number {
  let latest = Math.max(parseTimestampMs(ws.lastPromptAt), parseTimestampMs(ws.createdAt));
  if (meta) {
    latest = Math.max(
      latest,
      parseTimestampMs(meta.batchProgress?.updatedAt),
      parseTimestampMs(meta.pendingPlan?.updatedAt),
      parseTimestampMs(meta.requirementContext?.createdAt),
    );
  }
  for (const agent of agents) {
    latest = Math.max(latest, getAgentActivityMs(agent));
  }
  return latest;
}

interface ClassificationResult {
  readonly group: TaskFlowGroupKey;
  readonly urgencyRank: number;
  readonly statusText: string;
  readonly statusTone: TaskFlowStatusTone;
  readonly progressPercent?: number;
  readonly targetAction: TaskFlowTargetAction;
  readonly targetAgentId?: string;
}

function classifyWorkspaceTask(
  ws: TaskFlowWorkspaceInput,
  meta: MultiRepoMeta | undefined,
  agents: readonly TaskFlowAgentInput[],
  primaryAgent: TaskFlowAgentInput | undefined,
): ClassificationResult {
  const phase: WorkspacePlanningPhase | null = meta ? resolveWorkspacePlanningPhase(meta) : null;
  const visibleAgents = agents.filter((a) => !a.background);
  const runningCount = visibleAgents.filter(
    (a) => a.status === "running" || a.status === "initializing",
  ).length;
  const permissionAgent = visibleAgents.find(
    (a) => a.requiresAttention && a.attentionReason === "permission",
  );
  const errorAgent = visibleAgents.find(
    (a) => a.status === "error" || (a.requiresAttention && a.attentionReason === "error"),
  );
  const genericAttentionAgent = visibleAgents.find(
    (a) => a.requiresAttention && a.attentionReason !== "finished",
  );

  // 1. 等我处理（红）：阻断错误 / 待审批 / 建仓失败 / 提案待确认
  if (permissionAgent) {
    return {
      group: "needs_me",
      urgencyRank: 10,
      statusText: "权限待确认",
      statusTone: "danger",
      targetAction: "open_agent",
      targetAgentId: permissionAgent.id,
    };
  }

  if (errorAgent || ws.indicator === "failed") {
    return {
      group: "needs_me",
      urgencyRank: 20,
      statusText: "会话告警 · 需人工介入",
      statusTone: "danger",
      targetAction: errorAgent ? "open_agent" : primaryAgent ? "open_agent" : "open_workspace",
      targetAgentId: errorAgent?.id ?? primaryAgent?.id,
    };
  }

  if (
    phase === "failed" ||
    meta?.batchProgress?.status === "failed" ||
    meta?.planningSession?.status === "failed" ||
    meta?.devLeadSession?.status === "failed"
  ) {
    const isBatchFailed =
      meta?.batchProgress?.status === "failed" ||
      (phase === "failed" &&
        meta?.planningSession?.status !== "failed" &&
        meta?.devLeadSession?.status !== "failed");
    const failedReason = isBatchFailed
      ? "后台建仓失败 · 待重试"
      : meta?.devLeadSession?.status === "failed"
        ? "Lead 会话启动失败 · 待重试"
        : "规划会话启动失败 · 待重试";
    return {
      group: "needs_me",
      urgencyRank: 25,
      statusText: failedReason,
      statusTone: "danger",
      targetAction: meta ? "open_planning" : primaryAgent ? "open_agent" : "open_workspace",
      targetAgentId: primaryAgent?.id,
    };
  }

  // proposal_ready 智能路由：无论是否已有规划会话，优先直达 MRA-002 规划面板
  if (phase === "proposal_ready") {
    const selectedCount =
      meta?.pendingPlan?.repos.filter((r) => r.selected).length ??
      meta?.pendingPlan?.repos.length ??
      0;
    const repoHint = selectedCount > 0 ? `（${selectedCount} 仓）` : "";
    return {
      group: "needs_me",
      urgencyRank: 30,
      statusText: `选仓提案待确认${repoHint}`,
      statusTone: "warning",
      targetAction: "open_planning",
      targetAgentId: meta?.planningSession?.agentId ?? primaryAgent?.id,
    };
  }

  if (genericAttentionAgent || ws.indicator === "needs_input" || ws.indicator === "attention") {
    return {
      group: "needs_me",
      urgencyRank: 35,
      statusText: "等待你的回复或确认",
      statusTone: "danger",
      targetAction: genericAttentionAgent || primaryAgent ? "open_agent" : "open_workspace",
      targetAgentId: genericAttentionAgent?.id ?? primaryAgent?.id,
    };
  }

  // 2. AI 干活中（蓝）：后台建仓 / 创建会话 / 运行中会话
  if (phase === "provisioning" || meta?.batchProgress?.status === "running") {
    const total = Math.max(1, meta?.batchProgress?.total ?? 1);
    const completed = Math.min(total, Math.max(0, meta?.batchProgress?.completed ?? 0));
    const progressPercent = Math.round((completed / total) * 100);
    return {
      group: "ai_working",
      urgencyRank: 10,
      statusText: `后台装配中 · ${completed}/${total} 仓`,
      statusTone: "info",
      progressPercent,
      targetAction: primaryAgent ? "open_agent" : "open_planning",
      targetAgentId: primaryAgent?.id,
    };
  }

  if (
    meta?.planningSession?.status === "creating" ||
    meta?.devLeadSession?.status === "creating"
  ) {
    return {
      group: "ai_working",
      urgencyRank: 15,
      statusText:
        meta?.devLeadSession?.status === "creating"
          ? "正在启动开发 Lead 会话"
          : "正在启动 AI 规划会话",
      statusTone: "info",
      targetAction: primaryAgent ? "open_agent" : "open_planning",
      targetAgentId: primaryAgent?.id,
    };
  }

  if (runningCount > 0 || ws.indicator === "running") {
    const statusText =
      phase === "planning"
        ? "AI 只读预研分析中"
        : runningCount > 1
          ? `AI 运行中 · ${runningCount} 个会话`
          : "AI 后台运行中";
    return {
      group: "ai_working",
      urgencyRank: 20,
      statusText,
      statusTone: "info",
      targetAction: primaryAgent ? "open_agent" : "open_workspace",
      targetAgentId: primaryAgent?.id,
    };
  }

  // 3. 探索中（灰）：只读规划态或 0 仓 unlocked 纯讨论草稿
  if (phase === "planning") {
    return {
      group: "discussing",
      urgencyRank: 10,
      statusText: "只读规划讨论中 · 未建仓",
      statusTone: "muted",
      targetAction: primaryAgent ? "open_agent" : "open_planning",
      targetAgentId: meta?.planningSession?.agentId ?? primaryAgent?.id,
    };
  }

  if (meta && meta.planningSession?.status === "unlocked" && meta.repos.length === 0) {
    return {
      group: "discussing",
      urgencyRank: 20,
      statusText: "纯讨论 · 0 仓草稿",
      statusTone: "muted",
      targetAction: primaryAgent ? "open_agent" : "open_workspace",
      targetAgentId: meta.planningSession.agentId ?? primaryAgent?.id,
    };
  }

  // 4. 已交付（绿）：严格收紧仅接受真交付信号；普通 idle 绝不误标为已交付
  const repoCount = meta?.repos?.length ?? 0;
  const hasBatchCompleted = meta?.batchProgress?.status === "completed" && repoCount > 0;
  const hasFinishedSignal = visibleAgents.some((a) => a.attentionReason === "finished");
  const hasIndicatorDone = ws.indicator === "done";

  if (hasBatchCompleted || hasFinishedSignal || hasIndicatorDone) {
    const statusText = hasBatchCompleted
      ? `已就绪 · ${repoCount} 仓待验收`
      : hasFinishedSignal
        ? "阶段执行完成 · 待验收"
        : "已完成 · 待验收";
    return {
      group: "delivered",
      urgencyRank: 10,
      statusText,
      statusTone: "success",
      targetAction: primaryAgent ? "open_agent" : "open_workspace",
      targetAgentId: primaryAgent?.id,
    };
  }

  return {
    group: "discussing",
    urgencyRank: visibleAgents.length > 0 ? 25 : 30,
    statusText: visibleAgents.length > 0 ? "探索中 · 会话空闲" : "讨论草稿",
    statusTone: "muted",
    targetAction: primaryAgent ? "open_agent" : "open_workspace",
    targetAgentId: primaryAgent?.id,
  };
}

/**
 * 将外部任务源的 5 类标准状态映射至研发任务流分组、紧急度与色调：
 * - `todo` 且 `isMine` → `needs_me`；非本人 `todo` → `discussing`；
 * - `in_progress` → `ai_working`；
 * - `review` / `blocked` → `needs_me`；
 * - `other` → `discussing`。
 */
function classifyExternalTaskCategory(
  statusCategory: ExternalTaskStatusCategory,
  isMine: boolean,
): {
  readonly group: TaskFlowGroupKey;
  readonly urgencyRank: number;
  readonly statusTone: TaskFlowStatusTone;
} {
  switch (statusCategory) {
    case "blocked":
      return { group: "needs_me", urgencyRank: 28, statusTone: "danger" };
    case "review":
      return { group: "needs_me", urgencyRank: 40, statusTone: "warning" };
    case "todo":
      return isMine
        ? { group: "needs_me", urgencyRank: 45, statusTone: "warning" }
        : { group: "discussing", urgencyRank: 35, statusTone: "muted" };
    case "in_progress":
      return { group: "ai_working", urgencyRank: 30, statusTone: "info" };
    case "other":
    default:
      return { group: "discussing", urgencyRank: 40, statusTone: "muted" };
  }
}

/** 将外部任务源条目转换为统一 TaskFlowCard（零路径泄露，携带 externalSource 与 externalOpen）。 */
function mapExternalTaskToCard(item: ExternalTaskFeedItem): TaskFlowCard {
  const source = item.open.pluginId;
  const key = `external:${source}:${item.id}`;
  const { group, urgencyRank, statusTone } = classifyExternalTaskCategory(
    item.statusCategory,
    item.isMine,
  );
  const title = sanitizeTaskFlowText(item.title, 72) || item.id;
  const statusText = sanitizeTaskFlowText(item.status, 64) || "进行中";
  const rightTag = sanitizeTaskFlowText(item.projectKey, 32) || item.id;
  const updatedAtMs = parseTimestampMs(item.updatedAt);

  return {
    key,
    workspaceId: key,
    hostId: `external:${source}`,
    group,
    urgencyRank,
    title,
    statusText,
    statusTone,
    rightTag,
    issueIdentifier: item.id,
    updatedAtMs,
    targetAction: "external_open",
    externalSource: source,
    externalOpen: item.open,
    sessions: [],
  };
}

function sanitizeTaskFlowCwdConflict(conflict: TaskFlowCwdConflictInput): TaskFlowCwdConflict {
  const peers: TaskFlowCwdConflictPeer[] = conflict.peers.map((peer) => ({
    id: peer.id,
    title: sanitizeTaskFlowText(peer.title, 64) || "会话",
    status: peer.status,
    workspaceId: peer.workspaceId,
  }));
  const workspaceCount =
    conflict.workspaceIds && conflict.workspaceIds.length > 0
      ? conflict.workspaceIds.length
      : new Set(peers.map((peer) => peer.workspaceId)).size;
  const visiblePeers = peers.slice(0, 4);
  const detailLines = [
    `共享目录（共 ${conflict.peerCount} 个会话，${workspaceCount} 个工作区）：`,
    ...visiblePeers.map((peer) => `• ${peer.title}（${peer.status}）`),
    ...(conflict.peerCount > 4 ? [`…等共 ${conflict.peerCount} 个会话`] : []),
    "建议新建 worktree 隔离开发，避免同目录并发覆盖",
  ];
  return {
    severity: conflict.severity,
    peerCount: conflict.peerCount,
    writerCount: conflict.writerCount,
    runningCount: conflict.runningCount,
    crossWorkspace: conflict.crossWorkspace,
    peers,
    summaryLabel: sanitizeTaskFlowText(conflict.summaryLabel, 48) || `同目录并发 ${conflict.peerCount}`,
    detailText: detailLines.join("\n"),
  };
}

/**
 * 纯函数：将工作区、多仓规划态与关联会话按双轨契约分流为 `dailyItems` 与 4 组 `rdGroups`，
 * 严格收紧「已交付」、拆分 3 天自动降温项、保留完整多会话列表，并精确统计未入流纯空底层目录数。
 */
export function buildTaskFlowModel({
  assistantAgentKeys,
  workspaces,
  agentsByWorkspaceKey,
  multiRepoByWorkspaceKey,
  chatWorkspaceKeys,
  botsWorkspaceKeys,
  managedBotDirs,
  melosWatchBindings,
  externalTasks,
  cwdConflictByWorkspaceKey,
  nowMs = Date.now(),
}: BuildTaskFlowModelInput): TaskFlowModel {
  const dailyItems: TaskFlowDailyItem[] = [];
  const buckets: Record<TaskFlowGroupKey, TaskFlowCard[]> = {
    needs_me: [],
    ai_working: [],
    delivered: [],
    discussing: [],
  };

  let hiddenWorkspaceCount = 0;

  for (const ws of workspaces) {
    if (ws.archivingAt) continue;

    const wsKey = makeScopedKey(ws.hostId, ws.id);
    const isChatEntry = chatWorkspaceKeys?.has(wsKey) ?? false;
    const isBotsEntry = botsWorkspaceKeys?.has(wsKey) ?? false;
    if (ws.background && !isManagedBotBackgroundWorkspace(ws, managedBotDirs, isBotsEntry)) {
      continue;
    }

    const rawCwdConflict = cwdConflictByWorkspaceKey?.get(wsKey);
    const cwdConflict = rawCwdConflict ? sanitizeTaskFlowCwdConflict(rawCwdConflict) : undefined;
    const meta = multiRepoByWorkspaceKey.get(wsKey);
    const workspaceAgents = (agentsByWorkspaceKey.get(wsKey) ?? []).filter(
      (a) => !a.background && !isArchivedTaskFlowAgent(a),
    );
    // 助理只进入可检索的会话索引，不生成研发卡，也不改变同一工作区的研发归类。
    const rawVisibleAgents = workspaceAgents.filter(agent => {
      if (!assistantAgentKeys?.has(makeScopedKey(agent.hostId, agent.id))) return true;
      const updatedAtMs = getAgentActivityMs(agent);
      const title = sanitizeTaskFlowText(agent.title ?? "", 72) || "助理会话";
      dailyItems.push({
        key: `${wsKey}:${agent.id}`, workspaceId: ws.id, hostId: ws.hostId, agentId: agent.id,
        title, status: agent.status, dailyCategory: resolveDailyCategory(ws, agent, title, false),
        issueIdentifier: extractSessionIssueIdentifier(meta, ws, agent, melosWatchBindings),
        ...resolveSessionStatus(agent, "daily"), updatedAtMs, relativeTime: formatRelativeTaskTime(updatedAtMs, nowMs),
      });
      return false;
    });
    if (!meta && workspaceAgents.length && !rawVisibleAgents.length) continue;
    const displayAgents = rawVisibleAgents.filter(shouldShowAgentInTaskFlow);

    const isConversation = isConversationWorkspace(
      ws,
      meta,
      rawVisibleAgents,
      isChatEntry,
      isBotsEntry,
      managedBotDirs,
    );
    const track = isConversation
      ? null
      : classifySidebarTaskTrack({
          workspace: ws,
          meta,
          agents: rawVisibleAgents,
          isChatEntry,
          isBotsEntry,
          managedBotDirs,
          melosWatchBindings,
        });

    if (isConversation || track === "daily") {
      if (displayAgents.length === 0) {
        if (!ws.background) {
          hiddenWorkspaceCount += 1;
        }
        continue;
      }
      const isBotWorkspace = hasBotIdentity(ws, rawVisibleAgents, isBotsEntry, managedBotDirs);
      for (const agent of displayAgents) {
        const sessionTrack: TaskTrack = isConversation
          ? classifyConversationSessionTrack(ws, agent, melosWatchBindings)
          : "daily";
        const issueIdentifier = extractSessionIssueIdentifier(meta, ws, agent, melosWatchBindings);
        const updatedAtMs =
          getAgentActivityMs(agent) ||
          Math.max(parseTimestampMs(ws.lastPromptAt), parseTimestampMs(ws.createdAt));

        if (sessionTrack === "daily") {
          const rawTitle =
            agent.title && !looksLikePathOnly(agent.title)
              ? agent.title
              : ws.title && !looksLikePathOnly(ws.title)
                ? ws.title
                : "";
          const baseTitle = sanitizeTaskFlowText(rawTitle, 72) || "新对话";
          const title = issueIdentifier
            ? stripLeadingIssueIdentifier(baseTitle, issueIdentifier)
            : baseTitle;
          const dailyCategory = resolveDailyCategory(ws, agent, title, isBotWorkspace);
          const botName = resolveDailyBotName(ws, agent, isBotWorkspace);
          const { statusTone, statusLabel } = resolveSessionStatus(agent, "daily");
          dailyItems.push({
            key: `${wsKey}:${agent.id}`,
            workspaceId: ws.id,
            hostId: ws.hostId,
            agentId: agent.id,
            title,
            dailyCategory,
            ...(botName ? { botName } : {}),
            ...(issueIdentifier ? { issueIdentifier } : {}),
            status: agent.status,
            statusTone,
            statusLabel,
            relativeTime: formatRelativeTaskTime(updatedAtMs, nowMs),
            updatedAtMs,
          });
          continue;
        }

        // Bot/自由对话工作区内的研发会话各自独立成卡；清零聚合 ws.indicator 防兄弟状态串染
        const classified = classifyWorkspaceTask(
          { ...ws, indicator: null },
          undefined,
          [agent],
          agent,
        );
        const rawAgentTitle =
          agent.title && !looksLikePathOnly(agent.title)
            ? sanitizeTaskFlowText(agent.title, 72)
            : "";
        const fallbackTitle = isBotWorkspace
          ? resolveDailyBotName(ws, agent, true)
          : ws.title && !looksLikePathOnly(ws.title)
            ? sanitizeTaskFlowText(ws.title, 72)
            : undefined;
        const rawCardTitle =
          rawAgentTitle ||
          fallbackTitle ||
          (issueIdentifier ? `需求 ${issueIdentifier}` : "未命名会话");
        const sessions = buildSessionRows([agent], agent.id);
        const rightTag =
          classified.progressPercent !== undefined
            ? `${classified.progressPercent}%`
            : issueIdentifier || formatRelativeTaskTime(updatedAtMs, nowMs);
        const title =
          issueIdentifier && rightTag === issueIdentifier
            ? stripLeadingIssueIdentifier(rawCardTitle, issueIdentifier)
            : rawCardTitle;

        buckets[classified.group].push({
          key: `${wsKey}:${agent.id}`,
          workspaceId: ws.id,
          hostId: ws.hostId,
          group: classified.group,
          urgencyRank: classified.urgencyRank,
          title,
          statusText: sanitizeTaskFlowText(classified.statusText, 64) || "进行中",
          statusTone: classified.statusTone,
          rightTag,
          ...(classified.progressPercent !== undefined
            ? { progressPercent: classified.progressPercent }
            : {}),
          ...(issueIdentifier ? { issueIdentifier } : {}),
          updatedAtMs,
          targetAction: "open_agent",
          targetAgentId: agent.id,
          ...(cwdConflict ? { cwdConflict } : {}),
          sessions,
        });
      }
      continue;
    }

    // 子会话过滤与 Melos 绑定识别并存：展示使用 displayAgents，绑定仍检查 rawVisibleAgents。
    if (!meta && displayAgents.length === 0) {
      if (!ws.background) {
        hiddenWorkspaceCount += 1;
      }
      continue;
    }

    const primaryAgent = pickPrimaryAgent(displayAgents, meta);
    const issueIdentifier = extractIssueIdentifier(meta, ws, rawVisibleAgents, melosWatchBindings, track ?? "rd");
    const updatedAtMs = resolveUpdatedAtMs(ws, meta, displayAgents);
    const classified = classifyWorkspaceTask(ws, meta, displayAgents, primaryAgent);
    const rawCardTitle = resolveTaskTitle(ws, meta, primaryAgent);
    const sessions = buildSessionRows(displayAgents, primaryAgent?.id);

    const rightTag =
      classified.progressPercent !== undefined
        ? `${classified.progressPercent}%`
        : issueIdentifier || formatRelativeTaskTime(updatedAtMs, nowMs);
    const title =
      issueIdentifier && rightTag === issueIdentifier
        ? stripLeadingIssueIdentifier(rawCardTitle, issueIdentifier)
        : rawCardTitle;

    buckets[classified.group].push({
      key: wsKey,
      workspaceId: ws.id,
      hostId: ws.hostId,
      group: classified.group,
      urgencyRank: classified.urgencyRank,
      title,
      statusText: sanitizeTaskFlowText(classified.statusText, 64) || "进行中",
      statusTone: classified.statusTone,
      rightTag,
      ...(classified.progressPercent !== undefined
        ? { progressPercent: classified.progressPercent }
        : {}),
      ...(issueIdentifier ? { issueIdentifier } : {}),
      updatedAtMs,
      targetAction: classified.targetAction,
      ...(classified.targetAgentId ? { targetAgentId: classified.targetAgentId } : {}),
      ...(cwdConflict ? { cwdConflict } : {}),
      sessions,
    });
  }

  // 外部任务先按全部本地卡收集的单号全局去重，再按外部 key 去重；保留本地导航，且不影响无绑定外部任务。
  if (externalTasks && externalTasks.length > 0) {
    const seenExternalKeys = new Set<string>();
    const localIssueIdentifiers = new Set(
      Object.values(buckets)
        .flatMap((cards) => cards)
        .map((card) => card.issueIdentifier?.trim().toUpperCase())
        .filter((issue): issue is string => Boolean(issue)),
    );
    for (const item of externalTasks) {
      if (!item || !item.id || !item.open?.pluginId) continue;
      if (localIssueIdentifiers.has(item.id.trim().toUpperCase())) continue;
      const card = mapExternalTaskToCard(item);
      if (seenExternalKeys.has(card.key)) continue;
      seenExternalKeys.add(card.key);
      buckets[card.group].push(card);
    }
  }

  dailyItems.sort((a, b) => {
    if (a.updatedAtMs !== b.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
    return a.title.localeCompare(b.title);
  });

  for (const groupKey of Object.keys(buckets) as TaskFlowGroupKey[]) {
    buckets[groupKey].sort((a, b) => {
      if (a.urgencyRank !== b.urgencyRank) return a.urgencyRank - b.urgencyRank;
      if (a.updatedAtMs !== b.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
      return a.title.localeCompare(b.title);
    });
  }

  const groups: TaskFlowGroup[] = GROUP_META.map((def) => {
    const allCards = buckets[def.key];
    if (def.key !== "delivered") {
      return {
        key: def.key,
        label: def.label,
        hint: def.hint,
        tone: def.tone,
        items: allCards,
        cooledItems: [],
        cooledCount: 0,
      };
    }
    const recentItems: TaskFlowCard[] = [];
    const cooledItems: TaskFlowCard[] = [];
    for (const card of allCards) {
      if (card.updatedAtMs > 0 && nowMs - card.updatedAtMs > DELIVERED_COOL_AFTER_MS) {
        cooledItems.push(card);
      } else {
        recentItems.push(card);
      }
    }
    return {
      key: def.key,
      label: def.label,
      hint: def.hint,
      tone: def.tone,
      items: recentItems,
      cooledItems,
      cooledCount: cooledItems.length,
    };
  });

  const totalTasks =
    buckets.needs_me.length +
    buckets.ai_working.length +
    buckets.delivered.length +
    buckets.discussing.length;

  return {
    dailyItems,
    groups,
    rdGroups: groups,
    totalDailyItems: dailyItems.length,
    totalTasks,
    hiddenWorkspaceCount,
  };
}

function matchesNeedle(fields: ReadonlyArray<string | undefined>, needle: string): boolean {
  return fields.some((field) => field && field.toLowerCase().includes(needle));
}

function cardMatchesNeedle(card: TaskFlowCard, needle: string): boolean {
  if (
    matchesNeedle(
      [card.title, card.issueIdentifier, card.statusText, card.rightTag, card.externalSource],
      needle,
    )
  ) {
    return true;
  }
  return card.sessions.some((s) => matchesNeedle([s.title, s.statusLabel], needle));
}

/**
 * 判断任务流研发卡是否为 per-session 独立卡（`host:workspace:agent`）。
 */
export function isPerSessionTaskFlowCard(
  card: Pick<TaskFlowCard, "key" | "hostId" | "workspaceId" | "targetAction" | "targetAgentId">,
): card is Pick<TaskFlowCard, "key" | "hostId" | "workspaceId" | "targetAction"> & {
  readonly targetAgentId: string;
} {
  return (
    card.targetAction === "open_agent" &&
    Boolean(card.targetAgentId) &&
    card.key === `${makeScopedKey(card.hostId, card.workspaceId)}:${card.targetAgentId}`
  );
}

/**
 * 判断任务流研发卡是否命中当前选中态：
 * - per-session 独立卡比较 `activeAgentKey === makeScopedKey(card.hostId, card.targetAgentId)`；
 * - 普通工作区卡比较 `activeWorkspaceKey === card.key`。
 */
export function isTaskFlowCardSelected(
  card: Pick<TaskFlowCard, "key" | "hostId" | "workspaceId" | "targetAction" | "targetAgentId">,
  activeWorkspaceKey: string | null,
  activeAgentKey: string | null = null,
): boolean {
  if (isPerSessionTaskFlowCard(card)) {
    return activeAgentKey === makeScopedKey(card.hostId, card.targetAgentId);
  }
  return activeWorkspaceKey === card.key;
}

/**
 * 纯函数实时过滤：按标题 / 单号 / 状态文案 / Bot 名 / 子会话标题过滤双轨模型。
 */
export function filterTaskFlowModel(model: TaskFlowModel, query: string): TaskFlowModel {
  const needle = query.trim().toLowerCase();
  if (!needle) return model;

  const dailyItems = model.dailyItems.filter((item) =>
    matchesNeedle(
      [
        item.title,
        item.botName,
        item.issueIdentifier,
        item.statusLabel,
        item.dailyCategory,
        item.relativeTime,
      ],
      needle,
    ),
  );

  let totalTasks = 0;
  const groups: TaskFlowGroup[] = model.groups.map((group) => {
    const items = group.items.filter((card) => cardMatchesNeedle(card, needle));
    const cooledItems = group.cooledItems.filter((card) => cardMatchesNeedle(card, needle));
    totalTasks += items.length + cooledItems.length;
    return {
      ...group,
      items,
      cooledItems,
      cooledCount: cooledItems.length,
    };
  });

  return {
    dailyItems,
    groups,
    rdGroups: groups,
    totalDailyItems: dailyItems.length,
    totalTasks,
    hiddenWorkspaceCount: model.hiddenWorkspaceCount,
  };
}

export type DchatTwinAiDraftStatus = "idle" | "generating" | "ready" | "failed";

/**
 * Work Hub D-Chat 数字分身跨插件只读摘要条目（对应 SPEC §2.1 `sidebar-summary.json`）。
 * 纯数据结构，供服务端读取器、RPC 契约与 V2 任务流侧栏共享。
 */
export interface DchatTwinSummaryUrgentItem {
  readonly id: string;
  readonly title: string;
  readonly senderName: string;
  readonly channelType: "dm" | "group";
  readonly kind: string;
  readonly level: "L0" | "L1" | "L2";
  readonly linkedIssueIdentifier?: string;
  readonly displayRef?: string;
  readonly aiDraftStatus?: DchatTwinAiDraftStatus;
  readonly aiSummary?: string;
  readonly updatedAt: string;
}

/**
 * 归一化后的 D-Chat 数字分身侧栏摘要（含 TTL 过期标记 `stale` 与可选 V0.4 扩展字段）。
 */
export interface DchatTwinSidebarSummary {
  readonly personalScope?:"dchat-local";
  readonly verified?:boolean;
  readonly lastApprovalAt?:string;
  readonly lastReceiveAt?:string;
  readonly version: 1;
  readonly updatedAt: string;
  readonly stale: boolean;
  readonly listening: boolean;
  readonly dmEnabled: boolean;
  readonly whitelistGroupCount: number;
  readonly pendingCount: number;
  readonly urgentApprovalCount: number;
  readonly autoHandledTodayCount: number;
  readonly archivedCount?: number;
  readonly windowDays?: number;
  readonly botBoundLabel?: string;
  readonly aiAutoDraftEnabled?: boolean;
  readonly urgentItems: readonly DchatTwinSummaryUrgentItem[];
}

/** D-Chat 数字分身条目 ID 最大长度与安全字符集（兼容 5 平台真实 ID，拦截控制字符/空白/引号/</>/\）。 */
export const MAX_DCHAT_ITEM_ID_LENGTH = 256;
export const SAFE_DCHAT_ITEM_ID_RE = /^[A-Za-z0-9._:/?=&+%@,-]{1,256}$/;

/** 跨插件同 renderer 窗口直达 D-Chat 分身收件箱的一次性意图槽与事件名（10s TTL，消费即删）。 */
export const DCHAT_TWIN_PENDING_NAV_KEY = "__paseoDchatTwinPendingNav" as const;
export const DCHAT_TWIN_NAV_EVENT_NAME = "paseo:dchat-twin-nav" as const;
export const DCHAT_TWIN_PENDING_NAV_TTL_MS = 10_000;

export interface PendingDchatTwinNavIntent {
  readonly track: "dchat";
  readonly dchatItemId?: string;
  readonly createdAt: number;
}

/**
 * 从审批条目 ID 中安全提取用于卡片区分的单号/标识（绝不暴露原始路径、token 或 query）。
 * 针对 Apollo `/conf/<a/b/c>/<configId>/publish/<publishId>` 优先取 configId，避免多条同 publishId 撞号。
 */
export function extractDchatUrgentDisplayRef(
  item: Pick<DchatTwinSummaryUrgentItem, "id">,
): string | null {
  const id = item.id.trim();
  if (!id.startsWith("approver:")) return null;
  const apolloMatch = /^approver:apollo:\/conf\/\d+\/\d+\/\d+\/(\d+)(?:[/?:]|$)/.exec(id);
  if (apolloMatch?.[1]) return `#${apolloMatch[1]}`;
  const rdsMatch = /^approver:rds:[^:]+:[^:]+:(\d+)(?:[/?:]|$)/.exec(id);
  if (rdsMatch?.[1]) return `#${rdsMatch[1]}`;
  const platformNumMatch = /^approver:(?:oe_cr|odin_approve|odin_dc):(\d+)(?:[/?:]|$)/.exec(id);
  if (platformNumMatch?.[1]) return `#${platformNumMatch[1]}`;
  const tailNumMatch = /:(\d{3,12})$/.exec(id);
  return tailNumMatch?.[1] ? `#${tailNumMatch[1]}` : null;
}

/**
 * 格式化 D-Chat 数字分身预览项相对时间（如 `44分钟前` / `2天前`）。
 */
export function formatDchatRelativeTime(
  updatedAtIso: string | null | undefined,
  nowMs = Date.now(),
): string {
  const updatedAtMs = parseTimestampMs(updatedAtIso);
  if (updatedAtMs <= 0) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - updatedAtMs) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay}天前`;
  return `${Math.floor(diffDay / 30)}个月前`;
}

/**
 * 按任务流搜索关键词过滤 D-Chat 高优待拍板条目（空查询原样返回）。
 */
export function filterDchatTwinUrgentItems(
  items: readonly DchatTwinSummaryUrgentItem[],
  query: string,
): readonly DchatTwinSummaryUrgentItem[] {
  const needle = query.trim().toLowerCase();
  const unique = [...new Map(items.map(item => [item.id, item])).values()];
  if (!needle) return unique;
  return unique.filter((item) =>
    matchesNeedle(
      [
        item.title,
        item.senderName,
        item.linkedIssueIdentifier,
        item.id,
        item.displayRef,
        item.aiSummary,
        extractDchatUrgentDisplayRef(item) ?? undefined,
        item.level,
        item.kind,
        "dchat",
      ],
      needle,
    ),
  );
}

/**
 * 构造打开 Work Hub D-Chat 分身收件箱的标准屏幕参数（严格校验 ID 安全字符集与长度）。
 */
export function buildDchatTwinScreenParams(dchatItemId?: string): Record<string, string> {
  const params: Record<string, string> = {
    tab: "tasks",
    track: "dchat",
  };
  const cleanId = dchatItemId?.trim();
  if (cleanId && SAFE_DCHAT_ITEM_ID_RE.test(cleanId)) {
    params.dchatItemId = cleanId;
  }
  return params;
}

/**
 * 写入跨插件一次性 D-Chat 跳转意图（仅限同 renderer 窗口的 globalThis 属性，消费即删）。
 */
export function writePendingDchatTwinNav(
  hostGlobal: Record<string, unknown>,
  dchatItemId?: string,
  nowMs = Date.now(),
): void {
  const cleanId = dchatItemId?.trim();
  const safeId = cleanId && SAFE_DCHAT_ITEM_ID_RE.test(cleanId) ? cleanId : undefined;
  const intent: PendingDchatTwinNavIntent = {
    track: "dchat",
    ...(safeId ? { dchatItemId: safeId } : {}),
    createdAt: nowMs,
  };
  hostGlobal[DCHAT_TWIN_PENDING_NAV_KEY] = intent;
}

/**
 * 清除未送达的跨插件 D-Chat 跳转意图，防止后续手动打开 Work Hub 时误跳。
 */
export function clearPendingDchatTwinNav(hostGlobal: Record<string, unknown>): void {
  delete hostGlobal[DCHAT_TWIN_PENDING_NAV_KEY];
}

/**
 * 向同 renderer 窗口派发 D-Chat 直达意图事件（已挂载的 `melos-board` 可即时消费切轨）。
 */
export function dispatchDchatTwinNavEvent(hostGlobal: {
  readonly dispatchEvent?: (event: unknown) => boolean;
  readonly Event?: new (type: string) => unknown;
}): void {
  if (typeof hostGlobal.dispatchEvent !== "function" || typeof hostGlobal.Event !== "function") {
    return;
  }
  hostGlobal.dispatchEvent(new hostGlobal.Event(DCHAT_TWIN_NAV_EVENT_NAME));
}

/**
 * 基于当前宿主 Web pathname（须含 `/h/<hostId>` 前缀）生成直达 Work Hub D-Chat 轨道的 URL。
 * Paseo 宿主模块 2769 `pluginScreenParamsFromRoute` 强制要求 query 参数携带 `param.` 前缀，
 * 并附 `param.navSeq` 确保重复点击同一条目也能触发路由与参数消费。
 * 无法识别 host 前缀时返回 null，交由调用方降级点击左侧 Work Hub 导航项打开主屏。
 */
export function buildDchatTwinSurfaceUrl(
  pathname: string | null | undefined,
  dchatItemId?: string,
  navSeq?: number,
): string | null {
  if (!pathname) return null;
  const hostPrefixMatch = /^(\/h\/[^/?#]+)/.exec(pathname.trim());
  if (!hostPrefixMatch) return null;
  const params = buildDchatTwinScreenParams(dchatItemId);
  const seq =
    typeof navSeq === "number" && Number.isFinite(navSeq) ? Math.trunc(navSeq) : Date.now();
  const queryParts = Object.entries({ ...params, navSeq: String(seq) }).map(
    ([key, value]) => `param.${encodeURIComponent(key)}=${encodeURIComponent(value)}`,
  );
  return `${hostPrefixMatch[1]}/plugin/melos-hub/surface/melos-board?${queryParts.join("&")}`;
}

/**
 * 构造供宿主 `openExternalUrl` 跨插件直达 Work Hub D-Chat 轨道的 `paseo://` 深链。
 * 无有效 `hostId` 或含非法路径/空白分隔符时返回 null，绝不拼装不安全深链。
 */
export function buildDchatTwinExternalUrl(
  hostId: string | null | undefined,
  dchatItemId?: string,
  navSeq?: number,
): string | null {
  const cleanHostId = typeof hostId === "string" ? hostId.trim() : "";
  if (!cleanHostId || /[\s/?#\0]/.test(cleanHostId)) return null;
  const surfaceUrl = buildDchatTwinSurfaceUrl(
    `/h/${encodeURIComponent(cleanHostId)}`,
    dchatItemId,
    navSeq,
  );
  return surfaceUrl ? `paseo:/${surfaceUrl}` : null;
}
