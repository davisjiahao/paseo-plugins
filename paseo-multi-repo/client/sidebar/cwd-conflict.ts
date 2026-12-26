import type { MultiRepoMeta } from "../../shared/schema";
import { sanitizeTaskFlowText } from "../../shared/sidebar-task-flow";
import { normalizeFsPath, toHostScopedKey, type AgentLike, type WorkspaceLike } from "./sidebar-model";

export type CwdConflictSeverity = "warn" | "high";

export interface CwdConflictPeer {
  readonly id: string;
  readonly title: string;
  readonly status: AgentLike["status"];
  readonly workspaceId: string;
}

export interface CwdConflictInfo {
  readonly cwd: string;
  readonly severity: CwdConflictSeverity;
  readonly peerCount: number;
  readonly writerCount: number;
  readonly runningCount: number;
  readonly crossWorkspace: boolean;
  readonly workspaceIds: readonly string[];
  readonly peers: readonly CwdConflictPeer[];
  readonly summaryLabel: string;
  readonly detailText: string;
}

export interface ComputeCwdConflictInput {
  readonly workspaces: readonly WorkspaceLike[];
  readonly agents: readonly AgentLike[];
  readonly multiRepoMap?: ReadonlyMap<string, MultiRepoMeta> | Readonly<Record<string, MultiRepoMeta>>;
  readonly exemptPaths?: readonly string[];
}

export const DEFAULT_CWD_CONFLICT_EXEMPT_PATHS: readonly string[] = ["/.hermes/workspace"];

const WORKTREE_PATH_SEGMENT_RE = /\/\.paseo\/worktrees(?:\/|$)/;
const READ_ONLY_TITLE_PREFIX_RE = /^\[(?:easy|cr|qa|advisor|committee)\]/i;
const DETAIL_PEER_LIMIT = 4;

interface ActiveConflictMember {
  readonly id: string;
  readonly title: string;
  readonly status: AgentLike["status"];
  readonly workspaceId: string;
  readonly isWriter: boolean;
}

function isNonEmptyFlag(value: string | null | undefined): boolean {
  return typeof value === "string" ? value.trim().length > 0 : Boolean(value);
}

function isArchivedConflictAgent(agent: AgentLike): boolean {
  return isNonEmptyFlag(agent.archivedAt) || agent.metadata?.["archived"] === true;
}

function isInsidePaseoWorktrees(normalizedPath: string): boolean {
  return WORKTREE_PATH_SEGMENT_RE.test(normalizedPath);
}

function isExemptPath(normalizedCwd: string, exemptPaths: readonly string[]): boolean {
  for (const raw of exemptPaths) {
    const normExempt = normalizeFsPath(raw);
    if (!normExempt || normExempt === ".") continue;
    // 支持 /.hermes/workspace 这类点目录通配后缀，避免写死单个用户名
    if (normExempt.startsWith("/.")) {
      if (
        normalizedCwd === normExempt ||
        normalizedCwd.endsWith(normExempt) ||
        normalizedCwd.includes(`${normExempt}/`)
      ) {
        return true;
      }
      continue;
    }
    if (normalizedCwd === normExempt || normalizedCwd.startsWith(`${normExempt}/`)) {
      return true;
    }
  }
  return false;
}

function lookupMultiRepoMeta(
  multiRepoMap: ComputeCwdConflictInput["multiRepoMap"],
  scopedKey: string,
): MultiRepoMeta | undefined {
  if (!multiRepoMap) return undefined;
  if (multiRepoMap instanceof Map) {
    return multiRepoMap.get(scopedKey);
  }
  return (multiRepoMap as Readonly<Record<string, MultiRepoMeta>>)[scopedKey];
}

function pickHigherCwdConflict(
  current: CwdConflictInfo | undefined,
  candidate: CwdConflictInfo,
): CwdConflictInfo {
  if (!current) return candidate;
  if (current.severity !== candidate.severity) {
    return candidate.severity === "high" ? candidate : current;
  }
  if (candidate.peerCount !== current.peerCount) {
    return candidate.peerCount > current.peerCount ? candidate : current;
  }
  if (candidate.runningCount !== current.runningCount) {
    return candidate.runningCount > current.runningCount ? candidate : current;
  }
  if (candidate.writerCount !== current.writerCount) {
    return candidate.writerCount > current.writerCount ? candidate : current;
  }
  return current;
}

