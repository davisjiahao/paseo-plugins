import { createElement, useEffect, useRef, type ReactElement } from "react"; // 引入无 JSX 的 React 元素构造与 Hooks 管理宿主设置生命周期
import { Platform } from "react-native"; // 引入运行平台标识用于 Web 端零侵入短路守卫
import type { SettingsDefinition } from "@getpaseo/plugin"; // 引入设置定义泛型类型确保安全包装器签名准确
import * as pluginClient from "@getpaseo/plugin/client"; // 命名空间导入客户端 SDK 以兼容 Node 单测桩与运行期环境
import type { SettingsState } from "@getpaseo/plugin/client"; // 引入 Paseo SDK SettingsState 三分支精确契约类型
import type { ZodType } from "zod"; // 引入 Zod 泛型约束用于 useSafeSettings 类型签名
import {
  SessionDockDeviceUiSchema,
  applyBlockedExpandedUpdate,
  createEmptyDeviceUiDocument,
  dedupeValidIssueKeys,
  normalizeDeviceUiPayload,
  pruneDismissedIssueKeysByKey,
  sessionDockDeviceUiSettings,
  toHostScopedParentKey,
  type DeviceUiDocument,
} from "../shared/device-ui-settings"; // 引入设备级两字段白名单契约、复合键构造方法及有界淘汰/归一化工具

// 原因：锁定设备级持久化防抖时间窗（250ms）与冲突重试上限（最多 2 次）；业务背景：DEC-MOB001-session-dock-06；影响范围：防抖合批与冲突恢复状态机。
export const DEVICE_UI_PERSIST_DEBOUNCE_MS = 250; // 高频偏好变更 250ms 防抖合批落盘
export const DEVICE_UI_MAX_CONFLICT_RETRIES = 2; // revision 冲突重试上限 2 次，耗尽暂停等待新版本或显式操作

// 原因：声明调度器消费的最小设置状态接口，与 @getpaseo/plugin SettingsState 四分支（loading/error/invalid/ready）完全同构；业务背景：兼容真实宿主 Hook 与单测注入状态；影响范围：device-ui-store-sync.ts。
export type DeviceUiSettingsStateLike = SettingsState<typeof SessionDockDeviceUiSchema>; // 直接复用 SDK 生成的精确联合契约类型

// 原因：定义持久恢复状态机诊断快照类型，供单测核验内部状态迁移（如 ErrorGuard、awaitingReload、pendingFlushAfterInFlight 与暂停状态）；业务背景：TC-MOB001-SD-10 可观测性；影响范围：getDeviceUiSyncDiagnostics。
export interface DeviceUiSyncDiagnostics {
  readonly status:
    | "unloaded"
    | "error_guard"
    | "hydrated"
    | "pending"
    | "in_flight"
    | "awaiting_reload"
    | "paused"; // 当前持久恢复状态机宏观阶段
  readonly errorGuard: boolean; // 首次或最近读盘 I/O 失败（status === "error"）时禁止写盘标志
  readonly awaitingReload: boolean; // save 返回 false 后是否正等待响应式 reload 推送新 revision
  readonly paused: boolean; // 是否因冲突重试耗尽（>2 次）暂缓自动重试
  readonly retryCount: number; // 本轮冲突写盘已消耗的重试次数
  readonly pendingFlushAfterInFlight: boolean; // 在途写盘期间卸载请求滞后补写标志
  readonly lastSyncedRevision: string | null; // 最近一次成功水合或保存确认的磁盘版本号
  readonly hasPendingPatch: boolean; // 是否存在尚未落盘确认的本地增量补丁
  readonly inFlightSave: boolean; // 当前模块级单写队列是否正处于 await settings.save() 中
  readonly activeEndpointCount: number; // 当前挂载到本设置域的活动桥接端点数量
}

// 原因：定义待落盘局部操作记录结构，用于在不覆写外部无关会话键的前提下精确合并重放本地用户改动；业务背景：冲突 reload 后与新磁盘基线无损合并；影响范围：pendingDevicePatch 与 inFlightDevicePatch。
interface DismissedKeyOp {
  kind: "add" | "replace"; // add 表示向既有列表增量追加，replace 表示以给定列表完整覆盖该会话键
  keys: string[]; // 待应用的已确认告警键列表
}

// 原因：定义本地未落盘补丁容器，按复合键隔离已确认告警操作与阻塞条展开 LRU 操作；业务背景：支持防抖合批、冲突合并及跨卸载接管；影响范围：模块级单例写队列。
interface PendingDevicePatch {
  dismissedOps: Map<string, DismissedKeyOp>; // 按复合键记录已确认告警待落盘操作（保持操作顺序）
  blockedOps: Map<string, boolean>; // 按复合键记录阻塞条展开(true)/收起(false)最新意图（保持 LRU 刷新顺序）
}

// 原因：定义持久化执行端点契约及控制句柄，允许 NativeDeviceUiStoreSync 与单测向模块级单例队列注册/注销读取接口；业务背景：解耦 React 树挂载周期与模块级单写队列；影响范围：bindDeviceUiPersistenceEndpoint。
export interface DeviceUiPersistenceEndpoint {
  getState: () => DeviceUiSettingsStateLike | null; // 实时读取当前渲染帧持有的最新 SettingsState（避免陈旧闭包）
}

export interface DeviceUiPersistenceBinding {
  notifyUpdated: () => void; // 宿主 SettingsState 状态或 revision 变化时唤醒调度器
  flush: () => Promise<void>; // 卸载或显式收口时请求立即尽力落盘（若在途则置 pendingFlushAfterInFlight）
  dispose: () => void; // 注销当前端点并在无人接管且存在待写增量时执行一次尽力 flush
}

interface RegisteredEndpoint {
  readonly id: number; // 端点唯一自增编号
  readonly endpoint: DeviceUiPersistenceEndpoint; // 端点状态读取回调
}

// 原因：构造空补丁容器，确保各状态分支重置后引用彼此独立；业务背景：队列状态复位与提交清空；影响范围：pendingDevicePatch 管理。
function createEmptyPendingPatch(): PendingDevicePatch {
  return {
    dismissedOps: new Map<string, DismissedKeyOp>(), // 初始化空告警操作表
    blockedOps: new Map<string, boolean>(), // 初始化空阻塞展开操作表
  };
}

// 原因：判断补丁容器是否为空，用于短路空写盘并防止初次水合触发回写死循环；业务背景：ready/invalid 首水合零写盘保证；影响范围：scheduleDebounceSave 与 flush。
function isEmptyPendingPatch(patch: PendingDevicePatch): boolean {
  return patch.dismissedOps.size === 0 && patch.blockedOps.size === 0; // 两项增量均为空时无需写盘
}

