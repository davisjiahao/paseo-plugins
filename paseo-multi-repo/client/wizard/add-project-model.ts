import type { ProbeGitRepoOutput, RegisterProjectOutput } from "../../shared/schema"; // 引入 T1 落盘的 Git 探测与项目注册契约类型

/**
 * 现场新增本地项目成功后的标准化结果载荷，透传至向导、追加仓库与仓库组设置三处回调。
 * 业务背景：统一三处复用入口的数据结构，支撑幂等选中与推送前临时回退渲染（REQ-MRW001-04/05/06）。
 * 影响范围：`AddProjectModal`、`AttachRepoModal`、`RepoSetsScreen` 及后续 T3 `CreateWorkspaceScreen`。
 */
export interface AddedProjectResult { // 导出项目注册成功后的回调结果类型
  readonly projectId: string; // 目标 Paseo 实例中确认注册或复用的 Project ID
  readonly displayName: string; // 面向界面展示的项目名称
  readonly rootPath: string; // 规范化后的 Git 仓库根目录绝对路径
  readonly alreadyRegistered: boolean; // 是否命中已有项目幂等返回
  readonly resolvedFromSubdirectory: boolean; // 是否由 Git 子目录自动切根解析得到
} // 结束 AddedProjectResult 接口定义

/**
 * 列表合并与待同步兜底展示使用的轻量项目描述符（供 `useProjects` 快照合并去重）。
 */
export interface ProjectListItem { // 导出跨组件共享的轻量项目展示项类型
  readonly projectId: string; // Paseo 项目唯一 ID
  readonly rootPath: string; // 本地 Git 仓库根路径
  readonly displayName: string; // 项目展示名称
} // 结束 ProjectListItem 接口定义

/**
 * 探测状态条与提交准入的纯计算结果，便于单测与弹窗渲染共享同一套判定逻辑。
 */
export interface ProbeActionState { // 导出探测状态 UI 映射结构
  readonly canSubmit: boolean; // 确认按钮是否允许点击
  readonly isSubdirectory: boolean; // 当前路径是否为 Git 子目录（控制「切换到根目录浏览」按钮显隐）
  readonly isAlreadyRegistered: boolean; // 该 Git 根是否已在目标主机注册
  readonly tone: "idle" | "loading" | "valid" | "subdirectory" | "error"; // 状态条视觉语义色档
  readonly confirmLabel: string; // 确认按钮展示文案（添加并选中 / 直接选中 / 注册中...）
  readonly helperText: string; // 正常态或子目录态的中文引导说明
  readonly errorText: string | null; // 非法路径时的内联中文报错文案
} // 结束 ProbeActionState 接口定义

/**
 * 项目注册提交流程状态快照，用于在提交失败或超时时保留弹窗打开态与原路径输入以支持原地重试（TC-MRW001-24）。
 */
export interface RegisterSubmissionState { // 导出可单测的弹窗提交状态模型
  readonly open: boolean; // 弹窗是否保持打开态
  readonly pathInput: string; // 顶部路径输入框当前文本（失败时必须原样保留）
  readonly submitting: boolean; // 是否正在提交注册请求
  readonly submitError: string | null; // 注册失败或超时时的内联错误信息
  readonly lastAdded: AddedProjectResult | null; // 最近一次成功注册返回的结果
} // 结束 RegisterSubmissionState 接口定义

/**
 * 异步目录浏览回包提交判定参数：用于在 await 恢复点校验组件挂载态、弹窗可见态与递增操作序号（TC-MRW001-19）。
 * 业务背景：严格遵循 async-ui-stale-write-guard 纪律，阻断弹窗关闭/卸载或被新操作取代后的旧目录回包写回 UI。
 * 影响范围：`AddProjectModal` 的 `loadDirectory` 异步恢复点与单测。
 */
export interface BrowseResponseGuardInput { // 导出目录浏览回包有效性校验参数接口
  readonly mounted: boolean; // 组件是否仍处于挂载状态
  readonly visible: boolean; // 弹窗是否仍处于打开可见状态
  readonly opId: number; // 本次目录浏览请求发起时分配的递增序号
  readonly latestBrowseOpId: number; // 当前最新的目录浏览序号
} // 结束 BrowseResponseGuardInput 接口定义

/**
 * 异步目录浏览结果是否允许回填路径输入框并触发 Git 探测的判定参数（TC-MRW001-19）。
 * 业务背景：弹窗打开时会异步请求默认主目录浏览；若用户在回包到达前手动输入/粘贴了路径，绝不允许默认回包覆盖用户输入或误探测主目录。
 * 影响范围：`AddProjectModal` 的 `loadDirectory` 路径回填分支与单测。
 */
