// 改动原因：MOB001-T01 跨端布局分流与头部去重单测（TC-MOB001-MR-04 / CONTRACT-MOB001-shared-01 / CONTRACT-MOB001-multi-repo-03）；业务背景：校验 isMobileOrCompact / hasWebDom 全矩阵及双 HeaderItem 在移动/紧凑端返回 null 仅在 web+!compact 渲染 SidebarRow；影响范围：shared/layout.ts 与 index.client.tsx
import assert from "node:assert/strict"; // 引入严格断言验证布局判定与组件输出
import fs from "node:fs"; // 引入文件系统创建测试期临时 stub 文件并清理
import { registerHooks } from "node:module"; // 引入模块钩子隔离 Node 单测中的宿主 UI 与重型子视图依赖
import os from "node:os"; // 引入系统临时目录隔离测试期 stub，不污染工作区
import path from "node:path"; // 引入路径工具拼接临时 stub 路径
import test from "node:test"; // 引入 Node 内置测试运行器
import { pathToFileURL } from "node:url"; // 将本地临时文件路径转为 file:// URL 供 ESM/tsx 解析
import { isValidElement } from "react"; // 引入 React 元素校验函数确认返回值是合法 React 元素
import type { PluginSidebarItemProps } from "@getpaseo/plugin/client"; // 引入真实宿主侧边栏入口 Props 类型

const rnStubUrl = new URL("./helpers/react-native-stub.ts", import.meta.url).href; // 复用仓库既有 react-native 平台 stub
const tempStubDir = fs.mkdtempSync(path.join(os.tmpdir(), "mob001-t01-stubs-")); // 在系统临时目录创建单测专用 stub 目录

function writeTempStub(fileName: string, content: string): string { // 写入临时 stub 模块并返回 file:// URL
  const filePath = path.join(tempStubDir, fileName);
  fs.writeFileSync(filePath, content, "utf8");
  return pathToFileURL(filePath).href;
}

const uiStubUrl = writeTempStub( // 构造导出 SidebarRow 标记组件的真实临时模块，跨 ESM/CJS 双实例共享同一函数引用
  "plugin-ui-stub.ts",
  [
    "const g = globalThis as Record<string, unknown>;",
    "export const SidebarRow = (g.__MOB001_TEST_SIDEBAR_ROW__ ??= function SidebarRow() { return null; });",
    "export const Icon = () => null;",
    "export const Modal = Object.assign(() => null, { Content: () => null });",
    "export const ScrollView = () => null;",
    "export const FlatList = () => null;",
    "export const TextInput = () => null;",
    "export function useToast() { return { show() {}, error() {} }; }",
  ].join("\n"),
);

// 构造 index.client.tsx 引用的子页面轻量替身，避免单测加载全量 3000+ 行侧栏与向导 UI
const indexChildStubs: ReadonlyMap<string, string> = new Map([
  ["./client/changes/MultiRepoChangesPanel", writeTempStub("changes-panel.ts", "export function MultiRepoChangesPanel() { return null; }\n")],
  ["./client/changes/header-button", writeTempStub("header-button.ts", "export function registerMultiRepoHeaderButtons() { return () => {}; }\n")],
  ["./client/settings/RepoSetsScreen", writeTempStub("repo-sets.ts", "export function RepoSetsScreen() { return null; }\n")],
  ["./client/sidebar/MultiRepoSidebar", writeTempStub("sidebar.ts", "export function MultiRepoSidebar() { return null; }\n")],
  ["./client/wizard/CreateWorkspaceScreen", writeTempStub("create-screen.ts", "export function CreateWorkspaceScreen() { return null; }\n")],
  ["./client/wizard/PlanningChatBar", writeTempStub("planning-chat-bar.ts", "export function PlanningChatBar() { return null; }\nexport function PlanningComposerStatusPill() { return null; }\n")],
]);

