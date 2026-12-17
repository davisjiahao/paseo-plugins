// 引入 Node 严格断言库，用于校验客户端阈值同步状态机与守卫逻辑；业务背景：T02 TDD 测试；影响范围：仅测试文件。
import assert from "node:assert/strict";
// 引入 Node 文件系统与路径工具，用于静态校验 client 目录零 Node/服务端依赖红线；业务背景：防止客户端打包引入 Node API；影响范围：仅测试文件。
import fs from "node:fs";
// 引入 Node 模块加载器与 createRequire，用于在 P1-S7 真实组件重挂回归中隔离桩化宿主 hooks/UI 原语；业务背景：验证实际 SettingsScreen 卸载重挂行为；影响范围：仅测试文件。
import Module, { createRequire } from "node:module";
// 引入路径模块定位 client 源码目录；业务背景：静态依赖审计；影响范围：仅测试文件。
import path from "node:path";
// 引入 Node 原生测试框架，与同仓既有单测保持一致；业务背景：统一 npm test 入口；影响范围：仅测试文件。
import { describe, it } from "node:test";
// 引入插件共享 RPC 契约对象，供 SettingsScreen 重挂回归识别快照查询 RPC；业务背景：P1-S7 组件重挂校验；影响范围：仅测试文件。
import { getThresholdSnapshotRpc } from "../shared/rpc";
// 引入插件默认配置构造完整测试夹具；业务背景：构造真实 ContextHandoffSettings 传参；影响范围：仅测试文件。
import { DEFAULT_SETTINGS, type ContextHandoffSettings } from "../shared/settings";
// 引入客户端纯状态机与异步守卫编排模块（待按 TDD 实现）；业务背景：覆盖 TC-CHTS-03/04/06/19..26/28 及 P1-S4~S7；影响范围：client/threshold-sync-state.ts。
import {
  buildPlainTextGroupPatch,
  buildThresholdPatch,
  // 引入非阈值字段选择性同步纯函数用于验证混合编辑双顺序隔离（P1-S7）；影响范围：仅测试文件。
  computeSelectiveNonThresholdSync,
  createInitialThresholdSyncRefs,
  DRIFT_BANNER_TEXT,
  executeLoadThresholdSnapshot,
  executeSaveThresholdGroup,
  extractNonThresholdDrafts,
  formatEnvFilePathText,
  formatGroupSourceText,
  formatThresholdSourceLabel,
  markGroupInputEdited,
  parseStrictThresholdTokens,
  PROCESS_BOUNDARY_NOTES,
  type GroupThresholdInputs,
  // 引入非阈值草稿与输入框版本号类型，在混合编辑测试中模拟屏幕非受控输入模型；影响范围：仅测试文件。
  type NonThresholdDraftKey,
  type NonThresholdDrafts,
  type NonThresholdInputRevisions,
  type ThresholdSnapshot,
  type ThresholdSnapshotViewState,
  validateThresholdPair,
} from "../client/threshold-sync-state";

// 定义可控延迟 Promise 辅助函数，用于确定性编排异步竞态屏障；业务背景：替代 sleep 精确控制并发回包顺序；影响范围：仅测试文件。
function createDeferred<T>() {
  // 保存 resolve 回调以便测试手动放行；影响范围：createDeferred。
  let resolve!: (value: T | PromiseLike<T>) => void;
  // 保存 reject 回调以便测试手动注入异常；影响范围：createDeferred。
  let reject!: (reason?: unknown) => void;
  // 构造外部可控的 Promise 实例；影响范围：createDeferred。
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // 返回 Promise 与控制句柄；影响范围：createDeferred。
  return { promise, resolve, reject };
}

// 构造符合 DATA-01 结构的默认测试快照；业务背景：统一各测试用例基准快照；影响范围：仅测试文件。
function makeSnapshot(overrides?: Partial<ThresholdSnapshot>): ThresholdSnapshot {
  return {
    // 默认使用临时测试路径；影响范围：快照路径断言。
    envFilePath: "/tmp/mock-paseo/context-thresholds.env",
    // 默认主分组呈混合来源且存在漂移；影响范围：主分组快照。
    main: {
      handoffTokens: 320_000,
      compactTokens: 360_000,
      handoffSource: "process.env",
      compactSource: "env-file",
      hasDrift: true,
    },
    // 默认子分组无漂移且含混合来源；影响范围：子分组快照。
    sub: {
      handoffTokens: 260_000,
      compactTokens: 310_000,
      handoffSource: "env-file",
      compactSource: "process.env",
      hasDrift: false,
    },
    // 合并用例自定义覆盖；影响范围：快照变体。
    ...overrides,
  };
}

// 构造测试用状态容器与间谍记录器，完整追踪 UI 写入、toast 与 RPC/settings 调用；业务背景：验证防 stale write 与卸载守卫；影响范围：仅测试文件。
function createHarness(initialSettings?: Partial<ContextHandoffSettings>, initialRevision = "r1") {
  // 维护内存中的 refs 守卫集合；影响范围：操作序号与互斥锁测试。
  const refs = createInitialThresholdSyncRefs();
  // 维护模拟的 React 快照视图状态；影响范围：loading/error/snapshot 断言。
  let snapshotView: ThresholdSnapshotViewState = {
    loading: false,
    error: null,
    snapshot: null,
  };
  // 维护模拟的非受控基线输入值；影响范围：inputRevision 驱动校验。
  const baseInputs: Record<"main" | "sub", GroupThresholdInputs> = {
    main: { handoff: "", compact: "" },
    sub: { handoff: "", compact: "" },
  };
  // 维护模拟的输入框当前草稿值；影响范围：用户输入与保存提交校验。
  const drafts: Record<"main" | "sub", GroupThresholdInputs> = {
    main: { handoff: "", compact: "" },
    sub: { handoff: "", compact: "" },
  };
  // 维护主/子分组输入框重绘版本号；影响范围：key 刷新断言。
  const inputRevisions = { main: 0, sub: 0 };
  // 维护当前保存中分组 React 状态；影响范围：按钮 disabled 断言。
  let savingGroup: "main" | "sub" | null = null;
  // 记录卸载后是否发生任何禁止的 UI 状态写入或 toast；影响范围：TC-CHTS-25 卸载门禁。
  const uiWritesAfterUnmount: string[] = [];
  // 记录所有 toast 调用历史；影响范围：success/warning/error 分支断言。
  const toasts: Array<{ kind: "show" | "error"; message: string; variant?: string }> = [];
  // 维护宿主配置文档与 revision（允许置为 null 以模拟 loading/error/invalid 瞬态）；影响范围：settings.save/reload 与 P1-S5 断言。
  let currentSettings: { values: ContextHandoffSettings; revision: string } | null = {
    values: { ...DEFAULT_SETTINGS, ...initialSettings },
    revision: initialRevision,
  };
  // 记录当前保存错误文案；影响范围：save 返回 false 时的错误提示。
  let saveError: string | null = null;

  // 定义检查并记录卸载后误写入的辅助函数；影响范围：harness 内部断言。
  const recordUiWrite = (action: string) => {
    if (refs.unmountedRef.current) {
      uiWritesAfterUnmount.push(action);
    }
  };

  // 返回测试夹具全部句柄与回调；影响范围：测试用例调用。
  return {
    refs,
    getSnapshotView: () => snapshotView,
    getBaseInputs: () => baseInputs,
    getDrafts: () => drafts,
    getInputRevisions: () => inputRevisions,
    getSavingGroup: () => savingGroup,
    getUiWritesAfterUnmount: () => uiWritesAfterUnmount,
    getToasts: () => toasts,
    // 读取当前宿主就绪设置文档（null 代表非 ready 瞬态）；影响范围：P1-S5 测试。
    getCurrentSettings: () => currentSettings,
    // 更新宿主就绪设置文档或置为 null 模拟失去 ready 状态；影响范围：P1-S5 测试。
    setCurrentSettings: (values: ContextHandoffSettings, revision: string) => {
      currentSettings = { values, revision };
    },
    // 将当前宿主设置设为非 ready（null）；影响范围：P1-S5 变体断言。
    clearCurrentSettings: () => {
      currentSettings = null;
    },
    setSaveError: (msg: string | null) => {
      saveError = msg;
    },
    getSaveErrorMessage: () => saveError,
    // 模拟用户在指定组字段输入新文本；影响范围：editVersion 与 dirty 标记。
    typeInput: (group: "main" | "sub", field: "handoff" | "compact", text: string) => {
      drafts[group][field] = text;
      markGroupInputEdited(refs, group);
    },
    // 构造传给 executeLoadThresholdSnapshot 的 UI 写入回调；影响范围：快照加载测试。
    loadCallbacks: {
      setSnapshotView: (
        updater:
          | ThresholdSnapshotViewState
          | ((prev: ThresholdSnapshotViewState) => ThresholdSnapshotViewState),
      ) => {
        recordUiWrite("setSnapshotView");
        snapshotView = typeof updater === "function" ? updater(snapshotView) : updater;
      },
      applyGroupSnapshotValues: (group: "main" | "sub", handoffTokens: number, compactTokens: number) => {
        recordUiWrite(`applyGroupSnapshotValues:${group}`);
        const next = { handoff: String(handoffTokens), compact: String(compactTokens) };
        baseInputs[group] = next;
        drafts[group] = { ...next };
        inputRevisions[group] += 1;
      },
    },
    // 构造传给 executeSaveThresholdGroup 的 UI 写入回调；影响范围：保存编排测试。
    saveCallbacks: {
      setSavingGroup: (group: "main" | "sub" | null) => {
        recordUiWrite(`setSavingGroup:${String(group)}`);
        savingGroup = group;
      },
      // 提供实时快照视图读取器，供反向时序对齐最新权威快照（P1-S6）；影响范围：executeSaveThresholdGroup。
      getSnapshotView: () => snapshotView,
      // 提供快照视图写入器，供保存接管首次快照终态与失败恢复重试入口（P1-S4）；影响范围：executeSaveThresholdGroup。
      setSnapshotView: (
        updater:
          | ThresholdSnapshotViewState
          | ((prev: ThresholdSnapshotViewState) => ThresholdSnapshotViewState),
      ) => {
        recordUiWrite("setSnapshotView");
        snapshotView = typeof updater === "function" ? updater(snapshotView) : updater;
      },
      applyGroupSavedValues: (group: "main" | "sub", handoffTokens: number, compactTokens: number) => {
        recordUiWrite(`applyGroupSavedValues:${group}`);
        const next = { handoff: String(handoffTokens), compact: String(compactTokens) };
        baseInputs[group] = next;
        drafts[group] = { ...next };
        inputRevisions[group] += 1;
      },
    },
    // 模拟 Paseo toast 对象并记录调用；影响范围：toast 分支断言。
    toast: {
      show: (message: string, options?: { variant?: "default" | "info" | "success" | "warning" | "error" }) => {
        recordUiWrite(`toast.show:${options?.variant ?? "default"}`);
        toasts.push({
          kind: "show",
          message,
          ...(options?.variant ? { variant: options.variant } : {}),
        });
      },
      error: (message: string) => {
        recordUiWrite("toast.error");
        toasts.push({ kind: "error", message, variant: "error" });
      },
    },
  };
}

