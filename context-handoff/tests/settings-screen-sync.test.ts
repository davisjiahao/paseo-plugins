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

  it("P1-S4 probe: restores retry entry, emits error toast, triggers reload, and releases lock when settingsApi.save throws synchronously (mounted & unmounted)", async () => {
    // 变体 1：首次失败 → 重试 A 挂起 → B 的 RPC 成功 → settingsApi.save 同步抛错 → 放行 A；业务背景：CR R2 P1-S4 残留收口；影响范围：同步抛错恢复。
    const syncThrowHarness = createHarness();
    // 模拟首次加载快照失败，进入 snapshot=null, error 非空态；影响范围：初始失败态。
    await executeLoadThresholdSnapshot({
      refs: syncThrowHarness.refs,
      getSnapshotRpc: async () => {
        throw new Error("首次连接失败");
      },
      ...syncThrowHarness.loadCallbacks,
    });
    // 点击重试 A 并通过 Deferred 挂起，使视图进入 loading=true, error=null, snapshot=null；影响范围：挂起重试 A。
    const retryADefer = createDeferred<ThresholdSnapshot>();
    const retryAPromise = executeLoadThresholdSnapshot({
      refs: syncThrowHarness.refs,
      getSnapshotRpc: () => retryADefer.promise,
      ...syncThrowHarness.loadCallbacks,
    });
    assert.equal(syncThrowHarness.getSnapshotView().loading, true);
    assert.equal(syncThrowHarness.getSnapshotView().error, null);
    assert.equal(syncThrowHarness.getSnapshotView().snapshot, null);

    // 填写合法主阈值并发起保存 B，令 saveGroupRpc 成功但 settingsApi.save 同步抛错；影响范围：同步抛错探针。
    syncThrowHarness.typeInput("main", "handoff", "336000");
    syncThrowHarness.typeInput("main", "compact", "386000");
    let syncThrowReloadCount = 0;
    await executeSaveThresholdGroup({
      group: "main",
      handoffRaw: syncThrowHarness.getDrafts().main.handoff,
      compactRaw: syncThrowHarness.getDrafts().main.compact,
      refs: syncThrowHarness.refs,
      getLatestSettings: () => syncThrowHarness.getCurrentSettings(),
      getSaveErrorMessage: syncThrowHarness.getSaveErrorMessage,
      settingsApi: {
        // 模拟宿主 settings.save 在返回 Promise 前直接同步抛出异常；影响范围：P1-S4 同步抛错分支。
        save: () => {
          throw new Error("宿主配置写入同步异常");
        },
        reload: async () => {
          syncThrowReloadCount += 1;
        },
      },
      saveGroupRpc: async () => ({
        ok: true,
        launchctlSynced: true,
        snapshot: makeSnapshot(),
      }),
      toast: syncThrowHarness.toast,
      ...syncThrowHarness.saveCallbacks,
    });

    // 断言已解除 loading 态，防止卡死在 loading=true, error=null, snapshot=null；影响范围：loading 解除。
    assert.equal(syncThrowHarness.getSnapshotView().loading, false);
    // 断言快照保持为 null 且恢复非空 error 使重试按钮重新可见；影响范围：重试入口恢复。
    assert.equal(syncThrowHarness.getSnapshotView().snapshot, null);
    assert.ok(
      syncThrowHarness.getSnapshotView().error !== null &&
        syncThrowHarness.getSnapshotView().error!.includes("宿主配置写入同步异常"),
    );
    // 断言弹出 1 次 error toast 告知用户失败原因；影响范围：error toast。
    assert.equal(syncThrowHarness.getToasts().length, 1);
    assert.equal(syncThrowHarness.getToasts()[0].kind, "error");
    assert.equal(syncThrowHarness.getToasts()[0].message, "宿主配置写入同步异常");
    // 断言触发了 1 次 settingsApi.reload() 对齐最新配置状态；影响范围：reload 调用。
    assert.equal(syncThrowReloadCount, 1);
    // 断言 finally 正确释放互斥锁与 UI 保存中态；影响范围：锁释放。
    assert.equal(syncThrowHarness.refs.savingGroupRef.current, null);
    assert.equal(syncThrowHarness.getSavingGroup(), null);

    // 放行被作废的重试 A 回包，断言不会覆盖刚恢复的重试错误态；影响范围：stale read 隔离。
    retryADefer.resolve(makeSnapshot());
    await retryAPromise;
    assert.equal(syncThrowHarness.getSnapshotView().loading, false);
    assert.equal(syncThrowHarness.getSnapshotView().snapshot, null);
    assert.ok(syncThrowHarness.getSnapshotView().error !== null);

    // 变体 2：卸载态下 settingsApi.save 同步抛错必须静默吸收、零 UI 写入、零 reload 且释放互斥锁；影响范围：卸载态同步抛错。
    const unmountedSyncHarness = createHarness();
    unmountedSyncHarness.typeInput("sub", "handoff", "276000");
    unmountedSyncHarness.typeInput("sub", "compact", "326000");
    const unmountedRpcDefer = createDeferred<{ ok: true; launchctlSynced: true; snapshot: ThresholdSnapshot }>();
    let unmountedReloadCount = 0;
    const unmountedPromise = executeSaveThresholdGroup({
      group: "sub",
      handoffRaw: unmountedSyncHarness.getDrafts().sub.handoff,
      compactRaw: unmountedSyncHarness.getDrafts().sub.compact,
      refs: unmountedSyncHarness.refs,
      getLatestSettings: () => unmountedSyncHarness.getCurrentSettings(),
      getSaveErrorMessage: unmountedSyncHarness.getSaveErrorMessage,
      settingsApi: {
        // 模拟组件已卸载后宿主 settings.save 同步抛出异常；影响范围：卸载态同步异常。
        save: () => {
          throw new Error("卸载后宿主同步抛错");
        },
        reload: async () => {
          unmountedReloadCount += 1;
        },
      },
      saveGroupRpc: () => unmountedRpcDefer.promise,
      toast: unmountedSyncHarness.toast,
      ...unmountedSyncHarness.saveCallbacks,
    });
    // RPC 挂起期间模拟组件卸载；影响范围：unmountedRef。
    unmountedSyncHarness.refs.unmountedRef.current = true;
    unmountedRpcDefer.resolve({ ok: true, launchctlSynced: true, snapshot: makeSnapshot() });
    await unmountedPromise;
    // 断言卸载态同步抛错零 UI 写入（包括无 toast、无 setSnapshotView、无 setSavingGroup）；影响范围：零 UI 写。
    assert.deepEqual(unmountedSyncHarness.getUiWritesAfterUnmount(), []);
    // 断言卸载态零 reload 调用；影响范围：零副作用。
    assert.equal(unmountedReloadCount, 0);
    // 断言互斥锁已正常释放；影响范围：savingGroupRef。
    assert.equal(unmountedSyncHarness.refs.savingGroupRef.current, null);
  });

  it("P1-S5: falls back to pre-RPC captured ready doc when host settings becomes null, handles conflicts, and blocks pre-RPC non-ready", async () => {
    // 变体 1：ready(r1) 发起 RPC → 阻塞 RPC → getLatestSettings() 瞬变为 null → 放行 ok:true，仍须触发 1 次完整文档 settings.save；影响范围：P1-S5 变体 1。
    const harness = createHarness({ mainHandoffModeId: "plan" }, "r1");
    harness.typeInput("main", "handoff", "332000");
    harness.typeInput("main", "compact", "382000");
    const rpcDefer = createDeferred<{ ok: true; launchctlSynced: true; snapshot: ThresholdSnapshot }>();
    const savedCalls: Array<{ values: ContextHandoffSettings; revision: string }> = [];

    const savePromise = executeSaveThresholdGroup({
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
    const stateSlots: unknown[] = [];
    const refSlots: Array<{ current: unknown }> = [];
    const memoSlots: Array<{ value: unknown; deps: readonly unknown[] | undefined }> = [];
    const effectSlots: Array<{
      deps: readonly unknown[] | undefined;
      cleanup: (() => void) | void;
      effect: () => void | (() => void);
      pending: boolean;
    }> = [];
    let stateIdx = 0;
    let refIdx = 0;
    let memoIdx = 0;
    let effectIdx = 0;
    let renderScheduled = false;

    // 比较依赖数组是否发生变化，驱动 useMemo/useCallback/useEffect 精确重算；影响范围：depsChanged。
    const depsChanged = (prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean => {
      if (!prev || !next || prev.length !== next.length) return true;
      for (let i = 0; i < prev.length; i += 1) {
        if (!Object.is(prev[i], next[i])) return true;
      }
      return false;
    };

    // 定义可切换的宿主 settings 状态机桩，支持 ready(r1) -> loading -> ready(r2) 瞬变；影响范围：useSettings 桩。
    let hostState:
      | { status: "loading"; saveError: string | null }
      | { status: "ready"; values: ContextHandoffSettings; revision: string; saveError: string | null } = {
      status: "ready",
      values: {
        ...DEFAULT_SETTINGS,
        mainHandoffModeId: "old-mode",
        mainHandoffThinkingOptionId: "old-think",
        subHandoffModeId: "old-sub-mode",
        subHandoffThinkingOptionId: "old-sub-think",
        archiveDelayMinutes: 30,
      },
      revision: "r1",
      saveError: null,
    };

    // 记录所有宿主持久化与 RPC 调用以核验 P1-S5 回退与零多余 RPC 契约；影响范围：测试断言。
    const writtenSettings: Array<{ values: ContextHandoffSettings; revision: string }> = [];
    let saveThresholdRpcCalls = 0;
    const saveRpcDefer = createDeferred<{ ok: true; launchctlSynced: true; snapshot: ThresholdSnapshot }>();
    const initialSnapshot = makeSnapshot({
      main: { handoffTokens: 300_000, compactTokens: 350_000, handoffSource: "env-file", compactSource: "env-file", hasDrift: false },
      sub: { handoffTokens: 260_000, compactTokens: 310_000, handoffSource: "env-file", compactSource: "env-file", hasDrift: false },
    });

    // 定义 JSX 树节点类型，保留 type、key 与 props 用于追踪控件挂载实例；影响范围：JSX 运行时桩。
    type VNode = { type: unknown; key: string | null; props: Record<string, unknown> };
    const createElement = (type: unknown, props: Record<string, unknown> | null, key?: string): VNode => ({
      type,
      key: key ?? null,
      props: props ?? {},
    });

    // 定义各 UI 原语标记符号以便在 JSX 树中精确识别 SettingsInput 与 SettingsAction；影响范围：UI 桩。
    const SettingsInputTag = Symbol("SettingsInput");
    const SettingsActionTag = Symbol("SettingsAction");
    const uiStub = {
      ScrollView: Symbol("ScrollView"),
      SettingsSection: Symbol("SettingsSection"),
      SettingsCard: Symbol("SettingsCard"),
      SettingsSwitch: Symbol("SettingsSwitch"),
      SettingsRow: Symbol("SettingsRow"),
      SettingsInput: SettingsInputTag,
      SettingsAction: SettingsActionTag,
      FlatList: Symbol("FlatList"),
      Icon: Symbol("Icon"),
      Modal: Symbol("Modal"),
      TextInput: Symbol("TextInput"),
      useToast: () => ({ show: () => {}, error: () => {} }),
    };

    // 定义宿主 settings.save / reload 函数桩；影响范围：useSettings 桩。
    const hostSave = async (nextValues: ContextHandoffSettings, revision: string): Promise<boolean> => {
      // 记录每次宿主持久化写入的完整配置与 revision；影响范围：writtenSettings。
      writtenSettings.push({ values: nextValues, revision });
      // 若宿主处于 ready 状态，同步更新最新配置并调度一次重渲染模拟真实 useSettings 刷新；影响范围：hostState。
      if (hostState.status === "ready") {
        hostState = { status: "ready", values: nextValues, revision: "r-next", saveError: null };
        renderScheduled = true;
      }
      return true;
    };
    const hostReload = async (): Promise<void> => {};

    const clientStub = {
      useSettings: () => ({
        ...hostState,
        save: hostSave,
        reload: hostReload,
      }),
      useRpc: (contract: { name: string }) => {
        if (contract.name === getThresholdSnapshotRpc.name) {
          return async () => initialSnapshot;
        }
        return async () => {
          saveThresholdRpcCalls += 1;
          return saveRpcDefer.promise;
        };
      },
      usePaseo: () => ({
        providers: {
          listAvailable: async () => ({ providers: [] }),
          listModels: async () => ({ models: [] }),
          listModes: async () => ({ modes: [] }),
        },
      }),
    };

    const reactStub = {
      useState: <T,>(init: T | (() => T)) => {
        const idx = stateIdx++;
        if (idx >= stateSlots.length) {
          stateSlots[idx] = typeof init === "function" ? (init as () => T)() : init;
        }
        const setState = (updater: T | ((prev: T) => T)) => {
          const prev = stateSlots[idx] as T;
          const next = typeof updater === "function" ? (updater as (p: T) => T)(prev) : updater;
          if (!Object.is(prev, next)) {
            stateSlots[idx] = next;
            renderScheduled = true;
          }
        };
        return [stateSlots[idx] as T, setState] as const;
      },
      useRef: <T,>(init: T) => {
        const idx = refIdx++;
        if (idx >= refSlots.length) {
          refSlots[idx] = { current: init };
        }
        return refSlots[idx] as { current: T };
      },
      useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => {
        const idx = memoIdx++;
        const prev = memoSlots[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          memoSlots[idx] = { value: factory(), deps };
        }
        return memoSlots[idx].value as T;
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) => {
        return reactStub.useMemo(() => fn, deps);
      },
      useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
        const idx = effectIdx++;
        const prev = effectSlots[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          effectSlots[idx] = { deps, cleanup: prev?.cleanup, effect, pending: true };
        }
      },
    };

    const screenAbsPath = req.resolve("../client/settings-screen");
    const modelsAbsPath = req.resolve("../client/models");
    const optionPickerAbsPath = req.resolve("../client/option-picker");

    try {
      // 仅在本次测试作用域内拦截 SettingsScreen 依赖模块，并在 finally 中无条件恢复；影响范围：隔离桩。
      modInternals._load = (request: string, parent: unknown, isMain: boolean) => {
        if (request === "react") return reactStub;
        if (request === "react/jsx-runtime" || request === "react/jsx-dev-runtime") {
          return {
            Fragment: Symbol("Fragment"),
            jsx: createElement,
            jsxs: createElement,
            jsxDEV: createElement,
          };
        }
        if (request === "react-native") {
          return {
            View: Symbol("View"),
            Text: Symbol("Text"),
            Pressable: Symbol("Pressable"),
          };
        }
        if (request === "@getpaseo/plugin/client") return clientStub;
        if (request === "@getpaseo/plugin/client/ui") return uiStub;
        return originalLoad.call(Module, request, parent, isMain);
      };
      delete req.cache[screenAbsPath];
      delete req.cache[modelsAbsPath];
      delete req.cache[optionPickerAbsPath];

      const { SettingsScreen } = req(screenAbsPath) as {
        SettingsScreen: (props: unknown) => VNode;
      };

      // 维护模拟真实 React key 生命周期的非受控输入框映射（仅在新挂载或 key 变化时用 initialValue 初始化可见值）；影响范围：mountedInputs。
      const mountedInputs = new Map<string, { visibleValue: string; props: Record<string, unknown> }>();
      let latestActions: VNode[] = [];

      // 递归收集当前渲染树中的 SettingsInput 与 SettingsAction 节点；影响范围：collectNodes。
      const collectNodes = (node: unknown, inputs: VNode[], actions: VNode[]) => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) {
          for (const child of node) collectNodes(child, inputs, actions);
          return;
        }
        const vnode = node as VNode;
        if (vnode.type === SettingsInputTag) inputs.push(vnode);
        if (vnode.type === SettingsActionTag) actions.push(vnode);
        if (vnode.props && "children" in vnode.props) {
          collectNodes(vnode.props.children, inputs, actions);
        }
      };

      // 执行单轮渲染、刷新待执行副作用并同步维护真实非受控输入框挂载实例；影响范围：renderAndFlush。
      const renderAndFlush = async () => {
        for (let pass = 0; pass < 8; pass += 1) {
          renderScheduled = false;
          stateIdx = 0;
          refIdx = 0;
          memoIdx = 0;
          effectIdx = 0;
          const tree = SettingsScreen({
            theme: {
              colors: {
                surface0: "#000",
                surface1: "#111",
                foreground: "#fff",
                foregroundMuted: "#888",
                statusDanger: "#f00",
                statusWarning: "#fa0",
                border: "#333",
              },
            },
            layout: { compact: false },
          });
          const inputs: VNode[] = [];
          const actions: VNode[] = [];
          collectNodes(tree, inputs, actions);
          latestActions = actions;

          // 按 React key 协调非受控挂载实例：卸载缺席 key、保留同 key 可见值、新挂载按 initialValue 初始化；影响范围：mountedInputs。
          const seenKeys = new Set<string>();
          for (const inputNode of inputs) {
            const fullKey = String(inputNode.key ?? inputNode.props.label);
            const prefix = fullKey.replace(/-\d+$/, "");
            seenKeys.add(fullKey);
            const existing = mountedInputs.get(fullKey);
            if (!existing) {
              mountedInputs.set(fullKey, {
                visibleValue: String(inputNode.props.initialValue ?? ""),
                props: inputNode.props,
              });
            } else {
              // 保留用户已键入或已挂载的可见文本，仅刷新回调引用；影响范围：真实非受控语义。
              existing.props = inputNode.props;
            }
            // 移除同前缀旧 rev 的已卸载实例；影响范围：旧 key 清理。
            for (const oldKey of [...mountedInputs.keys()]) {
              if (oldKey !== fullKey && oldKey.startsWith(`${prefix}-`)) {
                mountedInputs.delete(oldKey);
              }
            }
          }
          // 当早退（loading/error）发生时，本轮不在树中的全部输入框必须真实卸载；影响范围：早退卸载。
          for (const existingKey of [...mountedInputs.keys()]) {
            if (!seenKeys.has(existingKey)) {
              mountedInputs.delete(existingKey);
            }
          }

          for (const slot of effectSlots) {
            if (slot.pending) {
              slot.pending = false;
              if (typeof slot.cleanup === "function") slot.cleanup();
              slot.cleanup = slot.effect();
            }
          }
          await Promise.resolve();
          await Promise.resolve();
          if (!renderScheduled) break;
        }
      };

      // 辅助函数：按 key 前缀查找当前挂载输入框；影响范围：输入仿真与断言。
      const findMountedByPrefix = (prefix: string) => {
        for (const [k, entry] of mountedInputs.entries()) {
          if (k.startsWith(`${prefix}-`)) return { key: k, ...entry };
        }
        throw new Error(`Expected mounted input for prefix ${prefix}`);
      };
      // 辅助函数：模拟用户在指定输入框键入文本并冲洗重渲染；影响范围：typeByPrefix。
      const typeByPrefix = async (prefix: string, text: string) => {
        const entry = findMountedByPrefix(prefix);
        const target = mountedInputs.get(entry.key)!;
        target.visibleValue = text;
        (target.props.onChangeText as (v: string) => void)(text);
        await renderAndFlush();
      };
      // 辅助函数：按按钮文案查找并点击 SettingsAction；影响范围：pressAction。
      const pressAction = async (actionLabel: string) => {
        const btn = latestActions.find((a) => a.props.actionLabel === actionLabel);
        assert.ok(btn, `Action button ${actionLabel} should exist`);
        (btn.props.onPress as () => void)();
        await renderAndFlush();
      };

      // 1) 初始 ready(r1) 挂载并完成首屏快照加载；影响范围：r1 初态。
      await renderAndFlush();
      assert.equal(findMountedByPrefix("main-handoff").visibleValue, "300000");
      assert.equal(findMountedByPrefix("sub-handoff").visibleValue, "260000");

      // 2) 用户依次编辑 5 个非阈值输入框以及主/子两组阈值输入框；影响范围：混合编辑。
      const beforeModeKey = findMountedByPrefix("main-mode").key;
      await typeByPrefix("main-mode", "typed-mode");
      await typeByPrefix("main-thinking", "typed-think");
      await typeByPrefix("sub-mode", "typed-sub-mode");
      await typeByPrefix("sub-thinking", "typed-sub-think");
      await typeByPrefix("archive-delay", "45");
      // 校验正常打字绝不递增 key 重挂丢光标；影响范围：光标稳定性。
      assert.equal(findMountedByPrefix("main-mode").key, beforeModeKey);
      await typeByPrefix("main-handoff", "333000");
      await typeByPrefix("main-compact", "383000");
      await typeByPrefix("sub-handoff", "273000");
      await typeByPrefix("sub-compact", "323000");

      // 3) 点击保存主分组阈值（RPC 挂起），随即宿主瞬变为 loading 触发整页早退卸载全部输入框；影响范围：loading 早退卸载。
      await pressAction("保存并同步主 Agent 阈值");
      assert.equal(saveThresholdRpcCalls, 1);
      hostState = { status: "loading", saveError: null };
      await renderAndFlush();
      assert.equal(mountedInputs.size, 0, "all inputs must unmount during loading early return");

      // 4) RPC 在 loading 期间返回 ok:true：验证 P1-S5 回退使用 r1 锁定文档持久化完整设置；影响范围：P1-S5 回退。
      saveRpcDefer.resolve({
        ok: true,
        launchctlSynced: true,
        snapshot: makeSnapshot({
          main: { handoffTokens: 333_000, compactTokens: 383_000, handoffSource: "process.env", compactSource: "process.env", hasDrift: false },
          sub: { handoffTokens: 260_000, compactTokens: 310_000, handoffSource: "env-file", compactSource: "env-file", hasDrift: false },
        }),
      });
      await renderAndFlush();
      assert.equal(writtenSettings.length, 1);
      assert.equal(writtenSettings[0].revision, "r1");
      assert.equal(writtenSettings[0].values.mainHandoffTokens, 333_000);
      assert.equal(writtenSettings[0].values.mainCompactTokens, 383_000);

      // 5) 宿主恢复为 ready(r2)（r2 仅含刚保存的阈值新值，非阈值字段仍为 r1 旧值），整页重新挂载所有输入框；影响范围：P1-S7 重挂恢复。
      hostState = {
        status: "ready",
        values: writtenSettings[0].values,
        revision: "r2",
        saveError: null,
      };
      await renderAndFlush();

      // 断言重挂后 5 个非阈值输入框可见 initialValue 100% 还原用户键入文本，而非旧值；影响范围：5 项非阈值重挂一致。
      assert.equal(findMountedByPrefix("main-mode").visibleValue, "typed-mode");
      assert.equal(findMountedByPrefix("main-mode").props.initialValue, "typed-mode");
      assert.equal(findMountedByPrefix("main-thinking").visibleValue, "typed-think");
      assert.equal(findMountedByPrefix("main-thinking").props.initialValue, "typed-think");
      assert.equal(findMountedByPrefix("sub-mode").visibleValue, "typed-sub-mode");
      assert.equal(findMountedByPrefix("sub-mode").props.initialValue, "typed-sub-mode");
      assert.equal(findMountedByPrefix("sub-thinking").visibleValue, "typed-sub-think");
      assert.equal(findMountedByPrefix("sub-thinking").props.initialValue, "typed-sub-think");
      assert.equal(findMountedByPrefix("archive-delay").visibleValue, "45");
      assert.equal(findMountedByPrefix("archive-delay").props.initialValue, "45");

      // 断言重挂后 4 个阈值输入框可见 initialValue 与实际草稿 100% 一致（main 为保存新值，sub 保留未提交脏草稿）；影响范围：4 项阈值重挂一致。
      assert.equal(findMountedByPrefix("main-handoff").visibleValue, "333000");
      assert.equal(findMountedByPrefix("main-handoff").props.initialValue, "333000");
      assert.equal(findMountedByPrefix("main-compact").visibleValue, "383000");
      assert.equal(findMountedByPrefix("main-compact").props.initialValue, "383000");
      assert.equal(findMountedByPrefix("sub-handoff").visibleValue, "273000");
      assert.equal(findMountedByPrefix("sub-handoff").props.initialValue, "273000");
      assert.equal(findMountedByPrefix("sub-compact").visibleValue, "323000");
      assert.equal(findMountedByPrefix("sub-compact").props.initialValue, "323000");

      // 6) 点击 3 个非阈值独立保存按钮，断言提交值与可见值 100% 一致且总阈值 RPC 调用次数仍严格为 1；影响范围：提交与显示一致性。
      await pressAction("保存延迟归档设置");
      await pressAction("保存主 Agent 文本项");
      await pressAction("保存子 Agent 文本项");
      assert.equal(saveThresholdRpcCalls, 1);
      assert.equal(writtenSettings.length, 4);
      const finalValues = writtenSettings[3].values;
      assert.equal(finalValues.archiveDelayMinutes, 45);
      assert.equal(finalValues.mainHandoffModeId, "typed-mode");
      assert.equal(finalValues.mainHandoffThinkingOptionId, "typed-think");
      assert.equal(finalValues.subHandoffModeId, "typed-sub-mode");
      assert.equal(finalValues.subHandoffThinkingOptionId, "typed-sub-think");
      assert.equal(finalValues.mainHandoffTokens, 333_000);
      assert.equal(finalValues.mainCompactTokens, 383_000);
    } finally {
      // 清理测试作用域模块加载器与缓存，确保后续测试不受影响；影响范围：测试隔离。
      modInternals._load = originalLoad;
      delete req.cache[screenAbsPath];
      delete req.cache[modelsAbsPath];
      delete req.cache[optionPickerAbsPath];
    }
  });

  it("verifies settings-screen.tsx wires RPC hooks, selective non-threshold sync, inputRevision keys, and retry action", () => {
    // 静态核查 settings-screen.tsx 的关键契约绑定，确保前端视图层与纯状态机接缝准确对接；影响范围：SettingsScreen。
    const screenPath = path.resolve(import.meta.dirname, "../client/settings-screen.tsx");
    const screenSrc = fs.readFileSync(screenPath, "utf8");

    // 断言视图层绑定只读权威快照 RPC；影响范围：getThresholdSnapshotRpc。
    assert.match(screenSrc, /useRpc\(getThresholdSnapshotRpc\)/);
    // 断言视图层绑定按组保存并同步阈值 RPC；影响范围：saveThresholdGroupRpc。
    assert.match(screenSrc, /useRpc\(saveThresholdGroupRpc\)/);
    // 断言视图层接入非阈值字段选择性同步纯函数；影响范围：computeSelectiveNonThresholdSync。
    assert.match(screenSrc, /computeSelectiveNonThresholdSync/);
    // 断言主 Handoff 输入框使用 mainInputRev 驱动 key 且 initialValue 绑定实时草稿 mainHandoffDraft（P1-S7）；影响范围：主 Handoff 输入框。
    assert.match(screenSrc, /key=\{`main-handoff-\$\{mainInputRev\}`\}/);
    assert.match(screenSrc, /initialValue=\{mainHandoffDraft\}/);
    // 断言主 /compact 输入框使用 mainInputRev 驱动 key 且 initialValue 绑定实时草稿 mainCompactDraft；影响范围：主 /compact 输入框。
    assert.match(screenSrc, /key=\{`main-compact-\$\{mainInputRev\}`\}/);
    assert.match(screenSrc, /initialValue=\{mainCompactDraft\}/);
    // 断言子 Handoff 输入框使用 subInputRev 驱动 key 且 initialValue 绑定实时草稿 subHandoffDraft；影响范围：子 Handoff 输入框。
    assert.match(screenSrc, /key=\{`sub-handoff-\$\{subInputRev\}`\}/);
    assert.match(screenSrc, /initialValue=\{subHandoffDraft\}/);
    // 断言子 /compact 输入框使用 subInputRev 驱动 key 且 initialValue 绑定实时草稿 subCompactDraft；影响范围：子 /compact 输入框。
    assert.match(screenSrc, /key=\{`sub-compact-\$\{subInputRev\}`\}/);
    assert.match(screenSrc, /initialValue=\{subCompactDraft\}/);
    // 断言延迟归档输入框使用 nonThresholdRevs.archiveDelayDraft 驱动 key 且 initialValue 绑定实时草稿（P1-S7）；影响范围：延迟归档输入框。
    assert.match(screenSrc, /key=\{`archive-delay-\$\{nonThresholdRevs\.archiveDelayDraft\}`\}/);
    assert.match(screenSrc, /initialValue=\{nonThresholdDrafts\.archiveDelayDraft\}/);
    // 断言主模式输入框使用 nonThresholdRevs.mainModeDraft 驱动 key 且 initialValue 绑定实时草稿；影响范围：主模式输入框。
    assert.match(screenSrc, /key=\{`main-mode-\$\{nonThresholdRevs\.mainModeDraft\}`\}/);
    assert.match(screenSrc, /initialValue=\{nonThresholdDrafts\.mainModeDraft\}/);
    // 断言主思考强度输入框使用 nonThresholdRevs.mainThinkingDraft 驱动 key 且 initialValue 绑定实时草稿；影响范围：主思考强度输入框。
    assert.match(screenSrc, /key=\{`main-thinking-\$\{nonThresholdRevs\.mainThinkingDraft\}`\}/);
    assert.match(screenSrc, /initialValue=\{nonThresholdDrafts\.mainThinkingDraft\}/);
    // 断言子模式输入框使用 nonThresholdRevs.subModeDraft 驱动 key 且 initialValue 绑定实时草稿；影响范围：子模式输入框。
    assert.match(screenSrc, /key=\{`sub-mode-\$\{nonThresholdRevs\.subModeDraft\}`\}/);
    assert.match(screenSrc, /initialValue=\{nonThresholdDrafts\.subModeDraft\}/);
    // 断言子思考强度输入框使用 nonThresholdRevs.subThinkingDraft 驱动 key 且 initialValue 绑定实时草稿；影响范围：子思考强度输入框。
    assert.match(screenSrc, /key=\{`sub-thinking-\$\{nonThresholdRevs\.subThinkingDraft\}`\}/);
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
