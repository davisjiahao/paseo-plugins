import type { SettingsState } from "@getpaseo/plugin/client"; // 沿用 SDK 的 ready 判别与 revision 保存签名。
import { SidebarSortModeSchema, type SidebarSortSettingsSchema } from "../../shared/schema"; // 使用设备排序文档的实际枚举。
import type { SidebarSortMode } from "../sidebar/sidebar-model"; // 改动原因：引入侧栏排序枚举类型供共享元数据复用；业务背景：统一设置页与侧栏排序工具栏选项；影响范围：sidebar-sort-submit.ts、RepoSetsScreen.tsx、MultiRepoSidebar.tsx

export interface SidebarSortOptionMeta { // 改动原因：定义设置页与侧栏快捷菜单共用的排序选项元数据结构；业务背景：消除双端文案与顺序漂移；影响范围：RepoSetsScreen、MultiRepoSidebar
  readonly value: SidebarSortMode; // 排序偏好枚举值（与 SidebarSortModeSchema 一致）。
  readonly label: string; // 选项展示标题（设置页下拉与快捷菜单共用）。
  readonly description: string; // 快捷菜单展示的排序规则说明。
} // 结束排序选项元数据定义。

export const SIDEBAR_SORT_OPTIONS: readonly SidebarSortOptionMeta[] = [ // 改动原因：抽离共享排序选项元数据常量；业务背景：设置页选择器与工具栏快捷入口共享同一顺序与文案；影响范围：RepoSetsScreen、MultiRepoSidebar
  { value: "default", label: "当前顺序", description: "保持工作区与会话的默认展示顺序" }, // 默认顺序元数据（零行为变化）。
  { value: "recent_activity", label: "最近活跃", description: "按最近对话与提示活跃时间从新到旧排序" }, // 最近活跃排序元数据。
  { value: "newest", label: "最新创建", description: "按工作区与会话创建时间从新到旧排序" }, // 最新创建排序元数据。
  { value: "name", label: "按名称", description: "按展示名称自然排序（支持中文与数字）" }, // 按名称自然排序元数据。
] as const; // 冻结数组确保两端只读共享。

export function getSidebarSortLabel(mode: SidebarSortMode): string { // 改动原因：提供按排序值解析展示文案的共用纯函数；业务背景：供工具栏按钮无障碍名与当前状态提示复用；影响范围：MultiRepoSidebar.tsx
  return SIDEBAR_SORT_OPTIONS.find((option) => option.value === mode)?.label ?? "当前顺序"; // 命中返回对应文案，异常枚举回退默认文案。
} // 结束排序标签解析函数。

interface SidebarSortSubmission { // 保存由当前设置页实例发起和管理。
  readonly isMountedRef: { current: boolean }; // 组件卸载后屏蔽 React 状态更新与重载。
  readonly inFlightRef: { current: boolean }; // React 提交下一次渲染前同步锁定重复事件。
  readonly onBusyChange: (busy: boolean) => void; // 保存或恢复期间禁用选择器。
  readonly onSaveError: () => void; // 仅为仍挂载的页面提示写入失败。
} // 结束提交生命周期定义。

export async function submitSidebarSort( // 在选择事件的同步阶段直接发起 SDK 保存。
  settings: SettingsState<typeof SidebarSortSettingsSchema> | null, // 当前渲染订阅到的设备文档。
  value: string, // 选择器传入的待校验值。
  { isMountedRef, inFlightRef, onBusyChange, onSaveError }: SidebarSortSubmission, // 由设置页提供实例状态。
): Promise<void> { // SDK 完成与否由设备文档及订阅反映。
  if (!isMountedRef.current || inFlightRef.current || settings?.status !== "ready" || settings.saving) return; // 仅挂载且就绪时接收选择。
  const parsed = SidebarSortModeSchema.safeParse(value); // 提交前校验原生选项。
  if (!parsed.success || parsed.data === settings.values.sidebarSortMode) return; // 跳过非法选项与相同值。

  inFlightRef.current = true; // 同渲染连续事件只能发起一次 SDK 写入。
  onBusyChange(true); // 选择器保持禁用直到保存和失败恢复结束。
  try { // 确保写入与恢复完成后统一释放交互锁。
    let saved = false; // SDK 返回 false 或抛出异常均视为保存失败。
    try { // 在选择事件中同步调用 SDK，不等待渲染或定时器。
      saved = await settings.save({ sidebarSortMode: parsed.data }, settings.revision); // 用当前 revision 乐观锁保存整份排序文档。
    } catch { // 即使宿主抛出异常，也沿用下方失败恢复路径。
    } // 结束保存尝试。
    if (saved || !isMountedRef.current) return; // 卸载后在途 SDK 写入自行结算，页面不再重载。
    onSaveError(); // 通知仍打开设置页的用户。
    if (isMountedRef.current) { // 重载前再次确认设置页仍可交互。
      try { // 刷新设备文档供用户手动重试。
        await settings.reload(); // 下一次选择读取重载后的 revision。
      } catch { // 已提示保存失败，重载异常也释放交互锁。
      } // 结束重载尝试。
    } // 结束挂载守卫。
  } finally { // 无论保存结果如何，释放当前实例的锁。
    inFlightRef.current = false; // 清理本地引用，不触发渲染。
    if (isMountedRef.current) onBusyChange(false); // 仅在挂载的设置页恢复交互。
  } // 结束保存与恢复逻辑。
} // 结束原生排序提交控制器。
