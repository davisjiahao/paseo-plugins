import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react"; // 引入 React 状态、Reducer、副作用与异步竞态守卫 Ref
import { Pressable, StyleSheet, Switch, Text, View } from "react-native"; // 遵循项目统一的 React Native 基础原语
import { useQuery } from "@tanstack/react-query"; // 引入分支探测缓存查询 Hook
import {
  usePaseo, // 宿主统一 SDK：支持 workspaces.open / workspaces.create / projects.ref
  useProject, // 读取单条 ProjectRef 快照信息
  useProjects, // 订阅当前主机 Git 项目引用列表
  useRpc, // 调用插件服务端 RPC
  useSettings, // 读取与保存主机级 Repository Sets 与基础目录配置
  type PluginScreenProps, // 插件屏幕标准 Props 类型
  type ProjectRef, // 宿主项目引用类型
} from "@getpaseo/plugin/client"; // 从 Paseo 插件客户端 SDK 导入
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 统一 UI 组件（全部图标严格命中 PascalCase Lucide 白名单）
import { createWorkspaceRpc, listBranchesRpc } from "../../shared/rpc"; // 引入多仓创建与分支查询 RPC
import {
  DEFAULT_WORKSPACE_BASE_DIR, // 默认多仓聚合根目录常量
  RepositorySetSchema, // 校验创建后保存的新仓库组模板
  SafeAliasSchema, // 校验子仓别名合法性
  SafeBranchNameSchema, // 校验分支名合法性
  SafeSlugSchema, // 校验目录 slug 合法性
  pluginSettings, // 插件主机级设置定义
  type CreateRepoSpec, // 子仓提交入参类型
  type RepositorySet, // 仓库组模板类型
} from "../../shared/schema"; // 从共享 Schema 模块导入
import {
  setLastMultiRepoSelection, // Phase 1：多仓建仓成功后记忆选仓组合供「复用上次组合」使用
  setSingleRepoIsolationMode, // 持久化写入单仓三选一隔离模式（DEC-MRW001-06）
  useUiStore, // 订阅设备级 UI Store，跨刷新恢复上次单仓模式
  type SingleRepoIsolationMode, // 单仓隔离模式枚举
} from "../store/ui-store"; // 从插件 UI Store 导入
import { DeviceUiStoreSync } from "../store/use-device-ui-store-sync"; // 非 Web 端挂载设备级 UI Store 持久化同步桥（Web 端返回 null 零开销）
import {
  AddProjectModal, // 复用 T2 公共「现场新增本地项目」弹窗组件（AC-MRW001-08）
  filterPendingAddedProjects, // 复用待同步项目过滤函数，快照推送前立即可见、推送到达自动去重
  mergeAddedProjectSelection, // 复用双键幂等合并函数
  upsertProjectSelection, // 复用幂等勾选加入函数，避免重复添加反转取消
  type AddedProjectResult, // 新增项目成功回调载荷类型
  type ProjectListItem, // 轻量项目描述符类型
} from "./AddProjectModal"; // 从 T2 公共弹窗组件导入
import { BranchPicker, pickDefaultCheckoutBranch } from "./BranchPicker"; // 复用 T2 公共可搜索分支选择器与检出模式默认分支预选函数
import {
  avoidBranchConflicts, // 复用「一键避冲突」纯状态计算函数
  buildDraftsFromLastMultiRepoSelection, // Phase 1：根据 ui-store 记忆的选仓组合构造回填草稿
  collectTakenBranches, // 复用已占分支汇总函数
  computeEffectiveFormValues, // 复用形态、默认标题、slug 与分支推导函数
  executeCreateWorkspaceSubmission, // 复用单/多仓统一提交编排器（含竞态回退、local 零阻塞、多仓有限次重试）
  resolveInitialSetIdParam, // TC-MRW001-13：复用 params.setId 与浏览器 URL query 兜底解析函数
  resolvePendingParamSetToApply, // TC-MRW001-13：复用仅命中后锁定单次套用的模板预选判定函数
  validateCreateWorkspaceForm, // 复用表单校验与折叠冲突外露判定函数
  type BranchQueryEntry, // 分支查询状态类型
  type CreateWorkspaceFormState, // 表单完整状态模型类型
  type SelectedRepoDraft, // 已选仓库草稿项类型
} from "./create-workspace-model"; // 从 T3 纯逻辑与流程模型导入
import { AiJobSubscriptionHost, AiWorkspacePanel } from "./AiWorkspacePanel"; // 改动原因：引入脱离模式切换生命周期的顶层订阅宿主 AiJobSubscriptionHost（CR-P1-02）；业务背景：规划/落盘期切换「手动配置」不卸载订阅不丢终态；影响范围：CreateWorkspaceScreen.tsx
import {
  aiWorkspaceReducer, // 引入 6 态 AI 向导纯 Reducer（提升状态以切换 Tab 无损保留草稿）
  createInitialAiWorkspaceState, // 构造初始 AI 向导状态
  hasActiveAiJob, // 改动原因：引入活跃 AI 任务状态选择器（CR-P1-02）；业务背景：切到手动配置时展示后台 AI 任务仍在运行提示；影响范围：CreateWorkspaceScreen.tsx
  resolveInitialEntryMode, // 双通道解析入口模式（params.entry + URL ?entry=ai，兼容旧 setId）
  type CreateScreenEntryMode, // 顶部双模式枚举（manual | ai）
} from "./ai-workspace-model"; // 从 AI 向导纯逻辑模型导入
import {
  basenameOfPath, // 提取路径末级目录名
  formatWorkspacePreviewPath, // 拼接多仓聚合路径预览文案
  generateAutoSlug, // 生成初始合法 4 位无冲突 slug（ws-MMDD-xxxx）
  resolveCheckoutBranchOccupiedPath, // P1-2：复用统一 checkout 占用路径判定函数，确保当前选择有效性校验与提交口径一致
  resolveDefaultBranchName, // 拼装默认分支名（feat/<slug>）
  resolveUniqueAutoSlug, // 在分支探测返回后自动避让已有分支
  resolveWorkspaceSlug, // 标题/检出分支优先规整、中文回退 autoSlug
  suggestUniqueAlias, // 多仓自动生成不重复子仓别名
} from "./repo-utils"; // 从命名工具模块导入

type StringSet = ReadonlySet<string>; // 简化只读字符串集合类型别名

/** 单仓三选一隔离模式静态分段定义，保证按钮顺序与无障碍名称稳定可测（AC-MRW001-04）。 */
const SINGLE_ISOLATION_OPTIONS: ReadonlyArray<{
  readonly value: SingleRepoIsolationMode; // 持久化枚举值
  readonly label: string; // 分段展示文案
  readonly hint: string; // 简洁辅助说明
}> = [
  { value: "branch-off", label: "新建 Worktree 分支", hint: "隔离新分支开发（默认）" }, // 默认新建 Worktree 分支
  { value: "local", label: "直接打开本地目录", hint: "复用原目录不建分支" }, // 零分支阻塞直开本地目录
  { value: "checkout-branch", label: "检出已有分支", hint: "选定本地或远端分支" }, // 检出已有分支到独立 worktree
]; // 结束单仓分段选项定义

interface GitProjectSelectableRowProps { // 仓库选择行 Props 定义
  readonly projectRef: ProjectRef; // 宿主项目引用
  readonly searchQuery: string; // 当前仓库搜索关键词
  readonly selectedRoots: StringSet; // 已勾选仓根集合
  readonly selectedProjectIds: StringSet; // 已勾选项目 ID 集合
  readonly theme: PluginScreenProps["theme"]; // 宿主主题色板
  readonly onResolved: (item: ProjectListItem) => void; // 上报已加载项目元数据供父级精确判断搜索空态
  readonly onToggle: (info: { // 勾选/取消勾选回调
    readonly projectRef?: ProjectRef; // 项目引用
    readonly projectId: string; // 项目 ID
    readonly repoRoot: string; // 仓根路径
    readonly displayName: string; // 展示名
  }) => void;
} // 结束仓库选择行 Props

/**
 * 已注册本地 Git 仓库多选行：统一复选框语义（勾 1 仓自动单仓、勾 ≥2 仓自动多仓），并按名称/路径实时过滤。
 */
