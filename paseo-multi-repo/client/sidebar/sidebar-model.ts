import {
  resolveWorkspacePlanningPhase,
  type ExternalWorkspaceBadge,
  type MultiRepoMeta,
  type RepoBinding,
  type WorkspacePlanningPhase,
} from "../../shared/schema";
// 复用路径末级提取纯函数，供无 git 仓库归属的工作区回退显示工作区目录名（basename of cwd）
import { basenameOfPath } from "../wizard/repo-utils";
import { // 改动原因：引入零 RN 状态权重与归桶纯函数（DEC-SSF001-02）；业务背景：统一排序与折叠的状态判定并消除与 atrium-primitives 重复；影响范围：sidebar-model.ts
  type Bucket,
  agentBucket,
  computeAgentTreeUrgentBucket,
  getBucketRank,
  mostUrgent,
  workspaceBucket,
} from "./sidebar-status";
import { buildWorkspaceCwdConflictMap, type CwdConflictInfo } from "./cwd-conflict";

export type SidebarSortMode = "status" | "default" | "recent_activity" | "newest" | "name"; // 改动原因：扩充 status 为五档侧栏排序枚举；业务背景：SSF-001 按状态排序（纯函数省参仍保 default）；影响范围：sidebar-model.ts、ui-store.ts、sidebar-sort-submit.ts

/**
 * 侧边栏工作区最小视图快照结构（兼容 `PluginWorkspaceSnapshot` 与单测 mock）。
 */
export interface WorkspaceLike {
  readonly id: string;
  readonly hostId: string;
  readonly projectId?: string | null;
  readonly projectDisplayName?: string | null;
  readonly projectRootPath?: string | null;
  readonly directory: string;
  /** 沿用 Paseo 工作区快照自带的项目类型字段，用于区分 git 项目与无 git 目录（不新造 git 探测）。 */
  readonly projectKind?: "git" | "non_git" | "directory";
  readonly kind: string;
  readonly name: string;
  readonly title: string | null;
  readonly branch: string | null;
  readonly indicator: "needs_input" | "failed" | "running" | "attention" | "done";
  readonly diffStat: { readonly additions: number; readonly deletions: number } | null;
  readonly createdAt?: string | null;
  readonly lastPromptAt?: string | null;
  readonly background?: boolean;
  readonly archivingAt?: string | null;
  readonly project?: { readonly key: string } | null;
  /** MRH-001：同 Host 父工作区引用（来自 `PluginWorkspaceSnapshot.parentWorkspace`）；严禁声明或读取 `parentAgent`。 */
  readonly parentWorkspace?: { readonly id: string; readonly key?: string } | null;
  /** 通用外部插件工作区徽标（由侧栏投影层从 `workspace.metadata["paseo.externalBadges"]` 归一化提取）。 */
  readonly externalBadges?: readonly ExternalWorkspaceBadge[];
}

/**
 * 侧边栏项目快照最小结构（兼容 `PluginProjectSnapshot` 与单测 mock）。
 * 原因：统一列表分组头需直接复用 Paseo `project` 对象自带的 `displayName` 与 `kind`。
 * 业务背景：避免在前端额外执行 git 探测，同时保持单测可传纯对象 mock。
 * 影响范围：`resolveProjectGroupDisplayName` 与 `buildUnifiedSidebarModel`。
 */
export interface ProjectSnapshotLike {
  readonly id: string;
  readonly hostId: string;
  readonly key?: string;
  readonly displayName?: string;
  readonly rootPath?: string;
  readonly kind?: WorkspaceLike["projectKind"];
}

/**
 * 侧边栏 Agent 最小视图快照结构（兼容 `PluginAgentSnapshot` 与单测 mock）。
 */
export interface AgentLike {
  readonly id: string;
  readonly hostId: string;
  readonly workspaceId: string;
  readonly provider: string;
  /** Paseo 运行时 `PluginAgentSnapshot` 独立暴露的模型 ID（裸 `provider` + 独立 `model` 场景下供默认选型提取）。 */
  readonly model?: string | null; // 兼容运行时真实快照与旧单测 mock，支持无斜杠 provider 的历史模型提取
  readonly status: "initializing" | "idle" | "running" | "error" | "closed";
  readonly title: string | null;
  readonly cwd: string;
  readonly requiresAttention?: boolean;
  readonly attentionReason?: "finished" | "error" | "permission" | null;
  readonly parentAgent?: { readonly id: string; readonly key?: string; readonly hostId?: string | null } | null;
  readonly parentAgentId?: string | null;
  readonly background?: boolean;
  readonly internal?: boolean;
  readonly archivedAt?: string | null;
  readonly labels?: Readonly<Record<string, string>>;
  readonly createdAt?: string | null;
  readonly lastActivityAt?: string | null;
  /** S1-cli: 用于读取服务端写入的结构化 `multiRepoRepoAlias` 字段。 */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * 构造主机作用域隔离的唯一键（`${encodeURIComponent(hostId)}:${id}`），
 * 防止多 Host 场景下相同裸 ID（workspaceId / projectId / agentId）发生碰撞或跨主机误匹配。
 */
export function toHostScopedKey(hostId: string, id: string): string {
  return `${encodeURIComponent(hostId)}:${id}`;
}

export interface ResolveCurrentHostIdInput {
  readonly selfServerId?: string | null;
  readonly hosts?: readonly { readonly serverId?: string | null }[];
}

/**
 * S6 fail-closed 当前安装 Host ID 解析：
 * 1. 优先信任当前直连 daemon 的 `selfServerId`；
 * 2. 否则仅当已知 hosts 列表严格只有 1 台且含有效 `serverId` 时回退；
 * 3. 多 Host 且 `selfServerId` 未明时返回 `null`，避免把远端 workspace ID 传给本机 RPC。
 */
export function resolveCurrentHostId({
  selfServerId,
  hosts,
}: ResolveCurrentHostIdInput): string | null {
  if (typeof selfServerId === "string" && selfServerId.trim().length > 0) {
    return selfServerId;
  }
  if (!hosts || hosts.length !== 1) {
    return null;
  }
  const onlyHostId = hosts[0]?.serverId;
  return typeof onlyHostId === "string" && onlyHostId.trim().length > 0 ? onlyHostId : null;
}

export interface MultiWorkspaceEntry<W extends WorkspaceLike = WorkspaceLike> {
  readonly workspace: W;
  readonly meta: MultiRepoMeta;
}

export interface SingleProjectGroup<W extends WorkspaceLike = WorkspaceLike> {
  readonly projectId: string;
  readonly projectKey: string;
  readonly projectDisplayName: string;
  readonly projectRootPath: string;
  readonly hostId: string;
  readonly workspaces: readonly W[];
}

export interface WorkspaceSplitResult<W extends WorkspaceLike = WorkspaceLike> {
  readonly multiWorkspaces: readonly MultiWorkspaceEntry<W>[];
  readonly singleWorkspaces: readonly W[];
  readonly singleGroups: readonly SingleProjectGroup<W>[];
}

/**
 * MRH-001：派生工作区或跨区子会话的来源徽标。
 */
export interface WorkspaceSourceBadge {
  readonly label: string;
  readonly isCrossRepo: boolean;
}

/**
 * MRH-001：D1 挂载在父会话节点下的派生子工作区结构。
 */
export interface DerivedWorkspaceAttachment<
  W extends WorkspaceLike = WorkspaceLike,
  A extends AgentLike = AgentLike,
> {
  readonly entry: UnifiedWorkspaceEntry<W, A>;
  readonly rootAgent: A;
  readonly sourceBadge: WorkspaceSourceBadge | null;
}

/**
 * MRH-001：D3 挂载在父会话节点下的跨区子会话引用（原独立工作区完整保留）。
 */
export interface CrossWorkspaceAgentAttachment<
  W extends WorkspaceLike = WorkspaceLike,
  A extends AgentLike = AgentLike,
> {
  readonly mountKey: string;
  readonly node: AgentTreeNode<A>;
  readonly sourceWorkspace: W;
  readonly sourceBadge: WorkspaceSourceBadge;
}

export interface AgentTreeNode<A extends AgentLike = AgentLike> {
  readonly key: string;
  readonly agent: A;
  readonly children: readonly AgentTreeNode<A>[];
  /** 全部后代子会话数（包含跨层孙会话）。 */
  readonly descendantCount: number;
  /** 后代子会话中处于 running 或 initializing 状态的数量（包含跨层孙会话）。 */
  readonly runningDescendantCount: number;
  /** MSG-001：被唯一归位至各子仓下展示的后代子会话总数（仅多仓聚合树节点可能 >0）。 */
  readonly delegatedRepoDescendantCount?: number; // 聚合区祖先感知已归位子仓后代总数，影响副文案展示
  /** MSG-001：被唯一归位至各子仓下且处于活跃运行态的后代子会话数。 */
  readonly delegatedRepoRunningCount?: number; // 聚合区祖先感知已归位子仓运行态数量，影响副文案与运行态配色
  /** SSF-001：自底向上（含跨仓归位后代）聚合的有效最高紧急度状态桶，驱动按状态排序与未活跃折叠判定。 */
  readonly effectiveBucket?: Bucket; // 改动原因：在节点上附着跨仓/深树预计算有效状态桶；业务背景：消除 UI 重复计算与跨仓灰点误折（CONTRACT-SSF001-03）；影响范围：buildAgentForest、partitionMultiRepoAgents、MultiRepoSidebar
  /** MRH-001：D1 挂在本会话下的派生工作区列表。 */
  readonly derivedWorkspaces?: readonly DerivedWorkspaceAttachment<WorkspaceLike, A>[];
  /** MRH-001：D3 挂在本会话下的跨区子会话引用列表。 */
  readonly crossWorkspaceChildren?: readonly CrossWorkspaceAgentAttachment<WorkspaceLike, A>[];
}

/**
 * MSG-001：多仓工作区中单个子仓的会话分组视图（CONTRACT-MSG001-02）。
 * 原因：侧边栏需将归属到子仓的会话唯一归位并挂在对应子仓项下方渲染独立会话树。
 * 业务背景：解决原多仓侧边栏仅把所有会话堆在聚合工作区顶层、子仓项下无归属会话的问题。
 * 影响范围：`partitionMultiRepoAgents`、`UnifiedWorkspaceEntry` 与 `MultiRepoSidebar`。
 */
export interface MultiRepoSessionGroup<A extends AgentLike = AgentLike> { // 单子仓归位会话分组结构
  readonly repo: RepoBinding; // 对应子仓元数据绑定（保持 meta.repos 原始顺序）
  readonly agents: readonly A[]; // 唯一归位到该子仓的会话列表
  readonly agentForest: readonly AgentTreeNode<A>[]; // 在该子仓桶内独立构建的父子会话森林
} // 结束 MultiRepoSessionGroup

/**
 * MSG-001：多仓工作区会话唯一归位分区结果（CONTRACT-MSG001-02）。
 * 原因：将聚合区会话与各子仓归位会话互斥拆分，保证每个会话在侧边栏有且仅有一处落点。
 * 业务背景：供 `buildUnifiedSidebarModel` 生成多仓上下分区，并向聚合区祖先回填归位后代计数。
 * 影响范围：`partitionMultiRepoAgents` 返回值与单测。
 */
export interface MultiRepoAgentPartition<A extends AgentLike = AgentLike> { // 多仓会话互斥分区结构
  readonly unassignedAgents: readonly A[]; // 留在聚合工作区上半区的跨仓/未归位会话列表
  readonly unassignedForest: readonly AgentTreeNode<A>[]; // 聚合区会话森林（祖先节点携带 delegatedRepo 计数）
  readonly repoGroups: readonly MultiRepoSessionGroup<A>[]; // 按 meta.repos 顺序排列的各子仓会话分组
} // 结束 MultiRepoAgentPartition

/**
 * MSG-001：搜索命中时的侧边栏临时展开目标集合（CONTRACT-MSG001-05）。
 * 原因：搜索命中折叠中的子仓或其内部深层子会话时，需在渲染期临时展开且绝不污染 `ui-store`。
 * 业务背景：供 T3 UI 渲染期与 T1 纯函数单测复用，保证三层折叠搜索与清空恢复一致。
 * 影响范围：`collectSearchExpandedKeys` 与 `MultiRepoSidebar`。
 */
export interface SearchTempExpansionResult { // 搜索临时展开计算结果
  readonly repoIds: ReadonlySet<string>; // 搜索命中需要临时展开的子仓 ID 集合（兼容旧调用）
  readonly scopedRepoKeys?: ReadonlySet<string>; // MRH-001：按 Host 与工作区限定的子仓键 `${wsScopedKey}:${repoId}`
  readonly parentAgentKeys: ReadonlySet<string>; // 搜索命中需要临时展开的祖先父会话 Host-scoped key 集合
  readonly parentWorkspaceKeys?: ReadonlySet<string>; // MRH-001：搜索命中 D2 嵌套子工作区时需临时展开的父工作区 scopedKey
  readonly projectGroupKeys?: ReadonlySet<string>; // MRH-001：搜索命中项目分组或 D4 提升条目时需临时展开的 groupKey 集合
} // 结束 SearchTempExpansionResult

function lookupMultiMeta(
  multiRepoMap: ReadonlyMap<string, MultiRepoMeta> | Readonly<Record<string, MultiRepoMeta>>,
  scopedWorkspaceKey: string,
): MultiRepoMeta | undefined {
  if (multiRepoMap instanceof Map) {
    return multiRepoMap.get(scopedWorkspaceKey);
  }
  const record = multiRepoMap as Readonly<Record<string, MultiRepoMeta>>;
  return Object.prototype.hasOwnProperty.call(record, scopedWorkspaceKey)
    ? record[scopedWorkspaceKey]
    : undefined;
}

/**
 * 判定多仓元数据是否为 MRA-002 空多仓规划态工作区（严守 repos.length === 1 的 MRS-001 单仓特例）。
 */
export function isEmptyPlanningMultiWorkspace(meta: MultiRepoMeta | null): boolean {
  if (!meta || meta.repos.length !== 0) return false;
  return meta.planningOrigin === "ai-session" || resolveWorkspacePlanningPhase(meta) !== "ready";
}

/** C-1 侧栏规划状态徽标描述对象。 */
export interface WorkspacePlanningBadge {
  readonly phase: Exclude<WorkspacePlanningPhase, "ready">;
  readonly label: string;
  readonly tone: "accent" | "warning" | "danger";
}

/**
 * 解析侧栏工作区行 C-1 规划状态徽标：
 * - planning -> 规划中
 * - proposal_ready -> 待确认
 * - provisioning -> 准备仓库 done/total（无 total 时回退「准备中」）
 * - failed -> 失败
 * - ready / 历史工作区 / null -> null
 */
export function resolveWorkspacePlanningBadge(
  meta: MultiRepoMeta | null,
): WorkspacePlanningBadge | null {
  if (!meta) return null;
  const phase = resolveWorkspacePlanningPhase(meta);
  switch (phase) {
    case "planning":
      return { phase: "planning", label: "规划中", tone: "accent" };
    case "proposal_ready":
      return { phase: "proposal_ready", label: "待确认", tone: "warning" };
    case "provisioning": {
      const bp = meta.batchProgress;
      const label = bp && bp.total > 0 ? `准备仓库 ${bp.completed}/${bp.total}` : "准备中";
      return { phase: "provisioning", label, tone: "accent" };
    }
    case "failed":
      return { phase: "failed", label: "失败", tone: "danger" };
    case "ready":
    default:
      return null;
  }
}

/**
 * 将当前主机的工作区无遗漏拆分为「多项目合成工作区」与「普通单仓工作区（按 Host 隔离后的项目键分组）」。
 * S6: `multiRepoMap` 严格只接受 `toHostScopedKey(hostId, id)`，禁止裸 ID 回退，防止跨 Host 错配。
 */
export function splitMultiAndSingleWorkspaces<W extends WorkspaceLike>(
  workspaces: readonly W[],
  multiRepoMap: ReadonlyMap<string, MultiRepoMeta> | Readonly<Record<string, MultiRepoMeta>>,
): WorkspaceSplitResult<W> {
  const multiWorkspaces: MultiWorkspaceEntry<W>[] = [];
  const singleWorkspaces: W[] = [];
  const groupMap = new Map<
    string,
    {
      projectId: string;
      projectKey: string;
      projectDisplayName: string;
      projectRootPath: string;
      hostId: string;
      workspaces: W[];
    }
  >();

  for (const workspace of workspaces) {
    // S6: 仅通过 host-qualified key 匹配多仓元数据，远端同名工作区自然落入普通单仓展示
    const scopedWorkspaceKey = toHostScopedKey(workspace.hostId, workspace.id);
    const meta = lookupMultiMeta(multiRepoMap, scopedWorkspaceKey);
    if (meta && (meta.repos.length >= 2 || isEmptyPlanningMultiWorkspace(meta))) { // 改动原因：MRA-002 空多仓规划工作区（repos.length === 0）与 >=2 仓共同归入多仓组；严守 repos.length === 1 的 MRS-001 单仓特例（TC-MRS001-15）；影响范围：splitMultiAndSingleWorkspaces
      multiWorkspaces.push({ workspace, meta });
      continue;
    }

    singleWorkspaces.push(workspace);
    const soleRepo = meta && meta.repos.length === 1 ? meta.repos[0]! : null; // 改动原因：提取 1-repo 容器唯一子仓元数据；业务背景：让 1-repo 容器按原仓库 projectId 归入对应单仓项目组（TC-MRS001-15）；影响范围：splitMultiAndSingleWorkspaces
    const effectiveProjectId = soleRepo?.projectId?.trim() || workspace.projectId?.trim() || ""; // 1-repo 优先使用 repos[0].projectId，兼容 0.22.0+ 无项目工作区
    // S6: 单仓项目分组使用 Host 隔离的 projectKey，防止不同 Host 同 projectId 被合并到同一组
    const projectGroupKey = soleRepo?.projectId
      ? toHostScopedKey(workspace.hostId, effectiveProjectId) // 1-repo 容器按原项目 Host 隔离键与同仓单仓合并
      : workspace.project?.key ||
        (effectiveProjectId
          ? toHostScopedKey(workspace.hostId, effectiveProjectId)
          : toHostScopedKey(workspace.hostId, `standalone:${workspace.directory || workspace.id}`));
    let group = groupMap.get(projectGroupKey);
    if (!group) {
      group = {
        projectId: effectiveProjectId, // 保留真实项目 ID（无项目工作区为空串）
        projectKey: projectGroupKey,
        projectDisplayName: soleRepo
          ? basenameOfPath(soleRepo.repoRoot) || soleRepo.alias || workspace.projectDisplayName || "" // 1-repo 容器回退真实仓名而非合成目录 slug
          : workspace.projectDisplayName || basenameOfPath(workspace.directory) || "",
        projectRootPath: soleRepo?.repoRoot || workspace.projectRootPath || "", // 1-repo 容器回退真实仓根路径
        hostId: workspace.hostId,
        workspaces: [],
      };
      groupMap.set(projectGroupKey, group);
    }
    group.workspaces.push(workspace);
  }

  return {
    multiWorkspaces,
    singleWorkspaces,
    singleGroups: Array.from(groupMap.values()),
  };
}

/**
 * 判定单个 Agent 是否处于活跃运行态（`running` 或 `initializing`）。
 */
export function isAgentActiveStatus(status: AgentLike["status"]): boolean {
  return status === "running" || status === "initializing";
}

/**
 * MRH-001：检测跨 Host 派发信号（`labels["paseo.parent-server-id"]` 或 `parentAgent.hostId` 与 `agent.hostId` 不一致）。
 * 一致或缺失时返回 `null`；存在跨 Host 信号时返回来源 serverId，用于禁止同 Host 建树。
 */
export function resolveCrossHostParentHint(agent: AgentLike): string | null {
  const labelServer = agent.labels?.["paseo.parent-server-id"]?.trim();
  if (labelServer && labelServer !== agent.hostId) {
    return labelServer;
  }
  const refHost = agent.parentAgent?.hostId?.trim();
  if (refHost && refHost !== agent.hostId) {
    return refHost;
  }
  return null;
}

/**
 * 解析 Agent 父会话 ID（三级回退：`parentAgentId` -> `labels["paseo.parent-agent-id"]` -> `parentAgent.id`），
 * 遇到跨 Host 派发信号时返回 `null` 阻断同 Host 误挂。
 */
export function resolveParentAgentId(agent: AgentLike): string | null {
  if (resolveCrossHostParentHint(agent) !== null) {
    return null;
  }
  const viaId = agent.parentAgentId?.trim();
  if (viaId && viaId.length > 0) return viaId;
  const viaLabel = agent.labels?.["paseo.parent-agent-id"]?.trim();
  if (viaLabel && viaLabel.length > 0) return viaLabel;
  const viaRef = agent.parentAgent?.id?.trim();
  if (viaRef && viaRef.length > 0) return viaRef;
  return null;
}

type AgentScopedKey = string;

/**
 * 判断候选接力后继是否比已有后继更优：优先 `createdAt` 最新，相同或缺失时用 `id` 稳定破平。
 * 原因：同一旧会话可能触发多次分支接力，需确保跨平台/跨顺序输入下接力索引完全确定。
 * 影响范围：`buildHandoffSuccessorMap`。
 */
function isPreferredHandoffSuccessor<A extends AgentLike>(candidate: A, existing: A): boolean {
  const candMs = resolveAgentCreatedMs(candidate);
  const existMs = resolveAgentCreatedMs(existing);
  if (candMs !== null && existMs !== null) {
    if (candMs !== existMs) return candMs > existMs;
  } else if (candMs !== null) {
    return true;
  } else if (existMs !== null) {
    return false;
  }
  return candidate.id > existing.id;
}

/**
 * 构建同 Host 下可见会话的 `from-agent` 反向接力映射（`archivedFromScopedKey -> liveSuccessorScopedKey`）。
 * 原因：主/子会话触发 `context-handoff` 并归档旧会话后，新会话仅携带 `labels["context-handoff.from-agent"]` 指向旧 ID；
 * 业务背景：纯前端无跨插件耦合，严格同 Host 隔离并支持确定性多分支择优；
 * 影响范围：`buildAcyclicParentMap` 与 `buildUnifiedSidebarModel`。
 */
function buildHandoffSuccessorMap<A extends AgentLike>(
  agents: readonly A[],
): Map<AgentScopedKey, AgentScopedKey> {
  const bestByFrom = new Map<AgentScopedKey, A>();
  for (const agent of agents) {
    const fromId = agent.labels?.["context-handoff.from-agent"]?.trim();
    if (!fromId) continue;
    const fromKey = toHostScopedKey(agent.hostId, fromId);
    const selfKey = toHostScopedKey(agent.hostId, agent.id);
    if (fromKey === selfKey) continue;
    const existing = bestByFrom.get(fromKey);
    if (!existing || isPreferredHandoffSuccessor(agent, existing)) {
      bestByFrom.set(fromKey, agent);
    }
  }
  const nextByFrom = new Map<AgentScopedKey, AgentScopedKey>();
  for (const [fromKey, successor] of bestByFrom) {
    nextByFrom.set(fromKey, toHostScopedKey(successor.hostId, successor.id));
  }
  return nextByFrom;
}

/**
 * L1 精确接力解析：当直属父键 `missingKey` 已归档不在 `liveKeys` 时，沿 `handoffNextByFrom` 迭代追踪首个存活后继。
 * 原因：支持单跳与多跳可见接力链溯源，并通过 `visited` 集合阻断异常 `from-agent` 环路导致死循环。
 * 影响范围：`buildAcyclicParentMap`、`traceOriginInP` 与 L2 兜底前置判定。
 */
export function resolveLiveHandoffTarget(
  missingKey: string,
  liveKeys: { has(key: string): boolean },
  handoffNextByFrom: ReadonlyMap<string, string>,
): string | null {
  const visited = new Set<string>([missingKey]);
  let cursor: string | undefined = handoffNextByFrom.get(missingKey);
  while (cursor) {
    if (visited.has(cursor)) {
      return null;
    }
    if (liveKeys.has(cursor)) {
      return cursor;
    }
    visited.add(cursor);
    cursor = handoffNextByFrom.get(cursor);
  }
  return null;
}

/**
 * 判定会话是否携带 `context-handoff` 接力标记（`from-agent` 非空或正整数 `hop`）。
 * 影响范围：L2 多跳中间态全归档兜底前置校验。
 */
function hasHandoffMarker(agent: AgentLike): boolean {
  if (agent.labels?.["context-handoff.from-agent"]?.trim()) {
    return true;
  }
  const rawHop = agent.labels?.["context-handoff.hop"]?.trim();
  if (!rawHop || !/^\d+$/.test(rawHop)) {
    return false;
  }
  const hop = Number(rawHop);
  return Number.isSafeInteger(hop) && hop >= 1;
}

/**
 * L2 唯一接力根会话解析：仅当工作区恰有唯一 1 个无父存活根会话且带接力标记时返回其 Host-scoped 键，存在多根歧义或无接力标记一律返回 `null`。
 * 原因：连续多跳 handoff 后中间跳归档导致新主会话仅存最后一跳 `from-agent`，需在严格无歧义条件下保底归附；
 * 影响范围：`buildUnifiedSidebarModel` 同区孤儿兜底与 D1 `traceOriginInP`。
 */
function resolveUniqueLiveHandoffRootKey<A extends AgentLike>(
  agentsInWorkspace: readonly A[],
): AgentScopedKey | null {
  const rootCandidates: A[] = [];
  for (const agent of agentsInWorkspace) {
    if (resolveParentAgentId(agent) === null) {
      rootCandidates.push(agent);
    }
  }
  if (rootCandidates.length !== 1) {
    return null;
  }
  const soleRoot = rootCandidates[0]!;
  return hasHandoffMarker(soleRoot) ? toHostScopedKey(soleRoot.hostId, soleRoot.id) : null;
}

/**
 * 构造同 Host 无环父子边映射（`selfKey -> parentKey`），自动剔除跨 Host、缺失父节点、自环与互环。
 * 原因：`buildAgentForest` 与 `partitionMultiRepoAgents` 需严格共享同一无环父边规则，避免父链继承与树构建分叉；并接入 L1 接力溯源（仅当原父已归档不可见时启用）与可选 L2 同区兜底。
 * 业务背景：防跨 Host 同裸 ID 串扰、循环父指针死循环（RISK-MSG001-03）及 handoff 后父链断裂。
 * 影响范围：`buildAgentForest`、`partitionMultiRepoAgents` 与 D3 全局父边图。
 */
function buildAcyclicParentMap<A extends AgentLike>( // 抽离公共无环父边构造辅助函数
  agents: readonly A[], // 当前待建树的会话列表
  fallbackParentByChildKey?: ReadonlyMap<AgentScopedKey, AgentScopedKey>, // 可选 L2 同区孤儿父边兜底映射
  globalLiveAgentKeys?: ReadonlySet<string>, // 可选同 Host 全局存活会话键集合，防止旧父仍在其他工作区存活时提前 L1/L2 改挂
): Map<AgentScopedKey, AgentScopedKey> { // 返回安全无环的 childKey -> parentKey 映射
  const byKey = new Map<AgentScopedKey, A>(); // 以 Host-scoped key 建立同列表存在性索引
  for (const agent of agents) { // 遍历全部会话登记键
    byKey.set(toHostScopedKey(agent.hostId, agent.id), agent); // Host 隔离键防跨机碰撞
  } // 结束键登记
  const handoffNextByFrom = buildHandoffSuccessorMap(agents); // 构建同列表可见会话的 L1 from-agent 接力索引

  // 解析并校验直属父子边（仅允许同 Host 内挂载），消除自环
  const parentOf = new Map<AgentScopedKey, AgentScopedKey>(); // 暂存候选父边
  for (const agent of agents) { // 逐个绑定同 Host 有效父节点
    const selfKey = toHostScopedKey(agent.hostId, agent.id); // 当前节点唯一键
    const parentId = resolveParentAgentId(agent); // 提取父 Agent 裸 ID
    if (!parentId) continue;
    const directParentKey = toHostScopedKey(agent.hostId, parentId); // 仅在同 Host 内查找父键
    // 若旧父会话仍未归档（本列表或同 Host 其他工作区全局可见），绝不提前改挂到接力后继；仅当原父已全局不可见时启用 L1/L2 接力溯源
    const isDirectParentGloballyLive = globalLiveAgentKeys?.has(directParentKey) ?? false;
    const parentKey = byKey.has(directParentKey)
      ? directParentKey
      : !isDirectParentGloballyLive
        ? resolveLiveHandoffTarget(directParentKey, byKey, handoffNextByFrom) ??
          fallbackParentByChildKey?.get(selfKey) ??
          null
        : null;
    if (parentKey && parentKey !== selfKey && byKey.has(parentKey)) { // 存在且非自环才建立父边
      parentOf.set(selfKey, parentKey); // 记录直属/接力父边
    } // 结束父边校验
  } // 结束父边收集
  for (const agent of agents) { // 检测并断开任意长度的环路
    const selfKey = toHostScopedKey(agent.hostId, agent.id); // 环路探测起点
    const seen = new Set<AgentScopedKey>([selfKey]); // 记录已访问路径节点
    let cursor = parentOf.get(selfKey); // 从直属父节点向上游走
    while (cursor) { // 沿父链向上直到根或发现成环
      if (seen.has(cursor)) { // 回到已访问节点说明存在环路
        parentOf.delete(selfKey); // 断开当前节点父边保证有向无环
        break; // 结束当前节点探测
      } // 结束成环处理
      seen.add(cursor); // 标记已访问
      cursor = parentOf.get(cursor); // 继续向上追踪祖先
    } // 结束游走循环
  } // 结束断环保护
  return parentOf; // 返回无环父边表
} // 结束 buildAcyclicParentMap

const SIDEBAR_NAME_COLLATOR = new Intl.Collator(["zh-Hans-CN", "zh-CN", "en"], {
  numeric: true,
  sensitivity: "base",
});

function parseTimestampMs(raw: string | null | undefined): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function maxTimestampMs(values: readonly (number | null)[]): number | null {
  let max: number | null = null;
  for (const val of values) {
    if (val !== null && (max === null || val > max)) {
      max = val;
    }
  }
  return max;
}

function compareOptionalDesc(
  a: number | null,
  b: number | null,
  aIdx: number,
  bIdx: number,
): number {
  if (a === null && b === null) return aIdx - bIdx;
  if (a === null) return 1; // 缺失时间排在同级末尾
  if (b === null) return -1;
  if (a !== b) return b - a;
  return aIdx - bIdx; // 相同值沿用原顺序
}

function compareNamesAsc(aTitle: string, bTitle: string, aIdx: number, bIdx: number): number {
  const cmp = SIDEBAR_NAME_COLLATOR.compare(aTitle, bTitle);
  return cmp !== 0 ? cmp : aIdx - bIdx;
}

function sortWithOriginalOrder<T>(
  items: readonly T[],
  compare: (a: { readonly item: T; readonly index: number }, b: { readonly item: T; readonly index: number }) => number,
): T[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort(compare)
    .map((entry) => entry.item);
}

function resolveAgentCreatedMs(agent: AgentLike): number | null {
  return parseTimestampMs(agent.createdAt);
}

function resolveAgentActivityMs(agent: AgentLike): number | null {
  return parseTimestampMs(agent.lastActivityAt) ?? parseTimestampMs(agent.createdAt);
}

function resolveAgentDisplayTitle(agent: AgentLike): string {
  return agent.title?.trim() || agent.provider;
}

/**
 * SSF-001：读取会话树节点的有效状态桶（优先采用构树/跨仓全链预计算结果，缺失时兜底实时汇聚全部子孙节点）。
 */
export function resolveAgentNodeEffectiveBucket<A extends AgentLike>( // 改动原因：统一提供排序与折叠共用的节点有效态解析入口；业务背景：CONTRACT-SSF001-03；影响范围：sidebar-model.ts 与 MultiRepoSidebar.tsx
  node: AgentTreeNode<A>, // 目标会话树节点
): Bucket { // 返回该节点及其全量后代（含 D1 派生工作区与 D3 跨区子会话）的最高紧急度状态桶
  const baseBucket =
    node.effectiveBucket !== undefined
      ? node.effectiveBucket
      : mostUrgent(agentBucket(node.agent), computeAgentTreeUrgentBucket(node.children, true));
  const derivedBuckets = (node.derivedWorkspaces ?? []).map((d) =>
    resolveWorkspaceEntryEffectiveBucket(d.entry as UnifiedWorkspaceEntry<WorkspaceLike, A>),
  );
  const crossBuckets = (node.crossWorkspaceChildren ?? []).map((c) =>
    resolveAgentNodeEffectiveBucket(c.node),
  );
  return mostUrgent(baseBucket, ...derivedBuckets, ...crossBuckets);
} // 结束 resolveAgentNodeEffectiveBucket

/**
 * SSF-001：判断给定会话树节点或其任意后代是否命中目标 Host-qualified Agent key。
 */
export function nodeContainsAgentKey<A extends AgentLike>( // 改动原因：供未活跃折叠选中豁免判定（isExempt）与深层展开复用；业务背景：CONTRACT-SSF001-04；影响范围：sidebar-model.ts 与 MultiRepoSidebar.tsx
  node: AgentTreeNode<A>, // 待检索的根/分支节点
  agentKey: string | null, // 目标选中会话 Host-scoped key
): boolean { // 命中自身或任意后代（含 D1/D3）返回 true
  if (!agentKey) return false; // 未选中任何会话时直接短路
  if (node.key === agentKey) return true; // 当前节点即目标选中会话
  if (node.children.some((child) => nodeContainsAgentKey(child, agentKey))) {
    return true;
  }
  if (
    node.derivedWorkspaces?.some(
      (d) =>
        d.entry.agentForest.some((n) => nodeContainsAgentKey(n, agentKey)) ||
        (d.entry.childWorkspaces ?? []).some((cw) => entryContainsAgentKey(cw, agentKey)),
    )
  ) {
    return true;
  }
  if (node.crossWorkspaceChildren?.some((c) => nodeContainsAgentKey(c.node, agentKey))) {
    return true;
  }
  return false;
} // 结束 nodeContainsAgentKey

function entryContainsAgentKey<W extends WorkspaceLike, A extends AgentLike>(
  entry: UnifiedWorkspaceEntry<W, A>,
  agentKey: string | null,
): boolean {
  if (!agentKey) return false;
  if (entry.isMultiRepo) {
    if (entry.unassignedAgentForest.some((n) => nodeContainsAgentKey(n, agentKey))) return true;
    if (entry.repoSessionGroups.some((g) => g.agentForest.some((n) => nodeContainsAgentKey(n, agentKey)))) {
      return true;
    }
  } else if (entry.agentForest.some((n) => nodeContainsAgentKey(n, agentKey))) {
    return true;
  }
  return (entry.childWorkspaces ?? []).some((cw) => entryContainsAgentKey(cw, agentKey));
}

function sortAgentNodesAtSiblingLevel<A extends AgentLike>( // 改动原因：改对已构建完成的同级 AgentTreeNode 排序，采用 Schwartzian 投影消除深链重复递归算桶（P1-04）；业务背景：CONTRACT-SSF001-03；影响范围：buildAgentForestInternal
  nodes: readonly AgentTreeNode<A>[], // 同级已构子节点数组
  sortMode: SidebarSortMode, // 排序模式
): AgentTreeNode<A>[] { // 返回排序后的同级节点数组
  if (sortMode === "default" || nodes.length <= 1) { // 默认顺序或单节点直接浅拷贝保序
    return [...nodes]; // 保持原插入顺序
  } // 结束早退判断
  if (sortMode === "status") { // 按状态优先级升序，同状态按最近活跃时间戳倒序
    const projected = nodes.map((node, index) => ({ // 预先投影排序键避免比较器内重复算桶或解析时间（O(N)）
      node, // 保留节点引用
      rank: getBucketRank(resolveAgentNodeEffectiveBucket(node)), // 五档状态权重（0..4）
      activityMs: resolveAgentActivityMs(node.agent), // 最近活跃时间（非法回退 createdAt，双缺失为 null）
      index, // 原数组下标作稳定平局保序键
    })); // 结束 status 投影
    projected.sort((a, b) => { // 执行单遍 O(N log N) 比较
      if (a.rank !== b.rank) return a.rank - b.rank; // 第一关键字：待审批 < 报错 < 运行中 < 待查看 < 空闲
      return compareOptionalDesc(a.activityMs, b.activityMs, a.index, b.index); // 第二关键字：同状态按时间倒序，缺失置尾
    }); // 结束排序
    return projected.map((item) => item.node); // 解包已排序节点
  } // 结束 status 排序分支
  return sortWithOriginalOrder(nodes, (a, b) => { // 其余 3 档按既有比较器对节点 agent 字段排序
    if (sortMode === "newest") { // 按创建时间倒序
      return compareOptionalDesc(
        resolveAgentCreatedMs(a.item.agent),
        resolveAgentCreatedMs(b.item.agent),
        a.index,
        b.index,
      );
    }
    if (sortMode === "recent_activity") { // 按最近活跃时间倒序
      return compareOptionalDesc(
        resolveAgentActivityMs(a.item.agent),
        resolveAgentActivityMs(b.item.agent),
        a.index,
        b.index,
      );
    }
    return compareNamesAsc( // 按展示名称自然升序
      resolveAgentDisplayTitle(a.item.agent),
      resolveAgentDisplayTitle(b.item.agent),
      a.index,
      b.index,
    );
  });
} // 结束 sortAgentNodesAtSiblingLevel

function buildAgentForestInternal<A extends AgentLike>( // 改动原因：先自底向上构树计算 effectiveBucket，再对每层已构节点排序；业务背景：CONTRACT-SSF001-03 支持跨仓预计算桶回填与 O(N log N) 构树；影响范围：buildAgentForest 与 partitionMultiRepoAgents
  agents: readonly A[], // 待构树的同桶会话列表
  sortMode: SidebarSortMode = "default", // 排序模式，省参严格维持 default
  precomputedEffectiveBuckets?: ReadonlyMap<AgentScopedKey, Bucket>, // 可选跨仓全链预计算有效状态桶映射
  fallbackParentByChildKey?: ReadonlyMap<AgentScopedKey, AgentScopedKey>, // 可选 L2 同区孤儿接力父边兜底映射
  globalLiveAgentKeys?: ReadonlySet<string>, // 可选同 Host 全局存活会话键集合
): AgentTreeNode<A>[] { // 返回各层已排序的会话森林
  // 复用无环父边映射，确保与多仓分区算法使用完全一致的同 Host 父链断环语义
  const parentOf = buildAcyclicParentMap(agents, fallbackParentByChildKey, globalLiveAgentKeys);

  const childrenMap = new Map<AgentScopedKey, A[]>();
  const roots: A[] = [];

  for (const agent of agents) {
    const selfKey = toHostScopedKey(agent.hostId, agent.id);
    const parentKey = parentOf.get(selfKey);
    if (!parentKey) {
      roots.push(agent);
      continue;
    }
    const list = childrenMap.get(parentKey);
    if (list) {
      list.push(agent);
    } else {
      childrenMap.set(parentKey, [agent]);
    }
  }

  const visiting = new Set<AgentScopedKey>();
  const buildNode = (agent: A): AgentTreeNode<A> => {
    const selfKey = toHostScopedKey(agent.hostId, agent.id);
    const precomputed = precomputedEffectiveBuckets?.get(selfKey); // 读取跨仓全链预计算有效状态桶
    if (visiting.has(selfKey)) {
      return {
        key: selfKey,
        agent,
        children: [],
        descendantCount: 0,
        runningDescendantCount: 0,
        effectiveBucket: precomputed ?? agentBucket(agent), // 断环叶节点附着有效状态桶
      };
    }
    visiting.add(selfKey);
    const rawChildNodes = (childrenMap.get(selfKey) ?? []).map(buildNode); // 先自底向上递归构建全部子树并算出子级 effectiveBucket
    visiting.delete(selfKey);
    const childNodes = sortAgentNodesAtSiblingLevel(rawChildNodes, sortMode); // 再按预计算后的 effectiveBucket 与时间排序同级子节点

    let descendantCount = 0;
    let runningDescendantCount = 0;
    const childBuckets: Bucket[] = []; // 汇总当前节点所有直接子节点有效状态桶
    for (const child of childNodes) {
      descendantCount += 1 + child.descendantCount;
      runningDescendantCount +=
        (isAgentActiveStatus(child.agent.status) ? 1 : 0) + child.runningDescendantCount;
      childBuckets.push(child.effectiveBucket ?? agentBucket(child.agent)); // 收集子节点自底向上的有效态
    }
    const localEffectiveBucket = mostUrgent(agentBucket(agent), ...childBuckets); // 合并当前节点自身与本地子树最高紧急度
    const effectiveBucket = precomputed ? mostUrgent(precomputed, localEffectiveBucket) : localEffectiveBucket; // 优先并入跨仓全链预计算结果

    return {
      key: selfKey,
      agent,
      children: childNodes,
      descendantCount,
      runningDescendantCount,
      effectiveBucket, // 回填有效状态桶供上层排序与未活跃折叠判定复用
    };
  };

  return sortAgentNodesAtSiblingLevel(roots.map(buildNode), sortMode); // 先构建完整根森林，再按有效态与时间排序根级同级节点
}

/**
 * 按 `parentAgent`（兼容跨层嵌套）构建父子会话树，统计每个父节点的总后代子会话数与运行中子会话数。
 * 遇到缺失父节点或循环引用时自动断环提升为根节点，防止死循环或丢失会话。
 * S6: 内部 Map 键与 `node.key` 全部使用 `toHostScopedKey(agent.hostId, agent.id)`，隔离不同 Host 的同裸 ID。
 */
export function buildAgentForest<A extends AgentLike>(
  agents: readonly A[],
  sortMode: SidebarSortMode = "default", // 改动原因：保持纯函数省参默认 default 保护既有调用方（DEC-SSF001-03）；业务背景：SSF-001；影响范围：buildAgentForest
): AgentTreeNode<A>[] {
  return buildAgentForestInternal(agents, sortMode); // 委托内部自底向上构树实现
}

/**
 * 收集森林中所有拥有子会话的父节点 ID，供工具栏「展开全部子会话」使用。
 */
export function collectParentAgentIds<A extends AgentLike>(
  nodes: readonly AgentTreeNode<A>[],
): string[] {
  const result: string[] = [];
  const walk = (list: readonly AgentTreeNode<A>[]) => {
    for (const node of list) {
      if (node.children.length > 0) {
        result.push(node.key);
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return result;
}

/**
 * 纯字符串路径归一化（不依赖 `node:path`，保证在 Web / RN 客户端安全运行）：
 * 统一分隔符为 `/`，消解 `.` / `..` 片段并去除末尾多余 `/`（根目录 `/` 除外）。
 */
export function normalizeFsPath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed) return "";

  const isAbsolute = trimmed.startsWith("/");
  const driveMatch = !isAbsolute ? /^[a-zA-Z]:/.exec(trimmed) : null;
  const prefix = isAbsolute ? "/" : driveMatch ? `${driveMatch[0].toLowerCase()}/` : "";
  const rest = driveMatch ? trimmed.slice(driveMatch[0].length) : trimmed;

  const segments: string[] = [];
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (!isAbsolute && !driveMatch) {
        segments.push("..");
      }
      continue;
    }
    segments.push(part);
  }

