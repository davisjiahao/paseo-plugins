import { Platform } from "react-native"; // 将 DOM 操作限制在 Electron 和 Web。

const NAV_SELECTOR = '[data-testid="sidebar-nav-scroll"]'; // 宿主导航的滚动容器，位于窗口控制区下方。
const DIVIDER_SELECTOR = '[data-testid="sidebar-nav-separator"]'; // 只匹配导航紧邻的纯分隔线。
const STYLE_ID = "paseo-multi-repo-host-nav-collapse-style"; // 固定 ID 让控制器复用同一个样式节点。
const COLLAPSED_ATTR = "data-paseo-multi-repo-host-nav-collapsed"; // 在文档根上维护共享折叠状态。
const NAV_ITEM_SELECTOR = 'button, [role="button"], a[href], [role="link"]'; // 只读统计可导航的控件。
const COLLAPSED_NAV = `html[${COLLAPSED_ATTR}="true"] ${NAV_SELECTOR}`; // 让宿主重建的同名导航立即匹配规则。
// V2：禁止 display:none !important 导致隐藏节点失活；改用视觉隐藏但 DOM 保持活跃可点击的样式。
const VISUAL_HIDE_DECLARATIONS =
  "position: fixed !important; left: -9999px !important; top: 0 !important; width: 1px !important; height: 1px !important; opacity: 0 !important; overflow: hidden !important; pointer-events: none !important; margin: 0 !important; padding: 0 !important; border: 0 !important;";
const COLLAPSE_RULE = `${COLLAPSED_NAV}, ${COLLAPSED_NAV} + ${DIVIDER_SELECTOR} { ${VISUAL_HIDE_DECLARATIONS} }`; // 仅视觉隐藏导航及紧邻的专用分隔线。

interface HostNavElement { // tsconfig 未启用 DOM 库，只声明控制器用到的能力。
  querySelectorAll(selector: string): { readonly length: number }; // 统计导航条目，无需读取条目内容。
} // 结束宿主元素能力声明。

interface HostNavStyle { // 仅声明样式节点的挂载和卸载所需字段。
  id: string; // 标识可复用的样式节点。
  textContent: string; // 写入折叠 CSS。
  remove(): void; // 卸载样式。
} // 结束样式节点声明。

interface HostNavBody { // 描述观察器和扫描共用的宿主树入口。
  querySelector(selector: string): HostNavElement | null; // 当前宿主可能尚未挂载导航。
} // 结束宿主树声明。

interface HostNavDocument { // 浏览器文档与单测替身共用的接口。
  readonly documentElement: { // 预热不依赖宿主 body 或侧栏视图已挂载。
    setAttribute(name: string, value: string): void; // 更新文档级折叠状态。
    removeAttribute(name: string): void; // 最后一个所有者退出时恢复宿主文档。
  }; // 结束根元素能力声明。
  readonly head: { appendChild(style: HostNavStyle): void } | null; // 仅在 head 可用时挂载样式。
  readonly body: HostNavBody | null; // 仅在 body 可用时扫描和监听。
  readonly defaultView?: { // 从所属窗口读取观察器，便于注入测试替身。
    readonly MutationObserver?: new (callback: () => void) => { // 无观察器时仍可做即时同步。
      observe(target: HostNavBody, options: { childList: boolean; subtree: boolean }): void; // 只监听节点创建、移除和替换。
      disconnect(): void; // 插件卸载时释放 DOM 监听。
    }; // 结束观察器接口声明。
  } | null; // 缺少窗口的文档仍可支持一次即时扫描。
  getElementById(id: string): HostNavStyle | null; // 复用插件的唯一 style 节点。
  createElement(tag: "style"): HostNavStyle; // 创建所需的唯一 DOM 节点。
} // 结束文档能力声明。

declare const document: HostNavDocument | undefined; // 作用域内的最小 Web 声明与现有跨端隔离方式一致。

interface HostNavState { // 通知识别结果，供插件侧边栏判断切换入口能否显示。
  available: boolean; // 当前是否存在匹配的宿主导航。
  itemCount: number; // 供插件 UI 按需提示导航条目数量。
} // 结束宿主导航状态声明。

