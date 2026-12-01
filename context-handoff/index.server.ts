import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import {
  contextHandoffSettings,
  contextHandoffSettingsSchema,
  DEFAULT_SETTINGS,
  type ContextHandoffSettings,
} from "./shared/settings";
import {
  ArchiveScheduler,
  handleAgentArchiveAfter,
  handleAgentTurnAfter,
  restorePendingArchives,
  type HandoffEngineDeps,
  type PaseoServerLike,
} from "./server/handoff-engine";
import { HandoffStateStore } from "./server/state";
// 引入服务端环境变量阈值解析工具，在插件启动与配置读取路径透传 AGENT_CTX_* 优先覆盖；业务背景：确保插件重载与 Hook 共用统一阈值源；影响范围：index.server.ts。
import { formatEnvOverridesSummary, resolveEffectiveSettings } from "./server/env-thresholds";

function extractSettings(state: PluginSettingsState<typeof contextHandoffSettingsSchema>): ContextHandoffSettings {
  if (state.status !== "ready") return DEFAULT_SETTINGS;
  const parsed = contextHandoffSettingsSchema.safeParse(state.values);
  return parsed.success ? parsed.data : DEFAULT_SETTINGS;
}

export interface ServerContributionOverrides {
  // 允许测试注入独立存储、调度器、时钟与日志，避免污染真实 $PASEO_HOME；影响范围：插件入口测试覆盖。
  store?: HandoffStateStore;
  scheduler?: ArchiveScheduler;
  now?: () => Date;
  logger?: Pick<Console, "info" | "warn" | "error">;
  // 允许测试注入独立环境变量映射，避免宿主 AGENT_CTX_* 污染入口集成测试；业务背景：服务端入口单测隔离；影响范围：ServerContributionOverrides。
  env?: NodeJS.ProcessEnv;
  // 允许测试注入独立阈值 .env 文件路径（传 null 禁用文件读取）；业务背景：服务端入口单测隔离；影响范围：ServerContributionOverrides。
  thresholdEnvFile?: string | null;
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
  // 维护当前插件实例的延迟归档定时器调度器，卸载时统一清理防止泄漏；影响范围：延迟归档生命周期。
  const scheduler = overrides?.scheduler ?? new ArchiveScheduler();
  let cachedSettings: ContextHandoffSettings = DEFAULT_SETTINGS;
  let restorePromise: Promise<void> | null = null;

  const engineDeps: HandoffEngineDeps = {
    store,
    scheduler,
    ...(overrides?.now ? { now: overrides.now } : {}),
    ...(overrides?.logger ? { logger: overrides.logger } : {}),
    // 透传可选注入的 env 与 thresholdEnvFile，确保插件入口与 handleAgentTurnAfter 使用同一环境变量覆盖上下文；业务背景：统一运行时与单测注入；影响范围：engineDeps。
    ...(overrides?.env !== undefined ? { env: overrides.env } : {}),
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

  // 当首次拿到 Paseo API 上下文时从 state.json 恢复待归档任务并重新装载定时器（保证只执行一次）；影响范围：插件启动/重载恢复。
  const ensureRestored = (paseo: PaseoServerLike): Promise<void> => {
    if (!restorePromise) {
      restorePromise = restorePendingArchives(engineDeps, paseo).catch((error) => {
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
      // 启动预读完成后检测当前是否生效 AGENT_CTX_* 环境变量覆盖并打印白名单摘要；业务背景：便于确认插件重载后已接管统一阈值配置；影响范围：启动日志。
      const { envOverrides } = resolveEffectiveSettings(
        cachedSettings,
        overrides?.env,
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
    cachedSettings = extractSettings(state);
  });

  // 扩展非 turn 生命周期钩子兜底，在无回合事件时（如打开会话、新建/关闭工作区或会话）尽早捕获 paseo 恢复待办；影响范围：重启恢复兜底时机。
  const removeOpenBeforeHook = server.addHook("agent.open.before", async (_payload, { paseo }) => {
    // open.before 属于同步阻塞钩子，非阻塞触发恢复以免拖慢会话打开；影响范围：会话打开延迟。
    void ensureRestored(paseo as unknown as PaseoServerLike);
  });
  const removeCreateAfterHook = server.addHook("agent.create.after", async (_payload, { paseo }) => {
    await ensureRestored(paseo as unknown as PaseoServerLike);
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
    await handleAgentTurnAfter(engineDeps, payload, serverApi);
  });

  // 监听手动或外部归档事件，立即清理对应的延迟归档定时器与持久化待办；影响范围：手动归档静默清理。
  const removeArchiveAfterHook = server.addHook("agent.archive.after", async (payload, { paseo }) => {
    await ensureRestored(paseo as unknown as PaseoServerLike);
    await handleAgentArchiveAfter(engineDeps, payload.agent.id);
  });

  return () => {
    removeOpenBeforeHook();
    removeCreateAfterHook();
    removeCloseAfterHook();
    removeWorkspaceCreateAfterHook();
    removeWorkspaceArchiveAfterHook();
    removeBeforeHook();
    removeTurnAfterHook();
    removeArchiveAfterHook();
    unsubscribeSettings();
    scheduler.dispose();
  };
}
