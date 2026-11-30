import { useSyncExternalStore } from "react";
import { toHostScopedKey } from "../sidebar/sidebar-model";
import { readLocalJson, subscribeLocalStorage, writeLocalJson } from "../web";

export { toHostScopedKey };

export const UI_STORE_STORAGE_KEY = "paseo-multi-repo.ui-state.v1";

export type DiffViewMode = "unified" | "split";

/** MRW-001：单仓工作区隔离模式枚举，持久化记住用户最近选择的单仓打开方式（DEC-MRW001-06）。 */
export type SingleRepoIsolationMode = "branch-off" | "local" | "checkout-branch"; // 支持新建 Worktree 分支、直开本地目录与检出已有分支三种模式

export interface UiStoreState {
  /** 折叠的项目分组 key 集合（已按 Host 作用域隔离）。 */
  readonly collapsedProjects: Readonly<Record<string, true>>;
  /** 统一列表按项目分组（git:<commonDir> / project:<projectId>）的折叠状态集合（默认 {} 全展开）。 */
  readonly collapsedProjectGroups: Readonly<Record<string, boolean>>;
  /** 折叠子仓列表的多仓工作区 Host-qualified key 集合。 */
  readonly collapsedMultiWorkspaces: Readonly<Record<string, true>>;
  /** MSG-001：折叠子会话列表的多仓子仓 key 集合（格式 `${workspaceKey}:${repo.id}`，默认 {} 全展开，CONTRACT-MSG001-04）。 */
  readonly collapsedMultiRepos: Readonly<Record<string, true>>; // 黑名单式存储：未登记即默认展开，兼容旧版 v1 快照
  /**
   * 显式展开子会话列表的父 Agent Host-qualified key 集合。
   * 默认为空对象 `{}`，保证所有父会话的子会话在初始加载时全部折叠。
   */
  readonly expandedParentAgents: Readonly<Record<string, true>>;
  /** 各多仓工作区（Host-qualified key）当前聚焦的子仓 ID，供侧边栏与 Diff 面板联动。 */
  readonly focusedRepoByWorkspace: Readonly<Record<string, string>>;
  /** Diff 视图模式偏好（Unified / Split）。 */
  readonly diffViewMode: DiffViewMode;
  /** Diff 代码行是否自动折行（false 时启用横向滚动）。 */
  readonly diffWrapLines: boolean;
  /** 顶部工具栏与搜索区是否折叠（持久化保存，折叠后为会话列表腾出更多纵向空间）。 */
  readonly toolbarCollapsed: boolean;
  readonly hostHeaderNavCollapsed: boolean; // 独立保存宿主顶部导航折叠偏好。
  /** MRW-001：新建工作区向导中单仓模式的默认隔离策略，默认 `"branch-off"`（DEC-MRW001-06）。 */
  readonly singleRepoIsolationMode: SingleRepoIsolationMode; // 持久化设备级单仓隔离模式偏好，避免污染 host 级 pluginSettings
  // 决策 C：移除多余的 showEmptyWorkspaces 开关字段，空工作区规则由侧边栏模型固定收敛
}

function createEmptyState(): UiStoreState {
  return {
    collapsedProjects: {},
    collapsedProjectGroups: {}, // 统一列表项目分组默认全部展开
    collapsedMultiWorkspaces: {},
    collapsedMultiRepos: {}, // MSG-001：多仓各子仓默认全部展开（未记录即展开）
    expandedParentAgents: {},
    focusedRepoByWorkspace: {},
    diffViewMode: "unified",
    diffWrapLines: true,
    // 顶部工具栏默认展开，供用户按需收起（决策 C 已移除 showEmptyWorkspaces 开关）
    toolbarCollapsed: false,
    hostHeaderNavCollapsed: false, // 首次使用仍显示宿主顶部导航。
    singleRepoIsolationMode: "branch-off", // 默认新建 Worktree 分支模式，与既有单仓行为保持安全一致
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeBooleanFlags(raw: unknown): Record<string, true> {
  if (!isPlainRecord(raw)) return {};
  const result: Record<string, true> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k && v === true) {
      result[k] = true;
    }
  }
  return result;
}

function sanitizeStringMap(raw: unknown): Record<string, string> {
  if (!isPlainRecord(raw)) return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k && typeof v === "string" && v.length > 0) {
      result[k] = v;
    }
  }
  return result;
}

