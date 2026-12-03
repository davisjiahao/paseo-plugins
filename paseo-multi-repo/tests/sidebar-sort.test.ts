import assert from "node:assert/strict";
import { readFile } from "node:fs/promises"; // 核对设置页与侧栏接入的实际平台分支。
import test from "node:test";
import { URL } from "node:url"; // 使用 Node 类型定位源码，匹配 readFile 的 PathLike。
import ts from "typescript"; // 使用 TypeScript AST 校验工具栏排序按钮的位置、图标化与菜单交互契约。
import {
  buildAgentForest,
  buildUnifiedSidebarModel,
  partitionMultiRepoAgents,
  toHostScopedKey,
  type AgentLike,
  type ProjectSnapshotLike,
  type SidebarSortMode,
  type WorkspaceLike,
} from "../client/sidebar/sidebar-model";
import type { MultiRepoMeta } from "../shared/schema";

test("原生排序独立使用 sidebar_sort，ui_state 仍只有原有设备偏好", async () => { // 锁定两个设备文档的边界。
  const { UiDeviceSettingsSchema, SidebarSortModeSchema, SidebarSortSettingsSchema, sidebarSortSettings } = await import("../shared/schema"); // 改动原因：同步导入 SidebarSortModeSchema 校验严格提交枚举；业务背景：TC-SSF001-01 区分提交校验与读恢复；影响范围：sidebar-sort.test.ts
  assert.equal(Object.keys(UiDeviceSettingsSchema.parse({})).length, 14); // 合并 SSF-001 + MRH-001 后设备偏好文档包含十四项字段。
  assert.equal("sidebarSortMode" in UiDeviceSettingsSchema.parse({ sidebarSortMode: "name" }), false); // 旧试验字段被忽略。
  assert.equal(sidebarSortSettings.id, "sidebar_sort"); // 读写专用文档。
  assert.equal(sidebarSortSettings.scope, "device"); // 设备间不共享排序偏好。
  assert.equal(sidebarSortSettings.version, 1); // 首个独立文档版本。
  assert.deepEqual(SidebarSortSettingsSchema.parse({}), { sidebarSortMode: "status" }); // 改动原因：冷启动缺省默认按状态排序；业务背景：SSF-001 将 status 设为新默认；影响范围：schema.ts 与 sidebar-sort.test.ts
  assert.equal(SidebarSortSettingsSchema.parse({ sidebarSortMode: "invalid" }).sidebarSortMode, "status"); // 改动原因：读取损坏/未知持久化值时安全恢复为 status；业务背景：防止 Native 端进入 invalid 锁死状态；影响范围：SidebarSortSettingsSchema
  assert.equal(SidebarSortSettingsSchema.parse({ sidebarSortMode: "default" }).sidebarSortMode, "default"); // 改动原因：Native 端历史显式保存的 default 属于合法枚举原样保留；业务背景：TC-SSF001-01 兼容性契约；影响范围：SidebarSortSettingsSchema
  assert.equal(SidebarSortModeSchema.safeParse("invalid").success, false); // 改动原因：提交校验枚举仍严格拒绝非法值；业务背景：TC-SSF001-01 严格提交校验 vs 读恢复分离；影响范围：SidebarSortModeSchema
}); // 结束独立文档用例。