interface HostNavOptions { // 提供挂载时的状态读取与报告入口。
  getCollapsed(): boolean; // 初始折叠状态来自插件持久化偏好。
  onStateChange(state: HostNavState): void; // 宿主导航重建时同步切换入口。
  doc?: HostNavDocument; // 单测可传入轻量文档和观察器。
} // 结束控制器选项声明。

interface ControllerEntry { // 视图实例和预热共用同一文档的样式所有权。
  readonly getCollapsed: () => boolean; // 交接时读取仍存活实例的最新偏好。
  readonly prewarm?: true; // 区分等待侧栏接手的激活阶段。
} // 结束所有者声明。

const documentOwners = new WeakMap<HostNavDocument, Set<ControllerEntry>>(); // 每份文档独立维护活跃所有者。

function getWebDocument(doc?: HostNavDocument): HostNavDocument | undefined { // 独立预热与侧栏共用跨端守卫。
  return Platform.OS === "web" ? doc ?? (typeof document === "undefined" ? undefined : document) : undefined; // 原生端不读取全局 DOM。
} // 结束跨端文档选择。

function ensureStyleElement(doc: HostNavDocument): void { // 允许所有者复用或补回文档唯一的样式。
  const existing = doc.getElementById(STYLE_ID); // 查询当前样式，避免引用宿主已移除的旧节点。
  const style = existing ?? doc.createElement("style"); // 仅在缺失时创建节点。
  if (style.textContent !== COLLAPSE_RULE) style.textContent = COLLAPSE_RULE; // 复用时只更新不一致的规则。
  if (!existing) { // 新节点需要安装到文档。
    style.id = STYLE_ID; // 为后续同步和卸载保留稳定锚点。
    doc.head?.appendChild(style); // 将规则同步装入文档样式树。
  } // 结束样式安装。
} // 结束幂等样式同步。

function applyCollapsed(doc: HostNavDocument, collapsed: boolean): void { // 将偏好写入当前整份文档。
  ensureStyleElement(doc); // 挂载、偏好同步与所有权交接均修补缺失样式。
  doc.documentElement.setAttribute(COLLAPSED_ATTR, String(collapsed)); // 一次同步即可隐藏现有和后续重建的导航。
} // 结束根状态同步。

function ownCollapse(doc: HostNavDocument, entry: ControllerEntry): () => void { // 注册所有者并返回幂等清理。
  let owners = documentOwners.get(doc); // 尝试复用当前文档的活跃集合。
  if (!owners) { // 第一个所有者初始化集合。
    owners = new Set<ControllerEntry>(); // 按挂载顺序保存当前成员。
    documentOwners.set(doc, owners); // 重叠挂载共享这份集合。
  } // 结束文档所有权初始化。
  if (entry.prewarm && owners.size > 0) return () => {}; // 已有所有者时沿用现有状态，避免热加载抢占。
  for (const owner of owners) { // 侧栏具备持续同步能力后接管预热。
    if (owner.prewarm) owners.delete(owner); // 视图随后退出时允许恢复宿主默认侧栏。
  } // 结束预热交接。
  owners.add(entry); // 管理当前实例的引用，独立于其他实例卸载。
  applyCollapsed(doc, entry.getCollapsed()); // 当前实例建立时立即同步其偏好。

  return () => { // 由所属生命周期释放本次注册。
    if (!owners.delete(entry)) return; // 忽略重复清理和已交接的预热。
    const survivor = Array.from(owners).at(-1); // 仍有重叠挂载时由最近挂载的实例接手。
    if (survivor) { // 存活视图仍需要共享样式和当前折叠状态。
      applyCollapsed(doc, survivor.getCollapsed()); // 读取存活实例的最新值，包含尚未提交到 React 的偏好。
      return; // 保留活跃实例共用的文档资源。
    } // 结束存活所有者交接。
    doc.documentElement.removeAttribute(COLLAPSED_ATTR); // 最后一位退出后恢复宿主原样。
    doc.getElementById(STYLE_ID)?.remove(); // 清理当前安装的共享样式，包括同步时修复过的节点。
    documentOwners.delete(doc); // 释放文档条目供下次独立挂载。
  }; // 结束所有权清理。
} // 结束文档所有权管理。

