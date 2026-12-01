import { useCallback, useEffect, useMemo, useState } from "react"; // 引入 React 状态与回调 Hook 管理多仓勾选与分仓结果
import { Pressable, StyleSheet, Text, View } from "react-native"; // 严格使用纯 React Native 跨端原语（零 HTML/DOM）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题类型保证全量色值走 theme.colors.*
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 宿主 Modal/滚动/输入框/图标组件
import type {
  BatchCommitOutput, // 引入跨仓批量提交输出类型（CONTRACT-MRP2001-02）
  BatchCommitRepoResult, // 引入单仓批量提交结果明细类型
  GitActionOutput, // 引入单仓 Push 动作返回类型（供 Commit & Push 模式逐仓推送）
  RepoChangesItem, // 引入子仓变更项类型
} from "../../shared/schema"; // 依赖 shared 契约层
import {
  MAX_COMMIT_MESSAGE_LENGTH, // 引入 16384 字符提交说明上限常量
  NARROW_TOUCH_TARGET_SIZE, // 引入 44px 最小触控热区常量
  computeFailedBatchRepoIds, // 引入失败仓提取辅助供一键仅重试失败仓
  formatPhase2RpcError, // 引入 RPC 缺失兼容与兜底脱敏辅助
  getBatchCommitEligibleRepos, // 引入仅含 Staged 变更子仓过滤辅助
  validateCommitMessage, // 引入提交说明校验辅助
} from "./changes-actions-model"; // 复用纯函数业务逻辑模块

/** 单个子仓在批量提交弹窗中的推送阶段结果（仅 Commit & Push 模式或手动单仓 Push 恢复时产生）。 */
interface BatchPushState { // 定义单仓推送子状态
  readonly ok: boolean; // 推送是否成功
  readonly remote?: string; // 推送目标远端名
  readonly branch?: string; // 推送目标分支名
  readonly error?: string; // 脱敏后的推送失败原因
} // 结束 BatchPushState 接口

export interface BatchCommitModalProps { // 导出跨仓批量提交弹窗 Props 契约
  readonly open: boolean; // 弹窗开关态
  readonly onOpenChange: (open: boolean) => void; // 弹窗开关回调
  readonly repos: readonly RepoChangesItem[]; // 工作区全部子仓最新变更列表（组件内自动过滤仅含 Staged 的仓）
  readonly theme: PluginTheme; // Paseo 宿主主题令牌对象
  readonly onExecuteBatchCommit: (params: { // 执行 batchCommitRpc 的外部回调（由面板注入并同步刷新缓存）
    readonly repoIds: readonly string[]; // 勾选的子仓 ID 列表
    readonly message: string; // 统一提交说明
  }) => Promise<BatchCommitOutput>; // 返回服务端逐仓明细结果
  readonly onExecuteRepoPush: (repoId: string) => Promise<GitActionOutput>; // 独立单仓 Push 回调（用于 Commit & Push 推送段与半成功恢复）
} // 结束 BatchCommitModalProps 接口

/**
 * Phase 2 跨仓批量提交弹窗（REQ-MRP2001-04 / AC-MRP2001-06）：
 * - 仅列出包含 Staged 变更的子仓并默认全选，允许逐仓勾选；
 * - 支持切换「Commit」（默认，严格对齐 TC-36 仅提交）与「Commit & Push」（提交成功后按成功仓独立推送，绝不重提交）；
 * - 汇总展示各仓成功短 SHA（及 Push 状态）或服务端脱敏失败原因，并支持一键仅勾选失败仓重试。
 */
