import type { ComponentType } from "react";
import * as pluginClient from "@getpaseo/plugin/client";
import type {
  PluginClientContext,
  PluginScreenProps,
  PluginSidebarViewProps,
  PluginWorkspacePanelProps,
  WorkspaceRef,
} from "@getpaseo/plugin/client";
import { MultiRepoChangesPanel } from "./client/changes/MultiRepoChangesPanel";
import {
  openCommandWorkspacePanel,
  openWorkspacePluginPanel,
} from "./client/panel-navigation";
import { registerMultiRepoHeaderButtons } from "./client/changes/header-button";
import { computeNextRepoId, computePrevRepoId } from "./client/changes/repo-quick-strip-model";
import { RepoSetsScreen } from "./client/settings/RepoSetsScreen";
import { toHostScopedKey } from "./client/sidebar/sidebar-model";
import { getUiStoreSnapshot, setFocusedRepo } from "./client/store/ui-store";
import { listMultiRepoWorkspacesRpc } from "./shared/rpc";
import { isValidExternalWorkspacePanelId } from "./shared/schema";
import { MultiRepoSidebar, navigateAndDismiss } from "./client/sidebar/MultiRepoSidebar";
import { BotConfigScreen } from "./client/bots/BotConfigScreen";
import { CreateWorkspaceScreen } from "./client/wizard/CreateWorkspaceScreen";
import {
  PlanningChatBar,
  PlanningComposerStatusPill,
  type PlanningChatFooterItemProps,
  type PlanningComposerPillItemProps,
} from "./client/wizard/PlanningChatBar";
import { hasWebDom, isMobileOrCompact } from "./shared/layout";
import { buildDchatTwinExternalUrl } from "./shared/sidebar-task-flow";

export const CREATE_MULTI_REPO_SCREEN_ID = "create-multi-repo";
export const MULTI_REPO_SETTINGS_SCREEN_ID = "multi-repo-settings";
export const MULTI_REPO_SIDEBAR_VIEW_ID = "kandev-multi-repo";
export const MULTI_REPO_CHANGES_PANEL_ID = "multi-repo-changes";
export const BOT_CONFIG_SCREEN_ID = "bot-config";
export const PLANNING_CHAT_FOOTER_ITEM_ID = "multi-repo-planning-bar";
export const PLANNING_COMPOSER_PILL_ITEM_ID = "multi-repo-planning-status";

export interface OpenDchatTwinScreenHost {
  readonly openExternalUrl?: unknown;
  readonly serverId?: unknown;
  readonly hostId?: unknown;
  /** 仅保留类型兼容：Paseo 宿主 `client.openScreen` 硬绑定本插件作用域，严禁跨插件盲调。 */
  readonly openScreen?: unknown;
}

export interface OpenDchatTwinScreenOptions {
  readonly hostId?: string | null;
  readonly navSeq?: number;
}

/**
 * 探测并调用宿主 `openExternalUrl` 打开 `paseo://h/<hostId>/plugin/melos-hub/surface/melos-board?param.*`。
 * 宿主 `client.openScreen` 硬绑定调用方插件（`paseo-multi-repo`）且忽略 `pluginId`，
 * 故缺 `hostId` 或缺 `openExternalUrl` 时直接抛出交由 `MultiRepoSidebar` 降级，不再盲调必错的跨插件 `openScreen`。
 */
