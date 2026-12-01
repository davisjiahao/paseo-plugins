// 改动原因：完善单仓安全归档弹窗纯逻辑模型（P0-S1 防旧缓存复用、暂停拦截、作用域绑定与 P2-T1 逐行注释）；业务背景：解耦 React Native 运行时，便于在真实 TanStack Query 与单测中锁定 fail-closed 门禁、尝试序号隔离与迟到回调防串台；影响范围：SingleWorkspaceArchiveModal.tsx 与 tests/single-workspace-archive-ui.test.ts
import type { SingleWorkspaceArchiveInspect } from "../../shared/rpc"; // 引入前后端共享的单仓只读预检结果类型

let nextInspectAttemptSequence = 0; // 全局单调递增预检尝试序号，确保即使弹窗卸载重挂也绝不碰撞旧缓存键（P0-S1）

/**
 * 改动原因：生成全局唯一的单调递增预检尝试序号（P0-S1）；
 * 业务背景：解决宿主 QueryClient 默认 refetchOnMount:false 时同一工作区关闭重开或卸载重挂复用旧干净缓存的问题；
 * 影响范围：`advanceInspectAttemptState`、`SingleWorkspaceArchiveModal` 与单测。
 */
export function allocateInspectAttemptId(): number { // 分配下一个严格递增的预检尝试 ID
  nextInspectAttemptSequence += 1; // 递增模块级计数器
  return nextInspectAttemptSequence; // 返回本次打开/切换专属的尝试序号
} // 结束 allocateInspectAttemptId

/**
 * 改动原因：定义单仓安全归档弹窗当前打开与目标作用域尝试状态（P0-S1）；
 * 业务背景：在渲染首帧同步追踪弹窗开关与 `(hostId, workspaceId)` 变化，无需等待异步 `useEffect` 即完成状态隔离；
 * 影响范围：`advanceInspectAttemptState` 与 `SingleWorkspaceArchiveModal`。
 */
export interface InspectAttemptState { // 弹窗同步作用域尝试状态
  readonly open: boolean; // 上一次已同步的弹窗显隐态
  readonly targetKey: string; // 上一次已同步的 `${hostId}:${workspaceId}` 目标键
  readonly attemptId: number; // 当前或最近一次分配的单调递增尝试 ID
} // 结束 InspectAttemptState

/**
 * 改动原因：构造关闭态初始尝试状态（P0-S1）；
 * 业务背景：统一组件初始状态与单测起点；
 * 影响范围：`SingleWorkspaceArchiveModal` 与单测。
 */
export function createInitialInspectAttemptState(): InspectAttemptState { // 创建初始关闭态尝试状态
  return { open: false, targetKey: "", attemptId: 0 }; // 初始未打开且尝试 ID 为 0
} // 结束 createInitialInspectAttemptState

/**
 * 改动原因：在渲染期同步推进弹窗打开/目标切换的 `inspectAttemptId`（P0-S1）；
 * 业务背景：当 `open` 由 false→true 或打开状态下 `(hostId, workspaceId)` 变更时立即分配新 `attemptId`，保证首帧即可隔离 queryKey 与勾选态；
 * 影响范围：`SingleWorkspaceArchiveModal` 与单测。
 */
