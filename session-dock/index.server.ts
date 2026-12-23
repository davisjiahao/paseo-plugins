import type { PluginServerContext } from "@getpaseo/plugin/server";
// 原因：引入基础会话资格校验 helper 以在 15s 巡检阶段提前过滤非活跃与不合格会话；业务背景：闭合 P1-4 巡检风暴；影响范围：index.server.ts。
import {
  SessionDockAlertDispatcher,
  extractIssueIdentifierFromMetadata,
} from "./server/attention-client";
import {
  AutoSteerController,
  isAgentSnapshotBaseEligible,
  type AutoSteerAlertEvent,
  type AutoSteerAgentSnapshotLike,
  type AutoSteerPaseoLike,
  type AutoSteerTimelineEntryLike,
} from "./server/auto-steer";
import {
  handleAgentArchiveAfter,
  handleAgentCreateAfter,
  handleAgentTurnAfter,
  handleAgentTurnBefore,
  isIgnoredHelperAgent,
  type HookAgentLike,
  type PaseoServerLike,
  type ServerAgentSnapshotLike,
} from "./server/hooks";
import { registerSessionDockRpcs } from "./server/rpc";
import { SessionDockStateStore } from "./server/state";
import { SessionSummarizer, type SessionSummarizerOptions } from "./server/summarizer";
import { buildActiveTurnEvaluationEntries, evaluateSessionHud } from "./shared/hud-rules";
import { sessionDockSettings, sessionDockSettingsSchema, type SessionDockSettings } from "./shared/settings";
import { resolveParentAgentId } from "./shared/subagents";

// 原因：定义服务端后台自动 Steer 与周期摘要巡检间隔（15s）；业务背景：按 03 §2.2 保持轻量巡检而不高频刷接口；影响范围：index.server.ts。
export const SERVER_POLL_INTERVAL_MS = 15_000;

export interface SessionDockServerOverrides {
  store?: SessionDockStateStore;
  now?: () => number;
  logger?: Pick<Console, "info" | "warn" | "error">;
  pollIntervalMs?: number;
  hudStateCacheTtlMs?: number;
  summarizerOptions?: Omit<SessionSummarizerOptions, "getSettings" | "now" | "logger">;
  attentionBridgeDir?: string;
  alertCooldownMs?: number;
  maxConsecutiveSteerFailures?: number;
}

// 原因：统一识别顶层主会话（含校验 labels["paseo.parent-agent-id"]）；业务背景：确保自动 Steer 严格仅作用于顶层主会话；影响范围：index.server.ts Hook 路由。
function isTrackableMainHookAgent(agent: HookAgentLike): boolean {
  return !resolveParentAgentId(agent) && !isIgnoredHelperAgent(agent, agent as unknown as ServerAgentSnapshotLike);
}

// 原因：识别可跟踪摘要的会话（非 helper 的主会话与子 Agent，最终父会话与工作区资格由 summarizer 准入校验把关）；业务背景：支持子 Agent Hook 与 15s 巡检摘要；影响范围：index.server.ts。
function isTrackableSummaryHookAgent(agent: HookAgentLike): boolean {
  return !isIgnoredHelperAgent(agent, agent as unknown as ServerAgentSnapshotLike);
}

/**
 * 构建并挂载 Session Dock 服务端完整运行时（Settings、3 条 RPC、生命周期 Hook 与 15s 后台巡检），
 * 支持通过 `overrides` 在单测中注入隔离状态存储与 Mock Runner。
 */