export function prewarmHostHeaderNavCollapse(collapsed: boolean, doc?: HostNavDocument): () => void { // 插件激活时同步恢复已保存的折叠状态。
  const webDoc = getWebDocument(doc); // 复用侧栏的 Web 平台判断。
  if (!collapsed || !webDoc?.head) return () => {}; // 默认展开和无 DOM 场景保持原样。
  return ownCollapse(webDoc, { getCollapsed: () => collapsed, prewarm: true }); // 持有预热直到侧栏接手或插件卸载。
} // 结束预热入口。

export function createHostHeaderNavCollapseController({ getCollapsed, onStateChange, doc }: HostNavOptions) { // 管理插件 sidebar 生命周期内的宿主导航折叠。
  const webDoc = getWebDocument(doc); // 原生端不读取全局 DOM。
  if (!webDoc?.head || !webDoc.body) { // 原生端或 Web DOM 不可用时安全退出。
    onStateChange({ available: false, itemCount: 0 }); // 告知侧边栏隐藏切换入口。
    return { sync: (_collapsed: boolean) => {}, dispose: () => {} }; // 两个生命周期方法均可安全调用。
  } // 结束无 DOM 降级。

  const { body } = webDoc; // 观察范围沿用当前宿主树。
  const release = ownCollapse(webDoc, { getCollapsed }); // 取得共享样式所有权并同步持久化偏好。
  let lastState: HostNavState | undefined; // 只在可用性或条目数变化时通知 React。
  let scheduled = false; // 合并同一批宿主树变更。
  let disposed = false; // 让卸载前排队的同步任务失效。

  function scan(): void { // CSS 已覆盖重建后的导航，扫描只更新按钮状态。
    const nav = body.querySelector(NAV_SELECTOR); // 识别当前宿主导航，兼容路由重建。
    const available = nav !== null; // 锚点缺失时隐藏插件切换入口。
    const itemCount = nav?.querySelectorAll(NAV_ITEM_SELECTOR).length ?? 0; // 只在当前导航内部读取条目数。
    if (lastState?.available !== available || lastState.itemCount !== itemCount) { // 略过与上一轮相同的宿主状态。
      lastState = { available, itemCount }; // 记录已报告的值。
      onStateChange(lastState); // 通知插件 UI 更新。
    } // 结束状态回传。
  } // 结束宿主入口状态扫描。

  scan(); // 安装后立即回传入口状态，无需等待宿主树变化。
  const Observer = webDoc.defaultView?.MutationObserver; // Web 和 Electron 使用文档所属窗口的观察器。
  const observer = Observer ? new Observer(() => { // 监听宿主的 React 子树重建。
    if (disposed || scheduled) return; // 合并通知并拦截卸载后的回调。
    scheduled = true; // 本轮已安排扫描。
    queueMicrotask(() => { // 同一批变化只触发一次查询和状态同步。
      scheduled = false; // 允许下一批变化调度扫描。
      if (!disposed) scan(); // 跳过卸载前已经排队的任务。
    }); // 结束合并扫描。
  }) : undefined; // 缺观察器时保持即时同步能力。
  observer?.observe(body, { childList: true, subtree: true }); // 只监听节点变化，属性写入不会触发观察回路。

  return { // 由插件组件托管同步与销毁生命周期。
    sync(nextCollapsed: boolean) { // 持久化偏好发生变化时即时更新 DOM。
      if (disposed) return; // 旧实例不得在卸载后写回标记。
      applyCollapsed(webDoc, nextCollapsed); // 立即同步折叠并确保共享样式在位。
      scan(); // 维持侧栏按钮的可用性和计数报告。
    }, // 结束即时同步。
    dispose() { // 插件视图卸载时释放自己的文档所有权。
      if (disposed) return; // 允许组件安全重复调用清理函数。
      disposed = true; // 阻止已排队任务恢复折叠。
      observer?.disconnect(); // 停止观察宿主 DOM。
      release(); // 只在最后一个文档所有者退出时撤回共享状态。
    }, // 结束控制器卸载。
  }; // 完成控制器公开接口。
} // 结束宿主导航折叠控制器。