export interface BrowsePathSyncGuardInput { // 导出目录浏览路径同步准入参数接口
  readonly syncPathAndProbe: boolean; // 本次浏览是否请求同步顶部路径输入框并立即探测
  readonly isInitialDefaultBrowse: boolean; // 本次浏览是否属于弹窗打开触发的默认主目录初始加载
  readonly userEditedPath: boolean; // 用户在当前打开周期内是否已手动编辑路径（显式跳转/定位/重开后复位）
} // 结束 BrowsePathSyncGuardInput 接口定义

/**
 * MRW-001：校验目录浏览 RPC 异步回包是否仍然有效（未卸载、未关闭、且序号未被新浏览或用户输入作废）。
 * 业务背景：TC-MRW001-19 实测重复打开弹窗时默认主目录浏览回包晚于用户输入到达，导致输入框被覆盖为 `/Users/didi`。
 * 影响范围：`AddProjectModal.tsx` 与 `tests/add-project-modal.test.ts`。
 */
export function shouldCommitBrowseResponse(input: BrowseResponseGuardInput): boolean { // 导出目录浏览回包有效性纯判定函数
  return input.mounted && input.visible && input.opId === input.latestBrowseOpId; // 必须同时满足已挂载、弹窗可见且序号为最新
} // 结束回包有效性判定函数

/**
 * MRW-001：校验已通过序号守卫的目录浏览回包是否允许覆盖顶部路径输入框并触发默认目录 Git 探测。
 * 业务背景：除 `browseOpIdRef` 失效机制外增加 `userEditedPathRef` 双重防线，确保初始默认浏览在任何时序下都不会覆盖用户手输路径。
 * 影响范围：`AddProjectModal.tsx` 与 `tests/add-project-modal.test.ts`。
 */
export function shouldSyncPathFromBrowse(input: BrowsePathSyncGuardInput): boolean { // 导出路径同步与探测准入纯判定函数
  if (!input.syncPathAndProbe) { // 非同步浏览（如子目录过滤或手动定位非空路径）不覆盖顶部输入框
    return false; // 保持用户当前输入框内容不变
  } // 结束非同步分支
  if (input.isInitialDefaultBrowse && input.userEditedPath) { // 弹窗初始默认浏览遇用户已手动编辑路径时严格禁止覆盖
    return false; // 绝不覆盖用户输入也不触发对默认目录的探测
  } // 结束默认浏览防覆盖守卫
  return true; // 显式目录跳转（快捷根/子目录/上级目录）或用户尚未编辑的初始加载允许回填并探测
} // 结束路径同步准入判定函数

/**
 * MRW-001：目录浏览与用户手动输入路径的纯状态机守卫令牌，用于在单测中精确复现并验证异步乱序竞态（TC-MRW001-19）。
 * 业务背景：与 `AddProjectModal` 内 `browseOpIdRef` + `userEditedPathRef` 保持 1:1 语义一致，确保回归单测覆盖真实竞态链路。
 * 影响范围：`tests/add-project-modal.test.ts`。
 */
export interface BrowseRequestToken { // 导出单次目录浏览请求守卫令牌结构
  readonly opId: number; // 本次请求分配的唯一递增浏览序号
  readonly syncPathAndProbe: boolean; // 本次请求是否期望回填路径框并探测
  readonly isInitialDefaultBrowse: boolean; // 是否为弹窗打开触发的默认主目录浏览
} // 结束 BrowseRequestToken 接口定义

/**
 * MRW-001：创建与 `AddProjectModal` 一致的目录浏览竞态守卫状态机，供纯逻辑单测验证乱序回包与复位路径（TC-MRW001-19）。
 * 影响范围：`tests/add-project-modal.test.ts`。
 */