export function advanceInspectAttemptState( // 同步计算当前渲染帧应使用的尝试状态
  prev: InspectAttemptState, // 上一次渲染保存的状态
  next: { // 本次渲染传入的弹窗状态
    readonly open: boolean; // 当前弹窗是否打开
    readonly hostId?: string | null; // 当前目标所属 Host ID
    readonly workspaceId: string; // 当前目标工作区 ID
  }, // 结束入参定义
  allocateId: () => number = allocateInspectAttemptId, // 可注入序号分配器便于单测验证
): InspectAttemptState { // 若状态未变化返回原引用，变化时返回新状态
  const normalizedTargetKey = next.open && next.workspaceId ? `${next.hostId || "current"}:${next.workspaceId}` : ""; // 规范化当前打开目标键
  if (next.open && next.workspaceId) { // 弹窗处于打开且目标有效状态
    if (!prev.open || prev.targetKey !== normalizedTargetKey) { // 从关闭重开或切换目标时立即分配新尝试序号
      return { // 生成全新打开实例状态
        open: true, // 标记打开态
        targetKey: normalizedTargetKey, // 绑定当前 host:workspaceId
        attemptId: allocateId(), // 分配全局唯一递增 attemptId
      }; // 结束新状态返回
    } // 结束重开/切换判断
    return prev; // 目标与打开态未变时复用原引用避免无谓重渲染
  } // 结束打开态判断
  if (!prev.open && prev.targetKey === "") { // 本就处于关闭态时直接复用原引用
    return prev; // 避免重复触发状态更新
  } // 结束关闭稳态判断
  return { open: false, targetKey: "", attemptId: prev.attemptId }; // 关闭时清空目标键并保留已分配序号上限
} // 结束 advanceInspectAttemptState

/**
 * 改动原因：生成绑定的高危勾选与异步提交校验作用域键（P0-S1）；
 * 业务背景：以 `${hostId}:${workspaceId}:${inspectAttemptId}` 物理隔离每次打开与目标切换；
 * 影响范围：`SingleWorkspaceArchiveModal`、`resolveScopedRiskAck` 与 `isConfirmScopeStillActive`。
 */
export function buildSingleArchiveScopeKey( // 构造完整三维作用域隔离键
  hostId: string | null | undefined, // Host ID（缺失时归一化为 current）
  workspaceId: string, // 工作区 ID
  attemptId: number, // 当前预检尝试序号
): string { // 返回作用域唯一字符串键
  return `${hostId || "current"}:${workspaceId}:${attemptId}`; // 拼接 hostId:workspaceId:attemptId
} // 结束 buildSingleArchiveScopeKey

/**
 * 改动原因：定义绑定作用域键的预检查询封装返回值（P0-S1）；
 * 业务背景：令响应数据自身携带生成它的 `scopeKey`，彻底杜绝跨目标或旧尝试的迟到回包激活确认门禁；
 * 影响范围：`buildSingleArchiveQueryOptions` 与 `SingleWorkspaceArchiveModal`。
 */
export interface ScopedSingleWorkspaceInspect { // 带作用域签名的预检响应结构
  readonly scopeKey: string; // 发起该请求时锁定的 hostId:workspaceId:attemptId
  readonly inspect: SingleWorkspaceArchiveInspect; // 服务端返回的单仓只读预检详情
} // 结束 ScopedSingleWorkspaceInspect

/**
 * 改动原因：集中构造防宿主 `refetchOnMount:false` 复用旧缓存的 TanStack Query 配置（P0-S1）；
 * 业务背景：显式覆盖 `staleTime:0`、`gcTime:0`、`refetchOnMount:"always"`、`networkMode:"always"` 并将 `inspectAttemptId` 纳入 `queryKey`；
 * 影响范围：`SingleWorkspaceArchiveModal` 与真实 `QueryClient` 回归测试。
 */
