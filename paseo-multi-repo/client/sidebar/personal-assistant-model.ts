import type {
  OwnedSubscription, PaseoAgentListResult, PaseoAgentUpdate, PaseoApi,
  PaseoProviderAvailabilityResult, PaseoProviderModelsResult,
} from "@getpaseo/client";
import {
  formatProviderModelSelection,
  isBotsProject,
  isChatFolderPath,
  isPaseoBotsManagedPath,
  normalizeFsPath,
  resolveCrossHostParentHint,
  resolveParentAgentId,
  toHostScopedKey,
  type AgentLike,
  type ProviderModelLike,
  type ProviderResolveClient,
  type ProviderSnapshotEntryLike,
  type UnifiedWorkspaceEntry,
  type WorkspaceLike,
} from "./sidebar-model";

export const PERSONAL_ASSISTANT_OWNER_VALUE = "personal-assistant" as const;

/**
 * 持久化在 ui-store / 设备独立绑定文档中的个人助理常驻主会话绑定记录（按 Host 隔离，绝不硬编码私有 ID/路径/标题）。
 */
export interface PersonalAssistantBinding {
  readonly hostId: string;
  readonly agentId: string;
  readonly workspaceId?: string;
  readonly boundAt: string;
}

export type PersonalAssistantBindingStatus =
  | "bound"
  | "unbound"
  | "invalid_binding"
  | "ambiguous";

export type PersonalAssistantBindingSource =
  | "persisted"
  | "protocol_primary"
  | "auto_unique"
  | null;

export interface ChildActivity {
  key:string;
  name:string;
  pending:boolean;
  startedAt?:string;
}

export interface AssistantSessionSummary<A extends AgentLike = AgentLike> {
  readonly key: string;
  readonly agent: A;
  readonly workspaceLabel: string | null;
  readonly isPrimary: boolean;
  readonly isHistory: boolean;
  readonly isUnread: boolean;
  readonly isRunning: boolean;
  readonly isPendingConfirm: boolean;
  readonly canBindAsPrimary: boolean;
  readonly trackedTaskCount: number;
  readonly childActivity?:readonly ChildActivity[];
}

export interface PersonalAssistantResolvedState<A extends AgentLike = AgentLike> {
  readonly status: PersonalAssistantBindingStatus;
  readonly bindingSource: PersonalAssistantBindingSource;
  readonly targetHostId: string | null;
  readonly primarySession: A | null;
  readonly staleBinding: PersonalAssistantBinding | null;
  readonly candidates: readonly A[];
  /** 仅包含明确归属个人助理（已持久化绑定或携带助理归属信号）的活跃与历史会话。 */
  readonly childActivity?:readonly ChildActivity[];
  readonly allAssistantSessions: readonly AssistantSessionSummary<A>[];
  /** 可供用户手动绑定为主会话的其他普通非 Bot / 非项目主控 Hermes 根会话（绝不自动选中，也不混入助理会话列表）。 */
  readonly manualCandidates: readonly AssistantSessionSummary<A>[];
  readonly runningCount: number;
  readonly pendingConfirmCount: number;
  readonly errorCount: number;
  readonly unreadCount: number;
}

type AgentWithOptionalRuntimeFields<A extends AgentLike> = A & {
  readonly archivedAt?: string | null;
  readonly updatedAt?: string | null;
  readonly pendingPermissions?: readonly unknown[];
  readonly pendingPermissionsCount?: number;
};

type WorkspaceWithOptionalMetadata<W extends WorkspaceLike> = W & {
  readonly metadata?: Readonly<Record<string, unknown>>;
};

const HERMES_ACP_PROVIDER_BASES = new Set(["hermes", "hermes-acp", "hermes_acp"]);

/**
 * 构造新建个人助理主会话或分支会话的统一结构化归属元数据（R1/R6）：
 * 主会话与分支均带 `paseo.assistantOwner="personal-assistant"`，用于与旧 Bot 自由对话分桶精确隔离。
 */
export function buildPersonalAssistantCreateMetadata(
  role: "primary" | "branch",
): Readonly<Record<string, string>> {
  return {
    "paseo.assistantOwner": PERSONAL_ASSISTANT_OWNER_VALUE,
    "paseo.assistantRole": role,
  };
}

/**
 * 判断会话 Provider 是否属于 Hermes ACP（兼容 `hermes`、`hermes/<model>`、`hermes-acp`），
 * 严禁将其他普通 Provider 或 paseo-bots 会话冒充为 Hermes 常驻助理。
 */
export function isHermesAcpProvider(provider: string | null | undefined): boolean {
  if (typeof provider !== "string") return false;
  const trimmed = provider.trim().toLowerCase();
  if (!trimmed) return false;
  const base = trimmed.split(/[\/\s]/)[0] ?? "";
  return HERMES_ACP_PROVIDER_BASES.has(base);
}

/**
 * 校验 `"provider/model"` 完整格式（与已装 `@getpaseo/client` `parseProviderModel` 同源口径）。
 */
export function isValidProviderModelSelection(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  const sep = trimmed.indexOf("/");
  if (sep <= 0 || sep >= trimmed.length - 1) return false;
  return trimmed.slice(0, sep).trim().length > 0 && trimmed.slice(sep + 1).trim().length > 0;
}

/**
 * R5：同 Host 父会话 ID 解析（直接复用 sidebar-model.ts 的跨 Host 检查，阻断跨 Host 同名父引用挂到本机）。
 */
export function resolveAgentParentId(agent: AgentLike): string | null {
  return resolveParentAgentId(agent);
}

/**
 * 判断会话是否携带任意父引用（含同 Host 与跨 Host 派发信号），用于将远端派生会话排除出根候选。
 */
export function hasAnyParentReference(agent: AgentLike): boolean {
  if (resolveParentAgentId(agent) !== null) return true;
  if (resolveCrossHostParentHint(agent) !== null) return true;
  if (agent.parentAgentId?.trim()) return true;
  if (agent.parentAgent?.id?.trim()) return true;
  if (agent.labels?.["paseo.parent-agent-id"]?.trim()) return true;
  return false;
}

/**
 * 判断会话是否为多仓/项目主控 Lead（`handoff-bridge.ts` 写入的 `paseo.session-role=main`），
 * 严禁将其误识别为个人助理。
 */
export function isProjectLeadSignal(agent: AgentLike): boolean {
  const sessionRoleLabel = agent.labels?.["paseo.session-role"]?.trim().toLowerCase();
  return sessionRoleLabel === "main";
}

/**
 * R1：检查个人助理专属主会话信号（仅认助理专属 labels / metadata，严禁认 `paseo.session-role=main`、私有标题/路径/ID）。
 */
export function isExplicitPrimaryAssistantSignal(agent: AgentLike): boolean {
  const assistantRoleLabel = agent.labels?.["paseo.assistant-role"]?.trim().toLowerCase();
  if (assistantRoleLabel === "primary") return true;
  const metaRole = agent.metadata?.["paseo.assistantRole"];
  if (typeof metaRole === "string" && metaRole.trim().toLowerCase() === "primary") {
    return true;
  }
  return agent.metadata?.["paseo.persistentPrimary"] === true;
}

/**
 * R1/R6：判断会话是否携带个人助理专属归属标记（含主会话与分支会话，用于与旧 Bot 自由对话及无关项目任务隔离）。
 */
export function isOwnedPersonalAssistantSession(agent: AgentLike): boolean {
  if (isExplicitPrimaryAssistantSignal(agent)) return true;
  const ownerMeta = agent.metadata?.["paseo.assistantOwner"];
  if (typeof ownerMeta === "string" && ownerMeta.trim().toLowerCase() === PERSONAL_ASSISTANT_OWNER_VALUE) {
    return true;
  }
  const ownerLabel = agent.labels?.["paseo.assistant-owner"]?.trim().toLowerCase();
  if (ownerLabel === PERSONAL_ASSISTANT_OWNER_VALUE) return true;
  const roleMeta = agent.metadata?.["paseo.assistantRole"];
  if (typeof roleMeta === "string") {
    const norm = roleMeta.trim().toLowerCase();
    if (norm === "primary" || norm === "branch") return true;
  }
  const roleLabel = agent.labels?.["paseo.assistant-role"]?.trim().toLowerCase();
  return roleLabel === "primary" || roleLabel === "branch";
}

