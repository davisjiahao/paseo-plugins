import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  handleAgentCreateAfter,
  handleAgentTurnAfter,
  handleAgentTurnBefore,
  type PaseoServerLike,
} from "./server/hooks";
import { SubagentDockStateStore } from "./server/state";

/**
 * Paseo 服务端插件入口：
 * 监听子 Agent 创建与回合结束事件，向父会话时间线写入防重、脱敏的派发与完成汇报卡片。
 */
export default function contribute(server: PluginServerContext) {
  const store = new SubagentDockStateStore();
  const turnStartTimes = new Map<string, number>();

  const removeCreateHook = server.addHook("agent.create.after", async (payload, { paseo }) => {
    try {
      await handleAgentCreateAfter(
        { store, turnStartTimes },
        payload,
        paseo as unknown as PaseoServerLike,
      );
    } catch (error) {
      console.warn("[subagent-dock] 处理 agent.create.after 失败:", error);
    }
  });

  const removeTurnBeforeHook = server.addHook("agent.turn.before", async (payload) => {
    try {
      handleAgentTurnBefore({ store, turnStartTimes }, payload);
    } catch (error) {
      console.warn("[subagent-dock] 处理 agent.turn.before 失败:", error);
    }
  });

  const removeTurnAfterHook = server.addHook("agent.turn.after", async (payload, { paseo }) => {
    try {
      await handleAgentTurnAfter(
        { store, turnStartTimes },
        payload,
        paseo as unknown as PaseoServerLike,
      );
    } catch (error) {
      console.warn("[subagent-dock] 处理 agent.turn.after 失败:", error);
    }
  });

  return () => {
    removeCreateHook();
    removeTurnBeforeHook();
    removeTurnAfterHook();
    turnStartTimes.clear();
  };
}
