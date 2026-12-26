import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  askFollowUpRpc,
  assistantLabSettings,
  bindSessionRpc,
  consumeFocusAckRpc,
  executeMatterActionRpc,
  focusMatterAckRpc,
  getLabStateRpc,
  getSidebarSummaryRpc,
  ingestSignalRpc,
  ingestSyntheticEventRpc,
  labStateSubscription,
  runDueChecksRpc,
  setLabEnabledRpc,
  updateMatterActionRpc,
  upsertStandingRuleRpc,
  watchConfigureAuthRpc,
  watchConfirmCoordinationRpc,
  watchConfirmReceiverRpc,
  watchDeliverBriefingCardRpc,
  watchGetStateRpc,
  watchIngestObservationsRpc,
  watchMarkOverlapStoppedRpc,
  watchMarkVerifiedRpc,
  watchMarkViewedRpc,
  watchReconcileCoordinationRpc,
  watchReopenConflictRpc,
  watchRevokeAuthRpc,
  watchSnoozeConflictRpc,
  watchStateSubscription,
  watchSyncHostSnapshotRpc,
} from "./shared/contracts";
import { WATCH_CARD_KIND, WATCH_CARD_VERSION } from "./shared/watch-types";
import {
  AssistantLabEngine,
  type LabPaseoLike,
} from "./server/engine";
import { startLocalSyntheticEventBridge } from "./server/event-bridge";
import {
  AssistantLabStore,
  hasExplicitIsolatedStorage,
} from "./server/store";
import {
  ParallelSessionWatchService,
  type WatchSdkSnapshotAgentInput,
  type WatchSdkSnapshotWorkspaceInput,
} from "./server/watch-service";
import { createDailyRuntime } from "./server/daily-runtime";

export interface AssistantLabServerOverrides {
  readonly store?: AssistantLabStore;
  readonly hostId?: string;
  readonly isolatedDataDir?: string;
  readonly eventBridgePort?: number | null;
  readonly dueCheckIntervalMs?: number | null;
  readonly logger?: Pick<Console, "info" | "warn" | "error">;
}

