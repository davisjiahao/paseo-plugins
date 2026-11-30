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

});
