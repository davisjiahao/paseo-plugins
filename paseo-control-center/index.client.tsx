import { View } from "react-native"; // 引入 React Native 容器组件提供稳定 data-testid 锚点
import type { PluginCleanup } from "@getpaseo/plugin"; // 引入 Paseo 统一清理函数类型
import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client"; // 引入客户端插件上下文与侧边栏属性类型
import { SidebarRow } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 侧边栏单行入口组件
import { PCC_SCREEN_ID, PCC_SETTINGS_SCREEN_ID, PCC_SIDEBAR_ITEM_ID } from "./shared/constants"; // 引入固定路由与入口 ID 常量
import { ControlCenterScreen } from "./client/shell/ControlCenterScreen"; // 引入 4-Tab 主控全屏组件
import { SettingsScreen } from "./client/shell/SettingsScreen"; // 引入轻量三字段 Settings 页组件

// 改动原因：实现 paseo-control-center 客户端统一入口；业务背景：按 DEC-001 仅注册单一侧边栏入口、主全屏路由与轻量 Settings 页并使用 PascalCase Lucide 图标（03 §2.4/§8.2）；影响范围：index.client.tsx

function ControlCenterSidebarEntry({ currentScreen, openScreen }: PluginSidebarItemProps) { // 单一侧边栏入口行组件
  return (
    <View testID="pcc-sidebar-entry">
      <SidebarRow
        icon="SlidersHorizontal" // Paseo 0.18.1 强约束：仅接受 PascalCase Lucide 图标名
        label="Control Center" // 侧边栏展示文案
        active={currentScreen?.screenId === PCC_SCREEN_ID} // 当前处于主控屏幕时高亮
        onPress={() => openScreen({ screenId: PCC_SCREEN_ID })} // 点击打开主全屏 Control Center
      />
    </View>
  );
}

/**
 * Paseo 客户端插件默认入口（单一侧边栏入口 + 4-Tab 主全屏 + 三字段 Settings 页）。
 */
export default function contribute(client: PluginClientContext): PluginCleanup { // 符合 PluginClientContribution 签名
  const disposeScreen = client.addScreen({ // 注册主全屏 Control Center 路由
    id: PCC_SCREEN_ID,
    title: "Control Center",
    Component: ControlCenterScreen,
  });

  const disposeSettings = client.addSettingsScreen({ // 注册轻量三字段 Settings 页
    id: PCC_SETTINGS_SCREEN_ID,
    title: "Control Center",
    icon: "SlidersHorizontal", // PascalCase Lucide 图标名
    Component: SettingsScreen,
  });

  const disposeSidebar = client.addSidebarHeaderItem({ // 注册单一侧边栏入口（严禁额外添加多个侧栏入口）
    id: PCC_SIDEBAR_ITEM_ID,
    title: "Control Center",
    Component: ControlCenterSidebarEntry,
  });

  return () => { // 插件停用或重载时逆序注销全部客户端注册项
    disposeSidebar(); // 注销侧边栏入口
    disposeSettings(); // 注销 Settings 页
    disposeScreen(); // 注销主全屏路由
  };
}