function buildConflictInfo(
  normCwd: string,
  members: readonly ActiveConflictMember[],
): CwdConflictInfo | null {
  if (members.length < 2) return null;
  const workspaceIds = Array.from(new Set(members.map((m) => m.workspaceId))).sort();
  const crossWorkspace = workspaceIds.length >= 2;
  const writerCount = members.filter((m) => m.isWriter).length;
  // 跨工作区全只读会话（writerCount === 0）不构成覆盖风险；同工作区需至少两名写者
  if (writerCount === 0) return null;
  if (!crossWorkspace && writerCount < 2) return null;

  const runningCount = members.filter((m) => m.status === "running").length;
  const runningWriterCount = members.filter((m) => m.isWriter && m.status === "running").length;
  // 同工作区仅当存在运行中写者时升为 high，避免旁路只读子会话运行误升等级
  const severity: CwdConflictSeverity =
    crossWorkspace || runningWriterCount >= 1
      ? "high"
      : "warn";

  // 稳定排序：运行中优先，其次写者优先，最后按标题与 ID 升序
  const sorted = [...members].sort((a, b) => {
    const aRunning = a.status === "running" ? 0 : 1;
    const bRunning = b.status === "running" ? 0 : 1;
    if (aRunning !== bRunning) return aRunning - bRunning;
    if (a.isWriter !== b.isWriter) return a.isWriter ? -1 : 1;
    const titleCmp = a.title.localeCompare(b.title);
    if (titleCmp !== 0) return titleCmp;
    return a.id.localeCompare(b.id);
  });

  const peers: CwdConflictPeer[] = sorted.map((m) => ({
    id: m.id,
    title: m.title,
    status: m.status,
    workspaceId: m.workspaceId,
  }));

  const visiblePeers = peers.slice(0, DETAIL_PEER_LIMIT);
  const lines = [
    `共享目录（共 ${peers.length} 个会话，${workspaceIds.length} 个工作区）：`,
    ...visiblePeers.map((p) => `• ${p.title}（${p.status}）`),
    ...(peers.length > DETAIL_PEER_LIMIT ? [`…等共 ${peers.length} 个会话`] : []),
    "建议新建 worktree 隔离开发，避免同目录并发覆盖",
  ];

  return {
    cwd: normCwd,
    severity,
    peerCount: peers.length,
    writerCount,
    runningCount,
    crossWorkspace,
    workspaceIds,
    peers,
    summaryLabel: `同目录并发 ${peers.length}`,
    detailText: lines.join("\n"),
  };
}

function collectHostScopedCwdConflicts({
  workspaces,
  agents,
  exemptPaths = DEFAULT_CWD_CONFLICT_EXEMPT_PATHS,
}: ComputeCwdConflictInput): Map<string, CwdConflictInfo> {
  const workspaceByKey = new Map<string, WorkspaceLike>();
  for (const ws of workspaces) {
    workspaceByKey.set(toHostScopedKey(ws.hostId, ws.id), ws);
  }

  const buckets = new Map<string, { readonly normCwd: string; readonly members: ActiveConflictMember[] }>();

  for (const agent of agents) {
    if (isArchivedConflictAgent(agent)) continue;
    if (agent.status === "closed") continue;
    if (agent.internal === true) continue;
    if (agent.background === true) continue;

    const ws = workspaceByKey.get(toHostScopedKey(agent.hostId, agent.workspaceId));
    if (!ws) continue;
    if (isNonEmptyFlag(ws.archivingAt)) continue;
    if (ws.projectKind !== "git") continue;
    if (ws.kind === "worktree") continue;

    const normCwd = normalizeFsPath(agent.cwd || "");
    if (!normCwd || normCwd === ".") continue;
    if (isInsidePaseoWorktrees(normCwd)) continue;
    if (isExemptPath(normCwd, exemptPaths)) continue;

    const rawTitle = (agent.title ?? "").trim();
    const isWriter = !READ_ONLY_TITLE_PREFIX_RE.test(rawTitle);
    const hostCwdKey = `${agent.hostId}\0${normCwd}`;
    const member: ActiveConflictMember = {
      id: agent.id,
      // 工作区角标直接展示同伴标题，和任务卡共用脱敏规则。
      title: sanitizeTaskFlowText(rawTitle, 64) || "会话",
      status: agent.status,
      workspaceId: agent.workspaceId,
      isWriter,
    };
    const existing = buckets.get(hostCwdKey);
    if (existing) {
      existing.members.push(member);
    } else {
      buckets.set(hostCwdKey, { normCwd, members: [member] });
    }
  }

  const result = new Map<string, CwdConflictInfo>();
  for (const [hostCwdKey, bucket] of buckets) {
    const info = buildConflictInfo(bucket.normCwd, bucket.members);
    if (info) {
      result.set(hostCwdKey, info);
    }
  }
  return result;
}

