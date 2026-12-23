import { Platform } from "react-native";

const NAV_SELECTOR = '[data-testid="sidebar-nav-scroll"]';
const DIVIDER_SELECTOR = '[data-testid="sidebar-nav-separator"]';
const RAIL_SELECTOR = '[data-testid="global-nav-icon-rail"]';
const RESIZE_HANDLE_SELECTOR = '[data-testid="left-sidebar-resize-handle"]';
const HEADER_SELECTOR = '[data-testid="composer-dock-header"]';
const MENU_BUTTON_SELECTOR = '[data-testid="menu-button"]';

/** 与 host-nav-collapse.ts 共享唯一 style 节点与 html 属性，彻底消除双 <style> 互盖冲突。 */
export const UNIFIED_HOST_NAV_STYLE_ID = "paseo-multi-repo-host-nav-collapse-style";
export const UNIFIED_HOST_NAV_HIDDEN_ATTR = "data-paseo-multi-repo-host-nav-collapsed";
/** V4：宿主侧栏定宽外壳容器属性（rail-only=40px 收窄释放右侧 100%；expanded=+40px 温和补偿保全工作台净宽）。 */
export const SIDEBAR_SHELL_MODE_ATTR = "data-paseo-multi-repo-sidebar-shell";
/** V5：rail-only 模式下动态视觉隐藏的宿主侧栏同级顶栏/底栏区块属性（退出或卸载时 100% 清除恢复）。 */
export const RAIL_HIDDEN_ATTR = "data-paseo-multi-repo-rail-hidden";
/** macOS Electron 非全屏态标记：原生红黄绿窗口按钮可见，需要为 40px 竖栏与右侧顶栏补齐双向避让。 */
export const MAC_TRAFFIC_LIGHTS_ATTR = "data-paseo-multi-repo-mac-traffic-lights";
/** rail-only 模式下紧邻 40px 竖栏、被 macOS 交通灯横向跨界遮挡的右侧主区顶栏标记（退出或卸载时 100% 清除恢复）。 */
export const RAIL_HEADER_INSET_ATTR = "data-paseo-multi-repo-rail-header-inset";
/** 动态横向避让补差 CSS 变量（按实测 rect.left 计算 max(0, 78 - rect.left)，默认 38px）。 */
export const RAIL_HEADER_LEFT_INSET_VAR = "--paseo-mr-header-left-inset";
export const SIDEBAR_BASE_WIDTH_VAR = "--paseo-mr-base-w";
export const GLOBAL_NAV_RAIL_WIDTH = 40;
/** 对齐 Paseo Desktop 原生 macOS 交通灯安全占位（x=16..68 安全宽 78px，顶栏高 45px，水平内边距 12px）。 */
export const MAC_TRAFFIC_LIGHT_SAFE_WIDTH = 78;
export const MAC_TRAFFIC_LIGHT_SAFE_HEIGHT = 45;
export const HOST_HEADER_HORIZONTAL_PADDING = 12;
/** 浮于窗口左上角的宿主侧栏开关按钮（WindowSidebarMenuToggle / menu-button）与后续标题间的标准间距。 */
export const FLOATING_MENU_BUTTON_GAP = 8;
/** rail-only 模式下 40px 竖栏顶部避让（45px 交通灯顶栏 + 8px 竖栏原生上边距，展开/收起切换零跳动）。 */
export const MAC_RAIL_TOP_INSET = MAC_TRAFFIC_LIGHT_SAFE_HEIGHT + 8;
/** rail-only 模式下右侧主区顶栏默认横向补差（无浮窗开关时 78 - 40 = 38px；有浮窗开关时按实测 menu-button.right + 8 动态计算）。 */
export const MAC_RAIL_HEADER_LEFT_COMPENSATION = MAC_TRAFFIC_LIGHT_SAFE_WIDTH - GLOBAL_NAV_RAIL_WIDTH;

const LEGACY_RAIL_STYLE_ID = "paseo-multi-repo-host-nav-rail-style";
const LEGACY_RAIL_ATTR = "data-paseo-multi-repo-nav-rail";

export type SidebarShellMode = "off" | "expanded" | "rail-only" | "native-expanded";

/**
 * 视觉隐藏但保持 DOM 活跃可交互的 CSS 规则（严禁使用 display: none !important，
 * 避免 RNW/React 隐藏节点点击失效或卸载）。
 */
export const VISUAL_HIDE_HOST_NAV_DECLARATIONS =
  "position: fixed !important; left: -9999px !important; top: 0 !important; width: 1px !important; height: 1px !important; opacity: 0 !important; overflow: hidden !important; pointer-events: none !important; margin: 0 !important; padding: 0 !important; border: 0 !important;";

const NOT_HOST_COLLAPSED =
  ':not([style*="width: 0px"]):not([style*="width:0px"]):not([style*="display: none"]):not([style*="display:none"]):not([aria-hidden="true"])'; // 仅作为外壳选择器排除条件，非注入隐藏声明

export const UNIFIED_HOST_NAV_HIDE_RULE = [
  `html[${UNIFIED_HOST_NAV_HIDDEN_ATTR}="true"] ${NAV_SELECTOR}, html[${UNIFIED_HOST_NAV_HIDDEN_ATTR}="true"] ${NAV_SELECTOR} + ${DIVIDER_SELECTOR} { ${VISUAL_HIDE_HOST_NAV_DECLARATIONS} }`,
  `[${SIDEBAR_SHELL_MODE_ATTR}="rail-only"]${NOT_HOST_COLLAPSED} { width: ${GLOBAL_NAV_RAIL_WIDTH}px !important; min-width: ${GLOBAL_NAV_RAIL_WIDTH}px !important; max-width: ${GLOBAL_NAV_RAIL_WIDTH}px !important; flex-basis: ${GLOBAL_NAV_RAIL_WIDTH}px !important; overflow: hidden !important; }`,
  `[${RAIL_HIDDEN_ATTR}="true"] { ${VISUAL_HIDE_HOST_NAV_DECLARATIONS} }`,
  `html[${MAC_TRAFFIC_LIGHTS_ATTR}="true"] [${SIDEBAR_SHELL_MODE_ATTR}="rail-only"]${NOT_HOST_COLLAPSED} ${RAIL_SELECTOR} { padding-top: ${MAC_RAIL_TOP_INSET}px !important; }`,
  `html[${MAC_TRAFFIC_LIGHTS_ATTR}="true"] [${RAIL_HEADER_INSET_ATTR}="true"] > div > div > div:last-child > div:first-child { padding-left: var(${RAIL_HEADER_LEFT_INSET_VAR}, ${MAC_RAIL_HEADER_LEFT_COMPENSATION}px) !important; }`,
  `[${SIDEBAR_SHELL_MODE_ATTR}="expanded"]${NOT_HOST_COLLAPSED} { min-width: calc(var(${SIDEBAR_BASE_WIDTH_VAR}, 319px) + ${GLOBAL_NAV_RAIL_WIDTH}px) !important; }`,
].join("\n");

/** 最左侧全局模块竖栏中屏蔽的冗余宿主条目（已由本插件工作台统一承载，避免重复展示）。 */
const EXCLUDED_NAV_LABELS = new Set<string>([
  "新建工作区",
  "AI 建区",
  "个人助手",
  "总控调度台",
  "机器人",
  "bots",
  "设置",
  "添加",
]);

export interface GlobalNavRailItem {
  readonly id: string;
  readonly testId: string | null;
  readonly label: string;
  readonly badge: string | null;
  readonly active: boolean;
  /** Paseo 白名单 Lucide 图标名（严禁返回 Circle）。 */
  readonly icon: string;
  readonly triggerClick: () => void;
}

export interface RailDomStyleLike {
  readonly width?: string;
  readonly display?: string;
  getPropertyValue?(name: string): string;
  setProperty?(name: string, value: string): void;
  removeProperty?(name: string): void;
}

export interface RailDomElement {
  readonly tagName?: string;
  readonly textContent?: string | null;
  readonly parentElement?: RailDomElement | null;
  readonly previousElementSibling?: RailDomElement | null;
  readonly nextElementSibling?: RailDomElement | null;
  readonly firstElementChild?: RailDomElement | null;
  readonly children?: ArrayLike<RailDomElement>;
  readonly style?: RailDomStyleLike | null;
  readonly offsetWidth?: number;
  getAttribute?(name: string): string | null;
  setAttribute?(name: string, value: string): void;
  removeAttribute?(name: string): void;
  getBoundingClientRect?(): {
    readonly width: number;
    readonly height: number;
    readonly top?: number;
    readonly left?: number;
    readonly right?: number;
  };
  closest?(selector: string): RailDomElement | null;
  contains?(other: RailDomElement): boolean;
  querySelector?(selector: string): RailDomElement | null;
  querySelectorAll?(selector: string): ArrayLike<RailDomElement>;
  click?(): void;
}