function sanitizeSingleRepoIsolationMode(raw: unknown): SingleRepoIsolationMode { // 校验并清洗单仓隔离模式持久化值，兼容旧快照与非法枚举
  if (raw === "branch-off" || raw === "local" || raw === "checkout-branch") { // 仅放行受支持的三种合法隔离枚举
    return raw; // 返回有效持久化值
  } // 结束合法枚举判定
  return "branch-off"; // 旧版 v1 快照缺失或包含非法值时安全回退默认 "branch-off"
} // 结束单仓模式清洗辅助

function sanitizeState(raw: unknown): UiStoreState {
  if (!isPlainRecord(raw)) {
    return createEmptyState();
  }
  return {
    collapsedProjects: sanitizeBooleanFlags(raw.collapsedProjects),
    collapsedProjectGroups: sanitizeBooleanFlags(raw.collapsedProjectGroups), // 兼容旧版 v1 快照：缺失时回退空对象全展开
    collapsedMultiWorkspaces: sanitizeBooleanFlags(raw.collapsedMultiWorkspaces),
    collapsedMultiRepos: sanitizeBooleanFlags(raw.collapsedMultiRepos), // MSG-001：清洗子仓折叠标记，兼容旧 v1 快照并剔除非 true 坏值
    expandedParentAgents: sanitizeBooleanFlags(raw.expandedParentAgents),
    focusedRepoByWorkspace: sanitizeStringMap(raw.focusedRepoByWorkspace),
    diffViewMode: raw.diffViewMode === "split" ? "split" : "unified",
    diffWrapLines: typeof raw.diffWrapLines === "boolean" ? raw.diffWrapLines : true,
    // 兼容旧版 localStorage 快照：缺省字段安全回退默认值，旧快照若含冗余字段则自动忽略（决策 D）
    toolbarCollapsed: typeof raw.toolbarCollapsed === "boolean" ? raw.toolbarCollapsed : false,
    hostHeaderNavCollapsed: raw.hostHeaderNavCollapsed === true, // 旧 v1 快照缺少该字段时保持展开。
    singleRepoIsolationMode: sanitizeSingleRepoIsolationMode(raw.singleRepoIsolationMode), // 兼容旧 v1 快照与非法枚举值，保留其余全部有效偏好
  };
}

function loadStateFromStorage(): UiStoreState {
  const raw = readLocalJson(UI_STORE_STORAGE_KEY, null as unknown);
  return sanitizeState(raw);
}

let currentState: UiStoreState = loadStateFromStorage();
const listeners = new Set<() => void>();
let unsubscribeStorage: (() => void) | null = null;

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function ensureStorageSubscription(): void {
  if (unsubscribeStorage || listeners.size === 0) return;
  unsubscribeStorage = subscribeLocalStorage(UI_STORE_STORAGE_KEY, () => {
    currentState = loadStateFromStorage();
    emitChange();
  });
}

function teardownStorageSubscriptionIfIdle(): void {
  if (listeners.size === 0 && unsubscribeStorage) {
    unsubscribeStorage();
    unsubscribeStorage = null;
  }
}

function updateState(updater: (prev: UiStoreState) => UiStoreState): void {
  const next = updater(currentState);
  if (next === currentState) return;
  currentState = next;
  writeLocalJson(UI_STORE_STORAGE_KEY, currentState);
  emitChange();
}

function toggleFlagRecord(
  record: Readonly<Record<string, boolean>>,
  key: string,
): Record<string, true> {
  if (!key) {
    const copy: Record<string, true> = {};
    for (const [k, v] of Object.entries(record)) {
      if (v) copy[k] = true;
    }
    return copy;
  }
  const next: Record<string, true> = {};
  for (const [k, v] of Object.entries(record)) {
    if (v) next[k] = true;
  }
  if (next[key]) {
    delete next[key];
  } else {
    next[key] = true;
  }
  return next;
}

export function getUiStoreSnapshot(): UiStoreState {
  return currentState;
}

export function subscribeUiStore(listener: () => void): () => void {
  listeners.add(listener);
  ensureStorageSubscription();
  return () => {
    listeners.delete(listener);
    teardownStorageSubscriptionIfIdle();
  };
}

/**
 * 订阅设备级 UI Store（`useSyncExternalStore` 保证并发渲染一致性）。
 */
export function useUiStore(): UiStoreState {
  return useSyncExternalStore(subscribeUiStore, getUiStoreSnapshot, getUiStoreSnapshot);
}

export function toggleProject(projectKey: string): void {
  if (!projectKey) return;
  updateState((prev) => ({
    ...prev,
    collapsedProjects: toggleFlagRecord(prev.collapsedProjects, projectKey),
  }));
}

