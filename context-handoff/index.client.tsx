import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { ProviderSwitchLedgerCard } from "./client/early-constraints";
import { registerL2ClientContributions } from "./client/early-constraints-controller";
import { SettingsScreen } from "./client/settings-screen";
import {
  HANDOFF_OPEN_SCREEN_ID,
  HandoffNoticeRow,
  HandoffOpenScreen,
} from "./client/timeline-notice";
import {
  HANDOFF_NOTICE_KIND,
  HANDOFF_NOTICE_VERSION,
  handoffNoticeDataSchema,
} from "./shared/timeline";

/**
 * Paseo 客户端插件入口：
 * 注册 Context Handoff 设置页、时间线提示渲染器、跳转辅助页及 Command Center 入口。
 */
export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];

  cleanups.push(
    client.addSettingsScreen({
      id: "context-handoff",
      title: "Context Handoff",
      icon: "ArrowRightLeft",
      Component: SettingsScreen,
    }),
  );

  cleanups.push(
    client.addScreen({
      id: HANDOFF_OPEN_SCREEN_ID,
      title: "Context Handoff",
      Component: HandoffOpenScreen,
    }),
  );

  cleanups.push(
    client.addTimelineRenderer({
      kind: HANDOFF_NOTICE_KIND,
      version: HANDOFF_NOTICE_VERSION,
      schema: handoffNoticeDataSchema,
      Component: function TimelineRow(props: PluginTimelineItemProps<unknown>) {
        return <HandoffNoticeRow {...props} client={client} />;
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "context-handoff-settings",
      title: "Context Handoff Settings",
      icon: "ArrowRightLeft",
      keywords: ["context", "handoff", "compact", "threshold"],
      context: "global",
      onSelect({ openSettings }) {
        openSettings("context-handoff");
      },
    }),
  );

  try {
    // 外层兜底保护：确保 L2 扩展异常绝对不影响核心渲染器、设置页与命令面板注册
    const l2Cleanup = registerL2ClientContributions(
      client as unknown as Parameters<typeof registerL2ClientContributions>[0],
      ProviderSwitchLedgerCard,
    );
    if (typeof l2Cleanup === "function") {
      cleanups.push(l2Cleanup);
    }
  } catch (error) {
    console.warn("[context-handoff] registerL2ClientContributions degraded:", error);
  }

  return () => {
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch (error) {
        console.warn("[context-handoff] client cleanup failed:", error);
      }
    }
  };
}