// 原因：将旧在途补丁与 await save 期间新产生的本地补丁合并，保证较新用户操作胜出且不丢任何在途意图；业务背景：save() 返回 false 失败回滚与卸载保护；影响范围：flushDevicePersistNow。
function mergePendingPatches(
  olderPatch: PendingDevicePatch,
  newerPatch: PendingDevicePatch,
): PendingDevicePatch {
  const mergedDismissed = new Map<string, DismissedKeyOp>(); // 构造合并后的告警操作表
  for (const [k, op] of olderPatch.dismissedOps) { // 先载入较旧在途告警变更
    mergedDismissed.set(k, { kind: op.kind, keys: [...op.keys] }); // 深拷贝数组避免后续修改串扰
  }
  for (const [k, newOp] of newerPatch.dismissedOps) { // 再按时间序叠加较新本地告警变更
    const prevOp = mergedDismissed.get(k); // 检查同会话是否已有在途变更
    if (!prevOp || newOp.kind === "replace") { // 无旧变更或新变更属于完整覆盖时直接采用新操作
      mergedDismissed.set(k, { kind: newOp.kind, keys: [...newOp.keys] }); // 新变更移动到末尾最新位
    } else { // 旧为 add/replace 且新为 add 时将新键顺序追加并把该会话移至最新位
      mergedDismissed.delete(k); // 删除旧位维持最近操作序
      mergedDismissed.set(k, { // 保留旧 kind（add 或 replace）并拼接新键
        kind: prevOp.kind,
        keys: dedupeValidIssueKeys([...prevOp.keys, ...newOp.keys]), // 去重保持最新顺序
      });
    }
  }

  const mergedBlocked = new Map<string, boolean>(); // 构造合并后的阻塞展开 LRU 操作表
  for (const [k, v] of olderPatch.blockedOps) { // 先载入较旧在途阻塞展开操作
    mergedBlocked.set(k, v); // 保留旧顺序
  }
  for (const [k, v] of newerPatch.blockedOps) { // 较新阻塞操作覆盖旧值并刷新到末尾最新 LRU 位
    mergedBlocked.delete(k); // 删除旧位置
    mergedBlocked.set(k, v); // 插入到最新位置
  }

  return {
    dismissedOps: mergedDismissed, // 返回合并后的告警增量
    blockedOps: mergedBlocked, // 返回合并后的阻塞展开增量
  };
}

// 原因：以指定磁盘基线文档为底板，按操作顺序重放本地未确认补丁并执行有界淘汰（含活跃高危会话豁免）；业务背景：首次水合与冲突 reload 合并基底；影响范围：内存快照计算与 save 序列化。
function applyPendingPatchToBase(
  diskBase: DeviceUiDocument,
  patch: PendingDevicePatch,
  activeHighKeysMap: ReadonlyMap<string, ReadonlySet<string>>,
): DeviceUiDocument {
  const nextDismissed: Record<string, string[]> = { ...diskBase.dismissedIssueKeysByKey }; // 拷贝磁盘已有各会话已确认告警键
  for (const [scopedKey, op] of patch.dismissedOps) { // 按顺序重放本地修改过的会话键（保留未修改的其他外部会话）
    const existing = nextDismissed[scopedKey] ?? []; // 读取磁盘上该会话既有已确认告警
    const combined = op.kind === "replace" ? [...op.keys] : [...existing, ...op.keys]; // 根据操作类型决定覆盖或合并追加
    delete nextDismissed[scopedKey]; // 先删后插将本次修改的会话移至最新活跃位置
    if (combined.length > 0) { // 非空时写回，空列表表示清空该会话键
      nextDismissed[scopedKey] = combined; // 暂存合并后列表等待统一活跃豁免与 16/128 裁剪
    }
  }
  const prunedDismissed = pruneDismissedIssueKeysByKey(nextDismissed, activeHighKeysMap); // 执行单会话非活跃 16 上限与跨会话 128 淘汰（活跃高危会话豁免）

  let nextBlocked: Record<string, true> = { ...diskBase.blockedExpandedByKey }; // 拷贝磁盘已有阻塞展开态
  for (const [scopedKey, expanded] of patch.blockedOps) { // 按操作先后顺序重放展开/收起变更
    nextBlocked = applyBlockedExpandedUpdate(nextBlocked, scopedKey, expanded); // 展开刷新至最新 LRU 位，收起直接删键并维持 64 上限
  }

  return {
    dismissedIssueKeysByKey: prunedDismissed, // 返回受保护且有界的已确认告警映射
    blockedExpandedByKey: nextBlocked, // 返回严格 64 LRU 的阻塞展开映射
  };
}

// ======================== 模块级按设置域单例状态与单写队列 ========================
// 原因：按照 DEC-MOB001-session-dock-06 将状态机与单写队列置于模块级按设置域单例作用域，杜绝多入口或组件卸载重挂时产生并发双写与陈旧状态；影响范围：全文件。
let currentSnapshot: DeviceUiDocument = createEmptyDeviceUiDocument(); // 当前供 UI 读取的规范内存快照
let lastSyncedDiskBase: DeviceUiDocument = createEmptyDeviceUiDocument(); // 最近一次确认的磁盘基线文档（不含尚未确认的本地补丁）
const activeHighKeysByScopedKey = new Map<string, Set<string>>(); // 记录各会话当前活跃高危告警键，用于豁免 16 条及 128 会话淘汰
const storeListeners = new Set<() => void>(); // 订阅内存快照变化的监听器集合

let hasHydratedFromDeviceSettings = false; // 标记非 Web 端是否已完成首次设备设置水合
let errorGuardActive = false; // 读盘 I/O 失败（status === "error"）时进入永久禁写保护直到可写状态到达
let inFlightDeviceSave = false; // 模块级单写队列互斥锁，确保任意时刻至多 1 个 save 在途
let inFlightDevicePatch: PendingDevicePatch | null = null; // 当前正在 await settings.save() 中的补丁，失败时无损合回 pendingDevicePatch
let pendingDevicePatch: PendingDevicePatch = createEmptyPendingPatch(); // 等待防抖或等待在途完成后写盘的本地补丁队列
let pendingFlushAfterInFlight = false; // 卸载时若遇在途写盘则置位，交接给接管端点或完成后立即串行补写
let awaitingReload = false; // save 返回 false 调用 reload() 后置位，等待响应式新 SettingsState 携带新 revision 到达
let awaitingReloadFailedRevision: string | null = null; // 触发 reload 前失败的旧 revision，严禁在等待期间重复消费该旧版本
let awaitingPostSaveRevision: string | null = null; // save 返回 true 但端点仍持旧 revision（尤其卸载重挂旧快照）时置位，阻断用旧版本续写（CR P1-2）
let retryCount = 0; // 当前写周期累计冲突重试次数（上限 2 次）
let pausedAfterExhaustion = false; // 超过 2 次冲突重试耗尽后暂停自动重试，待新 revision 或新用户显式操作唤醒
let exhaustedRevision: string | null = null; // 耗尽重试时停靠的版本号，防止同版本重渲染死循环
let lastSyncedDeviceRevision: string | null = null; // 最近一次完成水合、合并或写盘确认的文档版本号
let debounceTimer: ReturnType<typeof setTimeout> | null = null; // 250ms 防抖合批定时器句柄
let syncGeneration = 0; // 测试重置代数标记，reset 后令遗留异步任务静默退出

const registeredEndpoints: RegisteredEndpoint[] = []; // 当前挂载的设置同步端点队列
let activeEndpointId: number | null = null; // 当前唯一持有写盘权的端点 ID
let nextEndpointId = 1; // 端点自增编号

// 原因：判断当前运行平台是否为 Web，确保 Web 端全程跳过设备设置同步并零退化保留 localStorage；业务背景：MOB001-T08；影响范围：所有同步调度入口。
function isWebPlatform(): boolean {
  return Platform.OS === "web"; // 仅当平台严格为 web 时短路全部设备持久化逻辑
}

