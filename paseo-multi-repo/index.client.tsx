import type {
  PluginClientContext,
  PluginSidebarItemProps,
  PluginSidebarViewProps,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { MultiRepoChangesPanel } from "./client/changes/MultiRepoChangesPanel";
import { registerMultiRepoHeaderButtons } from "./client/changes/header-button";
import { RepoSetsScreen } from "./client/settings/RepoSetsScreen";
import { MultiRepoSidebar } from "./client/sidebar/MultiRepoSidebar";
import { CreateWorkspaceScreen } from "./client/wizard/CreateWorkspaceScreen";

export const CREATE_MULTI_REPO_SCREEN_ID = "create-multi-repo";
export const MULTI_REPO_SETTINGS_SCREEN_ID = "multi-repo-settings";
export const MULTI_REPO_SIDEBAR_VIEW_ID = "kandev-multi-repo";
export const MULTI_REPO_CHANGES_PANEL_ID = "multi-repo-changes";

function CreateMultiRepoSidebarHeaderItem({
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  return (
    <SidebarRow
      // Paseo 0.18.1 parsePluginIcon 仅接受 PascalCase Lucide 图标名；修复侧边栏新建入口图标解析（影响侧边栏头部入口）
      icon="FolderPlus"
      label="新建多仓工作区"
      active={currentScreen?.screenId === CREATE_MULTI_REPO_SCREEN_ID}
      onPress={() => openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID })}
    />
  );
}

/**
 * Paseo 客户端插件入口（Wave 3A：T5 设置页/创建向导 + T6 KanDev/Atrium 统一侧边栏）。
 */
export default function contribute(client: PluginClientContext) {
  const disposeSettings = client.addSettingsScreen({
    id: MULTI_REPO_SETTINGS_SCREEN_ID,
    title: "Multi-Repo",
    // Paseo 0.18.1 parsePluginIcon 仅接受 PascalCase Lucide 图标名；修复设置页注册抛错导致的客户端插件加载崩溃（影响全插件入口）
    icon: "Layers",
    Component: RepoSetsScreen,
  });

  const disposeScreen = client.addScreen({
    id: CREATE_MULTI_REPO_SCREEN_ID,
    title: "新建多仓工作区",
    Component: CreateWorkspaceScreen,
  });

  const MultiRepoSidebarView = (props: PluginSidebarViewProps) => (
    <MultiRepoSidebar
      {...props}
      onOpenCreateScreen={() => client.openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID })}
      onOpenChangesPanel={(workspaceId) => {
        try {
          client.openPanel(MULTI_REPO_CHANGES_PANEL_ID, {
            workspaceId,
            location: "workspace",
          });
        } catch {
          // 右侧 Diff 面板（T7）尚未注册时静默忽略
        }
      }}
    />
  );

  const disposeSidebarView = client.addSidebarView({
    id: MULTI_REPO_SIDEBAR_VIEW_ID,
    title: "Multi-Repo (KanDev + Atrium)",
    description: "多项目工作区 3 级树 + Atrium 风格单仓会话（子会话默认折叠）",
    Component: MultiRepoSidebarView,
  });

  const disposeSidebarHeader = client.addSidebarHeaderItem({
    id: "new-multi-repo-workspace",
    title: "新建多仓工作区",
    Component: CreateMultiRepoSidebarHeaderItem,
  });

  const disposeCommandCenter = client.addCommandCenterItem({
    id: "create-multi-repo-workspace",
    context: "global",
    title: "新建多仓工作区",
    // Paseo 0.18.1 parsePluginIcon 仅接受 PascalCase Lucide 图标名；修复 Command Center 入口注册校验失败（影响全局命令面板）
    icon: "Layers",
    keywords: ["multi-repo", "workspace", "worktree", "多仓", "工作区"],
    onSelect: (ctx) => {
      ctx.openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID });
    },
  });

  const MultiRepoChangesPanelView = (props: PluginWorkspacePanelProps) => (
    <MultiRepoChangesPanel
      {...props}
      onOpenCreateScreen={() => client.openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID })}
      onOpenWorkspaceTab={(workspaceId) =>
        client.openPanel(MULTI_REPO_CHANGES_PANEL_ID, {
          workspaceId,
          location: "workspace",
        })
      }
    />
  );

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

  return () => {
    disposeHeaderButtons();
    disposeChangesPanel();
    disposeCommandCenter();
    disposeSidebarHeader();
    disposeSidebarView();
    disposeScreen();
    disposeSettings();
  };
}
