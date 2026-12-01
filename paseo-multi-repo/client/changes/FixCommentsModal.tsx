import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、缓存与引用 Hook 管理分仓路由与防连点屏障
import { Pressable, StyleSheet, Text, View } from "react-native"; // 严格使用纯 React Native 原语（零 HTML/DOM）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题类型保证全量色值取自 theme.colors.*
import type { WorkspaceRef } from "@getpaseo/plugin/client"; // 引入工作区句柄引用类型
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 宿主纯 RN 弹窗、滚动容器与白名单图标组件
import type { RepoBinding } from "../../shared/schema"; // 引入子仓绑定契约类型
import type { DiffReviewComment } from "../store/ui-store"; // 引入行级批注类型
import { NARROW_TOUCH_TARGET_SIZE } from "./changes-actions-model"; // 复用 44px 移动端触控热区常量
import {
  buildFixCommentsPrompt, // 唯一最终 Prompt 构造与脱敏出口（与实际投递逐字一致）
  createFixCommentsDispatchBarrier, // 防连点并发屏障
  dispatchFixCommentsBatch, // 逐仓独立复核与 Paseo 0.18.1 SDK 投递协调器
  groupDraftCommentsByRepo, // 按子仓分组待发 draft 批注
  isAgentBusyForDispatch, // 统一运行态忙碌判定
  resolveDefaultFixRoute, // 3 级默认路由解析（复用 sidebar-model）
  type FixCommentAgentSnapshot, // Agent 快照类型
  type FixCommentsDispatchAction, // 单仓投递动作联合类型（类型层面禁止 queue）
  type FixCommentsDispatchSdk, // Paseo 0.18.1 最小 SDK 接口
  type FixCommentsRepoDispatchResult, // 单仓投递结果明细
  type RepoDraftCommentGroup, // 子仓待发批注组类型
} from "./review-comments-model"; // 引入零 RN/DOM 依赖纯逻辑模块

/** 单个子仓在弹窗中的目标选择状态（严禁出现任何 "queue" 模式）。 */
interface RepoTargetSelection { // 定义单仓路由与运行态选择态
  readonly kind: "existing-agent" | "create-repo-session" | "create-workspace-session"; // 目标类别
  readonly agentId?: string; // 选中的已有 Agent ID
  readonly expectedBusy: boolean; // 用户当前视图所感知的目标忙碌态（用于确认瞬间检测 idle -> running 突变）
  readonly busyBehavior: "steer" | "interrupt"; // 忙碌态时的二选一策略（首次默认 steer）
} // 结束 RepoTargetSelection 接口

export interface FixCommentsModalProps { // 导出 FixCommentsModal Props 契约
  readonly open: boolean; // 弹窗开关态
  readonly onOpenChange: (open: boolean) => void; // 弹窗开关回调
  readonly workspaceId: string; // 当前多仓工作区 ID
  readonly workspaceRef: string | WorkspaceRef; // 当前多仓工作区句柄引用
  readonly workspaceName?: string; // 当前工作区展示名（供聚合 Lead 标题使用）
  readonly repos: readonly RepoBinding[]; // 当前工作区子仓定义列表
  readonly getLatestRepos?: () => readonly RepoBinding[]; // 改动原因：可选确认瞬间最新仓绑定读取器（P1-07）；业务背景：防止弹窗打开期间拓扑变更导致候选重算使用陈旧仓列表；影响范围：FixCommentsModal
  readonly comments: readonly DiffReviewComment[]; // 当前工作区全部批注（组件内自动筛出 draft 并按仓分组）
  readonly agents: readonly FixCommentAgentSnapshot[]; // 当前工作区实时 Agent 快照列表
  readonly getLatestAgents: () => readonly FixCommentAgentSnapshot[]; // 确认瞬间读取最新快照的函数（供二次复核）
  readonly sdk: FixCommentsDispatchSdk; // Paseo 0.18.1 SDK 实例
  readonly resolveProviderModel: (repo: RepoBinding) => Promise<string | null>; // 新建会话时按需解析模型回调
  readonly onMarkRepoCommentsSent: ( // 单仓成功时立即将该仓批注标为 sent 并记录真实 handle.id
    repoId: string, // 成功子仓 ID
    commentIds: readonly string[], // 已投递批注 ID 列表
    sentToAgentId: string, // 真实目标或新建 Agent ID
  ) => void; // 无返回
  readonly theme: PluginTheme; // Paseo 主题令牌对象
} // 结束 FixCommentsModalProps

/** 格式化 Agent 运行态中文标签，便于用户在弹窗内清晰核对实时状态。 */
function formatAgentStatusLabel(agent: FixCommentAgentSnapshot): string { // 格式化运行态徽标文案
  if (agent.status === "running") return "运行中"; // running
  if (agent.status === "initializing") return "初始化中"; // initializing
  if ((agent.backgroundWork?.count ?? 0) > 0) return `后台任务 (${agent.backgroundWork?.count ?? 0})`; // 有后台任务
  if (agent.status === "error") return "异常"; // error
  if (agent.status === "closed") return "已关闭"; // closed
  return "空闲"; // idle
} // 结束 formatAgentStatusLabel

/**
 * Phase 2（MRP2-001）Fix comments 跨仓批注派修确认弹窗（03 §3.3 / §4.8 / §5.3）：
 * - 按子仓分组展示待发批注条数、3 级默认目标会话与实时运行态，并支持切换目标会话或新建子仓 Worker / 聚合 Lead；
 * - 目标忙碌时呈现三选一（首次推荐 `steer` / `interrupt` / 新建子仓会话，绝无 `queue`），`steer` 抛错保 `draft` 引导降级；
 * - 提供与实际投递逐字一致的脱敏最终 Prompt 可展开预览；
 * - 确认瞬间二次复核运行态变化；多仓部分失败仅成功仓转 `sent`，支持仅对失败仓显式重试。
 */