  if (prefix) {
    return `${prefix}${segments.join("/")}`;
  }
  return segments.join("/") || ".";
}

/**
 * MSG-001：从标题前导连续 `[token]` 块提取命中的已知子仓 alias 去重集合（CONTRACT-MSG001-01）。
 * 原因：支持旧会话无显式 label 时通过 `[rd] [uranus]` 等前缀识别归属，同时严格阻止扫描正文引发误归属。
 * 业务背景：遇到非 `[` 字符或破损括号立即停止，大小写精确匹配 `validAliases`（DEC-MSG001-03）。
 * 影响范围：`matchAgentRepoAlias`、`hasAmbiguousMultiRepoTitlePrefix` 与 `partitionMultiRepoAgents`。
 */
function extractLeadingRepoAliasHits( // 提取标题开头连续方括号中命中的合法子仓 alias 集合
  title: string | null | undefined, // 待解析会话标题
  validAliases: ReadonlySet<string>, // 当前工作区全部已知合法子仓 alias 集合
): Set<string> { // 返回去重后的命中子仓 alias 集合
  const hits = new Set<string>(); // 使用 Set 自动合并同一 alias 的重复前缀（如 [uranus][uranus]）
  if (typeof title !== "string" || validAliases.size === 0) { // 空标题或无候选子仓直接返回空集
    return hits; // 无命中
  } // 结束前置空值守卫
  let rest = title.trimStart(); // 仅去除开头空白，保留正文位置边界
  while (rest.startsWith("[")) { // 仅当剩余串以 `[` 开头时继续消费前导方括号块
    const match = /^\[([^\[\]]+)\]\s*/.exec(rest); // 严格匹配单个合法闭合 `[token]` 及其后可选空白
    if (!match) { // 遇到未闭合括号、空括号或嵌套括号立即停止，绝不向正文回退
      break; // 终止前缀扫描
    } // 结束格式校验
    const token = match[1]!.trim(); // 去除括号内部首尾空白
    if (token.length > 0 && validAliases.has(token)) { // 严格精确（区分大小写）校验是否命中已知子仓 alias
      hits.add(token); // 登记命中子仓
    } // 结束 alias 校验
    rest = rest.slice(match[0].length); // 前进至下一个紧邻 token 起始位置
  } // 结束前导方括号循环
  return hits; // 返回去重命中集
} // 结束 extractLeadingRepoAliasHits

/**
 * MSG-001：从标题前导连续 `[token]` 解析唯一命中的子仓 alias（CONTRACT-MSG001-01）。
 * 原因：仅当去重命中集合恰好包含 1 个已知子仓 alias 时才可确定归属，否则返回 `null` 防止跨仓误归。
 * 业务背景：覆盖 `[uranus]`、`[rd] [uranus]`、`[rd][uranus]`，排除双仓歧义与正文误命中。
 * 影响范围：`matchAgentRepoAlias` 与 `partitionMultiRepoAgents`。
 */
function matchRepoAliasFromTitlePrefix( // 按标题前导方括号解析唯一子仓 alias
  title: string | null | undefined, // 会话标题
  validAliases: ReadonlySet<string>, // 当前多仓工作区合法子仓 alias 集合
): string | null { // 唯一命中返回该 alias，否则返回 null
  const hits = extractLeadingRepoAliasHits(title, validAliases); // 提取前导命中的合法 alias 集合
  if (hits.size !== 1) { // 0 个（未命中）或 >=2 个（跨仓歧义）均返回 null
    return null; // 不做猜测归属
  } // 结束唯一性判断
  return hits.values().next().value ?? null; // 返回唯一的合法子仓 alias
} // 结束 matchRepoAliasFromTitlePrefix

/**
 * MSG-001：判断标题前导连续 `[token]` 是否同时命中 >=2 个不同已知子仓 alias（跨仓歧义，CONTRACT-MSG001-01/02）。
 * 原因：当子会话无显式 metadata/label/cwd 归属且标题含双仓前缀（如 `[repoA][repoB]`）时，须阻断父仓继承并落聚合区。
 * 业务背景：防止挂在单仓父会话下的跨仓联调子任务被错误继承到父节点所在单仓（TC-MSG001-02/03）。
 * 影响范围：导出供 `partitionMultiRepoAgents` 及单元测试调用。
 */
export function hasAmbiguousMultiRepoTitlePrefix( // 检测标题前导方括号是否命中多个不同子仓
  title: string | null | undefined, // 待检会话标题
  validAliasesOrRepos: ReadonlySet<string> | readonly Pick<RepoBinding, "alias">[], // 支持直接传 Set 或 RepoBinding 数组
): boolean { // 命中 >=2 个不同已知子仓 alias 返回 true
  const validAliases: ReadonlySet<string> = // 使用 "has" 属性收窄 ReadonlySet 与数组，避免 instanceof 无法收窄 ReadonlySet
    "has" in validAliasesOrRepos
      ? validAliasesOrRepos // 已经是合法 alias 只读集合时直接复用
      : new Set(validAliasesOrRepos.map((r) => r.alias).filter((alias) => alias.length > 0)); // 数组形态提取非空 alias 集合
  return extractLeadingRepoAliasHits(title, validAliases).size >= 2; // 至少命中 2 个不同子仓即判定为双仓歧义
} // 结束 hasAmbiguousMultiRepoTitlePrefix

/**
 * P1-3：校验聚合根会话标题是否会因前导 `[alias]` 前缀被 `partitionMultiRepoAgents` 误分回单个已知子仓。
 * 原因：聚合根会话无显式子仓标签/元数据，若标题前导方括号唯一命中已知子仓（如 `[svc-a] 排查`、`[rd] [svc-a] 排查`），分组第 7 步会将其分回对应子仓。
 * 业务背景：严格复用与 `partitionMultiRepoAgents` 一致的 `matchRepoAliasFromTitlePrefix` 语义；普通标题、`[需求] 排查` 与双仓前缀 `[svc-a][svc-b] 联调` 返回 `null` 放行。
 * 影响范围：`buildWorkspaceRootSessionCreateOptions` 防御校验、`CreateSessionModal.tsx` 聚合根标题实时校验与 `sidebar-model.test.ts`。
 */
export function findConflictingWorkspaceRootTitleRepoAlias( // 检测聚合根标题是否与已知子仓前缀冲突
  title: string | null | undefined, // 待校验的聚合根会话标题
  repos: readonly Pick<RepoBinding, "alias">[], // 当前多仓工作区已知子仓定义列表
): string | null { // 命中单个已知子仓返回其 alias，否则返回 null
  const validAliases = new Set( // 构造与 partitionMultiRepoAgents 完全一致的合法子仓 alias 集合
    repos.map((repo) => repo.alias).filter((alias) => alias.length > 0), // 过滤空 alias 避免误判
  ); // 结束合法 alias 集合构造
  return matchRepoAliasFromTitlePrefix(title, validAliases); // 仅唯一命中 1 个已知子仓 alias 时返回冲突标识
} // 结束 findConflictingWorkspaceRootTitleRepoAlias

/**
 * MSG-001：执行步骤 1–6 的显式归属解析（metadata -> labels 标准/旧键 -> repoId -> cwd 最长目录边界），不含标题兜底。
 * 原因：与服务端 `resolveTargetRepoForWorker` 保持 1–5 步严格同序，同时让 `partitionMultiRepoAgents` 区分显式归属与标题兜底。
 * 业务背景：显式命中时不受标题双仓歧义影响；无显式命中时才继续走标题前缀与双仓歧义判断（RISK-MSG001-02/06）。
 * 影响范围：`matchAgentRepoAlias` 与 `partitionMultiRepoAgents`。
 */
/**
 * MSG-001 P1-1：统一提取并裁剪对象中的字符串字段（与服务端 server/agent-bridge.ts getStringField 100% 同逻辑）。
 * 原因：防止带前后空白的显式仓位标记在前端被跳过而服务端命中，导致展示仓与 Worker 绑定仓分裂。
 * 业务背景：覆盖 5 种显式标记（metadata/labels 的 repo-alias 与 repo-id）。
 * 影响范围：`matchExplicitAgentRepoAlias` 与 `matchAgentRepoAlias`。
 */
function getTrimmedStringField( // 统一裁剪显式仓位标记前后空白
  obj: Readonly<Record<string, unknown>> | undefined, // metadata 或 labels 对象
  key: string, // 目标字段键名
): string { // 返回裁剪后的字符串，非字符串返回空串
  const val = obj?.[key]; // 读取原始字段值
  return typeof val === "string" ? val.trim() : ""; // 与服务端 getStringField 同口径裁剪首尾空白
} // 结束 getTrimmedStringField

