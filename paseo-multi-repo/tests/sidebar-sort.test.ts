import assert from "node:assert/strict";
import { readFile } from "node:fs/promises"; // 核对设置页与侧栏接入的实际平台分支。
import test from "node:test";
import { URL } from "node:url"; // 使用 Node 类型定位源码，匹配 readFile 的 PathLike。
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
  const { UiDeviceSettingsSchema, SidebarSortSettingsSchema, sidebarSortSettings } = await import("../shared/schema"); // 读取生产设置定义。
  assert.equal(Object.keys(UiDeviceSettingsSchema.parse({})).length, 11); // 既有文档只保留十一项偏好。
  assert.equal("sidebarSortMode" in UiDeviceSettingsSchema.parse({ sidebarSortMode: "name" }), false); // 旧试验字段被忽略。
  assert.equal(sidebarSortSettings.id, "sidebar_sort"); // 读写专用文档。
  assert.equal(sidebarSortSettings.scope, "device"); // 设备间不共享排序偏好。
  assert.equal(sidebarSortSettings.version, 1); // 首个独立文档版本。
  assert.deepEqual(SidebarSortSettingsSchema.parse({}), { sidebarSortMode: "default" }); // 冷启动缺省保持当前顺序。
  assert.equal(SidebarSortSettingsSchema.safeParse({ sidebarSortMode: "invalid" }).success, false); // 拦截无效排序值。
}); // 结束独立文档用例。

test("设置页和侧栏仅在原生端订阅同一排序设置", async () => { // 核对 Web 分支继续使用本地偏好。
  const screen = await readFile(new URL("../client/settings/RepoSetsScreen.tsx", import.meta.url), "utf8"); // 读取真实设置入口。
  const sidebar = await readFile(new URL("../client/sidebar/MultiRepoSidebar.tsx", import.meta.url), "utf8"); // 读取真实侧栏入口。
  assert.match(screen, /Platform\.OS === "web"\s*\? <WebSidebarSortSection \/>\s*:\s*<NativeSidebarSortSection \/>/); // Web 分支只挂载本地选择器。
  assert.match(screen, /onValueChange=\{setSidebarSortMode\}/); // Web 保持原本设置动作。
  assert.doesNotMatch(screen, /<DeviceUiStoreSync/); // 原生设置页无需通用偏好桥接。
  assert.match(sidebar, /Platform\.OS !== "web".*<NativeSidebarSortSync onChange=\{setNativeSortMode\}/); // 原生侧栏订阅独立文档。
  assert.match(sidebar, /Platform\.OS === "web" \? uiState\.sidebarSortMode : nativeSortMode/); // Web 侧栏模型仍消费本地偏好。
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