function isPathWithinDir(targetPath: string, managedDir: string): boolean {
  const normTarget = normalizeFsPath(targetPath);
  const normManaged = normalizeFsPath(managedDir);
  if (!normTarget || !normManaged || normManaged === "/") return false;
  return normTarget === normManaged || normTarget.startsWith(`${normManaged}/`);
}

function hasBotOwnershipMetadata(meta: Readonly<Record<string, unknown>> | null | undefined): boolean {
  if (!meta) return false;
  for (const key of ["botId", "paseo.botId", "paseoBotsId"]) {
    const val = meta[key];
    if (typeof val === "string" && val.trim().length > 0) return true;
  }
  const dailyCategory = meta["paseo.dailyCategory"];
  if (typeof dailyCategory === "string" && dailyCategory.trim().toLowerCase() === "bot") {
    return true;
  }
  return false;
}

/**
 * R1：判断工作区或会话是否归属已知旧 Bot（paseo-bots 托管目录、本地受管 Bot 目录或 Bot 元数据）。
 */
export function isKnownBotWorkspace<W extends WorkspaceLike>(
  workspace: W | null | undefined,
  managedBotDirs?: ReadonlySet<string>,
): boolean {
  if (!workspace) return false;
  if (isBotsProject(workspace)) return true;
  const wsWithMeta = workspace as WorkspaceWithOptionalMetadata<W>;
  if (hasBotOwnershipMetadata(wsWithMeta.metadata)) return true;
  if (managedBotDirs && managedBotDirs.size > 0) {
    const wsDir = workspace.directory || workspace.projectRootPath || "";
    if (wsDir) {
      for (const dir of managedBotDirs) {
        if (isPathWithinDir(wsDir, dir)) return true;
      }
    }
  }
  return false;
}

const ASSISTANT_EXCLUDED_ISSUE_META_KEYS = [
  "external.issueId",
  "external.issueIdentifier",
  "externalIssueId",
  "externalIssueIdentifier",
] as const;

const VENDOR_ISSUE_META_KEY_RE = /^[a-z][a-z0-9_-]{0,31}\.(?:issueId|issueIdentifier)$/i;

function hasExcludedIssueMetadata(
  meta: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (!meta) return false;
  if (ASSISTANT_EXCLUDED_ISSUE_META_KEYS.some((k) => Boolean(meta[k]))) return true;
  for (const [key, value] of Object.entries(meta)) {
    if (VENDOR_ISSUE_META_KEY_RE.test(key) && Boolean(value)) return true;
  }
  return false;
}

/**
 * 判断工作区是否可被个人助理接纳（同 Host、非 Bot、无研发轨道或工单元数据）。
 * 与 resolvePersonalAssistantState 的排除规则保持单一事实源，防止新建会话落入会被过滤的工作区。
 */
export function isAssistantAcceptableWorkspace<W extends WorkspaceLike>(
  workspace: W | null | undefined,
  targetHostId: string,
  managedBotDirs?: ReadonlySet<string>,
): workspace is W {
  if (!workspace || workspace.hostId !== targetHostId) return false;
  if (isKnownBotWorkspace(workspace, managedBotDirs)) return false;
  const wm = (workspace as WorkspaceWithOptionalMetadata<W>).metadata;
  if (wm?.["paseo.taskTrack"] === "rd") return false;
  if (hasExcludedIssueMetadata(wm)) return false;
  return true;
}

export interface OpenedWorkspaceLike {
  readonly id?: string | null;
  readonly hostId?: string | null;
  readonly directory?: string | null;
  readonly name?: string | null;
  readonly projectRootPath?: string | null;
  readonly projectDisplayName?: string | null;
  readonly kind?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly ref?: { readonly hostId?: string | null; readonly id?: string | null } | null;
  readonly current?: (() => OpenedWorkspaceLike | null) | null;
}

/**
 * 校验 workspaces.open 返回的实际目标工作区是否满足个人助理安全接纳条件；
 * 对缺 ID、跨主机、带研发/工单标记或归属 Bot 托管路径的工作区一律拒绝盲创。
 */
export function resolveOpenedAssistantWorkspace<W extends WorkspaceLike>({
  opened,
  targetHostId,
  workspaces,
  managedBotDirs,
}: {
  readonly opened: OpenedWorkspaceLike | null | undefined;
  readonly targetHostId: string;
  readonly workspaces: readonly W[];
  readonly managedBotDirs?: ReadonlySet<string>;
}):
  | { readonly ok: true; readonly workspaceId: string; readonly directory: string; readonly workspace: W | null }
  | { readonly ok: false; readonly message: string } {
  const snap = typeof opened?.current === "function" ? opened.current() : null;
  const rawId = opened?.id ?? snap?.id;
  const workspaceId = typeof rawId === "string" ? rawId.trim() : "";
  if (!workspaceId) {
    return { ok: false, message: "无法确认个人助理目标工作区，已取消新建，请重试" };
  }
  const explicitHostId =
    opened?.hostId?.trim() || opened?.ref?.hostId?.trim() || snap?.hostId?.trim() || snap?.ref?.hostId?.trim() || "";
  if (explicitHostId && explicitHostId !== targetHostId) {
    return { ok: false, message: "返回的工作区不属于当前主机，已取消新建个人助理会话" };
  }
  const existing = workspaces.find((w) => w.hostId === targetHostId && w.id === workspaceId) ?? null;
  if (existing && !isAssistantAcceptableWorkspace(existing, targetHostId, managedBotDirs)) {
    return {
      ok: false,
      message: "默认聊天工作区已被研发/工单或 Bot 占用，无法作为个人助理目标；请清理该工作区标记或手动绑定安全会话后再试",
    };
  }
  const effectiveDir = opened?.directory || snap?.directory || "";
  const effectiveRoot = opened?.projectRootPath || snap?.projectRootPath || effectiveDir;
  const candidate = {
    id: workspaceId,
    hostId: targetHostId,
    name: opened?.name ?? snap?.name ?? "",
    directory: effectiveDir,
    projectRootPath: effectiveRoot,
    projectDisplayName: opened?.projectDisplayName ?? snap?.projectDisplayName ?? "",
    kind: opened?.kind ?? snap?.kind ?? "directory",
    metadata: opened?.metadata ?? snap?.metadata ?? undefined,
  } as unknown as W;
  if (
    !isAssistantAcceptableWorkspace(candidate, targetHostId, managedBotDirs) ||
    (effectiveDir && isPaseoBotsManagedPath(effectiveDir))
  ) {
    return {
      ok: false,
      message: "默认聊天工作区已被研发/工单或 Bot 占用，无法作为个人助理目标；请清理该工作区标记或手动绑定安全会话后再试",
    };
  }
  return {
    ok: true,
    workspaceId,
    directory: effectiveDir || existing?.directory || "",
    workspace: existing,
  };
}

export function isKnownBotOwnedAgent<W extends WorkspaceLike>(
  agent: AgentLike,
  workspace: W | null | undefined,
  managedBotDirs?: ReadonlySet<string>,
): boolean {
  if (isKnownBotWorkspace(workspace, managedBotDirs)) return true;
  if (isPaseoBotsManagedPath(agent.cwd)) return true;
  if (hasBotOwnershipMetadata(agent.metadata)) return true;
  if (agent.labels?.["paseo.bot-id"]?.trim()) return true;
  if (managedBotDirs && managedBotDirs.size > 0 && agent.cwd) {
    for (const dir of managedBotDirs) {
      if (isPathWithinDir(agent.cwd, dir)) return true;
    }
  }
  return false;
}