function matchExplicitAgentRepoAlias( // 解析显式 metadata / labels / cwd 归属（步骤 1–6）
  agentOrCwd:
    | string
    | (Pick<AgentLike, "cwd" | "metadata" | "labels"> & { readonly title?: string | null })
    | null
    | undefined, // 兼容字符串 cwd 与 Agent 对象入参
  repos: readonly (Pick<RepoBinding, "alias" | "worktreePath"> & { readonly id?: string })[], // 候选子仓列表
  validAliases: ReadonlySet<string>, // 预构建的合法子仓 alias 集合
): string | null { // 命中任一显式信号返回对应 alias，否则返回 null
  if (!agentOrCwd) return null; // 空入参直接返回 null

  let rawCwd: string | null | undefined; // 待归一化匹配的目录路径

  if (typeof agentOrCwd === "string") { // 兼容仅传字符串 cwd 的旧调用签名
    rawCwd = agentOrCwd; // 直接进入第 6 步目录边界匹配
  } else { // 对象形态：按 1–5 步与服务端严格同序、同空白裁剪规则校验显式标记
    // 第 1 步：metadata.multiRepoRepoAlias（P1-1：先 trim 再校验非空并匹配有效子仓）
    const metaAlias = getTrimmedStringField(agentOrCwd.metadata, "multiRepoRepoAlias"); // 裁剪服务端写入的结构化 alias 前后空白
    if (metaAlias.length > 0 && validAliases.has(metaAlias)) { // 非空且在当前 repos 中有效才命中
      return metaAlias; // 命中第 1 优先级立即返回
    }
    // 第 2 步：labels["paseo.multi-repo.repo-alias"]（P1-1：先 trim 再校验非空）
    const labelAlias = getTrimmedStringField(agentOrCwd.labels, "paseo.multi-repo.repo-alias"); // 裁剪标准 label alias 前后空白
    if (labelAlias.length > 0 && validAliases.has(labelAlias)) { // 非空且存在于当前 repos 才命中
      return labelAlias; // 命中第 2 优先级立即返回
    }
    // 第 3 步：labels["multi-repo-alias"]（P1-1：兼容历史旧键同样先 trim，与服务端同序置于 repoId 之前）
    const legacyLabelAlias = getTrimmedStringField(agentOrCwd.labels, "multi-repo-alias"); // 裁剪兼容旧键 label alias 前后空白
    if (legacyLabelAlias.length > 0 && validAliases.has(legacyLabelAlias)) { // 非空且存在于当前 repos 才命中
      return legacyLabelAlias; // 命中第 3 优先级立即返回
    }
    // 第 4 步：metadata.multiRepoRepoId 反查 repos.id（P1-1：先 trim 再校验非空）
    const metaRepoId = getTrimmedStringField(agentOrCwd.metadata, "multiRepoRepoId"); // 裁剪结构化 repoId 前后空白
    if (metaRepoId.length > 0) { // 非空字符串才执行反查防误匹配 undefined
      const matched = repos.find((r) => r.id === metaRepoId); // 按裁剪后 id 查找当前有效子仓
      if (matched && validAliases.has(matched.alias)) return matched.alias; // 命中第 4 优先级返回对应 alias
    }
    // 第 5 步：labels["paseo.multi-repo.repo-id"] 反查 repos.id（P1-1：先 trim 再校验非空）
    const labelRepoId = getTrimmedStringField(agentOrCwd.labels, "paseo.multi-repo.repo-id"); // 裁剪标准 label repoId 前后空白
    if (labelRepoId.length > 0) { // 非空字符串才执行反查
      const matched = repos.find((r) => r.id === labelRepoId); // 按裁剪后 id 查找当前有效子仓
      if (matched && validAliases.has(matched.alias)) return matched.alias; // 命中第 5 优先级返回对应 alias
    }
    rawCwd = agentOrCwd.cwd; // 显式标记均未命中或已失效时回退第 6 步 cwd 匹配
  }

  // 第 6 步：cwd 归一化最长目录边界前缀匹配
  if (!rawCwd) return null; // 无 cwd 时结束显式匹配
  const normCwd = normalizeFsPath(rawCwd); // 归一化路径消除反斜杠、`.`、`..` 与尾斜杠
  if (!normCwd) return null; // 空归一化结果直接返回

  let bestMatch: { alias: string; length: number } | null = null; // 记录命中的最长目录边界前缀
  for (const repo of repos) { // 遍历全部子仓寻找最长边界匹配
    const normRepo = normalizeFsPath(repo.worktreePath); // 归一化子仓 worktree 路径
    if (!normRepo) continue; // 跳过空路径

    // 必须精确相等或以 `/` 分隔符进入子目录，严格避免 `repo-a` 误匹配 `repo-a-old`
    const isExact = normCwd === normRepo; // 精确位于子仓根
    const isInside =
      normRepo === "/" ? normCwd.startsWith("/") : normCwd.startsWith(`${normRepo}/`); // 位于子仓子目录内

    if (isExact || isInside) { // 满足目录边界约束
      if (!bestMatch || normRepo.length > bestMatch.length) { // 嵌套子仓场景取最长路径优先
        bestMatch = { alias: repo.alias, length: normRepo.length }; // 更新最佳匹配
      }
    }
  }

  return bestMatch ? bestMatch.alias : null; // 返回最长目录边界命中的子仓 alias 或 null
} // 结束 matchExplicitAgentRepoAlias

/**
 * MSG-001 / S1-cli: 识别 Agent 所属子仓 alias（CONTRACT-MSG001-01，向后兼容无 `title` 旧调用与字符串 `cwd`）：
 * 1. `metadata.multiRepoRepoAlias`；
 * 2. `labels["paseo.multi-repo.repo-alias"]`；
 * 3. `labels["multi-repo-alias"]`（与服务端同序兼容旧键）；
 * 4. `metadata.multiRepoRepoId`（反查 `repos.id`）；
 * 5. `labels["paseo.multi-repo.repo-id"]`（反查 `repos.id`）；
 * 6. `cwd` 归一化最长目录边界前缀；
 * 7. 标题前导连续 `[token]` 唯一命中已知子仓 alias（绝不扫描正文，双仓前缀返回 `null`）。
 */
export function matchAgentRepoAlias(
  agentOrCwd:
    | string
    | (Pick<AgentLike, "cwd" | "metadata" | "labels"> & { readonly title?: string | null })
    | null
    | undefined, // 保持 title 可选，完全兼容旧对象签名与字符串 cwd 签名
  repos: readonly (Pick<RepoBinding, "alias" | "worktreePath"> & { readonly id?: string })[], // 目标工作区子仓定义列表
): string | null { // 命中合法子仓返回其 alias，否则返回 null
  if (!agentOrCwd) return null; // 空输入直接返回 null

  const validAliases = new Set(repos.map((r) => r.alias).filter((alias) => alias.length > 0)); // 构造当前合法 alias 集合
  const explicitMatch = matchExplicitAgentRepoAlias(agentOrCwd, repos, validAliases); // 先按 1–6 步执行显式与 cwd 匹配
  if (explicitMatch !== null) { // 命中显式信号时直接返回，不受标题影响
    return explicitMatch; // 返回显式归属子仓
  }
  if (typeof agentOrCwd === "string") { // 字符串 cwd 入参无标题可查，直接返回 null
    return null; // 未命中任何子仓
  }
  // 第 7 步：回退至标题前导连续 `[token]` 唯一匹配
  return matchRepoAliasFromTitlePrefix(agentOrCwd.title, validAliases); // 仅唯一命中 1 个已知子仓时返回
}

/**
 * MSG-001：将多仓工作区下的全部会话互斥分区为「聚合区森林」与「各子仓独立森林」（CONTRACT-MSG001-02）。
 * 原因：实现“唯一归位”拓扑——归属子仓的会话仅挂在对应子仓下方，未归属/跨仓会话留在聚合区顶部，并向聚合祖先回填归位计数。
 * 业务背景：子仓父会话派出的未打标孙会话自动继承同一子仓；无显式归属的双仓前缀标题 `[A][B]` 跳过父仓继承留在聚合区。
 * 影响范围：`buildUnifiedSidebarModel` 多仓条目构建及侧边栏渲染拓扑。
 */
export function partitionMultiRepoAgents<A extends AgentLike>( // 多仓工作区会话唯一归位纯函数
  agents: readonly A[], // 当前多仓工作区下的全部会话
  repos: readonly RepoBinding[], // 当前多仓工作区子仓定义（保留原始顺序）
  sortMode: SidebarSortMode = "default", // 同级会话排序方式，默认维持原顺序
  fallbackParentByChildKey?: ReadonlyMap<AgentScopedKey, AgentScopedKey>, // 可选 L2 同区孤儿接力父边兜底映射
  globalLiveAgentKeys?: ReadonlySet<string>, // 可选同 Host 全局存活会话键集合
): MultiRepoAgentPartition<A> { // 返回互斥划分后的聚合区森林与每仓分组
  const validAliases = new Set(repos.map((r) => r.alias).filter((alias) => alias.length > 0)); // 构造当前有效子仓 alias 集合
  const parentOf = buildAcyclicParentMap(agents, fallbackParentByChildKey, globalLiveAgentKeys); // 复用同 Host 无环父边映射防环与防跨主机串扰

  // SSF-001：分桶之前沿完整同 Host 无环父链一次性自底向上计算全量 effectiveBucketByAgentKey（覆盖跨仓归位后代）
  const fullChildrenByParentKey = new Map<AgentScopedKey, AgentScopedKey[]>(); // 改动原因：记录分桶前完整父子邻接关系；业务背景：让聚合区父节点继承跨仓归位后代的 running/needs_input/failed/attention；影响范围：partitionMultiRepoAgents
  const fullAgentByKey = new Map<AgentScopedKey, A>(); // 主机作用域键 -> 会话快照索引
  for (const agent of agents) { // 建立全量无环邻接表
    const selfKey = toHostScopedKey(agent.hostId, agent.id); // 生成同 Host 唯一键
    fullAgentByKey.set(selfKey, agent); // 登记会话快照
    const parentKey = parentOf.get(selfKey); // 读取已断环的合法父键
    if (parentKey) { // 挂入父节点邻接列表
      const list = fullChildrenByParentKey.get(parentKey); // 查询既有列表
      if (list) list.push(selfKey); // 追加子键
      else fullChildrenByParentKey.set(parentKey, [selfKey]); // 初始化子键列表
    } // 结束父邻接登记
  } // 结束全量邻接表构建
  const effectiveBucketByAgentKey = new Map<AgentScopedKey, Bucket>(); // 记忆化全链有效状态桶映射
  const visitingBucket = new Set<AgentScopedKey>(); // 递归防环守卫集合
  const computeEffectiveBucket = (key: AgentScopedKey): Bucket => { // 自底向上记忆化计算完整父链有效状态桶
    const cached = effectiveBucketByAgentKey.get(key); // 优先命中记忆化结果（每节点至多访问一次）
    if (cached !== undefined) return cached; // 返回已缓存状态桶
    const agent = fullAgentByKey.get(key); // 读取节点快照
    if (!agent) return "done"; // 异常缺失键兜底 done
    if (visitingBucket.has(key)) return agentBucket(agent); // 防御性成环回退自身状态
    visitingBucket.add(key); // 标记进入访问栈
    const childBuckets = (fullChildrenByParentKey.get(key) ?? []).map(computeEffectiveBucket); // 递归收集全量后代（含将跨仓归位的后代）状态
    visitingBucket.delete(key); // 离开访问栈
    const resolved = mostUrgent(agentBucket(agent), ...childBuckets); // 合并自身与全部跨仓后代的最高紧急度
    effectiveBucketByAgentKey.set(key, resolved); // 缓存最终有效状态桶
    return resolved; // 返回给上层祖先继续汇总
  }; // 结束 computeEffectiveBucket
  for (const key of fullAgentByKey.keys()) { // 遍历全量节点完成预计算
    computeEffectiveBucket(key); // 填充 effectiveBucketByAgentKey
  } // 结束跨仓全链 effectiveBucket 预计算

  const directAliasByKey = new Map<AgentScopedKey, string | null>(); // 记录每个会话自身的直接归属结果
  const ambiguousTitleByKey = new Map<AgentScopedKey, boolean>(); // 记录无显式归属且命中双仓标题歧义的会话

  for (const agent of agents) { // 第一遍：逐会话解析直接归属与标题歧义标记
    const selfKey = toHostScopedKey(agent.hostId, agent.id); // 主机作用域唯一键
    const explicitAlias = matchExplicitAgentRepoAlias(agent, repos, validAliases); // 先判断步骤 1–6 显式/cwd 归属
    const directAlias = explicitAlias ?? matchRepoAliasFromTitlePrefix(agent.title, validAliases); // 未显式命中再尝试单仓标题前缀
    const ambiguousTitle =
      explicitAlias === null && hasAmbiguousMultiRepoTitlePrefix(agent.title, validAliases); // 仅在无显式归属时判定双仓标题歧义
    directAliasByKey.set(selfKey, directAlias); // 缓存直接归属
    ambiguousTitleByKey.set(selfKey, ambiguousTitle); // 缓存双仓标题歧义标志
  } // 结束直接归属解析

  const resolvedAliasByKey = new Map<AgentScopedKey, string | null>(); // 记忆化最终归属表
  const visiting = new Set<AgentScopedKey>(); // 递归继承防环保护集合
  const resolveRepoAlias = (key: AgentScopedKey): string | null => { // 沿父链递归解析最终归属子仓
    if (resolvedAliasByKey.has(key)) { // 命中记忆化缓存直接返回
      return resolvedAliasByKey.get(key) ?? null; // 返回已算结果
    }
    const direct = directAliasByKey.get(key) ?? null; // 优先采信自身直接归属
    if (direct !== null) { // 已直接确定归属子仓
      resolvedAliasByKey.set(key, direct); // 写入缓存
      return direct; // 返回自身归属
    }
    if (ambiguousTitleByKey.get(key) === true) { // 无显式归属且双仓标题歧义 -> 显式阻断父仓继承
      resolvedAliasByKey.set(key, null); // 强制落聚合区
      return null; // 不继承父节点子仓
    }
    if (visiting.has(key)) { // 防御性断环保护
      return null; // 成环时安全落聚合区
    }
    visiting.add(key); // 标记正在递归中
    const parentKey = parentOf.get(key); // 读取同 Host 合法父节点键
    const inherited = parentKey ? resolveRepoAlias(parentKey) : null; // 递归继承父会话归属
    visiting.delete(key); // 离开递归栈
    resolvedAliasByKey.set(key, inherited); // 缓存继承结果
    return inherited; // 返回最终归属
  }; // 结束 resolveRepoAlias

  const unassignedAgents: A[] = []; // 聚合区会话桶
  const unassignedKeySet = new Set<AgentScopedKey>(); // 快速查询某祖先是否处于聚合区桶
  const agentsByAlias = new Map<string, A[]>(); // 按 repos.alias 建立每仓互斥桶
  for (const repo of repos) { // 预先按 repos 顺序初始化各子仓桶
    if (!agentsByAlias.has(repo.alias)) { // 防止异常重复 alias 覆盖已有桶
      agentsByAlias.set(repo.alias, []); // 初始化空桶
    }
  } // 结束子仓桶初始化

  const delegatedAgents: A[] = []; // 记录全部最终归位至子仓的会话，用于回溯累加聚合祖先计数
  for (const agent of agents) { // 第二遍：严格互斥切分每个会话到唯一目标桶
    const selfKey = toHostScopedKey(agent.hostId, agent.id); // 当前会话唯一键
    const resolved = resolveRepoAlias(selfKey); // 获取最终归属子仓
    const targetBucket = resolved !== null ? agentsByAlias.get(resolved) : undefined; // 查找对应子仓桶
    if (targetBucket) { // 归位至目标子仓桶
      targetBucket.push(agent); // 唯一落入该子仓
      delegatedAgents.push(agent); // 加入待统计聚合祖先的已归位列表
    } else { // 未归位或双仓歧义 -> 落入聚合区
      unassignedAgents.push(agent); // 唯一落入聚合区
      unassignedKeySet.add(selfKey); // 登记为聚合区祖先候选键
    }
  } // 结束互斥分桶

  // 第三遍：遍历所有已归位子仓的会话，沿原始父链向上累加其全部聚合区祖先的归位计数（含跨层递归祖先）
  const delegatedCountByKey = new Map<AgentScopedKey, number>(); // 聚合区祖先 -> 归位后代总数
  const delegatedRunningByKey = new Map<AgentScopedKey, number>(); // 聚合区祖先 -> 归位运行态后代数
  for (const agent of delegatedAgents) { // 逐个已归位子仓会话向聚合区祖先汇报
    const selfKey = toHostScopedKey(agent.hostId, agent.id); // 当前已归位会话键
    const active = isAgentActiveStatus(agent.status); // 判定当前归位会话是否处于活跃运行态
    const seenAncestors = new Set<AgentScopedKey>([selfKey]); // 防环保护集合
    let ancKey = parentOf.get(selfKey); // 从直属父节点开始沿完整父链向上遍历
    while (ancKey && !seenAncestors.has(ancKey)) { // 持续向上直至无父节点
      seenAncestors.add(ancKey); // 记录已访问祖先
      if (unassignedKeySet.has(ancKey)) { // 仅向留在聚合区的祖先累加归位计数
        delegatedCountByKey.set(ancKey, (delegatedCountByKey.get(ancKey) ?? 0) + 1); // 归位总数 +1
        if (active) { // 若当前归位后代处于活跃运行态
          delegatedRunningByKey.set(ancKey, (delegatedRunningByKey.get(ancKey) ?? 0) + 1); // 归位运行数 +1
        }
      }
      ancKey = parentOf.get(ancKey); // 继续向上追踪更高层祖先
    } // 结束祖先回溯循环
  } // 结束归位计数统计

  // 递归将归位计数回填到聚合区森林的对应节点（包含跨层递归子节点如 SubAgentBranch）
  const attachDelegatedCounts = (nodes: readonly AgentTreeNode<A>[]): AgentTreeNode<A>[] =>
    nodes.map((node) => { // 逐节点检查是否需要挂载归位计数
      const delegatedTotal = delegatedCountByKey.get(node.key) ?? 0; // 读取该节点归位后代总数
      const delegatedRunning = delegatedRunningByKey.get(node.key) ?? 0; // 读取该节点归位后代运行数
      const children = attachDelegatedCounts(node.children); // 递归处理全部子节点
      if (delegatedTotal > 0 || delegatedRunning > 0) { // 仅当存在归位后代时写入可选字段
        return {
          ...node,
          children,
          delegatedRepoDescendantCount: delegatedTotal, // 回填归位后代总数
          delegatedRepoRunningCount: delegatedRunning, // 回填归位后代运行数
        };
      }
      return { ...node, children }; // 无归位后代保持可选字段缺省
    }); // 结束 attachDelegatedCounts

  // 复用分桶前已校验的无环 L2 父边映射，仅当子会话与目标父会话落入同一渲染桶时应用，保持渲染森林与 allParentKeys 一致
  const filterBucketL2Fallback = (
    bucketAgents: readonly A[],
  ): ReadonlyMap<AgentScopedKey, AgentScopedKey> | undefined => {
    if (!fallbackParentByChildKey || fallbackParentByChildKey.size === 0 || bucketAgents.length < 2) {
      return undefined;
    }
    const bucketKeys = new Set<AgentScopedKey>();
    for (const agent of bucketAgents) {
      bucketKeys.add(toHostScopedKey(agent.hostId, agent.id));
    }
    let bucketFallback: Map<AgentScopedKey, AgentScopedKey> | undefined;
    for (const [childKey, fallbackParentKey] of fallbackParentByChildKey) {
      if (
        bucketKeys.has(childKey) &&
        bucketKeys.has(fallbackParentKey) &&
        parentOf.get(childKey) === fallbackParentKey
      ) {
        bucketFallback ??= new Map<AgentScopedKey, AgentScopedKey>();
        bucketFallback.set(childKey, fallbackParentKey);
      }
    }
    return bucketFallback;
  };

  const rawUnassignedForest = buildAgentForestInternal(
    unassignedAgents,
    sortMode,
    effectiveBucketByAgentKey,
    filterBucketL2Fallback(unassignedAgents),
    globalLiveAgentKeys,
  ); // 改动原因：传入分桶前全链有效态及同桶 L2 父边构建聚合区父子森林；业务背景：让含跨仓活跃后代的灰点父节点在 status 排序置前且永不折叠；影响范围：partitionMultiRepoAgents
  const unassignedForest = attachDelegatedCounts(rawUnassignedForest); // 回填聚合区祖先归位计数
  const repoGroups: MultiRepoSessionGroup<A>[] = repos.map((repo) => { // 严格按 meta.repos 顺序构建每仓独立森林
    const bucket = agentsByAlias.get(repo.alias) ?? []; // 读取对应子仓桶
    return {
      repo, // 保留完整 RepoBinding 供 UI 渲染子仓行与操作菜单
      agents: bucket, // 该子仓归位会话扁平列表
      agentForest: buildAgentForestInternal(
        bucket,
        sortMode,
        effectiveBucketByAgentKey,
        filterBucketL2Fallback(bucket),
        globalLiveAgentKeys,
      ), // 改动原因：子仓森林同样附着全链有效态与同桶 L2 父边并按同级有效态排序；业务背景：CONTRACT-SSF001-03；影响范围：partitionMultiRepoAgents
    };
  }); // 结束每仓分组构建

  return {
    unassignedAgents, // 聚合区未归位会话列表
    unassignedForest, // 聚合区森林（含归位计数）
    repoGroups, // 每仓会话分组（按 meta.repos 顺序）
  };
} // 结束 partitionMultiRepoAgents

/**
 * MSG-001：计算搜索态下需要临时展开的子仓 ID 与祖先父会话 key（CONTRACT-MSG001-05）。
 * 原因：抽离为纯函数后，既可由 `MultiRepoSidebar` 在渲染期直接复用（绝不写 `ui-store`），也可在 T1 单测锁定三级展开行为。
 * 业务背景：清空搜索时立即返回空集，组件自动恢复用户持久化折叠态（TC-MSG001-05/18）。
 * 影响范围：`MultiRepoSidebar.tsx` 多仓搜索渲染与 `sidebar-model.test.ts`。
 */
export function collectSearchExpandedKeys<A extends AgentLike>({ // 计算搜索命中需要临时展开的子仓与父会话集合（同时支持多仓与单仓父会话树）
  searchQuery,
  agentForest = [], // 改动原因：新增可选单仓会话森林入参以展开命中的单仓父会话树；业务背景：CONTRACT-SSF001-04（TC-SSF001-08）；影响范围：collectSearchExpandedKeys 与 MultiRepoSidebar
  unassignedAgentForest = [], // 改动原因：设为可选默认空数组兼容纯单仓调用；业务背景：SSF-001；影响范围：collectSearchExpandedKeys
  repoSessionGroups = [], // 改动原因：设为可选默认空数组兼容纯单仓调用；业务背景：SSF-001；影响范围：collectSearchExpandedKeys
}: {
  readonly searchQuery: string; // 当前侧边栏搜索关键词
  readonly agentForest?: readonly AgentTreeNode<A>[]; // 可选单仓工作区会话森林
  readonly unassignedAgentForest?: readonly AgentTreeNode<A>[]; // 多仓聚合区会话森林
  readonly repoSessionGroups?: readonly MultiRepoSessionGroup<A>[]; // 各子仓归位会话分组
}): SearchTempExpansionResult { // 返回需要渲染期临时展开的 repoIds 与 parentAgentKeys
  const repoIds = new Set<string>(); // 收集命中子仓或含命中会话的子仓 ID
  const parentAgentKeys = new Set<string>(); // 收集含命中后代的祖先父会话 Host-scoped key

  if (searchQuery.trim().length === 0) { // 非搜索态直接返回空集，避免干扰用户持久化折叠态
    return { repoIds, parentAgentKeys }; // 零临时展开
  } // 结束空查询早退

  const walkTree = (nodes: readonly AgentTreeNode<A>[]): boolean => { // 深度遍历树并返回当前子树是否命中搜索
    let anyMatched = false; // 标记当前层任一节点或后代是否命中
    for (const node of nodes) { // 逐节点检查自身及后代
      const selfMatched = matchesSearchFilter(searchQuery, [node.agent.title]); // 校验当前会话标题是否命中
      const childMatched = walkTree(node.children); // 递归检查全部后代子会话
      if (childMatched && node.children.length > 0) { // 仅当存在命中的后代子会话时临时展开当前祖先父节点
        parentAgentKeys.add(node.key); // 记录需要临时展开的祖先父会话键
      }
      if (selfMatched || childMatched) { // 自身或任一后代命中即向上冒泡
        anyMatched = true; // 通知上层祖先或所属子仓需要临时展开
      }
    } // 结束当前层遍历
    return anyMatched; // 返回子树命中布尔值
  }; // 结束 walkTree

  if (agentForest.length > 0) { // 改动原因：扫描单仓会话森林收集需临时展开的单仓祖先父节点；业务背景：SSF-001 单仓父会话搜索展开；影响范围：collectSearchExpandedKeys
    walkTree(agentForest); // 写入命中的单仓祖先父会话键
  } // 结束单仓森林扫描
  if (unassignedAgentForest.length > 0) { // 扫描聚合区森林，收集需临时展开的聚合区祖先父节点
    walkTree(unassignedAgentForest);
  }

  for (const group of repoSessionGroups) { // 逐子仓检查子仓自身字段与子仓内部会话树
    const repoSelfMatched = matchesSearchFilter(searchQuery, [group.repo.alias, group.repo.branch]); // 按子仓名或分支命中
    const repoTreeMatched = walkTree(group.agentForest); // 扫描子仓内会话树并顺带登记子仓内祖先父节点
    if (repoSelfMatched || repoTreeMatched) { // 子仓自身命中或其下任一会话命中均临时展开该子仓
      repoIds.add(group.repo.id); // 记录需要临时展开的子仓 ID
    }
  } // 结束子仓循环

  return { repoIds, parentAgentKeys }; // 返回只读集合视图供渲染期消费
} // 结束 collectSearchExpandedKeys

/**
 * 生成父会话第 3 行子会话状态副文案（对齐 Atrium 交互与 MSG-001 归位子仓六行真值表，CONTRACT-MSG001-03）。
 */
export function formatSubSessionCaption({
  total,
  running,
  expanded,
  delegatedRepoTotal = 0, // MSG-001 新增可选参数：归位至各子仓的后代会话总数，默认 0 保持旧调用兼容
  delegatedRepoRunning = 0, // MSG-001 新增可选参数：归位至各子仓且处于活跃运行态的后代会话数
}: {
  total: number;
  running: number;
  expanded: boolean;
  delegatedRepoTotal?: number; // 可选归位子仓后代总数
  delegatedRepoRunning?: number; // 可选归位子仓活跃运行数
}): string {
  const safeDelegatedTotal = delegatedRepoTotal > 0 ? delegatedRepoTotal : 0; // 防御负值或 NaN
  const safeDelegatedRunning = delegatedRepoRunning > 0 ? delegatedRepoRunning : 0; // 防御负值或 NaN

  if (total <= 0) { // 无本地直属子会话分支（真值表第 1、3、4 行）
    if (safeDelegatedTotal <= 0) { // 既无本地下级也无归位子仓后代
      return ""; // 不渲染副文案
    }
    return safeDelegatedRunning > 0 // 仅有归位子仓后代时按是否有运行中输出对应文案
      ? `子仓运行中：${safeDelegatedRunning} · 子仓会话：${safeDelegatedTotal}` // 真值表第 4 行
      : `子仓会话：${safeDelegatedTotal}`; // 真值表第 3 行
  }

  // 存在本地下级会话时沿用现网文案作为前缀（真值表第 2、5、6 行）
  const localCaption = !expanded
    ? running > 0
      ? `运行中的下级会话：${running} · 已折叠：${total}`
      : `已折叠下级会话：${total}`
    : running > 0
      ? `运行中的下级会话：${running}`
      : `下级会话：${total}`;

  if (safeDelegatedTotal <= 0) { // 无归位子仓后代时与现网输出 100% 一致（真值表第 2 行）
    return localCaption; // 保持完全向后兼容
  }

  return safeDelegatedRunning > 0 // 混合场景追加归位子仓运行/总数提示
    ? `${localCaption} · 子仓运行中：${safeDelegatedRunning}/${safeDelegatedTotal}` // 真值表第 6 行
    : `${localCaption} · 子仓：${safeDelegatedTotal}`; // 真值表第 5 行
}

