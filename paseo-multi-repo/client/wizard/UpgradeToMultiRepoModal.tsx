import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、引用与副作用钩子
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native"; // 引入 React Native 基础原语组件
import { useQueryClient } from "@tanstack/react-query"; // 引入 QueryClient 用于升级成功后失效多仓列表查询
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题色板类型
import { useProjects, useRpc } from "@getpaseo/plugin/client"; // 引入项目列表订阅与插件 RPC 调用钩子
import { Icon, Loading, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 标准弹窗与图标组件
import {
  listBranchesRpc, // 引入分支查询 RPC 用于自动补齐追加仓默认基准分支
  preUpgradeCheckRpc, // 引入单仓升级只读权威预检 RPC（CONTRACT-MRS001-07）
  retryUpgradeHandoffRpc, // 引入升级 Handoff 幂等重试 RPC（CONTRACT-MRS001-05）
  upgradeToMultiRepoRpc, // 引入单仓升级多仓提交 RPC（CONTRACT-MRS001-05）
} from "../../shared/rpc"; // 引入共享 RPC 契约
import {
  SafeSlugSchema, // 引入 slug 合法性校验用于触发动态预检刷新
  type UpgradeToMultiRepoOutput, // 引入升级出参类型
} from "../../shared/schema"; // 引入共享 Schema
import { MULTI_REPO_WORKSPACES_QUERY_KEY } from "../changes/diff-model"; // 引入共享多仓列表缓存键
import { basenameOfPath, resolveDefaultBranchName, slugifyTitle, suggestUniqueAlias } from "./repo-utils"; // 引入路径名、默认分支、slug 与别名推导纯函数
import {
  adoptSuggestedSourceBranch, // 导入采纳服务端最新建议分支纯函数
  applyPreUpgradeCheckFailure, // 导入预检失败安全回写（带过期令牌拦截）
  applyPreUpgradeCheckSuccess, // 导入预检成功安全回写（带过期令牌拦截）
  beginPreUpgradeCheck, // 导入发起预检并签发递增代际令牌纯函数
  beginRetryUpgradeHandoff, // 导入进入重试移交态纯函数
  beginUpgradeSubmit, // 导入进入提交中态纯函数
  buildDirtyWorkspaceBlockingMessage, // 导入脏仓阻断文案构造函数（引导提交或 git stash，禁 git add）
  buildRetryUpgradeHandoffPayload, // 导入严格源绑定重试载荷构造函数
  createInitialUpgradeModalState, // 导入弹窗初始状态工厂
  evaluateUpgradeSubmission, // 导入升级提交资格与载荷评估纯函数
  executeGuardedRetryHandoff, // 改动原因：MRS-001 F2 P1-07 导入带代次守卫的重试移交执行器；业务背景：拦截过期重试回包触发关窗与导航；影响范围：UpgradeToMultiRepoModal.tsx
  executeGuardedUpgradeSubmit, // 改动原因：MRS-001 F2 P1-07 导入带代次守卫的升级提交执行器；业务背景：拦截过期升级回包覆写状态或触发导航；影响范围：UpgradeToMultiRepoModal.tsx
  filterUpgradeAdditionalCandidates, // 导入追加服务候选仓去重过滤纯函数
  resetUpgradeModalState, // 导入关闭弹窗重置并失效在途请求纯函数
  setUpgradeHandoffEnabled, // 导入切换 Handoff 开关纯函数
  setUpgradeSelectedAdditionalRepos, // 导入更新已选追加服务列表纯函数
  setUpgradeSelectedSourceAgentId, // 导入切换候选源会话纯函数
  setUpgradeSlugInput, // 导入更新目标 slug 纯函数
  setUpgradeSourceBranchInput, // 导入手工编辑源分支纯函数
  setUpgradeTitleInput, // 导入更新工作区标题纯函数
  type PreUpgradeRequestToken, // 导入预检代际令牌类型
  type UpgradeAdditionalRepoDraft, // 导入追加服务草稿类型
  type UpgradeAsyncSubmitContext, // 改动原因：MRS-001 F2 P1-07 导入提交守卫上下文类型；业务背景：向纯函数传递实时挂载/打开/目标/代次快照；影响范围：UpgradeToMultiRepoModal.tsx
  type UpgradeAsyncSubmitTicket, // 改动原因：MRS-001 F2 P1-07 导入提交代次票据类型；业务背景：绑定单次提交代次与源工作区 ID；影响范围：UpgradeToMultiRepoModal.tsx
  type UpgradeCandidateProject, // 导入候选追加项目类型
  type UpgradeModalState, // 导入弹窗状态机快照类型
} from "./upgrade-to-multi-repo-model"; // 引入升级弹窗纯函数状态机

export interface UpgradeToMultiRepoModalProps { // 导出存量单仓升级弹窗入参契约
  readonly open: boolean; // 弹窗显隐开关
  readonly onOpenChange: (open: boolean) => void; // 弹窗开关变更回调
  readonly sourceWorkspaceId: string; // 待升级的原生单仓工作区 ID
  readonly sourceWorkspaceTitle: string; // 源工作区展示标题（用于预填新多仓标题与默认 slug）
  readonly sourceWorkspaceDirectory: string; // 源工作区物理目录（预检完成前的兜底同源排除路径）
  readonly hostId: string; // 所属 Host ID（用于过滤同机候选项目与构建跳转引用）
  readonly theme: PluginTheme; // 宿主注入主题色板
  readonly onEnterNewWorkspace: (target: {
    readonly workspaceId: string; // 新建多仓工作区 ID
    readonly hostId: string; // 所属 Host ID
    readonly newAgentId?: string; // 若 Handoff 成功则优先跳转新 Lead 会话
  }) => void; // 进入新多仓工作区或新 Handoff 会话的导航回调
  readonly onUpgraded?: (result: UpgradeToMultiRepoOutput) => void; // 升级创建成功后的外层刷新回调
} // 结束 UpgradeToMultiRepoModalProps

/**
 * 改动原因：新增存量原生单仓升级多仓弹窗（MRS-001 Ticket T4-B，覆盖 TC-MRS001-20/21/23）；
 * 业务背景：提供只读权威预检（含过期回包竞态防护）、脏仓阻断、slug 联动刷新建议分支、兄弟服务去重追加、独立 Handoff 候选选择、[SOURCE_HEAD_CHANGED] 刷新再确认以及部分成功保留新多仓重试/直进体验；
 * 影响范围：client/wizard/UpgradeToMultiRepoModal.tsx、MultiRepoSidebar.tsx。
 */
export function UpgradeToMultiRepoModal({ // 导出存量单仓升级弹窗组件
  open, // 弹窗显隐开关
  onOpenChange, // 开关变更回调
  sourceWorkspaceId, // 源工作区 ID
  sourceWorkspaceTitle, // 源工作区标题
  sourceWorkspaceDirectory, // 源工作区目录
  hostId, // 目标 Host ID
  theme, // 宿主主题色板
  onEnterNewWorkspace, // 进入新工作区/会话回调
  onUpgraded, // 升级成功刷新回调
}: UpgradeToMultiRepoModalProps) { // 解构组件入参
  const queryClient = useQueryClient(); // 获取 QueryClient 用于升级后失效多仓元数据缓存
  const toast = useToast(); // 获取宿主 Toast 通知能力
  const preUpgradeCheck = useRpc(preUpgradeCheckRpc); // 绑定只读预检 RPC
  const upgradeToMultiRepo = useRpc(upgradeToMultiRepoRpc); // 绑定单仓升级执行 RPC
  const retryUpgradeHandoff = useRpc(retryUpgradeHandoffRpc); // 绑定 Handoff 幂等重试 RPC
  const listBranches = useRpc(listBranchesRpc); // 绑定分支列表 RPC 用于读取追加仓默认主干

  const [state, setState] = useState<UpgradeModalState>(createInitialUpgradeModalState); // 受控持有纯状态机快照
  const stateRef = useRef<UpgradeModalState>(state); // 镜像最新状态防止异步闭包漂移
  stateRef.current = state; // 每帧同步最新快照
  const activeTokenRef = useRef<PreUpgradeRequestToken | null>(null); // 记录当前有效预检代际令牌
  const lastPrecheckedSlugRef = useRef<string>(""); // 记录上次触发预检的 slug 避免无变化重复请求
  const mountedRef = useRef<boolean>(true); // 改动原因：MRS-001 F2 P1-07 跟踪组件挂载态；业务背景：组件卸载后立即拦截在途升级/重试/预检回包；影响范围：UpgradeToMultiRepoModal.tsx
  const openRef = useRef<boolean>(open); // 改动原因：MRS-001 F2 P1-07 镜像弹窗实时打开态；业务背景：await 恢复点避免陈旧闭包误判弹窗仍打开；影响范围：UpgradeToMultiRepoModal.tsx
  openRef.current = open; // 每帧同步最新弹窗打开态
  const sourceWorkspaceIdRef = useRef<string | null>(sourceWorkspaceId || null); // 改动原因：MRS-001 F2 P1-07 镜像当前源工作区 ID；业务背景：切目标后立即拒绝旧目标回包；影响范围：UpgradeToMultiRepoModal.tsx
  sourceWorkspaceIdRef.current = sourceWorkspaceId || null; // 每帧同步最新源工作区 ID
  const submitEpochRef = useRef<number>(0); // 改动原因：MRS-001 F2 P1-07 维护单调递增提交代次；业务背景：弹窗关闭、卸载或 sourceWorkspaceId 切换时递增失效所有在途提交；影响范围：UpgradeToMultiRepoModal.tsx
  const getSubmitContext = useCallback( // 改动原因：MRS-001 F2 P1-07 构造实时异步提交守卫上下文快照；业务背景：供 executeGuardedUpgradeSubmit 与 executeGuardedRetryHandoff 在 await 恢复点读取；影响范围：UpgradeToMultiRepoModal.tsx
    (): UpgradeAsyncSubmitContext => ({ // 读取全部实时 ref 消除闭包陈旧值
      epoch: submitEpochRef.current, // 当前最新提交代次
      mounted: mountedRef.current, // 当前组件挂载态
      open: openRef.current, // 当前弹窗开关态
      sourceWorkspaceId: sourceWorkspaceIdRef.current, // 当前锁定源工作区 ID
    }),
    [], // 仅读取稳定 ref，无外部依赖
  ); // 结束 getSubmitContext
  const [agentDropdownOpen, setAgentDropdownOpen] = useState(false); // 控制候选活跃会话下拉列表展开态

  useEffect(() => { // 改动原因：MRS-001 F2 P1-07 在组件挂载/卸载边界维护 mountedRef 并递增 submitEpochRef；业务背景：卸载后所有迟到回包一律拦截不执行导航或 setState；影响范围：UpgradeToMultiRepoModal.tsx
    mountedRef.current = true; // 挂载态置 true（兼容 React 严格模式双挂载）
    return () => { // 组件卸载清理
      mountedRef.current = false; // 标记已卸载
      submitEpochRef.current += 1; // 递增提交代次使所有在途升级/重试请求立即失效
    }; // 结束卸载清理
  }, []); // 仅在组件挂载与卸载时执行

  const projectGroups = useProjects({ // 订阅当前 Host 已注册的 Git 项目列表供追加兄弟服务选择
    hosts: [hostId], // 严格限定同 Host 避免跨机路径混选
    where: (project) => project.kind === "git", // 仅允许选择 Git 仓库作为追加服务
    orderBy: ["displayName", "asc"], // 按项目展示名升序排列
    groupBy: (project) =>
      JSON.stringify({
        displayName: project.displayName, // 投影项目展示名
        rootPath: project.rootPath, // 投影物理仓根路径
      }),
  }); // 结束 useProjects 订阅

  const allCandidateProjects = useMemo<UpgradeCandidateProject[]>(() => { // 将投影结果规整为候选项目数组
    const items: UpgradeCandidateProject[] = []; // 初始化候选清单
    for (const group of projectGroups) { // 遍历分组项
      let parsed: { readonly displayName?: string; readonly rootPath?: string }; // 声明反序列化结构
      try { // 防御性解析投影键
        parsed = JSON.parse(group.key) as typeof parsed; // 解析项目名称与根路径
      } catch { // 忽略异常投影
        continue; // 跳过坏项
      } // 结束解析
      const rootPath = parsed.rootPath?.trim() ?? ""; // 提取仓根路径
      if (!rootPath) continue; // 无路径项目不参与追加
      for (const ref of group.items) { // 展开项目引用
        items.push({
          projectId: ref.id, // 记录项目 ID
          repoRoot: rootPath, // 记录物理根路径
          displayName: parsed.displayName?.trim() || basenameOfPath(rootPath) || ref.id, // 优先展示项目名
        }); // 写入候选列表
      } // 结束引用遍历
    } // 结束分组遍历
    return items; // 返回全量候选项目
  }, [projectGroups]); // 仅随项目列表变化重算

  const runPreCheck = useCallback( // 发起升级预检并执行严格过期回包竞态守卫
    async (params: {
      readonly targetWorkspaceId: string; // 目标源工作区 ID
      readonly slug?: string; // 可选 slug 参数
      readonly initialTitle?: string; // 首次打开初始标题
      readonly preserveForm?: boolean; // 是否保留表单草稿
    }) => {
      const trimmedSlug = (params.slug ?? "").trim(); // 规范化预检 slug
      const validSlug = SafeSlugSchema.safeParse(trimmedSlug).success ? trimmedSlug : undefined; // 仅在合法时向服务端透传 slug
      const started = beginPreUpgradeCheck(stateRef.current, {
        sourceWorkspaceId: params.targetWorkspaceId, // 绑定源工作区 ID
        slug: validSlug ?? "", // 绑定代际令牌 slug
        initialTitle: params.initialTitle, // 透传初始标题
        preserveForm: params.preserveForm, // 透传表单保留策略
      }); // 签发递增代际令牌并切入 checking 态
      stateRef.current = started.state; // 同步写入 ref 防同帧并发漂移
      activeTokenRef.current = started.token; // 锁定活跃请求令牌
      lastPrecheckedSlugRef.current = validSlug ?? ""; // 记录已发起预检的 slug
      setState(started.state); // 提交加载态到 UI

      try { // 调用服务端只读权威预检 RPC
        const result = await preUpgradeCheck({
          sourceWorkspaceId: params.targetWorkspaceId, // 源工作区 ID
          ...(validSlug ? { slug: validSlug } : {}), // 合法 slug 存在时透传以动态刷新建议分支
        }); // 等待预检返回
        // await 恢复点守卫：仅当组件仍在挂载态且令牌代际、源工作区 ID 与预检 slug 全部一致时才允许回写
        if (!mountedRef.current) return; // 改动原因：MRS-001 F2 P1-07 卸载后禁止 setState；业务背景：防卸载后回写内存；影响范围：runPreCheck
        setState((prev) => {
          const next = applyPreUpgradeCheckSuccess(prev, started.token, result); // 过期回包原样丢弃
          stateRef.current = next; // 同步镜像 ref
          return next; // 返回新状态
        }); // 结束成功回写
      } catch (err) { // 捕获预检异常
        if (!mountedRef.current) return; // 改动原因：MRS-001 F2 P1-07 卸载后禁止 setState；业务背景：防卸载后回写报错；影响范围：runPreCheck
        const message = err instanceof Error ? err.message : String(err); // 提取脱敏错误说明
        // await 恢复点守卫：过期错误绝不覆写当前有效状态
        setState((prev) => {
          const next = applyPreUpgradeCheckFailure(prev, started.token, message); // 过期报错丢弃
          stateRef.current = next; // 同步镜像 ref
          return next; // 返回新状态
        }); // 结束失败回写
      } // 结束 try/catch
    },
    [preUpgradeCheck], // 仅依赖稳定 RPC 调用器
  ); // 结束 runPreCheck

  useEffect(() => { // 监听弹窗显隐与源工作区切换，自动触发首次预检或关闭重置失效在途请求
    submitEpochRef.current += 1; // 改动原因：MRS-001 F2 P1-07 每次弹窗显隐变化或源工作区切换均递增提交代次；业务背景：关闭、重开或切换 sourceWorkspaceId 时立即失效旧提交回包；影响范围：UpgradeToMultiRepoModal.tsx
    if (!open || !sourceWorkspaceId) { // 关闭或无源工作区时重置状态并失效全部在途令牌
      activeTokenRef.current = null; // 清空活跃令牌
      lastPrecheckedSlugRef.current = ""; // 清空预检 slug 记录
      setAgentDropdownOpen(false); // 收起会话下拉框
      setState((prev) => {
        const next = resetUpgradeModalState(prev); // 递增序号失效在途回包
        stateRef.current = next; // 同步 ref
        return next; // 返回空闲态
      }); // 结束关闭重置
      return; // 短路退出
    } // 结束关闭判断

    const defaultTitle = `${sourceWorkspaceTitle.trim() || basenameOfPath(sourceWorkspaceDirectory) || "multi-ws"} 多仓`; // 生成可读默认工作区标题
    const defaultSlug = slugifyTitle(
      `${basenameOfPath(sourceWorkspaceDirectory) || sourceWorkspaceTitle || "multi"}-multi`,
    ); // 生成符合 SafeSlugSchema 的默认 slug
    setAgentDropdownOpen(false); // 每次打开默认收起下拉列表
    void runPreCheck({
      targetWorkspaceId: sourceWorkspaceId, // 锁定本次源工作区 ID
      slug: defaultSlug, // 传入初始 slug 获取建议分支
      initialTitle: defaultTitle, // 预填标题
      preserveForm: false, // 首次打开重置草稿
    }); // 触发权威只读预检
    return () => { // 改动原因：MRS-001 F2 P1-07 在 effect 清理时再次递增代次；业务背景：确保目标切换/关闭/卸载瞬间立即失效正在途中的提交；影响范围：UpgradeToMultiRepoModal.tsx
      submitEpochRef.current += 1; // 清理期递增提交代次
    }; // 结束清理回调
  }, [open, runPreCheck, sourceWorkspaceDirectory, sourceWorkspaceId, sourceWorkspaceTitle]); // 依赖弹窗显隐与源目标标识

  useEffect(() => { // 监听 slug 编辑并防抖触发预检刷新建议分支（保留表单，带过期令牌防护）
    if (!open || !sourceWorkspaceId) return; // 未打开不触发
    if (
      state.phase === "partial_success" ||
      state.phase === "retrying_handoff" ||
      state.phase === "completed" ||
      state.phase === "submitting"
    ) {
      return; // 升级进行中或已完成不再重跑预检
    } // 结束阶段守卫
    const trimmed = state.slug.trim(); // 裁剪当前输入 slug
    if (!SafeSlugSchema.safeParse(trimmed).success) return; // 非法 slug 暂不发请求
    if (trimmed === lastPrecheckedSlugRef.current) return; // 与上次预检 slug 一致则跳过

    const timer = setTimeout(() => { // 短防抖避免逐键刷爆预检 RPC
      void runPreCheck({
        targetWorkspaceId: sourceWorkspaceId, // 保持同源工作区
        slug: trimmed, // 使用最新合法 slug 刷新建议分支
        preserveForm: true, // 保留用户标题与已选追加仓
      }); // 发起增量预检
    }, 250); // 250ms 输入防抖
    return () => clearTimeout(timer); // 下次按键或卸载立即取消旧定时器
  }, [open, runPreCheck, sourceWorkspaceId, state.phase, state.slug]); // 依赖 slug 与阶段变化

  const effectiveSourceRepoRoot = state.check?.repoRoot ?? sourceWorkspaceDirectory; // 优先采用服务端 --git-common-dir 还原的真实源仓根路径
  const availableCandidates = useMemo( // 归一化排除源仓 repoRoot 与已选追加仓，避免同源重复追加
    () =>
      filterUpgradeAdditionalCandidates(
        allCandidateProjects, // 全部已注册 Git 项目
        effectiveSourceRepoRoot, // 源仓物理根路径
        state.selectedAdditionalRepos, // 已选追加服务列表
      ),
    [allCandidateProjects, effectiveSourceRepoRoot, state.selectedAdditionalRepos],
  ); // 结束可用候选过滤

  const decision = useMemo(() => evaluateUpgradeSubmission(state), [state]); // 派生统一提交资格与 RPC 载荷
  const retryPayload = useMemo( // 严格依据服务端合法持久化绑定构造重试移交入参
    () => buildRetryUpgradeHandoffPayload(state.upgradeResult),
    [state.upgradeResult],
  ); // 结束重试入参派生

  const handleAddAdditionalRepo = useCallback( // 将一个兄弟服务加入追加列表并异步补齐其默认基准分支
    (candidate: UpgradeCandidateProject) => {
      const current = stateRef.current; // 读取最新状态快照
      const sourceAlias = suggestUniqueAlias(basenameOfPath(effectiveSourceRepoRoot) || "source", []); // 计算源仓别名防重名
      const usedAliases = [sourceAlias, ...current.selectedAdditionalRepos.map((item) => item.alias)]; // 收集已占用别名集
      const nextAlias = suggestUniqueAlias(candidate.displayName || basenameOfPath(candidate.repoRoot), usedAliases); // 自动避让重名生成子仓别名
      const defaultBranchName = resolveDefaultBranchName(current.slug.trim() || "multi-ws"); // 默认按当前 slug 生成目标特性分支名
      const nextDraft: UpgradeAdditionalRepoDraft = { // 构造新追加服务草稿
        projectId: candidate.projectId, // 项目 ID
        repoRoot: candidate.repoRoot, // 物理仓根
        displayName: candidate.displayName, // 展示名
        alias: nextAlias, // 唯一别名
        baseBranch: "main", // 初始基准分支占位（异步由 listBranchesRpc 刷新）
        branch: defaultBranchName, // 默认目标特性分支
      }; // 结束草稿构造
      const nextState = setUpgradeSelectedAdditionalRepos(current, [
        ...current.selectedAdditionalRepos,
        nextDraft,
      ]); // 追加至状态机列表
      stateRef.current = nextState; // 同步 ref
      setState(nextState); // 提交 UI

      const addToken = activeTokenRef.current; // 捕获当前代际令牌防跨目标回写
      void listBranches({ repoRoot: candidate.repoRoot }) // 异步探测该仓真实默认分支
        .then((branchInfo) => {
          if (!mountedRef.current || !addToken || activeTokenRef.current?.requestSeq !== addToken.requestSeq) return; // 改动原因：MRS-001 F2 P1-07 补齐挂载态校验；业务背景：卸载或令牌过期直接丢弃分支回写；影响范围：handleAddAdditionalRepo
          const detectedBase = branchInfo.defaultBranch?.trim(); // 读取默认分支名
          if (!detectedBase || detectedBase === "main") return; // 未变化无需更新
          setState((prev) => {
            const updated = prev.selectedAdditionalRepos.map((item) =>
              item.projectId === candidate.projectId && item.baseBranch === "main"
                ? { ...item, baseBranch: detectedBase }
                : item,
            ); // 仅更新未被用户改动的默认基准分支
            const next = setUpgradeSelectedAdditionalRepos(prev, updated); // 生成新状态
            stateRef.current = next; // 同步 ref
            return next; // 提交状态
          }); // 结束基准分支回写
        })
        .catch(() => {
          // 探测默认分支失败时保留用户可编辑的默认 "main"，不阻断操作
        }); // 结束静默兜底
    },
    [effectiveSourceRepoRoot, listBranches], // 依赖源仓根路径与分支查询 RPC
  ); // 结束 handleAddAdditionalRepo

  const handleUpdateAdditionalRepo = useCallback( // 更新单条已选追加服务的别名/基准分支/目标分支
    (projectId: string, patch: Partial<Pick<UpgradeAdditionalRepoDraft, "alias" | "baseBranch" | "branch">>) => {
      setState((prev) => {
        const nextList = prev.selectedAdditionalRepos.map((item) =>
          item.projectId === projectId ? { ...item, ...patch } : item,
        ); // 按项目 ID 精准局部更新
        const next = setUpgradeSelectedAdditionalRepos(prev, nextList); // 写回状态机
        stateRef.current = next; // 同步 ref
        return next; // 提交状态
      }); // 结束更新
    },
    [], // 无外部依赖
  ); // 结束 handleUpdateAdditionalRepo

  const handleRemoveAdditionalRepo = useCallback((projectId: string) => { // 从追加列表中移除指定兄弟服务
    setState((prev) => {
      const nextList = prev.selectedAdditionalRepos.filter((item) => item.projectId !== projectId); // 剔除对应项
      const next = setUpgradeSelectedAdditionalRepos(prev, nextList); // 写回状态机
      stateRef.current = next; // 同步 ref
      return next; // 提交状态
    }); // 结束移除
  }, []); // 无外部依赖

  const handleRefreshPrecheck = useCallback(() => { // 响应「刷新预检」按钮，保留已填表单重拉最新 HEAD/脏状态
    if (!sourceWorkspaceId) return; // 缺少目标短路
    void runPreCheck({
      targetWorkspaceId: sourceWorkspaceId, // 源工作区 ID
      slug: stateRef.current.slug, // 使用当前输入 slug
      preserveForm: true, // 保留表单输入与已选服务
    }); // 触发刷新预检
  }, [runPreCheck, sourceWorkspaceId]); // 依赖 runPreCheck 与源 ID

  const handleEnterWorkspace = useCallback( // 失效多仓元数据查询缓存并跳转至新多仓或新 Handoff 会话
    (workspaceId: string, newAgentId?: string) => {
      void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY }); // 刷新侧栏多仓工作区列表
      onOpenChange(false); // 关闭升级弹窗
      // 改动原因：MOB001-T02 独立隔离升级全成功/直进/重试成功三路径的导航抛错；业务背景：新多仓已落盘，跳转异常时保持关窗并刷新列表，禁止退回弹窗重提升级；影响范围：UpgradeToMultiRepoModal handleEnterWorkspace
      try {
        onEnterNewWorkspace({ workspaceId, hostId, newAgentId }); // 导航进入新工作区或目标 Lead 会话
      } catch (err) { // 捕获外部未隔离的导航同步异常
        const message = err instanceof Error ? err.message : String(err); // 提取可读错误信息
        toast.show(`新多仓已创建，但自动进入失败：${message}`, { variant: "error" }); // 提示用户从侧栏已刷新列表进入
      } // 结束导航异常隔离
    },
    [hostId, onEnterNewWorkspace, onOpenChange, queryClient, toast], // 依赖导航、缓存失效与提示能力
  ); // 结束 handleEnterWorkspace

  const handleConfirmUpgrade = useCallback(async () => { // 提交单仓升级（透传 expectedHeadSha 并在部分成功时保留新多仓，附 P1-07 过期提交代次守卫）
    const currentSnapshot = stateRef.current; // 读取最新状态快照防旧闭包
    const currentDecision = evaluateUpgradeSubmission(currentSnapshot); // 二次校验提交许可
    const submitToken = activeTokenRef.current; // 捕获当前代际令牌
    if (!currentDecision.canSubmit || !currentDecision.payload || !submitToken || !currentSnapshot.sourceWorkspaceId) return; // 门禁未通过直接阻断

    const submitEpoch = ++submitEpochRef.current; // 改动原因：MRS-001 F2 P1-07 签发本次提交专属递增代次；业务背景：拦截关窗/卸载/切目标后的旧成功回包；影响范围：handleConfirmUpgrade
    const ticket: UpgradeAsyncSubmitTicket = { // 绑定本次提交代次与源工作区 ID
      epoch: submitEpoch, // 提交代次
      sourceWorkspaceId: currentSnapshot.sourceWorkspaceId, // 源工作区 ID
    }; // 结束票据构造
    const submittingState = beginUpgradeSubmit(currentSnapshot); // 切入 submitting 态防重复点击
    stateRef.current = submittingState; // 同步 ref
    setState(submittingState); // 提交 UI

    await executeGuardedUpgradeSubmit({ // 改动原因：MRS-001 F2 P1-07 走受代次守卫的统一编排器；业务背景：仅允许过期回包无害刷新全局缓存，严禁覆写局部状态、调用 onUpgraded/toast/onOpenChange(false) 或导航；影响范围：handleConfirmUpgrade
      getContext: getSubmitContext, // 传入实时挂载/开关/目标/代次读取器
      ticket, // 传入本次提交票据
      submitToken, // 传入预检代际令牌
      getState: () => stateRef.current, // 读取最新状态机快照
      runRpc: () => upgradeToMultiRepo(currentDecision.payload!), // 执行单仓升级 RPC
      onInvalidateGlobalCache: () => { // 服务端新多仓已成立，无论当前弹窗是否关闭均可无害刷新全局列表缓存
        void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY }); // 失效全局多仓列表查询
      },
      onApplyState: (nextState) => { // 仅有效代次回写局部状态
        stateRef.current = nextState; // 同步 ref
        setState(nextState); // 提交状态到 UI
      },
      onUpgraded, // 仅有效代次触发外层侧栏刷新回调
      onToast: (message, variant) => { // 仅有效代次弹出宿主提示
        toast.show(message, { variant }); // 展示提示
      },
      onEnterWorkspace: handleEnterWorkspace, // 仅有效代次关闭弹窗并跳转新工作区/新 Lead
    }); // 结束受守卫升级提交
  }, [getSubmitContext, handleEnterWorkspace, onUpgraded, queryClient, toast, upgradeToMultiRepo]); // 依赖守卫上下文、RPC 与回调

  const handleRetryHandoff = useCallback(async () => { // 在部分成功态仅凭服务端合法绑定重试 Handoff（附 P1-07 过期提交代次守卫）
    const currentSnapshot = stateRef.current; // 读取最新状态快照
    const currentRetryPayload = buildRetryUpgradeHandoffPayload(currentSnapshot.upgradeResult); // 严格校验持久化源绑定
    const submitToken = activeTokenRef.current; // 捕获当前代际令牌
    if (!currentRetryPayload || !submitToken || !currentSnapshot.sourceWorkspaceId || currentSnapshot.phase === "retrying_handoff") return; // 非法绑定或重试在途直接阻断

    const submitEpoch = ++submitEpochRef.current; // 改动原因：MRS-001 F2 P1-07 为本次重试移交签发递增代次；业务背景：防止关闭/卸载/切目标后迟到重试成功回包触发导航；影响范围：handleRetryHandoff
    const ticket: UpgradeAsyncSubmitTicket = { // 绑定重试提交票据
      epoch: submitEpoch, // 提交代次
      sourceWorkspaceId: currentSnapshot.sourceWorkspaceId, // 源工作区 ID
    }; // 结束票据构造
    const retryingState = beginRetryUpgradeHandoff(currentSnapshot); // 切入 retrying_handoff 态
    stateRef.current = retryingState; // 同步 ref
    setState(retryingState); // 提交 UI

    await executeGuardedRetryHandoff({ // 改动原因：MRS-001 F2 P1-07 走受代次守卫的重试移交编排器；业务背景：过期重试成功仅允许无害刷新全局缓存，严禁覆写局部状态或触发导航；影响范围：handleRetryHandoff
      getContext: getSubmitContext, // 传入实时守卫上下文
      ticket, // 传入本次重试票据
      submitToken, // 传入预检令牌
      getState: () => stateRef.current, // 读取最新状态快照
      runRpc: () => retryUpgradeHandoff(currentRetryPayload), // 执行幂等重试 RPC
      onInvalidateGlobalCache: () => { // 重试响应到达后允许无害刷新全局多仓元数据缓存
        void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY }); // 失效全局多仓列表查询
      },
      onApplyState: (nextState) => { // 仅有效代次回写局部状态
        stateRef.current = nextState; // 同步 ref
        setState(nextState); // 提交状态到 UI
      },
      onToast: (message, variant) => { // 仅有效代次弹出成功提示
        toast.show(message, { variant }); // 展示提示
      },
      onEnterWorkspace: handleEnterWorkspace, // 仅有效代次关闭弹窗并进入新 Lead 会话
    }); // 结束受守卫重试移交
  }, [getSubmitContext, handleEnterWorkspace, queryClient, retryUpgradeHandoff, toast]); // 依赖守卫上下文、缓存、重试 RPC 与导航

  const check = state.check; // 取出当前权威预检快照
  const isChecking = state.phase === "checking"; // 预检加载态标志
  const isSubmitting = state.phase === "submitting"; // 提交升级加载态标志
  const isRetrying = state.phase === "retrying_handoff"; // 重试移交加载态标志
  const isPartialSuccess = state.phase === "partial_success" || state.phase === "retrying_handoff"; // 是否处于部分成功视图
  const selectedAgent = useMemo( // 查找当前下拉选中的候选会话详情用于展示
    () => check?.candidateAgents.find((item) => item.agentId === state.selectedSourceAgentId) ?? null,
    [check?.candidateAgents, state.selectedSourceAgentId],
  ); // 结束当前候选会话查找

  return (
    <Modal
      open={open} // 绑定弹窗开关
      onOpenChange={(nextOpen) => {
        if (!nextOpen && (isSubmitting || isRetrying)) return; // 提交或重试在途期间禁止误关闭
        onOpenChange(nextOpen); // 同步关闭事件
      }}
      title="升级为多仓工作区" // 弹窗主标题
      icon={<Icon name="Layers" size={16} color={theme.colors.accent} />} // 白名单 PascalCase Lucide 图标
    >
      <Modal.Content>
        {isPartialSuccess && state.upgradeResult ? ( // 阶段 A：升级成功但 Handoff 失败 → 保留新多仓，提供「重试移交」与「直接进入新多仓」
          <View style={styles.container}>
            <View
              style={[
                styles.banner,
                {
                  borderColor: theme.colors.statusWarning, // 告警边框色
                  backgroundColor: theme.colors.surface1, // 次级表面底色
                },
              ]}
            >
              <Icon name="AlertTriangle" size={16} color={theme.colors.statusWarning} />
              <View style={styles.bannerBody}>
                <Text style={[styles.bannerTitle, { color: theme.colors.foreground }]}>
                  新多仓工作区已创建，但会话上下文移交失败
                </Text>
                <Text style={[styles.bannerText, { color: theme.colors.foregroundMuted }]}>
                  原单仓与旧会话保持完整未改动。新多仓工作区 ID：{state.upgradeResult.workspaceId}（
                  {state.upgradeResult.meta.slug}）已就绪，您可以重试移交或直接进入新多仓。
                </Text>
              </View>
            </View>

            <View
              style={[
                styles.infoBox,
                { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <Text style={[styles.sectionLabel, { color: theme.colors.statusDanger }]}>
                移交失败详情
              </Text>
              <Text style={[styles.monoText, { color: theme.colors.foreground }]}>
                {state.retryError || state.upgradeResult.handoff.error || "上下文移交执行失败"}
              </Text>
            </View>

            {!retryPayload ? ( // 服务端未建立合法源绑定（如 [UPGRADE_SOURCE_MISMATCH]）时明确说明无法重试，仅保留直接进入
              <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
                当前升级未建立有效的服务端源会话绑定，无法重试移交，请直接进入新多仓工作区继续工作。
              </Text>
            ) : null}

            <View style={styles.footer}>
              {retryPayload ? ( // 仅当存在服务端合法持久化源绑定时展示「重试移交」按钮
                <Pressable
                  accessibilityRole="button" // 无障碍按钮角色
                  accessibilityLabel="重试移交" // 无障碍名称供 E2E 定位
                  disabled={isRetrying} // 重试在途防连点
                  onPress={() => {
                    void handleRetryHandoff(); // 触发 retryUpgradeHandoffRpc
                  }}
                  style={[
                    styles.footerBtn,
                    {
                      borderColor: theme.colors.accent, // 强调边框
                      backgroundColor: theme.colors.surface1, // 次级按钮底色
                      opacity: isRetrying ? 0.6 : 1, // 加载态视觉反馈
                    },
                  ]}
                >
                  <Icon name="RefreshCw" size={14} color={theme.colors.accent} />
                  <Text style={[styles.footerBtnText, { color: theme.colors.accent }]}>
                    {isRetrying ? "重试移交中..." : "重试移交"}
                  </Text>
                </Pressable>
              ) : null}

              <Pressable
                accessibilityRole="button" // 无障碍按钮角色
                accessibilityLabel="直接进入新多仓" // 无障碍名称供 E2E 定位
                disabled={isRetrying} // 重试进行中暂禁跳转避免状态竞争
                onPress={() => {
                  handleEnterWorkspace(state.upgradeResult!.workspaceId); // 失效缓存并进入已建新多仓
                }}
                style={[
                  styles.footerBtn,
                  {
                    borderColor: theme.colors.accent, // 主按钮边框
                    backgroundColor: theme.colors.accent, // 主按钮填充色
                  },
                ]}
              >
                <Text style={[styles.footerBtnText, { color: theme.colors.accentForeground }]}>
                  直接进入新多仓
                </Text>
              </Pressable>
            </View>
          </View>
        ) : ( // 阶段 B：预检与升级配置表单视图
          <ScrollView style={styles.scrollArea} contentContainerStyle={styles.container}>
            {/* 1. 源工作区只读预检信息卡 */}
            <View
              style={[
                styles.infoBox,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <View style={styles.rowBetween}>
                <View style={styles.rowInline}>
                  <Icon name="FolderGit2" size={15} color={theme.colors.accent} />
                  <Text style={[styles.sectionLabel, { color: theme.colors.foreground }]}>
                    源原生单仓信息
                  </Text>
                </View>
                <Pressable
                  accessibilityRole="button" // 无障碍按钮角色
                  accessibilityLabel="刷新预检" // 无障碍名称供 E2E 定位
                  disabled={isChecking || isSubmitting} // 加载态禁用
                  onPress={handleRefreshPrecheck} // 触发保留表单的刷新预检
                  style={[
                    styles.miniBtn,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                  ]}
                >
                  <Icon name="RefreshCw" size={12} color={theme.colors.foregroundMuted} />
                  <Text style={[styles.miniBtnText, { color: theme.colors.foreground }]}>
                    刷新预检
                  </Text>
                </Pressable>
              </View>

              {isChecking ? ( // 预检加载指示器
                <View style={styles.loadingRow}>
                  <Loading />
                  <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
                    正在执行只读预检（核验 Git 状态、HEAD 与活跃会话）...
                  </Text>
                </View>
              ) : null}

              {state.phase === "check_error" && state.checkError ? ( // 预检失败告警卡
                <View
                  style={[
                    styles.banner,
                    { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface0 },
                  ]}
                >
                  <Icon name="AlertTriangle" size={15} color={theme.colors.statusDanger} />
                  <Text style={[styles.bannerText, { color: theme.colors.statusDanger }]}>
                    预检失败：{state.checkError}
                  </Text>
                </View>
              ) : null}

              {check ? ( // 展示权威预检返回的 repoRoot / currentBranch / headSha
                <View style={styles.metaGrid}>
                  <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
                    主仓路径：{check.repoRoot ?? sourceWorkspaceDirectory}
                  </Text>
                  <View style={styles.rowInline}>
                    <Icon name="GitBranch" size={13} color={theme.colors.foregroundMuted} />
                    <Text style={[styles.hintText, { color: theme.colors.foreground }]}>
                      当前分支：{check.currentBranch ?? "detached HEAD"}
                    </Text>
                    {check.headSha ? ( // 展示预检锁定的短 HEAD SHA
                      <Text style={[styles.monoBadge, { color: theme.colors.foregroundMuted }]}>
                        HEAD {check.headSha.slice(0, 10)}
                      </Text>
                    ) : null}
                  </View>
                </View>
              ) : null}
            </View>

            {/* 2. 不可升级 / 脏仓阻断 / [SOURCE_HEAD_CHANGED] 刷新再确认横幅 */}
            {check && !check.isUpgradable ? (
              <View
                style={[
                  styles.banner,
                  { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <Icon name="AlertTriangle" size={16} color={theme.colors.statusDanger} />
                <View style={styles.bannerBody}>
                  <Text style={[styles.bannerTitle, { color: theme.colors.statusDanger }]}>
                    当前工作区不可升级
                  </Text>
                  <Text style={[styles.bannerText, { color: theme.colors.foregroundMuted }]}>
                    {check.reason || "仅支持原生 Git 单仓工作区升级为多仓工作区。"}
                  </Text>
                </View>
              </View>
            ) : null}

            {check && check.isUpgradable && check.isDirty ? (
              <View
                style={[
                  styles.banner,
                  { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <Icon name="AlertTriangle" size={16} color={theme.colors.statusDanger} />
                <View style={styles.bannerBody}>
                  <Text style={[styles.bannerTitle, { color: theme.colors.statusDanger }]}>
                    源工作区存在未提交改动（已阻断升级）
                  </Text>
                  <Text style={[styles.bannerText, { color: theme.colors.foreground }]}>
                    {buildDirtyWorkspaceBlockingMessage(check)}
                  </Text>
                </View>
              </View>
            ) : null}

            {state.phase === "head_changed" ? (
              <View
                style={[
                  styles.banner,
                  { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <Icon name="AlertTriangle" size={16} color={theme.colors.statusWarning} />
                <View style={styles.bannerBody}>
                  <Text style={[styles.bannerTitle, { color: theme.colors.statusWarning }]}>
                    源仓 HEAD 已发生变化，需刷新预检后再确认
                  </Text>
                  <Text style={[styles.bannerText, { color: theme.colors.foreground }]}>
                    {state.sourceHeadChangedMessage ||
                      "检测到预检后源工作区 HEAD 已推进，请点击下方「刷新预检」核对最新提交后再提交升级。"}
                  </Text>
                  <Pressable
                    accessibilityRole="button" // 无障碍按钮角色
                    accessibilityLabel="刷新预检并重新确认" // 明确操作标签
                    onPress={handleRefreshPrecheck} // 刷新预检拉取最新 HEAD SHA
                    style={[styles.inlineActionBtn, { backgroundColor: theme.colors.statusWarning }]}
                  >
                    <Icon name="RefreshCw" size={13} color={theme.colors.accentForeground} />
                    <Text style={[styles.inlineActionText, { color: theme.colors.accentForeground }]}>
                      刷新预检
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : null}

            {/* 3. 新多仓工作区标题、slug 与源服务分支配置 */}
            <View
              style={[
                styles.infoBox,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <Text style={[styles.sectionLabel, { color: theme.colors.foreground }]}>
                1. 目标多仓工作区与源服务分支
              </Text>

              <View style={styles.fieldGroup}>
                <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>
                  新工作区标题 (title)
                </Text>
                <TextInput
                  value={state.title} // 绑定标题输入
                  onChangeText={(text) => {
                    const next = setUpgradeTitleInput(stateRef.current, text); // 更新标题
                    stateRef.current = next; // 同步 ref
                    setState(next); // 刷新 UI
                  }}
                  placeholder="例如：支付服务多仓协作" // 占位说明
                  placeholderTextColor={theme.colors.foregroundMuted} // 主题占位色
                  style={[
                    styles.input,
                    {
                      borderColor: theme.colors.border, // 边框色
                      backgroundColor: theme.colors.surface0, // 输入框背景
                      color: theme.colors.foreground, // 文字颜色
                    },
                  ]}
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>
                  工作区目录名 (slug，修改后自动刷新建议分支)
                </Text>
                <TextInput
                  value={state.slug} // 绑定 slug 输入
                  onChangeText={(text) => {
                    const next = setUpgradeSlugInput(stateRef.current, text); // 更新 slug 草稿
                    stateRef.current = next; // 同步 ref
                    setState(next); // 刷新 UI（由防抖 effect 触发增量预检）
                  }}
                  placeholder="pay-multi" // 占位说明
                  placeholderTextColor={theme.colors.foregroundMuted} // 主题占位色
                  style={[
                    styles.input,
                    {
                      borderColor:
                        state.slug.trim() && !SafeSlugSchema.safeParse(state.slug.trim()).success
                          ? theme.colors.statusDanger
                          : theme.colors.border, // 非法 slug 高亮危险边框
                      backgroundColor: theme.colors.surface0, // 输入背景
                      color: theme.colors.foreground, // 文字颜色
                    },
                  ]}
                />
              </View>

              <View style={styles.fieldGroup}>
                <View style={styles.rowBetween}>
                  <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>
                    源服务目标分支 (sourceBranch，基于当前 HEAD 新建)
                  </Text>
                  {check?.suggestedSourceBranch &&
                  check.suggestedSourceBranch !== state.sourceBranch ? ( // 手填后若服务端建议有更新，提供一键采纳入口
                    <Pressable
                      accessibilityRole="button" // 无障碍按钮角色
                      onPress={() => {
                        const next = adoptSuggestedSourceBranch(stateRef.current); // 采纳服务端最新建议分支
                        stateRef.current = next; // 同步 ref
                        setState(next); // 刷新 UI
                      }}
                    >
                      <Text style={[styles.linkText, { color: theme.colors.accent }]}>
                        采用建议：{check.suggestedSourceBranch}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
                <TextInput
                  value={state.sourceBranch} // 绑定可编辑源服务分支
                  onChangeText={(text) => {
                    const next = setUpgradeSourceBranchInput(stateRef.current, text); // 记录手工编辑态
                    stateRef.current = next; // 同步 ref
                    setState(next); // 刷新 UI
                  }}
                  placeholder={check?.suggestedSourceBranch ?? "feat/upgrade-multi"} // 占位提示
                  placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                  style={[
                    styles.input,
                    {
                      borderColor: theme.colors.border, // 边框色
                      backgroundColor: theme.colors.surface0, // 输入背景
                      color: theme.colors.foreground, // 文字颜色
                    },
                  ]}
                />
              </View>
            </View>

            {/* 4. 追加兄弟服务选择器（已归一化排除源仓 repoRoot 与已选服务） */}
            <View
              style={[
                styles.infoBox,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <Text style={[styles.sectionLabel, { color: theme.colors.foreground }]}>
                2. 选择要追加的兄弟服务（至少 1 个，已自动排除源仓）
              </Text>

              {state.selectedAdditionalRepos.length > 0 ? ( // 渲染已选追加服务卡片及别名/分支编辑项
                <View style={styles.selectedList}>
                  {state.selectedAdditionalRepos.map((repo) => (
                    <View
                      key={repo.projectId}
                      style={[
                        styles.selectedRepoCard,
                        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                      ]}
                    >
                      <View style={styles.rowBetween}>
                        <View style={styles.rowInline}>
                          <Icon name="FolderGit2" size={14} color={theme.colors.accent} />
                          <Text style={[styles.itemTitle, { color: theme.colors.foreground }]}>
                            {repo.displayName}
                          </Text>
                        </View>
                        <Pressable
                          accessibilityRole="button" // 无障碍按钮角色
                          accessibilityLabel={`移除已选服务 ${repo.displayName}`} // 无障碍标签
                          onPress={() => handleRemoveAdditionalRepo(repo.projectId)} // 移除该追加服务
                          style={styles.iconBtn}
                        >
                          <Icon name="Trash2" size={14} color={theme.colors.statusDanger} />
                        </Pressable>
                      </View>
                      <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
                        {repo.repoRoot}
                      </Text>
                      <View style={styles.inlineFields}>
                        <View style={styles.flexField}>
                          <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>
                            别名 (alias)
                          </Text>
                          <TextInput
                            value={repo.alias} // 绑定追加服务别名
                            onChangeText={(text) => handleUpdateAdditionalRepo(repo.projectId, { alias: text })} // 更新别名
                            style={[
                              styles.input,
                              {
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface1,
                                color: theme.colors.foreground,
                              },
                            ]}
                          />
                        </View>
                        <View style={styles.flexField}>
                          <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>
                            基准分支
                          </Text>
                          <TextInput
                            value={repo.baseBranch} // 绑定基准分支
                            onChangeText={(text) =>
                              handleUpdateAdditionalRepo(repo.projectId, { baseBranch: text })
                            } // 更新基准分支
                            style={[
                              styles.input,
                              {
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface1,
                                color: theme.colors.foreground,
                              },
                            ]}
                          />
                        </View>
                        <View style={styles.flexField}>
                          <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>
                            目标分支
                          </Text>
                          <TextInput
                            value={repo.branch} // 绑定目标分支
                            onChangeText={(text) => handleUpdateAdditionalRepo(repo.projectId, { branch: text })} // 更新目标分支
                            style={[
                              styles.input,
                              {
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface1,
                                color: theme.colors.foreground,
                              },
                            ]}
                          />
                        </View>
                      </View>
                    </View>
                  ))}
                </View>
              ) : null}

              {availableCandidates.length === 0 ? ( // 无更多可追加 Git 项目提示
                <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
                  {state.selectedAdditionalRepos.length > 0
                    ? "所有其他已注册 Git 项目均已加入。"
                    : "当前 Host 暂无其他已注册 Git 项目可供追加，请先在 Paseo 注册兄弟服务仓库。"}
                </Text>
              ) : ( // 渲染可选兄弟项目列表（点击即追加）
                <View style={styles.candidateList}>
                  {availableCandidates.map((candidate) => (
                    <Pressable
                      key={candidate.projectId} // 以项目 ID 为键
                      accessibilityRole="button" // 无障碍按钮角色
                      accessibilityLabel={`追加服务 ${candidate.displayName}`} // 无障碍名称供 E2E 定位
                      onPress={() => handleAddAdditionalRepo(candidate)} // 点击追加该兄弟服务
                      style={({ pressed }) => [
                        styles.candidateRow,
                        {
                          borderColor: theme.colors.border, // 边框色
                          backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0, // 按压态反馈
                        },
                      ]}
                    >
                      <Icon name="Plus" size={14} color={theme.colors.accent} />
                      <View style={styles.candidateText}>
                        <Text style={[styles.itemTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
                          {candidate.displayName}
                        </Text>
                        <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
                          {candidate.repoRoot}
                        </Text>
                      </View>
                    </Pressable>
                  ))}
                </View>
              )}
            </View>

            {/* 5. 独立 Handoff 移交开关与候选活跃会话选择器 */}
            <View
              style={[
                styles.infoBox,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <View style={styles.rowInline}>
                <Icon name="Bot" size={15} color={theme.colors.accent} />
                <Text style={[styles.sectionLabel, { color: theme.colors.foreground }]}>
                  3. 会话上下文移交（独立 Handoff，不修改原会话）
                </Text>
              </View>

              {!check || check.candidateAgents.length === 0 ? ( // 无候选活跃会话时清晰说明将跳过移交
                <View style={styles.rowInline}>
                  <Icon name="Info" size={14} color={theme.colors.foregroundMuted} />
                  <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
                    当前源工作区没有可移交的活跃会话，升级后将跳过上下文移交（skipped）。
                  </Text>
                </View>
              ) : (
                <View style={styles.fieldGroup}>
                  <Pressable
                    accessibilityRole="checkbox" // 无障碍复选框角色
                    accessibilityLabel="升级后自动移交源会话上下文至新多仓 Lead 会话" // 读屏标签
                    accessibilityState={{ checked: state.handoffEnabled }} // 同步勾选态
                    onPress={() => {
                      const next = setUpgradeHandoffEnabled(stateRef.current, !stateRef.current.handoffEnabled); // 切换开关
                      stateRef.current = next; // 同步 ref
                      setState(next); // 提交 UI
                    }}
                    style={styles.checkboxRow}
                  >
                    <Icon
                      name={state.handoffEnabled ? "SquareCheck" : "Square"} // 白名单复选框图标
                      size={16}
                      color={state.handoffEnabled ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                    <Text style={[styles.itemTitle, { color: theme.colors.foreground }]}>
                      将选定源会话的脱敏摘要移交至新多仓 Lead 会话
                    </Text>
                  </Pressable>

                  {state.handoffEnabled ? ( // 开启开关时展示候选活跃会话下拉选择器
                    <View style={styles.fieldGroup}>
                      <Pressable
                        accessibilityRole="button" // 无障碍按钮角色
                        accessibilityLabel="选择待移交的源活跃会话" // 无障碍名称
                        onPress={() => setAgentDropdownOpen((prev) => !prev)} // 展开/收起候选下拉列表
                        style={[
                          styles.dropdownTrigger,
                          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                        ]}
                      >
                        <View style={styles.candidateText}>
                          <Text style={[styles.itemTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
                            {selectedAgent
                              ? selectedAgent.title?.trim() || selectedAgent.agentId
                              : "请选择源会话"}
                          </Text>
                          {selectedAgent ? (
                            <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
                              状态：{selectedAgent.status}
                              {selectedAgent.provider ? ` · ${selectedAgent.provider}` : ""}
                              {selectedAgent.model ? `/${selectedAgent.model}` : ""}
                              {selectedAgent.agentId === check.defaultSourceAgentId ? " · 默认推荐" : ""}
                            </Text>
                          ) : null}
                        </View>
                        <Icon
                          name={agentDropdownOpen ? "ChevronDown" : "ChevronRight"} // 白名单折叠指示箭头
                          size={15}
                          color={theme.colors.foregroundMuted}
                        />
                      </Pressable>

                      {agentDropdownOpen ? ( // 展开态列出全部候选活跃会话
                        <View style={styles.candidateList}>
                          {check.candidateAgents.map((agent) => {
                            const isPicked = agent.agentId === state.selectedSourceAgentId; // 判断是否当前选中项
                            return (
                              <Pressable
                                key={agent.agentId} // 以会话 ID 为键
                                accessibilityRole="button" // 无障碍按钮角色
                                accessibilityState={{ selected: isPicked }} // 同步选中态
                                onPress={() => {
                                  const next = setUpgradeSelectedSourceAgentId(stateRef.current, agent.agentId); // 切换选中源会话
                                  stateRef.current = next; // 同步 ref
                                  setState(next); // 刷新 UI
                                  setAgentDropdownOpen(false); // 选中后自动收起下拉列表
                                }}
                                style={[
                                  styles.candidateRow,
                                  {
                                    borderColor: isPicked ? theme.colors.accent : theme.colors.border, // 选中项高亮强调边框
                                    backgroundColor: isPicked ? theme.colors.surface2 : theme.colors.surface0, // 选中项浅高亮底色
                                  },
                                ]}
                              >
                                <Icon
                                  name={isPicked ? "CheckCircle2" : "Circle"} // 白名单单选图标
                                  size={14}
                                  color={isPicked ? theme.colors.accent : theme.colors.foregroundMuted}
                                />
                                <View style={styles.candidateText}>
                                  <Text style={[styles.itemTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
                                    {agent.title?.trim() || agent.agentId}
                                  </Text>
                                  <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
                                    {agent.status}
                                    {agent.parentAgentId ? " · 子会话" : " · 主会话"}
                                    {agent.provider ? ` · ${agent.provider}` : ""}
                                  </Text>
                                </View>
                              </Pressable>
                            );
                          })}
                        </View>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              )}
            </View>

            {/* 6. 提交失败或表单校验内联提示 */}
            {state.submitError ? (
              <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
                {state.submitError}
              </Text>
            ) : decision.validationMessage &&
              decision.blockedReason !== "dirty" &&
              decision.blockedReason !== "not_upgradable" &&
              decision.blockedReason !== "head_changed" ? (
              <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
                {decision.validationMessage}
              </Text>
            ) : null}

            {/* 7. 底部操作栏 */}
            <View style={styles.footer}>
              <Pressable
                accessibilityRole="button" // 无障碍按钮角色
                disabled={isSubmitting} // 提交在途禁止取消
                onPress={() => onOpenChange(false)} // 关闭弹窗
                style={[
                  styles.footerBtn,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <Text style={[styles.footerBtnText, { color: theme.colors.foreground }]}>取消</Text>
              </Pressable>

              <Pressable
                accessibilityRole="button" // 无障碍按钮角色
                accessibilityLabel="确认升级为多仓工作区" // 无障碍名称供 E2E 定位
                disabled={!decision.canSubmit} // 任一阻断或校验不通过时禁用
                onPress={() => {
                  void handleConfirmUpgrade(); // 提交升级请求
                }}
                style={[
                  styles.footerBtn,
                  {
                    borderColor: decision.canSubmit ? theme.colors.accent : theme.colors.border, // 可提交高亮边框
                    backgroundColor: decision.canSubmit ? theme.colors.accent : theme.colors.surface2, // 禁用态置灰底色
                  },
                ]}
              >
                <Text
                  style={[
                    styles.footerBtnText,
                    {
                      color: decision.canSubmit
                        ? theme.colors.accentForeground
                        : theme.colors.foregroundMuted,
                    },
                  ]}
                >
                  {isSubmitting ? "升级中..." : "确认升级"}
                </Text>
              </Pressable>
            </View>
          </ScrollView>
        )}
      </Modal.Content>
    </Modal>
  );
} // 结束 UpgradeToMultiRepoModal

const styles = StyleSheet.create({ // 定义升级弹窗 React Native 样式表（严禁硬编码颜色，颜色全部走 theme.colors.*）
  scrollArea: { maxHeight: 540 }, // 限制最大高度支持小屏滚动
  container: { gap: 12, paddingBottom: 6 }, // 主纵向间距
  infoBox: { borderWidth: 1, borderRadius: 8, padding: 10, gap: 8 }, // 分区卡片容器
  banner: { borderWidth: 1, borderRadius: 8, padding: 10, flexDirection: "row", alignItems: "flex-start", gap: 8 }, // 告警横幅布局
  bannerBody: { flex: 1, gap: 4 }, // 横幅文本区
  bannerTitle: { fontSize: 13, fontWeight: "600" }, // 横幅标题样式
  bannerText: { fontSize: 12, lineHeight: 17 }, // 横幅正文样式
  sectionLabel: { fontSize: 13, fontWeight: "600" }, // 分区标题样式
  miniLabel: { fontSize: 11, fontWeight: "500" }, // 表单项标签样式
  hintText: { fontSize: 12, lineHeight: 16 }, // 辅助提示文本样式
  errorText: { fontSize: 12, lineHeight: 17, fontWeight: "500" }, // 错误文本样式
  monoText: { fontSize: 12, lineHeight: 17, fontFamily: "monospace" }, // 等宽错误详情样式
  monoBadge: { fontSize: 11, fontFamily: "monospace" }, // 等宽短 SHA 徽标样式
  linkText: { fontSize: 11, fontWeight: "600" }, // 采纳建议链接样式
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }, // 左右两端对齐行
  rowInline: { flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }, // 水平内联行
  loadingRow: { flexDirection: "row", alignItems: "center", gap: 8 }, // 加载指示行
  metaGrid: { gap: 4 }, // 源仓元数据网格
  fieldGroup: { gap: 4 }, // 单表单域间距
  input: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 6, fontSize: 13 }, // 标准输入框样式
  selectedList: { gap: 8 }, // 已选追加服务列表间距
  selectedRepoCard: { borderWidth: 1, borderRadius: 6, padding: 8, gap: 6 }, // 已选服务卡片样式
  inlineFields: { flexDirection: "row", gap: 6 }, // 追加服务三列编辑行
  flexField: { flex: 1, gap: 3 }, // 等宽字段列
  candidateList: { gap: 6 }, // 候选列表间距
  candidateRow: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 7, flexDirection: "row", alignItems: "center", gap: 8 }, // 候选条目行样式
  candidateText: { flex: 1, minWidth: 0, gap: 2 }, // 候选文本区防溢出
  itemTitle: { fontSize: 13, fontWeight: "500" }, // 条目主标题
  checkboxRow: { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 2 }, // 复选框行样式
  dropdownTrigger: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 7, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }, // 下拉触发器样式
  miniBtn: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 4, flexDirection: "row", alignItems: "center", gap: 4 }, // 顶部刷新小按钮
  miniBtnText: { fontSize: 11, fontWeight: "500" }, // 小按钮文案
  inlineActionBtn: { alignSelf: "flex-start", borderRadius: 6, paddingHorizontal: 10, paddingVertical: 5, flexDirection: "row", alignItems: "center", gap: 5, marginTop: 4 }, // 横幅内联动作按钮
  inlineActionText: { fontSize: 12, fontWeight: "600" }, // 横幅内联动作文案
  iconBtn: { padding: 4 }, // 图标小按钮点击热区
  footer: { flexDirection: "row", justifyContent: "flex-end", gap: 8, paddingTop: 4 }, // 底部按钮栏
  footerBtn: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 12, paddingVertical: 7, flexDirection: "row", alignItems: "center", gap: 6 }, // 底部按钮通用样式
  footerBtnText: { fontSize: 13, fontWeight: "600" }, // 底部按钮文字样式
}); // 结束 styles 定义
