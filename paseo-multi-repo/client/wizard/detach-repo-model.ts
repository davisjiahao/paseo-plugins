import type { DetachRepoRawInput, PreDetachCheckOutput, RepoBinding } from "../../shared/schema"; // 引入移除服务预检、提交入参与子仓绑定契约类型

/**
 * 改动原因：定义服务端锁内终端复查降级需人工确认的稳定错误码前缀（CONTRACT-MRS001-04）。
 * 业务背景：当预检为 ok 但锁内复查退化为 unsupported/error 且未确认告警时，服务端抛此错误码驱动前端平滑切入勾选确认态。
 * 影响范围：detach-repo-model.ts、DetachRepoConfirmModal.tsx。
 */
export const TERMINAL_CHECK_WARNING_REQUIRED_CODE = "[TERMINAL_CHECK_WARNING_REQUIRED]"; // 终端复查告警确认错误码常量

/**
 * 改动原因：跨平台归一化仓根路径供客户端候选列表同源去重（TC-MRS001-03）。
 * 业务背景：兼容尾斜杠、重复斜杠、`.`/`..` 相对片段与 Windows 反斜杠及盘符大小写差异，避免同一仓库被重复挂载。
 * 影响范围：AttachRepoModal.tsx、detach-repo-model.ts。
 */
export function normalizeRepoRootForCompare(rawPath: string): string { // 导出跨平台仓根路径归一化纯函数
  const trimmed = rawPath.trim(); // 去除首尾空白字符
  if (!trimmed) return ""; // 空路径直接返回空串防误匹配

  const unifiedSlashes = trimmed.replace(/\\/g, "/"); // 统一将 Windows 反斜杠转换为正斜杠
  const isUnc = /^\/\/[^/]/.test(unifiedSlashes); // 仅当 // 后紧跟主机名字符时识别为 Windows UNC 路径，避免 /// 被误判为 UNC
  const isPosixAbs = !isUnc && unifiedSlashes.startsWith("/"); // 识别 POSIX 绝对路径
  const driveMatch = /^([A-Za-z]:)(?:\/(.*))?$/.exec(unifiedSlashes); // 匹配 Windows 盘符路径（如 C:/repo）

  const rawBody = isUnc // 剥离路径根前缀以便统一规范化路径片段
    ? unifiedSlashes.slice(2) // UNC 路径取 // 之后主体
    : driveMatch // Windows 盘符路径取盘符后主体
      ? (driveMatch[2] ?? "") // 盘符后相对片段
      : isPosixAbs // POSIX 绝对路径取 / 后主体
        ? unifiedSlashes.slice(1) // POSIX 主体
        : unifiedSlashes; // 相对路径主体

  const segments: string[] = []; // 累积规范化后的路径片段栈
  for (const part of rawBody.split("/")) { // 按正斜杠拆分路径段
    if (!part || part === ".") continue; // 忽略空段（重复斜杠/尾斜杠）与当前目录段
    if (part === "..") { // 遇到父目录回溯段
      if (segments.length > 0 && segments[segments.length - 1] !== "..") { // 栈内有可回退段时弹出
        segments.pop(); // 消除上一级目录
      } else if (!isPosixAbs && !driveMatch && !isUnc) { // 仅相对路径保留前导 ..
        segments.push(".."); // 保留相对向上引用
      } // 绝对路径越过根目录时直接忽略 ..
      continue; // 处理下一段
    } // 结束 .. 分支
    segments.push(part); // 压入有效目录片段
  } // 结束路径段遍历

  if (driveMatch) { // Windows 路径统一小写（Windows 文件系统盘符与路径大小写不敏感）
    const drivePrefix = driveMatch[1]!.toLowerCase(); // 盘符转小写（如 c:）
    return segments.length > 0 // 拼接规范化后的 Windows 路径并去尾斜杠
      ? `${drivePrefix}/${segments.join("/")}`.toLowerCase() // 返回无尾斜杠小写路径
      : `${drivePrefix}/`; // 保留盘符根路径
  } // 结束 Windows 分支

  if (isUnc) { // UNC 路径保留双斜杠前缀并去尾斜杠
    return `//${segments.join("/")}`.toLowerCase(); // 返回规范化 UNC 路径
  } // 结束 UNC 分支

  if (isPosixAbs) { // POSIX 绝对路径保留单根斜杠并去除其余尾斜杠
    return segments.length > 0 ? `/${segments.join("/")}` : "/"; // 返回规范化 POSIX 路径
  } // 结束 POSIX 分支

  return segments.join("/"); // 返回规范化相对路径
} // 结束 normalizeRepoRootForCompare

/**
 * 改动原因：构建当前工作区已挂载仓库的归一化 `repoRoot` 集合（TC-MRS001-03）。
 * 业务背景：供 AttachRepoModal 候选列表禁用已挂载行与提交守卫 O(1) 查重。
 * 影响范围：AttachRepoModal.tsx、detach-repo-model.ts。
 */
export function buildAttachedRepoRootSet( // 导出已挂载仓根归一化集合构造纯函数
  existingRepos: readonly Pick<RepoBinding, "repoRoot">[], // 工作区当前已绑定的成员仓库列表
): ReadonlySet<string> { // 返回只读归一化路径集合
  const set = new Set<string>(); // 初始化去重集合
  for (const repo of existingRepos) { // 遍历已挂载子仓
    const normalized = normalizeRepoRootForCompare(repo.repoRoot); // 归一化源仓根路径
    if (normalized) { // 忽略空路径
      set.add(normalized); // 写入已挂集合
    } // 结束非空判断
  } // 结束循环
  return set; // 返回只读集合
} // 结束 buildAttachedRepoRootSet

/**
 * 改动原因：判定候选项目根路径是否与当前工作区已挂载仓同源（TC-MRS001-03）。
 * 业务背景：在候选列表禁用行并标注「已挂载」，同时阻断重复选中与重复提交。
 * 影响范围：AttachRepoModal.tsx、detach-repo-model.ts。
 */