interface RailStyleElement {
  id: string;
  textContent: string;
  remove(): void;
}

interface RailHistoryLike {
  pushState?: (...args: unknown[]) => unknown;
  replaceState?: (...args: unknown[]) => unknown;
}

export type RailTimerHandle = ReturnType<typeof setTimeout> | number;

export interface RailMutationRecordLike {
  readonly type?: string;
  readonly attributeName?: string | null;
  readonly target?: unknown;
}

export interface PaseoDesktopWindowLike {
  isFullscreen?(): Promise<boolean> | boolean;
  onResized?(listener: () => void): Promise<(() => void) | void> | (() => void) | void;
}

export interface PaseoDesktopHostLike {
  readonly windowChromeMode?: string | null;
  readonly platform?: string | null;
  readonly window?: {
    getCurrentWindow?(): PaseoDesktopWindowLike | null | undefined;
  } | null;
}

export interface RailWindowLike {
  readonly location?: { readonly pathname?: string };
  readonly history?: RailHistoryLike;
  readonly paseoDesktop?: PaseoDesktopHostLike | null;
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
  requestAnimationFrame?(callback: () => void): number;
  cancelAnimationFrame?(handle: number): void;
  setTimeout?(callback: () => void, delayMs: number): RailTimerHandle;
  clearTimeout?(handle: RailTimerHandle): void;
  readonly MutationObserver?: new (
    callback: (records?: readonly RailMutationRecordLike[]) => void,
  ) => {
    observe(
      target: unknown,
      options: {
        childList: boolean;
        subtree: boolean;
        attributes?: boolean;
        attributeFilter?: string[];
      },
    ): void;
    disconnect(): void;
    takeRecords?(): unknown[];
  };
}

export interface RailDocumentLike {
  readonly documentElement: {
    getAttribute?(name: string): string | null;
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
  };
  readonly head: { appendChild(style: RailStyleElement): void } | null;
  readonly body: {
    querySelector(selector: string): RailDomElement | null;
    querySelectorAll?(selector: string): ArrayLike<RailDomElement>;
  } | null;
  readonly defaultView?: RailWindowLike | null;
  getElementById(id: string): RailStyleElement | null;
  createElement(tag: "style"): RailStyleElement;
}

declare const document: RailDocumentLike | undefined;

/**
 * 判断当前运行环境是否为 macOS Paseo Electron 桌面原生交通灯模式（与宿主 windowChromeMode 契约一致）：
 * - Chrome/Safari Web 浏览器无 `window.paseoDesktop`，返回 false；
 * - Windows/Linux Electron 为 `custom-windows`/`custom-linux`，返回 false；
 * - 仅 macOS Electron (`native-mac` 或无 mode 时的 `darwin`) 返回 true。
 */
export function detectNativeMacDesktop(win: RailWindowLike | null | undefined): boolean {
  const host = win?.paseoDesktop;
  if (!host || typeof host !== "object") return false;
  if (typeof host.windowChromeMode === "string" && host.windowChromeMode.length > 0) {
    return host.windowChromeMode === "native-mac";
  }
  return host.platform?.toLowerCase() === "darwin";
}

/**
 * 剥离 `plugin-sidebar-<pluginId>-` 前缀，返回末段路由标识，
 * 防止 `plugin-sidebar-agent-observatory-archives` / `schedule-runs` 被前缀 `observatory` 误判。
 */
export function extractTestIdTail(testId?: string | null): string {
  if (!testId) return "";
  const lower = testId.trim().toLowerCase();
  const knownPrefixes = [
    "plugin-sidebar-agent-observatory-",
    "plugin-sidebar-paseo-control-center-",
    "plugin-sidebar-paseo-multi-repo-",
    "plugin-sidebar-melos-hub-",
    "plugin-sidebar-genui-local-",
    "plugin-sidebar-paseo-bots-",
    "plugin-sidebar-personal-assistants-",
  ];
  for (const prefix of knownPrefixes) {
    if (lower.startsWith(prefix)) {
      return lower.slice(prefix.length);
    }
  }
  if (lower.startsWith("plugin-sidebar-")) {
    const rest = lower.slice("plugin-sidebar-".length);
    const lastDash = rest.lastIndexOf("-");
    if (lastDash > 0) return rest.slice(lastDash + 1);
    return rest;
  }
  return lower;
}

/**
 * 将宿主全局模块名称映射为稳定的白名单 Lucide 图标：
 * 1) 优先匹配 label 语义（彻底解决同插件多入口被 testId 前缀误判为相同图标）；
 * 2) 次选匹配去前缀后的 testId 末段；
 * 3) 默认兜底严禁返回 "Circle"，统一返回 "Compass"。
 */
export function resolveGlobalNavIcon(label: string, testId?: string | null): string {
  const lbl = label.trim().toLowerCase();
  // 1. 优先匹配 label 语义
  if (lbl.includes("归档") || lbl.includes("archive")) return "Archive";
  if (lbl.includes("定时") || lbl.includes("schedule")) return "Clock";
  if (lbl.includes("观测") || lbl.includes("observatory")) return "Eye";
  if (lbl.includes("control center") || lbl.includes("控制") || lbl.includes("pcc")) {
    return "SlidersHorizontal";
  }
  if (lbl.includes("work hub") || lbl.includes("melos")) return "Briefcase";
  if (lbl.includes("gen-ui") || lbl.includes("genui") || lbl.includes("gallery")) {
    return "Sparkles";
  }
  if (lbl.includes("skill") || lbl.includes("插件") || lbl.includes("plugin")) return "Puzzle";
  if (lbl.includes("setting") || lbl.includes("设置")) return "Settings";
  if (lbl.includes("workspace") || lbl.includes("工作区") || lbl.includes("多仓")) return "Layers";

  // 2. 次选匹配去掉 plugin-sidebar-<pluginId>- 前缀后的 testId 末段
  const tail = extractTestIdTail(testId);
  if (tail) {
    if (tail.includes("archive")) return "Archive";
    if (tail.includes("schedule")) return "Clock";
    if (tail === "observatory" || /(?:^|-)observatory$/.test(tail)) return "Eye";
    if (tail.includes("control") || tail.includes("pcc")) return "SlidersHorizontal";
    if (tail.includes("work-hub") || tail.includes("melos") || tail.includes("hub")) {
      return "Briefcase";
    }
    if (tail.includes("gen-ui") || tail.includes("genui") || tail.includes("gallery")) {
      return "Sparkles";
    }
    if (tail.includes("skill") || tail.includes("plugin")) return "Puzzle";
    if (tail.includes("setting")) return "Settings";
    if (tail.includes("workspace")) return "Layers";
  }

  // 3. 兜底绝不返回 Circle
  return "Compass";
}

function extractLabelAndBadge(el: RailDomElement): { label: string; badge: string | null } {
  const aria = el.getAttribute?.("aria-label")?.trim() ?? "";
  const rawText = (el.textContent ?? "").replace(/\s+/g, " ").trim();
  // 若文本为 "Agent 观测台 2" 形式，提取名称与尾部数字角标
  const badgeMatch = /^(.*?)\s+(\d{1,3}\+?)$/.exec(rawText);
  if (badgeMatch && badgeMatch[1]?.trim()) {
    return {
      label: aria || badgeMatch[1].trim(),
      badge: badgeMatch[2] ?? null,
    };
  }
  // 若 aria-label 承载名称而 textContent 仅是纯数字未读数（如 "2"）
  if (aria && /^\d{1,3}\+?$/.test(rawText)) {
    return { label: aria, badge: rawText };
  }
  const source = aria || rawText;
  if (!source) return { label: "", badge: null };
  return { label: source, badge: null };
}