export function BatchCommitModal({ // 导出跨仓批量提交弹窗组件
  open, // 是否打开
  onOpenChange, // 开关切换回调
  repos, // 全量子仓变更列表
  theme, // 宿主主题
  onExecuteBatchCommit, // 批量提交 RPC 执行器
  onExecuteRepoPush, // 单仓独立 Push 执行器
}: BatchCommitModalProps) { // 组件主体开始
  const eligibleRepos = useMemo(() => getBatchCommitEligibleRepos(repos), [repos]); // 仅列出含 Staged 变更的子仓

  const [selectedRepoIds, setSelectedRepoIds] = useState<string[]>([]); // 当前勾选的子仓 ID 列表
  const [message, setMessage] = useState(""); // 统一 Commit Message 受控值
  const [commitMode, setCommitMode] = useState<"commit" | "commitAndPush">("commit"); // 默认 Commit 模式，可切 Commit & Push
  const [submitting, setSubmitting] = useState(false); // 整批执行中锁定态
  const [pushingRepoId, setPushingRepoId] = useState<string | null>(null); // 单仓独立重试 Push 锁定态
  const [submitError, setSubmitError] = useState<string | null>(null); // 整批网络或 RPC 级错误提示
  const [resultsByRepoId, setResultsByRepoId] = useState<Record<string, BatchCommitRepoResult>>({}); // 各仓最近一次提交结果
  const [pushByRepoId, setPushByRepoId] = useState<Record<string, BatchPushState>>({}); // 各仓最近一次推送结果

  // 弹窗打开时重置瞬态结果并默认勾选所有含 Staged 变更的子仓
  useEffect(() => { // 监听弹窗打开事件初始化选择集
    if (open) { // 打开瞬间初始化
      setSelectedRepoIds(eligibleRepos.map((repo) => repo.repoId)); // 默认勾选全部可提交子仓
      setCommitMode("commit"); // 默认模式为 Commit（仅提交不隐式 Push）
      setSubmitError(null); // 清空历史整批报错
      setResultsByRepoId({}); // 清空历史单仓结果
      setPushByRepoId({}); // 清空历史推送结果
      setSubmitting(false); // 复位提交态
      setPushingRepoId(null); // 复位单仓推送态
    } // 结束打开初始化
  }, [open]); // 仅在弹窗打开/关闭切换时重置，避免后台刷新清空勾选和结果

  // 合并展示列表：包含当前仍有 staged 的仓，以及本轮已出结果的仓（提交成功后该仓 staged 变 0 仍需留显短 SHA）
  const displayRepos = useMemo(() => { // 构建稳定的展示列表
    const byId = new Map<string, { readonly repoId: string; readonly alias: string; readonly branch: string; readonly stagedCount: number }>(); // 按 repoId 去重索引
    for (const repo of eligibleRepos) { // 先写入当前含 staged 的候选仓
      byId.set(repo.repoId, { // 记录仓摘要
        repoId: repo.repoId, // 子仓 ID
        alias: repo.alias, // 子仓别名
        branch: repo.branch, // 当前分支
        stagedCount: repo.staged.length, // 暂存文件数
      }); // 结束记录
    } // 结束候选仓遍历
    for (const result of Object.values(resultsByRepoId)) { // 保留已出结果的子仓便于查看成功 SHA 或重试 Push
      if (!byId.has(result.repoId)) { // 若该仓因提交成功已移出 eligibleRepos
        const matched = repos.find((r) => r.repoId === result.repoId); // 回查最新分支信息
        byId.set(result.repoId, { // 补回结果行
          repoId: result.repoId, // 子仓 ID
          alias: result.alias, // 子仓别名
          branch: matched?.branch ?? "", // 分支名
          stagedCount: matched?.staged.length ?? 0, // 最新暂存数
        }); // 结束补回
      } // 结束缺失判断
    } // 结束结果遍历
    return Array.from(byId.values()); // 返回有序展示数组
  }, [eligibleRepos, repos, resultsByRepoId]); // 依赖候选仓与本轮结果

  const messageValidation = useMemo(() => validateCommitMessage(message), [message]); // 实时校验提交说明非空与 16384 上限
  const failedCommitRepoIds = useMemo( // 提取本轮提交失败的子仓 ID 列表
    () => computeFailedBatchRepoIds(Object.values(resultsByRepoId)), // 复用纯函数仅筛失败仓
    [resultsByRepoId], // 依赖结果映射
  ); // 结束失败仓计算

  // 仅保留仍在可提交列表中的有效勾选 ID（已成功提交的仓不可重复勾选提交）
  const activeSelectedIds = useMemo(() => { // 计算本次实际可提交的子仓集合
    const eligibleSet = new Set(eligibleRepos.map((r) => r.repoId)); // 当前存在 Staged 的仓集合
    return selectedRepoIds.filter((id) => eligibleSet.has(id) && !resultsByRepoId[id]?.ok); // 过滤掉已成功仓防重复提交
  }, [eligibleRepos, resultsByRepoId, selectedRepoIds]); // 依赖勾选态与结果态

  const toggleRepoSelection = useCallback((repoId: string) => { // 切换单个子仓勾选态
    setSelectedRepoIds((prev) => // 基于前态更新
      prev.includes(repoId) ? prev.filter((id) => id !== repoId) : [...prev, repoId], // 存在则取消，不存在则加入
    ); // 结束状态更新
  }, []); // 无外部依赖

  const runBatchForRepoIds = useCallback( // 统一执行批量提交（及可选的逐仓独立推送）
    async (targetRepoIds: readonly string[]) => { // 接收待提交子仓 ID 列表
      if (targetRepoIds.length === 0 || !messageValidation.valid || submitting) return; // 二次防重入与合法性守卫
      setSubmitting(true); // 锁定提交按钮
      setSubmitError(null); // 清除旧错误
      try { // 发起批量提交 RPC
        const batchResult = await onExecuteBatchCommit({ // 调用服务端 multi_repo.batch_commit
          repoIds: targetRepoIds, // 传入选定子仓列表
          message, // 传入统一提交说明
        }); // 等待全部选定子仓独立执行完毕

        setResultsByRepoId((prev) => { // 合并更新本轮提交结果（保留之前已成功仓的结果）
          const next = { ...prev }; // 复制前态
          for (const item of batchResult.results) { // 逐项写入最新结果
            next[item.repoId] = item; // 覆盖对应子仓明细
          } // 结束遍历
          return next; // 返回新映射
        }); // 结束结果合并

        // 自动仅保留失败仓勾选态，已成功仓自动取消勾选防重复提交
        const failedIds = computeFailedBatchRepoIds(batchResult.results); // 提取本轮失败仓 ID
        setSelectedRepoIds(failedIds); // 失败仓保持勾选，成功仓移出勾选集

        // 若用户显式切换为「Commit & Push」，则仅对本轮 Commit 成功的子仓独立顺序执行 Push（绝不重提交）
        if (commitMode === "commitAndPush") { // 检查是否开启顺带推送模式
          const succeededRepos = batchResult.results.filter((item) => item.ok); // 仅取本轮提交成功的子仓
          for (const repoResult of succeededRepos) { // 逐仓独立推送并记录分仓 Push 状态
            try { // 执行单仓 Push
              const pushOutput = await onExecuteRepoPush(repoResult.repoId); // 调用单仓 gitActionRpc(push)
              setPushByRepoId((prev) => ({ // 写入该仓推送结果
                ...prev, // 保留其他仓推送结果
                [repoResult.repoId]: { // 记录当前仓推送详情
                  ok: Boolean(pushOutput.ok && pushOutput.push?.ok !== false), // 推送成功标记
                  remote: pushOutput.push?.remote, // 远端名
                  branch: pushOutput.push?.branch, // 分支名
                  error: pushOutput.push?.error ?? pushOutput.error, // 脱敏失败原因
                }, // 结束详情
              })); // 结束状态更新
            } catch (pushErr) { // 捕获单仓 Push 异常不中断其余成功仓推送
              const formatted = formatPhase2RpcError(pushErr); // 格式化并脱敏异常
              setPushByRepoId((prev) => ({ // 记录该仓推送失败
                ...prev, // 保留其余仓
                [repoResult.repoId]: { ok: false, error: formatted.message }, // 标记失败并提供独立重试入口
              })); // 结束状态更新
            } // 结束单仓 Push 捕获
          } // 结束成功仓推送循环
        } // 结束 Commit & Push 分支
      } catch (err) { // 捕获整批 RPC 级别异常
        const formatted = formatPhase2RpcError(err); // 统一处理 RPC 缺失与脱敏
        setSubmitError(formatted.message); // 在弹窗内联展示错误并保留勾选与提交说明
      } finally { // 无论成功失败均解除提交锁
        setSubmitting(false); // 恢复可操作状态
      } // 结束 try/finally
    },
    [commitMode, message, messageValidation.valid, onExecuteBatchCommit, onExecuteRepoPush, submitting], // 依赖关键状态与回调
  ); // 结束 runBatchForRepoIds

  const handleRetrySingleRepoPush = useCallback( // 为 Commit 成功但 Push 失败的子仓提供独立 Push 恢复（绝不重复 commit）
    async (repoId: string) => { // 接收待重试推送的子仓 ID
      if (submitting || pushingRepoId) return; // 并发互斥防连点
      setPushingRepoId(repoId); // 锁定当前推送仓
      try { // 调用独立单仓 Push
        const pushOutput = await onExecuteRepoPush(repoId); // 仅发起 action="push"
        setPushByRepoId((prev) => ({ // 更新推送状态
          ...prev, // 保留其余仓
          [repoId]: { // 写入新推送结果
            ok: Boolean(pushOutput.ok && pushOutput.push?.ok !== false), // 成功标记
            remote: pushOutput.push?.remote, // 远端名
            branch: pushOutput.push?.branch, // 目标分支
            error: pushOutput.push?.error ?? pushOutput.error, // 脱敏错误信息
          }, // 结束详情
        })); // 结束更新
      } catch (err) { // 捕获异常
        const formatted = formatPhase2RpcError(err); // 格式化并脱敏
        setPushByRepoId((prev) => ({ // 更新失败态
          ...prev, // 保留其余仓
          [repoId]: { ok: false, error: formatted.message }, // 展示脱敏错误
        })); // 结束更新
      } finally { // 释放单仓推送锁
        setPushingRepoId(null); // 恢复空闲
      } // 结束 try/finally
    },
    [onExecuteRepoPush, pushingRepoId, submitting], // 依赖执行器与锁态
  ); // 结束 handleRetrySingleRepoPush

  const handleRetryFailedRepos = useCallback(() => { // 一键仅勾选失败仓并立即重试批量提交
    if (failedCommitRepoIds.length === 0 || submitting) return; // 无失败仓或忙碌时忽略
    setSelectedRepoIds(failedCommitRepoIds); // 确保仅失败仓处于勾选状态
    void runBatchForRepoIds(failedCommitRepoIds); // 仅针对失败仓重调 batchCommitRpc（绝不重提已成功仓）
  }, [failedCommitRepoIds, runBatchForRepoIds, submitting]); // 依赖失败仓列表与提交器

  const canSubmit = activeSelectedIds.length > 0 && messageValidation.valid && !submitting; // 汇总主提交按钮启用条件

  return ( // 渲染跨仓批量提交纯 RN Modal
    <Modal
      open={open} // 控制显隐
      onOpenChange={(nextOpen) => { // 处理关闭动作
        if (!submitting) onOpenChange(nextOpen); // 执行中防误关闭
      }}
      title="跨仓批量提交" // 弹窗标题
      icon={<Icon name="Layers" size={16} color={theme.colors.accent} />} // 复用白名单 Layers 图标
    >
      <Modal.Content>
        <View style={styles.stack}>
          {/* 顶部说明与提交模式切换（默认 Commit，可选 Commit & Push） */}
          <View style={styles.modeRow}>
            <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
              逐仓独立提交，某仓失败不回滚已成功仓
            </Text>
            <View
              style={[
                styles.modeToggleGroup, // 分段切换容器
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }, // 主题边框与底色
              ]}
            >
              <Pressable
                accessibilityRole="button" // 无障碍按钮角色
                accessibilityLabel="批量仅 Commit 模式" // 无障碍名称
                disabled={submitting} // 提交中禁切
                onPress={() => setCommitMode("commit")} // 切换为仅 Commit 模式
                style={[
                  styles.modeBtn, // 切换项样式
                  {
                    backgroundColor: commitMode === "commit" ? `${theme.colors.accent}22` : "transparent", // 选中高亮
                  },
                ]}
              >
                <Icon
                  name="GitCommitHorizontal" // 实测核验 Phase 2 新图标
                  size={13} // 图标尺寸
                  color={commitMode === "commit" ? theme.colors.accent : theme.colors.foregroundMuted} // 主题色
                />
                <Text
                  style={[
                    styles.modeBtnText, // 按钮文字
                    { color: commitMode === "commit" ? theme.colors.accent : theme.colors.foregroundMuted }, // 选中色
                  ]}
                >
                  Commit
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button" // 无障碍按钮角色
                accessibilityLabel="批量 Commit 并推送模式" // 无障碍名称
                disabled={submitting} // 提交中禁切
                onPress={() => setCommitMode("commitAndPush")} // 切换为 Commit & Push 模式
                style={[
                  styles.modeBtn, // 切换项样式
                  {
                    backgroundColor: commitMode === "commitAndPush" ? `${theme.colors.accent}22` : "transparent", // 选中高亮
                  },
                ]}
              >
                <Icon
                  name="Upload" // 实测核验 Phase 2 新图标
                  size={13} // 图标尺寸
                  color={commitMode === "commitAndPush" ? theme.colors.accent : theme.colors.foregroundMuted} // 主题色
                />
                <Text
                  style={[
                    styles.modeBtnText, // 按钮文字
                    { color: commitMode === "commitAndPush" ? theme.colors.accent : theme.colors.foregroundMuted }, // 选中色
                  ]}
                >
                  Commit & Push
                </Text>
              </Pressable>
            </View>
          </View>

          {/* 含 Staged 变更的候选子仓勾选列表及逐仓执行结果 */}
          <View
            style={[
              styles.repoListBox, // 子仓列表外框
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }, // 主题边框与背景
            ]}
          >
            {displayRepos.length === 0 ? ( // 无任何 Staged 变更时的空态提示
              <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
                当前没有包含 Staged 变更的子仓，请先在文件列表或 Diff 中 Stage 需要提交的改动。
              </Text>
            ) : (
              <ScrollView style={styles.repoScroll} contentContainerStyle={styles.repoScrollContent} nestedScrollEnabled>
                {displayRepos.map((repo) => { // 逐仓渲染勾选框与结果明细
                  const commitRes = resultsByRepoId[repo.repoId]; // 读取该仓提交结果
                  const pushRes = pushByRepoId[repo.repoId]; // 读取该仓推送结果
                  const isCommitted = Boolean(commitRes?.ok); // 已提交成功不可重复勾选提交
                  const isChecked = !isCommitted && activeSelectedIds.includes(repo.repoId); // 当前勾选态

                  return ( // 单仓卡片行
                    <View
                      key={repo.repoId} // 稳定子仓主键
                      style={[
                        styles.repoCard, // 卡片样式
                        {
                          borderColor: commitRes // 按提交结果着色边框
                            ? commitRes.ok
                              ? theme.colors.statusSuccess // 提交成功绿边
                              : theme.colors.statusDanger // 提交失败红边
                            : isChecked
                              ? theme.colors.accent // 勾选态强调边
                              : theme.colors.border, // 默认边框
                          backgroundColor: theme.colors.surface0, // 卡片主背景
                        },
                      ]}
                    >
                      <Pressable
                        accessibilityRole="button" // 无障碍按钮角色
                        accessibilityLabel={`选择批量提交子仓 ${repo.alias}`} // 清晰无障碍标签
                        disabled={submitting || isCommitted || repo.stagedCount === 0} // 已成功或无 staged 时禁切换
                        onPress={() => toggleRepoSelection(repo.repoId)} // 切换勾选
                        style={styles.repoRowMain}
                      >
                        <Icon
                          name={isCommitted ? "CheckCircle2" : isChecked ? "SquareCheck" : "Square"} // 白名单状态图标
                          size={16} // 图标尺寸
                          color={
                            isCommitted
                              ? theme.colors.statusSuccess // 已提交绿勾
                              : isChecked
                                ? theme.colors.accent // 已勾选强调色
                                : theme.colors.foregroundMuted // 未勾选灰显
                          }
                        />
                        <View style={styles.repoMetaCol}>
                          <View style={styles.repoTitleRow}>
                            <Text style={[styles.repoAliasText, { color: theme.colors.foreground }]} numberOfLines={1}>
                              {repo.alias}
                            </Text>
                            {repo.branch ? ( // 展示当前工作分支便于核对
                              <Text style={[styles.repoBranchText, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
                                {repo.branch}
                              </Text>
                            ) : null}
                          </View>
                          <Text style={[styles.repoSubText, { color: theme.colors.foregroundMuted }]}>
                            {isCommitted
                              ? `已提交 ${commitRes?.shortSha ?? commitRes?.sha ?? ""}`
                              : `已暂存 ${repo.stagedCount} 个文件`}
                          </Text>
                        </View>
                      </Pressable>

                      {/* 提交成功且包含 Push 结果时展示推送状态与失败独立重试入口 */}
                      {isCommitted && pushRes ? ( // 展示 Push 分步结果
                        <View
                          style={[
                            styles.resultNoteRow, // 状态说明条
                            {
                              borderColor: pushRes.ok ? theme.colors.statusSuccess : theme.colors.statusWarning, // 区分成功/警告边
                              backgroundColor: pushRes.ok ? `${theme.colors.statusSuccess}14` : `${theme.colors.statusWarning}14`, // 对应浅底色
                            },
                          ]}
                        >
                          <Icon
                            name={pushRes.ok ? "CheckCircle2" : "AlertTriangle"} // 成功或警告图标
                            size={13} // 小图标
                            color={pushRes.ok ? theme.colors.statusSuccess : theme.colors.statusWarning} // 状态色
                          />
                          <Text
                            style={[
                              styles.resultNoteText, // 结果文本
                              { color: pushRes.ok ? theme.colors.statusSuccess : theme.colors.statusWarning }, // 状态色
                            ]}
                          >
                            {pushRes.ok
                              ? `Push 成功${pushRes.remote ? ` (${pushRes.remote}/${pushRes.branch ?? ""})` : ""}`
                              : `Commit 已落盘，但 Push 失败：${pushRes.error ?? "推送被拒绝"}`}
                          </Text>
                          {!pushRes.ok ? ( // 仅 Push 失败时提供独立重试 Push 按钮（不重复 commit）
                            <Pressable
                              accessibilityRole="button" // 无障碍按钮角色
                              accessibilityLabel={`仅重试推送 ${repo.alias}`} // 清晰无障碍标签
                              disabled={submitting || pushingRepoId === repo.repoId} // 防连点
                              onPress={() => void handleRetrySingleRepoPush(repo.repoId)} // 仅发起单仓 push
                              style={[
                                styles.inlineRetryBtn, // 小重试按钮
                                { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface1 }, // 强调边框
                              ]}
                            >
                              <Text style={[styles.inlineRetryBtnText, { color: theme.colors.accent }]}>
                                {pushingRepoId === repo.repoId ? "推送中..." : "仅推送"}
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>
                      ) : null}

                      {/* 单仓提交失败明细：展示服务端脱敏后的失败原因 */}
                      {commitRes && !commitRes.ok ? ( // 失败分支详情
                        <View
                          style={[
                            styles.resultNoteRow, // 失败说明条
                            {
                              borderColor: theme.colors.statusDanger, // 危险红边
                              backgroundColor: `${theme.colors.statusDanger}14`, // 危险浅底
                            },
                          ]}
                        >
                          <Icon name="AlertTriangle" size={13} color={theme.colors.statusDanger} />
                          <Text style={[styles.resultNoteText, { color: theme.colors.statusDanger }]}>
                            提交失败：{commitRes.error ?? commitRes.code ?? "未知错误"}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  ); // 结束单仓卡片
                })}
              </ScrollView>
            )}
          </View>

          {/* 统一 Commit Message 输入框与 16384 字符计数校验 */}
          <View style={styles.inputGroup}>
            <View style={styles.inputHeader}>
              <Text style={[styles.inputLabel, { color: theme.colors.foreground }]}>统一提交说明</Text>
              <Text
                style={[
                  styles.charCounter, // 字数统计
                  {
                    color:
                      message.length > MAX_COMMIT_MESSAGE_LENGTH
                        ? theme.colors.statusDanger // 超限红显
                        : theme.colors.foregroundMuted, // 常规灰显
                  },
                ]}
              >
                {message.length} / {MAX_COMMIT_MESSAGE_LENGTH}
              </Text>
            </View>
            <TextInput
              value={message} // 受控提交说明
              onChangeText={setMessage} // 实时更新
              editable={!submitting} // 提交中锁定编辑
              multiline // 支持多行提交说明
              placeholder="输入跨仓统一提交说明..." // 占位引导
              placeholderTextColor={theme.colors.foregroundMuted} // 主题占位色
              accessibilityLabel="批量提交说明输入框" // 清晰无障碍标签
              style={[
                styles.messageInput, // 多行输入框样式
                {
                  borderColor:
                    message.length > MAX_COMMIT_MESSAGE_LENGTH
                      ? theme.colors.statusDanger // 超限红框
                      : theme.colors.border, // 主题边框色
                  backgroundColor: theme.colors.surface0, // 输入框底色
                  color: theme.colors.foreground, // 输入文字色
                },
              ]}
            />
            {message.length > MAX_COMMIT_MESSAGE_LENGTH ? ( // 超限即时提示
              <Text style={[styles.validationHint, { color: theme.colors.statusDanger }]}>
                {messageValidation.error}
              </Text>
            ) : null}
          </View>

          {submitError ? ( // 整批 RPC 错误内联提示
            <View
              style={[
                styles.resultNoteRow, // 错误提示条
                { borderColor: theme.colors.statusDanger, backgroundColor: `${theme.colors.statusDanger}14` }, // 危险色
              ]}
            >
              <Icon name="AlertTriangle" size={14} color={theme.colors.statusDanger} />
              <Text style={[styles.resultNoteText, { color: theme.colors.statusDanger }]}>
                {submitError}
              </Text>
            </View>
          ) : null}

          {/* 底部动作栏：取消、失败仓一键重试与主提交按钮（统一满足 >=44px 触控热区） */}
          <View style={styles.footerRow}>
            <Pressable
              accessibilityRole="button" // 无障碍按钮角色
              accessibilityLabel="关闭批量提交弹窗" // 无障碍名称
              disabled={submitting} // 提交中禁用
              onPress={() => onOpenChange(false)} // 关闭弹窗
              style={({ pressed }) => [
                styles.footerBtn, // 统一 44px 高度按钮
                {
                  borderColor: theme.colors.border, // 主题边框
                  backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1, // 按压反馈
                  opacity: submitting ? 0.55 : 1, // 提交中淡化
                },
              ]}
            >
              <Text style={[styles.footerBtnText, { color: theme.colors.foreground }]}>关闭</Text>
            </Pressable>

            {failedCommitRepoIds.length > 0 ? ( // 存在失败仓时提供一键仅重试失败仓按钮（不重提已成功仓）
              <Pressable
                accessibilityRole="button" // 无障碍按钮角色
                accessibilityLabel="重试失败仓" // 清晰无障碍标签供 E2E 定位
                disabled={submitting || !messageValidation.valid} // 提交中或空说明禁点
                onPress={handleRetryFailedRepos} // 仅重跑失败仓
                style={({ pressed }) => [
                  styles.footerBtn, // 44px 热区
                  {
                    borderColor: theme.colors.statusWarning, // 警告强调边
                    backgroundColor: pressed ? theme.colors.surface2 : `${theme.colors.statusWarning}18`, // 警告浅底
                    opacity: submitting || !messageValidation.valid ? 0.5 : 1, // 禁用淡化
                  },
                ]}
              >
                <Icon name="RefreshCw" size={14} color={theme.colors.statusWarning} />
                <Text style={[styles.footerBtnText, { color: theme.colors.statusWarning }]}>
                  重试失败仓 ({failedCommitRepoIds.length})
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              accessibilityRole="button" // 无障碍按钮角色
              accessibilityLabel={commitMode === "commitAndPush" ? "确认批量提交并推送" : "确认批量提交"} // 清晰无障碍标签
              disabled={!canSubmit} // 未勾选仓、空说明或忙碌时禁用
              onPress={() => void runBatchForRepoIds(activeSelectedIds)} // 执行批量提交
              style={({ pressed }) => [
                styles.footerBtn, // 44px 热区
                {
                  borderColor: canSubmit ? theme.colors.accent : theme.colors.border, // 可用强调边
                  backgroundColor: canSubmit
                    ? pressed
                      ? `${theme.colors.accent}CC` // 按压态
                      : theme.colors.accent // 主强调底色
                    : theme.colors.surface2, // 禁用底色
                  opacity: canSubmit ? 1 : 0.6, // 禁用淡化
                },
              ]}
            >
              <Icon
                name={commitMode === "commitAndPush" ? "Upload" : "GitCommitHorizontal"} // 按模式展示图标
                size={14} // 图标尺寸
                color={canSubmit ? theme.colors.accentForeground : theme.colors.foregroundMuted} // 文本反白或灰显
              />
              <Text
                style={[
                  styles.footerBtnText, // 按钮文字
                  { color: canSubmit ? theme.colors.accentForeground : theme.colors.foregroundMuted }, // 前景色
                ]}
              >
                {submitting
                  ? "提交中..."
                  : commitMode === "commitAndPush"
                    ? `批量 Commit & Push (${activeSelectedIds.length})`
                    : `批量 Commit (${activeSelectedIds.length})`}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  ); // 结束 JSX 返回
} // 结束 BatchCommitModal 组件

const styles = StyleSheet.create({ // 定义 BatchCommitModal 纯 RN 样式表（零硬编码颜色）
  stack: { // 主纵向布局容器
    gap: 12, // 区块间距
  }, // 结束 stack
  modeRow: { // 顶部说明与模式切换行
    flexDirection: "row", // 横排
    alignItems: "center", // 垂直居中
    justifyContent: "space-between", // 左右分布
    flexWrap: "wrap", // 窄屏折行
    gap: 8, // 间距
  }, // 结束 modeRow
  sectionLabel: { // 说明小字
    fontSize: 12, // 字号
    flexShrink: 1, // 窄屏允许收缩
  }, // 结束 sectionLabel
  modeToggleGroup: { // 模式分段切换容器
    flexDirection: "row", // 横排
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    overflow: "hidden", // 裁切内部圆角
  }, // 结束 modeToggleGroup
  modeBtn: { // 单个模式切换按钮
    flexDirection: "row", // 图标与文字横排
    alignItems: "center", // 居中
    gap: 4, // 间距
    minHeight: 34, // 适中点击高度
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 5, // 上下内边距
  }, // 结束 modeBtn
  modeBtnText: { // 模式按钮文案
    fontSize: 11, // 字号
    fontWeight: "600", // 半粗体
  }, // 结束 modeBtnText
  repoListBox: { // 子仓勾选列表外框
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    padding: 8, // 内边距
  }, // 结束 repoListBox
  repoScroll: { // 列表最大高度限制避免撑爆弹窗
    maxHeight: 220, // 有界滚动高度
  }, // 结束 repoScroll
  repoScrollContent: { // 列表内项间距
    gap: 8, // 卡片间距
  }, // 结束 repoScrollContent
  emptyHint: { // 空列表引导文案
    fontSize: 12, // 字号
    lineHeight: 18, // 行高
    textAlign: "center", // 居中
    paddingVertical: 14, // 上下留白
  }, // 结束 emptyHint
  repoCard: { // 单仓勾选卡片
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    padding: 8, // 内边距
    gap: 6, // 行与结果条间距
  }, // 结束 repoCard
  repoRowMain: { // 单仓勾选点击区域
    flexDirection: "row", // 图标与信息横排
    alignItems: "center", // 垂直居中
    gap: 8, // 间距
    minHeight: 36, // 舒适点击高度
  }, // 结束 repoRowMain
  repoMetaCol: { // 子仓名与状态列
    flex: 1, // 撑满剩余宽度
    minWidth: 0, // 允许省略
    gap: 2, // 间距
  }, // 结束 repoMetaCol
  repoTitleRow: { // 别名与分支行
    flexDirection: "row", // 横排
    alignItems: "center", // 居中
    justifyContent: "space-between", // 两端对齐
    gap: 8, // 间距
  }, // 结束 repoTitleRow
  repoAliasText: { // 子仓别名
    fontSize: 13, // 字号
    fontWeight: "600", // 半粗体
    flexShrink: 1, // 允许省略
  }, // 结束 repoAliasText
  repoBranchText: { // 分支名
    fontSize: 11, // 小字号
    flexShrink: 1, // 允许省略
  }, // 结束 repoBranchText
  repoSubText: { // 暂存文件数或短 SHA 文案
    fontSize: 11, // 小字号
  }, // 结束 repoSubText
  resultNoteRow: { // 分仓结果或报错横条
    flexDirection: "row", // 横排
    alignItems: "center", // 垂直居中
    gap: 6, // 间距
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 8, // 左右内边距
    paddingVertical: 6, // 上下内边距
    flexWrap: "wrap", // 窄屏折行
  }, // 结束 resultNoteRow
  resultNoteText: { // 结果详情文本
    flex: 1, // 占满剩余空间
    minWidth: 120, // 避免挤成竖排
    fontSize: 11, // 小字号
    lineHeight: 16, // 行高
  }, // 结束 resultNoteText
  inlineRetryBtn: { // Push 失败后的独立「仅推送」小按钮
    borderWidth: 1, // 边框
    borderRadius: 5, // 圆角
    paddingHorizontal: 8, // 左右内边距
    paddingVertical: 4, // 上下内边距
  }, // 结束 inlineRetryBtn
  inlineRetryBtnText: { // 独立推送按钮文案
    fontSize: 11, // 小字号
    fontWeight: "600", // 半粗体
  }, // 结束 inlineRetryBtnText
  inputGroup: { // 提交说明输入区块
    gap: 6, // 标题与输入框间距
  }, // 结束 inputGroup
  inputHeader: { // 输入标题与字数计数行
    flexDirection: "row", // 横排
    alignItems: "center", // 居中
    justifyContent: "space-between", // 两端对齐
  }, // 结束 inputHeader
  inputLabel: { // 字段标题
    fontSize: 12, // 字号
    fontWeight: "600", // 半粗体
  }, // 结束 inputLabel
  charCounter: { // 字符余量计数
    fontSize: 11, // 小字号
    fontVariant: ["tabular-nums"], // 等宽数字防抖动
  }, // 结束 charCounter
  messageInput: { // 多行 Commit Message 输入框
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 8, // 上下内边距
    minHeight: 76, // 多行默认高度
    fontSize: 13, // 字号
    textAlignVertical: "top", // 多行顶对齐
  }, // 结束 messageInput
  validationHint: { // 校验提示文案
    fontSize: 11, // 小字号
  }, // 结束 validationHint
  footerRow: { // 底部按钮栏
    flexDirection: "row", // 横排
    alignItems: "center", // 垂直居中
    justifyContent: "flex-end", // 靠右排列
    flexWrap: "wrap", // 窄屏自动换行
    gap: 8, // 间距
  }, // 结束 footerRow
  footerBtn: { // 底部操作按钮（满足 >=44px 触控热区）
    minHeight: NARROW_TOUCH_TARGET_SIZE, // 44px 最小高度
    minWidth: 88, // 合理最小宽度
    flexDirection: "row", // 图标与文案横排
    alignItems: "center", // 垂直居中
    justifyContent: "center", // 水平居中
    gap: 6, // 间距
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    paddingHorizontal: 12, // 左右内边距
    paddingVertical: 8, // 上下内边距
  }, // 结束 footerBtn
  footerBtnText: { // 按钮文字
    fontSize: 12, // 字号
    fontWeight: "600", // 半粗体
  }, // 结束 footerBtnText
}); // 结束样式表定义