export function createSessionDockServer(
  server: PluginServerContext,
  overrides: SessionDockServerOverrides = {},
): () => void {
  const logger = overrides.logger ?? console;
  const store = overrides.store ?? new SessionDockStateStore();
  const now = overrides.now ?? (() => Date.now());
  const turnStartTimes = new Map<string, number>();
  // 原因：将仅跟踪主会话集合扩展为跟踪合格摘要候选会话（主会话+非 helper 子 Agent）；业务背景：15s 巡检与 RPC 均需覆盖活跃子 Agent；影响范围：index.server.ts。
  const trackedAgentIds = new Set<string>();

  let currentSettings: SessionDockSettings = sessionDockSettingsSchema.parse({});
  let cachedPaseo: AutoSteerPaseoLike | null = null;
  let disposed = false;

  const alertDispatcher = new SessionDockAlertDispatcher({
    server,
    bridgeDir: overrides.attentionBridgeDir,
    cooldownMs: overrides.alertCooldownMs,
    now,
    logger,
  });

  const handleAutoSteerAlert = async (event: AutoSteerAlertEvent): Promise<void> => {
    if (event.type === "healthy") {
      alertDispatcher.clearAgentAlerts(event.agentId);
      return;
    }
    const activeHigh = event.hudEval.activeHighIssues;
    if (activeHigh.length === 0) return;
    const issueIdentifier = extractIssueIdentifierFromMetadata(event.agent.metadata);
    const primaryIssue =
      event.type === "exhausted"
        ? (activeHigh.find((issue) => issue.kind === "looping") ?? activeHigh[0]!)
        : activeHigh[0]!;
    const turnAnchor = event.turnId || primaryIssue.key;

    if (event.type === "exhausted") {
      const alertKind =
        event.exhaustedReason === "max_per_turn"
          ? "auto_steer_exhausted:max_per_turn"
          : "auto_steer_exhausted:consecutive_failures";
      const reasonDesc =
        event.exhaustedReason === "max_per_turn"
          ? "同一回合自动纠偏次数已耗尽仍阻塞"
          : `连续自动纠偏失败达退避上限（${event.consecutiveFailures ?? 0} 次）无法自愈`;
      await alertDispatcher.notifyP0Alert({
        kind: "auto_steer_exhausted",
        agentId: event.agent.id,
        alertKind,
        turnAnchor,
        title: issueIdentifier
          ? `[P0 阻断] Auto-Steer 已耗尽 · ${issueIdentifier}`
          : "[P0 阻断] Auto-Steer 已耗尽",
        summary: `${reasonDesc}：${primaryIssue.text}`,
        workspaceId: event.agent.workspaceId ?? null,
        metadata: event.agent.metadata ?? null,
      });
      return;
    }

    await alertDispatcher.notifyP0Alert({
      kind: "session_dock_alert",
      agentId: event.agent.id,
      alertKind: primaryIssue.kind,
      turnAnchor,
      title: issueIdentifier
        ? `[P0 阻断] Session Dock 告警 · ${issueIdentifier}`
        : "[P0 阻断] Session Dock 告警",
      summary: `检测到高危异常：${primaryIssue.text}`,
      workspaceId: event.agent.workspaceId ?? null,
      metadata: event.agent.metadata ?? null,
    });
  };

  // 原因：当 autoSteer 关闭或目标为合格子 Agent 时，在 15s 巡检中直接复核 severity==="high" 异常并推送 P0 告警（健康/warning/info 零写入）；业务背景：Contract-3 焊点 3；影响范围：15s 后台巡检。
  const inspectHighIssueForAlert = async (
    activePaseo: AutoSteerPaseoLike,
    agentId: string,
    listedSnapshots: ReadonlyMap<string, AutoSteerAgentSnapshotLike>,
    activeSubagents: readonly AutoSteerAgentSnapshotLike[],
  ): Promise<void> => {
    const handle = activePaseo.agents.ref(agentId);
    let snap = listedSnapshots.get(agentId) ?? handle.current();
    if (!snap && typeof handle.refresh === "function") {
      try {
        snap = (await handle.refresh())?.agent ?? null;
      } catch {
        snap = null;
      }
    }
    if (!snap || !isAgentSnapshotBaseEligible(snap, handle.archivedAt) || snap.status !== "running") {
      return;
    }
    if (Array.isArray(snap.pendingPermissions) && snap.pendingPermissions.length > 0) {
      return;
    }
    const turnId = snap.activeTurn?.turnId?.trim() ?? "";
    let entries: readonly AutoSteerTimelineEntryLike[] = [];
    try {
      const page = await handle.timeline.refetch({
        direction: "tail",
        limit: 120,
        wholeTurns: true,
      });
      entries = page.entries;
    } catch (error) {
      logger.warn("[session-dock] 15s 高危告警巡检读取时间线失败:", error);
      return;
    }
    const turnEntries = buildActiveTurnEvaluationEntries(entries, turnId || null);
    const hudEval = evaluateSessionHud({
      items: turnEntries,
      activeSubagents,
      agentStatus: snap.status,
      updatedAt: snap.updatedAt ?? null,
      lastActivityAt: snap.lastActivityAt ?? null,
      activeTurnId: turnId || null,
      nowMs: now(),
    });
    if (hudEval.activeHighIssues.length === 0) {
      alertDispatcher.clearAgentAlerts(agentId);
      return;
    }
    await handleAutoSteerAlert({
      type: "high_issue",
      agent: snap,
      turnId,
      hudEval,
      source: "poll",
      steerReason: "direct_poll_check",
    });
  };

  const autoSteer = new AutoSteerController({
    store,
    getSettings: () => currentSettings,
    now,
    logger,
    maxConsecutiveFailures: overrides.maxConsecutiveSteerFailures,
    onAlert: handleAutoSteerAlert,
  });

  const summarizer = new SessionSummarizer({
    ...overrides.summarizerOptions,
    getSettings: () => currentSettings,
    now,
    logger,
  });

  const observePaseo = (paseo: AutoSteerPaseoLike, observedAgentId?: string) => {
    cachedPaseo = paseo;
    if (observedAgentId) {
      trackedAgentIds.add(observedAgentId);
    }
  };

  // 原因：注册 4 条前后端共用 RPC 契约处理器（含新增只读 get-subagent-usage）并透传已跟踪会话集合与时钟；业务背景：CONTRACT-SD001-02/03、子 Agent 摘要聚合与 get-hud-state 短 TTL 缓存失效联动；影响范围：get-hud-state/trigger-steer/refresh-summary/get-subagent-usage。
  const rpcController = registerSessionDockRpcs(server, {
    autoSteer,
    summarizer,
    store,
    now,
    hudStateCacheTtlMs: overrides.hudStateCacheTtlMs,
    onPaseoObserved: observePaseo,
    getTrackedAgentIds: () => trackedAgentIds,
  });

  // 原因：注册 session-dock 宿主级 Settings 并监听变更以立即取消或重配置后台任务；业务背景：CONTRACT-SD001-01；影响范围：服务端设置同步。
  const settingsHandle = server.registerSettings(sessionDockSettings);
  void settingsHandle
    .read()
    .then((state) => {
      if (!disposed && state.status === "ready") {
        const prev = currentSettings;
        currentSettings = state.values;
        summarizer.handleSettingsChanged(prev, currentSettings);
        if (JSON.stringify(prev) !== JSON.stringify(currentSettings)) {
          rpcController.invalidateHudStateCache();
        }
      }
    })
    .catch((error) => {
      logger.warn("[session-dock] 读取初始 Settings 失败:", error);
    });

  const removeSettingsListener = settingsHandle.subscribe((state) => {
    if (disposed || state.status !== "ready") return;
    const prev = currentSettings;
    currentSettings = state.values;
    summarizer.handleSettingsChanged(prev, currentSettings);
    if (JSON.stringify(prev) !== JSON.stringify(currentSettings)) {
      rpcController.invalidateHudStateCache();
    }
  });

  // 原因：保留既有子 Agent 派发与完成汇报卡逻辑 100% 兼容，同时跟踪顶层主会话与非 helper 子 Agent 以便摘要巡检；业务背景：不破坏已有功能并覆盖子 Agent 摘要；影响范围：agent.create.after。
  const removeCreateHook = server.addHook("agent.create.after", async (payload, { paseo }) => {
    observePaseo(paseo as unknown as AutoSteerPaseoLike);
    rpcController.invalidateHudStateCache();
    if (isTrackableSummaryHookAgent(payload.agent as HookAgentLike)) {
      trackedAgentIds.add(payload.agent.id);
    }
    try {
      await handleAgentCreateAfter(
        { store, turnStartTimes },
        payload,
        paseo as unknown as PaseoServerLike,
      );
    } catch (error) {
      logger.warn("[session-dock] 处理 agent.create.after 失败:", error);
    }
  });

  const removeTurnBeforeHook = server.addHook("agent.turn.before", async (payload, { paseo }) => {
    observePaseo(paseo as unknown as AutoSteerPaseoLike);
    rpcController.invalidateHudStateCache();
    const hookAgent = payload.agent as HookAgentLike;
    // 原因：回合开始时同步记录主会话自动 Steer 回合边界，并为非 helper 主/子 Agent 推进摘要活动水位；业务背景：阶段 A 子 Agent 摘要支持；影响范围：agent.turn.before。
    if (isTrackableSummaryHookAgent(hookAgent)) {
      trackedAgentIds.add(hookAgent.id);
      if (isTrackableMainHookAgent(hookAgent) && payload.turnId) {
        autoSteer.noteTurnStarted(hookAgent.id, payload.turnId);
      }
      summarizer.noteActivity(hookAgent.id);
    }
    try {
      handleAgentTurnBefore({ store, turnStartTimes }, payload);
    } catch (error) {
      logger.warn("[session-dock] 处理 agent.turn.before 失败:", error);
    }
  });

  const removeTurnAfterHook = server.addHook("agent.turn.after", async (payload, { paseo }) => {
    const typedPaseo = paseo as unknown as AutoSteerPaseoLike;
    observePaseo(typedPaseo);
    rpcController.invalidateHudStateCache();
    const hookAgent = payload.agent as HookAgentLike;
    // 原因：回合结束后对非 helper 主/子 Agent 推进摘要活动并注册 10s 防抖摘要（内部准入校验确保仅合格目标真正执行）；业务背景：子 Agent 回合结束实时更新摘要；影响范围：agent.turn.after。
    if (isTrackableSummaryHookAgent(hookAgent)) {
      trackedAgentIds.add(hookAgent.id);
      summarizer.noteActivity(hookAgent.id);
      // 原因：无论是否携带 turnId 均交由 summarizer.handleTurnEnded 统一执行按回合去重或无 turnId 节流防抖；业务背景：闭合 P1-4 同回合重复拉起与无 turnId 场景；影响范围：agent.turn.after。
      summarizer.handleTurnEnded(typedPaseo, hookAgent.id, payload.turnId);
    }
    try {
      await handleAgentTurnAfter(
        { store, turnStartTimes },
        payload,
        paseo as unknown as PaseoServerLike,
      );
    } catch (error) {
      logger.warn("[session-dock] 处理 agent.turn.after 失败:", error);
    }
  });

  // 原因：监听权限审批前后事件，主/子 Agent 跟踪并仅对主会话在审批解除后触发自动 Steer 复核；业务背景：确保子 Agent 不触发自动 Steer 且主/子摘要水位及时推进；影响范围：agent.permission.*。
  const removePermBeforeHook = server.addHook("agent.permission.before", async (payload, { paseo }) => {
    observePaseo(paseo as unknown as AutoSteerPaseoLike);
    const hookAgent = payload.agent as HookAgentLike;
    if (isTrackableSummaryHookAgent(hookAgent)) {
      trackedAgentIds.add(hookAgent.id);
    }
  });

  const removePermAfterHook = server.addHook("agent.permission.after", async (payload, { paseo }) => {
    const typedPaseo = paseo as unknown as AutoSteerPaseoLike;
    observePaseo(typedPaseo);
    rpcController.invalidateHudStateCache();
    const hookAgent = payload.agent as HookAgentLike;
    if (isTrackableSummaryHookAgent(hookAgent)) {
      trackedAgentIds.add(hookAgent.id);
      summarizer.noteActivity(hookAgent.id);
    }
    if (isTrackableMainHookAgent(hookAgent)) {
      try {
        await autoSteer.evaluateAndMaybeSteer(typedPaseo, hookAgent.id, "hook");
      } catch (error) {
        logger.warn("[session-dock] 权限解除后评估自动 Steer 失败:", error);
      } finally {
        rpcController.invalidateHudStateCache();
      }
    }
  });

  // 原因：会话（主或子）归档或关闭后立即取消在途摘要、清定时器并移除内存跟踪；业务背景：防资源泄漏与归档会话迟到覆写；影响范围：agent.archive/close.after。
  const cleanupAgentLifecycle = (agentId: string) => {
    trackedAgentIds.delete(agentId);
    rpcController.invalidateHudStateCache();
    summarizer.cancelAgentSummary(agentId, { archived: true });
    autoSteer.clearAgent(agentId);
    alertDispatcher.clearAgentAlerts(agentId);
    for (const key of turnStartTimes.keys()) {
      if (key === agentId || key.startsWith(`${agentId}:`)) {
        turnStartTimes.delete(key);
      }
    }
  };

  const removeArchiveHook = server.addHook("agent.archive.after", async (payload, { paseo }) => {
    observePaseo(paseo as unknown as AutoSteerPaseoLike);
    // 原因：归档后清理生命周期前尝试抢救内存残留的最后一次有效 Token 用量落盘；业务背景：兜底覆盖未完成 turn.after 即归档的子 Agent；影响范围：agent.archive.after。
    try {
      await handleAgentArchiveAfter(
        { store, turnStartTimes },
        payload,
        paseo as unknown as PaseoServerLike,
      );
    } catch (error) {
      logger.warn("[session-dock] 处理 agent.archive.after 用量兜底落盘失败:", error);
    }
    cleanupAgentLifecycle(payload.agent.id);
  });

  const removeCloseHook = server.addHook("agent.close.after", async (payload, { paseo }) => {
    observePaseo(paseo as unknown as AutoSteerPaseoLike);
    cleanupAgentLifecycle(payload.agent.id);
  });

  // 原因：使用 Hook/RPC 缓存的 PaseoApi 驱动后台 15s 自动 Steer 巡检与周期摘要调度；业务背景：PluginServerContext 不直挂 paseo 引用；影响范围：后台巡检。
  const pollIntervalMs = overrides.pollIntervalMs ?? SERVER_POLL_INTERVAL_MS;
  let pollRunning = false;
  const pollTimer =
    pollIntervalMs > 0
      ? setInterval(() => {
          if (disposed || pollRunning || !cachedPaseo) return;
          pollRunning = true;
          const activePaseo = cachedPaseo;
          void (async () => {
            try {
              // 原因：15s 巡检先按基础资格与 running 状态筛选候选会话，跳过归档/后台/内部/helper 及 idle 等非活跃会话；业务背景：回合结束摘要由 agent.turn.after 触发，避免巡检反复扫 idle 子 Agent；影响范围：15s 后台巡检。
              const candidateIds = new Set<string>();
              const listedSnapshots = new Map<string, AutoSteerAgentSnapshotLike>();
              let listSucceeded = false;
              if (typeof activePaseo.agents.list === "function") {
                try {
                  const listed = await activePaseo.agents.list();
                  listSucceeded = true;
                  for (const row of listed?.entries ?? []) {
                    const snap = ("agent" in row && row.agent ? row.agent : row) as AutoSteerAgentSnapshotLike | undefined;
                    if (!snap?.id) continue;
                    listedSnapshots.set(snap.id, snap);
                    if (isAgentSnapshotBaseEligible(snap) && snap.status === "running") {
                      candidateIds.add(snap.id);
                    }
                  }
                } catch {
                  // 列举失败时仅依赖内存已观测会话集合
                }
              }
              // 原因：对内存已跟踪会话按最新列表或 current() 快照复核资格与 running 状态，防止已转为 idle/归档的会话绕过列表过滤；业务背景：闭合 P1-4 巡检范围漏洞；影响范围：15s 后台巡检。
              for (const trackedId of trackedAgentIds) {
                if (listedSnapshots.has(trackedId)) {
                  const listedSnap = listedSnapshots.get(trackedId)!;
                  if (listedSnap.archivedAt) {
                    trackedAgentIds.delete(trackedId);
                  }
                  continue;
                }
                let currentSnap: AutoSteerAgentSnapshotLike | null = null;
                try {
                  currentSnap = activePaseo.agents.ref(trackedId).current();
                } catch {
                  currentSnap = null;
                }
                if (currentSnap) {
                  if (currentSnap.archivedAt) {
                    trackedAgentIds.delete(trackedId);
                  } else if (isAgentSnapshotBaseEligible(currentSnap) && currentSnap.status === "running") {
                    candidateIds.add(trackedId);
                  }
                } else if (!listSucceeded) {
                  candidateIds.add(trackedId);
                }
              }
              for (const agentId of candidateIds) {
                if (disposed) break;
                const activeSubagents: AutoSteerAgentSnapshotLike[] = [];
                for (const candidateSnap of listedSnapshots.values()) {
                  if (resolveParentAgentId(candidateSnap) === agentId) {
                    activeSubagents.push(candidateSnap);
                  }
                }
                if (currentSettings.autoSteerEnabled) {
                  const steerResult = await autoSteer.evaluateAndMaybeSteer(activePaseo, agentId, "poll", {
                    activeSubagents,
                  });
                  if (steerResult.steered) {
                    rpcController.invalidateHudStateCache();
                  }
                  if (steerResult.reason === "ineligible" || steerResult.reason === "not_running_or_no_turn") {
                    await inspectHighIssueForAlert(activePaseo, agentId, listedSnapshots, activeSubagents);
                  }
                } else {
                  await inspectHighIssueForAlert(activePaseo, agentId, listedSnapshots, activeSubagents);
                }
                if (currentSettings.summaryEnabled) {
                  // 原因：巡检中采用非阻塞调度摘要，避免单会话外部 CLI 耗时/挂起阻塞后续主会话自动 Steer 巡检；业务背景：保证 Steer 实时性；影响范围：15s 后台巡检循环。
                  void summarizer.maybeRunPeriodic(activePaseo, agentId).catch((error) => {
                    logger.warn("[session-dock] 后台周期摘要调度异常:", error);
                  });
                }
              }
            } catch (error) {
              logger.warn("[session-dock] 后台巡检循环异常:", error);
            } finally {
              pollRunning = false;
            }
          })();
        }, pollIntervalMs)
      : null;

  if (pollTimer && typeof pollTimer.unref === "function") {
    pollTimer.unref();
  }

  return () => {
    disposed = true;
    if (pollTimer) {
      clearInterval(pollTimer);
    }
    removeSettingsListener();
    removeCreateHook();
    removeTurnBeforeHook();
    removeTurnAfterHook();
    removePermBeforeHook();
    removePermAfterHook();
    removeArchiveHook();
    removeCloseHook();
    rpcController.invalidateHudStateCache();
    summarizer.dispose();
    alertDispatcher.clearAll();
    trackedAgentIds.clear();
    turnStartTimes.clear();
    cachedPaseo = null;
  };
}

/**
 * Paseo 服务端插件默认导出入口：
 * 注册 Settings、3 条 HUD/Steer/摘要 RPC、生命周期钩子与 15s 后台巡检，并返回完整资源清理函数。
 */
export default function contribute(server: PluginServerContext) {
  return createSessionDockServer(server);
}