type PermissionMap = Map<string, Set<string>>;
type PermissionDelta = (state: PermissionMap) => void;

function toPendingPermissionCountRecord(
  hostId: string,
  byAgentId: ReadonlyMap<string, ReadonlySet<string>>,
): Readonly<Record<string, number>> {
  const next: Record<string, number> = {};
  for (const [agentId, permIds] of byAgentId.entries()) {
    if (permIds.size > 0) {
      next[toHostScopedKey(hostId, agentId)] = permIds.size;
    }
  }
  return next;
}

/**
 * 订阅指定 Host 的真实代理审批状态（`pendingPermissions`），并按 `hostId:agentId` 输出实时待确认计数表。
 * useAgents 不含 pendingPermissions。列表订阅负责快照和 agent_update，独立权限事件与其按到达顺序合并。
 */
export function subscribeHostAgentPendingPermissions(
  client: Pick<PaseoApi, "agents" | "observeEvents"> | null | undefined,
  targetHostId: string | null,
  onChange: (countsByAgentKey: Readonly<Record<string, number>>) => void,
): () => void {
  const hostId = targetHostId?.trim();
  const agents = client?.agents;
  if (!hostId || !client || !agents?.list) {
    onChange({});
    return () => {};
  }

  const controller = new AbortController();
  const { signal } = controller;
  let current: PermissionMap = new Map();
  let lastSerialized = "";
  let generation = 0;
  let subscription: OwnedSubscription<PaseoAgentListResult> | undefined;
  let unsubscribeList: (() => void) | undefined;
  let unsubscribeEarly: (() => void) | undefined;
  let pending: { paging: boolean; deltas: PermissionDelta[] } | null = null;
  let needsReconnect = false;

  const publish = () => {
    if (signal.aborted) return;
    const counts = toPendingPermissionCountRecord(hostId, current);
    const serialized = JSON.stringify(counts);
    if (serialized !== lastSerialized) {
      lastSerialized = serialized;
      onChange(counts);
    }
  };
  const apply = (delta: PermissionDelta) => {
    if (signal.aborted) return;
    if (pending) pending.deltas.push(delta);
    else {
      delta(current);
      publish();
    }
  };
  const flushPending = () => {
    const deltas = pending?.deltas ?? [];
    pending = null;
    for (const delta of deltas) delta(current);
    publish();
  };
  const agentDelta = (update: PaseoAgentUpdate): PermissionDelta => {
    if (update.kind === "remove") {
      const { agentId } = update;
      return state => state.delete(agentId);
    }
    const { id, pendingPermissions } = update.agent;
    const ids = pendingPermissions.map(item => item.id);
    return state => {
      if (ids.length) state.set(id, new Set(ids));
      else state.delete(id);
    };
  };

  // 每份快照只从订阅回调进入一次。翻完所有页才整体替换，旧连接的迟到页不能提交。
  const hydrate = async (first: PaseoAgentListResult) => {
    const version = ++generation;
    // 只继承本次首屏前的增量。重连列表可能先于权限通道恢复，必须丢弃上次翻页队列。
    const deltas = pending && !pending.paging ? pending.deltas : [];
    pending = { paging: true, deltas };
    const next: PermissionMap = new Map();
    const seen = new Set<string>();
    let page = first;
    try {
      while (!signal.aborted && generation === version) {
        for (const { agent } of page.entries) {
          agentDelta({ kind: "upsert", agent })(next);
        }
        if (!page.pageInfo.hasMore) {
          current = next;
          break;
        }
        const cursor = page.pageInfo.nextCursor;
        if (!cursor || seen.has(cursor)) break;
        seen.add(cursor);
        page = await agents.list({ page: { cursor, limit: 200 }, signal });
      }
    } catch {
      // 翻页中断时保留上次完整状态，仍提交已收到的增量。
      if (signal.aborted) return;
    }
    if (signal.aborted || generation !== version) return;
    flushPending();
  };

  const subscribeList = async () => {
    needsReconnect = false;
    const version = ++generation;
    pending = { paging: false, deltas: [] };
    // SDK 在 ready 前就转发更新。先记下与权限事件的交错顺序，晚订阅重放时跳过同一条消息。
    const forwarded = new WeakSet<PaseoAgentUpdate>();
    try {
      unsubscribeEarly = agents.subscribe?.(update => {
        forwarded.add(update);
        const { subscriptionId } = update;
        const delta = agentDelta(update);
        apply(state => {
          if (!subscriptionId || subscriptionId === subscription?.subscriptionId) delta(state);
        });
      });
      const { subscription: list } = await agents.list({ subscribe: {}, signal });
      unsubscribeEarly?.();
      unsubscribeEarly = undefined;
      if (signal.aborted) {
        void list.release().catch(() => {});
        return;
      }
      subscription = list;
      unsubscribeList = list.subscribe({
        snapshot: snapshot => { void hydrate(snapshot); },
        update: message => {
          if (message.type === "agent_update" && !forwarded.has(message.payload)) {
            apply(agentDelta(message.payload));
          }
        },
        error: () => {
          if (signal.aborted || subscription !== list) return;
          needsReconnect = true;
          subscription = undefined;
          // 自动恢复失败后不会再收到本轮快照。废弃旧连接未完成的翻页，只回放本轮等待的权限事件。
          generation++;
          if (pending?.paging) pending = null;
          flushPending();
        },
      });
    } catch {
      unsubscribeEarly?.();
      unsubscribeEarly = undefined;
      if (signal.aborted) return;
      needsReconnect = true;
      try {
        const fallback = await agents.list({ signal });
        if (!signal.aborted && generation === version) await hydrate(fallback);
      } catch {
        if (signal.aborted || generation !== version) return;
        flushPending();
      }
    }
  };

  const events = client.observeEvents?.([
    "agent_permission_request", "agent_permission_resolved",
  ], { signal });
  const unsubscribeEvents = events?.subscribe({
    snapshot: () => {
      if (signal.aborted) return;
      // SDK 自动恢复正常列表。仅失败的订阅在权限通道恢复时重建，无定时轮询。
      if (needsReconnect) void subscribeList();
      else if (subscription && !subscription.subscriptionId) {
        generation++;
        pending = { paging: false, deltas: [] };
      }
    },
    update: message => {
      if (message.type === "agent_permission_request") {
        const { agentId, request } = message.payload;
        apply(state => {
          const ids = state.get(agentId) ?? new Set<string>();
          ids.add(request.id);
          state.set(agentId, ids);
        });
      } else if (message.type === "agent_permission_resolved") {
        const { agentId, requestId } = message.payload;
        apply(state => {
          const ids = state.get(agentId);
          ids?.delete(requestId);
          if (!ids?.size) state.delete(agentId);
        });
      }
    },
  });
  void subscribeList();

  return () => {
    controller.abort();
    unsubscribeEarly?.();
    unsubscribeList?.();
    unsubscribeEvents?.();
    void subscription?.release().catch(() => {});
    void events?.release().catch(() => {});
  };
}

/**
 * R3：判断任务/会话是否处于「待确认」状态——仅采信有效审批或显式待确认信号，
 * 严禁把单纯 error（requiresAttention=false / attentionReason="error"）或 finished 未读计入待确认。
 */
export function isAssistantTaskPendingConfirm(
  agent: AgentLike,
  pendingPermissionsCountByAgentKey?: Readonly<Record<string, number>>,
): boolean {
  if (agent.status === "closed") return false;
  if (agent.metadata?.["paseo.pendingConfirmation"] === true) return true;
  if (agent.requiresAttention === true && agent.attentionReason === "permission") {
    return true;
  }
  if (pendingPermissionsCountByAgentKey) {
    const scopedKey = toHostScopedKey(agent.hostId, agent.id);
    const liveCount = pendingPermissionsCountByAgentKey[scopedKey];
    if (typeof liveCount === "number") {
      return liveCount > 0;
    }
  }
  const runtime = agent as AgentWithOptionalRuntimeFields<AgentLike>;
  if (Array.isArray(runtime.pendingPermissions) && runtime.pendingPermissions.length > 0) {
    return true;
  }
  if (typeof runtime.pendingPermissionsCount === "number" && runtime.pendingPermissionsCount > 0) {
    return true;
  }
  return false;
}

