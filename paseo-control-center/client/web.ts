import { Platform } from "react-native"; // 跨端平台门控，仅 Web/Electron 触达 DOM
import type { PluginHostProps } from "@getpaseo/plugin/client"; // 引入可选宿主布局信号类型

// 改动原因：T01 + QA-R1 补齐 Web 端弹窗打开移焦/role="dialog" 兜底与关闭安全还焦工具，保持零参签名 100% 兼容并强化三门控；影响范围：client/web.ts、QuickImportModal

interface WebFocusableElement { // tsconfig 无 DOM lib，仅声明焦点与无障碍属性最小接口
  focus?(options?: { preventScroll?: boolean }): void;
  contains?(other: unknown): boolean;
  closest?(selector: string): WebFocusableElement | null;
  querySelector?(selector: string): WebFocusableElement | null;
  getAttribute?(name: string): string | null;
  setAttribute?(name: string, value: string): void;
}

interface WebDocumentLike { // 最小 document 查询接口
  readonly activeElement?: WebFocusableElement | null;
  querySelector?(selector: string): WebFocusableElement | null;
}

declare const document: WebDocumentLike | undefined; // 作用域内最小声明，避免依赖 DOM lib

const QUICK_IMPORT_TRIGGER_SELECTOR = '[data-testid="pcc-quick-import-btn"]'; // 壳层唯一导入入口锚点
const QUICK_IMPORT_MODAL_SELECTOR = '[data-testid="pcc-quick-import-modal"]'; // 快速导入弹窗主体根容器锚点
const QUICK_IMPORT_DIALOG_ANCESTOR_SELECTOR = 'dialog, [role="dialog"]'; // 兼容原生 dialog 与 ARIA dialog 语义
const QUICK_IMPORT_FOCUSABLE_SELECTOR =
  'input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'; // 弹窗内首个可聚焦控件选择器
const DIALOG_FOCUS_MAX_ATTEMPTS = 8; // 兼容 Portal / 窄屏底抽屉异步挂载的有限重试帧数
const TRIGGER_FOCUS_MAX_ATTEMPTS = 120; // 兼容 60Hz 慢机与 120Hz 高刷屏下 >300ms～1s 底抽屉退场动画的有界重试帧数

function canAccessWebDocument(layout?: PluginHostProps["layout"]): boolean { // 严格校验 Platform + 可选 layout + document 存在
  if (Platform.OS !== "web") return false;
  if (layout !== undefined && layout.platform !== "web") return false;
  return typeof document !== "undefined";
}

/**
 * Web 端打开快速导入弹窗后：若无 dialog 语义祖先则兜底补齐 role="dialog" / aria-modal / tabIndex="-1"，
 * 且当焦点尚未位于弹窗内时优先移入弹窗内首个可聚焦控件（否则聚焦弹窗容器自身）。
 */
export function focusQuickImportDialogOnWeb(layout?: PluginHostProps["layout"]): boolean {
  if (!canAccessWebDocument(layout)) return false;
  const modal = document?.querySelector?.(QUICK_IMPORT_MODAL_SELECTOR);
  if (!modal) return false;

  if (!modal.closest?.(QUICK_IMPORT_DIALOG_ANCESTOR_SELECTOR)) {
    modal.setAttribute?.("role", "dialog");
    modal.setAttribute?.("aria-modal", "true");
  }
  if (modal.getAttribute?.("tabindex") == null) {
    modal.setAttribute?.("tabindex", "-1");
  }

  const active = document?.activeElement ?? null;
  if (active && modal.contains?.(active)) {
    return true;
  }

  const target = modal.querySelector?.(QUICK_IMPORT_FOCUSABLE_SELECTOR) ?? modal;
  target.focus?.({ preventScroll: true });
  return true;
}

/**
 * 延迟至下一帧将焦点安全移入快速导入弹窗（兼容窄屏底抽屉异步挂载），返回取消函数防止关闭后误抢焦。
 */
