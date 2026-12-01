import assert from "node:assert/strict";
import test from "node:test";
// 原因：在 T4 TDD RED 阶段导入客户端胶囊与面板显隐状态机模块；业务背景：闭合 TC-SD001-13 全部状态机与持久化边界；影响范围：client/ui-state.ts。
import {
  DISMISSED_ISSUE_KEYS_LIMIT,
  aggregateDockAlertState,
  collapseDockUiState,
  computeDockVisibility,
  expandDockUiState,
  getDockUiStorageKey,
  isMainDockAgent,
  readDockUiState,
  reconcileDockUiState,
  toggleDockUiState,
  writeDockUiState,
  type StorageLike,
} from "../client/ui-state";
import type { SessionHudEvaluation } from "../shared/hud-rules";
import { hasIncompleteTodo } from "../shared/hud-rules";

function createMemoryStorage(initial?: Record<string, string>): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    store,
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

test("TC-SD001-13 (1/3): 空闲恒显胶囊、四展开条件各自为真与 pending/in_progress Todo 展开", () => {
  const defaultState = { manualState: "auto" as const, dismissedIssueKeys: [], updatedAt: 0 };

  // 原因：验证空闲且无子任务/告警/未完 Todo 时 pillVisible 恒为 true、cardExpanded 为 false；业务背景：确保空闲始终有底部回看入口；影响范围：computeDockVisibility。
  const idleVis = computeDockVisibility({
    isEligibleParent: true,
    hasChildren: false,
    isMainRunning: false,
    hasActiveAlert: false,
    hasIncompleteTodo: false,
    activeHighIssues: [],
    persistedState: defaultState,
  });
  assert.equal(idleVis.pillVisible, true);
  assert.equal(idleVis.cardExpanded, false);

  // 原因：验证非合格主会话（archived/background/internal）胶囊与面板均不显示；业务背景：防辅助会话污染 UI；影响范围：pillVisible。
  const ineligibleVis = computeDockVisibility({
    isEligibleParent: false,
    hasChildren: true,
    isMainRunning: true,
    hasActiveAlert: true,
    hasIncompleteTodo: true,
    activeHighIssues: [{ key: "looping:same:abc" }],
    persistedState: defaultState,
  });
  assert.equal(ineligibleVis.pillVisible, false);
  assert.equal(ineligibleVis.cardExpanded, false);

  // 原因：验证四项自动展开条件各自单独为真时 cardExpanded 均为 true；业务背景：覆盖 hasChildren / isMainRunning / hasActiveAlert / hasIncompleteTodo；影响范围：3 级状态机。
  assert.equal(
    computeDockVisibility({
      isEligibleParent: true,
      hasChildren: true,
      isMainRunning: false,
      hasActiveAlert: false,
      hasIncompleteTodo: false,
      activeHighIssues: [],
      persistedState: defaultState,
    }).cardExpanded,
    true,
  );
  assert.equal(
    computeDockVisibility({
      isEligibleParent: true,
      hasChildren: false,
      isMainRunning: true,
      hasActiveAlert: false,
      hasIncompleteTodo: false,
      activeHighIssues: [],
      persistedState: defaultState,
    }).cardExpanded,
    true,
  );
  assert.equal(
    computeDockVisibility({
      isEligibleParent: true,
      hasChildren: false,
      isMainRunning: false,
      hasActiveAlert: true,
      hasIncompleteTodo: false,
      activeHighIssues: [],
      persistedState: defaultState,
    }).cardExpanded,
    true,
  );

  // 原因：联动校验 shared/hud-rules.ts hasIncompleteTodo 对 pending 与 in_progress 均返回 true 并触发自动展开；业务背景：防止计划刚生成或执行中收起；影响范围：Todo 展开契约。
  const pendingOnly = hasIncompleteTodo([{ id: "t1", text: "待执行步骤", completed: false, status: "pending" }]);
  const inProgressOnly = hasIncompleteTodo([
    { id: "t2", text: "执行中步骤", completed: false, status: "in_progress" },
  ]);
  assert.equal(pendingOnly, true);
  assert.equal(inProgressOnly, true);
  assert.equal(
    computeDockVisibility({
      isEligibleParent: true,
      hasChildren: false,
      isMainRunning: false,
      hasActiveAlert: false,
      hasIncompleteTodo: pendingOnly,
      activeHighIssues: [],
      persistedState: defaultState,
    }).cardExpanded,
    true,
  );
  assert.equal(
    computeDockVisibility({
      isEligibleParent: true,
      hasChildren: false,
      isMainRunning: false,
      hasActiveAlert: false,
      hasIncompleteTodo: inProgressOnly,
      activeHighIssues: [],
      persistedState: defaultState,
    }).cardExpanded,
    true,
  );
});