export function isRepoRootAlreadyAttached( // 导出候选仓根重复挂载判定纯函数
  repoRoot: string, // 候选项目物理根路径
  attachedRoots: ReadonlySet<string>, // 当前工作区已挂载归一化根路径集合
): boolean { // 返回是否已挂载布尔值
  const normalized = normalizeRepoRootForCompare(repoRoot); // 归一化候选路径
  return Boolean(normalized) && attachedRoots.has(normalized); // 仅非空且命中集合时视为已挂载
} // 结束 isRepoRootAlreadyAttached

/**
 * 改动原因：抽离 AttachRepoModal 最终提交许可判定纯函数（TC-MRS001-03）。
 * 业务背景：将归一化同源 `repoRoot` 去重纳入硬阻断条件，防止界面绕过或列表竞态触发重复挂载提交。
 * 影响范围：AttachRepoModal.tsx、tests/detach-repo-modal.test.ts。
 */
export function canSubmitAttachRepo(params: { // 导出追加子仓提交许可判定纯函数
  readonly selectedRepoRoot: string | null | undefined; // 当前选中候选仓库的根路径
  readonly attachedRoots: ReadonlySet<string>; // 当前工作区已挂载归一化仓根集合
  readonly aliasValid: boolean; // 目录别名格式与去重校验是否通过
  readonly baseValid: boolean; // 基准分支格式校验是否通过
  readonly branchValid: boolean; // 目标分支格式校验是否通过
  readonly hasOccupiedBranch: boolean; // 目标分支是否已被其他 worktree 占用
  readonly branchLoading: boolean; // 分支元数据是否仍在加载
  readonly branchError: boolean; // 分支元数据加载是否失败
  readonly submitting: boolean; // 是否处于提交请求在途状态
}): boolean { // 返回是否允许提交
  if (!params.selectedRepoRoot) return false; // 未选中仓库不可提交
  if (isRepoRootAlreadyAttached(params.selectedRepoRoot, params.attachedRoots)) { // 同源仓库已挂载时硬阻断重复提交
    return false; // 拒绝重复提交
  } // 结束同源重复阻断
  return ( // 其余所有既有表单与分支门禁全部满足才放行
    params.aliasValid && // 别名合法且唯一
    params.baseValid && // 基准分支合法
    params.branchValid && // 目标分支合法
    !params.hasOccupiedBranch && // 目标分支未被占用
    !params.branchLoading && // 分支加载已完成
    !params.branchError && // 分支加载无报错
    !params.submitting // 非提交忙碌态
  ); // 结束放行判定
} // 结束 canSubmitAttachRepo

/**
 * 改动原因：MRS-001 F2 P1-10 定义 AttachRepoModal 分支查询错误反馈与重试按钮视图状态结构；
 * 业务背景：当 branchQuery.isError 为 true 时，在保留 branchError 提交守卫的前提下提供诊断文案与可点击「重试检查分支」动作；
 * 影响范围：detach-repo-model.ts、AttachRepoModal.tsx、tests/detach-repo-modal.test.ts。
 */
export interface AttachRepoBranchFeedback { // 导出追加弹窗分支检查反馈视图接口
  readonly showLoading: boolean; // 是否展示首次分支加载中提示
  readonly showError: boolean; // 是否展示分支查询失败错误卡片与重试按钮
  readonly errorMessage: string | null; // 面向用户的友好中文错误原因文案
  readonly canRetry: boolean; // 「重试检查分支」按钮当前是否可点击（重试在途禁用防连点）
  readonly retryButtonLabel: string; // 重试按钮展示文案
} // 结束 AttachRepoBranchFeedback

/**
 * 改动原因：MRS-001 F2 P1-10 将 listBranchesRpc 未知错误对象规整为友好中文提示；
 * 业务背景：避免 branchQuery.error 为空、非 Error 对象或带多余空白时展示难懂文本；
 * 影响范围：detach-repo-model.ts、AttachRepoModal.tsx。
 */
export function formatAttachBranchQueryError(error: unknown): string { // 导出分支查询错误友好格式化纯函数
  const rawMessage = // 兼容 Error 实例与普通字符串/未知异常
    error instanceof Error
      ? error.message // 提取标准异常消息
      : typeof error === "string"
        ? error // 直接使用字符串错误
        : error != null
          ? String(error) // 兜底转字符串
          : ""; // 空值回退空串
  const trimmed = rawMessage.trim(); // 裁剪首尾空白
  if (!trimmed) { // 缺失具体原因时给出可操作中文默认说明
    return "分支占用状态检查失败，请点击「重试检查分支」后再确认追加。"; // 默认友好错误文案
  } // 结束空文案兜底
  return `分支占用状态检查失败：${trimmed}`; // 拼装带原因前缀的清晰错误提示
} // 结束 formatAttachBranchQueryError

/**
 * 改动原因：MRS-001 F2 P1-10 统一派生 AttachRepoModal 分支检查加载态、错误诊断文案与重试按钮可用态；
 * 业务背景：确保 branchQuery.isError 时用户可见明确错误原因并可原地重试，重试成功后无需重选仓库或重填别名/分支即可恢复提交；
 * 影响范围：detach-repo-model.ts、AttachRepoModal.tsx、tests/detach-repo-modal.test.ts。
 */
