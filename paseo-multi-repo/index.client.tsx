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
import { prewarmHostHeaderNavCollapse } from "./client/sidebar/host-nav-collapse"; // 激活时即可应用宿主导航的折叠样式。
import { getUiStoreSnapshot } from "./client/store/ui-store"; // 复用侧栏读取的持久化折叠偏好。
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
      // Paseo 0.18.1 parsePluginIcon 仅接受 PascalCase Lucide 图标名；统一为「新建工作区」入口，不再区分「新建多仓」（需求 2）
      icon="FolderPlus"
      label="新建工作区"
      active={currentScreen?.screenId === CREATE_MULTI_REPO_SCREEN_ID}
      onPress={() => openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID })}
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

  const disposeScreen = client.addScreen({
    id: CREATE_MULTI_REPO_SCREEN_ID,
    // 统一为「新建工作区」，内部提供单仓库 / 多仓库模式选择（需求 2）
    title: "新建工作区",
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
    title: "Workspaces (Multi-Repo)",
    description: "单仓与多仓统一工作区列表（含固定对话/Bots、repo 新建会话与子会话默认折叠）",
    Component: MultiRepoSidebarView,
  });

  const disposeSidebarHeader = client.addSidebarHeaderItem({
    id: "new-multi-repo-workspace",
    title: "新建工作区",
    Component: CreateMultiRepoSidebarHeaderItem,
  });

  const disposeCommandCenter = client.addCommandCenterItem({
    id: "create-multi-repo-workspace",
    context: "global",
    title: "新建工作区",
    // Paseo 0.18.1 parsePluginIcon 仅接受 PascalCase Lucide 图标名；修复 Command Center 入口注册校验失败（影响全局命令面板）
    icon: "Layers",
    keywords: ["multi-repo", "workspace", "worktree", "单仓", "多仓", "工作区", "新建工作区"],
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

  const releaseHostNavPrewarm = prewarmHostHeaderNavCollapse(getUiStoreSnapshot().hostHeaderNavCollapsed); // 在同步激活返回前应用折叠，侧栏挂载即可接手。

  return () => {
    releaseHostNavPrewarm(); // 未挂载侧栏时卸载清除预热，已交接时由侧栏释放。
    disposeHeaderButtons();
    disposeChangesPanel();
    disposeCommandCenter();
    disposeSidebarHeader();
    disposeSidebarView();
    disposeScreen();
    disposeSettings();
  };
}
