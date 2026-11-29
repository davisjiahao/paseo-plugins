import type { MultiRepoMeta, RepoBinding } from "../../shared/schema";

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
  repos: readonly Pick<RepoBinding, "alias" | "worktreePath">[],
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
