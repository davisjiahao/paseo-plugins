import { useCallback, useEffect, useRef } from "react"; // 改动原因：补充 useCallback 稳定聚焦回调与 ref 绑定；业务背景：修复 QA-D03 弹窗打开后取消按钮初始焦点被宿主 Modal 覆盖或延迟挂载未聚焦；影响范围：ConfirmDiscardModal
import { Pressable, StyleSheet, Text, View } from "react-native"; // 严格使用纯 React Native 跨端原语（零 HTML/DOM）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题类型保证全量色值走 theme.colors.*
import { Icon, Modal } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 宿主 Modal 与白名单 Icon 组件
import { NARROW_TOUCH_TARGET_SIZE } from "./changes-actions-model"; // 引入 44px 最小触控热区常量

/**
 * 待确认 Discard 目标描述（仅允许单文件或单 Hunk，绝不提供整仓级别目标）。
 */
export interface DiscardTarget { // 导出 Discard 目标契约供 MultiRepoChangesPanel 传参
  readonly kind: "file" | "hunk"; // 区分文件级 Discard 与 Hunk 级 Discard
  readonly repoId: string; // 目标子仓 ID
  readonly repoAlias: string; // 目标子仓展示名
  readonly filePath: string; // 目标文件仓库内相对路径
  readonly isUntracked?: boolean; // 是否为 Untracked 未跟踪文件（触发永久删除高危警示）
  readonly hunkIndex?: number; // Hunk 级 Discard 时的 0-based Hunk 下标
  readonly hunkHeader?: string; // Hunk 头部范围摘要（如 @@ -10,3 +10,4 @@）
  readonly expectedDiffHash?: string; // Hunk 级 Discard 携带的原始 diffHash 防过期误删
} // 结束 DiscardTarget 接口

export interface ConfirmDiscardModalProps { // 导出弹窗组件 Props 契约
  readonly open: boolean; // 弹窗显隐控制
  readonly target: DiscardTarget | null; // 当前待确认的 Discard 目标
  readonly submitting?: boolean; // 是否正在提交服务端 Discard 请求
  readonly errorMessage?: string | null; // 服务端返回的脱敏失败信息
  readonly theme: PluginTheme; // Paseo 宿主主题令牌对象
  readonly onCancel: () => void; // 取消回调（关闭弹窗且零副作用）
  readonly onConfirm: (target: DiscardTarget) => void; // 用户明确点击确认后的回调
} // 结束 ConfirmDiscardModalProps 接口

/**
 * Phase 2 文件级 / Hunk 级 Discard 安全二次确认弹窗（REQ-MRP2001-02 / AC-MRP2001-03）。
 * 原因：Discard 属于不可逆工作区破坏性操作，必须显式展示子仓、路径与操作类型，并将初始焦点置于「取消」按钮。
 * 业务背景：严格遵循防误删安全红线，绝不提供整仓级别 Discard 入口；Untracked 文件高危标示永久删除。
 * 影响范围：MultiRepoChangesPanel 的文件行 Discard 与 DiffViewer 的 Hunk Discard 统一经此弹窗确认。
 */