export function buildSingleArchiveQueryOptions(input: { // 构造单仓只读预检 Query 配置
  readonly open: boolean; // 弹窗是否处于打开态
  readonly hostId?: string | null; // 目标工作区所属 Host ID
  readonly workspaceId: string; // 目标工作区 ID
  readonly attemptId: number; // 当前打开/切换尝试序号
  readonly inspectFn: (args: { readonly workspaceId: string }) => Promise<SingleWorkspaceArchiveInspect>; // RPC 执行函数
}) { // 返回可直接传入 useQuery / QueryObserver 的配置对象
  const hostKey = input.hostId || "current"; // 归一化 Host 隔离键
  const scopeKey = buildSingleArchiveScopeKey(hostKey, input.workspaceId, input.attemptId); // 锁定本次请求作用域键
  return { // 返回严格实时刷新且零持久缓存的 Query 配置
    queryKey: ["multi-repo", "inspectSingleWorkspaceArchive", hostKey, input.workspaceId, input.attemptId] as const, // 含 hostId + workspaceId + attemptId 的隔离缓存键
    queryFn: async (): Promise<ScopedSingleWorkspaceInspect> => { // 执行只读预检并绑定本次 scopeKey
      const inspect = await input.inspectFn({ workspaceId: input.workspaceId }); // 调用服务端只读预检 RPC
      return { scopeKey, inspect }; // 将结果与发起时的 scopeKey 强绑定
    }, // 结束 queryFn
    enabled: input.open && Boolean(input.workspaceId) && input.attemptId > 0, // 仅打开且分配有效尝试 ID 后才触发查询
    staleTime: 0, // 立即过期，不信任历史快照
    gcTime: 0, // 卸载即刻回收缓存，杜绝跨重开残留
    refetchOnMount: "always" as const, // 显式覆盖 Paseo 0.18.2 宿主默认的 refetchOnMount:false
    networkMode: "always" as const, // 防止离线态卡在 paused 并由错误分支显式暴露失败
  }; // 结束 Query 配置返回
} // 结束 buildSingleArchiveQueryOptions

/**
 * 改动原因：定义绑定 `scopeKey` 的复选框勾选状态与首帧解析纯函数（P0-S1）；
 * 业务背景：不再依赖异步 `useEffect` 复位，A→B 切换或重开弹窗时首帧即物理隔离历史勾选；
 * 影响范围：`SingleWorkspaceArchiveModal` 与单测。
 */
export interface ScopedRiskAckState { // 绑定作用域的高危复选框状态
  readonly scopeKey: string; // 勾选发生时所属的 scopeKey
  readonly checked: boolean; // 是否已勾选确认
} // 结束 ScopedRiskAckState

export function resolveScopedRiskAck( // 解析当前活动作用域下的有效勾选态
  state: ScopedRiskAckState, // 当前保存的作用域勾选状态
  activeScopeKey: string, // 当前渲染帧的活动作用域键
): boolean { // 仅当 scopeKey 完全匹配且已勾选时返回 true
  return Boolean(activeScopeKey) && state.scopeKey === activeScopeKey && state.checked; // 首帧即自动清零跨目标残留勾选
} // 结束 resolveScopedRiskAck

export function isConfirmScopeStillActive( // 校验异步提交动作前后弹窗是否仍处于同一打开且未卸载实例
  submittedScopeKey: string, // 发起归档提交时捕获的 scopeKey
  currentActiveScopeKey: string | null | undefined, // 回调恢复时最新的活动 scopeKey（组件卸载时为 null，P0-S1）
): boolean { // 仅当两键非空且完全一致时允许写回结果状态
  return Boolean(submittedScopeKey) && Boolean(currentActiveScopeKey) && submittedScopeKey === currentActiveScopeKey; // 阻断卸载、关闭或切换目标后的迟到回调误写
} // 结束 isConfirmScopeStillActive

/**
 * 改动原因：定义受作用域与卸载清理保护的归档确认异步协调入参（P0-S1）；
 * 业务背景：将 `SingleWorkspaceArchiveModal` 的提交协调逻辑抽离为纯函数，便于无 DOM 单测直接复现并阻断卸载后迟到回调串扰新弹窗；
 * 影响范围：`executeScopedArchiveConfirm`、`SingleWorkspaceArchiveModal` 与 `tests/single-workspace-archive-ui.test.ts`。
 */