test("TC-SD001-13 (2/3): 点击空闲胶囊展开跨 tick 保持展开，多告警 A+B 折叠后刷新/重算不抖动弹开，新告警 C 破窗", () => {
  const agentId = "main-agent-1";
  const storage = createMemoryStorage();
  const key = getDockUiStorageKey(agentId);
  assert.equal(key, "session-dock:ui:v1:main-agent-1");

  // 原因：模拟空闲态点击胶囊展开，验证跨 tick 重算后仍保持展开供回看摘要；业务背景：防止 1s/5s tick 立即把用户手动展开收起；影响范围：manualState=expanded。
  const expandedState = expandDockUiState(readDockUiState(agentId, storage), 1_000);
  writeDockUiState(agentId, expandedState, storage);
  const storedAfterExpand = JSON.parse(storage.store.get(key) ?? "{}");
  assert.equal(storedAfterExpand.manualState, "expanded");

  const nextTickIdle = reconcileDockUiState(
    {
      agentId,
      isEligibleParent: true,
      hasChildren: false,
      isMainRunning: false,
      hasActiveAlert: false,
      hasIncompleteTodo: false,
      activeHighIssues: [],
    },
    storage,
    6_000,
  );
  assert.equal(nextTickIdle.pillVisible, true);
  assert.equal(nextTickIdle.cardExpanded, true);

  // 原因：同时存在两条高等级告警 A 与 B 时手动折叠一次，验证刷新与下一 tick 均保持收起；业务背景：防止 A+B 并存时 B 立即破窗抖动弹开；影响范围：dismissedIssueKeys。
  const issueA = { key: "repeat_fail:shell:npm_test" };
  const issueB = { key: "stuck:main" };
  const collapsedAB = collapseDockUiState(readDockUiState(agentId, storage), [issueA, issueB], 10_000);
  writeDockUiState(agentId, collapsedAB, storage);

  const afterReloadAB = reconcileDockUiState(
    {
      agentId,
      isEligibleParent: true,
      hasChildren: true,
      isMainRunning: true,
      hasActiveAlert: true,
      hasIncompleteTodo: true,
      activeHighIssues: [issueA, issueB],
    },
    storage,
    15_000,
  );
  assert.equal(afterReloadAB.pillVisible, true);
  assert.equal(afterReloadAB.cardExpanded, false);

  // 原因：注入提示级告警（非 activeHighIssues）不得破窗；业务背景：仅高危告警允许穿透手动折叠；影响范围：Priority 1。
  const afterInfoAlert = reconcileDockUiState(
    {
      agentId,
      isEligibleParent: true,
      hasChildren: true,
      isMainRunning: true,
      hasActiveAlert: true,
      hasIncompleteTodo: true,
      activeHighIssues: [issueA, issueB],
    },
    storage,
    20_000,
  );
  assert.equal(afterInfoAlert.cardExpanded, false);

  // 原因：注入不在 dismissedIssueKeys 中的全新高危告警 C，必须穿透折叠强制展开并重置 manualState 为 auto；业务背景：高危新阻塞必须及时提醒；影响范围：Priority 1。
  const issueC = { key: "looping:same:read:foo" };
  const afterNewIssueC = reconcileDockUiState(
    {
      agentId,
      isEligibleParent: true,
      hasChildren: true,
      isMainRunning: true,
      hasActiveAlert: true,
      hasIncompleteTodo: true,
      activeHighIssues: [issueA, issueB, issueC],
    },
    storage,
    25_000,
  );
  assert.equal(afterNewIssueC.cardExpanded, true);
  assert.equal(readDockUiState(agentId, storage).manualState, "auto");

  // 原因：验证 toggleDockUiState 在展开态切换为折叠态时同步记录所有当前高危告警键；业务背景：胶囊与收起按钮共用切换逻辑；影响范围：toggleDockUiState。
  const toggled = toggleDockUiState(true, readDockUiState(agentId, storage), [issueA, issueC], 30_000);
  assert.equal(toggled.manualState, "collapsed");
  assert.deepEqual(toggled.dismissedIssueKeys, [issueA.key, issueC.key]);
});

