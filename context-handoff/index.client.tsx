import { Text } from "react-native";
import { z } from "zod";
import type { PluginClientContext, PluginScreenProps, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { ProviderSwitchLedgerCard } from "./client/early-constraints";
import { registerL2ClientContributions } from "./client/early-constraints-controller";
import { createForkAttachmentController, type ForkAttachmentClientLike } from "./client/fork-attachment";
import {
  createHandoffPromptTransformer,
  createHookEmptyTurnNoticeTransformer,
  HandoffPromptFoldRow,
  HookEmptyTurnNoticeRow,
} from "./client/handoff-prompt-fold";
import { registerInputSuggestionContributions } from "./client/input-suggestion";
import { ManualHandoffScreen } from "./client/manual-handoff-screen";
import {
  MANUAL_HANDOFF_SCREEN_ID,
  registerManualHandoffHeaderButtons,
} from "./client/message-handoff-action";
import { SettingsScreen } from "./client/settings-screen";
import {
  registerSilentHandoffContributions,
  type SilentHandoffController,
} from "./client/silent-handoff";
import {
  HANDOFF_OPEN_SCREEN_ID,
  HandoffNoticeRow,
  HandoffOpenScreen,
  HandoffPreviousReplyRow,
  InPlaceHandoffNoticeRow,
  MessageHandoffActionRow,
  UsageLimitNoticeRow,
} from "./client/timeline-notice";
import { forkContextAttachmentSource } from "./shared/rpc";
import {
  HANDOFF_NOTICE_KIND,
  HANDOFF_NOTICE_VERSION,
  handoffNoticeDataSchema,
  HANDOFF_PREVIOUS_REPLY_KIND,
  HANDOFF_PREVIOUS_REPLY_VERSION,
  handoffPreviousReplyDataSchema,
  HANDOFF_PROMPT_KIND,
  HANDOFF_PROMPT_VERSION,
  handoffPromptDataSchema,
  HOOK_EMPTY_TURN_NOTICE_KIND,
  HOOK_EMPTY_TURN_NOTICE_VERSION,
  hookEmptyTurnNoticeDataSchema,
  IN_PLACE_HANDOFF_NOTICE_KIND,
  IN_PLACE_HANDOFF_NOTICE_VERSION,
  inPlaceHandoffNoticeDataSchema,
  MESSAGE_HANDOFF_ACTION_KIND,
  MESSAGE_HANDOFF_ACTION_VERSION,
  messageHandoffActionDataSchema,
  USAGE_LIMIT_NOTICE_KIND,
  USAGE_LIMIT_NOTICE_VERSION,
  usageLimitNoticeDataSchema,
} from "./shared/timeline";

/**
 * Paseo 客户端插件入口：
 * 注册 Context Handoff 设置页、手动 Handoff 页、时间线提示/动作/额度渲染器、顶栏快捷按钮及 Command Center 入口。
 */
export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];
  // 在插件根级持有 Fork 附件挂载调度器，防止打开新会话导致单屏卸载后丢失挂接。
  const forkAttachmentController = createForkAttachmentController(
    client as unknown as ForkAttachmentClientLike,
  );
  cleanups.push(() => forkAttachmentController.dispose());

  let silentHandoffController: SilentHandoffController | undefined;
  try {
    silentHandoffController = registerSilentHandoffContributions(client, {
      forkAttachmentController,
    });
    cleanups.push(() => silentHandoffController?.dispose());
  } catch (error) {
    console.warn("[context-handoff] registerSilentHandoffContributions degraded:", error);
  }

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
    client.addScreen({
      id: MANUAL_HANDOFF_SCREEN_ID,
      title: "Fork 会话",
      Component: function ManualForkScreenWrapper(props: PluginScreenProps) {
        return (
          <ManualHandoffScreen
            {...props}
            scheduleForkComposerAttachment={forkAttachmentController.scheduleForkComposerAttachment}
          />
        );
      },
    }),
  );

  // 队列暂停时也要能在会话里看到交接结果，避免用户以为任务已经执行。
  cleanups.push(
    client.addTimelineRenderer({
      kind: "context-route-unconfirmed",
      version: 1,
      schema: z.object({}),
      Component: ({ theme }: PluginTimelineItemProps<unknown>) => (
        <Text accessibilityRole="alert" style={{ color: theme.colors.foreground, paddingVertical: 8 }}>
          未确认 Neon 接手。请先检查消息队列和最新回复，确认任务未执行后再发送“继续”。
        </Text>
      ),
    }),
  );

  cleanups.push(
    client.addTimelineRenderer({
      kind: HANDOFF_NOTICE_KIND,
      version: HANDOFF_NOTICE_VERSION,
      schema: handoffNoticeDataSchema,
      Component: function TimelineRow(props: PluginTimelineItemProps<unknown>) {
        return <HandoffNoticeRow {...props} client={client} silentHandoff={silentHandoffController} />;
      },
    }),
  );

  cleanups.push(
    client.addTimelineRenderer({
      kind: HANDOFF_PREVIOUS_REPLY_KIND,
      version: HANDOFF_PREVIOUS_REPLY_VERSION,
      schema: handoffPreviousReplyDataSchema,
      Component: function PreviousReplyRow(props: PluginTimelineItemProps<unknown>) {
        return <HandoffPreviousReplyRow {...props} />;
      },
    }),
  );

  cleanups.push(
    client.addTimelineRenderer({
      kind: MESSAGE_HANDOFF_ACTION_KIND,
      version: MESSAGE_HANDOFF_ACTION_VERSION,
      schema: messageHandoffActionDataSchema,
      Component: function MessageActionRow(props: PluginTimelineItemProps<unknown>) {
        return <MessageHandoffActionRow {...props} client={client} />;
      },
    }),
  );

  cleanups.push(
    client.addTimelineRenderer({
      kind: USAGE_LIMIT_NOTICE_KIND,
      version: USAGE_LIMIT_NOTICE_VERSION,
      schema: usageLimitNoticeDataSchema,
      Component: function UsageLimitRow(props: PluginTimelineItemProps<unknown>) {
        return <UsageLimitNoticeRow {...props} client={client} />;
      },
    }),
  );

  cleanups.push(
    client.addTimelineRenderer({
      kind: IN_PLACE_HANDOFF_NOTICE_KIND,
      version: IN_PLACE_HANDOFF_NOTICE_VERSION,
      schema: inPlaceHandoffNoticeDataSchema,
      Component: function InPlaceNoticeRow(props: PluginTimelineItemProps<unknown>) {
        return (
          <InPlaceHandoffNoticeRow
            {...props}
            client={client}
            silentHandoff={silentHandoffController}
          />
        );
      },
    }),
  );

  cleanups.push(
    client.addTimelineRenderer({
      kind: HANDOFF_PROMPT_KIND,
      version: HANDOFF_PROMPT_VERSION,
      schema: handoffPromptDataSchema,
      Component: function HandoffPromptRow(props: PluginTimelineItemProps<unknown>) {
        return <HandoffPromptFoldRow {...props} />;
      },
    }),
  );

  cleanups.push(
    client.addTimelineRenderer({
      kind: HOOK_EMPTY_TURN_NOTICE_KIND,
      version: HOOK_EMPTY_TURN_NOTICE_VERSION,
      schema: hookEmptyTurnNoticeDataSchema,
      Component: function HookEmptyTurnRow(props: PluginTimelineItemProps<unknown>) {
        return <HookEmptyTurnNoticeRow {...props} silentHandoff={silentHandoffController} />;
      },
    }),
  );

  // fail-open 注册自动 Handoff / Context Route 大串 Prompt 折叠变换器，旧版宿主不支持时仅降级告警不中断其余注册。
  if (typeof client.addTimelineTransformer === "function") {
    try {
      const cleanup = client.addTimelineTransformer(createHandoffPromptTransformer());
      if (typeof cleanup === "function") cleanups.push(cleanup);
    } catch (error) {
      console.warn("[context-handoff] addTimelineTransformer(handoffPromptFold) degraded:", error);
    }
    try {
      const cleanup = client.addTimelineTransformer(createHookEmptyTurnNoticeTransformer());
      if (typeof cleanup === "function") cleanups.push(cleanup);
    } catch (error) {
      console.warn(
        "[context-handoff] addTimelineTransformer(hookEmptyTurnNoticeFilter) degraded:",
        error,
      );
    }
  }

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

  cleanups.push(
    client.addCommandCenterItem({
      id: "context-handoff-manual",
      title: "Fork 会话",
      icon: "GitFork",
      keywords: ["fork", "branch", "handoff", "分叉", "context", "manual", "switch"],
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: MANUAL_HANDOFF_SCREEN_ID });
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "context-handoff-manual-agent",
      title: "Fork 当前会话",
      icon: "GitFork",
      keywords: ["fork", "branch", "handoff", "分叉", "agent", "context"],
      context: "agent",
      onSelect({ agent, openScreen }) {
        openScreen({
          screenId: MANUAL_HANDOFF_SCREEN_ID,
          params: {
            sourceAgentId: agent.id,
            workspaceId: agent.workspaceId,
          },
        });
      },
    }),
  );

  if (typeof client.addAttachmentSource === "function") {
    try {
      const cleanup = client.addAttachmentSource(forkContextAttachmentSource);
      if (typeof cleanup === "function") cleanups.push(cleanup);
    } catch (error) {
      console.warn("[context-handoff] addAttachmentSource(forkContext) degraded:", error);
    }
  }

  try {
    cleanups.push(registerManualHandoffHeaderButtons(client));
  } catch (error) {
    console.warn("[context-handoff] registerManualHandoffHeaderButtons degraded:", error);
  }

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

  try {
    // 外层兜底保护：纯本地输入建议第一期（复用插件根级 Fork 附件调度器）
    cleanups.push(
      registerInputSuggestionContributions(client, { forkAttachmentController }),
    );
  } catch (error) {
    console.warn("[context-handoff] registerInputSuggestionContributions degraded:", error);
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
