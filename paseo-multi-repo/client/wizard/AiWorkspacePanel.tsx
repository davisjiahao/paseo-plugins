// 改动原因：新增 MRA-001 T4 AI 工作区向导面板组件；业务背景：实现 6 态智能需求规划、预览编辑、实时水合预检、确定性落盘与分界点后 Lead 联动 UI；影响范围：CreateWorkspaceScreen.tsx 的「AI 智能生成」模式
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject } from "react"; // 改动原因：引入 MutableRefObject 支持父级提升防重导航 Ref（CR-P1-02）；业务背景：切换模式后防重复自动导航；影响范围：client/wizard/AiWorkspacePanel.tsx
import { Pressable, StyleSheet, Switch, Text, View, type TextInput as NativeTextInput } from "react-native"; // 改动原因：引入 NativeTextInput Ref 类型（QA-P1-01）；业务背景：为需求输入框绑定 ref 实现直达 AI 模式自动聚焦；影响范围：client/wizard/AiWorkspacePanel.tsx
import { useQueryClient } from "@tanstack/react-query"; // 改动原因：MRA-002 秒建空多仓后立即失效侧栏多仓元数据缓存；业务背景：确保侧栏实时出现新建空多仓与「规划中」徽标；影响范围：client/wizard/AiWorkspacePanel.tsx
import {
  usePaseo, // 读取宿主统一 API（config.get 与 providers.snapshot）
  useProject, // 解析单条已注册项目快照供「添加已注册仓库」使用
  useRpc, // 严格从 @getpaseo/plugin/client 导入 RPC 调用 Hook
  useSubscription, // 严格从 @getpaseo/plugin/client 导入流式订阅 Hook
  type PluginScreenProps, // 宿主屏幕标准 Props 类型
  type ProjectRef, // 宿主项目引用类型
} from "@getpaseo/plugin/client"; // 严格遵循 SDK 顶层客户端导入约定
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 统一 UI 组件（全部图标严守白名单）
import {
  aiCancelJobRpc, // CONTRACT-MRA001-04：取消活跃规划或落盘任务 RPC
  aiPlanHydrateRpc, // CONTRACT-MRA001-02：预览编辑后确定性水合与门控重算 RPC
  aiPlanWatchSubscription, // CONTRACT-MRA001-01：AI 规划实时流订阅
  aiProvisionWatchSubscription, // CONTRACT-MRA001-03：AI 落盘实时流订阅
  aiResendLeadRpc, // CONTRACT-MRA001-05：分界点后幂等重发首条 Lead 需求消息 RPC
  startAiSessionPlanningRpc, // MRA-002：秒建空多仓工作区并启动只读规划会话 RPC
} from "../../shared/rpc"; // 从共享 RPC 契约模块导入
import { MULTI_REPO_WORKSPACES_QUERY_KEY } from "../changes/diff-model"; // 引入侧栏多仓列表缓存键用于秒建后即时失效刷新
import type {
  AiPlanEvent, // 规划流事件联合类型
  AiProvisionEvent, // 落盘流事件联合类型
  AiWorkspaceSettings, // 主机级 AI 设置类型
  RepoSourceKind, // 仓库来源四态枚举
  WorkspacePlan, // 完整规划方案 DTO 类型
  WorkspacePlanRepo, // 规划单仓 DTO 类型
} from "../../shared/schema"; // 从共享 Schema 模块导入
import {
  filterAvailableProfiles, // 复用可用预设 Profile 过滤纯函数
  filterAvailableProviders, // 复用可用 Provider 过滤纯函数
  type AgentProfileLike, // 预设 Profile 轻量接口
} from "../sidebar/create-session-model"; // 复用侧边栏新建会话同口径 Profile 过滤
import {
  MAX_REQUIREMENT_TEXT_LENGTH, // 20000 字符上限常量
  buildOpenWorkspaceTarget, // 改动原因：复用统一 navigation.openWorkspace 目标构造器（CR-P1-01）；业务背景：保证与手动创建传参 100% 一致；影响范围：client/wizard/AiWorkspacePanel.tsx
  canConfirmProvision, // 衍生选择器：是否允许确认创建
  canResendLead, // 衍生选择器：是否允许分界点后幂等重发 Lead
  canSubmitPlan, // 衍生选择器：是否允许提交规划
  createAiJobId, // 生成客户端唯一任务 ID
  getPostCommitLeadBanner, // 衍生选择器：分界点后 Lead 非阻断告警文案
  isPureExternalLinkRequirement, // 纯外链前置温和提示判定纯函数
  shouldDelegateWorkspaceNavigationToPlanningPanel, // 区分 openPanel 自带跳转与 workspaceLayout 仅开面板场景
  shouldRoutePlanningToScreen, // MRA-002：区分桌面面板模式与移动/紧凑 Screen 模式
  validateRequirementText, // R-01 需求文本校验函数
  type AiWorkspaceAction, // 六态状态机动作联合类型
  type AiWorkspaceWizardState, // 六态状态机受控状态类型
} from "./ai-workspace-model"; // 从纯 TS 向导模型导入
import { suggestUniqueAlias } from "./repo-utils"; // 复用无冲突子仓别名推导工具

/** 仓库来源四态中文标签与语义色映射表（用于预览页每张仓卡片徽标）。 */
const SOURCE_KIND_LABELS: Readonly<Record<RepoSourceKind, string>> = { // 来源标签字典
  registered: "已注册本地仓", // 已在 Paseo 注册的本地仓库
  local_unregistered: "本地未注册仓", // 扫描发现的本地 Git 仓（落盘时自动注册）
  remote_clone: "远端待克隆", // 落盘时自动克隆到公共克隆目录
  unresolved: "待补全来源", // 缺少有效本地路径与远端地址
}; // 结束来源标签映射

interface AiPlanWatcherProps { // 规划订阅受控监听子组件 Props
  readonly jobId: string; // 当前活跃规划任务 ID
  readonly requirementText: string; // 本次提交的需求文本快照
  readonly autoCreate: boolean; // 本次提交的免确认直建快照
  readonly plannerProfileIdOverride: string | null; // 本次提交的 Planner Profile 覆写快照
  readonly onEvent: (event: AiPlanEvent) => void; // 规划事件回调
  readonly onDisconnected: (message?: string) => void; // 订阅异常断连回调
} // 结束规划监听 Props

/** 受控规划流订阅组件：仅在 `activePlanJobId` 非空时挂载，卸载即自动清理订阅。 */
function AiPlanWatcher({ // 规划流受控组件
  jobId, // 任务 ID
  requirementText, // 需求文本
  autoCreate, // 免确认标记
  plannerProfileIdOverride, // 可选 Planner Profile ID
  onEvent, // 事件派发回调
  onDisconnected, // 断连派发回调
}: AiPlanWatcherProps) { // 组件主体
  const terminalReceivedRef = useRef(false); // 标记是否已收到终态事件，区分正常结束与异常断连
  const reportedErrorRef = useRef(false); // 避免同一订阅重复上报断连
  const input = useMemo( // 稳定订阅入参对象引用，防止重渲染引发重复订阅
    () => ({
      jobId, // 绑定任务 ID
      requirementText, // 绑定需求文本快照
      autoCreate, // 绑定免确认快照
      ...(plannerProfileIdOverride ? { plannerProfileIdOverride } : {}), // 非空时附带 Profile 覆写
    }),
    [autoCreate, jobId, plannerProfileIdOverride, requirementText], // 仅随本次任务快照变化
  ); // 结束订阅入参记忆化

  const handleEvent = useCallback( // 包装事件回调并记录终态到达
    (event: AiPlanEvent) => {
      if (event.type === "plan_ready" || event.type === "cancelled" || event.type === "failed") { // 识别三类终态事件
        terminalReceivedRef.current = true; // 标记已收到权威终态
      } // 结束终态判定
      onEvent(event); // 上报父级状态机
    },
    [onEvent], // 依赖外部回调
  ); // 结束事件处理

  const subState = useSubscription(aiPlanWatchSubscription, input, handleEvent); // 严格通过顶层 SDK 挂载流订阅

  useEffect(() => { // 监听订阅链路异常或非终态意外关闭
    if (reportedErrorRef.current || terminalReceivedRef.current) return; // 已收终态或已报错误时不重复处理
    if (subState.status === "error") { // 捕获底层订阅错误
      reportedErrorRef.current = true; // 置位防重
      onDisconnected(subState.error?.message || "规划连接发生异常，请重试（已保留全部输入）"); // 通知父级退回输入态并保留草稿
    } else if (subState.status === "closed") { // 服务端流未下发终态即关闭
      reportedErrorRef.current = true; // 置位防重
      onDisconnected("规划流提前结束，请重试规划（已保留全部输入）"); // 提示用户手动重试
    } // 结束状态判定
  }, [onDisconnected, subState]); // 监听订阅状态变化

  return null; // 纯副作用订阅挂件不输出可见节点
} // 结束 AiPlanWatcher

interface AiProvisionWatcherProps { // 落盘订阅受控监听子组件 Props
  readonly jobId: string; // 当前活跃落盘任务 ID
  readonly plan: WorkspacePlan; // 提交瞬间锁定的规划方案快照
  readonly startLead: boolean; // 提交瞬间锁定的 Lead 启动开关
  readonly leadProfileIdOverride: string | null; // 提交瞬间锁定的 Lead Profile 覆写
  readonly onEvent: (event: AiProvisionEvent) => void; // 落盘事件回调
  readonly onDisconnected: (message?: string) => void; // 落盘断连回调
} // 结束落盘监听 Props

/** 受控落盘流订阅组件：仅在 `activeProvisionJobId` 非空时挂载，使用提交快照防止重订阅。 */
function AiProvisionWatcher({ // 落盘流受控组件
  jobId, // 任务 ID
  plan, // 锁定方案快照
  startLead, // 是否启动 Lead
  leadProfileIdOverride, // 可选 Lead Profile ID
  onEvent, // 事件回调
  onDisconnected, // 断连回调
}: AiProvisionWatcherProps) { // 组件主体
  const terminalReceivedRef = useRef(false); // 标记是否已收到 completed/rolled_back 终态
  const reportedErrorRef = useRef(false); // 防止重复上报断连
  const input = useMemo( // 稳定订阅入参引用，严禁编辑导致重复触发落盘
    () => ({
      jobId, // 绑定唯一落盘任务 ID
      plan, // 绑定提交方案快照
      startLead, // 绑定 Lead 启动开关
      ...(leadProfileIdOverride ? { leadProfileIdOverride } : {}), // 非空时附带 Lead Profile 覆写
    }),
    [jobId, leadProfileIdOverride, plan, startLead], // 仅随任务快照变化
  ); // 结束订阅入参记忆化

  const handleEvent = useCallback( // 包装落盘事件回调并标记终态
    (event: AiProvisionEvent) => {
      if (event.type === "completed" || event.type === "rolled_back") { // 识别两类落盘终态
        terminalReceivedRef.current = true; // 标记已收到终态
      } // 结束终态判定
      onEvent(event); // 上报父级状态机
    },
    [onEvent], // 依赖外部回调
  ); // 结束回调封装

  const subState = useSubscription(aiProvisionWatchSubscription, input, handleEvent); // 严格通过顶层 SDK 挂载落盘流订阅

  useEffect(() => { // 监听落盘期间异常断连（绝不自动重提，提示核实侧边栏）
    if (reportedErrorRef.current || terminalReceivedRef.current) return; // 已达终态或已报错误时忽略
    if (subState.status === "error") { // 订阅抛出错误
      reportedErrorRef.current = true; // 置位防重
      onDisconnected(subState.error?.message || "落盘连接异常中断，请刷新侧边栏核实工作区是否已创建（请勿盲目重复提交）"); // 给出不确定状态提示
    } else if (subState.status === "closed") { // 未收终态即断流
      reportedErrorRef.current = true; // 置位防重
      onDisconnected("落盘流提前断开，请刷新侧边栏核实工作区是否已创建（请勿盲目重复提交）"); // 给出不确定状态提示
    } // 结束状态分支
  }, [onDisconnected, subState]); // 依赖订阅状态

  return null; // 纯副作用挂件无 UI
} // 结束 AiProvisionWatcher

export interface AiJobSubscriptionHostProps { // 改动原因：定义提升至模式切换之外的活跃订阅宿主 Props（CR-P1-02）；业务背景：在 CreateWorkspaceScreen 顶层常驻持有规划与落盘订阅，切换「手动配置」不再卸载订阅或丢失终态；影响范围：AiWorkspacePanel.tsx、CreateWorkspaceScreen.tsx
  readonly state: AiWorkspaceWizardState; // 受控 AI 向导状态（含持久化 activePlanSnapshot / activeProvisionSnapshot）
  readonly dispatch: Dispatch<AiWorkspaceAction>; // 状态机派发器
} // 结束 AiJobSubscriptionHostProps

/**
 * 改动原因：新增无 UI 活跃任务订阅宿主组件 `AiJobSubscriptionHost`（CR-P1-02）。
 * 业务背景：挂载在模式切换分支之外，规划或落盘期间用户点击「手动配置」时订阅不断连、快照不丢失，且终态事件严格唯一消费。
 * 影响范围：client/wizard/AiWorkspacePanel.tsx、client/wizard/CreateWorkspaceScreen.tsx。
 */
