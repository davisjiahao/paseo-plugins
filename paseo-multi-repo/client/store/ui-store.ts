import { useSyncExternalStore } from "react";
import { toHostScopedKey } from "../sidebar/sidebar-model";
import { readLocalJson, subscribeLocalStorage, writeLocalJson } from "../web";

export { toHostScopedKey };

export const UI_STORE_STORAGE_KEY = "paseo-multi-repo.ui-state.v1";

export type DiffViewMode = "unified" | "split";

export interface UiStoreState {
  /** 折叠的项目分组 key 集合（已按 Host 作用域隔离）。 */
  readonly collapsedProjects: Readonly<Record<string, true>>;
  /** 折叠子仓列表的多仓工作区 Host-qualified key 集合。 */
  readonly collapsedMultiWorkspaces: Readonly<Record<string, true>>;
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
}

function createEmptyState(): UiStoreState {
  return {
    collapsedProjects: {},
    collapsedMultiWorkspaces: {},
    expandedParentAgents: {},
    focusedRepoByWorkspace: {},
    diffViewMode: "unified",
    diffWrapLines: true,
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

function sanitizeState(raw: unknown): UiStoreState {
  if (!isPlainRecord(raw)) {
    return createEmptyState();
  }
  return {
    collapsedProjects: sanitizeBooleanFlags(raw.collapsedProjects),
    collapsedMultiWorkspaces: sanitizeBooleanFlags(raw.collapsedMultiWorkspaces),
    expandedParentAgents: sanitizeBooleanFlags(raw.expandedParentAgents),
    focusedRepoByWorkspace: sanitizeStringMap(raw.focusedRepoByWorkspace),
    diffViewMode: raw.diffViewMode === "split" ? "split" : "unified",
    diffWrapLines: typeof raw.diffWrapLines === "boolean" ? raw.diffWrapLines : true,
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
  record: Readonly<Record<string, true>>,
  key: string,
): Record<string, true> {
  if (!key) return { ...record };
  const next: Record<string, true> = { ...record };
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

export function toggleMultiWorkspace(workspaceId: string): void {
  if (!workspaceId) return;
  updateState((prev) => ({
    ...prev,
    collapsedMultiWorkspaces: toggleFlagRecord(prev.collapsedMultiWorkspaces, workspaceId),
  }));
}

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
 * 单测专用：重置内存态并同步清理持久化存储，恢复默认全折叠初始状态。
 */
export function resetUiStoreForTest(): void {
  currentState = createEmptyState();
  writeLocalJson(UI_STORE_STORAGE_KEY, currentState);
  emitChange();
}