// 原因：通知所有 UI 订阅方重新读取最新设备偏好快照；业务背景：水合、外部新 revision 合并或本地显式更新后驱动界面重渲染；影响范围：subscribeDeviceUiStore。
function emitChange(): void {
  for (const listener of storeListeners) { // 依次触发所有已注册回调
    listener(); // 通知订阅组件刷新
  }
}

// 原因：安全清理 250ms 防抖定时器句柄；业务背景：防止防抖重排、ErrorGuard 拦截或测试重置时泄漏定时器；影响范围：防抖调度。
function clearDebounceTimer(): void {
  if (debounceTimer !== null) { // 仅在存在活动定时器时执行清除
    clearTimeout(debounceTimer); // 取消待触发落盘任务
    debounceTimer = null; // 复位句柄
  }
}

// 原因：查询当前模块级单例队列中唯一活跃的持久化端点；业务背景：支持多入口挂载去重与旧端点卸载后无缝交接；影响范围：handleEndpointStateSync 与 flush。
function getActiveEndpoint(): DeviceUiPersistenceEndpoint | null {
  if (activeEndpointId !== null) { // 优先复用既有锁定端点保持确定性
    const found = registeredEndpoints.find((item) => item.id === activeEndpointId); // 按 ID 查找活跃端点
    if (found) return found.endpoint; // 仍存活则直接返回
  }
  const writableCandidate = registeredEndpoints.find((item) => { // 优先挑选已处于 ready/invalid 可写状态的端点接管
    const s = item.endpoint.getState(); // 读取候选端点当前状态
    return s?.status === "ready" || s?.status === "invalid"; // 匹配可写分支
  });
  const chosen = writableCandidate ?? registeredEndpoints[0] ?? null; // 退而选择最早注册的可用端点
  activeEndpointId = chosen ? chosen.id : null; // 锁定新晋活跃端点 ID
  return chosen ? chosen.endpoint : null; // 返回选中的端点或 null
}

// 原因：基于给定磁盘基线与当前待落盘补丁（含在途补丁）重算内存快照并在发生实质变化时广播通知；业务背景：确保用户本地修改与磁盘基线合并后内存态始终完整一致；影响范围：所有读写路径。
function recomputeSnapshotFromBase(baseDoc: DeviceUiDocument): void {
  const combinedPatch = inFlightDevicePatch // 若存在在途补丁则先合并在途与最新待写补丁确保内存态不倒退
    ? mergePendingPatches(inFlightDevicePatch, pendingDevicePatch) // 最新本地改动覆盖在途改动
    : pendingDevicePatch; // 无在途补丁时直接采用当前待写补丁
  const nextDoc = applyPendingPatchToBase(baseDoc, combinedPatch, activeHighKeysByScopedKey); // 计算合并且经有界裁剪后的规范文档
  if (JSON.stringify(nextDoc) !== JSON.stringify(currentSnapshot)) { // 仅当语义内容变化时才更新引用并通知订阅方
    currentSnapshot = nextDoc; // 提交新内存快照
    emitChange(); // 广播变更
  } else {
    currentSnapshot = nextDoc; // 保持快照引用同步但不触发冗余重渲染
  }
}

// 原因：启动 250ms 防抖合批落盘定时器（严格拦截 Web、ErrorGuard、未水合、在途、等待 reload 与耗尽暂停态）；业务背景：TC-MOB001-SD-10 ①；影响范围：所有用户显式偏好修改。
function scheduleDebounceSave(): void {
  if (
    isWebPlatform() || // Web 端严禁调度设备写盘
    errorGuardActive || // ErrorGuard 期间严禁写盘覆盖磁盘
    !hasHydratedFromDeviceSettings || // 首次水合前严禁调度写盘（改动已留存 pendingDevicePatch 待水合合并）
    inFlightDeviceSave || // 在途期间不并发新调度，交由在途结束后按需续调
    awaitingReload || // 等待 reload 响应式新版本期间绝不消费旧 revision 重试
    awaitingPostSaveRevision !== null || // save 成功但新 revision 尚未响应到达期间严禁用旧 revision 续写（CR P1-2）
    pausedAfterExhaustion || // 重试耗尽暂停期间阻断自动重排
    isEmptyPendingPatch(pendingDevicePatch) // 无待落盘本地增量时不建定时器
  ) {
    return; // 任一前置守卫不满足立即短路
  }
  const activeState = getActiveEndpoint()?.getState(); // 检查活跃端点是否已处于可写状态
  if (!activeState || (activeState.status !== "ready" && activeState.status !== "invalid")) { // loading/error 态暂缓启动定时器
    return; // 等待后续 notifyUpdated 唤醒
  }
  clearDebounceTimer(); // 重置防抖窗口实现 250ms 内多次改动合并为 1 次 save
  const scheduledGeneration = syncGeneration; // 捕获当前代数避免重置后旧定时器误触
  debounceTimer = setTimeout(() => { // 注册 250ms 延时落盘回调
    debounceTimer = null; // 触发后清空定时器句柄
    if (scheduledGeneration !== syncGeneration) return; // 代数变化时静默作废
    void flushDevicePersistNow(); // 执行串行写盘
  }, DEVICE_UI_PERSIST_DEBOUNCE_MS); // 严格使用 250ms 防抖间隔
}