export function evaluateAttachRepoBranchFeedback(params: { // 导出分支查询反馈派生纯函数
  readonly hasSelectedRepo: boolean; // 是否已选中待追加的候选仓库
  readonly isLoading: boolean; // TanStack Query 首次加载态
  readonly isFetching: boolean; // TanStack Query 任意拉取/重试在途态
  readonly isError: boolean; // TanStack Query 错误态
  readonly error: unknown; // TanStack Query 错误对象
}): AttachRepoBranchFeedback { // 返回完整展示与交互控制字段
  if (!params.hasSelectedRepo) { // 未选中候选仓库时不展示分支检查反馈
    return { // 返回静默空反馈
      showLoading: false, // 隐藏加载提示
      showError: false, // 隐藏错误卡片
      errorMessage: null, // 无错误文案
      canRetry: false, // 不可重试
      retryButtonLabel: "重试检查分支", // 默认按钮文案
    }; // 结束未选仓返回
  } // 结束选仓守卫

  if (params.isError) { // 分支查询失败：明确展示错误原因与重试按钮（重试请求在途禁用按钮防连点）
    return { // 返回失败诊断与重试视图态
      showLoading: false, // 错误卡片内直接呈现重试状态，避免与首次加载文案重复
      showError: true, // 渲染 statusDanger 错误卡片
      errorMessage: formatAttachBranchQueryError(params.error), // 格式化友好错误原因
      canRetry: !params.isFetching, // 仅非重试在途时允许点击
      retryButtonLabel: params.isFetching ? "正在重试检查分支..." : "重试检查分支", // 同步重试加载文案
    }; // 结束错误态返回
  } // 结束错误态分支

  return { // 正常加载中或已成功态
    showLoading: params.isLoading, // 仅首次加载中显示加载提示
    showError: false, // 无错误隐藏错误卡片
    errorMessage: null, // 清空错误文案
    canRetry: false, // 无需重试
    retryButtonLabel: "重试检查分支", // 默认按钮文案
  }; // 结束正常态返回
} // 结束 evaluateAttachRepoBranchFeedback

/**
 * 改动原因：定义移除确认弹窗当前锁定的目标服务描述结构。
 * 业务背景：用于与预检回包及请求序号比对，彻底杜绝切换目标后的过期回包串写。
 * 影响范围：detach-repo-model.ts、DetachRepoConfirmModal.tsx。
 */
export interface DetachModalTarget { // 导出移除弹窗目标描述接口
  readonly workspaceId: string; // 目标多仓工作区 ID
  readonly repoId: string; // 目标子仓 ID
  readonly alias: string; // 目标子仓别名
} // 结束 DetachModalTarget

/**
 * 改动原因：定义预检/提交异步操作令牌，绑定单调递增序号与目标键（async-ui-stale-write-guard）。
 * 业务背景：每次打开、切换目标、重试预检或关闭弹窗均递增序号，await 恢复后据此丢弃过期回包。
 * 影响范围：detach-repo-model.ts、DetachRepoConfirmModal.tsx。
 */
export interface PreDetachRequestToken { // 导出异步预检请求令牌接口
  readonly requestSeq: number; // 单调递增请求代际序号
  readonly workspaceId: string; // 发起请求时的工作区 ID
  readonly repoId: string; // 发起请求时的子仓 ID
} // 结束 PreDetachRequestToken

/**
 * 改动原因：定义 DetachRepoConfirmModal 全量受控状态机快照结构。
 * 业务背景：将预检、竞态令牌、终端告警确认（含服务端动态升级）、强删别名逃生舱统一为可单测纯状态机。
 * 影响范围：detach-repo-model.ts、DetachRepoConfirmModal.tsx。
 */
export interface DetachModalState { // 导出移除弹窗状态机结构
  readonly target: DetachModalTarget | null; // 当前弹窗锁定的移除目标
  readonly requestSeq: number; // 当前有效代际序号（单调递增）
  readonly phase: "idle" | "checking" | "ready" | "check_error" | "submitting"; // 状态机阶段
  readonly check: PreDetachCheckOutput | null; // 最新合法预检结果
  readonly checkError: string | null; // 预检失败脱敏错误文案
  readonly submitError: string | null; // 提交移除失败脱敏错误文案
  readonly acknowledgeTerminalCheckWarning: boolean; // 用户是否已显式勾选终端检查非 ok 告警确认框
  readonly terminalWarningEscalated: boolean; // 服务端锁内复查返回 [TERMINAL_CHECK_WARNING_REQUIRED] 触发升级确认态
  readonly terminalWarningEscalationMessage: string | null; // 服务端返回的终端告警降级说明
  readonly confirmAliasInput: string; // 强删逃生舱中用户手输入的确认别名
} // 结束 DetachModalState

/**
 * 改动原因：定义服务端移除错误码解析结构。
 * 业务背景：识别 `[TERMINAL_CHECK_WARNING_REQUIRED]` 等结构化错误码并提取可读中文正文。
 * 影响范围：detach-repo-model.ts、DetachRepoConfirmModal.tsx。
 */
export interface ParsedDetachSubmitError { // 导出移除错误解析结果接口
  readonly code:
    | "TERMINAL_CHECK_WARNING_REQUIRED"
    | "LAST_REPO_FORBIDDEN"
    | "ACTIVE_RESOURCE_BLOCKED"
    | "UNKNOWN"; // 结构化错误码分类
  readonly message: string; // 原始完整错误文案
  readonly cleanMessage: string; // 剥离方括号错误码前缀后的用户可读文案
} // 结束 ParsedDetachSubmitError

/**
 * 改动原因：定义移除按钮与提交入参的统一决策结果结构。
 * 业务背景：清晰分离硬阻断（末仓/活跃 Agent/活跃终端）与软门禁（终端告警勾选/精确别名确认），同时输出最终 RPC 载荷。
 * 影响范围：detach-repo-model.ts、DetachRepoConfirmModal.tsx。
 */
export interface DetachSubmissionDecision { // 导出移除提交决策结果接口
  readonly canSubmit: boolean; // 当前是否允许点击提交移除
  readonly requiresForce: boolean; // 是否必须走强删逃生舱（!detachSafeToRemove）
  readonly requiresTerminalWarningAck: boolean; // 是否必须显式勾选终端告警确认框
  readonly confirmAliasMatched: boolean; // 输入框内容是否与目标别名精确相等（===）
  readonly hasRisk: boolean; // Phase 1 防误触：是否存在脏仓/未推未知/领先提交/终端未验证等风险
  readonly allowEnterConfirm: boolean; // Phase 1 防误触：存在风险时禁止 Enter 快捷确认
  readonly preferCancelFocus: boolean; // Phase 1 防误触：存在风险时默认视觉焦点落 Cancel
  readonly hardBlockedReason:
    | null
    | "checking"
    | "check_error"
    | "no_check_data"
    | "submitting"
    | "last_repo"
    | "active_agents"
    | "active_terminals"
    | "server_ineligible"; // 硬阻断原因（不可通过任何勾选或输入绕过）
  readonly softBlockedReason:
    | null
    | "terminal_warning_unacked"
    | "confirm_alias_mismatch"; // 软门禁原因（完成确认输入/勾选即可解锁）
  readonly rootTerminalsReminderCount: number; // 聚合根目录活跃终端数量（仅提醒不阻断）
  readonly payload: DetachRepoRawInput | null; // 可提交时构造好的 detachRepoRpc 入参载荷
} // 结束 DetachSubmissionDecision