export interface ExecuteScopedArchiveConfirmInput { // 作用域保护归档提交协调入参
  readonly submittedScopeKey: string; // 点击确认瞬间锁定的 scopeKey
  readonly getActiveScopeKey: () => string | null; // 实时读取当前弹窗实例活动 scopeKey（卸载置 null）
  readonly workspaceTitle: string; // 展示用工作区标题
  readonly archive: () => Promise<{ readonly error?: string | null } | undefined>; // 宿主归档执行函数
  readonly setArchivingState: (next: { readonly scopeKey: string; readonly active: boolean }) => void; // 更新提交中状态回调
  readonly setArchiveErrorState: (next: { readonly scopeKey: string; readonly message: string } | null) => void; // 更新错误状态回调
  readonly showSuccessToast: (message: string) => void; // 成功提示 Toast 回调
  readonly showErrorToast: (message: string) => void; // 错误提示 Toast 回调
  readonly onArchived?: () => void; // 归档完成后刷新侧栏回调
  readonly onOpenChange: (open: boolean) => void; // 关闭当前弹窗回调
} // 结束 ExecuteScopedArchiveConfirmInput

/**
 * 改动原因：执行受作用域与卸载双保险保护的单仓归档提交协调流程（P0-S1）；
 * 业务背景：在发起前、异步正常返回、异常捕获及 finally 释放四处节点校验 `isConfirmScopeStillActive`，杜绝卸载后旧 Promise 关闭新弹窗 B 或误刷侧栏；
 * 影响范围：`SingleWorkspaceArchiveModal.tsx` 与单测。
 */
export async function executeScopedArchiveConfirm({ // 导出受作用域保护的归档提交协调函数
  submittedScopeKey, // 提交发起时的 scopeKey
  getActiveScopeKey, // 读取当前实例最新 activeScopeKeyRef.current
  workspaceTitle, // 当前工作区标题
  archive, // 宿主归档调用器
  setArchivingState, // 提交态 setter
  setArchiveErrorState, // 错误态 setter
  showSuccessToast, // 成功 toast
  showErrorToast, // 错误 toast
  onArchived, // 侧栏刷新回调
  onOpenChange, // 弹窗开关回调
}: ExecuteScopedArchiveConfirmInput): Promise<void> { // 协调异步归档并在失活时静默丢弃迟到写回
  if (!isConfirmScopeStillActive(submittedScopeKey, getActiveScopeKey())) { // 提交前复核实例仍挂载且作用域匹配
    return; // 阻断无效提交
  } // 结束提交前守卫
  setArchivingState({ scopeKey: submittedScopeKey, active: true }); // 按作用域锁定提交中状态
  setArchiveErrorState(null); // 清空历史错误信息
  try { // 发起宿主工作区归档请求
    const result = await archive(); // 等待宿主执行归档
    if (!isConfirmScopeStillActive(submittedScopeKey, getActiveScopeKey())) { // 恢复后若实例已卸载、关闭或切目标，立即丢弃后续全部副作用
      return; // 严禁触发 toast、onArchived 或 onOpenChange(false) 串扰新弹窗
    } // 结束成功路径防串扰检查
    if (result?.error) { // 宿主返回业务错误时留在当前弹窗展示原因
      setArchiveErrorState({ scopeKey: submittedScopeKey, message: result.error }); // 绑定作用域记录错误文本
      showErrorToast(`归档失败：${result.error}`); // 弹出错误提示
      return; // 保持当前弹窗打开便于排查
    } // 结束业务错误处理
    showSuccessToast(`已归档工作区「${workspaceTitle}」`); // 反馈归档成功
    onArchived?.(); // 通知侧栏刷新工作区列表
    onOpenChange(false); // 关闭当前确认弹窗
  } catch (err) { // 捕获未预期异常
    if (!isConfirmScopeStillActive(submittedScopeKey, getActiveScopeKey())) { // 迟到异常同样严禁污染已卸载或已切换的新弹窗
      return; // 静默丢弃过期作用域异常副作用
    } // 结束异常路径防串扰检查
    const msg = err instanceof Error ? err.message : String(err); // 提取可读错误信息
    setArchiveErrorState({ scopeKey: submittedScopeKey, message: msg }); // 绑定作用域展示错误信息
    showErrorToast(`归档失败：${msg}`); // 弹出错误提示
  } finally { // 收尾释放提交态
    if (isConfirmScopeStillActive(submittedScopeKey, getActiveScopeKey())) { // 仅当同一挂载实例与作用域仍活跃时复位按钮状态
      setArchivingState({ scopeKey: submittedScopeKey, active: false }); // 恢复确认按钮可用态
    } // 结束 finally 作用域守卫
  } // 结束 try/finally
} // 结束 executeScopedArchiveConfirm