// 原因：模块级单写队列核心执行器，串行调用 settings.save(doc, rev) 判 boolean 成败并处理冲突 reload 与卸载续写；业务背景：DEC-MOB001-session-dock-06；影响范围：防抖到期、响应式新版本到达与卸载尽力 flush。
export async function flushDevicePersistNow(
  unmountFallbackState?: DeviceUiSettingsStateLike | null,
): Promise<void> {
  if (isWebPlatform() || errorGuardActive || awaitingReload || pausedAfterExhaustion || inFlightDeviceSave) {
    return; // Web 端、ErrorGuard、等待 reload、耗尽暂停或已有在途写盘时严格互斥退出
  }
  if (isEmptyPendingPatch(pendingDevicePatch)) { // 无待落盘变更时直接清理滞后标记并返回
    pendingFlushAfterInFlight = false; // 清除多余滞后标志
    return; // 无需写盘
  }
  if (!hasHydratedFromDeviceSettings && !unmountFallbackState) { // 未水合且非卸载兜底时暂不写盘，等待水合合并
    return; // 保留 pendingDevicePatch
  }

  const initialEndpoint = getActiveEndpoint(); // 获取当前活跃写盘端点
  const initialState = initialEndpoint?.getState() ?? unmountFallbackState ?? null; // 优先读取活跃端点状态，卸载孤立时回退捕获快照
  if (!initialState || initialState.status === "loading") { // 仍在加载时不发起写盘
    return; // 等待后续 notifyUpdated
  }
  if (initialState.status === "error") { // 进入 error 态立刻激活 ErrorGuard 并停止写盘
    errorGuardActive = true; // 锁定禁写保护
    return; // 安全退出
  }
  if (
    awaitingPostSaveRevision !== null &&
    ((initialState.status !== "ready" && initialState.status !== "invalid") ||
      !initialState.revision ||
      initialState.revision === awaitingPostSaveRevision)
  ) {
    return; // save 成功后新 revision 尚未到达，严禁用旧 revision 发起续写（CR P1-2）
  }

  clearDebounceTimer(); // 进入写盘流程时清理任何残留防抖定时器
  inFlightDeviceSave = true; // 获取模块级唯一在途写盘互斥锁
  const runGeneration = syncGeneration; // 记录本轮运行代数
  let fallbackStateForFirstTurn = unmountFallbackState ?? null; // 仅首轮卸载尽力 flush 使用捕获状态

  try {
    while (runGeneration === syncGeneration) { // 在同一有效代内串行处理本批与冲突/滞后补写
      if (isEmptyPendingPatch(pendingDevicePatch) || errorGuardActive || pausedAfterExhaustion || awaitingReload) {
        return; // 无补丁或进入禁止态时立即结束
      }
      const startEndpoint = getActiveEndpoint(); // 本轮发车前重新锁定当前活跃端点
      const settingsState = startEndpoint?.getState() ?? fallbackStateForFirstTurn; // 读取最新 SettingsState 快照
      fallbackStateForFirstTurn = null; // 消耗首轮卸载回退快照，后续轮次必须依赖活动端点

      if (!settingsState || settingsState.status === "loading") { // 端点被卸载或回到 loading 时保留补丁退出
        return; // 不丢弃 pendingDevicePatch
      }
      if (settingsState.status === "error") { // 异常态进入 ErrorGuard 永久禁写
        errorGuardActive = true; // 激活禁写守卫
        return; // 安全退出
      }
      const revision = settingsState.revision; // 读取当前文档乐观锁版本号（ready 与 invalid 均携带 revision）
      if (!revision) { // 缺少版本号时无法安全执行 CAS 写盘
        return; // 安全退出
      }
      if (awaitingPostSaveRevision !== null) { // 原因：写后新 revision 到达前阻断任何路径消费旧 revision 续写（CR P1-2）；影响范围：flushDevicePersistNow。
        if (revision === awaitingPostSaveRevision) {
          return; // 仍持旧 revision 时立即退出，保留 pendingDevicePatch 等待新快照到达
        }
        awaitingPostSaveRevision = null; // 确认已推进至新 revision，解除阻断
      }

      if (revision !== lastSyncedDeviceRevision) { // 发车前若检测到磁盘 revision 已前进，先合并最新基线防覆盖外部改动
        lastSyncedDiskBase =
          settingsState.status === "ready"
            ? normalizeDeviceUiPayload(settingsState.values)
            : createEmptyDeviceUiDocument(); // invalid 无 values 时取干净空基线
        lastSyncedDeviceRevision = revision; // 记录当前已同步版本
        recomputeSnapshotFromBase(lastSyncedDiskBase); // 合并基线与本地待写补丁同步内存态
      }

      const batchPatch = pendingDevicePatch; // 锁定本轮提交的增量快照作为在途补丁
      inFlightDevicePatch = batchPatch; // 暂存在途补丁以便失败时无损合回
      pendingDevicePatch = createEmptyPendingPatch(); // 清空待写队列以独立承接 await save 期间的新改动

      const docToSave = applyPendingPatchToBase(lastSyncedDiskBase, batchPatch, activeHighKeysByScopedKey); // 构造严格两字段干净写盘文档
      let saved = false; // 默认按失败处理，严格以返回的 boolean 判成败（绝不依赖 try/catch 控制流程）
      try { // 防御性包裹防止异常宿主实现导致在途锁无法释放
        saved = await settingsState.save(docToSave, revision); // 发起异步写盘并等待 boolean 结果
      } catch {
        saved = false; // 意外抛出时统一按写失败分支安全回滚补丁
      }

      if (runGeneration !== syncGeneration) { // 若异步等待期间测试已重置则直接放弃结果
        return; // 安全退出
      }

      if (saved) { // 保存成功：确认本批增量已落盘，检查期间是否发生重挂或滞后补丁
        inFlightDevicePatch = null; // 释放已落盘的在途补丁
        retryCount = 0; // 重置冲突重试计数
        lastSyncedDiskBase = docToSave; // 先锁定本次已落盘磁盘基线，防止重挂旧快照回退偏好（CR P1-2）
        const postEndpoint = getActiveEndpoint(); // 重新读取当前活跃端点检查是否发生卸载/重挂
        const postState = postEndpoint?.getState(); // 读取最新 SettingsState
        if (
          postState &&
          (postState.status === "ready" || postState.status === "invalid") &&
          postState.revision &&
          postState.revision !== revision
        ) { // 仅当确认宿主已推进至新 revision 时才清除等待标记并吸纳最新基线
          awaitingPostSaveRevision = null; // 新版本号已到达，解除写后等待阻断
          lastSyncedDeviceRevision = postState.revision; // 记录宿主推进后的最新版本号
          if (postState.status === "ready") {
            lastSyncedDiskBase = normalizeDeviceUiPayload(postState.values); // 宿主同步更新 values 时吸纳最新磁盘基线
          }
        } else { // 否则（含重挂端点 B 仍持旧 revision 或已卸载）阻断以旧 revision 续写，直到响应式新版本到达（CR P1-2）
          awaitingPostSaveRevision = revision; // 锁定待超越的旧版本号
          lastSyncedDeviceRevision = null; // 清除旧端点版本印记，确保新版本到达时必触发合并重算
        }
        recomputeSnapshotFromBase(lastSyncedDiskBase); // 结合任何在途期间新增的 pendingDevicePatch 刷新内存快照

        if (!isEmptyPendingPatch(pendingDevicePatch)) { // 在途期间（或重挂后）产生了新本地补丁
          if (pendingFlushAfterInFlight && postEndpoint && awaitingPostSaveRevision === null) { // 仅当已取得新 revision 且存在滞后补写请求时立即串行补写
            pendingFlushAfterInFlight = false; // 消耗滞后补写标志
            continue; // 在同一单写锁内串行立即执行下一轮 save
          }
          return; // 否则交由 finally（或等待新 revision 到达的 handleEndpointStateSync）处理
        }
        pendingFlushAfterInFlight = false; // 无剩余补丁时复位滞后补写标志
        return; // 本轮保存彻底完成
      }

      // save() 返回 false：将失败的在途补丁无损合回 pendingDevicePatch（期间新操作覆盖旧操作）
      pendingDevicePatch = mergePendingPatches(batchPatch, pendingDevicePatch); // 合并回退补丁与新产生补丁
      inFlightDevicePatch = null; // 清空在途引用
      recomputeSnapshotFromBase(lastSyncedDiskBase); // 保持内存快照继续体现用户本地操作

      const postFailEndpoint = getActiveEndpoint(); // 检查当前是否仍有挂载中的端点
      const postFailState = postFailEndpoint?.getState(); // 读取失败后最新设置状态
      if (!postFailState) { // 若最后端点已在 await save 期间卸载，保留 pendingDevicePatch 等下次重挂接管
        return; // 安全退出（绝不清空 pendingDevicePatch）
      }
      if (postFailState.status === "error") { // 写失败后若状态退化为 error，立即进入 ErrorGuard 禁写
        errorGuardActive = true; // 锁定 ErrorGuard
        return; // 安全退出
      }
      if (postFailState.status === "loading") { // 切入加载态时暂停等待后续 notifyUpdated
        return; // 保留 pendingDevicePatch 等待就绪唤醒
      }

      if (retryCount >= DEVICE_UI_MAX_CONFLICT_RETRIES) { // 已耗尽最多 2 次冲突重试上限：停止自动重试并暂停
        pausedAfterExhaustion = true; // 置位耗尽暂停标记
        exhaustedRevision = postFailState.revision ?? revision; // 锁定耗尽版本号防止重复渲染死循环
        awaitingReload = false; // 清除等待 reload 标志
        awaitingReloadFailedRevision = null; // 清除旧失败版本引用
        pendingFlushAfterInFlight = false; // 清除滞后补写标记避免无休止触发
        return; // 保留 pendingDevicePatch 待新 revision 或用户新操作唤醒
      }

      // 消耗 1 次重试额度，置 awaitingReload = true 并调用 reload(): Promise<void> 等待新响应式 SettingsState
      retryCount += 1; // 递增已消耗冲突重试次数（1 -> 2）
      awaitingReload = true; // 进入等待 reload 响应式新快照阶段
      awaitingReloadFailedRevision = revision; // 锁定失败前旧版本，严禁重复消费旧闭包 revision
      try { // 调用宿主 reload() 触发新快照拉取
        await postFailState.reload(); // 等待 reload Promise<void> 完成
      } catch {
        // 原因：reload 异常时不崩溃，保留 awaitingReload 交由后续新状态或耗尽机制处理；影响范围：flushDevicePersistNow。
      }

      if (runGeneration !== syncGeneration) { // 重置代数已变化时立即终止
        return; // 安全退出
      }

      const afterReloadEndpoint = getActiveEndpoint(); // 重新读取端点检查 reload 期间是否卸载或已被响应式更新
      const afterReloadState = afterReloadEndpoint?.getState(); // 读取最新设置状态
      if (!afterReloadState) { // 若在 await reload 期间全部卸载，重置等待标志保留补丁待重挂补写
        awaitingReload = false; // 清除旧端点等待标记
        awaitingReloadFailedRevision = null; // 清除旧版本引用
        return; // 保留 pendingDevicePatch 等待下次挂载
      }
      if (afterReloadState.status === "error") { // reload 返回错误态时进入 ErrorGuard 永久禁写
        errorGuardActive = true; // 激活 ErrorGuard
        awaitingReload = false; // 清除等待标志
        awaitingReloadFailedRevision = null; // 清除版本引用
        return; // 安全退出
      }
      if (
        (afterReloadState.status === "ready" || afterReloadState.status === "invalid") &&
        afterReloadState.revision &&
        afterReloadState.revision !== revision
      ) { // 若 reload() 返回前已同步提交更新后的新 revision，立即解除等待并合并新基线重试
        awaitingReload = false; // 解除等待标志
        awaitingReloadFailedRevision = null; // 清除旧版本引用
        lastSyncedDiskBase =
          afterReloadState.status === "ready"
            ? normalizeDeviceUiPayload(afterReloadState.values)
            : createEmptyDeviceUiDocument(); // invalid 取空基线
        lastSyncedDeviceRevision = afterReloadState.revision; // 记录新版本
        recomputeSnapshotFromBase(lastSyncedDiskBase); // 合并外部新基线与本地待写补丁
        continue; // 在单写队列内立即发起本次重放
      }

      // 常规响应式场景：reload() 仅 resolve void 且尚未收到新 revision，保留 awaitingReload = true 并退出等待 notifyUpdated
      return; // 严禁消费旧 revision 重放
    }
  } finally {
    if (runGeneration === syncGeneration) { // 仅当未被测试重置打断时释放互斥锁并安排尾随变更
      inFlightDeviceSave = false; // 释放模块级单写队列锁
      inFlightDevicePatch = null; // 防御性清理在途补丁引用（失败路径前面已合并回 pendingDevicePatch）
      if (
        !isEmptyPendingPatch(pendingDevicePatch) &&
        !awaitingReload &&
        awaitingPostSaveRevision === null &&
        !pausedAfterExhaustion &&
        !errorGuardActive &&
        getActiveEndpoint()
      ) {
        if (pendingFlushAfterInFlight) { // 若卸载/重挂期间标记了滞后补写且此刻已有可写端点，立即串行补写
          pendingFlushAfterInFlight = false; // 消耗滞后补写标记
          void flushDevicePersistNow(); // 立即串行补写
        } else if (!debounceTimer) { // 否则按 250ms 防抖安排尾随本地变更落盘
          scheduleDebounceSave(); // 触发防抖调度
        }
      }
    }
  }
}

