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
import { isMobileOrCompact } from "./shared/layout"; // 改动原因：引入跨端正交布局判定函数（MOB001-T01）；业务背景：供侧边栏头部入口按 layout 分流隐藏重复入口；影响范围：CreateMultiRepoSidebarHeaderItem 与 AiCreateMultiRepoSidebarHeaderItem

export const CREATE_MULTI_REPO_SCREEN_ID = "create-multi-repo";
export const MULTI_REPO_SETTINGS_SCREEN_ID = "multi-repo-settings";
export const MULTI_REPO_SIDEBAR_VIEW_ID = "kandev-multi-repo";
export const MULTI_REPO_CHANGES_PANEL_ID = "multi-repo-changes";

export function CreateMultiRepoSidebarHeaderItem({ // 改动原因：导出组件并接入 layout 跨端分流（MOB001-T01）；业务背景：避免移动/紧凑端与侧栏内置入口重复渲染，并供单测直接断言；影响范围：侧边栏头部「新建工作区」入口
  currentScreen,
  openScreen,
  layout, // 改动原因：从 PluginSidebarItemProps 解构宿主 layout；业务背景：获取 platform 与 compact 判定移动/紧凑态；影响范围：CreateMultiRepoSidebarHeaderItem
}: PluginSidebarItemProps) {
  if (isMobileOrCompact(layout)) return null; // 改动原因：android/ios 与 web+compact 下返回 null 隐藏重复头部建区入口（MOB001-T01）；业务背景：移动端与紧凑抽屉已有独立建区入口且不篡改 web+!compact 的 hostHeaderNavCollapsed 偏好；影响范围：移动与紧凑端仅保留单一建区入口
  return (
    <SidebarRow
      // Paseo 0.18.1 parsePluginIcon 仅接受 PascalCase Lucide 图标名；统一为「新建工作区」入口，不再区分「新建多仓」（需求 2）
      icon="FolderPlus"
      label="新建工作区"
      active={currentScreen?.screenId === CREATE_MULTI_REPO_SCREEN_ID && currentScreen?.params?.entry !== "ai"} // 改动原因：与「AI 建区」入口互斥高亮；业务背景：MRA-001 双入口；影响范围：侧边栏头部高亮态
      onPress={() => openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID })}
    />
  );
}

/** 改动原因：新增 MRA-001 侧边栏头部「AI 建区」直达入口；业务背景：一键进入新建工作区页的 AI 智能生成模式；影响范围：宿主侧边栏头部入口列表 */
export function AiCreateMultiRepoSidebarHeaderItem({ // 改动原因：导出组件并接入 layout 跨端分流（MOB001-T01）；业务背景：避免移动/紧凑端与侧栏内置 AI 建区入口重复渲染，并供单测直接断言；影响范围：侧边栏头部「AI 建区」入口
  currentScreen, // 当前激活屏幕状态
  openScreen, // 宿主路由跳转方法
  layout, // 改动原因：从 PluginSidebarItemProps 解构宿主 layout；业务背景：获取 platform 与 compact 判定移动/紧凑态；影响范围：AiCreateMultiRepoSidebarHeaderItem
}: PluginSidebarItemProps) {
  if (isMobileOrCompact(layout)) return null; // 改动原因：android/ios 与 web+compact 下返回 null 隐藏重复头部 AI 建区入口（MOB001-T01）；业务背景：移动端与紧凑抽屉已有独立 AI 建区入口且不篡改 web+!compact 的 hostHeaderNavCollapsed 偏好；影响范围：移动与紧凑端仅保留单一 AI 建区入口
  return (
    <SidebarRow
      icon="Bot" // 严守 tests/client-icons.test.ts 白名单 PascalCase 图标名
      label="AI 建区" // 简明入口文案
      active={currentScreen?.screenId === CREATE_MULTI_REPO_SCREEN_ID && currentScreen?.params?.entry === "ai"} // 命中 entry=ai 时高亮
      onPress={() => openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID, params: { entry: "ai" } })} // 携带 entry=ai 直达 AI 模式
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
      onOpenCreateScreen={() => { // 改动原因：MOB001-T02 由 MultiRepoSidebarView 作为 #1 单一 dismiss 所有者；业务背景：确保新建工作区路由跳转成功后仅移动/紧凑态收起侧栏抽屉；影响范围：MultiRepoSidebarView onOpenCreateScreen
        client.openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID }); // 先执行宿主新建工作区路由跳转，抛错时不触达下方 dismiss
        if (isMobileOrCompact(props.layout)) props.dismiss?.(); // 仅移动/紧凑端在同步跳转无抛错后调用 dismiss 收起抽屉 1 次
      }} // 结束 #1 新建工作区导航包装
      onOpenAiCreateScreen={() => { // 改动原因：MOB001-T02 由 MultiRepoSidebarView 作为 #2 单一 dismiss 所有者；业务背景：确保 AI 建区路由跳转成功后仅移动/紧凑态收起侧栏抽屉；影响范围：MultiRepoSidebarView onOpenAiCreateScreen
        client.openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID, params: { entry: "ai" } }); // 先携带 entry=ai 跳转向导，抛错时不触达下方 dismiss
        if (isMobileOrCompact(props.layout)) props.dismiss?.(); // 仅移动/紧凑端在同步跳转无抛错后调用 dismiss 收起抽屉 1 次
      }} // 结束 #2 AI 建区导航包装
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
      ctx.openScreen({ screenId: CREATE_MULTI_REPO_SCREEN_ID, params: { entry: "ai" } }); // 携带 entry=ai 打开向导
    }, // 结束回调
  }); // 结束命令注册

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
    disposeAiCommandCenter(); // 改动原因：卸载时释放「AI 建区」Command Center 命令；业务背景：MRA-001 T4；影响范围：插件生命周期清理
    disposeCommandCenter();
    disposeAiSidebarHeader(); // 改动原因：卸载时释放「AI 建区」侧边栏头部入口；业务背景：MRA-001 T4；影响范围：插件生命周期清理
    disposeSidebarHeader();
    disposeSidebarView();
    disposeScreen();
    disposeSettings();
  };
}