/**
 * 侧边栏轻搜索过滤（不区分大小写，任一字段命中关键词即返回 true）。
 */
export function matchesSearchFilter(
  query: string,
  fields: readonly (string | null | undefined)[],
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return fields.some((field) => typeof field === "string" && field.toLowerCase().includes(needle));
}

/** Atrium 约定：无目录自由对话固定归档目录名（每台 daemon 主目录下 `~/.paseo-chat`）。 */
export const CHAT_DIR_NAME = ".paseo-chat";

/**
 * 判断项目路径是否属于宿主无目录自由对话区（`.paseo-chat`），对齐 Atrium `isChatFolder`。
 */
export function isChatFolderPath(
  rootPath: string | null | undefined,
  ownChatDir?: string | null,
): boolean {
  if (!rootPath) return false;
  const normRoot = normalizeFsPath(rootPath);
  if (ownChatDir && normRoot === normalizeFsPath(ownChatDir)) {
    return true;
  }
  const trimmed = rootPath.trim().replace(/[\\/]+$/, "");
  const name = trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1);
  return name === CHAT_DIR_NAME;
}

/**
 * 判断路径是否属于受管 Bots 托管目录：
 * 1) `paseo-bots` v0.3.1：`.../paseo-bots/shared/Bots` 或其直接子目录 `.../bot-...`；
 * 2) `personal-assistants`（Paseo Bots）：`.../personal-assistants/bots` 或其单 Bot 工作区 `.../personal-assistants/bots/<id>/workspace`。
 * 业务背景：仅按真实托管路径白名单放行，严禁凭 `projectDisplayName === "Bots"` 或伪装中间层/更深层目录放开任意后台目录。
 * 影响范围：`isBotsProject`、`isVisibleSidebarWorkspace`、`resolveBotWorkspaceDisplayName` 与侧栏单测。
 */
export function isPaseoBotsManagedPath(rawPath: string | null | undefined): boolean {
  if (!rawPath) return false; // 空路径直接拒绝
  const norm = normalizeFsPath(rawPath); // 复用跨平台路径归一化消解斜杠与 `..`
  return /(?:^|\/)(?:paseo-bots\/shared\/Bots(?:\/[^/]+)?|personal-assistants\/bots(?:\/[^/]+\/workspace)?)$/.test(norm); // 仅匹配两类受管 Bots 根目录或精确单 Bot 工作区目录
}

/**
 * 判定侧栏是否应接纳该工作区快照（BO-01）：
 * 原因：paseo-bots v0.3.1 为每个 Bot 创建 `background: true` 的目录工作区，原 `!w.background` 会整段过滤导致 Bots 栏无会话。
 * 业务背景：保持正在归档项与普通后台工作区隐藏，兼容既有非后台 Bots 项，且严格拒绝仅靠 `displayName` 伪装的后台目录。
 * 影响范围：`MultiRepoSidebar.tsx` `visibleWorkspace` 与侧栏可见性单测。
 */
export function isVisibleSidebarWorkspace(
  workspace: Pick<WorkspaceLike, "background" | "archivingAt" | "kind" | "projectRootPath" | "directory">,
): boolean {
  if (workspace.archivingAt) {
    return false; // 正在归档的工作区一律隐藏
  }
  if (!workspace.background) {
    return true; // 非后台工作区（含既有非后台 Bots 与常规项目）保持可见
  }
  const targetPath = workspace.directory?.trim() || workspace.projectRootPath; // 优先校验工作区真实目录，空时回退项目根路径
  return workspace.kind === "directory" && isPaseoBotsManagedPath(targetPath); // 仅放行 paseo-bots 托管的 directory 类型后台工作区
}

/**
 * 判断工作区或项目是否属于 `paseo-bots` 插件固定目录（`.../paseo-bots/shared/Bots` 或 `Bots` 目录项目）。
 */
export function isBotsProject(
  item: {
    readonly projectRootPath?: string | null;
    readonly projectDisplayName?: string | null;
    readonly kind: string;
    readonly directory?: string; // 可选工作区目录，兼容单 Bot 子目录与 useProjects 仅传 rootPath 的调用方
  },
): boolean {
  if (isPaseoBotsManagedPath(item.projectRootPath) || isPaseoBotsManagedPath(item.directory)) { // 命中 paseo-bots 托管路径（含共享根及直接 Bot 子目录）即归入 Bots 固定区
    return true;
  }
  return item.kind === "directory" && (item.projectDisplayName?.trim() ?? "") === "Bots";
}

/**
 * 解析受管 Bot 工作区的展示名称（BO-02）：
 * 原因：paseo-bots v0.3.1 的 ensureBotWorkspace 与 syncBotWorkspaceTitle 会将 bot.name 写入工作区 title，改名会随 snapshot 自动同步。
 * 业务背景：只取非空 trimmed title 作为 Bot 名称；数据缺失时不回退内部目录 slug（workspace.name）或 provider，防止暴露机器标识。
 * 影响范围：`MultiRepoSidebar.tsx` 固定 Bots 会话行、`buildUnifiedSidebarModel` 与侧栏单测。
 */
export function resolveBotWorkspaceDisplayName( // 导出 Bot 工作区名称解析纯函数
  workspace: Pick<WorkspaceLike, "title" | "kind" | "directory" | "projectRootPath">, // 校验受管路径与工作区类型，防止普通同名/历史目录误把工作区 title 当 Bot 名称
): string | null { // 存在有效受管 Bot 名称返回裁剪后字符串，否则返回 null
  const targetPath = workspace.directory?.trim() || workspace.projectRootPath; // 与 isVisibleSidebarWorkspace 保持同一托管目录回退顺位
  if (workspace.kind !== "directory" || !isPaseoBotsManagedPath(targetPath)) { // 仅真实 paseo-bots 托管的 directory 工作区才展示 Bot 名称
    return null; // 普通同名/历史 Bots 目录或非 directory 工作区一律按原会话标题展示
  }
  const title = workspace.title?.trim(); // 裁剪前后空白，避免纯空格误判为有效 Bot 名称
  return title && title.length > 0 ? title : null; // 非空则返回真实 Bot 名称，缺失返回 null
} // 结束 resolveBotWorkspaceDisplayName

/**
 * 格式化直属会话行的展示与可访问标题（BO-02）：
 * 原因：固定 Bots 区下多个不同 Bot 可能拥有同名会话（如多个「hello」），需要以「Bot 名称 · 会话标题」区分展示与无障碍名称。
 * 业务背景：传入非空 botName 时拼接「Bot 名称 · 会话标题」；无 botName 或 Bot 名称缺失时保持原有「会话标题（回退 provider）」展示。
 * 影响范围：`DirectWorkspaceAgentRow`、固定 Bots 区与普通/自由对话行兼容。
 */
export function formatDirectAgentRowTitle( // 导出直属会话行标题格式化纯函数
  agent: Pick<AgentLike, "title" | "provider">, // 读取会话标题及缺失标题时的 provider 兜底
  botName?: string | null, // 可选传入 Bot 展示名（仅固定 Bots 区透传）
): string { // 返回供 UI 文本与 accessibilityLabel 共用的唯一显示标题
  const sessionTitle = agent.title?.trim() || agent.provider; // 沿用既有直属会话标题规则：非空 title 优先，否则回退 provider
  const trimmedBotName = botName?.trim(); // 规范化可选 Bot 名称，忽略空白串
  return trimmedBotName ? `${trimmedBotName} · ${sessionTitle}` : sessionTitle; // 仅在 Bot 名称有效时拼接「Bot 名称 · 会话标题」
} // 结束 formatDirectAgentRowTitle

/**
 * 判定固定「自由对话」区是否展示（BO-02 修正）：
 * 原因：此前 0 条自由对话时把「新建对话」按钮借位放到 Bots 标题行内，导致自由对话入口与 Bots 混放。
 * 业务背景：无搜索时即便 0 条自由对话也始终显示标准「自由对话」区及唯一「新建对话」按钮；有搜索时沿用与 Bots 相同的匹配显隐惯例。
 * 影响范围：`MultiRepoSidebar.tsx` 固定置顶区显隐与 E2E 自由对话入口检查。
 */
export function shouldShowPinnedChatSection({ // 导出固定自由对话区显隐判定纯函数
  searchQuery, // 当前侧栏筛选词
  chatEntryCount, // 搜索过滤后命中的自由对话工作区数量
}: {
  readonly searchQuery: string; // 搜索输入原串
  readonly chatEntryCount: number; // 匹配自由对话条目数
}): boolean { // 返回是否渲染标准「自由对话」固定区
  return !searchQuery.trim() || chatEntryCount > 0 || matchesSearchFilter(searchQuery, ["自由对话"]); // 无搜索常驻显示；搜索态命中会话或标题「自由对话」时显示
} // 结束 shouldShowPinnedChatSection

export interface UnifiedWorkspaceEntry<
  W extends WorkspaceLike = WorkspaceLike,
  A extends AgentLike = AgentLike,
> {
  readonly scopedKey: string;
  readonly workspace: W;
  readonly meta: MultiRepoMeta | null;
  /** 是否具备聚合工作区元数据（含 1-repo 特例，供 P1-4 保留挂载兄弟仓与安全归档能力）。 */
  readonly hasAggregateMeta: boolean;
  /** 单仓库视为多仓库（1 repo）的特例：仅当含 >=2 个子仓时标为多仓图标与多仓拓扑。 */
  readonly isMultiRepo: boolean;
  readonly repos: readonly RepoBinding[];
  readonly agents: readonly A[];
  readonly agentForest: readonly AgentTreeNode<A>[];
  /** MSG-001：多仓聚合区未归位会话森林（单仓与 1-repo 特例下等于 `agentForest`）。 */
  readonly unassignedAgentForest: readonly AgentTreeNode<A>[]; // 供多仓上半区展示未归位会话树
  /** MSG-001：多仓按 `meta.repos` 顺序拆分的每仓会话分组（单仓与 1-repo 特例下为空数组 `[]`）。 */
  readonly repoSessionGroups: readonly MultiRepoSessionGroup<A>[]; // 供多仓下半区在各子仓行下展示归位会话树
  /** MRH-001：D2 升级为嵌套子工作区行的下级工作区列表。 */
  readonly childWorkspaces?: readonly UnifiedWorkspaceEntry<W, A>[];
  /** MRH-001：D2 跨仓派生时的来源徽标。 */
  readonly sourceBadge?: WorkspaceSourceBadge | null;
  /** 通用外部插件声明并归一化后的工作区徽标列表（透传自 `workspace.externalBadges`）。 */
  readonly externalBadges?: readonly ExternalWorkspaceBadge[];
  /** 同目录并发冲突预警（纯前端基于活跃会话与无隔离 local Git 目录计算）。 */
  readonly cwdConflict?: CwdConflictInfo;
}

/**
 * 服务端解析出的工作区真实 Git 归属信息（同仓多 worktree 共享同一 `commonDir`）。
 * 原因：侧边栏统一列表需要按真实 git 仓库聚合工作区并展示真实项目名，避免显示随机 worktree hash 名。
 * 业务背景：Paseo 0.18.1 对 worktree 工作区可能生成独立的 `projectId` 与 hash 展示名。
 * 影响范围：`buildUnifiedSidebarModel` 与 `MultiRepoSidebar` 批量目录归属探测。
 */
export interface GitProjectResolution {
  readonly commonDir: string;
  readonly repoName: string;
}

/** 统一列表中的单仓项目分组项（聚合同一 git 仓或同一 Paseo 项目的可见单仓工作区）。 */
export interface UnifiedProjectGroupItem<
  W extends WorkspaceLike = WorkspaceLike,
  A extends AgentLike = AgentLike,
> {
  readonly kind: "project-group";
  readonly groupKey: string;
  readonly hostId: string;
  /** 组内首个可见工作区的 projectId，供分组头 `+` 按钮直达新建工作区。 */
  readonly projectId: string;
  readonly projectKey: string;
  readonly project: ProjectSnapshotLike | null;
  readonly displayName: string;
  readonly entries: readonly UnifiedWorkspaceEntry<W, A>[];
}

/** 统一列表中的多仓聚合工作区项（与单仓项目分组同级混排，不拆双块）。 */
export interface UnifiedMultiRepoItem<
  W extends WorkspaceLike = WorkspaceLike,
  A extends AgentLike = AgentLike,
> {
  readonly kind: "multi-repo";
  readonly scopedKey: string;
  readonly entry: UnifiedWorkspaceEntry<W, A>;
}

/** 统一列表平级条目联合类型：单仓项目分组与多仓工作区同等地位混排。 */
export type UnifiedSidebarItem<
  W extends WorkspaceLike = WorkspaceLike,
  A extends AgentLike = AgentLike,
> = UnifiedProjectGroupItem<W, A> | UnifiedMultiRepoItem<W, A>;

export interface UnifiedSidebarModel<
  W extends WorkspaceLike = WorkspaceLike,
  A extends AgentLike = AgentLike,
> {
  /** 固定置顶区 1：无目录自由对话（`.paseo-chat`，严格过滤空工作区仅留可用会话）。 */
  readonly chatEntries: readonly UnifiedWorkspaceEntry<W, A>[];
  /** 固定置顶区 2：`Bots` 项目工作区（保留可见会话，供固定入口直达）。 */
  readonly botsEntries: readonly UnifiedWorkspaceEntry<W, A>[];
  /** 统一工作区条目扁平列表（保留向后兼容供既有单测与能力检查使用）。 */
  readonly workspaceEntries: readonly UnifiedWorkspaceEntry<W, A>[];
  /** 按项目分组后的统一列表（单仓项目分组与多仓工作区平级按自然顺序混排）。 */
  readonly unifiedItems: readonly UnifiedSidebarItem<W, A>[];
  /** 因默认隐藏单仓空工作区而被过滤的常规空工作区数量（多仓工作区即使 0 会话也保留）。 */
  readonly hiddenEmptyCount: number;
  /** 全部展开父节点（供工具栏一键展开/折叠子会话）。 */
  readonly allParentKeys: readonly string[];
  /** MRH-001：全部拥有嵌套子工作区（D2）的父工作区 scopedKey 列表。 */
  readonly allParentWorkspaceKeys?: readonly string[];
  /** MRH-001：全侧边栏搜索临时展开结果（含单仓/多仓/D1/D2/D3），绝不写回 ui-store。 */
  readonly tempExpansion?: SearchTempExpansionResult;
}

/** 工作区行能力判定结果（按 meta 判定聚合能力，与单仓视觉外观解耦）。 */
export interface WorkspaceCapabilities {
  /** 是否保留聚合工作区操作菜单（挂载兄弟仓 / Diff / 安全归档），含 1-repo 聚合工作区。 */
  readonly showAggregateMenu: boolean;
  /** 是否使用多仓展开拓扑外观（仅 >=2 个子仓时为 true，1-repo 保持单仓外观）。 */
  readonly showMultiRepoVisual: boolean;
}

/**
 * 解析工作区行的能力边界（P1-4）：
 * 原因：1-repo 聚合工作区外观按单仓展示，但仍须保留挂载兄弟仓、Diff 面板与聚合归档菜单。
 * 业务背景：避免按 `repos.length > 1` 误隐藏 `.multi-repo.json` 单子仓工作区的聚合能力。
 * 影响范围：`MultiRepoSidebar` 统一列表行能力分发与单元测试。
 */
export function resolveWorkspaceCapabilities(
  entry: Pick<UnifiedWorkspaceEntry, "meta" | "isMultiRepo">,
): WorkspaceCapabilities {
  return {
    showAggregateMenu: entry.meta !== null, // 只要存在 .multi-repo.json 元数据即保留聚合菜单与安全归档
    showMultiRepoVisual: entry.isMultiRepo, // 视觉拓扑仍由 >=2 个子仓的 isMultiRepo 决定
  };
}

/** 多仓元数据查询状态（对应 TanStack Query 的 pending / error / success）。 */
export type MultiRepoQueryStatus = "pending" | "error" | "success";

/** 工作区归档路由决策结果（P1-2 防未就绪走原生归档，P0 单仓统一收口确认弹窗）。 */
export interface WorkspaceArchiveDecision {
  /** 改动原因：将普通单仓归档模式由 single-native 改为 single-modal；业务背景：单仓/linked worktree 归档一律经服务端实时检查与确认弹窗；影响范围：resolveWorkspaceArchiveDecision 及调用方。 */
  readonly mode: "multi-modal" | "single-modal" | "blocked"; // 多仓弹窗 / 单仓确认弹窗 / 禁用拦截
  /** 是否禁用归档按钮。 */
  readonly archiveDisabled: boolean;
  /** 区分本机分类未就绪与远程工作区分类未经确认，用于归档入口提示。 */
  readonly blockReason: "loading" | "error" | "host-unresolved" | "remote-unverified" | null; // 远程分类缺失时单独说明归档禁用原因
}

/**
 * 判定工作区点击归档时的安全路由（P1-2 + P0 单仓二次确认）：
 * 原因：多仓元数据查询未返回或失败时，`multiRepoMap` 为空，绝不能跳过分类确认；确认普通单仓后亦须走单仓安全归档弹窗。
 * 业务背景：防止普通单仓与 linked worktree 绕过 Git 脏状态、未推送提交与活跃会话二次确认。
 * 影响范围：`ActionMenu` 归档菜单禁用态与 `handleArchiveSingleWorkspace` 路由入口。
 */
export function resolveWorkspaceArchiveDecision({
  workspaceHostId,
  currentHostId,
  meta,
  queryStatus,
}: {
  readonly workspaceHostId: string;
  readonly currentHostId: string | null;
  readonly meta: MultiRepoMeta | null;
  readonly queryStatus: MultiRepoQueryStatus;
}): WorkspaceArchiveDecision {
  if (meta !== null) {
    return {
      mode: "multi-modal", // 已识别到聚合元数据（含 1-repo）时一律走 ArchiveConfirmModal
      archiveDisabled: false,
      blockReason: null,
    };
  }
  if (!currentHostId) {
    return {
      mode: "blocked", // 尚未确定当前 Host 时无法发起或采信多仓分类，fail-closed 禁用归档
      archiveDisabled: true,
      blockReason: "host-unresolved",
    };
  }
  if (workspaceHostId !== currentHostId) { // 侧栏只查询插件安装 Host 的多仓元数据，无法确认远程工作区分类
    return { mode: "blocked", archiveDisabled: true, blockReason: "remote-unverified" }; // 禁用远程原生归档，避免跳过子仓检查
  } // 之后仅用本机查询状态判定本机工作区的归档入口
  if (queryStatus !== "success") { // 本机查询未成功时仍需禁用归档
    return {
      mode: "blocked", // 当前 Host 的多仓元数据仍在加载或查询失败时禁止走归档
      archiveDisabled: true,
      blockReason: queryStatus === "error" ? "error" : "loading",
    };
  }
  return {
    mode: "single-modal", // 改动原因：本机确认无聚合元数据后一律走单仓安全归档确认弹窗；业务背景：消除无确认直调 SDK archive() 误删 worktree 风险；影响范围：MultiRepoSidebar 与 sidebar-model.test.ts
    archiveDisabled: false,
    blockReason: null,
  };
}

function isPathInsideOrEqual(candidatePath: string, rootPath: string): boolean {
  if (!candidatePath || !rootPath) return false;
  if (candidatePath === rootPath) return true;
  return rootPath === "/" ? candidatePath.startsWith("/") : candidatePath.startsWith(`${rootPath}/`);
}

/**
 * 将 Agent 按 `workspaceId -> 父会话继承 -> metadata/labels 工作区提示 -> cwd 目录边界` 归属回对应工作区；
 * 用于解决原实现仅按 `agent.workspaceId` 硬分组导致跨 workspaceId 子会话无法挂回所属多仓/工作区的问题。
 */
export function groupAgentsByWorkspace<W extends WorkspaceLike, A extends AgentLike>(
  workspaces: readonly W[],
  multiRepoMap: ReadonlyMap<string, MultiRepoMeta> | Readonly<Record<string, MultiRepoMeta>>,
  agents: readonly A[],
): ReadonlyMap<string, readonly A[]> {
  const workspaceByKey = new Map<string, W>();
  const pathCandidatesByHost = new Map<
    string,
    Array<{ readonly wsKey: string; readonly path: string; readonly length: number }>
  >();

  for (const ws of workspaces) {
    const wsKey = toHostScopedKey(ws.hostId, ws.id);
    workspaceByKey.set(wsKey, ws);

    const meta = lookupMultiMeta(multiRepoMap, wsKey);
    const paths = new Set<string>();
    if (ws.directory) paths.add(normalizeFsPath(ws.directory));
    if (meta?.rootDir) paths.add(normalizeFsPath(meta.rootDir));
    if (meta) {
      for (const repo of meta.repos) {
        if (repo.worktreePath) paths.add(normalizeFsPath(repo.worktreePath));
      }
    }

    let hostList = pathCandidatesByHost.get(ws.hostId);
    if (!hostList) {
      hostList = [];
      pathCandidatesByHost.set(ws.hostId, hostList);
    }
    for (const p of paths) {
      if (p) {
        hostList.push({ wsKey, path: p, length: p.length });
      }
    }
  }

  const agentByKey = new Map<string, A>();
  for (const agent of agents) {
    agentByKey.set(toHostScopedKey(agent.hostId, agent.id), agent);
  }

  const resolvedCache = new Map<string, string | null>();
  const resolveWorkspaceKey = (agent: A, visiting: Set<string>): string | null => {
    const agentKey = toHostScopedKey(agent.hostId, agent.id);
    if (resolvedCache.has(agentKey)) {
      return resolvedCache.get(agentKey) ?? null;
    }
    if (visiting.has(agentKey)) return null;
    visiting.add(agentKey);

    let resolved: string | null = null;

    // 1. 优先匹配同 Host 下直属 workspaceId
    if (agent.workspaceId) {
      const directKey = toHostScopedKey(agent.hostId, agent.workspaceId);
      if (workspaceByKey.has(directKey)) {
        resolved = directKey;
      }
    }

    // 2. 若未绑定已知工作区，沿父会话链继承所属工作区（防跨 Host / 防成环）
    if (!resolved) {
      const parentId = resolveParentAgentId(agent);
      if (parentId) {
        const parentAgent = agentByKey.get(toHostScopedKey(agent.hostId, parentId));
        if (parentAgent) {
          resolved = resolveWorkspaceKey(parentAgent, visiting);
        }
      }
    }

    // 3. 回退读取显式多仓工作区提示（metadata / labels）
    if (!resolved) {
      const hintWsId =
        (typeof agent.metadata?.multiRepoWorkspaceId === "string"
          ? agent.metadata.multiRepoWorkspaceId
          : null) ??
        agent.labels?.["paseo.multi-repo.workspace-id"] ??
        null;
      if (hintWsId) {
        const hintKey = toHostScopedKey(agent.hostId, hintWsId);
        if (workspaceByKey.has(hintKey)) {
          resolved = hintKey;
        }
      }
    }

    // 4. 最后按 cwd 最长目录前缀归属到同 Host 下的工作区或子仓目录
    if (!resolved && agent.cwd) {
      const normCwd = normalizeFsPath(agent.cwd);
      const candidates = pathCandidatesByHost.get(agent.hostId) ?? [];
      let best: { wsKey: string; length: number } | null = null;
      for (const candidate of candidates) {
        if (isPathInsideOrEqual(normCwd, candidate.path)) {
          if (!best || candidate.length > best.length) {
            best = { wsKey: candidate.wsKey, length: candidate.length };
          }
        }
      }
      if (best) {
        resolved = best.wsKey;
      }
    }

    visiting.delete(agentKey);
    resolvedCache.set(agentKey, resolved);
    return resolved;
  };

  const grouped = new Map<string, A[]>();
  for (const agent of agents) {
    const wsKey = resolveWorkspaceKey(agent, new Set());
    if (!wsKey) continue;
    const list = grouped.get(wsKey);
    if (list) list.push(agent);
    else grouped.set(wsKey, [agent]);
  }
  return grouped;
}

/**
 * 解析单仓项目分组的展示标题：
 * 1) 命中 git 归属信息时优先使用真实仓库名 `gitInfo.repoName`（绝不展示随机 worktree hash 名）；
 * 2) 确认非 git（`gitInfo === null` 或 `projectKind === "non_git"`/`"directory"`）时展示工作区目录名 `basenameOfPath(ws.directory)`（兜底 `projectDisplayName`）；
 * 3) git 探测尚未返回（`gitInfo === undefined`）时临时回退 `projectDisplayName || basenameOfPath(ws.directory)`。
 * 原因：Paseo 对 worktree 场景或无 git 目录的 `projectDisplayName` 可能与真实归属项目名不一致。
 * 业务背景：恢复侧边栏按项目分组时，需要清晰呈现仓库名或非 git 工作区目录名。
 * 影响范围：`buildUnifiedSidebarModel` 生成的 `project-group` 标题及单元测试。
 */
export function resolveProjectGroupDisplayName<W extends WorkspaceLike>({
  workspace,
  gitInfo,
  project,
}: {
  readonly workspace: W;
  readonly gitInfo: GitProjectResolution | null | undefined;
  readonly project?: ProjectSnapshotLike | null;
}): string {
  if (gitInfo && gitInfo.repoName.trim().length > 0) {
    return gitInfo.repoName.trim(); // 命中 git 探测结果时优先返回真实 git 仓库名
  }
  const dirBase = basenameOfPath(workspace.directory || workspace.projectRootPath || ""); // 提取工作区目录末级名
  const fallbackProjectName =
    project?.displayName?.trim() || workspace.projectDisplayName?.trim() || ""; // 提取 Paseo 既有项目展示名
  const resolvedKind = workspace.projectKind ?? project?.kind; // 合并工作区与项目快照自带的类型标记

  if (gitInfo === null || resolvedKind === "non_git" || resolvedKind === "directory") {
    return dirBase || fallbackProjectName || workspace.name; // 确认非 git 目录时优先展示工作区目录名
  }
  return fallbackProjectName || dirBase || workspace.name; // git 查询尚未返回时临时回退 projectDisplayName || basename
}

