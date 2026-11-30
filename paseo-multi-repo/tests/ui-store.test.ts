import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// 在 Node 测试环境下 stub react-native（含 Flow 语法无法由 tsx 直接执行），确保直接测试真实的 web.ts 与 ui-store.ts
let mockPlatformOs: "web" | "ios" | "android" = "web";
const openedUrls: string[] = [];
const rnStubUrl = new URL("./helpers/react-native-stub.ts", import.meta.url).href;

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react-native" && context.parentURL?.includes("/client/")) {
      return {
        url: rnStubUrl,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

interface FakeWindow {
  localStorage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
  };
  open(url: string): void;
  addEventListener(type: "storage", fn: (e: { key: string | null; newValue: string | null }) => void): void;
  removeEventListener(type: "storage", fn: (e: { key: string | null; newValue: string | null }) => void): void;
  dispatchStorage(key: string | null): void;
}

function installFakeWindow(initial?: Record<string, string>): FakeWindow {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  const listeners = new Set<(e: { key: string | null; newValue: string | null }) => void>();
  const fake: FakeWindow = {
    localStorage: {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => {
        data.set(k, v);
      },
    },
    open: (url) => {
      openedUrls.push(url);
    },
    addEventListener: (_type, fn) => {
      listeners.add(fn);
    },
    removeEventListener: (_type, fn) => {
      listeners.delete(fn);
    },
    dispatchStorage: (key) => {
      const event = { key, newValue: key ? (data.get(key) ?? null) : null };
      for (const fn of listeners) fn(event);
    },
  };
  Object.defineProperty(globalThis, "window", {
    value: fake,
    configurable: true,
    writable: true,
  });
  return fake;
}

Object.defineProperty(globalThis, "__PASEO_TEST_PLATFORM_OS__", {
  get: () => mockPlatformOs,
  configurable: true,
});
Object.defineProperty(globalThis, "__PASEO_TEST_OPENED_URLS__", {
  value: openedUrls,
  configurable: true,
});