const hooks = registerHooks({ // 注册 ESM 解析钩子，确保 index.client.tsx 可在 Node 中直接加载执行
  resolve(specifier, context, nextResolve) { // 拦截宿主 UI、react-native 与 index.client 子视图
    if (specifier === "@getpaseo/plugin/client/ui") { // 拦截宿主空实现 UI 包并替换为带 SidebarRow 的虚拟模块
      return { url: uiStubUrl, shortCircuit: true };
    }
    if (specifier === "react-native" && context.parentURL?.includes("/client/")) { // 拦截 client 模块对 react-native Flow 源码的依赖
      return { url: rnStubUrl, shortCircuit: true };
    }
    if (context.parentURL?.endsWith("/index.client.tsx")) { // 仅在 index.client.tsx 导入子视图时返回轻量替身
      const stubUrl = indexChildStubs.get(specifier);
      if (stubUrl) {
        return { url: stubUrl, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context); // 其余模块（含 ../shared/layout 与 ../index.client）走真实解析
  },
});

const LAYOUT_MATRIX = [ // 全矩阵覆盖 android/ios/web × compact: true/false（CONTRACT-MOB001-shared-01）
  { platform: "android", compact: true, expectedMobileOrCompact: true, expectedWebPlatform: false },
  { platform: "android", compact: false, expectedMobileOrCompact: true, expectedWebPlatform: false },
  { platform: "ios", compact: true, expectedMobileOrCompact: true, expectedWebPlatform: false },
  { platform: "ios", compact: false, expectedMobileOrCompact: true, expectedWebPlatform: false },
  { platform: "web", compact: true, expectedMobileOrCompact: true, expectedWebPlatform: true },
  { platform: "web", compact: false, expectedMobileOrCompact: false, expectedWebPlatform: true },
] as const;

/** 临时覆盖 globalThis.document / window，并在回调结束后严格还原原全局状态。 */
function withFakeDomGlobals(
  globals: { readonly hasDocument: boolean; readonly hasWindow: boolean },
  fn: () => void,
): void {
  const g = globalThis as Record<string, unknown>;
  const hadDoc = Object.prototype.hasOwnProperty.call(g, "document");
  const prevDocDesc = Object.getOwnPropertyDescriptor(g, "document");
  const hadWin = Object.prototype.hasOwnProperty.call(g, "window");
  const prevWinDesc = Object.getOwnPropertyDescriptor(g, "window");

  if (globals.hasDocument) {
    Object.defineProperty(g, "document", { value: {}, configurable: true, writable: true });
  } else {
    delete g.document;
  }
  if (globals.hasWindow) {
    Object.defineProperty(g, "window", { value: {}, configurable: true, writable: true });
  } else {
    delete g.window;
  }

  try {
    fn();
  } finally {
    if (hadDoc && prevDocDesc) {
      Object.defineProperty(g, "document", prevDocDesc);
    } else {
      delete g.document;
    }
    if (hadWin && prevWinDesc) {
      Object.defineProperty(g, "window", prevWinDesc);
    } else {
      delete g.window;
    }
  }
}

/** 构造符合 PluginSidebarItemProps 契约的测试 props。 */
function makeSidebarItemProps(
  layout: PluginSidebarItemProps["layout"] | undefined,
  overrides?: {
    readonly currentScreen?: PluginSidebarItemProps["currentScreen"];
    readonly openScreen?: PluginSidebarItemProps["openScreen"];
  },
): PluginSidebarItemProps {
  return {
    theme: {} as PluginSidebarItemProps["theme"],
    host: { id: "host-1", label: "Host 1" },
    layout: layout as PluginSidebarItemProps["layout"],
    currentScreen: overrides?.currentScreen ?? null,
    openScreen: overrides?.openScreen ?? (() => {}),
    openPopover: () => {},
  };
}

test("MOB001-T01: shared/layout 正交判定与双 SidebarHeaderItem 跨端去重", async (t) => {
  t.after(() => {
    hooks.deregister(); // 测试结束卸载钩子避免污染
    delete (globalThis as Record<string, unknown>).__MOB001_TEST_SIDEBAR_ROW__; // 清理测试标记全局引用
    fs.rmSync(tempStubDir, { recursive: true, force: true }); // 清理系统临时目录 stub 文件
  });

  const layoutMod = await import("../shared/layout"); // 导入待测共享布局模块
  const uiStubMod = await import("@getpaseo/plugin/client/ui"); // 导入测试期 SidebarRow 标记组件用于元素身份断言
  const indexMod = await import("../index.client"); // 导入客户端入口校验导出的双头部组件与默认 contribute

  await t.test("isMobileOrCompact 与 hasWebDom 覆盖全平台/紧凑矩阵、undefined 兜底及 DOM polyfill 隔离", () => {
    const { isMobileOrCompact, hasWebDom } = layoutMod;

    // 1. 缺省 / null / 部分缺失兜底：保守视为移动端或紧凑态且无 Web DOM
    assert.equal(isMobileOrCompact(undefined), true);
    assert.equal(isMobileOrCompact(null), true);
    assert.equal(isMobileOrCompact({}), true);

    withFakeDomGlobals({ hasDocument: true, hasWindow: true }, () => {
      assert.equal(hasWebDom(undefined), false);
      assert.equal(hasWebDom(null), false);
      assert.equal(hasWebDom({}), false);

      // 2. 存在模拟 document/window polyfill 时，android/ios 的 hasWebDom 仍必须严格返回 false
      for (const row of LAYOUT_MATRIX) {
        const layout = { platform: row.platform, compact: row.compact };
        assert.equal(
          isMobileOrCompact(layout),
          row.expectedMobileOrCompact,
          `isMobileOrCompact(${JSON.stringify(layout)}) 预期=${row.expectedMobileOrCompact}`,
        );
        assert.equal(
          hasWebDom(layout),
          row.expectedWebPlatform,
          `存在 DOM polyfill 时 hasWebDom(${JSON.stringify(layout)}) 预期=${row.expectedWebPlatform}`,
        );
      }
    });

    // 3. 缺失 document 或 window 时，即使 platform === "web" 也必须返回 hasWebDom === false
    for (const domCase of [
      { hasDocument: false, hasWindow: true },
      { hasDocument: true, hasWindow: false },
      { hasDocument: false, hasWindow: false },
    ] as const) {
      withFakeDomGlobals(domCase, () => {
        for (const row of LAYOUT_MATRIX) {
          const layout = { platform: row.platform, compact: row.compact };
          assert.equal(
            hasWebDom(layout),
            false,
            `缺 DOM(${JSON.stringify(domCase)}) 时 hasWebDom(${JSON.stringify(layout)}) 必须为 false`,
          );
        }
      });
    }
  });

  await t.test("已清理宿主侧边栏头部双建区重复入口，仅保留 Command Center 手动新建多仓工作区", async () => {
    const { getUiStoreSnapshot } = await import("../client/store/ui-store");
    const beforeCollapsed = getUiStoreSnapshot().hostHeaderNavCollapsed;
    const modRecord = indexMod as unknown as Record<string, unknown>;
    assert.equal(modRecord.CreateMultiRepoSidebarHeaderItem, undefined, "不得再导出 CreateMultiRepoSidebarHeaderItem");
    assert.equal(modRecord.AiCreateMultiRepoSidebarHeaderItem, undefined, "不得再导出 AiCreateMultiRepoSidebarHeaderItem");

    const registeredHeaderItems: Array<{ id: string; Component: unknown }> = [];
    const registeredCommands: Array<{ id: string; title: string }> = [];
    const fakeClient = {
      addSettingsScreen: () => () => {},
      addScreen: () => () => {},
      addSidebarView: () => () => {},
      addSidebarHeaderItem: (item: { id: string; Component: unknown }) => {
        registeredHeaderItems.push(item);
        return () => {};
      },
      addCommandCenterItem: (item: { id: string; title: string }) => {
        registeredCommands.push(item);
        return () => {};
      },
      addWorkspacePanel: () => () => {},
      addHeaderButton: () => () => {},
    };
    const dispose = indexMod.default(fakeClient as never);
    assert.equal(typeof dispose, "function");
    assert.deepEqual(registeredHeaderItems, [], "不得再向宿主侧边栏头部注册重复建区入口");
    assert.equal(
      registeredCommands.some((cmd) => cmd.id === "ai-create-multi-repo-workspace"),
      false,
      "Command Center 必须移除「AI 建区」命令",
    );
    const manualCmd = registeredCommands.find((cmd) => cmd.id === "create-multi-repo-workspace");
    assert.ok(manualCmd, "Command Center 必须保留手动新建多仓命令");
    assert.equal(manualCmd?.title, "手动新建多仓工作区");
    assert.equal(getUiStoreSnapshot().hostHeaderNavCollapsed, beforeCollapsed);
    dispose();
    assert.equal(getUiStoreSnapshot().hostHeaderNavCollapsed, beforeCollapsed);
  });

  await t.test("Batch 2: 下线独立规划大屏与看门狗，挂载 addChatFooterItem + addComposerPillItem 且低版本宿主安全降级", () => {
    const modRecord = indexMod as unknown as Record<string, unknown>;
    assert.equal(modRecord.MULTI_REPO_PLANNING_PANEL_ID, undefined, "不得再导出 MULTI_REPO_PLANNING_PANEL_ID");
    assert.equal(modRecord.MULTI_REPO_PLANNING_SCREEN_ID, undefined, "不得再导出 MULTI_REPO_PLANNING_SCREEN_ID");

    const screens: string[] = [];
    const panels: string[] = [];
    const chatFooters: string[] = [];
    const composerPills: Array<{ id: string; title: string }> = [];
    let chatFooterDisposed = false;
    let composerPillDisposed = false;
    let capturedSidebarComp: ((props: unknown) => { props?: Record<string, unknown> }) | null = null;

    const v22Client = {
      addSettingsScreen: () => () => {},
      addScreen: (s: { id: string }) => {
        screens.push(s.id);
        return () => {};
      },
      addSidebarView: (v: { Component: (props: unknown) => { props?: Record<string, unknown> } }) => {
        capturedSidebarComp = v.Component;
        return () => {};
      },
      addCommandCenterItem: () => () => {},
      addWorkspacePanel: (p: { id: string }) => {
        panels.push(p.id);
        return () => {};
      },
      addHeaderButton: () => () => {},
      addChatFooterItem: (item: { id: string }) => {
        chatFooters.push(item.id);
        return () => {
          chatFooterDisposed = true;
        };
      },
      addComposerPillItem: (item: { id: string; title: string }) => {
        composerPills.push({ id: item.id, title: item.title });
        return () => {
          composerPillDisposed = true;
        };
      },
    };

    const disposeV22 = indexMod.default(v22Client as never);
    assert.deepEqual(screens, [indexMod.CREATE_MULTI_REPO_SCREEN_ID, indexMod.BOT_CONFIG_SCREEN_ID]);
    assert.deepEqual(panels, [indexMod.MULTI_REPO_CHANGES_PANEL_ID]);
    assert.deepEqual(chatFooters, [indexMod.PLANNING_CHAT_FOOTER_ITEM_ID]);
    assert.deepEqual(composerPills, [{ id: indexMod.PLANNING_COMPOSER_PILL_ITEM_ID, title: "规划状态" }]);

    // 侧栏视图不再接收旧规划大屏强跳回调
    assert.ok(capturedSidebarComp);
    const sidebarEl = (capturedSidebarComp as (props: unknown) => { props?: Record<string, unknown> })({
      theme: {},
      layout: { platform: "web", compact: false },
      active: { workspace: null, agent: null },
      navigation: { openWorkspace: () => {}, openAgent: () => {}, openTerminal: () => {}, openProject: () => {} },
      dismiss: () => {},
    });
    assert.equal(sidebarEl?.props?.onOpenPlanningPanel, undefined, "MultiRepoSidebar 不得再透传 onOpenPlanningPanel");
    assert.equal((globalThis as Record<string, unknown>).__paseoMultiRepoPendingPlanningNav, undefined);

    disposeV22();
    assert.equal(chatFooterDisposed, true, "插件卸载时必须清理 addChatFooterItem");
    assert.equal(composerPillDisposed, true, "插件卸载时必须清理 addComposerPillItem");

    // 低版本宿主（无 addChatFooterItem / addComposerPillItem）必须静默降级零抛错
    const legacyClient = {
      addSettingsScreen: () => () => {},
      addScreen: () => () => {},
      addSidebarView: () => () => {},
      addCommandCenterItem: () => () => {},
      addWorkspacePanel: () => () => {},
      addHeaderButton: () => () => {},
    };
    const disposeLegacy = indexMod.default(legacyClient as never);
    disposeLegacy();
  });
});