/**
 * 改动原因：创建移除弹窗初始空闲状态。
 * 业务背景：保证组件首帧与测试夹具起点一致。
 * 影响范围：detach-repo-model.ts、DetachRepoConfirmModal.tsx。
 */
export function createInitialDetachModalState(): DetachModalState { // 导出初始状态工厂
  return { // 返回全字段清空的初始态
    target: null, // 初始无目标
    requestSeq: 0, // 初始代际序号为 0
    phase: "idle", // 空闲阶段
    check: null, // 无预检结果
    checkError: null, // 无预检报错
    submitError: null, // 无提交报错
    acknowledgeTerminalCheckWarning: false, // 告警勾选框默认未勾选
    terminalWarningEscalated: false, // 未触发服务端锁内告警升级
    terminalWarningEscalationMessage: null, // 无告警升级说明
    confirmAliasInput: "", // 强删别名输入框默认空
  }; // 结束初始状态对象
} // 结束 createInitialDetachModalState

/**
 * 改动原因：校验异步请求令牌是否仍与当前状态机代际及目标完全匹配（TC-MRS001-03）。
 * 业务背景：在每个 await 恢复点调用，防止切换子仓、重试预检或关闭弹窗后旧回包覆写新状态。
 * 影响范围：detach-repo-model.ts、DetachRepoConfirmModal.tsx。
 */
export function isPreDetachTokenActive( // 导出异步令牌有效性校验纯函数
  state: DetachModalState, // 当前状态机快照
  token: PreDetachRequestToken, // 待校验请求令牌
): boolean { // 返回该令牌是否仍处于活跃有效代际
  return ( // 必须同时满足目标非空、代际序号精确相等、工作区与子仓 ID 完全一致
    state.target !== null && // 弹窗仍处于打开并锁定目标态
    state.requestSeq === token.requestSeq && // 代际序号未被新请求或关闭操作取代
    state.target.workspaceId === token.workspaceId && // 工作区 ID 一致
    state.target.repoId === token.repoId // 目标子仓 ID 一致
  ); // 结束有效性校验
} // 结束 isPreDetachTokenActive

/**
 * 改动原因：启动一次新的预检并签发递增请求令牌，自动废弃先前所有在途请求。
 * 业务背景：每次打开弹窗、切换待删子仓或点击「重新预检」时重置旧确认项并进入 checking 态。
 * 影响范围：detach-repo-model.ts、DetachRepoConfirmModal.tsx。
 */
export function beginPreDetachCheck( // 导出启动预检纯状态转移函数
  state: DetachModalState, // 迁移前状态
  target: DetachModalTarget, // 本次待预检的目标子仓
): { readonly state: DetachModalState; readonly token: PreDetachRequestToken } { // 返回新状态与新令牌
  const nextSeq = state.requestSeq + 1; // 单调递增代际序号使所有旧在途请求自动失效
  const token: PreDetachRequestToken = { // 构造本次请求专属令牌
    requestSeq: nextSeq, // 绑定新序号
    workspaceId: target.workspaceId, // 绑定工作区 ID
    repoId: target.repoId, // 绑定目标子仓 ID
  }; // 结束令牌构造
  return { // 返回迁移结果与令牌
    token, // 供调用方传给异步恢复校验
    state: { // 返回重置后的 checking 态
      target, // 锁定新目标
      requestSeq: nextSeq, // 记录最新代际序号
      phase: "checking", // 进入预检加载阶段
      check: null, // 清空旧预检结果防闪现旧数据
      checkError: null, // 清空旧预检报错
      submitError: null, // 清空旧提交报错
      acknowledgeTerminalCheckWarning: false, // 重置终端告警勾选框
      terminalWarningEscalated: false, // 重置锁内告警升级态
      terminalWarningEscalationMessage: null, // 清空锁内告警说明
      confirmAliasInput: "", // 清空强删别名输入
    }, // 结束新状态
  }; // 结束返回
} // 结束 beginPreDetachCheck

/**
 * 改动原因：关闭弹窗或清空目标时重置状态并递增代际序号失效所有在途异步任务。
 * 业务背景：确保弹窗关闭后迟到的 preDetachCheck/detachRepo 回包不会回写状态。
 * 影响范围：detach-repo-model.ts、DetachRepoConfirmModal.tsx。
 */
export function resetDetachModalState(state: DetachModalState): DetachModalState { // 导出弹窗关闭重置纯函数
  return { // 返回递增序号后的空闲态
    ...createInitialDetachModalState(), // 复用初始字段清空
    requestSeq: state.requestSeq + 1, // 递增代际序号令关闭前所有在途令牌立即失效
  }; // 结束重置状态
} // 结束 resetDetachModalState

/**
 * 改动原因：安全应用预检成功回包，若令牌过期或回包目标错位则原样丢弃（TC-MRS001-03）。
 * 业务背景：严格守卫 await 恢复点，杜绝 A 仓迟到回包覆盖 B 仓视图。
 * 影响范围：detach-repo-model.ts、DetachRepoConfirmModal.tsx。
 */
