import assert from "node:assert/strict"; // 验证宿主节点的样式标记和清理结果。
import { registerHooks } from "node:module"; // 复用 Node 单测的 React Native 平台 stub。
import test from "node:test"; // 沿用仓库自带的测试运行器。

const rnStubUrl = new URL("./helpers/react-native-stub.ts", import.meta.url).href; // 在 Node 环境使用可切换平台的现有 stub。
const hooks = registerHooks({ // 只为控制器提供 React Native stub。
  resolve(specifier, context, nextResolve) { // 拦截目标模块的平台依赖。
    if (specifier === "react-native" && context.parentURL?.endsWith("/host-nav-collapse.ts")) { // 保留其他模块的真实解析。
      return { url: rnStubUrl, shortCircuit: true }; // 避免 Node 解析 React Native 的 Flow 源码。
    } // 结束平台依赖特例。
    return nextResolve(specifier, context); // 将其他导入交还给 Node。
  }, // 结束模块解析回调。
}); // 完成测试钩子注册。

const styleId = "paseo-multi-repo-host-nav-collapse-style"; // 用固定 ID 验证样式可复用和卸载。
const collapsedAttr = "data-paseo-multi-repo-host-nav-collapsed"; // 验证展开与折叠状态。

class FakeElement { // 模拟目标元素及其紧邻的兄弟节点。
  readonly attributes = new Map<string, string>(); // 暴露属性以确认清理范围。
  nextElementSibling: FakeElement | null = null; // 保留宿主的相邻关系。
  constructor(readonly testId: string, readonly itemCount = 0) {} // 用简单数据描述浏览器元素。
  matches(selector: string) { return selector === `[data-testid="${this.testId}"]`; } // 仅模拟宿主测试 ID 的精确匹配。
  querySelectorAll() { return { length: this.itemCount }; } // 无需构造导航条目即可验证统计回传。
  setAttribute(name: string, value: string) { this.attributes.set(name, value); } // 模拟写入插件自有属性。
  removeAttribute(name: string) { this.attributes.delete(name); } // 模拟恢复宿主原状。
} // 结束元素替身。

function createFixture(nav: FakeElement | null) { // 构造最小 Web DOM 和可控观察器。
  const styles = new Map<string, FakeStyle>(); // 记录当前 head 中的样式节点。
  class FakeStyle { // 模拟浏览器 style 元素。
    id = ""; // 控制器创建后设置固定 ID。
    textContent = ""; // 收集注入的规则。
    remove() { styles.delete(this.id); } // 模拟从 head 移除节点。
  } // 结束样式替身。
  const observers = new Set<() => void>(); // 同一文档可同时向多个挂载实例投递变化。
  let scans = 0; // 验证同步扫描与突发通知合并。
  const body = { querySelector: (selector: string) => { // 模拟控制器只查宿主导航锚点。
    scans++; // 每次定位目标递增扫描计数。
    return nav?.matches(selector) ? nav : null; // 锚点缺失时返回 null。
  } }; // 结束 body 替身。
  const doc = { // 提供控制器需要的最小 document 接口。
    documentElement: new FakeElement("html"), // 暴露根属性供测试验证预热与清理。
    body, // 暴露可扫描且可观察的宿主树入口。
    head: { appendChild: (style: FakeStyle) => { styles.set(style.id, style); } }, // 记录新挂载的样式。
    getElementById: (id: string) => styles.get(id) ?? null, // 支持已有样式复用。
    createElement: () => new FakeStyle(), // 生成独立的 style 节点。
    defaultView: { MutationObserver: class { // 从 document 所属窗口构造观察器。
      constructor(private readonly callback: () => void) {} // 分别保存各观察器回调。
      observe(target: typeof body, options: unknown) { // 验证观察范围与触发条件。
        assert.equal(target, body); // 在目标缺失时依然能观察后续宿主渲染。
        assert.deepEqual(options, { childList: true, subtree: true }); // 避免插件自身的属性写入触发重扫。
        observers.add(this.callback); // 注册当前实例以接收 DOM 通知。
      } // 结束观察器配置断言。
      disconnect() { observers.delete(this.callback); } // 卸载只解除自己的监听。
    } }, // 结束窗口替身。
  }; // 结束文档替身。
  return { // 向测试提供宿主 DOM 变更与观察手段。
    doc, styles, // 检验 CSS 生命周期。
    get scans() { return scans; }, // 读取扫描次数。
    get observing() { return observers.size > 0; }, // 检验卸载是否停止监听。
    get observerCount() { return observers.size; }, // 验证双实例依次解除监听。
    replaceNav(next: FakeElement | null) { nav = next; }, // 模拟路由切换使原生导航重建。
    notify() { for (const notify of observers) notify(); }, // 向所有活跃观察器发出同一批通知。
  }; // 完成测试场景组装。
} // 结束 fixture 创建器。