/** 切换并持久化统一侧边栏单仓项目分组的折叠状态。 */
export function toggleProjectGroupCollapsed(groupKey: string): void {
  if (!groupKey) return; // 空分组键忽略，避免污染持久化键空间
  updateState((prev) => ({
    ...prev,
    collapsedProjectGroups: toggleFlagRecord(prev.collapsedProjectGroups, groupKey), // 复用布尔开关记录工具并同步写回 localStorage
  }));
}

export function toggleMultiWorkspace(workspaceId: string): void {
  if (!workspaceId) return;
  updateState((prev) => ({
    ...prev,
    collapsedMultiWorkspaces: toggleFlagRecord(prev.collapsedMultiWorkspaces, workspaceId),
  }));
}

/**
 * MSG-001：切换并持久化单个多仓子仓的会话列表折叠状态（CONTRACT-MSG001-04）。
 * 原因：点击子仓行左侧折叠箭头时需独立折叠/展开该子仓下的归位会话，而不干扰其他子仓与 Diff 聚焦态。
 * 业务背景：`repoKey` 统一格式 `${workspaceKey}:${repo.id}`，按 Host/工作区/子仓三级隔离。
 * 影响范围：`MultiRepoSidebar.tsx` 子仓行折叠箭头与 `ui-store.test.ts`。
 */
export function toggleMultiRepo(repoKey: string): void { // 切换单个子仓折叠态
  if (!repoKey) return; // 空键安全忽略，防止污染持久化存储
  updateState((prev) => ({ // 复用统一更新与 localStorage 同步入口
    ...prev, // 保留其余所有 UI 偏好字段
    collapsedMultiRepos: toggleFlagRecord(prev.collapsedMultiRepos, repoKey), // 存在则删（展开），不存在则设 true（折叠）
  })); // 完成状态提交
} // 结束 toggleMultiRepo

/**
 * MSG-001：显式展开单个多仓子仓会话列表（若当前本就展开则 no-op 不触发存储写入与订阅通知，CONTRACT-MSG001-04）。
 * 原因：用户在已折叠的子仓上点击 `+` 新建会话成功后，须立刻展开该子仓让新建会话立即可见。
 * 业务背景：保持幂等性避免无意义的 localStorage 写入与组件重渲染。
 * 影响范围：`MultiRepoSidebar.tsx` 的 `handleCreateRepoSession` 与 `ui-store.test.ts`。
 */
export function expandMultiRepo(repoKey: string): void { // 显式展开指定子仓
  if (!repoKey) return; // 空键直接忽略
  updateState((prev) => { // 复用统一状态更新通道
    if (!Object.prototype.hasOwnProperty.call(prev.collapsedMultiRepos, repoKey)) { // 目标子仓本就未折叠（含防原型键误判）
      return prev; // 返回原引用使 updateState 直接短路，不写存储不通知 listener
    } // 结束幂等短路判定
    const next: Record<string, true> = { ...prev.collapsedMultiRepos }; // 浅拷贝剩余折叠记录
    delete next[repoKey]; // 移除目标子仓折叠键使其恢复展开
    return { // 返回新状态快照
      ...prev, // 保留其他全部 UI 状态
      collapsedMultiRepos: next, // 更新后的子仓折叠表
    };
  }); // 完成状态更新
} // 结束 expandMultiRepo

/**
 * MSG-001：一键展开所有已折叠的多仓子仓（若已为空则 no-op 不触发多余通知，CONTRACT-MSG001-04）。
 * 原因：工具栏「展开子会话」需同步恢复被折叠的子仓行，且当仅存在折叠子仓时也允许一键恢复全展开。
 * 业务背景：与 `expandAllSubAgents` 协同，不改变「折叠子会话」仅收起父子会话树的语义。
 * 影响范围：`MultiRepoSidebar.tsx` 顶部工具栏按钮与 `ui-store.test.ts`。
 */
export function expandAllMultiRepos(): void { // 一键展开所有多仓子仓
  updateState((prev) => { // 复用统一状态更新通道
    if (Object.keys(prev.collapsedMultiRepos).length === 0) { // 已为空表时直接短路
      return prev; // 返回原引用避免多余写入与订阅通知
    } // 结束空表短路判定
    return { // 返回清空折叠表后的新状态
      ...prev, // 保留其余所有 UI 状态
      collapsedMultiRepos: {}, // 清空全部子仓折叠记录恢复全展开
    };
  }); // 完成状态提交
} // 结束 expandAllMultiRepos

export function toggleParentAgent(parentAgentId: string): void {
  if (!parentAgentId) return;
  updateState((prev) => ({
    ...prev,
    expandedParentAgents: toggleFlagRecord(prev.expandedParentAgents, parentAgentId),
  }));
}

/**
 * 一键全部折叠所有父会话的子会话。
 */