export function applyPreDetachCheckSuccess( // 导出预检成功回写纯函数
  state: DetachModalState, // 当前状态快照
  token: PreDetachRequestToken, // 本次请求令牌
  result: PreDetachCheckOutput, // 服务端返回的预检结果
): DetachModalState { // 返回新状态或原引用（过期时）
  if (!isPreDetachTokenActive(state, token)) { // 令牌已过期直接短路丢弃
    return state; // 保持原状态引用不变
  } // 结束令牌校验
  if (result.workspaceId !== token.workspaceId || result.repoId !== token.repoId) { // 双重核验回包载荷与目标一致
    return state; // 目标错位回包直接丢弃
  } // 结束载荷校验
  return { // 写入合法预检结果并进入就绪态
    ...state, // 保留目标与当前序号
    phase: "ready", // 进入就绪态
    check: result, // 保存权威预检结果
    checkError: null, // 清除预检报错
    submitError: null, // 清除旧提交报错
    acknowledgeTerminalCheckWarning: false, // 每次新预检均要求重新确认终端告警
    terminalWarningEscalated: false, // 清除旧锁内升级标记
    terminalWarningEscalationMessage: null, // 清除旧锁内升级说明
  }; // 结束状态迁移
} // 结束 applyPreDetachCheckSuccess

/**
 * 改动原因：安全应用预检失败结果，若令牌过期则原样丢弃（TC-MRS001-03）。
 * 业务背景：避免旧目标超时报错覆盖当前目标的预检加载态或就绪态。
 * 影响范围：detach-repo-model.ts、DetachRepoConfirmModal.tsx。
 */
export function applyPreDetachCheckFailure( // 导出预检失败回写纯函数
  state: DetachModalState, // 当前状态快照
  token: PreDetachRequestToken, // 本次请求令牌
  errorMessage: string, // 脱敏错误说明
): DetachModalState { // 返回新状态或原引用
  if (!isPreDetachTokenActive(state, token)) { // 令牌已过期直接丢弃
    return state; // 保持原引用不变
  } // 结束过期校验
  return { // 迁移至预检报错态
    ...state, // 保留目标与序号
    phase: "check_error", // 进入预检失败阶段（fail-closed）
    check: null, // 清空可能陈旧的预检数据
    checkError: errorMessage, // 展示失败原因供重试
  }; // 结束状态迁移
} // 结束 applyPreDetachCheckFailure

/**
 * 改动原因：更新强删逃生舱别名输入草稿。
 * 业务背景：用户修正别名输入时清除陈旧提交报错。
 * 影响范围：detach-repo-model.ts、DetachRepoConfirmModal.tsx。
 */
export function setDetachConfirmAliasInput( // 导出别名输入更新纯函数
  state: DetachModalState, // 当前状态
  value: string, // 用户最新输入文本（保留原始大小写与空白供严格匹配）
): DetachModalState { // 返回更新后的状态
  return { // 返回新快照
    ...state, // 保留其余字段
    confirmAliasInput: value, // 原样记录用户输入不做自动裁剪
    submitError: null, // 输入变更时清除上一次提交报错
  }; // 结束状态返回
} // 结束 setDetachConfirmAliasInput

/**
 * 改动原因：切换终端检查非 ok 告警确认框状态（TC-MRS001-07/08）。
 * 业务背景：仅当用户显式勾选后才允许提交并携带 `acknowledgeTerminalCheckWarning: true`。
 * 影响范围：detach-repo-model.ts、DetachRepoConfirmModal.tsx。
 */
export function setDetachAcknowledgeTerminalWarning( // 导出终端告警勾选态更新纯函数
  state: DetachModalState, // 当前状态
  acknowledged: boolean, // 最新勾选状态
): DetachModalState { // 返回更新后的状态
  return { // 返回新快照
    ...state, // 保留其余字段
    acknowledgeTerminalCheckWarning: acknowledged, // 写入勾选状态
    submitError: acknowledged ? null : state.submitError, // 勾选确认时清掉提示以便重新提交
  }; // 结束状态返回
} // 结束 setDetachAcknowledgeTerminalWarning

/**
 * 改动原因：解析服务端 `detachRepoRpc` 抛出的受控错误码（TC-MRS001-07）。
 * 业务背景：精确识别 `[TERMINAL_CHECK_WARNING_REQUIRED]` 以驱动前端平滑切入终端告警确认态。
 * 影响范围：detach-repo-model.ts、DetachRepoConfirmModal.tsx。
 */
export function parseDetachSubmitError(rawError: unknown): ParsedDetachSubmitError { // 导出移除错误解析纯函数
  const message = rawError instanceof Error ? rawError.message : String(rawError ?? "移除服务失败"); // 提取原始错误字符串
  if (message.includes(TERMINAL_CHECK_WARNING_REQUIRED_CODE)) { // 命中锁内终端复查告警确认码
    const clean = message.replace(TERMINAL_CHECK_WARNING_REQUIRED_CODE, "").trim() || message; // 去除错误码前缀
    return { code: "TERMINAL_CHECK_WARNING_REQUIRED", message, cleanMessage: clean }; // 返回终端告警升级类型
  } // 结束终端告警码分支
  if (message.includes("[LAST_REPO_FORBIDDEN]")) { // 命中末仓禁止移除错误码
    const clean = message.replace("[LAST_REPO_FORBIDDEN]", "").trim() || message; // 去除前缀
    return { code: "LAST_REPO_FORBIDDEN", message, cleanMessage: clean }; // 返回末仓阻断类型
  } // 结束末仓错误码分支
  if (message.includes("[ACTIVE_AGENT_BLOCKED]") || message.includes("[ACTIVE_TERMINAL_BLOCKED]")) { // 命中活跃资源阻断码
    const clean = message
      .replace("[ACTIVE_AGENT_BLOCKED]", "")
      .replace("[ACTIVE_TERMINAL_BLOCKED]", "")
      .trim() || message; // 去除前缀
    return { code: "ACTIVE_RESOURCE_BLOCKED", message, cleanMessage: clean }; // 返回活跃资源阻断类型
  } // 结束活跃资源分支
  return { code: "UNKNOWN", message, cleanMessage: message }; // 其余错误原样返回
} // 结束 parseDetachSubmitError