test("宿主顶部导航折叠控制器", async (t) => { // 串行共享平台 stub 与控制器模块。
  t.after(() => hooks.deregister()); // 测试完成后卸载 Node 模块解析钩子。
  const { createHostHeaderNavCollapseController: createController, prewarmHostHeaderNavCollapse: prewarm } = await import("../client/sidebar/host-nav-collapse"); // 加载真实控制器。

  await t.test("挂载唯一 CSS 并即时切换导航及紧邻分隔线", () => { // 验证展开、收起、再展开。
    const nav = new FakeElement("sidebar-nav-scroll", 3); // 用当前宿主实际锚点模拟导航。
    const divider = new FakeElement("sidebar-nav-separator"); // 用宿主实际锚点模拟纯分隔线。
    nav.nextElementSibling = divider; // 复现 bundle 中相邻的节点顺序。
    const fixture = createFixture(nav); // 准备最小文档。
    const initialStyle = fixture.doc.createElement(); // 模拟页面已有固定 ID 的样式。
    initialStyle.id = styleId; // 与控制器共享唯一标识。
    fixture.doc.head.appendChild(initialStyle); // 让控制器复用该节点。
    const states: unknown[] = []; // 记录实际传给插件 UI 的状态。
    const controller = createController({ doc: fixture.doc, getCollapsed: () => false, onStateChange: (state) => states.push(state) }); // 从展开态挂载。
    assert.equal(fixture.styles.get(styleId), initialStyle); // 复用既有 style 节点。
    assert.match(initialStyle.textContent, /position:\s*fixed\s*!important/); // V2：使用视觉隐藏保留活 DOM 可交互性
    assert.ok(!/display:\s*none/i.test(initialStyle.textContent), "严禁使用 display:none 隐藏宿主导航");
    const collapsedNav = `html[${collapsedAttr}="true"] [data-testid="sidebar-nav-scroll"]`; // 根状态对新旧导航同步生效。
    assert.ok(initialStyle.textContent.includes(`${collapsedNav}, ${collapsedNav} + [data-testid="sidebar-nav-separator"]`)); // 仅隐藏宿主导航及匹配的紧邻分隔线。
    assert.deepEqual(states, [{ available: true, itemCount: 3 }]); // 同步返回可用性和导航数量。
    for (const collapsed of [false, true, false]) { // 验证每次操作即时反映到 DOM。
      controller.sync(collapsed); // 模拟侧边栏偏好变化。
      assert.equal(fixture.doc.documentElement.attributes.get(collapsedAttr), String(collapsed)); // 根状态即时控制宿主导航和分隔线。
    } // 完成状态反转验证。
    controller.dispose(); // 清理已安装的控制器。
  }); // 结束样式与即时切换用例。

  await t.test("宿主重建后合并扫描并恢复折叠，卸载移除全部自有标记", async () => { // 验证重绑、清理和排队任务失效。
    const oldNav = new FakeElement("sidebar-nav-scroll"); // 初始宿主滚动区。
    const oldDivider = new FakeElement("sidebar-nav-separator"); // 保留旧分隔线以检验卸载清理。
    oldNav.nextElementSibling = oldDivider; // 模拟真实相邻关系。
    const fixture = createFixture(oldNav); // 启动时先绑定旧导航。
    const controller = createController({ doc: fixture.doc, getCollapsed: () => true, onStateChange: () => {} }); // 回读已保存的折叠偏好。
    assert.equal(fixture.doc.documentElement.attributes.get(collapsedAttr), "true"); // 挂载时立即应用已保存状态。
    const nextNav = new FakeElement("sidebar-nav-scroll"); // 宿主重渲染生成新节点。
    const slot = new FakeElement("sidebar-view-slot"); // 模拟分隔线缺失时下一个元素是插件视图。
    nextNav.nextElementSibling = slot; // 确保误匹配将影响插件入口并被测试捕获。
    fixture.replaceNav(nextNav); // 将 DOM 锚点切换为新节点。
    assert.equal(fixture.doc.documentElement.attributes.get(collapsedAttr), "true"); // 等待观察器前，已有根规则立即匹配新导航。
    fixture.notify(); // 第一条宿主树变化排入微任务。
    fixture.notify(); // 同一批突发变化应合并。
    const scansBeforeMutation = fixture.scans; // 记录重扫前的查询次数。
    await Promise.resolve(); // 等待已排入的同步逻辑。
    assert.equal(fixture.scans, scansBeforeMutation + 1); // 同一批通知仅重扫一次。
    assert.equal(nextNav.attributes.size, 0); // 重建无需向宿主导航写入任何属性。
    assert.equal(oldNav.attributes.size, 0); // 解绑时立即清除旧导航的全部自有标记。
    assert.equal(oldDivider.attributes.size, 0); // 移除旧分隔线上的全部自有标记。
    assert.equal(slot.attributes.size, 0); // 非分隔线的邻接元素始终安全。
    fixture.notify(); // 模拟卸载前尚未执行的一次通知。
    controller.dispose(); // 卸载须立即停止观察并恢复 DOM。
    await Promise.resolve(); // 让卸载前排队的任务有机会执行。
    controller.sync(true); // 卸载后的同步调用也应无操作。
    assert.equal(fixture.observing, false); // 观察器已断开。
    assert.equal(fixture.styles.size, 0); // 移除唯一的注入样式。
    assert.equal(fixture.doc.documentElement.attributes.size, 0); // 卸载后不残留根折叠属性。
  }); // 结束重绑和彻底清理用例。

  for (const firstDisposed of ["A", "B"] as const) { // 两种重叠挂载卸载顺序共享同样的契约。
    await t.test(`${firstDisposed} 先卸载时保留另一实例的 CSS 和最新偏好`, async () => { // 重现共享样式被过早清理的故障。
      const nav = new FakeElement("sidebar-nav-scroll"); // 两个视图操作同一宿主导航。
      const fixture = createFixture(nav); // 两个实例共用文档和样式表。
      const prefs = { A: true, B: true }; // 模拟每个实例能读取其最新偏好。
      const root = fixture.doc.documentElement.attributes; // 检查实际生效的共享根状态。
      const mount = (name: keyof typeof prefs) => createController({ doc: fixture.doc, getCollapsed: () => prefs[name], onStateChange: () => {} }); // 用相同文档创建独立控制器。
      const instances = { A: mount("A"), B: mount("B") }; // A 先挂载，B 随后重叠挂载。
      const style = fixture.styles.get(styleId); // 留存共享节点以验证中间卸载的复用。
      assert.equal(fixture.observerCount, 2); // 每个实例拥有独立观察器。
      const survivor = firstDisposed === "A" ? "B" : "A"; // 找出本轮存活的实例。
      prefs[survivor] = false; // 模拟存活实例的偏好已更新，React 同步尚未执行。
      fixture.notify(); // 模拟卸载时两位观察器各有待执行任务。
      instances[firstDisposed].dispose(); // 只释放先退出的实例。
      assert.equal(fixture.styles.get(styleId), style); // 存活实例继续使用同一个样式节点。
      assert.equal(fixture.observerCount, 1); // 保留另一实例自己的观察器。
      assert.equal(root.get(collapsedAttr), "false"); // 交接应立即读取存活实例的最新偏好。
      await Promise.resolve(); // 让已排队的观察器回调执行。
      assert.equal(root.get(collapsedAttr), "false"); // 迟到回调不能恢复已过期的折叠状态。
      style?.remove(); // 模拟宿主移除共享 CSS。
      instances[survivor].sync(true); // 存活实例继续折叠并重装 CSS。
      assert.ok(fixture.styles.get(styleId)); // 同步会自愈丢失的样式。
      assert.equal(root.get(collapsedAttr), "true"); // 确认存活实例仍能折叠。
      instances[survivor].sync(false); // 存活实例还能还原宿主导航。
      assert.equal(root.get(collapsedAttr), "false"); // 确认展开即时生效。
      instances[survivor].dispose(); // 最后一个实例退出时释放文档。
      assert.equal(fixture.observerCount, 0); // 所有观察器已关闭。
      assert.equal(fixture.styles.size, 0); // 唯一共享样式已移除。
      assert.equal(root.size, 0); // 根折叠状态已彻底移除。
      assert.equal(nav.attributes.size, 0); // 宿主导航没有残留自定义属性。
    }); // 结束一种双实例卸载顺序。
  } // 结束两种卸载顺序验证。

  await t.test("插件预热同步隐藏导航并在侧栏接手后释放所有权", () => { // 覆盖激活到侧栏挂载的空窗期与两类卸载。
    const fixture = createFixture(null); // 模拟激活时宿主导航尚未渲染。
    const root = fixture.doc.documentElement.attributes; // 读取将作用于未来导航的根状态。
    assert.equal(typeof prewarm, "function"); // 插件入口需要可同步调用的预热函数。
    prewarm(false, fixture.doc)(); // 未折叠的偏好不安装预热样式。
    assert.equal(fixture.styles.size, 0); // 默认展开不改宿主文档。
    const releaseBeforeMount = prewarm(true, fixture.doc); // 启动预热但不挂载侧栏。
    assert.equal(root.get(collapsedAttr), "true"); // 激活当下即可应用折叠。
    assert.equal(fixture.styles.size, 1); // 样式无需等待 React 视图。
    assert.equal(fixture.observerCount, 0); // 预热只需根属性和 CSS。
    releaseBeforeMount(); // 插件可先于视图挂载而被卸载。
    assert.equal(root.size, 0); // 无存活实例时恢复根状态。
    assert.equal(fixture.styles.size, 0); // 无存活实例时清理共享 CSS。
    const release = prewarm(true, fixture.doc); // 模拟实际的激活到挂载切换。
    const warmedStyle = fixture.styles.get(styleId); // 记住预热期间的唯一节点。
    const controller = createController({ doc: fixture.doc, getCollapsed: () => true, onStateChange: () => {} }); // 侧栏接手同一折叠偏好。
    const releaseOverlapping = prewarm(true, fixture.doc); // 模拟热加载期间另一插件实例开始激活。
    release(); // 插件旧预热清理时已有活跃侧栏。
    assert.equal(root.get(collapsedAttr), "true"); // 较早生命周期的清理不影响视图。
    assert.equal(fixture.styles.get(styleId), warmedStyle); // 侧栏复用预热节点。
    controller.dispose(); // 切走插件侧栏应恢复宿主菜单。
    assert.equal(root.size, 0); // 预热所有权已交接，退出侧栏后没有残留。
    assert.equal(fixture.styles.size, 0); // 样式由最后的视图负责清理。
    releaseOverlapping(); // 后续插件清理是幂等操作。
  }); // 结束预热生命周期测试。

  await t.test("锚点缺失时报告不可用，后续出现或移除时更新入口状态", async () => { // 验证宿主升级或路由切换时的降级。
    const fixture = createFixture(null); // 初始没有宿主导航。
    const states: unknown[] = []; // 顺序记录 UI 可用性回调。
    const controller = createController({ doc: fixture.doc, getCollapsed: () => true, onStateChange: (state) => states.push(state) }); // 在缺少锚点时仍可安全挂载。
    assert.deepEqual(states, [{ available: false, itemCount: 0 }]); // 当前无法渲染切换入口。
    const nav = new FakeElement("sidebar-nav-scroll", 1); // 模拟宿主稍后渲染导航。
    fixture.replaceNav(nav); // 重新加入锚点。
    fixture.notify(); // 通知控制器重扫。
    await Promise.resolve(); // 等待导航自动绑定。
    fixture.replaceNav(null); // 再次移除锚点。
    fixture.notify(); // 通知控制器撤销入口。
    await Promise.resolve(); // 等待不可用状态回传。
    assert.deepEqual(states, [{ available: false, itemCount: 0 }, { available: true, itemCount: 1 }, { available: false, itemCount: 0 }]); // 入口随宿主锚点恢复和消失。
    assert.equal(nav.attributes.size, 0); // 锚点消失时清除旧节点属性。
    controller.dispose(); // 释放观察器及样式。
  }); // 结束锚点缺失降级用例。

  await t.test("iOS、Android 和缺少 document 的 Web 都安全返回空操作", () => { // 验证平台守卫和无 DOM 环境。
    const nav = new FakeElement("sidebar-nav-scroll"); // 即使传入文档也不能改动原生端。
    const fixture = createFixture(nav); // 模拟 DOM 能力存在但平台不允许。
    try { // 确保测试结束后恢复平台 stub。
      for (const platform of ["ios", "android", "web"]) { // 覆盖两个原生平台及无 document 的 Web 环境。
        Object.defineProperty(globalThis, "__PASEO_TEST_PLATFORM_OS__", { value: platform, configurable: true }); // 控制 Platform.OS 返回值。
        const states: unknown[] = []; // 记录降级报告。
        const controller = createController({ doc: platform === "web" ? undefined : fixture.doc, getCollapsed: () => true, onStateChange: (state) => states.push(state) }); // 原生端显式传入模拟 DOM。
        controller.sync(true); // 空控制器允许安全调用同步。
        controller.dispose(); // 空控制器允许安全卸载。
        assert.deepEqual(states, [{ available: false, itemCount: 0 }]); // UI 应隐藏切换入口。
      } // 完成各平台验证。
    } finally { // 恢复共享测试环境。
      Reflect.deleteProperty(globalThis, "__PASEO_TEST_PLATFORM_OS__"); // 让 stub 回到默认 Web 平台。
    } // 结束平台切换保护。
    assert.equal(fixture.scans, 0); // 原生端不扫描 DOM。
    assert.equal(fixture.styles.size, 0); // 原生端不插入样式。
    assert.equal(fixture.observing, false); // 原生端不安装观察器。
    assert.equal(nav.attributes.size, 0); // 原生端不标记宿主节点。
  }); // 结束跨平台测试。
}); // 结束控制器测试套件。
