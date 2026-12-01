import { useEffect, useState } from "react"; // 引入状态与副作用 Hook 管理单仓提交区折叠、输入与 Amend 勾选状态
import { Pressable, StyleSheet, Text, View } from "react-native"; // 严格使用纯 React Native 跨端原语（零 HTML/DOM）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题类型保证全量色值走 theme.colors.*
import { Icon, TextInput } from "@getpaseo/plugin/client/ui"; // 引入 Paseo UI 白名单图标与跨端输入框
import {
  MAX_COMMIT_MESSAGE_LENGTH, // 引入提交说明 16384 字符上限常量
  NARROW_TOUCH_TARGET_SIZE, // 引入窄屏 44px 最小触控热区常量
  canSubmitSingleRepoCommit, // 引入单仓提交按钮启用判定函数
  computeAmendToggleMessage, // 引入 Amend 勾选预填且保护手写内容函数
  shouldExpandCommitBoxByDefault, // 引入提交区默认展开判定函数
  validateCommitMessage, // 引入提交说明长度与非空校验函数
  type SafeRepoCommitCapabilities, // 引入兼容旧服务端的单仓安全能力快照类型
} from "./changes-actions-model"; // 引入零依赖纯逻辑模块

/** 单仓提交/推送操作结果反馈态（含 Commit & Push 半成功恢复态）。 */
export interface RepoCommitFeedback { // 导出单仓内联反馈态契约供 MultiRepoChangesPanel 驱动
  readonly kind: "success" | "error" | "partial_push_failed"; // 区分全成功、失败与 Commit 成功但 Push 失败半成功
  readonly message: string; // 脱敏后的面向用户中文提示
  readonly shortSha?: string; // Commit 成功落盘后生成的短 SHA（半成功时明示已落盘）
} // 结束 RepoCommitFeedback 接口

export interface RepoCommitBoxProps { // 导出单仓提交区组件 Props 契约
  readonly repoId: string; // 当前子仓 ID
  readonly repoAlias: string; // 当前子仓展示名
  readonly capabilities: SafeRepoCommitCapabilities; // 安全解析后的单仓能力（canAmend/unpushedCount/stagedCount 等）
  readonly busy: boolean; // 当前子仓是否有 Git 写操作正在执行
  readonly narrow: boolean; // 是否处于 <680px 窄屏模式（决定 44px 热区样式）
  readonly feedback?: RepoCommitFeedback | null; // 最近一次提交/推送的内联反馈状态
  readonly resetNonce: number; // 提交成功时递增的复位序号（清空输入框与关闭 Amend，失败时不变以保留用户输入）
  readonly theme: PluginTheme; // Paseo 宿主主题令牌对象
  readonly onCommit: (params: { readonly message: string; readonly amend: boolean; readonly push: boolean }) => void; // 触发单仓 Commit 或 Commit & Push
  readonly onPush: () => void; // 触发单仓独立 Push（含半成功恢复重试，绝不重复 commit）
  readonly onDismissFeedback?: () => void; // 关闭反馈提示条回调
} // 结束 RepoCommitBoxProps 接口

/**
 * Phase 2 单仓 Commit / Amend / Commit & Push / 独立 Push 表单区（REQ-MRP2001-03 / AC-MRP2001-04, 05）。
 * 原因：让开发者在各子仓卡片底部完成精细提交、仅限未推 HEAD 的 Amend、推送及半成功恢复。
 * 业务背景：Amend 严格受服务端 canAmend 控制并展示禁用原因；半成功时保留 SHA 并引导独立 Push 绝不重提交。
 * 影响范围：挂载于 MultiRepoChangesPanel 中每个 RepoChangesSection 卡片底部。
 */
