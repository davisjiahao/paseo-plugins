import type {
  PluginClientContext,
  PluginScreenProps,
  PluginSidebarItemProps,
  PluginSidebarViewProps,
  PluginWorkspacePanelProps,
  WorkspaceRef,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { MultiRepoChangesPanel } from "./client/changes/MultiRepoChangesPanel";
import {
  hasWorkspaceLayoutApi,
  openCommandWorkspacePanel,
  openWorkspacePluginPanel,
} from "./client/panel-navigation";
import { registerMultiRepoHeaderButtons } from "./client/changes/header-button";
import { computeNextRepoId, computePrevRepoId } from "./client/changes/repo-quick-strip-model";
import { RepoSetsScreen } from "./client/settings/RepoSetsScreen";
import { toHostScopedKey } from "./client/sidebar/sidebar-model";
import { getUiStoreSnapshot, setFocusedRepo } from "./client/store/ui-store"; // 复用侧栏读取的持久化折叠偏好与切仓聚焦同步。
import { listMultiRepoWorkspacesRpc } from "./shared/rpc";
import { isValidExternalWorkspacePanelId } from "./shared/schema";
import { MultiRepoSidebar, navigateAndDismiss } from "./client/sidebar/MultiRepoSidebar";
import { BotConfigScreen } from "./client/bots/BotConfigScreen";
import { TeamWorkspaceScreen } from "./client/bots/TeamWorkspaceScreen";
import { dispatchTeamScreenRoute } from "./client/bots/team-screen-bus";
import { CreateWorkspaceScreen } from "./client/wizard/CreateWorkspaceScreen";
import { isMobileOrCompact } from "./shared/layout"; // 改动原因：引入跨端正交布局判定函数（MOB001-T01）；业务背景：供侧边栏头部入口按 layout 分流隐藏重复入口；影响范围：CreateMultiRepoSidebarHeaderItem 与 AiCreateMultiRepoSidebarHeaderItem
import { MultiRepoPlanningPanel } from "./client/wizard/MultiRepoPlanningPanel";
import { shouldRoutePlanningToScreen } from "./client/wizard/ai-workspace-model";

export const CREATE_MULTI_REPO_SCREEN_ID = "create-multi-repo";
export const MULTI_REPO_SETTINGS_SCREEN_ID = "multi-repo-settings";
export const MULTI_REPO_SIDEBAR_VIEW_ID = "kandev-multi-repo";
export const MULTI_REPO_CHANGES_PANEL_ID = "multi-repo-changes";
export const MULTI_REPO_PLANNING_PANEL_ID = "multi-repo-planning";
export const MULTI_REPO_PLANNING_SCREEN_ID = "multi-repo-planning-screen";
export const TEAM_WORKSPACE_SCREEN_ID = "team-workspace";
export const BOT_CONFIG_SCREEN_ID = "bot-config";

// 跨插件实例（contribute 重评估/热重载）保留进行中的自动跳转意图，避免宿主切回栈顶时 cleanup 清空定时器导致开面板中断
const PENDING_PLANNING_NAV_KEY = "__paseoMultiRepoPendingPlanningNav";

interface PendingPlanningNavigation {
  readonly workspaceId: string;
  readonly hostId: string | null;
  readonly layout: { readonly compact: boolean; readonly platform: "ios" | "android" | "web" } | null;
  readonly navigateViaPanel: boolean;
  readonly startedAt: number;
  readonly expiresAt: number;
  readonly poppedCreateScreen: boolean;
  openedPanel: boolean;
  lastTriggerAt: number;
}

const getPendingPlanningNavigation = (): PendingPlanningNavigation | null => {
  const store = globalThis as Record<string, unknown>;
  const raw = store[PENDING_PLANNING_NAV_KEY];
  if (!raw || typeof raw !== "object") return null;
  return raw as PendingPlanningNavigation;
};

const setPendingPlanningNavigation = (nav: PendingPlanningNavigation | null): void => {
  const store = globalThis as Record<string, unknown>;
  if (nav === null) {
    delete store[PENDING_PLANNING_NAV_KEY];
  } else {
    store[PENDING_PLANNING_NAV_KEY] = nav;
  }
};

const clearHostPendingPlanningNavigation = (targetHostId?: string | null): boolean => {
  const current = getPendingPlanningNavigation();
  if (!current) return true;
  const normalized = typeof targetHostId === "string" ? targetHostId.trim() : "";
  if (current.hostId && (!normalized || current.hostId !== normalized)) {
    return false;
  }
  setPendingPlanningNavigation(null);
  return true;
};

const getCurrentWebPathname = (): string | null => {
  const maybeLoc = (globalThis as { location?: { readonly pathname?: string } }).location;
  return maybeLoc && typeof maybeLoc.pathname === "string" ? maybeLoc.pathname : null;
};

// 记录本次运行时是否通过插件内部入口 push 进入 create-multi-repo，用于 Web 端回退清理栈顶避免 Expo Router e=-1 history.go(-1) 竞态
let openedCreateScreenInSession = false;
const markCreateScreenOpenedInApp = (hostId?: string | null) => {
  openedCreateScreenInSession = true;
  // 仅取消同宿主尚未完成的自动跳转，避免他宿主操作误清跨宿主接力状态
  clearHostPendingPlanningNavigation(hostId);
};

export function CreateMultiRepoSidebarHeaderItem({ // 改动原因：导出组件并接入 layout 跨端分流（MOB001-T01）；业务背景：避免移动/紧凑端与侧栏内置入口重复渲染，并供单测直接断言；影响范围：侧边栏头部「新建工作区」入口
  currentScreen,
  openScreen,
  layout, // 改动原因：从 PluginSidebarItemProps 解构宿主 layout；业务背景：获取 platform 与 compact 判定移动/紧凑态；影响范围：CreateMultiRepoSidebarHeaderItem
  host,
}: PluginSidebarItemProps) {
  if (isMobileOrCompact(layout)) return null; // 改动原因：android/ios 与 web+compact 下返回 null 隐藏重复头部建区入口（MOB001-T01）；业务背景：移动端与紧凑抽屉已有独立建区入口且不篡改 web+!compact 的 hostHeaderNavCollapsed 偏好；影响范围：移动与紧凑端仅保留单一建区入口
  return (
    <SidebarRow
      // Paseo 0.18.1 parsePluginIcon 仅接受 PascalCase Lucide 图标名；统一为「新建工作区」入口，不再区分「新建多仓」（需求 2）
      icon="FolderPlus"
      label="新建工作区"
      active={currentScreen?.screenId === CREATE_MULTI_REPO_SCREEN_ID && currentScreen?.params?.entry !== "ai"} // 改动原因：与「AI 建区」入口互斥高亮；业务背景：MRA-001 双入口；影响范围：侧边栏头部高亮态
      onPress={() => {
        markCreateScreenOpenedInApp(host?.id);
        openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID });
      }}
    />
  );
}

