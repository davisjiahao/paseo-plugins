import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import {
  contextHandoffSettings,
  contextHandoffSettingsSchema,
  DEFAULT_SETTINGS,
  type ContextHandoffSettings,
} from "./shared/settings";
import { handleAgentTurnAfter, type PaseoServerLike } from "./server/handoff-engine";
import { HandoffStateStore } from "./server/state";

function extractSettings(state: PluginSettingsState<typeof contextHandoffSettingsSchema>): ContextHandoffSettings {
  if (state.status !== "ready") return DEFAULT_SETTINGS;
  const parsed = contextHandoffSettingsSchema.safeParse(state.values);
  return parsed.success ? parsed.data : DEFAULT_SETTINGS;
}

/**
 * Paseo 服务端插件入口：
 * 注册宿主设置、订阅配置更新，并在每次 agent 回合结束后检查上下文 Handoff 与 /compact 兜底条件。
 */
export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(contextHandoffSettings);
  const store = new HandoffStateStore();
  let cachedSettings: ContextHandoffSettings = DEFAULT_SETTINGS;

  // 初始化预读取配置，避免首轮回调等待
  void settingsHandle
    .read()
    .then((state) => {
      cachedSettings = extractSettings(state);
    })
    .catch((error) => {
      console.warn("[context-handoff] 初始读取设置失败，使用默认配置:", error);
    });

  const unsubscribeSettings = settingsHandle.subscribe((state) => {
    cachedSettings = extractSettings(state);
  });

  const removeHook = server.addHook("agent.turn.after", async (payload, { paseo }) => {
    await handleAgentTurnAfter(
      {
        store,
        getSettings: async () => {
          try {
            const state = await settingsHandle.read();
            cachedSettings = extractSettings(state);
          } catch {
            // 读取异常时沿用最近一次有效缓存配置
          }
          return cachedSettings;
        },
      },
      payload,
      paseo as unknown as PaseoServerLike,
    );
  });

  return () => {
    removeHook();
    unsubscribeSettings();
  };
}
