// 改动原因：完善单仓安全归档确认弹窗组件（P0-S1 防旧缓存/暂停/竞态、P2-S6 文案严谨化、P2-T1 逐行注释）；业务背景：解耦多仓 ArchiveConfirmModal 与并行分支改动，实现实时服务端预检、高危 worktree 二次勾选与严格 fail-closed；影响范围：MultiRepoSidebar.tsx 单仓归档流程
import { useCallback, useEffect, useRef, useState } from "react"; // 引入 React 状态、引用与副作用钩子管理弹窗生命周期与竞态隔离
import { Pressable, StyleSheet, Text, View } from "react-native"; // 复用与 ArchiveConfirmModal 一致的 React Native 视图原语
import { useQuery } from "@tanstack/react-query"; // 使用 TanStack Query 驱动打开时实时预检与重试
import type { PluginTheme } from "@getpaseo/plugin"; // 引入插件主题类型保持视觉一致
import { usePaseo, useRpc, type WorkspaceRef } from "@getpaseo/plugin/client"; // 引入宿主客户端与 RPC 调用钩子
import { Icon, Loading, Modal, useToast } from "@getpaseo/plugin/client/ui"; // 复用 Paseo 插件 UI 组件（所有 Icon 严格命中 Lucide 白名单）
import { inspectSingleWorkspaceArchiveRpc } from "../../shared/rpc"; // 引入单仓归档只读预检 RPC 契约
import {
  advanceInspectAttemptState, // 引入同步推进打开/切换尝试序号的纯函数（P0-S1）
  buildSingleArchiveQueryOptions, // 引入覆盖宿主 refetchOnMount:false 的实时 Query 配置构造器（P0-S1）
  buildSingleArchiveScopeKey, // 引入 hostId:workspaceId:attemptId 作用域隔离键构造器（P0-S1）
  canConfirmSingleWorkspaceArchive, // 引入 fail-closed 与高危勾选门禁纯函数
  createInitialInspectAttemptState, // 引入初始尝试状态构造器（P0-S1）
  executeScopedArchiveConfirm, // 引入受作用域与卸载清理保护的确认归档协调纯函数（P0-S1）
  resolveEffectiveSingleArchiveCounts, // 引入服务端与侧栏会话计数最大值兜底合并纯函数
  resolveScopedRiskAck, // 引入基于 scopeKey 首帧物理隔离勾选态的纯函数（P0-S1）
  type ScopedRiskAckState, // 引入作用域绑定勾选状态类型（P0-S1）
} from "./single-archive-model"; // 指向同目录纯逻辑模型

export interface SingleWorkspaceArchiveModalProps { // 单仓安全归档确认弹窗 Props
  readonly open: boolean; // 控制弹窗显隐
  readonly onOpenChange: (open: boolean) => void; // 弹窗开关变更回调
  readonly workspaceId: string; // 待归档工作区 ID
  readonly workspaceRef?: WorkspaceRef; // Host 绑定 WorkspaceRef，避免裸 ID 跨 Host 误归档
  readonly workspaceTitle: string; // 工作区可读标题
  readonly isLinkedWorktreeFallback?: boolean; // 预检返回前的 worktree 类型兜底标识
  readonly fallbackUnarchivedAgentCount?: number; // 客户端侧栏该工作区未归档会话数兜底
  readonly fallbackRunningAgentCount?: number; // 客户端侧栏该工作区运行中会话数兜底
  readonly theme: PluginTheme; // 当前 Paseo 主题色板
  readonly onArchived?: () => void; // 归档完成后的侧栏刷新回调
} // 结束 Props 定义

/**
 * 改动原因：实现普通单仓 / linked worktree 归档二次确认弹窗；
 * 业务背景：打开即调用 `inspectSingleWorkspaceArchiveRpc` 实时检查 Git 脏改动/未跟踪/未推送/无上游与活跃会话，醒目区分 Worktree 删目录与普通目录不删源码，高危 Worktree 须勾选复选框后才启用破坏性确认按钮；
 * 影响范围：`MultiRepoSidebar.tsx` 单仓安全归档流程。
 */