/**
 * 改动原因：定义单仓安全归档确认按钮可用性校验入参（含 P0-S1 新增 isFetching/paused/attempt 校验与 P2-T1 逐行注释）；
 * 业务背景：统一收口加载态、刷新态、离线暂停态、报错态、当前尝试成功态、归档中态与高危 worktree 勾选态判定；
 * 影响范围：`canConfirmSingleWorkspaceArchive` 与 `SingleWorkspaceArchiveModal`。
 */
export interface CanConfirmSingleWorkspaceArchiveInput { // 单仓归档确认按钮校验输入
  readonly isLoading: boolean; // 是否处于初次加载无数据等待态
  readonly isFetching: boolean; // 是否正在后台刷新或重试预检请求（P0-S1）
  readonly fetchStatus: "fetching" | "paused" | "idle"; // TanStack Query 抓取状态（paused 必须 fail-closed，P0-S1）
  readonly isError: boolean; // 服务端预检是否报错
  readonly hasData: boolean; // 是否已拿到有效预检响应
  readonly isCurrentAttemptSuccess: boolean; // 确认数据是否严格来自当前 (hostId, workspaceId, inspectAttemptId) 本次成功响应（P0-S1）
  readonly isArchiving: boolean; // 是否正在提交宿主归档请求
  readonly requiresRiskAck: boolean; // 是否命中高危 linked worktree 需要显式勾选确认
  readonly riskAcknowledged: boolean; // 用户在当前 scopeKey 下是否已勾选高危风险确认复选框
} // 结束 CanConfirmSingleWorkspaceArchiveInput

/**
 * 改动原因：实现单仓 / linked worktree 归档严格 fail-closed 确认门禁（P0-S1 + P2-T1 逐行注释）；
 * 业务背景：加载中、刷新中、离线暂停、检查失败、无数据、非本次打开成功响应或归档中一律禁用确认按钮；高危 linked worktree 未勾选风险确认框前同样严格禁用；
 * 影响范围：`SingleWorkspaceArchiveModal` 按钮 disabled 态与点击二次守卫。
 */
export function canConfirmSingleWorkspaceArchive({ // 判定当前是否允许执行单仓工作区归档
  isLoading, // 初次加载标记（P2-T1）
  isFetching, // 实时抓取中标记，防止刷新期间放行旧数据（P0-S1）
  fetchStatus, // Query 网络抓取态，拦截 paused 离线缓存命中（P0-S1）
  isError, // 预检报错标记（P2-T1）
  hasData, // 数据存在标记（P2-T1）
  isCurrentAttemptSuccess, // 必须为当前 (hostId, workspaceId, inspectAttemptId) 本次成功响应（P0-S1）
  isArchiving, // 提交归档中标记（P2-T1）
  requiresRiskAck, // 高危 worktree 二次勾选门禁标记（P2-T1）
  riskAcknowledged, // 当前作用域下用户风险勾选态（P2-T1）
}: CanConfirmSingleWorkspaceArchiveInput): boolean { // 返回 true 表示放行确认归档
  if (
    isLoading || // 仍在初次加载时禁用
    isFetching || // 仍在刷新/重试时禁用（P0-S1）
    fetchStatus === "paused" || // 离线暂停时严禁复用缓存放行（P0-S1）
    isError || // 预检报错时禁用
    !hasData || // 缺失预检数据时禁用
    !isCurrentAttemptSuccess || // 非当前打开实例成功响应时禁用（P0-S1）
    isArchiving // 正在提交宿主归档时禁用
  ) { // 任一未就绪/暂停/失败/非本次成功/进行中状态严格 fail-closed 禁用
    return false; // 阻断归档
  } // 结束基础 fail-closed 守卫
  if (requiresRiskAck && !riskAcknowledged) { // 高危 linked worktree 未显式勾选风险确认框时严禁放行
    return false; // 阻断高危误删
  } // 结束高危勾选守卫
  return true; // 全部门禁通过后放行
} // 结束 canConfirmSingleWorkspaceArchive