test("设置页和侧栏仅在原生端订阅同一排序设置", async () => { // 核对 Web 分支继续使用本地偏好。
  const screen = await readFile(new URL("../client/settings/RepoSetsScreen.tsx", import.meta.url), "utf8"); // 读取真实设置入口。
  const sidebar = await readFile(new URL("../client/sidebar/MultiRepoSidebar.tsx", import.meta.url), "utf8"); // 读取真实侧栏入口。
  assert.match(screen, /Platform\.OS === "web"\s*\? <WebSidebarSortSection \/>\s*:\s*<NativeSidebarSortSection \/>/); // Web 分支只挂载本地选择器。
  assert.match(screen, /onValueChange=\{setSidebarSortMode\}/); // Web 保持原本设置动作。
  assert.doesNotMatch(screen, /<DeviceUiStoreSync/); // 原生设置页无需通用偏好桥接。
  assert.match(sidebar, /Platform\.OS !== "web".*<NativeSidebarSortSync onChange=\{setNativeSortMode\}/); // 原生侧栏订阅独立文档。
  assert.match(sidebar, /Platform\.OS === "web" \? uiState\.sidebarSortMode : nativeSortMode/); // Web 侧栏模型仍消费本地偏好。
  assert.match(sidebar, /useState<SidebarSortMode>\("status"\)/); // 改动原因：原生侧栏冷启动默认使用按状态排序；业务背景：SSF-001 默认排序；影响范围：MultiRepoSidebar.tsx
  assert.match(sidebar, /const isNonDefaultSort = sortMode !== "status";/); // 改动原因：工具栏排序图标仅在偏离新默认 status 时高亮强调色；业务背景：DEC-SSF001-06；影响范围：MultiRepoSidebar.tsx
  assert.match(sidebar, /syncNativeSortSettings\(/); // 改动原因：原生侧栏同步复用纯辅助接缝；业务背景：TC-SSF001-03；影响范围：MultiRepoSidebar.tsx
  assert.match(screen, /resolveNativeSortMode\(settings\)/); // 改动原因：设置页原生排序选择器复用 resolveNativeSortMode 兜底 status；业务背景：TC-SSF001-01/03；影响范围：RepoSetsScreen.tsx
  for (const source of [screen, sidebar]) { // 核对原生两端使用同一设置定义。
    assert.match(source, /useSafeSettings\(sidebarSortSettings\)/); // 周边 UI 复用 SDK 共享订阅。
  } // 结束订阅检查。
}); // 结束平台分流用例。

function makeNativeSortSubmission() { // 模拟 SDK 当前快照及设置页状态，便于核对异步调用次序。
  const calls: string[] = []; // 依次记录保存、重载与 React 状态写入。
  const settings = { // 模拟一份已就绪的设备文档。
    status: "ready" as const, // 启用选择器。
    values: { sidebarSortMode: "default" as const }, // 对照当前已落盘值。
    revision: "r1", // 模拟当前 SDK revision。
    saving: false, // 初始无 SDK 保存任务。
    saveError: null, // 初始无错误。
    save: async (values: { sidebarSortMode: SidebarSortMode }, revision: string) => { // 模拟 SDK 接收整份独立文档。
      calls.push(`save:${values.sidebarSortMode}:${revision}`); // 记录排序值与乐观锁版本。
      return true; // 正常完成保存。
    }, // 结束默认保存实现。
    reset: async () => true, // 补齐 SDK 设置类型。
    reload: async () => { calls.push("reload"); }, // 记录失败恢复。
  }; // 结束 SDK 文档桩。
  const lifecycle = { // 模拟 UI 实例所有权与渲染状态。
    isMountedRef: { current: true }, // 默认设置选择器已挂载。
    inFlightRef: { current: false }, // 初始允许提交。
    onBusyChange: (busy: boolean) => { calls.push(`busy:${busy}`); }, // 记录本地选择器状态写入。
    onSaveError: () => { calls.push("error"); }, // 记录用户可见错误。
  }; // 结束挂载状态桩。
  return { calls, lifecycle, settings }; // 把测试所需的可控依赖交给用例。
} // 结束共用测试桩。

test("原生选择器仅接收 ready 的合法变更，并同步防止同渲染重复保存", async () => { // 模拟重复触发同一渲染事件。
  const { submitSidebarSort } = await import("../client/settings/sidebar-sort-submit"); // 调用设置页使用的控制器。
  const { calls, lifecycle, settings } = makeNativeSortSubmission(); // 使用初始 revision r1。
  for (const snapshot of [null, { ...settings, status: "loading" } as const, { ...settings, saving: true }]) { // 跳过 SDK 未就绪或正在保存。
    await submitSidebarSort(snapshot, "name", lifecycle); // 直接调用测试入口。
  } // 结束未就绪检查。
  await submitSidebarSort(settings, "invalid", lifecycle); // 不提交未知选项。
  await submitSidebarSort(settings, "default", lifecycle); // 不重复写入相同选项。
  assert.deepEqual(calls, []); // 禁用时不产生任何副作用。
  const pending = submitSidebarSort(settings, "name", lifecycle); // 选择时立即调用 SDK save。
  assert.deepEqual(calls, ["busy:true", "save:name:r1"]); // 无需先等待 React 渲染或定时器。
  await submitSidebarSort(settings, "newest", lifecycle); // 同一份旧渲染快照再次触发。
  await pending; // 结束第一次提交。
  assert.deepEqual(calls, ["busy:true", "save:name:r1", "busy:false"]); // 仅首次提交进入 SDK。
}); // 结束事件守卫用例。

test("原生保存发起后卸载，保留在途写入且不触发 UI 更新或重试", async (t) => { // 覆盖立即退出设置页场景。
  const { submitSidebarSort } = await import("../client/settings/sidebar-sort-submit"); // 调用真实提交逻辑。
  for (const saved of [true, false]) { // 成功和冲突都不能唤醒卸载实例。
    await t.test(`save 返回 ${saved}`, async () => { // 分别断言两种异步结果。
      const { calls, lifecycle, settings } = makeNativeSortSubmission(); // 模拟仍在挂载的原生选择器。
      let finishSave!: (saved: boolean) => void; // 在卸载后手动结算 SDK 保存。
      const deferred = new Promise<boolean>((resolve) => { finishSave = resolve; }); // 控制 save 跨过卸载边界。
      const pending = submitSidebarSort({ ...settings, save: (values, revision) => { // 在事件里进入 SDK 写盘。
        void settings.save(values, revision); // 记录 SDK 收到的值与 revision。
        return deferred; // 延迟保存完成至卸载之后。
      } }, "name", lifecycle); // 交给 r1 对应的 SDK 保存。
      assert.deepEqual(calls, ["busy:true", "save:name:r1"]); // 跳转前已开始写盘。
      lifecycle.isMountedRef.current = false; // 模拟 React 同步卸载清理。
      finishSave(saved); // 模拟底层保存结束。
      await pending; // 完成控制器异步回调。
      assert.deepEqual(calls, ["busy:true", "save:name:r1"]); // 无 UI 写入、重载或旧版本再保存。
    }); // 结束单次卸载场景。
  } // 结束保存结果分支检查。
}); // 结束卸载用例。

test("原生保存失败仅在挂载时重载，下一次选择使用新 revision", async (t) => { // 覆盖冲突和异常恢复。
  const { submitSidebarSort } = await import("../client/settings/sidebar-sort-submit"); // 复用设置页提交逻辑。
  for (const throws of [false, true]) { // false 和异常都经同一重载路径。
    await t.test(`save ${throws ? "抛异常" : "返回 false"}`, async () => { // 分别验证两类失败。
      const { calls, lifecycle, settings } = makeNativeSortSubmission(); // 每个场景从 r1 开始。
      await submitSidebarSort({ ...settings, save: async (values, revision) => { // 模拟失败保存。
        await settings.save(values, revision); // 记录本次请求，没有自动重试。
        if (throws) throw new Error("save failed"); // 模拟 SDK 异常。
        return false; // 模拟 revision 冲突。
      } }, "name", lifecycle); // 等待提交控制器完成重载。
      assert.deepEqual(calls, ["busy:true", "save:name:r1", "error", "reload", "busy:false"]); // 重载一次且释放交互锁。
      await submitSidebarSort({ ...settings, revision: "r2" }, "name", lifecycle); // 模拟重载后的手动再次选择。
      assert.deepEqual(calls.slice(5), ["busy:true", "save:name:r2", "busy:false"]); // 仅用新渲染提供的 r2 保存。
    }); // 结束失败分支。
  } // 结束失败原因检查。
}); // 结束重试用例。

test("原生重载期间退出设置页，重载完成后不更新已卸载实例", async () => { // 覆盖第二个异步边界。
  const { submitSidebarSort } = await import("../client/settings/sidebar-sort-submit"); // 调用真实提交入口。
  const { calls, lifecycle, settings } = makeNativeSortSubmission(); // 使用 r1 模拟一次冲突。
  let finishReload!: () => void; // 在卸载后结算重载。
  const deferred = new Promise<void>((resolve) => { finishReload = resolve; }); // 暂停在途重载。
  let startReload!: () => void; // 标记已进入重载阶段。
  const reloading = new Promise<void>((resolve) => { startReload = resolve; }); // 让测试在重载发起后退出。
  const pending = submitSidebarSort({ ...settings, save: async () => false, reload: () => { // 失败后启动设备文档刷新。
    calls.push("reload"); // 记录仍挂载时发起重载。
    startReload(); // 允许测试模拟卸载。
    return deferred; // 保持重载在途直到卸载之后。
  } }, "name", lifecycle); // 发起一次原生排序保存。
  await reloading; // 等到重载实际开始。
  lifecycle.isMountedRef.current = false; // 模拟用户退出页面。
  finishReload(); // SDK 仍可完成已经发起的重载。
  await pending; // 等待回调退出。
  assert.deepEqual(calls, ["busy:true", "error", "reload"]); // 没有卸载后的 React 更新或重试。
}); // 结束重载卸载用例。

function makeWorkspace(overrides: Partial<WorkspaceLike> & { id: string }): WorkspaceLike {
  return {
    hostId: "host-1",
    projectId: "proj-1",
    projectDisplayName: "Proj One",
    projectRootPath: "/repos/proj-1",
    directory: "/repos/proj-1",
    kind: "checkout",
    name: overrides.id,
    title: null,
    branch: "main",
    indicator: "done",
    diffStat: null,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<AgentLike> & { id: string }): AgentLike {
  return {
    hostId: "host-1",
    workspaceId: "ws-1",
    provider: "claude",
    status: "idle",
    title: null,
    cwd: "/repos/proj-1",
    parentAgent: null,
    parentAgentId: null,
    ...overrides,
  };
}

function makeMeta(slug: string, repos?: MultiRepoMeta["repos"]): MultiRepoMeta {
  return {
    version: 1,
    kind: "multi-repo",
    slug,
    rootDir: `/multi/${slug}`,
    repos: repos ?? [
      {
        id: "r-api",
        projectId: "p-api",
        alias: "api",
        repoRoot: "/src/api",
        worktreePath: `/multi/${slug}/api`,
        baseBranch: "main",
        branch: `feat/${slug}`,
      },
      {
        id: "r-web",
        projectId: "p-web",
        alias: "web",
        repoRoot: "/src/web",
        worktreePath: `/multi/${slug}/web`,
        baseBranch: "main",
        branch: `feat/${slug}`,
      },
    ],
    reviewedHashes: {},
    serviceAuditLog: [],
  };
}

test("default 排序保持零行为变化，并维持固定区顺序与完整父子归属", () => {
  const wsChat = makeWorkspace({
    id: "ws-chat",
    projectId: "p-chat",
    projectDisplayName: "Chat",
    projectRootPath: "/Users/me/.paseo-chat",
    directory: "/Users/me/.paseo-chat",
    kind: "directory",
    createdAt: "2026-01-01T00:00:00Z",
  });
  const wsBots = makeWorkspace({
    id: "ws-bots",
    projectId: "p-bots",
    projectDisplayName: "Bots",
    projectRootPath: "/Users/me/bots",
    directory: "/Users/me/bots",
    kind: "directory",
    createdAt: "2026-01-02T00:00:00Z",
  });
  const wsA = makeWorkspace({
    id: "ws-a",
    projectId: "p-a",
    projectDisplayName: "Alpha",
    projectRootPath: "/src/a",
    createdAt: "2026-01-03T00:00:00Z",
  });
  const wsMulti = makeWorkspace({
    id: "ws-m",
    projectId: "p-m",
    projectDisplayName: "Multi",
    projectRootPath: "/multi/zeta",
    createdAt: "2026-01-05T00:00:00Z",
  });
  const wsB = makeWorkspace({
    id: "ws-b",
    projectId: "p-b",
    projectDisplayName: "Beta",
    projectRootPath: "/src/b",
    createdAt: "2026-01-04T00:00:00Z",
  });

  const multiRepoMap = new Map<string, MultiRepoMeta>([
    [toHostScopedKey("host-1", "ws-m"), makeMeta("zeta")],
  ]);

  const agents: AgentLike[] = [
    makeAgent({
      id: "c1",
      workspaceId: "ws-chat",
      title: "Chat Older",
      createdAt: "2026-01-01T01:00:00Z",
      lastActivityAt: "2026-01-01T01:00:00Z",
    }),
    makeAgent({
      id: "c2",
      workspaceId: "ws-chat",
      title: "Chat Newer",
      createdAt: "2026-01-01T02:00:00Z",
      lastActivityAt: "2026-01-10T00:00:00Z",
    }),
    makeAgent({
      id: "b1",
      workspaceId: "ws-bots",
      title: "Bot Older",
      createdAt: "2026-01-02T01:00:00Z",
      lastActivityAt: "2026-01-02T01:00:00Z",
    }),
    makeAgent({
      id: "b2",
      workspaceId: "ws-bots",
      title: "Bot Newer",
      createdAt: "2026-01-02T02:00:00Z",
      lastActivityAt: "2026-01-10T00:00:00Z",
    }),
    makeAgent({ id: "a1", workspaceId: "ws-a", title: "A1", createdAt: "2026-01-03T01:00:00Z" }),
    makeAgent({ id: "b-root-1", workspaceId: "ws-b", title: "B1", createdAt: "2026-01-04T01:00:00Z" }),
    makeAgent({ id: "b-root-2", workspaceId: "ws-b", title: "B2", createdAt: "2026-01-04T02:00:00Z" }),
  ];

  const baseModel = buildUnifiedSidebarModel({
    workspaces: [wsChat, wsBots, wsA, wsMulti, wsB],
    multiRepoMap,
    agents,
  });
  const defaultModel = buildUnifiedSidebarModel({
    workspaces: [wsChat, wsBots, wsA, wsMulti, wsB],
    multiRepoMap,
    agents,
    sortMode: "default",
  });

  assert.deepEqual(
    defaultModel.unifiedItems.map((item) => (item.kind === "project-group" ? item.groupKey : item.scopedKey)),
    baseModel.unifiedItems.map((item) => (item.kind === "project-group" ? item.groupKey : item.scopedKey)),
  );
  assert.deepEqual(
    defaultModel.chatEntries[0]!.agentForest.map((n) => n.agent.id),
    ["c1", "c2"],
  );

  // 非 default 模式下，固定对话与 Bots 仍保留既有条目与会话顺序
  const modes: SidebarSortMode[] = ["recent_activity", "newest", "name"];
  for (const sortMode of modes) {
    const m = buildUnifiedSidebarModel({
      workspaces: [wsChat, wsBots, wsA, wsMulti, wsB],
      multiRepoMap,
      agents,
      sortMode,
    });
    assert.deepEqual(
      m.chatEntries.map((e) => e.workspace.id),
      ["ws-chat"],
      `${sortMode}: chatEntries 顺序不变`,
    );
    assert.deepEqual(
      m.chatEntries[0]!.agentForest.map((n) => n.agent.id),
      ["c1", "c2"],
      `${sortMode}: chatEntries 内会话保持原顺序`,
    );
    assert.deepEqual(
      m.botsEntries.map((e) => e.workspace.id),
      ["ws-bots"],
      `${sortMode}: botsEntries 顺序不变`,
    );
    assert.deepEqual(
      m.botsEntries[0]!.agentForest.map((n) => n.agent.id),
      ["b1", "b2"],
      `${sortMode}: botsEntries 内会话保持原顺序`,
    );
  }
});

test("newest 排序：顶层项目组取所显示成员最晚创建时间、组内与同级会话降序、相同值保原序、缺失时间置末尾", () => {
  const wsP1Old = makeWorkspace({
    id: "ws-p1-old",
    projectId: "proj-1",
    projectDisplayName: "Group One",
    projectRootPath: "/src/g1",
    createdAt: "2026-02-01T00:00:00Z",
  });
  const wsP1New = makeWorkspace({
    id: "ws-p1-new",
    projectId: "proj-1",
    projectDisplayName: "Group One",
    projectRootPath: "/src/g1",
    createdAt: "2026-02-05T00:00:00Z",
  });
  // 空工作区（无会话且非 active），不应拉高 Group One 或独立分组的创建时间
  const wsP2Hidden = makeWorkspace({
    id: "ws-p2-hidden",
    projectId: "proj-2",
    projectDisplayName: "Group Two",
    projectRootPath: "/src/g2",
    createdAt: "2026-02-10T00:00:00Z",
  });
  const wsP2Visible = makeWorkspace({
    id: "ws-p2-visible",
    projectId: "proj-2",
    projectDisplayName: "Group Two",
    projectRootPath: "/src/g2",
    createdAt: "2026-02-02T00:00:00Z",
  });
  const wsMultiMid = makeWorkspace({
    id: "ws-multi-mid",
    projectId: "proj-m",
    projectDisplayName: "Multi Mid",
    projectRootPath: "/multi/mid",
    createdAt: "2026-02-03T00:00:00Z",
  });
  const wsTie1 = makeWorkspace({
    id: "ws-tie-1",
    projectId: "proj-tie-1",
    projectDisplayName: "Tie 1",
    projectRootPath: "/src/t1",
    createdAt: "2026-02-03T00:00:00Z",
  });
  const wsTie2 = makeWorkspace({
    id: "ws-tie-2",
    projectId: "proj-tie-2",
    projectDisplayName: "Tie 2",
    projectRootPath: "/src/t2",
    createdAt: "2026-02-03T00:00:00Z",
  });
  const wsMissingTime = makeWorkspace({
    id: "ws-missing-time",
    projectId: "proj-missing",
    projectDisplayName: "Missing Time",
    projectRootPath: "/src/missing",
    createdAt: null,
  });

  const multiRepoMap = new Map<string, MultiRepoMeta>([
    [toHostScopedKey("host-1", "ws-multi-mid"), makeMeta("mid")],
  ]);

  const agents: AgentLike[] = [
    makeAgent({ id: "a-p1-old", workspaceId: "ws-p1-old", createdAt: "2026-02-01T01:00:00Z" }),
    makeAgent({ id: "a-p1-new-1", workspaceId: "ws-p1-new", createdAt: "2026-02-05T01:00:00Z" }),
    makeAgent({ id: "a-p1-new-2", workspaceId: "ws-p1-new", createdAt: "2026-02-05T03:00:00Z" }),
    makeAgent({ id: "a-p1-new-3", workspaceId: "ws-p1-new", createdAt: undefined }),
    // 同父节点下的孩子验证同级排序且不重挂
    makeAgent({
      id: "c-1",
      workspaceId: "ws-p1-new",
      parentAgentId: "a-p1-new-1",
      createdAt: "2026-02-05T01:10:00Z",
    }),
    makeAgent({
      id: "c-2",
      workspaceId: "ws-p1-new",
      parentAgentId: "a-p1-new-1",
      createdAt: "2026-02-05T01:30:00Z",
    }),
    makeAgent({
      id: "c-missing",
      workspaceId: "ws-p1-new",
      parentAgentId: "a-p1-new-1",
      createdAt: "invalid-date",
    }),
    makeAgent({ id: "a-p2", workspaceId: "ws-p2-visible", createdAt: "2026-02-02T01:00:00Z" }),
    makeAgent({ id: "a-t1", workspaceId: "ws-tie-1", createdAt: "2026-02-03T01:00:00Z" }),
    makeAgent({ id: "a-t2", workspaceId: "ws-tie-2", createdAt: "2026-02-03T01:00:00Z" }),
    makeAgent({ id: "a-miss", workspaceId: "ws-missing-time", createdAt: "2026-02-20T00:00:00Z" }),
  ];

  const model = buildUnifiedSidebarModel({
    workspaces: [
      wsMissingTime,
      wsP1Old,
      wsP2Hidden,
      wsP2Visible,
      wsMultiMid,
      wsTie1,
      wsTie2,
      wsP1New,
    ],
    multiRepoMap,
    agents,
    sortMode: "newest",
  });

  // 顶层期望：Group One (02-05) -> Multi Mid (02-03) -> Tie 1 (02-03) -> Tie 2 (02-03) -> Group Two (02-02，忽略隐藏空工作区 02-10) -> Missing Time (null)
  assert.deepEqual(
    model.unifiedItems.map((item) =>
      item.kind === "project-group" ? item.projectId : item.entry.workspace.id,
    ),
    ["proj-1", "ws-multi-mid", "proj-tie-1", "proj-tie-2", "proj-2", "proj-missing"],
  );

  // 组内工作区降序
  const groupOne = model.unifiedItems[0]!;
  assert.equal(groupOne.kind, "project-group");
  if (groupOne.kind === "project-group") {
    assert.deepEqual(
      groupOne.entries.map((e) => e.workspace.id),
      ["ws-p1-new", "ws-p1-old"],
    );
    // 根节点会话降序 + 缺失时间在末位
    const newEntry = groupOne.entries[0]!;
    assert.deepEqual(
      newEntry.agentForest.map((n) => n.agent.id),
      ["a-p1-new-2", "a-p1-new-1", "a-p1-new-3"],
    );
    // 同父节点孩子降序 + 缺失时间在末位
    const parentNode = newEntry.agentForest.find((n) => n.agent.id === "a-p1-new-1")!;
    assert.deepEqual(
      parentNode.children.map((n) => n.agent.id),
      ["c-2", "c-1", "c-missing"],
    );
  }
});

test("recent_activity 排序：会话用 lastActivityAt 回退 createdAt，工作区用 lastPromptAt 与成员会话最大活动（无活动回退创建时间），保持 repo 分桶", () => {
  const wsEarlyPromptActiveAgent = makeWorkspace({
    id: "ws-active-agent",
    projectId: "proj-a",
    projectDisplayName: "Group A",
    projectRootPath: "/src/a",
    createdAt: "2026-03-01T00:00:00Z",
    lastPromptAt: "2026-03-02T00:00:00Z",
  });
  const wsPromptOnly = makeWorkspace({
    id: "ws-prompt-only",
    projectId: "proj-b",
    projectDisplayName: "Group B",
    projectRootPath: "/src/b",
    createdAt: "2026-03-01T00:00:00Z",
    lastPromptAt: "2026-03-08T00:00:00Z",
  });
  const wsFallbackCreated = makeWorkspace({
    id: "ws-fallback-created",
    projectId: "proj-c",
    projectDisplayName: "Group C",
    projectRootPath: "/src/c",
    createdAt: "2026-03-04T00:00:00Z",
    lastPromptAt: null,
  });
  const wsMulti = makeWorkspace({
    id: "ws-multi",
    projectId: "proj-m",
    projectDisplayName: "Multi",
    projectRootPath: "/multi/m1",
    createdAt: "2026-03-01T00:00:00Z",
    lastPromptAt: "2026-03-03T00:00:00Z",
  });

  const multiRepoMap = new Map<string, MultiRepoMeta>([
    [toHostScopedKey("host-1", "ws-multi"), makeMeta("m1")],
  ]);

  const agents: AgentLike[] = [
    // ws-active-agent 最大活跃来自 ag-a2.lastActivityAt (03-10)
    makeAgent({
      id: "ag-a1",
      workspaceId: "ws-active-agent",
      createdAt: "2026-03-09T00:00:00Z",
      lastActivityAt: undefined, // 回退到 createdAt 03-09
    }),
    makeAgent({
      id: "ag-a2",
      workspaceId: "ws-active-agent",
      createdAt: "2026-03-01T00:00:00Z",
      lastActivityAt: "2026-03-10T00:00:00Z",
    }),
    // ws-prompt-only 只有早期会话无活动时间，但工作区 lastPromptAt 为 03-08
    makeAgent({
      id: "ag-b1",
      workspaceId: "ws-prompt-only",
      createdAt: undefined,
      lastActivityAt: undefined,
    }),
    // ws-fallback-created 无 lastPromptAt 且会话无活动/创建时间，回退 workspace.createdAt (03-04)
    makeAgent({
      id: "ag-c1",
      workspaceId: "ws-fallback-created",
      createdAt: undefined,
      lastActivityAt: undefined,
    }),
    // ws-multi: 子仓归位会话 ag-m-repo 活跃为 03-06，聚合根 ag-m-root 为 03-05
    makeAgent({
      id: "ag-m-root",
      workspaceId: "ws-multi",
      title: "Root",
      createdAt: "2026-03-01T00:00:00Z",
      lastActivityAt: "2026-03-05T00:00:00Z",
    }),
    makeAgent({
      id: "ag-m-repo-old",
      workspaceId: "ws-multi",
      cwd: "/multi/m1/web",
      title: "Web Old",
      createdAt: "2026-03-01T00:00:00Z",
      lastActivityAt: "2026-03-02T00:00:00Z",
    }),
    makeAgent({
      id: "ag-m-repo-new",
      workspaceId: "ws-multi",
      cwd: "/multi/m1/web",
      title: "Web New",
      createdAt: "2026-03-01T00:00:00Z",
      lastActivityAt: "2026-03-06T00:00:00Z",
    }),
  ];

  const model = buildUnifiedSidebarModel({
    workspaces: [wsFallbackCreated, wsMulti, wsPromptOnly, wsEarlyPromptActiveAgent],
    multiRepoMap,
    agents,
    sortMode: "recent_activity",
  });

  // 顶层顺序：Group A (03-10) -> Group B (03-08) -> Multi (03-06) -> Group C (03-04)
  assert.deepEqual(
    model.unifiedItems.map((item) =>
      item.kind === "project-group" ? item.projectId : item.entry.workspace.id,
    ),
    ["proj-a", "proj-b", "ws-multi", "proj-c"],
  );

  // Group A 内会话：ag-a2 (03-10) -> ag-a1 (回退 createdAt 03-09)
  const groupA = model.unifiedItems[0]!;
  if (groupA.kind === "project-group") {
    assert.deepEqual(
      groupA.entries[0]!.agentForest.map((n) => n.agent.id),
      ["ag-a2", "ag-a1"],
    );
  }

  // Multi 保留 repo 分桶顺序 (api, web)，且 web 桶内按最近活跃排序
  const multiItem = model.unifiedItems[2]!;
  assert.equal(multiItem.kind, "multi-repo");
  if (multiItem.kind === "multi-repo") {
    assert.deepEqual(
      multiItem.entry.repoSessionGroups.map((g) => g.repo.alias),
      ["api", "web"],
    );
    assert.deepEqual(
      multiItem.entry.repoSessionGroups[1]!.agentForest.map((n) => n.agent.id),
      ["ag-m-repo-new", "ag-m-repo-old"],
    );
  }
});

test("name 排序：按实际显示标题、中文与数字自然排序，项目组按自身标题，且支持搜索过滤与跨 host 同 ID 隔离", () => {
  const projects: ProjectSnapshotLike[] = [
    { id: "proj-1", hostId: "host-a", displayName: "任务 10" },
    { id: "proj-1", hostId: "host-b", displayName: "任务 2" },
  ];

  // 注意：proj-1(host-a) 成员工作区名为 "aaa"，proj-1(host-b) 成员工作区名为 "zzz"，验证项目组按自身 displayName 排序而非成员标题
  const wsHostA = makeWorkspace({
    id: "ws-1",
    hostId: "host-a",
    projectId: "proj-1",
    projectDisplayName: "任务 10",
    projectRootPath: "/src/task10",
    title: "aaa",
    createdAt: "2026-04-05T00:00:00Z",
  });
  const wsHostB = makeWorkspace({
    id: "ws-1",
    hostId: "host-b",
    projectId: "proj-1",
    projectDisplayName: "任务 2",
    projectRootPath: "/src/task2",
    title: "zzz",
    createdAt: "2026-04-01T00:00:00Z",
  });
  const wsMulti = makeWorkspace({
    id: "ws-multi",
    hostId: "host-a",
    projectId: "proj-m",
    projectDisplayName: "Ignored",
    projectRootPath: "/multi/m",
    title: null, // 回退 meta.slug: "任务 3"
    createdAt: "2026-04-03T00:00:00Z",
  });

  const multiRepoMap = new Map<string, MultiRepoMeta>([
    [toHostScopedKey("host-a", "ws-multi"), makeMeta("任务 3")],
  ]);

  const agents: AgentLike[] = [
    makeAgent({
      id: "ag-1",
      hostId: "host-a",
      workspaceId: "ws-1",
      title: "步骤 10",
      createdAt: "2026-04-05T01:00:00Z",
      lastActivityAt: "2026-04-05T01:00:00Z",
    }),
    makeAgent({
      id: "ag-2",
      hostId: "host-a",
      workspaceId: "ws-1",
      title: "步骤 2",
      createdAt: "2026-04-05T02:00:00Z",
      lastActivityAt: "2026-04-05T02:00:00Z",
    }),
    // 同 ID ag-1 在 host-b 上，带子会话，验证跨 host 不串台
    makeAgent({
      id: "ag-1",
      hostId: "host-b",
      workspaceId: "ws-1",
      title: "步骤 1",
      createdAt: "2026-04-01T01:00:00Z",
      lastActivityAt: "2026-04-20T00:00:00Z",
    }),
    makeAgent({
      id: "ag-child-10",
      hostId: "host-b",
      workspaceId: "ws-1",
      parentAgentId: "ag-1",
      title: "子项 10",
    }),
    makeAgent({
      id: "ag-child-2",
      hostId: "host-b",
      workspaceId: "ws-1",
      parentAgentId: "ag-1",
      title: "子项 2",
    }),
  ];

  const byName = buildUnifiedSidebarModel({
    workspaces: [wsHostA, wsMulti, wsHostB],
    multiRepoMap,
    agents,
    projects,
    sortMode: "name",
  });

  // 顶层自然排序："任务 2" (host-b proj-1) -> "任务 3" (ws-multi) -> "任务 10" (host-a proj-1)
  assert.deepEqual(
    byName.unifiedItems.map((item) =>
      item.kind === "project-group" ? `${item.hostId}:${item.displayName}` : item.scopedKey,
    ),
    ["host-b:任务 2", toHostScopedKey("host-a", "ws-multi"), "host-a:任务 10"],
  );

  // host-a ws-1 会话按名称自然排序：步骤 2 -> 步骤 10
  const groupA = byName.unifiedItems[2]!;
  if (groupA.kind === "project-group") {
    assert.deepEqual(
      groupA.entries[0]!.agentForest.map((n) => n.agent.title),
      ["步骤 2", "步骤 10"],
    );
  }

  // host-b ws-1 子会话按名称自然排序：子项 2 -> 子项 10，且跨 host 同 ID 未混淆
  const groupB = byName.unifiedItems[0]!;
  if (groupB.kind === "project-group") {
    assert.equal(groupB.entries[0]!.agentForest.length, 1);
    assert.deepEqual(
      groupB.entries[0]!.agentForest[0]!.children.map((n) => n.agent.title),
      ["子项 2", "子项 10"],
    );
  }

  // 搜索过滤：仅命中 "任务" 时，过滤后按名称排序仍生效；仅命中 "zzz" 时只留 host-b 分组
  const filtered = buildUnifiedSidebarModel({
    workspaces: [wsHostA, wsMulti, wsHostB],
    multiRepoMap,
    agents,
    projects,
    searchQuery: "zzz",
    sortMode: "name",
  });
  assert.equal(filtered.unifiedItems.length, 1);
  assert.equal(filtered.unifiedItems[0]!.kind, "project-group");
  if (filtered.unifiedItems[0]!.kind === "project-group") {
    assert.equal(filtered.unifiedItems[0]!.hostId, "host-b");
  }
});

test("buildAgentForest 与 partitionMultiRepoAgents 独立支持 sortMode 且不重挂父子关系", () => {
  const rootA = makeAgent({ id: "r-a", title: "Zebra", createdAt: "2026-05-01T00:00:00Z" });
  const rootB = makeAgent({ id: "r-b", title: "Alpha", createdAt: "2026-05-02T00:00:00Z" });
  const child1 = makeAgent({
    id: "c-1",
    parentAgentId: "r-a",
    title: "Child 10",
    createdAt: "2026-05-01T01:00:00Z",
    lastActivityAt: "2026-05-01T01:00:00Z",
  });
  const child2 = makeAgent({
    id: "c-2",
    parentAgentId: "r-a",
    title: "Child 2",
    createdAt: "2026-05-01T02:00:00Z",
    lastActivityAt: "2026-05-09T00:00:00Z",
  });

  const forestByName = buildAgentForest([rootA, rootB, child1, child2], "name");
  assert.deepEqual(
    forestByName.map((n) => n.agent.id),
    ["r-b", "r-a"],
  );
  assert.deepEqual(
    forestByName[1]!.children.map((n) => n.agent.id),
    ["c-2", "c-1"],
  );

  const repos = makeMeta("m").repos;
  const partitioned = partitionMultiRepoAgents(
    [
      rootA,
      rootB,
      { ...child1, cwd: "/multi/m/api" },
      { ...child2, cwd: "/multi/m/api" },
    ],
    repos,
    "recent_activity",
  );
  assert.deepEqual(
    partitioned.unassignedForest.map((n) => n.agent.id),
    ["r-b", "r-a"],
  );
  assert.deepEqual(
    partitioned.repoGroups[0]!.agentForest.map((n) => n.agent.id),
    ["c-2", "c-1"],
  );
});

test("设置页与工具栏快捷入口共享 SIDEBAR_SORT_OPTIONS 元数据及标签解析", async () => { // 改动原因：锁定设置页与侧栏排序按钮共用选项元数据与文案（轻量档回归）；业务背景：防止两端文案或顺序漂移；影响范围：sidebar-sort-submit.ts、RepoSetsScreen.tsx、MultiRepoSidebar.tsx
  const mod = (await import("../client/settings/sidebar-sort-submit")) as Record<string, unknown>; // 动态读取共享排序控制器模块以兼容 TDD 红灯断言
  const options = mod.SIDEBAR_SORT_OPTIONS as readonly { value: string; label: string; description: string }[] | undefined; // 读取共享选项元数据数组
  const getLabel = mod.getSidebarSortLabel as ((mode: SidebarSortMode) => string) | undefined; // 读取排序标签解析函数
  assert.ok(Array.isArray(options), "sidebar-sort-submit.ts 必须导出共享 SIDEBAR_SORT_OPTIONS"); // 断言共享数组已导出
  assert.equal(typeof getLabel, "function", "sidebar-sort-submit.ts 必须导出 getSidebarSortLabel"); // 断言标签函数已导出
  if (!options || typeof getLabel !== "function") return; // 收窄 TypeScript 类型以通过严格模式检查
  assert.deepEqual(
    options.map((o) => ({ value: o.value, label: o.label })),
    [
      { value: "status", label: "按状态" }, // 改动原因：置顶新增「按状态」排序选项；业务背景：SSF-001 默认排序档位；影响范围：SIDEBAR_SORT_OPTIONS
      { value: "default", label: "当前顺序" },
      { value: "recent_activity", label: "最近活跃" },
      { value: "newest", label: "最新创建" },
      { value: "name", label: "按名称" },
    ],
    "共享排序选项顺序与中文标签必须精确匹配五档契约", // 改动原因：更新为五档契约断言；业务背景：TC-SSF001-01；影响范围：sidebar-sort.test.ts
  ); // 验证五档顺序与文案
  for (const opt of options) { // 遍历校验每项说明文案非空
    assert.ok(typeof opt.description === "string" && opt.description.trim().length > 0, `${opt.value} 缺少说明文案`); // 确保快捷菜单可展示辅助说明
  } // 结束说明文案检查
  assert.equal(getLabel("status" as SidebarSortMode), "按状态"); // 改动原因：验证按状态排序标签；业务背景：SSF-001 新增 status 档位；影响范围：getSidebarSortLabel
  assert.equal(getLabel("default"), "当前顺序"); // 验证 default 文案
  assert.equal(getLabel("recent_activity"), "最近活跃"); // 验证 recent_activity 文案
  assert.equal(getLabel("newest"), "最新创建"); // 验证 newest 文案
  assert.equal(getLabel("name"), "按名称"); // 验证 name 文案
  assert.equal(getLabel("unknown" as SidebarSortMode), "按状态"); // 改动原因：异常枚举兜底回退「按状态」；业务背景：TC-SSF001-01；影响范围：getSidebarSortLabel

  const screen = await readFile(new URL("../client/settings/RepoSetsScreen.tsx", import.meta.url), "utf8"); // 读取设置页源码
  const sidebar = await readFile(new URL("../client/sidebar/MultiRepoSidebar.tsx", import.meta.url), "utf8"); // 读取侧栏源码
  assert.match(screen, /SIDEBAR_SORT_OPTIONS/); // 设置页消费共享元数据
  assert.doesNotMatch(screen, /const SIDEBAR_SORT_OPTIONS\s*=/); // 设置页不再重复硬编码选项列表
  assert.match(sidebar, /SIDEBAR_SORT_OPTIONS/); // 侧栏快捷菜单消费同一元数据
}); // 结束共享元数据回归

test("侧栏工具栏排序按钮在展开/收起态均仅展示图标、紧贴折叠按钮前、具备无障碍语义且复用 SDK 菜单与持久化", async () => { // 改动原因：验证侧栏排序快捷入口的 UI 位置、纯图标约束、无障碍、窄侧栏防挤压及跨端保存守卫；业务背景：工具栏排序快捷入口回归；影响范围：MultiRepoSidebar.tsx
  const sidebarPath = new URL("../client/sidebar/MultiRepoSidebar.tsx", import.meta.url); // 定位侧栏源码文件
  const sidebarText = await readFile(sidebarPath, "utf8"); // 读取完整侧栏源码
  const submitText = await readFile(new URL("../client/settings/sidebar-sort-submit.ts", import.meta.url), "utf8"); // 读取提交控制器源码
  const sourceFile = ts.createSourceFile("MultiRepoSidebar.tsx", sidebarText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX); // 解析 TSX AST

  let sortBtnStart = -1; // 记录排序按钮定义偏移
  let sortBtnNode: ts.Node | null = null; // 记录排序按钮 JSX 节点
  let collapsedGroupNode: ts.JsxElement | null = null; // 记录折叠态右侧图标组容器
  let expandedGroupNode: ts.JsxElement | null = null; // 记录展开态右侧图标组容器
  let sortModalNode: ts.JsxElement | null = null; // 记录排序菜单 Modal 节点

  const getAttrText = (opening: ts.JsxOpeningLikeElement, name: string): string | null => { // 提取 JSX 属性文本
    for (const prop of opening.attributes.properties) { // 遍历属性列表
      if (ts.isJsxAttribute(prop) && prop.name.getText(sourceFile) === name && prop.initializer) { // 命中目标属性
        return prop.initializer.getText(sourceFile); // 返回属性表达式原文
      } // 结束属性匹配
    } // 结束属性遍历
    return null; // 未找到返回 null
  }; // 结束属性读取辅助

  const visit = (node: ts.Node) => { // 遍历 AST 定位排序按钮、工具栏组与菜单弹窗
    if (ts.isJsxElement(node)) { // 检查成对 JSX 元素
      const tag = node.openingElement.tagName.getText(sourceFile); // 读取标签名
      if (tag === "Pressable" && getAttrText(node.openingElement, "testID") === '"sidebar-sort-btn"') { // 定位工具栏排序按钮
        sortBtnNode = node; // 保存节点引用
        sortBtnStart = node.getStart(sourceFile); // 保存起始偏移
      } else if (tag === "View") { // 检查 View 容器是否为右侧图标组
        const styleAttr = getAttrText(node.openingElement, "style"); // 读取 style 属性文本
        if (styleAttr === "{styles.collapsedRightGroup}") collapsedGroupNode = node; // 命中折叠态右侧图标组
        if (styleAttr === "{styles.toolbarRightActions}") expandedGroupNode = node; // 命中展开态右侧图标组
      } else if (tag === "Modal" && getAttrText(node.openingElement, "title") === '"侧栏排序"') { // 定位排序菜单弹窗
        sortModalNode = node; // 保存排序弹窗节点
      } // 结束标签分支
    } // 结束 JSX 元素判断
    ts.forEachChild(node, visit); // 递归遍历子节点
  }; // 结束 AST 遍历器
  visit(sourceFile); // 执行全文件 AST 扫描

  assert.ok(sortBtnNode && sortBtnStart >= 0, "未找到 testID=\"sidebar-sort-btn\" 的工具栏排序按钮"); // 断言排序按钮存在
  const btnText = (sortBtnNode as ts.JsxElement).getText(sourceFile); // 读取按钮完整 JSX 文本
  assert.match(btnText, /styles\.compactIconBtn/, "排序按钮必须沿用 styles.compactIconBtn 样式"); // 校验沿用紧凑图标样式
  assert.match(btnText, /<Icon[\s\S]*name="ArrowUpDown"/, "排序按钮必须使用白名单 ArrowUpDown 图标"); // 校验排序图标
  assert.doesNotMatch(btnText, /<Text\b/, "排序按钮在所有宽度下不得包含可见 <Text> 文字"); // 校验纯图标无文字
  assert.match(btnText, /accessibilityRole="button"/, "排序按钮必须声明 button 无障碍角色"); // 校验按钮语义
  assert.match(btnText, /accessibilityLabel=\{sortButtonLabel\}/, "排序按钮必须绑定含「排序」与当前方式的无障碍标签"); // 校验动态无障碍标签
  assert.match(btnText, /accessibilityState=\{\{\s*expanded:\s*sortMenuOpen\s*\}\}/, "排序按钮必须透传菜单展开状态"); // 校验展开状态
  assert.match(sidebarText, /sortButtonLabel\s*=\s*`排序：\$\{currentSortLabel\}`/, "无障碍标签必须包含「排序」及当前排序方式"); // 校验无障碍标签格式

  assert.ok(collapsedGroupNode, "未找到折叠态右侧图标组 styles.collapsedRightGroup"); // 断言折叠态图标组存在
  assert.ok(expandedGroupNode, "未找到展开态右侧图标组 styles.toolbarRightActions"); // 断言展开态图标组存在
  const collapsedText = (collapsedGroupNode as ts.JsxElement).getText(sourceFile); // 提取折叠态图标组源码
  const expandedText = (expandedGroupNode as ts.JsxElement).getText(sourceFile); // 提取展开态图标组源码
  assert.ok(
    collapsedText.indexOf("{sortToolbarButton}") >= 0 &&
      collapsedText.indexOf("{sortToolbarButton}") < collapsedText.indexOf('accessibilityLabel="展开工具栏"'),
    "折叠态右侧图标组必须把排序按钮放在「展开工具栏」图标紧前",
  ); // 校验折叠态位置顺序
  assert.ok(
    expandedText.indexOf("{sortToolbarButton}") >= 0 &&
      expandedText.indexOf("{sortToolbarButton}") < expandedText.indexOf('accessibilityLabel="收起工具栏"'),
    "展开态右侧图标组必须把排序按钮放在「收起工具栏」图标紧前",
  ); // 校验展开态位置顺序

  // 校验窄侧栏布局防溢出与防挤压样式（collapsedRow 允许换行，右侧图标组禁止压缩）
  assert.match(sidebarText, /toolbarCollapsedRow:\s*\{[\s\S]*?flexWrap:\s*"wrap"/, "折叠工具栏行需允许窄侧栏换行以防溢出"); // 校验折叠行防溢出
  assert.match(sidebarText, /collapsedRightGroup:\s*\{[\s\S]*?flexShrink:\s*0/, "折叠态右侧图标组需禁止挤压变形"); // 校验折叠右侧防挤压
  assert.match(sidebarText, /toolbarRightActions:\s*\{[\s\S]*?flexShrink:\s*0/, "展开态右侧图标组需禁止挤压变形"); // 校验展开右侧防挤压

  // 校验 SDK Modal 菜单与立即关闭/跨端持久化契约，无定时器、无 DOM 违规
  assert.ok(sortModalNode, "未找到 title=\"侧栏排序\" 的 SDK <Modal> 菜单"); // 断言排序弹窗存在
  const modalText = (sortModalNode as ts.JsxElement).getText(sourceFile); // 读取排序弹窗源码
  assert.match(modalText, /onOpenChange=\{setSortMenuOpen\}/, "排序菜单必须通过 SDK Modal onOpenChange 支持 Esc 与点外关闭"); // 校验 Esc/点外关闭通道
  assert.match(modalText, /SIDEBAR_SORT_OPTIONS\.map/, "排序菜单必须渲染共享 SIDEBAR_SORT_OPTIONS"); // 校验渲染共享选项
  assert.match(modalText, /name="Check"/, "排序菜单必须用 Check 图标标记当前选中项"); // 校验当前项标记
  assert.match(modalText, /onPress=\{\(\)\s*=>\s*handleSelectSortMode\(option\.value\)\}/, "选择排序项必须触发统一切换处理器"); // 校验点击回调

  assert.match(
    sidebarText,
    /const handleSelectSortMode = useCallback[\s\S]*?setSortMenuOpen\(false\);[\s\S]*?Platform\.OS === "web"[\s\S]*?setSidebarSortMode\(nextMode\)[\s\S]*?submitSidebarSort\(nativeSortSettingsRef\.current,\s*nextMode/,
    "选择排序项后必须立即关闭菜单，Web 写入 ui-store，Native 复用 submitSidebarSort 乐观锁保存",
  ); // 校验立即关闭与双端保存路径
  assert.doesNotMatch(submitText, /\b(setTimeout|setInterval|document|window)\b/, "原生提交控制器不得引入定时器或 DOM API"); // 校验无定时器与 DOM 违规
}); // 结束工具栏排序快捷入口 AST 回归

test("TC-SSF001-01 & 03: 原生双入口纯辅助接缝同步、读恢复、回滚边界与 11 字段隔离", async () => { // 改动原因：新增 SSF-001 原生排序契约与双入口同步单测；业务背景：覆盖 TC-SSF001-01 与 TC-SSF001-03；影响范围：shared/schema.ts、sidebar-sort-submit.ts
  const { z } = await import("zod"); // 构造旧版 4 档 Schema 验证回滚边界
  const { SidebarSortModeSchema, SidebarSortSettingsSchema, UiDeviceSettingsSchema } = await import("../shared/schema"); // 导入生产 Schema
  const submitMod = (await import("../client/settings/sidebar-sort-submit")) as Record<string, unknown>; // 读取新增纯辅助接缝
  const resolveNativeSortMode = submitMod.resolveNativeSortMode as ((settings: unknown) => SidebarSortMode) | undefined; // 读取原生排序模式解析函数
  const syncNativeSortSettings = submitMod.syncNativeSortSettings as ((settings: unknown, onChange: (mode: SidebarSortMode) => void) => void) | undefined; // 读取原生排序同步函数
  const submitSidebarSort = submitMod.submitSidebarSort as typeof import("../client/settings/sidebar-sort-submit").submitSidebarSort; // 读取提交控制器
  const options = submitMod.SIDEBAR_SORT_OPTIONS as readonly { value: string; label: string; description: string }[]; // 读取选项列表

  assert.equal(typeof resolveNativeSortMode, "function", "sidebar-sort-submit.ts 必须导出 resolveNativeSortMode"); // 断言纯辅助接缝已导出
  assert.equal(typeof syncNativeSortSettings, "function", "sidebar-sort-submit.ts 必须导出 syncNativeSortSettings"); // 断言同步接缝已导出
  if (typeof resolveNativeSortMode !== "function" || typeof syncNativeSortSettings !== "function") return; // 收窄类型

  // 1. 首项为按状态且描述准确，读恢复防 invalid 锁死，提交枚举严格拒绝未知值
  assert.equal(options[0]?.value, "status"); // 首项必须为 status
  assert.equal(options[0]?.label, "按状态"); // 首项标签必须为「按状态」
  assert.equal(SidebarSortModeSchema.safeParse("status").success, true); // 提交枚举允许 status
  assert.equal(SidebarSortModeSchema.safeParse("invalid_mode").success, false); // 提交枚举拒绝非法值
  assert.equal(SidebarSortSettingsSchema.parse({ sidebarSortMode: "corrupted" }).sidebarSortMode, "status"); // 读恢复将损坏值转为 status

  // 2. 真实 Native 回滚边界（路径 A 可无损切回旧合法值；路径 B 旧版 4 档 Schema 读 status 会进入 invalid）
  const LegacySidebarSortSettingsSchema = z.object({ // 模拟回滚后的旧版 4 档 Schema
    sidebarSortMode: z.enum(["default", "recent_activity", "newest", "name"]).default("default"), // 旧版仅支持 4 档
  }); // 结束旧 Schema 构造
  assert.equal(LegacySidebarSortSettingsSchema.safeParse({ sidebarSortMode: "recent_activity" }).success, true); // 路径 A：事前切回旧合法值保持 ready
  assert.equal(LegacySidebarSortSettingsSchema.safeParse({ sidebarSortMode: "status" }).success, false); // 路径 B：未事前切回则旧端读 status 报 invalid

  // 3. 共享可变 SettingsState 桩驱动双消费入口与错误恢复
  let sharedMode: SidebarSortMode = "status"; // 模拟宿主持久化存储的当前排序值
  let sharedRevision = "rev-1"; // 模拟 SDK 乐观锁版本号
  const sectionSynced: SidebarSortMode[] = []; // 记录设置页侧同步轨迹
  const sidebarSynced: SidebarSortMode[] = []; // 记录侧栏侧同步轨迹
  let nextSaveResult: boolean | Error = true; // 控制模拟 save 返回值或抛错
  let reloadCalls = 0; // 统计 reload 调用次数
  const makeReadySnapshot = (saving = false) => ({ // 构造当前最新 SettingsState 快照
    status: "ready" as const, // 文档处于就绪态
    values: { sidebarSortMode: sharedMode }, // 共享同一 sidebar_sort 文档值
    revision: sharedRevision, // 当前乐观锁版本
    saving, // 保存中标志
    saveError: null, // 无保存错误
    save: async (values: { sidebarSortMode: SidebarSortMode }, revision: string) => { // 模拟 SDK 乐观锁保存
      if (nextSaveResult instanceof Error) throw nextSaveResult; // 模拟宿主抛错路径
      if (!nextSaveResult || revision !== sharedRevision) return false; // 模拟返回 false 冲突路径
      sharedMode = values.sidebarSortMode; // 持久化新排序模式
      sharedRevision = `rev-${Number(sharedRevision.split("-")[1] ?? 1) + 1}`; // 递增乐观锁版本号
      return true; // 返回保存成功
    }, // 结束 save 桩
    reset: async () => true, // 补齐 SDK 接口
    reload: async () => { // 模拟从设备存储重载
      reloadCalls += 1; // 递增重载次数
      sharedRevision = `rev-${Number(sharedRevision.split("-")[1] ?? 1) + 1}`; // 刷新版本供下次重试
    }, // 结束 reload 桩
  }); // 结束快照工厂

  assert.equal(resolveNativeSortMode(null), "status"); // 未就绪时兜底回退 status
  assert.equal(resolveNativeSortMode({ status: "loading" }), "status"); // 加载中兜底回退 status
  const initSnap = makeReadySnapshot(); // 获取初始就绪快照
  assert.equal(resolveNativeSortMode(initSnap), "status"); // 就绪态读取文档值
  syncNativeSortSettings(initSnap, (m) => sectionSynced.push(m)); // 驱动入口 1（设置页）
  syncNativeSortSettings(initSnap, (m) => sidebarSynced.push(m)); // 驱动入口 2（侧栏）
  assert.deepEqual(sectionSynced, ["status"]); // 设置页收到 status
  assert.deepEqual(sidebarSynced, ["status"]); // 侧栏收到 status

  const busyLog: boolean[] = []; // 记录交互锁状态变化
  let errorCount = 0; // 记录错误回调触发次数
  const lifecycle = { // 构造提交控制器生命周期句柄
    isMountedRef: { current: true }, // 页面已挂载
    inFlightRef: { current: false }, // 初始空闲
    onBusyChange: (b: boolean) => busyLog.push(b), // 记录 busy 变化
    onSaveError: () => { errorCount += 1; }, // 记录错误提示
  }; // 结束生命周期桩

  // 同值提交短路
  await submitSidebarSort(initSnap, "status", lifecycle); // 同值提交 status
  assert.deepEqual(busyLog, []); // 不应触发保存

  // 异值提交递增 revision 并同步双入口
  await submitSidebarSort(initSnap, "recent_activity", lifecycle); // 提交新排序值
  assert.equal(sharedMode, "recent_activity"); // 共享文档更新为 recent_activity
  assert.equal(sharedRevision, "rev-2"); // revision 递增至 rev-2
  const updatedSnap = makeReadySnapshot(); // 构造更新后快照
  syncNativeSortSettings(updatedSnap, (m) => sectionSynced.push(m)); // 同步设置页
  syncNativeSortSettings(updatedSnap, (m) => sidebarSynced.push(m)); // 同步侧栏
  assert.deepEqual(sectionSynced, ["status", "recent_activity"]); // 双入口一致更新
  assert.deepEqual(sidebarSynced, ["status", "recent_activity"]); // 双入口一致更新

  // save 返回 false 与抛错均走错误恢复并解锁 busy/inFlightRef
  nextSaveResult = false; // 注入 false 冲突
  await submitSidebarSort(updatedSnap, "name", lifecycle); // 尝试切换为 name
  assert.equal(errorCount, 1); // 触发错误提示
  assert.equal(reloadCalls, 1); // 触发 reload 刷新 revision
  assert.equal(lifecycle.inFlightRef.current, false); // 解锁 inFlightRef
  assert.equal(busyLog[busyLog.length - 1], false); // 解锁 busy

  nextSaveResult = new Error("disk error"); // 注入异常拒绝
  await submitSidebarSort(makeReadySnapshot(), "newest", lifecycle); // 尝试切换为 newest
  assert.equal(errorCount, 2); // 再次触发错误提示
  assert.equal(reloadCalls, 2); // 再次触发 reload
  assert.equal(lifecycle.inFlightRef.current, false); // 解锁 inFlightRef
  assert.equal(busyLog[busyLog.length - 1], false); // 解锁 busy

  // 4. 联合反例：14 字段 UiDeviceSettingsSchema 不含 sidebarSortMode
  assert.equal(Object.keys(UiDeviceSettingsSchema.parse({})).length, 14); // 严格维持 14 字段（SSF-001 原 11 字段 + MRH-001 新增 3 个折叠/展开字段）
}); // 结束 TC-SSF001-01 & 03 单测