export function createBrowsePathGuard() { // 导出纯目录浏览防过期写入守卫工厂
  let mounted = true; // 模拟组件挂载态 Ref
  let visible = false; // 模拟弹窗可见态 Ref
  let browseOpId = 0; // 模拟 browseOpIdRef 递增序号
  let userEditedPath = false; // 模拟 userEditedPathRef 手动编辑标记

  return { // 返回完整生命周期与判定方法集合
    open() { // 弹窗打开或切换主机：标记可见并复位用户手动编辑标志
      visible = true; // 置为可见
      userEditedPath = false; // 重新打开时复位手动编辑态允许默认目录浏览回填
    }, // 结束 open
    close() { // 弹窗关闭：作废所有挂起浏览并复位手动编辑标志
      visible = false; // 置为不可见
      browseOpId += 1; // 自增序号作废挂起的目录浏览回包
      userEditedPath = false; // 复位手动编辑标记
    }, // 结束 close
    unmount() { // 组件卸载：阻断后续所有异步恢复写入
      mounted = false; // 标记已卸载
      browseOpId += 1; // 作废全部进行中浏览
    }, // 结束 unmount
    beginBrowse(options: { readonly syncPathAndProbe: boolean; readonly isInitialDefaultBrowse: boolean }): BrowseRequestToken { // 发起一次目录浏览并分配递增序号
      const opId = ++browseOpId; // 分配最新序号并自动作废旧浏览
      return { // 返回供 await 恢复后校验的守卫令牌
        opId, // 本次请求序号
        syncPathAndProbe: options.syncPathAndProbe, // 透传同步标记
        isInitialDefaultBrowse: options.isInitialDefaultBrowse, // 透传初始默认浏览标记
      }; // 结束令牌构造
    }, // 结束 beginBrowse
    markUserEditedPath() { // 用户手动输入/粘贴路径：置位手动编辑标记并自增浏览序号作废挂起的默认回包
      userEditedPath = true; // 锁定用户手动输入态
      browseOpId += 1; // 立即作废尚未返回的默认主目录浏览回包
    }, // 结束 markUserEditedPath
    markExplicitNavigation() { // 用户点击快捷根、子目录、上级目录或一键切根：显式跳转复位手动编辑标记
      userEditedPath = false; // 清除手动编辑锁，允许本次显式跳转回填路径并探测
    }, // 结束 markExplicitNavigation
    markLocatePath() { // 用户点击「定位」或回车：复位手动编辑标记
      userEditedPath = false; // 按约定在显式定位时复位手动编辑标记
    }, // 结束 markLocatePath
    canCommitBrowse(token: BrowseRequestToken): boolean { // await 恢复后校验该浏览回包是否仍有效
      return shouldCommitBrowseResponse({ // 复用同一纯判定函数
        mounted, // 当前挂载态
        visible, // 当前可见态
        opId: token.opId, // 请求序号
        latestBrowseOpId: browseOpId, // 当前最新序号
      }); // 结束校验
    }, // 结束 canCommitBrowse
    canSyncPath(token: BrowseRequestToken): boolean { // 校验是否允许写入 pathInput 并触发 probeGitRepoRpc
      return (
        shouldCommitBrowseResponse({ // 先校验回包本身未过期
          mounted, // 当前挂载态
          visible, // 当前可见态
          opId: token.opId, // 请求序号
          latestBrowseOpId: browseOpId, // 当前最新序号
        }) &&
        shouldSyncPathFromBrowse({ // 再校验是否被用户手动输入阻断默认目录回填
          syncPathAndProbe: token.syncPathAndProbe, // 透传同步开关
          isInitialDefaultBrowse: token.isInitialDefaultBrowse, // 透传初始默认浏览标志
          userEditedPath, // 透传用户编辑标记
        })
      ); // 结束双重守卫判定
    }, // 结束 canSyncPath
    getSnapshot() { // 暴露只读内部状态供单测断言
      return { mounted, visible, browseOpId, userEditedPath }; // 返回当前守卫快照
    }, // 结束 getSnapshot
  }; // 结束守卫控制器返回
} // 结束纯目录浏览守卫工厂

/**
 * 规范化用于前端幂等比对的本地路径：裁剪首尾空白并去除非根路径的末尾斜杠，防止 `/a/b` 与 `/a/b/` 被误判为不同项目。
 */
function normalizePathForCompare(rawPath: string): string { // 定义内部路径归一化辅助函数
  const trimmed = rawPath.trim(); // 去除首尾空白
  if (!trimmed) return ""; // 空串直接返回
  if (trimmed === "/" || trimmed === "\\") return trimmed; // 保留根路径本身不被裁空
  return trimmed.replace(/[\\/]+$/, ""); // 移除尾部多余路径分隔符以稳定比对
} // 结束路径归一化函数

/**
 * 按结构化错误码生成中文兜底错误提示，防止服务端 `message` 缺失时前端呈现空白错误。
 */
