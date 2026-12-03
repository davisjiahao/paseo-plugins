import assert from "node:assert/strict";
import fs from "node:fs/promises";
import Module from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import type { SettingsDefinition } from "@getpaseo/plugin";
import type { SettingsState } from "@getpaseo/plugin/client";
import type { ZodType } from "zod";
// 原因：TDD RED 阶段直接引入新增设备设置 Schema 与设备同步状态机，未实现前必然失败落盘；业务背景：MOB001-T08 / TC-MOB001-SD-10 & SD-11；影响范围：tests/device-ui-settings-sync.test.ts。
import {
  DEVICE_UI_BLOCKED_EXPANDED_LIMIT,
  DEVICE_UI_DISMISSED_INACTIVE_LIMIT,
  DEVICE_UI_DISMISSED_SESSIONS_LIMIT,
  DEVICE_UI_SETTINGS_ID,
  SessionDockDeviceUiSchema,
  normalizeDeviceUiPayload,
  pruneDismissedIssueKeysByKey,
  sessionDockDeviceUiSettings,
  toHostScopedParentKey,
} from "../shared/device-ui-settings";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 原因：在 Node 单测环境为 react-native 与 @getpaseo/plugin/client 注入可控平台及 useSettings 桩（必须先于 require client 模块加载，避免 Flow 语法 react-native/index.js 被 esbuild 提前编译报错）；业务背景：TC-MOB001-SD-10；影响范围：tests/device-ui-settings-sync.test.ts。
const mockPlatform: { OS: "ios" | "android" | "web" } = { OS: "android" };
let useSettingsCalls = 0;
let currentMockSettingsState: SettingsState<typeof SessionDockDeviceUiSchema> | null = null;

const moduleAny = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const originalModuleLoad = moduleAny._load;
moduleAny._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === "react-native") {
    return {
      Platform: mockPlatform,
    };
  }
  if (request === "@getpaseo/plugin/client") {
    const actual = originalModuleLoad.apply(this, [request, parent, isMain]) as Record<string, unknown>;
    return {
      ...actual,
      useSettings: <Schema extends ZodType>(_definition: SettingsDefinition<Schema>) => {
        useSettingsCalls += 1;
        return currentMockSettingsState;
      },
    };
  }
  return originalModuleLoad.apply(this, [request, parent, isMain]);
};

// 原因：在 Module._load 桩挂载完成后同步 require 客户端设备同步模块，确保不触发原生 react-native 解析；业务背景：Node tsx 环境兼容；影响范围：tests/device-ui-settings-sync.test.ts。
const {
  DeviceUiStoreSync,
  bindDeviceUiPersistenceEndpoint,
  dismissDeviceIssueKey,
  getDeviceBlockedExpanded,
  getDeviceDismissedIssueKeys,
  getDeviceUiSnapshot,
  getDeviceUiSyncDiagnostics,
  resetSessionDockDeviceUiStoreForTest,
  setDeviceBlockedExpanded,
  setDeviceDismissedIssueKeys,
  setSessionActiveHighIssueKeys,
} = require("../client/device-ui-store-sync") as typeof import("../client/device-ui-store-sync");

interface HookSlot {
  ref?: { current: unknown };
  deps?: readonly unknown[];
  cleanup?: (() => void) | void;
  pendingEffect?: () => (() => void) | void;
}

class ReactSyncHarness {
  private readonly slots: HookSlot[] = [];
  private cursor = 0;

