import {
  resolveWorkspacePlanningPhase,
  type MultiRepoMeta,
  type WorkspacePlanningPhase,
} from "./schema";

export type TaskFlowGroupKey = "needs_me" | "ai_working" | "delivered" | "discussing";

export type TaskFlowStatusTone = "danger" | "warning" | "info" | "success" | "muted";

export type TaskFlowTargetAction = "open_agent" | "open_planning" | "open_workspace";

/**
 * 任务流归类所需的最小工作区输入快照（纯数据，不依赖 React Native 或 Node 运行时）。
 */
export interface TaskFlowWorkspaceInput {
  readonly id: string;
  readonly hostId: string;
  readonly name: string;
  readonly title?: string | null;
  readonly indicator?: "needs_input" | "failed" | "running" | "attention" | "done" | null;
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
  readonly labels?: Readonly<Record<string, string>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly createdAt?: string | null;
  readonly lastActivityAt?: string | null;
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
}

export interface TaskFlowGroup {
  readonly key: TaskFlowGroupKey;
  readonly label: string;
  readonly hint: string;
  readonly tone: TaskFlowStatusTone;
  readonly items: readonly TaskFlowCard[];
}

export interface TaskFlowModel {
  readonly groups: readonly TaskFlowGroup[];
  readonly totalTasks: number;
  readonly hiddenWorkspaceCount: number;
}

export interface BuildTaskFlowModelInput {
  readonly workspaces: readonly TaskFlowWorkspaceInput[];
  readonly agentsByWorkspaceKey: ReadonlyMap<string, readonly TaskFlowAgentInput[]>;
  readonly multiRepoByWorkspaceKey: ReadonlyMap<string, MultiRepoMeta>;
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
  { key: "discussing", label: "讨论中", hint: "只读规划 / 草稿", tone: "muted" },
];

function makeScopedKey(hostId: string, id: string): string {
  return `${encodeURIComponent(hostId)}:${id}`;
}

