import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginPaseoApi } from "@getpaseo/plugin/client";
import { hasWebDom, type PluginLayoutLike } from "../shared/layout"; // 改动原因：引入共享跨端 DOM 能力守卫及布局接口类型（MOB001-T05/T07）；业务背景：阻止原生端全局 DOM polyfill 误入 Web DOM 路径；影响范围：client/web.ts
import {
  buildActiveTurnEvaluationEntries,
  evaluateSessionHud,
  normalizeBlockedText,
  sanitizeHudLine,
  type HudTimelineInputItem,
  type SessionHudEvaluation,
} from "../shared/hud-rules";
// 原因：复用 ui-state 的主+子告警聚合逻辑，保证顶栏计数与主折叠策略口径完全一致；业务背景：阶段 B2 子 Agent 告警汇总；影响范围：client/web.ts。
import { aggregateDockAlertState } from "./ui-state";
import type { SessionHudRemoteState } from "../shared/rpc";
import {
  canArchiveSubagent,
  formatCompactModelName,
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
  maxHeight?: string;
  order?: string;
  // 用于读取行内 flexDirection（如 React Native Web 编译出的横排胶囊容器）。
  flexDirection?: string;
  setProperty(name: string, value: string, priority?: string): void;
}

interface DomRect {
  readonly left: number;
  readonly right: number;
  readonly width: number;
  readonly height?: number;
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
  scrollTop?: number;
  readonly scrollHeight?: number;
  readonly clientHeight?: number;
  readonly offsetHeight?: number;
  readonly style: {
    paddingLeft?: string;
    paddingRight?: string;
    maxWidth?: string;
    maxHeight?: string;
    order?: string;
    display?: string;
    // 用于读取行内 flexDirection（如 React Native Web 编译出的横排胶囊容器）。
    flexDirection?: string;
    setProperty(name: string, value: string, priority?: string): void;
  };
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
  readonly body?: DomElement | null;
  readonly documentElement?: DomElement | null;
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
  setTimeout?(callback: () => void, ms: number): unknown;
  clearTimeout?(id: unknown): void;
  getComputedStyle?(el: DomElement): {
    readonly flexGrow?: string;
    readonly overflow?: string;
    readonly display?: string;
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

interface DomMutationObserver {
  observe(target: DomElement, options?: { childList?: boolean; subtree?: boolean }): void;
  disconnect(): void;
}

declare const document: DomDocument | undefined;
declare const window: DomWindow | undefined;
declare const ResizeObserver: { new (callback: () => void): DomResizeObserver } | undefined;
declare const MutationObserver: { new (callback: () => void): DomMutationObserver } | undefined;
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
// 原因：定义槽位查找最大退避帧数、短时 MutationObserver 超时上限及子列表前 3 条完整可见默认回退高度；业务背景：模块 1.1 槽位重试边界与模块 4 3 条可视滑动；影响范围：syncSubagentDock。
const MAX_SLOT_RETRY_FRAMES = 6;
const SLOT_OBSERVER_TIMEOUT_MS = 2500;
const VISIBLE_SUBAGENT_ROWS = 3;
const DEFAULT_THREE_ROW_MAX_HEIGHT_PX = 204;
const BLOCKED_EXPAND_THRESHOLD_CHARS = 28;
// 原因：限制阻塞条展开记忆 Map 的最大容量，避免多会话长跑无限累积；业务背景：闭合 CR P2-10；影响范围：blockedExpandedByParent。
const MAX_BLOCKED_EXPANDED_ENTRIES = 64;

interface MountedRowNodes {
  readonly rowEl: DomElement;
  readonly dotEl: DomElement;
  readonly statusEl: DomElement;
  readonly tokenItemEls: readonly DomElement[];
}

interface MountedCardCache {
  structureKey: string;
  readonly cardEl: DomElement;
  readonly mainMetricsEl: DomElement | null;
  readonly mainElapsedEl: DomElement | null;
  readonly mainTokensEl: DomElement | null;
  readonly listEl: DomElement | null;
  readonly rowsById: Map<string, MountedRowNodes>;
  // 原因：分别缓存当前已绑定 ResizeObserver 的 surface、composer 容器与内部卡片节点身份，快捷路径容器替换时及时重绑观察器；业务背景：闭合 CR P2-11；影响范围：syncSubagentDock。
  observedSurface: DomElement | null;
  observedComposer: DomElement | null;
  observedComposerCard: DomElement | null;
  latestOptions: SyncSubagentDockOptions;
}

// 按 parentAgentId 隔离帧级重试、重试退避定时、独立 2.5s DOM 监听及其超时定时、尺寸监听、已挂载卡片缓存与有界阻塞条展开态，避免 Atrium 多面板互相干扰。
const pendingMountFrames = new Map<string, number>();
const pendingRetryTimers = new Map<string, unknown>();
const pendingSlotObservers = new Map<string, DomMutationObserver>();
const pendingSlotObserverTimers = new Map<string, unknown>();
const latestRetryOptionsByParent = new Map<string, SyncSubagentDockOptions>();
// 原因：按 parentAgentId 记录插槽等待超时后的静默暂停锚点与去重告警锚点，彻底消除无 Composer 视图/sheet 下每秒重渲染反复重启 2.5s 观察器与刷屏 warn 日志；业务背景：修复 Paseo 0.19.0 main.log 368 次重复超时告警；影响范围：syncSubagentDock 与 detachSubagentDockCarrier。
const pausedSlotRetryAnchorByParent = new Map<string, unknown>();
const warnedSlotTimeoutAnchorByParent = new Map<string, unknown>();
const dockResizeObservers = new Map<string, DomResizeObserver>();
const mountedCardsByParent = new Map<string, MountedCardCache>();
const blockedExpandedByParent = new Map<string, boolean>();
let globalCarrierMountEpoch = 0; // 改动原因：维护全局单调递增的载体挂载代次（MOB001-T05）；业务背景：全量纯载体清理时一次性使所有在途异步挂载回调失效；影响范围：N01 竞态守卫
const carrierMountEpochByParent = new Map<string, number>(); // 改动原因：按 parentAgentId 维护局部单调递增的载体挂载代次；业务背景：单会话切页或清理时精确作废旧 rAF/定时器/MutationObserver；影响范围：syncSubagentDock 与 detachSubagentDockCarrier

/** 改动原因：读取指定父会话（或全局）当前载体挂载代次供回调核验与单测观测；业务背景：DEC-MOB001-session-dock-01；影响范围：client/web.ts 导出接口。 */
export function getCarrierMountEpoch(parentAgentId?: string): number {
  if (!parentAgentId) return globalCarrierMountEpoch; // 改动原因：未指定父会话时返回全局代次基线；业务背景：兼容全局载体清理校验；影响范围：getCarrierMountEpoch
  return globalCarrierMountEpoch + (carrierMountEpochByParent.get(parentAgentId) ?? 0); // 改动原因：合并全局与单会话代次确保任一维度递增都能作废旧回调；业务背景：防范宽窄全局切换漏作废局部代次；影响范围：getCarrierMountEpoch
}

// 改动原因：单调递增指定父会话或全局的载体挂载代次；业务背景：每次纯载体清理立刻使已入队宽屏异步任务失效；影响范围：detachSubagentDockCarrier
function bumpCarrierMountEpoch(parentAgentId?: string): number {
  if (parentAgentId) {
    const nextLocal = (carrierMountEpochByParent.get(parentAgentId) ?? 0) + 1; // 改动原因：局部代次严格加 1；业务背景：隔离单个父会话的载体挂载周期；影响范围：bumpCarrierMountEpoch
    carrierMountEpochByParent.set(parentAgentId, nextLocal);
    return globalCarrierMountEpoch + nextLocal;
  }
  globalCarrierMountEpoch += 1; // 改动原因：全局清理时递增全局代次，使全部父会话有效代次同步前进；业务背景：覆盖 web+!compact 切 web+compact 全局清理；影响范围：bumpCarrierMountEpoch
  return globalCarrierMountEpoch;
}

// 刷新命中会话的访问顺序，容量超限时优先淘汰最久未访问的展开状态（并导出供 web+compact 共享内存态，MOB001-T09）。
export function getBlockedExpandedState(parentAgentId: string): boolean {
  if (!blockedExpandedByParent.get(parentAgentId)) return false;
  blockedExpandedByParent.delete(parentAgentId);
  blockedExpandedByParent.set(parentAgentId, true);
  return true;
}

// 原因：有界维护阻塞条展开态（收起即删除条目、展开按 LRU 最多保留 64 项），防止长跑会话累积泄漏；业务背景：闭合 CR P2-10 & MOB001-T09 Web 连续性；影响范围：blockedExpandedByParent。
export function setBlockedExpandedState(parentAgentId: string, expanded: boolean): void {
  if (!parentAgentId) return;
  if (!expanded) {
    blockedExpandedByParent.delete(parentAgentId);
    return;
  }
  blockedExpandedByParent.delete(parentAgentId);
  blockedExpandedByParent.set(parentAgentId, true);
  while (blockedExpandedByParent.size > MAX_BLOCKED_EXPANDED_ENTRIES) {
    const oldestKey = blockedExpandedByParent.keys().next().value;
    if (oldestKey === undefined) break;
    blockedExpandedByParent.delete(oldestKey);
  }
}

// 原因：导出平台 DOM 能力判定函数，复用 shared/layout hasWebDom 收口同一 Web/原生分流边界（MOB001-T05）；业务背景：移动端 P0 修复与原生 DOM polyfill 隔离；影响范围：ComposerPill、Dock 与卡片导航。
export function isWebEnvironment(platform: "ios" | "android" | "web"): boolean {
  return hasWebDom({ platform }); // 改动原因：统一委托给 hasWebDom 保持行为与双端门禁一致；业务背景：消除多处重复判定；影响范围：isWebEnvironment
}

/** 判断当前平台或宿主 API 是否支持点击跳转到子 Agent 会话；`web + !compact` 维持既有桌面路由与交互零回归。 */
export function canNavigateToSubagent(
  platform: "ios" | "android" | "web",
  paseo?: PluginPaseoApi | null,
  layout?: Partial<PluginLayoutLike> | null,
): boolean {
  // 改动原因：当调用方显式传入紧凑或非 Web 布局上下文时，仅在存在 navigation.openAgent 时放行，否则由 SubagentOpenScreen openScreen 接管（MOB001-T07）；业务背景：TC-MOB001-SD-07；影响范围：canNavigateToSubagent。
  const navigable = paseo as NavigablePaseoApi | null | undefined;
  if (typeof navigable?.navigation?.openAgent === "function") {
    return true;
  }
  if (layout && layout.compact === true) {
    return false;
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

/** 在支持宿主导航 API 的全平台或 `web + !compact` 桌面端跳转到目标子 Agent（`web + !compact` 保持原有 History/openAgent 路由零回归）。 */
export function navigateToSubagent(
  platform: "ios" | "android" | "web",
  paseo: PluginPaseoApi,
  target: {
    readonly serverId: string;
    readonly agentId: string;
    readonly workspaceId?: string | null;
  },
  options?: {
    readonly compact?: boolean;
  },
): void {
  // 改动原因：当显式声明 web+compact 时避免误走桌面 History 推送；web+!compact 严格保持既有导航与 History 路由不变（MOB001-T07）；业务背景：TC-MOB001-SD-07；影响范围：navigateToSubagent。
  if (options?.compact === true) {
    return;
  }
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
      gap: 6px;
      padding: 8px 12px;
      border-bottom: 1px solid color-mix(in srgb, var(--sd-border) 70%, transparent);
      font-size: 11.5px;
      line-height: 1.4;
      color: var(--sd-fg);
    }
    [${DOCK_HOST_ATTR}] .sd-hud-section:last-child {
      border-bottom: none;
    }
    /* 原因：方案 A 主摘要区采用目标/进度/AI 复核轻标签芯片与柔和淡红 2 行可展开阻塞条，全部使用 --sd-* 变量与 color-mix 兼容亮/暗双主题；业务背景：模块 4 视觉层级改造；影响范围：.sd-hud-section。 */
    [${DOCK_HOST_ATTR}] .sd-hud-kv-row {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      font-size: 11.5px;
      line-height: 1.4;
    }
    [${DOCK_HOST_ATTR}] .sd-hud-tag {
      display: inline-flex;
      align-items: center;
      padding: 1px 6px;
      border-radius: 4px;
      font-size: 10.5px;
      font-weight: 600;
      flex-shrink: 0;
      line-height: 1.35;
      white-space: nowrap;
    }
    [${DOCK_HOST_ATTR}] .sd-hud-tag-goal {
      background: var(--sd-surface2);
      color: var(--sd-fg);
      border: 1px solid color-mix(in srgb, var(--sd-border) 85%, transparent);
    }
    [${DOCK_HOST_ATTR}] .sd-hud-tag-progress {
      background: color-mix(in srgb, var(--sd-accent) 11%, var(--sd-surface1));
      color: var(--sd-accent);
      border: 1px solid color-mix(in srgb, var(--sd-accent) 26%, transparent);
    }
    [${DOCK_HOST_ATTR}] .sd-hud-tag-review {
      background: color-mix(in srgb, var(--sd-warning) 12%, var(--sd-surface1));
      color: var(--sd-warning);
      border: 1px solid color-mix(in srgb, var(--sd-warning) 28%, transparent);
    }
    [${DOCK_HOST_ATTR}] .sd-hud-text {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--sd-fg);
    }
    [${DOCK_HOST_ATTR}] .sd-hud-text-muted {
      color: var(--sd-fg-muted);
    }
    [${DOCK_HOST_ATTR}] .sd-hud-line,
    [${DOCK_HOST_ATTR}] .sd-hud-degraded {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--sd-fg-muted);
    }
    [${DOCK_HOST_ATTR}] .sd-hud-findings {
      flex: 0 1 320px;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--sd-fg-muted);
    }
    [${DOCK_HOST_ATTR}] .sd-hud-blocked {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 10px;
      background: color-mix(in srgb, var(--sd-danger) 8%, var(--sd-surface1));
      border-left: 2.5px solid var(--sd-danger);
      border-radius: 0 6px 6px 0;
      font-size: 11.5px;
      line-height: 1.42;
      color: var(--sd-danger);
      font-weight: 500;
    }
    [${DOCK_HOST_ATTR}] .sd-hud-blocked-text {
      flex: 1 1 auto;
      min-width: 0;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      word-break: break-word;
    }
    [${DOCK_HOST_ATTR}] .sd-hud-blocked-text.is-expanded {
      display: block;
      -webkit-line-clamp: unset;
      overflow: visible;
      white-space: normal;
    }
    [${DOCK_HOST_ATTR}] .sd-hud-blocked-toggle {
      appearance: none;
      -webkit-appearance: none;
      flex-shrink: 0;
      font-size: 10.5px;
      font-weight: 500;
      color: var(--sd-danger);
      background: color-mix(in srgb, var(--sd-surface0) 82%, transparent);
      border: 1px solid color-mix(in srgb, var(--sd-danger) 30%, var(--sd-border));
      border-radius: 4px;
      padding: 1px 6px;
      line-height: 1.4;
      cursor: pointer;
      white-space: nowrap;
    }
    [${DOCK_HOST_ATTR}] .sd-hud-blocked-toggle:hover {
      background: color-mix(in srgb, var(--sd-danger) 12%, var(--sd-surface0));
    }
    [${DOCK_HOST_ATTR}] .sd-hud-error {
      color: var(--sd-warning);
      font-size: 11px;
    }
    /* 原因：子 Agent 列表支持超过 3 条时垂直即时滚动（不设 smooth 避免结构刷新恢复 scrollTop 时出现动画回弹），.sd-row 显式设置 flex-shrink: 0 彻底消除 Flex 压缩导致的行间重叠；业务背景：模块 4 方案 A 与闭合 CR P2-7；影响范围：.sd-list 与 .sd-row。 */
    [${DOCK_HOST_ATTR}] .sd-list {
      overflow-y: auto;
      display: flex;
      flex-direction: column;
    }
    [${DOCK_HOST_ATTR}] .sd-list::-webkit-scrollbar {
      width: 6px;
    }
    [${DOCK_HOST_ATTR}] .sd-list::-webkit-scrollbar-track {
      background: transparent;
    }
    [${DOCK_HOST_ATTR}] .sd-list::-webkit-scrollbar-thumb {
      background: color-mix(in srgb, var(--sd-fg-muted) 28%, transparent);
      border-radius: 999px;
    }
    [${DOCK_HOST_ATTR}] .sd-row {
      flex-shrink: 0;
      display: flex;
      align-items: center;
      gap: 10px;
      min-height: 52px;
      padding: 8px 12px;
      box-sizing: border-box;
      cursor: pointer;
      border-bottom: 1px solid color-mix(in srgb, var(--sd-border) 60%, transparent);
      transition: background-color 120ms ease;
    }
    [${DOCK_HOST_ATTR}] .sd-row-attention {
      background: color-mix(in srgb, var(--sd-warning) 7%, var(--sd-surface1));
    }
    [${DOCK_HOST_ATTR}] .sd-row-error {
      background: color-mix(in srgb, var(--sd-danger) 6%, var(--sd-surface1));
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
      margin-left: auto;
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
    /* 原因：在 .sd-meta 行内展示轻量「· 摘要中」灰标，替代原独立第 3 行占位；业务背景：模块 4 收敛摘要生成中占位；影响范围：.sd-meta。 */
    [${DOCK_HOST_ATTR}] .sd-summarizing-tag {
      flex: 0 0 auto;
      color: var(--sd-fg-muted);
      opacity: 0.78;
      font-size: 10.5px;
      white-space: nowrap;
    }
    /* 原因：为超过 3 条子 Agent 时卡片底部的滚动提示栏提供 --sd-* 双主题自适应样式；业务背景：模块 4 3 条可视滑动；影响范围：.sd-scroll-footer。 */
    [${DOCK_HOST_ATTR}] .sd-scroll-footer {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      min-height: 22px;
      padding: 2px 10px;
      background: color-mix(in srgb, var(--sd-surface2) 72%, var(--sd-surface1));
      border-top: 1px solid color-mix(in srgb, var(--sd-border) 65%, transparent);
      font-size: 10.5px;
      color: var(--sd-fg-muted);
      user-select: none;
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
      [${DOCK_HOST_ATTR}] .sd-archive-btn,
      [${DOCK_HOST_ATTR}] .sd-hud-blocked-toggle {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-height: 44px;
        min-width: 44px;
        padding: 8px 12px;
        font-size: 12px;
        box-sizing: border-box;
      }
      [${DOCK_HOST_ATTR}] .sd-hud-kv-row {
        flex-wrap: wrap;
        align-items: flex-start;
      }
      [${DOCK_HOST_ATTR}] .sd-hud-text,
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
      [${DOCK_HOST_ATTR}] .sd-hud-findings {
        flex: 1 1 100%;
      }
      /* 原因：移动端 <=430px 阻塞条折叠态保留 2 行截断，仅 .is-expanded 展开态解除截断显示全文；业务背景：闭合 QA R1 5B 失败与 CR P2-8；影响范围：@media (max-width: 430px) .sd-hud-blocked-text。 */
      [${DOCK_HOST_ATTR}] .sd-hud-blocked-text {
        display: -webkit-box;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
        overflow: hidden;
        white-space: normal;
        overflow-wrap: anywhere;
        word-break: break-word;
      }
      [${DOCK_HOST_ATTR}] .sd-hud-blocked-text.is-expanded {
        display: block;
        -webkit-line-clamp: unset;
        overflow: visible;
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

function hasToolbar(el: DomElement): boolean {
  return Boolean(el.querySelector('[data-testid="agent-controls-toolbar"]'));
}

// 原因：检查锚点自身或其祖先是否处于 display: none 隐藏态（如 Paseo 0.19.0 RetainedPanel 后台标签页）；业务背景：隐藏态面板跳过无效插槽监听与超时告警；影响范围：syncSubagentDock。
function isElementHiddenInDom(anchorEl: unknown): boolean {
  if (!isDomElement(anchorEl)) return false;
  let cur: DomElement | null = anchorEl;
  while (cur) {
    if (cur.style?.display === "none") return true;
    const computedDisplay = window?.getComputedStyle?.(cur)?.display;
    if (computedDisplay === "none") return true;
    cur = cur.parentElement;
  }
  return false;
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

function isElementConnectedToDocument(el: DomElement): boolean {
  if (typeof document === "undefined") return false;
  if (typeof (el as { isConnected?: unknown }).isConnected === "boolean") {
    return Boolean((el as { isConnected?: boolean }).isConnected);
  }
  let top: DomElement = el;
  while (top.parentElement) {
    top = top.parentElement;
  }
  if (document.body || document.documentElement) {
    return top === document.body || top === document.documentElement;
  }
  if (document.head?.parentElement) {
    return top === document.head.parentElement;
  }
  return el.parentElement !== null;
}

function queryMatchCount(root: DomElement | DomDocument, selector: string): number {
  if (typeof root.querySelectorAll === "function") {
    return root.querySelectorAll(selector).length;
  }
  return root.querySelector(selector) ? 1 : 0;
}

function hasOtherParentDock(el: DomElement, parentAgentId?: string): boolean {
  const docks = findAllDockElements(el);
  for (const dock of docks) {
    const owner = dock.getAttribute(DOCK_HOST_ATTR)?.trim() ?? "";
    if (!owner) continue;
    if (!parentAgentId || owner !== parentAgentId) {
      return true;
    }
  }
  return false;
}

function hasOtherComposerTrack(el: DomElement, anchorEl: DomElement): boolean {
  if (typeof el.querySelectorAll !== "function") return false;
  const tracks = el.querySelectorAll('[data-testid="composer-track-scroll"]');
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i];
    if (track && !elementContains(track, anchorEl)) {
      return true;
    }
  }
  return false;
}

// 原因：判定当前祖先容器是否已越过单窗格边界（触及文档根、包含多个独立 toolbar 控件组、包含其他父会话 Dock 或其他窗格胶囊栏）；业务背景：闭合 CR P1-1 分屏防错挂；影响范围：findComposerDockSlot。
function isMultiOrForeignPaneContainer(
  container: DomElement,
  anchorEl: DomElement | null,
  parentAgentId?: string,
): boolean {
  if (
    typeof document !== "undefined" &&
    (container === document.body || container === document.documentElement)
  ) {
    return true;
  }
  // 用工具栏区分独立控件组，同一 composer 的主输入和辅助输入共享同一组。
  if (queryMatchCount(container, '[data-testid="agent-controls-toolbar"]') > 1) {
    return true;
  }
  if (hasOtherParentDock(container, parentAgentId)) {
    return true;
  }
  if (anchorEl && hasOtherComposerTrack(container, anchorEl)) {
    return true;
  }
  return false;
}

// 原因：核验候选 composer 兄弟节点是否实为另一独立窗格（含其他父会话 Dock、多个独立 toolbar 控件组、其他胶囊栏或内部已包含完整消息区+输入区结构）；业务背景：闭合 CR P1-1 分屏防错挂；影响范围：findComposerDockSlot。
function isForeignPaneCandidate(
  candidateNext: DomElement,
  anchorEl: DomElement | null,
  parentAgentId?: string,
): boolean {
  if (hasOtherParentDock(candidateNext, parentAgentId)) return true;
  if (queryMatchCount(candidateNext, '[data-testid="agent-controls-toolbar"]') > 1) return true;
  if (anchorEl && hasOtherComposerTrack(candidateNext, anchorEl)) return true;

  const innerToolbar = candidateNext.querySelector('[data-testid="agent-controls-toolbar"]');
  if (innerToolbar) {
    let cur: DomElement | null = innerToolbar;
    while (cur && cur !== candidateNext) {
      const prev = previousNonDockSibling(cur);
      if (prev && hasToolbarAndInput(cur) && !hasComposerControls(prev)) {
        return true;
      }
      cur = cur.parentElement;
    }
  }
  return false;
}

/** 只在已连接锚点所属窗格内查找 ComposerDock 插槽。缺少可验证的窗格归属时等待宿主提供锚点。 */
export function findComposerDockSlot(
  anchorEl: unknown,
  parentAgentId?: string,
): { surface: DomElement; next: DomElement } | null {
  if (typeof document === "undefined") return null;
  // 分屏切换时另一窗格可能是全局唯一就绪的 composer，其控件不能证明当前父会话的归属。
  if (!isDomElement(anchorEl) || !isElementConnectedToDocument(anchorEl)) return null;

  let cur: DomElement | null = anchorEl;
  let fallback: { surface: DomElement; next: DomElement } | null = null;
  let relaxedSiblingFallback: { surface: DomElement; next: DomElement } | null = null;

  while (cur && cur.parentElement) {
    const surface: DomElement = cur.parentElement;
    // 原因：向上遍历一旦触及文档根或含多窗格/其他父会话 Dock/其他胶囊栏的公共祖先即立刻停止，防止将候选扩展到兄弟窗格；业务背景：闭合 CR P1-1；影响范围：findComposerDockSlot。
    if (isMultiOrForeignPaneContainer(surface, anchorEl, parentAgentId)) {
      break;
    }
    // 原因：Paseo 0.19.0 中 AgentTracks（含 composer-track-scroll 与锚点）与 AgentStreamView 同处于 C.content 容器内；只要当前分支不含工具栏（或锚点位于 composer-track-scroll 内且无工具栏），即可安全向兄弟节点寻找 Composer，不被消息流内偶发 textarea/contenteditable 误阻断；业务背景：兼容 Paseo 0.19.0 DOM 并保持多窗格隔离；影响范围：findComposerDockSlot。
    const containsTrackScroll = Boolean(cur.querySelector('[data-testid="composer-track-scroll"]'));
    if (!hasToolbar(cur) && (!hasComposerControls(cur) || containsTrackScroll)) {
      const next = nextNonDockSibling(cur);
      if (next && !isForeignPaneCandidate(next, anchorEl, parentAgentId)) {
        if (hasToolbarAndInput(next)) {
          const candidate = { surface, next };
          const curStyle = window?.getComputedStyle?.(cur);
          const surfaceStyle = window?.getComputedStyle?.(surface);
          if (curStyle?.flexGrow === "1" || surfaceStyle?.overflow === "hidden") {
            return candidate;
          }
          if (!fallback) {
            fallback = candidate;
          }
        } else if (hasComposerControls(next) && !relaxedSiblingFallback) {
          relaxedSiblingFallback = { surface, next };
        }
      }
    }
    cur = surface;
  }

  return fallback ?? relaxedSiblingFallback;
}

// 原因：前置识别 Paseo 0.19.0 无 Composer 的只读/sheet 视图（AgentPane 在 host === "sheet" 或 ProviderSubagentPanel 中于 Composer 位置渲染 ParentAgentCallout [data-testid="parent-agent-callout"] 且不含输入框/工具栏）；业务背景：消除 sheet 视图残留的 6 次插槽等待超时 warn；影响范围：syncSubagentDock。
function isNonComposerCalloutView(anchorEl: unknown, parentAgentId?: string): boolean {
  if (typeof document === "undefined") return false;
  if (!isDomElement(anchorEl) || !isElementConnectedToDocument(anchorEl)) return false;

  let cur: DomElement | null = anchorEl;
  while (cur && cur.parentElement) {
    const surface: DomElement = cur.parentElement;
    if (isMultiOrForeignPaneContainer(surface, anchorEl, parentAgentId)) {
      break;
    }
    const containsTrackScroll = Boolean(cur.querySelector('[data-testid="composer-track-scroll"]'));
    if (!hasToolbar(cur) && (!hasComposerControls(cur) || containsTrackScroll)) {
      const next = nextNonDockSibling(cur);
      if (
        next &&
        !isForeignPaneCandidate(next, anchorEl, parentAgentId) &&
        !hasComposerControls(next) &&
        (next.getAttribute("data-testid") === "parent-agent-callout" ||
          Boolean(next.querySelector('[data-testid="parent-agent-callout"]')))
      ) {
        return true;
      }
    }
    cur = surface;
  }
  return false;
}

/** 以挂载时同一套锚点归属规则复核指定会话的卡片，防止残留节点让点击误切换为收起。 */
export function isSubagentDockMounted(parentAgentId: string): boolean {
  if (typeof document === "undefined" || !parentAgentId.trim()) return false;
  const cache = mountedCardsByParent.get(parentAgentId);
  if (!cache) return false;
  const dockEl = findDockElementByParent(parentAgentId);
  if (!dockEl || !isElementConnectedToDocument(dockEl) || !dockEl.querySelector(".sd-card")) return false;
  const slot = findComposerDockSlot(cache.latestOptions.anchorEl, parentAgentId);
  return Boolean(slot && dockEl.parentElement === slot.surface && nextNonDockSibling(dockEl) === slot.next);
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
  readonly compact?: boolean; // 改动原因：可选传入宿主紧凑标志以便载体入口守卫拒挂窄屏卡片（MOB001-T05）；业务背景：DEC-MOB001-session-dock-01，缺省按桌面宽屏兼容旧调用方；影响范围：syncSubagentDock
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

function clearTimerHandle(handle: unknown): void {
  if (typeof window !== "undefined" && typeof window.clearTimeout === "function") {
    window.clearTimeout(handle);
  } else {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  }
}

function scheduleTimerHandle(callback: () => void, ms: number): unknown {
  if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
    return window.setTimeout(callback, ms);
  }
  return setTimeout(callback, ms);
}

// 原因：仅取消帧级 rAF 与 40ms 重试定时器而不销毁活跃的 2.5s MutationObserver，避免前 6 帧重试反复拆建并提前关闭观察窗口；业务背景：闭合 CR P1-2；影响范围：syncSubagentDock。
function clearPendingRetrySchedule(parentAgentId?: string): void {
  const hasPendingFrames = parentAgentId ? pendingMountFrames.has(parentAgentId) : pendingMountFrames.size > 0; // 改动原因：无待取消帧句柄时直接跳过读取 window.cancelAnimationFrame（MOB001-T05）；业务背景：防止原生端清理触发全局 window polyfill 访问计数；影响范围：clearPendingRetrySchedule
  if (hasPendingFrames) {
    if (typeof window === "undefined" || typeof window.cancelAnimationFrame !== "function") {
      if (parentAgentId) pendingMountFrames.delete(parentAgentId);
      else pendingMountFrames.clear();
    } else if (parentAgentId) {
      const frameId = pendingMountFrames.get(parentAgentId);
      if (frameId !== undefined) {
        window.cancelAnimationFrame(frameId);
        pendingMountFrames.delete(parentAgentId);
      }
    } else {
      for (const frameId of pendingMountFrames.values()) {
        window.cancelAnimationFrame(frameId);
      }
      pendingMountFrames.clear();
    }
  }

  if (parentAgentId) {
    const timer = pendingRetryTimers.get(parentAgentId);
    if (timer !== undefined) {
      clearTimerHandle(timer);
      pendingRetryTimers.delete(parentAgentId);
    }
    return;
  }

  for (const timer of pendingRetryTimers.values()) {
    clearTimerHandle(timer);
  }
  pendingRetryTimers.clear();
}

// 原因：在挂载成功、2.5s 超时、切页或卸载时统一释放 rAF、重试定时器、2.5s MutationObserver 与截止定时器；业务背景：闭合 CR P1-2 防泄漏与防卸载后副作用；影响范围：syncSubagentDock 与 unmountSubagentDock。
function clearPendingMountFrame(parentAgentId?: string): void {
  clearPendingRetrySchedule(parentAgentId);

  if (parentAgentId) {
    const observerTimer = pendingSlotObserverTimers.get(parentAgentId);
    if (observerTimer !== undefined) {
      clearTimerHandle(observerTimer);
      pendingSlotObserverTimers.delete(parentAgentId);
    }
    const observer = pendingSlotObservers.get(parentAgentId);
    if (observer) {
      observer.disconnect();
      pendingSlotObservers.delete(parentAgentId);
    }
    latestRetryOptionsByParent.delete(parentAgentId);
    return;
  }

  for (const observerTimer of pendingSlotObserverTimers.values()) {
    clearTimerHandle(observerTimer);
  }
  pendingSlotObserverTimers.clear();
  for (const observer of pendingSlotObservers.values()) {
    observer.disconnect();
  }
  pendingSlotObservers.clear();
  latestRetryOptionsByParent.clear();
}

// 原因：在超过 3 条子 Agent 时按前 3 条 .sd-row 实际渲染高度动态设定 .sd-list 的 max-height，无布局或首帧回退 204px；业务背景：模块 4 确保前 3 条完整可见不被半行裁切；影响范围：syncSubagentDock 与 ResizeObserver。
function applyThreeRowListMaxHeight(listEl: DomElement | null, totalCount: number): void {
  if (!listEl) return;
  if (totalCount <= VISIBLE_SUBAGENT_ROWS) {
    listEl.style.maxHeight = "";
    return;
  }
  const rows = listEl.querySelectorAll?.(".sd-row");
  let measuredSum = 0;
  let validCount = 0;
  if (rows && rows.length >= VISIBLE_SUBAGENT_ROWS) {
    for (let i = 0; i < VISIBLE_SUBAGENT_ROWS; i += 1) {
      const row = rows[i];
      if (!row) continue;
      const offsetH = typeof row.offsetHeight === "number" ? row.offsetHeight : 0;
      const rectH = row.getBoundingClientRect?.().height ?? 0;
      const h = offsetH > 0 ? offsetH : rectH > 0 ? rectH : 0;
      if (h > 0 && Number.isFinite(h)) {
        measuredSum += h;
        validCount += 1;
      }
    }
  }
  const targetHeight =
    validCount === VISIBLE_SUBAGENT_ROWS && measuredSum > 0
      ? Math.ceil(measuredSum)
      : DEFAULT_THREE_ROW_MAX_HEIGHT_PX;
  listEl.style.maxHeight = `${targetHeight}px`;
}

// 原因：根据 .sd-list 滚动位置生成底部滑动提示文案（默认提示剩余条数，滑到底部切换提示）；业务背景：模块 4 >3 条子 Agent 滚动提示栏；影响范围：.sd-scroll-footer。
function formatScrollFooterText(listEl: DomElement, totalCount: number): string {
  const remaining = Math.max(0, totalCount - VISIBLE_SUBAGENT_ROWS);
  const scrollTop = typeof listEl.scrollTop === "number" ? listEl.scrollTop : 0;
  const clientHeight = typeof listEl.clientHeight === "number" ? listEl.clientHeight : 0;
  const scrollHeight = typeof listEl.scrollHeight === "number" ? listEl.scrollHeight : 0;
  if (scrollHeight > clientHeight && clientHeight > 0 && scrollTop + clientHeight >= scrollHeight - 4) {
    return `按状态 → 时间排序 · 已滑到底部（共 ${totalCount} 条）`;
  }
  return `按状态 → 时间排序 · 已展示前 ${VISIBLE_SUBAGENT_ROWS} 条，向下滑动查看其余 ${remaining} 条 ↓`;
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

// 原因：抽取 ResizeObserver 绑定逻辑供结构重绘与快捷路径容器替换复用，保证先解除旧观察再绑定新 surface 与 composer 卡片节点；业务背景：闭合 CR P2-11；影响范围：syncSubagentDock。
function bindDockResizeObserver(
  parentAgentId: string,
  dockEl: DomElement,
  surface: DomElement,
  composerContainer: DomElement,
  listEl: DomElement | null,
  totalRows: number,
): DomElement {
  const composerCardEl = findComposerCardElement(composerContainer, surface);
  disconnectDockObserver(parentAgentId);
  if (typeof ResizeObserver === "function") {
    const boundEpoch = getCarrierMountEpoch(parentAgentId); // 改动原因：捕获绑定时的载体代次；业务背景：防止纯载体清理后延迟触发的 ResizeObserver 回调改写样式；影响范围：bindDockResizeObserver
    const observer = new ResizeObserver(() => {
      if (getCarrierMountEpoch(parentAgentId) !== boundEpoch) { // 改动原因：代次变化说明载体已卸载，立即断开并跳过；业务背景：N01 竞态防护；影响范围：ResizeObserver 回调
        observer.disconnect();
        return;
      }
      syncDockAlignment(dockEl, surface, composerContainer);
      applyThreeRowListMaxHeight(listEl, totalRows);
    });
    observer.observe(surface);
    if (composerCardEl !== surface) {
      observer.observe(composerCardEl);
    }
    dockResizeObservers.set(parentAgentId, observer);
  }
  return composerCardEl;
}

/** 改动原因：拆分纯载体清理函数 detachSubagentDockCarrier（MOB001-T05 / N01）；业务背景：宽屏切入 compact 或非 Web 时递增代次、取消全部 rAF/定时器/MutationObserver/ResizeObserver 并移除 .sd-card，同时完整保留多父会话 blockedExpandedByParent 与 Web manualState；影响范围：client/web.ts 与 index.client.tsx。 */
export function detachSubagentDockCarrier(
  platform: "ios" | "android" | "web",
  agentId?: string,
): void {
  bumpCarrierMountEpoch(agentId); // 改动原因：先递增载体挂载代次使所有已排队的旧异步回调立即失效；业务背景：阻断 N01 切窄后旧挂载任务复活 .sd-card；影响范围：detachSubagentDockCarrier
  clearPendingMountFrame(agentId); // 改动原因：同步取消待挂载 rAF、重试定时器、2.5s 插槽定时器及 MutationObserver 并清理 latestRetryOptionsByParent；业务背景：彻底清理在途调度句柄；影响范围：detachSubagentDockCarrier
  disconnectDockObserver(agentId); // 改动原因：断开对应 ResizeObserver；业务背景：释放桌面排版监听；影响范围：detachSubagentDockCarrier

  const webDomAvailable = hasWebDom({ platform }); // 改动原因：仅在真实 Web DOM 环境执行节点查询与移除；业务背景：确保非 Web 平台零 document 访问；影响范围：detachSubagentDockCarrier
  if (agentId) {
    pausedSlotRetryAnchorByParent.delete(agentId); // 改动原因：载体卸载/切换时重置插槽暂停与去重告警态，保证切回会话时恢复正常重试；业务背景：防止跨会话残留暂停态；影响范围：detachSubagentDockCarrier
    warnedSlotTimeoutAnchorByParent.delete(agentId);
    mountedCardsByParent.delete(agentId); // 改动原因：移除该父会话的桌面卡片缓存；业务背景：保证后续切回宽屏时完整重建；影响范围：mountedCardsByParent
    if (webDomAvailable) {
      findDockElementByParent(agentId)?.remove(); // 改动原因：从 DOM 移除对应 .sd-card 宿主节点；业务背景：纯载体清理；影响范围：Web DOM
    }
    return;
  }

  pausedSlotRetryAnchorByParent.clear();
  warnedSlotTimeoutAnchorByParent.clear();
  mountedCardsByParent.clear(); // 改动原因：全局纯载体清理清空全部卡片缓存（严禁触碰 blockedExpandedByParent 与 localStorage）；业务背景：保留多父会话展开记忆与 manualState；影响范围：mountedCardsByParent
  if (webDomAvailable) {
    for (const existing of findAllDockElements()) {
      existing.remove();
    }
  }
}

/** 卸载常驻 Dock；传入 agentId 时仅卸载归属该父会话的节点（兼容 Atrium 分屏多会话同开），仅在彻底移除/归档会话（purgeSessionState=true）或全局销毁时清理阻塞条展开记忆。 */
export function unmountSubagentDock(
  platform: "ios" | "android" | "web",
  agentId?: string,
  options?: { readonly purgeSessionState?: boolean },
): void {
  detachSubagentDockCarrier(platform, agentId); // 改动原因：复用纯载体清理流程统一递增代次、取消定时器与移除 .sd-card；业务背景：避免清理逻辑重复；影响范围：unmountSubagentDock

  if (agentId) {
    if (options?.purgeSessionState) {
      // 原因：彻底销毁/移除会话时同步回收该会话的阻塞条展开态，保留同会话普通折叠/刷新记忆；业务背景：闭合 CR P2-10；影响范围：unmountSubagentDock。
      blockedExpandedByParent.delete(agentId);
    }
    return;
  }

  if (options?.purgeSessionState !== false) { // 改动原因：无 agentId 全局卸载默认（及显式 purgeSessionState=true）清理阻塞条内存态，仅显式传 false 时保留；业务背景：兼容现有全量测试与插件退出彻底清理；影响范围：blockedExpandedByParent
    blockedExpandedByParent.clear();
  }
}

/** 在 Web/Desktop 端挂载并同步对应父会话 ComposerDock 上方的唯一单卡片 `.sd-card`（融合 HUD 与子 Agent 列表）。 */
export function syncSubagentDock(
  options: SyncSubagentDockOptions,
  allowRetry: boolean | number = true,
): void {
  if (!hasWebDom({ platform: options.platform, compact: options.compact }) || typeof document === "undefined") return; // 改动原因：原生或缺少真实 Web DOM 时提前零访问返回并收窄 document 类型（MOB001-T05）；业务背景：隔离 DOM polyfill 与满足严格 TS 窄化；影响范围：syncSubagentDock
  if (options.compact === true) { // 改动原因：compact 模式下严禁挂载 .sd-card 并触发纯载体清理；业务背景：DEC-MOB001-session-dock-01；影响范围：syncSubagentDock
    detachSubagentDockCarrier(options.platform, options.parentAgentId);
    return;
  }
  const retryAttempt =
    typeof allowRetry === "number"
      ? Math.max(0, allowRetry)
      : allowRetry
        ? 0
        : MAX_SLOT_RETRY_FRAMES;
  const allowDelayedWait = allowRetry !== false;
  // 原因：每次同步仅取消待执行的帧级重试句柄而不破坏已存在的 2.5s MutationObserver，确保第 6 帧后仍保留完整 2.5s 监听窗口；业务背景：闭合 CR P1-2；影响范围：syncSubagentDock。
  clearPendingRetrySchedule(options.parentAgentId);
  ensureStyles();
  pinPillFirstInComposerTrack(options.anchorEl);

  const hasHudMode = options.hud !== undefined && options.hud !== null;
  // 原因：保持未传 hud 时的既有兼容行为（0 子 Agent 即卸载）；传入 hud 时即使 0 子 Agent 也允许展示主会话 HUD 单卡片；业务背景：TC-SD001-12 与回归兼容；影响范围：syncSubagentDock。
  if (!options.visible || (!hasHudMode && options.subagents.length === 0)) {
    unmountSubagentDock(options.platform, options.parentAgentId);
    return;
  }

  const slot = findComposerDockSlot(options.anchorEl, options.parentAgentId);
  if (!slot) {
    // 归属暂失时保留最新锚点给 mounted 复核，避免上一次的有效锚点误报。
    const cache = mountedCardsByParent.get(options.parentAgentId);
    if (cache) cache.latestOptions = options;
    // 原因：若锚点处于 display: none 隐藏容器（如 Paseo 0.19.0 RetainedPanel 后台页）或已明确处于渲染了 ParentAgentCallout 的无 Composer 视图（如 host === "sheet"），清理在途观察器并静默跳过，避免无意义 DOM 监听与超时告警；业务背景：消除切页与 sheet 视图下残留超时 warn；影响范围：syncSubagentDock。
    if (isElementHiddenInDom(options.anchorEl) || isNonComposerCalloutView(options.anchorEl, options.parentAgentId)) {
      clearPendingMountFrame(options.parentAgentId);
      return;
    }
    // 原因：同一锚点在 2.5s 插槽等待超时后即真正进入暂停状态，后续 1s 计时刷新或状态重绘不再重复创建 MutationObserver 与打印超时警告；若换了新锚点实例则自动解除暂停；业务背景：修复日志刷屏 368 次；影响范围：syncSubagentDock。
    if (pausedSlotRetryAnchorByParent.get(options.parentAgentId) === options.anchorEl) {
      clearPendingMountFrame(options.parentAgentId);
      return;
    }
    // 原因：槽位暂未就绪时，先维护最新重试选项与单一带独立 2.5s 截止计时器的 MutationObserver，再执行最多 6 帧 rAF 退避重试；帧预算耗尽后保留 observer 至超时、挂载成功、切页或卸载时统一清理；业务背景：闭合 CR P1-2；影响范围：syncSubagentDock。
    if (!allowDelayedWait) {
      clearPendingMountFrame(options.parentAgentId);
      pausedSlotRetryAnchorByParent.set(options.parentAgentId, options.anchorEl);
      if (warnedSlotTimeoutAnchorByParent.get(options.parentAgentId) !== options.anchorEl) {
        warnedSlotTimeoutAnchorByParent.set(options.parentAgentId, options.anchorEl);
        console.warn("[session-dock] 未找到 Composer Dock 插槽，跳过本次挂载");
      }
      return;
    }

    latestRetryOptionsByParent.set(options.parentAgentId, options);
    const scheduledEpoch = getCarrierMountEpoch(options.parentAgentId); // 改动原因：捕获发起延迟挂载时的载体代次（MOB001-T05 / N01）；业务背景：供 MutationObserver/定时器/rAF 回调入口核验代次一致性；影响范围：syncSubagentDock

    const observeRoot = document.body ?? document.documentElement ?? null;
    if (
      typeof MutationObserver === "function" &&
      observeRoot &&
      !pendingSlotObservers.has(options.parentAgentId)
    ) {
      const parentId = options.parentAgentId;
      const observer = new MutationObserver(() => {
        if (getCarrierMountEpoch(parentId) !== scheduledEpoch) { // 改动原因：若载体已因切入 compact/卸载而递增代次，直接断开旧观察器并丢弃；业务背景：N01 阻断已入队观察回调复活 .sd-card；影响范围：MutationObserver 回调
          observer.disconnect();
          return;
        }
        const latestOpts = latestRetryOptionsByParent.get(parentId);
        if (
          !latestOpts ||
          !hasWebDom({ platform: latestOpts.platform, compact: latestOpts.compact }) ||
          latestOpts.compact === true
        ) { // 改动原因：回调入口校验 hasWebDom 与 !compact；业务背景：防止窄屏态重建桌面卡片；影响范围：MutationObserver 回调
          clearPendingMountFrame(parentId);
          return;
        }
        if (findComposerDockSlot(latestOpts.anchorEl, parentId)) {
          syncSubagentDock(latestOpts, 0);
        }
      });
      observer.observe(observeRoot, { childList: true, subtree: true });
      pendingSlotObservers.set(parentId, observer);

      const timeoutHandle = scheduleTimerHandle(() => {
        if (getCarrierMountEpoch(parentId) !== scheduledEpoch) return; // 改动原因：旧代次超时定时器晚到时静默返回，防止误清切回宽屏后的新观察器；业务背景：N01 跨代次定时器隔离；影响范围：slot observer timeout
        const timedOutAnchor = latestRetryOptionsByParent.get(parentId)?.anchorEl ?? options.anchorEl;
        clearPendingMountFrame(parentId);
        // 原因：超时后对同一锚点进入真正暂停态并按锚点去重告警，避免每秒刷出一条“暂停挂载重试”却继续重试；业务背景：修复 0.19.0 main.log 刷屏；影响范围：slot observer timeout。
        pausedSlotRetryAnchorByParent.set(parentId, timedOutAnchor);
        if (warnedSlotTimeoutAnchorByParent.get(parentId) !== timedOutAnchor) {
          warnedSlotTimeoutAnchorByParent.set(parentId, timedOutAnchor);
          console.warn("[session-dock] Composer Dock 插槽等待超时，暂停挂载重试");
        }
      }, SLOT_OBSERVER_TIMEOUT_MS);
      pendingSlotObserverTimers.set(parentId, timeoutHandle);
    }

    if (retryAttempt < MAX_SLOT_RETRY_FRAMES) {
      const nextAttempt = retryAttempt + 1;
      const parentId = options.parentAgentId;
      const scheduleNextAttempt = (): void => {
        if (getCarrierMountEpoch(parentId) !== scheduledEpoch) return; // 改动原因：rAF/重试定时器入口强制校验代次一致；业务背景：N01 阻断旧宽屏异步回调在切窄后重建卡片；影响范围：scheduleNextAttempt
        const latestOpts = latestRetryOptionsByParent.get(parentId); // 改动原因：仅消费仍处于活跃待重试表中的最新选项，移除 ?? options 陈旧回退；业务背景：清理后不再使用过期参数复活挂载；影响范围：scheduleNextAttempt
        if (
          !latestOpts ||
          !hasWebDom({ platform: latestOpts.platform, compact: latestOpts.compact }) ||
          latestOpts.compact === true
        ) { // 改动原因：重入同步前复核 hasWebDom 与 !compact；业务背景：双保险守卫；影响范围：scheduleNextAttempt
          return;
        }
        syncSubagentDock(latestOpts, nextAttempt);
      };

      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        const frameId = window.requestAnimationFrame(() => {
          pendingMountFrames.delete(parentId);
          scheduleNextAttempt();
        });
        pendingMountFrames.set(parentId, frameId);
      } else {
        const timer = scheduleTimerHandle(() => {
          pendingRetryTimers.delete(parentId);
          scheduleNextAttempt();
        }, 40);
        pendingRetryTimers.set(parentId, timer);
      }
    } else if (!pendingSlotObservers.has(options.parentAgentId)) {
      latestRetryOptionsByParent.delete(options.parentAgentId);
      pausedSlotRetryAnchorByParent.set(options.parentAgentId, options.anchorEl);
      if (warnedSlotTimeoutAnchorByParent.get(options.parentAgentId) !== options.anchorEl) {
        warnedSlotTimeoutAnchorByParent.set(options.parentAgentId, options.anchorEl);
        console.warn("[session-dock] 未找到 Composer Dock 插槽，跳过本次挂载");
      }
    }
    return;
  }

  // 原因：已定位到有效槽位，清除暂停/告警去重标记并统一释放所有延迟等待的 rAF、重试定时器与 2.5s MutationObserver；业务背景：闭合 CR P1-2 与恢复挂载；影响范围：syncSubagentDock。
  pausedSlotRetryAnchorByParent.delete(options.parentAgentId);
  warnedSlotTimeoutAnchorByParent.delete(options.parentAgentId);
  clearPendingMountFrame(options.parentAgentId);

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

  // 原因：先确保 dockEl 在正确 slot 位置，再判断增量更新或结构重建；业务背景：保障对齐计算与 DOM 归属准确；影响范围：syncSubagentDock。
  if (dockEl.parentElement !== slot.surface || dockEl.nextElementSibling !== slot.next) {
    slot.surface.insertBefore(dockEl, slot.next);
  }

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
  // 原因：前后端双重应用 normalizeBlockedText，确保已有缓存旧摘要里的假阻塞否定句在 Web 渲染层也立即消失；业务背景：模块 3；影响范围：主/子阻塞展示与状态灯色。
  const normalizedMainBlocked = normalizeBlockedText(hudResolved.remoteState?.summary?.blocked);
  // 阻塞条在复用卡片时也算访问，避免快捷刷新漏掉 LRU 更新。
  const isBlockedExpanded = Boolean(normalizedMainBlocked) && getBlockedExpandedState(options.parentAgentId);
  const hasSubagentBlocked = options.subagents.some((sub) =>
    Boolean(normalizeBlockedText(hudResolved.remoteState?.subagentSummaries?.[sub.id]?.summary?.blocked)),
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

  const headerDotColor =
    totalHighIssues.length > 0 || hudResolved.mainAgentStatus === "error"
      ? "var(--sd-danger)"
      : alertSummary.hasActiveAlert || Boolean(normalizedMainBlocked) || hasSubagentBlocked
        ? "var(--sd-warning)"
        : activeCount > 0 ||
            hudResolved.mainAgentStatus === "running" ||
            hudResolved.mainAgentStatus === "initializing"
          ? "var(--sd-accent)"
          : hasHudMode
            ? "var(--sd-success)"
            : "var(--sd-fg-muted)";

  const countBadgeText =
    !hasHudMode || options.subagents.length > 0
      ? activeCount > 0
        ? `${options.subagents.length} · ${activeCount} 进行中`
        : `${options.subagents.length}`
      : "";
  const mainMetrics = hudResolved.mainMetrics;
  const hasMainMetrics = Boolean(
    hasHudMode && mainMetrics && (mainMetrics.elapsedSummaryText || mainMetrics.tokenText),
  );
  const topIssueKey = pickPreferredSteerIssueKey(evalData);
  const hasMainSteerBtn = Boolean(hasHudMode && liveIssues.length > 0 && topIssueKey && options.onSteer);
  const summaryBusy =
    hudResolved.summaryRefreshPending || Boolean(hudResolved.remoteState?.summaryRunning);
  const hasRefreshBtn = Boolean(hasHudMode && options.onRefreshSummary);

  // 原因：预计算每条子 Agent 的展示模型与动态指标，同时构建用于局部更新判定的结构签名；业务背景：模块 1.4 避免 1s 定时器整卡重建吞 click，并集成模块 4 方案 A 子行视图数据；影响范围：syncSubagentDock。
  const nowMs = hudResolved.mainMetrics ? (options.hud?.nowMs ?? Date.now()) : Date.now();
  const childRenderModels = options.subagents.map((child) => {
    const statusMeta = getSubagentStatusMeta(child);
    const statusText = formatSubagentStatusWithElapsed(child, nowMs);
    const title = getSubagentDisplayTitle(child);
    const fullModelText = formatProviderModel(child);
    const compactModelText = formatCompactModelName(child);
    const thinkingOption = getSubagentThinkingOption(child);
    const modelWithThinking = thinkingOption ? `${fullModelText} · ${thinkingOption}` : fullModelText;
    const tokenDetails = getSubagentTokenDetails(child.lastUsage, child.provider);
    const fallbackCtx = !tokenDetails.fullText ? formatContextTokens(child.lastUsage) : "";
    const tokenTooltip = tokenDetails.fullText || (fallbackCtx ? `ctx ${fallbackCtx}` : "");
    const tokenParts = [
      tokenDetails.contextText,
      tokenDetails.inputText,
      tokenDetails.outputText,
      tokenDetails.cacheText,
    ].filter(Boolean);
    if (tokenParts.length === 0 && fallbackCtx) {
      tokenParts.push(`ctx ${fallbackCtx}`);
    }

    const subHud = hudResolved.subagentEvaluations?.[child.id] ?? null;
    const subEval = subHud?.evaluation ?? null;
    const subIssues = subEval?.liveIssues ?? [];
    const subAlertCount = subIssues.length + (subEval?.testStatus?.status === "failed" ? 1 : 0);
    const subHasAlert = Boolean(subEval?.hasActiveAlert) || subAlertCount > 0;
    const subHasHighAlert = (subEval?.activeHighIssues.length ?? 0) > 0;
    const leadIssue = subIssues[0]?.text ?? subEval?.testStatus?.text ?? "告警";
    const subAlertText = subHasAlert
      ? subAlertCount > 1
        ? `${subAlertCount} 告警 · ${leadIssue}`
        : leadIssue
      : "";

    const subSummaryState = hudResolved.remoteState?.subagentSummaries?.[child.id] ?? null;
    const subSummary = subSummaryState?.summary ?? null;
    const normalizedSubBlocked = normalizeBlockedText(subSummary?.blocked);
    const summaryBits: string[] = [];
    if (subSummary) {
      if (normalizedSubBlocked) summaryBits.push(`⛔ ${normalizedSubBlocked}`);
      if (subSummary.progressCurrent) summaryBits.push(subSummary.progressCurrent);
      else if (subSummary.progressDone) summaryBits.push(subSummary.progressDone);
      else if (subSummary.goal) summaryBits.push(subSummary.goal);
      if (subSummary.reviewFindings.length > 0) {
        const firstFinding = subSummary.reviewFindings[0]!;
        summaryBits.push(`⚖AI ${firstFinding.fixed ? "✓" : "!"}${firstFinding.issue}`);
      }
    }
    const subSummaryText = summaryBits.join(" · ");
    const subSummaryRunningInline = Boolean(subSummaryState && !subSummary && subSummaryState.summaryRunning);

    const subTopIssueKey = pickPreferredSteerIssueKey(subEval);
    const canSteerSubagent =
      child.status === "running" &&
      subIssues.length > 0 &&
      Boolean(subTopIssueKey) &&
      Boolean(options.onSteerSubagent);
    const canArchiveChild = canArchiveSubagent(child);
    const isArchiving = options.archivingIds.has(child.id);
    const rowTitleAttr = `${title} · ${statusText} · ${modelWithThinking}${tokenTooltip ? ` · ${tokenTooltip}` : ""}`;
    const rowHighlightClass =
      statusMeta.tone === "error" || subHasHighAlert
        ? "sd-row sd-row-error"
        : statusMeta.tone === "attention" || subHasAlert || Boolean(normalizedSubBlocked)
          ? "sd-row sd-row-attention"
          : "sd-row";

    return {
      child,
      statusMeta,
      statusText,
      title,
      fullModelText,
      compactModelText,
      thinkingOption,
      tokenParts,
      rowTitleAttr,
      rowHighlightClass,
      subHasAlert,
      subHasHighAlert,
      subAlertText,
      subSummaryText,
      normalizedSubBlocked,
      subSummaryRunningInline,
      subTopIssueKey,
      canSteerSubagent,
      subSteerPending: Boolean(subHud?.steerPending),
      subActiveTurnId: subHud?.activeTurnId ?? null,
      canArchiveChild,
      isArchiving,
    };
  });

  // 原因：构造不含动态耗时数值与 Token 文本内容的结构签名，允许 1 秒计时器与同结构 Token 数值刷新原地更新文本而不销毁按钮节点；业务背景：模块 1.4 杜绝按钮点击被吞；影响范围：mountedCardsByParent。
  const summaryForSig = hudResolved.remoteState?.summary ?? null;
  const todoDoneForSig = evalData
    ? evalData.todos.filter((t) => Boolean(t.completed) || t.status === "completed").length
    : 0;
  const structureKey = JSON.stringify({
    hasHudMode,
    headerDotColor,
    countBadgeText,
    hasMainMetrics,
    hasMainElapsed: Boolean(hasMainMetrics && mainMetrics?.elapsedSummaryText),
    mainElapsedRunning: Boolean(hasMainMetrics && mainMetrics?.isRunning),
    hasMainTokens: Boolean(hasMainMetrics && mainMetrics?.tokenText),
    totalHighLen: totalHighIssues.length,
    autoSteer: matchingAutoSteer ? `${matchingAutoSteer.count}/${matchingAutoSteer.maxPerTurn}` : "",
    hasMainSteerBtn,
    mainSteerKey: topIssueKey ?? "",
    mainSteerDisabled: Boolean(hudResolved.steerPending || !hudResolved.activeTurnId),
    mainSteerPending: hudResolved.steerPending,
    hasRefreshBtn,
    summaryBusy,
    hud: hasHudMode
      ? {
          degraded: hudResolved.degraded,
          mainAgentStatus: hudResolved.mainAgentStatus ?? "",
          issues: liveIssues.slice(0, 2).map((i) => i.text),
          testText: evalData?.testStatus?.text ?? "",
          todos: evalData ? `${todoDoneForSig}/${evalData.todos.length}` : "",
          subAlertAgentCount: alertSummary.subAlertAgentCount,
          subAlertCount: alertSummary.subAlertCount,
          goal: summaryForSig?.goal ?? "",
          progressDone: summaryForSig?.progressDone ?? "",
          progressCurrent: summaryForSig?.progressCurrent ?? "",
          blocked: normalizedMainBlocked ?? "",
          // 原因：将全量 reviewFindings 纳入结构签名（覆盖第 4+ 条悬停全文），避免仅第 4+ 条变更时 tooltip 停在旧版本；业务背景：闭合 CR P2-6；影响范围：structureKey。
          findings: (summaryForSig?.reviewFindings ?? []).map(
            (f) => `${f.fixed ? "1" : "0"}:${f.issue}`,
          ),
          feedbackErr: hudResolved.steerError ?? hudResolved.summaryRefreshError ?? "",
        }
      : null,
    subCountGt3: options.subagents.length > VISIBLE_SUBAGENT_ROWS,
    rows: childRenderModels.map((m) => ({
      id: m.child.id,
      title: m.title,
      tone: m.statusMeta.tone,
      label: m.statusMeta.label,
      pulse: m.statusMeta.pulse,
      rowHighlightClass: m.rowHighlightClass,
      compactModelText: m.compactModelText,
      fullModelText: m.fullModelText,
      thinkingOption: m.thinkingOption,
      tokenCount: m.tokenParts.length,
      subAlertText: m.subAlertText,
      subHasHighAlert: m.subHasHighAlert,
      subSummaryText: m.subSummaryText,
      hasSubBlocked: Boolean(m.normalizedSubBlocked),
      subSummaryRunningInline: m.subSummaryRunningInline,
      canSteerSubagent: m.canSteerSubagent,
      subSteerDisabled: Boolean(m.subSteerPending || !m.subActiveTurnId),
      subSteerPending: m.subSteerPending,
      subTopIssueKey: m.subTopIssueKey ?? "",
      canArchiveChild: m.canArchiveChild,
      isArchiving: m.isArchiving,
    })),
  });

  const existingCache = mountedCardsByParent.get(options.parentAgentId);
  if (
    existingCache &&
    dockEl.firstElementChild === existingCache.cardEl &&
    existingCache.structureKey === structureKey
  ) {
    // 原因：结构未变时仅原地更新动态指标文本与最新回调引用，绝不重建 .sd-card 与交互按钮，且自然保留 .sd-list 滚动位置与阻塞条展开态；业务背景：模块 1.4；影响范围：syncSubagentDock。
    existingCache.latestOptions = options;
    if (existingCache.mainMetricsEl && mainMetrics) {
      existingCache.mainMetricsEl.title = mainMetrics.tooltipText ?? "";
    }
    if (existingCache.mainElapsedEl && mainMetrics?.elapsedSummaryText) {
      existingCache.mainElapsedEl.textContent = mainMetrics.elapsedSummaryText;
    }
    if (existingCache.mainTokensEl && mainMetrics?.tokenText) {
      existingCache.mainTokensEl.textContent = mainMetrics.tokenText;
    }
    for (const model of childRenderModels) {
      const rowNodes = existingCache.rowsById.get(model.child.id);
      if (!rowNodes) continue;
      rowNodes.rowEl.title = model.rowTitleAttr;
      rowNodes.dotEl.title = model.statusText;
      rowNodes.statusEl.textContent = model.statusText;
      for (let i = 0; i < rowNodes.tokenItemEls.length; i += 1) {
        const tokenEl = rowNodes.tokenItemEls[i];
        const nextText = model.tokenParts[i];
        if (tokenEl && nextText !== undefined) {
          tokenEl.textContent = nextText;
        }
      }
    }
    // 原因：快捷路径命中时仍须比对当前 slot.surface、slot.next 与内部 composer 卡片节点身份，任一节点被宿主替换时立即解除旧 ResizeObserver 并重绑新目标；业务背景：闭合 CR P2-11；影响范围：syncSubagentDock。
    const currentComposerCard = findComposerCardElement(slot.next, slot.surface);
    if (
      existingCache.observedSurface !== slot.surface ||
      existingCache.observedComposer !== slot.next ||
      existingCache.observedComposerCard !== currentComposerCard
    ) {
      const boundCard = bindDockResizeObserver(
        options.parentAgentId,
        dockEl,
        slot.surface,
        slot.next,
        existingCache.listEl,
        childRenderModels.length,
      );
      existingCache.observedSurface = slot.surface;
      existingCache.observedComposer = slot.next;
      existingCache.observedComposerCard = boundCard;
    }
    return;
  }

  // 原因：结构重绘前记录旧 .sd-list 滚动位置，重绘完成后立即恢复，防止刷新将用户滚动位置弹回顶部；业务背景：模块 1.4 保护滚动位置；影响范围：.sd-list。
  const existingListEl = existingCache?.listEl ?? dockEl.querySelector(".sd-list");
  const prevScrollTop =
    existingListEl && typeof existingListEl.scrollTop === "number" ? existingListEl.scrollTop : 0;

  // 卡片占满经 paddingLeft/paddingRight 对齐后的内容宽度，与下方输入框 1px 精准对齐。
  const cardEl = document.createElement("div");
  cardEl.className = "sd-card";
  cardEl.style.maxWidth = "none";

  const getLatestOptions = (): SyncSubagentDockOptions =>
    mountedCardsByParent.get(options.parentAgentId)?.latestOptions ?? options;

  const headerEl = document.createElement("div");
  headerEl.className = "sd-header";

  const headerTitleEl = document.createElement("div");
  headerTitleEl.className = "sd-header-title";

  const headerDotEl = document.createElement("span");
  headerDotEl.className = "sd-header-dot";
  headerDotEl.style.setProperty("background-color", headerDotColor);

  const headerLabelEl = document.createElement("span");
  headerLabelEl.className = "sd-header-label";
  headerLabelEl.textContent = hasHudMode ? "会话状态" : "子 Agent";

  headerTitleEl.appendChild(headerDotEl);
  headerTitleEl.appendChild(headerLabelEl);

  if (countBadgeText) {
    const countBadgeEl = document.createElement("span");
    countBadgeEl.className = "sd-count-badge";
    countBadgeEl.textContent = countBadgeText;
    headerTitleEl.appendChild(countBadgeEl);
  }

  let mainMetricsEl: DomElement | null = null;
  let mainElapsedEl: DomElement | null = null;
  let mainTokensEl: DomElement | null = null;
  // 原因：在顶栏计数徽章（或 0 子 Agent 时的“会话状态”标签）右侧、告警/自动纠偏徽标之前渲染主会话耗时与 Token 指标；业务背景：实时直观查看主会话本轮/总耗时与上下文用量，无指标时优雅隐藏；影响范围：.sd-header-title。
  if (hasMainMetrics && mainMetrics) {
    mainMetricsEl = document.createElement("span");
    mainMetricsEl.className = "sd-main-metrics";
    if (mainMetrics.tooltipText) {
      mainMetricsEl.title = mainMetrics.tooltipText;
    }
    if (mainMetrics.elapsedSummaryText) {
      mainElapsedEl = document.createElement("span");
      mainElapsedEl.className = mainMetrics.isRunning
        ? "sd-main-elapsed sd-main-elapsed-running"
        : "sd-main-elapsed sd-main-elapsed-idle";
      mainElapsedEl.textContent = mainMetrics.elapsedSummaryText;
      mainMetricsEl.appendChild(mainElapsedEl);
    }
    if (mainMetrics.tokenText) {
      mainTokensEl = document.createElement("span");
      mainTokensEl.className = "sd-main-tokens";
      mainTokensEl.textContent = mainMetrics.tokenText;
      mainMetricsEl.appendChild(mainTokensEl);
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

  // 原因：仅当存在可被服务端复核的 liveIssues 且提供 onSteer 时渲染手动纠偏按钮，回调读取最新 options 防闭包陈旧；业务背景：CONTRACT-SD001-03 与模块 1.4；影响范围：顶栏按钮。
  if (hasMainSteerBtn && topIssueKey) {
    headerActionsEl.appendChild(
      createSteerButton(document, "sd-steer-btn", hudResolved.steerPending, hudResolved.activeTurnId, () => {
        void getLatestOptions().onSteer?.(topIssueKey);
      }),
    );
  }

  if (hasRefreshBtn) {
    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "sd-refresh-btn";
    refreshBtn.disabled = summaryBusy;
    refreshBtn.textContent = summaryBusy ? "摘要中..." : "刷新摘要";
    refreshBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      event.preventDefault();
      if (refreshBtn.disabled) return;
      void getLatestOptions().onRefreshSummary?.();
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
    getLatestOptions().onToggleCollapse();
  });

  if (hasHudMode) {
    headerActionsEl.appendChild(collapseBtn);
    headerEl.appendChild(headerActionsEl);
  } else {
    headerEl.appendChild(collapseBtn);
  }
  cardEl.appendChild(headerEl);

  // 原因：按方案 A 渲染中段 .sd-hud-section（目标/进度轻标签芯片、Todo 并入进度区、⚖ AI 复核轻徽标、真实阻塞 2 行淡红可展开条），全程包裹 try-catch 降级保护；业务背景：模块 4 与 TC-SD001-12/15；影响范围：.sd-hud-section。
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
        if (statusParts.length > 0) {
          const lineEl = document.createElement("div");
          lineEl.className = "sd-hud-line";
          const lineText = statusParts.join(" · ");
          lineEl.textContent = lineText;
          lineEl.title = lineText;
          hudSectionEl.appendChild(lineEl);
          shouldAppendHud = true;
        }

        // 原因：在主 HUD 中段汇总存在异常的子 Agent 数量与告警总数，便于展开卡片时一眼全局定位；业务背景：TC-SD001-21；影响范围：.sd-hud-section。
        if (alertSummary.subAlertAgentCount > 0) {
          const subSummaryAlertEl = document.createElement("div");
          subSummaryAlertEl.className = "sd-hud-line";
          const alertText = `子 Agent 告警: ${alertSummary.subAlertAgentCount} 个子任务共 ${alertSummary.subAlertCount} 条告警`;
          subSummaryAlertEl.textContent = alertText;
          subSummaryAlertEl.title = alertText;
          hudSectionEl.appendChild(subSummaryAlertEl);
          shouldAppendHud = true;
        }

        const summary = hudResolved.remoteState?.summary ?? null;
        if (summary?.goal) {
          const goalRowEl = document.createElement("div");
          goalRowEl.className = "sd-hud-kv-row";
          const goalTagEl = document.createElement("span");
          goalTagEl.className = "sd-hud-tag sd-hud-tag-goal";
          goalTagEl.textContent = "目标";
          const goalTextEl = document.createElement("span");
          goalTextEl.className = "sd-hud-text";
          goalTextEl.textContent = summary.goal;
          goalTextEl.title = summary.goal;
          goalRowEl.appendChild(goalTagEl);
          goalRowEl.appendChild(goalTextEl);
          hudSectionEl.appendChild(goalRowEl);
          shouldAppendHud = true;
        }

        // 原因：将已完成/进行中进展与 Todo 进度合并至「进度」芯片行，并将「⚖ AI 复核」作为轻徽标+悬停全文辅助文本同区展示；业务背景：模块 4 方案 A 主摘要区层级；影响范围：.sd-hud-section。
        const progressParts: string[] = [];
        if (summary?.progressCurrent) progressParts.push(summary.progressCurrent);
        if (summary?.progressDone) progressParts.push(`已完成 ${summary.progressDone}`);
        if (evalData && evalData.todos.length > 0) {
          const doneCount = evalData.todos.filter(
            (t) => Boolean(t.completed) || t.status === "completed",
          ).length;
          progressParts.push(`Todo ${doneCount}/${evalData.todos.length}`);
        }
        const findings = summary?.reviewFindings ?? [];
        if (progressParts.length > 0 || findings.length > 0) {
          const progressRowEl = document.createElement("div");
          progressRowEl.className = "sd-hud-kv-row";
          if (progressParts.length > 0) {
            const progressTagEl = document.createElement("span");
            progressTagEl.className = "sd-hud-tag sd-hud-tag-progress";
            progressTagEl.textContent = "进度";
            const progressTextEl = document.createElement("span");
            progressTextEl.className = "sd-hud-text sd-hud-text-muted";
            const progressText = progressParts.join(" · ");
            progressTextEl.textContent = progressText;
            progressTextEl.title = progressText;
            progressRowEl.appendChild(progressTagEl);
            progressRowEl.appendChild(progressTextEl);
          }
          if (findings.length > 0) {
            const reviewTagEl = document.createElement("span");
            reviewTagEl.className = "sd-hud-tag sd-hud-tag-review";
            reviewTagEl.textContent = "⚖ AI 复核";
            const findingsEl = document.createElement("span");
            findingsEl.className = "sd-hud-findings";
            const findingsText = findings
              .slice(0, 3)
              .map((f) => `${f.fixed ? "✓" : "!"}${f.issue}`)
              .join("；");
            findingsEl.textContent = findingsText;
            findingsEl.title = findings.map((f) => `${f.fixed ? "✓" : "!"}${f.issue}`).join("；");
            progressRowEl.appendChild(reviewTagEl);
            progressRowEl.appendChild(findingsEl);
          }
          hudSectionEl.appendChild(progressRowEl);
          shouldAppendHud = true;
        }

        // 原因：仅当经过 normalizeBlockedText 清洗后存在真实阻塞时渲染柔和淡红 2 行阻塞条，长文本提供按 parentAgentId 记忆的展开/收起按钮与完整 title；业务背景：模块 3 & 模块 4；影响范围：.sd-hud-blocked。
        if (normalizedMainBlocked) {
          const blockedEl = document.createElement("div");
          blockedEl.className = "sd-hud-blocked";
          blockedEl.title = normalizedMainBlocked;

          const blockedTextEl = document.createElement("div");
          blockedTextEl.className = isBlockedExpanded
            ? "sd-hud-blocked-text is-expanded"
            : "sd-hud-blocked-text";
          blockedTextEl.textContent = `⛔ ${normalizedMainBlocked}`;
          blockedEl.appendChild(blockedTextEl);

          if (normalizedMainBlocked.length >= BLOCKED_EXPAND_THRESHOLD_CHARS) {
            const toggleBtn = document.createElement("button");
            toggleBtn.type = "button";
            toggleBtn.className = "sd-hud-blocked-toggle";
            toggleBtn.textContent = isBlockedExpanded ? "收起" : "展开";
            toggleBtn.addEventListener("click", (event) => {
              event.stopPropagation();
              event.preventDefault();
              const nextExpanded = !getBlockedExpandedState(options.parentAgentId);
              // 原因：收起时删除条目、展开时走有界 LRU 写入，防止 blockedExpandedByParent 长期累积；业务背景：闭合 CR P2-10；影响范围：.sd-hud-blocked-toggle。
              setBlockedExpandedState(options.parentAgentId, nextExpanded);
              blockedTextEl.className = nextExpanded
                ? "sd-hud-blocked-text is-expanded"
                : "sd-hud-blocked-text";
              toggleBtn.textContent = nextExpanded ? "收起" : "展开";
            });
            blockedEl.appendChild(toggleBtn);
          }

          hudSectionEl.appendChild(blockedEl);
          shouldAppendHud = true;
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

  let listEl: DomElement | null = null;
  const rowsById = new Map<string, MountedRowNodes>();
  // 原因：仅当存在子 Agent 时渲染 .sd-list；0 子 Agent 时不渲染 .sd-list 节点；业务背景：TC-SD001-12；影响范围：单卡片布局。
  if (childRenderModels.length > 0) {
    listEl = document.createElement("div");
    listEl.className = "sd-list";

    for (const model of childRenderModels) {
      const childId = model.child.id;
      const rowEl = document.createElement("div");
      rowEl.className = model.rowHighlightClass;
      rowEl.title = model.rowTitleAttr;
      rowEl.addEventListener("click", () => {
        const latestOpts = getLatestOptions();
        const latestChild = latestOpts.subagents.find((s) => s.id === childId) ?? model.child;
        latestOpts.onSelectSubagent(latestChild);
      });

      const rowMainEl = document.createElement("div");
      rowMainEl.className = "sd-row-main";

      const rowTopEl = document.createElement("div");
      rowTopEl.className = "sd-row-top";

      const dotEl = document.createElement("span");
      dotEl.className = model.statusMeta.pulse ? "sd-dot sd-dot-pulse" : "sd-dot";
      dotEl.style.setProperty("background-color", getToneColor(model.statusMeta.tone));
      dotEl.title = model.statusText;
      rowTopEl.appendChild(dotEl);

      const titleEl = document.createElement("span");
      titleEl.className = "sd-title";
      titleEl.textContent = model.title;
      rowTopEl.appendChild(titleEl);

      // 原因：子任务存在告警时在标题与右对齐状态胶囊之间渲染行内告警徽标，高危用 danger 配色、其余用 warning 配色；业务背景：TC-SD001-21 与用户微调 1；影响范围：.sd-row-alert-badge。
      if (model.subHasAlert) {
        const rowAlertEl = document.createElement("span");
        rowAlertEl.className = model.subHasHighAlert
          ? "sd-row-alert-badge sd-row-alert-badge-high"
          : "sd-row-alert-badge";
        rowAlertEl.textContent = model.subAlertText;
        rowAlertEl.title = model.subAlertText;
        rowTopEl.appendChild(rowAlertEl);
      }

      // 原因：按用户明确微调 1 将子行状态胶囊置于 .sd-row-top 最右侧保持右对齐；业务背景：模块 4 微调 1；影响范围：.sd-status。
      const statusEl = document.createElement("span");
      statusEl.className = `sd-status sd-status-${model.statusMeta.tone}`;
      statusEl.textContent = model.statusText;
      rowTopEl.appendChild(statusEl);
      rowMainEl.appendChild(rowTopEl);

      const metaEl = document.createElement("div");
      metaEl.className = "sd-meta";

      const modelGroupEl = document.createElement("span");
      modelGroupEl.className = "sd-model-group";

      // 原因：按用户明确微调 2 省略首段 provider 前缀展示精简模型名，同时在 title 保留完整 provider/model；业务背景：模块 4 微调 2；影响范围：.sd-model。
      const modelEl = document.createElement("span");
      modelEl.className = "sd-model";
      modelEl.textContent = model.compactModelText;
      modelEl.title = model.fullModelText;
      modelGroupEl.appendChild(modelEl);

      if (model.thinkingOption) {
        const thinkingEl = document.createElement("span");
        thinkingEl.className = "sd-thinking";
        thinkingEl.textContent = model.thinkingOption;
        modelGroupEl.appendChild(thinkingEl);
      }

      // 原因：将「摘要生成中...」收敛为 .sd-meta 行内轻量灰标「· 摘要中」，不再独立占第 3 行；业务背景：模块 4 收敛空洞占位；影响范围：.sd-meta。
      if (model.subSummaryRunningInline) {
        const summarizingEl = document.createElement("span");
        summarizingEl.className = "sd-summarizing-tag";
        summarizingEl.textContent = "· 摘要中";
        modelGroupEl.appendChild(summarizingEl);
      }
      metaEl.appendChild(modelGroupEl);

      const tokenItemEls: DomElement[] = [];
      if (model.tokenParts.length > 0) {
        const tokensEl = document.createElement("span");
        tokensEl.className = "sd-tokens";
        for (const part of model.tokenParts) {
          const itemEl = document.createElement("span");
          itemEl.className = "sd-token-item";
          itemEl.textContent = part;
          tokensEl.appendChild(itemEl);
          tokenItemEls.push(itemEl);
        }
        metaEl.appendChild(tokensEl);
      }
      rowMainEl.appendChild(metaEl);

      // 原因：仅当存在经过假阻塞清洗后的真实阻塞或有效进展/复核摘要时渲染第 3 行，并带 title 悬停全文；业务背景：模块 3 & 模块 4；影响范围：.sd-row-summary。
      if (model.subSummaryText) {
        const rowSummaryEl = document.createElement("div");
        rowSummaryEl.className = model.normalizedSubBlocked
          ? "sd-row-summary sd-row-summary-blocked"
          : "sd-row-summary";
        rowSummaryEl.textContent = model.subSummaryText;
        rowSummaryEl.title = model.subSummaryText;
        rowMainEl.appendChild(rowSummaryEl);
      }

      rowEl.appendChild(rowMainEl);

      if (model.canSteerSubagent || model.canArchiveChild) {
        const rowActionsEl = document.createElement("div");
        rowActionsEl.className = "sd-row-actions";

        if (model.canSteerSubagent && model.subTopIssueKey) {
          const issueKeyForChild = model.subTopIssueKey;
          rowActionsEl.appendChild(
            createSteerButton(
              document,
              "sd-row-steer-btn",
              model.subSteerPending,
              model.subActiveTurnId,
              () => {
                const latestOpts = getLatestOptions();
                const latestChild = latestOpts.subagents.find((s) => s.id === childId) ?? model.child;
                void latestOpts.onSteerSubagent?.(latestChild, issueKeyForChild);
              },
            ),
          );
        }

        if (model.canArchiveChild) {
          const archiveBtn = document.createElement("button");
          archiveBtn.type = "button";
          archiveBtn.className = "sd-archive-btn";
          archiveBtn.disabled = model.isArchiving;
          archiveBtn.textContent = model.isArchiving ? "归档中" : "归档";
          archiveBtn.addEventListener("click", (event) => {
            event.stopPropagation();
            event.preventDefault();
            if (archiveBtn.disabled) return;
            archiveBtn.disabled = true;
            archiveBtn.textContent = "归档中";
            const latestOpts = getLatestOptions();
            const latestChild = latestOpts.subagents.find((s) => s.id === childId) ?? model.child;
            void latestOpts.onArchiveSubagent(latestChild);
          });
          rowActionsEl.appendChild(archiveBtn);
        }

        rowEl.appendChild(rowActionsEl);
      }

      rowsById.set(childId, { rowEl, dotEl, statusEl, tokenItemEls });
      listEl.appendChild(rowEl);
    }

    cardEl.appendChild(listEl);

    // 原因：当子 Agent 超过 3 条时在列表底部渲染滑动提示栏，并监听 scroll 动态切换底部提示文案；<=3 条时不渲染；业务背景：模块 4 3 条可视滑动；影响范围：.sd-scroll-footer。
    if (childRenderModels.length > VISIBLE_SUBAGENT_ROWS) {
      const scrollFooterEl = document.createElement("div");
      scrollFooterEl.className = "sd-scroll-footer";
      scrollFooterEl.textContent = formatScrollFooterText(listEl, childRenderModels.length);
      const boundListEl = listEl;
      const totalRows = childRenderModels.length;
      boundListEl.addEventListener("scroll", () => {
        scrollFooterEl.textContent = formatScrollFooterText(boundListEl, totalRows);
      });
      cardEl.appendChild(scrollFooterEl);
    }
  }

  dockEl.replaceChildren(cardEl);

  // 原因：挂载完成后立即计算前 3 条高度 max-height 并恢复重建前的滚动位置；业务背景：模块 1.4 与模块 4；影响范围：.sd-list。
  if (listEl) {
    applyThreeRowListMaxHeight(listEl, childRenderModels.length);
    if (prevScrollTop > 0) {
      listEl.scrollTop = prevScrollTop;
      const scrollFooterEl = cardEl.querySelector(".sd-scroll-footer");
      if (scrollFooterEl) {
        scrollFooterEl.textContent = formatScrollFooterText(listEl, childRenderModels.length);
      }
    }
  }

  const observedComposerCard = bindDockResizeObserver(
    options.parentAgentId,
    dockEl,
    slot.surface,
    slot.next,
    listEl,
    childRenderModels.length,
  );

  mountedCardsByParent.set(options.parentAgentId, {
    structureKey,
    cardEl,
    mainMetricsEl,
    mainElapsedEl,
    mainTokensEl,
    listEl,
    rowsById,
    observedSurface: slot.surface,
    observedComposer: slot.next,
    observedComposerCard,
    latestOptions: options,
  });
}

// 原因：导出语义化别名并保留原有 syncSubagentDock / unmountSubagentDock 兼容旧单测与调用方；业务背景：插件重命名为 session-dock；影响范围：web.ts 导出接口。
export { syncSubagentDock as syncSessionDock, unmountSubagentDock as unmountSessionDock };