/** 改动原因：新增 MRA-001 侧边栏头部「AI 建区」直达入口；业务背景：一键进入新建工作区页的 AI 智能生成模式；影响范围：宿主侧边栏头部入口列表 */
export function AiCreateMultiRepoSidebarHeaderItem({ // 改动原因：导出组件并接入 layout 跨端分流（MOB001-T01）；业务背景：避免移动/紧凑端与侧栏内置 AI 建区入口重复渲染，并供单测直接断言；影响范围：侧边栏头部「AI 建区」入口
  currentScreen, // 当前激活屏幕状态
  openScreen, // 宿主路由跳转方法
  layout, // 改动原因：从 PluginSidebarItemProps 解构宿主 layout；业务背景：获取 platform 与 compact 判定移动/紧凑态；影响范围：AiCreateMultiRepoSidebarHeaderItem
  host,
}: PluginSidebarItemProps) {
  if (isMobileOrCompact(layout)) return null; // 改动原因：android/ios 与 web+compact 下返回 null 隐藏重复头部 AI 建区入口（MOB001-T01）；业务背景：移动端与紧凑抽屉已有独立 AI 建区入口且不篡改 web+!compact 的 hostHeaderNavCollapsed 偏好；影响范围：移动与紧凑端仅保留单一 AI 建区入口
  return (
    <SidebarRow
      icon="Bot" // 严守 tests/client-icons.test.ts 白名单 PascalCase 图标名
      label="AI 建区" // 简明入口文案
      active={currentScreen?.screenId === CREATE_MULTI_REPO_SCREEN_ID && currentScreen?.params?.entry === "ai"} // 命中 entry=ai 时高亮
      onPress={() => {
        markCreateScreenOpenedInApp(host?.id);
        openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID, params: { entry: "ai" } }); // 携带 entry=ai 直达 AI 模式
      }}
    />
  );
}

/**
 * Paseo 客户端插件入口（统一工作区侧边栏 + 单/多仓新建工作区向导 + 右侧多仓 Diff 面板）。
 */
