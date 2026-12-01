import type { LiveIssue, SessionHudEvaluation } from "../shared/hud-rules";
import {
  isEligibleDockParent,
  resolveParentAgentId,
  type SubagentSnapshotLike,
} from "../shared/subagents";

// 原因：锁定客户端 UI 状态持久化键前缀与历史非活跃已确认键上限（16 键）；业务背景：闭合 CR P1-3 当前折叠周期保留全部活跃高危键；影响范围：client/ui-state.ts。
export const UI_STATE_STORAGE_PREFIX = "session-dock:ui:v1:";
export const DISMISSED_ISSUE_KEYS_LIMIT = 16;

export type DockManualState = "auto" | "collapsed" | "expanded";

// 原因：定义单主会话在 localStorage 中的折叠与已确认告警键结构；业务背景：支持空闲回看跨 tick 与多告警并存折叠；影响范围：客户端显隐状态机。
export interface DockUiPersistedState {
  readonly manualState: DockManualState;
  readonly dismissedIssueKeys: readonly string[];
  readonly updatedAt: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ComputeDockVisibilityInput {
  readonly isEligibleParent: boolean;
  readonly hasChildren: boolean;
  readonly isMainRunning: boolean;
  readonly hasActiveAlert: boolean;
  readonly hasIncompleteTodo: boolean;
  readonly activeHighIssues: readonly Pick<LiveIssue, "key">[];
  readonly persistedState: DockUiPersistedState;
}

export interface DockVisibilityResult {
  readonly pillVisible: boolean;
  readonly cardExpanded: boolean;
  readonly shouldResetManualToAuto: boolean;
  readonly nextPersistedState: DockUiPersistedState;
}

export interface ReconcileDockUiInput {
  readonly agentId: string;
  readonly isEligibleParent: boolean;
  readonly hasChildren: boolean;
  readonly isMainRunning: boolean;
  readonly hasActiveAlert: boolean;
  readonly hasIncompleteTodo: boolean;
  readonly activeHighIssues: readonly Pick<LiveIssue, "key">[];
}

// 原因：约束 isMainDockAgent 的入参最小结构，兼容完整快照与轻量单测夹具；业务背景：子 Agent 自身会话不渲染 Dock/胶囊；影响范围：client/ui-state.ts 与 index.client.tsx。
export type DockAgentEligibilityLike = Pick<
  SubagentSnapshotLike,
  "archivedAt" | "background" | "internal" | "workspaceId" | "parentAgentId" | "labels"
> & {
  readonly id?: string;
};

// 原因：定义子 Agent 评估入口最小结构，支持聚合主与子任务的告警统计；业务背景：供 aggregateDockAlertState 汇总子告警；影响范围：client/ui-state.ts。
export interface DockAlertSubagentEntry {
  readonly evaluation:
    | (Pick<SessionHudEvaluation, "liveIssues" | "activeHighIssues" | "hasActiveAlert"> & {
        readonly testStatus?: SessionHudEvaluation["testStatus"];
      })
    | null;
}

// 原因：定义 aggregateDockAlertState 入参结构；业务背景：将主会话与各直属子 Agent 评估结果合成为统一折叠/告警视图；影响范围：client/ui-state.ts 与 index.client.tsx。
export interface AggregateDockAlertStateInput {
  readonly mainEvaluation:
    | (Pick<SessionHudEvaluation, "liveIssues" | "activeHighIssues" | "hasActiveAlert"> & {
        readonly testStatus?: SessionHudEvaluation["testStatus"];
      })
    | null;
  readonly subagents: readonly Pick<SubagentSnapshotLike, "id">[];
  readonly subagentEvaluations?: Readonly<Record<string, DockAlertSubagentEntry | undefined>> | null;
}

// 原因：定义主+子聚合后的告警计数与高危键集合（子键按 subagent:<id>:<key> 隔离）；业务背景：子告警穿透主折叠且多子任务同名告警独立破窗；影响范围：client/ui-state.ts 与 index.client.tsx。
export interface DockAlertAggregation {
  readonly subHighCount: number;
  readonly subAlertCount: number;
  readonly subAlertAgentCount: number;
  readonly hasActiveAlert: boolean;
  readonly activeHighIssues: readonly Pick<LiveIssue, "key">[];
}

function createDefaultUiState(): DockUiPersistedState {
  return {
    manualState: "auto",
    dismissedIssueKeys: [],
    updatedAt: 0,
  };
}

// 原因：对已确认告警键去重并按指定上限保留最近条目（默认 16 条用于历史非活跃键，折叠活跃周期允许保留全部活跃键）；业务背景：闭合 CR P1-3 与 TC-SD001-13 上限校验；影响范围：读写与折叠写入。
function dedupeCappedIssueKeys(
  rawKeys: readonly unknown[],
  limit: number = DISMISSED_ISSUE_KEYS_LIMIT,
): string[] {
  if (limit <= 0) return [];
  const deduped: string[] = [];
  const seen = new Set<string>();
  // 原因：从尾部反向遍历去重再还原顺序，确保重复键出现时保留最新的位置；业务背景：近期已确认键优先保留；影响范围：dismissedIssueKeys。
  for (let i = rawKeys.length - 1; i >= 0; i -= 1) {
    const val = rawKeys[i];
    if (typeof val !== "string") continue;
    const trimmed = val.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    deduped.push(trimmed);
    if (deduped.length >= limit) {
      break;
    }
  }
  deduped.reverse();
  return deduped;
}

function resolveStorage(explicit?: StorageLike | null): StorageLike | null {
  if (explicit !== undefined) return explicit;
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // 原因：部分受限浏览器上下文访问 globalThis.localStorage 会抛 SecurityError；业务背景：降级无持久化运行；影响范围：resolveStorage。
  }
  return null;
}