/**
 * R3：判断任务是否处于异常失败态（独立于待确认，不混入待确认或进行中）。
 */
export function isAssistantTaskError(
  agent: AgentLike,
  pendingPermissionsCountByAgentKey?: Readonly<Record<string, number>>,
): boolean {
  if (agent.status === "closed") return false;
  if (isAssistantTaskPendingConfirm(agent, pendingPermissionsCountByAgentKey)) return false;
  return (
    agent.status === "error" ||
    (agent.requiresAttention === true && agent.attentionReason === "error")
  );
}

/**
 * 判断任务/会话是否处于「进行中」状态（已归入待确认的不重复计入进行中）。
 */
export function isAssistantTaskRunning(
  agent: AgentLike,
  pendingPermissionsCountByAgentKey?: Readonly<Record<string, number>>,
): boolean {
  if (isAssistantTaskPendingConfirm(agent, pendingPermissionsCountByAgentKey)) return false;
  return agent.status === "running" || agent.status === "initializing";
}

/**
 * 判断会话是否存在未读完成回复（与待确认审批严格分离）。
 */
export function isAssistantSessionUnread(agent: AgentLike): boolean {
  return agent.requiresAttention === true && agent.attentionReason === "finished";
}

// 只识别当前轮的显式时间戳；无时区、日历溢出或未来值均不推算。
function turnStart(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match || !(Date.parse(value) <= Date.now())) return undefined;
  return new Date(match[1]).toISOString().slice(0, 10) === match[1] ? value : undefined;
}

function getAgentActivityTs<A extends AgentLike>(agent: AgentWithOptionalRuntimeFields<A>): number {
  const raw = agent.lastActivityAt ?? agent.updatedAt ?? agent.createdAt ?? "";
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function sortAgentsByRecentDesc<A extends AgentLike>(agents: readonly A[]): A[] {
  return [...agents].sort((a, b) => {
    const tsDiff = getAgentActivityTs(b) - getAgentActivityTs(a);
    if (tsDiff !== 0) return tsDiff;
    return a.id.localeCompare(b.id);
  });
}

/**
 * R3/R5：收集指定根会话下的全部同 Host 派生子任务（无环 BFS，排除根节点自身普通聊天活动，且严格校验跨 Host 父引用）。
 */
function collectDelegatedTaskAgents<A extends AgentLike>(
  rootAgent: A,
  scopedAgents: readonly A[],
): readonly A[] {
  const rootKey = toHostScopedKey(rootAgent.hostId, rootAgent.id);
  const byKey = new Map<string, A>();
  const childrenByParentId = new Map<string, A[]>();

  for (const agent of scopedAgents) {
    const withArchived = agent as AgentWithOptionalRuntimeFields<A>;
    if (withArchived.archivedAt || agent.metadata?.archived === true) continue;
    const key = toHostScopedKey(agent.hostId, agent.id);
    if (!byKey.has(key)) {
      byKey.set(key, agent);
    }
  }

  for (const agent of byKey.values()) {
    // R5：复用 sidebar-model.ts resolveParentAgentId，遇到跨 Host 父引用返回 null 阻断挂树
    const parentId = resolveParentAgentId(agent);
    if (!parentId) continue;
    const list = childrenByParentId.get(parentId);
    if (list) list.push(agent);
    else childrenByParentId.set(parentId, [agent]);
  }

  const visited = new Set<string>([rootKey]);
  const delegated: A[] = [];
  const queue: A[] = [rootAgent];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = childrenByParentId.get(current.id) ?? [];
    for (const child of children) {
      const childKey = toHostScopedKey(child.hostId, child.id);
      if (visited.has(childKey)) continue;
      visited.add(childKey);
      delegated.push(child);
      queue.push(child);
    }
  }

  return delegated;
}

/**
 * R3：主卡与管理行共用的跟进任务统计口径——排除根节点普通聊天运行，仅统计派发子任务及真实待确认审批。
 */
function summarizeTrackedTasksForRoot<A extends AgentLike>(
  rootAgent: A,
  scopedAgents: readonly A[],
  pendingPermissionsCountByAgentKey: Readonly<Record<string, number>> | undefined,
  rootPending: boolean,
): {
  readonly runningCount: number;
  readonly pendingConfirmCount: number;
  readonly errorCount: number;
  readonly activeTrackedCount: number;
} {
  if (rootAgent.status === "closed") {
    return { runningCount: 0, pendingConfirmCount: 0, errorCount: 0, activeTrackedCount: 0 };
  }
  const delegated = collectDelegatedTaskAgents(rootAgent, scopedAgents);
  let runningCount = 0;
  let pendingConfirmCount = 0;
  let errorCount = 0;

  // 根节点自身仅有真实待确认审批时计入 pendingConfirm；普通聊天回复（running/initializing）绝不计入进行中任务
  if (rootPending) {
    pendingConfirmCount += 1;
  }

  for (const item of delegated) {
    if (item.status === "closed") continue;
    if (isAssistantTaskPendingConfirm(item, pendingPermissionsCountByAgentKey)) {
      pendingConfirmCount += 1;
    } else if (isAssistantTaskRunning(item, pendingPermissionsCountByAgentKey)) {
      runningCount += 1;
    } else if (isAssistantTaskError(item, pendingPermissionsCountByAgentKey)) {
      errorCount += 1;
    }
  }

  return {
    runningCount,
    pendingConfirmCount,
    errorCount,
    activeTrackedCount: runningCount + pendingConfirmCount,
  };
}

/**
 * 解析个人助理常驻 Hermes ACP 主会话、候选列表、可手动绑定候选、历史记录与实时去重任务计数。
 * - S1：目标 Host 严格要求已确认的 `currentHostId`，未明时 fail-closed，绝不从 agents 快照反推跨 Host 目标；
 * - R1：自动识别仅认助理专属信号，排除已知 Bot 与普通项目主控 Lead，保留已有无标记常驻 Hermes 手选能力；
 * - R3/R5：主卡与管理行共用跟进任务统计口径，排除普通聊天、纯错误、完成未读与跨 Host 同名父引用。
 */
export function resolvePersonalAssistantState<
  W extends WorkspaceLike = WorkspaceLike,
  A extends AgentLike = AgentLike,