  render(Component: () => React.ReactElement | null): React.ReactElement | null {
    const internals = (
      React as unknown as {
        __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
      }
    ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    const prevH = internals.H;
    this.cursor = 0;

    internals.H = {
      useRef: (initial: unknown) => {
        const idx = this.cursor++;
        if (!this.slots[idx]) {
          this.slots[idx] = { ref: { current: initial } };
        }
        return this.slots[idx]!.ref!;
      },
      useEffect: (effect: () => (() => void) | void, deps?: readonly unknown[]) => {
        const idx = this.cursor++;
        const prevSlot = this.slots[idx];
        const depsChanged =
          !prevSlot ||
          !deps ||
          !prevSlot.deps ||
          deps.length !== prevSlot.deps.length ||
          deps.some((d, i) => !Object.is(d, prevSlot.deps![i]));
        if (!prevSlot) {
          this.slots[idx] = { deps, pendingEffect: effect };
        } else if (depsChanged) {
          prevSlot.deps = deps;
          prevSlot.pendingEffect = effect;
        }
      },
    };

    try {
      const element = Component();
      if (
        element &&
        typeof element === "object" &&
        "type" in element &&
        typeof element.type === "function"
      ) {
        this.cursor = 0;
        const inner = (element.type as (props: unknown) => React.ReactElement | null)(element.props);
        this.flushEffects();
        return inner;
      }
      this.flushEffects();
      return element;
    } finally {
      internals.H = prevH;
    }
  }

  private flushEffects(): void {
    for (const slot of this.slots) {
      if (slot.pendingEffect) {
        const fn = slot.pendingEffect;
        slot.pendingEffect = undefined;
        if (slot.cleanup) {
          slot.cleanup();
          slot.cleanup = undefined;
        }
        slot.cleanup = fn();
      }
    }
  }

  unmount(): void {
    for (const slot of this.slots) {
      if (slot.cleanup) {
        slot.cleanup();
        slot.cleanup = undefined;
      }
    }
    this.slots.length = 0;
  }
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface FakeDeviceStorage {
  revisionCounter: number;
  revision: string;
  rawValues: unknown;
  saveCalls: number;
  reloadCalls: number;
  maxConcurrentSaves: number;
  currentConcurrentSaves: number;
}

function createFakeSettingsState(
  storage: FakeDeviceStorage,
  overrides: Partial<SettingsState<typeof SessionDockDeviceUiSchema>> = {},
): SettingsState<typeof SessionDockDeviceUiSchema> {
  const base = {
    status: "ready" as const,
    get values() {
      return normalizeDeviceUiPayload(storage.rawValues);
    },
    get revision() {
      return storage.revision;
    },
    saving: false,
    saveError: null as string | null,
    save: async (values: ReturnType<typeof normalizeDeviceUiPayload>, revision: string) => {
      storage.saveCalls += 1;
      storage.currentConcurrentSaves += 1;
      if (storage.currentConcurrentSaves > storage.maxConcurrentSaves) {
        storage.maxConcurrentSaves = storage.currentConcurrentSaves;
      }
      try {
        if (revision !== storage.revision) {
          return false;
        }
        storage.revisionCounter += 1;
        storage.revision = `r${storage.revisionCounter}`;
        storage.rawValues = structuredClone(values);
        return true;
      } finally {
        storage.currentConcurrentSaves -= 1;
      }
    },
    reset: async () => true,
    reload: async () => {
      storage.reloadCalls += 1;
    },
  };
  Object.defineProperties(base, Object.getOwnPropertyDescriptors(overrides));
  return base as SettingsState<typeof SessionDockDeviceUiSchema>;
}

test("TC-MOB001-SD-10 & SD-11: Q5 设备级持久化状态机 11 类全矩阵", async (t) => {
  t.after(() => {
    resetSessionDockDeviceUiStoreForTest();
    moduleAny._load = originalModuleLoad;
  });

  await t.test("① 250ms 防抖合批（249ms 前 0 写，250ms 写 1 次）与冷重启保留", async (ctx) => {
    resetSessionDockDeviceUiStoreForTest();
    mockPlatform.OS = "android";
    ctx.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const storage: FakeDeviceStorage = {
        revisionCounter: 7,
        revision: "r7",
        rawValues: {},
        saveCalls: 0,
        reloadCalls: 0,
        maxConcurrentSaves: 0,
        currentConcurrentSaves: 0,
      };
      const endpointState = createFakeSettingsState(storage);
      const binding = bindDeviceUiPersistenceEndpoint({ getState: () => endpointState });

      dismissDeviceIssueKey("h1", "p01", "issue-a");
      setDeviceBlockedExpanded("h1", "p01", true);
      dismissDeviceIssueKey("h1", "p01", "issue-b");

      ctx.mock.timers.tick(249);
      assert.equal(storage.saveCalls, 0);

      ctx.mock.timers.tick(1);
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(storage.saveCalls, 1);
      assert.equal(storage.revision, "r8");
      assert.equal(getDeviceUiSyncDiagnostics().lastSyncedRevision, "r8");
      binding.dispose();

      // 模拟冷重启：重置全部内存状态并以磁盘快照重新水合
      resetSessionDockDeviceUiStoreForTest();
      const coldState = createFakeSettingsState(storage);
      const coldBinding = bindDeviceUiPersistenceEndpoint({ getState: () => coldState });
      assert.deepEqual(getDeviceDismissedIssueKeys("h1", "p01"), ["issue-a", "issue-b"]);
      assert.equal(getDeviceBlockedExpanded("h1", "p01"), true);
      assert.equal(storage.saveCalls, 1);
      coldBinding.dispose();
    } finally {
      ctx.mock.timers.reset();
      resetSessionDockDeviceUiStoreForTest();
    }
  });

  await t.test("② 防抖中/在途强杀或 save() 返回 false 不污染新进程已落盘基线", async () => {
    resetSessionDockDeviceUiStoreForTest();
    mockPlatform.OS = "ios";
    const diskStorage: FakeDeviceStorage = {
      revisionCounter: 5,
      revision: "r5",
      rawValues: {
        dismissedIssueKeysByKey: { [toHostScopedParentKey("h1", "p01")]: ["persisted-old"] },
        blockedExpandedByKey: {},
      },
      saveCalls: 0,
      reloadCalls: 0,
      maxConcurrentSaves: 0,
      currentConcurrentSaves: 0,
    };

    // 场景 A：防抖尚未到期即模拟进程强杀
    const b1 = bindDeviceUiPersistenceEndpoint({ getState: () => createFakeSettingsState(diskStorage) });
    dismissDeviceIssueKey("h1", "p01", "unflushed-debounce");
    resetSessionDockDeviceUiStoreForTest();
    b1.dispose();

    // 新进程重启只读回 r5 已有基线
    const b2 = bindDeviceUiPersistenceEndpoint({ getState: () => createFakeSettingsState(diskStorage) });
    assert.deepEqual(getDeviceDismissedIssueKeys("h1", "p01"), ["persisted-old"]);
    b2.dispose();
    resetSessionDockDeviceUiStoreForTest();

    // 场景 B：在途 save() 挂起未落盘且返回 false，内存保留提示态而新进程绝不出现未落盘值
    let releaseSave!: (ok: boolean) => void;
    const heldState: SettingsState<typeof SessionDockDeviceUiSchema> = {
      status: "ready",
      values: normalizeDeviceUiPayload(diskStorage.rawValues),
      revision: "r5",
      saving: false,
      saveError: null,
      save: async () =>
        new Promise<boolean>((resolve) => {
          releaseSave = resolve;
        }),
      reset: async () => false,
      reload: async () => {},
    };
    const b3 = bindDeviceUiPersistenceEndpoint({ getState: () => heldState });
    setDeviceBlockedExpanded("h1", "p01", true);
    await waitMs(280);
    assert.equal(getDeviceBlockedExpanded("h1", "p01"), true);
    assert.equal(getDeviceUiSyncDiagnostics().inFlightSave, true);
    releaseSave(false);
    await waitMs(30);
    b3.dispose();

    // 重启新进程：未落盘的 blockedExpanded 不得出现在磁盘基线中
    resetSessionDockDeviceUiStoreForTest();
    const b4 = bindDeviceUiPersistenceEndpoint({ getState: () => createFakeSettingsState(diskStorage) });
    assert.equal(getDeviceBlockedExpanded("h1", "p01"), false);
    assert.deepEqual(getDeviceDismissedIssueKeys("h1", "p01"), ["persisted-old"]);
    b4.dispose();
  });

  await t.test("③ 首次读 status === error（ErrorGuard）禁覆写磁盘直至新可写状态到达", async () => {
    resetSessionDockDeviceUiStoreForTest();
    mockPlatform.OS = "android";
    let saveCalls = 0;
    let reloadCalls = 0;
    const diskR7 = {
      dismissedIssueKeysByKey: { [toHostScopedParentKey("h1", "p01")]: ["disk-r7"] },
      blockedExpandedByKey: { [toHostScopedParentKey("h1", "p01")]: true as const },
    };

    let currentState: SettingsState<typeof SessionDockDeviceUiSchema> = {
      status: "error",
      error: "AsyncStorage read I/O failure",
      saving: false,
      saveError: null,
      save: async () => {
        saveCalls += 1;
        return true;
      },
      reset: async () => true,
      reload: async () => {
        reloadCalls += 1;
      },
    };

    const binding = bindDeviceUiPersistenceEndpoint({ getState: () => currentState });
    assert.equal(getDeviceUiSyncDiagnostics().errorGuard, true);
    assert.deepEqual(getDeviceDismissedIssueKeys("h1", "p01"), []);

    // ErrorGuard 期间显式变更：内存可用，但绝不调用 save() 覆写磁盘 r7
    dismissDeviceIssueKey("h1", "p01", "local-during-error");
    await waitMs(300);
    assert.equal(saveCalls, 0);
    assert.equal(reloadCalls, 0);
    assert.deepEqual(getDeviceDismissedIssueKeys("h1", "p01"), ["local-during-error"]);

    // 恢复为 ready(r7) 后退出 ErrorGuard 并合并磁盘基线与本地补丁落盘
    const savedDocs: unknown[] = [];
    currentState = {
      status: "ready",
      values: diskR7,
      revision: "r7",
      saving: false,
      saveError: null,
      save: async (values, rev) => {
        saveCalls += 1;
        savedDocs.push({ values, rev });
        return true;
      },
      reset: async () => true,
      reload: async () => {},
    };
    binding.notifyUpdated();
    assert.equal(getDeviceUiSyncDiagnostics().errorGuard, false);
    assert.deepEqual(getDeviceDismissedIssueKeys("h1", "p01"), ["disk-r7", "local-during-error"]);
    assert.equal(getDeviceBlockedExpanded("h1", "p01"), true);
    await waitMs(300);
    assert.equal(saveCalls, 1);
    assert.deepEqual(savedDocs[0], {
      rev: "r7",
      values: {
        dismissedIssueKeysByKey: { [toHostScopedParentKey("h1", "p01")]: ["disk-r7", "local-during-error"] },
        blockedExpandedByKey: { [toHostScopedParentKey("h1", "p01")]: true },
      },
    });
    binding.dispose();
  });

  await t.test("④ status === ready 坏载荷归一化保留有效子字段且首水合不自动回写", async () => {
    resetSessionDockDeviceUiStoreForTest();
    mockPlatform.OS = "android";

    assert.deepEqual(SessionDockDeviceUiSchema.parse(null), {
      dismissedIssueKeysByKey: {},
      blockedExpandedByKey: {},
    });
    assert.deepEqual(SessionDockDeviceUiSchema.parse(["bad"]), {
      dismissedIssueKeysByKey: {},
      blockedExpandedByKey: {},
    });
    assert.deepEqual(SessionDockDeviceUiSchema.parse("bad"), {
      dismissedIssueKeysByKey: {},
      blockedExpandedByKey: {},
    });

    const keyOk = toHostScopedParentKey("h1", "p01");
    const keyBad = toHostScopedParentKey("h1", "p02");
    const dirtyPayload = {
      dismissedIssueKeysByKey: {
        [keyOk]: ["ok", "", 7, "ok"],
        [keyBad]: "not-an-array",
      },
      blockedExpandedByKey: {
        [keyOk]: true,
        [keyBad]: false,
        badType: "yes",
      },
      unknownExtraField: { secret: "should-strip" },
    };

    assert.deepEqual(SessionDockDeviceUiSchema.parse(dirtyPayload), {
      dismissedIssueKeysByKey: { [keyOk]: ["ok"] },
      blockedExpandedByKey: { [keyOk]: true },
    });

    let saveCalls = 0;
    const savedDocs: unknown[] = [];
    const dirtyReadyState = {
      status: "ready" as const,
      values: dirtyPayload as unknown as ReturnType<typeof normalizeDeviceUiPayload>,
      revision: "r1",
      saving: false,
      saveError: null,
      save: async (values: ReturnType<typeof normalizeDeviceUiPayload>, rev: string) => {
        saveCalls += 1;
        savedDocs.push({ values, rev });
        return true;
      },
      reset: async () => true,
      reload: async () => {},
    };
    const binding = bindDeviceUiPersistenceEndpoint({ getState: () => dirtyReadyState });
    assert.deepEqual(getDeviceDismissedIssueKeys("h1", "p01"), ["ok"]);
    assert.deepEqual(getDeviceDismissedIssueKeys("h1", "p02"), []);
    assert.equal(getDeviceBlockedExpanded("h1", "p01"), true);
    assert.equal(getDeviceBlockedExpanded("h1", "p02"), false);

    // 首次水合绝不主动回写磁盘
    await waitMs(300);
    assert.equal(saveCalls, 0);

    // 下一次显式改动才写入规范 2 字段文档
    dismissDeviceIssueKey("h1", "p01", "next-ok");
    await waitMs(300);
    assert.equal(saveCalls, 1);
    assert.deepEqual(savedDocs[0], {
      rev: "r1",
      values: {
        dismissedIssueKeysByKey: { [keyOk]: ["ok", "next-ok"] },
        blockedExpandedByKey: { [keyOk]: true },
      },
    });
    binding.dispose();
  });

  await t.test("⑤ status === invalid（仅 error + revision，无 values）空态渲染不自动覆写，显式变更自愈", async () => {
    resetSessionDockDeviceUiStoreForTest();
    mockPlatform.OS = "ios";
    let saveCalls = 0;
    const savedDocs: Array<{ values: unknown; rev: string }> = [];

    const invalidState: SettingsState<typeof SessionDockDeviceUiSchema> = {
      status: "invalid",
      error: "Schema mismatch on disk",
      revision: "r7",
      saving: false,
      saveError: null,
      save: async (values, rev) => {
        saveCalls += 1;
        savedDocs.push({ values, rev });
        return true;
      },
      reset: async () => true,
      reload: async () => {},
    };
    assert.equal("values" in invalidState, false);

    const binding = bindDeviceUiPersistenceEndpoint({ getState: () => invalidState });
    assert.deepEqual(getDeviceUiSnapshot(), {
      dismissedIssueKeysByKey: {},
      blockedExpandedByKey: {},
    });

    await waitMs(300);
    assert.equal(saveCalls, 0);

    // 用户显式忽略新告警后，以 invalid 的 settings.revision ("r7") 写干净 2 字段文档自愈
    dismissDeviceIssueKey("h1", "p01", "healed-issue");
    await waitMs(300);
    assert.equal(saveCalls, 1);
    assert.deepEqual(savedDocs[0], {
      rev: "r7",
      values: {
        dismissedIssueKeysByKey: { [toHostScopedParentKey("h1", "p01")]: ["healed-issue"] },
        blockedExpandedByKey: {},
      },
    });
    binding.dispose();
  });

  await t.test("⑥ reload(): Promise<void> 置 awaitingReload=true 不消费旧 r7，等响应式 r8/r9 重试最多 2 次后暂停", async () => {
    resetSessionDockDeviceUiStoreForTest();
    mockPlatform.OS = "android";

    const attempts: Array<{ rev: string; values: ReturnType<typeof normalizeDeviceUiPayload> }> = [];
    let reloadCalls = 0;
    let currentRevision = "r7";
    let currentValues = normalizeDeviceUiPayload({
      dismissedIssueKeysByKey: { [toHostScopedParentKey("h1", "p01")]: ["init"] },
      blockedExpandedByKey: {},
    });

    const state: SettingsState<typeof SessionDockDeviceUiSchema> = {
      status: "ready",
      get values() {
        return currentValues;
      },
      get revision() {
        return currentRevision;
      },
      saving: false,
      saveError: null,
      save: async (values, rev) => {
        attempts.push({ rev, values: structuredClone(values) });
        return false; // 故意连续冲突：r7 -> r8 -> r9 全返回 false
      },
      reset: async () => true,
      reload: async () => {
        reloadCalls += 1; // 仅 resolve void，不在此处同步改 revision
      },
    };

    const binding = bindDeviceUiPersistenceEndpoint({ getState: () => state });
    dismissDeviceIssueKey("h1", "p01", "local-patch");
    await waitMs(300);

    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]!.rev, "r7");
    assert.equal(reloadCalls, 1);
    assert.equal(getDeviceUiSyncDiagnostics().awaitingReload, true);

    // 重复发射旧 r7：绝不可消费旧闭包 revision 重放
    binding.notifyUpdated();
    await waitMs(50);
    assert.equal(attempts.length, 1);

    // 发布 r8（携带另一端外部无关改动），触发第 1 次冲突重试
    const otherKey = toHostScopedParentKey("h1", "other");
    currentRevision = "r8";
    currentValues = {
      dismissedIssueKeysByKey: { [otherKey]: ["external-r8"] },
      blockedExpandedByKey: { [otherKey]: true },
    };
    binding.notifyUpdated();
    await waitMs(50);

    assert.equal(attempts.length, 2);
    assert.equal(attempts[1]!.rev, "r8");
    assert.deepEqual(attempts[1]!.values.dismissedIssueKeysByKey[otherKey], ["external-r8"]);
    assert.equal(attempts[1]!.values.dismissedIssueKeysByKey[toHostScopedParentKey("h1", "p01")]?.includes("local-patch"), true);
    assert.equal(attempts[1]!.values.blockedExpandedByKey[otherKey], true);
    assert.equal(reloadCalls, 2);
    assert.equal(getDeviceUiSyncDiagnostics().awaitingReload, true);

    // 发布 r9，触发第 2 次冲突重试并耗尽上限（最多 2 次冲突重试 -> 共 3 次 save）
    currentRevision = "r9";
    currentValues = {
      dismissedIssueKeysByKey: { [otherKey]: ["external-r9"] },
      blockedExpandedByKey: {},
    };
    binding.notifyUpdated();
    await waitMs(50);

    assert.equal(attempts.length, 3);
    assert.equal(attempts[2]!.rev, "r9");
    assert.equal(reloadCalls, 2);
    assert.equal(getDeviceUiSyncDiagnostics().paused, true);
    assert.equal(getDeviceUiSyncDiagnostics().retryCount, 2);

    // 耗尽后停在 r9 不死循环
    binding.notifyUpdated();
    await waitMs(300);
    assert.equal(attempts.length, 3);

    // 直到新版本 r10 到达或显式操作才唤醒恢复
    currentRevision = "r10";
    state.save = async (values, rev) => {
      attempts.push({ rev, values: structuredClone(values) });
      return true;
    };
    binding.notifyUpdated();
    await waitMs(300);
    assert.equal(attempts.length, 4);
    assert.equal(attempts[3]!.rev, "r10");
    assert.equal(getDeviceUiSyncDiagnostics().paused, false);
    binding.dispose();
  });

