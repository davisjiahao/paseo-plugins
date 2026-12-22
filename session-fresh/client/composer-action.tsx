import {
  type PluginClientContext,
  useComposer,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import { Action, useToast } from "@getpaseo/plugin/client/ui";
import { splitSessionRpc } from "../shared/rpc.ts";
import { DEFAULT_SETTINGS, sessionFreshSettings } from "../shared/settings.ts";
import { focusCreatedAgent } from "./pill.tsx";

/**
 * 输入框控制项：仅在已有会话中提供「转新会话发」快捷操作，
 * 一键将当前草稿（加可选上一轮精简结论）投递至清爽新会话。
 */
export function makeComposerSplitItem(client: PluginClientContext) {
  return function ComposerSplitAction() {
    const composer = useComposer();
    const splitSession = useRpc(splitSessionRpc);
    const toast = useToast();
    const settingsState = useSettings(sessionFreshSettings);
    const settings = settingsState.status === "ready" ? settingsState.values : DEFAULT_SETTINGS;

    if (composer.context !== "agent" || !settings.enabled) {
      return null;
    }

    return (
      <Action
        title="转新会话发"
        icon="MessageSquarePlus"
        onPress={async () => {
          const draft = composer.prompt.trim();
          // 通过 focused composer 关联的活跃会话定位源 agentId。
          const page = await client.paseo.agents.list({ filter: {}, page: { limit: 50 } });
          const focused = page.entries.find((entry) => {
            const c = client.composers({ agentId: entry.agent.id })[0];
            return c === composer;
          });
          if (!focused) {
            toast.show("请使用输入框上方胶囊或 /fresh 命令开新会话", { variant: "info" });
            return;
          }
          const res = await splitSession({
            sourceAgentId: focused.agent.id,
            draftPrompt: draft,
            includeSummary: settings.includeSummaryByDefault,
            archiveSource: settings.archiveSourceByDefault,
          });
          if (draft) {
            composer.setPrompt("");
          }
          toast.show(`已转入新会话：${res.title}`, { variant: "success" });
          await focusCreatedAgent(client, res.newAgentId);
        }}
      />
    );
  };
}