/**
 * 改动原因：定义服务端会话计数与侧栏客户端会话计数兜底合并入参；
 * 业务背景：若服务端分页漏扫或短暂延迟，客户端侧栏已知会话数可作为下界兜底并同步升级高危确认门禁；
 * 影响范围：`resolveEffectiveSingleArchiveCounts` 与 `SingleWorkspaceArchiveModal`。
 */
export interface ResolveEffectiveSingleArchiveCountsInput { // 会话计数兜底合并入参
  readonly isLinkedWorktree: boolean; // 是否为 linked worktree
  readonly serverUnarchivedAgentCount: number; // 服务端统计的未归档会话数
  readonly serverRunningAgentCount: number; // 服务端统计的运行中会话数
  readonly serverRequiresRiskAck: boolean; // 服务端判定的高危勾选标志
  readonly fallbackUnarchivedAgentCount?: number; // 客户端侧栏传入的未归档会话数兜底
  readonly fallbackRunningAgentCount?: number; // 客户端侧栏传入的运行中会话数兜底
} // 结束 ResolveEffectiveSingleArchiveCountsInput

/**
 * 改动原因：将服务端预检会话数与客户端侧栏已知会话数取最大值兜底，并同步重算 `requiresRiskAck`（补齐 P2-T1 逐行注释）；
 * 业务背景：防止仅依赖单一来源低估未归档或运行中会话，确保高危 worktree 运行态会话门禁不失效；
 * 影响范围：`SingleWorkspaceArchiveModal` 与单测。
 */
export function resolveEffectiveSingleArchiveCounts({ // 计算有效未归档会话数、运行中会话数与最终风险勾选要求
  isLinkedWorktree, // 服务端权威 worktree 判定（P2-T1）
  serverUnarchivedAgentCount, // 服务端未归档会话计数（P2-T1）
  serverRunningAgentCount, // 服务端运行中会话计数（P2-T1）
  serverRequiresRiskAck, // 服务端高危勾选判定（P2-T1）
  fallbackUnarchivedAgentCount = 0, // 侧栏可见未归档会话兜底下界，缺省为 0（P2-T1）
  fallbackRunningAgentCount = 0, // 侧栏可见运行中会话兜底下界，缺省为 0（P2-T1）
}: ResolveEffectiveSingleArchiveCountsInput): { // 返回合并后的有效计数与门禁标志
  readonly unarchivedAgentCount: number; // 有效未归档会话数
  readonly runningAgentCount: number; // 有效运行中会话数
  readonly requiresRiskAck: boolean; // 有效高危勾选要求
} { // 结束返回类型
  const unarchivedAgentCount = Math.max(0, serverUnarchivedAgentCount, fallbackUnarchivedAgentCount); // 与侧栏计数取最大值兜底
  const runningAgentCount = Math.max(0, serverRunningAgentCount, fallbackRunningAgentCount); // 运行中计数取最大值兜底
  const requiresRiskAck = serverRequiresRiskAck || (isLinkedWorktree && runningAgentCount > 0); // worktree 存在运行中会话即触发高危勾选
  return { unarchivedAgentCount, runningAgentCount, requiresRiskAck }; // 返回有效合并结果
} // 结束 resolveEffectiveSingleArchiveCounts