export default function contribute(client: PluginClientContext) {
  const disposeSettings = client.addSettingsScreen({
    id: MULTI_REPO_SETTINGS_SCREEN_ID,
    title: "Multi-Repo",
    // Paseo 0.18.1 parsePluginIcon 仅接受 PascalCase Lucide 图标名；修复设置页注册抛错导致的客户端插件加载崩溃（影响全插件入口）
    icon: "Layers",
    Component: RepoSetsScreen,
  });

  let disposed = false;
  let instanceHostId: string | null = null;
  const bindInstanceHostId = (hostId?: string | null) => {
    const trimmed = typeof hostId === "string" ? hostId.trim() : "";
    if (trimmed) {
      instanceHostId = trimmed;
    }
  };

  const pendingPlanningTimers = new Set<ReturnType<typeof setTimeout>>();
  const clearPendingPlanningTimers = () => {
    for (const timer of pendingPlanningTimers) {
      clearTimeout(timer);
    }
    pendingPlanningTimers.clear();
  };

  const cancelPendingPlanningNavigation = (targetHostId?: string | null) => {
    if (clearHostPendingPlanningNavigation(targetHostId ?? readClientExplicitHostId())) {
      clearPendingPlanningTimers();
    }
  };

  const readClientExplicitHostId = (): string | null => {
    const maybeTagged = client as unknown as { readonly serverId?: unknown; readonly hostId?: unknown };
    if (typeof maybeTagged.serverId === "string" && maybeTagged.serverId.trim()) {
      return maybeTagged.serverId.trim();
    }
    if (typeof maybeTagged.hostId === "string" && maybeTagged.hostId.trim()) {
      return maybeTagged.hostId.trim();
    }
    return instanceHostId;
  };

  const clientOwnsWorkspaceSync = (workspaceId: string): boolean | null => {
    const refFn = (
      client as unknown as {
        readonly paseo?: {
          readonly workspaces?: {
            readonly ref?: (id: string) => { readonly current?: () => unknown } | null | undefined;
          };
        };
      }
    ).paseo?.workspaces?.ref;
    if (typeof refFn !== "function") return null;
    try {
      return Boolean(refFn(workspaceId)?.current?.());
    } catch {
      return false;
    }
  };

  const canClaimPendingPlanningNavigation = (nav: PendingPlanningNavigation): "yes" | "no" | "probe" => {
    if (!nav.hostId) return "yes";
    const explicitHostId = readClientExplicitHostId();
    if (explicitHostId !== null) {
      return explicitHostId === nav.hostId ? "yes" : "no";
    }
    const ownsSync = clientOwnsWorkspaceSync(nav.workspaceId);
    if (ownsSync === true) return "yes";
    if (ownsSync === false) return "probe";
    // 紧凑/移动端 openScreen 不会校验 workspaceId 归属，未核实宿主身份前禁止接管他宿主的挂起导航
    if (shouldRoutePlanningToScreen(nav.layout)) return "no";
    const pathname = getCurrentWebPathname();
    if (pathname && pathname.startsWith("/h/")) {
      const encodedHost = encodeURIComponent(nav.hostId);
      const matchesHostRoute =
        pathname.startsWith(`/h/${encodedHost}/`) || pathname.startsWith(`/h/${nav.hostId}/`);
      return matchesHostRoute ? "yes" : "no";
    }
    return "yes";
  };

  const isOnTargetWorkspaceWebRoute = (cleanId: string): boolean => {
    const pathname = getCurrentWebPathname();
    if (pathname === null) return true;
    return pathname.includes(encodeURIComponent(cleanId)) || pathname.includes(cleanId);
  };

  const isOnCreateScreenWebRoute = (): boolean => {
    const pathname = getCurrentWebPathname();
    if (pathname === null) return false;
    return pathname.includes(`/surface/${CREATE_MULTI_REPO_SCREEN_ID}`);
  };

  const triggerPlanningOpen = (
    cleanId: string,
    layout?: { readonly compact: boolean; readonly platform: "ios" | "android" | "web" } | null,
  ): boolean => {
    try {
      // 改动原因：Compact/移动端不支持 addWorkspacePanel（compactSheet: null），统一路由至独立 Screen（CR P1-7）
      if (shouldRoutePlanningToScreen(layout)) {
        client.openScreen({
          screenId: MULTI_REPO_PLANNING_SCREEN_ID,
          params: { workspaceId: cleanId },
        });
        return true;
      }
      openWorkspacePluginPanel(client, MULTI_REPO_PLANNING_PANEL_ID, {
        workspaceId: cleanId,
        location: "workspace",
      });
      return true;
    } catch {
      // 容错忽略宿主面板/工作区快照尚未同步完成时的非致命异常，交由延迟重试窗口兜底
      return false;
    }
  };

  const startPlanningNavigationWatch = (nav: PendingPlanningNavigation, initialDelayMs: number) => {
    const pollIntervalMs = 110;
    const backWaitPollMs = 25;
    const backFallbackMs = 350;

    clearPendingPlanningTimers();
    const scheduleTick = (delayMs: number) => {
      const timer = setTimeout(() => {
        pendingPlanningTimers.delete(timer);
        // 若实例已卸载或期间已被用户主动导航/新任务取代，则停止旧看门狗
        if (disposed || getPendingPlanningNavigation() !== nav) {
          return;
        }
        const now = Date.now();
        if (now >= nav.expiresAt) {
          setPendingPlanningNavigation(null);
          clearPendingPlanningTimers();
          return;
        }
        if (shouldRoutePlanningToScreen(nav.layout)) {
          if (canClaimPendingPlanningNavigation(nav) !== "yes") {
            return;
          }
          if (triggerPlanningOpen(nav.workspaceId, nav.layout)) {
            setPendingPlanningNavigation(null);
            clearPendingPlanningTimers();
            return;
          }
          if (Date.now() < nav.expiresAt) scheduleTick(pollIntervalMs);
          return;
        }

        const onTargetRoute = isOnTargetWorkspaceWebRoute(nav.workspaceId);
        if (!onTargetRoute) {
          if (isOnCreateScreenWebRoute()) {
            if (nav.poppedCreateScreen && now - nav.startedAt < backFallbackMs) {
              scheduleTick(backWaitPollMs);
              return;
            }
            const shouldSkipDuplicatePopTo = nav.navigateViaPanel
              ? nav.openedPanel && now - nav.lastTriggerAt < 700
              : now - nav.startedAt < 600;
            if (!shouldSkipDuplicatePopTo && triggerPlanningOpen(nav.workspaceId, nav.layout)) {
              nav.openedPanel = true;
              nav.lastTriggerAt = now;
            }
          } else {
            // 离开新建页后若刚在旧实例触发过 openPanel，保留短暂过渡窗口避免跨 contribute 重挂载重复触发
            const recentlyTriggered = nav.openedPanel && now - nav.lastTriggerAt < 400;
            if (!recentlyTriggered && triggerPlanningOpen(nav.workspaceId, nav.layout)) {
              nav.openedPanel = true;
              nav.lastTriggerAt = now;
            }
          }
          if (Date.now() < nav.expiresAt) scheduleTick(pollIntervalMs);
          return;
        }

        if (!nav.openedPanel && triggerPlanningOpen(nav.workspaceId, nav.layout)) {
          nav.openedPanel = true;
          nav.lastTriggerAt = now;
        }
        // 方案 A：一旦抵达目标工作区路由并完成 openPanel，立即停表清理，绝不在到达后拉回任何用户主动切换
        if (nav.openedPanel) {
          setPendingPlanningNavigation(null);
          clearPendingPlanningTimers();
          return;
        }
        if (Date.now() < nav.expiresAt) scheduleTick(pollIntervalMs);
      }, delayMs);
      pendingPlanningTimers.add(timer);
    };
    scheduleTick(initialDelayMs);
  };

  const probePendingNavigationOwnership = (nav: PendingPlanningNavigation) => {
    const refFn = (
      client as unknown as {
        readonly paseo?: {
          readonly workspaces?: {
            readonly ref?: (id: string) => {
              readonly refresh?: () => Promise<unknown>;
            } | null | undefined;
          };
        };
      }
    ).paseo?.workspaces?.ref;
    if (typeof refFn !== "function") return;
    try {
      const handle = refFn(nav.workspaceId);
      if (typeof handle?.refresh !== "function") return;
      void handle.refresh().then(
        (workspaceSnapshot) => {
          if (disposed || !workspaceSnapshot) return;
          if (getPendingPlanningNavigation() !== nav || Date.now() >= nav.expiresAt) return;
          if (nav.hostId) bindInstanceHostId(nav.hostId);
          startPlanningNavigationWatch(nav, 0);
        },
        () => {
          // 非目标宿主拒绝访问或刷新失败时静默忽略，保留挂起状态给真正拥有该工作区的宿主
        },
      );
    } catch {
      // 忽略探针异常
    }
  };

  const openPlanningPanel = (
    workspaceId: string,
    options?: {
      readonly defer?: boolean;
      readonly layout?: { readonly compact: boolean; readonly platform: "ios" | "android" | "web" } | null;
      readonly navigateViaPanel?: boolean;
      readonly hostId?: string;
    },
  ) => {
    const cleanId = workspaceId.trim();
    if (!cleanId) return;

    const effectiveHostId = options?.hostId?.trim() || instanceHostId || null;
    if (effectiveHostId) {
      bindInstanceHostId(effectiveHostId);
    }

    if (!options?.defer) {
      cancelPendingPlanningNavigation(effectiveHostId);
      triggerPlanningOpen(cleanId, options?.layout);
      return;
    }

    // 改动原因：消除从已有工作区 push 进入 create-multi-repo 后 POP_TO(e=-1) 触发 Expo Router history.go(-1) 100ms 超时回弹竞态（TC-MRA002-04）：
    // 1) 若本次会话由插件入口 push 进入 create-multi-repo 且浏览器存在可回退历史，先调用 history.back() 退回深度 1（旧工作区或 open-project），
    //    等 popstate 离开 create-multi-repo 后再调 openPanel（此时 stack depth=1 -> e=0 直接 replace，绝不触发 history.go(-1)）；
    // 2) 若直达刷新（无前置历史）或 350ms 未离开 create-multi-repo，则直接由 openPanel 兜底跳转；
    // 3) 若回退期间宿主触发 contribute() 重挂载，新实例仅在核对同一宿主后通过 globalThis 接力完成 openPanel/openScreen。
    clearPendingPlanningTimers();
    const maybeWin = (
      globalThis as {
        window?: {
          readonly history?: { readonly length?: number; back?: () => void };
        };
      }
    ).window;
    const canPopCreateScreenFirst =
      Boolean(options?.navigateViaPanel) &&
      openedCreateScreenInSession &&
      isOnCreateScreenWebRoute() &&
      typeof maybeWin?.history?.back === "function" &&
      (maybeWin.history.length ?? 0) > 1;
    if (canPopCreateScreenFirst) {
      openedCreateScreenInSession = false;
      maybeWin.history!.back!();
    } else if (options?.navigateViaPanel) {
      openedCreateScreenInSession = false;
    }

    const now = Date.now();
    const nav: PendingPlanningNavigation = {
      workspaceId: cleanId,
      hostId: effectiveHostId,
      layout: options?.layout ?? null,
      navigateViaPanel: Boolean(options?.navigateViaPanel),
      startedAt: now,
      expiresAt: now + 2800,
      poppedCreateScreen: canPopCreateScreenFirst,
      openedPanel: false,
      lastTriggerAt: 0,
    };
    setPendingPlanningNavigation(nav);
    const initialDelayMs = canPopCreateScreenFirst ? 25 : options?.navigateViaPanel ? 16 : 140;
    startPlanningNavigationWatch(nav, initialDelayMs);
  };

  const openChangesPanel = (workspaceId: string) => {
    cancelPendingPlanningNavigation();
    try {
      openWorkspacePluginPanel(client, MULTI_REPO_CHANGES_PANEL_ID, {
        workspaceId,
        location: "workspace",
      });
    } catch {
      // 右侧 Diff 面板尚未注册时静默忽略
    }
  };

  const CreateWorkspaceScreenView = (props: Parameters<typeof CreateWorkspaceScreen>[0]) => {
    bindInstanceHostId(props.host?.id);
    return <CreateWorkspaceScreen {...props} onOpenPlanningPanel={openPlanningPanel} planningPanelNavigatesWorkspace={!hasWorkspaceLayoutApi(client)} />;
  };

  const disposeScreen = client.addScreen({
    id: CREATE_MULTI_REPO_SCREEN_ID,
    // 统一为「新建工作区」，内部提供单仓库 / 多仓库模式选择（需求 2）
    title: "新建工作区",
    Component: CreateWorkspaceScreenView,
  });

  const wrappedNavigationCache = new WeakMap<
    PluginSidebarViewProps["navigation"],
    PluginSidebarViewProps["navigation"]
  >();
  const wrapSidebarNavigation = (
    nav: PluginSidebarViewProps["navigation"],
  ): PluginSidebarViewProps["navigation"] => {
    const cached = wrappedNavigationCache.get(nav);
    if (cached) return cached;
    const wrapped: PluginSidebarViewProps["navigation"] = {
      openWorkspace: (ref) => {
        cancelPendingPlanningNavigation(ref?.hostId);
        nav.openWorkspace(ref);
      },
      openAgent: (ref) => {
        cancelPendingPlanningNavigation(ref?.hostId);
        nav.openAgent(ref);
      },
      openTerminal: (ref) => {
        cancelPendingPlanningNavigation(ref?.hostId);
        nav.openTerminal(ref);
      },
      openProject: (ref) => {
        cancelPendingPlanningNavigation(ref?.hostId);
        nav.openProject(ref);
      },
    };
    wrappedNavigationCache.set(nav, wrapped);
    return wrapped;
  };

  const MultiRepoSidebarView = (props: PluginSidebarViewProps) => (
    <MultiRepoSidebar
      {...props}
      navigation={wrapSidebarNavigation(props.navigation)}
      onOpenCreateScreen={() => { // 改动原因：MOB001-T02 由 MultiRepoSidebarView 作为 #1 单一 dismiss 所有者；业务背景：确保新建工作区路由跳转成功后仅移动/紧凑态收起侧栏抽屉；影响范围：MultiRepoSidebarView onOpenCreateScreen
        markCreateScreenOpenedInApp(readClientExplicitHostId());
        clearPendingPlanningTimers();
        client.openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID }); // 先执行宿主新建工作区路由跳转，抛错时不触达下方 dismiss
        if (isMobileOrCompact(props.layout)) props.dismiss?.(); // 仅移动/紧凑端在同步跳转无抛错后调用 dismiss 收起抽屉 1 次
      }} // 结束 #1 新建工作区导航包装
      onOpenAiCreateScreen={() => { // 改动原因：MOB001-T02 由 MultiRepoSidebarView 作为 #2 单一 dismiss 所有者；业务背景：确保 AI 建区路由跳转成功后仅移动/紧凑态收起侧栏抽屉；影响范围：MultiRepoSidebarView onOpenAiCreateScreen
        markCreateScreenOpenedInApp(readClientExplicitHostId());
        clearPendingPlanningTimers();
        client.openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID, params: { entry: "ai" } }); // 先携带 entry=ai 跳转向导，抛错时不触达下方 dismiss
        if (isMobileOrCompact(props.layout)) props.dismiss?.(); // 仅移动/紧凑端在同步跳转无抛错后调用 dismiss 收起抽屉 1 次
      }} // 结束 #2 AI 建区导航包装
      onOpenTeamScreen={(teamId, tab) => {
        clearPendingPlanningTimers();
        // V3 P1-2 / V5 P1-3：按当前宿主 ID 与平台活跃态定向判定，原生端保守走 openScreen 防止更新隐藏页
        const syncedInPlace = dispatchTeamScreenRoute(
          { teamId, tab },
          {
            hostId: readClientExplicitHostId(),
            platform: props.layout?.platform,
          },
        );
        if (!syncedInPlace) {
          client.openScreen({
            screenId: TEAM_WORKSPACE_SCREEN_ID,
            params: tab ? { teamId, tab } : { teamId },
          });
        }
        if (isMobileOrCompact(props.layout)) props.dismiss?.();
      }}
      onOpenBotConfigScreen={(botId) => {
        clearPendingPlanningTimers();
        client.openScreen({
          screenId: BOT_CONFIG_SCREEN_ID,
          params: { botId },
        });
        if (isMobileOrCompact(props.layout)) props.dismiss?.();
      }}
      onOpenChangesPanel={openChangesPanel}
      onOpenPlanningPanel={openPlanningPanel}
      onOpenExternalPanel={(workspaceId, hostId, panelId, workspaceRef) => {
        const cleanWorkspaceId = workspaceId.trim();
        const cleanHostId = hostId.trim();
        if (!cleanWorkspaceId) return;
        const targetRef: WorkspaceRef = workspaceRef ?? {
          kind: "workspace",
          id: cleanWorkspaceId,
          hostId: cleanHostId,
          key: toHostScopedKey(cleanHostId, cleanWorkspaceId),
        };
        try {
          // 先通过 navigation.openWorkspace 聚焦目标工作区（移动/紧凑端同步收起侧栏抽屉）
          navigateAndDismiss(
            () => wrapSidebarNavigation(props.navigation).openWorkspace(targetRef),
            props.dismiss,
            props.layout,
          );
        } catch {
          // 聚焦异常静默隔离，不阻塞后续降级
        }
        // 仅当 panelId 合法且目标工作区归属当前宿主时尝试打开外部插件 explorer 面板；低版本/未注册/跨宿主均静默降级为仅聚焦工作区
        if (!isValidExternalWorkspacePanelId(panelId)) return;
        const explicitHostId = readClientExplicitHostId();
        if (explicitHostId !== null && cleanHostId && explicitHostId !== cleanHostId) return;
        if (explicitHostId === null && clientOwnsWorkspaceSync(cleanWorkspaceId) === false) return;
        try {
          const layoutFactory = (
            client as unknown as {
              readonly workspaceLayout?: (id: string) => {
                readonly open?: (
                  target: { readonly panelId: string },
                  options?: { readonly placement?: { readonly type: "explorer" } },
                ) => unknown;
              } | null | undefined;
            }
          ).workspaceLayout;
          if (typeof layoutFactory === "function") {
            const workspaceLayout = layoutFactory(cleanWorkspaceId);
            try {
              workspaceLayout?.open?.(
                { panelId },
                { placement: { type: "explorer" } },
              );
            } catch {
              // 兼容仅声明 workspace 位置而不允许 explorer 的第三方插件面板：回退默认位置再尝试一次，仍静默兜底
              workspaceLayout?.open?.({ panelId });
            }
          }
        } catch {
          // 低版本宿主不支持 workspaceLayout 或面板未注册时静默降级
        }
      }}
    />
  );

  const disposeSidebarView = client.addSidebarView({
    id: MULTI_REPO_SIDEBAR_VIEW_ID,
    title: "Workspaces (Multi-Repo)",
    description: "单仓与多仓统一工作区列表（含固定对话/Bots、repo 新建会话与子会话默认折叠）",
    Component: MultiRepoSidebarView,
  });

  const disposeSidebarHeader = client.addSidebarHeaderItem({
    id: "new-multi-repo-workspace",
    title: "新建工作区",
    Component: CreateMultiRepoSidebarHeaderItem,
  });

  const disposeAiSidebarHeader = client.addSidebarHeaderItem({ // 改动原因：注册侧边栏头部「AI 建区」入口；业务背景：MRA-001 T4；影响范围：侧边栏头部
    id: "ai-create-multi-repo-workspace", // 唯一入口 ID
    title: "AI 建区", // 标题
    Component: AiCreateMultiRepoSidebarHeaderItem, // 绑定入口组件
  }); // 结束注册

  const disposeCommandCenter = client.addCommandCenterItem({
    id: "create-multi-repo-workspace",
    context: "global",
    title: "新建工作区",
    // Paseo 0.18.1 parsePluginIcon 仅接受 PascalCase Lucide 图标名；修复 Command Center 入口注册校验失败（影响全局命令面板）
    icon: "Layers",
    keywords: ["multi-repo", "workspace", "worktree", "单仓", "多仓", "工作区", "新建工作区"],
    onSelect: (ctx) => {
      markCreateScreenOpenedInApp(readClientExplicitHostId());
      ctx.openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID });
    },
  });

  const disposeAiCommandCenter = client.addCommandCenterItem({ // 改动原因：注册 Command Center「AI 建区」全局直达入口；业务背景：MRA-001 T4；影响范围：全局命令面板
    id: "ai-create-multi-repo-workspace", // 唯一命令 ID
    context: "global", // 全局可用上下文
    title: "AI 建区", // 命令标题
    icon: "Bot", // 严格命中白名单 PascalCase 图标
    keywords: ["ai", "multi-repo", "workspace", "plan", "智能", "规划", "AI 建区", "智能工作区"], // 搜索关键词
    onSelect: (ctx) => { // 选择后直达 AI 智能生成模式
      markCreateScreenOpenedInApp(readClientExplicitHostId());
      ctx.openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID, params: { entry: "ai" } }); // 携带 entry=ai 打开向导
    }, // 结束回调
  }); // 结束命令注册

  const switchFocusedRepoInCommandCenter = async (
    ctx: {
      readonly workspace: { readonly id: string; readonly hostId: string };
      readonly rpc: PluginClientContext["rpc"];
      readonly workspaceLayout?: {
        readonly open?: (
          target: { readonly panelId: string },
          options?: { readonly placement?: { readonly type: "explorer" } },
        ) => unknown;
      };
      readonly openPanel?: (id: string, options?: { readonly workspaceId?: string; readonly location?: "workspace" | "explorer" }) => void;
    },
    direction: "next" | "prev",
  ) => {
    try {
      const res = await ctx.rpc(listMultiRepoWorkspacesRpc, { workspaceIds: [ctx.workspace.id] });
      const meta = res.workspaces.find((item) => item.workspaceId === ctx.workspace.id)?.meta;
      if (!meta || meta.repos.length === 0) return;
      const wsKey = toHostScopedKey(ctx.workspace.hostId, ctx.workspace.id);
      const currentFocused = getUiStoreSnapshot().focusedRepoByWorkspace[wsKey] ?? null;
      const targetRepoId =
        direction === "next"
          ? computeNextRepoId(meta.repos, currentFocused)
          : computePrevRepoId(meta.repos, currentFocused);
      if (targetRepoId) {
        setFocusedRepo(wsKey, targetRepoId);
        openCommandWorkspacePanel(ctx, MULTI_REPO_CHANGES_PANEL_ID, {
          location: "workspace",
          client,
          workspaceId: ctx.workspace.id,
        });
      }
    } catch {
      // 非多仓或离线异常静默降级
    }
  };

  const disposeNextRepoCommand = client.addCommandCenterItem({
    id: "multi-repo-next-repo",
    context: "workspace",
    title: "Next repo",
    icon: "ChevronRight",
    keywords: ["next", "repo", "switch", "下一仓", "切换仓库"],
    onSelect: (ctx) => switchFocusedRepoInCommandCenter(ctx, "next"),
  });

  const disposePrevRepoCommand = client.addCommandCenterItem({
    id: "multi-repo-prev-repo",
    context: "workspace",
    title: "Previous repo",
    icon: "ArrowUpDown",
    keywords: ["prev", "previous", "repo", "switch", "上一仓", "切换仓库"],
    onSelect: (ctx) => switchFocusedRepoInCommandCenter(ctx, "prev"),
  });

  const openCreateScreenFromPanel = () => {
    markCreateScreenOpenedInApp(readClientExplicitHostId());
    clearPendingPlanningTimers();
    client.openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID });
  };

  const MultiRepoChangesPanelView = (props: PluginWorkspacePanelProps) => {
    bindInstanceHostId(props.host?.id);
    return (
      <MultiRepoChangesPanel
        {...props}
        onOpenCreateScreen={openCreateScreenFromPanel}
        onOpenWorkspaceTab={(workspaceId) => {
          cancelPendingPlanningNavigation(props.host?.id);
          openWorkspacePluginPanel(client, MULTI_REPO_CHANGES_PANEL_ID, {
            workspaceId,
            location: "workspace",
          });
        }}
        onOpenPlanningPanel={openPlanningPanel}
      />
    );
  };

  const MultiRepoPlanningPanelView = (props: PluginWorkspacePanelProps) => {
    bindInstanceHostId(props.host?.id);
    return (
      <MultiRepoPlanningPanel
        workspaceId={props.workspaceId}
        host={props.host}
        layout={props.layout}
        theme={props.theme}
        navigation={props.navigation}
        onOpenChangesPanel={openChangesPanel}
        onOpenCreateScreen={openCreateScreenFromPanel}
      />
    );
  };

  const MultiRepoPlanningScreenView = (props: PluginScreenProps) => {
    bindInstanceHostId(props.host?.id);
    const targetWorkspaceId =
      typeof props.params?.workspaceId === "string" ? props.params.workspaceId.trim() : "";
    if (!targetWorkspaceId) {
      return null;
    }
    return (
      <MultiRepoPlanningPanel
        workspaceId={targetWorkspaceId}
        host={props.host}
        layout={props.layout}
        theme={props.theme}
        navigation={props.navigation}
        onOpenChangesPanel={openChangesPanel}
        onOpenCreateScreen={openCreateScreenFromPanel}
      />
    );
  };

  const disposePlanningScreen = client.addScreen({
    id: MULTI_REPO_PLANNING_SCREEN_ID,
    title: "AI 规划与建仓",
    Component: MultiRepoPlanningScreenView,
  });

  const TeamWorkspaceScreenView = (props: PluginScreenProps) => {
    bindInstanceHostId(props.host?.id);
    return (
      <TeamWorkspaceScreen
        {...props}
        onOpenBotConfig={(botId) => {
          client.openScreen({ screenId: BOT_CONFIG_SCREEN_ID, params: { botId } });
        }}
      />
    );
  };

  const BotConfigScreenView = (props: PluginScreenProps) => {
    bindInstanceHostId(props.host?.id);
    return <BotConfigScreen {...props} />;
  };

  const disposeTeamWorkspaceScreen = client.addScreen({
    id: TEAM_WORKSPACE_SCREEN_ID,
    title: "小队工作台",
    Component: TeamWorkspaceScreenView,
  });

  const disposeBotConfigScreen = client.addScreen({
    id: BOT_CONFIG_SCREEN_ID,
    title: "Bot 配置",
    Component: BotConfigScreenView,
  });

  const disposeChangesPanel = client.addWorkspacePanel({
    id: MULTI_REPO_CHANGES_PANEL_ID,
    title: "Multi-Repo Changes",
    icon: "GitCompare",
    locations: ["workspace", "explorer"],
    Component: MultiRepoChangesPanelView,
  });

  const disposePlanningPanel = client.addWorkspacePanel({
    id: MULTI_REPO_PLANNING_PANEL_ID,
    title: "AI 规划与建仓",
    icon: "Bot",
    locations: ["workspace", "explorer"],
    Component: MultiRepoPlanningPanelView,
  });

  const disposeHeaderButtons = registerMultiRepoHeaderButtons(
    client,
    MULTI_REPO_CHANGES_PANEL_ID,
    MULTI_REPO_PLANNING_PANEL_ID,
  );

  // Paseo 0.22 contribute(server) 无 server.paseo；挂载即发非阻塞空载 RPC 让服务端捕获 paseo 句柄（0 工作区或停留在其他插件页同样生效）
  if (typeof client.rpc === "function") {
    void client.rpc(listMultiRepoWorkspacesRpc, { workspaceIds: [] }).catch(() => {});
  }

  // V2：宿主导航视觉隐藏由侧栏单一 createHostNavRailController 统一管控，不再预注入独立 prewarm 避免双 <style> 冲突
  const releaseHostNavPrewarm = () => {};

  // 若宿主在跳转途中触发了旧插件实例卸载并重新调用 contribute(client)，仅同一宿主的新实例接力未过期且尚未完成的规划面板导航
  const pendingNav = getPendingPlanningNavigation();
  if (pendingNav) {
    if (Date.now() >= pendingNav.expiresAt) {
      setPendingPlanningNavigation(null);
    } else {
      const claimStatus = canClaimPendingPlanningNavigation(pendingNav);
      if (claimStatus === "yes") {
        startPlanningNavigationWatch(pendingNav, 16);
      } else if (claimStatus === "probe") {
        probePendingNavigationOwnership(pendingNav);
      }
    }
  }

  return () => {
    disposed = true;
    openedCreateScreenInSession = false;
    clearPendingPlanningTimers();
    releaseHostNavPrewarm(); // 未挂载侧栏时卸载清除预热，已交接时由侧栏释放。
    disposeHeaderButtons();
    disposePlanningPanel();
    disposeBotConfigScreen();
    disposeTeamWorkspaceScreen();
    disposePlanningScreen();
    disposeChangesPanel();
    disposePrevRepoCommand();
    disposeNextRepoCommand();
    disposeAiCommandCenter(); // 改动原因：卸载时释放「AI 建区」Command Center 命令；业务背景：MRA-001 T4；影响范围：插件生命周期清理
    disposeCommandCenter();
    disposeAiSidebarHeader(); // 改动原因：卸载时释放「AI 建区」侧边栏头部入口；业务背景：MRA-001 T4；影响范围：插件生命周期清理
    disposeSidebarHeader();
    disposeSidebarView();
    disposeScreen();
    disposeSettings();
  };
}