export function scheduleFocusQuickImportDialogOnWeb(layout?: PluginHostProps["layout"]): () => void {
  if (!canAccessWebDocument(layout)) return () => undefined;
  let cancelled = false;
  let attempts = 0;
  let pendingCancel: (() => void) | null = null;

  const scheduleStep = () => {
    if (cancelled) return;
    const raf = (globalThis as {
      readonly requestAnimationFrame?: (cb: () => void) => unknown;
      readonly cancelAnimationFrame?: (id: unknown) => void;
    }).requestAnimationFrame;
    const caf = (globalThis as {
      readonly cancelAnimationFrame?: (id: unknown) => void;
    }).cancelAnimationFrame;

    const run = () => {
      pendingCancel = null;
      if (cancelled) return;
      attempts += 1;
      if (focusQuickImportDialogOnWeb(layout)) return;
      if (attempts < DIALOG_FOCUS_MAX_ATTEMPTS) {
        scheduleStep();
      }
    };

    if (typeof raf === "function") {
      const id = raf(run);
      pendingCancel = () => {
        if (typeof caf === "function") caf(id);
      };
      return;
    }
    const timer = setTimeout(run, 0);
    pendingCancel = () => clearTimeout(timer);
  };

  scheduleStep();
  return () => {
    cancelled = true;
    pendingCancel?.();
    pendingCancel = null;
  };
}

/**
 * Web 端关闭弹窗后将焦点安全归还至快速导入入口按钮，返回是否已完成有效还焦。
 * 若弹窗仍在 DOM 中（退场动画未结束或已重新挂载）、入口缺失或非 Web/无 DOM 则跳过并返回 false。
 */
export function focusQuickImportTriggerOnWeb(layout?: PluginHostProps["layout"]): boolean {
  if (!canAccessWebDocument(layout)) return false;
  if (document?.querySelector?.(QUICK_IMPORT_MODAL_SELECTOR)) return false; // 弹窗仍在 DOM 中（退场中或已重开）时跳过还焦，防提前放弃或快开关抢焦
  const trigger = document?.querySelector?.(QUICK_IMPORT_TRIGGER_SELECTOR);
  if (!trigger) return false;
  trigger.focus?.({ preventScroll: true });
  if (document?.activeElement !== undefined) {
    return document.activeElement === trigger; // 真实浏览器核验焦点是否真正落回入口，防止卸载首帧仍短暂处于 inert 被吞
  }
  return true; // 最小测试 mock 无 activeElement 属性时按已触发 focus 判定完成
}

/**
 * 在弹窗退场卸载完成前按有界帧数重试归还快速导入入口按钮焦点（兼容窄屏底抽屉 >300ms 退场动画与卸载首帧 inert）；
 * 返回严格幂等的取消句柄，在任意重试帧调用均可清理最新挂起句柄并阻止后续帧抢焦。
 */
export function scheduleFocusQuickImportTriggerOnWeb(layout?: PluginHostProps["layout"]): () => void {
  if (!canAccessWebDocument(layout)) return () => undefined;
  let cancelled = false;
  let attempts = 0;
  let pendingCancel: (() => void) | null = null;

  const scheduleStep = () => {
    if (cancelled) return;
    const raf = (globalThis as {
      readonly requestAnimationFrame?: (cb: () => void) => unknown;
      readonly cancelAnimationFrame?: (id: unknown) => void;
    }).requestAnimationFrame;
    const caf = (globalThis as {
      readonly cancelAnimationFrame?: (id: unknown) => void;
    }).cancelAnimationFrame;

    const run = () => {
      pendingCancel = null;
      if (cancelled) return;
      attempts += 1;
      if (focusQuickImportTriggerOnWeb(layout)) return;
      if (attempts < TRIGGER_FOCUS_MAX_ATTEMPTS) {
        scheduleStep();
      }
    };

    if (typeof raf === "function") {
      const id = raf(run);
      pendingCancel = () => {
        if (typeof caf === "function") caf(id);
      };
      return;
    }
    const delayMs = attempts === 0 ? 0 : 16; // 首次延迟 0ms 兼容快速单测与立即卸载场景，后续按约 1 帧间隔重试
    const timer = setTimeout(run, delayMs);
    pendingCancel = () => clearTimeout(timer);
  };

  scheduleStep();
  return () => {
    if (cancelled) return; // 保证重复取消严格幂等，仅触发一次底层 cancelAnimationFrame / clearTimeout
    cancelled = true;
    const cancelPending = pendingCancel;
    pendingCancel = null;
    cancelPending?.();
  };
}