/**
 * 改动原因：进入移除提交中态以防重复点击。
 * 业务背景：发起 `detachRepoRpc` 前同步切入 submitting 阶段。
 * 影响范围：detach-repo-model.ts、DetachRepoConfirmModal.tsx。
 */
export function beginDetachSubmit(state: DetachModalState): DetachModalState { // 导出进入提交态纯函数
  return { // 返回 submitting 快照
    ...state, // 保留预检与表单输入
    phase: "submitting", // 标记提交中阻断重复提交
    submitError: null, // 清除旧提交错误
  }; // 结束状态返回
} // 结束 beginDetachSubmit

/**
 * 改动原因：处理 `detachRepoRpc` 失败回包并支持 `[TERMINAL_CHECK_WARNING_REQUIRED]` 平滑升级确认态（TC-MRS001-07）。
 * 业务背景：同步校验令牌防过期回包，遇到终端告警错误码时自动展开确认勾选框并重置勾选态要求用户显式确认。
 * 影响范围：detach-repo-model.ts、DetachRepoConfirmModal.tsx。
 */
export function applyDetachSubmitFailure( // 导出移除提交失败回写纯函数
  state: DetachModalState, // 当前状态快照
  token: PreDetachRequestToken, // 发起提交时绑定的代际令牌
  rawError: unknown, // 服务端抛出的异常
): DetachModalState { // 返回新状态或原引用（过期时）
  if (!isPreDetachTokenActive(state, token)) { // 目标已切换或弹窗已关闭则丢弃旧提交报错
    return state; // 保持原状态不变
  } // 结束令牌校验
  const parsed = parseDetachSubmitError(rawError); // 解析错误码与用户可读正文
  if (parsed.code === "TERMINAL_CHECK_WARNING_REQUIRED") { // 锁内复查退化为终端告警时平滑切入勾选确认态
    return { // 返回告警确认就绪态
      ...state, // 保留既有预检与别名输入
      phase: "ready", // 退出提交中回到可交互态
      terminalWarningEscalated: true, // 激活终端告警确认门禁
      terminalWarningEscalationMessage: parsed.cleanMessage, // 记录服务端最新告警说明
      acknowledgeTerminalCheckWarning: false, // 强制用户显式重新勾选确认
      submitError: parsed.cleanMessage, // 内联展示降级原因
    }; // 结束告警升级返回
  } // 结束终端告警分支
  return { // 普通失败保留现场并展示报错
    ...state, // 保留已有预检与输入
    phase: state.check ? "ready" : "check_error", // 有预检数据时回退 ready，否则回退 check_error
    submitError: parsed.cleanMessage, // 展示可读失败原因
  }; // 结束普通失败返回
} // 结束 applyDetachSubmitFailure

/**
 * 改动原因：统一判定 DetachRepoConfirmModal 提交资格、硬/软阻断原因与最终 RPC 载荷（TC-MRS001-07/08）。
 * 业务背景：严格执行末仓硬阻断、活跃 Agent/子仓终端硬阻断、聚合根终端仅提醒不阻断、非 ok 终端告警显式勾选与 `!detachSafeToRemove` 精确 `confirmAlias` 强删门禁。
 * 影响范围：detach-repo-model.ts、DetachRepoConfirmModal.tsx、tests/detach-repo-modal.test.ts。
 */
export function isDetachCheckRisky(check: PreDetachCheckOutput | null | undefined): boolean { // Phase 1：判断移除前检查是否存在未推未知/脏态/领先分支或终端未验证风险
  if (!check) return true; // 无预检结果按高风险处理
  return (
    !check.detachSafeToRemove ||
    !check.safety.safeToRemove ||
    Boolean(check.safety.unpushedUnknown) ||
    Boolean(check.aheadOfBaseUnknown) ||
    (check.aheadOfBaseCount ?? 0) > 0 ||
    check.safety.dirtyCount > 0 ||
    check.safety.untrackedCount > 0 ||
    check.safety.unpushedCount > 0 ||
    check.terminalCheckStatus !== "ok" ||
    !check.terminalCheckVerified
  );
}