>({
  agents,
  workspaces,
  currentHostId,
  persistedBindingByHost = {},
  managedBotDirs,
  pendingPermissionsCountByAgentKey,
}: {
  readonly agents: readonly A[];
  readonly workspaces: readonly W[];
  readonly currentHostId: string | null;
  readonly persistedBindingByHost?: Readonly<Record<string, PersonalAssistantBinding>>;
  readonly managedBotDirs?: ReadonlySet<string>;
  readonly pendingPermissionsCountByAgentKey?: Readonly<Record<string, number>>;
}): PersonalAssistantResolvedState<A> {
  // 1. S1 严格 fail-closed：仅采信明确确认的 currentHostId，绝不从 agents 列表反推主机
  const targetHostId = currentHostId?.trim() || null;
  if (!targetHostId) {
    return {
      status: "unbound",
      bindingSource: null,
      targetHostId: null,
      primarySession: null,
      staleBinding: null,
      candidates: [],
      allAssistantSessions: [],
      manualCandidates: [],
      runningCount: 0,
      pendingConfirmCount: 0,
      errorCount: 0,
      unreadCount: 0,
    };
  }

  // 2. 按 Host 隔离并按 scopedKey 去重会话与工作区
  const dedupedAgentsMap = new Map<string, A>();
  const roots:A[]=[];
  const conflictingParents = new Set<string>();
  const pending = (a: A) => isAssistantTaskPendingConfirm(a, pendingPermissionsCountByAgentKey);
  // 同父副本只竞争本次展示信号。权限解除后，仍在运行的副本优先于空闲或关闭。
  const activityRank = (a: A) => pending(a) ? 2 : isAssistantTaskRunning(a, pendingPermissionsCountByAgentKey) ? 1 : 0;
  for (const agent of agents) {
    if (agent.hostId !== targetHostId) continue;
    const withArchived = agent as AgentWithOptionalRuntimeFields<A>;
    if (withArchived.archivedAt || agent.metadata?.archived === true) continue;
    roots.push(agent);
    const key = toHostScopedKey(agent.hostId, agent.id);
    // 仅归并本次快照。同键但父引用冲突不能猜归属，也不能把权限带入另一根。
    if (conflictingParents.has(key) || agent.background) continue;
    const previous = dedupedAgentsMap.get(key);
    if (previous && resolveParentAgentId(previous) !== resolveParentAgentId(agent)) {
      conflictingParents.add(key);
      dedupedAgentsMap.delete(key);
    } else if (!previous || activityRank(agent) > activityRank(previous)) {
      dedupedAgentsMap.set(key, agent);
    }
  }
  const scopedAgents = Array.from(dedupedAgentsMap.values());

  const workspaceByScopedId = new Map<string, W>();
  for (const ws of workspaces) {
    if (ws.hostId !== targetHostId) continue;
    workspaceByScopedId.set(toHostScopedKey(ws.hostId, ws.id), ws);
  }

  const persistedBinding = persistedBindingByHost[targetHostId] ?? null;

  // 3. 提取本 Host 下全部非后台、非归档、非 Bot、非派生子会话的根级 Hermes ACP 会话，
  //    并按归属拆分为「助理归属会话」与「可供手选的普通 Hermes 候选」
  const assistantOwnedRoots: A[] = [];
  const pendingRoots = new Set<string>();
  const liveOwnedRoots = new Map<string, A>();
  const manualSelectableRoots: A[] = [];

  for (const agent of roots) {
    if (agent.background) continue;
    if (!isHermesAcpProvider(agent.provider)) continue;
    // R5：任何同 Host 或跨 Host 派生子会话均排除出根候选
    if (hasAnyParentReference(agent)) continue;
    const ws = workspaceByScopedId.get(toHostScopedKey(agent.hostId, agent.workspaceId));
    // R1：已知 Bot 归属会话绝不自动选中、也不混入个人助理候选
    if (isKnownBotOwnedAgent(agent, ws, managedBotDirs)) continue;
    const wm=(ws as WorkspaceWithOptionalMetadata<W>|undefined)?.metadata;
    if(isProjectLeadSignal(agent)||agent.metadata?.["paseo.taskTrack"]==="rd"||wm?.["paseo.taskTrack"]==="rd"||
      hasExcludedIssueMetadata(agent.metadata)||hasExcludedIssueMetadata(wm))continue;

    const isPersistedTarget = persistedBinding?.hostId === targetHostId && persistedBinding.agentId === agent.id;
    if (isPersistedTarget || isOwnedPersonalAssistantSession(agent)) {
      // 仅合并已确认归属的根提醒，保留原绑定对象和会话本身的生命周期。
      if (agent.status !== "closed") {
        liveOwnedRoots.set(agent.id, agent);
        if (pending(agent)) pendingRoots.add(agent.id);
      }
      if(!assistantOwnedRoots.some(a=>a.id===agent.id))assistantOwnedRoots.push(agent);
    } else if (agent.status !== "closed" && !isProjectLeadSignal(agent)) {
      // 无专属标记的普通活跃常驻 Hermes：保留给用户手选，但绝不自动选中也不混入助理归属列表
      if(!manualSelectableRoots.some(a=>a.id===agent.id))manualSelectableRoots.push(agent);
    }
  }

  const activeAssistantOwned = sortAgentsByRecentDesc(
    assistantOwnedRoots.filter((a) => a.status !== "closed"),
  );
  const historyAssistantOwned = sortAgentsByRecentDesc(
    assistantOwnedRoots.filter((a) => a.status === "closed"),
  );
  const sortedManualCandidates = sortAgentsByRecentDesc(manualSelectableRoots.filter(m=>!assistantOwnedRoots.some(a=>a.id===m.id)));

  // 4. 解析主会话绑定状态（R1：自动识别只认助理专属信号，绝不误选项目 Lead / 旧 Bot / 无关仓库任务）
  let status: PersonalAssistantBindingStatus;
  let bindingSource: PersonalAssistantBindingSource = null;
  let primarySession: A | null = null;
  let staleBinding: PersonalAssistantBinding | null = null;

  if (persistedBinding) {
    const matched = activeAssistantOwned.find((c) => c.id === persistedBinding.agentId) ?? null;
    if (matched) {
      status = "bound";
      bindingSource = "persisted";
      primarySession = matched;
    } else {
      status = "invalid_binding";
      staleBinding = persistedBinding;
    }
  } else if (activeAssistantOwned.length === 0) {
    status = "unbound";
  } else {
    const explicitPrimaries = activeAssistantOwned.filter(isExplicitPrimaryAssistantSignal);
    if (explicitPrimaries.length === 1) {
      status = "bound";
      bindingSource = "protocol_primary";
      primarySession = explicitPrimaries[0]!;
    } else if (explicitPrimaries.length > 1) {
      status = "ambiguous";
    } else if (activeAssistantOwned.length === 1) {
      // 仅当存在唯一明确归属个人助理（携带 assistantOwner/branch）的活跃会话时可自动收敛，
      // 用户直达后由调用方持久化固定其身份
      status = "bound";
      bindingSource = "auto_unique";
      primarySession = activeAssistantOwned[0]!;
    } else {
      status = "ambiguous";
    }
  }

  // 5. R3：计算已绑定助理的实时去重任务计数（主卡与管理行共用 summarizeTrackedTasksForRoot）
  let runningCount = 0;
  let pendingConfirmCount = 0;
  let errorCount = 0;
  let unreadCount = 0;

  if (status === "bound" && primarySession) {
    const taskStats = summarizeTrackedTasksForRoot(
      primarySession,
      scopedAgents,
      pendingPermissionsCountByAgentKey,
      pendingRoots.has(primarySession.id),
    );
    runningCount = taskStats.runningCount;
    pendingConfirmCount = taskStats.pendingConfirmCount;
    errorCount = taskStats.errorCount;
    // 未读回复仅统计归属个人助理的活跃会话自身，避免子任务或无关仓库会话造成主卡片误报
    for (const session of activeAssistantOwned) {
      if (isAssistantSessionUnread(session)) {
        unreadCount += 1;
      }
    }
  }

  // 6. 组装管理列表摘要
  const toSummary = (agent: A): AssistantSessionSummary<A> => {
    const key = toHostScopedKey(agent.hostId, agent.id);
    const ws = workspaceByScopedId.get(toHostScopedKey(agent.hostId, agent.workspaceId));
    const workspaceLabel = ws?.title?.trim() || ws?.name?.trim() || null;
    const isPrimary = Boolean(primarySession && primarySession.id === agent.id);
    const isHistory = agent.status === "closed";
    // 历史根先到时仅取同归属活跃副本计算图标。绑定、跳转和恢复命令仍用原始 agent。
    const displayRoot = isHistory ? liveOwnedRoots.get(agent.id) ?? agent : agent;
    const rootPending = displayRoot.status !== "closed" && (pendingRoots.has(agent.id) || pending(displayRoot));
    const stats = summarizeTrackedTasksForRoot(
      displayRoot,
      scopedAgents,
      pendingPermissionsCountByAgentKey,
      rootPending,
    );
    return {
      key,
      agent,
      workspaceLabel,
      isPrimary,
      isHistory,
      isUnread: isAssistantSessionUnread(agent),
      isRunning: isAssistantTaskRunning(agent, pendingPermissionsCountByAgentKey),
      isPendingConfirm: rootPending,
      canBindAsPrimary: !isHistory && !isPrimary,
      trackedTaskCount: stats.activeTrackedCount,
      childActivity: displayRoot.status === "closed" ? [] : collectDelegatedTaskAgents(displayRoot,scopedAgents).flatMap(child=>{
        if (child.hostId!==targetHostId || child.status==="closed" || child.background) return [];
        const pending=isAssistantTaskPendingConfirm(child,pendingPermissionsCountByAgentKey);
        if (!pending && !isAssistantTaskRunning(child,pendingPermissionsCountByAgentKey))return [];
        const start=(child as {currentTurnStartedAt?:unknown}).currentTurnStartedAt;
        return [{key:toHostScopedKey(child.hostId,child.id), name:child.title?.trim()||"未命名子任务", pending,
          startedAt: !pending && child.status === "running" ? turnStart(start) : undefined}];
      }),
    };
  };

  const orderedOwnedRoots: A[] = [];
  if (primarySession) orderedOwnedRoots.push(primarySession);
  for (const candidate of activeAssistantOwned) {
    if (primarySession && candidate.id === primarySession.id) continue;
    orderedOwnedRoots.push(candidate);
  }
  for (const hist of historyAssistantOwned) {
    orderedOwnedRoots.push(hist);
  }

  // 所有已确认归属的根会话参与总览，显示截断和当前选中均不改变统计。
  const allAssistantSessions=orderedOwnedRoots.map(toSummary);
  const children=new Map<string,ChildActivity>();
  for(const row of allAssistantSessions)for(const c of row.childActivity??[]){
    if(c.pending || !children.has(c.key))children.set(c.key,c);
  }
  return {
    status,
    bindingSource,
    targetHostId,
    primarySession,
    staleBinding,
    candidates: activeAssistantOwned,
    allAssistantSessions, childActivity:[...children.values()],
    manualCandidates: sortedManualCandidates.map(toSummary),
    runningCount,
    pendingConfirmCount,
    errorCount,
    unreadCount,
  };
}

