import { createElement, useEffect, useRef, type ReactElement } from "react"; // 使用纯 TS 的 createElement 与 Hooks 实现无 JSX 轻量桥接组件
import { Platform } from "react-native"; // 读取当前运行平台，Web 端外层直接短路避免多余挂载 useSettings
import type { SettingsDefinition } from "@getpaseo/plugin"; // 引入设置定义泛型类型，保证安全包装器签名准确
import * as pluginClient from "@getpaseo/plugin/client"; // 命名空间导入宿主客户端 SDK，兼容打包器注入与 Node 单测环境
import type { SettingsState } from "@getpaseo/plugin/client"; // 引入 Paseo SDK SettingsState 精确契约类型
import type { ZodType } from "zod"; // 引入 Zod 泛型约束用于对齐 useSettings 类型签名
import { deviceUiSettings, personalAssistantBindingSettings } from "../../shared/schema"; // 引入 scope: "device" 的 14 字段 UI 设置与独立个人助理绑定设置
import { // 引入 ui-store 模块级水合与单一写盘调度器接口
  bindDeviceUiStorePersistence, // 注册/注销写盘执行端点（支持多入口去重与卸载交接）
  bindPersonalAssistantDevicePersistence, // R4：注册/注销原生个人助理绑定独立持久化端点
  hasHydratedDeviceUiStore, // 查询是否已完成首次设备水合，防止次级入口重复水合覆盖未落盘状态
  hydrateUiStoreFromDeviceSettings, // 将设备持久化文档安全清洗并合并至内存态（受 dirtyFields 保护）
  type DeviceUiPersistenceBinding, // 端点绑定句柄类型
  type DeviceUiSettingsStateLike, // 调度器消费的最小设置状态接口
  type PersonalAssistantBindingSettingsStateLike, // R4：独立绑定文档设置状态最小接口
} from "./ui-store"; // 指向同目录 ui-store 模块

/**
 * 运行时安全读取宿主注入的 `useSettings`（与 `useSafeHosts` 同理：Node `tsx` 下 `dist/client/index.js` 未直接导出该 Hook，避免模块加载崩溃）。
 * 原因：既保证真实 Paseo 客户端（iOS/Android/Web）正常调用宿主提供的 `useSettings`，又保证在 Node 单测与缺能力旧宿主上安全降级为内存态。
 * 影响范围：通用设备偏好与原生侧栏排序的设备设置读取与持久化写盘。
 */
export const useSafeSettings: <Schema extends ZodType>( // 供两个原生设备文档复用宿主能力检测。
  definition: SettingsDefinition<Schema>, // 接收 defineSettings 声明的设置契约
) => SettingsState<Schema> | null = // 宿主缺失该 Hook 时返回 null 触发安全内存降级
  typeof (pluginClient as { useSettings?: unknown }).useSettings === "function" // 运行时检测宿主是否注入 useSettings
    ? ( // 宿主可用时直接复用真实 useSettings Hook（保持调用顺序稳定）
        pluginClient as unknown as { // 断言宿主运行期导出的真实函数签名
          useSettings: <Schema extends ZodType>(definition: SettingsDefinition<Schema>) => SettingsState<Schema>; // 精确匹配 SDK 类型声明
        } // 结束类型断言
      ).useSettings // 返回真实 Hook
    : () => null; // 缺失时安全返回 null，不影响界面与内存态使用

/**
 * 仅在非 Web 端挂载的内部桥接组件：负责订阅 `useSettings(deviceUiSettings)`、执行首次水合并向 `ui-store` 注册持久化端点。
 * 原因：拆分外层平台守卫与内层 Hook 组件，既严格遵守 React Hooks 调用规则，又确保 Web 端零 Hook 开销。
 * 影响范围：移动端（iOS / Android）通过 `MultiRepoSidebar`、`MultiRepoChangesPanel`、`CreateWorkspaceScreen` 三个顶层入口同步 UI 偏好。
 */
