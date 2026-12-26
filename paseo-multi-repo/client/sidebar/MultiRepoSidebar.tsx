import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"; // 在侧栏提交绘制前同步已加载的设备排序。
import { Platform, Pressable, StyleSheet, Text, View, type ViewStyle } from "react-native"; // MSG-001 TC-17：引入 Platform 与 ViewStyle，在 Web 端解除子仓行容器的堆叠上下文锁定以释放真实触控热区；影响范围：MultiRepoSidebar.tsx 内部样式定义
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginAgentSnapshot, PluginTheme, PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import * as pluginClient from "@getpaseo/plugin/client";
import {
  getPaseoClient,
  useAgents,
  usePaseo,
  useProjects,
  useRpc,
  useSubscription,
  useWorkspaces,
  type AgentRef,
  type PluginHostSummary,
  type PluginPaseoApi,
  type PluginSidebarViewProps,
  type ProjectRef,
  type SettingsState, // 改动原因：引入 SettingsState 供原生侧栏排序读取最新 revision；业务背景：工具栏排序菜单直连乐观锁保存；影响范围：MultiRepoSidebar.tsx
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  getDchatTwinSidebarSummaryRpc,
  getExternalTaskFeedRpc,
  getMelosWatchBindingsRpc,
  listMultiRepoWorkspacesRpc,
  requestExternalTaskOpenRpc,
  resolveGitProjectsRpc,
  retryPlanningSessionRpc,
  startAiSessionPlanningRpc,
  watchExternalTaskFeedSubscription,
  watchPlanningProgressSubscription, // MRA-002：仅规划态多仓挂载实时进度订阅
  watchSummarySubscription,
  watchTopologySubscription, // 改动原因：导入 MRS-001 全局轻量拓扑变更订阅契约；业务背景：在 MultiRepoSidebar 顶层单一订阅响应拓扑变更（CONTRACT-MRS001-06）；影响范围：MultiRepoSidebar.tsx
  type ExternalTaskFeedSnapshotOutput,
  type GitProjectInfo,
} from "../../shared/rpc";
import type { ExternalTaskFeedItem } from "../../shared/external-task-feed-contract";
import {
  extractExternalWorkspaceBadges,
  resolveWorkspacePlanningPhase, // MRA-002：解析多仓规划阶段（缺失默认回退 ready）
  type ExternalWorkspaceBadge,
  type MultiRepoMeta,
  type PlanningProgressEvent, // MRA-002：实时进度推送事件类型
  type RepoBinding,
  type RepoSummary,
  type TopologyChangedEvent, // 改动原因：导入结构化拓扑变更事件类型；业务背景：类型化 watch_topology 订阅回调；影响范围：MultiRepoSidebar.tsx
  type WorkspaceSummary,
} from "../../shared/schema";
import { sidebarSortSettings, type SidebarSortSettingsSchema } from "../../shared/schema"; // 改动原因：同步引入排序文档 Schema 类型供原生订阅句柄类型约束；业务背景：工具栏快捷菜单保存；影响范围：MultiRepoSidebar.tsx
import {
  MULTI_REPO_WORKSPACES_QUERY_KEY,
  canOpenWorkspaceChangesPanel,
  hasRepoTopologyChanged,
} from "../changes/diff-model";
import { hasWebDom, isMobileOrCompact } from "../../shared/layout"; // 改动原因：MOB001-T02/T03 引入跨端正交布局与 Web DOM 能力判定纯函数；业务背景：驱动方案 A 移动端常显操作条、navigateAndDismiss 与 Web/compact 焦点回落；影响范围：MultiRepoSidebar.tsx 全视图与操作菜单
import {
  clearPersonalAssistantBinding,
  isPersonalAssistantBindingReady,
  collapseAllSubAgents,
  expandAllMultiRepos, // MSG-001：工具栏「展开子会话」同步展开已折叠子仓（CONTRACT-MSG001-04/05）
  expandAllSubAgents,
  expandMultiRepo, // MSG-001：新建子仓会话成功后自动展开目标子仓（CONTRACT-MSG001-04/05）
  expandMultiWorkspace, // 多仓聚合根新建会话成功后自动展开已折叠的多仓工作区
  getUiStoreSnapshot, // 安装宿主导航控制器时读取最新的持久化偏好。
  isSidebarNodeExpanded, // MRH-001：计算运行中自动展开与手动折叠优先级的有效展开态
  reconcileWorkspaceReposUiState, // 改动原因：MRS-001 F2 P1-06 引入权威成员清单对账清理动作；业务背景：在公共多仓列表消费点清理跨端/Agent 移除子仓后的批注与折叠键；影响范围：MultiRepoSidebar.tsx
  setFocusedRepo,
  setLastSessionSelection, // 弹窗创建成功后持久化记住用户上次选用的 Profile/自定义智能体
  setPersonalAssistantBinding,
  setSidebarSortMode, // 改动原因：导入 Web 端排序偏好写入动作；业务背景：工具栏快捷菜单立即应用并保存排序；影响范围：MultiRepoSidebar.tsx
  setSidebarViewMode, // 焊点 1B：顶部任务流｜仓库树视图切换持久化动作
  toggleMultiRepo, // MSG-001：点击子仓行左侧折叠箭头切换子仓会话折叠态（CONTRACT-MSG001-04/05）
  toggleMultiWorkspace,
  toggleParentAgent,
  toggleParentWorkspace, // MRH-001：切换嵌套父工作区（D2）展开/折叠偏好
  toggleProjectGroupCollapsed,
  toggleHostNativeMenuExpanded, // V2：顶部 36px 图标条最右侧唯一且 100% 双向可逆的原生菜单开关
  useUiStore,
} from "../store/ui-store";
import {
  DeviceUiStoreSync,
  PersonalAssistantBindingSync,
  useSafeSettings,
} from "../store/use-device-ui-store-sync"; // 保留通用设备偏好桥接，并挂载原生个人助理绑定独立设备同步与排序能力检测。
import { SIDEBAR_SORT_OPTIONS, getSidebarSortLabel, submitSidebarSort, syncNativeSortSettings } from "../settings/sidebar-sort-submit"; // 改动原因：引入 syncNativeSortSettings 统一原生排序订阅同步与兜底；业务背景：TC-SSF001-03；影响范围：MultiRepoSidebar.tsx
import { AbandonEmptyWorkspaceModal } from "../wizard/AbandonEmptyWorkspaceModal";
import { isFailedPlanningWithoutAgent, runRetryPlanningSession } from "../wizard/ai-workspace-model";
import { ArchiveConfirmModal } from "../wizard/ArchiveConfirmModal";
import { AttachRepoModal } from "../wizard/AttachRepoModal";
import { SingleWorkspaceArchiveModal } from "../wizard/SingleWorkspaceArchiveModal"; // 改动原因：引入独立单仓/linked worktree 安全归档确认弹窗；业务背景：解耦多仓弹窗并最小化与并行分支冲突；影响范围：MultiRepoSidebar.tsx
import { SkipProvisionUnlockModal } from "../wizard/SkipProvisionUnlockModal";
import { DetachRepoConfirmModal } from "../wizard/DetachRepoConfirmModal"; // 改动原因：引入 MRS-001 切片 4B 移除服务安全预检与确认弹窗；业务背景：承接多仓子仓行与多仓工作区操作菜单「移除服务」入口；影响范围：MultiRepoSidebar.tsx
import { UpgradeToMultiRepoModal } from "../wizard/UpgradeToMultiRepoModal"; // 改动原因：引入 MRS-001 Ticket T4-B 存量原生单仓升级多仓弹窗；业务背景：承接原生 Git 单仓「升级为多仓工作区」菜单入口；影响范围：MultiRepoSidebar.tsx
import { canOfferNativeSingleRepoUpgrade } from "../wizard/upgrade-to-multi-repo-model"; // 改动原因：引入原生单仓升级入口资格判定纯函数；业务背景：仅对原生 Git 单仓放行升级入口，排斥 1-repo 容器与非 Git 目录；影响范围：MultiRepoSidebar.tsx
import { basenameOfPath } from "../wizard/repo-utils";
import {
  CreateSessionModal, // 多仓工作区顶行 `+` 与子仓行 `+` 共用的选智能体/Profile 弹窗
  type CreateSessionSubmitPayload,
  type CreateSessionTarget,
} from "./CreateSessionModal";
import { PendingAndDetachedMembersSection } from "./PendingAndDetachedMembersSection";
import {
  cleanupHostNavRailDom,
  createHostNavRailController,
  isExternalPluginPathname,
  type GlobalNavRailItem,
  type SidebarShellMode,
} from "./host-nav-rail"; // V4：最左侧 40px 竖向图标栏与统一宿主侧栏宽度/隐藏控制器
import { GlobalNavRail } from "./GlobalNavRail"; // V4：最左侧固定 40px 竖向纯图标栏
import {
  DAILY_CATEGORY_META_KEY,
  TASK_TRACK_META_KEY,
  buildDchatTwinSurfaceUrl,
  buildTaskFlowModel,
  clearPendingDchatTwinNav,
  DCHAT_TWIN_PENDING_NAV_KEY,
  dispatchDchatTwinNavEvent,
  isManagedBotPathHint,
  mergeTaskFlowWorkspaces,
  writePendingDchatTwinNav,
  type DailyCategory,
  type TaskFlowCard,
  type TaskTrack,
} from "../../shared/sidebar-task-flow";
import { TaskFlowSidebar } from "./TaskFlowSidebar";
import { buildWorkspaceCwdConflictMap, type CwdConflictInfo } from "./cwd-conflict";
import { BotsUnifiedSection } from "./BotsAndTeamsSidebarSection"; // V4：统一工作台单列（Bots + 项目工作区）
import { assistantGroup, assistantFolderPreference } from "./assistant-rows";
import { PersonalAssistantSection } from "./PersonalAssistantSection"; // 筛选栏上方单层「个人助理」卡片 + 独立会话管理面板
import {
  buildPersonalAssistantCreateMetadata,
  isAssistantTaskPendingConfirm,
  resolveHermesCreateProviderModelAsync,
  resolveOpenedAssistantWorkspace,
  resolvePersonalAssistantCreateWorkspace,
  type OpenedWorkspaceLike,
  resolvePersonalAssistantState,
  projectAssistantRows,
  subscribeHostAgentPendingPermissions,
} from "./personal-assistant-model";
import {
  BOTS_TEAMS_QUERY_KEY,
  buildEffectiveBotsAndSessions,
  collectManagedBotWorkspaceDirs,
  isLocalManagedBotWorkspace,
  matchBotForWorkspace,
  resolveBotFullConfigTarget,
} from "./bots-teams-model"; // Bots 会话归属、本地目录隔离过滤、置顶排序与完整配置页路由模型
import { BotDetailDrawer } from "../bots/BotDetailDrawer"; // 需求 5：Bot 详情抽屉（点击 ⋯ 打开）
import { CreateBotModal } from "../bots/CreateBotModal"; // 需求 4：Bots 标题 + 新建 Bot 弹窗
import {
  createBotRpc,
  createBotSessionRpc,
  listBotsAndTeamsRpc,
  updateBotRpc,
  type BotDefaultTrack,
  type BotEntry,
  type CreateBotSessionInput,
  type CreateBotSessionOutput,
} from "../../shared/bots-teams";
import {
  ProviderMark,
  ROW,
  TITLE_LINE,
  TreeConnectors,
  WorktreeBadge,
  WorktreeBar,
  DiffStat,
  StatusRing,
  agentBucket,
  createAtriumPalette,
  mostUrgent,
  slotX,
  withHexAlpha,
  worktreeColor,
  workspaceBucket,
  type AtriumPalette,
  type Bucket,
} from "./atrium-primitives";
import { InactiveFoldRow } from "./InactiveFoldRow"; // 改动原因：引入方案 A 独立树枝内联未活跃折叠条组件；业务背景：承载 4 处折叠条并保持本文件严格 8 箭头守卫；影响范围：MultiRepoSidebar.tsx
import { computeAgentTreeUrgentBucket, isInactiveBucket } from "./sidebar-status"; // 改动原因：复用纯状态模块的紧急度汇总与未活跃态判定函数；业务背景：消除本地重复实现并保持排序/折叠口径同源；影响范围：MultiRepoSidebar.tsx
import {
  CHAT_DIR_NAME,
  buildRepoSessionCreateOptions,
  buildUnifiedSidebarModel,
  buildWorkspaceRootSessionCreateOptions,
  collectActiveSelectionExpandedKeys, // 改动原因：导入非搜索态深层选中全祖先展开计算纯函数；业务背景：保证选中工作区/会话始终穿透可达且切走即还原（TC-SSF001-08）；影响范围：MultiRepoSidebar.tsx
  collectSearchExpandedKeys, // MSG-001：复用纯函数计算搜索态下需要临时展开的子仓 ID 与祖先父会话键（CONTRACT-MSG001-05）
  collectVisibleAgentRowIdentities, // CR-R2 #5：收集当前可见侧栏会话行身份，支持 D3 挂载行消失时回退高亮原位行
  countNodeCombinedDescendants, // MRH-001：统计含 D1/D3 的合并后代总数与运行中总数
  formatDirectAgentRowTitle, // 改动原因：引入 BO-02 直属会话行标题格式化函数；业务背景：Bots 会话展示「Bot 名称 · 会话标题」与可访问名称；影响范围：DirectWorkspaceAgentRow
  formatProviderModelSelection,
  formatSubSessionCaption,
  groupAgentsByWorkspace,
  isAgentActiveStatus, // 改动原因：引入活跃会话状态判定纯函数；业务背景：向 SingleWorkspaceArchiveModal 透传侧栏运行中会话数兜底；影响范围：MultiRepoSidebar.tsx
  isAgentRowActive, // CR-R2 #5：复用纯函数判定 D3 挂载行与原位行互斥高亮及回退
  isBotsProject,
  isChatFolderPath,
  isVisibleSidebarWorkspace, // 改动原因：引入路径白名单工作区可见性判定（BO-01）；业务背景：放行 paseo-bots 有效后台工作区并保持普通后台/归档项隐藏；影响范围：MultiRepoSidebar.tsx visibleWorkspace
  matchAgentRepoAlias,
  matchesSearchFilter,
  nodeContainsAgentKey, // 改动原因：导入会话树包含选中键判定纯函数；业务背景：统一 3 处会话作用域的 isExempt 选中豁免逻辑；影响范围：MultiRepoSidebar.tsx
  normalizeFsPath,
  partitionInactiveItems, // 改动原因：导入未活跃项统一分区纯函数；业务背景：驱动 4 处作用域可见列表与折叠条计数显隐；影响范围：MultiRepoSidebar.tsx
  resolveAgentNodeEffectiveBucket, // 改动原因：导入会话树节点有效状态桶解析纯函数；业务背景：对齐排序与折叠未活跃判断；影响范围：MultiRepoSidebar.tsx
  resolveBotWorkspaceDisplayName, // 改动原因：引入 BO-02 受管 Bot 名称解析纯函数；业务背景：从 Bots 工作区非空 title 读取真实 Bot 名称；影响范围：MultiRepoSidebar 固定 Bots 区
  resolveCurrentHostId,
  resolveDefaultProviderModel, // 复用抽离至 sidebar-model.ts 的默认 Provider/Model 解析纯函数（修复惰性加载无模型报错）
  resolveEffectiveSelectedAgentRow, // CR-R2 #5：在 D3 挂载行被搜索过滤后回退选中态
  resolveSingleWorkspaceBranch, // 改动原因：导入 1-repo 容器真实分支解析纯函数；业务背景：SingleWorkspaceRow 优先读 meta.repos[0].branch（TC-MRS001-15）；影响范围：MultiRepoSidebar.tsx
  resolveSingleWorkspaceBranchLabel, // 改动原因：导入单仓分支展示兜底标签纯函数；业务背景：统一分支标签兜底口径；影响范围：MultiRepoSidebar.tsx
  resolveSingleWorkspaceGitProbeDir, // 改动原因：导入单仓/1-repo 容器 Git 探测目录解析纯函数；业务背景：与 sidebar-model 共享 repos[0].worktreePath || repoRoot 探测路径（TC-MRS001-15）；影响范围：MultiRepoSidebar.tsx
  resolveWorkspaceArchiveDecision, // P1-2: 判定归档安全路由，防止多仓元数据未就绪时误走宿主原生 archive()
  resolveWorkspaceCapabilities, // P1-4: 按 meta 判定聚合菜单能力，保留 1-repo 聚合工作区的挂载兄弟仓与 Diff 入口
  resolveWorkspaceEntryEffectiveBucket, // 改动原因：导入工作区条目有效状态桶解析纯函数；业务背景：驱动项目分组内未活跃工作区折叠；影响范围：ProjectGroupSection
  resolveWorkspacePlanningBadge, // MRA-002：解析 C-1 侧栏规划状态徽标（ready/历史返回 null）
  toHostScopedKey,
  type ActiveSelectionExpansionResult, // 改动原因：导入非搜索选中穿透集合类型供空集合常量与组件属性约束；业务背景：TC-SSF001-08；影响范围：MultiRepoSidebar.tsx
  type AgentLike,
  type AgentTreeNode,
  type CrossWorkspaceAgentAttachment,
  type DerivedWorkspaceAttachment,
  type MultiRepoSessionGroup, // MSG-001：多仓单子仓归位会话分组类型（CONTRACT-MSG001-02/05）
  type ProjectSnapshotLike,
  type SelectedAgentRowInfo,
  type SidebarSortMode, // 复用现有排序模型的输入类型。
  type UnifiedProjectGroupItem,
  type UnifiedSidebarItem,
  type UnifiedWorkspaceEntry,
  type WorkspaceArchiveDecision,
  type WorkspaceCapabilities,
  type WorkspaceLike,
  type WorkspaceSourceBadge,
} from "./sidebar-model";

const EMPTY_HOSTS: readonly PluginHostSummary[] = [];
const DCHAT_TWIN_SUMMARY_QUERY_KEY = ["multi-repo", "dchat-twin-summary"] as const;
const EMPTY_ACTIVE_SELECTION_EXPANSION: ActiveSelectionExpansionResult = { // 改动原因：定义冻结空选中穿透集合常量；业务背景：搜索态短路复用避免无关对象分配（TC-SSF001-08）；影响范围：MultiRepoSidebar.tsx
  projectGroupKeys: new Set<string>(), // 空单仓项目分组集合
  multiWorkspaceKeys: new Set<string>(), // 空多仓工作区集合
  multiRepoKeys: new Set<string>(), // 空多仓子仓集合
  parentAgentKeys: new Set<string>(), // 空祖先父会话集合
  parentWorkspaceKeys: new Set<string>(), // 空 D2 嵌套子工作区集合
}; // 结束空选中穿透常量
const WATCH_TOPOLOGY_SUBSCRIPTION_INPUT = {} as const; // 改动原因：模块级冻结空对象作为 watch_topology 订阅入参；业务背景：保持引用稳定避免每次渲染触发退订重连（CONTRACT-MRS001-06）；影响范围：MultiRepoSidebar 顶层订阅
/**
 * 运行时安全读取宿主注入的 `useHosts`（`dist/client/index.js` 未直接导出，避免 tsx ESM 报错）。
 */
const useSafeHosts: () => readonly PluginHostSummary[] =
  typeof (pluginClient as { useHosts?: unknown }).useHosts === "function"
    ? (pluginClient as unknown as { useHosts: () => readonly PluginHostSummary[] }).useHosts
    : () => EMPTY_HOSTS;

export interface MultiRepoSidebarProps extends PluginSidebarViewProps {
  readonly onOpenCreateScreen: () => void;
  readonly onOpenChangesPanel?: (workspaceId: string) => void;
  /** 点击携带合法 panelId 的外部工作区徽标时，先聚焦工作区再尝试打开目标插件 explorer 面板。 */
  readonly onOpenExternalPanel?: (
    workspaceId: string,
    hostId: string,
    panelId: string,
    workspaceRef?: WorkspaceRef,
  ) => void;
  /** 需求 5：Bot 详情抽屉进入本插件内置完整配置页兜底入口。 */
  readonly onOpenBotConfigScreen?: (botId: string) => void;
  /** 可选：打开 Work Hub DChat收件箱回调（缺省走 Web URL 参数路由或降级点击 Work Hub 导航项）。 */
  readonly onOpenDchatTwin?: (dchatItemId?: string, summaryHostId?: string) => Promise<void> | void;
}

const QUICK_CREATE_LOCK_MS = 3_000; // 改动原因：MOB001-T02 定义 #8 快捷创建后置跳转失败防重送锁时长（3000ms）；业务背景：创建落盘后 3 秒内同 key 重复点击不重发创建 RPC；影响范围：executeQuickCreateSessionFlow

/**
 * 改动原因：MOB001-T02 抽象统一侧栏导航收起守卫（DEC-MOB001-multi-repo-01）；
 * 业务背景：确保仅在非 web+!compact 抽屉态且同步导航未抛错后调用 dismiss?.() 恰 1 次，web+!compact 为 0 次；
 * 影响范围：MultiRepoSidebar.tsx 全部侧栏直导与创建后置导航分支。
 */
export function navigateAndDismiss( // 导出供单测与 MultiRepoSidebar 共用
  action: () => void, // 同步执行的宿主导航动作
  dismiss?: () => void, // 可选宿主抽屉收起回调
  layout?: PluginSidebarViewProps["layout"] | null, // 宿主布局信息（缺失时按移动/紧凑保守处理）
): void { // 同步执行导航并在满足条件时收起抽屉
  action(); // 先执行导航动作；若同步抛错则直接向上抛出且不调用 dismiss
  if (isMobileOrCompact(layout)) { // 仅在移动原生端（含 !compact 抽屉）或 Web 紧凑屏下收起侧栏抽屉
    try { // 改动原因：Spec P1-2 隔离 dismiss?.() 异常边界；业务背景：导航已成功后即使抽屉收起异常也绝不倒退为导航失败；影响范围：navigateAndDismiss
      dismiss?.(); // 安全调用可选 dismiss 回调
    } catch { // 吞掉抽屉收起回调异常，保持导航成功语义
      // 忽略宿主 dismiss 异常，防止外层误报打开失败或写入防重送锁
    } // 结束 dismiss 异常隔离
  } // 结束移动/紧凑收起判定
} // 结束 navigateAndDismiss

/**
 * 改动原因：CR P2-S2 普通点击侧栏外部入口前主动清理残留未送达的 D-Chat 直达意图，
 * 避免宿主按钮重渲染吞掉点击后 10s 内普通点击 Work Hub 误消费旧意图；直达分支显式传 preservePendingDchatNav=true 保留。
 */
export function runExternalNavSelection(
  item: Pick<GlobalNavRailItem, "id" | "triggerClick">,
  options: {
    readonly preservePendingDchatNav: boolean;
    readonly hostGlobal: Record<string, unknown>;
    readonly onActivate: (itemId: string) => void;
    readonly onRescan?: () => void;
  },
): boolean {
  if (!options.preservePendingDchatNav) {
    clearPendingDchatTwinNav(options.hostGlobal);
  }
  options.onActivate(item.id);
  const clickResult: unknown = item.triggerClick();
  options.onRescan?.();
  return clickResult !== false;
}

/**
 * 改动原因：MOB001-T02 抽离 #6/#7 弹窗创建会话编排器（DEC-MOB001-multi-repo-02）；
 * 业务背景：解耦「会话创建落盘」与「后置 openAgent 跳转」，创建成功即刷新列表并关窗返回 true 禁止重提；
 * 影响范围：MultiRepoSidebar.tsx handleConfirmCreateSession 与 tests/sidebar-dismiss-and-create-guard.test.ts。
 */
export async function executeCreateSessionModalSubmitFlow(params: { // 导出供单测与 MultiRepoSidebar 共用
  readonly createSession: () => Promise<{ readonly id: string }>; // 异步执行创建会话 RPC
  readonly isStale: () => boolean; // 检查提交序号是否已过期
  readonly onCommitted: (createdId: string) => void; // 落盘成功后的偏好保存、展开、刷新与关窗回调
  readonly openCreatedAgent: (createdId: string) => void; // 打开新建会话的同步导航动作
  readonly dismiss?: () => void; // 宿主抽屉收起回调
  readonly layout?: PluginSidebarViewProps["layout"] | null; // 宿主布局信息
  readonly onNavigationError: (message: string) => void; // 后置跳转失败提示回调
}): Promise<boolean> { // 返回 true 表示已创建落盘应关闭弹窗，false 表示已过期未提交
  const created = await params.createSession(); // 先执行创建 RPC；失败直接抛回弹窗层允许用户重试
  if (params.isStale()) return false; // 过期提交不得修改局部状态或触发导航
  params.onCommitted(created.id); // 创建已落盘：立即持久化偏好、展开分组、刷新列表并关闭弹窗
  try { // 独立隔离后置 openAgent 跳转异常
    navigateAndDismiss( // 仅当导航成功时按 layout 决定是否调用 dismiss
      () => params.openCreatedAgent(created.id), // 打开刚创建的会话
      params.dismiss, // 透传宿主 dismiss
      params.layout, // 透传宿主 layout
    ); // 结束导航守卫调用
  } catch (err) { // 捕获后置跳转失败，绝不回滚为创建失败或保留重提表单
    const message = err instanceof Error ? err.message : String(err); // 提取错误详情
    params.onNavigationError(`会话已创建，但跳转失败：${message}`); // 提示从已刷新侧栏直接打开
  } // 结束导航异常隔离
  return true; // 通知弹窗层已落盘提交并锁定关闭
} // 结束 executeCreateSessionModalSubmitFlow

/**
 * 改动原因：MOB001-T02/CR-Fix 抽离 #8 双落点快捷创建会话编排器（DEC-MOB001-multi-repo-02）；
 * 业务背景：覆盖 repo metadata 与普通单仓双路径，以同步 ref { key, token } 所有权锁阻断同渲染双击与弹窗取消误杀，仅在后置 openAgent 抛错时写入 3000ms 同 key 禁用锁（正常成功零冷却）；
 * 影响范围：MultiRepoSidebar.tsx handleCreateRepoSession/handleCreateWorkspaceSession 与单测。
 */
export async function executeQuickCreateSessionFlow(params: { // 导出供单测与 MultiRepoSidebar 双落点共用
  readonly actionKey: string; // 本次快捷创建唯一锁键（hostId:wsId[:repoId]）
  readonly inFlightRef: { current: { readonly key: string; readonly token: number } | null }; // 同步在途所有权锁，先于 await 占锁防同渲染双击
  readonly allocateToken: () => number; // 递增分配唯一请求令牌，确保只由持有者释放锁
  readonly lockUntilByKey: Map<string, number>; // 同 key 3000ms 后置导航失败防重送锁映射表
  readonly now: () => number; // 时钟注入，便于测试与生产共用
  readonly onBusyKeyChange: (key: string | null) => void; // 派生更新 UI 在途忙碌键状态
  readonly onPostNavLock?: (actionKey: string) => void; // 仅后置跳转失败时触发响应式可见禁用态与自动恢复定时器
  readonly isMountedRef?: { readonly current: boolean }; // 改动原因：Spec P1-2 注入组件挂载标志；业务背景：卸载后晚回包绝不写 React 状态或新建 3000ms 计时器；影响范围：executeQuickCreateSessionFlow
  readonly createSession: () => Promise<{ readonly id: string } | null>; // 异步创建 RPC（未选出模型等前置中止返回 null）
  readonly onCommitted: (createdId: string) => void; // 落盘后的展开/聚焦与列表刷新回调
  readonly openCreatedAgent: (createdId: string) => void; // 同步打开新建会话动作
  readonly dismiss?: () => void; // 宿主抽屉收起回调
  readonly layout?: PluginSidebarViewProps["layout"] | null; // 宿主布局信息
  readonly onToast: (message: string, variant: "info" | "error") => void; // 统一提示回调
  readonly createErrorPrefix: string; // 创建 RPC 本身失败时的错误前缀
}): Promise<"created_and_navigated" | "created_nav_failed" | "locked" | "busy" | "aborted" | "create_failed"> { // 返回精确流程结论
  if (params.inFlightRef.current !== null) return "busy"; // 同步读取 ref 在途所有权，直接拦截同渲染并发双击
  const lockUntil = params.lockUntilByKey.get(params.actionKey) ?? 0; // 查询当前 key 后置失败防重送锁截止时间戳
  if (params.now() < lockUntil) { // 3000ms 锁期内拦截同 key 再次创建
    params.onToast("会话刚刚已创建，请稍后再试或从列表进入", "info"); // 提示用户勿重复提交
    return "locked"; // 返回锁期拦截结果
  } // 结束防重送锁校验
  const token = params.allocateToken(); // 分配本笔请求唯一所有权令牌
  params.inFlightRef.current = { key: params.actionKey, token }; // await 前同步写入所有权锁
  if (!params.isMountedRef || params.isMountedRef.current) { // 挂载期内同步驱动 UI 忙碌禁用态
    params.onBusyKeyChange(params.actionKey);
  }
  const releaseOwnership = () => { // 仅当当前 ref 仍归属本请求令牌时释放，防止跨代次误解锁
    if (params.inFlightRef.current?.token === token) {
      params.inFlightRef.current = null;
      if (!params.isMountedRef || params.isMountedRef.current) { // 改动原因：Spec P1-2 卸载后释放 ref 但严禁再调 setState
        params.onBusyKeyChange(null);
      }
    }
  };
  let created: { readonly id: string } | null = null; // 记录创建落盘返回值
  try { // 仅包裹创建 RPC 与前置校验阶段
    created = await params.createSession(); // 执行前置解析与创建会话 RPC
  } catch (err) { // 创建 RPC 本身失败：不写 3000ms 锁，允许用户立刻重试
    releaseOwnership(); // 按令牌释放忙碌态（卸载后只清 ref 不写状态）
    if (params.isMountedRef && !params.isMountedRef.current) { // 卸载后晚回包直接短路退出
      return "create_failed";
    }
    const message = err instanceof Error ? err.message : String(err); // 提取错误消息
    params.onToast(`${params.createErrorPrefix}: ${message}`, "error"); // 展示创建失败提示
    return "create_failed"; // 返回创建失败结论
  } // 结束创建 RPC 阶段

  if (!created) { // 前置条件不足（如缺默认模型）已由 createSession 内部提示并中止
    releaseOwnership(); // 按令牌释放忙碌态且不加防重送锁
    return "aborted"; // 返回前置中止结论
  } // 结束前置中止判定

  releaseOwnership(); // 创建已落盘即释放所有权锁，保持正常成功路径零冷却
  if (params.isMountedRef && !params.isMountedRef.current) { // 改动原因：Spec P1-2 组件已卸载时阻断晚回包继续导航、弹提示、写锁或建计时器
    return "aborted";
  }
  params.onCommitted(created.id); // 立即展开目标节点并刷新列表缓存

  try { // 改动原因：Spec P1-2 将 openCreatedAgent 与 dismiss?.() 彻底拆离；业务背景：openAgent 成功后即使 dismiss 抛错也不得写 3000ms 锁或报打开失败
    params.openCreatedAgent(created.id); // 仅包裹同步打开新建会话动作
  } catch (err) { // 仅 openCreatedAgent 本身抛错时才写入 3000ms 同 key 禁用锁
    if (params.isMountedRef && !params.isMountedRef.current) { // 卸载期间或卸载后严禁写锁状态或新建 3000ms 计时器
      return "created_nav_failed";
    }
    params.lockUntilByKey.set(params.actionKey, params.now() + QUICK_CREATE_LOCK_MS); // 写入 3000ms 同 key 防重送锁
    params.onPostNavLock?.(params.actionKey); // 驱动行尾「+」与菜单项进入响应式禁用态并在 3000ms 后自动恢复
    const message = err instanceof Error ? err.message : String(err); // 提取导航异常描述
    params.onToast(`会话已创建，但打开失败：${message}`, "error"); // 提示用户从列表进入
    return "created_nav_failed"; // 返回创建成功但跳转失败
  } // 结束导航异常隔离

  if (isMobileOrCompact(params.layout)) { // 导航已确认成功后再按移动/紧凑端条件独立收起抽屉
    try { // 独立隔离 dismiss?.() 异常，绝不倒退为 created_nav_failed
      params.dismiss?.();
    } catch {
      // 忽略宿主抽屉收起异常，保持 created_and_navigated 结论与零冷却语义
    }
  }
  return "created_and_navigated"; // 正常成功不写 3000ms 冷却锁，保持宽屏与移动端连续创建能力
} // 结束 executeQuickCreateSessionFlow

/**
 * 改动原因：MOB001-T02 抽离 #12 升级进入新多仓执行器（DEC-MOB001-multi-repo-02）；
 * 业务背景：统一处理升级全成功/部分成功直进/重试移交成功三条进入路径，优先清理缓存并刷新列表，隔离 openAgent/openWorkspace 抛错且禁止 openAgent 失败回落 openWorkspace；
 * 影响范围：MultiRepoSidebar.tsx UpgradeToMultiRepoModal.onEnterNewWorkspace 与单测。
 */
export function executeUpgradeEnterWorkspaceFlow(params: { // 导出供单测与 MultiRepoSidebar 共用
  readonly workspaceId: string; // 目标多仓工作区 ID
  readonly hostId: string; // 目标 Host ID
  readonly newAgentId?: string; // 可选 Handoff 新建 Lead 会话 ID
  readonly clearGitCache: () => void; // 清理 Git 目录归属缓存回调
  readonly refreshList: () => void; // 失效多仓工作区查询缓存刷新列表回调
  readonly openAgent: (agentId: string) => void; // 同步进入新 Lead 会话动作
  readonly openWorkspace: (workspaceId: string) => void; // 同步进入新多仓工作区动作
  readonly dismiss?: () => void; // 宿主抽屉收起回调
  readonly layout?: PluginSidebarViewProps["layout"] | null; // 宿主布局信息
  readonly onNavigationError: (message: string) => void; // 导航失败提示回调
}): boolean { // 返回 true 表示导航且收起成功，false 表示导航抛错已隔离
  params.clearGitCache(); // 清理目录归属缓存防止陈旧显示
  params.refreshList(); // 失效多仓列表缓存确保新工作区立即可见
  try { // 独立隔离 openAgent / openWorkspace 同步导航抛错
    if (params.newAgentId) { // 存在新 Lead 会话时仅尝试 openAgent，失败绝不回落 openWorkspace
      navigateAndDismiss( // 导航成功且处于移动/紧凑态才调 dismiss
        () => params.openAgent(params.newAgentId!), // 进入新 Lead 会话
        params.dismiss, // 透传宿主 dismiss
        params.layout, // 透传宿主 layout
      ); // 结束 openAgent 守卫
    } else { // 无 newAgentId（跳过/部分成功直进）时进入新多仓工作区
      navigateAndDismiss( // 导航成功且处于移动/紧凑态才调 dismiss
        () => params.openWorkspace(params.workspaceId), // 进入新多仓工作区
        params.dismiss, // 透传宿主 dismiss
        params.layout, // 透传宿主 layout
      ); // 结束 openWorkspace 守卫
    } // 结束双分支导航
    return true; // 导航成功
  } catch (err) { // 捕获跳转异常：0 次 dismiss，禁止重新弹出升级向导
    const message = err instanceof Error ? err.message : String(err); // 提取错误详情
    params.onNavigationError(`新多仓已创建，但自动进入失败：${message}`); // 提示用户从侧栏已刷新列表点击进入
    return false; // 返回导航失败（已妥善隔离）
  } // 结束导航异常隔离
} // 结束 executeUpgradeEnterWorkspaceFlow

interface SidebarWorkspaceItem extends WorkspaceLike {
  readonly ref: WorkspaceRef;
  readonly createdAt: string | null;
  readonly lastPromptAt: string | null; // 改动原因：投影 SDK 工作区最近提示时间供最近活跃排序复用；业务背景：侧栏可配置排序；影响范围：MultiRepoSidebar
  readonly metadata?: Readonly<Record<string, unknown>>; // V2 双轨侧栏：仅投影 taskTrack/dailyCategory/melos/botId 等低频字段，避免 reviewedHashes 抖动
}

interface SidebarAgentItem extends AgentLike {
  readonly ref: AgentRef;
  readonly createdAt: string;
  readonly lastActivityAt: string; // 改动原因：投影 SDK 会话最近活跃时间供最近活跃排序复用；业务背景：侧栏可配置排序；影响范围：MultiRepoSidebar
  readonly archivedAt?: string | null;
}

// 改动原因：拆分多仓必含 meta 目标与统一操作菜单目标类型；业务背景：允许 ActionMenu 同时服务多仓、1-repo 聚合工作区与普通单仓/worktree（meta === null）；影响范围：MultiRepoSidebar.tsx
interface MultiRepoWorkspaceTarget { // 仅面向多仓/聚合工作区的目标结构（挂载兄弟仓、多仓安全归档弹窗）
  readonly workspace: SidebarWorkspaceItem; // 目标工作区快照
  readonly meta: MultiRepoMeta; // 非空聚合工作区元数据
} // 结束 MultiRepoWorkspaceTarget

interface WorkspaceActionTarget { // 操作菜单通用目标结构（支持多仓与普通单仓，单主会话附带 singleRootAgent）
  readonly kind?: "workspace"; // 改动原因：MOB001-T03 可选标识工作区菜单目标；业务背景：与会话操作菜单共用统一 Modal 状态并兼容既有调用；影响范围：MultiRepoSidebar.tsx
  readonly workspace: SidebarWorkspaceItem; // 目标工作区快照
  readonly meta: MultiRepoMeta | null; // 多仓/1-repo 聚合工作区携带 meta，普通单仓/worktree 为 null
  readonly singleRootAgent?: SidebarAgentItem; // 改动原因：MOB001-T03 透传单仓单主会话；业务背景：供 ActionMenu 清晰区分「归档当前会话」与「安全归档工作区」；影响范围：SingleWorkspaceRow 与 ActionMenu
} // 结束 WorkspaceActionTarget

interface AgentActionTarget { // 改动原因：MOB001-T03 新增直属会话与子会话操作菜单目标；业务背景：移动/紧凑端统一通过 ··· 打开含「归档会话」的 ActionMenu 防止误触直接归档；影响范围：DirectWorkspaceAgentRow、SubAgentBranch 与 ActionMenu
  readonly kind: "agent"; // 标识会话级操作菜单
  readonly agent: SidebarAgentItem; // 目标会话快照
} // 结束 AgentActionTarget

type SidebarActionMenuTarget = WorkspaceActionTarget | AgentActionTarget; // 统一操作菜单联合目标类型

interface WebFocusableElementLike { // 改动原因：MOB001-T03 在未启用 DOM lib 的 tsconfig 下声明最小可聚焦元素契约；业务背景：用于 Web/compact 下 ActionMenu 关闭后回落焦点；影响范围：MultiRepoSidebar.tsx
  readonly isConnected?: boolean; // 校验触发元素是否仍挂载在 DOM 中
  focus?: () => void; // 触发原生焦点回落
} // 结束 WebFocusableElementLike

interface WebEscapeEventLike { // 改动原因：MOB001-T03 声明最小 Escape 键盘事件形状；业务背景：支持 Web/compact 下 Escape 键关闭 ActionMenu；影响范围：MultiRepoSidebar.tsx
  readonly key?: string; // 按键标识
  preventDefault?: () => void; // 阻止默认冒泡行为
  stopPropagation?: () => void; // 防止事件穿透宿主快捷键
} // 结束 WebEscapeEventLike

interface WebDomGlobalBridge { // 改动原因：MOB001-T03 经 globalThis 属性安全读取浏览器焦点与键盘监听对象；业务背景：满足跨端 AST 全局标识符审计且严格门控在 hasWebDom(layout) && layout.compact 内；影响范围：MultiRepoSidebar.tsx
  readonly document?: { readonly activeElement?: WebFocusableElementLike | null }; // 只读读取当前聚焦元素
  readonly window?: { // 只读访问全局键盘监听与动画帧调度注册能力
    readonly addEventListener?: (type: string, listener: (event: WebEscapeEventLike) => void) => void;
    readonly removeEventListener?: (type: string, listener: (event: WebEscapeEventLike) => void) => void;
    readonly requestAnimationFrame?: (callback: () => void) => number; // 可选 Web 动画帧回调，用于延迟焦点恢复避让同 tick 遮罩抢焦
    readonly cancelAnimationFrame?: (handle: number) => void; // 取消挂起的动画帧焦点恢复
  };
} // 结束 WebDomGlobalBridge

interface PressableTriggerEventLike { // 改动原因：P2-1 捕获触发展开菜单的实际事件对象；业务背景：在未聚焦按钮的触屏/鼠标点击下优先取 currentTarget 而非搜索框 activeElement；影响范围：CompactActionIconButton 与 ActionMenu 打开器
  readonly currentTarget?: unknown; // Web/RNW 合成事件携带的按钮宿主节点引用
}

/** 改动原因：MOB001-T03/P2-1 读取触发菜单的 Web 按钮节点供关闭后焦点回落；业务背景：仅在 hasWebDom(layout) && layout.compact 时触达事件/DOM，优先 event.currentTarget 再降级 activeElement；影响范围：MultiRepoSidebar.tsx */
function captureWebCompactTriggerElement(
  layout?: PluginSidebarViewProps["layout"] | null,
  event?: PressableTriggerEventLike,
): WebFocusableElementLike | null {
  if (!hasWebDom(layout) || layout?.compact !== true) return null; // 原生端或桌面宽屏先短路退出，严禁读取 DOM 或事件节点
  const currentTarget = event?.currentTarget as WebFocusableElementLike | null | undefined; // 指针/触屏点击未转移焦点时，currentTarget 仍精准指向原按钮
  if (currentTarget && typeof currentTarget.focus === "function") {
    return currentTarget; // 优先返回触发按钮本身，避免误回落到打开前的搜索框或 body
  }
  const active = (globalThis as WebDomGlobalBridge).document?.activeElement ?? null; // 未传 currentTarget 时（如部分键盘或测试触发）降级读取 activeElement
  return active && typeof active.focus === "function" ? active : null; // 仅保留具备 focus() 的有效触发节点
} // 结束 captureWebCompactTriggerElement

// 包含 config 能力以支持读取 daemon agentProfiles 默认配置（修复无既有会话时默认模型解析）
type AgentCreateClient = Pick<PluginPaseoApi, "agents" | "providers" | "config">;

// 改动原因：委托 sidebar-model 纯函数判定工作区可见性（BO-01）；业务背景：仅放行 paseo-bots 托管后台工作区，普通后台工作区与正在归档项仍隐藏；影响范围：useWorkspaces 过滤条件
const visibleWorkspace = (w: PluginWorkspaceSnapshot) => isVisibleSidebarWorkspace(w);
const visibleAgent = (a: PluginAgentSnapshot) => !a.background;
const PINNED_CHEVRON_HIT_SLOP = { top: 12, bottom: 12, left: 4, right: 6 } as const; // 改动原因：共享固定区（自由对话/Bots）折叠按钮 44px 纵向触控热区并移除本地重复 computeTreeUrgentBucket；影响范围：MultiRepoSidebar.tsx

function computeWorkspaceEntryUrgentBucket<W extends WorkspaceLike, A extends SidebarAgentItem>(
  entry: UnifiedWorkspaceEntry<W, A>,
  includeRunning: boolean,
): Bucket {
  const buckets: Bucket[] = [];
  const wb = workspaceBucket(entry.workspace.indicator);
  if (includeRunning || wb !== "running") {
    buckets.push(wb);
  }
  if (entry.isMultiRepo) {
    buckets.push(computeAgentTreeUrgentBucket(entry.unassignedAgentForest, includeRunning));
    for (const group of entry.repoSessionGroups) {
      buckets.push(computeAgentTreeUrgentBucket(group.agentForest, includeRunning));
    }
  } else {
    buckets.push(computeAgentTreeUrgentBucket(entry.agentForest, includeRunning));
  }
  for (const childWs of entry.childWorkspaces ?? []) {
    buckets.push(computeWorkspaceEntryUrgentBucket(childWs, includeRunning));
  }
  return buckets.length > 0 ? mostUrgent(...buckets) : "done";
}

function hasWorkspaceEntryRunningDescendant<W extends WorkspaceLike, A extends AgentLike>(
  entry: UnifiedWorkspaceEntry<W, A>,
): boolean {
  if (entry.agents.some((a) => isAgentActiveStatus(a.status))) {
    return true;
  }
  const checkForest = (nodes: readonly AgentTreeNode<A>[]): boolean =>
    nodes.some(
      (n) =>
        countNodeCombinedDescendants(n).running > 0 ||
        (n.delegatedRepoRunningCount ?? 0) > 0 ||
        checkForest(n.children),
    );
  if (entry.isMultiRepo) {
    if (checkForest(entry.unassignedAgentForest)) return true;
    if (entry.repoSessionGroups.some((g) => checkForest(g.agentForest))) return true;
  } else if (checkForest(entry.agentForest)) {
    return true;
  }
  return (entry.childWorkspaces ?? []).some(hasWorkspaceEntryRunningDescendant);
}

/**
 * 按 hostId 解析对应宿主客户端；若尚未连上目标远端 Host 则安全回退到当前 `paseo` 实例。
 * 用于支持多 Host 场景下直接在所属 Host 发起子仓建会话或自由对话打开操作。
 */
function resolveHostClient(
  paseo: PluginPaseoApi,
  currentHostId: string | null,
  targetHostId: string,
): AgentCreateClient {
  if (!currentHostId || targetHostId === currentHostId) {
    return paseo;
  }
  try {
    return getPaseoClient(targetHostId);
  } catch {
    return paseo;
  }
}

// resolveDefaultProviderModel 已抽离至 ./sidebar-model，以便复用统一解析策略与覆盖纯函数单测

/**
 * 行尾紧凑状态/操作切换组件（对齐 Atrium `nested-sidebar.tsx:1433-1444`）：
 * 桌面宽屏仅渲染状态点，hover 时原地替换为紧凑操作条；移动/紧凑端（alwaysShowActions）常显状态点与方案 A 操作条。
 */
export function RowTrailingStatusOrActions({
  hovered,
  alwaysShowActions = false, // 改动原因：MOB001-T03 新增移动/紧凑端常显行尾开关；业务背景：触屏与紧凑抽屉无稳定 pointer hover，需常显方案 A 操作条并与状态点共存；影响范围：RowTrailingStatusOrActions 及 4 组件 5 处调用点
  bucket,
  palette,
  actions,
}: {
  readonly hovered: boolean;
  readonly alwaysShowActions?: boolean; // 仅移动/紧凑端传 true，web+!compact 严格保持 false 零回归
  readonly bucket: Bucket;
  readonly palette: AtriumPalette;
  readonly actions: ReactNode;
}) {
  if (alwaysShowActions) { // 改动原因：MOB001-T03 移动/紧凑端常显状态点与紧凑操作条；业务背景：保证状态点与行尾操作条紧凑共存不遮挡；影响范围：4 组件 5 处行尾渲染
    return (
      <View style={styles.mobileActionStrip}>
        <StatusRing bucket={bucket} palette={palette} />
        {actions}
      </View>
    );
  }
  if (hovered) {
    return (
      <View style={styles.hoverActionStrip}>
        {actions}
        {/* 阻塞等待确认时在操作条旁保留紧急提醒标记，对齐 Atrium 交互语义 */}
        {bucket === "needs_input" ? <StatusRing bucket={bucket} palette={palette} /> : null}
      </View>
    );
  }
  return <StatusRing bucket={bucket} palette={palette} />;
}

// MSG-001 TC-17：React Native Web 的 View/Pressable 默认附带 z-index: 0 堆叠上下文，会锁死子仓箭头与 `+` 负 margin 扩展热区被后续兄弟行遮挡；Web 端显式设 zIndex: auto 且开放 overflow: visible，仅作用于多仓子仓行容器
const WEB_SUB_REPO_ROW_STACK_STYLE: ViewStyle =
  Platform.OS === "web"
    ? ({ overflow: "visible", zIndex: "auto" } as unknown as ViewStyle) // Web 端取消父层堆叠上下文隔离，确保子仓内高优先级触控热区不被相邻行遮挡
    : { overflow: "visible" }; // 原生 RN 仅保持不裁剪溢出，避免透传非法非数值 zIndex

/**
 * 行内小图标操作按钮，阻止事件冒泡以避免触发整行打开跳转。
 */
export function CompactActionIconButton({
  iconName,
  label,
  color,
  disabled = false,
  hitSlop,
  touchBox, // MSG-001 TC-17：可选 Web 真实 DOM 触控盒尺寸，用于负 margin 补偿扩大实际可点击区域而不改变视觉占位；影响范围：CompactActionIconButton
  minTouchSize, // 改动原因：MOB001-T03 新增移动/紧凑端最小盒模型触控尺寸参数（36）；业务背景：确保 Playwright getBoundingClientRect 与 RN dp 均 >=36 且无负 margin 交叠；影响范围：CompactActionIconButton
  palette,
  onPress,
}: {
  readonly iconName: "Plus" | "Archive" | "MoreHorizontal" | "Trash2"; // 改动原因：扩展支持白名单 Trash2 图标供多仓子仓行「移除服务」按钮使用；业务背景：MRS-001 切片 4C；影响范围：CompactActionIconButton
  readonly label: string;
  readonly color?: string;
  readonly disabled?: boolean;
  // 移动端适配：支持按按钮位置定制 hitSlop（独立按钮补足 44x44px，相邻多按钮仅扩展纵向热区避免误触）；影响范围：侧边栏行内图标按钮
  readonly hitSlop?: number | { top?: number; bottom?: number; left?: number; right?: number };
  // MSG-001 TC-17：React Native Web 下 hitSlop 不扩大 DOM button 盒模型，传入 touchBox 时由外层透明盒承接真实触控热区、内层保持 20x20 视觉图标；影响范围：指定独立图标按钮
  readonly touchBox?: { readonly width: number; readonly height: number };
  readonly minTouchSize?: number; // 改动原因：MOB001-T03 移动/紧凑端传 36 保证真实盒模型 >=36x36；影响范围：CompactActionIconButton
  readonly palette: AtriumPalette;
  readonly onPress: (event?: PressableTriggerEventLike) => void; // 透传点击事件以供操作菜单捕获触发按钮 currentTarget
}) {
  // 视觉图标容器固定 20x20，配合仅横向负 margin 维持行尾视觉紧凑，纵向占满本行独立 44px 空间杜绝跨行交叠（P1-2）
  const visualSize = 20;
  // 计算外层真实触控盒超出视觉盒的水平单侧负外边距补偿，未传 touchBox 时为 0
  const touchMarginX = touchBox ? -(touchBox.width - visualSize) / 2 : 0;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }} // 向读屏器及自动化断言暴露真实禁用语义
      disabled={disabled}
      // 默认纵向扩展至 44px 触控高度且横向保持紧凑，避免并排操作图标在移动端热区重叠；影响范围：CompactActionIconButton
      hitSlop={hitSlop ?? { top: 12, bottom: 12, left: 1, right: 1 }}
      onPress={(e) => {
        e.stopPropagation(); // 阻断向父级整行 Pressable 冒泡，防止点行尾操作图标时误触发工作区/会话跳转
        onPress(e as PressableTriggerEventLike); // 透传事件供菜单捕获触发节点，同时保留 handler 内锁期提示兜底
      }}
      style={({ pressed }) =>
        touchBox
          ? {
              width: touchBox.width, // Web 端真实 DOM 可点击宽度（如 44 CSS px），解决 RNW 忽略 hitSlop 问题
              height: touchBox.height, // Web 端真实 DOM 可点击高度（如 44 CSS px），严格落在 44px 子仓行高内
              marginHorizontal: touchMarginX, // 仅保留横向负外边距维持行尾 20px 视觉占宽
              marginVertical: 0, // P1-2：禁止垂直负外边距，彻底消除相邻空仓/折叠仓 `+` 按钮 12px 垂直交叠（保留 >=2px 行间距）
              alignItems: "center", // 将内层 20x20 视觉图标精确居中在触控热区内
              justifyContent: "center", // 垂直居中对齐视觉图标
              zIndex: 2, // 置于行正文之上，防止横向扩展边缘落到同行底行
              opacity: disabled ? 0.45 : 1, // 禁用态沿用原有透明度反馈
            }
          : minTouchSize
            ? {
                minWidth: minTouchSize, // 改动原因：MOB001-T03 保证移动/紧凑端按钮渲染宽度 >=36px/dp；业务背景：真实浏览器 getBoundingClientRect 验收红线；影响范围：移动端行尾操作按钮
                minHeight: minTouchSize, // 改动原因：MOB001-T03 保证移动/紧凑端按钮渲染高度 >=36px/dp；业务背景：真实浏览器 getBoundingClientRect 验收红线；影响范围：移动端行尾操作按钮
                borderRadius: 6, // 保持圆角按压高亮样式
                alignItems: "center", // 水平居中图标
                justifyContent: "center", // 垂直居中图标
                opacity: disabled ? 0.45 : 1, // 保持禁用态透明度反馈
                backgroundColor: pressed ? palette.pressed : "transparent", // 保持按压高亮背景
              }
            : {
                width: visualSize, // 未启用 touchBox/minTouchSize 时维持原 20px 桌面紧凑宽度
                height: visualSize, // 未启用 touchBox/minTouchSize 时维持原 20px 桌面紧凑高度
                borderRadius: 5, // 保持原圆角高亮样式
                alignItems: "center", // 水平居中图标
                justifyContent: "center", // 垂直居中图标
                opacity: disabled ? 0.45 : 1, // 保持原禁用态透明度
                backgroundColor: pressed ? palette.pressed : "transparent", // 保持原按压高亮背景
              }
      }
    >
      {({ pressed }) =>
        touchBox ? (
          // MSG-001 TC-17：内层保持 20x20 圆角按压反馈，避免 44x44 触控盒在点击时视觉放大突变
          <View
            style={{
              width: visualSize, // 视觉高亮严格限制在原 20px 宽度内
              height: visualSize, // 视觉高亮严格限制在原 20px 高度内
              borderRadius: 5, // 沿用原 5px 圆角视觉风格
              alignItems: "center", // 图标水平居中
              justifyContent: "center", // 图标垂直居中
              backgroundColor: pressed ? palette.pressed : "transparent", // 仅内层图标框显示按压背景，外层热区保持透明
            }}
          >
            <Icon name={iconName} size={13} color={color ?? palette.muted} />
          </View>
        ) : (
          <Icon name={iconName} size={13} color={color ?? palette.muted} />
        )
      }
    </Pressable>
  );
}

export function SubAgentBranch<A extends SidebarAgentItem>({
  node,
  depth,
  continues,
  last,
  parentWorktreeKey,
  multiRepos,
  hideRepoBadge, // MSG-001：位于子仓分组下方时隐藏冗余 `[alias]` 标签并递归透传（CONTRACT-MSG001-05）
  crossSourceBadge, // MRH-001：D3 跨区子会话来源徽标
  rowIdentity,
  isCrossMounted = false,
  selectedAgentRow,
  onSelectAgentRow,
  searchLocked = false,
  expandedParentAgents,
  collapsedParentAgents,
  expandedParentWorkspaces,
  collapsedParentWorkspaces,
  tempExpandedParentKeys, // MSG-001：搜索命中祖先路径时的渲染期临时展开键集合，绝不回写 ui-store
  hasSearchQuery = false,
  tempExpandedWorkspaceKeys,
  tempExpandedRepoKeys,
  collapsedMultiRepos,
  focusedRepoByWorkspace,
  activeWorkspaceKey,
  activeAgentKey,
  creatingRepoKey,
  mobileOrCompact = false, // 改动原因：MOB001-T03 透传移动/紧凑端标志；业务背景：决定行尾走方案 A 常显 ··· 打开菜单或桌面 hover 直归档；影响范围：SubAgentBranch
  compactLayout = false,
  themeColors,
  palette,
  onOpenWorkspace,
  onOpenExternalBadgePanel,
  onOpenAgent,
  onArchiveAgent,
  onCreateWorkspaceSession,
  onCreateWorkspaceRootSession,
  onCreateRepoSession,
  onOpenActionMenu,
  onOpenAgentActionMenu, // 改动原因：MOB001-T03 接收子会话 ··· 打开操作菜单回调；业务背景：杜绝移动端一点即无确认归档；影响范围：SubAgentBranch
}: {
  readonly node: AgentTreeNode<A>;
  readonly depth: number;
  readonly continues: readonly boolean[];
  readonly last: boolean;
  readonly parentWorktreeKey: string;
  readonly multiRepos?: readonly RepoBinding[];
  readonly hideRepoBadge?: boolean; // 可选隐藏子仓徽标，默认 false 保持单仓/聚合区旧调用兼容
  readonly crossSourceBadge?: WorkspaceSourceBadge | null;
  readonly rowIdentity?: string;
  readonly isCrossMounted?: boolean;
  readonly selectedAgentRow?: SelectedAgentRowInfo | null;
  readonly onSelectAgentRow?: (agentKey: string, rowIdentity: string) => void;
  readonly searchLocked?: boolean;
  readonly expandedParentAgents: Readonly<Record<string, true>>;
  readonly collapsedParentAgents?: Readonly<Record<string, true>>;
  readonly expandedParentWorkspaces?: Readonly<Record<string, true>>;
  readonly collapsedParentWorkspaces?: Readonly<Record<string, true>>;
  readonly tempExpandedParentKeys?: ReadonlySet<string>; // 可选搜索临时展开父键集合，影响渲染期展开与递归透传
  readonly hasSearchQuery?: boolean;
  readonly tempExpandedWorkspaceKeys?: ReadonlySet<string>;
  readonly tempExpandedRepoKeys?: ReadonlySet<string>;
  readonly collapsedMultiRepos?: Readonly<Record<string, true>>;
  readonly focusedRepoByWorkspace?: Readonly<Record<string, string>>;
  readonly activeWorkspaceKey?: string | null;
  readonly activeAgentKey: string | null;
  readonly creatingRepoKey?: string | null;
  readonly mobileOrCompact?: boolean; // 改动原因：MOB001-T03 声明移动/紧凑端可选标记；影响范围：SubAgentBranch
  readonly compactLayout?: boolean;
  readonly themeColors?: PluginTheme["colors"];
  readonly palette: AtriumPalette;
  readonly onOpenWorkspace?: (ref: WorkspaceRef) => void;
  readonly onOpenExternalBadgePanel?: (workspace: SidebarWorkspaceItem, badge: ExternalWorkspaceBadge) => void;
  readonly onOpenAgent: (ref: AgentRef) => void;
  readonly onArchiveAgent: (agent: A) => void;
  readonly onCreateWorkspaceSession?: (workspace: SidebarWorkspaceItem, meta: MultiRepoMeta | null) => void;
  readonly onCreateWorkspaceRootSession?: (workspace: SidebarWorkspaceItem, meta: MultiRepoMeta) => void;
  readonly onCreateRepoSession?: (workspace: SidebarWorkspaceItem, repo: RepoBinding) => void;
  readonly onOpenActionMenu?: (target: WorkspaceActionTarget, event?: PressableTriggerEventLike) => void;
  readonly onOpenAgentActionMenu?: (agent: A, event?: PressableTriggerEventLike) => void; // 改动原因：MOB001-T03/P2-1 声明打开子会话操作菜单回调并透传触发事件；影响范围：SubAgentBranch
}) {
  const [hovered, setHovered] = useState(false);
  const { agent, children } = node;
  const effectiveRowIdentity = rowIdentity ?? node.key;
  const derivedWorkspaces = node.derivedWorkspaces ?? [];
  const crossWorkspaceChildren = node.crossWorkspaceChildren ?? [];
  const hasExpandable =
    children.length > 0 || derivedWorkspaces.length > 0 || crossWorkspaceChildren.length > 0;
  const { total: combinedTotal, running: combinedRunning } = countNodeCombinedDescendants(node);
  const delegatedRepoTotal = node.delegatedRepoDescendantCount ?? 0;
  const delegatedRepoRunning = node.delegatedRepoRunningCount ?? 0;
  const expanded = isSidebarNodeExpanded({
    key: node.key,
    hasRunningDescendant: combinedRunning > 0 || delegatedRepoRunning > 0,
    explicitExpandedMap: expandedParentAgents,
    explicitCollapsedMap: collapsedParentAgents ?? {},
    tempExpandedKeys: tempExpandedParentKeys,
  });
  const active = isAgentRowActive({
    nodeKey: node.key,
    rowIdentity: effectiveRowIdentity,
    isCrossMounted,
    activeAgentKey,
    selectedAgentRow,
  });
  const repoAlias = !hideRepoBadge && multiRepos ? matchAgentRepoAlias(agent, multiRepos) : null;
  const caption = formatSubSessionCaption({
    total: combinedTotal,
    running: combinedRunning,
    expanded,
    delegatedRepoTotal,
    delegatedRepoRunning,
  });
  const captionColor =
    combinedRunning > 0 || delegatedRepoRunning > 0 ? palette.running : palette.muted;
  const urgentBelow = !expanded
    ? mostUrgent(
        computeAgentTreeUrgentBucket(children, true),
        ...derivedWorkspaces.map((d) =>
          computeWorkspaceEntryUrgentBucket(
            d.entry as unknown as UnifiedWorkspaceEntry<SidebarWorkspaceItem, SidebarAgentItem>,
            true,
          ),
        ),
        ...crossWorkspaceChildren.map((c) => computeAgentTreeUrgentBucket([c.node], true)),
      )
    : "done";
  const bucket = mostUrgent(agentBucket(agent), urgentBelow);
  const childContinues = useMemo(() => [...continues, !last], [continues, last]);
  const sameWorktreeAsParent =
    Boolean(agent.cwd) && Boolean(parentWorktreeKey) && agent.cwd === parentWorktreeKey;
  const totalExpandableChildren =
    children.length + derivedWorkspaces.length + crossWorkspaceChildren.length;

  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`打开子会话 ${agent.title ?? agent.provider}`}
        onPress={() => {
          onSelectAgentRow?.(node.key, effectiveRowIdentity);
          onOpenAgent(agent.ref);
        }}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        style={({ pressed }) => ({
          minHeight: ROW.minHeight,
          paddingVertical: ROW.paddingVertical,
          paddingLeft: slotX(depth),
          paddingRight: 10,
          borderRadius: 8,
          marginBottom: ROW.gap,
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          backgroundColor: active
            ? palette.selected
            : pressed
              ? palette.pressed
              : hovered
                ? palette.hover
                : "transparent",
        })}
      >
        <TreeConnectors continues={continues} last={last} color={palette.guide} />
        {/* 统一「先图标再箭头」：用紧凑容器包裹主图标与可选折叠箭头，保证同级 ProviderMark 严格对齐 slotX(depth) 且连接线直落图标下方；影响范围：SubAgentBranch 行首布局 */}
        <View style={styles.leadingIconCluster}>
          {/* 主图标固定排在最前，消除条件渲染箭头导致同级图标右移 24px 的父子层级误导 */}
          <ProviderMark provider={agent.provider} palette={palette} />
          {hasExpandable ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={expanded ? "折叠下级会话" : "展开下级会话"}
              accessibilityState={{ expanded, disabled: hasSearchQuery }}
              disabled={hasSearchQuery}
              // 箭头移至图标右侧后收缩左侧热区（left: 4）避免吞噬左侧 ProviderMark 点击，保留 44px 纵向触控热区与右侧 8px 间隙热区；影响范围：子会话折叠按钮
              hitSlop={{ top: 12, bottom: 12, left: 4, right: 8 }}
              onPress={(e) => {
                e.stopPropagation();
                if (hasSearchQuery) return;
                toggleParentAgent(node.key, expanded);
              }}
              style={{
                width: 16,
                height: TITLE_LINE,
                alignItems: "center",
                justifyContent: "center",
                opacity: hasSearchQuery ? 0.45 : 1,
              }}
            >
              <Icon
                name={expanded ? "ChevronDown" : "ChevronRight"}
                size={14}
                color={palette.muted}
              />
            </Pressable>
          ) : null}
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: ROW.lineGap }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text
              numberOfLines={1}
              style={{
                flex: 1,
                minWidth: 0,
                color: palette.foreground,
                fontSize: 13,
                lineHeight: TITLE_LINE,
                opacity: active ? 1 : 0.88,
              }}
            >
              {agent.title?.trim() || agent.provider}
            </Text>
            {crossSourceBadge ? (
              <View
                style={{
                  borderRadius: 4,
                  borderWidth: 1,
                  borderColor: palette.guide,
                  backgroundColor: palette.hover,
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                }}
              >
                <Text numberOfLines={1} style={{ fontSize: 11, color: palette.accent }}>
                  [{crossSourceBadge.label}]
                </Text>
              </View>
            ) : repoAlias ? (
              <View
                style={{
                  borderRadius: 4,
                  borderWidth: 1,
                  borderColor: palette.guide,
                  backgroundColor: palette.hover,
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                }}
              >
                <Text numberOfLines={1} style={{ fontSize: 11, color: palette.accent }}>
                  [{repoAlias}]
                </Text>
              </View>
            ) : (
              <Icon
                name={sameWorktreeAsParent ? "GitBranch" : "FolderGit2"}
                size={12}
                color={
                  sameWorktreeAsParent
                    ? palette.muted
                    : worktreeColor(agent.cwd || agent.id, palette)
                }
              />
            )}
            {/* 行尾状态与操作条：桌面端 hover 原地切换归档，移动/紧凑端常显方案 A ··· 打开含「归档会话」的操作菜单 */}
            <RowTrailingStatusOrActions
              hovered={hovered}
              alwaysShowActions={mobileOrCompact} // 改动原因：MOB001-T03 移动/紧凑端无需 hover 即常显状态点与 ···；影响范围：SubAgentBranch
              bucket={bucket}
              palette={palette}
              actions={
                mobileOrCompact ? ( // 改动原因：MOB001-T03 移动端禁止一点直接归档子会话，统一收拢至 ··· 操作菜单；业务背景：防止误触直接归档；影响范围：SubAgentBranch
                  <CompactActionIconButton
                    iconName="MoreHorizontal"
                    label={`子会话 ${agent.title?.trim() || agent.provider} 操作菜单`} // 清晰中文无障碍名
                    minTouchSize={36} // 满足 >=36px/dp 触控热区
                    palette={palette}
                    onPress={(e) => onOpenAgentActionMenu?.(agent, e)} // 打开子会话操作菜单并透传触发节点供焦点回落
                  />
                ) : (
                  <CompactActionIconButton
                    iconName="Archive"
                    label={`归档会话 ${agent.title ?? agent.provider}`}
                    palette={palette}
                    onPress={() => onArchiveAgent(agent)}
                  />
                )
              }
            />
          </View>
          {/* MSG-001：仅当存在本地直属后代时副文案才包在可折叠 Pressable 中；仅存在归位子仓后代时渲染纯信息 Text（TC-MSG001-14） */}
          {caption ? (
            hasExpandable ? ( // 有本地子节点可展开/折叠时保持可点击切换行为
              <Pressable
                hitSlop={8}
                disabled={hasSearchQuery}
                accessibilityState={{ disabled: hasSearchQuery }}
                onPress={(e) => {
                  e.stopPropagation();
                  if (hasSearchQuery) return;
                  toggleParentAgent(node.key, expanded);
                }}
                style={{ opacity: hasSearchQuery ? 0.6 : 1 }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 12,
                    color: captionColor, // 覆盖本地运行态与子仓归位运行态配色
                  }}
                >
                  {caption}
                </Text>
              </Pressable>
            ) : ( // 无本地子节点但存在归位子仓后代时仅展示纯文本，避免无作用的折叠点击
              <Text
                numberOfLines={1} // 单行截断避免撑高侧边栏会话行
                style={{
                  fontSize: 12, // 与可折叠副文案保持一致字号
                  color: captionColor, // 归位运行态使用 palette.running，空闲态使用 palette.muted
                }}
              >
                {caption}
              </Text>
            )
          ) : null}
        </View>
      </Pressable>

      {expanded ? (
        <>
          {children.map((child, index) => (
            <SubAgentBranch
              key={child.key}
              node={child}
              depth={depth + 1}
              continues={childContinues}
              last={index === totalExpandableChildren - 1}
              parentWorktreeKey={agent.cwd}
              multiRepos={multiRepos}
              hideRepoBadge={hideRepoBadge}
              rowIdentity={isCrossMounted ? `${effectiveRowIdentity}:${child.key}` : child.key}
              isCrossMounted={isCrossMounted}
              selectedAgentRow={selectedAgentRow}
              onSelectAgentRow={onSelectAgentRow}
              searchLocked={searchLocked}
              expandedParentAgents={expandedParentAgents}
              collapsedParentAgents={collapsedParentAgents}
              expandedParentWorkspaces={expandedParentWorkspaces}
              collapsedParentWorkspaces={collapsedParentWorkspaces}
              tempExpandedParentKeys={tempExpandedParentKeys}
              hasSearchQuery={hasSearchQuery}
              tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
              tempExpandedRepoKeys={tempExpandedRepoKeys}
              collapsedMultiRepos={collapsedMultiRepos}
              focusedRepoByWorkspace={focusedRepoByWorkspace}
              activeWorkspaceKey={activeWorkspaceKey}
              activeAgentKey={activeAgentKey}
              creatingRepoKey={creatingRepoKey}
              mobileOrCompact={mobileOrCompact} // 改动原因：MOB001-T03 将移动/紧凑端标志递归透传至深层子会话；影响范围：SubAgentBranch
              compactLayout={compactLayout}
              themeColors={themeColors}
              palette={palette}
              onOpenWorkspace={onOpenWorkspace}
              onOpenExternalBadgePanel={onOpenExternalBadgePanel}
              onOpenAgent={onOpenAgent}
              onArchiveAgent={onArchiveAgent}
              onCreateWorkspaceSession={onCreateWorkspaceSession}
              onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
              onCreateRepoSession={onCreateRepoSession}
              onOpenActionMenu={onOpenActionMenu}
              onOpenAgentActionMenu={onOpenAgentActionMenu} // 改动原因：MOB001-T03 递归透传打开子会话操作菜单回调；影响范围：SubAgentBranch
            />
          ))}
          {derivedWorkspaces.map((derived, index) => (
            <DerivedWorkspaceBranch
              key={`derived:${node.key}:${derived.entry.scopedKey}`}
              attachment={derived as unknown as DerivedWorkspaceAttachment<SidebarWorkspaceItem, SidebarAgentItem>}
              depth={depth + 1}
              continues={childContinues}
              last={children.length + index === totalExpandableChildren - 1}
              selectedAgentRow={selectedAgentRow}
              onSelectAgentRow={onSelectAgentRow}
              searchLocked={searchLocked}
              expandedParentAgents={expandedParentAgents}
              collapsedParentAgents={collapsedParentAgents ?? {}}
              expandedParentWorkspaces={expandedParentWorkspaces ?? {}}
              collapsedParentWorkspaces={collapsedParentWorkspaces ?? {}}
              tempExpandedParentKeys={tempExpandedParentKeys}
              tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
              tempExpandedRepoKeys={tempExpandedRepoKeys}
              collapsedMultiRepos={collapsedMultiRepos}
              focusedRepoByWorkspace={focusedRepoByWorkspace}
              activeWorkspaceKey={activeWorkspaceKey ?? null}
              activeAgentKey={activeAgentKey}
              creatingRepoKey={creatingRepoKey ?? null}
              mobileOrCompact={mobileOrCompact}
              compactLayout={compactLayout}
              themeColors={themeColors}
              palette={palette}
              onOpenWorkspace={onOpenWorkspace}
              onOpenExternalBadgePanel={onOpenExternalBadgePanel}
              onOpenAgent={onOpenAgent as (ref: AgentRef) => void}
              onArchiveAgent={onArchiveAgent as (agent: SidebarAgentItem) => void}
              onCreateWorkspaceSession={onCreateWorkspaceSession}
              onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
              onCreateRepoSession={onCreateRepoSession}
              onOpenActionMenu={onOpenActionMenu}
              onOpenAgentActionMenu={onOpenAgentActionMenu as ((agent: SidebarAgentItem, event?: PressableTriggerEventLike) => void) | undefined}
            />
          ))}
          {crossWorkspaceChildren.map((cross, index) => (
            <SubAgentBranch
              key={cross.mountKey}
              hasSearchQuery={hasSearchQuery}
              node={cross.node}
              depth={depth + 1}
              continues={childContinues}
              last={children.length + derivedWorkspaces.length + index === totalExpandableChildren - 1}
              parentWorktreeKey={cross.sourceWorkspace.directory}
              crossSourceBadge={cross.sourceBadge}
              rowIdentity={cross.mountKey}
              isCrossMounted={true}
              selectedAgentRow={selectedAgentRow}
              onSelectAgentRow={onSelectAgentRow}
              searchLocked={searchLocked}
              expandedParentAgents={expandedParentAgents}
              collapsedParentAgents={collapsedParentAgents}
              expandedParentWorkspaces={expandedParentWorkspaces}
              collapsedParentWorkspaces={collapsedParentWorkspaces}
              tempExpandedParentKeys={tempExpandedParentKeys}
              tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
              tempExpandedRepoKeys={tempExpandedRepoKeys}
              collapsedMultiRepos={collapsedMultiRepos}
              focusedRepoByWorkspace={focusedRepoByWorkspace}
              activeWorkspaceKey={activeWorkspaceKey}
              activeAgentKey={activeAgentKey}
              creatingRepoKey={creatingRepoKey}
              mobileOrCompact={mobileOrCompact}
              compactLayout={compactLayout}
              themeColors={themeColors}
              palette={palette}
              onOpenWorkspace={onOpenWorkspace}
              onOpenExternalBadgePanel={onOpenExternalBadgePanel}
              onOpenAgent={onOpenAgent}
              onArchiveAgent={onArchiveAgent}
              onCreateWorkspaceSession={onCreateWorkspaceSession}
              onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
              onCreateRepoSession={onCreateRepoSession}
              onOpenActionMenu={onOpenActionMenu}
              onOpenAgentActionMenu={onOpenAgentActionMenu}
            />
          ))}
        </>
      ) : null}
    </View>
  );
}

/**
 * MRH-001 方案 C1：D1 派生工作区紧凑双行子节点（ProviderMark + 标题 + 可选跨仓徽标 + DiffStat + 悬停完整操作 + WorktreeBadge）。
 */
function DerivedWorkspaceBranch({
  attachment,
  depth,
  continues,
  last,
  selectedAgentRow,
  onSelectAgentRow,
  searchLocked = false,
  expandedParentAgents,
  collapsedParentAgents,
  expandedParentWorkspaces,
  collapsedParentWorkspaces,
  tempExpandedParentKeys,
  tempExpandedWorkspaceKeys,
  tempExpandedRepoKeys,
  collapsedMultiRepos,
  focusedRepoByWorkspace,
  activeWorkspaceKey,
  activeAgentKey,
  creatingRepoKey,
  createLocked = false,
  mobileOrCompact = false,
  compactLayout = false,
  themeColors,
  palette,
  onOpenWorkspace,
  onOpenExternalBadgePanel,
  onOpenAgent,
  onArchiveAgent,
  onCreateWorkspaceSession,
  onCreateWorkspaceRootSession,
  onCreateRepoSession,
  onOpenActionMenu,
  onOpenAgentActionMenu,
}: {
  readonly attachment: DerivedWorkspaceAttachment<SidebarWorkspaceItem, SidebarAgentItem>;
  readonly depth: number;
  readonly continues: readonly boolean[];
  readonly last: boolean;
  readonly selectedAgentRow?: SelectedAgentRowInfo | null;
  readonly onSelectAgentRow?: (agentKey: string, rowIdentity: string) => void;
  readonly searchLocked?: boolean;
  readonly expandedParentAgents: Readonly<Record<string, true>>;
  readonly collapsedParentAgents: Readonly<Record<string, true>>;
  readonly expandedParentWorkspaces: Readonly<Record<string, true>>;
  readonly collapsedParentWorkspaces: Readonly<Record<string, true>>;
  readonly tempExpandedParentKeys?: ReadonlySet<string>;
  readonly tempExpandedWorkspaceKeys?: ReadonlySet<string>;
  readonly tempExpandedRepoKeys?: ReadonlySet<string>;
  readonly collapsedMultiRepos?: Readonly<Record<string, true>>;
  readonly focusedRepoByWorkspace?: Readonly<Record<string, string>>;
  readonly activeWorkspaceKey: string | null;
  readonly activeAgentKey: string | null;
  readonly creatingRepoKey: string | null;
  readonly createLocked?: boolean;
  readonly mobileOrCompact?: boolean;
  readonly compactLayout?: boolean;
  readonly themeColors?: PluginTheme["colors"];
  readonly palette: AtriumPalette;
  readonly onOpenWorkspace?: (ref: WorkspaceRef) => void;
  readonly onOpenExternalBadgePanel?: (workspace: SidebarWorkspaceItem, badge: ExternalWorkspaceBadge) => void;
  readonly onOpenAgent: (ref: AgentRef) => void;
  readonly onArchiveAgent: (agent: SidebarAgentItem) => void;
  readonly onCreateWorkspaceSession?: (workspace: SidebarWorkspaceItem, meta: MultiRepoMeta | null) => void;
  readonly onCreateWorkspaceRootSession?: (workspace: SidebarWorkspaceItem, meta: MultiRepoMeta) => void;
  readonly onCreateRepoSession?: (workspace: SidebarWorkspaceItem, repo: RepoBinding) => void;
  readonly onOpenActionMenu?: (target: WorkspaceActionTarget, event?: PressableTriggerEventLike) => void;
  readonly onOpenAgentActionMenu?: (agent: SidebarAgentItem, event?: PressableTriggerEventLike) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const { entry, rootAgent, sourceBadge } = attachment;
  const ws = entry.workspace;
  const wsKey = entry.scopedKey;
  const rootNode = entry.agentForest[0];
  const rootNodeKey = rootNode?.key ?? toHostScopedKey(rootAgent.hostId, rootAgent.id);
  const children = rootNode?.children ?? [];
  const subDerived = rootNode?.derivedWorkspaces ?? [];
  const subCross = rootNode?.crossWorkspaceChildren ?? [];
  const childWorkspaces = entry.childWorkspaces ?? [];
  const hasExpandable =
    children.length > 0 || subDerived.length > 0 || subCross.length > 0 || childWorkspaces.length > 0;
  const { total: combinedTotal, running: combinedRunning } = rootNode
    ? countNodeCombinedDescendants(rootNode)
    : { total: 0, running: 0 };
  const hasChildWsRunning = childWorkspaces.some(hasWorkspaceEntryRunningDescendant);
  const expanded = isSidebarNodeExpanded({
    key: rootNodeKey,
    hasRunningDescendant: combinedRunning > 0 || hasChildWsRunning,
    explicitExpandedMap: expandedParentAgents,
    explicitCollapsedMap: collapsedParentAgents,
    tempExpandedKeys: tempExpandedParentKeys,
  });
  const active =
    isAgentRowActive({
      nodeKey: rootNodeKey,
      rowIdentity: rootNodeKey,
      isCrossMounted: false,
      activeAgentKey,
      selectedAgentRow,
    }) ||
    (activeWorkspaceKey === wsKey && !activeAgentKey);
  const isLinkedWorktree = ws.kind === "worktree";
  const worktreeName = isLinkedWorktree ? ws.name || basenameOfPath(ws.directory) : null;
  const resolvedBranch = resolveSingleWorkspaceBranch(ws, entry.meta);
  const branchLabel = resolveSingleWorkspaceBranchLabel(ws, entry.meta);
  const colorKey = ws.directory || wsKey;
  const title = ws.title?.trim() || rootAgent.title?.trim() || ws.name;
  const capabilities = resolveWorkspaceCapabilities(entry);
  const singleMetaRepo = entry.meta?.repos[0] ?? null;
  const singleCreatingKey = singleMetaRepo ? `${wsKey}:${singleMetaRepo.id}` : wsKey;
  const creatingSession = creatingRepoKey === singleCreatingKey;
  const urgentBelow = !expanded ? computeWorkspaceEntryUrgentBucket(entry, true) : "done";
  const bucket = mostUrgent(workspaceBucket(ws.indicator), agentBucket(rootAgent), urgentBelow);
  const caption = hasExpandable
    ? formatSubSessionCaption({
        total: combinedTotal + childWorkspaces.length,
        running: combinedRunning + (hasChildWsRunning ? 1 : 0),
        expanded,
      })
    : null;
  const childContinues = useMemo(() => [...continues, !last], [continues, last]);
  const totalExpandedItems =
    children.length + subDerived.length + subCross.length + childWorkspaces.length;

  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`打开派生工作区 ${title}`}
        onPress={() => {
          onSelectAgentRow?.(rootNodeKey, rootNodeKey);
          onOpenAgent(rootAgent.ref);
        }}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        style={({ pressed }) => ({
          minHeight: ROW.minHeight,
          paddingVertical: ROW.paddingVertical,
          paddingLeft: slotX(depth),
          paddingRight: 8,
          borderRadius: 8,
          marginBottom: ROW.gap,
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          backgroundColor: active
            ? palette.selected
            : pressed
              ? palette.pressed
              : hovered
                ? palette.hover
                : "transparent",
        })}
      >
        <TreeConnectors continues={continues} last={last} color={palette.guide} />
        {isLinkedWorktree ? <WorktreeBar colorKey={colorKey} dark={palette.dark} /> : null}
        <View style={styles.leadingIconCluster}>
          <ProviderMark provider={rootAgent.provider} palette={palette} />
          {hasExpandable ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={expanded ? "折叠下级会话" : "展开下级会话"}
              disabled={searchLocked}
              accessibilityState={{ disabled: searchLocked }}
              hitSlop={{ top: 12, bottom: 12, left: 4, right: 8 }}
              onPress={(e) => {
                e.stopPropagation();
                if (searchLocked || tempExpandedParentKeys?.has(rootNodeKey)) return;
                toggleParentAgent(rootNodeKey, expanded);
              }}
              style={{
                width: 16,
                height: TITLE_LINE,
                alignItems: "center",
                justifyContent: "center",
                opacity: searchLocked ? 0.45 : 1,
              }}
            >
              <Icon
                name={expanded ? "ChevronDown" : "ChevronRight"}
                size={14}
                color={palette.muted}
              />
            </Pressable>
          ) : null}
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: ROW.lineGap }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text
              numberOfLines={1}
              style={{
                flex: 1,
                minWidth: 0,
                color: palette.foreground,
                fontSize: 13,
                lineHeight: TITLE_LINE,
                opacity: active ? 1 : 0.9,
              }}
            >
              {title}
            </Text>
            {sourceBadge?.isCrossRepo ? (
              <View
                style={{
                  borderRadius: 4,
                  borderWidth: 1,
                  borderColor: palette.guide,
                  backgroundColor: palette.hover,
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                }}
              >
                <Text numberOfLines={1} style={{ fontSize: 11, color: palette.accent }}>
                  [{sourceBadge.label}]
                </Text>
              </View>
            ) : null}
            <DiffStat
              additions={ws.diffStat?.additions}
              deletions={ws.diffStat?.deletions}
              palette={palette}
            />
            <RowTrailingStatusOrActions
              hovered={hovered}
              alwaysShowActions={mobileOrCompact}
              bucket={bucket}
              palette={palette}
              actions={
                <>
                  {onCreateWorkspaceSession ? (
                    <CompactActionIconButton
                      iconName="Plus"
                      label={`在 ${title} 新建会话`}
                      disabled={creatingSession || createLocked}
                      minTouchSize={mobileOrCompact ? 36 : undefined}
                      palette={palette}
                      onPress={() => onCreateWorkspaceSession(ws, entry.meta)}
                    />
                  ) : null}
                  {!mobileOrCompact ? (
                    <CompactActionIconButton
                      iconName="Archive"
                      label={`归档会话 ${rootAgent.title?.trim() || rootAgent.provider}`}
                      palette={palette}
                      onPress={() => onArchiveAgent(rootAgent)}
                    />
                  ) : null}
                  {onOpenActionMenu ? (
                    <CompactActionIconButton
                      iconName="MoreHorizontal"
                      label={
                        capabilities.showAggregateMenu && entry.meta
                          ? `聚合工作区 ${title} 操作菜单`
                          : `单仓工作区 ${title} 操作菜单`
                      }
                      minTouchSize={mobileOrCompact ? 36 : undefined}
                      palette={palette}
                      onPress={(e) => onOpenActionMenu({ workspace: ws, meta: entry.meta, singleRootAgent: rootAgent }, e)}
                    />
                  ) : null}
                </>
              }
            />
          </View>
          {resolvedBranch || isLinkedWorktree ? (
            <WorktreeBadge
              branch={branchLabel}
              worktreeName={worktreeName}
              colorKey={colorKey}
              tone={isLinkedWorktree ? "linked" : "quiet"}
              palette={palette}
            />
          ) : null}
          <ExternalBadgeRow
            badges={entry.externalBadges ?? ws.externalBadges}
            themeColors={themeColors}
            palette={palette}
            compact={compactLayout}
            workspaceId={ws.id}
            onPressBadge={
              onOpenExternalBadgePanel
                ? (badge) => onOpenExternalBadgePanel(ws, badge)
                : undefined
            }
          />
          <CwdConflictBadge
            conflict={entry.cwdConflict}
            workspaceId={ws.id}
            themeColors={themeColors}
            palette={palette}
            compact={compactLayout}
          />
          {caption ? (
            <Pressable
              hitSlop={8}
              disabled={searchLocked}
              accessibilityState={{ disabled: searchLocked }}
              onPress={(e) => {
                e.stopPropagation();
                if (searchLocked || tempExpandedParentKeys?.has(rootNodeKey)) return;
                toggleParentAgent(rootNodeKey, expanded);
              }}
              style={{ opacity: searchLocked ? 0.6 : 1 }}
            >
              <Text
                numberOfLines={1}
                style={{
                  fontSize: 12,
                  color: combinedRunning > 0 || hasChildWsRunning ? palette.running : palette.muted,
                }}
              >
                {caption}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </Pressable>

      {expanded ? (
        <>
          {children.map((child, index) => (
            <SubAgentBranch
              key={child.key}
              node={child}
              depth={depth + 1}
              continues={childContinues}
              last={index === totalExpandedItems - 1}
              parentWorktreeKey={rootAgent.cwd || ws.directory}
              selectedAgentRow={selectedAgentRow}
              onSelectAgentRow={onSelectAgentRow}
              searchLocked={searchLocked}
              expandedParentAgents={expandedParentAgents}
              collapsedParentAgents={collapsedParentAgents}
              expandedParentWorkspaces={expandedParentWorkspaces}
              collapsedParentWorkspaces={collapsedParentWorkspaces}
              tempExpandedParentKeys={tempExpandedParentKeys}
              tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
              tempExpandedRepoKeys={tempExpandedRepoKeys}
              collapsedMultiRepos={collapsedMultiRepos}
              focusedRepoByWorkspace={focusedRepoByWorkspace}
              activeWorkspaceKey={activeWorkspaceKey}
              activeAgentKey={activeAgentKey}
              creatingRepoKey={creatingRepoKey}
              mobileOrCompact={mobileOrCompact}
              compactLayout={compactLayout}
              themeColors={themeColors}
              palette={palette}
              onOpenWorkspace={onOpenWorkspace}
              onOpenExternalBadgePanel={onOpenExternalBadgePanel}
              onOpenAgent={onOpenAgent}
              onArchiveAgent={onArchiveAgent}
              onCreateWorkspaceSession={onCreateWorkspaceSession}
              onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
              onCreateRepoSession={onCreateRepoSession}
              onOpenActionMenu={onOpenActionMenu}
              onOpenAgentActionMenu={onOpenAgentActionMenu}
            />
          ))}
          {subDerived.map((sub, index) => (
            <DerivedWorkspaceBranch
              key={`derived:${rootNodeKey}:${sub.entry.scopedKey}`}
              attachment={sub as DerivedWorkspaceAttachment<SidebarWorkspaceItem, SidebarAgentItem>}
              depth={depth + 1}
              continues={childContinues}
              last={children.length + index === totalExpandedItems - 1}
              selectedAgentRow={selectedAgentRow}
              onSelectAgentRow={onSelectAgentRow}
              searchLocked={searchLocked}
              expandedParentAgents={expandedParentAgents}
              collapsedParentAgents={collapsedParentAgents}
              expandedParentWorkspaces={expandedParentWorkspaces}
              collapsedParentWorkspaces={collapsedParentWorkspaces}
              tempExpandedParentKeys={tempExpandedParentKeys}
              tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
              tempExpandedRepoKeys={tempExpandedRepoKeys}
              collapsedMultiRepos={collapsedMultiRepos}
              focusedRepoByWorkspace={focusedRepoByWorkspace}
              activeWorkspaceKey={activeWorkspaceKey}
              activeAgentKey={activeAgentKey}
              creatingRepoKey={creatingRepoKey}
              createLocked={createLocked}
              mobileOrCompact={mobileOrCompact}
              compactLayout={compactLayout}
              themeColors={themeColors}
              palette={palette}
              onOpenWorkspace={onOpenWorkspace}
              onOpenExternalBadgePanel={onOpenExternalBadgePanel}
              onOpenAgent={onOpenAgent}
              onArchiveAgent={onArchiveAgent}
              onCreateWorkspaceSession={onCreateWorkspaceSession}
              onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
              onCreateRepoSession={onCreateRepoSession}
              onOpenActionMenu={onOpenActionMenu}
              onOpenAgentActionMenu={onOpenAgentActionMenu}
            />
          ))}
          {subCross.map((cross, index) => (
            <SubAgentBranch
              key={cross.mountKey}
              hasSearchQuery={searchLocked}
              node={cross.node}
              depth={depth + 1}
              continues={childContinues}
              last={children.length + subDerived.length + index === totalExpandedItems - 1}
              parentWorktreeKey={cross.sourceWorkspace.directory}
              crossSourceBadge={cross.sourceBadge}
              rowIdentity={cross.mountKey}
              isCrossMounted={true}
              selectedAgentRow={selectedAgentRow}
              onSelectAgentRow={onSelectAgentRow}
              searchLocked={searchLocked}
              expandedParentAgents={expandedParentAgents}
              collapsedParentAgents={collapsedParentAgents}
              expandedParentWorkspaces={expandedParentWorkspaces}
              collapsedParentWorkspaces={collapsedParentWorkspaces}
              tempExpandedParentKeys={tempExpandedParentKeys}
              tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
              tempExpandedRepoKeys={tempExpandedRepoKeys}
              collapsedMultiRepos={collapsedMultiRepos}
              focusedRepoByWorkspace={focusedRepoByWorkspace}
              activeWorkspaceKey={activeWorkspaceKey}
              activeAgentKey={activeAgentKey}
              creatingRepoKey={creatingRepoKey}
              mobileOrCompact={mobileOrCompact}
              compactLayout={compactLayout}
              themeColors={themeColors}
              palette={palette}
              onOpenWorkspace={onOpenWorkspace}
              onOpenExternalBadgePanel={onOpenExternalBadgePanel}
              onOpenAgent={onOpenAgent}
              onArchiveAgent={onArchiveAgent}
              onCreateWorkspaceSession={onCreateWorkspaceSession}
              onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
              onCreateRepoSession={onCreateRepoSession}
              onOpenActionMenu={onOpenActionMenu}
              onOpenAgentActionMenu={onOpenAgentActionMenu}
            />
          ))}
          {childWorkspaces.map((childWs, index) => (
            <NestedChildWorkspaceBranch
              key={childWs.scopedKey}
              entry={childWs}
              depth={depth + 1}
              continues={childContinues}
              last={children.length + subDerived.length + subCross.length + index === totalExpandedItems - 1}
              selectedAgentRow={selectedAgentRow}
              onSelectAgentRow={onSelectAgentRow}
              searchLocked={searchLocked}
              expandedParentAgents={expandedParentAgents}
              collapsedParentAgents={collapsedParentAgents}
              expandedParentWorkspaces={expandedParentWorkspaces}
              collapsedParentWorkspaces={collapsedParentWorkspaces}
              tempExpandedParentKeys={tempExpandedParentKeys}
              tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
              tempExpandedRepoKeys={tempExpandedRepoKeys}
              collapsedMultiRepos={collapsedMultiRepos}
              focusedRepoByWorkspace={focusedRepoByWorkspace}
              activeWorkspaceKey={activeWorkspaceKey}
              activeAgentKey={activeAgentKey}
              creatingRepoKey={creatingRepoKey}
              createLocked={createLocked}
              mobileOrCompact={mobileOrCompact}
              compactLayout={compactLayout}
              themeColors={themeColors}
              palette={palette}
              onOpenWorkspace={onOpenWorkspace}
              onOpenExternalBadgePanel={onOpenExternalBadgePanel}
              onOpenAgent={onOpenAgent}
              onArchiveAgent={onArchiveAgent}
              onCreateWorkspaceSession={onCreateWorkspaceSession}
              onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
              onCreateRepoSession={onCreateRepoSession}
              onOpenActionMenu={onOpenActionMenu}
              onOpenAgentActionMenu={onOpenAgentActionMenu}
            />
          ))}
        </>
      ) : null}
    </View>
  );
}

/**
 * 当单元测试未显式传入 `themeColors` 时，从 `AtriumPalette` 构造与 `PluginTheme["colors"]` 等价的兜底配色表。
 */
function resolveExternalBadgeThemeColors(
  themeColors: PluginTheme["colors"] | undefined,
  palette: AtriumPalette,
): PluginTheme["colors"] {
  if (themeColors) return themeColors;
  return {
    surface0: palette.background,
    surface1: palette.hover,
    surface2: palette.selected,
    border: palette.guide,
    foreground: palette.foreground,
    foregroundMuted: palette.muted,
    accent: palette.accent,
    accentForeground: palette.accentForeground,
    statusSuccess: palette.success,
    statusWarning: palette.warning,
    statusDanger: palette.danger,
  };
}

/**
 * 将通用外部徽标语义 `tone` 映射到宿主 `theme.colors` 体系（兼容暗黑与浅色主题）。
 */
function resolveExternalBadgeTonePalette(
  tone: ExternalWorkspaceBadge["tone"],
  colors: PluginTheme["colors"],
): { readonly text: string; readonly border: string; readonly bg: string } {
  switch (tone) {
    case "good":
      return {
        text: colors.statusSuccess,
        border: withHexAlpha(colors.statusSuccess, 0.45),
        bg: withHexAlpha(colors.statusSuccess, 0.14),
      };
    case "warn":
      return {
        text: colors.statusWarning,
        border: withHexAlpha(colors.statusWarning, 0.45),
        bg: withHexAlpha(colors.statusWarning, 0.14),
      };
    case "bad":
      return {
        text: colors.statusDanger,
        border: withHexAlpha(colors.statusDanger, 0.45),
        bg: withHexAlpha(colors.statusDanger, 0.14),
      };
    case "info":
      return {
        text: colors.accent,
        border: withHexAlpha(colors.accent, 0.45),
        bg: withHexAlpha(colors.accent, 0.14),
      };
    case "neutral":
    default:
      return {
        text: colors.foregroundMuted,
        border: colors.border,
        bg: colors.surface1,
      };
  }
}

/**
 * 通用外部工作区徽标紧凑行（纯 React Native 跨平台渲染，读取 `workspace.externalBadges`）：
 * - 全部取色源自宿主 `theme.colors`，遵循暗黑主题与 `layout.compact` 紧凑布局；
 * - 携带 `panelId` 时渲染可点按胶囊并阻止事件冒泡触发面板打开；无 `panelId` 时渲染非按钮静态胶囊。
 */
export function ExternalBadgeRow({
  badges,
  themeColors,
  palette,
  compact = false,
  workspaceId,
  style,
  onPressBadge,
}: {
  readonly badges?: readonly ExternalWorkspaceBadge[];
  readonly themeColors?: PluginTheme["colors"];
  readonly palette: AtriumPalette;
  readonly compact?: boolean;
  readonly workspaceId: string;
  readonly style?: ViewStyle;
  readonly onPressBadge?: (badge: ExternalWorkspaceBadge) => void;
}) {
  if (!badges || badges.length === 0) return null;
  const colors = resolveExternalBadgeThemeColors(themeColors, palette);

  return (
    <View
      testID={`external-badges-${workspaceId}`}
      style={[
        {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 4,
          minWidth: 0,
        },
        style,
      ]}
    >
      {badges.map((badge) => {
        const tonePalette = resolveExternalBadgeTonePalette(badge.tone, colors);
        const pillBaseStyle: ViewStyle = {
          flexDirection: "row",
          alignItems: "center",
          gap: 3,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: tonePalette.border,
          backgroundColor: tonePalette.bg,
          paddingHorizontal: 6,
          paddingVertical: compact ? 2 : 1,
          maxWidth: compact ? 180 : 148,
          minWidth: 0,
        };
        const accessibleName = badge.tooltip ? `${badge.label} (${badge.tooltip})` : badge.label;
        const innerContent = (
          <>
            {badge.icon ? <Icon name={badge.icon} size={10} color={tonePalette.text} /> : null}
            <Text
              numberOfLines={1}
              style={{
                fontSize: 10,
                fontWeight: "600",
                color: tonePalette.text,
                flexShrink: 1,
              }}
            >
              {badge.label}
            </Text>
          </>
        );

        if (badge.panelId && onPressBadge) {
          return (
            <Pressable
              key={badge.pluginId}
              testID={`external-badge-${workspaceId}-${badge.pluginId}`}
              accessibilityRole="button"
              accessibilityLabel={accessibleName}
              accessibilityHint={badge.tooltip}
              hitSlop={compact ? { top: 6, bottom: 6, left: 2, right: 2 } : { top: 4, bottom: 4, left: 1, right: 1 }}
              onPress={(e) => {
                e.stopPropagation();
                onPressBadge(badge);
              }}
              style={({ pressed }) => [
                pillBaseStyle,
                pressed ? { opacity: 0.72 } : null,
              ]}
            >
              {innerContent}
            </Pressable>
          );
        }

        return (
          <View
            key={badge.pluginId}
            testID={`external-badge-${workspaceId}-${badge.pluginId}`}
            accessible={true}
            accessibilityLabel={accessibleName}
            style={pillBaseStyle}
          >
            {innerContent}
          </View>
        );
      })}
    </View>
  );
}

/**
 * 同目录并发冲突预警紧凑胶囊（复用 ExternalBadgeRow 色板与 Icon，不撑高 36px 标题行）。
 * 点击切换展开共享目录会话明细与切换 worktree 建议，并阻止冒泡避免误触打开工作区/会话。
 */
function CwdConflictBadge({
  conflict,
  workspaceId,
  themeColors,
  palette,
  compact = false,
  style,
}: {
  readonly conflict?: CwdConflictInfo;
  readonly workspaceId: string;
  readonly themeColors?: PluginTheme["colors"];
  readonly palette: AtriumPalette;
  readonly compact?: boolean;
  readonly style?: ViewStyle;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!conflict) return null;
  const colors = resolveExternalBadgeThemeColors(themeColors, palette);
  const tonePalette = resolveExternalBadgeTonePalette(
    conflict.severity === "high" ? "bad" : "warn",
    colors,
  );
  return (
    <View style={[{ gap: 3, minWidth: 0, alignItems: "flex-start" }, style]}>
      <Pressable
        testID={`cwd-conflict-badge-${workspaceId}`}
        accessibilityRole="button"
        accessibilityLabel={`${conflict.summaryLabel}，${conflict.detailText}`}
        accessibilityHint="点按查看共享目录会话明细"
        aria-expanded={expanded}
        accessibilityState={{ expanded }}
        hitSlop={compact ? { top: 6, bottom: 6, left: 2, right: 2 } : { top: 4, bottom: 4, left: 1, right: 1 }}
        onPress={(e) => {
          e.stopPropagation();
          setExpanded((prev) => !prev);
        }}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 3,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: tonePalette.border,
          backgroundColor: tonePalette.bg,
          paddingHorizontal: 6,
          paddingVertical: compact ? 2 : 1,
          maxWidth: compact ? 180 : 148,
          minWidth: 0,
          opacity: pressed ? 0.72 : 1,
        })}
      >
        <Icon name="AlertTriangle" size={10} color={tonePalette.text} />
        <Text
          numberOfLines={1}
          style={{
            fontSize: 10,
            fontWeight: "600",
            color: tonePalette.text,
            flexShrink: 1,
          }}
        >
          {conflict.summaryLabel}
        </Text>
      </Pressable>
      {expanded ? (
        <View
          testID={`cwd-conflict-detail-${workspaceId}`}
          style={{
            borderRadius: 6,
            borderWidth: 1,
            borderColor: tonePalette.border,
            backgroundColor: tonePalette.bg,
            paddingHorizontal: 6,
            paddingVertical: 4,
            maxWidth: "100%",
          }}
        >
          <Text style={{ fontSize: 10, lineHeight: 14, color: tonePalette.text }}>
            {conflict.detailText}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/**
 * MRH-001 方案 C1：D2 嵌套子工作区行（先 FolderGit2 图标再箭头 + WorktreeBadge + Plus/MoreHorizontal，严禁在 Plus 旁直接暴露工作区 Archive）。
 */
function NestedChildWorkspaceBranch({
  entry,
  depth,
  continues,
  last,
  selectedAgentRow,
  onSelectAgentRow,
  searchLocked = false,
  expandedParentAgents,
  collapsedParentAgents,
  expandedParentWorkspaces,
  collapsedParentWorkspaces,
  tempExpandedParentKeys,
  tempExpandedWorkspaceKeys,
  tempExpandedRepoKeys,
  collapsedMultiRepos,
  focusedRepoByWorkspace,
  activeWorkspaceKey,
  activeAgentKey,
  creatingRepoKey,
  createLocked = false,
  mobileOrCompact = false,
  compactLayout = false,
  themeColors,
  palette,
  onOpenWorkspace,
  onOpenExternalBadgePanel,
  onOpenAgent,
  onArchiveAgent,
  onCreateWorkspaceSession,
  onCreateWorkspaceRootSession,
  onCreateRepoSession,
  onOpenActionMenu,
  onOpenAgentActionMenu,
}: {
  readonly entry: UnifiedWorkspaceEntry<SidebarWorkspaceItem, SidebarAgentItem>;
  readonly depth: number;
  readonly continues: readonly boolean[];
  readonly last: boolean;
  readonly selectedAgentRow?: SelectedAgentRowInfo | null;
  readonly onSelectAgentRow?: (agentKey: string, rowIdentity: string) => void;
  readonly searchLocked?: boolean;
  readonly expandedParentAgents: Readonly<Record<string, true>>;
  readonly collapsedParentAgents: Readonly<Record<string, true>>;
  readonly expandedParentWorkspaces: Readonly<Record<string, true>>;
  readonly collapsedParentWorkspaces: Readonly<Record<string, true>>;
  readonly tempExpandedParentKeys?: ReadonlySet<string>;
  readonly tempExpandedWorkspaceKeys?: ReadonlySet<string>;
  readonly tempExpandedRepoKeys?: ReadonlySet<string>;
  readonly collapsedMultiRepos?: Readonly<Record<string, true>>;
  readonly focusedRepoByWorkspace?: Readonly<Record<string, string>>;
  readonly activeWorkspaceKey: string | null;
  readonly activeAgentKey: string | null;
  readonly creatingRepoKey: string | null;
  readonly createLocked?: boolean;
  readonly mobileOrCompact?: boolean;
  readonly compactLayout?: boolean;
  readonly themeColors?: PluginTheme["colors"];
  readonly palette: AtriumPalette;
  readonly onOpenWorkspace?: (ref: WorkspaceRef) => void;
  readonly onOpenExternalBadgePanel?: (workspace: SidebarWorkspaceItem, badge: ExternalWorkspaceBadge) => void;
  readonly onOpenAgent: (ref: AgentRef) => void;
  readonly onArchiveAgent: (agent: SidebarAgentItem) => void;
  readonly onCreateWorkspaceSession?: (workspace: SidebarWorkspaceItem, meta: MultiRepoMeta | null) => void;
  readonly onCreateWorkspaceRootSession?: (workspace: SidebarWorkspaceItem, meta: MultiRepoMeta) => void;
  readonly onCreateRepoSession?: (workspace: SidebarWorkspaceItem, repo: RepoBinding) => void;
  readonly onOpenActionMenu?: (target: WorkspaceActionTarget, event?: PressableTriggerEventLike) => void;
  readonly onOpenAgentActionMenu?: (agent: SidebarAgentItem, event?: PressableTriggerEventLike) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const ws = entry.workspace;
  const wsKey = entry.scopedKey;
  const childWorkspaces = entry.childWorkspaces ?? [];
  const isMulti = entry.isMultiRepo && entry.meta !== null;
  const hasExpandable = isMulti
    ? entry.unassignedAgentForest.length > 0 ||
      entry.repoSessionGroups.length > 0 ||
      childWorkspaces.length > 0
    : entry.agentForest.length > 0 || childWorkspaces.length > 0;
  const hasRunning = hasWorkspaceEntryRunningDescendant(entry);
  const expanded = isSidebarNodeExpanded({
    key: wsKey,
    hasRunningDescendant: hasRunning,
    explicitExpandedMap: expandedParentWorkspaces,
    explicitCollapsedMap: collapsedParentWorkspaces,
    tempExpandedKeys: tempExpandedWorkspaceKeys,
  });
  const active = activeWorkspaceKey === wsKey && !activeAgentKey;
  const isLinkedWorktree = ws.kind === "worktree";
  const worktreeName = isLinkedWorktree ? ws.name || basenameOfPath(ws.directory) : null;
  const resolvedBranch = resolveSingleWorkspaceBranch(ws, entry.meta);
  const branchLabel = resolveSingleWorkspaceBranchLabel(ws, entry.meta);
  const colorKey = ws.directory || wsKey;
  const title = isMulti ? ws.title?.trim() || entry.meta?.slug || ws.name : ws.title?.trim() || ws.name;
  const capabilities = resolveWorkspaceCapabilities(entry);
  const singleMetaRepo = entry.meta?.repos[0] ?? null;
  const singleCreatingKey = singleMetaRepo ? `${wsKey}:${singleMetaRepo.id}` : wsKey;
  const creatingSession = isMulti ? creatingRepoKey === wsKey : creatingRepoKey === singleCreatingKey;
  const bucket = computeWorkspaceEntryUrgentBucket(entry, true);
  const childContinues = useMemo(() => [...continues, !last], [continues, last]);
  const totalExpanded = isMulti
    ? entry.unassignedAgentForest.length + entry.repoSessionGroups.length + childWorkspaces.length
    : entry.agentForest.length + childWorkspaces.length;
  const focusedRepoId = focusedRepoByWorkspace?.[wsKey] ?? null;

  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`打开工作区 ${title}`}
        onPress={() => onOpenWorkspace?.(ws.ref)}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        style={({ pressed }) => ({
          minHeight: ROW.minHeight,
          paddingVertical: ROW.paddingVertical,
          paddingLeft: slotX(depth),
          paddingRight: 8,
          borderRadius: 8,
          marginBottom: ROW.gap,
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          backgroundColor: active
            ? palette.selected
            : pressed
              ? palette.pressed
              : hovered
                ? palette.hover
                : "transparent",
        })}
      >
        <TreeConnectors continues={continues} last={last} color={palette.guide} />
        {isLinkedWorktree ? <WorktreeBar colorKey={colorKey} dark={palette.dark} /> : null}
        <View style={styles.leadingIconCluster}>
          <Icon name={isMulti ? "Layers" : "FolderGit2"} size={14} color={palette.muted} />
          {hasExpandable ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={expanded ? "折叠工作区会话" : "展开工作区会话"}
              disabled={searchLocked}
              accessibilityState={{ disabled: searchLocked }}
              hitSlop={{ top: 12, bottom: 12, left: 4, right: 8 }}
              onPress={(e) => {
                e.stopPropagation();
                if (searchLocked || tempExpandedWorkspaceKeys?.has(wsKey)) return;
                toggleParentWorkspace(wsKey, expanded);
              }}
              style={{
                width: 16,
                height: TITLE_LINE,
                alignItems: "center",
                justifyContent: "center",
                opacity: searchLocked ? 0.45 : 1,
              }}
            >
              <Icon
                name={expanded ? "ChevronDown" : "ChevronRight"}
                size={14}
                color={palette.muted}
              />
            </Pressable>
          ) : null}
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: ROW.lineGap }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text
              numberOfLines={1}
              style={{
                flex: 1,
                minWidth: 0,
                color: palette.foreground,
                fontSize: 13,
                lineHeight: TITLE_LINE,
                opacity: active ? 1 : 0.9,
              }}
            >
              {title}
            </Text>
            {isMulti && entry.meta ? (
              <View
                style={{
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: palette.guide,
                  backgroundColor: palette.background,
                  paddingHorizontal: 6,
                  paddingVertical: 1,
                }}
              >
                <Text style={{ fontSize: 11, color: palette.muted, fontVariant: ["tabular-nums"] }}>
                  {entry.meta.repos.length} repos
                </Text>
              </View>
            ) : null}
            {isMulti && entry.meta?.melosIssueIdentifier ? (
              <View
                style={{
                  borderRadius: 4,
                  borderWidth: 1,
                  borderColor: withHexAlpha(palette.accent, 0.5),
                  backgroundColor: withHexAlpha(palette.accent, palette.dark ? 0.14 : 0.08),
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                }}
              >
                <Text numberOfLines={1} style={{ fontSize: 10, color: palette.accent }}>
                  {entry.meta.melosIssueIdentifier}
                </Text>
              </View>
            ) : null}
            {entry.sourceBadge?.isCrossRepo ? (
              <View
                style={{
                  borderRadius: 4,
                  borderWidth: 1,
                  borderColor: palette.guide,
                  backgroundColor: palette.hover,
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                }}
              >
                <Text numberOfLines={1} style={{ fontSize: 11, color: palette.accent }}>
                  [{entry.sourceBadge.label}]
                </Text>
              </View>
            ) : null}
            <DiffStat
              additions={ws.diffStat?.additions}
              deletions={ws.diffStat?.deletions}
              palette={palette}
            />
            <RowTrailingStatusOrActions
              hovered={hovered}
              alwaysShowActions={mobileOrCompact}
              bucket={bucket}
              palette={palette}
              actions={
                <>
                  {/* CR-R2 #10：D2 嵌套多仓聚合工作区顶行 `+` 打开聚合根新建弹窗，与顶层 MultiRepoWorkspaceSection 保持一致 */}
                  {isMulti && entry.meta && onCreateWorkspaceRootSession ? (
                    <CompactActionIconButton
                      iconName="Plus"
                      label={`在 ${title} 新建会话`}
                      disabled={creatingSession || createLocked}
                      minTouchSize={mobileOrCompact ? 36 : undefined}
                      palette={palette}
                      onPress={() => onCreateWorkspaceRootSession(ws, entry.meta!)}
                    />
                  ) : onCreateWorkspaceSession ? (
                    <CompactActionIconButton
                      iconName="Plus"
                      label={`在 ${title} 新建会话`}
                      disabled={creatingSession || createLocked}
                      minTouchSize={mobileOrCompact ? 36 : undefined}
                      palette={palette}
                      onPress={() => onCreateWorkspaceSession(ws, entry.meta)}
                    />
                  ) : null}
                  {onOpenActionMenu ? (
                    <CompactActionIconButton
                      iconName="MoreHorizontal"
                      label={
                        capabilities.showAggregateMenu && entry.meta
                          ? `聚合工作区 ${title} 操作菜单`
                          : `单仓工作区 ${title} 操作菜单`
                      }
                      minTouchSize={mobileOrCompact ? 36 : undefined}
                      palette={palette}
                      onPress={(e) => onOpenActionMenu({ workspace: ws, meta: entry.meta }, e)}
                    />
                  ) : null}
                </>
              }
            />
          </View>
          {resolvedBranch || isLinkedWorktree ? (
            <WorktreeBadge
              branch={branchLabel}
              worktreeName={worktreeName}
              colorKey={colorKey}
              tone={isLinkedWorktree ? "linked" : "quiet"}
              palette={palette}
            />
          ) : null}
          <ExternalBadgeRow
            badges={entry.externalBadges ?? ws.externalBadges}
            themeColors={themeColors}
            palette={palette}
            compact={compactLayout}
            workspaceId={ws.id}
            onPressBadge={
              onOpenExternalBadgePanel
                ? (badge) => onOpenExternalBadgePanel(ws, badge)
                : undefined
            }
          />
          <CwdConflictBadge
            conflict={entry.cwdConflict}
            workspaceId={ws.id}
            themeColors={themeColors}
            palette={palette}
            compact={compactLayout}
          />
        </View>
      </Pressable>

      {expanded ? (
        <>
          {isMulti && entry.meta ? (
            <>
              {entry.unassignedAgentForest.map((rootNode, index) => (
                <SubAgentBranch
                  key={rootNode.key}
                  node={rootNode}
                  depth={depth + 1}
                  continues={childContinues}
                  last={index === totalExpanded - 1}
                  parentWorktreeKey={ws.directory}
                  multiRepos={entry.meta!.repos}
                  selectedAgentRow={selectedAgentRow}
                  onSelectAgentRow={onSelectAgentRow}
                  searchLocked={searchLocked}
                  expandedParentAgents={expandedParentAgents}
                  collapsedParentAgents={collapsedParentAgents}
                  expandedParentWorkspaces={expandedParentWorkspaces}
                  collapsedParentWorkspaces={collapsedParentWorkspaces}
                  tempExpandedParentKeys={tempExpandedParentKeys}
                  tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
                  tempExpandedRepoKeys={tempExpandedRepoKeys}
                  collapsedMultiRepos={collapsedMultiRepos}
                  focusedRepoByWorkspace={focusedRepoByWorkspace}
                  activeWorkspaceKey={activeWorkspaceKey}
                  activeAgentKey={activeAgentKey}
                  creatingRepoKey={creatingRepoKey}
                  mobileOrCompact={mobileOrCompact}
                  compactLayout={compactLayout}
                  themeColors={themeColors}
                  palette={palette}
                  onOpenWorkspace={onOpenWorkspace}
                  onOpenExternalBadgePanel={onOpenExternalBadgePanel}
                  onOpenAgent={onOpenAgent}
                  onArchiveAgent={onArchiveAgent}
                  onCreateWorkspaceSession={onCreateWorkspaceSession}
                  onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
                  onCreateRepoSession={onCreateRepoSession}
                  onOpenActionMenu={onOpenActionMenu}
                  onOpenAgentActionMenu={onOpenAgentActionMenu}
                />
              ))}
              {entry.repoSessionGroups.map((group, groupIndex) => {
                const { repo } = group;
                const hasSessions = group.agents.length > 0;
                const repoActionKey = `${wsKey}:${repo.id}`;
                const isRepoCollapsed = Boolean(collapsedMultiRepos?.[repoActionKey]);
                const repoTempExpanded = Boolean(tempExpandedRepoKeys?.has(repoActionKey));
                const effectiveRepoCollapsed = searchLocked && repoTempExpanded ? false : isRepoCollapsed;
                const isFocused = focusedRepoId === repo.id;
                const isCreating = creatingRepoKey === repoActionKey;
                const repoColor = worktreeColor(repo.worktreePath || repo.id, palette);
                const repoLast =
                  entry.unassignedAgentForest.length + groupIndex === totalExpanded - 1 &&
                  (effectiveRepoCollapsed || group.agentForest.length === 0);
                return (
                  <View key={repo.id} accessibilityLabel={`子仓分组 ${repo.alias}`}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`子仓 ${repo.alias} 分支 ${repo.branch}`}
                      onPress={() => {
                        setFocusedRepo(wsKey, repo.id);
                        onOpenWorkspace?.(ws.ref);
                      }}
                      style={({ pressed }) => ({
                        minHeight: ROW.minHeight,
                        paddingVertical: ROW.paddingVertical,
                        paddingLeft: slotX(depth + 1),
                        paddingRight: 8,
                        borderRadius: 6,
                        marginBottom: ROW.gap,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                        backgroundColor: isFocused
                          ? palette.selected
                          : pressed
                            ? palette.pressed
                            : "transparent",
                      })}
                    >
                      <TreeConnectors continues={childContinues} last={repoLast} color={palette.guide} />
                      <View style={styles.leadingIconCluster}>
                        <Icon name="FolderGit2" size={13} color={repoColor} />
                        {hasSessions ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={
                              effectiveRepoCollapsed
                                ? `展开子仓 ${repo.alias} 会话`
                                : `折叠子仓 ${repo.alias} 会话`
                            }
                            disabled={searchLocked}
                            accessibilityState={{ disabled: searchLocked }}
                            hitSlop={{ top: 12, bottom: 12, left: 4, right: 8 }}
                            onPress={(e) => {
                              e.stopPropagation();
                              if (searchLocked) return;
                              toggleMultiRepo(repoActionKey);
                            }}
                            style={{
                              width: 16,
                              height: TITLE_LINE,
                              alignItems: "center",
                              justifyContent: "center",
                              opacity: searchLocked ? 0.45 : 1,
                            }}
                          >
                            <Icon
                              name={effectiveRepoCollapsed ? "ChevronRight" : "ChevronDown"}
                              size={14}
                              color={palette.muted}
                            />
                          </Pressable>
                        ) : null}
                      </View>
                      <Text
                        numberOfLines={1}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          color: palette.foreground,
                          fontSize: 13,
                          fontWeight: isFocused ? "600" : "500",
                        }}
                      >
                        {repo.alias}
                      </Text>
                      {repo.role ? (
                        <View
                          style={{
                            borderRadius: 4,
                            borderWidth: 1,
                            borderColor:
                              repo.role === "reference"
                                ? palette.guide
                                : repo.role === "downstream-verify"
                                  ? withHexAlpha(palette.warning, 0.6)
                                  : withHexAlpha(palette.accent, 0.55),
                            paddingHorizontal: 4,
                            paddingVertical: 1,
                          }}
                        >
                          <Text
                            numberOfLines={1}
                            style={{
                              fontSize: 10,
                              color:
                                repo.role === "reference"
                                  ? palette.muted
                                  : repo.role === "downstream-verify"
                                    ? palette.warning
                                    : palette.accent,
                            }}
                          >
                            {repo.role === "reference"
                              ? "只读参考"
                              : repo.role === "downstream-verify"
                                ? "下游回归"
                                : "写主权"}
                          </Text>
                        </View>
                      ) : null}
                      {onCreateRepoSession ? (
                        <CompactActionIconButton
                          iconName="Plus"
                          label={`在 ${repo.alias} 新建会话`}
                          disabled={isCreating}
                          hitSlop={12}
                          minTouchSize={mobileOrCompact ? 36 : undefined}
                          palette={palette}
                          onPress={() => onCreateRepoSession(ws, repo)}
                        />
                      ) : null}
                    </Pressable>
                    {!effectiveRepoCollapsed
                      ? group.agentForest.map((node, nodeIdx) => (
                          <SubAgentBranch
                            key={node.key}
                            node={node}
                            depth={depth + 2}
                            continues={[...childContinues, !repoLast]}
                            last={nodeIdx === group.agentForest.length - 1}
                            parentWorktreeKey={repo.worktreePath}
                            multiRepos={entry.meta!.repos}
                            hideRepoBadge={true}
                            selectedAgentRow={selectedAgentRow}
                            onSelectAgentRow={onSelectAgentRow}
                            searchLocked={searchLocked}
                            expandedParentAgents={expandedParentAgents}
                            collapsedParentAgents={collapsedParentAgents}
                            expandedParentWorkspaces={expandedParentWorkspaces}
                            collapsedParentWorkspaces={collapsedParentWorkspaces}
                            tempExpandedParentKeys={tempExpandedParentKeys}
                            tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
                            tempExpandedRepoKeys={tempExpandedRepoKeys}
                            collapsedMultiRepos={collapsedMultiRepos}
                            focusedRepoByWorkspace={focusedRepoByWorkspace}
                            activeWorkspaceKey={activeWorkspaceKey}
                            activeAgentKey={activeAgentKey}
                            creatingRepoKey={creatingRepoKey}
                            mobileOrCompact={mobileOrCompact}
                            compactLayout={compactLayout}
                            themeColors={themeColors}
                            palette={palette}
                            onOpenWorkspace={onOpenWorkspace}
                            onOpenExternalBadgePanel={onOpenExternalBadgePanel}
                            onOpenAgent={onOpenAgent}
                            onArchiveAgent={onArchiveAgent}
                            onCreateWorkspaceSession={onCreateWorkspaceSession}
                            onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
                            onCreateRepoSession={onCreateRepoSession}
                            onOpenActionMenu={onOpenActionMenu}
                            onOpenAgentActionMenu={onOpenAgentActionMenu}
                          />
                        ))
                      : null}
                  </View>
                );
              })}
            </>
          ) : (
            entry.agentForest.map((rootNode, index) => (
              <SubAgentBranch
                key={rootNode.key}
                node={rootNode}
                depth={depth + 1}
                continues={childContinues}
                last={index === totalExpanded - 1}
                parentWorktreeKey={ws.directory}
                selectedAgentRow={selectedAgentRow}
                onSelectAgentRow={onSelectAgentRow}
                searchLocked={searchLocked}
                hasSearchQuery={searchLocked}
                expandedParentAgents={expandedParentAgents}
                collapsedParentAgents={collapsedParentAgents}
                expandedParentWorkspaces={expandedParentWorkspaces}
                collapsedParentWorkspaces={collapsedParentWorkspaces}
                tempExpandedParentKeys={tempExpandedParentKeys}
                tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
                tempExpandedRepoKeys={tempExpandedRepoKeys}
                collapsedMultiRepos={collapsedMultiRepos}
                focusedRepoByWorkspace={focusedRepoByWorkspace}
                activeWorkspaceKey={activeWorkspaceKey}
                activeAgentKey={activeAgentKey}
                creatingRepoKey={creatingRepoKey}
                mobileOrCompact={mobileOrCompact}
                compactLayout={compactLayout}
                themeColors={themeColors}
                palette={palette}
                onOpenWorkspace={onOpenWorkspace}
                onOpenExternalBadgePanel={onOpenExternalBadgePanel}
                onOpenAgent={onOpenAgent}
                onArchiveAgent={onArchiveAgent}
                onCreateWorkspaceSession={onCreateWorkspaceSession}
                onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
                onCreateRepoSession={onCreateRepoSession}
                onOpenActionMenu={onOpenActionMenu}
                onOpenAgentActionMenu={onOpenAgentActionMenu}
              />
            ))
          )}
          {childWorkspaces.map((childWs, index) => (
            <NestedChildWorkspaceBranch
              key={childWs.scopedKey}
              entry={childWs}
              depth={depth + 1}
              continues={childContinues}
              last={
                (isMulti
                  ? entry.unassignedAgentForest.length + entry.repoSessionGroups.length
                  : entry.agentForest.length) +
                  index ===
                totalExpanded - 1
              }
              selectedAgentRow={selectedAgentRow}
              onSelectAgentRow={onSelectAgentRow}
              searchLocked={searchLocked}
              expandedParentAgents={expandedParentAgents}
              collapsedParentAgents={collapsedParentAgents}
              expandedParentWorkspaces={expandedParentWorkspaces}
              collapsedParentWorkspaces={collapsedParentWorkspaces}
              tempExpandedParentKeys={tempExpandedParentKeys}
              tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
              tempExpandedRepoKeys={tempExpandedRepoKeys}
              collapsedMultiRepos={collapsedMultiRepos}
              focusedRepoByWorkspace={focusedRepoByWorkspace}
              activeWorkspaceKey={activeWorkspaceKey}
              activeAgentKey={activeAgentKey}
              creatingRepoKey={creatingRepoKey}
              createLocked={createLocked}
              mobileOrCompact={mobileOrCompact}
              compactLayout={compactLayout}
              themeColors={themeColors}
              palette={palette}
              onOpenWorkspace={onOpenWorkspace}
              onOpenExternalBadgePanel={onOpenExternalBadgePanel}
              onOpenAgent={onOpenAgent}
              onArchiveAgent={onArchiveAgent}
              onCreateWorkspaceSession={onCreateWorkspaceSession}
              onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
              onCreateRepoSession={onCreateRepoSession}
              onOpenActionMenu={onOpenActionMenu}
              onOpenAgentActionMenu={onOpenAgentActionMenu}
            />
          ))}
        </>
      ) : null}
    </View>
  );
}

/**
 * MRA-002 受控规划进度订阅组件：仅在 `planningBadge !== null` 时挂载，ready/历史多仓零订阅开销。
 */
function PlanningProgressWatcher({
  workspaceId,
  onEvent,
}: {
  readonly workspaceId: string;
  readonly onEvent: (event: PlanningProgressEvent) => void;
}) {
  const input = useMemo(() => ({ workspaceId }), [workspaceId]);
  useSubscription(watchPlanningProgressSubscription, input, onEvent);
  return null;
}

type ExternalTaskFeedSubscriptionStatus = "connecting" | "live" | "closed" | "error";

/**
 * 按 Host 与订阅代次隔离外部任务源订阅生命周期：
 * - 以 `key={`${hostId}:${generation}`}` 挂载，切换 Host 时由 React 卸载旧实例、创建新实例，
 *   不复用旧连接或旧 `onEventRef`；
 * - 回调与状态均显式绑定创建时的 `hostId` 与 `generation`，并在卸载时置 `activeRef=false`，
 *   杜绝旧观察者在切换窗口（旧 effect 清理前）或卸载后向新 Host 注入事件。
 */
function ExternalTaskFeedWatcher({
  hostId,
  generation,
  onSnapshot,
  onStatusChange,
}: {
  readonly hostId: string;
  readonly generation: number;
  readonly onSnapshot: (
    hostId: string,
    generation: number,
    items: readonly ExternalTaskFeedItem[],
  ) => void;
  readonly onStatusChange: (
    hostId: string,
    generation: number,
    status: ExternalTaskFeedSubscriptionStatus,
  ) => void;
}) {
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);

  const handleEvent = useCallback(
    (event: ExternalTaskFeedSnapshotOutput) => {
      if (!activeRef.current || !Array.isArray(event?.items)) return;
      onSnapshot(hostId, generation, event.items);
    },
    [hostId, generation, onSnapshot],
  );

  const subState = useSubscription(
    watchExternalTaskFeedSubscription,
    WATCH_TOPOLOGY_SUBSCRIPTION_INPUT,
    handleEvent,
  );

  useEffect(() => {
    if (!activeRef.current) return;
    onStatusChange(hostId, generation, subState.status);
  }, [hostId, generation, onStatusChange, subState.status]);

  return null;
}

/**
 * 多仓工作区树节点（MSG-001：工作区 -> 聚合未归位会话树 + 各子仓分组及下挂子仓会话树）：
 * - L1 展示 `Layers` 图标、`N repos` 徽标与全量聚合紧急状态点，hover 原地切换操作条（新建会话 / 安全归档 / 更多菜单）
 * - L2 上半区展示聚合区未归位会话 `unassignedAgentForest`，下半区按 `repoSessionGroups` 展示各子仓行与可折叠下挂会话树
 */
export function MultiRepoWorkspaceSection({
  workspace,
  meta,
  cwdConflict,
  unassignedAgentForest, // MSG-001：聚合工作区上半区渲染的未归位/跨仓会话森林（CONTRACT-MSG001-05）
  repoSessionGroups, // MSG-001：按 meta.repos 顺序排列的各子仓归位会话分组列表（CONTRACT-MSG001-05）
  collapsed,
  collapsedMultiRepos, // MSG-001：持久化的子仓折叠态映射表（键 `${workspaceKey}:${repo.id}`）
  searchQuery, // MSG-001：当前侧边栏搜索关键词，用于三级折叠搜索临时展开而不改写 ui-store
  focusedRepoId,
  expandedParentAgents,
  activeExpandedWorkspace, // 改动原因：接收非搜索态当前选中工作区临时展开标志；业务背景：深层选中穿透不写 ui-store；影响范围：MultiRepoWorkspaceSection
  activeExpandedRepoKeys, // 改动原因：接收非搜索态当前选中子仓临时展开键集合；业务背景：仅展开命中的目标子仓而不误开兄弟仓；影响范围：MultiRepoWorkspaceSection
  activeTempExpandedParentKeys, // 改动原因：接收非搜索态当前选中会话祖先父节点展开键集合；业务背景：确保多层子会话内选中项始终可达；影响范围：MultiRepoWorkspaceSection
  expandedInactiveGroups, // 改动原因：接收未活跃折叠条纯局部内存展开状态映射；业务背景：驱动聚合根区与各子仓未活跃折叠条；影响范围：MultiRepoWorkspaceSection
  onToggleInactiveGroup, // 改动原因：接收未活跃折叠条切换回调；业务背景：点按局部切换未活跃会话显隐；影响范围：MultiRepoWorkspaceSection
  collapsedParentAgents,
  expandedParentWorkspaces,
  collapsedParentWorkspaces,
  tempExpandedParentKeys: externalTempExpandedParentKeys,
  tempExpandedWorkspaceKeys,
  tempExpandedRepoKeys: externalTempExpandedRepoKeys,
  focusedRepoByWorkspace,
  selectedAgentRow,
  onSelectAgentRow,
  childWorkspaces,
  activeWorkspaceKey,
  activeAgentKey,
  creatingRepoKey,
  mobileOrCompact = false, // 改动原因：MOB001-T03 透传移动/紧凑端标志；业务背景：控制多仓顶行常显 +/···、子仓按钮 36px 热区与下级会话行菜单；影响范围：MultiRepoWorkspaceSection
  compactLayout = false,
  isCurrentHost,
  themeColors,
  palette,
  onOpenWorkspace,
  onOpenExternalBadgePanel,
  onOpenAgent,
  onCreateWorkspaceRootSession, // 多仓工作区顶行 `+` 触发聚合根选智能体弹窗回调
  onCreateRepoSession,
  onCreateWorkspaceSession,
  onArchiveAgent,
  onOpenArchiveModal,
  onOpenActionMenu,
  onRetryFailedPlanningWorkspace,
  onRequestDetachRepo, // 改动原因：接收子仓行「移除服务」触发回调（MRS-001 切片 4C）；业务背景：打开 DetachRepoConfirmModal；影响范围：MultiRepoWorkspaceSection
  onOpenAgentActionMenu, // 改动原因：MOB001-T03 透传会话操作菜单回调；业务背景：直属与子会话在移动/紧凑端经 ··· 打开含「归档会话」菜单；影响范围：MultiRepoWorkspaceSection
}: {
  readonly workspace: SidebarWorkspaceItem;
  readonly meta: MultiRepoMeta;
  readonly cwdConflict?: CwdConflictInfo;
  readonly unassignedAgentForest: readonly AgentTreeNode<SidebarAgentItem>[]; // 聚合区会话森林
  readonly repoSessionGroups: readonly MultiRepoSessionGroup<SidebarAgentItem>[]; // 每仓会话分组
  readonly collapsed: boolean;
  readonly collapsedMultiRepos: Readonly<Record<string, true>>; // 子仓折叠黑名单映射
  readonly searchQuery: string; // 搜索关键词用于渲染期临时展开计算
  readonly focusedRepoId: string | null;
  readonly expandedParentAgents: Readonly<Record<string, true>>;
  readonly activeExpandedWorkspace: boolean; // 改动原因：声明非搜索态多仓工作区选中穿透标志；业务背景：CONTRACT-SSF001-04；影响范围：MultiRepoWorkspaceSection
  readonly activeExpandedRepoKeys: ReadonlySet<string>; // 改动原因：声明非搜索态子仓选中穿透集合；业务背景：CONTRACT-SSF001-04；影响范围：MultiRepoWorkspaceSection
  readonly activeTempExpandedParentKeys: ReadonlySet<string>; // 改动原因：声明非搜索态父会话选中穿透集合；业务背景：CONTRACT-SSF001-04；影响范围：MultiRepoWorkspaceSection
  readonly expandedInactiveGroups: Readonly<Record<string, true>>; // 改动原因：声明未活跃折叠条局部内存状态映射；业务背景：REQ-04..08；影响范围：MultiRepoWorkspaceSection
  readonly onToggleInactiveGroup: (groupKey: string) => void; // 改动原因：声明未活跃折叠条切换回调；业务背景：REQ-04..08；影响范围：MultiRepoWorkspaceSection
  readonly collapsedParentAgents?: Readonly<Record<string, true>>;
  readonly expandedParentWorkspaces?: Readonly<Record<string, true>>;
  readonly collapsedParentWorkspaces?: Readonly<Record<string, true>>;
  readonly tempExpandedParentKeys?: ReadonlySet<string>;
  readonly tempExpandedWorkspaceKeys?: ReadonlySet<string>;
  readonly tempExpandedRepoKeys?: ReadonlySet<string>;
  readonly focusedRepoByWorkspace?: Readonly<Record<string, string>>;
  readonly selectedAgentRow?: SelectedAgentRowInfo | null;
  readonly onSelectAgentRow?: (agentKey: string, rowIdentity: string) => void;
  readonly childWorkspaces?: readonly UnifiedWorkspaceEntry<SidebarWorkspaceItem, SidebarAgentItem>[];
  readonly activeWorkspaceKey: string | null;
  readonly activeAgentKey: string | null;
  readonly creatingRepoKey: string | null;
  readonly mobileOrCompact?: boolean; // 改动原因：MOB001-T03 声明移动/紧凑端可选标志；影响范围：MultiRepoWorkspaceSection
  readonly compactLayout?: boolean;
  readonly isCurrentHost: boolean;
  readonly themeColors?: PluginTheme["colors"];
  readonly palette: AtriumPalette;
  readonly onOpenWorkspace: (ref: WorkspaceRef) => void;
  readonly onOpenExternalBadgePanel?: (workspace: SidebarWorkspaceItem, badge: ExternalWorkspaceBadge) => void;
  readonly onOpenAgent: (ref: AgentRef) => void;
  readonly onCreateWorkspaceRootSession: (workspace: SidebarWorkspaceItem, meta: MultiRepoMeta) => void; // 顶行 `+` 聚合根新建回调
  readonly onCreateRepoSession: (workspace: SidebarWorkspaceItem, repo: RepoBinding) => void;
  readonly onCreateWorkspaceSession?: (workspace: SidebarWorkspaceItem, meta: MultiRepoMeta | null) => void;
  readonly onArchiveAgent: (agent: SidebarAgentItem) => void;
  readonly onOpenArchiveModal: (target: MultiRepoWorkspaceTarget) => void; // 改动原因：收窄多仓归档弹窗目标为必含 meta 类型；业务背景：配合 WorkspaceActionTarget 支持普通单仓；影响范围：MultiRepoWorkspaceSection
  readonly onOpenActionMenu: (target: WorkspaceActionTarget, event?: PressableTriggerEventLike) => void;
  readonly onRetryFailedPlanningWorkspace?: (workspace: SidebarWorkspaceItem, meta: MultiRepoMeta) => void;
  readonly onRequestDetachRepo: (target: {
    readonly workspace: SidebarWorkspaceItem;
    readonly meta: MultiRepoMeta;
    readonly repo: RepoBinding;
  }) => void; // 改动原因：声明子仓行「移除服务」回调签名；业务背景：传递工作区与目标子仓打开移除弹窗；影响范围：MultiRepoWorkspaceSection
  readonly onOpenAgentActionMenu?: (agent: SidebarAgentItem, event?: PressableTriggerEventLike) => void; // 改动原因：MOB001-T03/P2-1 声明打开直属/子会话操作菜单回调并透传触发事件；影响范围：MultiRepoWorkspaceSection
}) {
  const queryClient = useQueryClient();
  const workspaceKey = toHostScopedKey(workspace.hostId, workspace.id);
  const [liveSummary, setLiveSummary] = useState<WorkspaceSummary | null>(null);
  const [headerHovered, setHeaderHovered] = useState(false);

  useSubscription(
    watchSummarySubscription,
    { workspaceId: workspace.id },
    useCallback(
      (event: WorkspaceSummary) => {
        if (event.workspaceId !== workspace.id) return;
        setLiveSummary(event);
        // 实时推送的子仓拓扑发生增删改时，主动失效列表缓存同步最新子仓
        if (
          hasRepoTopologyChanged(
            meta.repos.map((r) => r.id),
            event.repos.map((r) => r.repoId),
          )
        ) {
          void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
        }
      },
      [meta.repos, queryClient, workspace.id],
    ),
  );

  const summaryByRepoId = useMemo(() => {
    const map = new Map<string, RepoSummary>();
    if (liveSummary) {
      for (const repo of liveSummary.repos) {
        map.set(repo.repoId, repo);
      }
    }
    return map;
  }, [liveSummary]);

  const totalAdditions = liveSummary?.totalAdditions ?? workspace.diffStat?.additions ?? null;
  const totalDeletions = liveSummary?.totalDeletions ?? workspace.diffStat?.deletions ?? null;
  const totalChangedFiles = liveSummary?.totalChangedFiles ?? 0;

  const isWorkspaceActive = activeWorkspaceKey === workspaceKey && !activeAgentKey;
  const barColor = worktreeColor(meta.rootDir || workspaceKey, palette);
  // MSG-001：L1 顶行紧急状态聚合工作区状态、聚合区森林及全部子仓森林，确保子仓折叠时紧急提示仍可见（TC-MSG001-15）
  const overallBucket = mostUrgent(
    workspaceBucket(workspace.indicator), // 工作区自身指示器优先级
    computeAgentTreeUrgentBucket(unassignedAgentForest, true), // 聚合区未归位会话树最高紧急度
    ...repoSessionGroups.map((group) => computeAgentTreeUrgentBucket(group.agentForest, true)), // 各子仓会话树最高紧急度
    ...(childWorkspaces ?? []).map((cw) => computeWorkspaceEntryUrgentBucket(cw, true)),
  );
  // MSG-001：三级折叠搜索临时展开（工作区 + 命中子仓 + 命中祖先父会话），纯渲染期计算绝不写 ui-store（TC-MSG001-18）
  const hasSearchQuery = searchQuery.trim().length > 0; // 判断当前是否处于有效搜索过滤态
  const searchTempExpansion = useMemo( // 缓存搜索临时展开集合避免无关重算
    () =>
      collectSearchExpandedKeys({ // 复用 sidebar-model 纯函数计算需临时展开的子仓 ID 与祖先父会话键
        searchQuery,
        unassignedAgentForest,
        repoSessionGroups,
      }),
    [repoSessionGroups, searchQuery, unassignedAgentForest],
  );
  const tempExpandedRepoIds = searchTempExpansion.repoIds; // 搜索命中时需临时展开的子仓 ID 集合
  const tempExpandedParentKeys = hasSearchQuery
    ? (externalTempExpandedParentKeys ?? searchTempExpansion.parentAgentKeys)
    : activeTempExpandedParentKeys; // 改动原因：搜索态取搜索祖先集（含 D1/D3）、非搜索态取选中穿透祖先集；业务背景：TC-SSF001-08 两者互不污染；影响范围：MultiRepoWorkspaceSection
  const effectiveWorkspaceCollapsed = hasSearchQuery ? false : (collapsed && !activeExpandedWorkspace); // 改动原因：叠加非搜索态选中工作区穿透而不写 ui-store；业务背景：CONTRACT-SSF001-04；影响范围：MultiRepoWorkspaceSection
  const unassignedFoldExpanded = hasSearchQuery || Boolean(expandedInactiveGroups[`multi-unassigned:${workspaceKey}`]); // 改动原因：计算聚合根区未活跃折叠条展开态（搜索临时全展开或局部手动展开）；业务背景：REQ-04..08；影响范围：MultiRepoWorkspaceSection
  const unassignedPartition = partitionInactiveItems({ // 改动原因：分区聚合根区活跃/选中豁免与未活跃可折叠根会话；业务背景：挂载点 3（CONTRACT-SSF001-04）；影响范围：MultiRepoWorkspaceSection
    items: unassignedAgentForest, // 已排序聚合根会话森林
    isInactive: (node) => isInactiveBucket(resolveAgentNodeEffectiveBucket(node)), // 仅有效状态桶为 done 的根会话允许折叠
    isExempt: (node) => nodeContainsAgentKey(node, activeAgentKey), // 搜索与非搜索态共用当前选中会话及其祖先豁免判定
    expanded: unassignedFoldExpanded, // 传入当前作用域展开态
  }); // 结束聚合根区未活跃分区
  const visibleUnassigned = unassignedPartition.visibleItems; // 聚合根区当前可见根会话列表
  const showUnassignedFoldRow = unassignedPartition.showFoldRow; // 仅可折叠计数 > 0 时展示聚合区折叠条
  const displayTitle = workspace.title?.trim() || meta.slug || workspace.name;
  const planningBadge = resolveWorkspacePlanningBadge(meta); // MRA-002：C-1 规划状态徽标（ready/历史为 null）
  const handlePlanningProgressEvent = useCallback(
    (event: PlanningProgressEvent) => {
      if (event.workspaceId !== workspace.id) return;
      void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
    },
    [queryClient, workspace.id],
  );
  const planningBadgeColor = planningBadge
    ? planningBadge.tone === "danger"
      ? palette.danger
      : planningBadge.tone === "warning"
        ? palette.warning
        : palette.accent
    : palette.accent;
  // 方案 A：移除 primaryRepo 强制落到首个子仓的逻辑，工作区顶行 `+` 改为在聚合根打开选智能体/Profile 弹窗

  return (
    <View style={{ marginBottom: 8 }}>
      {/* MRA-002：仅在规划态（planningBadge !== null）挂载实时进度订阅，ready 与历史工作区零订阅开销 */}
      {planningBadge ? (
        <PlanningProgressWatcher workspaceId={workspace.id} onEvent={handlePlanningProgressEvent} />
      ) : null}
      {/* L1 多仓工作区行：Layers 图标 + N repos 徽标 + hover 原地替换为紧凑操作条 */}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`多仓工作区 ${displayTitle}`}
        onPress={() => {
          const planningAgentId = planningBadge !== null ? meta.planningSession?.agentId?.trim() : "";
          if (planningAgentId) {
            onOpenAgent({
              kind: "agent",
              id: planningAgentId,
              hostId: workspace.hostId,
              key: toHostScopedKey(workspace.hostId, planningAgentId),
            });
            return;
          }
          if (planningBadge !== null && isFailedPlanningWithoutAgent(meta) && onRetryFailedPlanningWorkspace) {
            onRetryFailedPlanningWorkspace(workspace, meta);
            return;
          }
          onOpenWorkspace(workspace.ref);
        }}
        onPointerEnter={() => setHeaderHovered(true)}
        onPointerLeave={() => setHeaderHovered(false)}
        style={({ pressed }) => ({
          minHeight: ROW.minHeight,
          paddingVertical: ROW.paddingVertical,
          paddingLeft: 10,
          paddingRight: 8,
          borderRadius: 8,
          marginBottom: ROW.gap,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          backgroundColor: isWorkspaceActive
            ? palette.selected
            : pressed
              ? palette.pressed
              : headerHovered
                ? palette.hover
                : "transparent",
        })}
      >
        <WorktreeBar color={barColor} />
        {/* 统一「先图标再箭头」：多仓头先展示 Layers 图标再放折叠箭头，避免父级图标比子行更靠右造成层级倒置错觉；影响范围：MultiRepoWorkspaceSection 头部 */}
        <View style={styles.leadingIconCluster}>
          {/* 多仓聚合图标固定左置，严格位于子行图标（24px）左侧（10px） */}
          <Icon name="Layers" size={14} color={barColor} />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={effectiveWorkspaceCollapsed ? "展开多仓工作区" : "折叠多仓工作区"} // MSG-001：与渲染期临时展开态保持无障碍标签一致
            accessibilityState={{ expanded: !effectiveWorkspaceCollapsed, disabled: hasSearchQuery }} // 搜索临时展开期间声明禁用态
            disabled={hasSearchQuery} // 搜索态禁用多仓工作区折叠箭头，防清空搜索后持久化态被反转
            // 箭头移至 Layers 右侧后收缩左侧热区（left: 4）并贴合右侧 6px 间隙，保留 44px 纵向热区防误触；影响范围：多仓工作区折叠按钮
            hitSlop={{ top: 12, bottom: 12, left: 4, right: 6 }}
            onPress={(e) => {
              e.stopPropagation();
              if (hasSearchQuery) return; // 搜索态早退守卫：绝不调用 toggleMultiWorkspace 写入 ui-store
              toggleMultiWorkspace(workspaceKey);
            }}
            style={{
              width: 16,
              height: TITLE_LINE,
              alignItems: "center",
              justifyContent: "center",
              opacity: hasSearchQuery ? 0.45 : 1, // 搜索禁用态弱化视觉反馈
            }}
          >
            <Icon
              name={effectiveWorkspaceCollapsed ? "ChevronRight" : "ChevronDown"} // MSG-001：搜索临时展开时箭头同步朝下展示
              size={14}
              color={palette.muted}
            />
          </Pressable>
        </View>
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            minWidth: 0,
            color: palette.foreground,
            fontSize: 14,
            fontWeight: "600",
            lineHeight: TITLE_LINE,
          }}
        >
          {displayTitle}
        </Text>
        {planningBadge ? (
          <View
            testID={`planning-badge-${workspace.id}`}
            style={{
              borderRadius: 999,
              borderWidth: 1,
              borderColor: planningBadgeColor,
              backgroundColor: withHexAlpha(planningBadgeColor, 0.14),
              paddingHorizontal: 6,
              paddingVertical: 1,
            }}
          >
            <Text style={{ fontSize: 10, fontWeight: "600", color: planningBadgeColor }}>
              {planningBadge.label}
            </Text>
          </View>
        ) : null}
        <View
          style={{
            borderRadius: 999,
            borderWidth: 1,
            borderColor: palette.guide,
            backgroundColor: palette.background,
            paddingHorizontal: 6,
            paddingVertical: 1,
            flexShrink: 0, // 改动原因：MOB001-T03 防止窄屏下 repos 计数胶囊被挤压折行；影响范围：MultiRepoWorkspaceSection 顶行
          }}
        >
          <Text style={{ fontSize: 11, color: palette.muted, fontVariant: ["tabular-nums"] }}>
            {meta.repos.length} repos
          </Text>
        </View>
        {meta.melosIssueIdentifier ? (
          <View
            style={{
              borderRadius: 4,
              borderWidth: 1,
              borderColor: withHexAlpha(palette.accent, 0.5),
              backgroundColor: withHexAlpha(palette.accent, palette.dark ? 0.14 : 0.08),
              paddingHorizontal: 5,
              paddingVertical: 1,
              flexShrink: 0,
            }}
          >
            <Text numberOfLines={1} style={{ fontSize: 10, color: palette.accent }}>
              {meta.melosIssueIdentifier}
            </Text>
          </View>
        ) : null}
        <DiffStat additions={totalAdditions} deletions={totalDeletions} palette={palette} />
        {totalChangedFiles > 0 ? (
          <View
            style={{
              borderRadius: 4,
              backgroundColor: withHexAlpha(palette.warning, 0.16),
              paddingHorizontal: 4,
              paddingVertical: 1,
              flexShrink: 0, // 改动原因：MOB001-T03 防止窄屏下变更数标签被挤压；影响范围：MultiRepoWorkspaceSection 顶行
            }}
          >
            <Text style={{ fontSize: 10, color: palette.warning, fontVariant: ["tabular-nums"] }}>
              {totalChangedFiles}M
            </Text>
          </View>
        ) : null}
        {/* 行尾对齐 Atrium：桌面宽屏 hover 原地替换为紧凑操作条；移动/紧凑端常显状态点与方案 A 操作条（+ 与 ···） */}
        <RowTrailingStatusOrActions
          hovered={headerHovered}
          alwaysShowActions={mobileOrCompact} // 改动原因：MOB001-T03 移动/紧凑端常显状态点与 +/···；影响范围：MultiRepoWorkspaceSection
          bucket={overallBucket}
          palette={palette}
          actions={
            <>
              {/* 方案 A：工作区顶行 `+` 打开聚合根（Lead）选智能体/Profile 弹窗，不再强制落入第一个子仓 */}
              <CompactActionIconButton
                iconName="Plus"
                label={`在 ${displayTitle} 新建会话`}
                disabled={creatingRepoKey === workspaceKey}
                minTouchSize={mobileOrCompact ? 36 : undefined} // 改动原因：MOB001-T03 移动/紧凑端保障 >=36px 触控盒；影响范围：MultiRepoWorkspaceSection 顶行
                palette={palette}
                onPress={() => onCreateWorkspaceRootSession(workspace, meta)}
              />
              {!mobileOrCompact ? ( // 改动原因：MOB001-T03 移动/紧凑端收敛为方案 A（+ 与 ···），桌面悬停保留原安全归档快捷按钮；业务背景：减少 390px 窄屏拥挤并降低误触；影响范围：MultiRepoWorkspaceSection 顶行
                <CompactActionIconButton
                  iconName="Archive"
                  label={`安全归档工作区 ${displayTitle}`}
                  palette={palette}
                  onPress={() => onOpenArchiveModal({ workspace, meta })}
                />
              ) : null}
              <CompactActionIconButton
                iconName="MoreHorizontal"
                label={`多仓工作区 ${displayTitle} 操作菜单`}
                minTouchSize={mobileOrCompact ? 36 : undefined} // 改动原因：MOB001-T03 移动/紧凑端保障 >=36px 触控盒；影响范围：MultiRepoWorkspaceSection 顶行
                palette={palette}
                onPress={(e) => onOpenActionMenu({ workspace, meta }, e)}
              />
            </>
          }
        />
      </Pressable>
      {/* 通用外部插件工作区徽标独立紧凑子行（置于多仓顶行下方，不挤占 260px 窄栏与 390px 移动端标题行） */}
      <ExternalBadgeRow
        badges={workspace.externalBadges}
        themeColors={themeColors}
        palette={palette}
        compact={compactLayout}
        workspaceId={workspace.id}
        style={{ paddingLeft: 32, paddingRight: 8, marginBottom: 4 }}
        onPressBadge={
          onOpenExternalBadgePanel
            ? (badge) => onOpenExternalBadgePanel(workspace, badge)
            : undefined
        }
      />
      <CwdConflictBadge
        conflict={cwdConflict}
        workspaceId={workspace.id}
        themeColors={themeColors}
        palette={palette}
        compact={compactLayout}
        style={{ paddingLeft: 32, paddingRight: 8, marginBottom: 4 }}
      />

      {/* L2 层级（MSG-001 Q4 拓扑）：上半区渲染聚合未归位会话树，下半区按子仓分组渲染子仓行及下挂会话树 */}
      {!effectiveWorkspaceCollapsed ? ( // MSG-001：使用含搜索临时展开的 effectiveWorkspaceCollapsed 控制 L2 展示
        <View style={{ paddingLeft: 6, overflow: "visible" }}>
          {visibleUnassigned.map((node, index) => ( // 改动原因：改由未活跃分区可见列表驱动聚合区渲染（挂载点 3）；业务背景：默认折叠非豁免 done 会话；影响范围：MultiRepoWorkspaceSection
            <DirectWorkspaceAgentRow
              key={node.key}
              node={node}
              last={index === visibleUnassigned.length - 1 && !showUnassignedFoldRow} // 改动原因：若尾部挂有折叠条则末项让出树线封口；业务背景：对齐可见列表末端；影响范围：MultiRepoWorkspaceSection
              multiRepos={meta.repos}
              hideRepoBadge={false} // MSG-001：聚合区保留必要标签显示策略
              selectedAgentRow={selectedAgentRow}
              onSelectAgentRow={onSelectAgentRow}
              searchLocked={hasSearchQuery}
              expandedParentAgents={expandedParentAgents}
              collapsedParentAgents={collapsedParentAgents}
              expandedParentWorkspaces={expandedParentWorkspaces}
              collapsedParentWorkspaces={collapsedParentWorkspaces}
              tempExpandedParentKeys={tempExpandedParentKeys} // MSG-001：透传搜索临时展开祖先父会话键集合
              hasSearchQuery={hasSearchQuery} // 透传搜索态标志禁用聚合根区父会话折叠按钮
              tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
              tempExpandedRepoKeys={externalTempExpandedRepoKeys}
              collapsedMultiRepos={collapsedMultiRepos}
              focusedRepoByWorkspace={focusedRepoByWorkspace}
              activeWorkspaceKey={activeWorkspaceKey}
              activeAgentKey={activeAgentKey}
              creatingRepoKey={creatingRepoKey}
              mobileOrCompact={mobileOrCompact} // 改动原因：MOB001-T03 透传移动/紧凑端标志至聚合区会话行；影响范围：MultiRepoWorkspaceSection
              compactLayout={compactLayout}
              themeColors={themeColors}
              palette={palette}
              onOpenWorkspace={onOpenWorkspace}
              onOpenExternalBadgePanel={onOpenExternalBadgePanel}
              onOpenAgent={onOpenAgent}
              onArchiveAgent={onArchiveAgent}
              onCreateWorkspaceSession={onCreateWorkspaceSession}
              onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
              onCreateRepoSession={onCreateRepoSession}
              onOpenActionMenu={onOpenActionMenu}
              onOpenAgentActionMenu={onOpenAgentActionMenu} // 改动原因：MOB001-T03 透传会话操作菜单回调；影响范围：MultiRepoWorkspaceSection
            />
          ))}
          {showUnassignedFoldRow ? ( // 改动原因：挂载点 3 渲染聚合根区方案 A 未活跃会话折叠条；业务背景：REQ-04..08 与 TC-SSF001-09；影响范围：MultiRepoWorkspaceSection
            <InactiveFoldRow
              groupKey={`multi-unassigned:${workspaceKey}`} // 稳定作用域键供局部内存展开态与 E2E 定位
              variant="session" // 聚合区会话粒度文案
              count={unassignedPartition.collapsibleCount} // 非豁免可折叠计数
              expanded={unassignedFoldExpanded} // 局部展开或搜索临时展开态
              disabled={hasSearchQuery} // 搜索态禁用点击防止延迟翻转
              indentLeft={18} // 与 DirectWorkspaceAgentRow paddingLeft=18 严格对齐
              palette={palette} // 当前主题色板
              onToggle={onToggleInactiveGroup} // 点击切换局部内存展开态
            />
          ) : null}

          {repoSessionGroups.map((group) => { // MSG-001 下半区：按 meta.repos 顺序遍历每仓归位分组
            const { repo } = group; // 取出子仓元数据绑定
            const hasSessions = group.agents.length > 0; // 判定该子仓是否存在归位会话（控制左箭头、状态点与下挂树）
            const liveRepo = summaryByRepoId.get(repo.id);
            const branchName = liveRepo?.branch ?? repo.branch;
            const changedFiles = liveRepo?.changedFiles ?? 0;
            const repoColor = worktreeColor(repo.worktreePath || repo.id, palette);
            const isFocused = focusedRepoId === repo.id;
            const repoActionKey = `${workspaceKey}:${repo.id}`;
            const isCreating = creatingRepoKey === repoActionKey;
            const isRepoCollapsed = Boolean(collapsedMultiRepos[repoActionKey]); // 读取持久化子仓折叠态（未记录即默认展开）
            // MSG-001 + SSF-001：搜索命中临时展开命中子仓，未命中子仓保持原折叠态；非搜索态叠加选中会话所属子仓穿透且绝不写 ui-store
            const isRepoTempExpanded = Boolean(
              externalTempExpandedRepoKeys?.has(repoActionKey) || tempExpandedRepoIds.has(repo.id),
            );
            const effectiveRepoCollapsed = hasSearchQuery
              ? (isRepoTempExpanded ? false : isRepoCollapsed) // 搜索态仅命中子仓临时展开，未命中子仓保原态（TC-SSF001-08）
              : (isRepoCollapsed && !activeExpandedRepoKeys.has(repoActionKey)); // 非搜索态允许当前选中子仓渲染期穿透展开
            // MSG-001：有会话子仓聚合整棵子仓会话树的最高紧急状态，折叠时亦能通过状态点感知异常或运行态（TC-MSG001-15）
            const repoBucket = hasSessions
              ? computeAgentTreeUrgentBucket(group.agentForest, true) // 改动原因：改用 sidebar-status 统一树紧急度函数；业务背景：消除本地重复实现；影响范围：MultiRepoWorkspaceSection
              : null;
            const repoFoldExpanded = hasSearchQuery || Boolean(expandedInactiveGroups[`multi-repo:${workspaceKey}:${repo.id}`]); // 改动原因：计算非空子仓未活跃折叠条展开态；业务背景：挂载点 4；影响范围：MultiRepoWorkspaceSection
            const repoPartition =
              hasSessions && !effectiveRepoCollapsed // 改动原因：仅在非空且已展开的子仓执行未活跃分区（空子仓绝不渲染折叠条）；业务背景：REQ-04..08；影响范围：MultiRepoWorkspaceSection
                ? partitionInactiveItems({
                    items: group.agentForest, // 当前子仓归位会话森林
                    isInactive: (node) => isInactiveBucket(resolveAgentNodeEffectiveBucket(node)), // 仅有效桶为 done 的根会话折叠
                    isExempt: (node) => nodeContainsAgentKey(node, activeAgentKey), // 搜索与非搜索复用选中及其祖先豁免
                    expanded: repoFoldExpanded, // 局部展开或搜索临时展开态
                  })
                : null; // 空仓或折叠子仓跳过分区
            const visibleRepoRoots = repoPartition ? repoPartition.visibleItems : []; // 当前子仓可见根会话列表
            const showRepoFoldRow = repoPartition ? repoPartition.showFoldRow : false; // 仅可折叠计数 > 0 时渲染子仓折叠条

            return (
              // MSG-001：每个子仓包裹独立容器并附清晰无障碍分组标签，便于 E2E 按子仓范围断言拓扑归属（TC-MSG001-13..18）；Web 端透出堆叠上下文防相邻子仓遮挡热区（TC-MSG001-17）
              <View
                key={repo.id}
                accessibilityLabel={`子仓分组 ${repo.alias}`}
                style={WEB_SUB_REPO_ROW_STACK_STYLE} // 开放 overflow 且 Web 端设 zIndex: auto，确保子仓箭头与 `+` 扩展热区不被下方兄弟子仓截断
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`子仓 ${repo.alias} 分支 ${branchName}`}
                  onPress={() => {
                    setFocusedRepo(workspaceKey, repo.id);
                    onOpenWorkspace(workspace.ref);
                  }}
                  style={({ pressed }) => [
                    WEB_SUB_REPO_ROW_STACK_STYLE, // 保持子仓行不裁剪负 margin 扩展热区且在 Web 端不新建 z-index: 0 堆叠上下文（TC-MSG001-17）
                    {
                      minHeight: 44, // P1-2：提升子仓行高至 44px 并配合 marginBottom: 2 形成 46px 中心距，使相邻空仓/折叠仓 `+` 与箭头 0px 垂直交叠
                      paddingVertical: 0, // P1-2：由 minHeight: 44 + alignItems: "center" 居中排布，避免额外纵向 padding 撑高行距或破坏 46px 中心距
                      paddingLeft: 18,
                      paddingRight: 8,
                      borderRadius: 6,
                      marginBottom: 2, // P1-2：保留 2px 物理行间距，确保相邻子仓 44px 高按钮间始终保持 >=2px 净空隙
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      backgroundColor: isFocused
                        ? palette.selected
                        : pressed
                          ? palette.pressed
                          : "transparent",
                    },
                  ]}
                >
                  {/* P1-2 + 统一「先图标再箭头」规范：保持 FolderGit2 固定左置在前、条件折叠箭头在右侧（与 sidebar-icon-chevron-order.test.ts 一致），同时保留 44px 行高与 marginVertical: 0 零垂直交叠 */}
                  <View style={[styles.leadingIconCluster, WEB_SUB_REPO_ROW_STACK_STYLE]}>
                    {/* 子仓目录图标固定左置在折叠箭头之前，统一全侧边栏 6 处折叠行「先图标再箭头」对齐规范 */}
                    <Icon name="FolderGit2" size={13} color={repoColor} />
                    {/* MSG-001 P1-2：仅当子仓存在归位会话时在 FolderGit2 右侧渲染折叠箭头，垂直 marginVertical: 0 严格位于 44px 行内零跨行交叠 */}
                    {hasSessions ? (
                      <Pressable
                        accessibilityRole="button" // 声明独立折叠按钮语义供辅助技术与 E2E 定位
                        accessibilityLabel={
                          effectiveRepoCollapsed
                            ? `展开子仓 ${repo.alias} 会话`
                            : `折叠子仓 ${repo.alias} 会话`
                        } // 精确区分展开/折叠与所属子仓名，满足 TC-MSG001-15/17/18 定位契约
                        accessibilityState={{ expanded: !effectiveRepoCollapsed, disabled: hasSearchQuery }} // 搜索临时展开期间声明禁用态
                        disabled={hasSearchQuery} // 搜索态禁用子仓折叠箭头，防清空搜索后持久化态被反转
                        hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }} // 同步保留与 36x44 扩区一致的原生 RN hitSlop；影响范围：子仓折叠按钮
                        onPress={(e) => {
                          e.stopPropagation(); // 阻断冒泡，保证点箭头绝不改写 focusedRepoByWorkspace 或触发工作区导航
                          if (hasSearchQuery) return; // 搜索态早退守卫：绝不调用 toggleMultiRepo 写入 ui-store
                          toggleMultiRepo(repoActionKey); // 持久化切换该子仓折叠态
                        }}
                        style={{
                          width: 36, // MSG-001 TC-17：Web 端真实 DOM 宽度 36 CSS px，覆盖 [-11, +13] 水平测量点
                          height: 44, // MSG-001 TC-17：Web 端真实 DOM 高度 44 CSS px，严格落在 44px 子仓行高内
                          marginHorizontal: -10, // 仅保留横向负外边距抵消扩区占位，维持 16px 视觉宽度不变
                          marginVertical: 0, // P1-2：禁止垂直负外边距，彻底消除与相邻子仓行的垂直热区交叠
                          alignItems: "center", // 将内层 16x20 箭头容器水平居中
                          justifyContent: "center", // 将内层 16x20 箭头容器垂直居中
                          zIndex: 2, // 置于同行底行之上，确保横向扩展点按由箭头承接
                          opacity: hasSearchQuery ? 0.45 : 1, // 搜索禁用态弱化视觉反馈
                        }}
                      >
                        {({ pressed }) => (
                          // MSG-001 TC-17：内层保持原 16x20 视觉尺寸与圆角按压态，避免 36x44 透明触控盒在点击时出现过大背景色块
                          <View
                            style={{
                              width: 16, // 视觉箭头容器保持原 16px 宽
                              height: TITLE_LINE, // 视觉箭头容器保持原 TITLE_LINE(20px) 高
                              borderRadius: 4, // 轻圆角按压高亮反馈，匹配紧凑行内风格
                              alignItems: "center", // 箭头图标水平居中
                              justifyContent: "center", // 箭头图标垂直居中
                              backgroundColor: pressed ? palette.pressed : "transparent", // 仅在 16x20 视觉区域显示按压态
                            }}
                          >
                            <Icon
                              name={effectiveRepoCollapsed ? "ChevronRight" : "ChevronDown"} // 折叠向右、展开向下
                              size={14}
                              color={palette.muted}
                            />
                          </View>
                        )}
                      </Pressable>
                    ) : null}
                  </View>
                  <Text
                    numberOfLines={1}
                    style={{
                      color: palette.foreground,
                      fontSize: 13,
                      fontWeight: isFocused ? "600" : "500",
                      flexShrink: 1,
                      minWidth: 0,
                    }}
                  >
                    {repo.alias}
                  </Text>
                  {repo.role ? (
                    <View
                      style={{
                        borderRadius: 4,
                        borderWidth: 1,
                        borderColor:
                          repo.role === "reference"
                            ? palette.guide
                            : repo.role === "downstream-verify"
                              ? withHexAlpha(palette.warning, 0.6)
                              : withHexAlpha(palette.accent, 0.55),
                        paddingHorizontal: 4,
                        paddingVertical: 1,
                        flexShrink: 0,
                      }}
                    >
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 10,
                          color:
                            repo.role === "reference"
                              ? palette.muted
                              : repo.role === "downstream-verify"
                                ? palette.warning
                                : palette.accent,
                        }}
                      >
                        {repo.role === "reference"
                          ? "只读参考"
                          : repo.role === "downstream-verify"
                            ? "下游回归"
                            : "写主权"}
                      </Text>
                    </View>
                  ) : null}
                  <View
                    style={{
                      flexShrink: 1,
                      minWidth: 24,
                      maxWidth: 74,
                      paddingHorizontal: 4,
                      paddingVertical: 1,
                      borderRadius: 4,
                      borderWidth: 1,
                      borderColor: withHexAlpha(repoColor, 0.55),
                      backgroundColor: withHexAlpha(repoColor, palette.dark ? 0.14 : 0.08),
                    }}
                  >
                    <Text numberOfLines={1} style={{ fontSize: 11, color: repoColor }}>
                      {branchName}
                    </Text>
                  </View>
                  <View style={{ flex: 1, minWidth: 2 }} />
                  {changedFiles > 0 ? (
                    <View
                      style={{
                        borderRadius: 4,
                        backgroundColor: withHexAlpha(palette.warning, 0.16),
                        paddingHorizontal: 5,
                        paddingVertical: 1,
                        flexShrink: 0,
                      }}
                    >
                      <Text
                        numberOfLines={1}
                        style={{ fontSize: 11, color: palette.warning, fontVariant: ["tabular-nums"] }}
                      >
                        {changedFiles} 变更
                      </Text>
                    </View>
                  ) : null}
                  {liveRepo ? (
                    <DiffStat
                      additions={liveRepo.additions}
                      deletions={liveRepo.deletions}
                      palette={palette}
                    />
                  ) : null}
                  {/* MSG-001：有会话子仓在行尾操作按钮左侧展示聚合状态点，保持与行尾触控热区零重叠（TC-MSG001-15/17） */}
                  {hasSessions && repoBucket ? (
                    <View style={{ marginRight: 6, flexShrink: 0 }}>
                      <StatusRing bucket={repoBucket} palette={palette} />
                    </View>
                  ) : null}
                  {/* MRS-001 切片 4C：多仓子仓行挂载「移除服务」入口，marginRight: 10 叠加行 gap: 6 凑足 16px 间距，确保与右侧 `+` 44x44 负外边距热区完全无交叠（TC-MSG001-17） */}
                  <View style={{ marginRight: 10, flexShrink: 0 }}>
                    <CompactActionIconButton
                      iconName="Trash2" // 白名单删除服务图标
                      label={`移除服务 ${repo.alias}`} // 清晰无障碍标签供读屏与 E2E 定位
                      color={palette.muted} // 默认中性柔和色避免过度抢眼
                      minTouchSize={mobileOrCompact ? 36 : undefined} // 改动原因：MOB001-T03 移动/紧凑端统一保障子仓操作按钮 >=36px 触控热区（16px 间距 > 12px 负边距零交叠）；影响范围：MultiRepoWorkspaceSection 子仓行
                      palette={palette} // 透传侧栏色板
                      onPress={() => onRequestDetachRepo({ workspace, meta, repo })} // 打开该子仓的 DetachRepoConfirmModal
                    />
                  </View>
                  {/* P1-1: Paseo 0.18.1 绑定 workspaceId 时宿主可能覆写实际 cwd 为聚合根，标签维持侧栏归属且文案不承诺子仓进程 cwd */}
                  <CompactActionIconButton
                    iconName="Plus"
                    label={`新建归属子仓 ${repo.alias} 的会话（实际 cwd 由宿主工作区决定）`}
                    disabled={isCreating}
                    // 移动端适配：保留 hitSlop={12} 兼容原生 RN，同时通过 touchBox 提供 Web 端真实 44x44 CSS px DOM 触控热区（TC-MSG001-17）；影响范围：多仓子仓行新建会话按钮
                    hitSlop={12}
                    touchBox={{ width: 44, height: 44 }} // MSG-001 TC-17：真实 44x44 CSS px 触控盒 + 负 margin 保持 20px 视觉占位，确保四向 ±21px 均命中 `+`
                    palette={palette}
                    onPress={() => onCreateRepoSession(workspace, repo)}
                  />
                </Pressable>

                {/* MSG-001 + SSF-001：子仓下挂归位会话树（支持未活跃折叠条，非空且未折叠时渲染，强制 hideRepoBadge 隐藏冗余 [alias] 徽标） */}
                {hasSessions && !effectiveRepoCollapsed ? (
                  <View style={{ paddingLeft: 16 }}>
                    {visibleRepoRoots.map((node, index) => ( // 改动原因：改由未活跃分区可见列表驱动子仓会话渲染（挂载点 4）；业务背景：REQ-04..08；影响范围：MultiRepoWorkspaceSection
                      <DirectWorkspaceAgentRow
                        key={node.key}
                        node={node}
                        last={index === visibleRepoRoots.length - 1 && !showRepoFoldRow} // 改动原因：尾部挂有折叠条时末项让出末位标记；业务背景：对齐可见列表末端；影响范围：MultiRepoWorkspaceSection
                        multiRepos={meta.repos}
                        hideRepoBadge={true} // MSG-001：已归位至子仓下展示时隐藏行尾 [alias] 并透传至子分支（TC-MSG001-13）
                        selectedAgentRow={selectedAgentRow}
                        onSelectAgentRow={onSelectAgentRow}
                        searchLocked={hasSearchQuery}
                        expandedParentAgents={expandedParentAgents}
                        collapsedParentAgents={collapsedParentAgents}
                        expandedParentWorkspaces={expandedParentWorkspaces}
                        collapsedParentWorkspaces={collapsedParentWorkspaces}
                        tempExpandedParentKeys={tempExpandedParentKeys} // MSG-001：透传搜索临时展开祖先父会话键集合（TC-MSG001-18）
                        hasSearchQuery={hasSearchQuery} // 透传搜索态标志禁用子仓下挂父会话折叠按钮
                        tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
                        tempExpandedRepoKeys={externalTempExpandedRepoKeys}
                        collapsedMultiRepos={collapsedMultiRepos}
                        focusedRepoByWorkspace={focusedRepoByWorkspace}
                        activeWorkspaceKey={activeWorkspaceKey}
                        activeAgentKey={activeAgentKey}
                        creatingRepoKey={creatingRepoKey}
                        mobileOrCompact={mobileOrCompact} // 改动原因：MOB001-T03 透传移动/紧凑端标志至子仓直属会话行；影响范围：MultiRepoWorkspaceSection
                        compactLayout={compactLayout}
                        themeColors={themeColors}
                        palette={palette}
                        onOpenWorkspace={onOpenWorkspace}
                        onOpenExternalBadgePanel={onOpenExternalBadgePanel}
                        onOpenAgent={onOpenAgent}
                        onArchiveAgent={onArchiveAgent}
                        onCreateWorkspaceSession={onCreateWorkspaceSession}
                        onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
                        onCreateRepoSession={onCreateRepoSession}
                        onOpenActionMenu={onOpenActionMenu}
                        onOpenAgentActionMenu={onOpenAgentActionMenu} // 改动原因：MOB001-T03 透传会话操作菜单回调；影响范围：MultiRepoWorkspaceSection
                      />
                    ))}
                    {showRepoFoldRow && repoPartition ? ( // 改动原因：挂载点 4 渲染子仓内方案 A 未活跃会话折叠条；业务背景：REQ-04..08 与 TC-SSF001-09；影响范围：MultiRepoWorkspaceSection
                      <InactiveFoldRow
                        groupKey={`multi-repo:${workspaceKey}:${repo.id}`} // 稳定子仓作用域键
                        variant="session" // 会话粒度文案
                        count={repoPartition.collapsibleCount} // 非豁免可折叠计数
                        expanded={repoFoldExpanded} // 局部展开或搜索临时展开态
                        disabled={hasSearchQuery} // 搜索态禁用点击
                        indentLeft={18} // 与 DirectWorkspaceAgentRow paddingLeft=18 严格对齐
                        palette={palette} // 当前主题色板
                        onToggle={onToggleInactiveGroup} // 切换该子仓局部折叠态
                      />
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })}
          <PendingAndDetachedMembersSection
            workspaceId={workspace.id}
            pendingMembers={meta.pendingMembers ?? []}
            detachedMembers={meta.detachedMembers ?? []}
            activeRepos={meta.repos}
            isCurrentHost={isCurrentHost}
            palette={palette}
          />
          {(childWorkspaces ?? []).map((childWs, index) => (
            <NestedChildWorkspaceBranch
              key={childWs.scopedKey}
              entry={childWs}
              depth={0}
              continues={[]}
              last={index === (childWorkspaces?.length ?? 0) - 1}
              selectedAgentRow={selectedAgentRow}
              onSelectAgentRow={onSelectAgentRow}
              searchLocked={hasSearchQuery}
              expandedParentAgents={expandedParentAgents}
              collapsedParentAgents={collapsedParentAgents ?? {}}
              expandedParentWorkspaces={expandedParentWorkspaces ?? {}}
              collapsedParentWorkspaces={collapsedParentWorkspaces ?? {}}
              tempExpandedParentKeys={tempExpandedParentKeys}
              tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
              tempExpandedRepoKeys={externalTempExpandedRepoKeys}
              collapsedMultiRepos={collapsedMultiRepos}
              focusedRepoByWorkspace={focusedRepoByWorkspace}
              activeWorkspaceKey={activeWorkspaceKey}
              activeAgentKey={activeAgentKey}
              creatingRepoKey={creatingRepoKey}
              mobileOrCompact={mobileOrCompact}
              compactLayout={compactLayout}
              themeColors={themeColors}
              palette={palette}
              onOpenWorkspace={onOpenWorkspace}
              onOpenExternalBadgePanel={onOpenExternalBadgePanel}
              onOpenAgent={onOpenAgent}
              onArchiveAgent={onArchiveAgent}
              onCreateWorkspaceSession={onCreateWorkspaceSession}
              onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
              onCreateRepoSession={onCreateRepoSession}
              onOpenActionMenu={onOpenActionMenu}
              onOpenAgentActionMenu={onOpenAgentActionMenu}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

/**
 * 尝试经 paseo-bots 统一闭环 RPC 创建本地 Bot 会话：
 * - 返回 "handled"：`status === "created"` 已导航至真实 agentId，或 `status === "error"`/失契约已弹错并禁止降级；
 * - 返回 "fallback"：仅 `status === "fallback"`（宿主 4 类不可用/未注册原文），记录脱敏告警后落入本地直建分支；
 * - 返回 "skip"：本地 Bot、远端 Host 或旧测试环境未注入 RPC 时直接走既有本地路径。
 */
export async function tryUnifiedBotSession(params: {
  readonly bot: BotEntry;
  readonly matchedWs?: { readonly id: string; readonly hostId?: string } | null;
  readonly currentHostId: string | null;
  readonly selfServerId?: string | null;
  readonly resolveSelfServerId?: () => Promise<string | null>;
  readonly requireSelfServerId?: boolean;
  readonly dailyCategory: DailyCategory;
  readonly taskTrack: TaskTrack;
  readonly createBotSession?: (input: CreateBotSessionInput) => Promise<CreateBotSessionOutput>;
  readonly onCreated: (agentId: string, targetHostId: string) => void;
  readonly onError: (message: string) => void;
  readonly warn?: (message: string) => void;
}): Promise<"handled" | "fallback" | "skip"> {
  const {
    bot,
    matchedWs,
    currentHostId,
    selfServerId = null,
    resolveSelfServerId,
    requireSelfServerId = false,
    dailyCategory,
    taskTrack,
    createBotSession,
    onCreated,
    onError,
    warn = (msg) => console.warn(msg),
  } = params;

  if (
    bot.source !== "paseo-bots" ||
    !bot.paseoBotsId ||
    typeof createBotSession !== "function"
  ) {
    return "skip";
  }

  const normalizeServerId = (value: string | null | undefined): string | null =>
    typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

  let confirmedSelfServerId = normalizeServerId(selfServerId);
  if (!confirmedSelfServerId && typeof resolveSelfServerId === "function") {
    try {
      confirmedSelfServerId = normalizeServerId(await resolveSelfServerId());
    } catch {
      confirmedSelfServerId = null;
    }
  }

  const isLocalHostId = (hostId: string | null | undefined): boolean =>
    !hostId || hostId === "local" || (Boolean(confirmedSelfServerId) && hostId === confirmedSelfServerId);

  let targetHostId: string;
  if (confirmedSelfServerId) {
    if (
      (currentHostId && !isLocalHostId(currentHostId)) ||
      (matchedWs && !isLocalHostId(matchedWs.hostId))
    ) {
      return "skip";
    }
    targetHostId =
      (matchedWs && isLocalHostId(matchedWs.hostId) ? matchedWs.hostId : null) ??
      confirmedSelfServerId;
  } else {
    const mustConfirmSelf = requireSelfServerId || typeof resolveSelfServerId === "function";
    const isCurrentLocalOrNull = !currentHostId || currentHostId === "local";
    const isMatchedLocalOrNull = !matchedWs || !matchedWs.hostId || matchedWs.hostId === "local";
    if (mustConfirmSelf || !isCurrentLocalOrNull || !isMatchedLocalOrNull) {
      // 宿主支持 hosts.list 或存在非 "local" Host ID 但本机身份未明时，严禁静默降级或以字面量 "local" 建会话导航。
      onError("无法确认当前本机 Host 身份，请稍后重试");
      return "handled";
    }
    targetHostId = matchedWs?.hostId ?? currentHostId ?? "local";
  }

  const res = await createBotSession({
    botId: bot.paseoBotsId,
    entryId: bot.id,
    ...(matchedWs ? { workspaceId: matchedWs.id } : {}),
    dailyCategory,
    taskTrack,
  });
  if (res?.status === "created" && typeof res.agentId === "string" && res.agentId.length > 0) {
    onCreated(res.agentId, targetHostId);
    return "handled";
  }
  if (res?.status === "error") {
    onError(res.error || "未知错误");
    return "handled";
  }
  if (res?.status === "fallback") {
    warn(
      `[paseo-multi-repo] paseo-bots 统一建会话不可用，已降级为本地直建 (${res.reason}): ${res.detail}`,
    );
    return "fallback";
  }
  onError("paseo-bots 返回结构异常");
  return "handled";
}

/**
 * 构造新建 Bot / 日常会话的 `agents.create` 参数：
 * 刻意省略 `title` 字段，由 Paseo 在用户发送首条消息后自动重命名会话，
 * 并显式写入双轨元数据（`paseo.taskTrack: "daily"` 与 `paseo.dailyCategory`）。
 */
export function buildBotSessionCreateOptions(
  providerModel: string,
  dailyCategory: DailyCategory = "bot",
  taskTrack: TaskTrack = "daily",
): {
  readonly config: { readonly provider: string };
  readonly metadata: Record<string, string>;
} {
  if (taskTrack === "rd") {
    return {
      config: { provider: providerModel },
      metadata: {
        [TASK_TRACK_META_KEY]: "rd",
      },
    };
  }
  return {
    config: { provider: providerModel },
    metadata: {
      [TASK_TRACK_META_KEY]: "daily",
      [DAILY_CATEGORY_META_KEY]: dailyCategory,
    },
  };
}


/**
 * 格式化 Bot 面板内 1 级平铺会话行标题：
 * 会话已紧贴所属 Bot 行下方，有标题时直接展示纯净标题避免重复前缀浪费横宽，
 * 未命名会话统一兜底展示「新会话」。
 */
export function formatBotPanelAgentTitle(agent: Pick<AgentLike, "title">): string {
  return agent.title?.trim() || "新会话";
}

/**
 * 工作区直属根会话行（供多仓工作区直接渲染工作区直属会话与可展开子会话）。
 */
export function DirectWorkspaceAgentRow({
  node,
  last,
  multiRepos,
  hideRepoBadge, // MSG-001：位于子仓分组下方时隐藏冗余 `[alias]` 徽标并透传子分支（CONTRACT-MSG001-05）
  crossSourceBadge,
  botName, // BO-02：可选传入固定 Bots 区所属 Bot 展示名，普通项目与 .paseo-chat 不传保持原样
  selectedAgentRow,
  onSelectAgentRow,
  searchLocked = false,
  expandedParentAgents,
  collapsedParentAgents,
  expandedParentWorkspaces,
  collapsedParentWorkspaces,
  tempExpandedParentKeys, // MSG-001：搜索命中祖先路径时的渲染期临时展开键集合，绝不改写 ui-store
  hasSearchQuery = false,
  tempExpandedWorkspaceKeys,
  tempExpandedRepoKeys,
  collapsedMultiRepos,
  focusedRepoByWorkspace,
  activeWorkspaceKey,
  activeAgentKey,
  creatingRepoKey,
  mobileOrCompact = false, // 改动原因：MOB001-T03 透传移动/紧凑端标志；业务背景：决定行尾常显 ··· 打开操作菜单或桌面 hover 直归档；影响范围：DirectWorkspaceAgentRow
  compactLayout = false,
  compactInBotPanel = false,
  flattenSubSessions = false,
  reserveChevronSlot = false,
  themeColors,
  palette,
  onOpenWorkspace,
  onOpenExternalBadgePanel,
  onOpenAgent,
  onArchiveAgent,
  onCreateWorkspaceSession,
  onCreateWorkspaceRootSession,
  onCreateRepoSession,
  onOpenActionMenu,
  onOpenAgentActionMenu, // 改动原因：MOB001-T03 接收直属会话 ··· 打开操作菜单回调；业务背景：移动端严禁一点即无确认直接归档；影响范围：DirectWorkspaceAgentRow
}: {
  readonly node: AgentTreeNode<SidebarAgentItem>;
  readonly last: boolean;
  readonly multiRepos?: readonly RepoBinding[];
  readonly hideRepoBadge?: boolean; // 可选隐藏子仓徽标，默认 false 保持 .paseo-chat/Bots/聚合区兼容
  readonly crossSourceBadge?: WorkspaceSourceBadge | null;
  readonly botName?: string | null; // BO-02：受管 Bot 工作区非空 title，用于拼接「Bot 名称 · 会话标题」
  readonly selectedAgentRow?: SelectedAgentRowInfo | null;
  readonly onSelectAgentRow?: (agentKey: string, rowIdentity: string) => void;
  readonly searchLocked?: boolean;
  readonly expandedParentAgents: Readonly<Record<string, true>>;
  readonly collapsedParentAgents?: Readonly<Record<string, true>>;
  readonly expandedParentWorkspaces?: Readonly<Record<string, true>>;
  readonly collapsedParentWorkspaces?: Readonly<Record<string, true>>;
  readonly tempExpandedParentKeys?: ReadonlySet<string>; // 可选搜索临时展开父键集合，影响渲染期展开与递归透传
  readonly hasSearchQuery?: boolean;
  readonly tempExpandedWorkspaceKeys?: ReadonlySet<string>;
  readonly tempExpandedRepoKeys?: ReadonlySet<string>;
  readonly collapsedMultiRepos?: Readonly<Record<string, true>>;
  readonly focusedRepoByWorkspace?: Readonly<Record<string, string>>;
  readonly activeWorkspaceKey?: string | null;
  readonly activeAgentKey: string | null;
  readonly creatingRepoKey?: string | null;
  readonly mobileOrCompact?: boolean; // 改动原因：MOB001-T03 声明移动/紧凑端可选标记；影响范围：DirectWorkspaceAgentRow
  readonly compactLayout?: boolean;
  /** Bot 最近会话面板内的紧凑扁平排版：收紧左侧缩进与箭头间距，避免暗色外框突兀。 */
  readonly compactInBotPanel?: boolean;
  /** 严格 1 级平铺（仅 Bot 侧栏传入 true）：隐藏子会话箭头/嵌套树/折叠副文案，仍保留后台 running 状态点透传。 */
  readonly flattenSubSessions?: boolean;
  /** 同面板内存在可展开子会话行时，无子会话行预留等宽箭头槽以对齐标题左边缘。 */
  readonly reserveChevronSlot?: boolean;
  readonly themeColors?: PluginTheme["colors"];
  readonly palette: AtriumPalette;
  readonly onOpenWorkspace?: (ref: WorkspaceRef) => void;
  readonly onOpenExternalBadgePanel?: (workspace: SidebarWorkspaceItem, badge: ExternalWorkspaceBadge) => void;
  readonly onOpenAgent: (ref: AgentRef) => void;
  readonly onArchiveAgent: (agent: SidebarAgentItem) => void;
  readonly onCreateWorkspaceSession?: (workspace: SidebarWorkspaceItem, meta: MultiRepoMeta | null) => void;
  readonly onCreateWorkspaceRootSession?: (workspace: SidebarWorkspaceItem, meta: MultiRepoMeta) => void;
  readonly onCreateRepoSession?: (workspace: SidebarWorkspaceItem, repo: RepoBinding) => void;
  readonly onOpenActionMenu?: (target: WorkspaceActionTarget, event?: PressableTriggerEventLike) => void;
  readonly onOpenAgentActionMenu?: (agent: SidebarAgentItem, event?: PressableTriggerEventLike) => void; // 改动原因：MOB001-T03/P2-1 声明打开直属会话操作菜单回调并透传触发事件；影响范围：DirectWorkspaceAgentRow
}) {
  const [hovered, setHovered] = useState(false);
  const { agent, children } = node;
  const derivedWorkspaces = node.derivedWorkspaces ?? [];
  const crossWorkspaceChildren = node.crossWorkspaceChildren ?? [];
  const hasExpandable =
    children.length > 0 || derivedWorkspaces.length > 0 || crossWorkspaceChildren.length > 0;
  const effectiveHasExpandable = !flattenSubSessions && hasExpandable;
  const { total: combinedTotal, running: combinedRunning } = countNodeCombinedDescendants(node);
  // visibleTitle 在 compactInBotPanel 下保持纯净会话标题或「新会话」（避免重复 Bot 前缀浪费横宽）；
  // displayTitle 保留完整可访问与既有选择语义（BO-02：Bot 名 · 会话标题）。
  const visibleTitle = compactInBotPanel
    ? formatBotPanelAgentTitle(agent)
    : formatDirectAgentRowTitle(agent, botName);
  const displayTitle =
    compactInBotPanel && botName?.trim()
      ? `${botName.trim()} · ${visibleTitle}`
      : visibleTitle;
  const delegatedRepoTotal = node.delegatedRepoDescendantCount ?? 0;
  const delegatedRepoRunning = node.delegatedRepoRunningCount ?? 0;
  const expanded = flattenSubSessions
    ? false
    : isSidebarNodeExpanded({
        key: node.key,
        hasRunningDescendant: combinedRunning > 0 || delegatedRepoRunning > 0,
        explicitExpandedMap: expandedParentAgents,
        explicitCollapsedMap: collapsedParentAgents ?? {},
        tempExpandedKeys: tempExpandedParentKeys,
      });
  const active = isAgentRowActive({
    nodeKey: node.key,
    rowIdentity: node.key,
    isCrossMounted: false,
    activeAgentKey,
    selectedAgentRow,
  });
  const repoAlias = !hideRepoBadge && multiRepos ? matchAgentRepoAlias(agent, multiRepos) : null;
  const caption = flattenSubSessions
    ? null
    : formatSubSessionCaption({
        total: combinedTotal,
        running: combinedRunning,
        expanded,
        delegatedRepoTotal,
        delegatedRepoRunning,
      });
  const captionColor =
    combinedRunning > 0 || delegatedRepoRunning > 0 ? palette.running : palette.muted;
  const urgentBelow = !expanded
    ? mostUrgent(
        computeAgentTreeUrgentBucket(children, true),
        ...derivedWorkspaces.map((d) =>
          computeWorkspaceEntryUrgentBucket(
            d.entry as unknown as UnifiedWorkspaceEntry<SidebarWorkspaceItem, SidebarAgentItem>,
            true,
          ),
        ),
        ...crossWorkspaceChildren.map((c) => computeAgentTreeUrgentBucket([c.node], true)),
      )
    : "done";
  const bucket = mostUrgent(agentBucket(agent), urgentBelow);
  const totalExpandableChildren =
    children.length + derivedWorkspaces.length + crossWorkspaceChildren.length;

  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`会话 ${displayTitle}`} // BO-02：可访问名称同步包含 Bot 名称，避免多 Bot 同名会话难以区分
        onPress={() => {
          onSelectAgentRow?.(node.key, node.key);
          onOpenAgent(agent.ref);
        }}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        style={({ pressed }) => ({
          minHeight: ROW.minHeight,
          paddingVertical: compactInBotPanel ? 6 : ROW.paddingVertical,
          paddingLeft: compactInBotPanel ? 8 : 18,
          paddingRight: compactInBotPanel ? 4 : 8,
          borderRadius: 8,
          borderWidth: 0,
          marginBottom: compactInBotPanel ? 1 : ROW.gap,
          flexDirection: "row",
          alignItems: "flex-start",
          gap: compactInBotPanel ? (effectiveHasExpandable || reserveChevronSlot ? 4 : 6) : 8,
          backgroundColor: active
            ? palette.selected
            : pressed
              ? palette.pressed
              : hovered
                ? palette.hover
                : "transparent",
        })}
      >
        {/* 统一「先图标再箭头」：直属根会话行图标固定左对齐 paddingLeft: 18（Bot 面板紧凑态为 8），与无子会话行及子仓行严格平齐；影响范围：DirectWorkspaceAgentRow 行首布局 */}
        <View
          style={[
            styles.leadingIconCluster,
            compactInBotPanel
              ? { gap: 1, minWidth: effectiveHasExpandable || reserveChevronSlot ? 31 : undefined }
              : undefined,
          ]}
        >
          {/* ProviderMark 置前，避免有子会话时图标右移 24px 误导为下一级缩进 */}
          <ProviderMark provider={agent.provider} palette={palette} />
          {effectiveHasExpandable ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={expanded ? "折叠下级会话" : "展开下级会话"}
              accessibilityState={{ expanded, disabled: hasSearchQuery }}
              disabled={hasSearchQuery}
              // 箭头移至图标右侧后收缩左侧热区（left: 4）防吞噬左侧图标，保留 44px 纵向触控热区与右侧间隙；影响范围：直属会话折叠按钮
              hitSlop={
                compactInBotPanel
                  ? { top: 12, bottom: 12, left: 4, right: 6 }
                  : { top: 12, bottom: 12, left: 4, right: 8 }
              }
              onPress={(e) => {
                e.stopPropagation();
                if (hasSearchQuery) return;
                toggleParentAgent(node.key, expanded);
              }}
              style={{
                width: compactInBotPanel ? 14 : 16,
                height: TITLE_LINE,
                alignItems: "center",
                justifyContent: "center",
                opacity: hasSearchQuery ? 0.45 : 1,
              }}
            >
              <Icon
                name={expanded ? "ChevronDown" : "ChevronRight"}
                size={compactInBotPanel ? 12 : 14}
                color={palette.muted}
              />
            </Pressable>
          ) : null}
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: ROW.lineGap }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: compactInBotPanel ? 4 : 6 }}>
            <Text
              numberOfLines={1}
              style={{
                flex: 1,
                minWidth: 0,
                color: palette.foreground,
                fontSize: 13,
                lineHeight: TITLE_LINE,
                opacity: active ? 1 : 0.9,
              }}
            >
              {visibleTitle}
            </Text>
            {crossSourceBadge ? (
              <View
                style={{
                  borderRadius: 4,
                  borderWidth: 1,
                  borderColor:
                    compactInBotPanel && palette.dark
                      ? withHexAlpha(palette.guide, 0.45)
                      : palette.guide,
                  backgroundColor: palette.hover,
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                }}
              >
                <Text numberOfLines={1} style={{ fontSize: 11, color: palette.accent }}>
                  [{crossSourceBadge.label}]
                </Text>
              </View>
            ) : repoAlias ? (
              <View
                style={{
                  borderRadius: 4,
                  borderWidth: 1,
                  borderColor:
                    compactInBotPanel && palette.dark
                      ? withHexAlpha(palette.guide, 0.45)
                      : palette.guide,
                  backgroundColor: palette.hover,
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                }}
              >
                <Text numberOfLines={1} style={{ fontSize: 11, color: palette.accent }}>
                  [{repoAlias}]
                </Text>
              </View>
            ) : null}
            <RowTrailingStatusOrActions
              hovered={hovered}
              alwaysShowActions={mobileOrCompact} // 改动原因：MOB001-T03 移动/紧凑端无需 hover 即常显状态点与 ···；影响范围：DirectWorkspaceAgentRow
              bucket={bucket}
              palette={palette}
              actions={
                mobileOrCompact ? ( // 改动原因：MOB001-T03 移动端统一常显 ··· 并经 ActionMenu 二次确认归档；业务背景：消除误触直接归档；影响范围：DirectWorkspaceAgentRow
                  <CompactActionIconButton
                    iconName="MoreHorizontal"
                    label={`会话 ${displayTitle} 操作菜单`} // 清晰中文无障碍名（BO-02：同步包含 Bot 名称，保持可访问树唯一性）
                    minTouchSize={36} // 满足 >=36px/dp 触控热区
                    palette={palette}
                    onPress={(e) => onOpenAgentActionMenu?.(agent, e)} // 打开含「归档会话」的 ActionMenu 并透传触发节点供焦点回落
                  />
                ) : (
                  <CompactActionIconButton
                    iconName="Archive"
                    label={`归档会话 ${displayTitle}`} // BO-02：归档按钮标签同步包含 Bot 名称，保持可访问树唯一性
                    palette={palette}
                    onPress={() => onArchiveAgent(agent)}
                  />
                )
              }
            />
          </View>
          {/* MSG-001：仅当存在本地可折叠下级时包 Pressable；若仅有归位子仓后代则渲染纯文本，绝不套无意义折叠按钮（TC-MSG001-14） */}
          {caption ? (
            effectiveHasExpandable ? ( // 存在本地直属后代时保持点击展开/折叠交互
              <Pressable
                // 合并移动端适配：将 59cad13 对直属会话子会话摘要的 hitSlop=8 迁移至 DirectWorkspaceAgentRow；影响范围：直属会话子会话折叠入口
                hitSlop={8}
                disabled={hasSearchQuery}
                accessibilityState={{ disabled: hasSearchQuery }}
                onPress={(e) => {
                  e.stopPropagation();
                  if (hasSearchQuery) return;
                  toggleParentAgent(node.key, expanded);
                }}
                style={{ opacity: hasSearchQuery ? 0.6 : 1 }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 12,
                    color: captionColor, // 本地或子仓归位后代运行态统一高亮
                  }}
                >
                  {caption}
                </Text>
              </Pressable>
            ) : ( // 无本地直属后代但有归位子仓后代时仅展示纯文本副文案
              <Text
                numberOfLines={1} // 单行截断防止影响列表行高
                style={{
                  fontSize: 12, // 对齐可折叠副文案字号
                  color: captionColor, // 归位运行态使用 palette.running，空闲态使用 palette.muted
                }}
              >
                {caption}
              </Text>
            )
          ) : null}
        </View>
      </Pressable>

      {!flattenSubSessions && expanded ? (
        <>
          {children.map((child, index) => (
            <SubAgentBranch
              key={child.key}
              node={child}
              depth={1}
              continues={[false]}
              last={index === totalExpandableChildren - 1}
              parentWorktreeKey={agent.cwd}
              multiRepos={multiRepos}
              hideRepoBadge={hideRepoBadge}
              selectedAgentRow={selectedAgentRow}
              onSelectAgentRow={onSelectAgentRow}
              searchLocked={searchLocked}
              expandedParentAgents={expandedParentAgents}
              collapsedParentAgents={collapsedParentAgents}
              expandedParentWorkspaces={expandedParentWorkspaces}
              collapsedParentWorkspaces={collapsedParentWorkspaces}
              tempExpandedParentKeys={tempExpandedParentKeys}
              hasSearchQuery={hasSearchQuery}
              tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
              tempExpandedRepoKeys={tempExpandedRepoKeys}
              collapsedMultiRepos={collapsedMultiRepos}
              focusedRepoByWorkspace={focusedRepoByWorkspace}
              activeWorkspaceKey={activeWorkspaceKey}
              activeAgentKey={activeAgentKey}
              creatingRepoKey={creatingRepoKey}
              mobileOrCompact={mobileOrCompact} // 改动原因：MOB001-T03 将移动/紧凑端标志透传至子会话行；影响范围：DirectWorkspaceAgentRow
              compactLayout={compactLayout}
              themeColors={themeColors}
              palette={palette}
              onOpenWorkspace={onOpenWorkspace}
              onOpenExternalBadgePanel={onOpenExternalBadgePanel}
              onOpenAgent={onOpenAgent}
              onArchiveAgent={onArchiveAgent}
              onCreateWorkspaceSession={onCreateWorkspaceSession}
              onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
              onCreateRepoSession={onCreateRepoSession}
              onOpenActionMenu={onOpenActionMenu}
              onOpenAgentActionMenu={onOpenAgentActionMenu} // 改动原因：MOB001-T03 透传打开子会话操作菜单回调；影响范围：DirectWorkspaceAgentRow
            />
          ))}
          {derivedWorkspaces.map((derived, index) => (
            <DerivedWorkspaceBranch
              key={`derived:${node.key}:${derived.entry.scopedKey}`}
              attachment={derived as unknown as DerivedWorkspaceAttachment<SidebarWorkspaceItem, SidebarAgentItem>}
              depth={1}
              continues={[false]}
              last={children.length + index === totalExpandableChildren - 1}
              selectedAgentRow={selectedAgentRow}
              onSelectAgentRow={onSelectAgentRow}
              searchLocked={searchLocked}
              expandedParentAgents={expandedParentAgents}
              collapsedParentAgents={collapsedParentAgents ?? {}}
              expandedParentWorkspaces={expandedParentWorkspaces ?? {}}
              collapsedParentWorkspaces={collapsedParentWorkspaces ?? {}}
              tempExpandedParentKeys={tempExpandedParentKeys}
              tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
              tempExpandedRepoKeys={tempExpandedRepoKeys}
              collapsedMultiRepos={collapsedMultiRepos}
              focusedRepoByWorkspace={focusedRepoByWorkspace}
              activeWorkspaceKey={activeWorkspaceKey ?? null}
              activeAgentKey={activeAgentKey}
              creatingRepoKey={creatingRepoKey ?? null}
              mobileOrCompact={mobileOrCompact}
              compactLayout={compactLayout}
              themeColors={themeColors}
              palette={palette}
              onOpenWorkspace={onOpenWorkspace}
              onOpenExternalBadgePanel={onOpenExternalBadgePanel}
              onOpenAgent={onOpenAgent}
              onArchiveAgent={onArchiveAgent}
              onCreateWorkspaceSession={onCreateWorkspaceSession}
              onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
              onCreateRepoSession={onCreateRepoSession}
              onOpenActionMenu={onOpenActionMenu}
              onOpenAgentActionMenu={onOpenAgentActionMenu}
            />
          ))}
          {crossWorkspaceChildren.map((cross, index) => (
            <SubAgentBranch
              key={cross.mountKey}
              hasSearchQuery={hasSearchQuery}
              node={cross.node}
              depth={1}
              continues={[false]}
              last={children.length + derivedWorkspaces.length + index === totalExpandableChildren - 1}
              parentWorktreeKey={cross.sourceWorkspace.directory}
              crossSourceBadge={cross.sourceBadge}
              rowIdentity={cross.mountKey}
              isCrossMounted={true}
              selectedAgentRow={selectedAgentRow}
              onSelectAgentRow={onSelectAgentRow}
              searchLocked={searchLocked}
              expandedParentAgents={expandedParentAgents}
              collapsedParentAgents={collapsedParentAgents}
              expandedParentWorkspaces={expandedParentWorkspaces}
              collapsedParentWorkspaces={collapsedParentWorkspaces}
              tempExpandedParentKeys={tempExpandedParentKeys}
              tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
              tempExpandedRepoKeys={tempExpandedRepoKeys}
              collapsedMultiRepos={collapsedMultiRepos}
              focusedRepoByWorkspace={focusedRepoByWorkspace}
              activeWorkspaceKey={activeWorkspaceKey}
              activeAgentKey={activeAgentKey}
              creatingRepoKey={creatingRepoKey}
              mobileOrCompact={mobileOrCompact}
              compactLayout={compactLayout}
              themeColors={themeColors}
              palette={palette}
              onOpenWorkspace={onOpenWorkspace}
              onOpenExternalBadgePanel={onOpenExternalBadgePanel}
              onOpenAgent={onOpenAgent}
              onArchiveAgent={onArchiveAgent}
              onCreateWorkspaceSession={onCreateWorkspaceSession}
              onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
              onCreateRepoSession={onCreateRepoSession}
              onOpenActionMenu={onOpenActionMenu}
              onOpenAgentActionMenu={onOpenAgentActionMenu}
            />
          ))}
        </>
      ) : null}
    </View>
  );
}

const REMOTE_ARCHIVE_BLOCKED_MESSAGE = "无法确认远程主机的多仓分类，已禁用直接归档"; // 远程分类缺失时，行按钮与点击拦截共用提示

/**
 * 统一列表中的单仓工作区行（含 1 repo 聚合特例）：
 * - 复用现有单仓图标（单主会话用 `ProviderMark`，多会话/空工作区用 `FolderGit2`）
 * - 改动原因：单根分支 Archive 严格仅归档该会话，非单根分支移除紧邻 Plus 的破坏性工作区 Archive，两分支统一渲染 MoreHorizontal 菜单；业务背景：防止单会话卡片与 Plus 旁误删工作区/worktree；影响范围：SingleWorkspaceRow
 */
export function SingleWorkspaceRow({
  workspace,
  meta,
  cwdConflict,
  capabilities,
  agentForest,
  childWorkspaces,
  selectedAgentRow,
  onSelectAgentRow,
  searchLocked = false,
  expandedParentAgents,
  tempExpandedParentKeys, // 改动原因：接收搜索与非搜索选中穿透祖先父会话临时展开键集合；业务背景：单根与多根深层命中展开（TC-SSF001-08/09）；影响范围：SingleWorkspaceRow
  hasSearchQuery, // 改动原因：接收搜索态标志禁用未活跃折叠条交互并临时展开；业务背景：TC-SSF001-08；影响范围：SingleWorkspaceRow
  expandedInactiveGroups, // 改动原因：接收未活跃折叠条局部内存状态；业务背景：多根单仓工作区折叠控制（挂载点 2）；影响范围：SingleWorkspaceRow
  onToggleInactiveGroup, // 改动原因：接收未活跃折叠条切换回调；业务背景：切换多根单仓未活跃会话展开态；影响范围：SingleWorkspaceRow
  collapsedParentAgents,
  expandedParentWorkspaces,
  collapsedParentWorkspaces,
  tempExpandedWorkspaceKeys,
  tempExpandedRepoKeys,
  collapsedMultiRepos,
  focusedRepoByWorkspace,
  activeWorkspaceKey,
  activeAgentKey,
  creatingSession,
  creatingRepoKey,
  createLocked = false, // 改动原因：Spec P1-2 新增快捷创建后置跳转失败 3000ms 可见禁用标记；影响范围：SingleWorkspaceRow 行尾 + 按钮
  mobileOrCompact = false, // 改动原因：MOB001-T03 透传移动/紧凑端标志；业务背景：驱动单主会话与多/空双分支常显 +/··· 并转发至子会话行；影响范围：SingleWorkspaceRow
  compactLayout = false,
  themeColors,
  palette,
  onOpenWorkspace,
  onOpenExternalBadgePanel,
  onOpenAgent,
  onCreateWorkspaceSession,
  onCreateWorkspaceRootSession,
  onCreateRepoSession,
  onOpenActionMenu,
  onArchiveAgent,
  onOpenAgentActionMenu, // 改动原因：MOB001-T03 透传子会话 ··· 打开操作菜单回调；影响范围：SingleWorkspaceRow
}: {
  readonly workspace: SidebarWorkspaceItem;
  readonly meta: MultiRepoMeta | null;
  readonly cwdConflict?: CwdConflictInfo;
  readonly capabilities: WorkspaceCapabilities; // P1-4: 1-repo 聚合工作区保持单仓外观但保留聚合操作菜单
  readonly agentForest: readonly AgentTreeNode<SidebarAgentItem>[];
  readonly childWorkspaces?: readonly UnifiedWorkspaceEntry<SidebarWorkspaceItem, SidebarAgentItem>[];
  readonly selectedAgentRow?: SelectedAgentRowInfo | null;
  readonly onSelectAgentRow?: (agentKey: string, rowIdentity: string) => void;
  readonly searchLocked?: boolean;
  readonly expandedParentAgents: Readonly<Record<string, true>>;
  readonly tempExpandedParentKeys?: ReadonlySet<string>; // 改动原因：声明渲染期临时展开父会话键集合；业务背景：兼顾搜索与选中穿透且绝不写存储；影响范围：SingleWorkspaceRow
  readonly hasSearchQuery: boolean; // 改动原因：声明侧栏是否处于搜索态标志；业务背景：控制折叠条临时展开与禁用态；影响范围：SingleWorkspaceRow
  readonly expandedInactiveGroups: Readonly<Record<string, true>>; // 改动原因：声明未活跃折叠条局部内存状态映射；业务背景：挂载点 2；影响范围：SingleWorkspaceRow
  readonly onToggleInactiveGroup: (groupKey: string) => void; // 改动原因：声明未活跃折叠条切换回调；业务背景：挂载点 2；影响范围：SingleWorkspaceRow
  readonly collapsedParentAgents?: Readonly<Record<string, true>>;
  readonly expandedParentWorkspaces?: Readonly<Record<string, true>>;
  readonly collapsedParentWorkspaces?: Readonly<Record<string, true>>;
  readonly tempExpandedWorkspaceKeys?: ReadonlySet<string>;
  readonly tempExpandedRepoKeys?: ReadonlySet<string>;
  readonly collapsedMultiRepos?: Readonly<Record<string, true>>;
  readonly focusedRepoByWorkspace?: Readonly<Record<string, string>>;
  readonly activeWorkspaceKey: string | null;
  readonly activeAgentKey: string | null;
  readonly creatingSession: boolean;
  readonly creatingRepoKey?: string | null;
  readonly createLocked?: boolean; // 后置 openAgent 失败冷却锁期内为 true，3000ms 后自动恢复
  readonly mobileOrCompact?: boolean; // 改动原因：MOB001-T03 声明移动/紧凑端可选标志；影响范围：SingleWorkspaceRow
  readonly compactLayout?: boolean;
  readonly themeColors?: PluginTheme["colors"];
  readonly palette: AtriumPalette;
  readonly onOpenWorkspace: (ref: WorkspaceRef) => void;
  readonly onOpenExternalBadgePanel?: (workspace: SidebarWorkspaceItem, badge: ExternalWorkspaceBadge) => void;
  readonly onOpenAgent: (ref: AgentRef) => void;
  readonly onCreateWorkspaceSession: (workspace: SidebarWorkspaceItem, meta: MultiRepoMeta | null) => void;
  readonly onCreateWorkspaceRootSession?: (workspace: SidebarWorkspaceItem, meta: MultiRepoMeta) => void;
  readonly onCreateRepoSession?: (workspace: SidebarWorkspaceItem, repo: RepoBinding) => void;
  readonly onOpenActionMenu: (target: WorkspaceActionTarget, event?: PressableTriggerEventLike) => void;
  readonly onArchiveAgent: (agent: SidebarAgentItem) => void;
  readonly onOpenAgentActionMenu?: (agent: SidebarAgentItem, event?: PressableTriggerEventLike) => void; // 改动原因：MOB001-T03/P2-1 声明子会话操作菜单回调并透传触发事件；影响范围：SingleWorkspaceRow
}) {
  const [hovered, setHovered] = useState(false);
  const workspaceKey = toHostScopedKey(workspace.hostId, workspace.id);
  const isLinkedWorktree = workspace.kind === "worktree";
  const worktreeName = isLinkedWorktree
    ? workspace.name || basenameOfPath(workspace.directory)
    : null;
  const resolvedBranch = resolveSingleWorkspaceBranch(workspace, meta); // 改动原因：1-repo 容器优先读 meta.repos[0].branch；业务背景：容器根无 .git 导致 workspace.branch 为空，需展示真实子仓分支（TC-MRS001-15）；影响范围：SingleWorkspaceRow
  const branchLabel = resolveSingleWorkspaceBranchLabel(workspace, meta); // 兜底展示 HEAD
  const colorKey = workspace.directory || workspaceKey;
  const safeChildWorkspaces = childWorkspaces ?? [];

  // 单主 Agent 时保持 Atrium 风格紧凑卡片，直接展示 ProviderMark + 分支 + 子会话/子工作区摘要
  if (agentForest.length === 1) {
    const rootNode = agentForest[0]!;
    const { agent, children } = rootNode;
    const derivedWorkspaces = rootNode.derivedWorkspaces ?? [];
    const crossWorkspaceChildren = rootNode.crossWorkspaceChildren ?? [];
    const { total: combinedTotal, running: combinedRunning } = countNodeCombinedDescendants(rootNode);
    // 统一将 D2 childWorkspaces 纳入单根折叠/计数/运行态判断，对齐 DerivedWorkspaceBranch 并防止树线提前封口
    const runningChildWsCount = safeChildWorkspaces.filter(hasWorkspaceEntryRunningDescendant).length;
    const hasChildWsRunning = runningChildWsCount > 0;
    const hasExpandable = combinedTotal > 0 || safeChildWorkspaces.length > 0;
    const expanded = isSidebarNodeExpanded({
      key: rootNode.key,
      hasRunningDescendant: combinedRunning > 0 || hasChildWsRunning,
      explicitExpandedMap: expandedParentAgents,
      explicitCollapsedMap: collapsedParentAgents ?? {},
      tempExpandedKeys: tempExpandedParentKeys,
    });
    const active =
      isAgentRowActive({
        nodeKey: rootNode.key,
        rowIdentity: rootNode.key,
        isCrossMounted: false,
        activeAgentKey,
        selectedAgentRow,
      }) ||
      (activeWorkspaceKey === workspaceKey && !activeAgentKey);
    const caption = hasExpandable
      ? formatSubSessionCaption({
          total: combinedTotal + safeChildWorkspaces.length,
          running: combinedRunning + runningChildWsCount,
          expanded,
        })
      : null;
    const urgentBelow = !expanded
      ? mostUrgent(
          computeAgentTreeUrgentBucket(children, true),
          ...derivedWorkspaces.map((d) =>
            computeWorkspaceEntryUrgentBucket(
              d.entry as UnifiedWorkspaceEntry<SidebarWorkspaceItem, SidebarAgentItem>,
              true,
            ),
          ),
          ...crossWorkspaceChildren.map((c) => computeAgentTreeUrgentBucket([c.node], true)),
          ...safeChildWorkspaces.map((cw) => computeWorkspaceEntryUrgentBucket(cw, true)),
        )
      : "done";
    const bucket = mostUrgent(
      workspaceBucket(workspace.indicator),
      agentBucket(agent),
      urgentBelow,
    );
    const title = workspace.title?.trim() || agent.title?.trim() || workspace.name;
    const totalExpandableChildren =
      children.length +
      derivedWorkspaces.length +
      crossWorkspaceChildren.length +
      safeChildWorkspaces.length;

    return (
      <View style={{ marginBottom: 2 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`打开会话 ${title}`}
          onPress={() => {
            onSelectAgentRow?.(rootNode.key, rootNode.key);
            onOpenAgent(agent.ref);
          }}
          onPointerEnter={() => setHovered(true)}
          onPointerLeave={() => setHovered(false)}
          style={({ pressed }) => ({
            minHeight: ROW.minHeight,
            paddingVertical: ROW.paddingVertical,
            paddingLeft: 10,
            paddingRight: 8,
            borderRadius: 8,
            marginBottom: ROW.gap,
            flexDirection: "row",
            alignItems: "flex-start",
            gap: 8,
            backgroundColor: active
              ? palette.selected
              : pressed
                ? palette.pressed
                : hovered
                  ? palette.hover
                  : "transparent",
          })}
        >
          {isLinkedWorktree ? <WorktreeBar colorKey={colorKey} dark={palette.dark} /> : null}
          {/* 统一「先图标再箭头」：保留最左侧绝对定位 WorktreeBar 不动，主图标固定左对齐 paddingLeft: 10 与空/多会话单仓行平齐；影响范围：SingleWorkspaceRow 单根分支 */}
          <View style={styles.leadingIconCluster}>
            {/* ProviderMark 置前，确保无子会话行无位移且下级 SubAgentBranch 连接线直落图标下方 */}
            <ProviderMark provider={agent.provider} palette={palette} />
            {hasExpandable ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={expanded ? "折叠下级会话" : "展开下级会话"}
                accessibilityState={{ expanded, disabled: hasSearchQuery }}
                disabled={hasSearchQuery}
                // 箭头移至图标右侧后收缩左侧热区（left: 4）防吞噬左侧图标，保留 44px 纵向触控热区与右侧 8px 间隙；影响范围：单仓根会话折叠按钮
                hitSlop={{ top: 12, bottom: 12, left: 4, right: 8 }}
                onPress={(e) => {
                  e.stopPropagation();
                  if (hasSearchQuery) return;
                  if (tempExpandedParentKeys?.has(rootNode.key)) return;
                  toggleParentAgent(rootNode.key, expanded);
                }}
                style={{
                  width: 16,
                  height: TITLE_LINE,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: hasSearchQuery ? 0.45 : 1,
                }}
              >
                <Icon
                  name={expanded ? "ChevronDown" : "ChevronRight"}
                  size={14}
                  color={palette.muted}
                />
              </Pressable>
            ) : null}
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: ROW.lineGap }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text
                numberOfLines={1}
                style={{
                  flex: 1,
                  minWidth: 0,
                  color: palette.foreground,
                  fontSize: 14,
                  lineHeight: TITLE_LINE,
                  opacity: active ? 1 : 0.85,
                }}
              >
                {title}
              </Text>
              <DiffStat
                additions={workspace.diffStat?.additions}
                deletions={workspace.diffStat?.deletions}
                palette={palette}
              />
              <RowTrailingStatusOrActions
                hovered={hovered}
                alwaysShowActions={mobileOrCompact} // 改动原因：MOB001-T03 移动/紧凑端常显状态点与 +/···；影响范围：SingleWorkspaceRow 单根分支
                bucket={bucket}
                palette={palette}
                actions={
                  <>
                    <CompactActionIconButton
                      iconName="Plus"
                      label={`在 ${title} 新建会话`}
                      disabled={creatingSession || createLocked}
                      minTouchSize={mobileOrCompact ? 36 : undefined} // 改动原因：MOB001-T03 保障移动/紧凑端 >=36px 触控热区；影响范围：SingleWorkspaceRow 单根分支
                      palette={palette}
                      onPress={() => onCreateWorkspaceSession(workspace, meta)}
                    />
                    {/* 改动原因：P0 单会话紧凑卡片严格分离「归档会话」与「归档工作区」；MOB001-T03 移动/紧凑端收敛为方案 A（+ 与 ···），桌面悬停保留原单根快捷归档按钮；影响范围：SingleWorkspaceRow 单根分支 */}
                    {!mobileOrCompact ? (
                      <CompactActionIconButton
                        iconName="Archive"
                        label={`归档会话 ${agent.title?.trim() || agent.provider}`} // 明确标识仅归档当前会话
                        palette={palette}
                        onPress={() => onArchiveAgent(agent)} // 仅触发会话归档，绝不调用工作区归档
                      />
                    ) : null}
                    {/* 改动原因：无论 meta 是否存在均渲染单个 MoreHorizontal 入口；MOB001-T03 透传 singleRootAgent 供菜单区分「归档当前会话」与「安全归档工作区」；影响范围：SingleWorkspaceRow 单根分支 */}
                    <CompactActionIconButton
                      iconName="MoreHorizontal"
                      label={
                        capabilities.showAggregateMenu && meta // 保留 1-repo 聚合工作区原有 aria-label
                          ? `聚合工作区 ${title} 操作菜单` // 聚合工作区菜单文案
                          : `单仓工作区 ${title} 操作菜单` // 改动原因：保留「单仓工作区 ... 操作菜单」供 MRS-001 E2E 精确匹配，同时包含「工作区 ${title} 操作菜单」子串通过单仓归档 AST 守卫；影响范围：SingleWorkspaceRow
                      }
                      minTouchSize={mobileOrCompact ? 36 : undefined} // 改动原因：MOB001-T03 保障移动/紧凑端 >=36px 触控热区；影响范围：SingleWorkspaceRow 单根分支
                      palette={palette}
                      onPress={(e) => onOpenActionMenu({ workspace, meta, singleRootAgent: agent }, e)} // 透传 workspace、可选 meta、单主会话与触发节点（单调用保持 AST 守卫）
                    />
                  </>
                }
              />
            </View>

            {resolvedBranch || isLinkedWorktree ? ( // 改动原因：改用 resolvedBranch 判断是否渲染分支徽章；业务背景：1-repo 容器空/多会话态需依据 meta.repos[0].branch 渲染（TC-MRS001-15）；影响范围：SingleWorkspaceRow 单会话分支
              <WorktreeBadge
                branch={branchLabel}
                worktreeName={worktreeName}
                colorKey={colorKey}
                tone={isLinkedWorktree ? "linked" : "quiet"}
                palette={palette}
              />
            ) : null}
            <ExternalBadgeRow
              badges={workspace.externalBadges}
              themeColors={themeColors}
              palette={palette}
              compact={compactLayout}
              workspaceId={workspace.id}
              onPressBadge={
                onOpenExternalBadgePanel
                  ? (badge) => onOpenExternalBadgePanel(workspace, badge)
                  : undefined
              }
            />
            <CwdConflictBadge
              conflict={cwdConflict}
              workspaceId={workspace.id}
              themeColors={themeColors}
              palette={palette}
              compact={compactLayout}
            />

            {caption ? (
              <Pressable
                hitSlop={8}
                disabled={hasSearchQuery}
                accessibilityState={{ disabled: hasSearchQuery }}
                onPress={(e) => {
                  e.stopPropagation();
                  if (hasSearchQuery) return;
                  if (tempExpandedParentKeys?.has(rootNode.key)) return;
                  toggleParentAgent(rootNode.key, expanded);
                }}
                style={{ opacity: hasSearchQuery ? 0.6 : 1 }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 12,
                    color: combinedRunning > 0 || hasChildWsRunning ? palette.running : palette.muted,
                  }}
                >
                  {caption}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </Pressable>

        {expanded ? (
          <>
            {children.map((child, index) => (
              <SubAgentBranch
                key={child.key}
                node={child}
                depth={0}
                continues={[]}
                last={index === totalExpandableChildren - 1}
                parentWorktreeKey={agent.cwd || workspace.directory}
                selectedAgentRow={selectedAgentRow}
                onSelectAgentRow={onSelectAgentRow}
                searchLocked={searchLocked}
                hasSearchQuery={hasSearchQuery}
                expandedParentAgents={expandedParentAgents}
                collapsedParentAgents={collapsedParentAgents}
                expandedParentWorkspaces={expandedParentWorkspaces}
                collapsedParentWorkspaces={collapsedParentWorkspaces}
                tempExpandedParentKeys={tempExpandedParentKeys}
                tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
                tempExpandedRepoKeys={tempExpandedRepoKeys}
                collapsedMultiRepos={collapsedMultiRepos}
                focusedRepoByWorkspace={focusedRepoByWorkspace}
                activeWorkspaceKey={activeWorkspaceKey}
                activeAgentKey={activeAgentKey}
                creatingRepoKey={creatingRepoKey}
                mobileOrCompact={mobileOrCompact} // 改动原因：MOB001-T03 透传移动/紧凑端标志至单仓下级子会话；影响范围：SingleWorkspaceRow 单根分支
                compactLayout={compactLayout}
                themeColors={themeColors}
                palette={palette}
                onOpenWorkspace={onOpenWorkspace}
                onOpenExternalBadgePanel={onOpenExternalBadgePanel}
                onOpenAgent={onOpenAgent}
                onArchiveAgent={onArchiveAgent}
                onCreateWorkspaceSession={onCreateWorkspaceSession}
                onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
                onCreateRepoSession={onCreateRepoSession}
                onOpenActionMenu={onOpenActionMenu}
                onOpenAgentActionMenu={onOpenAgentActionMenu} // 改动原因：MOB001-T03 透传子会话操作菜单回调；影响范围：SingleWorkspaceRow 单根分支
              />
            ))}
            {derivedWorkspaces.map((derived, index) => (
              <DerivedWorkspaceBranch
                key={`derived:${rootNode.key}:${derived.entry.scopedKey}`}
                attachment={derived as DerivedWorkspaceAttachment<SidebarWorkspaceItem, SidebarAgentItem>}
                depth={0}
                continues={[]}
                last={children.length + index === totalExpandableChildren - 1}
                selectedAgentRow={selectedAgentRow}
                onSelectAgentRow={onSelectAgentRow}
                searchLocked={searchLocked}
                expandedParentAgents={expandedParentAgents}
                collapsedParentAgents={collapsedParentAgents ?? {}}
                expandedParentWorkspaces={expandedParentWorkspaces ?? {}}
                collapsedParentWorkspaces={collapsedParentWorkspaces ?? {}}
                tempExpandedParentKeys={tempExpandedParentKeys}
                tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
                tempExpandedRepoKeys={tempExpandedRepoKeys}
                collapsedMultiRepos={collapsedMultiRepos}
                focusedRepoByWorkspace={focusedRepoByWorkspace}
                activeWorkspaceKey={activeWorkspaceKey}
                activeAgentKey={activeAgentKey}
                creatingRepoKey={creatingRepoKey ?? null}
                createLocked={createLocked}
                mobileOrCompact={mobileOrCompact}
                compactLayout={compactLayout}
                themeColors={themeColors}
                palette={palette}
                onOpenWorkspace={onOpenWorkspace}
                onOpenExternalBadgePanel={onOpenExternalBadgePanel}
                onOpenAgent={onOpenAgent}
                onArchiveAgent={onArchiveAgent}
                onCreateWorkspaceSession={onCreateWorkspaceSession}
                onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
                onCreateRepoSession={onCreateRepoSession}
                onOpenActionMenu={onOpenActionMenu}
                onOpenAgentActionMenu={onOpenAgentActionMenu}
              />
            ))}
            {crossWorkspaceChildren.map((cross, index) => (
              <SubAgentBranch
                key={cross.mountKey}
                node={cross.node}
                depth={0}
                continues={[]}
                last={children.length + derivedWorkspaces.length + index === totalExpandableChildren - 1}
                parentWorktreeKey={cross.sourceWorkspace.directory}
                crossSourceBadge={cross.sourceBadge}
                rowIdentity={cross.mountKey}
                isCrossMounted={true}
                selectedAgentRow={selectedAgentRow}
                onSelectAgentRow={onSelectAgentRow}
                searchLocked={searchLocked}
                hasSearchQuery={hasSearchQuery}
                expandedParentAgents={expandedParentAgents}
                collapsedParentAgents={collapsedParentAgents}
                expandedParentWorkspaces={expandedParentWorkspaces}
                collapsedParentWorkspaces={collapsedParentWorkspaces}
                tempExpandedParentKeys={tempExpandedParentKeys}
                tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
                tempExpandedRepoKeys={tempExpandedRepoKeys}
                collapsedMultiRepos={collapsedMultiRepos}
                focusedRepoByWorkspace={focusedRepoByWorkspace}
                activeWorkspaceKey={activeWorkspaceKey}
                activeAgentKey={activeAgentKey}
                creatingRepoKey={creatingRepoKey}
                mobileOrCompact={mobileOrCompact}
                compactLayout={compactLayout}
                themeColors={themeColors}
                palette={palette}
                onOpenWorkspace={onOpenWorkspace}
                onOpenExternalBadgePanel={onOpenExternalBadgePanel}
                onOpenAgent={onOpenAgent}
                onArchiveAgent={onArchiveAgent}
                onCreateWorkspaceSession={onCreateWorkspaceSession}
                onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
                onCreateRepoSession={onCreateRepoSession}
                onOpenActionMenu={onOpenActionMenu}
                onOpenAgentActionMenu={onOpenAgentActionMenu}
              />
            ))}
            {/* 将 D2 childWorkspaces 纳入 {expanded} 内并与前 3 段连续计算 last，防止单根子分支树线提前封口 */}
            {safeChildWorkspaces.map((childWs, index) => (
              <NestedChildWorkspaceBranch
                key={childWs.scopedKey}
                entry={childWs}
                depth={0}
                continues={[]}
                last={
                  children.length +
                    derivedWorkspaces.length +
                    crossWorkspaceChildren.length +
                    index ===
                  totalExpandableChildren - 1
                }
                selectedAgentRow={selectedAgentRow}
                onSelectAgentRow={onSelectAgentRow}
                searchLocked={searchLocked}
                expandedParentAgents={expandedParentAgents}
                collapsedParentAgents={collapsedParentAgents ?? {}}
                expandedParentWorkspaces={expandedParentWorkspaces ?? {}}
                collapsedParentWorkspaces={collapsedParentWorkspaces ?? {}}
                tempExpandedParentKeys={tempExpandedParentKeys}
                tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
                tempExpandedRepoKeys={tempExpandedRepoKeys}
                collapsedMultiRepos={collapsedMultiRepos}
                focusedRepoByWorkspace={focusedRepoByWorkspace}
                activeWorkspaceKey={activeWorkspaceKey}
                activeAgentKey={activeAgentKey}
                creatingRepoKey={creatingRepoKey ?? null}
                createLocked={createLocked}
                mobileOrCompact={mobileOrCompact}
                compactLayout={compactLayout}
                themeColors={themeColors}
                palette={palette}
                onOpenWorkspace={onOpenWorkspace}
                onOpenExternalBadgePanel={onOpenExternalBadgePanel}
                onOpenAgent={onOpenAgent}
                onArchiveAgent={onArchiveAgent}
                onCreateWorkspaceSession={onCreateWorkspaceSession}
                onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
                onCreateRepoSession={onCreateRepoSession}
                onOpenActionMenu={onOpenActionMenu}
                onOpenAgentActionMenu={onOpenAgentActionMenu}
              />
            ))}
          </>
        ) : null}
      </View>
    );
  }

  // 空单仓（如当前激活工作区）或包含多个根会话的工作区
  const active = activeWorkspaceKey === workspaceKey && !activeAgentKey;
  const title = workspace.title?.trim() || workspace.name;
  const urgentBelow = mostUrgent(
    computeAgentTreeUrgentBucket(agentForest, true),
    ...safeChildWorkspaces.map((cw) => computeWorkspaceEntryUrgentBucket(cw, true)),
  );
  const overallBucket = mostUrgent(workspaceBucket(workspace.indicator), urgentBelow);
  const workspaceFoldExpanded = hasSearchQuery || Boolean(expandedInactiveGroups[`workspace:${workspaceKey}`]); // 改动原因：计算多根单仓工作区未活跃折叠条展开态；业务背景：挂载点 2；影响范围：SingleWorkspaceRow
  const workspacePartition = partitionInactiveItems({ // 改动原因：对多根单仓根会话分区，仅折叠非豁免未活跃会话（agentForest.length === 0 时自然全空零影响）；业务背景：REQ-04..08；影响范围：SingleWorkspaceRow
    items: agentForest, // 已排序单仓根会话森林
    isInactive: (node) => isInactiveBucket(resolveAgentNodeEffectiveBucket(node)), // 仅有效状态桶为 done 的根会话允许折叠
    isExempt: (node) => nodeContainsAgentKey(node, activeAgentKey), // 搜索与非搜索复用当前选中及其祖先豁免
    expanded: workspaceFoldExpanded, // 局部展开或搜索临时展开态
  }); // 结束单仓多根分区
  const visibleRoots = workspacePartition.visibleItems; // 改动原因：导出 visibleRoots 供树线末项衔接与 AST 守卫校验；业务背景：TC-SSF001-09；影响范围：SingleWorkspaceRow
  const showWorkspaceFoldRow = workspacePartition.showFoldRow; // 改动原因：仅可折叠未活跃数 > 0 时渲染 TreeConnectors 折叠条；业务背景：TC-SSF001-09；影响范围：SingleWorkspaceRow

  return (
    <View style={{ marginBottom: 2 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`打开工作区 ${title}`}
        onPress={() => onOpenWorkspace(workspace.ref)}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        style={({ pressed }) => ({
          minHeight: ROW.minHeight,
          paddingVertical: ROW.paddingVertical,
          paddingLeft: 10,
          paddingRight: 8,
          borderRadius: 8,
          marginBottom: ROW.gap,
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          backgroundColor: active
            ? palette.selected
            : pressed
              ? palette.pressed
              : hovered
                ? palette.hover
                : "transparent",
        })}
      >
        {isLinkedWorktree ? <WorktreeBar colorKey={colorKey} dark={palette.dark} /> : null}
        <View style={{ width: 16, height: TITLE_LINE, alignItems: "center", justifyContent: "center" }}>
          <Icon name="FolderGit2" size={14} color={palette.muted} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: ROW.lineGap }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text
              numberOfLines={1}
              style={{
                flex: 1,
                minWidth: 0,
                color: palette.foreground,
                fontSize: 14,
                lineHeight: TITLE_LINE,
                opacity: active ? 1 : 0.85,
              }}
            >
              {title}
            </Text>
            <DiffStat
              additions={workspace.diffStat?.additions}
              deletions={workspace.diffStat?.deletions}
              palette={palette}
            />
            <RowTrailingStatusOrActions
              hovered={hovered}
              alwaysShowActions={mobileOrCompact} // 改动原因：MOB001-T03 移动/紧凑端常显状态点与 +/···；影响范围：SingleWorkspaceRow 非单根分支
              bucket={overallBucket}
              palette={palette}
              actions={
                <>
                  <CompactActionIconButton
                    iconName="Plus"
                    label={`在 ${title} 新建会话`}
                    disabled={creatingSession || createLocked}
                    minTouchSize={mobileOrCompact ? 36 : undefined} // 改动原因：MOB001-T03 保障移动/紧凑端 >=36px 触控热区；影响范围：SingleWorkspaceRow 非单根分支
                    palette={palette}
                    onPress={() => onCreateWorkspaceSession(workspace, meta)}
                  />
                  {/* 改动原因：P1 移除紧邻 Plus 的直接暴露工作区 Archive 按钮，行尾仅保留 Plus 与单个 MoreHorizontal；业务背景：消除新建会话与破坏性归档工作区紧邻误触并统一收纳单仓升级与安全归档入口；影响范围：SingleWorkspaceRow 非单根分支 */}
                  <CompactActionIconButton
                    iconName="MoreHorizontal"
                    label={
                      capabilities.showAggregateMenu && meta // 保留 1-repo 聚合工作区原有 aria-label
                        ? `聚合工作区 ${title} 操作菜单` // 聚合工作区菜单文案
                        : `单仓工作区 ${title} 操作菜单` // 改动原因：保留「单仓工作区 ... 操作菜单」供 MRS-001 E2E 精确匹配，同时包含「工作区 ${title} 操作菜单」子串通过单仓归档 AST 守卫；影响范围：SingleWorkspaceRow
                    }
                    minTouchSize={mobileOrCompact ? 36 : undefined} // 改动原因：MOB001-T03 保障移动/紧凑端 >=36px 触控热区；影响范围：SingleWorkspaceRow 非单根分支
                    palette={palette}
                    onPress={(e) => onOpenActionMenu({ workspace, meta }, e)} // 统一收敛工作区归档与升级并透传触发节点（单调用保持 AST 守卫）
                  />
                </>
              }
            />
          </View>
          {resolvedBranch || isLinkedWorktree ? ( // 改动原因：改用 resolvedBranch 判断是否渲染分支徽章；业务背景：1-repo 容器空/多会话态同样依据 meta.repos[0].branch 展示真实分支（TC-MRS001-15）；影响范围：SingleWorkspaceRow 多/空会话分支
            <WorktreeBadge
              branch={branchLabel}
              worktreeName={worktreeName}
              colorKey={colorKey}
              tone={isLinkedWorktree ? "linked" : "quiet"}
              palette={palette}
            />
          ) : null}
          <ExternalBadgeRow
            badges={workspace.externalBadges}
            themeColors={themeColors}
            palette={palette}
            compact={compactLayout}
            workspaceId={workspace.id}
            onPressBadge={
              onOpenExternalBadgePanel
                ? (badge) => onOpenExternalBadgePanel(workspace, badge)
                : undefined
            }
          />
          <CwdConflictBadge
            conflict={cwdConflict}
            workspaceId={workspace.id}
            themeColors={themeColors}
            palette={palette}
            compact={compactLayout}
          />
        </View>
      </Pressable>

      {visibleRoots.map((rootNode, index) => ( // 改动原因：改由分区可见根会话列表渲染并在存在折叠条时保留竖线穿底延续；业务背景：挂载点 2（TC-SSF001-09）；影响范围：SingleWorkspaceRow
        <SubAgentBranch
          key={rootNode.key}
          node={rootNode}
          depth={0}
          continues={[]}
          last={index === visibleRoots.length - 1 && !showWorkspaceFoldRow && safeChildWorkspaces.length === 0} // 改动原因：末项仅在无尾部折叠条且无子工作区时置 last=true，否则由 InactiveFoldRow 树线封口；业务背景：TC-SSF001-09 真实 TreeConnectors 接续；影响范围：SingleWorkspaceRow
          parentWorktreeKey={workspace.directory}
          selectedAgentRow={selectedAgentRow}
          onSelectAgentRow={onSelectAgentRow}
          searchLocked={searchLocked}
          expandedParentAgents={expandedParentAgents}
          collapsedParentAgents={collapsedParentAgents}
          expandedParentWorkspaces={expandedParentWorkspaces}
          collapsedParentWorkspaces={collapsedParentWorkspaces}
          tempExpandedParentKeys={tempExpandedParentKeys}
          hasSearchQuery={hasSearchQuery}
          tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
          tempExpandedRepoKeys={tempExpandedRepoKeys}
          collapsedMultiRepos={collapsedMultiRepos}
          focusedRepoByWorkspace={focusedRepoByWorkspace}
          activeWorkspaceKey={activeWorkspaceKey}
          activeAgentKey={activeAgentKey}
          creatingRepoKey={creatingRepoKey}
          mobileOrCompact={mobileOrCompact} // 改动原因：MOB001-T03 透传移动/紧凑端标志至多会话分支；影响范围：SingleWorkspaceRow 非单根分支
          compactLayout={compactLayout}
          themeColors={themeColors}
          palette={palette}
          onOpenWorkspace={onOpenWorkspace}
          onOpenExternalBadgePanel={onOpenExternalBadgePanel}
          onOpenAgent={onOpenAgent}
          onArchiveAgent={onArchiveAgent}
          onCreateWorkspaceSession={onCreateWorkspaceSession}
          onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
          onCreateRepoSession={onCreateRepoSession}
          onOpenActionMenu={onOpenActionMenu}
          onOpenAgentActionMenu={onOpenAgentActionMenu} // 改动原因：MOB001-T03 透传会话操作菜单回调；影响范围：SingleWorkspaceRow 非单根分支
        />
      ))}
      {safeChildWorkspaces.map((childWs, index) => (
        <NestedChildWorkspaceBranch
          key={childWs.scopedKey}
          entry={childWs}
          depth={0}
          continues={[]}
          last={index === safeChildWorkspaces.length - 1 && !showWorkspaceFoldRow} // 改动原因：多根单仓尾部存在未活跃会话折叠条时保持末项 D2 竖线穿底衔接，避免在 InactiveFoldRow 前提前封口；业务背景：与上方 SubAgentBranch 末项树线判定一致；影响范围：SingleWorkspaceRow 非单根分支
          selectedAgentRow={selectedAgentRow}
          onSelectAgentRow={onSelectAgentRow}
          searchLocked={searchLocked}
          expandedParentAgents={expandedParentAgents}
          collapsedParentAgents={collapsedParentAgents ?? {}}
          expandedParentWorkspaces={expandedParentWorkspaces ?? {}}
          collapsedParentWorkspaces={collapsedParentWorkspaces ?? {}}
          tempExpandedParentKeys={tempExpandedParentKeys}
          tempExpandedWorkspaceKeys={tempExpandedWorkspaceKeys}
          tempExpandedRepoKeys={tempExpandedRepoKeys}
          collapsedMultiRepos={collapsedMultiRepos}
          focusedRepoByWorkspace={focusedRepoByWorkspace}
          activeWorkspaceKey={activeWorkspaceKey}
          activeAgentKey={activeAgentKey}
          creatingRepoKey={creatingRepoKey ?? null}
          createLocked={createLocked}
          mobileOrCompact={mobileOrCompact}
          compactLayout={compactLayout}
          themeColors={themeColors}
          palette={palette}
          onOpenWorkspace={onOpenWorkspace}
          onOpenExternalBadgePanel={onOpenExternalBadgePanel}
          onOpenAgent={onOpenAgent}
          onArchiveAgent={onArchiveAgent}
          onCreateWorkspaceSession={onCreateWorkspaceSession}
          onCreateWorkspaceRootSession={onCreateWorkspaceRootSession}
          onCreateRepoSession={onCreateRepoSession}
          onOpenActionMenu={onOpenActionMenu}
          onOpenAgentActionMenu={onOpenAgentActionMenu}
        />
      ))}
      {showWorkspaceFoldRow ? ( // 改动原因：挂载点 2 在多根单仓末尾挂载带真实 TreeConnectors(depth=0, continues=[]) 的方案 A 折叠条；业务背景：REQ-04..08 与 TC-SSF001-09；影响范围：SingleWorkspaceRow
        <InactiveFoldRow
          groupKey={`workspace:${workspaceKey}`} // 稳定工作区作用域键
          variant="session" // 会话粒度文案
          count={workspacePartition.collapsibleCount} // 非豁免可折叠计数
          expanded={workspaceFoldExpanded} // 局部展开或搜索临时展开态
          disabled={hasSearchQuery} // 搜索态禁用点击
          treeConnector={{ depth: 0, continues: [] }} // 接入工作区根级树线末端（last=true 自动封口）
          palette={palette} // 当前主题色板
          onToggle={onToggleInactiveGroup} // 切换该工作区局部折叠态
        />
      ) : null}
    </View>
  );
}

/**
 * 统一列表中的单仓项目分组区块：
 * - 分组头展示 `FolderGit2` 图标 + 折叠箭头 + 真实项目名（git 仓库名或非 git 工作区目录名）+ 右侧 `+` 新建工作区按钮（统一「先图标再箭头」消除父级图标比子行靠右的误导）
 * - 展开时缩进渲染组内全部可见单仓工作区行（复用 `SingleWorkspaceRow` 及 P1-2/P1-4 安全门禁与聚合菜单）
 */
function ProjectGroupSection({
  group,
  collapsed,
  hasSearchQuery, // 改动原因：接收搜索态标志，临时展开分组并禁用头折叠按钮防退出搜索后延迟翻转（BO-02 同款）；业务背景：TC-SSF001-08/09；影响范围：ProjectGroupSection
  activeWorkspaceKey, // 改动原因：接收当前选中工作区键用于组内未活跃工作区豁免；业务背景：挂载点 1；影响范围：ProjectGroupSection
  activeAgentKey, // 改动原因：接收当前选中会话键用于组内未活跃工作区豁免；业务背景：挂载点 1；影响范围：ProjectGroupSection
  expandedInactiveGroups, // 改动原因：接收未活跃折叠条局部内存展开态；业务背景：挂载点 1；影响范围：ProjectGroupSection
  onToggleInactiveGroup, // 改动原因：接收未活跃折叠条切换回调；业务背景：挂载点 1；影响范围：ProjectGroupSection
  searchLocked = false,
  mobileOrCompact = false, // 改动原因：MOB001-T03 透传移动/紧凑端标志；业务背景：使项目分组头 `+` 在移动端同步保障 >=36px 触控热区；影响范围：ProjectGroupSection
  palette,
  onToggleCollapse,
  onNewWorkspaceInProject,
  renderWorkspaceEntry,
}: {
  readonly group: UnifiedProjectGroupItem<SidebarWorkspaceItem, SidebarAgentItem>;
  readonly collapsed: boolean;
  readonly hasSearchQuery: boolean; // 改动原因：声明搜索态标志属性；业务背景：TC-SSF001-08/09；影响范围：ProjectGroupSection
  readonly activeWorkspaceKey: string | null; // 改动原因：声明当前选中工作区键属性；业务背景：挂载点 1 选中豁免；影响范围：ProjectGroupSection
  readonly activeAgentKey: string | null; // 改动原因：声明当前选中会话键属性；业务背景：挂载点 1 选中豁免；影响范围：ProjectGroupSection
  readonly expandedInactiveGroups: Readonly<Record<string, true>>; // 改动原因：声明未活跃折叠条局部内存状态映射；业务背景：挂载点 1；影响范围：ProjectGroupSection
  readonly onToggleInactiveGroup: (groupKey: string) => void; // 改动原因：声明未活跃折叠条切换回调；业务背景：挂载点 1；影响范围：ProjectGroupSection
  readonly searchLocked?: boolean;
  readonly mobileOrCompact?: boolean; // 改动原因：MOB001-T03 声明移动/紧凑端可选标志；影响范围：ProjectGroupSection
  readonly palette: AtriumPalette;
  readonly onToggleCollapse: (groupKey: string) => void;
  readonly onNewWorkspaceInProject: (
    group: UnifiedProjectGroupItem<SidebarWorkspaceItem, SidebarAgentItem>,
  ) => void;
  readonly renderWorkspaceEntry: (
    entry: UnifiedWorkspaceEntry<SidebarWorkspaceItem, SidebarAgentItem>,
  ) => ReactNode;
}) {
  const [hovered, setHovered] = useState(false); // 悬停态高亮反馈，对齐其他侧边栏分组头交互
  const effectiveProjectCollapsed = hasSearchQuery ? false : collapsed; // 改动原因：搜索态临时展开项目分组，清空搜索自动恢复原折叠态；业务背景：TC-SSF001-08/09；影响范围：ProjectGroupSection
  const projectFoldExpanded = hasSearchQuery || Boolean(expandedInactiveGroups[`project:${group.groupKey}`]); // 改动原因：计算项目分组内未活跃工作区折叠条展开态；业务背景：挂载点 1；影响范围：ProjectGroupSection
  const projectPartition = partitionInactiveItems({ // 改动原因：分区项目分组内活跃/选中豁免与可折叠未活跃工作区；业务背景：挂载点 1（REQ-04..08）；影响范围：ProjectGroupSection
    items: group.entries, // 当前项目下全部已排序可见工作区
    isInactive: (entry) => isInactiveBucket(resolveWorkspaceEntryEffectiveBucket(entry)), // 仅工作区自身及全量会话均为空闲 done 才折叠
    isExempt: (entry) =>
      entry.scopedKey === activeWorkspaceKey ||
      entry.agents.some((agent) => toHostScopedKey(agent.hostId, agent.id) === activeAgentKey), // 当前选中工作区或其下任一会话选中即豁免折叠
    expanded: projectFoldExpanded, // 局部展开或搜索临时展开态
  }); // 结束项目分组工作区分区

  return (
    <View style={{ marginBottom: 4 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${effectiveProjectCollapsed ? "展开" : "折叠"}项目分组 ${group.displayName}`} // 改动原因：使读屏标签与渲染期有效展开态同步；业务背景：TC-SSF001-09；影响范围：ProjectGroupSection
        accessibilityState={{ expanded: !effectiveProjectCollapsed, disabled: hasSearchQuery }} // 改动原因：搜索态同步声明按钮禁用态；业务背景：TC-SSF001-09；影响范围：ProjectGroupSection
        disabled={hasSearchQuery} // 改动原因：搜索态禁用项目分组头折叠按钮防止退出搜索后延迟翻转（同 BO-02）；业务背景：TC-SSF001-09；影响范围：ProjectGroupSection
        onPress={() => { // 改动原因：添加搜索态首行守卫避免误改持久化折叠状态；业务背景：TC-SSF001-09；影响范围：ProjectGroupSection
          if (hasSearchQuery) return; // 搜索态禁改持久化项目分组折叠态
          onToggleCollapse(group.groupKey); // 非搜索态正常切换项目分组折叠态
        }} // 结束项目分组头点击处理
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        style={({ pressed }) => [
          styles.projectGroupHeader,
          {
            opacity: hasSearchQuery ? 0.45 : 1, // 改动原因：搜索禁用态提供 0.45 弱化视觉反馈（同 BO-02）；业务背景：TC-SSF001-09；影响范围：ProjectGroupSection
            backgroundColor: !hasSearchQuery && pressed
              ? palette.pressed
              : !hasSearchQuery && hovered
                ? palette.hover
                : "transparent",
          },
        ]}
      >
        {/* 统一「先图标再箭头」：项目分组头先渲染 FolderGit2 图标再渲染折叠箭头，确保父级图标严格位于组内单仓行图标左侧；影响范围：ProjectGroupSection 分组头 */}
        <View style={styles.leadingIconCluster}>
          {/* 项目分组图标固定左置（paddingLeft: 8），与子行图标（20px）形成清晰 12px 层级缩进 */}
          <Icon name="FolderGit2" size={14} color={palette.muted} />
          {/* 折叠箭头紧随项目图标右侧，保留原有 13px 尺寸与 muted 配色 */}
          <Icon
            name={effectiveProjectCollapsed ? "ChevronRight" : "ChevronDown"} // 改动原因：按有效折叠态切换箭头方向；业务背景：搜索/选中穿透时同步朝下；影响范围：ProjectGroupSection
            size={13}
            color={palette.muted}
          />
        </View>
        <Text
          numberOfLines={1}
          style={[styles.projectGroupTitle, { color: palette.foreground }]}
        >
          {group.displayName}
        </Text>
        <CompactActionIconButton
          iconName="Plus"
          label={`在 ${group.displayName} 新建工作区`}
          // 合并移动端适配：将 59cad13 对项目分组头新建工作区按钮的 44x44px 触控热区迁移至 main 重构后的 ProjectGroupSection（20x20 + 12*2）；MOB001-T03 补充 Web/RN 真实 >=36px 盒模型；影响范围：单仓项目分组头 `+` 按钮
          hitSlop={12}
          minTouchSize={mobileOrCompact ? 36 : undefined}
          palette={palette}
          onPress={() => onNewWorkspaceInProject(group)}
        />
      </Pressable>

      {!effectiveProjectCollapsed ? ( // 改动原因：使用有效折叠态控制组内工作区与未活跃折叠条显示；业务背景：挂载点 1；影响范围：ProjectGroupSection
        <View style={styles.projectGroupChildren}>
          {/* 改动原因：仅渲染活跃、选中豁免或手动展开的组内工作区；业务背景：挂载点 1；影响范围：ProjectGroupSection */}
          {projectPartition.visibleItems.map((entry) => renderWorkspaceEntry(entry))}
          {projectPartition.showFoldRow ? ( // 改动原因：挂载点 1 渲染项目分组内方案 A 未活跃工作区折叠条；业务背景：REQ-04..08 与 TC-SSF001-09；影响范围：ProjectGroupSection
            <InactiveFoldRow
              groupKey={`project:${group.groupKey}`} // 稳定项目分组作用域键
              variant="workspace" // 工作区粒度文案（「未活跃工作区 · N」）
              count={projectPartition.collapsibleCount} // 非豁免可折叠工作区计数
              expanded={projectFoldExpanded} // 局部展开或搜索临时展开态
              disabled={hasSearchQuery} // 搜索态禁用点击
              indentLeft={10} // 与 SingleWorkspaceRow paddingLeft=10 左对齐
              palette={palette} // 当前主题色板
              onToggle={onToggleInactiveGroup} // 切换本项目分组局部折叠态
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function NativeSidebarSortSync({
  onChange, // 同步已落盘排序模式给侧栏视图。
  settingsRef, // 改动原因：透出实时 SettingsState 引用供工具栏快捷菜单提交乐观锁 revision；业务背景：原生侧栏与设置页复用 submitSidebarSort；影响范围：MultiRepoSidebar.tsx
  onReadyChange, // 改动原因：同步设备文档就绪且非保存中状态；业务背景：控制原生快捷菜单项禁用防重入；影响范围：MultiRepoSidebar.tsx
}: {
  readonly onChange: (mode: SidebarSortMode) => void; // 排序模式变更回调。
  readonly settingsRef?: { current: SettingsState<typeof SidebarSortSettingsSchema> | null }; // 原生设备文档最新快照引用。
  readonly onReadyChange?: (ready: boolean) => void; // 可保存就绪态回调。
}): null { // 在原生侧栏订阅设备排序。
  const settings = useSafeSettings(sidebarSortSettings); // 读取设置页保存后由 SDK 推送的同一文档。
  if (settingsRef) settingsRef.current = settings; // 每次渲染刷新最新快照引用，确保事件回调拿到最新 revision。
  const canSave = settings?.status === "ready" && !settings.saving; // 仅在文档就绪且不在宿主保存中时允许提交。
  useLayoutEffect(() => { // 改动原因：复用 syncNativeSortSettings 在 ready 时同步排序并兜底坏值为 status；业务背景：TC-SSF001-03 统一设置页与侧栏同步口径；影响范围：NativeSidebarSortSync
    syncNativeSortSettings(settings, onChange); // 仅在 ready 时解析合法排序或回退 status 后派发给侧栏视图。
  }, [settings, onChange]); // 设备排序文档或更新回调变化时同步。
  useLayoutEffect(() => { // 同步最新可保存状态给快捷菜单。
    onReadyChange?.(canSave); // 避免文档未就绪或保存期间重复提交。
  }, [canSave, onReadyChange]); // 仅在可保存标志变化时更新。
  useLayoutEffect(() => () => { // 卸载时同步清空持有的设备设置句柄引用。
    if (settingsRef) settingsRef.current = null; // 防止卸载后残留过期句柄。
  }, [settingsRef]); // 仅随引用对象生命周期清理。
  return null; // 不在侧栏布局中占位。
} // 结束原生排序订阅。

/**
 * 统一工作区侧边栏（Wave 3A-3 重构 + 按项目分组恢复）：
 * 1. 合并单仓按项目分组与多仓工作区为单一列表（使用 `buildUnifiedSidebarModel`，移除双板块与空态卡片）
 * 2. 中段工具栏收敛为 40px 紧凑单行（搜索框 + 折叠/展开子会话 + 排序 + 极小手动拼多仓 `+`）
 * 3. 固定置顶区：`.paseo-chat`（有会话时展示 + 新建对话按钮）与 `Bots` 固定入口
 */
export function MultiRepoSidebar({
  theme,
  layout,
  active,
  navigation,
  dismiss, // 改动原因：MOB001-T02 解构宿主抽屉收起回调 dismiss；业务背景：透传至 navigateAndDismiss 与三类创建流在移动/紧凑端导航成功后收起抽屉；影响范围：MultiRepoSidebar 全导航入口
  onOpenCreateScreen,
  onOpenChangesPanel,
  onOpenExternalPanel,
  onOpenBotConfigScreen,
  onOpenDchatTwin,
}: MultiRepoSidebarProps) {
  const palette = useMemo(() => createAtriumPalette(theme.colors), [theme.colors]);
  const uiState = useUiStore();
  const [nativeSortMode, setNativeSortMode] = useState<SidebarSortMode>("status"); // 改动原因：原生冷启动默认采用按状态排序；业务背景：SSF-001 统一冷启动默认排序（DEC-SSF001-01）；影响范围：MultiRepoSidebar.tsx
  const sortMode = Platform.OS === "web" ? uiState.sidebarSortMode : nativeSortMode; // 模型使用当前平台对应的排序偏好。
  const [sortMenuOpen, setSortMenuOpen] = useState(false); // 改动原因：控制工具栏排序快捷菜单弹窗开关；业务背景：工具栏按钮点按呼出四档排序菜单；影响范围：MultiRepoSidebar.tsx
  const [nativeSortReady, setNativeSortReady] = useState(false); // 改动原因：记录原生 sidebar_sort 设备文档是否就绪可写；业务背景：避免未就绪时触发写盘；影响范围：MultiRepoSidebar.tsx
  const [nativeSortBusy, setNativeSortBusy] = useState(false); // 改动原因：记录原生排序提交与失败重载期间锁定状态；业务背景：复用 submitSidebarSort 防重入；影响范围：MultiRepoSidebar.tsx
  const nativeSortInFlightRef = useRef(false); // 改动原因：同渲染期内同步锁定连续点击事件；业务背景：与设置页共享防重入机制；影响范围：MultiRepoSidebar.tsx
  const nativeSortSettingsRef = useRef<SettingsState<typeof SidebarSortSettingsSchema> | null>(null); // 改动原因：持有原生排序文档最新快照供选择事件直接发起乐观锁保存；业务背景：禁止定时器落盘；影响范围：MultiRepoSidebar.tsx
  const isSidebarMountedRef = useRef(false); // 改动原因：追踪侧栏实例挂载态以保护异步保存与重载回调；业务背景：卸载后不触发 Toast 或状态写入；影响范围：MultiRepoSidebar.tsx
  useLayoutEffect(() => { // 改动原因：在提交和卸载阶段同步维护侧栏挂载标记；业务背景：配合 submitSidebarSort 生命周期守卫；影响范围：MultiRepoSidebar.tsx
    isSidebarMountedRef.current = true; // 挂载后允许原生排序提交回调更新状态。
    return () => { isSidebarMountedRef.current = false; }; // 卸载后阻止异步状态写入或重载。
  }, []); // 作用范围仅当前侧栏实例。
  // V4：桌面 Web 最左侧 40px 竖向图标栏 + 侧栏外壳宽度自动收窄/补偿 + 唯一双向可逆原生菜单开关（移动端/紧凑端零 DOM 干预）
  const [globalNavItems, setGlobalNavItems] = useState<readonly GlobalNavRailItem[]>([]);
  const [hostNavAvailable, setHostNavAvailable] = useState(false);
  const [externalPluginActive, setExternalPluginActive] = useState(false);
  const [clickedExternalId, setClickedExternalId] = useState<string | null>(null);
  const lastActiveAgentRef = useRef<AgentRef | null>(null);
  const lastActiveWorkspaceRef = useRef<WorkspaceRef | null>(null);
  const hostNavRailController = useRef<ReturnType<typeof createHostNavRailController> | null>(null);
  const mobileOrCompact = isMobileOrCompact(layout); // 改动原因：MOB001-T03 统一计算移动/紧凑端形态标识；业务背景：驱动 4 组件 5 处行尾常显方案 A 操作条与 >=36px 热区；影响范围：MultiRepoSidebar 全列表渲染
  const hasWebDomAccess = hasWebDom(layout);
  const showGlobalNavRail = hasWebDomAccess && !mobileOrCompact;
  const hostMenuExpanded = uiState.hostNativeMenuExpanded;
  const hideHostNav = showGlobalNavRail && !hostMenuExpanded;

  const activeExternalId = useMemo(() => {
    const domActive = globalNavItems.find((item) => item.active);
    if (domActive) return domActive.id;
    return externalPluginActive ? clickedExternalId : null;
  }, [clickedExternalId, externalPluginActive, globalNavItems]);

  const isExternalActive = externalPluginActive || activeExternalId !== null;
  // 状态 B：外部全局模块激活且未展开原生菜单时，隐藏第二列并收窄宿主侧栏为 40px 让右侧 100% 全铺满
  const isRailOnlyMode = showGlobalNavRail && isExternalActive && !hostMenuExpanded;
  const sidebarShellMode: SidebarShellMode = !showGlobalNavRail
    ? "off"
    : hostMenuExpanded
      ? "native-expanded"
      : isRailOnlyMode
        ? "rail-only"
        : "expanded";

  useEffect(() => {
    if (active.agent) lastActiveAgentRef.current = active.agent;
    if (active.workspace) lastActiveWorkspaceRef.current = active.workspace;
  }, [active.agent, active.workspace]);

  useEffect(() => {
    if (!showGlobalNavRail) {
      // 移动端/紧凑端（含桌面缩窄到 390×844）立即清理所有桌面竖栏 DOM 属性与样式，绝不干预原生抽屉（原生端绝不触碰 DOM polyfill）
      if (hasWebDomAccess) {
        cleanupHostNavRailDom();
      }
      setGlobalNavItems([]);
      setHostNavAvailable(false);
      setExternalPluginActive(false);
      setClickedExternalId(null);
      return;
    }
    const initialHide = !getUiStoreSnapshot().hostNativeMenuExpanded;
    const railCtrl = createHostNavRailController({
      enabled: initialHide,
      shellMode: initialHide ? "expanded" : "native-expanded",
      onItemsChange: (items, available, externalActive) => {
        setGlobalNavItems(items);
        setHostNavAvailable(available);
        setExternalPluginActive(externalActive);
        const domActiveItem = items.find((x) => x.active);
        if (domActiveItem) {
          setClickedExternalId(domActiveItem.id);
        } else if (!externalActive) {
          setClickedExternalId(null);
        }
      },
    });
    hostNavRailController.current = railCtrl;
    return () => {
      hostNavRailController.current = null;
      railCtrl.dispose();
    };
  }, [hasWebDomAccess, showGlobalNavRail]);

  useEffect(() => {
    hostNavRailController.current?.sync({ hideHostNav, shellMode: sidebarShellMode });
  }, [hideHostNav, sidebarShellMode]);

  const selectExternalNavItem = useCallback(
    (item: GlobalNavRailItem, preservePendingDchatNav: boolean): boolean =>
      runExternalNavSelection(item, {
        preservePendingDchatNav: preservePendingDchatNav || !hasWebDomAccess,
        hostGlobal: globalThis as Record<string, unknown>,
        onActivate: (itemId) => {
          setClickedExternalId(itemId);
          setExternalPluginActive(true);
        },
        // 导航路由生效后补扫一次，保持激活态与真实 DOM / pathname 同步
        onRescan: () => {
          queueMicrotask(() => hostNavRailController.current?.rescan());
          setTimeout(() => hostNavRailController.current?.rescan(), 120);
        },
      }),
    [hasWebDomAccess],
  );

  const handleSelectExternalNavItem = useCallback(
    (item: GlobalNavRailItem) => {
      selectExternalNavItem(item, false);
    },
    [selectExternalNavItem],
  );

  const quickCreateLockUntilRef = useRef<Map<string, number>>(new Map()); // 改动原因：MOB001-T02/Spec P1-2 新增 #8 快捷创建 3000ms 同 key 防重送锁；业务背景：仅后置 openAgent 抛错时 3 秒内禁重发创建 RPC；影响范围：handleCreateRepoSession 与 handleCreateWorkspaceSession
  const inFlightQuickCreateRef = useRef<{ readonly key: string; readonly token: number } | null>(null); // 改动原因：Standards P1-1 同步快捷创建所有权锁；业务背景：独立于弹窗 creatingRepoKey，防同渲染双击且不被弹窗取消误杀；影响范围：#8 双快捷入口
  const quickCreateTokenSeqRef = useRef(0); // 快捷创建单调请求令牌序列，防止旧请求释放新请求所有权
  const quickCreateLockTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map()); // 暂存各 key 自动恢复定时器，便于覆盖与组件卸载清理
  const isMountedRef = useRef(true); // 改动原因：Spec P1-2/P2-1 追踪侧边栏挂载状态；业务背景：阻断卸载后晚回包写状态、新建 3000ms 锁或回落焦点；影响范围：快捷创建与焦点恢复
  const paseo = usePaseo();
  const configuredHosts = useSafeHosts();
  const listMultiRepoWorkspaces = useRpc(listMultiRepoWorkspacesRpc);
  const resolveGitProjects = useRpc(resolveGitProjectsRpc); // 批量探测单仓工作区目录真实 Git 归属项目名
  const retryPlanningSession = useRpc(retryPlanningSessionRpc);
  const startAiSessionPlanning = useRpc(startAiSessionPlanningRpc);
  const listBotsAndTeams = useRpc(listBotsAndTeamsRpc);
  const getDchatTwinSidebarSummary = useRpc(getDchatTwinSidebarSummaryRpc);
  const createBot = useRpc(createBotRpc);
  const createBotSession = useRpc(createBotSessionRpc);
  const updateBot = useRpc(updateBotRpc);
  const getMelosWatchBindings = useRpc(getMelosWatchBindingsRpc);
  const getExternalTaskFeed = useRpc(getExternalTaskFeedRpc);
  const requestExternalTaskOpen = useRpc(requestExternalTaskOpenRpc);
  const startingTaskFlowRef = useRef(false);
  const retryingPlanningKeysRef = useRef<Set<string>>(new Set());
  const dchatTwinOpenSeqRef = useRef(0);
  const queryClient = useQueryClient();
  const toast = useToast();

  // 聚合读取 Bots 快照（兼容单测 stub 返回空对象）
  const botsTeamsQuery = useQuery({
    queryKey: BOTS_TEAMS_QUERY_KEY,
    queryFn: () => listBotsAndTeams({}),
    staleTime: 30_000,
  });
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [drawerBot, setDrawerBot] = useState<BotEntry | null>(null);
  const [updatingBotTrack, setUpdatingBotTrack] = useState(false);
  const [createBotOpen, setCreateBotOpen] = useState(false);
  const [submittingBot, setSubmittingBot] = useState(false);
  const handleSelectSortMode = useCallback( // 改动原因：定义工具栏排序菜单项选择处理器，立即关闭菜单并按平台分支保存偏好；业务背景：Web 写 ui-store、Native 复用 submitSidebarSort；影响范围：MultiRepoSidebar.tsx
    (nextMode: SidebarSortMode) => { // 接收用户选择的排序方式枚举。
      setSortMenuOpen(false); // 选中后立即关闭排序菜单。
      if (Platform.OS === "web") { // Web 端沿用 ui-store localStorage 同步持久化路径。
        setSidebarSortMode(nextMode); // 立即应用排序并持久化保存。
        return; // 结束 Web 分支。
      } // 结束平台判断。
      void submitSidebarSort(nativeSortSettingsRef.current, nextMode, { // 原生端直接通过 SDK 独立文档与 revision 乐观锁保存。
        isMountedRef: isSidebarMountedRef, // 卸载后中止状态更新与重载。
        inFlightRef: nativeSortInFlightRef, // 防止同渲染期内连点重复提交。
        onBusyChange: setNativeSortBusy, // 同步提交锁定态给菜单选项。
        onSaveError: () => toast.error("侧栏排序保存失败，请重试"), // 保存失败时提示用户重试。
      }); // 结束原生排序提交。
    }, // 结束排序选择回调。
    [toast], // 仅依赖 toast 实例，其余均通过 ref 与模块动作访问。
  ); // 结束 handleSelectSortMode。

  // 解析当前安装 Host ID（多 Host 未明时 fail-closed 返回 null）
  const hostDirectoryQuery = useQuery({
    queryKey: ["multiRepo", "hostDirectory"],
    queryFn: async () => {
      if (typeof paseo.hosts?.list !== "function") return null;
      return paseo.hosts.list();
    },
    staleTime: 60_000,
  });
  const currentHostId = useMemo(
    () =>
      resolveCurrentHostId({
        selfServerId: hostDirectoryQuery.data?.self?.serverId ?? null,
        hosts: hostDirectoryQuery.data?.hosts ?? configuredHosts,
      }),
    [configuredHosts, hostDirectoryQuery.data],
  );
  // 只使用当前侧栏已确认的 self，不允许在点击后另查主机并沿用旧空绑定。
  const assistantHostId = hostDirectoryQuery.data?.self?.serverId?.trim() || null;
  // 两个视图共用本机只读摘要，切换视图不重建订阅。
  const dchatTwinSummaryQuery = useQuery({
    queryKey: [...DCHAT_TWIN_SUMMARY_QUERY_KEY, assistantHostId],
    enabled: Boolean(assistantHostId),
    queryFn: async () => {
      try {
        const res = await getDchatTwinSidebarSummary({});
        return res && res.version === 1 && Array.isArray(res.urgentItems) ? res : null;
      } catch {
        return null;
      }
    },
    staleTime: 30_000,
    refetchInterval: 30_000,
    retry: false,
  });
  const canCreateAssistantSession = !!assistantHostId && isPersonalAssistantBindingReady();
  const currentHostIdRef = useRef(assistantHostId);
  currentHostIdRef.current = assistantHostId;
  // QA T1：Paseo useAgents() 快照不含 pendingPermissions，通过宿主真实 SDK 实时订阅当前 Host 审批态
  const [livePendingPermissionsByKey, setLivePendingPermissionsByKey] = useState<
    Readonly<Record<string, number>>
  >({});
  // QA T5：新建/直达个人助理失败时的面板内持久化可见错误提示（避免 Toast 自动消失导致无反馈）
  const [assistantActionError, setAssistantActionError] = useState<string | null>(null);

  useEffect(() => {
    setAssistantActionError(null);
    if (!assistantHostId) {
      setLivePendingPermissionsByKey({});
      return;
    }
    return subscribeHostAgentPendingPermissions(
      paseo,
      assistantHostId,
      setLivePendingPermissionsByKey,
    );
  }, [assistantHostId, paseo]);

  const webCompactFocusEnabled = hasWebDom(layout) && layout?.compact === true; // 改动原因：MOB001-T03 判定 Web/compact 焦点回落与 Escape 关闭守卫；业务背景：原生端即使有 polyfill 也不触达 DOM；影响范围：ActionMenu 打开/关闭/Escape 监听

  const [searchQuery, setSearchQuery] = useState("");
  const [expandedInactiveGroups, setExpandedInactiveGroups] = useState<Readonly<Record<string, true>>>({}); // 改动原因：新增未活跃折叠条纯局部内存展开态（绝不写 ui-store/localStorage/ui_state）；业务背景：每次重启自动还原默认折叠（REQ-04..08）；影响范围：MultiRepoSidebar.tsx
  const toggleInactiveGroup = useCallback((groupKey: string) => { // 改动原因：定义单作用域未活跃折叠条展开/收起切换处理器；业务背景：仅更新组件局部内存状态；影响范围：4 处 InactiveFoldRow 挂载点
    setExpandedInactiveGroups((prev) => { // 基于前一映射不可变切换目标键
      if (prev[groupKey]) { // 已展开时移除键恢复默认折叠
        const next = { ...prev }; // 浅拷贝状态映射
        delete next[groupKey]; // 删去当前作用域展开标记
        return next; // 返回更新后的折叠映射
      } // 结束收起分支
      return { ...prev, [groupKey]: true }; // 写入 true 展开当前作用域未活跃条目
    }); // 结束状态更新
  }, []); // 无外部依赖保持引用稳定
  const [menuTarget, setMenuTarget] = useState<SidebarActionMenuTarget | null>(null);
  const menuTriggerRef = useRef<WebFocusableElementLike | null>(null); // 改动原因：MOB001-T03 暂存 Web/compact 下打开 ActionMenu 前的触发元素；业务背景：菜单取消/Escape/非跳转动作关闭后准确回落焦点；影响范围：ActionMenu
  const restoreFocusOnCloseRef = useRef(false); // 改动原因：MOB001-T03 标记本次关闭是否需要回落焦点；业务背景：打开二级弹窗或导航跳转时抑制回落防抢焦；影响范围：ActionMenu
  const preserveTriggerRef = useRef(false); // 改动原因：P2-1 标记菜单快捷创建关窗期间暂存触发节点；业务背景：待创建/跳转结果明确留栏或离栏后再恢复或释放焦点；影响范围：ActionMenu
  const menuOpenRef = useRef(false); // 改动原因：P2-1 同步记录 ActionMenu 开闭态；业务背景：重开菜单时阻断先前挂起的延迟焦点恢复抢焦；影响范围：scheduleTriggerFocusRestore
  const focusRestoreRafRef = useRef<number | null>(null); // 改动原因：P2-1 保存挂起的 rAF 焦点恢复句柄；业务背景：卸载或重开菜单时取消；影响范围：ActionMenu
  const focusRestoreTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null); // 改动原因：P2-1 保存挂起的宏任务焦点恢复定时器；业务背景：卸载或重开菜单时取消；影响范围：ActionMenu
  const wasMenuOpenRef = useRef(false); // 改动原因：MOB001-T03 追踪 menuTarget 开->关状态跳变；业务背景：确保在 React 提交 Modal 关闭后再触发 focus()；影响范围：ActionMenu

  const cancelPendingFocusRestore = useCallback(() => { // 改动原因：P2-1 统一取消尚未执行的 rAF/宏任务焦点恢复；业务背景：组件卸载、重开菜单或确认跳离时避免残留任务抢焦；影响范围：ActionMenu
    if (focusRestoreRafRef.current !== null) {
      const win = (globalThis as WebDomGlobalBridge).window; // 安全读取可选浏览器 cancelAnimationFrame
      win?.cancelAnimationFrame?.(focusRestoreRafRef.current); // 取消挂起动画帧回调
      focusRestoreRafRef.current = null; // 清空帧句柄
    }
    if (focusRestoreTimerRef.current !== null) {
      clearTimeout(focusRestoreTimerRef.current); // 取消挂起宏任务定时器
      focusRestoreTimerRef.current = null; // 清空定时器句柄
    }
  }, []);

  const scheduleTriggerFocusRestore = useCallback( // 改动原因：P2-1 延迟回落焦点至 Modal 卸载及同 tick RNW 遮罩抢焦之后；业务背景：修复真机/Chrome 点击遮罩后焦点留在底部面板背景的竞争；影响范围：Web/compact 焦点管理
    (trigger: WebFocusableElementLike | null) => {
      cancelPendingFocusRestore(); // 每次调度前先清理上一笔未决恢复任务
      if (!hasWebDom(layout) || layout?.compact !== true || !trigger) return; // 仅在 Web/compact 且存在触发节点时才安排恢复
      const runRestore = () => {
        focusRestoreTimerRef.current = null; // 清空当前已触发定时器句柄
        if (!isMountedRef.current || menuOpenRef.current || trigger.isConnected === false) return; // 校验未卸载、菜单未重开且触发节点仍在 DOM
        trigger.focus?.(); // 精准回落焦点到原触发按钮
      };
      const win = (globalThis as WebDomGlobalBridge).window; // 经桥接安全读取 window
      if (typeof win?.requestAnimationFrame === "function") {
        focusRestoreRafRef.current = win.requestAnimationFrame(() => { // 等待一帧 Modal 卸载提交后再进宏任务越过同步遮罩抢焦
          focusRestoreRafRef.current = null;
          if (!isMountedRef.current || menuOpenRef.current) return; // 若帧间已卸载或重开菜单则中止
          focusRestoreTimerRef.current = setTimeout(runRestore, 0);
        });
        return;
      }
      focusRestoreTimerRef.current = setTimeout(runRestore, 0); // 无 rAF 宿主（如 Node 单测）直接走宏任务延迟回落
    },
    [cancelPendingFocusRestore, layout],
  );

  const closeActionMenu = useCallback( // 改动原因：MOB001-T03/P2-1 统一收口 ActionMenu 关闭与焦点回落意向标记；业务背景：支持快捷创建先关窗再按结果留栏恢复或离栏抑制；影响范围：ActionMenu
    ({ restoreFocus, preserveTrigger = false }: { readonly restoreFocus: boolean; readonly preserveTrigger?: boolean }) => {
      menuOpenRef.current = false; // 同步置为关闭态，允许后续延迟恢复生效
      if (!restoreFocus) { // 若将打开二级弹窗或导航跳转，按需保留或清空触发节点引用
        restoreFocusOnCloseRef.current = false; // 阻断关窗后置 effect 立即调度 focus()
        preserveTriggerRef.current = preserveTrigger; // 快捷创建留栏/离栏未决期间暂存触发引用
        if (!preserveTrigger) {
          menuTriggerRef.current = null; // 释放节点引用避免内存滞留
          cancelPendingFocusRestore(); // 确认跳转或打开二级弹窗时取消任何挂起焦点恢复
        }
      } else {
        preserveTriggerRef.current = false; // 普通取消/Escape/非跳转动作按标准路径收口
        if (webCompactFocusEnabled && menuTriggerRef.current) { // 仅 Web/compact 门控下且已捕获触发元素时标记关闭后回落
          restoreFocusOnCloseRef.current = true; // 交由关窗提交后的 useEffect 调度延迟 focus()
        }
      }
      setMenuTarget(null); // 触发 Modal 由开转关，驱使焦点回落 effect 在卸载弹窗后生效
      setMenuDetachPickerOpen(false); // 关闭菜单时联动重置「移除服务」二级展开态，防止下次打开任何菜单残留展开状态
    },
    [cancelPendingFocusRestore, webCompactFocusEnabled],
  );

  const handleOpenActionMenu = useCallback( // 改动原因：MOB001-T03/P2-1 封装工作区操作菜单打开器；业务背景：在 Web/compact 下先于 state 更新优先从事件 currentTarget 捕获触发按钮并取消挂起回落；影响范围：MultiRepoWorkspaceSection 与 SingleWorkspaceRow
    (target: WorkspaceActionTarget, event?: PressableTriggerEventLike) => {
      cancelPendingFocusRestore(); // 重开菜单时取消上一轮未执行的焦点恢复
      menuOpenRef.current = true; // 同步标记菜单处于打开态
      preserveTriggerRef.current = false; // 清除上一次快捷创建遗留的保留标记
      menuTriggerRef.current = captureWebCompactTriggerElement(layout, event); // 原生端短路返回 null，Web/compact 优先记下原 ··· 按钮节点
      restoreFocusOnCloseRef.current = Boolean(menuTriggerRef.current); // 仅成功捕获有效节点时预设可回落标志
      setMenuDetachPickerOpen(false); // 切换菜单目标时同步清零成员选择器展开态
      setMenuTarget(target); // 写入新工作区菜单目标打开弹窗
    },
    [cancelPendingFocusRestore, layout],
  );

  const handleOpenAgentActionMenu = useCallback( // 改动原因：MOB001-T03/P2-1 新增直属/子会话操作菜单打开器；业务背景：在 Web/compact 下优先捕获触发按钮并取消挂起回落；影响范围：DirectWorkspaceAgentRow 与 SubAgentBranch
    (agent: SidebarAgentItem, event?: PressableTriggerEventLike) => {
      cancelPendingFocusRestore(); // 重开菜单时取消上一轮未执行的焦点恢复
      menuOpenRef.current = true; // 同步标记菜单处于打开态
      preserveTriggerRef.current = false; // 清除上一次快捷创建遗留的保留标记
      menuTriggerRef.current = captureWebCompactTriggerElement(layout, event); // 原生端短路返回 null，Web/compact 优先记下原 ··· 按钮节点
      restoreFocusOnCloseRef.current = Boolean(menuTriggerRef.current); // 仅成功捕获有效节点时预设可回落标志
      setMenuDetachPickerOpen(false); // 确保会话菜单不沿用工作区菜单的成员选择器展开态
      setMenuTarget({ kind: "agent", agent }); // 写入会话操作菜单目标打开弹窗
    },
    [cancelPendingFocusRestore, layout],
  );

  useEffect(() => { // 改动原因：MOB001-T03 为 Web/compact 下的 ActionMenu 绑定全局 Escape 键关闭监听；业务背景：监听归属 globalThis.window，受 webCompactFocusEnabled 门控保证原生端绝对不触碰 window；影响范围：ActionMenu 键盘可访问性
    if (!menuTarget || !webCompactFocusEnabled) return; // 菜单未开或非 Web/compact 时直接退出，避免空挂全局监听
    const win = (globalThis as WebDomGlobalBridge).window; // 通过安全桥接读取 window，符合跨端 AST 审计
    if (!win || typeof win.addEventListener !== "function" || typeof win.removeEventListener !== "function") {
      return; // 宿主环境无完整监听接口时安全降级退出
    }
    const handleKeyDown = (event: WebEscapeEventLike) => {
      if (event.key !== "Escape") return; // 仅响应 Escape 键关闭菜单，放行其他键盘输入
      event.preventDefault?.(); // 阻止浏览器或外层抽屉的默认 Escape 行为
      event.stopPropagation?.(); // 阻断冒泡，防止单次按 Escape 同时关掉外层侧栏抽屉
      closeActionMenu({ restoreFocus: true }); // 按 Escape 取消菜单并回落焦点到原触发按钮
    };
    win.addEventListener("keydown", handleKeyDown); // 菜单打开期间绑定全局 keydown 监听
    return () => {
      win.removeEventListener?.("keydown", handleKeyDown); // 菜单关闭、布局切离 Web/compact 或组件卸载时以同一引用解绑，防止泄漏
    };
  }, [closeActionMenu, menuTarget, webCompactFocusEnabled]);

  useEffect(() => { // 改动原因：MOB001-T03/P2-1 在 ActionMenu 由开转关且 Modal 提交卸载后延迟调度焦点回落；业务背景：避让同 tick 遮罩抢焦并校验 isConnected !== false；影响范围：Web/compact 焦点管理
    const isOpen = Boolean(menuTarget);
    menuOpenRef.current = isOpen; // 同步最新开关状态供挂起定时器检查
    if (wasMenuOpenRef.current && !isOpen) { // 仅在菜单由打开态转关闭态的提交后执行回落
      const trigger = menuTriggerRef.current; // 取出此前捕获的触发节点
      const shouldRestore = restoreFocusOnCloseRef.current; // 读取本次关闭是否允许回落（二级弹窗/跳转场景已被设为 false）
      const shouldPreserveTrigger = preserveTriggerRef.current; // 读取是否由菜单快捷创建暂存触发引用
      preserveTriggerRef.current = false; // 复位单次关窗保留标记
      restoreFocusOnCloseRef.current = false; // 复位焦点回落意向标记
      if (!shouldPreserveTrigger) {
        menuTriggerRef.current = null; // 常规关闭立即清零引用，防止后续重渲染重复聚焦
      }
      if (shouldRestore && webCompactFocusEnabled && trigger && trigger.isConnected !== false) { // 原生隔离 + DOM 存活双重守卫
        scheduleTriggerFocusRestore(trigger); // 经 rAF/setTimeout(0) 越过遮罩抢焦竞争后精准回落焦点
      }
    }
    wasMenuOpenRef.current = isOpen; // 更新上一轮菜单开闭状态快照
  }, [menuTarget, scheduleTriggerFocusRestore, webCompactFocusEnabled]);
  const [attachTarget, setAttachTarget] = useState<MultiRepoWorkspaceTarget | null>(null); // 改动原因：使用必含 meta 的多仓目标类型；业务背景：确保挂载兄弟仓仅作用于聚合工作区；影响范围：MultiRepoSidebar
  const [detachTarget, setDetachTarget] = useState<{
    readonly workspace: SidebarWorkspaceItem;
    readonly meta: MultiRepoMeta;
    readonly repo: RepoBinding;
  } | null>(null); // 改动原因：持有当前待移除服务弹窗目标（MRS-001 切片 4C）；业务背景：驱动 DetachRepoConfirmModal 显隐与归档跳转；影响范围：MultiRepoSidebar
  const [archiveTarget, setArchiveTarget] = useState<MultiRepoWorkspaceTarget | null>(null); // 改动原因：使用必含 meta 的多仓目标类型；业务背景：多仓与单仓归档弹窗分离管理；影响范围：MultiRepoSidebar
  const [singleArchiveTarget, setSingleArchiveTarget] = useState<SidebarWorkspaceItem | null>(null); // 改动原因：新增单仓/linked worktree 安全归档确认弹窗目标态；业务背景：取代无确认直调 SDK archive()；影响范围：MultiRepoSidebar
  const [upgradeTarget, setUpgradeTarget] = useState<SidebarWorkspaceItem | null>(null); // 改动原因：持有当前待升级的原生单仓工作区目标（MRS-001 T4-B）；业务背景：驱动 UpgradeToMultiRepoModal 显隐；影响范围：MultiRepoSidebar
  const [menuDetachPickerOpen, setMenuDetachPickerOpen] = useState(false); // 改动原因：控制多仓操作菜单内「移除服务」成员选择子列表展开态（MRS-001 切片 4C）；业务背景：从工作区菜单按目标服务打开 DetachRepoConfirmModal；影响范围：MultiRepoSidebar 操作菜单弹窗
  const [createSessionTarget, setCreateSessionTarget] = useState<CreateSessionTarget | null>(null); // 控制多仓新建会话选智能体/Profile 弹窗目标与开关
  const [creatingRepoKey, setCreatingRepoKey] = useState<string | null>(null); // 仅归属 CreateSessionModal 提交态，与快捷创建所有权隔离
  const [quickCreatingKey, setQuickCreatingKey] = useState<string | null>(null); // 派生自 inFlightQuickCreateRef 的快捷创建在途 UI 忙碌键
  const [quickCreateLockedKeys, setQuickCreateLockedKeys] = useState<Readonly<Record<string, true>>>({}); // 后置 openAgent 失败 3000ms 可见禁用映射表
  const [openingChat, setOpeningChat] = useState(false);
  const [creatingBotId, setCreatingBotId] = useState<string | null>(null);
  const inFlightBotSessionRef = useRef(false); // 同步防重入锁：避免快速双击 Bot `+` 在 React 状态刷新前并发冷起两个 Agent 进程
  const [openingAssistantSession, setOpeningAssistantSession] = useState(false);
  const inFlightAssistantSessionRef = useRef<number | null>(null); // 同步令牌防重入锁：避免快速双击个人助理「新建会话」并发冷起多个 Hermes 会话
  const assistantRequestSeqRef = useRef(0); // S2：单调递增请求序号，切换主机/手动改绑/卸载后使旧异步回包失效
  const pendingCreatedAssistantRef = useRef<{
    readonly hostId: string;
    readonly agentId: string;
    readonly intent?: DailyCategory;
  } | null>(null); // S4：创建成功但后置导航抛错时暂存已创建 ID，重试仅打开不重复建单
  const [abandonEmptyTarget, setAbandonEmptyTarget] = useState<MultiRepoWorkspaceTarget | null>(null); // 防误删空多仓二次确认弹窗目标
  const [unlockPlanningTarget, setUnlockPlanningTarget] = useState<MultiRepoWorkspaceTarget | null>(null); // 跳过拉仓解锁对话确认弹窗目标

  // Spec P1-2：仅在快捷创建后置 openAgent 抛错时激活同 key 3000ms 可见禁用，并在到期或卸载时自动恢复/清理定时器
  const scheduleQuickCreatePostNavLock = useCallback((actionKey: string) => {
    if (!isMountedRef.current) return; // 卸载后严禁再写入锁定状态或新建 3000ms 恢复定时器
    const existingTimer = quickCreateLockTimersRef.current.get(actionKey);
    if (existingTimer) clearTimeout(existingTimer);
    setQuickCreateLockedKeys((prev) => (prev[actionKey] ? prev : { ...prev, [actionKey]: true }));
    const timer = setTimeout(() => {
      quickCreateLockTimersRef.current.delete(actionKey);
      if (!isMountedRef.current) return; // 卸载后到期禁止写回 React 状态
      setQuickCreateLockedKeys((prev) => {
        if (!prev[actionKey]) return prev;
        const next = { ...prev };
        delete next[actionKey];
        return next;
      });
    }, QUICK_CREATE_LOCK_MS);
    quickCreateLockTimersRef.current.set(actionKey, timer);
  }, []);

  useEffect(() => {
    isMountedRef.current = true; // 支持 StrictMode 重复挂载时恢复挂载标志
    const timers = quickCreateLockTimersRef.current;
    return () => { // 侧边栏卸载时先置卸载标志再清理全部尚未触发的定时器与挂起焦点任务
      isMountedRef.current = false; // 阻断晚回包继续写 React 状态、建锁计时器或恢复焦点
      cancelPendingFocusRestore(); // 卸载时取消挂起的 rAF/setTimeout 焦点恢复任务
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, [cancelPendingFocusRestore]);

  // 借助 groupBy 投影从 SDK 公开 Hook 实时提取工作区与 Agent 字段（兼容 0.22.0+ 无项目独立工作区 project/project* 为 null）
  // 仅将归一化后的 externalBadges（而非整份 w.metadata）纳入 groupBy 键，避免高频字段（如 multiRepo.reviewedHashes）触发侧栏重算抖动
  const workspaceGroups = useWorkspaces({
    where: visibleWorkspace,
    orderBy: ["createdAt", "desc"],
    groupBy: (w) => {
      const rawMeta = (w as { readonly metadata?: Readonly<Record<string, unknown>> }).metadata;
      const externalBadges = extractExternalWorkspaceBadges(rawMeta);
      const taskFlowMeta: Record<string, string> = {};
      if (rawMeta) {
        for (const key of [
          "paseo.taskTrack",
          "paseo.dailyCategory",
          "melos.issueId",
          "melos.issueIdentifier",
          "melosIssueId",
          "melosIssueIdentifier",
          "botId",
          "paseo.botId",
          "paseoBotsId",
          "botName",
        ]) {
          const val = rawMeta[key];
          if (typeof val === "string" && val.trim().length > 0) {
            taskFlowMeta[key] = val.trim();
          }
        }
      }
      const hasTaskFlowMeta = Object.keys(taskFlowMeta).length > 0;
      return JSON.stringify({
        id: w.id,
        hostId: w.hostId,
        projectId: w.projectId ?? "",
        projectKey: w.project?.key ?? null,
        projectDisplayName: w.projectDisplayName ?? "",
        projectRootPath: w.projectRootPath ?? "",
        directory: w.directory,
        projectKind: w.projectKind,
        kind: w.kind,
        name: w.name,
        title: w.title,
        branch: w.branch,
        indicator: w.indicator,
        diffStat: w.diffStat,
        createdAt: w.createdAt,
        lastPromptAt: w.lastPromptAt,
        ...(w.background ? { background: true } : {}),
        ...(w.archivingAt ? { archivingAt: w.archivingAt } : {}),
        parentWorkspace: w.parentWorkspace ? { id: w.parentWorkspace.id, key: w.parentWorkspace.key } : null,
        ...(externalBadges.length > 0 ? { externalBadges } : {}),
        ...(hasTaskFlowMeta ? { metadata: taskFlowMeta } : {}),
      });
    },
  });

  const workspaces = useMemo<SidebarWorkspaceItem[]>(() => {
    const items: SidebarWorkspaceItem[] = [];
    for (const group of workspaceGroups) {
      const ref = group.items[0];
      if (!ref) continue;
      try {
        const parsed = JSON.parse(group.key) as Omit<SidebarWorkspaceItem, "ref"> & {
          projectKey?: string | null;
        };
        const resolvedProjectKey =
          parsed.projectKey ?? (parsed.projectId ? `${parsed.hostId}:${parsed.projectId}` : null);
        items.push({
          ...parsed,
          ref,
          project: resolvedProjectKey ? { key: resolvedProjectKey } : undefined,
        });
      } catch {
        // 忽略异常投影项
      }
    }
    return items;
  }, [workspaceGroups]);

  // P1-2：单独投影 background=true 的 directory 工作区，仅在任务流构建前经受管 Bot 白名单合并，仓库树过滤保持原样
  const backgroundWorkspaceGroups = useWorkspaces({
    where: (w: PluginWorkspaceSnapshot) =>
      !w.archivingAt && w.background === true && (!w.kind || w.kind === "directory"),
    orderBy: ["createdAt", "desc"],
    groupBy: (w) => {
      const rawMeta = (w as { readonly metadata?: Readonly<Record<string, unknown>> }).metadata;
      const externalBadges = extractExternalWorkspaceBadges(rawMeta);
      const taskFlowMeta: Record<string, string> = {};
      if (rawMeta) {
        for (const key of [
          "paseo.taskTrack",
          "paseo.dailyCategory",
          "melos.issueId",
          "melos.issueIdentifier",
          "melosIssueId",
          "melosIssueIdentifier",
          "botId",
          "paseo.botId",
          "paseoBotsId",
          "botName",
        ]) {
          const val = rawMeta[key];
          if (typeof val === "string" && val.trim().length > 0) {
            taskFlowMeta[key] = val.trim();
          }
        }
      }
      const hasTaskFlowMeta = Object.keys(taskFlowMeta).length > 0;
      return JSON.stringify({
        id: w.id,
        hostId: w.hostId,
        projectId: w.projectId ?? "",
        projectKey: w.project?.key ?? null,
        projectDisplayName: w.projectDisplayName ?? "",
        projectRootPath: w.projectRootPath ?? "",
        directory: w.directory,
        kind: w.kind,
        name: w.name,
        title: w.title,
        branch: w.branch,
        indicator: w.indicator,
        diffStat: w.diffStat,
        createdAt: w.createdAt,
        lastPromptAt: w.lastPromptAt,
        background: true,
        parentWorkspace: w.parentWorkspace ? { id: w.parentWorkspace.id, key: w.parentWorkspace.key } : null,
        ...(externalBadges.length > 0 ? { externalBadges } : {}),
        ...(hasTaskFlowMeta ? { metadata: taskFlowMeta } : {}),
      });
    },
  });

  const backgroundWorkspaces = useMemo<SidebarWorkspaceItem[]>(() => {
    const items: SidebarWorkspaceItem[] = [];
    for (const group of backgroundWorkspaceGroups) {
      const ref = group.items[0];
      if (!ref) continue;
      try {
        const parsed = JSON.parse(group.key) as Omit<SidebarWorkspaceItem, "ref"> & {
          projectKey?: string | null;
        };
        const resolvedProjectKey =
          parsed.projectKey ?? (parsed.projectId ? `${parsed.hostId}:${parsed.projectId}` : null);
        items.push({
          ...parsed,
          ref,
          project: resolvedProjectKey ? { key: resolvedProjectKey } : undefined,
        });
      } catch {
        // 忽略异常投影项
      }
    }
    return items;
  }, [backgroundWorkspaceGroups]);

  const agentGroups = useAgents({
    where: visibleAgent,
    orderBy: ["createdAt", "asc"],
    groupBy: (a) =>
      JSON.stringify({
        id: a.id,
        hostId: a.hostId,
        workspaceId: a.workspaceId,
        provider: a.provider,
        model: a.model, // 透传 PluginAgentSnapshot 独立 model 字段，供 resolveDefaultProviderModel 与弹窗默认预选提取真实历史模型
        status: a.status,
        title: a.title,
        cwd: a.cwd,
        requiresAttention: a.requiresAttention,
        attentionReason: a.attentionReason,
        parentAgent: a.parentAgent ? { id: a.parentAgent.id, key: a.parentAgent.key, hostId: a.parentAgent.hostId } : null,
        parentAgentId: a.parentAgentId,
        ...(a.background ? { background: true } : {}),
        ...((a as { internal?: boolean }).internal === true ? { internal: true } : {}),
        archivedAt: (a as { archivedAt?: string | null }).archivedAt ?? null,
        // 兼容可选的当前轮起点；不以创建时间或最后活跃时间兜底。
        currentTurnStartedAt: "currentTurnStartedAt" in a && typeof a.currentTurnStartedAt === "string"
          ? a.currentTurnStartedAt : undefined,
        pendingPermissionsCount: Array.isArray((a as { pendingPermissions?: readonly unknown[] }).pendingPermissions)
          ? (a as { pendingPermissions?: readonly unknown[] }).pendingPermissions!.length
          : 0,
        labels: a.labels,
        metadata: a.metadata,
        createdAt: a.createdAt,
        lastActivityAt: a.lastActivityAt,
      }),
  });

  const agents = useMemo<SidebarAgentItem[]>(() => {
    const items: SidebarAgentItem[] = [];
    for (const group of agentGroups) {
      const ref = group.items[0];
      if (!ref) continue;
      try {
        const parsed = JSON.parse(group.key) as Omit<SidebarAgentItem, "ref">;
        items.push({ ...parsed, ref });
      } catch {
        // 忽略异常投影项
      }
    }
    return items;
  }, [agentGroups]);

  // 借助 groupBy 投影从 SDK 公开 Hook 提取全部项目快照（供分组名称/类型兜底与分组头 `+` 复用 ProjectRef）
  const projectGroups = useProjects({
    orderBy: ["displayName", "asc"],
    groupBy: (pr) =>
      JSON.stringify({
        hostId: pr.hostId,
        displayName: pr.displayName,
        rootPath: pr.rootPath,
        kind: pr.kind,
      }),
  });
  const { projectSnapshots, projectSnapshotByScopedId, projectRefByKey, projectRefByScopedId } = useMemo(() => {
    const snapshots: ProjectSnapshotLike[] = [];
    const snapshotByScopedId = new Map<string, ProjectSnapshotLike>(); // 改动原因：建立按 Host+ProjectId 索引的项目快照表（MRS-001 T4-B）；业务背景：O(1) 读取项目 kind 供原生单仓升级入口资格判定；影响范围：MultiRepoSidebar
    const byKey = new Map<string, ProjectRef>();
    const byScopedId = new Map<string, ProjectRef>();
    for (const group of projectGroups) {
      let parsed: {
        readonly hostId: string;
        readonly displayName?: string;
        readonly rootPath?: string;
        readonly kind?: string;
      };
      try {
        parsed = JSON.parse(group.key) as typeof parsed;
      } catch {
        continue; // 忽略异常项目投影项
      }
      for (const ref of group.items) {
        const scopedProjectId = toHostScopedKey(ref.hostId, ref.id); // 构造宿主隔离项目键
        byKey.set(ref.key, ref);
        byScopedId.set(scopedProjectId, ref);
        const snapshot: ProjectSnapshotLike = {
          id: ref.id,
          hostId: ref.hostId,
          key: ref.key,
          displayName: parsed.displayName,
          rootPath: parsed.rootPath,
          kind: parsed.kind === "directory" ? "directory" : "git", // 映射宿主项目类型供无 git 目录回退判定
        }; // 组装项目快照
        snapshots.push(snapshot); // 追加至项目快照列表
        snapshotByScopedId.set(scopedProjectId, snapshot); // 写入快速查询表
      }
    }
    return {
      projectSnapshots: snapshots,
      projectSnapshotByScopedId: snapshotByScopedId,
      projectRefByKey: byKey,
      projectRefByScopedId: byScopedId,
    };
  }, [projectGroups]);

  // 仅向当前安装 Host 查询多仓元数据，避免跨 Host ID 混用
  const currentHostWorkspaceIds = useMemo(
    () =>
      currentHostId
        ? workspaces
            .filter((w) => w.hostId === currentHostId)
            .map((w) => w.id)
            .sort()
        : [],
    [currentHostId, workspaces],
  );
  const workspaceIdsKey = useMemo(
    () => currentHostWorkspaceIds.join(","),
    [currentHostWorkspaceIds],
  );

  const multiRepoQuery = useQuery({
    queryKey: [
      ...MULTI_REPO_WORKSPACES_QUERY_KEY,
      "list",
      currentHostId ?? "unknown",
      workspaceIdsKey,
    ],
    queryFn: () => listMultiRepoWorkspaces({ workspaceIds: currentHostWorkspaceIds }),
    enabled: Boolean(currentHostId) && currentHostWorkspaceIds.length > 0,
    staleTime: 60_000, // 已有顶层 watchTopologySubscription 实时失效缓存，延长 staleTime 减少焦点切换重复全量分页拉取
  });

  // 兜底只读投影本机 smartspace-bridge/melos-watch-state.json（fail-open，仅返回安全单号映射）
  const melosWatchBindingsQuery = useQuery({
    queryKey: ["multiRepo", "melosWatchBindings", currentHostId ?? "unknown"],
    queryFn: () => getMelosWatchBindings({}),
    enabled: Boolean(currentHostId),
    staleTime: 30_000,
  });

  // Phase B2：只读拉取并按 Host+代次隔离订阅外部任务源（如 Melos 全空间活跃单），fail-open 不影响既有任务流
  const externalTaskFeedQuery = useQuery({
    queryKey: ["multiRepo", "externalTaskFeed", currentHostId ?? "unknown"],
    queryFn: () => getExternalTaskFeed({}),
    enabled: Boolean(currentHostId),
    staleTime: 30_000,
    refetchInterval: 30_000,
  });
  const externalTaskFeedHostRef = useRef<{ hostId: string | null; generation: number }>({
    hostId: currentHostId,
    generation: currentHostId ? 1 : 0,
  });
  if (externalTaskFeedHostRef.current.hostId !== currentHostId) {
    externalTaskFeedHostRef.current = {
      hostId: currentHostId,
      generation: externalTaskFeedHostRef.current.generation + 1,
    };
  }
  const externalTaskFeedGeneration = externalTaskFeedHostRef.current.generation;

  const [pushedExternalTasks, setPushedExternalTasks] = useState<{
    hostId: string;
    generation: number;
    receivedAtMs: number;
    items: readonly ExternalTaskFeedItem[];
  } | null>(null);
  const [externalTaskFeedSubStatus, setExternalTaskFeedSubStatus] = useState<{
    hostId: string;
    generation: number;
    status: ExternalTaskFeedSubscriptionStatus;
  } | null>(null);
  const handleExternalTaskFeedEvent = useCallback(
    (hostId: string, generation: number, items: readonly ExternalTaskFeedItem[]) => {
      const current = externalTaskFeedHostRef.current;
      if (!isMountedRef.current || current.hostId !== hostId || current.generation !== generation) {
        return;
      }
      setPushedExternalTasks({ hostId, generation, receivedAtMs: Date.now(), items });
    },
    [],
  );
  const handleExternalTaskFeedStatusChange = useCallback(
    (hostId: string, generation: number, status: ExternalTaskFeedSubscriptionStatus) => {
      const current = externalTaskFeedHostRef.current;
      if (!isMountedRef.current || current.hostId !== hostId || current.generation !== generation) {
        return;
      }
      setExternalTaskFeedSubStatus((prev) =>
        prev?.hostId === hostId && prev.generation === generation && prev.status === status
          ? prev
          : { hostId, generation, status },
      );
    },
    [],
  );
  const externalTasks = useMemo(() => {
    const queryItems = externalTaskFeedQuery.data?.items;
    const queryUpdatedAtMs = externalTaskFeedQuery.dataUpdatedAt;
    const currentStatus =
      externalTaskFeedSubStatus?.hostId === currentHostId &&
      externalTaskFeedSubStatus.generation === externalTaskFeedGeneration
        ? externalTaskFeedSubStatus.status
        : "connecting";
    const subscriptionAvailable =
      currentStatus === "connecting" || currentStatus === "live";
    // 推送仅在当前 Host + 当前订阅代次、订阅可用且不比 Query 旧时生效；关闭/报错或切换 Host 后必须回到当前 Host 最新 Query。
    if (
      subscriptionAvailable &&
      pushedExternalTasks?.hostId === currentHostId &&
      pushedExternalTasks.generation === externalTaskFeedGeneration &&
      pushedExternalTasks.receivedAtMs > queryUpdatedAtMs
    ) {
      return pushedExternalTasks.items;
    }
    return Array.isArray(queryItems) ? queryItems : undefined;
  }, [
    currentHostId,
    externalTaskFeedGeneration,
    externalTaskFeedQuery.data,
    externalTaskFeedQuery.dataUpdatedAt,
    externalTaskFeedSubStatus,
    pushedExternalTasks,
  ]);

  const multiRepoMap = useMemo(() => {
    const map = new Map<string, MultiRepoMeta>();
    if (!currentHostId) return map;
    for (const item of multiRepoQuery.data?.workspaces ?? []) {
      map.set(toHostScopedKey(currentHostId, item.workspaceId), item.meta);
    }
    return map;
  }, [currentHostId, multiRepoQuery.data]);

  // 监听仍处于 creating 态的规划/Lead 会话：任务流模式不挂载 MultiRepoWorkspaceSection，需在顶层订阅防滞留
  const creatingPlanningWorkspaceIds = useMemo(() => {
    if (!currentHostId || !multiRepoQuery.data) return [];
    const aliveIds = new Set(currentHostWorkspaceIds);
    const ids: string[] = [];
    for (const item of multiRepoQuery.data.workspaces) {
      if (!aliveIds.has(item.workspaceId)) continue;
      const isCreating =
        item.meta.planningSession?.status === "creating" ||
        item.meta.devLeadSession?.status === "creating";
      if (!isCreating) continue;
      if (
        uiState.sidebarViewMode === "tasks" ||
        (item.meta.planningPhase ?? "ready") === "ready"
      ) {
        ids.push(item.workspaceId);
      }
    }
    return ids;
  }, [currentHostId, currentHostWorkspaceIds, multiRepoQuery.data, uiState.sidebarViewMode]);

  const handleCreatingPlanningProgressEvent = useCallback(
    (event: PlanningProgressEvent) => {
      if (!isMountedRef.current) return;
      // 忽略订阅建立时仍为 creating 的初始快照，仅在会话退出 creating 时失效列表缓存
      if (
        event.planningSession?.status !== "creating" &&
        event.devLeadSession?.status !== "creating"
      ) {
        void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
      }
    },
    [queryClient],
  );

  // 改动原因：MRS-001 F2 P1-06 在顶层 MULTI_REPO_WORKSPACES_QUERY_KEY 公共消费点执行成员对账清理；
  // 业务背景：即使 MultiRepoChangesPanel 未打开或当前焦点停留在兄弟仓，跨端/Agent 移除子仓触发权威 repos[] 刷新后也能立即清理已删子仓批注、折叠键与失效焦点（幂等零多余更新）；
  // 影响范围：MultiRepoSidebar.tsx 与 ui-store.ts。
  useEffect(() => { // 监听当前 Host 权威多仓列表快照到达并执行幂等对账
    if (!currentHostId || !multiRepoQuery.data) return; // 未加载完或无 Host 时短路，严禁误清
    for (const item of multiRepoQuery.data.workspaces) { // 遍历当前 Host 全部权威多仓工作区
      const activeRepoIds = item.meta.repos.map((repo) => repo.id); // 提取该工作区最新权威成员子仓 ID 清单
      if (activeRepoIds.length === 0) continue; // 防御性跳过空成员快照，杜绝异常空包误清
      reconcileWorkspaceReposUiState(toHostScopedKey(currentHostId, item.workspaceId), activeRepoIds); // 幂等清理已移除子仓的折叠态、批注与失效焦点
    } // 结束工作区遍历
  }, [currentHostId, multiRepoQuery.data]); // 仅在 Host 或权威多仓快照变化时触发，不依赖 uiState 杜绝渲染循环

  const activeWorkspaceKey = active.workspace
    ? toHostScopedKey(active.workspace.hostId, active.workspace.id)
    : null;
  const activeAgentKey = active.agent
    ? toHostScopedKey(active.agent.hostId, active.agent.id)
    : null;

  // 记录每次主机与导航切换，A → 未知/B → A 也会使旧闭包失效。
  const assistantContext = useMemo(
    () => ({ hostId: assistantHostId, activeAgentKey, activeWorkspaceKey }),
    [assistantHostId, activeAgentKey, activeWorkspaceKey],
  );
  const assistantContextRef = useRef(assistantContext);
  assistantContextRef.current = assistantContext;

  // 宿主标签页也可能完成上次失败的跳转，只消费明确选中的同一主机会话。
  useEffect(() => {
    const pending = pendingCreatedAssistantRef.current;
    if (pending && active.agent?.hostId === pending.hostId && active.agent.id === pending.agentId) {
      pendingCreatedAssistantRef.current = null;
      setAssistantActionError(null);
    }
  }, [active.agent?.hostId, active.agent?.id]);

  // 预先归属会话以筛选可见单仓目录，避免对已隐藏的空工作区触发无谓 git 探测
  const groupedAgents = useMemo(
    () => groupAgentsByWorkspace(workspaces, multiRepoMap, agents),
    [agents, multiRepoMap, workspaces],
  );
  const currentHostSingleDirs = useMemo(() => {
    if (!currentHostId) return [];
    const dirSet = new Set<string>();
    for (const ws of workspaces) {
      if (ws.hostId !== currentHostId) continue; // 参照 multiRepoList 仅探测当前安装 Host 目录
      if (isChatFolderPath(ws.projectRootPath) || isBotsProject(ws)) continue;
      const wsKey = toHostScopedKey(ws.hostId, ws.id);
      const meta = multiRepoMap.get(wsKey) ?? null;
      if (meta && meta.repos.length > 1) continue; // 多仓工作区不参与单仓项目分组探测
      const wsAgents = groupedAgents.get(wsKey) ?? [];
      if (meta === null && wsAgents.length === 0 && wsKey !== activeWorkspaceKey) continue; // 跳过会被决策 C 隐藏的空单仓
      const dir = resolveSingleWorkspaceGitProbeDir(ws, meta); // 改动原因：1-repo 容器传 repos[0].worktreePath || repoRoot 给 resolveGitProjectsRpc；业务背景：使 1-repo 容器命中真实 Git commonDir 与原仓库合并分组（TC-MRS001-15）；影响范围：MultiRepoSidebar currentHostSingleDirs
      if (dir) dirSet.add(dir);
    }
    return Array.from(dirSet).sort(); // 排序去重生成稳定缓存键
  }, [activeWorkspaceKey, currentHostId, groupedAgents, multiRepoMap, workspaces]);

  const singleDirsKey = useMemo(
    () =>
      currentHostId && currentHostSingleDirs.length > 0
        ? `${currentHostId}\0${currentHostSingleDirs.join("\0")}`
        : "",
    [currentHostId, currentHostSingleDirs],
  );

  // 按排序去重目录 key 缓存已解析结果，配合 cancelled + 自增序号防止并发陈旧响应回写
  const gitProjectsSeqRef = useRef(0);
  const gitProjectsCacheRef = useRef<Map<string, Record<string, GitProjectInfo | null>>>(
    new Map(),
  );
  const [gitProjectByScopedDir, setGitProjectByScopedDir] = useState<
    ReadonlyMap<string, GitProjectInfo | null>
  >(() => new Map());

  const handleTopologyChanged = useCallback( // 改动原因：响应顶层 watch_topology 实时拓扑事件；业务背景：新增/移除服务或创建/归档/升级后立即失效多仓列表并清除受影响目录缓存（TC-MRS001-13/15/16）；影响范围：MultiRepoSidebar 顶层列表同步
    (_event: TopologyChangedEvent) => { // 接收结构化拓扑变更事件
      gitProjectsCacheRef.current.clear(); // 清除目录归属缓存，确保 1-repo <-> 多仓拓扑变化后重新解析真实目录归属
      void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY }); // 立即失效多仓工作区列表查询
    },
    [queryClient],
  );
  useSubscription(watchTopologySubscription, WATCH_TOPOLOGY_SUBSCRIPTION_INPUT, handleTopologyChanged); // 改动原因：在 MultiRepoSidebar 顶层挂载单一轻量拓扑订阅；业务背景：零轮询即时刷新侧栏（CONTRACT-MRS001-06）；影响范围：MultiRepoSidebar

  useEffect(() => {
    if (!singleDirsKey || !currentHostId) return;

    const applyResolvedProjects = (
      hostId: string,
      projectsRecord: Record<string, GitProjectInfo | null>,
    ) => {
      setGitProjectByScopedDir((prev) => {
        const next = new Map(prev); // 增量合并保留已解析目录，避免新增工作区时已有组名闪烁
        let changed = false;
        for (const [dir, info] of Object.entries(projectsRecord)) {
          const scopedDir = toHostScopedKey(hostId, dir);
          const existing = next.get(scopedDir);
          const same =
            existing === info ||
            (existing != null &&
              info != null &&
              existing.commonDir === info.commonDir &&
              existing.repoName === info.repoName);
          if (!same || !next.has(scopedDir)) {
            next.set(scopedDir, info);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    };

    const cached = gitProjectsCacheRef.current.get(singleDirsKey);
    if (cached) {
      applyResolvedProjects(currentHostId, cached); // 命中目录集缓存时直接应用而不重复发 RPC
      return;
    }

    const seq = ++gitProjectsSeqRef.current; // 递增请求序号用于拦截过期响应
    let cancelled = false;
    void resolveGitProjects({ dirs: currentHostSingleDirs })
      .then((res) => {
        if (cancelled || seq !== gitProjectsSeqRef.current) return; // 组件卸载或已被更新请求覆盖时丢弃陈旧写
        gitProjectsCacheRef.current.set(singleDirsKey, res.projects);
        applyResolvedProjects(currentHostId, res.projects);
      })
      .catch(() => {
        // 失败时保持静默回退（使用 projectDisplayName / basename），绝不阻塞侧边栏渲染
      });

    return () => {
      cancelled = true;
    };
  }, [currentHostId, currentHostSingleDirs, resolveGitProjects, singleDirsKey]);

  const hasSearchQuery = searchQuery.trim().length > 0; // 改动原因：统一搜索态标志，临时展开折叠区并禁用折叠按钮防止退出搜索后延迟翻转；业务背景：BO-02 收口修复；影响范围：固定置顶区折叠控制
  const snapshotBots = useMemo(
    () => Array.isArray(botsTeamsQuery.data?.bots) ? botsTeamsQuery.data.bots : [],
    [botsTeamsQuery.data?.bots],
  );

  const managedBotDirs = useMemo(() => collectManagedBotWorkspaceDirs(snapshotBots), [snapshotBots]);

  // 个人助理（Hermes ACP）常驻会话状态解析：按 Host 隔离、排除已知 Bot 与项目主控、去重统计关联任务，绝不依赖 paseo-bots
  const personalAssistantState = useMemo(
    () =>
      resolvePersonalAssistantState({
        agents,
        workspaces: [...workspaces, ...backgroundWorkspaces],
        currentHostId: assistantHostId,
        persistedBindingByHost: uiState.personalAssistantBindingByHost,
        managedBotDirs,
        pendingPermissionsCountByAgentKey: livePendingPermissionsByKey,
      }),
    [
      agents,
      backgroundWorkspaces,
      assistantHostId,
      livePendingPermissionsByKey,
      managedBotDirs,
      uiState.personalAssistantBindingByHost,
      workspaces,
    ],
  );

  const [folderChoices,setFolderChoices] = useState<Record<string,boolean>>({});
  const boundAssistant = personalAssistantState.status==="bound" ? personalAssistantState.primarySession : null;
  const assistantRows = useMemo(
    () => projectAssistantRows(personalAssistantState, workspaces),
    [personalAssistantState, workspaces],
  );

  const sidebarModel = useMemo(
    () =>
      buildUnifiedSidebarModel({
        workspaces,
        multiRepoMap,
        agents,
        assistantAgentKeys: assistantRows.assistantAgentKeys,
        primaryWorkspaceKey: boundAssistant?.workspaceId ? toHostScopedKey(boundAssistant.hostId,boundAssistant.workspaceId) : undefined,
        projects: projectSnapshots,
        gitProjectByScopedDir,
        activeWorkspaceKey,
        searchQuery,
        sortMode, // 向既有模型传入平台对应的排序模式。
      }),
    [
      activeWorkspaceKey,
      agents,
      boundAssistant,
      assistantRows.assistantAgentKeys,
      gitProjectByScopedDir,
      multiRepoMap,
      projectSnapshots,
      searchQuery,
      sortMode, // 排序选择变化时重新构建列表。
      workspaces,
    ],
  );

  const {
    runningParentAgentKeys,
    runningParentAgentKeySet,
    runningParentWorkspaceKeys,
    runningParentWorkspaceKeySet,
    effectiveParentWorkspaceKeys,
  } = useMemo(() => {
    const agentRunning = new Set<string>();
    const wsRunning = new Set<string>();
    const wsKeySet = new Set<string>(sidebarModel.allParentWorkspaceKeys ?? []);

    const walkForest = (nodes: readonly AgentTreeNode<SidebarAgentItem>[]) => {
      for (const node of nodes) {
        const hasExpandable =
          node.children.length > 0 ||
          (node.derivedWorkspaces?.length ?? 0) > 0 ||
          (node.crossWorkspaceChildren?.length ?? 0) > 0;
        if (hasExpandable) {
          const { running } = countNodeCombinedDescendants(node);
          if (running > 0 || (node.delegatedRepoRunningCount ?? 0) > 0) {
            agentRunning.add(node.key);
          }
        }
        walkForest(node.children);
        for (const derived of node.derivedWorkspaces ?? []) {
          walkEntry(derived.entry as UnifiedWorkspaceEntry<SidebarWorkspaceItem, SidebarAgentItem>, false);
        }
        for (const cross of node.crossWorkspaceChildren ?? []) {
          walkForest([cross.node]);
        }
      }
    };

    const walkEntry = (
      entry: UnifiedWorkspaceEntry<SidebarWorkspaceItem, SidebarAgentItem>,
      isNestedChild: boolean,
    ) => {
      const childWsList = entry.childWorkspaces ?? [];
      const hasExpandableWs =
        childWsList.length > 0 ||
        (isNestedChild &&
          (entry.isMultiRepo
            ? entry.unassignedAgentForest.length > 0 || entry.repoSessionGroups.length > 0
            : entry.agentForest.length > 0));
      if (hasExpandableWs) {
        wsKeySet.add(entry.scopedKey);
        if (hasWorkspaceEntryRunningDescendant(entry)) {
          wsRunning.add(entry.scopedKey);
        }
      }
      // 顶层单仓单根工作区与 D1 单根行将 D2 childWorkspaces 收纳进唯一根会话折叠层，需同步登记运行中根会话键
      if (
        !isNestedChild &&
        !entry.isMultiRepo &&
        entry.agentForest.length === 1 &&
        childWsList.some(hasWorkspaceEntryRunningDescendant)
      ) {
        agentRunning.add(entry.agentForest[0]!.key);
      }
      if (entry.isMultiRepo) {
        walkForest(entry.unassignedAgentForest);
        for (const group of entry.repoSessionGroups) {
          walkForest(group.agentForest);
        }
      } else {
        walkForest(entry.agentForest);
      }
      for (const childWs of childWsList) {
        walkEntry(childWs, true);
      }
    };

    for (const entry of sidebarModel.chatEntries) walkEntry(entry, false);
    for (const entry of sidebarModel.botsEntries) walkEntry(entry, false);
    for (const item of sidebarModel.unifiedItems) {
      if (item.kind === "multi-repo") walkEntry(item.entry, false);
      else for (const entry of item.entries) walkEntry(entry, false);
    }

    return {
      runningParentAgentKeys: Array.from(agentRunning),
      runningParentAgentKeySet: agentRunning,
      runningParentWorkspaceKeys: Array.from(wsRunning),
      runningParentWorkspaceKeySet: wsRunning,
      effectiveParentWorkspaceKeys: Array.from(wsKeySet),
    };
  }, [sidebarModel]);

  const hasAnyExpanded = useMemo(
    () =>
      sidebarModel.allParentKeys.some((id) =>
        isSidebarNodeExpanded({
          key: id,
          hasRunningDescendant: runningParentAgentKeySet.has(id),
          explicitExpandedMap: uiState.expandedParentAgents,
          explicitCollapsedMap: uiState.collapsedParentAgents,
          tempExpandedKeys: sidebarModel.tempExpansion?.parentAgentKeys,
        }),
      ) ||
      effectiveParentWorkspaceKeys.some((wsKey) =>
        isSidebarNodeExpanded({
          key: wsKey,
          hasRunningDescendant: runningParentWorkspaceKeySet.has(wsKey),
          explicitExpandedMap: uiState.expandedParentWorkspaces,
          explicitCollapsedMap: uiState.collapsedParentWorkspaces,
          tempExpandedKeys: sidebarModel.tempExpansion?.parentWorkspaceKeys,
        }),
      ),
    [
      effectiveParentWorkspaceKeys,
      runningParentAgentKeySet,
      runningParentWorkspaceKeySet,
      sidebarModel.allParentKeys,
      sidebarModel.tempExpansion,
      uiState.collapsedParentAgents,
      uiState.collapsedParentWorkspaces,
      uiState.expandedParentAgents,
      uiState.expandedParentWorkspaces,
    ],
  );
  // MSG-001：检测是否存在已折叠的多仓子仓，用于工具栏「展开子会话」协同与仅有子仓折叠时一键恢复展开（TC-MSG001-18）
  const hasCollapsedMultiRepos = useMemo(
    () => Object.keys(uiState.collapsedMultiRepos).length > 0, // 黑名单表非空即存在折叠子仓
    [uiState.collapsedMultiRepos],
  );

  const refreshMultiRepoWorkspaces = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
  }, [queryClient]);

  const [selectedAgentRow, setSelectedAgentRow] = useState<SelectedAgentRowInfo | null>(null);
  const handleSelectAgentRow = useCallback((agentKey: string, rowIdentity: string) => {
    setSelectedAgentRow({ agentKey, rowIdentity });
  }, []);
  // CR-R2 #5：搜索移除 D3 挂载行但原位行仍可见时，自动回退生效行身份以免原位失高亮
  const visibleAgentRowIdentities = useMemo(
    () => collectVisibleAgentRowIdentities(sidebarModel),
    [sidebarModel],
  );
  const effectiveSelectedAgentRow = useMemo(
    () =>
      resolveEffectiveSelectedAgentRow({
        activeAgentKey,
        selectedAgentRow,
        visibleRowIdentities: visibleAgentRowIdentities,
      }),
    [activeAgentKey, selectedAgentRow, visibleAgentRowIdentities],
  );


  // 父侧新建会话提交序号防竞态：打开/切目标/关闭/卸载时作废旧请求，防止旧提交回写状态或误解新锁
  const createSessionSubmitSeqRef = useRef(0);
  const cancelCreateSessionSubmit = useCallback(() => {
    createSessionSubmitSeqRef.current += 1;
    setCreatingRepoKey(null);
  }, []);
  useEffect(() => () => { createSessionSubmitSeqRef.current += 1; }, []);

  // 打开多仓工作区聚合根（Lead）新建会话弹窗
  const handleOpenCreateWorkspaceRootModal = useCallback(
    (workspace: SidebarWorkspaceItem, meta: MultiRepoMeta) => {
      cancelCreateSessionSubmit();
      setCreateSessionTarget({ kind: "workspace-root", workspace, meta });
    },
    [cancelCreateSessionSubmit],
  );

  // 打开多仓指定子仓新建会话弹窗
  const handleOpenCreateRepoModal = useCallback(
    (workspace: SidebarWorkspaceItem, repo: RepoBinding) => {
      cancelCreateSessionSubmit();
      setCreateSessionTarget({ kind: "repo", workspace, repo });
    },
    [cancelCreateSessionSubmit],
  );

  // 弹窗确认创建会话回调：带提交序号防竞态地创建会话、落盘选型偏好、展开聚焦并隔离后置导航异常
  const handleConfirmCreateSession = useCallback(
    async (payload: CreateSessionSubmitPayload): Promise<boolean> => {
      const seq = ++createSessionSubmitSeqRef.current;
      const { target } = payload;
      const wsKey = toHostScopedKey(target.workspace.hostId, target.workspace.id);
      const actionKey = target.kind === "repo" ? `${wsKey}:${target.repo.id}` : wsKey;
      setCreatingRepoKey(actionKey);
      try {
        return await executeCreateSessionModalSubmitFlow({ // 改动原因：MOB001-T02 #6/#7 接入统一弹窗创建编排器；业务背景：创建落盘后立即关窗刷新列表并隔离后置 openAgent 异常防重提；影响范围：handleConfirmCreateSession
          createSession: async () => { // 执行聚合根或指定子仓会话创建 RPC
            if (target.kind === "workspace-root") {
              return paseo.workspaces.ref(target.workspace.ref).agents.create(
                buildWorkspaceRootSessionCreateOptions({
                  providerModel: payload.providerModel,
                  modeId: payload.modeId,
                  thinkingOptionId: payload.thinkingOptionId,
                  options: payload.options,
                  title: payload.title,
                  repos: target.meta.repos,
                }),
              );
            }
            const client = resolveHostClient(paseo, currentHostId, target.workspace.hostId);
            const repoOptions = buildRepoSessionCreateOptions({
              workspaceId: target.workspace.id,
              repo: target.repo,
              providerModel: payload.providerModel,
              modeId: payload.modeId,
              thinkingOptionId: payload.thinkingOptionId,
              options: payload.options,
              title: payload.title,
            });
            return client.agents.create(
              repoOptions as Parameters<typeof client.agents.create>[0] & { workspaceId: string },
            );
          },
          isStale: () => createSessionSubmitSeqRef.current !== seq, // 校验提交代次未过期
          onCommitted: () => { // 创建落盘后立即持久化偏好、展开分组、刷新工作区列表并关闭弹窗
            setLastSessionSelection(payload.selection);
            if (target.kind === "workspace-root") {
              expandMultiWorkspace(wsKey);
            } else {
              expandMultiRepo(actionKey);
              setFocusedRepo(wsKey, target.repo.id);
            }
            refreshMultiRepoWorkspaces(); // 失效多仓工作区查询缓存刷新列表
            setCreateSessionTarget(null); // 立即清空弹窗目标关闭表单防重提
          },
          openCreatedAgent: (createdId) => { // 同步打开刚创建的会话
            navigation.openAgent({
              kind: "agent",
              key: toHostScopedKey(target.workspace.hostId, createdId),
              hostId: target.workspace.hostId,
              id: createdId,
            });
          },
          dismiss, // 透传宿主抽屉收起回调
          layout, // 透传宿主布局信息
          onNavigationError: (message) => toast.show(message, { variant: "error" }), // 后置跳转抛错时给出 toast 提示
        });
      } catch (error) {
        if (createSessionSubmitSeqRef.current !== seq) return false;
        throw error;
      } finally {
        if (createSessionSubmitSeqRef.current === seq) setCreatingRepoKey(null);
      }
    },
    [currentHostId, dismiss, layout, navigation, paseo, refreshMultiRepoWorkspaces, toast], // 改动原因：MOB001-T02 补充 dismiss/layout/refresh/toast 依赖
  );

  // 为当前弹窗目标提取同 Host 客户端与历史会话候选列表，供默认选型与按需拉取模型复用
  const createSessionClient = useMemo(
    () =>
      createSessionTarget
        ? resolveHostClient(paseo, currentHostId, createSessionTarget.workspace.hostId)
        : null, // 按弹窗目标所属 Host 解析客户端
    [createSessionTarget, currentHostId, paseo],
  );
  const createSessionCandidateAgents = useMemo(() => {
    if (!createSessionTarget) return []; // 弹窗未打开时返回空数组
    const { hostId, id } = createSessionTarget.workspace; // 提取目标 Host 与工作区 ID
    const wsAgents = agents.filter((a) => a.hostId === hostId && a.workspaceId === id); // 优先排本工作区历史会话
    const hostAgents = agents.filter((a) => a.hostId === hostId && a.workspaceId !== id); // 其次排同 Host 其他历史会话
    return [...wsAgents, ...hostAgents]; // 合并历史会话供默认选型顺序提取
  }, [agents, createSessionTarget]);

  // 在 1-repo 特例单仓工作区下直接新建会话（保留普通单仓与 1-repo 原有直建交互，自动受益于修复后的默认选型）
  const handleCreateRepoSession = useCallback(
    async (workspace: SidebarWorkspaceItem, repo: RepoBinding) => {
      const wsKey = toHostScopedKey(workspace.hostId, workspace.id);
      const repoActionKey = `${wsKey}:${repo.id}`;
      return await executeQuickCreateSessionFlow({ // 改动原因：MOB001-T02/Spec P1-2/Standards P1-1/P2-1 返回执行结论并接入组件挂载守卫；业务背景：正常成功零冷却，卸载后不写状态/建锁，菜单快捷创建按结论恢复或抑制焦点；影响范围：handleCreateRepoSession
        actionKey: repoActionKey, // 绑定子仓级动作锁键
        inFlightRef: inFlightQuickCreateRef, // 传入独立同步 ref 所有权锁
        allocateToken: () => ++quickCreateTokenSeqRef.current, // 递增生成唯一令牌
        lockUntilByKey: quickCreateLockUntilRef.current, // 传入 3000ms 防重送锁表
        now: () => Date.now(), // 使用当前壁钟时间校验锁窗
        onBusyKeyChange: (key) => { // 仅在组件挂载态同步更新快捷创建忙碌键
          if (isMountedRef.current) setQuickCreatingKey(key);
        },
        onPostNavLock: scheduleQuickCreatePostNavLock, // 仅后置 openAgent 失败时启用 3000ms 响应式禁用态
        isMountedRef, // 传入组件挂载标志阻断卸载后晚回包写状态与建计时器
        createErrorPrefix: "创建子仓会话失败", // 保留既有创建失败文案前缀
        createSession: async () => { // 解析默认模型并调用 agents.create
          const client = resolveHostClient(paseo, currentHostId, workspace.hostId);
          const wsAgents = agents.filter(
            (a) => a.hostId === workspace.hostId && a.workspaceId === workspace.id,
          );
          const hostAgents = agents.filter((a) => a.hostId === workspace.hostId);
          const providerModel = await resolveDefaultProviderModel(client, repo.worktreePath, [
            ...wsAgents,
            ...hostAgents,
          ]);
          if (!providerModel) {
            toast.show("未找到可用模型，请先在 Paseo 配置默认 Provider", { variant: "error" });
            return null; // 前置中止返回 null，不写 3000ms 防重送锁
          }
          const createOptions = buildRepoSessionCreateOptions({
            workspaceId: workspace.id,
            repo,
            providerModel,
          });
          return client.agents.create(
            createOptions as Parameters<typeof client.agents.create>[0] & { workspaceId: string },
          );
        },
        onCommitted: () => { // 落盘后自动展开子仓、记录聚焦并刷新工作区列表
          // MSG-001：新建子仓会话成功后自动展开目标子仓（仅清除该仓折叠键，不影响其他仓），确保新会话立即可见（TC-MSG001-16）
          expandMultiRepo(repoActionKey);
          setFocusedRepo(wsKey, repo.id);
          refreshMultiRepoWorkspaces(); // 刷新侧栏工作区列表
        },
        openCreatedAgent: (createdId) => { // 同步跳转到新建子仓会话
          navigation.openAgent({
            kind: "agent",
            key: toHostScopedKey(workspace.hostId, createdId),
            hostId: workspace.hostId,
            id: createdId,
          });
        },
        dismiss, // 透传宿主 dismiss
        layout, // 透传宿主 layout
        onToast: (message, variant) => toast.show(message, { variant }), // 展示防重送/错误提示
      });
    },
    [agents, currentHostId, dismiss, layout, navigation, paseo, refreshMultiRepoWorkspaces, scheduleQuickCreatePostNavLock, toast], // 改动原因：改用同步 ref 所有权锁并补齐 scheduleQuickCreatePostNavLock 依赖
  );

  // 单仓/一般工作区新建会话：多仓元数据（>1 仓）兜底转聚合根弹窗，1-repo 复用 buildRepoSessionCreateOptions，否则直调 workspace handle
  const handleCreateWorkspaceSession = useCallback(
    async (workspace: SidebarWorkspaceItem, meta: MultiRepoMeta | null) => {
      if (meta && meta.repos.length > 1) {
        handleOpenCreateWorkspaceRootModal(workspace, meta);
        return;
      }
      const singleRepo = meta?.repos.length === 1 ? meta.repos[0] : null;
      if (singleRepo) {
        return await handleCreateRepoSession(workspace, singleRepo); // 透传 1-repo 子路径执行结论供菜单焦点策略判断
      }

      const wsKey = toHostScopedKey(workspace.hostId, workspace.id);
      return await executeQuickCreateSessionFlow({ // 改动原因：MOB001-T02/Spec P1-2/Standards P1-1/P2-1 返回执行结论并接入组件挂载守卫；业务背景：正常成功零冷却，卸载后不写状态/建锁，菜单快捷创建按结论恢复或抑制焦点；影响范围：handleCreateWorkspaceSession
        actionKey: wsKey, // 绑定普通单仓工作区锁键
        inFlightRef: inFlightQuickCreateRef, // 传入独立同步 ref 所有权锁
        allocateToken: () => ++quickCreateTokenSeqRef.current, // 递增生成唯一令牌
        lockUntilByKey: quickCreateLockUntilRef.current, // 传入 3000ms 防重送锁表
        now: () => Date.now(), // 使用当前壁钟时间校验锁窗
        onBusyKeyChange: (key) => { // 仅在组件挂载态同步更新快捷创建忙碌键
          if (isMountedRef.current) setQuickCreatingKey(key);
        },
        onPostNavLock: scheduleQuickCreatePostNavLock, // 仅后置 openAgent 失败时启用 3000ms 响应式禁用态
        isMountedRef, // 传入组件挂载标志阻断卸载后晚回包写状态与建计时器
        createErrorPrefix: "新建会话失败", // 保留既有创建失败文案前缀
        createSession: async () => { // 解析默认模型并调用 workspace handle 创建会话
          const client = resolveHostClient(paseo, currentHostId, workspace.hostId);
          const wsAgents = agents.filter(
            (a) => a.hostId === workspace.hostId && a.workspaceId === workspace.id,
          );
          const hostAgents = agents.filter((a) => a.hostId === workspace.hostId);
          const providerModel = await resolveDefaultProviderModel(client, workspace.directory, [
            ...wsAgents,
            ...hostAgents,
          ]);
          if (!providerModel) {
            toast.show("未找到可用模型，请先在 Paseo 配置默认 Provider", { variant: "error" });
            return null; // 前置中止返回 null，不写 3000ms 防重送锁
          }
          return paseo.workspaces.ref(workspace.ref).agents.create({
            config: { provider: providerModel },
          });
        },
        onCommitted: () => { // 创建落盘后刷新侧栏工作区列表
          refreshMultiRepoWorkspaces(); // 失效查询缓存刷新列表
        },
        openCreatedAgent: (createdId) => { // 同步跳转到新建会话
          navigation.openAgent({
            kind: "agent",
            key: toHostScopedKey(workspace.hostId, createdId),
            hostId: workspace.hostId,
            id: createdId,
          });
        },
        dismiss, // 透传宿主 dismiss
        layout, // 透传宿主 layout
        onToast: (message, variant) => toast.show(message, { variant }), // 展示防重送/错误提示
      });
    },
    [agents, currentHostId, dismiss, handleCreateRepoSession, handleOpenCreateWorkspaceRootModal, layout, navigation, paseo, refreshMultiRepoWorkspaces, scheduleQuickCreatePostNavLock, toast], // 改动原因：改用同步 ref 所有权锁并补齐 scheduleQuickCreatePostNavLock 依赖
  );

  // 改动原因：P0 单仓工作区归档不再直调宿主 SDK archive()，改为校验路由门禁后打开 SingleWorkspaceArchiveModal；业务背景：确保所有单仓与 linked worktree 归档前均执行服务端实时 Git 脏状态与会话检查；影响范围：handleArchiveSingleWorkspace
  const handleArchiveSingleWorkspace = useCallback(
    (workspace: SidebarWorkspaceItem) => { // 校验归档门禁后切换至对应确认弹窗
      const wsKey = toHostScopedKey(workspace.hostId, workspace.id); // 计算 Host 隔离工作区键
      const existingMeta = multiRepoMap.get(wsKey) ?? null; // 实时复核最新多仓元数据
      const decision = resolveWorkspaceArchiveDecision({ // 复用纯函数判定多仓/单仓/拦截路由
        workspaceHostId: workspace.hostId,
        currentHostId,
        meta: existingMeta,
        queryStatus: multiRepoQuery.status,
      });
      if (decision.mode === "multi-modal" && existingMeta) { // 若已识别到聚合元数据则走多仓归档弹窗
        setArchiveTarget({ workspace, meta: existingMeta }); // 打开多仓安全归档确认弹窗
        return; // 结束分支
      }
      if (decision.archiveDisabled) { // 远程未验证/加载中/查询失败均严格阻止
        const blockedMessage = decision.blockReason === "remote-unverified" // 点击兜底拦截区分远程分类缺失
          ? REMOTE_ARCHIVE_BLOCKED_MESSAGE // 远程工作区复用统一禁用说明
          : "多仓分类尚未就绪，为防止跳过子仓检查已阻止直接归档"; // 本机分类未就绪提示
        toast.show(blockedMessage, { variant: "error" }); // 展示拦截原因，归档流程在此停止
        return; // 阻断后续打开弹窗
      }
      setSingleArchiveTarget(workspace); // 打开单仓 / linked worktree 安全归档确认弹窗
    },
    [currentHostId, multiRepoMap, multiRepoQuery.status, toast], // 依赖最新多仓元数据与查询状态
  );

  // 会话行 hover 归档动作
  const handleArchiveAgent = useCallback(
    async (agent: SidebarAgentItem) => {
      try {
        await paseo.agents.ref(agent.ref).archive();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        toast.show(`归档会话失败: ${message}`, { variant: "error" });
      }
    },
    [paseo, toast],
  );


  // V4 消费侧过滤（严禁触碰 sidebar-model.ts）：分离本插件自建 Bot 专用目录工作区，避免污染下方项目工作区树
  const { localBotWorkspaceEntries, workspaceTabUnifiedItems } = useMemo(() => {
    const botWsEntries: UnifiedWorkspaceEntry<SidebarWorkspaceItem, SidebarAgentItem>[] = [];
    const filteredItems: UnifiedSidebarItem<SidebarWorkspaceItem, SidebarAgentItem>[] = [];
    for (const item of sidebarModel.unifiedItems) {
      if (item.kind === "multi-repo") {
        filteredItems.push(item);
        continue;
      }
      const keptEntries: UnifiedWorkspaceEntry<SidebarWorkspaceItem, SidebarAgentItem>[] = [];
      for (const entry of item.entries) {
        if (isLocalManagedBotWorkspace(entry.workspace, managedBotDirs)) {
          botWsEntries.push(entry);
        } else {
          keptEntries.push(entry);
        }
      }
      if (keptEntries.length > 0) {
        filteredItems.push(
          keptEntries.length === item.entries.length ? item : { ...item, entries: keptEntries },
        );
      }
    }
    return {
      localBotWorkspaceEntries: botWsEntries,
      workspaceTabUnifiedItems: filteredItems,
    };
  }, [managedBotDirs, sidebarModel.unifiedItems]);

  // 旧管理面板只接收未被个人助理承接的会话。
  const effectiveBotsState = useMemo(
    () =>
      buildEffectiveBotsAndSessions({
        bots: snapshotBots,
        botsEntries: sidebarModel.botsEntries,
        chatEntries: sidebarModel.chatEntries,
        assistantAgentKeys: assistantRows.assistantAgentKeys,
        extraWorkspaceEntries: localBotWorkspaceEntries,
        selectedBotId,
      }),
    [assistantRows.assistantAgentKeys, localBotWorkspaceEntries, selectedBotId, sidebarModel.botsEntries, sidebarModel.chatEntries, snapshotBots],
  );
  const handleNewBotSession = useCallback(
    async (bot: BotEntry, options?: { readonly dailyCategory?: DailyCategory }) => {
      if (inFlightBotSessionRef.current || openingChat) return;
      const agentDailyCategory: DailyCategory = options?.dailyCategory ?? "bot";
      // 1. 优先复用宿主列表中已存在的该 Bot 专属工作区（含受管 background 工作区，按 bot.workspaceDir 精确匹配）
      const normalizedBotDir = bot.workspaceDir ? normalizeFsPath(bot.workspaceDir) : "";
      const matchedWs = normalizedBotDir
        ? [...workspaces, ...backgroundWorkspaces].find(
            (w) =>
              (!currentHostId || w.hostId === currentHostId) &&
              normalizeFsPath(w.directory || w.projectRootPath || "") === normalizedBotDir,
          )
        : undefined;

      inFlightBotSessionRef.current = true;
      setOpeningChat(true);
      setCreatingBotId(bot.id);
      try {
        // 新会话轨道仅写入 agent metadata，绝不改写共享 Bot 工作区 metadata 污染历史会话
        const targetTrack: TaskTrack = options?.dailyCategory
          ? "daily"
          : (bot.defaultTrack ?? "daily");
        const supportsHostDirectory = typeof paseo.hosts?.list === "function";
        const normalizeHostId = (value: string | null | undefined): string | null =>
          typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
        let resolvedSelfServerId = normalizeHostId(hostDirectoryQuery.data?.self?.serverId);
        let resolvedHosts = hostDirectoryQuery.data?.hosts ?? null;
        if (
          !resolvedSelfServerId &&
          bot.source === "paseo-bots" &&
          bot.paseoBotsId &&
          typeof createBotSession === "function" &&
          supportsHostDirectory
        ) {
          try {
            const directory = await queryClient.fetchQuery({
              queryKey: ["multiRepo", "hostDirectory"],
              queryFn: async () => paseo.hosts.list(),
              staleTime: 0,
            });
            resolvedSelfServerId = normalizeHostId(directory?.self?.serverId);
            resolvedHosts = directory?.hosts ?? null;
          } catch {
            resolvedSelfServerId = null;
          }
        }
        const effectiveCurrentHostId = resolvedSelfServerId
          ? resolveCurrentHostId({
              selfServerId: resolvedSelfServerId,
              hosts: resolvedHosts ?? configuredHosts,
            })
          : currentHostId;
        // 拿到确认后的本机 Host ID 时重新匹配工作区，避免把远端同名目录传入本机 RPC。
        const effectiveMatchedWs =
          resolvedSelfServerId && normalizedBotDir
            ? [...workspaces, ...backgroundWorkspaces].find(
                (w) =>
                  (!effectiveCurrentHostId || w.hostId === effectiveCurrentHostId) &&
                  normalizeFsPath(w.directory || w.projectRootPath || "") === normalizedBotDir,
              )
            : matchedWs;
        const unifiedOutcome = await tryUnifiedBotSession({
          bot,
          matchedWs: effectiveMatchedWs,
          currentHostId: effectiveCurrentHostId,
          selfServerId: resolvedSelfServerId,
          requireSelfServerId: supportsHostDirectory,
          dailyCategory: agentDailyCategory,
          taskTrack: targetTrack,
          createBotSession,
          onCreated: (agentId, targetHostId) => {
            refreshMultiRepoWorkspaces();
            void queryClient.invalidateQueries({ queryKey: BOTS_TEAMS_QUERY_KEY });
            setExternalPluginActive(false);
            setClickedExternalId(null);
            navigateAndDismiss(
              () =>
                navigation.openAgent({
                  kind: "agent",
                  key: toHostScopedKey(targetHostId, agentId),
                  hostId: targetHostId,
                  id: agentId,
                }),
              dismiss,
              layout,
            );
          },
          onError: (message) => {
            toast.show(`为 ${bot.name} 新建会话失败: ${message}`, { variant: "error" });
          },
        });
        if (unifiedOutcome === "handled") {
          return;
        }

        // 2. 确保该 Bot 拥有真实 Paseo 本地工作区（不存在则自动打开/注册 bot.workspaceDir，绝不混入 .paseo-chat）
        let targetWorkspaceId: string;
        let targetWorkspaceDir: string;
        let targetHostId = effectiveCurrentHostId ?? "local";
        let targetWorkspaceRef: WorkspaceRef | null = null;

        if (effectiveMatchedWs) {
          targetWorkspaceId = effectiveMatchedWs.id;
          targetWorkspaceDir = effectiveMatchedWs.directory;
          targetHostId = effectiveMatchedWs.hostId;
          targetWorkspaceRef = effectiveMatchedWs.ref;
        } else if (bot.workspaceDir) {
          const openedWs = await paseo.workspaces.open(bot.workspaceDir);
          targetWorkspaceId = openedWs.id;
          targetWorkspaceDir = openedWs.directory ?? bot.workspaceDir;
        } else {
          // 兜底：若当前 Bot 尚无持久化目录（如初始空态合成 Bot），先经 createBotRpc 落盘隔离目录
          const ensured = await createBot({
            name: bot.name,
            subtitle: bot.subtitle,
            instructions: bot.instructions,
            accentColor: bot.accentColor,
            badgeText: bot.badgeText,
            provider: bot.provider,
            model: bot.model,
            pinned: bot.pinned,
          });
          await queryClient.invalidateQueries({ queryKey: BOTS_TEAMS_QUERY_KEY });
          const ensuredDir = ensured.bot.workspaceDir;
          if (!ensuredDir) {
            toast.show(`Bot「${bot.name}」缺少独立工作目录，无法创建会话`, { variant: "error" });
            return;
          }
          const openedWs = await paseo.workspaces.open(ensuredDir);
          targetWorkspaceId = openedWs.id;
          targetWorkspaceDir = openedWs.directory ?? ensuredDir;
        }

        // 3. 在该 Bot 工作区内创建新的独立 Agent 会话（Bot 已固化 provider+model 时零探测直建，绝不额外扫描目录/代理列表）
        const preferredProviderModel =
          bot.provider && bot.model
            ? formatProviderModelSelection(bot.provider, bot.model)
            : null;
        let providerModel = preferredProviderModel;
        if (!providerModel) {
          const hostClient = resolveHostClient(paseo, currentHostId, targetHostId);
          const wsAgents = agents.filter(
            (a) => a.hostId === targetHostId && a.workspaceId === targetWorkspaceId,
          );
          const hostAgents = agents.filter((a) => a.hostId === targetHostId);
          providerModel = await resolveDefaultProviderModel(hostClient, targetWorkspaceDir, [
            ...wsAgents,
            ...hostAgents,
          ]);
        }
        if (!providerModel) {
          toast.show("未找到可用模型，请先在 Paseo 配置默认 Provider", { variant: "error" });
          return;
        }

        const wsHandle = targetWorkspaceRef
          ? paseo.workspaces.ref(targetWorkspaceRef)
          : paseo.workspaces.ref(targetWorkspaceId);
        // 省略 title，交由 Paseo 在发送首条消息后自动命名会话
        const created = await wsHandle.agents.create(
          buildBotSessionCreateOptions(providerModel, agentDailyCategory, targetTrack),
        );

        refreshMultiRepoWorkspaces();
        void queryClient.invalidateQueries({ queryKey: BOTS_TEAMS_QUERY_KEY });
        setExternalPluginActive(false);
        setClickedExternalId(null);
        navigateAndDismiss(
          () =>
            navigation.openAgent({
              kind: "agent",
              key: toHostScopedKey(targetHostId, created.id),
              hostId: targetHostId,
              id: created.id,
            }),
          dismiss,
          layout,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        toast.show(`为 ${bot.name} 新建会话失败: ${message}`, { variant: "error" });
      } finally {
        inFlightBotSessionRef.current = false;
        if (isMountedRef.current) {
          setOpeningChat(false);
          setCreatingBotId(null);
        }
      }
    },
    [
      agents,
      backgroundWorkspaces,
      configuredHosts,
      createBot,
      createBotSession,
      currentHostId,
      dismiss,
      hostDirectoryQuery.data?.hosts,
      hostDirectoryQuery.data?.self?.serverId,
      layout,
      navigation,
      openingChat,
      paseo,
      queryClient,
      refreshMultiRepoWorkspaces,
      toast,
      workspaces,
    ],
  );
  const handleCreateBotSubmit = useCallback(
    async (input: {
      readonly name: string;
      readonly subtitle: string;
      readonly instructions: string;
      readonly accentColor: string;
      readonly provider?: string;
      readonly model?: string;
      readonly defaultTrack?: BotDefaultTrack;
    }) => {
      setSubmittingBot(true);
      try {
        const res = await createBot(input);
        setSelectedBotId(res.bot.id);
        setCreateBotOpen(false);
        await queryClient.invalidateQueries({ queryKey: BOTS_TEAMS_QUERY_KEY });
        toast.show(`已创建 Bot「${res.bot.name}」`, { variant: "info" });
      } finally {
        setSubmittingBot(false);
      }
    },
    [createBot, queryClient, toast],
  );
  const handleUpdateBotDefaultTrack = useCallback(
    async (bot: BotEntry, nextTrack: BotDefaultTrack) => {
      if (updatingBotTrack) return;
      setUpdatingBotTrack(true);
      try {
        const res = await updateBot({ id: bot.id, defaultTrack: nextTrack });
        if (isMountedRef.current) {
          setDrawerBot((prev) => (prev && prev.id === bot.id ? res.bot : prev));
        }
        await queryClient.invalidateQueries({ queryKey: BOTS_TEAMS_QUERY_KEY });
        toast.show(
          `已将「${res.bot.name}」新会话默认轨道切至${nextTrack === "rd" ? "研发任务流" : "快捷对话"}`,
          { variant: "info" },
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        toast.show(`更新新会话默认轨道失败: ${message}`, { variant: "error" });
      } finally {
        if (isMountedRef.current) {
          setUpdatingBotTrack(false);
        }
      }
    },
    [queryClient, toast, updateBot, updatingBotTrack],
  );
  const handleOpenBotFullConfig = useCallback(
    (target: ReturnType<typeof resolveBotFullConfigTarget>, bot: BotEntry) => {
      const openUrl = (pluginClient as { openExternalUrl?: (url: string) => Promise<void> })
        .openExternalUrl;
      if (target.kind === "external-paseo-url" && typeof openUrl === "function") {
        void openUrl(target.url)
          .then(() => {
            navigateAndDismiss(() => {}, dismiss, layout);
          })
          .catch(() => {
            onOpenBotConfigScreen?.(bot.id);
          });
      } else {
        onOpenBotConfigScreen?.(bot.id);
      }
    },
    [dismiss, layout, onOpenBotConfigScreen],
  );
  const activeSelectionExpanded = useMemo( // 改动原因：仅在非搜索态计算当前选中工作区/会话的全祖先渲染期临时展开集合；业务背景：确保选中深层项始终可达且搜索态绝不强行拉入未命中项（TC-SSF001-08）；影响范围：MultiRepoSidebar.tsx
    () =>
      !hasSearchQuery
        ? collectActiveSelectionExpandedKeys({
            model: sidebarModel, // 当前已过滤排序后的侧栏模型
            activeWorkspaceKey, // 当前选中工作区 Host-scoped key
            activeAgentKey, // 当前选中会话 Host-scoped key
          })
        : EMPTY_ACTIVE_SELECTION_EXPANSION, // 搜索态返回四组空集合，交由搜索临时展开独立控制
    [activeAgentKey, activeWorkspaceKey, hasSearchQuery, sidebarModel],
  ); // 结束 activeSelectionExpanded 计算

  // 项目分组头 `+` 按钮：复用组内首个工作区关联的 ProjectRef 直达该项目新建工作区入口（无项目独立工作区做空值保护）
  const handleNewWorkspaceInProject = useCallback(
    (group: UnifiedProjectGroupItem<SidebarWorkspaceItem, SidebarAgentItem>) => {
      const existingRef =
        projectRefByKey.get(group.projectKey) ??
        (group.projectId ? projectRefByScopedId.get(toHostScopedKey(group.hostId, group.projectId)) : undefined);
      if (!existingRef && !group.projectId) {
        toast.show("该独立工作区未关联项目，请从顶部新建工作区", { variant: "info" });
        return;
      }
      const targetRef =
        existingRef ??
        ({
          kind: "project",
          key: group.projectKey,
          hostId: group.hostId,
          id: group.projectId,
        } as ProjectRef);
      try { // 改动原因：MOB001-T02 为 #5 项目分组头「+」接入 navigateAndDismiss 与异常提示；业务背景：移动/紧凑端打开项目后自动收起抽屉；影响范围：handleNewWorkspaceInProject
        navigateAndDismiss(() => navigation.openProject(targetRef), dismiss, layout); // 经统一守卫打开目标项目
      } catch (error) { // 捕获同步导航异常，避免误调 dismiss
        const message = error instanceof Error ? error.message : String(error); // 提取错误描述
        toast.show(`打开项目失败: ${message}`, { variant: "error" }); // 展示错误提示
      } // 结束异常隔离
    },
    [dismiss, layout, navigation, projectRefByKey, projectRefByScopedId, toast], // 改动原因：MOB001-T02 补充 dismiss/layout/toast 依赖
  );

  // 改动原因：MOB001-T02 新增 #9 工作区直导包装器；业务背景：统一为单仓行/多仓头/子仓行点击工作区接入 navigateAndDismiss 与异常提示，同时清除顶部外部插件高亮；影响范围：renderSingleWorkspaceEntry 与 renderUnifiedItem
  const handleOpenWorkspaceWithDismiss = useCallback(
    (ref: WorkspaceRef) => { // 包装 navigation.openWorkspace
      assistantRequestSeqRef.current += 1;
      try { // 隔离同步导航抛错
        setExternalPluginActive(false);
        setClickedExternalId(null);
        navigateAndDismiss(() => navigation.openWorkspace(ref), dismiss, layout); // 仅移动/紧凑态且无抛错后收起抽屉
        queueMicrotask(() => hostNavRailController.current?.rescan());
      } catch (error) { // 捕获异常，0 次 dismiss
        const message = error instanceof Error ? error.message : String(error); // 提取错误描述
        toast.show(`打开工作区失败: ${message}`, { variant: "error" }); // 弹出错误提示
      } // 结束异常隔离
    },
    [dismiss, layout, navigation, toast], // 依赖抽屉收起与导航上下文
  ); // 结束 handleOpenWorkspaceWithDismiss

  // 助理错误只接收本地提示文案，面板与通知使用同一限长结果。
  const reportAssistantError = useCallback((message: string) => {
    const safeMessage = message.slice(0, 120);
    setAssistantActionError(safeMessage);
    toast.show(safeMessage, { variant: "error", durationMs: 5000 });
  }, [toast]);

  // 改动原因：MOB001-T02 新增 #10 会话直导包装器；业务背景：统一为普通会话/子会话/Bots/自由对话会话点击接入 navigateAndDismiss 与异常提示，同时清除顶部外部插件高亮；影响范围：renderSingleWorkspaceEntry、renderUnifiedItem 与固定置顶区
  const handleOpenAgentWithDismiss = useCallback(
    (ref: AgentRef, assistantError?: string) => {
      assistantRequestSeqRef.current += 1;
      try { // 隔离同步导航抛错
        setExternalPluginActive(false);
        setClickedExternalId(null);
        navigateAndDismiss(() => navigation.openAgent(ref), dismiss, layout); // 仅移动/紧凑态且无抛错后收起抽屉
        const pending = pendingCreatedAssistantRef.current;
        if (pending?.hostId === ref.hostId && pending.agentId === ref.id) {
          pendingCreatedAssistantRef.current = null;
          setAssistantActionError(null);
        }
        queueMicrotask(() => hostNavRailController.current?.rescan());
      } catch (error) {
        if (assistantError) {
          reportAssistantError(assistantError);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        toast.show(`打开会话失败: ${message}`, { variant: "error" });
      }
    },
    [dismiss, layout, navigation, reportAssistantError, toast],
  ); // 结束 handleOpenAgentWithDismiss

  const handleOpenPersonalAssistantSession = useCallback(
    (agent: SidebarAgentItem) => {
      // S1：多 Host 未解析或目标会话不属于当前确认主机时严禁跨 Host 误直达
      const activeHost = currentHostIdRef.current;
      if (!activeHost || agent.hostId !== activeHost) {
        reportAssistantError("当前主机身份未确认或与会话不匹配，请稍后重试");
        return;
      }
      setAssistantActionError(null);
      // R1：唯一助理归属候选经用户确认直达后固化其持久化绑定，防止后续外部新会话致退化为歧义态
      if (
        personalAssistantState.status === "bound" &&
        personalAssistantState.bindingSource === "auto_unique" &&
        personalAssistantState.primarySession?.id === agent.id &&
        personalAssistantState.primarySession.hostId === agent.hostId
      ) {
        setPersonalAssistantBinding(agent.hostId, {
          hostId: agent.hostId,
          agentId: agent.id,
          workspaceId: agent.workspaceId,
          boundAt: new Date().toISOString(),
        });
      }
      handleOpenAgentWithDismiss(agent.ref, "打开个人助理会话失败，请重试");
    },
    [handleOpenAgentWithDismiss, personalAssistantState, reportAssistantError],
  );

  const handleBindPrimaryAssistantSession = useCallback(
    (agent: SidebarAgentItem) => {
      const targetHost = agent.hostId?.trim() || currentHostIdRef.current?.trim() || "";
      if (!targetHost || targetHost !== currentHostIdRef.current) return;
      // S2/S4：手动改绑立即失效此前在途创建请求与挂起重试导航
      assistantRequestSeqRef.current += 1;
      pendingCreatedAssistantRef.current = null;
      setAssistantActionError(null);
      setPersonalAssistantBinding(targetHost, {
        hostId: targetHost,
        agentId: agent.id,
        workspaceId: agent.workspaceId,
        boundAt: new Date().toISOString(),
      });
      toast.show(`已将「${agent.title?.trim() || "助理会话"}」设为个人助理主会话`, {
        variant: "info",
      });
    },
    [toast],
  );

  const handleClearInvalidAssistantBinding = useCallback(() => {
    const targetHost =
      personalAssistantState.staleBinding?.hostId ??
      personalAssistantState.targetHostId ??
      currentHostIdRef.current;
    if (!targetHost || targetHost !== currentHostIdRef.current) return;
    assistantRequestSeqRef.current += 1;
    pendingCreatedAssistantRef.current = null;
    setAssistantActionError(null);
    clearPersonalAssistantBinding(targetHost);
    toast.show("已清除失效的个人助理主会话绑定", { variant: "info" });
  }, [personalAssistantState.staleBinding, personalAssistantState.targetHostId, toast]);

  const openCreatedAssistant = useCallback((hostId: string, agentId: string, intent?: DailyCategory) => {
    pendingCreatedAssistantRef.current = { hostId, agentId, intent };
    handleOpenAgentWithDismiss(
      { kind: "agent", key: toHostScopedKey(hostId, agentId), hostId, id: agentId },
      "个人助理会话已创建，但跳转失败，请重试",
    );
  }, [handleOpenAgentWithDismiss]);

  const handleNewPersonalAssistantSession = useCallback(async (intent?: "weekly_report" | "quick_ask") => {
    const targetHostId = assistantContext.hostId;
    if (
      !targetHostId || !canCreateAssistantSession || !isMountedRef.current ||
      assistantContextRef.current !== assistantContext ||
      inFlightAssistantSessionRef.current !== null || openingAssistantSession
    ) return;

    const binding = uiState.personalAssistantBindingByHost[targetHostId];
    const bindingChanged = () => {
      const latest = getUiStoreSnapshot().personalAssistantBindingByHost[targetHostId];
      return latest?.agentId !== binding?.agentId || latest?.workspaceId !== binding?.workspaceId ||
        latest?.boundAt !== binding?.boundAt;
    };
    if (bindingChanged()) return;
    setAssistantActionError(null);
    const pending = pendingCreatedAssistantRef.current;
    if (pending?.hostId === targetHostId && pending.intent === intent) {
      openCreatedAssistant(pending.hostId, pending.agentId, intent);
      return;
    }

    const requestSeq = ++assistantRequestSeqRef.current;
    const isContextStale = () =>
      !isMountedRef.current || assistantRequestSeqRef.current !== requestSeq ||
      assistantContextRef.current !== assistantContext || bindingChanged();

    inFlightAssistantSessionRef.current = requestSeq;
    setOpeningAssistantSession(true);
    try {
      const allWorkspaces = [...workspaces, ...backgroundWorkspaces];
      // R2/S1：严格按同 Host 确定目标工作区，失效先验原工作区，歧义不猜工作区
      const wsResolution = resolvePersonalAssistantCreateWorkspace({
        state: personalAssistantState,
        targetHostId,
        workspaces: allWorkspaces,
        chatEntries: sidebarModel.chatEntries,
        managedBotDirs,
      });
      if (wsResolution.kind === "require_explicit_selection") {
        reportAssistantError(wsResolution.message);
        return;
      }

      if (isContextStale()) return;
      let targetWorkspaceId: string;
      let targetWorkspaceDir: string;
      let targetWorkspaceRef: WorkspaceRef | null = null;

      if (wsResolution.kind === "existing_workspace") {
        targetWorkspaceId = wsResolution.workspaceId;
        targetWorkspaceDir = wsResolution.directory;
        targetWorkspaceRef = wsResolution.workspace?.ref ?? null;
      } else {
        const openedWs = await paseo.workspaces.open(`~/${CHAT_DIR_NAME}`);
        if (isContextStale()) return;
        const openedCheck = resolveOpenedAssistantWorkspace({
          opened: openedWs as OpenedWorkspaceLike,
          targetHostId,
          workspaces: allWorkspaces,
          managedBotDirs,
        });
        if (!openedCheck.ok) {
          reportAssistantError(openedCheck.message);
          return;
        }
        targetWorkspaceId = openedCheck.workspaceId;
        targetWorkspaceDir = openedCheck.directory || `~/${CHAT_DIR_NAME}`;
        targetWorkspaceRef = openedCheck.workspace?.ref ?? null;
      }

      // S3：仅向目标 Host 的 Hermes ACP 按需解析完整 "provider/model"，缺失模型明确提示并阻止创建
      const referenceSession =
        personalAssistantState.status === "bound" ? personalAssistantState.primarySession : null;
      const modelResult = await resolveHermesCreateProviderModelAsync(
        paseo,
        targetWorkspaceDir || `~/${CHAT_DIR_NAME}`,
        referenceSession,
      );
      if (isContextStale()) return;
      if (!modelResult.ok) {
        reportAssistantError(modelResult.message);
        return;
      }

      const scopedWsRef: WorkspaceRef =
        targetWorkspaceRef && targetWorkspaceRef.hostId === targetHostId
          ? targetWorkspaceRef
          : {
              kind: "workspace",
              key: toHostScopedKey(targetHostId, targetWorkspaceId),
              hostId: targetHostId,
              id: targetWorkspaceId,
            };
      const wsHandle = paseo.workspaces.ref(scopedWsRef);
      const shouldBindCreated =
        personalAssistantState.status === "unbound" ||
        personalAssistantState.status === "invalid_binding";

      // R6：新建助理主会话与分支均写入统一专属归属元数据，与旧 Bot 自由对话分组严格隔离
      // 使用主会话工作区和模型。模板作为会话指令，不发送消息或自动执行任务。
      const weekly = intent === "weekly_report";
      const created = await wsHandle.agents.create({
        config: {
          provider: modelResult.providerModel,
          ...(intent ? { systemPrompt: weekly
            ? "写周报：根据用户提供的本周工作与当前工作区上下文，按进展与成果、风险与阻塞、下周计划整理。缺少信息先询问，不虚构、不外发。"
            : "随手问：结合当前工作区和用户给出的上下文，简明回答，缺少关键信息时先询问。" } : {}),
        },
        ...(intent ? { title: weekly ? "写周报" : "随手问" } : {}),
        metadata: {
          ...buildPersonalAssistantCreateMetadata(shouldBindCreated ? "primary" : "branch"),
          [TASK_TRACK_META_KEY]: "daily",
          ...(intent ? { [DAILY_CATEGORY_META_KEY]: intent } : {}),
        },
      });

      // S2：异步返回后核验挂载、主机、请求序号与绑定版本；过期回包保留远端会话但不改绑定不抢导航
      if (isContextStale()) {
        if (isMountedRef.current) {
          refreshMultiRepoWorkspaces();
        }
        return;
      }

      if (shouldBindCreated) {
        setPersonalAssistantBinding(targetHostId, {
          hostId: targetHostId,
          agentId: created.id,
          workspaceId: targetWorkspaceId,
          boundAt: new Date().toISOString(),
        });
      } else if (
        personalAssistantState.status === "bound" &&
        personalAssistantState.bindingSource === "auto_unique" &&
        personalAssistantState.primarySession &&
        personalAssistantState.primarySession.hostId === targetHostId
      ) {
        // 原主会话仅靠唯一助理归属自动收敛时，在创建第 2 条分支会话成功后固化原主绑定
        const currentPrimary = personalAssistantState.primarySession;
        setPersonalAssistantBinding(currentPrimary.hostId, {
          hostId: currentPrimary.hostId,
          agentId: currentPrimary.id,
          workspaceId: currentPrimary.workspaceId,
          boundAt: new Date().toISOString(),
        });
      }

      refreshMultiRepoWorkspaces();

      openCreatedAssistant(targetHostId, created.id, intent);
    } catch {
      if (!isContextStale()) reportAssistantError("新建个人助理会话失败，请重试");
    } finally {
      if (inFlightAssistantSessionRef.current === requestSeq) {
        inFlightAssistantSessionRef.current = null;
      }
      if (isMountedRef.current) {
        setOpeningAssistantSession(false);
      }
    }
  }, [
    assistantContext,
    backgroundWorkspaces,
    canCreateAssistantSession,
    managedBotDirs,
    openCreatedAssistant,
    uiState.personalAssistantBindingByHost,
    openingAssistantSession,
    paseo,
    personalAssistantState,
    refreshMultiRepoWorkspaces,
    reportAssistantError,
    sidebarModel.chatEntries,
    workspaces,
  ]);

  // V2 双轨任务流视图模型（融合 chatEntries / botsEntries / managedBotDirs 确定性分流，严禁暴露路径与目录树）
  const taskFlowModel = useMemo(() => {
    const chatWorkspaceKeys = new Set(
      sidebarModel.chatEntries.map((entry) =>
        toHostScopedKey(entry.workspace.hostId, entry.workspace.id),
      ),
    );
    const botsWorkspaceKeys = new Set([
      ...sidebarModel.botsEntries.map((entry) =>
        toHostScopedKey(entry.workspace.hostId, entry.workspace.id),
      ),
      ...localBotWorkspaceEntries.map((entry) =>
        toHostScopedKey(entry.workspace.hostId, entry.workspace.id),
      ),
    ]);
    const mergedTaskFlowWorkspaces = mergeTaskFlowWorkspaces(
      workspaces,
      backgroundWorkspaces,
      managedBotDirs,
      botsWorkspaceKeys,
    );
    // ACP 等待授权时快照仍可为 running。按宿主和会话复用顶部订阅，仅投影到任务流。
    const taskFlowAgents = agents.map(agent =>
      isAssistantTaskPendingConfirm(agent, livePendingPermissionsByKey)
        ? { ...agent, requiresAttention: true, attentionReason: "permission" as const }
        : agent,
    );
    const taskFlowGroupedAgents = groupAgentsByWorkspace(
      mergedTaskFlowWorkspaces,
      multiRepoMap,
      taskFlowAgents,
    );
    // 为受管 Bot 工作区注入真实 Bot 名与本地配置的 defaultTrack，避免副标签回退为「Bot」并支持按 Bot 切换轨道
    const enrichedTaskFlowWorkspaces = mergedTaskFlowWorkspaces.map((ws) => {
      const wsKey = toHostScopedKey(ws.hostId, ws.id);
      const isManagedBot =
        botsWorkspaceKeys.has(wsKey) ||
        isManagedBotPathHint(ws.directory) ||
        isManagedBotPathHint(ws.projectRootPath) ||
        isLocalManagedBotWorkspace(ws, managedBotDirs);
      const matchedBot = isManagedBot
        ? matchBotForWorkspace(ws, effectiveBotsState.effectiveBots)
        : null;
      if (!matchedBot) return ws;
      return {
        ...ws,
        botName: matchedBot.name,
        ...(matchedBot.defaultTrack ? { botDefaultTrack: matchedBot.defaultTrack } : {}),
      };
    });
    const melosWatchBindings = melosWatchBindingsQuery.data
      ? {
          byWorkspaceId: melosWatchBindingsQuery.data.byWorkspaceId,
          byAgentId: melosWatchBindingsQuery.data.byAgentId,
          hostId: currentHostId,
        }
      : undefined;
    const cwdConflictByWorkspaceKey = buildWorkspaceCwdConflictMap({
      workspaces: mergedTaskFlowWorkspaces,
      agents: taskFlowAgents,
      multiRepoMap,
    });
    return buildTaskFlowModel({
      workspaces: enrichedTaskFlowWorkspaces,
      assistantAgentKeys: assistantRows.assistantAgentKeys,
      agentsByWorkspaceKey: taskFlowGroupedAgents,
      multiRepoByWorkspaceKey: multiRepoMap,
      chatWorkspaceKeys,
      botsWorkspaceKeys,
      managedBotDirs,
      melosWatchBindings,
      externalTasks,
      cwdConflictByWorkspaceKey,
    });
  }, [
    agents,
    livePendingPermissionsByKey,
    assistantRows.assistantAgentKeys,
    backgroundWorkspaces,
    currentHostId,
    effectiveBotsState.effectiveBots,
    externalTasks,
    localBotWorkspaceEntries,
    managedBotDirs,
    melosWatchBindingsQuery.data,
    multiRepoMap,
    sidebarModel.botsEntries,
    sidebarModel.chatEntries,
    workspaces,
  ]);

  const handleStartTaskFlowRequirement = useCallback(
    async (rawRequirementText: string): Promise<boolean> => {
      const trimmed = rawRequirementText.trim();
      if (!trimmed) {
        toast.show("请输入需求描述", { variant: "error" });
        return false;
      }
      if (startingTaskFlowRef.current) return false;
      startingTaskFlowRef.current = true;
      try {
        const result = await startAiSessionPlanning({ requirementText: trimmed });
        void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
        if (!isMountedRef.current) return false;
        const targetHostId =
          currentHostId ?? workspaces[0]?.hostId ?? "local";
        const planningAgentId = result.planningSession?.agentId?.trim();
        setExternalPluginActive(false);
        setClickedExternalId(null);
        if (planningAgentId) {
          navigateAndDismiss(
            () =>
              navigation.openAgent({
                kind: "agent",
                id: planningAgentId,
                hostId: targetHostId,
                key: toHostScopedKey(targetHostId, planningAgentId),
              }),
            dismiss,
            layout,
          );
        } else {
          navigateAndDismiss(
            () =>
              navigation.openWorkspace({
                kind: "workspace",
                id: result.workspaceId,
                hostId: targetHostId,
                key: toHostScopedKey(targetHostId, result.workspaceId),
              }),
            dismiss,
            layout,
          );
        }
        queueMicrotask(() => hostNavRailController.current?.rescan());
        toast.show("已创建空多仓工作区并启动只读规划会话", { variant: "success" });
        return true;
      } catch (err) {
        if (isMountedRef.current) {
          const message = err instanceof Error ? err.message : String(err);
          toast.show(`启动新需求规划失败: ${message || "未知错误"}`, { variant: "error" });
        }
        return false;
      } finally {
        startingTaskFlowRef.current = false;
      }
    },
    [
      currentHostId,
      dismiss,
      layout,
      navigation,
      queryClient,
      startAiSessionPlanning,
      toast,
      workspaces,
    ],
  );

  // 打开失败空多仓工作区并同步拉起 Multi-Repo Changes 面板（仅限同主机且非紧凑布局，防止跨主机误传与 dismiss 竞态）
  const handleOpenFailedWorkspaceWithChanges = useCallback(
    (workspace: SidebarWorkspaceItem) => {
      if (
        !onOpenChangesPanel ||
        !currentHostId ||
        workspace.hostId !== currentHostId ||
        !canOpenWorkspaceChangesPanel(layout?.compact ?? true)
      ) {
        handleOpenWorkspaceWithDismiss(workspace.ref);
        return;
      }
      try {
        setExternalPluginActive(false);
        setClickedExternalId(null);
        navigateAndDismiss(
          () => {
            navigation.openWorkspace(workspace.ref);
            onOpenChangesPanel(workspace.id);
          },
          dismiss,
          layout,
        );
        queueMicrotask(() => hostNavRailController.current?.rescan());
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        toast.show(`打开工作区失败: ${message}`, { variant: "error" });
      }
    },
    [
      currentHostId,
      dismiss,
      handleOpenWorkspaceWithDismiss,
      layout,
      navigation,
      onOpenChangesPanel,
      toast,
    ],
  );

  // CR P1-2：无 agentId 的 failed 规划空工作区点击时优先调 retryPlanningSessionRpc 恢复并进入新会话，失败回退打开工作区与 Changes 面板（经空态页重试/放弃）
  const handleRetryOrOpenFailedPlanningWorkspace = useCallback(
    (workspace: SidebarWorkspaceItem, _meta: MultiRepoMeta) => {
      if (!currentHostId || workspace.hostId !== currentHostId) {
        handleOpenFailedWorkspaceWithChanges(workspace);
        return;
      }
      const wsKey = toHostScopedKey(workspace.hostId, workspace.id);
      if (retryingPlanningKeysRef.current.has(wsKey)) return;
      retryingPlanningKeysRef.current.add(wsKey);
      void runRetryPlanningSession({
        workspaceId: workspace.id,
        retryRpc: retryPlanningSession,
        onInvalidate: () => {
          void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
        },
        onSuccess: (nextAgentId) => {
          if (!isMountedRef.current) return;
          toast.show("已重新启动规划会话", { variant: "success" });
          handleOpenAgentWithDismiss({
            kind: "agent",
            id: nextAgentId,
            hostId: workspace.hostId,
            key: toHostScopedKey(workspace.hostId, nextAgentId),
          });
        },
        onError: (errText) => {
          if (!isMountedRef.current) return;
          toast.error(errText);
          handleOpenFailedWorkspaceWithChanges(workspace);
        },
      }).finally(() => {
        retryingPlanningKeysRef.current.delete(wsKey);
      });
    },
    [
      currentHostId,
      handleOpenAgentWithDismiss,
      handleOpenFailedWorkspaceWithChanges,
      queryClient,
      retryPlanningSession,
      toast,
    ],
  );

  const handleOpenTaskFlowAgent = useCallback(
    (hostId: string, agentId: string) => {
      const matchedAgent = agents.find((a) => a.hostId === hostId && a.id === agentId);
      if (matchedAgent) {
        handleOpenAgentWithDismiss(matchedAgent.ref);
        return;
      }
      handleOpenAgentWithDismiss({
        kind: "agent",
        key: toHostScopedKey(hostId, agentId),
        hostId,
        id: agentId,
      });
    },
    [agents, handleOpenAgentWithDismiss],
  );

  const handleOpenTaskFlowCard = useCallback(
    (card: TaskFlowCard) => {
      // Phase B2：外部任务卡片点击经原子信箱转发至目标插件（fail-open，不阻塞用户操作）
      if (card.targetAction === "external_open" && card.externalOpen) {
        const target = card.externalOpen;
        void requestExternalTaskOpen(target)
          .then((res) => {
            if (!isMountedRef.current) return;
            if (res && res.ok === false) {
              toast.show("打开外部任务失败，请稍后重试", { variant: "error" });
              return;
            }
            navigateAndDismiss(() => {}, dismiss, layout);
          })
          .catch(() => {
            if (isMountedRef.current) {
              toast.show("打开外部任务失败，请稍后重试", { variant: "error" });
            }
          });
        return;
      }
      // V2 智能路由：open_planning 必须先于 targetAgentId 分支，优先直入规划会话或失败空工作区恢复路径（无旧规划大屏）
      if (card.targetAction === "open_planning") {
        const meta = multiRepoMap.get(toHostScopedKey(card.hostId, card.workspaceId));
        const planningAgentId = meta?.planningSession?.agentId?.trim();
        if (planningAgentId) {
          const matchedPlanningAgent = agents.find(
            (a) => a.hostId === card.hostId && a.id === planningAgentId,
          );
          handleOpenAgentWithDismiss(
            matchedPlanningAgent?.ref ?? {
              kind: "agent",
              id: planningAgentId,
              hostId: card.hostId,
              key: toHostScopedKey(card.hostId, planningAgentId),
            },
          );
          return;
        }
        const matchedWorkspace = workspaces.find(
          (ws) => ws.hostId === card.hostId && ws.id === card.workspaceId,
        );
        if (matchedWorkspace && meta && isFailedPlanningWithoutAgent(meta)) {
          handleRetryOrOpenFailedPlanningWorkspace(matchedWorkspace, meta);
          return;
        }
      }
      if (card.targetAgentId) {
        const matchedAgent = agents.find(
          (a) => a.hostId === card.hostId && a.id === card.targetAgentId,
        );
        if (matchedAgent) {
          handleOpenAgentWithDismiss(matchedAgent.ref);
          return;
        }
      }
      const matchedWorkspace = workspaces.find(
        (ws) => ws.hostId === card.hostId && ws.id === card.workspaceId,
      );
      if (matchedWorkspace) {
        handleOpenWorkspaceWithDismiss(matchedWorkspace.ref);
      }
    },
    [
      agents,
      dismiss,
      handleOpenAgentWithDismiss,
      handleOpenWorkspaceWithDismiss,
      handleRetryOrOpenFailedPlanningWorkspace,
      layout,
      multiRepoMap,
      requestExternalTaskOpen,
      toast,
      workspaces,
    ],
  );

  // 打开 Work Hub DChat轨道：原生直达仅在打开成功后收起抽屉一次，失败时绝不静默跳默认看板
  const handleOpenDchatTwin = useCallback(
    (dchatItemId?: string) => {
      if (assistantHostId && currentHostIdRef.current !== assistantHostId) return;
      const workHubNavItem = globalNavItems.find(
        (item) =>
          Boolean(item.testId?.toLowerCase().startsWith("plugin-sidebar-melos-hub-")) ||
          /^work hub(?:\s|$)/i.test(item.label.trim()),
      );
      const runFallback = (afterOpenFailure: boolean) => {
        if (hasWebDomAccess) {
          const g = globalThis as {
            readonly location?: { readonly pathname?: string };
            readonly history?: {
              readonly pushState?: (state: unknown, title: string, url: string) => void;
            };
            readonly dispatchEvent?: (event: unknown) => boolean;
            readonly PopStateEvent?: new (type: string) => unknown;
            readonly Event?: new (type: string) => unknown;
            [key: string]: unknown;
          };
          // 写入短时效跨插件一次性意图（10s TTL，melos-board 挂载或收到事件后立即清除），
          // 解决 Electron 桌面端非 /h/<hostId> pathname 及宿主侧栏按钮无 params 直落默认看板的问题
          writePendingDchatTwinNav(g, dchatItemId);
          // 前台工作台会同步取走意图。再次点宿主入口会新开默认看板，盖住已选中的详情。
          dispatchDchatTwinNavEvent(g);
          if (g[DCHAT_TWIN_PENDING_NAV_KEY] === undefined) {
            navigateAndDismiss(() => {}, dismiss, layout);
            return;
          }
          if (workHubNavItem) {
            try {
              navigateAndDismiss(
                () => {
                  if (!selectExternalNavItem(workHubNavItem, true)) {
                    throw new Error("work hub nav click returned false");
                  }
                },
                dismiss,
                layout,
              );
              return;
            } catch {
              // 侧栏主入口点击异常或明确失败时继续降级至 URL 跳转
            }
          }
          const targetUrl = buildDchatTwinSurfaceUrl(g.location?.pathname, dchatItemId);
          if (workHubNavItem && targetUrl && typeof g.history?.pushState === "function" && typeof g.dispatchEvent === "function") {
            try {
              navigateAndDismiss(
                () => {
                  g.history!.pushState!(null, "", targetUrl);
                  const event =
                    typeof g.PopStateEvent === "function"
                      ? new g.PopStateEvent("popstate")
                      : typeof g.Event === "function"
                        ? new g.Event("popstate")
                        : null;
                  if (event) {
                    g.dispatchEvent!(event);
                  }
                  dispatchDchatTwinNavEvent(g);
                },
                dismiss,
                layout,
              );
              setExternalPluginActive(true);
              queueMicrotask(() => hostNavRailController.current?.rescan());
              setTimeout(() => hostNavRailController.current?.rescan(), 120);
              return;
            } catch {
              // URL 导航失败时继续降级至提示
            }
          }
          // 未能触发任何导航路径时立即清理未送达意图，防止后续手动点击 Work Hub 误跳
          clearPendingDchatTwinNav(g);
        }
        // 原生端无 Web DOM 无法通过 pending 意图或 URL 参数直达分身，禁止静默点击默认 Work Hub 看板或收起抽屉
        if (afterOpenFailure) {
          toast.show("未能打开待办，请前往 Work Hub → 任务流 → DChat 智能助理收件箱", {
            variant: "error",
          });
          return;
        }
        toast.show(
          hasWebDomAccess
            ? "未找到待办入口，请确认 Work Hub 可用后进入任务流 → DChat 智能助理收件箱"
            : "请在 Work Hub → 任务流 → DChat 智能助理收件箱查看待办",
          { variant: hasWebDomAccess ? "info" : "error" },
        );
      };

      if (onOpenDchatTwin) {
        const seq = ++dchatTwinOpenSeqRef.current;
        let openResult: Promise<void> | void;
        try {
          openResult = onOpenDchatTwin(dchatItemId, assistantHostId ?? undefined);
        } catch {
          // 同步异常：不收起抽屉，按目标降级或弹出明确错误指引
          runFallback(true);
          return;
        }
        if (
          openResult &&
          (typeof openResult === "object" || typeof openResult === "function") &&
          typeof (openResult as PromiseLike<unknown>).then === "function"
        ) {
          // 异步打开在 settle 前严禁收起抽屉；以 seq 防止旧请求覆盖新点击结果
          void Promise.resolve(openResult).then(
            () => {
              if (!isMountedRef.current || seq !== dchatTwinOpenSeqRef.current) return;
              navigateAndDismiss(() => {}, dismiss, layout);
            },
            () => {
              if (!isMountedRef.current || seq !== dchatTwinOpenSeqRef.current) return;
              runFallback(true);
            },
          );
          return;
        }
        navigateAndDismiss(() => {}, dismiss, layout);
        return;
      }

      runFallback(false);
    },
    [
      dismiss,
      globalNavItems,
      hasWebDomAccess,
      layout,
      assistantHostId,
      onOpenDchatTwin,
      selectExternalNavItem,
      toast,
    ],
  );

  // V4 状态 A：点击最左侧顶部「工作台」图标 -> 立即清除外部激活态、重新展开第二列，若停留在外部插件页则同步切回工作台主视图
  const handleSelectWorkspaces = useCallback(() => {
    const pathname = (globalThis as { location?: { readonly pathname?: string } }).location?.pathname ?? null;
    const onExternalPage = isExternalActive || isExternalPluginPathname(pathname);
    setExternalPluginActive(false);
    setClickedExternalId(null);
    if (onExternalPage) {
      const fallbackAgent = active.agent ?? lastActiveAgentRef.current;
      const fallbackWorkspace =
        active.workspace ?? lastActiveWorkspaceRef.current ?? workspaces[0]?.ref ?? null;
      if (fallbackAgent) {
        handleOpenAgentWithDismiss(fallbackAgent);
      } else if (fallbackWorkspace) {
        handleOpenWorkspaceWithDismiss(fallbackWorkspace);
      }
      queueMicrotask(() => hostNavRailController.current?.rescan());
      setTimeout(() => hostNavRailController.current?.rescan(), 120);
    }
  }, [
    active.agent,
    active.workspace,
    handleOpenAgentWithDismiss,
    handleOpenWorkspaceWithDismiss,
    isExternalActive,
    workspaces,
  ]);

  // 点击携带 panelId 的外部徽标：仅当目标工作区属于当前 Host 且宿主回调可用时打开目标 explorer 面板，跨 Host 降级为仅聚焦工作区
  const handleOpenExternalBadgePanel = useCallback(
    (workspace: SidebarWorkspaceItem, badge: ExternalWorkspaceBadge) => {
      const isSameHost = Boolean(currentHostId && workspace.hostId === currentHostId);
      if (badge.panelId && onOpenExternalPanel && isSameHost) {
        onOpenExternalPanel(workspace.id, workspace.hostId, badge.panelId, workspace.ref);
        return;
      }
      handleOpenWorkspaceWithDismiss(workspace.ref);
    },
    [currentHostId, handleOpenWorkspaceWithDismiss, onOpenExternalPanel],
  );

  // 渲染单个单仓工作区行（含 1-repo 聚合特例：保留 P1-4 聚合操作菜单并将工作区归档收敛至操作菜单）
  const renderSingleWorkspaceEntry = useCallback(
    (entry: UnifiedWorkspaceEntry<SidebarWorkspaceItem, SidebarAgentItem>) => {
      const wsKey = entry.scopedKey;
      const capabilities = resolveWorkspaceCapabilities(entry);
      const singleMetaRepo = entry.meta?.repos[0] ?? null;
      const singleCreatingKey = singleMetaRepo ? `${wsKey}:${singleMetaRepo.id}` : wsKey;
      const tempExpandedParentKeys = hasSearchQuery
        ? collectSearchExpandedKeys({ searchQuery, agentForest: entry.agentForest }).parentAgentKeys // 改动原因：搜索态下为单仓父会话树收集命中的祖先父会话键；业务背景：TC-SSF001-08 单仓深层搜索展开；影响范围：SingleWorkspaceRow
        : activeSelectionExpanded.parentAgentKeys; // 改动原因：非搜索态透传当前选中会话的祖先父会话键集合；业务背景：TC-SSF001-08；影响范围：SingleWorkspaceRow

      return (
        <SingleWorkspaceRow
          key={wsKey}
          workspace={entry.workspace}
          meta={entry.meta}
          cwdConflict={entry.cwdConflict}
          capabilities={capabilities}
          agentForest={entry.agentForest}
          childWorkspaces={entry.childWorkspaces}
          selectedAgentRow={effectiveSelectedAgentRow}
          onSelectAgentRow={handleSelectAgentRow}
          searchLocked={hasSearchQuery}
          expandedParentAgents={uiState.expandedParentAgents}
          collapsedParentAgents={uiState.collapsedParentAgents}
          expandedParentWorkspaces={uiState.expandedParentWorkspaces}
          collapsedParentWorkspaces={uiState.collapsedParentWorkspaces}
          tempExpandedParentKeys={
            hasSearchQuery
              ? (sidebarModel.tempExpansion?.parentAgentKeys ?? tempExpandedParentKeys)
              : tempExpandedParentKeys
          } // 改动原因：透传搜索（含 D1/D3）或非搜索选中穿透临时展开父会话键集合；业务背景：TC-SSF001-08/09；影响范围：SingleWorkspaceRow
          hasSearchQuery={hasSearchQuery} // 改动原因：透传搜索态标志供单仓折叠条临时展开与禁用；业务背景：挂载点 2；影响范围：SingleWorkspaceRow
          expandedInactiveGroups={expandedInactiveGroups} // 改动原因：透传未活跃折叠条局部内存状态；业务背景：挂载点 2；影响范围：SingleWorkspaceRow
          onToggleInactiveGroup={toggleInactiveGroup} // 改动原因：透传未活跃折叠条切换回调；业务背景：挂载点 2；影响范围：SingleWorkspaceRow
          tempExpandedWorkspaceKeys={
            hasSearchQuery
              ? sidebarModel.tempExpansion?.parentWorkspaceKeys
              : activeSelectionExpanded.parentWorkspaceKeys
          }
          tempExpandedRepoKeys={
            hasSearchQuery
              ? sidebarModel.tempExpansion?.scopedRepoKeys
              : activeSelectionExpanded.multiRepoKeys
          }
          collapsedMultiRepos={uiState.collapsedMultiRepos}
          focusedRepoByWorkspace={uiState.focusedRepoByWorkspace}
          activeWorkspaceKey={activeWorkspaceKey}
          activeAgentKey={activeAgentKey}
          creatingSession={creatingRepoKey === singleCreatingKey || quickCreatingKey === singleCreatingKey}
          creatingRepoKey={creatingRepoKey}
          createLocked={Boolean(quickCreateLockedKeys[singleCreatingKey])} // 仅在快捷创建后置跳转失败 3000ms 锁期内禁用行尾 +
          mobileOrCompact={mobileOrCompact} // 改动原因：MOB001-T03 透传移动/紧凑端标志至单仓行；影响范围：MultiRepoSidebar
          compactLayout={Boolean(layout?.compact)}
          themeColors={theme.colors}
          palette={palette}
          onOpenWorkspace={handleOpenWorkspaceWithDismiss} // 改动原因：MOB001-T02 传入带 navigateAndDismiss 的工作区导航回调
          onOpenExternalBadgePanel={handleOpenExternalBadgePanel}
          onOpenAgent={handleOpenAgentWithDismiss} // 改动原因：MOB001-T02 传入带 navigateAndDismiss 的会话导航回调
          onCreateWorkspaceSession={handleCreateWorkspaceSession}
          onCreateWorkspaceRootSession={handleOpenCreateWorkspaceRootModal}
          onCreateRepoSession={handleOpenCreateRepoModal}
          onOpenActionMenu={handleOpenActionMenu} // 改动原因：MOB001-T03 改经焦点捕获打开器打开 ActionMenu；影响范围：SingleWorkspaceRow
          onArchiveAgent={handleArchiveAgent}
          onOpenAgentActionMenu={handleOpenAgentActionMenu} // 改动原因：MOB001-T03 透传子会话操作菜单回调；影响范围：SingleWorkspaceRow
        />
      );
    },
    [
      activeAgentKey,
      activeSelectionExpanded.multiRepoKeys,
      activeSelectionExpanded.parentAgentKeys,
      activeSelectionExpanded.parentWorkspaceKeys,
      activeWorkspaceKey,
      creatingRepoKey,
      expandedInactiveGroups,
      handleArchiveAgent,
      handleCreateWorkspaceSession,
      handleOpenCreateRepoModal,
      handleOpenCreateWorkspaceRootModal,
      handleSelectAgentRow,
      handleOpenActionMenu, // 改动原因：MOB001-T03 补充焦点捕获菜单打开器依赖
      handleOpenAgentActionMenu, // 改动原因：MOB001-T03 补充会话菜单打开器依赖
      handleOpenAgentWithDismiss, // 改动原因：MOB001-T02 替换依赖为带守卫的会话导航回调
      handleOpenExternalBadgePanel,
      handleOpenWorkspaceWithDismiss, // 改动原因：MOB001-T02 替换依赖为带守卫的工作区导航回调
      hasSearchQuery,
      layout?.compact,
      mobileOrCompact, // 改动原因：MOB001-T03 补充布局形态依赖
      palette,
      theme.colors,
      projectSnapshotByScopedId,
      quickCreateLockedKeys, // 响应后置跳转失败 3000ms 锁到期自动解除禁用
      quickCreatingKey, // 响应快捷创建在途忙碌态切换
      searchQuery,
      toggleInactiveGroup,
      effectiveSelectedAgentRow,
      sidebarModel.tempExpansion,
      uiState.collapsedMultiRepos,
      uiState.collapsedParentAgents,
      uiState.collapsedParentWorkspaces,
      uiState.expandedParentAgents,
      uiState.expandedParentWorkspaces,
      uiState.focusedRepoByWorkspace,
    ],
  );

  // 统一列表平级渲染：单仓项目分组（可折叠）与多仓工作区同等地位混排
  const renderUnifiedItem = (
    item: UnifiedSidebarItem<SidebarWorkspaceItem, SidebarAgentItem>,
  ) => {
    if (item.kind === "multi-repo") {
      const entry = item.entry;
      const wsKey = item.scopedKey;
      if (!entry.meta) return null;
      return (
        <MultiRepoWorkspaceSection
          key={wsKey}
          workspace={entry.workspace}
          meta={entry.meta}
          cwdConflict={entry.cwdConflict}
          unassignedAgentForest={entry.unassignedAgentForest} // MSG-001：传递聚合区未归位会话森林供上半区渲染
          repoSessionGroups={entry.repoSessionGroups} // MSG-001：传递各子仓归位会话分组供下半区挂载
          collapsed={Boolean(uiState.collapsedMultiWorkspaces[wsKey])}
          collapsedMultiRepos={uiState.collapsedMultiRepos} // MSG-001：传递持久化子仓折叠态映射表
          searchQuery={searchQuery} // MSG-001：传递搜索词触发三级折叠搜索临时展开
          focusedRepoId={uiState.focusedRepoByWorkspace[wsKey] ?? null}
          focusedRepoByWorkspace={uiState.focusedRepoByWorkspace}
          selectedAgentRow={effectiveSelectedAgentRow}
          onSelectAgentRow={handleSelectAgentRow}
          expandedParentAgents={uiState.expandedParentAgents}
          activeExpandedWorkspace={activeSelectionExpanded.multiWorkspaceKeys.has(wsKey)} // 改动原因：透传非搜索态多仓工作区选中穿透标志；业务背景：TC-SSF001-08；影响范围：MultiRepoWorkspaceSection
          activeExpandedRepoKeys={activeSelectionExpanded.multiRepoKeys} // 改动原因：透传非搜索态子仓选中穿透键集合；业务背景：TC-SSF001-08；影响范围：MultiRepoWorkspaceSection
          activeTempExpandedParentKeys={activeSelectionExpanded.parentAgentKeys} // 改动原因：透传非搜索态父会话选中穿透键集合；业务背景：TC-SSF001-08；影响范围：MultiRepoWorkspaceSection
          expandedInactiveGroups={expandedInactiveGroups} // 改动原因：透传未活跃折叠条局部内存状态；业务背景：挂载点 3/4；影响范围：MultiRepoWorkspaceSection
          onToggleInactiveGroup={toggleInactiveGroup} // 改动原因：透传未活跃折叠条切换回调；业务背景：挂载点 3/4；影响范围：MultiRepoWorkspaceSection
          collapsedParentAgents={uiState.collapsedParentAgents}
          expandedParentWorkspaces={uiState.expandedParentWorkspaces}
          collapsedParentWorkspaces={uiState.collapsedParentWorkspaces}
          tempExpandedParentKeys={
            hasSearchQuery
              ? sidebarModel.tempExpansion?.parentAgentKeys
              : activeSelectionExpanded.parentAgentKeys
          }
          tempExpandedWorkspaceKeys={
            hasSearchQuery
              ? sidebarModel.tempExpansion?.parentWorkspaceKeys
              : activeSelectionExpanded.parentWorkspaceKeys
          }
          tempExpandedRepoKeys={
            hasSearchQuery
              ? sidebarModel.tempExpansion?.scopedRepoKeys
              : activeSelectionExpanded.multiRepoKeys
          }
          childWorkspaces={entry.childWorkspaces}
          activeWorkspaceKey={activeWorkspaceKey}
          activeAgentKey={activeAgentKey}
          creatingRepoKey={creatingRepoKey}
          mobileOrCompact={mobileOrCompact} // 改动原因：MOB001-T03 透传移动/紧凑端标志至多仓工作区；影响范围：MultiRepoSidebar
          compactLayout={Boolean(layout?.compact)}
          isCurrentHost={Boolean(currentHostId && entry.workspace.hostId === currentHostId)}
          themeColors={theme.colors}
          palette={palette}
          onOpenWorkspace={handleOpenWorkspaceWithDismiss} // 改动原因：MOB001-T02 传入带 navigateAndDismiss 的工作区导航回调
          onOpenExternalBadgePanel={handleOpenExternalBadgePanel}
          onOpenAgent={handleOpenAgentWithDismiss} // 改动原因：MOB001-T02 传入带 navigateAndDismiss 的会话导航回调
          onCreateWorkspaceRootSession={handleOpenCreateWorkspaceRootModal} // 方案 A：多仓工作区顶行 `+` 打开聚合根新建弹窗
          onCreateRepoSession={handleOpenCreateRepoModal} // 方案 A：多仓子仓行 `+` 打开子仓新建弹窗
          onCreateWorkspaceSession={handleCreateWorkspaceSession}
          onArchiveAgent={handleArchiveAgent}
          onOpenArchiveModal={setArchiveTarget}
          onOpenActionMenu={handleOpenActionMenu} // 改动原因：MOB001-T03 改经焦点捕获打开器打开 ActionMenu；影响范围：MultiRepoWorkspaceSection
          onRetryFailedPlanningWorkspace={handleRetryOrOpenFailedPlanningWorkspace}
          onRequestDetachRepo={setDetachTarget} // 改动原因：透传子仓行「移除服务」动作打开移除确认弹窗（MRS-001 切片 4C）；业务背景：子仓行直达移除预检；影响范围：MultiRepoWorkspaceSection
          onOpenAgentActionMenu={handleOpenAgentActionMenu} // 改动原因：MOB001-T03 透传会话操作菜单打开器；影响范围：MultiRepoWorkspaceSection
        />
      );
    }

    const choiceKey=JSON.stringify([item.hostId,boundAssistant?.workspaceId,item.groupKey]);
    const ownedCollapsed=assistantGroup(item,boundAssistant,hasSearchQuery,
      folderChoices[choiceKey] ?? (item.hostId===boundAssistant?.hostId ? assistantFolderPreference(choiceKey) : undefined));
    const tempExpandedProjectGroup = Boolean(
      hasSearchQuery && sidebarModel.tempExpansion?.projectGroupKeys?.has(item.groupKey),
    );
    return (
      <ProjectGroupSection
        key={item.groupKey}
        group={item}
        collapsed={
          ownedCollapsed!==null ? ownedCollapsed : tempExpandedProjectGroup || hasSearchQuery
            ? false
            : (Boolean(uiState.collapsedProjectGroups[item.groupKey]) && !activeSelectionExpanded.projectGroupKeys.has(item.groupKey))
        } // 改动原因：搜索态或非搜索态命中当前选中工作区/会话时渲染期临时展开所属项目分组而不写存储；业务背景：TC-SSF001-08；影响范围：ProjectGroupSection
        hasSearchQuery={hasSearchQuery} // 改动原因：透传搜索态标志禁用头折叠按钮并临时展开组内未活跃工作区；业务背景：挂载点 1；影响范围：ProjectGroupSection
        searchLocked={hasSearchQuery}
        activeWorkspaceKey={activeWorkspaceKey} // 改动原因：透传当前选中工作区键用于选中豁免；业务背景：挂载点 1；影响范围：ProjectGroupSection
        activeAgentKey={activeAgentKey} // 改动原因：透传当前选中会话键用于选中豁免；业务背景：挂载点 1；影响范围：ProjectGroupSection
        expandedInactiveGroups={expandedInactiveGroups} // 改动原因：透传未活跃折叠条局部内存状态；业务背景：挂载点 1；影响范围：ProjectGroupSection
        onToggleInactiveGroup={toggleInactiveGroup} // 改动原因：透传未活跃折叠条切换回调；业务背景：挂载点 1；影响范围：ProjectGroupSection
        mobileOrCompact={mobileOrCompact} // 改动原因：MOB001-T03 透传移动/紧凑端标志至项目分组头；影响范围：ProjectGroupSection
        palette={palette}
        onToggleCollapse={ownedCollapsed===null ? toggleProjectGroupCollapsed : () => {
          if (hasSearchQuery) return;
          assistantFolderPreference(choiceKey,!ownedCollapsed);
          setFolderChoices(prev=>({...prev,[choiceKey]:!ownedCollapsed}));
        }}
        onNewWorkspaceInProject={handleNewWorkspaceInProject}
        renderWorkspaceEntry={renderSingleWorkspaceEntry}
      />
    );
  };

  const currentSortLabel = getSidebarSortLabel(sortMode); // 改动原因：解析当前生效排序方式中文名；业务背景：供纯图标按钮无障碍名称与当前状态高亮共用；影响范围：MultiRepoSidebar.tsx
  const sortButtonLabel = `排序：${currentSortLabel}`; // 改动原因：无障碍名固定包含「排序」及当前排序方式；业务背景：满足无障碍检索与 E2E 定位；影响范围：MultiRepoSidebar.tsx
  const isNonDefaultSort = sortMode !== "status"; // 改动原因：仅在偏离新默认 status 时以强调色高亮排序图标；业务背景：DEC-SSF001-06；影响范围：MultiRepoSidebar.tsx
  const isNativeSortDisabled = Platform.OS !== "web" && (!nativeSortReady || nativeSortBusy || nativeSortInFlightRef.current); // 改动原因：原生端仅在设备文档就绪且未提交中开放选项点击；业务背景：对齐设置页防重入守卫；影响范围：MultiRepoSidebar.tsx
  const sortToolbarButton = ( // 改动原因：构建展开/收起工具栏共用的纯图标排序快捷按钮；业务背景：只在「新建工作区／AI 建区」行右侧图标组放图标，所有宽度无可见文字；影响范围：MultiRepoSidebar.tsx
    <Pressable
      testID="sidebar-sort-btn" // 供单元测试与 E2E 稳定定位工具栏排序按钮。
      accessibilityRole="button" // 声明按钮无障碍角色以支持键盘与读屏器操作。
      accessibilityLabel={sortButtonLabel} // 暴露含「排序」及当前排序方式的无障碍名。
      accessibilityState={{ expanded: sortMenuOpen }} // 向辅助技术同步排序菜单当前展开状态。
      onPress={() => setSortMenuOpen(true)} // 点按打开 SDK 排序菜单。
      style={({ pressed }) => [ // 沿用相邻按钮同一套紧凑图标样式与主题按压反馈。
        styles.compactIconBtn, // 复用 24x24 紧凑图标框占位，不产生挤压与溢出。
        { borderColor: palette.guide, backgroundColor: pressed ? palette.pressed : palette.hover }, // 保持与相邻紧凑图标一致的主题边框与底色。
      ]} // 结束按钮样式计算。
    >
      {/* 仅展示 Paseo 白名单 ArrowUpDown 图标，非默认排序时强调色高亮。 */}
      <Icon name="ArrowUpDown" size={13} color={isNonDefaultSort ? palette.accent : palette.muted} />
    </Pressable>
  ); // 结束工具栏纯图标排序按钮定义。

  return (
    <View
      style={[
        styles.root,
        showGlobalNavRail ? styles.shellRow : undefined,
        { backgroundColor: palette.background },
      ]}
    >
      {/* V4 需求 1 & 2：桌面 Web 最左侧固定 40px 竖向纯图标栏（移动/紧凑端不渲染且零 DOM 干预） */}
      {showGlobalNavRail ? (
        <GlobalNavRail
          items={globalNavItems}
          hostNavAvailable={hostNavAvailable}
          workspacesActive={!isExternalActive}
          activeExternalId={activeExternalId}
          hostMenuExpanded={hostMenuExpanded}
          onSelectWorkspaces={handleSelectWorkspaces}
          onSelectExternalItem={handleSelectExternalNavItem}
          onToggleHostMenu={toggleHostNativeMenuExpanded}
          palette={palette}
        />
      ) : null}

      {/* 非 Web 端挂载设备级 UI Store 持久化同步桥（与 ChangesPanel / CreateWorkspaceScreen 共享去重调度器，Web 端返回 null） */}
      <DeviceUiStoreSync />
      {/* R4：非 Web 端挂载个人助理绑定独立设备设置同步桥（Web 端返回 null，不破坏 14 字段 ui_state 契约） */}
      <PersonalAssistantBindingSync />
      {/* 只有原生侧栏挂载独立排序文档订阅。 */}
      {Platform.OS !== "web" ? <NativeSidebarSortSync onChange={setNativeSortMode} settingsRef={nativeSortSettingsRef} onReadyChange={setNativeSortReady} /> : null}

      {/* V4 状态 B：点击左侧外部全局图标时隐藏第二列让右侧 100% 全铺满；点「工作台」或移动/紧凑端即刻完整展示第二列 */}
      {!isRailOnlyMode ? (
        <View testID="sidebar-workspace-column" style={styles.workspaceColumn}>
          {/* 焊点 1B：顶部紧凑分段开关（任务流｜仓库树），适配 ~295px 净宽，一键无损切换 */}
          <View
            testID="sidebar-mode-switcher"
            style={[
              styles.modeSwitcherBar,
              { borderBottomColor: palette.guide, backgroundColor: palette.background },
            ]}
          >
            <View
              style={[
                styles.modeSwitcherTrack,
                { borderColor: palette.guide, backgroundColor: palette.hover },
              ]}
            >
              <Pressable
                testID="sidebar-mode-tasks"
                accessibilityRole="button"
                accessibilityLabel="切换到任务流视图"
                accessibilityState={{ selected: uiState.sidebarViewMode === "tasks" }}
                onPress={() => setSidebarViewMode("tasks")}
                style={({ pressed }) => [
                  styles.modeSwitcherBtn,
                  uiState.sidebarViewMode === "tasks"
                    ? { backgroundColor: palette.selected, borderColor: palette.accent }
                    : { backgroundColor: pressed ? palette.pressed : "transparent", borderColor: "transparent" },
                ]}
              >
                <Icon
                  name="Sparkles"
                  size={12}
                  color={uiState.sidebarViewMode === "tasks" ? palette.accent : palette.muted}
                />
                <Text
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  style={[
                    styles.modeSwitcherText,
                    {
                      color:
                        uiState.sidebarViewMode === "tasks" ? palette.foreground : palette.muted,
                    },
                  ]}
                >
                  任务流
                </Text>
              </Pressable>

              <Pressable
                testID="sidebar-mode-repos"
                accessibilityRole="button"
                accessibilityLabel="切换到仓库树视图"
                accessibilityState={{ selected: uiState.sidebarViewMode === "repos" }}
                onPress={() => setSidebarViewMode("repos")}
                style={({ pressed }) => [
                  styles.modeSwitcherBtn,
                  uiState.sidebarViewMode === "repos"
                    ? { backgroundColor: palette.selected, borderColor: palette.accent }
                    : { backgroundColor: pressed ? palette.pressed : "transparent", borderColor: "transparent" },
                ]}
              >
                <Icon
                  name="FolderGit2"
                  size={12}
                  color={uiState.sidebarViewMode === "repos" ? palette.accent : palette.muted}
                />
                <Text
                  numberOfLines={1}
                  style={[
                    styles.modeSwitcherText,
                    {
                      color:
                        uiState.sidebarViewMode === "repos" ? palette.foreground : palette.muted,
                    },
                  ]}
                >
                  仓库树
                </Text>
              </Pressable>
            </View>
          </View>

          {currentHostId ? (
            <ExternalTaskFeedWatcher
              key={`${currentHostId}:${externalTaskFeedGeneration}`}
              hostId={currentHostId}
              generation={externalTaskFeedGeneration}
              onSnapshot={handleExternalTaskFeedEvent}
              onStatusChange={handleExternalTaskFeedStatusChange}
            />
          ) : null}

          {creatingPlanningWorkspaceIds.map((wsId) => (
            <PlanningProgressWatcher
              key={`creating-${wsId}`}
              workspaceId={wsId}
              onEvent={handleCreatingPlanningProgressEvent}
            />
          ))}

          <PersonalAssistantSection key={personalAssistantState.targetHostId??"unbound"}
            state={personalAssistantState}
            viewMode={uiState.sidebarViewMode}
            sessions={assistantRows.sessions}
            dchatTwinSummary={dchatTwinSummaryQuery.data ?? null}
            onOpenDchatTwin={handleOpenDchatTwin}
            activeAgentKey={activeAgentKey}
            openingAssistantSession={openingAssistantSession}
            canCreateAssistantSession={canCreateAssistantSession}
            actionError={assistantActionError}
            onDismissActionError={() => setAssistantActionError(null)}
            mobileOrCompact={mobileOrCompact}
            palette={palette}
            onOpenSession={handleOpenPersonalAssistantSession}
            onNewAssistantSession={(intent) => void handleNewPersonalAssistantSession(intent)}
            onBindPrimarySession={handleBindPrimaryAssistantSession}
            onClearInvalidBinding={handleClearInvalidAssistantBinding}
            onOpenAgentActionMenu={handleOpenAgentActionMenu}
            renderBotsSection={(close) => (
              <BotsUnifiedSection
                bots={effectiveBotsState.effectiveBots}
                activeBotId={effectiveBotsState.activeBotId}
                sessionsByBotId={effectiveBotsState.sessionsByBotId}
                openingChat={openingChat}
                creatingBotId={creatingBotId}
                mobileOrCompact={mobileOrCompact}
                hasSearchQuery={hasSearchQuery}
                palette={palette}
                onSelectBot={setSelectedBotId}
                onOpenBotDrawer={bot=>{close();setDrawerBot(bot);}}
                onNewBotSession={(bot) => {close();void handleNewBotSession(bot);}}
                onOpenCreateBot={()=>{close();setCreateBotOpen(true);}}
                renderBotSessionRow={(item, index, total, _bot, _meta) => (
                  <DirectWorkspaceAgentRow
                    key={item.node.key}
                    node={item.node}
                    last={index === total - 1}
                    botName={resolveBotWorkspaceDisplayName(item.workspace)}
                    selectedAgentRow={effectiveSelectedAgentRow}
                    onSelectAgentRow={handleSelectAgentRow}
                    searchLocked={false}
                    expandedParentAgents={uiState.expandedParentAgents}
                    collapsedParentAgents={uiState.collapsedParentAgents}
                    expandedParentWorkspaces={uiState.expandedParentWorkspaces}
                    collapsedParentWorkspaces={uiState.collapsedParentWorkspaces}
                    tempExpandedParentKeys={undefined}
                    tempExpandedWorkspaceKeys={undefined}
                    tempExpandedRepoKeys={undefined}
                    collapsedMultiRepos={uiState.collapsedMultiRepos}
                    focusedRepoByWorkspace={uiState.focusedRepoByWorkspace}
                    activeWorkspaceKey={activeWorkspaceKey}
                    activeAgentKey={activeAgentKey}
                    creatingRepoKey={creatingRepoKey}
                    mobileOrCompact={mobileOrCompact}
                    compactLayout={Boolean(layout?.compact)}
                    compactInBotPanel={true}
                    flattenSubSessions={true}
                    reserveChevronSlot={false}
                    themeColors={theme.colors}
                    palette={palette}
                    onOpenWorkspace={handleOpenWorkspaceWithDismiss}
                    onOpenExternalBadgePanel={handleOpenExternalBadgePanel}
                    onOpenAgent={ref=>{close();handleOpenAgentWithDismiss(ref);}}
                    onArchiveAgent={handleArchiveAgent}
                    onCreateWorkspaceSession={handleCreateWorkspaceSession}
                    onCreateWorkspaceRootSession={handleOpenCreateWorkspaceRootModal}
                    onCreateRepoSession={handleOpenCreateRepoModal}
                    onOpenActionMenu={handleOpenActionMenu}
                    onOpenAgentActionMenu={handleOpenAgentActionMenu}
                  />
                )}
              />
            )}
          />

          {/* 同时保留两棵已挂载视图，避免视图切换卸载输入框和滚动容器。 */}
          <View style={{flex:1,minHeight:0,display:uiState.sidebarViewMode==="tasks"?"flex":"none"}}>
            <TaskFlowSidebar
              model={taskFlowModel}
              activeWorkspaceKey={activeWorkspaceKey}
              activeAgentKey={activeAgentKey}
              palette={palette}
              onSubmitNewRequirement={handleStartTaskFlowRequirement}
              onOpenDailyItem={(item) => handleOpenTaskFlowAgent(item.hostId, item.agentId)}
              onOpenCard={handleOpenTaskFlowCard}
              onOpenSession={(_card, session) =>
                handleOpenTaskFlowAgent(session.hostId, session.agentId)
              }
              onSwitchToRepos={() => setSidebarViewMode("repos")}
              dchatTwinSummary={dchatTwinSummaryQuery.data ?? null}
              onOpenDchatTwin={handleOpenDchatTwin}
            />
          </View>
          <View style={{flex:1,minHeight:0,display:uiState.sidebarViewMode==="repos"?"flex":"none"}}>
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{ paddingBottom: 18 }}
          >

            {/* 下方紧接项目工作区（分隔线 + 40px 紧凑单行搜索工具栏 + 多仓/单仓项目树） */}
            <View
              testID="sidebar-workspaces-section"
              style={{ borderTopWidth: 1, borderTopColor: palette.guide, marginTop: 4 }}
            >
              <View
                testID="sidebar-toolbar-row"
                style={[styles.toolbarRow, { borderBottomColor: palette.guide }]}
              >
                <View
                  style={[
                    styles.searchBox,
                    {
                      borderColor: palette.guide,
                      backgroundColor: palette.hover,
                    },
                  ]}
                >
                  <Icon name="Search" size={13} color={palette.muted} />
                  <TextInput
                    value={searchQuery}
                    onChangeText={setSearchQuery}
                    placeholder="筛选标题 / 分支 / 子仓 alias"
                    placeholderTextColor={palette.muted}
                    style={[styles.searchInput, { color: palette.foreground }]}
                  />
                  {searchQuery ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="清空筛选"
                      hitSlop={10}
                      onPress={() => setSearchQuery("")}
                    >
                      <Icon name="X" size={12} color={palette.muted} />
                    </Pressable>
                  ) : null}
                </View>

                <View style={styles.toolbarRightActions}>
                  {hasAnyExpanded ? (
                    <Pressable
                      testID="sidebar-toggle-subagents-btn"
                      accessibilityRole="button"
                      accessibilityLabel="折叠全部子会话"
                      disabled={hasSearchQuery}
                      accessibilityState={{ disabled: hasSearchQuery }}
                      // MSG-001：折叠子会话仅收起父子会话树，绝不写入 collapsedMultiRepos（CONTRACT-MSG001-05 / TC-MSG001-18）
                      onPress={() => {
                        if (hasSearchQuery) return;
                        collapseAllSubAgents(runningParentAgentKeys, runningParentWorkspaceKeys);
                      }}
                      style={({ pressed }) => [
                        styles.compactIconBtn,
                        {
                          borderColor: palette.guide,
                          backgroundColor: pressed ? palette.pressed : palette.hover,
                          opacity: hasSearchQuery ? 0.45 : 1,
                        },
                      ]}
                    >
                      <Icon name="ChevronsDownUp" size={13} color={palette.muted} />
                    </Pressable>
                  ) : (
                    (() => {
                      const canExpandSubAgents =
                        !hasSearchQuery &&
                        (sidebarModel.allParentKeys.length > 0 ||
                          effectiveParentWorkspaceKeys.length > 0 ||
                          hasCollapsedMultiRepos);
                      return (
                        <Pressable
                          testID="sidebar-toggle-subagents-btn"
                          accessibilityRole="button"
                          accessibilityLabel="展开全部子会话"
                          disabled={!canExpandSubAgents}
                          accessibilityState={{ disabled: !canExpandSubAgents }}
                          onPress={() => {
                            if (!canExpandSubAgents) return;
                            // MSG-001：同步展开全部父子会话树与全部已折叠多仓子仓
                            expandAllSubAgents(sidebarModel.allParentKeys, effectiveParentWorkspaceKeys);
                            expandAllMultiRepos();
                          }}
                          style={({ pressed }) => [
                            styles.compactIconBtn,
                            {
                              borderColor: palette.guide,
                              backgroundColor: pressed ? palette.pressed : palette.hover,
                              opacity: canExpandSubAgents ? 1 : 0.45,
                            },
                          ]}
                        >
                          <Icon name="ChevronsUpDown" size={13} color={palette.muted} />
                        </Pressable>
                      );
                    })()
                  )}

                  {sortToolbarButton}

                  <Pressable
                    testID="sidebar-manual-multi-repo-btn"
                    accessibilityRole="button"
                    accessibilityLabel="手动新建多仓工作区"
                    onPress={() => {
                      try {
                        onOpenCreateScreen();
                      } catch (err) {
                        toast.show(
                          `打开手动新建多仓工作区失败: ${err instanceof Error ? err.message : String(err)}`,
                          { variant: "error" },
                        );
                      }
                    }}
                    style={({ pressed }) => [
                      styles.compactIconBtn,
                      {
                        borderColor: palette.guide,
                        backgroundColor: pressed ? palette.pressed : palette.hover,
                      },
                    ]}
                  >
                    <Icon name="Plus" size={13} color={palette.accent} />
                  </Pressable>
                </View>
              </View>

              {/* 统一工作区单一列表：单仓按项目分组与多仓工作区同级混排（完整 ~319px 净宽无挤压，已过滤本地 Bot 专用目录） */}
              <View style={{ paddingHorizontal: 8, paddingTop: 6 }}>
                {workspaceTabUnifiedItems.map(renderUnifiedItem)}
              </View>
            </View>
          </ScrollView>
          </View>
        </View>
      ) : null}

      {/* L1 `...` 动作菜单弹窗（改动原因：MOB001-T03 扩展支持直属/子会话操作菜单、单主会话「归档当前会话」与「安全归档工作区」双项分离及 Web/compact 焦点回落；影响范围：ActionMenu） */}
      <Modal
        open={Boolean(menuTarget)}
        onOpenChange={(open) => {
          if (!open) {
            closeActionMenu({ restoreFocus: true }); // 改动原因：MOB001-T03 遮罩/关闭按钮触发时关闭菜单并允许焦点回落；影响范围：ActionMenu
          }
        }}
        title={
          menuTarget
            ? menuTarget.kind === "agent"
              ? `操作：${menuTarget.agent.title?.trim() || menuTarget.agent.provider}` // 会话操作菜单标题
              : `操作：${menuTarget.meta ? menuTarget.meta.slug : (menuTarget.workspace.title?.trim() || menuTarget.workspace.name)}` // 聚合工作区取 meta.slug，普通单仓取 title 或 name
            : "工作区操作"
        }
        icon={
          <Icon
            name={
              menuTarget?.kind === "agent"
                ? "MessageSquareText" // 复用 Paseo 0.18.1 白名单会话图标
                : menuTarget?.meta
                  ? "Layers"
                  : "FolderGit2"
            }
            size={16}
            color={palette.foreground}
          />
        } // 按会话/聚合/单仓区分白名单图标
      >
        <Modal.Content>
          {menuTarget
            ? (() => { // 在弹窗渲染期实时复算最新 meta 与归档/升级路由决策，保证远程/loading/error 门禁不可绕过
                if (menuTarget.kind === "agent") { // 改动原因：MOB001-T03 直属会话与子会话统一通过 ActionMenu 二次确认归档；业务背景：杜绝一点即无确认误归档；影响范围：DirectWorkspaceAgentRow 与 SubAgentBranch
                  const targetAgent = menuTarget.agent;
                  const agentTitle = targetAgent.title?.trim() || targetAgent.provider;
                  return (
                    <View style={{ gap: 8 }}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`归档会话 ${agentTitle}`}
                        onPress={() => {
                          closeActionMenu({ restoreFocus: true }); // 非跳转动作关闭后在元素仍在 DOM 时回落焦点
                          void handleArchiveAgent(targetAgent); // 仅归档目标会话，绝不触碰所属工作区
                        }}
                        style={({ pressed }) => [
                          styles.menuRow,
                          {
                            borderColor: palette.danger, // 危险归档动作采用警示红色描边提示不可逆影响
                            backgroundColor: pressed ? palette.pressed : palette.hover,
                          },
                        ]}
                      >
                        <Icon name="Archive" size={15} color={palette.danger} />
                        <View style={{ flex: 1 }}>
                          <Text style={[styles.menuRowTitle, { color: palette.danger }]}>
                            归档会话
                          </Text>
                          <Text style={[styles.menuRowHint, { color: palette.muted }]}>
                            {`仅归档会话「${agentTitle}」，不影响所属工作区`}
                          </Text>
                        </View>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="取消操作"
                        onPress={() => closeActionMenu({ restoreFocus: true })} // 用户显式取消：关闭菜单并尝试回落焦点至原触发按钮
                        style={({ pressed }) => [
                          styles.menuRow,
                          {
                            borderColor: palette.guide,
                            backgroundColor: pressed ? palette.pressed : palette.hover,
                          },
                        ]}
                      >
                        <Icon name="X" size={15} color={palette.muted} />
                        <View style={{ flex: 1 }}>
                          <Text style={[styles.menuRowTitle, { color: palette.foreground }]}>
                            取消
                          </Text>
                        </View>
                      </Pressable>
                    </View>
                  );
                }

                const singleRootAgent = menuTarget.singleRootAgent; // 改动原因：MOB001-T03 提取单主会话引用，用于清晰区分「归档当前会话」与「安全归档工作区」；影响范围：SingleWorkspaceRow 单根菜单
                // 改动原因：Spec P1-2/P1-3 抽出共享「在工作区新建会话」菜单行渲染；业务背景：统一供普通单仓（含桌面/移动）与移动/紧凑 1-repo 聚合工作区调用，同步绑定在途与 3000ms 后置失败禁用态；影响范围：ActionMenu
                const renderQuickCreateMenuRow = (
                  targetWorkspace: SidebarWorkspaceItem,
                  targetMeta: MultiRepoMeta | null,
                ) => {
                  const wsKey = toHostScopedKey(targetWorkspace.hostId, targetWorkspace.id);
                  const singleRepo = targetMeta?.repos[0] ?? null;
                  const actionKey = singleRepo ? `${wsKey}:${singleRepo.id}` : wsKey; // 1-repo 与行尾 `+` 共用子仓级锁键，普通单仓用工作区键
                  const isBusy = creatingRepoKey === actionKey || quickCreatingKey === actionKey;
                  const isLocked = Boolean(quickCreateLockedKeys[actionKey]);
                  const isDisabled = isBusy || isLocked; // 忙碌态或 3000ms 失败锁期内统一呈现可见禁用态
                  return (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ disabled: isDisabled }} // 向无障碍与单测暴露禁用态
                      disabled={isDisabled}
                      onPress={() => {
                        if (isBusy || isLocked) {
                          if (isLocked) {
                            toast.show("会话刚刚已创建，请稍后再试或从列表进入", { variant: "info" });
                          }
                          return;
                        }
                        const pendingTrigger = menuTriggerRef.current; // 改动原因：P2-1 关窗前暂存菜单触发按钮引用；业务背景：仅确认跳转离栏时抑制焦点回落，留栏失败/被锁时仍恢复焦点
                        closeActionMenu({ restoreFocus: false, preserveTrigger: true }); // 先关窗并保留引用待异步结果判定
                        void (async () => {
                          const outcome = await handleCreateWorkspaceSession(targetWorkspace, targetMeta); // 等待快捷创建与跳转执行结论
                          if (outcome === "created_and_navigated") {
                            if (menuTriggerRef.current === pendingTrigger) {
                              menuTriggerRef.current = null; // 已确认跳转离栏，清零引用并抑制焦点回落
                            }
                            cancelPendingFocusRestore();
                            return;
                          }
                          if (isMountedRef.current && !menuOpenRef.current && menuTriggerRef.current === pendingTrigger) {
                            menuTriggerRef.current = null; // 留栏分支消费触发引用并安排恢复焦点至原 ··· 按钮
                            scheduleTriggerFocusRestore(pendingTrigger);
                          }
                        })();
                      }}
                      style={({ pressed }) => [
                        styles.menuRow,
                        {
                          borderColor: palette.guide,
                          backgroundColor: pressed ? palette.pressed : palette.hover,
                          opacity: isDisabled ? 0.45 : 1, // 禁用态降权视觉反馈
                        },
                      ]}
                    >
                      <Icon name="Plus" size={15} color={isDisabled ? palette.muted : palette.accent} />
                      <View style={{ flex: 1 }}>
                        <Text style={[styles.menuRowTitle, { color: isDisabled ? palette.muted : palette.foreground }]}>
                          {"在工作区新建会话"}
                        </Text>
                        <Text style={[styles.menuRowHint, { color: palette.muted }]}>
                          {isLocked
                            ? "会话刚刚已创建，请稍后再试或从列表进入"
                            : isBusy
                              ? "正在创建新会话，请稍候..."
                              : "在当前工作区目录下发起一个新的智能体会话"}
                        </Text>
                      </View>
                    </Pressable>
                  );
                };
                const renderArchiveCurrentSessionRow = (agent: SidebarAgentItem) => { // 抽出共享行渲染，复用在移动/紧凑 1-repo 与普通单仓单主会话分支，避免重复 JSX
                  const agentTitle = agent.title?.trim() || agent.provider;
                  return (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`归档当前会话 ${agentTitle}`}
                      onPress={() => {
                        closeActionMenu({ restoreFocus: true }); // 非跳转动作关闭后回落焦点
                        void handleArchiveAgent(agent); // 仅归档当前单主会话，绝不误归档工作区
                      }}
                      style={({ pressed }) => [
                        styles.menuRow,
                        {
                          borderColor: palette.guide,
                          backgroundColor: pressed ? palette.pressed : palette.hover,
                        },
                      ]}
                    >
                      <Icon name="Archive" size={15} color={palette.warning} />
                      <View style={{ flex: 1 }}>
                        <Text style={[styles.menuRowTitle, { color: palette.foreground }]}>
                          归档当前会话
                        </Text>
                        <Text style={[styles.menuRowHint, { color: palette.muted }]}>
                          {`仅归档会话「${agentTitle}」，保留当前工作区`}
                        </Text>
                      </View>
                    </Pressable>
                  );
                };

                const liveMeta =
                  menuTarget.meta ??
                  multiRepoMap.get(toHostScopedKey(menuTarget.workspace.hostId, menuTarget.workspace.id)) ??
                  null; // 优先沿用或实时补充最新聚合元数据
                if (liveMeta) { // 聚合工作区（含 1-repo 与 MRA-002 空多仓）：适配规划态快捷入口及常规多仓能力
                  const multiTarget: MultiRepoWorkspaceTarget = { workspace: menuTarget.workspace, meta: liveMeta }; // 构造非空 meta 目标
                  const isEmptyPlanning = liveMeta.repos.length === 0;
                  const livePhase = resolveWorkspacePlanningPhase(liveMeta);
                  const isMenuCurrentHost = Boolean(currentHostId && multiTarget.workspace.hostId === currentHostId);
                  return (
                    <View style={{ gap: 8 }}>
                      {isEmptyPlanning ? (
                        <>
                          {isMenuCurrentHost && livePhase !== "provisioning" && livePhase !== "ready" ? (
                            <Pressable
                              accessibilityRole="button"
                              onPress={() => {
                                closeActionMenu({ restoreFocus: false });
                                setUnlockPlanningTarget(multiTarget);
                              }}
                              style={({ pressed }) => [
                                styles.menuRow,
                                {
                                  minHeight: 44,
                                  borderColor: palette.accent,
                                  backgroundColor: pressed ? palette.pressed : palette.hover,
                                },
                              ]}
                            >
                              <Icon name="CheckCircle2" size={15} color={palette.accent} />
                              <View style={{ flex: 1 }}>
                                <Text style={[styles.menuRowTitle, { color: palette.accent }]}>
                                  跳过拉仓 · 解锁当前对话
                                </Text>
                                <Text style={[styles.menuRowHint, { color: palette.muted }]}>
                                  保留规划对话全部上下文，退出只读规划锁
                                </Text>
                              </View>
                            </Pressable>
                          ) : null}
                          {isMenuCurrentHost && livePhase !== "ready" ? (
                            <Pressable
                              accessibilityRole="button"
                              disabled={livePhase === "provisioning"}
                              onPress={() => {
                                closeActionMenu({ restoreFocus: false });
                                setAbandonEmptyTarget(multiTarget);
                              }}
                              style={({ pressed }) => [
                                styles.menuRow,
                                {
                                  minHeight: 44,
                                  borderColor: palette.danger,
                                  backgroundColor: pressed ? palette.pressed : palette.hover,
                                  opacity: livePhase === "provisioning" ? 0.45 : 1,
                                },
                              ]}
                            >
                              <Icon name="Trash2" size={15} color={palette.danger} />
                              <View style={{ flex: 1 }}>
                                <Text style={[styles.menuRowTitle, { color: palette.danger }]}>
                                  放弃并删除空工作区…
                                </Text>
                                <Text style={[styles.menuRowHint, { color: palette.muted }]}>
                                  {livePhase === "provisioning"
                                    ? "正在后台拉仓中，请先在规划面板取消建仓后再放弃"
                                    : "将同时归档规划对话并清理目录，需二次确认"}
                                </Text>
                              </View>
                            </Pressable>
                          ) : null}
                        </>
                      ) : null}
                      {/* Spec P1-3：移动/紧凑端 1-repo 单仓聚合菜单补齐「在工作区新建会话」入口，桌面端与 >=2 多仓保持原菜单不变 */}
                      {mobileOrCompact && liveMeta.repos.length === 1
                        ? renderQuickCreateMenuRow(menuTarget.workspace, liveMeta)
                        : null}
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => {
                          closeActionMenu({ restoreFocus: false }); // 打开二级 AttachRepoModal，不抢焦点
                          setAttachTarget(multiTarget);
                        }}
                        style={({ pressed }) => [
                          styles.menuRow,
                          {
                            borderColor: palette.guide,
                            backgroundColor: pressed ? palette.pressed : palette.hover,
                          },
                        ]}
                      >
                        <Icon name="FolderPlus" size={15} color={palette.accent} />
                        <View style={{ flex: 1 }}>
                          <Text style={[styles.menuRowTitle, { color: palette.foreground }]}>
                            {liveMeta.repos.length < 2 ? "新增服务" : "挂载兄弟仓"}
                            {/* 改动原因：1-repo 容器菜单展示「新增服务」并复用 AttachRepoModal，>=2 仓保留「挂载兄弟仓」兼容既有 E2E；业务背景：TC-MRS001-15；影响范围：MultiRepoSidebar 操作菜单弹窗 */}
                          </Text>
                          <Text style={[styles.menuRowHint, { color: palette.muted }]}>
                            {liveMeta.repos.length < 2
                              ? "向当前工作区新增一个服务仓库 worktree 并自动切换为多仓展示"
                              : "向当前多仓工作区追加一个新的 Git 仓库 worktree"}
                          </Text>
                        </View>
                      </Pressable>

                      {/* 合并移动端适配：Paseo 0.18.1 compact 端不支持 workspace panel（compactSheet: null），隐藏无效的打开右侧 Diff 面板菜单项，同时保留 main 跨 Host 保护逻辑；影响范围：多仓操作菜单弹窗 */}
                      {canOpenWorkspaceChangesPanel(layout?.compact ?? true) ? ( // 改动原因：MOB001-T02 #11 保守读取 layout.compact 防止缺失时误展示 Diff 入口
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => {
                            closeActionMenu({ restoreFocus: false }); // 导航跳转不回落原触发按钮焦点
                            const currentWorkspaceKey = toHostScopedKey(
                              multiTarget.workspace.hostId,
                              multiTarget.workspace.id,
                            );
                            const firstRepoId = multiTarget.meta.repos[0]?.id ?? null;
                            if (firstRepoId && !uiState.focusedRepoByWorkspace[currentWorkspaceKey]) {
                              setFocusedRepo(currentWorkspaceKey, firstRepoId);
                            }
                            try { // 改动原因：MOB001-T02 #11 Diff 菜单项接入 navigateAndDismiss 与异常提示；业务背景：仅原生 !compact 抽屉态且 openWorkspace 成功后调用 dismiss；影响范围：多仓操作菜单 Diff 项
                              navigateAndDismiss( // 包装打开工作区与右侧 Diff 面板动作
                                () => { // 同步导航并尝试打开面板
                                  navigation.openWorkspace(multiTarget.workspace.ref);
                                  // openPanel 仅对当前安装 Host 生效，避免向本地面板透传远端 workspaceId
                                  if (
                                    onOpenChangesPanel &&
                                    currentHostId &&
                                    multiTarget.workspace.hostId === currentHostId
                                  ) {
                                    onOpenChangesPanel(multiTarget.workspace.id);
                                  } else {
                                    toast.show("已聚焦多仓工作区", { variant: "info" });
                                  }
                                },
                                dismiss, // 透传宿主 dismiss（web+!compact 下为 0 次，原生 !compact 下为 1 次）
                                layout, // 透传宿主 layout
                              ); // 结束 navigateAndDismiss
                            } catch (error) { // 捕获 openWorkspace 同步抛错，0 次 dismiss
                              const message = error instanceof Error ? error.message : String(error); // 提取错误消息
                              toast.show(`打开多仓 Diff 失败: ${message}`, { variant: "error" }); // 展示错误提示
                            } // 结束异常隔离
                          }}
                          style={({ pressed }) => [
                            styles.menuRow,
                            {
                              borderColor: palette.guide,
                              backgroundColor: pressed ? palette.pressed : palette.hover,
                            },
                          ]}
                        >
                          <Icon name="GitCompare" size={15} color={palette.foreground} />
                          <View style={{ flex: 1 }}>
                            <Text style={[styles.menuRowTitle, { color: palette.foreground }]}>
                              聚焦多仓 Diff 面板
                            </Text>
                            <Text style={[styles.menuRowHint, { color: palette.muted }]}>
                              切换并打开右侧 multi-repo-changes 面板查看跨仓变更
                            </Text>
                          </View>
                        </Pressable>
                      ) : null}

                      {/* MRS-001 切片 4C：多仓工作区操作菜单挂载「移除服务」入口，打开 DetachRepoConfirmModal（不触碰原生单仓 T4 升级入口） */}
                      {liveMeta.repos.length > 0 ? (
                        <View style={{ gap: 6 }}>
                          <Pressable
                            accessibilityRole="button" // 无障碍按钮角色
                            accessibilityLabel="移除服务" // 无障碍名称供 E2E 定位
                            onPress={() => {
                              if (liveMeta.repos.length === 1) { // 单成员容器直接打开移除弹窗以展示末仓拦截与安全归档引导
                                const onlyRepo = liveMeta.repos[0]!; // 读取唯一子仓
                                closeActionMenu({ restoreFocus: false }); // 打开二级 DetachRepoConfirmModal
                                setDetachTarget({ workspace: menuTarget.workspace, meta: liveMeta, repo: onlyRepo }); // 打开移除确认弹窗
                                return; // 结束单成员分支
                              } // 结束单成员判断
                              setMenuDetachPickerOpen((prev) => !prev); // 多成员工作区展开/收起目标子仓选择列表
                            }}
                            style={({ pressed }) => [
                              styles.menuRow, // 复用操作菜单行样式
                              {
                                borderColor: palette.guide, // 主题分隔边框
                                backgroundColor: pressed ? palette.pressed : palette.hover, // 按压反馈底色
                              },
                            ]}
                          >
                            <Icon name="Trash2" size={15} color={palette.warning} />
                            <View style={{ flex: 1 }}>
                              <Text style={[styles.menuRowTitle, { color: palette.foreground }]}>
                                移除服务
                              </Text>
                              <Text style={[styles.menuRowHint, { color: palette.muted }]}>
                                {liveMeta.repos.length === 1
                                  ? "预检并引导安全归档（最后一个成员服务不可单独移除）"
                                  : "选择当前工作区内的单个服务仓库，安全预检后移除其 worktree"}
                              </Text>
                            </View>
                            {liveMeta.repos.length >= 2 ? ( // 多仓态展示展开/收起指示箭头
                              <Icon
                                name={menuDetachPickerOpen ? "ChevronsDownUp" : "ChevronsUpDown"} // 改动原因：改用白名单折叠/展开双箭头，避免与侧栏 6 处树行 ChevronRight/ChevronDown AST 守卫冲突；业务背景：操作菜单内嵌子仓选择器属于下拉面板而非侧栏树折叠行；影响范围：MultiRepoSidebar 操作菜单移除服务行及 sidebar-icon-chevron-order 回归
                                size={14}
                                color={palette.muted}
                              />
                            ) : null}
                          </Pressable>

                          {menuDetachPickerOpen && liveMeta.repos.length >= 2 ? ( // 展开态列出可移除子仓供逐一点选
                            <View style={{ paddingLeft: 12, gap: 6 }}>
                              {liveMeta.repos.map((repo) => ( // 遍历工作区成员仓库
                                <Pressable
                                  key={repo.id} // 以子仓 ID 为键
                                  accessibilityRole="button" // 声明按钮角色
                                  accessibilityLabel={`移除服务 ${repo.alias}`} // 无障碍标签精确含别名
                                  onPress={() => {
                                    closeActionMenu({ restoreFocus: false }); // 打开二级 DetachRepoConfirmModal
                                    setDetachTarget({ workspace: menuTarget.workspace, meta: liveMeta, repo }); // 打开对应子仓移除确认弹窗
                                  }}
                                  style={({ pressed }) => [
                                    styles.menuRow, // 沿用菜单行样式
                                    {
                                      borderColor: palette.guide, // 中性边框
                                      backgroundColor: pressed ? palette.pressed : palette.background, // 浅底区分二级选项
                                    },
                                  ]}
                                >
                                  <Icon name="FolderGit2" size={14} color={palette.muted} />
                                  <View style={{ flex: 1 }}>
                                    <Text style={[styles.menuRowTitle, { color: palette.foreground }]}>
                                      {repo.alias}
                                    </Text>
                                    <Text style={[styles.menuRowHint, { color: palette.muted }]}>
                                      分支 {repo.branch}
                                    </Text>
                                  </View>
                                  <Icon name="Trash2" size={13} color={palette.danger} />
                                </Pressable>
                              ))}
                            </View>
                          ) : null}
                        </View>
                      ) : null}

                      {/* Spec P1-3：仅移动/紧凑端在单主菜单渲染「归档当前会话」，桌面宽屏沿用行尾 hover 归档零改动 */}
                      {mobileOrCompact && singleRootAgent ? renderArchiveCurrentSessionRow(singleRootAgent) : null}

                      <Pressable
                        accessibilityRole="button"
                        onPress={() => {
                          closeActionMenu({ restoreFocus: false }); // 打开二级 ArchiveConfirmModal
                          setArchiveTarget(multiTarget);
                        }}
                        style={({ pressed }) => [
                          styles.menuRow,
                          {
                            borderColor: palette.danger,
                            backgroundColor: pressed ? palette.pressed : palette.hover,
                          },
                        ]}
                      >
                        <Icon name="Archive" size={15} color={palette.danger} />
                        <View style={{ flex: 1 }}>
                          <Text style={[styles.menuRowTitle, { color: palette.danger }]}>
                            安全归档工作区
                          </Text>
                          <Text style={[styles.menuRowHint, { color: palette.muted }]}>
                            扫描所有子仓未提交/未推送状态后安全归档并清理干净 worktree
                          </Text>
                        </View>
                      </Pressable>
                    </View>
                  );
                }

                // 普通单仓 / linked worktree（meta === null）：实时计算门禁并提供「新建会话」、原生单仓「升级为多仓工作区」、可选单主会话「归档当前会话」与「安全归档工作区...」
                const matchedNativeProject = menuTarget.workspace.projectId
                  ? projectSnapshotByScopedId.get(
                      toHostScopedKey(menuTarget.workspace.hostId, menuTarget.workspace.projectId),
                    )
                  : undefined; // 改动原因：在统一单仓操作菜单内实时判定原生 Git 单仓升级资格并兼容 0.22.0 无项目工作区（MRS-001 T4-B）；业务背景：将升级入口与单仓安全归档收拢到同一弹窗避免行尾双齿轮冲突；影响范围：MultiRepoSidebar 操作菜单弹窗
                const nativeProbeDir = resolveSingleWorkspaceGitProbeDir(menuTarget.workspace, null);
                const nativeGitProject = nativeProbeDir
                  ? gitProjectByScopedDir.get(toHostScopedKey(menuTarget.workspace.hostId, nativeProbeDir))
                  : undefined;
                const resolvedNativeKind =
                  nativeGitProject === null
                    ? "non_git"
                    : (menuTarget.workspace.projectKind ?? matchedNativeProject?.kind);
                const canOfferNativeUpgrade =
                  Boolean(currentHostId) &&
                  menuTarget.workspace.hostId === currentHostId &&
                  multiRepoQuery.status === "success" &&
                  canOfferNativeSingleRepoUpgrade(
                    { projectKind: resolvedNativeKind },
                    null,
                    nativeGitProject,
                  ); // 严格在当前 Host 且多仓元数据查询就绪后放行原生 Git 单仓升级
                const singleDecision = resolveWorkspaceArchiveDecision({ // 实时评估远程/loading/error 归档门禁
                  workspaceHostId: menuTarget.workspace.hostId, // 目标工作区所属 Host
                  currentHostId, // 当前安装插件 Host
                  meta: null, // 普通单仓无聚合元数据
                  queryStatus: multiRepoQuery.status, // 本机多仓列表查询状态
                }); // 结束实时决策
                const singleArchiveHint = singleDecision.archiveDisabled // 禁用态给出明确中文禁用原因
                  ? singleDecision.blockReason === "remote-unverified"
                    ? REMOTE_ARCHIVE_BLOCKED_MESSAGE // 远程未验证禁用说明
                    : singleDecision.blockReason === "error"
                      ? "多仓元数据查询失败，暂不可归档该工作区" // 查询报错禁用说明
                      : "正在确认工作区类型，暂不可归档该工作区" // 加载中或 Host 未明禁用说明
                  : menuTarget.workspace.kind === "worktree"
                    ? "实时检查 Git 脏状态、未推送提交与活跃会话后确认归档（会尝试删除 Worktree 目录）" // P2-S6：严谨表述会尝试删除 Worktree 目录
                    : "实时检查 Git 状态与活跃会话后安全归档工作区（不删除磁盘目录）"; // 普通本地目录说明

                return ( // 渲染普通单仓 / worktree 操作菜单入口（含移动/紧凑单主会话双归档区分）
                  <View style={{ gap: 8 }}>
                    {/* 改动原因：普通单仓操作菜单复用共享「在工作区新建会话」入口，同步支持 3000ms 后置失败禁用态；影响范围：MultiRepoSidebar 单仓菜单弹窗 */}
                    {renderQuickCreateMenuRow(menuTarget.workspace, null)}

                    {/* MRS-001 T4-B：原生 Git 单仓统一操作菜单内提供「升级为多仓工作区」入口（仅 !meta 且原生 Git 单仓可见） */}
                    {canOfferNativeUpgrade ? (
                      <Pressable
                        accessibilityRole="button" // 无障碍按钮角色
                        accessibilityLabel="升级为多仓工作区" // 无障碍名称供 E2E 定位
                        onPress={() => {
                          const current = menuTarget.workspace; // 捕获当前原生单仓工作区
                          closeActionMenu({ restoreFocus: false }); // 打开二级 UpgradeToMultiRepoModal
                          setUpgradeTarget(current); // 打开 UpgradeToMultiRepoModal
                        }}
                        style={({ pressed }) => [
                          styles.menuRow, // 复用侧栏菜单行样式
                          {
                            borderColor: palette.guide, // 主题边框色
                            backgroundColor: pressed ? palette.pressed : palette.hover, // 按压态反馈
                          },
                        ]}
                      >
                        <Icon name="Layers" size={15} color={palette.accent} />
                        <View style={{ flex: 1 }}>
                          <Text style={[styles.menuRowTitle, { color: palette.foreground }]}>
                            升级为多仓工作区
                          </Text>
                          <Text style={[styles.menuRowHint, { color: palette.muted }]}>
                            基于当前 HEAD 新建多仓工作区并追加兄弟服务，可选独立移交活跃会话（不修改原单仓）
                          </Text>
                        </View>
                      </Pressable>
                    ) : null}

                    {/* Spec P1-3：仅移动/紧凑端在单主菜单渲染「归档当前会话」，桌面宽屏沿用行尾 hover 归档零改动 */}
                      {mobileOrCompact && singleRootAgent ? renderArchiveCurrentSessionRow(singleRootAgent) : null}

                    <Pressable
                      accessibilityRole="button" // 普通单仓/worktree 安全归档入口（受门禁控制）
                      disabled={singleDecision.archiveDisabled} // 远程未验证/loading/error 严格禁用
                      onPress={() => { // 点击后关闭操作菜单并转入单仓安全归档二次确认弹窗（P2-T1）
                        const targetWorkspace = menuTarget.workspace; // 捕获目标工作区
                        closeActionMenu({ restoreFocus: false }); // 打开二级 SingleWorkspaceArchiveModal
                        handleArchiveSingleWorkspace(targetWorkspace); // 进入单仓安全归档确认弹窗
                      }} // 结束安全归档点击回调（P2-T1）
                      style={({ pressed }) => [ // 动态按压、悬浮与禁用态样式（P2-T1）
                        styles.menuRow, // 复用操作菜单行容器样式（P2-T1）
                        {
                          borderColor: singleDecision.archiveDisabled ? palette.guide : palette.danger, // 禁用态置灰边框
                          backgroundColor: pressed ? palette.pressed : palette.hover, // 按压与悬浮反馈背景色（P2-T1）
                          opacity: singleDecision.archiveDisabled ? 0.55 : 1, // 禁用态视觉降权
                        }, // 结束动态样式对象（P2-T1）
                      ]} // 结束样式回调（P2-T1）
                    >
                      <Icon
                        name="Archive" // 白名单 Archive 图标标识归档操作（P2-T1）
                        size={15} // 与上方菜单行对齐的 15px 图标尺寸（P2-T1）
                        color={singleDecision.archiveDisabled ? palette.muted : palette.danger} // 禁用态置灰图标
                      />
                      {/* 安全归档文本容器占满剩余宽度（P2-T1） */}
                      <View style={{ flex: 1 }}>
                        <Text
                          style={[
                            styles.menuRowTitle, // 复用菜单主标题字重与字号（P2-T1）
                            { color: singleDecision.archiveDisabled ? palette.muted : palette.danger }, // 禁用态置灰标题
                          ]}
                        >
                          {/* 菜单主标题文案，省略号提示将打开确认弹窗（P2-T1） */}
                          {"安全归档工作区..."}
                        </Text>
                        {/* 安全归档辅助说明样式与文案（P2-T1） */}
                        <Text style={[styles.menuRowHint, { color: palette.muted }]}>
                          {singleArchiveHint}
                        </Text>
                      </View>
                    </Pressable>
                  </View>
                );
              })()
            : null}
        </Modal.Content>
      </Modal>

      {/* 复用 Wave 3A-1 的挂载兄弟仓 Modal */}
      {attachTarget ? (
        <AttachRepoModal
          open={Boolean(attachTarget)}
          onOpenChange={(open) => {
            if (!open) setAttachTarget(null);
          }}
          workspaceId={attachTarget.workspace.id}
          workspaceSlug={attachTarget.meta.slug}
          existingRepos={attachTarget.meta.repos}
          hostId={attachTarget.workspace.hostId}
          theme={theme as PluginTheme}
          onAttached={() => {
            refreshMultiRepoWorkspaces();
          }}
        />
      ) : null}

      {/* 方案 A：多仓工作区顶行 `+`（聚合根）与子仓行 `+` 共用的选智能体/Profile 新建会话弹窗 */}
      <CreateSessionModal
        open={Boolean(createSessionTarget)}
        onOpenChange={(open) => {
          if (!open) {
            cancelCreateSessionSubmit();
            setCreateSessionTarget(null);
          }
        }}
        target={createSessionTarget}
        client={createSessionClient}
        candidateAgents={createSessionCandidateAgents}
        lastSelection={uiState.lastSessionSelection}
        theme={theme as PluginTheme}
        onConfirm={handleConfirmCreateSession}
      />

      {/* MRS-001 切片 4B/4C：移除成员服务安全预检与二次确认 Modal，连接末仓安全归档回调 */}
      {detachTarget ? (
        <DetachRepoConfirmModal
          open={Boolean(detachTarget)} // 存在待移除目标时打开
          onOpenChange={(open) => {
            if (!open) setDetachTarget(null); // 关闭时清空目标
          }}
          workspaceId={detachTarget.workspace.id} // 目标工作区 ID
          hostId={detachTarget.workspace.hostId} // 目标工作区 Host ID
          workspaceTitle={
            detachTarget.workspace.title?.trim() ||
            detachTarget.meta.slug ||
            detachTarget.workspace.name
          } // 工作区展示标题
          targetRepo={detachTarget.repo} // 待移除子仓绑定
          theme={theme as PluginTheme} // 宿主主题色板
          onDetached={() => {
            refreshMultiRepoWorkspaces(); // 移除成功后刷新侧栏多仓元数据
          }}
          onRequestArchiveWorkspace={() => { // 末仓阻断时平滑切换至既有安全归档确认弹窗
            const current = detachTarget; // 捕获当前工作区上下文
            setDetachTarget(null); // 关闭移除弹窗
            if (current) { // 存在上下文时打开既有 ArchiveConfirmModal
              setArchiveTarget({ workspace: current.workspace, meta: current.meta }); // 联动既有安全归档弹窗
            } // 结束空值保护
          }}
        />
      ) : null}

      {/* 复用 Wave 3A-1 的安全归档确认 Modal */}
      {archiveTarget ? (
        <ArchiveConfirmModal
          open={Boolean(archiveTarget)}
          onOpenChange={(open) => {
            if (!open) setArchiveTarget(null);
          }}
          workspaceId={archiveTarget.workspace.id}
          workspaceRef={archiveTarget.workspace.ref}
          workspaceTitle={
            archiveTarget.workspace.title?.trim() ||
            archiveTarget.meta.slug ||
            archiveTarget.workspace.name
          }
          theme={theme as PluginTheme}
          onArchived={() => {
            refreshMultiRepoWorkspaces();
          }}
        />
      ) : null}

      {/* 防误删空多仓二次确认 Modal（支持一键改用跳过拉仓解锁对话） */}
      {abandonEmptyTarget ? (
        <AbandonEmptyWorkspaceModal
          open={Boolean(abandonEmptyTarget)}
          onOpenChange={(open) => {
            if (!open) setAbandonEmptyTarget(null);
          }}
          workspaceId={abandonEmptyTarget.workspace.id}
          workspaceTitle={
            abandonEmptyTarget.workspace.title?.trim() ||
            abandonEmptyTarget.meta.slug ||
            abandonEmptyTarget.workspace.name
          }
          meta={abandonEmptyTarget.meta}
          theme={theme as PluginTheme}
          onAbandoned={() => {
            refreshMultiRepoWorkspaces();
          }}
          onSwitchToUnlock={() => {
            const current = abandonEmptyTarget;
            setAbandonEmptyTarget(null);
            if (current) {
              setUnlockPlanningTarget(current);
            }
          }}
        />
      ) : null}

      {/* 跳过拉仓并解锁当前规划对话确认 Modal */}
      {unlockPlanningTarget ? (
        <SkipProvisionUnlockModal
          open={Boolean(unlockPlanningTarget)}
          onOpenChange={(open) => {
            if (!open) setUnlockPlanningTarget(null);
          }}
          workspaceId={unlockPlanningTarget.workspace.id}
          workspaceTitle={
            unlockPlanningTarget.workspace.title?.trim() ||
            unlockPlanningTarget.meta.slug ||
            unlockPlanningTarget.workspace.name
          }
          meta={unlockPlanningTarget.meta}
          theme={theme as PluginTheme}
          onUnlocked={() => {
            refreshMultiRepoWorkspaces();
          }}
        />
      ) : null}

      {/* 改动原因：挂载独立单仓 / linked worktree 安全归档确认弹窗并透传侧栏会话数兜底；业务背景：确保普通单仓与 worktree 归档前经实时 Git 与会话二次确认；影响范围：MultiRepoSidebar */}
      {singleArchiveTarget
        ? (() => { // 结合侧栏已归属会话计算未归档与运行中兜底计数
            const targetKey = toHostScopedKey(singleArchiveTarget.hostId, singleArchiveTarget.id); // 构造 Host 隔离键
            const targetAgents = groupedAgents.get(targetKey) ?? []; // 提取该工作区在侧栏可见的未归档会话
            const fallbackRunningAgentCount = targetAgents.filter((a) => isAgentActiveStatus(a.status)).length; // 统计运行中/初始化中会话数
            return (
              <SingleWorkspaceArchiveModal
                open={Boolean(singleArchiveTarget)} // 受控显隐
                onOpenChange={(open) => { // 关闭时清理目标状态
                  if (!open) setSingleArchiveTarget(null); // 清空待归档目标
                }}
                workspaceId={singleArchiveTarget.id} // 传入工作区 ID 供服务端预检
                workspaceRef={singleArchiveTarget.ref} // 传入 Host 绑定 WorkspaceRef 供确认归档
                workspaceTitle={singleArchiveTarget.title?.trim() || singleArchiveTarget.name} // 展示工作区标题
                isLinkedWorktreeFallback={singleArchiveTarget.kind === "worktree"} // 预检返回前兜底展示 worktree 提示
                fallbackUnarchivedAgentCount={targetAgents.length} // 透传侧栏未归档会话数兜底
                fallbackRunningAgentCount={fallbackRunningAgentCount} // 透传侧栏运行中会话数兜底
                theme={theme as PluginTheme} // 复用当前主题色板
                onArchived={() => { // 归档完成后刷新工作区状态
                  refreshMultiRepoWorkspaces(); // 触发元数据查询失效刷新
                }}
              />
            );
          })()
        : null}

      {/* MRS-001 T4-B：存量原生单仓升级多仓弹窗，完成/重试后刷新多仓列表并跳转新工作区或新 Handoff 会话 */}
      {upgradeTarget ? (
        <UpgradeToMultiRepoModal
          open={Boolean(upgradeTarget)} // 存在待升级原生单仓目标时显示弹窗
          onOpenChange={(open) => {
            if (!open) setUpgradeTarget(null); // 关闭时清理升级目标
          }}
          sourceWorkspaceId={upgradeTarget.id} // 透传源原生单仓工作区 ID
          sourceWorkspaceTitle={upgradeTarget.title?.trim() || upgradeTarget.name} // 透传源单仓标题
          sourceWorkspaceDirectory={upgradeTarget.directory} // 透传源单仓目录供兜底同源排除
          hostId={upgradeTarget.hostId} // 透传 Host ID 过滤候选项目与构造跳转引用
          theme={theme as PluginTheme} // 透传宿主主题色板
          onUpgraded={() => {
            gitProjectsCacheRef.current.clear(); // 升级新建多仓后清空目录归属缓存防陈旧显示
            refreshMultiRepoWorkspaces(); // 失效多仓工作区查询缓存
          }}
          onEnterNewWorkspace={({ workspaceId, hostId, newAgentId }) => { // 改动原因：MOB001-T02 #12 接入 executeUpgradeEnterWorkspaceFlow；业务背景：隔离全成功/部分成功直进/重试成功三条路径下 openAgent 与 openWorkspace 抛错，禁止 openAgent 失败回落 openWorkspace 且禁止重提升级；影响范围：UpgradeToMultiRepoModal onEnterNewWorkspace
            executeUpgradeEnterWorkspaceFlow({ // 统一执行清缓存、刷新列表、导航与抽屉收起守卫
              workspaceId, // 新建多仓工作区 ID
              hostId, // 目标 Host ID
              newAgentId, // 可选 Handoff 新 Lead 会话 ID
              clearGitCache: () => gitProjectsCacheRef.current.clear(), // 跳转前确保目录归属缓存同步清理
              refreshList: refreshMultiRepoWorkspaces, // 刷新侧栏多仓列表缓存
              openAgent: (agentId) => // 若独立 Handoff 成功建出目标 Lead 会话，仅尝试进入新会话
                navigation.openAgent({
                  kind: "agent", // Agent 引用类型
                  key: toHostScopedKey(hostId, agentId), // Host 隔离 Agent 键
                  hostId, // 目标 Host ID
                  id: agentId, // 新 Lead 会话 ID
                }),
              openWorkspace: (targetWorkspaceId) => // 无新会话时进入新多仓工作区
                navigation.openWorkspace({
                  kind: "workspace", // Workspace 引用类型
                  key: toHostScopedKey(hostId, targetWorkspaceId), // Host 隔离 Workspace 键
                  hostId, // 目标 Host ID
                  id: targetWorkspaceId, // 新多仓工作区 ID
                }),
              dismiss, // 透传宿主 dismiss
              layout, // 透传宿主 layout
              onNavigationError: (message) => toast.show(message, { variant: "error" }), // 跳转抛错时友好 toast 提示从已刷新侧栏进入
            }); // 结束 executeUpgradeEnterWorkspaceFlow
          }}
        />
      ) : null}

      {/* 需求 5：Bot 详情抽屉（点击 ⋯ 打开，支持直达原插件完整配置页） */}
      <BotDetailDrawer
        open={Boolean(drawerBot)}
        bot={drawerBot}
        hostId={currentHostId}
        sessionCount={drawerBot ? (effectiveBotsState.sessionsByBotId.get(drawerBot.id)?.sessions.length ?? 0) : 0}
        migratedCount={drawerBot ? (effectiveBotsState.sessionsByBotId.get(drawerBot.id)?.migratedCount ?? 0) : 0}
        palette={palette}
        updatingTrack={updatingBotTrack}
        onChangeDefaultTrack={handleUpdateBotDefaultTrack}
        onClose={() => setDrawerBot(null)}
        onNewSession={(b) => void handleNewBotSession(b)}
        onOpenLatestSession={(b) => {
          const latest = effectiveBotsState.sessionsByBotId.get(b.id)?.sessions[0];
          if (latest) {
            handleOpenAgentWithDismiss(latest.node.agent.ref);
          }
        }}
        onOpenFullConfig={handleOpenBotFullConfig}
      />

      {/* 需求 4：Bots 标题右侧 + 新建 Bot 弹窗 */}
      <CreateBotModal
        open={createBotOpen}
        submitting={submittingBot}
        palette={palette}
        onClose={() => setCreateBotOpen(false)}
        onSubmit={handleCreateBotSubmit}
      />

      {/* 改动原因：新增工具栏排序快捷菜单弹窗（沿用 SDK Modal，支持 Esc 与点外关闭）；业务背景：点按排序图标展示四档共用排序选项并即时保存；影响范围：MultiRepoSidebar.tsx */}
      <Modal
        open={sortMenuOpen} // 受控显隐状态。
        onOpenChange={setSortMenuOpen} // 由 SDK Modal 统一处理 Esc 与点外关闭。
        title="侧栏排序" // 菜单标题。
        icon={<Icon name="ArrowUpDown" size={16} color={palette.accent} />} // 沿用白名单 ArrowUpDown 图标。
      >
        <Modal.Content>
          <View testID="sidebar-sort-menu" style={{ gap: 8 }}>
            {SIDEBAR_SORT_OPTIONS.map((option) => { // 渲染与设置页同源的四档排序选项。
              const selected = option.value === sortMode; // 标识当前生效的排序方式。
              return (
                <Pressable
                  key={option.value} // 以排序枚举值作为稳定键。
                  testID={`sidebar-sort-option-${option.value}`} // 供单测与 E2E 精确选择排序项。
                  accessibilityRole="button" // 声明按钮角色。
                  accessibilityLabel={selected ? `${option.label}（当前）` : option.label} // 无障碍名称区分当前选中项。
                  accessibilityState={{ selected, disabled: isNativeSortDisabled }} // 同步选中态与原生禁用态。
                  disabled={isNativeSortDisabled} // 原生文档未就绪或提交中禁止重复提交。
                  onPress={() => handleSelectSortMode(option.value)} // 选择后立即关闭菜单并应用保存。
                  style={({ pressed }) => [
                    styles.menuRow, // 沿用工作区操作菜单同一套行样式。
                    {
                      borderColor: selected ? palette.accent : palette.guide, // 当前项高亮主题边框。
                      backgroundColor: pressed ? palette.pressed : selected ? palette.selected : palette.hover, // 按压态与选中态反馈。
                      opacity: isNativeSortDisabled ? 0.55 : 1, // 禁用态视觉降权。
                    },
                  ]}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.menuRowTitle, { color: palette.foreground }]}>
                      {option.label}
                    </Text>
                    <Text style={[styles.menuRowHint, { color: palette.muted }]}>
                      {option.description}
                    </Text>
                  </View>
                  {selected ? ( // 仅对当前生效项展示勾选标记。
                    <Icon name="Check" size={15} color={palette.accent} />
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  shellRow: {
    flexDirection: "row",
    overflow: "visible",
  },
  workspaceColumn: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    overflow: "hidden",
  },
  modeSwitcherBar: {
    paddingHorizontal: 8,
    paddingTop: 6,
    paddingBottom: 6,
    borderBottomWidth: 1,
  },
  modeSwitcherTrack: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderRadius: 8,
    padding: 2,
    gap: 3,
  },
  modeSwitcherBtn: {
    flex: 1,
    minWidth: 0,
    minHeight: 32,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    paddingVertical: 5,
    paddingHorizontal: 6,
    borderRadius: 6,
    borderWidth: 1,
  },
  modeSwitcherText: {
    fontSize: 11,
    fontWeight: "600",
    flexShrink: 1,
  },
  toolbarRow: {
    height: 40,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderBottomWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  toolbarRightActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  compactIconBtn: {
    width: 28,
    height: 28,
    borderWidth: 1,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  searchBox: {
    flex: 1,
    minWidth: 0,
    height: 28,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    paddingVertical: 0,
  },
  pinnedSection: {
    paddingBottom: 6,
    marginBottom: 6,
    borderBottomWidth: 1,
  },
  pinnedHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  pinnedTitleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  pinnedTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  pinnedActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 5,
    paddingHorizontal: 7,
    paddingVertical: 3,
  },
  pinnedActionText: {
    fontSize: 11,
    fontWeight: "500",
  },
  botsEntryRow: {
    minHeight: 30,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  botsEntryTitle: {
    flex: 1,
    fontSize: 13,
    fontWeight: "600",
  },
  hoverActionStrip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  mobileActionStrip: { // 改动原因：MOB001-T03 新增移动/紧凑端常显行尾操作容器样式；业务背景：保证状态点与 >=36px 行尾操作按钮同行不挤压且零重叠；影响范围：RowTrailingStatusOrActions
    flexDirection: "row", // 水平排列状态点与操作按钮
    alignItems: "center", // 垂直居中对齐
    flexShrink: 0, // 禁止窄屏被长标题压缩按钮尺寸
    gap: 4, // 保障相邻 >=36px 热区按钮零交叠
  },
  menuRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  menuRowTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  menuRowHint: {
    fontSize: 11,
    marginTop: 2,
  },
  leadingIconCluster: {
    flexDirection: "row", // 图标与紧邻折叠箭头水平同行排列，统一侧边栏折叠行「先图标再箭头」视觉语言
    alignItems: "center", // 垂直居中对齐主图标与折叠箭头，兼容 14px Icon 与 16x20 ProviderMark/Pressable
    gap: 2, // 缩小图标与折叠箭头内部间距（2px），避免行级 gap: 8/6 与 Chevron SVG 留白叠加导致视觉割裂，且无箭头时宽度与原图标完全一致
  },
  leadingChevronBtn: {
    width: 16, // 与多仓头行、直属会话行一致的 16px 视觉箭头宽度
    height: TITLE_LINE, // 与 TITLE_LINE(20px) 对齐，保持行内垂直居中
    alignItems: "center", // 箭头图标水平居中
    justifyContent: "center", // 箭头图标垂直居中
  },
  projectGroupHeader: {
    minHeight: 28, // 紧凑分组头高度，避免过多占用纵向列表空间
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  projectGroupTitle: {
    flex: 1, // 占满中间宽度将 `+` 按钮贴右对齐，消除空白占位
    minWidth: 0,
    fontSize: 12,
    fontWeight: "600",
  },
  projectGroupChildren: {
    paddingLeft: 10, // 组内单仓工作区统一缩进呈现层级归属
    paddingTop: 2,
  },
});