/**
 * R2/S1：为新建个人助理会话解析安全目标工作区（严格同 Host，绝不跨 Host、绝不在失效/歧义态猜无关项目工作区）。
 */
export type PersonalAssistantWorkspaceResolution<W extends WorkspaceLike = WorkspaceLike> =
  | {
      readonly kind: "existing_workspace";
      readonly hostId: string;
      readonly workspaceId: string;
      readonly directory: string;
      readonly workspace: W | null;
    }
  | {
      readonly kind: "open_default_chat_dir";
      readonly hostId: string;
    }
  | {
      readonly kind: "require_explicit_selection";
      readonly message: string;
    };

export function resolvePersonalAssistantCreateWorkspace<
  W extends WorkspaceLike = WorkspaceLike,
  A extends AgentLike = AgentLike,
>({
  state,
  targetHostId,
  workspaces,
  chatEntries,
  managedBotDirs,
}: {
  readonly state: PersonalAssistantResolvedState<A>;
  readonly targetHostId: string;
  readonly workspaces: readonly W[];
  readonly chatEntries: readonly UnifiedWorkspaceEntry<W, A>[];
  readonly managedBotDirs?: ReadonlySet<string>;
}): PersonalAssistantWorkspaceResolution<W> {
  const sameHostWorkspaces = workspaces.filter((w) => w.hostId === targetHostId);
  const findSameHostWs = (workspaceId: string | undefined): W | null => {
    if (!workspaceId) return null;
    const found = sameHostWorkspaces.find((w) => w.id === workspaceId) ?? null;
    if (!isAssistantAcceptableWorkspace(found, targetHostId, managedBotDirs)) return null;
    return found;
  };
  const isAcceptableChatWorkspace = (ws: W | null | undefined): ws is W => {
    if (!isAssistantAcceptableWorkspace(ws, targetHostId, managedBotDirs)) return false;
    const latest = sameHostWorkspaces.find((w) => w.id === ws.id);
    return !latest || isAssistantAcceptableWorkspace(latest, targetHostId, managedBotDirs);
  };
  const sameHostChatWs =
    chatEntries.find((entry) => isAcceptableChatWorkspace(entry.workspace))?.workspace ??
    sameHostWorkspaces.find(
      (w) =>
        !w.archivingAt &&
        (isChatFolderPath(w.projectRootPath) || isChatFolderPath(w.directory)) &&
        isAssistantAcceptableWorkspace(w, targetHostId, managedBotDirs),
    ) ??
    null;

  // 1. 已绑定态：仅从已确认主会话继承工作区（必须同 Host 且可被助理接纳）
  if (state.status === "bound" && state.primarySession && state.primarySession.hostId === targetHostId) {
    const matched = findSameHostWs(state.primarySession.workspaceId);
    if (matched) {
      return {
        kind: "existing_workspace",
        hostId: targetHostId,
        workspaceId: matched.id,
        directory: matched.directory,
        workspace: matched,
      };
    }
    const rawBoundWs = state.primarySession.workspaceId
      ? sameHostWorkspaces.find((w) => w.id === state.primarySession!.workspaceId) ?? null
      : null;
    if (rawBoundWs || isPaseoBotsManagedPath(state.primarySession.cwd)) {
      return {
        kind: "require_explicit_selection",
        message: "当前绑定工作区已被研发/工单或 Bot 占用，无法继续作为个人助理目标；请先重新绑定安全会话后再新建",
      };
    }
    // 同机对应工作区信息尚未到达或归属未确认时，严禁凭旧 workspaceId 直接落单或旁路回退，立即提示稍后重试
    return {
      kind: "require_explicit_selection",
      message: "工作区正在加载，请稍后重试",
    };
  }

  // 2. 绑定失效态：优先验证原绑定工作区是否仍在同 Host 上；失效才安全回退同 Host 助理/聊天目录，绝不猜研发工作区
  if (state.status === "invalid_binding") {
    if (state.staleBinding?.hostId === targetHostId && state.staleBinding.workspaceId) {
      const origWs = findSameHostWs(state.staleBinding.workspaceId);
      if (origWs) {
        return {
          kind: "existing_workspace",
          hostId: targetHostId,
          workspaceId: origWs.id,
          directory: origWs.directory,
          workspace: origWs,
        };
      }
    }
    if (sameHostChatWs) {
      return {
        kind: "existing_workspace",
        hostId: targetHostId,
        workspaceId: sameHostChatWs.id,
        directory: sameHostChatWs.directory,
        workspace: sameHostChatWs,
      };
    }
    return { kind: "open_default_chat_dir", hostId: targetHostId };
  }

  // 3. 多候选歧义态：仅当全部同 Host 助理候选共属同一已验证工作区时复用，跨多工作区时绝不猜测，要求显式选择主会话
  if (state.status === "ambiguous") {
    const sameHostCandidates = state.candidates.filter((c) => c.hostId === targetHostId);
    const distinctWsIds = new Set(sameHostCandidates.map((c) => c.workspaceId).filter(Boolean));
    if (distinctWsIds.size === 1) {
      const onlyWsId = Array.from(distinctWsIds)[0]!;
      const onlyWs = findSameHostWs(onlyWsId);
      if (onlyWs) {
        return {
          kind: "existing_workspace",
          hostId: targetHostId,
          workspaceId: onlyWs.id,
          directory: onlyWs.directory,
          workspace: onlyWs,
        };
      }
    }
    return {
      kind: "require_explicit_selection",
      message: "检测到多个不同工作区的助理候选会话，请先在下方点击「设为主会话」确定归属后再新建",
    };
  }

  // 4. 未绑定态：仅使用同 Host 已有聊天工作区或打开同 Host 默认聊天目录，绝不从外部项目 Hermes 猜工作区
  if (sameHostChatWs) {
    return {
      kind: "existing_workspace",
      hostId: targetHostId,
      workspaceId: sameHostChatWs.id,
      directory: sameHostChatWs.directory,
      workspace: sameHostChatWs,
    };
  }
  return { kind: "open_default_chat_dir", hostId: targetHostId };
}

