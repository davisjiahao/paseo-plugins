import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  AutoSteerController,
  type AutoSteerPaseoLike,
} from "./server/auto-steer";
import {
  handleAgentCreateAfter,
  handleAgentTurnAfter,
  handleAgentTurnBefore,
  isIgnoredHelperAgent,
  type HookAgentLike,
  type PaseoServerLike,
} from "./server/hooks";
import { registerSessionDockRpcs } from "./server/rpc";
import { SessionDockStateStore } from "./server/state";
import { SessionSummarizer, type SessionSummarizerOptions } from "./server/summarizer";
import { sessionDockSettings, sessionDockSettingsSchema, type SessionDockSettings } from "./shared/settings";

// 原因：定义服务端后台自动 Steer 与周期摘要巡检间隔（15s）；业务背景：按 03 §2.2 保持轻量巡检而不高频刷接口；影响范围：index.server.ts。
export const SERVER_POLL_INTERVAL_MS = 15_000;

export interface SessionDockServerOverrides {
  store?: SessionDockStateStore;
  now?: () => number;
  logger?: Pick<Console, "info" | "warn" | "error">;
  pollIntervalMs?: number;
  summarizerOptions?: Omit<SessionSummarizerOptions, "getSettings" | "now" | "logger">;
}

function isTrackableMainHookAgent(agent: HookAgentLike): boolean {
  return !agent.parentAgentId && !isIgnoredHelperAgent(agent);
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
  const trackedMainAgentIds = new Set<string>();

  let currentSettings: SessionDockSettings = sessionDockSettingsSchema.parse({});
  let cachedPaseo: AutoSteerPaseoLike | null = null;
  let disposed = false;

  const autoSteer = new AutoSteerController({
    store,
    getSettings: () => currentSettings,
    now,
    logger,
  });

  const summarizer = new SessionSummarizer({
    ...overrides.summarizerOptions,
    getSettings: () => currentSettings,
    now,
    logger,
  });

  const observePaseo = (paseo: AutoSteerPaseoLike, mainAgentId?: string) => {
    cachedPaseo = paseo;
    if (mainAgentId) {
      trackedMainAgentIds.add(mainAgentId);
    }
  };

  // 原因：注册 session-dock 宿主级 Settings 并监听变更以立即取消或重配置后台任务；业务背景：CONTRACT-SD001-01；影响范围：服务端设置同步。
  const settingsHandle = server.registerSettings(sessionDockSettings);
  void settingsHandle
    .read()
    .then((state) => {
      if (!disposed && state.status === "ready") {
        const prev = currentSettings;
        currentSettings = state.values;
        summarizer.handleSettingsChanged(prev, currentSettings);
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
  });

  // 原因：注册 3 条前后端共用 RPC 契约处理器；业务背景：CONTRACT-SD001-02/03；影响范围：get-hud-state/trigger-steer/refresh-summary。
  registerSessionDockRpcs(server, {
    autoSteer,
    summarizer,
    onPaseoObserved: observePaseo,
  });

  // 原因：保留既有子 Agent 派发与完成汇报卡逻辑 100% 兼容，同时跟踪顶层主会话列表；业务背景：不破坏已有 1621 行功能与单测；影响范围：agent.create.after。
  const removeCreateHook = server.addHook("agent.create.after", async (payload, { paseo }) => {
    observePaseo(paseo as unknown as AutoSteerPaseoLike);
    if (isTrackableMainHookAgent(payload.agent as HookAgentLike)) {
      trackedMainAgentIds.add(payload.agent.id);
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
    const hookAgent = payload.agent as HookAgentLike;
    if (isTrackableMainHookAgent(hookAgent)) {
      trackedMainAgentIds.add(hookAgent.id);
      if (payload.turnId) {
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
    const hookAgent = payload.agent as HookAgentLike;
    if (isTrackableMainHookAgent(hookAgent)) {
      trackedMainAgentIds.add(hookAgent.id);
      summarizer.noteActivity(hookAgent.id);
      if (payload.turnId) {
        summarizer.handleTurnEnded(typedPaseo, hookAgent.id, payload.turnId);
      }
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

  // 原因：监听权限审批前后事件，审批解除后及时触发一次主会话活动与自动 Steer 复核；业务背景：确保等待审批时不误触并在放行后及时响应；影响范围：agent.permission.*。
  const removePermBeforeHook = server.addHook("agent.permission.before", async (payload, { paseo }) => {
    observePaseo(paseo as unknown as AutoSteerPaseoLike);
    const hookAgent = payload.agent as HookAgentLike;
    if (isTrackableMainHookAgent(hookAgent)) {
      trackedMainAgentIds.add(hookAgent.id);
    }
  });

  const removePermAfterHook = server.addHook("agent.permission.after", async (payload, { paseo }) => {
    const typedPaseo = paseo as unknown as AutoSteerPaseoLike;
    observePaseo(typedPaseo);
    const hookAgent = payload.agent as HookAgentLike;
    if (isTrackableMainHookAgent(hookAgent)) {
      trackedMainAgentIds.add(hookAgent.id);
      summarizer.noteActivity(hookAgent.id);
      try {
        await autoSteer.evaluateAndMaybeSteer(typedPaseo, hookAgent.id, "hook");
      } catch (error) {
        logger.warn("[session-dock] 权限解除后评估自动 Steer 失败:", error);
      }
    }
  });

  // 原因：主会话归档或关闭后立即取消在途摘要、清定时器并移除内存跟踪；业务背景：防资源泄漏与归档会话迟到覆写；影响范围：agent.archive/close.after。
  const cleanupAgentLifecycle = (agentId: string) => {
    trackedMainAgentIds.delete(agentId);
    summarizer.cancelAgentSummary(agentId, { archived: true });
    for (const key of turnStartTimes.keys()) {
      if (key === agentId || key.startsWith(`${agentId}:`)) {
        turnStartTimes.delete(key);
      }
    }
  };

  const removeArchiveHook = server.addHook("agent.archive.after", async (payload, { paseo }) => {
    observePaseo(paseo as unknown as AutoSteerPaseoLike);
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
              const candidateIds = new Set<string>(trackedMainAgentIds);
              if (typeof activePaseo.agents.list === "function") {
                try {
                  const listed = await activePaseo.agents.list();
                  for (const row of listed?.entries ?? []) {
                    const snap = "agent" in row && row.agent ? row.agent : (row as { id?: string });
                    if (snap?.id) {
                      candidateIds.add(snap.id);
                    }
                  }
                } catch {
                  // 列举失败时仅依赖内存已观测主会话集合
                }
              }
              for (const agentId of candidateIds) {
                if (disposed) break;
                if (currentSettings.autoSteerEnabled) {
                  await autoSteer.evaluateAndMaybeSteer(activePaseo, agentId, "poll");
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
    summarizer.dispose();
    trackedMainAgentIds.clear();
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
