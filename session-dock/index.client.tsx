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
  createPersistedUsageRpcFetcher,
  // 原因：引入主会话合并后 Token 缓存、回合计时读取与 LRU 保护 pin/unpin 方法，避免流式丢 I/O、冻结耗时漂移与无关写入驱逐；业务背景：Dock 顶栏展示主会话耗时与 Token 及修复 CR P1-3；影响范围：index.client.tsx。
  getTrackedAgentLastKnownUsage,
  getTrackedAgentTurnTiming,
  pinTrackedAgent,
  removeTrackedAgent,
  unpinTrackedAgent,
  upsertTrackedAgent,
} from "./client/agent-store";
import { SessionDockSettingsScreen } from "./client/settings-screen";
import { SubagentResultCard, SubagentTaskCard } from "./client/timeline-cards";
import { SessionTimelineMonitor } from "./client/timeline-monitor";
import {
  aggregateDockAlertState,
  expandDockUiState,
  isMainDockAgent,
  reconcileDockUiState,
  readDockUiState,
  toggleDockUiState,
  writeDockUiState,
} from "./client/ui-state";
import {
  isSubagentDockMounted,
  isWebEnvironment,
  navigateToSubagent,
  syncSubagentDock,
  unmountSubagentDock,
  type TimerHandle,
} from "./client/web";
// 原因：引入统一假阻塞清洗函数，避免缓存旧摘要中的无阻塞否定句误点亮胶囊黄灯或误置顶子任务；业务背景：模块 3 前后端统一假阻塞清洗；影响范围：index.client.tsx。
import { normalizeBlockedText } from "./shared/hud-rules";
import {
  getSubagentDockList,
  // 原因：引入统一快照单调新鲜度判定函数，与 TrackedAgentStore 共用口径拦截乱序旧快照；业务背景：修复 CR P1-1 展示快照与计时/用量同步防倒退；影响范围：index.client.tsx。
  isStaleAgentSnapshot,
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
  // 原因：按 parentAgentId 缓存最近一次提交给宿主胶囊的 { title, label, visible } 签名，仅字段变化时调用 existing.update；业务背景：模块 1.3 防止流式刷新高频重建胶囊吞掉 click；影响范围：reconcilePills。
  const pillPayloadByParentId = new Map<
    AgentId,
    { readonly title: string; readonly label: string; readonly visible: boolean }
  >();
  const archivingIds = new Set<AgentId>();
  const listeners = new Set<ListenerFn>();

  let agentSubscription: AgentSubscriptionHandle | null = null;
  let unsubscribeAgentUpdates: (() => void) | null = null;
  let elapsedTimer: TimerHandle | null = null;
  let activePlatform: "ios" | "android" | "web" = "web";
  // 原因：记录当前持有 SessionTimelineMonitor 的挂载实例 owner 令牌；业务背景：CR P1-1 确保卸载或切走时只按当前 owner 清理，不误清已接管的新主会话；影响范围：DockControllerIcon 与 syncActiveMonitorAfterStoreChange。
  let activeMonitorOwner: symbol | null = null;

  // 原因：实例化客户端时间线与远端 HUD 状态监控器，仅追踪当前打开主会话；业务背景：03 §3.1；影响范围：SessionTimelineMonitor。
  const monitor = new SessionTimelineMonitor({ client });
  const unsubscribeMonitor = monitor.subscribe(() => {
    if (!disposed) {
      reconcilePills();
    }
  });

  // 原因：统一封装 Agent 快照写入入口，前置结合最新回合计时记录执行单调新鲜度校验，确保展示快照 agentsById 与 trackedAgentStore 原子接受同一更新并杜绝展示/用量/计时脑裂；业务背景：修复 CR P1-1 及定向复核组合边界 1/2；影响范围：startAgentSync。
  function applyAgentSnapshot(agent: SubagentSnapshotLike): boolean {
    // 原因：先读取当前已缓存的最新快照与全局 TrackedAgentStore 回合计时记录用于权威新鲜度比对；业务背景：共享高水位时间戳与已忽略滞留旧回合元数据，防止旧帧重放或无消息时间旧终态击穿入口；影响范围：applyAgentSnapshot。
    const prev = agentsById.get(agent.id) ?? null;
    const prevTurnTiming = getTrackedAgentTurnTiming(agent.id);
    // 原因：严格早于高水位、已结算同回合重放或命中已忽略滞留旧回合的乱序帧直接忽略且不触达 trackedAgentStore；业务背景：保证展示层与计时/用量层一致；影响范围：applyAgentSnapshot。
    if (isStaleAgentSnapshot(prev, agent, prevTurnTiming)) {
      return false;
    }
    // 原因：通过新鲜度校验后原子写入本地展示映射与全局 TrackedAgentStore；业务背景：统一实时流与分页同步写入路径；影响范围：applyAgentSnapshot。
    agentsById.set(agent.id, agent);
    upsertTrackedAgent(agent);
    return true;
  }

  function notifyListeners(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function buildAgentMeta(agentId: string) {
    // 原因：若宿主机快照包含 activeTurn 则一并透传给 SessionTimelineMonitor，并向 activeSubagents 透传 updatedAt/lastActivityAt/activeTurn；业务背景：保证主与子任务停滞及回合感知准确（B1 风险项 2）；影响范围：buildAgentMeta。
    type RichSnapshot = SubagentSnapshotLike & {
      readonly lastActivityAt?: string | number | null;
      readonly activeTurn?: { readonly turnId: string; readonly startedAt?: string | null } | null;
    };
    const agent = agentsById.get(agentId) as RichSnapshot | undefined;
    const subagents = getSubagentDockList(Array.from(agentsById.values()), agentId);
    return {
      status: agent?.status,
      updatedAt: agent?.updatedAt ?? null,
      lastActivityAt: agent?.lastActivityAt ?? agent?.updatedAt ?? null,
      ...(agent?.activeTurn !== undefined ? { activeTurn: agent.activeTurn } : {}),
      activeSubagents: subagents.map((sub) => {
        const richSub = sub as RichSnapshot;
        return {
          id: sub.id,
          status: sub.status,
          archivedAt: sub.archivedAt,
          background: sub.background,
          updatedAt: sub.updatedAt ?? null,
          lastActivityAt: richSub.lastActivityAt ?? sub.updatedAt ?? null,
          ...(richSub.activeTurn !== undefined ? { activeTurn: richSub.activeTurn } : {}),
        };
      }),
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
    // 原因：严格通过 isMainDockAgent 限制仅合格顶层主会话允许渲染 Dock/胶囊，并仅采集运行中/启动中子 Agent 的高危告警或真实阻塞 ID 集合透传给排序函数；业务背景：对齐「待审批/高危告警 -> 运行中 -> 失败 -> 已结束」排序并防止已结束/失败残留历史告警误置顶；影响范围：computeAgentVisibility。
    const isMainSession = isMainDockAgent(agent);
    const monitorSnap = monitor.getSnapshot();
    const isMonitored = isMainSession && monitorSnap.agentId === agentId;
    const evaluation = isMonitored ? monitorSnap.evaluation : null;
    const remoteState = isMonitored ? monitorSnap.remoteState : null;
    const subagentEvaluations = isMonitored ? monitorSnap.subagentEvaluations : null;
    // 原因：封装活跃子 Agent 判定，仅允许未归档、非后台且处于 running/initializing 的子任务进入 alertAgentIds；业务背景：timeline-monitor 会在终态保留最后一次 evaluation 且远端摘要会保留终态记录，不过滤会将已完成/失败任务误顶到运行中之前；影响范围：computeAgentVisibility。
    const isActiveSubagentForAlert = (subId: string): boolean => {
      const sub = agentsById.get(subId);
      return Boolean(
        sub &&
          !sub.archivedAt &&
          !sub.background &&
          (sub.status === "running" || sub.status === "initializing"),
      );
    };
    const alertAgentIds = new Set<string>();
    if (subagentEvaluations) {
      for (const [subId, entry] of Object.entries(subagentEvaluations)) {
        // 原因：跳过非运行中子 Agent，杜绝已完成或已失败任务的残留评估将其误顶到 Rank 0；业务背景：防误置顶边界；影响范围：alertAgentIds。
        if (!isActiveSubagentForAlert(subId)) continue;
        const subEval = entry?.evaluation;
        if (!subEval) continue;
        // 原因：仅将存在高危告警（activeHighIssues 或 severity==="high"）的活跃子 Agent 置顶，普通慢工具警告或单次测试失败不压过其他运行中任务；业务背景：收紧 alertAgentIds 为真正高危告警；影响范围：alertAgentIds。
        const hasHighIssue =
          subEval.activeHighIssues.length > 0 ||
          subEval.liveIssues.some((issue) => issue.severity === "high");
        if (hasHighIssue) {
          alertAgentIds.add(subId);
        }
      }
    }
    if (remoteState?.subagentSummaries) {
      for (const [subId, sumState] of Object.entries(remoteState.subagentSummaries)) {
        // 原因：仅当活跃运行中子 Agent 存在经清洗后的真实阻塞文本时才加入置顶告警集合；业务背景：过滤已完成/失败子任务遗留的阻塞摘要；影响范围：alertAgentIds。
        if (isActiveSubagentForAlert(subId) && normalizeBlockedText(sumState?.summary?.blocked)) {
          alertAgentIds.add(subId);
        }
      }
    }
    const subagents = isMainSession
      ? getSubagentDockList(allAgents, agentId, alertAgentIds.size > 0 ? { alertAgentIds } : undefined)
      : [];
    const alertSummary = aggregateDockAlertState({
      mainEvaluation: evaluation,
      subagents,
      subagentEvaluations,
    });
    const isMainRunning = Boolean(
      agent && (agent.status === "running" || agent.status === "initializing"),
    );

    const visibility = reconcileDockUiState({
      agentId,
      isEligibleParent: isMainSession,
      hasChildren: subagents.length > 0,
      isMainRunning,
      hasActiveAlert: alertSummary.hasActiveAlert,
      hasIncompleteTodo: Boolean(evaluation?.hasIncompleteTodo),
      activeHighIssues: alertSummary.activeHighIssues,
    });

    return {
      agent,
      isMainSession,
      subagents,
      monitorSnap,
      isMonitored,
      evaluation,
      remoteState,
      subagentEvaluations,
      alertSummary,
      isMainRunning,
      visibility,
    };
  }

  function toggleCollapsed(parentAgentId: string): void {
    // 原因：先核对逻辑展开态与 Web DOM 实际挂载状态，若逻辑为展开但 DOM 尚未挂载（如槽位查找迟滞），严禁反转为 collapsed，应保持 expanded 并立即触发重同步挂载；业务背景：模块 1.2 修复按钮首次点击状态反转无反应；影响范围：toggleCollapsed。
    const { alertSummary, visibility } = computeAgentVisibility(parentAgentId);
    const prev = readDockUiState(parentAgentId);
    const nowMs = Date.now();
    const isMountedOnWeb = !isWebEnvironment(activePlatform) || isSubagentDockMounted(parentAgentId);
    const next =
      visibility.cardExpanded && !isMountedOnWeb
        ? expandDockUiState(prev, nowMs)
        : toggleDockUiState(
            visibility.cardExpanded,
            prev,
            alertSummary.activeHighIssues,
            nowMs,
          );
    writeDockUiState(parentAgentId, next);
    reconcilePills();
  }

  // 原因：在列表 upsert/remove 或本地归档删除后立即同步当前主槽与直属子槽监控；业务背景：CR P1-1 删除或失效后立即释放订阅与定时器，避免滞留后台轮询；影响范围：archiveSubagent 与 startAgentSync。
  function syncActiveMonitorAfterStoreChange(removedAgentId?: string): void {
    const activeMonitoredId = monitor.getSnapshot().agentId;
    if (!activeMonitoredId) return;
    const activeAgent = agentsById.get(activeMonitoredId);
    if (removedAgentId === activeMonitoredId || !activeAgent || !isMainDockAgent(activeAgent)) {
      activeMonitorOwner = null;
      monitor.setActiveAgent(null);
      return;
    }
    monitor.updateAgentMeta(activeMonitoredId, buildAgentMeta(activeMonitoredId));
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
      // 原因：本地归档删除子 Agent 后立即同步监控器释放对应子槽，不等待后续远端事件；业务背景：CR P1-1 第 2 项；影响范围：archiveSubagent。
      syncActiveMonitorAfterStoreChange(subagent.id);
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

    // 原因：先查当前会话快照并用 isMainDockAgent 校验顶层主会话资格，避免子会话详情页错误启动监工；业务背景：阶段 B2 只在主会话展示与激活监控；影响范围：DockControllerIcon。
    const currentAgent = agentId ? agentsById.get(agentId) : undefined;
    const isCurrentMainSession = Boolean(agentId && isMainDockAgent(currentAgent));

    // 原因：将 SessionTimelineMonitor 生命周期及 TrackedAgentStore 主会话 LRU 保护绑定到 Web 环境且当前挂载的主会话 owner，原生端或非主会话不激活，切走/卸载时按当前 owner 与引用计数精确释放；业务背景：合并移动端 P0、CR P1-1 与 CR P1-3 修复；影响范围：DockControllerIcon。
    useEffect(() => {
      if (!agentId || !webSupported || !isCurrentMainSession) return;
      // 原因：挂载当前打开的主会话时递增 LRU 保护引用计数，防止无关 Agent 写入驱逐其冻结计时与合并用量；业务背景：修复 CR P1-3；影响范围：DockControllerIcon。
      pinTrackedAgent(agentId);
      const owner = Symbol("dock-monitor-owner");
      activeMonitorOwner = owner;
      monitor.setActiveAgent(agentId, buildAgentMeta(agentId));
      return () => {
        // 原因：面板卸载或切换主会话时递减对应 agentId 的 LRU 保护引用计数，不误解除其他仍在挂载同一会话的面板；业务背景：修复 CR P1-3 多面板安全释放；影响范围：DockControllerIcon。
        unpinTrackedAgent(agentId);
        if (activeMonitorOwner === owner) {
          activeMonitorOwner = null;
          monitor.setActiveAgent(null);
        }
      };
    }, [agentId, webSupported, isCurrentMainSession]);

    const { agent, isMainSession, subagents, monitorSnap, isMonitored, remoteState, alertSummary, visibility } =
      agentId && webSupported
        ? computeAgentVisibility(agentId)
        : {
            agent: undefined,
            isMainSession: false,
            subagents: [],
            monitorSnap: monitor.getSnapshot(),
            isMonitored: false,
            remoteState: null,
            alertSummary: {
              subHighCount: 0,
              subAlertCount: 0,
              subAlertAgentCount: 0,
              hasActiveAlert: false,
              activeHighIssues: [],
            },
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
      // 原因：非主会话进入时直接卸载 Dock，杜绝子 Agent 详情页渲染卡片；业务背景：阶段 B2；影响范围：Dock 挂载守卫。
      if (!isMainSession) {
        unmountSubagentDock(platform, agentId);
        return;
      }
      // 原因：读取主会话经 agent-store 合并后的最新 Token 用量与回合计时记录并透传给 Web Dock 顶栏；业务背景：防止流式刷新丢失 I/O 明细且支持多轮本轮/总耗时展示；影响范围：syncSubagentDock。
      const mainAgentUsage = getTrackedAgentLastKnownUsage(agentId);
      const mainAgentTurnTiming = getTrackedAgentTurnTiming(agentId);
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
              mainAgent: agent ?? null,
              mainAgentUsage,
              mainAgentTurnTiming,
              steerPending: monitorSnap.steerPending,
              steerError: monitorSnap.steerError,
              summaryRefreshPending: monitorSnap.summaryRefreshPending,
              summaryRefreshError: monitorSnap.summaryRefreshError,
              // 原因：向 web.ts 透传全量直属子 Agent 评估状态；业务背景：阶段 B2；影响范围：syncSubagentDock。
              subagentEvaluations: monitorSnap.subagentEvaluations,
            }
          : {
              mainAgentStatus: agent?.status,
              mainAgent: agent ?? null,
              mainAgentUsage,
              mainAgentTurnTiming,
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
        // 原因：新增子 Agent 行内 Steer 回调，点击瞬间实时读取对应子槽的 activeTurnId 并走 monitor.triggerSteer；业务背景：阶段 B2 子任务手动纠偏；影响范围：onSteerSubagent。
        onSteerSubagent: async (child, issueKey) => {
          const subTurnId = monitor.getSnapshot().subagentEvaluations[child.id]?.activeTurnId;
          if (!subTurnId) {
            toast.error("当前子 Agent 无活跃运行回合，无法纠偏");
            return;
          }
          const res = await monitor.triggerSteer(child.id, subTurnId, issueKey);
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

    // 原因：胶囊内按主+子聚合高危告警/阻塞(红) -> 警告/真实阻塞/待关注(黄) -> 正常/运行中(绿)展示状态灯，阻塞文本经 normalizeBlockedText 过滤假阻塞；业务背景：收起态直观感知主与子任务健康度且杜绝假黄灯；影响范围：胶囊图标。
    const hasSubBlocked = subagents.some((sub) =>
      Boolean(normalizeBlockedText(remoteState?.subagentSummaries?.[sub.id]?.summary?.blocked)),
    );
    const hasHigh = alertSummary.activeHighIssues.length > 0 || agent?.status === "error";
    const hasWarn =
      alertSummary.hasActiveAlert ||
      Boolean(normalizeBlockedText(remoteState?.summary?.blocked)) ||
      hasSubBlocked;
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
      pillPayloadByParentId.clear();
      syncElapsedTicker();
      notifyListeners();
      return;
    }
    const allAgents = Array.from(agentsById.values());

    // 先移除已归档、转后台或不再具备主会话资格的父 Agent 胶囊，并清理其 Dock 阻塞展开态记忆。
    for (const [parentId, registration] of pillsByParentId.entries()) {
      const parent = agentsById.get(parentId);
      if (!parent || !isMainDockAgent(parent)) {
        registration.remove();
        pillsByParentId.delete(parentId);
        pillPayloadByParentId.delete(parentId);
        // 原因：父会话归档或失去资格时彻底回收对应 Dock 与阻塞条展开记忆；业务背景：闭合 CR P2-10；影响范围：reconcilePills。
        unmountSubagentDock(activePlatform, parentId, { purgeSessionState: true });
      }
    }

    for (const agent of allAgents) {
      if (!isMainDockAgent(agent)) continue;
      const workspaceId = agent.workspaceId?.trim();
      if (!workspaceId) continue;

      const { subagents, alertSummary, isMainRunning, visibility } = computeAgentVisibility(agent.id);
      if (!visibility.pillVisible) {
        const prevReg = pillsByParentId.get(agent.id);
        if (prevReg) {
          prevReg.remove();
          pillsByParentId.delete(agent.id);
          pillPayloadByParentId.delete(agent.id);
        }
        continue;
      }

      const hasChildren = subagents.length > 0;
      const activeCount = subagents.filter(
        (item) => item.status === "running" || item.status === "initializing",
      ).length;
      const highCount = alertSummary.activeHighIssues.length;

      // 原因：胶囊紧凑短标使用主+子聚合告警计数依次展示高危告警、需关注告警、运行子任务、子任务数、主会话运行/空闲；业务背景：阶段 B2；影响范围：Pill label。
      const label =
        highCount > 0
          ? `${highCount} 告警`
          : alertSummary.hasActiveAlert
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
        // 原因：仅当 { title, label, visible } 签名实际变化时才调用 existing.update，避免流式高频订阅反复重绘宿主胶囊吞掉 click；业务背景：模块 1.3；影响范围：reconcilePills。
        const prevPayload = pillPayloadByParentId.get(agent.id);
        if (
          !prevPayload ||
          prevPayload.title !== title ||
          prevPayload.label !== label ||
          prevPayload.visible !== visibility.pillVisible
        ) {
          existing.update({
            title,
            label,
            visible: visibility.pillVisible,
          });
          pillPayloadByParentId.set(agent.id, {
            title,
            label,
            visible: visibility.pillVisible,
          });
        }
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
        pillPayloadByParentId.set(agent.id, {
          title,
          label,
          visible: visibility.pillVisible,
        });
      }
    }

    syncElapsedTicker();
    notifyListeners();
  }

  async function startAgentSync() {
    // 原因：记录初始分页拉取期间已由实时 subscribe 更新或删除过的 agentId 集合，避免迟到的首屏/后续分页回包覆盖较新实时事件或复活已删 Agent；业务背景：修复 CR P1-1 首次同步竞态；影响范围：startAgentSync。
    const subscribedIdsDuringInitialSync = new Set<AgentId>();
    // 原因：标记是否处于初始分页同步追踪窗口内，无论成功完成、提前 disposed 返回还是 agents.list 拒绝抛错，均在 finally 中关闭并清空去重集合以防内存持续累积；业务背景：修复 CR P2 异常路径清理；影响范围：startAgentSync。
    let trackingInitialSubscribeIds = true;
    try {
      unsubscribeAgentUpdates = client.paseo.agents.subscribe((update) => {
        if (disposed) return;
        if (update.kind === "upsert") {
          // 原因：初始分页追踪窗口内登记该实时更新 ID，供后续合并分页时跳过旧条目；业务背景：修复 CR P1-1；影响范围：startAgentSync。
          if (trackingInitialSubscribeIds) {
            subscribedIdsDuringInitialSync.add(update.agent.id);
          }
          // 原因：经统一新鲜度入口写入，若为严格过期的乱序旧帧则跳过且不触发多余重算与重绘；业务背景：修复 CR P1-1 实时流乱序保护；影响范围：startAgentSync。
          if (!applyAgentSnapshot(update.agent)) {
            return;
          }
          // 原因：upsert 后立即对齐当前活跃主槽与子槽元信息及资格；业务背景：CR P1-1 保持列表状态与监控槽一致；影响范围：startAgentSync。
          syncActiveMonitorAfterStoreChange();
        } else if (update.kind === "remove") {
          // 原因：初始分页追踪窗口内登记该已删 ID，阻断迟到分页把已删 Agent 重新写回；业务背景：修复 CR P1-1；影响范围：startAgentSync。
          if (trackingInitialSubscribeIds) {
            subscribedIdsDuringInitialSync.add(update.agentId);
          }
          agentsById.delete(update.agentId);
          removeTrackedAgent(update.agentId);
          // 原因：主会话被彻底移除时同步回收对应 Dock 与阻塞条展开记忆；业务背景：闭合 CR P2-10；影响范围：startAgentSync。
          unmountSubagentDock(activePlatform, update.agentId, { purgeSessionState: true });
          // 原因：Agent 列表 remove 后立即同步监控槽释放已删除的主会话或子 Agent 订阅；业务背景：CR P1-1 第 2 项；影响范围：startAgentSync。
          syncActiveMonitorAfterStoreChange(update.agentId);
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
        // 原因：首屏分页合并时跳过期间已由实时订阅更新或删除的 Agent，防旧列表快照覆写实时态；业务背景：修复 CR P1-1；影响范围：startAgentSync。
        if (subscribedIdsDuringInitialSync.has(entry.agent.id)) {
          continue;
        }
        applyAgentSnapshot(entry.agent);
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
        // 原因：每次分页异步 await 返回后立即复查 disposed，防止插件销毁清空 store 后迟到分页回包再次写入污染状态；业务背景：修复 CR P2 销毁期分页回写边界；影响范围：startAgentSync。
        if (disposed) {
          return;
        }
        for (const entry of nextPage.entries) {
          // 原因：后续分页合并时同样跳过期间已由实时订阅处理过的 Agent；业务背景：修复 CR P1-1；影响范围：startAgentSync。
          if (subscribedIdsDuringInitialSync.has(entry.agent.id)) {
            continue;
          }
          applyAgentSnapshot(entry.agent);
        }
        cursor = nextPage.pageInfo.hasMore ? nextPage.pageInfo.nextCursor : null;
      }

      // 原因：全量分页收尾前再复查 disposed，避免销毁后触发多余同步；业务背景：防止销毁后触发多余重绘；影响范围：startAgentSync。
      if (disposed) {
        return;
      }

      // 原因：分页初始同步完成后对齐当前已挂载主会话监控槽元信息；业务背景：补齐分页加载期间新增的子 Agent 监控；影响范围：startAgentSync。
      syncActiveMonitorAfterStoreChange();
      reconcilePills();
    } catch (error) {
      console.warn("[session-dock] Failed to initialize agent sync", error);
    } finally {
      // 原因：无论初始化分页成功、提前 disposed 返回还是 agents.list 拒绝抛错，统一关闭初始订阅追踪开关并清空临时去重集合；业务背景：修复 CR P2 异常路径下 subscribedIdsDuringInitialSync 持续累积的问题；影响范围：startAgentSync。
      trackingInitialSubscribeIds = false;
      subscribedIdsDuringInitialSync.clear();
    }
  }

  // 原因：注册宿主级 Session Dock 设置页入口；业务背景：CONTRACT-SD001-01；影响范围：Settings 导航。
  const cleanupSettingsScreen = client.addSettingsScreen({
    id: SETTINGS_SCREEN_ID,
    title: "Session Dock",
    icon: "Activity",
    Component: SessionDockSettingsScreen,
  });

  // 原因：实例化只读持久化 Token RPC 查询器供顶部派发卡在归档且内存缓存缺失时兜底回填；业务背景：复用 client.rpc 避免在卡片层耦合 Context；影响范围：TimelineTaskCard。
  const fetchPersistedUsage = createPersistedUsageRpcFetcher(client.rpc);

  const cleanupTaskRenderer = client.addTimelineRenderer({
    kind: SUBAGENT_TASK_KIND,
    version: SUBAGENT_TASK_VERSION,
    schema: subagentTaskDataSchema,
    Component: function TimelineTaskCard(props: PluginTimelineItemProps) {
      return <SubagentTaskCard {...props} fetchPersistedUsage={fetchPersistedUsage} />;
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
    // 原因：插件整体销毁时重置当前 owner 引用并释放监控器全部订阅与定时器；业务背景：CR P1-1 生命周期收口；影响范围：contribute 清理函数。
    activeMonitorOwner = null;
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
    pillPayloadByParentId.clear();
    listeners.clear();
    clearTrackedAgents();
  };
}