export function openDchatTwinScreen(
  host: OpenDchatTwinScreenHost,
  dchatItemId?: string,
  options?: OpenDchatTwinScreenOptions,
): Promise<void> | void {
  const rawHostId =
    typeof options?.hostId === "string" && options.hostId.trim()
      ? options.hostId.trim()
      : typeof host.serverId === "string" && host.serverId.trim()
        ? host.serverId.trim()
        : typeof host.hostId === "string" && host.hostId.trim()
          ? host.hostId.trim()
          : null;
  const externalUrl = buildDchatTwinExternalUrl(rawHostId, dchatItemId, options?.navSeq);
  if (!externalUrl) {
    throw new Error("缺少有效 hostId，无法构造跨插件 DChat 智能助理收件箱直达链接");
  }
  const hostOpenExternalUrl = host.openExternalUrl;
  const moduleOpenExternalUrl = (pluginClient as { readonly openExternalUrl?: unknown })
    .openExternalUrl;
  const openExternal =
    typeof hostOpenExternalUrl === "function"
      ? {
          fn: hostOpenExternalUrl as (url: string) => Promise<void> | void,
          receiver: host,
        }
      : typeof moduleOpenExternalUrl === "function"
        ? {
            fn: moduleOpenExternalUrl as (url: string) => Promise<void> | void,
            receiver: pluginClient,
          }
        : null;
  if (!openExternal) {
    throw new Error("宿主未提供 openExternalUrl 能力，交由侧栏降级导航");
  }
  // 保留方法调用时的原始 receiver（host 或 pluginClient），并原样透传同步抛错或异步 Promise 拒绝交由侧栏反馈
  const pending = openExternal.fn.call(openExternal.receiver, externalUrl);
  if (
    pending &&
    (typeof pending === "object" || typeof pending === "function") &&
    typeof (pending as PromiseLike<unknown>).then === "function"
  ) {
    return Promise.resolve(pending).then(() => undefined);
  }
}

/** Paseo 0.22.4 客户端新增的会话内挂载点（@getpaseo/plugin@0.18.1 尚未声明，经运行时能力探测安全接入）。 */
interface PaseoV22ClientExtensions {
  readonly addChatFooterItem?: (contribution: {
    readonly id: string;
    readonly Component: ComponentType<PlanningChatFooterItemProps>;
  }) => () => void;
  readonly addComposerPillItem?: (contribution: {
    readonly id: string;
    readonly title: string;
    readonly Component: ComponentType<PlanningComposerPillItemProps>;
  }) => () => void;
}

/**
 * Paseo 客户端插件入口（统一工作区侧边栏 + 手动多仓新建工作区向导 + 右侧多仓 Diff 面板 + 会话内规划确认卡/状态条）。
 */