export function FixCommentsModal({ // 导出 FixCommentsModal 组件
  open, // 弹窗开关态
  onOpenChange, // 开关回调
  workspaceId, // 工作区 ID
  workspaceRef, // 工作区引用
  workspaceName, // 工作区名称
  repos, // 子仓定义
  getLatestRepos, // 改动原因：接收确认瞬间最新仓绑定读取器（P1-07）；业务背景：透传给 dispatchFixCommentsBatch 重算合法候选集；影响范围：FixCommentsModal
  comments, // 工作区全部批注
  agents, // 实时 Agent 快照
  getLatestAgents, // 确认瞬间读取最新快照
  sdk, // Paseo 0.18.1 SDK
  resolveProviderModel, // 模型解析回调
  onMarkRepoCommentsSent, // 单仓转 sent 回调
  theme, // 主题令牌
}: FixCommentsModalProps) { // 组件主体开始
  const draftGroups = useMemo(() => groupDraftCommentsByRepo(comments, repos), [comments, repos]); // 计算当前待发草稿分组
  const barrierRef = useRef(createFixCommentsDispatchBarrier()); // 持有防连点并发屏障实例
  const [submitting, setSubmitting] = useState(false); // 投递执行中状态
  const [selectionsByRepo, setSelectionsByRepo] = useState<Record<string, RepoTargetSelection>>({}); // 各仓当前目标选择
  const [expandedPreviews, setExpandedPreviews] = useState<Record<string, boolean>>({}); // 各仓 Prompt 预览展开态
  const [resultsByRepo, setResultsByRepo] = useState<Record<string, FixCommentsRepoDispatchResult>>({}); // 各仓最近投递结果
  const [snapshotGroups, setSnapshotGroups] = useState<readonly RepoDraftCommentGroup[]>([]); // 保留本轮已投递仓的展示上下文（转 sent 后仍可查看成功会话 ID）

  // 为每个子仓计算最新路由候选（保证下拉始终展示最新非 closed/archived 合法会话，兄弟仓 Worker 严格零混入）
  const routesByRepo = useMemo(() => { // 缓存按子仓的路由解析表
    const map = new Map<string, ReturnType<typeof resolveDefaultFixRoute>>(); // repoId -> 路由解析结果
    for (const repo of repos) { // 遍历工作区子仓
      map.set(repo.id, resolveDefaultFixRoute(repo.id, agents, repos)); // 复用 3 级默认路由纯函数
    } // 结束遍历
    return map; // 返回映射表
  }, [agents, repos]); // 依赖实时 agents 与子仓定义

  // 弹窗打开瞬间初始化全部待发子仓的默认路由、清空历史结果与展开态
  useEffect(() => { // 监听弹窗打开状态切换
    if (!open) return; // 关闭态无需初始化
    const initialGroups = groupDraftCommentsByRepo(comments, repos); // 捕获当前全部待发草稿组
    const initialSelections: Record<string, RepoTargetSelection> = {}; // 初始化每仓默认路由
    for (const group of initialGroups) { // 遍历待发子仓
      const route = resolveDefaultFixRoute(group.repo.id, agents, repos); // 解析 3 级默认路由
      if (route.defaultTarget.kind === "existing-agent") { // 命中已有会话（本仓 Worker 或聚合 Lead）
        initialSelections[group.repo.id] = { // 写入默认已有目标
          kind: "existing-agent", // 已有会话
          agentId: route.defaultTarget.agentId, // 默认会话 ID
          expectedBusy: route.defaultTarget.busy, // 记录弹窗打开瞬间观测到的忙碌态（供二次复核）
          busyBehavior: "steer", // 忙碌态首次默认推荐 steer
        }; // 结束写入
      } else { // 落入第 3 级默认新建目标子仓会话
        initialSelections[group.repo.id] = { // 写入新建子仓 Worker 选项
          kind: "create-repo-session", // 新建子仓会话
          expectedBusy: false, // 新建会话无忙碌态
          busyBehavior: "steer", // 默认占位
        }; // 结束写入
      } // 结束目标判断
    } // 结束初始化遍历
    setSnapshotGroups(initialGroups); // 锁定本轮参与展示的子仓分组
    setSelectionsByRepo(initialSelections); // 应用默认选择
    setResultsByRepo({}); // 清空上一轮结果
    setExpandedPreviews({}); // 默认折叠 Prompt 预览保持紧凑
    setSubmitting(false); // 复位提交态
  }, [open]); // 仅在 open 切换时初始化，避免后台 agents 推送覆盖用户手动选择或隐式改写 expectedBusy

  // 合并展示列表：包含当前仍有 draft 的仓 + 本轮已投递出结果的仓（便于展示成功目标会话 ID）
  const displayGroups = useMemo(() => { // 构造稳定展示分组
    const byId = new Map<string, RepoDraftCommentGroup>(); // 按 repoId 去重
    for (const group of draftGroups) { // 先纳入当前待发草稿组
      byId.set(group.repo.id, group); // 写入最新草稿
    } // 结束遍历
    for (const snap of snapshotGroups) { // 补回本轮已转 sent 的成功仓供核对目标会话 ID
      if (!byId.has(snap.repo.id) && resultsByRepo[snap.repo.id]) { // 仅当存在本轮结果时留显
        byId.set(snap.repo.id, snap); // 补回历史快照
      } // 结束判断
    } // 结束遍历
    return Array.from(byId.values()); // 返回有序数组
  }, [draftGroups, resultsByRepo, snapshotGroups]); // 依赖待发分组与本轮结果

  // 汇总仍待发送/待重试的失败或未发分组
  const pendingDraftGroups = useMemo( // 提取尚需投递的子仓（过滤已成功转 sent 的仓）
    () => draftGroups.filter((g) => !resultsByRepo[g.repo.id]?.ok), // 排除本轮已成功仓
    [draftGroups, resultsByRepo], // 依赖草稿与结果
  ); // 结束计算

  const failedRepoIds = useMemo( // 提取本轮失败或被运行态阻断的子仓 ID 列表
    () =>
      Object.values(resultsByRepo)
        .filter((r) => !r.ok) // 仅取失败或阻断仓
        .map((r) => r.repoId), // 映射子仓 ID
    [resultsByRepo], // 依赖结果映射
  ); // 结束计算

  const updateRepoSelection = useCallback((repoId: string, next: RepoTargetSelection) => { // 更新单仓目标选择
    setSelectionsByRepo((prev) => ({ // 写入目标仓选择态
      ...prev, // 保留其他子仓
      [repoId]: next, // 覆盖目标仓
    })); // 结束更新
  }, []); // 无外部依赖

  const togglePreview = useCallback((repoId: string) => { // 切换单仓最终脱敏 Prompt 预览展开态
    setExpandedPreviews((prev) => ({ ...prev, [repoId]: !prev[repoId] })); // 反转展开标志
  }, []); // 无外部依赖

  const executeGroups = useCallback( // 统一通过防连点屏障执行指定子仓组的二次复核与投递
    async (targetGroups: readonly RepoDraftCommentGroup[], overrideActionByRepo?: Readonly<Record<string, RepoTargetSelection>>) => {
      if (targetGroups.length === 0) return; // 空列表忽略
      await barrierRef.current.run(async () => { // 并发屏障防双击重入
        setSubmitting(true); // 进入提交中态
        try { // 组装每仓最终动作并调用逐仓独立协调器
          const batchInputs = targetGroups.map((group) => { // 映射单仓批次项
            const sel = overrideActionByRepo?.[group.repo.id] ?? selectionsByRepo[group.repo.id] ?? { // 读取最终选择
              kind: "create-repo-session" as const,
              expectedBusy: false,
              busyBehavior: "steer" as const,
            }; // 结束回退
            let action: FixCommentsDispatchAction; // 构造强类型投递动作
            if (sel.kind === "existing-agent" && sel.agentId) { // 已有会话动作
              action = { // 透传目标 ID、原预期忙碌态与忙碌策略（仅 steer / interrupt）
                kind: "existing-agent", // 已有会话
                agentId: sel.agentId, // 目标 Agent ID
                expectedBusy: sel.expectedBusy, // 供二次复核检测 idle -> running 突变
                ...(sel.expectedBusy ? { busyBehavior: sel.busyBehavior } : {}), // 仅已知忙碌时透传用户所选行为
              }; // 结束已有会话动作
            } else if (sel.kind === "create-workspace-session") { // 新建聚合 Lead 会话
              action = { kind: "create-workspace-session" }; // 走根构造器
            } else { // 新建子仓 Worker 会话
              action = { kind: "create-repo-session" }; // 走子仓 Worker 构造器
            } // 结束动作构造
            return { repo: group.repo, comments: group.comments, action }; // 返回单仓批次入参
          }); // 结束批次映射

          const results = await dispatchFixCommentsBatch({ // 执行逐仓独立复核与投递
            workspaceId, // 工作区 ID
            workspaceRef, // 工作区引用
            workspaceName, // 工作区展示名
            repos, // P1-07：透传当前工作区全量子仓列表
            getLatestRepos, // P1-07：透传确认瞬间最新子仓读取器
            groups: batchInputs, // 待发分组
            sdk, // Paseo 0.18.1 SDK
            getLatestAgents, // 确认瞬间读取最新快照
            resolveProviderModel, // 按需解析模型
            onRepoSucceeded: (repoId, commentIds, sentToAgentId) => { // 单仓成功即刻转 sent
              onMarkRepoCommentsSent(repoId, commentIds, sentToAgentId); // 回写 store
            }, // 结束成功回调
          }); // 等待全部分仓结果

          // 合并展示各仓最新结果；若某仓命中 blocked_became_busy，自动将其预期态切为忙碌并预选推荐 steer
          setResultsByRepo((prev) => { // 合并结果映射
            const next = { ...prev }; // 复制前态
            for (const item of results) { // 逐仓写入最新结果
              next[item.repoId] = item; // 覆盖单仓结果
            } // 结束遍历
            return next; // 返回更新后结果
          }); // 结束结果更新

          setSelectionsByRepo((prev) => { // 同步刷新刚转忙碌仓的预期态为 true + 推荐 steer，方便用户明确确认或改选
            let changed = false; // 标记是否需要更新状态
            const next = { ...prev }; // 复制前态
            for (const item of results) { // 检查阻断项
              if (item.outcome === "blocked_became_busy") { // 目标刚从 idle 变为 running/initializing/后台忙碌
                const cur = next[item.repoId]; // 读取原选择
                if (cur && cur.kind === "existing-agent") { // 仅更新已有目标态
                  next[item.repoId] = { ...cur, expectedBusy: true, busyBehavior: "steer" }; // 首次推荐 steer
                  changed = true; // 标记变更
                } // 结束目标判断
              } // 结束阻断判断
            } // 结束遍历
            return changed ? next : prev; // 无变更返回原引用
          }); // 结束选择态同步
        } finally { // 释放提交态
          setSubmitting(false); // 恢复按钮交互
        } // 结束 try/finally
      }); // 结束屏障执行
    },
    [
      getLatestAgents,
      getLatestRepos, // 依赖最新仓绑定读取器
      onMarkRepoCommentsSent,
      repos, // 依赖当前工作区子仓定义
      resolveProviderModel,
      sdk,
      selectionsByRepo,
      workspaceId,
      workspaceName,
      workspaceRef,
    ], // 依赖完整外部上下文
  ); // 结束 executeGroups

  const handleConfirmAll = useCallback(() => { // 确认发送全部待发子仓
    void executeGroups(pendingDraftGroups); // 仅发送尚未成功的待发组
  }, [executeGroups, pendingDraftGroups]); // 依赖待发组

  const handleRetryFailedOnly = useCallback(() => { // 仅对失败/阻断的子仓显式重试（绝不重发已成功仓）
    const failedSet = new Set(failedRepoIds); // 失败子仓集合
    const targets = draftGroups.filter((g) => failedSet.has(g.repo.id)); // 筛选失败仓待发草稿
    void executeGroups(targets); // 仅投递失败仓
  }, [draftGroups, executeGroups, failedRepoIds]); // 依赖失败列表

  const handleQuickFallbackAction = useCallback( // 用户在 steer 抛错或刚转忙碌后显式点击降级按钮才执行
    (repoId: string, mode: "create-repo-session" | "interrupt" | "steer") => { // 接收用户明确选择的降级方式
      const group = draftGroups.find((g) => g.repo.id === repoId); // 定位目标仓待发草稿
      if (!group) return; // 无待发草稿忽略
      const prevSel = selectionsByRepo[repoId]; // 读取当前选择
      const nextSel: RepoTargetSelection =
        mode === "create-repo-session"
          ? { kind: "create-repo-session", expectedBusy: false, busyBehavior: "steer" } // 改用新建目标子仓会话
          : { // 改用明确指定的 steer 或 interrupt
              kind: "existing-agent",
              agentId: prevSel?.agentId,
              expectedBusy: true,
              busyBehavior: mode,
            }; // 结束选择构造
      updateRepoSelection(repoId, nextSel); // 同步 UI 选中态
      void executeGroups([group], { [repoId]: nextSel }); // 仅对目标仓按用户显式选择发起单仓投递
    },
    [draftGroups, executeGroups, selectionsByRepo, updateRepoSelection], // 依赖执行器与状态
  ); // 结束 handleQuickFallbackAction

  const totalPendingDrafts = useMemo( // 汇总本次待发草稿总条数
    () => pendingDraftGroups.reduce((acc, g) => acc + g.comments.length, 0), // 累加各待发仓条数
    [pendingDraftGroups], // 依赖待发分组
  ); // 结束计数

  return ( // 渲染纯 RN 确认弹窗
    <Modal
      open={open} // 控制显隐
      onOpenChange={(nextOpen) => { // 拦截执行中误关闭
        if (!submitting) onOpenChange(nextOpen); // 空闲时允许关闭（取消零 SDK 调用）
      }}
      title="Fix comments · 派发批注修复" // 弹窗主标题
      icon={<Icon name="MessageSquareText" size={16} color={theme.colors.accent} />} // Paseo 0.18.1 白名单图标
    >
      <Modal.Content>
        <View style={styles.stack}>
          {/* 顶部安全与路由摘要说明 */}
          <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
            逐仓独立投递脱敏后的修复指令；确认瞬间二次复核目标会话运行态，绝不使用消息排队（queue）。
          </Text>

          {displayGroups.length === 0 ? ( // 无待发草稿空态
            <View
              style={[
                styles.emptyBox, // 空态容器
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }, // 主题令牌色
              ]}
            >
              <Icon name="CheckCircle2" size={16} color={theme.colors.statusSuccess} />
              <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
                当前工作区暂无待发（draft）批注，请在 Diff 代码行内新增或重开批注。
              </Text>
            </View>
          ) : (
            <ScrollView style={styles.groupScroll} contentContainerStyle={styles.groupScrollContent}>
              {displayGroups.map((group) => { // 逐仓渲染分组卡片
                const repoId = group.repo.id; // 子仓 ID
                const route = routesByRepo.get(repoId); // 最新路由候选
                const sel = selectionsByRepo[repoId] ?? { // 当前选中态
                  kind: "create-repo-session" as const,
                  expectedBusy: false,
                  busyBehavior: "steer" as const,
                }; // 结束默认态
                const result = resultsByRepo[repoId]; // 本轮执行结果
                const isSucceeded = Boolean(result?.ok); // 是否已成功转 sent
                const selectedCandidate = // 定位当前选中的已有会话快照
                  sel.kind === "existing-agent" && sel.agentId
                    ? route?.candidateAgents.find((c) => c.agent.id === sel.agentId) ?? null
                    : null; // 结束查找
                const selectionInvalidated = sel.kind === "existing-agent" && Boolean(sel.agentId) && !selectedCandidate; // 改动原因：检测原选已有会话是否已退出实时合法候选集（P1-07）；业务背景：会话改归兄弟仓或关闭后提示重选，不再沿用陈旧状态；影响范围：FixCommentsModal
                const liveBusy = selectedCandidate ? selectedCandidate.busy : false; // 仅在命中实时合法候选时展示忙碌策略，失效候选不再沿用陈旧 expectedBusy
                const previewOpen = Boolean(expandedPreviews[repoId]); // 当前仓 Prompt 预览是否展开
                const previewPrompt = buildFixCommentsPrompt(group.repo, group.comments); // 唯一出口脱敏预览文本（与实际投递逐字一致）

                return ( // 渲染单仓分组卡片
                  <View
                    key={repoId} // 子仓唯一键
                    style={[
                      styles.repoCard, // 卡片基础样式
                      {
                        borderColor: isSucceeded
                          ? theme.colors.statusSuccess // 成功绿边
                          : result && !result.ok
                            ? theme.colors.statusWarning // 失败/阻断橙边
                            : theme.colors.border, // 常规边框
                        backgroundColor: theme.colors.surface1, // 卡片表面色
                      },
                    ]}
                  >
                    {/* 卡片头部：子仓名、分支与待发批注计数 */}
                    <View style={styles.repoCardHeader}>
                      <View style={styles.repoTitleRow}>
                        <Text style={[styles.repoAliasText, { color: theme.colors.foreground }]}>
                          {group.repo.alias}
                        </Text>
                        <Text style={[styles.repoBranchText, { color: theme.colors.foregroundMuted }]}>
                          ({group.repo.branch})
                        </Text>
                      </View>
                      <View
                        style={[
                          styles.countBadge, // 计数胶囊
                          {
                            borderColor: isSucceeded ? theme.colors.statusSuccess : theme.colors.accent, // 主题边框
                            backgroundColor: isSucceeded
                              ? `${theme.colors.statusSuccess}18` // 成功浅绿底
                              : `${theme.colors.accent}18`, // 待发浅强调底
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.countBadgeText, // 计数文字
                            { color: isSucceeded ? theme.colors.statusSuccess : theme.colors.accent }, // 主题前景色
                          ]}
                        >
                          {isSucceeded ? `已发 ${group.comments.length} 条` : `待发 ${group.comments.length} 条`}
                        </Text>
                      </View>
                    </View>

                    {/* 目标会话选择区（已成功转 sent 后仅展示只读结果） */}
                    {!isSucceeded ? (
                      <View style={styles.targetSection}>
                        <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                          目标会话（本仓专属优先 → 聚合 Lead → 新建，绝不路由兄弟仓 Worker）
                        </Text>
                        <View style={styles.optionList}>
                          {/* 1) 合法已有会话候选（本仓 Worker 与聚合 Lead） */}
                          {(route?.candidateAgents ?? []).map((cand) => {
                            const active = sel.kind === "existing-agent" && sel.agentId === cand.agent.id; // 是否选中
                            const roleLabel = cand.role === "repo-worker" ? "子仓会话" : "聚合 Lead"; // 角色标签
                            const statusLabel = formatAgentStatusLabel(cand.agent); // 实时运行态文案
                            return (
                              <Pressable
                                key={cand.agent.id} // 会话唯一键
                                accessibilityRole="button" // 无障碍按钮
                                accessibilityLabel={`将 ${group.repo.alias} 批注发送至 ${cand.agent.title || cand.agent.id}（${roleLabel}，${statusLabel}）`} // 清晰无障碍描述
                                disabled={submitting} // 执行中禁用
                                onPress={() =>
                                  updateRepoSelection(repoId, { // 切换目标已有会话并同步其实时忙碌态
                                    kind: "existing-agent",
                                    agentId: cand.agent.id,
                                    expectedBusy: cand.busy,
                                    busyBehavior: "steer",
                                  })
                                }
                                style={({ pressed }) => [
                                  styles.optionBtn, // >=44px 触控热区选项按钮
                                  {
                                    borderColor: active ? theme.colors.accent : theme.colors.border, // 选中边框
                                    backgroundColor: active
                                      ? `${theme.colors.accent}18` // 选中底色
                                      : pressed
                                        ? theme.colors.surface2 // 按压底色
                                        : theme.colors.surface0, // 默认底色
                                  },
                                ]}
                              >
                                <Icon
                                  name="Bot" // 白名单会话图标
                                  size={14} // 图标尺寸
                                  color={active ? theme.colors.accent : theme.colors.foregroundMuted} // 主题色
                                />
                                <View style={styles.optionTextWrap}>
                                  <Text
                                    numberOfLines={1}
                                    style={[styles.optionTitle, { color: theme.colors.foreground }]}
                                  >
                                    {cand.agent.title?.trim() || cand.agent.id}
                                  </Text>
                                  <Text style={[styles.optionSub, { color: theme.colors.foregroundMuted }]}>
                                    {roleLabel} · {statusLabel}
                                  </Text>
                                </View>
                                <View
                                  style={[
                                    styles.statusDotBadge, // 运行态小徽标
                                    {
                                      borderColor: cand.busy ? theme.colors.statusWarning : theme.colors.statusSuccess,
                                      backgroundColor: cand.busy
                                        ? `${theme.colors.statusWarning}18`
                                        : `${theme.colors.statusSuccess}18`,
                                    },
                                  ]}
                                >
                                  <Text
                                    style={[
                                      styles.statusDotText,
                                      { color: cand.busy ? theme.colors.statusWarning : theme.colors.statusSuccess },
                                    ]}
                                  >
                                    {statusLabel}
                                  </Text>
                                </View>
                              </Pressable>
                            );
                          })}

                          {/* 2) 新建目标子仓 Worker 会话选项 */}
                          <Pressable
                            accessibilityRole="button" // 无障碍按钮
                            accessibilityLabel={`为 ${group.repo.alias} 新建目标子仓会话`} // 清晰标签
                            disabled={submitting} // 执行中禁用
                            onPress={() =>
                              updateRepoSelection(repoId, { // 切至新建子仓 Worker
                                kind: "create-repo-session",
                                expectedBusy: false,
                                busyBehavior: "steer",
                              })
                            }
                            style={({ pressed }) => [
                              styles.optionBtn, // >=44px 触控热区
                              {
                                borderColor:
                                  sel.kind === "create-repo-session" ? theme.colors.accent : theme.colors.border,
                                backgroundColor:
                                  sel.kind === "create-repo-session"
                                    ? `${theme.colors.accent}18`
                                    : pressed
                                      ? theme.colors.surface2
                                      : theme.colors.surface0,
                              },
                            ]}
                          >
                            <Icon
                              name="Plus" // 白名单新建图标
                              size={14}
                              color={
                                sel.kind === "create-repo-session"
                                  ? theme.colors.accent
                                  : theme.colors.foregroundMuted
                              }
                            />
                            <View style={styles.optionTextWrap}>
                              <Text style={[styles.optionTitle, { color: theme.colors.foreground }]}>
                                新建目标子仓会话（[{group.repo.alias}] Worker）
                              </Text>
                              <Text style={[styles.optionSub, { color: theme.colors.foregroundMuted }]}>
                                携带子仓 metadata/labels 与工作树路径约束
                              </Text>
                            </View>
                          </Pressable>

                          {/* 3) 新建聚合 Lead 会话选项（严禁写子仓标签） */}
                          <Pressable
                            accessibilityRole="button" // 无障碍按钮
                            accessibilityLabel={`为 ${group.repo.alias} 新建聚合 Lead 会话`} // 清晰标签
                            disabled={submitting} // 执行中禁用
                            onPress={() =>
                              updateRepoSelection(repoId, { // 切至新建聚合 Lead
                                kind: "create-workspace-session",
                                expectedBusy: false,
                                busyBehavior: "steer",
                              })
                            }
                            style={({ pressed }) => [
                              styles.optionBtn, // >=44px 触控热区
                              {
                                borderColor:
                                  sel.kind === "create-workspace-session"
                                    ? theme.colors.accent
                                    : theme.colors.border,
                                backgroundColor:
                                  sel.kind === "create-workspace-session"
                                    ? `${theme.colors.accent}18`
                                    : pressed
                                      ? theme.colors.surface2
                                      : theme.colors.surface0,
                              },
                            ]}
                          >
                            <Icon
                              name="Layers" // 白名单聚合图标
                              size={14}
                              color={
                                sel.kind === "create-workspace-session"
                                  ? theme.colors.accent
                                  : theme.colors.foregroundMuted
                              }
                            />
                            <View style={styles.optionTextWrap}>
                              <Text style={[styles.optionTitle, { color: theme.colors.foreground }]}>
                                新建聚合 Lead 会话
                              </Text>
                              <Text style={[styles.optionSub, { color: theme.colors.foregroundMuted }]}>
                                仅使用聚合根构造器（无子仓角色标签）
                              </Text>
                            </View>
                          </Pressable>
                        </View>

                        {/* P1-07：原选已有会话退出实时合法候选集（如改归兄弟仓、被关闭或归档）时显式警告并引导重选（零裸 hex） */}
                        {selectionInvalidated ? (
                          <View
                            style={[
                              styles.busyPolicyBox, // 复用主题警告容器样式
                              {
                                borderColor: theme.colors.statusWarning, // 宿主警告主题色边框
                                backgroundColor: `${theme.colors.statusWarning}12`, // 宿主警告主题浅底
                              },
                            ]}
                          >
                            <View style={styles.busyPolicyHeader}>
                              <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                              <Text style={[styles.busyPolicyTitle, { color: theme.colors.statusWarning }]}>
                                原选目标会话已不再属于当前子仓合法候选（可能已变更归属或关闭），请重新选择上方会话或新建目标子仓会话。
                              </Text>
                            </View>
                            <View style={styles.busyChoiceRow}>
                              <Pressable
                                accessibilityRole="button" // 无障碍按钮
                                accessibilityLabel={`原会话失效，为 ${group.repo.alias} 改用新建子仓会话`} // 无障碍名称
                                disabled={submitting} // 提交中禁用
                                onPress={() =>
                                  updateRepoSelection(repoId, { // 一键切换至新建目标子仓会话
                                    kind: "create-repo-session",
                                    expectedBusy: false,
                                    busyBehavior: "steer",
                                  })
                                }
                                style={({ pressed }) => [
                                  styles.busyChoiceBtn, // >=44px 触控热区
                                  {
                                    borderColor: theme.colors.accent, // 主题强调边框
                                    backgroundColor: pressed ? theme.colors.surface2 : `${theme.colors.accent}18`, // 主题强调底色
                                  },
                                ]}
                              >
                                <Text style={[styles.busyChoiceText, { color: theme.colors.accent }]}>
                                  改用新建子仓会话
                                </Text>
                              </Pressable>
                            </View>
                          </View>
                        ) : null}

                        {/* 目标会话处于忙碌态时展示三选一投递策略（steer 首次推荐 / interrupt / 新建子仓会话，绝无 queue） */}
                        {sel.kind === "existing-agent" && !selectionInvalidated && liveBusy ? (
                          <View
                            style={[
                              styles.busyPolicyBox, // 忙碌三选一容器
                              {
                                borderColor: theme.colors.statusWarning, // 警告边框
                                backgroundColor: `${theme.colors.statusWarning}12`, // 警告浅底
                              },
                            ]}
                          >
                            <View style={styles.busyPolicyHeader}>
                              <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                              <Text style={[styles.busyPolicyTitle, { color: theme.colors.statusWarning }]}>
                                目标会话当前运行中，请选择处理方式（绝不使用 queue）：
                              </Text>
                            </View>
                            <View style={styles.busyChoiceRow}>
                              <Pressable
                                accessibilityRole="button" // 无障碍按钮
                                accessibilityLabel={`为 ${group.repo.alias} 选择引导（steer）模式`} // 无障碍名称
                                disabled={submitting} // 提交中禁用
                                onPress={() =>
                                  updateRepoSelection(repoId, { ...sel, expectedBusy: true, busyBehavior: "steer" })
                                }
                                style={({ pressed }) => [
                                  styles.busyChoiceBtn, // >=44px 触控热区
                                  {
                                    borderColor:
                                      sel.busyBehavior === "steer" ? theme.colors.accent : theme.colors.border,
                                    backgroundColor:
                                      sel.busyBehavior === "steer"
                                        ? `${theme.colors.accent}20`
                                        : pressed
                                          ? theme.colors.surface2
                                          : theme.colors.surface0,
                                  },
                                ]}
                              >
                                <Text
                                  style={[
                                    styles.busyChoiceText,
                                    {
                                      color:
                                        sel.busyBehavior === "steer"
                                          ? theme.colors.accent
                                          : theme.colors.foreground,
                                    },
                                  ]}
                                >
                                  引导 steer（推荐）
                                </Text>
                              </Pressable>

                              <Pressable
                                accessibilityRole="button" // 无障碍按钮
                                accessibilityLabel={`为 ${group.repo.alias} 选择强制打断（interrupt）模式`} // 无障碍名称
                                disabled={submitting} // 提交中禁用
                                onPress={() =>
                                  updateRepoSelection(repoId, { ...sel, expectedBusy: true, busyBehavior: "interrupt" })
                                }
                                style={({ pressed }) => [
                                  styles.busyChoiceBtn, // >=44px 触控热区
                                  {
                                    borderColor:
                                      sel.busyBehavior === "interrupt"
                                        ? theme.colors.statusDanger
                                        : theme.colors.border,
                                    backgroundColor:
                                      sel.busyBehavior === "interrupt"
                                        ? `${theme.colors.statusDanger}18`
                                        : pressed
                                          ? theme.colors.surface2
                                          : theme.colors.surface0,
                                  },
                                ]}
                              >
                                <Text
                                  style={[
                                    styles.busyChoiceText,
                                    {
                                      color:
                                        sel.busyBehavior === "interrupt"
                                          ? theme.colors.statusDanger
                                          : theme.colors.foreground,
                                    },
                                  ]}
                                >
                                  强制打断 interrupt
                                </Text>
                              </Pressable>

                              <Pressable
                                accessibilityRole="button" // 无障碍按钮
                                accessibilityLabel={`为 ${group.repo.alias} 改用新建子仓会话`} // 无障碍名称
                                disabled={submitting} // 提交中禁用
                                onPress={() =>
                                  updateRepoSelection(repoId, {
                                    kind: "create-repo-session",
                                    expectedBusy: false,
                                    busyBehavior: "steer",
                                  })
                                }
                                style={({ pressed }) => [
                                  styles.busyChoiceBtn, // >=44px 触控热区
                                  {
                                    borderColor: theme.colors.border,
                                    backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                                  },
                                ]}
                              >
                                <Text style={[styles.busyChoiceText, { color: theme.colors.foreground }]}>
                                  改用新建子仓会话
                                </Text>
                              </Pressable>
                            </View>
                          </View>
                        ) : null}
                      </View>
                    ) : null}

                    {/* 可展开的最终脱敏 Prompt 预览区块（与实际投递逐字相同，P1-09） */}
                    <Pressable
                      accessibilityRole="button" // 无障碍按钮
                      accessibilityLabel={`${previewOpen ? "收起" : "展开"} ${group.repo.alias} 最终脱敏 Prompt 预览`} // 清晰无障碍标签
                      onPress={() => togglePreview(repoId)} // 切换展开态
                      style={({ pressed }) => [
                        styles.previewToggleBtn, // >=44px 触控热区
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                        },
                      ]}
                    >
                      <Icon
                        name={previewOpen ? "ChevronDown" : "ChevronRight"} // 白名单折叠箭头
                        size={14}
                        color={theme.colors.foregroundMuted}
                      />
                      <Text style={[styles.previewToggleText, { color: theme.colors.foreground }]}>
                        预览最终发送 Prompt（已自动脱敏凭据与令牌）
                      </Text>
                    </Pressable>

                    {previewOpen ? ( // 展开展示唯一出口脱敏后的最终发送文本
                      <View
                        style={[
                          styles.previewBox, // 预览文本框
                          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                        ]}
                      >
                        <Text selectable style={[styles.previewCodeText, { color: theme.colors.foreground }]}>
                          {previewPrompt}
                        </Text>
                      </View>
                    ) : null}

                    {/* 单仓投递结果与降级快捷按钮区 */}
                    {result ? (
                      <View
                        style={[
                          styles.resultBox, // 结果反馈框
                          {
                            borderColor: result.ok ? theme.colors.statusSuccess : theme.colors.statusWarning,
                            backgroundColor: result.ok
                              ? `${theme.colors.statusSuccess}14`
                              : `${theme.colors.statusWarning}14`,
                          },
                        ]}
                      >
                        <View style={styles.resultHeaderRow}>
                          <Icon
                            name={result.ok ? "CheckCircle2" : "AlertTriangle"} // 白名单状态图标
                            size={14}
                            color={result.ok ? theme.colors.statusSuccess : theme.colors.statusWarning}
                          />
                          <Text
                            style={[
                              styles.resultText,
                              { color: result.ok ? theme.colors.statusSuccess : theme.colors.foreground },
                            ]}
                          >
                            {result.ok
                              ? `已投递至会话 ${result.sentToAgentId ?? ""}` // 成功显示目标会话 ID
                              : result.message ?? "投递未完成，批注已保留为草稿"}
                          </Text>
                        </View>

                        {/* steer 抛错、刚转忙碌、会话关闭或归属变更阻断时的高亮快捷降级按钮（用户显式点击才发，零自动降级） */}
                        {!result.ok &&
                        (result.outcome === "steer_failed" ||
                          result.outcome === "blocked_became_busy" ||
                          result.outcome === "blocked_reassigned" ||
                          result.outcome === "blocked_closed") ? (
                          <View style={styles.fallbackRow}>
                            {result.outcome === "blocked_became_busy" ? (
                              <Pressable
                                accessibilityRole="button" // 无障碍按钮
                                accessibilityLabel={`使用 steer 投递 ${group.repo.alias}`} // 无障碍标签
                                disabled={submitting} // 提交中禁用
                                onPress={() => handleQuickFallbackAction(repoId, "steer")} // 用户显式选 steer
                                style={({ pressed }) => [
                                  styles.fallbackBtn, // >=44px 触控热区
                                  {
                                    borderColor: theme.colors.accent,
                                    backgroundColor: pressed ? theme.colors.surface2 : `${theme.colors.accent}20`,
                                  },
                                ]}
                              >
                                <Text style={[styles.fallbackBtnText, { color: theme.colors.accent }]}>
                                  引导 steer（推荐）
                                </Text>
                              </Pressable>
                            ) : null}

                            <Pressable
                              accessibilityRole="button" // 无障碍按钮
                              accessibilityLabel={`为 ${group.repo.alias} 改用新建目标子仓会话发送`} // 无障碍标签
                              disabled={submitting} // 提交中禁用
                              onPress={() => handleQuickFallbackAction(repoId, "create-repo-session")} // 用户显式选新建
                              style={({ pressed }) => [
                                styles.fallbackBtn, // >=44px 触控热区
                                {
                                  borderColor: theme.colors.accent,
                                  backgroundColor: pressed ? theme.colors.surface2 : `${theme.colors.accent}20`,
                                },
                              ]}
                            >
                              <Text style={[styles.fallbackBtnText, { color: theme.colors.accent }]}>
                                改用新建子仓会话
                              </Text>
                            </Pressable>

                            {result.outcome === "steer_failed" || result.outcome === "blocked_became_busy" ? (
                              <Pressable
                                accessibilityRole="button" // 无障碍按钮
                                accessibilityLabel={`为 ${group.repo.alias} 改用强制打断（interrupt）发送`} // 无障碍标签
                                disabled={submitting} // 提交中禁用
                                onPress={() => handleQuickFallbackAction(repoId, "interrupt")} // 用户显式选 interrupt
                                style={({ pressed }) => [
                                  styles.fallbackBtn, // >=44px 触控热区
                                  {
                                    borderColor: theme.colors.statusDanger,
                                    backgroundColor: pressed ? theme.colors.surface2 : `${theme.colors.statusDanger}18`,
                                  },
                                ]}
                              >
                                <Text style={[styles.fallbackBtnText, { color: theme.colors.statusDanger }]}>
                                  强制打断（interrupt）
                                </Text>
                              </Pressable>
                            ) : null}
                          </View>
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </ScrollView>
          )}

          {/* 弹窗底部主操作栏（取消、仅重试失败仓、确认发送，统一 >=44px 热区） */}
          <View style={styles.footerRow}>
            <Pressable
              accessibilityRole="button" // 无障碍按钮
              accessibilityLabel="取消 Fix comments" // 无障碍标签
              disabled={submitting} // 提交中禁关
              onPress={() => onOpenChange(false)} // 取消关闭（零 SDK 调用，draft 原样保留）
              style={({ pressed }) => [
                styles.footerBtn, // >=44px 触控热区
                {
                  borderColor: theme.colors.border,
                  backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
                  opacity: submitting ? 0.5 : 1,
                },
              ]}
            >
              <Text style={[styles.footerBtnText, { color: theme.colors.foreground }]}>
                {pendingDraftGroups.length === 0 && Object.keys(resultsByRepo).length > 0 ? "完成" : "取消"}
              </Text>
            </Pressable>

            {failedRepoIds.length > 0 ? ( // 存在失败/阻断仓时展示「仅重试失败仓」按钮
              <Pressable
                accessibilityRole="button" // 无障碍按钮
                accessibilityLabel={`仅重试 ${failedRepoIds.length} 个失败子仓`} // 无障碍标签
                disabled={submitting} // 提交中禁用
                onPress={handleRetryFailedOnly} // 仅重试失败仓
                style={({ pressed }) => [
                  styles.footerBtn, // >=44px 触控热区
                  {
                    borderColor: theme.colors.statusWarning,
                    backgroundColor: pressed ? theme.colors.surface2 : `${theme.colors.statusWarning}18`,
                    opacity: submitting ? 0.5 : 1,
                  },
                ]}
              >
                <Icon name="RefreshCw" size={14} color={theme.colors.statusWarning} />
                <Text style={[styles.footerBtnText, { color: theme.colors.statusWarning }]}>
                  重试失败仓 ({failedRepoIds.length})
                </Text>
              </Pressable>
            ) : null}

            {pendingDraftGroups.length > 0 ? ( // 存在待发草稿仓时展示「确认发送」主按钮
              <Pressable
                accessibilityRole="button" // 无障碍按钮
                accessibilityLabel={`确认发送 ${totalPendingDrafts} 条批注至 ${pendingDraftGroups.length} 个子仓`} // 无障碍标签
                disabled={submitting} // 防连点禁用
                onPress={handleConfirmAll} // 触发逐仓复核与投递
                style={({ pressed }) => [
                  styles.footerBtn, // >=44px 触控热区
                  {
                    borderColor: theme.colors.accent,
                    backgroundColor: pressed ? theme.colors.surface2 : theme.colors.accent,
                    opacity: submitting ? 0.6 : 1,
                  },
                ]}
              >
                <Icon name="Send" size={14} color={theme.colors.accentForeground} />
                <Text style={[styles.footerBtnText, { color: theme.colors.accentForeground }]}>
                  {submitting ? "发送中..." : `确认发送 (${totalPendingDrafts})`}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </Modal.Content>
    </Modal>
  ); // 结束返回
} // 结束 FixCommentsModal

const styles = StyleSheet.create({ // 纯 RN 样式表（零硬编码色值，所有触控按钮满足 >=44px 热区）
  stack: {
    gap: 10, // 区块垂直间距
  },
  hintText: {
    fontSize: 12, // 顶部说明字号
    lineHeight: 17, // 舒适行高
  },
  emptyBox: {
    flexDirection: "row", // 图标与提示横排
    alignItems: "center", // 垂直居中
    gap: 8, // 间距
    borderWidth: 1, // 细边框
    borderRadius: 8, // 圆角
    padding: 12, // 内边距
  },
  emptyText: {
    flex: 1, // 占满剩余宽度
    fontSize: 12, // 字号
    lineHeight: 17, // 行高
  },
  groupScroll: {
    maxHeight: 420, // 限制多仓列表最大高度防弹窗溢出视口
  },
  groupScrollContent: {
    gap: 10, // 子仓卡片间距
    paddingBottom: 4, // 底部留白
  },
  repoCard: {
    borderWidth: 1, // 卡片边框
    borderRadius: 10, // 圆角
    padding: 10, // 内边距
    gap: 8, // 内部块间距
  },
  repoCardHeader: {
    flexDirection: "row", // 左右分布
    alignItems: "center", // 垂直居中
    justifyContent: "space-between", // 两端对齐
    gap: 8, // 间距
  },
  repoTitleRow: {
    flexDirection: "row", // 别名与分支横排
    alignItems: "center", // 居中
    gap: 6, // 间距
    flex: 1, // 可收缩
    minWidth: 0, // 允许省略
  },
  repoAliasText: {
    fontSize: 13, // 子仓别名加粗
    fontWeight: "600", // 半粗
  },
  repoBranchText: {
    fontSize: 11, // 分支副标字号
  },
  countBadge: {
    borderWidth: 1, // 胶囊边
    borderRadius: 999, // 全圆角
    paddingHorizontal: 8, // 水平内边距
    paddingVertical: 2, // 垂直内边距
  },
  countBadgeText: {
    fontSize: 11, // 计数字号
    fontWeight: "600", // 半粗
  },
  targetSection: {
    gap: 6, // 目标选择区间距
  },
  fieldLabel: {
    fontSize: 11, // 字段提示字号
  },
  optionList: {
    gap: 6, // 候选项间距
  },
  optionBtn: {
    flexDirection: "row", // 图标、标题与状态徽标横排
    alignItems: "center", // 垂直居中
    gap: 8, // 元素间距
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    paddingHorizontal: 10, // 水平内边距
    paddingVertical: 8, // 垂直内边距
    minHeight: NARROW_TOUCH_TARGET_SIZE, // 满足 >=44px 触控热区
  },
  optionTextWrap: {
    flex: 1, // 占满中间宽度
    minWidth: 0, // 允许文本省略
    gap: 2, // 主副标题间距
  },
  optionTitle: {
    fontSize: 12, // 主标题字号
    fontWeight: "500", // 中等字重
  },
  optionSub: {
    fontSize: 11, // 副标题字号
  },
  statusDotBadge: {
    borderWidth: 1, // 状态胶囊边
    borderRadius: 999, // 全圆角
    paddingHorizontal: 6, // 水平内边距
    paddingVertical: 2, // 垂直内边距
  },
  statusDotText: {
    fontSize: 10, // 状态标签字号
    fontWeight: "600", // 加粗
  },
  busyPolicyBox: {
    borderWidth: 1, // 警告边框
    borderRadius: 8, // 圆角
    padding: 8, // 内边距
    gap: 8, // 内部间距
  },
  busyPolicyHeader: {
    flexDirection: "row", // 图标与说明横排
    alignItems: "center", // 居中
    gap: 6, // 间距
  },
  busyPolicyTitle: {
    flex: 1, // 自动折行
    fontSize: 11, // 字号
    fontWeight: "600", // 半粗
  },
  busyChoiceRow: {
    flexDirection: "row", // 三选一横排可折行
    flexWrap: "wrap", // 窄屏自动换行
    gap: 6, // 按钮间距
  },
  busyChoiceBtn: {
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    paddingHorizontal: 10, // 水平内边距
    minHeight: NARROW_TOUCH_TARGET_SIZE, // >=44px 热区
    minWidth: NARROW_TOUCH_TARGET_SIZE, // >=44px 热区
    justifyContent: "center", // 居中
    alignItems: "center", // 居中
  },
  busyChoiceText: {
    fontSize: 11, // 字号
    fontWeight: "600", // 半粗
  },
  previewToggleBtn: {
    flexDirection: "row", // 箭头与文字横排
    alignItems: "center", // 居中
    gap: 6, // 间距
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    paddingHorizontal: 10, // 水平内边距
    minHeight: NARROW_TOUCH_TARGET_SIZE, // >=44px 触控热区
  },
  previewToggleText: {
    fontSize: 12, // 预览标题字号
    fontWeight: "500", // 中等字重
  },
  previewBox: {
    borderWidth: 1, // 预览框边框
    borderRadius: 8, // 圆角
    padding: 10, // 内边距
  },
  previewCodeText: {
    fontSize: 11, // 预览等宽/紧凑字号
    lineHeight: 16, // 舒适行高
  },
  resultBox: {
    borderWidth: 1, // 反馈框边框
    borderRadius: 8, // 圆角
    padding: 8, // 内边距
    gap: 8, // 内部间距
  },
  resultHeaderRow: {
    flexDirection: "row", // 图标与结果文本横排
    alignItems: "center", // 垂直居中
    gap: 6, // 间距
  },
  resultText: {
    flex: 1, // 自动换行
    fontSize: 12, // 字号
    lineHeight: 17, // 行高
  },
  fallbackRow: {
    flexDirection: "row", // 降级按钮横排折行
    flexWrap: "wrap", // 窄屏自动折行
    gap: 6, // 间距
  },
  fallbackBtn: {
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    paddingHorizontal: 10, // 水平内边距
    minHeight: NARROW_TOUCH_TARGET_SIZE, // >=44px 热区
    minWidth: NARROW_TOUCH_TARGET_SIZE, // >=44px 热区
    justifyContent: "center", // 居中
    alignItems: "center", // 居中
  },
  fallbackBtnText: {
    fontSize: 11, // 字号
    fontWeight: "600", // 加粗
  },
  footerRow: {
    flexDirection: "row", // 底部按钮横排
    flexWrap: "wrap", // 窄屏折行
    justifyContent: "flex-end", // 右对齐
    gap: 8, // 按钮间距
    paddingTop: 4, // 顶距
  },
  footerBtn: {
    flexDirection: "row", // 图标与文字横排
    alignItems: "center", // 居中
    justifyContent: "center", // 居中
    gap: 6, // 间距
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    paddingHorizontal: 14, // 水平内边距
    minHeight: NARROW_TOUCH_TARGET_SIZE, // >=44px 触控热区
    minWidth: NARROW_TOUCH_TARGET_SIZE, // >=44px 触控热区
  },
  footerBtnText: {
    fontSize: 12, // 按钮文字
    fontWeight: "600", // 半粗
  },
}); // 结束样式表
