import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { z } from "zod";
// 原因：引入前后端共用 RPC 契约（含新增只读 get-steer-request-status 与 Steer 账本 DTO）；业务背景：支撑 HUD/Steer/摘要监控及未知 Steer 权威回查；影响范围：server/rpc.ts。
import {
  type GetHudStateOutputSchema,
  getHudStateRpc,
  getSteerRequestStatusRpc,
  getSubagentUsageRpc,
  refreshSummaryRpc,
  triggerSteerRpc,
  type SteerRequestRecordDto,
  type SubagentSummaryState,
} from "../shared/rpc";
import { resolveParentAgentId } from "../shared/subagents";
import {
  assertEligibleMainAgent,
  assertEligibleSummaryOrManualSteerAgent,
  isAgentSnapshotBaseEligible,
  type AutoSteerAgentSnapshotLike,
  type AutoSteerController,
  type AutoSteerPaseoLike,
} from "./auto-steer";
// 原因：引入状态存储接口类型供只读 RPC 查询持久化 lastUsage 与 Steer 账本；业务背景：遵循最小依赖注入原则；影响范围：SessionDockRpcDeps。
import type { PersistedSessionDockState, SessionDockStateStore } from "./state";
import type { SessionSummarizer } from "./summarizer";

// 原因：为 get-hud-state 提供短 TTL 内存缓存与容量上限；业务背景：消除多端并发与高频轮询导致的 refresh/list/stateWriteQueue 放大慢请求；影响范围：registerSessionDockRpcs。
export const DEFAULT_HUD_STATE_CACHE_TTL_MS = 2_000;
const MAX_HUD_STATE_CACHE_ENTRIES = 128;

type GetHudStateOutput = z.output<typeof GetHudStateOutputSchema>;

export interface SessionDockRpcController {
  invalidateHudStateCache: () => void;
}

export interface SessionDockRpcDeps {
  autoSteer: AutoSteerController;
  summarizer: SessionSummarizer;
  // 原因：注入状态存储只读与账本初始化能力（可选扩展以保持旧测试 Mock 零破坏）；业务背景：复用既有 SessionDockStateStore；影响范围：registerSessionDockRpcs。
  store: Pick<SessionDockStateStore, "getDispatchedChildUsage"> &
    Partial<Pick<SessionDockStateStore, "ensureManualSteerLedger" | "readState">>;
  hostId?: string;
  now?: () => number;
  hudStateCacheTtlMs?: number;
  onPaseoObserved?: (paseo: AutoSteerPaseoLike, agentId?: string) => void;
  // 原因：允许注入服务端已知活跃 agentId 集合；业务背景：在测试或最小 Paseo 桩未提供 agents.list 时仍能聚合子 Agent 摘要；影响范围：getHudStateRpc。
  getTrackedAgentIds?: () => Iterable<string>;
}

// 原因：为主会话采集所有未归档直属合格子 Agent 的摘要与运行态；业务背景：一次 get-hud-state 请求返回完整主+子摘要视图；影响范围：getHudStateRpc。
async function collectSubagentSummaries(
  paseo: AutoSteerPaseoLike,
  mainAgentId: string,
  deps: SessionDockRpcDeps,
): Promise<Record<string, SubagentSummaryState>> {
  const summaries: Record<string, SubagentSummaryState> = {};
  const seenIds = new Set<string>([mainAgentId]);

  if (typeof paseo.agents.list === "function") {
    try {
      const listed = await paseo.agents.list();
      for (const row of listed?.entries ?? []) {
        const snap = "agent" in row && row.agent ? row.agent : (row as AutoSteerAgentSnapshotLike);
        if (!snap?.id || seenIds.has(snap.id)) continue;
        seenIds.add(snap.id);
        if (resolveParentAgentId(snap) !== mainAgentId) continue;
        if (!isAgentSnapshotBaseEligible(snap)) continue;
        summaries[snap.id] = {
          agentId: snap.id,
          summary: deps.summarizer.getSummary(snap.id),
          summaryRunning: deps.summarizer.isRunning(snap.id),
        };
      }
    } catch {
      // 列举失败时回退到服务端已跟踪会话集合
    }
  }

  const fallbackIds = new Set<string>([
    ...(deps.getTrackedAgentIds?.() ?? []),
    ...deps.summarizer.getTrackedAgentIds(),
  ]);
  for (const candId of fallbackIds) {
    if (!candId || seenIds.has(candId)) continue;
    seenIds.add(candId);
    const childEligible = await assertEligibleSummaryOrManualSteerAgent(paseo, candId);
    if (!childEligible.ok) continue;
    if (resolveParentAgentId(childEligible.agent) !== mainAgentId) continue;
    summaries[candId] = {
      agentId: candId,
      summary: deps.summarizer.getSummary(candId),
      summaryRunning: deps.summarizer.isRunning(candId),
    };
  }

  return summaries;
}

