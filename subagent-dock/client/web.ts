import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginPaseoApi } from "@getpaseo/plugin/client";
import {
  canArchiveSubagent,
  formatContextTokens,
  formatProviderModel,
  formatSubagentStatusWithElapsed,
  getSubagentDisplayTitle,
  getSubagentStatusMeta,
  type SubagentSnapshotLike,
} from "../shared/subagents";

// 本地声明最小 DOM 接口，使插件无需修改 tsconfig.json 的 lib 即可在 Web/Desktop 端安全操作 DOM。
interface DomStyleMap {
  paddingLeft?: string;
  paddingRight?: string;
  maxWidth?: string;
  order?: string;
  setProperty(name: string, value: string): void;
}

interface DomRect {
  readonly left: number;
  readonly right: number;
  readonly width: number;
}

interface DomEvent {
  stopPropagation(): void;
  preventDefault(): void;
}

interface DomDataset {
  [key: string]: string | undefined;
}

interface DomElement {
  id: string;
  textContent: string | null;
  className: string;
  disabled?: boolean;
  title?: string;
  type?: string;
  readonly style: DomStyleMap;
  readonly dataset: DomDataset;
  readonly parentElement: DomElement | null;
  readonly firstElementChild: DomElement | null;
  readonly nextElementSibling: DomElement | null;
  readonly previousElementSibling: DomElement | null;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  appendChild(child: DomElement): DomElement;
  insertBefore(newNode: DomElement, referenceNode: DomElement | null): DomElement;
  replaceChildren(...nodes: DomElement[]): void;
  remove(): void;
  querySelector(selector: string): DomElement | null;
  querySelectorAll?(selector: string): ArrayLike<DomElement>;
  addEventListener(type: string, listener: (event: DomEvent) => void): void;
  getBoundingClientRect(): DomRect;
}

interface DomDocument {
  readonly head: DomElement | null;
  createElement(tagName: string): DomElement;
  getElementById(id: string): DomElement | null;
  querySelector(selector: string): DomElement | null;
  querySelectorAll?(selector: string): ArrayLike<DomElement>;
}

interface DomHistory {
  pushState(state: unknown, unused: string, url: string): void;
}

interface DomWindow {
  readonly history: DomHistory;
  dispatchEvent(event: DomEvent): boolean;
  requestAnimationFrame?(callback: () => void): number;
  cancelAnimationFrame?(id: number): void;
  getComputedStyle?(el: DomElement): { readonly flexGrow?: string; readonly overflow?: string };
}

interface NavigablePaseoApi extends PluginPaseoApi {
  readonly navigation?: {
    readonly openAgent?: (input: {
      readonly agentId: string;
      readonly serverId?: string;
      readonly focusHost?: boolean;
    }) => void;
  };
}

interface DomResizeObserver {
  observe(target: DomElement): void;
  disconnect(): void;
}

declare const document: DomDocument | undefined;
declare const window: DomWindow | undefined;
declare const ResizeObserver: { new (callback: () => void): DomResizeObserver } | undefined;
declare const btoa: ((input: string) => string) | undefined;
declare const TextEncoder: { new (): { encode(input: string): Uint8Array } } | undefined;
declare const PopStateEvent: { new (type: string, init?: { state?: unknown }): DomEvent } | undefined;
declare const Event: { new (type: string): DomEvent } | undefined;

export const DOCK_HOST_ATTR = "data-paseo-subagent-dock";
export type TimerHandle = ReturnType<typeof setInterval>;
const STYLE_ELEMENT_ID = "paseo-subagent-dock-styles";
const LEGACY_DOCK_ID = "paseo-subagent-dock";
const WORKSPACE_PATH_SAFE_PATTERN = /^[A-Za-z0-9._~-]+$/;

// 按 parentAgentId 隔离帧级重试与尺寸监听句柄，避免 Atrium 多面板同时挂载时互相取消。
const pendingMountFrames = new Map<string, number>();
const dockResizeObservers = new Map<string, DomResizeObserver>();