export default function contribute(client: PluginClientContext) {
  const disposeSettings = client.addSettingsScreen({
    id: MULTI_REPO_SETTINGS_SCREEN_ID,
    title: "Multi-Repo",
    // Paseo 0.18.1 parsePluginIcon 仅接受 PascalCase Lucide 图标名
    icon: "Layers",
    Component: RepoSetsScreen,
  });

  let instanceHostId: string | null = null;
  const bindInstanceHostId = (hostId?: string | null) => {
    const trimmed = typeof hostId === "string" ? hostId.trim() : "";
    if (trimmed) {
      instanceHostId = trimmed;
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

  const openChangesPanel = (workspaceId: string) => {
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
    return <CreateWorkspaceScreen {...props} />;
  };

  const disposeScreen = client.addScreen({
    id: CREATE_MULTI_REPO_SCREEN_ID,
    title: "手动新建多仓工作区",
    Component: CreateWorkspaceScreenView,
  });

  const MultiRepoSidebarView = (props: PluginSidebarViewProps) => {
    const hasOpenExternalUrl =
      typeof (client as { readonly openExternalUrl?: unknown }).openExternalUrl === "function" ||
      typeof (pluginClient as { readonly openExternalUrl?: unknown }).openExternalUrl === "function";
    return (
      <MultiRepoSidebar
        {...props}
        onOpenCreateScreen={() => {
          navigateAndDismiss(
            () => client.openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID }),
            props.dismiss,
            props.layout,
          );
        }}
        onOpenBotConfigScreen={(botId) => {
          client.openScreen({
            screenId: BOT_CONFIG_SCREEN_ID,
            params: { botId },
          });
          if (isMobileOrCompact(props.layout)) props.dismiss?.();
        }}
        onOpenChangesPanel={openChangesPanel}
        // 非 Web/原生环境仅在探测到 openExternalUrl 时走 paseo://h/<hostId>/... 跨插件深链；
        // Web 端保留跨插件 URL/pending-intent 分支，绝不盲调硬绑定本插件的 client.openScreen
        onOpenDchatTwin={
          !hasWebDom(props.layout) && hasOpenExternalUrl
            ? (dchatItemId, summaryHostId) =>
                openDchatTwinScreen(client, dchatItemId, {
                  hostId:
                    summaryHostId ??
                    props.active?.workspace?.hostId ??
                    props.active?.agent?.hostId ??
                    readClientExplicitHostId(),
                })
            : undefined
        }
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
          navigateAndDismiss(
            () => props.navigation.openWorkspace(targetRef),
            props.dismiss,
            props.layout,
          );
        } catch {
          // 聚焦异常静默隔离，不阻塞后续降级
        }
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
              workspaceLayout?.open?.({ panelId });
            }
          }
        } catch {
          // 低版本宿主不支持 workspaceLayout 或面板未注册时静默降级
        }
      }}
    />
    );
  };

  const disposeSidebarView = client.addSidebarView({
    id: MULTI_REPO_SIDEBAR_VIEW_ID,
    title: "Workspaces (Multi-Repo)",
    description: "个人助理、研发任务流与仓库树，支持搜索会话、单号和待办",
    Component: MultiRepoSidebarView,
  });

  const disposeCommandCenter = client.addCommandCenterItem({
    id: "create-multi-repo-workspace",
    context: "global",
    title: "手动新建多仓工作区",
    icon: "Layers",
    keywords: ["multi-repo", "workspace", "worktree", "手动", "单仓", "多仓", "工作区", "手动新建多仓工作区", "新建工作区"],
    onSelect: (ctx) => {
      ctx.openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID });
    },
  });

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
    client.openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID });
  };

  const MultiRepoChangesPanelView = (props: PluginWorkspacePanelProps) => {
    bindInstanceHostId(props.host?.id);
    return (
      <MultiRepoChangesPanel
        {...props}
        onOpenCreateScreen={openCreateScreenFromPanel}
        onOpenWorkspaceTab={(workspaceId) => {
          openWorkspacePluginPanel(client, MULTI_REPO_CHANGES_PANEL_ID, {
            workspaceId,
            location: "workspace",
          });
        }}
      />
    );
  };

  const BotConfigScreenView = (props: PluginScreenProps) => {
    bindInstanceHostId(props.host?.id);
    return <BotConfigScreen {...props} />;
  };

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

  const disposeHeaderButtons = registerMultiRepoHeaderButtons(
    client,
    MULTI_REPO_CHANGES_PANEL_ID,
  );

  // Paseo 0.22.4 会话内挂载点：对话内轻量确认卡 + 36px 单行进度/失败条 + 轻量状态胶囊兜底（绝不开独立全屏）
  const v22Client = client as unknown as PaseoV22ClientExtensions;
  const disposePlanningChatFooter =
    typeof v22Client.addChatFooterItem === "function"
      ? v22Client.addChatFooterItem({
          id: PLANNING_CHAT_FOOTER_ITEM_ID,
          Component: PlanningChatBar,
        })
      : () => {};
  const disposePlanningStatusPill =
    typeof v22Client.addComposerPillItem === "function"
      ? v22Client.addComposerPillItem({
          id: PLANNING_COMPOSER_PILL_ITEM_ID,
          title: "规划状态",
          Component: PlanningComposerStatusPill,
        })
      : () => {};

  // Paseo 0.22 contribute(server) 无 server.paseo；挂载即发非阻塞空载 RPC 让服务端捕获 paseo 句柄
  if (typeof client.rpc === "function") {
    void client.rpc(listMultiRepoWorkspacesRpc, { workspaceIds: [] }).catch(() => {});
  }

  return () => {
    disposePlanningStatusPill();
    disposePlanningChatFooter();
    disposeHeaderButtons();
    disposeBotConfigScreen();
    disposeChangesPanel();
    disposePrevRepoCommand();
    disposeNextRepoCommand();
    disposeCommandCenter();
    disposeSidebarView();
    disposeScreen();
    disposeSettings();
  };
}