/** 构造唯一 `localStorage` 键名 `session-dock:ui:v1:<agentId>`。 */
export function getDockUiStorageKey(agentId: string): string {
  return `${UI_STATE_STORAGE_PREFIX}${agentId}`;
}

/**
 * 安全读取单会话折叠状态；当存储缺失、JSON 损坏、字段缺失或 `dismissedIssueKeys` 非数组时安全回退默认结构不崩溃。
 */
export function readDockUiState(agentId: string, storage?: StorageLike | null): DockUiPersistedState {
  if (!agentId.trim()) return createDefaultUiState();
  const store = resolveStorage(storage);
  if (!store) return createDefaultUiState();

  try {
    const raw = store.getItem(getDockUiStorageKey(agentId));
    if (!raw) return createDefaultUiState();
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return createDefaultUiState();
    }
    const obj = parsed as Record<string, unknown>;
    const manualState: DockManualState =
      obj.manualState === "auto" || obj.manualState === "collapsed" || obj.manualState === "expanded"
        ? obj.manualState
        : "auto";
    // 原因：非数组 dismissedIssueKeys 必须规范化为空数组；collapsed 态完整保留当前折叠周期已确认的键（历史键在收起时已裁剪），其余态按历史上限 16 裁剪；业务背景：闭合 CR P1-3 与 TC-SD001-13；影响范围：readDockUiState。
    const dismissedLimit =
      manualState === "collapsed" ? Infinity : DISMISSED_ISSUE_KEYS_LIMIT;
    const dismissedIssueKeys = Array.isArray(obj.dismissedIssueKeys)
      ? dedupeCappedIssueKeys(obj.dismissedIssueKeys, dismissedLimit)
      : [];
    const updatedAt =
      typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) && obj.updatedAt >= 0
        ? obj.updatedAt
        : 0;
    return {
      manualState,
      dismissedIssueKeys,
      updatedAt,
    };
  } catch {
    return createDefaultUiState();
  }
}

/** 安全写入单会话折叠状态；遇到配额满或禁用存储时静默返回 `false` 不抛异常。 */
export function writeDockUiState(
  agentId: string,
  state: DockUiPersistedState,
  storage?: StorageLike | null,
): boolean {
  if (!agentId.trim()) return false;
  const store = resolveStorage(storage);
  if (!store) return false;

  try {
    // 原因：写入 collapsed 状态时完整保留当前折叠周期的活跃高危键，防止持久化往返后丢键立即反弹；业务背景：闭合 CR P1-3；影响范围：writeDockUiState。
    const dismissedLimit =
      state.manualState === "collapsed"
        ? Infinity
        : DISMISSED_ISSUE_KEYS_LIMIT;
    const normalized: DockUiPersistedState = {
      manualState: state.manualState,
      dismissedIssueKeys: dedupeCappedIssueKeys(state.dismissedIssueKeys, dismissedLimit),
      updatedAt: Number.isFinite(state.updatedAt) ? state.updatedAt : Date.now(),
    };
    store.setItem(getDockUiStorageKey(agentId), JSON.stringify(normalized));
    return true;
  } catch {
    return false;
  }
}

/**
 * 计算 `pillVisible`（合格主会话恒显）与 `cardExpanded`（3 级优先级）分离状态机：
 * 1) 存在未在 `dismissedIssueKeys` 中的高等级告警 → 强制展开并重置 `manualState` 为 `"auto"` / 清理已确认键；
 * 2) 否则遵循用户手动状态 `"expanded"`（空闲回看跨 tick 不收起）或 `"collapsed"`（多告警并存保持收起）；
 * 3) 否则遵循自动展开：`hasChildren || isMainRunning || hasActiveAlert || hasIncompleteTodo`。
 */