export function createAssistantLabServer(
  server: PluginServerContext,
  overrides: AssistantLabServerOverrides = {},
): () => Promise<void> {
  const logger = overrides.logger ?? console;
  const store = overrides.store ?? new AssistantLabStore();
  let cachedPaseo: LabPaseoLike | null = null;
  let disposed = false;

  const observePaseo = (paseo: unknown) => {
    if (paseo && typeof paseo === "object") {
      cachedPaseo = paseo as LabPaseoLike;
    }
  };

  const explicitEnvHostId = process.env.PASEO_ASSISTANT_LAB_HOST_ID?.trim();
  const explicitHostId = overrides.hostId?.trim() || explicitEnvHostId || undefined;
  const engine = new AssistantLabEngine({
    store,
    hostId: explicitHostId,
    isolatedDataDir: overrides.isolatedDataDir,
    notifications: server.notifications ?? null,
    getPaseo: () => cachedPaseo,
    logger,
  });

  // YG-WATCH-01 并行会话看护独立服务（默认关闭、独立持久化与独立授权代次，严禁串用旧 V1 动作授权）
  const watchListeners = new Set<() => void>();
  const watchBaseDir =
    overrides.isolatedDataDir?.trim() || path.dirname(store.getFilePath());
  const watchService = new ParallelSessionWatchService({
    stateFilePath: path.join(watchBaseDir, "watch-state.json"),
    isolatedDataDir: watchBaseDir,
    hostId: explicitHostId ?? engine.getPublicState().hostId,
    onStateChange: () => {
      for (const listener of watchListeners) {
        listener();
      }
    },
  });

  // 余光日常模式独立运行时（不依赖实验开关，默认关闭零副作用；既有单测传入隔离 store/目录时自动隔离目录）
  const dailyRuntime = createDailyRuntime({
    dailyDir:
      overrides.store !== undefined || overrides.isolatedDataDir !== undefined
        ? path.join(watchBaseDir, "daily")
        : undefined,
    logger,
  });

  // 同步宿主插件设置（默认停用 enabled=false；若持久化文件已有手动切换则保留显式设置）
  const settingsHandle = server.registerSettings(assistantLabSettings);
  const applySettings = (values: {
    enabled: boolean;
    notificationsEnabled: boolean;
    hostLabel: string;
  }) => {
    if (disposed) return;
    if (!explicitHostId && values.hostLabel) {
      engine.setHostId(values.hostLabel);
    }
    const cur = engine.getPublicState();
    if (
      cur.enabled !== values.enabled ||
      cur.notificationsEnabled !== values.notificationsEnabled
    ) {
      engine.setEnabled(values.enabled, values.notificationsEnabled);
    }
  };

  // 注意：Settings 初始值默认 enabled=false，仅在用户主动变更 settings（subscribe）时覆盖运行时状态，
  // 避免隔离 daemon 重启后用默认 false 覆盖刚刚在隔离实验里开启的持久化状态。
  const settingsReady = settingsHandle
    .read()
    .then((state) => {
      if (disposed || state.status !== "ready") return;
      if (!explicitHostId && state.values.hostLabel) {
        engine.setHostId(state.values.hostLabel);
      }
      if (state.values.enabled) {
        engine.setEnabled(true, state.values.notificationsEnabled);
      }
    })
    .catch((err) => {
      logger.warn("[paseo-assistant-lab] 读取初始 Settings 失败:", err);
    });

  const removeSettingsSub = settingsHandle.subscribe((state) => {
    if (disposed || state.status !== "ready") return;
    applySettings(state.values);
  });

  // 经轻量生命周期 Hook 尽早捕获 PaseoApi 引用与宿主权威 agent 快照，含会话恢复/打开自动就绪（修复 R4 重启自动就绪问题）
  const currentWatchHostId = () =>
    watchService.getPublicState().auth.hostId ?? engine.getPublicState().hostId;

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    observePaseo(paseo);
    if (request?.agentId && request?.provider) {
      engine.observeHostAgent({
        id: request.agentId,
        provider: request.provider,
        workspaceId: request.workspaceId,
        title: request.title,
      });
      watchService.observeSdkHook({
        eventName: "agent.open.before",
        hostId: currentWatchHostId(),
        agentId: request.agentId,
        workspaceId: request.workspaceId,
        provider: request.provider,
        cwd: request.cwd,
        title: request.title,
        metadata: request.metadata,
      });
    }
    // 严格不修改会话打开请求
    return undefined;
  });
  const removeCreateHook = server.addHook("agent.create.after", async (payload, { paseo }) => {
    observePaseo(paseo);
    if (payload?.agent) {
      engine.observeHostAgent(payload.agent);
      watchService.observeSdkHook({
        eventName: "agent.create.after",
        hostId: currentWatchHostId(),
        agentId: payload.agent.id,
        workspaceId: payload.agent.workspaceId,
        parentAgentId: payload.agent.parentAgentId,
        provider: payload.agent.provider,
        cwd: payload.agent.cwd,
        title: payload.agent.title,
        metadata: payload.agent.metadata,
      });
    }
  });
  const removeTurnBeforeHook = server.addHook("agent.turn.before", async (payload, ctx) => {
    const { paseo } = ctx;
    observePaseo(paseo);
    if (payload?.agent) {
      engine.observeHostAgent(payload.agent);
      watchService.observeSdkHook({
        eventName: "agent.turn.before",
        hostId: currentWatchHostId(),
        agentId: payload.agent.id,
        workspaceId: payload.agent.workspaceId,
        parentAgentId: payload.agent.parentAgentId,
        provider: payload.agent.provider,
        cwd: payload.agent.cwd,
        title: payload.agent.title,
        metadata: payload.agent.metadata,
        turnId: payload.turnId,
      });
    }
    dailyRuntime.onTurnBefore(payload, ctx);
  });
  const removeTurnAfterHook = server.addHook("agent.turn.after", async (payload, ctx) => {
    const { paseo } = ctx;
    observePaseo(paseo);
    if (payload?.agent) {
      engine.observeHostAgent(payload.agent);
      watchService.observeSdkHook({
        eventName: "agent.turn.after",
        hostId: currentWatchHostId(),
        agentId: payload.agent.id,
        workspaceId: payload.agent.workspaceId,
        parentAgentId: payload.agent.parentAgentId,
        provider: payload.agent.provider,
        cwd: payload.agent.cwd,
        title: payload.agent.title,
        metadata: payload.agent.metadata,
        turnId: payload.turnId,
        turnOutcome: payload.outcome?.kind,
      });
    }
    await dailyRuntime.onTurnAfter(payload, ctx);
  });
  const removePermissionBeforeHook = server.addHook("agent.permission.before", async (payload, ctx) => {
    const { paseo } = ctx;
    observePaseo(paseo);
    if (payload?.agent) {
      watchService.observeSdkHook({
        eventName: "agent.permission.before",
        hostId: currentWatchHostId(),
        agentId: payload.agent.id,
        workspaceId: payload.agent.workspaceId,
        parentAgentId: payload.agent.parentAgentId,
        provider: payload.agent.provider,
        cwd: payload.agent.cwd,
        title: payload.agent.title,
        metadata: payload.agent.metadata,
      });
    }
    dailyRuntime.onPermissionBefore(payload, ctx);
  });
  const removePermissionAfterHook = server.addHook("agent.permission.after", async (payload, ctx) => {
    const { paseo } = ctx;
    observePaseo(paseo);
    if (payload?.agent) {
      watchService.observeSdkHook({
        eventName: "agent.permission.after",
        hostId: currentWatchHostId(),
        agentId: payload.agent.id,
        workspaceId: payload.agent.workspaceId,
        parentAgentId: payload.agent.parentAgentId,
        provider: payload.agent.provider,
        cwd: payload.agent.cwd,
        title: payload.agent.title,
        metadata: payload.agent.metadata,
      });
    }
    dailyRuntime.onPermissionAfter(payload, ctx);
  });
  const removeArchiveHook = server.addHook("agent.archive.after", async (payload, ctx) => {
    const { paseo } = ctx;
    observePaseo(paseo);
    if (payload?.agent) {
      watchService.observeSdkHook({
        eventName: "agent.archive.after",
        hostId: currentWatchHostId(),
        agentId: payload.agent.id,
        workspaceId: payload.agent.workspaceId,
        parentAgentId: payload.agent.parentAgentId,
        provider: payload.agent.provider,
        cwd: payload.agent.cwd,
        title: payload.agent.title,
        metadata: payload.agent.metadata,
      });
    }
    dailyRuntime.onArchiveAfter(payload, ctx);
  });
  const removeCloseHook = server.addHook("agent.close.after", async (payload, ctx) => {
    const { paseo } = ctx;
    observePaseo(paseo);
    if (payload?.agent) {
      engine.observeHostAgent(payload.agent);
      watchService.observeSdkHook({
        eventName: "agent.close.after",
        hostId: currentWatchHostId(),
        agentId: payload.agent.id,
        workspaceId: payload.agent.workspaceId,
        parentAgentId: payload.agent.parentAgentId,
        provider: payload.agent.provider,
        cwd: payload.agent.cwd,
        title: payload.agent.title,
        metadata: payload.agent.metadata,
      });
    }
    dailyRuntime.onCloseAfter(payload, ctx);
  });

  server.handle(getLabStateRpc, ({ agentId }, { paseo }) => {
    observePaseo(paseo);
    return engine.getPublicState(agentId);
  });

  server.handle(setLabEnabledRpc, ({ enabled, notificationsEnabled }, { paseo }) => {
    observePaseo(paseo);
    return engine.setEnabled(enabled, notificationsEnabled);
  });

  server.handle(bindSessionRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    await settingsReady;
    return engine.bindSessionWithHostVerification(input, paseo as LabPaseoLike);
  });

  server.handle(ingestSyntheticEventRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    await settingsReady;
    return engine.ingestSyntheticEvent(input);
  });

  server.handle(updateMatterActionRpc, (input, { paseo }) => {
    observePaseo(paseo);
    return engine.updateMatterAction(input);
  });

  server.handle(askFollowUpRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    return engine.askFollowUp(input);
  });

  server.handle(focusMatterAckRpc, (input, { paseo }) => {
    observePaseo(paseo);
    const state = engine.recordFocusedTarget(input);
    return { ok: true, state };
  });

  server.handle(consumeFocusAckRpc, (input, { paseo }) => {
    observePaseo(paseo);
    const state = engine.consumeFocusedTarget(input);
    return { ok: true, state };
  });

  server.handle(ingestSignalRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    await settingsReady;
    return engine.ingestNormalizedSignals(input.signals);
  });

  server.handle(executeMatterActionRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    await settingsReady;
    return engine.executeMatterAction(input);
  });

  server.handle(upsertStandingRuleRpc, (input, { paseo }) => {
    observePaseo(paseo);
    return engine.upsertStandingRule(input);
  });

  server.handle(runDueChecksRpc, async (_input, { paseo }) => {
    observePaseo(paseo);
    return engine.runDueChecks();
  });

  server.handle(getSidebarSummaryRpc, (input, { paseo }) => {
    observePaseo(paseo);
    return engine.getSidebarSummary(input);
  });

  // ======================== YG-WATCH-01 并行会话看护 RPC 与订阅 ========================
  server.handle(watchGetStateRpc, (_input, { paseo }) => {
    observePaseo(paseo);
    return watchService.getPublicState();
  });

  server.handle(watchConfigureAuthRpc, (input, { paseo }) => {
    observePaseo(paseo);
    return watchService.configureAuthorization({
      enabled: input.enabled,
      hostId: input.hostId ?? engine.getPublicState().hostId,
      assistantAgentId: input.assistantAgentId,
      assistantWorkspaceId: input.assistantWorkspaceId,
      coordinationChannelMode: input.coordinationChannelMode,
      authorizedSessionIds: input.authorizedSessionIds,
    });
  });

  server.handle(watchRevokeAuthRpc, (_input, { paseo }) => {
    observePaseo(paseo);
    return watchService.revokeAuthorization();
  });

  server.handle(watchIngestObservationsRpc, (input, { paseo }) => {
    observePaseo(paseo);
    return watchService.ingestObservations(input.observations);
  });

  server.handle(watchSyncHostSnapshotRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    const pub = watchService.getPublicState();
    if (!pub.auth.enabled || !pub.auth.hostId) {
      return { ingestedCount: 0, ignoredCount: 0, state: pub };
    }
    const api = paseo as unknown as {
      agents?: { list?: (opts?: unknown) => Promise<{ entries?: Array<{ agent?: WatchSdkSnapshotAgentInput }> }> };
      workspaces?: { list?: (opts?: unknown) => Promise<{ entries?: WatchSdkSnapshotWorkspaceInput[] }> };
    };
    const agentsRes = api?.agents?.list
      ? await api.agents.list({ page: { limit: 100 } })
      : { entries: [] };
    const workspacesRes = api?.workspaces?.list
      ? await api.workspaces.list({ page: { limit: 100 } })
      : { entries: [] };
    const agents = (agentsRes.entries ?? [])
      .map((e) => e.agent)
      .filter((a): a is WatchSdkSnapshotAgentInput => Boolean(a?.id));
    return watchService.ingestSdkSnapshot({
      hostId: pub.auth.hostId,
      agents,
      workspaces: workspacesRes.entries ?? [],
      snapshotId: input.snapshotId ?? `snap-${Date.now()}`,
    });
  });

  server.handle(watchMarkViewedRpc, (_input, { paseo }) => {
    observePaseo(paseo);
    return watchService.markBriefingViewed();
  });

  server.handle(watchSnoozeConflictRpc, (input, { paseo }) => {
    observePaseo(paseo);
    return watchService.snoozeConflict(input.conflictId);
  });

  server.handle(watchReopenConflictRpc, (input, { paseo }) => {
    observePaseo(paseo);
    return watchService.reopenConflict(input.conflictId);
  });

  server.handle(watchConfirmCoordinationRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    return await watchService.confirmCoordination(input);
  });

  server.handle(watchReconcileCoordinationRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    return await watchService.reconcileCoordination(
      input.coordinationKey,
      input.retryFailedSidesOnly,
    );
  });

  server.handle(watchConfirmReceiverRpc, (input, { paseo }) => {
    observePaseo(paseo);
    return watchService.confirmReceiverOnDisk(input.sessionId, input.coordinationKey);
  });

  server.handle(watchMarkOverlapStoppedRpc, (input, { paseo }) => {
    observePaseo(paseo);
    return watchService.recordOverlapStopped(input.coordinationKey);
  });

  server.handle(watchMarkVerifiedRpc, (input, { paseo }) => {
    observePaseo(paseo);
    return watchService.recordCoordinationVerified(input.coordinationKey);
  });

  server.handle(watchDeliverBriefingCardRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    const pub = watchService.getPublicState();
    if (!pub.auth.enabled) {
      return {
        status: "blocked_disabled" as const,
        cardId: null,
        timelineSeq: null,
        message: "并行会话看护默认关闭，开启授权后才可投递原生回顾卡。",
        state: pub,
      };
    }
    const targetAgentId = input.agentId ?? pub.auth.assistantAgentId;
    const targetWorkspaceId = input.workspaceId ?? pub.auth.assistantWorkspaceId ?? "isolated-workspace";
    if (!targetAgentId) {
      return {
        status: "blocked_unbound" as const,
        cardId: null,
        timelineSeq: null,
        message: "尚未绑定隔离助理会话，无法投递回顾卡。",
        state: pub,
      };
    }
    const cardId = `watch-card-${pub.briefing.briefingId}-${Date.now()}`;
    const api = (paseo ?? cachedPaseo) as unknown as {
      agents?: {
        ref?: (id: string) => {
          timeline?: {
            append?: (item: Record<string, unknown>) => Promise<{ seq: number; epoch: string }>;
          };
        };
      };
    };
    const appendFn = api?.agents?.ref?.(targetAgentId)?.timeline?.append;
    if (!appendFn) {
      return {
        status: "append_failed" as const,
        cardId: null,
        timelineSeq: null,
        message: "当前宿主未暴露 timeline.append，无法投递原生卡片。",
        state: pub,
      };
    }
    try {
      const appended = await appendFn({
        type: "plugin",
        id: cardId,
        kind: WATCH_CARD_KIND,
        version: WATCH_CARD_VERSION,
        data: {
          cardId,
          hostId: pub.briefing.hostId,
          agentId: targetAgentId,
          workspaceId: targetWorkspaceId,
          watchGeneration: pub.auth.watchGeneration,
          briefing: pub.briefing,
          createdAt: new Date().toISOString(),
        },
      });
      return {
        status: "delivered" as const,
        cardId,
        timelineSeq: appended.seq,
        message: "已向当前隔离助理会话投递「离开后有什么变化？」原生卡片。",
        state: pub,
      };
    } catch (err) {
      return {
        status: "append_failed" as const,
        cardId: null,
        timelineSeq: null,
        message: err instanceof Error ? err.message : String(err),
        state: pub,
      };
    }
  });

  server.handle(watchStateSubscription, (_input, { paseo, push, signal }) => {
    observePaseo(paseo);
    const sendSnapshot = () => {
      if (signal.aborted || disposed) return;
      void push(watchService.getPublicState()).catch(() => undefined);
    };
    watchListeners.add(sendSnapshot);
    signal.addEventListener(
      "abort",
      () => {
        watchListeners.delete(sendSnapshot);
      },
      { once: true },
    );
    sendSnapshot();
  });

  server.handle(labStateSubscription, ({ agentId }, { paseo, push, signal }) => {
    observePaseo(paseo);
    const sendSnapshot = () => {
      if (signal.aborted || disposed) return;
      void push(engine.getPublicState(agentId)).catch(() => undefined);
    };
    const unsubscribe = engine.subscribe(() => {
      sendSnapshot();
    });
    signal.addEventListener(
      "abort",
      () => {
        unsubscribe();
      },
      { once: true },
    );
    sendSnapshot();
  });

  const envBridgePort = Number(process.env.PASEO_ASSISTANT_LAB_EVENT_PORT ?? "");
  let bridgePort =
    overrides.eventBridgePort !== undefined
      ? overrides.eventBridgePort
      : Number.isInteger(envBridgePort) && envBridgePort > 0 && envBridgePort <= 65535
        ? envBridgePort
        : null;

  // 隔离安全守卫：通过环境变量启动回环事件桥时，必须显式配置非 ~/.paseo 的隔离存储目录
  if (
    bridgePort !== null &&
    overrides.store === undefined &&
    !hasExplicitIsolatedStorage()
  ) {
    logger.warn(
      "[paseo-assistant-lab] 拒绝在未配置独立隔离目录（PASEO_ASSISTANT_LAB_DATA_DIR / 非主目录 PASEO_HOME）时启动回环事件桥，防止触碰主环境 ~/.paseo",
    );
    bridgePort = null;
  }

  const bridge =
    bridgePort !== null
      ? startLocalSyntheticEventBridge({ port: bridgePort, engine, logger })
      : null;

  // 自有到期检查定时器：默认关闭（仅显式传入 dueCheckIntervalMs > 0 时启用），退出时确定清理，绝不残留后台常驻值守
  const dueCheckTimer =
    typeof overrides.dueCheckIntervalMs === "number" &&
    overrides.dueCheckIntervalMs > 0
      ? setInterval(() => {
          if (disposed) return;
          void engine.runDueChecks().catch((err) => {
            logger.warn("[paseo-assistant-lab] 到期跟进检查异常:", err);
          });
        }, overrides.dueCheckIntervalMs)
      : null;
  if (dueCheckTimer && typeof dueCheckTimer.unref === "function") {
    dueCheckTimer.unref();
  }

  return async () => {
    disposed = true;
    if (dueCheckTimer) {
      clearInterval(dueCheckTimer);
    }
    removeSettingsSub();
    removeOpenHook();
    removeCreateHook();
    removeTurnBeforeHook();
    removeTurnAfterHook();
    removePermissionBeforeHook();
    removePermissionAfterHook();
    removeArchiveHook();
    removeCloseHook();
    watchListeners.clear();
    cachedPaseo = null;
    await dailyRuntime.dispose();
    if (bridge) {
      await bridge.close();
    }
  };
}

export default function contribute(server: PluginServerContext) {
  return createAssistantLabServer(server);
}
