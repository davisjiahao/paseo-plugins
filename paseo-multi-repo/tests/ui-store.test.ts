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

  await t.test("12. TC-MRP2001-20: 旧 v1 兼容、非法记录清洗、跨工作区隔离、CRUD/重开/清空 sent 与待发计数", async () => { // 合并保留 Phase 2（MRP2-001）12–16 组批注持久化与降级单测
    store.resetUiStoreForTest(); // 从全新默认态开始校验
    assert.deepEqual(store.getUiStoreSnapshot().reviewCommentsByWorkspace, {}); // 默认批注字典为空对象
    assert.equal(store.getUiStoreSnapshot().storageDegraded, false); // 默认未进入持久化降级态

    const wsA = store.toHostScopedKey("host-1", "ws-a"); // 工作区 A 作用域键
    const wsB = store.toHostScopedKey("host-1", "ws-b"); // 工作区 B 作用域键

    // 1) 读取旧 v1 快照：原折叠/视图/单仓偏好一致，新字段默认 {}
    const unsub = store.subscribeUiStore(() => {}); // 激活 storage 事件监听
    try { // 确保异常时也清理订阅
      fakeWin.localStorage.setItem( // 写入不含 reviewCommentsByWorkspace 的旧 v1 快照
        store.UI_STORE_STORAGE_KEY,
        JSON.stringify({
          collapsedProjects: { "host-1:proj-1": true },
          collapsedMultiRepos: { "host-1:ws-a:repo-api": true },
          diffViewMode: "split",
          singleRepoIsolationMode: "local",
          toolbarCollapsed: true,
        }),
      );
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 触发反序列化清洗
      const v1Snap = store.getUiStoreSnapshot(); // 读取清洗后快照
      assert.deepEqual(v1Snap.collapsedProjects, { "host-1:proj-1": true }); // 保留原折叠偏好
      assert.deepEqual(v1Snap.collapsedMultiRepos, { "host-1:ws-a:repo-api": true }); // 保留原多仓子仓折叠偏好
      assert.equal(v1Snap.diffViewMode, "split"); // 保留原 Diff 视图模式
      assert.equal(v1Snap.singleRepoIsolationMode, "local"); // 保留原单仓隔离偏好
      assert.equal(v1Snap.toolbarCollapsed, true); // 保留原工具栏折叠态
      assert.deepEqual(v1Snap.reviewCommentsByWorkspace, {}); // 缺失新字段安全回退 {}

      // 2) 非对象字段、非法记录与旧偏好同时出现时：只剔非法记录，保留旧偏好与合法记录
      fakeWin.localStorage.setItem( // 写入非对象 reviewCommentsByWorkspace
        store.UI_STORE_STORAGE_KEY,
        JSON.stringify({
          diffViewMode: "split",
          singleRepoIsolationMode: "checkout-branch",
          reviewCommentsByWorkspace: "not-an-object",
        }),
      );
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 触发反序列化
      assert.deepEqual(store.getUiStoreSnapshot().reviewCommentsByWorkspace, {}); // 非对象安全回退 {}
      assert.equal(store.getUiStoreSnapshot().diffViewMode, "split"); // 保留既有偏好
      assert.equal(store.getUiStoreSnapshot().singleRepoIsolationMode, "checkout-branch"); // 保留既有偏好

      fakeWin.localStorage.setItem( // 写入混含合法与非法记录的快照
        store.UI_STORE_STORAGE_KEY,
        JSON.stringify({
          diffViewMode: "split",
          reviewCommentsByWorkspace: {
            [wsA]: [
              { // 合法记录应完整保留
                id: "rc_valid_1",
                workspaceKey: wsA,
                repoId: "repo-api",
                repoAlias: "api",
                filePath: "src/a.ts",
                scope: "unstaged",
                side: "new",
                lineNumber: 12,
                contextLines: ["+const a = 1;"],
                body: "保留此合法批注",
                status: "draft",
                updatedAt: "2026-12-01T00:00:00.000Z",
              },
              { // 纯空白 body 非法应剔除
                id: "rc_blank_body",
                workspaceKey: wsA,
                repoId: "repo-api",
                repoAlias: "api",
                filePath: "src/a.ts",
                scope: "unstaged",
                side: "new",
                lineNumber: 13,
                contextLines: [],
                body: "   \n\t ",
                status: "draft",
                updatedAt: "2026-12-01T00:00:00.000Z",
              },
              { // 非法枚举 scope 应剔除
                id: "rc_bad_scope",
                workspaceKey: wsA,
                repoId: "repo-api",
                repoAlias: "api",
                filePath: "src/a.ts",
                scope: "invalid-scope",
                side: "new",
                lineNumber: 14,
                contextLines: [],
                body: "非法 scope",
                status: "draft",
                updatedAt: "2026-12-01T00:00:00.000Z",
              },
              { // 行号 <= 0 非法应剔除
                id: "rc_bad_line",
                workspaceKey: wsA,
                repoId: "repo-api",
                repoAlias: "api",
                filePath: "src/a.ts",
                scope: "unstaged",
                side: "old",
                lineNumber: 0,
                contextLines: [],
                body: "非法行号",
                status: "draft",
                updatedAt: "2026-12-01T00:00:00.000Z",
              },
              "raw-invalid-entry", // 非对象记录应剔除
            ],
            "host-1:ws-bad-array": "not-an-array", // 非数组工作区项应剔除
          },
        }),
      );
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 触发清洗
      assert.equal(store.getUiStoreSnapshot().diffViewMode, "split"); // 保留旧偏好
      const cleanedA = store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsA); // 读取清洗后的 A 列表
      assert.equal(cleanedA.length, 1); // 仅保留唯一合法记录
      assert.equal(cleanedA[0]?.id, "rc_valid_1"); // 合法记录 ID 精确一致

      // 3) 保存 A/B 工作区草稿，重新创建 store（动态新模块实例）恢复本工作区且严格隔离
      store.resetUiStoreForTest(); // 清空准备写入 A/B 草稿
      const addA1 = store.addReviewComment({ // 在 A 新增草稿 1
        workspaceKey: wsA,
        repoId: "repo-api",
        repoAlias: "api",
        filePath: "src/api.ts",
        scope: "unstaged",
        side: "new",
        lineNumber: 10,
        contextLines: ["+return ok;"],
        body: "工作区 A 批注 1",
      });
      const addA2 = store.addReviewComment({ // 在 A 新增草稿 2
        workspaceKey: wsA,
        repoId: "repo-api",
        repoAlias: "api",
        filePath: "src/api.ts",
        scope: "staged",
        side: "old",
        lineNumber: 5,
        contextLines: ["-oldCall();"],
        body: "工作区 A 批注 2",
      });
      const addB1 = store.addReviewComment({ // 在 B 新增草稿 1
        workspaceKey: wsB,
        repoId: "repo-web",
        repoAlias: "web",
        filePath: "src/web.tsx",
        scope: "unstaged",
        side: "new",
        lineNumber: 20,
        contextLines: ["+render()"],
        body: "工作区 B 批注 1",
      });
      assert.equal(addA1.ok, true); // 确认新增成功
      assert.equal(addA2.ok, true); // 确认新增成功
      assert.equal(addB1.ok, true); // 确认新增成功
      assert.equal(store.countDraftReviewComments(store.getUiStoreSnapshot(), wsA), 2); // A 待发为 2
      assert.equal(store.countDraftReviewComments(store.getUiStoreSnapshot(), wsB), 1); // B 待发为 1

      // 通过独立 query 参数重新加载模块模拟全新页面/store 实例恢复
      const freshStore = (await import(`../client/store/ui-store.ts?tc20_reload=${Date.now()}`)) as typeof store;
      assert.equal(freshStore.getWorkspaceReviewComments(freshStore.getUiStoreSnapshot(), wsA).length, 2); // 新实例完整恢复 A
      assert.equal(freshStore.getWorkspaceReviewComments(freshStore.getUiStoreSnapshot(), wsB).length, 1); // 新实例完整恢复 B

      // 4) 编辑 / 标记已发 / 重新打开 / 删除 / 清空 sent 仅影响目标项且待发计数一致
      const idA1 = addA1.comment!.id; // A 草稿 1 ID
      const idA2 = addA2.comment!.id; // A 草稿 2 ID
      const idB1 = addB1.comment!.id; // B 草稿 1 ID

      const editRes = store.updateReviewComment(wsA, idA1, "工作区 A 批注 1（已编辑）"); // 编辑 A1
      assert.equal(editRes.ok, true); // 编辑成功
      assert.equal(editRes.comment?.body, "工作区 A 批注 1（已编辑）"); // 正文已更新
      assert.equal(store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsA).find((c) => c.id === idA2)?.body, "工作区 A 批注 2"); // A2 未受影响
      assert.equal(store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsB).find((c) => c.id === idB1)?.body, "工作区 B 批注 1"); // B1 未受影响

      // 标记 A1 为 sent（含 sentToAgentId 与 sentAt）
      const sentCount = store.markReviewCommentsSent(wsA, [idA1], "ag-target-1"); // 标记已发
      assert.equal(sentCount, 1); // 仅更新 1 条
      const sentItem = store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsA).find((c) => c.id === idA1); // 读取已发条目
      assert.equal(sentItem?.status, "sent"); // 状态转为 sent
      assert.equal(sentItem?.sentToAgentId, "ag-target-1"); // 记录目标 Agent ID
      assert.ok(sentItem?.sentAt && sentItem.sentAt.length > 0); // 记录发送时间
      assert.equal(store.countDraftReviewComments(store.getUiStoreSnapshot(), wsA), 1); // A 待发降至 1
      assert.equal(store.countDraftReviewComments(store.getUiStoreSnapshot(), wsB), 1); // B 待发不变

      // 重新打开 A1（sent -> draft）
      const reopened = store.reopenReviewComment(wsA, idA1); // 重开为草稿
      assert.equal(reopened?.status, "draft"); // 恢复 draft
      assert.equal(reopened?.sentToAgentId, undefined); // 清除历史 sentToAgentId
      assert.equal(reopened?.sentAt, undefined); // 清除历史 sentAt
      assert.equal(store.countDraftReviewComments(store.getUiStoreSnapshot(), wsA), 2); // A 待发恢复 2

      // 再次标记 A1 已发后执行清空 sent：仅清理 A 中已发条目，保留 A2 draft 与 B 全部条目
      store.markReviewCommentsSent(wsA, [idA1], "ag-target-2"); // 再次标记 A1 已发
      const clearedCount = store.clearSentReviewComments(wsA); // 清空 A 已发批注
      assert.equal(clearedCount, 1); // 清理 1 条
      assert.deepEqual(
        store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsA).map((c) => c.id),
        [idA2],
      ); // 仅剩 A2 draft
      assert.equal(store.countDraftReviewComments(store.getUiStoreSnapshot(), wsA), 1); // 待发计数一致
      assert.equal(store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsB).length, 1); // B 不受影响

      // 删除 A2 仅影响目标项
      assert.equal(store.deleteReviewComment(wsA, idA2), true); // 删除成功
      assert.equal(store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsA).length, 0); // A 清空
      assert.equal(store.countDraftReviewComments(store.getUiStoreSnapshot(), wsA), 0); // 待发归零
      assert.equal(store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsB).length, 1); // B 完好
    } finally { // 释放监听
      unsub(); // 清理跨标签监听
    } // 结束 finally
  }); // 结束 TC-MRP2001-20 测试

  await t.test("13. TC-MRP2001-21: 空白拒绝、4000/4001 字符前台拒绝与历史脏快照确定性截断、200 条单工作区上限", () => { // 覆盖 TC-MRP2001-21 全量边界
    store.resetUiStoreForTest(); // 清空基线状态
    const wsA = store.toHostScopedKey("host-1", "ws-limit-a"); // 工作区 A
    const wsB = store.toHostScopedKey("host-1", "ws-limit-b"); // 工作区 B

    // 1) 纯空白拒绝保存
    const blankRes = store.addReviewComment({ // 尝试写入纯空白批注
      workspaceKey: wsA,
      repoId: "repo-a",
      repoAlias: "api",
      filePath: "src/x.ts",
      scope: "unstaged",
      side: "new",
      lineNumber: 1,
      contextLines: [],
      body: "   \n\t  ",
    });
    assert.equal(blankRes.ok, false); // 必须拒绝
    assert.equal(blankRes.code, "EMPTY_BODY"); // 明确空内容错误码
    assert.equal(store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsA).length, 0); // 未落库

    // 2) 精确 4000 字符接受保存
    const body4000 = "x".repeat(4000); // 构造精确 4000 字符正文
    const ok4000 = store.addReviewComment({ // 新增 4000 字符批注
      workspaceKey: wsA,
      repoId: "repo-a",
      repoAlias: "api",
      filePath: "src/x.ts",
      scope: "unstaged",
      side: "new",
      lineNumber: 2,
      contextLines: ["+line2"],
      body: body4000,
    });
    assert.equal(ok4000.ok, true); // 4000 字符应允许保存
    assert.equal(ok4000.comment?.body.length, 4000); // 完整保存 4000 字符
    const persistedId = ok4000.comment!.id; // 记录合法批注 ID

    // 3) 4001 字符前台新增与编辑均拒绝保存并提示超限，保留原持久稿（调用方编辑器原文不被截断）
    const editorText4001 = `${"a".repeat(4000)}Z`; // 4001 字符含唯一尾字符 Z
    const add4001 = store.addReviewComment({ // 尝试前台新增 4001 字符
      workspaceKey: wsA,
      repoId: "repo-a",
      repoAlias: "api",
      filePath: "src/x.ts",
      scope: "unstaged",
      side: "new",
      lineNumber: 3,
      contextLines: [],
      body: editorText4001,
    });
    assert.equal(add4001.ok, false); // 前台新增必须拒绝
    assert.equal(add4001.code, "BODY_TOO_LONG"); // 超限错误码
    assert.match(add4001.error ?? "", /4000/); // 明确提示 4000 上限
    assert.equal(editorText4001.length, 4001); // 编辑器原文未被静默改写
    assert.equal(store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsA).length, 1); // 仅保留原持久稿

    const edit4001 = store.updateReviewComment(wsA, persistedId, editorText4001); // 尝试前台编辑为 4001 字符
    assert.equal(edit4001.ok, false); // 前台编辑必须拒绝
    assert.equal(edit4001.code, "BODY_TOO_LONG"); // 超限错误码
    assert.match(edit4001.error ?? "", /4000/); // 提示超限
    assert.equal(
      store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsA).find((c) => c.id === persistedId)?.body,
      body4000,
    ); // 原持久稿纹丝不动

    // 4) 历史脏快照含 4001 字符正文（带唯一尾字符）：重载后同一 ID 与其余字段保留，正文精确等于 body.slice(0, 4000)
    const dirtyBody4001 = `${"h".repeat(3999)}Q!`; // 4001 字符，前 4000 尾字符为 Q，第 4001 位为唯一尾字符 !
    assert.equal(dirtyBody4001.length, 4001); // 核验长度 4001
    fakeWin.localStorage.setItem( // 写入含超长正文的历史脏快照
      store.UI_STORE_STORAGE_KEY,
      JSON.stringify({
        reviewCommentsByWorkspace: {
          [wsA]: [
            {
              id: "rc_legacy_dirty_4001",
              workspaceKey: wsA,
              repoId: "repo-a",
              repoAlias: "api",
              filePath: "src/legacy.ts",
              scope: "staged",
              side: "old",
              lineNumber: 77,
              contextLines: ["-legacyLine()"],
              body: dirtyBody4001,
              status: "draft",
              updatedAt: "2026-11-30T10:00:00.000Z",
            },
          ],
        },
      }),
    );
    const reloadedSnap = store.reloadUiStoreFromStorage(); // 从持久层重新加载触发 sanitizeState
    const legacyRecord = store.getWorkspaceReviewComments(reloadedSnap, wsA)[0]; // 取出清洗后记录
    assert.ok(legacyRecord); // 记录不得被丢弃
    assert.equal(legacyRecord.id, "rc_legacy_dirty_4001"); // 保留同一 ID
    assert.equal(legacyRecord.repoId, "repo-a"); // 保留其余字段
    assert.equal(legacyRecord.filePath, "src/legacy.ts"); // 保留文件路径
    assert.equal(legacyRecord.lineNumber, 77); // 保留行号
    assert.equal(legacyRecord.scope, "staged"); // 保留 scope
    assert.equal(legacyRecord.body.length, 4000); // 确定性截断至 4000 字符
    assert.equal(legacyRecord.body, dirtyBody4001.slice(0, 4000)); // 精确等于原 body.slice(0, 4000)

    // 5) 单工作区上限 200 条：199 -> 200 接受，200 -> 201 拒绝并提示清理已发，B 工作区仍可新增
    store.resetUiStoreForTest(); // 清空准备压测 200 条边界
    for (let i = 1; i <= 199; i++) { // 先写入 199 条
      const r = store.addReviewComment({
        workspaceKey: wsA,
        repoId: "repo-a",
        repoAlias: "api",
        filePath: "src/bulk.ts",
        scope: "unstaged",
        side: "new",
        lineNumber: i,
        contextLines: [],
        body: `comment-${i}`,
      });
      assert.equal(r.ok, true); // 前 199 条全部成功
    }
    const at200 = store.addReviewComment({ // 第 199 -> 200 条必须接受
      workspaceKey: wsA,
      repoId: "repo-a",
      repoAlias: "api",
      filePath: "src/bulk.ts",
      scope: "unstaged",
      side: "new",
      lineNumber: 200,
      contextLines: [],
      body: "comment-200",
    });
    assert.equal(at200.ok, true); // 第 200 条接受
    assert.equal(store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsA).length, 200); // A 达到 200

    const at201 = store.addReviewComment({ // 第 200 -> 201 条必须拒绝并提示清理已发
      workspaceKey: wsA,
      repoId: "repo-a",
      repoAlias: "api",
      filePath: "src/bulk.ts",
      scope: "unstaged",
      side: "new",
      lineNumber: 201,
      contextLines: [],
      body: "comment-201",
    });
    assert.equal(at201.ok, false); // 第 201 条拒绝
    assert.equal(at201.code, "WORKSPACE_LIMIT_EXCEEDED"); // 上限错误码
    assert.match(at201.error ?? "", /200/); // 提示 200 上限
    assert.match(at201.error ?? "", /清理|清空/); // 引导清理已发批注
    assert.equal(store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsA).length, 200); // 总数仍为 200

    // 另一工作区 B 不受 A 上限影响，仍可正常新增
    const inWsB = store.addReviewComment({
      workspaceKey: wsB,
      repoId: "repo-b",
      repoAlias: "web",
      filePath: "src/b.ts",
      scope: "unstaged",
      side: "new",
      lineNumber: 1,
      contextLines: [],
      body: "B 工作区不受影响",
    });
    assert.equal(inWsB.ok, true); // B 新增成功
    assert.equal(store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsB).length, 1); // B 计为 1
  }); // 结束 TC-MRP2001-21 测试

  await t.test("14. TC-MRP2001-22: 真实 writeLocalJson 注入 QuotaExceededError 降级保留内存草稿，恢复后自动清零 storageDegraded", async () => { // 覆盖 TC-MRP2001-22 全链路
    store.resetUiStoreForTest(); // 从干净状态开始
    const wsKey = store.toHostScopedKey("host-1", "ws-quota"); // 测试工作区键

    // 1) 先正常保存第 1 条草稿作为上次成功持久快照基线
    const baseline = store.addReviewComment({
      workspaceKey: wsKey,
      repoId: "repo-api",
      repoAlias: "api",
      filePath: "src/q.ts",
      scope: "unstaged",
      side: "new",
      lineNumber: 10,
      contextLines: ["+const ok = 1;"],
      body: "基线成功草稿",
    });
    assert.equal(baseline.ok, true); // 写入成功
    assert.equal(baseline.persisted, true); // 真实持久化成功
    assert.equal(store.getUiStoreSnapshot().storageDegraded, false); // 未降级
    assert.equal(web.writeLocalJson("probe-ok", { a: 1 }), true); // 直接验证真实 writeLocalJson 成功返回 true

    // 2) 仅让底层目标键 UI_STORE_STORAGE_KEY 的 localStorage.setItem 抛一次 QuotaExceededError，统计调用次数验证零后台重试
    const origSetItem = fakeWin.localStorage.setItem; // 保存原始 setItem
    let failRemaining = 1; // 仅抛一次配额异常
    let targetSetCalls = 0; // 记录目标键写入调用次数
    fakeWin.localStorage.setItem = (k: string, v: string) => { // 包装底层 localStorage.setItem
      if (k === store.UI_STORE_STORAGE_KEY) { // 仅拦截目标存储键
        targetSetCalls += 1; // 递增写入调用计数
        if (failRemaining > 0) { // 命中配额异常注入
          failRemaining -= 1; // 消耗本次故障注入
          const quotaErr = new Error("QuotaExceededError: storage quota exceeded"); // 构造标准配额异常
          quotaErr.name = "QuotaExceededError"; // 设置标准错误名
          throw quotaErr; // 抛出异常由真实 client/web.ts writeLocalJson 捕获
        } // 结束故障注入
      } // 结束目标键判断
      origSetItem(k, v); // 其他键或恢复后透传原实现
    }; // 结束包装

    try { // 确保无论断言结果如何都恢复底层 setItem
      // 验证直接调用真实 writeLocalJson 遇到异常返回 false（先设 failRemaining 测独立调用不干扰，再设 1 测 store 动作）
      const prevFail = failRemaining; // 记录当前配额计数
      failRemaining = 1; // 触发一次
      const directRes = web.writeLocalJson(store.UI_STORE_STORAGE_KEY, { probe: true }); // 直接走真实 writeLocalJson
      assert.equal(directRes, false); // 必须返回 false 而非抛出未捕获异常
      failRemaining = prevFail; // 恢复故障计数为 1 供下面 store 编辑动作触发
      targetSetCalls = 0; // 清零计数观测 store 单次编辑写入次数

      // 通过 store 编辑动作进入真实 client/web.ts writeLocalJson -> 触发 QuotaExceededError
      const degradedAdd = store.addReviewComment({
        workspaceKey: wsKey,
        repoId: "repo-api",
        repoAlias: "api",
        filePath: "src/q.ts",
        scope: "unstaged",
        side: "new",
        lineNumber: 11,
        contextLines: ["+const draft = 2;"],
        body: "配额受限期间保留在内存的草稿",
      });
      assert.equal(degradedAdd.ok, true); // 内存写入成功不丢草稿
      assert.equal(degradedAdd.persisted, false); // 明确回报未落盘
      assert.equal(degradedAdd.storageDegraded, true); // 明确回报已降级
      assert.equal(store.getUiStoreSnapshot().storageDegraded, true); // store 快照置位 storageDegraded=true
      assert.equal(targetSetCalls, 1); // 严格单次尝试，绝无后台重试循环
      assert.equal(store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsKey).length, 2); // 内存保留全部 2 条草稿

      // 用独立存储快照反序列化与清洗证明此时持久层仍是上次成功状态（仅含第 1 条基线草稿，不含 storageDegraded 字段，且不污染原内存 store 实例）
      const persistedRaw = fakeWin.localStorage.getItem(store.UI_STORE_STORAGE_KEY); // 读取当前持久层快照
      assert.ok(persistedRaw); // 上次成功快照完好无损
      const persistedObj = JSON.parse(persistedRaw) as Record<string, unknown>; // 反序列化校验
      assert.equal("storageDegraded" in persistedObj, false); // storageDegraded 为纯内存态不落盘
      const reloadedOutageState = store.sanitizeUiStoreState(persistedObj); // 改动原因：改用无副作用 sanitizeUiStoreState 校验持久层快照；业务背景：修复 tsx 动态 import query 仍命中模块缓存导致的伪重载误判；影响范围：TC-MRP2001-22
      assert.equal(reloadedOutageState.storageDegraded, false); // 冷启动清洗后降级标记为 false
      const reloadedOutageComments = store.getWorkspaceReviewComments(reloadedOutageState, wsKey); // 读取独立反序列化结果
      assert.equal(reloadedOutageComments.length, 1); // 持久层仍为上次成功状态的 1 条
      assert.equal(reloadedOutageComments[0]?.body, "基线成功草稿"); // 精确匹配上次成功草稿

      // 3) 恢复底层存储后，在原 store 下一次有效编辑：writeLocalJson 返回 true，storageDegraded 自动清零，重载恢复最新稿件
      const recoveredEdit = store.updateReviewComment(
        wsKey,
        degradedAdd.comment!.id,
        "存储恢复后成功落盘的最新稿件",
      );
      assert.equal(recoveredEdit.ok, true); // 编辑成功
      assert.equal(recoveredEdit.persisted, true); // 真实 writeLocalJson 返回 true
      assert.equal(recoveredEdit.storageDegraded, false); // storageDegraded 自动清零
      assert.equal(store.getUiStoreSnapshot().storageDegraded, false); // 快照横幅状态消失

      const reloadedRecoveredState = store.reloadUiStoreFromStorage(); // 改动原因：经真实 readLocalJson + sanitizeState 从 localStorage 重载最新持久快照；业务背景：验证恢复落盘后跨重载完整找回 2 条稿件；影响范围：TC-MRP2001-22
      const recoveredComments = store.getWorkspaceReviewComments(reloadedRecoveredState, wsKey); // 读取重载恢复后的工作区批注
      assert.equal(recoveredComments.length, 2); // 最新 2 条全部落盘可恢复
      assert.equal(recoveredComments[1]?.body, "存储恢复后成功落盘的最新稿件"); // 正文精确一致
    } finally { // 恢复原始 localStorage.setItem
      fakeWin.localStorage.setItem = origSetItem; // 还原底层实现
    } // 结束 finally
  }); // 结束 TC-MRP2001-22 测试

  await t.test("15. P1-04: 降级态下跨标签页 storage 事件合并保留本页未落盘批注与 storageDegraded=true，恢复写入后才清零", async () => { // 改动原因：补充 P1-04 回归单测；业务背景：防止另一标签页写入侧栏偏好时清空本页降级期间的内存草稿或提前清零降级横幅；影响范围：client/store/ui-store.ts
    store.resetUiStoreForTest(); // 从干净状态开始
    const unsubscribe = store.subscribeUiStore(() => {}); // 改动原因：激活 ui-store 订阅以挂载 window storage 跨标签页事件监听；业务背景：ensureStorageSubscription 仅在存在活跃订阅者时绑定 storage 监听；影响范围：15. P1-04
    const wsKey = store.toHostScopedKey("host-1", "ws-p104"); // 当前工作区键
    const otherWsKey = store.toHostScopedKey("host-1", "ws-other-tab"); // 另一标签页改动的工作区键

    // 1) 基线成功落盘 2 条批注（c1 用于测试降级编辑，cDel 用于测试降级删除）
    const c1 = store.addReviewComment({
      workspaceKey: wsKey,
      repoId: "repo-api",
      repoAlias: "api",
      filePath: "src/a.ts",
      scope: "unstaged",
      side: "new",
      lineNumber: 5,
      contextLines: ["+const a = 1;"],
      body: "基线批注 c1",
    });
    const cDel = store.addReviewComment({
      workspaceKey: wsKey,
      repoId: "repo-api",
      repoAlias: "api",
      filePath: "src/a.ts",
      scope: "unstaged",
      side: "new",
      lineNumber: 9,
      contextLines: ["+const b = 2;"],
      body: "基线待删批注",
    });
    assert.equal(c1.ok && c1.persisted, true); // 基线 c1 已落盘
    assert.equal(cDel.ok && cDel.persisted, true); // 基线 cDel 已落盘
    assert.equal(store.getUiStoreSnapshot().storageDegraded, false); // 初始未降级

    // 2) 注入配额写入失败，进入降级态并产生本地未落盘编辑、新增与删除
    const origSetItem = fakeWin.localStorage.setItem; // 保存原始 setItem
    let failWrites = true; // 控制持续失败直至手动恢复
    fakeWin.localStorage.setItem = (k: string, v: string) => { // 包装 setItem 注入配额异常
      if (k === store.UI_STORE_STORAGE_KEY && failWrites) { // 拦截目标键写入
        const err = new Error("QuotaExceededError: disk full"); // 构造配额异常
        err.name = "QuotaExceededError"; // 标明错误名
        throw err; // 触发降级
      } // 结束拦截
      origSetItem(k, v); // 恢复后透传原实现
    }; // 结束包装

    try { // 保证异常退出也恢复 setItem
      const editRes = store.updateReviewComment(wsKey, c1.comment!.id, "降级期间本地编辑 c1"); // 本地未落盘编辑
      assert.equal(editRes.ok, true); // 内存更新成功
      assert.equal(editRes.persisted, false); // 落盘失败
      assert.equal(editRes.storageDegraded, true); // 置位降级

      const addRes = store.addReviewComment({ // 本地未落盘新增
        workspaceKey: wsKey,
        repoId: "repo-api",
        repoAlias: "api",
        filePath: "src/a.ts",
        scope: "unstaged",
        side: "new",
        lineNumber: 12,
        contextLines: ["+const c = 3;"],
        body: "降级期间本地新增 c2",
      });
      assert.equal(addRes.ok, true); // 内存新增成功
      assert.equal(addRes.persisted, false); // 未落盘
      assert.equal(store.getUiStoreSnapshot().storageDegraded, true); // 保持降级

      const delRes = store.deleteReviewComment(wsKey, cDel.comment!.id); // 本地未落盘删除
      assert.equal(delRes, true); // 内存删除成功
      assert.equal(store.getUiStoreSnapshot().storageDegraded, true); // 仍处于未落盘降级态

      // 3) 模拟另一标签页成功写入存储（切换侧栏折叠 + 在另一工作区新增批注 + 保持磁盘上旧的 c1/cDel）并触发 storage 事件
      const diskRaw = fakeWin.localStorage.getItem(store.UI_STORE_STORAGE_KEY); // 读取当前磁盘旧快照
      assert.ok(diskRaw); // 磁盘仍有基线快照
      const externalPayload = JSON.parse(diskRaw) as Record<string, unknown>; // 反序列化外部待写快照
      externalPayload.toolbarCollapsed = true; // 模拟另一标签页切换工具栏折叠
      const externalComments = {
        ...((externalPayload.reviewCommentsByWorkspace as Record<string, unknown[]>) ?? {}),
        [otherWsKey]: [ // 模拟另一标签页在别的工作区新增批注
          {
            id: "rc-other-tab-1", // 外部标签页批注 ID
            workspaceKey: otherWsKey, // 改动原因：补齐必填 workspaceKey；业务背景：sanitizeReviewComment 强校验 record.workspaceKey === wsKey 防跨工作区串台；影响范围：15. P1-04
            repoId: "repo-web",
            repoAlias: "web",
            filePath: "src/other.ts",
            scope: "unstaged",
            side: "new",
            lineNumber: 3,
            contextLines: [],
            body: "另一标签页的新批注",
            status: "draft",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }; // 组装外部批注映射
      externalPayload.reviewCommentsByWorkspace = externalComments; // 写入外部快照
      origSetItem(store.UI_STORE_STORAGE_KEY, JSON.stringify(externalPayload)); // 绕过拦截模拟另一标签页落盘
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 派发跨标签页 storage 事件

      // 4) 断言：外部标签页改动生效 + 本页未落盘新增/编辑/删除全部保留 + storageDegraded 仍为 true
      const mergedSnap = store.getUiStoreSnapshot(); // 读取合并后快照
      assert.equal(mergedSnap.storageDegraded, true, "未成功落盘前绝不可提前清除 storageDegraded"); // 维持降级
      assert.equal(mergedSnap.toolbarCollapsed, true, "另一标签页的偏好改动必须保留"); // 外部偏好保留
      const mergedOtherComments = store.getWorkspaceReviewComments(mergedSnap, otherWsKey); // 读取外部工作区批注
      assert.equal(mergedOtherComments.length, 1); // 外部标签页批注保留
      assert.equal(mergedOtherComments[0]?.body, "另一标签页的新批注"); // 内容匹配
      const mergedLocalComments = store.getWorkspaceReviewComments(mergedSnap, wsKey); // 读取本工作区合并结果
      assert.equal(mergedLocalComments.length, 2, "c1 编辑保留、c2 新增保留、cDel 删除生效"); // 精确剩余 2 条
      assert.equal(mergedLocalComments.find((c) => c.id === c1.comment!.id)?.body, "降级期间本地编辑 c1"); // 本地编辑未丢
      assert.equal(mergedLocalComments.find((c) => c.id === addRes.comment!.id)?.body, "降级期间本地新增 c2"); // 本地新增未丢
      assert.equal(mergedLocalComments.some((c) => c.id === cDel.comment!.id), false); // 本地删除未被复活

      // 5) 恢复底层存储后触发一次成功写入：storageDegraded 清零且磁盘同时包含本页与外部全部改动
      failWrites = false; // 恢复底层存储可写
      store.setToolbarCollapsed(false); // 触发一次任意状态写盘
      assert.equal(store.getUiStoreSnapshot().storageDegraded, false, "恢复落盘后自动清零 storageDegraded"); // 降级清零

      const reloaded = store.reloadUiStoreFromStorage(); // 从持久层重新加载验证最终一致性
      assert.equal(reloaded.storageDegraded, false); // 重载非降级
      assert.equal(store.getWorkspaceReviewComments(reloaded, otherWsKey).length, 1); // 外部批注已持久保留
      const reloadedLocal = store.getWorkspaceReviewComments(reloaded, wsKey); // 本页批注已全部持久落盘
      assert.equal(reloadedLocal.length, 2); // 共 2 条
      assert.equal(reloadedLocal.find((c) => c.id === c1.comment!.id)?.body, "降级期间本地编辑 c1"); // c1 持久化一致
      assert.equal(reloadedLocal.find((c) => c.id === addRes.comment!.id)?.body, "降级期间本地新增 c2"); // c2 持久化一致
    } finally { // 确保恢复底层 setItem 与取消订阅避免监听泄漏
      unsubscribe(); // 释放本用例挂载的 storage 监听订阅
      fakeWin.localStorage.setItem = origSetItem; // 还原原方法
    } // 结束 finally
  }); // 结束 P1-04 回归单测

  await t.test("16. P1-04-R2: 同工作区 199 条并发达 200 上限合并后不丢本地草稿、超限不误清 storageDegraded，且无待写降级态遇 storage 不提前清零", async () => { // 改动原因：补齐 R2 P1-04 精确回归单测；业务背景：防止 199+1(本页失败)+1(他页成功)=201 恢复写入被 200 上限截断永久丢稿，并确保无待写降级态遇 storage 事件不提前清零；影响范围：client/store/ui-store.ts
    store.resetUiStoreForTest(); // 从干净状态开始
    const unsubscribe = store.subscribeUiStore(() => {}); // 挂载 window storage 监听
    const wsKey = store.toHostScopedKey("host-1", "ws-p104-cap200"); // 独占工作区键

    // 1) 构造 199 条基线批注成功落盘
    const baseIds: string[] = []; // 记录基线批注 ID 供后续释放空间删除使用
    for (let i = 1; i <= 199; i += 1) { // 写入 199 条基线批注
      const res = store.addReviewComment({
        workspaceKey: wsKey,
        repoId: "repo-api",
        repoAlias: "api",
        filePath: "src/cap.ts",
        scope: "unstaged",
        side: "new",
        lineNumber: i,
        contextLines: [`+line ${i}`],
        body: `基线批注 #${i}`,
      });
      assert.equal(res.ok && res.persisted, true, `基线第 ${i} 条必须成功落盘`); // 校验落盘
      baseIds.push(res.comment!.id); // 收集 ID
    } // 结束 199 条基线准备
    assert.equal(store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsKey).length, 199); // 确认基线 199 条
    assert.equal(store.getUiStoreSnapshot().storageDegraded, false); // 初始非降级

    const origSetItem = fakeWin.localStorage.setItem; // 保存原始 setItem
    let failWrites = true; // 写入故障开关
    fakeWin.localStorage.setItem = (k: string, v: string) => { // 注入配额写入失败
      if (k === store.UI_STORE_STORAGE_KEY && failWrites) { // 拦截目标键
        const err = new Error("QuotaExceededError: disk full"); // 构造配额异常
        err.name = "QuotaExceededError"; // 标记错误名
        throw err; // 抛出配额异常
      } // 结束拦截
      origSetItem(k, v); // 放行原实现
    }; // 结束包装

    try { // 保证恢复 setItem 与取消订阅
      // 2) 本页新增第 200 条且写盘失败进入降级态
      const localDraftRes = store.addReviewComment({
        workspaceKey: wsKey,
        repoId: "repo-api",
        repoAlias: "api",
        filePath: "src/cap.ts",
        scope: "unstaged",
        side: "new",
        lineNumber: 200,
        contextLines: ["+line 200 local"],
        body: "本页未落盘关键本地草稿 #200",
      });
      assert.equal(localDraftRes.ok, true); // 内存写入成功
      assert.equal(localDraftRes.persisted, false); // 写盘失败
      assert.equal(localDraftRes.storageDegraded, true); // 进入降级态
      const localDraftId = localDraftRes.comment!.id; // 记录本地草稿 ID

      // 3) 另一标签页绕过本页故障，成功写入自己的第 200 条并派发 storage 事件
      const diskRaw = fakeWin.localStorage.getItem(store.UI_STORE_STORAGE_KEY); // 读取磁盘上 199 条快照
      assert.ok(diskRaw); // 磁盘快照存在
      const externalPayload = JSON.parse(diskRaw) as Record<string, unknown>; // 解析外部快照
      const externalMap = { ...((externalPayload.reviewCommentsByWorkspace as Record<string, unknown[]>) ?? {}) }; // 浅拷贝批注映射
      const externalList = [...(externalMap[wsKey] ?? [])]; // 浅拷贝 199 条基线
      assert.equal(externalList.length, 199); // 确认磁盘确实为 199 条
      externalList.push({ // 另一标签页写入自己的第 200 条
        id: "rc-other-tab-200",
        workspaceKey: wsKey,
        repoId: "repo-api",
        repoAlias: "api",
        filePath: "src/cap.ts",
        scope: "unstaged",
        side: "new",
        lineNumber: 201,
        contextLines: ["+line 201 other tab"],
        body: "另一标签页写入的第 200 条批注",
        status: "draft",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }); // 结束外部第 200 条构造
      externalMap[wsKey] = externalList; // 写回外部映射
      externalPayload.reviewCommentsByWorkspace = externalMap; // 写回外部快照
      origSetItem(store.UI_STORE_STORAGE_KEY, JSON.stringify(externalPayload)); // 模拟另一标签页落盘 200 条
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 触发跨标签页 storage 事件

      // 断言合并后内存完整保留 201 条（含本地草稿与他页第 200 条），且 storageDegraded=true
      const mergedSnap = store.getUiStoreSnapshot(); // 读取合并态
      assert.equal(mergedSnap.storageDegraded, true, "合并达 201 条超限时必须维持 storageDegraded=true"); // 维持降级
      const mergedList = store.getWorkspaceReviewComments(mergedSnap, wsKey); // 读取合并列表
      assert.equal(mergedList.length, 201, "内存中必须完整保留 201 条供用户查看与清理空间"); // 201 条均可见
      assert.ok(mergedList.some((c) => c.id === localDraftId), "合并后本地草稿必须在内存中保留"); // 本地草稿保留
      assert.ok(mergedList.some((c) => c.id === "rc-other-tab-200"), "另一标签页第 200 条必须保留"); // 外部第 200 条保留

      // 4) 恢复存储可写后触发写盘（尚未释放空间，仍为 201 条）：严禁视作成功持久化或清除待写台账与 storageDegraded！
      failWrites = false; // 恢复底层 localStorage 可写
      store.setToolbarCollapsed(true); // 触发非释放空间的写操作
      const overflowSnap = store.getUiStoreSnapshot(); // 读取写入后快照
      assert.equal(overflowSnap.storageDegraded, true, "201 条超限态绝不可误判落盘成功并清零 storageDegraded"); // 维持降级
      assert.equal(store.getWorkspaceReviewComments(overflowSnap, wsKey).length, 201, "本地草稿仍保留在内存中"); // 仍为 201 条
      assert.ok(store.getWorkspaceReviewComments(overflowSnap, wsKey).some((c) => c.id === localDraftId), "本地草稿不得丢失"); // 本地草稿仍在

      // 再次收到外部 storage 事件时，待写台账未被提前清空，本地草稿依然不会被冲掉
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 再次派发 storage 事件
      const afterSecondStorage = store.getUiStoreSnapshot(); // 读取快照
      assert.equal(afterSecondStorage.storageDegraded, true, "待写台账未落盘前再次收到 storage 仍保持降级"); // 保持降级
      assert.ok(store.getWorkspaceReviewComments(afterSecondStorage, wsKey).some((c) => c.id === localDraftId), "再次收到 storage 后本地草稿仍完整保留"); // 本地草稿未丢

      // 5) 用户删除 1 条旧批注释放空间（201 -> 200 条）：本次可无损落盘成功，清零 storageDegraded，且重载 100% 保留本地草稿！
      const freed = store.deleteReviewComment(wsKey, baseIds[0]!); // 删除 1 条基线释放空间
      assert.equal(freed, true, "删除 1 条旧批注释放空间应成功"); // 断言删除成功
      assert.equal(store.getUiStoreSnapshot().storageDegraded, false, "释放空间至 200 条成功无损写盘后应清零 storageDegraded"); // 降级清零
      assert.equal(store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsKey).length, 200); // 精确 200 条

      const reloaded = store.reloadUiStoreFromStorage(); // 从持久层冷启动重载验证无损恢复
      assert.equal(reloaded.storageDegraded, false); // 重载非降级
      const reloadedComments = store.getWorkspaceReviewComments(reloaded, wsKey); // 读取重载后的批注
      assert.equal(reloadedComments.length, 200, "重载后精确保留 200 条无截断丢失"); // 精确 200 条
      assert.equal(reloadedComments.find((c) => c.id === localDraftId)?.body, "本页未落盘关键本地草稿 #200", "重载后 100% 保留本页本地草稿"); // 本地草稿完整恢复
      assert.ok(reloadedComments.some((c) => c.id === "rc-other-tab-200"), "重载后另一标签页批注同样保留"); // 外部批注完整恢复
      assert.equal(reloadedComments.some((c) => c.id === baseIds[0]), false, "被用户删除释放空间的旧批注已移除"); // 删除生效

      // 6) 额外场景：无待写批注但处于 storageDegraded === true 的降级态遇外部 storage 事件不得提前清零
      failWrites = true; // 再次注入写入故障
      store.setDiffWrapLines(false); // 仅修改非批注偏好触发降级（此时无任何待写批注）
      assert.equal(store.getUiStoreSnapshot().storageDegraded, true, "非批注写盘失败应进入降级态"); // 确认已降级
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 收到外部 storage 事件（磁盘 diffWrapLines 为 true，同步后内存变为 true 但降级态不得清零）
      assert.equal(store.getUiStoreSnapshot().storageDegraded, true, "无待写批注的降级态收到 storage 事件也不得提前清零 storageDegraded"); // 维持降级
      failWrites = false; // 恢复可写
      store.setDiffWrapLines(false); // 改动原因：外部同步已将 diffWrapLines 恢复为 true，此处写入不同值 false 以真正触发本页写盘；业务背景：验证仅本页成功写入返回 true 后才清零 storageDegraded；影响范围：16. P1-04-R2
      assert.equal(store.getUiStoreSnapshot().storageDegraded, false, "仅本页成功写入返回 true 后才清零 storageDegraded"); // 清零降级
    } finally { // 确保还原 setItem 与监听
      unsubscribe(); // 解除监听
      fakeWin.localStorage.setItem = origSetItem; // 还原底层 setItem
    } // 结束 finally
  }); // 结束 P1-04-R2 回归单测

  await t.test("17. lastSessionSelection 与 expandMultiWorkspace 持久化、坏值清洗、旧快照兼容与幂等性", () => { // 合并保留本地未提交：验证选智能体弹窗记忆与聚合根创建后自动展开工作区（顺延编号 17）
    store.resetUiStoreForTest(); // 从全新默认态开始
    assert.equal(store.getUiStoreSnapshot().lastSessionSelection, null); // 默认未记录上次选择
    assert.equal(store.getLastSessionSelection(), null); // getter 默认返回 null

    let notifyCount = 0; // 记录通知次数校验幂等短路
    const unsub = store.subscribeUiStore(() => { // 订阅变更并启用 storage 监听
      notifyCount += 1; // 递增变更计数
    }); // 结束订阅
    try { // 确保测试结束释放监听
      // 1) 写入 profile 选择并校验持久化与幂等短路
      store.setLastSessionSelection({ kind: "profile", profileId: "  lead-agy-opus  " }); // 含前后空白时自动 trim 清洗
      assert.deepEqual(store.getLastSessionSelection(), { kind: "profile", profileId: "lead-agy-opus" }); // 内存态保存清洗后值
      const afterProfileCount = notifyCount; // 记录首次写入后的通知计数
      store.setLastSessionSelection({ kind: "profile", profileId: "lead-agy-opus" }); // 重复写入相同 profile 应 no-op
      assert.equal(notifyCount, afterProfileCount); // 确认无冗余通知

      // 2) 写入 custom 选择（带/不带 model）并校验持久化与刷新读回
      store.setLastSessionSelection({ kind: "custom", provider: "antigravity", model: "claude-opus-5-5" }); // 切换为自定义模型
      assert.deepEqual(store.getLastSessionSelection(), {
        kind: "custom",
        provider: "antigravity",
        model: "claude-opus-5-5",
      }); // 验证带 model 的 custom 记录
      const afterCustomCount = notifyCount; // 记录自定义写入后的通知次数
      store.setLastSessionSelection({ kind: "custom", provider: "antigravity", model: "claude-opus-5-5" }); // 重复同值 no-op
      assert.equal(notifyCount, afterCustomCount); // 确认无冗余通知
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 模拟从 localStorage 重新加载
      assert.deepEqual(store.getLastSessionSelection(), {
        kind: "custom",
        provider: "antigravity",
        model: "claude-opus-5-5",
      }); // 刷新后仍保留自定义选择

      store.setLastSessionSelection({ kind: "custom", provider: "codex" }); // 不带 model 的 custom 记录
      assert.deepEqual(store.getLastSessionSelection(), { kind: "custom", provider: "codex" }); // 不应写入 undefined model 键
      assert.equal("model" in (store.getLastSessionSelection() as object), false); // 确认键集合干净

      // 3) 旧版 v1 快照缺失与损坏字段容错清洗
      fakeWin.localStorage.setItem(
        store.UI_STORE_STORAGE_KEY,
        JSON.stringify({ toolbarCollapsed: true }), // 缺少 lastSessionSelection 的旧快照
      );
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 触发反序列化
      assert.equal(store.getLastSessionSelection(), null); // 旧快照缺字段安全回退 null
      assert.equal(store.getUiStoreSnapshot().toolbarCollapsed, true); // 保留其他旧字段

      for (const badSelection of [
        "bad-string",
        { kind: "profile", profileId: "   " },
        { kind: "custom", provider: "" },
        { kind: "unknown", profileId: "x" },
      ]) {
        fakeWin.localStorage.setItem(
          store.UI_STORE_STORAGE_KEY,
          JSON.stringify({ lastSessionSelection: badSelection }), // 写入非法值测试清洗兜底
        );
        fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 触发清洗
        assert.equal(store.getLastSessionSelection(), null); // 所有坏值一律安全回退 null
      }

      // 4) custom 中 model 为非字符串或空串时仅保留合法 provider
      fakeWin.localStorage.setItem(
        store.UI_STORE_STORAGE_KEY,
        JSON.stringify({ lastSessionSelection: { kind: "custom", provider: "claude", model: "   " } }),
      );
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY);
      assert.deepEqual(store.getLastSessionSelection(), { kind: "custom", provider: "claude" });

      // 5) 清空选择与 expandMultiWorkspace 幂等展开
      store.setLastSessionSelection(null); // 显式清空选择
      assert.equal(store.getLastSessionSelection(), null); // 确认已清空
      const countAfterClear = notifyCount; // 记录清空后计数
      store.setLastSessionSelection(null); // 重复清空 no-op
      assert.equal(notifyCount, countAfterClear); // 无冗余通知

      const wsKeyA = store.toHostScopedKey("host-a", "ws-1"); // 多仓工作区键 A
      const wsKeyB = store.toHostScopedKey("host-a", "ws-2"); // 多仓工作区键 B
      store.expandMultiWorkspace(wsKeyA); // 本就展开时应 no-op
      assert.equal(notifyCount, countAfterClear); // 确认无冗余通知
      store.toggleMultiWorkspace(wsKeyA); // 折叠工作区 A
      store.toggleMultiWorkspace(wsKeyB); // 折叠工作区 B
      store.expandMultiWorkspace(wsKeyA); // 仅展开工作区 A
      assert.equal(store.getUiStoreSnapshot().collapsedMultiWorkspaces[wsKeyA], undefined); // A 已展开
      assert.equal(store.getUiStoreSnapshot().collapsedMultiWorkspaces[wsKeyB], true); // B 保持折叠
    } finally { // 释放监听
      unsub(); // 清理订阅
    } // 结束 finally
  }); // 结束第 17 组单测（合并保留本地 lastSessionSelection 与 expandMultiWorkspace 回归）
  // 改动原因：双向合并保留本地 lastSessionSelection 与 MRS-001 清理/对账单测并顺延编号；业务背景：避免单测编号冲突同时完整保留双侧用例；影响范围：tests/ui-store.test.ts
  await t.test("18. TC-MRS001-03: cleanupDetachedRepoUiState 同步清理已删子仓折叠态、回退聚焦并清除该仓行级批注（保留兄弟仓与其他工作区并兼容降级态）", async () => { // 改动原因：新增 MRS-001 T3 局部 UI 状态清理单测；业务背景：覆盖 TC-MRS001-03 与 MRP2-001 批注清理衔接；影响范围：tests/ui-store.test.ts
    store.resetUiStoreForTest(); // 重置 UI Store 至干净基线
    const wsA = store.toHostScopedKey("host-1", "ws-multi-a"); // 构造目标工作区键
    const wsB = store.toHostScopedKey("host-1", "ws-multi-b"); // 构造独立对照工作区键

    // 1) 为目标工作区 A 准备折叠态、聚焦态及 api/web 两仓行级批注，并为工作区 B 准备同名 repo-api 键作隔离对照
    store.toggleMultiRepo(`${wsA}:repo-api`); // 折叠目标仓 repo-api
    store.toggleMultiRepo(`${wsA}:repo-web`); // 折叠兄弟仓 repo-web
    store.toggleMultiRepo(`${wsB}:repo-api`); // 折叠对照工作区 B 的同名 repo-api
    store.setFocusedRepo(wsA, "repo-api"); // 聚焦工作区 A 的待删仓 repo-api
    store.setFocusedRepo(wsB, "repo-api"); // 聚焦工作区 B 的同名仓 repo-api

    const cApiA1 = store.addReviewComment({ // 写入工作区 A 待删仓 repo-api 草稿批注
      workspaceKey: wsA, // 目标工作区键
      repoId: "repo-api", // 待删子仓 ID
      repoAlias: "api", // 待删子仓别名
      filePath: "src/app.txt", // 变更文件路径
      scope: "unstaged", // 未暂存作用域
      side: "new", // 新行侧
      lineNumber: 3, // 行号
      contextLines: ["+line3"], // 上下文
      body: "待删仓批注 A1", // 批注正文
    }); // 结束写入
    const cWebA1 = store.addReviewComment({ // 写入工作区 A 兄弟仓 repo-web 草稿批注
      workspaceKey: wsA, // 目标工作区键
      repoId: "repo-web", // 兄弟仓 ID
      repoAlias: "web", // 兄弟仓别名
      filePath: "src/ui.tsx", // 变更文件路径
      scope: "unstaged", // 未暂存作用域
      side: "new", // 新行侧
      lineNumber: 5, // 行号
      contextLines: ["+ui"], // 上下文
      body: "兄弟仓批注 W1", // 批注正文
    }); // 结束写入
    const cApiB1 = store.addReviewComment({ // 写入对照工作区 B 同名 repo-api 批注
      workspaceKey: wsB, // 对照工作区键
      repoId: "repo-api", // 同名仓 ID
      repoAlias: "api", // 同名仓别名
      filePath: "src/app.txt", // 同名文件路径
      scope: "unstaged", // 未暂存作用域
      side: "new", // 新行侧
      lineNumber: 3, // 行号
      contextLines: ["+other"], // 上下文
      body: "其他工作区批注 B1", // 批注正文
    }); // 结束写入
    assert.equal(cApiA1.ok && cWebA1.ok && cApiB1.ok, true); // 确认三条批注均写入成功

    // 2) 移除工作区 A 的 repo-api（剩余 repo-web）：应清 repo-api 折叠、焦点回退 repo-web、删 repo-api 批注且完整保留 repo-web 与 wsB
    store.cleanupDetachedRepoUiState(wsA, "repo-api", ["repo-web"]); // 调用 T3 新增清理动作
    const snapAfterFirst = store.getUiStoreSnapshot(); // 读取清理后快照
    assert.equal(snapAfterFirst.collapsedMultiRepos[`${wsA}:repo-api`], undefined, "已删仓折叠键应移除"); // 验证折叠清理
    assert.equal(snapAfterFirst.collapsedMultiRepos[`${wsA}:repo-web`], true, "兄弟仓折叠态应保留"); // 验证兄弟仓保留
    assert.equal(snapAfterFirst.collapsedMultiRepos[`${wsB}:repo-api`], true, "其他工作区同名折叠键不得误伤"); // 验证跨工作区隔离
    assert.equal(snapAfterFirst.focusedRepoByWorkspace[wsA], "repo-web", "聚焦应自动回退至首个剩余子仓"); // 验证焦点回退
    assert.equal(snapAfterFirst.focusedRepoByWorkspace[wsB], "repo-api", "其他工作区聚焦不得受影响"); // 验证跨工作区聚焦隔离
    const commentsWsA = store.getWorkspaceReviewComments(snapAfterFirst, wsA); // 读取工作区 A 剩余批注
    assert.equal(commentsWsA.length, 1, "工作区 A 应仅剩兄弟仓 1 条批注"); // 验证批注数量
    assert.equal(commentsWsA[0]?.repoId, "repo-web", "工作区 A 应保留兄弟仓批注"); // 验证保留目标
    const commentsWsB = store.getWorkspaceReviewComments(snapAfterFirst, wsB); // 读取工作区 B 批注
    assert.equal(commentsWsB.length, 1, "其他工作区 B 同名 repoId 批注不得被清理"); // 验证跨工作区批注隔离

    // 3) 移除工作区 A 最后一个剩余仓 repo-web（无剩余仓）：删除 focusedRepoByWorkspace[wsA] 与 reviewCommentsByWorkspace[wsA] 空键
    store.cleanupDetachedRepoUiState(wsA, "repo-web", []); // 无剩余仓清理
    const snapAfterSecond = store.getUiStoreSnapshot(); // 读取快照
    assert.equal(Object.prototype.hasOwnProperty.call(snapAfterSecond.focusedRepoByWorkspace, wsA), false, "无剩余仓时应删除聚焦键"); // 验证删除聚焦键
    assert.equal(Object.prototype.hasOwnProperty.call(snapAfterSecond.reviewCommentsByWorkspace, wsA), false, "批注清空后应删除工作区批注空键"); // 验证删除批注空键
    assert.equal(snapAfterSecond.collapsedMultiRepos[`${wsA}:repo-web`], undefined, "repo-web 折叠键应移除"); // 验证折叠键清理

    // 4) 降级态兼容（衔接 MRP2-001 39f3610 pendingCommentChanges）：配额失败期间清理已删仓批注，收到外部 storage 事件后删除意图不回滚
    const origSetItem = fakeWin.localStorage.setItem; // 保存原始 setItem
    let failWrites = false; // 故障开关
    const unsubscribe = store.subscribeUiStore(() => {}); // 挂载订阅激活 storage 监听
    fakeWin.localStorage.setItem = (k: string, v: string) => { // 注入配额失败
      if (k === store.UI_STORE_STORAGE_KEY && failWrites) { // 仅拦截目标存储键
        const err = new Error("QuotaExceededError"); // 构造配额异常
        err.name = "QuotaExceededError"; // 标准名称
        throw err; // 抛出异常进入降级态
      } // 结束故障注入
      origSetItem(k, v); // 放行其余写入
    }; // 结束包装
    try { // 确保还原底层写入函数与监听
      failWrites = true; // 打开写入故障开关
      store.cleanupDetachedRepoUiState(wsB, "repo-api", []); // 在写入失败期间清理 wsB 的 repo-api
      assert.equal(store.getUiStoreSnapshot().storageDegraded, true, "写入失败应标记 storageDegraded=true"); // 验证降级标记
      assert.equal(store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsB).length, 0, "内存态应已清除 wsB 的 repo-api 批注"); // 验证内存态已清
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 模拟跨标签页 storage 事件回放旧盘面（盘面仍含 B1）
      assert.equal(
        store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsB).length,
        0,
        "降级态下经 pendingCommentChanges 合并后，已删仓批注删除意图不得被旧盘面复活",
      ); // 验证与 39f3610 pendingCommentChanges 100% 一致
    } finally { // 清理测试替身
      unsubscribe(); // 卸载监听
      fakeWin.localStorage.setItem = origSetItem; // 还原 setItem
    } // 结束 finally
  }); // 结束 TC-MRS001-03 UI Store 单测

  await t.test("19. MRS-001 F2 P1-06: reconcileWorkspaceReposUiState 清理跨端/Agent 移除的非聚焦子仓批注与折叠态且幂等隔离", () => { // 改动原因：新增 P1-06 跨端移除非聚焦子仓对账清理 TDD 单测（顺延编号 19）；业务背景：防止 MultiRepoChangesPanel 未打开且焦点仍在 A 时，移除 B 后残留 B 的批注与折叠键；影响范围：tests/ui-store.test.ts
    store.resetUiStoreForTest(); // 重置 UI Store 至干净基线状态
    const wsA = store.toHostScopedKey("host-1", "ws-reconcile-a"); // 构造目标多仓工作区键
    const wsB = store.toHostScopedKey("host-1", "ws-reconcile-b"); // 构造独立对照工作区键

    store.setFocusedRepo(wsA, "repo-a"); // 聚焦工作区 A 的子仓 A（保持 A 不被移除）
    store.setFocusedRepo(wsB, "repo-b"); // 聚焦对照工作区 B 的同名子仓 B
    store.toggleMultiRepo(`${wsA}:repo-a`); // 折叠工作区 A 的保留子仓 A
    store.toggleMultiRepo(`${wsA}:repo-b`); // 折叠工作区 A 的待移除非聚焦子仓 B
    store.toggleMultiRepo(`${wsB}:repo-b`); // 折叠对照工作区 B 的同名子仓 B

    const commentA = store.addReviewComment({ // 给保留聚焦仓 A 添加批注
      workspaceKey: wsA, // 目标工作区键
      repoId: "repo-a", // 保留子仓 A
      repoAlias: "svc-a", // 子仓 A 别名
      filePath: "src/a.ts", // 变更文件路径
      scope: "unstaged", // 未暂存作用域
      side: "new", // 新行侧
      lineNumber: 10, // 行号
      contextLines: ["+keepA()"], // 上下文行
      body: "保留仓 A 批注", // 批注正文
    }); // 结束写入 A 批注
    const commentB = store.addReviewComment({ // 给待移除的非聚焦仓 B 添加批注
      workspaceKey: wsA, // 目标工作区键
      repoId: "repo-b", // 待移除非聚焦子仓 B
      repoAlias: "svc-b", // 子仓 B 别名
      filePath: "src/b.ts", // 变更文件路径
      scope: "unstaged", // 未暂存作用域
      side: "new", // 新行侧
      lineNumber: 20, // 行号
      contextLines: ["+dropB()"], // 上下文行
      body: "跨端移除仓 B 批注", // 批注正文
    }); // 结束写入 B 批注
    const commentOtherWs = store.addReviewComment({ // 给对照工作区 B 同名仓 B 添加批注
      workspaceKey: wsB, // 对照工作区键
      repoId: "repo-b", // 同名子仓 B
      repoAlias: "svc-b", // 子仓 B 别名
      filePath: "src/b.ts", // 变更文件路径
      scope: "unstaged", // 未暂存作用域
      side: "new", // 新行侧
      lineNumber: 22, // 行号
      contextLines: ["+otherWs()"], // 上下文行
      body: "其他工作区 B 批注", // 批注正文
    }); // 结束写入对照工作区批注
    assert.equal(commentA.ok && commentB.ok && commentOtherWs.ok, true); // 确认三条批注均已写入

    // 1) 空快照/未加载保护：activeRepoIds 为空数组时严禁误清任何状态
    const emptyChanged = store.reconcileWorkspaceReposUiState(wsA, []); // 模拟尚未加载完的空成员清单
    assert.equal(emptyChanged, false, "空 activeRepoIds 必须短路返回 false 不误清"); // 验证空快照短路
    assert.equal(store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsA).length, 2, "空快照不得误清已有批注"); // 验证批注完好
    assert.equal(store.getUiStoreSnapshot().collapsedMultiRepos[`${wsA}:repo-b`], true, "空快照不得误清折叠键"); // 验证折叠键完好

    // 2) 模拟跨端/Agent 移除非聚焦子仓 B（Changes 面板未打开），权威清单刷新为 ["repo-a"]
    let listenerCalls = 0; // 记录状态变更通知次数以验证幂等零重渲染
    const unsub = store.subscribeUiStore(() => { // 订阅 UI Store 变化计数
      listenerCalls += 1; // 递增通知计数
    }); // 结束订阅
    try { // 确保释放订阅并还原底层 storage
      const changedFirst = store.reconcileWorkspaceReposUiState(wsA, ["repo-a"]); // 用权威非空清单 ["repo-a"] 对账清理
      assert.equal(changedFirst, true, "存在失效子仓 B 批注与折叠键时应返回 true"); // 验证首次命中清理
      assert.equal(listenerCalls, 1, "首次对账清理应仅触发 1 次原子状态通知"); // 验证单次原子更新

      const snap1 = store.getUiStoreSnapshot(); // 读取对账后快照
      assert.equal(snap1.collapsedMultiRepos[`${wsA}:repo-b`], undefined, "已移除非聚焦仓 B 的折叠键应彻底清除"); // 验证 B 折叠键已清
      assert.equal(snap1.collapsedMultiRepos[`${wsA}:repo-a`], true, "保留仓 A 的折叠态不得误伤"); // 验证 A 折叠态保留
      assert.equal(snap1.collapsedMultiRepos[`${wsB}:repo-b`], true, "其他工作区 B 同名折叠键不得误伤"); // 验证跨工作区隔离
      assert.equal(snap1.focusedRepoByWorkspace[wsA], "repo-a", "保留仓 A 的焦点应原样维持"); // 验证 A 焦点保留
      assert.equal(snap1.focusedRepoByWorkspace[wsB], "repo-b", "其他工作区 B 焦点不得误伤"); // 验证跨工作区焦点隔离

      const wsAComments = store.getWorkspaceReviewComments(snap1, wsA); // 读取工作区 A 剩余批注
      assert.equal(wsAComments.length, 1, "工作区 A 应仅剩保留仓 A 的 1 条批注"); // 验证 B 批注已清
      assert.equal(wsAComments[0]?.repoId, "repo-a", "保留仓 A 批注应完好保留"); // 验证 A 批注保留
      assert.equal(store.getWorkspaceReviewComments(snap1, wsB).length, 1, "其他工作区 B 批注零误伤"); // 验证跨工作区批注隔离

      // 3) 重复对账幂等：无变更时不触发写盘与 listener 通知
      const changedSecond = store.reconcileWorkspaceReposUiState(wsA, ["repo-a"]); // 重复以相同权威清单对账
      assert.equal(changedSecond, false, "无失效键时重复对账应返回 false"); // 验证幂等返回
      assert.equal(listenerCalls, 1, "幂等对账严禁触发额外 listener 通知或重渲染循环"); // 验证零额外通知

      // 4) 焦点指向失效仓且工作区批注全部清空时：回退至首个剩余仓并删除工作区批注空键
      store.setFocusedRepo(wsA, "repo-ghost"); // 模拟聚焦停留在已被移除的子仓
      const changedThird = store.reconcileWorkspaceReposUiState(wsA, ["repo-c"]); // 仅剩新仓 repo-c（原 repo-a 批注也失效）
      assert.equal(changedThird, true, "焦点与全部批注均失效时应执行清理"); // 验证命中清理
      const snap3 = store.getUiStoreSnapshot(); // 读取清理后快照
      assert.equal(snap3.focusedRepoByWorkspace[wsA], "repo-c", "失效焦点应回退至首个剩余仓 repo-c"); // 验证焦点回退
      assert.equal(Object.prototype.hasOwnProperty.call(snap3.reviewCommentsByWorkspace, wsA), false, "批注清空后应删除 workspaceKey 键"); // 验证删除空键

      // 5) storageDegraded 降级态兼容：保留有效仓草稿同时持久化清理已删仓批注删除意图
      const origSetItem = fakeWin.localStorage.setItem; // 保存原始 setItem
      let failWrites = false; // 控制写入失败故障开关
      fakeWin.localStorage.setItem = (k: string, v: string) => { // 注入配额失败替身
        if (k === store.UI_STORE_STORAGE_KEY && failWrites) { // 仅拦截 UI Store 存储键
          const err = new Error("QuotaExceededError"); // 构造配额异常
          err.name = "QuotaExceededError"; // 设置标准错误名
          throw err; // 抛出异常进入降级态
        } // 结束故障注入判断
        origSetItem(k, v); // 放行其他键写入
      }; // 结束 setItem 替身
      try { // 确保还原 setItem
        failWrites = true; // 开启写入失败模拟 storageDegraded
        const draftKeep = store.addReviewComment({ // 降级期间给 wsB 的保留仓 repo-keep 写草稿
          workspaceKey: wsB, // 工作区 B
          repoId: "repo-keep", // 保留仓 ID
          repoAlias: "keep", // 保留仓别名
          filePath: "src/keep.ts", // 文件路径
          scope: "unstaged", // 作用域
          side: "new", // 新行侧
          lineNumber: 8, // 行号
          contextLines: ["+draftKeep()"], // 上下文
          body: "降级态本地草稿", // 正文
        }); // 结束草稿写入
        assert.equal(draftKeep.ok, true); // 确认草稿写入内存成功
        assert.equal(store.getUiStoreSnapshot().storageDegraded, true); // 确认已进入存储降级态

        const changedDegraded = store.reconcileWorkspaceReposUiState(wsB, ["repo-keep"]); // 降级态对账移除 wsB 的 repo-b
        assert.equal(changedDegraded, true, "降级态下仍应清理已移除仓 repo-b"); // 验证清理生效
        fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 模拟跨标签页回放旧盘面（含已删 repo-b 且不含本地 draftKeep）
        const mergedWsBComments = store.getWorkspaceReviewComments(store.getUiStoreSnapshot(), wsB); // 读取合并后批注
        assert.deepEqual(
          mergedWsBComments.map((c) => c.repoId),
          ["repo-keep"],
          "降级态跨标签合并后必须保留本地有效草稿 repo-keep 且不复活已删仓 repo-b 批注",
        ); // 验证降级合并零误伤
      } finally { // 还原 setItem
        fakeWin.localStorage.setItem = origSetItem; // 恢复底层 localStorage.setItem
      } // 结束内层 finally
    } finally { // 释放订阅
      unsub(); // 注销 UI Store 监听
    } // 结束外层 finally
  }); // 结束 P1-06 对账清理单测

  await t.test("sidebarSortMode: 默认值、迁移、pendingSortPreference 重试、双标签防覆盖与 11 字段隔离", () => { // 改动原因：扩充为 SSF-001 完整迁移与并发边界回归；业务背景：覆盖 TC-SSF001-02；影响范围：ui-store.ts
    mockPlatformOs = "web";
    const fakeWin = installFakeWindow();
    store.resetUiStoreForTest();

    assert.equal(store.getUiStoreSnapshot().sidebarSortMode, "status"); // 改动原因：新默认排序模式为 status；业务背景：SSF-001；影响范围：ui-store.ts
    assert.equal((store.getUiStoreSnapshot() as { sidebarSortDefaultMigrated?: boolean }).sidebarSortDefaultMigrated, true); // 改动原因：空状态直接标记已迁移；业务背景：消除写出 status/false；影响范围：ui-store.ts

    let notifyCount = 0;
    const unsub = store.subscribeUiStore(() => {
      notifyCount += 1;
    });
    try {
      store.setSidebarSortMode("recent_activity");
      assert.equal(store.getUiStoreSnapshot().sidebarSortMode, "recent_activity");
      assert.equal(notifyCount, 1);
      assert.equal(
        web.readLocalJson<{ sidebarSortMode?: string }>(store.UI_STORE_STORAGE_KEY, {}).sidebarSortMode,
        "recent_activity",
      );

      // 相同值幂等不重复通知
      store.setSidebarSortMode("recent_activity");
      assert.equal(notifyCount, 1);

      // 切换为按名称并模拟重启重载
      store.setSidebarSortMode("name");
      const reloaded = store.reloadUiStoreFromStorage();
      assert.equal(reloaded.sidebarSortMode, "name");

      // 非法枚举与旧快照缺字段均安全回退 "status" 并置迁移标记 true
      assert.equal(store.sanitizeUiStoreState({ sidebarSortMode: "invalid-mode" }).sidebarSortMode, "status"); // 改动原因：坏值回退 status；业务背景：TC-SSF001-02；影响范围：sanitizeUiStoreState
      assert.equal(store.sanitizeUiStoreState({ toolbarCollapsed: true }).sidebarSortMode, "status"); // 改动原因：缺省字段回退 status；业务背景：TC-SSF001-02；影响范围：sanitizeUiStoreState
      assert.equal(store.sanitizeUiStoreState({ sidebarSortMode: "default" }).sidebarSortMode, "status"); // 改动原因：历史未迁移 default 内存直迁 status；业务背景：DEC-SSF001-01；影响范围：sanitizeUiStoreState
      assert.equal(
        (store.sanitizeUiStoreState({ sidebarSortMode: "default" }) as { sidebarSortDefaultMigrated?: boolean }).sidebarSortDefaultMigrated,
        true,
      ); // 改动原因：内存直迁同步置 migrated=true；业务背景：消除 status/false；影响范围：sanitizeUiStoreState
      assert.equal(
        store.sanitizeUiStoreState({ sidebarSortMode: "default", sidebarSortDefaultMigrated: true }).sidebarSortMode,
        "default",
      ); // 改动原因：显式带 migrated=true 的手选 default 永久保留；业务背景：TC-SSF001-02；影响范围：sanitizeUiStoreState
      assert.equal(store.sanitizeUiStoreState({ sidebarSortMode: "newest" }).sidebarSortMode, "newest");

      // 跨标签 storage 事件同步
      fakeWin.localStorage.setItem(
        store.UI_STORE_STORAGE_KEY,
        JSON.stringify({ sidebarSortMode: "newest", sidebarSortDefaultMigrated: true }), // 携带已迁移标记的外部快照
      );
      fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY);
      assert.equal(store.getUiStoreSnapshot().sidebarSortMode, "newest");
    } finally {
      unsub();
    }

    // 以下为 TC-SSF001-02 专项边界：冷读零写盘、普通折叠落盘、pendingSortPreference 失败重试与双标签合并
    // 1) 冷读历史未迁移 default：不触发 setItem，随后普通折叠写盘自然落 status + true
    let setItemCalls = 0; // 统计 setItem 写盘次数
    const origGetItem = fakeWin.localStorage.getItem; // 备份原 getItem
    const origSetItem = fakeWin.localStorage.setItem; // 备份原 setItem
    fakeWin.localStorage.setItem = (k, v) => { // 注入计数包装器
      setItemCalls += 1; // 记录写盘次数
      origSetItem(k, v); // 执行真实写入
    }; // 结束计数包装器
    try { // 确保恢复 localStorage 方法
      origSetItem(store.UI_STORE_STORAGE_KEY, JSON.stringify({ sidebarSortMode: "default", toolbarCollapsed: true })); // 预置历史未迁移快照
      setItemCalls = 0; // 清零计数准备冷读检验
      const coldSnap = store.reloadUiStoreFromStorage(); // 执行冷启动重载
      assert.equal(coldSnap.sidebarSortMode, "status"); // 内存中归一为 status
      assert.equal((coldSnap as { sidebarSortDefaultMigrated?: boolean }).sidebarSortDefaultMigrated, true); // 内存中归一为 migrated=true
      assert.equal(coldSnap.toolbarCollapsed, true); // 保留其余历史字段
      assert.equal(setItemCalls, 0, "冷启动纯读绝不触发 localStorage.setItem 写盘"); // 断言冷读零写盘

      store.toggleProjectGroupCollapsed("host-1:proj-a"); // 触发首次正常业务状态写入
      assert.equal(setItemCalls, 1); // 正常业务写入仅写盘 1 次
      const persistedAfterFold = JSON.parse(origGetItem(store.UI_STORE_STORAGE_KEY) ?? "{}") as Record<string, unknown>; // 读取落盘原文
      assert.equal(persistedAfterFold.sidebarSortMode, "status"); // 落盘为 status
      assert.equal(persistedAfterFold.sidebarSortDefaultMigrated, true); // 落盘为 migrated=true（绝不写出 status/false）

      // 2) pendingSortPreference 写失败保留、同值重试绕开早退、storage 事件与普通写保留
      let rejectWrites = true; // 控制写失败注入开关
      fakeWin.localStorage.setItem = (k, v) => { // 注入配额失败替身
        setItemCalls += 1; // 统计尝试写盘次数
        if (rejectWrites) throw new Error("QuotaExceededError"); // 模拟配额满写入失败
        origSetItem(k, v); // 恢复后允许正常写入
      }; // 结束故障替身
      const unsubDegraded = store.subscribeUiStore(() => {}); // 激活跨标签事件订阅
      try { // 确保释放订阅
        store.setSidebarSortMode("recent_activity"); // 首次切换触发写盘失败
        assert.equal(store.getUiStoreSnapshot().sidebarSortMode, "recent_activity"); // 内存中保留待提交偏好
        assert.equal(store.getUiStoreSnapshot().storageDegraded, true); // 进入降级态

        // 降级期间收到外部旧值 storage 事件：不得覆盖 pendingSortPreference
        origSetItem(store.UI_STORE_STORAGE_KEY, JSON.stringify({ sidebarSortMode: "default", sidebarSortDefaultMigrated: true, toolbarCollapsed: false })); // 写入外部快照
        fakeWin.dispatchStorage(store.UI_STORE_STORAGE_KEY); // 派发外部 storage 事件
        assert.equal(store.getUiStoreSnapshot().sidebarSortMode, "recent_activity"); // 待提交排序不得被覆盖
        assert.equal(store.getUiStoreSnapshot().storageDegraded, true); // 仍保持降级态

        // 降级期间执行普通折叠写盘（先恢复写权限，验证普通写优先保留并落盘 pendingSortPreference）
        rejectWrites = false; // 恢复存储可用
        store.toggleProjectGroupCollapsed("host-1:proj-b"); // 触发普通状态写入
        assert.equal(store.getUiStoreSnapshot().sidebarSortMode, "recent_activity"); // 优先保留并提交 pendingSortPreference
        assert.equal(store.getUiStoreSnapshot().storageDegraded, false); // 落盘成功后恢复健康态
        const flushedByNormalWrite = JSON.parse(origGetItem(store.UI_STORE_STORAGE_KEY) ?? "{}") as Record<string, unknown>; // 读取落盘原文
        assert.equal(flushedByNormalWrite.sidebarSortMode, "recent_activity"); // 待提交排序已一并落盘

        // 再次注入失败并测试「同值重试绕开 :1278 早退」
        rejectWrites = true; // 再次开启写失败
        store.setSidebarSortMode("name"); // 切换 name 失败
        assert.equal(store.getUiStoreSnapshot().sidebarSortMode, "name"); // 内存记录 name
        assert.equal(store.getUiStoreSnapshot().storageDegraded, true); // 标记降级
        rejectWrites = false; // 恢复写盘权限
        const callsBeforeRetry = setItemCalls; // 记录重试前计数
        store.setSidebarSortMode("name"); // 同值重试调用 setSidebarSortMode("name")
        assert.equal(setItemCalls > callsBeforeRetry, true, "降级同值重试必须绕开早退并重新写盘"); // 断言绕开早退
        assert.equal(store.getUiStoreSnapshot().storageDegraded, false); // 写盘成功清除降级态
        assert.equal(
          (JSON.parse(origGetItem(store.UI_STORE_STORAGE_KEY) ?? "{}") as Record<string, unknown>).sidebarSortMode,
          "name",
        ); // 确认同值重试落盘成功
      } finally { // 释放订阅
        unsubDegraded(); // 注销监听
      } // 结束订阅生命周期

      // 3) 双标签防覆盖：Tab A 已提交 default/true，Tab B 未收事件执行非排序写 -> 写前合并保住 A 的排序
      store.resetUiStoreForTest(); // Tab B 处于默认 status/true
      origSetItem(
        store.UI_STORE_STORAGE_KEY,
        JSON.stringify({ sidebarSortMode: "default", sidebarSortDefaultMigrated: true, toolbarCollapsed: false }),
      ); // 模拟 Tab A 已在后台提交手选 default/true，Tab B 未收到 storage 事件
      store.toggleProjectGroupCollapsed("host-1:proj-c"); // Tab B 执行非排序写
      assert.equal(store.getUiStoreSnapshot().sidebarSortMode, "default", "Tab B 普通写前必须合并 Tab A 已提交排序"); // 内存合并保住 default
      const mergedDisk = JSON.parse(origGetItem(store.UI_STORE_STORAGE_KEY) ?? "{}") as Record<string, unknown>; // 读取落盘内容
      assert.equal(mergedDisk.sidebarSortMode, "default"); // 落盘保留 default
      assert.equal(mergedDisk.sidebarSortDefaultMigrated, true); // 落盘保留 migrated=true

      // 4) 可控读写交错 LWW 与旧版无标记整包写边界
      const snapBeforeInterleave = store.reloadUiStoreFromStorage(); // 读取当前最新快照（default）
      origSetItem(
        store.UI_STORE_STORAGE_KEY,
        JSON.stringify({ ...snapBeforeInterleave, sidebarSortMode: "name", sidebarSortDefaultMigrated: true }),
      ); // 模拟 Tab A 写入 name
      origSetItem(
        store.UI_STORE_STORAGE_KEY,
        JSON.stringify({ ...snapBeforeInterleave, sidebarSortMode: "status", sidebarSortDefaultMigrated: true }),
      ); // 模拟 Tab B 亚毫秒交错最后写入旧快照（LWW）
      assert.equal(store.reloadUiStoreFromStorage().sidebarSortMode, "status"); // 遵循 last-write-wins

      // 旧版无标记整包覆盖写 {"sidebarSortMode":"default"} -> 下次重载自动迁移回 status
      origSetItem(store.UI_STORE_STORAGE_KEY, JSON.stringify({ sidebarSortMode: "default" })); // 模拟旧版整包写入
      const migratedAgain = store.reloadUiStoreFromStorage(); // 下一次重载
      assert.equal(migratedAgain.sidebarSortMode, "status"); // 自动迁移回 status

      // 4b) 升级过渡期双标签兼容性：旧标签无迁移标记写入合法 "name" 且未发 storage 事件 -> 新标签触发普通折叠写入不覆盖 "name"；无标记 "default" 仍迁移为 "status"
      store.resetUiStoreForTest(); // 新标签页内存处于已迁移默认值 status/true
      origSetItem(
        store.UI_STORE_STORAGE_KEY,
        JSON.stringify({ sidebarSortMode: "name", toolbarCollapsed: false }),
      ); // 模拟未刷新旧标签页写入合法非 default 排序（不含 sidebarSortDefaultMigrated），且当前标签未消费 storage 事件
      store.toggleProjectGroupCollapsed("host-1:proj-legacy-valid"); // 新标签页执行普通折叠写入
      assert.equal(store.getUiStoreSnapshot().sidebarSortMode, "name", "旧标签无迁移标记写入的合法非 default 排序不得被新标签普通写盘覆盖为 status");
      const legacyValidDisk = JSON.parse(origGetItem(store.UI_STORE_STORAGE_KEY) ?? "{}") as Record<string, unknown>;
      assert.equal(legacyValidDisk.sidebarSortMode, "name"); // 落盘保住旧标签刚选择的 name
      assert.equal(legacyValidDisk.sidebarSortDefaultMigrated, true); // 落盘同时保留已迁移标记 true

      store.resetUiStoreForTest(); // 重置为新标签页默认 status/true
      origSetItem(
        store.UI_STORE_STORAGE_KEY,
        JSON.stringify({ sidebarSortMode: "default", toolbarCollapsed: false }),
      ); // 模拟旧标签页无迁移标记写入历史 default 且未触发 storage 事件
      store.toggleProjectGroupCollapsed("host-1:proj-legacy-default"); // 新标签页执行普通折叠写入
      assert.equal(store.getUiStoreSnapshot().sidebarSortMode, "status", "无迁移标记的历史 default 不得回退覆盖已迁移的 status");
      const legacyDefaultDisk = JSON.parse(origGetItem(store.UI_STORE_STORAGE_KEY) ?? "{}") as Record<string, unknown>;
      assert.equal(legacyDefaultDisk.sidebarSortMode, "status"); // 落盘保持迁移后的 status
      assert.equal(legacyDefaultDisk.sidebarSortDefaultMigrated, true); // 落盘保留已迁移标记 true

      store.resetUiStoreForTest(); // 重置为新标签页默认 status/true
      origSetItem(
        store.UI_STORE_STORAGE_KEY,
        JSON.stringify({ sidebarSortMode: "created_at", toolbarCollapsed: false }),
      ); // 模拟无迁移标记的非法枚举写入
      store.toggleProjectGroupCollapsed("host-1:proj-legacy-invalid"); // 新标签页执行普通折叠写入
      assert.equal(store.getUiStoreSnapshot().sidebarSortMode, "status", "无迁移标记的非法排序枚举应保持迁移后的 status");

      // 5) serializeDeviceUiState 严格维持 14 字段，不含排序或迁移字段
      const serialized = store.serializeDeviceUiState(store.getUiStoreSnapshot()); // 序列化设备状态
      assert.equal(Object.keys(serialized).length, 14); // 严格 14 字段（原 11 字段 + MRH-001 新增 3 字段）
      assert.equal("sidebarSortMode" in serialized, false); // 不含 sidebarSortMode
      assert.equal("sidebarSortDefaultMigrated" in serialized, false); // 不含 sidebarSortDefaultMigrated
    } finally { // 还原 localStorage 原生方法
      fakeWin.localStorage.setItem = origSetItem; // 恢复 setItem
    } // 结束恢复
  });

  await t.test("MRH-001: isSidebarNodeExpanded、运行中自动展开、手动折叠压制与 v1 向后兼容", () => {
    mockPlatformOs = "web";
    installFakeWindow();
    store.resetUiStoreForTest();

    // 1. v1 向后兼容：缺少新增 3 个字段的旧快照自动初始化为 {}
    const v1Cleaned = store.sanitizeUiStoreState({
      expandedParentAgents: { "h1:ag1": true },
      toolbarCollapsed: true,
    });
    assert.deepEqual(v1Cleaned.collapsedParentAgents, {});
    assert.deepEqual(v1Cleaned.expandedParentWorkspaces, {});
    assert.deepEqual(v1Cleaned.collapsedParentWorkspaces, {});
    assert.equal(v1Cleaned.toolbarCollapsed, true);

    // 2. 运行中自动展开 + 手动折叠压制持久化
    const agKey = "host-1:ag-running";
    const wsKey = "host-1:ws-running";
    assert.equal(
      store.isSidebarNodeExpanded({
        key: agKey,
        hasRunningDescendant: true,
        explicitExpandedMap: store.getUiStoreSnapshot().expandedParentAgents,
        explicitCollapsedMap: store.getUiStoreSnapshot().collapsedParentAgents,
      }),
      true,
    );

    store.toggleParentAgent(agKey, true);
    assert.equal(store.getUiStoreSnapshot().collapsedParentAgents[agKey], true);
    assert.equal(
      store.isSidebarNodeExpanded({
        key: agKey,
        hasRunningDescendant: true,
        explicitExpandedMap: store.getUiStoreSnapshot().expandedParentAgents,
        explicitCollapsedMap: store.getUiStoreSnapshot().collapsedParentAgents,
      }),
      false,
    );

    // 搜索 tempExpandedKeys 优先级高于手动折叠，且不写入 ui-store
    assert.equal(
      store.isSidebarNodeExpanded({
        key: agKey,
        hasRunningDescendant: false,
        explicitExpandedMap: store.getUiStoreSnapshot().expandedParentAgents,
        explicitCollapsedMap: store.getUiStoreSnapshot().collapsedParentAgents,
        tempExpandedKeys: new Set([agKey]),
      }),
      true,
    );
    assert.equal(store.getUiStoreSnapshot().collapsedParentAgents[agKey], true);

    // 3. 嵌套父工作区切换、一键全展与一键全折
    store.toggleParentWorkspace(wsKey, false);
    assert.equal(store.getUiStoreSnapshot().expandedParentWorkspaces[wsKey], true);
    store.collapseAllSubAgents([agKey], [wsKey]);
    assert.deepEqual(store.getUiStoreSnapshot().expandedParentAgents, {});
    assert.deepEqual(store.getUiStoreSnapshot().expandedParentWorkspaces, {});
    assert.equal(store.getUiStoreSnapshot().collapsedParentAgents[agKey], true);
    assert.equal(store.getUiStoreSnapshot().collapsedParentWorkspaces[wsKey], true);

    store.expandAllSubAgents([agKey], [wsKey]);
    assert.equal(store.getUiStoreSnapshot().expandedParentAgents[agKey], true);
    assert.equal(store.getUiStoreSnapshot().expandedParentWorkspaces[wsKey], true);
    assert.deepEqual(store.getUiStoreSnapshot().collapsedParentAgents, {});
    assert.deepEqual(store.getUiStoreSnapshot().collapsedParentWorkspaces, {});
  });

});