export function evaluateDetachSubmission(state: DetachModalState): DetachSubmissionDecision { // 导出提交资格判定纯函数
  const rootTerminalsReminderCount = state.check?.rootTerminalsCount ?? 0; // 提取聚合根终端提醒数量（永不阻断）
  const hasRisk = isDetachCheckRisky(state.check) || state.terminalWarningEscalated;
  const riskFlags = { hasRisk, allowEnterConfirm: false, preferCancelFocus: hasRisk } as const;

  if (!state.target || state.phase === "idle" || state.phase === "checking") { // 预检未完成或无目标时 fail-closed 禁用
    return {
      ...riskFlags,
      canSubmit: false, // 禁止提交
      requiresForce: false, // 尚未得知是否需强删
      requiresTerminalWarningAck: false, // 尚未得知是否需终端告警确认
      confirmAliasMatched: false, // 未匹配
      hardBlockedReason: "checking", // 处于预检中
      softBlockedReason: null, // 无软阻断
      rootTerminalsReminderCount, // 透传根终端数
      payload: null, // 无提交载荷
    }; // 结束预检中返回
  } // 结束预检中判断

  if (state.phase === "submitting") { // 提交在途期间防连点
    return {
      ...riskFlags,
      canSubmit: false, // 禁止重复提交
      requiresForce: Boolean(state.check && !state.check.detachSafeToRemove), // 维持强删指示
      requiresTerminalWarningAck: Boolean(
        state.terminalWarningEscalated ||
          (state.check && (state.check.terminalCheckStatus !== "ok" || !state.check.terminalCheckVerified)),
      ), // 维持终端告警指示
      confirmAliasMatched: Boolean(state.check && state.confirmAliasInput === state.check.alias), // 维持匹配态
      hardBlockedReason: "submitting", // 提交忙碌硬阻断
      softBlockedReason: null, // 无软阻断
      rootTerminalsReminderCount, // 透传根终端数
      payload: null, // 无新载荷
    }; // 结束提交中返回
  } // 结束提交中判断

  if (state.phase === "check_error") { // 预检失败 fail-closed 禁提
    return {
      ...riskFlags,
      canSubmit: false, // 禁止提交
      requiresForce: false, // 未知
      requiresTerminalWarningAck: false, // 未知
      confirmAliasMatched: false, // 未匹配
      hardBlockedReason: "check_error", // 预检失败阻断
      softBlockedReason: null, // 无软阻断
      rootTerminalsReminderCount, // 透传根终端数
      payload: null, // 无载荷
    }; // 结束预检失败返回
  } // 结束预检失败判断

  const check = state.check; // 取出当前权威预检数据
  if (!check) { // 缺少预检结果时 fail-closed
    return {
      ...riskFlags,
      canSubmit: false, // 禁止提交
      requiresForce: false, // 未知
      requiresTerminalWarningAck: false, // 未知
      confirmAliasMatched: false, // 未匹配
      hardBlockedReason: "no_check_data", // 缺预检数据阻断
      softBlockedReason: null, // 无软阻断
      rootTerminalsReminderCount, // 透传根终端数
      payload: null, // 无载荷
    }; // 结束空数据返回
  } // 结束空数据判断

  const requiresForce = !check.detachSafeToRemove; // 双维度 Git 安全未通过时必须解锁强删逃生舱
  const requiresTerminalWarningAck = // 终端检查非 ok/未验证，或服务端返回 [TERMINAL_CHECK_WARNING_REQUIRED] 时须显式勾选确认
    check.terminalCheckStatus !== "ok" || !check.terminalCheckVerified || state.terminalWarningEscalated;
  const expectedAlias = check.alias || state.target.alias; // 以预检权威别名为准（与 target.alias 一致）
  const confirmAliasMatched = state.confirmAliasInput === expectedAlias; // 严格区分大小写与空白的精确匹配

  if (check.isLastRepo) { // 硬阻断 1：最后一个成员服务禁止移除，引导安全归档工作区
    return {
      ...riskFlags,
      canSubmit: false, // 硬阻断提交
      requiresForce, // 透传双维度状态
      requiresTerminalWarningAck, // 透传终端告警状态
      confirmAliasMatched, // 透传输入匹配态
      hardBlockedReason: "last_repo", // 末仓硬阻断
      softBlockedReason: null, // 硬阻断优先
      rootTerminalsReminderCount, // 透传聚合根终端数
      payload: null, // 无载荷
    }; // 结束末仓硬阻断
  } // 结束末仓判断

  if (check.blockingAgents.length > 0) { // 硬阻断 2：存在占用目标子仓的活跃 Agent
    return {
      ...riskFlags,
      canSubmit: false, // 硬阻断提交
      requiresForce, // 透传双维度状态
      requiresTerminalWarningAck, // 透传终端告警状态
      confirmAliasMatched, // 透传输入匹配态
      hardBlockedReason: "active_agents", // 活跃会话硬阻断
      softBlockedReason: null, // 硬阻断优先
      rootTerminalsReminderCount, // 透传聚合根终端数
      payload: null, // 无载荷
    }; // 结束活跃 Agent 硬阻断
  } // 结束活跃 Agent 判断

  if (check.blockingTerminals.length > 0) { // 硬阻断 3：存在位于子仓或其子目录内的活跃终端
    return {
      ...riskFlags,
      canSubmit: false, // 硬阻断提交
      requiresForce, // 透传双维度状态
      requiresTerminalWarningAck, // 透传终端告警状态
      confirmAliasMatched, // 透传输入匹配态
      hardBlockedReason: "active_terminals", // 活跃子仓终端硬阻断
      softBlockedReason: null, // 硬阻断优先
      rootTerminalsReminderCount, // 透传聚合根终端数
      payload: null, // 无载荷
    }; // 结束活跃终端硬阻断
  } // 结束活跃终端判断

  const serverEligible = requiresForce // 复核服务端返回的资格标志作为 fail-closed 兜底
    ? check.canForceDetach // 强删分支依赖 canForceDetach
    : check.canDetachClean || check.canDetachWithTerminalWarning; // 普通分支依赖两项普通移除标志之一
  if (!serverEligible) { // 服务端判定不具资格时一律禁提
    return {
      ...riskFlags,
      canSubmit: false, // 禁止提交
      requiresForce, // 透传强删标记
      requiresTerminalWarningAck, // 透传告警标记
      confirmAliasMatched, // 透传匹配态
      hardBlockedReason: "server_ineligible", // 服务端资格阻断
      softBlockedReason: null, // 无软阻断
      rootTerminalsReminderCount, // 透传根终端数
      payload: null, // 无载荷
    }; // 结束服务端资格阻断
  } // 结束资格检查

  if (requiresForce && !confirmAliasMatched) { // 软门禁 1：需强删但尚未精确匹配别名
    return {
      ...riskFlags,
      canSubmit: false, // 禁止提交
      requiresForce, // 要求强删
      requiresTerminalWarningAck, // 透传告警需求
      confirmAliasMatched: false, // 别名未匹配
      hardBlockedReason: null, // 无硬阻断
      softBlockedReason: "confirm_alias_mismatch", // 提示需输入精确别名
      rootTerminalsReminderCount, // 透传根终端数
      payload: null, // 暂不构造载荷
    }; // 结束强删别名阻断
  } // 结束强删别名检查

  if (requiresTerminalWarningAck && !state.acknowledgeTerminalCheckWarning) { // 软门禁 2：需终端告警确认但尚未勾选
    return {
      ...riskFlags,
      canSubmit: false, // 禁止提交
      requiresForce, // 透传强删标记
      requiresTerminalWarningAck: true, // 要求勾选确认
      confirmAliasMatched, // 透传别名匹配态
      hardBlockedReason: null, // 无硬阻断
      softBlockedReason: "terminal_warning_unacked", // 提示需勾选终端告警框
      rootTerminalsReminderCount, // 透传根终端数
      payload: null, // 暂不构造载荷
    }; // 结束终端告警阻断
  } // 结束终端告警检查

  const payload: DetachRepoRawInput = requiresForce // 构造符合 DetachRepoInputSchema 的提交载荷
    ? { // 强删分支携带 force: true 与精确 confirmAlias
        workspaceId: state.target.workspaceId, // 工作区 ID
        repoId: state.target.repoId, // 子仓 ID
        force: true, // 解锁强删
        confirmAlias: expectedAlias, // 精确确认别名
        acknowledgeTerminalCheckWarning: requiresTerminalWarningAck
          ? state.acknowledgeTerminalCheckWarning
          : false, // 透传终端告警确认标志
      }
    : { // 普通移除分支固定 force: false，不传冗余 confirmAlias
        workspaceId: state.target.workspaceId, // 工作区 ID
        repoId: state.target.repoId, // 子仓 ID
        force: false, // 普通安全移除
        acknowledgeTerminalCheckWarning: requiresTerminalWarningAck
          ? state.acknowledgeTerminalCheckWarning
          : false, // 透传终端告警确认标志
      }; // 结束载荷构造

  return { // 所有门禁全部通过，允许提交
    hasRisk,
    allowEnterConfirm: !hasRisk,
    preferCancelFocus: hasRisk,
    canSubmit: true, // 解锁提交按钮
    requiresForce, // 透传强删标记
    requiresTerminalWarningAck, // 透传终端告警标记
    confirmAliasMatched, // 透传匹配态
    hardBlockedReason: null, // 无硬阻断
    softBlockedReason: null, // 无软阻断
    rootTerminalsReminderCount, // 透传根终端提醒数
    payload, // 输出可执行 RPC 载荷
  }; // 结束放行结果
} // 结束 evaluateDetachSubmission

