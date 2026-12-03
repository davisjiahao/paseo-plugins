import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import type { ProbeFn } from "./server/network-probe";
import { RetryEngine, type PaseoServerLike } from "./server/retry-engine";
import { AutoRetryStateStore } from "./server/state-store";
import {
  clearHistoryRpc,
  getHistoryRpc,
  seedHistoryRpc,
} from "./shared/rpc";
import {
  autoRetrySettings,
  autoRetrySettingsSchema,
  DEFAULT_SETTINGS,
  type AutoRetrySettings,
} from "./shared/settings";

function extractSettings(state: PluginSettingsState<typeof autoRetrySettingsSchema>): AutoRetrySettings {
  if (state.status !== "ready") return DEFAULT_SETTINGS;
  const parsed = autoRetrySettingsSchema.safeParse(state.values);
  return parsed.success ? parsed.data : DEFAULT_SETTINGS;
}

export interface ServerContributionOverrides {
  store?: AutoRetryStateStore;
  probeFn?: ProbeFn;
  jitterFn?: (baseDelayMs: number) => number;
  now?: () => Date;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  logger?: Pick<Console, "info" | "warn" | "error">;
}

type StartupCapableServer = PluginServerContext & {
  paseo?: PaseoServerLike;
};

/**
 * auto-retry 服务端插件入口：
 * 注册宿主设置、生命周期钩子、崩溃重载恢复以及识别历史 / 一键加规则 RPC。
 */
export default function contribute(
  server: PluginServerContext,
  overrides?: ServerContributionOverrides,
) {
  const settingsHandle = server.registerSettings(autoRetrySettings);
  const store = overrides?.store ?? new AutoRetryStateStore();
  const logger = overrides?.logger ?? console;

  let cachedSettings: AutoRetrySettings = DEFAULT_SETTINGS;
  let lastPaseo: PaseoServerLike | undefined = (server as StartupCapableServer).paseo;
  let restorePromise: Promise<void> | null = null;

  const engine = new RetryEngine({
    store,
    getSettings: async () => {
      try {
        const state = await settingsHandle.read();
        cachedSettings = extractSettings(state);
      } catch {
        // 读取失败沿用最新缓存值
      }
      return cachedSettings;
    },
    ...(overrides?.probeFn ? { probeFn: overrides.probeFn } : {}),
    ...(overrides?.jitterFn ? { jitterFn: overrides.jitterFn } : {}),
    ...(overrides?.now ? { now: overrides.now } : {}),
    ...(overrides?.setTimeoutFn ? { setTimeoutFn: overrides.setTimeoutFn } : {}),
    ...(overrides?.clearTimeoutFn ? { clearTimeoutFn: overrides.clearTimeoutFn } : {}),
    logger,
  });

  const ensureRestored = (paseo: PaseoServerLike): Promise<void> => {
    lastPaseo = paseo;
    if (!restorePromise) {
      restorePromise = engine.restore(paseo).catch((err) => {
        logger.warn("[auto-retry] 启动/重载恢复失败:", err);
        restorePromise = null;
      });
    }
    return restorePromise;
  };

  if (lastPaseo) {
    void ensureRestored(lastPaseo);
  }

  void settingsHandle
    .read()
    .then((state) => {
      cachedSettings = extractSettings(state);
    })
    .catch((err) => {
      logger.warn("[auto-retry] 初始读取设置失败，使用默认配置:", err);
    });

  const unsubscribeSettings = settingsHandle.subscribe((state) => {
    cachedSettings = extractSettings(state);
    void engine.onSettingsChanged(cachedSettings, lastPaseo);
  });

  if (typeof server.handle === "function") {
    server.handle(getHistoryRpc, async (_input, context) => {
      if (context?.paseo) {
        await ensureRestored(context.paseo as unknown as PaseoServerLike);
      }
      return {
        entries: await store.getHistory(),
      };
    });

    server.handle(clearHistoryRpc, async (_input, context) => {
      if (context?.paseo) {
        await ensureRestored(context.paseo as unknown as PaseoServerLike);
      }
      await store.clearHistory();
      return { ok: true };
    });

    server.handle(seedHistoryRpc, async (input, context) => {
      if (context?.paseo) {
        await ensureRestored(context.paseo as unknown as PaseoServerLike);
      }
      const entry = await store.recordHistory({
        agentId: input.agentId,
        matchedBy: input.matchedBy,
        outcomeKind: input.outcomeKind,
        rawOrSanitizedSummary: input.rawSummary,
        now: overrides?.now?.(),
      });
      return { ok: true, entry };
    });
  }

  // P1-B4: 覆盖宿主 PluginHooks 全量可达触发点，确保无后续 turn 事件的重载也能在任意宿主生命周期活动时触发恢复。
  const restoreOnlyHookNames = [
    "agent.open.before",
    "agent.create.before",
    "agent.create.after",
    "agent.close.after",
    "agent.permission.after",
    "workspace.create.before",
    "workspace.create.after",
    "workspace.archive.after",
    "worktree.create.before",
    "worktree.create.after",
    "terminal.create.before",
    "command.run.before",
  ] as const;

  const hookRemovers = restoreOnlyHookNames.map((hookName) =>
    server.addHook(hookName, async (_payload: unknown, { paseo }: { paseo: unknown }) => {
      await ensureRestored(paseo as unknown as PaseoServerLike);
    }),
  );

  const removePermissionBeforeHook = server.addHook("agent.permission.before", async (payload, { paseo }) => {
    await ensureRestored(paseo as unknown as PaseoServerLike);
    await engine.handlePermissionBefore(payload.agent.id);
  });
  const removeTurnBeforeHook = server.addHook("agent.turn.before", async (payload, { paseo }) => {
    const serverApi = paseo as unknown as PaseoServerLike;
    await ensureRestored(serverApi);
    await engine.handleTurnBefore(payload, serverApi);
  });
  const removeTurnAfterHook = server.addHook("agent.turn.after", async (payload, { paseo }) => {
    const serverApi = paseo as unknown as PaseoServerLike;
    await ensureRestored(serverApi);
    await engine.handleTurnAfter(payload, serverApi);
  });
  const removeArchiveAfterHook = server.addHook("agent.archive.after", async (payload, { paseo }) => {
    await ensureRestored(paseo as unknown as PaseoServerLike);
    await engine.handleArchiveAfter(payload.agent.id);
  });

  return () => {
    for (const remove of hookRemovers) {
      remove();
    }
    removePermissionBeforeHook();
    removeTurnBeforeHook();
    removeTurnAfterHook();
    removeArchiveAfterHook();
    unsubscribeSettings();
    engine.dispose();
  };
}