// 原因：响应宿主 SettingsState 变更（首次水合、退出 ErrorGuard、awaitingReload 收到新 revision、外部变更合并）；业务背景：DEC-MOB001-session-dock-06；影响范围：NativeDeviceUiStoreSync 与单测端点。
function handleEndpointStateSync(state: DeviceUiSettingsStateLike | null): void {
  if (isWebPlatform() || !state || state.status === "loading") { // Web 端或加载中均不执行状态机推进
    return; // 直接短路
  }

  if (state.status === "error") { // 读盘 I/O 失败：严格进入 ErrorGuard 永久禁写直到恢复 ready/invalid（禁止清除 awaitingPostSaveRevision，防恢复旧版时误回退/续写，Plan A 项 2）
    errorGuardActive = true; // 激活禁写保护
    clearDebounceTimer(); // 取消任何未触发防抖定时器
    awaitingReload = false; // 清除等待 reload 标记
    awaitingReloadFailedRevision = null; // 清除失败版本记录
    return; // 保持内存可用但不向磁盘写入任何内容
  }

  // 到达此处必为 "ready" 或 "invalid"（均持有有效 revision，允许退出 ErrorGuard）
  errorGuardActive = false; // 收到可写状态即退出 ErrorGuard 保护
  const incomingBase =
    state.status === "ready"
      ? normalizeDeviceUiPayload(state.values) // ready 经归一化保留有效子字段、损坏字段归空
      : createEmptyDeviceUiDocument(); // invalid 无 values，渲染干净空基线

  if (!hasHydratedFromDeviceSettings) { // 首次单次水合：绝不主动回写磁盘，仅在存在前置用户修改时调度补写
    hasHydratedFromDeviceSettings = true; // 锁定已完成首次水合标记
    lastSyncedDiskBase = incomingBase; // 记录首次水合磁盘基线
    lastSyncedDeviceRevision = state.revision; // 记录首次水合版本号
    recomputeSnapshotFromBase(incomingBase); // 若水合前已有本地操作则合并保留
    if (!isEmptyPendingPatch(pendingDevicePatch)) { // 仅当存在水合前（如 ErrorGuard/loading 期间）显式操作时才调度落盘
      scheduleDebounceSave(); // 按 250ms 防抖合批写盘
    }
    return; // 首水合净空时不产生任何 save() 调用
  }

  if (inFlightDeviceSave) { // 若当前正有 save 在途，由在途流程收尾时读取最新端点状态，严禁并发第二写
    return; // 严格维持 maxConcurrentSaves <= 1
  }

  if (awaitingReload) { // 处于冲突 reload 等待态时，严禁消费旧 revision，仅当新 revision 到达才合并重放
    if (!state.revision || state.revision === awaitingReloadFailedRevision) { // 重复收到旧 revision（如 r7）直接忽略
      return; // 继续等待响应式新快照
    }
    awaitingReload = false; // 确认收到新 revision（如 r8/r9），退出等待态
    awaitingReloadFailedRevision = null; // 清空旧版本拦截
    lastSyncedDiskBase = incomingBase; // 吸纳外部新磁盘基线
    lastSyncedDeviceRevision = state.revision; // 记录新版本号
    recomputeSnapshotFromBase(incomingBase); // 按「新磁盘基线 + pendingDevicePatch」合并保留外部无关改动与本地更新
    void flushDevicePersistNow(); // 立即以新 revision 重放保存（仍受最多 2 次上限约束）
    return; // 完成本次冲突重放触发
  }

  if (awaitingPostSaveRevision !== null) { // 原因：save 成功后新 revision 尚未到达前（如重挂仍持旧 revision），阻断旧快照回退基线与旧版本续写，直到响应式新 revision 到达才合并重放（CR P1-2）；影响范围：handleEndpointStateSync。
    if (!state.revision || state.revision === awaitingPostSaveRevision) {
      return; // 仍为旧 revision 时直接忽略，保留 lastSyncedDiskBase 与 pendingDevicePatch
    }
    awaitingPostSaveRevision = null; // 确认收到新 revision，解除写后等待阻断
    lastSyncedDiskBase = incomingBase; // 吸纳新磁盘基线
    lastSyncedDeviceRevision = state.revision; // 记录新版本号
    recomputeSnapshotFromBase(incomingBase); // 合并新基线与积压本地补丁
    if (!isEmptyPendingPatch(pendingDevicePatch)) {
      pendingFlushAfterInFlight = false; // 消耗滞后补写标志
      void flushDevicePersistNow(); // 以新 revision 立即合并重放
    }
    return;
  }

  if (pausedAfterExhaustion) { // 重试耗尽暂停态：停靠旧版本不重跑，仅当全新 revision 到达才自动恢复
    if (!state.revision || state.revision === exhaustedRevision) { // 同版本下保持暂停避免死循环
      return; // 继续暂停
    }
    pausedAfterExhaustion = false; // 观测到新 revision 说明外部状态已刷新，解除暂停
    exhaustedRevision = null; // 清除旧耗尽版本记录
    retryCount = 0; // 复位重试计数器
  }

  if (state.revision && state.revision !== lastSyncedDeviceRevision) { // 检测到来自同域重挂或外部写入的新版本号
    lastSyncedDiskBase = incomingBase; // 更新本地认知的磁盘基线
    lastSyncedDeviceRevision = state.revision; // 记录最新版本号
    recomputeSnapshotFromBase(incomingBase); // 以新基线重放待落盘增量并通知界面刷新
  }

  if (!isEmptyPendingPatch(pendingDevicePatch)) { // 若存在积压本地补丁（如重挂后待补写）则触发补写
    if (pendingFlushAfterInFlight) { // 曾遇在途卸载请求过立即补写时直接串行补写
      pendingFlushAfterInFlight = false; // 消耗滞后补写标志
      void flushDevicePersistNow(); // 立即执行串行补写
    } else if (!debounceTimer) { // 尚未排期防抖定时器时开启 250ms 防抖
      scheduleDebounceSave(); // 调度补写
    }
  }
}

