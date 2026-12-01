import type { SettingsState } from "@getpaseo/plugin/client"; // 沿用 SDK 的 ready 判别与 revision 保存签名。
import { SidebarSortModeSchema, type SidebarSortSettingsSchema } from "../../shared/schema"; // 使用设备排序文档的实际枚举。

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