/**
 * 改动原因：定义 Diff 面板在工作区子仓列表缩减后的状态对齐决策结构（切片 5）。
 * 业务背景：当聚焦子仓或打开中的弹窗目标子仓被移除时，确保自动回退焦点/过滤并清理悬空选区与弹窗目标。
 * 影响范围：detach-repo-model.ts、MultiRepoChangesPanel.tsx、tests/detach-repo-modal.test.ts。
 */
export interface ChangesPanelRepoReconcileResult { // 导出 Diff 面板拓扑缩减对齐结果接口
  readonly nextFocusedRepoId: string | null; // 对齐后的安全聚焦子仓 ID（回退首个剩余仓或 null）
  readonly focusedRepoStale: boolean; // 原聚焦子仓是否已不在剩余仓列表中
  readonly nextFilterRepoId: string | null; // 对齐后的安全过滤子仓 ID（回退首个剩余仓或 null）
  readonly filterRepoStale: boolean; // 原过滤子仓是否已不在剩余仓列表中
  readonly shouldClearSelection: boolean; // 当前选中文件所属子仓是否已移除需清空选区
  readonly shouldClearDiscardTarget: boolean; // 当前 Discard 确认弹窗目标子仓是否已移除需关闭
  readonly shouldClearBaseBranchRepo: boolean; // 当前切换基准分支弹窗目标子仓是否已移除需关闭
} // 结束 ChangesPanelRepoReconcileResult

/**
 * 改动原因：计算多仓 Diff 面板在子仓移除后的安全回退状态（切片 5）。
 * 业务背景：覆盖侧栏移除、跨端同步或 Agent 自动移除服务后，防止聚焦子仓/过滤条/选区/Phase 2 弹窗悬空报错。
 * 影响范围：detach-repo-model.ts、MultiRepoChangesPanel.tsx、tests/detach-repo-modal.test.ts。
 */
export function reconcileChangesPanelReposState(params: { // 导出 Diff 面板子仓状态对齐纯函数
  readonly remainingRepoIds: readonly string[]; // 当前工作区仍存在的子仓 ID 列表
  readonly focusedRepoId: string | null; // 当前全局存储的聚焦子仓 ID
  readonly filterRepoId: string | null; // 当前面板局部过滤子仓 ID
  readonly selectionRepoId: string | null; // 当前已选 Diff 文件所属子仓 ID
  readonly discardTargetRepoId: string | null; // 当前打开的 Discard 弹窗所属子仓 ID
  readonly baseBranchRepoId: string | null; // 当前打开的切 Base 弹窗所属子仓 ID
}): ChangesPanelRepoReconcileResult { // 返回各维度失效判定与安全回退目标
  const validSet = new Set(params.remainingRepoIds); // 构建有效子仓 ID 查找集合
  const fallbackRepoId = params.remainingRepoIds[0] ?? null; // 无有效聚焦时默认回退至首个剩余子仓

  const focusedRepoStale = Boolean(params.focusedRepoId && !validSet.has(params.focusedRepoId)); // 判断焦点是否指向已删子仓
  const filterRepoStale = Boolean(params.filterRepoId && !validSet.has(params.filterRepoId)); // 判断过滤条是否指向已删子仓

  return { // 返回完整对齐决策
    nextFocusedRepoId: focusedRepoStale ? fallbackRepoId : params.focusedRepoId, // 焦点失效时回退首剩余仓
    focusedRepoStale, // 透出焦点失效标志供外层触发 cleanupDetachedRepoUiState
    nextFilterRepoId: filterRepoStale ? fallbackRepoId : params.filterRepoId, // 过滤失效时回退首剩余仓
    filterRepoStale, // 透出过滤失效标志供外层调用 setFilterRepoId
    shouldClearSelection: Boolean(params.selectionRepoId && !validSet.has(params.selectionRepoId)), // 选区所属仓已删时清空
    shouldClearDiscardTarget: Boolean(
      params.discardTargetRepoId && !validSet.has(params.discardTargetRepoId),
    ), // Discard 弹窗目标仓已删时关闭弹窗
    shouldClearBaseBranchRepo: Boolean(
      params.baseBranchRepoId && !validSet.has(params.baseBranchRepoId),
    ), // 切 Base 弹窗目标仓已删时关闭弹窗
  }; // 结束对齐决策返回
} // 结束 reconcileChangesPanelReposState
