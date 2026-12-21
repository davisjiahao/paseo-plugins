import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、引用与副作用钩子
import { Platform, Pressable, StyleSheet, Text, View } from "react-native"; // 引入 React Native 原语组件与样式表
import { useQueryClient } from "@tanstack/react-query"; // 引入 QueryClient 用于移除成功后刷新多仓工作区列表
import type { PluginTheme } from "@getpaseo/plugin"; // 引入插件主题类型确保全量走 theme.colors.*
import { useRpc } from "@getpaseo/plugin/client"; // 引入插件 RPC 钩子调用预检与移除接口
import { Icon, Loading, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 标准 UI 原语与弹窗组件
import { detachRepoRpc, preDetachCheckRpc } from "../../shared/rpc"; // 引入移除服务预检与执行 RPC 契约
import type { DetachRepoOutput, RepoBinding } from "../../shared/schema"; // 引入移除结果与子仓绑定契约类型
import { MULTI_REPO_WORKSPACES_QUERY_KEY } from "../changes/diff-model"; // 引入共享多仓元数据查询键用于统一缓存失效
import { toHostScopedKey } from "../sidebar/sidebar-model"; // 引入 Host 隔离工作区键构造方法对齐 ui-store
import { cleanupDetachedRepoUiState } from "../store/ui-store"; // 引入 T3-A 原子清理已移除子仓折叠/聚焦/批注状态动作
import {
  applyDetachSubmitFailure, // 导入移除提交失败处理（支持 [TERMINAL_CHECK_WARNING_REQUIRED] 平滑升级）
  applyPreDetachCheckFailure, // 导入预检失败安全回写（过期令牌自动丢弃）
  applyPreDetachCheckSuccess, // 导入预检成功安全回写（过期令牌自动丢弃）
  beginDetachSubmit, // 导入进入提交中态纯函数
  beginPreDetachCheck, // 导入启动预检并签发递增代际令牌纯函数
  createInitialDetachModalState, // 导入弹窗初始状态工厂
  evaluateDetachSubmission, // 导入提交许可与入参判定纯函数
  isPreDetachTokenActive, // 导入 await 恢复点令牌有效性守卫
  resetDetachModalState, // 导入关闭弹窗重置并失效在途请求的纯函数
  setDetachAcknowledgeTerminalWarning, // 导入切换终端告警确认勾选态纯函数
  setDetachConfirmAliasInput, // 导入更新强删别名输入框纯函数
  type DetachModalState, // 导入状态机快照类型
  type DetachModalTarget, // 导入目标服务描述类型
  type PreDetachRequestToken, // 导入异步请求令牌类型
} from "./detach-repo-model"; // 引入移除弹窗纯函数状态机

export interface DetachRepoConfirmModalProps { // 导出移除服务确认弹窗入参契约
  readonly open: boolean; // 弹窗显隐开关
  readonly onOpenChange: (open: boolean) => void; // 弹窗开关变更回调
  readonly workspaceId: string; // 目标多仓工作区 ID
  readonly hostId: string; // 目标工作区所属 Host ID（用于组装 Host 隔离 ui-store 键）
  readonly workspaceTitle: string; // 工作区展示标题用于文案提示
  readonly targetRepo: RepoBinding | null; // 待移除的目标子仓绑定信息
  readonly theme: PluginTheme; // 宿主注入主题色板
  readonly onDetached?: (result: DetachRepoOutput) => void; // 移除成功后的外层刷新回调
  readonly onRequestArchiveWorkspace?: () => void; // 末仓拦截时引导打开「安全归档工作区」的回调
} // 结束 DetachRepoConfirmModalProps

/**
 * 改动原因：将活跃 Agent 命中原因枚举格式化为简明中文说明；
 * 业务背景：帮助用户定位是哪个会话通过何种归属规则占用待删子仓；
 * 影响范围：DetachRepoConfirmModal.tsx。
 */
function formatAgentMatchReason(reason: string): string { // 定义归属原因本地化映射函数
  switch (reason) { // 按后端 7 级归属原因枚举分支展示
    case "metadata_alias": // 会话元数据绑定子仓别名
      return "会话元数据别名绑定";
    case "label_alias": // 会话标签绑定子仓别名
      return "会话标签别名绑定";
    case "metadata_repo_id": // 会话元数据绑定子仓 ID
      return "会话元数据仓库 ID 绑定";
    case "label_repo_id": // 会话标签绑定子仓 ID
      return "会话标签仓库 ID 绑定";
    case "cwd": // 会话进程工作目录位于目标子仓
      return "会话工作目录位于该子仓";
    case "metadata_worktree": // 会话元数据工作树路径命中
      return "会话元数据工作树路径绑定";
    default: // 兜底原样透出未知枚举
      return reason;
  } // 结束 switch
} // 结束 formatAgentMatchReason

/**
 * 改动原因：新增移除成员服务安全预检与二次确认弹窗（MRS-001 切片 4B，覆盖 TC-MRS001-03/07/08）；
 * 业务背景：打开即异步调用 preDetachCheckRpc（带 requestSeq+workspaceId+repoId 过期回包竞态防护），展示双维度 Git 安全指标、活跃 Agent/终端明细、末仓归档引导、非 ok 终端告警显式确认与脏仓/领先分支精确 alias 强删逃生舱；
 * 影响范围：client/wizard/DetachRepoConfirmModal.tsx、MultiRepoSidebar.tsx。
 */
export function DetachRepoConfirmModal({ // 导出移除服务确认弹窗组件
  open, // 弹窗开关
  onOpenChange, // 开关回调
  workspaceId, // 工作区 ID
  hostId, // 宿主机 ID
  workspaceTitle, // 工作区标题
  targetRepo, // 待移除目标子仓
  theme, // 宿主主题色板
  onDetached, // 移除成功回调
  onRequestArchiveWorkspace, // 末仓引导归档回调
}: DetachRepoConfirmModalProps) { // 组件入参解构
  const queryClient = useQueryClient(); // 获取 TanStack Query 客户端用于移除后失效元数据缓存
  const toast = useToast(); // 获取宿主 Toast 通知能力
  const preDetachCheck = useRpc(preDetachCheckRpc); // 绑定移除前预检 RPC 调用器
  const detachRepo = useRpc(detachRepoRpc); // 绑定执行移除服务 RPC 调用器

  const [state, setState] = useState<DetachModalState>(createInitialDetachModalState); // 受控持有移除状态机快照
  const stateRef = useRef<DetachModalState>(state); // 同步镜像最新状态机快照供异步恢复点零闭包漂移校验
  stateRef.current = state; // 每次渲染同步刷新 ref
  const activeTokenRef = useRef<PreDetachRequestToken | null>(null); // 记录当前活跃预检代际令牌供 await 恢复守卫

  const runPreCheck = useCallback( // 发起移除前预检并实施严格过期回包竞态守卫
    async (target: DetachModalTarget) => { // 接收锁定目标参数
      const started = beginPreDetachCheck(stateRef.current, target); // 递增代际序号并生成新状态与令牌
      stateRef.current = started.state; // 同步写入 ref 防止同帧并发触发读旧序号
      activeTokenRef.current = started.token; // 锁定当前活跃请求令牌
      setState(started.state); // 提交 UI 切入 checking 加载态

      try { // 调用服务端 preDetachCheckRpc
        const result = await preDetachCheck({ // 等待服务端双维度安全与活跃资源预检结果
          workspaceId: target.workspaceId, // 透传工作区 ID
          repoId: target.repoId, // 透传目标子仓 ID
        }); // 结束 RPC await
        // await 恢复点守卫：仅当令牌仍匹配最新代际且载荷目标一致时写回状态，彻底防旧包覆盖新目标
        setState((prev) => { // 函数式更新核验最新状态机快照
          const next = applyPreDetachCheckSuccess(prev, started.token, result); // 过期回包原样返回 prev
          stateRef.current = next; // 同步镜像 ref
          return next; // 提交合法状态
        }); // 结束成功回写
      } catch (err) { // 捕获预检网络/服务端异常
        const msg = err instanceof Error ? err.message : String(err); // 提取脱敏错误文案
        // await 恢复点守卫：过期目标报错严禁覆盖当前目标状态
        setState((prev) => { // 函数式更新核验最新状态机快照
          const next = applyPreDetachCheckFailure(prev, started.token, msg); // 过期报错原样丢弃
          stateRef.current = next; // 同步镜像 ref
          return next; // 提交合法报错态
        }); // 结束失败回写
      } // 结束 try/catch
    },
    [preDetachCheck], // 仅依赖稳定 RPC 调用器
  ); // 结束 runPreCheck

  useEffect(() => { // 监听弹窗开关与目标子仓变化，自动触发预检或重置失效在途请求
    if (!open || !workspaceId || !targetRepo) { // 关闭或无目标时重置并令所有在途令牌失效
      activeTokenRef.current = null; // 立即清空活跃令牌引用
      setState((prev) => { // 递增代际序号并回到 idle 空闲态
        const next = resetDetachModalState(prev); // 废弃在途请求
        stateRef.current = next; // 同步 ref
        return next; // 提交空闲态
      }); // 结束重置
      return; // 短路退出
    } // 结束关闭分支

    void runPreCheck({ // 打开或切换目标子仓时自动发起新一轮预检
      workspaceId, // 目标工作区 ID
      repoId: targetRepo.id, // 目标子仓 ID
      alias: targetRepo.alias, // 目标子仓别名
    }); // 结束自动预检
  }, [open, runPreCheck, targetRepo, workspaceId]); // 依赖弹窗显隐与目标标识

  const decision = useMemo(() => evaluateDetachSubmission(state), [state]); // 派生统一提交决策与硬/软阻断状态
  const cancelBtnRef = useRef<View>(null);

  useEffect(() => {
    if (!open || !decision.preferCancelFocus || Platform.OS !== "web") return;
    const focusable = cancelBtnRef.current as unknown as { focus?: () => void } | null;
    focusable?.focus?.();
  }, [decision.preferCancelFocus, open]);

  useEffect(() => {
    if (!open || decision.allowEnterConfirm || Platform.OS !== "web") return;
    const win = (globalThis as {
      window?: {
        addEventListener?: (type: string, listener: (event: { key?: string; preventDefault?: () => void; stopPropagation?: () => void }) => void, capture?: boolean) => void;
        removeEventListener?: (type: string, listener: (event: { key?: string; preventDefault?: () => void; stopPropagation?: () => void }) => void, capture?: boolean) => void;
      };
    }).window;
    if (!win?.addEventListener || !win?.removeEventListener) return;
    const onKeyDown = (event: { key?: string; preventDefault?: () => void; stopPropagation?: () => void }) => {
      if (event.key === "Enter") {
        event.preventDefault?.();
        event.stopPropagation?.();
      }
    };
    win.addEventListener("keydown", onKeyDown, true);
    return () => {
      win.removeEventListener?.("keydown", onKeyDown, true);
    };
  }, [decision.allowEnterConfirm, open]);
  const check = state.check; // 取出当前权威预检结果简化渲染表达式
  const isChecking = state.phase === "checking"; // 判定是否处于预检加载中
  const isSubmitting = state.phase === "submitting"; // 判定是否处于提交移除中
  const displayAlias = check?.alias ?? targetRepo?.alias ?? ""; // 展示用子仓别名

  const diagnosticNotes = useMemo(() => { // 汇总子仓额外 Git 风险诊断提示（对齐 ArchiveConfirmModal）
    if (!check) return [] as string[]; // 未就绪返回空列表
    const notes: string[] = []; // 初始化提示集合
    if (check.safety.unpushedUnknown) { // 上游与基准均无法解析未推送状态
      notes.push("未推送状态未知（unpushedUnknown）");
    }
    if (check.aheadOfBaseUnknown) { // 无法解析 target.baseBranch（独立维度绝不因 upstream 短路）
      notes.push("无法解析基准分支领先提交数（aheadOfBaseUnknown）");
    }
    if (check.safety.detachedHead) { // 处于游离 HEAD 状态
      notes.push("当前处于游离 HEAD（detachedHead）");
    }
    if (check.safety.unreachableCommit) { // 存在不可达孤立提交
      notes.push("存在不可达孤立提交（unreachableCommit）");
    }
    if (check.safety.submoduleInitialized) { // 含已初始化 submodule
      notes.push("含已初始化 Submodule（submoduleInitialized）");
    }
    if ((check.safety.sensitiveIgnoredCount ?? 0) > 0) { // 含敏感 ignored 文件
      notes.push(`含 ${check.safety.sensitiveIgnoredCount} 个敏感忽略文件（.env/.key/.pem 等）`);
    }
    if (check.safety.ownershipValid === false) { // 路径所有权校验失败
      notes.push("worktree 路径与 Git 身份所有权校验未通过");
    }
    return notes; // 返回诊断列表
  }, [check]); // 依赖最新预检结果

  const handleConfirmDetach = useCallback(async () => { // 处理用户确认提交移除服务
    const currentSnapshot = stateRef.current; // 读取实时状态机快照防旧闭包
    const currentDecision = evaluateDetachSubmission(currentSnapshot); // 二次校验提交资格
    const submitToken = activeTokenRef.current; // 捕获本次提交绑定的代际令牌
    if (!currentDecision.canSubmit || !currentDecision.payload || !submitToken) return; // 未通过门禁直接阻断

    const nextSubmitting = beginDetachSubmit(currentSnapshot); // 切入 submitting 防重复点击
    stateRef.current = nextSubmitting; // 同步 ref
    setState(nextSubmitting); // 刷新按钮加载态

    try { // 发起服务端 detachRepoRpc
      const result = await detachRepo(currentDecision.payload); // 提交移除载荷并等待服务端落盘结果
      // 服务端已实际完成移除，必须原子清理本地 ui-store（折叠/聚焦/行级批注）并失效共享元数据查询
      cleanupDetachedRepoUiState(
        toHostScopedKey(hostId, workspaceId), // Host 隔离工作区键
        result.removedRepoId, // 已移除子仓 ID
        result.meta.repos.map((repo) => repo.id), // 剩余子仓 ID 列表用于回退焦点
      ); // 完成局部 UI 状态原子清理
      void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY }); // 刷新多仓工作区元数据查询
      toast.show(`已从工作区移除服务 ${displayAlias}`, { variant: "success" }); // 弹出成功通知
      onDetached?.(result); // 通知外层执行额外刷新
      // await 恢复点守卫：仅当弹窗仍处于本次提交代际时关闭，避免误关已切换的新目标弹窗
      if (isPreDetachTokenActive(stateRef.current, submitToken)) { // 核验代际未切换
        onOpenChange(false); // 关闭确认弹窗
      } // 结束关闭守卫
    } catch (err) { // 捕获移除失败（含 [TERMINAL_CHECK_WARNING_REQUIRED] 锁内退化）
      // await 恢复点守卫：过期提交报错自动丢弃；命中终端告警码时平滑切入勾选确认态
      setState((prev) => { // 函数式更新确保读取最新代际
        const next = applyDetachSubmitFailure(prev, submitToken, err); // 应用失败态或告警升级态
        stateRef.current = next; // 同步 ref
        return next; // 提交更新
      }); // 结束失败状态迁移
      if (isPreDetachTokenActive(stateRef.current, submitToken)) { // 仅当前活跃目标弹出 Toast 提示
        const msg = err instanceof Error ? err.message : String(err); // 提取报错正文
        toast.error(`移除服务失败：${msg}`); // 展示脱敏错误提示
      } // 结束活跃目标提示守卫
    } // 结束 try/catch
  }, [
    detachRepo,
    displayAlias,
    hostId,
    onDetached,
    onOpenChange,
    queryClient,
    toast,
    workspaceId,
  ]); // 依赖稳定上下文回调

  const handleRequestArchive = useCallback(() => { // 末仓硬阻断时跳转至既有「安全归档工作区」弹窗
    onOpenChange(false); // 先关闭当前移除弹窗避免双弹窗叠层
    onRequestArchiveWorkspace?.(); // 交由侧栏打开 ArchiveConfirmModal
  }, [onOpenChange, onRequestArchiveWorkspace]); // 依赖开关与归档回调

  const confirmButtonLabel = isSubmitting // 计算主确认按钮文案
    ? "移除中..." // 提交进行中
    : decision.requiresForce // 脏仓/领先分支强删态
      ? "强制移除服务" // 明确提示强删风险
      : "确认移除服务"; // 普通安全移除

  const terminalWarningText = // 拼装终端检查非 ok 告警提示正文
    state.terminalWarningEscalationMessage ?? // 优先展示服务端锁内复查返回的最新降级说明
    check?.terminalCheckMessage ?? // 其次展示预检返回的脱敏说明
    `终端检查状态为 ${check?.terminalCheckStatus ?? "unknown"}，无法自动确认目标子仓目录是否仍有活跃终端占用。`; // 兜底说明

  return ( // 渲染移除服务安全预检与二次确认弹窗
    <Modal
      open={open} // 绑定显隐态
      onOpenChange={(nextOpen) => { // 拦截提交中误关弹窗
        if (!nextOpen && isSubmitting) return; // 提交在途期间阻止关闭
        onOpenChange(nextOpen); // 透传开关变更
      }}
      title={displayAlias ? `移除服务：${displayAlias}` : "移除服务"} // 弹窗标题明示目标子仓
      icon={<Icon name="Trash2" size={16} color={theme.colors.statusDanger} />} // 仅使用白名单 PascalCase Lucide 图标
    >
      <Modal.Content>
        <View style={styles.stack}>
          {/* 顶部上下文摘要：明确归属工作区与目标子仓 */}
          <Text style={[styles.contextLine, { color: theme.colors.foregroundMuted }]}>
            所属工作区：{workspaceTitle}
            {targetRepo ? ` · 分支 ${targetRepo.branch}` : ""}
          </Text>

          {/* 1) 预检加载态 */}
          {isChecking ? (
            <View style={styles.loadingRow}>
              <Loading />
              <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
                正在执行双维度 Git 安全检查与活跃会话/终端占用扫描...
              </Text>
            </View>
          ) : null}

          {/* 2) 预检失败态（fail-closed + 重新预检按钮） */}
          {state.phase === "check_error" && state.checkError ? (
            <View
              style={[
                styles.banner,
                { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <Icon name="AlertTriangle" size={15} color={theme.colors.statusDanger} />
              <View style={styles.bannerBody}>
                <Text style={[styles.bannerText, { color: theme.colors.statusDanger }]}>
                  移除前安全预检失败：{state.checkError}
                </Text>
                {targetRepo ? (
                  <Pressable
                    accessibilityRole="button" // 无障碍按钮角色
                    accessibilityLabel="重新预检" // 无障碍名称
                    disabled={isChecking} // 加载中禁用
                    onPress={() => {
                      void runPreCheck({ // 重新签发递增令牌发起预检
                        workspaceId,
                        repoId: targetRepo.id,
                        alias: targetRepo.alias,
                      });
                    }}
                    style={[
                      styles.inlineBtn,
                      {
                        borderColor: theme.colors.statusDanger,
                        backgroundColor: theme.colors.surface0,
                      },
                    ]}
                  >
                    <Icon name="RefreshCw" size={13} color={theme.colors.statusDanger} />
                    <Text style={[styles.inlineBtnText, { color: theme.colors.statusDanger }]}>
                      重新预检
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ) : null}

          {/* 3) 预检就绪视图 */}
          {check ? (
            <>
              {/* 3A) 末仓硬阻断 + 引导「安全归档工作区」 */}
              {check.isLastRepo ? (
                <View
                  style={[
                    styles.banner,
                    { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  <Icon name="AlertTriangle" size={16} color={theme.colors.statusDanger} />
                  <View style={styles.bannerBody}>
                    <Text style={[styles.bannerTitle, { color: theme.colors.statusDanger }]}>
                      最后一个成员服务不可移除
                    </Text>
                    <Text style={[styles.bannerText, { color: theme.colors.foreground }]}>
                      当前工作区仅剩「{check.alias}」1 个服务，禁止通过移除服务清空工作区，请改用「安全归档工作区」统一回收。
                    </Text>
                    {onRequestArchiveWorkspace ? (
                      <Pressable
                        accessibilityRole="button" // 无障碍角色
                        accessibilityLabel="安全归档工作区" // 无障碍名称供 E2E 定位
                        onPress={handleRequestArchive} // 关闭本弹窗并跳转既有安全归档弹窗
                        style={[
                          styles.archiveGuideBtn,
                          {
                            borderColor: theme.colors.statusDanger,
                            backgroundColor: theme.colors.statusDanger,
                          },
                        ]}
                      >
                        <Icon name="Archive" size={14} color={theme.colors.accentForeground} />
                        <Text
                          style={[
                            styles.archiveGuideBtnText,
                            { color: theme.colors.accentForeground },
                          ]}
                        >
                          安全归档工作区
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              ) : null}

              {/* 3B) 活跃 Agent 硬阻断明细 */}
              {check.blockingAgents.length > 0 ? (
                <View
                  style={[
                    styles.banner,
                    { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  <Icon name="AlertTriangle" size={15} color={theme.colors.statusDanger} />
                  <View style={styles.bannerBody}>
                    <Text style={[styles.bannerTitle, { color: theme.colors.statusDanger }]}>
                      存在 {check.blockingAgents.length} 个活跃会话占用该服务（禁止移除）
                    </Text>
                    {check.blockingAgents.map((agent) => (
                      <Text
                        key={agent.agentId}
                        style={[styles.detailItemText, { color: theme.colors.foreground }]}
                      >
                        • {agent.title?.trim() || agent.agentId}（状态：{agent.status} ·{" "}
                        {formatAgentMatchReason(agent.matchReason)}）
                      </Text>
                    ))}
                  </View>
                </View>
              ) : null}

              {/* 3C) 子仓及子目录活跃终端硬阻断明细 */}
              {check.blockingTerminals.length > 0 ? (
                <View
                  style={[
                    styles.banner,
                    { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  <Icon name="AlertTriangle" size={15} color={theme.colors.statusDanger} />
                  <View style={styles.bannerBody}>
                    <Text style={[styles.bannerTitle, { color: theme.colors.statusDanger }]}>
                      存在 {check.blockingTerminals.length} 个子仓活跃终端（请先关闭后重试）
                    </Text>
                    {check.blockingTerminals.map((term) => (
                      <Text
                        key={term.terminalId}
                        style={[styles.detailItemText, { color: theme.colors.foreground }]}
                      >
                        • {term.name || term.terminalId}（{term.cwd}）
                      </Text>
                    ))}
                  </View>
                </View>
              ) : null}

              {/* 3D) 聚合根目录终端非阻断提醒（仅提示，绝不阻断提交） */}
              {check.rootTerminalsCount > 0 ? (
                <View
                  style={[
                    styles.banner,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  <Icon name="Info" size={15} color={theme.colors.accent} />
                  <Text style={[styles.bannerText, { color: theme.colors.foregroundMuted }]}>
                    提醒：聚合根目录存在 {check.rootTerminalsCount} 个运行中终端（仅提醒，不阻断移除目标子仓）。
                  </Text>
                </View>
              ) : null}

              {/* 3E) 双维度 Git 安全指标卡片（safety + aheadOfBase + detachSafeToRemove） */}
              <View
                style={[
                  styles.safetyCard,
                  {
                    borderColor: check.detachSafeToRemove
                      ? theme.colors.statusSuccess
                      : theme.colors.statusWarning,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              >
                <View style={styles.safetyHeader}>
                  <Icon
                    name={check.detachSafeToRemove ? "CheckCircle2" : "AlertTriangle"} // 白名单双态图标
                    size={15}
                    color={
                      check.detachSafeToRemove
                        ? theme.colors.statusSuccess
                        : theme.colors.statusWarning
                    }
                  />
                  <Text style={[styles.safetyTitle, { color: theme.colors.foreground }]}>
                    {check.alias}
                  </Text>
                  <Text style={[styles.safetyBranch, { color: theme.colors.foregroundMuted }]}>
                    {check.safety.branch}
                  </Text>
                  <Text
                    style={[
                      styles.safetyBadge,
                      {
                        color: check.detachSafeToRemove
                          ? theme.colors.statusSuccess
                          : theme.colors.statusWarning,
                      },
                    ]}
                  >
                    {check.detachSafeToRemove ? "双维度安全" : "存在未保存/领先变更"}
                  </Text>
                </View>

                <View style={styles.metricsRow}>
                  <Text style={[styles.metricText, { color: theme.colors.foregroundMuted }]}>
                    未提交 dirty: {check.safety.dirtyCount}
                  </Text>
                  <Text style={[styles.metricText, { color: theme.colors.foregroundMuted }]}>
                    未跟踪 untracked: {check.safety.untrackedCount}
                  </Text>
                  <Text style={[styles.metricText, { color: theme.colors.foregroundMuted }]}>
                    未推送 unpushed:{" "}
                    {check.safety.unpushedUnknown ? "未知" : check.safety.unpushedCount}
                  </Text>
                  <Text
                    style={[
                      styles.metricText,
                      {
                        color:
                          check.aheadOfBaseUnknown || (check.aheadOfBaseCount ?? 0) > 0
                            ? theme.colors.statusWarning
                            : theme.colors.foregroundMuted,
                      },
                    ]}
                  >
                    领先基准 aheadOfBase:{" "}
                    {check.aheadOfBaseUnknown ? "未知" : (check.aheadOfBaseCount ?? 0)}
                  </Text>
                </View>

                {diagnosticNotes.length > 0 ? (
                  <View style={styles.diagList}>
                    {diagnosticNotes.map((note) => (
                      <Text
                        key={note}
                        style={[styles.diagTag, { color: theme.colors.statusWarning }]}
                      >
                        • {note}
                      </Text>
                    ))}
                  </View>
                ) : null}

                {check.safety.warning ? (
                  <Text style={[styles.warningText, { color: theme.colors.statusWarning }]}>
                    {check.safety.warning}
                  </Text>
                ) : null}
              </View>

              {/* 3F) 非 ok 终端告警显式确认勾选框（无硬阻断时展示） */}
              {decision.requiresTerminalWarningAck && !decision.hardBlockedReason ? (
                <View
                  style={[
                    styles.banner,
                    { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
                  <View style={styles.bannerBody}>
                    <Text style={[styles.bannerTitle, { color: theme.colors.statusWarning }]}>
                      终端占用复查未完全验证（状态：{check.terminalCheckStatus}）
                    </Text>
                    <Text style={[styles.bannerText, { color: theme.colors.foreground }]}>
                      {terminalWarningText}
                    </Text>
                    <Pressable
                      accessibilityRole="checkbox" // 无障碍复选框角色
                      accessibilityLabel="我已确认该子仓无活跃终端占用并继续移除" // 无障碍名称供 E2E 定位
                      accessibilityState={{ checked: state.acknowledgeTerminalCheckWarning }} // 暴露勾选态
                      disabled={isSubmitting} // 提交期间锁定
                      onPress={() => {
                        setState((prev) => { // 切换显式终端告警勾选态
                          const next = setDetachAcknowledgeTerminalWarning(
                            prev,
                            !prev.acknowledgeTerminalCheckWarning,
                          );
                          stateRef.current = next; // 同步 ref
                          return next; // 提交状态
                        });
                      }}
                      style={styles.checkboxRow}
                    >
                      <Icon
                        name={state.acknowledgeTerminalCheckWarning ? "CheckSquare" : "Square"} // 白名单复选框图标
                        size={16}
                        color={
                          state.acknowledgeTerminalCheckWarning
                            ? theme.colors.accent
                            : theme.colors.foregroundMuted
                        }
                      />
                      <Text style={[styles.checkboxLabel, { color: theme.colors.foreground }]}>
                        我已知晓终端复查受限，确认无进程占用目标目录并继续移除
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : null}

              {/* 3G) 脏仓/未推送/领先分支强删逃生舱（无硬阻断且 !detachSafeToRemove 时展示） */}
              {decision.requiresForce && !decision.hardBlockedReason ? (
                <View
                  style={[
                    styles.forceBox,
                    { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  <Text style={[styles.bannerTitle, { color: theme.colors.statusDanger }]}>
                    危险操作：强删将丢失该子仓 worktree 未提交或未合并的本地改动
                  </Text>
                  <Text style={[styles.bannerText, { color: theme.colors.foregroundMuted }]}>
                    如确认强制移除，请精确输入服务别名「{check.alias}」以解锁强删：
                  </Text>
                  <TextInput
                    value={state.confirmAliasInput} // 受控输入值
                    onChangeText={(value) => { // 同步更新强删确认别名
                      setState((prev) => {
                        const next = setDetachConfirmAliasInput(prev, value); // 原样保留供严格精确匹配
                        stateRef.current = next; // 同步 ref
                        return next; // 提交输入
                      });
                    }}
                    placeholder={check.alias} // 占位提示目标精确别名
                    placeholderTextColor={theme.colors.foregroundMuted} // 柔和占位色
                    editable={!isSubmitting} // 提交期间禁止修改
                    style={[
                      styles.aliasInput,
                      {
                        borderColor: decision.confirmAliasMatched
                          ? theme.colors.statusSuccess
                          : theme.colors.border,
                        backgroundColor: theme.colors.surface0,
                        color: theme.colors.foreground,
                      },
                    ]}
                  />
                  {state.confirmAliasInput.length > 0 && !decision.confirmAliasMatched ? (
                    <Text style={[styles.warningText, { color: theme.colors.statusDanger }]}>
                      输入与目标别名「{check.alias}」不完全一致（严格区分大小写与空格）。
                    </Text>
                  ) : null}
                </View>
              ) : null}
            </>
          ) : null}

          {/* 4) 提交失败内联报错 */}
          {state.submitError ? (
            <Text style={[styles.warningText, { color: theme.colors.statusDanger }]}>
              {state.submitError}
            </Text>
          ) : null}

          {/* 5) 底部操作按钮区 */}
          <View style={styles.footer}>
            <Pressable
              ref={cancelBtnRef}
              accessibilityRole="button" // 无障碍按钮角色
              accessibilityLabel="取消移除服务" // 无障碍名称
              onPress={() => onOpenChange(false)} // 取消关闭弹窗
              disabled={isSubmitting} // 提交期间禁用
              style={[
                styles.footerBtn,
                {
                  borderColor: decision.preferCancelFocus
                    ? theme.colors.accent
                    : theme.colors.border,
                  backgroundColor: decision.preferCancelFocus
                    ? `${theme.colors.accent}18`
                    : theme.colors.surface1,
                },
              ]}
            >
              <Text
                style={[
                  styles.footerBtnText,
                  {
                    color: decision.preferCancelFocus
                      ? theme.colors.accent
                      : theme.colors.foreground,
                  },
                ]}
              >
                取消
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button" // 无障碍按钮角色
              accessibilityLabel={confirmButtonLabel} // 无障碍名称供 E2E 定位
              onPress={() => {
                void handleConfirmDetach(); // 触发移除 RPC
              }}
              disabled={!decision.canSubmit} // 任一硬阻断或软门禁未满足即禁用
              style={[
                styles.footerBtn,
                {
                  borderColor: decision.canSubmit ? theme.colors.statusDanger : theme.colors.border,
                  backgroundColor: decision.canSubmit
                    ? theme.colors.statusDanger
                    : theme.colors.surface2,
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
                {confirmButtonLabel}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  ); // 结束 JSX 返回
} // 结束 DetachRepoConfirmModal

const styles = StyleSheet.create({ // 定义移除弹窗全部布局样式（零硬编码颜色）
  stack: { // 主垂直栈容器
    gap: 12,
  },
  contextLine: { // 顶部归属工作区说明行
    fontSize: 12,
  },
  loadingRow: { // 预检加载行
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 12,
  },
  hintText: { // 常规提示文案
    fontSize: 13,
  },
  banner: { // 告警/阻断/提醒卡片统一容器
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
  },
  bannerBody: { // 卡片右侧内容列
    flex: 1,
    gap: 6,
  },
  bannerTitle: { // 卡片强调标题
    fontSize: 12,
    fontWeight: "600",
  },
  bannerText: { // 卡片正文
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
  detailItemText: { // 阻塞 Agent/Terminal 明细条目
    fontSize: 12,
    lineHeight: 17,
  },
  inlineBtn: { // 卡片内联操作按钮（如重新预检）
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  inlineBtnText: { // 内联按钮文案
    fontSize: 12,
    fontWeight: "600",
  },
  archiveGuideBtn: { // 末仓引导「安全归档工作区」主按钮
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    marginTop: 2,
  },
  archiveGuideBtnText: { // 归档引导按钮文字
    fontSize: 12,
    fontWeight: "600",
  },
  safetyCard: { // 双维度 Git 安全指标卡片
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 6,
  },
  safetyHeader: { // 安全卡片头部行
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  safetyTitle: { // 子仓别名标题
    fontSize: 13,
    fontWeight: "600",
  },
  safetyBranch: { // 分支副标题
    fontSize: 12,
    flex: 1,
  },
  safetyBadge: { // 双维度安全状态标签
    fontSize: 11,
    fontWeight: "600",
  },
  metricsRow: { // 四项 Git 数值指标折行容器
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
  },
  metricText: { // 单个安全数值项
    fontSize: 11,
  },
  diagList: { // 额外风险诊断标签列表
    gap: 3,
    marginTop: 2,
  },
  diagTag: { // 单条诊断说明
    fontSize: 11,
    lineHeight: 15,
  },
  warningText: { // 告警与错误正文
    fontSize: 12,
    lineHeight: 17,
  },
  checkboxRow: { // 终端告警显式确认复选行
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 4,
  },
  checkboxLabel: { // 复选框说明文案
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
  forceBox: { // 强删别名逃生舱容器
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 8,
  },
  aliasInput: { // 强删别名输入框
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 13,
  },
  footer: { // 底部按钮栏
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
    marginTop: 4,
  },
  footerBtn: { // 底部操作按钮
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  footerBtnText: { // 底部按钮文字
    fontSize: 13,
    fontWeight: "600",
  },
}); // 结束 StyleSheet.create
