import { AsyncLocalStorage } from "node:async_hooks";
import {
  buildScopeKey,
  sanitizePublicText,
  type HostAgentSummary,
  type HostWorkspaceSummary,
} from "../shared/identity.ts";
import {
  resolveHandoffFromSessionId,
  resolveParentAgentId,
} from "../shared/resolve-parent-agent-id.ts";
import {
  SOURCE_CONTRACT_VERSION,
  type SourceAdapter,
  type SourceMatterObservation,
  type SourceReadContext,
  type SourceReadResult,
} from "../shared/source-contract.ts";

export interface PaseoHookObservationEvent {
  readonly eventName:
    | "agent.open.before"
    | "agent.create.after"
    | "agent.turn.before"
    | "agent.turn.after"
    | "agent.permission.before"
    | "agent.permission.after"
    | "agent.close.after"
    | "agent.archive.after";
  readonly hostId: string;
  readonly agentId: string;
  readonly workspaceId?: string | null;
  readonly parentAgentId?: string | null;
  readonly handoffFromSessionId?: string | null;
  readonly provider?: string;
  readonly title?: string | null;
  readonly turnId?: string | null;
  readonly turnOutcome?: "completed" | "failed" | "canceled";
  readonly permissionRequestId?: string | null;
  readonly permissionTitle?: string | null;
  /** R07 (S09): 保留锁定 SDK 审批类型与工具/操作名，用于构造稳定独立的动作身份。 */
  readonly permissionKind?: string | null;
  readonly permissionName?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly observedAt: string;
}

export interface PaseoHostReader {
  resolveTrustedHostId?(): Promise<string>;
  listAgents(): Promise<readonly HostAgentSummary[]>;
  listWorkspaces(): Promise<readonly HostWorkspaceSummary[]>;
}

export interface HostDirectorySnapshot {
  readonly agents: readonly HostAgentSummary[];
  readonly workspaces: readonly HostWorkspaceSummary[];
  /** R01 (S03): 宿主快照发起时分配的单调请求序号，防止同代慢快照迟到后覆盖较新提交。 */
  readonly requestSeq?: number;
}

interface PendingPermissionEntry {
  readonly id: string;
  readonly title: string | null;
  readonly kind: string | null;
  readonly name: string | null;
  readonly seq: number;
  readonly observedAt: string;
}

interface ResolvedPermissionEntry {
  readonly id: string;
  readonly kind: string | null;
  readonly name: string | null;
  /** 区分真实待决后完成 vs 未知/迟到 permission.after（后者不得伪造已办计数）。 */
  readonly wasPending: boolean;
  readonly seq: number;
  readonly observedAt: string;
}

interface HookTrackedAgentState {
  readonly agentId: string;
  readonly hostId: string;
  parentAgentId: string | null;
  handoffFromSessionId: string | null;
  title: string;
  seq: number;
  lastObservedAt: string;
  /** S09/QA-12: 按 requestId 独立追踪并发待决审批，绝不互相覆盖或误清。 */
  readonly pendingPermissions: Map<string, PendingPermissionEntry>;
  readonly resolvedPermissions: Map<string, ResolvedPermissionEntry>;
  turnErrorActive: boolean;
  turnErrorRoundKey: string | null;
  turnErrorSeq: number;
  turnErrorResolvedSeq: number;
  turnErrorResolvedAt: string | null;
  snapshotWasErrorBeforeResolve: boolean;
  snapshotErrorUpdatedAtAtResolve: string | null;
  sawNonErrorSnapshotAfterResolve: boolean;
  closed: boolean;
}

interface ActivePermTrackEntry {
  readonly actionKey: string;
  readonly seq: number;
  readonly observedAt: string;
}

interface ResolvedPermTrackEntry {
  readonly roundKey: string;
  readonly seq: number;
  readonly observedAt: string;
}

interface SnapshotActionTracking {
  /** R08 (S10): 仅在真实状态跃迁时递增的会话级单调序号，保证同快照重复读取 sourceSeq 与 roundKey 严格幂等。 */
  seq: number;
  activePermEntries: Map<string, ActivePermTrackEntry>;
  resolvedPermByActionKey: Map<string, ResolvedPermTrackEntry>;
  handledHookResolvedPermIds: Set<string>;
  hostErrorEpisodeCounter: number;
  activeHostErrorRoundKey: string | null;
  activeHostErrorSeq: number;
  activeHostErrorObservedAt: string | null;
  resolvedHostErrorRoundKey: string | null;
  resolvedHostErrorSeq: number;
  resolvedHostErrorObservedAt: string | null;
  lastHookErrorRoundKey: string | null;
  lastHookErrorState: "active" | "done" | null;
  lastHookErrorSeq: number;
}

function normalizeActionToken(raw: string | null | undefined, maxLen: number): string {
  if (!raw) return "";
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned.slice(0, maxLen);
}

/**
 * R07 (S09): 基于锁定 SDK 提供的 kind 与 name 生成规范动作身份（<=80 字符）。
 * 不同审批类型（如 tool/bash 与 mode/switch_mode）或同类型不同操作名独立建轨，互不共用空闲 "permission" 键。
 */
function buildPermissionActionKey(
  kind?: string | null,
  name?: string | null,
): string {
  const normKind = normalizeActionToken(kind, 20);
  const normName = normalizeActionToken(name, 45);
  if (normKind && normName) {
    return `permission:${normKind}:${normName}`;
  }
  if (normKind) {
    return `permission:${normKind}`;
  }
  if (normName) {
    return `permission:unknown:${normName}`;
  }
  return "permission";
}