function fallbackProbeErrorMessage(errorCode: ProbeGitRepoOutput["errorCode"]): string { // 定义探测错误码中文兜底映射
  switch (errorCode) { // 按 CONTRACT-MRW001-02 枚举逐项映射
    case "not_found": // 路径不存在
      return "目标路径不存在，请检查路径拼写或通过下方目录列表选择"; // 返回不存在提示
    case "not_directory": // 指向普通文件而非目录
      return "目标路径不是目录，请选择 Git 仓库所在文件夹"; // 返回非目录提示
    case "permission_denied": // 目录无访问权限
      return "当前无权访问该目录，请检查目录权限后重试"; // 返回无权限提示
    case "root_forbidden": // 命中文件系统卷根安全红线
      return "出于安全限制，不允许将文件系统根目录注册为项目"; // 返回卷根禁止提示
    case "not_git_repo": // 非 Git 仓库目录
      return "该目录不是 Git 仓库（未检测到 .git），请选择合法 Git 仓库目录"; // 返回非 Git 提示
    default: // 其他未知错误兜底
      return "无法将当前路径识别为合法 Git 仓库，请检查后重试"; // 返回通用中文提示
  } // 结束错误码分支
} // 结束错误文案映射函数

/**
 * P1-3：校验探测结果是否与当前输入路径一致（避免路径变化后的防抖/浏览间隙沿用旧仓库 A 的确认态提交新路径 B）。
 * 业务背景：优先按调用方显式记录的 `probedInputPath` 比对；未传时按 `probe.inputPath` / `probe.resolvedPath` 与当前输入归一化比对。
 * 影响范围：`AddProjectModal.tsx`、`evaluateProbeActionState`、`canConfirmAddProject` 与 `executeRegisterProjectAction`。
 */
export function isProbeMatchedForInput( // 导出探测结果与当前输入路径一致性校验纯函数
  probe: ProbeGitRepoOutput | null, // 最近一次探测结果
  inputPath: string, // 当前顶部路径输入框文本
  probedInputPath?: string | null, // 可选记录的该次探测对应原始输入路径
): boolean { // 仅当当前输入与探测对象一致时返回 true
  if (!probe) return false; // 无探测结果不匹配
  const normalizedInput = normalizePathForCompare(inputPath); // 归一化当前输入路径
  if (!normalizedInput) return false; // 空输入不匹配
  if (probedInputPath !== undefined) { // 调用方显式记录探测对应输入时严格按该键核对
    const normalizedProbed = normalizePathForCompare(probedInputPath ?? ""); // 归一化已探测输入键
    return normalizedProbed !== "" && normalizedProbed === normalizedInput; // 完全一致才允许复用探测结果
  } // 结束显式键核对分支
  const normalizedProbeInput = normalizePathForCompare(probe.inputPath); // 归一化探测回包中的 inputPath
  const normalizedProbeResolved = normalizePathForCompare(probe.resolvedPath); // 归一化探测回包中的 resolvedPath
  return normalizedProbeInput === normalizedInput || normalizedProbeResolved === normalizedInput; // 任一与当前输入归一化相等即匹配
} // 结束探测路径一致性校验函数

/**
 * P1-3：统一判定「新增本地项目」确认按钮是否允许提交（除探测合法与非忙碌态外，必须确保探测对应的路径与当前输入一致）。
 * 影响范围：`AddProjectModal.tsx`、`evaluateProbeActionState`、`executeRegisterProjectAction` 与单测。
 */
export function canConfirmAddProject( // 导出项目添加确认准入纯判定函数
  probe: ProbeGitRepoOutput | null, // 当前探测结果
  options?: { // 当前交互与输入上下文
    readonly probing?: boolean; // 是否探测中
    readonly submitting?: boolean; // 是否注册提交中
    readonly inputPath?: string; // 当前路径输入框文本
    readonly probedInputPath?: string | null; // 该探测结果对应的输入路径键
  }, // 结束选项接口
): boolean { // 仅满足全部条件时返回 true
  if (options?.probing || options?.submitting) return false; // 探测中或注册等待中严禁提交
  const trimmedInput = options?.inputPath?.trim() ?? ""; // 裁剪当前输入路径
  if (!trimmedInput || !probe || !probe.isGitRepo || probe.errorCode !== null || !probe.gitRoot) { // 空输入或非法仓库禁止提交
    return false; // 阻断提交
  } // 结束合法性守卫
  return isProbeMatchedForInput(probe, trimmedInput, options?.probedInputPath); // 强制核对当前输入与探测对应输入一致
} // 结束确认准入判定函数

/**
 * MRW-001：根据当前探测结果与异步状态计算确认按钮准入、提示文案与语义态（TC-MRW001-18/19）。
 * 业务背景：保证合法 Git 根目录、Git 子目录切根注册、已注册幂等选中及 5 类非法路径阻断逻辑在 UI 与单测完全一致。
 */