// 原因：基于 Paseo Host 权威快照与 state.json dispatchedChildren 交叉验证目标与直属子 Agent 归属；业务背景：严禁轻信客户端自报 parentAgentId；影响范围：get-hud-state 与 get-steer-request-status。
async function verifyAuthoritativeSteerOwnership(params: {
  paseo: AutoSteerPaseoLike;
  state: PersistedSessionDockState;
  agentId: string;
  record: SteerRequestRecordDto;
  inputParentAgentId?: string;
  expectedHostId?: string;
}): Promise<boolean> {
  const { paseo, state, agentId, record, inputParentAgentId, expectedHostId } = params;
  if (record.agentId !== agentId) {
    return false;
  }
  if (expectedHostId && record.hostId !== expectedHostId) {
    return false;
  }

  let snap: AutoSteerAgentSnapshotLike | null = null;
  try {
    const handle = paseo.agents.ref(agentId);
    const refreshed = await handle.refresh().catch(() => null);
    snap = refreshed?.agent ?? handle.current();
  } catch {
    snap = null;
  }

  const hostParentId = snap ? resolveParentAgentId(snap) : null;
  const stateParentId = state.dispatchedChildren[agentId]?.parentAgentId?.trim() || null;
  const recordParentId = record.parentAgentId?.trim() || null;

  const isChildRecord =
    recordParentId !== null ||
    inputParentAgentId !== undefined ||
    hostParentId !== null ||
    stateParentId !== null;

  if (!isChildRecord) {
    const mainEligible = await assertEligibleMainAgent(paseo, agentId);
    return mainEligible.ok;
  }

  if (inputParentAgentId !== undefined && recordParentId !== inputParentAgentId) {
    return false;
  }
  const expectedParentId = recordParentId;
  if (!expectedParentId) {
    return false;
  }

  // 原因：要求 Host 快照或 dispatchedChildren 至少一方证实且不得互相矛盾；业务背景：禁止无权威源时仅凭自报 parentAgentId 放行，同时支持子目标中途失资格但归属可证的场景；影响范围：verifyAuthoritativeSteerOwnership。
  if (snap !== null && hostParentId !== expectedParentId) {
    return false;
  }
  if (stateParentId !== null && stateParentId !== expectedParentId) {
    return false;
  }
  if (hostParentId !== expectedParentId && stateParentId !== expectedParentId) {
    return false;
  }

  const parentEligible = await assertEligibleMainAgent(paseo, expectedParentId);
  return parentEligible.ok;
}

// 原因：为主会话或子会话过滤经权威归属证实的 recentSteerRequests，严禁向他方泄露请求记录；业务背景：CONTRACT-MOB001-session-dock-04；影响范围：getHudStateRpc。
async function collectAuthorizedRecentSteerRequests(params: {
  paseo: AutoSteerPaseoLike;
  state: PersistedSessionDockState;
  callerAgentId: string;
  isMainAgent: boolean;
  expectedHostId?: string;
}): Promise<Record<string, SteerRequestRecordDto>> {
  const result: Record<string, SteerRequestRecordDto> = {};
  const entries = Object.entries(params.state.manualSteerRequests ?? {});
  if (entries.length === 0) {
    return result;
  }

  const verifiedChildren = new Map<string, boolean>();
  for (const [reqId, record] of entries) {
    if (params.expectedHostId && record.hostId !== params.expectedHostId) {
      continue;
    }
    if (record.agentId === params.callerAgentId) {
      if (params.isMainAgent && record.parentAgentId !== null) {
        continue;
      }
      result[reqId] = record;
      continue;
    }
    if (!params.isMainAgent) {
      continue;
    }
    if (record.parentAgentId !== params.callerAgentId) {
      continue;
    }
    let childOk = verifiedChildren.get(record.agentId);
    if (childOk === undefined) {
      childOk = await verifyAuthoritativeSteerOwnership({
        paseo: params.paseo,
        state: params.state,
        agentId: record.agentId,
        record,
        inputParentAgentId: params.callerAgentId,
        expectedHostId: params.expectedHostId,
      });
      verifiedChildren.set(record.agentId, childOk);
    }
    if (childOk) {
      result[reqId] = record;
    }
  }
  return result;
}

