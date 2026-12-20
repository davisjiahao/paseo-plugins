import { useEffect, useMemo } from "react"; // 引入 React 副作用与记忆化钩子
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题色板类型
import type { PluginHostProps } from "@getpaseo/plugin/client"; // 引入宿主布局信号类型
import { derivePccTheme } from "./theme-derive"; // 复用纯函数派生主题色

// 改动原因：T01 参照 paseo-multi-repo/client/sidebar/host-nav-collapse.ts 实现严格三门禁 + WeakMap 引用计数的 PCC 专属 Web CSS 增强注入；影响范围：client/shell/ControlCenterScreen.tsx

export const PCC_WEB_STYLE_ID = "pcc-web-enhancements-v2"; // 固定样式节点 ID，幂等复用零泄漏

export interface PccWebStyleElement { // tsconfig 无 DOM lib，仅声明样式节点最小接口
  id: string;
  textContent: string;
  remove(): void;
}

export interface PccWebDocumentLike { // 浏览器文档与单测替身共用接口
  readonly head: { appendChild(style: PccWebStyleElement): void } | null;
  getElementById(id: string): PccWebStyleElement | null;
  createElement(tag: "style"): PccWebStyleElement;
}

export interface MountPccWebStylesOptions { // 仅用于单测注入轻量 DOM/Window 替身
  readonly doc?: PccWebDocumentLike;
  readonly win?: unknown;
}

declare const document: PccWebDocumentLike | undefined; // 作用域最小声明，严禁引入 DOM lib
declare const window: unknown; // 作用域最小声明，用于三门禁判定

interface StyleOwnerEntry { // 单个挂载实例的样式所有权记录
  readonly getCss: () => string;
}

const documentOwners = new WeakMap<PccWebDocumentLike, Set<StyleOwnerEntry>>(); // 按文档独立维护引用计数，零热重载泄漏

/**
 * 生成严格限定于 PCC 作用域内的轻量 Web 渐进增强 CSS（transition / hover / focus-visible / 精细滚动条）。
 */
export function buildPccWebCss(theme: PluginTheme): string {
  const derived = derivePccTheme(theme);
  const root = '[data-testid="pcc-control-center-screen"]';
  const cardShadowHover = derived.isDark
    ? `0 8px 22px rgba(0, 0, 0, 0.36), 0 0 0 1px ${derived.borderStrong}`
    : `0 6px 18px rgba(15, 18, 14, 0.07), 0 1px 3px rgba(15, 18, 14, 0.04), 0 0 0 1px ${derived.borderStrong}`;
  const thumbColor = derived.isDark ? "rgba(255, 255, 255, 0.16)" : "rgba(20, 22, 18, 0.16)";
  const thumbHoverColor = derived.isDark ? "rgba(255, 255, 255, 0.28)" : "rgba(20, 22, 18, 0.28)";

  return [
    `${root} [data-testid^="pcc-"] {`,
    `  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 160ms ease, transform 160ms ease, opacity 140ms ease;`,
    `}`,
    `${root} [role="button"][data-testid^="pcc-"]:not([aria-disabled="true"]),`,
    `${root} [role="tab"][data-testid^="pcc-"],`,
    `${root} [role="switch"][data-testid^="pcc-"]:not([aria-disabled="true"]) {`,
    `  cursor: pointer;`,
    `}`,
    `${root} [data-testid="pcc-diagnostics-btn"]:hover,`,
    `${root} [data-testid="pcc-refresh-btn"]:hover,`,
    `${root} [data-testid^="pcc-tab-"]:hover {`,
    `  background-color: ${derived.surfaceHover};`,
    `}`,
    `${root} [data-testid="pcc-quick-import-btn"]:hover {`,
    `  background-color: ${derived.surfaceHover};`,
    `  border-color: ${derived.borderStrong};`,
    `}`,
    `${root} [data-testid^="pcc-account-row-"]:hover,`,
    `${root} [data-testid^="pcc-group-row-"]:hover,`,
    `${root} [data-testid^="pcc-target-row-"]:hover,`,
    `${root} [data-testid^="pcc-mcp-server-row-"]:hover,`,
    `${root} [data-testid^="pcc-skill-card-"]:hover,`,
    `${root} [data-testid^="pcc-hook-group-"]:hover {`,
    `  transform: translateY(-0.5px);`,
    `  box-shadow: ${cardShadowHover};`,
    `  border-color: ${derived.borderStrong};`,
    `}`,
    `${root} [data-testid^="pcc-"]:focus-visible {`,
    `  outline: 2px solid ${theme.colors.accent};`,
    `  outline-offset: 2px;`,
    `}`,
    `${root}, ${root} * {`,
    `  scrollbar-width: thin;`,
    `  scrollbar-color: ${thumbColor} transparent;`,
    `}`,
    `${root} ::-webkit-scrollbar {`,
    `  width: 6px;`,
    `  height: 6px;`,
    `}`,
    `${root} ::-webkit-scrollbar-track {`,
    `  background: transparent;`,
    `}`,
    `${root} ::-webkit-scrollbar-thumb {`,
    `  background-color: ${thumbColor};`,
    `  border-radius: 999px;`,
    `}`,
    `${root} ::-webkit-scrollbar-thumb:hover {`,
    `  background-color: ${thumbHoverColor};`,
    `}`,
  ].join("\n");
}

