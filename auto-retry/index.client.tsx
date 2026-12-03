import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SettingsScreen } from "./client/settings-screen";
import { RetryStatusCard } from "./client/timeline-card";
import {
  AUTO_RETRY_CARD_KIND,
  AUTO_RETRY_CARD_VERSION,
  autoRetryCardDataSchema,
} from "./shared/timeline";

/**
 * auto-retry 客户端插件入口：
 * 注册 Settings 设置页、会话时间线状态卡渲染器以及 Command Center 快捷入口，并返回统一清理函数。
 */
export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];

  cleanups.push(
    client.addSettingsScreen({
      id: "auto-retry",
      title: "Auto Retry",
      icon: "RotateCcw",
      Component: SettingsScreen,
    }),
  );

  cleanups.push(
    client.addTimelineRenderer({
      kind: AUTO_RETRY_CARD_KIND,
      version: AUTO_RETRY_CARD_VERSION,
      schema: autoRetryCardDataSchema,
      Component: RetryStatusCard,
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "auto-retry-settings",
      title: "Auto Retry Settings",
      icon: "RotateCcw",
      keywords: ["auto-retry", "retry", "network", "429", "重试", "断网"],
      context: "global",
      onSelect({ openSettings }) {
        openSettings("auto-retry");
      },
    }),
  );

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
