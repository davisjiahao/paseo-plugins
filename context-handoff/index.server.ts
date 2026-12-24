import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import {
  allowsSilentMainHandoff,
  contextHandoffSettings,
  contextHandoffSettingsSchema,
  DEFAULT_SETTINGS,
  type ContextHandoffSettings,
} from "./shared/settings";
import {
  ArchiveScheduler,
  dismissSilentInPlaceHandoff,
  // 引入热态/并发下的未决重投定时复核补装函数，防止一次性 ensureRestored 缓存跳过复核调度；影响范围：index.server.ts。
  ensurePromptRecoveryScheduled,
  executeSilentInPlaceHandoff,
  getSilentHandoffState,
  handleAgentArchiveAfter,
  // 引入会话打开前置处理器，识别同 agentId 原生切换 provider 并立即清理旧待办；业务背景：修复 Paseo 0.19+ 兼容性隐患；影响范围：index.server.ts。
  handleAgentOpenBefore,
  handleAgentTurnAfter,
  // 引入盘中防穿仓追踪器与实时订阅挂载函数，在获取到 paseo 句柄后立即挂载 subscribe 监听；业务背景：活跃回合防穿仓保护；影响范围：index.server.ts。
  MidTurnHandoffTracker,
  listHandoffSessions,
  restorePendingArchives,
  resumeSilentNewSession,
  searchForkAttachments,
  startMidTurnProtection,
  triggerManualHandoff,
  type AgentOpenBeforeRequest,
  type HandoffEngineDeps,
  type NativeSwitchIntent,
  type PaseoServerLike,
} from "./server/handoff-engine";
import {
  ModelRouter,
  type OpenBeforeRequestWithCapabilities,
  type SwitchClientFactory,
} from "./server/model-router";
import { HandoffStateStore } from "./server/state";
import {
  cleanupConstraintLedger,
  ConstraintLedgerStore,
  getConstraintLedgerSnapshot,
  searchConstraintLedgerAttachments,
  updateConstraintLedgerFromTimeline,
} from "./server/constraint-ledger";
// 引入双向阈值同步 RPC 契约，向客户端设置页暴露快照查询与按组保存接口；业务背景：DEC-01 双向同步通信契约；影响范围：index.server.ts。
import {
  dismissSilentInPlaceHandoffRpc,
  executeSilentInPlaceHandoffRpc,
  getConstraintLedgerRpc,
  getSilentHandoffStateRpc,
  getThresholdSnapshotRpc,
  listHandoffSessionsRpc,
  resumeSilentNewSessionRpc,
  saveThresholdGroupRpc,
  searchConstraintAttachmentsRpc,
  searchForkAttachmentsRpc,
  silentHandoffStateSubscription,
  triggerManualHandoffRpc,
  type SilentHandoffStateSnapshot,
} from "./shared/rpc";
// 引入服务端环境变量阈值解析、快照构建、原子回写与 launchctl 同步工具；业务背景：确保插件重载、RPC 双向保存与 Hook 共用统一阈值源；影响范围：index.server.ts。
import {
  buildThresholdSnapshot,
  formatEnvOverridesSummary,
  formatSafeEnvFileError,
  MAX_THRESHOLD_TOKENS,
  MIN_THRESHOLD_TOKENS,
  resolveEffectiveSettings,
  resolveThresholdEnvFilePath,
  syncLaunchctlKeys,
  writeThresholdEnvFileAtomic,
  type RunSyncCommand,
  type ThresholdEnvVar,
} from "./server/env-thresholds";
import { resolveColdHandoffConfig } from "./server/cold-handoff";

function extractSettings(state: PluginSettingsState<typeof contextHandoffSettingsSchema>): ContextHandoffSettings {
  if (state.status !== "ready") return DEFAULT_SETTINGS;
  const parsed = contextHandoffSettingsSchema.safeParse(state.values);
  return parsed.success ? parsed.data : DEFAULT_SETTINGS;
}