/**
 * 改动原因：抽离单仓/1-repo 容器传给 `resolveGitProjectsRpc` 与查找 `gitProjectByScopedDir` 的统一探测目录解析函数。
 * 业务背景：1-repo 容器根目录本身不是 Git 仓，需改用 `meta.repos[0].worktreePath || meta.repos[0].repoRoot` 以归入真实 Git 项目组（TC-MRS001-15）。
 * 影响范围：`buildUnifiedSidebarModel`、`MultiRepoSidebar.tsx` `currentHostSingleDirs` 及单测。
 */
export function resolveSingleWorkspaceGitProbeDir( // 导出单仓 Git 归属探测目录纯函数
  workspace: Pick<WorkspaceLike, "directory">, // 工作区目录快照
  meta: MultiRepoMeta | null, // 可选多仓/1-repo 元数据
): string { // 返回裁剪后的探测目录路径（无可用目录返回空串）
  if (meta && meta.repos.length === 1) { // 1-repo 容器优先探测唯一子仓 worktreePath，空时回退 repoRoot
    const soleRepo = meta.repos[0]!; // 取唯一成员仓
    return (soleRepo.worktreePath?.trim() || soleRepo.repoRoot?.trim() || workspace.directory?.trim() || ""); // 返回真实子仓 Git 路径
  } // 结束 1-repo 分支
  return workspace.directory?.trim() ?? ""; // 普通单仓沿用工作区自身目录
} // 结束探测目录解析函数

/**
 * 改动原因：抽离单仓/1-repo 容器真实分支解析纯函数（`meta?.repos[0]?.branch ?? workspace.branch`）。
 * 业务背景：1-repo 容器宿主目录无 `.git` 导致 `workspace.branch` 为空，需读取 `meta.repos[0].branch` 展示真实分支（TC-MRS001-15）。
 * 影响范围：`MultiRepoSidebar.tsx` `SingleWorkspaceRow` 与 `sidebar-model.test.ts`。
 */
export function resolveSingleWorkspaceBranch( // 导出单仓真实分支解析纯函数
  workspace: Pick<WorkspaceLike, "branch">, // 工作区分支快照
  meta: MultiRepoMeta | null, // 可选 1-repo 容器元数据
): string | null { // 存在真实分支时返回分支名，否则返回 null
  const fromMeta = meta?.repos[0]?.branch?.trim(); // 优先读取 1-repo 容器子仓真实分支
  if (fromMeta) return fromMeta; // 命中子仓分支直接返回
  const fromWorkspace = workspace.branch?.trim(); // 其次读取原生单仓分支
  return fromWorkspace || null; // 无分支返回 null
} // 结束真实分支解析函数

/**
 * 改动原因：封装单仓行分支展示兜底文案（缺失分支回退 `"HEAD"`）。
 * 业务背景：保证 `SingleWorkspaceRow` 与单测共享一致分支展示口径（TC-MRS001-15）。
 * 影响范围：`MultiRepoSidebar.tsx` 与 `sidebar-model.test.ts`。
 */
export function resolveSingleWorkspaceBranchLabel( // 导出分支标签兜底纯函数
  workspace: Pick<WorkspaceLike, "branch">, // 工作区分支快照
  meta: MultiRepoMeta | null, // 可选容器元数据
): string { // 返回分支展示标签
  return resolveSingleWorkspaceBranch(workspace, meta) ?? "HEAD"; // 缺失回退 HEAD
} // 结束分支标签兜底函数

function resolveWorkspaceEntryCreatedMs<W extends WorkspaceLike, A extends AgentLike>(
  entry: UnifiedWorkspaceEntry<W, A>,
): number | null {
  return parseTimestampMs(entry.workspace.createdAt);
}

function resolveWorkspaceEntryActivityMs<W extends WorkspaceLike, A extends AgentLike>(
  entry: UnifiedWorkspaceEntry<W, A>,
): number | null {
  const activityCandidates: (number | null)[] = [
    parseTimestampMs(entry.workspace.lastPromptAt),
    ...entry.agents.map(resolveAgentActivityMs),
  ];
  // 有活动数据时取工作区 lastPromptAt 与全部会话活动的最大值；无活动数据时回退工作区创建时间
  return maxTimestampMs(activityCandidates) ?? parseTimestampMs(entry.workspace.createdAt);
}

function resolveWorkspaceEntryDisplayTitle<W extends WorkspaceLike, A extends AgentLike>(
  entry: UnifiedWorkspaceEntry<W, A>,
): string {
  if (entry.isMultiRepo) {
    return entry.workspace.title?.trim() || entry.meta?.slug?.trim() || entry.workspace.name;
  }
  const soleRootTitle = entry.agentForest.length === 1 ? entry.agentForest[0]!.agent.title?.trim() : "";
  return entry.workspace.title?.trim() || soleRootTitle || entry.workspace.name;
}

/**
 * SSF-001：计算单个可见工作区条目的有效紧急度状态桶（覆盖工作区指示灯与全量会话，含多仓聚合与子仓会话）。
 */
export function resolveWorkspaceEntryEffectiveBucket< // 改动原因：导出工作区有效态纯函数供按状态排序与项目组未活跃工作区折叠复用；业务背景：CONTRACT-SSF001-03/04；影响范围：sidebar-model.ts 与 MultiRepoSidebar.tsx
  W extends WorkspaceLike,
  A extends AgentLike,
>(entry: UnifiedWorkspaceEntry<W, A>): Bucket {
  const forestBuckets = entry.isMultiRepo
    ? [
        ...entry.unassignedAgentForest.map(resolveAgentNodeEffectiveBucket),
        ...entry.repoSessionGroups.flatMap((g) => g.agentForest.map(resolveAgentNodeEffectiveBucket)),
      ]
    : entry.agentForest.map(resolveAgentNodeEffectiveBucket);
  return mostUrgent(
    workspaceBucket(entry.workspace.indicator), // 工作区自身聚合状态指示灯
    ...entry.agents.map((agent) => agentBucket(agent)), // 工作区内全量会话状态（含聚合区与所有子仓归位会话）
    ...forestBuckets, // 覆盖 D1 派生工作区与 D3 跨区子会话冒泡状态
    ...(entry.childWorkspaces ?? []).map(resolveWorkspaceEntryEffectiveBucket), // 覆盖 D2 嵌套子工作区冒泡状态
  ); // 返回最高紧急度状态桶
} // 结束 resolveWorkspaceEntryEffectiveBucket

/**
 * SSF-001：计算单仓项目分组条目的有效紧急度状态桶（取组内所有可见工作区的最高紧急度）。
 */
export function resolveProjectGroupEffectiveBucket< // 改动原因：导出项目组有效态纯函数供统一列表按状态排序复用；业务背景：CONTRACT-SSF001-03；影响范围：sidebar-model.ts
  W extends WorkspaceLike,
  A extends AgentLike,
>(group: UnifiedProjectGroupItem<W, A>): Bucket {
  return mostUrgent(...group.entries.map(resolveWorkspaceEntryEffectiveBucket)); // 汇总项目下全部工作区的最高紧急度
} // 结束 resolveProjectGroupEffectiveBucket

function sortWorkspaceEntries<W extends WorkspaceLike, A extends AgentLike>(
  entries: readonly UnifiedWorkspaceEntry<W, A>[],
  sortMode: SidebarSortMode,
): UnifiedWorkspaceEntry<W, A>[] {
  if (sortMode === "default" || entries.length <= 1) {
    return [...entries];
  }
  if (sortMode === "status") { // 改动原因：新增按状态排序分支，采用预投影避免比较器重复算桶（O(N log N)）；业务背景：SSF-001；影响范围：sortWorkspaceEntries
    const projected = entries.map((entry, index) => ({ // 投影状态权重、活跃时间与原索引
      entry,
      rank: getBucketRank(resolveWorkspaceEntryEffectiveBucket(entry)), // 工作区有效态权重（0..4）
      activityMs: resolveWorkspaceEntryActivityMs(entry), // 最近活跃时间戳
      index, // 保序下标
    }));
    projected.sort((a, b) => { // 先状态权重升序，同状态按时间倒序
      if (a.rank !== b.rank) return a.rank - b.rank;
      return compareOptionalDesc(a.activityMs, b.activityMs, a.index, b.index);
    });
    return projected.map((item) => item.entry); // 解包返回有序工作区数组
  }
  return sortWithOriginalOrder(entries, (a, b) => {
    if (sortMode === "newest") {
      return compareOptionalDesc(
        resolveWorkspaceEntryCreatedMs(a.item),
        resolveWorkspaceEntryCreatedMs(b.item),
        a.index,
        b.index,
      );
    }
    if (sortMode === "recent_activity") {
      return compareOptionalDesc(
        resolveWorkspaceEntryActivityMs(a.item),
        resolveWorkspaceEntryActivityMs(b.item),
        a.index,
        b.index,
      );
    }
    return compareNamesAsc(
      resolveWorkspaceEntryDisplayTitle(a.item),
      resolveWorkspaceEntryDisplayTitle(b.item),
      a.index,
      b.index,
    );
  });
}

function resolveUnifiedItemEffectiveBucket<W extends WorkspaceLike, A extends AgentLike>( // 改动原因：统一单仓项目组与多仓工作区的有效状态桶投影；业务背景：SSF-001；影响范围：sortUnifiedSidebarItems
  item: UnifiedSidebarItem<W, A>,
): Bucket {
  if (item.kind === "project-group") {
    return resolveProjectGroupEffectiveBucket(item); // 单仓项目组取组内工作区最高紧急度
  }
  return resolveWorkspaceEntryEffectiveBucket(item.entry); // 多仓工作区取工作区及其全量会话最高紧急度
}

function resolveUnifiedItemCreatedMs<W extends WorkspaceLike, A extends AgentLike>(
  item: UnifiedSidebarItem<W, A>,
): number | null {
  if (item.kind === "multi-repo") {
    return resolveWorkspaceEntryCreatedMs(item.entry);
  }
  return maxTimestampMs(item.entries.map(resolveWorkspaceEntryCreatedMs));
}

function resolveUnifiedItemActivityMs<W extends WorkspaceLike, A extends AgentLike>(
  item: UnifiedSidebarItem<W, A>,
): number | null {
  if (item.kind === "multi-repo") {
    return resolveWorkspaceEntryActivityMs(item.entry);
  }
  return maxTimestampMs(item.entries.map(resolveWorkspaceEntryActivityMs));
}

function resolveUnifiedItemDisplayTitle<W extends WorkspaceLike, A extends AgentLike>(
  item: UnifiedSidebarItem<W, A>,
): string {
  if (item.kind === "project-group") {
    return item.displayName;
  }
  return resolveWorkspaceEntryDisplayTitle(item.entry);
}

function sortUnifiedSidebarItems<W extends WorkspaceLike, A extends AgentLike>(
  items: readonly UnifiedSidebarItem<W, A>[],
  sortMode: SidebarSortMode,
): UnifiedSidebarItem<W, A>[] {
  if (sortMode === "default" || items.length <= 1) {
    return [...items];
  }
  if (sortMode === "status") { // 改动原因：顶层统一列表按状态权重升序、同状态按最近活跃时间倒序（O(N log N)）；业务背景：SSF-001；影响范围：sortUnifiedSidebarItems
    const projected = items.map((item, index) => ({ // 投影顶层项状态权重与活跃时间
      item,
      rank: getBucketRank(resolveUnifiedItemEffectiveBucket(item)), // 顶层项有效态权重（0..4）
      activityMs: resolveUnifiedItemActivityMs(item), // 最近活跃时间
      index, // 保序下标
    }));
    projected.sort((a, b) => { // 先比状态权重，再比活跃时间倒序
      if (a.rank !== b.rank) return a.rank - b.rank;
      return compareOptionalDesc(a.activityMs, b.activityMs, a.index, b.index);
    });
    return projected.map((entry) => entry.item); // 解包返回有序顶层列表
  }
  return sortWithOriginalOrder(items, (a, b) => {
    if (sortMode === "newest") {
      return compareOptionalDesc(
        resolveUnifiedItemCreatedMs(a.item),
        resolveUnifiedItemCreatedMs(b.item),
        a.index,
        b.index,
      );
    }
    if (sortMode === "recent_activity") {
      return compareOptionalDesc(
        resolveUnifiedItemActivityMs(a.item),
        resolveUnifiedItemActivityMs(b.item),
        a.index,
        b.index,
      );
    }
    return compareNamesAsc(
      resolveUnifiedItemDisplayTitle(a.item),
      resolveUnifiedItemDisplayTitle(b.item),
      a.index,
      b.index,
    );
  });
}

/** SSF-001：未活跃折叠分区纯函数入参契约（CONTRACT-SSF001-04）。 */
export interface PartitionInactiveInput<T> { // 改动原因：定义未活跃折叠统一分区入参；业务背景：4 处作用域共享同一分区与计数口径；影响范围：sidebar-model.ts 与 MultiRepoSidebar.tsx
  readonly items: readonly T[]; // 已排好序的同级条目列表
  readonly isInactive: (item: T) => boolean; // 未活跃判定（done === true）
  readonly isExempt: (item: T) => boolean; // 选中豁免判定（搜索态与非搜索态必须一致）
  readonly expanded: boolean; // 是否处于展开态（手动展开或搜索临时展开）
}

/** SSF-001：未活跃折叠分区纯函数返回值契约（CONTRACT-SSF001-04）。 */
export interface PartitionInactiveResult<T> { // 改动原因：显式区分 visibleItems、foldedItems、collapsibleCount 与 showFoldRow；业务背景：防止唯一选中项渲染空壳 · 0 按钮；影响范围：sidebar-model.ts 与 MultiRepoSidebar.tsx
  readonly visibleItems: readonly T[]; // 当前应渲染的条目（保序、无重复）
  readonly foldedItems: readonly T[]; // 折叠态被隐藏的条目列表（展开态为空数组）
  readonly collapsibleCount: number; // 非豁免未活跃条目数（唯一驱动文案数字与显隐）
  readonly showFoldRow: boolean; // collapsibleCount > 0 时才渲染折叠条
}

/**
 * SSF-001：统一分区同级列表中活跃项、选中豁免未活跃项与可折叠未活跃项（CONTRACT-SSF001-04）。
 */
export function partitionInactiveItems<T>({ // 改动原因：抽离零歧义未活跃折叠纯函数；业务背景：覆盖 4 处折叠作用域及搜索/非搜索一致豁免；影响范围：sidebar-model.ts 与 MultiRepoSidebar.tsx
  items,
  isInactive,
  isExempt,
  expanded,
}: PartitionInactiveInput<T>): PartitionInactiveResult<T> {
  const collapsibleInactiveItems: T[] = []; // 非豁免的未活跃可折叠条目
  const collapsedVisibleItems: T[] = []; // 折叠态下可见条目（活跃项 + 选中豁免未活跃项）
  for (const item of items) { // 单遍遍历严格保持原数组顺序
    if (isInactive(item) && !isExempt(item)) { // 仅非豁免的未活跃条目允许被折叠
      collapsibleInactiveItems.push(item); // 计入可折叠列表
    } else {
      collapsedVisibleItems.push(item); // 活跃或选中豁免条目直接保留可见
    }
  }
  const collapsibleCount = collapsibleInactiveItems.length; // 唯一计数口径
  const showFoldRow = collapsibleCount > 0; // 唯一命中选中时 collapsibleCount=0 且不渲染折叠条
  return {
    visibleItems: expanded ? [...items] : collapsedVisibleItems, // 展开态按原序全量可见且零重复
    foldedItems: expanded ? [] : collapsibleInactiveItems, // 展开态清空被隐藏列表
    collapsibleCount, // 驱动折叠条计数文案
    showFoldRow, // 驱动折叠条显隐
  };
} // 结束 partitionInactiveItems

/** SSF-001：非搜索态深层选中全祖先渲染期临时展开键集合（CONTRACT-SSF001-04）。 */
export interface ActiveSelectionExpansionResult { // 改动原因：定义单仓/多仓两条平级深链的临时展开键集合；业务背景：实现无状态切换恢复且绝不写存储；影响范围：sidebar-model.ts 与 MultiRepoSidebar.tsx
  readonly projectGroupKeys: ReadonlySet<string>; // 覆盖 collapsedProjectGroups[group.groupKey]
  readonly multiWorkspaceKeys: ReadonlySet<string>; // 覆盖 collapsedMultiWorkspaces[entry.scopedKey]
  readonly multiRepoKeys: ReadonlySet<string>; // 覆盖 collapsedMultiRepos["${wsKey}:${repo.id}"]
  readonly parentAgentKeys: ReadonlySet<string>; // 覆盖 expandedParentAgents[node.key]
  readonly parentWorkspaceKeys: ReadonlySet<string>; // 覆盖 D2 嵌套子工作区 expandedParentWorkspaces[wsKey]
}

/**
 * SSF-001：无状态计算当前选中工作区/会话所需的渲染期临时祖先展开键集合（CONTRACT-SSF001-04）。
 * 支持单仓与多仓两条平级深链（含 D1/D2/D3 跨工作区层级）；切至兄弟分支保留共享祖先并撤出独占键，切至无需临时展开目标时集合全空。
 */
export function collectActiveSelectionExpandedKeys< // 改动原因：新增深层选中全祖先穿透纯函数；业务背景：确保当前选中会话无论嵌套在几层折叠内都始终可达，切走立即恢复原折叠态；影响范围：sidebar-model.ts 与 MultiRepoSidebar.tsx
  W extends WorkspaceLike,
  A extends AgentLike,
>({
  model,
  activeWorkspaceKey,
  activeAgentKey,
}: {
  readonly model: UnifiedSidebarModel<W, A>; // 当前构建完成的统一侧栏视图模型
  readonly activeWorkspaceKey: string | null; // 当前选中的 Host-scoped 工作区键
  readonly activeAgentKey: string | null; // 当前选中的 Host-scoped 会话键
}): ActiveSelectionExpansionResult {
  const projectGroupKeys = new Set<string>(); // 待临时展开的单仓项目分组键集合
  const multiWorkspaceKeys = new Set<string>(); // 待临时展开的多仓工作区键集合
  const multiRepoKeys = new Set<string>(); // 待临时展开的多仓子仓键集合
  const parentAgentKeys = new Set<string>(); // 待临时展开的祖先父会话键集合
  const parentWorkspaceKeys = new Set<string>(); // 待临时展开的 D2 嵌套子工作区键集合

  if (!activeWorkspaceKey && !activeAgentKey) { // 无任何选中目标时直接返回全空集合
    return { projectGroupKeys, multiWorkspaceKeys, multiRepoKeys, parentAgentKeys, parentWorkspaceKeys };
  }

  const collectEntrySelectionKeys = (
    entry: UnifiedWorkspaceEntry<W, A>,
    isNestedChild: boolean,
  ): boolean => {
    const wsMatched = activeWorkspaceKey !== null && entry.scopedKey === activeWorkspaceKey;
    let agentMatched = false;

    if (entry.isMultiRepo) {
      if (activeAgentKey !== null && collectAncestorParentKeys(entry.unassignedAgentForest, activeAgentKey)) {
        agentMatched = true;
      }
      for (const repoGroup of entry.repoSessionGroups) {
        if (activeAgentKey !== null && collectAncestorParentKeys(repoGroup.agentForest, activeAgentKey)) {
          agentMatched = true;
          multiRepoKeys.add(`${entry.scopedKey}:${repoGroup.repo.id}`);
        }
      }
    } else if (activeAgentKey !== null && collectAncestorParentKeys(entry.agentForest, activeAgentKey)) {
      agentMatched = true;
    }

    let childWsMatched = false;
    for (const childWs of entry.childWorkspaces ?? []) {
      if (collectEntrySelectionKeys(childWs, true)) {
        childWsMatched = true;
      }
    }
    if (childWsMatched && !entry.isMultiRepo && entry.agentForest.length === 1) {
      // SingleWorkspaceRow 单根分支与 DerivedWorkspaceBranch 将 childWorkspaces 收纳进唯一根会话折叠层，
      // 命中 childWorkspaces 时必须将唯一根会话加入 parentAgentKeys 才能自动穿透展开。
      parentAgentKeys.add(entry.agentForest[0]!.key);
    }

    const matched = wsMatched || agentMatched || childWsMatched;
    if (matched && isNestedChild && (agentMatched || childWsMatched)) {
      parentWorkspaceKeys.add(entry.scopedKey);
    }
    if (matched && isNestedChild && entry.isMultiRepo && (agentMatched || childWsMatched)) {
      multiWorkspaceKeys.add(entry.scopedKey);
    }
    return matched;
  };

  const collectAncestorParentKeys = ( // 沿树收集命中目标会话的全部祖先父节点键（含 D1/D3，不强行展开目标自身子树）
    nodes: readonly AgentTreeNode<A>[], // 当前树层节点列表
    targetKey: string, // 目标选中会话键
  ): boolean => { // 命中目标或其后代返回 true
    for (const node of nodes) {
      if (node.key === targetKey) { // 命中目标会话自身，不把自身加入 parentAgentKeys
        return true;
      }
      let descendantMatched = collectAncestorParentKeys(node.children, targetKey);
      for (const derived of node.derivedWorkspaces ?? []) {
        const dEntry = derived.entry as unknown as UnifiedWorkspaceEntry<W, A>;
        const dMatched = collectEntrySelectionKeys(dEntry, false);
        const dWsMatched = activeWorkspaceKey !== null && dEntry.scopedKey === activeWorkspaceKey;
        if (dMatched || dWsMatched) {
          descendantMatched = true;
        }
      }
      for (const cross of node.crossWorkspaceChildren ?? []) {
        if (collectAncestorParentKeys([cross.node], targetKey)) {
          descendantMatched = true;
        }
      }
      if (descendantMatched) { // 后代命中时把当前祖先父节点写入展开集合
        const hasExpandable =
          node.children.length > 0 ||
          (node.derivedWorkspaces?.length ?? 0) > 0 ||
          (node.crossWorkspaceChildren?.length ?? 0) > 0;
        if (hasExpandable) {
          parentAgentKeys.add(node.key); // 登记需临时展开的祖先父会话键
        }
        return true;
      }
    }
    return false;
  };

  for (const item of model.unifiedItems) { // 仅扫描统一工作区列表两条平级深链（自由对话/Bots 等置顶项不进入集合）
    if (item.kind === "project-group") { // 单仓项目分组深链：projectGroup -> entry -> [D1/D2/D3] -> activeAgent
      let groupMatched = false;
      for (const entry of item.entries) {
        if (collectEntrySelectionKeys(entry, false)) {
          groupMatched = true; // 命中任一子工作区即需临时展开所属项目分组头
        }
      }
      if (groupMatched) {
        projectGroupKeys.add(item.groupKey); // 加入待展开项目分组键
      }
      continue;
    }

    const entry = item.entry; // 多仓聚合工作区深链：multiWorkspace -> [multiRepo] -> [D1/D2/D3] -> activeAgent
    if (collectEntrySelectionKeys(entry, false)) {
      multiWorkspaceKeys.add(entry.scopedKey); // 命中多仓工作区或其任意分区时临时展开该多仓工作区
    }
  }

  return { projectGroupKeys, multiWorkspaceKeys, multiRepoKeys, parentAgentKeys, parentWorkspaceKeys }; // 返回无状态只读展开集合
} // 结束 collectActiveSelectionExpandedKeys

const MAX_WORKSPACE_PARENT_DEPTH = 16;

/**
 * MRH-001：构造同 Host 无环工作区父子映射（`childWsKey -> parentWsKey`）。
 * 仅在传入的可见工作区集合内建立同 Host 边，自动剔除自环、缺失父节点与任意长度环路。
 */
export function buildAcyclicWorkspaceParentMap<W extends WorkspaceLike>(
  workspaces: readonly W[],
): Map<string, string> {
  const byKey = new Map<string, W>();
  for (const ws of workspaces) {
    byKey.set(toHostScopedKey(ws.hostId, ws.id), ws);
  }
  const rawParentOf = new Map<string, string>();
  for (const ws of workspaces) {
    const selfKey = toHostScopedKey(ws.hostId, ws.id);
    const parentId = ws.parentWorkspace?.id?.trim();
    if (!parentId) continue;
    const parentKey = toHostScopedKey(ws.hostId, parentId);
    if (parentKey !== selfKey && byKey.has(parentKey)) {
      rawParentOf.set(selfKey, parentKey);
    }
  }
  const parentOf = new Map<string, string>();
  for (const [selfKey, directParentKey] of rawParentOf) {
    const seen = new Set<string>([selfKey]);
    let cursor: string | undefined = directParentKey;
    let depth = 0;
    let hasCycleOrOverflow = false;
    while (cursor) {
      if (seen.has(cursor) || depth >= MAX_WORKSPACE_PARENT_DEPTH) {
        hasCycleOrOverflow = true;
        break;
      }
      seen.add(cursor);
      cursor = rawParentOf.get(cursor);
      depth += 1;
    }
    if (!hasCycleOrOverflow) {
      parentOf.set(selfKey, directParentKey);
    }
  }
  return parentOf;
}

/**
 * MRH-001：按统一优先级解析派生工作区/跨区子会话来源名称（`DEC-MRH001-08`）。
 */
export function resolveWorkspaceSourceLabel<W extends WorkspaceLike>({
  workspace,
  gitInfo,
  matchedProject,
  soleRepo,
}: {
  readonly workspace: W;
  readonly gitInfo?: GitProjectResolution | null;
  readonly matchedProject?: ProjectSnapshotLike | null;
  readonly soleRepo?: RepoBinding | null;
}): string {
  return (
    gitInfo?.repoName?.trim() ||
    matchedProject?.displayName?.trim() ||
    (soleRepo ? basenameOfPath(soleRepo.repoRoot) : "") ||
    basenameOfPath(workspace.directory) ||
    workspace.title?.trim() ||
    workspace.name
  );
}