function parseTimestampMs(raw?: string | null): number {
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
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
    // 剔除 Unix 绝对路径与常见 worktree 路径片段
    .replace(/(?:^|[\s([{"'`])(?:~|\/(?:Users|home|var|tmp|private|opt|srv|etc|Volumes|Workspace|workspace))\/[^\s)\]}"'`,;]+/g, " ")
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

function extractIssueIdentifier(
  meta: MultiRepoMeta | undefined,
  agents: readonly TaskFlowAgentInput[],
): string | undefined {
  if (meta?.melosIssueIdentifier?.trim()) {
    return sanitizeTaskFlowText(meta.melosIssueIdentifier, 32) || undefined;
  }
  for (const agent of agents) {
    const fromMeta = agent.metadata?.["melos.issueIdentifier"];
    if (typeof fromMeta === "string" && fromMeta.trim()) {
      return sanitizeTaskFlowText(fromMeta, 32) || undefined;
    }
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
      (a.requiresAttention && (a.attentionReason === "permission" || a.attentionReason === "error")),
  );
  if (attentionAgent) return attentionAgent;

  // 2. 规划态优先命中只读规划会话，就绪态优先命中开发 Lead 会话
  const phase = meta ? resolveWorkspacePlanningPhase(meta) : null;
  if ((phase === "planning" || phase === "proposal_ready" || phase === "failed") && meta?.planningSession?.agentId) {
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

  return [...agents].sort(
    (a, b) =>
      Math.max(parseTimestampMs(b.lastActivityAt), parseTimestampMs(b.createdAt)) -
      Math.max(parseTimestampMs(a.lastActivityAt), parseTimestampMs(a.createdAt)),
  )[0];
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
    ws.name,
  ];
  for (const candidate of candidates) {
    if (!candidate || looksLikePathOnly(candidate)) continue;
    const cleaned = sanitizeTaskFlowText(candidate, 72);
    if (cleaned) return cleaned;
  }
  return meta?.melosIssueIdentifier ? `需求 ${meta.melosIssueIdentifier}` : "未命名需求";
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
    latest = Math.max(
      latest,
      parseTimestampMs(agent.lastActivityAt),
      parseTimestampMs(agent.createdAt),
    );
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
      statusText: "等待权限审批 · 需拍板",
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
    const failedReason =
      phase === "failed" || meta?.batchProgress?.status === "failed"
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

  if (phase === "proposal_ready") {
    const selectedCount =
      meta?.pendingPlan?.repos.filter((r) => r.selected).length ?? meta?.pendingPlan?.repos.length ?? 0;
    const repoHint = selectedCount > 0 ? `（${selectedCount} 仓）` : "";
    return {
      group: "needs_me",
      urgencyRank: 30,
      statusText: `选仓提案待确认${repoHint}`,
      statusTone: "warning",
      targetAction: primaryAgent ? "open_agent" : "open_planning",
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

  if (meta?.planningSession?.status === "creating" || meta?.devLeadSession?.status === "creating") {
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

  // 3. 讨论中（灰）：只读规划态或 0 仓 unlocked 纯讨论草稿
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

  // 4. 已交付（绿）：已就绪/完成且无阻塞态的交付项
  const isFinished =
    phase === "ready" ||
    meta?.batchProgress?.status === "completed" ||
    ws.indicator === "done" ||
    visibleAgents.some((a) => a.attentionReason === "finished" || a.status === "idle" || a.status === "closed");

  if (isFinished && (visibleAgents.length > 0 || (meta && meta.repos.length > 0))) {
    const repoCount = meta?.repos.length ?? 0;
    const statusText =
      meta?.batchProgress?.status === "completed" && repoCount > 0
        ? `已就绪 · ${repoCount} 仓待验收`
        : visibleAgents.some((a) => a.attentionReason === "finished")
          ? "阶段执行完成 · 待验收"
          : "已就绪 · 无阻塞";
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
    urgencyRank: 30,
    statusText: "讨论草稿",
    statusTone: "muted",
    targetAction: primaryAgent ? "open_agent" : "open_workspace",
    targetAgentId: primaryAgent?.id,
  };
}

/**
 * 纯函数：将工作区、多仓规划态与关联会话归类到 4 组任务流并排序，同时统计被折叠隐藏的底层工作区数。
 */
export function buildTaskFlowModel({
  workspaces,
  agentsByWorkspaceKey,
  multiRepoByWorkspaceKey,
  nowMs = Date.now(),
}: BuildTaskFlowModelInput): TaskFlowModel {
  const buckets: Record<TaskFlowGroupKey, TaskFlowCard[]> = {
    needs_me: [],
    ai_working: [],
    delivered: [],
    discussing: [],
  };

  let visibleWorkspaceCount = 0;

  for (const ws of workspaces) {
    if (ws.background || ws.archivingAt) continue;
    visibleWorkspaceCount += 1;

    const wsKey = makeScopedKey(ws.hostId, ws.id);
    const meta = multiRepoByWorkspaceKey.get(wsKey);
    const agents = (agentsByWorkspaceKey.get(wsKey) ?? []).filter((a) => !a.background);

    // 既无多仓规划态也无活跃会话的纯空底层工作区不污染任务流，但计入 hiddenWorkspaceCount
    if (!meta && agents.length === 0) {
      continue;
    }

    const primaryAgent = pickPrimaryAgent(agents, meta);
    const issueIdentifier = extractIssueIdentifier(meta, agents);
    const updatedAtMs = resolveUpdatedAtMs(ws, meta, agents);
    const classified = classifyWorkspaceTask(ws, meta, agents, primaryAgent);
    const title = resolveTaskTitle(ws, meta, primaryAgent);

    const rightTag =
      classified.progressPercent !== undefined
        ? `${classified.progressPercent}%`
        : issueIdentifier || formatRelativeTaskTime(updatedAtMs, nowMs);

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
      ...(classified.progressPercent !== undefined ? { progressPercent: classified.progressPercent } : {}),
      ...(issueIdentifier ? { issueIdentifier } : {}),
      updatedAtMs,
      targetAction: classified.targetAction,
      ...(classified.targetAgentId ? { targetAgentId: classified.targetAgentId } : {}),
    });
  }

  for (const groupKey of Object.keys(buckets) as TaskFlowGroupKey[]) {
    buckets[groupKey].sort((a, b) => {
      if (a.urgencyRank !== b.urgencyRank) return a.urgencyRank - b.urgencyRank;
      if (a.updatedAtMs !== b.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
      return a.title.localeCompare(b.title);
    });
  }

  const groups: TaskFlowGroup[] = GROUP_META.map((def) => ({
    key: def.key,
    label: def.label,
    hint: def.hint,
    tone: def.tone,
    items: buckets[def.key],
  }));

  const totalTasks =
    buckets.needs_me.length +
    buckets.ai_working.length +
    buckets.delivered.length +
    buckets.discussing.length;

  return {
    groups,
    totalTasks,
    hiddenWorkspaceCount: visibleWorkspaceCount,
  };
}