function isNavElementActive(el: RailDomElement, testId: string | null, pathname?: string | null): boolean {
  if (el.getAttribute?.("aria-current") === "page") return true;
  if (el.getAttribute?.("aria-selected") === "true") return true;
  if (el.getAttribute?.("data-active") === "true") return true;
  if (pathname && testId && testId.startsWith("plugin-sidebar-")) {
    const cleanPath = pathname.toLowerCase();
    // 匹配 /plugin/<pluginId>/surface/<surfaceId> 路由
    const surfaceMatch = /\/plugin\/([^/]+)\/surface\/([^/?#]+)/.exec(cleanPath);
    if (surfaceMatch) {
      const pluginId = surfaceMatch[1]!;
      const surfaceId = surfaceMatch[2]!;
      if (testId.toLowerCase() === `plugin-sidebar-${pluginId}-${surfaceId}`) {
        return true;
      }
    }
  }
  return false;
}

/** 判断当前浏览器 pathname 是否停留在第三方插件全屏页（排除本插件自身 screen 如 bot-config / create-multi-repo）。 */
export function isExternalPluginPathname(pathname?: string | null): boolean {
  if (!pathname) return false;
  const match = /\/plugin\/([^/]+)\/surface\//.exec(pathname.toLowerCase());
  if (!match) return false;
  return match[1] !== "paseo-multi-repo";
}

function shouldExcludeHostNavEntry(el: RailDomElement, testId: string | null, label: string): boolean {
  // 跳过 personal-assistants 侧栏网格及其内部按钮
  if (el.closest?.('[data-testid="paseo-bots-grid"]')) return true;
  const lowerTestId = (testId ?? "").toLowerCase();
  // 明确排除第三方 paseo-bots 插件入口与本插件自注册的双建区头部入口
  if (
    lowerTestId.includes("paseo-bots") ||
    testId === "plugin-sidebar-paseo-multi-repo-new-multi-repo-workspace" ||
    testId === "plugin-sidebar-paseo-multi-repo-ai-create-multi-repo-workspace"
  ) {
    return true;
  }
  const lowerLabel = label.trim().toLowerCase();
  if (!lowerLabel || label.length > 40) return true;
  if (EXCLUDED_NAV_LABELS.has(label) || EXCLUDED_NAV_LABELS.has(lowerLabel)) return true;
  // 排除个人助手内部动作按钮
  if (label.includes("· 设置") || label.includes("添加")) return true;
  return false;
}

const INTERACTIVE_NAV_SELECTOR = 'button, [role="button"], a[href], [role="link"]';

/** 在点击当下实时重查活 DOM 节点，避免调用可能已脱离 DOM 的旧闭包引用。 */
function findLiveHostNavElement(
  doc: RailDocumentLike | undefined,
  testId: string | null,
  label: string,
): RailDomElement | null {
  const navEl = doc?.body?.querySelector(NAV_SELECTOR) ?? null;
  if (!navEl?.querySelectorAll) return null;
  const candidates = Array.from(navEl.querySelectorAll(INTERACTIVE_NAV_SELECTOR));
  if (testId) {
    const exact = candidates.find((node) => node.getAttribute?.("data-testid") === testId);
    if (exact) return exact;
  }
  for (const node of candidates) {
    const info = extractLabelAndBadge(node);
    if (info.label === label) return node;
  }
  return null;
}

function isNestedInsideAnyButton(
  el: RailDomElement,
  allButtons: readonly RailDomElement[],
  allButtonSet: ReadonlySet<RailDomElement>,
): boolean {
  // 1. 通过真实 DOM contains 跳过任何其祖先已在 rawButtons 内的嵌套子元素（根治重复 Eye Bug）
  for (const candidate of allButtons) {
    if (candidate !== el && typeof candidate.contains === "function" && candidate.contains(el)) {
      return true;
    }
  }
  // 2. 兼容轻量 DOM 替身：沿 parentElement 链路检查是否嵌套在 rawButtons 任一祖先内
  let cursor = el.parentElement ?? null;
  while (cursor) {
    if (allButtonSet.has(cursor)) return true;
    cursor = cursor.parentElement ?? null;
  }
  if (el.parentElement?.closest?.(INTERACTIVE_NAV_SELECTOR)) {
    return true;
  }
  return false;
}

const PURE_BADGE_TEXT_RE = /^\d{1,4}\+?$/;

function getNormalizedText(el: RailDomElement): string {
  return (el.textContent ?? "").replace(/\s+/g, " ").trim();
}

function isTrailingBadgeCandidate(el: RailDomElement, testId: string | null): boolean {
  // 真实独立模块按钮一般带 plugin-sidebar-* testId，且文本非纯数字；trailing 计数按钮仅显示数字角标
  if (testId && testId.startsWith("plugin-sidebar-")) return false;
  return PURE_BADGE_TEXT_RE.test(getNormalizedText(el));
}

function isDescendantWithin(
  node: RailDomElement,
  ancestor: RailDomElement,
  stopAt: RailDomElement,
): boolean {
  if (node === ancestor) return true;
  if (typeof ancestor.contains === "function" && ancestor.contains(node)) {
    return true;
  }
  let cursor = node.parentElement ?? null;
  let hops = 0;
  while (cursor && cursor !== stopAt && hops < 12) {
    if (cursor === ancestor) return true;
    cursor = cursor.parentElement ?? null;
    hops += 1;
  }
  return false;
}

function findDirectChildBranch(
  node: RailDomElement,
  ancestor: RailDomElement,
  stopAt: RailDomElement,
): RailDomElement | null {
  if (node === ancestor) return null;
  let cursor: RailDomElement | null = node;
  let hops = 0;
  while (cursor && cursor !== stopAt && hops < 12) {
    if (cursor.parentElement === ancestor) return cursor;
    cursor = cursor.parentElement ?? null;
    hops += 1;
  }
  const children = getElementChildren(ancestor);
  for (const child of children) {
    if (child === node || isDescendantWithin(node, child, stopAt)) return child;
  }
  return null;
}

function isThinTrailingWrapper(
  wrapper: RailDomElement,
  trailingBtn: RailDomElement,
  badgeText: string,
  navEl: RailDomElement,
): boolean {
  // 仅允许单层直接包裹 trailingBtn 的薄容器（拒绝多层行容器嵌套）
  if (trailingBtn.parentElement !== wrapper) {
    const children = getElementChildren(wrapper);
    if (trailingBtn.parentElement !== undefined || children.length !== 1 || children[0] !== trailingBtn) {
      return false;
    }
  }
  const children = getElementChildren(wrapper);
  if (children.length > 0 && children.some((child) => child !== trailingBtn)) {
    return false;
  }
  // 若包装层含其他独立文本/非数字内容，直接拒绝配对；轻量替身 textContent 为空则放行
  const wrapText = getNormalizedText(wrapper);
  if (wrapText.length > 0 && wrapText !== badgeText) {
    return false;
  }
  return isDescendantWithin(trailingBtn, wrapper, navEl);
}

/**
 * 识别同一 SidebarRow 行容器内与主导航按钮平级的 trailing 数字角标按钮（如 agent-observatory 的「需要处理 N 个，查看是谁」）：
 * - 严格限制在 `navEl` 内部向上最多 3 层，绝不跨到整列表根容器；
 * - 必须确认 primary 与 trailing 同属最近的同一行容器：仅允许 ① `row -> [primaryBtn, trailingBtn]`、
 *   ② `row -> [primaryBtn, trailingWrap(trailingBtn)]`，严禁跨独立行容器（primaryBranch !== primary）误吞角标。
 */
function pairTrailingBadgeButtons(
  topLevelButtons: readonly RailDomElement[],
  navEl: RailDomElement,
): {
  readonly consumed: Set<RailDomElement>;
  readonly mergedBadgeByPrimary: Map<RailDomElement, string>;
} {
  const consumed = new Set<RailDomElement>();
  const mergedBadgeByPrimary = new Map<RailDomElement, string>();
  const testIdByBtn = new Map<RailDomElement, string | null>();
  const trailingFlagByBtn = new Map<RailDomElement, boolean>();

  for (const btn of topLevelButtons) {
    const tid = btn.getAttribute?.("data-testid") ?? null;
    testIdByBtn.set(btn, tid);
    trailingFlagByBtn.set(btn, isTrailingBadgeCandidate(btn, tid));
  }

  for (const btn of topLevelButtons) {
    if (!trailingFlagByBtn.get(btn)) continue;
    const badgeText = getNormalizedText(btn);
    let ancestor = btn.parentElement ?? null;
    let hops = 0;
    while (ancestor && ancestor !== navEl && hops < 3) {
      const primaryCandidates = topLevelButtons.filter(
        (other) =>
          other !== btn &&
          !trailingFlagByBtn.get(other) &&
          isDescendantWithin(other, ancestor!, navEl),
      );
      if (primaryCandidates.length === 1) {
        const primaryBtn = primaryCandidates[0]!;
        const primaryBranch = findDirectChildBranch(primaryBtn, ancestor, navEl);
        const trailingBranch = findDirectChildBranch(btn, ancestor, navEl);
        const validSameRow =
          Boolean(primaryBranch) &&
          Boolean(trailingBranch) &&
          primaryBranch !== trailingBranch &&
          // 严禁两个独立行容器之间跨行配对（primaryBranch !== primaryBtn && trailingBranch !== btn），
          // 且 primary 必须是当前行容器直属主按钮，trailing 为直属按钮或单层纯数字薄包装
          primaryBranch === primaryBtn &&
          (trailingBranch === btn || isThinTrailingWrapper(trailingBranch!, btn, badgeText, navEl));
        if (!validSameRow) {
          break;
        }
        consumed.add(btn);
        if (!mergedBadgeByPrimary.has(primaryBtn)) {
          mergedBadgeByPrimary.set(primaryBtn, badgeText);
        }
        break;
      }
      if (primaryCandidates.length > 1) {
        // 已触及多行分组/列表容器，立刻停止上探避免跨行误吞角标
        break;
      }
      ancestor = ancestor.parentElement ?? null;
      hops += 1;
    }
  }

  return { consumed, mergedBadgeByPrimary };
}

/**
 * 扫描宿主 `[data-testid="sidebar-nav-scroll"]` 提取真实全局模块条目：
 * - 跳过任何其祖先已在 `rawButtons` 内的嵌套子元素（根治嵌套按钮导致的重复 Eye Bug）；
 * - 合并同一 SidebarRow 内平级的 trailing 数字角标按钮至主模块（消除多余 Compass 幽灵图标）；
 * - 按 `testId` 及归一化基准标题去重，若同一标题先后出现无角标与带角标两条则合并保留带角标的唯一一条；
 * - 剔除冗余宿主入口（含第三方 paseo-bots「机器人」/personal-assistants 网格/本插件建区项/设置/添加）。
 */
export function scanHostGlobalNavItems(
  navEl: RailDomElement | null,
  options?: {
    readonly doc?: RailDocumentLike;
    readonly pathname?: string | null;
  },
): GlobalNavRailItem[] {
  if (!navEl?.querySelectorAll) return [];
  const rawButtons = Array.from(navEl.querySelectorAll(INTERACTIVE_NAV_SELECTOR));
  const rawButtonSet = new Set<RailDomElement>(rawButtons);
  const topLevelButtons = rawButtons.filter(
    (el) => !isNestedInsideAnyButton(el, rawButtons, rawButtonSet),
  );
  const { consumed, mergedBadgeByPrimary } = pairTrailingBadgeButtons(topLevelButtons, navEl);
  const items: GlobalNavRailItem[] = [];
  const indexByTestId = new Map<string, number>();
  const indexByBaseTitle = new Map<string, number>();
  const pathname = options?.pathname ?? options?.doc?.defaultView?.location?.pathname ?? null;

  for (let i = 0; i < topLevelButtons.length; i += 1) {
    const el = topLevelButtons[i]!;
    if (consumed.has(el)) continue;
    const testId = el.getAttribute?.("data-testid") ?? null;
    const extracted = extractLabelAndBadge(el);
    const label = extracted.label;
    const badge = extracted.badge ?? mergedBadgeByPrimary.get(el) ?? null;
    if (shouldExcludeHostNavEntry(el, testId, label)) continue;

    const baseTitleKey = label.trim().toLowerCase();
    const existingIdx =
      (testId ? indexByTestId.get(testId) : undefined) ?? indexByBaseTitle.get(baseTitleKey);

    const nextItem: GlobalNavRailItem = {
      id: testId || `host-nav-${i}-${label}`,
      testId,
      label,
      badge,
      active: isNavElementActive(el, testId, pathname),
      icon: resolveGlobalNavIcon(label, testId),
      triggerClick: () => {
        try {
          const liveEl = findLiveHostNavElement(options?.doc, testId, label) ?? el;
          liveEl.click?.();
        } catch {
          // 忽略 DOM 重渲染瞬间的偶发点击异常
        }
      },
    };

    if (existingIdx !== undefined) {
      const prev = items[existingIdx]!;
      // 同基准标题/同 testId 重复出现时，若新条目带角标而旧条目无角标则替换为带角标条目
      if (!prev.badge && nextItem.badge) {
        items[existingIdx] = nextItem;
        if (testId) indexByTestId.set(testId, existingIdx);
        indexByBaseTitle.set(baseTitleKey, existingIdx);
      } else if (nextItem.active && !prev.active) {
        items[existingIdx] = { ...prev, active: true };
      }
      continue;
    }

    const idx = items.length;
    items.push(nextItem);
    if (testId) indexByTestId.set(testId, idx);
    indexByBaseTitle.set(baseTitleKey, idx);
  }
  return items;
}

function readElementWidth(el: RailDomElement): number | null {
  if (typeof el.getBoundingClientRect === "function") {
    const rect = el.getBoundingClientRect();
    if (typeof rect?.width === "number" && Number.isFinite(rect.width)) {
      return rect.width;
    }
  }
  if (typeof el.offsetWidth === "number" && Number.isFinite(el.offsetWidth)) {
    return el.offsetWidth;
  }
  const inlineW = el.style?.width;
  if (typeof inlineW === "string") {
    const m = /^(\d+(?:\.\d+)?)px$/.exec(inlineW.trim());
    if (m) return Number(m[1]);
  }
  return null;
}

function isCollapsedByHost(el: RailDomElement): boolean {
  if (el.getAttribute?.("aria-hidden") === "true") return true;
  const display = el.style?.display?.trim().toLowerCase();
  if (display === "none") return true;
  const inlineW = el.style?.width?.trim().toLowerCase();
  if (inlineW === "0" || inlineW === "0px") return true;
  const width = readElementWidth(el);
  // 宿主 menu-button 收起时容器宽度为 0（注意勿将自身 40px rail-only 误判为宿主收起）
  if (width !== null && width <= 1) return true;
  return false;
}

function elementContainsAnchor(container: RailDomElement, railEl: RailDomElement | null, navEl: RailDomElement | null): boolean {
  if (typeof container.contains === "function") {
    if (railEl && container.contains(railEl)) return true;
    if (navEl && container.contains(navEl)) return true;
  }
  if (typeof container.querySelector === "function") {
    if (container.querySelector(RAIL_SELECTOR) || container.querySelector(NAV_SELECTOR)) return true;
  }
  return false;
}

/**
 * 定位宿主左侧定宽侧栏容器：
 * 1) 优先通过 `[data-testid="left-sidebar-resize-handle"]` 的父容器或其前邻兄弟定位；
 * 2) 降级从 `[data-testid="global-nav-icon-rail"]` 或 `[data-testid="sidebar-nav-scroll"]` 向上查找首个明确承载侧栏定宽的宿主祖先。
 */
export function findHostSidebarShellElement(doc: RailDocumentLike): RailDomElement | null {
  const body = doc.body;
  if (!body) return null;
  const railEl = body.querySelector(RAIL_SELECTOR);
  const navEl = body.querySelector(NAV_SELECTOR);
  const handleEl = body.querySelector(RESIZE_HANDLE_SELECTOR);

  if (handleEl) {
    const prevSib = handleEl.previousElementSibling ?? null;
    if (prevSib && elementContainsAnchor(prevSib, railEl, navEl)) {
      const w = readElementWidth(prevSib);
      if (w === null || w < 700) return prevSib;
    }
    const parent = handleEl.parentElement ?? null;
    if (parent && elementContainsAnchor(parent, railEl, navEl)) {
      const w = readElementWidth(parent);
      if (w === null || w < 700) return parent;
    }
  }

  let cursor = (railEl ?? navEl)?.parentElement ?? null;
  let fallbackCandidate: RailDomElement | null = null;
  let hops = 0;
  while (cursor && hops < 12) {
    hops += 1;
    const inlineW = cursor.style?.width?.trim() ?? "";
    const width = readElementWidth(cursor);
    const hasExplicitPxWidth = /^\d+(?:\.\d+)?px$/.test(inlineW);
    if (hasExplicitPxWidth && (width === null || width <= 600)) {
      return cursor;
    }
    if (width !== null && width >= 36 && width <= 560) {
      const parentW = cursor.parentElement ? readElementWidth(cursor.parentElement) : null;
      if (parentW !== null && parentW > width + 180) {
        return cursor;
      }
      fallbackCandidate = cursor;
    }
    cursor = cursor.parentElement ?? null;
  }
  return fallbackCandidate;
}

function getElementChildren(parent: RailDomElement): RailDomElement[] {
  if (parent.children !== undefined) {
    return Array.from(parent.children);
  }
  const result: RailDomElement[] = [];
  let child = parent.firstElementChild ?? null;
  let guard = 0;
  while (child && guard < 100) {
    result.push(child);
    child = child.nextElementSibling ?? null;
    guard += 1;
  }
  return result;
}

function isElementInsideShell(node: RailDomElement, shellEl: RailDomElement): boolean {
  let cursor: RailDomElement | null = node;
  let hops = 0;
  while (cursor && hops < 24) {
    if (cursor === shellEl) return true;
    cursor = cursor.parentElement ?? null;
    hops += 1;
  }
  return typeof shellEl.contains === "function" ? shellEl.contains(node) : false;
}

/**
 * 收集 `rail-only` 模式下宿主侧栏外壳内所有不属于 `GlobalNavRail` 分支的同级顶栏/底栏区块。
 * 沿 `railEl -> shellEl` 逐层隐藏兄弟节点（绝不触碰 railEl 分支本身及 STYLE/SCRIPT 节点）。
 */
function collectRailOnlyHiddenTargets(
  shellEl: RailDomElement,
  railEl: RailDomElement | null,
): Set<RailDomElement> {
  const targets = new Set<RailDomElement>();
  if (!railEl || !isElementInsideShell(railEl, shellEl)) return targets;

  let cursor: RailDomElement | null = railEl;
  let hops = 0;
  while (cursor && cursor !== shellEl && hops < 24) {
    const parent: RailDomElement | null = cursor.parentElement ?? null;
    if (!parent) break;
    for (const sib of getElementChildren(parent)) {
      if (sib === cursor) continue;
      const tag = typeof sib.tagName === "string" ? sib.tagName.toUpperCase() : "";
      if (tag === "STYLE" || tag === "SCRIPT") continue;
      if (sib.getAttribute?.("data-testid") === "global-nav-icon-rail") continue;
      if (typeof sib.contains === "function" && sib.contains(railEl)) continue;
      targets.add(sib);
    }
    cursor = parent;
    hops += 1;
  }
  return targets;
}

function ensureUnifiedHideStyle(doc: RailDocumentLike): void {
  // 清理历史遗留的独立 rail style 与属性，确保全文档仅有一份可控开关
  doc.getElementById(LEGACY_RAIL_STYLE_ID)?.remove();
  doc.documentElement.removeAttribute(LEGACY_RAIL_ATTR);

  const existing = doc.getElementById(UNIFIED_HOST_NAV_STYLE_ID);
  const style = existing ?? doc.createElement("style");
  if (style.textContent !== UNIFIED_HOST_NAV_HIDE_RULE) {
    style.textContent = UNIFIED_HOST_NAV_HIDE_RULE;
  }
  if (!existing) {
    style.id = UNIFIED_HOST_NAV_STYLE_ID;
    doc.head?.appendChild(style);
  }
}

/**
 * 探测 Paseo 桌面端挂在窗口根节点左上角的浮动侧栏切换按钮（WindowSidebarMenuToggle / `[data-testid="menu-button"]`）右边界。
 * 在 macOS 非全屏态下，该按钮浮在红黄绿交通灯右侧（典型 x ≈ 82..110px），若仅避让 78px 交通灯，右侧「Work Hub」标题会直接撞上该按钮。
 */
function findFloatingTopLeftMenuButtonRight(
  doc: RailDocumentLike,
  shellEl: RailDomElement,
): number | null {
  const buttons = doc.body?.querySelectorAll?.(MENU_BUTTON_SELECTOR);
  if (!buttons) return null;
  let maxRight: number | null = null;
  for (const btn of Array.from(buttons)) {
    if (isElementInsideShell(btn, shellEl)) continue;
    const rect = typeof btn.getBoundingClientRect === "function" ? btn.getBoundingClientRect() : null;
    if (!rect || rect.width <= 0 || rect.height <= 0) continue;
    if (typeof rect.top === "number" && Number.isFinite(rect.top) && rect.top >= MAC_TRAFFIC_LIGHT_SAFE_HEIGHT + 16) {
      continue;
    }
    const right =
      typeof rect.right === "number" && Number.isFinite(rect.right)
        ? rect.right
        : typeof rect.left === "number" && Number.isFinite(rect.left)
          ? rect.left + rect.width
          : null;
    if (right !== null && right > GLOBAL_NAV_RAIL_WIDTH && right < 220) {
      maxRight = maxRight === null ? right : Math.max(maxRight, right);
    }
  }
  return maxRight;
}

/**
 * 收集 `rail-only` + macOS 原生交通灯可见态下被横向跨界遮挡的右侧主区顶栏及其精确补差像素：
 * - 跳过侧栏外壳内部节点；
 * - 目标内容起始 X = `max(78 + 12, 实测浮动 menu-button.right + 8)`（同时完整让开红黄绿交通灯与紧邻其右的宿主侧栏开关按钮）；
 * - 若元素具备实测 `rect.left`：
 *   1) 处于 `(10, targetStartX)` 区间直接按 `targetStartX - Math.round(rect.left) - 12` 计算精确补差；
 *   2) 若侧栏外壳正处于从 319px 收窄到 40px 的过渡帧（`|rect.left - shellRight| <= 16` 且 `shellRight >= 30`），按最终 `40px` 位置预计算补差，避免过渡结束后漏标；
 *   3) 排除远离侧栏的右侧分屏顶栏，以及 `left <= 10`（宿主已自避让）的收起态；
 * - 无 `rect.left` 的轻量替身回退默认补差 `38px`。
 */
function collectRailInsetHeaderTargets(
  doc: RailDocumentLike,
  shellEl: RailDomElement,
): Map<RailDomElement, number> {
  const targets = new Map<RailDomElement, number>();
  const headers = doc.body?.querySelectorAll?.(HEADER_SELECTOR);
  if (!headers) return targets;
  const floatingMenuBtnRight = findFloatingTopLeftMenuButtonRight(doc, shellEl);
  const targetContentStartX = Math.max(
    MAC_TRAFFIC_LIGHT_SAFE_WIDTH + HOST_HEADER_HORIZONTAL_PADDING,
    floatingMenuBtnRight !== null ? Math.ceil(floatingMenuBtnRight) + FLOATING_MENU_BUTTON_GAP : 0,
  );
  const shellRect = typeof shellEl.getBoundingClientRect === "function" ? shellEl.getBoundingClientRect() : null;
  const shellRight =
    typeof shellRect?.right === "number" && Number.isFinite(shellRect.right)
      ? shellRect.right
      : typeof shellRect?.left === "number" && Number.isFinite(shellRect.left) && typeof shellRect?.width === "number"
        ? shellRect.left + shellRect.width
        : readElementWidth(shellEl);
  for (const el of Array.from(headers)) {
    if (isElementInsideShell(el, shellEl)) continue;
    const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    const left = rect?.left;
    if (typeof left === "number" && Number.isFinite(left)) {
      if (left <= 10) continue;
      if (left < targetContentStartX) {
        const compensation = Math.max(0, targetContentStartX - Math.round(left) - HOST_HEADER_HORIZONTAL_PADDING);
        if (compensation > 0) {
          targets.set(el, compensation);
        }
        continue;
      }
      // 侧栏正从展开宽过渡到 40px 时，紧贴侧栏右缘的主顶栏仍需立即按最终 40px 位置计算补差
      if (shellRight !== null && shellRight >= 30 && Math.abs(left - shellRight) <= 16) {
        const compensation = Math.max(0, targetContentStartX - GLOBAL_NAV_RAIL_WIDTH - HOST_HEADER_HORIZONTAL_PADDING);
        if (compensation > 0) {
          targets.set(el, compensation);
        }
      }
      continue;
    }
    const fallbackCompensation = Math.max(
      MAC_RAIL_HEADER_LEFT_COMPENSATION,
      targetContentStartX - GLOBAL_NAV_RAIL_WIDTH - HOST_HEADER_HORIZONTAL_PADDING,
    );
    targets.set(el, fallbackCompensation);
  }
  return targets;
}

/**
 * 彻底清理插件在宿主文档与侧栏外壳容器上注入的全部属性、CSS 变量与 `<style>` 节点。
 * 用于桌面卸载与缩窄切入移动端/紧凑端（`mobileOrCompact === true`）零残留恢复。
 */
export function cleanupHostNavRailDom(doc?: RailDocumentLike): void {
  const webDoc = Platform.OS === "web" ? doc ?? (typeof document === "undefined" ? undefined : document) : undefined;
  if (!webDoc) return;
  webDoc?.documentElement?.removeAttribute?.(UNIFIED_HOST_NAV_HIDDEN_ATTR);
  webDoc?.documentElement?.removeAttribute?.(MAC_TRAFFIC_LIGHTS_ATTR);
  webDoc?.documentElement?.removeAttribute?.(LEGACY_RAIL_ATTR);
  webDoc?.getElementById?.(UNIFIED_HOST_NAV_STYLE_ID)?.remove?.();
  webDoc?.getElementById?.(LEGACY_RAIL_STYLE_ID)?.remove?.();
  const taggedShells = webDoc?.body?.querySelectorAll?.(`[${SIDEBAR_SHELL_MODE_ATTR}]`);
  if (taggedShells) {
    for (const el of Array.from(taggedShells)) {
      el.removeAttribute?.(SIDEBAR_SHELL_MODE_ATTR);
      el.style?.removeProperty?.(SIDEBAR_BASE_WIDTH_VAR);
    }
  }
  const hiddenRailNodes = webDoc?.body?.querySelectorAll?.(`[${RAIL_HIDDEN_ATTR}]`);
  if (hiddenRailNodes) {
    for (const el of Array.from(hiddenRailNodes)) {
      el.removeAttribute?.(RAIL_HIDDEN_ATTR);
    }
  }
  const insetHeaderNodes = webDoc?.body?.querySelectorAll?.(`[${RAIL_HEADER_INSET_ATTR}]`);
  if (insetHeaderNodes) {
    for (const el of Array.from(insetHeaderNodes)) {
      el.removeAttribute?.(RAIL_HEADER_INSET_ATTR);
      el.style?.removeProperty?.(RAIL_HEADER_LEFT_INSET_VAR);
    }
  }
}

interface HistoryHookState {
  readonly origPushState?: (...args: unknown[]) => unknown;
  readonly origReplaceState?: (...args: unknown[]) => unknown;
  readonly listeners: Set<() => void>;
}

const historyHooksByWindow = new WeakMap<RailWindowLike, HistoryHookState>();

interface RailOwnerEntry {
  /** 当前控制器实例正在托管的侧栏外壳元素（供多实例共享外壳引用判定）。 */
  shellEl: RailDomElement | null;
  /** 当前控制器实例写入过 `--paseo-mr-base-w` 的外壳元素。 */
  appliedVarEl: RailDomElement | null;
  /** 当前控制器实例在 rail-only 模式下视觉隐藏的宿主顶栏/底栏节点集合。 */
  hiddenRailEls: Set<RailDomElement>;
  /** 当前控制器实例在 macOS rail-only 模式下施加了左侧避让的主区顶栏节点集合。 */
  insetHeaderEls: Set<RailDomElement>;
}

/** 按 Document 维护共享 DOM 资源 owner 表，避免双控制器交错卸载时误清存活实例样式与属性。 */
const railOwnersByDoc = new WeakMap<RailDocumentLike, Map<symbol, RailOwnerEntry>>();

function getOrCreateDocOwners(doc: RailDocumentLike): Map<symbol, RailOwnerEntry> {
  let owners = railOwnersByDoc.get(doc);
  if (!owners) {
    owners = new Map<symbol, RailOwnerEntry>();
    railOwnersByDoc.set(doc, owners);
  }
  return owners;
}

function hasOtherOwnerUsingShell(
  doc: RailDocumentLike,
  selfOwnerId: symbol,
  el: RailDomElement,
): boolean {
  const owners = railOwnersByDoc.get(doc);
  if (!owners) return false;
  for (const [ownerId, entry] of owners.entries()) {
    if (ownerId === selfOwnerId) continue;
    if (entry.shellEl === el || entry.appliedVarEl === el) return true;
  }
  return false;
}

function hasOtherOwnerHidingEl(
  doc: RailDocumentLike,
  selfOwnerId: symbol,
  el: RailDomElement,
): boolean {
  const owners = railOwnersByDoc.get(doc);
  if (!owners) return false;
  for (const [ownerId, entry] of owners.entries()) {
    if (ownerId === selfOwnerId) continue;
    if (entry.hiddenRailEls.has(el)) return true;
  }
  return false;
}

function hasOtherOwnerInsettingHeader(
  doc: RailDocumentLike,
  selfOwnerId: symbol,
  el: RailDomElement,
): boolean {
  const owners = railOwnersByDoc.get(doc);
  if (!owners) return false;
  for (const [ownerId, entry] of owners.entries()) {
    if (ownerId === selfOwnerId) continue;
    if (entry.insetHeaderEls.has(el)) return true;
  }
  return false;
}

function subscribeHistoryChanges(win: RailWindowLike | null | undefined, onRouteChange: () => void): () => void {
  if (!win?.history) return () => {};
  let state = historyHooksByWindow.get(win);
  if (!state) {
    const listeners = new Set<() => void>();
    const origPushState = typeof win.history.pushState === "function" ? win.history.pushState : undefined;
    const origReplaceState = typeof win.history.replaceState === "function" ? win.history.replaceState : undefined;
    state = { origPushState, origReplaceState, listeners };
    historyHooksByWindow.set(win, state);
    if (origPushState) {
      win.history.pushState = function patchedPushState(...args: unknown[]) {
        const res = origPushState.apply(this, args);
        for (const fn of listeners) fn();
        return res;
      };
    }
    if (origReplaceState) {
      win.history.replaceState = function patchedReplaceState(...args: unknown[]) {
        const res = origReplaceState.apply(this, args);
        for (const fn of listeners) fn();
        return res;
      };
    }
  }
  state.listeners.add(onRouteChange);
  return () => {
    const current = historyHooksByWindow.get(win);
    if (!current) return;
    current.listeners.delete(onRouteChange);
    if (current.listeners.size === 0) {
      if (current.origPushState && win.history) {
        win.history.pushState = current.origPushState;
      }
      if (current.origReplaceState && win.history) {
        win.history.replaceState = current.origReplaceState;
      }
      historyHooksByWindow.delete(win);
    }
  };
}

export interface HostNavRailSyncOptions {
  readonly hideHostNav: boolean;
  readonly shellMode?: SidebarShellMode;
}

export interface HostNavRailController {
  /** 同步是否隐藏宿主原生纵向导航以及侧栏外壳宽度模式（expanded / rail-only / native-expanded / off）。 */
  sync(next: boolean | HostNavRailSyncOptions): void;
  /** 主动重新扫描宿主导航节点、外壳容器与当前路由激活态。 */
  rescan(): void;
  dispose(): void;
}

/**
 * V4 桌面 Web/Electron 最左侧 40px 竖向图标栏 DOM 桥接控制器（统一唯一 `<style>`）：
 * - 使用视觉隐藏样式（非 display:none）收起宿主原生纵向菜单，确保活 DOM 点击 100% 触发导航；
 * - 管理宿主定宽侧栏容器的 `data-paseo-multi-repo-sidebar-shell`（`rail-only` 40px 释放右侧 100% / `expanded` +40px 宽度补偿 / `native-expanded` 恢复正常宽），且绝不干扰宿主 `menu-button` 折叠；
 * - 监听 DOM 变更、`popstate` 与 `history.pushState/replaceState`，实时同步右侧主区外部插件激活态；
 * - 卸载或进入 `mobileOrCompact` 时 100% 零残留清理。
 */
export function createHostNavRailController({
  enabled,
  shellMode = "expanded",
  onItemsChange,
  doc,
}: {
  readonly enabled: boolean;
  readonly shellMode?: SidebarShellMode;
  readonly onItemsChange: (
    items: readonly GlobalNavRailItem[],
    hostNavAvailable: boolean,
    externalPluginActive: boolean,
  ) => void;
  readonly doc?: RailDocumentLike;
}): HostNavRailController {
  const webDoc = Platform.OS === "web" ? doc ?? (typeof document === "undefined" ? undefined : document) : undefined;
  if (!webDoc?.head || !webDoc.body) {
    onItemsChange([], false, false);
    return { sync: () => {}, rescan: () => {}, dispose: () => {} };
  }

  const ownerId = Symbol("host-nav-rail");
  const ownerEntry: RailOwnerEntry = {
    shellEl: null,
    appliedVarEl: null,
    hiddenRailEls: new Set(),
    insetHeaderEls: new Set(),
  };
  getOrCreateDocOwners(webDoc).set(ownerId, ownerEntry);

  const isNativeMacDesktop = detectNativeMacDesktop(webDoc.defaultView);
  let isMacFullscreen = false;
  let unsubDesktopResized: (() => void) | null = null;
  let currentHideHostNav = enabled;
  let currentShellMode: SidebarShellMode = shellMode;
  let trackedShellEl: RailDomElement | null = null;
  let appliedVarEl: RailDomElement | null = null;
  let appliedVarValue: string | null = null;
  let capturedBaseWidth: number | null = null;
  let disposed = false;
  let routeScanScheduled = false;
  let mutationRafHandle: number | null = null;
  let mutationTimerHandle: RailTimerHandle | null = null;
  let lastSignature = "";
  let observer: { disconnect(): void; takeRecords?(): unknown[] } | undefined;

  const clearShellEl = (el: RailDomElement | null, forceCleanVar = false): boolean => {
    if (!el) return false;
    // 仍有其他活跃控制器指向同一外壳元素时，仅释放本实例句柄，保留共享外壳标记
    if (hasOtherOwnerUsingShell(webDoc, ownerId, el)) {
      if (appliedVarEl === el) {
        appliedVarEl = null;
        appliedVarValue = null;
      }
      if (ownerEntry.appliedVarEl === el) ownerEntry.appliedVarEl = null;
      if (ownerEntry.shellEl === el) ownerEntry.shellEl = null;
      return false;
    }
    let mutated = false;
    const curMode = el.getAttribute ? el.getAttribute(SIDEBAR_SHELL_MODE_ATTR) : undefined;
    if (curMode !== null) {
      el.removeAttribute?.(SIDEBAR_SHELL_MODE_ATTR);
      mutated = true;
    }
    const curVar = el.style?.getPropertyValue?.(SIDEBAR_BASE_WIDTH_VAR)?.trim();
    if (curVar === undefined ? appliedVarEl === el || forceCleanVar : curVar !== "") {
      el.style?.removeProperty?.(SIDEBAR_BASE_WIDTH_VAR);
      mutated = true;
    }
    if (appliedVarEl === el) {
      appliedVarEl = null;
      appliedVarValue = null;
    }
    if (ownerEntry.appliedVarEl === el) ownerEntry.appliedVarEl = null;
    if (ownerEntry.shellEl === el) ownerEntry.shellEl = null;
    return mutated;
  };

  const clearHiddenRailEls = (keepSet?: ReadonlySet<RailDomElement>): boolean => {
    let mutated = false;
    for (const el of Array.from(ownerEntry.hiddenRailEls)) {
      if (keepSet?.has(el)) continue;
      ownerEntry.hiddenRailEls.delete(el);
      if (hasOtherOwnerHidingEl(webDoc, ownerId, el)) continue;
      const curAttr = el.getAttribute ? el.getAttribute(RAIL_HIDDEN_ATTR) : undefined;
      if (curAttr !== null) {
        el.removeAttribute?.(RAIL_HIDDEN_ATTR);
        mutated = true;
      }
    }
    return mutated;
  };

  const clearInsetHeaderEls = (keepMap?: ReadonlyMap<RailDomElement, number>): boolean => {
    let mutated = false;
    for (const el of Array.from(ownerEntry.insetHeaderEls)) {
      if (keepMap?.has(el)) continue;
      ownerEntry.insetHeaderEls.delete(el);
      if (hasOtherOwnerInsettingHeader(webDoc, ownerId, el)) continue;
      const curAttr = el.getAttribute ? el.getAttribute(RAIL_HEADER_INSET_ATTR) : undefined;
      if (curAttr !== null) {
        el.removeAttribute?.(RAIL_HEADER_INSET_ATTR);
        mutated = true;
      }
      const curVar = el.style?.getPropertyValue?.(RAIL_HEADER_LEFT_INSET_VAR)?.trim();
      if (curVar === undefined || curVar !== "") {
        el.style?.removeProperty?.(RAIL_HEADER_LEFT_INSET_VAR);
        mutated = true;
      }
    }
    return mutated;
  };

  const isMacTrafficLightsActive = () => isNativeMacDesktop && !isMacFullscreen;

  const applyShellWidthState = () => {
    const shellEl = findHostSidebarShellElement(webDoc);
    let didMutate = false;
    if (trackedShellEl && trackedShellEl !== shellEl) {
      if (clearHiddenRailEls()) didMutate = true;
      if (clearInsetHeaderEls()) didMutate = true;
      if (clearShellEl(trackedShellEl)) didMutate = true;
    }
    trackedShellEl = shellEl;
    if (!shellEl) {
      ownerEntry.shellEl = null;
      if (clearHiddenRailEls()) didMutate = true;
      if (clearInsetHeaderEls()) didMutate = true;
      if (didMutate) observer?.takeRecords?.();
      return;
    }

    // 宿主自身 menu-button 已折叠为 0 或当前处于 off/native-expanded 时，绝不施加 40px/+40px 宽度干预
    if (
      currentShellMode === "off" ||
      currentShellMode === "native-expanded" ||
      isCollapsedByHost(shellEl)
    ) {
      ownerEntry.shellEl = null;
      if (clearHiddenRailEls()) didMutate = true;
      if (clearInsetHeaderEls()) didMutate = true;
      if (!hasOtherOwnerUsingShell(webDoc, ownerId, shellEl)) {
        const curMode = shellEl.getAttribute ? shellEl.getAttribute(SIDEBAR_SHELL_MODE_ATTR) : undefined;
        if (curMode !== null) {
          shellEl.removeAttribute?.(SIDEBAR_SHELL_MODE_ATTR);
          didMutate = true;
        }
      }
      if (didMutate) observer?.takeRecords?.();
      return;
    }

    ownerEntry.shellEl = shellEl;

    // 仅在首次探测到正常宿主侧栏宽度（尚未被我们加宽/收窄前）记录基准宽度
    if (capturedBaseWidth === null && !shellEl.getAttribute?.(SIDEBAR_SHELL_MODE_ATTR)) {
      const measured = readElementWidth(shellEl);
      if (measured !== null && measured >= 220 && measured <= 520) {
        capturedBaseWidth = Math.round(measured);
      }
    }
    if (capturedBaseWidth !== null) {
      const nextVar = `${capturedBaseWidth}px`;
      const curVar = shellEl.style?.getPropertyValue?.(SIDEBAR_BASE_WIDTH_VAR)?.trim();
      const alreadySet =
        curVar !== undefined ? curVar === nextVar : appliedVarEl === shellEl && appliedVarValue === nextVar;
      if (!alreadySet) {
        shellEl.style?.setProperty?.(SIDEBAR_BASE_WIDTH_VAR, nextVar);
        appliedVarEl = shellEl;
        appliedVarValue = nextVar;
        ownerEntry.appliedVarEl = shellEl;
        didMutate = true;
      }
    }
    const curMode = shellEl.getAttribute ? shellEl.getAttribute(SIDEBAR_SHELL_MODE_ATTR) : undefined;
    if (curMode !== currentShellMode) {
      shellEl.setAttribute?.(SIDEBAR_SHELL_MODE_ATTR, currentShellMode);
      didMutate = true;
    }
    if (currentShellMode === "rail-only") {
      // 仅隐藏宿主侧栏外壳内不属于 GlobalNavRail 分支的顶栏/底栏，防止 40px 宽度下溢出覆盖主区
      const railEl = webDoc.body?.querySelector(RAIL_SELECTOR) ?? null;
      const targets = collectRailOnlyHiddenTargets(shellEl, railEl);
      if (clearHiddenRailEls(targets)) didMutate = true;
      for (const target of targets) {
        ownerEntry.hiddenRailEls.add(target);
        const curHidden = target.getAttribute ? target.getAttribute(RAIL_HIDDEN_ATTR) : undefined;
        if (curHidden !== "true") {
          target.setAttribute?.(RAIL_HIDDEN_ATTR, "true");
          didMutate = true;
        }
      }
      // macOS Electron 非全屏态下，40px 竖栏右侧多出的 38px 交通灯会跨界遮挡主区顶栏，需按实测 left 精确补差
      if (isMacTrafficLightsActive()) {
        const headerTargets = collectRailInsetHeaderTargets(webDoc, shellEl);
        if (clearInsetHeaderEls(headerTargets)) didMutate = true;
        for (const [headerEl, insetPx] of headerTargets.entries()) {
          ownerEntry.insetHeaderEls.add(headerEl);
          const nextInsetVar = `${insetPx}px`;
          const curInsetAttr = headerEl.getAttribute ? headerEl.getAttribute(RAIL_HEADER_INSET_ATTR) : undefined;
          if (curInsetAttr !== "true") {
            headerEl.setAttribute?.(RAIL_HEADER_INSET_ATTR, "true");
            didMutate = true;
          }
          const curInsetVar = headerEl.style?.getPropertyValue?.(RAIL_HEADER_LEFT_INSET_VAR)?.trim();
          if (curInsetVar !== nextInsetVar) {
            headerEl.style?.setProperty?.(RAIL_HEADER_LEFT_INSET_VAR, nextInsetVar);
            didMutate = true;
          }
        }
      } else if (clearInsetHeaderEls()) {
        didMutate = true;
      }
    } else {
      if (clearHiddenRailEls()) didMutate = true;
      if (clearInsetHeaderEls()) didMutate = true;
    }
    // 立即丢弃本轮自写入产生的同步 MutationRecord，杜绝观察器自激回路
    if (didMutate) {
      observer?.takeRecords?.();
    }
  };

  const applyVisibility = () => {
    ensureUnifiedHideStyle(webDoc);
    const nextHidden = currentHideHostNav ? "true" : "false";
    if (webDoc.documentElement.getAttribute?.(UNIFIED_HOST_NAV_HIDDEN_ATTR) !== nextHidden) {
      webDoc.documentElement.setAttribute(UNIFIED_HOST_NAV_HIDDEN_ATTR, nextHidden);
    }
    const macLightsActive = isMacTrafficLightsActive();
    const curMacAttr = webDoc.documentElement.getAttribute?.(MAC_TRAFFIC_LIGHTS_ATTR);
    if (macLightsActive) {
      if (curMacAttr !== "true") {
        webDoc.documentElement.setAttribute(MAC_TRAFFIC_LIGHTS_ATTR, "true");
      }
    } else if (curMacAttr !== null && curMacAttr !== undefined) {
      webDoc.documentElement.removeAttribute(MAC_TRAFFIC_LIGHTS_ATTR);
    }
    applyShellWidthState();
  };

  const scan = () => {
    const navEl = webDoc.body?.querySelector(NAV_SELECTOR) ?? null;
    const pathname = webDoc.defaultView?.location?.pathname ?? null;
    const items = scanHostGlobalNavItems(navEl, { doc: webDoc, pathname });
    const externalActive = isExternalPluginPathname(pathname) || items.some((x) => x.active);
    applyShellWidthState();
    const sig = `${navEl !== null}|${externalActive}|${pathname ?? ""}|${items.map((x) => `${x.id}:${x.label}:${x.badge ?? ""}:${x.active}:${x.icon}`).join(";")}`;
    if (sig !== lastSignature) {
      lastSignature = sig;
      onItemsChange(items, navEl !== null, externalActive);
    }
  };

  const applyFullscreenValue = (nextFullscreen: boolean) => {
    if (disposed) return;
    if (nextFullscreen === isMacFullscreen) return;
    isMacFullscreen = nextFullscreen;
    applyVisibility();
  };

  const refreshMacFullscreen = () => {
    if (!isNativeMacDesktop || disposed) return;
    try {
      const desktopWin = webDoc.defaultView?.paseoDesktop?.window?.getCurrentWindow?.();
      if (!desktopWin || typeof desktopWin.isFullscreen !== "function") return;
      const res = desktopWin.isFullscreen();
      if (typeof res === "boolean") {
        applyFullscreenValue(res);
      } else if (res && typeof res.then === "function") {
        res.then(
          (val) => applyFullscreenValue(Boolean(val)),
          () => {
            // 忽略窗口桥接瞬态异常，保持当前状态
          },
        );
      }
    } catch {
      // 忽略桌面窗口桥接只读探测异常
    }
  };

  const handleWindowResize = () => {
    refreshMacFullscreen();
    if (!disposed && currentShellMode === "rail-only" && isMacTrafficLightsActive()) {
      applyShellWidthState();
    }
  };

  if (isNativeMacDesktop) {
    refreshMacFullscreen();
    webDoc.defaultView?.addEventListener?.("resize", handleWindowResize);
    try {
      const desktopWin = webDoc.defaultView?.paseoDesktop?.window?.getCurrentWindow?.();
      if (desktopWin && typeof desktopWin.onResized === "function") {
        const sub = desktopWin.onResized(handleWindowResize);
        if (typeof sub === "function") {
          unsubDesktopResized = sub;
        } else if (sub && typeof sub.then === "function") {
          sub.then(
            (unsub) => {
              if (typeof unsub !== "function") return;
              if (disposed) {
                unsub();
              } else {
                unsubDesktopResized = unsub;
              }
            },
            () => {
              // 忽略订阅瞬态异常，已保留 window resize 兜底
            },
          );
        }
      }
    } catch {
      // 忽略订阅异常，已保留 window resize 兜底
    }
  }

  applyVisibility();
  scan();

  const scheduleRouteScan = () => {
    if (disposed || routeScanScheduled) return;
    routeScanScheduled = true;
    queueMicrotask(() => {
      routeScanScheduled = false;
      if (!disposed) scan();
    });
  };

  const cancelMutationScan = () => {
    if (mutationRafHandle !== null) {
      webDoc.defaultView?.cancelAnimationFrame?.(mutationRafHandle);
      mutationRafHandle = null;
    }
    if (mutationTimerHandle !== null) {
      const clearT = webDoc.defaultView?.clearTimeout ?? (clearTimeout as (handle: RailTimerHandle) => void);
      clearT(mutationTimerHandle);
      mutationTimerHandle = null;
    }
  };

  // DOM 变更严禁走 queueMicrotask（避免微任务自激饿死主线程），合并至动画帧/宏任务执行
  const scheduleMutationScan = () => {
    if (disposed || mutationRafHandle !== null || mutationTimerHandle !== null) return;
    const raf = webDoc.defaultView?.requestAnimationFrame;
    if (typeof raf === "function") {
      mutationRafHandle = raf(() => {
        mutationRafHandle = null;
        if (!disposed) scan();
      });
      return;
    }
    const setT = webDoc.defaultView?.setTimeout ?? setTimeout;
    mutationTimerHandle = setT(() => {
      mutationTimerHandle = null;
      if (!disposed) scan();
    }, 16);
  };

  const handleMutations = (records?: readonly RailMutationRecordLike[]) => {
    if (disposed) return;
    if (records && records.length > 0) {
      const hasRelevant = records.some((rec) => {
        if (rec.type !== "attributes") return true;
        if (
          rec.attributeName === SIDEBAR_SHELL_MODE_ATTR ||
          rec.attributeName === RAIL_HIDDEN_ATTR ||
          rec.attributeName === RAIL_HEADER_INSET_ATTR ||
          rec.attributeName === MAC_TRAFFIC_LIGHTS_ATTR
        ) {
          return false;
        }
        // 仅关注侧栏外壳自身或其祖先的 style 变更，过滤主内容区动画/流式输出的无关 style 刷新
        if (rec.attributeName === "style" && trackedShellEl && rec.target && rec.target !== trackedShellEl) {
          const targetEl = rec.target as RailDomElement;
          if (typeof targetEl.contains !== "function" || !targetEl.contains(trackedShellEl)) {
            return false;
          }
        }
        return true;
      });
      if (!hasRelevant) return;
    }
    scheduleMutationScan();
  };

  const Observer = webDoc.defaultView?.MutationObserver;
  const liveObserver = Observer ? new Observer(handleMutations) : undefined;
  observer = liveObserver;
  liveObserver?.observe(webDoc.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["aria-current", "aria-selected", "data-active", "aria-hidden", "style"],
  });
  webDoc.defaultView?.addEventListener?.("popstate", scheduleRouteScan);
  const unsubHistory = subscribeHistoryChanges(webDoc.defaultView, scheduleRouteScan);

  return {
    sync(next: boolean | HostNavRailSyncOptions) {
      if (disposed) return;
      if (typeof next === "boolean") {
        currentHideHostNav = next;
      } else {
        currentHideHostNav = next.hideHostNav;
        if (next.shellMode !== undefined) {
          currentShellMode = next.shellMode;
        }
      }
      applyVisibility();
      scan();
    },
    rescan() {
      if (disposed) return;
      scan();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelMutationScan();
      liveObserver?.disconnect();
      observer = undefined;
      if (isNativeMacDesktop) {
        webDoc.defaultView?.removeEventListener?.("resize", handleWindowResize);
        const unsub = unsubDesktopResized;
        unsubDesktopResized = null;
        try {
          unsub?.();
        } catch {
          // 忽略卸载阶段的桥接取消订阅异常
        }
      }
      webDoc.defaultView?.removeEventListener?.("popstate", scheduleRouteScan);
      unsubHistory();
      // 先注销当前 owner，仅当该 document 上最后一个活跃控制器退出时才清理共享 style/html/shell 标记
      const owners = railOwnersByDoc.get(webDoc);
      owners?.delete(ownerId);
      const remainingOwners = owners?.size ?? 0;
      if (remainingOwners === 0) {
        railOwnersByDoc.delete(webDoc);
      }
      clearHiddenRailEls();
      clearInsetHeaderEls();
      clearShellEl(trackedShellEl, remainingOwners === 0);
      trackedShellEl = null;
      ownerEntry.shellEl = null;
      ownerEntry.appliedVarEl = null;
      ownerEntry.hiddenRailEls.clear();
      ownerEntry.insetHeaderEls.clear();
      if (remainingOwners === 0) {
        cleanupHostNavRailDom(webDoc);
      }
    },
  };
}