export function evaluateProbeActionState( // 导出探测状态纯计算函数
  probe: ProbeGitRepoOutput | null, // 最近一次有效 probeGitRepoRpc 返回结果
  options?: { // 可选运行态标记
    readonly probing?: boolean; // 是否正在执行防抖探测
    readonly submitting?: boolean; // 是否正在执行项目注册
    readonly inputPath?: string; // 当前输入框原始路径文本
    readonly probedInputPath?: string | null; // P1-3：该次探测对应的原始输入路径键，用于防抖/浏览间隙识别过期探测
  }, // 结束可选参数类型
): ProbeActionState { // 返回 UI 可直接消费的状态快照
  const trimmedInput = options?.inputPath?.trim() ?? ""; // 提取并裁剪当前输入路径
  const submitting = Boolean(options?.submitting); // 规整提交中标志
  const probing = Boolean(options?.probing); // 规整探测中标志

  if (!trimmedInput) { // 路径为空时保持空闲态并禁用确认
    return { // 返回空闲态
      canSubmit: false, // 禁止空路径提交
      isSubdirectory: false, // 非子目录
      isAlreadyRegistered: false, // 非已注册
      tone: "idle", // 空闲态
      confirmLabel: submitting ? "注册中..." : "添加并选中", // 默认按钮文案
      helperText: "请输入、粘贴本地路径，或点击下方常用目录浏览并选择 Git 仓库", // 引导文案
      errorText: null, // 无报错
    }; // 结束返回
  } // 结束空路径分支

  if (probing) { // 探测请求进行中禁用确认防止误提交旧路径结果
    return { // 返回加载态
      canSubmit: false, // 探测期间禁点确认
      isSubdirectory: false, // 加载态未知子目录
      isAlreadyRegistered: false, // 加载态未知注册状态
      tone: "loading", // 加载态
      confirmLabel: "探测中...", // 按钮提示探测中
      helperText: "正在探测路径是否为合法 Git 仓库...", // 加载提示
      errorText: null, // 加载中清除旧错误
    }; // 结束返回
  } // 结束加载态分支

  if (!probe) { // 尚未收到有效探测回包时保持空闲禁点
    return { // 返回等待探测结果态
      canSubmit: false, // 等待探测完成
      isSubdirectory: false, // 默认否
      isAlreadyRegistered: false, // 默认否
      tone: "idle", // 空闲态
      confirmLabel: submitting ? "注册中..." : "添加并选中", // 默认文案
      helperText: "按回车或点击「定位」即可立即探测该路径", // 引导文案
      errorText: null, // 无报错
    }; // 结束返回
  } // 结束无结果分支

  if (options?.probedInputPath !== undefined && !isProbeMatchedForInput(probe, trimmedInput, options.probedInputPath)) { // P1-3：显式探测输入键与当前输入不一致时立即作废旧结果并禁点确认
    return { // 返回等待新路径探测的空闲态
      canSubmit: false, // 严格禁用确认按钮
      isSubdirectory: false, // 不沿用旧仓库子目录态
      isAlreadyRegistered: false, // 不沿用旧仓库已注册态
      tone: "idle", // 空闲待探测态
      confirmLabel: submitting ? "注册中..." : "添加并选中", // 默认按钮文案
      helperText: "路径已变更，正在等待重新探测或点击「定位」立即校验", // 明确告知需重新探测
      errorText: null, // 清除旧路径报错
    }; // 结束过期探测拦截
  } // 结束显式键不匹配守卫

  if (!probe.isGitRepo || probe.errorCode !== null || !probe.gitRoot) { // 非 Git / 不存在 / 非目录 / 无权限 / 卷根禁止一律阻断提交
    const errorText = probe.message?.trim() || fallbackProbeErrorMessage(probe.errorCode); // 优先采用服务端中文消息，缺失时用兜底文案
    return { // 返回阻断错误态
      canSubmit: false, // 严格禁用确认按钮
      isSubdirectory: false, // 非法路径非子目录
      isAlreadyRegistered: false, // 非已注册
      tone: "error", // 错误态
      confirmLabel: "添加并选中", // 禁用态保持清晰动作名
      helperText: "", // 错误态主信息放 errorText
      errorText, // 内联错误提示
    }; // 结束返回
  } // 结束非法路径分支

  if (!isProbeMatchedForInput(probe, trimmedInput, options?.probedInputPath)) { // P1-3：旧合法仓库 A 的探测结果绝不允许为新路径 B 授权确认或展示 A 的合法提示
    return { // 返回未就绪空闲态并禁点确认
      canSubmit: false, // 严禁沿用旧仓库 A 的确认态提交路径 B
      isSubdirectory: false, // 清除旧子目录标记
      isAlreadyRegistered: false, // 清除旧已注册标记
      tone: "idle", // 回退待探测空闲态
      confirmLabel: submitting ? "注册中..." : "添加并选中", // 恢复默认按钮文案
      helperText: "路径已变更，正在等待重新探测或点击「定位」立即校验", // 提示等待新路径探测
      errorText: null, // 无报错
    }; // 结束旧合法探测拦截
  } // 结束路径不匹配拦截

  const canSubmit = canConfirmAddProject(probe, options); // 统一复用确认准入纯函数计算按钮可点态
  const confirmLabel = submitting // 依据提交态与已注册幂等态决定确认按钮文案
    ? "注册中..." // 提交中展示加载文案
    : probe.alreadyRegistered // 已注册项目走幂等直接选中
      ? "直接选中" // 幂等选中按钮文案
      : "添加并选中"; // 新项目注册并选中按钮文案

  if (probe.isSubdirectory) { // Git 子目录态：明确提示将注册仓库根目录并允许确认（useGitRoot: true）
    const regHint = probe.alreadyRegistered ? "（该仓库已注册，确认后将直接选中）" : ""; // 拼接已注册补充说明
    return { // 返回子目录提示态
      canSubmit, // 仅输入匹配且未在提交中时允许确认
      isSubdirectory: true, // 通知组件渲染「切换到根目录浏览」快捷按钮
      isAlreadyRegistered: probe.alreadyRegistered, // 透传已注册状态
      tone: "subdirectory", // 子目录警示色档
      confirmLabel, // 确认按钮文案
      helperText: `检测到为 Git 子目录，将注册仓库根目录 ${probe.gitRoot}${regHint}`, // 明确告知将切根注册的目标路径
      errorText: null, // 无报错
    }; // 结束返回
  } // 结束子目录分支

  const repoTitle = probe.repoName?.trim() || probe.gitRoot; // 优先展示仓库名，缺失时回退仓根路径
  const branchHint = probe.defaultBranch ? `默认分支：${probe.defaultBranch}` : "未检测到默认分支"; // 拼接默认分支摘要
  const registeredHint = probe.alreadyRegistered ? " · 已注册（将直接选中）" : ""; // 拼接已注册标记
  return { // 返回合法 Git 根目录态
    canSubmit, // 仅输入匹配且未在提交中时允许确认
    isSubdirectory: false, // 位于仓库根目录
    isAlreadyRegistered: probe.alreadyRegistered, // 透传已注册状态
    tone: "valid", // 合法绿/强调态
    confirmLabel, // 确认按钮文案
    helperText: `合法 Git 仓库：${repoTitle} · ${branchHint}${registeredHint}`, // 展示仓库名、默认分支与注册态
    errorText: null, // 无报错
  }; // 结束返回
} // 结束探测准入纯函数

