import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、副作用与异步操作序号 Ref
import { Pressable, StyleSheet, Text, View } from "react-native"; // 遵循项目同款 React Native 基础原语
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题类型定义
import { useRpc } from "@getpaseo/plugin/client"; // 引入插件客户端 RPC Hook
import { Icon, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 统一 Modal/Icon/ScrollView/TextInput/Toast 组件
import { browseDirectoryRpc, probeGitRepoRpc, registerProjectRpc } from "../../shared/rpc"; // 引入 T1 落盘的 3 个独立项目浏览/探测/注册 RPC
import type { BrowseDirectoryOutput, ProbeGitRepoOutput } from "../../shared/schema"; // 引入目录浏览与 Git 探测响应类型
import {
  evaluateProbeActionState, // 复用纯函数评估探测准入与文案
  executeRegisterProjectAction, // 复用纯函数执行注册并在失败时保留输入原地重试
  filterPendingAddedProjects, // 原样 re-export 供三处入口统一从 AddProjectModal 导入
  mergeAddedProjectSelection, // 原样 re-export 供三处入口统一从 AddProjectModal 导入
  shouldCommitBrowseResponse, // 引入异步目录浏览回包有效性守卫（TC-MRW001-19）
  shouldSyncPathFromBrowse, // 引入初始默认浏览防覆盖用户输入路径守卫（TC-MRW001-19）
  upsertProjectSelection, // 原样 re-export 供三处入口统一从 AddProjectModal 导入
  type AddedProjectResult, // 引入项目添加成功回调载荷类型
  type ProbeActionState, // 引入探测状态结果类型
  type ProjectListItem, // 引入轻量项目项类型
  type RegisterSubmissionState, // 引入注册提交状态类型
} from "./add-project-model"; // 从零 RN 依赖纯模型导入逻辑辅助

export {
  evaluateProbeActionState, // 导出探测状态判定函数便于外部或 T3 复用
  executeRegisterProjectAction, // 导出提交编排函数便于复用
  filterPendingAddedProjects, // 导出待同步过滤函数供 AttachRepoModal/RepoSetsScreen/CreateWorkspaceScreen 复用
  mergeAddedProjectSelection, // 导出幂等合并去重函数供三处入口复用
  upsertProjectSelection, // 导出幂等勾选加入函数供 RepoSetsScreen/CreateWorkspaceScreen 复用
  type AddedProjectResult, // 导出回调结果类型
  type ProbeActionState, // 导出探测状态类型
  type ProjectListItem, // 导出轻量项目描述符类型
  type RegisterSubmissionState, // 导出注册状态类型
}; // 结束辅助导出

/**
 * 未显式传入 `theme` 时的安全默认深色色板，保证最小 Props `{ visible, hostId, onClose, onProjectAdded }` 也可独立渲染。
 */
const FALLBACK_THEME_COLORS: PluginTheme["colors"] = { // 定义兜底主题色板（严格对齐 PluginTheme.colors 11 字段）
  surface0: "#111318", // 深层输入框背景色
  surface1: "#181B22", // 卡片与列表行背景色
  surface2: "#222631", // 悬浮/选中高亮背景色
  border: "#2E3442", // 常规边框色
  foreground: "#F3F4F6", // 主文字颜色
  foregroundMuted: "#9CA3AF", // 次级说明文字颜色
  accent: "#3B82F6", // 主强调色
  accentForeground: "#FFFFFF", // 强调按钮前景色
  statusSuccess: "#22C55E", // 成功态绿色
  statusWarning: "#F59E0B", // 警示态橙黄色
  statusDanger: "#EF4444", // 错误态红色
}; // 结束兜底色板

const PROBE_DEBOUNCE_MS = 250; // CONTRACT-MRW001-02 / DEC-MRW001-03：路径输入 250ms 防抖探测间隔
const FILTER_DEBOUNCE_MS = 180; // 子目录过滤防抖间隔，避免每敲一字并发刷目录 RPC

/**
 * 公共「现场新增本地项目」弹窗组件 Props（三处入口共用：CreateWorkspaceScreen / AttachRepoModal / RepoSetsScreen）。
 */
export interface AddProjectModalProps { // 导出弹窗公开 Props 契约
  readonly visible: boolean; // 控制弹窗显示或隐藏
  readonly hostId: string; // 目标主机 ID，切换主机或重开时触发目录刷新
  readonly theme?: PluginTheme; // 可选传入宿主主题；三处入口均透传当前 theme
  readonly onClose: () => void; // 关闭弹窗回调
  readonly onProjectAdded: (project: AddedProjectResult) => void; // 注册或幂等复用成功后的自动选中回调
} // 结束 AddProjectModalProps 接口定义

/**
 * MRW-001 公共「现场新增本地项目」弹窗组件：
 * 支持常用根目录快捷 Chip、顶部路径粘贴/输入（含 `~`）、上级目录与子目录过滤浏览、250ms 防抖 Git 探测、
 * 子目录切根提示与一键切根、非法路径内联阻断、以及注册失败保留输入原地重试（TC-MRW001-18/19/20/24）。
 */
export function AddProjectModal({ // 导出公共现场新增项目弹窗组件
  visible, // 弹窗可见性
  hostId, // 目标主机标识
  theme, // 主题色板
  onClose, // 关闭回调
  onProjectAdded, // 成功回调
}: AddProjectModalProps) { // 组件主体开始
  const colors = theme?.colors ?? FALLBACK_THEME_COLORS; // 优先采用宿主主题色，缺省回退安全深色板
  const toast = useToast(); // 轻提示用于已注册幂等与成功反馈
  const browseDirectory = useRpc(browseDirectoryRpc); // 绑定目录浏览只读 RPC
  const probeGitRepo = useRpc(probeGitRepoRpc); // 绑定 Git 仓库探测只读 RPC
  const registerProject = useRpc(registerProjectRpc); // 绑定项目注册 RPC

  const [pathInput, setPathInput] = useState(""); // 顶部路径输入框受控文本（支持含 ~ 路径，失败时原样保留）
  const [filterQuery, setFilterQuery] = useState(""); // 子目录名称过滤关键词
  const [browseResult, setBrowseResult] = useState<BrowseDirectoryOutput | null>(null); // 最近一次目录浏览结果
  const [browseLoading, setBrowseLoading] = useState(false); // 目录浏览加载中标志
  const [browseRpcError, setBrowseRpcError] = useState<string | null>(null); // 目录浏览 RPC 异常（不崩溃，内联展示）
  const [probeResult, setProbeResult] = useState<ProbeGitRepoOutput | null>(null); // 最近一次 Git 探测结果
  const [probedInputPath, setProbedInputPath] = useState<string | null>(null); // P1-3：记录 probeResult 对应的原始输入路径键，防防抖/浏览间隙沿用旧仓库确认态
  const [probing, setProbing] = useState(false); // Git 探测加载中标志
  const [submitting, setSubmitting] = useState(false); // 项目注册提交中标志
  const [submitError, setSubmitError] = useState<string | null>(null); // 注册失败或超时的内联错误提示

  // 严格遵循 async-ui-stale-write-guard：为浏览、探测、提交三类异步链维护独立递增操作序号与挂载/可见守卫
  const mountedRef = useRef(true); // 组件卸载守卫，防止卸载后异步写状态
  const visibleRef = useRef(visible); // 弹窗最新可见性 Ref，防止关闭后旧回包写入或触发回调
  const browseOpIdRef = useRef(0); // 目录浏览递增序号，阻断旧目录回包覆盖新目录
  const userEditedPathRef = useRef(false); // 追踪用户是否已手动输入/粘贴路径，阻断晚到的默认主目录回包覆盖输入框（TC-MRW001-19）
  const pathInputFocusedRef = useRef(false); // 改动原因：追踪路径框聚焦态防止初始默认浏览回包与聚焦粘贴竞态拼接（F3 TC-MRW001-19）；业务背景：弹窗打开瞬间聚焦粘贴时禁止默认主目录回填打断选区；影响范围：AddProjectModal
  const probeOpIdRef = useRef(0); // Git 探测递增序号，阻断旧路径探测覆盖新路径结果
  const submitOpIdRef = useRef(0); // 注册提交递增序号，阻断关闭后或过期提交误回调
  const probeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null); // 250ms 探测防抖定时器句柄
  const filterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null); // 180ms 子目录过滤防抖定时器句柄
  const currentBrowsePathRef = useRef<string | undefined>(undefined); // 记录当前已浏览目录路径供子目录过滤复用

  visibleRef.current = visible; // 每次渲染同步最新 visible 状态至 Ref

  const clearTimers = useCallback(() => { // 统一清理全部挂起防抖定时器，防止弹窗关闭或卸载后触发过期请求
    if (probeTimerRef.current !== null) { // 清理探测定时器
      clearTimeout(probeTimerRef.current); // 取消定时器
      probeTimerRef.current = null; // 复位句柄
    } // 结束探测定时器清理
    if (filterTimerRef.current !== null) { // 清理过滤定时器
      clearTimeout(filterTimerRef.current); // 取消定时器
      filterTimerRef.current = null; // 复位句柄
    } // 结束过滤定时器清理
  }, []); // 结束定时器清理回调

  useEffect(() => { // 维护组件生命周期守卫并在卸载时取消全部未完成异步操作
    mountedRef.current = true; // 标记已挂载
    return () => { // 卸载清理
      mountedRef.current = false; // 阻断卸载后所有 await 恢复点写入状态
      browseOpIdRef.current += 1; // 作废进行中的目录浏览任务
      probeOpIdRef.current += 1; // 作废进行中的 Git 探测任务
      submitOpIdRef.current += 1; // 作废进行中的注册提交任务
      clearTimers(); // 清理防抖定时器
    }; // 结束卸载回调
  }, [clearTimers]); // 仅在挂载/卸载执行

  const invalidateProbeState = useCallback(() => { // P1-3：任何路径/导航/重开变化时同步作废旧探测任务并立即清空确认状态
    if (probeTimerRef.current !== null) { // 取消尚未触发的 250ms 防抖探测定时器
      clearTimeout(probeTimerRef.current); // 清除定时器
      probeTimerRef.current = null; // 复位句柄
    } // 结束定时器清理
    probeOpIdRef.current += 1; // 同步递增 probeOpId 作废一切在途旧路径探测回包
    setProbing(false); // 立即复位探测加载态
    setProbeResult(null); // 立即清空旧仓库探测结果以禁用确认按钮
    setProbedInputPath(null); // 立即清空旧探测对应的输入路径键
  }, []); // 结束探测作废回调

  const runProbeNow = useCallback( // 立即执行一次带 operationId 守卫的 Git 仓库探测
    async (rawPath: string) => { // 接收待探测路径
      if (probeTimerRef.current !== null) { // 立即探测前先清掉未触发的防抖定时器，避免重复并发请求
        clearTimeout(probeTimerRef.current); // 清除旧定时器
        probeTimerRef.current = null; // 复位句柄
      } // 结束定时器清理
      const trimmed = rawPath.trim(); // 裁剪首尾空白
      const opId = ++probeOpIdRef.current; // 分配新探测序号并作废全部旧探测任务
      setProbeResult(null); // P1-3：新一轮探测开始前立即清空旧探测结果防误确认
      setProbedInputPath(null); // P1-3：同步清空旧探测输入键
      if (!trimmed) { // 空路径直接清空探测态无需请求服务端
        setProbing(false); // 结束加载态
        return; // 提前返回
      } // 结束空路径分支

      setProbing(true); // 标记探测中
      try { // 调用 probeGitRepoRpc
        const result = await probeGitRepo({ path: trimmed }); // 发起探测 RPC
        if (!mountedRef.current || !visibleRef.current || opId !== probeOpIdRef.current) { // await 恢复后校验 operationId 与可见态防 stale write
          return; // 过期回包静默丢弃
        } // 结束竞态守卫
        setProbeResult(result); // 仅最新探测结果写入状态
        setProbedInputPath(trimmed); // P1-3：绑定该探测结果对应的精确输入路径
        setProbing(false); // 结束探测加载态
      } catch (err) { // 网络或 RPC 异常降级为可读错误态，绝不崩溃弹窗
        if (!mountedRef.current || !visibleRef.current || opId !== probeOpIdRef.current) { // catch 恢复点同样校验 operationId
          return; // 过期异常静默丢弃
        } // 结束竞态守卫
        const msg = err instanceof Error ? err.message : String(err ?? "探测路径失败"); // 提取异常文案
        setProbeResult({ // 构造内联错误探测快照禁用确认按钮
          inputPath: trimmed, // 保留输入路径
          resolvedPath: trimmed, // 回退路径
          exists: false, // 标记未确认存在
          isDirectory: false, // 非有效目录
          isGitRepo: false, // 非有效 Git 仓
          isSubdirectory: false, // 非子目录
          gitRoot: null, // 无仓根
          repoName: null, // 无仓名
          defaultBranch: null, // 无默认分支
          alreadyRegistered: false, // 非已注册
          existingProjectId: null, // 无 ID
          errorCode: "not_git_repo", // 归类为阻断错误码
          message: `探测失败：${msg}`, // 展示真实 RPC 错误原因
        }); // 结束错误快照设置
        setProbedInputPath(trimmed); // P1-3：绑定本次错误探测对应的输入路径
        setProbing(false); // 结束加载态
      } // 结束异常处理
    },
    [probeGitRepo], // 依赖 RPC 调用器
  ); // 结束立即探测回调

  const scheduleProbe = useCallback( // 按 250ms 防抖调度 Git 探测，输入连续变化时仅探测最终路径
    (nextPath: string) => { // 接收最新输入文本
      invalidateProbeState(); // P1-3：无论新路径是否为空，先同步递增 probeOpId 并立即清空旧 probeResult 禁用确认按钮
      const trimmed = nextPath.trim(); // 裁剪路径
      if (!trimmed) { // 空输入无需调度防抖探测
        return; // 提前返回
      } // 结束空输入处理
      probeTimerRef.current = setTimeout(() => { // 延迟 250ms 后触发探测
        probeTimerRef.current = null; // 清空句柄
        void runProbeNow(trimmed); // 执行带序号守卫的探测
      }, PROBE_DEBOUNCE_MS); // 严格使用 250ms 防抖周期
    },
    [invalidateProbeState, runProbeNow], // 依赖作废与立即探测回调
  ); // 结束防抖探测回调

  const loadDirectory = useCallback( // 执行带 operationId 与手动输入守卫的目录浏览 RPC，并按需同步路径框与立即探测
    async (options: {
      readonly path?: string; // 可选目标目录路径，省略时浏览目标主机默认主目录
      readonly query?: string; // 可选子目录过滤关键词
      readonly syncPathAndProbe?: boolean; // 是否将浏览目录回填至顶部输入框并触发探测
      readonly isInitialDefaultBrowse?: boolean; // 标记是否为弹窗打开触发的初始默认目录浏览（TC-MRW001-19）
    }) => { // 接收浏览选项
      const opId = ++browseOpIdRef.current; // 分配新浏览序号并作废全部旧浏览请求
      setBrowseLoading(true); // 开启目录加载态
      setBrowseRpcError(null); // 清空上一次 RPC 异常
      try { // 调用 browseDirectoryRpc
        const query = options.query?.trim(); // 规整可选过滤词
        const result = await browseDirectory({ // 发起目录浏览 RPC（默认 limit=200、showHidden=false）
          ...(options.path ? { path: options.path } : {}), // 省略或空串时进入目标主机主目录
          ...(query ? { query } : {}), // 存在过滤词时透传服务端过滤（支持截断大目录精确命中）
        }); // 结束 RPC 调用
        if (
          !shouldCommitBrowseResponse({ // await 恢复后校验挂载态、可见态与最新 browseOpId 防 stale write（TC-MRW001-19）
            mounted: mountedRef.current, // 组件当前挂载状态
            visible: visibleRef.current, // 弹窗当前可见状态
            opId, // 本次请求序号
            latestBrowseOpId: browseOpIdRef.current, // 当前最新浏览序号
          })
        ) { // 过期目录回包立即静默丢弃
          return; // 过期目录回包静默丢弃
        } // 结束竞态守卫
        setBrowseResult(result); // 写入最新目录浏览快照
        currentBrowsePathRef.current = result.currentPath; // 记录当前浏览目录供子目录过滤复用
        setBrowseLoading(false); // 结束加载态
        if (
          shouldSyncPathFromBrowse({ // 写 pathInput 与触发 probeGitRepoRpc 前再核 userEditedPathRef 与聚焦态，杜绝默认回包覆盖或拼接用户输入（F3 TC-MRW001-19）
            syncPathAndProbe: Boolean(options.syncPathAndProbe), // 本次浏览是否需要同步输入框与探测
            isInitialDefaultBrowse: Boolean(options.isInitialDefaultBrowse), // 是否为初始默认主目录加载
            userEditedPath: userEditedPathRef.current || pathInputFocusedRef.current, // 用户已编辑或已聚焦输入框时禁止初始默认浏览覆写
          })
        ) { // 仅在未被用户手动输入取代时同步顶部输入框并立即探测
          setPathInput(result.currentPath); // 同步当前路径至顶部输入框
          setSubmitError(null); // 切换目录时清除旧的提交报错
          void runProbeNow(result.currentPath); // 立即触发 Git 探测
        } // 结束联动同步
      } catch (err) { // 目录浏览本身抛错时内联展示，不导致弹窗崩溃
        if (
          !shouldCommitBrowseResponse({ // catch 恢复点同样校验挂载态、可见态与最新 browseOpId
            mounted: mountedRef.current, // 组件当前挂载状态
            visible: visibleRef.current, // 弹窗当前可见状态
            opId, // 本次请求序号
            latestBrowseOpId: browseOpIdRef.current, // 当前最新浏览序号
          })
        ) { // 过期异常丢弃
          return; // 过期异常丢弃
        } // 结束竞态守卫
        const msg = err instanceof Error ? err.message : String(err ?? "读取目录失败"); // 提取异常文案
        setBrowseRpcError(msg); // 内联展示浏览错误
        setBrowseLoading(false); // 结束加载态
      } // 结束异常处理
    },
    [browseDirectory, runProbeNow], // 依赖浏览 RPC 与探测回调
  ); // 结束目录加载回调

  useEffect(() => { // 监听弹窗打开/关闭与 hostId 变化：打开时拉取主目录，关闭时作废全部异步任务并重置状态
    if (!visible) { // 弹窗关闭时清理所有进行中任务与表单缓存
      browseOpIdRef.current += 1; // 作废未完成目录浏览
      userEditedPathRef.current = false; // 弹窗关闭时复位手动编辑标记，避免残留至下次打开（TC-MRW001-19）
      pathInputFocusedRef.current = false; // 改动原因：弹窗关闭时复位聚焦态标记（F3 TC-MRW001-19）；业务背景：避免跨弹窗周期残留聚焦态；影响范围：AddProjectModal
      probeOpIdRef.current += 1; // 作废未完成 Git 探测
      submitOpIdRef.current += 1; // 作废未完成项目注册
      clearTimers(); // 清理防抖定时器
      currentBrowsePathRef.current = undefined; // 重置当前浏览路径记录
      setPathInput(""); // 重置顶部路径输入框
      setFilterQuery(""); // 重置目录过滤词
      setBrowseResult(null); // 清空目录列表快照
      setBrowseLoading(false); // 复位目录加载态
      setBrowseRpcError(null); // 清空浏览错误
      setProbeResult(null); // 清空探测快照
      setProbedInputPath(null); // P1-3：清空探测对应路径键
      setProbing(false); // 复位探测加载态
      setSubmitting(false); // 复位提交加载态
      setSubmitError(null); // 清空提交错误
      return; // 结束关闭重置
    } // 结束关闭分支

    userEditedPathRef.current = false; // 弹窗重新打开或切换主机时复位手动编辑标记，允许初始默认浏览回填（TC-MRW001-19）
    invalidateProbeState(); // P1-3：重开弹窗或切换主机时同步递增 probeOpId 并清空旧探测态防残留确认
    submitOpIdRef.current += 1; // P1-3：同步递增 submitOpId 作废旧周期的迟到注册回包
    setSubmitting(false); // 复位提交中状态
    setFilterQuery(""); // 每次打开或切换主机时清空子目录筛选
    setSubmitError(null); // 清除旧提交报错
    void loadDirectory({ syncPathAndProbe: true, isInitialDefaultBrowse: true }); // 进入目标主机默认主目录并探测（标注为初始默认浏览防竞态覆盖）
  }, [clearTimers, hostId, invalidateProbeState, loadDirectory, visible]); // 依赖可见性与目标主机 ID

  const handlePathChange = useCallback( // 处理顶部路径输入框文本变化：保留用户输入、作废挂起默认浏览并触发 250ms 防抖探测
    (nextText: string) => { // 接收最新输入文本
      if (submitting) return; // P1-3：注册等待期间严格锁定路径输入，防 A 回包关闭正在编辑的 B
      userEditedPathRef.current = true; // 标记用户已手动编辑路径，禁止晚到的默认目录回包覆写输入框或触发主目录探测（TC-MRW001-19）
      browseOpIdRef.current += 1; // 递增浏览序号立即作废挂起的默认目录浏览回包（async-ui-stale-write-guard）
      setBrowseLoading(false); // 取消挂起浏览后同步复位加载态，避免界面转圈残留
      setPathInput(nextText); // 同步受控输入值
      setSubmitError(null); // 用户修改路径后清除旧的提交报错
      scheduleProbe(nextText); // 同步清空旧探测态并触发 250ms 防抖 Git 探测
    },
    [scheduleProbe, submitting], // 依赖防抖探测与提交锁
  ); // 结束路径输入处理

  const handleLocatePath = useCallback(() => { // 点击「定位」或按回车：用当前路径刷新目录浏览并立即探测（不额外等待防抖）
    if (submitting) return; // P1-3：注册等待期间禁止重新定位路径
    userEditedPathRef.current = false; // 用户显式点击「定位」时复位手动编辑标记（TC-MRW001-19）
    const trimmed = pathInput.trim(); // 裁剪路径
    setSubmitError(null); // 清除旧提交报错
    setFilterQuery(""); // 定位新目录时清空子目录过滤词
    invalidateProbeState(); // P1-3：定位触发前先同步清空旧探测结果与递增 probeOpId
    if (!trimmed) { // 空路径回到默认主目录
      void loadDirectory({ syncPathAndProbe: true, isInitialDefaultBrowse: false }); // 显式定位至主目录
      return; // 提前返回
    } // 结束空路径回退
    void runProbeNow(trimmed); // 立即执行 Git 探测（支持含 ~ 路径及子目录）
    void loadDirectory({ path: trimmed, syncPathAndProbe: false, isInitialDefaultBrowse: false }); // 同步刷新下方目录浏览，不覆盖用户原输入文本（如保留 ~ 写法或错误路径便于修正）
  }, [invalidateProbeState, loadDirectory, pathInput, runProbeNow, submitting]); // 依赖浏览、探测与提交锁

  const handleFilterChange = useCallback( // 处理子目录过滤框变化：防抖请求服务端过滤，确保大目录截断场景也能搜到后半段目录
    (nextQuery: string) => { // 接收最新过滤词
      if (submitting) return; // P1-3：注册等待期间锁定目录过滤
      setFilterQuery(nextQuery); // 更新过滤输入框
      if (filterTimerRef.current !== null) { // 取消上一轮未触发过滤定时器
        clearTimeout(filterTimerRef.current); // 清除旧定时器
        filterTimerRef.current = null; // 复位句柄
      } // 结束清理
      filterTimerRef.current = setTimeout(() => { // 防抖 180ms 发起目录过滤查询
        filterTimerRef.current = null; // 清空句柄
        void loadDirectory({ // 基于当前已浏览目录路径过滤子目录
          path: currentBrowsePathRef.current, // 保持停留在当前目录
          query: nextQuery, // 透传过滤关键词
          syncPathAndProbe: false, // 仅筛选列表，不改动顶部输入路径
        }); // 结束调用
      }, FILTER_DEBOUNCE_MS); // 180ms 防抖间隔
    },
    [loadDirectory, submitting], // 依赖目录加载函数与提交锁
  ); // 结束目录过滤处理

  const handleNavigateToDirectory = useCallback( // 点击快捷根目录、上级目录、列表项或「切换到根目录浏览」时的统一跳转动作
    (targetPath: string) => { // 接收目标目录路径
      if (submitting) return; // P1-3：注册等待期间锁定快捷根/上级/子目录导航
      userEditedPathRef.current = false; // 显式点击快捷根、子目录或上级目录跳转时复位手动编辑标记（TC-MRW001-19）
      if (filterTimerRef.current !== null) { // 切换目录前清理旧目录的过滤定时器防串目录
        clearTimeout(filterTimerRef.current); // 清除定时器
        filterTimerRef.current = null; // 复位句柄
      } // 结束清理
      invalidateProbeState(); // P1-3：点击目录跳转后立即作废旧探测并禁用确认，杜绝 browse 等待间隙用旧仓库 A 确认态提交路径 B
      setFilterQuery(""); // 切换目录后清空过滤词
      setPathInput(targetPath); // 同步顶部路径框为目标路径
      setSubmitError(null); // 清除旧提交报错
      void loadDirectory({ path: targetPath, syncPathAndProbe: true, isInitialDefaultBrowse: false }); // 刷新目录列表并立即探测目标目录
    },
    [invalidateProbeState, loadDirectory, submitting], // 依赖作废、目录加载与提交锁
  ); // 结束目录跳转处理

  const probeActionState = useMemo( // 计算当前探测状态条文案、色调与确认按钮是否可点
    () =>
      evaluateProbeActionState(probeResult, { // 调用纯函数统一判定准入
        probing, // 探测中状态
        submitting, // 提交中状态
        inputPath: pathInput, // 当前路径输入
        probedInputPath, // P1-3：核对探测对应输入键与当前路径输入一致才允许提交
      }),
    [pathInput, probeResult, probedInputPath, probing, submitting], // 依赖探测结果、路径键与交互态
  ); // 结束状态计算

  const handleConfirmRegister = useCallback(async () => { // 点击主确认按钮提交注册，失败时保持弹窗打开与原路径保留
    if (!probeActionState.canSubmit || !probeResult) return; // 未通过探测准入或正在提交时直接忽略
    const opId = ++submitOpIdRef.current; // 分配本次提交序号防关闭后回包误回调
    setSubmitting(true); // 进入提交中态
    setSubmitError(null); // 清除上一次提交报错

    const outcome = await executeRegisterProjectAction({ // 复用纯异步编排函数执行注册并计算失败/成功迁移态
      state: { // 传入当前弹窗提交状态
        open: true, // 弹窗打开中
        pathInput, // 保留用户当前输入路径
        submitting: false, // 交由编排函数推进提交
        submitError: null, // 清空旧报错
        lastAdded: null, // 尚未完成
      }, // 结束状态输入
      probe: probeResult, // 透传当前探测结果
      probedInputPath, // P1-3：提交前复核探测路径与当前输入一致
      isActive: () => mountedRef.current && visibleRef.current && opId === submitOpIdRef.current, // P1-3：await 恢复后双重守卫弹窗可见态与提交序号
      registerFn: (input) => registerProject(input), // 委托真实 registerProjectRpc
    }); // 结束注册执行

    if (outcome.stale || !mountedRef.current || !visibleRef.current || opId !== submitOpIdRef.current) { // await 恢复后校验 operationId 与弹窗可见态防 stale write
      return; // 若弹窗已被取消关闭或被新一轮提交覆盖，静默丢弃结果
    } // 结束竞态守卫

    if (!outcome.ok || !outcome.result) { // 失败或超时：弹窗保持打开、保留原路径输入、展示内联错误允许原地重试（TC-MRW001-24）
      setSubmitting(false); // 恢复提交按钮可点
      setSubmitError(outcome.nextState.submitError ?? "注册项目失败，请重试"); // 内联展示错误
      return; // 不关闭弹窗
    } // 结束失败分支

    setSubmitting(false); // 结束提交加载态
    setSubmitError(null); // 清除错误
    if (outcome.result.alreadyRegistered) { // 已注册幂等命中时给出友好轻提示
      toast.show(`项目「${outcome.result.displayName}」已注册，已直接选中`, { variant: "info" }); // 展示幂等提示
    } else if (outcome.result.resolvedFromSubdirectory) { // 由子目录切根注册成功时明确提示仓根名
      toast.show(`已按仓库根目录注册并选中「${outcome.result.displayName}」`, { variant: "success" }); // 展示切根成功提示
    } else { // 常规新项目注册成功提示
      toast.show(`已添加并选中项目「${outcome.result.displayName}」`, { variant: "success" }); // 展示常规成功提示
    } // 结束成功提示分支
    onProjectAdded(outcome.result); // 回调父级自动勾选新项目
    onClose(); // 成功后关闭弹窗
  }, [onClose, onProjectAdded, pathInput, probeActionState.canSubmit, probeResult, probedInputPath, registerProject, toast]); // 结束提交回调

  const quickRoots = browseResult?.quickRoots ?? []; // 读取服务端动态探测的常用根目录快捷列表
  const entries = browseResult?.entries ?? []; // 读取当前目录子目录条目列表
  const parentPath = browseResult?.parentPath ?? null; // 读取上级目录路径（卷根时为 null）
  const browseInlineError = browseRpcError ?? browseResult?.message ?? null; // 汇总目录浏览阶段的可恢复错误提示

  const statusBorderColor = // 根据探测语义态映射状态卡片边框色
    probeActionState.tone === "error"
      ? colors.statusDanger // 非法路径红色边框
      : probeActionState.tone === "subdirectory"
        ? colors.statusWarning // 子目录切根橙黄色边框
        : probeActionState.tone === "valid"
          ? colors.statusSuccess // 合法 Git 仓绿色边框
          : colors.border; // 空闲或探测中常规边框

  const statusAccentColor = // 根据探测语义态映射状态卡片图标与标题色
    probeActionState.tone === "error"
      ? colors.statusDanger // 错误红
      : probeActionState.tone === "subdirectory"
        ? colors.statusWarning // 警告黄
        : probeActionState.tone === "valid"
          ? colors.statusSuccess // 成功绿
          : colors.foregroundMuted; // 中性灰

  return ( // 渲染 Paseo 标准 Modal 容器
    <Modal
      open={visible} // 绑定弹窗开关状态
      onOpenChange={(nextOpen) => { // 仅当用户主动关闭时触发 onClose
        if (!nextOpen) onClose(); // 透传关闭回调
      }}
      title="新增本地 Git 项目" // 弹窗标题
      // 严格使用 Paseo 0.18.1 Lucide 白名单 PascalCase 图标名（client-icons.test.ts）
      icon={<Icon name="FolderPlus" size={16} color={colors.foreground} />} // 标题图标
    >
      <Modal.Content>
        <View style={styles.stack}>
          {/* 1. 顶部路径粘贴/输入区（支持含 ~ 路径，回车或点「定位」立即刷新浏览并探测） */}
          <View style={styles.section}>
            <Text style={[styles.sectionLabel, { color: colors.foreground }]}>
              本地仓库路径（支持直接粘贴或输入含 ~ 路径）
            </Text>
            <View style={styles.pathInputRow}>
              <TextInput
                value={pathInput} // 受控路径值，失败时完整保留
                onChangeText={handlePathChange} // 触发 250ms 防抖探测
                onFocus={() => { pathInputFocusedRef.current = true; }} // 改动原因：记录路径框获焦阻止初始默认浏览回包打断输入（F3 TC-MRW001-19）；业务背景：消除聚焦粘贴与默认主目录回填竞态；影响范围：AddProjectModal
                onBlur={() => { pathInputFocusedRef.current = false; }} // 改动原因：失焦后复位路径框聚焦态标记（F3 TC-MRW001-19）；业务背景：恢复正常目录跳转同步；影响范围：AddProjectModal
                onSubmitEditing={handleLocatePath} // 按回车立即定位浏览并探测
                editable={!submitting} // P1-3：注册等待期间禁用路径编辑，防止修改为新路径被旧回包关闭弹窗
                placeholder="例如：~/projects/my-service 或 /abs/path/to/repo" // 路径格式示例提示
                placeholderTextColor={colors.foregroundMuted} // 占位符颜色
                autoCapitalize="none" // 路径禁止自动大写
                autoCorrect={false} // 路径禁止拼写纠错
                accessibilityLabel="本地仓库路径" // 供 E2E 与无障碍定位
                style={[
                  styles.pathInput, // 弹性撑满路径输入栏
                  {
                    borderColor: probeActionState.tone === "error" ? colors.statusDanger : colors.border, // 探测报错时高亮红框
                    backgroundColor: colors.surface0, // 输入框底色
                    color: colors.foreground, // 文字颜色
                    opacity: submitting ? 0.6 : 1, // P1-3：注册等待期间视觉弱化路径框
                  },
                ]}
              />
              <Pressable
                onPress={handleLocatePath} // 立即定位刷新目录并探测
                disabled={submitting} // P1-3：注册等待期间禁用定位按钮
                accessibilityRole="button" // 无障碍角色
                accessibilityLabel="定位路径" // 无障碍名称
                style={[
                  styles.locateBtn, // 定位按钮布局
                  { borderColor: colors.border, backgroundColor: colors.surface2, opacity: submitting ? 0.5 : 1 }, // 次级按钮底色与禁用弱化
                ]}
              >
                <Icon name="RefreshCw" size={13} color={colors.foreground} />
                <Text style={[styles.locateBtnText, { color: colors.foreground }]}>定位</Text>
              </Pressable>
            </View>
          </View>

          {/* 2. 常用根目录快捷 Chip（quickRoots） */}
          {quickRoots.length > 0 ? ( // 存在可用快捷根时渲染快捷跳转区
            <View style={styles.section}>
              <Text style={[styles.miniLabel, { color: colors.foregroundMuted }]}>常用根目录</Text>
              <View style={styles.chipWrap}>
                {quickRoots.map((root) => { // 遍历最多 8 个去重常用根目录
                  const isActive = browseResult?.currentPath === root.path; // 高亮当前所在快捷根
                  return ( // 渲染单个快捷根 Chip
                    <Pressable
                      key={root.path} // 规范绝对路径作为唯一键
                      onPress={() => handleNavigateToDirectory(root.path)} // 点击跳转该根目录
                      disabled={submitting} // P1-3：注册等待期间禁用快捷根目录跳转
                      accessibilityRole="button" // 按钮角色
                      accessibilityLabel={`快捷目录 ${root.label}`} // 无障碍名称
                      style={[
                        styles.chip, // 紧凑 Chip 样式
                        {
                          borderColor: isActive ? colors.accent : colors.border, // 激活态强调边框
                          backgroundColor: isActive ? colors.surface2 : colors.surface1, // 激活态高亮底色
                          opacity: submitting ? 0.5 : 1, // P1-3：提交中弱化不可点击态
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.chipText, // Chip 文本样式
                          { color: isActive ? colors.accent : colors.foreground }, // 激活态文字色
                        ]}
                        numberOfLines={1} // 单行截断防挤压
                      >
                        {root.label}
                      </Text>
                    </Pressable>
                  ); // 结束单个 Chip 渲染
                })}
              </View>
            </View>
          ) : null}

          {/* 3. 目录浏览区：上级（..）导航 + 子目录名称过滤 + 带 Git 徽标列表 + 截断/内联错误提示 */}
          <View
            style={[
              styles.browserBox, // 目录浏览容器边框与圆角
              { borderColor: colors.border, backgroundColor: colors.surface1 }, // 主题表面色
            ]}
          >
            <View style={styles.browserToolbar}>
              <Pressable
                onPress={() => { // 点击返回上级目录
                  if (parentPath) handleNavigateToDirectory(parentPath); // 仅存在上级目录时跳转
                }}
                disabled={!parentPath || browseLoading || submitting} // P1-3：卷根、加载中或注册等待期间禁用返回上级
                accessibilityRole="button" // 按钮角色
                accessibilityLabel="返回上级目录" // 无障碍名称
                style={[
                  styles.parentBtn, // 上级按钮样式
                  {
                    borderColor: colors.border, // 常规边框
                    backgroundColor: !parentPath || submitting ? colors.surface0 : colors.surface2, // 禁用态变暗
                    opacity: !parentPath || submitting ? 0.5 : 1, // 视觉弱化不可点态
                  },
                ]}
              >
                <Text style={[styles.parentBtnText, { color: colors.foreground }]}>.. 上级</Text>
              </Pressable>

              <View
                style={[
                  styles.filterInputWrap, // 子目录过滤输入框容器
                  { borderColor: colors.border, backgroundColor: colors.surface0 }, // 输入底色
                ]}
              >
                <Icon name="Search" size={13} color={colors.foregroundMuted} />
                <TextInput
                  value={filterQuery} // 受控过滤词
                  onChangeText={handleFilterChange} // 防抖请求目录过滤
                  editable={!submitting} // P1-3：注册等待期间禁用子目录过滤输入
                  placeholder="过滤当前目录子文件夹..." // 过滤提示
                  placeholderTextColor={colors.foregroundMuted} // 占位色
                  autoCapitalize="none" // 禁止自动大写
                  autoCorrect={false} // 禁止拼写纠错
                  accessibilityLabel="过滤子目录" // 无障碍名称
                  style={[styles.filterInput, { color: colors.foreground }]} // 文本色
                />
                {filterQuery && !submitting ? ( // 有过滤词且未注册等待时提供一键清空按钮
                  <Pressable
                    onPress={() => handleFilterChange("")} // 清空过滤词并恢复完整目录
                    hitSlop={6} // 扩大点击热区
                    accessibilityRole="button" // 按钮角色
                    accessibilityLabel="清空目录过滤" // 无障碍名称
                  >
                    <Icon name="X" size={13} color={colors.foregroundMuted} />
                  </Pressable>
                ) : null}
              </View>
            </View>

            {browseResult?.currentPath ? ( // 展示当前浏览的规范目录路径
              <Text style={[styles.currentPathText, { color: colors.foregroundMuted }]} numberOfLines={1}>
                当前目录：{browseResult.currentPath}
              </Text>
            ) : null}

            {browseInlineError ? ( // 目录浏览可恢复错误内联展示，不崩溃且允许继续操作顶部路径/快捷根
              <View
                style={[
                  styles.inlineNotice, // 内联错误条样式
                  { borderColor: colors.statusDanger, backgroundColor: colors.surface0 }, // 错误红框
                ]}
              >
                <Icon name="AlertCircle" size={14} color={colors.statusDanger} />
                <Text style={[styles.noticeText, { color: colors.statusDanger }]}>{browseInlineError}</Text>
              </View>
            ) : null}

            {browseResult?.truncated ? ( // 超 200 条子目录截断提示，引导用户用关键词筛选
              <View
                style={[
                  styles.inlineNotice, // 截断警示条
                  { borderColor: colors.statusWarning, backgroundColor: colors.surface0 }, // 警告边框
                ]}
              >
                <Icon name="AlertTriangle" size={14} color={colors.statusWarning} />
                <Text style={[styles.noticeText, { color: colors.foregroundMuted }]}>
                  目录条目过多，仅显示前 {entries.length} 个子目录；请输入上方过滤词精确查找。
                </Text>
              </View>
            ) : null}

            <ScrollView style={styles.entryList} contentContainerStyle={styles.entryListContent} nestedScrollEnabled>
              {browseLoading ? ( // 加载中提示
                <Text style={[styles.emptyHint, { color: colors.foregroundMuted }]}>正在读取目录列表...</Text>
              ) : entries.length === 0 ? ( // 无子目录空态
                <Text style={[styles.emptyHint, { color: colors.foregroundMuted }]}>
                  {filterQuery.trim() ? "当前目录下未找到匹配的子目录。" : "当前目录下暂无可见子目录。"}
                </Text>
              ) : (
                entries.map((entry) => { // 渲染全部子目录条目并标出 Git 仓库徽标
                  const isCurrentTarget = pathInput.trim() === entry.path; // 标出当前选中项
                  return ( // 单条子目录可点击行
                    <Pressable
                      key={entry.path} // 绝对路径作为唯一键
                      onPress={() => handleNavigateToDirectory(entry.path)} // 点击进入该目录并立即探测
                      disabled={submitting} // P1-3：注册等待期间禁用子目录点击切换
                      accessibilityRole="button" // 按钮角色
                      accessibilityLabel={`${entry.name}${entry.isGitRepo ? " Git 仓库" : ""}`} // 含 Git 标记的无障碍名称
                      style={[
                        styles.entryRow, // 行样式
                        {
                          borderColor: isCurrentTarget ? colors.accent : colors.border, // 选中高亮边框
                          backgroundColor: isCurrentTarget ? colors.surface2 : colors.surface0, // 选中高亮背景
                          opacity: submitting ? 0.55 : 1, // P1-3：提交中弱化不可点击态
                        },
                      ]}
                    >
                      <Icon
                        name={entry.isGitRepo ? "FolderGit2" : "ChevronRight"} // Git 仓显示 FolderGit2，普通目录显示 ChevronRight（均在白名单中）
                        size={14} // 图标尺寸
                        color={entry.isGitRepo ? colors.statusSuccess : colors.foregroundMuted} // Git 仓绿标区分
                      />
                      <Text style={[styles.entryName, { color: colors.foreground }]} numberOfLines={1}>
                        {entry.name}
                      </Text>
                      {entry.isGitRepo ? ( // Git 仓显式展示「Git」徽标
                        <View
                          style={[
                            styles.gitBadge, // 徽标样式
                            { borderColor: colors.statusSuccess, backgroundColor: colors.surface1 }, // 绿色边框徽标
                          ]}
                        >
                          <Text style={[styles.gitBadgeText, { color: colors.statusSuccess }]}>Git</Text>
                        </View>
                      ) : null}
                    </Pressable>
                  ); // 结束目录项渲染
                })
              )}
            </ScrollView>
          </View>

          {/* 4. 250ms 防抖 Git 探测实时状态条（合法仓根 / Git 子目录一键切根 / 非法路径阻断） */}
          <View
            style={[
              styles.probeCard, // 探测状态卡片
              { borderColor: statusBorderColor, backgroundColor: colors.surface1 }, // 动态语义边框色
            ]}
          >
            <View style={styles.probeHeader}>
              <Icon
                name={
                  probeActionState.tone === "error"
                    ? "AlertCircle" // 非法路径错误图标
                    : probeActionState.tone === "subdirectory"
                      ? "AlertTriangle" // 子目录提示图标
                      : probeActionState.tone === "valid"
                        ? "CheckCircle2" // 合法 Git 仓成功图标
                        : "FolderGit2" // 空闲/探测中仓库图标
                }
                size={15} // 图标尺寸
                color={statusAccentColor} // 动态语义色
              />
              <Text
                style={[
                  styles.probeText, // 探测状态文字
                  {
                    color:
                      probeActionState.tone === "error"
                        ? colors.statusDanger // 错误态红字
                        : colors.foreground, // 其余态主文字色
                  },
                ]}
              >
                {probeActionState.errorText ?? probeActionState.helperText}
              </Text>
            </View>

            {probeActionState.isSubdirectory && probeResult?.gitRoot ? ( // 子目录态提供一键切到仓库根目录浏览按钮
              <View style={styles.subdirActions}>
                <Pressable
                  onPress={() => handleNavigateToDirectory(probeResult.gitRoot!)} // 一键跳转浏览真实 Git 根目录
                  disabled={submitting} // P1-3：注册等待期间禁用切根导航
                  accessibilityRole="button" // 按钮角色
                  accessibilityLabel="切换到根目录浏览" // 无障碍名称
                  style={[
                    styles.switchRootBtn, // 切根按钮样式
                    { borderColor: colors.statusWarning, backgroundColor: colors.surface0, opacity: submitting ? 0.5 : 1 }, // 警告强调色与禁用弱化
                  ]}
                >
                  <Text style={[styles.switchRootBtnText, { color: colors.statusWarning }]}>
                    切换到根目录浏览
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>

          {/* 5. 提交失败或超时的内联错误区（弹窗保持打开、保留原输入路径支持直接重试） */}
          {submitError ? ( // 仅提交失败时展示内联错误框
            <View
              style={[
                styles.inlineNotice, // 错误框样式
                { borderColor: colors.statusDanger, backgroundColor: colors.surface1 }, // 红色边框
              ]}
            >
              <Icon name="AlertCircle" size={14} color={colors.statusDanger} />
              <Text style={[styles.noticeText, { color: colors.statusDanger }]}>
                添加失败：{submitError}
              </Text>
            </View>
          ) : null}

          {/* 6. 底部操作栏：取消 + 确认（添加并选中 / 直接选中） */}
          <View style={styles.footer}>
            <Pressable
              onPress={onClose} // 关闭弹窗
              disabled={submitting} // 提交进行中禁点取消防半途失联
              accessibilityRole="button" // 按钮角色
              accessibilityLabel="取消新增项目" // 无障碍名称
              style={[
                styles.footerBtn, // 按钮样式
                { borderColor: colors.border, backgroundColor: colors.surface1 }, // 次级按钮样式
              ]}
            >
              <Text style={[styles.footerBtnText, { color: colors.foreground }]}>取消</Text>
            </Pressable>
            <Pressable
              onPress={() => { // 点击主确认按钮发起项目注册
                void handleConfirmRegister(); // 调用带竞态守卫的注册提交
              }}
              disabled={!probeActionState.canSubmit} // 探测未通过或提交中严格禁用
              accessibilityRole="button" // 按钮角色
              accessibilityLabel={probeActionState.confirmLabel} // 动态无障碍名称（添加并选中 / 直接选中）
              style={[
                styles.footerBtn, // 主按钮样式
                {
                  borderColor: probeActionState.canSubmit ? colors.accent : colors.border, // 可提交高亮边框
                  backgroundColor: probeActionState.canSubmit ? colors.accent : colors.surface2, // 可提交强调底色
                },
              ]}
            >
              <Text
                style={[
                  styles.footerBtnText, // 按钮文字
                  {
                    color: probeActionState.canSubmit
                      ? colors.accentForeground // 激活前景色
                      : colors.foregroundMuted, // 禁用文字色
                  },
                ]}
              >
                {probeActionState.confirmLabel}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  ); // 结束 JSX 返回
} // 结束 AddProjectModal 组件

const styles = StyleSheet.create({ // 定义 AddProjectModal 紧凑响应式样式表
  stack: { // 主垂直布局容器
    gap: 12, // 区块间距
  },
  section: { // 分区容器
    gap: 6, // 标题与控件间距
  },
  sectionLabel: { // 主标签文字
    fontSize: 13, // 字号
    fontWeight: "600", // 半粗体
  },
  miniLabel: { // 辅助小标题
    fontSize: 11, // 字号
    fontWeight: "500", // 中等字重
  },
  pathInputRow: { // 顶部路径输入框与定位按钮水平排布
    flexDirection: "row", // 水平排布
    alignItems: "center", // 垂直居中
    gap: 8, // 控件间距
  },
  pathInput: { // 顶部路径输入框
    flex: 1, // 占据剩余宽度
    minWidth: 0, // 允许窄屏收缩不溢出
    borderWidth: 1, // 边框宽度
    borderRadius: 6, // 圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 7, // 上下内边距
    fontSize: 13, // 字号
  },
  locateBtn: { // 定位按钮
    flexDirection: "row", // 图标+文字横排
    alignItems: "center", // 垂直居中
    gap: 4, // 图标文字间距
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 7, // 上下内边距
  },
  locateBtnText: { // 定位按钮文案
    fontSize: 12, // 字号
    fontWeight: "600", // 半粗体
  },
  chipWrap: { // 常用根目录快捷 Chip 换行容器
    flexDirection: "row", // 横向排布
    flexWrap: "wrap", // 自动换行适配窄屏
    gap: 6, // Chip 间距
  },
  chip: { // 单个快捷根目录 Chip
    borderWidth: 1, // 边框
    borderRadius: 999, // 胶囊圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 4, // 上下内边距
    maxWidth: 180, // 防止超长路径名占满整行
  },
  chipText: { // Chip 文案
    fontSize: 12, // 字号
    fontWeight: "500", // 中等字重
  },
  browserBox: { // 目录浏览器外框
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    padding: 10, // 内边距
    gap: 8, // 内部间距
  },
  browserToolbar: { // 目录导航与过滤工具栏
    flexDirection: "row", // 水平排布
    alignItems: "center", // 垂直居中
    gap: 8, // 间距
  },
  parentBtn: { // 上级目录按钮
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 9, // 左右内边距
    paddingVertical: 6, // 上下内边距
  },
  parentBtnText: { // 上级目录文字
    fontSize: 12, // 字号
    fontWeight: "600", // 半粗体
  },
  filterInputWrap: { // 子目录过滤输入框外框
    flex: 1, // 占满剩余空间
    minWidth: 0, // 防止窄屏溢出
    flexDirection: "row", // 搜索图标+输入框+清空按钮横排
    alignItems: "center", // 垂直居中
    gap: 6, // 内部间距
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 8, // 左右内边距
    paddingVertical: 5, // 上下内边距
  },
  filterInput: { // 子目录过滤原生输入框
    flex: 1, // 占满可用宽度
    minWidth: 0, // 允许收缩
    fontSize: 12, // 字号
    padding: 0, // 清除默认内边距与容器对齐
  },
  currentPathText: { // 当前浏览目录路径展示文本
    fontSize: 11, // 小字号
  },
  entryList: { // 子目录滚动区域（固定上限高度避免 Modal 过长）
    maxHeight: 210, // 最多约 6 行高度可滚
  },
  entryListContent: { // 滚动列表内容间距
    gap: 6, // 行间距
  },
  entryRow: { // 单条子目录行
    flexDirection: "row", // 图标+目录名+徽标横排
    alignItems: "center", // 垂直居中
    gap: 8, // 内部间距
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 7, // 上下内边距
  },
  entryName: { // 子目录名称文本
    flex: 1, // 占满中间宽度
    minWidth: 0, // 允许省略截断
    fontSize: 13, // 字号
  },
  gitBadge: { // Git 仓小徽标
    borderWidth: 1, // 边框
    borderRadius: 4, // 圆角
    paddingHorizontal: 6, // 左右内边距
    paddingVertical: 1, // 上下内边距
  },
  gitBadgeText: { // Git 徽标文案
    fontSize: 11, // 字号
    fontWeight: "600", // 半粗体
  },
  emptyHint: { // 空目录或加载中提示
    fontSize: 12, // 字号
    paddingVertical: 12, // 上下留白
    textAlign: "center", // 居中显示
  },
  probeCard: { // 探测状态条容器
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    padding: 10, // 内边距
    gap: 8, // 内部间距
  },
  probeHeader: { // 探测图标与文案横排
    flexDirection: "row", // 横排
    alignItems: "flex-start", // 多行时顶部对齐
    gap: 8, // 间距
  },
  probeText: { // 探测说明文案
    flex: 1, // 占满剩余宽度支持折行
    fontSize: 12, // 字号
    lineHeight: 18, // 行高
  },
  subdirActions: { // 子目录切根快捷按钮行
    flexDirection: "row", // 横排
    justifyContent: "flex-start", // 靠左对齐
  },
  switchRootBtn: { // 一键切换到仓库根目录按钮
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 5, // 上下内边距
  },
  switchRootBtnText: { // 切根按钮文案
    fontSize: 12, // 字号
    fontWeight: "600", // 半粗体
  },
  inlineNotice: { // 通用内联错误或截断提醒条
    flexDirection: "row", // 图标+文案横排
    alignItems: "flex-start", // 多行顶部对齐
    gap: 6, // 间距
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 8, // 左右内边距
    paddingVertical: 6, // 上下内边距
  },
  noticeText: { // 提醒条文字
    flex: 1, // 自动换行
    fontSize: 12, // 字号
    lineHeight: 17, // 行高
  },
  footer: { // 底部操作按钮行
    flexDirection: "row", // 横排
    justifyContent: "flex-end", // 靠右对齐
    gap: 8, // 按钮间距
    paddingTop: 4, // 顶部间距
  },
  footerBtn: { // 底部按钮样式
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 14, // 左右内边距
    paddingVertical: 8, // 上下内边距
  },
  footerBtnText: { // 底部按钮文案
    fontSize: 13, // 字号
    fontWeight: "600", // 半粗体
  },
}); // 结束样式表定义