/** 并发同类型同操作审批按 requestId 分配确定性唯一键（严格限制 <=80 字符），且已活跃请求在续读时保持原键不漂移。 */
function allocatePermissionActionKey(
  baseKey: string,
  permId: string,
  usedKeys: ReadonlySet<string>,
): string {
  if (!usedKeys.has(baseKey)) {
    return baseKey;
  }
  const idToken = normalizeActionToken(permId, 30) || "req";
  const prefix = baseKey.slice(0, 48);
  let candidate = `${prefix}#${idToken}`;
  let suffix = 2;
  while (usedKeys.has(candidate)) {
    const tag = `_${suffix}`;
    candidate = `${prefix.slice(0, 48 - tag.length)}#${idToken}${tag}`;
    suffix += 1;
  }
  return candidate.slice(0, 80);
}

function resolveHandoffParentId(agent: HostAgentSummary): string | null {
  return resolveHandoffFromSessionId(agent);
}

function resolveAnyParentId(
  agent: HostAgentSummary,
  hookState?: HookTrackedAgentState,
): string | null {
  const fromAgent = resolveParentAgentId(agent, { includeHandoff: true });
  if (fromAgent) return fromAgent;
  // QA-06: 锁定 SDK 0.19.1 FetchAgentsEntry.agent 不含 parentAgentId 时，合入 Hook 记录的父链
  if (hookState?.parentAgentId?.trim()) return hookState.parentAgentId.trim();
  if (hookState?.handoffFromSessionId?.trim()) return hookState.handoffFromSessionId.trim();
  return null;
}

/**
 * 收集归属当前个人助理根会话的全部同宿主派生子会话与只读接力会话。
 */
function collectOwnedChildSessions(
  rootAgentId: string,
  sameHostAgents: readonly HostAgentSummary[],
  hookMap?: ReadonlyMap<string, HookTrackedAgentState>,
): readonly HostAgentSummary[] {
  const byParent = new Map<string, HostAgentSummary[]>();
  for (const agent of sameHostAgents) {
    if (agent.background === true) continue;
    const parentId = resolveAnyParentId(agent, hookMap?.get(agent.id));
    if (!parentId) continue;
    const list = byParent.get(parentId);
    if (list) list.push(agent);
    else byParent.set(parentId, [agent]);
  }

  const visited = new Set<string>([rootAgentId]);
  const owned: HostAgentSummary[] = [];
  const queue: string[] = [rootAgentId];

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const children = byParent.get(currentId) ?? [];
    for (const child of children) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      owned.push(child);
      queue.push(child.id);
    }
  }
  return owned;
}

/**
 * 内置真实只读宿主来源（`paseo-session-watch` v1）。
 * - 只读消费 Paseo 宿主 `agents.list` / `workspaces.list` 与生命周期 Hook
 * - 按 requestId 独立管理多笔并发审批，迟到 permission.after 绝不误清其他活跃审批（S09/QA-12）
 * - 跨次读取准确输出已办消解与新轮重开，且旧成功回合不永久屏蔽后续真实宿主异常（S10/QA-25）
 * - 支持复用同次查询已拉取的宿主快照，保证身份资格校验与事项投影使用完全一致的快照（S03）
 */
export class PaseoSessionWatchSource implements SourceAdapter {
  readonly sourceId = "paseo-session-watch";
  readonly displayName = "Paseo 会话只读看护";
  readonly contractVersion = SOURCE_CONTRACT_VERSION;
  readonly kind = "builtin_host" as const;
  readonly required = true;

  private hostReader: PaseoHostReader | null = null;
  private readonly hookStateByScope = new Map<string, Map<string, HookTrackedAgentState>>();
  private readonly snapshotTrackByScope = new Map<string, Map<string, SnapshotActionTracking>>();
  private cachedAgents: readonly HostAgentSummary[] = [];
  private cachedWorkspaces: readonly HostWorkspaceSummary[] = [];
  // R01 (S03): 使用 AsyncLocalStorage 隔离并发查询的预取快照，并按发起时序号守卫提交顺序，禁止按完成顺序递增覆盖
  private readonly prefetchedSnapshotStorage = new AsyncLocalStorage<HostDirectorySnapshot>();
  private directSnapshotSeq = 0;
  private lastCommittedSnapshotSeq = 0;
  private snapshotSeq = 0;

  setHostReader(reader: PaseoHostReader | null): void {
    this.hostReader = reader;
  }

  getCachedAgents(): readonly HostAgentSummary[] {
    return this.cachedAgents;
  }

  getCachedWorkspaces(): readonly HostWorkspaceSummary[] {
    return this.cachedWorkspaces;
  }

  /** 在单次查询周期内注入已拉取的宿主快照，避免重复读并保证身份与投影同源（S03/R01）。 */
  async withPrefetchedSnapshot<T>(
    snapshot: HostDirectorySnapshot,
    fn: () => Promise<T>,
  ): Promise<T> {
    return await this.prefetchedSnapshotStorage.run(snapshot, fn);
  }

  /** 撤权或切换助手时清空指定或全部作用域缓存，避免旧原文/权限/状态残留。 */
  clearScopeCache(scopeKey?: string): void {
    if (scopeKey) {
      this.hookStateByScope.delete(scopeKey);
      this.snapshotTrackByScope.delete(scopeKey);
      return;
    }
    this.hookStateByScope.clear();
    this.snapshotTrackByScope.clear();
    this.cachedAgents = [];
    this.cachedWorkspaces = [];
    this.directSnapshotSeq = 0;
    this.lastCommittedSnapshotSeq = 0;
  }