function countForestCombinedAgents<A extends AgentLike>(
  nodes: readonly AgentTreeNode<A>[],
  visitedNodes: Set<string>,
  visitedEntries: Set<string>,
): { readonly total: number; readonly running: number } {
  let total = 0;
  let running = 0;
  for (const child of nodes) {
    const sub = countNodeCombinedInternal(child, visitedNodes, visitedEntries);
    total += 1 + sub.total;
    running += (isAgentActiveStatus(child.agent.status) ? 1 : 0) + sub.running;
  }
  return { total, running };
}

function countEntryCombinedAgents<W extends WorkspaceLike, A extends AgentLike>(
  entry: UnifiedWorkspaceEntry<W, A>,
  visitedNodes: Set<string>,
  visitedEntries: Set<string>,
): { readonly total: number; readonly running: number } {
  if (visitedEntries.has(entry.scopedKey)) {
    return { total: 0, running: 0 };
  }
  visitedEntries.add(entry.scopedKey);
  let total = 0;
  let running = 0;
  const addForest = (nodes: readonly AgentTreeNode<A>[]) => {
    const res = countForestCombinedAgents(nodes, visitedNodes, visitedEntries);
    total += res.total;
    running += res.running;
  };
  if (entry.isMultiRepo) {
    addForest(entry.unassignedAgentForest);
    for (const group of entry.repoSessionGroups) {
      addForest(group.agentForest);
    }
  } else {
    addForest(entry.agentForest);
  }
  for (const childWs of entry.childWorkspaces ?? []) {
    const sub = countEntryCombinedAgents(childWs, visitedNodes, visitedEntries);
    total += sub.total;
    running += sub.running;
  }
  return { total, running };
}

function countNodeCombinedInternal<A extends AgentLike>(
  node: AgentTreeNode<A>,
  visitedNodes: Set<string>,
  visitedEntries: Set<string>,
): { readonly total: number; readonly running: number } {
  if (visitedNodes.has(node.key)) {
    return { total: 0, running: 0 };
  }
  visitedNodes.add(node.key);
  let total = 0;
  let running = 0;
  const local = countForestCombinedAgents(node.children, visitedNodes, visitedEntries);
  total += local.total;
  running += local.running;
  for (const derived of node.derivedWorkspaces ?? []) {
    const res = countEntryCombinedAgents(
      derived.entry as UnifiedWorkspaceEntry<WorkspaceLike, A>,
      visitedNodes,
      visitedEntries,
    );
    total += Math.max(1, res.total);
    running += res.running;
  }
  for (const cross of node.crossWorkspaceChildren ?? []) {
    const sub = countNodeCombinedInternal(cross.node, visitedNodes, visitedEntries);
    total += 1 + sub.total;
    running += (isAgentActiveStatus(cross.node.agent.status) ? 1 : 0) + sub.running;
  }
  return { total, running };
}

/**
 * MRH-001：统计父会话节点包含本地后代、D1 派生工作区与 D3 跨区子会话（含多层嵌套）的合并后代总数与运行中总数。
 */
export function countNodeCombinedDescendants<A extends AgentLike>(
  node: AgentTreeNode<A>,
): { readonly total: number; readonly running: number } {
  return countNodeCombinedInternal(node, new Set<string>(), new Set<string>());
}

function matchesWorkspaceEntrySearch<W extends WorkspaceLike, A extends AgentLike>(
  searchQuery: string,
  entry: UnifiedWorkspaceEntry<W, A>,
): boolean {
  return matchesSearchFilter(searchQuery, [
    entry.workspace.title,
    entry.workspace.name,
    entry.workspace.branch,
    entry.workspace.projectDisplayName,
    basenameOfPath(entry.workspace.directory),
    entry.meta?.slug,
    entry.sourceBadge?.label,
    ...entry.repos.flatMap((r) => [r.alias, r.branch]),
  ]);
}

/**
 * MRH-001：全侧边栏统一搜索临时展开集合（覆盖单仓、多仓、D1 派生、D2 嵌套工作区与 D3 跨区子会话），绝不写回 `ui-store`。
 */
export function collectUnifiedSearchExpandedKeys<W extends WorkspaceLike, A extends AgentLike>({
  searchQuery,
  unifiedItems,
  chatEntries = [],
  botsEntries = [],
}: {
  readonly searchQuery: string;
  readonly unifiedItems: readonly UnifiedSidebarItem<W, A>[];
  readonly chatEntries?: readonly UnifiedWorkspaceEntry<W, A>[];
  readonly botsEntries?: readonly UnifiedWorkspaceEntry<W, A>[];
}): Required<SearchTempExpansionResult> {
  const repoIds = new Set<string>();
  const scopedRepoKeys = new Set<string>();
  const parentAgentKeys = new Set<string>();
  const parentWorkspaceKeys = new Set<string>();
  const projectGroupKeys = new Set<string>();

  if (searchQuery.trim().length === 0) {
    return { repoIds, scopedRepoKeys, parentAgentKeys, parentWorkspaceKeys, projectGroupKeys };
  }

  const walkEntry = (entry: UnifiedWorkspaceEntry<W, A>): boolean => {
    let anyMatched = matchesWorkspaceEntrySearch(searchQuery, entry);
    let sessionOrChildMatched = false;
    if (entry.isMultiRepo) {
      if (walkForest(entry.unassignedAgentForest)) {
        sessionOrChildMatched = true;
      }
      for (const group of entry.repoSessionGroups) {
        const repoSelfMatched = matchesSearchFilter(searchQuery, [group.repo.alias, group.repo.branch]);
        const repoTreeMatched = walkForest(group.agentForest);
        if (repoSelfMatched || repoTreeMatched) {
          repoIds.add(group.repo.id);
          scopedRepoKeys.add(`${entry.scopedKey}:${group.repo.id}`);
          sessionOrChildMatched = true;
        }
      }
    } else if (walkForest(entry.agentForest)) {
      sessionOrChildMatched = true;
    }

    let childWsMatched = false;
    for (const childWs of entry.childWorkspaces ?? []) {
      if (walkEntry(childWs)) {
        childWsMatched = true;
        sessionOrChildMatched = true;
      }
    }
    if (childWsMatched && !entry.isMultiRepo && entry.agentForest.length === 1) {
      // SingleWorkspaceRow 单根分支与 DerivedWorkspaceBranch 将 childWorkspaces 收纳进唯一根会话折叠层，
      // 搜索命中 childWorkspaces 时同步展开唯一根会话以保障匹配项可见。
      parentAgentKeys.add(entry.agentForest[0]!.key);
    }
    if (sessionOrChildMatched) {
      parentWorkspaceKeys.add(entry.scopedKey);
      anyMatched = true;
    }
    return anyMatched;
  };

  const walkForest = (nodes: readonly AgentTreeNode<A>[]): boolean => {
    let anyMatched = false;
    for (const node of nodes) {
      const selfMatched = matchesSearchFilter(searchQuery, [node.agent.title]);
      const localChildMatched = walkForest(node.children);
      let derivedMatched = false;
      for (const derived of node.derivedWorkspaces ?? []) {
        if (walkEntry(derived.entry as UnifiedWorkspaceEntry<W, A>)) {
          derivedMatched = true;
        }
      }
      let crossMatched = false;
      for (const cross of node.crossWorkspaceChildren ?? []) {
        const badgeMatched = matchesSearchFilter(searchQuery, [cross.sourceBadge.label]);
        const nodeMatched = walkForest([cross.node]);
        if (badgeMatched || nodeMatched) {
          crossMatched = true;
        }
      }
      const hasExpandable =
        node.children.length > 0 ||
        (node.derivedWorkspaces?.length ?? 0) > 0 ||
        (node.crossWorkspaceChildren?.length ?? 0) > 0;
      if ((localChildMatched || derivedMatched || crossMatched) && hasExpandable) {
        parentAgentKeys.add(node.key);
      }
      if (selfMatched || localChildMatched || derivedMatched || crossMatched) {
        anyMatched = true;
      }
    }
    return anyMatched;
  };

  for (const entry of chatEntries) {
    walkEntry(entry);
  }
  for (const entry of botsEntries) {
    walkEntry(entry);
  }
  for (const item of unifiedItems) {
    if (item.kind === "multi-repo") {
      walkEntry(item.entry);
    } else {
      let groupMatched = false;
      for (const entry of item.entries) {
        if (walkEntry(entry)) {
          groupMatched = true;
        }
      }
      if (groupMatched) {
        projectGroupKeys.add(item.groupKey);
      }
    }
  }

  return { repoIds, scopedRepoKeys, parentAgentKeys, parentWorkspaceKeys, projectGroupKeys };
}

/**
 * 构建统一侧边栏视图模型（合并单仓按项目分组与多仓工作区、固定置顶 `.paseo-chat` 与 `Bots`、默认隐藏单仓空工作区，并执行方案 C 派生层级归属）。
 */
export function buildUnifiedSidebarModel<W extends WorkspaceLike, A extends AgentLike>({
  assistantAgentKeys,
  primaryWorkspaceKey,
  workspaces,
  multiRepoMap,
  agents,
  projects = [],
  gitProjectByScopedDir,
  ownChatDir = null,
  activeWorkspaceKey = null,
  searchQuery = "",
  sortMode = "default",
}: {
  readonly workspaces: readonly W[];
  readonly multiRepoMap: ReadonlyMap<string, MultiRepoMeta> | Readonly<Record<string, MultiRepoMeta>>;
  readonly agents: readonly A[];
  /** 可选项目快照列表，用于回溯项目展示名、类型与供分组头 `+` 按钮复用的项目引用。 */
  readonly projects?: readonly ProjectSnapshotLike[];
  /** 可选 `hostScopedKey(hostId, dir) -> git归属` 映射（undefined=未返回，null=确认非git）。 */
  readonly gitProjectByScopedDir?: ReadonlyMap<string, GitProjectResolution | null>;
  readonly ownChatDir?: string | null;
  readonly primaryWorkspaceKey?: string;
  readonly assistantAgentKeys?: ReadonlySet<string>;
  // 决策 C：移除 showEmptyWorkspaces 参数，改为按多仓/单仓/固定项规则直接收敛
  readonly activeWorkspaceKey?: string | null;
  readonly searchQuery?: string;
  readonly sortMode?: SidebarSortMode;
}): UnifiedSidebarModel<W, A> {
  // 先按完整父链确定归属，再移除已由助理承接的父行，让剩余子会话成为可见根。
  const groupedAgents = groupAgentsByWorkspace(workspaces, multiRepoMap, agents);
  const cwdConflictByWorkspaceKey = buildWorkspaceCwdConflictMap({
    workspaces,
    agents,
    multiRepoMap,
  });
  // 构建全局存活会话键集合与全局 L1 from-agent 接力索引，供同区 L2 兜底与 D1/D3 接力溯源共用
  const globalLiveAgentKeys = new Set<string>();
  for (const agent of agents) {
    globalLiveAgentKeys.add(toHostScopedKey(agent.hostId, agent.id));
  }
  const globalHandoffNextByFrom = buildHandoffSuccessorMap(agents);
  const projectByScopedId = new Map<string, ProjectSnapshotLike>();
  const projectByKey = new Map<string, ProjectSnapshotLike>();
  for (const proj of projects) {
    projectByScopedId.set(toHostScopedKey(proj.hostId, proj.id), proj); // 按 Host+ID 索引项目快照防跨主机串扰
    if (proj.key) {
      projectByKey.set(proj.key, proj); // 同时保留 project.key 精确索引
    }
  }

  interface PreparedWorkspace {
    readonly scopedKey: string;
    readonly workspace: W;
    readonly meta: MultiRepoMeta | null;
    readonly hasAggregateMeta: boolean;
    readonly isMultiRepo: boolean;
    readonly repos: readonly RepoBinding[];
    readonly soleRepo: RepoBinding | null;
    readonly wsAgents: readonly A[];
    readonly agentForest: readonly AgentTreeNode<A>[];
    readonly unassignedAgentForest: readonly AgentTreeNode<A>[];
    readonly repoSessionGroups: readonly MultiRepoSessionGroup<A>[];
    readonly isChatWorkspace: boolean;
    readonly isBotsWorkspace: boolean;
    readonly isPinnedWorkspace: boolean;
    readonly gitInfo: GitProjectResolution | null | undefined;
    readonly effectiveProjectId: string;
    readonly matchedProject: ProjectSnapshotLike | null;
    readonly projectGroupKey: string;
    readonly sourceLabel: string;
  }

  const chatEntries: UnifiedWorkspaceEntry<W, A>[] = [];
  const botsEntries: UnifiedWorkspaceEntry<W, A>[] = [];
  const candidatePrepared: PreparedWorkspace[] = [];
  const renderablePrepared: PreparedWorkspace[] = [];
  const preparedByKey = new Map<string, PreparedWorkspace>();
  let hiddenEmptyCount = 0;

  for (const workspace of workspaces) {
    const scopedKey = toHostScopedKey(workspace.hostId, workspace.id);
    const meta = lookupMultiMeta(multiRepoMap, scopedKey) ?? null;
    const members = groupedAgents.get(scopedKey) ?? [];
    const wsAgents = assistantAgentKeys?.size
      ? members.filter(agent => !assistantAgentKeys.has(toHostScopedKey(agent.hostId, agent.id)))
      : members;
    const isChatWorkspace = isChatFolderPath(workspace.projectRootPath, ownChatDir);
    const isBotsWorkspace = !isChatWorkspace && isBotsProject(workspace);
    const isPinnedWorkspace = isChatWorkspace || isBotsWorkspace;
    // 同工作区 L2 兜底：若存在父节点全局已归档且 L1 未命中的孤儿有父子会话，且本工作区恰有唯一带接力标记的根会话，将其归附避免浮出成第二个根
    let l2IntraWsFallback: Map<string, string> | undefined;
    if (!isPinnedWorkspace && wsAgents.length > 1) {
      const uniqueLiveHandoffRoot = resolveUniqueLiveHandoffRootKey(wsAgents);
      if (uniqueLiveHandoffRoot) {
        for (const a of wsAgents) {
          const pid = resolveParentAgentId(a);
          if (!pid) continue;
          const pKey = toHostScopedKey(a.hostId, pid);
          if (
            !globalLiveAgentKeys.has(pKey) &&
            !resolveLiveHandoffTarget(pKey, globalLiveAgentKeys, globalHandoffNextByFrom)
          ) {
            l2IntraWsFallback ??= new Map<string, string>();
            l2IntraWsFallback.set(toHostScopedKey(a.hostId, a.id), uniqueLiveHandoffRoot);
          }
        }
      }
    }
    // 固定对话与 Bots 整段保留既有行为，不应用侧栏排序
    const agentForest = buildAgentForestInternal(
      wsAgents,
      isPinnedWorkspace ? "default" : sortMode,
      undefined,
      l2IntraWsFallback,
      globalLiveAgentKeys,
    );
    const repos = meta?.repos ?? [];
    // 单仓为多仓特例：>=2 个子仓或 MRA-002 空多仓规划工作区归入 multi-repo 展示（repos.length === 1 仍走单仓）
    const isMultiRepo = repos.length > 1 || isEmptyPlanningMultiWorkspace(meta);
    const hasAggregateMeta = meta !== null; // P1-4: 1-repo 聚合工作区保持单仓外观但保留聚合元数据标记
    const soleRepo = !isMultiRepo && repos.length === 1 ? repos[0]! : null; // 识别 1-repo 容器唯一子仓用于 Git 归属与项目分组
    const trimmedDir = resolveSingleWorkspaceGitProbeDir(workspace, meta);
    const scopedDirKey = trimmedDir ? toHostScopedKey(workspace.hostId, trimmedDir) : "";
    const gitInfo = scopedDirKey ? gitProjectByScopedDir?.get(scopedDirKey) : undefined;
    const effectiveProjectId = soleRepo?.projectId?.trim() || workspace.projectId?.trim() || "";
    const matchedProject =
      (effectiveProjectId ? projectByScopedId.get(toHostScopedKey(workspace.hostId, effectiveProjectId)) : undefined) ??
      (!soleRepo && workspace.project?.key ? projectByKey.get(workspace.project.key) : undefined) ??
      (workspace.projectId ? projectByScopedId.get(toHostScopedKey(workspace.hostId, workspace.projectId)) : undefined) ??
      (workspace.project?.key ? projectByKey.get(workspace.project.key) : undefined) ??
      null;

    const botDisplayName = isBotsWorkspace ? resolveBotWorkspaceDisplayName(workspace) : null;
    const searchMatched = matchesSearchFilter(searchQuery, [
      workspace.title,
      workspace.name,
      workspace.branch,
      workspace.projectDisplayName,
      matchedProject?.displayName,
      gitInfo?.repoName,
      basenameOfPath(workspace.directory),
      meta?.slug,
      ...repos.flatMap((r) => [r.alias, r.branch]),
      ...wsAgents.map((a) => a.title),
      ...(botDisplayName ? wsAgents.map((a) => formatDirectAgentRowTitle(a, botDisplayName)) : []),
    ]);
    if (!searchMatched) {
      continue;
    }

    const multiPartition = isMultiRepo
      ? partitionMultiRepoAgents(wsAgents, repos, sortMode, l2IntraWsFallback, globalLiveAgentKeys)
      : null;
    const unassignedAgentForest = multiPartition ? multiPartition.unassignedForest : agentForest;
    const repoSessionGroups = multiPartition ? multiPartition.repoGroups : [];

    const projectGroupKey = isMultiRepo
      ? `multi:${scopedKey}`
      : gitInfo
        ? toHostScopedKey(workspace.hostId, `git:${gitInfo.commonDir}`)
        : effectiveProjectId
          ? toHostScopedKey(workspace.hostId, `project:${effectiveProjectId}`)
          : toHostScopedKey(workspace.hostId, `standalone:${workspace.directory || workspace.id}`);

    const sourceLabel = resolveWorkspaceSourceLabel({
      workspace,
      gitInfo,
      matchedProject,
      soleRepo,
    });

    const prepared: PreparedWorkspace = {
      scopedKey,
      workspace,
      meta,
      hasAggregateMeta,
      isMultiRepo,
      repos,
      soleRepo,
      wsAgents,
      agentForest,
      unassignedAgentForest,
      repoSessionGroups,
      isChatWorkspace,
      isBotsWorkspace,
      isPinnedWorkspace,
      gitInfo,
      effectiveProjectId,
      matchedProject,
      projectGroupKey,
      sourceLabel,
    };

    if (isChatWorkspace) {
      if (agentForest.length > 0) {
        preparedByKey.set(scopedKey, prepared);
        chatEntries.push({
          scopedKey,
          workspace,
          meta,
          hasAggregateMeta,
          isMultiRepo,
          repos,
          agents: wsAgents,
          agentForest,
          unassignedAgentForest,
          repoSessionGroups,
          ...(workspace.externalBadges && workspace.externalBadges.length > 0
            ? { externalBadges: workspace.externalBadges }
            : {}),
        });
      }
      continue;
    }

    if (isBotsWorkspace) {
      preparedByKey.set(scopedKey, prepared);
      botsEntries.push({
        scopedKey,
        workspace,
        meta,
        hasAggregateMeta,
        isMultiRepo,
        repos,
        agents: wsAgents,
        agentForest,
        unassignedAgentForest,
        repoSessionGroups,
        ...(workspace.externalBadges && workspace.externalBadges.length > 0
          ? { externalBadges: workspace.externalBadges }
          : {}),
      });
      continue;
    }

    candidatePrepared.push(prepared);
  }

  // 阶段 0.5：应用普通空工作区过滤（非激活、非多仓聚合/MRA-002 空多仓规划态、0 活跃会话的叶子派生工作区默认隐藏），并自底向上保留含保留后代的空桥接祖先工作区（P -> W1(空) -> W2(保留)）
  const isOrdinaryEmptyWorkspace = (prep: PreparedWorkspace): boolean => {
    if (prep.scopedKey===primaryWorkspaceKey || prep.meta || prep.isMultiRepo || prep.wsAgents.length) return false;
    if (!groupedAgents.get(prep.scopedKey)?.length) return prep.scopedKey !== activeWorkspaceKey;
    // 原本有会话却只剩空壳。研发目录和派生工作区仍保留，含后代的桥接祖先由下方逻辑补回。
    const ws = prep.workspace;
    const meta = (ws as W & { metadata?: Record<string, unknown> }).metadata;
    return !(ws.projectKind === "git" || prep.matchedProject?.kind === "git" || prep.gitInfo ||
      ws.branch || ws.diffStat || ws.parentWorkspace || ws.externalBadges?.length ||
      ["worktree", "local_checkout", "checkout"].includes(ws.kind) ||
      meta?.["paseo.taskTrack"] === "rd" || meta?.["external.issueId"] || meta?.["external.issueIdentifier"] ||
      Object.entries(meta ?? {}).some(([k, v]) => /^[a-z][a-z0-9_-]{0,31}\.(?:issueId|issueIdentifier)$/i.test(k) && Boolean(v)));
  };

  const candidateByKey = new Map<string, PreparedWorkspace>();
  const keptWsKeys = new Set<string>();
  for (const prep of candidatePrepared) {
    candidateByKey.set(prep.scopedKey, prep);
    if (!isOrdinaryEmptyWorkspace(prep)) {
      keptWsKeys.add(prep.scopedKey);
    }
  }
  // 自底向上沿着 parentWorkspace 传播保留标记，防止中间空桥接工作区被过滤导致子节点断链脱离父工作区
  const keptQueue = Array.from(keptWsKeys);
  for (let i = 0; i < keptQueue.length; i += 1) {
    const childPrep = candidateByKey.get(keptQueue[i]!);
    if (!childPrep) continue;
    const parentId = childPrep.workspace.parentWorkspace?.id?.trim();
    if (!parentId) continue;
    const parentKey = toHostScopedKey(childPrep.workspace.hostId, parentId);
    if (parentKey !== childPrep.scopedKey && candidateByKey.has(parentKey) && !keptWsKeys.has(parentKey)) {
      keptWsKeys.add(parentKey);
      keptQueue.push(parentKey);
    }
  }
  for (const prep of candidatePrepared) {
    if (keptWsKeys.has(prep.scopedKey)) {
      preparedByKey.set(prep.scopedKey, prep);
      renderablePrepared.push(prep);
    } else {
      hiddenEmptyCount += 1;
    }
  }

  // 阶段 1：仅对非固定可渲染工作区构建无环父边图（D4 自动断链提升即由不可见/未命中父节点自然不在图中体现）
  const wsParentOf = buildAcyclicWorkspaceParentMap(renderablePrepared.map((p) => p.workspace));

  const isCrossRepoPair = (child: PreparedWorkspace, parent: PreparedWorkspace): boolean => {
    if (!parent.isMultiRepo && !child.isMultiRepo) {
      return child.projectGroupKey !== parent.projectGroupKey;
    }
    if (parent.isMultiRepo && !child.isMultiRepo) {
      if (!child.effectiveProjectId) return true; // 无项目独立工作区与多仓成员项目无归属重合
      const childProjKey = toHostScopedKey(child.workspace.hostId, child.effectiveProjectId);
      return !parent.repos.some((r) => toHostScopedKey(parent.workspace.hostId, r.projectId) === childProjKey);
    }
    return child.scopedKey !== parent.scopedKey;
  };

  // 阶段 2：按拓扑逆序分类 D1 vs D2 并组装挂载结构
  const traceOriginInP = (
    agent: A,
    localMapW: ReadonlyMap<string, A>,
    agentMapP: ReadonlyMap<string, A>,
    uniqueLiveHandoffRootInP: string | null,
  ): string | null => {
    let cur: A | undefined = agent;
    const visited = new Set<string>();
    while (cur) {
      const curKey = toHostScopedKey(cur.hostId, cur.id);
      if (visited.has(curKey)) return null;
      visited.add(curKey);
      const pid = resolveParentAgentId(cur);
      if (!pid) return null;
      const pKey = toHostScopedKey(cur.hostId, pid);
      const localParent = localMapW.get(pKey);
      if (localParent) {
        cur = localParent;
        continue;
      }
      if (agentMapP.has(pKey)) {
        return pKey;
      }
      // L1：仅当直属父已全局归档不可见（不在 W/P 且不在其他工作区存活）时，沿同 Host from-agent 接力链追踪存活后继
      const liveHandoffKey = !globalLiveAgentKeys.has(pKey)
        ? resolveLiveHandoffTarget(
            pKey,
            { has: (k: string) => localMapW.has(k) || agentMapP.has(k) },
            globalHandoffNextByFrom,
          )
        : null;
      if (liveHandoffKey) {
        const liveLocalParent = localMapW.get(liveHandoffKey);
        if (liveLocalParent) {
          cur = liveLocalParent;
          continue;
        }
        if (agentMapP.has(liveHandoffKey)) {
          return liveHandoffKey;
        }
      }
      // L2：多跳中间态全归档兜底 —— 仅当直属父已全局归档且 L1 全局未命中、目标父工作区 P 恰有唯一带接力标记的根会话时归附
      if (
        uniqueLiveHandoffRootInP &&
        !globalLiveAgentKeys.has(pKey) &&
        !resolveLiveHandoffTarget(pKey, globalLiveAgentKeys, globalHandoffNextByFrom)
      ) {
        return uniqueLiveHandoffRootInP;
      }
      return null;
    }
    return null;
  };

  const derivedByParentAgentKey = new Map<string, DerivedWorkspaceAttachment<W, A>[]>();
  const childWorkspacesByParentWsKey = new Map<string, UnifiedWorkspaceEntry<W, A>[]>();
  const deduplicatedWsKeys = new Set<string>();

  // 构建工作区子节点索引以便自底向上装配（支持 P -> W1 -> W2 多级派生）
  const wsChildrenMap = new Map<string, PreparedWorkspace[]>();
  for (const prep of renderablePrepared) {
    const parentWsKey = wsParentOf.get(prep.scopedKey);
    if (parentWsKey) {
      const list = wsChildrenMap.get(parentWsKey);
      if (list) list.push(prep);
      else wsChildrenMap.set(parentWsKey, [prep]);
    }
  }

  const assembledEntryByKey = new Map<string, UnifiedWorkspaceEntry<W, A>>();
  const crossChildrenByParentAgentKey = new Map<string, CrossWorkspaceAgentAttachment<W, A>[]>();

  const enrichForest = (nodes: readonly AgentTreeNode<A>[]): AgentTreeNode<A>[] =>
    nodes.map((node) => {
      const enrichedChildren = enrichForest(node.children);
      const derived = derivedByParentAgentKey.get(node.key);
      const cross = crossChildrenByParentAgentKey.get(node.key);
      if (!derived && !cross && enrichedChildren.every((c, idx) => c === node.children[idx])) {
        return node;
      }
      return {
        ...node,
        children: enrichedChildren,
        ...(derived && derived.length > 0 ? { derivedWorkspaces: derived as DerivedWorkspaceAttachment<WorkspaceLike, A>[] } : {}),
        ...(cross && cross.length > 0 ? { crossWorkspaceChildren: cross as CrossWorkspaceAgentAttachment<WorkspaceLike, A>[] } : {}),
      };
    });

  // 阶段 3 前置：先索引全部可见会话节点所属工作区与全局无环父边，供 D3 跨区挂载使用（防跨区互环）
  const agentOwnerWsKey = new Map<string, PreparedWorkspace>();
  const allVisibleAgents: A[] = [];
  for (const prep of preparedByKey.values()) {
    for (const a of prep.wsAgents) {
      agentOwnerWsKey.set(toHostScopedKey(a.hostId, a.id), prep);
      allVisibleAgents.push(a);
    }
  }
  const globalAcyclicParentOf = buildAcyclicParentMap(allVisibleAgents);

  // 预计算各直接派生工作区是否归属 D1（已在父工作区某会话下作为派生工作区挂载的，不再重复走 D3 跨区挂载）
  const d1ParentByChildWsKey = new Map<string, string>();
  for (const prep of renderablePrepared) {
    const directChildPreps = wsChildrenMap.get(prep.scopedKey);
    if (!directChildPreps || directChildPreps.length === 0) continue;
    const agentMapP = new Map<string, A>();
    for (const a of prep.wsAgents) {
      agentMapP.set(toHostScopedKey(a.hostId, a.id), a);
    }
    const uniqueLiveHandoffRootInP = resolveUniqueLiveHandoffRootKey(prep.wsAgents);
    for (const childPrep of directChildPreps) {
      const agentsInW = childPrep.wsAgents;
      const rootCount = childPrep.isMultiRepo
        ? childPrep.unassignedAgentForest.length +
          childPrep.repoSessionGroups.reduce((sum, g) => sum + g.agentForest.length, 0)
        : childPrep.agentForest.length;
      // D1 仅适用于单根且同源的非多仓派生工作区；多根（即使同父）或聚合多仓均升级为 D2
      if (!childPrep.isMultiRepo && rootCount === 1 && agentsInW.length >= 1) {
        const localMapW = new Map<string, A>();
        for (const a of agentsInW) {
          localMapW.set(toHostScopedKey(a.hostId, a.id), a);
        }
        const origins = new Set<string>();
        let allTraced = true;
        for (const a of agentsInW) {
          const origin = traceOriginInP(a, localMapW, agentMapP, uniqueLiveHandoffRootInP);
          if (!origin) {
            allTraced = false;
            break;
          }
          origins.add(origin);
        }
        if (allTraced && origins.size === 1) {
          d1ParentByChildWsKey.set(childPrep.scopedKey, Array.from(origins)[0]!);
        }
      }
    }
  }

  // 先识别 D3 跨区子会话（仅针对未被 D1/D2 挂到目标父工作区的独立工作区森林根节点）
  const registerD3FromForest = (sourcePrep: PreparedWorkspace, roots: readonly AgentTreeNode<A>[]) => {
    for (const rootNode of roots) {
      const parentAgentKey = globalAcyclicParentOf.get(rootNode.key);
      if (!parentAgentKey) continue;
      const targetPrep = agentOwnerWsKey.get(parentAgentKey);
      if (!targetPrep || targetPrep.scopedKey === sourcePrep.scopedKey) continue;
      // 仅当源工作区的直属 parentWorkspace 就是目标父会话所在工作区，或源工作区已被 D1 承接挂载时跳过 D3；跨级祖孙或 L1 后继在第三工作区时保留合法 D3
      if (
        wsParentOf.get(sourcePrep.scopedKey) === targetPrep.scopedKey ||
        d1ParentByChildWsKey.has(sourcePrep.scopedKey)
      ) {
        continue;
      }
      const isCrossRepo = isCrossRepoPair(sourcePrep, targetPrep);
      const attachment: CrossWorkspaceAgentAttachment<W, A> = {
        mountKey: `cross:${parentAgentKey}:${rootNode.key}`,
        node: rootNode,
        sourceWorkspace: sourcePrep.workspace,
        sourceBadge: {
          label: sourcePrep.sourceLabel,
          isCrossRepo,
        },
      };
      const list = crossChildrenByParentAgentKey.get(parentAgentKey);
      if (list) list.push(attachment);
      else crossChildrenByParentAgentKey.set(parentAgentKey, [attachment]);
    }
  };

  for (const prep of preparedByKey.values()) {
    if (prep.isMultiRepo) {
      registerD3FromForest(prep, prep.unassignedAgentForest);
      for (const group of prep.repoSessionGroups) {
        registerD3FromForest(prep, group.agentForest);
      }
    } else {
      registerD3FromForest(prep, prep.agentForest);
    }
  }

  const assemblePreparedEntry = (prep: PreparedWorkspace, sourceBadge: WorkspaceSourceBadge | null = null): UnifiedWorkspaceEntry<W, A> => {
    const cached = assembledEntryByKey.get(prep.scopedKey);
    if (cached) return cached;

    // 先递归组装所有挂在本工作区下的子工作区（拓扑逆序：子先于父）
    const directChildPreps = wsChildrenMap.get(prep.scopedKey) ?? [];

    for (const childPrep of directChildPreps) {
      const crossRepo = isCrossRepoPair(childPrep, prep);
      const childBadge: WorkspaceSourceBadge | null = crossRepo
        ? { label: childPrep.sourceLabel, isCrossRepo: true }
        : null;
      const childEntry = assemblePreparedEntry(childPrep, childBadge);
      const agentsInW = childPrep.wsAgents;
      const d1ParentAgentKey = d1ParentByChildWsKey.get(childPrep.scopedKey) ?? null;

      deduplicatedWsKeys.add(childPrep.scopedKey);
      if (d1ParentAgentKey) {
        const rootAgent = childEntry.agentForest[0]?.agent ?? agentsInW[0]!;
        const list = derivedByParentAgentKey.get(d1ParentAgentKey);
        const attachment: DerivedWorkspaceAttachment<W, A> = {
          entry: childEntry,
          rootAgent,
          sourceBadge: childBadge,
        };
        if (list) list.push(attachment);
        else derivedByParentAgentKey.set(d1ParentAgentKey, [attachment]);
      } else {
        const list = childWorkspacesByParentWsKey.get(prep.scopedKey);
        if (list) list.push(childEntry);
        else childWorkspacesByParentWsKey.set(prep.scopedKey, [childEntry]);
      }
    }

    const rawChildWorkspaces = childWorkspacesByParentWsKey.get(prep.scopedKey) ?? [];
    const sortedChildWorkspaces =
      sortMode === "default" ? rawChildWorkspaces : sortWorkspaceEntries(rawChildWorkspaces, sortMode);

    const enrichedAgentForest = enrichForest(prep.agentForest);
    const enrichedUnassignedForest = prep.isMultiRepo
      ? enrichForest(prep.unassignedAgentForest)
      : enrichedAgentForest;
    const enrichedRepoGroups = prep.isMultiRepo
      ? prep.repoSessionGroups.map((g) => ({ ...g, agentForest: enrichForest(g.agentForest) }))
      : [];

    const cwdConflict = cwdConflictByWorkspaceKey.get(prep.scopedKey);
    const entry: UnifiedWorkspaceEntry<W, A> = {
      scopedKey: prep.scopedKey,
      workspace: prep.workspace,
      meta: prep.meta,
      hasAggregateMeta: prep.hasAggregateMeta,
      isMultiRepo: prep.isMultiRepo,
      repos: prep.repos,
      agents: prep.wsAgents,
      agentForest: enrichedAgentForest,
      unassignedAgentForest: enrichedUnassignedForest,
      repoSessionGroups: enrichedRepoGroups,
      ...(sortedChildWorkspaces.length > 0 ? { childWorkspaces: sortedChildWorkspaces } : {}),
      ...(sourceBadge ? { sourceBadge } : {}),
      ...(prep.workspace.externalBadges && prep.workspace.externalBadges.length > 0
        ? { externalBadges: prep.workspace.externalBadges }
        : {}),
      ...(cwdConflict ? { cwdConflict } : {}),
    };
    assembledEntryByKey.set(prep.scopedKey, entry);
    return entry;
  };

  // 为所有非固定可渲染工作区组装（按顺序先组装根工作区，内部会自底向上组装子工作区）
  for (const prep of renderablePrepared) {
    if (!wsParentOf.has(prep.scopedKey)) {
      assemblePreparedEntry(prep);
    }
  }
  for (const prep of renderablePrepared) {
    if (!assembledEntryByKey.has(prep.scopedKey)) {
      assemblePreparedEntry(prep);
    }
  }

  // 对固定区（Chat / Bots）也补充 D3 跨区挂载（如有）
  const finalChatEntries = chatEntries.map((entry) => ({
    ...entry,
    agentForest: enrichForest(entry.agentForest),
    unassignedAgentForest: enrichForest(entry.agentForest),
  }));
  const finalBotsEntries = botsEntries.map((entry) => ({
    ...entry,
    agentForest: enrichForest(entry.agentForest),
    unassignedAgentForest: enrichForest(entry.agentForest),
  }));

  const workspaceEntries: UnifiedWorkspaceEntry<W, A>[] = [];
  const unifiedItems: UnifiedSidebarItem<W, A>[] = [];
  const projectGroupByKey = new Map<
    string,
    {
      readonly kind: "project-group";
      readonly groupKey: string;
      readonly hostId: string;
      readonly projectId: string;
      readonly projectKey: string;
      readonly project: ProjectSnapshotLike | null;
      readonly displayName: string;
      readonly entries: UnifiedWorkspaceEntry<W, A>[];
    }
  >();

  for (const prep of renderablePrepared) {
    if (deduplicatedWsKeys.has(prep.scopedKey)) {
      continue;
    }
    const entry = assembledEntryByKey.get(prep.scopedKey)!;
    workspaceEntries.push(entry);

    if (prep.isMultiRepo) {
      unifiedItems.push({
        kind: "multi-repo",
        scopedKey: prep.scopedKey,
        entry,
      });
      continue;
    }

    let group = projectGroupByKey.get(prep.projectGroupKey);
    if (!group) {
      const resolvedDisplayName = prep.soleRepo
        ? prep.gitInfo?.repoName?.trim() ||
          prep.matchedProject?.displayName?.trim() ||
          basenameOfPath(prep.soleRepo.repoRoot) ||
          prep.soleRepo.alias ||
          resolveProjectGroupDisplayName({ workspace: prep.workspace, gitInfo: prep.gitInfo, project: prep.matchedProject })
        : resolveProjectGroupDisplayName({
            workspace: prep.workspace,
            gitInfo: prep.gitInfo,
            project: prep.matchedProject,
          });
      group = {
        kind: "project-group",
        groupKey: prep.projectGroupKey,
        hostId: prep.workspace.hostId,
        projectId: prep.effectiveProjectId,
        projectKey:
          prep.matchedProject?.key ??
          (prep.soleRepo
            ? toHostScopedKey(prep.workspace.hostId, prep.effectiveProjectId)
            : prep.workspace.project?.key ??
              (prep.effectiveProjectId
                ? toHostScopedKey(prep.workspace.hostId, prep.effectiveProjectId)
                : prep.projectGroupKey)),
        project: prep.matchedProject,
        displayName: resolvedDisplayName,
        entries: [],
      };
      projectGroupByKey.set(prep.projectGroupKey, group);
      unifiedItems.push(group);
    }
    group.entries.push(entry);
  }

  // 剪除去重后变空的 project-group
  const nonEmptyUnifiedItems = unifiedItems.filter(
    (item) => item.kind !== "project-group" || item.entries.length > 0,
  );

  const sortedUnifiedItems =
    sortMode === "default"
      ? nonEmptyUnifiedItems
      : sortUnifiedSidebarItems(
          nonEmptyUnifiedItems.map((item) =>
            item.kind === "project-group"
              ? { ...item, entries: sortWorkspaceEntries(item.entries, sortMode) }
              : item,
          ),
          sortMode,
        );

  const allParentKeys: string[] = [];
  const allParentKeySet = new Set<string>();
  const addParentKey = (key: string) => {
    if (!allParentKeySet.has(key)) {
      allParentKeySet.add(key);
      allParentKeys.push(key);
    }
  };
  const allParentWorkspaceKeys: string[] = [];
  const collectKeysFromForest = (nodes: readonly AgentTreeNode<A>[]) => {
    for (const node of nodes) {
      const hasLocalChildren = node.children.length > 0;
      const hasDerived = (node.derivedWorkspaces?.length ?? 0) > 0;
      const hasCross = (node.crossWorkspaceChildren?.length ?? 0) > 0;
      if (hasLocalChildren || hasDerived || hasCross) {
        addParentKey(node.key);
      }
      if (hasLocalChildren) {
        collectKeysFromForest(node.children);
      }
      for (const derived of node.derivedWorkspaces ?? []) {
        collectKeysFromEntry(derived.entry as UnifiedWorkspaceEntry<W, A>);
      }
      for (const cross of node.crossWorkspaceChildren ?? []) {
        collectKeysFromForest([cross.node]);
      }
    }
  };
  const collectKeysFromEntry = (entry: UnifiedWorkspaceEntry<W, A>) => {
    if ((entry.childWorkspaces?.length ?? 0) > 0) {
      allParentWorkspaceKeys.push(entry.scopedKey);
      // 单仓单根工作区在 SingleWorkspaceRow 下把 childWorkspaces 收纳进唯一根会话折叠层，需将根会话键纳入 allParentKeys 并去重
      if (!entry.isMultiRepo && entry.agentForest.length === 1) {
        addParentKey(entry.agentForest[0]!.key);
      }
    }
    if (entry.isMultiRepo) {
      collectKeysFromForest(entry.unassignedAgentForest);
      for (const group of entry.repoSessionGroups) {
        collectKeysFromForest(group.agentForest);
      }
    } else {
      collectKeysFromForest(entry.agentForest);
    }
    for (const childWs of entry.childWorkspaces ?? []) {
      collectKeysFromEntry(childWs);
    }
  };

  for (const entry of finalChatEntries) collectKeysFromEntry(entry);
  for (const entry of finalBotsEntries) collectKeysFromEntry(entry);
  for (const item of sortedUnifiedItems) {
    if (item.kind === "multi-repo") collectKeysFromEntry(item.entry);
    else for (const entry of item.entries) collectKeysFromEntry(entry);
  }

  const tempExpansion = collectUnifiedSearchExpandedKeys({
    searchQuery,
    unifiedItems: sortedUnifiedItems,
    chatEntries: finalChatEntries,
    botsEntries: finalBotsEntries,
  });

  return {
    chatEntries: finalChatEntries,
    botsEntries: finalBotsEntries,
    workspaceEntries,
    unifiedItems: sortedUnifiedItems,
    hiddenEmptyCount,
    allParentKeys,
    allParentWorkspaceKeys,
    tempExpansion,
  };
}