/**
 * 纯函数：按（hostId + 归一化目录）检测无隔离 local Git 代码仓的同目录并发冲突。
 * 返回以归一化 `cwd` 为键的冲突映射（多 Host 同路径冲突时保留较高风险项）。
 */
export function computeCwdConflictMap(
  input: ComputeCwdConflictInput,
): Map<string, CwdConflictInfo> {
  const byHostCwd = collectHostScopedCwdConflicts(input);
  const byCwd = new Map<string, CwdConflictInfo>();
  for (const info of byHostCwd.values()) {
    const prev = byCwd.get(info.cwd);
    byCwd.set(info.cwd, pickHigherCwdConflict(prev, info));
  }
  return byCwd;
}

/**
 * 纯函数：将同目录并发冲突严格按 Host 隔离投影到工作区 `scopedKey`，
 * 单仓读取自身活跃目录冲突，多仓工作区对成员仓目录按最高风险聚合。
 */
export function buildWorkspaceCwdConflictMap(
  input: ComputeCwdConflictInput,
): Map<string, CwdConflictInfo> {
  const byHostCwd = collectHostScopedCwdConflicts(input);
  const byWorkspaceKey = new Map<string, CwdConflictInfo>();
  if (byHostCwd.size === 0) return byWorkspaceKey;

  const mergeConflict = (wsKey: string, info: CwdConflictInfo | undefined) => {
    if (!info) return;
    byWorkspaceKey.set(wsKey, pickHigherCwdConflict(byWorkspaceKey.get(wsKey), info));
  };

  for (const ws of input.workspaces) {
    if (isNonEmptyFlag(ws.archivingAt)) continue;
    const wsKey = toHostScopedKey(ws.hostId, ws.id);

    if (ws.projectKind === "git" && ws.kind !== "worktree") {
      const normWsDir = normalizeFsPath(ws.directory || "");
      if (normWsDir && normWsDir !== "." && !isInsidePaseoWorktrees(normWsDir)) {
        mergeConflict(wsKey, byHostCwd.get(`${ws.hostId}\0${normWsDir}`));
      }
    }

    const meta = lookupMultiRepoMeta(input.multiRepoMap, wsKey);
    if (meta && meta.repos.length > 0) {
      for (const repo of meta.repos) {
        const normRepoDir = normalizeFsPath(repo.worktreePath || repo.repoRoot || "");
        if (!normRepoDir || normRepoDir === "." || isInsidePaseoWorktrees(normRepoDir)) continue;
        mergeConflict(wsKey, byHostCwd.get(`${ws.hostId}\0${normRepoDir}`));
      }
    }
  }

  // 若会话 cwd 与所属无隔离 Git 工作区 directory 不一致但本身命中冲突，也回填至对应工作区
  for (const agent of input.agents) {
    const wsKey = toHostScopedKey(agent.hostId, agent.workspaceId);
    const normCwd = normalizeFsPath(agent.cwd || "");
    if (!normCwd || normCwd === ".") continue;
    const info = byHostCwd.get(`${agent.hostId}\0${normCwd}`);
    if (info && info.peers.some((p) => p.id === agent.id)) {
      mergeConflict(wsKey, info);
    }
  }

  return byWorkspaceKey;
}