function GitProjectSelectableRow({ // 导出内部项目多选行组件
  projectRef, // 项目引用
  searchQuery, // 搜索关键词
  selectedRoots, // 已选根路径集合
  selectedProjectIds, // 已选项目 ID 集合
  theme, // 主题
  onResolved, // 元数据上报回调
  onToggle, // 切换勾选回调
}: GitProjectSelectableRowProps) { // 组件主体
  const project = useProject(projectRef); // 读取响应式项目快照

  useEffect(() => { // 快照加载后上报名称与路径，供父级计算搜索命中数与空态提示
    if (!project) return; // 未就绪时跳过
    onResolved({ // 上报轻量项目元数据
      projectId: projectRef.id, // 项目 ID
      rootPath: project.rootPath, // 仓根路径
      displayName: project.displayName, // 展示名
    }); // 结束上报
  }, [onResolved, project, projectRef.id]); // 依赖项目元数据变化

  if (!project) return null; // 快照未到达时不渲染空行

  const queryLower = searchQuery.trim().toLowerCase(); // 规范化搜索词
  if (
    queryLower && // 存在关键词时按展示名或路径子串过滤
    !project.displayName.toLowerCase().includes(queryLower) &&
    !project.rootPath.toLowerCase().includes(queryLower)
  ) {
    return null; // 未命中搜索关键词时隐藏该行
  } // 结束关键词过滤

  const selected = selectedRoots.has(project.rootPath) || selectedProjectIds.has(projectRef.id); // 判定勾选态

  return ( // 渲染统一多选仓库行
    <Pressable
      onPress={() =>
        onToggle({ // 切换勾选状态并透传 ProjectRef 供单仓直接调用 projects.ref
          projectRef, // 透传项目引用
          projectId: projectRef.id, // 项目 ID
          repoRoot: project.rootPath, // 仓根路径
          displayName: project.displayName, // 展示名
        })
      }
      accessibilityRole="checkbox" // 无障碍复选框角色
      accessibilityState={{ checked: selected }} // 透传选中状态供 RN 端校验
      aria-checked={selected} // RNW 0.19+ 显式输出 DOM aria-checked 供 E2E 与屏幕阅读器读取
      accessibilityLabel={`选择仓库 ${project.displayName}`} // 稳定无障碍名称
      style={[
        styles.projectRow, // 行容器样式
        {
          borderColor: selected ? theme.colors.accent : theme.colors.border, // 选中强调边框
          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0, // 选中高亮底色
        },
      ]}
    >
      <Icon
        // 严格命中 Paseo 0.18.1 PascalCase Lucide 白名单（CheckSquare / Square）
        name={selected ? "CheckSquare" : "Square"} // 统一复选框图标，彻底消除显式单/多选切换割裂感
        size={16} // 图标尺寸
        color={selected ? theme.colors.accent : theme.colors.foregroundMuted} // 选中态强调色
      />
      <View style={styles.projectRowText}>
        <Text style={[styles.itemTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
          {project.displayName}
        </Text>
        <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
          {project.rootPath}
        </Text>
      </View>
    </Pressable>
  ); // 结束行渲染
} // 结束 GitProjectSelectableRow

interface RepoBranchProbeProps { // 后台分支探测组件 Props
  readonly hostId: string; // 目标主机 ID
  readonly repoRoot: string; // 待探测仓库根路径
  readonly onBranchState: (repoRoot: string, entry: BranchQueryEntry) => void; // 状态回传回调
} // 结束 Props 定义

/**
 * 轻量无视图分支探测挂件：即使高级设置处于折叠态也持续拉取分支与占用信息；
 * 单仓 `local` 模式下父级直接卸载本挂件，确保绝对零分支查询阻塞（TC-MRW001-05）。
 */
function RepoBranchProbe({ hostId, repoRoot, onBranchState }: RepoBranchProbeProps) { // 无视图分支查询组件
  const listBranches = useRpc(listBranchesRpc); // 绑定分支列表 RPC
  const query = useQuery({ // 复用 React Query 30s 缓存避免重复拉取
    queryKey: ["multi-repo", "listBranches", hostId, repoRoot], // 主机+仓库唯一查询键
    queryFn: () => listBranches({ repoRoot }), // 发起只读分支探测 RPC
    staleTime: 30_000, // 30 秒内免重复请求
  }); // 结束查询

  useEffect(() => { // 查询状态变化时同步写回父级状态映射
    onBranchState(repoRoot, { // 回传最新分支快照与加载/错误态
      data: query.data, // 分支列表与占用映射
      isLoading: query.isLoading, // 加载态
      errorMessage: query.error instanceof Error ? query.error.message : undefined, // 错误文案
    }); // 结束回传
  }, [onBranchState, query.data, query.error, query.isLoading, repoRoot]); // 依赖查询态变化

  return null; // 纯后台数据探针，不渲染 DOM
} // 结束 RepoBranchProbe

interface MultiRepoOverrideCardProps { // 多仓高级设置内的单仓覆写卡片 Props
  readonly repo: SelectedRepoDraft<ProjectRef>; // 当前子仓草稿
  readonly branchState?: BranchQueryEntry; // 该仓分支查询状态
  readonly unifiedBranch: string; // 顶部有效统一分支
  readonly duplicateAlias: boolean; // 是否存在别名重复
  readonly theme: PluginScreenProps["theme"]; // 宿主主题色板
  readonly onChange: ( // 子仓字段变更回调
    repoRoot: string, // 目标仓库路径
    patch: Partial<Pick<SelectedRepoDraft<ProjectRef>, "alias" | "baseBranchOverride" | "branchOverride">>, // 局部更新补丁
  ) => void;
  readonly onRemove: (repoRoot: string) => void; // 移除该子仓回调
} // 结束 Props 定义

/**
 * 多仓高级设置内的逐仓覆写卡片：支持子仓别名、目标分支覆写与可搜索 `BranchPicker` 基准分支选择（TC-MRW001-17）。
 */
function MultiRepoOverrideCard({ // 定义多仓子仓覆写卡片组件
  repo, // 子仓草稿
  branchState, // 分支探测状态
  unifiedBranch, // 顶部统一分支
  duplicateAlias, // 别名是否重复
  theme, // 主题
  onChange, // 修改回调
  onRemove, // 移除回调
}: MultiRepoOverrideCardProps) { // 组件主体
  const effectiveBase = (repo.baseBranchOverride ?? branchState?.data?.defaultBranch ?? "main").trim(); // 解析当前基准分支
  const effectiveBranch = (repo.branchOverride ?? unifiedBranch).trim(); // 解析当前目标分支
  const occupiedPath = effectiveBranch ? branchState?.data?.occupiedByWorktrees[effectiveBranch] : undefined; // 检查分支占用
  const aliasValid = SafeAliasSchema.safeParse(repo.alias).success && !duplicateAlias; // 校验别名格式与唯一性
  const branchValid = SafeBranchNameSchema.safeParse(effectiveBranch).success; // 校验目标分支格式

  return ( // 渲染子仓覆写卡片
    <View
      style={[
        styles.repoOverrideCard, // 卡片容器样式
        {
          borderColor: occupiedPath || !aliasValid ? theme.colors.statusDanger : theme.colors.border, // 冲突或别名错误标红
          backgroundColor: theme.colors.surface0, // 内嵌卡片底色
        },
      ]}
    >
      <View style={styles.rowBetween}>
        <View style={styles.flexOne}>
          <Text style={[styles.itemTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
            {repo.displayName}
          </Text>
          <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
            {repo.repoRoot}
          </Text>
        </View>
        <Pressable
          onPress={() => onRemove(repo.repoRoot)} // 从当前工作区移除该子仓
          accessibilityRole="button" // 按钮角色
          accessibilityLabel={`移除仓库 ${repo.displayName}`} // 无障碍名称
          style={[styles.iconChip, { borderColor: theme.colors.border }]} // 紧凑图标按钮
        >
          <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>

      {/* 子仓目录别名（仅多仓高级设置可见，单仓彻底移除） */}
      <View style={styles.fieldGroup}>
        <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>子仓目录别名 (alias)</Text>
        <TextInput
          value={repo.alias} // 受控别名值
          onChangeText={(text) => onChange(repo.repoRoot, { alias: text })} // 更新别名
          placeholder="svc-api" // 占位示例
          placeholderTextColor={theme.colors.foregroundMuted} // 占位色
          autoCapitalize="none" // 禁止自动大写
          autoCorrect={false} // 禁止拼写纠错
          accessibilityLabel={`子仓别名 ${repo.displayName}`} // 稳定无障碍标签
          style={[
            styles.input, // 输入框基础样式
            {
              borderColor: aliasValid ? theme.colors.border : theme.colors.statusDanger, // 异常红框
              backgroundColor: theme.colors.surface1, // 底色
              color: theme.colors.foreground, // 文字色
            },
          ]}
        />
        {!aliasValid ? ( // 别名不合法或重复时展示内联错误
          <Text style={[styles.miniError, { color: theme.colors.statusDanger }]}>
            {duplicateAlias ? "别名与其他仓库重复" : "仅支持字母/数字/._-，禁止 .."}
          </Text>
        ) : null}
      </View>

      {/* 目标分支覆写（留空/恢复时继承统一分支） */}
      <View style={styles.fieldGroup}>
        <View style={styles.rowBetween}>
          <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>目标分支覆写</Text>
          {repo.branchOverride !== null ? ( // 已覆写时提供一键恢复继承统一分支
            <Pressable
              onPress={() => onChange(repo.repoRoot, { branchOverride: null })} // 清空覆写恢复跟随统一分支
              accessibilityRole="button" // 按钮角色
              accessibilityLabel={`恢复统一分支 ${repo.displayName}`} // 无障碍名称
            >
              <Text style={[styles.linkText, { color: theme.colors.accent }]}>恢复统一分支</Text>
            </Pressable>
          ) : null}
        </View>
        <TextInput
          value={effectiveBranch} // 展示当前生效目标分支
          onChangeText={(text) => onChange(repo.repoRoot, { branchOverride: text })} // 写入单仓分支覆写
          placeholder={unifiedBranch || "feat/ws-..."} // 占位提示
          placeholderTextColor={theme.colors.foregroundMuted} // 占位色
          autoCapitalize="none" // 禁止自动大写
          autoCorrect={false} // 禁止纠错
          accessibilityLabel={`目标分支 ${repo.displayName}`} // 供 E2E 精确覆写指定仓库目标分支
          style={[
            styles.input, // 输入框样式
            {
              borderColor: occupiedPath || !branchValid ? theme.colors.statusDanger : theme.colors.border, // 冲突红框
              backgroundColor: theme.colors.surface1, // 底色
              color: theme.colors.foreground, // 文字色
            },
          ]}
        />
        {occupiedPath ? ( // 分支占用内联告警
          <Text style={[styles.miniError, { color: theme.colors.statusDanger }]}>
            分支 "{effectiveBranch}" 已被现有 worktree 占用（{occupiedPath}）
          </Text>
        ) : null}
      </View>

      {/* 基准分支选择器：复用公共可搜索 BranchPicker（突破旧版 4 个 chip 限制，TC-MRW001-17） */}
      <BranchPicker
        label={`基准分支（${repo.displayName}）`} // 含仓库名的标题，支持 E2E 独立检索各仓基准分支
        mode="base" // 基准分支选择模式
        value={effectiveBase} // 当前生效基准分支
        defaultBranch={branchState?.data?.defaultBranch} // 标注默认分支
        localBranches={branchState?.data?.localBranches ?? []} // 全量本地分支
        remoteBranches={branchState?.data?.remoteBranches ?? []} // 全量远端分支
        occupiedByWorktrees={branchState?.data?.occupiedByWorktrees} // 展示占用提示
        loading={Boolean(branchState?.isLoading)} // 加载状态
        placeholder={`搜索 ${repo.displayName} 的基准分支...`} // 搜索占位
        theme={theme} // 透传宿主主题
        onChange={(nextBranch) => onChange(repo.repoRoot, { baseBranchOverride: nextBranch })} // 写入该仓基准分支覆写
      />
    </View>
  ); // 结束卡片渲染
} // 结束 MultiRepoOverrideCard

/**
 * MRW-001 重构版「新建工作区」向导页（注册于 `addScreen("create-multi-repo")`）：
 * - 置顶选仓 + 现场「+ 新增本地项目」+ 仓库组 Chip + 关键词实时搜索；
 * - 移除显式单/多仓切换，按勾选数与模板绑定态自动推导形态；
 * - 单仓极简三模式（默认 Worktree 分支 / 直开本地目录 / 检出已有分支，持久化记忆），零 alias、零重复分支框；
 * - 多仓可选标题 + 折叠高级设置 + 折叠冲突外露告警 + 自动命名提交冲突最多 3 次自动换 4 位后缀重试。
 */
export interface CreateWorkspaceScreenProps extends PluginScreenProps {
  /** 可选：桌面端规划面板打开动作是否自带工作区路由跳转（Paseo 0.18.x 为 true，0.19+/0.22.1 workspaceLayout 为 false）。 */
  readonly planningPanelNavigatesWorkspace?: boolean;
  /** 可选打开工作区独立规划面板回调（MRA-002 秒建跳转直达） */
  readonly onOpenPlanningPanel?: (
    workspaceId: string,
    options?: {
      readonly defer?: boolean;
      readonly layout?: PluginScreenProps["layout"] | null;
      readonly navigateViaPanel?: boolean;
      readonly hostId?: string;
    },
  ) => void;
}

export function CreateWorkspaceScreen({ // 导出重构后的新建工作区页面组件
  theme, // 宿主主题色板
  host, // 当前目标主机摘要
  layout, // 宿主布局信息
  navigation, // 宿主导航对象
  params, // 路由参数（兼容 params.setId，静默兼容旧 params.mode 不报错）
  planningPanelNavigatesWorkspace,
  onOpenPlanningPanel, // 可选打开工作区独立规划面板回调
}: CreateWorkspaceScreenProps) { // 组件主体开始
  const paseo = usePaseo(); // 读取宿主 Paseo API（workspaces.open / workspaces.create / projects.ref）
  const toast = useToast(); // 轻提示组件
  const settings = useSettings(pluginSettings); // 读取主机级配置（workspaceBaseDir 与 repositorySets）
  const uiStore = useUiStore(); // 读取持久化的单仓隔离模式偏好（DEC-MRW001-06）
  const createWorkspace = useRpc(createWorkspaceRpc); // 绑定多仓工作区创建 RPC

  const projectRefs = useProjects({ // 订阅当前主机全部 Git 项目引用
    hosts: [host.id], // 仅限当前目标主机
    where: (p) => p.kind === "git", // 仅筛选 Git 仓库
    orderBy: ["displayName", "asc"], // 按名称升序展示
  }); // 结束项目订阅

  // 静默读取旧 params.mode 仅做兼容性兜底声明，不再据此渲染或锁定显式单/多仓模式按钮（AC-MRW001-01）
  void params.mode; // 显式忽略旧参数防止未用告警且绝不报错

  // MRA-001 顶部双模式切换态与提升的 AI 向导状态：切 Tab 无损保留手动与 AI 双方草稿（TC-MRA001-01 / 02）
  const [entryMode, setEntryMode] = useState<CreateScreenEntryMode>(() => resolveInitialEntryMode({ params })); // 按 params.entry / URL query 解析初始模式
  const [aiFocusSeq, setAiFocusSeq] = useState(0); // 改动原因：维护 AI 模式聚焦请求序号（QA-P1-01）；业务背景：每次经侧栏、Command Center 重入或手动切至 AI 模式时递增，驱动需求框可靠自动聚焦；影响范围：CreateWorkspaceScreen.tsx、AiWorkspacePanel.tsx
  const [aiWizardState, dispatchAiWizard] = useReducer(aiWorkspaceReducer, undefined, createInitialAiWorkspaceState); // 提升 AI 六态状态机避免切换模式丢失输入与预览
  const [aiStartingSession, setAiStartingSession] = useState(false); // 同步 AI 秒建规划区提交态，锁定顶部 Tab 防误触
  const aiNavigatedWorkspaceIdRef = useRef<string | null>(null); // 改动原因：将 AI 自动导航防重 Ref 提升至父屏幕（CR-P1-02）；业务背景：完成态切换手动与 AI 模式再切回时绝不重复触发 openWorkspace；影响范围：CreateWorkspaceScreen.tsx、AiWorkspacePanel.tsx
  const aiJobRunning = hasActiveAiJob(aiWizardState); // 改动原因：实时检测后台是否有活跃 AI 规划或落盘订阅（CR-P1-02）；业务背景：切换至手动模式时给出非阻断后台运行提示；影响范围：CreateWorkspaceScreen.tsx
  useEffect(() => { // 当用户从侧边栏或命令面板携带新 entry 参数重入同一屏幕时同步切换模式并触发需求框聚焦
    const explicit = params.entry?.trim().toLowerCase(); // 读取显式入口参数
    if (explicit === "ai" || explicit === "manual") { // 仅在显式指定时切换，避免覆盖用户手工切换
      setEntryMode(explicit); // 同步至目标模式
      if (explicit === "ai") { // 直达 AI 模式时递增聚焦序号确保已挂载页面重入也能聚焦（QA-P1-01）
        setAiFocusSeq((prev) => prev + 1); // 触发需求输入框补焦
      } // 结束 AI 聚焦触发
    } // 结束显式参数同步
  }, [params.entry]); // 仅响应路由 entry 参数变化
  const aiSettings = settings.status === "ready" ? settings.values.ai : undefined; // 读取主机级 AI 默认配置透传给 AI 面板

  // 核心表单状态：默认使用合法 4 位无冲突自动 slug，标题/slug/分支均可不填直接一键创建
  const [autoSlug, setAutoSlug] = useState<string>(() => generateAutoSlug()); // 会话级合法 4 位自动 slug
  const [title, setTitle] = useState(""); // 可选工作区标题（留空走自动标题）
  const [slug, setSlug] = useState(""); // 手动覆盖目录 slug 输入值
  const [slugEdited, setSlugEdited] = useState(false); // 是否手动编辑过 slug
  const [unifiedBranch, setUnifiedBranch] = useState(""); // 手动覆盖目标分支输入值
  const [branchEdited, setBranchEdited] = useState(false); // 是否手动编辑过目标分支
  const [checkoutBranch, setCheckoutBranch] = useState(""); // 单仓 checkout-branch 选中的待检出分支
  const [selectedSetId, setSelectedSetId] = useState<string | undefined>(undefined); // 当前套用的 Repository Set ID
  const [selectedRepos, setSelectedRepos] = useState<SelectedRepoDraft<ProjectRef>[]>([]); // 当前已选仓库列表
  const [branchStates, setBranchStates] = useState<Record<string, BranchQueryEntry>>({}); // 各仓库分支探测状态表
  const [repoSearchQuery, setRepoSearchQuery] = useState(""); // 第 1 区仓库搜索关键词
  const [advancedExpanded, setAdvancedExpanded] = useState(false); // 高级设置折叠态（默认折叠）
  const [partialTolerance, setPartialTolerance] = useState(true); // Phase 2：多仓（>=2仓）向导 UI 默认开启局部容错，保留显式关闭退回严格全回滚的能力
  const [saveAsSet, setSaveAsSet] = useState(false); // 多仓创建后是否保存为新仓库组
  const [newSetName, setNewSetName] = useState(""); // 新仓库组名称
  const [submitting, setSubmitting] = useState(false); // 提交加载态
  const [submitError, setSubmitError] = useState<string | null>(null); // 提交失败内联错误（保留全部表单输入）

  // 现场新增项目弹窗状态与快照推送前临时缓存（TC-MRW001-04 / 18 / 19）
  const [addProjectOpen, setAddProjectOpen] = useState(false); // 控制公共 AddProjectModal 开关
  const [localAddedProjects, setLocalAddedProjects] = useState<ProjectListItem[]>([]); // 刚注册但尚未推送进 useProjects 的临时项目列表
  const [resolvedProjectMap, setResolvedProjectMap] = useState<Record<string, ProjectListItem>>({}); // 记录已加载 ProjectRef 元数据用于搜索空态判定

  // 遵循 async-ui-stale-write-guard：挂载守卫 + 提交操作序号防卸载/并发提交过期回包写状态
  const mountedRef = useRef(true); // 挂载标志
  const submitOpIdRef = useRef(0); // 提交操作递增序号
  useEffect(() => { // 维护生命周期守卫
    mountedRef.current = true; // 标记已挂载
    return () => { // 卸载时作废未完成提交
      mountedRef.current = false; // 阻断卸载后状态写入
      submitOpIdRef.current += 1; // 作废进行中的提交任务
    }; // 结束卸载清理
  }, []); // 仅在挂载/卸载执行

  const baseDir = // 读取主机配置的聚合父目录，未就绪时回退默认值
    settings.status === "ready" ? settings.values.workspaceBaseDir : DEFAULT_WORKSPACE_BASE_DIR;
  const repoSets = settings.status === "ready" ? settings.values.repositorySets : []; // 读取全部 Repository Sets 模板
  const selectedSetName = useMemo( // 查找当前套用模板名称供默认标题推导
    () => repoSets.find((s) => s.id === selectedSetId)?.name, // 命中返回模板名
    [repoSets, selectedSetId], // 依赖模板列表与当前选中模板 ID
  ); // 结束模板名查找

  const singleIsolationMode = uiStore.singleRepoIsolationMode; // 从持久化 UI Store 读取单仓模式

  // 汇总当前完整表单状态供纯模型函数计算有效值、校验与提交
  const formState: CreateWorkspaceFormState<ProjectRef> = useMemo(
    () => ({
      selectedRepos, // 已选仓库
      selectedSetId, // 套用模板 ID
      selectedSetName, // 模板名称
      singleIsolationMode, // 单仓三选一模式
      checkoutBranch, // 检出分支
      title, // 标题输入
      autoSlug, // 自动 slug
      slug, // 手改 slug
      slugEdited, // 是否手改 slug
      unifiedBranch, // 手改统一分支
      branchEdited, // 是否手改分支
      advancedExpanded, // 高级区折叠态
      partialTolerance, // 多仓局部容错开关
      saveAsSet, // 是否保存模板
      newSetName, // 新模板名称
    }),
    [
      advancedExpanded,
      autoSlug,
      branchEdited,
      checkoutBranch,
      newSetName,
      partialTolerance,
      saveAsSet,
      selectedRepos,
      selectedSetId,
      selectedSetName,
      singleIsolationMode,
      slug,
      slugEdited,
      title,
      unifiedBranch,
    ],
  ); // 结束表单快照聚合

  const effective = useMemo(() => computeEffectiveFormValues(formState), [formState]); // 实时推导形态与默认命名
  const validation = useMemo( // 实时校验表单与折叠区冲突外露状态
    () => validateCreateWorkspaceForm(formState, branchStates), // 调用纯校验函数
    [branchStates, formState], // 依赖表单与分支状态
  ); // 结束校验缓存

  // 过滤出尚未推送到 useProjects 快照的临时新项目（推送到达后自动消去避免双行展示）
  const knownProjectIds = useMemo(() => new Set(projectRefs.map((ref) => ref.id)), [projectRefs]); // 已知快照 ID 集合
  const pendingAddedProjects = useMemo( // 待同步临时新项目列表
    () => filterPendingAddedProjects(localAddedProjects, knownProjectIds), // 快照到达后自动去重
    [knownProjectIds, localAddedProjects], // 依赖快照与临时缓存
  ); // 结束待同步计算
  const filteredPendingAddedProjects = useMemo(() => { // 对待同步临时项同步应用关键词搜索过滤
    const q = repoSearchQuery.trim().toLowerCase(); // 规范化关键词
    if (!q) return pendingAddedProjects; // 空搜索返回全部临时项
    return pendingAddedProjects.filter( // 按名称与路径过滤
      (item) => item.displayName.toLowerCase().includes(q) || item.rootPath.toLowerCase().includes(q),
    ); // 结束过滤
  }, [pendingAddedProjects, repoSearchQuery]); // 结束临时项过滤

  // 计算搜索框是否有命中项，确保搜索无结果时给出清晰空态提示（AC-MRW001-01）
  const hasVisibleSearchMatch = useMemo(() => { // 统计已加载项目与临时项目在当前搜索词下是否存在命中
    const q = repoSearchQuery.trim().toLowerCase(); // 规范化关键词
    if (!q) return true; // 无搜索词不显示搜索无结果空态
    if (filteredPendingAddedProjects.length > 0) return true; // 临时项目有命中
    for (const ref of projectRefs) { // 检查已知项目引用是否命中
      const meta = resolvedProjectMap[ref.id]; // 读取已上报元数据
      if (!meta) return true; // 若有项目尚未完成初次渲染，暂不误报空态
      if (meta.displayName.toLowerCase().includes(q) || meta.rootPath.toLowerCase().includes(q)) {
        return true; // 至少命中 1 条
      }
    } // 结束循环
    return false; // 全部项目均未命中搜索词
  }, [filteredPendingAddedProjects.length, projectRefs, repoSearchQuery, resolvedProjectMap]); // 结束命中判断

  const handleProjectResolved = useCallback((item: ProjectListItem) => { // 接收已渲染 ProjectRow 的元数据上报（去重防无意义重渲染）
    setResolvedProjectMap((prev) => { // 按需写入映射
      const existing = prev[item.projectId]; // 读取旧记录
      if (existing && existing.displayName === item.displayName && existing.rootPath === item.rootPath) {
        return prev; // 未变化则短路返回原对象
      } // 结束短路
      return { ...prev, [item.projectId]: item }; // 更新元数据
    }); // 结束更新
  }, []); // 结束上报回调

  const applyRepositorySet = useCallback( // 套用或取消 Repository Set 模板：再点已激活模板则取消批量选择，保留 1 仓模板进 multi 态
    (repoSet: RepositorySet) => { // 接收目标模板
      setSubmitError(null); // 清除旧提交报错
      if (selectedSetId === repoSet.id) { // 再次点击同一已激活模板 Chip -> 取消模板并清空批量勾选（TC-MRW001-13）
        setSelectedSetId(undefined); // 清空模板绑定
        setSelectedRepos([]); // 清空批量选仓
        return; // 结束取消
      } // 结束取消分支
      setSelectedSetId(repoSet.id); // 绑定模板 ID（即使仅 1 仓也保持 multi 态以保留 setId）
      setSelectedRepos( // 批量载入模板内全部仓库配置
        repoSet.repos.map((item) => ({ // 转换为 SelectedRepoDraft
          projectRef: projectRefs.find((ref) => ref.id === item.projectId), // 尽量补齐现有 ProjectRef
          projectId: item.projectId, // 项目 ID
          repoRoot: item.repoRoot, // 仓根路径
          displayName: basenameOfPath(item.repoRoot) || item.alias, // 展示名
          alias: item.alias, // 模板预设子仓别名
          baseBranchOverride: item.defaultBaseBranch ?? repoSet.defaultBaseBranch ?? null, // 模板预设基准分支
          branchOverride: null, // 目标分支跟随顶部统一分支
        })),
      ); // 结束批量设置
    },
    [projectRefs, selectedSetId], // 依赖现有项目引用与当前模板 ID
  ); // 结束模板应用回调

  // TC-MRW001-13：URL/params.setId 兼容（优先 params.setId，缺失时安全兜底 window.location.search；仅命中并套用目标模板后按 ID 锁定防重复覆盖）
  const targetParamSetId = resolveInitialSetIdParam(params); // 解析路由参数或浏览器 URL query 中的 setId（静默忽略旧 mode 参数）
  const appliedParamSetIdRef = useRef<string | null>(null); // 仅记录已实际套用的目标 setId，未命中时不提前锁死以便新模板同步后自动生效
  useEffect(() => { // 监听目标 setId 与设置同步状态
    if (settings.status !== "ready") return; // 设置尚未就绪时等待
    const found = resolvePendingParamSetToApply({ // 按目标 setId、已套用记录与当前模板集合判断是否执行自动套用
      targetSetId: targetParamSetId, // 当前目标模板 ID
      appliedParamSetId: appliedParamSetIdRef.current, // 已成功套用过的模板 ID
      settingsReady: true, // 设置已就绪
      repositorySets: settings.values.repositorySets, // 最新模板列表
    }); // 结束套用判定
    if (!found) return; // 未命中时不锁定，等待后续 settings 刷新同步到目标模板后再套用
    appliedParamSetIdRef.current = found.id; // 命中并开始套用后锁定该 setId，保证用户后续取消或修改不被强制覆盖
    setSelectedSetId(found.id); // 绑定模板 ID
    setSelectedRepos( // 载入模板仓库
      found.repos.map((item) => ({ // 转换为草稿仓条目
        projectRef: projectRefs.find((ref) => ref.id === item.projectId), // 尽量补齐现有 ProjectRef
        projectId: item.projectId, // 项目 ID
        repoRoot: item.repoRoot, // 仓根路径
        displayName: basenameOfPath(item.repoRoot) || item.alias, // 展示名
        alias: item.alias, // 模板预设子仓别名
        baseBranchOverride: item.defaultBaseBranch ?? found.defaultBaseBranch ?? null, // 模板预设基准分支
        branchOverride: null, // 目标分支跟随顶部统一分支
      })),
    ); // 结束模板载入
  }, [projectRefs, settings, targetParamSetId]); // 依赖模板列表更新、项目引用与目标 setId

  // 当分支列表探测返回后，若当前为自动命名态且默认分支与已有/占用分支撞名，自动换新 4 位无冲突 slug
  useEffect(() => { // 自动避让客户端已知本地/占用分支
    if (effective.derivedKind === "empty") return; // 未选仓无需避让
    if (effective.derivedKind === "single" && singleIsolationMode === "local") return; // local 模式不依赖分支
    if (slugEdited || branchEdited) return; // 用户手动编辑过的值绝不静默改写
    const taken = collectTakenBranches(selectedRepos, branchStates); // 汇总全部本地与占用分支
    const currentBranch = resolveDefaultBranchName(autoSlug).toLowerCase(); // 计算当前自动分支小写形式
    const hasAutoCollision = Array.from(taken).some((b) => b.toLowerCase() === currentBranch); // 大小写不敏感查重
    if (!hasAutoCollision) return; // 无冲突保持当前自动 slug 稳定不闪烁
    const unique = resolveUniqueAutoSlug(taken, { takenSlugs: new Set([autoSlug]) }); // 有限次换新 4 位后缀
    if (unique.ok) { // 成功生成新无冲突 slug
      setAutoSlug(unique.slug); // 更新会话自动 slug
    } // 结束更新
  }, [autoSlug, branchEdited, branchStates, effective.derivedKind, selectedRepos, singleIsolationMode, slugEdited]); // 依赖分支状态与编辑态

  // 单仓「检出已有分支」模式：仓库切换或分支列表首次加载后，经 pickDefaultCheckoutBranch 自动预选首个可用非默认本地分支
  const singleRepoRoot = effective.derivedKind === "single" ? selectedRepos[0]?.repoRoot : undefined; // 单仓根路径
  const singleBranchData = singleRepoRoot ? branchStates[singleRepoRoot]?.data : undefined; // 单仓已加载分支数据
  const lastAutoCheckoutRepoRef = useRef<string | undefined>(undefined); // 记录上次执行过默认预选的仓库路径
  useEffect(() => { // 维护单仓检出模式自动预选逻辑（TC-MRW001-17）
    if (effective.derivedKind !== "single" || singleIsolationMode !== "checkout-branch" || !singleRepoRoot) {
      return; // 非单仓检出模式不干预
    }
    if (!singleBranchData) return; // 分支列表尚未返回时等待
    const currentTrimmed = checkoutBranch.trim(); // 当前已选分支
    const allKnown = new Set([...singleBranchData.localBranches, ...singleBranchData.remoteBranches]); // 当前仓库全部分支集合
    const currentValidAndFree = // P1-2：判定当前选中分支是否属于该仓且按归一化检出短名未被占用
      Boolean(currentTrimmed) &&
      allKnown.has(currentTrimmed) &&
      resolveCheckoutBranchOccupiedPath(currentTrimmed, singleBranchData) === null; // 复用统一占用判定，若远端分支对应本地短名已被占用则触发重新预选
    if (lastAutoCheckoutRepoRef.current === singleRepoRoot && currentValidAndFree) { // 同仓库且当前选择仍有效时不覆盖用户选择
      return; // 保持用户已选分支
    }
    const defaultPick = pickDefaultCheckoutBranch({ // 按优先级计算首个未占用非默认本地分支
      defaultBranch: singleBranchData.defaultBranch, // 默认分支
      localBranches: singleBranchData.localBranches, // 全量本地分支
      remoteBranches: singleBranchData.remoteBranches, // 全量远端分支
      occupiedByWorktrees: singleBranchData.occupiedByWorktrees, // 占用映射
    }); // 结束预选计算
    lastAutoCheckoutRepoRef.current = singleRepoRoot; // 记录已完成自动预选的仓库
    setCheckoutBranch(defaultPick); // 写入默认预选分支
  }, [checkoutBranch, effective.derivedKind, singleBranchData, singleIsolationMode, singleRepoRoot]); // 依赖单仓分支与模式变化

  const handleToggleProject = useCallback( // 勾选或取消勾选任意仓库：统一复选语义，手动变更自动退出模板绑定
    (info: {
      readonly projectRef?: ProjectRef;
      readonly projectId: string;
      readonly repoRoot: string;
      readonly displayName: string;
    }) => {
      setSelectedSetId(undefined); // 手动改选仓库自动退出模板绑定，按最新选仓数重新推导单/多仓
      setSubmitError(null); // 清除旧提交错误
      setSelectedRepos((prev) => { // 不可变更新已选列表
        const exists = prev.some((r) => r.repoRoot === info.repoRoot || r.projectId === info.projectId); // 检查是否已勾选
        if (exists) { // 已勾选则取消勾选
          return prev.filter((r) => r.repoRoot !== info.repoRoot && r.projectId !== info.projectId); // 移除对应项
        } // 结束取消分支
        const alias = suggestUniqueAlias( // 为新勾选仓库自动分配互不重复的子仓别名（TC-MRW001-21）
          basenameOfPath(info.repoRoot) || info.displayName, // 优先用目录名生成别名
          prev.map((r) => r.alias), // 避让已有别名
        ); // 结束别名生成
        return [ // 追加到已选列表
          ...prev,
          {
            projectRef: info.projectRef, // 缓存引用供单仓快速提交
            projectId: info.projectId, // 项目 ID
            repoRoot: info.repoRoot, // 仓根路径
            displayName: info.displayName, // 展示名
            alias, // 自动去重别名
            baseBranchOverride: null, // 默认跟随仓库默认分支
            branchOverride: null, // 默认跟随顶部统一分支
          },
        ]; // 结束追加
      }); // 结束列表更新
    },
    [],
  ); // 结束勾选切换回调

  const handleProjectAdded = useCallback( // AddProjectModal 成功回调：缓存临时项 + 幂等勾选不取消 + 退出模板绑定（TC-MRW001-04/18/19）
    (added: AddedProjectResult) => { // 接收注册成功结果
      const nextItem: ProjectListItem = { // 构造待同步展示项
        projectId: added.projectId, // 项目 ID
        rootPath: added.rootPath, // 规范化仓根
        displayName: added.displayName, // 展示名
      }; // 结束构造
      setLocalAddedProjects((prev) => mergeAddedProjectSelection(prev, [nextItem])); // 幂等合并进临时缓存，快照未到达前立即可见
      setSelectedSetId(undefined); // 新增项目后退出旧模板绑定
      setSubmitError(null); // 清除旧提交报错
      setSelectedRepos((prev) => { // 幂等加入已选列表：若已勾选则保持选中绝不反转取消
        const alias = suggestUniqueAlias( // 为新项目生成唯一别名
          basenameOfPath(added.rootPath) || added.displayName, // 目录名优先
          prev.map((r) => r.alias), // 避让已有别名
        ); // 结束别名生成
        return upsertProjectSelection(prev, { // 调用幂等合并工具
          projectRef: projectRefs.find((ref) => ref.id === added.projectId), // 若快照已同步则附带 ref，未同步提交时自动回退 workspaces.create
          projectId: added.projectId, // 项目 ID
          repoRoot: added.rootPath, // 规范化仓根
          displayName: added.displayName, // 展示名
          alias, // 唯一别名
          baseBranchOverride: null, // 默认基准分支
          branchOverride: null, // 默认目标分支
        }); // 结束幂等合并
      }); // 结束选中状态更新
      setAddProjectOpen(false); // 关闭弹窗留在向导原页
    },
    [projectRefs], // 依赖当前项目引用列表
  ); // 结束现场新增项目回调

  const handleClearSelection = useCallback(() => { // 清空全部已选仓库与模板绑定，恢复空态
    setSelectedSetId(undefined); // 清空模板绑定
    setSelectedRepos([]); // 清空选仓
    setSubmitError(null); // 清除错误
  }, []); // 结束清空回调

  const handleExitTemplateOnly = useCallback(() => { // 仅退出模板绑定而保留当前勾选仓库（用于 1 仓模板退回单仓态，TC-MRW001-13）
    setSelectedSetId(undefined); // 清除 setId 使 deriveWorkspaceKind 重新按勾选数推导
    setSubmitError(null); // 清除错误
  }, []); // 结束退出模板回调

  const availableProjectsForReuse = useMemo(() => {
    const byId = new Map<
      string,
      {
        readonly projectRef?: ProjectRef;
        readonly projectId: string;
        readonly repoRoot: string;
        readonly displayName: string;
      }
    >();
    for (const ref of projectRefs) {
      const resolved = resolvedProjectMap[ref.id];
      if (resolved) {
        byId.set(ref.id, {
          projectRef: ref,
          projectId: ref.id,
          repoRoot: resolved.rootPath,
          displayName: resolved.displayName,
        });
      }
    }
    for (const item of localAddedProjects) {
      if (!byId.has(item.projectId)) {
        byId.set(item.projectId, {
          projectId: item.projectId,
          repoRoot: item.rootPath,
          displayName: item.displayName,
        });
      }
    }
    return Array.from(byId.values());
  }, [localAddedProjects, projectRefs, resolvedProjectMap]);

  const lastSelectionDraftsPreview = useMemo(
    () =>
      buildDraftsFromLastMultiRepoSelection({
        selection: uiStore.lastMultiRepoSelection,
        availableProjects: availableProjectsForReuse,
      }),
    [availableProjectsForReuse, uiStore.lastMultiRepoSelection],
  );

  const handleApplyLastSelection = useCallback(() => {
    if (lastSelectionDraftsPreview.drafts.length === 0) return;
    setSelectedSetId(undefined);
    setSelectedRepos([...lastSelectionDraftsPreview.drafts]);
    setSubmitError(null);
    if (lastSelectionDraftsPreview.missingCount > 0) {
      toast.show(
        `已恢复 ${lastSelectionDraftsPreview.drafts.length} 个仓库（另有 ${lastSelectionDraftsPreview.missingCount} 个原项目已不可用）`,
        { variant: "warning" },
      );
    }
  }, [lastSelectionDraftsPreview, toast]);

  const handleRepoChange = useCallback( // 更新多仓高级区中单个子仓的别名、基准分支或目标分支覆写
    (
      repoRoot: string, // 目标仓根路径
      patch: Partial<Pick<SelectedRepoDraft<ProjectRef>, "alias" | "baseBranchOverride" | "branchOverride">>, // 局部补丁
    ) => {
      setSelectedRepos((prev) => // 不可变替换目标子仓
        prev.map((item) => (item.repoRoot === repoRoot ? { ...item, ...patch } : item)),
      );
      setSubmitError(null); // 用户修改配置后清除旧提交报错
    },
    [],
  ); // 结束子仓更新回调

  const handleRemoveRepo = useCallback((repoRoot: string) => { // 从高级区移除单个子仓并自动解除模板绑定
    setSelectedSetId(undefined); // 解除模板绑定
    setSelectedRepos((prev) => prev.filter((item) => item.repoRoot !== repoRoot)); // 移除目标仓
    setSubmitError(null); // 清除旧错误
  }, []); // 结束移除回调

  const handleBranchState = useCallback((repoRoot: string, entry: BranchQueryEntry) => { // 接收后台探针回传的分支状态（浅比对防无意义重渲染）
    setBranchStates((prev) => { // 不可变更新映射
      const current = prev[repoRoot]; // 读取旧状态
      if (
        current &&
        current.isLoading === entry.isLoading &&
        current.errorMessage === entry.errorMessage &&
        current.data === entry.data
      ) {
        return prev; // 相同状态直接短路
      }
      return { ...prev, [repoRoot]: entry }; // 写入最新状态
    });
  }, []); // 结束分支状态同步

  const handleAvoidConflict = useCallback(() => { // 点击「一键避冲突」按钮：用纯函数生成全新无冲突分支并写回表单（TC-MRW001-15）
    const outcome = avoidBranchConflicts(formState, branchStates); // 执行避冲突计算
    if (!outcome.ok) { // 耗尽时展示清晰错误提示并保留用户输入
      setSubmitError(outcome.error); // 内联提示
      toast.error(outcome.error); // 轻提示反馈
      return; // 提前返回
    }
    setAutoSlug(outcome.nextForm.autoSlug); // 更新自动 slug
    setSlug(outcome.nextForm.slug); // 同步目录 slug
    setUnifiedBranch(outcome.nextForm.unifiedBranch); // 更新目标分支
    setBranchEdited(outcome.nextForm.branchEdited); // 同步编辑态
    setSelectedRepos([...outcome.nextForm.selectedRepos]); // 写回更新后的子仓覆写列表
    setSubmitError(null); // 清除历史错误
    toast.show(`已自动切换为无冲突分支 ${outcome.generatedBranch}`, { variant: "success" }); // 反馈已解除冲突
  }, [branchStates, formState, toast]); // 依赖表单、分支状态与提示组件

  const handleSubmit = useCallback(async () => { // 统一提交处理：委托纯异步编排器并带 operationId 竞态保护
    if (submitting) return; // 防重复连点提交
    if (!validation.canSubmit) { // 校验未通过时内联展示首条原因
      setSubmitError(validation.problem ?? "表单校验未通过"); // 显示原因
      return; // 拦截提交
    }

    const opId = ++submitOpIdRef.current; // 分配提交操作序号防卸载/并发过期回包污染状态
    setSubmitting(true); // 进入提交中态
    setSubmitError(null); // 清除上一次提交报错

    const outcome = await executeCreateWorkspaceSubmission<ProjectRef>({ // 委托共享纯提交编排器执行全部路径
      hostId: host.id, // 当前主机 ID
      form: formState, // 传入完整受控表单快照
      branchStates, // 传入分支探测状态
      deps: { // 注入真实宿主 SDK 与插件 RPC
        openWorkspace: (cwd) => paseo.workspaces.open(cwd), // 单仓 local 原生直开或容器导航兜底（TC-MRS001-15）
        createMultiWorkspace: (input) => createWorkspace(input), // 改动原因：单仓 branch-off/checkout-branch 与多仓统一走 createWorkspaceRpc 创建容器；业务背景：TC-MRS001-15；影响范围：CreateWorkspaceScreen 提交入口
        saveRepositorySet: // 可选保存新仓库组模板回调
          settings.status === "ready"
            ? async ({ name, repos }: { readonly name: string; readonly repos: readonly CreateRepoSpec[] }) => {
                const candidate = RepositorySetSchema.safeParse({ // 校验新模板结构
                  id: `set-${Date.now().toString(36)}`, // 生成唯一模板 ID
                  name, // 模板名称
                  repos: repos.map((r) => ({ // 转换为模板仓条目
                    projectId: r.projectId,
                    repoRoot: r.repoRoot,
                    alias: r.alias,
                    defaultBaseBranch: r.baseBranch,
                  })),
                }); // 结束校验
                if (!candidate.success) return false; // 校验失败返回 false 触发非致命警告
                return Boolean(
                  await settings.save(
                    {
                      ...settings.values,
                      repositorySets: [...settings.values.repositorySets, candidate.data],
                    },
                    settings.revision,
                  ),
                ); // 返回保存结果
              }
            : undefined,
        navigateToWorkspace: navigation?.openWorkspace // 注入宿主导航函数
          ? (target) => navigation.openWorkspace!(target) // 跳转到新建或复用的工作区
          : undefined,
        isActive: () => mountedRef.current && opId === submitOpIdRef.current, // P1-4：导航前核验页面未卸载且当前提交仍为最新，阻断离开向导后的迟到跳转
      }, // 结束依赖注入
    }); // 结束提交执行

    if (!mountedRef.current || opId !== submitOpIdRef.current) { // await 恢复后校验挂载态与操作序号防 stale write
      return; // 过期提交结果静默丢弃
    } // 结束竞态守卫

    setSubmitting(false); // 结束提交加载态

    if (!outcome.ok) { // 提交失败：严格保留全部用户输入并在原页展示错误以支持原地重试（TC-MRW001-24）
      const message = outcome.error ?? "操作失败，请重试"; // 提取错误文案
      setSubmitError(message); // 内联展示错误横幅
      toast.error(effective.derivedKind === "single" && singleIsolationMode === "local" ? `打开失败：${message}` : `创建工作区失败：${message}`); // 轻提示
      return; // 保留全部状态结束
    } // 结束失败处理

    if (outcome.savedSetWarning) { // 若多仓创建成功但保存模板失败，给出非致命警告
      toast.show(outcome.savedSetWarning, { variant: "warning" }); // 展示非致命提示
    } // 结束模板警告处理

    if (outcome.kind === "single-local") { // 本地直开成功轻提示
      toast.show(`已打开本地工作区「${outcome.finalTitle ?? effective.effectiveTitle}」`, { variant: "success" }); // 提示直开成功
    } else { // Worktree / 多仓创建成功轻提示
      if (outcome.kind === "multi" && formState.selectedRepos.length >= 2) {
        const baseBranches: Record<string, string> = {};
        for (const r of formState.selectedRepos) {
          const resolvedBase = (
            r.baseBranchOverride ??
            branchStates[r.repoRoot]?.data?.defaultBranch ??
            "main"
          ).trim();
          if (resolvedBase) {
            baseBranches[r.projectId] = resolvedBase;
          }
        }
        setLastMultiRepoSelection({
          projectIds: formState.selectedRepos.map((r) => r.projectId),
          baseBranches,
          savedAt: new Date().toISOString(),
        });
      }
      toast.show(`工作区「${outcome.finalTitle ?? effective.effectiveTitle}」创建成功`, { variant: "success" }); // 提示创建成功
    } // 结束成功提示
  }, [
    branchStates,
    createWorkspace,
    effective.derivedKind,
    effective.effectiveTitle,
    formState,
    host.id,
    navigation,
    paseo.workspaces, // 改动原因：移除不再于 handleSubmit 内引用的 paseo.projects/projectRefs 依赖；业务背景：单仓 Worktree 统一走 createWorkspaceRpc（TC-MRS001-15）；影响范围：CreateWorkspaceScreen handleSubmit
    settings,
    singleIsolationMode,
    submitting,
    toast,
    validation.canSubmit,
    validation.problem,
  ]); // 结束提交回调

  // 预计算选中集合与重复别名集合供子组件消费
  const selectedRoots = useMemo(() => new Set(selectedRepos.map((item) => item.repoRoot)), [selectedRepos]); // 已选仓根集合
  const selectedProjectIds = useMemo(() => new Set(selectedRepos.map((item) => item.projectId)), [selectedRepos]); // 已选项目 ID 集合
  const duplicateAliasSet = useMemo(() => { // 计算多仓重复别名集合（大小写不敏感）
    const counts = new Map<string, number>(); // 别名计数表
    for (const r of selectedRepos) { // 统计频次
      const key = r.alias.trim().toLowerCase(); // 规范化键
      counts.set(key, (counts.get(key) ?? 0) + 1); // 频次加 1
    }
    const dups: string[] = []; // 收集重复别名
    for (const [k, count] of counts.entries()) {
      if (count > 1) dups.push(k); // 超过 1 次标记重复
    }
    return new Set(dups); // 返回重复集合
  }, [selectedRepos]); // 结束重复别名计算

  // 顶部状态徽标文案与视觉色档（替代旧版显式单/多仓切换按钮）
  const statusBadge = useMemo(() => { // 根据 derivedKind 生成紧凑状态徽标
    if (effective.derivedKind === "empty") { // 空态
      return { text: "未选仓库", color: theme.colors.foregroundMuted, border: theme.colors.border }; // 中性灰徽标
    }
    if (effective.derivedKind === "single") { // 单仓态
      return { text: "单仓库工作区", color: theme.colors.accent, border: theme.colors.accent }; // 强调蓝单仓徽标
    }
    return { // 多仓态（含 1 仓模板与 ≥2 仓）
      text: `多仓库聚合 · ${selectedRepos.length} 仓`, // 展示聚合仓数
      color: theme.colors.statusSuccess, // 聚合绿徽标
      border: theme.colors.statusSuccess, // 边框色
    };
  }, [effective.derivedKind, selectedRepos.length, theme.colors]); // 结束状态徽标计算

  // 单仓 branch-off / checkout-branch 快捷上下文值
  const singleRepo = effective.derivedKind === "single" ? selectedRepos[0] : undefined; // 单仓唯一仓库草稿
  const singleBranchEntry = singleRepo ? branchStates[singleRepo.repoRoot] : undefined; // 单仓分支状态
  const singleBaseBranch = singleRepo // 单仓当前生效基准分支
    ? (singleRepo.baseBranchOverride ?? singleBranchEntry?.data?.defaultBranch ?? "main").trim()
    : "main";
  const singleTargetBranch = singleRepo // 单仓当前生效目标分支（单一来源，绝无重复分支框）
    ? (singleRepo.branchOverride ?? effective.effectiveUnifiedBranch).trim()
    : effective.effectiveUnifiedBranch;

  // 是否挂载后台分支探针：单仓 local 模式严格不挂载，确保零 listBranchesRpc 阻塞（TC-MRW001-05）
  const shouldProbeBranches = // 判定当前是否需要拉取分支列表
    selectedRepos.length > 0 && !(effective.derivedKind === "single" && singleIsolationMode === "local");

  // 底部主操作按钮动态文案（单仓 local 显示「打开本地工作区」，其余显示「创建并打开工作区」）
  const primaryButtonLabel = // 计算主按钮文案
    effective.derivedKind === "single" && singleIsolationMode === "local"
      ? submitting
        ? "正在打开本地工作区..." // 打开中态
        : "打开本地工作区" // 本地直开文案（AC-MRW001-04）
      : submitting
        ? "正在创建工作区..." // 创建中态
        : "创建并打开工作区"; // 创建工作区文案

  return ( // 渲染重构后的极简新建工作区向导
    <>
      {/* 非 Web 端挂载设备级 UI Store 持久化同步桥（跨重启保留单仓隔离模式偏好，Web 端返回 null） */}
      <DeviceUiStoreSync />
      {/* 后台分支探测挂件：仅手动模式且非单仓 local 模式挂载，其余模式即使高级区折叠也实时探测冲突 */}
      {entryMode === "manual" && shouldProbeBranches
        ? selectedRepos.map((repo) => (
            <RepoBranchProbe
              key={`probe:${host.id}:${repo.repoRoot}`} // 主机+仓库唯一键
              hostId={host.id} // 目标主机 ID
              repoRoot={repo.repoRoot} // 仓库根路径
              onBranchState={handleBranchState} // 同步分支状态
            />
          ))
        : null}

      <ScrollView contentContainerStyle={styles.container}>
        {/* 顶部标题栏：标题 + 动态推导状态徽标（手动模式）+ 顶部双模式切换栏（手动配置 / AI 智能生成） */}
        <View style={styles.headerBlock}>
          <View style={styles.rowBetween}>
            <Text style={[styles.screenTitle, { color: theme.colors.foreground }]}>新建工作区</Text>
            {entryMode === "manual" ? ( // 仅手动模式展示自动推导形态徽标，AI 模式由面板内状态机展示
              <View
                accessibilityLabel={`当前形态 ${statusBadge.text}`} // 供 E2E 校验形态推导结果
                style={[
                  styles.statusBadge, // 紧凑状态胶囊样式
                  { borderColor: statusBadge.border, backgroundColor: theme.colors.surface1 }, // 动态边框与底色
                ]}
              >
                <Icon
                  name={
                    effective.derivedKind === "multi"
                      ? "Layers" // 多仓聚合图标
                      : effective.derivedKind === "single"
                        ? "FolderGit2" // 单仓图标
                        : "Circle" // 空态图标
                  }
                  size={12} // 紧凑尺寸
                  color={statusBadge.color} // 语义色
                />
                <Text style={[styles.statusBadgeText, { color: statusBadge.color }]}>{statusBadge.text}</Text>
              </View>
            ) : null}
          </View>
          <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
            {entryMode === "ai"
              ? `目标主机：${host.label} · 秒建空工作区并启动只读规划对话，确认提案后再拉取代码仓`
              : `目标主机：${host.label} · 勾选 1 个仓库即单仓创建，勾选多个或选模板自动进入多仓聚合`}
          </Text>

          {/* MRA-001 双模式切换分段控件：切换时无损保留手动配置与 AI 规划双方草稿；提交秒建中锁定防误切 */}
          <View
            style={[
              styles.modeSwitchBar, // 分段条容器
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }, // 表面色
            ]}
          >
            <Pressable
              testID="workspace-mode-manual" // 供 T5 E2E 定位的手动模式切换标识
              disabled={aiStartingSession}
              onPress={() => {
                if (aiStartingSession) return;
                setEntryMode("manual");
              }} // 切换至手动配置
              accessibilityRole="tab" // Tab 无障碍语义
              accessibilityState={{ selected: entryMode === "manual", disabled: aiStartingSession }} // 选中与锁定态
              accessibilityLabel="手动配置" // 无障碍名称
              style={[
                styles.modeSwitchBtn, // 按钮样式
                entryMode === "manual" && { backgroundColor: theme.colors.accent }, // 激活态背景
                aiStartingSession && { opacity: 0.55 },
              ]}
            >
              <Icon
                name="FolderPlus" // 白名单文件夹加号图标
                size={14} // 尺寸
                color={entryMode === "manual" ? theme.colors.accentForeground : theme.colors.foregroundMuted} // 颜色
              />
              <Text
                style={[
                  styles.modeSwitchBtnText, // 文字样式
                  { color: entryMode === "manual" ? theme.colors.accentForeground : theme.colors.foreground }, // 颜色
                ]}
              >
                手动配置
              </Text>
            </Pressable>
            <Pressable
              testID="workspace-mode-ai" // 供 T5 E2E 定位的 AI 模式切换标识
              disabled={aiStartingSession}
              onPress={() => { // 改动原因：切换至 AI 模式同步递增聚焦序号（QA-P1-01）；业务背景：确保手动切回 AI 模式后需求框同样自动聚焦；影响范围：CreateWorkspaceScreen.tsx
                if (aiStartingSession) return;
                setEntryMode("ai"); // 切换至 AI 智能生成
                setAiFocusSeq((prev) => prev + 1); // 触发需求输入框自动聚焦
              }} // 结束 AI 模式切换回调
              accessibilityRole="tab" // Tab 无障碍语义
              accessibilityState={{ selected: entryMode === "ai", disabled: aiStartingSession }} // 选中与锁定态
              accessibilityLabel="AI 智能生成" // 无障碍名称
              style={[
                styles.modeSwitchBtn, // 按钮样式
                entryMode === "ai" && { backgroundColor: theme.colors.accent }, // 激活态背景
                aiStartingSession && { opacity: 0.55 },
              ]}
            >
              <Icon
                name="Bot" // 白名单机器人图标
                size={14} // 尺寸
                color={entryMode === "ai" ? theme.colors.accentForeground : theme.colors.foregroundMuted} // 颜色
              />
              <Text
                style={[
                  styles.modeSwitchBtnText, // 文字样式
                  { color: entryMode === "ai" ? theme.colors.accentForeground : theme.colors.foreground }, // 颜色
                ]}
              >
                AI 智能生成
              </Text>
            </Pressable>
          </View>
        </View>

        {/* 改动原因：将活跃 AI 规划/落盘订阅宿主提升至模式切换条件分支之外（CR-P1-02）；业务背景：用户切换「手动配置」时订阅不断连、任务快照不丢且终态唯一消费；影响范围：CreateWorkspaceScreen.tsx */}
        <AiJobSubscriptionHost state={aiWizardState} dispatch={dispatchAiWizard} />

        {entryMode === "ai" ? ( // AI 智能生成模式：渲染受控 6 态向导面板（草稿与活跃订阅均提升在父组件无损保留）
          <AiWorkspacePanel
            state={aiWizardState} // 传入提升的 AI 状态机状态
            dispatch={dispatchAiWizard} // 传入状态机派发器
            theme={theme} // 透传宿主主题
            host={host} // 透传目标主机
            layout={layout} // 透传宿主布局供规划入口区分桌面面板与 Compact Screen
            navigation={navigation} // 透传宿主导航
            projectRefs={projectRefs} // 透传已注册本地 Git 仓供追加
            aiSettings={aiSettings} // 透传主机级 AI 默认设置
            focusRequestSeq={aiFocusSeq} // 改动原因：透传聚焦请求序号（QA-P1-01）；业务背景：驱动需求框在直达与切回 AI 模式时稳定自动聚焦；影响范围：CreateWorkspaceScreen.tsx、AiWorkspacePanel.tsx
            navigatedWorkspaceIdRef={aiNavigatedWorkspaceIdRef} // 改动原因：透传跨模式防重自动导航 Ref（CR-P1-02）；业务背景：切模式切回时不重复触发自动导航；影响范围：CreateWorkspaceScreen.tsx、AiWorkspacePanel.tsx
            onOpenPlanningPanel={onOpenPlanningPanel} // 改动原因：透传 MRA-002 秒建空多仓后打开规划面板回调；业务背景：提交后秒建空工作区并立即切换进入规划面板；影响范围：CreateWorkspaceScreen.tsx、AiWorkspacePanel.tsx
            planningPanelNavigatesWorkspace={planningPanelNavigatesWorkspace}
            onStartingSessionChange={setAiStartingSession}
          />
        ) : (
          <>
        {aiJobRunning ? ( // 改动原因：在手动配置视图顶部提示后台 AI 任务仍在运行（CR-P1-02）；业务背景：告知用户切换模式未中断规划/落盘，可随时切回查看进度或终态；影响范围：CreateWorkspaceScreen.tsx
          <View
            testID="ai-background-job-banner" // 供单测与排障定位的后台任务运行提示条
            style={[
              styles.sectionCard, // 沿用卡片容器样式
              { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface1 }, // 强调边框区分状态
            ]}
          >
            <View style={styles.sectionHeaderRow}>
              <Text style={[styles.itemHint, { color: theme.colors.foreground, flex: 1 }]}>
                {aiWizardState.activeProvisionSnapshot
                  ? "后台 AI 工作区创建任务仍在运行中，切换模式不会中断订阅，切回「AI 智能生成」可查看进度与结果。"
                  : "后台 AI 规划任务仍在运行中，切换模式不会中断订阅，切回「AI 智能生成」可查看进度与方案。"}
              </Text>
              <Pressable
                testID="ai-background-job-return-btn" // 一键切回 AI 视图查看实时进度按钮
                onPress={() => setEntryMode("ai")} // 切回 AI 智能生成面板
                accessibilityRole="button" // 按钮角色
                accessibilityLabel="返回查看 AI 任务" // 无障碍名称
              >
                <Text style={[styles.linkText, { color: theme.colors.accent }]}>查看进度</Text>
              </Pressable>
            </View>
          </View>
        ) : null}
        {/* 第 1 区（置顶核心区）：选择仓库 + 现场新增项目 + 模板 Chip + 实时搜索 */}
        <View
          style={[
            styles.sectionCard, // 卡片容器
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }, // 表面色
          ]}
        >
          <View style={styles.sectionHeaderRow}>
            <View style={styles.sectionTitleGroup}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>选择本地 Git 仓库</Text>
              <Text style={[styles.countHint, { color: theme.colors.foregroundMuted }]}>
                已选 {selectedRepos.length} 个
              </Text>
              {selectedRepos.length > 0 ? ( // 已选至少 1 仓时提供一键清空按钮
                <Pressable
                  onPress={handleClearSelection} // 清空全部选择恢复空态
                  accessibilityRole="button" // 按钮角色
                  accessibilityLabel="清空已选仓库" // 无障碍名称
                >
                  <Text style={[styles.linkText, { color: theme.colors.accent }]}>· 清空</Text>
                </Pressable>
              ) : null}
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              {lastSelectionDraftsPreview.drafts.length > 0 ? (
                <Pressable
                  onPress={handleApplyLastSelection}
                  accessibilityRole="button"
                  accessibilityLabel="复用上次多仓组合"
                  style={[
                    styles.addProjectBtn,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                  ]}
                >
                  <Icon name="Layers" size={13} color={theme.colors.accent} />
                  <Text style={[styles.addProjectBtnText, { color: theme.colors.foreground }]}>
                    复用上次组合 ({lastSelectionDraftsPreview.drafts.length} 仓)
                  </Text>
                </Pressable>
              ) : null}

              <Pressable
                onPress={() => setAddProjectOpen(true)} // 弹出公共 AddProjectModal 现场添加项目
                accessibilityRole="button" // 按钮角色
                accessibilityLabel="新增本地项目" // 统一三处入口的无障碍名称
                style={[
                  styles.addProjectBtn, // 强调轮廓按钮
                  { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface0 }, // 强调边框
                ]}
              >
                <Icon name="Plus" size={13} color={theme.colors.accent} />
                <Text style={[styles.addProjectBtnText, { color: theme.colors.accent }]}>新增本地项目</Text>
              </Pressable>
            </View>
          </View>

          {/* Repository Sets 横向紧凑 Chip：点选批量套用进入 multi 态，再点取消；套用时另提供「退出模板」保留当前勾仓 */}
          {repoSets.length > 0 ? (
            <View style={styles.chipRow}>
              {repoSets.map((setItem) => { // 遍历全部仓库组模板
                const active = selectedSetId === setItem.id; // 判断是否激活
                return (
                  <Pressable
                    key={setItem.id} // 模板唯一键
                    onPress={() => applyRepositorySet(setItem)} // 点选套用，再点取消
                    accessibilityRole="button" // 按钮角色
                    accessibilityState={{ selected: active }} // 透传激活态供 RN 端校验
                    aria-selected={active} // RNW 0.19+ 显式输出 DOM aria-selected 标识激活模板
                    accessibilityLabel={`仓库组模板 ${setItem.name}`} // 稳定无障碍名称
                    style={[
                      styles.setChip, // 紧凑 Chip 样式
                      {
                        borderColor: active ? theme.colors.accent : theme.colors.border, // 激活强调边框
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0, // 激活高亮底色
                      },
                    ]}
                  >
                    <Icon
                      name="Layers" // 模板图标（白名单已核验）
                      size={12} // 图标尺寸
                      color={active ? theme.colors.accent : theme.colors.foregroundMuted} // 激活态颜色
                    />
                    <Text style={[styles.setChipText, { color: theme.colors.foreground }]}>
                      {setItem.name} ({setItem.repos.length})
                    </Text>
                  </Pressable>
                );
              })}
              {selectedSetId ? ( // 套用模板时提供「退出模板」按钮，仅解除 setId 关联并保留勾选仓库（使 1 仓模板回到 single 态）
                <Pressable
                  onPress={handleExitTemplateOnly} // 解除模板绑定但保留已选仓库
                  accessibilityRole="button" // 按钮角色
                  accessibilityLabel="退出模板" // 供 E2E 校验 1 仓模板退回 single 态（TC-MRW001-13）
                  style={[styles.setChip, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
                >
                  <Text style={[styles.setChipText, { color: theme.colors.foregroundMuted }]}>退出模板</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {/* 实时搜索过滤输入框（按名称与路径匹配，AC-MRW001-01） */}
          <View
            style={[
              styles.searchBox, // 搜索框外框
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }, // 输入底色
            ]}
          >
            <Icon name="Search" size={14} color={theme.colors.foregroundMuted} />
            <TextInput
              value={repoSearchQuery} // 受控搜索词
              onChangeText={setRepoSearchQuery} // 实时更新过滤词
              placeholder="搜索本地 Git 仓库名或路径..." // 搜索占位文案
              placeholderTextColor={theme.colors.foregroundMuted} // 占位色
              autoCapitalize="none" // 禁止自动大写
              autoCorrect={false} // 禁止拼写纠错
              accessibilityLabel="搜索本地 Git 仓库" // 无障碍名称
              style={[styles.searchInput, { color: theme.colors.foreground }]} // 文本色
            />
            {repoSearchQuery ? ( // 有输入时显示一键清空按钮
              <Pressable
                onPress={() => setRepoSearchQuery("")} // 清空搜索词
                hitSlop={6} // 扩大热区
                accessibilityRole="button" // 按钮角色
                accessibilityLabel="清空仓库搜索" // 无障碍名称
              >
                <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
              </Pressable>
            ) : null}
          </View>

          {/* 仓库多选列表：待同步新增项目置顶展示 + 实时项目快照列表 + 清晰空态 */}
          {projectRefs.length === 0 && pendingAddedProjects.length === 0 ? (
            <View
              style={[
                styles.emptyPickerBox, // 空项目引导框
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }, // 底色
              ]}
            >
              <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                当前主机尚未添加任何 Git 项目，点击右上角「+ 新增本地项目」即可现场浏览添加。
              </Text>
            </View>
          ) : (
            <View style={styles.pickerList}>
              {/* 刚通过 AddProjectModal 注册但尚未推送进 useProjects 的临时项目置顶渲染，推送到达后自动消去 */}
              {filteredPendingAddedProjects.map((item) => {
                const selected = selectedRoots.has(item.rootPath) || selectedProjectIds.has(item.projectId); // 判定勾选态
                return (
                  <Pressable
                    key={`pending:${item.projectId}`} // 唯一临时键
                    onPress={() =>
                      handleToggleProject({ // 支持勾选与取消
                        projectId: item.projectId, // 项目 ID
                        repoRoot: item.rootPath, // 仓根路径
                        displayName: item.displayName, // 展示名
                      })
                    }
                    accessibilityRole="checkbox" // 复选框角色
                    accessibilityState={{ checked: selected }} // 选中态供 RN 端校验
                    aria-checked={selected} // RNW 0.19+ 显式输出 DOM aria-checked 标识临时项目勾选态
                    accessibilityLabel={`选择仓库 ${item.displayName}`} // 一致无障碍名称
                    style={[
                      styles.projectRow, // 行样式
                      {
                        borderColor: selected ? theme.colors.accent : theme.colors.border, // 选中强调边框
                        backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0, // 选中底色
                      },
                    ]}
                  >
                    <Icon
                      name={selected ? "CheckSquare" : "Square"} // 统一复选框图标
                      size={16} // 尺寸
                      color={selected ? theme.colors.accent : theme.colors.foregroundMuted} // 颜色
                    />
                    <View style={styles.projectRowText}>
                      <Text style={[styles.itemTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
                        {item.displayName}
                      </Text>
                      <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
                        {item.rootPath}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}

              {projectRefs.map((ref) => ( // 渲染全部来自 useProjects 快照的项目行
                <GitProjectSelectableRow
                  key={ref.key} // 唯一项目引用键
                  projectRef={ref} // 透传 ProjectRef
                  searchQuery={repoSearchQuery} // 透传搜索关键词
                  selectedRoots={selectedRoots} // 已选根路径集合
                  selectedProjectIds={selectedProjectIds} // 已选 ID 集合
                  theme={theme} // 主题色板
                  onResolved={handleProjectResolved} // 上报元数据以准确判定搜索空态
                  onToggle={handleToggleProject} // 勾选切换回调
                />
              ))}

              {repoSearchQuery.trim() && !hasVisibleSearchMatch ? ( // 搜索无命中时的清晰空态提示
                <Text style={[styles.emptySearchHint, { color: theme.colors.foregroundMuted }]}>
                  未找到匹配「{repoSearchQuery.trim()}」的本地 Git 仓库，可尝试修改关键词或点击「新增本地项目」。
                </Text>
              ) : null}
            </View>
          )}
        </View>

        {/* 第 2 区 · 单仓极简流（仅当 derivedKind === "single" 时渲染，零 alias、零重复分支框） */}
        {effective.derivedKind === "single" && singleRepo ? (
          <View
            style={[
              styles.sectionCard, // 卡片容器
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }, // 表面色
            ]}
          >
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>打开与隔离方式</Text>

            {/* 三段式隔离模式切换：切换后立即持久化到 ui-store（跨刷新记忆，AC-MRW001-04） */}
            <View style={styles.segmentRow}>
              {SINGLE_ISOLATION_OPTIONS.map((opt) => { // 遍历 3 种单仓模式
                const active = singleIsolationMode === opt.value; // 判断是否选中
                return (
                  <Pressable
                    key={opt.value} // 唯一枚举键
                    onPress={() => { // 切换并持久化单仓模式
                      setSingleRepoIsolationMode(opt.value); // 持久化到 ui-store
                      setSubmitError(null); // 清除旧提交错误
                    }}
                    accessibilityRole="radio" // 单选分段角色
                    accessibilityState={{ checked: active }} // 选中态供 RN 端校验
                    aria-checked={active} // RNW 0.19+ 显式输出 DOM aria-checked 标识单仓隔离模式选中态
                    accessibilityLabel={opt.label} // 供 E2E 定位三种单仓模式
                    style={[
                      styles.segmentItem, // 等宽分段按钮
                      {
                        borderColor: active ? theme.colors.accent : theme.colors.border, // 选中强调边框
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0, // 选中高亮底色
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.segmentLabel, // 主标签
                        { color: active ? theme.colors.accent : theme.colors.foreground }, // 激活态文字色
                      ]}
                      numberOfLines={1} // 单行防止换行挤压
                    >
                      {opt.label}
                    </Text>
                    <Text style={[styles.segmentHint, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
                      {opt.hint}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {/* 单仓子分支 A：直接打开本地目录（隐藏全部分支与高级设置，零 listBranchesRpc 阻塞） */}
            {singleIsolationMode === "local" ? (
              <View
                style={[
                  styles.summaryBox, // 路径提示条
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }, // 底色
                ]}
              >
                <Icon name="Info" size={14} color={theme.colors.accent} />
                <View style={styles.flexOne}>
                  <Text style={[styles.summaryPrimary, { color: theme.colors.foreground }]}>
                    将直接复用或打开该本地目录工作区（不创建新分支）
                  </Text>
                  <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
                    {singleRepo.repoRoot}
                  </Text>
                </View>
              </View>
            ) : null}

            {/* 单仓子分支 B：检出已有分支（主区直接呈现共享 BranchPicker，可选高级设置默认折叠） */}
            {singleIsolationMode === "checkout-branch" ? (
              <>
                <BranchPicker
                  label="选择要检出的已有分支" // 明确标签
                  mode="checkout" // 检出模式：占用分支标灰禁选并展示占用路径
                  value={checkoutBranch} // 受控检出分支
                  defaultBranch={singleBranchEntry?.data?.defaultBranch} // 默认分支标注
                  localBranches={singleBranchEntry?.data?.localBranches ?? []} // 全量本地分支
                  remoteBranches={singleBranchEntry?.data?.remoteBranches ?? []} // 全量远端分支
                  occupiedByWorktrees={singleBranchEntry?.data?.occupiedByWorktrees} // 占用映射
                  loading={Boolean(singleBranchEntry?.isLoading)} // 加载状态
                  placeholder="搜索本地或远端分支以检出..." // 搜索占位
                  theme={theme} // 透传宿主主题
                  onChange={(nextBranch) => { // 选中新检出分支
                    setCheckoutBranch(nextBranch); // 更新选中值
                    setSubmitError(null); // 清除旧错
                  }}
                />

                {/* 折叠高级设置（仅标题与可选目录名，绝无 alias） */}
                <Pressable
                  onPress={() => setAdvancedExpanded((prev) => !prev)} // 切换折叠展开态
                  accessibilityRole="button" // 按钮角色
                  accessibilityState={{ expanded: advancedExpanded }} // 展开态供 RN 端校验
                  aria-expanded={advancedExpanded} // RNW 0.19+ 显式输出 DOM aria-expanded 标识检出模式高级区展开态
                  accessibilityLabel="高级设置" // 统一折叠开关无障碍名
                  style={[styles.advancedToggle, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
                >
                  <Icon
                    name={advancedExpanded ? "ChevronDown" : "ChevronRight"} // 折叠指示箭头
                    size={14} // 尺寸
                    color={theme.colors.foregroundMuted} // 颜色
                  />
                  <Text style={[styles.advancedToggleText, { color: theme.colors.foreground }]}>
                    高级设置（可选：标题 / 目录名）
                  </Text>
                </Pressable>

                {advancedExpanded ? ( // 展开态渲染可选标题与目录名
                  <View style={styles.advancedBody}>
                    <View style={styles.fieldGroup}>
                      <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>工作区标题（可选）</Text>
                      <TextInput
                        value={title} // 受控标题
                        onChangeText={setTitle} // 更新标题
                        placeholder={effective.defaultTitle || singleRepo.displayName} // 占位展示自动标题
                        placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                        accessibilityLabel="工作区标题" // 无障碍名称
                        style={[
                          styles.input,
                          {
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface0,
                            color: theme.colors.foreground,
                          },
                        ]}
                      />
                    </View>
                    <View style={styles.fieldGroup}>
                      <View style={styles.rowBetween}>
                        <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>
                          Worktree 目录名 (slug，可选)
                        </Text>
                        {slugEdited ? ( // 手改后提供恢复自动
                          <Pressable
                            onPress={() => {
                              setSlugEdited(false);
                              setSlug("");
                            }}
                          >
                            <Text style={[styles.linkText, { color: theme.colors.accent }]}>恢复自动</Text>
                          </Pressable>
                        ) : null}
                      </View>
                      <TextInput
                        value={slugEdited ? slug : ""} // 未手改时留空交由宿主或占位提示
                        onChangeText={(text) => {
                          setSlugEdited(Boolean(text.trim())); // 非空即标记手改，清空恢复自动
                          setSlug(text);
                        }}
                        placeholder={resolveWorkspaceSlug(checkoutBranch, autoSlug)} // 占位展示推荐目录名
                        placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                        autoCapitalize="none" // 禁止自动大写
                        autoCorrect={false} // 禁止纠错
                        accessibilityLabel="工作区目录名" // 无障碍名
                        style={[
                          styles.input,
                          {
                            borderColor:
                              !slugEdited || !slug.trim() || SafeSlugSchema.safeParse(slug).success
                                ? theme.colors.border
                                : theme.colors.statusDanger,
                            backgroundColor: theme.colors.surface0,
                            color: theme.colors.foreground,
                          },
                        ]}
                      />
                    </View>
                  </View>
                ) : null}
              </>
            ) : null}

            {/* 单仓子分支 C：新建 Worktree 分支（简洁摘要预览 + 默认折叠高级设置，彻底无 alias、无重复分支框） */}
            {singleIsolationMode === "branch-off" ? (
              <>
                <View
                  style={[
                    styles.summaryBox, // 一行简洁摘要预览
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }, // 底色
                  ]}
                >
                  <Icon name="GitBranch" size={14} color={theme.colors.accent} />
                  <Text style={[styles.summaryPrimary, { color: theme.colors.foreground, flex: 1 }]}>
                    标题：{effective.effectiveTitle} · 分支：{singleTargetBranch} · 基于：{singleBaseBranch}
                  </Text>
                </View>

                <Pressable
                  onPress={() => setAdvancedExpanded((prev) => !prev)} // 切换高级设置折叠态
                  accessibilityRole="button" // 按钮角色
                  accessibilityState={{ expanded: advancedExpanded }} // 展开态供 RN 端校验
                  aria-expanded={advancedExpanded} // RNW 0.19+ 显式输出 DOM aria-expanded 标识单仓新建分支高级区展开态
                  accessibilityLabel="高级设置" // 无障碍名称
                  style={[styles.advancedToggle, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
                >
                  <Icon
                    name={advancedExpanded ? "ChevronDown" : "ChevronRight"} // 折叠指示箭头
                    size={14} // 尺寸
                    color={theme.colors.foregroundMuted} // 颜色
                  />
                  <Text style={[styles.advancedToggleText, { color: theme.colors.foreground }]}>
                    高级设置（可选：标题 / 目标分支 / 基准分支 / 目录名）
                  </Text>
                </Pressable>

                {advancedExpanded ? ( // 展开后仅呈现 1 个标题 + 1 个目标分支 + 1 个基准分支选择器 + 1 个目录名（无 alias，无重复分支框）
                  <View style={styles.advancedBody}>
                    <View style={styles.fieldGroup}>
                      <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>工作区标题（可选）</Text>
                      <TextInput
                        value={title} // 受控标题
                        onChangeText={setTitle} // 更新标题
                        placeholder={effective.defaultTitle || singleRepo.displayName} // 占位展示自动标题
                        placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                        accessibilityLabel="工作区标题" // 无障碍名称
                        style={[
                          styles.input,
                          {
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface0,
                            color: theme.colors.foreground,
                          },
                        ]}
                      />
                    </View>

                    <View style={styles.fieldGroup}>
                      <View style={styles.rowBetween}>
                        <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>目标分支</Text>
                        {branchEdited ? ( // 手改目标分支后提供一键恢复自动命名
                          <Pressable
                            onPress={() => {
                              setBranchEdited(false);
                              setUnifiedBranch("");
                              handleRepoChange(singleRepo.repoRoot, { branchOverride: null });
                            }}
                          >
                            <Text style={[styles.linkText, { color: theme.colors.accent }]}>恢复自动</Text>
                          </Pressable>
                        ) : null}
                      </View>
                      <TextInput
                        value={singleTargetBranch} // 唯一目标分支输入框（彻底消除重复分支框）
                        onChangeText={(text) => { // 写入目标分支并清空旧单仓覆写防止双源分叉
                          setBranchEdited(true); // 标记手改分支
                          setUnifiedBranch(text); // 写入新分支
                          if (singleRepo.branchOverride !== null) {
                            handleRepoChange(singleRepo.repoRoot, { branchOverride: null });
                          }
                          setSubmitError(null); // 清除旧提交错
                        }}
                        placeholder={resolveDefaultBranchName(effective.effectiveSlug)} // 占位示例
                        placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                        autoCapitalize="none" // 禁止自动大写
                        autoCorrect={false} // 禁止纠错
                        accessibilityLabel="目标分支" // 唯一目标分支无障碍名称
                        style={[
                          styles.input,
                          {
                            borderColor:
                              validation.hasBranchConflict || !SafeBranchNameSchema.safeParse(singleTargetBranch).success
                                ? theme.colors.statusDanger
                                : theme.colors.border,
                            backgroundColor: theme.colors.surface0,
                            color: theme.colors.foreground,
                          },
                        ]}
                      />
                    </View>

                    {/* 基准分支选择器：复用公共可搜索 BranchPicker（TC-MRW001-17） */}
                    <BranchPicker
                      label="基准分支" // 单仓基准分支标题
                      mode="base" // 基准分支模式
                      value={singleBaseBranch} // 当前基准分支
                      defaultBranch={singleBranchEntry?.data?.defaultBranch} // 默认分支标注
                      localBranches={singleBranchEntry?.data?.localBranches ?? []} // 全量本地分支
                      remoteBranches={singleBranchEntry?.data?.remoteBranches ?? []} // 全量远端分支
                      occupiedByWorktrees={singleBranchEntry?.data?.occupiedByWorktrees} // 占用提示
                      loading={Boolean(singleBranchEntry?.isLoading)} // 加载状态
                      placeholder="搜索本地或远端基准分支..." // 搜索占位
                      theme={theme} // 透传宿主主题
                      onChange={(nextBase) => handleRepoChange(singleRepo.repoRoot, { baseBranchOverride: nextBase })} // 写入基准分支
                    />

                    <View style={styles.fieldGroup}>
                      <View style={styles.rowBetween}>
                        <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>目录名 (slug)</Text>
                        {slugEdited ? ( // 手改目录名后允许恢复自动
                          <Pressable
                            onPress={() => {
                              setSlugEdited(false);
                              setSlug("");
                            }}
                          >
                            <Text style={[styles.linkText, { color: theme.colors.accent }]}>恢复自动</Text>
                          </Pressable>
                        ) : null}
                      </View>
                      <TextInput
                        value={effective.effectiveSlug} // 展示当前生效目录名
                        onChangeText={(text) => { // 写入手改目录名
                          setSlugEdited(true);
                          setSlug(text);
                        }}
                        placeholder={autoSlug} // 占位示例
                        placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                        autoCapitalize="none" // 禁止自动大写
                        autoCorrect={false} // 禁止纠错
                        accessibilityLabel="工作区目录名" // 无障碍名
                        style={[
                          styles.input,
                          {
                            borderColor: SafeSlugSchema.safeParse(effective.effectiveSlug).success
                              ? theme.colors.border
                              : theme.colors.statusDanger,
                            backgroundColor: theme.colors.surface0,
                            color: theme.colors.foreground,
                          },
                        ]}
                      />
                    </View>
                  </View>
                ) : null}
              </>
            ) : null}
          </View>
        ) : null}

        {/* 第 2 区 · 多仓精简流（derivedKind === "multi"，含 ≥2 仓与 1 仓模板） */}
        {effective.derivedKind === "multi" ? (
          <View
            style={[
              styles.sectionCard, // 卡片容器
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }, // 表面色
            ]}
          >
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>多仓库聚合配置</Text>

            {/* 可选标题输入框（留空自动生成人类可读标题，不阻塞提交） */}
            <View style={styles.fieldGroup}>
              <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>工作区标题（可选）</Text>
              <TextInput
                value={title} // 受控标题
                onChangeText={setTitle} // 更新标题
                placeholder={`留空自动命名：${effective.defaultTitle || "多仓工作区"}`} // 提示自动生成结果
                placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                accessibilityLabel="工作区标题" // 稳定无障碍名称
                style={[
                  styles.input,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                    color: theme.colors.foreground,
                  },
                ]}
              />
            </View>

            {/* 简洁路径与统一分支预览条 */}
            <View
              style={[
                styles.summaryBox, // 预览条
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }, // 底色
              ]}
            >
              <Icon name="GitBranch" size={14} color={theme.colors.statusSuccess} />
              <Text style={[styles.summaryPrimary, { color: theme.colors.foreground, flex: 1 }]}>
                目录：{formatWorkspacePreviewPath(baseDir, effective.effectiveSlug)} · 统一分支：{effective.effectiveUnifiedBranch}
              </Text>
            </View>

            {/* 默认折叠的高级设置（统一分支 / 目录名 / 各仓基准与别名覆写 / 保存为仓库组） */}
            <Pressable
              onPress={() => setAdvancedExpanded((prev) => !prev)} // 切换高级区折叠态
              accessibilityRole="button" // 按钮角色
              accessibilityState={{ expanded: advancedExpanded }} // 展开态供 RN 端校验
              aria-expanded={advancedExpanded} // RNW 0.19+ 显式输出 DOM aria-expanded 标识多仓高级区展开态
              accessibilityLabel="高级设置" // 统一折叠开关名称
              style={[styles.advancedToggle, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
            >
              <Icon
                name={advancedExpanded ? "ChevronDown" : "ChevronRight"} // 折叠指示箭头
                size={14} // 尺寸
                color={theme.colors.foregroundMuted} // 颜色
              />
              <Text style={[styles.advancedToggleText, { color: theme.colors.foreground }]}>
                高级设置（统一分支 / 目录名 / 各仓基准与别名覆写 / 保存为仓库组）
              </Text>
            </Pressable>

            {advancedExpanded ? ( // 展开后展示完整多仓技术配置
              <View style={styles.advancedBody}>
                <View style={styles.fieldGroup}>
                  <View style={styles.rowBetween}>
                    <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>目录名 (slug)</Text>
                    {slugEdited ? (
                      <Pressable
                        onPress={() => {
                          setSlugEdited(false);
                          setSlug("");
                        }}
                      >
                        <Text style={[styles.linkText, { color: theme.colors.accent }]}>恢复自动</Text>
                      </Pressable>
                    ) : null}
                  </View>
                  <TextInput
                    value={effective.effectiveSlug} // 展示当前目录 slug
                    onChangeText={(text) => { // 写入手改目录名
                      setSlugEdited(true);
                      setSlug(text);
                    }}
                    placeholder={autoSlug} // 占位示例
                    placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                    autoCapitalize="none" // 禁止自动大写
                    autoCorrect={false} // 禁止纠错
                    accessibilityLabel="工作区目录名" // 无障碍名称
                    style={[
                      styles.input,
                      {
                        borderColor: SafeSlugSchema.safeParse(effective.effectiveSlug).success
                          ? theme.colors.border
                          : theme.colors.statusDanger,
                        backgroundColor: theme.colors.surface0,
                        color: theme.colors.foreground,
                      },
                    ]}
                  />
                </View>

                <View style={styles.fieldGroup}>
                  <View style={styles.rowBetween}>
                    <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>统一目标分支</Text>
                    {branchEdited ? (
                      <Pressable
                        onPress={() => {
                          setBranchEdited(false);
                          setUnifiedBranch("");
                        }}
                      >
                        <Text style={[styles.linkText, { color: theme.colors.accent }]}>恢复自动</Text>
                      </Pressable>
                    ) : null}
                  </View>
                  <TextInput
                    value={effective.effectiveUnifiedBranch} // 展示当前统一目标分支
                    onChangeText={(text) => { // 写入手改统一分支
                      setBranchEdited(true);
                      setUnifiedBranch(text);
                    }}
                    placeholder={resolveDefaultBranchName(effective.effectiveSlug)} // 占位示例
                    placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                    autoCapitalize="none" // 禁止自动大写
                    autoCorrect={false} // 禁止纠错
                    accessibilityLabel="统一目标分支" // 无障碍名称
                    style={[
                      styles.input,
                      {
                        borderColor: SafeBranchNameSchema.safeParse(effective.effectiveUnifiedBranch).success
                          ? theme.colors.border
                          : theme.colors.statusDanger,
                        backgroundColor: theme.colors.surface0,
                        color: theme.colors.foreground,
                      },
                    ]}
                  />
                </View>

                {/* 逐仓别名、目标分支覆写与可搜索基准分支选择器 */}
                <View style={styles.overrideList}>
                  {selectedRepos.map((repo) => (
                    <MultiRepoOverrideCard
                      key={repo.repoRoot} // 仓库唯一键
                      repo={repo} // 仓库草稿
                      branchState={branchStates[repo.repoRoot]} // 分支状态
                      unifiedBranch={effective.effectiveUnifiedBranch} // 统一分支
                      duplicateAlias={duplicateAliasSet.has(repo.alias.trim().toLowerCase())} // 别名冲突标记
                      theme={theme} // 宿主主题
                      onChange={handleRepoChange} // 更新回调
                      onRemove={handleRemoveRepo} // 移除回调
                    />
                  ))}
                </View>

                {/* 局部容错建仓开关（>=2 仓可用，默认开启） */}
                {selectedRepos.length >= 2 ? (
                  <View
                    style={[
                      styles.saveSetCard,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                    ]}
                  >
                    <View style={styles.switchRow}>
                      <View style={styles.flexOne}>
                        <Text style={[styles.itemTitle, { color: theme.colors.foreground }]}>
                          单仓失败时局部容错（保留成功子仓）
                        </Text>
                        <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                          开启后单仓创建失败时仅回滚失败仓并记录待重试占位；关闭则任一仓失败全量回滚
                        </Text>
                      </View>
                      <Switch
                        accessibilityLabel="单仓失败时局部容错"
                        value={partialTolerance}
                        onValueChange={setPartialTolerance}
                      />
                    </View>
                  </View>
                ) : null}

                {/* 创建后保存为新 Repository Set 开关 */}
                <View
                  style={[
                    styles.saveSetCard, // 内嵌保存模板卡片
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }, // 底色
                  ]}
                >
                  <View style={styles.switchRow}>
                    <View style={styles.flexOne}>
                      <Text style={[styles.itemTitle, { color: theme.colors.foreground }]}>
                        创建后保存为新的 Repository Set
                      </Text>
                      <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                        将本次所选仓库、别名与基准分支保存为可复用模板
                      </Text>
                    </View>
                    <Switch value={saveAsSet} onValueChange={setSaveAsSet} />
                  </View>
                  {saveAsSet ? ( // 打开开关时输入新模板名
                    <TextInput
                      value={newSetName} // 受控模板名
                      onChangeText={setNewSetName} // 更新模板名
                      placeholder={effective.effectiveTitle || "输入新模板名称"} // 占位回退标题
                      placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                      accessibilityLabel="新模板名称" // 无障碍名
                      style={[
                        styles.input,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface1,
                          color: theme.colors.foreground,
                        },
                      ]}
                    />
                  ) : null}
                </View>
              </View>
            ) : null}
          </View>
        ) : null}

        {/* 折叠区冲突 / 校验错误外露告警卡片（RISK-MRW001-05 / TC-MRW001-15）：附带「一键避冲突」与「展开高级设置」 */}
        {(validation.hasBranchConflict || validation.hasHiddenAdvancedIssue) && validation.problem ? (
          <View
            style={[
              styles.conflictAlertCard, // 醒目告警卡片
              { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 }, // 危险红边框
            ]}
          >
            <View style={styles.conflictAlertHeader}>
              <Icon name="AlertTriangle" size={16} color={theme.colors.statusDanger} />
              <Text style={[styles.errorBannerText, { color: theme.colors.statusDanger }]}>
                {validation.problem}
              </Text>
            </View>
            <View style={styles.conflictActionsRow}>
              {validation.hasBranchConflict && !(effective.derivedKind === "single" && singleIsolationMode === "checkout-branch") ? (
                <Pressable
                  onPress={handleAvoidConflict} // 一键生成新无冲突 4 位后缀分支并解锁提交
                  accessibilityRole="button" // 按钮角色
                  accessibilityLabel="一键避冲突" // 供 E2E 定位的稳定名称
                  style={[styles.conflictActionPrimary, { backgroundColor: theme.colors.statusDanger }]}
                >
                  <Icon name="RefreshCw" size={13} color={theme.colors.accentForeground} />
                  <Text style={[styles.conflictActionPrimaryText, { color: theme.colors.accentForeground }]}>
                    一键避冲突
                  </Text>
                </Pressable>
              ) : null}
              {!advancedExpanded ? ( // 高级区处于折叠态时提供一键展开按钮
                <Pressable
                  onPress={() => setAdvancedExpanded(true)} // 展开高级设置定位问题字段
                  accessibilityRole="button" // 按钮角色
                  accessibilityLabel="展开高级设置" // 供 E2E 定位的稳定名称
                  style={[
                    styles.conflictActionSecondary,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                  ]}
                >
                  <Text style={[styles.conflictActionSecondaryText, { color: theme.colors.foreground }]}>
                    展开高级设置
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}

        {/* 提交失败内联错误横幅（完整保留所有用户输入，允许原地直接重试，TC-MRW001-24） */}
        {submitError ? (
          <View
            style={[
              styles.errorBanner, // 错误横幅容器
              { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 }, // 红色边框
            ]}
          >
            <Icon name="AlertCircle" size={16} color={theme.colors.statusDanger} />
            <Text style={[styles.errorBannerText, { color: theme.colors.statusDanger }]}>{submitError}</Text>
          </View>
        ) : null}

        {/* 底部主操作栏 */}
        <View style={styles.submitRow}>
          <Pressable
            onPress={() => { // 点击主操作按钮执行创建或本地直开
              void handleSubmit(); // 启动带竞态守卫的提交编排
            }}
            disabled={submitting || !validation.canSubmit} // 空态、冲突或提交中禁用
            accessibilityRole="button" // 按钮角色
            accessibilityState={{ disabled: submitting || !validation.canSubmit }} // 透传禁用态供 RN 端校验
            aria-disabled={submitting || !validation.canSubmit} // RNW 0.19+ 显式输出 DOM aria-disabled 供 E2E 断言主按钮禁用态
            accessibilityLabel={primaryButtonLabel} // 动态无障碍名称
            style={[
              styles.submitButton, // 主按钮样式
              {
                backgroundColor:
                  submitting || !validation.canSubmit ? theme.colors.surface2 : theme.colors.accent, // 激活强调底色
              },
            ]}
          >
            <Icon
              name="FolderPlus" // 主按钮图标（白名单已核验）
              size={16} // 图标尺寸
              color={
                submitting || !validation.canSubmit
                  ? theme.colors.foregroundMuted // 禁用前景色
                  : theme.colors.accentForeground // 激活前景色
              }
            />
            <Text
              style={[
                styles.submitButtonText, // 主按钮文字
                {
                  color:
                    submitting || !validation.canSubmit
                      ? theme.colors.foregroundMuted // 禁用文字色
                      : theme.colors.accentForeground, // 激活文字色
                },
              ]}
            >
              {primaryButtonLabel}
            </Text>
          </Pressable>

          {validation.problem && !submitting && !validation.hasBranchConflict && !validation.hasHiddenAdvancedIssue ? (
            <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>{validation.problem}</Text>
          ) : null}
        </View>
          </>
        )}
      </ScrollView>

      {/* 公共「现场新增本地项目」弹窗（三处复用之一，AC-MRW001-08） */}
      <AddProjectModal
        visible={addProjectOpen} // 绑定开关态
        hostId={host.id} // 目标主机 ID
        theme={theme} // 透传宿主主题色板
        onClose={() => setAddProjectOpen(false)} // 关闭弹窗
        onProjectAdded={handleProjectAdded} // 注册或复用成功后自动勾选该项目
      />
    </>
  ); // 结束 JSX 返回
} // 结束 CreateWorkspaceScreen 组件

const styles = StyleSheet.create({ // 定义紧凑一致的跨端样式表
  container: { // 页面主滚动容器
    padding: 16, // 外边距
    gap: 14, // 区块垂直间距
  },
  headerBlock: { // 顶部标题区块
    gap: 4, // 标题与副标题间距
  },
  screenTitle: { // 页面主标题
    fontSize: 18, // 字号
    fontWeight: "700", // 粗体
  },
  statusBadge: { // 顶部形态推导状态胶囊
    flexDirection: "row", // 图标与文字横排
    alignItems: "center", // 垂直居中
    gap: 5, // 间距
    borderWidth: 1, // 边框
    borderRadius: 999, // 胶囊圆角
    paddingHorizontal: 10, // 水平内边距
    paddingVertical: 3, // 垂直内边距
  },
  statusBadgeText: { // 状态胶囊文字
    fontSize: 11, // 紧凑字号
    fontWeight: "600", // 半粗体
  },
  sectionCard: { // 分区卡片容器
    borderWidth: 1, // 边框
    borderRadius: 10, // 圆角
    padding: 12, // 内边距
    gap: 10, // 内部间距
  },
  sectionHeaderRow: { // 选仓标题行与「+ 新增本地项目」横排
    flexDirection: "row", // 水平排布
    alignItems: "center", // 垂直居中
    justifyContent: "space-between", // 左右分散
    gap: 8, // 间距
    flexWrap: "wrap", // 窄屏安全换行
  },
  sectionTitleGroup: { // 标题+已选数+清空链接组
    flexDirection: "row", // 横排
    alignItems: "center", // 垂直居中
    gap: 6, // 间距
    flexWrap: "wrap", // 允许换行
  },
  sectionTitle: { // 分区标题
    fontSize: 14, // 字号
    fontWeight: "600", // 半粗体
  },
  countHint: { // 已选数量小字
    fontSize: 12, // 字号
  },
  addProjectBtn: { // 「+ 新增本地项目」按钮
    flexDirection: "row", // 图标与文字横排
    alignItems: "center", // 垂直居中
    gap: 4, // 间距
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 9, // 左右内边距
    paddingVertical: 5, // 上下内边距
  },
  addProjectBtnText: { // 新增项目按钮文字
    fontSize: 12, // 字号
    fontWeight: "600", // 半粗体
  },
  chipRow: { // 模板 Chip 横向流式容器
    flexDirection: "row", // 横排
    flexWrap: "wrap", // 自动换行
    gap: 8, // 间距
  },
  setChip: { // 单个模板 Chip
    flexDirection: "row", // 图标与文字横排
    alignItems: "center", // 垂直居中
    gap: 5, // 间距
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    paddingHorizontal: 9, // 左右内边距
    paddingVertical: 5, // 上下内边距
  },
  setChipText: { // 模板 Chip 文字
    fontSize: 12, // 字号
    fontWeight: "500", // 中等字重
  },
  searchBox: { // 仓库搜索框外框
    flexDirection: "row", // 搜索图标+输入框+清空按钮横排
    alignItems: "center", // 垂直居中
    gap: 6, // 间距
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 9, // 水平内边距
    paddingVertical: 6, // 垂直内边距
  },
  searchInput: { // 搜索原生输入框
    flex: 1, // 撑满剩余宽度
    minWidth: 0, // 允许窄屏收缩
    fontSize: 13, // 字号
    padding: 0, // 去除默认内边距
  },
  pickerList: { // 仓库多选列表容器
    gap: 7, // 行间距
  },
  projectRow: { // 单个仓库多选行
    flexDirection: "row", // 复选框+文本横排
    alignItems: "center", // 垂直居中
    gap: 10, // 间距
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    paddingHorizontal: 10, // 水平内边距
    paddingVertical: 8, // 垂直内边距
  },
  projectRowText: { // 仓库名称与路径列
    flex: 1, // 撑满剩余宽度
    minWidth: 0, // 允许省略截断
    gap: 2, // 行间距
  },
  emptyPickerBox: { // 无项目空态引导容器
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    padding: 12, // 内边距
  },
  emptySearchHint: { // 搜索无命中空态文案
    fontSize: 12, // 字号
    textAlign: "center", // 居中展示
    paddingVertical: 8, // 上下留白
  },
  segmentRow: { // 单仓三段式切换容器
    flexDirection: "row", // 水平三栏
    flexWrap: "wrap", // 窄屏安全折行
    gap: 8, // 栏间距
  },
  segmentItem: { // 单个隔离模式分段按钮
    flex: 1, // 均分宽度
    minWidth: 150, // 保证中文标签完整不截断
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 8, // 上下内边距
    gap: 2, // 标题与说明间距
  },
  segmentLabel: { // 分段主标签
    fontSize: 13, // 字号
    fontWeight: "600", // 半粗体
  },
  segmentHint: { // 分段辅助说明
    fontSize: 11, // 小字号
  },
  summaryBox: { // 简洁摘要预览条
    flexDirection: "row", // 图标与文字横排
    alignItems: "center", // 垂直居中
    gap: 8, // 间距
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 8, // 上下内边距
  },
  summaryPrimary: { // 摘要主文字
    fontSize: 12, // 字号
    fontWeight: "500", // 中等字重
  },
  advancedToggle: { // 折叠高级设置开关条
    flexDirection: "row", // 箭头与文字横排
    alignItems: "center", // 垂直居中
    gap: 6, // 间距
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 8, // 上下内边距
  },
  advancedToggleText: { // 折叠开关文字
    fontSize: 12, // 字号
    fontWeight: "600", // 半粗体
  },
  advancedBody: { // 高级设置展开内容区
    gap: 12, // 字段间距
    paddingTop: 2, // 轻微顶部呼吸感
  },
  overrideList: { // 多仓子仓覆写卡片列表
    gap: 10, // 卡片间距
  },
  repoOverrideCard: { // 单个子仓覆写卡片
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    padding: 10, // 内边距
    gap: 10, // 内部间距
  },
  saveSetCard: { // 保存为 Repository Set 内嵌卡片
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    padding: 10, // 内边距
    gap: 8, // 间距
  },
  switchRow: { // 开关行水平排布
    flexDirection: "row", // 横排
    alignItems: "center", // 垂直居中
    justifyContent: "space-between", // 左右分散
    gap: 12, // 间距
  },
  rowBetween: { // 通用左右分散对齐行
    flexDirection: "row", // 横排
    alignItems: "center", // 垂直居中
    justifyContent: "space-between", // 左右分散
    gap: 8, // 间距
  },
  flexOne: { // 通用弹性占满列
    flex: 1, // 撑满剩余空间
    minWidth: 0, // 允许子文本省略
  },
  fieldGroup: { // 表单字段容器
    gap: 4, // 标签与输入框间距
  },
  miniLabel: { // 字段小标题
    fontSize: 12, // 字号
  },
  linkText: { // 内联动作链接文字
    fontSize: 12, // 字号
    fontWeight: "500", // 中等字重
  },
  input: { // 常规单行文本输入框
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 8, // 上下内边距
    fontSize: 13, // 字号
  },
  iconChip: { // 小图标按钮
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    padding: 4, // 内边距
  },
  itemTitle: { // 列表项主标题
    fontSize: 13, // 字号
    fontWeight: "600", // 半粗体
  },
  itemHint: { // 次级说明文字
    fontSize: 12, // 字号
  },
  miniError: { // 内联错误提示小字
    fontSize: 11, // 小字号
    lineHeight: 16, // 行高
  },
  conflictAlertCard: { // 折叠冲突外露告警卡片
    borderWidth: 1, // 边框
    borderRadius: 10, // 圆角
    padding: 12, // 内边距
    gap: 10, // 文案与按钮行间距
  },
  conflictAlertHeader: { // 冲突卡片标题行
    flexDirection: "row", // 图标与文案横排
    alignItems: "flex-start", // 顶对齐支持多行文案
    gap: 8, // 间距
  },
  conflictActionsRow: { // 冲突快捷操作按钮行
    flexDirection: "row", // 横排
    flexWrap: "wrap", // 窄屏换行
    gap: 8, // 按钮间距
  },
  conflictActionPrimary: { // 「一键避冲突」主操作按钮
    flexDirection: "row", // 图标与文字横排
    alignItems: "center", // 垂直居中
    gap: 5, // 间距
    borderRadius: 6, // 圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 6, // 上下内边距
  },
  conflictActionPrimaryText: { // 一键避冲突按钮文字
    fontSize: 12, // 字号
    fontWeight: "600", // 半粗体
  },
  conflictActionSecondary: { // 「展开高级设置」次级按钮
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 6, // 上下内边距
  },
  conflictActionSecondaryText: { // 次级按钮文字
    fontSize: 12, // 字号
    fontWeight: "500", // 中等字重
  },
  errorBanner: { // 提交失败错误横幅
    flexDirection: "row", // 图标与文字横排
    alignItems: "flex-start", // 顶对齐
    gap: 8, // 间距
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    padding: 10, // 内边距
  },
  errorBannerText: { // 错误横幅文字
    flex: 1, // 撑满宽度自动换行
    fontSize: 12, // 字号
    lineHeight: 18, // 行高
  },
  submitRow: { // 底部主操作栏
    gap: 6, // 按钮与辅助提示间距
    paddingBottom: 24, // 底部留白防滚到底被裁切
  },
  submitButton: { // 主提交按钮
    flexDirection: "row", // 图标与文字横排
    alignItems: "center", // 垂直居中
    justifyContent: "center", // 居中对齐
    gap: 8, // 间距
    borderRadius: 8, // 圆角
    paddingVertical: 11, // 上下内边距
    paddingHorizontal: 16, // 左右内边距
  },
  submitButtonText: { // 主提交按钮文字
    fontSize: 14, // 字号
    fontWeight: "600", // 半粗体
  },
  modeSwitchBar: { // 顶部双模式分段切换容器
    flexDirection: "row", // 水平双按钮
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    padding: 3, // 内边距
    gap: 4, // 按钮间距
    marginTop: 6, // 与副标题间距
  },
  modeSwitchBtn: { // 单枚双模式切换按钮
    flex: 1, // 等宽均分
    flexDirection: "row", // 图标与文字横排
    alignItems: "center", // 垂直居中
    justifyContent: "center", // 水平居中
    gap: 6, // 图标文字间距
    borderRadius: 6, // 内圆角
    paddingVertical: 7, // 上下内边距
    paddingHorizontal: 10, // 左右内边距
  },
  modeSwitchBtnText: { // 模式切换按钮文字
    fontSize: 13, // 字号
    fontWeight: "600", // 半粗体
  },
}); // 结束样式表定义