// 原因：向模块级单例单写队列注册客户端持久化端点，支持同设置域卸载重挂接管与未在途卸载尽力 flush；业务背景：TC-MOB001-SD-10 ⑦；影响范围：NativeDeviceUiStoreSync 与单测。
export function bindDeviceUiPersistenceEndpoint(
  endpoint: DeviceUiPersistenceEndpoint,
): DeviceUiPersistenceBinding {
  const id = nextEndpointId++; // 分配本实例唯一端点编号
  registeredEndpoints.push({ id, endpoint }); // 加入活跃端点列表
  if (activeEndpointId === null) { // 若当前无活跃主端点（首次挂载或全部卸载后重挂）则立即接管写盘权
    activeEndpointId = id; // 锁定当前活跃端点
  }

  if (!isWebPlatform()) { // 仅非 Web 端在挂载时同步一次端点初始状态并接管模块级队列
    handleEndpointStateSync(endpoint.getState()); // 触发首次水合或重挂后的队列接管
  }

  let disposed = false; // 幂等销毁标记防止重复 dispose 误操作
  return {
    notifyUpdated: () => {
      if (disposed || isWebPlatform()) return; // 已销毁或 Web 端直接短路
      handleEndpointStateSync(endpoint.getState()); // 响应宿主新 SettingsState 或新 revision
    },
    flush: async () => {
      if (disposed || isWebPlatform()) return; // 已销毁或 Web 端直接短路
      if (inFlightDeviceSave) { // 在途期间调用 flush 置 pendingFlushAfterInFlight = true 等待串行接力
        pendingFlushAfterInFlight = true; // 标记在途完成后立即补写
        return; // 严禁并发第二个 save
      }
      const currentState = endpoint.getState(); // 读取最新端点状态核对是否仍滞留旧 revision
      if (
        awaitingPostSaveRevision !== null &&
        (!currentState ||
          (currentState.status !== "ready" && currentState.status !== "invalid") ||
          !currentState.revision ||
          currentState.revision === awaitingPostSaveRevision)
      ) {
        pendingFlushAfterInFlight = true; // 等待新 revision 到达后再由 handleEndpointStateSync 串行补写
        return; // 阻断以旧 revision 续写（CR P1-2）
      }
      await flushDevicePersistNow(currentState); // 未在途时立即执行一次串行写盘
    },
    dispose: () => {
      if (disposed) return; // 防止重复释放
      disposed = true; // 标记本端点已卸载
      const capturedState = endpoint.getState(); // 卸载前捕获最后已知设置状态供尽力 flush 使用
      const index = registeredEndpoints.findIndex((item) => item.id === id); // 查找并移除本端点
      if (index !== -1) {
        registeredEndpoints.splice(index, 1);
      }
      if (activeEndpointId === id) { // 若卸载的是当前活跃写盘端点，执行卸载交接或尽力收口
        activeEndpointId = null; // 释放活跃占用
        const nextActive = getActiveEndpoint(); // 检查是否还有其他同域实例挂载存活
        if (inFlightDeviceSave) { // 在途写盘期间卸载：标记待续写并等待同域重挂或完成后接力
          if (!nextActive || !isEmptyPendingPatch(pendingDevicePatch)) {
            pendingFlushAfterInFlight = true; // 置位滞后补写标志
          }
          return; // 不打断正在执行的在途 save
        }
        if (!nextActive) { // 最后一个端点卸载且当前未在途：取消防抖并尽力 flush 一次
          clearDebounceTimer(); // 立即取消延迟等待
          if (!isEmptyPendingPatch(pendingDevicePatch)) { // 仅存在未确认补丁时执行尽力 flush
            void flushDevicePersistNow(capturedState); // 未在途卸载尽力落盘一次
          }
        } else { // 仍有其他端点接管时唤醒新端点状态同步
          handleEndpointStateSync(nextActive.getState()); // 交接写盘调度权
        }
      }
    },
  };
}

// ======================== T09 与外部组件消费接口 ========================

// 原因：读取当前内存态完整设备持久化文档快照；业务背景：供 React useSyncExternalStore 或纯逻辑读取使用；影响范围：T09 与单测。
export function getDeviceUiSnapshot(): DeviceUiDocument {
  return currentSnapshot; // 返回当前规范化后的两字段快照
}

// 原因：订阅设备级偏好内存态变化（返回取消订阅函数）；业务背景：供原生端 Sheet 响应式刷新告警与阻塞展开状态；影响范围：T09。
export function subscribeDeviceUiStore(listener: () => void): () => void {
  storeListeners.add(listener); // 注册监听器
  return () => {
    storeListeners.delete(listener); // 卸载时移除监听器
  };
}