export function RepoCommitBox({ // 导出单仓提交区组件
  repoAlias, // 子仓别名（用于无障碍标签）
  capabilities, // 安全能力对象
  busy, // 子仓锁忙标志
  narrow, // 窄屏模式标志
  feedback = null, // 内联结果反馈
  resetNonce, // 提交成功清空序号
  theme, // 宿主主题
  onCommit, // 提交回调
  onPush, // 独立推送回调
  onDismissFeedback, // 关闭提示回调
}: RepoCommitBoxProps) { // 组件主体开始
  const defaultExpanded = shouldExpandCommitBoxByDefault({ // 按 03 §5.3 计算是否默认展开提交区
    stagedCount: capabilities.stagedCount, // 当前暂存文件数
    canAmend: capabilities.canAmend, // 是否允许 Amend
    unpushedCount: capabilities.unpushedCount, // 未推送提交数
  }); // 结束默认展开判定

  const [expanded, setExpanded] = useState(defaultExpanded); // 提交区展开态受控状态
  const [message, setMessage] = useState(""); // 提交说明输入框受控文本
  const [amend, setAmend] = useState(false); // Amend 开关受控态

  // 当子仓首次出现 Staged 变更、可 Amend 或未推提交，或出现提交反馈时自动展开便于操作
  useEffect(() => { // 监听能力或反馈变化按需自动展开
    if (defaultExpanded || feedback) { // 有可提交/可推送内容或结果反馈时展开
      setExpanded(true); // 展开提交区
    } // 结束条件判断
  }, [defaultExpanded, feedback]); // 依赖默认展开态与反馈态

  // 服务端 canAmend 变为 false 时立即复位 Amend 勾选态（例如 Push 成功后不可再 Amend）
  useEffect(() => { // 防止状态过期的 Amend 勾选残留
    if (!capabilities.canAmend && amend) { // 已不再具备 Amend 资格
      setAmend(false); // 自动取消勾选
    } // 结束条件判断
  }, [amend, capabilities.canAmend]); // 依赖 canAmend 与当前 amend 态

  // 提交成功（含 Commit & Push 半成功）后复位输入框与 Amend 勾选（失败时保留用户输入）
  useEffect(() => { // 监听成功复位序号变化
    if (resetNonce > 0) { // 仅在提交成功递增后清空
      setMessage(""); // 清空提交说明输入框
      setAmend(false); // 重置 Amend 开关为 false
    } // 结束复位判定
  }, [resetNonce]); // 仅依赖 resetNonce

  const validation = validateCommitMessage(message); // 实时校验提交说明非空与 16384 上限
  const canCommit = canSubmitSingleRepoCommit({ // 计算 Commit 按钮启用态
    message, // 当前输入
    stagedCount: capabilities.stagedCount, // 暂存文件数
    amend, // Amend 开关
    canAmend: capabilities.canAmend, // 服务端 Amend 资格
    busy, // 子仓忙状态
  }); // 结束启用计算
  const canCommitAndPush = canCommit && !capabilities.detachedHead; // Detached HEAD 禁止 Push
  const canStandalonePush = !busy && capabilities.hasHead && !capabilities.detachedHead; // 有 HEAD 且非 Detached 时允许独立 Push

  const handleToggleAmend = () => { // 切换 Amend 勾选并在空输入框时预填上次提交说明
    if (!capabilities.canAmend || busy) return; // 服务端禁用或忙碌时忽略
    const nextAmend = !amend; // 计算目标开关值
    setAmend(nextAmend); // 更新开关态
    setMessage((prev) => // 仅在输入框为空白时预填 lastCommitMessage，绝不覆盖手写内容
      computeAmendToggleMessage({
        nextAmend, // 目标开关
        currentMessage: prev, // 当前手写内容
        lastCommitMessage: capabilities.lastCommitMessage, // 服务端安全透出的上次提交说明
      }),
    ); // 结束输入框更新
  }; // 结束 handleToggleAmend

  return ( // 渲染单仓提交折叠区与表单
    <View
      style={[
        styles.container, // 提交区外框
        {
          borderTopColor: theme.colors.border, // 顶部分隔线
          backgroundColor: theme.colors.surface1, // 主题次级底色
        },
      ]}
    >
      {/* 折叠头：展示暂存与未推送计数摘要，空仓默认收起保持列表整洁 */}
      <Pressable
        accessibilityRole="button" // 无障碍按钮角色
        accessibilityState={{ expanded }} // 透传展开态
        accessibilityLabel={`${repoAlias} 提交与推送区`} // 无障碍名称
        onPress={() => setExpanded((prev) => !prev)} // 切换展开折叠
        style={[
          styles.headerToggle, // 折叠头行样式
          narrow ? styles.narrowRowTouch : null, // 窄屏确保 >=44px 点击高度
        ]}
      >
        <Icon
          name={expanded ? "ChevronDown" : "ChevronRight"} // 折叠指示箭头
          size={12} // 图标尺寸
          color={theme.colors.foregroundMuted} // 次级图标色
        />
        <Icon name="GitCommitHorizontal" size={13} color={theme.colors.accent} />
        <Text style={[styles.headerTitle, { color: theme.colors.foreground }]}>提交与推送</Text>
        <Text style={[styles.headerMeta, { color: theme.colors.foregroundMuted }]}>
          Staged {capabilities.stagedCount}
          {capabilities.unpushedCount > 0 ? ` · 未推 ${capabilities.unpushedCount}` : ""}
        </Text>
      </Pressable>

      {expanded ? ( // 展开后渲染完整单仓提交表单
        <View style={styles.formBody}>
          {/* 提交说明输入框 */}
          <TextInput
            value={message} // 受控文本
            onChangeText={setMessage} // 实时更新
            editable={!busy} // 执行中锁定输入
            multiline // 支持多行提交说明
            placeholder={
              amend
                ? `修改 ${repoAlias} 最近一次提交说明...`
                : `输入 ${repoAlias} 提交说明（仅提交 Staged 改动）...`
            } // 按模式提示
            placeholderTextColor={theme.colors.foregroundMuted} // 主题占位色
            accessibilityLabel={`${repoAlias} 提交说明输入框`} // 清晰无障碍标签供 E2E 定位
            style={[
              styles.messageInput, // 输入框样式
              {
                borderColor:
                  message.length > MAX_COMMIT_MESSAGE_LENGTH
                    ? theme.colors.statusDanger // 超限红框
                    : theme.colors.border, // 主题边框色
                backgroundColor: theme.colors.surface0, // 输入底色
                color: theme.colors.foreground, // 文字主色
              },
            ]}
          />

          {message.length > MAX_COMMIT_MESSAGE_LENGTH ? ( // 超出 16384 字符上限内联警示
            <Text style={[styles.hintText, { color: theme.colors.statusDanger }]}>
              {validation.error}（当前 {message.length}/{MAX_COMMIT_MESSAGE_LENGTH}）
            </Text>
          ) : null}

          {/* Amend 复选行：仅 canAmend===true 时可勾选，false 时明确展示 amendDisabledReason */}
          <View style={styles.amendSection}>
            <Pressable
              accessibilityRole="button" // 无障碍按钮角色
              accessibilityState={{ disabled: !capabilities.canAmend || busy, checked: amend }} // 透传禁用与勾选态
              accessibilityLabel={`${repoAlias} Amend 上一次提交`} // 清晰无障碍标签
              disabled={!capabilities.canAmend || busy} // 已推/无 HEAD/Detached 强制禁用
              onPress={handleToggleAmend} // 切换 Amend 并按需预填
              style={[
                styles.amendToggleRow, // 复选行样式
                narrow ? styles.narrowTouchMinHeight : null, // 窄屏 >=44px 热区
                { opacity: capabilities.canAmend ? 1 : 0.55 }, // 禁用时淡化提示
              ]}
            >
              <Icon
                name={amend ? "SquareCheck" : "Square"} // 白名单复选图标
                size={15} // 图标尺寸
                color={
                  amend
                    ? theme.colors.accent // 勾选强调色
                    : theme.colors.foregroundMuted // 未勾选次级色
                }
              />
              <Text style={[styles.amendLabel, { color: theme.colors.foreground }]}>
                Amend 上一次提交
              </Text>
            </Pressable>
            {!capabilities.canAmend ? ( // 禁用时显式展示服务端返回的中文原因提示
              <Text style={[styles.amendReasonText, { color: theme.colors.foregroundMuted }]}>
                {capabilities.amendDisabledReason}
              </Text>
            ) : null}
          </View>

          {/* Commit / Commit & Push / 独立 Push 按钮行（窄屏自适应折行且每按钮 >=44px） */}
          <View style={styles.actionsRow}>
            <Pressable
              accessibilityRole="button" // 无障碍按钮角色
              accessibilityLabel={`${repoAlias} ${amend ? "Amend 提交" : "Commit"}`} // 清晰无障碍标签
              disabled={!canCommit} // 遵循提交启用条件
              onPress={() => onCommit({ message, amend, push: false })} // 触发仅 Commit
              style={({ pressed }) => [
                styles.btnBase, // 基础按钮样式
                narrow ? styles.narrowBtnTouch : null, // 窄屏 >=44px 触控热区
                {
                  borderColor: canCommit ? theme.colors.accent : theme.colors.border, // 主题边框色
                  backgroundColor: canCommit
                    ? pressed
                      ? `${theme.colors.accent}CC` // 按压反馈
                      : theme.colors.accent // 主操作底色
                    : theme.colors.surface2, // 禁用底色
                  opacity: canCommit ? 1 : 0.55, // 禁用淡化
                },
              ]}
            >
              <Icon
                name="GitCommitHorizontal" // Phase 2 核验图标
                size={13} // 图标尺寸
                color={canCommit ? theme.colors.accentForeground : theme.colors.foregroundMuted} // 图标前景色
              />
              <Text
                style={[
                  styles.btnText, // 按钮文字
                  { color: canCommit ? theme.colors.accentForeground : theme.colors.foregroundMuted }, // 前景色
                ]}
              >
                {busy ? "执行中..." : amend ? "Amend" : "Commit"}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button" // 无障碍按钮角色
              accessibilityLabel={`${repoAlias} Commit 并推送`} // 清晰无障碍标签
              disabled={!canCommitAndPush} // Detached 或不可提交时禁用
              onPress={() => onCommit({ message, amend, push: true })} // 触发 Commit & Push
              style={({ pressed }) => [
                styles.btnBase, // 基础按钮样式
                narrow ? styles.narrowBtnTouch : null, // 窄屏 >=44px 触控热区
                {
                  borderColor: canCommitAndPush ? theme.colors.accent : theme.colors.border, // 主题边框色
                  backgroundColor: canCommitAndPush
                    ? pressed
                      ? theme.colors.surface2 // 按压底色
                      : `${theme.colors.accent}18` // 强调浅底色
                    : theme.colors.surface0, // 禁用底色
                  opacity: canCommitAndPush ? 1 : 0.5, // 禁用淡化
                },
              ]}
            >
              <Icon
                name="Upload" // Phase 2 核验图标
                size={13} // 图标尺寸
                color={canCommitAndPush ? theme.colors.accent : theme.colors.foregroundMuted} // 图标色
              />
              <Text
                style={[
                  styles.btnText, // 按钮文字
                  { color: canCommitAndPush ? theme.colors.accent : theme.colors.foregroundMuted }, // 前景色
                ]}
              >
                Commit & Push
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button" // 无障碍按钮角色
              accessibilityLabel={`${repoAlias} 独立 Push`} // 清晰无障碍标签
              disabled={!canStandalonePush} // 无 HEAD、Detached 或忙碌时禁用
              onPress={onPush} // 触发独立 Push（绝不重复 commit）
              style={({ pressed }) => [
                styles.btnBase, // 基础按钮样式
                narrow ? styles.narrowBtnTouch : null, // 窄屏 >=44px 触控热区
                {
                  borderColor:
                    canStandalonePush && capabilities.unpushedCount > 0
                      ? theme.colors.statusSuccess // 有未推提交时绿边提醒
                      : theme.colors.border, // 常规边框
                  backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0, // 主题底色
                  opacity: canStandalonePush ? 1 : 0.5, // 禁用淡化
                },
              ]}
            >
              <Icon
                name="Upload" // Phase 2 核验图标
                size={13} // 图标尺寸
                color={
                  canStandalonePush && capabilities.unpushedCount > 0
                    ? theme.colors.statusSuccess // 有待推时高亮绿
                    : theme.colors.foregroundMuted // 常规色
                }
              />
              <Text
                style={[
                  styles.btnText, // 按钮文字
                  {
                    color:
                      canStandalonePush && capabilities.unpushedCount > 0
                        ? theme.colors.statusSuccess // 高亮提示
                        : theme.colors.foreground, // 主文字色
                  },
                ]}
              >
                {capabilities.unpushedCount > 0 ? `Push (${capabilities.unpushedCount})` : "Push"}
              </Text>
            </Pressable>
          </View>

          {/* 内联提交/推送结果与 Commit & Push 半成功恢复横幅 */}
          {feedback ? ( // 存在反馈态时展示对应语义横幅
            <View
              style={[
                styles.feedbackBanner, // 反馈条样式
                {
                  borderColor:
                    feedback.kind === "success"
                      ? theme.colors.statusSuccess // 成功绿边
                      : feedback.kind === "partial_push_failed"
                        ? theme.colors.statusWarning // 半成功警告边
                        : theme.colors.statusDanger, // 失败红边
                  backgroundColor:
                    feedback.kind === "success"
                      ? `${theme.colors.statusSuccess}14` // 成功浅底
                      : feedback.kind === "partial_push_failed"
                        ? `${theme.colors.statusWarning}14` // 半成功浅底
                        : `${theme.colors.statusDanger}14`, // 失败浅底
                },
              ]}
            >
              <Icon
                name={feedback.kind === "success" ? "CheckCircle2" : "AlertTriangle"} // 白名单语义图标
                size={14} // 图标尺寸
                color={
                  feedback.kind === "success"
                    ? theme.colors.statusSuccess // 成功色
                    : feedback.kind === "partial_push_failed"
                      ? theme.colors.statusWarning // 警告色
                      : theme.colors.statusDanger // 危险色
                }
              />
              <View style={styles.feedbackBody}>
                {feedback.kind === "partial_push_failed" && feedback.shortSha ? ( // 半成功显式标明已落盘 SHA
                  <Text style={[styles.feedbackTitle, { color: theme.colors.statusWarning }]}>
                    Commit 已成功（{feedback.shortSha}），但 Push 失败（请勿重复提交）
                  </Text>
                ) : null}
                <Text
                  style={[
                    styles.feedbackText, // 详情文案
                    {
                      color:
                        feedback.kind === "success"
                          ? theme.colors.statusSuccess // 成功色
                          : feedback.kind === "partial_push_failed"
                            ? theme.colors.foreground // 主前景色增强可读性
                            : theme.colors.statusDanger, // 失败红字
                    },
                  ]}
                >
                  {feedback.message}
                </Text>
                {feedback.kind === "partial_push_failed" ? ( // 半成功提供独立 Push 恢复按钮（绝不重复 commit）
                  <Pressable
                    accessibilityRole="button" // 无障碍按钮角色
                    accessibilityLabel={`${repoAlias} 仅重试 Push`} // 清晰无障碍标签
                    disabled={!canStandalonePush} // 防连点
                    onPress={onPush} // 仅触发独立 Push
                    style={({ pressed }) => [
                      styles.recoveryPushBtn, // 恢复推送按钮样式
                      narrow ? styles.narrowBtnTouch : null, // 窄屏 >=44px 热区
                      {
                        borderColor: theme.colors.accent, // 强调边框
                        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0, // 主题底色
                        opacity: canStandalonePush ? 1 : 0.55, // 禁用淡化
                      },
                    ]}
                  >
                    <Icon name="Upload" size={12} color={theme.colors.accent} />
                    <Text style={[styles.btnText, { color: theme.colors.accent }]}>
                      {busy ? "推送中..." : "仅重试 Push"}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              {onDismissFeedback ? ( // 允许手动收起反馈横幅
                <Pressable
                  accessibilityRole="button" // 无障碍按钮角色
                  accessibilityLabel="关闭提交提示" // 无障碍标签
                  hitSlop={6} // 扩大热区
                  onPress={onDismissFeedback} // 清除提示
                >
                  <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  ); // 结束 JSX 返回
} // 结束 RepoCommitBox 组件

const styles = StyleSheet.create({ // 定义 RepoCommitBox 纯 RN 样式表（零硬编码颜色）
  container: { // 外层容器
    borderTopWidth: 1, // 与上方文件分组分隔
    marginTop: 4, // 顶部微距
  }, // 结束 container
  headerToggle: { // 折叠头行
    flexDirection: "row", // 横排
    alignItems: "center", // 垂直居中
    gap: 6, // 间距
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 7, // 上下内边距
  }, // 结束 headerToggle
  narrowRowTouch: { // 窄屏行级最小触控高度
    minHeight: NARROW_TOUCH_TARGET_SIZE, // 44px 最小高度
  }, // 结束 narrowRowTouch
  headerTitle: { // 区块标题
    fontSize: 11, // 小字号
    fontWeight: "700", // 加粗
  }, // 结束 headerTitle
  headerMeta: { // 暂存与未推统计
    fontSize: 11, // 小字号
    fontVariant: ["tabular-nums"], // 等宽数字防抖动
  }, // 结束 headerMeta
  formBody: { // 表单主体容器
    paddingHorizontal: 10, // 左右内边距
    paddingBottom: 10, // 底部内边距
    gap: 8, // 表单项纵向间距
  }, // 结束 formBody
  messageInput: { // 多行提交说明输入框
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 9, // 左右内边距
    paddingVertical: 7, // 上下内边距
    minHeight: 58, // 默认 2-3 行高度
    fontSize: 12, // 字号
    textAlignVertical: "top", // 顶对齐输入
  }, // 结束 messageInput
  hintText: { // 校验提示文字
    fontSize: 11, // 小字号
  }, // 结束 hintText
  amendSection: { // Amend 开关与原因容器
    gap: 3, // 间距
  }, // 结束 amendSection
  amendToggleRow: { // Amend 复选框点击行
    flexDirection: "row", // 横排
    alignItems: "center", // 居中
    gap: 6, // 间距
    paddingVertical: 2, // 微内边距
  }, // 结束 amendToggleRow
  narrowTouchMinHeight: { // 窄屏交互行最小高度
    minHeight: NARROW_TOUCH_TARGET_SIZE, // 44px 热区
  }, // 结束 narrowTouchMinHeight
  amendLabel: { // Amend 文本
    fontSize: 12, // 字号
    fontWeight: "500", // 中等字重
  }, // 结束 amendLabel
  amendReasonText: { // Amend 禁用原因提示
    fontSize: 11, // 小字号
    lineHeight: 15, // 行高
    paddingLeft: 21, // 与复选文字左对齐
  }, // 结束 amendReasonText
  actionsRow: { // 提交与推送按钮组
    flexDirection: "row", // 横排
    alignItems: "center", // 垂直居中
    flexWrap: "wrap", // 窄屏自动折行不溢出
    gap: 6, // 按钮间距
  }, // 结束 actionsRow
  btnBase: { // 常规按钮尺寸
    flexDirection: "row", // 图标与文字横排
    alignItems: "center", // 垂直居中
    justifyContent: "center", // 水平居中
    gap: 5, // 间距
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 6, // 上下内边距
    minHeight: 30, // 宽屏紧凑高度
  }, // 结束 btnBase
  narrowBtnTouch: { // 窄屏主按钮最小触控热区
    minHeight: NARROW_TOUCH_TARGET_SIZE, // 44px 高度
    minWidth: NARROW_TOUCH_TARGET_SIZE, // 44px 最小宽度
    paddingHorizontal: 12, // 略宽内边距
  }, // 结束 narrowBtnTouch
  btnText: { // 按钮文字
    fontSize: 11, // 字号
    fontWeight: "600", // 半粗体
  }, // 结束 btnText
  feedbackBanner: { // 反馈提示横幅
    flexDirection: "row", // 横排
    alignItems: "flex-start", // 多行顶对齐
    gap: 7, // 间距
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    padding: 8, // 内边距
  }, // 结束 feedbackBanner
  feedbackBody: { // 反馈内容列
    flex: 1, // 撑满剩余宽度
    minWidth: 0, // 允许换行
    gap: 4, // 间距
  }, // 结束 feedbackBody
  feedbackTitle: { // 半成功标题
    fontSize: 11, // 小字号
    fontWeight: "700", // 加粗强调
  }, // 结束 feedbackTitle
  feedbackText: { // 反馈正文
    fontSize: 11, // 小字号
    lineHeight: 16, // 行高
  }, // 结束 feedbackText
  recoveryPushBtn: { // 半成功独立重试 Push 按钮
    alignSelf: "flex-start", // 靠左自适应宽度
    flexDirection: "row", // 横排
    alignItems: "center", // 居中
    gap: 5, // 间距
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 5, // 上下内边距
    marginTop: 2, // 顶部微距
  }, // 结束 recoveryPushBtn
}); // 结束样式表定义
