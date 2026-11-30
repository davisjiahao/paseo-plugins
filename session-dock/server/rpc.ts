import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  getHudStateRpc,
  refreshSummaryRpc,
  triggerSteerRpc,
  type SubagentSummaryState,
} from "../shared/rpc";
import { resolveParentAgentId } from "../shared/subagents";
import {
  assertEligibleSummaryOrManualSteerAgent,
  isAgentSnapshotBaseEligible,
  type AutoSteerAgentSnapshotLike,
  type AutoSteerController,
  type AutoSteerPaseoLike,
} from "./auto-steer";
import type { SessionSummarizer } from "./summarizer";

export interface SessionDockRpcDeps {
  autoSteer: AutoSteerController;
  summarizer: SessionSummarizer;
  onPaseoObserved?: (paseo: AutoSteerPaseoLike, agentId?: string) => void;
  // 原因：允许注入服务端已知活跃 agentId 集合；业务背景：在测试或最小 Paseo 桩未提供 agents.list 时仍能聚合子 Agent 摘要；影响范围：getHudStateRpc。
  getTrackedAgentIds?: () => Iterable<string>;
}

// 原因：为主会话采集所有未归档直属合格子 Agent 的摘要与运行态；业务背景：一次 get-hud-state 请求返回完整主+子摘要视图；影响范围：getHudStateRpc。
async function collectSubagentSummaries(
  paseo: AutoSteerPaseoLike,
  mainAgentId: string,
  deps: SessionDockRpcDeps,
): Promise<Record<string, SubagentSummaryState>> {
  const summaries: Record<string, SubagentSummaryState> = {};
  const seenIds = new Set<string>([mainAgentId]);

  if (typeof paseo.agents.list === "function") {
    try {
      const listed = await paseo.agents.list();
      for (const row of listed?.entries ?? []) {
        const snap = "agent" in row && row.agent ? row.agent : (row as AutoSteerAgentSnapshotLike);
        if (!snap?.id || seenIds.has(snap.id)) continue;
        seenIds.add(snap.id);
        if (resolveParentAgentId(snap) !== mainAgentId) continue;
        if (!isAgentSnapshotBaseEligible(snap)) continue;
        summaries[snap.id] = {
          agentId: snap.id,
          summary: deps.summarizer.getSummary(snap.id),
          summaryRunning: deps.summarizer.isRunning(snap.id),
        };
      }
    } catch {
      // 列举失败时回退到服务端已跟踪会话集合
    }
  }

  const fallbackIds = new Set<string>([
    ...(deps.getTrackedAgentIds?.() ?? []),
    ...deps.summarizer.getTrackedAgentIds(),
  ]);
  for (const candId of fallbackIds) {
    if (!candId || seenIds.has(candId)) continue;
    seenIds.add(candId);
    const childEligible = await assertEligibleSummaryOrManualSteerAgent(paseo, candId);
    if (!childEligible.ok) continue;
    if (resolveParentAgentId(childEligible.agent) !== mainAgentId) continue;
    summaries[candId] = {
      agentId: candId,
      summary: deps.summarizer.getSummary(candId),
      summaryRunning: deps.summarizer.isRunning(candId),
    };
  }

  return summaries;
}

/**
 * 在 Paseo 服务端插件上下文中注册 `session-dock` 的 3 条核心 RPC 处理器，
 * 统一复用 `assertEligibleSummaryOrManualSteerAgent` 与各条契约的 Zod 输出结构。
 */
export function registerSessionDockRpcs(
  server: PluginServerContext,
  deps: SessionDockRpcDeps,
): void {
  // 原因：注册 session-dock.get-hud-state RPC，放行合格主会话与直属子 Agent，主会话额外聚合 subagentSummaries；业务背景：CONTRACT-SD001-02 及阶段 A 子任务监控；影响范围：服务端 RPC。
  server.handle(getHudStateRpc, async (input, context) => {
    const paseo = context.paseo as unknown as AutoSteerPaseoLike;
    deps.onPaseoObserved?.(paseo);

    const eligible = await assertEligibleSummaryOrManualSteerAgent(paseo, input.agentId);
    if (!eligible.ok) {
      return {
        ok: false as const,
        code: "INVALID_TARGET" as const,
        message: eligible.message,
        state: null,
      };
    }

    deps.onPaseoObserved?.(paseo, input.agentId);
    // 原因：透传目标会话当前活跃 turnId 获取自动 Steer 计数，且仅顶层主会话额外聚合直属子 Agent 摘要；业务背景：隔离旧回合计数并避免子会话查询嵌套展开 subagentSummaries；影响范围：getHudStateRpc 返回载荷。
    const autoSteer = await deps.autoSteer.getAutoSteerInfo(
      input.agentId,
      eligible.agent.activeTurn?.turnId ?? null,
    );

    const isMainAgent = resolveParentAgentId(eligible.agent) === null;
    const subagentSummaries = isMainAgent
      ? await collectSubagentSummaries(paseo, input.agentId, deps)
      : undefined;

    return {
      ok: true as const,
      code: "OK" as const,
      message: "ok",
      state: {
        agentId: input.agentId,
        summary: deps.summarizer.getSummary(input.agentId),
        summaryRunning: deps.summarizer.isRunning(input.agentId),
        autoSteer,
        ...(subagentSummaries !== undefined ? { subagentSummaries } : {}),
      },
    };
  });

  // 原因：注册 session-dock.trigger-steer RPC，作为全部手动 Steer（含合格子 Agent）的唯一服务端复核发送通道；业务背景：CONTRACT-SD001-03；影响范围：服务端 RPC。
  server.handle(triggerSteerRpc, async (input, context) => {
    const paseo = context.paseo as unknown as AutoSteerPaseoLike;
    deps.onPaseoObserved?.(paseo);
    const result = await deps.autoSteer.triggerManualSteer(paseo, input);
    if (result.code !== "INVALID_TARGET") {
      deps.onPaseoObserved?.(paseo, input.agentId);
    }
    return result;
  });

  // 原因：注册 session-dock.refresh-summary RPC，放行合格主会话与直属子 Agent 并按 5 分支契约节流；业务背景：CONTRACT-SD001-03；影响范围：服务端 RPC。
  server.handle(refreshSummaryRpc, async (input, context) => {
    const paseo = context.paseo as unknown as AutoSteerPaseoLike;
    deps.onPaseoObserved?.(paseo);
    const result = await deps.summarizer.handleRefreshSummaryRpc(paseo, input.agentId, deps.autoSteer);
    if (result.code !== "INVALID_TARGET") {
      deps.onPaseoObserved?.(paseo, input.agentId);
    }
    return result;
  });
}