export function computeDockVisibility(input: ComputeDockVisibilityInput): DockVisibilityResult {
  if (!input.isEligibleParent) {
    return {
      pillVisible: false,
      cardExpanded: false,
      shouldResetManualToAuto: false,
      nextPersistedState: input.persistedState,
    };
  }

  const activeKeySet = new Set(input.activeHighIssues.map((issue) => issue.key));
  const dismissedSet = new Set(input.persistedState.dismissedIssueKeys);
  const hasUnacknowledgedHighIssue = input.activeHighIssues.some(
    (issue) => !dismissedSet.has(issue.key),
  );

  // 原因：优先级 1——出现真正未被折叠确认的新高危告警时穿透折叠强制展开并重置手动折叠态；业务背景：阻塞风险不可长期掩盖；影响范围：Priority 1。
  if (hasUnacknowledgedHighIssue) {
    const needsReset =
      input.persistedState.manualState === "collapsed" ||
      input.persistedState.dismissedIssueKeys.some((k) => !activeKeySet.has(k));
    const nextPersistedState: DockUiPersistedState = needsReset
      ? {
          manualState: input.persistedState.manualState === "collapsed" ? "auto" : input.persistedState.manualState,
          dismissedIssueKeys: [],
          updatedAt: input.persistedState.updatedAt,
        }
      : input.persistedState;
    return {
      pillVisible: true,
      cardExpanded: true,
      shouldResetManualToAuto: input.persistedState.manualState === "collapsed",
      nextPersistedState,
    };
  }

  // 原因：优先级 2——无新未确认高危告警时严格遵循用户手动展开或手动收起；业务背景：支持空闲回看与多告警并存折叠稳定不抖动；影响范围：Priority 2。
  if (input.persistedState.manualState === "expanded") {
    return {
      pillVisible: true,
      cardExpanded: true,
      shouldResetManualToAuto: false,
      nextPersistedState: input.persistedState,
    };
  }
  if (input.persistedState.manualState === "collapsed") {
    return {
      pillVisible: true,
      cardExpanded: false,
      shouldResetManualToAuto: false,
      nextPersistedState: input.persistedState,
    };
  }

  // 原因：优先级 3——自动模式下四条件任一为真即展开，全假仅留底部胶囊；业务背景：日常免打扰；影响范围：Priority 3。
  const autoExpanded =
    input.hasChildren ||
    input.isMainRunning ||
    input.hasActiveAlert ||
    input.hasIncompleteTodo;

  return {
    pillVisible: true,
    cardExpanded: autoExpanded,
    shouldResetManualToAuto: false,
    nextPersistedState: input.persistedState,
  };
}

/** 用户主动折叠时，保留当前折叠周期全部活跃高等级告警键，仅对历史非活跃键施加最多 16 键的裁剪上限，并置 `manualState = "collapsed"`。 */
export function collapseDockUiState(
  prev: DockUiPersistedState,
  activeHighIssues: readonly Pick<LiveIssue, "key">[],
  nowMs: number = Date.now(),
): DockUiPersistedState {
  // 原因：先完整去重收集当前折叠周期的全部活跃高危键，再仅对历史非活跃键施加最多 DISMISSED_ISSUE_KEYS_LIMIT 裁剪；业务背景：闭合 CR P1-3 修复大量并发高危键收起后立刻反弹；影响范围：collapseDockUiState。
  const activeKeys = dedupeCappedIssueKeys(
    activeHighIssues.map((issue) => issue.key),
    Infinity,
  );
  const activeKeySet = new Set(activeKeys);
  const historicalKeys = dedupeCappedIssueKeys(
    prev.dismissedIssueKeys.filter((key) => !activeKeySet.has(key.trim())),
    DISMISSED_ISSUE_KEYS_LIMIT,
  );
  return {
    manualState: "collapsed",
    dismissedIssueKeys: [...historicalKeys, ...activeKeys],
    updatedAt: nowMs,
  };
}

/** 用户点击胶囊主动展开时置 `manualState = "expanded"`，确保空闲态跨 tick 保持可回看。 */
export function expandDockUiState(
  prev: DockUiPersistedState,
  nowMs: number = Date.now(),
): DockUiPersistedState {
  return {
    manualState: "expanded",
    dismissedIssueKeys: dedupeCappedIssueKeys(prev.dismissedIssueKeys),
    updatedAt: nowMs,
  };
}

/** 根据当前面板展开态切换为收起或展开后的新状态。 */
export function toggleDockUiState(
  currentExpanded: boolean,
  prev: DockUiPersistedState,
  activeHighIssues: readonly Pick<LiveIssue, "key">[],
  nowMs: number = Date.now(),
): DockUiPersistedState {
  return currentExpanded
    ? collapseDockUiState(prev, activeHighIssues, nowMs)
    : expandDockUiState(prev, nowMs);
}