export interface ServerContributionOverrides {
  // 允许测试注入独立存储、调度器、时钟与日志，避免污染真实 $PASEO_HOME；影响范围：插件入口测试覆盖。
  store?: HandoffStateStore;
  ledgerStore?: ConstraintLedgerStore;
  scheduler?: ArchiveScheduler;
  now?: () => Date;
  logger?: Pick<Console, "info" | "warn" | "error"> & Partial<Pick<Console, "debug">>;
  /** 可选注入 activeTurn 单次复检短延迟（ms），供单测确定性验证。 */
  activeTurnRecheckDelayMs?: number;
  // 允许测试注入独立环境变量映射，避免宿主 AGENT_CTX_* 污染入口集成测试；业务背景：服务端入口单测隔离；影响范围：ServerContributionOverrides。
  env?: NodeJS.ProcessEnv;
  // 允许测试注入独立阈值 .env 文件路径（传 null 禁用文件读取）；业务背景：服务端入口单测隔离；影响范围：ServerContributionOverrides。
  thresholdEnvFile?: string | null;
  // 允许测试注入独立同步脚本路径（默认 ~/.agents/scripts/apply-context-thresholds-env.sh）；业务背景：DEC-05 零宿主污染测试接缝；影响范围：ServerContributionOverrides。
  applyScriptPath?: string;
  // 允许测试注入独立同步状态文件路径（透传至子进程 AGENT_CTX_SYNC_STATE_FILE）；业务背景：单测与隔离 E2E 零污染；影响范围：ServerContributionOverrides。
  syncStateFilePath?: string;
  // 允许测试注入独立 mock launchctl 路径（透传至子进程 AGENT_CTX_LAUNCHCTL_BIN）；业务背景：绝不调用真实 /bin/launchctl；影响范围：ServerContributionOverrides。
  launchctlBin?: string;
  // 允许测试注入无副作用同步命令执行器，用于屏障阻塞、超时与失败模拟；业务背景：DEC-05 测试接缝；影响范围：ServerContributionOverrides。
  runSyncCommand?: RunSyncCommand;
  // 允许测试注入控制中心探活替身，避免单测依赖真实本机 3460 端口。
  probeControlCenter?: () => Promise<boolean>;
  // 允许测试隔离自动路由的 Paseo 目录、配置路径、本地切换客户端工厂与排队 TTL，绝不触碰真实宿主会话。
  paseoHome?: string;
  paseoConfigPath?: string;
  createSwitchClient?: SwitchClientFactory;
  pendingSwitchTtlMs?: number;
  inPlaceCompactTimeoutMs?: number;
  inPlaceCompactPollIntervalMs?: number;
}

// Paseo 0.18.1 runtime 暂未向 contribute() 传入 paseo，仅用最小类型扩展兼容支持启动挂载的宿主；影响范围：启动恢复检测。
type StartupCapableServer = PluginServerContext & {
  paseo?: PaseoServerLike;
};

/**
 * Paseo 服务端插件入口：
 * 注册宿主设置、订阅配置更新，并在每次 agent 回合结束后检查上下文 Handoff、延迟归档调度与 /compact 兜底条件。
 */