export function AiJobSubscriptionHost({ state, dispatch }: AiJobSubscriptionHostProps) { // 导出顶层 AI 订阅宿主组件
  const activePlanSnap = state.activePlanSnapshot; // 读取持久化规划任务快照
  const activeProvisionSnap = state.activeProvisionSnapshot; // 读取持久化落盘任务快照

  const handlePlanEvent = useCallback( // 规划订阅事件回调（命中 D-02 免确认直建时由 reducer 原子切换至落盘快照）
    (event: AiPlanEvent) => {
      const lockedAutoCreate = activePlanSnap?.autoCreate ?? state.autoCreate; // 沿用提交瞬间锁定的免确认开关
      if (event.type === "plan_ready" && lockedAutoCreate && event.gate.targetState === "Provisioning") { // D-02 免确认 0 阻断直建
        const provJobId = createAiJobId("prov"); // 生成唯一落盘任务 ID
        dispatch({ type: "PLAN_EVENT", event, autoProvisionJobId: provJobId }); // 原子切换至 Provisioning 并锁定落盘快照
        return; // 提前返回
      } // 结束免确认直建分支
      dispatch({ type: "PLAN_EVENT", event }); // 常规规划事件派发状态机
    },
    [activePlanSnap?.autoCreate, dispatch, state.autoCreate], // 依赖锁定快照与派发器
  ); // 结束 handlePlanEvent

  const handlePlanDisconnected = useCallback( // 规划断连回调
    (message?: string) => {
      dispatch({ type: "PLAN_DISCONNECTED", message }); // 退回 InputReady 并保留全部输入草稿
    },
    [dispatch], // 依赖 dispatch
  ); // 结束 handlePlanDisconnected

  const handleProvisionEvent = useCallback( // 落盘事件回调
    (event: AiProvisionEvent) => {
      dispatch({ type: "PROVISION_EVENT", event }); // 交由纯状态机更新阶段、分界点、完成或回滚态
    },
    [dispatch], // 依赖 dispatch
  ); // 结束 handleProvisionEvent

  const handleProvisionDisconnected = useCallback( // 落盘断连回调
    (message?: string) => {
      dispatch({ type: "PROVISION_DISCONNECTED", message }); // 记录断连不确定提示（严禁自动重提）
    },
    [dispatch], // 依赖 dispatch
  ); // 结束 handleProvisionDisconnected

  return ( // 仅按持久化快照挂载受控订阅挂件，脱离面板显隐与模式切换生命周期
    <>
      {activePlanSnap ? ( // 仅存在活跃规划任务快照时挂载规划订阅
        <AiPlanWatcher
          key={activePlanSnap.jobId} // 切换任务 ID 才重建订阅实例
          jobId={activePlanSnap.jobId} // 规划任务 ID
          requirementText={activePlanSnap.requirementText} // 锁定需求快照
          autoCreate={activePlanSnap.autoCreate} // 锁定免确认快照
          plannerProfileIdOverride={activePlanSnap.plannerProfileIdOverride} // 锁定 Profile 覆写快照
          onEvent={handlePlanEvent} // 规划事件回调
          onDisconnected={handlePlanDisconnected} // 断连回调
        />
      ) : null}
      {activeProvisionSnap ? ( // 仅存在活跃落盘任务快照时挂载落盘订阅
        <AiProvisionWatcher
          key={activeProvisionSnap.jobId} // 切换任务 ID 才重建订阅实例
          jobId={activeProvisionSnap.jobId} // 落盘任务 ID
          plan={activeProvisionSnap.plan} // 锁定方案快照
          startLead={activeProvisionSnap.startLead} // 锁定 Lead 开关快照
          leadProfileIdOverride={activeProvisionSnap.leadProfileIdOverride} // 锁定 Lead Profile 快照
          onEvent={handleProvisionEvent} // 落盘事件回调
          onDisconnected={handleProvisionDisconnected} // 断连回调
        />
      ) : null}
    </>
  ); // 结束订阅宿主渲染
} // 结束 AiJobSubscriptionHost

interface RegisteredRepoAddRowProps { // 添加已注册仓库行 Props
  readonly projectRef: ProjectRef; // 宿主项目引用
  readonly existingRoots: ReadonlySet<string>; // 方案中已存在的仓根集合
  readonly existingAliases: readonly string[]; // 方案中已使用的别名集合
  readonly defaultBranch: string; // 新增仓默认目标分支
  readonly theme: PluginScreenProps["theme"]; // 宿主主题色板
  readonly onAdd: (repo: WorkspacePlanRepo) => void; // 加入方案回调
} // 结束添加仓库行 Props

