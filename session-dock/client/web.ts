import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginPaseoApi } from "@getpaseo/plugin/client";
import {
  buildActiveTurnEvaluationEntries,
  evaluateSessionHud,
  sanitizeHudLine,
  type HudTimelineInputItem,
  type SessionHudEvaluation,
} from "../shared/hud-rules";
// 原因：复用 ui-state 的主+子告警聚合逻辑，保证顶栏计数与主折叠策略口径完全一致；业务背景：阶段 B2 子 Agent 告警汇总；影响范围：client/web.ts。
import { aggregateDockAlertState } from "./ui-state";
import type { SessionHudRemoteState } from "../shared/rpc";
import {
  canArchiveSubagent,
  formatContextTokens,
  formatProviderModel,
  formatSubagentStatusWithElapsed,
  // 原因：引入主会话指标计算纯函数与回合计时/用量类型，支撑顶栏渲染本轮/总耗时与 Token；业务背景：Dock 顶栏展示主会话状态指标；影响范围：client/web.ts。
  getMainSessionMetrics,
  getSubagentDisplayTitle,
  getSubagentStatusMeta,
  getSubagentThinkingOption,
  getSubagentTokenDetails,
  type AgentTurnTimingRecord,
  type MainSessionMetrics,
  type SubagentSnapshotLike,
  type SubagentUsageLike,
} from "../shared/subagents";