/** 从存储读取、计算显隐并在发生 Priority 1 破窗重置时回写存储，供控制器与单测直接复用。 */
export function reconcileDockUiState(
  input: ReconcileDockUiInput,
  storage?: StorageLike | null,
  nowMs: number = Date.now(),
): DockVisibilityResult {
  const persisted = readDockUiState(input.agentId, storage);
  const result = computeDockVisibility({
    isEligibleParent: input.isEligibleParent,
    hasChildren: input.hasChildren,
    isMainRunning: input.isMainRunning,
    hasActiveAlert: input.hasActiveAlert,
    hasIncompleteTodo: input.hasIncompleteTodo,
    activeHighIssues: input.activeHighIssues,
    persistedState: persisted,
  });
  if (result.nextPersistedState !== persisted) {
    writeDockUiState(
      input.agentId,
      {
        ...result.nextPersistedState,
        updatedAt: nowMs,
      },
      storage,
    );
  }
  return result;
}

/**
 * 原因：判断会话是否具备挂载 Dock 与胶囊的主会话资格；
 * 业务背景：严格遵循"只在主会话展示"，子 Agent 自身即使有子任务也不得渲染 Dock/胶囊；
 * 影响范围：client/ui-state.ts 与 index.client.tsx。
 */
export function isMainDockAgent(agent: DockAgentEligibilityLike | null | undefined): boolean {
  if (!agent) return false;
  return isEligibleDockParent(agent) && resolveParentAgentId(agent) === null;
}

/**
 * 原因：聚合主会话与直属子 Agent 的 HUD 告警计数、活跃告警标志及命名空间隔离的高危键；
 * 业务背景：子 Agent 高危告警以 subagent:<id>:<key> 隔离并穿透主卡片折叠，同时向主头部/HUD 区域提供子任务汇总；
 * 影响范围：client/ui-state.ts、index.client.tsx 与 client/web.ts。
 */
export function aggregateDockAlertState(input: AggregateDockAlertStateInput): DockAlertAggregation {
  // 原因：使用去重集合合并主与全部直属子 Agent 的高危告警键（同时兜底 liveIssues 中 severity==="high" 条目），确保点击收起时所有活跃高危告警一次写入 dismissedIssueKeys 不漏键回弹；业务背景：模块 1.5 高危告警收起保护；影响范围：aggregateDockAlertState。
  const activeHighIssues: Array<Pick<LiveIssue, "key">> = [];
  const seenHighKeys = new Set<string>();
  const pushHighKey = (key: string): void => {
    const trimmed = key.trim();
    if (!trimmed || seenHighKeys.has(trimmed)) return;
    seenHighKeys.add(trimmed);
    activeHighIssues.push({ key: trimmed });
  };

  for (const issue of input.mainEvaluation?.activeHighIssues ?? []) {
    pushHighKey(issue.key);
  }
  for (const issue of input.mainEvaluation?.liveIssues ?? []) {
    if (issue.severity === "high") {
      pushHighKey(issue.key);
    }
  }

  const seenSubIds = new Set<string>();
  let subHighCount = 0;
  let subAlertCount = 0;
  let subAlertAgentCount = 0;

  for (const sub of input.subagents) {
    if (!sub.id || seenSubIds.has(sub.id)) continue;
    seenSubIds.add(sub.id);
    const subEval = input.subagentEvaluations?.[sub.id]?.evaluation;
    if (!subEval) continue;

    // 原因：子任务总告警数与单任务 hasActiveAlert 口径对齐（liveIssues + 测试失败）；业务背景：供主 HUD 汇总展示；影响范围：subAlertCount。
    const subAlerts = subEval.liveIssues.length + (subEval.testStatus?.status === "failed" ? 1 : 0);
    subHighCount += subEval.activeHighIssues.length;
    subAlertCount += subAlerts;
    if (subEval.hasActiveAlert || subAlerts > 0) {
      subAlertAgentCount += 1;
    }
    // 原因：为每个子 Agent 高危告警键加 subagent:<id>: 前缀并同步兜底 liveIssues 高危项；业务背景：折叠确认按子任务隔离，避免收起瞬间被未记入的高危键弹回；影响范围：Priority 1 破窗展开。
    for (const issue of subEval.activeHighIssues) {
      pushHighKey(`subagent:${sub.id}:${issue.key}`);
    }
    for (const issue of subEval.liveIssues) {
      if (issue.severity === "high") {
        pushHighKey(`subagent:${sub.id}:${issue.key}`);
      }
    }
  }

  return {
    subHighCount,
    subAlertCount,
    subAlertAgentCount,
    hasActiveAlert: Boolean(input.mainEvaluation?.hasActiveAlert) || subAlertCount > 0 || subAlertAgentCount > 0,
    activeHighIssues,
  };
}