/** 侧边栏会话行选中身份（用于区分 D3 跨区挂载行与原工作区原位行的高亮归属）。 */
export interface SelectedAgentRowInfo {
  readonly agentKey: string;
  readonly rowIdentity: string;
}

/**
 * 收集当前可见侧边栏模型中实际会渲染的全部会话行身份（含 D1 派生根、D2 嵌套工作区与 D3 跨区挂载行）。
 * 原因：CR-R2 #5 修复——当已点击的 D3 挂载行被搜索或断链过滤消失后，据此识别失效挂载并回退高亮原位行。
 */
export function collectVisibleAgentRowIdentities<W extends WorkspaceLike, A extends AgentLike>(
  model: Pick<
    UnifiedSidebarModel<W, A>,
    "chatEntries" | "botsEntries" | "unifiedItems"
  >,
): Set<string> {
  const ids = new Set<string>();
  const visitedNodes = new Set<string>();
  const visitedWorkspaces = new Set<string>();

  const walkNode = (
    node: AgentTreeNode<A>,
    effectiveRowIdentity: string,
    isCrossMounted: boolean,
  ) => {
    ids.add(effectiveRowIdentity);
    if (visitedNodes.has(effectiveRowIdentity)) return;
    visitedNodes.add(effectiveRowIdentity);
    for (const child of node.children) {
      const childIdentity = isCrossMounted ? `${effectiveRowIdentity}:${child.key}` : child.key;
      walkNode(child, childIdentity, isCrossMounted);
    }
    for (const derived of node.derivedWorkspaces ?? []) {
      const derivedEntry = derived.entry as UnifiedWorkspaceEntry<W, A>;
      const derivedRoot = derivedEntry.agentForest[0];
      const derivedRootKey =
        derivedRoot?.key ?? toHostScopedKey(derived.rootAgent.hostId, derived.rootAgent.id);
      ids.add(derivedRootKey);
      walkEntry(derivedEntry);
    }
    for (const cross of node.crossWorkspaceChildren ?? []) {
      walkNode(cross.node, cross.mountKey, true);
    }
  };

  const walkEntry = (entry: UnifiedWorkspaceEntry<W, A>) => {
    if (visitedWorkspaces.has(entry.scopedKey)) return;
    visitedWorkspaces.add(entry.scopedKey);
    if (entry.isMultiRepo) {
      for (const root of entry.unassignedAgentForest) {
        walkNode(root, root.key, false);
      }
      for (const group of entry.repoSessionGroups) {
        for (const root of group.agentForest) {
          walkNode(root, root.key, false);
        }
      }
    } else {
      for (const root of entry.agentForest) {
        walkNode(root, root.key, false);
      }
    }
    for (const childWs of entry.childWorkspaces ?? []) {
      walkEntry(childWs);
    }
  };

  for (const entry of model.chatEntries) walkEntry(entry);
  for (const entry of model.botsEntries) walkEntry(entry);
  for (const item of model.unifiedItems) {
    if (item.kind === "multi-repo") {
      walkEntry(item.entry);
    } else {
      for (const entry of item.entries) walkEntry(entry);
    }
  }
  return ids;
}

/**
 * 计算当前视图下生效的会话行选中身份：若先前点击的 D3 挂载行已不在当前可见模型中，则回退为 null 以恢复原位行高亮。
 */
export function resolveEffectiveSelectedAgentRow({
  activeAgentKey,
  selectedAgentRow,
  visibleRowIdentities,
}: {
  readonly activeAgentKey: string | null;
  readonly selectedAgentRow?: SelectedAgentRowInfo | null;
  readonly visibleRowIdentities?: ReadonlySet<string> | null;
}): SelectedAgentRowInfo | null {
  if (!selectedAgentRow || !activeAgentKey || selectedAgentRow.agentKey !== activeAgentKey) {
    return null;
  }
  if (visibleRowIdentities && !visibleRowIdentities.has(selectedAgentRow.rowIdentity)) {
    return null;
  }
  return selectedAgentRow;
}

/**
 * 判定侧边栏某条会话行是否处于高亮态：支持同会话在原位与 D3 挂载两处并存时仅高亮当前选中行，且挂载行被过滤后自动回退原位行。
 */
export function isAgentRowActive({
  nodeKey,
  rowIdentity,
  isCrossMounted,
  activeAgentKey,
  selectedAgentRow,
  visibleRowIdentities,
}: {
  readonly nodeKey: string;
  readonly rowIdentity: string;
  readonly isCrossMounted: boolean;
  readonly activeAgentKey: string | null;
  readonly selectedAgentRow?: SelectedAgentRowInfo | null;
  readonly visibleRowIdentities?: ReadonlySet<string> | null;
}): boolean {
  if (activeAgentKey !== nodeKey) return false;
  const effectiveSelected = resolveEffectiveSelectedAgentRow({
    activeAgentKey,
    selectedAgentRow,
    visibleRowIdentities,
  });
  if (effectiveSelected) {
    return effectiveSelected.rowIdentity === rowIdentity;
  }
  return !isCrossMounted;
}

/**
 * 会话创建可选配置扩展字段（对应 `PaseoAgentConfig` 的模式、思考档位与扩展选项）。
 * 原因：使新建子仓与聚合根会话支持透传 Profile 的 `modeId`、`thinkingOptionId`、`options`。
 * 业务背景：避免用户选择预设 Profile 时丢失模式或思考强度配置，同时保持无值时不写多余键的向后兼容性。
 * 影响范围：`buildRepoSessionCreateOptions` 与 `buildWorkspaceRootSessionCreateOptions`。
 */
export interface SessionConfigExtras {
  readonly modeId?: string; // 可选会话模式 ID（如 auto / full-access / plan）
  readonly thinkingOptionId?: string; // 可选思考强度档位 ID（如 low / medium / high / xhigh）
  readonly options?: Readonly<Record<string, unknown>>; // 可选 Provider 扩展配置项
}

/**
 * 构造干净的 `PaseoAgentConfig` 对象：仅在可选字段有实际值时才写入对应键。
 * 原因：保持未传扩展字段时的输出结构与历史契约完全一致，不引入 `undefined` 脏键。
 * 影响范围：`buildRepoSessionCreateOptions` 与 `buildWorkspaceRootSessionCreateOptions`。
 */
function buildAgentSessionConfig(
  providerModel: string,
  extras?: SessionConfigExtras,
): {
  provider: string;
  modeId?: string;
  thinkingOptionId?: string;
  options?: Record<string, unknown>;
} {
  const config: {
    provider: string;
    modeId?: string;
    thinkingOptionId?: string;
    options?: Record<string, unknown>;
  } = {
    provider: providerModel, // 写入标准化 "provider/model" 标识
  };
  const cleanModeId = extras?.modeId?.trim(); // 清洗可选 modeId 首尾空白
  if (cleanModeId) {
    config.modeId = cleanModeId; // 仅在非空时透传 modeId
  }
  const cleanThinkingId = extras?.thinkingOptionId?.trim(); // 清洗可选 thinkingOptionId 首尾空白
  if (cleanThinkingId) {
    config.thinkingOptionId = cleanThinkingId; // 仅在非空时透传 thinkingOptionId
  }
  if (extras?.options && Object.keys(extras.options).length > 0) {
    config.options = { ...extras.options }; // 仅在非空对象时浅拷贝透传 providerOptions
  }
  return config; // 返回满足 PaseoAgentConfig 契约的干净配置对象
}

/**
 * 构造在多仓工作区指定子仓下直连新建会话的入参（供 repo 子行 `+` 按钮、弹窗提交与单测复用）。
 * 原因：尽量传入子仓 `cwd` 与 `workspaceId`，并写入 `paseo.multi-repo.repo-alias` 等标签/元数据维持侧栏归属，同时支持透传 Profile 配置。
 * 业务背景：受 Paseo 0.18.1 宿主限制，绑定 `workspaceId` 时 Daemon 可能将进程 `cwd` 覆写为工作区根，故不承诺子仓进程 `cwd`。
 * 影响范围：`MultiRepoSidebar.tsx` 子仓/单仓新建会话入参构造及单测。
 */
export function buildRepoSessionCreateOptions({
  workspaceId,
  repo,
  providerModel,
  modeId,
  thinkingOptionId,
  options,
  title,
}: {
  readonly workspaceId: string;
  readonly repo: Pick<RepoBinding, "id" | "alias" | "worktreePath">;
  readonly providerModel: string;
  readonly title?: string;
} & SessionConfigExtras) {
  const cleanTitle = title?.trim();
  const resolvedTitle = cleanTitle
    ? cleanTitle.startsWith(`[${repo.alias}]`)
      ? cleanTitle
      : `[${repo.alias}] ${cleanTitle}`
    : `[${repo.alias}] 会话`;
  return {
    config: buildAgentSessionConfig(providerModel, { modeId, thinkingOptionId, options }), // 构造基础 provider 配置并按需透传 Profile 扩展字段
    cwd: repo.worktreePath,
    workspaceId,
    title: resolvedTitle,
    metadata: {
      multiRepoRole: "service-worker",
      multiRepoWorkspaceId: workspaceId,
      multiRepoRepoId: repo.id,
      multiRepoRepoAlias: repo.alias,
      multiRepoWorktreePath: repo.worktreePath,
    },
    labels: {
      "paseo.multi-repo.role": "service-worker",
      "paseo.multi-repo.workspace-id": workspaceId,
      "paseo.multi-repo.repo-id": repo.id,
      "paseo.multi-repo.repo-alias": repo.alias,
    },
  };
}

/**
 * 构造多仓工作区聚合根（Lead）会话新建入参（合并整合本地侧边栏弹窗与 Phase 2 Fix comments 双边调用）。
 * 合并背景：`39f3610`（MRP2-001）与本地未提交均新增同名函数 `buildWorkspaceRootSessionCreateOptions`。
 * 双边保留意图：
 * 1) 严禁写入任何子仓 `metadata`/`labels`/`cwd`/`workspaceId` 或 `[子仓]` 标题前缀，保障归属聚合根；
 * 2) 保留本地 `modeId`/`thinkingOptionId`/`options` 配置透传及 `repos` 冲突子仓前缀防御性校验，未传 `title` 且未传 `workspaceName` 时仅返回 `{ config }` 交由宿主命名；
 * 3) 保留 Phase 2 `workspaceName` 默认聚合标题生成语义（传入 `workspaceName` 且未显式填 `title` 时生成 `${workspaceName} 聚合会话` 或 `"多仓聚合会话"`）。
 * 影响范围：`MultiRepoSidebar.tsx`、`client/changes/review-comments-model.ts`、`FixCommentsModal.tsx`、`sidebar-model.test.ts` 与 `review-comments-model.test.ts`。
 */