/**
 * MRW-001：执行项目注册提交并在失败或超时时保留弹窗打开态与原路径输入，允许原地直接重试（TC-MRW001-24）。
 * 业务背景：抽离为纯异步编排函数，让组件行为与单测覆盖同一份核心状态迁移逻辑。
 */
export async function executeRegisterProjectAction(params: { // 导出项目注册执行与错误恢复编排函数
  readonly state: RegisterSubmissionState; // 提交前的当前弹窗状态
  readonly probe: ProbeGitRepoOutput | null; // 当前已通过校验的探测结果
  readonly probedInputPath?: string | null; // P1-3：当前探测结果对应的输入路径键，防提交与探测对象错配
  readonly isActive?: () => boolean; // P1-3：await 恢复后校验弹窗打开态与 registerOpId 未过期，防旧回包污染新编辑或误关弹窗
  readonly registerFn: (input: { path: string; useGitRoot: boolean }) => Promise<RegisterProjectOutput>; // 注入的 registerProjectRpc 调用器
  readonly onProjectAdded?: (result: AddedProjectResult) => void; // 注册成功后通知调用方自动选中的回调
  readonly onClose?: () => void; // 注册成功后关闭弹窗的回调
}): Promise<{ readonly ok: boolean; readonly stale?: boolean; readonly nextState: RegisterSubmissionState; readonly result?: AddedProjectResult }> { // 返回结果与下一状态快照
  const probeState = evaluateProbeActionState(params.probe, { // 提交前复核探测准入与路径一致性防止非法或过期路径绕过
    submitting: params.state.submitting, // 透传提交态
    inputPath: params.state.pathInput, // 透传当前输入路径
    probedInputPath: params.probedInputPath, // 透传探测对应输入路径键（P1-3）
  }); // 结束准入复核
  if (!probeState.canSubmit || !params.probe?.gitRoot) { // 探测未通过、路径不匹配或正在提交时直接拦截不发 RPC
    return { // 返回未执行结果并原样保留状态
      ok: false, // 未提交成功
      nextState: { // 保留弹窗打开与路径输入
        ...params.state, // 保持原字段
        submitting: false, // 复位提交态
        submitError: probeState.errorText ?? "当前路径尚未通过 Git 仓库校验", // 给出可读提示
      }, // 结束状态
    }; // 结束拦截返回
  } // 结束前置拦截

  const targetPath = params.state.pathInput.trim() || params.probe.resolvedPath || params.probe.gitRoot; // 优先透传当前输入路径，由服务端按 useGitRoot: true 切根并准确返回 resolvedFromSubdirectory
  try { // 执行注册 RPC 并捕获失败/超时
    const registered = await params.registerFn({ // 发起 registerProjectRpc 调用
      path: targetPath, // 传入目标路径（子目录场景下保留原始路径供服务端标注 resolvedFromSubdirectory）
      useGitRoot: true, // 显式开启子目录自动切根注册（CONTRACT-MRW001-03）
    }); // 结束 RPC 调用
    if (params.isActive && !params.isActive()) { // P1-3：await 恢复后校验 registerOpId 与弹窗打开态，过期回包绝不触发选中回调或关闭弹窗
      return { // 返回过期丢弃结果
        ok: false, // 标记未应用
        stale: true, // 标识已被新操作或弹窗关闭作废
        nextState: params.state, // 保持外部状态不被旧回包篡改
      }; // 结束过期返回
    } // 结束注册回包存活守卫
    const result: AddedProjectResult = { // 规整为标准 AddedProjectResult 回调结构
      projectId: registered.projectId, // 项目 ID
      displayName: registered.displayName, // 展示名
      rootPath: registered.rootPath, // 规范化仓根路径
      alreadyRegistered: registered.alreadyRegistered, // 是否幂等复用已有项目
      resolvedFromSubdirectory: registered.resolvedFromSubdirectory, // 是否由子目录自动解析得到
    }; // 结束结果构造
    params.onProjectAdded?.(result); // 通知外层（向导/追加/仓库组）自动选中该项目
    params.onClose?.(); // 仅在成功后关闭弹窗
    return { // 返回成功迁移状态
      ok: true, // 标记提交成功
      result, // 附带注册结果
      nextState: { // 成功后关闭弹窗并清空错误
        ...params.state, // 保留路径字段
        open: false, // 关闭弹窗
        submitting: false, // 结束提交态
        submitError: null, // 清空历史错误
        lastAdded: result, // 记录成功项目
      }, // 结束成功状态
    }; // 结束成功返回
  } catch (err) { // 失败或超时：严格保持弹窗打开与原路径输入不变（TC-MRW001-24）
    if (params.isActive && !params.isActive()) { // P1-3：异常恢复点同样校验存活态，避免过期失败污染当前弹窗
      return { // 返回过期丢弃结果
        ok: false, // 标记未应用
        stale: true, // 标识过期
        nextState: params.state, // 保持状态不变
      }; // 结束过期返回
    } // 结束异常守卫
    const message = err instanceof Error ? err.message : String(err ?? "注册项目失败，请重试"); // 提取可读错误文案
    return { // 返回失败保留态供用户原地重试
      ok: false, // 标记提交失败
      nextState: { // 保留弹窗打开态与原路径输入
        ...params.state, // 完整保留 pathInput 与其他字段
        open: true, // 明确保持弹窗打开
        submitting: false, // 复位提交态使确认按钮立即恢复可点击
        submitError: message || "注册项目失败，请重试", // 内联展示错误原因
      }, // 结束失败状态
    }; // 结束失败返回
  } // 结束异常捕获
} // 结束项目注册执行编排函数