function pickHermesModelFromList(
  provider: string,
  models: readonly ProviderModelLike[],
  preferredModelId?: string,
): string | null {
  if (models.length === 0) return null;
  const preferred = preferredModelId?.trim();
  if (preferred) {
    const exact = models.find(
      (m) => m.isSelectable !== false && (m.id.trim() === preferred || formatProviderModelSelection(provider, m.id) === preferred),
    );
    if (exact?.id?.trim()) {
      return formatProviderModelSelection(provider, exact.id);
    }
  }
  const chosen =
    models.find((m) => m.isDefault && m.isSelectable !== false) ??
    models.find((m) => m.isSelectable !== false);
  const modelId = chosen?.id?.trim();
  if (!modelId) return null;
  const formatted = formatProviderModelSelection(provider, modelId);
  return isValidProviderModelSelection(formatted) ? formatted : null;
}

/**
 * 推导参考会话中已有的完整 Hermes ACP `"provider/model"`（缺失模型时返回 `null`，绝不返回裸 `"hermes"`）。
 */
export function resolveHermesCreateProviderModel(
  referenceAgent?: Pick<AgentLike, "provider" | "model"> | null,
): string | null {
  const rawProvider = referenceAgent?.provider?.trim() ?? "";
  if (!isHermesAcpProvider(rawProvider)) return null;
  if (rawProvider.includes("/")) {
    return isValidProviderModelSelection(rawProvider) ? rawProvider : null;
  }
  const rawModel = referenceAgent?.model?.trim() ?? "";
  if (!rawModel) return null;
  const formatted = formatProviderModelSelection(rawProvider, rawModel);
  return isValidProviderModelSelection(formatted) ? formatted : null;
}

/**
 * 从宿主 `providers.snapshot()` 条目同步解析完整 Hermes ACP `"provider/model"`：
 * S3：识别禁用态与缺失模型态，绝不返回裸 provider 字符串。
 */
export function resolveHermesProviderFromSnapshot(
  entries: readonly ProviderSnapshotEntryLike[] | null | undefined,
  preferredModelId?: string,
):
  | { readonly ok: true; readonly providerModel: string }
  | { readonly ok: false; readonly reason: "disabled" | "no_model" } {
  if (!entries || entries.length === 0) {
    return { ok: false, reason: "no_model" };
  }
  const hermesEntries = entries.filter((entry) => isHermesAcpProvider(entry.provider));
  if (hermesEntries.length === 0) {
    return { ok: false, reason: "no_model" };
  }
  const enabledEntries = hermesEntries.filter(
    (entry) => entry.enabled !== false && entry.status !== "error" && entry.status !== "unavailable",
  );
  if (enabledEntries.length === 0) {
    const anyDisabled = hermesEntries.some((entry) => entry.enabled === false);
    return { ok: false, reason: anyDisabled ? "disabled" : "no_model" };
  }
  for (const entry of enabledEntries) {
    if (entry.models && entry.models.length > 0) {
      const picked = pickHermesModelFromList(entry.provider, entry.models, preferredModelId);
      if (picked) return { ok: true, providerModel: picked };
      continue;
    }
    const defaultModel = entry.defaultModel?.trim();
    if (defaultModel) {
      const formatted = formatProviderModelSelection(entry.provider, defaultModel);
      if (isValidProviderModelSelection(formatted)) {
        return { ok: true, providerModel: formatted };
      }
    }
  }
  return { ok: false, reason: "no_model" };
}

/**
 * S3：仅向目标 Host 的 Hermes ACP 按需解析完整 `"provider/model"`（对齐 sidebar-model.ts:3681–3718）：
 * 1) 拉取目标 Host `providers.snapshot`（并核验 Hermes 未被禁用）；
 * 2) 优先使用快照模型 / defaultModel / 同 Provider 历史偏好 / daemon Profile 偏好；
 * 3) 快照为 loading 或空模型时，仅对目标 Host 的 Hermes Provider 调用 `providers.listModels(provider, { cwd })` 按需取模型；
 * 4) 仍缺模型且快照含 loading Hermes 时限时 `waitForReady` 再取一次；
 * 5) 最终严格校验 `isValidProviderModelSelection`，缺失时明确返回 `{ ok: false, reason: "no_model" }`，绝不把裸 `"hermes"` 传给 SDK。
 */
export async function resolveHermesCreateProviderModelAsync(
  client: ProviderResolveClient,
  cwd: string,
  referenceAgent?: Pick<AgentLike, "provider" | "model"> | null,
): Promise<
  | { readonly ok: true; readonly providerModel: string }
  | { readonly ok: false; readonly reason: "disabled" | "no_model"; readonly message: string }