  /** 只读记录来自锁定 SDK 生命周期 Hook 的实时增量状态（严格绑定当前授权作用域键）。 */
  observeHook(event: PaseoHookObservationEvent, activeScopeKey: string | null): void {
    if (!activeScopeKey) return;
    let perAgent = this.hookStateByScope.get(activeScopeKey);
    if (!perAgent) {
      perAgent = new Map<string, HookTrackedAgentState>();
      this.hookStateByScope.set(activeScopeKey, perAgent);
    }

    let entry = perAgent.get(event.agentId);
    if (!entry) {
      entry = {
        agentId: event.agentId,
        hostId: event.hostId,
        parentAgentId: event.parentAgentId ?? null,
        handoffFromSessionId:
          event.handoffFromSessionId ??
          event.labels?.["paseo.handoff-from-session-id"] ??
          null,
        title: event.title?.trim() || event.agentId,
        seq: 0,
        lastObservedAt: event.observedAt,
        pendingPermissions: new Map(),
        resolvedPermissions: new Map(),
        turnErrorActive: false,
        turnErrorRoundKey: null,
        turnErrorSeq: 0,
        turnErrorResolvedSeq: 0,
        turnErrorResolvedAt: null,
        snapshotWasErrorBeforeResolve: false,
        snapshotErrorUpdatedAtAtResolve: null,
        sawNonErrorSnapshotAfterResolve: false,
        closed: false,
      };
      perAgent.set(event.agentId, entry);
    }

    entry.seq += 1;
    entry.lastObservedAt = event.observedAt;
    if (event.parentAgentId?.trim()) {
      entry.parentAgentId = event.parentAgentId.trim();
    }
    if (event.handoffFromSessionId?.trim()) {
      entry.handoffFromSessionId = event.handoffFromSessionId.trim();
    }
    if (event.title?.trim()) {
      entry.title = event.title.trim();
    }

    switch (event.eventName) {
      case "agent.permission.before": {
        const reqId = event.permissionRequestId?.trim() || `perm-${entry.seq}`;
        entry.resolvedPermissions.delete(reqId);
        entry.pendingPermissions.set(reqId, {
          id: reqId,
          title: event.permissionTitle?.trim() || null,
          kind: event.permissionKind?.trim() || null,
          name: event.permissionName?.trim() || null,
          seq: entry.seq,
          observedAt: event.observedAt,
        });
        break;
      }
      case "agent.permission.after": {
        // S09/QA-12: 仅按 requestId 精确移除对应审批，绝不误清其他活跃待决请求
        const reqId = event.permissionRequestId?.trim();
        if (reqId) {
          const prevPending = entry.pendingPermissions.get(reqId);
          if (prevPending) {
            entry.pendingPermissions.delete(reqId);
            entry.resolvedPermissions.set(reqId, {
              id: reqId,
              kind: prevPending.kind,
              name: prevPending.name,
              wasPending: true,
              seq: entry.seq,
              observedAt: event.observedAt,
            });
          } else {
            // 记录已消解 ID（防快照滞后复活已处理请求），但不触碰其他活跃请求也不伪造已办计数
            entry.resolvedPermissions.set(reqId, {
              id: reqId,
              kind: null,
              name: null,
              wasPending: false,
              seq: entry.seq,
              observedAt: event.observedAt,
            });
          }
        }
        break;
      }
      case "agent.turn.before":
        entry.closed = false;
        break;
      case "agent.turn.after":
        if (event.turnOutcome === "failed") {
          entry.turnErrorActive = true;
          entry.turnErrorRoundKey = event.turnId?.trim() || `turn-${entry.seq}`;
          entry.turnErrorSeq = entry.seq;
          entry.sawNonErrorSnapshotAfterResolve = false;
        } else if (event.turnOutcome === "completed") {
          // 修复旧版 W12-20：后续成功回合必须清除旧失败态，并记录清除时刻宿主快照是否本就处于异常态用于防屏蔽后续新宿主异常（QA-25）
          if (entry.turnErrorActive || entry.turnErrorRoundKey) {
            const cachedSnap = this.cachedAgents.find(
              (a) => a.id === event.agentId && a.hostId === event.hostId,
            );
            const snapWasErr =
              cachedSnap !== undefined &&
              (cachedSnap.status === "error" ||
                (cachedSnap.requiresAttention === true && cachedSnap.attentionReason === "error"));
            entry.turnErrorActive = false;
            entry.turnErrorResolvedSeq = entry.seq;
            entry.turnErrorResolvedAt = event.observedAt;
            entry.snapshotWasErrorBeforeResolve = snapWasErr;
            entry.snapshotErrorUpdatedAtAtResolve = snapWasErr
              ? (cachedSnap.updatedAt ?? cachedSnap.lastActivityAt ?? null)
              : null;
            entry.sawNonErrorSnapshotAfterResolve = false;
          }
        }
        break;
      case "agent.close.after":
      case "agent.archive.after":
        entry.closed = true;
        for (const [reqId, pending] of entry.pendingPermissions) {
          entry.resolvedPermissions.set(reqId, {
            id: reqId,
            kind: pending.kind,
            name: pending.name,
            wasPending: true,
            seq: entry.seq,
            observedAt: event.observedAt,
          });
        }
        entry.pendingPermissions.clear();
        if (entry.turnErrorActive) {
          entry.turnErrorActive = false;
          entry.turnErrorResolvedSeq = entry.seq;
          entry.turnErrorResolvedAt = event.observedAt;
          entry.sawNonErrorSnapshotAfterResolve = false;
        }
        break;
      default:
        break;
    }
  }

