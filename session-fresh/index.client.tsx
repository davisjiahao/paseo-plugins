import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { makeComposerSplitItem } from "./client/composer-action.tsx";
import { focusCreatedAgent, registerFreshPills } from "./client/pill.tsx";
import { SettingsScreen } from "./client/settings-screen.tsx";
import { FreshTipRow } from "./client/timeline-tip.tsx";
import { splitSessionRpc } from "./shared/rpc.ts";
import { FRESH_TIP_KIND, FRESH_TIP_VERSION, freshTipDataSchema } from "./shared/timeline.ts";

/**
 * Session Fresh 客户端插件入口：
 * 1. 输入框上方实时胶囊提醒（ComposerPill）+ Popover 一键带草稿转新会话；
 * 2. 输入框控制项（ComposerItem）「转新会话发」；
 * 3. `/fresh [新问题]` 斜杠命令；
 * 4. 时间线末尾紧凑提示卡渲染器；
 * 5. Settings > Plugins > Session Fresh 设置页。
 */
export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void | Promise<void>> = [];

  cleanups.push(
    client.addSettingsScreen({
      id: "session-fresh",
      title: "Session Fresh",
      icon: "Sparkles",
      Component: SettingsScreen,
    }),
  );

  cleanups.push(
    client.addComposerItem({
      id: "session-fresh-split",
      Component: makeComposerSplitItem(client),
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "fresh",
      description: "带上一轮精简结论开新会话并发送新问题",
      argumentHint: "[新问题（可留空）]",
      context: "agent",
      async onSubmit({ agent, args }) {
        const res = await client.rpc(splitSessionRpc, {
          sourceAgentId: agent.id,
          draftPrompt: args.trim(),
        });
        await focusCreatedAgent(client, res.newAgentId);
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "session-fresh-split-cmd",
      title: "Session Fresh: 带结论开新会话",
      icon: "MessageSquarePlus",
      keywords: ["fresh", "split", "new session", "cache", "新会话"],
      context: "agent",
      async onSelect({ agent }) {
        const composer = client.composers({ agentId: agent.id })[0];
        const draft = (composer?.prompt ?? "").trim();
        const res = await client.rpc(splitSessionRpc, {
          sourceAgentId: agent.id,
          draftPrompt: draft,
        });
        if (draft && composer) composer.setPrompt("");
        await focusCreatedAgent(client, res.newAgentId);
      },
    }),
  );

  cleanups.push(
    client.addTimelineRenderer({
      kind: FRESH_TIP_KIND,
      version: FRESH_TIP_VERSION,
      schema: freshTipDataSchema,
      Component: function TimelineFreshTip(props: PluginTimelineItemProps<unknown>) {
        return <FreshTipRow {...props} client={client} />;
      },
    }),
  );

  cleanups.push(registerFreshPills(client));

  return async () => {
    for (const cleanup of cleanups) {
      await cleanup();
    }
  };
}