// 原因：抽离单次 get-hud-state 权威聚合逻辑供短 TTL 缓存与 single-flight 复用；业务背景：保持原有返回值、字段结构与 INVALID_TARGET 错误语义 100% 不变；影响范围：getHudStateRpc。
async function computeHudState(
  paseo: AutoSteerPaseoLike,
  input: { agentId: string; hostId?: string },
  expectedHostId: string | undefined,
  deps: SessionDockRpcDeps,
): Promise<GetHudStateOutput> {
  const eligible = await assertEligibleSummaryOrManualSteerAgent(paseo, input.agentId);
  if (!eligible.ok) {
    return {
      ok: false as const,
      code: "INVALID_TARGET" as const,
      message: eligible.message,
      state: null,
    };
  }

  deps.onPaseoObserved?.(paseo, input.agentId);
  // 原因：透传目标会话当前活跃 turnId 获取自动 Steer 计数，且仅顶层主会话额外聚合直属子 Agent 摘要；业务背景：隔离旧回合计数并避免子会话查询嵌套展开 subagentSummaries；影响范围：getHudStateRpc 返回载荷。
  const autoSteer = await deps.autoSteer.getAutoSteerInfo(
    input.agentId,
    eligible.agent.activeTurn?.turnId ?? null,
  );

  const isMainAgent = resolveParentAgentId(eligible.agent) === null;
  const subagentSummaries = isMainAgent
    ? await collectSubagentSummaries(paseo, input.agentId, deps)
    : undefined;

  const ledgerSnapshot = deps.store.ensureManualSteerLedger
    ? await deps.store.ensureManualSteerLedger()
    : null;
  const recentSteerRequests = ledgerSnapshot
    ? await collectAuthorizedRecentSteerRequests({
        paseo,
        state: ledgerSnapshot.state,
        callerAgentId: input.agentId,
        isMainAgent,
        expectedHostId,
      })
    : undefined;

  const ledgerMeta = ledgerSnapshot?.metadata;
  return {
    ok: true as const,
    code: "OK" as const,
    message: "ok",
    ...(ledgerMeta
      ? {
          supportsRequestLedger: true,
          ledgerVersion: ledgerMeta.ledgerVersion,
          ledgerEpoch: ledgerMeta.ledgerEpoch,
          ledgerInitializedAtMs: ledgerMeta.ledgerInitializedAtMs,
          oldestRetainedCreatedAtMs: ledgerMeta.oldestRetainedCreatedAtMs,
          lastCorruptPrunedAtMs: ledgerMeta.lastCorruptPrunedAtMs,
        }
      : {}),
    state: {
      agentId: input.agentId,
      summary: deps.summarizer.getSummary(input.agentId),
      summaryRunning: deps.summarizer.isRunning(input.agentId),
      autoSteer,
      ...(subagentSummaries !== undefined ? { subagentSummaries } : {}),
      ...(ledgerMeta
        ? {
            supportsRequestLedger: true,
            ledgerVersion: ledgerMeta.ledgerVersion,
            ledgerEpoch: ledgerMeta.ledgerEpoch,
            ledgerInitializedAtMs: ledgerMeta.ledgerInitializedAtMs,
            oldestRetainedCreatedAtMs: ledgerMeta.oldestRetainedCreatedAtMs,
            lastCorruptPrunedAtMs: ledgerMeta.lastCorruptPrunedAtMs,
            recentSteerRequests: recentSteerRequests ?? {},
          }
        : {}),
    },
  };
}

/**
 * 在 Paseo 服务端插件上下文中注册 `session-dock` 的核心 RPC 处理器，
 * 统一复用 `assertEligibleSummaryOrManualSteerAgent` 与各条契约的 Zod 输出结构，
 * 并为 `get-hud-state` 提供短 TTL 内存缓存与 single-flight 并发合并。
 */