// 本地声明最小 DOM 接口，使插件无需修改 tsconfig.json 的 lib 即可在 Web/Desktop 端安全操作 DOM。
interface DomStyleMap {
  paddingLeft?: string;
  paddingRight?: string;
  maxWidth?: string;
  order?: string;
  // 用于读取行内 flexDirection（如 React Native Web 编译出的横排胶囊容器）。
  flexDirection?: string;
  setProperty(name: string, value: string, priority?: string): void;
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
  // 供 LCA 计算优先复用浏览器原生 contains，mock DOM 无此方法时回退沿 parentElement 上溯。
  contains?(other: DomElement): boolean;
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
  getComputedStyle?(el: DomElement): {
    readonly flexGrow?: string;
    readonly overflow?: string;
    readonly flexDirection?: string;
    readonly borderRadius?: string;
    readonly borderTopWidth?: string;
    readonly borderWidth?: string;
  };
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
export const PILL_HOST_ATTR = "data-paseo-subagent-pill";
export type TimerHandle = ReturnType<typeof setInterval>;
const STYLE_ELEMENT_ID = "paseo-subagent-dock-styles";
const LEGACY_DOCK_ID = "paseo-subagent-dock";
const WORKSPACE_PATH_SAFE_PATTERN = /^[A-Za-z0-9._~-]+$/;

// 按 parentAgentId 隔离帧级重试与尺寸监听句柄，避免 Atrium 多面板同时挂载时互相取消。
const pendingMountFrames = new Map<string, number>();
const dockResizeObservers = new Map<string, DomResizeObserver>();

// 原因：导出平台 DOM 能力判定函数，供 index.client.tsx 与 timeline-cards.tsx 复用同一 Web/原生分流边界；业务背景：移动端 P0 修复；影响范围：ComposerPill、Dock 与卡片导航。
export function isWebEnvironment(platform: "ios" | "android" | "web"): boolean {
  return platform === "web" && typeof document !== "undefined" && typeof window !== "undefined";
}

/** 判断当前平台或宿主 API 是否支持点击跳转到子 Agent 会话。 */
export function canNavigateToSubagent(
  platform: "ios" | "android" | "web",
  paseo?: PluginPaseoApi | null,
): boolean {
  // 原因：当前 SDK TimelineItemProps 与 PluginPaseoApi 未提供跨平台 navigation.openAgent，仅在未来宿主注入或 Web 路由可用时开放跳转；业务背景：移动端 P0 修复；影响范围：timeline-cards.tsx。
  const navigable = paseo as NavigablePaseoApi | null | undefined;
  if (typeof navigable?.navigation?.openAgent === "function") {
    return true;
  }
  return isWebEnvironment(platform);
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

/** 在支持宿主导航 API 的全平台或 Web/Desktop 端跳转到目标子 Agent。 */
export function navigateToSubagent(
  platform: "ios" | "android" | "web",
  paseo: PluginPaseoApi,
  target: {
    readonly serverId: string;
    readonly agentId: string;
    readonly workspaceId?: string | null;
  },
): void {
  // 原因：优先使用宿主注入的跨平台 navigation.openAgent，再于 Web 环境回退 History 路由；业务背景：兼容未来原生导航 API 且防止无 API 时在原生端误触空跳；影响范围：navigateToSubagent。
  const navigable = paseo as NavigablePaseoApi;
  if (typeof navigable.navigation?.openAgent === "function") {
    navigable.navigation.openAgent({
      agentId: target.agentId,
      serverId: target.serverId,
      focusHost: false,
    });
    return;
  }

  if (!isWebEnvironment(platform) || typeof window === "undefined") return;
  const route = buildHostAgentDetailRoute(target.serverId, target.agentId, target.workspaceId);
  const state = { id: `subagent-dock-${Date.now()}` };
  window.history.pushState(state, "", route);
  if (typeof PopStateEvent === "function") {
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  } else if (typeof Event === "function") {
    window.dispatchEvent(new Event("popstate"));
  }
}

// 原因：导出样式常量以便单测校验窄屏媒体查询与桌面样式隔离；业务背景：移动 Web P1 修复；影响范围：ensureStyles 与单测。
export const DOCK_STYLES_CSS = `
    [data-testid="subagents-track-header"] {
      display: none !important;
    }
    [${PILL_HOST_ATTR}="true"] {
      order: -999 !important;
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
      flex: 1 1 auto;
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
      flex-shrink: 0;
      white-space: nowrap;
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
      flex-shrink: 0;
      white-space: nowrap;
    }
    /* 原因：新增主会话顶栏耗时与 Token 轻量指标样式，桌面窄宽时优先收缩省略自身并保护左右固定徽标与按钮不被挤掉；业务背景：Dock 顶栏主会话指标展示；影响范围：DOCK_STYLES_CSS。 */
    [${DOCK_HOST_ATTR}] .sd-main-metrics {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex: 0 1 auto;
      min-width: 0;
      overflow: hidden;
      font-weight: 400;
      white-space: nowrap;
    }
    [${DOCK_HOST_ATTR}] .sd-main-elapsed {
      flex: 0 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 10.5px;
      font-weight: 500;
      line-height: 1.4;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    [${DOCK_HOST_ATTR}] .sd-main-elapsed-running {
      color: var(--sd-accent);
      background: color-mix(in srgb, var(--sd-accent) 11%, transparent);
      border: 1px solid color-mix(in srgb, var(--sd-accent) 26%, transparent);
    }
    [${DOCK_HOST_ATTR}] .sd-main-elapsed-idle {
      color: var(--sd-fg-muted);
      background: var(--sd-surface0);
      border: 1px solid color-mix(in srgb, var(--sd-border) 75%, transparent);
    }
    [${DOCK_HOST_ATTR}] .sd-main-tokens {
      flex: 0 10 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--sd-fg-muted);
      font-size: 10.5px;
      font-weight: 400;
      line-height: 1.35;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-variant-numeric: tabular-nums;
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
    /* 原因：为单卡片中段 HUD 与顶栏操作/徽标补充统一样式，完全复用 --sd-* 主题变量；业务背景：单卡片零叠层；影响范围：web.ts。 */
    [${DOCK_HOST_ATTR}] .sd-header-actions {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    [${DOCK_HOST_ATTR}] .sd-alert-badge {
      padding: 1px 6px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--sd-danger) 14%, transparent);
      color: var(--sd-danger);
      font-size: 10.5px;
      font-weight: 600;
      flex-shrink: 0;
      white-space: nowrap;
    }
    [${DOCK_HOST_ATTR}] .sd-autosteer-badge {
      padding: 1px 6px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--sd-warning) 14%, transparent);
      color: var(--sd-warning);
      font-size: 10.5px;
      font-weight: 600;
      flex-shrink: 0;
      white-space: nowrap;
    }
    [${DOCK_HOST_ATTR}] .sd-steer-btn,
    [${DOCK_HOST_ATTR}] .sd-refresh-btn {
      appearance: none;
      -webkit-appearance: none;
      border: 1px solid var(--sd-border);
      background: var(--sd-surface0);
      color: var(--sd-fg);
      font-size: 10.5px;
      font-weight: 500;
      line-height: 1;
      padding: 4px 7px;
      border-radius: 6px;
      cursor: pointer;
      white-space: nowrap;
    }
    [${DOCK_HOST_ATTR}] .sd-steer-btn {
      border-color: color-mix(in srgb, var(--sd-warning) 45%, var(--sd-border));
      color: var(--sd-warning);
    }
    [${DOCK_HOST_ATTR}] .sd-steer-btn:disabled,
    [${DOCK_HOST_ATTR}] .sd-refresh-btn:disabled {
      opacity: 0.55;
      cursor: default;
    }
    [${DOCK_HOST_ATTR}] .sd-hud-section {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 8px 12px;
      border-bottom: 1px solid color-mix(in srgb, var(--sd-border) 55%, transparent);
      font-size: 11.5px;
      line-height: 1.4;
      color: var(--sd-fg);
    }
    [${DOCK_HOST_ATTR}] .sd-hud-section:last-child {
      border-bottom: none;
    }
    [${DOCK_HOST_ATTR}] .sd-hud-line,
    [${DOCK_HOST_ATTR}] .sd-hud-findings,
    [${DOCK_HOST_ATTR}] .sd-hud-degraded {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--sd-fg-muted);
    }
    [${DOCK_HOST_ATTR}] .sd-hud-blocked {
      color: var(--sd-danger);
      font-weight: 500;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    [${DOCK_HOST_ATTR}] .sd-hud-error {
      color: var(--sd-warning);
      font-size: 11px;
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
      min-height: 40px;
      padding: 8px 12px;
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
    [${DOCK_HOST_ATTR}] .sd-row-main {
      flex: 1 1 auto;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    [${DOCK_HOST_ATTR}] .sd-row-top {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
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
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 3px 12px;
      padding-left: 14px;
      min-width: 0;
      color: var(--sd-fg-muted);
      font-size: 11px;
      line-height: 1.35;
    }
    [${DOCK_HOST_ATTR}] .sd-model-group {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      flex: 0 1 auto;
      min-width: 0;
      max-width: 100%;
    }
    [${DOCK_HOST_ATTR}] .sd-model {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    [${DOCK_HOST_ATTR}] .sd-thinking {
      flex: 0 0 auto;
      padding: 0 5px;
      border-radius: 4px;
      background: var(--sd-surface2);
      border: 1px solid color-mix(in srgb, var(--sd-border) 75%, transparent);
      color: var(--sd-fg);
      font-size: 10px;
      font-weight: 500;
      line-height: 1.4;
      white-space: nowrap;
    }
    [${DOCK_HOST_ATTR}] .sd-tokens {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 4px 6px;
      flex: 0 1 auto;
      margin-left: auto;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    [${DOCK_HOST_ATTR}] .sd-token-item {
      display: inline-flex;
      align-items: center;
      white-space: nowrap;
    }
    [${DOCK_HOST_ATTR}] .sd-token-item + .sd-token-item::before {
      content: "·";
      margin-right: 6px;
      opacity: 0.6;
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
    /* 原因：为子 Agent 行内告警徽标、摘要行、操作区与行内 Steer 按钮补充样式并复用 --sd-* 主题变量；业务背景：阶段 B2 子任务行内监工；影响范围：client/web.ts。 */
    [${DOCK_HOST_ATTR}] .sd-row-alert-badge {
      flex: 0 1 auto;
      max-width: 180px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      padding: 1px 6px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--sd-warning) 14%, transparent);
      color: var(--sd-warning);
      font-size: 10.5px;
      font-weight: 600;
      line-height: 1.35;
    }
    [${DOCK_HOST_ATTR}] .sd-row-alert-badge-high {
      background: color-mix(in srgb, var(--sd-danger) 14%, transparent);
      color: var(--sd-danger);
    }
    [${DOCK_HOST_ATTR}] .sd-row-summary {
      padding-left: 14px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 11px;
      line-height: 1.35;
      color: var(--sd-fg-muted);
    }
    [${DOCK_HOST_ATTR}] .sd-row-summary-blocked {
      color: var(--sd-danger);
      font-weight: 500;
    }
    [${DOCK_HOST_ATTR}] .sd-row-actions {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    [${DOCK_HOST_ATTR}] .sd-row-steer-btn {
      appearance: none;
      -webkit-appearance: none;
      border: 1px solid color-mix(in srgb, var(--sd-warning) 45%, var(--sd-border));
      background: var(--sd-surface0);
      color: var(--sd-warning);
      font-size: 10.5px;
      font-weight: 500;
      line-height: 1;
      padding: 4px 7px;
      border-radius: 6px;
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 120ms ease, border-color 120ms ease;
    }
    [${DOCK_HOST_ATTR}] .sd-row-steer-btn:hover:not(:disabled) {
      background: var(--sd-surface2);
      border-color: var(--sd-warning);
    }
    [${DOCK_HOST_ATTR}] .sd-row-steer-btn:disabled {
      opacity: 0.55;
      cursor: default;
    }
    /* 原因：在 <=680px 窄桌面宽度下放开顶栏自适应换行并将主会话指标移至标题区次行独立展示，保持宽桌面(>680px)单行 32px 不变；业务背景：修复 QA P2 560px 窄桌面告警+三按钮并存时 .sd-main-tokens 被压成 0px 不可见；影响范围：DOCK_STYLES_CSS。 */
    @media (max-width: 680px) {
      [${DOCK_HOST_ATTR}] .sd-header {
        height: auto;
        min-height: 32px;
        padding: 5px 12px;
        flex-wrap: wrap;
        row-gap: 4px;
      }
      [${DOCK_HOST_ATTR}] .sd-header-title {
        flex: 1 1 220px;
        flex-wrap: wrap;
        white-space: normal;
        overflow: visible;
        text-overflow: clip;
      }
      /* 原因：窄桌面下通过 flex: 1 0 100% 与 order: 10 让主会话耗时与 Token 指标自然落至标题区次行独享整行宽度，不改变 DOM 顺序且避免告警徽标被挤落第三行；业务背景：修复 QA P2 560px Token 压扁问题；影响范围：@media (max-width: 680px)。 */
      [${DOCK_HOST_ATTR}] .sd-main-metrics {
        order: 10;
        flex: 1 0 100%;
        max-width: 100%;
        min-width: 0;
      }
      [${DOCK_HOST_ATTR}] .sd-main-elapsed {
        flex: 0 1 auto;
      }
      [${DOCK_HOST_ATTR}] .sd-main-tokens {
        flex: 1 1 80px;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    }
    /* 原因：仅在 <=430px 移动 Web 窄屏放开顶栏/HUD/子行摘要换行并将所有交互按钮（含新增行内 Steer）扩至 >=44px 触控热区，桌面样式保持不变；业务背景：合并 dfc296d 移动 Web P1 修复与子 Agent 行内监工；影响范围：DOCK_STYLES_CSS。 */
    @media (max-width: 430px) {
      [${DOCK_HOST_ATTR}] .sd-header {
        height: auto;
        min-height: 44px;
        flex-wrap: wrap;
        padding: 6px 10px;
        gap: 6px 8px;
      }
      [${DOCK_HOST_ATTR}] .sd-header-title {
        flex: 1 1 160px;
        flex-wrap: wrap;
        white-space: normal;
        overflow: visible;
        text-overflow: clip;
      }
      /* 原因：移动端窄屏放开主会话耗时与 Token 指标自然换行且限制不超出卡片宽度；业务背景：移动端响应式适配；影响范围：@media (max-width: 430px)。 */
      [${DOCK_HOST_ATTR}] .sd-main-metrics {
        flex: 1 1 100%;
        flex-wrap: wrap;
        gap: 4px 6px;
        max-width: 100%;
        overflow: visible;
        white-space: normal;
      }
      [${DOCK_HOST_ATTR}] .sd-main-elapsed,
      [${DOCK_HOST_ATTR}] .sd-main-tokens {
        flex: 0 1 auto;
        white-space: normal;
        overflow: visible;
        text-overflow: clip;
        overflow-wrap: anywhere;
      }
      [${DOCK_HOST_ATTR}] .sd-header-actions,
      [${DOCK_HOST_ATTR}] .sd-row-actions {
        flex-wrap: wrap;
        gap: 6px;
        margin-left: auto;
        max-width: 100%;
      }
      [${DOCK_HOST_ATTR}] .sd-steer-btn,
      [${DOCK_HOST_ATTR}] .sd-row-steer-btn,
      [${DOCK_HOST_ATTR}] .sd-refresh-btn,
      [${DOCK_HOST_ATTR}] .sd-collapse-btn,
      [${DOCK_HOST_ATTR}] .sd-archive-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-height: 44px;
        min-width: 44px;
        padding: 8px 12px;
        font-size: 12px;
        box-sizing: border-box;
      }
      [${DOCK_HOST_ATTR}] .sd-hud-line,
      [${DOCK_HOST_ATTR}] .sd-hud-findings,
      [${DOCK_HOST_ATTR}] .sd-hud-degraded,
      [${DOCK_HOST_ATTR}] .sd-hud-blocked,
      [${DOCK_HOST_ATTR}] .sd-row-summary {
        white-space: normal;
        overflow: visible;
        text-overflow: clip;
        overflow-wrap: anywhere;
        word-break: break-word;
      }
      [${DOCK_HOST_ATTR}] .sd-hud-error {
        overflow-wrap: anywhere;
        word-break: break-word;
      }
      [${DOCK_HOST_ATTR}] .sd-row {
        min-height: 44px;
        padding: 8px 10px;
      }
      [${DOCK_HOST_ATTR}] .sd-tokens {
        white-space: normal;
        margin-left: 0;
      }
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

// 原因：定义单条子 Agent 的轻量 HUD 状态切片，兼容完整 SubagentMonitorSnapshot 与单测夹具，并直接对齐 DockAlertSubagentEntry；业务背景：阶段 B2 子任务行内告警与手动 Steer；影响范围：DockHudViewModel。
export interface DockSubagentHudState {
  readonly activeTurnId?: string | null;
  readonly evaluation: SessionHudEvaluation | null;
  readonly evaluationError?: string | null;
  readonly steerPending?: boolean;
  readonly steerError?: string | null;
}

// 原因：向后兼容扩展单卡片 HUD 视图模型，所有新增字段设为 optional 以保证原调用方与既有 1035 行单测零破坏；业务背景：CONTRACT-SD001-04；影响范围：web.ts。
export interface DockHudViewModel {
  readonly evaluation?: SessionHudEvaluation | null;
  readonly evaluationError?: string | null;
  readonly remoteState?: SessionHudRemoteState | null;
  readonly activeTurnId?: string | null;
  readonly mainAgentStatus?: "initializing" | "idle" | "running" | "error" | "closed";
  // 原因：向后兼容新增主会话快照、合并后 Token 用量、回合计时记录与可选基准时间戳，驱动顶栏本轮/总耗时与 Token 展示；业务背景：Dock 顶栏主会话指标展示；影响范围：DockHudViewModel。
  readonly mainAgent?: SubagentSnapshotLike | null;
  readonly mainAgentUsage?: SubagentUsageLike | null;
  readonly mainAgentTurnTiming?: AgentTurnTimingRecord | null;
  readonly nowMs?: number;
  readonly steerPending?: boolean;
  readonly steerError?: string | null;
  readonly summaryRefreshPending?: boolean;
  readonly summaryRefreshError?: string | null;
  readonly timelineItems?: readonly HudTimelineInputItem[];
  // 原因：透传各直属子 Agent 的规则评估与 Steer 状态以支撑主卡片汇总和行内交互；业务背景：阶段 B2；影响范围：DockHudViewModel。
  readonly subagentEvaluations?: Readonly<Record<string, DockSubagentHudState | undefined>> | null;
}

export interface SyncSubagentDockOptions {
  readonly platform: "ios" | "android" | "web";
  readonly anchorEl: unknown;
  readonly parentAgentId: string;
  readonly visible: boolean;
  readonly subagents: readonly SubagentSnapshotLike[];
  readonly archivingIds: ReadonlySet<string>;
  readonly theme: PluginTheme;
  readonly hud?: DockHudViewModel | null;
  readonly onSteer?: (issueKey?: string) => void | Promise<void>;
  // 原因：新增子 Agent 行内手动 Steer 回调，供运行中且有告警的子行触发定点纠偏；业务背景：阶段 B2；影响范围：SyncSubagentDockOptions。
  readonly onSteerSubagent?: (subagent: SubagentSnapshotLike, issueKey?: string) => void | Promise<void>;
  readonly onRefreshSummary?: () => void | Promise<void>;
  readonly onToggleCollapse: () => void;
  readonly onSelectSubagent: (subagent: SubagentSnapshotLike) => void;
  readonly onArchiveSubagent: (subagent: SubagentSnapshotLike) => Promise<void>;
}

// 原因：优先选取高危可纠偏告警键并回退首条 liveIssue，确保主顶栏与子行按钮精准传递可控告警键；业务背景：CR P1-2；影响范围：.sd-steer-btn 与 .sd-row-steer-btn。
function pickPreferredSteerIssueKey(evaluation: SessionHudEvaluation | null | undefined): string | undefined {
  if (!evaluation) return undefined;
  return evaluation.activeHighIssues[0]?.key ?? evaluation.liveIssues[0]?.key;
}

// 原因：抽取主顶栏与子 Agent 行共用的手动 Steer 按钮构造器，显式传入已窄化的 DomDocument 并统一阻止冒泡；业务背景：消除重复按钮绑定代码并满足严格 null 检查；影响范围：syncSubagentDock。
function createSteerButton(
  doc: DomDocument,
  className: string,
  pending: boolean,
  activeTurnId: string | null | undefined,
  onTrigger: () => void,
): DomElement {
  const btn = doc.createElement("button");
  btn.type = "button";
  btn.className = className;
  btn.disabled = pending || !activeTurnId;
  btn.textContent = pending ? "纠偏中..." : "纠偏 Steer";
  btn.addEventListener("click", (event) => {
    event.stopPropagation();
    event.preventDefault();
    if (btn.disabled) return;
    onTrigger();
  });
  return btn;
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

function isRowFlexContainer(el: DomElement): boolean {
  const computed = window?.getComputedStyle?.(el);
  const flexDirection = computed?.flexDirection ?? el.style.flexDirection;
  return flexDirection === "row";
}

function elementContains(container: DomElement, target: DomElement): boolean {
  if (container === target) return true;
  if (typeof container.contains === "function") {
    return container.contains(target);
  }
  let cur: DomElement | null = target.parentElement;
  while (cur) {
    if (cur === container) return true;
    cur = cur.parentElement;
  }
  return false;
}

function hasVisibleBorderOrRadius(el: DomElement): boolean {
  const style = window?.getComputedStyle?.(el);
  if (!style) return false;
  const borderWidth = Number.parseFloat(style.borderTopWidth ?? style.borderWidth ?? "0");
  const borderRadius = Number.parseFloat(style.borderRadius ?? "0");
  return (Number.isFinite(borderWidth) && borderWidth > 0) || (Number.isFinite(borderRadius) && borderRadius > 0);
}

/**
 * 将位于 [data-testid="composer-track-scroll"] 内的当前插件胶囊置顶到最左第 1 位：
 * - 为胶囊 [role="button"] 及其到 track-row 的直属 flex item 打上 data-paseo-subagent-pill="true" 并设置 order: -999 !important；
 * - 配合 CSS 规则防止 React 重渲染覆盖内联 style.order；
 * - 跳过 ScrollView 唯一直接内容容器 V.track，避免把 order 误设在整条横排容器上。
 */
function pinPillFirstInComposerTrack(anchorEl: unknown): void {
  if (!isDomElement(anchorEl)) return;

  const chain: DomElement[] = [];
  let trackScroll: DomElement | null = null;
  let cur: DomElement | null = anchorEl;
  while (cur && cur.parentElement) {
    chain.push(cur);
    const parent: DomElement = cur.parentElement;
    if (parent.getAttribute("data-testid") === "composer-track-scroll") {
      trackScroll = parent;
      break;
    }
    cur = parent;
  }
  if (!trackScroll) return;

  // 若路径上存在 Paseo PluginComposerPills 渲染的 [role="button"] 胶囊节点，
  // 从该节点开始向上标记，避免误把 order 打在胶囊内部图标子视图上。
  const buttonIndex = chain.findIndex((el) => {
    const parent = el.parentElement;
    if (parent === trackScroll && !el.previousElementSibling && !el.nextElementSibling) {
      return false;
    }
    return el.getAttribute("role") === "button";
  });
  const startIndex = buttonIndex >= 0 ? buttonIndex : 0;

  for (let i = startIndex; i < chain.length; i += 1) {
    const el = chain[i];
    if (!el) continue;
    const parent = el.parentElement;
    if (!parent) continue;

    // 若直属于 composer-track-scroll：仅当存在多个兄弟（直接为胶囊列表）时置顶；若为唯一直接内容容器，绝不设 order。
    if (parent === trackScroll) {
      if (el.previousElementSibling || el.nextElementSibling) {
        el.setAttribute(PILL_HOST_ATTR, "true");
        el.style.setProperty("order", "-999", "important");
      }
      continue;
    }

    if (
      el.getAttribute("role") === "button" ||
      isRowFlexContainer(parent) ||
      parent.parentElement === trackScroll
    ) {
      el.setAttribute(PILL_HOST_ATTR, "true");
      el.style.setProperty("order", "-999", "important");
    }
  }
}

/**
 * 定位 composerContainer 内真正居中的灰色圆角输入框卡片容器：
 * 1) 查找输入区（textarea/[contenteditable="true"]）与工具栏（[data-testid="agent-controls-toolbar"]）的最小公共祖先（LCA）；
 * 2) 从 LCA 向上走到 composerContainer 之前，选取最后一个（最外层）窄于 surface 宽度的卡片容器；
 * 3) 窄屏所有祖先接近满宽时，优先退回带可见边框/圆角的祖先或 LCA，再退回 firstElementChild。
 */
export function findComposerCardElement(composerContainer: DomElement, surface: DomElement): DomElement {
  const inputEl = composerContainer.querySelector('textarea, [contenteditable="true"]');
  const toolbarEl = composerContainer.querySelector('[data-testid="agent-controls-toolbar"]');

  let lca: DomElement | null = null;
  if (inputEl && toolbarEl) {
    let cur: DomElement | null = inputEl;
    while (cur && cur !== composerContainer && !elementContains(cur, toolbarEl)) {
      cur = cur.parentElement;
    }
    lca = cur && cur !== composerContainer ? cur : null;
  } else {
    lca = inputEl ?? toolbarEl;
  }

  if (!lca || lca === composerContainer) {
    return composerContainer.firstElementChild ?? composerContainer;
  }

  const surfaceRect = surface.getBoundingClientRect();
  const hasValidSurfaceWidth = Number.isFinite(surfaceRect.width) && surfaceRect.width > 0;
  let outermostNarrowCard: DomElement | null = null;
  let outermostBorderedCard: DomElement | null = null;

  let cur: DomElement | null = lca;
  while (cur && cur !== composerContainer) {
    const rect = cur.getBoundingClientRect();
    if (
      hasValidSurfaceWidth &&
      Number.isFinite(rect.width) &&
      rect.width > 160 &&
      rect.width < surfaceRect.width - 12
    ) {
      outermostNarrowCard = cur;
    }
    if (hasVisibleBorderOrRadius(cur)) {
      outermostBorderedCard = cur;
    }
    cur = cur.parentElement;
  }

  return outermostNarrowCard ?? outermostBorderedCard ?? lca ?? composerContainer.firstElementChild ?? composerContainer;
}

function syncDockAlignment(
  dockEl: DomElement,
  surface: DomElement,
  composerContainer: DomElement,
): void {
  const composerCardEl = findComposerCardElement(composerContainer, surface);
  const surfaceRect = surface.getBoundingClientRect();
  const cardRect = composerCardEl.getBoundingClientRect();
  if (
    !Number.isFinite(surfaceRect.left) ||
    !Number.isFinite(surfaceRect.right) ||
    !Number.isFinite(cardRect.left) ||
    !Number.isFinite(cardRect.right) ||
    surfaceRect.width <= 0 ||
    cardRect.width <= 0
  ) {
    return;
  }

  const offsetLeft = Math.max(0, Math.round(cardRect.left - surfaceRect.left));
  const offsetRight = Math.max(0, Math.round(surfaceRect.right - cardRect.right));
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

/** 在 Web/Desktop 端挂载并同步对应父会话 ComposerDock 上方的唯一单卡片 `.sd-card`（融合 HUD 与子 Agent 列表）。 */
export function syncSubagentDock(options: SyncSubagentDockOptions, allowRetry = true): void {
  if (!isWebEnvironment(options.platform) || typeof document === "undefined") return;
  clearPendingMountFrame(options.parentAgentId);
  ensureStyles();
  pinPillFirstInComposerTrack(options.anchorEl);

  const hasHudMode = options.hud !== undefined && options.hud !== null;
  // 原因：保持未传 hud 时的既有兼容行为（0 子 Agent 即卸载）；传入 hud 时即使 0 子 Agent 也允许展示主会话 HUD 单卡片；业务背景：TC-SD001-12 与回归兼容；影响范围：syncSubagentDock。
  if (!options.visible || (!hasHudMode && options.subagents.length === 0)) {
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
    const composerCardEl = findComposerCardElement(slot.next, slot.surface);
    const observer = new ResizeObserver(() => {
      syncDockAlignment(dockEl, slot.surface, slot.next);
    });
    observer.observe(slot.surface);
    if (composerCardEl !== slot.surface) {
      observer.observe(composerCardEl);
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

  // 原因：先在独立 try-catch 中解析与构建 HUD 数据，避免任何畸形时间线或 getter 异常拖垮顶栏与下方 .sd-list；业务背景：TC-SD001-15；影响范围：HUD 隔离降级。
  let hudResolved: {
    degraded: boolean;
    evaluation: SessionHudEvaluation | null;
    remoteState: SessionHudRemoteState | null;
    activeTurnId: string | null;
    mainAgentStatus?: DockHudViewModel["mainAgentStatus"];
    steerPending: boolean;
    steerError: string | null;
    summaryRefreshPending: boolean;
    summaryRefreshError: string | null;
    // 原因：将子 Agent 评估映射纳入 hudResolved 并受 try-catch 保护，防止异常 getter 影响 .sd-list；业务背景：阶段 B2；影响范围：hudResolved。
    subagentEvaluations: Readonly<Record<string, DockSubagentHudState | undefined>> | null;
    // 原因：将主会话耗时与 Token 解析结果纳入 hudResolved 受同一异常隔离块保护；业务背景：防止异常主会话快照拖垮顶栏与子列表；影响范围：hudResolved。
    mainMetrics: MainSessionMetrics | null;
  } = {
    degraded: false,
    evaluation: null,
    remoteState: null,
    activeTurnId: null,
    mainAgentStatus: undefined,
    steerPending: false,
    steerError: null,
    summaryRefreshPending: false,
    summaryRefreshError: null,
    subagentEvaluations: null,
    mainMetrics: null,
  };

  if (hasHudMode) {
    try {
      const hud = options.hud!;
      const activeTurnId = hud.activeTurnId ?? null;
      const resolvedMainStatus = hud.mainAgentStatus ?? hud.mainAgent?.status;
      let evaluation = hud.evaluation ?? null;
      if (!evaluation && hud.timelineItems && !hud.evaluationError) {
        // 原因：兜底基于 timelineItems 评估时同步裁剪至与服务端一致的活跃回合取证窗口（保留跨回合最新 todo）；业务背景：CR P1-2 残留收口；影响范围：web.ts。
        evaluation = evaluateSessionHud({
          items: buildActiveTurnEvaluationEntries(hud.timelineItems, activeTurnId),
          agentStatus: resolvedMainStatus,
          activeSubagents: options.subagents,
          activeTurnId,
        });
      }
      // 原因：仅当调用方传入 mainAgent 时计算主会话耗时与 Token 指标，兼容既有不传该字段的旧调用方；业务背景：Dock 顶栏展示主会话指标；影响范围：syncSubagentDock。
      const mainMetrics = hud.mainAgent
        ? getMainSessionMetrics({
            agent: hud.mainAgent,
            lastKnownUsage: hud.mainAgentUsage,
            turnTiming: hud.mainAgentTurnTiming,
            nowMs: hud.nowMs,
          })
        : null;
      hudResolved = {
        degraded: Boolean(hud.evaluationError),
        evaluation,
        remoteState: hud.remoteState ?? null,
        activeTurnId,
        mainAgentStatus: resolvedMainStatus,
        steerPending: Boolean(hud.steerPending),
        steerError: hud.steerError ?? null,
        summaryRefreshPending: Boolean(hud.summaryRefreshPending),
        summaryRefreshError: hud.summaryRefreshError ?? null,
        subagentEvaluations: hud.subagentEvaluations ?? null,
        mainMetrics,
      };
    } catch {
      console.warn("[session-dock] HUD 数据解析降级");
      hudResolved = {
        ...hudResolved,
        degraded: true,
        evaluation: null,
        subagentEvaluations: null,
        mainMetrics: null,
      };
    }
  }

  const evalData = hudResolved.evaluation;
  const liveIssues = evalData?.liveIssues ?? [];
  // 原因：聚合主会话与全部直属子 Agent 告警状态，驱动顶栏红/黄点色、告警计数徽标与 HUD 子任务汇总行；业务背景：阶段 B2 主卡片统一汇总子任务异常；影响范围：.sd-header 与 .sd-hud-section。
  const alertSummary = aggregateDockAlertState({
    mainEvaluation: evalData,
    subagents: options.subagents,
    subagentEvaluations: hudResolved.subagentEvaluations,
  });
  const totalHighIssues = alertSummary.activeHighIssues;
  const hasSubagentBlocked = options.subagents.some((sub) =>
    Boolean(hudResolved.remoteState?.subagentSummaries?.[sub.id]?.summary?.blocked),
  );
  const remoteAutoSteer = hudResolved.remoteState?.autoSteer ?? null;
  // 原因：仅当前活跃回合的 autoSteer 计数才允许显示「已自动纠偏 N/2」徽标；业务背景：旧回合隔离；影响范围：顶栏徽标。
  const matchingAutoSteer =
    remoteAutoSteer &&
    hudResolved.activeTurnId &&
    remoteAutoSteer.turnId === hudResolved.activeTurnId &&
    remoteAutoSteer.count > 0
      ? remoteAutoSteer
      : null;

  const headerEl = document.createElement("div");
  headerEl.className = "sd-header";

  const headerTitleEl = document.createElement("div");
  headerTitleEl.className = "sd-header-title";

  const headerDotEl = document.createElement("span");
  headerDotEl.className = "sd-header-dot";
  // 原因：顶栏状态灯同时感知主+子高危告警与阻塞摘要，确保子任务阻塞/异常也能反映到主卡片头；业务背景：阶段 B2；影响范围：.sd-header-dot。
  const headerDotColor =
    totalHighIssues.length > 0 || hudResolved.mainAgentStatus === "error"
      ? "var(--sd-danger)"
      : alertSummary.hasActiveAlert || Boolean(hudResolved.remoteState?.summary?.blocked) || hasSubagentBlocked
        ? "var(--sd-warning)"
        : activeCount > 0 ||
            hudResolved.mainAgentStatus === "running" ||
            hudResolved.mainAgentStatus === "initializing"
          ? "var(--sd-accent)"
          : hasHudMode
            ? "var(--sd-success)"
            : "var(--sd-fg-muted)";
  headerDotEl.style.setProperty("background-color", headerDotColor);

  const headerLabelEl = document.createElement("span");
  headerLabelEl.className = "sd-header-label";
  headerLabelEl.textContent = hasHudMode ? "会话状态" : "子 Agent";

  headerTitleEl.appendChild(headerDotEl);
  headerTitleEl.appendChild(headerLabelEl);

  if (!hasHudMode || options.subagents.length > 0) {
    const countBadgeEl = document.createElement("span");
    countBadgeEl.className = "sd-count-badge";
    countBadgeEl.textContent =
      activeCount > 0
        ? `${options.subagents.length} · ${activeCount} 进行中`
        : `${options.subagents.length}`;
    headerTitleEl.appendChild(countBadgeEl);
  }

  // 原因：在顶栏计数徽章（或 0 子 Agent 时的“会话状态”标签）右侧、告警/自动纠偏徽标之前渲染主会话耗时与 Token 指标；业务背景：实时直观查看主会话本轮/总耗时与上下文用量，无指标时优雅隐藏；影响范围：.sd-header-title。
  const mainMetrics = hudResolved.mainMetrics;
  if (hasHudMode && mainMetrics && (mainMetrics.elapsedSummaryText || mainMetrics.tokenText)) {
    // 原因：创建指标容器并仅在父节点挂载完整合并 title，子元素不再设置局部 title 以确保鼠标悬停任意子项均展示全量耗时与 Token 提示；业务背景：修复 CR P2 内层局部 title 遮蔽完整 tooltip；影响范围：.sd-main-metrics。
    const mainMetricsEl = document.createElement("span");
    mainMetricsEl.className = "sd-main-metrics";
    if (mainMetrics.tooltipText) {
      // 原因：父容器挂载包含本轮/总耗时与全量 Token 明细的合并 tooltip；业务背景：窄宽省略时悬停可读全部信息；影响范围：.sd-main-metrics。
      mainMetricsEl.title = mainMetrics.tooltipText;
    }
    if (mainMetrics.elapsedSummaryText) {
      // 原因：渲染主会话本轮/总耗时胶囊并根据运行态切换高亮或中性样式；业务背景：区分运行中与空闲态视觉层次；影响范围：.sd-main-elapsed。
      const elapsedEl = document.createElement("span");
      elapsedEl.className = mainMetrics.isRunning
        ? "sd-main-elapsed sd-main-elapsed-running"
        : "sd-main-elapsed sd-main-elapsed-idle";
      elapsedEl.textContent = mainMetrics.elapsedSummaryText;
      mainMetricsEl.appendChild(elapsedEl);
    }
    if (mainMetrics.tokenText) {
      // 原因：渲染主会话合并后 Token 明细文本，继承父容器完整 tooltip；业务背景：实时查看上下文与 I/O 缓存消耗；影响范围：.sd-main-tokens。
      const tokensEl = document.createElement("span");
      tokensEl.className = "sd-main-tokens";
      tokensEl.textContent = mainMetrics.tokenText;
      mainMetricsEl.appendChild(tokensEl);
    }
    headerTitleEl.appendChild(mainMetricsEl);
  }

  // 原因：顶栏 .sd-alert-badge 汇总主+子高危告警数（仅主会话无告警时仍可显示子任务汇总计数）；业务背景：TC-SD001-21；影响范围：.sd-alert-badge。
  if (totalHighIssues.length > 0) {
    const alertBadgeEl = document.createElement("span");
    alertBadgeEl.className = "sd-alert-badge";
    alertBadgeEl.textContent = `${totalHighIssues.length} 告警`;
    headerTitleEl.appendChild(alertBadgeEl);
  }

  if (matchingAutoSteer) {
    const steerBadgeEl = document.createElement("span");
    steerBadgeEl.className = "sd-autosteer-badge";
    steerBadgeEl.textContent = `已自动纠偏 ${matchingAutoSteer.count}/${matchingAutoSteer.maxPerTurn}`;
    headerTitleEl.appendChild(steerBadgeEl);
  }

  headerEl.appendChild(headerTitleEl);

  const headerActionsEl = document.createElement("div");
  headerActionsEl.className = "sd-header-actions";

  // 原因：仅当存在可被服务端复核的 liveIssues 且提供 onSteer 时渲染手动纠偏按钮，并优先传递高危 issueKey；业务背景：CONTRACT-SD001-03 与 CR P1-2；影响范围：顶栏按钮。
  const topIssueKey = pickPreferredSteerIssueKey(evalData);
  if (hasHudMode && liveIssues.length > 0 && topIssueKey && options.onSteer) {
    headerActionsEl.appendChild(
      createSteerButton(document, "sd-steer-btn", hudResolved.steerPending, hudResolved.activeTurnId, () => {
        void options.onSteer?.(topIssueKey);
      }),
    );
  }

  if (hasHudMode && options.onRefreshSummary) {
    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "sd-refresh-btn";
    const summaryBusy =
      hudResolved.summaryRefreshPending || Boolean(hudResolved.remoteState?.summaryRunning);
    refreshBtn.disabled = summaryBusy;
    refreshBtn.textContent = summaryBusy ? "摘要中..." : "刷新摘要";
    refreshBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      event.preventDefault();
      if (refreshBtn.disabled) return;
      void options.onRefreshSummary?.();
    });
    headerActionsEl.appendChild(refreshBtn);
  }

  const collapseBtn = document.createElement("button");
  collapseBtn.type = "button";
  collapseBtn.className = "sd-collapse-btn";
  collapseBtn.textContent = "收起";
  collapseBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    event.preventDefault();
    options.onToggleCollapse();
  });

  if (hasHudMode) {
    headerActionsEl.appendChild(collapseBtn);
    headerEl.appendChild(headerActionsEl);
  } else {
    headerEl.appendChild(collapseBtn);
  }
  cardEl.appendChild(headerEl);

  // 原因：渲染中段 .sd-hud-section 并全程包裹 try-catch 降级保护（绝不输出堆栈文本，绝不中断 .sd-list）；业务背景：TC-SD001-12/15；影响范围：.sd-hud-section。
  if (hasHudMode) {
    const hudSectionEl = document.createElement("div");
    hudSectionEl.className = "sd-hud-section";
    let shouldAppendHud = false;

    try {
      if (hudResolved.degraded) {
        const degradedEl = document.createElement("div");
        degradedEl.className = "sd-hud-degraded";
        degradedEl.textContent = "状态监控暂不可用";
        hudSectionEl.appendChild(degradedEl);
        shouldAppendHud = true;
      } else {
        const statusParts: string[] = [];
        for (const issue of liveIssues.slice(0, 2)) {
          statusParts.push(issue.text);
        }
        if (evalData?.testStatus) {
          statusParts.push(evalData.testStatus.text);
        }
        if (evalData && evalData.todos.length > 0) {
          const doneCount = evalData.todos.filter(
            (t) => Boolean(t.completed) || t.status === "completed",
          ).length;
          statusParts.push(`Todo ${doneCount}/${evalData.todos.length}`);
        }
        if (statusParts.length > 0) {
          const lineEl = document.createElement("div");
          lineEl.className = "sd-hud-line";
          lineEl.textContent = statusParts.join(" · ");
          hudSectionEl.appendChild(lineEl);
          shouldAppendHud = true;
        }

        // 原因：在主 HUD 中段汇总存在异常的子 Agent 数量与告警总数，便于展开卡片时一眼全局定位；业务背景：TC-SD001-21；影响范围：.sd-hud-section。
        if (alertSummary.subAlertAgentCount > 0) {
          const subSummaryAlertEl = document.createElement("div");
          subSummaryAlertEl.className = "sd-hud-line";
          subSummaryAlertEl.textContent = `子 Agent 告警: ${alertSummary.subAlertAgentCount} 个子任务共 ${alertSummary.subAlertCount} 条告警`;
          hudSectionEl.appendChild(subSummaryAlertEl);
          shouldAppendHud = true;
        }

        const summary = hudResolved.remoteState?.summary ?? null;
        if (summary) {
          const summaryBits: string[] = [];
          if (summary.goal) summaryBits.push(`目标: ${summary.goal}`);
          if (summary.progressDone) summaryBits.push(`已完成: ${summary.progressDone}`);
          if (summary.progressCurrent) summaryBits.push(`进行中: ${summary.progressCurrent}`);
          if (summaryBits.length > 0) {
            const sumEl = document.createElement("div");
            sumEl.className = "sd-hud-line";
            sumEl.textContent = summaryBits.join(" · ");
            hudSectionEl.appendChild(sumEl);
            shouldAppendHud = true;
          }
          if (summary.blocked) {
            const blockedEl = document.createElement("div");
            blockedEl.className = "sd-hud-blocked";
            blockedEl.textContent = `⛔ ${summary.blocked}`;
            hudSectionEl.appendChild(blockedEl);
            shouldAppendHud = true;
          }
          if (summary.reviewFindings.length > 0) {
            const findingsEl = document.createElement("div");
            findingsEl.className = "sd-hud-findings";
            findingsEl.textContent = `⚖AI ${summary.reviewFindings
              .slice(0, 3)
              .map((f) => `${f.fixed ? "✓" : "!"}${f.issue}`)
              .join("；")}`;
            hudSectionEl.appendChild(findingsEl);
            shouldAppendHud = true;
          }
        }

        const feedbackErr = hudResolved.steerError ?? hudResolved.summaryRefreshError;
        if (feedbackErr) {
          const errEl = document.createElement("div");
          errEl.className = "sd-hud-error";
          // 原因：前端展示异常反馈前再走一次 sanitizeHudLine；业务背景：防止端到端网络/RPC 错误文本夹带敏感凭据；影响范围：.sd-hud-error。
          errEl.textContent = sanitizeHudLine(feedbackErr).slice(0, 120);
          hudSectionEl.appendChild(errEl);
          shouldAppendHud = true;
        }

        if (!shouldAppendHud && options.subagents.length === 0) {
          const emptyEl = document.createElement("div");
          emptyEl.className = "sd-hud-line";
          emptyEl.textContent =
            hudResolved.mainAgentStatus === "running" ||
            hudResolved.mainAgentStatus === "initializing"
              ? "主会话运行中，暂无异常告警"
              : "主会话空闲，暂无异常或摘要";
          hudSectionEl.appendChild(emptyEl);
          shouldAppendHud = true;
        }
      }
    } catch {
      console.warn("[session-dock] HUD DOM 渲染降级");
      const fallbackEl = document.createElement("div");
      fallbackEl.className = "sd-hud-degraded";
      fallbackEl.textContent = "状态监控暂不可用";
      hudSectionEl.replaceChildren(fallbackEl);
      shouldAppendHud = true;
    }

    if (shouldAppendHud) {
      cardEl.appendChild(hudSectionEl);
    }
  }

  // 原因：仅当存在子 Agent 时渲染 .sd-list；0 子 Agent 时不渲染 .sd-list 节点；业务背景：TC-SD001-12；影响范围：单卡片布局。
  if (options.subagents.length > 0) {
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
      const thinkingOption = getSubagentThinkingOption(child);
      const modelWithThinking = thinkingOption ? `${modelText} · ${thinkingOption}` : modelText;
      const tokenDetails = getSubagentTokenDetails(child.lastUsage, child.provider);
      const fallbackCtx = !tokenDetails.fullText ? formatContextTokens(child.lastUsage) : "";
      const tokenTooltip = tokenDetails.fullText || (fallbackCtx ? `ctx ${fallbackCtx}` : "");
      // 原因：读取当前子 Agent 评估与聚合小模型摘要，用于行内告警徽标、摘要展示及 Steer 门控（子行不渲染自动纠偏徽标）；业务背景：TC-SD001-21；影响范围：.sd-row。
      const subHud = hudResolved.subagentEvaluations?.[child.id] ?? null;
      const subEval = subHud?.evaluation ?? null;
      const subIssues = subEval?.liveIssues ?? [];
      const subAlertCount = subIssues.length + (subEval?.testStatus?.status === "failed" ? 1 : 0);
      const subHasAlert = Boolean(subEval?.hasActiveAlert) || subAlertCount > 0;
      const subSummaryState = hudResolved.remoteState?.subagentSummaries?.[child.id] ?? null;

      rowEl.title = `${title} · ${statusText} · ${modelWithThinking}${tokenTooltip ? ` · ${tokenTooltip}` : ""}`;
      rowEl.addEventListener("click", () => {
        options.onSelectSubagent(child);
      });

      const rowMainEl = document.createElement("div");
      rowMainEl.className = "sd-row-main";

      const rowTopEl = document.createElement("div");
      rowTopEl.className = "sd-row-top";

      const dotEl = document.createElement("span");
      dotEl.className = statusMeta.pulse ? "sd-dot sd-dot-pulse" : "sd-dot";
      dotEl.style.setProperty("background-color", getToneColor(statusMeta.tone));
      dotEl.title = statusText;
      rowTopEl.appendChild(dotEl);

      const titleEl = document.createElement("span");
      titleEl.className = "sd-title";
      titleEl.textContent = title;
      rowTopEl.appendChild(titleEl);

      // 原因：子任务存在告警时在标题行渲染行内告警徽标，高危用 danger 配色、其余用 warning 配色；业务背景：TC-SD001-21；影响范围：.sd-row-alert-badge。
      if (subHasAlert) {
        const rowAlertEl = document.createElement("span");
        rowAlertEl.className =
          (subEval?.activeHighIssues.length ?? 0) > 0
            ? "sd-row-alert-badge sd-row-alert-badge-high"
            : "sd-row-alert-badge";
        const leadIssue = subIssues[0]?.text ?? subEval?.testStatus?.text ?? "告警";
        rowAlertEl.textContent = subAlertCount > 1 ? `${subAlertCount} 告警 · ${leadIssue}` : leadIssue;
        rowTopEl.appendChild(rowAlertEl);
      }

      const statusEl = document.createElement("span");
      statusEl.className = `sd-status sd-status-${statusMeta.tone}`;
      statusEl.textContent = statusText;
      rowTopEl.appendChild(statusEl);
      rowMainEl.appendChild(rowTopEl);

      const metaEl = document.createElement("div");
      metaEl.className = "sd-meta";

      const modelGroupEl = document.createElement("span");
      modelGroupEl.className = "sd-model-group";

      const modelEl = document.createElement("span");
      modelEl.className = "sd-model";
      modelEl.textContent = modelText;
      modelGroupEl.appendChild(modelEl);

      if (thinkingOption) {
        const thinkingEl = document.createElement("span");
        thinkingEl.className = "sd-thinking";
        thinkingEl.textContent = thinkingOption;
        modelGroupEl.appendChild(thinkingEl);
      }
      metaEl.appendChild(modelGroupEl);

      const tokenParts = [
        tokenDetails.contextText,
        tokenDetails.inputText,
        tokenDetails.outputText,
        tokenDetails.cacheText,
      ].filter(Boolean);
      if (tokenParts.length === 0 && fallbackCtx) {
        tokenParts.push(`ctx ${fallbackCtx}`);
      }

      if (tokenParts.length > 0) {
        const tokensEl = document.createElement("span");
        tokensEl.className = "sd-tokens";
        for (const part of tokenParts) {
          const itemEl = document.createElement("span");
          itemEl.className = "sd-token-item";
          itemEl.textContent = part;
          tokensEl.appendChild(itemEl);
        }
        metaEl.appendChild(tokensEl);
      }
      rowMainEl.appendChild(metaEl);

      // 原因：从远端聚合 subagentSummaries 读取子任务小模型摘要并在 .sd-row-summary 中展示阻塞/进展/目标；业务背景：TC-SD001-21；影响范围：.sd-row-summary。
      if (subSummaryState) {
        const subSummary = subSummaryState.summary;
        if (subSummary) {
          const summaryBits: string[] = [];
          if (subSummary.blocked) summaryBits.push(`⛔ ${subSummary.blocked}`);
          if (subSummary.progressCurrent) summaryBits.push(subSummary.progressCurrent);
          else if (subSummary.progressDone) summaryBits.push(subSummary.progressDone);
          else if (subSummary.goal) summaryBits.push(subSummary.goal);
          if (subSummary.reviewFindings.length > 0) {
            const firstFinding = subSummary.reviewFindings[0]!;
            summaryBits.push(`⚖AI ${firstFinding.fixed ? "✓" : "!"}${firstFinding.issue}`);
          }
          if (summaryBits.length > 0) {
            const rowSummaryEl = document.createElement("div");
            rowSummaryEl.className = subSummary.blocked
              ? "sd-row-summary sd-row-summary-blocked"
              : "sd-row-summary";
            rowSummaryEl.textContent = summaryBits.join(" · ");
            rowMainEl.appendChild(rowSummaryEl);
          }
        } else if (subSummaryState.summaryRunning) {
          const rowSummaryEl = document.createElement("div");
          rowSummaryEl.className = "sd-row-summary";
          rowSummaryEl.textContent = "摘要生成中...";
          rowMainEl.appendChild(rowSummaryEl);
        }
      }

      rowEl.appendChild(rowMainEl);

      // 原因：仅当子 Agent 处于 running、存在可被服务端复核的 liveIssues 且提供 onSteerSubagent 时渲染行内 Steer 按钮，并与归档按钮统一放在 .sd-row-actions；业务背景：CR P1-2 单纯 testStatus=failed 不渲染无效 Steer 按钮，且优先传高危 issueKey；影响范围：.sd-row-actions。
      const subTopIssueKey = pickPreferredSteerIssueKey(subEval);
      const canSteerSubagent =
        child.status === "running" &&
        subIssues.length > 0 &&
        Boolean(subTopIssueKey) &&
        Boolean(options.onSteerSubagent);
      const canArchiveChild = canArchiveSubagent(child);
      if (canSteerSubagent || canArchiveChild) {
        const rowActionsEl = document.createElement("div");
        rowActionsEl.className = "sd-row-actions";

        if (canSteerSubagent) {
          rowActionsEl.appendChild(
            createSteerButton(
              document,
              "sd-row-steer-btn",
              Boolean(subHud?.steerPending),
              subHud?.activeTurnId,
              () => {
                void options.onSteerSubagent?.(child, subTopIssueKey);
              },
            ),
          );
        }

        if (canArchiveChild) {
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
          rowActionsEl.appendChild(archiveBtn);
        }

        rowEl.appendChild(rowActionsEl);
      }

      listEl.appendChild(rowEl);
    }

    cardEl.appendChild(listEl);
  }

  dockEl.replaceChildren(cardEl);

  if (dockEl.parentElement !== slot.surface || dockEl.nextElementSibling !== slot.next) {
    slot.surface.insertBefore(dockEl, slot.next);
  }
}

// 原因：导出语义化别名并保留原有 syncSubagentDock / unmountSubagentDock 兼容旧单测与调用方；业务背景：插件重命名为 session-dock；影响范围：web.ts 导出接口。
export { syncSubagentDock as syncSessionDock, unmountSubagentDock as unmountSessionDock };
