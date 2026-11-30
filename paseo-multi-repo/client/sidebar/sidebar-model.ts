import type { MultiRepoMeta, RepoBinding } from "../../shared/schema";
// 复用路径末级提取纯函数，供无 git 仓库归属的工作区回退显示工作区目录名（basename of cwd）
import { basenameOfPath } from "../wizard/repo-utils";

/**
 * 侧边栏工作区最小视图快照结构（兼容 `PluginWorkspaceSnapshot` 与单测 mock）。
 */
export interface WorkspaceLike {
  readonly id: string;
  readonly hostId: string;
  readonly projectId: string;
  readonly projectDisplayName: string;
  readonly projectRootPath: string;
  readonly directory: string;
  /** 沿用 Paseo 工作区快照自带的项目类型字段，用于区分 git 项目与无 git 目录（不新造 git 探测）。 */
  readonly projectKind?: "git" | "non_git" | "directory";
  readonly kind: string;
  readonly name: string;
  readonly title: string | null;
  readonly branch: string | null;
  readonly indicator: "needs_input" | "failed" | "running" | "attention" | "done";
  readonly diffStat: { readonly additions: number; readonly deletions: number } | null;
  readonly background?: boolean;
  readonly archivingAt?: string | null;
  readonly project?: { readonly key: string };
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
  readonly status: "initializing" | "idle" | "running" | "error" | "closed";
  readonly title: string | null;
  readonly cwd: string;
  readonly requiresAttention?: boolean;
  readonly attentionReason?: "finished" | "error" | "permission" | null;
  readonly parentAgent?: { readonly id: string; readonly key?: string } | null;
  readonly parentAgentId?: string | null;
  readonly background?: boolean;
  readonly labels?: Readonly<Record<string, string>>;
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

export interface AgentTreeNode<A extends AgentLike = AgentLike> {
  readonly key: string;
  readonly agent: A;
  readonly children: readonly AgentTreeNode<A>[];
  /** 全部后代子会话数（包含跨层孙会话）。 */
  readonly descendantCount: number;
  /** 后代子会话中处于 running 或 initializing 状态的数量（包含跨层孙会话）。 */
  readonly runningDescendantCount: number;
}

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
    if (meta) {
      multiWorkspaces.push({ workspace, meta });
      continue;
    }

