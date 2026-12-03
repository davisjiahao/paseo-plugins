// 改动原因：新增跨端正交布局判定模块（MOB001-T01 / CONTRACT-MOB001-shared-01）；业务背景：将交互形态（移动/紧凑抽屉 vs 桌面宽屏）与 DOM 访问能力（Web DOM 是否可用）彻底解耦；影响范围：paseo-multi-repo 全客户端视图与头部入口复用
declare const document: unknown; // 改动原因：在未启用 DOM lib 的 tsconfig 下为本模块声明只读探测用 document（MOB001-T01）；业务背景：仅用于 typeof 运行时存在性判定，不泄露全局类型；影响范围：shared/layout.ts hasWebDom
declare const window: unknown; // 改动原因：在未启用 DOM lib 的 tsconfig 下为本模块声明只读探测用 window（MOB001-T01）；业务背景：仅用于 typeof 运行时存在性判定，不泄露全局类型；影响范围：shared/layout.ts hasWebDom

export interface PluginLayoutLike { // 改动原因：定义兼容 @getpaseo/plugin 0.17.5/0.18.1 PluginHostProps["layout"] 的只读布局契约；业务背景：供侧栏与头部组件统一接收平台与紧凑标志；影响范围：shared/layout.ts 及全部调用方
  readonly platform: "ios" | "android" | "web"; // 改动原因：声明宿主运行平台枚举；业务背景：区分原生 iOS/Android 与 Web/Electron；影响范围：跨端布局与 DOM 能力分流
  readonly compact: boolean; // 改动原因：声明宿主当前是否处于紧凑/抽屉视口；业务背景：支持 Web 窄屏（如 390x844）走移动端一致交互；影响范围：isMobileOrCompact 判定
} // 结束 PluginLayoutLike 接口定义

export type HostLayoutLike = PluginLayoutLike; // 改动原因：导出规格别名 HostLayoutLike 保持与技术方案 §4.2.1 一致；业务背景：兼容后续工单或评审按文档名引用；影响范围：仅类型别名，无运行时开销

export function isMobileOrCompact(layout?: Partial<PluginLayoutLike> | null): boolean { // 改动原因：实现交互形态判定纯函数；业务背景：在 android/ios 或 web+compact 下收敛重复入口与启用移动端交互；影响范围：HeaderItem 去重及后续 T02/T03 侧栏分流
  if (!layout) return true; // 改动原因：缺省或延迟注入 layout 时采用保守门控；业务背景：防止旧宿主或首帧未就绪时误按桌面宽屏处理；影响范围：返回 true 保守走移动/紧凑分支
  return layout.platform !== "web" || layout.compact === true; // 改动原因：非 Web 平台或 Web 紧凑态统一判定为移动/紧凑模式；业务背景：仅 web+!compact 保持既有桌面宽屏行为；影响范围：决定头部入口显隐与后续抽屉逻辑
} // 结束 isMobileOrCompact 函数

export function hasWebDom(layout?: Partial<PluginLayoutLike> | null): boolean { // 改动原因：实现 Web DOM 安全访问判定纯函数；业务背景：确保即使 Android/iOS 宿主注入 DOM polyfill 也不触发浏览器 DOM/localStorage 操作；影响范围：后续跨端焦点恢复与存储路径分流
  return ( // 改动原因：仅在显式 Web 平台且宿主同时存在 document 与 window 时返回 true；业务背景：彻底隔离原生端的模拟 DOM polyfill；影响范围：保护原生客户端不触碰浏览器 API
    layout?.platform === "web" && // 改动原因：前置核验平台必须为 "web"；业务背景：android/ios 即使存在 polyfill 也必须返回 false；影响范围：原生端零 DOM 访问红线
    typeof document !== "undefined" && // 改动原因：核验全局 document 对象真实可用；业务背景：兼容 SSR/Node 单测等无 DOM 环境；影响范围：无 document 时安全返回 false
    typeof window !== "undefined" // 改动原因：核验全局 window 对象真实可用；业务背景：避免仅存在局部 document 替身时误触发 window 操作；影响范围：无 window 时安全返回 false
  ); // 结束布尔表达式返回
} // 结束 hasWebDom 函数