describe("client threshold sync validation and formatting", () => {
  it("TC-CHTS-04 & TC-CHTS-06: strictly validates integer tokens, 10-digit cap, endpoints, and handoff < compact", () => {
    // 校验非法的边界外、小数、负数、超 10 位及含分隔符文本均返回 null；影响范围：parseStrictThresholdTokens。
    for (const invalid of ["", "   ", "9999", "10000001", "20000.5", "-1", "12345678901", "300,000", "300_000", "1e5", "abc"]) {
      assert.equal(parseStrictThresholdTokens(invalid), null, `expected invalid token for ${JSON.stringify(invalid)}`);
    }

    // 校验合法闭区间端点与前后空白裁剪；影响范围：parseStrictThresholdTokens。
    assert.equal(parseStrictThresholdTokens("10000"), 10_000);
    assert.equal(parseStrictThresholdTokens(" 10000000 "), 10_000_000);

    // 校验相同或倒挂的阈值对一律阻断；影响范围：validateThresholdPair。
    assert.equal(validateThresholdPair("350000", "350000").ok, false);
    assert.equal(validateThresholdPair("350001", "350000").ok, false);

    // 校验合法端点 (10000, 10000000) 通过验证；影响范围：TC-CHTS-06。
    const valid = validateThresholdPair("10000", "10000000");
    assert.deepEqual(valid, { ok: true, handoffTokens: 10_000, compactTokens: 10_000_000 });
  });

  it("TC-CHTS-03 & TC-CHTS-28: formats single/mixed sources, env path, drift banner, and 4 process boundary notes", () => {
    // 校验三种来源枚举中文标签映射；影响范围：formatThresholdSourceLabel。
    assert.equal(formatThresholdSourceLabel("process.env"), "process.env");
    assert.equal(formatThresholdSourceLabel("env-file"), ".env 文件");
    assert.equal(formatThresholdSourceLabel("plugin-settings"), "插件设置");

    // 校验同源展示单标签，混合来源逐项展示；影响范围：formatGroupSourceText。
    assert.equal(
      formatGroupSourceText({
        handoffTokens: 300_000,
        compactTokens: 350_000,
        handoffSource: "plugin-settings",
        compactSource: "plugin-settings",
        hasDrift: false,
      }),
      "当前生效来源：插件设置",
    );
    assert.equal(
      formatGroupSourceText({
        handoffTokens: 320_000,
        compactTokens: 360_000,
        handoffSource: "process.env",
        compactSource: "env-file",
        hasDrift: true,
      }),
      "当前生效来源：Handoff: process.env · Compact: .env 文件",
    );

    // 校验路径空值回退为「已禁用」；影响范围：formatEnvFilePathText。
    assert.equal(formatEnvFilePathText(null), "已禁用");
    assert.equal(formatEnvFilePathText("/tmp/a.env"), "/tmp/a.env");

    // 校验漂移横幅提示明确提到 process.env、.env 与保存统一；影响范围：DRIFT_BANNER_TEXT。
    assert.match(DRIFT_BANNER_TEXT, /process\.env/);
    assert.match(DRIFT_BANNER_TEXT, /\.env/);

    // 校验精确 4 类进程边界说明文案；影响范围：TC-CHTS-28。
    assert.equal(PROCESS_BOUNDARY_NOTES.length, 4);
    assert.match(PROCESS_BOUNDARY_NOTES[0], /当前 Daemon.*handoff-engine.*立即生效/);
    assert.match(PROCESS_BOUNDARY_NOTES[1], /launchctl|更新后/);
    assert.match(PROCESS_BOUNDARY_NOTES[2], /存量.*旧.*AGENT_CTX_\*/);
    assert.match(PROCESS_BOUNDARY_NOTES[3], /未设.*环境变量.*回退.*\.env/);
  });

  it("enforces zero Node/server imports in client modules", () => {
    // 读取 client 下全部新增/修改源码验证零 node: 或 server/ 依赖；影响范围：客户端打包边界。
    const clientDir = path.resolve(import.meta.dirname, "../client");
    for (const file of ["threshold-sync-state.ts", "settings-screen.tsx"]) {
      const content = fs.readFileSync(path.join(clientDir, file), "utf8");
      assert.equal(/["']node:/.test(content), false, `${file} must not import node:* modules`);
      assert.equal(/["']\.\.\/server\//.test(content), false, `${file} must not import server/* modules`);
    }
  });
});

describe("client threshold snapshot loading and race guards", () => {
  it("TC-CHTS-03: shows failure state on initial RPC error without faking storedSettings and recovers on retry", async () => {
    // 初始化包含自定义存储阈值的测试夹具，确认失败态不把存储值伪装为快照；影响范围：TC-CHTS-03。
    const harness = createHarness({ mainHandoffTokens: 400_000, mainCompactTokens: 450_000 });
    let calls = 0;
    const expectedSnapshot = makeSnapshot();

    // 首次快照 RPC 抛出异常；影响范围：首次加载失败态断言。
    await executeLoadThresholdSnapshot({
      refs: harness.refs,
      getSnapshotRpc: async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error("Daemon 通信超时");
        }
        return expectedSnapshot;
      },
      ...harness.loadCallbacks,
    });

    // 验证首次失败后 snapshot 仍为 null、存在明确错误且输入框未填入存储阈值；影响范围：TC-CHTS-03。
    assert.equal(harness.getSnapshotView().loading, false);
    assert.equal(harness.getSnapshotView().snapshot, null);
    assert.equal(harness.getSnapshotView().error, "Daemon 通信超时");
    assert.deepEqual(harness.getBaseInputs().main, { handoff: "", compact: "" });
    assert.deepEqual(harness.getInputRevisions(), { main: 0, sub: 0 });

    // 点击重试按钮重新拉取快照；影响范围：恢复权威快照断言。
    await executeLoadThresholdSnapshot({
      refs: harness.refs,
      getSnapshotRpc: async () => expectedSnapshot,
      ...harness.loadCallbacks,
    });

    // 验证重试成功后恢复真实权威快照与输入框版本刷新；影响范围：TC-CHTS-03。
    assert.equal(harness.getSnapshotView().loading, false);
    assert.equal(harness.getSnapshotView().error, null);
    assert.deepEqual(harness.getSnapshotView().snapshot, expectedSnapshot);
    assert.deepEqual(harness.getBaseInputs().main, { handoff: "320000", compact: "360000" });
    assert.deepEqual(harness.getBaseInputs().sub, { handoff: "260000", compact: "310000" });
    assert.deepEqual(harness.getInputRevisions(), { main: 1, sub: 1 });
  });

  it("TC-CHTS-24 (1): ignores stale snapshot response A when newer snapshot B returns first", async () => {
    // 构造并发读快照屏障 A 与 B；影响范围：operationId 正向时序。
    const harness = createHarness();
    const snapA = makeSnapshot({
      main: { handoffTokens: 301_000, compactTokens: 351_000, handoffSource: "env-file", compactSource: "env-file", hasDrift: false },
    });
    const snapB = makeSnapshot({
      main: { handoffTokens: 325_000, compactTokens: 375_000, handoffSource: "process.env", compactSource: "process.env", hasDrift: false },
    });
    const deferA = createDeferred<ThresholdSnapshot>();
    const deferB = createDeferred<ThresholdSnapshot>();

    // 先触发请求 A，再触发请求 B；影响范围：递增 operationIdRef。
    const loadA = executeLoadThresholdSnapshot({
      refs: harness.refs,
      getSnapshotRpc: () => deferA.promise,
      ...harness.loadCallbacks,
    });
    const loadB = executeLoadThresholdSnapshot({
      refs: harness.refs,
      getSnapshotRpc: () => deferB.promise,
      ...harness.loadCallbacks,
    });

    // 让较新的 B 先返回，再让较旧的 A 返回；影响范围：stale read 拦截断言。
    deferB.resolve(snapB);
    await loadB;
    deferA.resolve(snapA);
    await loadA;

    // 验证界面权威快照与输入值始终保留 B；影响范围：TC-CHTS-24。
    assert.deepEqual(harness.getSnapshotView().snapshot, snapB);
    assert.deepEqual(harness.getBaseInputs().main, { handoff: "325000", compact: "375000" });
    assert.equal(harness.getInputRevisions().main, 1);
  });

  it("TC-CHTS-25 (1): preserves dirty main draft while updating clean sub and metadata when pending snapshot resolves", async () => {
    // 构造挂起的初始快照读取；影响范围：编辑中防覆盖守卫。
    const harness = createHarness();
    const deferSnap = createDeferred<ThresholdSnapshot>();
    const snap = makeSnapshot();

    // 发起快照读取；影响范围：pending 状态。
    const loadPromise = executeLoadThresholdSnapshot({
      refs: harness.refs,
      getSnapshotRpc: () => deferSnap.promise,
      ...harness.loadCallbacks,
    });

    // 在快照未返回前编辑主分组草稿；影响范围：dirtyGroupsRef.main = true。
    harness.typeInput("main", "handoff", "333000");
    harness.typeInput("main", "compact", "383000");

    // 放行快照；影响范围：脏组隔离校验。
    deferSnap.resolve(snap);
    await loadPromise;

    // 主分组草稿与 inputRevision 保持不变，子分组与权威快照元数据正常更新；影响范围：TC-CHTS-25。
    assert.deepEqual(harness.getSnapshotView().snapshot, snap);
    assert.deepEqual(harness.getDrafts().main, { handoff: "333000", compact: "383000" });
    assert.equal(harness.getInputRevisions().main, 0);
    assert.deepEqual(harness.getBaseInputs().sub, { handoff: "260000", compact: "310000" });
    assert.equal(harness.getInputRevisions().sub, 1);
  });
});

describe("client threshold save orchestration, decoupling, and error priority", () => {
  it("TC-CHTS-04 & TC-CHTS-19: blocks invalid input locally and blocks settings.save on env-file failure", async () => {
    // 测试前端强校验零副作用拦截；影响范围：TC-CHTS-04。
    const harness = createHarness();
    let rpcCalls = 0;
    let saveCalls = 0;
    harness.typeInput("main", "handoff", "350000");
    harness.typeInput("main", "compact", "350000");

    await executeSaveThresholdGroup({
      group: "main",
      handoffRaw: harness.getDrafts().main.handoff,
      compactRaw: harness.getDrafts().main.compact,
      refs: harness.refs,
      getLatestSettings: () => harness.getCurrentSettings(),
      getSaveErrorMessage: harness.getSaveErrorMessage,
      settingsApi: {
        save: async () => {
          saveCalls += 1;
          return true;
        },
        reload: async () => {},
      },
      saveGroupRpc: async () => {
        rpcCalls += 1;
        return { ok: true, launchctlSynced: true, snapshot: makeSnapshot() };
      },
      toast: harness.toast,
      ...harness.saveCallbacks,
    });

    assert.equal(rpcCalls, 0);
    assert.equal(saveCalls, 0);
    assert.equal(harness.getToasts().length, 1);
    assert.equal(harness.getToasts()[0].kind, "error");
    assert.equal(harness.refs.savingGroupRef.current, null);

    // 修改为合法值后模拟服务端 env-file 写失败，再撤除故障重试成功；影响范围：TC-CHTS-19。
    harness.typeInput("main", "handoff", "330000");
    harness.typeInput("main", "compact", "380000");
    let failEnv = true;
    const savedPayloads: Array<{ values: ContextHandoffSettings; revision: string }> = [];

    await executeSaveThresholdGroup({
      group: "main",
      handoffRaw: harness.getDrafts().main.handoff,
      compactRaw: harness.getDrafts().main.compact,
      refs: harness.refs,
      getLatestSettings: () => harness.getCurrentSettings(),
      getSaveErrorMessage: harness.getSaveErrorMessage,
      settingsApi: {
        save: async (values, revision) => {
          savedPayloads.push({ values, revision });
          return true;
        },
        reload: async () => {},
      },
      saveGroupRpc: async () => {
        if (failEnv) {
          return { ok: false, stage: "env-file", error: "写入失败：目标权限拒绝 (EACCES)" };
        }
        return {
          ok: true,
          launchctlSynced: true,
          snapshot: makeSnapshot({
            main: { handoffTokens: 330_000, compactTokens: 380_000, handoffSource: "process.env", compactSource: "process.env", hasDrift: false },
          }),
        };
      },
      toast: harness.toast,
      ...harness.saveCallbacks,
    });

    // 失败时阻断 settings.save、保留草稿与 dirty 并释放保存锁；影响范围：TC-CHTS-19。
    assert.equal(savedPayloads.length, 0);
    assert.equal(harness.refs.dirtyGroupsRef.current.main, true);
    assert.equal(harness.refs.savingGroupRef.current, null);
    assert.equal(harness.getSavingGroup(), null);
    assert.match(harness.getToasts()[1].message, /EACCES/);

    // 撤除故障后同页重试成功，且 settings.save 收到完整文档仅含主组 2 个阈值变动；影响范围：TC-CHTS-19/21。
    failEnv = false;
    await executeSaveThresholdGroup({
      group: "main",
      handoffRaw: harness.getDrafts().main.handoff,
      compactRaw: harness.getDrafts().main.compact,
      refs: harness.refs,
      getLatestSettings: () => harness.getCurrentSettings(),
      getSaveErrorMessage: harness.getSaveErrorMessage,
      settingsApi: {
        save: async (values, revision) => {
          savedPayloads.push({ values, revision });
          return true;
        },
        reload: async () => {},
      },
      saveGroupRpc: async () => ({
        ok: true,
        launchctlSynced: true,
        snapshot: makeSnapshot({
          main: { handoffTokens: 330_000, compactTokens: 380_000, handoffSource: "process.env", compactSource: "process.env", hasDrift: false },
        }),
      }),
      toast: harness.toast,
      ...harness.saveCallbacks,
    });

    assert.equal(savedPayloads.length, 1);
    assert.equal(savedPayloads[0].revision, "r1");
    assert.equal(savedPayloads[0].values.mainHandoffTokens, 330_000);
    assert.equal(savedPayloads[0].values.mainCompactTokens, 380_000);
    assert.equal(savedPayloads[0].values.mainHandoffModeId, DEFAULT_SETTINGS.mainHandoffModeId);
    assert.equal(harness.refs.dirtyGroupsRef.current.main, false);
    assert.equal(harness.getToasts()[2].variant, "success");
  });

  it("TC-CHTS-20 & TC-CHTS-22: treats settings.save returning false as error priority over launchctlSynced true/false and calls reload", async () => {
    // 分别覆盖 launchctlSynced=true 与 launchctlSynced=false 下 settings.save 返回 false 的情况；影响范围：TC-CHTS-22。
    for (const launchctlSynced of [true, false]) {
      const harness = createHarness();
      harness.typeInput("sub", "handoff", "270000");
      harness.typeInput("sub", "compact", "320000");
      harness.setSaveError("配置版本冲突");
      let reloadCount = 0;

      await executeSaveThresholdGroup({
        group: "sub",
        handoffRaw: harness.getDrafts().sub.handoff,
        compactRaw: harness.getDrafts().sub.compact,
        refs: harness.refs,
        getLatestSettings: () => harness.getCurrentSettings(),
        getSaveErrorMessage: harness.getSaveErrorMessage,
        settingsApi: {
          save: async () => false,
          reload: async () => {
            reloadCount += 1;
            const prev = harness.getCurrentSettings();
            if (prev) {
              harness.setCurrentSettings(prev.values, "r2");
            }
          },
        },
        saveGroupRpc: async () => ({
          ok: true,
          launchctlSynced,
          ...(launchctlSynced ? {} : { launchctlWarning: "launchctl 同步超时 (ETIMEDOUT)" }),
          snapshot: makeSnapshot(),
        }),
        toast: harness.toast,
        ...harness.saveCallbacks,
      });

      // error 高于 warning：仅弹一次 error toast，绝不弹 warning/success，触发 reload 且保留草稿与 dirty；影响范围：TC-CHTS-20/22。
      assert.equal(reloadCount, 1);
      assert.equal(harness.getCurrentSettings()?.revision, "r2");
      assert.equal(harness.getToasts().length, 1);
      assert.equal(harness.getToasts()[0].kind, "error");
      assert.equal(harness.refs.dirtyGroupsRef.current.sub, true);
      assert.deepEqual(harness.getDrafts().sub, { handoff: "270000", compact: "320000" });
      assert.equal(harness.refs.savingGroupRef.current, null);
    }

    // 补充验证 launchctlSynced=false 且 settings.save 返回 true 时弹 warning toast 并携带告警；影响范围：TC-CHTS-20。
    const warnHarness = createHarness();
    warnHarness.typeInput("sub", "handoff", "270000");
    warnHarness.typeInput("sub", "compact", "320000");
    await executeSaveThresholdGroup({
      group: "sub",
      handoffRaw: warnHarness.getDrafts().sub.handoff,
      compactRaw: warnHarness.getDrafts().sub.compact,
      refs: warnHarness.refs,
      getLatestSettings: () => warnHarness.getCurrentSettings(),
      getSaveErrorMessage: warnHarness.getSaveErrorMessage,
      settingsApi: {
        save: async () => true,
        reload: async () => {},
      },
      saveGroupRpc: async () => ({
        ok: true,
        launchctlSynced: false,
        launchctlWarning: "launchctl 同步失败 (exit 1)",
        snapshot: makeSnapshot({
          sub: { handoffTokens: 270_000, compactTokens: 320_000, handoffSource: "process.env", compactSource: "process.env", hasDrift: false },
        }),
      }),
      toast: warnHarness.toast,
      ...warnHarness.saveCallbacks,
    });
    assert.equal(warnHarness.getToasts().length, 1);
    assert.equal(warnHarness.getToasts()[0].variant, "warning");
    assert.match(warnHarness.getToasts()[0].message, /launchctl 同步失败 \(exit 1\)/);
  });

  it("TC-CHTS-24 (2): aligns inputs, dirty, inputRevision, and metadata with newer snapshot B on reverse ordering (P1-S6)", async () => {
    // 场景 1：保存 A 等待 settings.save 期间读快照 B 先返回并落地，随后 A 完成；影响范围：TC-CHTS-24 (2) / P1-S6。
    const harness = createHarness();
    // 模拟用户在主分组输入拟保存的阈值 330000 / 380000（此时 dirty.main=true）；影响范围：反向时序前提。
    harness.typeInput("main", "handoff", "330000");
    harness.typeInput("main", "compact", "380000");

    // 构造可控屏障阻断保存 A 的 settings.save 返回时机；影响范围：并发交错构造。
    const saveADefer = createDeferred<boolean>();
    // 构造保存 A 返回的旧快照（main=330000/380000）；影响范围：禁止用 A 覆盖 B。
    const snapFromSaveA = makeSnapshot({
      main: { handoffTokens: 330_000, compactTokens: 380_000, handoffSource: "process.env", compactSource: "process.env", hasDrift: false },
    });
    // 构造更新后的权威读快照 B（main=345000/395000 且带漂移）；影响范围：最终对齐目标。
    const newerSnapB = makeSnapshot({
      main: { handoffTokens: 345_000, compactTokens: 395_000, handoffSource: "process.env", compactSource: "env-file", hasDrift: true },
    });

    // 发起保存 A，进入挂起态；影响范围：capturedOpId = 1。
    const saveAPromise = executeSaveThresholdGroup({
      group: "main",
      handoffRaw: harness.getDrafts().main.handoff,
      compactRaw: harness.getDrafts().main.compact,
      refs: harness.refs,
      getLatestSettings: () => harness.getCurrentSettings(),
      getSaveErrorMessage: harness.getSaveErrorMessage,
      settingsApi: {
        // 挂起 settings.save 直至手动放行；影响范围：制造反向完成顺序。
        save: () => saveADefer.promise,
        // 提供空 reload 占位符；影响范围：接口约束。
        reload: async () => {},
      },
      saveGroupRpc: async () => ({
        // 模拟服务端 .env 与进程环境写成功并返回快照 A；影响范围：RPC 正常响应。
        ok: true,
        // 模拟 launchctl 同步成功；影响范围：toast 类型。
        launchctlSynced: true,
        // 携带旧快照 A；影响范围：检验不被误写回界面。
        snapshot: snapFromSaveA,
      }),
      toast: harness.toast,
      ...harness.saveCallbacks,
    });

    // 等微任务推进到 settings.save 挂起，随后发起读快照 B 并先返回；影响范围：反向时序构造。
    await Promise.resolve();
    await executeLoadThresholdSnapshot({
      refs: harness.refs,
      getSnapshotRpc: async () => newerSnapB,
      ...harness.loadCallbacks,
    });
    // 确认读快照 B 已先行更新全局权威元数据；影响范围：基准状态断言。
    assert.deepEqual(harness.getSnapshotView().snapshot, newerSnapB);
    // 确认因 B 返回时 main 处于 dirty，B 先保留了用户草稿且未递增 main inputRevision；影响范围：脏组保护。
    assert.equal(harness.refs.dirtyGroupsRef.current.main, true);
    assert.equal(harness.getInputRevisions().main, 0);

    // 放行保存 A 的 settings.save：严禁用过时快照 A 回填，必须对齐最新权威快照 B；影响范围：P1-S6 终态对齐。
    saveADefer.resolve(true);
    await saveAPromise;
    // 断言快照元数据仍为 B，未被 A 回盖为 snapFromSaveA；影响范围：元数据对齐 B。
    assert.deepEqual(harness.getSnapshotView().snapshot, newerSnapB);
    // 断言主分组基线与草稿均回填为 B 的 345000/395000，绝非过时的 A (330000/380000)；影响范围：输入值对齐 B。
    assert.deepEqual(harness.getBaseInputs().main, { handoff: "345000", compact: "395000" });
    assert.deepEqual(harness.getDrafts().main, { handoff: "345000", compact: "395000" });
    // 断言 editVersion 未变时清除 main dirty 并递增 main inputRevision 刷新非受控输入框；影响范围：dirty 与 key 对齐 B。
    assert.equal(harness.refs.dirtyGroupsRef.current.main, false);
    assert.equal(harness.getInputRevisions().main, 1);
    // 断言保存锁与 UI 保存中状态已由持有者 A 正确释放；影响范围：TC-CHTS-24 (2)。
    assert.equal(harness.refs.savingGroupRef.current, null);
    assert.equal(harness.getSavingGroup(), null);

    // 场景 2：读快照 B2 仍在飞尚未落地时保存 A2 完成，须保留 dirty 且不写旧快照 A2；影响范围：P1-S6 在飞读等待分支。
    const inFlightHarness = createHarness();
    inFlightHarness.typeInput("main", "handoff", "331000");
    inFlightHarness.typeInput("main", "compact", "381000");
    const saveA2Defer = createDeferred<boolean>();
    const readB2Defer = createDeferred<ThresholdSnapshot>();

    const saveA2Promise = executeSaveThresholdGroup({
      group: "main",
      handoffRaw: inFlightHarness.getDrafts().main.handoff,
      compactRaw: inFlightHarness.getDrafts().main.compact,
      refs: inFlightHarness.refs,
      getLatestSettings: () => inFlightHarness.getCurrentSettings(),
      getSaveErrorMessage: inFlightHarness.getSaveErrorMessage,
      settingsApi: { save: () => saveA2Defer.promise, reload: async () => {} },
      saveGroupRpc: async () => ({
        ok: true,
        launchctlSynced: true,
        snapshot: makeSnapshot({
          main: { handoffTokens: 331_000, compactTokens: 381_000, handoffSource: "process.env", compactSource: "process.env", hasDrift: false },
        }),
      }),
      toast: inFlightHarness.toast,
      ...inFlightHarness.saveCallbacks,
    });
    await Promise.resolve();
    const readB2Promise = executeLoadThresholdSnapshot({
      refs: inFlightHarness.refs,
      getSnapshotRpc: () => readB2Defer.promise,
      ...inFlightHarness.loadCallbacks,
    });
    // B2 仍在飞时放行 A2：绝不写入 A2 旧值且保留 dirty=true；影响范围：在飞读隔离。
    saveA2Defer.resolve(true);
    await saveA2Promise;
    assert.equal(inFlightHarness.getSnapshotView().loading, true);
    assert.equal(inFlightHarness.refs.dirtyGroupsRef.current.main, true);
    assert.deepEqual(inFlightHarness.getBaseInputs().main, { handoff: "", compact: "" });
    assert.equal(inFlightHarness.getInputRevisions().main, 0);
    // 放行 B2 收尾，权威快照更新为 B2；影响范围：最终读完成。
    readB2Defer.resolve(newerSnapB);
    await readB2Promise;
    assert.deepEqual(inFlightHarness.getSnapshotView().snapshot, newerSnapB);

    // 场景 3：保存 A3 期间用户继续编辑使 editVersion 变化且读快照 B3 已落地，须保留用户草稿与 dirty=true；影响范围：P1-S6 编辑版本守卫。
    const editedHarness = createHarness();
    editedHarness.typeInput("main", "handoff", "332000");
    editedHarness.typeInput("main", "compact", "382000");
    const saveA3Defer = createDeferred<boolean>();
    const saveA3Promise = executeSaveThresholdGroup({
      group: "main",
      handoffRaw: editedHarness.getDrafts().main.handoff,
      compactRaw: editedHarness.getDrafts().main.compact,
      refs: editedHarness.refs,
      getLatestSettings: () => editedHarness.getCurrentSettings(),
      getSaveErrorMessage: editedHarness.getSaveErrorMessage,
      settingsApi: { save: () => saveA3Defer.promise, reload: async () => {} },
      saveGroupRpc: async () => ({
        ok: true,
        launchctlSynced: true,
        snapshot: snapFromSaveA,
      }),
      toast: editedHarness.toast,
      ...editedHarness.saveCallbacks,
    });
    await Promise.resolve();
    await executeLoadThresholdSnapshot({
      refs: editedHarness.refs,
      getSnapshotRpc: async () => newerSnapB,
      ...editedHarness.loadCallbacks,
    });
    // 用户在 A3 保存完成前再次修改主分组草稿，递增 editVersion；影响范围：新草稿防覆盖。
    editedHarness.typeInput("main", "handoff", "349000");
    saveA3Defer.resolve(true);
    await saveA3Promise;
    // 断言用户新草稿 349000 与 dirty=true 被完整保留，元数据对齐 B3；影响范围：P1-S6 编辑保护。
    assert.deepEqual(editedHarness.getSnapshotView().snapshot, newerSnapB);
    assert.equal(editedHarness.getDrafts().main.handoff, "349000");
    assert.equal(editedHarness.refs.dirtyGroupsRef.current.main, true);
    assert.equal(editedHarness.getInputRevisions().main, 0);
  });

  it("TC-CHTS-25 (2) & (3): preserves draft B edited mid-save, leaves other group dirty intact, and finishes settings.save on unmount without UI writes", async () => {
    // 场景 1：保存 A 期间用户继续编辑 main 为草稿 B，且 sub 也有未提交草稿；影响范围：TC-CHTS-25 (2)。
    const harness = createHarness();
    harness.typeInput("main", "handoff", "330000");
    harness.typeInput("main", "compact", "380000");
    harness.typeInput("sub", "handoff", "275000");
    harness.typeInput("sub", "compact", "325000");

    const rpcDefer = createDeferred<{
      ok: true;
      launchctlSynced: true;
      snapshot: ThresholdSnapshot;
    }>();

    const savePromise = executeSaveThresholdGroup({
      group: "main",
      handoffRaw: harness.getDrafts().main.handoff,
      compactRaw: harness.getDrafts().main.compact,
      refs: harness.refs,
      getLatestSettings: () => harness.getCurrentSettings(),
      getSaveErrorMessage: harness.getSaveErrorMessage,
      settingsApi: {
        save: async () => true,
        reload: async () => {},
      },
      saveGroupRpc: () => rpcDefer.promise,
      toast: harness.toast,
      ...harness.saveCallbacks,
    });

    // 保存等待期间用户继续修改 main 草稿为 B；影响范围：editVersionRef.main 递增。
    harness.typeInput("main", "handoff", "340000");
    harness.typeInput("main", "compact", "390000");

    rpcDefer.resolve({
      ok: true,
      launchctlSynced: true,
      snapshot: makeSnapshot({
        main: { handoffTokens: 330_000, compactTokens: 380_000, handoffSource: "process.env", compactSource: "process.env", hasDrift: false },
      }),
    });
    await savePromise;

    // 校验 main 保留新草稿 B 与 dirty=true、inputRevision 未刷新覆盖，sub 脏草稿也完好保留；影响范围：TC-CHTS-25 (2)。
    assert.deepEqual(harness.getDrafts().main, { handoff: "340000", compact: "390000" });
    assert.equal(harness.refs.dirtyGroupsRef.current.main, true);
    assert.equal(harness.getInputRevisions().main, 0);
    assert.deepEqual(harness.getDrafts().sub, { handoff: "275000", compact: "325000" });
    assert.equal(harness.refs.dirtyGroupsRef.current.sub, true);

    // 场景 2：RPC 返回前组件卸载，仍应发起 settings.save 完成宿主持久化收尾且零 UI 写入；影响范围：TC-CHTS-25 (3)。
    const unmountHarness = createHarness();
    unmountHarness.typeInput("main", "handoff", "335000");
    unmountHarness.typeInput("main", "compact", "385000");
    const unmountRpcDefer = createDeferred<{
      ok: true;
      launchctlSynced: true;
      snapshot: ThresholdSnapshot;
    }>();
    let hostPersisted = false;

    const unmountSavePromise = executeSaveThresholdGroup({
      group: "main",
      handoffRaw: unmountHarness.getDrafts().main.handoff,
      compactRaw: unmountHarness.getDrafts().main.compact,
      refs: unmountHarness.refs,
      getLatestSettings: () => unmountHarness.getCurrentSettings(),
      getSaveErrorMessage: unmountHarness.getSaveErrorMessage,
      settingsApi: {
        save: async (values) => {
          hostPersisted = values.mainHandoffTokens === 335_000 && values.mainCompactTokens === 385_000;
          return true;
        },
        reload: async () => {},
      },
      saveGroupRpc: () => unmountRpcDefer.promise,
      toast: unmountHarness.toast,
      ...unmountHarness.saveCallbacks,
    });

    // 在 RPC 完成前卸载组件；影响范围：unmountedRef = true。
    unmountHarness.refs.unmountedRef.current = true;
    unmountRpcDefer.resolve({
      ok: true,
      launchctlSynced: true,
      snapshot: makeSnapshot(),
    });
    await unmountSavePromise;

    assert.equal(hostPersisted, true);
    assert.deepEqual(unmountHarness.getUiWritesAfterUnmount(), []);
    assert.equal(unmountHarness.refs.savingGroupRef.current, null);
  });

  it("TC-CHTS-26: blocks concurrent double-click and cross-group save while saving is in flight", async () => {
    // 构造挂起的保存请求验证同组双击与跨组互斥；影响范围：TC-CHTS-26。
    const harness = createHarness();
    harness.typeInput("main", "handoff", "330000");
    harness.typeInput("main", "compact", "380000");
    harness.typeInput("sub", "handoff", "270000");
    harness.typeInput("sub", "compact", "320000");
    const deferRpc = createDeferred<{ ok: true; launchctlSynced: true; snapshot: ThresholdSnapshot }>();
    let rpcCallCount = 0;

    const firstSave = executeSaveThresholdGroup({
      group: "main",
      handoffRaw: harness.getDrafts().main.handoff,
      compactRaw: harness.getDrafts().main.compact,
      refs: harness.refs,
      getLatestSettings: () => harness.getCurrentSettings(),
      getSaveErrorMessage: harness.getSaveErrorMessage,
      settingsApi: { save: async () => true, reload: async () => {} },
      saveGroupRpc: () => {
        rpcCallCount += 1;
        return deferRpc.promise;
      },
      toast: harness.toast,
      ...harness.saveCallbacks,
    });

    // 保存中状态应立即锁定主/子两组按钮；影响范围：disabled={savingGroup !== null}。
    assert.equal(harness.getSavingGroup(), "main");

    // 并发双击主组与尝试保存子组均应被 savingGroupRef 拦截；影响范围：防重入校验。
    await executeSaveThresholdGroup({
      group: "main",
      handoffRaw: "330000",
      compactRaw: "380000",
      refs: harness.refs,
      getLatestSettings: () => harness.getCurrentSettings(),
      getSaveErrorMessage: harness.getSaveErrorMessage,
      settingsApi: { save: async () => true, reload: async () => {} },
      saveGroupRpc: async () => {
        rpcCallCount += 1;
        return { ok: true, launchctlSynced: true, snapshot: makeSnapshot() };
      },
      toast: harness.toast,
      ...harness.saveCallbacks,
    });
    await executeSaveThresholdGroup({
      group: "sub",
      handoffRaw: "270000",
      compactRaw: "320000",
      refs: harness.refs,
      getLatestSettings: () => harness.getCurrentSettings(),
      getSaveErrorMessage: harness.getSaveErrorMessage,
      settingsApi: { save: async () => true, reload: async () => {} },
      saveGroupRpc: async () => {
        rpcCallCount += 1;
        return { ok: true, launchctlSynced: true, snapshot: makeSnapshot() };
      },
      toast: harness.toast,
      ...harness.saveCallbacks,
    });

    assert.equal(rpcCallCount, 1);

    deferRpc.resolve({ ok: true, launchctlSynced: true, snapshot: makeSnapshot() });
    await firstSave;
    assert.equal(harness.getSavingGroup(), null);
    assert.equal(harness.refs.savingGroupRef.current, null);
  });

  it("TC-CHTS-23: decouples plain-text mode/thinking patch and non-threshold draft sync from threshold values", () => {
    // 验证阈值 patch 仅含本组 2 阈值字段；影响范围：buildThresholdPatch。
    assert.deepEqual(buildThresholdPatch("main", 330_000, 380_000), {
      mainHandoffTokens: 330_000,
      mainCompactTokens: 380_000,
    });
    assert.deepEqual(buildThresholdPatch("sub", 270_000, 320_000), {
      subHandoffTokens: 270_000,
      subCompactTokens: 320_000,
    });

    // 验证纯文本保存按钮构造的 patch 仅含 modeId/thinkingOptionId，绝不含 4 个阈值；影响范围：buildPlainTextGroupPatch。
    assert.deepEqual(
      buildPlainTextGroupPatch("main", {
        includeMode: true,
        modeDraft: " auto-review ",
        includeThinking: true,
        thinkingDraft: " high ",
      }),
      {
        mainHandoffModeId: "auto-review",
        mainHandoffThinkingOptionId: "high",
      },
    );
    assert.deepEqual(
      buildPlainTextGroupPatch("sub", {
        includeMode: false,
        modeDraft: "ignored",
        includeThinking: true,
        thinkingDraft: " medium ",
      }),
      {
        subHandoffThinkingOptionId: "medium",
      },
    );

    // 验证 readyValues 同步仅提取非阈值草稿，绝不触碰 4 个阈值字段；影响范围：extractNonThresholdDrafts。
    const drafts = extractNonThresholdDrafts({
      ...DEFAULT_SETTINGS,
      mainHandoffTokens: 999_999,
      mainCompactTokens: 1_999_999,
      mainHandoffModeId: "plan",
      mainHandoffThinkingOptionId: "xhigh",
      subHandoffTokens: 888_888,
      subCompactTokens: 1_888_888,
      subHandoffModeId: "bypassPermissions",
      subHandoffThinkingOptionId: "low",
      archiveDelayMinutes: 15,
    });
    assert.deepEqual(drafts, {
      mainModeDraft: "plan",
      mainThinkingDraft: "xhigh",
      subModeDraft: "bypassPermissions",
      subThinkingDraft: "low",
      archiveDelayDraft: "15",
    });
  });

  it("P1-S4: restores retry entry when save B fails while invalidating pending retry A, and populates all clean groups on save B success", async () => {
    // 场景 1：首次快照失败 → 点重试 A 挂起 → 发起保存 B 失败（覆盖 env-file 失败、RPC 抛错与 settings.save=false）；影响范围：P1-S4 失败分支。
    const failHarness = createHarness();
    // 模拟首次加载快照抛出异常，进入首次失败态（snapshot=null, error 非空）；影响范围：初始失败态。
    await executeLoadThresholdSnapshot({
      refs: failHarness.refs,
      getSnapshotRpc: async () => {
        throw new Error("Daemon 通信超时");
      },
      ...failHarness.loadCallbacks,
    });
    // 验证初始失败态后可点击重试；影响范围：初始失败断言。
    assert.equal(failHarness.getSnapshotView().loading, false);
    assert.equal(failHarness.getSnapshotView().error, "Daemon 通信超时");
    assert.equal(failHarness.getSnapshotView().snapshot, null);

    // 点击重试 A 并通过 Promise 屏障挂起：此时 loading=true, error=null, snapshot=null；影响范围：重试按钮在加载中隐藏/禁用。
    const retryADefer = createDeferred<ThresholdSnapshot>();
    const retryAPromise = executeLoadThresholdSnapshot({
      refs: failHarness.refs,
      getSnapshotRpc: () => retryADefer.promise,
      ...failHarness.loadCallbacks,
    });
    assert.equal(failHarness.getSnapshotView().loading, true);
    assert.equal(failHarness.getSnapshotView().error, null);
    assert.equal(failHarness.getSnapshotView().snapshot, null);

    // 用户手填 main 两组合法阈值后发起保存 B，B 递增 operationId 作废重试 A 并返回 env-file 失败；影响范围：P1-S4 env-file 失败恢复。
    failHarness.typeInput("main", "handoff", "330000");
    failHarness.typeInput("main", "compact", "380000");
    await executeSaveThresholdGroup({
      group: "main",
      handoffRaw: failHarness.getDrafts().main.handoff,
      compactRaw: failHarness.getDrafts().main.compact,
      refs: failHarness.refs,
      getLatestSettings: () => failHarness.getCurrentSettings(),
      getSaveErrorMessage: failHarness.getSaveErrorMessage,
      settingsApi: { save: async () => true, reload: async () => {} },
      saveGroupRpc: async () => ({
        ok: false,
        stage: "env-file",
        error: "写入失败：目标权限拒绝 (EACCES)",
      }),
      toast: failHarness.toast,
      ...failHarness.saveCallbacks,
    });

    // 断言保存 B 失败后立即结束 loading 且恢复非空 snapshotError，重试入口重新立即可见且可用；影响范围：绝不卡死在 loading=true, error=null, snapshot=null。
    assert.equal(failHarness.getSnapshotView().loading, false);
    assert.equal(failHarness.getSnapshotView().snapshot, null);
    assert.ok(
      failHarness.getSnapshotView().error !== null && failHarness.getSnapshotView().error!.length > 0,
      "snapshotError must be restored so retry button becomes visible again",
    );
    // 断言保存失败期间输入草稿、dirty 与未加载基线均保持安全态；影响范围：P1-S4 失败状态一致性。
    assert.equal(failHarness.refs.dirtyGroupsRef.current.main, true);
    assert.deepEqual(failHarness.getBaseInputs(), {
      main: { handoff: "", compact: "" },
      sub: { handoff: "", compact: "" },
    });
    assert.deepEqual(failHarness.getInputRevisions(), { main: 0, sub: 0 });

    // 放行迟到的旧重试 A 回包：因 operationId 已作废，绝不覆盖刚恢复的错误重试态；影响范围：stale read 隔离。
    retryADefer.resolve(makeSnapshot());
    await retryAPromise;
    assert.equal(failHarness.getSnapshotView().loading, false);
    assert.equal(failHarness.getSnapshotView().snapshot, null);
    assert.ok(failHarness.getSnapshotView().error !== null);

    // 补充验证 B 为 RPC 抛错与 settings.save 返回 false 时同样恢复重试入口；影响范围：P1-S4 全失败分支。
    for (const mode of ["rpc-throw", "save-false"] as const) {
      const retryDefer = createDeferred<ThresholdSnapshot>();
      const retryPromise = executeLoadThresholdSnapshot({
        refs: failHarness.refs,
        getSnapshotRpc: () => retryDefer.promise,
        ...failHarness.loadCallbacks,
      });
      await executeSaveThresholdGroup({
        group: "main",
        handoffRaw: "330000",
        compactRaw: "380000",
        refs: failHarness.refs,
        getLatestSettings: () => failHarness.getCurrentSettings(),
        getSaveErrorMessage: () => "版本冲突",
        settingsApi: {
          save: async () => (mode === "save-false" ? false : true),
          reload: async () => {},
        },
        saveGroupRpc: async () => {
          if (mode === "rpc-throw") {
            throw new Error("RPC 连接断开");
          }
          return { ok: true, launchctlSynced: true, snapshot: makeSnapshot() };
        },
        toast: failHarness.toast,
        ...failHarness.saveCallbacks,
      });
      // 断言每种失败分支都已解除 loading 且恢复非空 snapshotError；影响范围：重试入口可用性。
      assert.equal(failHarness.getSnapshotView().loading, false);
      assert.equal(failHarness.getSnapshotView().snapshot, null);
      assert.ok(failHarness.getSnapshotView().error !== null);
      retryDefer.reject(new Error("stale retry"));
      await retryPromise;
      assert.equal(failHarness.getSnapshotView().loading, false);
    }

    // 场景 2：首次失败 → 点重试 A 挂起 → 用户仅填 main 发起保存 B 成功（含 main 与 sub 完整权威快照）；影响范围：P1-S4 成功分支。
    const okHarness = createHarness();
    await executeLoadThresholdSnapshot({
      refs: okHarness.refs,
      getSnapshotRpc: async () => {
        throw new Error("Daemon 启动中");
      },
      ...okHarness.loadCallbacks,
    });
    const retryOkDefer = createDeferred<ThresholdSnapshot>();
    const retryOkPromise = executeLoadThresholdSnapshot({
      refs: okHarness.refs,
      getSnapshotRpc: () => retryOkDefer.promise,
      ...okHarness.loadCallbacks,
    });
    assert.equal(okHarness.getSnapshotView().loading, true);

    // 仅编辑 main 分组，保持 sub 为干净未编辑态；影响范围：验证干净 sub 分组同时回填。
    okHarness.typeInput("main", "handoff", "335000");
    okHarness.typeInput("main", "compact", "385000");
    const saveBSnapshot = makeSnapshot({
      main: { handoffTokens: 335_000, compactTokens: 385_000, handoffSource: "process.env", compactSource: "process.env", hasDrift: false },
      sub: { handoffTokens: 265_000, compactTokens: 315_000, handoffSource: "env-file", compactSource: "env-file", hasDrift: false },
    });

    await executeSaveThresholdGroup({
      group: "main",
      handoffRaw: okHarness.getDrafts().main.handoff,
      compactRaw: okHarness.getDrafts().main.compact,
      refs: okHarness.refs,
      getLatestSettings: () => okHarness.getCurrentSettings(),
      getSaveErrorMessage: okHarness.getSaveErrorMessage,
      settingsApi: { save: async () => true, reload: async () => {} },
      saveGroupRpc: async () => ({
        ok: true,
        launchctlSynced: true,
        snapshot: saveBSnapshot,
      }),
      toast: okHarness.toast,
      ...okHarness.saveCallbacks,
    });

    // 断言保存 B 成功后结束快照加载状态；影响范围：loading。
    assert.equal(okHarness.getSnapshotView().loading, false);
    // 断言保存 B 成功后清空快照错误信息；影响范围：error。
    assert.equal(okHarness.getSnapshotView().error, null);
    // 断言保存 B 成功后落地权威快照（含 main 与 sub 完整元数据）；影响范围：snapshot。
    assert.deepEqual(okHarness.getSnapshotView().snapshot, saveBSnapshot);
    // 断言 main 基线回填为 B 保存后的最新阈值；影响范围：baseInputs.main。
    assert.deepEqual(okHarness.getBaseInputs().main, { handoff: "335000", compact: "385000" });
    // 断言 main 草稿同步更新为最新权威值；影响范围：drafts.main。
    assert.deepEqual(okHarness.getDrafts().main, { handoff: "335000", compact: "385000" });
    // 断言未编辑的干净 sub 分组同步回填权威基线，消除来源与空输入框不一致（P1-S4）；影响范围：baseInputs.sub。
    assert.deepEqual(okHarness.getBaseInputs().sub, { handoff: "265000", compact: "315000" });
    // 断言未编辑的干净 sub 分组草稿同步回填权威值；影响范围：drafts.sub。
    assert.deepEqual(okHarness.getDrafts().sub, { handoff: "265000", compact: "315000" });
    // 断言 main 与 sub 两组输入重绘版本号均递增为 1 以刷新非受控输入框；影响范围：inputRevisions。
    assert.deepEqual(okHarness.getInputRevisions(), { main: 1, sub: 1 });
    // 断言保存成功后 main 与 sub 的 dirty 标志均处于干净态；影响范围：dirtyGroupsRef。
    assert.deepEqual(okHarness.refs.dirtyGroupsRef.current, { main: false, sub: false });

    // 放行被作废的旧重试 A（带旧值），断言完全被忽略不覆盖 B 的权威结果；影响范围：stale read 防护。
    retryOkDefer.resolve(
      makeSnapshot({
        main: { handoffTokens: 300_000, compactTokens: 350_000, handoffSource: "plugin-settings", compactSource: "plugin-settings", hasDrift: false },
        sub: { handoffTokens: 250_000, compactTokens: 300_000, handoffSource: "plugin-settings", compactSource: "plugin-settings", hasDrift: false },
      }),
    );
    await retryOkPromise;
    assert.deepEqual(okHarness.getSnapshotView().snapshot, saveBSnapshot);
    assert.deepEqual(okHarness.getBaseInputs().sub, { handoff: "265000", compact: "315000" });
  });

  // 回归用例：验证 settingsApi.save 同步抛错时在挂载态恢复重试入口并释放锁，在卸载态静默吸收且零 UI 写入；影响范围：P1-S4。
  it("P1-S4 probe: restores retry entry, emits error toast, triggers reload, and releases lock when settingsApi.save throws synchronously (mounted & unmounted)", async () => {
    // 变体 1：首次失败 → 重试 A 挂起 → B 的 RPC 成功 → settingsApi.save 同步抛错 → 放行 A；业务背景：CR R2 P1-S4 残留收口；影响范围：同步抛错恢复。
    // 创建挂载态同步抛错测试桩实例；影响范围：syncThrowHarness。
    const syncThrowHarness = createHarness();
    // 模拟首次加载快照失败，进入 snapshot=null, error 非空态；影响范围：初始失败态。
    await executeLoadThresholdSnapshot({
      // 传入状态机共享引用集合；影响范围：refs。
      refs: syncThrowHarness.refs,
      // 注入必定抛错的首次快照读取 RPC 桩；影响范围：getSnapshotRpc。
      getSnapshotRpc: async () => {
        // 抛出模拟的连接失败错误触发初始 error 状态；影响范围：初始失败。
        throw new Error("首次连接失败");
      },
      // 展开加载阶段所需的视图与基线回调；影响范围：loadCallbacks。
      ...syncThrowHarness.loadCallbacks,
    });
    // 创建可手动挂起的延迟对象用于阻塞首次失败后的重试加载 A；影响范围：retryADefer。
    const retryADefer = createDeferred<ThresholdSnapshot>();
    // 发起重试加载 A 并保持挂起，使视图进入 loading=true, error=null, snapshot=null；影响范围：retryAPromise。
    const retryAPromise = executeLoadThresholdSnapshot({
      // 传入状态机共享引用集合；影响范围：refs。
      refs: syncThrowHarness.refs,
      // 返回延迟 Promise 以在测试中精确控制重试 A 回包时机；影响范围：getSnapshotRpc。
      getSnapshotRpc: () => retryADefer.promise,
      // 展开加载阶段所需的视图与基线回调；影响范围：loadCallbacks。
      ...syncThrowHarness.loadCallbacks,
    });
    // 断言重试 A 挂起期间视图 loading 标志已置为 true；影响范围：loading。
    assert.equal(syncThrowHarness.getSnapshotView().loading, true);
    // 断言重试 A 挂起期间视图 error 已被清空为 null；影响范围：error。
    assert.equal(syncThrowHarness.getSnapshotView().error, null);
    // 断言重试 A 挂起期间尚未获取生效快照，snapshot 仍为 null；影响范围：snapshot。
    assert.equal(syncThrowHarness.getSnapshotView().snapshot, null);

    // 模拟用户在主分组输入合法 Handoff 阈值 336000；影响范围：main.handoff 草稿。
    syncThrowHarness.typeInput("main", "handoff", "336000");
    // 模拟用户在主分组输入合法 /compact 阈值 386000；影响范围：main.compact 草稿。
    syncThrowHarness.typeInput("main", "compact", "386000");
    // 初始化宿主 reload 调用计数器以核验异常恢复次数；影响范围：syncThrowReloadCount。
    let syncThrowReloadCount = 0;
    // 发起主分组保存 B，令 saveGroupRpc 成功但 settingsApi.save 同步抛错；影响范围：同步抛错探针。
    await executeSaveThresholdGroup({
      // 指定本次保存目标为主 Agent 分组；影响范围：group。
      group: "main",
      // 传入主 Handoff 当前草稿文本；影响范围：handoffRaw。
      handoffRaw: syncThrowHarness.getDrafts().main.handoff,
      // 传入主 /compact 当前草稿文本；影响范围：compactRaw。
      compactRaw: syncThrowHarness.getDrafts().main.compact,
      // 传入状态机共享引用集合；影响范围：refs。
      refs: syncThrowHarness.refs,
      // 传入获取最新就绪宿主配置的回调；影响范围：getLatestSettings。
      getLatestSettings: () => syncThrowHarness.getCurrentSettings(),
      // 传入获取宿主保存错误消息的回调；影响范围：getSaveErrorMessage。
      getSaveErrorMessage: syncThrowHarness.getSaveErrorMessage,
      // 注入会同步抛出异常的宿主 settings API 桩；影响范围：settingsApi。
      settingsApi: {
        // 模拟宿主 settings.save 在返回 Promise 前直接同步抛出异常；影响范围：P1-S4 同步抛错分支。
        save: () => {
          // 同步抛出宿主写入异常以触发 try/catch 恢复分支；影响范围：catch 分支。
          throw new Error("宿主配置写入同步异常");
        },
        // 注入可计数的宿主 reload 异步回调以验证版本对齐重载；影响范围：reload。
        reload: async () => {
          // 累加宿主配置重载次数；影响范围：syncThrowReloadCount。
          syncThrowReloadCount += 1;
        },
      },
      // 注入返回成功的阈值分组保存 RPC 桩以推进至宿主持久化阶段；影响范围：saveGroupRpc。
      saveGroupRpc: async () => ({
        // 标记服务端 .env 写盘成功；影响范围：ok。
        ok: true,
        // 标记 launchctl 同步成功；影响范围：launchctlSynced。
        launchctlSynced: true,
        // 返回构造的权威快照数据；影响范围：snapshot。
        snapshot: makeSnapshot(),
      }),
      // 传入 toast 提示桩记录错误通知；影响范围：toast。
      toast: syncThrowHarness.toast,
      // 展开保存阶段所需的草稿与视图回调；影响范围：saveCallbacks。
      ...syncThrowHarness.saveCallbacks,
    });

    // 断言已解除 loading 态，防止卡死在 loading=true, error=null, snapshot=null；影响范围：loading 解除。
    assert.equal(syncThrowHarness.getSnapshotView().loading, false);
    // 断言快照保持为 null 以维持错误重试视图分支；影响范围：snapshot。
    assert.equal(syncThrowHarness.getSnapshotView().snapshot, null);
    // 断言已恢复非空 error 文案且包含宿主同步异常提示，使重试按钮重新可见；影响范围：重试入口恢复。
    assert.ok(
      syncThrowHarness.getSnapshotView().error !== null &&
        syncThrowHarness.getSnapshotView().error!.includes("宿主配置写入同步异常"),
    );
    // 断言弹出 1 次 toast 告知用户失败原因；影响范围：toast 计数。
    assert.equal(syncThrowHarness.getToasts().length, 1);
    // 断言弹出 toast 的级别为 error；影响范围：toast.kind。
    assert.equal(syncThrowHarness.getToasts()[0].kind, "error");
    // 断言弹出 toast 文案精确为宿主配置写入同步异常；影响范围：toast.message。
    assert.equal(syncThrowHarness.getToasts()[0].message, "宿主配置写入同步异常");
    // 断言触发了 1 次 settingsApi.reload() 对齐最新配置状态；影响范围：reload 调用。
    assert.equal(syncThrowReloadCount, 1);
    // 断言 finally 正确释放了底层互斥锁引用；影响范围：savingGroupRef。
    assert.equal(syncThrowHarness.refs.savingGroupRef.current, null);
    // 断言 finally 同步清除了 UI 保存中分组状态；影响范围：savingGroup。
    assert.equal(syncThrowHarness.getSavingGroup(), null);

    // 放行被作废的重试 A 旧回包以验证过期响应无法覆盖恢复态；影响范围：stale read 隔离。
    retryADefer.resolve(makeSnapshot());
    // 等待重试 A 异步任务完成收尾；影响范围：retryAPromise。
    await retryAPromise;
    // 断言过期重试 A 结束后 loading 仍保持 false；影响范围：loading。
    assert.equal(syncThrowHarness.getSnapshotView().loading, false);
    // 断言过期重试 A 的旧快照被拦截、snapshot 仍保持 null；影响范围：snapshot。
    assert.equal(syncThrowHarness.getSnapshotView().snapshot, null);
    // 断言刚恢复的重试错误态 error 仍保持非空未被清零；影响范围：error。
    assert.ok(syncThrowHarness.getSnapshotView().error !== null);

    // 变体 2：卸载态下 settingsApi.save 同步抛错必须静默吸收、零 UI 写入、零 reload 且释放互斥锁；影响范围：卸载态同步抛错。
    // 创建卸载态同步抛错测试桩实例；影响范围：unmountedSyncHarness。
    const unmountedSyncHarness = createHarness();
    // 模拟用户在子分组输入合法 Handoff 阈值 276000；影响范围：sub.handoff 草稿。
    unmountedSyncHarness.typeInput("sub", "handoff", "276000");
    // 模拟用户在子分组输入合法 /compact 阈值 326000；影响范围：sub.compact 草稿。
    unmountedSyncHarness.typeInput("sub", "compact", "326000");
    // 创建延迟对象挂起子分组保存 RPC 以制造等待期间卸载窗口；影响范围：unmountedRpcDefer。
    const unmountedRpcDefer = createDeferred<{ ok: true; launchctlSynced: true; snapshot: ThresholdSnapshot }>();
    // 初始化卸载态宿主 reload 调用计数器；影响范围：unmountedReloadCount。
    let unmountedReloadCount = 0;
    // 发起子分组保存请求并挂起等待 RPC；影响范围：unmountedPromise。
    const unmountedPromise = executeSaveThresholdGroup({
      // 指定本次保存目标为子 Agent 分组；影响范围：group。
      group: "sub",
      // 传入子 Handoff 当前草稿文本；影响范围：handoffRaw。
      handoffRaw: unmountedSyncHarness.getDrafts().sub.handoff,
      // 传入子 /compact 当前草稿文本；影响范围：compactRaw。
      compactRaw: unmountedSyncHarness.getDrafts().sub.compact,
      // 传入状态机共享引用集合；影响范围：refs。
      refs: unmountedSyncHarness.refs,
      // 传入获取最新就绪宿主配置的回调；影响范围：getLatestSettings。
      getLatestSettings: () => unmountedSyncHarness.getCurrentSettings(),
      // 传入获取宿主保存错误消息的回调；影响范围：getSaveErrorMessage。
      getSaveErrorMessage: unmountedSyncHarness.getSaveErrorMessage,
      // 注入卸载后同步抛错的宿主 settings API 桩；影响范围：settingsApi。
      settingsApi: {
        // 模拟组件已卸载后宿主 settings.save 同步抛出异常；影响范围：卸载态同步异常。
        save: () => {
          // 同步抛出异常以验证卸载态静默吸收逻辑；影响范围：卸载 catch 分支。
          throw new Error("卸载后宿主同步抛错");
        },
        // 注入可计数的 reload 回调以验证卸载态绝不触发重载；影响范围：reload。
        reload: async () => {
          // 累加 reload 次数以便后续断言为 0；影响范围：unmountedReloadCount。
          unmountedReloadCount += 1;
        },
      },
      // 返回延迟 Promise 以阻塞 RPC 直到测试手动标记组件卸载；影响范围：saveGroupRpc。
      saveGroupRpc: () => unmountedRpcDefer.promise,
      // 传入 toast 提示桩以验证卸载后零通知；影响范围：toast。
      toast: unmountedSyncHarness.toast,
      // 展开保存阶段所需的草稿与视图回调；影响范围：saveCallbacks。
      ...unmountedSyncHarness.saveCallbacks,
    });
    // RPC 挂起期间模拟组件卸载；影响范围：unmountedRef。
    unmountedSyncHarness.refs.unmountedRef.current = true;
    // 放行挂起的 RPC 请求令流程继续进入同步抛错分支；影响范围：unmountedRpcDefer。
    unmountedRpcDefer.resolve({ ok: true, launchctlSynced: true, snapshot: makeSnapshot() });
    // 等待卸载态保存流程彻底结束；影响范围：unmountedPromise。
    await unmountedPromise;
    // 断言卸载态同步抛错零 UI 写入（包括无 toast、无 setSnapshotView、无 setSavingGroup）；影响范围：零 UI 写。
    assert.deepEqual(unmountedSyncHarness.getUiWritesAfterUnmount(), []);
    // 断言卸载态零 reload 调用；影响范围：零副作用。
    assert.equal(unmountedReloadCount, 0);
    // 断言互斥锁已正常释放；影响范围：savingGroupRef。
    assert.equal(unmountedSyncHarness.refs.savingGroupRef.current, null);
  });

  // 回归用例：验证宿主持久化期间 settings 瞬变为 null 时回退预锁定文档、冲突处理及前置非 ready 拦截；影响范围：P1-S5。
  it("P1-S5: falls back to pre-RPC captured ready doc when host settings becomes null, handles conflicts, and blocks pre-RPC non-ready", async () => {
    // 变体 1：ready(r1) 发起 RPC → 阻塞 RPC → getLatestSettings() 瞬变为 null → 放行 ok:true，仍须触发 1 次完整文档 settings.save；影响范围：P1-S5 变体 1。
    // 创建初始携带 mainHandoffModeId="plan" 与 revision="r1" 的状态机测试桩；影响范围：harness。
    const harness = createHarness({ mainHandoffModeId: "plan" }, "r1");
    // 模拟用户在主分组输入合法 Handoff 阈值 332000；影响范围：main.handoff 草稿。
    harness.typeInput("main", "handoff", "332000");
    // 模拟用户在主分组输入合法 /compact 阈值 382000；影响范围：main.compact 草稿。
    harness.typeInput("main", "compact", "382000");
    // 创建延迟对象挂起主分组保存 RPC 以制造宿主设置瞬变为 null 的窗口；影响范围：rpcDefer。
    const rpcDefer = createDeferred<{ ok: true; launchctlSynced: true; snapshot: ThresholdSnapshot }>();
    // 记录宿主 settingsApi.save 收到的完整配置与 revision 参数；影响范围：savedCalls。
    const savedCalls: Array<{ values: ContextHandoffSettings; revision: string }> = [];

    // 发起主分组保存请求并在 RPC 阶段挂起；影响范围：savePromise。
    const savePromise = executeSaveThresholdGroup({
      // 指定本次保存目标为主 Agent 分组；影响范围：group。
      group: "main",
      handoffRaw: harness.getDrafts().main.handoff,
      compactRaw: harness.getDrafts().main.compact,
      refs: harness.refs,
      getLatestSettings: () => harness.getCurrentSettings(),
      getSaveErrorMessage: harness.getSaveErrorMessage,
      settingsApi: {
        save: async (values, revision) => {
          savedCalls.push({ values, revision });
          return true;
        },
        reload: async () => {},
      },
      saveGroupRpc: () => rpcDefer.promise,
      toast: harness.toast,
      ...harness.saveCallbacks,
    });

    // RPC 挂起期间宿主设置瞬变为 null（如 loading/error/invalid 状态）；影响范围：模拟失去 ready。
    harness.clearCurrentSettings();
    rpcDefer.resolve({
      ok: true,
      launchctlSynced: true,
      snapshot: makeSnapshot({
        main: { handoffTokens: 332_000, compactTokens: 382_000, handoffSource: "process.env", compactSource: "process.env", hasDrift: false },
      }),
    });
    await savePromise;

    // 断言精确调用 1 次完整文档 settings.save，且使用进入 RPC 前锁定的 r1 文档与补丁；影响范围：P1-S5 持久化闭环。
    assert.equal(savedCalls.length, 1);
    assert.equal(savedCalls[0].revision, "r1");
    assert.equal(savedCalls[0].values.mainHandoffTokens, 332_000);
    assert.equal(savedCalls[0].values.mainCompactTokens, 382_000);
    assert.equal(savedCalls[0].values.mainHandoffModeId, "plan");
    assert.equal(harness.getToasts().length, 1);
    assert.equal(harness.getToasts()[0].variant, "success");

    // 补充验证该瞬变非 ready 回退分支下若 settings.save 返回 false（revision 冲突），仅弹 error toast + reload；影响范围：P1-S5 冲突处理。
    const conflictHarness = createHarness({}, "r1");
    conflictHarness.typeInput("sub", "handoff", "272000");
    conflictHarness.typeInput("sub", "compact", "322000");
    conflictHarness.setSaveError("revision 冲突");
    const conflictRpcDefer = createDeferred<{ ok: true; launchctlSynced: false; launchctlWarning: string; snapshot: ThresholdSnapshot }>();
    let conflictSaveCount = 0;
    let conflictReloadCount = 0;
    const conflictPromise = executeSaveThresholdGroup({
      group: "sub",
      handoffRaw: conflictHarness.getDrafts().sub.handoff,
      compactRaw: conflictHarness.getDrafts().sub.compact,
      refs: conflictHarness.refs,
      getLatestSettings: () => conflictHarness.getCurrentSettings(),
      getSaveErrorMessage: conflictHarness.getSaveErrorMessage,
      settingsApi: {
        save: async () => {
          conflictSaveCount += 1;
          return false;
        },
        reload: async () => {
          conflictReloadCount += 1;
        },
      },
      saveGroupRpc: () => conflictRpcDefer.promise,
      toast: conflictHarness.toast,
      ...conflictHarness.saveCallbacks,
    });
    conflictHarness.clearCurrentSettings();
    conflictRpcDefer.resolve({
      ok: true,
      launchctlSynced: false,
      launchctlWarning: "launchctl warn",
      snapshot: makeSnapshot(),
    });
    await conflictPromise;
    assert.equal(conflictSaveCount, 1);
    assert.equal(conflictReloadCount, 1);
    assert.equal(conflictHarness.getToasts().length, 1);
    assert.equal(conflictHarness.getToasts()[0].kind, "error");

    // 变体 2：卸载前已失去 ready（getLatestSettings() 变 null 且 unmountedRef=true），仍须完成 1 次完整文档保存且零 UI 写入；影响范围：P1-S5 变体 2。
    const unmountHarness = createHarness({ subHandoffModeId: "bypassPermissions" }, "r5");
    unmountHarness.typeInput("sub", "handoff", "278000");
    unmountHarness.typeInput("sub", "compact", "328000");
    const unmountRpcDefer = createDeferred<{ ok: true; launchctlSynced: true; snapshot: ThresholdSnapshot }>();
    const unmountSaved: Array<{ values: ContextHandoffSettings; revision: string }> = [];
    const unmountPromise = executeSaveThresholdGroup({
      group: "sub",
      handoffRaw: unmountHarness.getDrafts().sub.handoff,
      compactRaw: unmountHarness.getDrafts().sub.compact,
      refs: unmountHarness.refs,
      getLatestSettings: () => unmountHarness.getCurrentSettings(),
      getSaveErrorMessage: unmountHarness.getSaveErrorMessage,
      settingsApi: {
        save: async (values, revision) => {
          unmountSaved.push({ values, revision });
          return true;
        },
        reload: async () => {},
      },
      saveGroupRpc: () => unmountRpcDefer.promise,
      toast: unmountHarness.toast,
      ...unmountHarness.saveCallbacks,
    });
    // 在 RPC 完成前先失去 ready 状态再标记组件卸载；影响范围：卸载前失去 ready。
    unmountHarness.clearCurrentSettings();
    unmountHarness.refs.unmountedRef.current = true;
    unmountRpcDefer.resolve({ ok: true, launchctlSynced: true, snapshot: makeSnapshot() });
    await unmountPromise;
    assert.equal(unmountSaved.length, 1);
    assert.equal(unmountSaved[0].revision, "r5");
    assert.equal(unmountSaved[0].values.subHandoffTokens, 278_000);
    assert.equal(unmountSaved[0].values.subCompactTokens, 328_000);
    assert.deepEqual(unmountHarness.getUiWritesAfterUnmount(), []);
    assert.equal(unmountHarness.refs.savingGroupRef.current, null);

    // 变体 3：发起 RPC 前 getLatestSettings() 即为 null 时直接阻断，零 RPC、零 save 且不推进 operationId；影响范围：P1-S5 前置守卫。
    const preNullHarness = createHarness();
    preNullHarness.clearCurrentSettings();
    preNullHarness.refs.operationIdRef.current = 7;
    let preNullRpcCalls = 0;
    let preNullSaveCalls = 0;
    await executeSaveThresholdGroup({
      group: "main",
      handoffRaw: "330000",
      compactRaw: "380000",
      refs: preNullHarness.refs,
      getLatestSettings: () => preNullHarness.getCurrentSettings(),
      getSaveErrorMessage: preNullHarness.getSaveErrorMessage,
      settingsApi: {
        save: async () => {
          preNullSaveCalls += 1;
          return true;
        },
        reload: async () => {},
      },
      saveGroupRpc: async () => {
        preNullRpcCalls += 1;
        return { ok: true, launchctlSynced: true, snapshot: makeSnapshot() };
      },
      toast: preNullHarness.toast,
      ...preNullHarness.saveCallbacks,
    });
    assert.equal(preNullRpcCalls, 0);
    assert.equal(preNullSaveCalls, 0);
    assert.equal(preNullHarness.refs.operationIdRef.current, 7);
    assert.equal(preNullHarness.getToasts().length, 1);
    assert.equal(preNullHarness.getToasts()[0].kind, "error");
  });

  it("P1-S7: selectively syncs non-threshold drafts and preserves unsubmitted text edits across threshold saves in both orders", async () => {
    // 第一部分：直接验证纯函数 computeSelectiveNonThresholdSync 的字段级变更判定；影响范围：P1-S7。
    const initialReady: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      mainHandoffModeId: "old-mode",
      mainHandoffThinkingOptionId: "old-think",
      subHandoffModeId: "old-sub-mode",
      subHandoffThinkingOptionId: "old-sub-think",
      archiveDelayMinutes: 30,
    };
    // 首帧同步（prevSynced=null）应返回全部 5 个字段并要求初始化重绘 key；影响范围：首次加载同步。
    const firstSync = computeSelectiveNonThresholdSync(null, initialReady);
    assert.equal(firstSync.changedKeys.length, 5);
    assert.deepEqual(firstSync.nextSynced, {
      mainModeDraft: "old-mode",
      mainThinkingDraft: "old-think",
      subModeDraft: "old-sub-mode",
      subThinkingDraft: "old-sub-think",
      archiveDelayDraft: "30",
    });

    // 仅保存阈值引起 readyValues 刷新但非阈值字段未变：changedKeys 必须为空，绝不覆盖用户正在编辑的纯文本草稿；影响范围：P1-S7 核心门禁。
    const afterThresholdSync = computeSelectiveNonThresholdSync(firstSync.nextSynced, {
      ...initialReady,
      mainHandoffTokens: 330_000,
      mainCompactTokens: 380_000,
    });
    assert.deepEqual(afterThresholdSync.changedKeys, []);
    assert.deepEqual(afterThresholdSync.changedDrafts, {});

    // 仅主模式发生实际改变时，只返回 mainModeDraft，其余 4 个非阈值草稿保持不受影响；影响范围：局部字段隔离。
    const afterModeSync = computeSelectiveNonThresholdSync(afterThresholdSync.nextSynced, {
      ...initialReady,
      mainHandoffTokens: 330_000,
      mainCompactTokens: 380_000,
      mainHandoffModeId: "typed-new-mode",
    });
    assert.deepEqual(afterModeSync.changedKeys, ["mainModeDraft"]);
    assert.deepEqual(afterModeSync.changedDrafts, { mainModeDraft: "typed-new-mode" });

    // 第二部分：混合编辑双顺序模拟测试（复现屏幕非受控基线、key 与草稿模型）；影响范围：P1-S7 混合编辑闭环。
    function createMixedEditScreenModel(startSettings: ContextHandoffSettings) {
      const harness = createHarness(startSettings, "r1");
      let readyDoc = startSettings;
      let prevSynced: NonThresholdDrafts | null = null;
      // 模拟非受控屏幕显示值（仅当对应 key 变更时才会重新以 base 挂载）；影响范围：屏幕可见值与提交值一致性校验。
      let nonThresholdBases = extractNonThresholdDrafts(DEFAULT_SETTINGS);
      let nonThresholdDrafts = extractNonThresholdDrafts(DEFAULT_SETTINGS);
      let screenVisibleNonThreshold = { ...nonThresholdBases };
      const nonThresholdRevs: NonThresholdInputRevisions = {
        mainModeDraft: 0,
        mainThinkingDraft: 0,
        subModeDraft: 0,
        subThinkingDraft: 0,
        archiveDelayDraft: 0,
      };
      let rpcCallCount = 0;

      // 模拟 useEffect([readyValues]) 执行选择性同步；影响范围：readyValues 刷新行为。
      const runReadyEffect = (nextReady: ContextHandoffSettings) => {
        readyDoc = nextReady;
        harness.setCurrentSettings(nextReady, "r-next");
        const sync = computeSelectiveNonThresholdSync(prevSynced, nextReady);
        prevSynced = sync.nextSynced;
        if (sync.changedKeys.length === 0) return;
        nonThresholdBases = { ...nonThresholdBases, ...sync.changedDrafts };
        nonThresholdDrafts = { ...nonThresholdDrafts, ...sync.changedDrafts };
        for (const key of sync.changedKeys) {
          nonThresholdRevs[key] += 1;
          // key 递增触发非受控 SettingsInput 重建，屏幕显示重置为新 initialValue；影响范围：屏幕可见文字同步。
          screenVisibleNonThreshold[key] = nonThresholdBases[key];
        }
      };

      // 模拟首次挂载同步；影响范围：初态对齐。
      runReadyEffect(readyDoc);

      return {
        harness,
        getRpcCallCount: () => rpcCallCount,
        getRevs: () => nonThresholdRevs,
        getScreenVisibleNonThreshold: () => screenVisibleNonThreshold,
        getNonThresholdDrafts: () => nonThresholdDrafts,
        getReadyDoc: () => readyDoc,
        // 模拟用户在纯文本框或延迟归档输入框键入新值（同时更新屏幕可见文字与草稿 state）；影响范围：用户输入。
        typeNonThreshold: (key: NonThresholdDraftKey, text: string) => {
          screenVisibleNonThreshold[key] = text;
          nonThresholdDrafts = { ...nonThresholdDrafts, [key]: text };
        },
        // 模拟点击保存主/子分组阈值按钮；影响范围：触发 RPC 与 readyValues 刷新。
        saveThresholds: async (group: "main" | "sub") => {
          await executeSaveThresholdGroup({
            group,
            handoffRaw: harness.getDrafts()[group].handoff,
            compactRaw: harness.getDrafts()[group].compact,
            refs: harness.refs,
            getLatestSettings: () => harness.getCurrentSettings(),
            getSaveErrorMessage: harness.getSaveErrorMessage,
            settingsApi: {
              save: async (values) => {
                runReadyEffect(values);
                return true;
              },
              reload: async () => {},
            },
            saveGroupRpc: async (input) => {
              rpcCallCount += 1;
              return {
                ok: true,
                launchctlSynced: true,
                snapshot: makeSnapshot({
                  [input.group]: {
                    handoffTokens: input.handoffTokens,
                    compactTokens: input.compactTokens,
                    handoffSource: "process.env",
                    compactSource: "process.env",
                    hasDrift: false,
                  },
                }),
              };
            },
            toast: harness.toast,
            ...harness.saveCallbacks,
          });
        },
        // 模拟点击独立保存纯文本或延迟归档按钮（零调用 saveThresholdGroupRpc）；影响范围：AC-6 解耦。
        savePlainTextOrDelay: (patch: Partial<ContextHandoffSettings>) => {
          runReadyEffect({ ...readyDoc, ...patch });
        },
      };
    }

    // 顺序一：同时编辑非阈值文本与阈值 → 先存阈值（触发 readyValues 刷新）→ 再存主/子文本与延迟归档；影响范围：P1-S7 顺序一。
    const order1 = createMixedEditScreenModel(initialReady);
    order1.typeNonThreshold("mainModeDraft", "typed-main-mode");
    order1.typeNonThreshold("mainThinkingDraft", "typed-main-think");
    order1.typeNonThreshold("subModeDraft", "typed-sub-mode");
    order1.typeNonThreshold("subThinkingDraft", "typed-sub-think");
    order1.typeNonThreshold("archiveDelayDraft", "45");
    order1.harness.typeInput("main", "handoff", "330000");
    order1.harness.typeInput("main", "compact", "380000");

    // 先保存主阈值：readyValues 刷新后 5 个未提交纯文本草稿及屏幕可见值必须 100% 保留；影响范围：阈值保存隔离非阈值草稿。
    await order1.saveThresholds("main");
    assert.equal(order1.getRpcCallCount(), 1);
    assert.deepEqual(order1.getNonThresholdDrafts(), {
      mainModeDraft: "typed-main-mode",
      mainThinkingDraft: "typed-main-think",
      subModeDraft: "typed-sub-mode",
      subThinkingDraft: "typed-sub-think",
      archiveDelayDraft: "45",
    });
    assert.deepEqual(order1.getScreenVisibleNonThreshold(), order1.getNonThresholdDrafts());

    // 随后分别点击保存主文本、子文本与延迟归档：零调用阈值 RPC 且提交值严格等于屏幕实际文本；影响范围：屏幕与提交值一致。
    const mainTextPatch = buildPlainTextGroupPatch("main", {
      includeMode: true,
      modeDraft: order1.getNonThresholdDrafts().mainModeDraft,
      includeThinking: true,
      thinkingDraft: order1.getNonThresholdDrafts().mainThinkingDraft,
    });
    order1.savePlainTextOrDelay(mainTextPatch);
    const subTextPatch = buildPlainTextGroupPatch("sub", {
      includeMode: true,
      modeDraft: order1.getNonThresholdDrafts().subModeDraft,
      includeThinking: true,
      thinkingDraft: order1.getNonThresholdDrafts().subThinkingDraft,
    });
    order1.savePlainTextOrDelay(subTextPatch);
    order1.savePlainTextOrDelay({ archiveDelayMinutes: Number(order1.getNonThresholdDrafts().archiveDelayDraft) });

    assert.equal(order1.getRpcCallCount(), 1);
    assert.equal(order1.getReadyDoc().mainHandoffModeId, "typed-main-mode");
    assert.equal(order1.getReadyDoc().mainHandoffThinkingOptionId, "typed-main-think");
    assert.equal(order1.getReadyDoc().subHandoffModeId, "typed-sub-mode");
    assert.equal(order1.getReadyDoc().subHandoffThinkingOptionId, "typed-sub-think");
    assert.equal(order1.getReadyDoc().archiveDelayMinutes, 45);
    assert.equal(order1.getReadyDoc().mainHandoffTokens, 330_000);

    // 顺序二：同时编辑文本与阈值 → 先存文本/延迟归档 → 再存主/子阈值；影响范围：P1-S7 顺序二。
    const order2 = createMixedEditScreenModel(initialReady);
    order2.typeNonThreshold("mainModeDraft", "first-main-mode");
    order2.typeNonThreshold("subThinkingDraft", "first-sub-think");
    order2.typeNonThreshold("archiveDelayDraft", "15");
    order2.harness.typeInput("sub", "handoff", "275000");
    order2.harness.typeInput("sub", "compact", "325000");

    // 先保存纯文本与延迟归档：零调用阈值 RPC，且未保存的 sub 阈值草稿与 inputRevision 完全不受影响；影响范围：文本保存隔离阈值草稿。
    order2.savePlainTextOrDelay(
      buildPlainTextGroupPatch("main", {
        includeMode: true,
        modeDraft: order2.getNonThresholdDrafts().mainModeDraft,
        includeThinking: false,
        thinkingDraft: order2.getNonThresholdDrafts().mainThinkingDraft,
      }),
    );
    order2.savePlainTextOrDelay(
      buildPlainTextGroupPatch("sub", {
        includeMode: false,
        modeDraft: order2.getNonThresholdDrafts().subModeDraft,
        includeThinking: true,
        thinkingDraft: order2.getNonThresholdDrafts().subThinkingDraft,
      }),
    );
    order2.savePlainTextOrDelay({ archiveDelayMinutes: Number(order2.getNonThresholdDrafts().archiveDelayDraft) });
    assert.equal(order2.getRpcCallCount(), 0);
    assert.deepEqual(order2.harness.getDrafts().sub, { handoff: "275000", compact: "325000" });
    assert.equal(order2.harness.getInputRevisions().sub, 0);

    // 再保存子分组阈值：提交 275000/325000 且先前保存的文本项均完好保留；影响范围：双向隔离收口。
    await order2.saveThresholds("sub");
    assert.equal(order2.getRpcCallCount(), 1);
    assert.equal(order2.getReadyDoc().subHandoffTokens, 275_000);
    assert.equal(order2.getReadyDoc().subCompactTokens, 325_000);
    assert.equal(order2.getReadyDoc().mainHandoffModeId, "first-main-mode");
    assert.equal(order2.getReadyDoc().subHandoffThinkingOptionId, "first-sub-think");
    assert.equal(order2.getReadyDoc().archiveDelayMinutes, 15);
  });

  it("P1-S7 remount: preserves visible initialValue and submitted values for all 5 non-threshold and 4 threshold inputs across ready(r1) -> loading -> RPC ok -> ready(r2)", async () => {
    // 构造隔离的 React/JSX/Paseo 运行时桩，以真实渲染 SettingsScreen 组件并精确模拟非受控 SettingsInput 卸载重挂行为；业务背景：CR R2 P1-S7 残留收口；影响范围：SettingsScreen 真实重挂回归。
    const req = createRequire(import.meta.url);
    const modInternals = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const originalLoad = modInternals._load;

    // 声明极简 React hook 状态表，严格按调用顺序存储 state/ref/memo/effect；影响范围：组件渲染桩。
    // 存储每次渲染中按顺序分配的 useState 槽位值；影响范围：stateSlots。
    const stateSlots: unknown[] = [];
    // 存储每次渲染中按顺序分配的 useRef 持久化引用对象；影响范围：refSlots。
    const refSlots: Array<{ current: unknown }> = [];
    // 存储每次渲染中按顺序分配的 useMemo 缓存值与依赖数组；影响范围：memoSlots。
    const memoSlots: Array<{ value: unknown; deps: readonly unknown[] | undefined }> = [];
    // 存储每次渲染中按顺序注册的 useEffect 回调、清理函数及待执行标记；影响范围：effectSlots。
    const effectSlots: Array<{
      // 记录上次执行时的依赖数组快照；影响范围：deps。
      deps: readonly unknown[] | undefined;
      // 保存上次副作用返回的清理函数；影响范围：cleanup。
      cleanup: (() => void) | void;
      // 保存本次待执行的副作用回调函数；影响范围：effect。
      effect: () => void | (() => void);
      // 标记该副作用是否在当前渲染刷新周期内待执行；影响范围：pending。
      pending: boolean;
    }> = [];
    // 初始化当前渲染周期的 useState 游标索引；影响范围：stateIdx。
    let stateIdx = 0;
    // 初始化当前渲染周期的 useRef 游标索引；影响范围：refIdx。
    let refIdx = 0;
    // 初始化当前渲染周期的 useMemo 游标索引；影响范围：memoIdx。
    let memoIdx = 0;
    // 初始化当前渲染周期的 useEffect 游标索引；影响范围：effectIdx。
    let effectIdx = 0;
    // 标记是否因 setState 或宿主更新请求了下一轮重渲染；影响范围：renderScheduled。
    let renderScheduled = false;

    // 比较依赖数组是否发生变化，驱动 useMemo/useCallback/useEffect 精确重算；影响范围：depsChanged。
    const depsChanged = (prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean => {
      // 当任一侧依赖缺失或数组长度不同时直接判定依赖已变更；影响范围：长度/空值判断。
      if (!prev || !next || prev.length !== next.length) return true;
      // 逐项遍历对比依赖数组元素的引用相等性；影响范围：依赖元素循环。
      for (let i = 0; i < prev.length; i += 1) {
        // 使用 Object.is 精确比较同位依赖项，任一不同即返回 true；影响范围：Object.is 比较。
        if (!Object.is(prev[i], next[i])) return true;
      }
      // 全部依赖项均一致时返回 false 复用缓存；影响范围：未变更返回值。
      return false;
    };

    // 定义可切换的宿主 settings 状态机桩，支持 ready(r1) -> loading -> ready(r2) 瞬变；影响范围：useSettings 桩。
    let hostState:
      | { status: "loading"; saveError: string | null }
      | { status: "ready"; values: ContextHandoffSettings; revision: string; saveError: string | null } = {
      // 初始化宿主状态为就绪态 ready；影响范围：hostState.status。
      status: "ready",
      // 初始化宿主持久化配置文档（含测试用初始非阈值字段与默认阈值）；影响范围：hostState.values。
      values: {
        // 展开插件默认设置作为基线字段；影响范围：DEFAULT_SETTINGS。
        ...DEFAULT_SETTINGS,
        // 设置初始主 Agent 模式文本为 old-mode；影响范围：mainHandoffModeId。
        mainHandoffModeId: "old-mode",
        // 设置初始主 Agent 思考强度文本为 old-think；影响范围：mainHandoffThinkingOptionId。
        mainHandoffThinkingOptionId: "old-think",
        // 设置初始子 Agent 模式文本为 old-sub-mode；影响范围：subHandoffModeId。
        subHandoffModeId: "old-sub-mode",
        // 设置初始子 Agent 思考强度文本为 old-sub-think；影响范围：subHandoffThinkingOptionId。
        subHandoffThinkingOptionId: "old-sub-think",
        // 设置初始延迟归档分钟数为 30；影响范围：archiveDelayMinutes。
        archiveDelayMinutes: 30,
      },
      // 设置初始宿主配置版本号为 r1；影响范围：hostState.revision。
      revision: "r1",
      // 初始化宿主保存错误信息为 null；影响范围：hostState.saveError。
      saveError: null,
    };

    // 记录所有宿主持久化与 RPC 调用以核验 P1-S5 回退与零多余 RPC 契约；影响范围：测试断言。
    // 收集宿主 settings.save 每次收到的完整配置与 revision；影响范围：writtenSettings。
    const writtenSettings: Array<{ values: ContextHandoffSettings; revision: string }> = [];
    // 记录保存阈值组 RPC 实际触发次数，用于核验纯文本保存零调用；影响范围：saveThresholdRpcCalls。
    let saveThresholdRpcCalls = 0;
    // 创建延迟 Promise 挂起保存阈值组 RPC 以触发宿主 loading 瞬变窗口；影响范围：saveRpcDefer。
    const saveRpcDefer = createDeferred<{ ok: true; launchctlSynced: true; snapshot: ThresholdSnapshot }>();
    // 构造首屏快照 RPC 返回的初始生效阈值快照；影响范围：initialSnapshot。
    const initialSnapshot = makeSnapshot({
      // 配置初始主 Agent 生效阈值为 300000/350000（来源 env-file、无漂移）；影响范围：initialSnapshot.main。
      main: { handoffTokens: 300_000, compactTokens: 350_000, handoffSource: "env-file", compactSource: "env-file", hasDrift: false },
      // 配置初始子 Agent 生效阈值为 260000/310000（来源 env-file、无漂移）；影响范围：initialSnapshot.sub。
      sub: { handoffTokens: 260_000, compactTokens: 310_000, handoffSource: "env-file", compactSource: "env-file", hasDrift: false },
    });

    // 定义 JSX 树节点类型，保留 type、key 与 props 用于追踪控件挂载实例；影响范围：JSX 运行时桩。
    type VNode = { type: unknown; key: string | null; props: Record<string, unknown> };
    // 定义极简 JSX createElement 工厂函数以保留每个虚拟节点的 key 与 props；影响范围：createElement。
    const createElement = (type: unknown, props: Record<string, unknown> | null, key?: string): VNode => ({
      // 记录组件或宿主标签类型；影响范围：VNode.type。
      type,
      // 保留 React key（缺失时规范化为 null）；影响范围：VNode.key。
      key: key ?? null,
      // 保留节点属性对象（缺失时回退空对象）；影响范围：VNode.props。
      props: props ?? {},
    });

    // 定义各 UI 原语标记符号以便在 JSX 树中精确识别 SettingsInput 与 SettingsAction；影响范围：UI 桩。
    // 创建唯一 Symbol 标识 SettingsInput 输入控件节点；影响范围：SettingsInputTag。
    const SettingsInputTag = Symbol("SettingsInput");
    // 创建唯一 Symbol 标识 SettingsAction 按钮控件节点；影响范围：SettingsActionTag。
    const SettingsActionTag = Symbol("SettingsAction");
    // 构造 @getpaseo/plugin/client/ui 最小组件原语桩集合；影响范围：uiStub。
    const uiStub = {
      // 提供 ScrollView 容器占位符号；影响范围：ScrollView。
      ScrollView: Symbol("ScrollView"),
      // 提供 SettingsSection 分区占位符号；影响范围：SettingsSection。
      SettingsSection: Symbol("SettingsSection"),
      // 提供 SettingsCard 卡片占位符号；影响范围：SettingsCard。
      SettingsCard: Symbol("SettingsCard"),
      // 提供 SettingsSwitch 开关占位符号；影响范围：SettingsSwitch。
      SettingsSwitch: Symbol("SettingsSwitch"),
      // 提供 SettingsRow 行布局占位符号；影响范围：SettingsRow。
      SettingsRow: Symbol("SettingsRow"),
      // 绑定 SettingsInput 为可追踪输入标记符号；影响范围：SettingsInput。
      SettingsInput: SettingsInputTag,
      // 绑定 SettingsAction 为可追踪按钮标记符号；影响范围：SettingsAction。
      SettingsAction: SettingsActionTag,
      // 提供 FlatList 列表占位符号；影响范围：FlatList。
      FlatList: Symbol("FlatList"),
      // 提供 Icon 图标占位符号；影响范围：Icon。
      Icon: Symbol("Icon"),
      // 提供 Modal 弹窗占位符号；影响范围：Modal。
      Modal: Symbol("Modal"),
      // 提供 TextInput 文本输入占位符号；影响范围：TextInput。
      TextInput: Symbol("TextInput"),
      // 提供无副作用的 useToast 桩实现；影响范围：useToast。
      useToast: () => ({ show: () => {}, error: () => {} }),
    };

    // 定义宿主 settings.save / reload 函数桩；影响范围：useSettings 桩。
    const hostSave = async (nextValues: ContextHandoffSettings, revision: string): Promise<boolean> => {
      // 记录每次宿主持久化写入的完整配置与 revision；影响范围：writtenSettings。
      writtenSettings.push({ values: nextValues, revision });
      // 若宿主处于 ready 状态，同步更新最新配置并调度一次重渲染模拟真实 useSettings 刷新；影响范围：hostState。
      if (hostState.status === "ready") {
        // 以新写入的配置与递进版本号 r-next 刷新宿主就绪态；影响范围：hostState。
        hostState = { status: "ready", values: nextValues, revision: "r-next", saveError: null };
        // 标记需要再次渲染以模拟宿主状态推送；影响范围：renderScheduled。
        renderScheduled = true;
      }
      // 返回保存成功标志 true；影响范围：hostSave 返回值。
      return true;
    };
    // 提供空实现的宿主 settings.reload 异步桩；影响范围：hostReload。
    const hostReload = async (): Promise<void> => {};

    // 构造 @getpaseo/plugin/client SDK 桩模块；影响范围：clientStub。
    const clientStub = {
      // 暴露 useSettings Hook 返回当前宿主状态及 save/reload 回调；影响范围：useSettings。
      useSettings: () => ({
        // 展开当前模拟宿主状态（status/values/revision/saveError）；影响范围：hostState。
        ...hostState,
        // 挂载宿主保存回调桩；影响范围：save。
        save: hostSave,
        // 挂载宿主重载回调桩；影响范围：reload。
        reload: hostReload,
      }),
      // 暴露 useRpc Hook 按契约名称分发快照查询与分组保存桩；影响范围：useRpc。
      useRpc: (contract: { name: string }) => {
        // 匹配到快照查询 RPC 时直接返回初始快照；影响范围：getThresholdSnapshotRpc。
        if (contract.name === getThresholdSnapshotRpc.name) {
          // 返回异步函数解析初始快照数据；影响范围：getSnapshot 桩。
          return async () => initialSnapshot;
        }
        // 其余按保存阈值分组 RPC 处理，递增计数并返回受控延迟 Promise；影响范围：saveThresholdGroupRpc。
        return async () => {
          // 累加阈值保存 RPC 调用次数用于核验零多余 RPC；影响范围：saveThresholdRpcCalls。
          saveThresholdRpcCalls += 1;
          // 返回可由测试手动放行的延迟 Promise；影响范围：saveRpcDefer.promise。
          return saveRpcDefer.promise;
        };
      },
      // 暴露 usePaseo Hook 返回空的 provider/model/mode 列表以稳定进入纯文本输入分支；影响范围：usePaseo。
      usePaseo: () => ({
        // 构造空的 providers 能力对象迫使模式/思考强度走纯文本输入框分支；影响范围：providers。
        providers: {
          // 返回空可用提供方列表；影响范围：listAvailable。
          listAvailable: async () => ({ providers: [] }),
          // 返回空模型列表；影响范围：listModels。
          listModels: async () => ({ models: [] }),
          // 返回空模式列表使页面渲染纯文本模式输入框；影响范围：listModes。
          listModes: async () => ({ modes: [] }),
        },
      }),
    };

    // 构造最小可用 React Hooks 运行时桩以驱动真实 SettingsScreen 渲染周期；影响范围：reactStub。
    const reactStub = {
      // 模拟 React.useState，在首次分配时求值初值并支持函数式更新与 Object.is 去重；影响范围：useState。
      useState: <T,>(init: T | (() => T)) => {
        // 分配当前调用对应的 state 槽位索引；影响范围：idx。
        const idx = stateIdx++;
        // 仅在首次挂载该槽位时写入初始状态；影响范围：槽位初始化。
        if (idx >= stateSlots.length) {
          // 支持惰性初始化函数与普通初值；影响范围：stateSlots[idx]。
          stateSlots[idx] = typeof init === "function" ? (init as () => T)() : init;
        }
        // 构造绑定当前槽位的状态更新派发器；影响范围：setState。
        const setState = (updater: T | ((prev: T) => T)) => {
          // 读取槽位更新前的旧值；影响范围：prev。
          const prev = stateSlots[idx] as T;
          // 计算目标新状态（兼容函数式 updater 与直接值）；影响范围：next。
          const next = typeof updater === "function" ? (updater as (p: T) => T)(prev) : updater;
          // 仅当新旧状态不等时写入新值并标记重渲染；影响范围：变更检测。
          if (!Object.is(prev, next)) {
            // 更新槽位存储值；影响范围：stateSlots[idx]。
            stateSlots[idx] = next;
            // 请求下一轮刷新重渲染；影响范围：renderScheduled。
            renderScheduled = true;
          }
        };
        // 返回当前状态值与更新函数元组；影响范围：useState 返回值。
        return [stateSlots[idx] as T, setState] as const;
      },
      // 模拟 React.useRef，跨重渲染保持同一可变 { current } 对象引用；影响范围：useRef。
      useRef: <T,>(init: T) => {
        // 分配当前调用对应的 ref 槽位索引；影响范围：idx。
        const idx = refIdx++;
        // 仅在首次挂载时创建持久化 ref 容器；影响范围：槽位初始化。
        if (idx >= refSlots.length) {
          // 初始化 current 为传入初值；影响范围：refSlots[idx]。
          refSlots[idx] = { current: init };
        }
        // 返回稳定的 ref 容器对象；影响范围：useRef 返回值。
        return refSlots[idx] as { current: T };
      },
      // 模拟 React.useMemo，仅当依赖变更时重新求值 factory；影响范围：useMemo。
      useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => {
        // 分配当前调用对应的 memo 槽位索引；影响范围：idx。
        const idx = memoIdx++;
        // 读取上次缓存的 memo 记录；影响范围：prev。
        const prev = memoSlots[idx];
        // 首次挂载或依赖变化时重新计算并缓存；影响范围：依赖校验。
        if (!prev || depsChanged(prev.deps, deps)) {
          // 执行工厂函数并保存最新值与依赖数组；影响范围：memoSlots[idx]。
          memoSlots[idx] = { value: factory(), deps };
        }
        // 返回缓存的 memo 值；影响范围：useMemo 返回值。
        return memoSlots[idx].value as T;
      },
      // 模拟 React.useCallback，复用 useMemo 稳定缓存函数引用；影响范围：useCallback。
      useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) => {
        // 将函数本身作为 memo 值按 deps 缓存；影响范围：useCallback 返回值。
        return reactStub.useMemo(() => fn, deps);
      },
      // 模拟 React.useEffect，在依赖变化时登记待执行的副作用与旧清理句柄；影响范围：useEffect。
      useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
        // 分配当前调用对应的 effect 槽位索引；影响范围：idx。
        const idx = effectIdx++;
        // 读取上轮登记的 effect 记录；影响范围：prev。
        const prev = effectSlots[idx];
        // 首次挂载或依赖变化时标记该副作用待本轮渲染后冲洗执行；影响范围：pending 标记。
        if (!prev || depsChanged(prev.deps, deps)) {
          // 保存新副作用回调并保留前一次清理函数；影响范围：effectSlots[idx]。
          effectSlots[idx] = { deps, cleanup: prev?.cleanup, effect, pending: true };
        }
      },
    };

    // 解析 SettingsScreen 组件模块的绝对路径以便定向清缓存；影响范围：screenAbsPath。
    const screenAbsPath = req.resolve("../client/settings-screen");
    // 解析 models 模块绝对路径以便协同清理 require 缓存；影响范围：modelsAbsPath。
    const modelsAbsPath = req.resolve("../client/models");
    // 解析 option-picker 模块绝对路径以便协同清理 require 缓存；影响范围：optionPickerAbsPath。
    const optionPickerAbsPath = req.resolve("../client/option-picker");

    try {
      // 仅在本次测试作用域内拦截 SettingsScreen 依赖模块，并在 finally 中无条件恢复；影响范围：隔离桩。
      modInternals._load = (request: string, parent: unknown, isMain: boolean) => {
        // 拦截 react 导入返回测试态极简 Hook 桩；影响范围：react。
        if (request === "react") return reactStub;
        // 拦截 JSX 运行时导入返回保留 key 的轻量 VNode 工厂；影响范围：jsx-runtime。
        if (request === "react/jsx-runtime" || request === "react/jsx-dev-runtime") {
          // 返回兼容生产与开发 JSX 转换的工厂对象；影响范围：JSX 运行时。
          return {
            // 提供 Fragment 占位符号；影响范围：Fragment。
            Fragment: Symbol("Fragment"),
            // 绑定单子节点 JSX 构造函数；影响范围：jsx。
            jsx: createElement,
            // 绑定多子节点 JSX 构造函数；影响范围：jsxs。
            jsxs: createElement,
            // 绑定开发模式 JSX 构造函数；影响范围：jsxDEV。
            jsxDEV: createElement,
          };
        }
        // 拦截 react-native 导入返回轻量布局原语符号；影响范围：react-native。
        if (request === "react-native") {
          // 返回 View/Text/Pressable 占位符号集合；影响范围：RN 原语。
          return {
            // 提供 View 占位符号；影响范围：View。
            View: Symbol("View"),
            // 提供 Text 占位符号；影响范围：Text。
            Text: Symbol("Text"),
            // 提供 Pressable 占位符号；影响范围：Pressable。
            Pressable: Symbol("Pressable"),
          };
        }
        // 拦截插件客户端 SDK 返回状态与 RPC 桩；影响范围：@getpaseo/plugin/client。
        if (request === "@getpaseo/plugin/client") return clientStub;
        // 拦截插件 UI 组件库返回带 tag 的原语桩；影响范围：@getpaseo/plugin/client/ui。
        if (request === "@getpaseo/plugin/client/ui") return uiStub;
        // 其余未拦截模块委托给 Node 原始加载器解析；影响范围：originalLoad。
        return originalLoad.call(Module, request, parent, isMain);
      };
      // 清除 SettingsScreen 缓存以确保其绑定到当前测试桩；影响范围：require.cache。
      delete req.cache[screenAbsPath];
      // 清除 models 缓存以防跨测试残留引用；影响范围：require.cache。
      delete req.cache[modelsAbsPath];
      // 清除 option-picker 缓存以防跨测试残留引用；影响范围：require.cache。
      delete req.cache[optionPickerAbsPath];

      // 加载绑定了测试桩的真实 SettingsScreen 组件实现；影响范围：SettingsScreen。
      const { SettingsScreen } = req(screenAbsPath) as {
        SettingsScreen: (props: unknown) => VNode;
      };

      // 维护模拟真实 React key 生命周期的非受控输入框映射（仅在新挂载或 key 变化时用 initialValue 初始化可见值）；影响范围：mountedInputs。
      const mountedInputs = new Map<string, { visibleValue: string; props: Record<string, unknown> }>();
      // 保存最近一轮渲染树中收集到的全部 SettingsAction 按钮节点；影响范围：latestActions。
      let latestActions: VNode[] = [];
      const strategies = new Map<string, VNode>();

      // 递归收集当前渲染树中的 SettingsInput 与 SettingsAction 节点；影响范围：collectNodes。
      const collectNodes = (node: unknown, inputs: VNode[], actions: VNode[]) => {
        // 忽略空值与非对象叶子节点；影响范围：递归终止条件。
        if (!node || typeof node !== "object") return;
        // 遇到子节点数组时逐项递归遍历；影响范围：数组子节点。
        if (Array.isArray(node)) {
          // 遍历数组内每个子元素并收集控件；影响范围：数组遍历。
          for (const child of node) collectNodes(child, inputs, actions);
          // 数组处理完毕后返回；影响范围：提前返回。
          return;
        }
        // 将当前节点收窄为 VNode 结构读取 tag 与 props；影响范围：vnode。
        const vnode = node as VNode;
        // 若节点类型为 SettingsInputTag 则登记至输入框列表；影响范围：inputs。
        if (vnode.props?.label === "自动 Handoff 策略") strategies.set(String(vnode.props.title), vnode);
        if (vnode.type === SettingsInputTag) inputs.push(vnode);
        // 若节点类型为 SettingsActionTag 则登记至操作按钮列表；影响范围：actions。
        if (vnode.type === SettingsActionTag) actions.push(vnode);
        // 若节点包含 children 属性则继续向下遍历子树；影响范围：children 递归。
        if (vnode.props && "children" in vnode.props) {
          // 递归收集 children 内的目标控件节点；影响范围：子树遍历。
          collectNodes(vnode.props.children, inputs, actions);
        }
      };

      // 执行单轮渲染、刷新待执行副作用并同步维护真实非受控输入框挂载实例；影响范围：renderAndFlush。
      const renderAndFlush = async () => {
        // 最多迭代 8 轮渲染直到没有待冲洗的 state 更新；影响范围：渲染收敛循环。
        for (let pass = 0; pass < 8; pass += 1) {
          // 复位本轮重渲染调度标志；影响范围：renderScheduled。
          renderScheduled = false;
          // 复位本轮 useState 游标索引；影响范围：stateIdx。
          stateIdx = 0;
          // 复位本轮 useRef 游标索引；影响范围：refIdx。
          refIdx = 0;
          // 复位本轮 useMemo 游标索引；影响范围：memoIdx。
          memoIdx = 0;
          // 复位本轮 useEffect 游标索引；影响范围：effectIdx。
          effectIdx = 0;
          // 调用真实 SettingsScreen 生成本轮 JSX 虚拟树；影响范围：tree。
          const tree = SettingsScreen({
            // 传入组件所需的主题色板配置；影响范围：theme。
            theme: {
              // 提供 SettingsScreen 渲染所引用的语义颜色键；影响范围：colors。
              colors: {
                // 设置一级背景色；影响范围：surface0。
                surface0: "#000",
                // 设置二级卡片背景色；影响范围：surface1。
                surface1: "#111",
                // 设置主前景色；影响范围：foreground。
                foreground: "#fff",
                // 设置次级前景色；影响范围：foregroundMuted。
                foregroundMuted: "#888",
                // 设置危险状态色；影响范围：statusDanger。
                statusDanger: "#f00",
                // 设置告警状态色；影响范围：statusWarning。
                statusWarning: "#fa0",
                // 设置边框色；影响范围：border。
                border: "#333",
              },
            },
            // 传入非紧凑布局参数；影响范围：layout。
            layout: { compact: false },
          });
          // 初始化本轮收集的输入框节点列表；影响范围：inputs。
          const inputs: VNode[] = [];
          // 初始化本轮收集的操作按钮节点列表；影响范围：actions。
          const actions: VNode[] = [];
          // 遍历虚拟树提取本轮所有 SettingsInput 与 SettingsAction；影响范围：节点收集。
          collectNodes(tree, inputs, actions);
          // 缓存最新按钮列表供 pressAction 模拟点击；影响范围：latestActions。
          latestActions = actions;

          // 按 React key 协调非受控挂载实例：卸载缺席 key、保留同 key 可见值、新挂载按 initialValue 初始化；影响范围：mountedInputs。
          const seenKeys = new Set<string>();
          // 逐个协调本轮渲染出的非受控输入框节点；影响范围：inputs 循环。
          for (const inputNode of inputs) {
            // 提取完整 React key（回退至 label）；影响范围：fullKey。
            const fullKey = String(inputNode.key ?? inputNode.props.label);
            // 剥离末尾版本号后缀得到控件逻辑前缀；影响范围：prefix。
            const prefix = fullKey.replace(/-\d+$/, "");
            // 将当前 key 标记为本轮仍处于挂载树中；影响范围：seenKeys。
            seenKeys.add(fullKey);
            // 查询该完整 key 是否已存在挂载实例；影响范围：existing。
            const existing = mountedInputs.get(fullKey);
            // 仅在首次挂载或 key 递增重挂时按 initialValue 初始化可见文本；影响范围：新挂载分支。
            if (!existing) {
              // 注册新挂载实例并记录其初始可见文本与最新 props；影响范围：mountedInputs.set。
              mountedInputs.set(fullKey, {
                // 用 initialValue 初始化非受控输入框的用户可见内容；影响范围：visibleValue。
                visibleValue: String(inputNode.props.initialValue ?? ""),
                // 保存当前渲染周期传入的属性对象；影响范围：props。
                props: inputNode.props,
              });
            } else {
              // 保留用户已键入或已挂载的可见文本，仅刷新回调引用；影响范围：真实非受控语义。
              existing.props = inputNode.props;
            }
            // 移除同前缀旧 rev 的已卸载实例；影响范围：旧 key 清理。
            for (const oldKey of [...mountedInputs.keys()]) {
              // 若存在同前缀但版本 key 不同的旧实例则立即卸载；影响范围：旧版本清理。
              if (oldKey !== fullKey && oldKey.startsWith(`${prefix}-`)) {
                // 从已挂载映射中删除旧版本输入框；影响范围：mountedInputs.delete。
                mountedInputs.delete(oldKey);
              }
            }
          }
          // 当早退（loading/error）发生时，本轮不在树中的全部输入框必须真实卸载；影响范围：早退卸载。
          for (const existingKey of [...mountedInputs.keys()]) {
            // 若原已挂载 key 未出现在本轮树中则执行卸载清理；影响范围：缺席卸载。
            if (!seenKeys.has(existingKey)) {
              // 删除已从渲染树消失的输入框实例；影响范围：mountedInputs.delete。
              mountedInputs.delete(existingKey);
            }
          }

          // 遍历并执行本轮标记为待触发的 useEffect 副作用；影响范围：副作用冲洗。
          for (const slot of effectSlots) {
            // 仅处理 pending 为 true 的已变更副作用；影响范围：slot.pending。
            if (slot.pending) {
              // 清除待执行标记防止重复运行；影响范围：slot.pending。
              slot.pending = false;
              // 若存在前一次副作用清理函数则先执行清理；影响范围：slot.cleanup。
              if (typeof slot.cleanup === "function") slot.cleanup();
              // 执行副作用函数并登记新返回的清理句柄；影响范围：slot.effect。
              slot.cleanup = slot.effect();
            }
          }
          // 让出一轮微任务队列以冲洗异步 RPC/Promise 回调；影响范围：微任务冲洗 1。
          await Promise.resolve();
          // 再让出一轮微任务队列确保链式 await 状态更新落盘；影响范围：微任务冲洗 2。
          await Promise.resolve();
          // 若期间未再触发 setState 则退出渲染收敛循环；影响范围：收敛退出。
          if (!renderScheduled) break;
        }
      };

      // 辅助函数：按 key 前缀查找当前挂载输入框；影响范围：输入仿真与断言。
      const findMountedByPrefix = (prefix: string) => {
        // 遍历当前全部已挂载输入框查找匹配前缀的实例；影响范围：mountedInputs 遍历。
        for (const [k, entry] of mountedInputs.entries()) {
          // 命中前缀匹配的挂载实例时返回带 key 的详情对象；影响范围：前缀匹配。
          if (k.startsWith(`${prefix}-`)) return { key: k, ...entry };
        }
        // 未找到对应前缀挂载实例时立即抛错暴露卸载异常；影响范围：缺失报错。
        throw new Error(`Expected mounted input for prefix ${prefix}`);
      };
      // 辅助函数：模拟用户在指定输入框键入文本并冲洗重渲染；影响范围：typeByPrefix。
      const typeByPrefix = async (prefix: string, text: string) => {
        // 定位目标前缀当前处于挂载态的输入框实例；影响范围：entry。
        const entry = findMountedByPrefix(prefix);
        // 获取该实例的可变存储记录以更新用户可见文本；影响范围：target。
        const target = mountedInputs.get(entry.key)!;
        // 模拟原生输入框受用户键入影响直接更新可见值；影响范围：visibleValue。
        target.visibleValue = text;
        // 触发组件传入的 onChangeText 回调同步父级草稿 state/ref；影响范围：onChangeText。
        (target.props.onChangeText as (v: string) => void)(text);
        // 冲洗由输入触发的状态更新与重渲染周期；影响范围：renderAndFlush。
        await renderAndFlush();
      };
      // 辅助函数：按按钮文案查找并点击 SettingsAction；影响范围：pressAction。
      const pressAction = async (actionLabel: string) => {
        // 在最新渲染树收集的按钮中按 actionLabel 精确查找目标操作；影响范围：btn。
        const btn = latestActions.find((a) => a.props.actionLabel === actionLabel);
        // 断言目标按钮当前存在于渲染树中；影响范围：按钮存在性。
        assert.ok(btn, `Action button ${actionLabel} should exist`);
        // 触发按钮的 onPress 回调发起保存或动作；影响范围：onPress。
        (btn.props.onPress as () => void)();
        // 冲洗点击后产生的异步请求与重渲染状态；影响范围：renderAndFlush。
        await renderAndFlush();
      };

      // 1) 初始 ready(r1) 挂载并完成首屏快照加载；影响范围：r1 初态。
      await renderAndFlush();
      // 断言首屏快照加载后主 Handoff 输入框可见初始值为 300000；影响范围：main-handoff 初值。
      assert.equal(findMountedByPrefix("main-handoff").visibleValue, "300000");
      // 断言首屏快照加载后子 Handoff 输入框可见初始值为 260000；影响范围：sub-handoff 初值。
      assert.equal(findMountedByPrefix("sub-handoff").visibleValue, "260000");

      // 2) 用户依次编辑 5 个非阈值输入框以及主/子两组阈值输入框；影响范围：混合编辑。
      // 记录键入前主模式输入框的 React key 以便校验打字不重挂；影响范围：beforeModeKey。
      const beforeModeKey = findMountedByPrefix("main-mode").key;
      // 在主模式输入框键入用户新值 typed-mode；影响范围：main-mode 草稿。
      await typeByPrefix("main-mode", "typed-mode");
      // 在主思考强度输入框键入用户新值 typed-think；影响范围：main-thinking 草稿。
      await typeByPrefix("main-thinking", "typed-think");
      // 在子模式输入框键入用户新值 typed-sub-mode；影响范围：sub-mode 草稿。
      await typeByPrefix("sub-mode", "typed-sub-mode");
      // 在子思考强度输入框键入用户新值 typed-sub-think；影响范围：sub-thinking 草稿。
      await typeByPrefix("sub-thinking", "typed-sub-think");
      // 在延迟归档输入框键入用户新值 45；影响范围：archive-delay 草稿。
      await typeByPrefix("archive-delay", "45");
      // 校验正常打字绝不递增 key 重挂丢光标；影响范围：光标稳定性。
      assert.equal(findMountedByPrefix("main-mode").key, beforeModeKey);
      // 在主 Handoff 阈值输入框键入 333000；影响范围：main-handoff 草稿。
      await typeByPrefix("main-handoff", "333000");
      // 在主 /compact 阈值输入框键入 383000；影响范围：main-compact 草稿。
      await typeByPrefix("main-compact", "383000");
      // 在子 Handoff 阈值输入框键入 273000；影响范围：sub-handoff 草稿。
      await typeByPrefix("sub-handoff", "273000");
      // 在子 /compact 阈值输入框键入 323000；影响范围：sub-compact 草稿。
      await typeByPrefix("sub-compact", "323000");

      // 3) 点击保存主分组阈值（RPC 挂起），随即宿主瞬变为 loading 触发整页早退卸载全部输入框；影响范围：loading 早退卸载。
      // 点击主 Agent 阈值保存按钮发起 RPC 请求并保持挂起；影响范围：saveThresholdGroupRpc。
      await pressAction("保存并同步主 Agent 阈值");
      // 断言主阈值保存按钮恰好触发 1 次阈值 RPC 调用；影响范围：saveThresholdRpcCalls。
      assert.equal(saveThresholdRpcCalls, 1);
      // 将宿主设置状态切换为 loading 模拟异步重载窗口；影响范围：hostState。
      hostState = { status: "loading", saveError: null };
      // 触发重渲染使页面进入 loading 早退分支；影响范围：renderAndFlush。
      await renderAndFlush();
      // 断言 loading 早退期间全部 9 个非受控输入框均已真实卸载；影响范围：mountedInputs.size。
      assert.equal(mountedInputs.size, 0, "all inputs must unmount during loading early return");

      // 4) RPC 在 loading 期间返回 ok:true：验证 P1-S5 回退使用 r1 锁定文档持久化完整设置；影响范围：P1-S5 回退。
      // 放行挂起的阈值保存 RPC 返回主组新生效快照；影响范围：saveRpcDefer.resolve。
      saveRpcDefer.resolve({
        // 标记服务端 .env 写盘成功；影响范围：ok。
        ok: true,
        // 标记 launchctl 同步成功；影响范围：launchctlSynced。
        launchctlSynced: true,
        // 构造保存后的权威阈值快照；影响范围：snapshot。
        snapshot: makeSnapshot({
          // 更新主分组权威快照为 333000/383000（来源 process.env）；影响范围：snapshot.main。
          main: { handoffTokens: 333_000, compactTokens: 383_000, handoffSource: "process.env", compactSource: "process.env", hasDrift: false },
          // 保持子分组权威快照仍为 260000/310000（来源 env-file）；影响范围：snapshot.sub。
          sub: { handoffTokens: 260_000, compactTokens: 310_000, handoffSource: "env-file", compactSource: "env-file", hasDrift: false },
        }),
      });
      // 冲洗 RPC 返回后的宿主持久化与状态重渲染；影响范围：renderAndFlush。
      await renderAndFlush();
      // 断言在宿主 loading 期间仍通过预锁定文档触发了 1 次完整 settings.save；影响范围：writtenSettings.length。
      assert.equal(writtenSettings.length, 1);
      // 断言该次宿主持久化使用的乐观锁版本精确为进入 RPC 前捕获的 r1；影响范围：writtenSettings[0].revision。
      assert.equal(writtenSettings[0].revision, "r1");
      // 断言落盘文档中的主 Handoff 阈值已更新为 333000；影响范围：mainHandoffTokens。
      assert.equal(writtenSettings[0].values.mainHandoffTokens, 333_000);
      // 断言落盘文档中的主 /compact 阈值已更新为 383000；影响范围：mainCompactTokens。
      assert.equal(writtenSettings[0].values.mainCompactTokens, 383_000);

      // 5) 宿主恢复为 ready(r2)（r2 仅含刚保存的阈值新值，非阈值字段仍为 r1 旧值），整页重新挂载所有输入框；影响范围：P1-S7 重挂恢复。
      // 模拟宿主从 loading 恢复至包含最新 r2 配置文档的 ready 状态；影响范围：hostState。
      hostState = {
        // 切回宿主就绪状态 ready；影响范围：hostState.status。
        status: "ready",
        // 复用首轮保存写入的完整文档（其中非阈值字段仍为 r1 旧值）；影响范围：hostState.values。
        values: writtenSettings[0].values,
        // 推进宿主配置版本号至 r2；影响范围：hostState.revision。
        revision: "r2",
        // 清空宿主保存错误标志；影响范围：hostState.saveError。
        saveError: null,
      };
      // 触发重渲染使全部 9 个输入框从卸载态重新挂载；影响范围：renderAndFlush。
      await renderAndFlush();

      // 断言重挂后主模式输入框的可见文本保持为用户键入的 typed-mode；影响范围：main-mode visibleValue。
      assert.equal(findMountedByPrefix("main-mode").visibleValue, "typed-mode");
      // 断言重挂后主模式输入框传给原语的 initialValue 绑定为 typed-mode；影响范围：main-mode initialValue。
      assert.equal(findMountedByPrefix("main-mode").props.initialValue, "typed-mode");
      // 断言重挂后主思考强度输入框的可见文本保持为用户键入的 typed-think；影响范围：main-thinking visibleValue。
      assert.equal(findMountedByPrefix("main-thinking").visibleValue, "typed-think");
      // 断言重挂后主思考强度输入框传给原语的 initialValue 绑定为 typed-think；影响范围：main-thinking initialValue。
      assert.equal(findMountedByPrefix("main-thinking").props.initialValue, "typed-think");
      // 断言重挂后子模式输入框的可见文本保持为用户键入的 typed-sub-mode；影响范围：sub-mode visibleValue。
      assert.equal(findMountedByPrefix("sub-mode").visibleValue, "typed-sub-mode");
      // 断言重挂后子模式输入框传给原语的 initialValue 绑定为 typed-sub-mode；影响范围：sub-mode initialValue。
      assert.equal(findMountedByPrefix("sub-mode").props.initialValue, "typed-sub-mode");
      // 断言重挂后子思考强度输入框的可见文本保持为用户键入的 typed-sub-think；影响范围：sub-thinking visibleValue。
      assert.equal(findMountedByPrefix("sub-thinking").visibleValue, "typed-sub-think");
      // 断言重挂后子思考强度输入框传给原语的 initialValue 绑定为 typed-sub-think；影响范围：sub-thinking initialValue。
      assert.equal(findMountedByPrefix("sub-thinking").props.initialValue, "typed-sub-think");
      // 断言重挂后延迟归档输入框的可见文本保持为用户键入的 45；影响范围：archive-delay visibleValue。
      assert.equal(findMountedByPrefix("archive-delay").visibleValue, "45");
      // 断言重挂后延迟归档输入框传给原语的 initialValue 绑定为 45；影响范围：archive-delay initialValue。
      assert.equal(findMountedByPrefix("archive-delay").props.initialValue, "45");

      // 断言重挂后主 Handoff 阈值输入框的可见文本更新为已保存新值 333000；影响范围：main-handoff visibleValue。
      assert.equal(findMountedByPrefix("main-handoff").visibleValue, "333000");
      // 断言重挂后主 Handoff 阈值输入框传给原语的 initialValue 为 333000；影响范围：main-handoff initialValue。
      assert.equal(findMountedByPrefix("main-handoff").props.initialValue, "333000");
      // 断言重挂后主 /compact 阈值输入框的可见文本更新为已保存新值 383000；影响范围：main-compact visibleValue。
      assert.equal(findMountedByPrefix("main-compact").visibleValue, "383000");
      // 断言重挂后主 /compact 阈值输入框传给原语的 initialValue 为 383000；影响范围：main-compact initialValue。
      assert.equal(findMountedByPrefix("main-compact").props.initialValue, "383000");
      // 断言重挂后子 Handoff 阈值输入框保留未提交脏草稿 273000；影响范围：sub-handoff visibleValue。
      assert.equal(findMountedByPrefix("sub-handoff").visibleValue, "273000");
      // 断言重挂后子 Handoff 阈值输入框传给原语的 initialValue 为 273000；影响范围：sub-handoff initialValue。
      assert.equal(findMountedByPrefix("sub-handoff").props.initialValue, "273000");
      // 断言重挂后子 /compact 阈值输入框保留未提交脏草稿 323000；影响范围：sub-compact visibleValue。
      assert.equal(findMountedByPrefix("sub-compact").visibleValue, "323000");
      // 断言重挂后子 /compact 阈值输入框传给原语的 initialValue 为 323000；影响范围：sub-compact initialValue。
      assert.equal(findMountedByPrefix("sub-compact").props.initialValue, "323000");

      // 6) 点击 3 个非阈值独立保存按钮，验证纯文本持久化与零额外阈值 RPC；影响范围：提交与显示一致性。
      // 点击保存延迟归档设置按钮提交 archiveDelayMinutes 草稿；影响范围：保存延迟归档设置。
      await pressAction("保存延迟归档设置");
      // 点击保存主 Agent 文本项按钮提交主模式与主思考强度草稿；影响范围：保存主 Agent 文本项。
      await pressAction("保存主 Agent 文本项");
      // 点击保存子 Agent 文本项按钮提交子模式与子思考强度草稿；影响范围：保存子 Agent 文本项。
      await pressAction("保存子 Agent 文本项");
      // 断言全部非阈值保存完成后总阈值 RPC 调用次数仍严格保持为 1（零多余 RPC）；影响范围：saveThresholdRpcCalls。
      assert.equal(saveThresholdRpcCalls, 1);
      // 断言宿主 settings.save 累计写入次数精确为 4（1 次主阈值 + 3 次非阈值）；影响范围：writtenSettings.length。
      assert.equal(writtenSettings.length, 4);
      // 提取第 4 次宿主持久化保存的最终配置文档用于逐字段核验；影响范围：finalValues。
      const finalValues = writtenSettings[3].values;
      // 断言最终落盘的延迟归档分钟数为用户键入的 45；影响范围：finalValues.archiveDelayMinutes。
      assert.equal(finalValues.archiveDelayMinutes, 45);
      // 断言最终落盘的主 Agent 模式文本为用户键入的 typed-mode；影响范围：finalValues.mainHandoffModeId。
      assert.equal(finalValues.mainHandoffModeId, "typed-mode");
      // 断言最终落盘的主 Agent 思考强度文本为用户键入的 typed-think；影响范围：finalValues.mainHandoffThinkingOptionId。
      assert.equal(finalValues.mainHandoffThinkingOptionId, "typed-think");
      // 断言最终落盘的子 Agent 模式文本为用户键入的 typed-sub-mode；影响范围：finalValues.subHandoffModeId。
      assert.equal(finalValues.subHandoffModeId, "typed-sub-mode");
      // 断言最终落盘的子 Agent 思考强度文本为用户键入的 typed-sub-think；影响范围：finalValues.subHandoffThinkingOptionId。
      assert.equal(finalValues.subHandoffThinkingOptionId, "typed-sub-think");
      // 断言最终落盘的主 Handoff 阈值仍保留已保存值 333000；影响范围：finalValues.mainHandoffTokens。
      assert.equal(finalValues.mainHandoffTokens, 333_000);
      // 断言最终落盘的主 /compact 阈值仍保留已保存值 383000；影响范围：finalValues.mainCompactTokens。
      assert.equal(finalValues.mainCompactTokens, 383_000);

      // 调用真实 SettingsScreen 选择器，检查宿主 save 收到的全量文档、revision 及重新渲染值。
      for (const [role, choice] of [["主", "new-session"], ["子", "in-place"]] as const) {
        const key = `选择${role} Agent 自动 Handoff 策略`;
        const picker = strategies.get(key)!;
        (picker.props.onSelect as (value: string) => void)(choice);
        await renderAndFlush();
        assert.equal(strategies.get(key)!.props.value, choice);
        assert.equal(writtenSettings.at(-1)!.revision, "r-next");
      }
      assert.deepEqual(writtenSettings.at(-1)!.values, {
        ...finalValues, mainHandoffStrategy: "new-session", subHandoffStrategy: "in-place",
      });
      assert.equal(saveThresholdRpcCalls, 1);
    } finally {
      // 清理测试作用域模块加载器与缓存，确保后续测试不受影响；影响范围：测试隔离。
      // 恢复 Node Module._load 原始模块加载器；影响范围：modInternals._load。
      modInternals._load = originalLoad;
      // 移除 SettingsScreen 模块缓存防止污染后续测试；影响范围：require.cache。
      delete req.cache[screenAbsPath];
      // 移除 models 模块缓存防止污染后续测试；影响范围：require.cache。
      delete req.cache[modelsAbsPath];
      // 移除 option-picker 模块缓存防止污染后续测试；影响范围：require.cache。
      delete req.cache[optionPickerAbsPath];
    }
  });

  // 静态契约用例：核查 settings-screen.tsx 绑定 RPC Hook、选择性非阈值同步、inputRevision key 与重试按钮；影响范围：SettingsScreen。
  it("verifies settings-screen.tsx wires RPC hooks, selective non-threshold sync, inputRevision keys, and retry action", () => {
    // 定位 settings-screen.tsx 源码绝对路径；影响范围：screenPath。
    const screenPath = path.resolve(import.meta.dirname, "../client/settings-screen.tsx");
    // 读取 settings-screen.tsx 完整源码文本供静态正则断言；影响范围：screenSrc。
    const screenSrc = fs.readFileSync(screenPath, "utf8");

    // 断言视图层绑定只读权威快照 RPC；影响范围：getThresholdSnapshotRpc。
    assert.match(screenSrc, /useRpc\(getThresholdSnapshotRpc\)/);
    // 断言视图层绑定按组保存并同步阈值 RPC；影响范围：saveThresholdGroupRpc。
    assert.match(screenSrc, /useRpc\(saveThresholdGroupRpc\)/);
    // 断言视图层接入非阈值字段选择性同步纯函数；影响范围：computeSelectiveNonThresholdSync。
    assert.match(screenSrc, /computeSelectiveNonThresholdSync/);
    // 断言主 Handoff 输入框使用 mainInputRev 驱动 React key 仅在权威刷新时重挂；影响范围：main-handoff key。
    assert.match(screenSrc, /key=\{`main-handoff-\$\{mainInputRev\}`\}/);
    // 断言主 Handoff 输入框将 initialValue 绑定至实时草稿 mainHandoffDraft（P1-S7）；影响范围：main-handoff initialValue。
    assert.match(screenSrc, /initialValue=\{mainHandoffDraft\}/);
    // 断言主 /compact 输入框使用 mainInputRev 驱动 React key；影响范围：main-compact key。
    assert.match(screenSrc, /key=\{`main-compact-\$\{mainInputRev\}`\}/);
    // 断言主 /compact 输入框将 initialValue 绑定至实时草稿 mainCompactDraft；影响范围：main-compact initialValue。
    assert.match(screenSrc, /initialValue=\{mainCompactDraft\}/);
    // 断言子 Handoff 输入框使用 subInputRev 驱动 React key；影响范围：sub-handoff key。
    assert.match(screenSrc, /key=\{`sub-handoff-\$\{subInputRev\}`\}/);
    // 断言子 Handoff 输入框将 initialValue 绑定至实时草稿 subHandoffDraft；影响范围：sub-handoff initialValue。
    assert.match(screenSrc, /initialValue=\{subHandoffDraft\}/);
    // 断言子 /compact 输入框使用 subInputRev 驱动 React key；影响范围：sub-compact key。
    assert.match(screenSrc, /key=\{`sub-compact-\$\{subInputRev\}`\}/);
    // 断言子 /compact 输入框将 initialValue 绑定至实时草稿 subCompactDraft；影响范围：sub-compact initialValue。
    assert.match(screenSrc, /initialValue=\{subCompactDraft\}/);
    // 断言延迟归档输入框使用 nonThresholdRevs.archiveDelayDraft 驱动 React key（P1-S7）；影响范围：archive-delay key。
    assert.match(screenSrc, /key=\{`archive-delay-\$\{nonThresholdRevs\.archiveDelayDraft\}`\}/);
    // 断言延迟归档输入框将 initialValue 绑定至实时草稿 nonThresholdDrafts.archiveDelayDraft；影响范围：archive-delay initialValue。
    assert.match(screenSrc, /initialValue=\{nonThresholdDrafts\.archiveDelayDraft\}/);
    // 断言主模式输入框使用 nonThresholdRevs.mainModeDraft 驱动 React key；影响范围：main-mode key。
    assert.match(screenSrc, /key=\{`main-mode-\$\{nonThresholdRevs\.mainModeDraft\}`\}/);
    // 断言主模式输入框将 initialValue 绑定至实时草稿 nonThresholdDrafts.mainModeDraft；影响范围：main-mode initialValue。
    assert.match(screenSrc, /initialValue=\{nonThresholdDrafts\.mainModeDraft\}/);
    // 断言主思考强度输入框使用 nonThresholdRevs.mainThinkingDraft 驱动 React key；影响范围：main-thinking key。
    assert.match(screenSrc, /key=\{`main-thinking-\$\{nonThresholdRevs\.mainThinkingDraft\}`\}/);
    // 断言主思考强度输入框将 initialValue 绑定至实时草稿 nonThresholdDrafts.mainThinkingDraft；影响范围：main-thinking initialValue。
    assert.match(screenSrc, /initialValue=\{nonThresholdDrafts\.mainThinkingDraft\}/);
    // 断言子模式输入框使用 nonThresholdRevs.subModeDraft 驱动 React key；影响范围：sub-mode key。
    assert.match(screenSrc, /key=\{`sub-mode-\$\{nonThresholdRevs\.subModeDraft\}`\}/);
    // 断言子模式输入框将 initialValue 绑定至实时草稿 nonThresholdDrafts.subModeDraft；影响范围：sub-mode initialValue。
    assert.match(screenSrc, /initialValue=\{nonThresholdDrafts\.subModeDraft\}/);
    // 断言子思考强度输入框使用 nonThresholdRevs.subThinkingDraft 驱动 React key；影响范围：sub-thinking key。
    assert.match(screenSrc, /key=\{`sub-thinking-\$\{nonThresholdRevs\.subThinkingDraft\}`\}/);
    // 断言子思考强度输入框将 initialValue 绑定至实时草稿 nonThresholdDrafts.subThinkingDraft；影响范围：sub-thinking initialValue。
    assert.match(screenSrc, /initialValue=\{nonThresholdDrafts\.subThinkingDraft\}/);
    // 断言保存中互斥锁定主/子两组阈值保存按钮；影响范围：防重入 disabled。
    assert.match(screenSrc, /disabled=\{savingGroup !== null\}/);
    // 断言保留失败重试按钮文案；影响范围：重试获取生效阈值。
    assert.match(screenSrc, /重试获取生效阈值/);
    // 断言保留主分组阈值保存按钮文案；影响范围：保存并同步主 Agent 阈值。
    assert.match(screenSrc, /保存并同步主 Agent 阈值/);
    // 断言保留子分组阈值保存按钮文案；影响范围：保存并同步子 Agent 阈值。
    assert.match(screenSrc, /保存并同步子 Agent 阈值/);
    // 断言保留主分组纯文本保存按钮文案；影响范围：保存主 Agent 模式与思考强度文本。
    assert.match(screenSrc, /保存主 Agent 模式与思考强度文本/);
    // 断言保留子分组纯文本保存按钮文案；影响范围：保存子 Agent 模式与思考强度文本。
    assert.match(screenSrc, /保存子 Agent 模式与思考强度文本/);
    // 断言视图层绝不直接读取 storedSettings 中的阈值字段冒充权威快照；影响范围：TC-CHTS-03。
    assert.doesNotMatch(screenSrc, /values\.(main|sub)(Handoff|Compact)Tokens/);
  });
});