> {
  const refProviderRaw = referenceAgent?.provider?.trim() ?? "";
  let refProvider: string | null = null;
  let refModel: string | undefined;
  if (isHermesAcpProvider(refProviderRaw)) {
    const sep = refProviderRaw.indexOf("/");
    if (sep > 0 && sep < refProviderRaw.length - 1) {
      refProvider = refProviderRaw.slice(0, sep).trim();
      refModel = refProviderRaw.slice(sep + 1).trim();
    } else {
      refProvider = refProviderRaw;
      const m = referenceAgent?.model?.trim();
      if (m) refModel = m;
    }
  }

  // 冷启动仍并发取三路数据，立即接住迟到的拒绝。快照读取失败不能当成空目录复用历史模型。
  const snapshotRequest = client.providers.snapshot({ cwd }).then(value => ({ value }), () => null);
  const availabilityRequest = client.providers.listAvailable?.().catch(() => null);
  const configRequest = client.config?.get?.().catch(() => null);
  const snapshot = await snapshotRequest;
  const entries = snapshot?.value?.entries;
  const validSnapshot = Array.isArray(entries) && entries.every(e => typeof e?.provider === "string" && e.provider.trim());
  const snapshotHermes: readonly ProviderSnapshotEntryLike[] = validSnapshot
    ? entries.filter(e => isHermesAcpProvider(e.provider)) : [];
  // 仅校验 Hermes 目录，不遍历其他服务的大模型列表。兼容省略模型归属的旧宿主。
  const validModels = snapshotHermes.every(e => e.models === undefined || (Array.isArray(e.models) &&
    e.models.every((m: ProviderModelLike & { provider?: string }) =>
      typeof m?.id === "string" && m.id.trim() && (m.provider === undefined || m.provider === e.provider) &&
      (m.isSelectable === undefined || typeof m.isSelectable === "boolean"))));

  // 与下方排序一致，只验证首个可用的同名变体。该变体优先用原模型，配置不会改变选择。
  if (validModels && refProvider && refModel) {
    const first = snapshotHermes.find((entry) =>
      entry.provider.toLowerCase() === refProvider.toLowerCase() &&
      entry.enabled !== false && entry.status !== "error" && entry.status !== "unavailable",
    );
    if (first?.enabled === true && first.status === "ready" && first.models?.length) {
      const selected = resolveHermesProviderFromSnapshot([first], refModel);
      if (selected.ok && selected.providerModel === resolveHermesCreateProviderModel(referenceAgent)) {
        return selected;
      }
    }
  }

  // 除明确沿用原模型外，保持原三路并发的完成边界，避免过早读取尚未就绪的目录。
  const [availability, daemonConfig] = await Promise.all([availabilityRequest, configRequest]);
  const retry = { ok: false, reason: "no_model", message: "无法核验 Hermes 模型状态，请稍后重试" } as const;
  if (snapshot && (!validSnapshot || !validModels)) return retry;
  if (snapshotHermes.length > 0 && snapshotHermes.every((e) => e.enabled === false)) {
    return {
      ok: false,
      reason: "disabled",
      message: "Hermes ACP Provider 当前已禁用，请先在 Paseo 启用 Hermes",
    };
  }

  const profileModelByProvider = new Map<string, string>();
  const profiles = daemonConfig?.config?.agentProfiles ?? [];
  if (!Array.isArray(profiles)) return retry;
  for (const profile of profiles) {
    if (typeof profile?.provider !== "string" || (profile.model != null && typeof profile.model !== "string")) return retry;
    const p = profile.provider?.trim();
    const m = profile.model?.trim();
    if (p && m && isHermesAcpProvider(p) && !profileModelByProvider.has(p)) {
      profileModelByProvider.set(p, m);
    }
  }

  // 仅快照请求拒绝且无参考时允许独立核验。偏好只参与目录内选择，不能代替可选模型。
  if (!snapshot) {
    type Config = Awaited<ReturnType<PaseoApi["config"]["get"]>>["config"];
    const config = daemonConfig?.config as Partial<Config> | undefined;
    const services = availability as PaseoProviderAvailabilityResult | null | undefined;
    if (referenceAgent || !config?.providers || !Array.isArray(services?.providers) || services.error) return retry;
    for (const service of services.providers) {
      const provider = service?.provider;
      if (typeof provider !== "string" || !HERMES_ACP_PROVIDER_BASES.has(provider.toLowerCase()) ||
          service.available !== true || service.error || config.providers[provider]?.enabled !== true) continue;
      const listed = await client.providers.listModels?.(provider, { cwd }).catch(() => null) as
        PaseoProviderModelsResult | null | undefined;
      if (listed?.provider !== provider || listed.error || !Array.isArray(listed.models) ||
          !listed.models.every(m => m?.provider === provider && typeof m.id === "string" && m.id.trim() &&
            typeof m.label === "string" && (m.isSelectable === undefined || typeof m.isSelectable === "boolean"))) continue;
      const picked = pickHermesModelFromList(provider, listed.models, profileModelByProvider.get(provider));
      if (picked && isValidProviderModelSelection(picked)) return { ok: true, providerModel: picked };
    }
    return retry;
  }

  const getPreferredModelForProvider = (provider: string): string | undefined => {
    if (refModel && (!refProvider || refProvider.toLowerCase() === provider.toLowerCase())) {
      return refModel;
    }
    return profileModelByProvider.get(provider);
  };

  const resolveFromEntries = async (
    entries: readonly ProviderSnapshotEntryLike[],
  ): Promise<string | null> => {
    const activeEntries = entries.filter(
      (e) =>
        isHermesAcpProvider(e.provider) &&
        e.enabled !== false &&
        e.status !== "error" &&
        e.status !== "unavailable",
    );
    // 优先匹配参考会话所用的具体 Hermes Provider ID（如 hermes vs hermes-acp）
    const ordered = [...activeEntries].sort((a, b) => {
      const aMatch = refProvider && a.provider.toLowerCase() === refProvider.toLowerCase() ? 0 : 1;
      const bMatch = refProvider && b.provider.toLowerCase() === refProvider.toLowerCase() ? 0 : 1;
      return aMatch - bMatch;
    });

    for (const entry of ordered) {
      const preferred = getPreferredModelForProvider(entry.provider);
      if (entry.models && entry.models.length > 0) {
        const picked = pickHermesModelFromList(entry.provider, entry.models, preferred);
        if (picked) return picked;
        continue; // 显式不可选的分组不能被历史偏好重新选中
      }
      const entryDefault = entry.defaultModel?.trim();
      if (entryDefault) {
        const formatted = formatProviderModelSelection(entry.provider, entryDefault);
        if (isValidProviderModelSelection(formatted)) return formatted;
      }
      if (preferred) {
        const formatted = formatProviderModelSelection(entry.provider, preferred);
        if (isValidProviderModelSelection(formatted)) return formatted;
      }
      // 快照未携带模型（如冷启动 status=loading 空模型）：仅向目标 Host 的该 Hermes Provider 按需拉取模型列表
      if (typeof client.providers.listModels === "function") {
        try {
          const listed = await client.providers.listModels(entry.provider, { cwd });
          if (listed && !listed.error && listed.models && listed.models.length > 0) {
            const picked = pickHermesModelFromList(entry.provider, listed.models, preferred);
            if (picked) return picked;
          }
        } catch {
          // 单个 Hermes 变体拉取失败时继续尝试下一候选
        }
      }
    }
    return null;
  };

  const seedEntries: readonly ProviderSnapshotEntryLike[] =
    snapshotHermes.length > 0
      ? snapshotHermes
      : (availability?.providers ?? [])
          .filter((item) => item.available && isHermesAcpProvider(item.provider))
          .map((item) => ({ provider: item.provider, status: "loading", enabled: true }));

  const firstPass = await resolveFromEntries(seedEntries);
  if (firstPass && isValidProviderModelSelection(firstPass)) {
    return { ok: true, providerModel: firstPass };
  }

  // 若快照中 Hermes 仍在 loading，限时等待 waitForReady 后再尝试解析一次
  const hasLoadingHermes = snapshotHermes.some(
    (entry) => entry.enabled !== false && entry.status === "loading",
  );
  if (hasLoadingHermes && typeof client.providers.waitForReady === "function") {
    try {
      const readySnap = await client.providers.waitForReady({ cwd, timeoutMs: 8_000 });
      const readyHermes = (readySnap?.entries ?? []).filter((e) => isHermesAcpProvider(e.provider));
      if (readyHermes.length > 0 && readyHermes.every((e) => e.enabled === false)) {
        return {
          ok: false,
          reason: "disabled",
          message: "Hermes ACP Provider 当前已禁用，请先在 Paseo 启用 Hermes",
        };
      }
      const secondPass = await resolveFromEntries(readyHermes);
      if (secondPass && isValidProviderModelSelection(secondPass)) {
        return { ok: true, providerModel: secondPass };
      }
    } catch {
      // 超时或连接中断时安全回退至明确错误提示
    }
  }

  // 快照和可用性均为空但参考会话自带完整 Hermes provider/model 时（且未被禁用）允许复用
  if (snapshotHermes.length === 0) {
    const directRef = resolveHermesCreateProviderModel(referenceAgent);
    if (directRef && isValidProviderModelSelection(directRef)) {
      return { ok: true, providerModel: directRef };
    }
  }

  const activeSeedProvider = seedEntries.find(
    (entry) => entry.enabled !== false && entry.status !== "error" && entry.status !== "unavailable",
  )?.provider;
  return {
    ok: false,
    reason: "no_model",
    message: activeSeedProvider
      ? `未获取到可用的 Hermes ACP 模型（Provider「${activeSeedProvider}」未声明可用模型），请确认 Hermes 已启用并加载模型后重试`
      : "未获取到可用的 Hermes ACP 模型，请确认 Hermes 已启用并加载模型后重试",
  };
}

// 仅在展示层合并有日常归属信号的根会话，不将手选候选用作自动绑定、统计或新建依据。
export function projectAssistantRows<A extends AgentLike, W extends WorkspaceLike>(
  state: PersonalAssistantResolvedState<A>, workspaces: readonly W[],
) {
  const byKey = new Map(workspaces.map(ws => [toHostScopedKey(ws.hostId, ws.id), ws]));
  const sessions = [...state.allAssistantSessions];
  for (const item of state.manualCandidates) {
    const a = item.agent;
    const ws = byKey.get(toHostScopedKey(a.hostId, a.workspaceId));
    const meta = (ws as WorkspaceWithOptionalMetadata<W> | undefined)?.metadata;
    const track = a.metadata?.["paseo.taskTrack"] ?? meta?.["paseo.taskTrack"];
    if (track === "rd" || hasExcludedIssueMetadata(a.metadata) || hasExcludedIssueMetadata(meta)) continue;
    if (track === "daily" || isChatFolderPath(ws?.projectRootPath) ||
        ["quick_ask", "weekly_report", "writing", "general"].includes(String(a.metadata?.["paseo.dailyCategory"]))) {
      sessions.push(item);
    }
  }
  const assistantAgentKeys = new Set(sessions.map(s => s.key));
  return { sessions, assistantAgentKeys };
}