  await t.test("⑦ 卸载在途期间同设置域重挂共享模块单写队列（maxConcurrentSaves===1）及未在途卸载尽力 flush", async () => {
    resetSessionDockDeviceUiStoreForTest();
    mockPlatform.OS = "ios";

    let releaseFirstSave!: (ok: boolean) => void;
    let activeConcurrent = 0;
    let maxConcurrent = 0;
    const savedHistory: Array<{ rev: string; values: ReturnType<typeof normalizeDeviceUiPayload> }> = [];

    const state1: SettingsState<typeof SessionDockDeviceUiSchema> = {
      status: "ready",
      values: normalizeDeviceUiPayload({}),
      revision: "r7",
      saving: false,
      saveError: null,
      save: async (values, rev) => {
        activeConcurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, activeConcurrent);
        return new Promise<boolean>((resolve) => {
          releaseFirstSave = (ok) => {
            if (ok) {
              savedHistory.push({ rev, values: structuredClone(values) });
            }
            activeConcurrent -= 1;
            resolve(ok);
          };
        });
      },
      reset: async () => true,
      reload: async () => {},
    };

    const b1 = bindDeviceUiPersistenceEndpoint({ getState: () => state1 });
    dismissDeviceIssueKey("h1", "p01", "patch-1");
    await waitMs(280);
    assert.equal(getDeviceUiSyncDiagnostics().inFlightSave, true);

    // 卸载时仍在途：触发 flush 应置 pendingFlushAfterInFlight = true
    await b1.flush();
    b1.dispose();
    assert.equal(getDeviceUiSyncDiagnostics().pendingFlushAfterInFlight, true);

    // 同域重挂并增加第二补丁：必须共享同一在途队列，绝不并发第二个 save
    let rev2 = "r8";
    const state2: SettingsState<typeof SessionDockDeviceUiSchema> = {
      status: "ready",
      values: {
        dismissedIssueKeysByKey: { [toHostScopedParentKey("h1", "p01")]: ["patch-1"] },
        blockedExpandedByKey: {},
      },
      get revision() {
        return rev2;
      },
      saving: false,
      saveError: null,
      save: async (values, rev) => {
        activeConcurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, activeConcurrent);
        try {
          savedHistory.push({ rev, values: structuredClone(values) });
          rev2 = "r9";
          return true;
        } finally {
          activeConcurrent -= 1;
        }
      },
      reset: async () => true,
      reload: async () => {},
    };