export default function contribute(
  server: PluginServerContext,
  overrides?: ServerContributionOverrides,
) {
  const settingsHandle = server.registerSettings(contextHandoffSettings);
  // 优先复用测试注入的 store/scheduler/logger，生产环境回退默认实例；影响范围：插件状态与定时器隔离。
  const store = overrides?.store ?? new HandoffStateStore();
  const ledgerStore = overrides?.ledgerStore ?? new ConstraintLedgerStore();
  const logger = overrides?.logger ?? console;
  // 维护当前插件实例的延迟归档与未决重投定时器调度器，透传自定义时钟与日志并在卸载时统一清理；影响范围：定时器生命周期。
  const scheduler =
    overrides?.scheduler ??
    new ArchiveScheduler({
      ...(overrides?.now ? { now: overrides.now } : {}),
      ...(overrides?.logger ? { logger: overrides.logger } : {}),
    });
  // 初始化盘中防穿仓内存追踪器，确保实时 subscribe 预警与 turn.after 承接共享状态；业务背景：盘中上下文保护；影响范围：engineDeps 与 startMidTurnProtection。
  const midTurnTracker = new MidTurnHandoffTracker();
  // 保存盘中订阅清理句柄，确保仅挂载一次并在插件停机时释放；影响范围：ensureRestored 与 contribute 清理函数。
  let midTurnCleanup: (() => void) | null = null;
  let cachedSettings: ContextHandoffSettings = DEFAULT_SETTINGS;
  let restorePromise: Promise<void> | null = null;
  // 仅当 restorePendingArchives 成功完成真实存活与 Provider 漂移核验后，才允许主动按启用态全量补写 silent-hooks marker。
  let restoreCompleted = false;
  // 记录恢复尚未完成期间收到的启用态同步意图，避免恢复流程内部读到旧禁用配置时丢失最新启用切换。
  let deferredSilentHooksSync = false;
  // 显式记录上次已同步的 marker 策略（含冷缓存数值阈值与闲置秒数），防止 .env 热改后同环境比较或仅改数值时漏同步。
  type MarkerSyncPolicy = {
    regular: boolean;
    cold: boolean;
    coldThresholdTokens: number;
    coldGapSeconds: number;
  };
  let lastSyncedPolicy: MarkerSyncPolicy | null = null;

  // 固定当前插件实例与 handoff-engine 共享的同一 env 对象引用，使保存后原位更新对当前 Daemon 立即生效；业务背景：AC-4/TC-CHTS-14 同引用热生效；影响范围：engineDeps 与 RPC handlers。
  const effectiveEnv: NodeJS.ProcessEnv = overrides?.env ?? process.env;

  const computeMarkerSyncPolicy = (settings: ContextHandoffSettings): MarkerSyncPolicy => {
    const coldConfig = resolveColdHandoffConfig(effectiveEnv, overrides?.thresholdEnvFile);
    if (!settings.enabled) {
      return {
        regular: false,
        cold: false,
        coldThresholdTokens: coldConfig.thresholdTokens,
        coldGapSeconds: coldConfig.gapSeconds,
      };
    }
    return {
      regular: allowsSilentMainHandoff(settings),
      cold: coldConfig.enabled,
      coldThresholdTokens: coldConfig.thresholdTokens,
      coldGapSeconds: coldConfig.gapSeconds,
    };
  };

  const syncSilentHookMarkersIfAllowed = (
    policy: MarkerSyncPolicy,
    logLabel: string,
  ) => {
    lastSyncedPolicy = { ...policy };
    if (!policy.regular && !policy.cold) {
      deferredSilentHooksSync = false;
      void store.syncAllSilentHookMarkers(policy).catch((error) => {
        logger.warn(`[context-handoff] ${logLabel}:`, error);
      });
      return;
    }
    if (!restoreCompleted) {
      deferredSilentHooksSync = true;
      // 恢复核验完成前绝不补写/复活未核验 marker，仅同步策略并清理当前已禁用类别的残留 marker。
      void store.syncAllSilentHookMarkers(policy, { removeOnly: true }).catch((error) => {
        logger.warn(`[context-handoff] ${logLabel}:`, error);
      });
      return;
    }
    deferredSilentHooksSync = false;
    void store.syncAllSilentHookMarkers(policy).catch((error) => {
      logger.warn(`[context-handoff] ${logLabel}:`, error);
    });
  };
  // 维护进程内串行互斥队列，确保并发 saveThresholdGroup 按 FIFO 顺序执行且单次异常后队尾自动恢复；业务背景：DEC-05/TC-CHTS-27；影响范围：saveThresholdGroupRpc handler。
  let envSyncQueue: Promise<void> = Promise.resolve();
  // 将任意异步写入任务压入进程内串行队列，无论成功或抛错均恢复队尾防止后续请求死锁；业务背景：03-tech-spec §4.3 队列自愈契约；影响范围：enqueueEnvSync。
  const enqueueEnvSync = <T>(task: () => Promise<T>): Promise<T> => {
    // 将本次任务串联到当前队尾；影响范围：run。
    const run = envSyncQueue.then(task);
    // 无论 run 成功或异常都将队列尾重置为已解决空 Promise，保证后续任务不阻塞；影响范围：envSyncQueue。
    envSyncQueue = run.then(
      () => undefined,
      () => undefined,
    );
    // 向当前调用方返回其自身任务结果或异常；影响范围：返回值。
    return run;
  };

  // 维护进程内原生切换内存意图表（仅记录未提交切换意图，随插件卸载清空）；业务背景：P1-1/P1-2/P1-3 消除 open.before 锁环与未提交删待办；影响范围：engineDeps 与 cleanup。
  const pendingSwitchIntents = new Map<string, NativeSwitchIntent>();
  // 维护静默主会话交接订阅者集合，状态变更时异步广播最新快照（零轮询）。
  const silentStateSubscribers = new Set<(snapshot: SilentHandoffStateSnapshot) => void>();
  const broadcastSilentHandoffState = () => {
    if (silentStateSubscribers.size === 0) return;
    void getSilentHandoffState(engineDeps)
      .then((snapshot) => {
        for (const notify of [...silentStateSubscribers]) {
          try {
            notify(snapshot);
          } catch {
            // 忽略单个订阅者异常
          }
        }
      })
      .catch((error) => {
        logger.warn("[context-handoff] 广播静默交接状态快照失败:", error);
      });
  };

  const engineDeps: HandoffEngineDeps = {
    store,
    ledgerStore,
    scheduler,
    // 注入共享盘中防穿仓追踪器；业务背景：打通 agent_update 预警与 turn.after(failed/canceled) 承接；影响范围：engineDeps。
    midTurnTracker,
    // 注入进程内原生切换意图表；业务背景：P1-1/P1-2/P1-3 消除阻塞锁环与未提交删待办；影响范围：engineDeps。
    pendingSwitchIntents,
    onSilentHandoffStateChange: broadcastSilentHandoffState,
    fetchSwitchAgent: id => modelRouter.fetchSwitchAgent(id),
    switchQueueEmpty: id => modelRouter.switchQueueEmpty(id),
    executeInPlaceSwitch: (...args) => modelRouter.executeInPlaceHandoffSwitch(...args),
    hasActiveModelRouteSwitch: id => modelRouter.hasPendingSwitch(id),
    hasPendingModelRoute: id => modelRouter.hasPendingRoute(id),
    inPlaceCompactTimeoutMs: overrides?.inPlaceCompactTimeoutMs,
    inPlaceCompactPollIntervalMs: overrides?.inPlaceCompactPollIntervalMs,
    ...(overrides?.activeTurnRecheckDelayMs !== undefined
      ? { activeTurnRecheckDelayMs: overrides.activeTurnRecheckDelayMs }
      : {}),
    ...(overrides?.now ? { now: overrides.now } : {}),
    ...(overrides?.logger ? { logger: overrides.logger } : {}),
    ...(overrides?.probeControlCenter ? { probeControlCenter: overrides.probeControlCenter } : {}),
    // 透传共享 effectiveEnv 与可选 thresholdEnvFile，确保插件入口、RPC 原位更新与 handleAgentTurnAfter 使用同一对象引用；业务背景：统一运行时热生效与单测注入；影响范围：engineDeps。
    env: effectiveEnv,
    ...(overrides?.thresholdEnvFile !== undefined ? { thresholdEnvFile: overrides.thresholdEnvFile } : {}),
    getSettings: async () => {
      try {
        const state = await settingsHandle.read();
        cachedSettings = extractSettings(state);
      } catch {
        // 读取异常时沿用最近一次有效缓存配置
      }
      return cachedSettings;
    },
  };

  // 初始化主控自动双模型路由器（Neon xhigh <-> Astra high），统一挂载于 open.before / turn.after / archive.after / cleanup。
  const modelRouter = new ModelRouter({
    store,
    getSettings: engineDeps.getSettings,
    getCachedSettings: () => cachedSettings,
    hasInPlaceJob: id => scheduler.hasInPlace(id),
    isArchived: id => ledgerStore.isArchived(id),
    env: effectiveEnv,
    ...(overrides?.thresholdEnvFile !== undefined ? { thresholdEnvFile: overrides.thresholdEnvFile } : {}),
    pendingSwitchIntents,
    midTurnTracker,
    ...(overrides?.now ? { now: overrides.now } : {}),
    logger,
    ...(overrides?.paseoHome !== undefined ? { paseoHome: overrides.paseoHome } : {}),
    ...(overrides?.paseoConfigPath !== undefined ? { paseoConfigPath: overrides.paseoConfigPath } : {}),
    ...(overrides?.createSwitchClient !== undefined ? { createSwitchClient: overrides.createSwitchClient } : {}),
    ...(overrides?.pendingSwitchTtlMs !== undefined ? { pendingSwitchTtlMs: overrides.pendingSwitchTtlMs } : {}),
  });

  // 当首次拿到 Paseo API 上下文时从 state.json 恢复待归档任务、重新装载定时器并挂载盘中防穿仓订阅（保证只执行一次）；影响范围：插件启动/重载恢复与盘中保护。
  const ensureRestored = (paseo: PaseoServerLike): Promise<void> => {
    // 首次拿到运行态 paseo 句柄时立即挂载盘中实时防穿仓订阅（缺失 subscribe 时安全降级 fail-open）；业务背景：活跃回合防穿仓；影响范围：midTurnCleanup。
    if (!midTurnCleanup) {
      // 启动盘中订阅并缓存清理函数；影响范围：contribute 清理函数。
      midTurnCleanup = startMidTurnProtection(engineDeps, paseo);
    }
    if (!restorePromise) {
      deferredSilentHooksSync = false;
      restorePromise = restorePendingArchives(engineDeps, paseo)
        .then(async () => {
          restoreCompleted = true;
          if (deferredSilentHooksSync) {
            deferredSilentHooksSync = false;
            const latestPolicy = computeMarkerSyncPolicy(cachedSettings);
            lastSyncedPolicy = { ...latestPolicy };
            await store.syncAllSilentHookMarkers(latestPolicy).catch((error) => {
              logger.warn("[context-handoff] 恢复完成后补同步静默交接 Hook marker 失败:", error);
            });
          } else {
            const coldConfig = resolveColdHandoffConfig(effectiveEnv, overrides?.thresholdEnvFile);
            lastSyncedPolicy = {
              ...store.getSilentHookMarkerPolicy(),
              coldThresholdTokens: coldConfig.thresholdTokens,
              coldGapSeconds: coldConfig.gapSeconds,
            };
          }
        })
        .catch((error) => {
          (overrides?.logger ?? console).warn("[context-handoff] 恢复待归档记录失败:", error);
          restorePromise = null;
        });
    }
    return restorePromise;
  };

  // Paseo 0.18.1 宿主实际未在 contribute() 传入 paseo 且无独立启动 Hook；若宿主已挂载则立即恢复，否则由下方全部生命周期钩子兜底。
  const maybeStartupPaseo = (server as StartupCapableServer).paseo;
  if (maybeStartupPaseo) {
    void ensureRestored(maybeStartupPaseo);
  }

  // 初始化预读取配置，避免首轮回调等待
  void settingsHandle
    .read()
    .then((state) => {
      cachedSettings = extractSettings(state);
      // 禁用时立即清理全部残留 marker；启用态在 restorePendingArchives 完成核验前仅清理禁用类别、绝不复活过期 marker。
      syncSilentHookMarkersIfAllowed(
        computeMarkerSyncPolicy(cachedSettings),
        "启动同步静默交接 Hook marker 失败",
      );
      // 启动预读完成后检测当前是否生效 AGENT_CTX_* 环境变量覆盖并打印白名单摘要；业务背景：便于确认插件重载后已接管统一阈值配置；影响范围：启动日志。
      const { envOverrides } = resolveEffectiveSettings(
        cachedSettings,
        effectiveEnv,
        overrides?.thresholdEnvFile,
      );
      // 仅输出 AGENT_CTX_* 白名单覆盖摘要，绝不打印其他环境变量；影响范围：安全日志。
      const overrideSummary = formatEnvOverridesSummary(envOverrides);
      // 存在至少一项环境变量覆盖时记录一条启动提示日志；影响范围：运维可观测性。
      if (overrideSummary) {
        (overrides?.logger ?? console).info(`[context-handoff] 已启用环境变量阈值覆盖: ${overrideSummary}`);
      }
    })
    .catch((error) => {
      (overrides?.logger ?? console).warn("[context-handoff] 初始读取设置失败，使用默认配置:", error);
    });

  const unsubscribeSettings = settingsHandle.subscribe((state) => {
    const prevPolicy = lastSyncedPolicy;
    const prevAllowsSilent = allowsSilentMainHandoff(cachedSettings);
    cachedSettings = extractSettings(state);
    const nextPolicy = computeMarkerSyncPolicy(cachedSettings);
    const coldConfigChanged =
      !prevPolicy ||
      prevPolicy.cold !== nextPolicy.cold ||
      prevPolicy.coldThresholdTokens !== nextPolicy.coldThresholdTokens ||
      prevPolicy.coldGapSeconds !== nextPolicy.coldGapSeconds;
    const policyChanged =
      coldConfigChanged || prevPolicy.regular !== nextPolicy.regular;
    if (policyChanged) {
      if (restoreCompleted && nextPolicy.cold && coldConfigChanged) {
        // 先于 syncAllSilentHookMarkers 在同 FIFO 队列内清理低于新阈值的冷 pending 并更新 coldMinIdleSeconds，确保后续 marker 重写为新值。
        void store
          .syncColdPendingConfigs({
            thresholdTokens: nextPolicy.coldThresholdTokens,
            gapSeconds: nextPolicy.coldGapSeconds,
          })
          .then((changed) => {
            if (changed) broadcastSilentHandoffState();
          })
          .catch((error) => {
            logger.warn("[context-handoff] 设置变更同步冷缓存 pending 配置失败:", error);
          });
      }
      syncSilentHookMarkersIfAllowed(
        nextPolicy,
        "设置变更同步静默交接 Hook marker 失败",
      );
    }
    if (allowsSilentMainHandoff(cachedSettings) !== prevAllowsSilent || policyChanged) {
      broadcastSilentHandoffState();
    }
  });

  // 注册只读生效阈值快照与按组保存 RPC（传入完整 PluginRpcContract 对象，兼容未实现 handle 的旧测试替身）；业务背景：AC-1~AC-7 双向同步且保持既有测试零破坏；影响范围：getThresholdSnapshotRpc 与 saveThresholdGroupRpc。
  if (typeof server.handle === "function") {
    // 注册只读生效阈值快照 RPC（由宿主生命周期自动清理）；业务背景：AC-1 权威生效快照与漂移查询；影响范围：getThresholdSnapshotRpc。
    server.handle(getThresholdSnapshotRpc, async () => {
      // 读取最新持久化插件设置作为回退基线；影响范围：storedSettings。
      const storedSettings = await engineDeps.getSettings();
      // 复用 buildThresholdSnapshot 生成与 handoff-engine 100% 一致的快照与漂移标志；影响范围：返回值。
      return buildThresholdSnapshot(storedSettings, effectiveEnv, overrides?.thresholdEnvFile);
    });

    // 注册按组保存并双向同步阈值 RPC：串行互斥校验、原子回写 .env、原位更新当前 env 并触发 launchctl --force-keys；业务背景：AC-2/3/4/5/7；影响范围：saveThresholdGroupRpc。
    server.handle(saveThresholdGroupRpc, async (input) =>
      enqueueEnvSync(async () => {
        // 1) 服务端二次业务校验：严格要求纯安全整数、[10_000, 10_000_000] 且 handoffTokens < compactTokens，拒绝时零副作用；业务背景：TC-CHTS-05 零副作用门禁；影响范围：validation 阶段。
        const { group, handoffTokens, compactTokens } = input;
        if (
          !Number.isSafeInteger(handoffTokens) ||
          !Number.isSafeInteger(compactTokens) ||
          handoffTokens < MIN_THRESHOLD_TOKENS ||
          handoffTokens > MAX_THRESHOLD_TOKENS ||
          compactTokens < MIN_THRESHOLD_TOKENS ||
          compactTokens > MAX_THRESHOLD_TOKENS
        ) {
          // 返回参数范围/整数校验失败，零文件/进程/同步副作用；影响范围：validation 错误响应。
          return {
            ok: false as const,
            stage: "validation" as const,
            error: `阈值必须是 ${MIN_THRESHOLD_TOKENS} 到 ${MAX_THRESHOLD_TOKENS} 之间的整数`,
          };
        }
        if (handoffTokens >= compactTokens) {
          // 返回倒挂校验失败，零副作用；影响范围：validation 错误响应。
          return {
            ok: false as const,
            stage: "validation" as const,
            error: "Handoff 阈值必须严格小于 /compact 阈值",
          };
        }

        // 2) 解析目标 .env 路径，若显式禁用（null）则拒绝保存并绝不触碰任何外部路径；业务背景：TC-CHTS-13；影响范围：env-file 阶段。
        const resolvedEnvFilePath = resolveThresholdEnvFilePath(effectiveEnv, overrides?.thresholdEnvFile);
        if (resolvedEnvFilePath === null) {
          // 返回路径已禁用错误；影响范围：env-file 错误响应。
          return {
            ok: false as const,
            stage: "env-file" as const,
            error: "环境变量文件路径已禁用",
          };
        }

        // 3) 映射目标分组对应的 2 个白名单环境变量键名，确保仅触碰本组；业务背景：按组隔离保存；影响范围：handoffEnvVar、compactEnvVar。
        const [handoffEnvVar, compactEnvVar]: [ThresholdEnvVar, ThresholdEnvVar] =
          group === "main"
            ? ["AGENT_CTX_MAIN_HANDOFF_TOKENS", "AGENT_CTX_MAIN_COMPACT_TOKENS"]
            : ["AGENT_CTX_SUB_HANDOFF_TOKENS", "AGENT_CTX_SUB_COMPACT_TOKENS"];

        // 4) 原子回写 .env 文件；若失败立即返回 stage: "env-file" 脱敏错误，阻断后续进程 env 更新、launchctl 同步与 settings.save()；业务背景：DEC-04/TC-CHTS-19；影响范围：.env 持久化。
        try {
          writeThresholdEnvFileAtomic(resolvedEnvFilePath, {
            [handoffEnvVar]: handoffTokens,
            [compactEnvVar]: compactTokens,
          });
        } catch (error) {
          // 返回脱敏后的中文安全错误消息（含标准错误码，无堆栈）；影响范围：env-file 错误响应。
          return {
            ok: false as const,
            stage: "env-file" as const,
            error: formatSafeEnvFileError(error),
          };
        }

        // 5) .env 原子替换成功后原位更新与 handoff-engine 共享的 effectiveEnv 两键，使当前 Daemon 立即生效；业务背景：TC-CHTS-14；影响范围：当前进程环境。
        effectiveEnv[handoffEnvVar] = String(handoffTokens);
        effectiveEnv[compactEnvVar] = String(compactTokens);

        // 6) 调用 apply-context-thresholds-env.sh --force-keys 同步本组 2 键至 launchd（失败不回滚已生效的 .env 与进程 env，降级返回脱敏 warning）；业务背景：DEC-04/TC-CHTS-15/20；影响范围：launchctl 同步。
        const syncResult = await syncLaunchctlKeys([handoffEnvVar, compactEnvVar], {
          resolvedEnvFilePath,
          ...(overrides?.applyScriptPath !== undefined ? { applyScriptPath: overrides.applyScriptPath } : {}),
          ...(overrides?.syncStateFilePath !== undefined ? { syncStateFilePath: overrides.syncStateFilePath } : {}),
          ...(overrides?.launchctlBin !== undefined ? { launchctlBin: overrides.launchctlBin } : {}),
          baseEnv: effectiveEnv,
          ...(overrides?.runSyncCommand !== undefined ? { runSyncCommand: overrides.runSyncCommand } : {}),
        });

        // 7) 重新读取持久化设置并生成最新权威快照返回给设置页刷新状态；影响范围：最终快照。
        const latestStored = await engineDeps.getSettings();
        const snapshot = buildThresholdSnapshot(latestStored, effectiveEnv, overrides?.thresholdEnvFile);

        // 按 launchctl 同步结果返回全成功或降级 partial success；影响范围：RPC 响应。
        if (syncResult.synced) {
          return {
            ok: true as const,
            launchctlSynced: true,
            snapshot,
          };
        }
        return {
          ok: true as const,
          launchctlSynced: false,
          launchctlWarning: syncResult.warning,
          snapshot,
        };
      }),
    );

    // 注册 L2 滚动约束账本只读快照与 + 号附件检索 RPC。
    server.handle(getConstraintLedgerRpc, async (input) =>
      getConstraintLedgerSnapshot(ledgerStore, input.agentId, logger),
    );
    server.handle(searchConstraintAttachmentsRpc, async (input) =>
      searchConstraintLedgerAttachments(ledgerStore, input, logger),
    );

    // 注册 Phase 2 手动 Fork 会话列表、触发与快照检索 RPC。
    server.handle(listHandoffSessionsRpc, async (input, ctx) =>
      listHandoffSessions(engineDeps, input, ctx.paseo as unknown as PaseoServerLike),
    );
    server.handle(triggerManualHandoffRpc, async (input, ctx) =>
      triggerManualHandoff(engineDeps, input, ctx.paseo as unknown as PaseoServerLike),
    );
    server.handle(searchForkAttachmentsRpc, async (input) =>
      searchForkAttachments(engineDeps, input),
    );

    // 注册主会话静默交接状态查询、实时订阅与 A1/B1 操作 RPC（ctx.paseo 可用时先触发恢复核验，避免返回未核验的陈旧状态）。
    server.handle(getSilentHandoffStateRpc, async (_input, ctx) => {
      if (ctx?.paseo) {
        await ensureRestored(ctx.paseo as unknown as PaseoServerLike);
      }
      return getSilentHandoffState(engineDeps);
    });
    server.handle(silentHandoffStateSubscription, (_input, ctx) => {
      if (ctx.signal.aborted) return;
      const pushSnapshot = (snapshot: SilentHandoffStateSnapshot) => {
        if (ctx.signal.aborted) return;
        void ctx.push(snapshot).catch(() => undefined);
      };
      silentStateSubscribers.add(pushSnapshot);
      const cleanupSub = () => {
        silentStateSubscribers.delete(pushSnapshot);
      };
      ctx.signal.addEventListener("abort", cleanupSub, { once: true });
      const initialRestore = ctx?.paseo
        ? ensureRestored(ctx.paseo as unknown as PaseoServerLike)
        : Promise.resolve();
      void initialRestore
        .then(() => getSilentHandoffState(engineDeps))
        .then((snapshot) => pushSnapshot(snapshot))
        .catch(() => undefined);
    });
    server.handle(resumeSilentNewSessionRpc, async (input, ctx) => {
      if (ctx?.paseo) {
        await ensureRestored(ctx.paseo as unknown as PaseoServerLike);
      }
      return resumeSilentNewSession(engineDeps, input, ctx.paseo as unknown as PaseoServerLike);
    });
    server.handle(executeSilentInPlaceHandoffRpc, async (input, ctx) => {
      if (ctx?.paseo) {
        await ensureRestored(ctx.paseo as unknown as PaseoServerLike);
      }
      return executeSilentInPlaceHandoff(engineDeps, input, ctx.paseo as unknown as PaseoServerLike);
    });
    server.handle(dismissSilentInPlaceHandoffRpc, async (input) =>
      dismissSilentInPlaceHandoff(engineDeps, input),
    );
  }

  // 扩展非 turn 生命周期钩子兜底，在无回合事件时（如打开会话、新建/关闭工作区或会话）尽早捕获 paseo 恢复待办；影响范围：重启恢复兜底时机。
  const removeOpenBeforeHook = server.addHook("agent.open.before", async (payload, { paseo }) => {
    const req = payload.request as AgentOpenBeforeRequest;
    // 只读 history 打开直接跳过（含兼容旧 reason==="history"），绝不触发状态写入或后台 ensureRestored；影响范围：P2-1。
    if (req?.purpose === "history" || (req as { reason?: unknown })?.reason === "history") {
      return;
    }
    // 先于后台恢复同步登记潜在原生切换的内存意图（零锁、零写盘、异常不阻断打开）；影响范围：agent.open.before。
    await handleAgentOpenBefore(engineDeps, req);
    // open.before 属于同步阻塞钩子，非阻塞触发恢复并在必要时为已记录切换意图的会话补装去重定时复核；影响范围：P1-3 冷启动与热态恢复。
    const serverApi = paseo as unknown as PaseoServerLike;
    void ensureRestored(serverApi)
      .then(() => {
        if (req?.agentId && pendingSwitchIntents.has(req.agentId)) {
          return ensurePromptRecoveryScheduled(engineDeps, req.agentId, serverApi);
        }
        return undefined;
      })
      .catch((error) => {
        (overrides?.logger ?? console).warn("[context-handoff] 补装未决重投定时复核失败:", error);
      });
    // 按资格与宿主 capabilities 注入 context_route 工具（同步零写盘、fail-open，不可用时返回 undefined 保持原流程）。
    return modelRouter.handleOpenBefore(payload.request as OpenBeforeRequestWithCapabilities, serverApi);
  });
  const syncConstraintLedgerSafe = async (
    hookLabel: string,
    serverApi: PaseoServerLike,
    agentId: string | undefined,
    options?: { archivedAt?: string | null },
  ) => {
    if (!agentId) return;
    try {
      const agentRef = serverApi?.agents?.ref?.(agentId);
      const resolvedArchivedAt =
        options?.archivedAt ?? agentRef?.archivedAt ?? agentRef?.current?.()?.archivedAt ?? null;
      if (ledgerStore.isArchived(agentId) || Boolean(resolvedArchivedAt)) {
        ledgerStore.markArchived(agentId);
        return;
      }
      const timeline = agentRef?.timeline;
      if (timeline) {
        await updateConstraintLedgerFromTimeline({
          store: ledgerStore,
          agentId,
          timeline,
          archivedAt: resolvedArchivedAt,
          isArchived: () => Boolean(agentRef?.archivedAt || agentRef?.current?.()?.archivedAt),
          ...(overrides?.now ? { now: overrides.now() } : {}),
          logger,
        });
      }
    } catch (error) {
      logger.warn(`[context-handoff] ${hookLabel}（fail-open）:`, error);
    }
  };

  const removeCreateAfterHook = server.addHook("agent.create.after", async (payload, { paseo }) => {
    const serverApi = paseo as unknown as PaseoServerLike;
    await ensureRestored(serverApi);
    await syncConstraintLedgerSafe("agent.create.after 提取约束账本失败", serverApi, payload?.agent?.id, {
      archivedAt: (payload?.agent as { archivedAt?: string | null } | undefined)?.archivedAt ?? null,
    });
  });
  const removeCloseAfterHook = server.addHook("agent.close.after", async (_payload, { paseo }) => {
    await ensureRestored(paseo as unknown as PaseoServerLike);
  });
  const removeWorkspaceCreateAfterHook = server.addHook("workspace.create.after", async (_payload, { paseo }) => {
    await ensureRestored(paseo as unknown as PaseoServerLike);
  });
  const removeWorkspaceArchiveAfterHook = server.addHook("workspace.archive.after", async (_payload, { paseo }) => {
    await ensureRestored(paseo as unknown as PaseoServerLike);
  });

  // 在任意回合开始前尽早捕获 paseo 实例以恢复重启前的延迟归档定时器；影响范围：重启恢复时效性。
  const removeBeforeHook = server.addHook("agent.turn.before", async (_payload, { paseo }) => {
    await ensureRestored(paseo as unknown as PaseoServerLike);
  });

  const removeTurnAfterHook = server.addHook("agent.turn.after", async (payload, { paseo }) => {
    const serverApi = paseo as unknown as PaseoServerLike;
    await ensureRestored(serverApi);
    const agentId = payload?.agent?.id;
    if (!agentId) return;
    // 若本回合已通过 context_route 排队同 ID 切换，跳过本回合阈值 Handoff/compact 以免双发冲突。
    if (modelRouter.isPendingSourceTurn(agentId, payload.turnId)) {
      // 已有原生续接负责该回合，不让同轮的盘中中断或 activeTurn 待补检残留到目标模型。
      scheduler.clearActiveTurnState(agentId);
      const pending = midTurnTracker.getPending(agentId);
      if (pending && (!pending.turnId || pending.turnId === payload.turnId)) midTurnTracker.clearPending(agentId);
    } else {
      await handleAgentTurnAfter(engineDeps, payload, serverApi);
    }
    await modelRouter.handleTurnAfter(payload, serverApi);
    await syncConstraintLedgerSafe("agent.turn.after 更新约束账本失败", serverApi, agentId, {
      archivedAt: (payload?.agent as { archivedAt?: string | null } | undefined)?.archivedAt ?? null,
    });
  });

  // 监听手动或外部归档事件，立即标记墓碑并清理对应的延迟归档定时器、持久化待办与约束账本；影响范围：手动归档静默清理。
  const removeArchiveAfterHook = server.addHook("agent.archive.after", async (payload, { paseo }) => {
    const agentId = payload?.agent?.id;
    if (agentId) {
      ledgerStore.markArchived(agentId);
      modelRouter.handleArchiveAfter(agentId);
    }
    try {
      // 归档可能是重载后的首个事件，恢复待办之前须先撤销该会话的投递。
      if (agentId) await handleAgentArchiveAfter(engineDeps, agentId);
      await ensureRestored(paseo as unknown as PaseoServerLike);
    } finally {
      if (agentId) {
        await cleanupConstraintLedger(ledgerStore, agentId, logger);
      }
    }
  });

  return () => {
    silentStateSubscribers.clear();
    modelRouter.dispose();
    pendingSwitchIntents.clear();
    removeOpenBeforeHook();
    removeCreateAfterHook();
    removeCloseAfterHook();
    removeWorkspaceCreateAfterHook();
    removeWorkspaceArchiveAfterHook();
    removeBeforeHook();
    removeTurnAfterHook();
    removeArchiveAfterHook();
    unsubscribeSettings();
    // 插件停机或重载时释放盘中订阅监听器，避免内存或连接泄漏；业务背景：生命周期清理；影响范围：contribute cleanup。
    midTurnCleanup?.();
    midTurnCleanup = null;
    scheduler.dispose();
  };
}