// 原因：同步更新指定 (hostId, parentAgentId) 当前活跃高危告警键集合，确保后续裁剪与 128 会话淘汰精准豁免活跃高危会话；业务背景：TC-MOB001-SD-10 ⑨；影响范围：T09 与单测。
export function setSessionActiveHighIssueKeys(
  hostId: string | null | undefined,
  parentAgentId: string,
  activeHighKeys: readonly string[],
): void {
  const cleanParent = typeof parentAgentId === "string" ? parentAgentId.trim() : ""; // 校验父会话 ID 非空
  if (!cleanParent) return; // 空父会话 ID 直接忽略
  const scopedKey = toHostScopedParentKey(hostId, cleanParent); // 计算多 Host 隔离复合键
  const cleanSet = new Set(dedupeValidIssueKeys(activeHighKeys)); // 归一化活跃高危键集合
  if (cleanSet.size === 0) { // 当前无活跃高危键时移除记录以释放豁免标记
    activeHighKeysByScopedKey.delete(scopedKey); // 移除活跃标记
  } else {
    activeHighKeysByScopedKey.set(scopedKey, cleanSet); // 登记活跃高危键集合
  }
}

// 原因：读取指定 (hostId, parentAgentId) 的已确认/忽略告警键列表；业务背景：隔离不同 Host 同名父会话偏好；影响范围：T09 与单测。
export function getDeviceDismissedIssueKeys(
  hostId: string | null | undefined,
  parentAgentId: string,
): string[] {
  const cleanParent = typeof parentAgentId === "string" ? parentAgentId.trim() : ""; // 校验父会话 ID
  if (!cleanParent) return []; // 空 ID 返回空列表
  const scopedKey = toHostScopedParentKey(hostId, cleanParent); // 构造多 Host 隔离复合键
  return currentSnapshot.dismissedIssueKeysByKey[scopedKey] ?? []; // 返回对应列表副本或空数组
}

// 原因：记录一次显式「忽略告警」用户操作（支持传入当前 activeHighKeys 以豁免活跃键及当前会话），并在非 Web 端触发 250ms 防抖写盘；业务背景：T09 原生 Sheet 告警忽略；影响范围：pendingDevicePatch 与快照。
export function dismissDeviceIssueKey(
  hostId: string | null | undefined,
  parentAgentId: string,
  issueKey: string,
  options?: { readonly activeHighKeys?: readonly string[] },
): void {
  const cleanParent = typeof parentAgentId === "string" ? parentAgentId.trim() : ""; // 校验父会话 ID
  const cleanIssue = typeof issueKey === "string" ? issueKey.trim() : ""; // 校验告警键非空
  if (!cleanParent || !cleanIssue) return; // 非法空参直接忽略
  const scopedKey = toHostScopedParentKey(hostId, cleanParent); // 计算隔离复合键
  if (options?.activeHighKeys !== undefined) { // 若调用方传入当前活跃高危键则同步刷新豁免索引
    setSessionActiveHighIssueKeys(hostId, cleanParent, options.activeHighKeys); // 更新活跃豁免集合
  }

  const prevOp = pendingDevicePatch.dismissedOps.get(scopedKey); // 读取该会话既有待写操作
  if (!prevOp) { // 无待写操作时新建增量追加条目
    pendingDevicePatch.dismissedOps.set(scopedKey, { kind: "add", keys: [cleanIssue] });
  } else { // 已有操作时追加新键并将该会话移至末尾最新位置
    pendingDevicePatch.dismissedOps.delete(scopedKey);
    pendingDevicePatch.dismissedOps.set(scopedKey, {
      kind: prevOp.kind,
      keys: dedupeValidIssueKeys([...prevOp.keys, cleanIssue]), // 去重保持最新顺序
    });
  }

  pausedAfterExhaustion = false; // 用户新的显式操作开启全新写盘周期，解除耗尽暂停态
  exhaustedRevision = null; // 清除历史耗尽版本号
  retryCount = 0; // 复位重试计数
  recomputeSnapshotFromBase(lastSyncedDiskBase); // 立即刷新内存态保障界面响应（含 ErrorGuard 期间非阻断可用）
  scheduleDebounceSave(); // 触发 250ms 防抖合批写盘
}

// 原因：显式覆写或清空指定 (hostId, parentAgentId) 的已确认告警键集合（例如新告警破窗清空已确认键）；业务背景：对齐状态机重置逻辑；影响范围：T09 与单测。
export function setDeviceDismissedIssueKeys(
  hostId: string | null | undefined,
  parentAgentId: string,
  issueKeys: readonly string[],
  options?: { readonly activeHighKeys?: readonly string[] },
): void {
  const cleanParent = typeof parentAgentId === "string" ? parentAgentId.trim() : ""; // 校验父会话 ID
  if (!cleanParent) return; // 空 ID 忽略
  const scopedKey = toHostScopedParentKey(hostId, cleanParent); // 计算隔离复合键
  if (options?.activeHighKeys !== undefined) { // 同步更新活跃高危豁免集合
    setSessionActiveHighIssueKeys(hostId, cleanParent, options.activeHighKeys);
  }
  const cleanList = dedupeValidIssueKeys(issueKeys); // 清洗输入列表
  pendingDevicePatch.dismissedOps.delete(scopedKey); // 移至末尾最新位
  pendingDevicePatch.dismissedOps.set(scopedKey, { kind: "replace", keys: cleanList }); // 记录完整替换操作

  pausedAfterExhaustion = false; // 显式用户操作解除耗尽暂停
  exhaustedRevision = null; // 清空旧耗尽版本
  retryCount = 0; // 复位重试次数
  recomputeSnapshotFromBase(lastSyncedDiskBase); // 更新内存快照并通知订阅方
  scheduleDebounceSave(); // 触发 250ms 防抖合批写盘
}

// 原因：读取指定 (hostId, parentAgentId) 的阻塞条展开状态（仅 true 为展开，其余均为 false）；业务背景：T09 原生 Sheet 阻塞条记忆；影响范围：T09 与单测。
export function getDeviceBlockedExpanded(
  hostId: string | null | undefined,
  parentAgentId: string,
): boolean {
  const cleanParent = typeof parentAgentId === "string" ? parentAgentId.trim() : ""; // 校验父会话 ID
  if (!cleanParent) return false; // 空 ID 默认收起
  const scopedKey = toHostScopedParentKey(hostId, cleanParent); // 构造隔离复合键
  return currentSnapshot.blockedExpandedByKey[scopedKey] === true; // 仅严格为 true 时视为展开
}

// 原因：显式设置指定 (hostId, parentAgentId) 的阻塞条展开态（展开先删后插维持 64 LRU 最新位，收起直接删键不写 false）；业务背景：DEC-MOB001-session-dock-06；影响范围：T09 与单测。
export function setDeviceBlockedExpanded(
  hostId: string | null | undefined,
  parentAgentId: string,
  expanded: boolean,
): void {
  const cleanParent = typeof parentAgentId === "string" ? parentAgentId.trim() : ""; // 校验父会话 ID
  if (!cleanParent) return; // 空 ID 忽略
  const scopedKey = toHostScopedParentKey(hostId, cleanParent); // 计算隔离复合键
  pendingDevicePatch.blockedOps.delete(scopedKey); // 先删后插维持 LRU 最新位置
  pendingDevicePatch.blockedOps.set(scopedKey, expanded); // true 代表展开、false 代表删键收起

  pausedAfterExhaustion = false; // 用户显式变更解除耗尽暂停
  exhaustedRevision = null; // 清空旧耗尽版本
  retryCount = 0; // 复位重试次数
  recomputeSnapshotFromBase(lastSyncedDiskBase); // 更新内存态（超 64 自动淘汰最旧展开键）
  scheduleDebounceSave(); // 触发 250ms 防抖合批写盘
}