export function buildWorkspaceRootSessionCreateOptions({ // 合并双边签名：同时支持本地 SessionConfigExtras/repos 与 Phase 2 workspaceName
  providerModel, // 目标模型配置（provider/model）
  modeId, // 本地保留：可选会话模式 ID
  thinkingOptionId, // 本地保留：可选思考强度 ID
  options, // 本地保留：可选扩展选项映射
  title, // 双边共有：可选自定义会话标题
  workspaceName, // Phase 2 保留：可选工作区名称（传入时在无自定义 title 时生成默认聚合会话标题）
  repos, // 本地保留（P1-3）：可选工作区子仓列表，用于拦截误落子仓的冲突标题前缀
}: {
  readonly providerModel: string; // 必填模型标识
  readonly title?: string; // 可选自定义标题
  readonly workspaceName?: string; // Phase 2 可选工作区名，用于 Fix comments 新建聚合 Lead 会话默认命名
  readonly repos?: readonly Pick<RepoBinding, "alias">[]; // 本地可选子仓列表，开启防御性标题冲突校验
} & SessionConfigExtras): {
  readonly config: {
    readonly provider: string; // 目标 provider/model
    readonly modeId?: string; // 可选模式
    readonly thinkingOptionId?: string; // 可选思考选项
    readonly options?: Record<string, unknown>; // 可选附加选项
  };
  readonly title?: string; // 显式传入 title 或 workspaceName 时返回规范化标题，否则省略交由宿主默认命名
} {
  const cleanTitle = title?.trim(); // 去除自定义标题首尾空白，严禁拼接任何子仓前缀
  if (cleanTitle && repos && repos.length > 0) { // 本地 P1-3：有标题且提供已知子仓列表时执行防御性前缀冲突校验
    const conflictingAlias = findConflictingWorkspaceRootTitleRepoAlias(cleanTitle, repos); // 复用与分组一致的前缀解析语义检测冲突
    if (conflictingAlias) { // 标题会触发误归入对应子仓，立即阻断
      throw new Error( // 抛出清晰中文错误信息，防止任何调用方绕过弹窗误建错落子仓的聚合根会话
        `聚合根会话标题不可使用子仓前缀 [${conflictingAlias}]，否则会被归入子仓「${conflictingAlias}」，请修改标题`,
      ); // 结束冲突错误抛出
    } // 结束冲突拦截分支
  } // 结束防御性校验
  const config = buildAgentSessionConfig(providerModel, { modeId, thinkingOptionId, options }); // 复用标准化会话配置构造器（仅在传入扩展项时写入对应字段）
  if (cleanTitle) { // 优先使用调用方显式提供的非空标题
    return { config, title: cleanTitle }; // 严禁附加任何子仓 labels/metadata
  } // 结束显式标题分支
  if (workspaceName !== undefined) { // Phase 2 语义：调用方显式传入 workspaceName（如 FixCommentsModal）时按工作区名生成聚合 Lead 默认标题
    const cleanWorkspaceName = workspaceName.trim(); // 去除工作区名首尾空白
    const resolvedTitle = cleanWorkspaceName ? `${cleanWorkspaceName} 聚合会话` : "多仓聚合会话"; // 生成不带子仓前缀的 Lead 标题
    return { config, title: resolvedTitle }; // 返回带默认聚合标题的纯聚合根入参
  } // 结束 Phase 2 默认聚合标题分支
  return { config }; // 本地侧边栏 `+` 留空标题且未传 workspaceName 时仅返回 config，由宿主按默认规则命名且归属聚合根
} // 结束 buildWorkspaceRootSessionCreateOptions

/**
 * Provider 模型条目最小结构（兼容 `@getpaseo/protocol` 与单测 mock）。
 * 原因：将解析逻辑从 UI 组件抽离为纯异步函数，便于单测覆盖并减少运行时耦合。
 * 业务背景：新建子仓/工作区会话前需解析合法 `"provider/model"` 字符串。
 * 影响范围：仅用于 `resolveDefaultProviderModel` 内部模型选择。
 */
export interface ProviderModelLike {
  readonly id: string;
  readonly aliases?: readonly string[];
  readonly isSelectable?: boolean;
  readonly isDefault?: boolean;
}

/**
 * Provider 快照条目最小结构（兼容 `ProviderSnapshotEntry` 与含 `defaultModel` 的扩展结构）。
 * 原因：daemon 惰性发现阶段 `snapshot` 可能返回 `status: "loading"` 且 `models` 为空。
 * 业务背景：QA 报告点击 repo `+` 因要求 `models.length > 0` 而误报未配置 Provider。
 * 影响范围：仅用于 `resolveDefaultProviderModel` 候选 Provider 筛选与排序。
 */
export interface ProviderSnapshotEntryLike {
  readonly provider: string;
  readonly status?: string;
  readonly enabled?: boolean;
  readonly models?: readonly ProviderModelLike[];
  readonly defaultModel?: string;
}

/**
 * `resolveDefaultProviderModel` 所需的最小宿主客户端接口。
 * 原因：按需使用 `snapshot`、`listAvailable`、`listModels`、`waitForReady` 与 `config.get`，保持对部分 mock 友好。
 * 业务背景：复用 Paseo 原生 Provider 发现与配置能力，避免硬编码特定 Provider 名。
 * 影响范围：供 `MultiRepoSidebar.tsx` 与单测注入客户端实现。
 */
export interface ProviderResolveClient {
  readonly providers: {
    snapshot(options?: { readonly cwd?: string }): Promise<{
      readonly entries: readonly ProviderSnapshotEntryLike[];
    }>;
    listAvailable?(): Promise<{
      readonly providers: readonly {
        readonly provider: string;
        readonly available: boolean;
      }[];
    }>;
    listModels?(
      provider: string,
      options?: { readonly cwd?: string },
    ): Promise<{
      readonly provider?: string;
      readonly models?: readonly ProviderModelLike[];
      readonly error?: string | null;
    }>;
    waitForReady?(options?: {
      readonly cwd?: string;
      readonly timeoutMs?: number;
    }): Promise<{
      readonly entries: readonly ProviderSnapshotEntryLike[];
    }>;
  };
  readonly config?: {
    get?(): Promise<{
      readonly config?: {
        readonly agentProfiles?: readonly {
          readonly id?: string; // 可选 Profile ID（兼容真实 daemon 配置与最小单测 mock）
          readonly name?: string; // 可选 Profile 展示名称
          readonly provider: string;
          readonly model?: string;
          readonly modeId?: string; // 可选会话模式 ID
          readonly thinkingOptionId?: string; // 可选思考档位 ID
          readonly options?: Readonly<Record<string, unknown>>; // 可选 Provider 扩展配置
          readonly notes?: string; // 可选 Profile 备注说明
        }[];
      };
    }>;
  };
}

/**
 * 规范化拼接 `"provider/model"` 标识（P1-2：仅当模型 ID 已带当前 Provider 前缀时保留原值）。
 * 原因：SDK `@getpaseo/client` 按首个 `/` 拆分 Provider 与模型；若对带命名空间斜杠的模型（如 `opencode` + `anthropic/claude-sonnet`）仅因含 `/` 就跳过拼接，会错误篡改用户选择的 Provider 为 `anthropic`。
 * 业务背景：同时兼容裸模型（`gemini-4-neon`）、已带当前 Provider 前缀模型（`pi/custom-v1`）与带其他命名空间斜杠的模型（`opencode` + `anthropic/claude-sonnet` -> `opencode/anthropic/claude-sonnet`）。
 * 影响范围：`resolveDefaultProviderModel`、`pickModelFromList`、`create-session-model.ts` 与 `CreateSessionModal.tsx`。
 */
export function formatProviderModelSelection(provider: string, modelId: string): string {
  const cleanProvider = provider.trim(); // 去除 Provider 首尾空白，防止非法分隔符
  const cleanModel = modelId.trim(); // 去除模型 ID 首尾空白
  const providerPrefix = `${cleanProvider}/`; // P1-2：构造当前选中 Provider 的专属前缀用于精确判重
  return cleanModel.startsWith(providerPrefix) ? cleanModel : `${providerPrefix}${cleanModel}`; // P1-2：仅复用当前 provider/ 前缀，完整保留模型自身命名空间斜杠
}

/**
 * 从候选模型列表中按优先级挑选默认模型：
 * 1) 若存在指定偏好模型 ID（如 `agentProfiles` 配置），优先匹配之；
 * 2) 否则在可选模型中优先选 `isDefault === true`，再回退首个可用模型。
 * 原因：与 Paseo 原生新建 Agent 表单的模型默认选择语义保持一致。
 * 业务背景：避免直接取数组第 0 项导致忽略 Provider 声明的默认模型或选中不可选条目。
 * 影响范围：`resolveDefaultProviderModel` 与 `create-session-model.ts` 模型挑选阶段。
 */
export function pickModelFromList(
  provider: string,
  models: readonly ProviderModelLike[],
  preferredModelId?: string,
): string | null {
  const cleanPreferred = preferredModelId?.trim(); // 读取可选的模型偏好覆盖项
  if (cleanPreferred) {
    if (models.length === 0) {
      return formatProviderModelSelection(provider, cleanPreferred); // 模型列表未拉取全时信任配置指定模型
    }
    const matched = models.find(
      (m) =>
        m.isSelectable !== false &&
        (m.id === cleanPreferred || m.aliases?.includes(cleanPreferred)),
    ); // 优先精确匹配可选择的偏好模型及其别名
    if (matched) {
      return formatProviderModelSelection(provider, matched.id); // 命中偏好模型立即返回
    }
  }
  if (models.length === 0) {
    return null; // 无候选模型时交由上层尝试按需拉取或切换下一个 Provider
  }
  const selectable = models.filter((m) => m.isSelectable !== false); // 过滤掉不可直选的占位/父级条目
  const pool = selectable.length > 0 ? selectable : models; // 兜底防全量未标 selectable 时仍可取值
  const picked = pool.find((m) => m.isDefault) ?? pool[0]!; // 遵循原生逻辑：isDefault 优先，否则取首个
  return formatProviderModelSelection(provider, picked.id); // 统一输出 "provider/model"
}

/**
 * 判断 Provider 快照条目是否处于可尝试状态（未禁用、非 error/unavailable、且未在可用性探测中明确不可用）。
 * 原因：daemon 惰性初始化期间条目常为 `status: "loading"`，不可因其暂无 models 而误判为不可用。
 * 业务背景：解决无已有会话时点 repo `+` 误报「未找到可用模型」的 P1 缺陷。
 * 影响范围：`resolveDefaultProviderModel` 候选过滤阶段。
 */
export function isUsableProviderEntry(
  entry: ProviderSnapshotEntryLike,
  availabilityMap: ReadonlyMap<string, boolean>,
): boolean {
  if (entry.enabled === false) {
    return false; // 显式禁用的 Provider 绝不参与挑选
  }
  if (entry.status === "error" || entry.status === "unavailable") {
    return false; // 已明确报错或本机不可用的 Provider 直接跳过
  }
  if (availabilityMap.get(entry.provider) === false) {
    return false; // listAvailable 明确报告不可用的 Provider 不必再请求 listModels
  }
  return true; // ready / loading / 未标状态的已启用条目均保留为候选
}

/**
 * 从单个 Provider 条目解析模型（依次检查 `entry.models`、`entry.defaultModel`、配置偏好及按需 `listModels`）。
 * 原因：snapshot 未携带 models 时按需向 daemon 拉取单 Provider 模型列表，避免等待全部慢 Provider 初始化。
 * 业务背景：新 worktree 目录触发冷启动时，`snapshot` 立即可返回 `loading` 空模型条目。
 * 影响范围：`resolveDefaultProviderModel` 候选遍历与 `waitForReady` 兜底阶段。
 */
async function resolveModelForEntry(
  client: ProviderResolveClient,
  cwd: string,
  entry: ProviderSnapshotEntryLike,
  preferredModelId?: string,
): Promise<string | null> {
  if (entry.models && entry.models.length > 0) {
    const picked = pickModelFromList(entry.provider, entry.models, preferredModelId); // snapshot 已有模型列表时直接就地挑选
    if (picked) {
      return picked; // 命中后无需额外 RPC 请求
    }
  }

  const entryDefaultModel = entry.defaultModel?.trim(); // 兼容快照条目直接携带 defaultModel 字段的场景
  if (entryDefaultModel) {
    return formatProviderModelSelection(entry.provider, entryDefaultModel); // 有明确 defaultModel 时直接返回
  }

  const profileModel = preferredModelId?.trim(); // 兼容 daemon config.agentProfiles 已声明默认模型的场景
  if (profileModel) {
    return formatProviderModelSelection(entry.provider, profileModel); // 复用配置模型，无需等待模型目录拉取
  }

  if (typeof client.providers.listModels === "function") {
    try {
      const listed = await client.providers.listModels(entry.provider, { cwd }); // 按需拉取当前候选 Provider 的模型列表
      if (listed && !listed.error && listed.models && listed.models.length > 0) {
        const picked = pickModelFromList(entry.provider, listed.models, preferredModelId); // 从按需列表挑选默认或首个模型
        if (picked) {
          return picked; // 拉取成功立即返回，不再阻塞后续 Provider
        }
      }
    } catch {
      // 单个 Provider 拉取失败时安全回退下一个候选 Provider
    }
  }

  return null; // 当前条目未能解析出模型
}

/**
 * 从当前状态条目中判断 Provider 是否至少未被禁用或不可用（不绑定早期 `listAvailable` 缓存）。
 * 原因：P1-3 要求 `waitForReady` 返回的新快照不得再受调用前 `listAvailable` 假阴性过滤。
 * 业务背景：冷启动或惰性发现阶段，`waitForReady` 就绪后新快照已具备真实状态。
 * 影响范围：`resolveDefaultProviderModel` 的 `waitForReady` 新快照选型阶段。
 */
function isEntryActiveInSnapshot(entry: ProviderSnapshotEntryLike): boolean {
  return entry.enabled !== false && entry.status !== "error" && entry.status !== "unavailable";
}

/**
 * 解析新建子仓/工作区会话所需的 `"provider/model"` 配置：
 * 1) 先提取 `candidateAgents` 历史会话模型作为候选偏好（不跳过启用核验）；
 * 2) 并发查询 `providers.snapshot`、`providers.listAvailable` 与 `config.get`（profile 默认）；
 *    若所有条目 `enabled === false` 直接返回 `null`；否则按当前可用状态核验并优先命中历史/Profile 偏好；
 * 3) 对启用且仍处于 `loading` 的条目（哪怕被早期 `listAvailable` 过滤），限时调用 `waitForReady` 后仅按新快照选模型。
 * 原因：修复 P1-3“历史模型绕过禁用核验”与“loading 条目被早期快照过滤导致 waitForReady 未触发或失效”问题。
 * 业务背景：保证 Provider 全禁用时正确报错，同时避免冷启动阶段误判无可用模型。
 * 影响范围：`MultiRepoSidebar.tsx` 新建子仓会话与新建工作区会话两条入口。
 */
/**
 * 从历史会话列表中提取 Provider 顺序与首个有效模型偏好。
 * 原因：Paseo 运行时 `PluginAgentSnapshot` 的 `provider` 常为裸名称（如 `"antigravity"`）且模型在独立 `model` 字段中，
 *       旧逻辑仅识别 `"provider/model"` 导致历史会话全部被丢弃。
 * 业务背景：同时兼容 `"provider/model"` 与裸 `provider` + 可选 `model`（含 `model: null`）两种格式，供默认选型与弹窗预选共用。
 * 影响范围：`resolveDefaultProviderModel` 与 `create-session-model.ts`。
 */
export function extractHistoryProviderPreferences(
  candidateAgents: readonly Pick<AgentLike, "provider" | "model">[],
): {
  readonly historyProviders: readonly string[];
  readonly historyModelByProvider: ReadonlyMap<string, string>;
} {
  const historyProviders: string[] = []; // 按首次出现顺序记录历史 Provider 列表
  const historyModelByProvider = new Map<string, string>(); // 记录每个历史 Provider 首次出现的有效模型 ID
  for (const agent of candidateAgents) { // 逐条扫描候选历史会话
    const raw = agent.provider?.trim(); // 清洗 provider 字段首尾空白
    if (!raw) continue; // 空 provider 直接跳过
    const slashIdx = raw.indexOf("/"); // 检查是否为传统 "provider/model" 复合串
    if (slashIdx >= 0) { // 包含斜杠时按复合格式解析
      if (slashIdx === 0 || slashIdx >= raw.length - 1) continue; // 忽略 "/model" 或 "provider/" 等畸形斜杠串
      const providerPart = raw.slice(0, slashIdx).trim(); // 拆分 provider 段
      const modelPart = raw.slice(slashIdx + 1).trim(); // 拆分 model 段
      if (!providerPart || !modelPart) continue; // 任一段为空时忽略
      if (!historyProviders.includes(providerPart)) {
        historyProviders.push(providerPart); // 保留首次出现的历史 Provider 顺序
      }
      if (!historyModelByProvider.has(providerPart)) {
        historyModelByProvider.set(providerPart, modelPart); // 仅记录首个合法历史模型偏好
      }
      continue; // 复合格式处理完成，继续下一条
    }
    // 裸 provider 格式（如 PluginAgentSnapshot: provider="antigravity", model="claude-opus-5-5" | null）
    if (!historyProviders.includes(raw)) {
      historyProviders.push(raw); // 即使 model 为 null 也要将有效裸 provider 记入优先序列
    }
    const rawModel = agent.model?.trim(); // 读取独立 model 字段并去除首尾空白
    if (rawModel && !historyModelByProvider.has(raw)) { // 存在非空模型且尚未登记该 Provider 的模型偏好
      const normalizedModel = rawModel.startsWith(`${raw}/`) ? rawModel.slice(raw.length + 1).trim() : rawModel; // 若带同名前缀则提取裸模型 ID 便于与 models 列表精确匹配
      if (normalizedModel) {
        historyModelByProvider.set(raw, normalizedModel); // 记录首个有效模型偏好
      }
    }
  }
  return { historyProviders, historyModelByProvider }; // 返回不可变视图供排序与选型消费
}

/**
 * 计算单个 Provider 条目的就绪度权重（值越小越优先）：
 * `ready + 有模型/defaultModel` (0) < `ready` (1) < `loading/其他` (2)。
 * 原因：在同等归属层级下优先使用已就绪且可直接选模型的条目，避免不必要的按需拉取延迟。
 * 影响范围：`resolveDefaultProviderModel` 候选条目排序。
 */
function getEntryReadinessRank(entry: ProviderSnapshotEntryLike): number {
  if (entry.status === "ready" && ((entry.models?.length ?? 0) > 0 || Boolean(entry.defaultModel?.trim()))) {
    return 0; // 已就绪且已具备模型信息的条目最优先
  }
  if (entry.status === "ready") {
    return 1; // 已就绪待按需拉模型的条目其次
  }
  return 2; // loading 等尚在发现中的条目兜底
}

/**
 * 按多级优先级对候选 Provider 条目进行排序：
 * 1) 命中 `historyProviders` 优先，内部按 `historyProviders.indexOf(provider)` 升序；
 * 2) 其次命中 `profileProviders`，内部按 `profileProviders.indexOf(provider)` 升序；
 * 3) 其余按就绪度优先，同就绪度保留 `providers.snapshot()` 原始顺序；
 * 4) 同等归属与顺位下保持 `ready + 有模型/defaultModel` > `ready` > `loading`。
 * 原因：修复旧 `entryPriority` 对全部历史或 Profile 条目打同分导致退化为 snapshot 顺序（`codex` 排在 `antigravity` 前）的 Bug。
 * 影响范围：`resolveDefaultProviderModel` 主排序与 `waitForReady` 兜底排序。
 */
function sortProviderEntriesByPriority(
  entries: readonly ProviderSnapshotEntryLike[],
  historyProviders: readonly string[],
  profileProviders: readonly string[],
): ProviderSnapshotEntryLike[] {
  const indexed = entries.map((entry, originalIndex) => { // 绑定原始下标确保排序完全确定性
    const historyRank = historyProviders.indexOf(entry.provider); // 查询历史会话顺序索引
    const profileRank = profileProviders.indexOf(entry.provider); // 查询 agentProfiles 配置顺序索引
    const tier = historyRank >= 0 ? 0 : profileRank >= 0 ? 1 : 2; // 0=历史会话, 1=Profile 配置, 2=其余快照
    const tierRank = tier === 0 ? historyRank : tier === 1 ? profileRank : originalIndex; // 历史与 Profile 内严格按配置/历史顺序排列
    return {
      entry, // 原始快照条目
      tier, // 归属大档
      tierRank, // 归属档内顺序索引
      readiness: getEntryReadinessRank(entry), // 就绪度细分权重
      originalIndex, // 原始 snapshot 下标兜底
    };
  });
  indexed.sort((a, b) => { // 严格执行四级确定性比较
    if (a.tier !== b.tier) return a.tier - b.tier; // 第 1 级：历史 > Profile > 其余
    if (a.tier < 2 && a.tierRank !== b.tierRank) return a.tierRank - b.tierRank; // 第 2 级：历史与 Profile 严格按各自出现顺序升序（如 antigravity 优先于 codex）
    if (a.readiness !== b.readiness) return a.readiness - b.readiness; // 第 3 级：同等归属下保持 ready+models > ready > loading
    return a.originalIndex - b.originalIndex; // 第 4 级：保持 providers.snapshot() 原始顺序
  });
  return indexed.map((item) => item.entry); // 解包返回排序后的快照列表
}

/**
 * 解析新建子仓/工作区会话所需的 `"provider/model"` 配置：
 * 1) 先提取 `candidateAgents` 历史会话偏好（兼容 `"provider/model"` 与裸 `provider` + `model` 字段，不跳过启用核验）；
 * 2) 并发查询 `providers.snapshot`、`providers.listAvailable` 与 `config.get`（profile 默认）；
 *    若所有条目 `enabled === false` 直接返回 `null`；否则按历史顺序 > Profile 配置顺序 > 快照就绪顺序选型；
 * 3) 对启用且仍处于 `loading` 的条目（哪怕被早期 `listAvailable` 过滤），限时调用 `waitForReady` 后仅按新快照选模型。
 * 原因：修复历史裸 provider 被忽略以及 `entryPriority` 同分退化为 `codex` 排在 `antigravity` 之前的默认选型缺陷。
 * 业务背景：保证新建会话自动对齐用户最近会话或 `~/.paseo/config.json` 首选 Profile，不再错误回落到 `codex`。
 * 影响范围：`MultiRepoSidebar.tsx` 单仓新建入口与 `CreateSessionModal` 默认推荐逻辑。
 */
export async function resolveDefaultProviderModel(
  client: ProviderResolveClient,
  cwd: string,
  candidateAgents: readonly Pick<AgentLike, "provider" | "model">[],
): Promise<string | null> {
  // 1. 提取历史会话 Provider 顺序与模型偏好（兼容 "provider/model" 与裸 provider + 独立 model 字段），绝不跳过 enabled 核验
  const { historyProviders, historyModelByProvider } =
    extractHistoryProviderPreferences(candidateAgents);

  // 2. 并发拉取 snapshot、本机可用性与 daemon 配置，避免串行放大新建延迟
  const [snapshot, availability, daemonConfig] = await Promise.all([
    client.providers.snapshot({ cwd }).catch(() => null), // 拉取目标目录 Provider 快照
    client.providers.listAvailable?.().catch(() => null) ?? Promise.resolve(null), // 探测本机已安装/可用的 Provider
    client.config?.get?.().catch(() => null) ?? Promise.resolve(null), // 读取可选的 agentProfiles 默认配置
  ]);

  const rawEntries = snapshot?.entries ?? []; // 提取快照条目列表
  if (rawEntries.length > 0 && rawEntries.every((entry) => entry.enabled === false)) {
    return null; // 所有 Provider 均已禁用时直接返回 null（即使存在历史会话也不绕过禁用状态）
  }

  const availabilityMap = new Map<string, boolean>(); // 建立 provider -> available 快速索引
  for (const item of availability?.providers ?? []) {
    availabilityMap.set(item.provider, item.available); // 记录探测出的本机可用状态
  }

  const seedEntries: readonly ProviderSnapshotEntryLike[] =
    rawEntries.length > 0
      ? rawEntries
      : (availability?.providers ?? [])
          .filter((item) => item.available)
          .map((item) => ({ provider: item.provider, status: "loading", enabled: true })); // 快照为空时用可用列表兜底

  const usableEntries = seedEntries.filter((entry) =>
    isUsableProviderEntry(entry, availabilityMap),
  ); // 保留当前未被禁用且未被早期可用性标为不可用的 Provider

  const profileModelByProvider = new Map<string, string>(); // 收集 daemon agentProfiles 中声明的默认模型偏好
  const profileProviders: string[] = []; // 按配置顺序记录已配置 Profile 的 Provider 优先级
  for (const profile of daemonConfig?.config?.agentProfiles ?? []) {
    const providerId = profile.provider?.trim();
    if (!providerId) continue; // 忽略无效空条目
    if (!profileProviders.includes(providerId)) {
      profileProviders.push(providerId); // 记录首次出现的配置顺序
    }
    const modelId = profile.model?.trim();
    if (modelId && !profileModelByProvider.has(providerId)) {
      profileModelByProvider.set(providerId, modelId); // 仅保留首个有效模型偏好
    }
  }

  const getPreferredModel = (provider: string): string | undefined =>
    historyModelByProvider.get(provider) ?? profileModelByProvider.get(provider); // 历史会话模型偏好优先于 Profile 默认偏好

  if (usableEntries.length > 0) {
    const orderedEntries = sortProviderEntriesByPriority(
      usableEntries,
      historyProviders,
      profileProviders,
    ); // 严格按历史顺序 -> Profile 配置顺序 -> 快照就绪度与原序排列，绝不退化为硬编码或无序快照
    for (const entry of orderedEntries) {
      const resolved = await resolveModelForEntry(
        client,
        cwd,
        entry,
        getPreferredModel(entry.provider),
      ); // 依次尝试就地读取、defaultModel 与按需 listModels
      if (resolved) {
        return resolved; // 成功解析任意可用 Provider/Model 即返回
      }
    }
  }

  // 3. 对启用且仍处于 loading 的条目限时等待 waitForReady（不被早期 listAvailable 过滤短路，且后续仅按新快照选模型）
  const hasLoading = rawEntries.some((entry) => entry.enabled !== false && entry.status === "loading");
  if (hasLoading && typeof client.providers.waitForReady === "function") {
    try {
      const readySnapshot = await client.providers.waitForReady({ cwd, timeoutMs: 8_000 }); // 限时等待惰性发现完成，防止永久卡死
      const readyEntries = (readySnapshot?.entries ?? []).filter(isEntryActiveInSnapshot); // P1-3: 仅按新快照状态过滤，不沿用旧 availabilityMap
      const orderedReadyEntries = sortProviderEntriesByPriority(
        readyEntries,
        historyProviders,
        profileProviders,
      ); // 等待就绪后的新快照同样严格遵守历史与 Profile 顺序加权
      for (const entry of orderedReadyEntries) {
        const picked = await resolveModelForEntry(
          client,
          cwd,
          entry,
          getPreferredModel(entry.provider),
        ); // 使用 waitForReady 返回的新快照（含 models/defaultModel/按需 listModels）选模型
        if (picked) {
          return picked; // 发现完成后成功解析则返回
        }
      }
    } catch {
      // 超时或连接异常时交由调用方提示配置 Provider
    }
  }

  return null;
}