    const b2 = bindDeviceUiPersistenceEndpoint({ getState: () => state2 });
    setDeviceBlockedExpanded("h1", "p01", true);
    assert.equal(maxConcurrent, 1);

    // 释放首次 save(r7) 并等待串行补写 r8
    releaseFirstSave(true);
    b2.notifyUpdated();
    await waitMs(60);

    assert.equal(maxConcurrent, 1);
    assert.equal(savedHistory.length, 2);
    assert.equal(savedHistory[0]!.rev, "r7");
    assert.equal(savedHistory[1]!.rev, "r8");
    assert.equal(savedHistory[1]!.values.blockedExpandedByKey[toHostScopedParentKey("h1", "p01")], true);
    assert.deepEqual(savedHistory[1]!.values.dismissedIssueKeysByKey[toHostScopedParentKey("h1", "p01")], ["patch-1"]);
    b2.dispose();

    // 未在途的单独卸载可尽力 flush 一次
    resetSessionDockDeviceUiStoreForTest();
    let unmountSaveCalls = 0;
    const state3: SettingsState<typeof SessionDockDeviceUiSchema> = {
      status: "ready",
      values: normalizeDeviceUiPayload({}),
      revision: "r1",
      saving: false,
      saveError: null,
      save: async () => {
        unmountSaveCalls += 1;
        return true;
      },
      reset: async () => true,
      reload: async () => {},
    };
    const b3 = bindDeviceUiPersistenceEndpoint({ getState: () => state3 });
    dismissDeviceIssueKey("h1", "p01", "before-unmount");
    b3.dispose();
    await waitMs(20);
    assert.equal(unmountSaveCalls, 1);
  });

  await t.test("⑧ hostId:parentAgentId 冒号碰撞编码、trim 一致性及多 Host/多设备隔离", async () => {
    resetSessionDockDeviceUiStoreForTest();
    mockPlatform.OS = "android";

    // 冒号碰撞测试：("a:b", "c") vs ("a", "b:c")
    const k1 = toHostScopedParentKey("a:b", "c");
    const k2 = toHostScopedParentKey("a", "b:c");
    assert.notEqual(k1, k2);
    assert.equal(k1, "a%3Ab:c");
    assert.equal(k2, "a:b%3Ac");

    // trim 一致性
    assert.equal(toHostScopedParentKey("  h1  ", "  p01 "), toHostScopedParentKey("h1", "p01"));

    // 多 Host 与双设备隔离
    const device1Storage: FakeDeviceStorage = {
      revisionCounter: 1,
      revision: "d1-r1",
      rawValues: {},
      saveCalls: 0,
      reloadCalls: 0,
      maxConcurrentSaves: 0,
      currentConcurrentSaves: 0,
    };
    const bD1 = bindDeviceUiPersistenceEndpoint({ getState: () => createFakeSettingsState(device1Storage) });
    dismissDeviceIssueKey("H1", "p01", "k-h1-p01");
    dismissDeviceIssueKey(" H1 ", " p01 ", "k-h1-p01-trim");
    dismissDeviceIssueKey("H1", "p02", "k-h1-p02");
    dismissDeviceIssueKey("H2", "p01", "k-h2-p01");

    assert.deepEqual(getDeviceDismissedIssueKeys("H1", "p01"), ["k-h1-p01", "k-h1-p01-trim"]);
    assert.deepEqual(getDeviceDismissedIssueKeys("H1", "p02"), ["k-h1-p02"]);
    assert.deepEqual(getDeviceDismissedIssueKeys("H2", "p01"), ["k-h2-p01"]);
    bD1.dispose();

    // 切到设备 D2（独立本地存储）不共享 D1 状态
    resetSessionDockDeviceUiStoreForTest();
    const device2Storage: FakeDeviceStorage = {
      revisionCounter: 1,
      revision: "d2-r1",
      rawValues: {},
      saveCalls: 0,
      reloadCalls: 0,
      maxConcurrentSaves: 0,
      currentConcurrentSaves: 0,
    };
    const bD2 = bindDeviceUiPersistenceEndpoint({ getState: () => createFakeSettingsState(device2Storage) });
    assert.deepEqual(getDeviceDismissedIssueKeys("H1", "p01"), []);
    bD2.dispose();
  });

  await t.test("⑨ 活跃高危全留 + 非活跃 16 上限 + 128 会话淘汰豁免含活跃高危会话 + 阻塞 64 LRU", async () => {
    resetSessionDockDeviceUiStoreForTest();
    mockPlatform.OS = "android";
    assert.equal(DEVICE_UI_DISMISSED_INACTIVE_LIMIT, 16);
    assert.equal(DEVICE_UI_DISMISSED_SESSIONS_LIMIT, 128);
    assert.equal(DEVICE_UI_BLOCKED_EXPANDED_LIMIT, 64);

    // 1) 单会话：17 个活跃高危键 + 17 个非活跃键同时存在 -> 活跃 17 全留，非活跃留最新 16
    const active17 = Array.from({ length: 17 }, (_, i) => `act-${i + 1}`);
    const inactive17 = Array.from({ length: 17 }, (_, i) => `inact-${i + 1}`);
    setSessionActiveHighIssueKeys("h1", "s-mix", active17);
    setDeviceDismissedIssueKeys("h1", "s-mix", [...inactive17, ...active17], {
      activeHighKeys: active17,
    });
    const retainedMix = getDeviceDismissedIssueKeys("h1", "s-mix");
    assert.equal(retainedMix.length, 33);
    assert.equal(retainedMix.includes("inact-1"), false);
    assert.equal(retainedMix.includes("inact-2"), true);
    for (const a of active17) {
      assert.equal(retainedMix.includes(a), true);
    }

    // 2) 跨会话 128 淘汰：先插旧 q001（含活跃高危），再插 128 个非活跃会话 s001..s128 -> q001 豁免，淘汰最旧非活跃 s001
    resetSessionDockDeviceUiStoreForTest();
    dismissDeviceIssueKey("h1", "q001", "q-active-1", { activeHighKeys: ["q-active-1"] });
    for (let i = 1; i <= 128; i += 1) {
      dismissDeviceIssueKey("h1", `s-${i}`, `old-${i}`);
    }
    const snapAfter129 = getDeviceUiSnapshot();
    const keysAfter129 = Object.keys(snapAfter129.dismissedIssueKeysByKey);
    assert.equal(keysAfter129.length, 128);
    assert.equal(Boolean(snapAfter129.dismissedIssueKeysByKey[toHostScopedParentKey("h1", "q001")]), true);
    assert.equal(Boolean(snapAfter129.dismissedIssueKeysByKey[toHostScopedParentKey("h1", "s-1")]), false);
    assert.equal(Boolean(snapAfter129.dismissedIssueKeysByKey[toHostScopedParentKey("h1", "s-2")]), true);

    // 3) 反例：全 129 个会话均为活跃高危会话 -> 全部豁免不被强砍到 128
    resetSessionDockDeviceUiStoreForTest();
    for (let i = 1; i <= 129; i += 1) {
      const activeKey = `hi-${i}`;
      dismissDeviceIssueKey("h1", `act-${i}`, activeKey, { activeHighKeys: [activeKey] });
    }
    assert.equal(Object.keys(getDeviceUiSnapshot().dismissedIssueKeysByKey).length, 129);
    // 直接验证纯裁剪函数也不强砍全活跃映射
    const prunedPure = pruneDismissedIssueKeysByKey(
      getDeviceUiSnapshot().dismissedIssueKeysByKey,
      new Map(
        Array.from({ length: 129 }, (_, idx) => [
          toHostScopedParentKey("h1", `act-${idx + 1}`),
          new Set([`hi-${idx + 1}`]),
        ]),
      ),
    );
    assert.equal(Object.keys(prunedPure).length, 129);

    // 4) blockedExpandedByKey：64 上限 LRU，复触刷新，收起即删
    resetSessionDockDeviceUiStoreForTest();
    for (let i = 1; i <= 64; i += 1) {
      setDeviceBlockedExpanded("h1", `b-${i}`, true);
    }
    // 重新展开最旧键 b-1 以刷新其至 LRU 最新位
    setDeviceBlockedExpanded("h1", "b-1", true);
    // 插入第 65 个键 b-65：应淘汰 b-2，保留 b-1 与 b-65
    setDeviceBlockedExpanded("h1", "b-65", true);
    const blockedKeys = Object.keys(getDeviceUiSnapshot().blockedExpandedByKey);
    assert.equal(blockedKeys.length, 64);
    assert.equal(getDeviceBlockedExpanded("h1", "b-1"), true);
    assert.equal(getDeviceBlockedExpanded("h1", "b-2"), false);
    assert.equal(getDeviceBlockedExpanded("h1", "b-65"), true);
    // 收起即删除键（不写 false）
    setDeviceBlockedExpanded("h1", "b-1", false);
    assert.equal(toHostScopedParentKey("h1", "b-1") in getDeviceUiSnapshot().blockedExpandedByKey, false);
  });

  await t.test("⑩ index.server.ts 零注册设备设置，且仅包含白名单两字段", async () => {
    const serverSrc = await fs.readFile(path.join(PLUGIN_ROOT, "index.server.ts"), "utf8");
    assert.equal(serverSrc.includes("sessionDockDeviceUiSettings"), false);
    assert.equal(serverSrc.includes("session-dock-device-ui"), false);
    assert.equal(serverSrc.includes("device-ui-settings"), false);

    assert.equal(sessionDockDeviceUiSettings.id, DEVICE_UI_SETTINGS_ID);
    assert.equal(sessionDockDeviceUiSettings.id, "session-dock-device-ui");
    assert.equal(sessionDockDeviceUiSettings.scope, "device");
    assert.equal(sessionDockDeviceUiSettings.version, 1);

    const parsed = sessionDockDeviceUiSettings.schema.parse({
      dismissedIssueKeysByKey: { a: ["k1"] },
      blockedExpandedByKey: { a: true },
      sheetExpanded: true,
      pendingArchiveTargets: ["c1"],
      secretToken: "nope",
    });
    assert.deepEqual(Object.keys(parsed).sort(), ["blockedExpandedByKey", "dismissedIssueKeysByKey"]);
  });

  await t.test("⑪ Web 端（Platform.OS === web）短路不挂载 useSettings，设备同步调用 0 次", async () => {
    resetSessionDockDeviceUiStoreForTest();
    mockPlatform.OS = "web";
    useSettingsCalls = 0;
    currentMockSettingsState = {
      status: "ready",
      values: { dismissedIssueKeysByKey: {}, blockedExpandedByKey: {} },
      revision: "web-should-never-read",
      saving: false,
      saveError: null,
      save: async () => {
        throw new Error("Web must never save device settings");
      },
      reset: async () => false,
      reload: async () => {},
    };

    const harness = new ReactSyncHarness();
    const out = harness.render(() => DeviceUiStoreSync());
    assert.equal(out, null);
    assert.equal(useSettingsCalls, 0);
    assert.equal(getDeviceUiSyncDiagnostics().activeEndpointCount, 0);
    harness.unmount();

    // 对照：Android 端真实挂载并调用 useSettings 1 次
    mockPlatform.OS = "android";
    const nativeHarness = new ReactSyncHarness();
    nativeHarness.render(() => DeviceUiStoreSync());
    assert.equal(useSettingsCalls, 1);
    assert.equal(getDeviceUiSyncDiagnostics().activeEndpointCount, 1);
    nativeHarness.unmount();
    assert.equal(getDeviceUiSyncDiagnostics().activeEndpointCount, 0);
  });

  await t.test("CR P1-2 回归: 卸载在途后以旧 r1 重挂，save(r1) 成功不回退偏好且不以 r1 续写，推 r2 后才续写", async () => {
    resetSessionDockDeviceUiStoreForTest();
    mockPlatform.OS = "ios";

    const attempts: Array<{ rev: string; values: ReturnType<typeof normalizeDeviceUiPayload> }> = [];
    let releaseFirstSave!: (ok: boolean) => void;
    const key = toHostScopedParentKey("h1", "p01");

    const stateA: SettingsState<typeof SessionDockDeviceUiSchema> = {
      status: "ready",
      values: {
        dismissedIssueKeysByKey: { [key]: ["init"] },
        blockedExpandedByKey: {},
      },
      revision: "r1",
      saving: false,
      saveError: null,
      save: async (values, rev) => {
        attempts.push({ rev, values: structuredClone(values) });
        return new Promise<boolean>((resolve) => {
          releaseFirstSave = resolve;
        });
      },
      reset: async () => true,
      reload: async () => {},
    };

    const bA = bindDeviceUiPersistenceEndpoint({ getState: () => stateA });
    dismissDeviceIssueKey("h1", "p01", "patch-a");
    await waitMs(280);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]!.rev, "r1");
    assert.equal(getDeviceUiSyncDiagnostics().inFlightSave, true);

    // A 在途期间卸载，B 仍持旧 r1 与旧 values 重挂并产生新补丁
    bA.dispose();
    let revB = "r1";
    let valuesB = {
      dismissedIssueKeysByKey: { [key]: ["init"] },
      blockedExpandedByKey: {},
    };
    const stateB: SettingsState<typeof SessionDockDeviceUiSchema> = {
      status: "ready",
      get values() {
        return valuesB;
      },
      get revision() {
        return revB;
      },
      saving: false,
      saveError: null,
      save: async (values, rev) => {
        attempts.push({ rev, values: structuredClone(values) });
        return true;
      },
      reset: async () => true,
      reload: async () => {},
    };

    const bB = bindDeviceUiPersistenceEndpoint({ getState: () => stateB });
    setDeviceBlockedExpanded("h1", "p01", true);

    // A 的 save(r1) 返回 true：偏好不得回退，且严禁用 B 持有的旧 r1 触发续写
    releaseFirstSave(true);
    bB.notifyUpdated();
    await bB.flush();
    await waitMs(300);

    assert.deepEqual(getDeviceDismissedIssueKeys("h1", "p01"), ["init", "patch-a"]);
    assert.equal(getDeviceBlockedExpanded("h1", "p01"), true);
    assert.equal(attempts.length, 1, "B 仍持旧 r1 时严禁发起第二次 save");

    // 宿主推送新版本 r2 后，才合并重放并写入 r2
    revB = "r2";
    valuesB = {
      dismissedIssueKeysByKey: { [key]: ["init", "patch-a"] },
      blockedExpandedByKey: {},
    };
    bB.notifyUpdated();
    await waitMs(50);

    assert.equal(attempts.length, 2);
    assert.equal(attempts[1]!.rev, "r2");
    assert.deepEqual(attempts[1]!.values.dismissedIssueKeysByKey[key], ["init", "patch-a"]);
    assert.equal(attempts[1]!.values.blockedExpandedByKey[key], true);
    bB.dispose();
  });

  await t.test("Plan A 项 2 回归: save(r1) 成功后遇瞬时 error 再恢复旧 r1，不清除 awaitingPostSaveRevision，不回退偏好也不以 r1 续写，待 r2 到达才续写", async () => {
    resetSessionDockDeviceUiStoreForTest();
    mockPlatform.OS = "ios";

    const attempts: Array<{ rev: string; values: ReturnType<typeof normalizeDeviceUiPayload> }> = [];
    let releaseFirstSave!: (ok: boolean) => void;
    const key = toHostScopedParentKey("h1", "p01");

    const stateA: SettingsState<typeof SessionDockDeviceUiSchema> = {
      status: "ready",
      values: {
        dismissedIssueKeysByKey: { [key]: ["init"] },
        blockedExpandedByKey: {},
      },
      revision: "r1",
      saving: false,
      saveError: null,
      save: async (values, rev) => {
        attempts.push({ rev, values: structuredClone(values) });
        return new Promise<boolean>((resolve) => {
          releaseFirstSave = resolve;
        });
      },
      reset: async () => true,
      reload: async () => {},
    };

    const bA = bindDeviceUiPersistenceEndpoint({ getState: () => stateA });
    dismissDeviceIssueKey("h1", "p01", "patch-a");
    await waitMs(280);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]!.rev, "r1");

    // 卸载 A 并以仍持旧 r1 的 B 重挂
    bA.dispose();
    let statusB: "ready" | "error" = "ready";
    let revB = "r1";
    let valuesB = {
      dismissedIssueKeysByKey: { [key]: ["init"] },
      blockedExpandedByKey: {},
    };
    const stateB: SettingsState<typeof SessionDockDeviceUiSchema> = {
      get status() {
        return statusB;
      },
      get values() {
        return valuesB;
      },
      get revision() {
        return revB;
      },
      saving: false,
      saveError: null,
      save: async (values, rev) => {
        attempts.push({ rev, values: structuredClone(values) });
        return true;
      },
      reset: async () => true,
      reload: async () => {},
    } as SettingsState<typeof SessionDockDeviceUiSchema>;

    const bB = bindDeviceUiPersistenceEndpoint({ getState: () => stateB });
    // save(r1) 返回成功，B 仍持旧 r1，等待异步在途写盘收尾进入 awaitingPostSaveRevision = "r1"
    releaseFirstSave(true);
    await waitMs(20);
    assert.equal(getDeviceUiSyncDiagnostics().inFlightSave, false);

    // 期间注入一次瞬时 error，不得清除 awaitingPostSaveRevision
    statusB = "error";
    bB.notifyUpdated();
    assert.equal(getDeviceUiSyncDiagnostics().errorGuard, true);

    // 恢复 ready 但仍持旧 r1，且产生新本地变更：偏好不回退且不以 r1 触发保存
    statusB = "ready";
    bB.notifyUpdated();
    setDeviceBlockedExpanded("h1", "p01", true);
    await waitMs(300);

    assert.deepEqual(getDeviceDismissedIssueKeys("h1", "p01"), ["init", "patch-a"]);
    assert.equal(getDeviceBlockedExpanded("h1", "p01"), true);
    assert.equal(attempts.length, 1, "瞬时 error 恢复旧 r1 后不得回退偏好或触发 r1 续写");

    // 待新版本 r2 到达后才解除 awaitingPostSaveRevision 并续写
    revB = "r2";
    valuesB = {
      dismissedIssueKeysByKey: { [key]: ["init", "patch-a"] },
      blockedExpandedByKey: {},
    };
    bB.notifyUpdated();
    await waitMs(50);

    assert.equal(attempts.length, 2);
    assert.equal(attempts[1]!.rev, "r2");
    assert.deepEqual(attempts[1]!.values.dismissedIssueKeysByKey[key], ["init", "patch-a"]);
    assert.equal(attempts[1]!.values.blockedExpandedByKey[key], true);
    bB.dispose();
  });
});