function syncStyleElement(doc: PccWebDocumentLike, cssText: string): void { // 幂等复用或创建唯一 <style> 节点
  const existing = doc.getElementById(PCC_WEB_STYLE_ID);
  const style = existing ?? doc.createElement("style");
  if (style.textContent !== cssText) {
    style.textContent = cssText;
  }
  if (!existing) {
    style.id = PCC_WEB_STYLE_ID;
    doc.head?.appendChild(style);
  }
}

/**
 * 按严格三门禁（layout.platform === "web" && document && window）挂载 PCC Web 样式，并返回幂等引用计数清理函数。
 */
export function mountPccWebStyles(
  theme: PluginTheme,
  layout?: PluginHostProps["layout"],
  options?: MountPccWebStylesOptions,
): () => void {
  if (layout?.platform !== "web") return () => {};
  const resolvedDoc = options?.doc ?? (typeof document !== "undefined" ? document : undefined);
  const resolvedWin = options?.win ?? (typeof window !== "undefined" ? window : undefined);
  if (!resolvedDoc?.head || resolvedWin === undefined) return () => {};

  const cssText = buildPccWebCss(theme);
  let owners = documentOwners.get(resolvedDoc);
  if (!owners) {
    owners = new Set<StyleOwnerEntry>();
    documentOwners.set(resolvedDoc, owners);
  }

  const entry: StyleOwnerEntry = { getCss: () => cssText };
  owners.add(entry);
  syncStyleElement(resolvedDoc, cssText);

  return () => {
    const activeOwners = documentOwners.get(resolvedDoc);
    if (!activeOwners || !activeOwners.delete(entry)) return;
    const survivor = Array.from(activeOwners).at(-1);
    if (survivor) {
      syncStyleElement(resolvedDoc, survivor.getCss());
      return;
    }
    resolvedDoc.getElementById(PCC_WEB_STYLE_ID)?.remove();
    documentOwners.delete(resolvedDoc);
  };
}

/**
 * 在 ControlCenterScreen 根部挂载 PCC 专属 Web CSS 增强；主题切换时自动热更新，卸载时自动清理。
 */
export function usePccWebStyles(theme: PluginTheme, layout?: PluginHostProps["layout"]): void {
  const themeKey = useMemo(
    () =>
      [
        theme.colors.surface0,
        theme.colors.surface1,
        theme.colors.surface2,
        theme.colors.border,
        theme.colors.foreground,
        theme.colors.foregroundMuted,
        theme.colors.accent,
        theme.colors.statusSuccess,
        theme.colors.statusWarning,
        theme.colors.statusDanger,
      ].join("|"),
    [
      theme.colors.accent,
      theme.colors.border,
      theme.colors.foreground,
      theme.colors.foregroundMuted,
      theme.colors.statusDanger,
      theme.colors.statusSuccess,
      theme.colors.statusWarning,
      theme.colors.surface0,
      theme.colors.surface1,
      theme.colors.surface2,
    ],
  );

  useEffect(() => {
    return mountPccWebStyles(theme, layout);
    // 依据主题色签名与平台信号重建，避免对象引用抖动导致无意义重挂
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [themeKey, layout?.platform]);
}