function NativeDeviceUiStoreSync(): null { // 内部无渲染组件，仅承担副作用同步职责
  const settings = useSafeSettings(deviceUiSettings); // 订阅客户端设备级 ui_state 设置（由宿主 AsyncStorage 驱动）
  const settingsRef = useRef<DeviceUiSettingsStateLike | null>(settings); // 保存最新 SettingsState 引用，供防抖回调与冲突重试实时读取最新 revision
  settingsRef.current = settings; // 每次渲染同步刷新引用，确保异步调度器永远不读陈旧闭包
  const bindingRef = useRef<DeviceUiPersistenceBinding | null>(null); // 保存当前组件实例在模块级调度器中的绑定句柄

  useEffect(() => { // 挂载时向模块级单一调度器注册写盘端点，卸载时注销并自动交接给剩余已挂载入口
    if (!settingsRef.current) { // 宿主未提供 useSettings 时直接降级为内存态不注册无效端点
      return; // 无清理需求直接返回
    } // 结束宿主能力守卫
    const binding = bindDeviceUiStorePersistence({ // 注册实时读取 settingsRef 的持久化端点
      getState: () => settingsRef.current, // 每次写盘与重试均读取最新渲染的 SettingsState
    }); // 完成端点注册
    bindingRef.current = binding; // 缓存绑定句柄供后续状态变更通知使用
    return () => { // 组件卸载时释放端点并触发写盘权自动交接
      binding.dispose(); // 注销端点并交接给其他仍存活的顶层入口
      if (bindingRef.current === binding) { // 防止竞态误清其他句柄
        bindingRef.current = null; // 置空引用便于回收
      } // 结束引用清理判断
    }; // 结束卸载清理函数
  }, []); // 绑定生命周期与当前顶层入口组件挂载周期严格一致

  const settingsStatus = settings?.status ?? "loading"; // 提取状态判别字段作为精准依赖
  const settingsRevision = // 仅在携带 revision 的 ready / invalid 状态下提取版本号作为变更依赖
    settings && (settings.status === "ready" || settings.status === "invalid") // 匹配 contracts.d.ts 中带 revision 的联合分支
      ? settings.revision // 提取当前文档 revision
      : undefined; // loading / error 分支无 revision
  const settingsValues = settings && settings.status === "ready" ? settings.values : undefined; // 提取 ready 状态下的已持久化设置文档

  useEffect(() => { // 当设备设置就绪或 revision 推进时执行首次水合并唤醒待写/冲突重试调度器
    if (!settings) { // 缺失宿主设置能力时安全跳过
      return; // 直接返回
    } // 结束空状态守卫
    if (settings.status === "ready" && !hasHydratedDeviceUiStore()) { // 全应用生命周期仅执行一次首次水合，避免次级入口挂载覆写待落盘改动
      hydrateUiStoreFromDeviceSettings(settings.values); // 清洗合并 11 个设备字段（受 dirtyFields 保护且不动 hostHeaderNavCollapsed）
    } // 结束首次水合分支
    bindingRef.current?.notifyUpdated(); // 通知调度器推进因 loading 暂缓的落盘或冲突 reload 后的重放
  }, [settings, settingsStatus, settingsRevision, settingsValues]); // 精准响应设置对象、状态、版本号与文档值变化

  return null; // 桥接组件不产生任何视图节点，对布局与无障碍树零侵入
} // 结束 NativeDeviceUiStoreSync 组件

/**
 * 跨端设备级 UI Store 持久化同步桥接组件。
 * 原因：外层先判定 `Platform.OS === "web"` 直接返回 `null`，彻底避免 Web 端挂载 `useSettings` 与任何异步覆盖风险。
 * 业务背景：同时接入 `MultiRepoSidebar`、`MultiRepoChangesPanel` 与 `CreateWorkspaceScreen` 三个顶层读写入口，模块级调度器自动去重并支持卸载交接。
 * 影响范围：仅上述 3 个顶层客户端视图；Web 端零副作用，移动端自动获得 AsyncStorage 持久化恢复与防抖落盘能力。
 */
export function DeviceUiStoreSync(): ReactElement | null { // 导出供 3 个顶层入口挂载的无渲染同步桥组件
  if (Platform.OS === "web") { // Web 端完全沿用 client/web.ts 同步 localStorage 与 prewarmHostHeaderNavCollapse，绝不挂载设备级设置
    return null; // 直接返回 null 实现 Web 端零开销与零退化
  } // 结束 Web 端短路守卫
  return createElement(NativeDeviceUiStoreSync); // 非 Web 端（iOS / Android）挂载内部 Hook 同步组件
} // 结束 DeviceUiStoreSync 组件

function NativePersonalAssistantBindingSync(): null {
  const settings = useSafeSettings(personalAssistantBindingSettings);
  const settingsRef = useRef<PersonalAssistantBindingSettingsStateLike | null>(
    settings as PersonalAssistantBindingSettingsStateLike | null,
  );
  settingsRef.current = settings as PersonalAssistantBindingSettingsStateLike | null;
  const bindingRef = useRef<DeviceUiPersistenceBinding | null>(null);

  useEffect(() => {
    if (!settingsRef.current) return;
    const binding = bindPersonalAssistantDevicePersistence({
      getState: () => settingsRef.current,
    });
    bindingRef.current = binding;
    return () => {
      binding.dispose();
      if (bindingRef.current === binding) {
        bindingRef.current = null;
      }
    };
  }, []);

  const settingsStatus = settings?.status ?? "loading";
  const settingsRevision =
    settings && (settings.status === "ready" || settings.status === "invalid")
      ? settings.revision
      : undefined;
  const settingsValues = settings && settings.status === "ready" ? settings.values : undefined;

  useEffect(() => {
    if (!settings) return;
    bindingRef.current?.notifyUpdated();
  }, [settings, settingsStatus, settingsRevision, settingsValues]);

  return null;
}

/** R4：非 Web 端个人助理绑定独立设备设置同步桥（Web 端短路返回 null，不污染 14 字段 ui_state）。 */
export function PersonalAssistantBindingSync(): ReactElement | null {
  if (Platform.OS === "web") {
    return null;
  }
  return createElement(NativePersonalAssistantBindingSync);
}
