import type {
  PluginButtonRegistration,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import {
  bindSessionRpc,
  focusMatterAckRpc,
  getLabStateRpc,
  ingestSyntheticEventRpc,
  setLabEnabledRpc,
  watchConfigureAuthRpc,
  watchDeliverBriefingCardRpc,
  watchRevokeAuthRpc,
} from "./shared/contracts";
import {
  AssistantLabPopover,
  AssistantLabSettingsScreen,
} from "./client/lab-controls";
import { MatterTimelineCard } from "./client/matter-card";
import { WatchTimelineCard } from "./client/watch-card";
import {
  createWatchTimelineRendererSpec,
  watchNavigationBridge,
} from "./client/watch-card-model";
import {
  createTimelineRendererSpec,
  notificationFocusStore,
} from "./client/notification-focus";

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];

  // 1) 注册原生时间线自渲染卡片（不依赖 GenUI，直接融入原生对话流）
  cleanups.push(
    client.addTimelineRenderer(createTimelineRendererSpec(MatterTimelineCard)),
  );
  cleanups.push(
    client.addTimelineRenderer(createWatchTimelineRendererSpec(WatchTimelineCard)),
  );

  // 2) 注册通知点击精准导航：返回目标会话并仅对 hostId + agentId + cardId 对应卡片执行单次定位高亮
  if (typeof client.onNotificationOpen === "function") {
    cleanups.push(
      client.onNotificationOpen(async ({ event, navigation, rpc }) => {
        watchNavigationBridge.set(navigation);
        const data = event.data;
        const agentId = typeof data?.agentId === "string" ? data.agentId : "";
        const hostId = typeof data?.hostId === "string" ? data.hostId : "";
        const matterId = typeof data?.matterId === "string" ? data.matterId : "";
        const cardId = typeof data?.cardId === "string" ? data.cardId : "";
        const evidenceVersion =
          typeof data?.evidenceVersion === "number" ? data.evidenceVersion : 1;

        if (!agentId) return;

        const { focusId, clientSeq, openedAt } = notificationFocusStore.nextClick();
        if (hostId && cardId) {
          notificationFocusStore.set({
            focusId,
            clientSeq,
            hostId,
            agentId,
            matterId,
            cardId,
            evidenceVersion,
            openedAt,
            consumed: false,
          });
        }

        navigation.openAgent({ agentId });

        if (matterId && cardId) {
          await rpc(focusMatterAckRpc, {
            focusId,
            clientSeq,
            openedAt,
            hostId: hostId || undefined,
            agentId,
            matterId,
            cardId,
            evidenceVersion,
          }).catch(() => undefined);
        }
      }),
    );
  }

  // 3) 注册 Settings -> Plugins -> 余光 P0 实验
  cleanups.push(
    client.addSettingsScreen({
      id: "assistant-lab",
      title: "余光 P0 实验",
      icon: "Sparkles",
      Component: AssistantLabSettingsScreen,
    }),
  );

  // 4) 为每个非归档原生会话挂载轻量底部胶囊「余光实验」（仅打开绑定与合成事件弹窗，绝不造新主页或聊天壳）
  const pillsByAgentId = new Map<string, PluginButtonRegistration>();
  let disposed = false;

  const syncPillForAgent = (agent: {
    readonly id: string;
    readonly workspaceId?: string | null;
    readonly archivedAt?: string | null;
    readonly background?: boolean | null;
  }) => {
    if (disposed) return;
    const workspaceId = agent.workspaceId?.trim();
    if (!workspaceId || agent.archivedAt || agent.background) {
      const existing = pillsByAgentId.get(agent.id);
      if (existing) {
        existing.remove();
        pillsByAgentId.delete(agent.id);
      }
      return;
    }
    if (pillsByAgentId.has(agent.id)) return;
    const reg = client.addComposerPill({
      id: "yuguang-lab-control",
      workspaceId,
      agentId: agent.id,
      button: {
        title: "余光 P0 实验",
        label: "余光实验",
        icon: "Sparkles",
        behavior: {
          kind: "popover",
          Content: AssistantLabPopover,
        },
      },
    });
    pillsByAgentId.set(agent.id, reg);
  };

  const unsubAgents = client.paseo.agents.subscribe((update) => {
    if (disposed) return;
    if (update.kind === "upsert") {
      syncPillForAgent(update.agent);
    } else if (update.kind === "remove") {
      const existing = pillsByAgentId.get(update.agentId);
      if (existing) {
        existing.remove();
        pillsByAgentId.delete(update.agentId);
      }
    }
  });
  void client.paseo.agents
    .list({ page: { limit: 100 } })
    .then((res) => {
      if (disposed) return;
      for (const entry of res.entries) {
        syncPillForAgent(entry.agent);
      }
    })
    .catch(() => undefined);

  cleanups.push(() => {
    disposed = true;
    unsubAgents();
    for (const reg of pillsByAgentId.values()) {
      reg.remove();
    }
    pillsByAgentId.clear();
  });

  // 5) 原生会话斜杠命令：不向模型发消息，纯本地插件 RPC 控制（与底部胶囊共享服务端权威 hostId）
  cleanups.push(
    client.addSlashCommand({
      name: "yuguang-bind",
      description: "显式开启余光 P0 实验并绑定当前隔离会话（不发送模型消息）",
      argumentHint: "",
      context: "agent",
      async onSubmit({ rpc, agent, workspace }) {
        await rpc(setLabEnabledRpc, { enabled: true });
        await rpc(bindSessionRpc, {
          agentId: agent.id,
          workspaceId: workspace.id,
          agentTitle: agent.title ?? "",
          provider: agent.provider ?? "unknown",
        });
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "yuguang-trigger",
      description: "向已绑定隔离会话后台投递本地合成事件卡片（v1 / v2 / missing）",
      argumentHint: "[v1|v2|missing]",
      context: "agent",
      async onSubmit({ args, rpc }) {
        const token = args.trim().toLowerCase();
        const eventType =
          token === "v2" || token === "v1.9"
            ? "release_v1_9_includes_42"
            : token === "missing"
              ? "missing_evidence_sample"
              : "initial_feedback_mismatch";
        await rpc(ingestSyntheticEventRpc, { eventType });
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "yuguang-status",
      description: "打开余光 P0 实验设置与审计状态",
      argumentHint: "",
      context: "agent",
      async onSubmit({ rpc, openSettings }) {
        await rpc(getLabStateRpc, {});
        openSettings("assistant-lab");
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "yuguang-watch",
      description: "并行会话看护（隔离）：on / off / brief（不发送模型消息，默认关闭）",
      argumentHint: "[on|off|brief]",
      context: "agent",
      async onSubmit({ args, rpc, agent, workspace }) {
        const cmd = args.trim().toLowerCase();
        if (cmd === "off") {
          await rpc(watchRevokeAuthRpc, {});
          return;
        }
        if (cmd === "on") {
          await rpc(watchConfigureAuthRpc, {
            enabled: true,
            assistantAgentId: agent.id,
            assistantWorkspaceId: workspace.id,
            coordinationChannelMode: "none",
          });
          return;
        }
        await rpc(watchDeliverBriefingCardRpc, {
          agentId: agent.id,
          workspaceId: workspace.id,
        });
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "yuguang-open-settings",
      title: "余光 P0 实验：打开隔离实验设置",
      icon: "Sparkles",
      keywords: ["yuguang", "assistant", "lab", "余光"],
      context: "global",
      onSelect({ openSettings }) {
        openSettings("assistant-lab");
      },
    }),
  );

  return () => {
    for (const stop of cleanups.reverse()) {
      try {
        stop();
      } catch {
        // 忽略清理异常
      }
    }
    notificationFocusStore.set(null);
    watchNavigationBridge.set(null);
  };
}