    singleWorkspaces.push(workspace);
    // S6: 单仓项目分组使用 Host 隔离的 projectKey，防止不同 Host 同 projectId 被合并到同一组
    const projectGroupKey =
      workspace.project?.key || toHostScopedKey(workspace.hostId, workspace.projectId);
    let group = groupMap.get(projectGroupKey);
    if (!group) {
      group = {
        projectId: workspace.projectId,
        projectKey: projectGroupKey,
        projectDisplayName: workspace.projectDisplayName,
        projectRootPath: workspace.projectRootPath,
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

function resolveParentAgentId(agent: AgentLike): string | null {
  const viaRef = agent.parentAgent?.id;
  if (viaRef && viaRef.length > 0) return viaRef;
  if (agent.parentAgentId && agent.parentAgentId.length > 0) return agent.parentAgentId;
  return null;
}

type AgentScopedKey = string;

/**
 * 按 `parentAgent`（兼容跨层嵌套）构建父子会话树，统计每个父节点的总后代子会话数与运行中子会话数。
 * 遇到缺失父节点或循环引用时自动断环提升为根节点，防止死循环或丢失会话。
 * S6: 内部 Map 键与 `node.key` 全部使用 `toHostScopedKey(agent.hostId, agent.id)`，隔离不同 Host 的同裸 ID。
 */
export function buildAgentForest<A extends AgentLike>(agents: readonly A[]): AgentTreeNode<A>[] {
  const byKey = new Map<AgentScopedKey, A>();
  for (const agent of agents) {
    byKey.set(toHostScopedKey(agent.hostId, agent.id), agent);
  }

  // 解析并校验直属父子边（仅允许同 Host 内挂载），消除自环与互环
  const parentOf = new Map<AgentScopedKey, AgentScopedKey>();
  for (const agent of agents) {
    const selfKey = toHostScopedKey(agent.hostId, agent.id);
    const parentId = resolveParentAgentId(agent);
    const parentKey = parentId ? toHostScopedKey(agent.hostId, parentId) : null;
    if (parentKey && parentKey !== selfKey && byKey.has(parentKey)) {
      parentOf.set(selfKey, parentKey);
    }
  }
  for (const agent of agents) {
    const selfKey = toHostScopedKey(agent.hostId, agent.id);
    const seen = new Set<AgentScopedKey>([selfKey]);
    let cursor = parentOf.get(selfKey);
    while (cursor) {
      if (seen.has(cursor)) {
        parentOf.delete(selfKey);
        break;
      }
      seen.add(cursor);
      cursor = parentOf.get(cursor);
    }
  }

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
    if (visiting.has(selfKey)) {
      return {
        key: selfKey,
        agent,
        children: [],
        descendantCount: 0,
        runningDescendantCount: 0,
      };
    }
    visiting.add(selfKey);
    const directChildren = childrenMap.get(selfKey) ?? [];
    const childNodes = directChildren.map(buildNode);
    visiting.delete(selfKey);

    let descendantCount = 0;
    let runningDescendantCount = 0;
    for (const child of childNodes) {
      descendantCount += 1 + child.descendantCount;
      runningDescendantCount +=
        (isAgentActiveStatus(child.agent.status) ? 1 : 0) + child.runningDescendantCount;
    }

    return {
      key: selfKey,
      agent,
      children: childNodes,
      descendantCount,
      runningDescendantCount,
    };
  };

  return roots.map(buildNode);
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
 * S1-cli: 识别子 Agent 所属子仓 alias：
 * 1. 优先读取 `agent.metadata.multiRepoRepoAlias`；
 * 2. 其次读取 `agent.labels["paseo.multi-repo.repo-alias"]`；
 *    （上述显式字段必须合法命中 `repos` 中的某个 `alias`，否则视为无效并继续回退）
 * 3. 最后按目录边界归一化匹配 `cwd` 前缀；
 * 主控 Agent 位于聚合父目录或均未命中时返回 `null`。
 */
export function matchAgentRepoAlias(
  agentOrCwd: string | Pick<AgentLike, "cwd" | "metadata" | "labels"> | null | undefined,
  repos: readonly (Pick<RepoBinding, "alias" | "worktreePath"> & { readonly id?: string })[],
): string | null {
  if (!agentOrCwd) return null;

  const validAliases = new Set(repos.map((r) => r.alias));
  let rawCwd: string | null | undefined;

  if (typeof agentOrCwd === "string") {
    rawCwd = agentOrCwd;
  } else {
    const metaAlias = agentOrCwd.metadata?.multiRepoRepoAlias;
    if (typeof metaAlias === "string" && validAliases.has(metaAlias)) {
      return metaAlias;
    }
    const labelAlias = agentOrCwd.labels?.["paseo.multi-repo.repo-alias"];
    if (typeof labelAlias === "string" && validAliases.has(labelAlias)) {
      return labelAlias;
    }
    // 补充按 repoId 显式标签/元数据反查 alias，覆盖仅写 repoId 的子会话归属场景
    const metaRepoId = agentOrCwd.metadata?.multiRepoRepoId;
    if (typeof metaRepoId === "string") {
      const matched = repos.find((r) => r.id === metaRepoId);
      if (matched) return matched.alias;
    }
    const labelRepoId = agentOrCwd.labels?.["paseo.multi-repo.repo-id"];
    if (typeof labelRepoId === "string") {
      const matched = repos.find((r) => r.id === labelRepoId);
      if (matched) return matched.alias;
    }
    rawCwd = agentOrCwd.cwd;
  }

  if (!rawCwd) return null;
  const normCwd = normalizeFsPath(rawCwd);
  if (!normCwd) return null;

  let bestMatch: { alias: string; length: number } | null = null;
  for (const repo of repos) {
    const normRepo = normalizeFsPath(repo.worktreePath);
    if (!normRepo) continue;

    // 必须精确相等或以 `/` 分隔符进入子目录，严格避免 `api` 误匹配 `api-v2`
    const isExact = normCwd === normRepo;
    const isInside =
      normRepo === "/" ? normCwd.startsWith("/") : normCwd.startsWith(`${normRepo}/`);

    if (isExact || isInside) {
      if (!bestMatch || normRepo.length > bestMatch.length) {
        bestMatch = { alias: repo.alias, length: normRepo.length };
      }
    }
  }

  return bestMatch ? bestMatch.alias : null;
}

/**
 * 生成父会话第 3 行子会话状态副文案（对齐 Atrium 交互与默认折叠语义）。
 */
export function formatSubSessionCaption({
  total,
  running,
  expanded,
}: {
  total: number;
  running: number;
  expanded: boolean;
}): string {
  if (total <= 0) return "";
  if (!expanded) {
    return running > 0
      ? `运行中的下级会话：${running} · 已折叠：${total}`
      : `已折叠下级会话：${total}`;
  }
  return running > 0 ? `运行中的下级会话：${running}` : `下级会话：${total}`;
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
 * 判断工作区或项目是否属于 `paseo-bots` 插件固定目录（`.../paseo-bots/shared/Bots` 或 `Bots` 目录项目）。
 */
export function isBotsProject(
  item: Pick<WorkspaceLike, "projectRootPath" | "projectDisplayName" | "kind">,
): boolean {
  const normRoot = normalizeFsPath(item.projectRootPath ?? "");
  if (normRoot.endsWith("/paseo-bots/shared/Bots")) {
    return true;
  }
  return item.kind === "directory" && item.projectDisplayName.trim() === "Bots";
}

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

/** 工作区归档路由决策结果（P1-2 防未就绪走原生归档）。 */
export interface WorkspaceArchiveDecision {
  /** 归档动作模式：multi-modal（安全预检弹窗）、single-native（宿主原生归档）、blocked（未就绪禁用）。 */
  readonly mode: "multi-modal" | "single-native" | "blocked";
  /** 是否禁用归档按钮。 */
  readonly archiveDisabled: boolean;
  /** 区分本机分类未就绪与远程工作区分类未经确认，用于归档入口提示。 */
  readonly blockReason: "loading" | "error" | "host-unresolved" | "remote-unverified" | null; // 远程分类缺失时单独说明归档禁用原因
}

/**
 * 判定工作区点击归档时的安全路由（P1-2）：
 * 原因：多仓元数据查询未返回或失败时，`multiRepoMap` 为空，绝不能将其误判为单仓并调用宿主 `archive()`。
 * 业务背景：宿主原生 `archive()` 会直接归档工作区而跳过子仓未提交/未推送改动确认。
 * 影响范围：`SingleWorkspaceRow` 归档按钮禁用态与 `handleArchiveSingleWorkspace` 兜底拦截。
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
      mode: "blocked", // 当前 Host 的多仓元数据仍在加载或查询失败时禁止走原生 archive()
      archiveDisabled: true,
      blockReason: queryStatus === "error" ? "error" : "loading",
    };
  }
  return {
    mode: "single-native", // 仅当分类已就绪且确认无聚合元数据时才允许走宿主原生归档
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
 * 构建统一侧边栏视图模型（合并单仓按项目分组与多仓工作区、固定置顶 `.paseo-chat` 与 `Bots`、默认隐藏单仓空工作区）。
 */
export function buildUnifiedSidebarModel<W extends WorkspaceLike, A extends AgentLike>({
  workspaces,
  multiRepoMap,
  agents,
  projects = [],
  gitProjectByScopedDir,
  ownChatDir = null,
  activeWorkspaceKey = null,
  searchQuery = "",
}: {
  readonly workspaces: readonly W[];
  readonly multiRepoMap: ReadonlyMap<string, MultiRepoMeta> | Readonly<Record<string, MultiRepoMeta>>;
  readonly agents: readonly A[];
  /** 可选项目快照列表，用于回溯项目展示名、类型与供分组头 `+` 按钮复用的项目引用。 */
  readonly projects?: readonly ProjectSnapshotLike[];
  /** 可选 `hostScopedKey(hostId, dir) -> git归属` 映射（undefined=未返回，null=确认非git）。 */
  readonly gitProjectByScopedDir?: ReadonlyMap<string, GitProjectResolution | null>;
  readonly ownChatDir?: string | null;
  // 决策 C：移除 showEmptyWorkspaces 参数，改为按多仓/单仓/固定项规则直接收敛
  readonly activeWorkspaceKey?: string | null;
  readonly searchQuery?: string;
}): UnifiedSidebarModel<W, A> {
  const groupedAgents = groupAgentsByWorkspace(workspaces, multiRepoMap, agents);
  const projectByScopedId = new Map<string, ProjectSnapshotLike>();
  const projectByKey = new Map<string, ProjectSnapshotLike>();
  for (const proj of projects) {
    projectByScopedId.set(toHostScopedKey(proj.hostId, proj.id), proj); // 按 Host+ID 索引项目快照防跨主机串扰
    if (proj.key) {
      projectByKey.set(proj.key, proj); // 同时保留 project.key 精确索引
    }
  }

  const chatEntries: UnifiedWorkspaceEntry<W, A>[] = [];
  const botsEntries: UnifiedWorkspaceEntry<W, A>[] = [];
  const workspaceEntries: UnifiedWorkspaceEntry<W, A>[] = [];
  const unifiedItems: UnifiedSidebarItem<W, A>[] = [];
  // 使用可变内部分组缓存，按工作区首次出现顺序稳定归并同一项目分组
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
  const allParentKeys: string[] = [];
  let hiddenEmptyCount = 0;

  for (const workspace of workspaces) {
    const scopedKey = toHostScopedKey(workspace.hostId, workspace.id);
    const meta = lookupMultiMeta(multiRepoMap, scopedKey) ?? null;
    const wsAgents = groupedAgents.get(scopedKey) ?? [];
    const agentForest = buildAgentForest(wsAgents);
    const isChatWorkspace = isChatFolderPath(workspace.projectRootPath, ownChatDir);
    const isBotsWorkspace = !isChatWorkspace && isBotsProject(workspace);
    const repos = meta?.repos ?? [];
    // 单仓为多仓特例：仅当实际包含 >=2 个子仓时按多仓图标/拓扑区分展示
    const isMultiRepo = repos.length > 1;
    const hasAggregateMeta = meta !== null; // P1-4: 1-repo 聚合工作区保持单仓外观但保留聚合元数据标记
    const trimmedDir = workspace.directory?.trim() ?? "";
    const scopedDirKey = trimmedDir ? toHostScopedKey(workspace.hostId, trimmedDir) : "";
    const gitInfo = scopedDirKey ? gitProjectByScopedDir?.get(scopedDirKey) : undefined; // undefined=待返回，null=非git
    const matchedProject =
      projectByScopedId.get(toHostScopedKey(workspace.hostId, workspace.projectId)) ??
      (workspace.project?.key ? projectByKey.get(workspace.project.key) : undefined) ??
      null;

    const searchMatched = matchesSearchFilter(searchQuery, [
      workspace.title,
      workspace.name,
      workspace.branch,
      workspace.projectDisplayName,
      matchedProject?.displayName,
      gitInfo?.repoName, // 支持按真实 git 仓库名检索
      basenameOfPath(workspace.directory), // 支持按工作区目录名检索
      meta?.slug,
      ...repos.flatMap((r) => [r.alias, r.branch]),
      ...wsAgents.map((a) => a.title),
    ]);
    if (!searchMatched) {
      continue;
    }

    const entry: UnifiedWorkspaceEntry<W, A> = {
      scopedKey,
      workspace,
      meta,
      hasAggregateMeta,
      isMultiRepo,
      repos,
      agents: wsAgents,
      agentForest,
    };

    if (isChatWorkspace) {
      // 决策 C / Atrium `.paseo-chat` 规则：仅在有可见会话时展示会话条目（新建对话固定入口由组件层始终保留）
      if (agentForest.length > 0) {
        chatEntries.push(entry);
        allParentKeys.push(...collectParentAgentIds(agentForest));
      }
      continue;
    }

    if (isBotsWorkspace) {
      // 决策 C：Bots 固定项始终保留可见（即使 0 会话也保留入口）
      botsEntries.push(entry);
      allParentKeys.push(...collectParentAgentIds(agentForest));
      continue;
    }

    // 决策 C：多仓工作区（meta !== null）即使 0 会话也保留可见；单仓空工作区默认隐藏（当前 active 工作区可保留）
    const hasAvailableSession = wsAgents.length > 0;
    if (meta === null && !hasAvailableSession && scopedKey !== activeWorkspaceKey) {
      hiddenEmptyCount += 1;
      continue;
    }

    workspaceEntries.push(entry);
    allParentKeys.push(...collectParentAgentIds(agentForest));

    if (isMultiRepo) {
      // 多仓工作区（>=2 repos）与单仓项目分组在统一列表同级共存，保持工作区原始顺序
      unifiedItems.push({
        kind: "multi-repo",
        scopedKey,
        entry,
      });
      continue;
    }

    // 单仓工作区（含 1-repo 聚合特例）按 git 归属 commonDir 或 Paseo projectId 聚合进同一项目分组
    const groupKey = gitInfo
      ? toHostScopedKey(workspace.hostId, `git:${gitInfo.commonDir}`)
      : toHostScopedKey(workspace.hostId, `project:${workspace.projectId}`);
    let group = projectGroupByKey.get(groupKey);
    if (!group) {
      group = {
        kind: "project-group",
        groupKey,
        hostId: workspace.hostId,
        projectId: workspace.projectId, // 保留组内首个可见工作区的 projectId 供分组头 `+` 按钮新建工作区
        projectKey: workspace.project?.key ?? toHostScopedKey(workspace.hostId, workspace.projectId),
        project: matchedProject,
        displayName: resolveProjectGroupDisplayName({
          workspace,
          gitInfo,
          project: matchedProject,
        }),
        entries: [],
      };
      projectGroupByKey.set(groupKey, group);
      unifiedItems.push(group);
    }
    group.entries.push(entry);
  }

  return {
    chatEntries,
    botsEntries,
    workspaceEntries,
    unifiedItems,
    hiddenEmptyCount,
    allParentKeys,
  };
}

/**
 * 构造在多仓工作区指定子仓下直连新建会话的入参（供 repo 子行 `+` 按钮与单测复用）。
 * 原因：尽量传入子仓 `cwd` 与 `workspaceId`，并写入 `paseo.multi-repo.repo-alias` 等标签/元数据维持侧栏归属。
 * 业务背景：受 Paseo 0.18.1 宿主限制，绑定 `workspaceId` 时 Daemon 可能将进程 `cwd` 覆写为工作区根，故不承诺子仓进程 `cwd`。
 * 影响范围：`MultiRepoSidebar.tsx` 子仓/单仓新建会话入参构造及单测。
 */
export function buildRepoSessionCreateOptions({
  workspaceId,
  repo,
  providerModel,
  title,
}: {
  readonly workspaceId: string;
  readonly repo: Pick<RepoBinding, "id" | "alias" | "worktreePath">;
  readonly providerModel: string;
  readonly title?: string;
}) {
  const cleanTitle = title?.trim();
  const resolvedTitle = cleanTitle
    ? cleanTitle.startsWith(`[${repo.alias}]`)
      ? cleanTitle
      : `[${repo.alias}] ${cleanTitle}`
    : `[${repo.alias}] 会话`;
  return {
    config: {
      provider: providerModel,
    },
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
          readonly provider: string;
          readonly model?: string;
        }[];
      };
    }>;
  };
}

/**
 * 规范化拼接 `"provider/model"` 标识（若模型 ID 已带斜杠则保留原值）。
 * 原因：`agents.create` 校验要求 `config.provider` 严格满足 `"provider/model"` 格式。
 * 业务背景：部分 Provider（如 pi）模型 ID 本身含 `/` 前缀，不可重复拼接。
 * 影响范围：`resolveDefaultProviderModel` 返回值格式化。
 */
function formatProviderModelSelection(provider: string, modelId: string): string {
  const cleanProvider = provider.trim(); // 去除 Provider 首尾空白，防止非法分隔符
  const cleanModel = modelId.trim(); // 去除模型 ID 首尾空白
  return cleanModel.includes("/") ? cleanModel : `${cleanProvider}/${cleanModel}`; // 避免对已含 "/" 的模型 ID 重复拼接前缀
}

/**
 * 从候选模型列表中按优先级挑选默认模型：
 * 1) 若存在指定偏好模型 ID（如 `agentProfiles` 配置），优先匹配之；
 * 2) 否则在可选模型中优先选 `isDefault === true`，再回退首个可用模型。
 * 原因：与 Paseo 原生新建 Agent 表单的模型默认选择语义保持一致。
 * 业务背景：避免直接取数组第 0 项导致忽略 Provider 声明的默认模型或选中不可选条目。
 * 影响范围：`resolveDefaultProviderModel` 模型挑选阶段。
 */
function pickModelFromList(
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
function isUsableProviderEntry(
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
export async function resolveDefaultProviderModel(
  client: ProviderResolveClient,
  cwd: string,
  candidateAgents: readonly Pick<AgentLike, "provider">[],
): Promise<string | null> {
  // 1. 仅将既有会话的合法 `provider/model` 记为候选偏好，绝不跳过当前 snapshot/enabled 核验
  const historyProviders: string[] = [];
  const historyModelByProvider = new Map<string, string>();
  for (const agent of candidateAgents) {
    const raw = agent.provider?.trim();
    if (!raw) continue;
    const slashIdx = raw.indexOf("/");
    if (slashIdx <= 0 || slashIdx >= raw.length - 1) continue; // 必须同时存在非空 provider 与 model 段
    const providerPart = raw.slice(0, slashIdx).trim();
    const modelPart = raw.slice(slashIdx + 1).trim();
    if (!providerPart || !modelPart) continue;
    if (!historyProviders.includes(providerPart)) {
      historyProviders.push(providerPart); // 保留首次出现的历史 Provider 优先级
    }
    if (!historyModelByProvider.has(providerPart)) {
      historyModelByProvider.set(providerPart, modelPart); // 仅记录首个合法历史模型偏好
    }
  }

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

  const entryPriority = (entry: ProviderSnapshotEntryLike): number => {
    const tierBonus = historyProviders.includes(entry.provider)
      ? 0 // 已验证当前可用的历史会话 Provider 最优先
      : profileProviders.includes(entry.provider)
        ? 10 // 有原生 Profile 配置的 Provider 其次
        : 20;
    if (entry.status === "ready" && ((entry.models?.length ?? 0) > 0 || entry.defaultModel)) {
      return tierBonus + 0; // 已就绪且自带模型信息的条目最优先
    }
    if (entry.status === "ready") {
      return tierBonus + 1; // 已就绪待按需拉模型的条目其次
    }
    return tierBonus + 2; // loading 等尚在发现中的条目兜底按需拉取
  };

  if (usableEntries.length > 0) {
    const orderedEntries = [...usableEntries].sort((a, b) => entryPriority(a) - entryPriority(b)); // 保持同类条目原始顺序，绝不硬编码 Provider 名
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
      const orderedReadyEntries = [...readyEntries].sort(
        (a, b) => entryPriority(a) - entryPriority(b),
      );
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