/** 预览页「添加已注册仓库」单行项：通过 `useProject` 订阅元数据并支持一键追加进方案。 */
function RegisteredRepoAddRow({ // 预览页追加仓库行组件
  projectRef, // 项目引用
  existingRoots, // 已存在仓根集合
  existingAliases, // 已有别名列表
  defaultBranch, // 默认工作分支名
  theme, // 主题
  onAdd, // 追加回调
}: RegisteredRepoAddRowProps) { // 组件主体
  const project = useProject(projectRef); // 读取实时项目快照
  if (!project) return null; // 快照未就绪时跳过渲染
  const alreadyAdded = existingRoots.has(project.rootPath); // 判断该仓是否已在方案中

  return ( // 渲染单条可追加仓库行
    <View
      style={[
        styles.addRepoRow, // 行样式
        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }, // 边框与底色
      ]}
    >
      <View style={styles.flexOne}>
        <Text style={[styles.itemTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
          {project.displayName}
        </Text>
        <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
          {project.rootPath}
        </Text>
      </View>
      <Pressable
        disabled={alreadyAdded} // 已在方案中时禁用重复添加
        onPress={() => { // 点击构造合法 WorkspacePlanRepo 追加进方案
          const alias = suggestUniqueAlias(project.rootPath, existingAliases); // 生成不重复子仓别名
          onAdd({ // 派发追加仓库结构
            key: `registered-${projectRef.id}`, // 稳定唯一键
            selected: true, // 默认勾选纳入创建
            serviceName: project.displayName, // 使用项目展示名作为服务名
            alias, // 建议别名
            sourceKind: "registered", // 明确为已注册本地仓
            projectId: projectRef.id, // 绑定宿主项目 ID
            repoRoot: project.rootPath, // 绑定本地仓根路径
            gitUrl: null, // 本地已注册仓无需远端地址
            branchMode: "branch-off", // 默认基于基线新建分支
            baseBranch: null, // 由后续服务端水合自动补齐默认基线分支
            branch: defaultBranch || "feat/workspace", // 继承方案统一目标分支
            reason: "由用户在预览页手动追加", // 记录人工追加原因
            availableLocalBranches: [], // 待水合探测填充
            availableRemoteBranches: [], // 待水合探测填充
            occupiedByWorktrees: {}, // 待水合探测填充
            blockingIssues: [], // 待水合权威校验
          }); // 结束回调参数
        }}
        accessibilityRole="button" // 按钮角色
        accessibilityLabel={alreadyAdded ? `已包含 ${project.displayName}` : `添加仓库 ${project.displayName}`} // 稳定无障碍标签
        style={[
          styles.smallPillBtn, // 小按钮样式
          {
            borderColor: alreadyAdded ? theme.colors.border : theme.colors.accent, // 区分已加入与可添加
            backgroundColor: alreadyAdded ? theme.colors.surface2 : theme.colors.surface1, // 底色
          },
        ]}
      >
        <Icon
          name={alreadyAdded ? "Check" : "Plus"} // 严格白名单图标
          size={12} // 图标尺寸
          color={alreadyAdded ? theme.colors.foregroundMuted : theme.colors.accent} // 图标色
        />
        <Text
          style={[
            styles.smallPillBtnText, // 按钮文字
            { color: alreadyAdded ? theme.colors.foregroundMuted : theme.colors.accent }, // 文字色
          ]}
        >
          {alreadyAdded ? "已在方案" : "加入"}
        </Text>
      </Pressable>
    </View>
  ); // 结束 JSX 返回
} // 结束 RegisteredRepoAddRow

export interface AiWorkspacePanelProps { // AI 向导主面板 Props（状态由 CreateWorkspaceScreen 提升以无损保留草稿）
  readonly state: AiWorkspaceWizardState; // 受控 6 态向导状态
  readonly dispatch: Dispatch<AiWorkspaceAction>; // 状态机派发器
  readonly theme: PluginScreenProps["theme"]; // 宿主主题色板
  readonly host: PluginScreenProps["host"]; // 当前目标主机摘要
  readonly navigation: PluginScreenProps["navigation"]; // 宿主导航对象（使用 openWorkspace）
  readonly projectRefs: readonly ProjectRef[]; // 当前主机已注册 Git 项目列表
  readonly aiSettings?: AiWorkspaceSettings; // 主机级 AI 默认配置（用于展示默认 Profile 提示）
  readonly focusRequestSeq?: number; // 改动原因：新增单调聚焦请求序号（QA-P1-01）；业务背景：侧栏与 Command Center 首次打开或重入 AI 模式时可靠触发需求框自动聚焦；影响范围：AiWorkspacePanel.tsx、CreateWorkspaceScreen.tsx
  readonly navigatedWorkspaceIdRef?: MutableRefObject<string | null>; // 改动原因：接收父级提升的自动导航防重 Ref（CR-P1-02）；业务背景：完成态下切换模式再切回不重复触发自动导航；影响范围：AiWorkspacePanel.tsx、CreateWorkspaceScreen.tsx
  readonly layout?: PluginScreenProps["layout"]; // 改动原因：透传宿主 layout 供 compact/移动端路由规划 Screen（CR P1-7）
  /** 可选：桌面端规划面板打开动作是否自带工作区路由跳转（默认 true 保持 Paseo 0.18.x 与单测兼容）。 */
  readonly planningPanelNavigatesWorkspace?: boolean;
  readonly onOpenPlanningPanel?: (
    workspaceId: string,
    options?: {
      readonly defer?: boolean;
      readonly layout?: PluginScreenProps["layout"] | null;
      readonly navigateViaPanel?: boolean;
      readonly hostId?: string;
    },
  ) => void; // 改动原因：接收 MRA-002 打开工作区规划面板回调；业务背景：提交后秒建空多仓并直达独立规划面板；影响范围：AiWorkspacePanel.tsx、CreateWorkspaceScreen.tsx
  /** 可选：同步通知父级 CreateWorkspaceScreen 提交创建状态，用于锁定顶部模式 Tab 防误触。 */
  readonly onStartingSessionChange?: (starting: boolean) => void;
} // 结束主面板 Props

interface WebFocusableElementLike { // 改动原因：定义无 DOM lib 依赖的最小 Web 元素聚焦接口（QA-P1-01）；业务背景：tsconfig 未启用 dom lib，通过结构化接口经 globalThis 安全执行 Web 聚焦；影响范围：AiWorkspacePanel.tsx
  readonly tagName?: string; // 标签名（TEXTAREA / INPUT）
  readonly isContentEditable?: boolean; // 是否可编辑富文本节点
  getAttribute?(name: string): string | null; // 读取 data-testid 属性
  closest?(selector: string): WebFocusableElementLike | null; // 向上匹配外层 testID 容器
  querySelector?(selector: string): WebFocusableElementLike | null; // 向下定位内部 textarea/input
  focus?(options?: { preventScroll?: boolean }): void; // 原生 DOM 聚焦方法
} // 结束 WebFocusableElementLike

interface WebDocumentLike { // 最小浏览器 document 接口（无 DOM lib 依赖）
  readonly activeElement?: WebFocusableElementLike | null; // 当前活跃焦点元素
  querySelector?(selector: string): WebFocusableElementLike | null; // 按选择器查询 DOM 节点
} // 结束 WebDocumentLike

function getWebDocument(): WebDocumentLike | null { // 安全读取当前运行时的浏览器 document 对象
  const maybeDoc = (globalThis as { document?: unknown }).document; // 从 globalThis 读取 document
  if (!maybeDoc || typeof maybeDoc !== "object") return null; // 非 Web 环境返回 null
  return maybeDoc as WebDocumentLike; // 返回最小 document 视图
} // 结束 getWebDocument

/**
 * 改动原因：实现兼容 React Native 与 Web DOM 的需求输入框聚焦工具（QA-P1-01）。
 * 业务背景：Command Center 或侧栏直达 AI 模式时宿主路由切换/弹窗关闭动画可能短暂回收焦点，需结合 RN ref.focus() 与 Web DOM 兜底确保 document.activeElement 稳定命中 ai-requirement-input。
 * 影响范围：AiWorkspacePanel.tsx InputReady 阶段自动聚焦。
 */
function focusRequirementInputElement(inputRef: NativeTextInput | null): boolean { // 尝试聚焦需求输入框并返回 Web 端是否已命中 activeElement
  if (inputRef && typeof inputRef.focus === "function") { // 优先调用 RN TextInput 原生/RNW focus()
    try { // 容错调用 focus 避免极端平台异常
      inputRef.focus(); // 触发组件实例聚焦
    } catch { // 忽略非致命聚焦异常，继续走 Web DOM 兜底
      // 静默忽略
    } // 结束异常捕获
  } // 结束 RN ref 聚焦

  const doc = getWebDocument(); // 读取浏览器 document
  if (!doc) { // 非浏览器环境仅执行 RN ref.focus() 即返回
    return Boolean(inputRef); // 返回是否已调用 ref
  } // 结束非 Web 分支

  const isTargetElement = (el: WebFocusableElementLike | null | undefined): boolean => { // 校验 DOM 节点是否为目标需求输入框
    if (!el || typeof el !== "object") return false; // 非对象直接返回
    if (el.getAttribute?.("data-testid") === "ai-requirement-input") return true; // 直接命中带 data-testid 的 textarea/input
    const hostContainer = el.closest?.('[data-testid="ai-requirement-input"]'); // 兼容外层容器挂 data-testid 而焦点落在子 textarea/input 的结构
    const upperTag = (el.tagName ?? "").toUpperCase(); // 归一化标签名
    return Boolean(hostContainer && (upperTag === "TEXTAREA" || upperTag === "INPUT")); // 确认子输入控件命中
  }; // 结束目标节点判定

  if (isTargetElement(doc.activeElement)) { // 若当前焦点已稳定命中需求输入框则直接成功
    return true; // 已聚焦
  } // 结束已聚焦早退

  // Web DOM 兜底：优先探测 ref 节点自身，再按稳定 data-testid 查找对应 textarea/input 并聚焦
  const candidates: Array<WebFocusableElementLike | null> = []; // 候选 DOM 节点列表
  if (inputRef && typeof inputRef === "object") { // 若 RNW ref 直接指向 DOM 元素则置为第一候选
    const maybeEl = inputRef as unknown as WebFocusableElementLike; // 安全窄化检查
    if (typeof maybeEl.focus === "function") { // 确认具备 DOM focus 方法
      candidates.push(maybeEl); // 加入候选
    } // 结束方法检查
  } // 结束 ref 节点检查
  const byTestId = doc.querySelector?.('[data-testid="ai-requirement-input"]') ?? null; // 按稳定 testID 查找对应 DOM 节点
  if (byTestId) { // 命中 testID 节点
    const upperTag = (byTestId.tagName ?? "").toUpperCase(); // 归一化标签名
    if (upperTag === "TEXTAREA" || upperTag === "INPUT") { // 节点自身即输入控件
      candidates.push(byTestId); // 加入候选
    } else { // 若 testID 在包装器上，查找内部输入控件
      const nestedInput = byTestId.querySelector?.("textarea, input") ?? null; // 查找内部 textarea/input
      if (nestedInput) { // 命中内部输入控件
        candidates.push(nestedInput); // 加入候选
      } // 结束内部控件检查
    } // 结束标签分支
  } // 结束 testID 查找

  for (const el of candidates) { // 逐一尝试 Web 原生聚焦
    if (!el || typeof el.focus !== "function") continue; // 跳过不可聚焦项
    try { // 优先使用 preventScroll 避免页面跳动
      el.focus({ preventScroll: true }); // 执行 Web DOM 聚焦
    } catch { // 兼容不支持 FocusOptions 的旧环境
      el.focus(); // 回退无参 focus
    } // 结束异常捕获
    if (isTargetElement(doc.activeElement)) { // 验证 document.activeElement 是否确实命中
      return true; // 聚焦成功
    } // 结束命中校验
  } // 结束候选遍历

  return isTargetElement(doc.activeElement); // 返回最终焦点命中状态
} // 结束 focusRequirementInputElement

/**
 * MRA-001 AI 智能生成工作区完整面板：承载 6 态流转、实时阶段流、预览编辑、250ms 防抖水合、取消回滚与分界点后 Lead 重发。
 */
export function AiWorkspacePanel({ // 导出 AI 工作区向导面板组件
  state, // 受控向导状态
  dispatch, // 状态机派发器
  theme, // 主题
  host, // 当前主机
  layout, // 宿主布局（桌面端 vs compact/移动端）
  planningPanelNavigatesWorkspace = true,
  navigation, // 宿主导航
  projectRefs, // 已注册项目引用
  aiSettings, // 主机级 AI 默认设置
  focusRequestSeq = 0, // 改动原因：接收外部聚焦触发序号（QA-P1-01）；业务背景：重入 AI 模式时同步补焦；影响范围：AiWorkspacePanel.tsx
  navigatedWorkspaceIdRef: externalNavigatedWorkspaceIdRef, // 改动原因：接入父级防重导航 Ref（CR-P1-02）；业务背景：切模式切回时不重复触发自动导航；影响范围：AiWorkspacePanel.tsx
  onOpenPlanningPanel, // 改动原因：解构 MRA-002 独立规划面板打开回调；业务背景：秒建工作区后同步切换工作区与右侧规划面板；影响范围：AiWorkspacePanel.tsx
  onStartingSessionChange,
}: AiWorkspacePanelProps) { // 组件主体开始
  const paseo = usePaseo(); // 读取宿主 Paseo API 用于加载可用 Provider/Profile
  const queryClient = useQueryClient(); // 用于秒建空多仓后立即失效侧栏列表缓存
  const toast = useToast(); // 轻提示句柄
  const startSessionPlanningRpc = useRpc(startAiSessionPlanningRpc); // 绑定 MRA-002 秒建空多仓规划 RPC
  const hydratePlanRpc = useRpc(aiPlanHydrateRpc); // 绑定确定性水合 RPC
  const cancelJobRpc = useRpc(aiCancelJobRpc); // 绑定幂等取消任务 RPC
  const resendLeadRpc = useRpc(aiResendLeadRpc); // 绑定分界点后幂等重发 Lead RPC

  const [availableProfiles, setAvailableProfiles] = useState<readonly AgentProfileLike[]>([]); // 当前主机可用预设 Profile 列表
  const [profilesLoaded, setProfilesLoaded] = useState(false); // Profile 加载完成标记
  const [addRepoPickerOpen, setAddRepoPickerOpen] = useState(false); // 预览页「添加已注册仓库」展开态
  const [startingSessionPlan, setStartingSessionPlan] = useState(false); // MRA-002 秒建提交中状态
  const startingSessionRef = useRef(false); // 同步防重入提交锁

  useEffect(() => {
    onStartingSessionChange?.(startingSessionPlan);
  }, [onStartingSessionChange, startingSessionPlan]);

  useEffect(() => {
    return () => {
      onStartingSessionChange?.(false);
    };
  }, [onStartingSessionChange]);

  // 遵循 async-ui-stale-write-guard：记录挂载状态、需求输入框 Ref 与已自动跳转工作区 ID 防重复导航（CR-P1-02：活跃订阅快照与 watcher 已提升至 AiJobSubscriptionHost）
  const mountedRef = useRef(true); // 挂载守卫 Ref
  const requirementInputRef = useRef<NativeTextInput | null>(null); // 改动原因：绑定需求输入框 Ref（QA-P1-01）；业务背景：进入 InputReady 态时通过 ref + Web DOM 兜底可靠聚焦；影响范围：AiWorkspacePanel.tsx
  const localNavigatedWorkspaceIdRef = useRef<string | null>(null); // 本地自动导航防重兜底 Ref
  const navigatedWorkspaceIdRef = externalNavigatedWorkspaceIdRef ?? localNavigatedWorkspaceIdRef; // 优先使用父级防重 Ref 跨越模式切换生命周期
  useEffect(() => { // 维护卸载守卫
    mountedRef.current = true; // 标记已挂载
    return () => { // 卸载清理
      mountedRef.current = false; // 阻断卸载后异步写状态
    }; // 结束清理函数
  }, []); // 仅挂载/卸载执行

  // 改动原因：进入 AI 模式 / InputReady 态（含首次直达、Command Center 重入与切回 AI 模式）自动聚焦需求输入框（QA-P1-01）；业务背景：结合首帧 focus + requestAnimationFrame + 短延时兜底对抗宿主路由切换/弹窗关闭后的焦点回收，且完整清理定时器防卸载泄漏；影响范围：AiWorkspacePanel.tsx
  useEffect(() => { // 监听 InputReady 挂载与外部聚焦触发序号
    if (state.phase !== "InputReady") return; // 仅在需求输入阶段自动聚焦
    let disposed = false; // 本轮聚焦副作用作废标志
    let rafId: number | null = null; // 动画帧句柄
    const timers: Array<ReturnType<typeof setTimeout>> = []; // 短延时兜底定时器集合

    const tryFocusIfAppropriate = (isDelayedRetry: boolean): boolean => { // 安全执行聚焦并在用户已切换至其他输入控件时不强行抢焦
      if (disposed || !mountedRef.current) return true; // 已卸载或阶段切换直接终止
      const doc = getWebDocument(); // 无 DOM lib 依赖地读取浏览器 document
      if (isDelayedRetry && doc) { // 延迟兜底时检测用户是否已主动点入其他可编辑控件
        const active = doc.activeElement; // 当前活跃焦点元素
        const upperTag = (active?.tagName ?? "").toUpperCase(); // 归一化标签名
        const isOtherEditable =
          Boolean(active) &&
          (upperTag === "INPUT" || upperTag === "TEXTAREA" || active?.isContentEditable === true) &&
          active?.getAttribute?.("data-testid") !== "ai-requirement-input"; // 排除目标需求框本身
        if (isOtherEditable) return true; // 用户已主动聚焦其他输入控件，尊重用户操作不抢焦
      } // 结束防抢焦判定
      return focusRequirementInputElement(requirementInputRef.current); // 执行 RN + Web 双路径聚焦
    }; // 结束 tryFocusIfAppropriate

    tryFocusIfAppropriate(false); // 挂载/切换后立即首轮聚焦
    if (typeof requestAnimationFrame === "function") { // 下一帧补焦以应对布局挂载完成时机
      rafId = requestAnimationFrame(() => { // 帧后回调
        tryFocusIfAppropriate(true); // 帧后检查并补焦
      }); // 结束 rAF
    } // 结束 rAF 判断
    for (const delayMs of [60, 180]) { // 短延时双兜底，覆盖 Command Center 关闭动画释放焦点后的延迟窗口
      const handle = setTimeout(() => { // 注册短延时补焦
        tryFocusIfAppropriate(true); // 未命中时执行补焦
      }, delayMs); // 60ms / 180ms 轻量检查
      timers.push(handle); // 登记句柄供清理
    } // 结束定时器注册

    return () => { // 离开 InputReady 或组件卸载时彻底清理全部回调
      disposed = true; // 置位作废标志
      if (rafId !== null && typeof cancelAnimationFrame === "function") { // 清理未触发的动画帧
        cancelAnimationFrame(rafId); // 取消 rAF
      } // 结束 rAF 清理
      for (const handle of timers) { // 清理全部未触发的定时器
        clearTimeout(handle); // 释放定时器句柄
      } // 结束定时器清理
    }; // 结束清理函数
  }, [focusRequestSeq, state.phase]); // 依赖聚焦请求序号与向导阶段

  // 加载当前主机可用 Profiles：并发调用 config.get() + providers.snapshot() + filterAvailableProviders/filterAvailableProfiles
  useEffect(() => { // 挂载或切换主机时拉取可用 Profile 列表
    let cancelled = false; // 局部取消标志
    void (async () => { // 异步并发加载
      try { // 容错拉取宿主配置与 Provider 快照
        const [snapshot, availability, daemonConfig] = await Promise.all([
          paseo.providers.snapshot({}).catch(() => null), // 拉取 Provider 快照
          paseo.providers.listAvailable?.().catch(() => null) ?? Promise.resolve(null), // 兼容可用性列表
          paseo.config?.get?.().catch(() => null) ?? Promise.resolve(null), // 拉取 daemon agentProfiles 配置
        ]); // 结束并发请求
        if (cancelled || !mountedRef.current) return; // 已卸载或取消直接丢弃
        const usableProviders = filterAvailableProviders(snapshot?.entries ?? [], availability?.providers ?? null); // 过滤可用 Provider
        const usableProfiles = filterAvailableProfiles(daemonConfig?.config?.agentProfiles, usableProviders); // 过滤可用 Profile
        setAvailableProfiles(usableProfiles); // 写入可用 Profile 列表
      } catch { // 拉取失败时降级为空列表（不影响默认自动选择）
        if (!cancelled && mountedRef.current) setAvailableProfiles([]); // 清空回退
      } finally { // 标记加载完毕
        if (!cancelled && mountedRef.current) setProfilesLoaded(true); // 完成加载态
      } // 结束异常捕获
    })(); // 立即执行
    return () => { // 依赖变化或卸载时作废
      cancelled = true; // 置位取消
    }; // 结束清理
  }, [host.id, paseo]); // 依赖当前主机与 paseo 客户端实例

  // 预览页编辑后 250ms 防抖触发服务端确定性水合预检（附带 hydrateRevision 乱序防护）
  const runHydrate = useCallback( // 封装单次确定性水合调用（供防抖与手动按钮共用）
    async (planToHydrate: WorkspacePlan, revision: number, autoCreateFlag: boolean) => {
      dispatch({ type: "HYDRATE_STARTED", revision }); // 标记当前版本号进入水合加载态
      try { // 调用服务端 aiPlanHydrateRpc
        const result = await hydratePlanRpc({ plan: planToHydrate, autoCreate: autoCreateFlag }); // 发起权威水合预检
        if (!mountedRef.current) return; // 已卸载直接丢弃
        dispatch({ type: "HYDRATE_SUCCEEDED", revision, plan: result.plan, gate: result.gate }); // 写入权威方案与门控（旧版本号由 reducer 丢弃）
      } catch (err) { // 捕获 RPC 异常
        if (!mountedRef.current) return; // 已卸载直接丢弃
        const msg = err instanceof Error ? err.message : String(err); // 提取错误消息
        dispatch({ type: "HYDRATE_FAILED", revision, error: msg || "预检水合失败，请点击重新预检" }); // 写入失败态保留重试入口
      } // 结束异常捕获
    },
    [dispatch, hydratePlanRpc], // 依赖 dispatch 与 RPC 句柄
  ); // 结束 runHydrate

  useEffect(() => { // 监听预览态编辑脏标记并执行 250ms 防抖水合
    if (!state.dirtySinceHydrate || !state.plan) return; // 无未同步编辑时跳过
    if (state.phase !== "PreviewReady" && state.phase !== "PreviewBlocked") return; // 仅在预览态自动水合
    const targetPlan = state.plan; // 锁定本次待水合方案
    const targetRevision = state.hydrateRevision; // 锁定本次编辑版本号
    const targetAutoCreate = state.autoCreate; // 锁定当前免确认标志
    const timer = setTimeout(() => { // 250ms 防抖避免连续输入高频触发 ls-remote
      void runHydrate(targetPlan, targetRevision, targetAutoCreate); // 发起水合预检
    }, 250); // 250ms 防抖窗口
    return () => { // 新编辑到达或卸载时取消旧定时器
      clearTimeout(timer); // 清理定时器
    }; // 结束清理
  }, [runHydrate, state.autoCreate, state.dirtySinceHydrate, state.hydrateRevision, state.phase, state.plan]); // 监听编辑版本变化

  // 终态自动跳转工作区：无非阻断 Lead 告警时自动调用 navigation.openWorkspace，有告警则停留在 Done 展示重发入口
  const leadBannerText = useMemo(() => getPostCommitLeadBanner(state.doneResult), [state.doneResult]); // 计算分界点后 Lead 告警文案
  useEffect(() => { // 监听工作区创建完成态执行单次自动跳转
    if (state.phase !== "Done" || !state.doneResult) return; // 未完成时跳过
    if (leadBannerText) return; // 存在分界点后 Lead 告警时停留展示告警与重发按钮
    const wsId = state.doneResult.workspaceId; // 读取已提交工作区 ID
    const target = buildOpenWorkspaceTarget(wsId, host.id); // 改动原因：统一经纯函数构造与手动创建 100% 一致的导航实参（CR-P1-01）；业务背景：锁死 workspaceId 与 serverId 传参边界；影响范围：AiWorkspacePanel.tsx
    if (!target || navigatedWorkspaceIdRef.current === target.workspaceId) return; // 防止空坐标或重复导航
    navigatedWorkspaceIdRef.current = target.workspaceId; // 记录已导航工作区 ID
    navigation?.openWorkspace(target); // 严格使用与手动创建一致的 { workspaceId, serverId } 调用宿主导航
  }, [host.id, leadBannerText, navigatedWorkspaceIdRef, navigation, state.doneResult, state.phase]); // 依赖终态结果与导航句柄

  // MRA-002：提交需求改为秒建空多仓工作区并立即跳转，不再卡在阻塞等待模态
  const handleStartPlan = useCallback(async () => {
    if (startingSessionRef.current) return;
    const check = validateRequirementText(state.requirementText); // 复核 R-01 边界
    if (!check.valid) { // 不合法给出轻提示
      toast.error(check.message ?? "请检查需求内容"); // 展示中文阻断原因
      return; // 阻断提交
    } // 结束校验
    startingSessionRef.current = true;
    setStartingSessionPlan(true);
    try {
      const result = await startSessionPlanningRpc({
        requirementText: check.trimmedText,
        ...(state.plannerProfileIdOverride
          ? { plannerProfileIdOverride: state.plannerProfileIdOverride }
          : {}),
      });
      if (!mountedRef.current) return;
      void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
      const target = buildOpenWorkspaceTarget(result.workspaceId, host.id);
      const useScreenMode = shouldRoutePlanningToScreen(layout);
      const shouldNavigateViaPanel = shouldDelegateWorkspaceNavigationToPlanningPanel({
        useScreenMode,
        hasOpenPlanningPanel: Boolean(onOpenPlanningPanel),
        planningPanelNavigatesWorkspace,
      });
      if (target) {
        navigatedWorkspaceIdRef.current = target.workspaceId;
        // 仅在宿主 openPanel 自带跳转（Paseo 0.18.x）时跳过 openWorkspace；Paseo 0.19+/0.22.1 workspaceLayout 仅开面板不跳转
        if (!shouldNavigateViaPanel) {
          navigation?.openWorkspace(target);
        }
      }
      // 改动原因：openWorkspace/openPanel 后 CreateWorkspaceScreen 可能立即卸载，委托生命周期持久的 index.client.tsx 单跳调度与稳态看门狗（CR P1-4 + QA TC-MRA002-01/04 + CR P1-7）
      onOpenPlanningPanel?.(result.workspaceId, {
        defer: true,
        layout,
        navigateViaPanel: shouldNavigateViaPanel,
        hostId: host.id,
      });
      dispatch({ type: "SET_REQUIREMENT_TEXT", text: "" });
      toast.show("已创建空多仓工作区并启动只读规划会话", { variant: "success" });
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg || "创建空多仓规划工作区失败");
    } finally {
      startingSessionRef.current = false;
      if (mountedRef.current) setStartingSessionPlan(false);
    }
  }, [
    dispatch,
    host.id,
    layout,
    navigatedWorkspaceIdRef,
    navigation,
    onOpenPlanningPanel,
    planningPanelNavigatesWorkspace,
    queryClient,
    startSessionPlanningRpc,
    state.plannerProfileIdOverride,
    state.requirementText,
    toast,
  ]);

  // 取消活跃规划任务
  const handleCancelPlan = useCallback(async () => { // 点击取消规划
    const jobId = state.activePlanJobId; // 读取活跃规划任务 ID
    if (!jobId || state.cancellingPlan) return; // 无任务或取消中忽略
    dispatch({ type: "MARK_PLAN_CANCELLING" }); // 置取消受理态
    try { // 调用后端幂等取消 RPC
      await cancelJobRpc({ jobId }); // 请求取消规划任务
    } catch (err) { // 取消 RPC 失败时提示但不强行丢失状态
      toast.error(err instanceof Error ? err.message : "取消规划请求失败"); // 提示异常
    } // 结束异常捕获
  }, [cancelJobRpc, dispatch, state.activePlanJobId, state.cancellingPlan, toast]); // 依赖任务 ID 与 RPC

  // 点击确认创建工作区（仅在 0 阻断且已完成最新水合时放行；快照由 reducer 原子锁定并交由顶层 AiJobSubscriptionHost 挂载，CR-P1-02）
  const handleConfirmCreate = useCallback(() => { // 手动确认进入 Provisioning
    if (!canConfirmProvision(state) || !state.plan) return; // 严格门控校验
    const provJobId = createAiJobId("prov"); // 生成唯一落盘任务 ID
    dispatch({ type: "START_PROVISION", jobId: provJobId }); // 进入 Provisioning 并持久化落盘快照
  }, [dispatch, state]); // 依赖完整向导状态

  // 取消活跃落盘任务
  const handleCancelProvision = useCallback(async () => { // 点击取消落盘
    const jobId = state.activeProvisionJobId; // 读取活跃落盘任务 ID
    if (!jobId || state.cancellingProvision) return; // 无活跃任务或取消中忽略
    dispatch({ type: "MARK_PROVISION_CANCELLING" }); // 置取消中态
    try { // 调用后端取消 RPC
      const res = await cancelJobRpc({ jobId }); // 请求取消（分界点前回滚、分界点后仅取消 Lead）
      if (res.state === "post_commit_lead_only") { // 已越过分界点给予明确反馈
        toast.show("工作区已创建，仅取消后续 Lead 自动发送", { variant: "info" }); // 告知不会回滚已建工作区
      } // 结束分界点后分支提示
    } catch (err) { // 取消 RPC 失败提示
      toast.error(err instanceof Error ? err.message : "取消创建请求失败"); // 展示错误提示
    } // 结束异常捕获
  }, [cancelJobRpc, dispatch, state.activeProvisionJobId, state.cancellingProvision, toast]); // 依赖任务 ID

  // 分界点后单点幂等重发首条 Lead 需求消息（复用同一 leadAgentId 与固定 leadMessageId）
  const handleResendLead = useCallback(async () => { // 重试发送 Lead 首条需求消息
    const res = state.doneResult; // 读取完成态结果
    if (!canResendLead(state) || !res || !res.leadAgentId || !res.leadMessageId) return; // 严格校验可重发条件
    dispatch({ type: "RESEND_LEAD_STARTED" }); // 标记重发中
    try { // 调用后端单点幂等重发 RPC
      const out = await resendLeadRpc({
        workspaceId: res.workspaceId, // 已提交工作区 ID
        leadAgentId: res.leadAgentId, // 唯一 Lead Agent ID
        messageId: res.leadMessageId, // 固定幂等消息 ID
      }); // 结束 RPC 调用
      if (!mountedRef.current) return; // 已卸载丢弃
      dispatch({ type: "RESEND_LEAD_FINISHED", sent: out.sent, error: out.error }); // 写回重发结果
      if (out.sent) { // 送达成功给予轻提示
        toast.show("首条需求消息已重新送达 Lead 会话", { variant: "success" }); // 成功提示
      } else { // 未送达提示脱敏原因
        toast.error(out.error ?? "重新发送失败，请稍后再试或进入工作区手动开始"); // 失败提示
      } // 结束结果提示
    } catch (err) { // RPC 抛错兜底
      if (!mountedRef.current) return; // 已卸载丢弃
      const msg = err instanceof Error ? err.message : String(err); // 提取错误文本
      dispatch({ type: "RESEND_LEAD_FINISHED", sent: false, error: msg || "重发请求失败" }); // 写回错误
      toast.error(msg || "重发请求失败"); // 轻提示
    } // 结束异常捕获
  }, [dispatch, resendLeadRpc, state, toast]); // 依赖完成态与 RPC

  // 打开已创建工作区（严格使用与手动创建一致的 navigation.openWorkspace 目标参数，CR-P1-01）
  const handleOpenCreatedWorkspace = useCallback( // 手动点击打开工作区
    (workspaceId: string) => {
      const target = buildOpenWorkspaceTarget(workspaceId, host.id); // 构造标准 { workspaceId, serverId } 参数
      if (!target) return; // 防御空工作区或主机 ID
      navigation?.openWorkspace(target); // 严格遵循宿主工作区导航契约
    },
    [host.id, navigation], // 依赖主机 ID 与导航函数
  ); // 结束打开回调

  const reqValidation = useMemo(() => validateRequirementText(state.requirementText), [state.requirementText]); // 实时计算需求文本长度与合法性
  const isPureExternalLink = useMemo(
    () => isPureExternalLinkRequirement(state.requirementText),
    [state.requirementText],
  );
  const submitPlanEnabled = canSubmitPlan(state) && !startingSessionPlan; // 是否可提交规划（含秒建提交中防重）
  const confirmCreateEnabled = canConfirmProvision(state); // 是否可确认创建
  const resendLeadEnabled = canResendLead(state); // 是否可重发 Lead
  const selectedRepoCount = state.plan ? state.plan.repos.filter((r) => r.selected).length : 0; // 已选仓库计数
  const existingRepoRoots = useMemo( // 收集方案中已存在的本地仓根集合用于追加去重
    () => new Set((state.plan?.repos ?? []).map((r) => r.repoRoot).filter((v): v is string => Boolean(v))),
    [state.plan],
  ); // 结束仓根集合
  const existingAliases = useMemo( // 收集方案中已有别名列表供新追加仓避重
    () => (state.plan?.repos ?? []).map((r) => r.alias).filter(Boolean),
    [state.plan],
  ); // 结束别名列表
  const defaultNewRepoBranch = state.plan?.repos[0]?.branch || (state.plan?.slug ? `feat/${state.plan.slug}` : "feat/workspace"); // 新增仓默认工作分支

  // 辅助渲染 Profile 覆写选择器胶囊行（供 Planner 与 Lead 覆写复用）
  const renderProfileSelector = ( // 渲染单组可选 Profile 选择器
    label: string, // 字段中文名
    selectedId: string | null, // 当前按次覆写 ID（null 表示沿用默认）
    defaultSettingId: string | null | undefined, // 插件设置中的默认 ID
    onSelect: (profileId: string | null) => void, // 选中变更回调
    testIdPrefix: string, // E2E 稳定前缀
  ) => ( // 返回 JSX
    <View style={styles.fieldGroup}>
      <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
        {label}
        {defaultSettingId ? `（默认设置：${defaultSettingId}）` : "（默认自动选择可用 Profile）"}
      </Text>
      <View style={styles.chipWrap}>
        <Pressable
          testID={`${testIdPrefix}-auto`} // 自动/沿用默认选项 testID
          onPress={() => onSelect(null)} // 清空按次覆写
          accessibilityRole="button" // 按钮角色
          accessibilityLabel={`${label} 沿用默认`} // 无障碍名
          style={[
            styles.chip, // 胶囊样式
            {
              borderColor: selectedId === null ? theme.colors.accent : theme.colors.border, // 选中高亮边框
              backgroundColor: selectedId === null ? theme.colors.surface2 : theme.colors.surface0, // 底色
            },
          ]}
        >
          <Text
            style={[
              styles.chipText, // 文字样式
              { color: selectedId === null ? theme.colors.accent : theme.colors.foreground }, // 颜色
            ]}
          >
            沿用默认
          </Text>
        </Pressable>
        {availableProfiles.map((profile) => { // 逐项渲染可用 Profile
          const active = selectedId === profile.id; // 判断是否选中
          return ( // 返回单个 Profile 胶囊
            <Pressable
              key={profile.id} // 唯一键
              testID={`${testIdPrefix}-${profile.id}`} // 稳定 testID
              onPress={() => onSelect(profile.id)} // 写入按次覆写
              accessibilityRole="button" // 按钮角色
              accessibilityLabel={`${label} ${profile.name}`} // 无障碍名
              style={[
                styles.chip, // 胶囊样式
                {
                  borderColor: active ? theme.colors.accent : theme.colors.border, // 高亮边框
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0, // 高亮底色
                },
              ]}
            >
              <Text style={[styles.chipText, { color: active ? theme.colors.accent : theme.colors.foreground }]}>
                {profile.name} ({profile.provider})
              </Text>
            </Pressable>
          ); // 结束单个胶囊
        })}
        {profilesLoaded && availableProfiles.length === 0 ? ( // 无预设 Profile 时给出友好提示
          <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
            当前主机未配置预设 Profile，将自动选用可用 Provider
          </Text>
        ) : null}
      </View>
    </View>
  ); // 结束 renderProfileSelector

  return ( // 渲染 AI 工作区向导主视图（活跃规划/落盘订阅已提升至外层 AiJobSubscriptionHost，切换模式不卸载，CR-P1-02）
    <View style={styles.rootStack} testID="ai-workspace-panel">
      {/* 阶段 1：InputReady（3 步秒建流程条、需求输入、纯外链实时提醒与只读 Planner Profile） */}
      {state.phase === "InputReady" ? (
        <View
          style={[
            styles.sectionCard, // 卡片样式
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }, // 表面色
          ]}
        >
          <View style={styles.rowBetween}>
            <View style={styles.titleRow}>
              <Icon name="Bot" size={16} color={theme.colors.accent} />
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                AI 智能规划工作区
              </Text>
            </View>
            <Text
              style={[
                styles.countHint, // 字符计数提示
                {
                  color: reqValidation.code === "too_long" ? theme.colors.statusDanger : theme.colors.foregroundMuted, // 超限变红
                },
              ]}
            >
              {reqValidation.trimmedLength} / {MAX_REQUIREMENT_TEXT_LENGTH}
            </Text>
          </View>

          {/* 3 步秒建流程条 */}
          <View
            testID="ai-flow-strip"
            style={[
              styles.flowStrip,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <View style={styles.flowStep}>
              <View style={[styles.flowStepNum, { backgroundColor: `${theme.colors.accent}20` }]}>
                <Text style={[styles.flowStepNumText, { color: theme.colors.accent }]}>1</Text>
              </View>
              <View style={styles.flexOne}>
                <Text style={[styles.flowStepTitle, { color: theme.colors.foreground }]}>秒建规划区</Text>
                <Text style={[styles.miniText, { color: theme.colors.foregroundMuted }]}>不阻塞弹窗，立即打开对话</Text>
              </View>
            </View>
            <View style={styles.flowStep}>
              <View style={[styles.flowStepNum, { backgroundColor: `${theme.colors.accent}20` }]}>
                <Text style={[styles.flowStepNumText, { color: theme.colors.accent }]}>2</Text>
              </View>
              <View style={styles.flexOne}>
                <Text style={[styles.flowStepTitle, { color: theme.colors.foreground }]}>只读出提案</Text>
                <Text style={[styles.miniText, { color: theme.colors.foregroundMuted }]}>仅读仓/查数，不改代码</Text>
              </View>
            </View>
            <View style={styles.flowStep}>
              <View style={[styles.flowStepNum, { backgroundColor: `${theme.colors.accent}20` }]}>
                <Text style={[styles.flowStepNumText, { color: theme.colors.accent }]}>3</Text>
              </View>
              <View style={styles.flexOne}>
                <Text style={[styles.flowStepTitle, { color: theme.colors.foreground }]}>确认后开工</Text>
                <Text style={[styles.miniText, { color: theme.colors.foregroundMuted }]}>拉仓建分支，或直接解锁对话</Text>
              </View>
            </View>
          </View>

          <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
            粘贴需求说明、单号或文档链接后，将立即创建规划工作区并启动只读规划对话，确认提案后再拉取代码仓。
          </Text>

          <TextInput
            ref={requirementInputRef} // 改动原因：绑定需求输入框 Ref（QA-P1-01）；业务背景：供挂载/切入 AI 模式自动调用 focus()；影响范围：AiWorkspacePanel.tsx
            autoFocus // 改动原因：声明原生/Web 首帧自动聚焦提示（QA-P1-01）；业务背景：配合 useEffect 帧后兜底确保直达 AI 模式即刻可输入；影响范围：AiWorkspacePanel.tsx
            testID="ai-requirement-input" // 供 T5 E2E 定位的稳定标识
            editable={!startingSessionPlan}
            value={state.requirementText} // 受控需求草稿（切 Tab/取消/失败均保留）
            onChangeText={(text) => dispatch({ type: "SET_REQUIREMENT_TEXT", text })} // 同步草稿
            multiline // 支持多行长需求粘贴
            numberOfLines={6} // 默认展示 6 行高度
            placeholder="例如：支持订单退款部分退费能力，需联动 order-service 与 payment-gateway，基准分支 release/2.4..." // 输入引导
            placeholderTextColor={theme.colors.foregroundMuted} // 占位符色
            accessibilityLabel="需求描述输入框" // 无障碍名称
            style={[
              styles.textarea, // 多行输入框样式
              {
                borderColor: reqValidation.code === "too_long" ? theme.colors.statusDanger : theme.colors.border, // 边框色
                backgroundColor: theme.colors.surface0, // 底色
                color: theme.colors.foreground, // 文字色
                opacity: startingSessionPlan ? 0.65 : 1,
              },
            ]}
          />

          {reqValidation.code === "too_long" && reqValidation.message ? ( // 超过 20000 字符即显式报错
            <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
              {reqValidation.message}
            </Text>
          ) : null}

          {/* 纯外链实时前置温和提醒（不阻断提交） */}
          {isPureExternalLink ? (
            <View
              testID="ai-pure-link-hint"
              style={[
                styles.alertBanner,
                {
                  borderColor: theme.colors.statusWarning,
                  backgroundColor: `${theme.colors.statusWarning}14`,
                },
              ]}
            >
              <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
              <Text style={[styles.itemHint, { color: theme.colors.statusWarning, flex: 1 }]}>
                检测到仅包含外部链接：若文档受内网登录态限制可能无法自动读取，建议顺手补 1～2 句涉及服务或背景说明（不阻断提交，仍可直接开始）。
              </Text>
            </View>
          ) : null}

          {/* 折叠式高级选项：仅保留真正透传给 startAiSessionPlanningRpc 的 Planner Profile */}
          <Pressable
            testID="ai-advanced-options-toggle" // 高级覆写折叠按钮标识
            onPress={() => dispatch({ type: "TOGGLE_ADVANCED_OPTIONS" })} // 切换折叠态
            accessibilityRole="button" // 按钮角色
            accessibilityLabel="展开或折叠只读规划 Profile 覆写" // 无障碍名
            style={styles.collapseToggle}
          >
            <Icon
              name={state.advancedOptionsExpanded ? "ChevronDown" : "ChevronRight"} // 白名单折叠箭头
              size={14} // 尺寸
              color={theme.colors.foregroundMuted} // 颜色
            />
            <Text style={[styles.itemHint, { color: theme.colors.foreground }]}>
              高级选项：按次指定只读规划 Profile
            </Text>
          </Pressable>

          {state.advancedOptionsExpanded ? (
            <View
              style={[
                styles.innerBox, // 覆写容器
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }, // 底色
              ]}
            >
              {renderProfileSelector(
                "Planner Profile（仅只读规划会话）", // 标签
                state.plannerProfileIdOverride, // 当前值
                aiSettings?.plannerProfileId, // 主机默认值
                (profileId) => dispatch({ type: "SET_PLANNER_PROFILE_OVERRIDE", profileId }), // 派发覆写
                "ai-planner-profile", // testID 前缀
              )}
              <Text style={[styles.miniText, { color: theme.colors.foregroundMuted }]}>
                建仓完成后的开发 Lead 会话将自动沿用主机默认 Lead Profile（如需调整可在设置页修改）。
              </Text>
            </View>
          ) : null}

          {/* 规划失败 / 取消 / 断连提示横幅 */}
          {state.planError ? (
            <View
              testID="ai-plan-error-banner" // 错误横幅标识
              style={[
                styles.alertBanner, // 告警样式
                { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface0 }, // 危险红边框
              ]}
            >
              <Icon name="AlertCircle" size={16} color={theme.colors.statusDanger} />
              <View style={styles.flexOne}>
                <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
                  规划失败（{state.planError.code}）：{state.planError.message}
                </Text>
              </View>
            </View>
          ) : null}

          {state.planNotice ? (
            <View
              testID="ai-plan-notice-banner" // 取消提示横幅标识
              style={[
                styles.alertBanner, // 提示样式
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }, // 中性边框
              ]}
            >
              <Icon name="Info" size={15} color={theme.colors.accent} />
              <Text style={[styles.itemHint, { color: theme.colors.foreground }]}>{state.planNotice}</Text>
            </View>
          ) : null}

          {state.disconnectNotice ? (
            <View
              testID="ai-disconnect-banner" // 断连提示标识
              style={[
                styles.alertBanner, // 警告样式
                { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 }, // 警告边框
              ]}
            >
              <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
              <Text style={[styles.itemHint, { color: theme.colors.foreground }]}>{state.disconnectNotice}</Text>
            </View>
          ) : null}

          {/* 主提交按钮 */}
          <Pressable
            testID="ai-plan-submit-btn" // 供 T5 E2E 定位的稳定标识
            disabled={!submitPlanEnabled} // 空输入、超限或活跃任务期间禁用
            onPress={() => {
              void handleStartPlan();
            }} // MRA-002：秒建空多仓并跳转工作区规划面板
            accessibilityRole="button" // 按钮角色
            accessibilityState={{ disabled: !submitPlanEnabled }} // RN 禁用态
            aria-disabled={!submitPlanEnabled} // RN Web DOM 禁用态
            accessibilityLabel="秒建规划工作区并开始分析" // 稳定无障碍名
            style={[
              styles.primaryBtn, // 主按钮样式
              { minHeight: 44, backgroundColor: submitPlanEnabled ? theme.colors.accent : theme.colors.surface2 }, // 激活/禁用底色（保障 44px 触控热区）
            ]}
          >
            <Icon
              name="Bot" // 白名单机器人图标
              size={16} // 图标尺寸
              color={submitPlanEnabled ? theme.colors.accentForeground : theme.colors.foregroundMuted} // 前景色
            />
            <Text
              style={[
                styles.primaryBtnText, // 文字样式
                { color: submitPlanEnabled ? theme.colors.accentForeground : theme.colors.foregroundMuted }, // 文字色
              ]}
            >
              {startingSessionPlan ? "正在创建规划工作区..." : "秒建规划工作区并开始分析"}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {/* 阶段 2：Planning（实时阶段流 + 非阻断告警 + 取消按钮） */}
      {state.phase === "Planning" ? (
        <View
          testID="ai-planning-card" // 规划中卡片标识
          style={[
            styles.sectionCard, // 卡片样式
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }, // 底色
          ]}
        >
          <View style={styles.rowBetween}>
            <View style={styles.titleRow}>
              <Icon name="RefreshCw" size={16} color={theme.colors.accent} />
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                正在分析需求并生成工作区方案...
              </Text>
            </View>
            <Pressable
              testID="ai-plan-cancel-btn" // 供 T5 E2E 定位的取消规划按钮
              disabled={state.cancellingPlan} // 取消受理中防重
              onPress={() => { // 触发取消
                void handleCancelPlan(); // 调用幂等取消 RPC
              }}
              accessibilityRole="button" // 按钮角色
              accessibilityLabel="取消规划" // 无障碍名
              style={[
                styles.secondaryBtn, // 次按钮样式
                { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface0 }, // 危险边框
              ]}
            >
              <Icon name="X" size={14} color={theme.colors.statusDanger} />
              <Text style={[styles.secondaryBtnText, { color: theme.colors.statusDanger }]}>
                {state.cancellingPlan ? "正在取消..." : "取消规划"}
              </Text>
            </Pressable>
          </View>

          <View style={styles.stageList}>
            {state.planStages.length === 0 ? ( // 刚建立订阅尚未收到首条阶段事件
              <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                正在连接只读规划智能体...
              </Text>
            ) : (
              state.planStages.map((item, idx) => ( // 逐条渲染阶段进度
                <View key={`${item.stage}-${idx}`} style={styles.stageRow}>
                  <Icon
                    name={idx === state.planStages.length - 1 ? "Circle" : "CheckCircle2"} // 最新进行中用 Circle，已完成用 CheckCircle2
                    size={13} // 尺寸
                    color={idx === state.planStages.length - 1 ? theme.colors.accent : theme.colors.statusSuccess} // 颜色
                  />
                  <Text style={[styles.itemHint, { color: theme.colors.foreground }]}>
                    [{item.stage}] {item.message}
                  </Text>
                </View>
              ))
            )}
          </View>

          {state.planWarnings.length > 0 ? ( // 展示规划期非阻断告警
            <View style={styles.warningStack}>
              {state.planWarnings.map((w, idx) => (
                <View
                  key={`${w.code}-${idx}`} // 唯一键
                  style={[
                    styles.alertBanner, // 告警横幅
                    { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 }, // 警告边框
                  ]}
                >
                  <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                  <Text style={[styles.itemHint, { color: theme.colors.foreground }]}>{w.message}</Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {/* 阶段 3 & 4：PreviewReady / PreviewBlocked（方案预览、人工编辑、实时水合与确认创建） */}
      {(state.phase === "PreviewReady" || state.phase === "PreviewBlocked") && state.plan ? (
        <View style={styles.rootStack} testID="ai-preview-container">
          {/* 回滚通知横幅（分界点前取消或失败自动重水合退回预览页） */}
          {state.rollbackNotice ? (
            <View
              testID="ai-rollback-banner" // 回滚提示标识
              style={[
                styles.alertBanner, // 警告横幅
                { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 }, // 危险边框
              ]}
            >
              <Icon name="AlertTriangle" size={16} color={theme.colors.statusDanger} />
              <View style={styles.flexOne}>
                <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
                  已回滚本次创建（{state.rollbackNotice.reason}）：{state.rollbackNotice.message}
                </Text>
                {state.rollbackNotice.orphanedWorkspaceId ? ( // 宿主 archive 补偿失败时显式暴露孤儿 ID
                  <Text style={[styles.itemHint, { color: theme.colors.statusDanger }]}>
                    需手动归档的孤儿工作区 ID：{state.rollbackNotice.orphanedWorkspaceId}
                  </Text>
                ) : null}
                {state.rollbackNotice.cleanupErrors.length > 0 ? ( // 展示回滚残留告警
                  <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                    回滚清理提示：{state.rollbackNotice.cleanupErrors.join("；")}
                  </Text>
                ) : null}
                {state.rollbackNotice.preservedClonedPaths.length > 0 ? ( // 告知保留的公共克隆目录可复用
                  <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                    已保留可复用的公共克隆仓：{state.rollbackNotice.preservedClonedPaths.join("、")}
                  </Text>
                ) : null}
              </View>
            </View>
          ) : null}

          {/* 免确认降级原因提示 */}
          {state.gate?.downgradedFromAutoCreate && state.gate.downgradeReason ? (
            <View
              testID="ai-downgrade-banner" // 免确认降级标识
              style={[
                styles.alertBanner, // 警告横幅
                { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface1 }, // 警告边框
              ]}
            >
              <Icon name="AlertTriangle" size={16} color={theme.colors.statusWarning} />
              <Text style={[styles.itemHint, { color: theme.colors.foreground }]}>
                {state.gate.downgradeReason}
              </Text>
            </View>
          ) : null}

          {/* 需求摘要 + 外部引用核验卡片 */}
          <View
            style={[
              styles.sectionCard, // 卡片容器
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }, // 底色
            ]}
          >
            <View style={styles.rowBetween}>
              <View style={styles.titleRow}>
                <Icon name="Bot" size={15} color={theme.colors.accent} />
                <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>规划方案预览</Text>
              </View>
              {state.usedProvider ? ( // 展示实际规划 Provider 与只读模式
                <Text style={[styles.countHint, { color: theme.colors.foregroundMuted }]}>
                  {state.usedProvider}{state.usedModeId ? ` · ${state.usedModeId}` : ""}
                </Text>
              ) : null}
            </View>

            <Text style={[styles.itemHint, { color: theme.colors.foreground }]}>
              {state.plan.requirementSummary || "（无摘要）"}
            </Text>

            {/* 外部引用列表（区分 fetched 与 failed；纯外链失败且未人工解除时提供显式解除按钮） */}
            {state.plan.externalRefs.length > 0 ? (
              <View style={styles.subSection}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>外部引用读取状态</Text>
                {state.plan.externalRefs.map((ref, idx) => ( // 渲染每条外部引用状态
                  <View
                    key={`${ref.raw}-${idx}`} // 唯一键
                    style={[
                      styles.refRow, // 引用行样式
                      {
                        borderColor: ref.status === "failed" ? theme.colors.statusWarning : theme.colors.border, // 失败标黄
                        backgroundColor: theme.colors.surface0, // 底色
                      },
                    ]}
                  >
                    <Icon
                      name={ref.status === "failed" ? "AlertTriangle" : "CheckCircle2"} // 白名单状态图标
                      size={14} // 尺寸
                      color={ref.status === "failed" ? theme.colors.statusWarning : theme.colors.statusSuccess} // 状态色
                    />
                    <View style={styles.flexOne}>
                      <Text style={[styles.itemHint, { color: theme.colors.foreground }]} numberOfLines={2}>
                        {ref.title ? `${ref.title} (${ref.raw})` : ref.raw}
                      </Text>
                      {ref.error ? ( // 展示脱敏失败原因
                        <Text style={[styles.miniText, { color: theme.colors.statusWarning }]}>{ref.error}</Text>
                      ) : null}
                    </View>
                  </View>
                ))}

                {!state.plan.hasSubstantiveText &&
                state.gate?.hasFailedExternalRefs &&
                !state.plan.externalOnlyFailedResolvedByUser ? ( // D-03 纯外链失败显式人工确认解除入口
                  <Pressable
                    testID="ai-confirm-external-only-btn" // 供 T5 E2E 定位的解除纯外链阻断按钮
                    onPress={() => dispatch({ type: "CONFIRM_EXTERNAL_ONLY_MANUAL" })} // 显式置位 externalOnlyFailedResolvedByUser
                    accessibilityRole="button" // 按钮角色
                    accessibilityLabel="我已核对并手动确认所选仓库" // 无障碍名
                    style={[
                      styles.secondaryBtn, // 按钮样式
                      { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface0 }, // 强调边框
                    ]}
                  >
                    <Icon name="Check" size={14} color={theme.colors.accent} />
                    <Text style={[styles.secondaryBtnText, { color: theme.colors.accent }]}>
                      外链未读取，我已人工核对所选仓库并继续
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>

          {/* 工作区标题、Slug 与形态配置卡片 */}
          <View
            style={[
              styles.sectionCard, // 卡片容器
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }, // 底色
            ]}
          >
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>工作区基本信息</Text>
            <View style={styles.inlineInputs}>
              <View style={styles.inlineField}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>标题</Text>
                <TextInput
                  testID="ai-plan-title-input" // 标题输入框标识
                  value={state.plan.title} // 受控标题
                  onChangeText={(title) => dispatch({ type: "UPDATE_PLAN_META", patch: { title } })} // 触发元信息更新
                  placeholder="工作区标题" // 占位符
                  placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                  accessibilityLabel="AI 工作区标题" // 无障碍名
                  style={[
                    styles.input, // 输入框样式
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0, color: theme.colors.foreground },
                  ]}
                />
              </View>
              <View style={styles.inlineField}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>目录 Slug</Text>
                <TextInput
                  testID="ai-plan-slug-input" // Slug 输入框标识
                  value={state.plan.slug} // 受控 slug
                  onChangeText={(slug) => dispatch({ type: "UPDATE_PLAN_META", patch: { slug } })} // 触发元信息更新
                  placeholder="例如：order-refund-01" // 占位符
                  placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                  accessibilityLabel="AI 工作区 Slug" // 无障碍名
                  style={[
                    styles.input, // 输入框样式
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0, color: theme.colors.foreground },
                  ]}
                />
              </View>
            </View>

            {/* 形态切换：选中恰好 1 仓时允许单仓/多仓切换；>=2 仓自动固定多仓 */}
            <View style={styles.rowBetween}>
              <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                工作区形态（已选 {selectedRepoCount} 仓）
              </Text>
              {selectedRepoCount === 1 ? ( // 仅 1 仓时提供单/多仓切换开关
                <View style={styles.segmentRow}>
                  <Pressable
                    testID="ai-kind-single-btn" // 单仓按钮标识
                    onPress={() => dispatch({ type: "SET_WORKSPACE_KIND", kind: "single" })} // 切为单仓
                    accessibilityRole="button" // 按钮角色
                    accessibilityLabel="单仓原生工作区" // 无障碍名
                    style={[
                      styles.chip, // 胶囊样式
                      {
                        borderColor: state.plan.workspaceKind === "single" ? theme.colors.accent : theme.colors.border,
                        backgroundColor: state.plan.workspaceKind === "single" ? theme.colors.surface2 : theme.colors.surface0,
                      },
                    ]}
                  >
                    <Icon
                      name="FolderGit2" // 白名单图标
                      size={12} // 尺寸
                      color={state.plan.workspaceKind === "single" ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                    <Text
                      style={[
                        styles.chipText,
                        { color: state.plan.workspaceKind === "single" ? theme.colors.accent : theme.colors.foreground },
                      ]}
                    >
                      单仓模式
                    </Text>
                  </Pressable>
                  <Pressable
                    testID="ai-kind-multi-btn" // 多仓按钮标识
                    onPress={() => dispatch({ type: "SET_WORKSPACE_KIND", kind: "multi" })} // 锁定多仓
                    accessibilityRole="button" // 按钮角色
                    accessibilityLabel="多仓聚合工作区" // 无障碍名
                    style={[
                      styles.chip, // 胶囊样式
                      {
                        borderColor: state.plan.workspaceKind === "multi" ? theme.colors.accent : theme.colors.border,
                        backgroundColor: state.plan.workspaceKind === "multi" ? theme.colors.surface2 : theme.colors.surface0,
                      },
                    ]}
                  >
                    <Icon
                      name="Layers" // 白名单图标
                      size={12} // 尺寸
                      color={state.plan.workspaceKind === "multi" ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                    <Text
                      style={[
                        styles.chipText,
                        { color: state.plan.workspaceKind === "multi" ? theme.colors.accent : theme.colors.foreground },
                      ]}
                    >
                      多仓聚合
                    </Text>
                  </Pressable>
                </View>
              ) : (
                <View style={styles.titleRow}>
                  <Icon
                    name={state.plan.workspaceKind === "multi" ? "Layers" : "FolderGit2"} // 形态图标
                    size={13} // 尺寸
                    color={theme.colors.accent} // 强调色
                  />
                  <Text style={[styles.chipText, { color: theme.colors.accent }]}>
                    {state.plan.workspaceKind === "multi" ? "多仓聚合" : "单仓原生"}
                  </Text>
                </View>
              )}
            </View>
          </View>

          {/* 全局级阻断项与非阻断警告 */}
          {state.plan.globalBlockingIssues.length > 0 ? (
            <View
              testID="ai-global-blocking-banner" // 全局阻断提示标识
              style={[
                styles.alertBanner, // 危险横幅
                { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 }, // 红色边框
              ]}
            >
              <Icon name="AlertCircle" size={16} color={theme.colors.statusDanger} />
              <View style={styles.flexOne}>
                {state.plan.globalBlockingIssues.map((issue, idx) => ( // 逐条列出全局阻断项
                  <Text key={`${issue.code}-${idx}`} style={[styles.errorText, { color: theme.colors.statusDanger }]}>
                    • {issue.message}
                  </Text>
                ))}
              </View>
            </View>
          ) : null}

          {state.plan.warnings.length > 0 ? ( // 展示方案级非阻断提示
            <View
              style={[
                styles.alertBanner, // 提示横幅
                { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface1 }, // 警告边框
              ]}
            >
              <Icon name="Info" size={15} color={theme.colors.statusWarning} />
              <View style={styles.flexOne}>
                {state.plan.warnings.map((w, idx) => (
                  <Text key={idx} style={[styles.itemHint, { color: theme.colors.foreground }]}>
                    • {w}
                  </Text>
                ))}
              </View>
            </View>
          ) : null}

          {/* 仓库方案列表卡片 */}
          <View
            style={[
              styles.sectionCard, // 卡片容器
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }, // 底色
            ]}
          >
            <View style={styles.rowBetween}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                涉及仓库清单（已选 {selectedRepoCount} / {state.plan.repos.length}）
              </Text>
              <Pressable
                testID="ai-toggle-add-repo-btn" // 展开添加已注册仓库按钮标识
                onPress={() => setAddRepoPickerOpen((prev) => !prev)} // 切换选择器显隐
                accessibilityRole="button" // 按钮角色
                accessibilityLabel="添加已注册仓库" // 无障碍名
                style={[
                  styles.smallPillBtn, // 小按钮样式
                  { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface0 }, // 边框与底色
                ]}
              >
                <Icon name="Plus" size={12} color={theme.colors.accent} />
                <Text style={[styles.smallPillBtnText, { color: theme.colors.accent }]}>
                  {addRepoPickerOpen ? "收起仓库列表" : "添加已注册仓库"}
                </Text>
              </Pressable>
            </View>

            {/* 添加已注册仓库面板 */}
            {addRepoPickerOpen ? (
              <View style={styles.subSection} testID="ai-add-repo-picker">
                {projectRefs.length === 0 ? ( // 无已注册项目空态
                  <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                    当前主机暂无已注册本地 Git 仓库
                  </Text>
                ) : (
                  projectRefs.map((ref) => ( // 逐项展示可追加已注册仓库
                    <RegisteredRepoAddRow
                      key={ref.id} // 项目唯一键
                      projectRef={ref} // 项目引用
                      existingRoots={existingRepoRoots} // 已存在仓根去重
                      existingAliases={existingAliases} // 已有别名避重
                      defaultBranch={defaultNewRepoBranch} // 默认工作分支
                      theme={theme} // 主题
                      onAdd={(repo) => dispatch({ type: "ADD_PLAN_REPO", repo })} // 追加进方案
                    />
                  ))
                )}
              </View>
            ) : null}

            {/* 逐仓卡片 */}
            {state.plan.repos.length === 0 ? ( // 无仓库时的空态引导
              <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                暂未命中任何仓库，请点击上方「添加已注册仓库」手动选择。
              </Text>
            ) : (
              state.plan.repos.map((repo) => { // 遍历渲染每张仓库卡片
                const hasBlocking = repo.selected && repo.blockingIssues.length > 0; // 判断已选仓是否含阻断
                const showGitUrlInput = repo.sourceKind === "remote_clone" || repo.sourceKind === "unresolved" || Boolean(repo.gitUrl); // 远端/待补全仓展示 gitUrl 输入
                return ( // 返回单张仓库配置卡片
                  <View
                    key={repo.key} // 方案内稳定唯一键
                    testID={`ai-repo-card-${repo.key}`} // 仓卡片 testID
                    style={[
                      styles.repoCard, // 仓卡片样式
                      {
                        borderColor: hasBlocking
                          ? theme.colors.statusDanger // 含阻断标红
                          : repo.selected
                            ? theme.colors.accent // 已选高亮
                            : theme.colors.border, // 未选默认灰
                        backgroundColor: theme.colors.surface0, // 内嵌底色
                      },
                    ]}
                  >
                    <View style={styles.rowBetween}>
                      <Pressable
                        testID={`ai-repo-toggle-${repo.key}`} // 仓库勾选框标识
                        onPress={() => dispatch({ type: "TOGGLE_REPO_SELECTED", repoKey: repo.key, selected: !repo.selected })} // 切换勾选
                        accessibilityRole="checkbox" // 复选框语义
                        accessibilityState={{ checked: repo.selected }} // 勾选态
                        accessibilityLabel={`勾选仓库 ${repo.serviceName}`} // 无障碍名
                        style={styles.repoHeaderLeft}
                      >
                        <Icon
                          name={repo.selected ? "CheckSquare" : "Square"} // 白名单复选框图标
                          size={16} // 尺寸
                          color={repo.selected ? theme.colors.accent : theme.colors.foregroundMuted} // 颜色
                        />
                        <View style={styles.flexOne}>
                          <Text style={[styles.itemTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
                            {repo.serviceName}
                          </Text>
                          <Text style={[styles.miniText, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
                            {SOURCE_KIND_LABELS[repo.sourceKind]}{repo.repoRoot ? ` · ${repo.repoRoot}` : ""}
                          </Text>
                        </View>
                      </Pressable>
                      <Pressable
                        testID={`ai-repo-remove-${repo.key}`} // 移除按钮标识
                        onPress={() => dispatch({ type: "REMOVE_PLAN_REPO", repoKey: repo.key })} // 从方案移除
                        accessibilityRole="button" // 按钮角色
                        accessibilityLabel={`移除仓库 ${repo.serviceName}`} // 无障碍名
                        hitSlop={6} // 增大点击热区
                      >
                        <Icon name="Trash2" size={14} color={theme.colors.foregroundMuted} />
                      </Pressable>
                    </View>

                    {repo.reason ? ( // 展示 Planner 给出的选仓理由
                      <Text style={[styles.miniText, { color: theme.colors.foregroundMuted }]}>
                        选仓依据：{repo.reason}
                      </Text>
                    ) : null}

                    {/* 分支模式二选一：branch-off（新建分支） vs checkout-branch（检出已有分支） */}
                    <View style={styles.segmentRow}>
                      <Pressable
                        testID={`ai-repo-mode-branchoff-${repo.key}`} // 新建分支模式标识
                        onPress={() => dispatch({ type: "UPDATE_REPO", repoKey: repo.key, patch: { branchMode: "branch-off" } })} // 切换为新建分支
                        accessibilityRole="button" // 按钮角色
                        accessibilityLabel={`${repo.serviceName} 新建分支模式`} // 无障碍名
                        style={[
                          styles.chip,
                          {
                            borderColor: repo.branchMode === "branch-off" ? theme.colors.accent : theme.colors.border,
                            backgroundColor: repo.branchMode === "branch-off" ? theme.colors.surface2 : theme.colors.surface1,
                          },
                        ]}
                      >
                        <Icon
                          name="GitBranch" // 白名单分支图标
                          size={12} // 尺寸
                          color={repo.branchMode === "branch-off" ? theme.colors.accent : theme.colors.foregroundMuted}
                        />
                        <Text
                          style={[
                            styles.chipText,
                            { color: repo.branchMode === "branch-off" ? theme.colors.accent : theme.colors.foreground },
                          ]}
                        >
                          基于基线新建分支
                        </Text>
                      </Pressable>
                      <Pressable
                        testID={`ai-repo-mode-checkout-${repo.key}`} // 检出已有分支模式标识
                        onPress={() => dispatch({ type: "UPDATE_REPO", repoKey: repo.key, patch: { branchMode: "checkout-branch" } })} // 切换为检出已有分支
                        accessibilityRole="button" // 按钮角色
                        accessibilityLabel={`${repo.serviceName} 检出已有分支模式`} // 无障碍名
                        style={[
                          styles.chip,
                          {
                            borderColor: repo.branchMode === "checkout-branch" ? theme.colors.accent : theme.colors.border,
                            backgroundColor: repo.branchMode === "checkout-branch" ? theme.colors.surface2 : theme.colors.surface1,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.chipText,
                            { color: repo.branchMode === "checkout-branch" ? theme.colors.accent : theme.colors.foreground },
                          ]}
                        >
                          检出已有分支
                        </Text>
                      </Pressable>
                    </View>

                    {/* 别名、基线分支、目标分支字段 */}
                    <View style={styles.inlineInputs}>
                      <View style={styles.inlineField}>
                        <Text style={[styles.miniText, { color: theme.colors.foregroundMuted }]}>子仓别名</Text>
                        <TextInput
                          value={repo.alias} // 受控别名
                          onChangeText={(alias) => dispatch({ type: "UPDATE_REPO", repoKey: repo.key, patch: { alias } })} // 更新别名
                          placeholder="alias" // 占位符
                          placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                          accessibilityLabel={`${repo.serviceName} 子仓别名`} // 无障碍名
                          style={[
                            styles.compactInput,
                            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1, color: theme.colors.foreground },
                          ]}
                        />
                      </View>
                      {repo.branchMode === "branch-off" ? ( // 新建分支模式显示基线分支输入
                        <View style={styles.inlineField}>
                          <Text style={[styles.miniText, { color: theme.colors.foregroundMuted }]}>基线分支 (baseBranch)</Text>
                          <TextInput
                            value={repo.baseBranch ?? ""} // 受控基线分支
                            onChangeText={(baseBranch) => dispatch({ type: "UPDATE_REPO", repoKey: repo.key, patch: { baseBranch: baseBranch || null } })} // 更新基线分支
                            placeholder="如 main / master" // 占位符
                            placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                            accessibilityLabel={`${repo.serviceName} 基线分支`} // 无障碍名
                            style={[
                              styles.compactInput,
                              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1, color: theme.colors.foreground },
                            ]}
                          />
                        </View>
                      ) : null}
                      <View style={styles.inlineField}>
                        <Text style={[styles.miniText, { color: theme.colors.foregroundMuted }]}>
                          {repo.branchMode === "checkout-branch" ? "待检出分支" : "目标工作分支"}
                        </Text>
                        <TextInput
                          value={repo.branch} // 受控目标分支
                          onChangeText={(branch) => dispatch({ type: "UPDATE_REPO", repoKey: repo.key, patch: { branch } })} // 更新目标分支
                          placeholder="feat/..." // 占位符
                          placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                          accessibilityLabel={`${repo.serviceName} 目标分支`} // 无障碍名
                          style={[
                            styles.compactInput,
                            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1, color: theme.colors.foreground },
                          ]}
                        />
                      </View>
                    </View>

                    {/* 远端/待补全仓提供无凭据 Git URL 补填输入框 */}
                    {showGitUrlInput ? (
                      <View style={styles.fieldGroup}>
                        <Text style={[styles.miniText, { color: theme.colors.foregroundMuted }]}>
                          远端 Git 地址（仅允许无内嵌凭据的 https:// / ssh:// / git@）
                        </Text>
                        <TextInput
                          testID={`ai-repo-giturl-${repo.key}`} // 远端 URL 输入标识
                          value={repo.gitUrl ?? ""} // 受控远端地址
                          onChangeText={(gitUrl) => dispatch({ type: "UPDATE_REPO", repoKey: repo.key, patch: { gitUrl: gitUrl || null } })} // 更新远端地址并触发防抖预检
                          placeholder="https://github.com/org/repo.git 或 git@github.com:org/repo.git" // 占位引导
                          placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                          accessibilityLabel={`${repo.serviceName} 远端 Git 地址`} // 无障碍名
                          style={[
                            styles.compactInput,
                            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1, color: theme.colors.foreground },
                          ]}
                        />
                      </View>
                    ) : null}

                    {/* 仓级阻断条目列表 */}
                    {repo.blockingIssues.length > 0 ? (
                      <View style={styles.warningStack}>
                        {repo.blockingIssues.map((issue, idx) => ( // 逐条渲染仓级阻断原因
                          <View key={`${issue.code}-${idx}`} style={styles.stageRow}>
                            <Icon name="AlertCircle" size={13} color={theme.colors.statusDanger} />
                            <Text style={[styles.miniText, { color: theme.colors.statusDanger }]}>
                              {issue.message}
                            </Text>
                          </View>
                        ))}
                      </View>
                    ) : null}
                  </View>
                ); // 结束单张仓卡片
              })
            )}
          </View>

          {/* Lead 会话联动开关与按次覆写 */}
          <View
            style={[
              styles.sectionCard, // 卡片容器
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }, // 底色
            ]}
          >
            <View style={styles.switchRow}>
              <View style={styles.flexOne}>
                <Text style={[styles.itemTitle, { color: theme.colors.foreground }]}>
                  建区后自动启动 Lead 会话并下发需求上下文
                </Text>
                <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                  默认开启，创建完成后自动在新工作区拉起主控智能体继续开发
                </Text>
              </View>
              <Switch
                testID="ai-start-lead-switch" // Lead 开关标识
                accessibilityLabel="建区后自动启动 Lead 会话" // 无障碍名
                value={state.startLead} // 受控值
                onValueChange={(value) => dispatch({ type: "SET_START_LEAD", value })} // 切换开关
              />
            </View>
            {state.startLead
              ? renderProfileSelector(
                  "Lead Profile 覆写", // 标签
                  state.leadProfileIdOverride, // 当前值
                  aiSettings?.leadProfileId, // 主机默认
                  (profileId) => dispatch({ type: "SET_LEAD_PROFILE_OVERRIDE", profileId }), // 派发覆写
                  "ai-preview-lead-profile", // testID 前缀
                )
              : null}
          </View>

          {/* 水合状态与异常提示 */}
          {state.hydrateError ? (
            <View
              testID="ai-hydrate-error-banner" // 水合异常横幅标识
              style={[
                styles.alertBanner, // 危险横幅
                { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 }, // 红边框
              ]}
            >
              <Icon name="AlertCircle" size={15} color={theme.colors.statusDanger} />
              <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
                预检失败：{state.hydrateError}
              </Text>
            </View>
          ) : null}

          {/* 预览页底部操作栏：重新规划 / 重新预检 / 确认创建 */}
          <View style={styles.actionRow}>
            <Pressable
              testID="ai-replan-btn" // 供 T5 E2E 定位的重新规划按钮
              onPress={() => dispatch({ type: "RETURN_TO_INPUT" })} // 返回输入态并保留原需求草稿
              accessibilityRole="button" // 按钮角色
              accessibilityLabel="重新规划" // 无障碍名
              style={[
                styles.secondaryBtn, // 次按钮样式
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }, // 边框与底色
              ]}
            >
              <Icon name="Pencil" size={14} color={theme.colors.foreground} />
              <Text style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}>重新规划</Text>
            </Pressable>

            <Pressable
              testID="ai-rehydrate-btn" // 供 T5 E2E 定位的手动重新预检按钮
              disabled={state.hydrating} // 预检中防重
              onPress={() => { // 手动立即触发权威水合预检
                if (state.plan) void runHydrate(state.plan, state.hydrateRevision, state.autoCreate); // 发起水合
              }}
              accessibilityRole="button" // 按钮角色
              accessibilityLabel="重新预检" // 无障碍名
              style={[
                styles.secondaryBtn, // 次按钮样式
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }, // 边框与底色
              ]}
            >
              <Icon name="RefreshCw" size={14} color={theme.colors.accent} />
              <Text style={[styles.secondaryBtnText, { color: theme.colors.accent }]}>
                {state.hydrating ? "预检中..." : "重新预检"}
              </Text>
            </Pressable>

            <Pressable
              testID="ai-confirm-create-btn" // 供 T5 E2E 定位的确认创建主按钮
              disabled={!confirmCreateEnabled} // 仅 0 阻断且完成最新水合时放行
              onPress={handleConfirmCreate} // 进入 Provisioning 阶段
              accessibilityRole="button" // 按钮角色
              accessibilityState={{ disabled: !confirmCreateEnabled }} // RN 禁用态
              aria-disabled={!confirmCreateEnabled} // RN Web DOM 禁用态
              accessibilityLabel="确认创建工作区" // 稳定无障碍名
              style={[
                styles.primaryBtn, // 主按钮样式
                styles.flexOne, // 占据剩余空间
                { backgroundColor: confirmCreateEnabled ? theme.colors.accent : theme.colors.surface2 }, // 启用/禁用底色
              ]}
            >
              <Icon
                name="FolderPlus" // 白名单创建图标
                size={16} // 尺寸
                color={confirmCreateEnabled ? theme.colors.accentForeground : theme.colors.foregroundMuted}
              />
              <Text
                style={[
                  styles.primaryBtnText,
                  { color: confirmCreateEnabled ? theme.colors.accentForeground : theme.colors.foregroundMuted },
                ]}
              >
                {state.hydrating || state.dirtySinceHydrate
                  ? "等待预检同步..."
                  : state.phase === "PreviewBlocked"
                    ? `存在 ${state.gate?.totalBlockingCount ?? 1} 项阻断`
                    : "确认创建工作区"}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* 阶段 5：Provisioning（确定性落盘进度流 + 分界点前后取消） */}
      {state.phase === "Provisioning" ? (
        <View
          testID="ai-provisioning-card" // 落盘进度卡片标识
          style={[
            styles.sectionCard, // 卡片容器
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }, // 底色
          ]}
        >
          <View style={styles.rowBetween}>
            <View style={styles.titleRow}>
              <Icon name="RefreshCw" size={16} color={theme.colors.accent} />
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                {state.committed ? "工作区已创建，正在准备 Lead 会话..." : "正在拉取仓库并创建工作区..."}
              </Text>
            </View>
            {state.activeProvisionJobId ? ( // 仅活跃订阅期间允许取消
              <Pressable
                testID="ai-provision-cancel-btn" // 取消落盘按钮标识
                disabled={state.cancellingProvision} // 取消中防重
                onPress={() => { // 请求取消
                  void handleCancelProvision(); // 调用取消 RPC
                }}
                accessibilityRole="button" // 按钮角色
                accessibilityLabel={state.committed ? "取消 Lead 自动发送" : "取消并回滚"} // 动态语义名
                style={[
                  styles.secondaryBtn,
                  { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Icon name="X" size={14} color={theme.colors.statusDanger} />
                <Text style={[styles.secondaryBtnText, { color: theme.colors.statusDanger }]}>
                  {state.cancellingProvision
                    ? "正在取消..."
                    : state.committed
                      ? "仅取消 Lead 发送"
                      : "取消并回滚"}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {state.committed ? ( // 越过分界点即显式展示直达入口，避免用户等待 Lead 发送
            <View
              style={[
                styles.alertBanner, // 信息横幅
                { borderColor: theme.colors.statusSuccess, backgroundColor: theme.colors.surface0 }, // 成功绿边框
              ]}
            >
              <Icon name="CheckCircle2" size={15} color={theme.colors.statusSuccess} />
              <Text style={[styles.itemHint, { color: theme.colors.foreground }]}>
                工作区已提交落盘（{state.committed.rootDir}），不会再回滚。
              </Text>
            </View>
          ) : null}

          <View style={styles.stageList}>
            {state.provisionStages.length === 0 ? ( // 等待首条落盘进度
              <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                正在执行创建前确定性预检...
              </Text>
            ) : (
              state.provisionStages.map((item, idx) => ( // 逐条渲染落盘阶段进度
                <View key={`${item.stage}-${idx}`} style={styles.stageRow}>
                  <Icon
                    name={idx === state.provisionStages.length - 1 ? "Circle" : "CheckCircle2"} // 进行中/已完成图标
                    size={13} // 尺寸
                    color={idx === state.provisionStages.length - 1 ? theme.colors.accent : theme.colors.statusSuccess}
                  />
                  <Text style={[styles.itemHint, { color: theme.colors.foreground }]}>
                    [{item.stage}] ({item.completedRepos}/{item.totalRepos}) {item.message}
                  </Text>
                </View>
              ))
            )}
          </View>

          {state.provisionWarnings.map((w, idx) => ( // 渲染落盘期非阻断告警
            <View
              key={`${w.code}-${idx}`}
              style={[
                styles.alertBanner,
                { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
              <Text style={[styles.itemHint, { color: theme.colors.foreground }]}>{w.message}</Text>
            </View>
          ))}

          {state.disconnectNotice ? ( // 落盘期间断连不确定提示（严禁自动重提）
            <View
              testID="ai-provision-disconnect-banner" // 落盘断连提示标识
              style={[
                styles.alertBanner,
                { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
              <View style={styles.flexOne}>
                <Text style={[styles.itemHint, { color: theme.colors.foreground }]}>{state.disconnectNotice}</Text>
                {state.committed ? ( // 若断连前已收到 committed 事件，仍可直接打开工作区
                  <Pressable
                    testID="ai-open-workspace-btn" // 兜底打开工作区按钮
                    onPress={() => handleOpenCreatedWorkspace(state.committed!.workspaceId)} // 跳转已提交工作区
                    accessibilityRole="button" // 按钮角色
                    accessibilityLabel="打开工作区" // 无障碍名
                    style={[styles.smallPillBtn, { borderColor: theme.colors.accent, marginTop: 6, alignSelf: "flex-start" }]}
                  >
                    <Text style={[styles.smallPillBtnText, { color: theme.colors.accent }]}>打开已创建工作区</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* 阶段 6：Done（创建成功 + 分界点后 Lead 告警与幂等重发 + 打开工作区） */}
      {state.phase === "Done" && state.doneResult ? (
        <View
          testID="ai-done-card" // 完成卡片标识
          style={[
            styles.sectionCard, // 卡片容器
            { borderColor: theme.colors.statusSuccess, backgroundColor: theme.colors.surface1 }, // 成功绿边框
          ]}
        >
          <View style={styles.titleRow}>
            <Icon name="CheckCircle2" size={18} color={theme.colors.statusSuccess} />
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              工作区已创建完成
            </Text>
          </View>
          <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
            形态：{state.doneResult.workspaceKind === "multi" ? "多仓聚合" : "单仓原生"} · 路径：{state.doneResult.rootDir}
          </Text>

          {/* 分界点后 Lead 非阻断告警与单点幂等重发入口（AC-MRA001-10） */}
          {leadBannerText ? (
            <View
              testID="ai-lead-warning-banner" // Lead 告警横幅标识
              style={[
                styles.alertBanner,
                { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Icon name="AlertTriangle" size={16} color={theme.colors.statusWarning} />
              <View style={styles.flexOne}>
                <Text style={[styles.itemHint, { color: theme.colors.foreground }]}>{leadBannerText}</Text>
                {state.resendState.error ? ( // 展示重发失败原因
                  <Text style={[styles.miniText, { color: theme.colors.statusDanger }]}>
                    重发失败：{state.resendState.error}
                  </Text>
                ) : null}
                {resendLeadEnabled ? ( // 仅 send_failed / send_cancelled 且存在 leadAgentId+leadMessageId 时展示重发按钮
                  <Pressable
                    testID="ai-resend-lead-btn" // 供 T5 E2E 定位的重发按钮标识
                    disabled={state.resendState.sending} // 发送中防重
                    onPress={() => { // 触发单点幂等重发
                      void handleResendLead(); // 调用 aiResendLeadRpc
                    }}
                    accessibilityRole="button" // 按钮角色
                    accessibilityLabel="重试发送需求消息" // 稳定无障碍名
                    style={[
                      styles.secondaryBtn,
                      { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface1, marginTop: 6, alignSelf: "flex-start" },
                    ]}
                  >
                    <Icon name="Send" size={13} color={theme.colors.accent} />
                    <Text style={[styles.secondaryBtnText, { color: theme.colors.accent }]}>
                      {state.resendState.sending ? "正在重发..." : "重试发送需求消息"}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ) : null}

          <View style={styles.actionRow}>
            <Pressable
              testID="ai-open-workspace-btn" // 供 T5 E2E 定位的打开工作区按钮
              onPress={() => handleOpenCreatedWorkspace(state.doneResult!.workspaceId)} // 跳转已建工作区
              accessibilityRole="button" // 按钮角色
              accessibilityLabel="打开工作区" // 无障碍名
              style={[styles.primaryBtn, styles.flexOne, { backgroundColor: theme.colors.accent }]}
            >
              <Icon name="FolderGit2" size={16} color={theme.colors.accentForeground} />
              <Text style={[styles.primaryBtnText, { color: theme.colors.accentForeground }]}>打开工作区</Text>
            </Pressable>

            <Pressable
              testID="ai-reset-done-btn" // 新建下一个工作区按钮标识
              onPress={() => { // 重置向导状态准备下一次规划
                navigatedWorkspaceIdRef.current = null; // 复位自动导航防重 Ref
                dispatch({ type: "RESET_AFTER_DONE" }); // 复位向导状态保留偏好开关
              }}
              accessibilityRole="button" // 按钮角色
              accessibilityLabel="继续规划新工作区" // 无障碍名
              style={[
                styles.secondaryBtn,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Icon name="Plus" size={14} color={theme.colors.foreground} />
              <Text style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}>继续规划</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  ); // 结束 JSX 返回
} // 结束 AiWorkspacePanel 组件

const styles = StyleSheet.create({ // 定义与 CreateWorkspaceScreen 视觉统一的跨端样式表
  rootStack: { // 根垂直堆叠容器
    gap: 12, // 卡片间距
  },
  sectionCard: { // 主区块卡片
    borderWidth: 1, // 边框宽度
    borderRadius: 10, // 圆角
    padding: 14, // 内边距
    gap: 10, // 子项间距
  },
  innerBox: { // 卡片内嵌子容器
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    padding: 10, // 内边距
    gap: 8, // 子项间距
  },
  rowBetween: { // 左右两端对齐行
    flexDirection: "row", // 水平排列
    alignItems: "center", // 垂直居中
    justifyContent: "space-between", // 两端分散
    gap: 8, // 间距
    flexWrap: "wrap", // 窄屏自动换行
  },
  titleRow: { // 图标+标题组合行
    flexDirection: "row", // 水平排列
    alignItems: "center", // 垂直居中
    gap: 6, // 图标与文字间距
  },
  sectionTitle: { // 区块标题文字
    fontSize: 14, // 字号
    fontWeight: "600", // 半粗体
  },
  countHint: { // 计数/辅助标签
    fontSize: 12, // 字号
  },
  itemTitle: { // 条目主标题
    fontSize: 13, // 字号
    fontWeight: "600", // 半粗体
  },
  itemHint: { // 条目辅助说明
    fontSize: 12, // 字号
    lineHeight: 18, // 行高提升多行可读性
  },
  miniText: { // 紧凑次级文字
    fontSize: 11, // 字号
    lineHeight: 16, // 行高
  },
  errorText: { // 错误提示文字
    fontSize: 12, // 字号
    lineHeight: 18, // 行高
    fontWeight: "500", // 中粗
  },
  textarea: { // 多行需求输入框
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 10, // 上下内边距
    fontSize: 13, // 字号
    minHeight: 120, // 保证多行粘贴舒适视野
    textAlignVertical: "top", // Android/RN 顶对齐
  },
  input: { // 标准单行输入框
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 7, // 上下内边距
    fontSize: 13, // 字号
  },
  compactInput: { // 仓卡片内紧凑输入框
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 8, // 左右内边距
    paddingVertical: 6, // 上下内边距
    fontSize: 12, // 字号
  },
  switchRow: { // 开关行容器
    flexDirection: "row", // 水平排列
    alignItems: "center", // 垂直居中
    justifyContent: "space-between", // 两端分散
    gap: 10, // 间距
  },
  flexOne: { // 自适应剩余宽度
    flex: 1, // 弹性占满
    minWidth: 0, // 防止长文本撑破 Flex 行
    gap: 2, // 内部紧凑间距
  },
  collapseToggle: { // 可折叠切换行
    flexDirection: "row", // 水平排列
    alignItems: "center", // 垂直居中
    gap: 6, // 图标文字间距
    paddingVertical: 2, // 轻内边距
  },
  fieldGroup: { // 表单字段容器
    gap: 4, // 标签与控件间距
  },
  fieldLabel: { // 字段标签
    fontSize: 12, // 字号
    fontWeight: "600", // 半粗体
  },
  chipWrap: { // 多行胶囊容器
    flexDirection: "row", // 水平排列
    flexWrap: "wrap", // 自动换行
    gap: 6, // 胶囊间距
  },
  chip: { // 单枚选项胶囊
    flexDirection: "row", // 水平排列
    alignItems: "center", // 垂直居中
    gap: 4, // 图标文字间距
    borderWidth: 1, // 边框
    borderRadius: 999, // 胶囊圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 5, // 上下内边距
  },
  chipText: { // 胶囊文字
    fontSize: 12, // 字号
    fontWeight: "500", // 中粗
  },
  alertBanner: { // 告警/提示横幅
    flexDirection: "row", // 水平排列
    alignItems: "flex-start", // 顶对齐适应多行文案
    gap: 8, // 图标文字间距
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    padding: 10, // 内边距
  },
  primaryBtn: { // 主强调按钮
    flexDirection: "row", // 水平排列
    alignItems: "center", // 垂直居中
    justifyContent: "center", // 水平居中
    gap: 6, // 图标文字间距
    borderRadius: 8, // 圆角
    paddingHorizontal: 14, // 左右内边距
    paddingVertical: 10, // 上下内边距
  },
  primaryBtnText: { // 主按钮文字
    fontSize: 13, // 字号
    fontWeight: "600", // 半粗体
  },
  secondaryBtn: { // 次级描边按钮
    flexDirection: "row", // 水平排列
    alignItems: "center", // 垂直居中
    justifyContent: "center", // 水平居中
    gap: 5, // 图标文字间距
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    paddingHorizontal: 12, // 左右内边距
    paddingVertical: 9, // 上下内边距
  },
  secondaryBtnText: { // 次级按钮文字
    fontSize: 12, // 字号
    fontWeight: "600", // 半粗体
  },
  smallPillBtn: { // 紧凑小按钮
    flexDirection: "row", // 水平排列
    alignItems: "center", // 垂直居中
    gap: 4, // 间距
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 8, // 左右内边距
    paddingVertical: 4, // 上下内边距
  },
  smallPillBtnText: { // 紧凑小按钮文字
    fontSize: 11, // 字号
    fontWeight: "600", // 半粗体
  },
  stageList: { // 阶段流列表
    gap: 6, // 行间距
  },
  stageRow: { // 单条阶段/告警行
    flexDirection: "row", // 水平排列
    alignItems: "center", // 垂直居中
    gap: 6, // 图标文字间距
  },
  warningStack: { // 告警堆叠容器
    gap: 6, // 间距
  },
  subSection: { // 卡片内子区块
    gap: 6, // 间距
    paddingTop: 4, // 顶部留白
  },
  refRow: { // 外部引用状态行
    flexDirection: "row", // 水平排列
    alignItems: "flex-start", // 顶对齐
    gap: 6, // 间距
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    padding: 8, // 内边距
  },
  inlineInputs: { // 多列内联输入行
    flexDirection: "row", // 水平排列
    flexWrap: "wrap", // 窄屏换行
    gap: 8, // 列间距
  },
  inlineField: { // 单列弹性字段
    flex: 1, // 均分宽度
    minWidth: 140, // 窄屏自动折行阈值
    gap: 4, // 标签与输入框间距
  },
  segmentRow: { // 分段切换容器
    flexDirection: "row", // 水平排列
    flexWrap: "wrap", // 窄屏换行
    gap: 6, // 按钮间距
  },
  repoCard: { // 单仓预览配置卡片
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    padding: 10, // 内边距
    gap: 8, // 子项间距
  },
  repoHeaderLeft: { // 仓卡片头部左侧勾选区
    flexDirection: "row", // 水平排列
    alignItems: "center", // 垂直居中
    gap: 8, // 间距
    flex: 1, // 占满剩余空间
    minWidth: 0, // 允许长名省略
  },
  addRepoRow: { // 添加已注册仓库列表行
    flexDirection: "row", // 水平排列
    alignItems: "center", // 垂直居中
    gap: 8, // 间距
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 8, // 左右内边距
    paddingVertical: 6, // 上下内边距
  },
  actionRow: { // 底部操作按钮组
    flexDirection: "row", // 水平排列
    flexWrap: "wrap", // 窄屏换行
    alignItems: "center", // 垂直居中
    gap: 8, // 按钮间距
  },
  flowStrip: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 9,
  },
  flowStep: {
    flex: 1,
    minWidth: 140,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
  },
  flowStepNum: {
    width: 18,
    height: 18,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 1,
    flexShrink: 0,
  },
  flowStepNumText: {
    fontSize: 11,
    fontWeight: "700",
  },
  flowStepTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
}); // 结束样式表定义