test("client/store/ui-store: 默认全折叠、状态切换、跨标签同步与非 Web 降级", async (t) => {
  t.after(() => {
    hooks.deregister();
    Reflect.deleteProperty(globalThis, "window");
  });

  const fakeWin = installFakeWindow();
  const web = await import("../client/web");
  const store = await import("../client/store/ui-store");

  store.resetUiStoreForTest();

  await t.test("1. 默认初始状态：所有父会话的子会话全部折叠（expandedParentAgents 为空对象）", () => {
    const snap = store.getUiStoreSnapshot();
    assert.deepEqual(snap.expandedParentAgents, {});
    assert.deepEqual(snap.collapsedProjects, {});
    assert.deepEqual(snap.collapsedMultiWorkspaces, {});
    assert.deepEqual(snap.focusedRepoByWorkspace, {});
    // 校验 toolbarCollapsed 默认值为 false，且已移除冗余的 showEmptyWorkspaces 字段（决策 C）
    assert.equal(snap.toolbarCollapsed, false);
    assert.equal("showEmptyWorkspaces" in snap, false);
  });

  await t.test("2. toggleParentAgent / collapseAllSubAgents / expandAllSubAgents", () => {
    let notifyCount = 0;
    const unsub = store.subscribeUiStore(() => {
      notifyCount++;
    });

    store.toggleParentAgent("agent-p1");
    assert.deepEqual(store.getUiStoreSnapshot().expandedParentAgents, { "agent-p1": true });
    assert.equal(notifyCount, 1);

    // 再次切换即折叠
    store.toggleParentAgent("agent-p1");
    assert.deepEqual(store.getUiStoreSnapshot().expandedParentAgents, {});

    // 批量展开与一键全折叠
    store.expandAllSubAgents(["agent-p1", "agent-p2", ""]);
    assert.deepEqual(store.getUiStoreSnapshot().expandedParentAgents, {
      "agent-p1": true,
      "agent-p2": true,
    });

    store.collapseAllSubAgents();
    assert.deepEqual(store.getUiStoreSnapshot().expandedParentAgents, {});

    // 重复调用 collapseAllSubAgents 不触发冗余通知
    const before = notifyCount;
    store.collapseAllSubAgents();
    assert.equal(notifyCount, before);

    unsub();
  });

  await t.test("3. toggleProject / toggleMultiWorkspace / setFocusedRepo 与 localStorage 持久化", () => {
    store.resetUiStoreForTest();
    store.toggleProject("proj-1");
    store.toggleMultiWorkspace("ws-1");
    store.setFocusedRepo("ws-1", "repo-api");
    store.setFocusedRepo("ws-2", "repo-web");

    const snap = store.getUiStoreSnapshot();
    assert.deepEqual(snap.collapsedProjects, { "proj-1": true });
    assert.deepEqual(snap.collapsedMultiWorkspaces, { "ws-1": true });
    assert.deepEqual(snap.focusedRepoByWorkspace, { "ws-1": "repo-api", "ws-2": "repo-web" });

    // 清除单工作区聚焦
    store.setFocusedRepo("ws-2", null);
    assert.deepEqual(store.getUiStoreSnapshot().focusedRepoByWorkspace, { "ws-1": "repo-api" });

    // 验证已写入 localStorage
    const persisted = JSON.parse(fakeWin.localStorage.getItem(store.UI_STORE_STORAGE_KEY) ?? "{}") as Record<
      string,
      unknown
    >;
    assert.deepEqual(persisted.focusedRepoByWorkspace, { "ws-1": "repo-api" });
  });

  await t.test("4. 跨标签 storage 事件同步与损坏 JSON 容错", () => {
    let seen = false;
    const unsub = store.subscribeUiStore(() => {
      seen = true;
    });

    fakeWin.localStorage.setItem(
      store.UI_STORE_STORAGE_KEY,
      JSON.stringify({
        expandedParentAgents: { "agent-remote": true, invalid: "bad" },
        focusedRepoByWorkspace: { "ws-remote": "repo-x" },
      }),
    );
    fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY);
    assert.equal(seen, true);
    assert.deepEqual(store.getUiStoreSnapshot().expandedParentAgents, { "agent-remote": true });
    assert.deepEqual(store.getUiStoreSnapshot().focusedRepoByWorkspace, { "ws-remote": "repo-x" });

    // 损坏 JSON 时安全回退全空默认态
    fakeWin.localStorage.setItem(store.UI_STORE_STORAGE_KEY, "{broken json");
    assert.deepEqual(web.readLocalJson(store.UI_STORE_STORAGE_KEY, { ok: true }), { ok: true });
    fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY);
    assert.deepEqual(store.getUiStoreSnapshot().expandedParentAgents, {});

    unsub();
  });

  await t.test("5. S6: 双 Host 同裸 ID（wks_1 / proj_1 / ag_1）在 UI 状态中严格隔离", () => {
    store.resetUiStoreForTest();
    const keyProjA = store.toHostScopedKey("host-a", "proj_1");
    const keyProjB = store.toHostScopedKey("host-b", "proj_1");
    const keyWsA = store.toHostScopedKey("host-a", "wks_1");
    const keyWsB = store.toHostScopedKey("host-b", "wks_1");
    const keyAgA = store.toHostScopedKey("host-a", "ag_1");
    const keyAgB = store.toHostScopedKey("host-b", "ag_1");

    store.toggleProject(keyProjA);
    store.toggleMultiWorkspace(keyWsA);
    store.toggleParentAgent(keyAgA);
    store.setFocusedRepo(keyWsA, "repo-api");
    store.setFocusedRepo(keyWsB, "repo-web");

    const snap = store.getUiStoreSnapshot();
    assert.equal(snap.collapsedProjects[keyProjA], true);
    assert.equal(snap.collapsedProjects[keyProjB], undefined);
    assert.equal(snap.collapsedMultiWorkspaces[keyWsA], true);
    assert.equal(snap.collapsedMultiWorkspaces[keyWsB], undefined);
    assert.equal(snap.expandedParentAgents[keyAgA], true);
    assert.equal(snap.expandedParentAgents[keyAgB], undefined);
    assert.equal(snap.focusedRepoByWorkspace[keyWsA], "repo-api");
    assert.equal(snap.focusedRepoByWorkspace[keyWsB], "repo-web");

    // 清除 Host A 的聚焦不影响 Host B
    store.setFocusedRepo(keyWsA, null);
    assert.equal(store.getUiStoreSnapshot().focusedRepoByWorkspace[keyWsA], undefined);
    assert.equal(store.getUiStoreSnapshot().focusedRepoByWorkspace[keyWsB], "repo-web");
  });

  await t.test("6. 非 Web 端（Platform.OS === ios）安全降级无操作", () => {
    mockPlatformOs = "ios";
    try {
      assert.deepEqual(web.readLocalJson("any-key", { fallback: 1 }), { fallback: 1 });
      // writeLocalJson 不应修改 localStorage
      fakeWin.localStorage.setItem("guard-key", JSON.stringify({ unchanged: true }));
      web.writeLocalJson("guard-key", { unchanged: false });
      assert.equal(fakeWin.localStorage.getItem("guard-key"), JSON.stringify({ unchanged: true }));
      const unsub = web.subscribeLocalStorage("guard-key", () => {
        assert.fail("非 Web 端不应触发 storage 订阅回调");
      });
      fakeWin.dispatchStorage("guard-key");
      unsub();
    } finally {
      mockPlatformOs = "web";
    }
  });

  await t.test("7. toolbarCollapsed 默认值、切换/显式设置、持久化与旧快照冗余字段忽略", () => {
    store.resetUiStoreForTest();
    assert.equal(store.getUiStoreSnapshot().toolbarCollapsed, false);

    let notifyCount = 0;
    const unsub = store.subscribeUiStore(() => {
      notifyCount++;
    });

    // 切换折叠状态并校验 localStorage 持久化
    store.toggleToolbarCollapsed();
    assert.equal(store.getUiStoreSnapshot().toolbarCollapsed, true);
    assert.equal(notifyCount, 1);

    const persisted = JSON.parse(fakeWin.localStorage.getItem(store.UI_STORE_STORAGE_KEY) ?? "{}") as Record<
      string,
      unknown
    >;
    assert.equal(persisted.toolbarCollapsed, true);

    // 重复设置相同值不触发冗余通知
    store.setToolbarCollapsed(true);
    assert.equal(notifyCount, 1);

    store.setToolbarCollapsed(false);
    assert.equal(store.getUiStoreSnapshot().toolbarCollapsed, false);
    assert.equal(notifyCount, 2);

    // 模拟跨标签同步加载含 toolbarCollapsed 与历史遗留 showEmptyWorkspaces 的旧快照（决策 C/D）
    fakeWin.localStorage.setItem(
      store.UI_STORE_STORAGE_KEY,
      JSON.stringify({
        toolbarCollapsed: true,
        showEmptyWorkspaces: true,
      }),
    );
    fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY);
    assert.equal(store.getUiStoreSnapshot().toolbarCollapsed, true);
    assert.equal("showEmptyWorkspaces" in store.getUiStoreSnapshot(), false);

    unsub();
  });

  await t.test("8. collapsedProjectGroups 默认值、toggleProjectGroupCollapsed 持久化与旧版快照向后兼容", () => {
    store.resetUiStoreForTest();
    assert.deepEqual(store.getUiStoreSnapshot().collapsedProjectGroups, {});

    const groupKey = `${store.toHostScopedKey("host-1", "git:/repos/insurance-mcp-server/.git")}`;
    store.toggleProjectGroupCollapsed(groupKey);
    assert.deepEqual(store.getUiStoreSnapshot().collapsedProjectGroups, { [groupKey]: true });

    const persisted = JSON.parse(fakeWin.localStorage.getItem(store.UI_STORE_STORAGE_KEY) ?? "{}") as Record<
      string,
      unknown
    >;
    assert.deepEqual(persisted.collapsedProjectGroups, { [groupKey]: true });

    // 再次切换恢复展开（从字典移除）
    store.toggleProjectGroupCollapsed(groupKey);
    assert.deepEqual(store.getUiStoreSnapshot().collapsedProjectGroups, {});

    // 加载不含 collapsedProjectGroups 的旧版 v1 快照时安全回退 {}（需存在活跃订阅以激活 storage 监听）
    const unsubCompat = store.subscribeUiStore(() => {});
    try {
      fakeWin.localStorage.setItem(
        store.UI_STORE_STORAGE_KEY,
        JSON.stringify({
          collapsedProjects: { "host-1:old-proj": true },
          toolbarCollapsed: false,
        }),
      );
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY);
      assert.deepEqual(store.getUiStoreSnapshot().collapsedProjectGroups, {});
      assert.deepEqual(store.getUiStoreSnapshot().collapsedProjects, { "host-1:old-proj": true });
    } finally {
      unsubCompat();
    }
  });
  await t.test("9. 宿主顶部导航折叠状态支持持久化、旧版快照和跨标签同步", () => { // 使用真实 UI store 验证新字段沿用 v1 存储。
    store.resetUiStoreForTest(); // 从全新状态验证默认行为。
    assert.equal(store.getUiStoreSnapshot().hostHeaderNavCollapsed, false); // 初次使用保留顶部导航。
    store.toggleHostHeaderNavCollapsed(); // 模拟用户点击收起顶部菜单。
    assert.equal(store.getUiStoreSnapshot().hostHeaderNavCollapsed, true); // 确认内存态已更新。
    assert.equal(web.readLocalJson<{ hostHeaderNavCollapsed?: boolean }>(store.UI_STORE_STORAGE_KEY, {}).hostHeaderNavCollapsed, true); // 确认沿用已有存储 key。
    store.setHostHeaderNavCollapsed(false); // 模拟显式恢复顶部导航。
    assert.equal(store.getUiStoreSnapshot().hostHeaderNavCollapsed, false); // 确认恢复内存态。
    assert.equal(web.readLocalJson<{ hostHeaderNavCollapsed?: boolean }>(store.UI_STORE_STORAGE_KEY, {}).hostHeaderNavCollapsed, false); // 确认展开也会保存。
    const unsubscribe = store.subscribeUiStore(() => {}); // 模拟侧边栏订阅跨标签事件。
    try { // 确保断言失败时也会释放订阅。
      fakeWin.localStorage.setItem(store.UI_STORE_STORAGE_KEY, JSON.stringify({ toolbarCollapsed: true, hostHeaderNavCollapsed: true })); // 另一个标签收起两级顶部区域。
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 触发真实的跨标签同步逻辑。
      assert.equal(store.getUiStoreSnapshot().hostHeaderNavCollapsed, true); // 验证另一个标签的折叠偏好生效。
      fakeWin.localStorage.setItem(store.UI_STORE_STORAGE_KEY, JSON.stringify({ toolbarCollapsed: true })); // 模拟升级前生成的 v1 快照。
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 通过同一个入口重新加载旧快照。
      assert.equal(store.getUiStoreSnapshot().hostHeaderNavCollapsed, false); // 旧版快照缺字段时展开顶部导航。
      assert.equal(store.getUiStoreSnapshot().toolbarCollapsed, true); // 保留旧版已设置的插件工具栏状态。
    } finally { // 结束跨标签场景。
      unsubscribe(); // 释放该测试的存储事件订阅。
    } // 结束订阅生命周期。
  }); // 结束宿主导航偏好覆盖。

  await t.test("10. TC-MRW001-02: singleRepoIsolationMode 默认值、旧快照/非法枚举回退与持久化重建恢复", async () => { // 验证单仓隔离模式记忆与兼容（DEC-MRW001-06）
    store.resetUiStoreForTest(); // 重置至全新默认态
    assert.equal(store.getUiStoreSnapshot().singleRepoIsolationMode, "branch-off"); // 默认值必须为 branch-off

    const unsub = store.subscribeUiStore(() => {}); // 激活跨标签 storage 监听以模拟重载旧快照
    try { // 确保测试结束释放订阅
      // 1. 读取不含 singleRepoIsolationMode 的旧版 v1 快照：回退 branch-off 且保留既有字段
      fakeWin.localStorage.setItem( // 写入缺少新字段的旧快照
        store.UI_STORE_STORAGE_KEY, // 沿用既有 v1 存储键
        JSON.stringify({ toolbarCollapsed: true, diffViewMode: "split" }), // 旧快照仅含历史字段
      ); // 结束写入
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 触发 store 重新反序列化校验
      assert.equal(store.getUiStoreSnapshot().singleRepoIsolationMode, "branch-off"); // 缺字段安全回退 branch-off
      assert.equal(store.getUiStoreSnapshot().toolbarCollapsed, true); // 保留其他有效字段
      assert.equal(store.getUiStoreSnapshot().diffViewMode, "split"); // 保留其他有效字段

      // 2. 读取携带非法枚举值的快照：回退 branch-off 且保留其他有效字段
      fakeWin.localStorage.setItem( // 写入非法枚举值快照
        store.UI_STORE_STORAGE_KEY, // 同一存储键
        JSON.stringify({ toolbarCollapsed: true, singleRepoIsolationMode: "invalid-mode" }), // 非法模式值
      ); // 结束写入
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 触发反序列化校验
      assert.equal(store.getUiStoreSnapshot().singleRepoIsolationMode, "branch-off"); // 非法枚举回退 branch-off
      assert.equal(store.getUiStoreSnapshot().toolbarCollapsed, true); // 其余字段无损保留

      // 3. 写入 local 后持久化并校验重新加载恢复为 local
      store.setSingleRepoIsolationMode("local"); // 切换为直接打开本地目录模式
      assert.equal(store.getUiStoreSnapshot().singleRepoIsolationMode, "local"); // 内存态同步更新
      assert.equal( // 校验写入 localStorage 的持久化值
        web.readLocalJson<{ singleRepoIsolationMode?: string }>(store.UI_STORE_STORAGE_KEY, {}).singleRepoIsolationMode, // 读取存储值
        "local", // 断言持久化为 local
      ); // 结束断言
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 模拟重建/刷新从 storage 读回
      assert.equal(store.getUiStoreSnapshot().singleRepoIsolationMode, "local"); // 确认恢复为 local

      // 4. 写入 checkout-branch 后持久化并校验重新加载恢复为 checkout-branch
      store.setSingleRepoIsolationMode("checkout-branch"); // 切换为检出已有分支模式
      assert.equal(store.getUiStoreSnapshot().singleRepoIsolationMode, "checkout-branch"); // 内存态同步更新
      assert.equal( // 校验写入 localStorage 的持久化值
        web.readLocalJson<{ singleRepoIsolationMode?: string }>(store.UI_STORE_STORAGE_KEY, {}).singleRepoIsolationMode, // 读取存储值
        "checkout-branch", // 断言持久化为 checkout-branch
      ); // 结束断言
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 模拟重建/刷新从 storage 读回
      assert.equal(store.getUiStoreSnapshot().singleRepoIsolationMode, "checkout-branch"); // 确认恢复为 checkout-branch
    } finally { // 释放订阅句柄
      unsub(); // 清理 storage 监听
    } // 结束 finally
  }); // 结束 TC-MRW001-02 测试

  await t.test("11. TC-MSG001-06: collapsedMultiRepos 默认展开、旧版 v1 兼容、坏值清洗、Host/工作区/仓隔离与幂等无通知", () => { // 验证 CONTRACT-MSG001-04 子仓折叠态全契约
    store.resetUiStoreForTest(); // 从全新默认态开始
    assert.deepEqual(store.getUiStoreSnapshot().collapsedMultiRepos, {}); // 默认为空对象即所有子仓默认展开

    let notifyCount = 0; // 统计 store 订阅通知次数以验证幂等 no-op 不触发多余重绘
    const unsub = store.subscribeUiStore(() => { // 注册订阅者并同时激活跨标签 storage 监听
      notifyCount += 1; // 每次状态真实变更递增计数
    }); // 结束订阅注册
    try { // 确保异常时也清理订阅
      // 1) 读取缺少 collapsedMultiRepos 的旧版 v1 快照：新字段默认 {} 且既有字段无损保留
      fakeWin.localStorage.setItem( // 写入旧版 v1 快照 JSON
        store.UI_STORE_STORAGE_KEY,
        JSON.stringify({
          collapsedMultiWorkspaces: { "host-1:ws-1": true },
          expandedParentAgents: { "host-1:ag-1": true },
          focusedRepoByWorkspace: { "host-1:ws-1": "repo-ins" },
          toolbarCollapsed: true,
        }),
      );
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 触发反序列化与 sanitizeState
      assert.deepEqual(store.getUiStoreSnapshot().collapsedMultiRepos, {}); // 缺失新字段回退 {}
      assert.deepEqual(store.getUiStoreSnapshot().collapsedMultiWorkspaces, { "host-1:ws-1": true }); // 保留旧字段
      assert.deepEqual(store.getUiStoreSnapshot().expandedParentAgents, { "host-1:ag-1": true }); // 保留旧字段
      assert.deepEqual(store.getUiStoreSnapshot().focusedRepoByWorkspace, { "host-1:ws-1": "repo-ins" }); // 保留旧字段
      assert.equal(store.getUiStoreSnapshot().toolbarCollapsed, true); // 保留旧字段

      // 2) 清洗坏值：仅接受值为严格 true 且键非空的条目，其余 false/字符串/数字全部丢弃
      fakeWin.localStorage.setItem( // 写入含新旧字段与非法类型的快照
        store.UI_STORE_STORAGE_KEY,
        JSON.stringify({
          collapsedMultiRepos: {
            "host-1:ws-1:repo-ins": true, // 合法条目保留
            "host-1:ws-1:repo-bad-false": false, // 非 true 丢弃
            "host-1:ws-1:repo-bad-str": "true", // 字符串丢弃
            "host-1:ws-1:repo-bad-num": 1, // 数字丢弃
            "": true, // 空键丢弃
          },
          focusedRepoByWorkspace: { "host-1:ws-1": "repo-uranus" },
        }),
      );
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 触发清洗
      assert.deepEqual(store.getUiStoreSnapshot().collapsedMultiRepos, {
        "host-1:ws-1:repo-ins": true,
      });

      // 3) Host / 工作区 / 仓库三级键隔离 + toggleMultiRepo / expandMultiRepo / expandAllMultiRepos
      store.resetUiStoreForTest(); // 重置状态准备测试动作
      const keyHostARepo1 = `${store.toHostScopedKey("host-a", "ws-1")}:repo-ins`; // host-a 同裸 ID 键
      const keyHostBRepo1 = `${store.toHostScopedKey("host-b", "ws-1")}:repo-ins`; // host-b 同裸 ID 键
      const keyHostARepo2 = `${store.toHostScopedKey("host-a", "ws-1")}:repo-uranus`; // 同工作区另一子仓键

      const countBeforeEmptyNoop = notifyCount; // 记录空态下调用 no-op 前的通知次数
      store.expandMultiRepo(keyHostARepo1); // 不存在该键时应直接 no-op，不通知不写存储
      store.expandAllMultiRepos(); // 已为空时应直接 no-op，不通知不写存储
      store.toggleMultiRepo(""); // 空 key 安全忽略
      store.expandMultiRepo(""); // 空 key 安全忽略
      assert.equal(notifyCount, countBeforeEmptyNoop); // 确认零多余通知

      store.toggleMultiRepo(keyHostARepo1); // 折叠 host-a/ws-1/repo-ins
      store.toggleMultiRepo(keyHostARepo2); // 折叠 host-a/ws-1/repo-uranus
      assert.equal(store.getUiStoreSnapshot().collapsedMultiRepos[keyHostARepo1], true); // 目标仓已折叠
      assert.equal(store.getUiStoreSnapshot().collapsedMultiRepos[keyHostARepo2], true); // 兄弟仓已折叠
      assert.equal(store.getUiStoreSnapshot().collapsedMultiRepos[keyHostBRepo1], undefined); // host-b 同裸 ID 不受影响

      // 校验持久化内容且合成新快照保持所有旧字段对基线旧 store 可读
      const rawPersisted = fakeWin.localStorage.getItem(store.UI_STORE_STORAGE_KEY);
      assert.ok(rawPersisted); // 已写入持久化 JSON
      const parsedNewSnapshot = JSON.parse(rawPersisted) as Record<string, unknown>;
      assert.deepEqual(parsedNewSnapshot.collapsedMultiRepos, {
        [keyHostARepo1]: true,
        [keyHostARepo2]: true,
      });
      assert.deepEqual(parsedNewSnapshot.collapsedProjects, {}); // 旧字段完整存在可读
      assert.deepEqual(parsedNewSnapshot.collapsedMultiWorkspaces, {}); // 旧字段完整存在可读
      assert.deepEqual(parsedNewSnapshot.expandedParentAgents, {}); // 旧字段完整存在可读
      assert.deepEqual(parsedNewSnapshot.focusedRepoByWorkspace, {}); // 旧字段完整存在可读
      assert.equal(parsedNewSnapshot.diffViewMode, "unified"); // 旧字段完整存在可读

      // 模拟页面刷新重新从 localStorage 读回仍保持折叠态
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY);
      assert.equal(store.getUiStoreSnapshot().collapsedMultiRepos[keyHostARepo1], true);

      // 单仓 expandMultiRepo 仅清除目标键，不影响兄弟仓；重复调用不触发通知
      store.expandMultiRepo(keyHostARepo1);
      assert.equal(store.getUiStoreSnapshot().collapsedMultiRepos[keyHostARepo1], undefined);
      assert.equal(store.getUiStoreSnapshot().collapsedMultiRepos[keyHostARepo2], true);
      const countAfterSingleExpand = notifyCount;
      store.expandMultiRepo(keyHostARepo1); // 重复展开已展开仓 -> no-op
      assert.equal(notifyCount, countAfterSingleExpand);

      // toggleMultiRepo 再次切换折叠后再用 expandAllMultiRepos 一键恢复全展开
      store.toggleMultiRepo(keyHostBRepo1);
      assert.equal(store.getUiStoreSnapshot().collapsedMultiRepos[keyHostBRepo1], true);
      store.expandAllMultiRepos();
      assert.deepEqual(store.getUiStoreSnapshot().collapsedMultiRepos, {});
      const countAfterExpandAll = notifyCount;
      store.expandAllMultiRepos(); // 已为空重复全展开 -> no-op
      assert.equal(notifyCount, countAfterExpandAll);
    } finally { // 结束订阅清理
      unsub(); // 释放监听器
    } // 结束 finally
  }); // 结束 TC-MSG001-06 测试

});
