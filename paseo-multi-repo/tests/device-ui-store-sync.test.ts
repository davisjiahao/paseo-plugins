import assert from "node:assert/strict"; // 引入严格断言校验移动端设备级 UI 持久化全链路行为
import fs from "node:fs/promises"; // 引入异步文件系统读取 paseo-plugin.json 与入口组件源码做契约断言
import { registerHooks } from "node:module"; // 引入模块钩子在 Node 单测中 stub react-native 平台依赖
import path from "node:path"; // 引入路径工具定位插件清单与源码绝对路径
import test from "node:test"; // 引入 Node 原生测试运行器与既有单测保持一致
import { fileURLToPath } from "node:url"; // 引入 URL 转路径工具保证跨目录运行稳定

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."); // 定位 paseo-multi-repo 插件根目录
let mockPlatformOs: "web" | "ios" | "android" = "ios"; // 可切换平台标识，覆盖 iOS/Android 与 Web 端行为差异
const rnStubUrl = new URL("./helpers/react-native-stub.ts", import.meta.url).href; // 复用仓库既有 react-native 平台 stub

const hooks = registerHooks({ // 拦截 client 下模块导入 react-native，避免 Node 解析 Flow 语法失败
  resolve(specifier, context, nextResolve) { // 自定义模块解析回调
    if (specifier === "react-native" && context.parentURL?.includes("/client/")) { // 仅拦截客户端源码对 react-native 的依赖
      return { // 短路返回测试用平台 stub
        url: rnStubUrl, // 指向 react-native-stub.ts
        shortCircuit: true, // 阻止继续解析真实 react-native 包
      }; // 结束短路返回
    } // 结束 react-native 拦截分支
    return nextResolve(specifier, context); // 其余模块走默认解析链
  }, // 结束 resolve 钩子
}); // 完成模块钩子注册

Object.defineProperty(globalThis, "__PASEO_TEST_PLATFORM_OS__", { // 将动态平台值暴露给 react-native-stub 读取
  get: () => mockPlatformOs, // 每次读取 Platform.OS 时返回当前测试设定的平台
  configurable: true, // 允许后续测试或清理重新配置
}); // 完成平台全局属性定义

interface FakeStorageWindow { // 定义 Web 端回归测试所需的最小 window.localStorage 替身接口
  readonly writes: Array<{ readonly key: string; readonly value: string }>; // 记录全部 localStorage.setItem 调用用于防误写断言
  readonly localStorage: { // 模拟浏览器 localStorage 最小读写接口
    getItem(key: string): string | null; // 按 key 读取已存储字符串
    setItem(key: string, value: string): void; // 按 key 写入字符串并追加写盘审计记录
  }; // 结束 localStorage 声明
} // 结束 FakeStorageWindow 接口

function installFakeWindow(initial?: Record<string, string>): FakeStorageWindow { // 安装可控的全局 window.localStorage 替身
  const data = new Map<string, string>(Object.entries(initial ?? {})); // 初始化内存键值表
  const writes: Array<{ readonly key: string; readonly value: string }> = []; // 记录写盘调用轨迹
  const fake: FakeStorageWindow = { // 组装伪造 window 对象
    writes, // 暴露写盘审计数组
    localStorage: { // 构造 localStorage 替身
      getItem: (key) => data.get(key) ?? null, // 读取指定键值
      setItem: (key, value) => { // 写入指定键值并记录审计日志
        data.set(key, value); // 更新内存映射
        writes.push({ key, value }); // 追加写盘记录供断言校验
      }, // 结束 setItem
    }, // 结束 localStorage 构造
  }; // 结束 fake 对象构造
  Object.defineProperty(globalThis, "window", { // 挂载到 globalThis.window 供 client/web.ts 访问
    value: fake, // 指向替身对象
    configurable: true, // 允许测试结束后删除
    writable: true, // 允许覆盖
  }); // 完成 globalThis.window 注入
  return fake; // 返回替身句柄供用例读写与断言
} // 结束 installFakeWindow

function waitMs(ms: number): Promise<void> { // 轻量真实延时辅助，用于验证 250-300ms 防抖合批与串行写盘
  return new Promise((resolve) => setTimeout(resolve, ms)); // 使用原生定时器等待指定毫秒
} // 结束 waitMs

interface MockSettingsState { // 构造与 contracts.d.ts 中 SettingsState 精确对齐的可控测试状态
  status: "loading" | "error" | "invalid" | "ready"; // 当前设置状态机阶段
  values?: Record<string, unknown>; // ready 态下的设置文档值
  revision?: string; // ready / invalid 态下的文档版本号
  error?: string; // error / invalid 态下的错误说明
  saving: boolean; // 是否处于保存进行中
  saveError: string | null; // 最近一次保存错误信息
  save: (values: Record<string, unknown>, revision: string) => Promise<boolean>; // 按 revision 保存整份设置文档
  reload: () => Promise<void>; // 重新加载远端/本地持久化最新文档与 revision
} // 结束 MockSettingsState 接口

