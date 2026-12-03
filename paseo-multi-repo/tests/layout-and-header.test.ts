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
  ["./client/wizard/MultiRepoPlanningPanel", writeTempStub("planning-panel.ts", "export function MultiRepoPlanningPanel() { return null; }\n")],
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

  await t.test("CreateMultiRepoSidebarHeaderItem 与 AiCreateMultiRepoSidebarHeaderItem 跨端返回 null 仅在 web+!compact 渲染 SidebarRow", () => {
    const {
      CreateMultiRepoSidebarHeaderItem,
      AiCreateMultiRepoSidebarHeaderItem,
      CREATE_MULTI_REPO_SCREEN_ID,
    } = indexMod as unknown as {
      CreateMultiRepoSidebarHeaderItem?: (props: PluginSidebarItemProps) => { type?: unknown; props?: Record<string, unknown> } | null;
      AiCreateMultiRepoSidebarHeaderItem?: (props: PluginSidebarItemProps) => { type?: unknown; props?: Record<string, unknown> } | null;
      CREATE_MULTI_REPO_SCREEN_ID: string;
    };

    assert.equal(typeof CreateMultiRepoSidebarHeaderItem, "function", "必须导出 CreateMultiRepoSidebarHeaderItem");
    assert.equal(typeof AiCreateMultiRepoSidebarHeaderItem, "function", "必须导出 AiCreateMultiRepoSidebarHeaderItem");

    // 1. android/ios（compact true/false）、web+compact 与 undefined 均必须返回 null（避免与侧栏内建区按钮重复）
    const hiddenLayouts: Array<PluginSidebarItemProps["layout"] | undefined> = [
      { platform: "android", compact: true },
      { platform: "android", compact: false },
      { platform: "ios", compact: true },
      { platform: "ios", compact: false },
      { platform: "web", compact: true },
      undefined,
    ];

    for (const layout of hiddenLayouts) {
      assert.equal(
        CreateMultiRepoSidebarHeaderItem!(makeSidebarItemProps(layout)),
        null,
        `CreateMultiRepoSidebarHeaderItem(${JSON.stringify(layout)}) 应返回 null`,
      );
      assert.equal(
        AiCreateMultiRepoSidebarHeaderItem!(makeSidebarItemProps(layout)),
        null,
        `AiCreateMultiRepoSidebarHeaderItem(${JSON.stringify(layout)}) 应返回 null`,
      );
    }

    // 2. web + !compact：两个入口均正常返回 SidebarRow，且 icon/label/active/onPress 与基线完全一致
    const openedScreens: Array<{ screenId: string; params?: Record<string, string> }> = [];
    const createElDefault = CreateMultiRepoSidebarHeaderItem!(
      makeSidebarItemProps(
        { platform: "web", compact: false },
        { currentScreen: null, openScreen: (input) => openedScreens.push(input) },
      ),
    );
    assert.ok(createElDefault, "web+!compact 下 CreateMultiRepoSidebarHeaderItem 不应返回 null");
    assert.equal(isValidElement(createElDefault), true);
    assert.equal(createElDefault.type, uiStubMod.SidebarRow);
    assert.equal(createElDefault.props?.icon, "FolderPlus");
    assert.equal(createElDefault.props?.label, "新建工作区");
    assert.equal(createElDefault.props?.active, false);
    (createElDefault.props?.onPress as () => void)();
    assert.deepEqual(openedScreens, [{ screenId: CREATE_MULTI_REPO_SCREEN_ID }]);

    // 互斥高亮：普通新建工作区高亮 vs AI 建区高亮
    const createElActive = CreateMultiRepoSidebarHeaderItem!(
      makeSidebarItemProps(
        { platform: "web", compact: false },
        { currentScreen: { screenId: CREATE_MULTI_REPO_SCREEN_ID, params: {} } },
      ),
    );
    assert.equal(createElActive?.props?.active, true);
    const createElInactiveWhenAi = CreateMultiRepoSidebarHeaderItem!(
      makeSidebarItemProps(
        { platform: "web", compact: false },
        { currentScreen: { screenId: CREATE_MULTI_REPO_SCREEN_ID, params: { entry: "ai" } } },
      ),
    );
    assert.equal(createElInactiveWhenAi?.props?.active, false);

    openedScreens.length = 0;
    const aiElInactive = AiCreateMultiRepoSidebarHeaderItem!(
      makeSidebarItemProps(
        { platform: "web", compact: false },
        {
          currentScreen: { screenId: CREATE_MULTI_REPO_SCREEN_ID, params: {} },
          openScreen: (input) => openedScreens.push(input),
        },
      ),
    );
    assert.ok(aiElInactive, "web+!compact 下 AiCreateMultiRepoSidebarHeaderItem 不应返回 null");
    assert.equal(isValidElement(aiElInactive), true);
    assert.equal(aiElInactive.type, uiStubMod.SidebarRow);
    assert.equal(aiElInactive.props?.icon, "Bot");
    assert.equal(aiElInactive.props?.label, "AI 建区");
    assert.equal(aiElInactive.props?.active, false);
    (aiElInactive.props?.onPress as () => void)();
    assert.deepEqual(openedScreens, [{ screenId: CREATE_MULTI_REPO_SCREEN_ID, params: { entry: "ai" } }]);

    const aiElActive = AiCreateMultiRepoSidebarHeaderItem!(
      makeSidebarItemProps(
        { platform: "web", compact: false },
        { currentScreen: { screenId: CREATE_MULTI_REPO_SCREEN_ID, params: { entry: "ai" } } },
      ),
    );
    assert.equal(aiElActive?.props?.active, true);
  });

  await t.test("默认导出 contribute 保持注册双头部入口且不改写 hostHeaderNavCollapsed 偏好", async () => {
    const { getUiStoreSnapshot } = await import("../client/store/ui-store");
    const beforeCollapsed = getUiStoreSnapshot().hostHeaderNavCollapsed;
    const registeredHeaderItems: Array<{ id: string; Component: unknown }> = [];
    const fakeClient = {
      addSettingsScreen: () => () => {},
      addScreen: () => () => {},
      addSidebarView: () => () => {},
      addSidebarHeaderItem: (item: { id: string; Component: unknown }) => {
        registeredHeaderItems.push(item);
        return () => {};
      },
      addCommandCenterItem: () => () => {},
      addWorkspacePanel: () => () => {},
      addHeaderButton: () => () => {},
    };
    const dispose = indexMod.default(fakeClient as never);
    assert.equal(typeof dispose, "function");
    assert.deepEqual(
      registeredHeaderItems.map((item) => item.id),
      ["new-multi-repo-workspace", "ai-create-multi-repo-workspace"],
    );
    assert.equal(registeredHeaderItems[0]?.Component, indexMod.CreateMultiRepoSidebarHeaderItem);
    assert.equal(registeredHeaderItems[1]?.Component, indexMod.AiCreateMultiRepoSidebarHeaderItem);
    assert.equal(getUiStoreSnapshot().hostHeaderNavCollapsed, beforeCollapsed);
    dispose();
    assert.equal(getUiStoreSnapshot().hostHeaderNavCollapsed, beforeCollapsed);
  });

  await t.test("MRA-002: contribute 卸载重挂载后新实例接力完成 openPanel 且不重复 history.back", async () => {
    const g = globalThis as Record<string, unknown>;
    const hadLoc = Object.prototype.hasOwnProperty.call(g, "location");
    const prevLocDesc = Object.getOwnPropertyDescriptor(g, "location");
    const hadWin = Object.prototype.hasOwnProperty.call(g, "window");
    const prevWinDesc = Object.getOwnPropertyDescriptor(g, "window");

    let currentPathname = "/h/srv_1/plugin/paseo-multi-repo/surface/create-multi-repo";
    let historyBackCalls = 0;
    const openPanelCallsFirst: Array<{ id: string; options: unknown }> = [];
    const openPanelCallsSecond: Array<{ id: string; options: unknown }> = [];
    let registeredCreateScreenComponent: ((props: unknown) => { props?: { onOpenPlanningPanel?: (id: string, opts?: unknown) => void } }) | null = null;
    const captureCreateScreen = (component: typeof registeredCreateScreenComponent) => {
      registeredCreateScreenComponent = component;
    };

    Object.defineProperty(g, "location", {
      value: { get pathname() { return currentPathname; } },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(g, "window", {
      value: {
        history: {
          length: 2,
          back: () => {
            historyBackCalls += 1;
            currentPathname = "/h/srv_1/workspace/wks_prev";
          },
        },
      },
      configurable: true,
      writable: true,
    });

    const makeFakeClient = (panelCalls: Array<{ id: string; options: unknown }>) => ({
      addSettingsScreen: () => () => {},
      addScreen: (screen: { id: string; Component: typeof registeredCreateScreenComponent }) => {
        if (screen.id === indexMod.CREATE_MULTI_REPO_SCREEN_ID) {
          captureCreateScreen(screen.Component);
        }
        return () => {};
      },
      addSidebarView: () => () => {},
      addSidebarHeaderItem: () => () => {},
      addCommandCenterItem: () => () => {},
      addWorkspacePanel: () => () => {},
      addHeaderButton: () => () => {},
      openScreen: () => {},
      openPanel: (id: string, options: unknown) => {
        panelCalls.push({ id, options });
        const wsId = (options as { workspaceId?: string } | undefined)?.workspaceId;
        if (wsId) {
          currentPathname = `/h/srv_1/workspace/${wsId}`;
        }
      },
    });

    let disposeFirst: (() => void) | undefined;
    let disposeSecond: (() => void) | undefined;
    try {
      disposeFirst = indexMod.default(makeFakeClient(openPanelCallsFirst) as never);
      const headerEl = indexMod.CreateMultiRepoSidebarHeaderItem(
        makeSidebarItemProps({ platform: "web", compact: false }),
      );
      (headerEl?.props?.onPress as () => void)();

      assert.ok(registeredCreateScreenComponent, "应注册 CREATE_MULTI_REPO_SCREEN_ID 视图");
      const createScreenFn = registeredCreateScreenComponent as (props: unknown) => {
        props?: { onOpenPlanningPanel?: (id: string, opts?: unknown) => void };
      };
      const screenEl = createScreenFn({ host: { id: "srv_1", label: "Host 1" } } as never);
      const onOpenPlanningPanel = screenEl?.props?.onOpenPlanningPanel;
      assert.equal(typeof onOpenPlanningPanel, "function");

      onOpenPlanningPanel!("wks_target_4b", {
        defer: true,
        layout: { platform: "web", compact: false },
        navigateViaPanel: true,
        hostId: "srv_1",
      });

      assert.equal(historyBackCalls, 1, "首次跨工作区创建应回退一次 create-multi-repo 栈顶");
      // 模拟刚离开 create-multi-repo 后宿主立即卸载旧插件实例并重挂载新实例
      disposeFirst();
      disposeFirst = undefined;
      assert.equal(openPanelCallsFirst.length, 0, "旧实例定时器已被清理，不应由旧实例再发 openPanel");

      disposeSecond = indexMod.default(makeFakeClient(openPanelCallsSecond) as never);
      await new Promise((resolve) => setTimeout(resolve, 60));

      assert.equal(historyBackCalls, 1, "接力恢复时不得重复调用 history.back()");
      assert.deepEqual(openPanelCallsSecond, [
        {
          id: indexMod.MULTI_REPO_PLANNING_PANEL_ID,
          options: { workspaceId: "wks_target_4b", location: "workspace" },
        },
      ]);
      assert.equal(currentPathname, "/h/srv_1/workspace/wks_target_4b");
    } finally {
      disposeFirst?.();
      disposeSecond?.();
      delete g.__paseoMultiRepoPendingPlanningNav;
      if (hadLoc && prevLocDesc) {
        Object.defineProperty(g, "location", prevLocDesc);
      } else {
        delete g.location;
      }
      if (hadWin && prevWinDesc) {
        Object.defineProperty(g, "window", prevWinDesc);
      } else {
        delete g.window;
      }
    }
  });

  await t.test("MRA-002 CR P1-1: 紧凑布局跨宿主隔离，其他宿主先挂载不得抢占 openScreen 接力", async () => {
    const g = globalThis as Record<string, unknown>;
    const openScreenCallsB: unknown[] = [];
    const openScreenCallsA2: unknown[] = [];
    let createScreenComp: ((props: unknown) => { props?: { onOpenPlanningPanel?: (id: string, opts?: unknown) => void } }) | null = null;
    const setCreateScreenComp = (c: typeof createScreenComp) => {
      createScreenComp = c;
    };

    let sidebarCompB: ((props: unknown) => { props?: { navigation?: { openWorkspace: (ref: { hostId: string; id: string }) => void } } }) | null = null;
    const setSidebarCompB = (c: typeof sidebarCompB) => {
      sidebarCompB = c;
    };

    const makeCompactClient = (screenCalls: unknown[], ownsOnlyOnA: boolean, captureSidebar?: boolean) => ({
      addSettingsScreen: () => () => {},
      addScreen: (screen: { id: string; Component: typeof createScreenComp }) => {
        if (screen.id === indexMod.CREATE_MULTI_REPO_SCREEN_ID) {
          setCreateScreenComp(screen.Component);
        }
        return () => {};
      },
      addSidebarView: (view: { Component: typeof sidebarCompB }) => {
        if (captureSidebar) setSidebarCompB(view.Component);
        return () => {};
      },
      addSidebarHeaderItem: () => () => {},
      addCommandCenterItem: () => () => {},
      addWorkspacePanel: () => () => {},
      addHeaderButton: () => () => {},
      openScreen: (input: unknown) => screenCalls.push(input),
      openPanel: () => {},
      paseo: {
        workspaces: {
          ref: (id: string) => ({
            current: () => (ownsOnlyOnA && id === "only-on-a" ? { id } : null),
          }),
        },
      },
    });

    let disposeA: (() => void) | undefined;
    let disposeB: (() => void) | undefined;
    let disposeA2: (() => void) | undefined;
    try {
      disposeA = indexMod.default(makeCompactClient([], true) as never);
      const screenEl = (createScreenComp as unknown as (p: unknown) => {
        props?: { onOpenPlanningPanel?: (id: string, opts?: unknown) => void };
      })({ host: { id: "host-a", label: "Host A" } });
      screenEl.props?.onOpenPlanningPanel?.("only-on-a", {
        defer: true,
        layout: { platform: "ios", compact: true },
        hostId: "host-a",
      });

      disposeA();
      disposeA = undefined;

      // 宿主 B 先挂载并触发 B 的侧栏导航与头部建区入口：均不得抢占或清除属于 A 的挂起状态
      disposeB = indexMod.default(makeCompactClient(openScreenCallsB, false, true) as never);
      const sidebarB = (sidebarCompB as unknown as (p: unknown) => {
        props?: { navigation?: { openWorkspace: (ref: { hostId: string; id: string }) => void } };
      })({
        theme: {},
        layout: { platform: "ios", compact: true },
        active: { workspace: null, agent: null },
        navigation: {
          openWorkspace: () => {},
          openAgent: () => {},
          openTerminal: () => {},
          openProject: () => {},
        },
        dismiss: () => {},
      });
      sidebarB.props?.navigation?.openWorkspace({ hostId: "host-b", id: "wks_on_b" });
      const headerOnB = indexMod.CreateMultiRepoSidebarHeaderItem(
        makeSidebarItemProps({ platform: "web", compact: false }, { openScreen: () => {} }),
      );
      (headerOnB?.props as { onPress?: () => void } | undefined)?.onPress?.();

      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.deepEqual(openScreenCallsB, [], "非归属宿主 B 不得抢占 compact openScreen 接力");
      assert.ok(g.__paseoMultiRepoPendingPlanningNav, "宿主 B 的侧栏导航与头部入口不得清除属于宿主 A 的挂起状态");

      // 宿主 A 重挂载后应接力补开规划 Screen
      disposeA2 = indexMod.default(makeCompactClient(openScreenCallsA2, true) as never);
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.deepEqual(openScreenCallsA2, [
        {
          screenId: indexMod.MULTI_REPO_PLANNING_SCREEN_ID,
          params: { workspaceId: "only-on-a" },
        },
      ]);
      assert.equal(g.__paseoMultiRepoPendingPlanningNav, undefined, "归属宿主 A 完成后应清除挂起状态");
    } finally {
      disposeA?.();
      disposeB?.();
      disposeA2?.();
      delete g.__paseoMultiRepoPendingPlanningNav;
    }
  });

  await t.test("MRA-002 CR P1-2: 看门狗到达目标后若用户切换其他工作区，不得拉回刚建工作区", async () => {
    const g = globalThis as Record<string, unknown>;
    const hadLoc = Object.prototype.hasOwnProperty.call(g, "location");
    const prevLocDesc = Object.getOwnPropertyDescriptor(g, "location");
    let currentPathname = "/h/srv_1/plugin/paseo-multi-repo/surface/create-multi-repo";
    Object.defineProperty(g, "location", {
      value: { get pathname() { return currentPathname; } },
      configurable: true,
      writable: true,
    });

    const openPanelWorkspaces: string[] = [];
    let createScreenComp: ((props: unknown) => { props?: { onOpenPlanningPanel?: (id: string, opts?: unknown) => void } }) | null = null;
    const setCreateScreenComp = (c: typeof createScreenComp) => {
      createScreenComp = c;
    };
    let sidebarComp: ((props: unknown) => { props?: { navigation?: { openWorkspace: (ref: unknown) => void } } }) | null = null;
    const setSidebarComp = (c: typeof sidebarComp) => {
      sidebarComp = c;
    };

    const fakeClient = {
      addSettingsScreen: () => () => {},
      addScreen: (screen: { id: string; Component: typeof createScreenComp }) => {
        if (screen.id === indexMod.CREATE_MULTI_REPO_SCREEN_ID) setCreateScreenComp(screen.Component);
        return () => {};
      },
      addSidebarView: (view: { Component: typeof sidebarComp }) => {
        setSidebarComp(view.Component);
        return () => {};
      },
      addSidebarHeaderItem: () => () => {},
      addCommandCenterItem: () => () => {},
      addWorkspacePanel: () => () => {},
      addHeaderButton: () => () => {},
      openScreen: () => {},
      openPanel: (_id: string, opts: { workspaceId: string }) => {
        openPanelWorkspaces.push(opts.workspaceId);
        currentPathname = `/h/srv_1/workspace/${opts.workspaceId}`;
      },
    };

    let dispose: (() => void) | undefined;
    try {
      dispose = indexMod.default(fakeClient as never);
      const screenEl = (createScreenComp as unknown as (p: unknown) => {
        props?: { onOpenPlanningPanel?: (id: string, opts?: unknown) => void };
      })({ host: { id: "srv_1", label: "Host 1" } });

      // 场景 A：已到达 wks_new 后，外部（非回退起点）切到 wks_other，看门狗必须放手
      screenEl.props?.onOpenPlanningPanel?.("wks_new_1", {
        defer: true,
        layout: { platform: "web", compact: false },
        navigateViaPanel: true,
        hostId: "srv_1",
      });
      await new Promise((resolve) => setTimeout(resolve, 160));
      assert.equal(currentPathname, "/h/srv_1/workspace/wks_new_1");
      currentPathname = "/h/srv_1/workspace/wks_other_1";
      await new Promise((resolve) => setTimeout(resolve, 260));
      assert.equal(currentPathname, "/h/srv_1/workspace/wks_other_1", "用户/外部切到第三工作区后不得被拉回 wks_new_1");
      assert.deepEqual(openPanelWorkspaces, ["wks_new_1"]);

      // 场景 B：经侧栏 navigation.openWorkspace 切走（即使切回原工作区）也必须立即终止看门狗
      openPanelWorkspaces.length = 0;
      currentPathname = "/h/srv_1/plugin/paseo-multi-repo/surface/create-multi-repo";
      screenEl.props?.onOpenPlanningPanel?.("wks_new_2", {
        defer: true,
        layout: { platform: "web", compact: false },
        navigateViaPanel: true,
        hostId: "srv_1",
      });
      await new Promise((resolve) => setTimeout(resolve, 160));
      assert.equal(currentPathname, "/h/srv_1/workspace/wks_new_2");

      const sidebarEl = (sidebarComp as unknown as (p: unknown) => {
        props?: { navigation?: { openWorkspace: (ref: { hostId: string; id: string }) => void } };
      })({
        theme: {},
        layout: { platform: "web", compact: false },
        active: { workspace: null, agent: null },
        navigation: {
          openWorkspace: (ref: { id: string }) => {
            currentPathname = `/h/srv_1/workspace/${ref.id}`;
          },
          openAgent: () => {},
          openTerminal: () => {},
          openProject: () => {},
        },
        dismiss: () => {},
      });
      sidebarEl.props?.navigation?.openWorkspace({ hostId: "srv_1", id: "wks_user_picked" });
      await new Promise((resolve) => setTimeout(resolve, 260));
      assert.equal(currentPathname, "/h/srv_1/workspace/wks_user_picked", "侧栏切走后看门狗不得覆盖用户选择");
      assert.deepEqual(openPanelWorkspaces, ["wks_new_2"]);

      // 场景 C：外部入口在到达新工作区后 150ms 内主动切回建区前的原工作区（bounceOriginPathname），方案 A 到达即停表绝不拉回
      openPanelWorkspaces.length = 0;
      const hadWin = Object.prototype.hasOwnProperty.call(g, "window");
      const prevWinDesc = Object.getOwnPropertyDescriptor(g, "window");
      Object.defineProperty(g, "window", {
        value: {
          history: {
            length: 2,
            back: () => {
              currentPathname = "/h/srv_1/workspace/wks_origin";
            },
          },
        },
        configurable: true,
        writable: true,
      });
      try {
        const headerEl = indexMod.CreateMultiRepoSidebarHeaderItem(
          makeSidebarItemProps({ platform: "web", compact: false }),
        );
        (headerEl?.props?.onPress as () => void)();
        currentPathname = "/h/srv_1/plugin/paseo-multi-repo/surface/create-multi-repo";
        screenEl.props?.onOpenPlanningPanel?.("wks_new_3", {
          defer: true,
          layout: { platform: "web", compact: false },
          navigateViaPanel: true,
          hostId: "srv_1",
        });
        await new Promise((resolve) => setTimeout(resolve, 160));
        assert.equal(currentPathname, "/h/srv_1/workspace/wks_new_3");
        assert.deepEqual(openPanelWorkspaces, ["wks_new_3"]);
        // 模拟外部入口在 150ms 窗口内切回原工作区 wks_origin
        currentPathname = "/h/srv_1/workspace/wks_origin";
        await new Promise((resolve) => setTimeout(resolve, 260));
        assert.equal(currentPathname, "/h/srv_1/workspace/wks_origin", "外部主动切回原工作区后路由必须保持不变");
        assert.deepEqual(openPanelWorkspaces, ["wks_new_3"], "到达后停表，不得再次调用 openPanel 拉回新工作区");
      } finally {
        if (hadWin && prevWinDesc) {
          Object.defineProperty(g, "window", prevWinDesc);
        } else {
          delete g.window;
        }
      }
    } finally {
      dispose?.();
      delete g.__paseoMultiRepoPendingPlanningNav;
      if (hadLoc && prevLocDesc) {
        Object.defineProperty(g, "location", prevLocDesc);
      } else {
        delete g.location;
      }
    }
  });
});