export function collapseAllSubAgents(): void {
  updateState((prev) => {
    if (Object.keys(prev.expandedParentAgents).length === 0) {
      return prev;
    }
    return {
      ...prev,
      expandedParentAgents: {},
    };
  });
}

/**
 * 一键展开指定的全部父会话子会话。
 */
export function expandAllSubAgents(parentAgentIds: readonly string[]): void {
  const nextExpanded: Record<string, true> = {};
  for (const id of parentAgentIds) {
    if (id) {
      nextExpanded[id] = true;
    }
  }
  updateState((prev) => ({
    ...prev,
    expandedParentAgents: nextExpanded,
  }));
}

/**
 * 记录某个工作区当前聚焦的子仓 ID；传 null 或空串可清除聚焦状态。
 */
export function setFocusedRepo(workspaceId: string, repoId: string | null): void {
  if (!workspaceId) return;
  updateState((prev) => {
    const nextFocused: Record<string, string> = { ...prev.focusedRepoByWorkspace };
    if (!repoId) {
      if (!(workspaceId in nextFocused)) return prev;
      delete nextFocused[workspaceId];
    } else {
      if (nextFocused[workspaceId] === repoId) return prev;
      nextFocused[workspaceId] = repoId;
    }
    return {
      ...prev,
      focusedRepoByWorkspace: nextFocused,
    };
  });
}

/**
 * 切换并持久化 Diff 视图模式（Unified / Split）。
 */
export function setDiffViewMode(mode: DiffViewMode): void {
  updateState((prev) => {
    if (prev.diffViewMode === mode) return prev;
    return {
      ...prev,
      diffViewMode: mode,
    };
  });
}

/**
 * 切换并持久化 Diff 自动折行 / 横向滚动偏好。
 */
export function setDiffWrapLines(wrap: boolean): void {
  updateState((prev) => {
    if (prev.diffWrapLines === wrap) return prev;
    return {
      ...prev,
      diffWrapLines: wrap,
    };
  });
}

/**
 * 切换顶部工具栏收起/展开状态并持久化（满足需求 1 节省侧边栏纵向空间）。
 */
export function toggleToolbarCollapsed(): void {
  updateState((prev) => ({
    ...prev,
    toolbarCollapsed: !prev.toolbarCollapsed,
  }));
}

/**
 * 显式设置顶部工具栏收起/展开状态并持久化。
 */
export function setToolbarCollapsed(collapsed: boolean): void {
  updateState((prev) => {
    if (prev.toolbarCollapsed === collapsed) return prev;
    return {
      ...prev,
      toolbarCollapsed: collapsed,
    };
  });
}

export function toggleHostHeaderNavCollapsed(): void { // 响应插件工具栏的一键收起或展开。
  setHostHeaderNavCollapsed(!currentState.hostHeaderNavCollapsed); // 反转最新偏好并复用统一写入入口。
} // 结束宿主导航状态切换。

export function setHostHeaderNavCollapsed(collapsed: boolean): void { // 显式设置宿主导航偏好。
  updateState((prev) => { // 沿用 v1 快照持久化和状态订阅。
    if (prev.hostHeaderNavCollapsed === collapsed) return prev; // 相同值无需再次写入或通知。
    return { ...prev, hostHeaderNavCollapsed: collapsed }; // 保留其余插件偏好。
  }); // 完成状态提交。
} // 结束宿主导航状态设置。

/**
 * MRW-001：显式切换并持久化单仓工作区隔离模式（DEC-MRW001-06），影响新建工作区向导单仓默认选项。
 */
export function setSingleRepoIsolationMode(mode: SingleRepoIsolationMode): void { // 导出单仓隔离模式写入入口
  const safeMode = sanitizeSingleRepoIsolationMode(mode); // 运行时兜底清洗，防止非法字符串写入存储
  updateState((prev) => { // 复用统一状态更新与 localStorage 同步通道
    if (prev.singleRepoIsolationMode === safeMode) return prev; // 值未变化时跳过写入与订阅通知
    return { ...prev, singleRepoIsolationMode: safeMode }; // 保留其余全部 UI 状态字段
  }); // 结束状态更新
} // 结束单仓模式持久化函数

// 决策 C：已移除 toggleShowEmptyWorkspaces / setShowEmptyWorkspaces，保持 UI Store 最小够用

/**
 * 单测专用：重置内存态并同步清理持久化存储，恢复默认全折叠初始状态。
 */
export function resetUiStoreForTest(): void {
  currentState = createEmptyState();
  writeLocalJson(UI_STORE_STORAGE_KEY, currentState);
  emitChange();
}