export function ConfirmDiscardModal({ // 导出纯 RN 二次确认弹窗组件
  open, // 是否打开
  target, // 待操作目标
  submitting = false, // 执行中标志
  errorMessage = null, // 错误提示
  theme, // 主题令牌
  onCancel, // 取消回调
  onConfirm, // 确认回调
}: ConfirmDiscardModalProps) { // 组件主体开始
  const cancelBtnRef = useRef<{ focus?: () => void } | null>(null); // 持有「取消」按钮引用以设置安全初始焦点
  const userMovedFocusRef = useRef(false); // 改动原因：记录用户在弹窗内是否已主动操作确认按钮；业务背景：避免延迟聚焦定时器在用户切焦点后把焦点抢回取消按钮；影响范围：ConfirmDiscardModal 焦点调度
  const isModalVisible = open && Boolean(target); // 改动原因：统一弹窗实际可见条件与 Modal open 属性一致；业务背景：避免 target 为空时误触发聚焦或切换目标不重聚焦；影响范围：ConfirmDiscardModal
  const targetKey = target // 改动原因：构造目标唯一键以支持连续打开不同 Discard 目标时重置焦点；业务背景：QA-D03 修复；影响范围：ConfirmDiscardModal 焦点 effect
    ? `${target.kind}:${target.repoId}:${target.filePath}:${target.hunkIndex ?? ""}` // 区分文件/Hunk 与路径
    : ""; // 空目标键

  const focusCancelButton = useCallback(() => { // 改动原因：封装纯 RN 取消按钮安全聚焦方法；业务背景：兼容 Web/Native 且仅在用户尚未切走焦点时触发（QA-D03）；影响范围：ConfirmDiscardModal
    if (userMovedFocusRef.current) return; // 用户已主动切换至确认区时绝不抢回焦点
    cancelBtnRef.current?.focus?.(); // 兼容 Web/Native：仅在宿主暴露 focus 方法时调用
  }, []); // 无外部响应式依赖，引用稳定

  const handleCancelBtnRef = useCallback( // 改动原因：通过回调 ref 在 RNW Portal 子树实际挂载瞬间即触发聚焦；业务背景：宿主 Modal 内容常在 open 变为 true 后异步挂载导致首次 effect 时 ref 为空（QA-D03）；影响范围：取消按钮 Pressable ref
    (node: unknown) => { // 接收宿主视图实例（Web 下为 HTMLDivElement，Native 下为 View 实例）
      cancelBtnRef.current = (node as { focus?: () => void } | null) ?? null; // 保存聚焦句柄
      if (node && isModalVisible && !submitting) { // 仅在弹窗可见且非提交态时于挂载瞬间补焦
        focusCancelButton(); // 尝试立即将焦点置于取消按钮
      } // 结束挂载聚焦判定
    },
    [focusCancelButton, isModalVisible, submitting], // 依赖可见性与提交态
  ); // 结束回调 ref 定义

  useEffect(() => { // 改动原因：在弹窗打开后跨微任务、下一渲染帧与短宏任务稳妥将初始焦点落在「取消」按钮并清理全部定时器；业务背景：修复 QA-D03 在 Paseo Web 宿主 Modal 挂载/自动聚焦接管后导致 cancelFocused===false；影响范围：ConfirmDiscardModal 焦点生命周期
    if (!isModalVisible || submitting) return; // 仅在弹窗实际展示且按钮可用时调度初始焦点
    userMovedFocusRef.current = false; // 每次新打开弹窗重置用户手动切焦点标记
    focusCancelButton(); // 立即尝试同步聚焦
    let rafId: number | null = null; // 记录动画帧句柄便于卸载清理
    if (typeof requestAnimationFrame === "function") { // 跨端守卫：仅宿主提供 requestAnimationFrame 时调度下一帧聚焦
      rafId = requestAnimationFrame(() => { // 在宿主 Modal 完成首帧布局与焦点接管后补焦
        focusCancelButton(); // 下一帧将焦点落到取消按钮
      }); // 结束帧回调
    } // 结束 rAF 守卫
    const timerIds = [ // 在 Modal 过渡与 Radix/焦点陷阱接管后的短时间窗内补焦，确保真 Chrome 双视口稳定命中取消按钮
      setTimeout(() => focusCancelButton(), 0), // 下一宏任务补焦（覆盖同步 Portal 挂载）
      setTimeout(() => focusCancelButton(), 60), // 60ms 后补焦（覆盖宿主 Modal 初始 auto-focus 抢占）
      setTimeout(() => focusCancelButton(), 160), // 160ms 后兜底补焦（覆盖过渡动画结束后的焦点复位）
    ]; // 结束定时器集合
    return () => { // 弹窗关闭或目标变更时严格清理全部动画帧与定时器防泄漏
      if (rafId !== null && typeof cancelAnimationFrame === "function") { // 取消未执行的动画帧回调
        cancelAnimationFrame(rafId); // 释放动画帧句柄
      } // 结束 rAF 清理
      for (const id of timerIds) { // 遍历清理全部短定时器
        clearTimeout(id); // 释放宏任务定时器
      } // 结束定时器清理
    }; // 结束清理函数
  }, [focusCancelButton, isModalVisible, submitting, targetKey]); // 依赖弹窗可见态、提交态与目标键

  const isUntrackedFile = Boolean(target && target.kind === "file" && target.isUntracked); // 判定是否为 Untracked 永久删除高危分支
  const actionTypeLabel = !target // 构造清晰的操作类型中文标签
    ? "" // 空目标兜底
    : target.kind === "hunk" // Hunk 级还原
      ? `Hunk Discard（仅还原 Hunk #${(target.hunkIndex ?? 0) + 1}）` // 标明 1-based Hunk 序号
      : isUntrackedFile // Untracked 文件删除
        ? "File Discard（删除未跟踪文件）" // 明示删除未跟踪文件
        : "File Discard（还原工作树改动）"; // 明示还原已追踪工作树改动

  return ( // 渲染纯 RN Modal 对话框
    <Modal
      open={open && Boolean(target)} // 仅 open 且 target 非空时展示
      onOpenChange={(nextOpen) => { // 响应遮罩点击或关闭按钮
        if (!nextOpen && !submitting) onCancel(); // 提交期间防误关，空闲时关闭等同取消
      }}
      title={isUntrackedFile ? "确认永久删除未跟踪文件" : "确认放弃局部改动"} // 按风险级别区分标题
      icon={
        <Icon
          name={isUntrackedFile ? "Trash2" : "Undo2"} // 使用实测核验白名单图标（Trash2 / Undo2）
          size={16} // 标题图标尺寸
          color={theme.colors.statusDanger} // 统一使用主题危险色令牌
        />
      }
    >
      <Modal.Content>
        {target ? ( // 仅当存在目标时渲染确认详情
          <View style={styles.stack}>
            {/* 高危操作说明横幅：Untracked 文件重点强调永久删除无法恢复 */}
            <View
              style={[
                styles.warningBanner, // 横幅容器样式
                {
                  borderColor: theme.colors.statusDanger, // 主题危险边框色
                  backgroundColor: `${theme.colors.statusDanger}14`, // 主题危险低透明底色
                },
              ]}
            >
              <Icon name="AlertTriangle" size={16} color={theme.colors.statusDanger} />
              <Text style={[styles.warningText, { color: theme.colors.statusDanger }]}>
                {isUntrackedFile
                  ? "高风险警示：该未跟踪文件将被永久删除、无法恢复，无法通过 Git 找回。"
                  : target.kind === "hunk"
                    ? "此操作不可逆：仅还原该 Hunk 对应的工作树改动，其他 Hunk 与暂存区改动保持不变。"
                    : "此操作不可逆：仅还原该文件未暂存的工作树改动，暂存区（Staged）内容保持不变。"}
              </Text>
            </View>

            {/* 目标信息卡片：清晰列出子仓名、文件路径与操作类型 */}
            <View
              style={[
                styles.detailCard, // 详情卡片样式
                {
                  borderColor: theme.colors.border, // 主题边框色
                  backgroundColor: theme.colors.surface1, // 主题次级背景色
                },
              ]}
            >
              <View style={styles.detailRow}>
                <Text style={[styles.detailLabel, { color: theme.colors.foregroundMuted }]}>
                  所属子仓
                </Text>
                <Text style={[styles.detailValue, { color: theme.colors.foreground }]} numberOfLines={1}>
                  {target.repoAlias}
                </Text>
              </View>
              <View style={styles.detailRow}>
                <Text style={[styles.detailLabel, { color: theme.colors.foregroundMuted }]}>
                  文件路径
                </Text>
                <Text style={[styles.detailValue, { color: theme.colors.foreground }]} numberOfLines={2}>
                  {target.filePath}
                </Text>
              </View>
              <View style={styles.detailRow}>
                <Text style={[styles.detailLabel, { color: theme.colors.foregroundMuted }]}>
                  操作类型
                </Text>
                <Text style={[styles.detailValue, { color: theme.colors.statusWarning }]}>
                  {actionTypeLabel}
                </Text>
              </View>
              {target.kind === "hunk" && target.hunkHeader ? ( // Hunk 级展示精确区块头便于二次核对
                <View
                  style={[
                    styles.hunkPreviewBox, // Hunk 摘要框样式
                    {
                      borderColor: theme.colors.border, // 主题边框色
                      backgroundColor: theme.colors.surface0, // 主题主背景色
                    },
                  ]}
                >
                  <Text style={[styles.hunkPreviewText, { color: theme.colors.accent }]} numberOfLines={2}>
                    {target.hunkHeader}
                  </Text>
                </View>
              ) : null}
            </View>

            {errorMessage ? ( // 服务端拒绝或执行失败时在弹窗内联展示脱敏原因
              <View
                style={[
                  styles.errorBox, // 内联错误框样式
                  {
                    borderColor: theme.colors.statusDanger, // 危险边框色
                    backgroundColor: `${theme.colors.statusDanger}14`, // 危险浅底色
                  },
                ]}
              >
                <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
                  {errorMessage}
                </Text>
              </View>
            ) : null}

            {/* 底部动作栏：「取消」置前且获得默认安全焦点，危险确认置后并满足 >=44px 触控热区 */}
            <View style={styles.footerRow}>
              <Pressable
                ref={handleCancelBtnRef} // 改动原因：改用回调 ref 捕获 Modal Portal 实际挂载时机；业务背景：QA-D03 初始焦点修复；影响范围：取消按钮
                accessible // 改动原因：显式声明可访问节点确保 Web/Native 均纳入可聚焦语义树；业务背景：QA-D03；影响范围：取消按钮
                focusable={!submitting} // 改动原因：显式声明可聚焦属性确保 RNW 输出有效 tabindex；业务背景：QA-D03；影响范围：取消按钮
                accessibilityRole="button" // 无障碍按钮角色
                accessibilityLabel="取消放弃改动" // 清晰无障碍标签供 E2E 定位
                disabled={submitting} // 提交中禁用
                onLayout={() => { // 改动原因：在取消按钮完成布局测量后同步补焦；业务背景：应对 Modal 延迟渲染与窄屏抽屉动画（QA-D03）；影响范围：取消按钮
                  if (isModalVisible && !submitting) focusCancelButton(); // 布局就绪时聚焦安全取消按钮
                }}
                onPress={onCancel} // 触发安全取消
                style={({ pressed }) => [
                  styles.actionBtn, // 统一按钮基础尺寸（minHeight: 44）
                  {
                    borderColor: theme.colors.accent, // 突出安全取消作为默认操作
                    backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1, // 主题态切换
                    opacity: submitting ? 0.55 : 1, // 执行中淡化
                  },
                ]}
              >
                <Text style={[styles.actionBtnText, { color: theme.colors.foreground }]}>取消</Text>
              </Pressable>

              <Pressable
                accessible // 改动原因：显式声明可访问节点保持按钮可聚焦对称性；业务背景：QA-D03；影响范围：确认按钮
                focusable={!submitting} // 改动原因：显式声明可聚焦属性；业务背景：QA-D03；影响范围：确认按钮
                accessibilityRole="button" // 无障碍按钮角色
                accessibilityLabel={isUntrackedFile ? "确认永久删除文件" : "确认还原改动"} // 清晰无障碍标签
                disabled={submitting} // 提交中禁用防连点
                onFocus={() => { // 改动原因：用户通过 Tab 或点击主动聚焦确认按钮后停止延迟补焦；业务背景：避免 QA-D03 定时器干扰正常键盘导航；影响范围：确认按钮
                  userMovedFocusRef.current = true; // 标记用户已主动移动焦点
                }}
                onPressIn={() => { // 改动原因：用户按下确认按钮时同步标记主动交互；业务背景：防延迟补焦抢焦；影响范围：确认按钮
                  userMovedFocusRef.current = true; // 标记用户已主动交互
                }}
                onPress={() => onConfirm(target)} // 触发实际 Discard RPC
                style={({ pressed }) => [
                  styles.actionBtn, // 统一按钮基础尺寸（minHeight: 44）
                  {
                    borderColor: theme.colors.statusDanger, // 危险边框色
                    backgroundColor: pressed ? `${theme.colors.statusDanger}CC` : theme.colors.statusDanger, // 危险实心底色
                    opacity: submitting ? 0.55 : 1, // 执行中淡化
                  },
                ]}
              >
                <Icon
                  name={isUntrackedFile ? "Trash2" : "Undo2"} // 对应危险动作图标
                  size={14} // 图标尺寸
                  color={theme.colors.accentForeground} // 反白前景色
                />
                <Text style={[styles.actionBtnText, { color: theme.colors.accentForeground }]}>
                  {submitting
                    ? "执行中..."
                    : isUntrackedFile
                      ? "确认永久删除"
                      : "确认还原"}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  ); // 结束 JSX 返回
} // 结束 ConfirmDiscardModal 组件

const styles = StyleSheet.create({ // 定义 ConfirmDiscardModal 纯 RN 样式表（零硬编码颜色）
  stack: { // 主纵向容器
    gap: 12, // 区块纵向间距
  }, // 结束 stack
  warningBanner: { // 风险警示横幅
    flexDirection: "row", // 图标与说明横排
    alignItems: "flex-start", // 顶部对齐多行警示文本
    gap: 8, // 图标与文字间距
    borderWidth: 1, // 边框宽度
    borderRadius: 8, // 圆角
    padding: 10, // 内边距
  }, // 结束 warningBanner
  warningText: { // 警示正文
    flex: 1, // 撑满剩余宽度
    fontSize: 12, // 字号
    lineHeight: 18, // 行高
    fontWeight: "600", // 强调字重
  }, // 结束 warningText
  detailCard: { // 目标元数据详情卡
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    padding: 12, // 内边距
    gap: 8, // 行间距
  }, // 结束 detailCard
  detailRow: { // 键值展示行
    flexDirection: "row", // 左右排布
    alignItems: "flex-start", // 多行路径顶部对齐
    justifyContent: "space-between", // 两端对齐
    gap: 10, // 间距
  }, // 结束 detailRow
  detailLabel: { // 字段名文本
    fontSize: 12, // 字号
    fontWeight: "500", // 中等字重
    width: 64, // 固定标签列宽对齐右侧值
    flexShrink: 0, // 防止压缩
  }, // 结束 detailLabel
  detailValue: { // 字段值文本
    flex: 1, // 撑满右侧区域
    fontSize: 12, // 字号
    fontWeight: "600", // 半粗体
    textAlign: "right", // 右对齐便于扫视
  }, // 结束 detailValue
  hunkPreviewBox: { // Hunk 头部摘要容器
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 8, // 左右内边距
    paddingVertical: 6, // 上下内边距
    marginTop: 2, // 顶部微距
  }, // 结束 hunkPreviewBox
  hunkPreviewText: { // Hunk 摘要文本
    fontSize: 11, // 小字号
    lineHeight: 16, // 行高
  }, // 结束 hunkPreviewText
  errorBox: { // 失败内联提示框
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    padding: 9, // 内边距
  }, // 结束 errorBox
  errorText: { // 错误正文
    fontSize: 12, // 字号
    lineHeight: 17, // 行高
  }, // 结束 errorText
  footerRow: { // 底部操作按钮行
    flexDirection: "row", // 横排
    alignItems: "center", // 垂直居中
    justifyContent: "flex-end", // 靠右排列
    flexWrap: "wrap", // 窄屏允许换行防溢出
    gap: 8, // 按钮间距
    marginTop: 4, // 与上方内容留白
  }, // 结束 footerRow
  actionBtn: { // 底部按钮样式（确保满足移动端 >=44px 触控热区）
    minHeight: NARROW_TOUCH_TARGET_SIZE, // 最小高度 44px
    minWidth: 96, // 合理最小宽度
    flexDirection: "row", // 图标与文案横排
    alignItems: "center", // 垂直居中
    justifyContent: "center", // 水平居中
    gap: 6, // 图标与文案间距
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    paddingHorizontal: 14, // 左右内边距
    paddingVertical: 8, // 上下内边距
  }, // 结束 actionBtn
  actionBtnText: { // 按钮文案
    fontSize: 13, // 字号
    fontWeight: "600", // 半粗体
  }, // 结束 actionBtnText
}); // 结束样式表定义