test("移动端设备级 UI Store 持久化与 Paseo 版本要求降级", async (t) => { // 聚合全部 TDD 验收用例并统一管理钩子与全局状态清理
  t.after(() => { // 测试套件结束时释放模块钩子与全局替身，避免污染其他测试文件
    hooks.deregister(); // 注销 react-native 解析钩子
    Reflect.deleteProperty(globalThis, "window"); // 清理全局 window 替身
  }); // 结束套件级清理

  await t.test("(a) paseo-plugin.json 降至 >=0.17.5、UiDeviceSettingsSchema.parse({}) 完整默认值且不注册于服务端", async () => { // 验证清单版本、Schema 默认值与零服务端改动约束
    const manifestRaw = await fs.readFile(path.join(PLUGIN_ROOT, "paseo-plugin.json"), "utf8"); // 读取插件清单文件内容
    const manifest = JSON.parse(manifestRaw) as { requirements?: { paseo?: string } }; // 反序列化清单 JSON
    assert.equal(manifest.requirements?.paseo, ">=0.17.5"); // 断言 Paseo 宿主最低版本已降至 >=0.17.5

    const schemaModule = await import("../shared/schema"); // 动态加载共享 Schema 模块
    assert.equal(schemaModule.deviceUiSettings.id, "ui_state"); // 校验设备级设置 ID 为 ui_state
    assert.equal(schemaModule.deviceUiSettings.scope, "device"); // 校验作用域为 device（客户端本地持久化）
    assert.equal(schemaModule.deviceUiSettings.version, 1); // 校验 schema 版本号为 1

    const defaults = schemaModule.UiDeviceSettingsSchema.parse({}); // 模拟新设备空对象 {} 经宿主 parseAsync({}) 解析
    assert.deepEqual(defaults, { // 断言全部 14 个设备持久化字段均具备合法完整默认值
      collapsedProjects: {}, // 项目折叠表默认空对象
      collapsedProjectGroups: {}, // 统一列表项目分组折叠表默认空对象
      collapsedMultiWorkspaces: {}, // 多仓工作区折叠表默认空对象
      collapsedMultiRepos: {}, // 多仓子仓折叠表默认空对象
      expandedParentAgents: {}, // 父会话展开表默认空对象
      collapsedParentAgents: {}, // MRH-001 父会话显式折叠表默认空对象
      expandedParentWorkspaces: {}, // MRH-001 嵌套父工作区展开表默认空对象
      collapsedParentWorkspaces: {}, // MRH-001 嵌套父工作区显式折叠表默认空对象
      focusedRepoByWorkspace: {}, // 工作区聚焦子仓表默认空对象
      diffViewMode: "unified", // Diff 视图模式默认 unified
      diffWrapLines: true, // Diff 自动折行默认 true
      toolbarCollapsed: false, // 工具栏默认展开
      singleRepoIsolationMode: "branch-off", // 单仓默认隔离模式为 branch-off
      lastSessionSelection: null, // 上次新建会话选择默认 null
    }); // 结束 14 字段默认值断言
    assert.equal("hostHeaderNavCollapsed" in defaults, false); // 严禁包含仅限 Web DOM 的 hostHeaderNavCollapsed

    const parsedTwice = schemaModule.UiDeviceSettingsSchema.parse({}); // 再次解析空对象验证默认引用独立不互相污染
    parsedTwice.collapsedProjects["h1:p1"] = true; // 修改第二次解析出的对象
    assert.deepEqual(schemaModule.UiDeviceSettingsSchema.parse({}).collapsedProjects, {}); // 第三次解析仍为干净空对象

    const serverEntrySource = await fs.readFile(path.join(PLUGIN_ROOT, "index.server.ts"), "utf8"); // 读取服务端入口源码
    assert.equal(serverEntrySource.includes("deviceUiSettings"), false); // 禁止在 index.server.ts 中注册 scope: "device" 设置
  }); // 结束用例 (a)

  const store = await import("../client/store/ui-store"); // 动态加载真实 ui-store 模块
  const syncBridge = await import("../client/store/use-device-ui-store-sync"); // 动态加载 React 桥接模块

  await t.test("(b) 非 Web 水合恢复 11 个设备字段，保留内存排序与导航偏好且不回写", async () => { // 验证通用设备文档的水合边界与防回环保护。
    mockPlatformOs = "ios"; // 切换模拟平台为 iOS 移动端
    const fakeWin = installFakeWindow(); // 注入伪造 window 用于监控是否误写 localStorage
    store.resetDeviceUiStoreSyncForTest(); // 清空设备同步调度器状态
    store.resetUiStoreForTest(); // 重置内存快照至默认态

    store.setHostHeaderNavCollapsed(true); // 预设仅 Web 有效的内存值，验证设备水合绝不覆盖该字段
    store.setSidebarSortMode("recent_activity"); // 预设内存排序值，验证通用设备文档与独立排序隔离。
    let saveCalls = 0; // 记录水合期间是否误触发 save
    const binding = store.bindDeviceUiStorePersistence({ // 绑定一个活跃持久化端点监控写盘
      getState: () => ({ // 返回 ready 状态 mock
        status: "ready", // 已就绪状态
        revision: "rev-1", // 初始版本号
        values: {}, // 初始文档值
        saving: false, // 非保存中
        saveError: null, // 无错误
        save: async () => { // 监听是否发生冗余写盘
          saveCalls += 1; // 递增保存计数
          return true; // 返回成功
        }, // 结束 save mock
        reload: async () => {}, // 空重载实现
      }), // 结束 getState
    }); // 完成端点绑定

    let notifyCount = 0; // 统计 store 订阅通知次数
    const unsub = store.subscribeUiStore(() => { // 订阅 ui-store 变更
      notifyCount += 1; // 记录通知次数
    }); // 结束订阅

    try { // 确保异常时清理订阅与端点
      store.hydrateUiStoreFromDeviceSettings({ // 注入包含全部 11 个字段的持久化快照与恶意 Web 字段
        collapsedProjects: { "host-a:proj-1": true, bad: false }, // 含坏值待清洗
        collapsedProjectGroups: { "host-a:git:/a": true }, // 项目分组折叠态
        collapsedMultiWorkspaces: { "host-a:ws-1": true }, // 多仓工作区折叠态
        collapsedMultiRepos: { "host-a:ws-1:repo-1": true }, // 多仓子仓折叠态
        expandedParentAgents: { "host-a:ag-1": true }, // 父会话展开态
        focusedRepoByWorkspace: { "host-a:ws-1": "repo-1" }, // 聚焦子仓映射
        diffViewMode: "split", // Diff 分栏视图
        diffWrapLines: false, // 关闭自动折行
        toolbarCollapsed: true, // 折叠工具栏
        singleRepoIsolationMode: "local", // 单仓本地直开模式
        lastSessionSelection: { kind: "custom", provider: "codex", model: "gpt-5" }, // 上次会话选型
        sidebarSortMode: "name", // 旧试验文档的排序字段不可覆盖内存状态。
        hostHeaderNavCollapsed: false, // 刻意夹带 Web 字段测试隔离保护
      }); // 完成设备水合

      const snap = store.getUiStoreSnapshot(); // 读取水合后的内存快照
      assert.equal(notifyCount, 1); // 水合应触发一次订阅通知驱动界面刷新
      assert.deepEqual(snap.collapsedProjects, { "host-a:proj-1": true }); // 校验字段 1 恢复且已清洗坏值
      assert.deepEqual(snap.collapsedProjectGroups, { "host-a:git:/a": true }); // 校验字段 2 恢复
      assert.deepEqual(snap.collapsedMultiWorkspaces, { "host-a:ws-1": true }); // 校验字段 3 恢复
      assert.deepEqual(snap.collapsedMultiRepos, { "host-a:ws-1:repo-1": true }); // 校验字段 4 恢复
      assert.deepEqual(snap.expandedParentAgents, { "host-a:ag-1": true }); // 校验字段 5 恢复
      assert.deepEqual(snap.focusedRepoByWorkspace, { "host-a:ws-1": "repo-1" }); // 校验字段 6 恢复
      assert.equal(snap.diffViewMode, "split"); // 校验字段 7 恢复
      assert.equal(snap.diffWrapLines, false); // 校验字段 8 恢复
      assert.equal(snap.toolbarCollapsed, true); // 校验字段 9 恢复
      assert.equal(snap.singleRepoIsolationMode, "local"); // 校验字段 10 恢复
      assert.deepEqual(snap.lastSessionSelection, { kind: "custom", provider: "codex", model: "gpt-5" }); // 校验字段 11 恢复
      assert.equal(snap.sidebarSortMode, "recent_activity"); // 通用设备水合保留内存排序值。
      assert.equal(snap.hostHeaderNavCollapsed, true); // 校验 Web 专属字段未被水合覆写
      assert.equal(fakeWin.writes.length, 0); // 非 Web 水合绝不调用 localStorage.setItem

      const serialized = store.serializeDeviceUiState(snap); // 测试 serializeDeviceUiState 输出结构
      assert.equal("hostHeaderNavCollapsed" in serialized, false); // 序列化结果不含 Web 专属字段
      assert.equal("sidebarSortMode" in serialized, false); // 通用设备持久化只写原来十一项偏好。
      assert.equal(serialized.diffViewMode, "split"); // 序列化结果准确反映最新设备偏好

      await waitMs(320); // 等待超过防抖周期确认纯净水合不会触发保存死循环
      assert.equal(saveCalls, 0); // 无脏字段水合严禁回写持久化
    } finally { // 释放本用例订阅与端点
      unsub(); // 解除 store 订阅
      binding.dispose(); // 卸载持久化端点
      store.resetDeviceUiStoreSyncForTest(); // 重置调度器状态
    } // 结束清理
  }); // 结束用例 (b)

  await t.test("(c) 水合前用户抢先修改受 dirtyFields 保护不被覆写，合并历史字段后自动补写落盘", async () => { // 验证冷启动竞态下用户先操作后水合的数据安全
    mockPlatformOs = "android"; // 使用 Android 验证通用非 Web 路径
    store.resetDeviceUiStoreSyncForTest(); // 重置同步状态
    store.resetUiStoreForTest(); // 重置内存状态

    const savedPayloads: Array<{ readonly values: Record<string, unknown>; readonly revision: string }> = []; // 收集写盘载荷
    const mockState: MockSettingsState = { // 初始处于 loading 态模拟 AsyncStorage 尚未返回
      status: "loading", // 异步读取中
      saving: false, // 非保存中
      saveError: null, // 无保存错误
      save: async (values, revision) => { // 模拟保存落盘并推进版本号
        savedPayloads.push({ values, revision }); // 记录落盘内容
        mockState.revision = "rev-2"; // 成功后推进 revision
        return true; // 返回保存成功
      }, // 结束 save
      reload: async () => {}, // 空重载实现
    }; // 结束 mockState

    const binding = store.bindDeviceUiStorePersistence({ getState: () => mockState }); // 注册端点

    try { // 确保异常时清理端点
      store.setDiffViewMode("split"); // 水合完成前用户抢先修改 diffViewMode
      store.toggleToolbarCollapsed(); // 水合完成前用户抢先折叠工具栏

      await waitMs(320); // 等待超过防抖窗口，确认未水合前绝不提前覆写磁盘
      assert.equal(savedPayloads.length, 0); // 水合前不得触发 save 防止清空历史字段

      mockState.status = "ready"; // 模拟 AsyncStorage 水合就绪
      mockState.revision = "rev-1"; // 赋予磁盘当前版本号
      store.hydrateUiStoreFromDeviceSettings({ // 注入历史持久化数据（与用户抢先修改存在冲突字段与非冲突字段）
        collapsedProjects: { "host-a:proj-old": true }, // 未脏历史字段应被合并保留
        diffViewMode: "unified", // 已脏字段不得覆写用户抢先选择的 split
        toolbarCollapsed: false, // 已脏字段不得覆写用户抢先折叠的 true
        diffWrapLines: false, // 未脏历史字段应被合并保留
      }); // 完成水合合并
      binding.notifyUpdated(); // 通知端点状态变为 ready

      const merged = store.getUiStoreSnapshot(); // 检查水合后内存快照
      assert.deepEqual(merged.collapsedProjects, { "host-a:proj-old": true }); // 历史未脏字段已恢复
      assert.equal(merged.diffWrapLines, false); // 历史未脏字段已恢复
      assert.equal(merged.diffViewMode, "split"); // 抢先修改受 dirtyFields 保护未被覆写
      assert.equal(merged.toolbarCollapsed, true); // 抢先修改受 dirtyFields 保护未被覆写

      await waitMs(320); // 等待水合后自动补写落盘的防抖调度完成
      assert.equal(savedPayloads.length, 1); // 合并后应补写落盘 1 次
      assert.equal(savedPayloads[0]?.revision, "rev-1"); // 使用当前最新 revision 保存
      assert.deepEqual(savedPayloads[0]?.values.collapsedProjects, { "host-a:proj-old": true }); // 落盘含历史恢复字段
      assert.equal(savedPayloads[0]?.values.diffViewMode, "split"); // 落盘含用户抢先修改字段
      assert.equal(savedPayloads[0]?.values.toolbarCollapsed, true); // 落盘含用户抢先修改字段
      assert.equal(savedPayloads[0]?.values.diffWrapLines, false); // 落盘含历史恢复字段
    } finally { // 释放端点与重置状态
      binding.dispose(); // 卸载端点
      store.resetDeviceUiStoreSyncForTest(); // 清理定时器和状态
    } // 结束清理
  }); // 结束用例 (c)

  await t.test("(d) 连续变更 250-300ms 防抖合批、inFlight 串行队列、多端点去重与卸载自动交接", async () => { // 验证高频交互性能与三入口并发挂载安全性
    mockPlatformOs = "ios"; // 切换至 iOS 移动端
    store.resetDeviceUiStoreSyncForTest(); // 重置同步状态
    store.resetUiStoreForTest(); // 重置内存状态

    let activeInFlight = 0; // 记录当前并发执行中的 save 数量用于断言严格串行
    let maxConcurrentSaves = 0; // 记录历史最大并发 save 数量
    const firstSaveGate: { release: (() => void) | null } = { release: null }; // 用对象容器持有首次 save 门控释放回调，避免 TS 控制流窄化为 never
    const endpointASaves: Array<Record<string, unknown>> = []; // 记录端点 A（如 Sidebar）写盘次数
    const endpointBSaves: Array<Record<string, unknown>> = []; // 记录端点 B（如 ChangesPanel）写盘次数
    let revCounter = 1; // 共享递增 revision 模拟设备持久化版本号

    const stateA: MockSettingsState = { // 构造端点 A 状态
      status: "ready", // 就绪态
      revision: "rev-1", // 初始版本
      saving: false, // 非保存中
      saveError: null, // 无错误
      save: async (values) => { // 首次 save 挂起等待门控释放以验证串行排队
        activeInFlight += 1; // 进入 inFlight
        maxConcurrentSaves = Math.max(maxConcurrentSaves, activeInFlight); // 记录峰值并发
        endpointASaves.push(values); // 记录端点 A 写入快照
        if (endpointASaves.length === 1) { // 首次写盘挂起等待门控释放以验证串行排队
          await new Promise<void>((resolve) => { // 等待外部释放
            firstSaveGate.release = resolve; // 保存释放句柄至门控容器
          }); // 结束等待
        } // 结束首次门控
        revCounter += 1; // 推进版本
        stateA.revision = `rev-${revCounter}`; // 同步更新 A 版本
        stateB.revision = `rev-${revCounter}`; // 同步更新 B 版本
        activeInFlight -= 1; // 离开 inFlight
        return true; // 保存成功
      }, // 结束端点 A save
      reload: async () => {}, // 空重载
    }; // 结束 stateA

    const stateB: MockSettingsState = { // 构造端点 B 状态（同时挂载应被去重，A 卸载后应接管）
      status: "ready", // 就绪态
      revision: "rev-1", // 初始版本
      saving: false, // 非保存中
      saveError: null, // 无错误
      save: async (values) => { // 端点 B 写盘记录
        activeInFlight += 1; // 进入 inFlight
        maxConcurrentSaves = Math.max(maxConcurrentSaves, activeInFlight); // 记录峰值并发
        endpointBSaves.push(values); // 记录端点 B 写入快照
        revCounter += 1; // 推进版本
        stateB.revision = `rev-${revCounter}`; // 推进版本
        activeInFlight -= 1; // 离开 inFlight
        return true; // 保存成功
      }, // 结束端点 B save
      reload: async () => {}, // 空重载
    }; // 结束 stateB

    const bindingA = store.bindDeviceUiStorePersistence({ getState: () => stateA }); // 挂载端点 A
    const bindingB = store.bindDeviceUiStorePersistence({ getState: () => stateB }); // 同时挂载端点 B
    store.hydrateUiStoreFromDeviceSettings({}); // 完成首次水合

    try { // 确保异常时清理全部端点
      // 1) 短时间连续触发 5 次变更，应在防抖窗口内合批为 1 次 save，且仅由活跃端点 A 执行
      store.toggleProject("h1:p1"); // 变更 1
      store.toggleMultiWorkspace("h1:ws1"); // 变更 2
      store.setFocusedRepo("h1:ws1", "repo-api"); // 变更 3
      store.setDiffViewMode("split"); // 变更 4
      store.setSingleRepoIsolationMode("checkout-branch"); // 变更 5

      await waitMs(120); // 尚未到达 250ms 防抖阈值时不应提前写盘
      assert.equal(endpointASaves.length, 0); // 防抖期内尚未写盘
      assert.equal(endpointBSaves.length, 0); // 备选端点不应写盘

      await waitMs(200); // 跨过 250-300ms 防抖窗口后触发首次合批写盘
      assert.equal(endpointASaves.length, 1); // 5 次连续改动合批为 1 次 save
      assert.equal(endpointBSaves.length, 0); // 多端点去重：端点 B 未重复写盘
      assert.equal(endpointASaves[0]?.diffViewMode, "split"); // 首包已包含合批后的全部状态
      assert.equal(endpointASaves[0]?.singleRepoIsolationMode, "checkout-branch"); // 首包已包含单仓模式

      // 2) 在首次 save 仍在 inFlight 时产生新变更，必须串行排队，不可并发触发第 2 次 save
      store.setDiffWrapLines(false); // inFlight 期间新增变更
      await waitMs(300); // 即使超过防抖窗口，inFlight 未结束前也不允许并发写盘
      assert.equal(endpointASaves.length, 1); // 仍只有首包在执行
      assert.equal(maxConcurrentSaves, 1); // 峰值并发严格为 1

      firstSaveGate.release?.(); // 释放首次 save 门控
      await waitMs(320); // 等待尾随变更经串行队列完成第 2 次写盘
      assert.equal(endpointASaves.length, 2); // 尾随变更已串行补写落盘
      assert.equal(endpointASaves[1]?.diffWrapLines, false); // 第 2 次写盘包含最新状态
      assert.equal(endpointBSaves.length, 0); // 端点 A 未卸载前端点 B 始终静默
      assert.equal(maxConcurrentSaves, 1); // 全程峰值并发严格为 1

      // 3) 活跃端点 A 卸载后，自动交接给剩余已注册端点 B 承接后续写盘
      bindingA.dispose(); // 卸载端点 A（模拟 Sidebar 关闭或切换）
      store.setLastSessionSelection({ kind: "profile", profileId: "worker-agy-neon" }); // 触发新的持久化变更
      await waitMs(320); // 等待端点 B 防抖落盘
      assert.equal(endpointASaves.length, 2); // 已卸载的端点 A 不再被调用
      assert.equal(endpointBSaves.length, 1); // 接管后的端点 B 成功落盘 1 次
      assert.deepEqual(endpointBSaves[0]?.lastSessionSelection, { kind: "profile", profileId: "worker-agy-neon" }); // 落盘内容准确
    } finally { // 释放全部端点与状态
      firstSaveGate.release?.(); // 防御性释放门控
      bindingA.dispose(); // 清理端点 A
      bindingB.dispose(); // 清理端点 B
      store.resetDeviceUiStoreSyncForTest(); // 清空模块调度状态
    } // 结束清理
  }); // 结束用例 (d)

  await t.test("(e) revision 冲突自动 reload + 重放最新快照成功；超过重试上限及 error/invalid 状态安全降级不抛错", async () => { // 验证冲突恢复与异常静默降级边界
    mockPlatformOs = "ios"; // 切换至移动端平台
    store.resetDeviceUiStoreSyncForTest(); // 重置同步状态
    store.resetUiStoreForTest(); // 重置内存状态

    // 场景 e1：首次 save 遇 revision 冲突，reload 期间用户又产生新变更，重放时须携带最新 revision 与最新快照并成功
    const conflictAttempts: Array<{ readonly revision: string; readonly values: Record<string, unknown> }> = []; // 记录每次尝试参数
    let reloadCount = 0; // 统计 reload 调用次数
    const conflictState: MockSettingsState = { // 构造先冲突后成功的 mock 状态
      status: "ready", // 就绪态
      revision: "rev-1", // 旧版本号（将在首次 save 冲突）
      saving: false, // 非保存中
      saveError: null, // 初始无错误
      save: async (values, revision) => { // 模拟 rev-1 冲突、rev-2 成功
        conflictAttempts.push({ revision, values }); // 记录本次尝试
        if (revision === "rev-1") { // 模拟首次保存遇并发冲突
          conflictState.saveError = "conflict: revision mismatch"; // 设置冲突错误信息
          return false; // 返回保存失败触发冲突恢复
        } // 结束冲突分支
        conflictState.saveError = null; // 保存成功清除错误
        conflictState.revision = "rev-3"; // 推进至新版本
        return true; // 返回保存成功
      }, // 结束 save
      reload: async () => { // 模拟重新拉取最新 revision，同时模拟 reload 期间用户追加了一次操作
        reloadCount += 1; // 记录 reload 次数
        store.setDiffWrapLines(false); // reload 进行中用户又改了 diffWrapLines，验证重放携带最新快照
        conflictState.revision = "rev-2"; // 拉取到最新磁盘版本
      }, // 结束 reload
    }; // 结束 conflictState

    const bindingConflict = store.bindDeviceUiStorePersistence({ getState: () => conflictState }); // 绑定冲突测试端点
    store.hydrateUiStoreFromDeviceSettings({}); // 标记已完成水合

    try { // 确保异常时清理端点
      store.setDiffViewMode("split"); // 触发首次保存
      await waitMs(320); // 等待防抖与冲突重试完成
      assert.equal(reloadCount, 1); // 恰好触发 1 次 reload
      assert.equal(conflictAttempts.length, 2); // 首次 rev-1 失败 + 重试 rev-2 成功
      assert.equal(conflictAttempts[0]?.revision, "rev-1"); // 首次携带旧版本
      assert.equal(conflictAttempts[1]?.revision, "rev-2"); // 重试携带 reload 后的新版本
      assert.equal(conflictAttempts[1]?.values.diffViewMode, "split"); // 重放保留原变更
      assert.equal(conflictAttempts[1]?.values.diffWrapLines, false); // 重放包含 reload 期间最新变更
    } finally { // 清理场景 e1
      bindingConflict.dispose(); // 卸载端点
      store.resetDeviceUiStoreSyncForTest(); // 重置调度器
    } // 结束场景 e1 清理

    // 场景 e1b：模拟 React useSettings 中 reload() 异步提交新 revision 后由 notifyUpdated 唤醒重放最新快照
    store.resetUiStoreForTest(); // 重置内存状态
    const asyncCommitAttempts: Array<{ readonly revision: string; readonly values: Record<string, unknown> }> = []; // 记录异步提交冲突重放轨迹
    let asyncReloadCount = 0; // 记录 reload 调用次数
    const asyncCommitState: MockSettingsState = { // 构造 reload 返回时暂未更新 revision、随后由 notifyUpdated 推送新 revision 的状态
      status: "ready", // 就绪态
      revision: "rev-a1", // 初始旧版本
      saving: false, // 非保存中
      saveError: null, // 无错误
      save: async (values, revision) => { // rev-a1 冲突，rev-a2 成功
        asyncCommitAttempts.push({ revision, values }); // 记录本次提交
        if (revision === "rev-a1") { // 首次冲突
          asyncCommitState.saveError = "conflict"; // 写入冲突说明
          return false; // 返回失败
        } // 结束冲突判断
        asyncCommitState.saveError = null; // 清除错误
        asyncCommitState.revision = "rev-a3"; // 推进版本
        return true; // 保存成功
      }, // 结束 save
      reload: async () => { // 模拟 React setState 异步提交：reload 返回时 revision 仍为 rev-a1
        asyncReloadCount += 1; // 记录 reload 次数
      }, // 结束 reload
    }; // 结束 asyncCommitState

    const bindingAsyncCommit = store.bindDeviceUiStorePersistence({ getState: () => asyncCommitState }); // 绑定端点
    store.hydrateUiStoreFromDeviceSettings({}); // 标记已水合
    try { // 验证挂起等待并在 notifyUpdated 到达新 revision 后重放
      store.setFocusedRepo("h1:ws1", "repo-async"); // 触发写盘
      await waitMs(300); // 等待首次冲突与 reload 完成进入挂起状态
      assert.equal(asyncReloadCount, 1); // 已触发 1 次 reload
      assert.equal(asyncCommitAttempts.length, 1); // 尚未用旧 revision 盲目重试

      asyncCommitState.revision = "rev-a2"; // 模拟下一帧 React 提交新 revision
      bindingAsyncCommit.notifyUpdated(); // 桥接层 useEffect 通知调度器新 revision 到达
      await waitMs(50); // 等待微任务队列完成重放 save
      assert.equal(asyncCommitAttempts.length, 2); // 收到新 revision 后立即重放成功
      assert.equal(asyncCommitAttempts[1]?.revision, "rev-a2"); // 使用最新 revision
      assert.deepEqual(asyncCommitAttempts[1]?.values.focusedRepoByWorkspace, { "h1:ws1": "repo-async" }); // 携带最新快照
    } finally { // 清理场景 e1b
      bindingAsyncCommit.dispose(); // 卸载端点
      store.resetDeviceUiStoreSyncForTest(); // 重置调度器
    } // 结束场景 e1b 清理

    // 场景 e2：连续冲突超过最大重试上限（最多重试 2 次 -> 总计 3 次 save），必须停止不死循环且不抛错
    store.resetUiStoreForTest(); // 重置内存状态
    let exhaustedSaves = 0; // 统计耗尽前总 save 次数
    let exhaustedReloads = 0; // 统计耗尽前总 reload 次数
    const exhaustedState: MockSettingsState = { // 构造持续冲突的 mock
      status: "ready", // 就绪态
      revision: "rev-10", // 初始版本
      saving: false, // 非保存中
      saveError: null, // 无错误
      save: async () => { // 始终返回冲突失败
        exhaustedSaves += 1; // 递增保存尝试次数
        exhaustedState.saveError = "conflict"; // 标记冲突
        return false; // 持续返回失败
      }, // 结束 save
      reload: async () => { // 每次 reload 推进 revision 模拟持续并发写冲突
        exhaustedReloads += 1; // 递增重载次数
        exhaustedState.revision = `rev-${10 + exhaustedReloads}`; // 推进版本号
      }, // 结束 reload
    }; // 结束 exhaustedState

    const bindingExhausted = store.bindDeviceUiStorePersistence({ getState: () => exhaustedState }); // 绑定端点
    store.hydrateUiStoreFromDeviceSettings({}); // 标记已水合

    try { // 确保清理端点
      store.toggleToolbarCollapsed(); // 触发写盘
      await waitMs(400); // 等待防抖及全部重试结束并确认无死循环
      assert.equal(exhaustedReloads, 2); // 最多自动重试 2 次 reload
      assert.equal(exhaustedSaves, 3); // 初始 1 次 + 重试 2 次 = 3 次后停止
      assert.equal(store.getUiStoreSnapshot().toolbarCollapsed, true); // 内存态依然可用无损坏
    } finally { // 清理场景 e2
      bindingExhausted.dispose(); // 卸载端点
      store.resetDeviceUiStoreSyncForTest(); // 重置调度器
    } // 结束场景 e2 清理

    // 场景 e3：status 为 error 与 invalid 时静默降级为内存态，绝不调用 save 且不抛错
    for (const degradedStatus of ["error", "invalid"] as const) { // 分别覆盖 error 与 invalid 两种异常状态
      store.resetUiStoreForTest(); // 重置内存状态
      let degradedSaveCalls = 0; // 监控降级态是否误调用 save
      const degradedState: MockSettingsState = { // 构造异常状态 mock
        status: degradedStatus, // 注入 error 或 invalid
        revision: degradedStatus === "invalid" ? "rev-bad" : undefined, // invalid 态按 contracts.d.ts 携带 revision
        error: `mock ${degradedStatus}`, // 模拟错误信息
        saving: false, // 非保存中
        saveError: null, // 无保存错误
        save: async () => { // 若被误调则计数
          degradedSaveCalls += 1; // 递增计数
          return false; // 返回失败
        }, // 结束 save
        reload: async () => {}, // 空重载
      }; // 结束 degradedState

      const bindingDegraded = store.bindDeviceUiStorePersistence({ getState: () => degradedState }); // 绑定异常端点
      store.hydrateUiStoreFromDeviceSettings({}); // 标记已水合
      try { // 校验变更在内存生效且不触发写盘
        store.setDiffViewMode("split"); // 执行正常 UI 变更
        await waitMs(320); // 等待超过防抖期
        assert.equal(degradedSaveCalls, 0); // error/invalid 状态下严禁调用 save
        assert.equal(store.getUiStoreSnapshot().diffViewMode, "split"); // 内存态正常降级可用
      } finally { // 释放异常端点
        bindingDegraded.dispose(); // 卸载端点
        store.resetDeviceUiStoreSyncForTest(); // 重置状态
      } // 结束清理
    } // 结束降级状态循环
  }); // 结束用例 (e)

  await t.test("(f) Web 端零退化：localStorage 同步读写不受影响、禁止异步覆盖且桥接组件直接返回 null", async () => { // 验证 Web 端与 prewarmHostHeaderNavCollapse 零退化
    mockPlatformOs = "web"; // 切换平台为 Web
    const fakeWin = installFakeWindow(); // 注入干净的伪造 localStorage
    store.resetDeviceUiStoreSyncForTest(); // 重置设备同步状态
    store.resetUiStoreForTest(); // 重置 Web 存储与内存状态

    let webDeviceSaves = 0; // 监控 Web 端是否误触设备级 save
    const binding = store.bindDeviceUiStorePersistence({ // 即使外部注册端点，Web 端也不应执行设备级写盘
      getState: () => ({ // 返回 ready mock
        status: "ready", // 就绪态
        revision: "rev-web", // 版本号
        values: { toolbarCollapsed: true }, // 模拟设备端不同值
        saving: false, // 非保存中
        saveError: null, // 无错误
        save: async () => { // 监听是否被误调用
          webDeviceSaves += 1; // 递增计数
          return true; // 返回成功
        }, // 结束 save
        reload: async () => {}, // 空重载
      }), // 结束 getState
    }); // 结束绑定

    try { // 确保异常时清理端点与恢复状态
      assert.equal(syncBridge.DeviceUiStoreSync(), null); // Web 端桥接组件直接 return null，绝不挂载 useSettings

      store.setHostHeaderNavCollapsed(true); // 写入 Web 专属宿主导航折叠偏好
      store.setDiffViewMode("split"); // 写入通用 UI 偏好
      const persistedRaw = fakeWin.localStorage.getItem(store.UI_STORE_STORAGE_KEY); // 立即同步读取 localStorage
      assert.ok(persistedRaw); // Web 端必须保持同步写入 localStorage
      const persisted = JSON.parse(persistedRaw) as Record<string, unknown>; // 解析落盘 JSON
      assert.equal(persisted.hostHeaderNavCollapsed, true); // 确认宿主导航偏好同步持久化（供 prewarm 零闪烁使用）
      assert.equal(persisted.diffViewMode, "split"); // 确认通用偏好同步持久化

      store.hydrateUiStoreFromDeviceSettings({ // 尝试在 Web 端调用设备水合，必须被守卫忽略
        diffViewMode: "unified", // 试图覆盖 Web 端当前值
        toolbarCollapsed: true, // 试图覆盖 Web 端当前值
      }); // 调用水合
      assert.equal(store.getUiStoreSnapshot().diffViewMode, "split"); // Web 端不受设备级异步覆盖
      assert.equal(store.getUiStoreSnapshot().toolbarCollapsed, false); // Web 端不受设备级异步覆盖
      assert.equal(store.getUiStoreSnapshot().hostHeaderNavCollapsed, true); // 宿主导航偏好保持不变

      await waitMs(320); // 等待超过防抖期确认 Web 端不触发设备级异步 save
      assert.equal(webDeviceSaves, 0); // Web 端设备保存调用必须为 0
    } finally { // 清理端点与同步状态
      binding.dispose(); // 卸载端点
      store.resetDeviceUiStoreSyncForTest(); // 重置状态
    } // 结束清理
  }); // 结束用例 (f)

  await t.test("(g) 仅 3 个顶层入口接入 DeviceUiStoreSync 桥接组件", async () => { // 校验接入面精准收敛于 3 个顶层组件
    const entryPaths = [ // 定义要求接入的 3 个顶层入口文件相对路径
      "client/sidebar/MultiRepoSidebar.tsx", // 入口 1：侧边栏主视图
      "client/changes/MultiRepoChangesPanel.tsx", // 入口 2：多仓 Changes / Diff 面板
      "client/wizard/CreateWorkspaceScreen.tsx", // 入口 3：新建工作区向导页
    ]; // 结束入口列表
    for (const relPath of entryPaths) { // 逐一校验每个入口已引入并渲染 DeviceUiStoreSync
      const content = await fs.readFile(path.join(PLUGIN_ROOT, relPath), "utf8"); // 读取入口组件源码
      assert.equal(content.includes("DeviceUiStoreSync"), true, `${relPath} 必须接入 DeviceUiStoreSync`); // 断言存在桥接组件接入
    } // 结束循环校验
  }); // 结束用例 (g)

  await t.test("(h) P1-1 回归：冷启动水合前 Map 按键级增量重放（共存、显式删除、连续切换与多 Map 字段）", async () => { // 验证冷启动未水合前操作单个键不会抹掉磁盘同 Map 其他键
    mockPlatformOs = "ios"; // 切换至 iOS 移动端验证设备级持久化水合路径
    store.resetDeviceUiStoreSyncForTest(); // 清空模块级同步调度器状态
    store.resetUiStoreForTest(); // 重置 UI Store 内存快照为默认态

    store.setHostHeaderNavCollapsed(true); // 预设仅 Web 有效的宿主导航折叠态，验证水合与重放绝不改写
    const savedPayloads: Array<{ readonly values: Record<string, unknown>; readonly revision: string }> = []; // 收集水合后补写落盘的载荷
    const mockState: MockSettingsState = { // 初始处于 loading 态模拟冷启动尚未读完磁盘设置
      status: "loading", // 异步读取中
      saving: false, // 非保存中
      saveError: null, // 无保存错误
      save: async (values, revision) => { // 捕获合并后自动补写的落盘数据
        savedPayloads.push({ values, revision }); // 记录写盘载荷与版本号
        mockState.values = values; // 同步更新磁盘最新文档
        mockState.revision = "rev-2"; // 推进版本号
        return true; // 返回保存成功
      }, // 结束 save mock
      reload: async () => {}, // 本用例不触发 reload
    }; // 结束 mockState 定义

    const binding = store.bindDeviceUiStorePersistence({ getState: () => mockState }); // 注册移动端持久化端点

    try { // 确保异常时清理端点与定时器
      // 在冷启动水合完成前，用户执行多种 Map 字段的新增、删除与连续切换操作
      store.toggleProject("h1:new"); // 折叠新项目（期望与磁盘已有 h1:old 共存）
      store.toggleProject("h1:toggle-del"); // 第一次切换：设为折叠（set）
      store.toggleProject("h1:toggle-del"); // 第二次切换：取消折叠（delete，期望删除磁盘已有 h1:toggle-del）
      store.toggleProject("h1:toggle-set"); // 第一次切换：设为折叠（set）
      store.toggleProject("h1:toggle-set"); // 第二次切换：取消折叠（delete）
      store.toggleProject("h1:toggle-set"); // 第三次切换：再次折叠（set，验证 set->delete->set 折叠为最新意图）
      store.toggleProjectGroupCollapsed("h1:g-new"); // 新增统一列表项目分组折叠键
      store.toggleMultiWorkspace("h1:ws-new"); // 新增多仓工作区折叠键
      store.toggleMultiRepo("h1:ws-new:repo-1"); // 新增多仓子仓折叠键
      store.toggleParentAgent("h1:ag-new"); // 新增父会话展开键
      store.setFocusedRepo("h1:ws-new", "repo-new"); // 为新工作区设置聚焦子仓
      store.setFocusedRepo("h1:ws-del", "repo-temp"); // 先设置再清空以构造针对磁盘已有键的显式删除意图
      store.setFocusedRepo("h1:ws-del", null); // 清空 h1:ws-del（期望删除磁盘已有的 h1:ws-del）

      mockState.status = "ready"; // 模拟磁盘设置加载就绪
      mockState.revision = "rev-1"; // 设置磁盘当前版本号
      const diskValues = { // 构造冷启动前已落盘的历史偏好文档
        collapsedProjects: { "h1:old": true, "h1:toggle-del": true }, // 含未动旧键与将被本地显式删除的键
        collapsedProjectGroups: { "h1:g-old": true }, // 磁盘已有项目分组折叠键
        collapsedMultiWorkspaces: { "h1:ws-old": true }, // 磁盘已有工作区折叠键
        collapsedMultiRepos: { "h1:ws-old:repo-0": true }, // 磁盘已有子仓折叠键
        expandedParentAgents: { "h1:ag-old": true }, // 磁盘已有父会话展开键
        focusedRepoByWorkspace: { "h1:ws-old": "repo-old", "h1:ws-del": "repo-disk" }, // 磁盘已有聚焦子仓与待删除键
        hostHeaderNavCollapsed: false, // 刻意夹带 Web 专属字段验证隔离
      }; // 结束磁盘历史文档定义
      mockState.values = diskValues; // 挂入端点当前磁盘快照
      store.hydrateUiStoreFromDeviceSettings(diskValues); // 执行首次设备级水合（应以磁盘为基底仅重放按键级增量）
      binding.notifyUpdated(); // 通知调度器端点已就绪

      const snap = store.getUiStoreSnapshot(); // 读取水合后的内存快照
      assert.deepEqual(snap.collapsedProjects, { "h1:old": true, "h1:new": true, "h1:toggle-set": true }); // 磁盘旧键保留、新增与连续切换生效、显式删除生效
      assert.deepEqual(snap.collapsedProjectGroups, { "h1:g-old": true, "h1:g-new": true }); // 项目分组 Map 合并共存
      assert.deepEqual(snap.collapsedMultiWorkspaces, { "h1:ws-old": true, "h1:ws-new": true }); // 多仓工作区 Map 合并共存
      assert.deepEqual(snap.collapsedMultiRepos, { "h1:ws-old:repo-0": true, "h1:ws-new:repo-1": true }); // 多仓子仓 Map 合并共存
      assert.deepEqual(snap.expandedParentAgents, { "h1:ag-old": true, "h1:ag-new": true }); // 父会话展开 Map 合并共存
      assert.deepEqual(snap.focusedRepoByWorkspace, { "h1:ws-old": "repo-old", "h1:ws-new": "repo-new" }); // 聚焦子仓保留旧键、新增新键并删除 ws-del
      assert.equal(snap.hostHeaderNavCollapsed, true); // Web 专属字段保持原样不被水合覆盖

      await waitMs(320); // 等待水合后自动补写防抖落盘完成
      assert.equal(savedPayloads.length, 1); // 应自动补写 1 次合并后的完整文档
      assert.deepEqual(savedPayloads[0]?.values.collapsedProjects, { "h1:old": true, "h1:new": true, "h1:toggle-set": true }); // 落盘保留旧键与新意图
      assert.deepEqual(savedPayloads[0]?.values.focusedRepoByWorkspace, { "h1:ws-old": "repo-old", "h1:ws-new": "repo-new" }); // 落盘聚焦子仓合并准确
    } finally { // 释放本用例端点并恢复调度器
      binding.dispose(); // 注销持久化端点
      store.resetDeviceUiStoreSyncForTest(); // 重置模块级同步状态
    } // 结束清理
  }); // 结束用例 (h)

  await t.test("(i) P1-2 回归：revision 冲突重试以 r2 文档为基底重放本地增量并同步更新内存态", async () => { // 验证冲突重试绝不覆盖另一写入者在 r2 中修改的字段或同 Map 其他键
    mockPlatformOs = "ios"; // 切换至 iOS 移动端平台
    store.resetDeviceUiStoreSyncForTest(); // 清空同步调度器状态
    store.resetUiStoreForTest(); // 重置内存状态

    // 场景 i1：reload 同步更新 r2 文档（另一写入者折叠 toolbarCollapsed 并在同 Map 新增其他键）
    store.setHostHeaderNavCollapsed(true); // 预设 Web 专属字段，验证冲突合并绝不改写该字段
    const r1Values = { // 初始磁盘 r1 文档
      collapsedProjects: { "h1:a": true }, // r1 已有项目折叠键
      focusedRepoByWorkspace: { "h1:ws1": "repo-1" }, // r1 已有聚焦子仓
      toolbarCollapsed: false, // r1 工具栏展开
      diffViewMode: "unified", // r1 Diff 为 unified
    }; // 结束 r1 文档定义
    const r2Values = { // 另一写入者并发写入的磁盘 r2 文档
      collapsedProjects: { "h1:a": true, "h1:remote": true }, // r2 同 Map 新增远程键
      focusedRepoByWorkspace: { "h1:ws1": "repo-1", "h1:ws-remote": "repo-r" }, // r2 同 Map 新增聚焦键
      toolbarCollapsed: true, // r2 独立折叠了顶部工具栏
      diffViewMode: "unified", // r2 未修改 Diff 模式
    }; // 结束 r2 文档定义

    const attempts: Array<{ readonly revision: string; readonly values: Record<string, unknown> }> = []; // 记录每次 save 调用参数
    const conflictState: MockSettingsState = { // 构造 r1 冲突、reload 后拿到 r2 并成功保存的端点
      status: "ready", // 初始就绪
      revision: "r1", // 当前旧版本号
      values: r1Values, // 初始文档
      saving: false, // 非保存中
      saveError: null, // 无错误
      save: async (values, revision) => { // 首次 r1 冲突，第二次 r2 成功
        attempts.push({ revision, values }); // 记录本次写盘参数
        if (revision === "r1") { // 模拟另一写入者已推进至 r2 导致乐观锁冲突
          conflictState.saveError = "conflict: revision mismatch"; // 设置冲突错误
          return false; // 返回保存失败触发 reload
        } // 结束冲突分支
        conflictState.saveError = null; // 清除冲突错误
        conflictState.values = values; // 落盘成功更新磁盘快照
        conflictState.revision = "r3"; // 推进版本至 r3
        return true; // 返回保存成功
      }, // 结束 save mock
      reload: async () => { // 拉取磁盘最新 r2 文档与版本号
        conflictState.values = r2Values; // 写入最新磁盘文档 r2
        conflictState.revision = "r2"; // 推进版本至 r2
      }, // 结束 reload mock
    }; // 结束 conflictState

    const binding = store.bindDeviceUiStorePersistence({ getState: () => conflictState }); // 注册端点
    store.hydrateUiStoreFromDeviceSettings(r1Values); // 从 r1 完成冷启动水合

    let changeEvents = 0; // 监听冲突合并后是否通知订阅者刷新 UI
    const unsub = store.subscribeUiStore(() => { // 订阅 ui-store 变更
      changeEvents += 1; // 统计变更广播次数
    }); // 结束订阅

    try { // 确保异常时清理订阅与端点
      store.setDiffViewMode("split"); // 本地只改 Diff 模式为 split
      store.toggleProject("h1:local"); // 本地同 Map 新增 h1:local
      store.setFocusedRepo("h1:ws-local", "repo-l"); // 本地同 Map 新增 h1:ws-local
      const eventsBeforeFlush = changeEvents; // 记录写盘前的通知基线

      await waitMs(350); // 等待防抖、r1 冲突、reload r2 与重试保存完成
      assert.equal(attempts.length, 2); // 共发生 r1 失败 + r2 成功两次保存
      assert.equal(attempts[0]?.revision, "r1"); // 首次尝试携带旧版本 r1
      assert.equal(attempts[1]?.revision, "r2"); // 重试尝试携带 reload 后的新版本 r2
      assert.equal(attempts[1]?.values.toolbarCollapsed, true); // 第二次保存必须保留 r2 另一写入者的 toolbarCollapsed: true
      assert.equal(attempts[1]?.values.diffViewMode, "split"); // 第二次保存必须保留本地修改的 diffViewMode: split
      assert.deepEqual(attempts[1]?.values.collapsedProjects, { "h1:a": true, "h1:remote": true, "h1:local": true }); // 同 Map 同时保留 r2 键与本地键
      assert.deepEqual(attempts[1]?.values.focusedRepoByWorkspace, { "h1:ws1": "repo-1", "h1:ws-remote": "repo-r", "h1:ws-local": "repo-l" }); // 聚焦子仓 Map 同时保留两边键

      const snap = store.getUiStoreSnapshot(); // 校验内存态同步吸收了 r2 偏好
      assert.equal(snap.toolbarCollapsed, true); // 内存态同步吸收 r2 的 toolbarCollapsed
      assert.equal(snap.diffViewMode, "split"); // 内存态保留本地 diffViewMode
      assert.deepEqual(snap.collapsedProjects, { "h1:a": true, "h1:remote": true, "h1:local": true }); // 内存态同 Map 合并一致
      assert.equal(snap.hostHeaderNavCollapsed, true); // Web 专属字段不受冲突合并影响
      assert.equal(changeEvents > eventsBeforeFlush, true); // 冲突合入 r2 后应广播通知刷新界面
    } finally { // 释放场景 i1 资源
      unsub(); // 取消 store 订阅
      binding.dispose(); // 卸载端点
      store.resetDeviceUiStoreSyncForTest(); // 重置同步状态
    } // 结束场景 i1 清理

    // 场景 i2：React 异步提交新 revision（reload 返回后经 notifyUpdated 推送 r2）同样保留双边偏好
    store.resetUiStoreForTest(); // 重置内存状态
    const asyncAttempts: Array<{ readonly revision: string; readonly values: Record<string, unknown> }> = []; // 记录异步提交路径下的 save 参数
    const asyncState: MockSettingsState = { // 构造 reload 后由 notifyUpdated 提交 r2 的端点
      status: "ready", // 就绪态
      revision: "ar1", // 旧版本
      values: { toolbarCollapsed: false, diffViewMode: "unified", collapsedProjects: {} }, // 初始文档
      saving: false, // 非保存中
      saveError: null, // 无错误
      save: async (values, revision) => { // ar1 冲突、ar2 成功
        asyncAttempts.push({ revision, values }); // 记录参数
        if (revision === "ar1") { // 首次冲突
          return false; // 返回失败
        } // 结束冲突分支
        asyncState.values = values; // 更新落盘值
        asyncState.revision = "ar3"; // 推进版本
        return true; // 返回成功
      }, // 结束 save
      reload: async () => {}, // 模拟 React 异步提交：reload 返回时暂未提交新 revision
    }; // 结束 asyncState

    const asyncBinding = store.bindDeviceUiStorePersistence({ getState: () => asyncState }); // 注册端点
    store.hydrateUiStoreFromDeviceSettings(asyncState.values); // 完成水合

    try { // 确保清理端点
      store.setDiffViewMode("split"); // 本地修改 Diff 模式
      await waitMs(300); // 等待首次冲突与 reload 挂起
      assert.equal(asyncAttempts.length, 1); // 仅完成首次 ar1 尝试

      asyncState.values = { toolbarCollapsed: true, diffViewMode: "unified", collapsedProjects: { "h1:r2": true } }; // 模拟 React 下一帧提交 r2 文档
      asyncState.revision = "ar2"; // 推进 revision 至 ar2
      asyncBinding.notifyUpdated(); // 桥接层唤醒调度器
      await waitMs(50); // 等待异步重放完成

      assert.equal(asyncAttempts.length, 2); // 收到新 revision 后立即重放成功
      assert.equal(asyncAttempts[1]?.revision, "ar2"); // 使用新版本 ar2
      assert.equal(asyncAttempts[1]?.values.toolbarCollapsed, true); // 保留 r2 独立修改
      assert.equal(asyncAttempts[1]?.values.diffViewMode, "split"); // 保留本地修改
      assert.deepEqual(asyncAttempts[1]?.values.collapsedProjects, { "h1:r2": true }); // 保留 r2 新增 Map 键
      assert.equal(store.getUiStoreSnapshot().toolbarCollapsed, true); // 内存态同步吸收 r2
    } finally { // 释放场景 i2 资源
      asyncBinding.dispose(); // 卸载端点
      store.resetDeviceUiStoreSyncForTest(); // 重置同步状态
    } // 结束场景 i2 清理
  }); // 结束用例 (i)

  await t.test("(j) P1-3 回归：临时写失败后 reload 返回同一 revision 触发有界重试，耗尽上限停止且保留 pendingPatch", async () => { // 验证临时 I/O 失败不会因同 revision 永久停等
    mockPlatformOs = "ios"; // 切换至移动端平台
    store.resetDeviceUiStoreSyncForTest(); // 重置同步状态
    store.resetUiStoreForTest(); // 重置内存状态

    // 场景 j1：首次 save 因临时故障返回 false，reload 返回同一 revision，第二次 save 成功
    let transientSaves = 0; // 记录写盘尝试总次数
    let transientReloads = 0; // 记录 reload 总次数
    const transientSavedValues: Array<Record<string, unknown>> = []; // 记录成功落盘的文档
    const transientState: MockSettingsState = { // 构造同 revision 临时故障后恢复的端点
      status: "ready", // 始终 ready
      revision: "same-rev-1", // reload 后保持同一 revision
      values: { diffViewMode: "unified", toolbarCollapsed: false }, // 磁盘当前文档
      saving: false, // 非保存中
      saveError: null, // 初始无错误
      save: async (values) => { // 第 1 次失败，第 2 次成功
        transientSaves += 1; // 递增尝试计数
        if (transientSaves === 1) { // 模拟首次临时 I/O 写入异常
          transientState.saveError = "disk temporarily unavailable"; // 写入临时错误
          return false; // 返回失败
        } // 结束首次故障分支
        transientState.saveError = null; // 恢复后清除错误
        transientState.values = values; // 写入成功文档
        transientState.revision = "same-rev-2"; // 成功后推进版本
        transientSavedValues.push(values); // 记录落盘内容
        return true; // 返回保存成功
      }, // 结束 save
      reload: async () => { // 临时故障后磁盘仍是同一个 revision
        transientReloads += 1; // 递增 reload 计数
      }, // 结束 reload
    }; // 结束 transientState

    const bindingTransient = store.bindDeviceUiStorePersistence({ getState: () => transientState }); // 绑定端点
    store.hydrateUiStoreFromDeviceSettings(transientState.values); // 完成水合

    try { // 确保异常时清理端点
      store.setDiffViewMode("split"); // 触发写盘
      await waitMs(480); // 等待防抖（250ms）+ 首次失败 reload + 同 revision 短退避重试完成
      assert.equal(transientReloads, 1); // 触发 1 次 reload
      assert.equal(transientSaves, 2); // 必须发生第 2 次保存尝试并成功落盘
      assert.equal(transientSavedValues.length, 1); // 成功落盘 1 次
      assert.equal(transientSavedValues[0]?.diffViewMode, "split"); // 落盘携带本地修改
    } finally { // 释放场景 j1 资源
      bindingTransient.dispose(); // 卸载端点
      store.resetDeviceUiStoreSyncForTest(); // 重置同步状态
    } // 结束场景 j1 清理

    // 场景 j2：同 revision 持续失败超限（最多重试 2 次 -> 总计 3 次 save）停止不死循环，且保留 pendingPatch 供后续恢复落盘
    store.resetUiStoreForTest(); // 重置内存状态
    let failSaves = 0; // 记录持续失败期间的 save 次数
    let failReloads = 0; // 记录持续失败期间的 reload 次数
    let allowSaveSuccess = false; // 控制存储何时恢复可写
    const recoveredPayloads: Array<Record<string, unknown>> = []; // 记录恢复后成功落盘的文档
    const persistentFailState: MockSettingsState = { // 构造先持续失败后恢复的端点
      status: "ready", // 就绪态
      revision: "stuck-rev-1", // 始终同一 revision
      values: { diffViewMode: "unified", toolbarCollapsed: false, diffWrapLines: true }, // 磁盘初始值
      saving: false, // 非保存中
      saveError: null, // 无错误
      save: async (values) => { // 未恢复前始终返回 false，恢复后返回 true
        failSaves += 1; // 递增总保存次数
        if (!allowSaveSuccess) { // 存储仍不可写
          persistentFailState.saveError = "io error"; // 记录错误
          return false; // 返回失败
        } // 结束故障分支
        persistentFailState.saveError = null; // 清除错误
        persistentFailState.values = values; // 保存磁盘最新值
        persistentFailState.revision = "stuck-rev-2"; // 推进版本
        recoveredPayloads.push(values); // 记录恢复后的落盘数据
        return true; // 返回成功
      }, // 结束 save
      reload: async () => { // 每次 reload 读回同一 revision
        failReloads += 1; // 递增 reload 计数
      }, // 结束 reload
    }; // 结束 persistentFailState

    const bindingFail = store.bindDeviceUiStorePersistence({ getState: () => persistentFailState }); // 绑定端点
    store.hydrateUiStoreFromDeviceSettings(persistentFailState.values); // 完成水合

    try { // 确保异常时清理端点
      store.setDiffViewMode("split"); // 触发首次写盘（将在 3 次失败后耗尽重试上限）
      await waitMs(700); // 等待全部有界重试结束并确认无死循环
      assert.equal(failReloads, 2); // 最多自动重试 2 次 reload
      assert.equal(failSaves, 3); // 初始 1 次 + 2 次重试 = 3 次后必须停止

      // 验证 pendingPatch 未被静默丢弃：存储恢复后挂载新端点（磁盘已在另一端更新 toolbarCollapsed: true），应自动补写且保留原先失败的 diffViewMode: "split"
      allowSaveSuccess = true; // 模拟存储恢复正常
      persistentFailState.values = { diffViewMode: "unified", toolbarCollapsed: true, diffWrapLines: true }; // 模拟磁盘此时已有独立改动
      persistentFailState.revision = "stuck-rev-recovered"; // 模拟恢复后新端点携带新 revision
      bindingFail.dispose(); // 卸载旧端点
      const bindingRecovered = store.bindDeviceUiStorePersistence({ getState: () => persistentFailState }); // 重新挂载就绪端点触发恢复补写
      try { // 保证恢复端点也被释放
        await waitMs(350); // 等待恢复后的自动补写完成
        assert.equal(recoveredPayloads.length, 1); // 保留的 pendingPatch 被自动补写落盘
        assert.equal(recoveredPayloads[0]?.diffViewMode, "split"); // 最初失败的 diffViewMode 修改未丢失
        assert.equal(recoveredPayloads[0]?.toolbarCollapsed, true); // 同时保留恢复端点上的最新磁盘偏好
      } finally { // 释放恢复端点
        bindingRecovered.dispose(); // 注销恢复端点
      } // 结束恢复端点清理
    } finally { // 清理场景 j2 状态
      bindingFail.dispose(); // 幂等注销旧端点
      store.resetDeviceUiStoreSyncForTest(); // 重置同步调度器
    } // 结束场景 j2 清理
  }); // 结束用例 (j)

  await t.test("(k) P1-4 回归：在 await save 与 await reload 期间卸载最后入口，重挂载 ready r2 端点后自动合并补写", async () => { // 验证端点全部卸载绝不丢弃未确认修改
    mockPlatformOs = "ios"; // 切换至移动端平台
    store.resetDeviceUiStoreSyncForTest(); // 重置同步调度器
    store.resetUiStoreForTest(); // 重置内存状态

    // 场景 k1：最后一个入口在 await save 期间卸载，save 随后返回 false，重新挂载 ready r2 端点后应自动基于 r2 合并补写
    const saveGate: { release: (() => void) | null } = { release: null }; // 控制首次 save 的异步门控
    let endpoint1Saves = 0; // 记录端点 1 保存次数
    const endpoint1State: MockSettingsState = { // 构造首次 save 挂起的端点 1
      status: "ready", // 就绪态
      revision: "r1", // 版本 r1
      values: { collapsedProjects: { "h1:old": true }, toolbarCollapsed: false, diffViewMode: "unified" }, // r1 文档
      saving: false, // 非保存中
      saveError: null, // 无错误
      save: async () => { // 挂起等待测试期间卸载最后入口，再返回 false
        endpoint1Saves += 1; // 递增端点 1 尝试计数
        await new Promise<void>((resolve) => { // 阻塞在 await save 期间
          saveGate.release = resolve; // 暴露门控释放回调
        }); // 等待门控释放
        return false; // 卸载后返回保存失败
      }, // 结束端点 1 save
      reload: async () => {}, // 本场景不应进入端点 1 reload
    }; // 结束 endpoint1State

    const endpoint2Saves: Array<{ readonly revision: string; readonly values: Record<string, unknown> }> = []; // 记录重新挂载端点 2 的补写载荷
    const endpoint2State: MockSettingsState = { // 构造重新挂载后的 ready r2 端点
      status: "ready", // 就绪态
      revision: "r2", // 磁盘已推进至 r2
      values: { collapsedProjects: { "h1:old": true, "h1:remote": true }, toolbarCollapsed: true, diffViewMode: "unified" }, // r2 含另一写入者偏好
      saving: false, // 非保存中
      saveError: null, // 无错误
      save: async (values, revision) => { // 接收合并后的补写载荷并成功落盘
        endpoint2Saves.push({ revision, values }); // 记录补写参数
        endpoint2State.values = values; // 更新磁盘文档
        endpoint2State.revision = "r3"; // 推进版本
        return true; // 返回成功
      }, // 结束端点 2 save
      reload: async () => {}, // 空重载
    }; // 结束 endpoint2State

    const binding1 = store.bindDeviceUiStorePersistence({ getState: () => endpoint1State }); // 挂载唯一入口端点 1
    store.hydrateUiStoreFromDeviceSettings(endpoint1State.values); // 从 r1 水合

    let binding2: ReturnType<typeof store.bindDeviceUiStorePersistence> | null = null; // 预声明端点 2 句柄便于 finally 清理
    try { // 确保异常时清理全部端点与门控
      store.setDiffViewMode("split"); // 修改本地标量偏好
      store.toggleProject("h1:local"); // 修改本地 Map 偏好
      await waitMs(300); // 等待防抖到期进入 await save 门控
      assert.equal(endpoint1Saves, 1); // 确认已进入端点 1 的 save
      assert.ok(saveGate.release); // 确认正停留在 await save 期间

      binding1.dispose(); // 在 await save 期间卸载最后一个活跃入口
      saveGate.release(); // 放行 save 返回 false
      await waitMs(40); // 等待微任务完成收尾

      binding2 = store.bindDeviceUiStorePersistence({ getState: () => endpoint2State }); // 重新挂载一个 ready 的 r2 端点
      await waitMs(350); // 等待新端点自动调度补写落盘完成

      assert.equal(endpoint2Saves.length, 1); // 重挂载后必须自动补写 1 次
      assert.equal(endpoint2Saves[0]?.revision, "r2"); // 使用新端点的 revision r2
      assert.equal(endpoint2Saves[0]?.values.diffViewMode, "split"); // 保留本地待写 diffViewMode
      assert.equal(endpoint2Saves[0]?.values.toolbarCollapsed, true); // 基于 r2 合并保留磁盘最新 toolbarCollapsed
      assert.deepEqual(endpoint2Saves[0]?.values.collapsedProjects, { "h1:old": true, "h1:remote": true, "h1:local": true }); // 同 Map 合并保留三方键
      assert.equal(store.getUiStoreSnapshot().toolbarCollapsed, true); // 内存态同步吸收 r2
    } finally { // 释放场景 k1 资源
      saveGate.release?.(); // 防御性释放门控
      binding1.dispose(); // 幂等注销端点 1
      binding2?.dispose(); // 注销端点 2
      store.resetDeviceUiStoreSyncForTest(); // 重置同步状态
    } // 结束场景 k1 清理

    // 场景 k2：最后一个入口在 await reload 期间卸载，随后重新挂载 ready r2 端点应自动基于 r2 合并补写
    store.resetUiStoreForTest(); // 重置内存状态
    const reloadGate: { release: (() => void) | null } = { release: null }; // 控制 reload 的异步门控
    let k2Saves = 0; // 记录端点 1 保存次数
    let k2Reloads = 0; // 记录端点 1 reload 次数
    const k2Endpoint1State: MockSettingsState = { // 构造首次 save 失败并阻塞于 await reload 的端点 1
      status: "ready", // 就绪态
      revision: "k2-r1", // 版本 r1
      values: { collapsedProjects: {}, toolbarCollapsed: false, diffViewMode: "unified" }, // r1 文档
      saving: false, // 非保存中
      saveError: null, // 无错误
      save: async () => { // 返回失败以进入 reload
        k2Saves += 1; // 递增保存计数
        return false; // 返回失败
      }, // 结束 save
      reload: async () => { // 挂起等待卸载最后一个入口
        k2Reloads += 1; // 递增 reload 计数
        await new Promise<void>((resolve) => { // 阻塞在 await reload 期间
          reloadGate.release = resolve; // 暴露门控释放回调
        }); // 等待释放
      }, // 结束 reload
    }; // 结束 k2Endpoint1State

    const k2Endpoint2Saves: Array<{ readonly revision: string; readonly values: Record<string, unknown> }> = []; // 记录重挂载端点 2 的补写载荷
    const k2Endpoint2State: MockSettingsState = { // 构造重挂载后的 ready r2 端点
      status: "ready", // 就绪态
      revision: "k2-r2", // 磁盘最新 revision
      values: { collapsedProjects: { "h1:disk": true }, toolbarCollapsed: true, diffViewMode: "unified" }, // r2 磁盘文档
      saving: false, // 非保存中
      saveError: null, // 无错误
      save: async (values, revision) => { // 接收合并补写并返回成功
        k2Endpoint2Saves.push({ revision, values }); // 记录补写参数
        k2Endpoint2State.values = values; // 更新磁盘文档
        k2Endpoint2State.revision = "k2-r3"; // 推进版本
        return true; // 返回成功
      }, // 结束 save
      reload: async () => {}, // 空重载
    }; // 结束 k2Endpoint2State

    const k2Binding1 = store.bindDeviceUiStorePersistence({ getState: () => k2Endpoint1State }); // 挂载唯一入口端点 1
    store.hydrateUiStoreFromDeviceSettings(k2Endpoint1State.values); // 完成水合

    let k2Binding2: ReturnType<typeof store.bindDeviceUiStorePersistence> | null = null; // 预声明端点 2 句柄
    try { // 确保异常时清理端点与门控
      store.setDiffViewMode("split"); // 修改本地偏好
      await waitMs(300); // 等待首次 save 失败并进入 await reload 门控
      assert.equal(k2Saves, 1); // 确认已完成首次 save
      assert.equal(k2Reloads, 1); // 确认已进入 await reload
      assert.ok(reloadGate.release); // 确认正停留在 await reload 期间

      k2Binding1.dispose(); // 在 await reload 期间卸载最后一个入口
      reloadGate.release(); // 放行 reload 结束
      await waitMs(40); // 等待微任务完成收尾

      k2Binding2 = store.bindDeviceUiStorePersistence({ getState: () => k2Endpoint2State }); // 重新挂载 ready r2 端点
      await waitMs(350); // 等待自动补写完成

      assert.equal(k2Endpoint2Saves.length, 1); // 重挂载后必须自动补写 1 次
      assert.equal(k2Endpoint2Saves[0]?.revision, "k2-r2"); // 使用新端点 revision
      assert.equal(k2Endpoint2Saves[0]?.values.diffViewMode, "split"); // 保留本地待写修改
      assert.equal(k2Endpoint2Saves[0]?.values.toolbarCollapsed, true); // 合并保留 r2 的 toolbarCollapsed
      assert.deepEqual(k2Endpoint2Saves[0]?.values.collapsedProjects, { "h1:disk": true }); // 合并保留 r2 的 Map 键
    } finally { // 释放场景 k2 资源
      reloadGate.release?.(); // 防御性释放门控
      k2Binding1.dispose(); // 幂等注销端点 1
      k2Binding2?.dispose(); // 注销端点 2
      store.resetDeviceUiStoreSyncForTest(); // 重置同步状态
    } // 结束场景 k2 清理
  }); // 结束用例 (k)

  await t.test("(l) P1-4 回归（successBeforeCallback）：旧 save 返回 true 前重挂载 ready r2 端点，补写与内存态保留双方偏好", async () => { // 覆盖旧端点成功回调晚于新端点挂载的竞态顺序，验证不误标新 revision 已同步
    mockPlatformOs = "ios"; // 切换至 iOS 移动端以启用设备级异步持久化同步路径
    store.resetDeviceUiStoreSyncForTest(); // 清空模块级同步调度器状态避免前序用例串扰
    store.resetUiStoreForTest(); // 重置 UI Store 内存快照为干净默认值

    const oldSaveGate: { release: ((ok: boolean) => void) | null } = { release: null }; // 控制旧端点 save 异步返回时机的门控容器
    let oldSaveCalls = 0; // 统计旧端点 save 被触发的次数以确认已发车
    const oldEndpointState: MockSettingsState = { // 构造在 await save 期间将被卸载的旧端点 r1
      status: "ready", // 初始处于就绪态允许发车写盘
      revision: "r1", // 旧端点乐观锁版本号为 r1
      values: {}, // 初始磁盘文档为空对象
      saving: false, // 初始未在保存中
      saveError: null, // 初始无保存错误
      save: async () => { // 挂起直到新端点已挂载后再返回 true 复现 successBeforeCallback 时序
        oldSaveCalls += 1; // 记录旧端点发起首次写盘
        return await new Promise<boolean>((resolve) => { // 阻塞在 await save 期间等待测试编排后续事件
          oldSaveGate.release = resolve; // 暴露门控释放函数用于显式返回 true
        }); // 结束旧 save 挂起等待
      }, // 结束旧端点 save 实现
      reload: async () => {}, // 本用例旧 save 返回 true，不触发旧端点 reload
    }; // 结束 oldEndpointState 定义

    const newEndpointSaves: Array<{ readonly revision: string; readonly values: Record<string, unknown> }> = []; // 收集新端点收到的补写版本号与完整载荷用于断言
    const newEndpointState: MockSettingsState = { // 构造在旧 save 返回 true 前提前挂载的 ready 端点 r2
      status: "ready", // 新端点挂载时即处于 ready 态
      revision: "r2", // 新端点磁盘版本已推进至 r2
      values: { diffViewMode: "split", toolbarCollapsed: true, collapsedProjects: { remote: true } }, // r2 磁盘含另一端已写入的远端偏好与旧保存已落盘的 split
      saving: false, // 初始未在保存中
      saveError: null, // 初始无保存错误
      save: async (values, revision) => { // 捕获新端点补写参数并推进磁盘版本至 r3
        newEndpointSaves.push({ revision, values }); // 记录本次补写携带的 revision 与 11 字段文档
        newEndpointState.values = values; // 同步更新模拟磁盘文档内容
        newEndpointState.revision = "r3"; // 补写成功后推进版本号至 r3
        return true; // 返回保存成功
      }, // 结束新端点 save 实现
      reload: async () => {}, // 本用例正常合并后以 r2 一次成功，不触发 reload
    }; // 结束 newEndpointState 定义

    const oldBinding = store.bindDeviceUiStorePersistence({ getState: () => oldEndpointState }); // 挂载旧端点作为当前唯一活跃写盘入口
    store.hydrateUiStoreFromDeviceSettings({}); // 基于空文档完成冷启动水合以启用设备级防抖写盘

    let newBinding: ReturnType<typeof store.bindDeviceUiStorePersistence> | null = null; // 预声明新端点绑定句柄确保 finally 必清理
    try { // 确保断言失败或异常时仍能释放门控与全部端点
      store.setDiffViewMode("split"); // 触发首轮本地偏好变更并进入防抖写盘队列
      await waitMs(300); // 等待超过 250ms 防抖窗口使旧端点进入 await save 挂起态
      assert.equal(oldSaveCalls, 1); // 确认旧端点已按 r1 发车执行第一次保存
      assert.ok(oldSaveGate.release); // 确认旧 save 仍处于未返回的在途状态

      store.toggleProject("later"); // 在旧 save 在途期间新增本地项目折叠偏好，写入 pendingDevicePatch
      oldBinding.dispose(); // 卸载旧端点模拟最后一个旧入口在保存未决时退出

      newBinding = store.bindDeviceUiStorePersistence({ getState: () => newEndpointState }); // 在旧 save 返回 true 前挂载已 ready 的新端点 r2
      newBinding.notifyUpdated(); // 模拟桥接层首帧通知新端点状态已就绪

      oldSaveGate.release(true); // 放行旧端点 save 返回 true，检验调度器是否先合入 r2 基底而非误标 r2 已同步
      await waitMs(350); // 推进防抖与串行调度完成新端点对 pendingDevicePatch 的补写

      assert.equal(newEndpointSaves.length, 1); // 新端点必须且仅补写 1 次以落盘在途期间新增的 later
      assert.equal(newEndpointSaves[0]?.revision, "r2"); // 第二次保存必须基于新端点的版本号 r2 提交
      assert.equal(newEndpointSaves[0]?.values.toolbarCollapsed, true); // 补写载荷必须保留 r2 磁盘上的 toolbarCollapsed: true
      assert.equal(newEndpointSaves[0]?.values.diffViewMode, "split"); // 补写载荷必须保留 diffViewMode: "split"
      assert.deepEqual(newEndpointSaves[0]?.values.collapsedProjects, { remote: true, later: true }); // 补写载荷的 collapsedProjects 必须同时共存远端 remote 与本地 later

      const memSnap = store.getUiStoreSnapshot(); // 读取补写完成后的内存快照校验 UI 状态一致性
      assert.equal(memSnap.toolbarCollapsed, true); // 内存快照必须已合入 r2 磁盘上的 toolbarCollapsed: true
      assert.equal(memSnap.diffViewMode, "split"); // 内存快照必须保留 diffViewMode: "split"
      assert.deepEqual(memSnap.collapsedProjects, { remote: true, later: true }); // 内存快照的 collapsedProjects 必须同时共存 remote 与 later
    } finally { // 无论通过或失败均彻底释放门控与模块状态
      oldSaveGate.release?.(false); // 防御性放行未决 Promise 防止挂起
      oldBinding.dispose(); // 幂等注销旧端点
      newBinding?.dispose(); // 注销新端点
      store.resetDeviceUiStoreSyncForTest(); // 清空模块级定时器与同步状态
    } // 结束用例 (l) 清理
  }); // 结束用例 (l)

  await t.test("(m) MRH-001: 新增 3 个折叠字段的跨设备同步、v1 旧快照兼容与序列化透传", async () => {
    mockPlatformOs = "ios";
    store.resetDeviceUiStoreSyncForTest();
    store.resetUiStoreForTest();

    const savedPayloads: Array<Record<string, unknown>> = [];
    const endpointState: MockSettingsState = {
      status: "ready",
      revision: "r1",
      values: {
        expandedParentAgents: { "h1:legacy": true },
      },
      saving: false,
      saveError: null,
      save: async (values) => {
        savedPayloads.push(values);
        endpointState.values = values;
        endpointState.revision = "r2";
        return true;
      },
      reload: async () => {},
    };

    const binding = store.bindDeviceUiStorePersistence({ getState: () => endpointState });
    try {
      store.hydrateUiStoreFromDeviceSettings(endpointState.values ?? {});
      assert.deepEqual(store.getUiStoreSnapshot().collapsedParentAgents, {});
      assert.deepEqual(store.getUiStoreSnapshot().expandedParentWorkspaces, {});
      assert.deepEqual(store.getUiStoreSnapshot().collapsedParentWorkspaces, {});

      store.toggleParentAgent("h1:ag-run", true);
      store.toggleParentWorkspace("h1:ws-nested", false);
      await waitMs(350);

      assert.equal(savedPayloads.length, 1);
      assert.deepEqual(savedPayloads[0]?.collapsedParentAgents, { "h1:ag-run": true });
      assert.deepEqual(savedPayloads[0]?.expandedParentWorkspaces, { "h1:ws-nested": true });
      assert.deepEqual(savedPayloads[0]?.collapsedParentWorkspaces, {});
    } finally {
      binding.dispose();
      store.resetDeviceUiStoreSyncForTest();
    }
  });

  await t.test("(n) MRH-001 P1 #9: 水合/revision 冲突重放互斥展开必须清除磁盘旧折叠键", async () => {
    mockPlatformOs = "ios";
    store.resetDeviceUiStoreSyncForTest();
    store.resetUiStoreForTest();

    const agKey = "h1:ag-conflict";
    const wsKey = "h1:ws-conflict";
    let saveCalls = 0;
    const savedPayloads: Array<Record<string, unknown>> = [];
    const endpointState: MockSettingsState = {
      status: "ready",
      revision: "r1",
      values: {
        collapsedParentAgents: { [agKey]: true },
        collapsedParentWorkspaces: { [wsKey]: true },
      },
      saving: false,
      saveError: null,
      save: async (values) => {
        saveCalls += 1;
        savedPayloads.push(values);
        if (saveCalls === 1) {
          endpointState.revision = "r2";
          endpointState.values = {
            collapsedParentAgents: { [agKey]: true },
            collapsedParentWorkspaces: { [wsKey]: true },
          };
          return false;
        }
        endpointState.revision = "r3";
        endpointState.values = values;
        return true;
      },
      reload: async () => {},
    };

    const binding = store.bindDeviceUiStorePersistence({ getState: () => endpointState });
    try {
      store.hydrateUiStoreFromDeviceSettings(endpointState.values ?? {});
      store.toggleParentAgent(agKey, false);
      store.toggleParentWorkspace(wsKey, false);
      await waitMs(500);

      const snap = store.getUiStoreSnapshot();
      assert.equal(snap.expandedParentAgents[agKey], true);
      assert.equal(snap.collapsedParentAgents[agKey], undefined);
      assert.equal(snap.expandedParentWorkspaces[wsKey], true);
      assert.equal(snap.collapsedParentWorkspaces[wsKey], undefined);
      const lastPayload = savedPayloads[savedPayloads.length - 1];
      assert.deepEqual(lastPayload?.expandedParentAgents, { [agKey]: true });
      assert.deepEqual(lastPayload?.collapsedParentAgents, {});
    } finally {
      binding.dispose();
      store.resetDeviceUiStoreSyncForTest();
    }
  });
}); // 结束移动端设备级 UI Store 持久化测试套件