function isWebEnvironment(platform: "ios" | "android" | "web"): boolean {
  return platform === "web" && typeof document !== "undefined" && typeof window !== "undefined";
}

function encodeUtf8Base64Url(input: string): string {
  if (typeof btoa !== "function" || typeof TextEncoder !== "function") {
    return encodeURIComponent(input);
  }
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** 与 Paseo 客户端路由一致地编码 workspaceId 路径段。 */
export function encodeWorkspaceIdForPathSegment(workspaceId: string): string {
  const trimmed = workspaceId.trim();
  if (!trimmed) return "";
  return WORKSPACE_PATH_SAFE_PATTERN.test(trimmed) ? trimmed : `b64_${encodeUtf8Base64Url(trimmed)}`;
}

/** 构造 Paseo 宿主内打开指定 Agent 的路由路径（对齐 buildHostAgentDetailRoute）。 */
export function buildHostAgentDetailRoute(
  serverId: string,
  agentId: string,
  workspaceId?: string | null,
): string {
  const cleanServerId = serverId.trim();
  const cleanAgentId = agentId.trim();
  if (!cleanServerId || !cleanAgentId) return "/";

  const cleanWorkspaceId = workspaceId?.trim();
  if (cleanWorkspaceId) {
    const encodedWorkspace = encodeWorkspaceIdForPathSegment(cleanWorkspaceId);
    if (!encodedWorkspace) return "/";
    return `/h/${encodeURIComponent(cleanServerId)}/workspace/${encodeURIComponent(encodedWorkspace)}?open=${encodeURIComponent(`agent:${cleanAgentId}`)}`;
  }

  return `/h/${encodeURIComponent(cleanServerId)}/agent/${encodeURIComponent(cleanAgentId)}`;
}

/** 在 Web/Desktop 端跳转到目标子 Agent。 */
export function navigateToSubagent(
  platform: "ios" | "android" | "web",
  paseo: PluginPaseoApi,
  target: {
    readonly serverId: string;
    readonly agentId: string;
    readonly workspaceId?: string | null;
  },
): void {
  if (!isWebEnvironment(platform)) return;

  // 若未来宿主版本暴露 navigation.openAgent 则优先使用原生导航接口。
  const navigable = paseo as NavigablePaseoApi;
  if (typeof navigable.navigation?.openAgent === "function") {
    navigable.navigation.openAgent({
      agentId: target.agentId,
      serverId: target.serverId,
      focusHost: false,
    });
    return;
  }

  if (typeof window === "undefined") return;
  const route = buildHostAgentDetailRoute(target.serverId, target.agentId, target.workspaceId);
  const state = { id: `subagent-dock-${Date.now()}` };
  window.history.pushState(state, "", route);
  if (typeof PopStateEvent === "function") {
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  } else if (typeof Event === "function") {
    window.dispatchEvent(new Event("popstate"));
  }
}

const DOCK_STYLES_CSS = `
    [data-testid="subagents-track-header"] {
      display: none !important;
    }
    [${DOCK_HOST_ATTR}] {
      width: 100%;
      padding: 0 0 8px 0;
      box-sizing: border-box;
      flex-shrink: 0;
    }
    [${DOCK_HOST_ATTR}] .sd-card {
      width: 100%;
      max-width: none;
      margin: 0;
      border: 1px solid var(--sd-border);
      border-radius: 12px;
      background: var(--sd-surface1);
      color: var(--sd-fg);
      overflow: hidden;
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.06);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    [${DOCK_HOST_ATTR}] .sd-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      height: 32px;
      padding: 0 12px;
      background: color-mix(in srgb, var(--sd-surface2) 70%, var(--sd-surface1));
      border-bottom: 1px solid color-mix(in srgb, var(--sd-border) 75%, transparent);
      font-size: 11.5px;
      color: var(--sd-fg-muted);
      user-select: none;
    }
    [${DOCK_HOST_ATTR}] .sd-header-title {
      display: flex;
      align-items: center;
      gap: 6px;
      font-weight: 600;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    [${DOCK_HOST_ATTR}] .sd-header-dot {
      width: 6px;
      height: 6px;
      border-radius: 999px;
      flex-shrink: 0;
    }
    [${DOCK_HOST_ATTR}] .sd-header-label {
      color: var(--sd-fg);
      font-weight: 600;
      letter-spacing: -0.01em;
    }
    [${DOCK_HOST_ATTR}] .sd-count-badge {
      padding: 1px 7px;
      border-radius: 999px;
      background: var(--sd-surface0);
      border: 1px solid color-mix(in srgb, var(--sd-border) 80%, transparent);
      color: var(--sd-fg-muted);
      font-size: 10.5px;
      font-weight: 600;
      line-height: 1.4;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    [${DOCK_HOST_ATTR}] .sd-collapse-btn {
      appearance: none;
      -webkit-appearance: none;
      border: 1px solid transparent;
      background: transparent;
      color: var(--sd-fg-muted);
      font-size: 11px;
      font-weight: 500;
      line-height: 1;
      padding: 4px 8px;
      border-radius: 6px;
      cursor: pointer;
      transition: background-color 120ms ease, color 120ms ease;
    }
    [${DOCK_HOST_ATTR}] .sd-collapse-btn:hover {
      background: color-mix(in srgb, var(--sd-fg) 7%, transparent);
      color: var(--sd-fg);
    }
    [${DOCK_HOST_ATTR}] .sd-list {
      max-height: 192px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
    }
    [${DOCK_HOST_ATTR}] .sd-row {
      display: flex;
      align-items: center;
      gap: 10px;
      min-height: 36px;
      padding: 7px 12px;
      box-sizing: border-box;
      cursor: pointer;
      border-bottom: 1px solid color-mix(in srgb, var(--sd-border) 50%, transparent);
      transition: background-color 120ms ease;
    }
    [${DOCK_HOST_ATTR}] .sd-row:last-child {
      border-bottom: none;
    }
    [${DOCK_HOST_ATTR}] .sd-row:hover {
      background: color-mix(in srgb, var(--sd-surface2) 65%, transparent);
    }
    [${DOCK_HOST_ATTR}] .sd-dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      flex-shrink: 0;
    }
    [${DOCK_HOST_ATTR}] .sd-dot-pulse {
      animation: sd-pulse 1.5s ease-in-out infinite;
    }
    @keyframes sd-pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.85); }
    }
    [${DOCK_HOST_ATTR}] .sd-title {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 12.5px;
      font-weight: 500;
      color: var(--sd-fg);
    }
    [${DOCK_HOST_ATTR}] .sd-status {
      flex: 0 0 auto;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 500;
      line-height: 1.3;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    [${DOCK_HOST_ATTR}] .sd-status-running {
      color: var(--sd-accent);
      background: color-mix(in srgb, var(--sd-accent) 12%, transparent);
    }
    [${DOCK_HOST_ATTR}] .sd-status-attention {
      color: var(--sd-warning);
      background: color-mix(in srgb, var(--sd-warning) 14%, transparent);
    }
    [${DOCK_HOST_ATTR}] .sd-status-error {
      color: var(--sd-danger);
      background: color-mix(in srgb, var(--sd-danger) 12%, transparent);
    }
    [${DOCK_HOST_ATTR}] .sd-status-idle {
      color: var(--sd-success);
      background: color-mix(in srgb, var(--sd-success) 12%, transparent);
    }
    [${DOCK_HOST_ATTR}] .sd-meta {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex: 0 1 auto;
      min-width: 0;
      color: var(--sd-fg-muted);
      font-size: 11px;
      white-space: nowrap;
    }
    [${DOCK_HOST_ATTR}] .sd-model {
      max-width: 170px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    [${DOCK_HOST_ATTR}] .sd-tokens {
      flex: 0 0 auto;
      padding-left: 6px;
      border-left: 1px solid color-mix(in srgb, var(--sd-border) 70%, transparent);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    [${DOCK_HOST_ATTR}] .sd-archive-btn {
      appearance: none;
      -webkit-appearance: none;
      flex-shrink: 0;
      border: 1px solid var(--sd-border);
      background: var(--sd-surface0);
      color: var(--sd-fg-muted);
      font-size: 11px;
      font-weight: 500;
      line-height: 1;
      padding: 4px 8px;
      border-radius: 6px;
      cursor: pointer;
      transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
    }
    [${DOCK_HOST_ATTR}] .sd-archive-btn:hover:not(:disabled) {
      color: var(--sd-fg);
      background: var(--sd-surface2);
      border-color: color-mix(in srgb, var(--sd-fg) 22%, var(--sd-border));
    }
    [${DOCK_HOST_ATTR}] .sd-archive-btn:disabled {
      opacity: 0.55;
      cursor: default;
    }
`;

function ensureStyles(): void {
  if (typeof document === "undefined" || !document.head) return;
  let style = document.getElementById(STYLE_ELEMENT_ID);
  if (!style) {
    style = document.createElement("style");
    style.id = STYLE_ELEMENT_ID;
    document.head.appendChild(style);
  }
  // 热重载或插件升级时直接覆盖旧样式文本，防止宿主属性/类名变更后旧 <style> 失效。
  if (style.textContent !== DOCK_STYLES_CSS) {
    style.textContent = DOCK_STYLES_CSS;
  }
}

function isDomElement(value: unknown): value is DomElement {
  return Boolean(
    value &&
      typeof value === "object" &&
      "parentElement" in value &&
      typeof (value as { querySelector?: unknown }).querySelector === "function",
  );
}

function isDockElement(el: DomElement): boolean {
  return el.getAttribute(DOCK_HOST_ATTR) !== null || el.id === LEGACY_DOCK_ID;
}

function previousNonDockSibling(el: DomElement): DomElement | null {
  let prev = el.previousElementSibling;
  while (prev && isDockElement(prev)) {
    prev = prev.previousElementSibling;
  }
  return prev;
}

function nextNonDockSibling(el: DomElement): DomElement | null {
  let next = el.nextElementSibling;
  while (next && isDockElement(next)) {
    next = next.nextElementSibling;
  }
  return next;
}

function hasComposerControls(el: DomElement): boolean {
  return Boolean(
    el.querySelector('[data-testid="agent-controls-toolbar"]') ||
      el.querySelector('textarea, [contenteditable="true"]'),
  );
}

function hasToolbarAndInput(el: DomElement): boolean {
  return Boolean(
    el.querySelector('[data-testid="agent-controls-toolbar"]') &&
      el.querySelector('textarea, [contenteditable="true"]'),
  );
}

/**
 * 查找 ComposerDock 的 [G, M, S] 容器及插入点 M：
 * - 当传入 DOM anchorEl（位于 G 内 AgentTracks 胶囊栏）时，向上查找 !hasComposerControls(cur) 且紧邻下一个非 Dock 兄弟同时含 toolbar 与输入区的节点；
 * - 仅当 anchorEl 非 DOM 元素回退时，才从 toolbar/textarea 向上按 previousNonDockSibling 查找。
 */
export function findComposerDockSlot(anchorEl: unknown): { surface: DomElement; next: DomElement } | null {
  if (typeof document === "undefined") return null;

  if (isDomElement(anchorEl)) {
    let cur: DomElement | null = anchorEl;
    let fallback: { surface: DomElement; next: DomElement } | null = null;

    while (cur && cur.parentElement) {
      const surface: DomElement = cur.parentElement;
      if (!hasComposerControls(cur)) {
        const next = nextNonDockSibling(cur);
        if (next && hasToolbarAndInput(next)) {
          const candidate = { surface, next };
          const curStyle = window?.getComputedStyle?.(cur);
          const surfaceStyle = window?.getComputedStyle?.(surface);
          if (curStyle?.flexGrow === "1" || surfaceStyle?.overflow === "hidden") {
            return candidate;
          }
          if (!fallback) {
            fallback = candidate;
          }
        }
      }
      cur = surface;
    }

    return fallback;
  }

  const start: DomElement | null =
    document.querySelector('[data-testid="agent-controls-toolbar"]') ??
    document.querySelector('textarea, [contenteditable="true"]');
  if (!start) return null;

  let cur: DomElement | null = start;
  let fallback: { surface: DomElement; next: DomElement } | null = null;

  while (cur && cur.parentElement) {
    const surface: DomElement = cur.parentElement;
    const prev = previousNonDockSibling(cur);

    if (prev && hasToolbarAndInput(cur) && !hasComposerControls(prev)) {
      const candidate = { surface, next: cur };
      const prevStyle = window?.getComputedStyle?.(prev);
      const surfaceStyle = window?.getComputedStyle?.(surface);
      if (prevStyle?.flexGrow === "1" || surfaceStyle?.overflow === "hidden") {
        return candidate;
      }
      if (!fallback) {
        fallback = candidate;
      }
    }
    cur = surface;
  }

  return fallback;
}

function isAncestorElement(maybeAncestor: DomElement | null, node: DomElement): boolean {
  if (!maybeAncestor) return false;
  let cur = node.parentElement;
  while (cur) {
    if (cur === maybeAncestor) return true;
    cur = cur.parentElement;
  }
  return false;
}

function cleanupStaleDockElements(
  slotSurface: DomElement,
  parentAgentId: string,
  activeDockEl: DomElement,
): void {
  if (typeof document === "undefined") return;

  for (const el of findAllDockElements()) {
    if (el === activeDockEl) continue;
    const attrParentId = el.getAttribute(DOCK_HOST_ATTR)?.trim() ?? "";
    if (!attrParentId || attrParentId === parentAgentId) {
      el.remove();
      continue;
    }
    // 清理旧版本错插在 ComposerDock 外层祖先（如 Tab 栏与 ComposerDock 之间）的历史残留节点，不影响 Atrium 其他分屏的兄弟 surface。
    if (el.parentElement !== slotSurface && isAncestorElement(el.parentElement, slotSurface)) {
      el.remove();
    }
  }

  const legacyById = document.getElementById(LEGACY_DOCK_ID);
  if (legacyById && legacyById !== activeDockEl && legacyById.parentElement !== slotSurface) {
    legacyById.remove();
  }
  if (typeof document.querySelectorAll === "function") {
    const legacyNodes = document.querySelectorAll(`#${LEGACY_DOCK_ID}`);
    for (let i = 0; i < legacyNodes.length; i += 1) {
      const node = legacyNodes[i];
      if (node && node !== activeDockEl && node.parentElement !== slotSurface) {
        node.remove();
      }
    }
  }
}

function findAllDockElements(scope?: DomElement | null): DomElement[] {
  const root = scope ?? (typeof document !== "undefined" ? document : null);
  if (!root) return [];
  if (typeof root.querySelectorAll === "function") {
    const list = root.querySelectorAll(`[${DOCK_HOST_ATTR}]`);
    const result: DomElement[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (item) result.push(item);
    }
    return result;
  }
  const single = root.querySelector(`[${DOCK_HOST_ATTR}]`);
  return single ? [single] : [];
}

function findDockElementByParent(parentAgentId: string, scope?: DomElement | null): DomElement | null {
  const all = findAllDockElements(scope);
  return all.find((el) => el.getAttribute(DOCK_HOST_ATTR) === parentAgentId) ?? null;
}

function applyThemeVars(dockEl: DomElement, colors: PluginTheme["colors"]): void {
  dockEl.style.setProperty("--sd-surface0", colors.surface0);
  dockEl.style.setProperty("--sd-surface1", colors.surface1);
  dockEl.style.setProperty("--sd-surface2", colors.surface2);
  dockEl.style.setProperty("--sd-border", colors.border);
  dockEl.style.setProperty("--sd-fg", colors.foreground);
  dockEl.style.setProperty("--sd-fg-muted", colors.foregroundMuted);
  dockEl.style.setProperty("--sd-accent", colors.accent);
  dockEl.style.setProperty("--sd-success", colors.statusSuccess);
  dockEl.style.setProperty("--sd-warning", colors.statusWarning);
  dockEl.style.setProperty("--sd-danger", colors.statusDanger);
}

function getToneColor(tone: ReturnType<typeof getSubagentStatusMeta>["tone"]): string {
  switch (tone) {
    case "running":
      return "var(--sd-accent)";
    case "attention":
      return "var(--sd-warning)";
    case "error":
      return "var(--sd-danger)";
    default:
      return "var(--sd-success)";
  }
}

export interface SyncSubagentDockOptions {
  readonly platform: "ios" | "android" | "web";
  readonly anchorEl: unknown;
  readonly parentAgentId: string;
  readonly visible: boolean;
  readonly subagents: readonly SubagentSnapshotLike[];
  readonly archivingIds: ReadonlySet<string>;
  readonly theme: PluginTheme;
  readonly onToggleCollapse: () => void;
  readonly onSelectSubagent: (subagent: SubagentSnapshotLike) => void;
  readonly onArchiveSubagent: (subagent: SubagentSnapshotLike) => Promise<void>;
}

function clearPendingMountFrame(parentAgentId?: string): void {
  if (typeof window === "undefined" || typeof window.cancelAnimationFrame !== "function") {
    if (parentAgentId) pendingMountFrames.delete(parentAgentId);
    else pendingMountFrames.clear();
    return;
  }

  if (parentAgentId) {
    const frameId = pendingMountFrames.get(parentAgentId);
    if (frameId !== undefined) {
      window.cancelAnimationFrame(frameId);
      pendingMountFrames.delete(parentAgentId);
    }
    return;
  }

  for (const frameId of pendingMountFrames.values()) {
    window.cancelAnimationFrame(frameId);
  }
  pendingMountFrames.clear();
}

function disconnectDockObserver(parentAgentId?: string): void {
  if (parentAgentId) {
    const observer = dockResizeObservers.get(parentAgentId);
    if (observer) {
      observer.disconnect();
      dockResizeObservers.delete(parentAgentId);
    }
    return;
  }

  for (const observer of dockResizeObservers.values()) {
    observer.disconnect();
  }
  dockResizeObservers.clear();
}

function pinPillFirstInComposerTrack(anchorEl: unknown): void {
  if (!isDomElement(anchorEl)) return;
  let cur: DomElement | null = anchorEl;
  while (cur && cur.parentElement) {
    const parent: DomElement = cur.parentElement;
    if (parent.getAttribute("data-testid") === "composer-track-scroll") {
      cur.style.order = "-1";
      return;
    }
    cur = parent;
  }
}

function syncDockAlignment(
  dockEl: DomElement,
  surface: DomElement,
  composerContainer: DomElement,
): void {
  const composerEl = composerContainer.firstElementChild ?? composerContainer;
  const surfaceRect = surface.getBoundingClientRect();
  const composerRect = composerEl.getBoundingClientRect();
  if (
    !Number.isFinite(surfaceRect.left) ||
    !Number.isFinite(surfaceRect.right) ||
    !Number.isFinite(composerRect.left) ||
    !Number.isFinite(composerRect.right) ||
    surfaceRect.width <= 0 ||
    composerRect.width <= 0
  ) {
    return;
  }

  const offsetLeft = Math.max(0, Math.round(composerRect.left - surfaceRect.left));
  const offsetRight = Math.max(0, Math.round(surfaceRect.right - composerRect.right));
  dockEl.style.paddingLeft = `${offsetLeft}px`;
  dockEl.style.paddingRight = `${offsetRight}px`;
}

/** 卸载常驻 Dock；传入 agentId 时仅卸载归属该父会话的节点，兼容 Atrium 分屏多会话同开。 */
export function unmountSubagentDock(platform: "ios" | "android" | "web", agentId?: string): void {
  if (!isWebEnvironment(platform) || typeof document === "undefined") return;
  clearPendingMountFrame(agentId);
  disconnectDockObserver(agentId);

  if (agentId) {
    const existing = findDockElementByParent(agentId);
    existing?.remove();
    return;
  }

  for (const existing of findAllDockElements()) {
    existing.remove();
  }
}

/** 在 Web/Desktop 端挂载并同步对应父会话 ComposerDock 上方的常驻子 Agent 列表。 */
export function syncSubagentDock(options: SyncSubagentDockOptions, allowRetry = true): void {
  if (!isWebEnvironment(options.platform) || typeof document === "undefined") return;
  clearPendingMountFrame(options.parentAgentId);
  ensureStyles();
  pinPillFirstInComposerTrack(options.anchorEl);

  if (!options.visible || options.subagents.length === 0) {
    unmountSubagentDock(options.platform, options.parentAgentId);
    return;
  }

  const slot = findComposerDockSlot(options.anchorEl);
  if (!slot) {
    // 首次切换会话或打开新分屏时 DOM 可能在下一帧才就绪，按 parentAgentId 补一次帧级重试。
    if (allowRetry && typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      const frameId = window.requestAnimationFrame(() => {
        pendingMountFrames.delete(options.parentAgentId);
        syncSubagentDock(options, false);
      });
      pendingMountFrames.set(options.parentAgentId, frameId);
    }
    return;
  }

  // 先查找当前 slot.surface 中对应 parentAgentId 的节点，否则查找文档内已有节点并迁移过来。
  let dockEl =
    findDockElementByParent(options.parentAgentId, slot.surface) ??
    findDockElementByParent(options.parentAgentId);
  if (!dockEl) {
    dockEl = document.createElement("div");
    dockEl.setAttribute(DOCK_HOST_ATTR, options.parentAgentId);
  }
  cleanupStaleDockElements(slot.surface, options.parentAgentId, dockEl);
  dockEl.dataset.agentId = options.parentAgentId;
  applyThemeVars(dockEl, options.theme.colors);
  syncDockAlignment(dockEl, slot.surface, slot.next);

  disconnectDockObserver(options.parentAgentId);
  if (typeof ResizeObserver === "function") {
    const composerEl = slot.next.firstElementChild ?? slot.next;
    const observer = new ResizeObserver(() => {
      syncDockAlignment(dockEl, slot.surface, slot.next);
    });
    observer.observe(slot.surface);
    if (composerEl !== slot.surface) {
      observer.observe(composerEl);
    }
    dockResizeObservers.set(options.parentAgentId, observer);
  }

  // 卡片占满经 paddingLeft/paddingRight 对齐后的内容宽度，与下方输入框 1px 精准对齐。
  const cardEl = document.createElement("div");
  cardEl.className = "sd-card";
  cardEl.style.maxWidth = "none";

  const activeCount = options.subagents.filter(
    (item) => item.status === "running" || item.status === "initializing" || Boolean(item.requiresAttention),
  ).length;

  const headerEl = document.createElement("div");
  headerEl.className = "sd-header";

  const headerTitleEl = document.createElement("div");
  headerTitleEl.className = "sd-header-title";

  const headerDotEl = document.createElement("span");
  headerDotEl.className = "sd-header-dot";
  headerDotEl.style.setProperty(
    "background-color",
    activeCount > 0 ? "var(--sd-accent)" : "var(--sd-fg-muted)",
  );

  const headerLabelEl = document.createElement("span");
  headerLabelEl.className = "sd-header-label";
  headerLabelEl.textContent = "子 Agent";

  const countBadgeEl = document.createElement("span");
  countBadgeEl.className = "sd-count-badge";
  countBadgeEl.textContent =
    activeCount > 0
      ? `${options.subagents.length} · ${activeCount} 进行中`
      : `${options.subagents.length}`;

  headerTitleEl.appendChild(headerDotEl);
  headerTitleEl.appendChild(headerLabelEl);
  headerTitleEl.appendChild(countBadgeEl);

  const collapseBtn = document.createElement("button");
  collapseBtn.type = "button";
  collapseBtn.className = "sd-collapse-btn";
  collapseBtn.textContent = "收起";
  collapseBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    event.preventDefault();
    options.onToggleCollapse();
  });

  headerEl.appendChild(headerTitleEl);
  headerEl.appendChild(collapseBtn);
  cardEl.appendChild(headerEl);

  const listEl = document.createElement("div");
  listEl.className = "sd-list";

  const nowMs = Date.now();
  for (const child of options.subagents) {
    const rowEl = document.createElement("div");
    rowEl.className = "sd-row";
    const statusMeta = getSubagentStatusMeta(child);
    const statusText = formatSubagentStatusWithElapsed(child, nowMs);
    const title = getSubagentDisplayTitle(child);
    const modelText = formatProviderModel(child);
    const tokenText = formatContextTokens(child.lastUsage);
    rowEl.title = `${title} · ${statusText} · ${modelText}${tokenText ? ` · ${tokenText}` : ""}`;
    rowEl.addEventListener("click", () => {
      options.onSelectSubagent(child);
    });

    const dotEl = document.createElement("span");
    dotEl.className = statusMeta.pulse ? "sd-dot sd-dot-pulse" : "sd-dot";
    dotEl.style.setProperty("background-color", getToneColor(statusMeta.tone));
    dotEl.title = statusText;
    rowEl.appendChild(dotEl);

    const titleEl = document.createElement("span");
    titleEl.className = "sd-title";
    titleEl.textContent = title;
    rowEl.appendChild(titleEl);

    const statusEl = document.createElement("span");
    statusEl.className = `sd-status sd-status-${statusMeta.tone}`;
    statusEl.textContent = statusText;
    rowEl.appendChild(statusEl);

    const metaEl = document.createElement("span");
    metaEl.className = "sd-meta";

    const modelEl = document.createElement("span");
    modelEl.className = "sd-model";
    modelEl.textContent = modelText;
    metaEl.appendChild(modelEl);

    if (tokenText) {
      const tokensEl = document.createElement("span");
      tokensEl.className = "sd-tokens";
      tokensEl.textContent = `${tokenText} tok`;
      metaEl.appendChild(tokensEl);
    }
    rowEl.appendChild(metaEl);

    if (canArchiveSubagent(child)) {
      const archiveBtn = document.createElement("button");
      archiveBtn.type = "button";
      archiveBtn.className = "sd-archive-btn";
      const isArchiving = options.archivingIds.has(child.id);
      archiveBtn.disabled = isArchiving;
      archiveBtn.textContent = isArchiving ? "归档中" : "归档";
      archiveBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        event.preventDefault();
        if (archiveBtn.disabled) return;
        archiveBtn.disabled = true;
        archiveBtn.textContent = "归档中";
        void options.onArchiveSubagent(child);
      });
      rowEl.appendChild(archiveBtn);
    }

    listEl.appendChild(rowEl);
  }

  cardEl.appendChild(listEl);
  dockEl.replaceChildren(cardEl);

  if (dockEl.parentElement !== slot.surface || dockEl.nextElementSibling !== slot.next) {
    slot.surface.insertBefore(dockEl, slot.next);
  }
}
