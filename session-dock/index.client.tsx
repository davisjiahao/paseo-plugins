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
import { SessionDockSettingsScreen } from "./client/settings-screen";
import { SubagentResultCard, SubagentTaskCard } from "./client/timeline-cards";
import { SessionTimelineMonitor } from "./client/timeline-monitor";
import {
  reconcileDockUiState,
  readDockUiState,
  toggleDockUiState,
  writeDockUiState,
} from "./client/ui-state";
import {
  isWebEnvironment,
  navigateToSubagent,
  syncSubagentDock,
  unmountSubagentDock,
  type TimerHandle,
} from "./client/web";
import {
  getSubagentDockList,
  isEligibleDockParent,
  resolveParentAgentId,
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

// 原因：将底部胶囊 ID 切换为 session-dock，统一承载主会话状态监控与子 Agent 列表；业务背景：03 §2.2；影响范围：Composer Pill 注册。
const COMPOSER_PILL_ID = "session-dock";
const SETTINGS_SCREEN_ID = "session-dock-settings";
const AGENT_PAGE_SIZE = 200;

type AgentId = string;
type AgentSubscriptionHandle = { release(): unknown };
type ListenerFn = () => void;

/**
 * Paseo 客户端插件入口：
 * 1) 订阅宿主 Agent 列表并管理当前打开主会话的 `SessionTimelineMonitor`（5s 规则评估 + 远端摘要/Steer 状态）；
 * 2) 按 `pillVisible`（合格顶层主会话恒显）与 `cardExpanded`（3 级优先级 + `localStorage`）驱动唯一单卡片 `.sd-card`；
 * 3) 注册 `Session Dock` 插件设置页与时间线子 Agent 派发/结果卡片渲染器。
 */
export default function contribute(client: PluginClientContext) {
  let disposed = false;
  const agentsById = new Map<AgentId, SubagentSnapshotLike>();
  const pillsByParentId = new Map<AgentId, PluginButtonRegistration>();
  const archivingIds = new Set<AgentId>();
  const listeners = new Set<ListenerFn>();

  let agentSubscription: AgentSubscriptionHandle | null = null;
  let unsubscribeAgentUpdates: (() => void) | null = null;
  let elapsedTimer: TimerHandle | null = null;
  let activePlatform: "ios" | "android" | "web" = "web";

  // 原因：实例化客户端时间线与远端 HUD 状态监控器，仅追踪当前打开主会话；业务背景：03 §3.1；影响范围：SessionTimelineMonitor。
  const monitor = new SessionTimelineMonitor({ client });
  const unsubscribeMonitor = monitor.subscribe(() => {
    if (!disposed) {
      reconcilePills();
    }
  });

  function notifyListeners(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function buildAgentMeta(agentId: string) {
    // 原因：若宿主机快照包含 activeTurn 则一并透传给 SessionTimelineMonitor；业务背景：保证初始挂载与列表同步时回合感知一致；影响范围：buildAgentMeta。
    const agent = agentsById.get(agentId) as
      | (SubagentSnapshotLike & {
          readonly activeTurn?: { readonly turnId: string; readonly startedAt?: string | null } | null;
        })
      | undefined;
    const subagents = getSubagentDockList(Array.from(agentsById.values()), agentId);
    return {
      status: agent?.status,
      updatedAt: agent?.updatedAt ?? null,
      lastActivityAt:
        (agent as { readonly lastActivityAt?: string } | undefined)?.lastActivityAt ??
        agent?.updatedAt ??
        null,
      ...(agent?.activeTurn !== undefined ? { activeTurn: agent.activeTurn } : {}),
      activeSubagents: subagents,
    };
  }

  function syncElapsedTicker(): void {
    const hasActiveWork =
      !disposed &&
      listeners.size > 0 &&
      Array.from(agentsById.values()).some(
        (agent) =>
          !agent.archivedAt &&
          !agent.background &&
          (agent.status === "running" || agent.status === "initializing"),
      );

    if (hasActiveWork && !elapsedTimer) {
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
    } else if (!hasActiveWork && elapsedTimer) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
  }

  function computeAgentVisibility(agentId: string) {
    const allAgents = Array.from(agentsById.values());
    const agent = agentsById.get(agentId);
    const subagents = getSubagentDockList(allAgents, agentId);
    const monitorSnap = monitor.getSnapshot();
    const isMonitored = monitorSnap.agentId === agentId;
    const evaluation = isMonitored ? monitorSnap.evaluation : null;
    const remoteState = isMonitored ? monitorSnap.remoteState : null;
    const isMainSession = Boolean(agent && isEligibleDockParent(agent) && resolveParentAgentId(agent) === null);
    const isEligibleParent = Boolean(agent && isEligibleDockParent(agent) && (isMainSession || subagents.length > 0));
    const isMainRunning = Boolean(
      agent && (agent.status === "running" || agent.status === "initializing"),
    );

    const visibility = reconcileDockUiState({
      agentId,
      isEligibleParent,
      hasChildren: subagents.length > 0,
      isMainRunning,
      hasActiveAlert: Boolean(evaluation?.hasActiveAlert),
      hasIncompleteTodo: Boolean(evaluation?.hasIncompleteTodo),
      activeHighIssues: evaluation?.activeHighIssues ?? [],
    });

    return {
      agent,
      subagents,
      monitorSnap,
      isMonitored,
      evaluation,
      remoteState,
      isMainRunning,
      visibility,
    };
  }

  function toggleCollapsed(parentAgentId: string): void {
    const { evaluation, visibility } = computeAgentVisibility(parentAgentId);
    const prev = readDockUiState(parentAgentId);
    const next = toggleDockUiState(
      visibility.cardExpanded,
      prev,
      evaluation?.activeHighIssues ?? [],
      Date.now(),
    );
    writeDockUiState(parentAgentId, next);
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
   * 胶囊图标组件：展示红/黄/绿主会话状态灯，并在对应 Composer 激活挂载时同步唯一单卡片 `.sd-card`。
   */
  function DockControllerIcon(props: PluginButtonIconProps) {
    const toast = useToast();
    const anchorRef = useRef(null as unknown);
    const [, setTick] = useState(0);
    const agentId = props.context === "agent" ? props.agentId : "";
    const platform = props.layout.platform;
    activePlatform = platform;
    // 原因：仅在支持 Web DOM 的环境运行 Dock 监控与挂载；原生 ios/android 无 Dock 宿主承载，避免无效点击与后台监控轮询；业务背景：移动端 P0 修复；影响范围：DockControllerIcon。
    const webSupported = isWebEnvironment(platform);

    useEffect(() => {
      if (!webSupported) return;
      function handleStoreChange(): void {
        setTick((value) => value + 1);
      }
      listeners.add(handleStoreChange);
      syncElapsedTicker();
      return () => {
        listeners.delete(handleStoreChange);
        syncElapsedTicker();
      };
    }, [webSupported]);

    // 原因：仅在打开会话 ID 变化且处于 Web 环境时切换 SessionTimelineMonitor 目标，避免渲染期重订阅循环及原生端无谓订阅；业务背景：03 §3.1 与移动端 P0 修复；影响范围：setActiveAgent。
    useEffect(() => {
      if (!agentId || !webSupported) return;
      monitor.setActiveAgent(agentId, buildAgentMeta(agentId));
    }, [agentId, webSupported]);

    const { agent, subagents, monitorSnap, isMonitored, evaluation, remoteState, visibility } =
      agentId && webSupported
        ? computeAgentVisibility(agentId)
        : {
            agent: undefined,
            subagents: [],
            monitorSnap: monitor.getSnapshot(),
            isMonitored: false,
            evaluation: null,
            remoteState: null,
            visibility: { pillVisible: false, cardExpanded: false },
          };

    useEffect(() => {
      if (!webSupported) {
        // 原因：若运行中首次感知到非 Web 平台且仍有残留胶囊，立即卸载避免挂死；业务背景：移动端 P0 修复；影响范围：reconcilePills。
        if (pillsByParentId.size > 0) {
          reconcilePills();
        }
        return;
      }
      if (!agentId) return;
      syncSubagentDock({
        platform,
        anchorEl: anchorRef.current,
        parentAgentId: agentId,
        visible: visibility.cardExpanded,
        subagents,
        archivingIds,
        theme: props.theme,
        hud: isMonitored
          ? {
              evaluation: monitorSnap.evaluation,
              evaluationError: monitorSnap.evaluationError,
              remoteState: monitorSnap.remoteState,
              activeTurnId: monitorSnap.activeTurnId,
              mainAgentStatus: agent?.status,
              steerPending: monitorSnap.steerPending,
              steerError: monitorSnap.steerError,
              summaryRefreshPending: monitorSnap.summaryRefreshPending,
              summaryRefreshError: monitorSnap.summaryRefreshError,
            }
          : {
              mainAgentStatus: agent?.status,
            },
        onSteer: async (issueKey) => {
          // 原因：点击瞬间实时读取 monitor.getSnapshot().activeTurnId 而非渲染闭包旧值；业务背景：防止跨回合点击发错 turnId；影响范围：手动 Steer 回调。
          const turnId = monitor.getSnapshot().activeTurnId;
          if (!turnId) {
            toast.error("当前无活跃运行回合，无法纠偏");
            return;
          }
          const res = await monitor.triggerSteer(agentId, turnId, issueKey);
          if (res && !res.ok) {
            toast.error(res.message);
          } else if (res?.ok) {
            toast.show("已发送纠偏指令", { variant: "success" });
          }
        },
        onRefreshSummary: async () => {
          const res = await monitor.refreshSummary(agentId);
          if (res && !res.ok) {
            toast.error(res.message);
          }
        },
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

    // 原因：在所有 Hooks 之后针对非 Web 平台直接返回 null，保证 Hooks 顺序稳定且不展示无效胶囊图标；业务背景：移动端 P0 修复；影响范围：DockControllerIcon。
    if (!webSupported) {
      return null;
    }

    // 原因：胶囊内按高危告警/阻塞(红) -> 警告/待关注(黄) -> 正常/运行中(绿)展示状态灯；业务背景：收起态直观感知健康度；影响范围：胶囊图标。
    const hasHigh = (evaluation?.activeHighIssues.length ?? 0) > 0 || agent?.status === "error";
    const hasWarn =
      Boolean(evaluation?.hasActiveAlert) || Boolean(remoteState?.summary?.blocked);
    const dotColor = hasHigh
      ? props.theme.colors.statusDanger
      : hasWarn
        ? props.theme.colors.statusWarning
        : props.theme.colors.statusSuccess;

    return (
      <View
        ref={(node) => {
          anchorRef.current = node;
        }}
        style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
      >
        <View
          style={{
            width: 6,
            height: 6,
            borderRadius: 3,
            backgroundColor: dotColor,
          }}
        />
        <Icon name="GitBranch" size={props.size} color={props.color} />
      </View>
    );
  }

  function reconcilePills(): void {
    if (disposed) return;
    // 原因：非 Web DOM 环境（如原生 ios/android）无法渲染 .sd-card 浮层，不挂载 ComposerPill 入口并回收既有注册；业务背景：移动端 P0 修复（最小方案：隐藏无效入口，保留 startAgentSync 更新 trackedAgentStore）；影响范围：addComposerPill。
    if (!isWebEnvironment(activePlatform)) {
      for (const registration of pillsByParentId.values()) {
        registration.remove();
      }
      pillsByParentId.clear();
      syncElapsedTicker();
      notifyListeners();
      return;
    }
    const allAgents = Array.from(agentsById.values());

    // 先移除已归档、转后台或不再合格的父 Agent 胶囊。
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

      const { subagents, evaluation, isMainRunning, visibility } = computeAgentVisibility(agent.id);
      if (!visibility.pillVisible) {
        const prevReg = pillsByParentId.get(agent.id);
        if (prevReg) {
          prevReg.remove();
          pillsByParentId.delete(agent.id);
        }
        continue;
      }

      const hasChildren = subagents.length > 0;
      const activeCount = subagents.filter(
        (item) => item.status === "running" || item.status === "initializing",
      ).length;
      const highCount = evaluation?.activeHighIssues.length ?? 0;

      // 原因：胶囊紧凑短标依次优先展示高危告警、注意告警、运行子任务、子任务数、主会话运行/空闲；业务背景：空闲恒显可回看摘要；影响范围：Pill label。
      const label =
        highCount > 0
          ? `${highCount} 告警`
          : evaluation?.hasActiveAlert
            ? "需关注"
            : activeCount > 0
              ? `${activeCount} 个运行中`
              : hasChildren
                ? `${subagents.length} 个子 Agent`
                : isMainRunning
                  ? "运行中"
                  : "空闲";
      const title = visibility.cardExpanded ? "收起会话状态" : "展开会话状态";

      const existing = pillsByParentId.get(agent.id);
      if (existing) {
        existing.update({
          title,
          label,
          visible: visibility.pillVisible,
        });
      } else {
        const registration = client.addComposerPill({
          id: COMPOSER_PILL_ID,
          workspaceId,
          agentId: agent.id,
          button: {
            title,
            label,
            visible: visibility.pillVisible,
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
          const activeMonitoredId = monitor.getSnapshot().agentId;
          if (activeMonitoredId) {
            monitor.updateAgentMeta(activeMonitoredId, buildAgentMeta(activeMonitoredId));
          }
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

      const activeMonitoredId = monitor.getSnapshot().agentId;
      if (activeMonitoredId) {
        monitor.updateAgentMeta(activeMonitoredId, buildAgentMeta(activeMonitoredId));
      }
      reconcilePills();
    } catch (error) {
      console.warn("[session-dock] Failed to initialize agent sync", error);
    }
  }

  // 原因：注册宿主级 Session Dock 设置页入口；业务背景：CONTRACT-SD001-01；影响范围：Settings 导航。
  const cleanupSettingsScreen = client.addSettingsScreen({
    id: SETTINGS_SCREEN_ID,
    title: "Session Dock",
    icon: "Activity",
    Component: SessionDockSettingsScreen,
  });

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
    unsubscribeMonitor();
    monitor.dispose();
    cleanupSettingsScreen();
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