export function SingleWorkspaceArchiveModal({ // 导出单仓安全归档确认弹窗组件
  open, // 受控弹窗显隐状态（P2-T1）
  onOpenChange, // 弹窗显隐变更回调（P2-T1）
  workspaceId, // 待归档目标工作区 ID（P2-T1）
  workspaceRef, // Host 绑定工作区引用，防跨 Host 误操作（P2-T1）
  workspaceTitle, // 弹窗标题展示用工作区名称（P2-T1）
  isLinkedWorktreeFallback = false, // 预检未返回前的 worktree 类型兜底标识（P2-T1）
  fallbackUnarchivedAgentCount = 0, // 侧栏未归档会话数兜底下界（P2-T1）
  fallbackRunningAgentCount = 0, // 侧栏运行中会话数兜底下界（P2-T1）
  theme, // Paseo 主题配色对象（P2-T1）
  onArchived, // 归档成功后的侧栏刷新回调（P2-T1）
}: SingleWorkspaceArchiveModalProps) { // 解构组件 Props
  const paseo = usePaseo(); // 获取宿主 SDK 客户端
  const toast = useToast(); // 获取提示 Toast 能力
  const inspectSingleWorkspaceArchive = useRpc(inspectSingleWorkspaceArchiveRpc); // 绑定单仓只读预检 RPC

  const hostKey = workspaceRef?.hostId ?? "current"; // 提取用于缓存与作用域隔离的 Host 标识（P0-S1）
  const [attemptState, setAttemptState] = useState(() => // 同步维护每次打开/切换目标的单调递增尝试序号（P0-S1）
    advanceInspectAttemptState(createInitialInspectAttemptState(), { open, hostId: hostKey, workspaceId }), // 首次挂载即分配首个有效 attemptId
  ); // 结束尝试状态声明
  const effectiveAttemptState = advanceInspectAttemptState(attemptState, { open, hostId: hostKey, workspaceId }); // 渲染期同步检测 open false→true 或目标变更
  if (effectiveAttemptState !== attemptState) { // 若发生重开或 (hostId, workspaceId) 切换，在当前帧同步推进尝试状态（不依赖异步 useEffect）
    setAttemptState(effectiveAttemptState); // 触发同帧受控状态对齐
  } // 结束同帧状态推进
  const scopeKey =
    open && workspaceId && effectiveAttemptState.attemptId > 0
      ? buildSingleArchiveScopeKey(hostKey, workspaceId, effectiveAttemptState.attemptId) // 构造 hostId:workspaceId:inspectAttemptId 隔离键
      : ""; // 未打开或无有效目标时作用域为空
  const activeScopeKeyRef = useRef<string | null>(scopeKey); // 跟踪当前实例最新活动作用域，卸载时置 null 阻断迟到回调（P0-S1）
  activeScopeKeyRef.current = scopeKey; // 每帧同步刷新当前活动作用域引用

  // 改动原因：组件卸载时立即清空当前实例的 activeScopeKeyRef.current（P0-S1）；业务背景：防止 A 卸载后旧提交 Promise 恢复时与自身旧 ref 比对通过并误关新打开的弹窗 B；影响范围：SingleWorkspaceArchiveModal 卸载竞态隔离
  useEffect(
    () => () => { // 卸载清理回调
      activeScopeKeyRef.current = null; // 立即置空当前实例引用，令所有在途迟到回调失活
    }, // 结束卸载清理
    [], // 仅在组件挂载/卸载边界注册一次
  ); // 结束卸载清理 useEffect

  const [archivingState, setArchivingState] = useState<{ readonly scopeKey: string; readonly active: boolean }>({ // 按作用域绑定归档提交中状态（P0-S1）
    scopeKey: "", // 初始无提交中作用域
    active: false, // 初始非提交中
  }); // 结束 archivingState
  const [archiveErrorState, setArchiveErrorState] = useState<{ readonly scopeKey: string; readonly message: string } | null>(null); // 按作用域绑定归档提交错误信息（P0-S1）
  const [riskAcknowledgedState, setRiskAcknowledgedState] = useState<ScopedRiskAckState>({ // 按作用域绑定高危复选框勾选态，切换/重开首帧自动清零（P0-S1）
    scopeKey: "", // 初始作用域为空
    checked: false, // 初始未勾选
  }); // 结束 riskAcknowledgedState

  const archiving = Boolean(scopeKey) && archivingState.scopeKey === scopeKey && archivingState.active; // 仅当处于当前作用域提交态时视为归档中
  const archiveError = archiveErrorState && archiveErrorState.scopeKey === scopeKey ? archiveErrorState.message : null; // 仅展示当前作用域的提交错误
  const riskAcknowledged = resolveScopedRiskAck(riskAcknowledgedState, scopeKey); // 首帧物理隔离跨目标/重开残留勾选态（P0-S1）

  // 改动原因：弹窗关闭时兜底清理作用域状态；业务背景：在首帧 scopeKey 隔离基础上释放旧状态引用；影响范围：SingleWorkspaceArchiveModal
  useEffect(() => { // 监听弹窗关闭动作
    if (!open) { // 关闭时释放历史状态对象
      setArchivingState({ scopeKey: "", active: false }); // 清理提交中状态
      setArchiveErrorState(null); // 清空错误状态
      setRiskAcknowledgedState({ scopeKey: "", checked: false }); // 清空复选框绑定状态
    } // 结束关闭清理
  }, [open]); // 仅在开关关闭时清理

  const inspectQuery = useQuery( // 打开弹窗时强制向插件安装 Host 发起只读预检，覆盖宿主默认 refetchOnMount:false（P0-S1）
    buildSingleArchiveQueryOptions({ // 使用统一构造的严格防旧缓存 Query 配置
      open, // 受控打开态
      hostId: hostKey, // 隔离 Host
      workspaceId, // 目标工作区 ID
      attemptId: effectiveAttemptState.attemptId, // 纳入递增 attemptId 物理隔离重开缓存
      inspectFn: inspectSingleWorkspaceArchive, // 绑定 RPC 执行器
    }), // 结束配置构造
  ); // 结束 useQuery

  const matchedPayload = inspectQuery.data?.scopeKey === scopeKey ? inspectQuery.data : undefined; // 仅采信与当前 scopeKey 严格匹配的响应数据（P0-S1）
  const checkData = matchedPayload?.inspect; // 提取当前打开实例的预检结构
  const isChecking = inspectQuery.isLoading || inspectQuery.isFetching; // 加载或手动重试中均视为检查中
  const isCurrentAttemptSuccess = Boolean( // 严格核验成功结果来自当前 (hostId, workspaceId, inspectAttemptId) 本次请求（P0-S1）
    open &&
      workspaceId &&
      effectiveAttemptState.attemptId > 0 &&
      inspectQuery.isSuccess &&
      !inspectQuery.isFetching &&
      !inspectQuery.isPlaceholderData &&
      inspectQuery.fetchStatus === "idle" &&
      matchedPayload &&
      matchedPayload.inspect.workspaceId === workspaceId,
  ); // 结束当前尝试成功判定
  const isLinkedWorktree = checkData ? checkData.isLinkedWorktree : isLinkedWorktreeFallback; // 优先采信服务端 worktree 判定

  const effectiveCounts = checkData // 将服务端会话计数与侧栏已知计数取最大值兜底
    ? resolveEffectiveSingleArchiveCounts({ // 计算有效计数与高危门禁
        isLinkedWorktree: checkData.isLinkedWorktree, // 传入服务端 worktree 判定
        serverUnarchivedAgentCount: checkData.unarchivedAgentCount, // 服务端未归档会话数
        serverRunningAgentCount: checkData.runningAgentCount, // 服务端运行中会话数
        serverRequiresRiskAck: checkData.requiresRiskAck, // 服务端高危勾选判定
        fallbackUnarchivedAgentCount, // 客户端侧栏未归档会话兜底
        fallbackRunningAgentCount, // 客户端侧栏运行中会话兜底
      }) // 结束兜底合并
    : { // 未返回数据时使用保守占位（按钮已由 hasData=false 严格禁用）
        unarchivedAgentCount: fallbackUnarchivedAgentCount, // 展示侧栏未归档数
        runningAgentCount: fallbackRunningAgentCount, // 展示侧栏运行数
        requiresRiskAck: false, // 等待服务端数据
      }; // 结束占位

  // 改动原因：汇总最终展示的风险警告清单（兼容侧栏兜底会话数大于服务端计数的场景）；业务背景：确保用户直观看到所有风险项；影响范围：风险明细渲染区
  const displayWarnings: string[] = checkData ? [...checkData.warnings] : []; // 拷贝服务端警告列表
  if (checkData && effectiveCounts.runningAgentCount > checkData.runningAgentCount) { // 客户端兜底发现额外运行中会话时补充提示
    displayWarnings.push(`侧栏检测到共 ${effectiveCounts.runningAgentCount} 个运行中会话，归档将中断这些会话。`); // 追加运行中兜底告警
  } else if (checkData && effectiveCounts.unarchivedAgentCount > checkData.unarchivedAgentCount && effectiveCounts.runningAgentCount === 0) { // 客户端兜底发现额外未归档会话时补充提示
    displayWarnings.push(`侧栏检测到共 ${effectiveCounts.unarchivedAgentCount} 个未归档会话，归档工作区将一并归档这些会话。`); // 追加未归档兜底告警
  } // 结束兜底警告补齐

  // 严格 fail-closed 门禁：加载中/刷新中/离线暂停/报错/无数据/非本次尝试成功/归档中/高危未勾选均禁用确认按钮（P0-S1）
  const confirmEnabled = canConfirmSingleWorkspaceArchive({ // 计算确认按钮是否可用
    isLoading: inspectQuery.isLoading, // 初次加载中禁用
    isFetching: inspectQuery.isFetching, // 后台刷新或重试中禁用（P0-S1）
    fetchStatus: inspectQuery.fetchStatus, // 离线 paused 时禁用（P0-S1）
    isError: inspectQuery.isError, // 预检报错禁用
    hasData: Boolean(checkData), // 无数据禁用
    isCurrentAttemptSuccess, // 非当前 (hostId, workspaceId, inspectAttemptId) 本次成功响应禁用（P0-S1）
    isArchiving: archiving, // 提交中禁用
    requiresRiskAck: effectiveCounts.requiresRiskAck, // 高危 linked worktree 要求显式勾选
    riskAcknowledged, // 当前 scopeKey 下的复选框勾选态
  }); // 结束门禁计算

  const handleConfirmArchive = useCallback(async () => { // 仅用户点击确认后才调用宿主 archive()，委托受作用域与卸载保护的协调函数执行（P0-S1）
    const submitScopeKey = scopeKey; // 捕获点击瞬间的作用域键
    if (!open || !workspaceId || !confirmEnabled) { // 二次守卫防止绕过 disabled 或空目标误触发
      return; // 阻断无效提交
    } // 结束提交前守卫
    await executeScopedArchiveConfirm({ // 执行受作用域与卸载清空保护的归档提交流程
      submittedScopeKey: submitScopeKey, // 传入提交瞬间锁定的作用域键
      getActiveScopeKey: () => activeScopeKeyRef.current, // 实时读取当前实例活动作用域（卸载时已为 null）
      workspaceTitle, // 传入弹窗标题供成功提示展示
      archive: () => paseo.workspaces.ref(workspaceRef ?? workspaceId).archive(), // 优先按 Host 绑定 WorkspaceRef 归档
      setArchivingState, // 绑定提交中状态 setter
      setArchiveErrorState, // 绑定错误状态 setter
      showSuccessToast: (msg) => toast.show(msg, { variant: "success" }), // 绑定成功提示 Toast
      showErrorToast: (msg) => toast.error(msg), // 绑定错误提示 Toast
      onArchived, // 传入侧栏刷新回调
      onOpenChange, // 传入弹窗开关回调
    }); // 结束协调执行
  }, [confirmEnabled, onArchived, onOpenChange, open, paseo.workspaces, scopeKey, toast, workspaceId, workspaceRef, workspaceTitle]); // 结束回调依赖

  const confirmButtonText = archiving // 计算主确认按钮文案，高危 worktree 显式标明将删除目录
    ? "归档中..." // 提交中态文案
    : effectiveCounts.requiresRiskAck
      ? "仍要删除 Worktree 并归档" // 高危 linked worktree 破坏性确认文案
      : "确认归档"; // 低风险或普通目录确认文案

  return ( // 渲染单仓安全归档确认弹窗
    <Modal
      open={open} // 受控显隐
      onOpenChange={onOpenChange} // 关闭回调（不触发任何归档请求）
      title={`归档确认：${workspaceTitle}`} // 明确标出待归档工作区标题
      icon={<Icon name="Archive" size={16} color={theme.colors.foreground} />} // 白名单 PascalCase 归档图标
    >
      <Modal.Content>
        <View style={styles.stack}>
          {/* 醒目区分 Git Worktree（删除磁盘目录）与普通本地目录（仅侧栏归档不删源码） */}
          <View
            style={[
              styles.banner, // 复用提示横幅样式
              {
                borderColor: isLinkedWorktree ? theme.colors.statusDanger : theme.colors.border, // Worktree 使用醒目危险边框区分
                backgroundColor: theme.colors.surface1, // 卡片底色
              },
            ]}
          >
            <Icon
              name={isLinkedWorktree ? "AlertTriangle" : "Info"} // 白名单图标区分破坏性与非破坏性归档
              size={16} // 标准 16px 图标尺寸
              color={isLinkedWorktree ? theme.colors.statusDanger : theme.colors.foregroundMuted} // 对应语义色
            />
            <View style={styles.bannerBody}>
              <Text
                style={[
                  styles.bannerTitle, // 醒目标题强调磁盘影响
                  { color: isLinkedWorktree ? theme.colors.statusDanger : theme.colors.foreground }, // Worktree 标红强调
                ]}
              >
                {isLinkedWorktree
                  ? "Git Worktree：归档会尝试从磁盘永久删除该工作树目录（不可通过侧栏撤回）" // P2-S6：准确表述宿主会尝试删除且不可撤回，普通目录文案保持不变
                  : "普通本地目录：仅从侧栏归档，不会删除磁盘源码目录"}
              </Text>
              {checkData?.directory ? ( // 展示真实磁盘目录供用户核对
                <Text numberOfLines={2} style={[styles.pathText, { color: theme.colors.foregroundMuted }]}>
                  {checkData.directory}
                </Text>
              ) : null}
            </View>
          </View>

          {isChecking ? ( // 实时预检加载态（确认按钮保持禁用）
            <View style={styles.loadingRow}>
              <Loading />
              <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
                正在实时检查工作区 Git 脏状态、未推送提交与活跃会话...
              </Text>
            </View>
          ) : null}

          {inspectQuery.isError ? ( // 预检失败态：fail-closed 禁用确认并提供重试按钮
            <View
              style={[
                styles.banner, // 错误横幅样式
                { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 }, // 危险边框
              ]}
            >
              <Icon name="AlertTriangle" size={15} color={theme.colors.statusDanger} />
              <View style={styles.errorBannerBody}>
                <Text style={[styles.bannerText, { color: theme.colors.statusDanger }]}>
                  归档前状态检查失败：
                  {inspectQuery.error instanceof Error
                    ? inspectQuery.error.message
                    : String(inspectQuery.error)}
                </Text>
                <Pressable
                  accessibilityRole="button" // 标记重试按钮语义
                  accessibilityLabel="重试检查" // 无障碍重试标签
                  disabled={isChecking} // 重试中禁连点
                  onPress={() => { // 重新触发只读预检
                    void inspectQuery.refetch(); // 强制重新拉取
                  }}
                  style={[
                    styles.retryBtn, // 重试按钮样式
                    { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface0 }, // 危险描边
                  ]}
                >
                  <Text style={[styles.retryBtnText, { color: theme.colors.statusDanger }]}>
                    {isChecking ? "重试中..." : "重试检查"}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {!isChecking && !inspectQuery.isError && !checkData ? ( // 兜底空数据保护（fail-closed）
            <View
              style={[
                styles.banner, // 告警横幅
                { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface1 }, // 警告边框
              ]}
            >
              <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
              <Text style={[styles.bannerText, { color: theme.colors.statusWarning }]}>
                尚未获取到归档前安全检查结果，请重试后再确认归档。
              </Text>
            </View>
          ) : null}

          {checkData ? ( // 服务端预检成功返回后展示结构化状态摘要与风险明细
            <>
              <View
                style={[
                  styles.summaryCard, // 状态详情卡片
                  {
                    borderColor:
                      displayWarnings.length > 0 ? theme.colors.statusWarning : theme.colors.statusSuccess, // 按风险态着色边框
                    backgroundColor: theme.colors.surface1, // 卡片底色
                  },
                ]}
              >
                <View style={styles.summaryTopRow}>
                  <Icon
                    name={displayWarnings.length > 0 ? "AlertTriangle" : "CheckCircle2"} // 白名单状态图标
                    size={15} // 15px 图标
                    color={displayWarnings.length > 0 ? theme.colors.statusWarning : theme.colors.statusSuccess} // 对应语义色
                  />
                  <Text style={[styles.summaryTitle, { color: theme.colors.foreground }]}>
                    {checkData.isGitRepo ? `分支：${checkData.branch ?? "HEAD"}` : "非 Git 仓库目录"}
                  </Text>
                  <Text
                    style={[
                      styles.statusTag, // 状态标签
                      { color: displayWarnings.length > 0 ? theme.colors.statusWarning : theme.colors.statusSuccess }, // 风险/干净配色
                    ]}
                  >
                    {displayWarnings.length > 0 ? "存在风险提示" : "状态干净"}
                  </Text>
                </View>

                <View style={styles.metricsRow}>
                  {checkData.isGitRepo ? ( // Git 仓库逐项展示 4 项核心指标
                    <>
                      <Text
                        style={[
                          styles.metricText, // 指标文本
                          { color: checkData.dirtyCount > 0 ? theme.colors.statusWarning : theme.colors.foregroundMuted }, // 有脏改动高亮
                        ]}
                      >
                        未提交改动: {checkData.dirtyCount}
                      </Text>
                      <Text
                        style={[
                          styles.metricText, // 指标文本
                          { color: checkData.untrackedCount > 0 ? theme.colors.statusWarning : theme.colors.foregroundMuted }, // 有未跟踪高亮
                        ]}
                      >
                        未跟踪文件: {checkData.untrackedCount}
                      </Text>
                      <Text
                        style={[
                          styles.metricText, // 指标文本
                          { color: checkData.unpushedCount > 0 ? theme.colors.statusWarning : theme.colors.foregroundMuted }, // 有未推送高亮
                        ]}
                      >
                        未推送提交: {checkData.unpushedCount}
                      </Text>
                      <Text
                        style={[
                          styles.metricText, // 指标文本
                          { color: !checkData.hasUpstream ? theme.colors.statusWarning : theme.colors.foregroundMuted }, // 无上游高亮
                        ]}
                      >
                        上游分支: {checkData.hasUpstream ? "已配置" : "未配置"}
                      </Text>
                    </>
                  ) : null}
                  <Text
                    style={[
                      styles.metricText, // 会话计数指标
                      { color: effectiveCounts.unarchivedAgentCount > 0 ? theme.colors.statusWarning : theme.colors.foregroundMuted }, // 有未归档会话提示
                    ]}
                  >
                    未归档会话: {effectiveCounts.unarchivedAgentCount}
                  </Text>
                  <Text
                    style={[
                      styles.metricText, // 运行中会话计数指标
                      { color: effectiveCounts.runningAgentCount > 0 ? theme.colors.statusDanger : theme.colors.foregroundMuted }, // 运行中会话标红强调
                    ]}
                  >
                    运行中会话: {effectiveCounts.runningAgentCount}
                  </Text>
                </View>

                {displayWarnings.length > 0 ? ( // 逐条展示中文风险告警明细
                  <View style={styles.warningList}>
                    {displayWarnings.map((warning) => ( // 遍历渲染每条风险详情
                      <Text key={warning} style={[styles.warningItem, { color: theme.colors.statusWarning }]}>
                        • {warning}
                      </Text>
                    ))}
                  </View>
                ) : ( // 无可见风险时展示限定为可见会话的保守提示（P1-S5）
                  <Text style={[styles.safeNote, { color: theme.colors.foregroundMuted }]}>
                    {checkData.isLinkedWorktree
                      ? "未检测到未提交改动、未推送提交或可见运行中会话；确认后将归档并尝试永久删除该 Worktree 目录（不可通过侧栏撤回）。" // P1-S5 + P2-S6：限定为可见会话且不承诺绝对零内部会话
                      : "未检测到未提交改动或可见活跃会话；确认后仅从侧栏归档该工作区，磁盘目录保持不变。"}
                  </Text>
                )}

                {/* 改动原因：P1-S5 保守披露 0.18.2 宿主目录屏蔽 internal 会话的平台硬边界；业务背景：宿主归档会停止 includeInternal:true 全部会话，对 linked worktree 明确标注该边界；影响范围：SingleWorkspaceArchiveModal 风险提示区 */}
                <Text
                  style={[
                    styles.safeNote, // 复用提示说明排版样式
                    { color: checkData.isLinkedWorktree ? theme.colors.statusWarning : theme.colors.foregroundMuted }, // linked worktree 在风险提示区醒目标注边界
                  ]}
                >
                  {checkData.sessionScopeNote ?? // 优先展示服务端返回的保守边界披露文案
                    (checkData.isLinkedWorktree
                      ? "归档会同时停止该工作区下全部会话（含后台及宿主内部会话）；受 0.18.2 宿主目录边界限制，预检仅实时统计普通与后台用户会话。" // linked worktree 保守披露兜底文案
                      : "归档会同时停止该工作区下全部会话（含后台及宿主内部会话）。")}
                </Text>
              </View>

              {effectiveCounts.requiresRiskAck ? ( // 高危 linked worktree 强制要求用户显式勾选复选框后才启用破坏性确认按钮
                <Pressable
                  accessibilityRole="checkbox" // 无障碍复选框语义
                  accessibilityState={{ checked: riskAcknowledged }} // 同步无障碍勾选状态
                  accessibilityLabel="确认已知晓归档会尝试永久删除 Worktree 目录且改动无法撤回" // 无障碍标签（P2-S6 严谨化）
                  onPress={() => { // P0-S1：按当前 scopeKey 切换勾选态，切目标/重开首帧自动失效
                    if (!scopeKey) return; // 无活动作用域时忽略点击
                    setRiskAcknowledgedState((prev) => ({ // 写入绑定当前 scopeKey 的勾选状态
                      scopeKey, // 锁定本次打开/目标作用域键
                      checked: !(prev.scopeKey === scopeKey && prev.checked), // 仅基于当前作用域状态取反
                    })); // 结束状态更新
                  }} // 结束复选框点击回调
                  style={[
                    styles.ackRow, // 复选框行样式
                    {
                      borderColor: riskAcknowledged ? theme.colors.statusDanger : theme.colors.statusWarning, // 强调高危确认边框
                      backgroundColor: theme.colors.surface1, // 卡片底色
                    },
                  ]}
                >
                  <Icon
                    name={riskAcknowledged ? "SquareCheck" : "Square"} // 使用白名单 SquareCheck / Square 图标
                    size={16} // 16px 复选框图标
                    color={riskAcknowledged ? theme.colors.statusDanger : theme.colors.foregroundMuted} // 勾选后切换危险高亮色
                  />
                  <Text style={[styles.ackText, { color: theme.colors.foreground }]}>
                    我已知晓归档会尝试永久删除该 Worktree 目录且以上改动/会话无法通过侧栏撤回
                  </Text>
                </Pressable>
              ) : null}
            </>
          ) : null}

          {archiveError ? ( // 归档提交失败错误提示
            <Text style={[styles.warningItem, { color: theme.colors.statusDanger }]}>{archiveError}</Text>
          ) : null}

          <View style={styles.footer}>
            <Pressable
              accessibilityRole="button" // 取消按钮语义
              accessibilityLabel="取消归档" // 无障碍取消标签
              onPress={() => onOpenChange(false)} // 取消仅关闭弹窗，绝不发归档请求
              disabled={archiving} // 提交中禁用取消
              style={[
                styles.footerBtn, // 底部按钮样式
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }, // 次按钮配色
              ]}
            >
              <Text style={[styles.footerBtnText, { color: theme.colors.foreground }]}>取消</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button" // 确认归档按钮语义
              accessibilityLabel={confirmButtonText} // 动态无障碍确认文案
              onPress={() => { // 触发受门禁保护的归档动作
                void handleConfirmArchive(); // 调用提交处理器
              }}
              disabled={!confirmEnabled} // 严格绑定 fail-closed + 高危勾选门禁
              style={[
                styles.footerBtn, // 底部按钮样式
                {
                  borderColor: confirmEnabled ? theme.colors.statusDanger : theme.colors.border, // 可用时使用危险色边框
                  backgroundColor: confirmEnabled ? theme.colors.statusDanger : theme.colors.surface2, // 禁用态降为置灰底色
                },
              ]}
            >
              <Text
                style={[
                  styles.footerBtnText, // 按钮文字样式
                  { color: confirmEnabled ? theme.colors.accentForeground : theme.colors.foregroundMuted }, // 可用/禁用文字色
                ]}
              >
                {confirmButtonText}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  ); // 结束 JSX 返回
} // 结束 SingleWorkspaceArchiveModal

const styles = StyleSheet.create({ // 沿用 ArchiveConfirmModal 视觉规范的样式表
  stack: { gap: 12 }, // 弹窗纵向区块间距
  loadingRow: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 12 }, // 加载态行排版
  hintText: { fontSize: 13 }, // 加载说明字号
  banner: { flexDirection: "row", alignItems: "flex-start", gap: 8, borderWidth: 1, borderRadius: 8, padding: 10 }, // 顶部与错误提示横幅容器
  bannerBody: { flex: 1, gap: 4 }, // 横幅文本纵向布局
  bannerTitle: { fontSize: 12, fontWeight: "600", lineHeight: 17 }, // 横幅强调标题
  pathText: { fontSize: 11, lineHeight: 15 }, // 目录路径辅助文本
  bannerText: { flex: 1, fontSize: 12, lineHeight: 17 }, // 横幅正文
  errorBannerBody: { flex: 1, gap: 8 }, // 错误横幅内容与重试按钮容器
  retryBtn: { alignSelf: "flex-start", borderWidth: 1, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 5 }, // 重试按钮样式
  retryBtnText: { fontSize: 12, fontWeight: "600" }, // 重试按钮文案
  summaryCard: { borderWidth: 1, borderRadius: 8, padding: 10, gap: 8 }, // 预检摘要卡片
  summaryTopRow: { flexDirection: "row", alignItems: "center", gap: 6 }, // 摘要首行分支与状态
  summaryTitle: { flex: 1, fontSize: 13, fontWeight: "600" }, // 分支/类型标题
  statusTag: { fontSize: 12, fontWeight: "600" }, // 右侧状态标签
  metricsRow: { flexDirection: "row", flexWrap: "wrap", gap: 12 }, // 指标折行排布
  metricText: { fontSize: 12 }, // 单项指标字号
  warningList: { gap: 3 }, // 告警明细列表间距
  warningItem: { fontSize: 12, lineHeight: 17 }, // 单条告警文字
  safeNote: { fontSize: 12, lineHeight: 17 }, // 低风险提示文案
  ackRow: { flexDirection: "row", alignItems: "flex-start", gap: 8, borderWidth: 1, borderRadius: 8, padding: 10 }, // 高危复选框行
  ackText: { flex: 1, fontSize: 12, lineHeight: 17, fontWeight: "500" }, // 高危复选框说明文案
  footer: { flexDirection: "row", justifyContent: "flex-end", gap: 8, paddingTop: 4 }, // 底部操作栏
  footerBtn: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 14, paddingVertical: 8 }, // 底部按钮容器
  footerBtnText: { fontSize: 13, fontWeight: "600" }, // 底部按钮文字
}); // 结束 styles