/**
 * MRW-001：合并本地刚通过 `AddProjectModal` 注册的新项目与现有 `useProjects` 快照列表，按 `projectId` 与规范化 `rootPath` 双键幂等去重。
 * 业务背景：新注册项目可能在 daemon 推送到达客户端之前被立即展示与勾选，合并后既不闪烁丢失也不重复显示两行（TC-MRW001-04/18/20）。
 */
export function mergeAddedProjectSelection( // 导出跨入口复用的项目快照幂等合并函数
  existingProjects: readonly ProjectListItem[], // 来自 useProjects 快照的既有项目列表
  newlyAdded: readonly ProjectListItem[], // 本会话刚经 AddProjectModal 注册的临时项目列表
): ProjectListItem[] { // 返回去重后的合并列表（未同步的新项目置顶）
  const seenIds = new Set<string>(); // 追踪已收录的 projectId 防止 ID 重复
  const seenRoots = new Set<string>(); // 追踪已收录的规范化 rootPath 防止同路径重复
  const existingDeduped: ProjectListItem[] = []; // 保存去重后的既有快照项

  for (const item of existingProjects) { // 先登记所有来自权威快照的项目，确保快照已到达时以快照为准
    const normRoot = normalizePathForCompare(item.rootPath); // 归一化路径
    if (seenIds.has(item.projectId) || (normRoot && seenRoots.has(normRoot))) { // 已存在则跳过
      continue; // 跳到下一项
    } // 结束去重判定
    seenIds.add(item.projectId); // 登记 ID
    if (normRoot) seenRoots.add(normRoot); // 登记非空路径
    existingDeduped.push(item); // 加入既有列表
  } // 结束既有列表遍历

  const pendingTop: ProjectListItem[] = []; // 仅保留尚未进入权威快照的临时新增项，置顶展示
  for (const item of newlyAdded) { // 遍历刚新增项目并过滤与快照或自身重复的项
    const normRoot = normalizePathForCompare(item.rootPath); // 归一化路径
    if (seenIds.has(item.projectId) || (normRoot && seenRoots.has(normRoot))) { // 已在快照中或重复添加则跳过
      continue; // 跳到下一项
    } // 结束去重判定
    seenIds.add(item.projectId); // 登记 ID
    if (normRoot) seenRoots.add(normRoot); // 登记路径
    pendingTop.push(item); // 置顶保留待同步项目
  } // 结束新增列表遍历

  return [...pendingTop, ...existingDeduped]; // 返回「待同步新增项在前、既有快照项在后」的去重结果
} // 结束项目列表合并去重函数