export function registerSessionDockRpcs(
  server: PluginServerContext,
  deps: SessionDockRpcDeps,
): SessionDockRpcController {
  const now = deps.now ?? (() => Date.now());
  const hudStateCacheTtlMs = Math.max(0, deps.hudStateCacheTtlMs ?? DEFAULT_HUD_STATE_CACHE_TTL_MS);
  const hudStateCache = new Map<string, { value: GetHudStateOutput; expiresAt: number }>();
  const hudStateInFlight = new Map<string, Promise<GetHudStateOutput>>();
  // 原因：维护失效代次号，防止写操作/生命周期变更期间在途的旧查询结果回填污染 TTL 缓存；业务背景：消除缓存 stale-write-back 竞态；影响范围：getHudStateRpc。
  let cacheGeneration = 0;

  const invalidateHudStateCache = (): void => {
    cacheGeneration += 1;
    hudStateCache.clear();
    hudStateInFlight.clear();
  };

  // 原因：注册 session-dock.get-hud-state RPC，加入短 TTL 内存缓存与 single-flight 合并以缓解并发慢请求；业务背景：CONTRACT-SD001-02 及阶段 A 子任务监控；影响范围：服务端 RPC。
  server.handle(getHudStateRpc, async (input, context) => {
    const paseo = context.paseo as unknown as AutoSteerPaseoLike;
    deps.onPaseoObserved?.(paseo);

    const expectedHostId = input.hostId?.trim() || deps.hostId || paseo.hostId || paseo.serverId;
    const cacheKey = `${expectedHostId ?? ""}\0${input.agentId}`;
    const currentMs = now();

    if (hudStateCacheTtlMs > 0) {
      const cached = hudStateCache.get(cacheKey);
      if (cached && currentMs < cached.expiresAt) {
        deps.onPaseoObserved?.(paseo, input.agentId);
        return structuredClone(cached.value);
      }
      if (cached) {
        hudStateCache.delete(cacheKey);
      }
    }

    const existingInFlight = hudStateInFlight.get(cacheKey);
    if (existingInFlight) {
      const shared = await existingInFlight;
      if (shared.ok) {
        deps.onPaseoObserved?.(paseo, input.agentId);
      }
      return structuredClone(shared);
    }

    const startedGeneration = cacheGeneration;
    const computePromise = computeHudState(paseo, input, expectedHostId, deps).then((result) => {
      // 原因：仅当返回 ok:true 且在途期间未触发失效时才写入短 TTL 缓存，严禁缓存 INVALID_TARGET 或异常；业务背景：保持错误与恢复语义严格不变；影响范围：getHudStateRpc。
      if (result.ok && hudStateCacheTtlMs > 0 && startedGeneration === cacheGeneration) {
        const writeNow = now();
        if (hudStateCache.size >= MAX_HUD_STATE_CACHE_ENTRIES) {
          for (const [key, entry] of hudStateCache) {
            if (writeNow >= entry.expiresAt) {
              hudStateCache.delete(key);
            }
          }
          if (hudStateCache.size >= MAX_HUD_STATE_CACHE_ENTRIES) {
            const oldestKey = hudStateCache.keys().next().value;
            if (oldestKey !== undefined) {
              hudStateCache.delete(oldestKey);
            }
          }
        }
        hudStateCache.set(cacheKey, {
          value: structuredClone(result),
          expiresAt: writeNow + hudStateCacheTtlMs,
        });
      }
      return result;
    });

    hudStateInFlight.set(cacheKey, computePromise);
    try {
      const result = await computePromise;
      return structuredClone(result);
    } finally {
      if (hudStateInFlight.get(cacheKey) === computePromise) {
        hudStateInFlight.delete(cacheKey);
      }
    }
  });

  // 原因：注册 session-dock.trigger-steer RPC，作为全部手动 Steer（含合格子 Agent）的唯一服务端复核发送通道；业务背景：CONTRACT-SD001-03；影响范围：服务端 RPC。
  server.handle(triggerSteerRpc, async (input, context) => {
    const paseo = context.paseo as unknown as AutoSteerPaseoLike;
    deps.onPaseoObserved?.(paseo);
    try {
      const result = await deps.autoSteer.triggerManualSteer(paseo, input);
      if (result.code !== "INVALID_TARGET") {
        deps.onPaseoObserved?.(paseo, input.agentId);
      }
      return result;
    } finally {
      invalidateHudStateCache();
    }
  });

  // 原因：注册 session-dock.refresh-summary RPC，放行合格主会话与直属子 Agent 并按 5 分支契约节流；业务背景：CONTRACT-SD001-03；影响范围：服务端 RPC。
  server.handle(refreshSummaryRpc, async (input, context) => {
    const paseo = context.paseo as unknown as AutoSteerPaseoLike;
    deps.onPaseoObserved?.(paseo);
    try {
      const result = await deps.summarizer.handleRefreshSummaryRpc(paseo, input.agentId, deps.autoSteer);
      if (result.code !== "INVALID_TARGET") {
        deps.onPaseoObserved?.(paseo, input.agentId);
      }
      return result;
    } finally {
      invalidateHudStateCache();
    }
  });

  // 原因：注册 session-dock.get-subagent-usage 只读 RPC，按 childAgentId 返回 state.json 持久化的最后已知 Token 用量；业务背景：修复顶部派发卡归档/刷新后 Token 空白；影响范围：服务端 RPC。
  server.handle(getSubagentUsageRpc, async (input) => {
    const childAgentId = input.childAgentId.trim();
    if (!childAgentId) {
      return {
        ok: false as const,
        code: "INVALID_TARGET" as const,
        message: "childAgentId 不能为空",
        lastUsage: null,
      };
    }
    const lastUsage = await deps.store.getDispatchedChildUsage(childAgentId);
    return {
      ok: true as const,
      code: "OK" as const,
      childAgentId,
      lastUsage,
    };
  });

  // 原因：注册 session-dock.get-steer-request-status 只读 RPC，经 Host 权威快照与 dispatchedChildren 交叉核验归属，失败一律返回 UNAUTHORIZED_OR_UNKNOWN；业务背景：CONTRACT-MOB001-session-dock-04；影响范围：服务端 RPC。
  server.handle(getSteerRequestStatusRpc, async (input, context) => {
    const paseo = context.paseo as unknown as AutoSteerPaseoLike;
    deps.onPaseoObserved?.(paseo);

    if (!deps.store.ensureManualSteerLedger) {
      return {
        ok: false as const,
        code: "UNAUTHORIZED_OR_UNKNOWN" as const,
        supportsRequestLedger: false,
        ledgerVersion: 1,
        ledgerEpoch: "ep_00000000",
        ledgerInitializedAtMs: 0,
        oldestRetainedCreatedAtMs: null,
        record: null,
      };
    }

    const { state, metadata } = await deps.store.ensureManualSteerLedger();
    const record = state.manualSteerRequests?.[input.requestId];
    if (!record) {
      return {
        ok: false as const,
        code: "UNAUTHORIZED_OR_UNKNOWN" as const,
        supportsRequestLedger: true,
        ledgerVersion: metadata.ledgerVersion,
        ledgerEpoch: metadata.ledgerEpoch,
        ledgerInitializedAtMs: metadata.ledgerInitializedAtMs,
        oldestRetainedCreatedAtMs: metadata.oldestRetainedCreatedAtMs,
        record: null,
      };
    }

    const expectedHostId = input.hostId?.trim() || deps.hostId || paseo.hostId || paseo.serverId;
    const authorized = await verifyAuthoritativeSteerOwnership({
      paseo,
      state,
      agentId: input.agentId,
      record,
      inputParentAgentId: input.parentAgentId,
      expectedHostId,
    });
    if (!authorized) {
      return {
        ok: false as const,
        code: "UNAUTHORIZED_OR_UNKNOWN" as const,
        supportsRequestLedger: true,
        ledgerVersion: metadata.ledgerVersion,
        ledgerEpoch: metadata.ledgerEpoch,
        ledgerInitializedAtMs: metadata.ledgerInitializedAtMs,
        oldestRetainedCreatedAtMs: metadata.oldestRetainedCreatedAtMs,
        record: null,
      };
    }

    return {
      ok: true as const,
      code: "OK" as const,
      supportsRequestLedger: true,
      ledgerVersion: metadata.ledgerVersion,
      ledgerEpoch: metadata.ledgerEpoch,
      ledgerInitializedAtMs: metadata.ledgerInitializedAtMs,
      oldestRetainedCreatedAtMs: metadata.oldestRetainedCreatedAtMs,
      record,
    };
  });

  return {
    invalidateHudStateCache,
  };
}