  async readSnapshot(context: SourceReadContext): Promise<SourceReadResult> {
    const nowIso = new Date(context.nowMs).toISOString();
    let agents: readonly HostAgentSummary[];
    let workspaces: readonly HostWorkspaceSummary[];
    const prefetched = this.prefetchedSnapshotStorage.getStore();

    if (prefetched) {
      // R01 (S03): 同代迟到快照（发起序号小于已提交序号）直接拦截，严禁覆盖缓存或递增 snapshotSeq
      if (
        prefetched.requestSeq !== undefined &&
        prefetched.requestSeq < this.lastCommittedSnapshotSeq
      ) {
        return {
          sourceId: this.sourceId,
          contractVersion: this.contractVersion,
          status: "stale",
          observedAt: nowIso,
          reason: "迟到的旧宿主快照已被较新请求取代。",
          observations: [],
        };
      }
      agents = prefetched.agents;
      workspaces = prefetched.workspaces;
      if (prefetched.requestSeq !== undefined) {
        this.lastCommittedSnapshotSeq = Math.max(
          this.lastCommittedSnapshotSeq,
          prefetched.requestSeq,
        );
        this.snapshotSeq = Math.max(this.snapshotSeq, prefetched.requestSeq);
      } else {
        this.snapshotSeq += 1;
      }
    } else {
      if (!this.hostReader) {
        return {
          sourceId: this.sourceId,
          contractVersion: this.contractVersion,
          status: "unavailable",
          observedAt: nowIso,
          reason: "尚未连接 Paseo 宿主只读接口（agents.list / workspaces.list）。",
          observations: [],
        };
      }
      // R01 (S03): 直读路径同样在发起异步读取前分配序号，避免慢请求返回后伪造更大 snapshotSeq
      const directSeq = ++this.directSnapshotSeq;
      const fetched = await Promise.all([
        this.hostReader.listAgents(),
        this.hostReader.listWorkspaces(),
      ]);
      if (directSeq < this.lastCommittedSnapshotSeq) {
        return {
          sourceId: this.sourceId,
          contractVersion: this.contractVersion,
          status: "stale",
          observedAt: nowIso,
          reason: "迟到的旧宿主快照已被较新请求取代。",
          observations: [],
        };
      }
      agents = fetched[0];
      workspaces = fetched[1];
      this.lastCommittedSnapshotSeq = directSeq;
      this.snapshotSeq = Math.max(this.snapshotSeq, directSeq);
    }

    this.cachedAgents = agents;
    this.cachedWorkspaces = workspaces;

    const scope = context.scope;
    const scopeKey = buildScopeKey(scope);
    const sameHostAgents = agents.filter(
      (a) => a.hostId === scope.hostId && !a.archivedAt && a.metadata?.archived !== true,
    );
    const rootAgent = sameHostAgents.find((a) => a.id === scope.assistantId) ?? null;
    if (!rootAgent) {
      return {
        sourceId: this.sourceId,
        contractVersion: this.contractVersion,
        status: "unavailable",
        observedAt: nowIso,
        reason: `当前宿主未找到已绑定的个人助理会话（${scope.assistantId}）。`,
        observations: [],
      };
    }

    const hookMap = this.hookStateByScope.get(scopeKey);
    const ownedChildren = collectOwnedChildSessions(scope.assistantId, sameHostAgents, hookMap);
    let snapTrackMap = this.snapshotTrackByScope.get(scopeKey);
    if (!snapTrackMap) {
      snapTrackMap = new Map<string, SnapshotActionTracking>();
      this.snapshotTrackByScope.set(scopeKey, snapTrackMap);
    }

    const observations: SourceMatterObservation[] = [];

    const trackedSessions: Array<{ readonly agent: HostAgentSummary; readonly isRoot: boolean }> = [
      { agent: rootAgent, isRoot: true },
      ...ownedChildren.map((agent) => ({ agent, isRoot: false })),
    ];

    for (const { agent, isRoot } of trackedSessions) {
      const hookState = hookMap?.get(agent.id);
      let snapTrack = snapTrackMap.get(agent.id);
      if (!snapTrack) {
        snapTrack = {
          seq: 0,
          activePermEntries: new Map<string, ActivePermTrackEntry>(),
          resolvedPermByActionKey: new Map<string, ResolvedPermTrackEntry>(),
          handledHookResolvedPermIds: new Set<string>(),
          hostErrorEpisodeCounter: 0,
          activeHostErrorRoundKey: null,
          activeHostErrorSeq: 0,
          activeHostErrorObservedAt: null,
          resolvedHostErrorRoundKey: null,
          resolvedHostErrorSeq: 0,
          resolvedHostErrorObservedAt: null,
          lastHookErrorRoundKey: null,
          lastHookErrorState: null,
          lastHookErrorSeq: 0,
        };
        snapTrackMap.set(agent.id, snapTrack);
      }

      const matterId = `session:${agent.id}`;
      const title = sanitizePublicText(agent.title?.trim() || agent.id, 120);
      const observedAt = agent.updatedAt ?? agent.lastActivityAt ?? hookState?.lastObservedAt ?? nowIso;
      const baseSeq = Math.max(this.snapshotSeq * 100, (hookState?.seq ?? 0) * 10);

      // 1. 显式普通聊天标记：归为 ordinary_chat，绝不计入待办
      if (agent.metadata?.["yuguang.ordinaryChat"] === true) {
        observations.push({
          sourceId: this.sourceId,
          matterId,
          actionKey: "ordinary_chat",
          roundKey: "chat",
          sourceSeq: baseSeq + 1,
          observedAt,
          kind: "ordinary_chat",
          state: "in_progress",
          countsAsTodo: false,
          title,
          summary: "普通闲聊会话",
          statusLabel: "日常对话",
          priority: "low",
          evidenceRefs: [{ refId: agent.id, label: "宿主会话", observedAt }],
          stale: false,
          authDomain: scope,
        });
        continue;
      }

      if (agent.status === "closed" || hookState?.closed) {
        if (hookState?.turnErrorRoundKey && hookState.turnErrorResolvedSeq > 0) {
          if (
            snapTrack.lastHookErrorRoundKey !== hookState.turnErrorRoundKey ||
            snapTrack.lastHookErrorState !== "done"
          ) {
            snapTrack.seq += 1;
            snapTrack.lastHookErrorRoundKey = hookState.turnErrorRoundKey;
            snapTrack.lastHookErrorState = "done";
            snapTrack.lastHookErrorSeq = snapTrack.seq;
          }
          observations.push({
            sourceId: this.sourceId,
            matterId,
            actionKey: "turn_error",
            roundKey: hookState.turnErrorRoundKey,
            sourceSeq: snapTrack.lastHookErrorSeq,
            observedAt: hookState.lastObservedAt,
            kind: "actionable",
            state: "done",
            countsAsTodo: true,
            title,
            summary: "会话已关闭，旧异常自动收敛",
            statusLabel: "已结束",
            priority: "normal",
            evidenceRefs: [{ refId: agent.id, label: "SDK Hook", observedAt: hookState.lastObservedAt }],
            stale: false,
            authDomain: scope,
          });
        }
        continue;
      }

      // 2. S09/R07/R08: 按请求 ID 合并宿主快照 pendingPermissions 与 Hook 待决表（保留 kind/name 且重复读取严格幂等）
      const mergedPending = new Map<
        string,
        {
          id: string;
          title: string | null;
          kind: string | null;
          name: string | null;
          seq: number;
          fromHook: boolean;
          observedAt: string;
        }
      >();

      // 先从 Hook 活跃表加载（已按 requestId 精准移除已消解项）
      if (hookState) {
        for (const [id, entry] of hookState.pendingPermissions.entries()) {
          mergedPending.set(id, {
            id,
            title: entry.title,
            kind: entry.kind,
            name: entry.name,
            seq: entry.seq,
            fromHook: true,
            observedAt: entry.observedAt,
          });
        }
      }

      // 再合并宿主快照中的逐条 pendingPermissions（按 ID 合并；跳过已被 Hook 显式消解的 ID）
      const snapshotPerms = agent.pendingPermissions ?? [];
      for (const sp of snapshotPerms) {
        const reqId = sp.id.trim();
        if (!reqId) continue;
        if (hookState?.resolvedPermissions.has(reqId) && !hookState.pendingPermissions.has(reqId)) {
          continue;
        }
        const existing = mergedPending.get(reqId);
        if (!existing) {
          mergedPending.set(reqId, {
            id: reqId,
            title: sp.title?.trim() || sp.name?.trim() || null,
            kind: sp.kind?.trim() || null,
            name: sp.name?.trim() || null,
            seq: 1,
            fromHook: false,
            observedAt,
          });
        } else {
          if (!existing.title && (sp.title?.trim() || sp.name?.trim())) {
            existing.title = sp.title?.trim() || sp.name?.trim() || null;
          }
          if (!existing.kind && sp.kind?.trim()) {
            existing.kind = sp.kind.trim();
          }
          if (!existing.name && sp.name?.trim()) {
            existing.name = sp.name.trim();
          }
        }
      }

      // 兜底：若宿主仅报 pendingPermissionsCount > 0 或 attentionReason=permission 但未带逐条 ID 且 Hook 无活跃项
      const snapshotHasCountOnly =
        mergedPending.size === 0 &&
        snapshotPerms.length === 0 &&
        ((agent.pendingPermissionsCount ?? 0) > 0 ||
          (agent.requiresAttention === true && agent.attentionReason === "permission"));

      if (snapshotHasCountOnly) {
        const fallbackId = `perm-${agent.id}`;
        mergedPending.set(fallbackId, {
          id: fallbackId,
          title: null,
          kind: null,
          name: null,
          seq: 1,
          fromHook: false,
          observedAt,
        });
      }

      const pendingList = [...mergedPending.values()].sort((a, b) =>
        a.seq !== b.seq ? a.seq - b.seq : a.id.localeCompare(b.id),
      );
      const hasPendingPerm = pendingList.length > 0;
      const nextActivePermEntries = new Map<string, ActivePermTrackEntry>();
      const usedKeys = new Set<string>();

      // S09/R07/R08: 先保留仍活跃权限原本分配的 actionKey 与 sourceSeq（未变化快照续读零漂移、零递增）
      for (const perm of pendingList) {
        const prevEntry = snapTrack.activePermEntries.get(perm.id);
        if (prevEntry) {
          nextActivePermEntries.set(perm.id, prevEntry);
          usedKeys.add(prevEntry.actionKey);
        }
      }
      // R07: 新出现的审批按规范 (kind, name) 建轨，不同审批类型互不共用空闲 "permission" 键；同类型并发按 ID 区分
      for (const perm of pendingList) {
        if (nextActivePermEntries.has(perm.id)) continue;
        const baseKey = buildPermissionActionKey(perm.kind, perm.name);
        const assignedKey = allocatePermissionActionKey(baseKey, perm.id, usedKeys);
        snapTrack.seq += 1;
        snapTrack.resolvedPermByActionKey.delete(assignedKey);
        nextActivePermEntries.set(perm.id, {
          actionKey: assignedKey,
          seq: snapTrack.seq,
          observedAt: perm.observedAt,
        });
        usedKeys.add(assignedKey);
      }

      // R08 (S10): 刚由活跃转为消解的权限写入持久化 resolvedPermByActionKey（不因单次读取被消费清空）
      for (const [prevPermId, prevEntry] of snapTrack.activePermEntries.entries()) {
        if (nextActivePermEntries.has(prevPermId)) continue;
        snapTrack.handledHookResolvedPermIds.add(prevPermId);
        if (!usedKeys.has(prevEntry.actionKey)) {
          snapTrack.seq += 1;
          snapTrack.resolvedPermByActionKey.set(prevEntry.actionKey, {
            roundKey: prevPermId,
            seq: snapTrack.seq,
            observedAt,
          });
        }
      }

      // 若某笔真实待决审批在两次读取之间经 Hook before->after 快速完成，也同步纳入已办记忆（跳过未知/迟到 after）
      if (hookState) {
        for (const resPerm of hookState.resolvedPermissions.values()) {
          if (!resPerm.wasPending) continue;
          if (snapTrack.handledHookResolvedPermIds.has(resPerm.id)) continue;
          if (nextActivePermEntries.has(resPerm.id)) continue;
          snapTrack.handledHookResolvedPermIds.add(resPerm.id);
          const baseKey = buildPermissionActionKey(resPerm.kind, resPerm.name);
          const actionKey = allocatePermissionActionKey(baseKey, resPerm.id, usedKeys);
          if (!usedKeys.has(actionKey)) {
            snapTrack.seq += 1;
            snapTrack.resolvedPermByActionKey.set(actionKey, {
              roundKey: resPerm.id,
              seq: snapTrack.seq,
              observedAt: resPerm.observedAt,
            });
          }
        }
      }

      snapTrack.activePermEntries = nextActivePermEntries;

      // R08: 对所有当前未重新激活的已消解权限轨幂等输出 done 观测，保证连续 query/summary/tool 的 doneCount 严格一致
      for (const [resolvedActionKey, resolvedEntry] of snapTrack.resolvedPermByActionKey.entries()) {
        if (usedKeys.has(resolvedActionKey)) continue;
        observations.push({
          sourceId: this.sourceId,
          matterId,
          actionKey: resolvedActionKey,
          roundKey: resolvedEntry.roundKey,
          sourceSeq: resolvedEntry.seq,
          observedAt: resolvedEntry.observedAt,
          kind: "actionable",
          state: "done",
          countsAsTodo: true,
          title,
          summary: "权限审批已处理完成。",
          statusLabel: "已处理",
          priority: "normal",
          targetRef: agent.id,
          evidenceRefs: [
            {
              refId: `${agent.id}:${resolvedEntry.roundKey}`,
              label: "权限审批已消解",
              observedAt: resolvedEntry.observedAt,
            },
          ],
          stale: false,
          authDomain: scope,
        });
      }

      if (hasPendingPerm) {
        for (const perm of pendingList) {
          const activeEntry = nextActivePermEntries.get(perm.id)!;
          observations.push({
            sourceId: this.sourceId,
            matterId,
            actionKey: activeEntry.actionKey,
            roundKey: perm.id,
            sourceSeq: activeEntry.seq,
            observedAt: activeEntry.observedAt,
            kind: "actionable",
            state: "waiting_decision",
            countsAsTodo: true,
            title,
            summary: perm.title
              ? `等待确认：${sanitizePublicText(perm.title, 120)}`
              : "存在待确认的宿主权限审批请求。",
            statusLabel: "待你确认",
            priority: "high",
            targetRef: agent.id,
            evidenceRefs: [
              {
                refId: `${agent.id}:${perm.id}`,
                label: perm.fromHook ? "SDK 权限 Hook" : "宿主待决权限快照",
                observedAt: activeEntry.observedAt,
              },
            ],
            stale: false,
            authDomain: scope,
          });
        }
      }

      // 3. 回合失败与自愈收敛（修复 W12-20、QA-25，并按 R08 仅在真实状态跃迁时递增异常轮次编号）
      const snapshotShowsError =
        agent.status === "error" ||
        (agent.requiresAttention === true && agent.attentionReason === "error");

      if (
        hookState &&
        !hookState.turnErrorActive &&
        hookState.turnErrorResolvedSeq > hookState.turnErrorSeq &&
        !snapshotShowsError
      ) {
        hookState.sawNonErrorSnapshotAfterResolve = true;
      }

      const snapUpdatedKey = agent.updatedAt ?? agent.lastActivityAt ?? null;
      const isNewHostErrorAfterClear =
        snapshotShowsError &&
        hookState !== undefined &&
        !hookState.turnErrorActive &&
        hookState.turnErrorResolvedSeq > hookState.turnErrorSeq &&
        (!hookState.snapshotWasErrorBeforeResolve ||
          hookState.sawNonErrorSnapshotAfterResolve ||
          (snapUpdatedKey !== null &&
            hookState.snapshotErrorUpdatedAtAtResolve !== null &&
            snapUpdatedKey !== hookState.snapshotErrorUpdatedAtAtResolve) ||
          (Boolean(agent.updatedAt) &&
            Boolean(hookState.turnErrorResolvedAt) &&
            agent.updatedAt! > hookState.turnErrorResolvedAt!));

      const hookClearedError =
        hookState !== undefined &&
        !hookState.turnErrorActive &&
        hookState.turnErrorResolvedSeq > hookState.turnErrorSeq &&
        hookState.turnErrorRoundKey !== null &&
        !isNewHostErrorAfterClear;

      const hasActiveError =
        hookState?.turnErrorActive === true ||
        isNewHostErrorAfterClear ||
        (!hookClearedError && snapshotShowsError);

      if (hookState?.turnErrorActive && hookState.turnErrorRoundKey) {
        // Hook 驱动的活跃异常：同一轮次复用稳定 sourceSeq，绝不随重复读取漂移
        snapTrack.activeHostErrorRoundKey = null;
        snapTrack.activeHostErrorObservedAt = null;
        snapTrack.resolvedHostErrorRoundKey = null;
        if (
          snapTrack.lastHookErrorRoundKey !== hookState.turnErrorRoundKey ||
          snapTrack.lastHookErrorState !== "active"
        ) {
          snapTrack.seq += 1;
          snapTrack.lastHookErrorRoundKey = hookState.turnErrorRoundKey;
          snapTrack.lastHookErrorState = "active";
          snapTrack.lastHookErrorSeq = snapTrack.seq;
        }
        observations.push({
          sourceId: this.sourceId,
          matterId,
          actionKey: "turn_error",
          roundKey: hookState.turnErrorRoundKey,
          sourceSeq: snapTrack.lastHookErrorSeq,
          observedAt,
          kind: "actionable",
          state: "waiting_decision",
          countsAsTodo: true,
          title,
          summary: "会话执行出现异常，需查看并决定下一步。",
          statusLabel: "执行异常",
          priority: "high",
          targetRef: agent.id,
          evidenceRefs: [
            {
              refId: `${agent.id}:${hookState.turnErrorRoundKey}`,
              label: "SDK 回合异常 Hook",
              observedAt,
            },
          ],
          stale: false,
          authDomain: scope,
        });
      } else if (hasActiveError) {
        // R08 (S10): 仅在非异常 -> 异常的真实跃迁时递增 hostErrorEpisodeCounter；同快照重复读取严格复用同一 roundKey 与 sourceSeq
        if (snapTrack.activeHostErrorRoundKey === null) {
          // 若前序 Hook 异常已在两次读取间快速恢复而尚未投影为 done，先补发一次历史 done 以便本次新异常准确计入 reopenCount
          if (
            isNewHostErrorAfterClear &&
            hookState?.turnErrorRoundKey &&
            (snapTrack.lastHookErrorRoundKey !== hookState.turnErrorRoundKey ||
              snapTrack.lastHookErrorState !== "done")
          ) {
            snapTrack.seq += 1;
            snapTrack.lastHookErrorRoundKey = hookState.turnErrorRoundKey;
            snapTrack.lastHookErrorState = "done";
            snapTrack.lastHookErrorSeq = snapTrack.seq;
            const priorResolvedAt = hookState.turnErrorResolvedAt ?? hookState.lastObservedAt;
            observations.push({
              sourceId: this.sourceId,
              matterId,
              actionKey: "turn_error",
              roundKey: hookState.turnErrorRoundKey,
              sourceSeq: snapTrack.lastHookErrorSeq,
              observedAt: priorResolvedAt,
              kind: "actionable",
              state: "done",
              countsAsTodo: true,
              title,
              summary: "后续回合已成功完成，原执行异常已恢复。",
              statusLabel: "已恢复",
              priority: "normal",
              targetRef: agent.id,
              evidenceRefs: [
                {
                  refId: `${agent.id}:${hookState.turnErrorRoundKey}`,
                  label: "SDK 回合恢复 Hook",
                  observedAt: priorResolvedAt,
                },
              ],
              stale: false,
              authDomain: scope,
            });
          }
          snapTrack.hostErrorEpisodeCounter += 1;
          snapTrack.seq += 1;
          snapTrack.activeHostErrorRoundKey =
            isNewHostErrorAfterClear || snapTrack.hostErrorEpisodeCounter > 1
              ? `err-${agent.id}-${snapTrack.hostErrorEpisodeCounter}`
              : `err-${agent.id}`;
          snapTrack.activeHostErrorSeq = snapTrack.seq;
          snapTrack.activeHostErrorObservedAt = observedAt;
          snapTrack.resolvedHostErrorRoundKey = null;
        }
        const errObservedAt = snapTrack.activeHostErrorObservedAt ?? observedAt;
        observations.push({
          sourceId: this.sourceId,
          matterId,
          actionKey: "turn_error",
          roundKey: snapTrack.activeHostErrorRoundKey,
          sourceSeq: snapTrack.activeHostErrorSeq,
          observedAt: errObservedAt,
          kind: "actionable",
          state: "waiting_decision",
          countsAsTodo: true,
          title,
          summary: "会话执行出现异常，需查看并决定下一步。",
          statusLabel: "执行异常",
          priority: "high",
          targetRef: agent.id,
          evidenceRefs: [
            {
              refId: `${agent.id}:${snapTrack.activeHostErrorRoundKey}`,
              label: "宿主异常状态",
              observedAt: errObservedAt,
            },
          ],
          stale: false,
          authDomain: scope,
        });
      } else {
        // 宿主异常状态恢复为正常：将活跃宿主异常迁移至已恢复状态，并在后续重复读取中幂等保持
        if (snapTrack.activeHostErrorRoundKey !== null) {
          snapTrack.seq += 1;
          snapTrack.resolvedHostErrorRoundKey = snapTrack.activeHostErrorRoundKey;
          snapTrack.resolvedHostErrorSeq = snapTrack.seq;
          snapTrack.resolvedHostErrorObservedAt = observedAt;
          snapTrack.activeHostErrorRoundKey = null;
          snapTrack.activeHostErrorObservedAt = null;
        }
        if (snapTrack.resolvedHostErrorRoundKey !== null) {
          const recObservedAt = snapTrack.resolvedHostErrorObservedAt ?? observedAt;
          observations.push({
            sourceId: this.sourceId,
            matterId,
            actionKey: "turn_error",
            roundKey: snapTrack.resolvedHostErrorRoundKey,
            sourceSeq: snapTrack.resolvedHostErrorSeq,
            observedAt: recObservedAt,
            kind: "actionable",
            state: "done",
            countsAsTodo: true,
            title,
            summary: "宿主执行异常已恢复正常。",
            statusLabel: "已恢复",
            priority: "normal",
            targetRef: agent.id,
            evidenceRefs: [
              {
                refId: `${agent.id}:${snapTrack.resolvedHostErrorRoundKey}`,
                label: "宿主异常已恢复",
                observedAt: recObservedAt,
              },
            ],
            stale: false,
            authDomain: scope,
          });
        } else if (hookClearedError && hookState.turnErrorRoundKey) {
          if (
            snapTrack.lastHookErrorRoundKey !== hookState.turnErrorRoundKey ||
            snapTrack.lastHookErrorState !== "done"
          ) {
            snapTrack.seq += 1;
            snapTrack.lastHookErrorRoundKey = hookState.turnErrorRoundKey;
            snapTrack.lastHookErrorState = "done";
            snapTrack.lastHookErrorSeq = snapTrack.seq;
          }
          const recObservedAt = hookState.turnErrorResolvedAt ?? hookState.lastObservedAt;
          observations.push({
            sourceId: this.sourceId,
            matterId,
            actionKey: "turn_error",
            roundKey: hookState.turnErrorRoundKey,
            sourceSeq: snapTrack.lastHookErrorSeq,
            observedAt: recObservedAt,
            kind: "actionable",
            state: "done",
            countsAsTodo: true,
            title,
            summary: "后续回合已成功完成，原执行异常已恢复。",
            statusLabel: "已恢复",
            priority: "normal",
            targetRef: agent.id,
            evidenceRefs: [
              {
                refId: `${agent.id}:${hookState.turnErrorRoundKey}`,
                label: "SDK 回合恢复 Hook",
                observedAt: recObservedAt,
              },
            ],
            stale: false,
            authDomain: scope,
          });
        }
      }

      // 4. 派生子会话或只读接力会话运行中 -> 正在办理（不把根会话普通聊天计入待办）
      if (
        !isRoot &&
        !hasPendingPerm &&
        !hasActiveError &&
        (agent.status === "running" || agent.status === "initializing")
      ) {
        const isHandoff = resolveHandoffParentId(agent) !== null && !agent.parentAgentId;
        observations.push({
          sourceId: this.sourceId,
          matterId,
          actionKey: "delegated_work",
          roundKey: `run-${agent.id}`,
          sourceSeq: baseSeq + 3,
          observedAt,
          kind: "actionable",
          state: "in_progress",
          countsAsTodo: true,
          title,
          summary: isHandoff
            ? "关联接力子任务正在后台执行中。"
            : "个人助理派生的子任务正在执行中。",
          statusLabel: isHandoff ? "接力执行中" : "执行中",
          priority: "normal",
          targetRef: agent.id,
          evidenceRefs: [
            {
              refId: agent.id,
              label: isHandoff ? "宿主接力会话快照" : "宿主子会话快照",
              observedAt,
            },
          ],
          stale: false,
          authDomain: scope,
        });
      }

      // 5. 普通完成未读提示 -> 归入 discovery（不计待办）
      if (
        !hasPendingPerm &&
        !hasActiveError &&
        agent.requiresAttention === true &&
        agent.attentionReason === "finished"
      ) {
        observations.push({
          sourceId: this.sourceId,
          matterId,
          actionKey: "finished_notice",
          roundKey: `fin-${observedAt}`,
          sourceSeq: baseSeq + 4,
          observedAt,
          kind: "discovery",
          state: "waiting_decision",
          countsAsTodo: false,
          title,
          summary: "会话已完成本轮回复，可供查阅（不计入待办）。",
          statusLabel: "有新回复",
          priority: "low",
          targetRef: agent.id,
          evidenceRefs: [{ refId: agent.id, label: "宿主完成提示", observedAt }],
          stale: false,
          authDomain: scope,
        });
      }
    }

    return {
      sourceId: this.sourceId,
      contractVersion: this.contractVersion,
      status: observations.length > 0 ? "ready" : "empty",
      observedAt: nowIso,
      observations,
    };
  }
}