/**
 * MRW-001：根据 `useProjects` 当前已到达的 `projectId` 集合，筛选仍需临时回退渲染的新增项目。
 * 业务背景：`AttachRepoModal` 与 `RepoSetsScreen` 的列表由 `ProjectRef[]` 驱动，该函数确保推送到达后零闪烁自动消去临时行。
 */
export function filterPendingAddedProjects( // 导出待同步临时项目过滤函数
  localAdded: readonly ProjectListItem[], // 本地刚注册的项目缓存
  knownProjectIds: ReadonlySet<string>, // 当前 useProjects 返回的 projectId 集合
): ProjectListItem[] { // 返回尚未出现在快照中的去重项目列表
  const seenIds = new Set<string>(knownProjectIds); // 初始化已存在 ID 集合为快照全集
  const seenRoots = new Set<string>(); // 防止同一路径重复渲染两行临时项
  const pending: ProjectListItem[] = []; // 收集待临时展示项

  for (const item of localAdded) { // 逐项检查是否仍待快照推送
    const normRoot = normalizePathForCompare(item.rootPath); // 归一化根路径
    if (seenIds.has(item.projectId) || (normRoot && seenRoots.has(normRoot))) { // 快照已包含或已收录则忽略
      continue; // 跳过
    } // 结束判重
    seenIds.add(item.projectId); // 登记 ID
    if (normRoot) seenRoots.add(normRoot); // 登记路径
    pending.push(item); // 保留临时展示项
  } // 结束循环

  return pending; // 返回待同步项目列表
} // 结束待同步过滤函数

/**
 * MRW-001：向已选仓库列表（如 `draftRepos` 或 `selectedRepos`）幂等加入项目：若已存在则保持勾选且不反转取消（TC-MRW001-19/20）。
 * 影响范围：`RepoSetsScreen` 编辑仓库组弹窗与 T3 `CreateWorkspaceScreen` 选仓列表。
 */
export function upsertProjectSelection<T extends { readonly projectId: string; readonly repoRoot: string }>( // 导出通用幂等选仓合并函数
  current: readonly T[], // 当前已选列表
  incoming: T, // 刚通过 AddProjectModal 注册或复用的项目项
): T[] { // 返回保持唯一且不反转取消的新数组
  const incomingRoot = normalizePathForCompare(incoming.repoRoot); // 归一化待加入项仓根路径
  const alreadySelected = current.some( // 检查是否已按 projectId 或规范化 repoRoot 命中
    (item) => item.projectId === incoming.projectId || (incomingRoot !== "" && normalizePathForCompare(item.repoRoot) === incomingRoot), // 双键任一命中均视为已选
  ); // 结束存在性判断
  if (alreadySelected) { // 已勾选时保持原列表不变，绝不误取消或覆盖用户已编辑别名
    return [...current]; // 返回浅拷贝保持不可变语义
  } // 结束幂等分支
  return [...current, incoming]; // 未勾选时追加到已选列表
} // 结束幂等选仓合并函数