// 原因：返回当前设备持久化状态机的实时诊断视图（不暴露敏感载荷）；业务背景：单测断言内部态转换与防并发计数；影响范围：tests/device-ui-settings-sync.test.ts。
export function getDeviceUiSyncDiagnostics(): DeviceUiSyncDiagnostics {
  let status: DeviceUiSyncDiagnostics["status"] = "unloaded"; // 默认未加载态
  if (errorGuardActive) { // ErrorGuard 最高优先级
    status = "error_guard";
  } else if (pausedAfterExhaustion) { // 重试耗尽暂停态
    status = "paused";
  } else if (awaitingReload) { // 等待 reload 响应式新快照态
    status = "awaiting_reload";
  } else if (inFlightDeviceSave) { // 在途写盘态
    status = "in_flight";
  } else if (!isEmptyPendingPatch(pendingDevicePatch) || debounceTimer !== null) { // 待写防抖态
    status = "pending";
  } else if (hasHydratedFromDeviceSettings) { // 已水合同步基线态
    status = "hydrated";
  }

  return {
    status,
    errorGuard: errorGuardActive,
    awaitingReload,
    paused: pausedAfterExhaustion,
    retryCount,
    pendingFlushAfterInFlight,
    lastSyncedRevision: lastSyncedDeviceRevision,
    hasPendingPatch: !isEmptyPendingPatch(pendingDevicePatch),
    inFlightSave: inFlightDeviceSave,
    activeEndpointCount: registeredEndpoints.length,
  };
}

// 原因：单测专用彻底重置函数，清空模块级单写队列、定时器、基线与端点映射防止跨用例串扰；业务背景：TC-MOB001-SD-10 跨用例与冷重启模拟；影响范围：tests/device-ui-settings-sync.test.ts。
export function resetSessionDockDeviceUiStoreForTest(): void {
  syncGeneration += 1; // 递增代数使遗留在途 Promise 回调自动失效
  clearDebounceTimer(); // 清理防抖定时器
  currentSnapshot = createEmptyDeviceUiDocument(); // 复位内存快照
  lastSyncedDiskBase = createEmptyDeviceUiDocument(); // 复位磁盘基线
  activeHighKeysByScopedKey.clear(); // 清空活跃高危键豁免表
  storeListeners.clear(); // 清空订阅者
  hasHydratedFromDeviceSettings = false; // 复位水合标记
  errorGuardActive = false; // 复位 ErrorGuard
  inFlightDeviceSave = false; // 复位在途锁
  inFlightDevicePatch = null; // 复位在途补丁
  pendingDevicePatch = createEmptyPendingPatch(); // 清空待写补丁
  pendingFlushAfterInFlight = false; // 复位卸载滞后补写标志
  awaitingReload = false; // 复位 reload 等待标记
  awaitingReloadFailedRevision = null; // 清空失败版本记录
  awaitingPostSaveRevision = null; // 清空写后新版本等待记录（CR P1-2）
  retryCount = 0; // 归零重试计数
  pausedAfterExhaustion = false; // 复位耗尽暂停态
  exhaustedRevision = null; // 清空耗尽版本号
  lastSyncedDeviceRevision = null; // 清空版本记录
  registeredEndpoints.length = 0; // 清空活动端点列表
  activeEndpointId = null; // 释放活跃端点占用
}

// ======================== React 桥接组件（Platform.OS === "web" 短路） ========================
// 原因：运行时安全获取宿主注入的 useSettings，兼容缺失该 Hook 的旧宿主及 Node tsx 纯单测环境；业务背景：避免加载阶段崩溃并降级内存态；影响范围：NativeDeviceUiStoreSync。
const useSafeSettings: <Schema extends ZodType>(
  definition: SettingsDefinition<Schema>,
) => SettingsState<Schema> | null =
  typeof (pluginClient as { useSettings?: unknown }).useSettings === "function"
    ? (
        pluginClient as unknown as {
          useSettings: <Schema extends ZodType>(definition: SettingsDefinition<Schema>) => SettingsState<Schema>;
        }
      ).useSettings
    : () => null;

// 原因：仅在非 Web 平台挂载的内部 Hook 同步桥，负责订阅 useSettings(sessionDockDeviceUiSettings) 并驱动模块级单例队列；业务背景：防止 Web 端调用设备设置 Hook；影响范围：DeviceUiStoreSync。
function NativeDeviceUiStoreSync(): null {
  const settings = useSafeSettings(sessionDockDeviceUiSettings); // 订阅宿主 AsyncStorage 驱动的设备级两字段设置
  const settingsRef = useRef<DeviceUiSettingsStateLike | null>(settings); // 保存最新渲染的 SettingsState 引用防旧闭包读脏
  settingsRef.current = settings; // 每帧刷新引用确保 async 保存与 reload 读到最新状态
  const bindingRef = useRef<DeviceUiPersistenceBinding | null>(null); // 持有当前实例在模块级单例队列的绑定句柄

  useEffect(() => { // 挂载注册端点、卸载自动交接或尽力 flush
    if (!settingsRef.current) { // 宿主未注入 useSettings 能力时保持纯内存降级不注册无效端点
      return;
    }
    const binding = bindDeviceUiPersistenceEndpoint({
      getState: () => settingsRef.current, // 通过 Ref 实时读取最新状态对象
    });
    bindingRef.current = binding; // 缓存句柄供依赖变化时通知唤醒
    return () => {
      binding.dispose(); // 注销端点并触发在途标记或未在途尽力 flush
      if (bindingRef.current === binding) { // 避免误清其他代次句柄
        bindingRef.current = null;
      }
    };
  }, []);

  const settingsStatus = settings?.status ?? "loading"; // 提取状态判别字段用于精准驱动副作用
  const settingsRevision =
    settings && (settings.status === "ready" || settings.status === "invalid") ? settings.revision : undefined; // 提取携带版本分支的 revision
  const settingsValues = settings && settings.status === "ready" ? settings.values : undefined; // 提取 ready 分支下的设置文档

  useEffect(() => { // 状态、版本号或载荷变化时唤醒模块级状态机处理水合/退出 ErrorGuard/reload 恢复
    if (!settings) { // 缺能力时直接跳过
      return;
    }
    bindingRef.current?.notifyUpdated(); // 驱动模块级状态机推进
  }, [settings, settingsStatus, settingsRevision, settingsValues]);

  return null; // 同步桥不产生任何可视化或无障碍节点
}

// 原因：导出跨端设备 UI 持久化同步组件，外层前置判断 Platform.OS === "web" 直接返回 null 短路不挂载 useSettings；业务背景：保证 Web 端继续零回归使用 localStorage 与内存 blockedExpandedByParent；影响范围：T09 原生入口与 Web 回归。
export function DeviceUiStoreSync(): ReactElement | null {
  if (Platform.OS === "web") { // Web 端严禁挂载 useSettings 与任何设备级读写，保证 0 次设备同步调用
    return null; // 短路返回 null
  }
  return createElement(NativeDeviceUiStoreSync); // 非 Web（iOS / Android）挂载内部 Hook 同步桥
}
