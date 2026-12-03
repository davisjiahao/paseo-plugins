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
});