test("TC-SD001-13 (3/3): dismissedIssueKeys 去重上限 16 键与坏 JSON/配额异常容错", () => {
  const agentId = "main-corrupt";
  const key = getDockUiStorageKey(agentId);

  // 原因：验证损坏 JSON 与非数组 dismissedIssueKeys 安全回退默认值不崩溃；业务背景：防 localStorage 脏数据致白屏；影响范围：readDockUiState。
  const corruptStorage = createMemoryStorage({ [key]: "{bad-json" });
  assert.deepEqual(readDockUiState(agentId, corruptStorage), {
    manualState: "auto",
    dismissedIssueKeys: [],
    updatedAt: 0,
  });

  const nonArrayStorage = createMemoryStorage({
    [key]: JSON.stringify({ manualState: "collapsed", dismissedIssueKeys: 123, updatedAt: 99 }),
  });
  assert.deepEqual(readDockUiState(agentId, nonArrayStorage), {
    manualState: "collapsed",
    dismissedIssueKeys: [],
    updatedAt: 99,
  });

  // 原因：验证历史非活跃键超过 16 个时去重并保留最近 16 个；业务背景：防止 localStorage 无限膨胀且不截断当前折叠活跃键（CR P1-3）；影响范围：DISMISSED_ISSUE_KEYS_LIMIT。
  const manyHistoricalKeys = Array.from({ length: 24 }, (_, idx) => `hist-${idx}`);
  const collapsedHistorical = collapseDockUiState(
    { manualState: "auto", dismissedIssueKeys: manyHistoricalKeys, updatedAt: 1 },
    [],
    5_000,
  );
  assert.equal(collapsedHistorical.dismissedIssueKeys.length, DISMISSED_ISSUE_KEYS_LIMIT);
  assert.equal(collapsedHistorical.dismissedIssueKeys[0], "hist-8");
  assert.equal(collapsedHistorical.dismissedIssueKeys[15], "hist-23");

  // 原因：验证写入抛 QuotaExceededError 时静默捕获返回 false 而不抛出异常；业务背景：隐身模式或配额满降级；影响范围：writeDockUiState。
  const throwingStorage: StorageLike = {
    getItem() {
      throw new Error("SecurityError");
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
  };
  assert.deepEqual(readDockUiState(agentId, throwingStorage), {
    manualState: "auto",
    dismissedIssueKeys: [],
    updatedAt: 0,
  });
  assert.equal(writeDockUiState(agentId, collapsedHistorical, throwingStorage), false);
});

// 原因：补充 CR P1-3 TDD 回归单测，验证 17 个并发活跃高危键点击收起（含 localStorage 持久化往返）后保持 cardExpanded=false，仅新增第 18 个未确认键时破窗展开；业务背景：闭合 CR P1-3；影响范围：tests/ui-state.test.ts。
test("CR P1-3: 17 个并发活跃高危键点击收起保持折叠且仅历史非活跃键受 16 键裁剪，第 18 个新键才破窗展开", () => {
  const agentId = "main-17-high";
  const storage = createMemoryStorage();
  const active17 = Array.from({ length: 17 }, (_, idx) => ({
    key: idx === 0 ? "looping:same:main" : `subagent:child-${idx}:repeat_fail:${idx}`,
  }));
  const prevHistorical20 = Array.from({ length: 20 }, (_, idx) => `old-hist-${idx}`);

  const collapsed = collapseDockUiState(
    { manualState: "auto", dismissedIssueKeys: prevHistorical20, updatedAt: 1_000 },
    active17,
    2_000,
  );
  assert.equal(collapsed.manualState, "collapsed");
  // 历史非活跃键裁剪为最近 16 条，当前 17 条活跃键全量保留（总计 33 条）
  assert.equal(collapsed.dismissedIssueKeys.length, DISMISSED_ISSUE_KEYS_LIMIT + 17);
  assert.equal(collapsed.dismissedIssueKeys[0], "old-hist-4");
  for (const item of active17) {
    assert.ok(collapsed.dismissedIssueKeys.includes(item.key), `必须保留活跃高危键 ${item.key}`);
  }

  assert.equal(writeDockUiState(agentId, collapsed, storage), true);
  const reloaded = readDockUiState(agentId, storage);
  assert.equal(reloaded.dismissedIssueKeys.length, DISMISSED_ISSUE_KEYS_LIMIT + 17);

  // 同一组 17 个活跃高危键下重算可见性必须保持折叠不反弹
  const visSame17 = computeDockVisibility({
    isEligibleParent: true,
    hasChildren: true,
    isMainRunning: true,
    hasActiveAlert: true,
    hasIncompleteTodo: false,
    activeHighIssues: active17,
    persistedState: reloaded,
  });
  assert.equal(visSame17.pillVisible, true);
  assert.equal(visSame17.cardExpanded, false, "17 个已确认活跃高危键收起后绝不能立即反弹");

  // 新增第 18 个未确认高危键时立即破窗展开并重置 manualState
  const active18 = [...active17, { key: "subagent:child-17:stuck:tool" }];
  const visWith18th = computeDockVisibility({
    isEligibleParent: true,
    hasChildren: true,
    isMainRunning: true,
    hasActiveAlert: true,
    hasIncompleteTodo: false,
    activeHighIssues: active18,
    persistedState: reloaded,
  });
  assert.equal(visWith18th.cardExpanded, true, "新增第 18 个未确认高危键必须破窗展开");
  assert.equal(visWith18th.shouldResetManualToAuto, true);
  assert.equal(visWith18th.nextPersistedState.manualState, "auto");
  assert.deepEqual(visWith18th.nextPersistedState.dismissedIssueKeys, []);
});

test("TC-SD001-22: 子 Agent 会话不显示 Dock/胶囊，子 Agent 告警触发主卡片展开与汇总", () => {
  const defaultState = { manualState: "auto" as const, dismissedIssueKeys: [], updatedAt: 0 };

  // 原因：即便子 Agent 自身存在下属或运行中，isMainDockAgent 仍必须返回 false 禁止渲染 Dock/胶囊；业务背景：只在主会话展示；影响范围：ui-state.ts 与 index.client.tsx。
  assert.equal(
    isMainDockAgent({
      id: "main-1",
      workspaceId: "ws-1",
      parentAgentId: null,
      archivedAt: null,
      background: false,
      internal: false,
    }),
    true,
  );
  assert.equal(
    isMainDockAgent({
      id: "child-1",
      workspaceId: "ws-1",
      parentAgentId: "main-1",
      archivedAt: null,
      background: false,
      internal: false,
    }),
    false,
  );
  assert.equal(
    isMainDockAgent({
      id: "child-by-label",
      workspaceId: "ws-1",
      parentAgentId: null,
      labels: { "paseo.parent-agent-id": "main-1" },
      archivedAt: null,
      background: false,
      internal: false,
    }),
    false,
  );

  // 原因：子 Agent 会话传入 computeDockVisibility(isEligibleParent: false) 时 pillVisible 与 cardExpanded 必须均为 false；业务背景：子会话自身无 Dock；影响范围：computeDockVisibility。
  const childSessionVis = computeDockVisibility({
    isEligibleParent: isMainDockAgent({ id: "child-1", workspaceId: "ws-1", parentAgentId: "main-1" }),
    hasChildren: true,
    isMainRunning: true,
    hasActiveAlert: true,
    hasIncompleteTodo: true,
    activeHighIssues: [{ key: "looping:same:x" }],
    persistedState: defaultState,
  });
  assert.equal(childSessionVis.pillVisible, false);
  assert.equal(childSessionVis.cardExpanded, false);

  // 原因：主会话自身无告警但子 Agent 有高危告警时，聚合后触发主卡片破窗展开并保留按子 Agent 隔离的键；业务背景：子告警穿透主折叠；影响范围：aggregateDockAlertState。
  const cleanMainEval: SessionHudEvaluation = {
    liveIssues: [],
    activeHighIssues: [],
    slowTools: [],
    repeatedFails: [],
    stallMs: null,
    stuckText: null,
    testStatus: null,
    todos: [],
    hasIncompleteTodo: false,
    todoDrift: false,
    hasActiveAlert: false,
    efficiencyBits: [],
  };
  const subHighEval: SessionHudEvaluation = {
    ...cleanMainEval,
    liveIssues: [{ kind: "stuck", severity: "high", key: "stuck:idle", text: "⏸ 无进展 10m" }],
    activeHighIssues: [{ kind: "stuck", severity: "high", key: "stuck:idle", text: "⏸ 无进展 10m" }],
    hasActiveAlert: true,
  };

  const agg = aggregateDockAlertState({
    mainEvaluation: cleanMainEval,
    subagents: [{ id: "child-1" }, { id: "child-2" }],
    subagentEvaluations: {
      "child-1": { evaluation: subHighEval },
      "child-2": { evaluation: cleanMainEval },
    },
  });
  assert.equal(agg.subHighCount, 1);
  assert.equal(agg.subAlertCount, 1);
  assert.equal(agg.subAlertAgentCount, 1);
  assert.equal(agg.hasActiveAlert, true);
  assert.deepEqual(agg.activeHighIssues, [{ key: "subagent:child-1:stuck:idle" }]);

  // 折叠后已记录 subagent:child-1:stuck:idle，再次计算保持收起；child-2 新增同名 stuck:idle 仍可破窗
  const collapsed = collapseDockUiState(defaultState, agg.activeHighIssues, 10_000);
  const stayedCollapsed = computeDockVisibility({
    isEligibleParent: true,
    hasChildren: true,
    isMainRunning: true,
    hasActiveAlert: agg.hasActiveAlert,
    hasIncompleteTodo: false,
    activeHighIssues: agg.activeHighIssues,
    persistedState: collapsed,
  });
  assert.equal(stayedCollapsed.cardExpanded, false);

  const agg2 = aggregateDockAlertState({
    mainEvaluation: cleanMainEval,
    subagents: [{ id: "child-1" }, { id: "child-2" }],
    subagentEvaluations: {
      "child-1": { evaluation: subHighEval },
      "child-2": { evaluation: subHighEval },
    },
  });
  const breakThrough = computeDockVisibility({
    isEligibleParent: true,
    hasChildren: true,
    isMainRunning: true,
    hasActiveAlert: agg2.hasActiveAlert,
    hasIncompleteTodo: false,
    activeHighIssues: agg2.activeHighIssues,
    persistedState: collapsed,
  });
  assert.equal(breakThrough.cardExpanded, true);
});

// 经真实状态机及存储往返验证已确认活跃键超过旧上限时仍保持折叠。
test("CR R2 P1-3: 513 个活跃高危键持久化后保持折叠，第 514 个新键才展开", () => {
  const storage = createMemoryStorage();
  const active = Array.from({ length: 513 }, (_, i) => ({ key: `active-${i}` }));
  const historical = Array.from({ length: 20 }, (_, i) => `old-${i}`);
  const collapsed = collapseDockUiState(
    { manualState: "auto", dismissedIssueKeys: historical, updatedAt: 1000 },
    [...active, active[0]!],
    2000,
  );
  assert.equal(writeDockUiState("cr-r2-main", collapsed, storage), true);
  const persistedState = readDockUiState("cr-r2-main", storage);
  assert.equal(persistedState.dismissedIssueKeys.length, DISMISSED_ISSUE_KEYS_LIMIT + 513);
  assert.deepEqual(persistedState.dismissedIssueKeys.slice(0, DISMISSED_ISSUE_KEYS_LIMIT), historical.slice(-16));
  const visibility = (activeHighIssues: typeof active) => computeDockVisibility({
    isEligibleParent: true,
    hasChildren: true,
    isMainRunning: true,
    hasActiveAlert: true,
    hasIncompleteTodo: false,
    activeHighIssues,
    persistedState,
  });
  assert.equal(visibility(active).cardExpanded, false);
  assert.equal(visibility([...active, { key: "active-513" }]).cardExpanded, true);
});
