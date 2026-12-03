// 改动原因：新增跨端正交布局判定模块（MOB001-T05 / CONTRACT-MOB001-shared-01）；业务背景：将交互形态（移动/紧凑抽屉 vs 桌面宽屏）与 Web DOM 访问安全彻底解耦；影响范围：session-dock 客户端入口与载体渲染模块
declare const document: unknown; // 改动原因：在未启用 DOM lib 的 tsconfig 下声明只读探测用 document；业务背景：仅用于 typeof 运行时存在性校验；影响范围：shared/layout.ts hasWebDom
declare const window: unknown; // 改动原因：在未启用 DOM lib 的 tsconfig 下声明只读探测用 window；业务背景：仅用于 typeof 运行时存在性校验；影响范围：shared/layout.ts hasWebDom

export interface PluginLayoutLike { // 改动原因：定义兼容 @getpaseo/plugin 0.17.5/0.18.1 PluginHostProps["layout"] 的只读布局契约；业务背景：统一接收宿主平台与紧凑模式标志；影响范围：shared/layout.ts 及调用方
  readonly platform: "ios" | "android" | "web"; // 改动原因：声明宿主平台枚举；业务背景：区分原生 ios/android 与 Web/Electron；影响范围：跨端分流判定
  readonly compact: boolean; // 改动原因：声明当前视口是否处于紧凑模式；业务背景：使 Web 窄屏走紧凑交互并触发纯载体清理；影响范围：isMobileOrCompact 与 Dock 分流
}

export type HostLayoutLike = PluginLayoutLike; // 改动原因：导出规格别名 HostLayoutLike 对齐技术方案 §4.2.1；业务背景：统一双插件共享契约命名；影响范围：仅类型别名

export function isMobileOrCompact(layout?: Partial<PluginLayoutLike> | null): boolean { // 改动原因：实现移动或紧凑交互形态判定纯函数；业务背景：在原生端、Web 紧凑态或首帧未就绪时统一保守走紧凑分支；影响范围：session-dock 全端交互分流
  if (!layout) return true; // 改动原因：layout 缺失或首帧尚未注入时保守返回 true；业务背景：阻断未就绪阶段误按桌面宽屏处理；影响范围：isMobileOrCompact
  return layout.platform !== "web" || layout.compact === true; // 改动原因：仅 web 且非 compact 时返回 false，其余全走移动/紧凑路径；业务背景：保持桌面宽屏零改动；影响范围：isMobileOrCompact
}

export function hasWebDom(layout?: Partial<PluginLayoutLike> | null): boolean { // 改动原因：实现 Web DOM 安全访问判定纯函数；业务背景：即使 Android/iOS 宿主注入全局 DOM polyfill 也必须提前短路返回 false；影响范围：client/web.ts 与 index.client.tsx
  return ( // 改动原因：仅当显式为 "web" 且全局 document/window 真实存在时返回 true；业务背景：落实原生端零 DOM/CSS/localStorage 访问红线；影响范围：hasWebDom
    layout?.platform === "web" && // 改动原因：前置严格校验 platform === "web" 短路原生 polyfill；业务背景：阻止 android/ios 误触 DOM；影响范围：hasWebDom
    typeof document !== "undefined" && // 改动原因：校验全局 document 真实可用；业务背景：兼容 Node 无 DOM 环境；影响范围：hasWebDom
    typeof window !== "undefined" // 改动原因：校验全局 window 真实可用；业务背景：避免半残 DOM 替身触发浏览器 API；影响范围：hasWebDom
  );
}
