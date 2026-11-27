import type {
  PluginButtonIconProps,
  PluginButtonRegistration,
  PluginClientContext,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import {
  clearTrackedAgents,
  removeTrackedAgent,
  upsertTrackedAgent,
} from "./client/agent-store";
import { SubagentResultCard, SubagentTaskCard } from "./client/timeline-cards";
import {
  navigateToSubagent,
  syncSubagentDock,
  unmountSubagentDock,
  type TimerHandle,
} from "./client/web";
import {
  getSubagentDockList,
  isEligibleDockParent,
  type SubagentSnapshotLike,
} from "./shared/subagents";
import {
  SUBAGENT_RESULT_KIND,
  SUBAGENT_RESULT_VERSION,
  SUBAGENT_TASK_KIND,
  SUBAGENT_TASK_VERSION,
  subagentResultDataSchema,
  subagentTaskDataSchema,
} from "./shared/timeline";

const COMPOSER_PILL_ID = "subagent-dock";
const AGENT_PAGE_SIZE = 200;

type AgentId = string;
type AgentSubscriptionHandle = { release(): unknown };
type ListenerFn = () => void;

/**
 * Paseo 客户端插件入口：
 * 1) 订阅宿主 Agent 列表变更，为非归档非后台 Agent 注册 Composer 胶囊并驱动 ComposerDock 上方的常驻子 Agent 面板；
 * 2) 注册时间线自定义卡片渲染器，展示子 Agent 派发与结束汇报。
 */
export default function contribute(client: PluginClientContext) {
  let disposed = false;
  const agentsById = new Map<AgentId, SubagentSnapshotLike>();
  const collapsedByParentId = new Map<AgentId, boolean>();
  const pillsByParentId = new Map<AgentId, PluginButtonRegistration>();
  const archivingIds = new Set<AgentId>();
  const listeners = new Set<ListenerFn>();

  let agentSubscription: AgentSubscriptionHandle | null = null;
  let unsubscribeAgentUpdates: (() => void) | null = null;
  let elapsedTimer: TimerHandle | null = null;
  let activePlatform: "ios" | "android" | "web" = "web";

  function notifyListeners(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function syncElapsedTicker(): void {
    const hasActiveSubagent =
      !disposed &&
      listeners.size > 0 &&
      Array.from(agentsById.values()).some(
        (agent) =>
          !agent.archivedAt &&
          !agent.background &&
          Boolean(agent.parentAgentId || agent.labels?.["paseo.parent-agent-id"]) &&
          (agent.status === "running" || agent.status === "initializing"),
      );

    if (hasActiveSubagent && !elapsedTimer) {
      elapsedTimer = setInterval(() => {
        if (disposed || listeners.size === 0) {
          if (elapsedTimer) {
            clearInterval(elapsedTimer);
            elapsedTimer = null;
          }
          return;
        }
        notifyListeners();
      }, 1000);
    } else if (!hasActiveSubagent && elapsedTimer) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
  }

  function toggleCollapsed(parentAgentId: string): void {
    const nextCollapsed = !(collapsedByParentId.get(parentAgentId) ?? false);
    collapsedByParentId.set(parentAgentId, nextCollapsed);
    reconcilePills();
  }

  async function archiveSubagent(
    subagent: SubagentSnapshotLike,
    onError: (message: string) => void,
  ) {
    if (archivingIds.has(subagent.id)) return;
    archivingIds.add(subagent.id);
    notifyListeners();
    try {
      await client.paseo.agents.ref(subagent.id).archive();
      // 归档成功后先乐观移除，随后由 agent_update 保持最终一致。
      agentsById.delete(subagent.id);
      reconcilePills();
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      archivingIds.delete(subagent.id);
      notifyListeners();
    }
  }

  /**
   * 胶囊图标组件：负责在对应 Agent 的 Composer 激活挂载时同步 Web 常驻 Dock，
   * 并在切换会话、折叠或无子 Agent 时按 parentAgentId 独立清理或隐藏。
   */
  function DockControllerIcon(props: PluginButtonIconProps) {
    const toast = useToast();
    const anchorRef = useRef(null as unknown);
    const [, setTick] = useState(0);
    const agentId = props.context === "agent" ? props.agentId : "";
    const platform = props.layout.platform;
    activePlatform = platform;

    useEffect(() => {
      function handleStoreChange(): void {
        setTick((value) => value + 1);
      }
      listeners.add(handleStoreChange);
      syncElapsedTicker();
      return () => {
        listeners.delete(handleStoreChange);
        syncElapsedTicker();
      };
    }, []);

    const subagents = agentId
      ? getSubagentDockList(Array.from(agentsById.values()), agentId)
      : [];
    const collapsed = agentId ? (collapsedByParentId.get(agentId) ?? false) : true;

    useEffect(() => {
      if (!agentId) return;
      syncSubagentDock({
        platform,
        anchorEl: anchorRef.current,
        parentAgentId: agentId,
        visible: !collapsed && subagents.length > 0,
        subagents,
        archivingIds,
        theme: props.theme,
        onToggleCollapse: () => toggleCollapsed(agentId),
        onSelectSubagent: (child) => {
          navigateToSubagent(platform, client.paseo, {
            serverId: props.host.id,
            agentId: child.id,
            workspaceId: child.workspaceId ?? props.workspaceId,
          });
        },
        onArchiveSubagent: (child) =>
          archiveSubagent(child, (message) => toast.error(`归档失败: ${message}`)),
      });
    });

    useEffect(() => {
      return () => {
        if (agentId) {
          unmountSubagentDock(platform, agentId);
        }
      };
    }, [platform, agentId]);

    return (
      <View
        ref={(node) => {
          anchorRef.current = node;
        }}
        style={{ flexDirection: "row", alignItems: "center" }}
      >
        <Icon name="GitBranch" size={props.size} color={props.color} />
      </View>
    );
  }

  function reconcilePills(): void {
    if (disposed) return;
    const allAgents = Array.from(agentsById.values());

    // 先移除已归档、转后台或被删除的父 Agent 胶囊。
    for (const [parentId, registration] of pillsByParentId.entries()) {
      const parent = agentsById.get(parentId);
      if (!parent || !isEligibleDockParent(parent)) {
        registration.remove();
        pillsByParentId.delete(parentId);
      }
    }

    for (const agent of allAgents) {
      if (!isEligibleDockParent(agent)) continue;
      const workspaceId = agent.workspaceId?.trim();
      if (!workspaceId) continue;

      const subagents = getSubagentDockList(allAgents, agent.id);
      const hasChildren = subagents.length > 0;
      const collapsed = collapsedByParentId.get(agent.id) ?? false;
      const activeCount = subagents.filter(
        (item) => item.status === "running" || item.status === "initializing",
      ).length;
      const label = hasChildren
        ? activeCount > 0
          ? `${activeCount} 个运行中`
          : `${subagents.length} 个子 Agent`
        : undefined;
      const title = hasChildren
        ? collapsed
          ? `展开子 Agent (${subagents.length})`
          : `收起子 Agent (${subagents.length})`
        : "子 Agent";

      const existing = pillsByParentId.get(agent.id);
      if (existing) {
        existing.update({
          title,
          label,
          visible: hasChildren,
        });
      } else {
        const registration = client.addComposerPill({
          id: COMPOSER_PILL_ID,
          workspaceId,
          agentId: agent.id,
          button: {
            title,
            label,
            visible: hasChildren,
            icon: DockControllerIcon,
            behavior: {
              kind: "action",
              onPress() {
                toggleCollapsed(agent.id);
              },
            },
          },
        });
        pillsByParentId.set(agent.id, registration);
      }
    }

    syncElapsedTicker();
    notifyListeners();
  }

  async function startAgentSync() {
    try {
      unsubscribeAgentUpdates = client.paseo.agents.subscribe((update) => {
        if (disposed) return;
        if (update.kind === "upsert") {
          agentsById.set(update.agent.id, update.agent);
          upsertTrackedAgent(update.agent);
        } else if (update.kind === "remove") {
          agentsById.delete(update.agentId);
          removeTrackedAgent(update.agentId);
        }
        reconcilePills();
      });

      const firstPage = await client.paseo.agents.list({
        subscribe: {},
        includeBackground: false,
        filter: {
          includeArchived: false,
          includeBackground: false,
        },
        page: { limit: AGENT_PAGE_SIZE },
      });

      if (disposed) {
        void firstPage.subscription.release();
        return;
      }

      agentSubscription = firstPage.subscription;
      for (const entry of firstPage.entries) {
        agentsById.set(entry.agent.id, entry.agent);
        upsertTrackedAgent(entry.agent);
      }

      let cursor = firstPage.pageInfo.hasMore ? firstPage.pageInfo.nextCursor : null;
      while (cursor && !disposed) {
        const nextPage = await client.paseo.agents.list({
          includeBackground: false,
          filter: {
            includeArchived: false,
            includeBackground: false,
          },
          page: { limit: AGENT_PAGE_SIZE, cursor },
        });
        for (const entry of nextPage.entries) {
          agentsById.set(entry.agent.id, entry.agent);
          upsertTrackedAgent(entry.agent);
        }
        cursor = nextPage.pageInfo.hasMore ? nextPage.pageInfo.nextCursor : null;
      }

      reconcilePills();
    } catch (error) {
      console.warn("[subagent-dock] Failed to initialize agent sync", error);
    }
  }

  const cleanupTaskRenderer = client.addTimelineRenderer({
    kind: SUBAGENT_TASK_KIND,
    version: SUBAGENT_TASK_VERSION,
    schema: subagentTaskDataSchema,
    Component: function TimelineTaskCard(props: PluginTimelineItemProps) {
      return <SubagentTaskCard {...props} />;
    },
  });

  const cleanupResultRenderer = client.addTimelineRenderer({
    kind: SUBAGENT_RESULT_KIND,
    version: SUBAGENT_RESULT_VERSION,
    schema: subagentResultDataSchema,
    Component: function TimelineResultCard(props: PluginTimelineItemProps) {
      return <SubagentResultCard {...props} />;
    },
  });

  void startAgentSync();

  return () => {
    disposed = true;
    if (elapsedTimer) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
    cleanupTaskRenderer();
    cleanupResultRenderer();
    unmountSubagentDock(activePlatform);
    unsubscribeAgentUpdates?.();
    unsubscribeAgentUpdates = null;
    const sub = agentSubscription;
    agentSubscription = null;
    if (sub) {
      void sub.release();
    }
    for (const registration of pillsByParentId.values()) {
      registration.remove();
    }
    pillsByParentId.clear();
    listeners.clear();
    clearTrackedAgents();
  };
}
