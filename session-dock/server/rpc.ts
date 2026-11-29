import type { PluginServerContext } from "@getpaseo/plugin/server";
import { getHudStateRpc, refreshSummaryRpc, triggerSteerRpc } from "../shared/rpc";
import {
  assertEligibleMainAgent,
  type AutoSteerController,
  type AutoSteerPaseoLike,
} from "./auto-steer";
import type { SessionSummarizer } from "./summarizer";

export interface SessionDockRpcDeps {
  autoSteer: AutoSteerController;
  summarizer: SessionSummarizer;
  onPaseoObserved?: (paseo: AutoSteerPaseoLike, agentId?: string) => void;
}

/**
 * 在 Paseo 服务端插件上下文中注册 `session-dock` 的 3 条核心 RPC 处理器，
 * 统一复用 `assertEligibleMainAgent` 与各条契约的 Zod 输出结构。
 */
export function registerSessionDockRpcs(
  server: PluginServerContext,
  deps: SessionDockRpcDeps,
): void {
  // 原因：注册 session-dock.get-hud-state RPC，聚合当前摘要、运行态与自动 Steer 计数返回客户端；业务背景：CONTRACT-SD001-02；影响范围：服务端 RPC。
  server.handle(getHudStateRpc, async (input, context) => {
    const paseo = context.paseo as unknown as AutoSteerPaseoLike;
    deps.onPaseoObserved?.(paseo);

    const eligible = await assertEligibleMainAgent(paseo, input.agentId);
    if (!eligible.ok) {
      return {
        ok: false as const,
        code: "INVALID_TARGET" as const,
        message: eligible.message,
        state: null,
      };
    }

    deps.onPaseoObserved?.(paseo, input.agentId);
    const autoSteer = await deps.autoSteer.getAutoSteerInfo(
      input.agentId,
      eligible.agent.activeTurn?.turnId ?? null,
    );

    return {
      ok: true as const,
      code: "OK" as const,
      message: "ok",
      state: {
        agentId: input.agentId,
        summary: deps.summarizer.getSummary(input.agentId),
        summaryRunning: deps.summarizer.isRunning(input.agentId),
        autoSteer,
      },
    };
  });

  // 原因：注册 session-dock.trigger-steer RPC，作为全部手动 Steer 的唯一服务端复核发送通道；业务背景：CONTRACT-SD001-03；影响范围：服务端 RPC。
  server.handle(triggerSteerRpc, async (input, context) => {
    const paseo = context.paseo as unknown as AutoSteerPaseoLike;
    deps.onPaseoObserved?.(paseo, input.agentId);
    return deps.autoSteer.triggerManualSteer(paseo, input);
  });

  // 原因：注册 session-dock.refresh-summary RPC，按 5 分支契约校验、节流并触发小模型进度摘要；业务背景：CONTRACT-SD001-03；影响范围：服务端 RPC。
  server.handle(refreshSummaryRpc, async (input, context) => {
    const paseo = context.paseo as unknown as AutoSteerPaseoLike;
    deps.onPaseoObserved?.(paseo, input.agentId);
    return deps.summarizer.handleRefreshSummaryRpc(paseo, input.agentId, deps.autoSteer);
  });
}
